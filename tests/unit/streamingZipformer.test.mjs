import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as ort from 'onnxruntime-web/wasm';

import {
  formatStreamingClinicalText,
  normalizeSpokenClinicalNumbers,
  splitCommandHoldback,
  computeIncrementalTextDiff,
  resolvePolishReplacementSpan,
} from '../../shared/streamingFormatter.js';
import {
  DEFAULT_STREAMING_MODEL_ID,
  MODEL_COMPONENTS,
  MODEL_PROFILES,
  CLIENT_CACHE_HARD_CEILING_MB,
  CLIENT_CACHE_BYTES_PER_MB,
  selectProfileForHardware,
  getModelSpec,
} from '../../shared/modelCatalog.js';
import { resolveEffectiveSttModel } from '../../extension/src/common/policyConfig.js';
import {
  KaldiFbank80,
  BpeContextGraph,
  parseOnnxMetadataProps,
  buildClinicalHotwords,
  initZipformerStream,
  startZipformerUtterance,
  feedZipformerPcm,
  flushZipformerUtterance,
  updateZipformerHotwords,
  getZipformerRuntimeInfo,
  disposeZipformerStream,
} from '../../extension/src/wasm/zipformerEngine.js';
import { handleMessage as handleStreamWorkerMessage } from '../../extension/src/workers/streamWorker.js';
import { ExtensionMicEngine } from '../../extension/src/offscreen/micEngine.js';
import { buildLasaIndex } from '../../shared/terminologyEngine.js';
import { applyTermCorrections, DEFAULT_TERM_CORRECTIONS } from '../../shared/termCorrections.js';
import { runPreflight, getProfileFiles } from '../../deploy/preflight.mjs';
import { resolveTargetsForArgs, generateManifest, verifyModelsDir } from '../../scripts/download-whisper-model.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const ZIPFORMER_DIR = path.join(ROOT, 'backend', 'data', 'models', DEFAULT_STREAMING_MODEL_ID);
const ORT_DIST_DIR = path.join(ROOT, 'node_modules', 'onnxruntime-web', 'dist');

function readWavFloat32(wavPath) {
  const buf = fs.readFileSync(wavPath);
  let off = 12;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const sz = buf.readUInt32LE(off + 4);
    if (id === 'data') {
      const pcm16 = new Int16Array(buf.buffer, buf.byteOffset + off + 8, Math.floor(sz / 2));
      const f32 = new Float32Array(pcm16.length);
      for (let i = 0; i < pcm16.length; i++) f32[i] = pcm16[i] / 32768;
      return f32;
    }
    off += 8 + sz + (sz % 2);
  }
  throw new Error(`WAV missing data chunk: ${wavPath}`);
}

function makeSpeechFrame(len = 640, amp = 0.25, freqHz = 340, sampleRate = 16000) {
  const out = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    out[i] = amp * Math.sin((2 * Math.PI * freqHz * i) / sampleRate);
  }
  return out;
}

// ---------------- 1. shared/streamingFormatter.js ----------------

test('streamingFormatter: formats clinical vitals, dosages, percentages, ages, acronyms & sentence casing', () => {
  assert.equal(
    formatStreamingClinicalText('BLOOD PRESSURE ONE TWENTY EIGHT OVER EIGHTY'),
    'Blood pressure 128/80'
  );
  assert.equal(
    formatStreamingClinicalText('PULSE EIGHTY FOUR PER MINUTE SPO2 NINETY EIGHT PERCENT'),
    'Pulse 84/min SpO2 98%'
  );
  assert.equal(
    formatStreamingClinicalText('PRESCRIBE TABLET DOLO SIX HUNDRED FIFTY MILLIGRAMS FOR FIVE DAYS'),
    'Prescribe tablet dolo 650 mg for 5 days'
  );
  assert.equal(
    formatStreamingClinicalText('FIFTY TWO YEAR OLD MALE WITH HBA1C SEVEN POINT TWO'),
    '52-year-old male with HbA1c 7.2'
  );
  assert.equal(
    formatStreamingClinicalText('TEMPERATURE NINETY EIGHT POINT SIX'),
    'Temperature 98.6'
  );
  assert.equal(
    formatStreamingClinicalText('CXR AND MRI OF L4 L5 SHOW NORMAL BP AND ECG'),
    'CXR and MRI of L4 L5 show normal BP and ECG'
  );
  // Protect everyday non-clinical "one"
  assert.equal(
    formatStreamingClinicalText('HE IS ONE OF THE PATIENTS'),
    'He is one of the patients'
  );
  // Mid-sentence continuation must NOT capitalize initial lowercase word
  assert.equal(
    formatStreamingClinicalText('NO PLEURAL EFFUSION', { previousText: 'Bilateral lungs are clear,' }),
    'no pleural effusion'
  );
  // Sentence start after period or newline DOES capitalize
  assert.equal(
    formatStreamingClinicalText('NO PNEUMOTHORAX', { previousText: 'Lungs are clear. ' }),
    'No pneumothorax'
  );
  assert.equal(
    formatStreamingClinicalText('NO PNEUMOTHORAX', { previousText: 'Findings:\n\n' }),
    'No pneumothorax'
  );
  // Mixed-case Whisper output is not lowercased
  assert.equal(
    formatStreamingClinicalText('Patient Dr. Sharma prescribed Azithromycin 500 mg.'),
    'Patient Dr. Sharma prescribed Azithromycin 500 mg.'
  );
  // Empty / whitespace boundary
  assert.equal(formatStreamingClinicalText('   '), '');
  assert.equal(normalizeSpokenClinicalNumbers(''), '');
});

test('streamingFormatter: splitCommandHoldback holds 1-word, 2-word complete & 2-word partial command prefixes safely', () => {
  // Complete 2-word commands
  assert.deepEqual(splitCommandHoldback('LUNGS ARE CLEAR FULL STOP'), {
    stableRaw: 'LUNGS ARE CLEAR',
    heldBackRaw: 'FULL STOP',
  });
  assert.deepEqual(splitCommandHoldback('SCRATCH THAT'), {
    stableRaw: '',
    heldBackRaw: 'SCRATCH THAT',
  });
  assert.deepEqual(splitCommandHoldback('STOP DICTATION'), {
    stableRaw: '',
    heldBackRaw: 'STOP DICTATION',
  });
  // 2-word partial mid-word command prefixes (must NEVER flash literally in clinical fields!)
  assert.deepEqual(splitCommandHoldback('LUNGS ARE CLEAR FULL STO'), {
    stableRaw: 'LUNGS ARE CLEAR',
    heldBackRaw: 'FULL STO',
  });
  assert.deepEqual(splitCommandHoldback('NEW PARAGRA'), {
    stableRaw: '',
    heldBackRaw: 'NEW PARAGRA',
  });
  assert.deepEqual(splitCommandHoldback('STOP DIC'), {
    stableRaw: '',
    heldBackRaw: 'STOP DIC',
  });
  assert.deepEqual(splitCommandHoldback('SCRATCH TH'), {
    stableRaw: '',
    heldBackRaw: 'SCRATCH TH',
  });
  assert.deepEqual(splitCommandHoldback('QUESTION MA'), {
    stableRaw: '',
    heldBackRaw: 'QUESTION MA',
  });
  // 1-word command prefixes
  assert.deepEqual(splitCommandHoldback('LUNGS CLEAR FULL'), {
    stableRaw: 'LUNGS CLEAR',
    heldBackRaw: 'FULL',
  });
  assert.deepEqual(splitCommandHoldback('NEW'), {
    stableRaw: '',
    heldBackRaw: 'NEW',
  });
  // Non-command clinical phrases must NOT be falsely held back
  assert.deepEqual(splitCommandHoldback('NEW PATIENT PRESENTS WITH FEVER'), {
    stableRaw: 'NEW PATIENT PRESENTS WITH FEVER',
    heldBackRaw: '',
  });
  assert.deepEqual(splitCommandHoldback('FULL BLOOD COUNT'), {
    stableRaw: 'FULL BLOOD COUNT',
    heldBackRaw: '',
  });
  assert.deepEqual(splitCommandHoldback('STOP THE MEDICATION'), {
    stableRaw: 'STOP THE MEDICATION',
    heldBackRaw: '',
  });
  assert.deepEqual(splitCommandHoldback(''), { stableRaw: '', heldBackRaw: '' });
});

test('streamingFormatter: computeIncrementalTextDiff computes minimal zero-flicker suffix patches', () => {
  assert.deepEqual(computeIncrementalTextDiff('Bilateral', 'Bilateral lungs'), {
    commonPrefixLen: 9,
    deleteBeforeCount: 0,
    insertText: ' lungs',
    noOp: false,
  });
  assert.deepEqual(computeIncrementalTextDiff('By', 'Bilateral'), {
    commonPrefixLen: 1,
    deleteBeforeCount: 1,
    insertText: 'ilateral',
    noOp: false,
  });
  assert.deepEqual(computeIncrementalTextDiff('Same text', 'Same text'), {
    commonPrefixLen: 9,
    deleteBeforeCount: 0,
    insertText: '',
    noOp: true,
  });
  assert.deepEqual(computeIncrementalTextDiff('Bilateral lungs', 'Bilateral'), {
    commonPrefixLen: 9,
    deleteBeforeCount: 6,
    insertText: '',
    noOp: false,
  });
});

// ---------------- 2. KaldiFbank80, BpeContextGraph, LASA Hotwords & ONNX Metadata ----------------

test('zipformerEngine: KaldiFbank80 online chunked streaming matches single-shot extraction identically', () => {
  // Synthesize 1.2s multi-harmonic signal
  const totalSamples = 19200;
  const signal = new Float32Array(totalSamples);
  for (let i = 0; i < totalSamples; i++) {
    signal[i] =
      0.2 * Math.sin((2 * Math.PI * 220 * i) / 16000) +
      0.15 * Math.sin((2 * Math.PI * 880 * i) / 16000) +
      0.08 * Math.cos((2 * Math.PI * 2400 * i) / 16000);
  }

  const fbOneShot = new KaldiFbank80();
  fbOneShot.acceptWaveform(signal);

  const fbChunked = new KaldiFbank80();
  // Feed in 40 ms (640 sample) live worklet chunks
  for (let p = 0; p < signal.length; p += 640) {
    fbChunked.acceptWaveform(signal.subarray(p, Math.min(signal.length, p + 640)));
  }

  assert.equal(fbChunked.availableFrames, fbOneShot.availableFrames);
  assert.ok(fbChunked.availableFrames > 100, `Expected >100 frames for 1.2s audio, got ${fbChunked.availableFrames}`);

  const win1 = fbOneShot.readWindowAndAdvance(45, 32);
  const win2 = fbChunked.readWindowAndAdvance(45, 32);
  assert.equal(win1.length, 45 * 80);
  assert.equal(win2.length, 45 * 80);

  let maxDiff = 0;
  for (let i = 0; i < win1.length; i++) {
    const d = Math.abs(win1[i] - win2[i]);
    if (d > maxDiff) maxDiff = d;
  }
  assert.ok(maxDiff < 1e-5, `Chunked KaldiFbank80 drifted from single-shot by ${maxDiff}`);

  // Edge cases: empty / short input (< 400 samples = 25ms) yields 0 frames; reset clears buffer
  fbChunked.reset();
  assert.equal(fbChunked.availableFrames, 0);
  assert.equal(fbChunked.acceptWaveform(new Float32Array(200)), 0);
  assert.equal(fbChunked.readWindowAndAdvance(45, 32), null);
});

test('zipformerEngine: BpeContextGraph Aho-Corasick matching & Sherpa-ONNX finalizeScore penalty', () => {
  const cg = new BpeContextGraph(1.5);
  assert.equal(cg.addPhrase([10]), false, 'Single-token phrases must be rejected');
  assert.equal(cg.addPhrase([10, 20, 30]), true);
  assert.equal(cg.addPhrase([20, 40]), true);
  cg.finalize();

  // Partial match: 10 -> 20 accumulates +1.5 + +1.5 = +3.0
  const s1 = cg.forwardOneStep(cg.root, 10);
  assert.equal(s1.score, 1.5);
  assert.equal(cg.finalizeScore(s1.nextState), -1.5, 'Incomplete prefix must be penalized at utterance end');

  const s2 = cg.forwardOneStep(s1.nextState, 20);
  assert.equal(s2.score, 1.5);
  assert.equal(cg.finalizeScore(s2.nextState), -3.0);

  // Completing [10, 20, 30] awards final +1.5 and resets cleanly to root with 0 finalize penalty
  const s3 = cg.forwardOneStep(s2.nextState, 30);
  assert.equal(s3.score, 1.5);
  assert.equal(s3.nextState, cg.root);
  assert.equal(cg.finalizeScore(s3.nextState), 0);

  // Failure-link transition: [10, 20] followed by 40 matches [20, 40] cleanly!
  const sFail = cg.forwardOneStep(s2.nextState, 40);
  assert.equal(sFail.nextState, cg.root);
  assert.equal(sFail.score, 0, 'net score moves from 3.0 -> 3.0 upon completing 2-token suffix [20, 40]');

  // Complete miss refunds accumulated partial prefix credit
  const sMiss = cg.forwardOneStep(s1.nextState, 99);
  assert.equal(sMiss.nextState, cg.root);
  assert.equal(sMiss.score, -1.5);
});

test('zipformerEngine: buildClinicalHotwords strictly excludes ISMP LASA drug pairs & clinical contrasts', () => {
  const lasaIdx = buildLasaIndex();
  const hotwords = buildClinicalHotwords({
    personalTerms: [
      'Celexa',
      'Celebrex',
      'Prednisone',
      'Prednisolone',
      'Metformin',
      'Metronidazole',
      'Hypertension',
      'Hypotension',
      'Left pleural effusion',
      'Right pleural effusion',
      'Costophrenic angle',
      'Cardiomegaly',
      'Azithromycin',
    ],
    specialtyTerms: ['Pneumothorax', 'Atelectasis', 'Benign mass', 'Malignant mass', 'Dolo'],
    lasaIndex: lasaIdx,
  });

  const set = new Set(hotwords);
  // Built-in spoken commands & safe clinical terms MUST be included
  assert.ok(set.has('SCRATCH THAT'));
  assert.ok(set.has('STOP DICTATION'));
  assert.ok(set.has('COSTOPHRENIC ANGLE'));
  assert.ok(set.has('CARDIOMEGALY'));
  assert.ok(set.has('AZITHROMYCIN'));
  assert.ok(set.has('PNEUMOTHORAX'));
  assert.ok(set.has('ATELECTASIS'));
  assert.ok(set.has('DOLO'));

  // ISMP LASA drugs & clinical opposites MUST be strictly excluded!
  for (const forbidden of [
    'CELEXA',
    'CELEBREX',
    'PREDNISONE',
    'PREDNISOLONE',
    'METFORMIN',
    'METRONIDAZOLE',
    'HYPERTENSION',
    'HYPOTENSION',
    'LEFT PLEURAL EFFUSION',
    'RIGHT PLEURAL EFFUSION',
    'BENIGN MASS',
    'MALIGNANT MASS',
  ]) {
    assert.ok(!set.has(forbidden), `LASA / clinical-contrast term must NOT be boosted as hotword: ${forbidden}`);
  }
});

test('zipformerEngine: parseOnnxMetadataProps handles empty buffers and real Zipformer2 encoder metadata', () => {
  assert.deepEqual(parseOnnxMetadataProps(new Uint8Array(0)), {});
  const encPath = path.join(ZIPFORMER_DIR, 'encoder-epoch-99-avg-1-chunk-16-left-128.int8.onnx');
  if (fs.existsSync(encPath)) {
    const meta = parseOnnxMetadataProps(fs.readFileSync(encPath));
    assert.equal(Number.parseInt(meta.T, 10), 45);
    assert.equal(Number.parseInt(meta.decode_chunk_len, 10), 32);
  }
});

// ---------------- 3. Real ONNX Runtime Web WASM Streaming Inference ----------------

test('zipformerEngine: real ONNX WASM streaming decodes clinical benchmark WAV fast (< 150 ms/chunk) with word-by-word stability', async (t) => {
  const encPath = path.join(ZIPFORMER_DIR, 'encoder-epoch-99-avg-1-chunk-16-left-128.int8.onnx');
  if (!fs.existsSync(encPath)) {
    t.skip(`Streaming Zipformer ONNX weights not provisioned locally at ${encPath}`);
    return;
  }
  const benchWav = path.join(ROOT, 'tests', 'e2e', 'audio', 'benchmark', 'rad_01_rishi.wav');
  const radWav = fs.existsSync(benchWav)
    ? benchWav
    : path.join(ROOT, 'tests', 'e2e', 'audio', 'demo_radiology_cxr.wav');
  assert.ok(fs.existsSync(radWav), `Radiology test WAV missing: ${radWav}`);

  // Configure ORT WASM from local node_modules (zero internet)
  ort.env.wasm.wasmBinary = new Uint8Array(
    fs.readFileSync(path.join(ORT_DIST_DIR, 'ort-wasm-simd-threaded.jsep.wasm'))
  ).buffer;
  ort.env.wasm.wasmPaths = {
    mjs: `file://${path.join(ORT_DIST_DIR, 'ort-wasm-simd-threaded.jsep.mjs')}`,
    wasm: `file://${path.join(ORT_DIST_DIR, 'ort-wasm-simd-threaded.jsep.wasm')}`,
  };
  ort.env.wasm.numThreads = 1;

  const modelBuffers = {
    tokens: fs.readFileSync(path.join(ZIPFORMER_DIR, 'tokens.txt')),
    encoder: fs.readFileSync(encPath),
    decoder: fs.readFileSync(path.join(ZIPFORMER_DIR, 'decoder-epoch-99-avg-1-chunk-16-left-128.onnx')),
    joiner: fs.readFileSync(path.join(ZIPFORMER_DIR, 'joiner-epoch-99-avg-1-chunk-16-left-128.int8.onnx')),
  };

  const hotwords = buildClinicalHotwords({
    specialtyTerms: [
      'chest x ray',
      'bilateral',
      'pleural effusion',
      'pneumothorax',
      'costophrenic angle',
      'cardiomegaly',
      'mediastinal',
    ],
  });

  try {
    const info = await initZipformerStream('', { modelBuffers, skipCache: true, hotwords });
    assert.equal(info.streamReady, true);
    assert.equal(info.chunkT, 45);
    assert.equal(info.decodeChunkLen, 32);
    assert.ok(info.hotwordCount >= 10);

    const pcm = readWavFloat32(radWav);
    await startZipformerUtterance({ utteranceId: 77, hotwords });

    const partials = [];
    const stablePartials = [];
    let totalComputeMs = 0;
    let totalChunks = 0;

    // Feed live 120 ms slices (identical to micEngine STREAM_FEED_MIN_SAMPLES)
    for (let p = 0; p < pcm.length; p += 1920) {
      const slice = pcm.subarray(p, Math.min(pcm.length, p + 1920));
      const res = await feedZipformerPcm(slice, { utteranceId: 77 });
      if (res.chunksDecoded > 0) {
        totalChunks += res.chunksDecoded;
        totalComputeMs += res.computeMs;
      }
      if (res.changed && res.rawText) partials.push(res.rawText);
      if (res.stableRawText && stablePartials[stablePartials.length - 1] !== res.stableRawText) {
        stablePartials.push(res.stableRawText);
      }
    }

    const flushed = await flushZipformerUtterance({ utteranceId: 77, tailSilenceSec: 0.55 });
    const avgMsPerChunk = totalChunks > 0 ? totalComputeMs / totalChunks : 999;

    assert.ok(partials.length >= 4, `Expected progressive live word-by-word partials, got ${partials.length}`);
    assert.ok(stablePartials.length >= 3, `Expected word-complete stable partials, got ${stablePartials.length}`);
    assert.ok(
      avgMsPerChunk < 150,
      `Zipformer2 CPU WASM must run far faster than 320 ms/chunk real-time (got ${avgMsPerChunk.toFixed(1)} ms/chunk)`
    );

    const formatted = formatStreamingClinicalText(flushed.rawText);
    const corrected = applyTermCorrections(formatted, DEFAULT_TERM_CORRECTIONS).text;
    assert.match(corrected, /cardiomegaly|costophrenic|effusion|chest|x-ray/i, `Unexpected transcript: ${corrected}`);

    // Verify dynamic hotword update rejects LASA drugs even when passed directly
    const upd = await updateZipformerHotwords(['CELEXA', 'CELEBREX', 'PNEUMOTHORAX', 'ATELECTASIS']);
    assert.equal(upd.ok, true);
    assert.equal(upd.hotwordCount, 2, 'LASA drugs must be stripped inside rebuildContextGraph too');
  } finally {
    const disp = await disposeZipformerStream();
    assert.equal(disp.disposed, true);
    assert.equal(getZipformerRuntimeInfo().streamReady, false);
  }
});

// ---------------- 4. streamWorker.js Message Protocol ----------------

test('streamWorker: handles STATUS, RESET_STREAM, UPDATE_HOTWORDS, DISPOSE, error codes & unknown op', async () => {
  await disposeZipformerStream();

  const status = await handleStreamWorkerMessage({ id: 1, op: 'STATUS' });
  assert.equal(status.streamReady, false);
  assert.equal(status.downloading, false);

  await assert.rejects(
    () => handleStreamWorkerMessage({ id: 2, op: 'START_STREAM', payload: { utteranceId: 1 } }),
    (err) => err?.code === 'STREAM_NOT_READY'
  );
  await assert.rejects(
    () =>
      handleStreamWorkerMessage({
        id: 3,
        op: 'FEED_PCM',
        payload: { utteranceId: 1, pcm: new Float32Array(1920) },
      }),
    (err) => err?.code === 'STREAM_NOT_READY'
  );

  const flushedWhenIdle = await handleStreamWorkerMessage({
    id: 4,
    op: 'FLUSH_UTTERANCE',
    payload: { utteranceId: 1 },
  });
  assert.equal(flushedWhenIdle.rawText, '');

  const reset = await handleStreamWorkerMessage({ id: 5, op: 'RESET_STREAM', payload: { utteranceId: 0 } });
  assert.equal(reset.ok, true);

  const cancel = await handleStreamWorkerMessage({ id: 6, op: 'CANCEL_DOWNLOAD' });
  assert.equal(cancel.cancelled, false);

  await assert.rejects(
    () => handleStreamWorkerMessage({ id: 7, op: 'NON_EXISTENT_OP' }),
    /Unsupported streamWorker op/
  );
});

// ---------------- 5. ExtensionMicEngine Streaming + Non-Blocking Polish + Fallback ----------------

test('micEngine: true word-by-word streaming runs live partials without blocking on slow background Whisper polish', async () => {
  const events = [];
  let polishResolver = null;
  const polishCalls = [];
  const feedCallsByUtt = new Map();

  const engine = new ExtensionMicEngine(
    (evt) => events.push(evt),
    {
      transcribePcm: async (pcm) => {
        polishCalls.push(pcm.length);
        // Hold Whisper polish open while utterance #2 streams live!
        return new Promise((resolve) => {
          polishResolver = () =>
            resolve({
              text: 'Bilateral lungs are clear, no pleural effusion.',
              latencyMs: 1200,
              modelId: 'Xenova/whisper-base.en',
              engine: 'whisper-base.en-wasm',
            });
        });
      },
      streamStart: async ({ utteranceId }) => {
        feedCallsByUtt.set(utteranceId, 0);
        return { ok: true, utteranceId };
      },
      streamFeedPcm: async (_pcm, { utteranceId }) => {
        const n = (feedCallsByUtt.get(utteranceId) || 0) + 1;
        feedCallsByUtt.set(utteranceId, n);
        if (utteranceId === 1) {
          return {
            ok: true,
            utteranceId,
            rawText: n === 1 ? 'BY LATERAL' : 'BY LATERAL LUNGS ARE CLEAR',
            stableRawText: n === 1 ? 'BY' : 'BY LATERAL LUNGS ARE',
            changed: true,
            computeMs: 28,
            modelId: DEFAULT_STREAMING_MODEL_ID,
          };
        }
        if (utteranceId === 2) {
          return {
            ok: true,
            utteranceId,
            rawText: 'NO PNEUMOTHORAX',
            stableRawText: 'NO',
            changed: true,
            computeMs: 26,
            modelId: DEFAULT_STREAMING_MODEL_ID,
          };
        }
        return {
          ok: true,
          utteranceId,
          rawText: 'SCRATCH THAT',
          stableRawText: 'SCRATCH',
          changed: true,
          computeMs: 22,
          modelId: DEFAULT_STREAMING_MODEL_ID,
        };
      },
      streamFlush: async ({ utteranceId }) => ({
        ok: true,
        utteranceId,
        rawText:
          utteranceId === 1
            ? 'BY LATERAL LUNGS ARE CLEAR'
            : utteranceId === 2
              ? 'NO PNEUMOTHORAX'
              : 'SCRATCH THAT',
        computeMs: 30,
        totalComputeMs: 85,
        modelId: DEFAULT_STREAMING_MODEL_ID,
      }),
      streamReset: async () => ({ ok: true }),
      getStreamRuntimeInfo: () => ({
        streamReady: true,
        modelId: DEFAULT_STREAMING_MODEL_ID,
        engine: 'sherpa-zipformer-wasm',
      }),
      getRuntimeInfo: () => ({
        sttReady: true,
        modelId: 'Xenova/whisper-base.en',
        runtimeBackend: 'wasm',
        sttThreads: 4,
      }),
    }
  );

  // Bypass real browser getUserMedia & inject deterministic VAD
  engine._openMicStream = async () => ({ ok: true, captureMode: 'test-fake' });
  engine.sileroVad.init = async () => ({ ok: true, engine: 'test-rms' });

  const startRes = await engine.start({
    sessionId: 'stream-test-1',
    mode: 'voice-typing',
    backendUrl: 'http://127.0.0.1:8787',
    modelId: 'Xenova/whisper-base.en',
    streamingEnabled: true,
    polishOnPause: true,
    hotwords: ['PLEURAL EFFUSION', 'PNEUMOTHORAX'],
  });
  assert.equal(startRes.ok, true);
  assert.equal(startRes.streamingEnabled, true);
  assert.equal(startRes.polishOnPause, true);
  assert.equal(engine.sileroVad.hangoverMs, 360, 'Streaming mode must use crisp 360 ms VAD hangover');

  const speech = makeSpeechFrame(640, 0.25); // 40 ms @ 16 kHz
  const silence = new Float32Array(640);

  // Utterance 1: 20 frames (800 ms) of speech -> 16 frames (640 ms) of silence to trigger endpoint
  for (let i = 0; i < 20; i++) engine._onIncomingPcm(speech, 16000);
  for (let i = 0; i < 16; i++) engine._onIncomingPcm(silence, 16000);
  await engine.vadChain;
  await engine._streamChain;
  await new Promise((r) => setTimeout(r, 20));

  const u1Partials = events.filter((e) => e.kind === 'stream_partial' && e.utteranceId === 1);
  const u1Final = events.find((e) => e.kind === 'stream_utterance_final' && e.utteranceId === 1);
  assert.ok(u1Partials.length >= 1, 'Utterance 1 must emit live stream_partial events while speaking');
  assert.equal(u1Partials[0].stableRawText, 'BY', 'stream_partial must include word-complete stableRawText');
  assert.ok(u1Final, 'Utterance 1 must emit stream_utterance_final on pause');
  assert.equal(u1Final.willPolish, true);
  assert.equal(polishCalls.length, 1, 'Background Whisper polish must have started for Utterance 1');

  // WHILE Utterance 1's Whisper polish is STILL IN-FLIGHT (unresolved!), speak Utterance 2!
  // Zipformer MUST stream Utterance 2 immediately without waiting for Whisper!
  for (let i = 0; i < 18; i++) engine._onIncomingPcm(speech, 16000);
  await engine.vadChain;
  await engine._streamChain;

  const u2Partials = events.filter((e) => e.kind === 'stream_partial' && e.utteranceId === 2);
  assert.ok(
    u2Partials.length >= 1,
    'Utterance 2 live streaming MUST NOT be blocked by Utterance 1 background Whisper polish'
  );

  // Now resolve Utterance 1's background Whisper polish -> stream_utterance_polish fires!
  polishResolver();
  await new Promise((r) => setTimeout(r, 20));
  const u1Polish = events.find((e) => e.kind === 'stream_utterance_polish' && e.utteranceId === 1);
  assert.ok(u1Polish, 'Background Whisper polish must emit stream_utterance_polish');
  assert.equal(u1Polish.text, 'Bilateral lungs are clear, no pleural effusion.');

  // Live mode switch to dictation-panel + flush Utterance 3 ("SCRATCH THAT") -> must NOT trigger Whisper polish!
  const modeRes = engine.setMode('dictation-panel');
  assert.equal(modeRes.ok, true);
  for (let i = 0; i < 16; i++) engine._onIncomingPcm(speech, 16000);
  for (let i = 0; i < 16; i++) engine._onIncomingPcm(silence, 16000);
  await engine.vadChain;
  await engine._streamChain;
  await new Promise((r) => setTimeout(r, 20));

  const u3Final = events.find((e) => e.kind === 'stream_utterance_final' && e.utteranceId === 3);
  assert.ok(u3Final, 'Utterance 3 must finalize');
  assert.equal(u3Final.mode, 'dictation-panel', 'Mid-session setMode must route subsequent stream events to dictation-panel');
  assert.equal(u3Final.willPolish, false, 'Standalone command "SCRATCH THAT" must skip Whisper polish');
  assert.equal(polishCalls.length, 1, 'Whisper must not be invoked for standalone short spoken command');

  // Stop while active utterance is in-progress -> must flush tail and emit session_stopped
  for (let i = 0; i < 12; i++) engine._onIncomingPcm(speech, 16000);
  await engine.vadChain;
  const stopRes = await engine.stop();
  assert.equal(stopRes.ok, true);
  assert.equal(stopRes.streaming, true);
  assert.ok(events.some((e) => e.kind === 'session_stopped' && e.streaming === true));
});

test('micEngine: transparent fallback to Whisper progressive mode when streaming Zipformer reports MODEL_NOT_FOUND', async () => {
  const events = [];
  const whisperCalls = [];

  const engine = new ExtensionMicEngine(
    (evt) => events.push(evt),
    {
      transcribePcm: async (pcm) => {
        whisperCalls.push(pcm.length);
        return { text: 'Fallback Whisper transcript.', latencyMs: 50, modelId: 'Xenova/whisper-base.en' };
      },
      streamStart: async () => ({ ok: true }),
      streamFeedPcm: async () => {
        const err = new Error('Streaming Zipformer model files not found');
        err.code = 'MODEL_NOT_FOUND';
        throw err;
      },
      streamFlush: async () => ({ ok: true, rawText: '' }),
      getStreamRuntimeInfo: () => ({ streamReady: false }),
      getRuntimeInfo: () => ({ sttReady: true, modelId: 'Xenova/whisper-base.en', runtimeBackend: 'wasm' }),
    }
  );

  engine._openMicStream = async () => ({ ok: true, captureMode: 'test-fake' });
  engine.sileroVad.init = async () => ({ ok: true, engine: 'test-rms' });

  await engine.start({
    sessionId: 'fallback-test-1',
    mode: 'voice-typing',
    backendUrl: 'http://127.0.0.1:8787',
    streamingEnabled: true,
    polishOnPause: true,
  });

  assert.equal(engine._isStreamingModeActive(), true);
  const speech = makeSpeechFrame(640, 0.25);
  for (let i = 0; i < 8; i++) engine._onIncomingPcm(speech, 16000);
  await engine.vadChain;
  await engine._streamChain;

  assert.equal(engine._isStreamingModeActive(), false, 'MODEL_NOT_FOUND must cleanly flip to Whisper fallback');
  assert.equal(engine.sileroVad.hangoverMs, 520, 'Fallback must restore Whisper CPU VAD hangover');

  // Stop should flush audio via Whisper fallback cleanly!
  const stopRes = await engine.stop();
  assert.equal(stopRes.ok, true);
  assert.ok(whisperCalls.length >= 1, 'Whisper fallback must transcribe captured speech cleanly');
});

// ---------------- 6. Model Catalog & Policy Budget Enforcement ----------------

test('modelCatalog & policyConfig: streaming-hybrid and streaming-cpu enforce <= 1 GB budget & policy precedence', () => {
  const ceilingBytes = CLIENT_CACHE_HARD_CEILING_MB * CLIENT_CACHE_BYTES_PER_MB;

  const streamComp = getModelSpec(DEFAULT_STREAMING_MODEL_ID);
  assert.ok(streamComp, 'Zipformer component must exist in MODEL_COMPONENTS');
  assert.equal(streamComp.role, 'stt-stream');
  assert.equal(streamComp.license, 'Apache-2.0');
  assert.equal(MODEL_COMPONENTS['sherpa-zipformer-en'].variants['cpu-int8'].dtype, 'q8');

  for (const pid of ['streaming-hybrid', 'streaming-cpu']) {
    const prof = MODEL_PROFILES[pid];
    assert.ok(prof, `Profile ${pid} must exist`);
    assert.ok(prof.approxTotalBytesCore <= ceilingBytes, `${pid} core must fit <= 1024 MB`);
    assert.ok(prof.approxTotalBytesWithEmbed <= ceilingBytes, `${pid} with embed must fit <= 1024 MB`);
  }

  // streaming-hybrid: live Zipformer + Whisper Base EN polish
  const hybrid = selectProfileForHardware(
    { webgpuAvailable: false, threads: 4 },
    { modelProfile: 'streaming-hybrid', maxClientModelBudgetMB: 1000 }
  );
  assert.equal(hybrid.profileId, 'streaming-hybrid');
  assert.equal(hybrid.enableLiveStreaming, true);
  assert.equal(hybrid.enableWhisperPolishOnPause, true);
  assert.equal(hybrid.streamingOnly, false);
  assert.equal(hybrid.streamModel, DEFAULT_STREAMING_MODEL_ID);
  assert.equal(hybrid.sttModel, 'Xenova/whisper-base.en');
  assert.ok(hybrid.approxTotalBytes <= 1000 * CLIENT_CACHE_BYTES_PER_MB);

  // streaming-cpu: zero-delay streaming ONLY (~70 MB STT, no Whisper polish)
  const cpuOnly = selectProfileForHardware(
    { webgpuAvailable: false, threads: 2 },
    { modelProfile: 'streaming-cpu', maxClientModelBudgetMB: 1000 }
  );
  assert.equal(cpuOnly.profileId, 'streaming-cpu');
  assert.equal(cpuOnly.enableLiveStreaming, true);
  assert.equal(cpuOnly.enableWhisperPolishOnPause, false);
  assert.equal(cpuOnly.streamingOnly, true);
  assert.equal(cpuOnly.streamModel, DEFAULT_STREAMING_MODEL_ID);

  // Budget clamping: 350 MB budget fits standard-cpu core (~309 MiB) but NOT +70 MiB optional streamModel
  const tight = selectProfileForHardware(
    { webgpuAvailable: false, threads: 4, optimalWasmThreads: 4, deviceMemoryGB: 8 },
    { modelProfile: 'standard-cpu', maxClientModelBudgetMB: 350, enableLiveStreaming: true }
  );
  assert.equal(tight.profileId, 'standard-cpu');
  assert.equal(tight.enableLiveStreaming, false, 'Must disable live streaming cleanly if budget is too small');
  assert.equal(tight.streamModel, null);

  // Policy disable toggle respected cleanly
  const disabled = resolveEffectiveSttModel(
    { modelProfile: 'lite', enableLiveStreaming: false, enableWhisperPolishOnPause: false, maxClientModelBudgetMB: 1000 },
    { webgpuAvailable: false, threads: 4 }
  );
  assert.equal(disabled.enableLiveStreaming, false);
  assert.equal(disabled.enableWhisperPolishOnPause, false);
  assert.equal(disabled.streamModel, null);

  // streaming-cpu with oversized Medical-NER (221 MB) under 280 MB budget must keep BioNER & live streaming intact!
  const streamCpuTightNer = selectProfileForHardware(
    { webgpuAvailable: false, threads: 4 },
    {
      modelProfile: 'streaming-cpu',
      nerModel: 'onnx-community/Medical-NER-ONNX',
      maxClientModelBudgetMB: 280,
    }
  );
  assert.equal(streamCpuTightNer.profileId, 'streaming-cpu');
  assert.equal(streamCpuTightNer.nerModel, 'onnx-community/biomedical-ner-all-ONNX');
  assert.equal(streamCpuTightNer.enableLiveStreaming, true);
  assert.equal(streamCpuTightNer.streamModel, DEFAULT_STREAMING_MODEL_ID);
});

// ---------------- 7. Clinical Vitals / Spaced Acronyms / Polish Span Safety ----------------

test('streamingFormatter: fixes SpO2 98% (zero 298% corruption), spaced acronyms, vertebral levels, ranges & phonetic units', () => {
  assert.equal(
    formatStreamingClinicalText('THE VITALS RECORDED P O TWO NINETY EIGHT PER CENT AND B P ONE HUNDRED THIRTY OVER EIGHTY FOUR'),
    'The vitals recorded SpO2 98% and BP 130/84'
  );
  assert.equal(
    formatStreamingClinicalText('S P O TWO NINETY SEVEN PERCENT ON ROOM AIR AND O TWO NINETY EIGHT PERCENT'),
    'SpO2 97% on room air and O2 98%'
  );
  // Must NOT misclassify oral dosing ("p o two tablets") as SpO2!
  assert.equal(
    formatStreamingClinicalText('TAKE TABLET DOLO P O TWO TABLETS'),
    'Take tablet dolo p o 2 tablets'
  );
  // Spaced clinical acronyms & vertebral levels
  assert.equal(
    formatStreamingClinicalText('M R I LUMBAR SPINE SHOWS L FOUR L FIVE DISC BULGE AND C T CHEST WITH E C G'),
    'MRI lumbar spine shows L4 L5 disc bulge and CT chest with ECG'
  );
  assert.equal(
    formatStreamingClinicalText('H B A ONE C SEVEN POINT TWO AND P I RADS FOUR AND B I RADS THREE'),
    'HbA1c 7.2 and PI-RADS four and BI-RADS three'
  );
  // Duration range & Zipformer phonetic milligram variants
  assert.equal(
    formatStreamingClinicalText('PRESCRIBE FIVE HUNDRED MILLIGRANS FOR FIVE TO SEVEN DAYS AND SEVENTY FIVE MILLOGRAMS AND TWENTY MILL OF RAMS'),
    'Prescribe 500 mg for 5 to 7 days and 75 mg and 20 mg'
  );
  // Guard against wild hundred-shorthand > 399 ("seven twenty" must NOT become 720)
  assert.equal(
    formatStreamingClinicalText('AT VAST SEVEN TWENTY MILLIGRAMS'),
    'At vast seven 20 mg'
  );
  // Never merge digit + tens before percent into >100%
  assert.equal(
    formatStreamingClinicalText('TWO NINETY EIGHT PERCENT'),
    'Two 98%'
  );
});

test('streamingFormatter: resolvePolishReplacementSpan enforces exact-offset safety, double-period guard & selection protection', () => {
  // 1. Exact-offset replaces Utterance 1 ("Normal.") without overwriting repeated Utterance 2 ("Normal.")
  const repeatedVal = 'Normal. Heart size normal. Normal.';
  const repSpan = resolvePolishReplacementSpan({
    val: repeatedVal,
    oldText: 'Normal.',
    polishedText: 'Normal lungs.',
    expectedStart: 0,
    selStart: repeatedVal.length,
    selEnd: repeatedVal.length,
    protectedSpans: [[8, repeatedVal.length]],
  });
  assert.equal(repSpan.found, true);
  assert.equal(repSpan.absStart, 0);
  assert.equal(repSpan.absEnd, 7);
  assert.equal(repSpan.polishedText, 'Normal lungs.');
  assert.equal(repSpan.nextSelEnd, repeatedVal.length + 6);

  // 2. Double-period deduplication when Utterance 2 inserted "." right after Utterance 1
  const dblVal = 'Bilateral lungs are clear.';
  const dblSpan = resolvePolishReplacementSpan({
    val: dblVal,
    oldText: 'Bilateral lungs are clear',
    polishedText: 'Bilateral lungs are clear.',
    expectedStart: 0,
    selStart: dblVal.length,
    selEnd: dblVal.length,
  });
  assert.equal(dblSpan.found, false);
  assert.equal(dblSpan.reason, 'NO_OP_AFTER_DEDUP');

  const dblEditVal = 'Mild wrong decoil pacity.';
  const dblEditSpan = resolvePolishReplacementSpan({
    val: dblEditVal,
    oldText: 'Mild wrong decoil pacity',
    polishedText: 'Mild wrong decoy opacity.',
    expectedStart: 0,
    selStart: dblEditVal.length,
    selEnd: dblEditVal.length,
  });
  assert.equal(dblEditSpan.found, true);
  assert.equal(dblEditSpan.polishedText, 'Mild wrong decoy opacity', 'Must strip duplicate trailing period before existing "."');

  // 3. Preserves non-overlapping selection, skips overlapping selection & caret-inside-span
  const selVal = 'Mild wrong decoil pacity. No pneumothorax.';
  const nonOverlap = resolvePolishReplacementSpan({
    val: selVal,
    oldText: 'Mild wrong decoil pacity.',
    polishedText: 'Mild wrong decoy opacity.',
    expectedStart: 0,
    selStart: 26,
    selEnd: 41,
  });
  assert.equal(nonOverlap.found, true);
  assert.equal(nonOverlap.nextSelStart, 26);
  assert.equal(nonOverlap.nextSelEnd, 41);

  const overlap = resolvePolishReplacementSpan({
    val: selVal,
    oldText: 'Mild wrong decoil pacity.',
    polishedText: 'Mild wrong decoy opacity.',
    expectedStart: 0,
    selStart: 5,
    selEnd: 15,
  });
  assert.equal(overlap.found, false);
  assert.equal(overlap.reason, 'SELECTION_OVERLAP');

  const caretInside = resolvePolishReplacementSpan({
    val: selVal,
    oldText: 'Mild wrong decoil pacity.',
    polishedText: 'Mild wrong decoy opacity.',
    expectedStart: 0,
    selStart: 10,
    selEnd: 10,
  });
  assert.equal(caretInside.found, false);
  assert.equal(caretInside.reason, 'CARET_INSIDE_SPAN');
});

test('zipformerEngine: BpeContextGraph supports overlapping prefix phrases & dispose races safely with init', async () => {
  const cg = new BpeContextGraph(1.5);
  assert.equal(cg.addPhrase([10, 20]), true);
  assert.equal(cg.addPhrase([10, 20, 30, 40]), true);
  cg.finalize();

  // Matching shorter prefix [10, 20] keeps its banked +3.0 score even if followed by a non-matching token or EOF
  const a1 = cg.forwardOneStep(cg.root, 10);
  const a2 = cg.forwardOneStep(a1.nextState, 20);
  assert.equal(a1.score + a2.score, 3.0);
  assert.notEqual(a2.nextState, cg.root, 'Non-leaf end node must stay active so longer phrase can still match');
  assert.equal(cg.finalizeScore(a2.nextState), 0, 'Completed shorter phrase must have zero finalize penalty');

  // Extending to [10, 20, 30] and missing on 99 refunds ONLY tentative 30 (+1.5 -> -1.5), keeping banked +3.0!
  const a3 = cg.forwardOneStep(a2.nextState, 30);
  assert.equal(a3.score, 1.5);
  assert.equal(cg.finalizeScore(a3.nextState), -1.5);
  const aMiss = cg.forwardOneStep(a3.nextState, 99);
  assert.equal(aMiss.score, -1.5);
  assert.equal(aMiss.nextState, cg.root);
  assert.equal(a1.score + a2.score + a3.score + aMiss.score, 3.0);

  // Completing the full longer phrase [10, 20, 30, 40] earns full +6.0 and resets to root!
  const a4 = cg.forwardOneStep(a3.nextState, 40);
  assert.equal(a4.nextState, cg.root);
  assert.equal(a1.score + a2.score + a3.score + a4.score, 6.0);

  // Verify disposeZipformerStream racing with in-flight initZipformerStream releases newly created sessions cleanly
  await disposeZipformerStream();
  let releaseCalls = 0;
  let unblockSessions;
  const sessionGate = new Promise((r) => {
    unblockSessions = r;
  });
  const initTask = initZipformerStream('', {
    skipCache: true,
    modelBuffers: {
      tokens: '<blk> 0\n\u2581TEST 1\n',
      encoder: new Uint8Array(8),
      decoder: new Uint8Array(8),
      joiner: new Uint8Array(8),
    },
    sessionFactory: async () => {
      await sessionGate;
      return {
        inputMetadata: [{ name: 'x', shape: [1, 45, 80], type: 'float32' }],
        release: async () => {
          releaseCalls++;
        },
      };
    },
  });
  // Dispose while sessionFactory is still awaiting!
  const dispTask = disposeZipformerStream();
  unblockSessions();
  await dispTask;
  await assert.rejects(() => initTask, (err) => err?.code === 'ABORT_ERR' || err?.name === 'AbortError');
  assert.equal(releaseCalls, 3, 'All 3 sessions created before dispose race must be released without leaking');
  assert.equal(getZipformerRuntimeInfo().streamReady, false);
});

test('micEngine: streamStart MODEL_NOT_FOUND falls back cleanly, notifyStreamReady preserves Whisper info & stop cancels late zombie polish', async () => {
  const events = [];
  let latePolishResolve = null;
  const engine = new ExtensionMicEngine(
    (evt) => events.push(evt),
    {
      transcribePcm: () =>
        new Promise((resolve) => {
          latePolishResolve = () =>
            resolve({ text: 'Late zombie polish', latencyMs: 2500, modelId: 'Xenova/whisper-small' });
        }),
      streamStart: async () => {
        const err = new Error('Model missing on server');
        err.code = 'MODEL_NOT_FOUND';
        throw err;
      },
      streamFeedPcm: async () => ({ ok: true, rawText: '' }),
      streamFlush: async () => ({ ok: true, rawText: '' }),
      getStreamRuntimeInfo: () => ({ streamReady: false, modelId: DEFAULT_STREAMING_MODEL_ID }),
      getRuntimeInfo: () => ({
        sttReady: true,
        modelId: 'onnx-community/whisper-small',
        runtimeBackend: 'wasm',
        sttThreads: 4,
      }),
    }
  );
  engine._openMicStream = async () => ({ ok: true, captureMode: 'test-fake' });
  engine.sileroVad.init = async () => ({ ok: true, engine: 'test-rms' });

  await engine.start({
    sessionId: 'start-fail-1',
    mode: 'voice-typing',
    backendUrl: 'http://127.0.0.1:8787',
    modelId: 'onnx-community/whisper-small',
    streamingEnabled: true,
    polishOnPause: true,
  });

  // notifyStreamReady must preserve loaded Whisper modelId & 4 threads rather than clobbering with Zipformer!
  engine.notifyStreamReady({ modelId: DEFAULT_STREAMING_MODEL_ID });
  const readyEvt = events.find((e) => e.kind === 'stt_ready');
  assert.ok(readyEvt);
  assert.equal(readyEvt.modelId, 'onnx-community/whisper-small');
  assert.equal(readyEvt.sttThreads, 4);
  assert.equal(readyEvt.streamReady, true);
  assert.equal(readyEvt.whisperReady, true);

  // Dynamic hotword update propagates to micEngine
  engine.updateStreamHotwords(['SUBCARINAL', 'ATELECTASIS']);
  assert.deepEqual(engine.streamHotwords, ['SUBCARINAL', 'ATELECTASIS']);

  // Now feed speech -> streamStart rejects MODEL_NOT_FOUND -> must fall back cleanly!
  const speech = makeSpeechFrame(640, 0.25);
  for (let i = 0; i < 6; i++) engine._onIncomingPcm(speech, 16000);
  await engine.vadChain;
  await engine._streamChain;
  assert.equal(engine._isStreamingModeActive(), false, 'streamStart MODEL_NOT_FOUND must trigger fallback');
  await engine.abort();

  // Verify stop() cancels late zombie polish (>900 ms) via workerEpoch increment
  const events2 = [];
  const engine2 = new ExtensionMicEngine(
    (evt) => events2.push(evt),
    {
      transcribePcm: () =>
        new Promise((resolve) => {
          latePolishResolve = () =>
            resolve({ text: 'Late zombie polish', latencyMs: 2500, modelId: 'Xenova/whisper-base.en' });
        }),
      streamStart: async ({ utteranceId }) => ({ ok: true, utteranceId }),
      streamFeedPcm: async (_pcm, { utteranceId }) => ({
        ok: true,
        utteranceId,
        rawText: 'LUNGS ARE CLEAR',
        stableRawText: 'LUNGS ARE',
        changed: true,
        computeMs: 25,
      }),
      streamFlush: async ({ utteranceId }) => ({
        ok: true,
        utteranceId,
        rawText: 'LUNGS ARE CLEAR',
        computeMs: 25,
        totalComputeMs: 50,
      }),
      streamReset: async () => ({ ok: true }),
      getStreamRuntimeInfo: () => ({ streamReady: true, modelId: DEFAULT_STREAMING_MODEL_ID }),
      getRuntimeInfo: () => ({ sttReady: false, modelId: 'Xenova/whisper-base.en', runtimeBackend: 'wasm', sttThreads: 1 }),
    }
  );
  engine2._openMicStream = async () => ({ ok: true, captureMode: 'test-fake' });
  engine2.sileroVad.init = async () => ({ ok: true, engine: 'test-rms' });

  await engine2.start({
    sessionId: 'zombie-polish-1',
    mode: 'voice-typing',
    backendUrl: 'http://127.0.0.1:8787',
    streamingEnabled: true,
    polishOnPause: true,
  });
  const silence = new Float32Array(640);
  for (let i = 0; i < 16; i++) engine2._onIncomingPcm(speech, 16000);
  for (let i = 0; i < 16; i++) engine2._onIncomingPcm(silence, 16000);
  await engine2.vadChain;
  await engine2._streamChain;
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(latePolishResolve, 'Background polish must be in-flight');

  // Stop while polish is still hung (>900 ms) -> stop returns, then resolve hung polish -> MUST NOT emit!
  const stopRes2 = await engine2.stop();
  assert.equal(stopRes2.ok, true);
  latePolishResolve();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(
    events2.filter((e) => e.kind === 'stream_utterance_polish').length,
    0,
    'Late Whisper polish resolving after stop() must NOT emit zombie polish event'
  );
});

test('zipformerEngine: 30-utterance / 120+-chunk real ONNX WASM streaming soak stays fast with stable memory & mid-utterance hotword update', async (t) => {
  const encPath = path.join(ZIPFORMER_DIR, 'encoder-epoch-99-avg-1-chunk-16-left-128.int8.onnx');
  if (!fs.existsSync(encPath)) {
    t.skip(`Streaming Zipformer ONNX weights not provisioned locally at ${encPath}`);
    return;
  }
  const benchWav = path.join(ROOT, 'tests', 'e2e', 'audio', 'benchmark', 'rad_01_rishi.wav');
  const radWav = fs.existsSync(benchWav)
    ? benchWav
    : path.join(ROOT, 'tests', 'e2e', 'audio', 'demo_radiology_cxr.wav');
  assert.ok(fs.existsSync(radWav));

  ort.env.wasm.wasmBinary = new Uint8Array(
    fs.readFileSync(path.join(ORT_DIST_DIR, 'ort-wasm-simd-threaded.jsep.wasm'))
  ).buffer;
  ort.env.wasm.wasmPaths = {
    mjs: `file://${path.join(ORT_DIST_DIR, 'ort-wasm-simd-threaded.jsep.mjs')}`,
    wasm: `file://${path.join(ORT_DIST_DIR, 'ort-wasm-simd-threaded.jsep.wasm')}`,
  };
  ort.env.wasm.numThreads = 1;

  const modelBuffers = {
    tokens: fs.readFileSync(path.join(ZIPFORMER_DIR, 'tokens.txt')),
    encoder: fs.readFileSync(encPath),
    decoder: fs.readFileSync(path.join(ZIPFORMER_DIR, 'decoder-epoch-99-avg-1-chunk-16-left-128.onnx')),
    joiner: fs.readFileSync(path.join(ZIPFORMER_DIR, 'joiner-epoch-99-avg-1-chunk-16-left-128.int8.onnx')),
  };
  const hotwords = buildClinicalHotwords({ specialtyTerms: ['PLEURAL EFFUSION', 'CARDIOMEGALY', 'COSTOPHRENIC ANGLE'] });
  const pcm = readWavFloat32(radWav).subarray(0, 16000 * 2); // 2s clip (~6 chunks/utt x 30 = 180 chunks)

  await initZipformerStream('', { modelBuffers, skipCache: true, hotwords });
  const rssStartMB = process.memoryUsage().rss / (1024 * 1024);
  let totalChunks = 0;
  let totalMs = 0;

  try {
    for (let u = 1; u <= 30; u++) {
      await startZipformerUtterance({ utteranceId: u, hotwords });
      for (let p = 0; p < pcm.length; p += 1920) {
        if (u === 15 && p === 1920 * 4) {
          // Exercise live mid-utterance hotword graph swap!
          const upd = await updateZipformerHotwords(['PNEUMOTHORAX', 'ATELECTASIS', 'SUBCARINAL']);
          assert.equal(upd.ok, true);
        }
        const r = await feedZipformerPcm(pcm.subarray(p, Math.min(pcm.length, p + 1920)), { utteranceId: u });
        totalChunks += r.chunksDecoded;
        totalMs += r.computeMs;
      }
      const fl = await flushZipformerUtterance({ utteranceId: u });
      totalChunks += fl.chunksDecoded;
      totalMs += fl.computeMs;
      assert.ok(fl.rawText.length > 0, `Utterance ${u} produced empty transcript`);
    }
    const rssEndMB = process.memoryUsage().rss / (1024 * 1024);
    const rssDeltaMB = rssEndMB - rssStartMB;
    const avgMs = totalMs / Math.max(1, totalChunks);
    assert.ok(totalChunks >= 120, `Expected >= 120 chunks decoded, got ${totalChunks}`);
    assert.ok(avgMs < 150, `Soak avg chunk time too slow: ${avgMs.toFixed(1)} ms`);
    assert.ok(rssDeltaMB < 120, `WASM RSS grew suspiciously during 30-utterance soak: +${rssDeltaMB.toFixed(1)} MB`);
  } finally {
    await disposeZipformerStream();
  }
});

test('deploy/preflight.mjs: streaming-cpu and streaming-hybrid profile file validation & missing-file failure guards', async () => {
  const flattenTargets = (profile) =>
    resolveTargetsForArgs({ profile })
      .flatMap((t) => t.files.map((f) => `${t.modelId}/${f}`))
      .sort();

  // 1. getProfileFiles matches download-whisper-model.mjs 1:1 for streaming-cpu & streaming-hybrid
  const cpuFiles = getProfileFiles(MODEL_PROFILES['streaming-cpu']).sort();
  assert.deepEqual(cpuFiles, flattenTargets('streaming-cpu'));
  assert.ok(
    cpuFiles.some((f) => f.startsWith(`${DEFAULT_STREAMING_MODEL_ID}/`)),
    'streaming-cpu must check Sherpa Zipformer files'
  );
  assert.equal(
    cpuFiles.some((f) => f.startsWith('Xenova/whisper-tiny.en/') || f.startsWith('Xenova/whisper-base.en/')),
    false,
    'streaming-cpu (streamingOnly=true) must NOT require Whisper files'
  );

  const hybridFiles = getProfileFiles(MODEL_PROFILES['streaming-hybrid']).sort();
  assert.deepEqual(hybridFiles, flattenTargets('streaming-hybrid'));
  assert.ok(
    hybridFiles.some((f) => f.startsWith(`${DEFAULT_STREAMING_MODEL_ID}/`)),
    'streaming-hybrid must check Sherpa Zipformer files'
  );
  assert.ok(
    hybridFiles.some((f) => f.startsWith('Xenova/whisper-base.en/')),
    'streaming-hybrid must check Whisper Base EN files'
  );

  // Fallback check: omitted or mismatched single-variant streamVariant ('int8') still resolves 'cpu-int8'
  const omittedVariantFiles = getProfileFiles({
    ...MODEL_PROFILES['streaming-cpu'],
    streamVariant: undefined,
  }).sort();
  assert.deepEqual(omittedVariantFiles, cpuFiles);
  const aliasVariantFiles = getProfileFiles({
    ...MODEL_PROFILES['streaming-cpu'],
    streamVariant: 'int8',
  }).sort();
  assert.deepEqual(aliasVariantFiles, cpuFiles);

  // Fail-loud check: invalid variant on a multi-variant model must throw instead of silently dropping weights
  assert.throws(
    () =>
      getProfileFiles({
        ...MODEL_PROFILES['pro-webgpu-fp16'],
        sttVariant: 'bogus-variant',
      }),
    /unknown model\/variant/i
  );

  // Helper to populate a temporary synthetic models directory for a target profile
  const populateTargetFiles = (dir, targets) => {
    for (const target of targets) {
      for (const rel of target.files) {
        const full = path.join(dir, ...target.modelId.split('/'), rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, `stub:${target.modelId}/${rel}\n`, 'utf8');
      }
    }
  };

  const makeProdEnv = (dataDir, modelsDir, modelProfile) => ({
    NODE_ENV: 'production',
    OOSAI_HOST: '127.0.0.1',
    OOSAI_PORT: '8787',
    OOSAI_JWT_SECRET: '9f8e7d6c5b4a39281716151413121110aabbccddeeff00112233445566778899',
    OOSAI_ENROLLMENT_KEY: 'HospitalProdEnrollKey_2026_XYZ!',
    OOSAI_TRUST_PROXY: 'loopback',
    OOSAI_SEED_DEMO: '0',
    OOSAI_DATA_DIR: dataDir,
    OOSAI_DB_PATH: path.join(dataDir, 'oosai-lite.sqlite'),
    OOSAI_MODELS_DIR: modelsDir,
    OOSAI_MODEL_PROFILE: modelProfile,
  });

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'oosai-preflight-stream-'));
  try {
    const dbDir = path.join(tmpRoot, 'db');
    fs.mkdirSync(dbDir, { recursive: true });

    // 2. streaming-cpu PASSES with ONLY silero-vad + sherpa-zipformer-en + biomedical-ner-all (zero Whisper!)
    const cpuModelsDir = path.join(tmpRoot, 'models-cpu');
    populateTargetFiles(cpuModelsDir, resolveTargetsForArgs({ profile: 'streaming-cpu' }));
    await generateManifest(cpuModelsDir);
    const cpuPass = runPreflight({ env: makeProdEnv(dbDir, cpuModelsDir, 'streaming-cpu') });
    assert.equal(cpuPass.ok, true, `Expected streaming-cpu preflight to pass, got: ${JSON.stringify(cpuPass.checks)}`);
    assert.equal(cpuPass.checks.find((c) => c.name === 'whisper_models')?.status, 'PASS');
    assert.equal(cpuPass.checks.find((c) => c.name === 'model_manifest')?.status, 'PASS');

    // 3. streaming-cpu FAILS if Zipformer encoder is missing (even if Whisper Tiny EN is present!)
    const cpuMissingZipDir = path.join(tmpRoot, 'models-cpu-missing-zip');
    populateTargetFiles(cpuMissingZipDir, resolveTargetsForArgs({ profile: 'streaming-cpu' }));
    populateTargetFiles(cpuMissingZipDir, resolveTargetsForArgs({ tinyOnly: true }));
    fs.unlinkSync(
      path.join(
        cpuMissingZipDir,
        ...DEFAULT_STREAMING_MODEL_ID.split('/'),
        'encoder-epoch-99-avg-1-chunk-16-left-128.int8.onnx'
      )
    );
    const cpuFail = runPreflight({ env: makeProdEnv(dbDir, cpuMissingZipDir, 'streaming-cpu') });
    assert.equal(cpuFail.ok, false, 'streaming-cpu preflight MUST fail when Zipformer encoder is missing');
    const cpuFailCheck = cpuFail.checks.find((c) => c.name === 'whisper_models');
    assert.equal(cpuFailCheck?.status, 'FAIL');
    assert.match(cpuFailCheck?.detail || '', /encoder-epoch-99-avg-1-chunk-16-left-128\.int8\.onnx/);

    // 4. streaming-hybrid PASSES with silero-vad + sherpa-zipformer-en + whisper-base.en + biomedical-ner-all
    const hybridModelsDir = path.join(tmpRoot, 'models-hybrid');
    populateTargetFiles(hybridModelsDir, resolveTargetsForArgs({ profile: 'streaming-hybrid' }));
    await generateManifest(hybridModelsDir);
    const hybridPass = runPreflight({ env: makeProdEnv(dbDir, hybridModelsDir, 'streaming-hybrid') });
    assert.equal(
      hybridPass.ok,
      true,
      `Expected streaming-hybrid preflight to pass, got: ${JSON.stringify(hybridPass.checks)}`
    );
    assert.equal(hybridPass.checks.find((c) => c.name === 'whisper_models')?.status, 'PASS');
    assert.equal(hybridPass.checks.find((c) => c.name === 'model_manifest')?.status, 'PASS');

    // 5. streaming-hybrid FAILS when Zipformer is missing (even when Whisper Base EN is complete)
    const hybridMissingZipDir = path.join(tmpRoot, 'models-hybrid-missing-zip');
    populateTargetFiles(hybridMissingZipDir, resolveTargetsForArgs({ profile: 'streaming-hybrid' }));
    fs.unlinkSync(path.join(hybridMissingZipDir, ...DEFAULT_STREAMING_MODEL_ID.split('/'), 'tokens.txt'));
    const hybridFailZip = runPreflight({ env: makeProdEnv(dbDir, hybridMissingZipDir, 'streaming-hybrid') });
    assert.equal(hybridFailZip.ok, false, 'streaming-hybrid preflight MUST fail when Zipformer tokens.txt is missing');
    assert.equal(hybridFailZip.checks.find((c) => c.name === 'whisper_models')?.status, 'FAIL');

    // 6. streaming-hybrid FAILS when Whisper Base EN is missing (even when Zipformer is complete)
    const hybridMissingWhisperDir = path.join(tmpRoot, 'models-hybrid-missing-whisper');
    populateTargetFiles(hybridMissingWhisperDir, resolveTargetsForArgs({ profile: 'streaming-hybrid' }));
    fs.unlinkSync(
      path.join(hybridMissingWhisperDir, 'Xenova', 'whisper-base.en', 'onnx', 'encoder_model_quantized.onnx')
    );
    const hybridFailWhisper = runPreflight({ env: makeProdEnv(dbDir, hybridMissingWhisperDir, 'streaming-hybrid') });
    assert.equal(
      hybridFailWhisper.ok,
      false,
      'streaming-hybrid preflight MUST fail when Whisper Base EN encoder is missing'
    );
    assert.equal(hybridFailWhisper.checks.find((c) => c.name === 'whisper_models')?.status, 'FAIL');

    // 7. OOSAI_MODEL_PROFILE=auto (default in .env.example & docker-compose.yml) MUST pass cleanly
    //    when modelsDir holds a complete streaming-cpu OR streaming-hybrid mirror, and FAIL if incomplete!
    const autoCpuPass = runPreflight({ env: makeProdEnv(dbDir, cpuModelsDir, 'auto') });
    assert.equal(
      autoCpuPass.ok,
      true,
      `OOSAI_MODEL_PROFILE=auto must pass for complete streaming-cpu mirror: ${JSON.stringify(autoCpuPass.checks)}`
    );
    assert.match(
      autoCpuPass.checks.find((c) => c.name === 'whisper_models')?.detail || '',
      /Profile "streaming-cpu" complete/
    );

    const autoHybridPass = runPreflight({ env: makeProdEnv(dbDir, hybridModelsDir, 'auto') });
    assert.equal(
      autoHybridPass.ok,
      true,
      `OOSAI_MODEL_PROFILE=auto must pass for complete streaming-hybrid mirror: ${JSON.stringify(autoHybridPass.checks)}`
    );
    assert.match(
      autoHybridPass.checks.find((c) => c.name === 'whisper_models')?.detail || '',
      /Profile "streaming-hybrid" complete/
    );

    const cpuPartialDir = path.join(tmpRoot, 'models-cpu-partial');
    populateTargetFiles(cpuPartialDir, resolveTargetsForArgs({ profile: 'streaming-cpu' }));
    fs.unlinkSync(path.join(cpuPartialDir, ...DEFAULT_STREAMING_MODEL_ID.split('/'), 'tokens.txt'));
    const autoCpuPartialFail = runPreflight({ env: makeProdEnv(dbDir, cpuPartialDir, 'auto') });
    assert.equal(autoCpuPartialFail.ok, false, 'OOSAI_MODEL_PROFILE=auto must FAIL on incomplete streaming-cpu mirror');

    const unknownProf = runPreflight({ env: makeProdEnv(dbDir, cpuModelsDir, 'not-a-profile') });
    assert.equal(unknownProf.ok, false);
    assert.match(
      unknownProf.checks.find((c) => c.name === 'whisper_models')?.detail || '',
      /Unknown OOSAI_MODEL_PROFILE="not-a-profile".*streaming-hybrid.*streaming-cpu/
    );

    // 8. verifyModelsDir MUST reject required target files on disk that are NOT indexed/SHA-256-verified in manifest.json
    const unindexedDir = path.join(tmpRoot, 'models-unindexed-zipformer');
    populateTargetFiles(unindexedDir, resolveTargetsForArgs({ baseOnly: true }));
    await generateManifest(unindexedDir);
    populateTargetFiles(unindexedDir, resolveTargetsForArgs({ profile: 'streaming-cpu' }));
    await assert.rejects(
      () => verifyModelsDir(unindexedDir, resolveTargetsForArgs({ profile: 'streaming-cpu' })),
      /not indexed\/SHA-256 verified in manifest\.json/i
    );
    // Regenerating manifest fixes it and passes verification cleanly
    await generateManifest(unindexedDir);
    const verified = await verifyModelsDir(unindexedDir, resolveTargetsForArgs({ profile: 'streaming-cpu' }));
    assert.ok(verified.verifiedFiles >= 14);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('deploy/docker-entrypoint.sh, env templates & package.json wire streaming profiles & E2E suite', async () => {
  const entrypointPath = path.join(ROOT, 'deploy', 'docker-entrypoint.sh');
  const entrypointSrc = fs.readFileSync(entrypointPath, 'utf8');
  execFileSync('bash', ['-n', entrypointPath], { stdio: 'pipe' });
  assert.match(
    entrypointSrc,
    /\blite\|streaming\|streaming-hybrid\|streaming-cpu\|standard\|standard-cpu\|accent\|accent-cpu\|pro\|pro-webgpu-fp16\|pro-webgpu-fp32\|all\)/,
    'docker-entrypoint.sh case "$PROFILE" must accept streaming|streaming-hybrid|streaming-cpu'
  );

  // Execute real bash entrypoint with invalid profile to confirm fail-closed exit 1 + updated error message
  const badRes = spawnSync('bash', [entrypointPath, 'provision-models'], {
    env: { ...process.env, OOSAI_APP_DIR: ROOT, OOSAI_AUTO_PROVISION_MODELS: 'not-a-valid-profile' },
    encoding: 'utf8',
  });
  assert.equal(badRes.status, 1, 'Invalid OOSAI_AUTO_PROVISION_MODELS must exit 1');
  assert.match(badRes.stderr || '', /streaming\|streaming-hybrid\|streaming-cpu/);

  // Execute real bash entrypoint end-to-end with OOSAI_APP_DIR=ROOT:
  // air-gapped `--from-dir` copy -> idempotent `provision-models` verify fast-path -> `preflight`!
  const tmpEntryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'oosai-entrypoint-e2e-'));
  try {
    const usbSrcDir = path.join(tmpEntryRoot, 'usb-src');
    const targetModelsCpu = path.join(tmpEntryRoot, 'models-cpu');
    const targetModelsHybrid = path.join(tmpEntryRoot, 'models-hybrid');
    const dbDir = path.join(tmpEntryRoot, 'db');
    fs.mkdirSync(dbDir, { recursive: true });

    for (const target of resolveTargetsForArgs({ profile: 'streaming-hybrid' })) {
      for (const rel of target.files) {
        const p = path.join(usbSrcDir, ...target.modelId.split('/'), rel);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, `airgap-stub:${target.modelId}/${rel}\n`, 'utf8');
      }
    }

    // A. Air-gapped provision-models --profile streaming-cpu --from-dir ... copies ONLY streaming-cpu & writes manifest.json
    const copyCpu = spawnSync(
      'bash',
      [entrypointPath, 'provision-models', '--profile', 'streaming-cpu', '--from-dir', usbSrcDir],
      {
        env: { ...process.env, OOSAI_APP_DIR: ROOT, OOSAI_MODELS_DIR: targetModelsCpu },
        encoding: 'utf8',
      }
    );
    assert.equal(copyCpu.status, 0, `provision-models streaming-cpu --from-dir failed: ${copyCpu.stderr}\n${copyCpu.stdout}`);
    assert.equal(
      fs.existsSync(path.join(targetModelsCpu, 'Xenova', 'whisper-base.en')),
      false,
      'streaming-cpu provisioning must NOT copy Whisper Base EN'
    );

    // B. Idempotent OOSAI_AUTO_PROVISION_MODELS=streaming-cpu (and mixed-case/whitespace) passes --verify-only fast path
    for (const profVal of ['streaming-cpu', ' Streaming-CPU ']) {
      const fastCpu = spawnSync('bash', [entrypointPath, 'provision-models'], {
        env: {
          ...process.env,
          OOSAI_APP_DIR: ROOT,
          OOSAI_MODELS_DIR: targetModelsCpu,
          OOSAI_AUTO_PROVISION_MODELS: profVal,
        },
        encoding: 'utf8',
      });
      assert.equal(fastCpu.status, 0, `Idempotent provision-models "${profVal}" failed: ${fastCpu.stderr}\n${fastCpu.stdout}`);
      assert.match(fastCpu.stdout || '', /already present and SHA-256 verified/);
    }

    // C. Real `docker-entrypoint.sh preflight` passes for BOTH OOSAI_MODEL_PROFILE=streaming-cpu AND OOSAI_MODEL_PROFILE=auto
    const basePreflightEnv = {
      ...process.env,
      OOSAI_APP_DIR: ROOT,
      NODE_ENV: 'production',
      OOSAI_HOST: '127.0.0.1',
      OOSAI_PORT: '8787',
      OOSAI_JWT_SECRET: '9f8e7d6c5b4a39281716151413121110aabbccddeeff00112233445566778899',
      OOSAI_ENROLLMENT_KEY: 'HospitalProdEnrollKey_2026_XYZ!',
      OOSAI_TRUST_PROXY: 'loopback',
      OOSAI_SEED_DEMO: '0',
      OOSAI_DATA_DIR: dbDir,
      OOSAI_DB_PATH: path.join(dbDir, 'oosai-lite.sqlite'),
      OOSAI_MODELS_DIR: targetModelsCpu,
    };
    for (const pfProfile of ['streaming-cpu', 'auto']) {
      const pfRes = spawnSync('bash', [entrypointPath, 'preflight'], {
        env: { ...basePreflightEnv, OOSAI_MODEL_PROFILE: pfProfile },
        encoding: 'utf8',
      });
      assert.equal(pfRes.status, 0, `entrypoint preflight (${pfProfile}) failed: ${pfRes.stdout}\n${pfRes.stderr}`);
      assert.match(pfRes.stdout || '', /Profile "streaming-cpu" complete/);
    }

    // D. Air-gapped provision-models --profile streaming-hybrid --from-dir -> idempotent `streaming` & `streaming-hybrid` + preflight
    const copyHybrid = spawnSync(
      'bash',
      [entrypointPath, 'provision-models', '--profile', 'streaming-hybrid', '--from-dir', usbSrcDir],
      {
        env: { ...process.env, OOSAI_APP_DIR: ROOT, OOSAI_MODELS_DIR: targetModelsHybrid },
        encoding: 'utf8',
      }
    );
    assert.equal(copyHybrid.status, 0, `provision-models streaming-hybrid --from-dir failed: ${copyHybrid.stderr}`);

    for (const profVal of ['streaming', 'streaming-hybrid', ' Streaming-Hybrid ']) {
      const fastHyb = spawnSync('bash', [entrypointPath, 'provision-models'], {
        env: {
          ...process.env,
          OOSAI_APP_DIR: ROOT,
          OOSAI_MODELS_DIR: targetModelsHybrid,
          OOSAI_AUTO_PROVISION_MODELS: profVal,
        },
        encoding: 'utf8',
      });
      assert.equal(fastHyb.status, 0, `Idempotent provision-models "${profVal}" failed: ${fastHyb.stderr}\n${fastHyb.stdout}`);
      assert.match(fastHyb.stdout || '', /already present and SHA-256 verified/);
    }

    for (const pfProfile of ['streaming-hybrid', 'auto']) {
      const pfRes = spawnSync('bash', [entrypointPath, 'preflight'], {
        env: { ...basePreflightEnv, OOSAI_MODELS_DIR: targetModelsHybrid, OOSAI_MODEL_PROFILE: pfProfile },
        encoding: 'utf8',
      });
      assert.equal(pfRes.status, 0, `entrypoint preflight (${pfProfile}) failed: ${pfRes.stdout}\n${pfRes.stderr}`);
      assert.match(pfRes.stdout || '', /Profile "streaming-hybrid" complete/);
    }
  } finally {
    fs.rmSync(tmpEntryRoot, { recursive: true, force: true });
  }

  // Env templates & release deployment docs document streaming-hybrid & streaming-cpu
  const rootEnv = fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8');
  assert.match(rootEnv, /streaming-hybrid/);
  assert.match(rootEnv, /streaming-cpu/);
  assert.match(rootEnv, /Streaming Zipformer/);

  const deployEnv = fs.readFileSync(path.join(ROOT, 'deploy', 'oosai-lite.env.example'), 'utf8');
  assert.match(deployEnv, /streaming-hybrid/);
  assert.match(deployEnv, /streaming-cpu/);
  assert.match(deployEnv, /Streaming Zipformer/);

  const relDoc = fs.readFileSync(path.join(ROOT, 'docs', 'RELEASE-DEPLOYMENT.md'), 'utf8');
  assert.match(relDoc, /streaming-hybrid/);
  assert.match(relDoc, /streaming-cpu/);

  // package.json test:e2e includes streaming-options-races-e2e.test.mjs
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.match(pkg.scripts['test:e2e'], /tests\/e2e\/streaming-options-races-e2e\.test\.mjs/);
});
