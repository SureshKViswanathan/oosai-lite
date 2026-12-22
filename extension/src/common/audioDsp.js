/**
 * In-Browser WebAssembly Audio DSP & VAD Engine
 * - Instantiates `wasm/vad_dsp.wasm` for DC-corrected RMS energy & speech activity detection
 * - 2nd-order Butterworth 80 Hz High-Pass Filter (HVAC / fan rumble & DC removal)
 * - 16-tap Kaiser windowed-sinc anti-aliased resampler -> 16 kHz mono Float32Array for Whisper
 * - -20 dBFS RMS speech normalizer with noise-floor gate & tanh soft limiter
 * - Microphone capture profile presets ('standard' vs 'headset' Clinical Dictation Headset)
 * - Parses 16-bit/32-bit PCM WAV files locally (zero audio leaves browser!)
 */

import { extApi } from './browserApi.js';

export const MIC_PROFILES = Object.freeze({
  standard: Object.freeze({
    id: 'standard',
    label: 'Standard Mic',
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
    vadStartProb: 0.50,
    vadEndProb: 0.35,
  }),
  headset: Object.freeze({
    id: 'headset',
    label: 'Clinical Dictation Headset',
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: false,
    vadStartProb: 0.45,
    vadEndProb: 0.30,
  }),
});

export function getMicConstraints(micProfile = 'standard') {
  const profile = MIC_PROFILES[micProfile] || MIC_PROFILES.standard;
  return {
    channelCount: 1,
    echoCancellation: profile.echoCancellation,
    noiseSuppression: profile.noiseSuppression,
    autoGainControl: profile.autoGainControl,
  };
}

/**
 * 2nd-order Butterworth IIR High-Pass Filter (fc = 80 Hz, Q = 0.7071).
 * Removes DC offset, HVAC rumble, and desk/fan thumps before resampling & VAD.
 */
export function createHighPassFilter80Hz(sampleRate = 48000) {
  const sr = Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : 48000;
  const fc = 80;
  if (sr <= fc * 2) {
    return {
      process(samples) {
        if (!samples || samples.length === 0) return new Float32Array(0);
        return new Float32Array(samples);
      },
      reset() {},
    };
  }

  const Q = Math.SQRT1_2; // 0.7071067811865476
  const w0 = (2 * Math.PI * fc) / sr;
  const cosW0 = Math.cos(w0);
  const sinW0 = Math.sin(w0);
  const alpha = sinW0 / (2 * Q);
  const a0 = 1 + alpha;

  const b0 = (1 + cosW0) / 2 / a0;
  const b1 = -(1 + cosW0) / a0;
  const b2 = (1 + cosW0) / 2 / a0;
  const a1 = (-2 * cosW0) / a0;
  const a2 = (1 - alpha) / a0;

  let z1 = 0;
  let z2 = 0;

  return {
    process(samples) {
      if (!samples || samples.length === 0) return new Float32Array(0);
      const out = new Float32Array(samples.length);
      for (let i = 0; i < samples.length; i++) {
        const x = Number.isFinite(samples[i]) ? samples[i] : 0;
        const y = b0 * x + z1;
        z1 = b1 * x - a1 * y + z2;
        z2 = b2 * x - a2 * y;
        out[i] = y;
      }
      return out;
    },
    reset() {
      z1 = 0;
      z2 = 0;
    },
  };
}

function besselI0(x) {
  let sum = 1;
  let term = 1;
  for (let k = 1; k <= 12; k++) {
    const t = x / (2 * k);
    term *= t * t;
    sum += term;
  }
  return sum;
}

const KAISER_BETA = 5.0;
const KAISER_I0_BETA = besselI0(KAISER_BETA);
const SINC_HALF_WIDTH = 8; // 16-tap window [-7..+8] around floor(center)

/**
 * Windowed-sinc (16-tap Kaiser) low-pass at 7.2 kHz + fractional interpolation to 16,000 Hz.
 * Prevents ultrasonic / high-frequency aliasing when downsampling 44.1 kHz / 48 kHz mics.
 */
export function resampleTo16kAntiAliased(samples, sourceRate) {
  if (!samples || samples.length === 0) return new Float32Array(0);
  if (!Number.isFinite(sourceRate) || sourceRate <= 0 || sourceRate === 16000) {
    return samples instanceof Float32Array ? samples : new Float32Array(samples);
  }

  const targetRate = 16000;
  const ratio = sourceRate / targetRate;
  const outLen = Math.max(1, Math.round(samples.length / ratio));
  const out = new Float32Array(outLen);
  const fcNorm = sourceRate > targetRate ? Math.min(0.45, 7200 / sourceRate) : 0.45;
  const twoPiFc = 2 * Math.PI * fcNorm;

  // Fast path for exact integer downsampling ratios (e.g., 48 kHz -> 16 kHz, 32 kHz -> 16 kHz)
  if (Number.isInteger(ratio)) {
    const kernel = new Float64Array(16);
    let fullSum = 0;
    for (let k = -7; k <= 8; k++) {
      const r = k / SINC_HALF_WIDTH;
      const win = Math.abs(r) >= 1
        ? 0
        : besselI0(KAISER_BETA * Math.sqrt(Math.max(0, 1 - r * r))) / KAISER_I0_BETA;
      const sinc = k === 0 ? 2 * fcNorm : Math.sin(twoPiFc * k) / (Math.PI * k);
      const w = sinc * win;
      kernel[k + 7] = w;
      fullSum += w;
    }
    const invFullSum = fullSum > 1e-12 ? 1 / fullSum : 1;

    for (let i = 0; i < outLen; i++) {
      const base = i * ratio;
      if (base >= 7 && base + 8 < samples.length) {
        let acc = 0;
        for (let t = 0; t < 16; t++) {
          acc += samples[base - 7 + t] * kernel[t];
        }
        out[i] = acc * invFullSum;
      } else {
        let acc = 0;
        let wSum = 0;
        for (let t = 0; t < 16; t++) {
          const idx = base - 7 + t;
          if (idx < 0 || idx >= samples.length) continue;
          const w = kernel[t];
          acc += samples[idx] * w;
          wSum += w;
        }
        out[i] = wSum > 1e-12 ? acc / wSum : samples[Math.min(base, samples.length - 1)];
      }
    }
    return out;
  }

  for (let i = 0; i < outLen; i++) {
    const center = i * ratio;
    const base = Math.floor(center);
    let acc = 0;
    let wSum = 0;
    for (let k = -7; k <= 8; k++) {
      const idx = base + k;
      if (idx < 0 || idx >= samples.length) continue;
      const d = idx - center;
      const r = d / SINC_HALF_WIDTH;
      if (Math.abs(r) >= 1) continue;
      const win = besselI0(KAISER_BETA * Math.sqrt(Math.max(0, 1 - r * r))) / KAISER_I0_BETA;
      const sinc = Math.abs(d) < 1e-8 ? 2 * fcNorm : Math.sin(twoPiFc * d) / (Math.PI * d);
      const w = sinc * win;
      acc += samples[idx] * w;
      wSum += w;
    }
    out[i] = wSum > 1e-12 ? acc / wSum : samples[Math.min(base, samples.length - 1)];
  }
  return out;
}

/**
 * Normalize speech RMS toward targetDbfs (-20 dBFS = 0.1 RMS) without amplifying pure silence
 * (rms < noiseFloorRms), applying a smooth Math.tanh soft limiter above 0.95.
 */
export function normalizeRmsToTarget(
  samples,
  { targetDbfs = -20, maxGain = 10, noiseFloorRms = 0.003 } = {}
) {
  if (!samples || samples.length === 0) return new Float32Array(0);
  let sq = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    sq += s * s;
  }
  const rms = Math.sqrt(sq / samples.length);
  if (!Number.isFinite(rms) || rms < noiseFloorRms || rms <= 0) {
    return new Float32Array(samples);
  }

  const targetRms = Math.pow(10, targetDbfs / 20);
  const gain = Math.min(maxGain, targetRms / rms);
  const out = new Float32Array(samples.length);
  const knee = 0.95;
  const headroom = 1 - knee;

  for (let i = 0; i < samples.length; i++) {
    const v = samples[i] * gain;
    const absV = Math.abs(v);
    if (absV > knee) {
      out[i] = (v < 0 ? -1 : 1) * (knee + headroom * Math.tanh((absV - knee) / headroom));
    } else {
      out[i] = v;
    }
  }
  return out;
}

let vadInstancePromise = null;

export async function loadVadWasm() {
  if (vadInstancePromise) return vadInstancePromise;
  vadInstancePromise = (async () => {
    const wasmUrl = extApi?.runtime?.getURL
      ? extApi.runtime.getURL('wasm/vad_dsp.wasm')
      : './wasm/vad_dsp.wasm';
    const res = await fetch(wasmUrl);
    if (!res.ok) throw new Error(`Failed to fetch vad_dsp.wasm (HTTP ${res.status})`);
    const bytes = await res.arrayBuffer();
    const { instance } = await WebAssembly.instantiate(bytes);
    return instance.exports;
  })().catch((err) => {
    vadInstancePromise = null;
    throw err;
  });
  return vadInstancePromise;
}

export async function analyzeFrameWithWasmVad(float32Frame, threshold = 0.015) {
  try {
    const vad = await loadVadWasm();
    const maxSamples = Math.min(float32Frame.length, Math.floor(vad.memory.buffer.byteLength / 4));
    const view = new Float32Array(vad.memory.buffer, 0, maxSamples);
    view.set(float32Frame.subarray(0, maxSamples));
    const rms = vad.compute_rms(0, maxSamples);
    const isSpeech = vad.detect_speech(0, maxSamples, threshold) === 1;
    return { rms, isSpeech, engine: 'wasm' };
  } catch {
    // Pure JS fallback if host page CSP blocks inline wasm fetch
    let sum = 0;
    for (let i = 0; i < float32Frame.length; i++) sum += float32Frame[i];
    const mean = sum / (float32Frame.length || 1);
    let sq = 0;
    for (let i = 0; i < float32Frame.length; i++) {
      const d = float32Frame[i] - mean;
      sq += d * d;
    }
    const rms = Math.sqrt(sq / (float32Frame.length || 1));
    return { rms, isSpeech: rms >= threshold, engine: 'js-fallback' };
  }
}

/**
 * Resample Float32 PCM array from sourceRate -> 16000 Hz mono for Whisper.
 * Uses 16-tap Kaiser windowed-sinc anti-aliased downsampling when sourceRate > 16000.
 */
export function resampleTo16k(samples, sourceRate) {
  return resampleTo16kAntiAliased(samples, sourceRate);
}

/**
 * Trim leading & trailing silence frames using RMS energy so Whisper runs faster and cleaner.
 */
export function trimSilence(samples16k, threshold = 0.008) {
  if (!samples16k || samples16k.length === 0) return new Float32Array(0);
  const frameSize = 320; // 20ms at 16kHz
  let start = 0;
  let end = samples16k.length;
  let foundSpeech = false;

  for (let i = 0; i + frameSize <= samples16k.length; i += frameSize) {
    let sq = 0;
    for (let j = i; j < i + frameSize; j++) sq += samples16k[j] * samples16k[j];
    if (Math.sqrt(sq / frameSize) >= threshold) {
      start = Math.max(0, i - frameSize * 5);
      foundSpeech = true;
      break;
    }
  }
  if (!foundSpeech) {
    return new Float32Array(0);
  }
  for (let i = samples16k.length - frameSize; i >= start; i -= frameSize) {
    let sq = 0;
    for (let j = i; j < i + frameSize; j++) sq += samples16k[j] * samples16k[j];
    if (Math.sqrt(sq / frameSize) >= threshold) {
      end = Math.min(samples16k.length, i + frameSize * 6);
      break;
    }
  }
  return samples16k.slice(start, end);
}

/**
 * Decode a RIFF/WAVE ArrayBuffer directly into 16kHz mono Float32Array
 * (works without WebAudio offline decode quirks, 100% deterministic in-browser).
 */
export function decodeWavTo16kFloat32(arrayBuffer) {
  const dv = new DataView(arrayBuffer);
  const riff = String.fromCharCode(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3));
  if (riff !== 'RIFF') throw new Error('Unsupported audio format: expected RIFF WAV');

  let offset = 12;
  let numChannels = 1;
  let sampleRate = 16000;
  let bitsPerSample = 16;
  let audioFormat = 1;
  let dataOffset = -1;
  let dataSize = 0;

  while (offset + 8 <= dv.byteLength) {
    const id = String.fromCharCode(
      dv.getUint8(offset),
      dv.getUint8(offset + 1),
      dv.getUint8(offset + 2),
      dv.getUint8(offset + 3)
    );
    const size = dv.getUint32(offset + 4, true);
    if (id === 'fmt ') {
      audioFormat = dv.getUint16(offset + 8, true);
      numChannels = dv.getUint16(offset + 10, true);
      sampleRate = dv.getUint32(offset + 12, true);
      bitsPerSample = dv.getUint16(offset + 22, true);
    } else if (id === 'data') {
      dataOffset = offset + 8;
      dataSize = Math.min(size, dv.byteLength - dataOffset);
      break;
    }
    offset += 8 + size + (size % 2);
  }

  if (dataOffset < 0) throw new Error('WAV file missing data chunk');

  const bytesPerSample = bitsPerSample / 8;
  const frameCount = Math.floor(dataSize / (bytesPerSample * numChannels));
  const mono = new Float32Array(frameCount);

  for (let i = 0; i < frameCount; i++) {
    let sum = 0;
    for (let ch = 0; ch < numChannels; ch++) {
      const pos = dataOffset + (i * numChannels + ch) * bytesPerSample;
      if (audioFormat === 3 && bitsPerSample === 32) {
        sum += dv.getFloat32(pos, true);
      } else if (bitsPerSample === 16) {
        sum += dv.getInt16(pos, true) / 32768;
      } else if (bitsPerSample === 8) {
        sum += (dv.getUint8(pos) - 128) / 128;
      }
    }
    mono[i] = sum / numChannels;
  }

  return resampleTo16k(mono, sampleRate);
}

export function concatFloat32Arrays(chunks) {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Float32Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.length;
  }
  return out;
}

/**
 * Compact Int16 PCM Base64 codec for fast local extension IPC (never sent over network!).
 */
export function encodeFloat32ToInt16Base64(float32) {
  const int16 = new Int16Array(float32.length);
  for (let i = 0; i < float32.length; i++) {
    const s = Math.max(-1, Math.min(1, float32[i]));
    int16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  const bytes = new Uint8Array(int16.buffer);
  let bin = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
  }
  return btoa(bin);
}

export function decodeInt16Base64ToFloat32(base64) {
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const int16 = new Int16Array(bytes.buffer);
  const float32 = new Float32Array(int16.length);
  for (let i = 0; i < int16.length; i++) {
    float32[i] = int16[i] / 32768;
  }
  return float32;
}
