/**
 * Offline In-Browser SapBERT Clinical Concept Embedding Engine (Layer 4, Opt-In)
 * - Strictly offline/intranet-only: env.allowRemoteModels = false, env.useCustomCache = true.
 * - Uses AutoTokenizer + AutoModel directly on MaunikG/SapBERT-from-PubMedBERT-fulltext-ONNX (q8 CPU WASM).
 * - Extracts strictly [CLS] token pooling (index 0 of outputs.last_hidden_state) + L2 normalization
 *   (lastHiddenState.slice(null, 0).normalize(2, -1)) -> Float32Array(768), NEVER mean pooling!
 * - Zero extApi.runtime / extApi.storage / browserApi imports so it runs cleanly in Dedicated Workers and Node.
 */

import { AutoTokenizer, AutoModel, env } from '@huggingface/transformers';
import { createTransformersCustomCache } from '../common/modelCacheManager.js';
import { getModelSpec, assertCpuSafeDtype } from '../../../shared/modelCatalog.js';

export const DEFAULT_EMBED_MODEL_ID = 'MaunikG/SapBERT-from-PubMedBERT-fulltext-ONNX';
export const EMBEDDING_DIM = 768;
const DEFAULT_BATCH_SIZE = 32;

let embedStatePromise = null;
let loadedBackendUrl = '';
let loadedModelId = DEFAULT_EMBED_MODEL_ID;
let embedReady = false;
let activeThreads = 1;
let embedQueue = Promise.resolve();

function resolveOrtDir(explicitOrtDir = null) {
  if (explicitOrtDir) {
    return explicitOrtDir.endsWith('/') ? explicitOrtDir : `${explicitOrtDir}/`;
  }
  if (typeof location !== 'undefined' && location.origin && location.origin !== 'null') {
    return `${location.origin}/vendor/ort/`;
  }
  return './vendor/ort/';
}

export function computeOptimalEmbedThreads() {
  const isolated = Boolean(globalThis.crossOriginIsolated);
  const hasSab = typeof SharedArrayBuffer !== 'undefined';
  if (!isolated || !hasSab) return 1;
  const hw = Number(globalThis.navigator?.hardwareConcurrency || 1);
  if (!Number.isFinite(hw) || hw < 1) return 1;
  return Math.min(4, Math.max(1, Math.floor(hw)));
}

function resolveEmbedModelId(modelId) {
  const raw = String(modelId || '').trim();
  if (!raw || raw === 'auto') return DEFAULT_EMBED_MODEL_ID;
  const spec = getModelSpec(raw);
  if (spec && spec.role === 'embed') return spec.id;
  return raw;
}

function configureEmbedEnv(cleanBackend, threads, options = {}) {
  env.allowRemoteModels = false;
  env.allowLocalModels = true;
  if (typeof process !== 'undefined' && Boolean(process.versions?.node) && options.localModelPath) {
    env.localModelPath = options.localModelPath;
    env.useBrowserCache = false;
    env.useCustomCache = Boolean(options.useCustomCache);
    if (options.customCache) env.customCache = options.customCache;
    return;
  }
  env.localModelPath = `${cleanBackend}/api/v1/models/`;
  env.useBrowserCache = false;
  env.useCustomCache = true;
  env.customCache = options.customCache ?? createTransformersCustomCache(cleanBackend, options.cacheOptions);

  const ortDir = resolveOrtDir(options.ortDir);
  if (env.backends?.onnx?.wasm) {
    env.backends.onnx.wasm.wasmPaths = {
      mjs: `${ortDir}ort-wasm-simd-threaded.jsep.mjs`,
      wasm: `${ortDir}ort-wasm-simd-threaded.jsep.wasm`,
    };
    env.backends.onnx.wasm.numThreads = threads;
    env.backends.onnx.wasm.proxy = false;
  }
}

export function isEmbedReady() {
  return embedReady;
}

export function getEmbedRuntimeInfo() {
  return {
    embedReady,
    modelId: loadedModelId,
    device: 'wasm',
    dtype: 'q8',
    pooling: 'cls',
    dim: EMBEDDING_DIM,
    threads: embedReady ? activeThreads : computeOptimalEmbedThreads(),
  };
}

export async function disposeEmbedEngine() {
  const prev = embedStatePromise;
  embedStatePromise = null;
  embedReady = false;
  if (prev) {
    try {
      const state = await prev;
      await state?.model?.dispose?.();
    } catch {
      // Ignore cleanup errors
    }
  }
}

function createNormalizedProgressCallback(defaultModelId, onProgress) {
  if (typeof onProgress !== 'function') return undefined;
  const fileTotals = new Map();
  let lastAggregateTotal = 0;

  return (info) => {
    if (!info || typeof info !== 'object') return;
    if ('loadedBytes' in info || 'totalBytes' in info || 'pct' in info) {
      const totalBytes = Math.max(0, Number(info.totalBytes) || 0);
      const loadedBytes = Math.max(0, Number(info.loadedBytes) || 0);
      const pct = Math.max(0, Math.min(100, Math.round(Number(info.pct ?? 0))));
      if (totalBytes <= 0 && pct === 0) return;
      onProgress({
        modelId: info.modelId || defaultModelId,
        file: info.file || null,
        loadedBytes,
        totalBytes,
        pct,
        phase: info.phase || 'downloading',
      });
      return;
    }

    const status = String(info.status || '').toLowerCase();
    const modelId = info.name || info.model || defaultModelId;
    const file = info.file || null;
    const rawTotal = Number(info.total);
    const rawLoaded = Number(info.loaded);
    const fileKey = file ? `${modelId}:${file}` : '';

    let totalBytes = Number.isFinite(rawTotal) && rawTotal > 0 ? rawTotal : (fileKey ? fileTotals.get(fileKey) || 0 : 0);
    if (fileKey && Number.isFinite(rawTotal) && rawTotal > 0) {
      fileTotals.set(fileKey, rawTotal);
      lastAggregateTotal = Math.max(lastAggregateTotal, rawTotal);
    }

    let loadedBytes = Number.isFinite(rawLoaded) && rawLoaded >= 0 ? rawLoaded : 0;
    if (status === 'done' && totalBytes > 0 && loadedBytes === 0) {
      loadedBytes = totalBytes;
    }

    let pct = 0;
    if (Number.isFinite(Number(info.progress))) {
      pct = Math.max(0, Math.min(100, Math.round(Number(info.progress))));
    } else if (totalBytes > 0) {
      pct = Math.max(0, Math.min(100, Math.round((loadedBytes / totalBytes) * 100)));
    } else if (status === 'ready') {
      pct = 100;
    }

    if (totalBytes <= 0 && status !== 'ready') {
      return;
    }

    const phase = status === 'ready' ? 'ready' : 'downloading';
    if (phase === 'ready') {
      const readyTotal = totalBytes > 0 ? totalBytes : lastAggregateTotal;
      onProgress({
        modelId,
        file,
        loadedBytes: readyTotal,
        totalBytes: readyTotal,
        pct: 100,
        phase: 'ready',
      });
      return;
    }

    onProgress({
      modelId,
      file,
      loadedBytes,
      totalBytes,
      pct,
      phase,
    });
  };
}

/**
 * Initializes the SapBERT `[CLS]`-pooled embedding engine (`AutoTokenizer` + `AutoModel`).
 * Strictly enforces `device: 'wasm'`, `dtype: 'q8'`, `allowRemoteModels = false`, and `useCustomCache = true`.
 *
 * @param {string} backendUrl
 * @param {object} [options]
 */
export async function initEmbedEngine(backendUrl, options = {}) {
  const cleanBackend = String(backendUrl || 'http://127.0.0.1:8787').replace(/\/+$/, '');
  const desiredModelId = resolveEmbedModelId(options.modelId);
  const dtype = options.dtype || 'q8';
  const isNodeEnv = typeof process !== 'undefined' && Boolean(process.versions?.node);
  const requestedDevice = options.device || 'wasm';
  const device = isNodeEnv && requestedDevice === 'cpu' ? 'cpu' : requestedDevice;

  assertCpuSafeDtype('wasm', dtype);
  if (device !== 'wasm' && !(isNodeEnv && device === 'cpu')) {
    throw new Error(`embedEngine strictly executes on CPU WASM (received device="${device}")`);
  }

  if (embedStatePromise && loadedBackendUrl === cleanBackend && loadedModelId === desiredModelId) {
    return embedStatePromise;
  }

  if (embedStatePromise) {
    await disposeEmbedEngine();
  }

  loadedBackendUrl = cleanBackend;
  loadedModelId = desiredModelId;
  embedReady = false;

  const desiredThreads = Number.isInteger(options.numThreads)
    ? Math.max(1, options.numThreads)
    : computeOptimalEmbedThreads();
  const progressCallback = createNormalizedProgressCallback(desiredModelId, options.onProgress);

  embedStatePromise = (async () => {
    const loadWithThreads = async (threads) => {
      activeThreads = threads;
      configureEmbedEnv(cleanBackend, threads, options);
      const tokenizer = await AutoTokenizer.from_pretrained(desiredModelId, {
        local_files_only: true,
        progress_callback: progressCallback,
      });
      const model = await AutoModel.from_pretrained(desiredModelId, {
        dtype,
        device,
        local_files_only: true,
        progress_callback: progressCallback,
      });
      if (progressCallback) {
        progressCallback({ status: 'ready', name: desiredModelId });
      }
      return { tokenizer, model, modelId: desiredModelId };
    };

    try {
      const state = await loadWithThreads(desiredThreads);
      embedReady = true;
      return state;
    } catch (err) {
      if (desiredThreads > 1) {
        const state = await loadWithThreads(1);
        embedReady = true;
        return state;
      }
      throw err;
    }
  })().catch((err) => {
    embedStatePromise = null;
    embedReady = false;
    throw err;
  });

  return embedStatePromise;
}

/**
 * Computes L2-normalized `[CLS]` token embeddings (`Float32Array(768)[]`) for clinical texts
 * using SapBERT (`last_hidden_state.slice(null, 0).normalize(2, -1)`).
 *
 * @param {string[]|string} texts
 * @param {object} [options]
 * @returns {Promise<Float32Array[]>}
 */
export function embedClinicalTexts(texts, options = {}) {
  const inputList = Array.isArray(texts)
    ? texts.map((t) => String(t ?? '').trim())
    : typeof texts === 'string'
      ? [texts.trim()]
      : [];

  if (inputList.length === 0) {
    return Promise.resolve([]);
  }

  const run = async () => {
    let state;
    if (options.backendUrl || options.modelId || !embedStatePromise) {
      if (!options.backendUrl && !embedStatePromise) {
        throw new Error('embedEngine is not initialized; call initEmbedEngine(backendUrl, options) first');
      }
      state = await initEmbedEngine(options.backendUrl || loadedBackendUrl, options);
    } else {
      state = await embedStatePromise;
    }

    const batchSize = Math.max(1, Math.min(128, Number(options.batchSize || DEFAULT_BATCH_SIZE)));
    const maxLength = Math.max(16, Math.min(512, Number(options.maxLength || 128)));
    const results = new Array(inputList.length);

    for (let start = 0; start < inputList.length; start += batchSize) {
      const batch = inputList.slice(start, start + batchSize);
      const inputs = state.tokenizer(batch, {
        padding: true,
        truncation: true,
        max_length: maxLength,
      });
      const outputs = await state.model(inputs);
      const lastHiddenState = outputs.last_hidden_state;
      // SapBERT MUST use [CLS] token pooling (index 0) + L2 normalization, NEVER mean pooling!
      const clsTensor = lastHiddenState.slice(null, 0).normalize(2, -1);
      const dim = Number(clsTensor.dims?.[clsTensor.dims.length - 1] || EMBEDDING_DIM);
      const rawData = clsTensor.data;

      for (let i = 0; i < batch.length; i++) {
        const offset = i * dim;
        results[start + i] = new Float32Array(rawData.slice(offset, offset + dim));
      }

      try {
        clsTensor?.dispose?.();
        lastHiddenState?.dispose?.();
      } catch {
        // Ignore tensor dispose errors
      }
    }

    return results;
  };

  const task = embedQueue.then(run, run);
  embedQueue = task.catch(() => {});
  return task;
}
