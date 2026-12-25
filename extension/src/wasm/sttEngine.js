/**
 * Offline In-Browser Multi-Tier Speech-to-Text Engine (WebGPU + CPU WASM)
 * - Catalog-driven multi-tier STT (whisper-large-v3-turbo WebGPU, whisper-small CPU,
 *   moonshine-base Lite CPU, whisper-base.en / whisper-tiny.en legacy & fallback)
 * - Strictly enforces CPU-safe dtypes (never q4/q4f16 on wasm) via shared/modelCatalog.js
 * - 1-clip startup WebGPU sanity probe & automatic fallback ladder + device.lost recovery
 * - Offline OPFS / CacheStorage custom cache (env.allowRemoteModels = false, env.useCustomCache = true)
 * - Single-JSEP ONNX Runtime Web WASM paths (${location.origin}/vendor/ort/) — zero extApi.runtime requirement
 * - Quality guard: supportsPromptBias guard, multilingual <|startofprev|>, max_target_positions clamp,
 *   fresh LogitsProcessorList with GeneratedOnlyRepetitionGuardProcessor, temperature fallback (>2.4),
 *   silence artifact filtering, rolling session context, and 150 ms forced-split overlap deduplication
 * - Audio NEVER leaves the browser!
 */

import { pipeline, env, LogitsProcessorList } from '@huggingface/transformers';
import {
  PARAKEET_MODEL_ID,
  getModelSpec,
  getFilesForVariant,
  assertCpuSafeDtype,
  isQuantizedWebGpuOnlyDtype,
} from '../../../shared/modelCatalog.js';
import { ParakeetTdtEngine } from './parakeetEngine.js';
import {
  Callable,
  GeneratedOnlyRepetitionGuardProcessor,
  computeTextCompressionRatio,
  filterWhisperSilenceArtifacts,
  hasRepetitiveHallucinationLoop,
  deduplicateSplitOverlap,
  buildRollingContextPrompt,
} from '../../../shared/sttQualityGuard.js';
import { createTransformersCustomCache } from '../common/modelCacheManager.js';
import { preprocessTranscriptCommands } from '../../../shared/voiceCommands.js';

export const DEFAULT_MODEL_ID = 'Xenova/whisper-base.en';
export const FALLBACK_MODEL_ID = 'Xenova/whisper-tiny.en';
export const WEBGPU_SANITY_PROBE_MAX_MS = 2500;
export const MAX_FORMULARY_PROMPT_TERMS = 40;
export const WHISPER_MAX_PROMPT_TOKENS = 200; // Strict margin inside Whisper's 224-token <|startofprev|> window
const PREFERRED_CPU_FALLBACK_MODEL_ID = 'onnx-community/whisper-small';
const REPETITION_COMPRESSION_THRESHOLD = 2.4;
const TEMP_FALLBACK_SCHEDULE = [0, 0.2, 0.4];

function estimateSimpleTokens(text) {
  const clean = String(text || '').trim();
  if (!clean) return 0;
  let total = 0;
  for (const w of clean.split(/\s+/)) {
    total += Math.max(1, Math.ceil(w.length / 4));
  }
  return total;
}

/**
 * Merges up to 40 specialty formulary brand terms with existing personal/specialty prompt terms
 * strictly inside Whisper's 224-token prompt window (capped at `maxTotalTokens`, default 200).
 */
export function mergeFormularyPromptTerms(
  basePrompt = '',
  formularyPromptTerms = [],
  { maxTerms = MAX_FORMULARY_PROMPT_TERMS, maxTotalTokens = WHISPER_MAX_PROMPT_TOKENS, tokenizerEncodeFn } = {}
) {
  const base = String(basePrompt || '').trim();
  const list = Array.isArray(formularyPromptTerms) ? formularyPromptTerms : [];
  if (list.length === 0) return base;

  const measure = (str) => {
    if (!str) return 0;
    if (typeof tokenizerEncodeFn === 'function') {
      const ids = tokenizerEncodeFn(str);
      return ids && typeof ids.length === 'number' ? ids.length : 0;
    }
    return estimateSimpleTokens(str);
  };

  const budget = Math.min(220, Math.max(16, Math.floor(Number(maxTotalTokens) || WHISPER_MAX_PROMPT_TOKENS)));
  const seen = new Set();
  if (base) {
    for (const part of base.toLowerCase().split(/[,.;:\n]+/)) {
      const k = part.trim();
      if (k) seen.add(k);
    }
  }

  const additions = [];
  const capTerms = Math.max(1, Math.min(MAX_FORMULARY_PROMPT_TERMS, Math.floor(Number(maxTerms) || MAX_FORMULARY_PROMPT_TERMS)));
  for (const rawTerm of list) {
    if (additions.length >= capTerms) break;
    const clean = String(rawTerm || '').replace(/[\r\n]+/g, ' ').trim();
    if (!clean) continue;
    const lower = clean.toLowerCase();
    if (seen.has(lower) || (base && base.toLowerCase().includes(lower))) continue;
    seen.add(lower);
    additions.push(clean);
  }

  if (additions.length === 0) return base;

  let combined = base;
  for (const term of additions) {
    const candidate = combined
      ? `${combined.replace(/[.\s]+$/, '')}, ${term}`
      : `Formulary terms: ${term}`;
    if (measure(candidate) > budget) break;
    combined = candidate;
  }
  return combined;
}

function isMultilingualWhisperModel(pipe, modelId = activeModelId) {
  const spec = getModelSpec(modelId);
  if (spec?.multilingual === true) return true;
  const genCfg = pipe?.model?.generation_config;
  return Boolean(genCfg?.is_multilingual || genCfg?.lang_to_id);
}

let transcriberPromise = null;
let activePipeRef = null;
let pipelineEpoch = 0;
let loadedRequestKey = '';
let loadedBackendUrl = null;
let requestedModelId = DEFAULT_MODEL_ID;
let activeModelId = DEFAULT_MODEL_ID;
let activeVariantKey = 'cpu-q8';
let activeDevice = 'wasm';
let activeDtype = 'q8';
let activeModelType = 'whisper';
let activeSupportsPromptBias = true;
let degradedFromWebGpu = false;
let degradedReason = null;
let lastWebGpuProbeMs = null;
let webgpuDeviceLost = false;
let modelReady = false;
let hasInitializedOnce = false;
let activeThreads = 1;
let transcriptionQueue = Promise.resolve();
let cachedPromptKey = '';
let cachedPromptPipe = null;
let cachedDecoderInputIds = null;
let rollingTailText = '';
let lastCustomCache = null;
let lastBudgetMB;
let lastOrtDir = '';
let lastEnsureCachedFn = null;
let lastPinnedModelIds = [];
const watchedGpuDevices = new WeakSet();

function normalizeModelId(modelId) {
  const s = String(modelId || '').trim();
  if (!s) return DEFAULT_MODEL_ID;
  const spec = getModelSpec(s);
  if (spec && spec.role === 'stt') {
    return spec.id;
  }
  return DEFAULT_MODEL_ID;
}

function resolveOrtDir(customOrtDir = '') {
  const explicit = String(customOrtDir || '').trim();
  if (explicit) {
    return explicit.endsWith('/') ? explicit : `${explicit}/`;
  }
  if (
    typeof location !== 'undefined' &&
    location.origin &&
    location.origin !== 'null' &&
    /^(?:chrome-extension|moz-extension|safari-web-extension|https?):$/i.test(location.protocol || '')
  ) {
    return `${location.origin}/vendor/ort/`;
  }
  const extRuntime = (globalThis.browser || globalThis.chrome)?.runtime;
  if (typeof extRuntime?.getURL === 'function') {
    return extRuntime.getURL('vendor/ort/');
  }
  return './vendor/ort/';
}

export function computeOptimalWasmThreads() {
  const isolated = Boolean(globalThis.crossOriginIsolated);
  const hasSab = typeof SharedArrayBuffer !== 'undefined';
  if (!isolated || !hasSab) return 1;
  const hw = Number(globalThis.navigator?.hardwareConcurrency || 1);
  if (!Number.isFinite(hw) || hw < 1) return 1;
  return Math.min(4, Math.max(1, Math.floor(hw)));
}

export function isSttReady() {
  return modelReady;
}

export function resetSessionContext() {
  rollingTailText = '';
}

export function getSttRuntimeInfo() {
  return {
    sttReady: modelReady,
    modelId: activeModelId,
    variantKey: activeVariantKey,
    dtype: activeDtype,
    runtimeBackend: activeDevice,
    degradedFromWebGpu,
    degradedReason,
    ...(lastWebGpuProbeMs !== null ? { webgpuProbeMs: lastWebGpuProbeMs } : {}),
    supportsPromptBias: activeSupportsPromptBias,
    modelType: activeModelType,
    engine: activeModelId ? `${activeModelId.split('/').pop()}-${activeDevice}` : '',
    sttThreads: modelReady ? activeThreads : computeOptimalWasmThreads(),
    crossOriginIsolated: Boolean(globalThis.crossOriginIsolated),
    sharedArrayBuffer: typeof SharedArrayBuffer !== 'undefined',
  };
}

export async function disposeSttPipeline() {
  pipelineEpoch += 1;
  const prevPromise = transcriberPromise;
  const prevPipe = activePipeRef;

  transcriberPromise = null;
  activePipeRef = null;
  loadedRequestKey = '';
  loadedBackendUrl = null;
  requestedModelId = DEFAULT_MODEL_ID;
  activeModelId = null;
  activeVariantKey = null;
  activeDevice = 'wasm';
  activeDtype = 'q8';
  activeModelType = 'whisper';
  activeSupportsPromptBias = true;
  degradedFromWebGpu = false;
  degradedReason = null;
  lastWebGpuProbeMs = null;
  webgpuDeviceLost = false;
  modelReady = false;
  hasInitializedOnce = false;
  cachedPromptKey = '';
  cachedPromptPipe = null;
  cachedDecoderInputIds = null;
  rollingTailText = '';

  const pipesToDispose = new Set();
  if (prevPipe) pipesToDispose.add(prevPipe);
  if (prevPromise) {
    try {
      const resolved = await Promise.race([
        prevPromise.catch(() => null),
        new Promise((resolve) => {
          const t = setTimeout(() => resolve(null), 1500);
          if (typeof t.unref === 'function') t.unref();
        }),
      ]);
      if (resolved) pipesToDispose.add(resolved);
    } catch {}
  }

  let disposedPipeCount = 0;
  for (const pipe of pipesToDispose) {
    try {
      if (typeof pipe?.dispose === 'function') {
        await pipe.dispose();
        disposedPipeCount += 1;
      }
    } catch (err) {
      console.warn('[sttEngine] Error disposing STT pipeline:', err?.message || err);
    }
  }

  return {
    disposed: true,
    hadActivePipeline: pipesToDispose.size > 0,
    disposedPipeCount,
  };
}

function attachWebGpuDeviceLostWatcher(gpuDevice) {
  if (!gpuDevice || typeof gpuDevice !== 'object') return;
  if (watchedGpuDevices.has(gpuDevice)) return;
  if (gpuDevice.lost && typeof gpuDevice.lost.then === 'function') {
    watchedGpuDevices.add(gpuDevice);
    gpuDevice.lost.then(
      (info) => {
        if (activeDevice === 'webgpu') {
          console.warn(
            '[sttEngine] WebGPU device lost; resetting pipeline for automatic WASM fallback:',
            info?.message || info?.reason || 'unknown'
          );
          webgpuDeviceLost = true;
          degradedFromWebGpu = true;
          degradedReason = 'webgpu-device-lost';
          transcriberPromise = null;
          activePipeRef = null;
          loadedRequestKey = '';
          modelReady = false;
          cachedPromptKey = '';
          cachedPromptPipe = null;
          cachedDecoderInputIds = null;
        }
      },
      () => {
        // Ignore lost-promise rejection
      }
    );
  }
}

class WebGpuNaNProbeProcessor extends Callable {
  constructor() {
    super();
    this.detectedNaN = false;
  }

  _call(_inputIds, logits) {
    if (this.detectedNaN) return logits;
    const data = logits?.[0]?.data ?? logits?.data;
    if (data && typeof data.length === 'number') {
      for (let i = 0; i < data.length; i++) {
        if (Number.isNaN(data[i])) {
          this.detectedNaN = true;
          break;
        }
      }
    }
    return logits;
  }
}

function buildSanityProbeAudio() {
  const sr = 16000;
  const audio = new Float32Array(sr); // 1.0 s @ 16 kHz synthetic speech-like clip
  for (let i = 0; i < sr; i++) {
    const t = i / sr;
    const envelope = Math.min(1, t / 0.05, (1 - t) / 0.05);
    audio[i] =
      envelope *
      (0.04 * Math.sin(2 * Math.PI * 180 * t) + 0.025 * Math.sin(2 * Math.PI * 540 * t));
  }
  return audio;
}

export async function runWebGpuSanityProbe(pipe, opts = {}) {
  const probeAudio = buildSanityProbeAudio();
  const nanProbe = new WebGpuNaNProbeProcessor();
  const lp = new LogitsProcessorList();
  lp.push(nanProbe);

  const maxMs =
    Number.isFinite(Number(opts.webgpuSanityMaxMs)) && Number(opts.webgpuSanityMaxMs) > 0
      ? Number(opts.webgpuSanityMaxMs)
      : WEBGPU_SANITY_PROBE_MAX_MS;
  const nowFn = typeof opts.nowFn === 'function' ? opts.nowFn : () => performance.now();

  const t0 = nowFn();
  const isMultilingual = isMultilingualWhisperModel(pipe, opts.modelId || activeModelId);
  const output = await pipe(probeAudio, {
    max_new_tokens: 16,
    return_timestamps: false,
    ...(isMultilingual ? { language: 'english', task: 'transcribe' } : {}),
    logits_processor: lp,
  });
  const elapsedMs = Math.max(0, Math.round(nowFn() - t0));
  lastWebGpuProbeMs = elapsedMs;

  if (nanProbe.detectedNaN) {
    const err = new Error('WebGPU startup sanity probe detected NaN logits');
    err.code = 'WEBGPU_NAN_LOGITS';
    throw err;
  }
  if (!output || typeof output.text !== 'string') {
    const err = new Error('WebGPU startup sanity probe returned invalid output');
    err.code = 'WEBGPU_INVALID_OUTPUT';
    throw err;
  }
  if (webgpuDeviceLost) {
    const err = new Error('WebGPU device lost during startup sanity probe');
    err.code = 'WEBGPU_DEVICE_LOST';
    throw err;
  }
  if (elapsedMs > maxMs) {
    const err = new Error(
      `WebGPU sanity probe too slow (${elapsedMs}ms > ${maxMs}ms for 1s clip); stepping down to Standard CPU`
    );
    err.code = 'WEBGPU_TOO_SLOW';
    err.elapsedMs = elapsedMs;
    err.thresholdMs = maxMs;
    throw err;
  }
  return { ok: true, elapsedMs };
}

export function normalizeTransformersProgress(info, fallbackModelId) {
  if (!info || typeof info !== 'object') return null;

  if (
    typeof info.phase === 'string' &&
    (info.phase === 'ready' ||
      (Number.isFinite(Number(info.totalBytes)) && Number(info.totalBytes) > 0))
  ) {
    return info;
  }

  const status = String(info.status || '').toLowerCase();
  const modelId = info.name || fallbackModelId || '';
  const file = info.file || null;

  if (status === 'ready') {
    const totalBytes =
      Number.isFinite(Number(info.total)) && Number(info.total) > 0 ? Number(info.total) : 0;
    const loadedBytes =
      Number.isFinite(Number(info.loaded)) && Number(info.loaded) > 0
        ? Number(info.loaded)
        : totalBytes;
    return {
      modelId,
      file,
      loadedBytes,
      totalBytes,
      pct: 100,
      phase: 'ready',
    };
  }

  // Per-file 'done' events from transformers.js must NOT emit phase:'ready' / pct:100
  // (doing so causes UI progress bars to flash 100% and hide mid-model download).
  if (status === 'done') {
    return null;
  }

  if (status === 'progress') {
    const totalBytes = Number(info.total);
    if (!Number.isFinite(totalBytes) || totalBytes <= 0) {
      return null;
    }
    const rawLoaded = Number(info.loaded);
    const loadedBytes = Number.isFinite(rawLoaded) && rawLoaded >= 0 ? rawLoaded : 0;
    const rawPct = Number(info.progress);
    const pct = Number.isFinite(rawPct)
      ? Math.max(0, Math.min(100, Math.round(rawPct)))
      : Math.max(0, Math.min(100, Math.round((loadedBytes / totalBytes) * 100)));
    return {
      modelId,
      file,
      loadedBytes,
      totalBytes,
      pct,
      phase: 'downloading',
    };
  }

  return null;
}

async function createSttPipeline(cleanBackend, plan, threads, opts = {}) {
  const { modelId, device, dtype, useExternalData } = plan;

  // Hard invariant: CPU WASM MUST strictly reject q4 / q4f16
  assertCpuSafeDtype(device, dtype);

  // Parakeet-TDT-0.6B-v2 ONNX Runtime Web dispatch (WebGPU/WASM encoder + WASM TDT decoder)
  if (modelId === PARAKEET_MODEL_ID) {
    const ortDir = resolveOrtDir(opts.ortDir || lastOrtDir);
    const engine = new ParakeetTdtEngine({
      sessionFactory: opts.parakeetSessionFactory,
      modelLoader: opts.parakeetModelLoader,
      nowFn: opts.nowFn,
      lowConfidenceThreshold: opts.lowConfidenceThreshold,
      webgpuSpeedGuardMaxMs: opts.webgpuSpeedGuardMaxMs ?? opts.webgpuSanityMaxMs,
    });
    const initRes = await engine.init(cleanBackend, {
      device,
      variantKey: plan.variantKey,
      ortDir,
      numThreads: threads,
      budgetMB: opts.budgetMB ?? lastBudgetMB,
      pinnedModelIds: Array.isArray(opts.pinnedModelIds) ? opts.pinnedModelIds : lastPinnedModelIds,
      skipCache: Boolean(opts.ensureCachedFn),
      onProgress: opts.onProgress,
      webgpuSpeedGuardMaxMs: opts.webgpuSpeedGuardMaxMs ?? opts.webgpuSanityMaxMs,
    });
    if (initRes?.warmupMs !== undefined) {
      lastWebGpuProbeMs = initRes.warmupMs;
    }
    return {
      isParakeet: true,
      engine,
      model: { config: { model_type: 'parakeet-tdt' } },
      dispose: () => engine.dispose(),
    };
  }

  // Enforce strict offline / intranet-only execution with custom OPFS/CacheStorage cache
  env.allowRemoteModels = false;
  env.allowLocalModels = true;
  env.localModelPath = cleanBackend ? `${cleanBackend}/api/v1/models/` : './models/';
  env.useCustomCache = true;
  env.useBrowserCache = false;
  env.customCache =
    opts.customCache ||
    lastCustomCache ||
    createTransformersCustomCache(cleanBackend, {
      budgetMB: opts.budgetMB ?? lastBudgetMB,
      pinnedModelIds: Array.isArray(opts.pinnedModelIds) ? opts.pinnedModelIds : lastPinnedModelIds,
    });

  // Point ONNX Runtime Web strictly to single-JSEP same-origin WASM binaries (never CDN!)
  const ortDir = resolveOrtDir(opts.ortDir || lastOrtDir);
  if (env.backends?.onnx?.wasm) {
    env.backends.onnx.wasm.wasmPaths = {
      mjs: `${ortDir}ort-wasm-simd-threaded.jsep.mjs`,
      wasm: `${ortDir}ort-wasm-simd-threaded.jsep.wasm`,
    };
    env.backends.onnx.wasm.numThreads = threads;
    env.backends.onnx.wasm.proxy = false;
  }

  const pipelineOpts = {
    dtype,
    device,
    local_files_only: true,
    progress_callback: (info) => {
      if (typeof opts.onProgress !== 'function') return;
      const normalized = normalizeTransformersProgress(info, modelId);
      if (normalized) opts.onProgress(normalized);
    },
  };
  if (useExternalData) {
    pipelineOpts.use_external_data_format = useExternalData;
  }

  const pipelineFn = typeof opts.pipelineFactory === 'function' ? opts.pipelineFactory : pipeline;
  const pipe = await pipelineFn('automatic-speech-recognition', modelId, pipelineOpts);

  if (device === 'webgpu') {
    try {
      attachWebGpuDeviceLostWatcher(env.backends?.onnx?.webgpu?.device);
      await runWebGpuSanityProbe(pipe, opts);
      attachWebGpuDeviceLostWatcher(env.backends?.onnx?.webgpu?.device);
    } catch (err) {
      try {
        if (typeof pipe?.dispose === 'function') await pipe.dispose();
      } catch {}
      throw err;
    }
  }

  return pipe;
}

async function loadPipelineWithThreadFallback(cleanBackend, plan, desiredThreads, opts) {
  if (plan.device !== 'wasm') {
    const passThreads = plan.modelId === PARAKEET_MODEL_ID ? desiredThreads : 1;
    activeThreads = passThreads;
    return createSttPipeline(cleanBackend, plan, passThreads, opts);
  }

  try {
    activeThreads = desiredThreads;
    return await createSttPipeline(cleanBackend, plan, desiredThreads, opts);
  } catch (err) {
    if (desiredThreads > 1) {
      activeThreads = 1;
      return await createSttPipeline(cleanBackend, plan, 1, opts);
    }
    throw err;
  }
}

function buildCandidateLoadPlans(desiredModel, opts = {}) {
  const spec = getModelSpec(desiredModel);
  const requestedVariant = opts.variantKey || null;
  const variantInfo = getFilesForVariant(desiredModel, requestedVariant);

  const primaryVariantKey = variantInfo?.variantKey || requestedVariant || 'cpu-q8';
  const primaryDevice = String(opts.device || variantInfo?.variant?.device || 'wasm')
    .trim()
    .toLowerCase();
  const primaryDtype =
    opts.dtype || variantInfo?.variant?.dtype || (primaryDevice === 'wasm' ? 'q8' : 'q4f16');
  const primaryExternalData =
    opts.useExternalData ??
    opts.use_external_data_format ??
    variantInfo?.variant?.useExternalData ??
    false;

  // Fail fast if caller explicitly asked for an unsafe CPU WASM dtype (q4 / q4f16)
  assertCpuSafeDtype(primaryDevice, primaryDtype);

  const plans = [];
  const seen = new Set();
  const pushPlan = (p) => {
    if (p.device === 'wasm' && isQuantizedWebGpuOnlyDtype(p.dtype)) return;
    const key = `${p.modelId}|${p.device}|${JSON.stringify(p.dtype)}`;
    if (seen.has(key)) return;
    seen.add(key);
    plans.push(p);
  };

  const skipWebGpu = Boolean(opts.forceWasmFallback || degradedFromWebGpu);

  if (primaryDevice === 'webgpu' && !skipWebGpu) {
    pushPlan({
      modelId: desiredModel,
      variantKey: primaryVariantKey,
      device: 'webgpu',
      dtype: primaryDtype,
      useExternalData: primaryExternalData,
    });

    // WebGPU fallback ladder: q4f16/fp16 -> q4f16/q4f16 -> q4/q4
    if (spec?.variants) {
      for (const vk of ['webgpu-fp16-compact', 'webgpu-fp32']) {
        const v = spec.variants[vk];
        if (v && v.device === 'webgpu') {
          pushPlan({
            modelId: desiredModel,
            variantKey: vk,
            device: 'webgpu',
            dtype: v.dtype,
            useExternalData: v.useExternalData ?? false,
          });
        }
      }
    }
  } else if (primaryDevice === 'wasm') {
    pushPlan({
      modelId: desiredModel,
      variantKey: primaryVariantKey,
      device: 'wasm',
      dtype: primaryDtype,
      useExternalData: primaryExternalData,
    });
  }

  // CPU WASM (q8 / int8) fallbacks
  for (const cpuKey of ['cpu-int8', 'cpu-q8']) {
    const cpuVar = spec?.variants?.[cpuKey];
    if (cpuVar && cpuVar.device === 'wasm') {
      pushPlan({
        modelId: spec.id,
        variantKey: cpuKey,
        device: 'wasm',
        dtype: cpuVar.dtype || 'q8',
        useExternalData: cpuVar.useExternalData ?? false,
      });
    }
  }

  const cpuFallbackLadder =
    desiredModel === FALLBACK_MODEL_ID
      ? [FALLBACK_MODEL_ID]
      : desiredModel === DEFAULT_MODEL_ID
        ? [DEFAULT_MODEL_ID, FALLBACK_MODEL_ID]
        : [PREFERRED_CPU_FALLBACK_MODEL_ID, DEFAULT_MODEL_ID, FALLBACK_MODEL_ID];

  for (const fbId of cpuFallbackLadder) {
    const fbVar = getFilesForVariant(fbId, 'cpu-q8');
    pushPlan({
      modelId: fbId,
      variantKey: fbVar?.variantKey || 'cpu-q8',
      device: 'wasm',
      dtype: fbVar?.variant?.dtype || 'q8',
      useExternalData: fbVar?.variant?.useExternalData ?? false,
    });
  }

  return plans;
}

export async function initWasmStt(backendUrl, optionsOrProgress = null) {
  const opts =
    typeof optionsOrProgress === 'function'
      ? { onProgress: optionsOrProgress }
      : optionsOrProgress && typeof optionsOrProgress === 'object'
        ? optionsOrProgress
        : {};
  const cleanBackend = String(backendUrl || 'http://127.0.0.1:8787').replace(/\/+$/, '');
  const desiredModel = normalizeModelId(opts.modelId);

  if (opts.customCache) lastCustomCache = opts.customCache;
  if (opts.budgetMB !== undefined) lastBudgetMB = opts.budgetMB;
  if (opts.ortDir) lastOrtDir = opts.ortDir;
  if (typeof opts.ensureCachedFn === 'function') lastEnsureCachedFn = opts.ensureCachedFn;
  else if (opts.ensureCachedFn === null) lastEnsureCachedFn = null;
  if (Array.isArray(opts.pinnedModelIds)) lastPinnedModelIds = [...opts.pinnedModelIds];
  if (opts.forceWebGpuRetry) {
    degradedFromWebGpu = false;
    degradedReason = null;
    webgpuDeviceLost = false;
  }

  const hasExplicitVariantOverride = Boolean(
    opts.variantKey || opts.device || opts.dtype || opts.forceWasmFallback || opts.forceWebGpuRetry
  );
  const requestKey = JSON.stringify({
    cleanBackend,
    desiredModel,
    variantKey: opts.variantKey || '',
    device: opts.device || '',
    dtype: opts.dtype || '',
  });

  if (
    transcriberPromise &&
    !webgpuDeviceLost &&
    (loadedRequestKey === requestKey ||
      (!hasExplicitVariantOverride &&
        loadedBackendUrl === cleanBackend &&
        requestedModelId === desiredModel))
  ) {
    return transcriberPromise;
  }

  if (loadedBackendUrl !== cleanBackend || requestedModelId !== desiredModel) {
    rollingTailText = '';
  }

  const initEpoch = ++pipelineEpoch;
  const previousPipe = activePipeRef;
  activePipeRef = null;

  loadedBackendUrl = cleanBackend;
  requestedModelId = desiredModel;
  loadedRequestKey = requestKey;
  hasInitializedOnce = true;
  modelReady = false;
  cachedPromptKey = '';
  cachedPromptPipe = null;
  cachedDecoderInputIds = null;

  // Validate caller-supplied device/dtype and build fallback ladder BEFORE starting async promise
  const candidatePlans = buildCandidateLoadPlans(desiredModel, opts);
  const desiredThreads = computeOptimalWasmThreads();

  transcriberPromise = (async () => {
    if (previousPipe && typeof previousPipe.dispose === 'function') {
      try {
        await previousPipe.dispose();
      } catch {}
    }

    let primaryErr = null;
    let triedWebGpu = false;
    let webgpuFailureReason = null;
    let skipRemainingWebGpu = false;
    const ensureFn =
      opts.ensureCachedFn !== undefined ? opts.ensureCachedFn : lastEnsureCachedFn;

    for (let i = 0; i < candidatePlans.length; i++) {
      const plan = candidatePlans[i];
      if (skipRemainingWebGpu && plan.device === 'webgpu') {
        continue;
      }
      if (initEpoch !== pipelineEpoch) {
        const abortErr = new Error('STT initialization superseded by dispose');
        abortErr.name = 'AbortError';
        abortErr.code = 'ABORT_ERR';
        throw abortErr;
      }
      if (plan.device === 'webgpu') {
        triedWebGpu = true;
      }
      try {
        if (typeof ensureFn === 'function') {
          await ensureFn(plan.modelId, plan.variantKey);
        }
        if (initEpoch !== pipelineEpoch) {
          const abortErr = new Error('STT initialization superseded by dispose');
          abortErr.name = 'AbortError';
          abortErr.code = 'ABORT_ERR';
          throw abortErr;
        }
        const pipe = await loadPipelineWithThreadFallback(cleanBackend, plan, desiredThreads, opts);
        if (initEpoch !== pipelineEpoch) {
          try {
            if (typeof pipe?.dispose === 'function') await pipe.dispose();
          } catch {}
          const abortErr = new Error('STT initialization superseded by dispose');
          abortErr.name = 'AbortError';
          abortErr.code = 'ABORT_ERR';
          throw abortErr;
        }
        const effectiveDevice =
          pipe?.isParakeet && pipe?.engine?.device ? pipe.engine.device : plan.device;
        const effectiveVariantKey =
          pipe?.isParakeet && pipe?.engine?.variantKey ? pipe.engine.variantKey : plan.variantKey;
        if (triedWebGpu && effectiveDevice === 'wasm') {
          degradedFromWebGpu = true;
          degradedReason = webgpuFailureReason || (pipe?.isParakeet ? 'webgpu-encoder-stepdown' : 'webgpu-init-failed');
        } else if (effectiveDevice === 'webgpu') {
          degradedFromWebGpu = false;
          degradedReason = null;
        } else if (!opts.forceWasmFallback && !degradedFromWebGpu) {
          degradedReason = null;
        }
        webgpuDeviceLost = false;
        activePipeRef = pipe;
        activeModelId = plan.modelId;
        activeVariantKey = effectiveVariantKey;
        activeDevice = effectiveDevice;
        activeThreads = effectiveDevice === 'wasm' ? Math.max(1, activeThreads) : 1;
        activeDtype = plan.dtype;
        const spec = getModelSpec(plan.modelId);
        activeModelType = String(pipe?.model?.config?.model_type || 'whisper').toLowerCase();
        activeSupportsPromptBias =
          spec?.supportsPromptBias !== false && activeModelType !== 'moonshine';
        modelReady = true;
        return pipe;
      } catch (err) {
        if (err?.name === 'AbortError' || err?.code === 'ABORT_ERR') {
          throw err;
        }
        if (err?.code === 'MODEL_BUDGET_EXCEEDED' && i === 0 && plan.device === 'wasm') {
          throw err;
        }
        if (err?.code === 'WEBGPU_TOO_SLOW') {
          webgpuFailureReason = 'webgpu-too-slow';
          skipRemainingWebGpu = true;
        } else if (plan.device === 'webgpu' && !webgpuFailureReason) {
          webgpuFailureReason =
            err?.code === 'WEBGPU_DEVICE_LOST' ? 'webgpu-device-lost' : 'webgpu-init-failed';
        }
        if (!primaryErr) primaryErr = err;
        console.warn(
          `[sttEngine] Failed loading ${plan.modelId} (${plan.variantKey}/${plan.device}):`,
          err?.message || err
        );
      }
    }

    throw primaryErr || new Error(`Failed to initialize STT model ${desiredModel}`);
  })().catch((err) => {
    if (initEpoch === pipelineEpoch) {
      transcriberPromise = null;
      loadedRequestKey = '';
      modelReady = false;
    }
    throw err;
  });

  return transcriberPromise;
}

export function resolveSupportsPromptBias(pipe, modelId = activeModelId) {
  const spec = getModelSpec(modelId);
  if (spec && spec.supportsPromptBias === false) return false;
  const modelType = String(pipe?.model?.config?.model_type || '').toLowerCase();
  if (modelType === 'moonshine') return false;
  return true;
}

export function resolveMaxTargetPositions(pipe, modelId = activeModelId) {
  const spec = getModelSpec(modelId);
  const cfgVal = Number(
    pipe?.model?.config?.max_target_positions ??
      pipe?.model?.generation_config?.max_length ??
      spec?.maxTargetPositions ??
      448
  );
  return Number.isFinite(cfgVal) && cfgVal >= 32 ? cfgVal : 448;
}

/**
 * Builds and caches Whisper `<|startofprev|> ... <|startoftranscript|> [<|en|> <|transcribe|>] <|notimestamps|>`
 * decoder_input_ids for medical/radiology vocabulary biasing (supported by @huggingface/transformers v3).
 */
export function buildWhisperPromptDecoderIds(pipe, promptText, modelId = activeModelId) {
  if (!resolveSupportsPromptBias(pipe, modelId)) return null;

  const clean = String(promptText || '').trim();
  if (!clean) return null;

  const key = `${modelId}|${clean}`;
  if (pipe === cachedPromptPipe && key === cachedPromptKey) return cachedDecoderInputIds;

  try {
    const tokenizer = pipe?.tokenizer;
    const genCfg = pipe?.model?.generation_config;
    if (!tokenizer || !genCfg || typeof tokenizer.encode !== 'function') {
      return null;
    }

    const addedTokenEntry =
      typeof tokenizer.added_tokens_map?.get === 'function'
        ? tokenizer.added_tokens_map.get('<|startofprev|>')?.id
        : tokenizer.added_tokens_map?.['<|startofprev|>'];
    const startOfPrev =
      genCfg.prev_sot_token_id ??
      addedTokenEntry ??
      tokenizer.model?.tokens_to_ids?.get?.('<|startofprev|>') ??
      tokenizer.encode('<|startofprev|>', { add_special_tokens: false })?.[0];
    const sot = genCfg.decoder_start_token_id;
    const noTs = genCfg.no_timestamps_token_id;

    if (!Number.isInteger(startOfPrev) || !Number.isInteger(sot) || !Number.isInteger(noTs)) {
      return null;
    }

    const rawEos = genCfg.eos_token_id ?? pipe?.model?.config?.eos_token_id;
    const eosTokenId = Array.isArray(rawEos)
      ? Number(rawEos[0])
      : Number.isInteger(Number(rawEos))
        ? Number(rawEos)
        : 50257;

    const promptTokens = tokenizer
      .encode(clean, { add_special_tokens: false })
      .map(Number)
      .filter((n) => Number.isInteger(n) && n >= 0 && n < eosTokenId)
      .slice(0, WHISPER_MAX_PROMPT_TOKENS);

    if (promptTokens.length === 0) return null;

    const isMultilingual = Boolean(genCfg.is_multilingual || genCfg.lang_to_id);
    let ids;
    if (isMultilingual) {
      const langId =
        genCfg.lang_to_id?.['<|en|>'] ??
        genCfg.lang_to_id?.en ??
        tokenizer.model?.tokens_to_ids?.get?.('<|en|>');
      const taskId =
        genCfg.task_to_id?.transcribe ??
        tokenizer.model?.tokens_to_ids?.get?.('<|transcribe|>');
      if (!Number.isInteger(langId) || !Number.isInteger(taskId)) {
        return null;
      }
      ids = [startOfPrev, ...promptTokens, sot, langId, taskId, noTs];
    } else {
      ids = [startOfPrev, ...promptTokens, sot, noTs];
    }

    if (!ids.every(Number.isInteger)) return null;

    cachedPromptPipe = pipe;
    cachedPromptKey = key;
    cachedDecoderInputIds = ids;
    return ids;
  } catch {
    return null;
  }
}

async function runWithTemperatureFallback(decodeFn) {
  let bestText = '';
  let bestRatio = Infinity;

  for (const temperature of TEMP_FALLBACK_SCHEDULE) {
    const candidate = await decodeFn(temperature);
    const ratio = computeTextCompressionRatio(candidate);
    if (ratio < bestRatio) {
      bestRatio = ratio;
      bestText = candidate;
    }
    if (ratio <= REPETITION_COMPRESSION_THRESHOLD) {
      return candidate;
    }
  }

  return bestText;
}

async function decodeSegment(pipe, seg, basePrompt = '', opts = {}) {
  // Branch 0: Parakeet-TDT-0.6B-v2 (native punctuation, timestamps & word confidence)
  if (pipe?.isParakeet && pipe?.engine) {
    const res = await pipe.engine.transcribe(seg, {
      lowConfidenceThreshold: opts.lowConfidenceThreshold,
      timeOffsetMs: opts.timeOffsetMs || 0,
    });
    return {
      text: String(res?.text || ''),
      usedPromptBias: false,
      words: Array.isArray(res?.words) ? res.words : [],
      lowConfidenceWords: Array.isArray(res?.lowConfidenceWords) ? res.lowConfidenceWords : [],
    };
  }

  const segSec = seg.length / 16000;
  const modelType = String(pipe?.model?.config?.model_type || '').toLowerCase();
  const maxTargetPositions = resolveMaxTargetPositions(pipe, activeModelId);
  const isMultilingual = isMultilingualWhisperModel(pipe, activeModelId);

  // Branch 1: Moonshine (no <|startofprev|>, explicit max_new_tokens >= 16 override for <1s clips)
  if (modelType === 'moonshine') {
    const requestedMoonshine = Math.max(16, Math.ceil(segSec * 8));
    const maxNewTokens = Math.min(Math.max(16, maxTargetPositions - 4), requestedMoonshine);
    const text = await runWithTemperatureFallback(async (temperature) => {
      const output = await pipe(seg, {
        max_new_tokens: Math.max(16, maxNewTokens),
        return_timestamps: false,
        ...(temperature > 0
          ? { do_sample: true, temperature }
          : { do_sample: false, temperature: 0 }),
      });
      return String(output?.text || '');
    });
    return { text, usedPromptBias: false };
  }

  // Branch 2: Whisper with prompt biasing (only when supportsPromptBias !== false)
  const canPromptBias = resolveSupportsPromptBias(pipe, activeModelId);
  const requestedMaxNewTokens = Math.min(220, Math.max(64, Math.ceil(segSec * 12)));

  let effectivePrompt = '';
  const hasFormulary = Array.isArray(opts.formularyPromptTerms) && opts.formularyPromptTerms.length > 0;
  if (canPromptBias && !opts.skipPrompt && (basePrompt || hasFormulary || rollingTailText)) {
    const tokenizerEncodeFn =
      typeof pipe?.tokenizer?.encode === 'function'
        ? (t) => pipe.tokenizer.encode(t, { add_special_tokens: false })
        : undefined;
    const enrichedBase = hasFormulary
      ? mergeFormularyPromptTerms(basePrompt, opts.formularyPromptTerms, {
          maxTerms: MAX_FORMULARY_PROMPT_TERMS,
          maxTotalTokens: 160,
          tokenizerEncodeFn,
        })
      : basePrompt;
    effectivePrompt = buildRollingContextPrompt(enrichedBase, rollingTailText, {
      maxTotalTokens: hasFormulary ? WHISPER_MAX_PROMPT_TOKENS : 150,
      tokenizerEncodeFn,
    });
  }

  const promptIds = effectivePrompt ? buildWhisperPromptDecoderIds(pipe, effectivePrompt) : null;
  if (
    promptIds &&
    typeof pipe?.processor === 'function' &&
    typeof pipe?.model?.generate === 'function'
  ) {
    const maxNewTokens = Math.min(
      requestedMaxNewTokens,
      Math.max(16, maxTargetPositions - 4 - promptIds.length)
    );
    try {
      const features = await pipe.processor(seg);
      const text = await runWithTemperatureFallback(async (temperature) => {
        const logitsProcessor = new LogitsProcessorList();
        logitsProcessor.push(
          new GeneratedOnlyRepetitionGuardProcessor(promptIds.length, {
            noRepeatNgramSize: 4,
            repetitionPenalty: 1.12,
          })
        );

        const generated = await pipe.model.generate({
          inputs: features.input_features,
          decoder_input_ids: promptIds,
          max_new_tokens: maxNewTokens,
          return_timestamps: false,
          no_repeat_ngram_size: 0,
          repetition_penalty: 1.0,
          logits_processor: logitsProcessor,
          ...(temperature > 0
            ? { do_sample: true, temperature }
            : { do_sample: false, temperature: 0 }),
        });

        const seqTensor = Array.isArray(generated) ? generated[0] : generated?.[0] ?? generated;
        const rawIds = seqTensor?.tolist ? seqTensor.tolist().map(Number) : [];
        const speechIds = rawIds.length > promptIds.length ? rawIds.slice(promptIds.length) : rawIds;
        return String(pipe.tokenizer.decode(speechIds, { skip_special_tokens: true }) || '');
      });
      return { text, usedPromptBias: true };
    } catch (err) {
      if (activeDevice === 'webgpu' || webgpuDeviceLost) {
        throw err;
      }
      // Safe fallback to unprompted pipeline decoding if prompt conditioning fails on CPU runtime
    }
  }

  // Branch 3: Whisper without prompt bias (distil-medium.en, distil-small.en, or empty prompt)
  // ALWAYS lock multilingual Whisper (whisper-small, whisper-large-v3-turbo) to English transcription!
  const clampedMaxNewTokens = Math.min(requestedMaxNewTokens, Math.max(16, maxTargetPositions - 4));
  const initTokensLen = isMultilingual ? 4 : 2;

  const text = await runWithTemperatureFallback(async (temperature) => {
    const logitsProcessor = new LogitsProcessorList();
    logitsProcessor.push(
      new GeneratedOnlyRepetitionGuardProcessor(initTokensLen, {
        noRepeatNgramSize: 4,
        repetitionPenalty: 1.12,
      })
    );

    const output = await pipe(seg, {
      max_new_tokens: clampedMaxNewTokens,
      return_timestamps: false,
      ...(isMultilingual ? { language: 'english', task: 'transcribe' } : {}),
      no_repeat_ngram_size: 0,
      repetition_penalty: 1.0,
      logits_processor: logitsProcessor,
      ...(temperature > 0
        ? { do_sample: true, temperature }
        : { do_sample: false, temperature: 0 }),
    });
    return String(output?.text || '');
  });

  return { text, usedPromptBias: false };
}

const RESIDUAL_COMMAND_LINE_RE =
  /^(?:actually\s+|sorry\s+|wait\s+|please\s+|okay\s+|ok\s+)?(?:remove|delete|cancel|clear|omit|drop)\s+\S+(?:\s+\S+){0,5}[.!?,;\s]*$/i;

function appendRollingTail(text) {
  const filtered = filterWhisperSilenceArtifacts(String(text || '').trim());
  if (!filtered) return;
  // Never poison rolling Whisper prompt with bracketed meta tags or repetition loops
  if (/[\[\]<>]/.test(filtered)) return;
  if (hasRepetitiveHallucinationLoop(filtered) || computeTextCompressionRatio(filtered) > 2.2) return;

  const { cleanedText } = preprocessTranscriptCommands(filtered);
  const filteredLines = String(cleanedText || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !RESIDUAL_COMMAND_LINE_RE.test(line));
  const clean = filteredLines
    .join(' ')
    .replace(/\s*\.\s*(?:\.\s*)+/g, '. ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean || /^[\s.,;:!?]+$/.test(clean)) return;

  const combined = rollingTailText ? `${rollingTailText} ${clean}` : clean;
  const words = combined.split(/\s+/);
  rollingTailText = words.length > 45 ? words.slice(words.length - 45).join(' ') : combined;
}

/**
 * Split long 16kHz audio (>18s) at natural low-energy silence pauses (between sentences)
 * so Whisper decodes clean 10-18s windows without 30s stride hallucination ("[Music]").
 */
export function segmentAudioBySilence(
  audio16k,
  targetMinSec = 10,
  targetMaxSec = 18,
  hardMaxSec = 24,
  overlapMs = 0
) {
  const sr = 16000;
  if (audio16k.length <= hardMaxSec * sr) {
    return [audio16k];
  }

  const frameSize = 320; // 20ms
  const numFrames = Math.floor(audio16k.length / frameSize);
  const frameRms = new Float32Array(numFrames);
  for (let f = 0; f < numFrames; f++) {
    let sq = 0;
    const base = f * frameSize;
    for (let j = 0; j < frameSize; j++) {
      const v = audio16k[base + j];
      sq += v * v;
    }
    frameRms[f] = Math.sqrt(sq / frameSize);
  }

  const overlapSamples = Math.max(0, Math.round((Number(overlapMs || 0) / 1000) * sr));
  const segments = [];
  let startSample = 0;
  while (startSample < audio16k.length) {
    const remaining = audio16k.length - startSample;
    if (remaining <= hardMaxSec * sr) {
      segments.push(audio16k.subarray(startSample));
      break;
    }

    const searchStartFrame = Math.floor((startSample + targetMinSec * sr) / frameSize);
    const searchEndFrame = Math.min(
      numFrames - 1,
      Math.floor((startSample + targetMaxSec * sr) / frameSize)
    );

    // Find the quietest 160ms window (8 consecutive frames) inside [targetMinSec, targetMaxSec]
    let bestFrame = searchEndFrame;
    let bestEnergy = Infinity;
    for (let f = searchStartFrame; f <= searchEndFrame - 8; f++) {
      let avg = 0;
      for (let k = 0; k < 8; k++) avg += frameRms[f + k];
      avg /= 8;
      if (avg < bestEnergy) {
        bestEnergy = avg;
        bestFrame = f + 4;
      }
    }

    const splitSample = Math.max(startSample + frameSize, bestFrame * frameSize);
    segments.push(audio16k.subarray(startSample, splitSample));
    // Only back up by overlapSamples on forced splits inside continuous speech (bestEnergy >= 0.015).
    // On a clean silence pause (bestEnergy < 0.015), start cleanly inside the quiet window at splitSample
    // so we don't capture a clipped trailing phoneme from the prior word followed by silence.
    const isSilencePause = Number.isFinite(bestEnergy) && bestEnergy < 0.015;
    startSample = isSilencePause
      ? splitSample
      : Math.max(startSample + frameSize, splitSample - overlapSamples);
  }

  return segments;
}

/**
 * Transcribe 16kHz mono Float32Array PCM entirely in-browser via WebGPU or WASM STT.
 * Calls are serialized through a lightweight queue so ORT sessions never overlap.
 */
export function transcribeAudioInBrowser(float32Pcm16k, backendUrl, optionsOrProgress = null) {
  const opts =
    typeof optionsOrProgress === 'function'
      ? { onProgress: optionsOrProgress }
      : optionsOrProgress && typeof optionsOrProgress === 'object'
        ? optionsOrProgress
        : {};

  const run = async () => {
    const t0 = performance.now();
    const resolvedModelOption =
      opts.modelId ?? (hasInitializedOnce ? requestedModelId : DEFAULT_MODEL_ID);
    const initOpts = {
      modelId: resolvedModelOption,
      variantKey: opts.variantKey,
      device: opts.device,
      dtype: opts.dtype,
      budgetMB: opts.budgetMB,
      ortDir: opts.ortDir,
      customCache: opts.customCache,
      ...(opts.pipelineFactory ? { pipelineFactory: opts.pipelineFactory } : {}),
      ...(opts.parakeetSessionFactory ? { parakeetSessionFactory: opts.parakeetSessionFactory } : {}),
      ...(opts.parakeetModelLoader ? { parakeetModelLoader: opts.parakeetModelLoader } : {}),
      ...(opts.nowFn ? { nowFn: opts.nowFn } : {}),
      ...(opts.webgpuSpeedGuardMaxMs !== undefined
        ? { webgpuSpeedGuardMaxMs: opts.webgpuSpeedGuardMaxMs }
        : {}),
      ...(opts.webgpuSanityMaxMs !== undefined ? { webgpuSanityMaxMs: opts.webgpuSanityMaxMs } : {}),
      ...(opts.ensureCachedFn !== undefined ? { ensureCachedFn: opts.ensureCachedFn } : {}),
      ...(Array.isArray(opts.pinnedModelIds) ? { pinnedModelIds: opts.pinnedModelIds } : {}),
      onProgress: opts.onProgress,
    };

    let pipe = await initWasmStt(backendUrl, initOpts);

    if (opts.resetContext === true) {
      resetSessionContext();
    }

    const audio = float32Pcm16k instanceof Float32Array ? float32Pcm16k : new Float32Array(float32Pcm16k);
    if (audio.length < 800) {
      return {
        text: '',
        latencyMs: 0,
        durationSec: 0,
        segmentsDecoded: 0,
        engine: activeModelId ? `${activeModelId.split('/').pop()}-${activeDevice}` : '',
        modelId: activeModelId,
        variantKey: activeVariantKey,
        runtimeBackend: activeDevice,
        degradedFromWebGpu,
        degradedReason,
        sttThreads: activeThreads,
        crossOriginIsolated: Boolean(globalThis.crossOriginIsolated),
        usedPromptBias: false,
      };
    }

    const basePrompt = opts.skipPrompt ? '' : String(opts.initialPrompt || '').trim();
    const segments = segmentAudioBySilence(audio, 10, 18, 22, 150);
    const parts = [];
    const collectedWords = [];
    const collectedLowConfWords = [];
    let usedPromptBias = false;
    let segTimeOffsetMs = 0;

    for (const seg of segments) {
      if (seg.length < 800) continue;

      let decoded;
      try {
        if (webgpuDeviceLost && activeDevice === 'webgpu') {
          throw new Error('WebGPU device lost before decode');
        }
        decoded = await decodeSegment(pipe, seg, basePrompt, {
          ...opts,
          timeOffsetMs: segTimeOffsetMs,
        });
      } catch (err) {
        if (activeDevice === 'webgpu' || webgpuDeviceLost) {
          console.warn(
            '[sttEngine] WebGPU runtime decode error; falling back to CPU WASM:',
            err?.message || err
          );
          const wasLost = webgpuDeviceLost;
          degradedFromWebGpu = true;
          degradedReason = wasLost ? 'webgpu-device-lost' : 'webgpu-decode-failed';
          webgpuDeviceLost = false;
          try {
            if (typeof pipe?.dispose === 'function') await pipe.dispose();
          } catch {}
          activePipeRef = null;
          transcriberPromise = null;
          loadedRequestKey = '';
          modelReady = false;
          cachedPromptKey = '';
          cachedPromptPipe = null;
          cachedDecoderInputIds = null;
          pipe = await initWasmStt(backendUrl, {
            ...initOpts,
            forceWasmFallback: true,
          });
          decoded = await decodeSegment(pipe, seg, basePrompt, {
            ...opts,
            timeOffsetMs: segTimeOffsetMs,
          });
        } else {
          throw err;
        }
      }

      segTimeOffsetMs += Math.round((seg.length / 16000) * 1000);
      if (decoded.usedPromptBias) usedPromptBias = true;

      let rawDecodedText = String(decoded.text || '');
      let chunkText = filterWhisperSilenceArtifacts(rawDecodedText);
      const isPoisonedPromptOutput =
        decoded.usedPromptBias &&
        ((rawDecodedText.trim().length > 0 && !chunkText) ||
          (chunkText &&
            (hasRepetitiveHallucinationLoop(chunkText) ||
              computeTextCompressionRatio(chunkText) > 2.2)));

      if (isPoisonedPromptOutput) {
        // Prompt conditioning produced an artifact/loop (e.g. "[end of transcript]"):
        // immediately clear rolling context to cure poisoning and retry this segment once unprompted!
        resetSessionContext();
        try {
          const retryDecoded = await decodeSegment(pipe, seg, '', { ...opts, skipPrompt: true });
          rawDecodedText = String(retryDecoded.text || '');
          chunkText = filterWhisperSilenceArtifacts(rawDecodedText);
        } catch {
          chunkText = '';
        }
      }

      if (chunkText && (hasRepetitiveHallucinationLoop(chunkText) || computeTextCompressionRatio(chunkText) > 2.4)) {
        resetSessionContext();
        chunkText = '';
      }

      if (chunkText) {
        if (parts.length > 0) {
          chunkText = deduplicateSplitOverlap(parts[parts.length - 1], chunkText);
        } else if (opts.previousSegmentText) {
          chunkText = deduplicateSplitOverlap(opts.previousSegmentText, chunkText);
        }
      }

      if (chunkText) {
        if (Array.isArray(decoded.words) && decoded.words.length > 0) {
          const baseIdx = collectedWords.length;
          for (const w of decoded.words) {
            collectedWords.push(w);
          }
          if (Array.isArray(decoded.lowConfidenceWords)) {
            for (const lc of decoded.lowConfidenceWords) {
              collectedLowConfWords.push({
                ...lc,
                index: baseIdx + Number(lc.index || 0),
              });
            }
          }
        }
        parts.push(chunkText);
        if (!opts.skipPrompt && !isPoisonedPromptOutput) {
          appendRollingTail(chunkText);
        }
      }
    }

    const text = parts.join(' ').replace(/\s+/g, ' ').trim();
    const latencyMs = Math.round(performance.now() - t0);
    const durationSec = +(audio.length / 16000).toFixed(2);

    return {
      text,
      latencyMs,
      durationSec,
      segmentsDecoded: segments.length,
      engine: activeModelId === PARAKEET_MODEL_ID
        ? 'parakeet-tdt'
        : activeModelId
          ? `${activeModelId.split('/').pop()}-${activeDevice}`
          : '',
      modelId: activeModelId,
      variantKey: activeVariantKey,
      runtimeBackend: activeDevice,
      degradedFromWebGpu,
      degradedReason,
      sttThreads: activeThreads,
      crossOriginIsolated: Boolean(globalThis.crossOriginIsolated),
      usedPromptBias,
      ...(collectedWords.length > 0 ? { words: collectedWords } : {}),
      ...(collectedLowConfWords.length > 0 ? { lowConfidenceWords: collectedLowConfWords } : {}),
    };
  };

  const task = transcriptionQueue.then(run, run);
  transcriptionQueue = task.catch(() => {});
  return task;
}

/**
 * Compact Int16 PCM Base64 codec for fast local extension IPC (never sent over network!).
 */
export function encodeFloat32ToInt16Base64(float32) {
  const int16 = new Int16Array(float32.length);
  for (let i = 0; i < float32.length; i++) {
    const s = Math.max(-1, Math.min(1, float32[i]));
    int16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  const bytes = new Uint8Array(int16.buffer);
  let bin = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
  }
  return btoa(bin);
}

export function decodeInt16Base64ToFloat32(base64) {
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const int16 = new Int16Array(bytes.buffer);
  const float32 = new Float32Array(int16.length);
  for (let i = 0; i < int16.length; i++) {
    float32[i] = int16[i] / 32768;
  }
  return float32;
}
