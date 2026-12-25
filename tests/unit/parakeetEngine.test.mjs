import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  PARAKEET_MODEL_ID,
  ParakeetTdtEngine,
  parseParakeetVocab,
  reconstructParakeetWords,
} from '../../extension/src/wasm/parakeetEngine.js';
import {
  disposeSttPipeline,
  getSttRuntimeInfo,
  initWasmStt,
  mergeFormularyPromptTerms,
  transcribeAudioInBrowser,
} from '../../extension/src/wasm/sttEngine.js';

const MOCK_VOCAB = [
  '▁Start 0',
  '▁Fora 1',
  'cort 2',
  '▁200 3',
  '▁Rotacaps. 4',
  '<blk> 5',
].join('\n');

function makeMockParakeetHarness({
  steps,
  encodedFrames = 6,
  warmupDelayMs = 10,
  failWebGpuEncoder = false,
} = {}) {
  const vocabSize = 6;
  const numDurations = 5;
  let clock = 0;

  const modelLoader = async (relFile) => {
    if (relFile === 'config.json') {
      return new TextEncoder().encode(
        JSON.stringify({
          blank_id: 5,
          durations: [0, 1, 2, 3, 4],
          pred_rnn_layers: 2,
          pred_hidden: 4,
          frame_stride_ms: 80,
        })
      );
    }
    if (relFile === 'vocab.txt') {
      return new TextEncoder().encode(MOCK_VOCAB);
    }
    return new Uint8Array([1, 2, 3]);
  };

  let callStep = 0;
  let isWarmup = true;
  const observedFrames = [];
  const observedTargets = [];

  const sessionFactory = async ({ role, executionProviders }) => {
    if (role === 'encoder' && executionProviders.includes('webgpu') && failWebGpuEncoder) {
      throw new Error('Mock WebGPU adapter rejected FastConformer int8 graph');
    }
    if (role === 'preprocessor') {
      return {
        async run(feeds) {
          const n = feeds.waveforms.dims[1];
          const tMel = Math.max(1, Math.floor(n / 160));
          return {
            features: { data: new Float32Array(128 * tMel), dims: [1, 128, tMel] },
            features_lens: { data: BigInt64Array.from([BigInt(tMel)]), dims: [1] },
          };
        },
        async release() {},
      };
    }
    if (role === 'encoder') {
      return {
        async run() {
          if (isWarmup) {
            clock += warmupDelayMs;
          } else {
            clock += 25;
          }
          const hiddenDim = 4;
          const data = new Float32Array(hiddenDim * encodedFrames);
          // Tag each frame index t in channel 0 so decoder_joint knows which frame t is being decoded!
          for (let t = 0; t < encodedFrames; t++) {
            data[t] = t;
          }
          return {
            outputs: { data, dims: [1, hiddenDim, encodedFrames] },
            encoded_lengths: { data: BigInt64Array.from([BigInt(encodedFrames)]), dims: [1] },
          };
        },
        async release() {},
      };
    }
    if (role === 'decoder_joint') {
      return {
        async run(feeds) {
          const frameIdx = Math.round(feeds.encoder_outputs.data[0]);
          const targetId = feeds.targets.data[0];
          const logits = new Float32Array(vocabSize + numDurations).fill(-6.0);

          if (isWarmup) {
            // Emit blank with skip=4 during synthetic warmup clip
            logits[5] = 6.0;
            logits[vocabSize + 4] = 6.0;
          } else {
            observedFrames.push(frameIdx);
            observedTargets.push(targetId);
            const plan = steps[callStep++];
            if (plan) {
              // High logit peak for high confidence, small margin for low confidence
              logits[plan.tokenId] = plan.highConfidence === false ? -4.8 : 4.0;
              if (plan.highConfidence === false) {
                // Make competing token nearly tied -> softmax prob ~0.50 (< 0.72)
                logits[(plan.tokenId + 1) % vocabSize] = -4.85;
              }
              logits[vocabSize + plan.durIdx] = 5.0;
            } else {
              logits[5] = 5.0;
              logits[vocabSize + 1] = 5.0;
            }
          }

          return {
            outputs: { data: logits, dims: [1, 1, 1, vocabSize + numDurations] },
            output_states_1: { data: new Float32Array(2 * 1 * 4).fill(1), dims: [2, 1, 4] },
            output_states_2: { data: new Float32Array(2 * 1 * 4).fill(2), dims: [2, 1, 4] },
          };
        },
        async release() {},
      };
    }
    throw new Error(`Unknown role ${role}`);
  };

  return {
    modelLoader,
    sessionFactory,
    nowFn: () => clock,
    beginRealInference: () => {
      isWarmup = false;
      callStep = 0;
    },
    observedFrames,
    observedTargets,
  };
}

describe('Parakeet-TDT-0.6B-v2 Engine — TDT Duration-Skip Decoding, Timestamps, Confidence & WebGPU Guard', () => {
  afterEach(async () => {
    await disposeSttPipeline().catch(() => {});
  });

  it('parses SentencePiece vocab.txt and reconstructs words with timestamps & low-confidence flags', () => {
    const parsed = parseParakeetVocab(MOCK_VOCAB);
    assert.equal(parsed.vocabSize, 6);
    assert.equal(parsed.blankId, 5);
    assert.equal(parsed.idToToken[0], '▁Start');

    const rebuilt = reconstructParakeetWords(
      [
        { piece: '▁Start', frameStart: 0, frameEnd: 1, confidence: 0.96 },
        { piece: '▁Fora', frameStart: 1, frameEnd: 2, confidence: 0.55 },
        { piece: 'cort', frameStart: 2, frameEnd: 4, confidence: 0.60 },
        { piece: '▁200', frameStart: 4, frameEnd: 5, confidence: 0.95 },
      ],
      { frameMs: 80, lowConfidenceThreshold: 0.72 }
    );

    assert.equal(rebuilt.text, 'Start Foracort 200');
    assert.equal(rebuilt.words.length, 3);
    assert.deepEqual(rebuilt.words[0], { word: 'Start', startMs: 0, endMs: 80, confidence: 0.96 });
    assert.equal(rebuilt.words[1].word, 'Foracort');
    assert.equal(rebuilt.words[1].startMs, 80);
    assert.equal(rebuilt.words[1].endMs, 320);
    assert.ok(rebuilt.words[1].confidence < 0.72);
    assert.equal(rebuilt.lowConfidenceWords.length, 1);
    assert.equal(rebuilt.lowConfidenceWords[0].word, 'Foracort');
    assert.equal(rebuilt.lowConfidenceWords[0].index, 1);
  });

  it('executes TDT greedy duration-skip loop (skip=0 multi-symbol, skip=2 jump, blank no-state-update) and flags lowConfidenceWords', async () => {
    // Frame plan across 6 frames:
    // t=0: emit "▁Start" (id=0, skip=1 -> t=1)
    // t=1: emit "▁Fora"  (id=1, skip=0 -> stays at t=1! low confidence)
    // t=1: emit "cort"   (id=2, skip=2 -> jumps to t=3! low confidence)
    // t=3: emit <blk>    (id=5, skip=1 -> t=4, lastToken MUST stay 2!)
    // t=4: emit "▁200"   (id=3, skip=1 -> t=5)
    // t=5: emit "▁Rotacaps." (id=4, skip=1 -> t=6 done)
    const harness = makeMockParakeetHarness({
      encodedFrames: 6,
      warmupDelayMs: 40,
      steps: [
        { tokenId: 0, durIdx: 1, highConfidence: true },
        { tokenId: 1, durIdx: 0, highConfidence: false },
        { tokenId: 2, durIdx: 2, highConfidence: false },
        { tokenId: 5, durIdx: 1, highConfidence: true },
        { tokenId: 3, durIdx: 1, highConfidence: true },
        { tokenId: 4, durIdx: 1, highConfidence: true },
      ],
    });

    const engine = new ParakeetTdtEngine({
      sessionFactory: harness.sessionFactory,
      modelLoader: harness.modelLoader,
      nowFn: harness.nowFn,
      webgpuSpeedGuardMaxMs: 2500,
    });

    const initRes = await engine.init('http://127.0.0.1:8787', {
      device: 'webgpu',
      variantKey: 'webgpu-int8',
    });
    assert.equal(initRes.ok, true);
    assert.equal(initRes.device, 'webgpu');
    assert.equal(initRes.warmupMs, 40);

    harness.beginRealInference();
    const audio = new Float32Array(7680).fill(0.1); // 480 ms -> 6 frames @ 80 ms
    const res = await engine.transcribe(audio);

    assert.equal(res.text, 'Start Foracort 200 Rotacaps.');
    assert.equal(res.engine, 'parakeet-tdt');
    assert.equal(res.device, 'webgpu');
    assert.deepEqual(harness.observedFrames, [0, 1, 1, 3, 4, 5], 'TDT duration skip=0 stays at t=1 and skip=2 jumps t=1->t=3');
    assert.deepEqual(
      harness.observedTargets,
      [5, 0, 1, 2, 2, 3],
      'Blank token at t=3 must NOT overwrite lastToken=2 fed into t=4'
    );
    assert.equal(res.words.length, 4);
    assert.equal(res.lowConfidenceWords.length, 1);
    assert.equal(res.lowConfidenceWords[0].word, 'Foracort');
    assert.equal(res.lowConfidenceWords[0].index, 1);

    await engine.dispose();
  });

  it('triggers WebGPU 1-second synthetic speed guard and gracefully falls back to Whisper Small CPU in sttEngine', async () => {
    // 1. Direct Parakeet speed guard throws WEBGPU_TOO_SLOW when warmup > budget
    const slowHarness = makeMockParakeetHarness({ warmupDelayMs: 3200 });
    const slowEngine = new ParakeetTdtEngine({
      sessionFactory: slowHarness.sessionFactory,
      modelLoader: slowHarness.modelLoader,
      nowFn: slowHarness.nowFn,
      webgpuSpeedGuardMaxMs: 2500,
    });
    await assert.rejects(
      () => slowEngine.init('http://127.0.0.1:8787', { device: 'webgpu' }),
      (err) => err?.code === 'WEBGPU_TOO_SLOW' && err?.fallbackModelId === 'onnx-community/whisper-small'
    );

    // 2. End-to-end sttEngine dispatch: WebGPU Parakeet fails -> falls back to Whisper Small CPU with { language: 'english', task: 'transcribe' }!
    const failHarness = makeMockParakeetHarness({ failWebGpuEncoder: true });
    const whisperCalls = [];
    const mockWhisperFactory = async (_task, modelId, opts) => {
      const pipe = async (_seg, genOpts) => {
        whisperCalls.push({ modelId, device: opts.device, genOpts });
        return { text: 'Start Foracort 200 Rotacaps twice daily.' };
      };
      pipe.model = {
        config: { model_type: 'whisper', max_target_positions: 448 },
        generation_config: { is_multilingual: true, lang_to_id: { '<|en|>': 50259 } },
      };
      pipe.dispose = async () => {};
      return pipe;
    };

    // Only fail WebGPU (let fallback ladder reach whisper-small CPU by failing parakeet cpu-int8 too)
    await initWasmStt('http://127.0.0.1:8787', {
      modelId: PARAKEET_MODEL_ID,
      variantKey: 'webgpu-int8',
      device: 'webgpu',
      parakeetModelLoader: failHarness.modelLoader,
      parakeetSessionFactory: async ({ role, executionProviders }) => {
        if (role === 'encoder') {
          throw new Error(`Forced parakeet fallback for ${executionProviders.join(',')}`);
        }
        return failHarness.sessionFactory({ role, executionProviders });
      },
      pipelineFactory: mockWhisperFactory,
    });

    const rt = getSttRuntimeInfo();
    assert.equal(rt.modelId, 'onnx-community/whisper-small');
    assert.equal(rt.runtimeBackend, 'wasm');
    assert.equal(rt.degradedFromWebGpu, true);

    const tx = await transcribeAudioInBrowser(new Float32Array(16000).fill(0.1), 'http://127.0.0.1:8787', {
      skipPrompt: true,
    });
    assert.equal(tx.text, 'Start Foracort 200 Rotacaps twice daily.');
    assert.ok(whisperCalls.length >= 1);
    assert.equal(whisperCalls[0].genOpts.language, 'english', 'Multilingual Whisper MUST lock language: "english"');
    assert.equal(whisperCalls[0].genOpts.task, 'transcribe', 'Multilingual Whisper MUST lock task: "transcribe"');
  });

  it('respects padded encoder timeStride (encDims[2] > encodedLen) and auto-falls back when WebGPU encoder emits NaN/zero', async () => {
    const paddedHarness = makeMockParakeetHarness({
      encodedFrames: 4,
      warmupDelayMs: 20,
      steps: [
        { tokenId: 0, durIdx: 1, highConfidence: true },
        { tokenId: 1, durIdx: 1, highConfidence: true },
        { tokenId: 2, durIdx: 2, highConfidence: true },
      ],
    });
    const baseFactory = paddedHarness.sessionFactory;
    let encCall = 0;
    const strideAndNanFactory = async (args) => {
      const sess = await baseFactory(args);
      if (args.role !== 'encoder') return sess;
      const isWebGpu = args.executionProviders.includes('webgpu');
      return {
        async run(feeds) {
          encCall++;
          if (isWebGpu) {
            // Simulate Metal WebGPU MatMulInteger degenerate all-zero/NaN output during warmup
            return {
              outputs: { data: new Float32Array(4 * 8).fill(NaN), dims: [1, 4, 8] },
              encoded_lengths: { data: BigInt64Array.from([4n]), dims: [1] },
            };
          }
          // Simulate padded ONNX tensor [1, hiddenDim=4, timeStride=8] with encodedLen=4
          const hiddenDim = 4;
          const timeStride = 8;
          const encodedLen = 4;
          const data = new Float32Array(hiddenDim * timeStride);
          for (let d = 0; d < hiddenDim; d++) {
            for (let t = 0; t < encodedLen; t++) {
              data[d * timeStride + t] = d === 0 ? t : 0.25 * (d + 1);
            }
          }
          return {
            outputs: { data, dims: [1, hiddenDim, timeStride] },
            encoded_lengths: { data: BigInt64Array.from([BigInt(encodedLen)]), dims: [1] },
          };
        },
        async release() {},
      };
    };

    const engine = new ParakeetTdtEngine({
      sessionFactory: strideAndNanFactory,
      modelLoader: paddedHarness.modelLoader,
      nowFn: paddedHarness.nowFn,
      webgpuSpeedGuardMaxMs: 2500,
    });
    const initRes = await engine.init('http://127.0.0.1:8787', {
      device: 'webgpu',
      variantKey: 'webgpu-int8',
    });
    assert.equal(initRes.ok, true);
    assert.equal(initRes.device, 'wasm', 'Degenerate WebGPU INT8 encoder MUST auto-step down to WASM INT8');
    assert.ok(encCall >= 2);

    paddedHarness.beginRealInference();
    const res = await engine.transcribe(new Float32Array(5120).fill(0.1));
    assert.equal(res.text, 'Start Foracort');
    assert.deepEqual(paddedHarness.observedFrames, [0, 1, 2], 'Must index encData using padded timeStride, not encodedLen');
    await engine.dispose();
  });

  it('handles padded time-major [1, T_padded, D] layouts and syncs sttEngine device/variant/cpu-int8 fallback cleanly', async () => {
    // 1. Padded time-major [1, 10, 16] with decoder inputMetadata + [1, 60, 1024] without metadata
    for (const [dims, encLen, meta, expDim] of [
      [[1, 10, 16], 6, [{ name: 'encoder_outputs', shape: [1, 16, 1] }], 16],
      [[1, 60, 1024], 58, undefined, 1024],
    ]) {
      let seenDims = null;
      const eng = new ParakeetTdtEngine({
        modelLoader: async (rel) => {
          if (rel === 'vocab.txt') return new TextEncoder().encode('▁ok 0\n<blk> 1\n');
          if (rel === 'config.json') return new TextEncoder().encode(JSON.stringify({ vocab_size: 2, blank_idx: 1, durations: [0, 1] }));
          return new Uint8Array([1]);
        },
        sessionFactory: async ({ role }) => ({
          inputMetadata: role === 'decoder_joint' ? meta : undefined,
          run: async (feeds) => {
            if (role === 'preprocessor') {
              return { features: { data: new Float32Array(128 * 10), dims: [1, 128, 10] }, features_length: { data: BigInt64Array.from([10n]), dims: [1] } };
            }
            if (role === 'encoder') {
              return { outputs: { data: new Float32Array(dims[1] * dims[2]).fill(0.5), dims }, encoded_lengths: { data: BigInt64Array.from([BigInt(encLen)]), dims: [1] } };
            }
            if (!seenDims) seenDims = feeds.encoder_outputs.dims;
            return {
              outputs: { data: new Float32Array([0.1, 5.0, 0.1, 5.0]), dims: [1, 1, 1, 4] },
              output_states_1: { data: new Float32Array(2 * 640), dims: [2, 1, 640] },
              output_states_2: { data: new Float32Array(2 * 640), dims: [2, 1, 640] },
            };
          },
          release: async () => {},
        }),
      });
      await eng.init('', { device: 'wasm', skipWarmup: true });
      await eng.transcribe(new Float32Array(16000));
      assert.deepEqual(seenDims, [1, expDim, 1]);
      await eng.dispose();
    }

    // 2. When WebGPU Parakeet encoder throws, sttEngine falls back to Parakeet cpu-int8 BEFORE whisper-small!
    const harness = makeMockParakeetHarness({ encodedFrames: 4, warmupDelayMs: 10 });
    const seenProviders = [];
    await initWasmStt('http://127.0.0.1:8787', {
      modelId: PARAKEET_MODEL_ID,
      variantKey: 'webgpu-int8',
      device: 'webgpu',
      parakeetModelLoader: harness.modelLoader,
      parakeetSessionFactory: async (args) => {
        if (args.role === 'encoder') {
          seenProviders.push(args.executionProviders.join(','));
          if (args.executionProviders.includes('webgpu')) {
            throw new Error('Simulated WebGPU encoder failure');
          }
        }
        return harness.sessionFactory(args);
      },
    });
    const rt = getSttRuntimeInfo();
    assert.equal(rt.modelId, PARAKEET_MODEL_ID, 'Must fall back to Parakeet cpu-int8 before degrading to whisper-small');
    assert.equal(rt.runtimeBackend, 'wasm');
    assert.equal(rt.variantKey, 'cpu-int8');
    assert.equal(rt.degradedFromWebGpu, true);
    assert.deepEqual(seenProviders, ['webgpu', 'wasm']);
    await disposeSttPipeline();
  });

  it('merges up to 40 specialty formularyPromptTerms cleanly inside Whisper 224-token prompt guard', () => {
    const fiftyBrands = Array.from({ length: 50 }, (_, i) => `Brand${i + 1}`);
    const merged = mergeFormularyPromptTerms('Pulmonology dictation: Foracort', fiftyBrands, {
      maxTerms: 40,
      maxTotalTokens: 200,
    });
    assert.ok(merged.includes('Foracort'));
    assert.ok(merged.includes('Brand1'));
    assert.ok(merged.includes('Brand40'));
    assert.equal(merged.includes('Brand41'), false, 'Must cap dynamic formulary terms at 40');

    // Token guard strictly caps output even with verbose multi-word terms
    const mockEncode = (s) => s.trim().split(/\s+/);
    const tight = mergeFormularyPromptTerms(
      'Base prompt',
      Array.from({ length: 40 }, (_, i) => `Long Formulary Drug Name ${i}`),
      { maxTotalTokens: 25, tokenizerEncodeFn: mockEncode }
    );
    assert.ok(mockEncode(tight).length <= 25);
  });
});
