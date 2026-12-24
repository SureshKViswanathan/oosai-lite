/**
 * Dedicated Web Worker — Unified Live Streaming ASR (Moonshine Streaming + Sherpa Zipformer2 WASM)
 * - Routes `moonshine-*` models to `moonshineStreamEngine.js` (v2.0 sliding-window streaming)
 *   and legacy `sherpa-zipformer-en` models to `zipformerEngine.js` behind a unified protocol.
 * - Strictly isolated from `sttWorker` so background commit polish NEVER blocks live streaming!
 * - Strictly zero browserApi.js / extApi.runtime / extApi.storage imports.
 * - Resolves ONNX Runtime Web WASM binaries from same-origin ${location.origin}/vendor/ort/.
 */

import * as zipformerEngine from '../wasm/zipformerEngine.js';
import * as moonshineStreamEngine from '../wasm/moonshineStreamEngine.js';
import {
  CLIENT_CACHE_DEFAULT_BUDGET_MB,
  DEFAULT_STREAMING_MODEL_ID,
  getModelSpec,
} from '../../../shared/modelCatalog.js';

let activeDownloadAbort = null;
let activeBackendKind = 'zipformer'; // 'moonshine' | 'zipformer'

export function isMoonshineStreamModel(modelId) {
  return /moonshine/i.test(String(modelId || ''));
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
  return new Float32Array(0);
}

async function handleInit(requestId, payload = {}) {
  const backendUrl = String(payload.backendUrl || '').replace(/\/+$/, '');
  const rawModelId = payload.modelId || DEFAULT_STREAMING_MODEL_ID;
  const spec = getModelSpec(rawModelId);
  const resolvedModelId = spec ? spec.id : rawModelId;
  const useMoonshine = isMoonshineStreamModel(resolvedModelId);
  const variantKey = payload.variantKey || (useMoonshine ? 'cpu-q8' : 'cpu-int8');
  const budgetMB = payload.budgetMB ?? CLIENT_CACHE_DEFAULT_BUDGET_MB;
  const pinnedModelIds = Array.from(
    new Set([resolvedModelId, ...(Array.isArray(payload.pinnedModelIds) ? payload.pinnedModelIds : [])].filter(Boolean))
  );
  const onProgress = (info) => postProgress(requestId, info);

  if (activeDownloadAbort) {
    try { activeDownloadAbort.abort(); } catch {}
  }
  activeDownloadAbort = new AbortController();
  const { signal } = activeDownloadAbort;

  try {
    // Never retain two streaming engines simultaneously in WASM RAM when switching backends
    if (useMoonshine && activeBackendKind !== 'moonshine') {
      await zipformerEngine.disposeZipformerStream().catch(() => {});
    } else if (!useMoonshine && activeBackendKind === 'moonshine') {
      await moonshineStreamEngine.disposeMoonshineStream().catch(() => {});
    }

    if (useMoonshine) {
      const info = await moonshineStreamEngine.initMoonshineStream(backendUrl, {
        modelId: resolvedModelId,
        variantKey,
        budgetMB,
        pinnedModelIds,
        ortDir: resolveOrtDir(),
        skipCache: Boolean(payload.skipCache),
        force: Boolean(payload.force),
        hotwords: Array.isArray(payload.hotwords) ? payload.hotwords : undefined,
        pipelineFactory: payload.pipelineFactory,
        sessionFactory: payload.sessionFactory,
        signal,
        onProgress,
      });
      activeBackendKind = 'moonshine';
      return {
        ...info,
        streamBackend: 'moonshine',
        ortDir: resolveOrtDir(),
      };
    }

    const info = await zipformerEngine.initZipformerStream(backendUrl, {
      modelId: resolvedModelId,
      variantKey,
      budgetMB,
      pinnedModelIds,
      ortDir: resolveOrtDir(),
      skipCache: Boolean(payload.skipCache),
      force: Boolean(payload.force),
      hotwords: Array.isArray(payload.hotwords) ? payload.hotwords : undefined,
      beamSize: payload.beamSize,
      contextScore: payload.contextScore,
      signal,
      onProgress,
    });
    activeBackendKind = 'zipformer';
    return {
      ...info,
      streamBackend: 'zipformer',
      ortDir: resolveOrtDir(),
    };
  } finally {
    if (activeDownloadAbort?.signal === signal) {
      activeDownloadAbort = null;
    }
  }
}

async function handleMessage(msg) {
  const { id, op, payload = {} } = msg || {};
  if (!op) {
    throw new Error('streamWorker message missing op');
  }

  switch (op) {
    case 'INIT':
      return handleInit(id, payload);

    case 'START_STREAM':
      if (activeBackendKind === 'moonshine') {
        return moonshineStreamEngine.startMoonshineUtterance({
          utteranceId: payload.utteranceId,
          hotwords: payload.hotwords,
        });
      }
      return zipformerEngine.startZipformerUtterance({
        utteranceId: payload.utteranceId,
        hotwords: payload.hotwords,
        beamSize: payload.beamSize,
        contextScore: payload.contextScore,
      });

    case 'FEED_PCM': {
      const pcm = resolvePcmFloat32(payload);
      if (activeBackendKind === 'moonshine') {
        return moonshineStreamEngine.feedMoonshinePcm(pcm, {
          utteranceId: payload.utteranceId,
        });
      }
      return zipformerEngine.feedZipformerPcm(pcm, {
        utteranceId: payload.utteranceId,
      });
    }

    case 'FLUSH_UTTERANCE':
      if (activeBackendKind === 'moonshine') {
        return moonshineStreamEngine.flushMoonshineUtterance({
          utteranceId: payload.utteranceId,
          resetAfter: payload.resetAfter !== false,
        });
      }
      return zipformerEngine.flushZipformerUtterance({
        utteranceId: payload.utteranceId,
        tailSilenceSec: payload.tailSilenceSec,
        resetAfter: payload.resetAfter !== false,
      });

    case 'UPDATE_HOTWORDS':
      if (activeBackendKind === 'moonshine') {
        return moonshineStreamEngine.updateMoonshineHotwords(payload.hotwords || []);
      }
      return zipformerEngine.updateZipformerHotwords(payload.hotwords || [], {
        beamSize: payload.beamSize,
        contextScore: payload.contextScore,
      });

    case 'RESET_STREAM':
      if (activeBackendKind === 'moonshine') {
        return moonshineStreamEngine.resetMoonshineUtterance(payload.utteranceId || 0);
      }
      return zipformerEngine.resetZipformerUtterance(payload.utteranceId || 0);

    case 'TRANSCRIBE_PCM': {
      const pcm = resolvePcmFloat32(payload);
      const useMoonshine = payload.modelId
        ? isMoonshineStreamModel(payload.modelId)
        : activeBackendKind === 'moonshine';
      if (useMoonshine) {
        return moonshineStreamEngine.transcribeMoonshinePcm(pcm, payload.backendUrl || '', {
          modelId: payload.modelId,
          variantKey: payload.variantKey || 'cpu-q8',
          budgetMB: payload.budgetMB,
          pinnedModelIds: payload.pinnedModelIds,
          hotwords: payload.hotwords,
          ortDir: resolveOrtDir(),
        });
      }
      return zipformerEngine.transcribeStreamingPcm(pcm, payload.backendUrl || '', {
        modelId: payload.modelId,
        variantKey: payload.variantKey,
        budgetMB: payload.budgetMB,
        pinnedModelIds: payload.pinnedModelIds,
        hotwords: payload.hotwords,
        beamSize: payload.beamSize,
        contextScore: payload.contextScore,
        ortDir: resolveOrtDir(),
      });
    }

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
      const zRes = await zipformerEngine.disposeZipformerStream().catch(() => ({ disposed: true }));
      const mRes = await moonshineStreamEngine.disposeMoonshineStream().catch(() => ({ disposed: true }));
      activeBackendKind = 'zipformer';
      return { disposed: Boolean(zRes?.disposed && mRes?.disposed) };
    }

    case 'STATUS': {
      const rt =
        activeBackendKind === 'moonshine'
          ? moonshineStreamEngine.getMoonshineRuntimeInfo()
          : zipformerEngine.getZipformerRuntimeInfo();
      return {
        ...rt,
        streamBackend: activeBackendKind,
        downloading: Boolean(activeDownloadAbort),
        ortDir: resolveOrtDir(),
      };
    }

    default:
      throw new Error(`Unsupported streamWorker op: ${op}`);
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
        code: err?.code || err?.name || 'STREAM_WORKER_ERROR',
      });
    }
  });
}

export { handleMessage, resolveOrtDir };
