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
import { ExtensionMicEngine } from './micEngine.js';

const DEFAULT_STT_MODEL_ID = 'Xenova/whisper-base.en';
const NLP_IDLE_TIMEOUT_MS = 240_000; // 4 minutes idle -> terminate nlpWorker to free OS WASM RAM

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
  return extApi.runtime.getURL(clean);
}

let reqSeq = 0;

// ---------------- Persistent STT Dedicated Worker ----------------
let sttWorker = null;
const sttPending = new Map();
let sttInitKey = '';
let sttInitPromise = null;
let sttInitPromiseKey = '';
let lastSttRuntimeInfo = {
  sttReady: false,
  modelId: DEFAULT_STT_MODEL_ID,
  engine: 'whisper-base.en-wasm',
  sttThreads: 1,
  runtimeBackend: 'wasm',
  degradedFromWebGpu: false,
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
}

function resetSttWorkerState(err) {
  if (sttWorker) {
    try { sttWorker.terminate(); } catch {}
    sttWorker = null;
  }
  sttInitKey = '';
  sttInitPromise = null;
  sttInitPromiseKey = '';
  lastSttRuntimeInfo = { ...lastSttRuntimeInfo, sttReady: false };
  for (const [, entry] of sttPending) {
    entry.reject(err || new Error('sttWorker crashed or terminated'));
  }
  sttPending.clear();
}

function ensureSttWorker() {
  if (sttWorker) return sttWorker;
  const workerUrl = resolveExtensionWorkerUrl('workers/sttWorker.js');
  const worker = new Worker(workerUrl, { type: 'module' });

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
    /MODEL_BUDGET_EXCEEDED|aborted/i.test(msg)
  );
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
  };
  const key = JSON.stringify({
    backendUrl: initPayload.backendUrl,
    modelId: initPayload.modelId,
    variantKey: initPayload.variantKey,
    device: initPayload.device || null,
    dtype: initPayload.dtype || null,
  });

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
      lastSttRuntimeInfo = { ...lastSttRuntimeInfo, ...res };
      return res;
    } catch (err) {
      if (!initPayload.skipCache && cleanBackend && !isNonRetriableInitError(err)) {
        // Offline fallback: if manifest fetch failed but weights are already cached, allow skipCache init
        const retryRes = await callSttWorker('INIT', { ...initPayload, skipCache: true });
        sttInitKey = key;
        lastSttRuntimeInfo = { ...lastSttRuntimeInfo, ...retryRes };
        return retryRes;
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

extApi.runtime.onConnect.addListener((port) => {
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

// Control messages (PING, WARMUP, NLP extraction, cache/hardware ops, live USER_MEDIA dictation, single-shot PCM)
extApi.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target !== 'offscreen') return false;
  if (sender?.id && sender.id !== extApi.runtime.id) {
    sendResponse({ ok: false, error: 'Unauthorized offscreen sender' });
    return false;
  }

  (async () => {
    try {
      if (msg.type === 'OFFSCREEN_PING') {
        const sttStatus = await callSttWorker('STATUS', { budgetMB: msg.budgetMB }).catch(() => lastSttRuntimeInfo);
        lastSttRuntimeInfo = { ...lastSttRuntimeInfo, ...sttStatus };
        sendResponse({
          ok: true,
          ...lastSttRuntimeInfo,
          micActive: Boolean(micEngine.mediaStream),
          nlpWorkerAlive: Boolean(nlpWorker),
        });
        return;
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
          },
          { force: true }
        );
        sendResponse({ ok: true, ...res });
        return;
      }

      if (msg.type === 'OFFSCREEN_VAD_FRAME') {
        const pcm = decodeInt16Base64ToFloat32(msg.pcmBase64);
        const vad = await analyzeFrameWithWasmVad(pcm, msg.threshold || 0.015);
        sendResponse({ ok: true, ...vad });
        return;
      }

      if (msg.type === 'OFFSCREEN_TRANSCRIBE_PCM') {
        const rawPcm = decodeInt16Base64ToFloat32(msg.pcmBase64);
        const result = await transcribeRawPcm(rawPcm, msg.backendUrl, {
          modelId: msg.modelId,
          variantKey: msg.variantKey,
          budgetMB: msg.budgetMB,
          pinnedModelIds: msg.pinnedModelIds,
          initialPrompt: msg.initialPrompt,
          skipPrompt: Boolean(msg.skipPrompt),
        });
        sendResponse(result);
        return;
      }

      if (msg.type === 'OFFSCREEN_PROBE_HARDWARE') {
        const res = await callSttWorker('PROBE', { policy: msg.policy || {} });
        sendResponse({ ok: true, ...(res?.hardware || {}), ...res });
        return;
      }

      if (msg.type === 'OFFSCREEN_CACHE_STATUS') {
        const status = await callSttWorker('CACHE_STATUS', { budgetMB: msg.budgetMB });
        sendResponse({ ok: true, ...status });
        return;
      }

      if (msg.type === 'OFFSCREEN_CLEAR_INACTIVE_MODELS') {
        const res = await callSttWorker('CLEAR_INACTIVE', {
          activeModelIds: msg.activeModelIds || [],
          budgetMB: msg.budgetMB,
        });
        sendResponse({ ok: true, ...res });
        return;
      }

      if (msg.type === 'OFFSCREEN_CANCEL_DOWNLOAD') {
        const sttRes = await callSttWorker('CANCEL_DOWNLOAD').catch(() => ({ cancelled: false }));
        const nlpRes = nlpWorker
          ? await runNlpOp('CANCEL_DOWNLOAD').catch(() => ({ cancelled: false }))
          : { cancelled: false };
        sendResponse({
          ok: true,
          cancelled: Boolean(sttRes?.cancelled || nlpRes?.cancelled),
          sttCancelled: Boolean(sttRes?.cancelled),
          nlpCancelled: Boolean(nlpRes?.cancelled),
        });
        return;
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
        sendResponse({ ok: true, ...res });
        return;
      }

      if (msg.type === 'OFFSCREEN_SYNC_LEXICON' || msg.type === 'SYNC_LEXICON') {
        const res = await runNlpOp('SYNC_LEXICON', {
          masterBundle: msg.masterBundle ?? null,
          terminologyBundle: msg.terminologyBundle ?? null,
        });
        sendResponse({ ok: true, ...res });
        return;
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
        sendResponse({ ok: true, ...res });
        return;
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
        sendResponse({ ok: true, ...res });
        return;
      }

      if (msg.type === 'OFFSCREEN_DISPOSE_NLP') {
        if (nlpWorker) {
          await runNlpOp('DISPOSE').catch(() => {});
        }
        terminateNlpWorker();
        sendResponse({ ok: true, nlpWorkerAlive: false });
        return;
      }

      if (msg.type === 'OFFSCREEN_MIC_START') {
        const res = await micEngine.start({
          sessionId: msg.sessionId,
          mode: msg.mode,
          backendUrl: msg.backendUrl,
          modelId: msg.modelId,
          variantKey: msg.variantKey,
          budgetMB: msg.budgetMB,
          pinnedModelIds: msg.pinnedModelIds,
          micProfile: msg.micProfile,
          initialPrompt: msg.initialPrompt,
          handsFree: Boolean(msg.handsFree),
        });
        sendResponse(res);
        return;
      }

      if (msg.type === 'OFFSCREEN_MIC_PAUSE') {
        sendResponse(micEngine.pause());
        return;
      }

      if (msg.type === 'OFFSCREEN_MIC_RESUME') {
        sendResponse(micEngine.resume());
        return;
      }

      if (msg.type === 'OFFSCREEN_MIC_RESTART') {
        sendResponse(micEngine.restart());
        return;
      }

      if (msg.type === 'OFFSCREEN_MIC_SET_MODE') {
        sendResponse(micEngine.setMode(msg.mode));
        return;
      }

      if (msg.type === 'OFFSCREEN_MIC_STOP') {
        const res = await micEngine.stop({
          keepHandsFree: Boolean(msg.keepHandsFree),
          emitResultEvent: msg.emitResultEvent !== undefined ? Boolean(msg.emitResultEvent) : false,
        });
        sendResponse(res);
        return;
      }

      if (msg.type === 'OFFSCREEN_MIC_ABORT') {
        const res = await micEngine.abort();
        sendResponse(res);
        return;
      }

      if (msg.type === 'OFFSCREEN_MIC_GET_STATE') {
        sendResponse({ ok: true, ...micEngine.getState() });
        return;
      }

      sendResponse({ ok: false, error: `Unknown offscreen message: ${msg.type}` });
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
