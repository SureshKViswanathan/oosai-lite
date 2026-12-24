/**
 * Sherpa-ONNX Streaming Zipformer2 In-Browser WASM Engine (via ONNX Runtime Web)
 * - 100% offline in-browser word-by-word streaming ASR (~70 MB int8 ONNX, Apache-2.0)
 * - Reuses the extension's single-JSEP ONNX Runtime Web WASM binary
 *   (${ortDir}ort-wasm-simd-threaded.jsep.{mjs,wasm}) — zero extra Emscripten WASM bloat,
 *   100% Chrome MV3 CSP compliant ('wasm-unsafe-eval', zero eval/new Function)!
 * - Exact online incremental 80-dim Kaldi log-mel filterbank (Povey window, preemphasis 0.97,
 *   DC removal, lowFreq=20, highFreq=-400 / 7600 Hz)
 * - Stateful 98-tensor Zipformer2 streaming encoder + decoder + joiner with explicit tensor
 *   disposal on every chunk so long clinic sessions keep flat WASM memory
 * - Aho-Corasick BPE Hotword ContextGraph + Modified Beam Search (beam=4) dynamically biased
 *   toward active Hospital Specialty Pack terms, Doctor Personal Dictionary, and spoken commands
 *   (with ISMP LASA protection so confusable drug twins are never asymmetrically boosted!)
 * - ~28-35 ms compute per 320 ms chunk on 1-thread CPU WASM -> ~250-350 ms live word-by-word latency!
 * - Audio NEVER leaves the browser!
 */

import * as ortNs from 'onnxruntime-web/wasm';
import {
  DEFAULT_STREAMING_MODEL_ID,
  getFilesForVariant,
  getModelSpec,
  assertCpuSafeDtype,
} from '../../../shared/modelCatalog.js';
import { buildLasaIndex } from '../../../shared/terminologyEngine.js';
import { ensureModelCached, readCachedModelBuffer } from '../common/modelCacheManager.js';

const ort = ortNs?.InferenceSession ? ortNs : ortNs?.default || ortNs;

export const STREAMING_MODEL_ID = DEFAULT_STREAMING_MODEL_ID;
export const STREAMING_VARIANT_KEY = 'cpu-int8';
export const DEFAULT_CHUNK_T = 45; // 450 ms input window (32 decode frames + 13 right/pad context)
export const DEFAULT_DECODE_CHUNK_LEN = 32; // 320 ms advance per streaming step
export const DEFAULT_BEAM_SIZE = 4;
export const DEFAULT_CONTEXT_SCORE = 1.5;

const BUILTIN_COMMAND_HOTWORDS = Object.freeze([
  'FULL STOP',
  'COMMA',
  'QUESTION MARK',
  'NEW LINE',
  'NEW PARAGRAPH',
  'SCRATCH THAT',
  'STOP DICTATION',
  'STOP RECORDING',
]);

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

function configureOrtWasm(customOrtDir = '', numThreads = 1) {
  const ortDir = resolveOrtDir(customOrtDir);
  if (ort?.env?.wasm) {
    // Only override wasmPaths if not already pre-configured with a Node file:// binary
    if (!ort.env.wasm.wasmBinary) {
      ort.env.wasm.wasmPaths = {
        mjs: `${ortDir}ort-wasm-simd-threaded.jsep.mjs`,
        wasm: `${ortDir}ort-wasm-simd-threaded.jsep.wasm`,
      };
    }
    ort.env.wasm.numThreads = Math.max(1, Math.min(2, Number(numThreads) || 1));
    ort.env.wasm.proxy = false;
  }
  return ortDir;
}

/**
 * Minimal protobuf reader for ONNX ModelProto.metadata_props (field 14: repeated StringStringEntryProto).
 * Extracts Zipformer2 streaming metadata (`T`, `decode_chunk_len`, `model_type`) cleanly in < 0.5 ms.
 */
export function parseOnnxMetadataProps(bytes) {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
  const meta = {};
  const decoder = new TextDecoder('utf-8');
  let pos = 0;
  const len = buf.length;

  const readVarint = () => {
    let val = 0;
    let mul = 1;
    while (pos < len) {
      const b = buf[pos++];
      val += (b & 0x7f) * mul;
      if ((b & 0x80) === 0) return val;
      mul *= 128;
      if (mul > 1e15) break;
    }
    return val;
  };

  while (pos < len) {
    const tag = readVarint();
    if (!tag) break;
    const field = Math.floor(tag / 8);
    const wire = tag & 7;
    if (wire === 0) {
      readVarint();
    } else if (wire === 1) {
      pos += 8;
    } else if (wire === 5) {
      pos += 4;
    } else if (wire === 2) {
      const byteLen = readVarint();
      if (byteLen < 0 || pos + byteLen > len) break;
      if (field === 14) {
        const end = pos + byteLen;
        let k = '';
        let v = '';
        while (pos < end) {
          const st = readVarint();
          const sf = Math.floor(st / 8);
          const sw = st & 7;
          if (sw !== 2) {
            pos = end;
            break;
          }
          const sl = readVarint();
          if (sl < 0 || pos + sl > end) {
            pos = end;
            break;
          }
          const str = decoder.decode(buf.subarray(pos, pos + sl));
          pos += sl;
          if (sf === 1) k = str;
          else if (sf === 2) v = str;
        }
        if (k) meta[k] = v;
      } else {
        pos += byteLen;
      }
    } else {
      break;
    }
  }
  return meta;
}

/**
 * Exact Online Incremental 80-dim Kaldi Log-Mel Filterbank (matching kaldi-native-fbank / sherpa-onnx)
 * - 16 kHz mono Float32 PCM in [-1.0, 1.0]
 * - frameLen = 400 (25 ms), frameShift = 160 (10 ms), fftSize = 512
 * - DC mean removal, preemphasis = 0.97, Povey window, lowFreq = 20 Hz, highFreq = -400 (7600 Hz)
 */
export class KaldiFbank80 {
  constructor({ sampleRate = 16000, numMelBins = 80, lowFreq = 20, highFreq = -400 } = {}) {
    this.sampleRate = sampleRate;
    this.frameLen = 400; // 25 ms @ 16 kHz
    this.frameShift = 160; // 10 ms @ 16 kHz
    this.fftSize = 512;
    this.numMelBins = numMelBins;

    // Povey window: (0.5 - 0.5 * cos(2*pi*n/(N-1)))^0.85
    this.window = new Float32Array(this.frameLen);
    for (let i = 0; i < this.frameLen; i++) {
      this.window[i] = Math.pow(0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (this.frameLen - 1)), 0.85);
    }

    const mel = (f) => 1127 * Math.log(1 + f / 700);
    const melLow = mel(lowFreq);
    const resolvedHigh = highFreq <= 0 ? sampleRate / 2 + highFreq : highFreq;
    const melHigh = mel(resolvedHigh);
    const melDelta = (melHigh - melLow) / (numMelBins + 1);
    const numBins = this.fftSize / 2;
    const fftBinWidth = sampleRate / this.fftSize;

    this.melFilters = [];
    for (let m = 0; m < numMelBins; m++) {
      const left = melLow + m * melDelta;
      const center = melLow + (m + 1) * melDelta;
      const right = melLow + (m + 2) * melDelta;
      const idx = [];
      const w = [];
      for (let k = 0; k < numBins; k++) {
        const km = mel(k * fftBinWidth);
        if (km > left && km < right) {
          idx.push(k);
          w.push(km <= center ? (km - left) / (center - left) : (right - km) / (right - center));
        }
      }
      this.melFilters.push({ idx: Int32Array.from(idx), w: Float32Array.from(w) });
    }

    // Radix-2 512-pt FFT precomputed tables
    this.cosTable = new Float32Array(this.fftSize / 2);
    this.sinTable = new Float32Array(this.fftSize / 2);
    for (let i = 0; i < this.fftSize / 2; i++) {
      const ang = (-2 * Math.PI * i) / this.fftSize;
      this.cosTable[i] = Math.cos(ang);
      this.sinTable[i] = Math.sin(ang);
    }
    this.bitRev = new Int32Array(this.fftSize);
    for (let i = 0; i < this.fftSize; i++) {
      let x = i;
      let r = 0;
      for (let b = 0; b < 9; b++) {
        r = (r << 1) | (x & 1);
        x >>= 1;
      }
      this.bitRev[i] = r;
    }

    this._re = new Float32Array(this.fftSize);
    this._im = new Float32Array(this.fftSize);
    this._pow = new Float32Array(this.fftSize / 2 + 1);

    // Online incremental sample & frame buffers
    this._sampleBuf = new Float32Array(0);
    this._frameBuf = new Float32Array(0);
    this._numFrames = 0;
    this._consumedFrames = 0;
  }

  reset() {
    this._sampleBuf = new Float32Array(0);
    this._frameBuf = new Float32Array(0);
    this._numFrames = 0;
    this._consumedFrames = 0;
  }

  get availableFrames() {
    return this._numFrames - this._consumedFrames;
  }

  _computeFrameAt(samples, base, out, outOffset) {
    const { _re: re, _im: im, _pow: pow, bitRev, cosTable, sinTable, window, melFilters, fftSize, frameLen, numMelBins } = this;
    let mean = 0;
    for (let i = 0; i < frameLen; i++) mean += samples[base + i];
    mean /= frameLen;

    re.fill(0);
    im.fill(0);
    let prev = samples[base] - mean;
    re[bitRev[0]] = (prev - 0.97 * prev) * window[0];
    for (let i = 1; i < frameLen; i++) {
      const cur = samples[base + i] - mean;
      re[bitRev[i]] = (cur - 0.97 * prev) * window[i];
      prev = cur;
    }

    for (let size = 2; size <= fftSize; size <<= 1) {
      const half = size >> 1;
      const step = fftSize / size;
      for (let i = 0; i < fftSize; i += size) {
        for (let j = 0, k = 0; j < half; j++, k += step) {
          const uR = re[i + j];
          const uI = im[i + j];
          const vR = re[i + j + half] * cosTable[k] - im[i + j + half] * sinTable[k];
          const vI = re[i + j + half] * sinTable[k] + im[i + j + half] * cosTable[k];
          re[i + j] = uR + vR;
          im[i + j] = uI + vI;
          re[i + j + half] = uR - vR;
          im[i + j + half] = uI - vI;
        }
      }
    }

    const halfFft = fftSize >> 1;
    for (let k = 0; k <= halfFft; k++) {
      pow[k] = re[k] * re[k] + im[k] * im[k];
    }

    for (let m = 0; m < numMelBins; m++) {
      const { idx, w } = melFilters[m];
      let e = 0;
      for (let j = 0; j < idx.length; j++) e += pow[idx[j]] * w[j];
      out[outOffset + m] = Math.log(e > 1.1920929e-7 ? e : 1.1920929e-7);
    }
  }

  /**
   * Appends 16 kHz mono Float32 PCM samples and computes all newly completable 80-dim frames.
   */
  acceptWaveform(samples) {
    if (!samples || samples.length === 0) return 0;
    const prevLen = this._sampleBuf.length;
    const combined = new Float32Array(prevLen + samples.length);
    if (prevLen > 0) combined.set(this._sampleBuf, 0);
    combined.set(samples, prevLen);

    if (combined.length < this.frameLen) {
      this._sampleBuf = combined;
      return 0;
    }

    const newFrames = Math.floor((combined.length - this.frameLen) / this.frameShift) + 1;
    const keepFrom = newFrames * this.frameShift;
    this._sampleBuf = combined.slice(keepFrom);

    // Compact consumed frames periodically to keep frame buffer tiny
    const unread = this._numFrames - this._consumedFrames;
    const neededFrames = unread + newFrames;
    const neededFloats = neededFrames * this.numMelBins;

    if (this._consumedFrames > 0 && this._frameBuf.length < neededFloats) {
      const next = new Float32Array(Math.max(neededFloats, neededFrames * this.numMelBins * 2));
      if (unread > 0) {
        next.set(
          this._frameBuf.subarray(this._consumedFrames * this.numMelBins, this._numFrames * this.numMelBins),
          0
        );
      }
      this._frameBuf = next;
      this._numFrames = unread;
      this._consumedFrames = 0;
    } else if ((this._numFrames + newFrames) * this.numMelBins > this._frameBuf.length) {
      const nextCap = Math.max((unread + newFrames) * 2, 128) * this.numMelBins;
      const next = new Float32Array(nextCap);
      if (unread > 0) {
        next.set(
          this._frameBuf.subarray(this._consumedFrames * this.numMelBins, this._numFrames * this.numMelBins),
          0
        );
      }
      this._frameBuf = next;
      this._numFrames = unread;
      this._consumedFrames = 0;
    }

    for (let f = 0; f < newFrames; f++) {
      this._computeFrameAt(
        combined,
        f * this.frameShift,
        this._frameBuf,
        (this._numFrames + f) * this.numMelBins
      );
    }
    this._numFrames += newFrames;
    return newFrames;
  }

  /**
   * Returns a contiguous Float32Array copy of `count` frames starting at the unread cursor
   * and advances the cursor by `advance` frames (e.g. count=45, advance=32).
   */
  readWindowAndAdvance(count, advance) {
    if (this.availableFrames < count) return null;
    const startFloat = this._consumedFrames * this.numMelBins;
    const endFloat = (this._consumedFrames + count) * this.numMelBins;
    const win = this._frameBuf.slice(startFloat, endFloat);
    this._consumedFrames += advance;
    if (this._consumedFrames >= this._numFrames) {
      this._consumedFrames = 0;
      this._numFrames = 0;
    }
    return win;
  }
}

/**
 * Aho-Corasick BPE Context Graph for Clinical Hotword Boosting (Sherpa-ONNX compatible).
 */
export class BpeContextGraph {
  constructor(contextScore = DEFAULT_CONTEXT_SCORE) {
    this.contextScore = Number.isFinite(Number(contextScore)) ? Number(contextScore) : DEFAULT_CONTEXT_SCORE;
    this.root = { id: 0, next: new Map(), fail: null, nodeScore: 0, bankedScore: 0, isEnd: false };
    this.nodes = [this.root];
    this.phraseCount = 0;
  }

  addPhrase(tokenIds, extraScore = 0) {
    if (!Array.isArray(tokenIds) || tokenIds.length < 2) return false;
    let cur = this.root;
    const perTok = this.contextScore + (Number(extraScore) || 0);
    for (let i = 0; i < tokenIds.length; i++) {
      const tid = tokenIds[i];
      if (!cur.next.has(tid)) {
        const node = {
          id: this.nodes.length,
          next: new Map(),
          fail: this.root,
          nodeScore: (i + 1) * perTok,
          bankedScore: 0,
          isEnd: false,
        };
        this.nodes.push(node);
        cur.next.set(tid, node);
      }
      cur = cur.next.get(tid);
    }
    cur.isEnd = true;
    this.phraseCount += 1;
    return true;
  }

  finalize() {
    this.root.bankedScore = 0;
    const queue = [];
    for (const child of this.root.next.values()) {
      child.fail = this.root;
      child.bankedScore = child.isEnd ? child.nodeScore : 0;
      queue.push(child);
    }
    while (queue.length > 0) {
      const cur = queue.shift();
      for (const [tid, child] of cur.next.entries()) {
        let f = cur.fail;
        while (f && f !== this.root && !f.next.has(tid)) f = f.fail;
        child.fail = f && f.next.has(tid) && f.next.get(tid) !== child ? f.next.get(tid) : this.root;
        child.bankedScore = child.isEnd ? child.nodeScore : cur.bankedScore;
        queue.push(child);
      }
    }
  }

  forwardOneStep(state, tokenId) {
    let node = state || this.root;
    const tentative = node.nodeScore - (node.bankedScore || 0);
    let score = 0;
    if (node.next.has(tokenId)) {
      const nextNode = node.next.get(tokenId);
      score = nextNode.nodeScore - node.nodeScore;
      node = nextNode;
    } else {
      let f = node.fail;
      while (f && f !== this.root && !f.next.has(tokenId)) {
        f = f.fail;
      }
      if (f && f.next.has(tokenId)) {
        const nextNode = f.next.get(tokenId);
        score = nextNode.nodeScore - tentative;
        node = nextNode;
      } else {
        score = -tentative;
        node = this.root;
      }
    }
    if (node.isEnd && node.next.size === 0) {
      return { nextState: this.root, score };
    }
    return { nextState: node, score };
  }

  /**
   * Penalizes any uncompleted tentative partial-prefix state at utterance end (exact Sherpa-ONNX ContextGraph::Finalize),
   * while preserving any already-completed shorter prefix phrase banked along the path.
   */
  finalizeScore(state) {
    if (!state || state === this.root) return 0;
    const tentative = state.nodeScore - (state.bankedScore || 0);
    return tentative > 0 ? -tentative : 0;
  }
}

function encodePhraseToBpeIds(phrase, tokenToId) {
  const clean = String(phrase || '')
    .toUpperCase()
    .replace(/[^A-Z'\s-]+/g, ' ')
    .replace(/-/g, ' ')
    .trim();
  if (!clean) return null;
  const words = clean.split(/\s+/).filter(Boolean);
  if (words.length === 0 || words.length > 5) return null;

  const ids = [];
  for (const w of words) {
    let s = `\u2581${w}`;
    while (s.length > 0) {
      let matched = false;
      for (let len = Math.min(s.length, 16); len >= 1; len--) {
        const sub = s.slice(0, len);
        if (tokenToId.has(sub)) {
          ids.push(tokenToId.get(sub));
          s = s.slice(len);
          matched = true;
          break;
        }
      }
      if (!matched) return null;
    }
  }
  return ids.length >= 2 && ids.length <= 20 ? ids : null;
}

const DEFAULT_LASA_MAP = buildLasaIndex();

/**
 * Builds a bounded, LASA-safe hotword list from spoken commands, doctor personal dictionary,
 * and hospital specialty terms. Never boosts an ISMP LASA drug or clinical contrast over its twin.
 */
export function buildClinicalHotwords({
  personalTerms = [],
  specialtyTerms = [],
  lasaIndex = null,
  maxHotwords = 140,
} = {}) {
  const cap = Math.max(16, Math.min(250, Number(maxHotwords) || 140));
  const lasaMap = lasaIndex instanceof Map ? lasaIndex : DEFAULT_LASA_MAP;
  const out = [];
  const seen = new Set();

  const addCandidate = (raw, { checkLasa = true } = {}) => {
    if (out.length >= cap) return;
    const clean = String(raw || '')
      .replace(/[-/]+/g, ' ')
      .replace(/[^A-Za-z'\s]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .toUpperCase();
    if (!clean || clean.length < 4 || clean.length > 48) return;
    if (seen.has(clean)) return;

    // ISMP LASA safety guard: never asymmetrically bias ANY member of a LASA drug or clinical-contrast pair
    if (checkLasa) {
      const lower = clean.toLowerCase();
      if (lasaMap.has(lower) || lower.split(/\s+/).some((tok) => lasaMap.has(tok))) {
        return;
      }
    }

    seen.add(clean);
    out.push(clean);
  };

  for (const cmd of BUILTIN_COMMAND_HOTWORDS) {
    addCandidate(cmd, { checkLasa: false });
  }
  for (const term of Array.isArray(personalTerms) ? personalTerms : []) {
    addCandidate(term, { checkLasa: true });
  }
  for (const term of Array.isArray(specialtyTerms) ? specialtyTerms : []) {
    addCandidate(term, { checkLasa: true });
  }
  return out;
}

function logSoftmax(logits) {
  let max = -Infinity;
  for (let i = 0; i < logits.length; i++) {
    if (logits[i] > max) max = logits[i];
  }
  let sum = 0;
  for (let i = 0; i < logits.length; i++) {
    sum += Math.exp(logits[i] - max);
  }
  const logSum = max + Math.log(sum);
  const out = new Float32Array(logits.length);
  for (let i = 0; i < logits.length; i++) {
    out[i] = logits[i] - logSum;
  }
  return out;
}

function topKIndices(arr, k) {
  const bestIdx = new Int32Array(k).fill(-1);
  const bestVal = new Float32Array(k).fill(-Infinity);
  for (let i = 0; i < arr.length; i++) {
    const v = arr[i];
    if (v > bestVal[k - 1]) {
      let pos = k - 1;
      while (pos > 0 && v > bestVal[pos - 1]) {
        bestVal[pos] = bestVal[pos - 1];
        bestIdx[pos] = bestIdx[pos - 1];
        pos--;
      }
      bestVal[pos] = v;
      bestIdx[pos] = i;
    }
  }
  return { bestIdx, bestVal };
}

function disposeTensorSafely(tensor) {
  try {
    if (tensor && typeof tensor.dispose === 'function') {
      tensor.dispose();
    }
  } catch {}
}

// ---------------- Resident Module State ----------------
let initPromise = null;
let initGeneration = 0;
let loadedModelId = '';
let loadedVariantKey = STREAMING_VARIANT_KEY;
let loadedBackendUrl = '';
let activeOrtDir = '';
let streamReady = false;
let encoderSession = null;
let decoderSession = null;
let joinerSession = null;
let tokensList = [];
let tokenToIdMap = new Map();
let modelChunkT = DEFAULT_CHUNK_T;
let modelDecodeChunkLen = DEFAULT_DECODE_CHUNK_LEN;
let activeHotwords = [];
let activeHotwordsSig = '';
let activeContextGraph = null;
let activeBeamSize = DEFAULT_BEAM_SIZE;
let activeContextScore = DEFAULT_CONTEXT_SCORE;
let encoderStateSpecs = []; // [{ name, type, dims, size }]
let decoderCache = new Map();

// Active utterance state
const fbank = new KaldiFbank80();
let currentStates = null;
let currentBeams = null;
let currentUtteranceId = 0;
let currentRawText = '';
let currentStableRawText = '';
let currentUnchangedChunks = 0;
let currentTotalChunks = 0;
let currentComputeMs = 0;
let streamOpQueue = Promise.resolve();

function dropTrailingIncompleteWord(text) {
  const clean = String(text || '').trim();
  const lastSpace = clean.lastIndexOf(' ');
  return lastSpace > 0 ? clean.slice(0, lastSpace).trim() : '';
}

function buildEncoderStateSpecs(encSession) {
  const specs = [];
  const metaList = Array.isArray(encSession?.inputMetadata) ? encSession.inputMetadata : [];
  for (const m of metaList) {
    if (!m || m.name === 'x') continue;
    const dims = Array.isArray(m.shape)
      ? m.shape.map((d) => (typeof d === 'number' && Number.isFinite(d) && d > 0 ? d : 1))
      : [1];
    const size = dims.reduce((a, b) => a * b, 1);
    specs.push({
      name: m.name,
      type: m.type === 'int64' ? 'int64' : 'float32',
      dims,
      size,
    });
  }
  return specs;
}

function createZeroStates() {
  const states = {};
  for (const s of encoderStateSpecs) {
    const data = s.type === 'int64' ? new BigInt64Array(s.size) : new Float32Array(s.size);
    states[s.name] = new ort.Tensor(s.type, data, s.dims);
  }
  return states;
}

function disposeStates(states) {
  if (!states) return;
  for (const t of Object.values(states)) {
    disposeTensorSafely(t);
  }
}

const BUILTIN_COMMAND_HOTWORDS_SET = new Set(BUILTIN_COMMAND_HOTWORDS);

function rebuildContextGraph(hotwords = [], contextScore = DEFAULT_CONTEXT_SCORE, { force = false } = {}) {
  const rawList = Array.isArray(hotwords) ? hotwords : [];
  const nextScore = Number.isFinite(Number(contextScore)) ? Number(contextScore) : DEFAULT_CONTEXT_SCORE;
  if (rawList.length === 0 || tokenToIdMap.size === 0) {
    const prevCg = activeContextGraph;
    activeHotwords = [];
    activeHotwordsSig = '';
    activeContextScore = nextScore;
    activeContextGraph = null;
    if (prevCg && Array.isArray(currentBeams)) {
      for (const b of currentBeams) {
        b.logProb += prevCg.finalizeScore(b.cgState);
        b.cgState = null;
      }
    }
    return 0;
  }
  const filtered = [];
  const seen = new Set();
  for (const raw of rawList) {
    if (filtered.length >= 160) break;
    const clean = String(raw || '')
      .replace(/[-/]+/g, ' ')
      .replace(/[^A-Za-z'\s]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .toUpperCase();
    if (!clean || clean.length < 4 || clean.length > 48 || seen.has(clean)) continue;
    if (!BUILTIN_COMMAND_HOTWORDS_SET.has(clean)) {
      const lower = clean.toLowerCase();
      if (DEFAULT_LASA_MAP.has(lower) || lower.split(/\s+/).some((tok) => DEFAULT_LASA_MAP.has(tok))) {
        continue;
      }
    }
    seen.add(clean);
    filtered.push(clean);
  }
  const nextSig = `${nextScore}|${filtered.join('\u0001')}`;
  if (!force && nextSig === activeHotwordsSig && activeContextGraph) {
    return activeContextGraph.phraseCount;
  }

  const prevCg = activeContextGraph;
  activeContextScore = nextScore;
  activeHotwords = filtered;
  activeHotwordsSig = nextSig;

  if (activeHotwords.length === 0) {
    activeContextGraph = null;
    if (prevCg && Array.isArray(currentBeams)) {
      for (const b of currentBeams) {
        b.logProb += prevCg.finalizeScore(b.cgState);
        b.cgState = null;
      }
    }
    return 0;
  }
  const cg = new BpeContextGraph(activeContextScore);
  for (const hw of activeHotwords) {
    const ids = encodePhraseToBpeIds(hw, tokenToIdMap);
    if (ids) cg.addPhrase(ids);
  }
  if (cg.phraseCount === 0) {
    activeContextGraph = null;
    if (prevCg && Array.isArray(currentBeams)) {
      for (const b of currentBeams) {
        b.logProb += prevCg.finalizeScore(b.cgState);
        b.cgState = null;
      }
    }
    return 0;
  }
  cg.finalize();
  activeContextGraph = cg;
  // Safely migrate any in-flight utterance beams off the superseded ContextGraph
  if (Array.isArray(currentBeams)) {
    for (const b of currentBeams) {
      if (prevCg && b.cgState) {
        b.logProb += prevCg.finalizeScore(b.cgState);
      }
      b.cgState = activeContextGraph.root;
    }
  }
  return cg.phraseCount;
}

function resetUtteranceStateInternal(utteranceId = 0) {
  fbank.reset();
  disposeStates(currentStates);
  currentStates = streamReady ? createZeroStates() : null;
  currentBeams = [
    {
      ys: [0, 0],
      logProb: 0,
      cgState: activeContextGraph ? activeContextGraph.root : null,
    },
  ];
  currentUtteranceId = Number(utteranceId) || 0;
  currentRawText = '';
  currentStableRawText = '';
  currentUnchangedChunks = 0;
  currentTotalChunks = 0;
  currentComputeMs = 0;
}

function decodeTokensToText(ys) {
  if (!Array.isArray(ys) || ys.length <= 2) return '';
  let raw = '';
  for (let i = 2; i < ys.length; i++) {
    const tok = tokensList[ys[i]];
    if (tok) raw += tok;
  }
  return raw.replace(/\u2581/g, ' ').replace(/\s+/g, ' ').trim();
}

async function getDecoderOut(t1, t2) {
  const key = `${t1}_${t2}`;
  const cached = decoderCache.get(key);
  if (cached) return cached;

  const yTensor = new ort.Tensor('int64', BigInt64Array.from([BigInt(t1), BigInt(t2)]), [1, 2]);
  try {
    const res = await decoderSession.run({ y: yTensor });
    const out = res.decoder_out;
    if (decoderCache.size >= 1536) {
      for (const old of decoderCache.values()) disposeTensorSafely(old);
      decoderCache.clear();
    }
    decoderCache.set(key, out);
    return out;
  } finally {
    disposeTensorSafely(yTensor);
  }
}

async function decodeOneEncoderChunk(windowFloats) {
  const t0 = performance.now();
  const xTensor = new ort.Tensor('float32', windowFloats, [1, modelChunkT, 80]);
  const feeds = { x: xTensor, ...currentStates };
  let encRes;
  try {
    encRes = await encoderSession.run(feeds);
  } finally {
    disposeTensorSafely(xTensor);
  }

  // Rotate states cleanly & release previous step tensors immediately
  const nextStates = {};
  for (const s of encoderStateSpecs) {
    const oldT = currentStates[s.name];
    nextStates[s.name] = encRes[`new_${s.name}`];
    disposeTensorSafely(oldT);
  }
  currentStates = nextStates;

  const encOut = encRes.encoder_out;
  const outFrames = encOut.dims[1];
  const dim = encOut.dims[2];
  const useBeam = activeBeamSize > 1 && activeContextGraph !== null;

  try {
    if (!useBeam) {
      const hyp = currentBeams[0].ys;
      let decOut = await getDecoderOut(hyp[hyp.length - 2], hyp[hyp.length - 1]);
      for (let t = 0; t < outFrames; t++) {
        const frameSlice = encOut.data.subarray(t * dim, (t + 1) * dim);
        const encFrameTensor = new ort.Tensor('float32', frameSlice, [1, dim]);
        let jRes;
        try {
          jRes = await joinerSession.run({
            encoder_out: encFrameTensor,
            decoder_out: decOut,
          });
          const logits = jRes.logit.data;
          let maxIdx = 0;
          let maxVal = logits[0];
          for (let i = 1; i < logits.length; i++) {
            if (logits[i] > maxVal) {
              maxVal = logits[i];
              maxIdx = i;
            }
          }
          if (maxIdx !== 0) {
            hyp.push(maxIdx);
            decOut = await getDecoderOut(hyp[hyp.length - 2], hyp[hyp.length - 1]);
          }
        } finally {
          disposeTensorSafely(encFrameTensor);
          disposeTensorSafely(jRes?.logit);
        }
      }
    } else {
      const beamSize = activeBeamSize;
      const cg = activeContextGraph;
      for (let t = 0; t < outFrames; t++) {
        const frameSlice = encOut.data.subarray(t * dim, (t + 1) * dim);
        const encFrameTensor = new ort.Tensor('float32', frameSlice, [1, dim]);
        const nextMap = new Map();
        try {
          for (const b of currentBeams) {
            const decOut = await getDecoderOut(b.ys[b.ys.length - 2], b.ys[b.ys.length - 1]);
            let jRes;
            try {
              jRes = await joinerSession.run({
                encoder_out: encFrameTensor,
                decoder_out: decOut,
              });
              const logP = logSoftmax(jRes.logit.data);
              const { bestIdx, bestVal } = topKIndices(logP, beamSize);
              for (let k = 0; k < beamSize; k++) {
                const tok = bestIdx[k];
                if (tok < 0) continue;
                let nextYs;
                let nextCgState;
                let extra = 0;
                if (tok === 0) {
                  nextYs = b.ys;
                  nextCgState = b.cgState;
                } else {
                  nextYs = [...b.ys, tok];
                  const step = cg.forwardOneStep(b.cgState, tok);
                  nextCgState = step.nextState;
                  extra = step.score;
                }
                const newScore = b.logProb + bestVal[k] + extra;
                const mapKey = `${nextYs.join(',')}|${nextCgState ? nextCgState.id : 0}`;
                const prev = nextMap.get(mapKey);
                if (!prev) {
                  nextMap.set(mapKey, { ys: nextYs, logProb: newScore, cgState: nextCgState });
                } else {
                  const hi = Math.max(prev.logProb, newScore);
                  prev.logProb = hi + Math.log(Math.exp(prev.logProb - hi) + Math.exp(newScore - hi));
                }
              }
            } finally {
              disposeTensorSafely(jRes?.logit);
            }
          }
        } finally {
          disposeTensorSafely(encFrameTensor);
        }

        const sorted = Array.from(nextMap.values()).sort((a, b) => b.logProb - a.logProb);
        currentBeams = sorted.slice(0, beamSize);
      }
    }
  } finally {
    disposeTensorSafely(encOut);
  }

  return Math.max(0, Math.round(performance.now() - t0));
}

function enqueueStreamOp(fn) {
  const task = streamOpQueue.then(fn, fn);
  streamOpQueue = task.catch(() => {});
  return task;
}

export function isZipformerReady() {
  return streamReady;
}

export function getZipformerRuntimeInfo() {
  return {
    streamReady,
    modelId: loadedModelId || STREAMING_MODEL_ID,
    variantKey: loadedVariantKey,
    runtimeBackend: 'wasm',
    engine: streamReady ? 'sherpa-zipformer-wasm' : '',
    chunkT: modelChunkT,
    decodeChunkLen: modelDecodeChunkLen,
    hotwordCount: activeContextGraph ? activeContextGraph.phraseCount : 0,
    beamSize: activeBeamSize,
    ortDir: activeOrtDir,
  };
}

export async function disposeZipformerStream() {
  initGeneration += 1;
  return enqueueStreamOp(async () => {
    initPromise = null;
    streamReady = false;
    loadedModelId = '';
    loadedBackendUrl = '';

    disposeStates(currentStates);
    currentStates = null;
    currentBeams = null;
    fbank.reset();
    currentRawText = '';
    currentStableRawText = '';
    currentUnchangedChunks = 0;
    currentUtteranceId = 0;

    for (const t of decoderCache.values()) disposeTensorSafely(t);
    decoderCache.clear();

    const sessions = [encoderSession, decoderSession, joinerSession];
    encoderSession = null;
    decoderSession = null;
    joinerSession = null;
    tokensList = [];
    tokenToIdMap = new Map();
    encoderStateSpecs = [];
    activeContextGraph = null;
    activeHotwordsSig = '';

    let releasedCount = 0;
    for (const s of sessions) {
      if (s && typeof s.release === 'function') {
        try {
          await s.release();
          releasedCount++;
        } catch {}
      }
    }
    return { disposed: true, releasedCount };
  });
}

/**
 * Loads Sherpa-ONNX Streaming Zipformer2 ONNX weights from OPFS (downloading once from
 * the intranet server via modelCacheManager.js if absent) and creates ORT WASM sessions.
 */
export async function initZipformerStream(backendUrl = '', opts = {}) {
  const cleanBackend = String(backendUrl || '').replace(/\/+$/, '');
  const spec = getModelSpec(opts.modelId || STREAMING_MODEL_ID);
  const modelId = spec ? spec.id : STREAMING_MODEL_ID;
  const variantInfo = getFilesForVariant(modelId, opts.variantKey || STREAMING_VARIANT_KEY);
  const variantKey = variantInfo?.variantKey || STREAMING_VARIANT_KEY;

  // Enforce CPU-safe quantization invariant
  assertCpuSafeDtype('wasm', variantInfo?.variant?.dtype || 'q8');

  if (streamReady && loadedModelId === modelId && loadedVariantKey === variantKey && !opts.force) {
    if (Array.isArray(opts.hotwords)) {
      rebuildContextGraph(opts.hotwords, opts.contextScore ?? activeContextScore);
    }
    return getZipformerRuntimeInfo();
  }
  if (initPromise && !opts.force) {
    return initPromise;
  }

  const myGen = ++initGeneration;

  const runInit = async () => {
    activeOrtDir = configureOrtWasm(opts.ortDir || '', opts.numThreads || 1);

    const files = variantInfo?.files || [
      'tokens.txt',
      'encoder-epoch-99-avg-1-chunk-16-left-128.int8.onnx',
      'decoder-epoch-99-avg-1-chunk-16-left-128.onnx',
      'joiner-epoch-99-avg-1-chunk-16-left-128.int8.onnx',
    ];
    const tokensFile = files.find((f) => f.endsWith('tokens.txt')) || 'tokens.txt';
    const encFile = files.find((f) => f.includes('encoder') && f.endsWith('.onnx'));
    const decFile = files.find((f) => f.includes('decoder') && f.endsWith('.onnx'));
    const joiFile = files.find((f) => f.includes('joiner') && f.endsWith('.onnx'));

    let buffers = opts.modelBuffers || null;
    if (!buffers) {
      const cacheOpts = {
        budgetMB: opts.budgetMB,
        pinnedModelIds: Array.from(new Set([modelId, ...(Array.isArray(opts.pinnedModelIds) ? opts.pinnedModelIds : [])])),
        signal: opts.signal,
        onProgress: opts.onProgress,
        ...(opts.cacheOptions || {}),
      };

      const readAllFromCache = async () => {
        const [tokBuf, encBuf, decBuf, joiBuf] = await Promise.all([
          readCachedModelBuffer(`${modelId}/${tokensFile}`, cacheOpts).catch(() => null),
          readCachedModelBuffer(`${modelId}/${encFile}`, cacheOpts).catch(() => null),
          readCachedModelBuffer(`${modelId}/${decFile}`, cacheOpts).catch(() => null),
          readCachedModelBuffer(`${modelId}/${joiFile}`, cacheOpts).catch(() => null),
        ]);
        if (tokBuf && encBuf && decBuf && joiBuf) {
          return { tokens: tokBuf, encoder: encBuf, decoder: decBuf, joiner: joiBuf };
        }
        return null;
      };

      buffers = await readAllFromCache();
      if (!buffers && cleanBackend && !opts.skipCache) {
        if (typeof opts.ensureCachedFn === 'function') {
          await opts.ensureCachedFn(modelId, variantKey);
        } else {
          await ensureModelCached(cleanBackend, modelId, variantKey, cacheOpts);
        }
        buffers = await readAllFromCache();
      }
    }

    if (!buffers?.tokens || !buffers?.encoder || !buffers?.decoder || !buffers?.joiner) {
      const err = new Error(
        `Streaming Zipformer model files not found for ${modelId}. Run \`npm run setup:models -- --profile streaming-hybrid\`.`
      );
      err.code = 'MODEL_NOT_FOUND';
      throw err;
    }

    const tokensText =
      typeof buffers.tokens === 'string'
        ? buffers.tokens
        : new TextDecoder('utf-8').decode(
            buffers.tokens instanceof Uint8Array ? buffers.tokens : new Uint8Array(buffers.tokens)
          );
    const parsedTokens = [];
    const parsedMap = new Map();
    for (const line of tokensText.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parts = trimmed.split(/\s+/);
      const tok = parts[0];
      const idx = Number.parseInt(parts[1], 10);
      if (tok && Number.isInteger(idx) && idx >= 0) {
        parsedTokens[idx] = tok;
        parsedMap.set(tok, idx);
      }
    }

    const encBytes = buffers.encoder instanceof Uint8Array ? buffers.encoder : new Uint8Array(buffers.encoder);
    const decBytes = buffers.decoder instanceof Uint8Array ? buffers.decoder : new Uint8Array(buffers.decoder);
    const joiBytes = buffers.joiner instanceof Uint8Array ? buffers.joiner : new Uint8Array(buffers.joiner);

    const meta = parseOnnxMetadataProps(encBytes);
    const parsedT = Number.parseInt(meta.T, 10);
    const parsedChunk = Number.parseInt(meta.decode_chunk_len, 10);

    const createSession =
      typeof opts.sessionFactory === 'function'
        ? opts.sessionFactory
        : (bytes) =>
            ort.InferenceSession.create(bytes, {
              executionProviders: ['wasm'],
              graphOptimizationLevel: 'all',
            });

    const [newEnc, newDec, newJoi] = await Promise.all([
      createSession(encBytes, 'encoder'),
      createSession(decBytes, 'decoder'),
      createSession(joiBytes, 'joiner'),
    ]);

    if (myGen !== initGeneration || opts.signal?.aborted) {
      for (const s of [newEnc, newDec, newJoi]) {
        if (s && typeof s.release === 'function') {
          await s.release().catch(() => {});
        }
      }
      const abortErr = new Error('Streaming Zipformer initialization aborted or disposed');
      abortErr.name = 'AbortError';
      abortErr.code = 'ABORT_ERR';
      throw abortErr;
    }

    // Release any previous sessions cleanly
    for (const prev of [encoderSession, decoderSession, joinerSession]) {
      if (prev && typeof prev.release === 'function') {
        await prev.release().catch(() => {});
      }
    }
    for (const t of decoderCache.values()) disposeTensorSafely(t);
    decoderCache.clear();

    encoderSession = newEnc;
    decoderSession = newDec;
    joinerSession = newJoi;
    tokensList = parsedTokens;
    tokenToIdMap = parsedMap;
    activeHotwordsSig = '';
    modelChunkT = Number.isInteger(parsedT) && parsedT >= 16 ? parsedT : DEFAULT_CHUNK_T;
    modelDecodeChunkLen =
      Number.isInteger(parsedChunk) && parsedChunk >= 8 && parsedChunk < modelChunkT
        ? parsedChunk
        : DEFAULT_DECODE_CHUNK_LEN;
    encoderStateSpecs = buildEncoderStateSpecs(encoderSession);

    loadedModelId = modelId;
    loadedVariantKey = variantKey;
    loadedBackendUrl = cleanBackend;
    activeBeamSize =
      Number.isInteger(Number(opts.beamSize)) && Number(opts.beamSize) >= 1
        ? Math.min(8, Number(opts.beamSize))
        : DEFAULT_BEAM_SIZE;
    streamReady = true;

    if (Array.isArray(opts.hotwords)) {
      rebuildContextGraph(opts.hotwords, opts.contextScore ?? DEFAULT_CONTEXT_SCORE, { force: true });
    } else if (activeHotwords.length > 0) {
      rebuildContextGraph(activeHotwords, activeContextScore, { force: true });
    }

    resetUtteranceStateInternal(0);

    if (typeof opts.onProgress === 'function') {
      opts.onProgress({
        modelId,
        loadedBytes: variantInfo?.approxBytes || 0,
        totalBytes: variantInfo?.approxBytes || 0,
        pct: 100,
        phase: 'ready',
      });
    }

    return getZipformerRuntimeInfo();
  };

  const task = runInit().finally(() => {
    if (initPromise === task) initPromise = null;
  });
  initPromise = task;
  return task;
}

export function updateZipformerHotwords(hotwords = [], { beamSize, contextScore } = {}) {
  return enqueueStreamOp(async () => {
    if (beamSize !== undefined && Number.isInteger(Number(beamSize)) && Number(beamSize) >= 1) {
      activeBeamSize = Math.min(8, Number(beamSize));
    }
    const count = rebuildContextGraph(hotwords, contextScore ?? activeContextScore);
    return { ok: true, hotwordCount: count, beamSize: activeBeamSize };
  });
}

export function startZipformerUtterance({ utteranceId = 1, hotwords, beamSize, contextScore } = {}) {
  return enqueueStreamOp(async () => {
    if (!streamReady) {
      const err = new Error('Streaming Zipformer engine is not initialized');
      err.code = 'STREAM_NOT_READY';
      throw err;
    }
    if (beamSize !== undefined && Number.isInteger(Number(beamSize)) && Number(beamSize) >= 1) {
      activeBeamSize = Math.min(8, Number(beamSize));
    }
    if (Array.isArray(hotwords)) {
      rebuildContextGraph(hotwords, contextScore ?? activeContextScore);
    }
    resetUtteranceStateInternal(utteranceId);
    return {
      ok: true,
      utteranceId: currentUtteranceId,
      hotwordCount: activeContextGraph ? activeContextGraph.phraseCount : 0,
    };
  });
}

export function resetZipformerUtterance(utteranceId = 0) {
  return enqueueStreamOp(async () => {
    resetUtteranceStateInternal(utteranceId);
    return { ok: true, utteranceId: currentUtteranceId };
  });
}

/**
 * Feeds live 16 kHz mono Float32 PCM samples into the active Zipformer2 utterance
 * and decodes every newly available 320 ms chunk immediately.
 */
export function feedZipformerPcm(pcm16k, { utteranceId } = {}) {
  return enqueueStreamOp(async () => {
    if (!streamReady || !encoderSession) {
      const err = new Error('Streaming Zipformer engine is not initialized');
      err.code = 'STREAM_NOT_READY';
      throw err;
    }
    if (utteranceId !== undefined && Number(utteranceId) !== currentUtteranceId) {
      resetUtteranceStateInternal(Number(utteranceId));
    }
    if (!currentStates || !currentBeams) {
      resetUtteranceStateInternal(utteranceId || currentUtteranceId || 1);
    }

    const samples = pcm16k instanceof Float32Array ? pcm16k : new Float32Array(pcm16k || 0);
    fbank.acceptWaveform(samples);

    let chunksDecoded = 0;
    let stepComputeMs = 0;
    while (fbank.availableFrames >= modelChunkT) {
      const win = fbank.readWindowAndAdvance(modelChunkT, modelDecodeChunkLen);
      if (!win) break;
      const ms = await decodeOneEncoderChunk(win);
      stepComputeMs += ms;
      currentComputeMs += ms;
      chunksDecoded += 1;
      currentTotalChunks += 1;
    }

    // Rank display hypothesis without tentative incomplete-prefix credit (keeping active beams intact!)
    let best = currentBeams[0];
    if (activeContextGraph && currentBeams.length > 1) {
      let bestScore = best.logProb + activeContextGraph.finalizeScore(best.cgState);
      for (let i = 1; i < currentBeams.length; i++) {
        const cand = currentBeams[i];
        const s = cand.logProb + activeContextGraph.finalizeScore(cand.cgState);
        if (s > bestScore) {
          bestScore = s;
          best = cand;
        }
      }
    }
    const nextText = decodeTokensToText(best?.ys);
    const rawChanged = nextText !== currentRawText;
    if (rawChanged) {
      currentUnchangedChunks = 0;
    } else if (chunksDecoded > 0 && nextText) {
      currentUnchangedChunks += chunksDecoded;
    }
    // Hold back the single trailing in-progress BPE word while tokens are actively growing so
    // half-words ("cle", "paragra", "dic", "methor") never flicker in the doctor's chart;
    // commit immediately as soon as the next word begins OR 1 chunk (320 ms) passes unchanged.
    const nextStable = !nextText
      ? ''
      : currentUnchangedChunks >= 1
        ? nextText
        : dropTrailingIncompleteWord(nextText);
    const changed = rawChanged || nextStable !== currentStableRawText;
    currentRawText = nextText;
    currentStableRawText = nextStable;

    return {
      ok: true,
      utteranceId: currentUtteranceId,
      rawText: nextText,
      stableRawText: nextStable,
      changed,
      chunksDecoded,
      totalChunks: currentTotalChunks,
      computeMs: stepComputeMs,
      totalComputeMs: currentComputeMs,
      modelId: loadedModelId,
      engine: 'sherpa-zipformer-wasm',
    };
  });
}

/**
 * Appends trailing silence padding to flush the final syllable/word out of Zipformer2's
 * right context, returns the final utterance text, and resets state cleanly for the next utterance.
 */
export function flushZipformerUtterance({ utteranceId, tailSilenceSec = 0.55, resetAfter = true } = {}) {
  return enqueueStreamOp(async () => {
    if (!streamReady || !encoderSession) {
      return {
        ok: true,
        utteranceId: Number(utteranceId || currentUtteranceId || 0),
        rawText: '',
        chunksDecoded: 0,
        computeMs: 0,
        modelId: loadedModelId || STREAMING_MODEL_ID,
        engine: 'sherpa-zipformer-wasm',
      };
    }

    if (utteranceId !== undefined && Number(utteranceId) !== currentUtteranceId) {
      return {
        ok: true,
        utteranceId: Number(utteranceId),
        rawText: '',
        chunksDecoded: 0,
        computeMs: 0,
        modelId: loadedModelId,
        engine: 'sherpa-zipformer-wasm',
      };
    }

    const padSamples = Math.max(4800, Math.round(Number(tailSilenceSec || 0.55) * 16000));
    fbank.acceptWaveform(new Float32Array(padSamples));

    let chunksDecoded = 0;
    let stepComputeMs = 0;
    while (fbank.availableFrames >= modelChunkT) {
      const win = fbank.readWindowAndAdvance(modelChunkT, modelDecodeChunkLen);
      if (!win) break;
      const ms = await decodeOneEncoderChunk(win);
      stepComputeMs += ms;
      currentComputeMs += ms;
      chunksDecoded += 1;
      currentTotalChunks += 1;
    }

    // Exact Sherpa-ONNX ContextGraph::Finalize: remove tentative partial-prefix credit on incomplete matches
    if (activeContextGraph && Array.isArray(currentBeams) && currentBeams.length > 1) {
      currentBeams = currentBeams
        .map((b) => ({
          ...b,
          logProb: b.logProb + activeContextGraph.finalizeScore(b.cgState),
          cgState: activeContextGraph.root,
        }))
        .sort((a, b) => b.logProb - a.logProb);
    }

    const finalText = decodeTokensToText(currentBeams?.[0]?.ys);
    const result = {
      ok: true,
      utteranceId: currentUtteranceId,
      rawText: finalText,
      chunksDecoded,
      totalChunks: currentTotalChunks,
      computeMs: stepComputeMs,
      totalComputeMs: currentComputeMs,
      modelId: loadedModelId,
      engine: 'sherpa-zipformer-wasm',
    };

    if (resetAfter) {
      resetUtteranceStateInternal(0);
    }
    return result;
  });
}

/**
 * Convenience single-shot streaming simulation on a full 16 kHz PCM buffer (for WAV tests & streaming-only fallback).
 */
export async function transcribeStreamingPcm(float32Pcm16k, backendUrl = '', opts = {}) {
  const t0 = performance.now();
  await initZipformerStream(backendUrl, opts);
  const uttId = Date.now();
  await startZipformerUtterance({
    utteranceId: uttId,
    hotwords: opts.hotwords,
    beamSize: opts.beamSize,
    contextScore: opts.contextScore,
  });
  const pcm = float32Pcm16k instanceof Float32Array ? float32Pcm16k : new Float32Array(float32Pcm16k || 0);
  if (pcm.length >= 800) {
    await feedZipformerPcm(pcm, { utteranceId: uttId });
  }
  const flushed = await flushZipformerUtterance({ utteranceId: uttId, resetAfter: true });
  return {
    text: flushed.rawText || '',
    latencyMs: Math.round(performance.now() - t0),
    durationSec: +(pcm.length / 16000).toFixed(2),
    chunksDecoded: flushed.totalChunks || 0,
    computeMs: flushed.totalComputeMs || 0,
    modelId: loadedModelId || STREAMING_MODEL_ID,
    variantKey: loadedVariantKey,
    runtimeBackend: 'wasm',
    engine: 'sherpa-zipformer-wasm',
  };
}
