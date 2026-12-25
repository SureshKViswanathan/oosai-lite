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
const DEFAULT_STREAM_MODEL_ID = 'csukuangfj/sherpa-onnx-streaming-zipformer-en-2023-06-26';
const DEFAULT_CLINICAL_LLM_MODEL_ID = 'onnx-community/Qwen2.5-0.5B-Instruct';
const NLP_IDLE_TIMEOUT_MS = 240_000; // 4 minutes idle -> terminate nlpWorker to free OS WASM RAM
const LLM_IDLE_TIMEOUT_MS = 240_000; // 4 minutes idle -> terminate llmWorker to free WebGPU VRAM
const DEFAULT_DISPOSE_TIMEOUT_MS = 2500;
const MIC_WARMUP_EVENT_DEFER_MS = 20;

function defaultStreamVariantForModel(streamModelId) {
  return /moonshine/i.test(String(streamModelId || '')) ? 'cpu-q8' : 'cpu-int8';
}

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
    (workerName === 'stt' || workerName === 'stream') &&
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
  const streamingOnly = Boolean(msg.streamingOnly);
  const enableLiveStreaming = Boolean(msg.enableLiveStreaming && canSpawnStreamWorker());
  const nextStreamModelId = msg.streamModelId || DEFAULT_STREAM_MODEL_ID;
  const nextPinnedModelIds =
    Array.isArray(msg.pinnedModelIds) && msg.pinnedModelIds.length > 0
      ? Array.from(
          new Set(
            [
              ...(streamingOnly ? [] : [nextModelId]),
              ...(enableLiveStreaming ? [nextStreamModelId] : []),
              ...msg.pinnedModelIds,
            ].filter(Boolean)
          )
        )
      : Array.from(
          new Set(
            [
              ...(streamingOnly ? [] : [nextModelId]),
              ...(enableLiveStreaming ? [nextStreamModelId] : []),
              'onnx-community/silero-vad',
            ].filter(Boolean)
          )
        );

  const disposeRes = await disposeSttWorkerPipeline({
    forceTerminateIfBusy: msg.forceTerminateIfBusy !== false,
  });
  if (!enableLiveStreaming) {
    await disposeStreamWorkerPipeline({ forceTerminateIfBusy: true }).catch(() => {});
  }
  ensureSttWorker();

  const clearRes = await callSttWorker('CLEAR_INACTIVE', {
    activeModelIds: nextPinnedModelIds,
    budgetMB: msg.budgetMB,
  }).catch(() => ({ freedBytes: 0, removedModels: [] }));

  let evictedBytes = Number(clearRes?.freedBytes || 0);
  const evictedModels = Array.isArray(clearRes?.removedModels) ? [...clearRes.removedModels] : [];

  try {
    let streamInitRes = null;
    if (enableLiveStreaming) {
      try {
        streamInitRes = await ensureStreamInitialized(
          cleanBackend,
          {
            streamModelId: nextStreamModelId,
            streamVariant: msg.streamVariant || defaultStreamVariantForModel(nextStreamModelId),
            budgetMB: msg.budgetMB,
            pinnedModelIds: nextPinnedModelIds,
            skipCache: Boolean(msg.skipCache),
            hotwords: msg.hotwords,
          },
          { force: streamingOnly }
        );
      } catch (streamErr) {
        if (streamingOnly) {
          throw streamErr;
        }
        // Non-fatal in hybrid/Whisper profiles if server hasn't provisioned Zipformer yet
      }
    }

    if (streamingOnly) {
      return {
        ok: true,
        terminatedWorker: Boolean(disposeRes.terminatedWorker),
        ...lastSttRuntimeInfo,
        sttReady: false,
        modelId: streamInitRes?.modelId || nextStreamModelId,
        variantKey: streamInitRes?.variantKey || 'cpu-int8',
        runtimeBackend: 'wasm',
        sttThreads: 1,
        engine: streamInitRes?.engine || 'sherpa-zipformer-wasm',
        degradedFromWebGpu: false,
        degradedReason: null,
        streamReady: Boolean(streamInitRes?.streamReady),
        streamModelId: streamInitRes?.modelId || nextStreamModelId,
        streamingOnly: true,
        evictedBytes,
        evictedModels,
      };
    }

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
      streamReady: Boolean(lastStreamRuntimeInfo.streamReady),
      streamModelId: lastStreamRuntimeInfo.streamReady ? lastStreamRuntimeInfo.modelId : null,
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
  try {
    await ensureSttInitialized(backendUrl, options);
  } catch (err) {
    // If the hospital only provisioned streaming-cpu (Zipformer only, no Whisper on disk),
    // fall back cleanly to streamWorker single-shot transcription for Smart Fill / WAV import!
    if (
      (err?.code === 'MODEL_NOT_FOUND' || options?.streamingOnly) &&
      canSpawnStreamWorker() &&
      lastStreamRuntimeInfo.streamReady
    ) {
      const { view, transfer } = prepareTransferableFloat32(float32Pcm);
      return callStreamWorker(
        'TRANSCRIBE_PCM',
        {
          pcm: view,
          backendUrl: String(backendUrl || '').replace(/\/+$/, ''),
          modelId: lastStreamRuntimeInfo.modelId || DEFAULT_STREAM_MODEL_ID,
          budgetMB: options.budgetMB,
          pinnedModelIds: options.pinnedModelIds,
        },
        transfer
      );
    }
    throw err;
  }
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
      ...(Array.isArray(options.formularyPromptTerms) && options.formularyPromptTerms.length > 0
        ? { formularyPromptTerms: options.formularyPromptTerms }
        : {}),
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

// ---------------- Persistent Streaming Zipformer Dedicated Worker ----------------
let streamWorker = null;
let streamWorkerFactory = null;
const streamPending = new Map();
let streamInitKey = '';
let streamInitPromise = null;
let streamInitPromiseKey = '';
let lastStreamRuntimeInfo = {
  streamReady: false,
  modelId: DEFAULT_STREAM_MODEL_ID,
  variantKey: 'cpu-int8',
  runtimeBackend: 'wasm',
  engine: '',
  hotwordCount: 0,
};

function canSpawnStreamWorker() {
  return typeof streamWorkerFactory === 'function' || typeof Worker !== 'undefined';
}

function resetStreamWorkerState(err) {
  if (streamWorker) {
    try { streamWorker.terminate(); } catch {}
    streamWorker = null;
  }
  streamInitKey = '';
  streamInitPromise = null;
  streamInitPromiseKey = '';
  lastStreamRuntimeInfo = {
    ...lastStreamRuntimeInfo,
    streamReady: false,
    engine: '',
  };
  for (const [, entry] of streamPending) {
    entry.reject(err || new Error('streamWorker crashed or terminated'));
  }
  streamPending.clear();
}

function ensureStreamWorker() {
  if (streamWorker) return streamWorker;
  const workerUrl = resolveExtensionWorkerUrl('workers/streamWorker.js');
  const worker =
    typeof streamWorkerFactory === 'function'
      ? streamWorkerFactory(workerUrl)
      : new Worker(workerUrl, { type: 'module' });

  worker.addEventListener('message', (event) => {
    const data = event?.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'PROGRESS') {
      forwardDownloadProgress('stream', data);
      return;
    }
    const pending = streamPending.get(data.id);
    if (!pending) return;
    streamPending.delete(data.id);
    if (data.ok) {
      pending.resolve(data.result);
    } else {
      const err = new Error(data.error || 'streamWorker error');
      if (data.code) err.code = data.code;
      pending.reject(err);
    }
  });

  worker.addEventListener('error', (event) => {
    resetStreamWorkerState(new Error(event?.message || 'streamWorker error'));
  });
  worker.addEventListener('messageerror', () => {
    resetStreamWorkerState(new Error('streamWorker messageerror'));
  });

  streamWorker = worker;
  return worker;
}

function callStreamWorker(op, payload = {}, transfer = []) {
  const worker = ensureStreamWorker();
  const id = `str-${++reqSeq}`;
  return new Promise((resolve, reject) => {
    streamPending.set(id, { resolve, reject });
    try {
      worker.postMessage({ id, op, payload }, transfer);
    } catch (err) {
      streamPending.delete(id);
      reject(err);
    }
  });
}

async function disposeStreamWorkerPipeline({ forceTerminateIfBusy = true } = {}) {
  if (!streamWorker) {
    streamInitKey = '';
    streamInitPromise = null;
    streamInitPromiseKey = '';
    lastStreamRuntimeInfo = { ...lastStreamRuntimeInfo, streamReady: false, engine: '' };
    return { disposed: true, terminatedWorker: false };
  }
  if (forceTerminateIfBusy && streamPending.size > 0) {
    resetStreamWorkerState(new Error('streamWorker reset'));
    return { disposed: true, terminatedWorker: true };
  }
  try {
    await Promise.race([
      callStreamWorker('DISPOSE'),
      new Promise((_, reject) => setTimeout(() => reject(new Error('streamWorker DISPOSE timed out')), 1500)),
    ]);
    streamInitKey = '';
    streamInitPromise = null;
    streamInitPromiseKey = '';
    lastStreamRuntimeInfo = { ...lastStreamRuntimeInfo, streamReady: false, engine: '' };
    return { disposed: true, terminatedWorker: false };
  } catch (err) {
    resetStreamWorkerState(err);
    return { disposed: true, terminatedWorker: true };
  }
}

async function ensureStreamInitialized(backendUrl, options = {}, { force = false } = {}) {
  const cleanBackend = String(backendUrl || '').replace(/\/+$/, '');
  const initPayload = {
    backendUrl: cleanBackend,
    modelId: options.streamModelId || options.modelId || DEFAULT_STREAM_MODEL_ID,
    variantKey:
      options.streamVariant ||
      options.variantKey ||
      defaultStreamVariantForModel(options.streamModelId || options.modelId),
    budgetMB: options.budgetMB,
    pinnedModelIds: options.pinnedModelIds,
    skipCache: Boolean(options.skipCache),
    hotwords: Array.isArray(options.hotwords) ? options.hotwords : undefined,
    beamSize: options.beamSize,
    contextScore: options.contextScore,
  };
  const key = JSON.stringify({
    backendUrl: cleanBackend,
    modelId: initPayload.modelId,
    variantKey: initPayload.variantKey,
  });

  if (!force && streamInitKey === key && lastStreamRuntimeInfo.streamReady) {
    if (Array.isArray(initPayload.hotwords)) {
      callStreamWorker('UPDATE_HOTWORDS', {
        hotwords: initPayload.hotwords,
        beamSize: initPayload.beamSize,
        contextScore: initPayload.contextScore,
      }).catch(() => {});
    }
    return lastStreamRuntimeInfo;
  }
  if (!force && streamInitPromise && streamInitPromiseKey === key) {
    return streamInitPromise;
  }

  const task = (async () => {
    try {
      const res = await callStreamWorker('INIT', initPayload);
      streamInitKey = key;
      lastStreamRuntimeInfo = { ...lastStreamRuntimeInfo, ...res, streamReady: true };
      return res;
    } catch (err) {
      if (!initPayload.skipCache && cleanBackend && !isNonRetriableInitError(err)) {
        try {
          const retryRes = await callStreamWorker('INIT', { ...initPayload, skipCache: true });
          streamInitKey = key;
          lastStreamRuntimeInfo = { ...lastStreamRuntimeInfo, ...retryRes, streamReady: true };
          return retryRes;
        } catch {
          throw err;
        }
      }
      throw err;
    }
  })().finally(() => {
    if (streamInitPromise === task) {
      streamInitPromise = null;
      streamInitPromiseKey = '';
    }
  });

  streamInitPromise = task;
  streamInitPromiseKey = key;
  return task;
}

// ---------------- Ephemeral Clinical Mini-LLM Dedicated Worker (WebGPU q4f16) ----------------
let llmWorker = null;
let llmWorkerFactory = null;
const llmPending = new Map();
let llmInFlightCount = 0;
let llmIdleTimer = null;
let llmInitKey = '';
let llmInitPromise = null;
let llmInitPromiseKey = '';
let lastLlmRuntimeInfo = {
  llmReady: false,
  modelId: DEFAULT_CLINICAL_LLM_MODEL_ID,
  variantKey: 'webgpu-q4f16',
  device: 'webgpu',
};

function canSpawnLlmWorker() {
  return typeof llmWorkerFactory === 'function' || typeof Worker !== 'undefined';
}

function clearLlmIdleTimer() {
  if (llmIdleTimer !== null) {
    clearTimeout(llmIdleTimer);
    llmIdleTimer = null;
  }
}

function resetLlmWorkerState(err) {
  clearLlmIdleTimer();
  if (llmWorker) {
    try { llmWorker.terminate(); } catch {}
    llmWorker = null;
  }
  llmInitKey = '';
  llmInitPromise = null;
  llmInitPromiseKey = '';
  llmInFlightCount = 0;
  lastLlmRuntimeInfo = { ...lastLlmRuntimeInfo, llmReady: false };
  for (const [, entry] of llmPending) {
    entry.reject(err || new Error('llmWorker terminated'));
  }
  llmPending.clear();
}

function armLlmIdleTimer() {
  clearLlmIdleTimer();
  if (!llmWorker || llmInFlightCount !== 0) return;
  llmIdleTimer = setTimeout(() => {
    llmIdleTimer = null;
    if (llmInFlightCount === 0 && llmWorker) {
      resetLlmWorkerState(new Error('llmWorker idle timeout'));
    }
  }, LLM_IDLE_TIMEOUT_MS);
  if (typeof llmIdleTimer.unref === 'function') {
    llmIdleTimer.unref();
  }
}

function ensureLlmWorker() {
  if (llmWorker) return llmWorker;
  const workerUrl = resolveExtensionWorkerUrl('workers/llmWorker.js');
  const worker =
    typeof llmWorkerFactory === 'function'
      ? llmWorkerFactory(workerUrl)
      : new Worker(workerUrl, { type: 'module' });

  worker.addEventListener('message', (event) => {
    const data = event?.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'PROGRESS') {
      forwardDownloadProgress('llm', data);
      return;
    }
    const pending = llmPending.get(data.id);
    if (!pending) return;
    llmPending.delete(data.id);
    if (data.ok) {
      pending.resolve(data.result);
    } else {
      const err = new Error(data.error || 'llmWorker error');
      if (data.code) err.code = data.code;
      pending.reject(err);
    }
  });

  worker.addEventListener('error', (event) => {
    resetLlmWorkerState(new Error(event?.message || 'llmWorker error'));
  });
  worker.addEventListener('messageerror', () => {
    resetLlmWorkerState(new Error('llmWorker messageerror'));
  });

  llmWorker = worker;
  return worker;
}

async function callLlmWorker(op, payload = {}) {
  clearLlmIdleTimer();
  llmInFlightCount += 1;
  try {
    const worker = ensureLlmWorker();
    const id = `llm-${++reqSeq}`;
    return await new Promise((resolve, reject) => {
      llmPending.set(id, { resolve, reject });
      try {
        worker.postMessage({ id, op, payload });
      } catch (err) {
        llmPending.delete(id);
        reject(err);
      }
    });
  } finally {
    llmInFlightCount = Math.max(0, llmInFlightCount - 1);
    if (llmInFlightCount === 0) {
      armLlmIdleTimer();
    }
  }
}

async function ensureLlmInitialized(backendUrl, options = {}, { force = false } = {}) {
  const cleanBackend = String(backendUrl || '').replace(/\/+$/, '');
  const initPayload = {
    backendUrl: cleanBackend,
    modelId: options.modelId || DEFAULT_CLINICAL_LLM_MODEL_ID,
    variantKey: options.variantKey || 'webgpu-q4f16',
    device: 'webgpu',
    dtype: 'q4f16',
    budgetMB: options.budgetMB,
    pinnedModelIds: options.pinnedModelIds,
    skipCache: Boolean(options.skipCache),
  };
  const key = JSON.stringify({
    backendUrl: cleanBackend,
    modelId: initPayload.modelId,
    variantKey: initPayload.variantKey,
  });

  if (!force && llmInitKey === key && lastLlmRuntimeInfo.llmReady) {
    return lastLlmRuntimeInfo;
  }
  if (!force && llmInitPromise && llmInitPromiseKey === key) {
    return llmInitPromise;
  }

  const task = (async () => {
    const res = await callLlmWorker('INIT', initPayload);
    llmInitKey = key;
    lastLlmRuntimeInfo = { ...lastLlmRuntimeInfo, ...res, llmReady: true };
    return res;
  })().finally(() => {
    if (llmInitPromise === task) {
      llmInitPromise = null;
      llmInitPromiseKey = '';
    }
  });

  llmInitPromise = task;
  llmInitPromiseKey = key;
  return task;
}

async function polishTextViaLlmWorker({
  text,
  backendUrl = '',
  modelId = null,
  budgetMB,
  pinnedModelIds,
  formularyHints = [],
  timeoutMs = 1500,
} = {}) {
  const clean = String(text || '').trim();
  if (!clean || !canSpawnLlmWorker()) {
    return { text: clean, llmPolished: false, llmRejectedReason: 'LLM_UNAVAILABLE' };
  }
  try {
    if (!lastLlmRuntimeInfo.llmReady) {
      await ensureLlmInitialized(backendUrl, {
        modelId: modelId || DEFAULT_CLINICAL_LLM_MODEL_ID,
        budgetMB,
        pinnedModelIds,
      });
    }
    return await callLlmWorker('POLISH', {
      text: clean,
      formularyHints,
      timeoutMs: Math.min(1500, Math.max(200, Number(timeoutMs) || 1500)),
    });
  } catch (err) {
    return {
      text: clean,
      llmPolished: false,
      llmRejectedReason: err?.code || 'LLM_FAILED',
    };
  }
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
    polishWithLlm: (opts) => polishTextViaLlmWorker(opts),
    streamStart: async ({ utteranceId, hotwords, beamSize, contextScore } = {}) => {
      if (!lastStreamRuntimeInfo.streamReady && streamInitPromise) {
        await streamInitPromise;
      }
      return callStreamWorker('START_STREAM', { utteranceId, hotwords, beamSize, contextScore });
    },
    streamFeedPcm: async (pcm, opts = {}) => {
      if (!lastStreamRuntimeInfo.streamReady) {
        if (streamInitPromise) {
          await streamInitPromise;
        } else {
          await ensureStreamInitialized(opts.backendUrl, opts);
        }
      }
      const { view, transfer } = prepareTransferableFloat32(pcm);
      return callStreamWorker(
        'FEED_PCM',
        { pcm: view, utteranceId: opts.utteranceId },
        transfer
      );
    },
    streamFlush: async ({ utteranceId, tailSilenceSec, resetAfter } = {}) => {
      if (!lastStreamRuntimeInfo.streamReady && streamInitPromise) {
        await streamInitPromise;
      }
      return callStreamWorker('FLUSH_UTTERANCE', { utteranceId, tailSilenceSec, resetAfter });
    },
    streamReset: async (utteranceId = 0) => {
      if (!streamWorker) return { ok: true };
      return callStreamWorker('RESET_STREAM', { utteranceId }).catch(() => ({ ok: true }));
    },
    getStreamRuntimeInfo: () => lastStreamRuntimeInfo,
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
    formularyPromptTerms = [],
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
    formularyPromptTerms,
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
    const streamStatus = streamWorker
      ? await callStreamWorker('STATUS').catch(() => lastStreamRuntimeInfo)
      : lastStreamRuntimeInfo;
    if (streamStatus && typeof streamStatus === 'object') {
      lastStreamRuntimeInfo = { ...lastStreamRuntimeInfo, ...streamStatus };
    }
    return {
      ok: true,
      ...lastSttRuntimeInfo,
      streamReady: Boolean(lastStreamRuntimeInfo.streamReady),
      streamModelId: lastStreamRuntimeInfo.modelId,
      streamEngine: lastStreamRuntimeInfo.engine || '',
      streamHotwordCount: Number(lastStreamRuntimeInfo.hotwordCount || 0),
      micActive: Boolean(micEngine.mediaStream),
      nlpWorkerAlive: Boolean(nlpWorker),
      llmWorkerAlive: Boolean(llmWorker),
      llmReady: Boolean(lastLlmRuntimeInfo.llmReady),
    };
  }

  if (msg.type === 'OFFSCREEN_SET_CONFIG') {
    const cfgRes = micEngine.setConfig({
      noiseSuppression: msg.noiseSuppression,
      clinicalLlmEnabled: msg.clinicalLlmEnabled,
      clinicalLlmModelId: msg.clinicalLlmModelId,
      liveTypingStyle: msg.liveTypingStyle,
      formularyPromptTerms: msg.formularyPromptTerms,
    });
    if (msg.clinicalLlmEnabled === false && llmWorker) {
      resetLlmWorkerState(new Error('Clinical Mini-LLM disabled by config'));
    }
    return cfgRes;
  }

  if (msg.type === 'OFFSCREEN_WARMUP_STT') {
    const wantStream = Boolean(msg.enableLiveStreaming && canSpawnStreamWorker());
    const streamingOnly = Boolean(msg.streamingOnly);
    let streamRes = null;
    if (wantStream) {
      streamRes = await ensureStreamInitialized(
        msg.backendUrl,
        {
          streamModelId: msg.streamModelId || DEFAULT_STREAM_MODEL_ID,
          streamVariant: msg.streamVariant || 'cpu-int8',
          budgetMB: msg.budgetMB,
          pinnedModelIds: msg.pinnedModelIds,
          skipCache: msg.skipCache,
          hotwords: msg.hotwords,
        },
        { force: false }
      ).catch((err) => {
        if (streamingOnly) throw err;
        return null;
      });
    }
    if (streamingOnly) {
      return {
        ok: true,
        ...lastSttRuntimeInfo,
        sttReady: false,
        modelId: streamRes?.modelId || msg.streamModelId || DEFAULT_STREAM_MODEL_ID,
        runtimeBackend: 'wasm',
        sttThreads: 1,
        crossOriginIsolated: Boolean(globalThis.crossOriginIsolated),
        streamReady: Boolean(streamRes?.streamReady),
        streamModelId: streamRes?.modelId || DEFAULT_STREAM_MODEL_ID,
        streamingOnly: true,
      };
    }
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
    return {
      ok: true,
      ...res,
      streamReady: Boolean(lastStreamRuntimeInfo.streamReady),
      streamModelId: lastStreamRuntimeInfo.streamReady ? lastStreamRuntimeInfo.modelId : null,
    };
  }

  if (msg.type === 'OFFSCREEN_UPDATE_STREAM_HOTWORDS') {
    const nextHotwords = Array.isArray(msg.hotwords) ? msg.hotwords : [];
    micEngine.updateStreamHotwords(nextHotwords);
    if (!streamWorker || !lastStreamRuntimeInfo.streamReady) {
      return { ok: true, updated: false };
    }
    const res = await callStreamWorker('UPDATE_HOTWORDS', {
      hotwords: nextHotwords,
      beamSize: msg.beamSize,
      contextScore: msg.contextScore,
    }).catch(() => ({ ok: false }));
    if (res?.ok && res.hotwordCount !== undefined) {
      lastStreamRuntimeInfo = { ...lastStreamRuntimeInfo, hotwordCount: res.hotwordCount };
    }
    return { ok: true, updated: Boolean(res?.ok), hotwordCount: Number(res?.hotwordCount || 0) };
  }

  if (msg.type === 'OFFSCREEN_DISPOSE_STT') {
    const res = await disposeSttWorkerPipeline({
      forceTerminateIfBusy: msg.forceTerminateIfBusy !== false,
    });
    if (msg.includeStream !== false) {
      await disposeStreamWorkerPipeline({ forceTerminateIfBusy: true }).catch(() => {});
    }
    if (llmWorker) {
      resetLlmWorkerState(new Error('STT disposed'));
    }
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
      formularyPromptTerms: Array.isArray(msg.formularyPromptTerms) ? msg.formularyPromptTerms : [],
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
    const streamRes = streamWorker
      ? await callStreamWorker('CANCEL_DOWNLOAD').catch(() => ({ cancelled: false }))
      : { cancelled: false };
    const nlpRes = nlpWorker
      ? await runNlpOp('CANCEL_DOWNLOAD').catch(() => ({ cancelled: false }))
      : { cancelled: false };
    const llmRes = llmWorker
      ? await callLlmWorker('CANCEL_DOWNLOAD').catch(() => ({ cancelled: false }))
      : { cancelled: false };
    return {
      ok: true,
      cancelled: Boolean(sttRes?.cancelled || streamRes?.cancelled || nlpRes?.cancelled || llmRes?.cancelled),
      sttCancelled: Boolean(sttRes?.cancelled),
      streamCancelled: Boolean(streamRes?.cancelled),
      nlpCancelled: Boolean(nlpRes?.cancelled),
      llmCancelled: Boolean(llmRes?.cancelled),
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

  if (msg.type === 'OFFSCREEN_MIC_START' || msg.type === 'OFFSCREEN_START_MIC') {
    const targetModelId = msg.modelId || DEFAULT_STT_MODEL_ID;
    const cleanBackend = String(msg.backendUrl || '').replace(/\/+$/, '');
    const warmupSessionId = msg.sessionId || `sess-${Date.now()}`;
    const wantLiveStream = Boolean(
      msg.enableLiveStreaming === true &&
        msg.mode !== 'smart-fill' &&
        canSpawnStreamWorker()
    );
    const streamingOnly = Boolean(msg.streamingOnly);
    const wantPolishOnPause = Boolean(wantLiveStream && !streamingOnly && msg.enableWhisperPolishOnPause !== false);
    const targetStreamModelId = msg.streamModelId || DEFAULT_STREAM_MODEL_ID;
    const targetStreamVariant = msg.streamVariant || defaultStreamVariantForModel(targetStreamModelId);

    const initOpts = {
      modelId: targetModelId,
      variantKey: msg.variantKey || null,
      device: msg.device,
      dtype: msg.dtype,
      budgetMB: msg.budgetMB,
      pinnedModelIds: msg.pinnedModelIds,
      skipCache: Boolean(msg.skipCache),
    };
    const streamOpts = {
      streamModelId: targetStreamModelId,
      streamVariant: targetStreamVariant,
      budgetMB: msg.budgetMB,
      pinnedModelIds: msg.pinnedModelIds,
      skipCache: Boolean(msg.skipCache),
      hotwords: Array.isArray(msg.hotwords) ? msg.hotwords : [],
    };
    const targetKey = buildSttInitKey(cleanBackend, initOpts);
    const sttAlreadyReady = Boolean(sttInitKey === targetKey && lastSttRuntimeInfo.sttReady);
    const streamTargetKey = JSON.stringify({
      backendUrl: cleanBackend,
      modelId: targetStreamModelId,
      variantKey: streamOpts.streamVariant,
    });
    const streamAlreadyReady = Boolean(wantLiveStream && streamInitKey === streamTargetKey && lastStreamRuntimeInfo.streamReady);

    const buildStreamReadyPayload = (stRt) => {
      const hasWhisper = Boolean(
        !streamingOnly && lastSttRuntimeInfo.sttReady && !String(lastSttRuntimeInfo.modelId || '').includes('zipformer')
      );
      return {
        modelId: hasWhisper ? lastSttRuntimeInfo.modelId : stRt?.modelId || targetStreamModelId,
        runtimeBackend: hasWhisper ? lastSttRuntimeInfo.runtimeBackend || 'wasm' : 'wasm',
        sttThreads: hasWhisper ? Number(lastSttRuntimeInfo.sttThreads || 1) : 1,
        degradedFromWebGpu: hasWhisper ? Boolean(lastSttRuntimeInfo.degradedFromWebGpu) : false,
        degradedReason: hasWhisper ? (lastSttRuntimeInfo.degradedReason ?? null) : null,
        streaming: true,
        streamReady: true,
        streamModelId: stRt?.modelId || targetStreamModelId,
        whisperReady: hasWhisper,
      };
    };

    const primaryAlreadyReady = wantLiveStream ? streamAlreadyReady : sttAlreadyReady;
    let warmupResult = primaryAlreadyReady
      ? wantLiveStream
        ? buildStreamReadyPayload(lastStreamRuntimeInfo)
        : lastSttRuntimeInfo
      : null;
    let warmupError = null;
    let warmupDone = primaryAlreadyReady;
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
          modelId: wantLiveStream && streamingOnly ? targetStreamModelId : targetModelId,
        });
      } else {
        if (micEngine._emittedSttReadyForSession) return;
        const rt = warmupResult || lastSttRuntimeInfo;
        micEngine.emitSttReady({
          sessionId: warmupSessionId,
          modelId: rt?.modelId || (wantLiveStream ? targetStreamModelId : targetModelId),
          runtimeBackend: rt?.runtimeBackend || 'wasm',
          sttThreads: rt?.sttThreads ?? 1,
          degradedFromWebGpu: Boolean(rt?.degradedFromWebGpu),
          degradedReason: rt?.degradedReason ?? null,
          streaming: Boolean(wantLiveStream && lastStreamRuntimeInfo.streamReady),
          streamReady: Boolean(lastStreamRuntimeInfo.streamReady),
          streamModelId: lastStreamRuntimeInfo.streamReady ? lastStreamRuntimeInfo.modelId : undefined,
          whisperReady:
            rt?.whisperReady !== undefined
              ? Boolean(rt.whisperReady)
              : Boolean(lastSttRuntimeInfo.sttReady && !String(lastSttRuntimeInfo.modelId || '').includes('zipformer')),
        });
      }
    };

    if (wantLiveStream) {
      if (!streamAlreadyReady) {
        ensureStreamInitialized(cleanBackend, streamOpts).then(
          (stRt) => {
            warmupResult = buildStreamReadyPayload(stRt);
            warmupDone = true;
            if (activeMicWarmup?.sessionId === warmupSessionId) activeMicWarmup = null;
            micEngine.notifyStreamReady(stRt);
            emitWarmupTerminal();
            // Warm up background Whisper polish silently AFTER Zipformer is live!
            if (wantPolishOnPause && !sttAlreadyReady) {
              ensureSttInitialized(cleanBackend, initOpts).catch(() => {});
            }
          },
          (streamErr) => {
            if (streamingOnly) {
              warmupError = streamErr;
              warmupDone = true;
              if (activeMicWarmup?.sessionId === warmupSessionId) activeMicWarmup = null;
              emitWarmupTerminal();
              return;
            }
            // Transparent fallback to low-latency Whisper if server hasn't provisioned Zipformer yet!
            micEngine.notifyStreamFallback();
            if (sttAlreadyReady) {
              warmupResult = lastSttRuntimeInfo;
              warmupDone = true;
              if (activeMicWarmup?.sessionId === warmupSessionId) activeMicWarmup = null;
              emitWarmupTerminal();
            } else {
              ensureSttInitialized(cleanBackend, initOpts).then(
                (rt) => {
                  warmupResult = rt;
                  warmupDone = true;
                  if (activeMicWarmup?.sessionId === warmupSessionId) activeMicWarmup = null;
                  emitWarmupTerminal();
                },
                (sttErr) => {
                  warmupError = sttErr;
                  warmupDone = true;
                  if (activeMicWarmup?.sessionId === warmupSessionId) activeMicWarmup = null;
                  emitWarmupTerminal();
                }
              );
            }
          }
        );
      } else {
        // Refresh hotwords immediately and warm up background polish if needed
        if (streamOpts.hotwords.length > 0) {
          callStreamWorker('UPDATE_HOTWORDS', { hotwords: streamOpts.hotwords }).catch(() => {});
        }
        if (wantPolishOnPause && !sttAlreadyReady) {
          ensureSttInitialized(cleanBackend, initOpts).catch(() => {});
        }
      }
    } else if (!sttAlreadyReady) {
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
      noiseSuppression: msg.noiseSuppression !== undefined ? Boolean(msg.noiseSuppression) : undefined,
      clinicalLlmEnabled: Boolean(msg.clinicalLlmEnabled),
      clinicalLlmModelId: msg.clinicalLlmModelId || null,
      liveTypingStyle: msg.liveTypingStyle,
      initialPrompt: msg.initialPrompt,
      formularyPromptTerms: Array.isArray(msg.formularyPromptTerms) ? msg.formularyPromptTerms : [],
      handsFree: Boolean(msg.handsFree),
      streamingEnabled: wantLiveStream,
      polishOnPause: wantPolishOnPause,
      streamModelId: targetStreamModelId,
      hotwords: streamOpts.hotwords,
    });

    // Silently warm up optional WebGPU Clinical Mini-LLM if opted in and WebGPU active
    if (
      res?.ok &&
      Boolean(msg.clinicalLlmEnabled) &&
      canSpawnLlmWorker() &&
      lastSttRuntimeInfo.runtimeBackend === 'webgpu'
    ) {
      ensureLlmInitialized(cleanBackend, {
        modelId: msg.clinicalLlmModelId || DEFAULT_CLINICAL_LLM_MODEL_ID,
        budgetMB: msg.budgetMB,
        pinnedModelIds: msg.pinnedModelIds,
      }).catch(() => {});
    }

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
            modelId: wantLiveStream ? targetStreamModelId : targetModelId,
            startedAt: Date.now(),
          };
          micEngine.emitSttLoading({
            sessionId: warmupSessionId,
            modelId: wantLiveStream ? targetStreamModelId : targetModelId,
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
      streaming: Boolean(wantLiveStream && !micEngine._streamFallbackActive),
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
  streamWorkerFactory: customStreamFactory,
  llmWorkerFactory: customLlmFactory,
  warmupDeferMs,
} = {}) {
  if (typeof workerFactory === 'function') {
    sttWorkerFactory = workerFactory;
  } else if (workerFactory === null) {
    sttWorkerFactory = (workerUrl) => new Worker(workerUrl, { type: 'module' });
  }
  if (typeof customStreamFactory === 'function') {
    streamWorkerFactory = customStreamFactory;
  } else if (customStreamFactory === null) {
    streamWorkerFactory = null;
  }
  if (typeof customLlmFactory === 'function') {
    llmWorkerFactory = customLlmFactory;
  } else if (customLlmFactory === null) {
    llmWorkerFactory = null;
  }
  if (warmupDeferMs !== undefined) {
    micWarmupEventDeferMs = Number(warmupDeferMs);
  }
}

export function _resetOffscreenStateForTesting() {
  activeMicWarmup = null;
  resetSttWorkerState(new Error('test reset'));
  resetStreamWorkerState(new Error('test reset'));
  resetLlmWorkerState(new Error('test reset'));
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
  lastStreamRuntimeInfo = {
    streamReady: false,
    modelId: DEFAULT_STREAM_MODEL_ID,
    variantKey: 'cpu-int8',
    runtimeBackend: 'wasm',
    engine: '',
    hotwordCount: 0,
  };
  micWarmupEventDeferMs = MIC_WARMUP_EVENT_DEFER_MS;
}

export {
  disposeSttWorkerPipeline,
  handleOffscreenControlMessage,
  handleSwitchStt,
  micEngine,
};
