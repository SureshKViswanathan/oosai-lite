/**
 * Dedicated Web Worker — Speech-to-Text (STT) & OPFS Model Cache Runner
 * - Strictly isolated: ZERO browserApi.js / extApi.runtime / extApi.storage imports.
 * - Resolves ONNX Runtime Web WASM binaries from same-origin ${location.origin}/vendor/ort/.
 * - Handles transferable Float32Array PCM buffers and emits PROGRESS events during OPFS caching.
 */

import * as sttEngine from '../wasm/sttEngine.js';
import { probeClientHardware } from '../common/hardwareProbe.js';
import {
  ensureModelCached,
  getBudgetStatus,
  clearInactiveModels,
  createTransformersCustomCache,
} from '../common/modelCacheManager.js';
import {
  CLIENT_CACHE_DEFAULT_BUDGET_MB,
  getModelSpec,
} from '../../../shared/modelCatalog.js';

let activeDownloadAbort = null;
let lastInitCacheContext = {
  backendUrl: '',
  primaryModelId: '',
  budgetMB: CLIENT_CACHE_DEFAULT_BUDGET_MB,
  pinnedModelIds: [],
  skipCache: false,
};

function makeEnsureCachedFn({
  backendUrl,
  primaryModelId,
  budgetMB,
  pinnedModelIds = [],
  onPinnedChange = null,
  signal = null,
  onProgress = null,
}) {
  const normPrimary = getModelSpec(primaryModelId)?.id || primaryModelId;
  return async (targetModelId, targetVariantKey = null) => {
    if (signal?.aborted) {
      const abortErr = new Error('STT initialization aborted');
      abortErr.name = 'AbortError';
      abortErr.code = 'ABORT_ERR';
      throw abortErr;
    }
    const normTarget = getModelSpec(targetModelId)?.id || targetModelId;
    // When falling back to a different STT model (e.g. WebGPU turbo -> CPU whisper-small),
    // unpin the failing primary STT model so LRU eviction can reclaim its cache space cleanly.
    const stepPinned = Array.from(
      new Set(
        [
          ...(Array.isArray(pinnedModelIds) ? pinnedModelIds : []).filter((id) => {
            const normId = getModelSpec(id)?.id || id;
            if (normTarget !== normPrimary && normId === normPrimary) return false;
            return true;
          }),
          normTarget,
        ].filter(Boolean)
      )
    );
    if (typeof onPinnedChange === 'function') {
      onPinnedChange(stepPinned);
    }
    return ensureModelCached(backendUrl, normTarget, targetVariantKey || null, {
      budgetMB,
      pinnedModelIds: stepPinned,
      signal,
      onProgress,
    });
  };
}

function resolveOrtDir() {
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

function resolvePcmFloat32(payload) {
  if (payload?.pcm instanceof Float32Array) {
    return payload.pcm;
  }
  if (payload?.pcm instanceof ArrayBuffer) {
    return new Float32Array(payload.pcm);
  }
  if (payload?.pcmBuffer instanceof ArrayBuffer) {
    return new Float32Array(payload.pcmBuffer);
  }
  if (ArrayBuffer.isView(payload?.pcm)) {
    return new Float32Array(
      payload.pcm.buffer,
      payload.pcm.byteOffset,
      Math.floor(payload.pcm.byteLength / Float32Array.BYTES_PER_ELEMENT)
    );
  }
  if (Array.isArray(payload?.pcm)) {
    return new Float32Array(payload.pcm);
  }
  throw new Error('TRANSCRIBE requires Float32Array or ArrayBuffer PCM payload');
}

async function handleInit(requestId, payload = {}) {
  const backendUrl = String(payload.backendUrl || '').replace(/\/+$/, '');
  const rawModelId = payload.modelId || sttEngine.DEFAULT_MODEL_ID;
  const spec = getModelSpec(rawModelId);
  const resolvedModelId = spec ? spec.id : rawModelId;
  const variantKey = payload.variantKey || null;
  const budgetMB = payload.budgetMB ?? CLIENT_CACHE_DEFAULT_BUDGET_MB;
  const pinnedModelIds = Array.isArray(payload.pinnedModelIds) ? payload.pinnedModelIds : [];
  const onProgress = (info) => postProgress(requestId, info);

  if (activeDownloadAbort) {
    try { activeDownloadAbort.abort(); } catch {}
  }
  activeDownloadAbort = new AbortController();
  const { signal } = activeDownloadAbort;

  lastInitCacheContext = {
    backendUrl,
    primaryModelId: resolvedModelId,
    budgetMB,
    pinnedModelIds: [...pinnedModelIds],
    skipCache: payload.skipCache === true,
  };

  try {
    let activePinned = [...pinnedModelIds];
    const ensureCachedFn =
      backendUrl && payload.skipCache !== true
        ? makeEnsureCachedFn({
            backendUrl,
            primaryModelId: resolvedModelId,
            budgetMB,
            pinnedModelIds,
            onPinnedChange: (nextPinned) => {
              activePinned = nextPinned;
              lastInitCacheContext.pinnedModelIds = [...nextPinned];
            },
            signal,
            onProgress,
          })
        : null;

    if (signal.aborted) {
      const abortErr = new Error('STT initialization aborted');
      abortErr.name = 'AbortError';
      abortErr.code = 'ABORT_ERR';
      throw abortErr;
    }

    const customCache = backendUrl
      ? createTransformersCustomCache(backendUrl, {
          budgetMB,
          getPinnedModelIds: () => activePinned,
        })
      : null;

    await sttEngine.initWasmStt(backendUrl, {
      modelId: resolvedModelId,
      variantKey,
      device: payload.device,
      dtype: payload.dtype,
      budgetMB,
      ortDir: resolveOrtDir(),
      customCache,
      ensureCachedFn,
      pinnedModelIds,
      forceWebGpuRetry: Boolean(payload.forceWebGpuRetry),
      ...(payload.webgpuSanityMaxMs !== undefined
        ? { webgpuSanityMaxMs: payload.webgpuSanityMaxMs }
        : {}),
      ...(payload.webgpuSpeedGuardMaxMs !== undefined
        ? { webgpuSpeedGuardMaxMs: payload.webgpuSpeedGuardMaxMs }
        : {}),
      onProgress,
    });

    const rt = sttEngine.getSttRuntimeInfo();
    let evictedBytes = 0;
    let evictedModels = [];
    // If WebGPU sanity probe stepped down due to WEBGPU_TOO_SLOW, immediately evict the
    // oversized slow WebGPU model from OPFS so cache stays lean under <= 1 GB.
    if (
      rt.degradedFromWebGpu &&
      rt.degradedReason === 'webgpu-too-slow' &&
      rt.modelId &&
      rt.modelId !== resolvedModelId
    ) {
      const keepActive = Array.from(
        new Set(
          [
            ...activePinned.filter((id) => (getModelSpec(id)?.id || id) !== resolvedModelId),
            rt.modelId,
          ].filter(Boolean)
        )
      );
      const evictRes = await clearInactiveModels(keepActive, { budgetMB }).catch(() => null);
      if (evictRes) {
        evictedBytes = Number(evictRes.freedBytes || 0);
        evictedModels = Array.isArray(evictRes.removedModels) ? evictRes.removedModels : [];
      }
    }

    return {
      ...rt,
      ortDir: resolveOrtDir(),
      ...(evictedBytes > 0 || evictedModels.length > 0 ? { evictedBytes, evictedModels } : {}),
    };
  } finally {
    if (activeDownloadAbort?.signal === signal) {
      activeDownloadAbort = null;
    }
  }
}

async function handleTranscribe(requestId, payload = {}) {
  const float32Pcm = resolvePcmFloat32(payload);
  const backendUrl = String(payload.backendUrl || lastInitCacheContext.backendUrl || '').replace(/\/+$/, '');
  const onProgress = (info) => postProgress(requestId, info);
  const budgetMB = payload.budgetMB ?? lastInitCacheContext.budgetMB;
  const pinnedModelIds = Array.isArray(payload.pinnedModelIds)
    ? payload.pinnedModelIds
    : lastInitCacheContext.pinnedModelIds;
  const ensureCachedFn =
    backendUrl && !lastInitCacheContext.skipCache
      ? makeEnsureCachedFn({
          backendUrl,
          primaryModelId: payload.modelId || lastInitCacheContext.primaryModelId || sttEngine.DEFAULT_MODEL_ID,
          budgetMB,
          pinnedModelIds,
          onProgress,
        })
      : undefined;

  return sttEngine.transcribeAudioInBrowser(float32Pcm, backendUrl, {
    modelId: payload.modelId,
    variantKey: payload.variantKey,
    device: payload.device,
    dtype: payload.dtype,
    budgetMB,
    pinnedModelIds,
    ...(ensureCachedFn ? { ensureCachedFn } : {}),
    initialPrompt: payload.initialPrompt || '',
    ...(Array.isArray(payload.formularyPromptTerms) && payload.formularyPromptTerms.length > 0
      ? { formularyPromptTerms: payload.formularyPromptTerms }
      : {}),
    skipPrompt: Boolean(payload.skipPrompt),
    ...(payload.resetContext ? { resetContext: true } : {}),
    ...(payload.previousSegmentText ? { previousSegmentText: payload.previousSegmentText } : {}),
    ortDir: resolveOrtDir(),
    onProgress,
  });
}

async function handleMessage(msg) {
  const { id, op, payload = {} } = msg || {};
  if (!op) {
    throw new Error('Worker message missing op');
  }

  switch (op) {
    case 'PROBE':
      return {
        hardware: await probeClientHardware(payload.policy || {}),
        stt: sttEngine.getSttRuntimeInfo(),
        ortDir: resolveOrtDir(),
      };

    case 'INIT':
      return handleInit(id, payload);

    case 'TRANSCRIBE':
      return handleTranscribe(id, payload);

    case 'CANCEL_DOWNLOAD':
      if (activeDownloadAbort) {
        activeDownloadAbort.abort();
        activeDownloadAbort = null;
        return { cancelled: true };
      }
      return { cancelled: false };

    case 'DISPOSE': {
      if (activeDownloadAbort) {
        try { activeDownloadAbort.abort(); } catch {}
        activeDownloadAbort = null;
      }
      lastInitCacheContext = {
        backendUrl: '',
        primaryModelId: '',
        budgetMB: CLIENT_CACHE_DEFAULT_BUDGET_MB,
        pinnedModelIds: [],
        skipCache: false,
      };
      const disposeRes =
        typeof sttEngine.disposeSttPipeline === 'function'
          ? await sttEngine.disposeSttPipeline()
          : { disposed: true };
      return {
        disposed: true,
        hadActivePipeline: Boolean(disposeRes?.hadActivePipeline),
      };
    }

    case 'STATUS': {
      const cache = await getBudgetStatus({ budgetMB: payload.budgetMB }).catch(() => null);
      return {
        ...sttEngine.getSttRuntimeInfo(),
        downloading: Boolean(activeDownloadAbort),
        ortDir: resolveOrtDir(),
        cache,
      };
    }

    case 'CACHE_STATUS':
      return getBudgetStatus({ budgetMB: payload.budgetMB });

    case 'CLEAR_INACTIVE':
      return clearInactiveModels(payload.activeModelIds || [], { budgetMB: payload.budgetMB });

    case 'RESET_CONTEXT':
      if (typeof sttEngine.resetSessionContext === 'function') {
        sttEngine.resetSessionContext();
      }
      return { reset: true };

    default:
      throw new Error(`Unsupported sttWorker op: ${op}`);
  }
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
        code: err?.code || err?.name || 'WORKER_ERROR',
      });
    }
  });
}

export { handleMessage, resolveOrtDir };
