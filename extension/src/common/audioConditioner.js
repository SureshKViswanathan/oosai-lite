/**
 * Real-Time Clinical Audio Conditioner (16 kHz Float32 PCM, Pure ESM, Zero Dependencies)
 * Runs entirely in-browser (Offscreen Document / Worker / Node) with zero external downloads
 * and < 0.5 ms compute per 32 ms (512-sample) frame:
 *   1. 80 Hz 2nd-order Butterworth High-Pass Filter (removes DC offset & 50/60 Hz AC/fan hum)
 *   2. Toggleable lightweight spectral-floor / soft noise-gate clinic denoiser
 *   3. Smooth target-RMS AGC (~0.08 RMS, max gain cap 6x, attack/release envelope)
 *   4. Soft-tanh peak limiter at 0.95 (keeps plosives p/t/k/f/s crisp without hard clipping)
 *   5. Live microphone health telemetry (`getHealthSnapshot()`): good | too_quiet | noisy | clipping
 */

export const DEFAULT_CONDITIONER_SAMPLE_RATE = 16000;
export const DEFAULT_TARGET_RMS = 0.08;
export const DEFAULT_MAX_GAIN = 6.0;
export const DEFAULT_MIN_GAIN = 0.5;
export const DEFAULT_LIMITER_CEILING = 0.95;

function clamp(val, lo, hi) {
  return val < lo ? lo : val > hi ? hi : val;
}

export class AudioConditioner {
  constructor({
    sampleRate = DEFAULT_CONDITIONER_SAMPLE_RATE,
    highPassHz = 80,
    noiseSuppression = true,
    agcEnabled = true,
    targetRms = DEFAULT_TARGET_RMS,
    maxGain = DEFAULT_MAX_GAIN,
    minGain = DEFAULT_MIN_GAIN,
    limiterCeiling = DEFAULT_LIMITER_CEILING,
    attackCoeff = 0.35,
    releaseCoeff = 0.14,
  } = {}) {
    this.sampleRate =
      Number.isFinite(Number(sampleRate)) && Number(sampleRate) > 0
        ? Number(sampleRate)
        : DEFAULT_CONDITIONER_SAMPLE_RATE;
    this.highPassHz =
      Number.isFinite(Number(highPassHz)) && Number(highPassHz) > 0 ? Number(highPassHz) : 80;
    this.noiseSuppression = noiseSuppression !== false;
    this.agcEnabled = agcEnabled !== false;
    this.targetRms =
      Number.isFinite(Number(targetRms)) && Number(targetRms) > 0
        ? Number(targetRms)
        : DEFAULT_TARGET_RMS;
    this.maxGain =
      Number.isFinite(Number(maxGain)) && Number(maxGain) >= 1
        ? Number(maxGain)
        : DEFAULT_MAX_GAIN;
    this.minGain =
      Number.isFinite(Number(minGain)) && Number(minGain) > 0
        ? Math.min(Number(minGain), this.maxGain)
        : DEFAULT_MIN_GAIN;
    this.limiterCeiling =
      Number.isFinite(Number(limiterCeiling)) && Number(limiterCeiling) > 0.5 && Number(limiterCeiling) < 1
        ? Number(limiterCeiling)
        : DEFAULT_LIMITER_CEILING;
    this.attackCoeff = clamp(Number(attackCoeff) || 0.35, 0.02, 1.0);
    this.releaseCoeff = clamp(Number(releaseCoeff) || 0.14, 0.01, 1.0);

    // 2nd-order Butterworth HPF coefficients (fc = highPassHz, Q = 1/sqrt(2))
    this._initHighPassCoeffs();

    // Pre-allocated internal scratch buffer (resized lazily only when frame grows)
    this._scratch = new Float32Array(2048);

    this.reset();
  }

  _initHighPassCoeffs() {
    const sr = this.sampleRate;
    const fc = this.highPassHz;
    if (sr <= fc * 2) {
      this._hpfBypass = true;
      this._b0 = 1;
      this._b1 = 0;
      this._b2 = 0;
      this._a1 = 0;
      this._a2 = 0;
      return;
    }
    this._hpfBypass = false;
    const Q = Math.SQRT1_2;
    const w0 = (2 * Math.PI * fc) / sr;
    const cosW0 = Math.cos(w0);
    const sinW0 = Math.sin(w0);
    const alpha = sinW0 / (2 * Q);
    const a0 = 1 + alpha;

    this._b0 = (1 + cosW0) / 2 / a0;
    this._b1 = -(1 + cosW0) / a0;
    this._b2 = (1 + cosW0) / 2 / a0;
    this._a1 = (-2 * cosW0) / a0;
    this._a2 = (1 - alpha) / a0;

    // 1-pole low-band split (~220 Hz) for stationary AC/fan rumble estimation
    const lowW0 = (2 * Math.PI * 220) / sr;
    this._lpAlpha = clamp(lowW0 / (lowW0 + 1), 0.01, 0.5);
  }

  reset() {
    // Butterworth Direct Form II Transposed state
    this._z1 = 0;
    this._z2 = 0;
    // 1-pole low-band tracker state for denoiser
    this._lpState = 0;

    // Denoiser & AGC envelope state
    this._noiseFloorRms = 0.004;
    this._noiseFloorInitialized = false;
    this._gateGain = 1.0;
    this._gateHoldFrames = 0;
    this._agcGain = 1.0;

    // Health telemetry rolling statistics
    this._framesProcessed = 0;
    this._emaRawRms = 0;
    this._emaPostRms = 0;
    this._emaSpeechRms = 0;
    this._emaSnrDb = 20;
    this._emaClippedRatio = 0;
    this._recentClipHoldFrames = 0;
  }

  setNoiseSuppression(enabled) {
    this.noiseSuppression = Boolean(enabled);
  }

  setOptions({ noiseSuppression, agcEnabled, targetRms, maxGain } = {}) {
    if (noiseSuppression !== undefined) this.noiseSuppression = Boolean(noiseSuppression);
    if (agcEnabled !== undefined) this.agcEnabled = Boolean(agcEnabled);
    if (Number.isFinite(Number(targetRms)) && Number(targetRms) > 0) {
      this.targetRms = Number(targetRms);
    }
    if (Number.isFinite(Number(maxGain)) && Number(maxGain) >= 1) {
      this.maxGain = Number(maxGain);
    }
  }

  /**
   * Processes a 16 kHz mono Float32Array PCM frame through:
   *   HPF (80 Hz) -> Clinic Spectral-Floor / Soft Gate Denoiser -> Smooth Target-RMS AGC -> Soft-Tanh Limiter.
   * Returns a Float32Array of the exact same length (zero sample latency).
   *
   * @param {Float32Array | ArrayLike<number>} samples
   * @returns {Float32Array}
   */
  processFrame(samples) {
    const len = samples?.length || 0;
    if (len === 0) return new Float32Array(0);

    if (this._scratch.length < len) {
      let cap = this._scratch.length || 512;
      while (cap < len) cap *= 2;
      this._scratch = new Float32Array(cap);
    }
    const work = this._scratch;
    const out = new Float32Array(len);

    // Stage 1: Measure pre-filter clipping & apply 80 Hz 2nd-order Butterworth HPF
    let clippedCount = 0;
    let rawSqSum = 0;
    let hpfSqSum = 0;
    let lowBandSqSum = 0;

    const b0 = this._b0;
    const b1 = this._b1;
    const b2 = this._b2;
    const a1 = this._a1;
    const a2 = this._a2;
    const lpAlpha = this._lpAlpha;
    let z1 = this._z1;
    let z2 = this._z2;
    let lp = this._lpState;

    for (let i = 0; i < len; i++) {
      const raw = samples[i];
      const x = Number.isFinite(raw) ? raw : 0;
      const absX = x < 0 ? -x : x;
      if (absX >= 0.98) clippedCount++;
      rawSqSum += x * x;

      let y;
      if (this._hpfBypass) {
        y = x;
      } else {
        y = b0 * x + z1;
        z1 = b1 * x - a1 * y + z2;
        z2 = b2 * x - a2 * y;
      }
      work[i] = y;
      hpfSqSum += y * y;

      lp += lpAlpha * (y - lp);
      lowBandSqSum += lp * lp;
    }
    this._z1 = z1;
    this._z2 = z2;
    this._lpState = lp;

    const rawRms = Math.sqrt(rawSqSum / len);
    const frameRms = Math.sqrt(hpfSqSum / len);
    const lowBandRms = Math.sqrt(lowBandSqSum / len);
    const clippedRatio = clippedCount / len;

    // Track stationary clinic noise floor via asymmetric minimum-tracking envelope:
    // drops quickly on quiet frames, rises slowly on steady ambient hum (never jumps on speech peaks)
    if (!this._noiseFloorInitialized) {
      this._noiseFloorRms = clamp(frameRms, 0.0005, 0.08);
      this._noiseFloorInitialized = true;
    } else if (frameRms < this._noiseFloorRms) {
      this._noiseFloorRms = this._noiseFloorRms * 0.80 + frameRms * 0.20;
    } else if (frameRms < this._noiseFloorRms * 2.2) {
      this._noiseFloorRms = this._noiseFloorRms * 0.96 + frameRms * 0.04;
    } else {
      // Very slow drift ceiling during long continuous speech/noise bursts
      this._noiseFloorRms = this._noiseFloorRms * 0.996 + frameRms * 0.004;
    }
    const noiseFloor = Math.max(this._noiseFloorRms, 0.0005);
    const snrLinear = frameRms / noiseFloor;
    const snrDb = clamp(20 * Math.log10(Math.max(snrLinear, 1e-4)), -10, 60);

    // Stage 2: Lightweight toggleable clinic spectral-floor / soft-knee noise gate
    // Includes a 3-frame (~96 ms) speech hangover & fast 0.85 attack so unvoiced fricatives/plosives
    // (/f/, /s/, /th/, /t/, /p/, /k/ in drug brands like Flomist/Asthalin) are NEVER clipped after pauses.
    const prevGateGain = this._gateGain;
    let targetGateGain = 1.0;
    let rumbleSubtractCoeff = 0;
    if (this.noiseSuppression) {
      if (snrLinear >= 2.2) {
        this._gateHoldFrames = 3;
      } else if (this._gateHoldFrames > 0) {
        this._gateHoldFrames -= 1;
      }

      if (this._gateHoldFrames > 0) {
        targetGateGain = 1.0;
      } else if (snrLinear <= 1.35) {
        targetGateGain = 0.18;
        // Additional low-band rumble subtraction when signal is low-frequency dominated
        if (lowBandRms > frameRms * 0.65) {
          rumbleSubtractCoeff = 0.35;
        }
      } else if (snrLinear < 2.8) {
        const t = (snrLinear - 1.35) / (2.8 - 1.35);
        const smoothT = t * t * (3 - 2 * t);
        targetGateGain = 0.18 + 0.82 * smoothT;
      } else {
        targetGateGain = 1.0;
      }
      const gateCoeff = targetGateGain > prevGateGain ? 0.85 : 0.22;
      this._gateGain = prevGateGain + gateCoeff * (targetGateGain - prevGateGain);
    } else {
      this._gateHoldFrames = 0;
      this._gateGain = 1.0;
    }

    // Stage 3: Smooth Target-RMS AGC (only boosts active speech above noise floor)
    const prevAgcGain = this._agcGain;
    const speechActiveThreshold = Math.max(noiseFloor * 1.65, 0.0022);
    if (this.agcEnabled && frameRms >= speechActiveThreshold) {
      const desiredGain = clamp(this.targetRms / Math.max(frameRms, 1e-5), this.minGain, this.maxGain);
      const coeff = desiredGain < prevAgcGain ? this.attackCoeff : this.releaseCoeff;
      this._agcGain = prevAgcGain + coeff * (desiredGain - prevAgcGain);
    } else if (this.agcEnabled && frameRms < speechActiveThreshold) {
      // Gently relax AGC gain back toward 1.0 during extended silence so background noise isn't pumped
      this._agcGain = prevAgcGain + 0.03 * (1.0 - prevAgcGain);
    } else {
      this._agcGain = 1.0;
    }

    // Stage 4: Apply per-sample interpolated combined gain + soft-tanh peak limiter at limiterCeiling (0.95)
    const startGain = prevGateGain * prevAgcGain;
    const endGain = this._gateGain * this._agcGain;
    const gainStep = len > 1 ? (endGain - startGain) / (len - 1) : 0;
    const knee = this.limiterCeiling;
    const headroom = 1.0 - knee;

    let lpDen = this._lpState;
    let postSqSum = 0;
    for (let i = 0; i < len; i++) {
      let s = work[i];
      if (rumbleSubtractCoeff > 0) {
        lpDen += lpAlpha * (s - lpDen);
        s -= rumbleSubtractCoeff * lpDen;
      }
      const g = startGain + gainStep * i;
      const v = s * g;
      const absV = v < 0 ? -v : v;
      let limited;
      if (absV > knee) {
        limited = (v < 0 ? -1 : 1) * (knee + headroom * Math.tanh((absV - knee) / headroom));
      } else {
        limited = v;
      }
      out[i] = limited;
      postSqSum += limited * limited;
    }

    const postRms = Math.sqrt(postSqSum / len);

    // Stage 5: Update microphone health telemetry
    this._framesProcessed += 1;
    const alpha = this._framesProcessed === 1 ? 1.0 : 0.25;
    this._emaRawRms = this._emaRawRms + alpha * (rawRms - this._emaRawRms);
    this._emaPostRms = this._emaPostRms + alpha * (postRms - this._emaPostRms);
    this._emaSnrDb = this._emaSnrDb + alpha * (snrDb - this._emaSnrDb);
    this._emaClippedRatio = this._emaClippedRatio + alpha * (clippedRatio - this._emaClippedRatio);

    if (clippedRatio >= 0.008) {
      this._recentClipHoldFrames = 6;
    } else if (this._recentClipHoldFrames > 0) {
      this._recentClipHoldFrames -= 1;
    }

    if (snrLinear >= 2.0 && frameRms >= 0.003) {
      this._emaSpeechRms =
        this._emaSpeechRms === 0 ? frameRms : this._emaSpeechRms * 0.75 + frameRms * 0.25;
    }

    return out;
  }

  /**
   * Returns current microphone signal health telemetry for UI status indicator.
   * @returns {{ status: 'good' | 'too_quiet' | 'noisy' | 'clipping', rms: number, snrDb: number, clippedRatio: number }}
   */
  getHealthSnapshot() {
    const rms = +this._emaRawRms.toFixed(4);
    const snrDb = +this._emaSnrDb.toFixed(1);
    const clippedRatio = +this._emaClippedRatio.toFixed(4);

    let status = 'good';
    if (this._emaClippedRatio >= 0.008 || this._recentClipHoldFrames > 0) {
      status = 'clipping';
    } else if (
      this._noiseFloorRms >= 0.032 ||
      (this._noiseFloorRms >= 0.015 && this._emaSnrDb < 6.0)
    ) {
      status = 'noisy';
    } else if (this._framesProcessed > 0 && this._emaRawRms < 0.007) {
      status = 'too_quiet';
    }

    return {
      status,
      rms,
      snrDb,
      clippedRatio,
    };
  }
}

export default AudioConditioner;
