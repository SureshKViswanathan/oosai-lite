import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ExtensionMicEngine,
  DEFAULT_CHUNK_TIMEOUT_WASM_MS,
  DEFAULT_CHUNK_TIMEOUT_WEBGPU_MS,
  classifySttError,
} from '../../extension/src/offscreen/micEngine.js';
import {
  WEBGPU_SANITY_PROBE_MAX_MS,
  disposeSttPipeline,
  getSttRuntimeInfo,
  initWasmStt,
  runWebGpuSanityProbe,
} from '../../extension/src/wasm/sttEngine.js';
import { handleMessage as handleSttWorkerMessage } from '../../extension/src/workers/sttWorker.js';
import {
  buildAdapterLabel,
  detectLikelyIntegratedGpu,
  isAdapterMarkedWebGpuTooSlow,
  probeClientHardware,
} from '../../extension/src/common/hardwareProbe.js';
import {
  clearWebGpuTooSlow,
  isWebGpuTooSlowForHardware,
  loadEffectiveConfig,
  recordWebGpuTooSlow,
  resetPreconfiguredCacheForTesting,
  resolveEffectiveSttModel,
  saveManualItSetup,
  saveUserPrefs,
} from '../../extension/src/common/policyConfig.js';
import {
  _configureOffscreenForTesting,
  _resetOffscreenStateForTesting,
  handleOffscreenControlMessage,
  micEngine as offscreenMicEngine,
} from '../../extension/src/offscreen/offscreen.js';
import { RecordingState, VoiceCommand } from '../../shared/voiceCommands.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');

function makeSpeechFrame(samples, amp = 0.25, freqHz = 320) {
  const out = new Float32Array(samples);
  for (let i = 0; i < samples; i++) {
    out[i] = amp * Math.sin((2 * Math.PI * freqHz * i) / 16000);
  }
  return out;
}

function mockBrowserEnv({ managed = {}, local = {}, preconfigured = null, runtimeMessages = [] } = {}) {
  const origFetch = globalThis.fetch;
  globalThis.browser = {
    runtime: {
      id: 'test-oosai-ext',
      getURL: (p) => `chrome-extension://test-oosai-ext/${String(p || '').replace(/^\/+/, '')}`,
      sendMessage: async (msg) => {
        runtimeMessages.push(msg);
        return { ok: true };
      },
    },
    storage: {
      managed: {
        get: async () => ({ ...managed }),
      },
      local: {
        get: async (keys) => {
          if (keys === null || keys === undefined) return { ...local };
          const arr = Array.isArray(keys) ? keys : [keys];
          const out = {};
          for (const k of arr) {
            if (k in local) out[k] = local[k];
          }
          return out;
        },
        set: async (items) => {
          Object.assign(local, items);
        },
      },
    },
  };
  delete globalThis.chrome;

  if (preconfigured !== null) {
    globalThis.fetch = async (url, ...rest) => {
      if (String(url).endsWith('/preconfigured-policy.json')) {
        return new Response(JSON.stringify(preconfigured), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return origFetch(url, ...rest);
    };
  }

  return () => {
    globalThis.fetch = origFetch;
  };
}

class FakeSttWorker {
  constructor(handler) {
    this.handler = handler;
    this.listeners = new Map();
    this.terminated = false;
    this.received = [];
  }

  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }

  emit(type, payload) {
    for (const fn of this.listeners.get(type) || []) {
      fn(payload);
    }
  }

  postMessage(msg) {
    if (this.terminated) return;
    this.received.push(msg);
    Promise.resolve()
      .then(() => this.handler(msg, this))
      .then(
        (result) => {
          if (this.terminated || result === '__HANG__') return;
          this.emit('message', { data: { id: msg.id, ok: true, result } });
        },
        (err) => {
          if (this.terminated) return;
          this.emit('message', {
            data: {
              id: msg.id,
              ok: false,
              error: err?.message || String(err),
              code: err?.code || err?.name || 'WORKER_ERROR',
            },
          });
        }
      );
  }

  terminate() {
    this.terminated = true;
  }
}

describe('Workstream 1: Live Mic Reliability, Faster Streaming & Structured Error/Lifecycle Events', () => {
  afterEach(async () => {
    delete globalThis.browser;
    delete globalThis.chrome;
    resetPreconfiguredCacheForTesting();
    _resetOffscreenStateForTesting();
    _configureOffscreenForTesting({ workerFactory: null });
    await disposeSttPipeline().catch(() => {});
  });

  it('tightens voice-typing & dictation-panel progressive tracker thresholds while keeping smart-fill unchanged', () => {
    const engine = new ExtensionMicEngine(() => {}, {
      transcribePcm: async () => ({ text: 'ok' }),
      getRuntimeInfo: () => ({ runtimeBackend: 'wasm', sttThreads: 4 }),
    });

    for (const mode of ['voice-typing', 'dictation-panel']) {
      engine._configureTrackerForMode(mode);
      const t = engine.progressiveTracker;
      assert.equal(t.minSegmentSamples, Math.round(0.65 * 16000), `${mode} minSegmentMs must be 650ms`);
      assert.equal(t.minSpeechSamples, Math.round(0.24 * 16000), `${mode} minSpeechMs must be 240ms`);
      assert.equal(t.silenceSplitSamples, Math.round(0.18 * 16000), `${mode} silenceSplitMs must be 180ms`);
      assert.equal(t.maxSegmentSamples, Math.round(5.5 * 16000), `${mode} maxSegmentMs must be 5500ms`);
      assert.equal(t.hardMaxSamples, Math.round(7.5 * 16000), `${mode} hardMaxMs must be 7500ms`);
      assert.equal(t.splitOverlapSamples, Math.round(0.18 * 16000), `${mode} splitOverlapMs must be 180ms`);

      // Verify continuous speech flushes well before 8 seconds (<= 7.5s hardMaxMs)
      const frame = makeSpeechFrame(1600, 0.25); // 100ms
      let emitted = null;
      for (let i = 0; i < 80; i++) {
        const ref = engine.audioTimeline.appendFrame(frame);
        const job = t.observeFrame(ref, frame.length, true);
        if (job) {
          emitted = { job, ms: (i + 1) * 100 };
          break;
        }
      }
      assert.ok(emitted, `${mode} continuous speech must flush automatically`);
      assert.ok(emitted.ms <= 7500, `Expected <= 7500ms flush, got ${emitted.ms}ms`);
    }

    // Smart-fill retains longer clinical segment coalescing
    engine._configureTrackerForMode('smart-fill');
    assert.equal(engine.progressiveTracker.maxSegmentSamples, Math.round(16 * 16000));
    assert.equal(engine.progressiveTracker.hardMaxSamples, Math.round(20 * 16000));
  });

  it('never silently swallows progressive STT errors, emits chunk_transcribing + stt_error, and recovers for next chunk', async () => {
    const events = [];
    let callCount = 0;
    const engine = new ExtensionMicEngine(
      (evt) => events.push(evt),
      {
        transcribePcm: async () => {
          callCount += 1;
          if (callCount === 1) {
            throw new Error('Failed to fetch model file: HTTP 404 Not Found');
          }
          return {
            text: 'Bilateral pleural effusion noted.',
            latencyMs: 120,
            durationSec: 1.2,
            modelId: 'onnx-community/whisper-small',
            engine: 'whisper-small-wasm',
            runtimeBackend: 'wasm',
            sttThreads: 4,
          };
        },
        getRuntimeInfo: () => ({
          sttReady: true,
          modelId: 'onnx-community/whisper-small',
          runtimeBackend: 'wasm',
          sttThreads: 4,
        }),
      }
    );

    engine.sessionId = 'live-err-1';
    engine.mode = 'voice-typing';
    engine.modelId = 'onnx-community/whisper-small';
    engine._configureTrackerForMode('voice-typing');
    engine.session.dispatch(VoiceCommand.START);

    // Emit chunk 1 (will fail with 404)
    const speech = makeSpeechFrame(1600, 0.25); // 100ms
    const silence = new Float32Array(1600);
    let job1 = null;
    for (let i = 0; i < 6; i++) {
      const ref = engine.audioTimeline.appendFrame(speech);
      engine.progressiveTracker.observeFrame(ref, speech.length, true);
    }
    for (let i = 0; i < 3; i++) {
      const ref = engine.audioTimeline.appendFrame(silence);
      const j = engine.progressiveTracker.observeFrame(ref, silence.length, false);
      if (j) job1 = j;
    }
    assert.ok(job1, 'Expected progressive chunk 1 to trigger after 600ms speech + 200ms silence');

    await engine._processProgressive({
      ...job1,
      workerEpoch: engine.workerEpoch,
      sessionId: engine.sessionId,
      mode: 'voice-typing',
    });

    const errEvt = events.find((e) => e.kind === 'stt_error');
    assert.ok(errEvt, 'Failed progressive STT MUST emit structured stt_error instead of swallowing');
    assert.equal(errEvt.sessionId, 'live-err-1');
    assert.equal(errEvt.code, 'MODEL_NOT_FOUND');
    assert.match(errEvt.error, /404/);
    assert.equal(errEvt.modelId, 'onnx-community/whisper-small');

    const transcribingEvents = events.filter((e) => e.kind === 'chunk_transcribing');
    assert.deepEqual(
      transcribingEvents.map((e) => e.active),
      [true, false],
      'chunk_transcribing must toggle true -> false even when decode fails'
    );

    // Emit chunk 2 -> engine must recover cleanly and stream live transcript_chunk + stt_ready
    let job2 = null;
    for (let i = 0; i < 6; i++) {
      const ref = engine.audioTimeline.appendFrame(speech);
      engine.progressiveTracker.observeFrame(ref, speech.length, true);
    }
    for (let i = 0; i < 3; i++) {
      const ref = engine.audioTimeline.appendFrame(silence);
      const j = engine.progressiveTracker.observeFrame(ref, silence.length, false);
      if (j) job2 = j;
    }
    assert.ok(job2);

    await engine._processProgressive({
      ...job2,
      workerEpoch: engine.workerEpoch,
      sessionId: engine.sessionId,
      mode: 'voice-typing',
    });

    const chunkEvt = events.find((e) => e.kind === 'transcript_chunk');
    assert.ok(chunkEvt, 'Subsequent chunk after recoverable error must still stream');
    assert.equal(chunkEvt.text, 'Bilateral pleural effusion noted.');
    const readyEvt = events.find((e) => e.kind === 'stt_ready');
    assert.ok(readyEvt, 'Successful STT should emit stt_ready if not yet emitted for session');
    assert.equal(readyEvt.runtimeBackend, 'wasm');
    assert.equal(readyEvt.sttThreads, 4);
  });

  it('enforces per-chunk decode timeout (25s WASM / 15s WebGPU defaults), triggers recovery hook, emits stt_error, and recovers', async () => {
    // Verify default timeout thresholds
    let activeBackend = 'wasm';
    const defaultEngine = new ExtensionMicEngine(() => {}, {
      transcribePcm: async () => ({ text: '' }),
      getRuntimeInfo: () => ({ runtimeBackend: activeBackend, sttThreads: 1 }),
    });
    assert.equal(DEFAULT_CHUNK_TIMEOUT_WASM_MS, 25_000);
    assert.equal(DEFAULT_CHUNK_TIMEOUT_WEBGPU_MS, 15_000);
    assert.equal(defaultEngine._getChunkTimeoutMs('wasm'), 25_000);
    assert.equal(defaultEngine._getChunkTimeoutMs('webgpu'), 15_000);

    // Exercise timeout recovery with fast 40ms WebGPU timeout
    const events = [];
    const timeoutRecoveries = [];
    let callNum = 0;
    const engine = new ExtensionMicEngine(
      (evt) => events.push(evt),
      {
        chunkTimeoutWebGpuMs: 40,
        chunkTimeoutWasmMs: 60,
        onTranscribeTimeout: async (info) => {
          timeoutRecoveries.push(info);
        },
        transcribePcm: async () => {
          callNum += 1;
          if (callNum === 1) {
            // Hang indefinitely (simulates wedged GPU/WASM worker)
            return new Promise(() => {});
          }
          return {
            text: 'Recovered after timeout.',
            latencyMs: 15,
            durationSec: 0.8,
            modelId: 'onnx-community/whisper-small',
            runtimeBackend: 'wasm',
            sttThreads: 4,
          };
        },
        getRuntimeInfo: () => ({
          runtimeBackend: callNum <= 1 ? 'webgpu' : 'wasm',
          sttThreads: 4,
        }),
      }
    );

    engine.sessionId = 'timeout-sess-1';
    engine.mode = 'dictation-panel';
    engine.modelId = 'onnx-community/whisper-large-v3-turbo';
    engine._configureTrackerForMode('dictation-panel');
    engine.session.dispatch(VoiceCommand.START);

    const speech = makeSpeechFrame(1600, 0.25);
    const silence = new Float32Array(1600);
    let job1 = null;
    for (let i = 0; i < 6; i++) {
      const ref = engine.audioTimeline.appendFrame(speech);
      engine.progressiveTracker.observeFrame(ref, speech.length, true);
    }
    for (let i = 0; i < 3; i++) {
      const ref = engine.audioTimeline.appendFrame(silence);
      const j = engine.progressiveTracker.observeFrame(ref, silence.length, false);
      if (j) job1 = j;
    }

    await engine._processProgressive({
      ...job1,
      workerEpoch: engine.workerEpoch,
      sessionId: engine.sessionId,
      mode: 'dictation-panel',
    });

    assert.equal(timeoutRecoveries.length, 1, 'onTranscribeTimeout must run to reset wedged worker');
    assert.equal(timeoutRecoveries[0].runtimeBackend, 'webgpu');
    assert.equal(timeoutRecoveries[0].timeoutMs, 40);

    const timeoutErr = events.find((e) => e.kind === 'stt_error');
    assert.ok(timeoutErr);
    assert.equal(timeoutErr.code, 'STT_CHUNK_TIMEOUT');
    assert.match(timeoutErr.error, /timed out/i);

    const indicators = events.filter((e) => e.kind === 'chunk_transcribing').map((e) => e.active);
    assert.deepEqual(indicators, [true, false]);

    // Subsequent chunk succeeds cleanly
    let job2 = null;
    for (let i = 0; i < 6; i++) {
      const ref = engine.audioTimeline.appendFrame(speech);
      engine.progressiveTracker.observeFrame(ref, speech.length, true);
    }
    for (let i = 0; i < 3; i++) {
      const ref = engine.audioTimeline.appendFrame(silence);
      const j = engine.progressiveTracker.observeFrame(ref, silence.length, false);
      if (j) job2 = j;
    }
    await engine._processProgressive({
      ...job2,
      workerEpoch: engine.workerEpoch,
      sessionId: engine.sessionId,
      mode: 'dictation-panel',
    });
    assert.ok(events.some((e) => e.kind === 'transcript_chunk' && e.text === 'Recovered after timeout.'));
  });

  it('preserves exact error strings on micEngine.stop() and OFFSCREEN_MIC_STOP when tail STT fails', async () => {
    const runtimeMessages = [];
    const restoreFetch = mockBrowserEnv({ runtimeMessages });

    try {
      const fakeWorker = new FakeSttWorker((msg) => {
        if (msg.op === 'INIT') {
          return {
            sttReady: true,
            modelId: msg.payload.modelId,
            variantKey: 'cpu-q8',
            runtimeBackend: 'wasm',
            sttThreads: 4,
            degradedFromWebGpu: false,
            degradedReason: null,
          };
        }
        if (msg.op === 'TRANSCRIBE') {
          const err = new Error('Server unreachable while fetching manifest.json (ECONNREFUSED)');
          err.code = 'SERVER_UNREACHABLE';
          throw err;
        }
        return {};
      });

      _resetOffscreenStateForTesting();
      _configureOffscreenForTesting({ workerFactory: () => fakeWorker, warmupDeferMs: 5 });

      const origOpen = offscreenMicEngine._openMicStream;
      const origClose = offscreenMicEngine._closeMicStream;
      const origVadInit = offscreenMicEngine.sileroVad.init;
      offscreenMicEngine._openMicStream = async () => ({ ok: true, captureMode: 'mock-worklet' });
      offscreenMicEngine._closeMicStream = () => {};
      offscreenMicEngine.sileroVad.init = async () => {};

      try {
        const startRes = await handleOffscreenControlMessage({
          type: 'OFFSCREEN_MIC_START',
          sessionId: 'stop-err-1',
          mode: 'voice-typing',
          backendUrl: 'http://127.0.0.1:8787',
          modelId: 'onnx-community/whisper-small',
        });
        assert.equal(startRes.ok, true);

        // Append 0.5s of speech tail so stop() invokes tail STT
        offscreenMicEngine.audioTimeline.appendFrame(makeSpeechFrame(8000, 0.25));

        const stopRes = await handleOffscreenControlMessage({
          type: 'OFFSCREEN_MIC_STOP',
          emitResultEvent: false,
        });
        assert.equal(stopRes.ok, false, 'OFFSCREEN_MIC_STOP must return ok:false when tail STT fails');
        assert.equal(stopRes.code, 'SERVER_UNREACHABLE');
        assert.match(stopRes.error, /ECONNREFUSED/);
        assert.equal(offscreenMicEngine.sessionId, null, 'Session must clean up even after tail STT failure');
        assert.equal(offscreenMicEngine.session.state, RecordingState.IDLE);

        const micErrorEvt = runtimeMessages.find(
          (m) => m.type === 'OFFSCREEN_MIC_EVENT' && m.event?.kind === 'stt_error'
        );
        assert.ok(micErrorEvt, 'Tail STT failure must also emit stt_error via OFFSCREEN_MIC_EVENT');
        assert.equal(micErrorEvt.event.code, 'SERVER_UNREACHABLE');
      } finally {
        offscreenMicEngine._openMicStream = origOpen;
        offscreenMicEngine._closeMicStream = origClose;
        offscreenMicEngine.sileroVad.init = origVadInit;
      }
    } finally {
      restoreFetch();
    }
  });

  it('OFFSCREEN_MIC_START kicks off non-blocking parallel STT warm-up and forwards stt_loading -> stt_ready & stt_error', async () => {
    const runtimeMessages = [];
    const restoreFetch = mockBrowserEnv({ runtimeMessages });

    try {
      let resolveInit;
      let workerRef = null;
      const fakeWorker = new FakeSttWorker((msg, worker) => {
        workerRef = worker;
        if (msg.op === 'INIT') {
          return new Promise((resolve) => {
            resolveInit = resolve;
          });
        }
        return {};
      });

      _resetOffscreenStateForTesting();
      _configureOffscreenForTesting({ workerFactory: () => fakeWorker, warmupDeferMs: 5 });

      const origOpen = offscreenMicEngine._openMicStream;
      const origClose = offscreenMicEngine._closeMicStream;
      const origVadInit = offscreenMicEngine.sileroVad.init;
      offscreenMicEngine._openMicStream = async () => ({ ok: true, captureMode: 'mock-worklet' });
      offscreenMicEngine._closeMicStream = () => {};
      offscreenMicEngine.sileroVad.init = async () => {};

      try {
        // 1. Cold start returns immediately WITHOUT blocking on slow INIT
        const startRes = await handleOffscreenControlMessage({
          type: 'OFFSCREEN_MIC_START',
          sessionId: 'warmup-sess-1',
          mode: 'voice-typing',
          backendUrl: 'http://127.0.0.1:8787',
          modelId: 'onnx-community/whisper-small',
        });
        assert.equal(startRes.ok, true);
        assert.equal(startRes.sttLoading, true, 'Start should return immediately while STT warms up in parallel');
        assert.ok(fakeWorker.received.some((m) => m.op === 'INIT'), 'INIT must have started in parallel with mic');

        // Wait past 5ms defer so stt_loading is emitted after SW registers activeMicSession
        await new Promise((r) => setTimeout(r, 25));
        assert.ok(
          runtimeMessages.some(
            (m) =>
              m.type === 'OFFSCREEN_MIC_EVENT' &&
              m.event?.kind === 'stt_loading' &&
              m.event?.sessionId === 'warmup-sess-1'
          ),
          'Expected initial stt_loading event'
        );

        // Emit worker PROGRESS -> forwarded as stt_loading with pct
        workerRef.emit('message', {
          data: {
            type: 'PROGRESS',
            modelId: 'onnx-community/whisper-small',
            pct: 55,
            phase: 'downloading',
          },
        });
        assert.ok(
          runtimeMessages.some(
            (m) =>
              m.type === 'OFFSCREEN_MIC_EVENT' &&
              m.event?.kind === 'stt_loading' &&
              m.event?.pct === 55 &&
              m.event?.phase === 'downloading'
          ),
          'Worker download PROGRESS must forward as stt_loading'
        );

        // Resolve INIT -> emits stt_ready
        resolveInit({
          sttReady: true,
          modelId: 'onnx-community/whisper-small',
          variantKey: 'cpu-q8',
          runtimeBackend: 'wasm',
          sttThreads: 4,
          degradedFromWebGpu: false,
          degradedReason: null,
        });
        await new Promise((r) => setTimeout(r, 20));
        const readyEvt = runtimeMessages.find(
          (m) =>
            m.type === 'OFFSCREEN_MIC_EVENT' &&
            m.event?.kind === 'stt_ready' &&
            m.event?.sessionId === 'warmup-sess-1'
        );
        assert.ok(readyEvt, 'Warm-up completion must emit stt_ready');
        assert.equal(readyEvt.event.modelId, 'onnx-community/whisper-small');
        assert.equal(readyEvt.event.runtimeBackend, 'wasm');
        assert.equal(readyEvt.event.sttThreads, 4);

        await handleOffscreenControlMessage({ type: 'OFFSCREEN_MIC_ABORT' });

        // 2. Failing warm-up emits stt_error cleanly
        runtimeMessages.length = 0;
        const failingWorker = new FakeSttWorker((msg) => {
          if (msg.op === 'INIT') {
            const err = new Error('MODEL_BUDGET_EXCEEDED: exceeds 1000 MB');
            err.code = 'MODEL_BUDGET_EXCEEDED';
            throw err;
          }
          return {};
        });
        _resetOffscreenStateForTesting();
        _configureOffscreenForTesting({ workerFactory: () => failingWorker, warmupDeferMs: 5 });

        const startRes2 = await handleOffscreenControlMessage({
          type: 'OFFSCREEN_MIC_START',
          sessionId: 'warmup-err-2',
          mode: 'dictation-panel',
          backendUrl: 'http://127.0.0.1:8787',
          modelId: 'onnx-community/whisper-large-v3-turbo',
        });
        assert.equal(startRes2.ok, true);
        await new Promise((r) => setTimeout(r, 25));

        const errEvt = runtimeMessages.find(
          (m) =>
            m.type === 'OFFSCREEN_MIC_EVENT' &&
            m.event?.kind === 'stt_error' &&
            m.event?.sessionId === 'warmup-err-2'
        );
        assert.ok(errEvt, 'Failed parallel warm-up must emit structured stt_error');
        assert.equal(errEvt.event.code, 'MODEL_BUDGET_EXCEEDED');
        await handleOffscreenControlMessage({ type: 'OFFSCREEN_MIC_ABORT' });
      } finally {
        offscreenMicEngine._openMicStream = origOpen;
        offscreenMicEngine._closeMicStream = origClose;
        offscreenMicEngine.sileroVad.init = origVadInit;
      }
    } finally {
      restoreFetch();
    }
  });
});

describe('Workstream 2: Policy Precedence, lockModelProfile, Hardware Probe & Persisted webgpuTooSlow', () => {
  afterEach(() => {
    delete globalThis.browser;
    delete globalThis.chrome;
    resetPreconfiguredCacheForTesting();
  });

  it('managed_schema.json defines lockModelProfile (boolean, default false) and policyConfig allows userPrefs to override preconf auto unless managed locks it', async () => {
    const schema = JSON.parse(
      fs.readFileSync(path.join(ROOT, 'extension/manifests/managed_schema.json'), 'utf8')
    );
    assert.equal(schema.properties?.lockModelProfile?.type, 'boolean');
    assert.equal(schema.properties?.lockModelProfile?.default, false);

    // Case 1: preconfigured-policy.json has modelProfile: 'auto' (typical start-lan zip);
    // userPrefs.modelProfile: 'standard-cpu' MUST override it!
    const local = {
      oosai_user_prefs_v1: { modelProfile: 'standard-cpu' },
    };
    let restoreFetch = mockBrowserEnv({
      local,
      preconfigured: {
        serverUrl: 'http://10.10.5.10:8787',
        enrollmentKey: 'LAN-KEY-1234567890',
        modelProfile: 'auto',
      },
    });
    try {
      resetPreconfiguredCacheForTesting();
      const cfg = await loadEffectiveConfig();
      assert.equal(cfg.policySource, 'preconfigured');
      assert.equal(cfg.modelProfile, 'standard-cpu', 'userPrefs.modelProfile MUST override preconf auto');
      assert.equal(cfg.lockModelProfile, false);
      assert.equal(cfg.modelProfileLocked, false);

      // Clearing userPrefs falls back to preconf 'auto'
      delete local.oosai_user_prefs_v1.modelProfile;
      const fallbackCfg = await loadEffectiveConfig();
      assert.equal(fallbackCfg.modelProfile, 'auto');
    } finally {
      restoreFetch();
    }

    // Case 2: manual IT setup with modelProfile: 'auto' is overridden by userPrefs
    const manualLocal = {};
    restoreFetch = mockBrowserEnv({ local: manualLocal });
    try {
      resetPreconfiguredCacheForTesting();
      await saveManualItSetup({
        serverUrl: 'http://10.10.5.10:8787',
        enrollmentKey: 'MANUAL-KEY-1234567',
        modelProfile: 'auto',
      });
      await saveUserPrefs({ modelProfile: 'lite' });
      const cfg = await loadEffectiveConfig();
      assert.equal(cfg.modelProfile, 'lite');
      assert.equal(cfg.modelProfileLocked, false);
    } finally {
      restoreFetch();
    }

    // Case 3: storage.managed with modelProfile: 'auto' WITHOUT lockModelProfile allows user override
    restoreFetch = mockBrowserEnv({
      managed: {
        serverUrl: 'http://10.10.5.10:8787',
        modelProfile: 'auto',
      },
      local: {
        oosai_user_prefs_v1: { modelProfile: 'standard-cpu' },
      },
    });
    try {
      resetPreconfiguredCacheForTesting();
      const cfg = await loadEffectiveConfig();
      assert.equal(cfg.modelProfile, 'standard-cpu');
      assert.equal(cfg.lockModelProfile, false);
      assert.equal(cfg.modelProfileLocked, false);
    } finally {
      restoreFetch();
    }

    // Case 4: storage.managed with lockModelProfile: true LOCKS modelProfile even when managed.modelProfile === 'auto'
    restoreFetch = mockBrowserEnv({
      managed: {
        serverUrl: 'http://10.10.5.10:8787',
        modelProfile: 'auto',
        lockModelProfile: true,
      },
      local: {
        oosai_user_prefs_v1: { modelProfile: 'lite' },
      },
    });
    try {
      resetPreconfiguredCacheForTesting();
      const cfg = await loadEffectiveConfig();
      assert.equal(cfg.modelProfile, 'auto', 'lockModelProfile: true must block userPrefs override');
      assert.equal(cfg.lockModelProfile, true);
      assert.equal(cfg.modelProfileLocked, true);
    } finally {
      restoreFetch();
    }

    // Case 5: storage.managed with explicit non-'auto' modelProfile locks it
    restoreFetch = mockBrowserEnv({
      managed: {
        serverUrl: 'http://10.10.5.10:8787',
        modelProfile: 'standard-cpu',
      },
      local: {
        oosai_user_prefs_v1: { modelProfile: 'pro-webgpu-fp16' },
      },
    });
    try {
      resetPreconfiguredCacheForTesting();
      const cfg = await loadEffectiveConfig();
      assert.equal(cfg.modelProfile, 'standard-cpu');
      assert.equal(cfg.modelProfileLocked, true);
    } finally {
      restoreFetch();
    }

    // Case 6: storage.managed with explicit sttModel locks it
    restoreFetch = mockBrowserEnv({
      managed: {
        serverUrl: 'http://10.10.5.10:8787',
        sttModel: 'onnx-community/whisper-small',
      },
      local: {
        oosai_user_prefs_v1: { modelProfile: 'lite', sttModel: 'Xenova/whisper-tiny.en' },
      },
    });
    try {
      resetPreconfiguredCacheForTesting();
      const cfg = await loadEffectiveConfig();
      assert.equal(cfg.sttModel, 'onnx-community/whisper-small');
      assert.equal(cfg.modelProfileLocked, true);
    } finally {
      restoreFetch();
    }
  });

  it('persists webgpuTooSlowByAdapter, detects integrated GPUs, and keeps slow GPUs stepped down in hardwareProbe & policyConfig', async () => {
    // 1. Adapter label & integrated GPU detection
    const intelInfo = {
      vendor: 'intel',
      architecture: 'gen-12lp',
      device: '0x9a49',
      description: 'Intel(R) UHD Graphics 630',
    };
    assert.equal(buildAdapterLabel(intelInfo), 'Intel(R) UHD Graphics 630');
    assert.equal(detectLikelyIntegratedGpu(intelInfo), true);
    assert.equal(detectLikelyIntegratedGpu({ vendor: 'intel', architecture: 'gen-11', description: '' }), true);
    assert.equal(detectLikelyIntegratedGpu({ description: 'Google SwiftShader' }), true);
    assert.equal(detectLikelyIntegratedGpu({ description: 'AMD Radeon(TM) Graphics' }), true);
    assert.equal(detectLikelyIntegratedGpu({ vendor: 'nvidia', description: 'NVIDIA GeForce RTX 3060' }), false);
    assert.equal(detectLikelyIntegratedGpu({ vendor: 'amd', description: 'AMD Radeon RX 6700 XT' }), false);
    assert.equal(detectLikelyIntegratedGpu({ vendor: 'apple', description: 'Apple M3 Pro' }), false);

    // 2. probeClientHardware exposes adapterLabel, isLikelyIntegratedGpu, and honors persisted webgpuTooSlow
    const mockNav = {
      hardwareConcurrency: 8,
      deviceMemory: 8,
      userAgent: 'Mozilla/5.0 Chrome/136.0.0.0 Safari/537.36',
      gpu: {
        requestAdapter: async () => ({
          features: new Set(['shader-f16']),
          limits: { maxBufferSize: 1024 * 1024 * 1024, maxStorageBufferBindingSize: 512 * 1024 * 1024 },
          info: intelInfo,
        }),
      },
      storage: {
        estimate: async () => ({ quota: 4096 * 1024 * 1024, usage: 256 * 1024 * 1024 }),
        persisted: async () => true,
      },
    };

    const probeFast = await probeClientHardware(
      { modelProfile: 'auto' },
      { navigator: mockNav, crossOriginIsolated: true, sharedArrayBuffer: true }
    );
    assert.equal(probeFast.webgpuAvailable, true);
    assert.equal(probeFast.adapterLabel, 'Intel(R) UHD Graphics 630');
    assert.equal(probeFast.isLikelyIntegratedGpu, true);
    assert.equal(probeFast.webgpuTooSlow, false);
    assert.equal(probeFast.recommendedProfile, 'pro-webgpu-fp16');

    const probeSlowByAdapter = await probeClientHardware(
      {
        modelProfile: 'auto',
        webgpuTooSlowByAdapter: {
          'Intel(R) UHD Graphics 630': { flagged: true, elapsedMs: 4100 },
        },
      },
      { navigator: mockNav, crossOriginIsolated: true, sharedArrayBuffer: true }
    );
    assert.equal(probeSlowByAdapter.webgpuAvailable, true);
    assert.equal(probeSlowByAdapter.webgpuTooSlow, true);
    assert.equal(
      probeSlowByAdapter.recommendedProfile,
      'standard-cpu',
      'Persisted webgpuTooSlowByAdapter must step recommendedProfile down to standard-cpu'
    );

    // 3. Persist & load webgpuTooSlowByAdapter in policyConfig and verify resolveEffectiveSttModel step-down
    const local = {};
    const restoreFetch = mockBrowserEnv({ local });
    try {
      await recordWebGpuTooSlow('Intel(R) UHD Graphics 630', {
        elapsedMs: 3920,
        modelId: 'onnx-community/whisper-large-v3-turbo',
      });
      const cfg = await loadEffectiveConfig();
      assert.equal(isAdapterMarkedWebGpuTooSlow('Intel(R) UHD Graphics 630', cfg), true);
      assert.equal(isAdapterMarkedWebGpuTooSlow('NVIDIA GeForce RTX 4060', cfg), false);
      assert.equal(isWebGpuTooSlowForHardware(cfg, probeFast), true);

      // Slow Intel GPU steps down to whisper-small CPU even when modelProfile is 'auto' or 'pro-webgpu-fp16'
      const resolvedAuto = resolveEffectiveSttModel(cfg, probeFast);
      assert.equal(resolvedAuto.profileId, 'standard-cpu');
      assert.equal(resolvedAuto.sttModel, 'onnx-community/whisper-small');
      assert.equal(resolvedAuto.sttVariant, 'cpu-q8');
      assert.equal(resolvedAuto.webgpuTooSlow, true);
      assert.equal(resolvedAuto.degradedReason, 'webgpu-too-slow');

      // Different dedicated GPU is NOT flagged
      const rtxProbe = {
        ...probeFast,
        adapterLabel: 'NVIDIA GeForce RTX 4060',
        isLikelyIntegratedGpu: false,
      };
      const resolvedRtx = resolveEffectiveSttModel(cfg, rtxProbe);
      assert.equal(resolvedRtx.profileId, 'pro-webgpu-fp16');
      assert.equal(resolvedRtx.sttModel, 'onnx-community/whisper-large-v3-turbo');

      // Clearing the adapter flag restores WebGPU selection
      await clearWebGpuTooSlow('Intel(R) UHD Graphics 630');
      const clearedCfg = await loadEffectiveConfig();
      assert.equal(isWebGpuTooSlowForHardware(clearedCfg, probeFast), false);
      const resolvedAfterClear = resolveEffectiveSttModel(clearedCfg, probeFast);
      assert.equal(resolvedAfterClear.profileId, 'pro-webgpu-fp16');
    } finally {
      restoreFetch();
    }
  });
});

describe('Workstream 2: disposeSttPipeline, WEBGPU_TOO_SLOW Guard, sttWorker DISPOSE & OFFSCREEN_SWITCH_STT', () => {
  afterEach(async () => {
    delete globalThis.browser;
    delete globalThis.chrome;
    _resetOffscreenStateForTesting();
    _configureOffscreenForTesting({ workerFactory: null });
    await disposeSttPipeline().catch(() => {});
  });

  it('runWebGpuSanityProbe throws structured WEBGPU_TOO_SLOW (> 2500ms) and initWasmStt steps down directly to whisper-small CPU', async () => {
    assert.equal(WEBGPU_SANITY_PROBE_MAX_MS, 2500);

    // 1. Direct sanity probe timing check (> 2500ms on 1s clip)
    let observedClipLen = 0;
    const slowPipe = async (audio) => {
      observedClipLen = audio.length;
      return { text: 'ok' };
    };
    let clock = 1000;
    await assert.rejects(
      () =>
        runWebGpuSanityProbe(slowPipe, {
          nowFn: () => {
            const val = clock;
            clock += 3200; // 3200ms > 2500ms threshold
            return val;
          },
        }),
      (err) => err?.code === 'WEBGPU_TOO_SLOW' && err?.elapsedMs === 3200
    );
    assert.equal(observedClipLen, 16000, 'WebGPU sanity probe must test a 1.0s (16,000-sample) clip');

    // 2. End-to-end initWasmStt automatic step-down: whisper-large-v3-turbo (slow WebGPU) -> dispose -> whisper-small (CPU)
    await disposeSttPipeline();
    const loadedCalls = [];
    let webgpuPipeDisposed = false;
    let fakeNow = 5000;

    const fakePipelineFactory = async (_task, modelId, opts) => {
      loadedCalls.push({ modelId, device: opts.device, dtype: opts.dtype });
      if (opts.device === 'webgpu') {
        const p = async () => {
          fakeNow += 3100; // exceeds 2500ms sanity threshold!
          return { text: '' };
        };
        p.model = { config: { model_type: 'whisper' } };
        p.dispose = async () => {
          webgpuPipeDisposed = true;
        };
        return p;
      }
      const cpuPipe = async () => ({ text: 'CPU decoded' });
      cpuPipe.model = { config: { model_type: 'whisper' } };
      cpuPipe.dispose = async () => {};
      return cpuPipe;
    };

    const pipe = await initWasmStt('http://127.0.0.1:8787', {
      modelId: 'onnx-community/whisper-large-v3-turbo',
      variantKey: 'webgpu-fp16',
      device: 'webgpu',
      forceWebGpuRetry: true,
      ensureCachedFn: null,
      pipelineFactory: fakePipelineFactory,
      nowFn: () => fakeNow,
    });

    assert.ok(pipe);
    assert.equal(webgpuPipeDisposed, true, 'Slow WebGPU pipeline MUST be disposed immediately on WEBGPU_TOO_SLOW');
    // Must skip redundant webgpu-fp16-compact / webgpu-fp32 rungs and jump directly to CPU whisper-small!
    assert.deepEqual(
      loadedCalls.map((c) => `${c.modelId}:${c.device}`),
      [
        'onnx-community/whisper-large-v3-turbo:webgpu',
        'onnx-community/whisper-small:wasm',
      ]
    );

    const rt = getSttRuntimeInfo();
    assert.equal(rt.sttReady, true);
    assert.equal(rt.modelId, 'onnx-community/whisper-small');
    assert.equal(rt.runtimeBackend, 'wasm');
    assert.equal(rt.degradedFromWebGpu, true);
    assert.equal(rt.degradedReason, 'webgpu-too-slow');
  });

  it('disposeSttPipeline() disposes active pipe and clears state, and sttWorker DISPOSE op returns { disposed: true }', async () => {
    let pipeDisposeCount = 0;
    await initWasmStt('http://127.0.0.1:8787', {
      modelId: 'onnx-community/whisper-small',
      variantKey: 'cpu-q8',
      device: 'wasm',
      ensureCachedFn: null,
      pipelineFactory: async () => {
        const p = async () => ({ text: 'ok' });
        p.model = { config: { model_type: 'whisper' } };
        p.dispose = async () => {
          pipeDisposeCount += 1;
        };
        return p;
      },
    });

    assert.equal(getSttRuntimeInfo().sttReady, true);
    assert.equal(getSttRuntimeInfo().modelId, 'onnx-community/whisper-small');

    // Trigger DISPOSE via sttWorker handleMessage
    const workerRes = await handleSttWorkerMessage({ id: 'd-1', op: 'DISPOSE', payload: {} });
    assert.equal(workerRes.disposed, true);
    assert.equal(pipeDisposeCount, 1, 'pipe.dispose() must be invoked cleanly');

    const rtAfter = getSttRuntimeInfo();
    assert.equal(rtAfter.sttReady, false);
    assert.equal(rtAfter.modelId, null);
    assert.equal(rtAfter.degradedFromWebGpu, false);
    assert.equal(rtAfter.degradedReason, null);
  });

  it('OFFSCREEN_DISPOSE_STT and OFFSCREEN_SWITCH_STT terminate stuck worker, evict old large model from OPFS, and warm up new model', async () => {
    const runtimeMessages = [];
    const restoreFetch = mockBrowserEnv({ runtimeMessages });

    try {
      const workersCreated = [];
      const opsLog = [];
      const LARGE_BYTES = 718_590_658;

      _resetOffscreenStateForTesting();
      _configureOffscreenForTesting({
        workerFactory: () => {
          const workerIndex = workersCreated.length;
          const w = new FakeSttWorker((msg) => {
            opsLog.push({ workerIndex, op: msg.op, payload: msg.payload });
            if (workerIndex === 0 && msg.op === 'TRANSCRIBE') {
              // Simulate a stuck in-flight WebGPU decode on worker #0!
              return '__HANG__';
            }
            if (msg.op === 'DISPOSE') {
              return { disposed: true };
            }
            if (msg.op === 'CLEAR_INACTIVE') {
              const keep = new Set(msg.payload?.activeModelIds || []);
              const evicted = keep.has('onnx-community/whisper-large-v3-turbo')
                ? []
                : ['onnx-community/whisper-large-v3-turbo'];
              return {
                freedBytes: evicted.length ? LARGE_BYTES : 0,
                removedModels: evicted,
              };
            }
            if (msg.op === 'INIT') {
              return {
                sttReady: true,
                modelId: msg.payload.modelId,
                variantKey: msg.payload.variantKey || 'cpu-q8',
                runtimeBackend: 'wasm',
                engine: `${String(msg.payload.modelId).split('/').pop()}-wasm`,
                sttThreads: 4,
                degradedFromWebGpu: false,
                degradedReason: null,
              };
            }
            return {};
          });
          workersCreated.push(w);
          return w;
        },
      });

      // 1. Initialize worker #0 with large model, then start a hung TRANSCRIBE
      const warmRes = await handleOffscreenControlMessage({
        type: 'OFFSCREEN_WARMUP_STT',
        backendUrl: 'http://127.0.0.1:8787',
        modelId: 'onnx-community/whisper-large-v3-turbo',
        variantKey: 'webgpu-fp16',
      });
      assert.equal(warmRes.ok, true);
      assert.equal(workersCreated.length, 1);

      // Start an in-flight stuck job on worker #0 (do not await yet)
      const stuckPcm = Buffer.from(new Int16Array(3200).fill(5000).buffer).toString('base64');
      const hungPromise = handleOffscreenControlMessage({
        type: 'OFFSCREEN_TRANSCRIBE_PCM',
        pcmBase64: stuckPcm,
        backendUrl: 'http://127.0.0.1:8787',
        modelId: 'onnx-community/whisper-large-v3-turbo',
        variantKey: 'webgpu-fp16',
      }).catch((err) => ({ rejected: true, err }));

      // Yield a tick so TRANSCRIBE is in-flight on worker #0
      await new Promise((r) => setTimeout(r, 15));

      // 2. Call OFFSCREEN_SWITCH_STT -> must terminate stuck worker #0, respawn worker #1,
      //    evict whisper-large-v3-turbo via CLEAR_INACTIVE, and force-init whisper-small!
      const switchRes = await handleOffscreenControlMessage({
        type: 'OFFSCREEN_SWITCH_STT',
        backendUrl: 'http://127.0.0.1:8787',
        modelId: 'onnx-community/whisper-small',
        variantKey: 'cpu-q8',
        budgetMB: 1000,
        pinnedModelIds: [
          'onnx-community/whisper-small',
          'onnx-community/silero-vad',
          'onnx-community/biomedical-ner-all-ONNX',
        ],
        forceTerminateIfBusy: true,
      });

      assert.equal(switchRes.ok, true);
      assert.equal(switchRes.terminatedWorker, true, 'Busy/stuck sttWorker must be terminated & respawned');
      assert.equal(workersCreated[0].terminated, true, 'Old worker #0 must be terminated');
      assert.equal(workersCreated.length, 2, 'Clean replacement worker #1 must be spawned');
      assert.equal(switchRes.evictedBytes, LARGE_BYTES, 'Old ~718 MB large model must be evicted immediately');
      assert.deepEqual(switchRes.evictedModels, ['onnx-community/whisper-large-v3-turbo']);
      assert.equal(switchRes.sttReady, true);
      assert.equal(switchRes.modelId, 'onnx-community/whisper-small');
      assert.equal(switchRes.runtimeBackend, 'wasm');
      assert.equal(switchRes.sttThreads, 4);

      // Verify exact sequence on new worker #1: CLEAR_INACTIVE BEFORE INIT!
      const w1Ops = opsLog.filter((o) => o.workerIndex === 1).map((o) => o.op);
      assert.deepEqual(w1Ops, ['CLEAR_INACTIVE', 'INIT']);

      // Hung promise rejected cleanly with STT_SWITCH_RESET
      const hungResult = await hungPromise;
      assert.equal(hungResult.rejected, true);
      assert.equal(hungResult.err?.code, 'STT_SWITCH_RESET');

      // 3. Idle OFFSCREEN_DISPOSE_STT sends DISPOSE op cleanly without killing worker
      const disposeRes = await handleOffscreenControlMessage({
        type: 'OFFSCREEN_DISPOSE_STT',
        forceTerminateIfBusy: true,
      });
      assert.equal(disposeRes.ok, true);
      assert.equal(disposeRes.disposed, true);
      assert.equal(disposeRes.terminatedWorker, false);
      assert.equal(disposeRes.sttReady, false);
      assert.equal(disposeRes.modelId, null);
      assert.ok(opsLog.some((o) => o.workerIndex === 1 && o.op === 'DISPOSE'));
    } finally {
      restoreFetch();
    }
  });

  it('classifySttError maps common offline/network/budget/timeout failures to actionable codes', () => {
    assert.equal(classifySttError(new Error('HTTP 404 Not Found')).code, 'MODEL_NOT_FOUND');
    assert.equal(classifySttError(new Error('Failed to fetch models manifest.json')).code, 'SERVER_UNREACHABLE');
    assert.equal(classifySttError(new Error('MODEL_BUDGET_EXCEEDED: 1100 MB > 1000 MB')).code, 'MODEL_BUDGET_EXCEEDED');
    assert.equal(classifySttError(new Error('Decode timed out after 15s')).code, 'STT_CHUNK_TIMEOUT');
    assert.equal(classifySttError(Object.assign(new Error('Aborted'), { name: 'AbortError' })).code, 'ABORT_ERR');
  });
});
