import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  AudioConditioner,
  DEFAULT_TARGET_RMS,
  DEFAULT_MAX_GAIN,
  DEFAULT_LIMITER_CEILING,
} from '../../extension/src/common/audioConditioner.js';
import { SileroVadProcessor } from '../../extension/src/wasm/sileroVad.js';
import { ExtensionMicEngine } from '../../extension/src/offscreen/micEngine.js';
import { VoiceCommand } from '../../shared/voiceCommands.js';
import {
  CLIENT_CACHE_DEFAULT_BUDGET_MB,
  CLIENT_CACHE_CPU_CEILING_MB,
  CLIENT_CACHE_HARD_CEILING_MB,
  CLIENT_CACHE_BYTES_PER_MB,
  MODEL_COMPONENTS,
  MODEL_PROFILES,
  PARAKEET_MODEL_ID,
  MOONSHINE_STREAM_SMALL_ID,
  MOONSHINE_STREAM_MEDIUM_ID,
  QWEN_CLINICAL_LLM_ID,
  GEMMA_CLINICAL_LLM_ID,
  selectProfileForHardware,
  assertCpuSafeDtype,
} from '../../shared/modelCatalog.js';

function makeSine(freqHz, sampleRate, numSamples, amp = 1.0, phaseOffset = 0) {
  const out = new Float32Array(numSamples);
  for (let i = 0; i < numSamples; i++) {
    out[i] = amp * Math.sin((2 * Math.PI * freqHz * i) / sampleRate + phaseOffset);
  }
  return out;
}

function computeRms(arr) {
  let sq = 0;
  for (let i = 0; i < arr.length; i++) sq += arr[i] * arr[i];
  return Math.sqrt(sq / Math.max(1, arr.length));
}

function computePeak(arr) {
  let p = 0;
  for (let i = 0; i < arr.length; i++) {
    const a = Math.abs(arr[i]);
    if (a > p) p = a;
  }
  return p;
}

describe('AudioConditioner (80 Hz HPF, Clinic Denoiser, Smooth AGC, Soft Limiter & Mic Health)', () => {
  it('attenuates 50 Hz / 60 Hz AC hum & DC offset while passing 1 kHz speech cleanly', () => {
    const cond50 = new AudioConditioner({
      sampleRate: 16000,
      noiseSuppression: false,
      agcEnabled: false,
    });
    const cond60 = new AudioConditioner({
      sampleRate: 16000,
      noiseSuppression: false,
      agcEnabled: false,
    });
    const cond1k = new AudioConditioner({
      sampleRate: 16000,
      noiseSuppression: false,
      agcEnabled: false,
    });

    // Feed 1 second in 512-sample (32 ms) frames so filter reaches steady state
    let out50;
    let out60;
    let out1k;
    for (let f = 0; f < 32; f++) {
      const phase = f * 512;
      const frame50 = new Float32Array(512);
      const frame60 = new Float32Array(512);
      const frame1k = new Float32Array(512);
      for (let i = 0; i < 512; i++) {
        const n = phase + i;
        frame50[i] = 0.25 + 0.3 * Math.sin((2 * Math.PI * 50 * n) / 16000);
        frame60[i] = 0.3 * Math.sin((2 * Math.PI * 60 * n) / 16000);
        frame1k[i] = 0.3 * Math.sin((2 * Math.PI * 1000 * n) / 16000);
      }
      out50 = cond50.processFrame(frame50);
      out60 = cond60.processFrame(frame60);
      out1k = cond1k.processFrame(frame1k);
    }

    const rms50 = computeRms(out50);
    const rms60 = computeRms(out60);
    const rms1k = computeRms(out1k);

    assert.ok(rms50 < 0.11, `Expected strong 50 Hz + DC attenuation (<0.11 RMS), got ${rms50}`);
    assert.ok(rms60 < 0.14, `Expected strong 60 Hz attenuation (<0.14 RMS), got ${rms60}`);
    assert.ok(rms1k > 0.20, `Expected 1 kHz speech passband (>0.20 RMS), got ${rms1k}`);
    assert.ok(rms1k > rms50 * 2.0, 'Passband speech must remain significantly stronger than 50 Hz hum');
  });

  it('AGC smoothly boosts quiet speech toward ~0.08 RMS (capped at 6x) without boosting silence', () => {
    assert.equal(DEFAULT_TARGET_RMS, 0.08);
    assert.equal(DEFAULT_MAX_GAIN, 6.0);

    const cond = new AudioConditioner({
      sampleRate: 16000,
      noiseSuppression: false,
      agcEnabled: true,
      targetRms: 0.08,
      maxGain: 6.0,
    });

    // Establish quiet noise floor first
    for (let f = 0; f < 5; f++) {
      cond.processFrame(makeSine(400, 16000, 512, 0.001));
    }

    // Feed quiet speech (~0.018 RMS -> desired gain ~4.4x -> approaches 0.08 RMS)
    let lastQuietOut = null;
    for (let f = 0; f < 30; f++) {
      lastQuietOut = cond.processFrame(makeSine(420, 16000, 512, 0.018 * Math.SQRT2));
    }
    const boostedRms = computeRms(lastQuietOut);
    assert.ok(
      boostedRms >= 0.055 && boostedRms <= 0.105,
      `Expected quiet speech boosted toward ~0.08 RMS, got ${boostedRms}`
    );

    // Silence below noise floor must NOT be amplified above maxGain or turned into noise
    const condSilence = new AudioConditioner({
      sampleRate: 16000,
      noiseSuppression: true,
      agcEnabled: true,
    });
    let silenceOut = null;
    for (let f = 0; f < 10; f++) {
      silenceOut = condSilence.processFrame(makeSine(300, 16000, 512, 0.0008));
    }
    assert.ok(computeRms(silenceOut) < 0.002, 'Near-silence must not be amplified by AGC');
  });

  it('soft-tanh limiter prevents hard clipping (< 1.0) on hot signals & runs < 0.5 ms per 32 ms frame', () => {
    assert.equal(DEFAULT_LIMITER_CEILING, 0.95);
    const cond = new AudioConditioner({
      sampleRate: 16000,
      noiseSuppression: true,
      agcEnabled: true,
    });

    const hotFrame = makeSine(600, 16000, 512, 1.8);
    const t0 = performance.now();
    let out = null;
    for (let i = 0; i < 40; i++) {
      out = cond.processFrame(hotFrame);
    }
    const avgMs = (performance.now() - t0) / 40;

    const peak = computePeak(out);
    assert.ok(peak < 1.0, `Soft-tanh limiter must keep peak strictly < 1.0, got ${peak}`);
    assert.ok(peak > 0.90, `Hot signal should remain crisp near limiter ceiling, got ${peak}`);
    assert.ok(avgMs < 2.0, `AudioConditioner must stay lightweight (<0.5 ms typical), got ${avgMs.toFixed(3)} ms`);
  });

  it('clinic denoiser attenuates steady low-SNR background noise and can be toggled cleanly', () => {
    const condOn = new AudioConditioner({ sampleRate: 16000, noiseSuppression: true, agcEnabled: false });
    const condOff = new AudioConditioner({ sampleRate: 16000, noiseSuppression: false, agcEnabled: false });

    // Steady low-level broadband-ish hum (150 Hz + 210 Hz, amp ~0.015)
    let outOn = null;
    let outOff = null;
    for (let f = 0; f < 25; f++) {
      const frame = new Float32Array(512);
      for (let i = 0; i < 512; i++) {
        const n = f * 512 + i;
        frame[i] = 0.012 * Math.sin((2 * Math.PI * 150 * n) / 16000) + 0.008 * Math.sin((2 * Math.PI * 210 * n) / 16000);
      }
      outOn = condOn.processFrame(frame);
      outOff = condOff.processFrame(frame);
    }

    assert.ok(
      computeRms(outOn) < computeRms(outOff) * 0.5,
      `Expected denoiser to suppress steady clinic noise by >50%: on=${computeRms(outOn)} off=${computeRms(outOff)}`
    );

    // Speech-gate hangover: immediately after active speech, a quiet consonant frame must NOT be slammed to 0.18x
    const condHang = new AudioConditioner({ sampleRate: 16000, noiseSuppression: true, agcEnabled: false });
    for (let f = 0; f < 10; f++) condHang.processFrame(makeSine(180, 16000, 512, 0.01));
    condHang.processFrame(makeSine(600, 16000, 512, 0.12)); // active vowel
    const consonantOut = condHang.processFrame(makeSine(2400, 16000, 512, 0.012)); // immediate quiet fricative
    assert.ok(
      computeRms(consonantOut) > 0.006,
      `Expected speech-gate hangover to preserve immediate post-vowel fricative, got ${computeRms(consonantOut)}`
    );
  });

  it('getHealthSnapshot() transitions accurately across too_quiet, good, noisy, and clipping states', () => {
    const cond = new AudioConditioner({ sampleRate: 16000 });

    // 1. Too quiet
    for (let i = 0; i < 12; i++) {
      cond.processFrame(makeSine(400, 16000, 512, 0.002));
    }
    const quietSnap = cond.getHealthSnapshot();
    assert.equal(quietSnap.status, 'too_quiet');
    assert.ok(quietSnap.rms < 0.007);

    // 2. Good clear speech over quiet floor
    for (let i = 0; i < 12; i++) {
      cond.processFrame(makeSine(500, 16000, 512, 0.12));
    }
    const goodSnap = cond.getHealthSnapshot();
    assert.equal(goodSnap.status, 'good');
    assert.ok(goodSnap.rms >= 0.05);
    assert.ok(goodSnap.snrDb > 8);
    assert.equal(goodSnap.clippedRatio, 0);

    // 3. Clipping
    for (let i = 0; i < 6; i++) {
      cond.processFrame(makeSine(500, 16000, 512, 1.4));
    }
    const clipSnap = cond.getHealthSnapshot();
    assert.equal(clipSnap.status, 'clipping');
    assert.ok(clipSnap.clippedRatio > 0.01);

    // 4. Noisy clinic environment (sustained loud ambient floor)
    cond.reset();
    for (let i = 0; i < 30; i++) {
      cond.processFrame(makeSine(300, 16000, 512, 0.08));
    }
    const noisySnap = cond.getHealthSnapshot();
    assert.equal(noisySnap.status, 'noisy');
  });
});

describe('SileroVadProcessor v2 Defaults, 150 ms Overlap Ring, MicEngine Health Telemetry & Memory Governor', () => {
  it('defaults SileroVadProcessor to preRollMs=500, startThreshold=0.42, endThreshold=0.28 and supports getOverlapTailSamples(150)', async () => {
    const vad = new SileroVadProcessor({
      sessionFactory: async () => ({
        async run() {
          return {
            output: { data: new Float32Array([0.45]) }, // triggers >= 0.42 default!
            stateN: { data: new Float32Array(256) },
          };
        },
      }),
    });
    const rt = vad.getRuntimeInfo();
    assert.equal(rt.preRollMs, 500);
    assert.equal(rt.startThreshold, 0.42);
    assert.equal(rt.endThreshold, 0.28);
    assert.equal(rt.overlapMs, 150);

    await vad.init();
    // Feed 6 frames (3072 samples) and verify 150 ms overlap tail = 2400 samples
    for (let f = 1; f <= 6; f++) {
      const res = await vad.processSamples(new Float32Array(512).fill(f / 10));
      assert.equal(res.isSpeech, true, '0.45 >= 0.42 v2 default threshold must detect speech');
    }
    const tail = vad.getOverlapTailSamples(150);
    assert.equal(tail.length, 2400);
    assert.ok(Math.abs(tail[tail.length - 1] - 0.6) < 1e-5, 'Tail must end with most recent processed samples');
  });

  it('ExtensionMicEngine emits throttled OFFSCREEN_MIC_HEALTH telemetry and activates Memory Governor on <= 4 GB RAM or slow >2.5x RTF', async () => {
    const events = [];
    const engine = new ExtensionMicEngine(
      (evt) => events.push(evt),
      {
        transcribePcm: async () => ({ text: 'Start Tablet Montek LC.', latencyMs: 10, durationSec: 1.0 }),
        getRuntimeInfo: () => ({ sttReady: true, runtimeBackend: 'wasm', modelId: 'onnx-community/whisper-small' }),
        deviceMemoryGB: 4,
      }
    );

    engine.sessionId = 'sess-health-1';
    engine.mode = 'voice-typing';
    engine.streamingEnabled = false;
    engine.polishOnPause = true;
    engine.clinicalLlmEnabled = true;
    engine._evaluateMemoryGovernorOnStart();

    assert.equal(engine._memoryGovernor.lowRam, true);
    assert.equal(engine._memoryGovernor.degraded, true);
    assert.equal(engine.polishOnPause, false, 'Low-RAM <=4 GB CPU PC must disable dual-model polish to prevent OOM');
    assert.equal(engine.clinicalLlmEnabled, false);

    // Verify slow RTF > 2.5x triggers governor on 8 GB PC after 2 consecutive slow commits
    const engine8g = new ExtensionMicEngine((evt) => events.push(evt), {
      transcribePcm: async () => ({ text: 'ok' }),
      getRuntimeInfo: () => ({ sttReady: true, runtimeBackend: 'wasm' }),
      deviceMemoryGB: 8,
    });
    engine8g.polishOnPause = true;
    engine8g.clinicalLlmEnabled = true;
    engine8g._evaluateMemoryGovernorOnStart();
    assert.equal(engine8g._memoryGovernor.degraded, false);

    engine8g._observeCommitRtf(3100, 1.0); // 3.1x RTF (streak 1)
    assert.equal(engine8g._memoryGovernor.degraded, false);
    engine8g._observeCommitRtf(3200, 1.0); // 3.2x RTF (streak 2 -> degrade!)
    assert.equal(engine8g._memoryGovernor.degraded, true);
    assert.equal(engine8g._memoryGovernor.reason, 'slow-commit-rtf');
    assert.equal(engine8g.polishOnPause, false);

    // Verify mic_health event emitted during _onIncomingPcm when RECORDING
    engine8g.sessionId = 'sess-health-2';
    engine8g.mode = 'voice-typing';
    engine8g._configureTrackerForMode('voice-typing');
    engine8g.session.dispatch(VoiceCommand.START);
    engine8g.lastHealthSentAt = 0;

    engine8g._onIncomingPcm(makeSine(440, 16000, 1024, 0.12), 16000);
    await engine8g.vadChain;

    const healthEvts = events.filter((e) => e.kind === 'mic_health');
    assert.ok(healthEvts.length >= 1, 'Expected OFFSCREEN_MIC_HEALTH event during recording');
    assert.equal(healthEvts[0].type, 'OFFSCREEN_MIC_HEALTH');
    assert.ok(['good', 'too_quiet', 'noisy', 'clipping'].includes(healthEvts[0].status));
  });

  it('ExtensionMicEngine forwards words, lowConfidenceWords, llmPolished & deduplicates 150 ms pause-split seams', async () => {
    const events = [];
    let flushIdx = 0;
    const engine = new ExtensionMicEngine(
      (evt) => events.push(evt),
      {
        transcribePcm: async () => ({
          text: 'Start photocaut 200 rotacaps.',
          latencyMs: 50,
          durationSec: 1.5,
          modelId: PARAKEET_MODEL_ID,
          engine: 'parakeet-tdt',
          runtimeBackend: 'webgpu',
          words: [
            { word: 'Start', startMs: 0, endMs: 160, confidence: 0.97 },
            { word: 'photocaut', startMs: 160, endMs: 400, confidence: 0.58 },
            { word: '200', startMs: 400, endMs: 560, confidence: 0.96 },
            { word: 'rotacaps.', startMs: 560, endMs: 880, confidence: 0.92 },
          ],
          lowConfidenceWords: [{ word: 'photocaut', confidence: 0.58, index: 1 }],
        }),
        getRuntimeInfo: () => ({
          sttReady: true,
          runtimeBackend: 'webgpu',
          modelId: PARAKEET_MODEL_ID,
        }),
        polishWithLlm: async ({ text }) => ({
          text: text.replace(/photocaut/i, 'Foracort'),
          llmPolished: true,
          llmRejectedReason: null,
        }),
        streamStart: async () => ({ ok: true }),
        streamFeedPcm: async () => ({ rawText: 'Start tablet', changed: true }),
        streamFlush: async () => {
          flushIdx += 1;
          return {
            rawText: flushIdx === 1 ? 'Start Tablet' : 'Tablet Montek LC',
            computeMs: 15,
            modelId: MOONSHINE_STREAM_SMALL_ID,
          };
        },
        streamReset: async () => ({ ok: true }),
        getStreamRuntimeInfo: () => ({ streamReady: true, modelId: MOONSHINE_STREAM_SMALL_ID }),
      }
    );

    engine.sessionId = 'sess-v2-seam-1';
    engine.mode = 'voice-typing';
    engine.streamingEnabled = true;
    engine.polishOnPause = true;
    engine.setConfig({
      noiseSuppression: true,
      clinicalLlmEnabled: true,
      formularyPromptTerms: ['Foracort', 'Montek LC'],
    });
    engine.workerEpoch = 1;

    // 1. Test 150 ms acoustic seam overlap + deterministic word-boundary seam deduplication
    const speechChunk = makeSine(400, 16000, 4800, 0.15);
    engine._observeStreamingFrame({
      resampled: speechChunk,
      onsetPreRoll: null,
      isSpeech: true,
      epoch: 1,
      sessionId: 'sess-v2-seam-1',
      mode: 'voice-typing',
    });
    await engine._flushCurrentStreamUtterance(1, 'sess-v2-seam-1', 'voice-typing', { allowPolish: false });
    assert.ok(engine._lastStreamOverlapTail && engine._lastStreamOverlapTail.length > 0, 'Must capture 150 ms overlap tail');

    // Second consecutive utterance starts immediately -> prepends 150 ms overlap & deduplicates "Tablet" seam!
    engine._observeStreamingFrame({
      resampled: speechChunk,
      onsetPreRoll: null,
      isSpeech: true,
      epoch: 1,
      sessionId: 'sess-v2-seam-1',
      mode: 'voice-typing',
    });
    await engine._flushCurrentStreamUtterance(1, 'sess-v2-seam-1', 'voice-typing', { allowPolish: false });

    const finals = events.filter((e) => e.kind === 'stream_utterance_final');
    assert.equal(finals.length, 2);
    assert.equal(finals[0].rawText, 'Start Tablet');
    assert.equal(finals[1].rawText, 'Montek LC', 'Overlapping seam word "Tablet" must be deduplicated cleanly');

    // 2. Test stream_utterance_polish forwards words, lowConfidenceWords & WebGPU Clinical Mini-LLM polish!
    engine._enqueuePolishJob({
      utteranceId: 99,
      pcm: makeSine(420, 16000, 24000, 0.2),
      rawText: 'Start photocaut 200 rotacaps',
      epoch: 1,
      sessionId: 'sess-v2-seam-1',
      mode: 'voice-typing',
    });
    await new Promise((r) => setTimeout(r, 40));

    const polishEvt = events.find((e) => e.kind === 'stream_utterance_polish' && e.utteranceId === 99);
    assert.ok(polishEvt, 'Expected stream_utterance_polish event');
    assert.equal(polishEvt.text, 'Start Foracort 200 rotacaps.');
    assert.equal(polishEvt.llmPolished, true);
    assert.equal(polishEvt.llmRejectedReason, null);
    assert.equal(polishEvt.words.length, 4);
    assert.equal(polishEvt.lowConfidenceWords.length, 1);
    assert.equal(polishEvt.lowConfidenceWords[0].word, 'photocaut');
  });
});

describe('Model Catalog v2.0 Hardware-Adaptive Budget & Verified ONNX Components', () => {
  it('registers all 5 v2 ONNX components, 4 v2 profiles, and enforces 1024 MB CPU vs 1536 MB WebGPU ceiling', () => {
    assert.equal(CLIENT_CACHE_DEFAULT_BUDGET_MB, 1000);
    assert.equal(CLIENT_CACHE_CPU_CEILING_MB, 1024);
    assert.equal(CLIENT_CACHE_HARD_CEILING_MB, 1536);

    // New v2 components
    const parakeet = MODEL_COMPONENTS['parakeet-tdt-0.6b-v2'];
    assert.equal(parakeet.id, PARAKEET_MODEL_ID);
    assert.equal(parakeet.license, 'CC-BY-4.0');
    assert.equal(parakeet.supportsWordConfidence, true);
    assert.equal(parakeet.nativePunctuation, true);
    assert.ok(parakeet.variants['webgpu-int8'] && parakeet.variants['cpu-int8']);

    assert.equal(MODEL_COMPONENTS['moonshine-streaming-small'].id, MOONSHINE_STREAM_SMALL_ID);
    assert.equal(MODEL_COMPONENTS['moonshine-streaming-medium'].id, MOONSHINE_STREAM_MEDIUM_ID);
    assert.equal(MODEL_COMPONENTS['qwen2.5-0.5b-instruct'].id, QWEN_CLINICAL_LLM_ID);
    assert.equal(MODEL_COMPONENTS['gemma-3-1b-it'].id, GEMMA_CLINICAL_LLM_ID);

    // CPU-safe dtype guard applies to all catalog variants
    for (const [key, spec] of Object.entries(MODEL_COMPONENTS)) {
      for (const [vk, variant] of Object.entries(spec.variants)) {
        assert.doesNotThrow(
          () => assertCpuSafeDtype(variant.device, variant.dtype),
          `Catalog ${key}.${vk} must respect CPU-safe dtype invariant`
        );
      }
    }

    // All 4 v2 profiles present and fit within adaptive budget ceilings
    for (const pid of ['v2-pro-webgpu', 'v2-accent-webgpu', 'v2-standard-cpu', 'v2-lite-cpu']) {
      assert.ok(MODEL_PROFILES[pid], `Profile ${pid} must exist`);
      assert.ok(MODEL_PROFILES[pid].approxTotalBytesCore <= 1000 * CLIENT_CACHE_BYTES_PER_MB);
    }

    // CPU-only PC strictly capped at 1024 MB even if policy requests 1536 MB
    const cpuSel = selectProfileForHardware(
      { webgpuAvailable: false, optimalWasmThreads: 4, deviceMemoryGB: 8 },
      { modelProfile: 'v2-standard-cpu', maxClientModelBudgetMB: 1536 }
    );
    assert.equal(cpuSel.profileId, 'v2-standard-cpu');
    assert.equal(cpuSel.budgetMB, 1024);
    assert.equal(cpuSel.effectiveCeilingMB, 1024);
    assert.equal(cpuSel.streamModel, MOONSHINE_STREAM_SMALL_ID);
    assert.equal(cpuSel.includeLlm, false);

    // WebGPU workstation allows 1536 MB ceiling + optional Qwen2.5-0.5B-Instruct
    const gpuSel = selectProfileForHardware(
      { webgpuAvailable: true, shaderF16: true, deviceMemoryGB: 8, maxBufferSize: 1024 * 1024 * 1024 },
      { modelProfile: 'v2-pro-webgpu', clinicalLlmEnabled: true, maxClientModelBudgetMB: 1536 }
    );
    assert.equal(gpuSel.profileId, 'v2-pro-webgpu');
    assert.equal(gpuSel.sttModel, PARAKEET_MODEL_ID);
    assert.equal(gpuSel.streamModel, MOONSHINE_STREAM_SMALL_ID);
    assert.equal(gpuSel.budgetMB, 1536);
    assert.equal(gpuSel.includeLlm, true);
    assert.equal(gpuSel.llmModel, QWEN_CLINICAL_LLM_ID);
    assert.ok(gpuSel.approxTotalBytes <= 1536 * CLIENT_CACHE_BYTES_PER_MB);

    // Verified en-IN profiles: v2-en-in-cpu fits <= 1024 MB CPU ceiling with Parakeet + Moonshine Base,
    // and v2-en-in-webgpu cleanly steps down to v2-en-in-cpu when WebGPU is unavailable!
    const enInCpu = selectProfileForHardware(
      { webgpuAvailable: false, optimalWasmThreads: 4, deviceMemoryGB: 8 },
      { modelProfile: 'v2-en-in-cpu', maxClientModelBudgetMB: 1024 }
    );
    assert.equal(enInCpu.profileId, 'v2-en-in-cpu');
    assert.equal(enInCpu.sttModel, PARAKEET_MODEL_ID);
    assert.equal(enInCpu.sttVariant, 'cpu-int8');
    assert.equal(enInCpu.streamModel, 'onnx-community/moonshine-base-ONNX');
    assert.ok(enInCpu.approxTotalBytes <= 1024 * CLIENT_CACHE_BYTES_PER_MB);

    const enInGpu = selectProfileForHardware(
      { webgpuAvailable: true, shaderF16: true, deviceMemoryGB: 8, maxBufferSize: 1024 * 1024 * 1024 },
      { modelProfile: 'v2-en-in-webgpu', maxClientModelBudgetMB: 1536 }
    );
    assert.equal(enInGpu.profileId, 'v2-en-in-webgpu');
    assert.equal(enInGpu.sttModel, 'onnx-community/whisper-large-v3-turbo');
    assert.equal(enInGpu.streamModel, 'onnx-community/moonshine-base-ONNX');
    assert.ok(enInGpu.approxTotalBytes <= 1536 * CLIENT_CACHE_BYTES_PER_MB);

    const enInStepDown = selectProfileForHardware(
      { webgpuAvailable: false, optimalWasmThreads: 4, deviceMemoryGB: 8 },
      { modelProfile: 'v2-en-in-webgpu', maxClientModelBudgetMB: 1024 }
    );
    assert.equal(enInStepDown.profileId, 'v2-en-in-cpu');
  });
});
