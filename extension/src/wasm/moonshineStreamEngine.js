/**
 * Moonshine Streaming / Windowed Sliding-Context In-Browser WASM Engine
 * Supports:
 *   - `Workmind/moonshine-streaming-small-ONNX` (MIT, ~158 MB INT8)
 *   - `Immortalizer/moonshine-streaming-medium-onnx` (MIT, ~365 MB INT8)
 *   - `onnx-community/moonshine-base-ONNX` (MIT, ~67 MB INT8)
 *
 * Features:
 *   - Exact 80-sample (5 ms @ 16 kHz) frame padding alignment required by Moonshine conv frontend
 *   - Rolling speech window up to 12 s (192,000 samples) with automatic stable prefix locking
 *     and 2 s acoustic tail retention on window roll
 *   - Incremental word-level diff & stability tracking (`stableRawText`, `deltaText`, `deltaWords`)
 *   - Strictly 100% offline via `modelCacheManager.js` (`env.allowRemoteModels = false`) + local `vendor/ort/`
 *   - Injectable `pipelineFactory` / `sessionFactory` for fast, deterministic unit testing
 *   - Exposes the exact unified streaming protocol expected by `streamWorker.js`
 */

import { pipeline, env } from '@huggingface/transformers';
import {
  MOONSHINE_STREAM_SMALL_ID,
  assertCpuSafeDtype,
  getModelSpec,
} from '../../../shared/modelCatalog.js';
import {
  createTransformersCustomCache,
  ensureModelCached,
} from '../common/modelCacheManager.js';

export const MOONSHINE_STREAM_DEFAULT_ID = MOONSHINE_STREAM_SMALL_ID;
export const MOONSHINE_FRAME_ALIGNMENT = 80;
export const MOONSHINE_SAMPLE_RATE = 16000;
export const MOONSHINE_MAX_WINDOW_SAMPLES = 12 * MOONSHINE_SAMPLE_RATE; // 12 s
export const MOONSHINE_OVERLAP_KEEP_SAMPLES = 2 * MOONSHINE_SAMPLE_RATE; // 2 s tail on roll
export const MOONSHINE_MIN_DECODE_STEP_SAMPLES = 3200; // 200 ms between incremental passes
export const MOONSHINE_MIN_AUDIO_SAMPLES = 1600; // 100 ms minimum audio to decode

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

/**
 * Pads a 16 kHz Float32 PCM buffer with trailing zeros to an exact multiple of 80 samples
 * (Moonshine's convolutional frontend stride alignment).
 */
export function alignPcmTo80Samples(samples) {
  const arr =
    samples instanceof Float32Array
      ? samples
      : samples && samples.length
        ? new Float32Array(samples)
        : new Float32Array(0);
  if (arr.length === 0) return new Float32Array(0);
  const rem = arr.length % MOONSHINE_FRAME_ALIGNMENT;
  if (rem === 0) return arr;
  const paddedLen = arr.length + (MOONSHINE_FRAME_ALIGNMENT - rem);
  const out = new Float32Array(paddedLen);
  out.set(arr, 0);
  return out;
}

function splitCleanWords(text) {
  return String(text || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * Computes word-level common prefix & incremental delta between consecutive streaming decodes.
 */
export function computeWordDiff(prevText, nextText) {
  const prevWords = splitCleanWords(prevText);
  const nextWords = splitCleanWords(nextText);

  let common = 0;
  const minLen = Math.min(prevWords.length, nextWords.length);
  while (
    common < minLen &&
    prevWords[common].toLowerCase().replace(/^[^\w]+|[^\w]+$/g, '') ===
      nextWords[common].toLowerCase().replace(/^[^\w]+|[^\w]+$/g, '')
  ) {
    common++;
  }

  const stablePrefix = nextWords.slice(0, common).join(' ');
  const deltaWords = nextWords.slice(common);
  const deltaText = deltaWords.join(' ');
  const changed =
    prevWords.length !== nextWords.length || common !== nextWords.length || prevText.trim() !== nextText.trim();

  return {
    commonWordCount: common,
    stablePrefix,
    deltaWords,
    deltaText,
    changed,
  };
}

function concatChunks(chunks, totalLen) {
  const out = new Float32Array(totalLen);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.length;
  }
  return out;
}

export class MoonshineStreamSession {
  constructor({
    pipelineFactory = null,
    sessionFactory = null,
    nowFn = null,
    maxWindowSamples = MOONSHINE_MAX_WINDOW_SAMPLES,
    overlapKeepSamples = MOONSHINE_OVERLAP_KEEP_SAMPLES,
    decodeStepSamples = MOONSHINE_MIN_DECODE_STEP_SAMPLES,
  } = {}) {
    this.pipelineFactory = typeof pipelineFactory === 'function' ? pipelineFactory : null;
    this.sessionFactory = typeof sessionFactory === 'function' ? sessionFactory : null;
    this.nowFn = typeof nowFn === 'function' ? nowFn : () => performance.now();
    this.maxWindowSamples = Math.max(16000, Number(maxWindowSamples) || MOONSHINE_MAX_WINDOW_SAMPLES);
    this.overlapKeepSamples = Math.min(
      Math.floor(this.maxWindowSamples / 2),
      Math.max(1600, Number(overlapKeepSamples) || MOONSHINE_OVERLAP_KEEP_SAMPLES)
    );
    this.decodeStepSamples = Math.max(80, Number(decodeStepSamples) || MOONSHINE_MIN_DECODE_STEP_SAMPLES);

    this.pipe = null;
    this.customSession = null;
    this.modelId = MOONSHINE_STREAM_DEFAULT_ID;
    this.variantKey = 'cpu-q8';
    this.ready = false;
    this.hotwords = [];
    this._ortDir = resolveOrtDir();
    this._queue = Promise.resolve();

    this._resetUtteranceBuffers(0);
  }

  _resetUtteranceBuffers(utteranceId = 0) {
    this._utteranceId = Number(utteranceId) || 0;
    this._windowChunks = [];
    this._windowSamples = 0;
    this._samplesSinceDecode = 0;
    this._lockedPrefixText = '';
    this._prevWindowText = '';
    this._lastEmittedFullText = '';
    this._lastStableText = '';
    this._chunksDecoded = 0;
    this._totalComputeMs = 0;
  }

  getRuntimeInfo() {
    return {
      streamReady: this.ready,
      ready: this.ready,
      modelId: this.modelId,
      variantKey: this.variantKey,
      runtimeBackend: 'wasm',
      engine: 'moonshine-stream-wasm',
      hotwordCount: this.hotwords.length,
      ortDir: this._ortDir,
    };
  }

  async init(backendUrl = '', opts = {}) {
    const cleanBackend = String(backendUrl || '').replace(/\/+$/, '');
    const rawModelId = opts.modelId || MOONSHINE_STREAM_DEFAULT_ID;
    const spec = getModelSpec(rawModelId);
    const resolvedModelId = spec ? spec.id : rawModelId;
    const variantKey = opts.variantKey || 'cpu-q8';
    const dtype = opts.dtype || 'q8';

    // Strictly enforce CPU-safe dtype on WASM (never q4/q4f16!)
    assertCpuSafeDtype('wasm', dtype);

    if (this.ready && this.modelId === resolvedModelId && !opts.force) {
      if (Array.isArray(opts.hotwords)) this.hotwords = [...opts.hotwords];
      return this.getRuntimeInfo();
    }

    await this.dispose();
    this._ortDir = resolveOrtDir(opts.ortDir);

    if (Array.isArray(opts.hotwords)) {
      this.hotwords = [...opts.hotwords];
    }

    if (this.sessionFactory) {
      this.customSession = await this.sessionFactory({
        modelId: resolvedModelId,
        variantKey,
        ortDir: this._ortDir,
        backendUrl: cleanBackend,
      });
      this.modelId = resolvedModelId;
      this.variantKey = variantKey;
      this.ready = true;
      return this.getRuntimeInfo();
    }

    if (!this.pipelineFactory && cleanBackend && opts.skipCache !== true) {
      await ensureModelCached(cleanBackend, resolvedModelId, variantKey, {
        budgetMB: opts.budgetMB,
        pinnedModelIds: opts.pinnedModelIds,
        signal: opts.signal,
        onProgress: opts.onProgress,
      });
    }

    // Strict offline LAN mirror + local ORT WASM paths (ZERO remote HF / CDN fetches!)
    env.allowRemoteModels = false;
    env.allowLocalModels = true;
    env.localModelPath = cleanBackend ? `${cleanBackend}/api/v1/models/` : './models/';
    env.useCustomCache = true;
    env.useBrowserCache = false;
    if (opts.customCache || cleanBackend) {
      env.customCache =
        opts.customCache ||
        createTransformersCustomCache(cleanBackend, {
          budgetMB: opts.budgetMB,
          pinnedModelIds: opts.pinnedModelIds,
        });
    }

    if (env.backends?.onnx?.wasm) {
      env.backends.onnx.wasm.wasmPaths = {
        mjs: `${this._ortDir}ort-wasm-simd-threaded.jsep.mjs`,
        wasm: `${this._ortDir}ort-wasm-simd-threaded.jsep.wasm`,
      };
      env.backends.onnx.wasm.numThreads = 1;
      env.backends.onnx.wasm.proxy = false;
    }

    const factory = this.pipelineFactory || pipeline;
    this.pipe = await factory('automatic-speech-recognition', resolvedModelId, {
      device: 'wasm',
      dtype,
      local_files_only: true,
      progress_callback: (info) => {
        if (typeof opts.onProgress === 'function') opts.onProgress(info);
      },
    });

    this.modelId = resolvedModelId;
    this.variantKey = variantKey;
    this.ready = true;
    return this.getRuntimeInfo();
  }

  async _decodeAlignedPcm(pcm16k) {
    const aligned = alignPcmTo80Samples(pcm16k);
    if (aligned.length < MOONSHINE_FRAME_ALIGNMENT) return '';

    const segSec = aligned.length / MOONSHINE_SAMPLE_RATE;
    const maxNewTokens = Math.min(188, Math.max(16, Math.ceil(segSec * 8)));

    if (this.customSession) {
      const out = await this.customSession.transcribe(aligned, {
        maxNewTokens,
        sampleRate: MOONSHINE_SAMPLE_RATE,
      });
      return String(typeof out === 'string' ? out : out?.text || '').trim();
    }

    const output = await this.pipe(aligned, {
      max_new_tokens: maxNewTokens,
      return_timestamps: false,
      do_sample: false,
      temperature: 0,
    });
    return String(output?.text || '').trim();
  }

  _combineLockedAndWindow(windowText) {
    const locked = this._lockedPrefixText.trim();
    const win = String(windowText || '').trim();
    if (!locked) return win;
    if (!win) return locked;

    // Deduplicate overlap boundary between locked prefix and rolled sliding window
    const lockedWords = splitCleanWords(locked);
    const winWords = splitCleanWords(win);
    const maxK = Math.min(6, lockedWords.length, winWords.length);
    for (let k = maxK; k >= 1; k--) {
      let match = true;
      for (let j = 0; j < k; j++) {
        const a = lockedWords[lockedWords.length - k + j].toLowerCase().replace(/^[^\w]+|[^\w]+$/g, '');
        const b = winWords[j].toLowerCase().replace(/^[^\w]+|[^\w]+$/g, '');
        if (!a || a !== b) {
          match = false;
          break;
        }
      }
      if (match) {
        const rem = winWords.slice(k).join(' ');
        return rem ? `${locked} ${rem}` : locked;
      }
    }
    return `${locked} ${win}`;
  }

  _rollWindowIfNeeded() {
    if (this._windowSamples <= this.maxWindowSamples) return;

    // Lock stable words from the outgoing window before trimming oldest audio
    const prevWords = splitCleanWords(this._prevWindowText);
    if (prevWords.length > 2) {
      const lockable = prevWords.slice(0, prevWords.length - 2).join(' ');
      this._lockedPrefixText = this._combineLockedAndWindow(lockable);
    } else if (prevWords.length > 0 && !this._lockedPrefixText) {
      this._lockedPrefixText = prevWords.join(' ');
    }

    const full = concatChunks(this._windowChunks, this._windowSamples);
    const keepStart = Math.max(0, full.length - this.overlapKeepSamples);
    const kept = full.slice(keepStart);
    this._windowChunks = [kept];
    this._windowSamples = kept.length;
    this._prevWindowText = '';
  }

  startUtterance({ utteranceId = 1, hotwords } = {}) {
    if (Array.isArray(hotwords)) {
      this.hotwords = [...hotwords];
    }
    this._resetUtteranceBuffers(utteranceId);
    return {
      ok: true,
      utteranceId: this._utteranceId,
      modelId: this.modelId,
      engine: 'moonshine-stream-wasm',
    };
  }

  feedPcm(pcm16k, { utteranceId } = {}) {
    const run = async () => {
      if (!this.ready) {
        const err = new Error('Moonshine stream engine not initialized');
        err.code = 'STREAM_NOT_READY';
        throw err;
      }
      if (utteranceId && utteranceId !== this._utteranceId) {
        this._resetUtteranceBuffers(utteranceId);
      }

      const samples =
        pcm16k instanceof Float32Array ? pcm16k : new Float32Array(pcm16k || 0);
      if (samples.length > 0) {
        const copy = new Float32Array(samples);
        this._windowChunks.push(copy);
        this._windowSamples += copy.length;
        this._samplesSinceDecode += copy.length;
      }

      if (
        this._windowSamples < MOONSHINE_MIN_AUDIO_SAMPLES ||
        this._samplesSinceDecode < this.decodeStepSamples
      ) {
        return {
          utteranceId: this._utteranceId,
          rawText: this._lastEmittedFullText,
          stableRawText: this._lastStableText,
          deltaText: '',
          deltaWords: [],
          changed: false,
          computeMs: 0,
          chunksDecoded: this._chunksDecoded,
          modelId: this.modelId,
          engine: 'moonshine-stream-wasm',
        };
      }

      this._rollWindowIfNeeded();
      this._samplesSinceDecode = 0;

      const t0 = this.nowFn();
      const activeAudio = concatChunks(this._windowChunks, this._windowSamples);
      const windowText = await this._decodeAlignedPcm(activeAudio);
      const computeMs = Math.max(0, Math.round(this.nowFn() - t0));
      this._chunksDecoded += 1;
      this._totalComputeMs += computeMs;

      const winDiff = computeWordDiff(this._prevWindowText, windowText);
      this._prevWindowText = windowText;

      const fullText = this._combineLockedAndWindow(windowText);
      const fullDiff = computeWordDiff(this._lastEmittedFullText, fullText);
      const stableFullText = this._combineLockedAndWindow(winDiff.stablePrefix);

      this._lastEmittedFullText = fullText;
      this._lastStableText = stableFullText || this._lockedPrefixText;

      return {
        utteranceId: this._utteranceId,
        rawText: fullText,
        stableRawText: this._lastStableText,
        deltaText: fullDiff.deltaText,
        deltaWords: fullDiff.deltaWords,
        changed: fullDiff.changed,
        computeMs,
        chunksDecoded: this._chunksDecoded,
        modelId: this.modelId,
        engine: 'moonshine-stream-wasm',
      };
    };

    const task = this._queue.then(run, run);
    this._queue = task.catch(() => {});
    return task;
  }

  flushUtterance({ utteranceId, resetAfter = true } = {}) {
    const run = async () => {
      if (!this.ready) {
        const err = new Error('Moonshine stream engine not initialized');
        err.code = 'STREAM_NOT_READY';
        throw err;
      }
      const targetUttId = utteranceId || this._utteranceId;
      let computeMs = 0;
      let finalText = this._lastEmittedFullText;

      if (this._windowSamples >= MOONSHINE_FRAME_ALIGNMENT) {
        const t0 = this.nowFn();
        const activeAudio = concatChunks(this._windowChunks, this._windowSamples);
        const windowText = await this._decodeAlignedPcm(activeAudio);
        computeMs = Math.max(0, Math.round(this.nowFn() - t0));
        this._chunksDecoded += 1;
        this._totalComputeMs += computeMs;
        finalText = this._combineLockedAndWindow(windowText);
      }

      const diff = computeWordDiff(this._lastEmittedFullText, finalText);
      const result = {
        utteranceId: targetUttId,
        rawText: finalText,
        text: finalText,
        stableRawText: finalText,
        deltaText: diff.deltaText,
        deltaWords: diff.deltaWords,
        changed: diff.changed,
        computeMs,
        totalComputeMs: this._totalComputeMs,
        chunksDecoded: this._chunksDecoded,
        modelId: this.modelId,
        engine: 'moonshine-stream-wasm',
      };

      if (resetAfter) {
        this._resetUtteranceBuffers(0);
      } else {
        this._lastEmittedFullText = finalText;
        this._lastStableText = finalText;
      }

      return result;
    };

    const task = this._queue.then(run, run);
    this._queue = task.catch(() => {});
    return task;
  }

  resetUtterance(utteranceId = 0) {
    this._resetUtteranceBuffers(utteranceId);
    return { ok: true, utteranceId: this._utteranceId };
  }

  async transcribeSingleShot(pcm16k, backendUrl = '', opts = {}) {
    if (!this.ready) {
      await this.init(backendUrl, opts);
    }
    this.startUtterance({ utteranceId: 1, hotwords: opts.hotwords });
    const samples = pcm16k instanceof Float32Array ? pcm16k : new Float32Array(pcm16k || 0);
    if (samples.length > 0) {
      this._windowChunks = [new Float32Array(samples)];
      this._windowSamples = samples.length;
    }
    const res = await this.flushUtterance({ utteranceId: 1, resetAfter: true });
    return {
      text: res.rawText,
      latencyMs: res.totalComputeMs,
      durationSec: +(samples.length / MOONSHINE_SAMPLE_RATE).toFixed(2),
      modelId: this.modelId,
      engine: 'moonshine-stream-wasm',
      runtimeBackend: 'wasm',
    };
  }

  async dispose() {
    await this._queue.catch(() => {});
    const p = this.pipe;
    const cs = this.customSession;
    this.pipe = null;
    this.customSession = null;
    this.ready = false;
    this._resetUtteranceBuffers(0);
    if (p && typeof p.dispose === 'function') {
      await p.dispose().catch(() => {});
    }
    if (cs && typeof cs.dispose === 'function') {
      await cs.dispose().catch(() => {});
    }
    return { disposed: true };
  }
}

let singletonSession = null;

function ensureSingleton(opts = {}) {
  if (!singletonSession || opts.pipelineFactory || opts.sessionFactory) {
    if (singletonSession && (opts.pipelineFactory || opts.sessionFactory)) {
      singletonSession.dispose().catch(() => {});
    }
    singletonSession = new MoonshineStreamSession(opts);
  }
  return singletonSession;
}

export async function initMoonshineStream(backendUrl = '', opts = {}) {
  const session = ensureSingleton(opts);
  return session.init(backendUrl, opts);
}

export function startMoonshineUtterance(opts = {}) {
  const session = ensureSingleton();
  return session.startUtterance(opts);
}

export function feedMoonshinePcm(pcm16k, opts = {}) {
  const session = ensureSingleton();
  return session.feedPcm(pcm16k, opts);
}

export function flushMoonshineUtterance(opts = {}) {
  const session = ensureSingleton();
  return session.flushUtterance(opts);
}

export function updateMoonshineHotwords(hotwords = []) {
  const session = ensureSingleton();
  session.hotwords = Array.isArray(hotwords) ? [...hotwords] : [];
  return { ok: true, hotwordCount: session.hotwords.length };
}

export function resetMoonshineUtterance(utteranceId = 0) {
  const session = ensureSingleton();
  return session.resetUtterance(utteranceId);
}

export function transcribeMoonshinePcm(pcm16k, backendUrl = '', opts = {}) {
  const session = ensureSingleton(opts);
  return session.transcribeSingleShot(pcm16k, backendUrl, opts);
}

export function getMoonshineRuntimeInfo() {
  return singletonSession
    ? singletonSession.getRuntimeInfo()
    : {
        streamReady: false,
        ready: false,
        modelId: MOONSHINE_STREAM_DEFAULT_ID,
        variantKey: 'cpu-q8',
        runtimeBackend: 'wasm',
        engine: 'moonshine-stream-wasm',
        hotwordCount: 0,
      };
}

export async function disposeMoonshineStream() {
  if (!singletonSession) return { disposed: true };
  const s = singletonSession;
  singletonSession = null;
  return s.dispose();
}

export default MoonshineStreamSession;
