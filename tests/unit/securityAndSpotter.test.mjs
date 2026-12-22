import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  isIntranetHost,
  isLoopbackHost,
  validateIntranetBackendUrl,
  evaluateCorsOrigin,
} from '../../shared/networkGuard.js';
import {
  OfflineCommandSegmenter,
  RecordedAudioTimeline,
  detectTrailingLifecycleCommand,
} from '../../shared/offlineVoiceSpotter.js';
import { setBackendUrl, getBackendUrl } from '../../extension/src/common/apiClient.js';
import { VoiceCommand } from '../../shared/voiceCommands.js';

describe('Intranet Network Boundary & Backend URL Guard', () => {
  afterEach(() => {
    delete globalThis.browser;
    delete globalThis.chrome;
  });

  it('distinguishes loopback, private intranet, and public internet hostnames accurately', () => {
    assert.equal(isLoopbackHost('127.0.0.1'), true);
    assert.equal(isLoopbackHost('localhost'), true);
    assert.equal(isLoopbackHost('::1'), true);
    assert.equal(isLoopbackHost('10.0.0.5'), false);
    assert.equal(isLoopbackHost('192.168.1.20'), false);

    assert.equal(isIntranetHost('127.0.0.1'), true);
    assert.equal(isIntranetHost('10.15.20.30'), true);
    assert.equal(isIntranetHost('172.16.0.1'), true);
    assert.equal(isIntranetHost('172.31.255.254'), true);
    assert.equal(isIntranetHost('192.168.1.100'), true);
    assert.equal(isIntranetHost('emr.hospital.local'), true);
    assert.equal(isIntranetHost('onehealth.intranet'), true);
    assert.equal(isIntranetHost('onehealth'), true);

    assert.equal(isIntranetHost('172.15.0.1'), false);
    assert.equal(isIntranetHost('172.32.0.1'), false);
    assert.equal(isIntranetHost('10.999.0.1'), false);
    assert.equal(isIntranetHost('8.8.8.8'), false);
    assert.equal(isIntranetHost('google.com'), false);
    assert.equal(isIntranetHost('api.openai.com'), false);
    assert.equal(isIntranetHost(''), false);

    // Decimal/hex integer public IP encodings & IPv4-mapped IPv6 boundary checks
    assert.equal(isIntranetHost('134744072'), false, 'Decimal IP for 8.8.8.8 must be rejected');
    assert.equal(isIntranetHost('0x08080808'), false, 'Hex IP for 8.8.8.8 must be rejected');
    assert.equal(isIntranetHost('::ffff:127.0.0.1'), true);
    assert.equal(isIntranetHost('::ffff:7f00:1'), true);
    assert.equal(isIntranetHost('::ffff:10.0.0.5'), true);
    assert.equal(isIntranetHost('::ffff:8.8.8.8'), false);
    assert.equal(isIntranetHost('::ffff:808:808'), false);
  });

  it('enforces intranet-only backend URLs in validateIntranetBackendUrl and apiClient storage helpers', async () => {
    assert.equal(validateIntranetBackendUrl('http://10.10.2.5:8787/'), 'http://10.10.2.5:8787');
    assert.equal(validateIntranetBackendUrl('https://oosai.intranet:8443'), 'https://oosai.intranet:8443');
    assert.throws(() => validateIntranetBackendUrl('https://evil.example.com'), /intranet-only/i);
    assert.throws(() => validateIntranetBackendUrl('http://8.8.8.8:8787'), /intranet-only/i);
    assert.throws(() => validateIntranetBackendUrl('ftp://127.0.0.1:8787'), /protocol/i);
    assert.throws(() => validateIntranetBackendUrl('http://user:pass@127.0.0.1:8787'), /credentials/i);

    const store = {};
    globalThis.browser = {
      storage: {
        local: {
          get: async (keys) => {
            const out = {};
            for (const k of keys) if (k in store) out[k] = store[k];
            return out;
          },
          set: async (items) => {
            Object.assign(store, items);
          },
          remove: async (keys) => {
            for (const k of keys) delete store[k];
          },
        },
      },
    };

    await setBackendUrl('http://192.168.10.50:8787/');
    assert.equal(await getBackendUrl(), 'http://192.168.10.50:8787');

    await assert.rejects(() => setBackendUrl('https://public-cloud.example.com'), /intranet-only/i);
    assert.equal(await getBackendUrl(), 'http://192.168.10.50:8787');

    // Tampered storage value pointing to public internet must also be refused by getBackendUrl()
    store.oosai_backend_url = 'https://attacker.example.com';
    await assert.rejects(() => getBackendUrl(), /intranet-only/i);
  });

  it('evaluates CORS origins strictly for extensions, intranet hosts, and explicit allowlists', () => {
    assert.equal(evaluateCorsOrigin('').allowed, true);
    assert.equal(evaluateCorsOrigin('chrome-extension://abcdefghijklmnop').allowed, true);
    assert.equal(evaluateCorsOrigin('moz-extension://12345678-aaaa-bbbb').allowed, true);
    assert.equal(evaluateCorsOrigin('safari-web-extension://9999-test').allowed, true);
    assert.equal(evaluateCorsOrigin('http://127.0.0.1:4200').allowed, true);
    assert.equal(evaluateCorsOrigin('http://172.17.1.207:8080').allowed, true);

    assert.equal(evaluateCorsOrigin('https://evil.example.com').allowed, false);
    assert.equal(evaluateCorsOrigin('https://evil.example.com', ['*']).allowed, false);
    assert.equal(evaluateCorsOrigin('http://user:pass@localhost:8787').allowed, false, 'Origin with credentials must be rejected');
    assert.equal(evaluateCorsOrigin('http://localhost:8787/evil?x=1').allowed, false, 'Origin with path/query must be rejected');
    assert.equal(evaluateCorsOrigin('chrome-extension://..').allowed, false, 'Malformed extension origin must be rejected');
    assert.equal(
      evaluateCorsOrigin('https://emr.myhospital.org', ['https://emr.myhospital.org']).allowed,
      true
    );
  });
});

describe('100% Offline In-Browser VAD Command Segmenter & Spotter', () => {
  it('segments short voice command utterances with pre-roll and silence hangover while ignoring noise blips', () => {
    const seg = new OfflineCommandSegmenter({
      sampleRate: 16000,
      preRollMs: 200,
      silenceHangoverMs: 400,
      minUtteranceMs: 200,
      maxShortCommandMs: 3000,
    });
    const frameSize = 1600; // 100ms at 16kHz
    const silence = new Float32Array(frameSize);
    const speech = new Float32Array(frameSize).fill(0.2);

    // 1. Short 100ms noise blip (< 200ms min) should be ignored
    assert.equal(seg.pushFrame(silence, false), null);
    assert.equal(seg.pushFrame(speech, true), null);
    for (let i = 0; i < 4; i++) assert.equal(seg.pushFrame(silence, false), null);

    // 2. Real 600ms command ("Pause recording") after 200ms pre-roll + 400ms silence -> emits short utterance!
    seg.pushFrame(silence, false);
    seg.pushFrame(silence, false);
    for (let i = 0; i < 6; i++) assert.equal(seg.pushFrame(speech, true), null);
    let emitted = null;
    for (let i = 0; i < 4; i++) emitted = seg.pushFrame(silence, false) || emitted;

    assert.ok(emitted, 'Expected short utterance to be emitted after silence hangover');
    assert.equal(emitted.isTailOnly, false);
    assert.ok(emitted.pcm.length >= 1600 * 10, 'Expected pre-roll + speech + hangover samples');
  });

  it('emits tail-only window on long continuous utterances and detects trailing lifecycle commands safely', () => {
    const seg = new OfflineCommandSegmenter({
      sampleRate: 16000,
      silenceHangoverMs: 400,
      maxShortCommandMs: 2000,
      tailWindowMs: 1500,
    });
    const frameSize = 1600; // 100ms
    const silence = new Float32Array(frameSize);
    const speech = new Float32Array(frameSize).fill(0.2);

    // 4 seconds of continuous speech (> 2.0s maxShortCommandMs)
    for (let i = 0; i < 40; i++) seg.pushFrame(speech, true);
    let emitted = null;
    for (let i = 0; i < 4; i++) emitted = seg.pushFrame(silence, false) || emitted;

    assert.ok(emitted);
    assert.equal(emitted.isTailOnly, true);
    assert.equal(emitted.pcm.length, Math.round(1.5 * 16000));

    assert.equal(
      detectTrailingLifecycleCommand('Follow up after 5 days. Stop recording.').command,
      VoiceCommand.STOP
    );
    assert.equal(
      detectTrailingLifecycleCommand('Actually pause dictation').command,
      VoiceCommand.PAUSE
    );
    assert.equal(
      detectTrailingLifecycleCommand('Patient advised to stop smoking immediately'),
      null
    );
  });

  it('RecordedAudioTimeline excises command spans without destroying subsequent speech and preserves exact remove chronology', () => {
    const tl = new RecordedAudioTimeline();
    // Chunk 1: pre-remove clinical speech (values = 1)
    const pre = new Float32Array(1000).fill(1);
    tl.appendFrame(pre);
    // Chunk 2: spoken command "remove last medication" (values = 2)
    const cmd = new Float32Array(800).fill(2);
    const cmdRef = tl.appendFrame(cmd);
    // Chunk 3: subsequent clinical speech arriving while Whisper was still decoding (values = 3)
    const post = new Float32Array(1200).fill(3);
    tl.appendFrame(post);

    // Anchor live REMOVE right over [1000, 1800)
    const anchored = tl.insertRemoveAtRange(cmdRef.segmentId, cmdRef.endSample - 800, cmdRef.endSample, 'last medication');
    assert.equal(anchored, true);

    // Next, speak "stop recording" at the end of post speech (values = 4) and excise it
    const stopCmd = new Float32Array(500).fill(4);
    const stopRef = tl.appendFrame(stopCmd);
    const excised = tl.exciseRange(stopRef.segmentId, stopRef.endSample - 500, stopRef.endSample);
    assert.equal(excised, 500);

    const segs = tl.exportSegments();
    assert.equal(segs.length, 3);
    assert.equal(segs[0].type, 'audio');
    assert.equal(segs[0].pcm.length, 1000);
    assert.equal(segs[0].pcm[0], 1, 'Pre-remove speech must be intact');
    assert.equal(segs[1].type, 'remove');
    assert.equal(segs[1].target, 'last medication');
    assert.equal(segs[2].type, 'audio');
    assert.equal(segs[2].pcm.length, 1200, 'Post-remove speech MUST NOT be deleted by excision');
    assert.equal(segs[2].pcm[0], 3);
    assert.equal(segs[2].pcm[1199], 3);

    // Paused remove scenario: speech -> pause -> remove -> resume -> more speech
    const tl2 = new RecordedAudioTimeline();
    tl2.appendFrame(new Float32Array(600).fill(5));
    tl2.insertRemoveAtCurrentEnd('Aspirin');
    tl2.appendFrame(new Float32Array(700).fill(6));
    const segs2 = tl2.exportSegments();
    assert.equal(segs2.length, 3);
    assert.equal(segs2[0].type, 'audio');
    assert.equal(segs2[0].pcm.length, 600);
    assert.equal(segs2[1].type, 'remove');
    assert.equal(segs2[1].target, 'Aspirin');
    assert.equal(segs2[2].type, 'audio');
    assert.equal(segs2[2].pcm.length, 700);
  });
});
