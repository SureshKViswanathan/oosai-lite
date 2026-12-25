import { extApi, sendRuntimeMessage } from '../common/browserApi.js';
import {
  analyzeFrameWithWasmVad,
  concatFloat32Arrays,
  decodeInt16Base64ToFloat32,
  trimSilence,
} from '../common/audioDsp.js';
import { ExtensionMicEngine } from '../offscreen/micEngine.js';

const DEFAULT_STT_MODEL_ID = 'Xenova/whisper-base.en';
const DEFAULT_STREAM_MODEL_ID = 'csukuangfj/sherpa-onnx-streaming-zipformer-en-2023-06-26';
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

const params = new URLSearchParams(location.search);
const autoClose = params.get('autoClose') === '1';
const captureMode = params.get('mode') === 'capture';

const btnAllow = document.getElementById('btnAllow');
const statusEl = document.getElementById('status');
const headingEl = document.getElementById('heading');
const descEl = document.getElementById('desc');

function setStatus(text, isErr = false) {
  statusEl.textContent = text;
  statusEl.className = isErr ? 'status err' : 'status';
}

async function requestMicOnce() {
  btnAllow.disabled = true;
  setStatus('Requesting microphone permission from your browser...');
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach((t) => t.stop());
    await sendRuntimeMessage({ type: 'MIC_PERMISSION_GRANTED' }).catch(() => {});
    setStatus('Microphone enabled! You can now use Voice Typing or the Dictation Panel on any hospital app.');
    btnAllow.textContent = 'Microphone Enabled';
    if (autoClose) {
      setTimeout(() => {
        try { window.close(); } catch {}
      }, 1000);
    }
  } catch (err) {
    btnAllow.disabled = false;
    setStatus(
      `Microphone access was not granted (${err?.name || err?.message || 'Permission denied'}). Click Allow in the browser prompt and try again.`,
      true
    );
  }
}

btnAllow.onclick = requestMicOnce;

// Firefox / Safari extension-context compute & live capture host mode (when opened with ?mode=capture)
if (captureMode) {
  headingEl.textContent = 'OOSAI-Lite Active Compute & Microphone Bridge';
  descEl.textContent =
    'Keep this lightweight extension tab open while dictating over plain-HTTP intranet pages in browsers without Offscreen APIs. Audio and AI inference stay 100% local in your browser.';
  btnAllow.textContent = 'Test / Allow Microphone';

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

  async function disposeSttWorkerPipeline({ forceTerminateIfBusy = true } = {}) {
    if (!sttWorker) {
      sttInitKey = '';
      sttInitPromise = null;
      sttInitPromiseKey = '';
      lastSttRuntimeInfo = { ...lastSttRuntimeInfo, sttReady: false, engine: '' };
      return { disposed: true, terminatedWorker: false };
    }
    if (forceTerminateIfBusy && sttPending.size > 0) {
      resetSttWorkerState(new Error('sttWorker reset'));
      return { disposed: true, terminatedWorker: true };
    }
    try {
      await Promise.race([
        callSttWorker('DISPOSE'),
        new Promise((_, reject) => setTimeout(() => reject(new Error('sttWorker DISPOSE timed out')), 1500)),
      ]);
      sttInitKey = '';
      sttInitPromise = null;
      sttInitPromiseKey = '';
      lastSttRuntimeInfo = { ...lastSttRuntimeInfo, sttReady: false, engine: '' };
      return { disposed: true, terminatedWorker: false };
    } catch (err) {
      resetSttWorkerState(err);
      return { disposed: true, terminatedWorker: true };
    }
  }

  async function transcribeViaSttWorker(float32Pcm, backendUrl, options = {}) {
    try {
      await ensureSttInitialized(backendUrl, options);
    } catch (err) {
      if (
        (err?.code === 'MODEL_NOT_FOUND' || options?.streamingOnly) &&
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

  // ---------------- Persistent Streaming Zipformer Dedicated Worker ----------------
  let streamWorker = null;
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

  function resetStreamWorkerState(err) {
    if (streamWorker) {
      try { streamWorker.terminate(); } catch {}
      streamWorker = null;
    }
    streamInitKey = '';
    streamInitPromise = null;
    streamInitPromiseKey = '';
    lastStreamRuntimeInfo = { ...lastStreamRuntimeInfo, streamReady: false, engine: '' };
    for (const [, entry] of streamPending) {
      entry.reject(err || new Error('streamWorker crashed or terminated'));
    }
    streamPending.clear();
  }

  function ensureStreamWorker() {
    if (streamWorker) return streamWorker;
    const workerUrl = resolveExtensionWorkerUrl('workers/streamWorker.js');
    const worker = new Worker(workerUrl, { type: 'module' });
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
      if (data.ok) pending.resolve(data.result);
      else {
        const err = new Error(data.error || 'streamWorker error');
        if (data.code) err.code = data.code;
        pending.reject(err);
      }
    });
    worker.addEventListener('error', (event) => resetStreamWorkerState(new Error(event?.message || 'streamWorker error')));
    worker.addEventListener('messageerror', () => resetStreamWorkerState(new Error('streamWorker messageerror')));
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

  function defaultStreamVariantForModel(streamModelId) {
    return /moonshine/i.test(String(streamModelId || '')) ? 'cpu-q8' : 'cpu-int8';
  }

  async function ensureStreamInitialized(backendUrl, options = {}, { force = false } = {}) {
    const cleanBackend = String(backendUrl || '').replace(/\/+$/, '');
    const resolvedStreamModelId = options.streamModelId || options.modelId || DEFAULT_STREAM_MODEL_ID;
    const initPayload = {
      backendUrl: cleanBackend,
      modelId: resolvedStreamModelId,
      variantKey: options.streamVariant || options.variantKey || defaultStreamVariantForModel(resolvedStreamModelId),
      budgetMB: options.budgetMB,
      pinnedModelIds: options.pinnedModelIds,
      skipCache: Boolean(options.skipCache),
      hotwords: Array.isArray(options.hotwords) ? options.hotwords : undefined,
    };
    const key = JSON.stringify({ backendUrl: cleanBackend, modelId: initPayload.modelId, variantKey: initPayload.variantKey });
    if (!force && streamInitKey === key && lastStreamRuntimeInfo.streamReady) {
      if (Array.isArray(initPayload.hotwords)) {
        callStreamWorker('UPDATE_HOTWORDS', { hotwords: initPayload.hotwords }).catch(() => {});
      }
      return lastStreamRuntimeInfo;
    }
    if (!force && streamInitPromise && streamInitPromiseKey === key) return streamInitPromise;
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

  async function handleSwitchStt(msg) {
    const cleanBackend = String(msg.backendUrl || '').replace(/\/+$/, '');
    const streamingOnly = Boolean(msg.streamingOnly);
    const enableLiveStreaming = Boolean(msg.enableLiveStreaming || streamingOnly);
    const nextModelId = msg.modelId || DEFAULT_STT_MODEL_ID;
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
          if (streamingOnly) throw streamErr;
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
        },
        { force: true }
      );
      if (Number(initRes?.evictedBytes || 0) > 0) evictedBytes += Number(initRes.evictedBytes);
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
      return {
        ok: false,
        code: err?.code || 'STT_INIT_FAILED',
        error: err?.message || String(err),
        terminatedWorker: Boolean(disposeRes.terminatedWorker),
        evictedBytes,
        evictedModels,
      };
    }
  }

  const engine = new ExtensionMicEngine(
    (evt) => {
      sendRuntimeMessage({ type: 'OFFSCREEN_MIC_EVENT', event: evt }).catch(() => {});
    },
    {
      transcribePcm: (pcm, backendUrl, opts) => transcribeViaSttWorker(pcm, backendUrl, opts),
      getRuntimeInfo: () => lastSttRuntimeInfo,
      streamStart: async ({ utteranceId, hotwords } = {}) => {
        if (!lastStreamRuntimeInfo.streamReady && streamInitPromise) await streamInitPromise;
        return callStreamWorker('START_STREAM', { utteranceId, hotwords });
      },
      streamFeedPcm: async (pcm, opts = {}) => {
        if (!lastStreamRuntimeInfo.streamReady) {
          if (streamInitPromise) await streamInitPromise;
          else await ensureStreamInitialized(opts.backendUrl, opts);
        }
        const { view, transfer } = prepareTransferableFloat32(pcm);
        return callStreamWorker('FEED_PCM', { pcm: view, utteranceId: opts.utteranceId }, transfer);
      },
      streamFlush: async ({ utteranceId, tailSilenceSec, resetAfter } = {}) => {
        if (!lastStreamRuntimeInfo.streamReady && streamInitPromise) await streamInitPromise;
        return callStreamWorker('FLUSH_UTTERANCE', { utteranceId, tailSilenceSec, resetAfter });
      },
      streamReset: async (utteranceId = 0) => {
        if (!streamWorker) return { ok: true };
        return callStreamWorker('RESET_STREAM', { utteranceId }).catch(() => ({ ok: true }));
      },
      getStreamRuntimeInfo: () => lastStreamRuntimeInfo,
    }
  );

  // Chunked PCM streaming Port from Service Worker -> Capture Tab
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

  extApi?.runtime?.onMessage?.addListener((msg, sender, sendResponse) => {
    if (!msg || (msg.target !== 'capture-tab' && msg.target !== 'offscreen')) return false;
    if (sender?.id && sender.id !== extApi.runtime.id) {
      sendResponse({ ok: false, error: 'Unauthorized capture-tab sender' });
      return false;
    }

    (async () => {
      try {
        if (msg.type === 'CAPTURE_TAB_PING') {
          sendResponse({ ok: true, ready: true, micActive: Boolean(engine.mediaStream) });
          return;
        }

        if (msg.type === 'OFFSCREEN_PING') {
          const sttStatus = await callSttWorker('STATUS', { budgetMB: msg.budgetMB }).catch(() => lastSttRuntimeInfo);
          lastSttRuntimeInfo = { ...lastSttRuntimeInfo, ...sttStatus };
          const streamStatus = streamWorker
            ? await callStreamWorker('STATUS').catch(() => lastStreamRuntimeInfo)
            : lastStreamRuntimeInfo;
          if (streamStatus && typeof streamStatus === 'object') {
            lastStreamRuntimeInfo = { ...lastStreamRuntimeInfo, ...streamStatus };
          }
          sendResponse({
            ok: true,
            ready: true,
            ...lastSttRuntimeInfo,
            streamReady: Boolean(lastStreamRuntimeInfo.streamReady),
            streamModelId: lastStreamRuntimeInfo.modelId,
            streamEngine: lastStreamRuntimeInfo.engine || '',
            streamHotwordCount: Number(lastStreamRuntimeInfo.hotwordCount || 0),
            micActive: Boolean(engine.mediaStream),
            nlpWorkerAlive: Boolean(nlpWorker),
          });
          return;
        }

        if (msg.type === 'OFFSCREEN_WARMUP_STT') {
          const wantStream = Boolean(msg.enableLiveStreaming);
          const streamingOnly = Boolean(msg.streamingOnly);
          let streamRes = null;
          if (wantStream) {
            const targetStreamId = msg.streamModelId || DEFAULT_STREAM_MODEL_ID;
            streamRes = await ensureStreamInitialized(
              msg.backendUrl,
              {
                streamModelId: targetStreamId,
                streamVariant: msg.streamVariant || defaultStreamVariantForModel(targetStreamId),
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
            sendResponse({
              ok: true,
              ...lastSttRuntimeInfo,
              sttReady: false,
              modelId: streamRes?.modelId || msg.streamModelId || DEFAULT_STREAM_MODEL_ID,
              runtimeBackend: 'wasm',
              sttThreads: 1,
              streamReady: Boolean(streamRes?.streamReady),
              streamModelId: streamRes?.modelId || DEFAULT_STREAM_MODEL_ID,
              streamingOnly: true,
            });
            return;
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
            },
            { force: true }
          );
          sendResponse({
            ok: true,
            ...res,
            streamReady: Boolean(lastStreamRuntimeInfo.streamReady),
            streamModelId: lastStreamRuntimeInfo.streamReady ? lastStreamRuntimeInfo.modelId : null,
          });
          return;
        }

        if (msg.type === 'OFFSCREEN_UPDATE_STREAM_HOTWORDS') {
          const nextHotwords = Array.isArray(msg.hotwords) ? msg.hotwords : [];
          engine.updateStreamHotwords(nextHotwords);
          if (!streamWorker || !lastStreamRuntimeInfo.streamReady) {
            sendResponse({ ok: true, updated: false });
            return;
          }
          const res = await callStreamWorker('UPDATE_HOTWORDS', {
            hotwords: nextHotwords,
            beamSize: msg.beamSize,
            contextScore: msg.contextScore,
          }).catch(() => ({ ok: false }));
          if (res?.ok && res.hotwordCount !== undefined) {
            lastStreamRuntimeInfo = { ...lastStreamRuntimeInfo, hotwordCount: res.hotwordCount };
          }
          sendResponse({ ok: true, updated: Boolean(res?.ok), hotwordCount: Number(res?.hotwordCount || 0) });
          return;
        }

        if (msg.type === 'OFFSCREEN_DISPOSE_STT') {
          const res = await disposeSttWorkerPipeline({
            forceTerminateIfBusy: msg.forceTerminateIfBusy !== false,
          });
          if (msg.includeStream !== false) {
            await disposeStreamWorkerPipeline({ forceTerminateIfBusy: true }).catch(() => {});
          }
          sendResponse({ ok: true, ...lastSttRuntimeInfo, ...res });
          return;
        }

        if (msg.type === 'OFFSCREEN_SWITCH_STT') {
          sendResponse(await handleSwitchStt(msg));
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
          const streamRes = streamWorker
            ? await callStreamWorker('CANCEL_DOWNLOAD').catch(() => ({ cancelled: false }))
            : { cancelled: false };
          const nlpRes = nlpWorker
            ? await runNlpOp('CANCEL_DOWNLOAD').catch(() => ({ cancelled: false }))
            : { cancelled: false };
          sendResponse({
            ok: true,
            cancelled: Boolean(sttRes?.cancelled || streamRes?.cancelled || nlpRes?.cancelled),
            sttCancelled: Boolean(sttRes?.cancelled),
            streamCancelled: Boolean(streamRes?.cancelled),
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
          const wantLiveStream = Boolean(msg.enableLiveStreaming === true && msg.mode !== 'smart-fill');
          const streamingOnly = Boolean(msg.streamingOnly);
          const wantPolish = Boolean(wantLiveStream && !streamingOnly && msg.enableWhisperPolishOnPause !== false);
          if (wantLiveStream) {
            const targetStreamId = msg.streamModelId || DEFAULT_STREAM_MODEL_ID;
            ensureStreamInitialized(msg.backendUrl, {
              streamModelId: targetStreamId,
              streamVariant: msg.streamVariant || defaultStreamVariantForModel(targetStreamId),
              budgetMB: msg.budgetMB,
              pinnedModelIds: msg.pinnedModelIds,
              hotwords: msg.hotwords,
            }).then(
              (stRt) => {
                engine.notifyStreamReady(stRt);
                if (wantPolish) {
                  ensureSttInitialized(msg.backendUrl, {
                    modelId: msg.modelId,
                    variantKey: msg.variantKey,
                    budgetMB: msg.budgetMB,
                    pinnedModelIds: msg.pinnedModelIds,
                  }).catch(() => {});
                }
              },
              (streamErr) => {
                if (streamingOnly) {
                  engine.emitSttError({
                    sessionId: msg.sessionId,
                    code: streamErr?.code || 'STT_INIT_FAILED',
                    error: streamErr?.message || String(streamErr),
                    modelId: msg.streamModelId || DEFAULT_STREAM_MODEL_ID,
                  });
                } else {
                  engine.notifyStreamFallback();
                }
              }
            );
          }
          const res = await engine.start({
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
            streamingEnabled: wantLiveStream,
            polishOnPause: wantPolish,
            streamModelId: msg.streamModelId || DEFAULT_STREAM_MODEL_ID,
            hotwords: msg.hotwords,
          });
          if (res.ok) {
            setStatus(`Listening (${msg.mode || 'voice-typing'}) — audio processed locally.`);
          } else if (res.code === 'MIC_PERMISSION_REQUIRED') {
            setStatus('Click "Test / Allow Microphone" above once to grant microphone permission, then click Dictate again.', true);
          }
          sendResponse({
            ...res,
            streaming: Boolean(wantLiveStream && !engine._streamFallbackActive),
          });
          return;
        }

        if (msg.type === 'OFFSCREEN_MIC_PAUSE') {
          setStatus('Paused.');
          sendResponse(engine.pause());
          return;
        }

        if (msg.type === 'OFFSCREEN_MIC_RESUME') {
          setStatus('Listening...');
          sendResponse(engine.resume());
          return;
        }

        if (msg.type === 'OFFSCREEN_MIC_RESTART') {
          sendResponse(engine.restart());
          return;
        }

        if (msg.type === 'OFFSCREEN_MIC_SET_MODE') {
          const res = engine.setMode(msg.mode);
          if (res.ok) setStatus(`Listening (${res.mode}) — audio processed locally.`);
          sendResponse(res);
          return;
        }

        if (msg.type === 'OFFSCREEN_MIC_STOP') {
          const res = await engine.stop({
            keepHandsFree: Boolean(msg.keepHandsFree),
            emitResultEvent: msg.emitResultEvent !== undefined ? Boolean(msg.emitResultEvent) : false,
          });
          setStatus('Ready.');
          sendResponse(res);
          return;
        }

        if (msg.type === 'OFFSCREEN_MIC_ABORT') {
          sendResponse(await engine.abort());
          return;
        }

        if (msg.type === 'OFFSCREEN_MIC_GET_STATE') {
          sendResponse({ ok: true, ...engine.getState() });
          return;
        }

        sendResponse({ ok: false, error: `Unknown capture message: ${msg.type}` });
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
}
