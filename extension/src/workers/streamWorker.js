/**
 * Dedicated Web Worker — True Word-by-Word Streaming ASR (Sherpa-ONNX Zipformer2 WASM)
 * - Strictly isolated from `sttWorker` (Whisper) so background Whisper polish on pause
 *   NEVER blocks live ~250-350 ms word-by-word streaming chunks!
 * - Strictly zero browserApi.js / extApi.runtime / extApi.storage imports.
 * - Resolves ONNX Runtime Web WASM binaries from same-origin ${location.origin}/vendor/ort/.
 * - Handles transferable Float32Array 16 kHz PCM buffers and emits PROGRESS events during OPFS caching.
 */

import * as zipformerEngine from '../wasm/zipformerEngine.js';
import {
  CLIENT_CACHE_DEFAULT_BUDGET_MB,
  DEFAULT_STREAMING_MODEL_ID,
  getModelSpec,
} from '../../../shared/modelCatalog.js';

let activeDownloadAbort = null;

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
  const variantKey = payload.variantKey || 'cpu-int8';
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
    return {
      ...info,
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
      return zipformerEngine.startZipformerUtterance({
        utteranceId: payload.utteranceId,
        hotwords: payload.hotwords,
        beamSize: payload.beamSize,
        contextScore: payload.contextScore,
      });

    case 'FEED_PCM': {
      const pcm = resolvePcmFloat32(payload);
      return zipformerEngine.feedZipformerPcm(pcm, {
        utteranceId: payload.utteranceId,
      });
    }

    case 'FLUSH_UTTERANCE':
      return zipformerEngine.flushZipformerUtterance({
        utteranceId: payload.utteranceId,
        tailSilenceSec: payload.tailSilenceSec,
        resetAfter: payload.resetAfter !== false,
      });

    case 'UPDATE_HOTWORDS':
      return zipformerEngine.updateZipformerHotwords(payload.hotwords || [], {
        beamSize: payload.beamSize,
        contextScore: payload.contextScore,
      });

    case 'RESET_STREAM':
      return zipformerEngine.resetZipformerUtterance(payload.utteranceId || 0);

    case 'TRANSCRIBE_PCM': {
      const pcm = resolvePcmFloat32(payload);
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

    case 'DISPOSE':
      if (activeDownloadAbort) {
        try { activeDownloadAbort.abort(); } catch {}
        activeDownloadAbort = null;
      }
      return zipformerEngine.disposeZipformerStream();

    case 'STATUS':
      return {
        ...zipformerEngine.getZipformerRuntimeInfo(),
        downloading: Boolean(activeDownloadAbort),
        ortDir: resolveOrtDir(),
      };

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
