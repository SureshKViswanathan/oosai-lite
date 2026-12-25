/**
 * NVIDIA Parakeet-TDT-0.6B-v2 In-Browser ONNX Runtime Web Engine
 * (`istupakov/parakeet-tdt-0.6b-v2-onnx`, CC-BY-4.0)
 *
 * Pipeline (100% offline in-browser; ZERO audio leaves the client; ZERO external CDN):
 *   1. `nemo128.onnx` (WASM) -> 128-bin NeMo log-mel spectrogram
 *   2. `encoder-model.int8.onnx` (WebGPU or WASM INT8) -> FastConformer acoustic embeddings
 *   3. `decoder_joint-model.int8.onnx` (WASM INT8) -> Stateful LSTM TDT greedy duration-skip loop
 *
 * Features:
 *   - Native punctuation & capitalization (zero post-hoc sentence recasing required)
 *   - True word-level timestamps (`startMs`, `endMs`) & softmax confidence scores
 *   - `lowConfidenceWords` extraction for Amber Confidence 1-click UI chips
 *   - 1-second synthetic warm-up speed guard with clean fallback signal to Whisper Small
 *   - Injectable `sessionFactory` & `modelLoader` for deterministic offline unit tests
 */

import * as ortNs from 'onnxruntime-web/webgpu';
import {
  PARAKEET_MODEL_ID,
  assertCpuSafeDtype,
} from '../../../shared/modelCatalog.js';
import { ensureModelCached, readCachedModelBuffer } from '../common/modelCacheManager.js';

const ort = ortNs?.InferenceSession ? ortNs : ortNs?.default || ortNs;

export { PARAKEET_MODEL_ID };
export const PARAKEET_DEFAULT_DURATIONS = Object.freeze([0, 1, 2, 3, 4]);
export const PARAKEET_WEBGPU_SPEED_GUARD_MAX_MS = 2500;
export const DEFAULT_LOW_CONFIDENCE_THRESHOLD = 0.72;
export const DEFAULT_MAX_SYMBOLS_PER_STEP = 10;
export const DEFAULT_FRAME_STRIDE_MS = 80; // 10 ms mel frame * 8x FastConformer subsampling

const PARAKEET_PREPROCESSOR_FILE = 'nemo128.onnx';
const PARAKEET_ENCODER_FILE = 'encoder-model.int8.onnx';
const PARAKEET_DECODER_JOINT_FILE = 'decoder_joint-model.int8.onnx';
const PARAKEET_VOCAB_FILE = 'vocab.txt';
const PARAKEET_CONFIG_FILE = 'config.json';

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

function configureOrtLocalWasm(customOrtDir = '', numThreads = 1) {
  const ortDir = resolveOrtDir(customOrtDir);
  if (ort?.env?.wasm) {
    if (!ort.env.wasm.wasmBinary) {
      ort.env.wasm.wasmPaths = {
        mjs: `${ortDir}ort-wasm-simd-threaded.jsep.mjs`,
        wasm: `${ortDir}ort-wasm-simd-threaded.jsep.wasm`,
      };
    }
    ort.env.wasm.numThreads = Math.max(1, Math.min(4, Number(numThreads) || 1));
    ort.env.wasm.proxy = false;
  }
  return ortDir;
}

function disposeTensorSafe(tensor) {
  try {
    if (tensor && typeof tensor.dispose === 'function') {
      tensor.dispose();
    }
  } catch {}
}

/**
 * Parses Parakeet SentencePiece `vocab.txt` (`<token> <id>` per line, or 1 token per line).
 * Identifies `<blk>` blank token ID (defaults to last entry if not explicitly tagged).
 */
export function parseParakeetVocab(vocabText) {
  const lines = String(vocabText || '')
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.length > 0);

  const idToToken = [];
  let blankId = -1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lastSpace = line.lastIndexOf(' ');
    let token = line;
    let id = i;
    if (lastSpace > 0) {
      const maybeId = Number(line.slice(lastSpace + 1).trim());
      if (Number.isInteger(maybeId) && maybeId >= 0) {
        token = line.slice(0, lastSpace);
        id = maybeId;
      }
    }
    idToToken[id] = token;
    if (token === '<blk>' || token === '<blank>' || token === '▁<blk>') {
      blankId = id;
    }
  }

  const vocabSize = idToToken.length;
  if (blankId < 0) {
    blankId = Math.max(0, vocabSize - 1);
  }
  return { idToToken, blankId, vocabSize };
}

function argmaxWithSoftmaxConfidence(logits, offset, length) {
  let maxIdx = 0;
  let maxVal = -Infinity;
  for (let i = 0; i < length; i++) {
    const v = Number(logits[offset + i]);
    if (v > maxVal) {
      maxVal = v;
      maxIdx = i;
    }
  }
  if (!Number.isFinite(maxVal)) {
    return { index: 0, confidence: 0 };
  }
  let expSum = 0;
  for (let i = 0; i < length; i++) {
    const v = Number(logits[offset + i]);
    if (Number.isFinite(v)) {
      expSum += Math.exp(v - maxVal);
    }
  }
  const confidence = expSum > 0 ? 1 / expSum : 0;
  return { index: maxIdx, confidence: Number.isFinite(confidence) ? confidence : 0 };
}

function argmaxRange(logits, offset, length) {
  let maxIdx = 0;
  let maxVal = -Infinity;
  for (let i = 0; i < length; i++) {
    const v = Number(logits[offset + i]);
    if (v > maxVal) {
      maxVal = v;
      maxIdx = i;
    }
  }
  return maxIdx;
}

/**
 * Reconstructs clean words, timestamps, confidences, and low-confidence word flags
 * from SentencePiece token emissions produced by Parakeet-TDT decoding.
 */
export function reconstructParakeetWords(
  tokenEmissions = [],
  {
    frameMs = DEFAULT_FRAME_STRIDE_MS,
    lowConfidenceThreshold = DEFAULT_LOW_CONFIDENCE_THRESHOLD,
    timeOffsetMs = 0,
  } = {}
) {
  const words = [];
  let current = null;

  const flushCurrent = () => {
    if (!current) return;
    const cleanWord = current.pieces.join('').trim();
    if (!cleanWord) {
      current = null;
      return;
    }
    const logSum = current.confidences.reduce(
      (acc, c) => acc + Math.log(Math.max(1e-6, Math.min(1, c))),
      0
    );
    const geoMean = Math.exp(logSum / Math.max(1, current.confidences.length));
    const confidence = +Math.max(0, Math.min(1, geoMean)).toFixed(3);
    const startMs = Math.max(0, Math.round(timeOffsetMs + current.frameStart * frameMs));
    const endMs = Math.max(
      startMs + Math.round(frameMs),
      Math.round(timeOffsetMs + current.frameEnd * frameMs)
    );
    words.push({
      word: cleanWord,
      startMs,
      endMs,
      confidence,
    });
    current = null;
  };

  for (const em of tokenEmissions) {
    const rawPiece = String(em?.piece ?? '');
    if (!rawPiece || rawPiece === '<blk>' || rawPiece === '<blank>' || rawPiece === '<unk>') {
      continue;
    }
    const startsNewWord = rawPiece.startsWith('\u2581') || rawPiece.startsWith(' ');
    const stripped = rawPiece.replace(/^[\u2581 ]+/, '');

    if (startsNewWord) {
      flushCurrent();
      if (!stripped) continue;
      current = {
        pieces: [stripped],
        frameStart: Number(em.frameStart || 0),
        frameEnd: Number(em.frameEnd ?? Number(em.frameStart || 0) + 1),
        confidences: [Number(em.confidence ?? 1)],
      };
    } else if (!current) {
      if (!stripped) continue;
      current = {
        pieces: [stripped],
        frameStart: Number(em.frameStart || 0),
        frameEnd: Number(em.frameEnd ?? Number(em.frameStart || 0) + 1),
        confidences: [Number(em.confidence ?? 1)],
      };
    } else {
      current.pieces.push(stripped);
      current.frameEnd = Math.max(
        current.frameEnd,
        Number(em.frameEnd ?? Number(em.frameStart || 0) + 1)
      );
      current.confidences.push(Number(em.confidence ?? 1));
    }
  }
  flushCurrent();

  const text = words
    .map((w) => w.word)
    .join(' ')
    .replace(/\s+([.,!?;:])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();

  const threshold = Number.isFinite(Number(lowConfidenceThreshold))
    ? Number(lowConfidenceThreshold)
    : DEFAULT_LOW_CONFIDENCE_THRESHOLD;
  const lowConfidenceWords = [];
  for (let i = 0; i < words.length; i++) {
    if (words[i].confidence < threshold) {
      lowConfidenceWords.push({
        word: words[i].word,
        confidence: words[i].confidence,
        index: i,
      });
    }
  }

  return { text, words, lowConfidenceWords };
}

function buildSyntheticWarmupClip(sampleRate = 16000) {
  const clip = new Float32Array(sampleRate); // 1.0 s @ 16 kHz
  for (let i = 0; i < sampleRate; i++) {
    const t = i / sampleRate;
    const env = Math.min(1, t / 0.05, (1 - t) / 0.05);
    clip[i] = env * (0.04 * Math.sin(2 * Math.PI * 220 * t) + 0.02 * Math.sin(2 * Math.PI * 660 * t));
  }
  return clip;
}

export class ParakeetTdtEngine {
  constructor({
    sessionFactory = null,
    modelLoader = null,
    nowFn = null,
    lowConfidenceThreshold = DEFAULT_LOW_CONFIDENCE_THRESHOLD,
    webgpuSpeedGuardMaxMs = PARAKEET_WEBGPU_SPEED_GUARD_MAX_MS,
    maxSymbolsPerStep = DEFAULT_MAX_SYMBOLS_PER_STEP,
  } = {}) {
    this.sessionFactory = typeof sessionFactory === 'function' ? sessionFactory : null;
    this.modelLoader = typeof modelLoader === 'function' ? modelLoader : null;
    this.nowFn = typeof nowFn === 'function' ? nowFn : () => performance.now();
    this.lowConfidenceThreshold = lowConfidenceThreshold;
    this.webgpuSpeedGuardMaxMs = webgpuSpeedGuardMaxMs;
    this.maxSymbolsPerStep = maxSymbolsPerStep;

    this.preprocessorSession = null;
    this.encoderSession = null;
    this.decoderJointSession = null;
    this.idToToken = [];
    this.blankId = 0;
    this.vocabSize = 0;
    this.durations = [...PARAKEET_DEFAULT_DURATIONS];
    this.lstmLayers = 2;
    this.lstmHiddenSize = 640;
    this.frameStrideMs = DEFAULT_FRAME_STRIDE_MS;

    this.device = 'wasm';
    this.variantKey = 'cpu-int8';
    this.ready = false;
    this.warmupMs = null;
    this._ortDir = resolveOrtDir();
    this._queue = Promise.resolve();
  }

  getRuntimeInfo() {
    return {
      ready: this.ready,
      modelId: PARAKEET_MODEL_ID,
      variantKey: this.variantKey,
      device: this.device,
      runtimeBackend: this.device,
      engine: 'parakeet-tdt',
      vocabSize: this.vocabSize,
      durations: [...this.durations],
      ...(this.warmupMs !== null ? { warmupMs: this.warmupMs } : {}),
      ortDir: this._ortDir,
    };
  }

  async _loadFileBytes(relFile, backendUrl, cacheOptions) {
    if (this.modelLoader) {
      return this.modelLoader(relFile, { modelId: PARAKEET_MODEL_ID, backendUrl });
    }
    const fullRel = `${PARAKEET_MODEL_ID}/${relFile}`;
    const buf = await readCachedModelBuffer(fullRel, cacheOptions);
    if (!buf) {
      const err = new Error(`Parakeet weight missing from local cache: ${fullRel}`);
      err.code = 'MODEL_NOT_FOUND';
      throw err;
    }
    return buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  }

  async _createSession(role, bytes, executionProviders, opts = {}) {
    if (this.sessionFactory) {
      return this.sessionFactory({
        role,
        bytes,
        executionProviders,
        ort,
        ortDir: this._ortDir,
        modelId: PARAKEET_MODEL_ID,
        ...opts,
      });
    }
    return ort.InferenceSession.create(bytes, {
      executionProviders,
      graphOptimizationLevel: 'all',
    });
  }

  async init(backendUrl = '', opts = {}) {
    const requestedDevice = String(opts.device || (opts.variantKey === 'cpu-int8' ? 'wasm' : 'webgpu'))
      .trim()
      .toLowerCase();
    const encoderDevice = requestedDevice === 'webgpu' ? 'webgpu' : 'wasm';
    const variantKey = encoderDevice === 'webgpu' ? 'webgpu-int8' : 'cpu-int8';
    assertCpuSafeDtype(encoderDevice, 'q8');

    this._ortDir = configureOrtLocalWasm(opts.ortDir, opts.numThreads || 1);

    const cacheOptions = {
      ...(opts.budgetMB !== undefined ? { budgetMB: opts.budgetMB } : {}),
      ...(Array.isArray(opts.pinnedModelIds) ? { pinnedModelIds: opts.pinnedModelIds } : {}),
      ...(opts.cacheOptions || {}),
    };

    if (!this.modelLoader && !this.sessionFactory && backendUrl && opts.skipCache !== true) {
      await ensureModelCached(backendUrl, PARAKEET_MODEL_ID, variantKey, {
        ...cacheOptions,
        signal: opts.signal,
        onProgress: opts.onProgress,
      });
    }

    await this.dispose();

    const decoder = new TextDecoder('utf-8');
    let configObj = {};
    try {
      const cfgBytes = await this._loadFileBytes(PARAKEET_CONFIG_FILE, backendUrl, cacheOptions);
      if (cfgBytes) {
        configObj = JSON.parse(
          typeof cfgBytes === 'string' ? cfgBytes : decoder.decode(cfgBytes)
        );
      }
    } catch {
      configObj = {};
    }

    const vocabBytes = await this._loadFileBytes(PARAKEET_VOCAB_FILE, backendUrl, cacheOptions);
    const vocabStr =
      typeof vocabBytes === 'string' ? vocabBytes : decoder.decode(vocabBytes || new Uint8Array(0));
    const parsedVocab = parseParakeetVocab(vocabStr);
    this.idToToken = parsedVocab.idToToken;
    this.vocabSize = parsedVocab.vocabSize;
    this.blankId = Number.isInteger(configObj.blank_id) ? configObj.blank_id : parsedVocab.blankId;
    this.durations =
      Array.isArray(configObj.durations) && configObj.durations.length > 0
        ? configObj.durations.map(Number)
        : [...PARAKEET_DEFAULT_DURATIONS];
    this.lstmLayers = Number(configObj.pred_rnn_layers ?? configObj.lstm_layers ?? 2) || 2;
    this.lstmHiddenSize = Number(configObj.pred_hidden ?? configObj.lstm_hidden_size ?? 640) || 640;
    this.frameStrideMs =
      Number(configObj.frame_stride_ms) > 0
        ? Number(configObj.frame_stride_ms)
        : (Number(configObj.subsampling_factor) || 8) * (Number(configObj.frame_shift_ms) || 10);

    const [preBytes, encBytes, decBytes] = await Promise.all([
      this.sessionFactory && !this.modelLoader
        ? Promise.resolve(null)
        : this._loadFileBytes(PARAKEET_PREPROCESSOR_FILE, backendUrl, cacheOptions),
      this.sessionFactory && !this.modelLoader
        ? Promise.resolve(null)
        : this._loadFileBytes(PARAKEET_ENCODER_FILE, backendUrl, cacheOptions),
      this.sessionFactory && !this.modelLoader
        ? Promise.resolve(null)
        : this._loadFileBytes(PARAKEET_DECODER_JOINT_FILE, backendUrl, cacheOptions),
    ]);

    try {
      // Preprocessor and TDT LSTM decoder_joint always stay on WASM to eliminate GPU readback overhead;
      // FastConformer encoder runs on WebGPU when requested (or WASM INT8 on CPU).
      // If real WebGPU EP outputs all-zero/NaN on INT8 FastConformer (known Metal/WebGPU MatMulInteger bug),
      // automatically step down encoder to 4-thread WASM INT8 (~0.07 RTF) cleanly during warmup.
      this.preprocessorSession = await this._createSession('preprocessor', preBytes, ['wasm'], opts);
      this.encoderSession = await this._createSession(
        'encoder',
        encBytes,
        encoderDevice === 'webgpu' ? ['webgpu'] : ['wasm'],
        opts
      );
      this.decoderJointSession = await this._createSession('decoder_joint', decBytes, ['wasm'], opts);

      this.device = encoderDevice;
      this.variantKey = variantKey;

      // 1-second synthetic warm-up speed & numeric sanity guard
      const speedGuardMaxMs =
        Number.isFinite(Number(opts.webgpuSpeedGuardMaxMs)) && Number(opts.webgpuSpeedGuardMaxMs) > 0
          ? Number(opts.webgpuSpeedGuardMaxMs)
          : this.webgpuSpeedGuardMaxMs;

      if (opts.skipWarmup !== true) {
        const probeAudio = buildSyntheticWarmupClip(16000);
        const t0 = this.nowFn();
        const probeRes = await this._runInference(probeAudio, {
          lowConfidenceThreshold: this.lowConfidenceThreshold,
          checkEncoderHealth: encoderDevice === 'webgpu',
        });
        let warmupMs = Math.max(0, Math.round(this.nowFn() - t0));

        if (encoderDevice === 'webgpu' && probeRes?.encoderNumericDegenerate) {
          // Real WebGPU EP produced NaN/all-zero encoder outputs on INT8 FastConformer -> use fast WASM INT8 encoder
          try {
            await this.encoderSession?.release?.();
          } catch {}
          this.encoderSession = await this._createSession('encoder', encBytes, ['wasm'], opts);
          this.device = 'wasm';
          this.variantKey = 'cpu-int8';
          const tw0 = this.nowFn();
          await this._runInference(probeAudio, { lowConfidenceThreshold: this.lowConfidenceThreshold });
          warmupMs = Math.max(0, Math.round(this.nowFn() - tw0));
        }

        this.warmupMs = warmupMs;

        if (this.device === 'webgpu' && warmupMs > speedGuardMaxMs) {
          const err = new Error(
            `Parakeet-TDT WebGPU warm-up too slow (${warmupMs}ms > ${speedGuardMaxMs}ms for 1s clip); falling back to Whisper Small`
          );
          err.code = 'WEBGPU_TOO_SLOW';
          err.elapsedMs = warmupMs;
          err.thresholdMs = speedGuardMaxMs;
          err.fallbackModelId = 'onnx-community/whisper-small';
          await this.dispose();
          throw err;
        }
      }

      this.ready = true;
      return {
        ok: true,
        ...this.getRuntimeInfo(),
      };
    } catch (err) {
      await this.dispose();
      if (!err.fallbackModelId) {
        err.fallbackModelId = 'onnx-community/whisper-small';
      }
      throw err;
    }
  }

  async _runInference(audio16k, opts = {}) {
    const t0 = this.nowFn();
    const samples =
      audio16k instanceof Float32Array ? audio16k : new Float32Array(audio16k || 0);
    if (samples.length < 320) {
      return {
        text: '',
        words: [],
        lowConfidenceWords: [],
        elapsedMs: 0,
        latencyMs: 0,
        durationSec: +(samples.length / 16000).toFixed(2),
        device: this.device,
        engine: 'parakeet-tdt',
        modelId: PARAKEET_MODEL_ID,
      };
    }

    // 1. NeMo 128-mel preprocessor
    const waveTensor = new ort.Tensor('float32', samples, [1, samples.length]);
    const waveLenTensor = new ort.Tensor(
      'int64',
      BigInt64Array.from([BigInt(samples.length)]),
      [1]
    );
    let preOut = null;
    let encOut = null;

    try {
      preOut = await this.preprocessorSession.run({
        waveforms: waveTensor,
        waveforms_lens: waveLenTensor,
      });
      const features = preOut.features || Object.values(preOut)[0];
      const featuresLens = preOut.features_lens || Object.values(preOut)[1];

      // 2. FastConformer encoder
      encOut = await this.encoderSession.run({
        audio_signal: features,
        length: featuresLens,
      });
      const encOutputs = encOut.outputs || Object.values(encOut)[0];
      const encLensTensor = encOut.encoded_lengths || Object.values(encOut)[1];

      const encDims = encOutputs.dims || [];
      const encData = encOutputs.data;
      const rawEncLen = encLensTensor?.data?.[0];
      let encodedLen = Number(rawEncLen ?? 0);

      // Handle both [1, D, T_padded] (NeMo default) and [1, T_padded, D] layouts cleanly.
      // CRITICAL: channel-major indexing MUST use padded tensor stride `encDims[2]`, NOT `encodedLen`,
      // because FastConformer pads time frames when T_padded > encodedLen!
      let hiddenDim;
      let timeStride = encodedLen;
      let isTimeMajor = false;
      if (encDims.length === 3) {
        const meta = this.decoderJointSession?.inputMetadata;
        let expectedHiddenDim = null;
        if (Array.isArray(meta)) {
          const encMeta = meta.find((m) => m?.name === 'encoder_outputs') || meta[0];
          const shape = encMeta?.shape || encMeta?.dimensions;
          if (Array.isArray(shape) && Number.isInteger(shape[1]) && shape[1] > 0) {
            expectedHiddenDim = shape[1];
          }
        } else if (meta && typeof meta === 'object') {
          const encMeta = meta.encoder_outputs || Object.values(meta)[0];
          const shape = encMeta?.shape || encMeta?.dimensions;
          if (Array.isArray(shape) && Number.isInteger(shape[1]) && shape[1] > 0) {
            expectedHiddenDim = shape[1];
          }
        }

        if (expectedHiddenDim !== null) {
          if (encDims[2] === expectedHiddenDim && encDims[1] !== expectedHiddenDim) {
            isTimeMajor = true;
          } else if (encDims[1] === expectedHiddenDim) {
            isTimeMajor = false;
          } else if (encodedLen > 0 && encDims[2] < encodedLen && encDims[1] >= encodedLen) {
            isTimeMajor = true;
          }
        } else if (encodedLen > 0 && encDims[1] >= encodedLen && encDims[2] < encodedLen) {
          isTimeMajor = true;
        } else if (encDims[2] === 1024 && encDims[1] !== 1024) {
          isTimeMajor = true;
        }

        if (isTimeMajor) {
          hiddenDim = encDims[2];
          timeStride = encDims[1];
          if (encodedLen <= 0 || encodedLen > timeStride) encodedLen = timeStride;
        } else {
          hiddenDim = encDims[1];
          timeStride = Number(encDims[2]) || encodedLen;
          if (encodedLen <= 0 || encodedLen > timeStride) encodedLen = timeStride;
        }
      } else {
        hiddenDim = encDims[encDims.length - 1] || 1024;
        if (encodedLen <= 0) encodedLen = Math.floor(encData.length / Math.max(1, hiddenDim));
        timeStride = encodedLen;
      }

      // Optional numeric health check for real WebGPU INT8 encoder warmup (catches NaN / all-zero Metal bug)
      let encoderNumericDegenerate = false;
      if (opts.checkEncoderHealth && encData && encData.length > 0) {
        let hasFiniteNonZero = false;
        let hasNaN = false;
        const sampleCap = Math.min(encData.length, 32768);
        for (let i = 0; i < sampleCap; i++) {
          const v = encData[i];
          if (Number.isNaN(v) || !Number.isFinite(v)) {
            hasNaN = true;
            break;
          }
          if (v > 1e-6 || v < -1e-6) hasFiniteNonZero = true;
        }
        if (hasNaN || !hasFiniteNonZero) {
          encoderNumericDegenerate = true;
        }
      }

      // 3. Stateful TDT LSTM greedy duration-skip decoding in WASM
      const stateLen = this.lstmLayers * 1 * this.lstmHiddenSize;
      let state1 = new Float32Array(stateLen);
      let state2 = new Float32Array(stateLen);
      let lastToken = this.blankId;

      const frameSlice = new Float32Array(hiddenDim);
      const targetBuf = new Int32Array(1);
      const targetLenTensor = new ort.Tensor('int32', Int32Array.from([1]), [1]);
      const durations = this.durations;
      const numDurations = durations.length;
      const vocabSize = this.vocabSize;
      const emissions = [];

      let t = 0;
      let emittedThisFrame = 0;

      try {
        while (t < encodedLen) {
          if (isTimeMajor) {
            const base = t * hiddenDim;
            for (let d = 0; d < hiddenDim; d++) {
              frameSlice[d] = encData[base + d];
            }
          } else {
            for (let d = 0; d < hiddenDim; d++) {
              frameSlice[d] = encData[d * timeStride + t];
            }
          }

          targetBuf[0] = lastToken;
          const encFrameTensor = new ort.Tensor('float32', frameSlice, [1, hiddenDim, 1]);
          const targetTensor = new ort.Tensor('int32', targetBuf, [1, 1]);
          const s1Tensor = new ort.Tensor('float32', state1, [this.lstmLayers, 1, this.lstmHiddenSize]);
          const s2Tensor = new ort.Tensor('float32', state2, [this.lstmLayers, 1, this.lstmHiddenSize]);
          let decOut = null;

          try {
            decOut = await this.decoderJointSession.run({
              encoder_outputs: encFrameTensor,
              targets: targetTensor,
              target_length: targetLenTensor,
              input_states_1: s1Tensor,
              input_states_2: s2Tensor,
            });

            const jointLogits = (decOut.outputs || Object.values(decOut)[0])?.data;
            if (!jointLogits || jointLogits.length < vocabSize) {
              t += 1;
              emittedThisFrame = 0;
              continue;
            }

            const { index: tokenId, confidence } = argmaxWithSoftmaxConfidence(jointLogits, 0, vocabSize);
            const durLen = Math.min(numDurations, Math.max(0, jointLogits.length - vocabSize));
            const durIdx = durLen > 0 ? argmaxRange(jointLogits, vocabSize, durLen) : 0;
            const skip = durLen > 0 ? Math.max(0, Number(durations[durIdx] ?? 1)) : 1;

            if (tokenId !== this.blankId) {
              emissions.push({
                tokenId,
                piece: this.idToToken[tokenId] || '',
                frameStart: t,
                frameEnd: t + Math.max(1, skip),
                confidence,
              });
              lastToken = tokenId;
              const nextS1 = decOut.output_states_1?.data;
              const nextS2 = decOut.output_states_2?.data;
              if (nextS1 && nextS1.length === stateLen) {
                state1 = new Float32Array(nextS1);
              }
              if (nextS2 && nextS2.length === stateLen) {
                state2 = new Float32Array(nextS2);
              }
              emittedThisFrame += 1;

              if (skip > 0) {
                t += skip;
                emittedThisFrame = 0;
              } else if (emittedThisFrame >= this.maxSymbolsPerStep) {
                t += 1;
                emittedThisFrame = 0;
              }
            } else {
              // Blank token never updates LSTM prediction state; advance by max(1, skip)
              t += Math.max(1, skip);
              emittedThisFrame = 0;
            }
          } finally {
            disposeTensorSafe(encFrameTensor);
            disposeTensorSafe(targetTensor);
            disposeTensorSafe(s1Tensor);
            disposeTensorSafe(s2Tensor);
            if (decOut) {
              for (const dt of Object.values(decOut)) disposeTensorSafe(dt);
            }
          }
        }
      } finally {
        disposeTensorSafe(targetLenTensor);
      }

      const audioDurationMs = (samples.length / 16000) * 1000;
      const effectiveFrameMs =
        encodedLen > 0 && audioDurationMs > 0
          ? Math.min(this.frameStrideMs * 1.5, Math.max(this.frameStrideMs * 0.5, audioDurationMs / encodedLen))
          : this.frameStrideMs;

      const { text, words, lowConfidenceWords } = reconstructParakeetWords(emissions, {
        frameMs: opts.frameMs ?? effectiveFrameMs,
        lowConfidenceThreshold: opts.lowConfidenceThreshold ?? this.lowConfidenceThreshold,
        timeOffsetMs: opts.timeOffsetMs ?? 0,
      });

      const elapsedMs = Math.max(0, Math.round(this.nowFn() - t0));
      return {
        text,
        words,
        lowConfidenceWords,
        elapsedMs,
        latencyMs: elapsedMs,
        durationSec: +(samples.length / 16000).toFixed(2),
        device: this.device,
        engine: 'parakeet-tdt',
        modelId: PARAKEET_MODEL_ID,
        ...(encoderNumericDegenerate ? { encoderNumericDegenerate: true } : {}),
      };
    } finally {
      disposeTensorSafe(waveTensor);
      disposeTensorSafe(waveLenTensor);
      if (preOut) {
        for (const t of Object.values(preOut)) disposeTensorSafe(t);
      }
      if (encOut) {
        for (const t of Object.values(encOut)) disposeTensorSafe(t);
      }
    }
  }

  transcribe(audio16k, opts = {}) {
    const run = async () => {
      if (!this.ready || !this.encoderSession || !this.decoderJointSession || !this.preprocessorSession) {
        const err = new Error('ParakeetTdtEngine is not initialized');
        err.code = 'PARAKEET_NOT_READY';
        throw err;
      }
      return this._runInference(audio16k, opts);
    };
    const task = this._queue.then(run, run);
    this._queue = task.catch(() => {});
    return task;
  }

  async dispose() {
    await this._queue.catch(() => {});
    const sessions = [this.preprocessorSession, this.encoderSession, this.decoderJointSession];
    this.preprocessorSession = null;
    this.encoderSession = null;
    this.decoderJointSession = null;
    this.ready = false;
    for (const s of sessions) {
      if (s && typeof s.release === 'function') {
        await s.release().catch(() => {});
      }
    }
    return { disposed: true };
  }
}

let singletonEngine = null;

export async function initParakeet(backendUrl = '', opts = {}) {
  if (!singletonEngine || opts.force) {
    if (singletonEngine) {
      await singletonEngine.dispose().catch(() => {});
    }
    singletonEngine = new ParakeetTdtEngine({
      sessionFactory: opts.sessionFactory,
      modelLoader: opts.modelLoader,
      nowFn: opts.nowFn,
      lowConfidenceThreshold: opts.lowConfidenceThreshold,
      webgpuSpeedGuardMaxMs: opts.webgpuSpeedGuardMaxMs,
      maxSymbolsPerStep: opts.maxSymbolsPerStep,
    });
  }
  return singletonEngine.init(backendUrl, opts);
}

export async function transcribeWithParakeet(audio16k, backendUrl = '', opts = {}) {
  if (!singletonEngine || !singletonEngine.ready) {
    await initParakeet(backendUrl, opts);
  }
  return singletonEngine.transcribe(audio16k, opts);
}

export function getParakeetRuntimeInfo() {
  return singletonEngine
    ? singletonEngine.getRuntimeInfo()
    : {
        ready: false,
        modelId: PARAKEET_MODEL_ID,
        variantKey: 'webgpu-int8',
        device: 'wasm',
        runtimeBackend: 'wasm',
        engine: 'parakeet-tdt',
      };
}

export async function disposeParakeet() {
  if (!singletonEngine) return { disposed: true };
  const eng = singletonEngine;
  singletonEngine = null;
  return eng.dispose();
}

export default ParakeetTdtEngine;
