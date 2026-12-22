import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';

import {
  buildCatalogIndex,
  matchPrescription,
} from '../../shared/catalogMatcher.js';
import {
  RecordedAudioTimeline,
  ProgressiveTranscriptionTracker,
} from '../../shared/offlineVoiceSpotter.js';
import { SEED_PRESCRIPTIONS } from '../../backend/src/seedData.js';
import { createBackendServer } from '../../backend/src/server.js';
import { AuditOutbox } from '../../extension/src/common/auditOutbox.js';
import { computeOptimalWasmThreads } from '../../extension/src/wasm/sttEngine.js';

function rawHttpGet(urlStr, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(urlStr, { headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks),
        });
      });
    });
    req.on('error', reject);
  });
}

describe('Performance Enhancements Regression & Benchmark Suite (Items 12-16)', () => {
  afterEach(() => {
    delete globalThis.browser;
    delete globalThis.chrome;
  });

  it('Item 14: 20,000-item synthetic catalog prefilter matches exhaustive O(N) identically well under 50ms/query', () => {
    const bigCatalog = [...SEED_PRESCRIPTIONS];
    const prefixes = [
      'Cef', 'Amox', 'Lev', 'Met', 'Ator', 'Los', 'Pant', 'Rabe', 'Cipro', 'Clari',
      'Dex', 'Pred', 'Hydro', 'Flut', 'Mont', 'Olme', 'Telmi', 'Rami', 'Enala', 'Bisop',
    ];
    const suffixes = [
      'olol', 'pril', 'sartan', 'statin', 'prazole', 'mycin', 'cillin', 'floxacin', 'vir', 'conazole',
      'pam', 'zine', 'dipine', 'glitazone', 'gliptin', 'fenac', 'profen', 'sone', 'tide', 'mab',
    ];
    const forms = ['Tablet', 'Capsule', 'Syrup', 'Injection'];

    // Include 300 Paracetamol 650mg variants BEFORE Paracetamol 500mg + short brand names with common 500mg strength
    // to prove prefilter strength tie-breaking and 2-char phonetic recall never diverge from exhaustive O(N)!
    for (let i = 0; i < 300; i++) {
      bigCatalog.push({
        id: 70000 + i,
        code: `PARA650-${i}`,
        name: `Paracetamol 650mg Brand${i} Tablet`,
        moleculeNames: 'Paracetamol 650mg',
        productCategoryName: 'Tablet',
        dosageForm: 'Tablet',
        dosageUnitName: 'Nos',
      });
    }
    bigCatalog.push(
      {
        id: 80001,
        code: 'PARA500-EXACT',
        name: 'Paracetamol 500mg Generic Tablet',
        moleculeNames: 'Paracetamol 500mg',
        productCategoryName: 'Tablet',
        dosageForm: 'Tablet',
        dosageUnitName: 'Nos',
      },
      {
        id: 80002,
        code: 'AZEE-500',
        name: 'Azee 500mg Tablet',
        moleculeNames: 'Azithromycin 500mg',
        productCategoryName: 'Tablet',
        dosageForm: 'Tablet',
        dosageUnitName: 'Nos',
      },
      {
        id: 80003,
        code: 'ZIFI-500',
        name: 'Zifi 500mg Tablet',
        moleculeNames: 'Cefixime 500mg',
        productCategoryName: 'Tablet',
        dosageForm: 'Tablet',
        dosageUnitName: 'Nos',
      }
    );

    for (let i = bigCatalog.length; i < 20_000; i++) {
      const p = prefixes[i % prefixes.length];
      const s = suffixes[Math.floor(i / prefixes.length) % suffixes.length];
      const dose = i % 3 === 0 ? 500 : ((i % 20) + 1) * 25;
      const form = forms[i % forms.length];
      bigCatalog.push({
        id: 10000 + i,
        code: `SYN-${i}`,
        name: `${p}${s}-${i} ${dose}mg ${form}`,
        moleculeNames: `${p}${s} ${dose}mg`,
        productCategoryName: form,
        dosageForm: form,
        dosageUnitName: 'Nos',
        aliases: [`${p}${i} ${dose}`],
      });
    }

    const index = buildCatalogIndex(bigCatalog, 'prescription');
    const queries = [
      { spokenName: 'Dolo 650', strength: '650mg' },
      { spokenName: 'asithromysin 500', strength: '500mg' },
      { spokenName: 'Pan 40', strength: '40mg' },
      { spokenName: 'amlo 5', strength: '5mg' },
      { spokenName: 'Metformin 500', strength: '500mg' },
      { spokenName: 'setrizin 10', strength: '10mg' },
      { spokenName: 'paracetmol 500', strength: '500mg' },
      { spokenName: 'Paracetamol 500', strength: '500mg' },
      { spokenName: 'Azy 500', strength: '500mg' },
      { spokenName: 'Zyfi 500', strength: '500mg' },
      { spokenName: 'Zyxophilin 999', strength: '999mg' },
    ];

    const t0 = performance.now();
    const fast = queries.map((q) => matchPrescription(q, bigCatalog, 0.62, { index }));
    const fastTotalMs = performance.now() - t0;
    const avgMs = fastTotalMs / queries.length;

    const exhaustive = queries.map((q) =>
      matchPrescription(q, bigCatalog, 0.62, { index, disablePrefilter: true })
    );

    for (let i = 0; i < queries.length; i++) {
      assert.equal(fast[i].matched, exhaustive[i].matched, `Matched mismatch for ${queries[i].spokenName}`);
      assert.equal(fast[i].item?.id, exhaustive[i].item?.id, `Top item ID mismatch for ${queries[i].spokenName}`);
      assert.equal(fast[i].confidence, exhaustive[i].confidence, `Confidence mismatch for ${queries[i].spokenName}`);
    }

    assert.ok(avgMs < 50, `Expected < 50ms per query on 20k catalog, got ${avgMs.toFixed(2)}ms`);
  });

  it('Item 12: ProgressiveTranscriptionTracker caches finalized segments during recording and invalidates on range excision/split', () => {
    const timeline = new RecordedAudioTimeline();
    const tracker = new ProgressiveTranscriptionTracker(timeline, {
      sampleRate: 16000,
      minSegmentMs: 2000,
      minSpeechMs: 1000,
      silenceSplitMs: 600,
    });

    const frameSamples = 1600; // 100ms
    const speechFrame = (val) => new Float32Array(frameSamples).fill(val);
    const silenceFrame = () => new Float32Array(frameSamples);

    const emittedJobs = [];
    const push = (frame, isSpeech) => {
      const ref = timeline.appendFrame(frame);
      const job = tracker.observeFrame(ref, frame.length, isSpeech);
      if (job) emittedJobs.push(job);
      return ref;
    };

    // Segment 1: 1.8s speech + 0.6s silence -> finalized!
    for (let i = 0; i < 18; i++) push(speechFrame(0.2), true);
    for (let i = 0; i < 6; i++) push(silenceFrame(), false);
    assert.equal(emittedJobs.length, 1);
    const job1 = emittedJobs[0];
    tracker.completeJob(job1.segmentId, job1.jobId, job1.epoch, {
      text: 'Vitals. Blood pressure 130 over 84.',
      durationSec: 2.4,
    });

    // Segment 2: 1.8s speech + 0.6s silence -> finalized!
    let seg2StartRef;
    for (let i = 0; i < 18; i++) {
      const r = push(speechFrame(0.3), true);
      if (i === 0) seg2StartRef = r;
    }
    let seg2EndRef;
    for (let i = 0; i < 6; i++) seg2EndRef = push(silenceFrame(), false);
    assert.equal(emittedJobs.length, 2);
    const job2 = emittedJobs[1];
    tracker.completeJob(job2.segmentId, job2.jobId, job2.epoch, {
      text: 'Allergies Penicillin. Remove Aspirin.',
      durationSec: 2.4,
    });

    // Tail (not yet finalized): 1.2s speech
    for (let i = 0; i < 12; i++) push(speechFrame(0.4), true);

    // 1. Before any excision: post-STOP plan reuses BOTH job1 and job2 and only transcribes the 1.2s tail!
    const planFull = tracker.buildPostStopPlan(timeline.exportSegmentsWithMeta());
    assert.equal(planFull.reusedSegments, 2);
    assert.equal(planFull.plan.length, 3);
    assert.equal(planFull.plan[0].type, 'cached_text');
    assert.equal(planFull.plan[0].text, 'Vitals. Blood pressure 130 over 84.');
    assert.equal(planFull.plan[1].type, 'cached_text');
    assert.equal(planFull.plan[2].type, 'transcribe_pcm');
    assert.equal(planFull.plan[2].pcm.length, 12 * frameSamples);

    // 2. Now excise a range INSIDE Segment 2 (simulating live "Remove Aspirin" command excision/split!)
    const splitOk = timeline.insertRemoveAtRange(
      seg2StartRef.segmentId,
      seg2StartRef.endSample - frameSamples + 10 * frameSamples,
      seg2EndRef.endSample,
      'Aspirin'
    );
    assert.equal(splitOk, true);

    const planAfterExcise = tracker.buildPostStopPlan(timeline.exportSegmentsWithMeta());
    // Job 1 (strictly before excision) MUST STILL BE REUSED!
    // Job 2 (overlapped by excision) MUST HAVE BEEN INVALIDATED and scheduled for re-transcription!
    assert.equal(planAfterExcise.reusedSegments, 1, 'Untouched pre-excision segment 1 must remain cached');
    assert.equal(planAfterExcise.plan[0].type, 'cached_text');
    assert.equal(planAfterExcise.plan[0].text, 'Vitals. Blood pressure 130 over 84.');
    assert.equal(planAfterExcise.plan[1].type, 'transcribe_pcm', 'Invalidated remainder of segment 2 must be re-transcribed');
    assert.equal(planAfterExcise.plan[2].type, 'remove');
    assert.equal(planAfterExcise.plan[2].target, 'Aspirin');
    assert.equal(planAfterExcise.plan[3].type, 'transcribe_pcm', 'Post-remove tail must be preserved chronologically');

    // 3. Reset clears all cached entries
    timeline.reset();
    assert.equal(tracker.buildPostStopPlan(timeline.exportSegmentsWithMeta()).reusedSegments, 0);

    // 4. Long pure leading silence (20s) followed by first 32ms speech frame MUST NOT chop mid-word!
    const silTracker = new ProgressiveTranscriptionTracker(timeline, {
      sampleRate: 16000,
      minSegmentMs: 3000,
      minSpeechMs: 1200,
      silenceSplitMs: 700,
      maxSegmentMs: 15000,
      hardMaxMs: 18000,
    });
    for (let i = 0; i < 200; i++) {
      const ref = timeline.appendFrame(silenceFrame());
      assert.equal(silTracker.observeFrame(ref, frameSamples, false), null);
    }
    const shortSpeech = new Float32Array(512).fill(0.25);
    const refFirstWord = timeline.appendFrame(shortSpeech);
    assert.equal(
      silTracker.observeFrame(refFirstWord, shortSpeech.length, true),
      null,
      'Must NOT slice mid-word immediately after long leading silence'
    );
  });

  it('Item 13: computeOptimalWasmThreads returns 1 without crossOriginIsolated and caps at min(4, hardwareConcurrency) when isolated', () => {
    const origIsolated = Object.getOwnPropertyDescriptor(globalThis, 'crossOriginIsolated');
    try {
      Object.defineProperty(globalThis, 'crossOriginIsolated', { value: false, configurable: true });
      assert.equal(computeOptimalWasmThreads(), 1);

      Object.defineProperty(globalThis, 'crossOriginIsolated', { value: true, configurable: true });
      const expected = Math.min(4, Math.max(1, Math.floor(Number(globalThis.navigator?.hardwareConcurrency || 1))));
      assert.equal(computeOptimalWasmThreads(), expected);
      assert.ok(expected >= 1 && expected <= 4);
    } finally {
      if (origIsolated) Object.defineProperty(globalThis, 'crossOriginIsolated', origIsolated);
      else delete globalThis.crossOriginIsolated;
    }
  });

  it('Item 15: backend caches serialized master bundle with br/gzip + strong ETag, throttles last_seen_at, and serves model mirror strong ETag 304', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oosai-perf15-'));
    const modelsDir = path.join(tmp, 'models');
    fs.mkdirSync(modelsDir, { recursive: true });
    const modelPayload = JSON.stringify({ model: 'whisper-tiny.en', quantized: true });
    fs.writeFileSync(path.join(modelsDir, 'config.json'), modelPayload);

    const app = createBackendServer({
      port: 0,
      dataDir: tmp,
      modelsDir,
      dbPath: path.join(tmp, 'perf.sqlite'),
      seedDemoUsers: true,
      lastSeenThrottleMs: 60_000,
    });
    await app.start();
    const baseUrl = `http://127.0.0.1:${app.server.address().port}`;

    try {
      // Model mirror strong ETag + immutable Cache-Control + If-None-Match 304 + HEAD
      const m1 = await rawHttpGet(`${baseUrl}/api/v1/models/config.json`);
      assert.equal(m1.status, 200);
      const modelEtag = m1.headers.etag;
      assert.ok(modelEtag && modelEtag.startsWith('"sha256-'), `Expected strong ETag, got ${modelEtag}`);
      assert.equal(m1.headers['cache-control'], 'public, max-age=31536000, immutable');
      assert.equal(m1.headers['cross-origin-resource-policy'], 'cross-origin');

      const m304 = await rawHttpGet(`${baseUrl}/api/v1/models/config.json`, { 'If-None-Match': modelEtag });
      assert.equal(m304.status, 304);
      assert.equal(m304.body.length, 0);
      assert.equal(m304.headers.etag, modelEtag);

      // Login
      const login = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'dr.sharma',
          password: 'Password@123',
          deviceId: 'perf-ws-1',
          browserFamily: 'Chrome',
          browserFingerprint: 'fp-perf-1',
          enrollmentKey: 'ONEHEALTH-INTRANET-2026',
        }),
      }).then((r) => r.json());

      const authHdrs = {
        Authorization: `Bearer ${login.accessToken}`,
        'X-OOSAI-Device-Id': 'perf-ws-1',
        'X-OOSAI-Browser-Fingerprint': 'fp-perf-1',
      };

      // Master bundle: identity vs gzip vs brotli wire sizes + strong ETag 304
      const rawRes = await rawHttpGet(`${baseUrl}/api/v1/masters/bundle`, { ...authHdrs, 'Accept-Encoding': 'identity' });
      const gzipRes = await rawHttpGet(`${baseUrl}/api/v1/masters/bundle`, { ...authHdrs, 'Accept-Encoding': 'gzip' });
      const brRes = await rawHttpGet(`${baseUrl}/api/v1/masters/bundle`, { ...authHdrs, 'Accept-Encoding': 'br, gzip' });

      assert.equal(rawRes.status, 200);
      assert.equal(gzipRes.status, 200);
      assert.equal(brRes.status, 200);
      assert.equal(gzipRes.headers['content-encoding'], 'gzip');
      assert.equal(brRes.headers['content-encoding'], 'br');
      assert.ok(gzipRes.body.length < rawRes.body.length * 0.4, 'Expected gzip bundle < 40% of raw JSON');
      assert.ok(brRes.body.length < rawRes.body.length * 0.35, 'Expected brotli bundle < 35% of raw JSON');
      assert.deepEqual(JSON.parse(zlib.brotliDecompressSync(brRes.body).toString('utf8')), JSON.parse(rawRes.body.toString('utf8')));
      assert.equal(brRes.headers.etag, rawRes.headers.etag);
      assert.ok(!brRes.headers.etag.startsWith('W/'), 'Expected strong ETag on cached bundle');

      const bundle304 = await rawHttpGet(`${baseUrl}/api/v1/masters/bundle`, {
        ...authHdrs,
        'If-None-Match': brRes.headers.etag,
      });
      assert.equal(bundle304.status, 304);

      // Throttled last_seen_at: set DB sentinel timestamp; subsequent authenticated request within 60s must NOT rewrite it
      app.db.prepare("UPDATE devices SET last_seen_at = '2000-01-01 00:00:00' WHERE device_id = ?").run('perf-ws-1');
      const meRes = await fetch(`${baseUrl}/api/v1/auth/me`, { headers: authHdrs });
      assert.equal(meRes.status, 200);
      const afterRow = app.db.prepare('SELECT last_seen_at FROM devices WHERE device_id = ?').get('perf-ws-1');
      assert.equal(afterRow.last_seen_at, '2000-01-01 00:00:00', 'last_seen_at UPDATE must be throttled within 60s window');
    } finally {
      await app.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('Item 16: AuditOutbox batches bursts, persists across restarts when backend is unreachable, and retries with backoff', async () => {
    const store = {};
    globalThis.browser = {
      storage: {
        local: {
          get: async (keys) => {
            const out = {};
            for (const k of keys) if (k in store) out[k] = store[k];
            return out;
          },
          set: async (items) => Object.assign(store, items),
          remove: async (keys) => {
            for (const k of keys) delete store[k];
          },
        },
      },
    };

    let backendOnline = false;
    const receivedBatches = [];

    const sendBatchFn = async (events) => {
      if (!backendOnline) {
        return { ok: false, retryable: true, error: 'ECONNREFUSED' };
      }
      receivedBatches.push(events);
      return { ok: true, recorded: events.length };
    };

    const outbox1 = new AuditOutbox({
      sendBatchFn,
      isAuthenticatedFn: async () => true,
      flushDelayMs: 20,
      baseBackoffMs: 50,
      maxBackoffMs: 200,
    });

    // Enqueue 5 events while backend is OFFLINE
    for (let i = 0; i < 5; i++) {
      await outbox1.enqueue({ eventType: 'FORM_SCANNED', metadata: { idx: i } });
    }
    const failRes = await outbox1.flush({ ignoreBackoff: true });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.retryable, true);
    assert.equal(failRes.pending, 5);
    outbox1.cancelTimer();

    // Simulate MV3 service worker restart: instantiate a brand-new AuditOutbox reading the same storage!
    backendOnline = true;
    const outbox2 = new AuditOutbox({
      sendBatchFn,
      isAuthenticatedFn: async () => true,
      flushDelayMs: 20,
      baseBackoffMs: 50,
    });
    assert.equal(await outbox2.getPendingCount(), 5, 'All 5 events must persist in storage across SW restarts');

    const okRes = await outbox2.flush({ ignoreBackoff: true });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.sent, 5);
    assert.equal(okRes.batches, 1, 'All 5 queued events must coalesce into a SINGLE HTTP batch');
    assert.equal(receivedBatches.length, 1);
    assert.equal(receivedBatches[0].length, 5);
    assert.equal(await outbox2.getPendingCount(), 0);
    outbox2.cancelTimer();

    // Permanent validation error on a legacy queued event lacking clientEventId MUST drop it in 1 call (no infinite loop!)
    store.oosai_audit_outbox_v1 = [{ eventType: 'LEGACY_BAD_EVENT' }];
    let badCalls = 0;
    const outbox3 = new AuditOutbox({
      sendBatchFn: async () => {
        badCalls++;
        if (badCalls > 3) return { ok: false, authFailed: true };
        return { ok: false, permanentError: true };
      },
      isAuthenticatedFn: async () => true,
    });
    await outbox3.flush({ ignoreBackoff: true });
    assert.equal(badCalls, 1);
    assert.equal(await outbox3.getPendingCount(), 0);
    outbox3.cancelTimer();
  });
});
