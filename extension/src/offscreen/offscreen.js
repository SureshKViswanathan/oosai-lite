/**
 * Chrome MV3 Offscreen Document — Dual-Worker Compute Host + USER_MEDIA Live Mic Runner
 * Runs strictly inside the local browser extension origin (zero audio leaves the client!).
 * - Hosts `sttWorker` (persistent Dedicated Worker: STT + OPFS cache + hardware probe)
 * - Hosts `nlpWorker` (ephemeral Dedicated Worker: Clinical NER + Gazetteer + SapBERT,
 *   auto-terminated after 240_000 ms idle with 0 in-flight requests to reclaim OS WASM RAM)
 * - Runs inline VAD + AudioWorklet mic capture (`ExtensionMicEngine`) so plain-HTTP intranet
 *   apps work without --unsafely-treat-insecure-origin-as-secure or per-site mic prompts!
 */

import { extApi, sendRuntimeMessage } from '../common/browserApi.js';
import {
  analyzeFrameWithWasmVad,
  concatFloat32Arrays,
  decodeInt16Base64ToFloat32,
  trimSilence,
} from '../common/audioDsp.js';
import { ExtensionMicEngine, classifySttError } from './micEngine.js';

const DEFAULT_STT_MODEL_ID = 'Xenova/whisper-base.en';
const NLP_IDLE_TIMEOUT_MS = 240_000; // 4 minutes idle -> terminate nlpWorker to free OS WASM RAM
const DEFAULT_DISPOSE_TIMEOUT_MS = 2500;
const MIC_WARMUP_EVENT_DEFER_MS = 20;

function resolveExtensionWorkerUrl(relPath) {
  const clean = String(relPath || '').replace(/^\/+/, '');
  if (
    typeof location !== 'undefined' &&
    /^(?:chrome-extension|moz-extension|safari-web-extension):$/i.test(location.protocol) &&
    location.origin &&
    location.origin !== 'null'
  ) {
    return `${location.origin}/${clean}`;
  }
  return typeof extApi?.runtime?.getURL === 'function' ? extApi.runtime.getURL(clean) : `./${clean}`;
}

let reqSeq = 0;

// ---------------- Persistent STT Dedicated Worker ----------------
let sttWorker = null;
let sttWorkerFactory = (workerUrl) => new Worker(workerUrl, { type: 'module' });
const sttPending = new Map();
let sttInitKey = '';
let sttInitPromise = null;
let sttInitPromiseKey = '';
let activeMicWarmup = null; // { sessionId, modelId, startedAt }
let micWarmupEventDeferMs = MIC_WARMUP_EVENT_DEFER_MS;
let lastSttRuntimeInfo = {
  sttReady: false,
  modelId: DEFAULT_STT_MODEL_ID,
  engine: 'whisper-base.en-wasm',
  sttThreads: 1,
  runtimeBackend: 'wasm',
  degradedFromWebGpu: false,
  degradedReason: null,
  variantKey: null,
  crossOriginIsolated: Boolean(globalThis.crossOriginIsolated),
  sharedArrayBuffer: typeof SharedArrayBuffer !== 'undefined',
};

function forwardDownloadProgress(workerName, data) {
  sendRuntimeMessage({
    ...data,
    worker: workerName,
    type: 'MODEL_DOWNLOAD_PROGRESS',
  }).catch(() => {});

  if (
    workerName === 'stt' &&
    activeMicWarmup &&
    micEngine.sessionId === activeMicWarmup.sessionId
  ) {
    const rawPhase = String(data?.phase || data?.status || 'downloading').toLowerCase();
    // Wait for ensureSttInitialized to complete (including WebGPU sanity probe) before emitting stt_ready
    const phase = rawPhase === 'ready' ? 'loading' : rawPhase || 'downloading';
    const rawPct =
      data?.pct !== undefined
        ? Number(data.pct)
        : data?.progress !== undefined
          ? Number(data.progress)
          : Number(data?.totalBytes || data?.total) > 0
            ? (Number(data.loadedBytes ?? data.loaded ?? 0) / Number(data.totalBytes ?? data.total)) * 100
            : 0;
    const pct = Number.isFinite(rawPct) ? Math.max(0, Math.min(99, Math.round(rawPct))) : 0;
    micEngine.emitSttLoading({
      sessionId: activeMicWarmup.sessionId,
      modelId: data?.modelId || activeMicWarmup.modelId,
      pct,
      phase,
    });
  }
}

function resetSttWorkerState(err) {
  if (sttWorker) {
    try { sttWorker.terminate(); } catch {}
    sttWorker = null;
  }
  sttInitKey = '';
  sttInitPromise = null;
  sttInitPromiseKey = '';
  lastSttRuntimeInfo = {
    ...lastSttRuntimeInfo,
    sttReady: false,
    degradedFromWebGpu: false,
    degradedReason: null,
  };
  for (const [, entry] of sttPending) {
    entry.reject(err || new Error('sttWorker crashed or terminated'));
  }
  sttPending.clear();
}

function ensureSttWorker() {
  if (sttWorker) return sttWorker;
  const workerUrl = resolveExtensionWorkerUrl('workers/sttWorker.js');
  const worker = sttWorkerFactory(workerUrl);

  worker.addEventListener('message', (event) => {
    const data = event?.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'PROGRESS') {
      forwardDownloadProgress('stt', data);
      return;
    }
    const pending = sttPending.get(data.id);
    if (!pending) return;
    sttPending.delete(data.id);
    if (data.ok) {
      pending.resolve(data.result);
    } else {
      const err = new Error(data.error || 'sttWorker error');
      if (data.code) err.code = data.code;
      pending.reject(err);
    }
  });

  worker.addEventListener('error', (event) => {
    resetSttWorkerState(new Error(event?.message || 'sttWorker error'));
  });
  worker.addEventListener('messageerror', () => {
    resetSttWorkerState(new Error('sttWorker messageerror'));
  });

  sttWorker = worker;
  return worker;
}

function callSttWorker(op, payload = {}, transfer = []) {
  const worker = ensureSttWorker();
  const id = `stt-${++reqSeq}`;
  return new Promise((resolve, reject) => {
    sttPending.set(id, { resolve, reject });
    try {
      worker.postMessage({ id, op, payload }, transfer);
    } catch (err) {
      sttPending.delete(id);
      reject(err);
    }
  });
}

function prepareTransferableFloat32(pcm) {
  if (!(pcm instanceof Float32Array)) {
    const arr = new Float32Array(pcm || 0);
    return { view: arr, transfer: [arr.buffer] };
  }
  if (pcm.byteOffset === 0 && pcm.byteLength === pcm.buffer.byteLength) {
    return { view: pcm, transfer: [pcm.buffer] };
  }
  const copy = pcm.slice();
  return { view: copy, transfer: [copy.buffer] };
}

function isNonRetriableInitError(err) {
  const name = String(err?.name || '');
  const code = String(err?.code || '');
  const msg = String(err?.message || '');
  return (
    name === 'AbortError' ||
    code === 'ABORT_ERR' ||
    code === 'MODEL_BUDGET_EXCEEDED' ||
    code === 'MODEL_CHECKSUM_MISMATCH' ||
    /MODEL_BUDGET_EXCEEDED|MODEL_CHECKSUM_MISMATCH|aborted/i.test(msg)
  );
}

function buildSttInitKey(cleanBackend, initPayload) {
  return JSON.stringify({
    backendUrl: cleanBackend,
    modelId: initPayload.modelId,
    variantKey: initPayload.variantKey,
    device: initPayload.device || null,
    dtype: initPayload.dtype || null,
  });
}

async function disposeSttWorkerPipeline({
  forceTerminateIfBusy = true,
  disposeTimeoutMs = DEFAULT_DISPOSE_TIMEOUT_MS,
} = {}) {
  activeMicWarmup = null;
  const clearRuntimeAfterDispose = () => {
    sttInitKey = '';
    sttInitPromise = null;
    sttInitPromiseKey = '';
    lastSttRuntimeInfo = {
      ...lastSttRuntimeInfo,
      sttReady: false,
      modelId: null,
      variantKey: null,
      engine: '',
      degradedFromWebGpu: false,
      degradedReason: null,
    };
  };

  if (!sttWorker) {
    clearRuntimeAfterDispose();
    return { disposed: true, terminatedWorker: false };
  }

  // If sttWorker has an in-flight stuck job (e.g. slow WebGPU decode or active download),
  // terminate & respawn sttWorker cleanly instead of blocking behind the wedged worker!
  if (forceTerminateIfBusy && sttPending.size > 0) {
    const abortErr = new Error('STT worker reset for model switch or timeout recovery');
    abortErr.name = 'AbortError';
    abortErr.code = 'STT_SWITCH_RESET';
    resetSttWorkerState(abortErr);
    clearRuntimeAfterDispose();
    ensureSttWorker();
    return { disposed: true, terminatedWorker: true };
  }

  let timer = null;
  try {
    const disposePromise = callSttWorker('DISPOSE');
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const err = new Error('sttWorker DISPOSE timed out');
        err.code = 'STT_DISPOSE_TIMEOUT';
        reject(err);
      }, disposeTimeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
    });
    await Promise.race([disposePromise, timeoutPromise]);
    clearRuntimeAfterDispose();
    return { disposed: true, terminatedWorker: false };
  } catch (err) {
    resetSttWorkerState(err);
    clearRuntimeAfterDispose();
    ensureSttWorker();
    return { disposed: true, terminatedWorker: true };
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }
}

async function ensureSttInitialized(backendUrl, options = {}, { force = false } = {}) {
  const cleanBackend = String(backendUrl || '').replace(/\/+$/, '');
  const initPayload = {
    backendUrl: cleanBackend,
    modelId: options.modelId || DEFAULT_STT_MODEL_ID,
    variantKey: options.variantKey || null,
    device: options.device,
    dtype: options.dtype,
    budgetMB: options.budgetMB,
    pinnedModelIds: options.pinnedModelIds,
    skipCache: Boolean(options.skipCache),
    forceWebGpuRetry: Boolean(options.forceWebGpuRetry),
    ...(options.webgpuSanityMaxMs !== undefined
      ? { webgpuSanityMaxMs: options.webgpuSanityMaxMs }
      : {}),
  };
  const key = buildSttInitKey(cleanBackend, initPayload);

  if (!force && sttInitKey === key && lastSttRuntimeInfo.sttReady) {
    return lastSttRuntimeInfo;
  }
  if (!force && sttInitPromise && sttInitPromiseKey === key) {
    return sttInitPromise;
  }

  const task = (async () => {
    try {
      const res = await callSttWorker('INIT', initPayload);
      sttInitKey = key;
      lastSttRuntimeInfo = {
        ...lastSttRuntimeInfo,
        ...res,
        degradedReason: res?.degradedReason ?? null,
      };
      return res;
    } catch (err) {
      if (!initPayload.skipCache && cleanBackend && !isNonRetriableInitError(err)) {
        // Offline fallback: if manifest fetch failed but weights are already cached, allow skipCache init.
        // If offline fallback also fails (not cached locally), preserve the original error for clear diagnostics.
        try {
          const retryRes = await callSttWorker('INIT', { ...initPayload, skipCache: true });
          sttInitKey = key;
          lastSttRuntimeInfo = {
            ...lastSttRuntimeInfo,
            ...retryRes,
            degradedReason: retryRes?.degradedReason ?? null,
          };
          return retryRes;
        } catch {
          throw err;
        }
      }
      throw err;
    }
  })().finally(() => {
    if (sttInitPromise === task) {
      sttInitPromise = null;
      sttInitPromiseKey = '';
    }
  });

  sttInitPromise = task;
  sttInitPromiseKey = key;
  return task;
}

async function handleSwitchStt(msg = {}) {
  const cleanBackend = String(msg.backendUrl || '').replace(/\/+$/, '');
  const nextModelId = msg.modelId || DEFAULT_STT_MODEL_ID;
  const nextPinnedModelIds =
    Array.isArray(msg.pinnedModelIds) && msg.pinnedModelIds.length > 0
      ? Array.from(new Set([nextModelId, ...msg.pinnedModelIds].filter(Boolean)))
      : Array.from(new Set([nextModelId, 'onnx-community/silero-vad'].filter(Boolean)));

  const disposeRes = await disposeSttWorkerPipeline({
    forceTerminateIfBusy: msg.forceTerminateIfBusy !== false,
  });
  ensureSttWorker();

  const clearRes = await callSttWorker('CLEAR_INACTIVE', {
    activeModelIds: nextPinnedModelIds,
    budgetMB: msg.budgetMB,
  }).catch(() => ({ freedBytes: 0, removedModels: [] }));

  let evictedBytes = Number(clearRes?.freedBytes || 0);
  const evictedModels = Array.isArray(clearRes?.removedModels) ? [...clearRes.removedModels] : [];

  try {
    const initRes = await ensureSttInitialized(
      cleanBackend,
      {
        modelId: nextModelId,
        variantKey: msg.variantKey || null,
        device: msg.device,
        dtype: msg.dtype,
        budgetMB: msg.budgetMB,
        pinnedModelIds: nextPinnedModelIds,
        skipCache: Boolean(msg.skipCache),
        forceWebGpuRetry: Boolean(msg.forceWebGpuRetry),
        ...(msg.webgpuSanityMaxMs !== undefined
          ? { webgpuSanityMaxMs: msg.webgpuSanityMaxMs }
          : {}),
      },
      { force: true }
    );

    if (Number(initRes?.evictedBytes || 0) > 0) {
      evictedBytes += Number(initRes.evictedBytes);
    }
    if (Array.isArray(initRes?.evictedModels)) {
      for (const m of initRes.evictedModels) {
        if (!evictedModels.includes(m)) evictedModels.push(m);
      }
    }

    return {
      ok: true,
      terminatedWorker: Boolean(disposeRes.terminatedWorker),
      ...lastSttRuntimeInfo,
      ...initRes,
      evictedBytes,
      evictedModels,
    };
  } catch (err) {
    const classified = classifySttError(err, 'STT_INIT_FAILED');
    return {
      ok: false,
      code: classified.code,
      error: classified.error,
      terminatedWorker: Boolean(disposeRes.terminatedWorker),
      evictedBytes,
      evictedModels,
    };
  }
}

async function transcribeViaSttWorker(float32Pcm, backendUrl, options = {}) {
  await ensureSttInitialized(backendUrl, options);
  const { view, transfer } = prepareTransferableFloat32(float32Pcm);
  const result = await callSttWorker(
    'TRANSCRIBE',
    {
      pcm: view,
      backendUrl: String(backendUrl || '').replace(/\/+$/, ''),
      modelId: options.modelId,
      variantKey: options.variantKey,
      device: options.device,
      dtype: options.dtype,
      budgetMB: options.budgetMB,
      pinnedModelIds: options.pinnedModelIds,
      initialPrompt: options.initialPrompt || '',
      skipPrompt: Boolean(options.skipPrompt),
      ...(options.resetContext ? { resetContext: true } : {}),
      ...(options.previousSegmentText ? { previousSegmentText: options.previousSegmentText } : {}),
    },
    transfer
  );
  if (result && typeof result === 'object') {
    lastSttRuntimeInfo = {
      ...lastSttRuntimeInfo,
      sttReady: true,
      ...(result.modelId ? { modelId: result.modelId } : {}),
      ...(result.engine ? { engine: result.engine } : {}),
      ...(result.sttThreads !== undefined ? { sttThreads: result.sttThreads } : {}),
      ...(result.crossOriginIsolated !== undefined ? { crossOriginIsolated: result.crossOriginIsolated } : {}),
      ...(result.runtimeBackend ? { runtimeBackend: result.runtimeBackend } : {}),
      ...(result.degradedFromWebGpu !== undefined
        ? { degradedFromWebGpu: Boolean(result.degradedFromWebGpu) }
        : {}),
      ...(result.degradedReason !== undefined ? { degradedReason: result.degradedReason } : {}),
      ...(result.variantKey !== undefined ? { variantKey: result.variantKey } : {}),
    };
  }
  return result;
}

// ---------------- Ephemeral NLP Dedicated Worker (240s Idle Terminate) ----------------
let nlpWorker = null;
const nlpPending = new Map();
let nlpInFlightCount = 0;
let nlpIdleTimer = null;
let lastLexiconPayload = null;
let lastNlpInitPayload = null;
let nlpInitKey = '';
let nlpInitPromise = null;
let nlpInitPromiseKey = '';
let nlpNeedsReplay = false;
let nlpReplayPromise = null;

function clearNlpIdleTimer() {
  if (nlpIdleTimer !== null) {
    clearTimeout(nlpIdleTimer);
    nlpIdleTimer = null;
  }
}

function terminateNlpWorker() {
  clearNlpIdleTimer();
  if (nlpWorker) {
    try { nlpWorker.terminate(); } catch {}
    nlpWorker = null;
  }
  nlpInitKey = '';
  nlpInitPromise = null;
  nlpInitPromiseKey = '';
  nlpNeedsReplay = Boolean(lastLexiconPayload || lastNlpInitPayload);
  nlpReplayPromise = null;
  for (const [, entry] of nlpPending) {
    entry.reject(new Error('nlpWorker terminated'));
  }
  nlpPending.clear();
}

function armNlpIdleTimer() {
  clearNlpIdleTimer();
  if (!nlpWorker || nlpInFlightCount !== 0) return;
  nlpIdleTimer = setTimeout(() => {
    nlpIdleTimer = null;
    if (nlpInFlightCount === 0 && nlpWorker) {
      terminateNlpWorker();
    }
  }, NLP_IDLE_TIMEOUT_MS);
  if (typeof nlpIdleTimer.unref === 'function') {
    nlpIdleTimer.unref();
  }
}

function ensureNlpWorker() {
  if (nlpWorker) return nlpWorker;
  const workerUrl = resolveExtensionWorkerUrl('workers/nlpWorker.js');
  const worker = new Worker(workerUrl, { type: 'module' });

  worker.addEventListener('message', (event) => {
    const data = event?.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'PROGRESS') {
      forwardDownloadProgress('nlp', data);
      return;
    }
    const pending = nlpPending.get(data.id);
    if (!pending) return;
    nlpPending.delete(data.id);
    if (data.ok) {
      pending.resolve(data.result);
    } else {
      const err = new Error(data.error || 'nlpWorker error');
      if (data.code) err.code = data.code;
      pending.reject(err);
    }
  });

  worker.addEventListener('error', () => {
    terminateNlpWorker();
  });
  worker.addEventListener('messageerror', () => {
    terminateNlpWorker();
  });

  nlpWorker = worker;
  return worker;
}

function rawPostNlpWorker(op, payload = {}) {
  const worker = ensureNlpWorker();
  const id = `nlp-${++reqSeq}`;
  return new Promise((resolve, reject) => {
    nlpPending.set(id, { resolve, reject });
    try {
      worker.postMessage({ id, op, payload });
    } catch (err) {
      nlpPending.delete(id);
      reject(err);
    }
  });
}

async function replayNlpStateIfNeeded(currentOp) {
  if (!nlpNeedsReplay) return;
  if (nlpReplayPromise) {
    await nlpReplayPromise;
    return;
  }
  nlpReplayPromise = (async () => {
    if (lastNlpInitPayload && currentOp !== 'INIT') {
      await rawPostNlpWorker('INIT', { ...lastNlpInitPayload, ensureCache: false });
    }
    if (lastLexiconPayload && currentOp !== 'SYNC_LEXICON') {
      await rawPostNlpWorker('SYNC_LEXICON', lastLexiconPayload);
    }
    nlpNeedsReplay = false;
  })().finally(() => {
    nlpReplayPromise = null;
  });
  await nlpReplayPromise;
}

async function runNlpOp(op, payload = {}) {
  clearNlpIdleTimer();
  nlpInFlightCount += 1;
  try {
    ensureNlpWorker();
    await replayNlpStateIfNeeded(op);
    if (op === 'SYNC_LEXICON') {
      lastLexiconPayload = {
        masterBundle: payload.masterBundle ?? null,
        terminologyBundle: payload.terminologyBundle ?? null,
      };
    } else if (op === 'INIT') {
      lastNlpInitPayload = { ...payload };
    }
    return await rawPostNlpWorker(op, payload);
  } finally {
    nlpInFlightCount = Math.max(0, nlpInFlightCount - 1);
    if (nlpInFlightCount === 0) {
      armNlpIdleTimer();
    }
  }
}

async function ensureNlpInitialized(options = {}, { force = false, allowOfflineFallback = false } = {}) {
  const cleanBackend = String(options.backendUrl || '').replace(/\/+$/, '');
  const initPayload = {
    backendUrl: cleanBackend,
    nerModel: options.nerModel,
    embedModel: options.embedModel,
    vectorsModel: options.vectorsModel,
    enableSemanticLinking: Boolean(options.enableSemanticLinking),
    budgetMB: options.budgetMB,
    pinnedModelIds: options.pinnedModelIds,
    ensureCache: options.ensureCache !== false,
  };
  const key = JSON.stringify({
    backendUrl: initPayload.backendUrl,
    nerModel: initPayload.nerModel || null,
    embedModel: initPayload.embedModel || null,
    vectorsModel: initPayload.vectorsModel || null,
    enableSemanticLinking: initPayload.enableSemanticLinking,
    budgetMB: initPayload.budgetMB ?? null,
  });

  if (!force && nlpWorker && nlpInitKey === key) {
    return { initialized: true, cached: true };
  }
  if (!force && nlpInitPromise && nlpInitPromiseKey === key) {
    return nlpInitPromise;
  }

  const task = (async () => {
    try {
      const res = await runNlpOp('INIT', initPayload);
      nlpInitKey = key;
      return res;
    } catch (err) {
      if (allowOfflineFallback && initPayload.ensureCache && cleanBackend && !isNonRetriableInitError(err)) {
        const retryRes = await runNlpOp('INIT', { ...initPayload, ensureCache: false });
        nlpInitKey = key;
        return retryRes;
      }
      throw err;
    }
  })().finally(() => {
    if (nlpInitPromise === task) {
      nlpInitPromise = null;
      nlpInitPromiseKey = '';
    }
  });

  nlpInitPromise = task;
  nlpInitPromiseKey = key;
  return task;
}

// ---------------- Live Mic Engine ----------------
const micEngine = new ExtensionMicEngine(
  (evt) => {
    sendRuntimeMessage({ type: 'OFFSCREEN_MIC_EVENT', event: evt }).catch(() => {});
  },
  {
    transcribePcm: (pcm, backendUrl, opts) => transcribeViaSttWorker(pcm, backendUrl, opts),
    getRuntimeInfo: () => lastSttRuntimeInfo,
    onTranscribeTimeout: async () => {
      await disposeSttWorkerPipeline({ forceTerminateIfBusy: true });
    },
  }
);

async function transcribeRawPcm(
  rawPcm,
  backendUrl,
  {
    modelId = DEFAULT_STT_MODEL_ID,
    variantKey = null,
    budgetMB,
    pinnedModelIds,
    initialPrompt = '',
    skipPrompt = false,
  } = {}
) {
  const vad = await analyzeFrameWithWasmVad(rawPcm.subarray(0, Math.min(rawPcm.length, 16000)));
  const trimmed = trimSilence(rawPcm, 0.006);
  const rt = lastSttRuntimeInfo;
  if (trimmed.length < 800) {
    return {
      ok: true,
      text: '',
      latencyMs: 0,
      durationSec: +(rawPcm.length / 16000).toFixed(2),
      segmentsDecoded: 0,
      engine: rt.engine,
      modelId: rt.modelId,
      vadEngine: vad.engine,
      vadRms: +vad.rms.toFixed(4),
      sttThreads: rt.sttThreads,
      crossOriginIsolated: rt.crossOriginIsolated,
      silent: true,
    };
  }
  const result = await transcribeViaSttWorker(trimmed, backendUrl, {
    modelId,
    variantKey,
    budgetMB,
    pinnedModelIds,
    initialPrompt,
    skipPrompt,
  });
  return {
    ok: true,
    ...result,
    vadEngine: vad.engine,
    vadRms: +vad.rms.toFixed(4),
  };
}

// Long-lived chunked PCM streaming Port from Service Worker -> Offscreen
const activeStreams = new Map();

extApi?.runtime?.onConnect?.addListener((port) => {
  if (!port || port.name !== 'oosai-offscreen-stt') return;
  if (port.sender?.id && port.sender.id !== extApi.runtime.id) {
    try { port.disconnect(); } catch {}
    return;
  }

  port.onMessage.addListener(async (msg) => {
    if (!msg || !msg.op) return;
    const { op, requestId } = msg;

    try {
      if (op === 'STREAM_START') {
        activeStreams.set(requestId, {
          backendUrl: msg.backendUrl,
          modelId: msg.modelId || DEFAULT_STT_MODEL_ID,
          variantKey: msg.variantKey || null,
          budgetMB: msg.budgetMB,
          pinnedModelIds: msg.pinnedModelIds,
          initialPrompt: msg.initialPrompt || '',
          skipPrompt: Boolean(msg.skipPrompt),
          chunks: [],
          totalSamples: 0,
        });
        return;
      }

      if (op === 'STREAM_CHUNK') {
        const s = activeStreams.get(requestId);
        if (!s) return;
        if (msg.pcmBase64) {
          const decoded = decodeInt16Base64ToFloat32(msg.pcmBase64);
          s.chunks.push(decoded);
          s.totalSamples += decoded.length;
        }
        return;
      }

      if (op === 'STREAM_ABORT') {
        activeStreams.delete(requestId);
        return;
      }

      if (op === 'STREAM_FINALIZE') {
        const s = activeStreams.get(requestId);
        activeStreams.delete(requestId);
        if (!s) {
          port.postMessage({ op: 'STREAM_RESULT', requestId, ok: false, error: 'Unknown STT stream requestId' });
          return;
        }
        const fullPcm = s.chunks.length === 1 ? s.chunks[0] : concatFloat32Arrays(s.chunks);
        const result = await transcribeRawPcm(fullPcm, s.backendUrl, {
          modelId: s.modelId,
          variantKey: s.variantKey,
          budgetMB: s.budgetMB,
          pinnedModelIds: s.pinnedModelIds,
          initialPrompt: s.initialPrompt,
          skipPrompt: s.skipPrompt,
        });
        port.postMessage({ op: 'STREAM_RESULT', requestId, ...result });
      }
    } catch (err) {
      activeStreams.delete(requestId);
      try {
        port.postMessage({
          op: 'STREAM_RESULT',
          requestId,
          ok: false,
          error: err?.message || String(err),
        });
      } catch {}
    }
  });

  port.onDisconnect.addListener(() => {
    activeStreams.clear();
  });
});

async function handleOffscreenControlMessage(msg) {
  if (msg.type === 'OFFSCREEN_PING') {
    const sttStatus = await callSttWorker('STATUS', { budgetMB: msg.budgetMB }).catch(() => lastSttRuntimeInfo);
    lastSttRuntimeInfo = {
      ...lastSttRuntimeInfo,
      ...sttStatus,
      degradedReason: sttStatus?.degradedReason ?? lastSttRuntimeInfo.degradedReason ?? null,
    };
    return {
      ok: true,
      ...lastSttRuntimeInfo,
      micActive: Boolean(micEngine.mediaStream),
      nlpWorkerAlive: Boolean(nlpWorker),
    };
  }

  if (msg.type === 'OFFSCREEN_WARMUP_STT') {
    const res = await ensureSttInitialized(
      msg.backendUrl,
      {
        modelId: msg.modelId,
        variantKey: msg.variantKey,
        device: msg.device,
        dtype: msg.dtype,
        budgetMB: msg.budgetMB,
        pinnedModelIds: msg.pinnedModelIds,
        skipCache: msg.skipCache,
        forceWebGpuRetry: msg.forceWebGpuRetry,
      },
      { force: true }
    );
    return { ok: true, ...res };
  }

  if (msg.type === 'OFFSCREEN_DISPOSE_STT') {
    const res = await disposeSttWorkerPipeline({
      forceTerminateIfBusy: msg.forceTerminateIfBusy !== false,
    });
    return { ok: true, ...lastSttRuntimeInfo, ...res };
  }

  if (msg.type === 'OFFSCREEN_SWITCH_STT') {
    return handleSwitchStt(msg);
  }

  if (msg.type === 'OFFSCREEN_VAD_FRAME') {
    const pcm = decodeInt16Base64ToFloat32(msg.pcmBase64);
    const vad = await analyzeFrameWithWasmVad(pcm, msg.threshold || 0.015);
    return { ok: true, ...vad };
  }

  if (msg.type === 'OFFSCREEN_TRANSCRIBE_PCM') {
    const rawPcm = decodeInt16Base64ToFloat32(msg.pcmBase64);
    return transcribeRawPcm(rawPcm, msg.backendUrl, {
      modelId: msg.modelId,
      variantKey: msg.variantKey,
      budgetMB: msg.budgetMB,
      pinnedModelIds: msg.pinnedModelIds,
      initialPrompt: msg.initialPrompt,
      skipPrompt: Boolean(msg.skipPrompt),
    });
  }

  if (msg.type === 'OFFSCREEN_PROBE_HARDWARE') {
    const res = await callSttWorker('PROBE', { policy: msg.policy || {} });
    return { ok: true, ...(res?.hardware || {}), ...res };
  }

  if (msg.type === 'OFFSCREEN_CACHE_STATUS') {
    const status = await callSttWorker('CACHE_STATUS', { budgetMB: msg.budgetMB });
    return { ok: true, ...status };
  }

  if (msg.type === 'OFFSCREEN_CLEAR_INACTIVE_MODELS') {
    const res = await callSttWorker('CLEAR_INACTIVE', {
      activeModelIds: msg.activeModelIds || [],
      budgetMB: msg.budgetMB,
    });
    return { ok: true, ...res };
  }

  if (msg.type === 'OFFSCREEN_CANCEL_DOWNLOAD') {
    const sttRes = await callSttWorker('CANCEL_DOWNLOAD').catch(() => ({ cancelled: false }));
    const nlpRes = nlpWorker
      ? await runNlpOp('CANCEL_DOWNLOAD').catch(() => ({ cancelled: false }))
      : { cancelled: false };
    return {
      ok: true,
      cancelled: Boolean(sttRes?.cancelled || nlpRes?.cancelled),
      sttCancelled: Boolean(sttRes?.cancelled),
      nlpCancelled: Boolean(nlpRes?.cancelled),
    };
  }

  if (msg.type === 'OFFSCREEN_INIT_NLP' || msg.type === 'OFFSCREEN_WARMUP_NLP') {
    const res = await ensureNlpInitialized(
      {
        backendUrl: msg.backendUrl,
        nerModel: msg.nerModel,
        embedModel: msg.embedModel,
        vectorsModel: msg.vectorsModel,
        enableSemanticLinking: msg.enableSemanticLinking,
        budgetMB: msg.budgetMB,
        pinnedModelIds: msg.pinnedModelIds,
        ensureCache: msg.ensureCache !== false,
      },
      { force: Boolean(msg.force) }
    );
    return { ok: true, ...res };
  }

  if (msg.type === 'OFFSCREEN_SYNC_LEXICON' || msg.type === 'SYNC_LEXICON') {
    const res = await runNlpOp('SYNC_LEXICON', {
      masterBundle: msg.masterBundle ?? null,
      terminologyBundle: msg.terminologyBundle ?? null,
    });
    return { ok: true, ...res };
  }

  if (msg.type === 'OFFSCREEN_EXTRACT_ENTITIES' || msg.type === 'EXTRACT_CLINICAL_ENTITIES') {
    if (
      msg.backendUrl ||
      msg.nerModel ||
      msg.embedModel ||
      msg.vectorsModel ||
      msg.enableSemanticLinking !== undefined
    ) {
      await ensureNlpInitialized(
        {
          backendUrl: msg.backendUrl,
          nerModel: msg.nerModel,
          embedModel: msg.embedModel,
          vectorsModel: msg.vectorsModel,
          enableSemanticLinking: msg.enableSemanticLinking,
          budgetMB: msg.budgetMB,
          pinnedModelIds: msg.pinnedModelIds,
          ensureCache: msg.ensureCache !== false,
        },
        { allowOfflineFallback: true }
      );
    }
    if (msg.masterBundle !== undefined || msg.terminologyBundle !== undefined) {
      await runNlpOp('SYNC_LEXICON', {
        masterBundle: msg.masterBundle ?? lastLexiconPayload?.masterBundle ?? null,
        terminologyBundle: msg.terminologyBundle ?? lastLexiconPayload?.terminologyBundle ?? null,
      });
    }
    const res = await runNlpOp('EXTRACT', {
      text: msg.text || '',
      options: msg.options || {},
      backendUrl: msg.backendUrl,
      nerModel: msg.nerModel,
      embedModel: msg.embedModel,
      vectorsModel: msg.vectorsModel,
      enableSemanticLinking: msg.enableSemanticLinking,
      budgetMB: msg.budgetMB,
    });
    return { ok: true, ...res };
  }

  if (msg.type === 'OFFSCREEN_LINK_ENTITIES') {
    if (
      msg.backendUrl ||
      msg.nerModel ||
      msg.embedModel ||
      msg.vectorsModel ||
      msg.enableSemanticLinking !== undefined
    ) {
      await ensureNlpInitialized(
        {
          backendUrl: msg.backendUrl,
          nerModel: msg.nerModel,
          embedModel: msg.embedModel,
          vectorsModel: msg.vectorsModel,
          enableSemanticLinking: msg.enableSemanticLinking !== undefined ? msg.enableSemanticLinking : true,
          budgetMB: msg.budgetMB,
          pinnedModelIds: msg.pinnedModelIds,
          ensureCache: msg.ensureCache !== false,
        },
        { allowOfflineFallback: true }
      );
    }
    const res = await runNlpOp('LINK', {
      entities: msg.entities || [],
      options: msg.options || {},
      backendUrl: msg.backendUrl,
      embedModel: msg.embedModel,
      vectorsModel: msg.vectorsModel,
      budgetMB: msg.budgetMB,
    });
    return { ok: true, ...res };
  }

  if (msg.type === 'OFFSCREEN_DISPOSE_NLP') {
    if (nlpWorker) {
      await runNlpOp('DISPOSE').catch(() => {});
    }
    terminateNlpWorker();
    return { ok: true, nlpWorkerAlive: false };
  }

  if (msg.type === 'OFFSCREEN_MIC_START') {
    const targetModelId = msg.modelId || DEFAULT_STT_MODEL_ID;
    const cleanBackend = String(msg.backendUrl || '').replace(/\/+$/, '');
    const warmupSessionId = msg.sessionId || `sess-${Date.now()}`;
    const initOpts = {
      modelId: targetModelId,
      variantKey: msg.variantKey || null,
      device: msg.device,
      dtype: msg.dtype,
      budgetMB: msg.budgetMB,
      pinnedModelIds: msg.pinnedModelIds,
      skipCache: Boolean(msg.skipCache),
    };
    const targetKey = buildSttInitKey(cleanBackend, initOpts);
    const alreadyReady = Boolean(sttInitKey === targetKey && lastSttRuntimeInfo.sttReady);

    let warmupResult = alreadyReady ? lastSttRuntimeInfo : null;
    let warmupError = null;
    let warmupDone = alreadyReady;
    let micStartConfirmed = false;

    const emitWarmupTerminal = () => {
      if (!micStartConfirmed) return;
      if (micEngine.sessionId !== warmupSessionId) return;
      if (warmupError) {
        const classified = classifySttError(warmupError, 'STT_INIT_FAILED');
        micEngine.emitSttError({
          sessionId: warmupSessionId,
          code: classified.code,
          error: classified.error,
          modelId: targetModelId,
        });
      } else {
        const rt = warmupResult || lastSttRuntimeInfo;
        micEngine.emitSttReady({
          sessionId: warmupSessionId,
          modelId: rt?.modelId || targetModelId,
          runtimeBackend: rt?.runtimeBackend || 'wasm',
          sttThreads: rt?.sttThreads ?? 1,
          degradedFromWebGpu: Boolean(rt?.degradedFromWebGpu),
          degradedReason: rt?.degradedReason ?? null,
        });
      }
    };

    // Kick off non-blocking ensureSttInitialized() in parallel with mic start!
    if (!alreadyReady) {
      ensureSttInitialized(cleanBackend, initOpts).then(
        (rt) => {
          warmupResult = rt;
          warmupDone = true;
          if (activeMicWarmup?.sessionId === warmupSessionId) {
            activeMicWarmup = null;
          }
          emitWarmupTerminal();
        },
        (err) => {
          warmupError = err;
          warmupDone = true;
          if (activeMicWarmup?.sessionId === warmupSessionId) {
            activeMicWarmup = null;
          }
          emitWarmupTerminal();
        }
      );
    }

    const res = await micEngine.start({
      sessionId: warmupSessionId,
      mode: msg.mode,
      backendUrl: msg.backendUrl,
      modelId: targetModelId,
      variantKey: msg.variantKey,
      budgetMB: msg.budgetMB,
      pinnedModelIds: msg.pinnedModelIds,
      micProfile: msg.micProfile,
      initialPrompt: msg.initialPrompt,
      handsFree: Boolean(msg.handsFree),
    });

    if (res?.ok) {
      const deferMs = Math.max(0, Number(micWarmupEventDeferMs) || 0);
      const t = setTimeout(() => {
        if (micEngine.sessionId !== warmupSessionId) return;
        micStartConfirmed = true;
        if (warmupDone) {
          emitWarmupTerminal();
        } else {
          activeMicWarmup = {
            sessionId: warmupSessionId,
            modelId: targetModelId,
            startedAt: Date.now(),
          };
          micEngine.emitSttLoading({
            sessionId: warmupSessionId,
            modelId: targetModelId,
            pct: 0,
            phase: 'loading',
          });
        }
      }, deferMs);
      if (typeof t.unref === 'function') t.unref();
    }

    return {
      ...res,
      sttLoading: Boolean(res?.ok && !warmupDone),
    };
  }

  if (msg.type === 'OFFSCREEN_MIC_PAUSE') {
    return micEngine.pause();
  }

  if (msg.type === 'OFFSCREEN_MIC_RESUME') {
    return micEngine.resume();
  }

  if (msg.type === 'OFFSCREEN_MIC_RESTART') {
    return micEngine.restart();
  }

  if (msg.type === 'OFFSCREEN_MIC_SET_MODE') {
    return micEngine.setMode(msg.mode);
  }

  if (msg.type === 'OFFSCREEN_MIC_STOP') {
    activeMicWarmup = null;
    try {
      const res = await micEngine.stop({
        keepHandsFree: Boolean(msg.keepHandsFree),
        emitResultEvent: msg.emitResultEvent !== undefined ? Boolean(msg.emitResultEvent) : false,
      });
      return res;
    } catch (err) {
      const classified = classifySttError(err, 'STT_DECODE_FAILED');
      return {
        ok: false,
        code: classified.code,
        error: classified.error,
      };
    }
  }

  if (msg.type === 'OFFSCREEN_MIC_ABORT') {
    activeMicWarmup = null;
    return micEngine.abort();
  }

  if (msg.type === 'OFFSCREEN_MIC_GET_STATE') {
    return { ok: true, ...micEngine.getState() };
  }

  return { ok: false, error: `Unknown offscreen message: ${msg.type}` };
}

// Control messages (PING, WARMUP, DISPOSE, SWITCH, NLP extraction, cache/hardware ops, live USER_MEDIA dictation, single-shot PCM)
extApi?.runtime?.onMessage?.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target !== 'offscreen') return false;
  if (sender?.id && sender.id !== extApi.runtime.id) {
    sendResponse({ ok: false, error: 'Unauthorized offscreen sender' });
    return false;
  }

  (async () => {
    try {
      const res = await handleOffscreenControlMessage(msg);
      sendResponse(res);
    } catch (err) {
      sendResponse({
        ok: false,
        error: err?.message || String(err),
        ...(err?.code ? { code: err.code } : {}),
      });
    }
  })();

  return true;
});

export function _configureOffscreenForTesting({
  workerFactory,
  warmupDeferMs,
} = {}) {
  if (typeof workerFactory === 'function') {
    sttWorkerFactory = workerFactory;
  } else if (workerFactory === null) {
    sttWorkerFactory = (workerUrl) => new Worker(workerUrl, { type: 'module' });
  }
  if (warmupDeferMs !== undefined) {
    micWarmupEventDeferMs = Number(warmupDeferMs);
  }
}

export function _resetOffscreenStateForTesting() {
  activeMicWarmup = null;
  resetSttWorkerState(new Error('test reset'));
  lastSttRuntimeInfo = {
    sttReady: false,
    modelId: DEFAULT_STT_MODEL_ID,
    engine: 'whisper-base.en-wasm',
    sttThreads: 1,
    runtimeBackend: 'wasm',
    degradedFromWebGpu: false,
    degradedReason: null,
    variantKey: null,
    crossOriginIsolated: Boolean(globalThis.crossOriginIsolated),
    sharedArrayBuffer: typeof SharedArrayBuffer !== 'undefined',
  };
  micWarmupEventDeferMs = MIC_WARMUP_EVENT_DEFER_MS;
}

export {
  disposeSttWorkerPipeline,
  handleOffscreenControlMessage,
  handleSwitchStt,
  micEngine,
};
