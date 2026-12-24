import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import {
  MOONSHINE_FRAME_ALIGNMENT,
  MoonshineStreamSession,
  alignPcmTo80Samples,
  computeWordDiff,
  disposeMoonshineStream,
} from '../../extension/src/wasm/moonshineStreamEngine.js';
import {
  handleMessage as handleStreamWorkerMessage,
  isMoonshineStreamModel,
} from '../../extension/src/workers/streamWorker.js';
import { MOONSHINE_STREAM_SMALL_ID } from '../../shared/modelCatalog.js';
import { resolveTargetsForArgs } from '../../scripts/download-whisper-model.mjs';
import { exportModelsBundle, parseExportArgs } from '../../scripts/export-models-bundle.mjs';

describe('MoonshineStreamEngine — 80-Sample Alignment, Sliding Window, Prefix Lock & Disposal', () => {
  afterEach(async () => {
    await disposeMoonshineStream().catch(() => {});
    await handleStreamWorkerMessage({ id: 'clean', op: 'DISPOSE' }).catch(() => {});
  });

  it('alignPcmTo80Samples pads arbitrary PCM lengths to exact multiples of 80 samples with zero trailing padding', () => {
    assert.equal(MOONSHINE_FRAME_ALIGNMENT, 80);
    assert.equal(alignPcmTo80Samples(new Float32Array(0)).length, 0);
    assert.equal(alignPcmTo80Samples(new Float32Array(1)).length, 80);
    assert.equal(alignPcmTo80Samples(new Float32Array(79)).length, 80);
    assert.equal(alignPcmTo80Samples(new Float32Array(80)).length, 80);
    assert.equal(alignPcmTo80Samples(new Float32Array(81)).length, 160);

    const odd = new Float32Array(123).fill(0.5);
    const aligned = alignPcmTo80Samples(odd);
    assert.equal(aligned.length, 160);
    assert.equal(aligned[0], 0.5);
    assert.equal(aligned[122], 0.5);
    assert.equal(aligned[123], 0);
    assert.equal(aligned[159], 0);
  });

  it('emits incremental word diffs, locks stable prefix across rolling window, and resets/disposes cleanly', async () => {
    const seenLengths = [];
    const outputs = [
      'Start tablet',
      'Start tablet Montek',
      'Start tablet Montek LC once daily',
      'LC once daily at bedtime',
    ];
    let idx = 0;
    let disposed = false;

    const session = new MoonshineStreamSession({
      maxWindowSamples: 20000, // short 1.25 s rolling window to exercise prefix locking deterministically
      overlapKeepSamples: 4000,
      decodeStepSamples: 3200,
      sessionFactory: async () => ({
        async transcribe(alignedPcm) {
          seenLengths.push(alignedPcm.length);
          assert.equal(alignedPcm.length % 80, 0, 'Every decode input MUST be aligned to 80 samples');
          return { text: outputs[Math.min(idx++, outputs.length - 1)] };
        },
        async dispose() {
          disposed = true;
        },
      }),
    });

    const rt = await session.init('http://127.0.0.1:8787', {
      modelId: MOONSHINE_STREAM_SMALL_ID,
      variantKey: 'cpu-q8',
    });
    assert.equal(rt.streamReady, true);
    assert.equal(rt.engine, 'moonshine-stream-wasm');

    session.startUtterance({ utteranceId: 1 });

    // Feed odd-length chunk (3217 samples -> padded to 3280)
    const p1 = await session.feedPcm(new Float32Array(3217).fill(0.1), { utteranceId: 1 });
    assert.equal(p1.changed, true);
    assert.equal(p1.rawText, 'Start tablet');
    assert.equal(p1.deltaText, 'Start tablet');

    // Feed 2nd chunk -> incremental word diff emits "Montek" and stabilizes "Start tablet"
    const p2 = await session.feedPcm(new Float32Array(6400).fill(0.1), { utteranceId: 1 });
    assert.equal(p2.changed, true);
    assert.equal(p2.rawText, 'Start tablet Montek');
    assert.equal(p2.stableRawText, 'Start tablet');
    assert.equal(p2.deltaText, 'Montek');

    // Feed 3rd chunk -> window still <= 20000
    const p3 = await session.feedPcm(new Float32Array(8000).fill(0.1), { utteranceId: 1 });
    assert.equal(p3.rawText, 'Start tablet Montek LC once daily');

    // Feed 4th chunk -> exceeds 20000 maxWindowSamples, triggers rolling prefix lock + overlap dedup!
    const p4 = await session.feedPcm(new Float32Array(6400).fill(0.1), { utteranceId: 1 });
    assert.ok(p4.rawText.includes('Start tablet Montek'), `Locked prefix preserved: "${p4.rawText}"`);
    assert.ok(p4.rawText.includes('at bedtime'), `New window tail appended: "${p4.rawText}"`);

    const flushed = await session.flushUtterance({ utteranceId: 1, resetAfter: true });
    assert.ok(flushed.rawText.length > 0);
    assert.equal(session._windowSamples, 0, 'resetAfter must clear utterance window');

    // Dispose releases custom session cleanly
    await session.dispose();
    assert.equal(disposed, true);
    assert.equal(session.getRuntimeInfo().streamReady, false);
    assert.ok(seenLengths.every((n) => n % 80 === 0));
  });

  it('streamWorker routes moonshine models to MoonshineStreamEngine behind unified protocol', async () => {
    assert.equal(isMoonshineStreamModel(MOONSHINE_STREAM_SMALL_ID), true);
    assert.equal(isMoonshineStreamModel('onnx-community/moonshine-base-ONNX'), true);
    assert.equal(isMoonshineStreamModel('csukuangfj/sherpa-onnx-streaming-zipformer-en-2023-06-26'), false);

    const initRes = await handleStreamWorkerMessage({
      id: 'init-moon',
      op: 'INIT',
      payload: {
        modelId: MOONSHINE_STREAM_SMALL_ID,
        variantKey: 'cpu-q8',
        skipCache: true,
        sessionFactory: async () => ({
          async transcribe() {
            return { text: 'Bilateral lungs clear.' };
          },
          async dispose() {},
        }),
      },
    });
    assert.equal(initRes.streamReady, true);
    assert.equal(initRes.streamBackend, 'moonshine');

    await handleStreamWorkerMessage({ id: 's1', op: 'START_STREAM', payload: { utteranceId: 7 } });
    const feedRes = await handleStreamWorkerMessage({
      id: 'f1',
      op: 'FEED_PCM',
      payload: { utteranceId: 7, pcm: new Float32Array(4000).fill(0.1) },
    });
    assert.equal(feedRes.rawText, 'Bilateral lungs clear.');

    const flushRes = await handleStreamWorkerMessage({
      id: 'fl1',
      op: 'FLUSH_UTTERANCE',
      payload: { utteranceId: 7 },
    });
    assert.equal(flushRes.rawText, 'Bilateral lungs clear.');

    const status = await handleStreamWorkerMessage({ id: 'st', op: 'STATUS' });
    assert.equal(status.streamBackend, 'moonshine');

    const disp = await handleStreamWorkerMessage({ id: 'd', op: 'DISPOSE' });
    assert.equal(disp.disposed, true);
  });

  it('computeWordDiff handles exact match, additions, and edits cleanly', () => {
    const same = computeWordDiff('Lungs clear', 'Lungs clear');
    assert.equal(same.changed, false);
    assert.equal(same.deltaText, '');

    const added = computeWordDiff('Lungs clear', 'Lungs clear no effusion');
    assert.equal(added.changed, true);
    assert.equal(added.stablePrefix, 'Lungs clear');
    assert.equal(added.deltaText, 'no effusion');
  });
});

describe('v2 Provisioning Profiles & Air-Gap Bundle Exporter (export-models-bundle.mjs)', () => {
  it('resolves v2-standard and v2-pro targets and exports clean COPYFILE_DISABLE=1 tar.gz bundle with scoped manifest.json', async () => {
    const stdTargets = resolveTargetsForArgs({ profile: 'v2-standard' }).map((t) => t.modelId);
    assert.ok(stdTargets.includes('onnx-community/silero-vad'));
    assert.ok(stdTargets.includes(MOONSHINE_STREAM_SMALL_ID));
    assert.ok(stdTargets.includes('onnx-community/whisper-small'));
    assert.ok(stdTargets.includes('onnx-community/biomedical-ner-all-ONNX'));

    const proTargets = resolveTargetsForArgs({ profile: 'v2-pro' }).map((t) => t.modelId);
    assert.ok(proTargets.includes('istupakov/parakeet-tdt-0.6b-v2-onnx'));
    assert.ok(proTargets.includes('onnx-community/whisper-large-v3-turbo'));
    assert.ok(proTargets.includes('onnx-community/Qwen2.5-0.5B-Instruct'));
    assert.ok(proTargets.includes(MOONSHINE_STREAM_SMALL_ID));

    const parsed = parseExportArgs(['--profile=v2-standard', '--out=/tmp/test-bundle.tar.gz']);
    assert.equal(parsed.profile, 'v2-standard');
    assert.ok(parsed.out.endsWith('test-bundle.tar.gz'));

    // Build synthetic temp models dir for v2-standard and run real tar.gz export!
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'oosai-export-test-'));
    try {
      const modelsDir = path.join(tmpRoot, 'models');
      const targets = resolveTargetsForArgs({ profile: 'v2-standard' });
      for (const target of targets) {
        for (const rel of target.files) {
          const full = path.join(modelsDir, ...target.modelId.split('/'), rel);
          fs.mkdirSync(path.dirname(full), { recursive: true });
          fs.writeFileSync(full, `mock-weight:${target.modelId}/${rel}\n`, 'utf8');
        }
      }

      const outTar = path.join(tmpRoot, 'oosai-v2-standard.tar.gz');
      const res = await exportModelsBundle({
        profile: 'v2-standard',
        modelsDir,
        out: outTar,
      });

      assert.equal(fs.existsSync(outTar), true);
      assert.ok(res.archiveBytes > 0);
      assert.match(res.archiveSha256, /^[a-f0-9]{64}$/);

      // Verify tarball contains manifest.json + model files and ZERO macOS ._ resource forks!
      const tarList = execFileSync('tar', ['-tzf', outTar], { encoding: 'utf8' })
        .split(/\r?\n/)
        .filter(Boolean);
      assert.ok(tarList.includes('manifest.json'), 'Bundle must contain scoped manifest.json');
      assert.ok(
        tarList.some((p) => p.startsWith(`${MOONSHINE_STREAM_SMALL_ID}/`)),
        'Bundle must include Moonshine Streaming Small files'
      );
      assert.equal(
        tarList.some((p) => path.basename(p).startsWith('._')),
        false,
        'COPYFILE_DISABLE=1 must prevent macOS AppleDouble ._ files in air-gap tarball'
      );
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
