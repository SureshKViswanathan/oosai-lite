/**
 * Silero VAD v5 In-Browser ONNX Runtime Web Engine
 * - Runs strictly locally via `onnxruntime-web/wasm` using the single JSEP WASM binary
 *   (`${ortDir}ort-wasm-simd-threaded.jsep.{mjs,wasm}`, numThreads = 1, proxy = false).
 * - Zero `extApi.runtime` / `extApi.storage` dependencies so it runs cleanly in Offscreen,
 *   Capture-Tab, Dedicated Workers, and Node unit tests.
 * - Loads `onnx-community/silero-vad` (`onnx/model.onnx`) via `modelCacheManager.js`
 *   and falls back gracefully to `analyzeFrameWithWasmVad` when model weights are unavailable.
 * - Exact 512-sample (32 ms @ 16 kHz) FIFO ring buffer + 64-sample context (`[1, 576]`),
 *   hysteresis (default 0.42 / 0.28), adaptive hangover (`setHangoverMs`), 500 ms pre-roll ring buffer,
 *   and 150 ms acoustic boundary overlap ring (`getOverlapTailSamples`).
 */

import * as ortNs from 'onnxruntime-web/wasm';
import { analyzeFrameWithWasmVad } from '../common/audioDsp.js';
import { ensureModelCached, readCachedModelBuffer } from '../common/modelCacheManager.js';

const ort = ortNs?.InferenceSession ? ortNs : ortNs?.default || ortNs;

export const SILERO_VAD_MODEL_ID = 'onnx-community/silero-vad';
export const SILERO_VAD_MODEL_REL_PATH = 'onnx-community/silero-vad/onnx/model.onnx';
export const SILERO_FRAME_SAMPLES = 512;
export const SILERO_CONTEXT_SAMPLES = 64;
export const SILERO_WINDOW_SAMPLES = SILERO_FRAME_SAMPLES + SILERO_CONTEXT_SAMPLES; // 576
export const SILERO_STATE_SIZE = 2 * 1 * 128; // 256

function resolveOrtDir(customOrtDir = null) {
  if (customOrtDir && typeof customOrtDir === 'string') {
    return customOrtDir.endsWith('/') ? customOrtDir : `${customOrtDir}/`;
  }
  if (typeof location !== 'undefined' && location.origin && location.origin !== 'null') {
    return `${location.origin}/vendor/ort/`;
  }
  return './vendor/ort/';
}

function configureOrtWasm(customOrtDir = null) {
  const ortDir = resolveOrtDir(customOrtDir);
  if (ort?.env?.wasm) {
    ort.env.wasm.wasmPaths = {
      mjs: `${ortDir}ort-wasm-simd-threaded.jsep.mjs`,
      wasm: `${ortDir}ort-wasm-simd-threaded.jsep.wasm`,
    };
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.proxy = false;
  }
  return ortDir;
}

function computeDcCorrectedRms(samples) {
  const len = samples?.length || 0;
  if (len === 0) return 0;
  let sum = 0;
  for (let i = 0; i < len; i++) {
    sum += samples[i];
  }
  const mean = sum / len;
  let sq = 0;
  for (let i = 0; i < len; i++) {
    const d = samples[i] - mean;
    sq += d * d;
  }
  return Math.sqrt(sq / len);
}

function clamp01(val, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(1, n));
}

export class SileroVadProcessor {
  constructor({
    startThreshold = 0.42,
    endThreshold = 0.28,
    preRollMs = 500,
    overlapMs = 150,
    hangoverMs = 650,
    sampleRate = 16000,
    rmsFallbackThreshold = 0.014,
    sessionFactory = null,
  } = {}) {
    this.sampleRate =
      Number.isFinite(Number(sampleRate)) && Number(sampleRate) > 0 ? Number(sampleRate) : 16000;
    this.frameSize = SILERO_FRAME_SAMPLES;
    this.contextSize = SILERO_CONTEXT_SAMPLES;
    this.rmsFallbackThreshold =
      Number.isFinite(Number(rmsFallbackThreshold)) && Number(rmsFallbackThreshold) > 0
        ? Number(rmsFallbackThreshold)
        : 0.014;
    this.sessionFactory = typeof sessionFactory === 'function' ? sessionFactory : null;

    this.setThresholds(startThreshold, endThreshold);

    this.preRollMs = Math.max(0, Number(preRollMs) || 0);
    this.preRollCapacity = Math.round((this.preRollMs / 1000) * this.sampleRate);
    this._preRollRing = new Float32Array(this.preRollCapacity);
    this._preRollWritePos = 0;
    this._preRollCount = 0;

    // Continuous rolling tail ring for acoustic boundary overlap between pause-split utterances
    this.overlapMs = Math.max(0, Number(overlapMs) || 0);
    this._overlapRingCapacity = Math.max(
      Math.round((Math.max(this.overlapMs, 250) / 1000) * this.sampleRate),
      this.frameSize
    );
    this._overlapRing = new Float32Array(this._overlapRingCapacity);
    this._overlapWritePos = 0;
    this._overlapCount = 0;

    this.setHangoverMs(hangoverMs);

    // Silero VAD v5 recurrent state ([2, 1, 128]) and 64-sample context
    this._state = new Float32Array(SILERO_STATE_SIZE);
    this._context = new Float32Array(SILERO_CONTEXT_SAMPLES);
    this._inputWindow = new Float32Array(SILERO_WINDOW_SAMPLES);
    this._srData = BigInt64Array.from([BigInt(Math.round(this.sampleRate))]);

    // Exact 512-sample FIFO buffer
    this._fifo = new Float32Array(4096);
    this._fifoLen = 0;

    // Hysteresis + hangover state
    this._hysteresisSpeech = false;
    this._isSpeech = false;
    this._hangoverSamplesRemaining = 0;
    this._lastProb = 0;

    // Runtime session state
    this.session = null;
    this.engine = 'wasm-rms-fallback';
    this._ready = false;
    this._ortDir = resolveOrtDir();
    this._initPromise = null;
    this._processQueue = Promise.resolve();
  }

  setHangoverMs(ms) {
    const num = Number(ms);
    this.hangoverMs = Number.isFinite(num) && num >= 0 ? num : 650;
    this.hangoverSamples = Math.round((this.hangoverMs / 1000) * this.sampleRate);
    if (this._hangoverSamplesRemaining > this.hangoverSamples) {
      this._hangoverSamplesRemaining = this.hangoverSamples;
    }
  }

  setThresholds(startThreshold = 0.42, endThreshold = 0.28) {
    this.startThreshold = clamp01(startThreshold, 0.42);
    const clampedEnd = clamp01(endThreshold, 0.28);
    this.endThreshold = Math.min(this.startThreshold, clampedEnd);
  }

  getRuntimeInfo() {
    return {
      ready: this._ready,
      engine: this.engine,
      modelId: SILERO_VAD_MODEL_ID,
      sampleRate: this.sampleRate,
      frameSize: this.frameSize,
      contextSize: this.contextSize,
      startThreshold: this.startThreshold,
      endThreshold: this.endThreshold,
      preRollMs: this.preRollMs,
      overlapMs: this.overlapMs,
      hangoverMs: this.hangoverMs,
      ortDir: this._ortDir,
    };
  }

  async init(backendUrl = '', { signal, onProgress, ortDir, cacheOptions, modelBuffer, force = false } = {}) {
    if (this.session && this._ready && !force) {
      return { ok: true, engine: this.engine, ready: true, ortDir: this._ortDir };
    }
    if (this._initPromise && !force) {
      return this._initPromise;
    }

    const runInit = async () => {
      this._ortDir = configureOrtWasm(ortDir);

      if (force && this.session) {
        const old = this.session;
        this.session = null;
        if (typeof old.release === 'function') {
          await old.release().catch(() => {});
        }
      }

      if (this.sessionFactory) {
        try {
          const customSession = await this.sessionFactory({
            modelId: SILERO_VAD_MODEL_ID,
            relPath: SILERO_VAD_MODEL_REL_PATH,
            ort,
            ortDir: this._ortDir,
            backendUrl,
            modelBuffer: modelBuffer || null,
            signal,
          });
          if (customSession && typeof customSession.run === 'function') {
            this.session = customSession;
            this.engine = 'silero-v5';
            this._ready = true;
            return { ok: true, engine: this.engine, ready: true, ortDir: this._ortDir };
          }
        } catch (err) {
          this.session = null;
          this.engine = 'wasm-rms-fallback';
          this._ready = true;
          return {
            ok: true,
            engine: this.engine,
            ready: true,
            ortDir: this._ortDir,
            fallbackReason: err?.message || 'session-factory-failed',
          };
        }
      }

      let resolvedBuffer = modelBuffer || null;
      if (!resolvedBuffer) {
        resolvedBuffer = await readCachedModelBuffer(SILERO_VAD_MODEL_REL_PATH, cacheOptions).catch(() => null);
      }

      if (!resolvedBuffer && backendUrl) {
        try {
          await ensureModelCached(backendUrl, SILERO_VAD_MODEL_ID, 'fp32', {
            ...(cacheOptions || {}),
            signal,
            onProgress,
          });
          resolvedBuffer = await readCachedModelBuffer(SILERO_VAD_MODEL_REL_PATH, cacheOptions).catch(() => null);
        } catch (err) {
          if (signal?.aborted || err?.name === 'AbortError') {
            // Fall through cleanly unless caller requires abort propagation; keep engine safe
          }
        }
      }

      if (!resolvedBuffer) {
        this.session = null;
        this.engine = 'wasm-rms-fallback';
        this._ready = true;
        return {
          ok: true,
          engine: this.engine,
          ready: true,
          ortDir: this._ortDir,
          fallbackReason: 'model-buffer-unavailable',
        };
      }

      try {
        const bytes =
          resolvedBuffer instanceof Uint8Array ? resolvedBuffer : new Uint8Array(resolvedBuffer);
        this.session = await ort.InferenceSession.create(bytes, {
          executionProviders: ['wasm'],
          graphOptimizationLevel: 'all',
        });
        this.engine = 'silero-v5';
        this._ready = true;
        return { ok: true, engine: this.engine, ready: true, ortDir: this._ortDir };
      } catch (err) {
        this.session = null;
        this.engine = 'wasm-rms-fallback';
        this._ready = true;
        return {
          ok: true,
          engine: this.engine,
          ready: true,
          ortDir: this._ortDir,
          fallbackReason: err?.message || 'ort-session-create-failed',
        };
      }
    };

    const promise = runInit().finally(() => {
      if (this._initPromise === promise) {
        this._initPromise = null;
      }
    });
    this._initPromise = promise;
    return promise;
  }

  _appendToFifo(samples) {
    const needed = this._fifoLen + samples.length;
    if (needed > this._fifo.length) {
      let nextCap = this._fifo.length;
      while (nextCap < needed) nextCap *= 2;
      const grown = new Float32Array(nextCap);
      if (this._fifoLen > 0) {
        grown.set(this._fifo.subarray(0, this._fifoLen), 0);
      }
      this._fifo = grown;
    }
    this._fifo.set(samples, this._fifoLen);
    this._fifoLen += samples.length;
  }

  _pushPreRollFrame(frame) {
    const cap = this.preRollCapacity;
    if (!frame || frame.length === 0 || cap <= 0) return;
    const ring = this._preRollRing;
    if (frame.length >= cap) {
      ring.set(frame.subarray(frame.length - cap), 0);
      this._preRollWritePos = 0;
      this._preRollCount = cap;
      return;
    }
    const firstPart = Math.min(frame.length, cap - this._preRollWritePos);
    ring.set(frame.subarray(0, firstPart), this._preRollWritePos);
    const remaining = frame.length - firstPart;
    if (remaining > 0) {
      ring.set(frame.subarray(firstPart), 0);
    }
    this._preRollWritePos = (this._preRollWritePos + frame.length) % cap;
    this._preRollCount = Math.min(cap, this._preRollCount + frame.length);
  }

  getPreRollSamples() {
    const count = this._preRollCount;
    const cap = this.preRollCapacity;
    if (count <= 0 || cap <= 0) return new Float32Array(0);
    const ring = this._preRollRing;
    const out = new Float32Array(count);
    const start = (this._preRollWritePos - count + cap) % cap;
    const firstPart = Math.min(count, cap - start);
    out.set(ring.subarray(start, start + firstPart), 0);
    const remaining = count - firstPart;
    if (remaining > 0) {
      out.set(ring.subarray(0, remaining), firstPart);
    }
    return out;
  }

  consumePreRoll() {
    const samples = this.getPreRollSamples();
    this._preRollWritePos = 0;
    this._preRollCount = 0;
    return samples;
  }

  _pushOverlapTailFrame(frame) {
    const cap = this._overlapRingCapacity;
    if (!frame || frame.length === 0 || cap <= 0) return;
    const ring = this._overlapRing;
    if (frame.length >= cap) {
      ring.set(frame.subarray(frame.length - cap), 0);
      this._overlapWritePos = 0;
      this._overlapCount = cap;
      return;
    }
    const firstPart = Math.min(frame.length, cap - this._overlapWritePos);
    ring.set(frame.subarray(0, firstPart), this._overlapWritePos);
    const remaining = frame.length - firstPart;
    if (remaining > 0) {
      ring.set(frame.subarray(firstPart), 0);
    }
    this._overlapWritePos = (this._overlapWritePos + frame.length) % cap;
    this._overlapCount = Math.min(cap, this._overlapCount + frame.length);
  }

  /**
   * Returns the most recent `ms` milliseconds of processed 16 kHz audio from the rolling
   * boundary ring so consecutive pause-split utterances can maintain seamless acoustic overlap.
   */
  getOverlapTailSamples(ms = this.overlapMs) {
    const targetMs = Number.isFinite(Number(ms)) && Number(ms) > 0 ? Number(ms) : this.overlapMs;
    const requested = Math.round((targetMs / 1000) * this.sampleRate);
    const cap = this._overlapRingCapacity;
    const count = Math.min(requested, this._overlapCount, cap);
    if (count <= 0) return new Float32Array(0);

    const ring = this._overlapRing;
    const out = new Float32Array(count);
    const start = (this._overlapWritePos - count + cap) % cap;
    const firstPart = Math.min(count, cap - start);
    out.set(ring.subarray(start, start + firstPart), 0);
    const remaining = count - firstPart;
    if (remaining > 0) {
      out.set(ring.subarray(0, remaining), firstPart);
    }
    return out;
  }

  async _inferSileroFrame(frame) {
    this._inputWindow.set(this._context, 0);
    this._inputWindow.set(frame, this.contextSize);
    this._context.set(frame.subarray(this.frameSize - this.contextSize));

    const inputTensor = new ort.Tensor(
      'float32',
      new Float32Array(this._inputWindow),
      [1, SILERO_WINDOW_SAMPLES]
    );
    const srTensor = new ort.Tensor('int64', this._srData, [1]);
    const stateTensor = new ort.Tensor('float32', new Float32Array(this._state), [2, 1, 128]);

    const outputs = await this.session.run({
      input: inputTensor,
      sr: srTensor,
      state: stateTensor,
    });

    const rawProb = Number(outputs?.output?.data?.[0] ?? 0);
    const prob = Number.isFinite(rawProb) ? Math.max(0, Math.min(1, rawProb)) : 0;
    if (outputs?.stateN?.data && outputs.stateN.data.length === SILERO_STATE_SIZE) {
      this._state.set(outputs.stateN.data);
    }
    return prob;
  }

  async _inferFallbackFrame(frame) {
    const res = await analyzeFrameWithWasmVad(frame, this.rmsFallbackThreshold);
    const rms = Number(res?.rms || 0);
    const isAbove = Boolean(res?.isSpeech);
    const prob = isAbove
      ? Math.max(this.startThreshold, Math.min(1, 0.5 + (rms / (this.rmsFallbackThreshold * 4)) * 0.5))
      : Math.min(Math.max(0, this.endThreshold * 0.8), (rms / this.rmsFallbackThreshold) * this.endThreshold * 0.8);
    return { prob, rms, rawSpeech: isAbove };
  }

  _updateSpeechState(prob, rawSpeechOverride = null) {
    const rawSpeech =
      rawSpeechOverride !== null
        ? rawSpeechOverride
        : prob >= this.startThreshold
          ? true
          : prob < this.endThreshold
            ? false
            : this._hysteresisSpeech;

    this._hysteresisSpeech = rawSpeech;

    let frameIsSpeech;
    if (rawSpeech) {
      this._hangoverSamplesRemaining = this.hangoverSamples;
      frameIsSpeech = true;
    } else if (this._hangoverSamplesRemaining > 0) {
      this._hangoverSamplesRemaining = Math.max(0, this._hangoverSamplesRemaining - this.frameSize);
      frameIsSpeech = true;
    } else {
      frameIsSpeech = false;
    }

    const prevSpeech = this._isSpeech;
    this._isSpeech = frameIsSpeech;
    return { prevSpeech, frameIsSpeech };
  }

  async _processSamplesInternal(float32_16k) {
    const samples =
      float32_16k instanceof Float32Array
        ? float32_16k
        : float32_16k && float32_16k.length
          ? new Float32Array(float32_16k)
          : new Float32Array(0);

    if (samples.length === 0) {
      return {
        isSpeech: this._isSpeech,
        prob: this._lastProb,
        maxProb: 0,
        rms: 0,
        engine: this.session ? 'silero-v5' : 'wasm-rms-fallback',
        framesProcessed: 0,
        preRollSamples: this._preRollCount,
      };
    }

    const chunkRms = computeDcCorrectedRms(samples);
    this._appendToFifo(samples);

    let framesProcessed = 0;
    let maxProb = 0;
    let lastProb = this._lastProb;
    let readOffset = 0;
    let activeEngine = this.session ? 'silero-v5' : 'wasm-rms-fallback';

    while (this._fifoLen - readOffset >= this.frameSize) {
      const frame = new Float32Array(this._fifo.subarray(readOffset, readOffset + this.frameSize));
      readOffset += this.frameSize;
      framesProcessed += 1;

      let prob = 0;
      let rawOverride = null;

      if (this.session) {
        try {
          prob = await this._inferSileroFrame(frame);
          activeEngine = 'silero-v5';
        } catch {
          activeEngine = 'wasm-rms-fallback';
          const fb = await this._inferFallbackFrame(frame);
          prob = fb.prob;
          rawOverride = fb.rawSpeech;
        }
      } else {
        activeEngine = 'wasm-rms-fallback';
        const fb = await this._inferFallbackFrame(frame);
        prob = fb.prob;
        rawOverride = fb.rawSpeech;
      }

      lastProb = prob;
      if (prob > maxProb) maxProb = prob;

      const { prevSpeech, frameIsSpeech } = this._updateSpeechState(prob, rawOverride);
      this._pushOverlapTailFrame(frame);

      if (!prevSpeech && !frameIsSpeech) {
        // Pure silence before speech onset -> keep rolling pre-roll
        this._pushPreRollFrame(frame);
      } else if (prevSpeech && !frameIsSpeech) {
        // Speech + hangover just ended -> start fresh pre-roll for the next utterance
        this._preRollWritePos = 0;
        this._preRollCount = 0;
        this._pushPreRollFrame(frame);
      }
      // When speech starts (!prevSpeech && frameIsSpeech) or continues (prevSpeech && frameIsSpeech),
      // preserve the pre-speech ring so micEngine.consumePreRoll() / getPreRollSamples() recovers it cleanly.
    }

    const remaining = this._fifoLen - readOffset;
    if (remaining > 0 && readOffset > 0) {
      this._fifo.copyWithin(0, readOffset, this._fifoLen);
    }
    this._fifoLen = remaining;
    this._lastProb = lastProb;
    this.engine = activeEngine;

    return {
      isSpeech: this._isSpeech,
      prob: lastProb,
      maxProb: framesProcessed > 0 ? maxProb : 0,
      rms: chunkRms,
      engine: activeEngine,
      framesProcessed,
      preRollSamples: this._preRollCount,
    };
  }

  processSamples(float32_16k) {
    const task = this._processQueue.then(
      () => this._processSamplesInternal(float32_16k),
      () => this._processSamplesInternal(float32_16k)
    );
    this._processQueue = task.catch(() => {});
    return task;
  }

  reset() {
    this._state.fill(0);
    this._context.fill(0);
    this._inputWindow.fill(0);
    this._fifo.fill(0);
    this._fifoLen = 0;
    this._preRollRing.fill(0);
    this._preRollWritePos = 0;
    this._preRollCount = 0;
    this._overlapRing.fill(0);
    this._overlapWritePos = 0;
    this._overlapCount = 0;
    this._hysteresisSpeech = false;
    this._isSpeech = false;
    this._hangoverSamplesRemaining = 0;
    this._lastProb = 0;
  }

  async dispose() {
    await this._processQueue.catch(() => {});
    const sess = this.session;
    this.session = null;
    this._ready = false;
    this.engine = 'wasm-rms-fallback';
    this.reset();
    if (sess && typeof sess.release === 'function') {
      await sess.release().catch(() => {});
    }
  }
}

export default SileroVadProcessor;
