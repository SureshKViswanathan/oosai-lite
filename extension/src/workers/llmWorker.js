/**
 * Dedicated Web Worker — WebGPU Clinical Mini-LLM Constrained Copy-Editor
 * - Runs strictly locally in-browser on WebGPU (`q4f16` quantization):
 *     * `onnx-community/Qwen2.5-0.5B-Instruct` (~395 MB, Apache-2.0)
 *     * `onnx-community/gemma-3-1b-it-ONNX` (~680 MB, Gemma)
 * - ZERO patient text ever leaves the browser; ZERO external CDN / remote HF downloads
 *   (`env.allowRemoteModels = false`, strict LAN mirror via `modelCacheManager.js` + local `vendor/ort/`).
 * - Hard 1500 ms generation timeout (aborts / returns original text cleanly if exceeded).
 * - MANDATORY clinical safety gate: EVERY candidate rewrite passes through
 *   `validateClinicalLlmRewrite()` from `shared/clinicalLlmGuard.js` before returning!
 */

import { pipeline, env } from '@huggingface/transformers';
import {
  CLIENT_CACHE_HARD_CEILING_MB,
  QWEN_CLINICAL_LLM_ID,
  assertCpuSafeDtype,
  getModelSpec,
} from '../../../shared/modelCatalog.js';
import { validateClinicalLlmRewrite } from '../../../shared/clinicalLlmGuard.js';
import {
  createTransformersCustomCache,
  ensureModelCached,
} from '../common/modelCacheManager.js';

export const DEFAULT_CLINICAL_LLM_ID = QWEN_CLINICAL_LLM_ID;
export const DEFAULT_CLINICAL_LLM_TIMEOUT_MS = 1500;
export const MAX_CLINICAL_LLM_TIMEOUT_MS = 1500;

let llmPipe = null;
let loadedModelId = null;
let loadedVariantKey = 'webgpu-q4f16';
let llmReady = false;
let activeDownloadAbort = null;
let customPipelineFactory = null;
let llmQueue = Promise.resolve();

function resolveOrtDir(customOrtDir = '') {
  const explicit = String(customOrtDir || '').trim();
  if (explicit) {
    return explicit.endsWith('/') ? explicit : `${explicit}/`;
  }
  if (typeof location !== 'undefined' && location.origin && location.origin !== 'null') {
    return `${location.origin}/vendor/ort/`;
  }
  return './vendor/ort/';
}

function postProgress(requestId, progress) {
  if (typeof self !== 'undefined' && typeof self.postMessage === 'function') {
    self.postMessage({
      type: 'PROGRESS',
      id: requestId,
      ...progress,
    });
  }
}

export function buildClinicalCopyEditMessages(rawText, formularyHints = []) {
  const hints = Array.isArray(formularyHints)
    ? formularyHints
        .map((h) => String(h || '').trim())
        .filter(Boolean)
        .slice(0, 20)
    : [];
  const hintBlock = hints.length > 0 ? ` Known formulary brands: ${hints.join(', ')}.` : '';
  return [
    {
      role: 'system',
      content:
        'You are a strict clinical dictation copy-editor. Fix ONLY obvious ASR spelling errors of medical terms/brands and punctuation/capitalization. ' +
        'NEVER change any number, dosage, unit, frequency, negation (no/not/without/denies/normal/abnormal/absent/present), laterality (left/right/bilateral), or drug class. ' +
        'Output ONLY the corrected clinical text with zero commentary.' +
        hintBlock,
    },
    {
      role: 'user',
      content: String(rawText || '').trim(),
    },
  ];
}

function extractGeneratedCandidate(output, originalText) {
  if (typeof output === 'string') return output.trim();
  const first = Array.isArray(output) ? output[0] : output;
  const gen = first?.generated_text ?? first?.text ?? '';
  if (Array.isArray(gen)) {
    // Chat-template return format: array of { role, content } messages
    for (let i = gen.length - 1; i >= 0; i--) {
      if (gen[i]?.role === 'assistant' && typeof gen[i].content === 'string') {
        return gen[i].content.trim();
      }
    }
    const last = gen[gen.length - 1];
    return typeof last?.content === 'string' ? last.content.trim() : '';
  }
  const str = String(gen || '').trim();
  // Strip accidental quote wrapping or echo prefix
  if (str.startsWith('"') && str.endsWith('"') && !originalText.startsWith('"')) {
    return str.slice(1, -1).trim();
  }
  return str;
}

async function handleInit(requestId, payload = {}) {
  const backendUrl = String(payload.backendUrl || '').replace(/\/+$/, '');
  const rawModelId = payload.modelId || DEFAULT_CLINICAL_LLM_ID;
  const spec = getModelSpec(rawModelId);
  const resolvedModelId = spec && spec.role === 'llm' ? spec.id : DEFAULT_CLINICAL_LLM_ID;
  const variantKey = payload.variantKey || 'webgpu-q4f16';
  const device = String(payload.device || 'webgpu').trim().toLowerCase();
  const dtype = payload.dtype || 'q4f16';

  // Hard invariant: q4f16 is strictly WebGPU-only (CPU WASM throws via assertCpuSafeDtype)
  assertCpuSafeDtype(device, dtype);
  if (device !== 'webgpu') {
    const err = new Error('Clinical Mini-LLM requires WebGPU acceleration');
    err.code = 'WEBGPU_REQUIRED';
    throw err;
  }

  if (llmPipe && llmReady && loadedModelId === resolvedModelId && !payload.force) {
    return {
      llmReady: true,
      modelId: loadedModelId,
      variantKey: loadedVariantKey,
      device: 'webgpu',
      dtype,
      ortDir: resolveOrtDir(payload.ortDir),
    };
  }

  if (activeDownloadAbort) {
    try { activeDownloadAbort.abort(); } catch {}
  }
  activeDownloadAbort = new AbortController();
  const { signal } = activeDownloadAbort;

  const budgetMB = payload.budgetMB ?? CLIENT_CACHE_HARD_CEILING_MB;
  const pinnedModelIds = Array.from(
    new Set([resolvedModelId, ...(Array.isArray(payload.pinnedModelIds) ? payload.pinnedModelIds : [])].filter(Boolean))
  );
  const onProgress = (info) => postProgress(requestId, info);

  try {
    if (llmPipe && typeof llmPipe.dispose === 'function') {
      await llmPipe.dispose().catch(() => {});
    }
    llmPipe = null;
    llmReady = false;

    const factory =
      typeof payload.pipelineFactory === 'function'
        ? payload.pipelineFactory
        : customPipelineFactory || pipeline;

    if (factory === pipeline && backendUrl && payload.skipCache !== true) {
      await ensureModelCached(backendUrl, resolvedModelId, variantKey, {
        budgetMB,
        pinnedModelIds,
        signal,
        onProgress,
      });
    }

    // Strict offline LAN mirror + local ORT WASM paths (ZERO CDN / external downloads!)
    env.allowRemoteModels = false;
    env.allowLocalModels = true;
    env.localModelPath = backendUrl ? `${backendUrl}/api/v1/models/` : './models/';
    env.useCustomCache = true;
    env.useBrowserCache = false;
    if (payload.customCache || backendUrl) {
      env.customCache =
        payload.customCache ||
        createTransformersCustomCache(backendUrl, {
          budgetMB,
          pinnedModelIds,
        });
    }

    const ortDir = resolveOrtDir(payload.ortDir);
    if (env.backends?.onnx?.wasm) {
      env.backends.onnx.wasm.wasmPaths = {
        mjs: `${ortDir}ort-wasm-simd-threaded.jsep.mjs`,
        wasm: `${ortDir}ort-wasm-simd-threaded.jsep.wasm`,
      };
      env.backends.onnx.wasm.numThreads = 1;
      env.backends.onnx.wasm.proxy = false;
    }

    llmPipe = await factory('text-generation', resolvedModelId, {
      device: 'webgpu',
      dtype,
      local_files_only: true,
      progress_callback: (info) => onProgress(info),
    });

    loadedModelId = resolvedModelId;
    loadedVariantKey = variantKey;
    llmReady = true;

    return {
      llmReady: true,
      modelId: loadedModelId,
      variantKey: loadedVariantKey,
      device: 'webgpu',
      dtype,
      ortDir,
    };
  } finally {
    if (activeDownloadAbort?.signal === signal) {
      activeDownloadAbort = null;
    }
  }
}

async function handlePolish(payload = {}) {
  const originalText = String(payload.text || '').trim();
  const t0 = performance.now();

  if (!originalText) {
    return {
      text: '',
      llmPolished: false,
      llmRejectedReason: 'EMPTY_INPUT',
      elapsedMs: 0,
      modelId: loadedModelId || DEFAULT_CLINICAL_LLM_ID,
    };
  }

  if (!llmPipe || !llmReady) {
    return {
      text: originalText,
      llmPolished: false,
      llmRejectedReason: 'LLM_NOT_READY',
      elapsedMs: Math.round(performance.now() - t0),
      modelId: loadedModelId || DEFAULT_CLINICAL_LLM_ID,
    };
  }

  const requestedTimeout = Number(payload.timeoutMs ?? DEFAULT_CLINICAL_LLM_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(requestedTimeout) && requestedTimeout > 0
    ? Math.min(MAX_CLINICAL_LLM_TIMEOUT_MS, Math.floor(requestedTimeout))
    : DEFAULT_CLINICAL_LLM_TIMEOUT_MS;

  const messages = buildClinicalCopyEditMessages(originalText, payload.formularyHints);
  const maxNewTokens = Math.min(160, Math.max(24, Math.ceil(originalText.split(/\s+/).length * 1.6)));

  let timer = null;
  let timedOut = false;

  const genPromise = Promise.resolve().then(() =>
    llmPipe(messages, {
      max_new_tokens: maxNewTokens,
      do_sample: false,
      temperature: 0,
      return_full_text: false,
    })
  );

  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      const err = new Error(`Clinical Mini-LLM timed out after ${timeoutMs}ms`);
      err.code = 'LLM_TIMEOUT';
      reject(err);
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
  });

  let rawOutput;
  try {
    rawOutput = await Promise.race([genPromise, timeoutPromise]);
  } catch (err) {
    if (timedOut) {
      genPromise.catch(() => {});
    }
    return {
      text: originalText,
      llmPolished: false,
      llmRejectedReason: timedOut ? 'LLM_TIMEOUT' : err?.code || 'LLM_GENERATION_FAILED',
      elapsedMs: Math.round(performance.now() - t0),
      modelId: loadedModelId || DEFAULT_CLINICAL_LLM_ID,
    };
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }

  const candidateText = extractGeneratedCandidate(rawOutput, originalText);

  // MANDATORY deterministic clinical safety guard on EVERY rewrite!
  const guard = validateClinicalLlmRewrite(originalText, candidateText, {
    allowSpokenNumberNormalization: Boolean(payload.allowSpokenNumberNormalization),
    extraLasaPairs: payload.extraLasaPairs,
  });

  const elapsedMs = Math.round(performance.now() - t0);
  if (!guard.accepted) {
    return {
      text: originalText,
      llmPolished: false,
      llmRejectedReason: guard.reason || 'GUARD_REJECTED',
      metrics: guard.metrics,
      elapsedMs,
      modelId: loadedModelId || DEFAULT_CLINICAL_LLM_ID,
    };
  }

  const changed = guard.text !== originalText;
  return {
    text: guard.text,
    llmPolished: changed,
    llmRejectedReason: null,
    metrics: guard.metrics,
    elapsedMs,
    modelId: loadedModelId || DEFAULT_CLINICAL_LLM_ID,
  };
}

async function handleDispose() {
  if (activeDownloadAbort) {
    try { activeDownloadAbort.abort(); } catch {}
    activeDownloadAbort = null;
  }
  const prev = llmPipe;
  llmPipe = null;
  loadedModelId = null;
  llmReady = false;
  if (prev && typeof prev.dispose === 'function') {
    await prev.dispose().catch(() => {});
  }
  return { disposed: true };
}

function handleMessage(msg) {
  const { id, op, payload = {} } = msg || {};
  if (!op) {
    return Promise.reject(new Error('llmWorker message missing op'));
  }

  if (op === 'CANCEL_DOWNLOAD') {
    if (activeDownloadAbort) {
      activeDownloadAbort.abort();
      activeDownloadAbort = null;
      return Promise.resolve({ cancelled: true });
    }
    return Promise.resolve({ cancelled: false });
  }

  if (op === 'STATUS') {
    return Promise.resolve({
      llmReady,
      modelId: loadedModelId || DEFAULT_CLINICAL_LLM_ID,
      variantKey: loadedVariantKey,
      device: 'webgpu',
      downloading: Boolean(activeDownloadAbort),
      ortDir: resolveOrtDir(),
    });
  }

  const run = async () => {
    switch (op) {
      case 'INIT':
        return handleInit(id, payload);
      case 'POLISH':
        return handlePolish(payload);
      case 'DISPOSE':
        return handleDispose();
      default:
        throw new Error(`Unsupported llmWorker op: ${op}`);
    }
  };

  const task = llmQueue.then(run, run);
  llmQueue = task.catch(() => {});
  return task;
}

export function _setLlmPipelineFactoryForTesting(factory) {
  customPipelineFactory = typeof factory === 'function' ? factory : null;
}

if (typeof self !== 'undefined' && typeof self.addEventListener === 'function') {
  self.addEventListener('message', async (event) => {
    const msg = event?.data;
    if (!msg || typeof msg !== 'object' || !msg.op) return;
    const { id } = msg;
    try {
      const result = await handleMessage(msg);
      self.postMessage({ id, ok: true, result });
    } catch (err) {
      self.postMessage({
        id,
        ok: false,
        error: err?.message || String(err),
        code: err?.code || err?.name || 'LLM_WORKER_ERROR',
      });
    }
  });
}

export { handleMessage, resolveOrtDir };
