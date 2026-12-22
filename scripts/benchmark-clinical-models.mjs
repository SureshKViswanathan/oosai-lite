#!/usr/bin/env node
/**
 * Phase 0 Empirical Clinical Benchmark & Hardware Gate
 *
 * Runs strictly inside real Google Chrome via playwright-core on an ephemeral localhost HTTP port
 * (COOP same-origin + COEP require-corp + CORP cross-origin; never touches ports 8788/4201/4202/8789):
 *   1. Runtime Hardware Probes:
 *      - Nested Dedicated Worker WebGPU + shader-f16 + crossOriginIsolated + SharedArrayBuffer
 *      - Actual Chrome MV3 Offscreen Document nested Dedicated Worker WebGPU + SAB probe
 *      - nlpWorker.terminate() OS RSS reclamation check (Medical-NER-ONNX)
 *      - Single-JSEP ORT WASM test (Silero VAD v5 + transformers.js with NO ort-wasm-simd-threaded.wasm)
 *   2. STT Sweep across the 28-clip clinical golden dataset (MedTermWER, RTF, <|startofprev|> delta):
 *      - Xenova/whisper-base.en (q8, 4t WASM — baseline)
 *      - onnx-community/whisper-large-v3-turbo (q4f16/q4f16, q4f16/fp16, q4/q4 on WebGPU)
 *      - distil-whisper/distil-medium.en (q8, 4t WASM — without & with <|startofprev|>)
 *      - onnx-community/whisper-small (q8, 4t WASM — without & with multilingual <|startofprev|>)
 *      - onnx-community/distil-small.en (q8, 4t WASM)
 *      - onnx-community/moonshine-base-ONNX (q8, 1t WASM — model_type === 'moonshine' branch)
 *   3. NER Sweep across golden entity/negation annotations:
 *      - Direct-tokenizer + Layer-1 gazetteer + NegEx:
 *        onnx-community/Medical-NER-ONNX (q8) vs onnx-community/biomedical-ner-all-ONNX (q8)
 *
 * Writes backend/data/benchmark/phase0-report.json and prints a structured summary table.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { chromium } from 'playwright-core';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CHROME_PATH = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const MODELS_DIR = path.join(ROOT, 'backend', 'data', 'models');
const MANIFEST_PATH = path.join(ROOT, 'backend', 'data', 'benchmark', 'clinical-golden-manifest.json');
const REPORT_PATH = path.join(ROOT, 'backend', 'data', 'benchmark', 'phase0-report.json');
const TRANSFORMERS_DIST = path.join(ROOT, 'node_modules', '@huggingface', 'transformers', 'dist');
const ORT_DIST = path.join(ROOT, 'node_modules', 'onnxruntime-web', 'dist');

const CLINICAL_SPECIALTY_PROMPT =
  'Clinical dictation: Dolo 650, Pan 40, Augmentin 625, Azithral 500, Telma 40, Glycomet 500, ' +
  'Atorva 20, Ecosprin 75, Montair LC, Shelcal 500, Becosules, Metformin, Amlodipine, Atorvastatin, ' +
  'pleural effusion, pneumothorax, hydropneumothorax, cardiomegaly, costophrenic, subcarinal lymphadenopathy, ' +
  'bronchiectasis, PI-RADS 4, BI-RADS 3, L4-L5 disc desiccation, SpO2 98%, BP 130/84, dyspnea, hemoptysis.';

// ============================================================================
// Exact MedTermWER Scoring (SPEC.md §3.2)
// ============================================================================
function normForWer(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/%/g, ' percent ')
    .replace(/\bsp\s*o\s*2\b/gi, 'spo2')
    .replace(/(\d+)\s*(mg|mcg|ml|kg|mm|bpm|mmhg)\b/gi, '$1 $2')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function splitWords(normStr) {
  return normStr ? normStr.split(' ').filter(Boolean) : [];
}

function wordLevenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return dp[m][n];
}

function computeMedTermWer(clipResults, clipsById) {
  let totalErrors = 0;
  let totalRefWords = 0;
  const byCategory = {};
  const byVoice = {};

  for (const res of clipResults) {
    const clip = clipsById.get(res.id);
    if (!clip) continue;
    const hypWords = splitWords(normForWer(res.text));

    let clipErr = 0;
    let clipRef = 0;
    for (const term of clip.medicalTerms) {
      const refWords = splitWords(normForWer(term));
      if (refWords.length === 0) continue;
      let best = refWords.length;
      if (hypWords.length > 0) {
        const maxSpan = refWords.length + 2;
        for (let start = 0; start < hypWords.length; start++) {
          for (let len = 1; len <= maxSpan && start + len <= hypWords.length; len++) {
            const d = wordLevenshtein(refWords, hypWords.slice(start, start + len));
            if (d < best) best = d;
          }
        }
      }
      const capped = Math.min(refWords.length, best);
      clipErr += capped;
      clipRef += refWords.length;
    }

    totalErrors += clipErr;
    totalRefWords += clipRef;

    byCategory[clip.category] ??= { err: 0, ref: 0 };
    byCategory[clip.category].err += clipErr;
    byCategory[clip.category].ref += clipRef;

    byVoice[clip.voice] ??= { err: 0, ref: 0 };
    byVoice[clip.voice].err += clipErr;
    byVoice[clip.voice].ref += clipRef;
  }

  const wer = totalRefWords > 0 ? +(totalErrors / totalRefWords).toFixed(4) : 1;
  const catWer = Object.fromEntries(
    Object.entries(byCategory).map(([k, v]) => [k, v.ref > 0 ? +(v.err / v.ref).toFixed(4) : 1])
  );
  const voiceWer = Object.fromEntries(
    Object.entries(byVoice).map(([k, v]) => [k, v.ref > 0 ? +(v.err / v.ref).toFixed(4) : 1])
  );
  return { medTermWer: wer, totalErrors, totalRefWords, byCategory: catWer, byVoice: voiceWer };
}

// ============================================================================
// NER Scoring (Entity F1 + Assertion Accuracy)
// ============================================================================
function normEntityText(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s%/.+-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenOverlapRatio(a, b) {
  const ta = new Set(normEntityText(a).split(/[\s/-]+/).filter(Boolean));
  const tb = new Set(normEntityText(b).split(/[\s/-]+/).filter(Boolean));
  if (ta.size === 0 || tb.size === 0) return 0;
  let inter = 0;
  for (const w of ta) if (tb.has(w)) inter++;
  return inter / Math.max(ta.size, tb.size);
}

function scoreNerPredictions(perClipPredictions, clipsById) {
  let tpSpan = 0;
  let tpStrict = 0;
  let predCount = 0;
  let goldCount = 0;
  let assertionMatched = 0;
  let assertionCorrect = 0;
  let negGold = 0;
  let negCorrect = 0;
  let famGold = 0;
  let famCorrect = 0;

  for (const item of perClipPredictions) {
    const clip = clipsById.get(item.id);
    if (!clip) continue;
    const preds = item.entities || [];
    const golds = clip.entities || [];
    predCount += preds.length;
    goldCount += golds.length;

    const usedPreds = new Set();
    for (const g of golds) {
      if (g.assertion === 'NEGATED') negGold++;
      if (g.assertion === 'FAMILY') famGold++;

      let bestIdx = -1;
      let bestScore = 0;
      for (let i = 0; i < preds.length; i++) {
        if (usedPreds.has(i)) continue;
        const p = preds[i];
        const gn = normEntityText(g.text);
        const pn = normEntityText(p.text);
        let sim = 0;
        if (gn === pn) sim = 1.0;
        else if (gn.includes(pn) || pn.includes(gn)) sim = 0.8;
        else sim = tokenOverlapRatio(gn, pn);
        if (sim >= 0.5 && sim > bestScore) {
          bestScore = sim;
          bestIdx = i;
        }
      }

      if (bestIdx >= 0) {
        usedPreds.add(bestIdx);
        const p = preds[bestIdx];
        tpSpan++;
        if (p.type === g.type) tpStrict++;
        assertionMatched++;
        if (p.assertion === g.assertion) {
          assertionCorrect++;
          if (g.assertion === 'NEGATED') negCorrect++;
          if (g.assertion === 'FAMILY') famCorrect++;
        }
      }
    }
  }

  const spanPrecision = predCount > 0 ? tpSpan / predCount : 0;
  const spanRecall = goldCount > 0 ? tpSpan / goldCount : 0;
  const spanF1 = spanPrecision + spanRecall > 0 ? (2 * spanPrecision * spanRecall) / (spanPrecision + spanRecall) : 0;

  const strictPrecision = predCount > 0 ? tpStrict / predCount : 0;
  const strictRecall = goldCount > 0 ? tpStrict / goldCount : 0;
  const strictF1 = strictPrecision + strictRecall > 0 ? (2 * strictPrecision * strictRecall) / (strictPrecision + strictRecall) : 0;

  return {
    spanF1: +spanF1.toFixed(4),
    spanPrecision: +spanPrecision.toFixed(4),
    spanRecall: +spanRecall.toFixed(4),
    strictTypeF1: +strictF1.toFixed(4),
    assertionAccuracy: assertionMatched > 0 ? +(assertionCorrect / assertionMatched).toFixed(4) : 0,
    negatedRecall: negGold > 0 ? +(negCorrect / negGold).toFixed(4) : 1,
    familyRecall: famGold > 0 ? +(famCorrect / famGold).toFixed(4) : 1,
    matchedEntities: assertionMatched,
    goldEntities: goldCount,
    predEntities: predCount,
  };
}

// ============================================================================
// Process RSS Helper (for nlpWorker.terminate() OS RAM reclamation)
// ============================================================================
function getProcessTreeRssMB(rootPid) {
  if (!rootPid) return null;
  try {
    const out = execFileSync('ps', ['-Ao', 'pid,ppid,rss'], { encoding: 'utf8' });
    const rows = out
      .split('\n')
      .slice(1)
      .map((l) => l.trim().split(/\s+/))
      .filter((p) => p.length >= 3)
      .map(([pid, ppid, rss]) => ({ pid: Number(pid), ppid: Number(ppid), rssKB: Number(rss) }));

    const children = new Map();
    const rssMap = new Map();
    for (const r of rows) {
      rssMap.set(r.pid, r.rssKB);
      if (!children.has(r.ppid)) children.set(r.ppid, []);
      children.get(r.ppid).push(r.pid);
    }

    const visited = new Set([rootPid]);
    const queue = [rootPid];
    let totalKB = 0;
    while (queue.length > 0) {
      const cur = queue.shift();
      totalKB += rssMap.get(cur) || 0;
      for (const ch of children.get(cur) || []) {
        if (!visited.has(ch)) {
          visited.add(ch);
          queue.push(ch);
        }
      }
    }
    return +(totalKB / 1024).toFixed(1);
  } catch {
    return null;
  }
}

// ============================================================================
// Browser Harness & Workers (Inline ESM Served with COOP/COEP/CORP)
// ============================================================================
const HARNESS_HTML = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>OOSAI Phase 0 Clinical Benchmark</title></head>
<body>
  <h1>OOSAI-Lite Phase 0 Benchmark Harness</h1>
  <pre id="status">ready</pre>
  <script type="module" src="/harness.js"></script>
</body>
</html>`;

const PROBE_WORKER_JS = `
import * as ort from 'onnxruntime-web';
import { AutoTokenizer, AutoModelForTokenClassification, env } from '@huggingface/transformers';

async function probeHardware() {
  const result = {
    context: 'dedicated-worker',
    crossOriginIsolated: Boolean(self.crossOriginIsolated),
    sharedArrayBuffer: typeof SharedArrayBuffer !== 'undefined',
    hardwareConcurrency: Number(navigator.hardwareConcurrency || 0),
    webgpuAvailable: Boolean(navigator.gpu),
    shaderF16: false,
    maxBufferSize: 0,
    maxStorageBufferBindingSize: 0,
    adapterInfo: null,
  };
  if (navigator.gpu) {
    try {
      const adapter = await navigator.gpu.requestAdapter();
      if (adapter) {
        result.shaderF16 = adapter.features.has('shader-f16');
        result.maxBufferSize = Number(adapter.limits?.maxBufferSize || 0);
        result.maxStorageBufferBindingSize = Number(adapter.limits?.maxStorageBufferBindingSize || 0);
        result.adapterInfo = adapter.info ? {
          vendor: adapter.info.vendor || '',
          architecture: adapter.info.architecture || '',
          description: adapter.info.description || '',
        } : null;
      } else {
        result.webgpuAvailable = false;
      }
    } catch (err) {
      result.webgpuAvailable = false;
      result.webgpuError = String(err?.message || err);
    }
  }
  return result;
}

async function testSingleJsep(origin) {
  const jsepPaths = {
    mjs: origin + '/ort-jsep/ort-wasm-simd-threaded.jsep.mjs',
    wasm: origin + '/ort-jsep/ort-wasm-simd-threaded.jsep.wasm',
  };

  // 1. Direct onnxruntime-web Silero VAD v5 inference
  ort.env.wasm.wasmPaths = jsepPaths;
  ort.env.wasm.numThreads = 4;
  ort.env.wasm.proxy = false;

  const vadRes = await fetch(origin + '/models/onnx-community/silero-vad/onnx/model.onnx');
  if (!vadRes.ok) throw new Error('Failed to fetch silero-vad model: ' + vadRes.status);
  const vadBuf = await vadRes.arrayBuffer();
  const vadSess = await ort.InferenceSession.create(vadBuf, {
    executionProviders: ['wasm'],
    graphOptimizationLevel: 'all',
  });

  const audio = new Float32Array(576);
  for (let i = 0; i < 576; i++) audio[i] = 0.05 * Math.sin(2 * Math.PI * 220 * (i / 16000));
  const inputTensor = new ort.Tensor('float32', audio, [1, 576]);
  const srTensor = new ort.Tensor('int64', BigInt64Array.from([16000n]), [1]);
  const stateTensor = new ort.Tensor('float32', new Float32Array(2 * 1 * 128), [2, 1, 128]);
  const vadOut = await vadSess.run({ input: inputTensor, sr: srTensor, state: stateTensor });
  const vadProb = Number(vadOut.output.data[0]);
  const stateDims = Array.from(vadOut.stateN.dims);
  await vadSess.release();

  // 2. @huggingface/transformers using the exact same single-JSEP wasmPaths
  env.allowRemoteModels = false;
  env.allowLocalModels = true;
  env.localModelPath = origin + '/models/';
  env.useBrowserCache = false;
  env.useCustomCache = false;
  if (env.backends?.onnx?.wasm) {
    env.backends.onnx.wasm.wasmPaths = jsepPaths;
    env.backends.onnx.wasm.numThreads = 4;
    env.backends.onnx.wasm.proxy = false;
  }

  const tokenizer = await AutoTokenizer.from_pretrained('onnx-community/biomedical-ner-all-ONNX', { local_files_only: true });
  const model = await AutoModelForTokenClassification.from_pretrained('onnx-community/biomedical-ner-all-ONNX', {
    dtype: 'q8',
    device: 'wasm',
    local_files_only: true,
  });
  const inputs = tokenizer('Patient has mild pleural effusion.', { padding: false, truncation: true, max_length: 128 });
  const out = await model(inputs);
  const logitsDims = Array.from(out.logits.dims);
  await model.dispose?.();

  return {
    passed: Number.isFinite(vadProb) && vadProb >= 0 && vadProb <= 1 && stateDims.join(',') === '2,1,128' && logitsDims.length === 3,
    sileroVadProb: +vadProb.toFixed(5),
    sileroStateNDims: stateDims,
    transformersLogitsDims: logitsDims,
  };
}

self.onmessage = async (ev) => {
  const { id, op, origin } = ev.data;
  try {
    if (op === 'PROBE') {
      self.postMessage({ id, ok: true, result: await probeHardware() });
    } else if (op === 'TEST_SINGLE_JSEP') {
      self.postMessage({ id, ok: true, result: await testSingleJsep(origin) });
    } else {
      throw new Error('Unknown probe op: ' + op);
    }
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err?.stack || err?.message || err) });
  }
};
`;

const STT_WORKER_JS = `
import { pipeline, env, LogitsProcessor, LogitsProcessorList } from '@huggingface/transformers';

class GeneratedOnlyRepetitionGuardProcessor extends LogitsProcessor {
  constructor(promptLength, { noRepeatNgramSize = 4, repetitionPenalty = 1.12 } = {}) {
    super();
    this.promptLength = promptLength;
    this.noRepeatNgramSize = noRepeatNgramSize;
    this.repetitionPenalty = repetitionPenalty;
  }

  _call(input_ids, logits) {
    for (let i = 0; i < input_ids.length; ++i) {
      const batchLogitsData = logits[i].data;
      const seq = input_ids[i];
      if (!seq || seq.length <= this.promptLength) continue;
      const genIds = Array.from(seq.slice(this.promptLength), Number);

      if (this.repetitionPenalty > 1.0) {
        for (const tok of new Set(genIds)) {
          if (batchLogitsData[tok] < 0) {
            batchLogitsData[tok] *= this.repetitionPenalty;
          } else {
            batchLogitsData[tok] /= this.repetitionPenalty;
          }
        }
      }

      if (this.noRepeatNgramSize >= 2 && genIds.length >= this.noRepeatNgramSize - 1) {
        const n = this.noRepeatNgramSize;
        const prefix = genIds.slice(-(n - 1));
        for (let j = 0; j <= genIds.length - n; j++) {
          let match = true;
          for (let k = 0; k < n - 1; k++) {
            if (genIds[j + k] !== prefix[k]) {
              match = false;
              break;
            }
          }
          if (match) {
            batchLogitsData[genIds[j + n - 1]] = -Infinity;
          }
        }
      }
    }
    return logits;
  }
}

function computeTextCompressionRatio(text) {
  const bytes = new TextEncoder().encode(String(text || ''));
  if (bytes.length < 16) return 1.0;
  let outBytes = 0;
  let i = 0;
  while (i < bytes.length) {
    let bestLen = 0;
    const winStart = Math.max(0, i - 256);
    for (let j = winStart; j < i; j++) {
      let len = 0;
      while (i + len < bytes.length && len < 64 && bytes[j + len] === bytes[i + len]) len++;
      if (len > bestLen) bestLen = len;
    }
    if (bestLen >= 3) {
      outBytes += 2;
      i += bestLen;
    } else {
      outBytes += 1;
      i += 1;
    }
  }
  return bytes.length / Math.max(1, outBytes);
}

function getTokenId(tokenizer, tokenStr) {
  const added = typeof tokenizer.added_tokens_map?.get === 'function'
    ? tokenizer.added_tokens_map.get(tokenStr)?.id
    : tokenizer.added_tokens_map?.[tokenStr];
  if (Number.isInteger(added)) return added;
  const fromModel = tokenizer.model?.tokens_to_ids?.get?.(tokenStr);
  if (Number.isInteger(fromModel)) return fromModel;
  const encoded = tokenizer.encode(tokenStr, { add_special_tokens: false });
  return Number.isInteger(Number(encoded?.[0])) ? Number(encoded[0]) : null;
}

function buildWhisperPromptDecoderIds(pipe, promptText) {
  const clean = String(promptText || '').trim();
  if (!clean) return null;
  const tokenizer = pipe?.tokenizer;
  const genCfg = pipe?.model?.generation_config;
  if (!tokenizer || !genCfg) return null;

  const startOfPrev = genCfg.prev_sot_token_id ?? getTokenId(tokenizer, '<|startofprev|>');
  const sot = genCfg.decoder_start_token_id;
  const noTs = genCfg.no_timestamps_token_id;
  const eosTokenId = Array.isArray(genCfg.eos_token_id)
    ? Number(genCfg.eos_token_id[0])
    : Number(genCfg.eos_token_id ?? 50257);

  if (!Number.isInteger(startOfPrev) || !Number.isInteger(sot) || !Number.isInteger(noTs)) {
    return null;
  }

  const promptTokens = tokenizer
    .encode(clean, { add_special_tokens: false })
    .map(Number)
    .filter((n) => Number.isInteger(n) && n >= 0 && n < eosTokenId)
    .slice(0, 140);

  if (promptTokens.length === 0) return null;

  if (genCfg.is_multilingual) {
    const langId = genCfg.lang_to_id?.['<|en|>'];
    const taskId = genCfg.task_to_id?.['transcribe'];
    if (Number.isInteger(langId) && Number.isInteger(taskId)) {
      return [startOfPrev, ...promptTokens, sot, langId, taskId, noTs];
    }
  }
  return [startOfPrev, ...promptTokens, sot, noTs];
}

let activePipe = null;
let activeCfg = null;

async function initModel({ origin, modelId, device, dtype, numThreads }) {
  env.allowRemoteModels = false;
  env.allowLocalModels = true;
  env.localModelPath = origin + '/models/';
  env.useBrowserCache = false;
  env.useCustomCache = false;
  if (env.backends?.onnx?.wasm) {
    env.backends.onnx.wasm.wasmPaths = {
      mjs: origin + '/ort-jsep/ort-wasm-simd-threaded.jsep.mjs',
      wasm: origin + '/ort-jsep/ort-wasm-simd-threaded.jsep.wasm',
    };
    env.backends.onnx.wasm.numThreads = numThreads || 4;
    env.backends.onnx.wasm.proxy = false;
  }

  const t0 = performance.now();
  activePipe = await pipeline('automatic-speech-recognition', modelId, {
    dtype,
    device,
    local_files_only: true,
  });
  const loadMs = Math.round(performance.now() - t0);
  activeCfg = {
    modelId,
    device,
    dtype,
    numThreads,
    modelType: activePipe.model?.config?.model_type || 'whisper',
    isMultilingual: Boolean(activePipe.model?.generation_config?.is_multilingual),
  };
  return { loadMs, ...activeCfg };
}

async function transcribeClip(audioFloat32, { promptText }) {
  if (!activePipe) throw new Error('Model not initialized');
  const durSec = audioFloat32.length / 16000;
  const t0 = performance.now();

  if (activeCfg.modelType === 'moonshine') {
    const features = await activePipe.processor(audioFloat32);
    const maxNewTokens = Math.max(16, Math.ceil(durSec * 12));
    const outputs = await activePipe.model.generate({
      inputs: features.input_values,
      max_new_tokens: maxNewTokens,
      do_sample: false,
    });
    const text = String(activePipe.processor.batch_decode(outputs, { skip_special_tokens: true })?.[0] || '').trim();
    const latencyMs = Math.round(performance.now() - t0);
    return {
      text,
      latencyMs,
      durationSec: +durSec.toFixed(2),
      rtf: +(latencyMs / 1000 / Math.max(0.1, durSec)).toFixed(3),
      compressionRatio: +computeTextCompressionRatio(text).toFixed(2),
      usedPromptBias: false,
      fallbackTemp: 0,
    };
  }

  // Whisper branch (with length clamp, fresh LogitsProcessorList, GeneratedOnlyRepetitionGuard, temp fallback)
  const promptIds = promptText ? buildWhisperPromptDecoderIds(activePipe, promptText) : null;
  const maxTargetPositions = Number(activePipe.model?.config?.max_target_positions ?? 448);
  const requestedMaxNewTokens = Math.min(220, Math.max(32, Math.ceil(durSec * 12)));
  const promptLen = promptIds ? promptIds.length : 4;
  const maxNewTokens = Math.min(requestedMaxNewTokens, Math.max(16, maxTargetPositions - 4 - promptLen));

  const features = await activePipe.processor(audioFloat32);
  let bestText = '';
  let bestRatio = 999;
  let usedTemp = 0;

  for (const temp of [0, 0.2, 0.4]) {
    const lp = new LogitsProcessorList();
    if (promptIds) {
      lp.push(new GeneratedOnlyRepetitionGuardProcessor(promptIds.length, { noRepeatNgramSize: 4, repetitionPenalty: 1.12 }));
    }
    const genArgs = {
      inputs: features.input_features,
      max_new_tokens: maxNewTokens,
      return_timestamps: false,
      no_repeat_ngram_size: 0,
      repetition_penalty: 1.0,
      logits_processor: lp,
      do_sample: temp > 0,
      temperature: temp,
    };
    if (promptIds) {
      genArgs.decoder_input_ids = promptIds;
    } else if (activeCfg.isMultilingual) {
      genArgs.language = 'en';
      genArgs.task = 'transcribe';
    }

    const generated = await activePipe.model.generate(genArgs);
    const seqTensor = Array.isArray(generated) ? generated[0] : generated?.[0] ?? generated;
    const rawIds = seqTensor?.tolist ? seqTensor.tolist().map(Number) : [];
    const speechIds = promptIds && rawIds.length > promptIds.length ? rawIds.slice(promptIds.length) : rawIds;
    const text = String(activePipe.tokenizer.decode(speechIds, { skip_special_tokens: true }) || '').trim();
    const ratio = computeTextCompressionRatio(text);
    if (ratio < bestRatio || bestText === '') {
      bestText = text;
      bestRatio = ratio;
      usedTemp = temp;
    }
    if (ratio <= 2.4 && text.length > 0) break;
  }

  const latencyMs = Math.round(performance.now() - t0);
  return {
    text: bestText,
    latencyMs,
    durationSec: +durSec.toFixed(2),
    rtf: +(latencyMs / 1000 / Math.max(0.1, durSec)).toFixed(3),
    compressionRatio: +bestRatio.toFixed(2),
    usedPromptBias: Boolean(promptIds),
    fallbackTemp: usedTemp,
  };
}

self.onmessage = async (ev) => {
  const { id, op, payload } = ev.data;
  try {
    if (op === 'INIT') {
      self.postMessage({ id, ok: true, result: await initModel(payload) });
    } else if (op === 'TRANSCRIBE') {
      self.postMessage({ id, ok: true, result: await transcribeClip(payload.audio, payload) });
    } else {
      throw new Error('Unknown STT op: ' + op);
    }
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err?.stack || err?.message || err) });
  }
};
`;

const NLP_WORKER_JS = `
import { AutoTokenizer, AutoModelForTokenClassification, env } from '@huggingface/transformers';

let tokenizer = null;
let model = null;
let id2label = {};

function sanitizeRawLabel(raw) {
  let s = String(raw || 'O').trim();
  // Fix known malformed labels in d4data/biomedical-ner-all
  if (s.includes('Non[biological]')) s = s.replace(/Non\\[biological\\]\\(.*$/, 'Nonbiological_location');
  if (s.includes('Personal_[back]')) s = s.replace(/Personal_\\[back\\]\\(.*$/, 'Personal_background');
  return s;
}

function mapToCanonicalType(rawEntityType) {
  const t = rawEntityType.toUpperCase();
  if (t === 'DISEASE_DISORDER' || t === 'SIGN_SYMPTOM') return 'PROBLEM';
  if (t === 'MEDICATION' || t === 'THERAPEUTIC_PROCEDURE') return 'TREATMENT';
  if (t === 'DIAGNOSTIC_PROCEDURE') return 'TEST';
  if (t === 'BIOLOGICAL_STRUCTURE' || t === 'AREA') return 'ANATOMY';
  if (t === 'LAB_VALUE' || t === 'QUANTITATIVE_CONCEPT' || t === 'MASS' || t === 'VOLUME' || t === 'HEIGHT' || t === 'WEIGHT' || t === 'DISTANCE') return 'MEASUREMENT';
  if (t === 'DOSAGE') return 'DOSAGE';
  if (t === 'FREQUENCY') return 'FREQUENCY';
  return null;
}

function detectAssertion(text, start, end) {
  // Clause-scoped left & right context
  const leftRaw = text.slice(Math.max(0, start - 90), start);
  const clauseMatch = leftRaw.match(/[^.;:]+$/);
  const leftClause = (clauseMatch ? clauseMatch[0] : leftRaw).toLowerCase();

  // Check Family History first (narrow clause, e.g. "father had X", "mother had X and Y", "family history")
  if (/\\b(?:father|mother|brother|sister|parent|parents|sibling|family\\s+history|fh)\\b[^.;]{0,50}$/i.test(leftClause)) {
    return 'FAMILY';
  }
  // Check Negation triggers in the same clause after comma/semicolon/conjunction reset
  const subClauseMatch = leftClause.match(/(?:^|[,;]|\\band\\b|\\bbut\\b)(.*)$/i);
  const localLeft = subClauseMatch ? subClauseMatch[1] : leftClause;
  if (/\\b(?:no|not|denies|denied|without|negative\\s+for|free\\s+of|absence\\s+of|resolved|resolution\\s+of|ruled\\s+out)\\b/i.test(localLeft)) {
    return 'NEGATED';
  }
  return 'PRESENT';
}

const LAYER1_GAZETTEER = [
  { re: /\\b(?:Dolo\\s*650|Pan\\s*40|Augmentin\\s*625|Azithral\\s*500|Telma\\s*40|Glycomet\\s*500|Atorva\\s*20|Ecosprin\\s*75|Montair\\s*LC|Shelcal\\s*500|Becosules)\\b/gi, type: 'TREATMENT' },
  { re: /\\b(?:SpO2\\s*\\d+\\s*%|BP\\s*\\d{2,3}\\/\\d{2,3}|pulse\\s*\\d{2,3}|temperature\\s*\\d+(?:\\.\\d+)?|PI-RADS\\s*\\d|BI-RADS\\s*\\d)\\b/gi, type: 'MEASUREMENT' },
  { re: /\\b\\d+(?:\\.\\d+)?\\s*(?:mg|mcg|ml|g)\\b/gi, type: 'DOSAGE' },
  { re: /\\b(?:once\\s+daily|twice\\s+daily|thrice\\s+daily|at\\s+bedtime|every\\s+morning)\\b/gi, type: 'FREQUENCY' },
  { re: /\\b(?:L4-L5\\s+disc\\s+desiccation|subcarinal\\s+lymphadenopathy|pleural\\s+effusion|hydropneumothorax|pneumothorax|cardiomegaly|bronchiectasis|costophrenic\\s+angles?|diabetes\\s+mellitus|pedal\\s+edema|ischemic\\s+heart\\s+disease|allergic\\s+rhinitis|generalized\\s+weakness)\\b/gi, type: 'PROBLEM' },
];

function extractWithDirectTokenizer(text) {
  const inputs = tokenizer(text, { padding: false, truncation: true, max_length: 512 });
  return model(inputs).then((outputs) => {
    const logits = outputs.logits; // [1, seqLen, numLabels]
    const seqLen = logits.dims[1];
    const numLabels = logits.dims[2];
    const data = logits.data;
    const ids = Array.from(inputs.input_ids.data, Number);
    const rawTokens = tokenizer.model.convert_ids_to_tokens(ids);
    const specialSet = new Set(tokenizer.all_special_tokens || ['[CLS]', '[SEP]', '[PAD]', '<s>', '</s>', '<pad>', '[UNK]', '<unk>']);

    // Monotonic forward character alignment cursor
    let cursor = 0;
    const tokenSpans = [];
    for (let t = 0; t < rawTokens.length; t++) {
      const rawTok = String(rawTokens[t] || '');
      if (specialSet.has(rawTok)) {
        tokenSpans.push(null);
        continue;
      }
      let clean = rawTok.replace(/^##/, '').replace(/^\\u2581/, '');
      if (!clean) {
        tokenSpans.push(null);
        continue;
      }
      if (rawTok === '[UNK]' || rawTok === '<unk>') {
        while (cursor < text.length && /\\s/.test(text[cursor])) cursor++;
        const start = cursor;
        while (cursor < text.length && !/\\s/.test(text[cursor])) cursor++;
        tokenSpans.push({ start, end: cursor });
        continue;
      }

      // Skip whitespace if word-start token
      let pos = text.indexOf(clean, cursor);
      if (pos === -1 || pos - cursor > 12) {
        const lowerSlice = text.slice(cursor).toLowerCase();
        const rel = lowerSlice.indexOf(clean.toLowerCase());
        pos = rel >= 0 && rel <= 12 ? cursor + rel : -1;
      }
      if (pos >= 0) {
        tokenSpans.push({ start: pos, end: pos + clean.length });
        cursor = pos + clean.length;
      } else {
        tokenSpans.push(null);
      }
    }

    // Argmax per token + BIO aggregation
    const nerEntities = [];
    let current = null;
    for (let t = 0; t < seqLen; t++) {
      const span = tokenSpans[t];
      const base = t * numLabels;
      let bestIdx = 0;
      let bestVal = -Infinity;
      for (let c = 0; c < numLabels; c++) {
        if (data[base + c] > bestVal) {
          bestVal = data[base + c];
          bestIdx = c;
        }
      }
      const rawLabel = id2label[bestIdx] || 'O';
      if (!span || rawLabel === 'O') {
        if (current) {
          nerEntities.push(current);
          current = null;
        }
        continue;
      }
      const match = rawLabel.match(/^([BI])-(.+)$/);
      const prefix = match ? match[1] : 'B';
      const canonical = mapToCanonicalType(match ? match[2] : rawLabel);
      if (!canonical) {
        if (current) {
          nerEntities.push(current);
          current = null;
        }
        continue;
      }
      if (prefix === 'I' && current && current.type === canonical && span.start - current.end <= 3) {
        current.end = span.end;
      } else {
        if (current) nerEntities.push(current);
        current = { start: span.start, end: span.end, type: canonical };
      }
    }
    if (current) nerEntities.push(current);

    // Merge with Layer-1 Gazetteer (gazetteer wins on overlaps for Indian OP brands / vitals)
    const combined = [];
    for (const g of LAYER1_GAZETTEER) {
      g.re.lastIndex = 0;
      let m;
      while ((m = g.re.exec(text)) !== null) {
        combined.push({ start: m.index, end: m.index + m[0].length, type: g.type, source: 'gazetteer' });
      }
    }
    for (const ent of nerEntities) {
      const overlaps = combined.some((c) => Math.max(c.start, ent.start) < Math.min(c.end, ent.end));
      if (!overlaps) {
        combined.push({ ...ent, source: 'ner' });
      }
    }

    combined.sort((a, b) => a.start - b.start);
    return combined.map((e) => ({
      text: text.slice(e.start, e.end).trim(),
      type: e.type,
      start: e.start,
      end: e.end,
      assertion: detectAssertion(text, e.start, e.end),
      source: e.source,
    }));
  });
}

self.onmessage = async (ev) => {
  const { id, op, payload } = ev.data;
  try {
    if (op === 'INIT') {
      env.allowRemoteModels = false;
      env.allowLocalModels = true;
      env.localModelPath = payload.origin + '/models/';
      env.useBrowserCache = false;
      env.useCustomCache = false;
      if (env.backends?.onnx?.wasm) {
        env.backends.onnx.wasm.wasmPaths = {
          mjs: payload.origin + '/ort-jsep/ort-wasm-simd-threaded.jsep.mjs',
          wasm: payload.origin + '/ort-jsep/ort-wasm-simd-threaded.jsep.wasm',
        };
        env.backends.onnx.wasm.numThreads = payload.numThreads || 4;
        env.backends.onnx.wasm.proxy = false;
      }
      const t0 = performance.now();
      tokenizer = await AutoTokenizer.from_pretrained(payload.modelId, { local_files_only: true });
      model = await AutoModelForTokenClassification.from_pretrained(payload.modelId, {
        dtype: 'q8',
        device: 'wasm',
        local_files_only: true,
      });
      id2label = {};
      for (const [k, v] of Object.entries(model.config?.id2label || {})) {
        id2label[Number(k)] = sanitizeRawLabel(v);
      }
      self.postMessage({ id, ok: true, result: { loadMs: Math.round(performance.now() - t0), labelCount: Object.keys(id2label).length } });
    } else if (op === 'EXTRACT') {
      const t0 = performance.now();
      const entities = await extractWithDirectTokenizer(payload.text);
      const latencyMs = +(performance.now() - t0).toFixed(2);
      self.postMessage({ id, ok: true, result: { entities, latencyMs } });
    } else {
      throw new Error('Unknown NLP op: ' + op);
    }
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err?.stack || err?.message || err) });
  }
};
`;

const HARNESS_JS = `
function rpcWorker(worker, op, payload) {
  return new Promise((resolve, reject) => {
    const id = Math.random().toString(36).slice(2);
    const onMsg = (ev) => {
      if (ev.data?.id !== id) return;
      worker.removeEventListener('message', onMsg);
      worker.removeEventListener('error', onErr);
      if (ev.data.ok) resolve(ev.data.result);
      else reject(new Error(ev.data.error || 'Worker RPC failed'));
    };
    const onErr = (err) => {
      worker.removeEventListener('message', onMsg);
      worker.removeEventListener('error', onErr);
      reject(new Error('Worker error: ' + (err?.message || err?.filename || String(err))));
    };
    worker.addEventListener('message', onMsg);
    worker.addEventListener('error', onErr);
    worker.postMessage({ id, op, payload, origin: location.origin }, payload?.transfer || []);
  });
}

function decodeWav16kToFloat32(arrayBuf) {
  const view = new DataView(arrayBuf);
  let off = 12;
  while (off + 8 <= arrayBuf.byteLength) {
    const id = String.fromCharCode(view.getUint8(off), view.getUint8(off+1), view.getUint8(off+2), view.getUint8(off+3));
    const size = view.getUint32(off + 4, true);
    if (id === 'data') {
      const count = Math.floor(size / 2);
      const f32 = new Float32Array(count);
      for (let i = 0; i < count; i++) {
        f32[i] = view.getInt16(off + 8 + i * 2, true) / 32768;
      }
      return f32;
    }
    off += 8 + size + (size % 2);
  }
  throw new Error('WAV missing data chunk');
}

window.__phase0 = {
  async runProbeWorker() {
    const w = new Worker('/probe-worker.js', { type: 'module' });
    try {
      const hw = await rpcWorker(w, 'PROBE', {});
      const jsep = await rpcWorker(w, 'TEST_SINGLE_JSEP', {});
      return { hw, jsep };
    } finally {
      w.terminate();
    }
  },

  async runNlpLifecycleInitAndExtract(modelId, texts) {
    const w = new Worker('/nlp-worker.js', { type: 'module' });
    window.__activeNlpWorker = w;
    const init = await rpcWorker(w, 'INIT', { origin: location.origin, modelId, numThreads: 4 });
    const outputs = [];
    for (const t of texts) {
      outputs.push(await rpcWorker(w, 'EXTRACT', { text: t }));
    }
    return { init, outputs };
  },

  terminateActiveNlpWorker() {
    if (window.__activeNlpWorker) {
      window.__activeNlpWorker.terminate();
      window.__activeNlpWorker = null;
      return true;
    }
    return false;
  },

  async runSttSweepModel({ modelId, device, dtype, numThreads, promptText, clips }) {
    const w = new Worker('/stt-worker.js', { type: 'module' });
    try {
      const init = await rpcWorker(w, 'INIT', { origin: location.origin, modelId, device, dtype, numThreads });
      // Warmup 1 short decode on clip[0] so JIT/shader compilation doesn't skew clip[0] RTF
      const warmWav = await (await fetch('/' + clips[0].wavPath.replace(/^tests\\/e2e\\/audio\\/benchmark\\//, 'audio/'))).arrayBuffer();
      const warmAudio = decodeWav16kToFloat32(warmWav);
      await rpcWorker(w, 'TRANSCRIBE', { audio: warmAudio, promptText });

      const results = [];
      for (const clip of clips) {
        const wavUrl = '/' + clip.wavPath.replace(/^tests\\/e2e\\/audio\\/benchmark\\//, 'audio/');
        const wavBuf = await (await fetch(wavUrl)).arrayBuffer();
        const audio = decodeWav16kToFloat32(wavBuf);
        const res = await rpcWorker(w, 'TRANSCRIBE', { audio, promptText }, []);
        results.push({ id: clip.id, ...res });
      }
      return { init, results };
    } finally {
      w.terminate();
    }
  },

  async runNerSweepModel({ modelId, clips }) {
    const w = new Worker('/nlp-worker.js', { type: 'module' });
    try {
      const init = await rpcWorker(w, 'INIT', { origin: location.origin, modelId, numThreads: 4 });
      // Warmup
      await rpcWorker(w, 'EXTRACT', { text: clips[0].cleanText });
      const results = [];
      for (const clip of clips) {
        const out = await rpcWorker(w, 'EXTRACT', { text: clip.cleanText });
        results.push({ id: clip.id, entities: out.entities, latencyMs: out.latencyMs });
      }
      return { init, results };
    } finally {
      w.terminate();
    }
  },
};
`;

// ============================================================================
// Ephemeral HTTP Server (COOP/COEP/CORP, Strict Single-JSEP ORT Route)
// ============================================================================
async function bundleWorkerJs(source) {
  const res = await esbuild.build({
    stdin: { contents: source, resolveDir: ROOT, loader: 'js' },
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: ['chrome120'],
    define: { 'process.env.NODE_ENV': '"production"' },
    write: false,
  });
  return res.outputFiles[0].text;
}

async function startBenchmarkServer() {
  const [probeWorkerBundle, sttWorkerBundle, nlpWorkerBundle] = await Promise.all([
    bundleWorkerJs(PROBE_WORKER_JS),
    bundleWorkerJs(STT_WORKER_JS),
    bundleWorkerJs(NLP_WORKER_JS),
  ]);
  const jsepRequests = [];
  const forbiddenOrtRequests = [];

  const mimeMap = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.mjs': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.wasm': 'application/wasm',
    '.onnx': 'application/octet-stream',
    '.onnx_data': 'application/octet-stream',
    '.wav': 'audio/wav',
    '.txt': 'text/plain; charset=utf-8',
  };

  function sendStatic(res, filePath, cacheControl = 'no-store') {
    const resolved = path.resolve(filePath);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not Found');
      return;
    }
    const ext = path.extname(resolved);
    res.writeHead(200, {
      'Content-Type': mimeMap[ext] || 'application/octet-stream',
      'Content-Length': fs.statSync(resolved).size,
      'Cache-Control': cacheControl,
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
      'Cross-Origin-Resource-Policy': 'cross-origin',
    });
    fs.createReadStream(resolved).pipe(res);
  }

  const server = http.createServer((req, res) => {
    const urlPath = (req.url || '/').split('?')[0];
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');

    if (urlPath === '/favicon.ico') {
      res.writeHead(204);
      return res.end();
    }
    if (urlPath === '/' || urlPath === '/harness.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(HARNESS_HTML);
    }
    if (urlPath === '/harness.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(HARNESS_JS);
    }
    if (urlPath === '/probe-worker.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(probeWorkerBundle);
    }
    if (urlPath === '/stt-worker.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(sttWorkerBundle);
    }
    if (urlPath === '/nlp-worker.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(nlpWorkerBundle);
    }
    if (urlPath.startsWith('/models/')) {
      const rel = decodeURIComponent(urlPath.slice('/models/'.length));
      if (rel.includes('..') || rel.endsWith('.tmp')) {
        res.writeHead(404);
        return res.end('Forbidden');
      }
      return sendStatic(res, path.join(MODELS_DIR, rel), 'public, max-age=3600');
    }
    if (urlPath.startsWith('/transformers/')) {
      const rel = decodeURIComponent(urlPath.slice('/transformers/'.length));
      if (rel.includes('..')) {
        res.writeHead(404);
        return res.end('Forbidden');
      }
      return sendStatic(res, path.join(TRANSFORMERS_DIST, rel), 'public, max-age=3600');
    }
    if (urlPath.startsWith('/ort-jsep/')) {
      const rel = decodeURIComponent(urlPath.slice('/ort-jsep/'.length));
      const allowed = new Set([
        'ort.wasm.min.mjs',
        'ort.min.mjs',
        'ort-wasm-simd-threaded.jsep.mjs',
        'ort-wasm-simd-threaded.jsep.wasm',
      ]);
      if (!allowed.has(rel)) {
        forbiddenOrtRequests.push(rel);
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        return res.end('Blocked non-JSEP ORT file: ' + rel);
      }
      jsepRequests.push(rel);
      return sendStatic(res, path.join(ORT_DIST, rel), 'public, max-age=3600');
    }
    if (urlPath.startsWith('/audio/')) {
      const rel = decodeURIComponent(urlPath.slice('/audio/'.length));
      if (rel.includes('..')) {
        res.writeHead(404);
        return res.end('Forbidden');
      }
      return sendStatic(res, path.join(ROOT, 'tests', 'e2e', 'audio', 'benchmark', rel), 'no-store');
    }
    res.writeHead(404);
    res.end('Not Found');
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: addr.port, jsepRequests, forbiddenOrtRequests });
    });
  });
}

// ============================================================================
// Actual MV3 Offscreen Document Nested Dedicated Worker Probe
// ============================================================================
async function probeMv3OffscreenNestedWorker(useHeaded = false) {
  const tmpExt = fs.mkdtempSync(path.join(os.tmpdir(), 'oosai-p0-mv3-'));
  const tmpUser = fs.mkdtempSync(path.join(os.tmpdir(), 'oosai-p0-prof-'));
  let context = null;
  try {
    fs.writeFileSync(
      path.join(tmpExt, 'manifest.json'),
      JSON.stringify({
        manifest_version: 3,
        name: 'OOSAI Phase 0 Offscreen Probe',
        version: '0.0.1',
        permissions: ['offscreen'],
        background: { service_worker: 'background.js', type: 'module' },
        cross_origin_embedder_policy: { value: 'require-corp' },
        cross_origin_opener_policy: { value: 'same-origin' },
        content_security_policy: {
          extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'",
        },
      })
    );
    fs.writeFileSync(
      path.join(tmpExt, 'background.js'),
      `
      self.__probeResult = null;
      chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
        if (msg?.type === 'MV3_PROBE_RESULT') {
          self.__probeResult = msg.payload;
        } else if (msg?.type === 'GET_MV3_PROBE_RESULT') {
          sendResponse({ result: self.__probeResult });
          return false;
        }
      });
      async function boot() {
        await chrome.offscreen.createDocument({
          url: 'offscreen.html',
          reasons: ['AUDIO_PLAYBACK'],
          justification: 'Phase 0 nested Dedicated Worker WebGPU and SAB verification',
        });
      }
      boot().catch((e) => { self.__probeResult = { error: String(e) }; });
      `
    );
    fs.writeFileSync(path.join(tmpExt, 'probe.html'), '<!doctype html><title>Probe</title>');
    fs.writeFileSync(path.join(tmpExt, 'offscreen.html'), '<!doctype html><script type="module" src="offscreen.js"></script>');
    fs.writeFileSync(
      path.join(tmpExt, 'offscreen.js'),
      `
      const w = new Worker('./nested-worker.js', { type: 'module' });
      w.onmessage = (ev) => {
        chrome.runtime.sendMessage({
          type: 'MV3_PROBE_RESULT',
          payload: {
            offscreenCrossOriginIsolated: Boolean(self.crossOriginIsolated),
            offscreenSharedArrayBuffer: typeof SharedArrayBuffer !== 'undefined',
            nestedWorker: ev.data,
          },
        });
      };
      w.onerror = (err) => {
        chrome.runtime.sendMessage({ type: 'MV3_PROBE_RESULT', payload: { error: err?.message || 'worker error' } });
      };
      `
    );
    fs.writeFileSync(
      path.join(tmpExt, 'nested-worker.js'),
      `
      (async () => {
        const res = {
          crossOriginIsolated: Boolean(self.crossOriginIsolated),
          sharedArrayBuffer: typeof SharedArrayBuffer !== 'undefined',
          webgpuAvailable: Boolean(navigator.gpu),
          shaderF16: false,
          maxBufferSize: 0,
        };
        if (navigator.gpu) {
          const adapter = await navigator.gpu.requestAdapter();
          if (adapter) {
            res.shaderF16 = adapter.features.has('shader-f16');
            res.maxBufferSize = Number(adapter.limits?.maxBufferSize || 0);
          } else {
            res.webgpuAvailable = false;
          }
        }
        self.postMessage(res);
      })();
      `
    );

    const args = [
      '--enable-unsafe-extension-debugging',
      '--enable-unsafe-webgpu',
      '--no-sandbox',
      ...(useHeaded ? ['--window-position=-2400,-2400'] : ['--headless=new']),
    ];
    context = await chromium.launchPersistentContext(tmpUser, {
      executablePath: CHROME_PATH,
      headless: false,
      ignoreDefaultArgs: ['--disable-extensions'],
      args,
    });

    const browserCdp = await context.browser().newBrowserCDPSession();
    const loaded = await browserCdp.send('Extensions.loadUnpacked', { path: tmpExt });
    const extId = loaded.id;
    const extPage = await context.newPage();
    await extPage.goto(`chrome-extension://${extId}/probe.html`, { waitUntil: 'domcontentloaded' });

    const deadline = Date.now() + 10000;
    let probeResult = null;
    while (Date.now() < deadline) {
      probeResult = await extPage.evaluate(
        () => new Promise((resolve) => chrome.runtime.sendMessage({ type: 'GET_MV3_PROBE_RESULT' }, (r) => resolve(r?.result || null)))
      );
      if (probeResult) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    return probeResult || { error: 'Timed out waiting for MV3 offscreen nested worker probe' };
  } finally {
    if (context) await context.close().catch(() => {});
    fs.rmSync(tmpExt, { recursive: true, force: true });
    fs.rmSync(tmpUser, { recursive: true, force: true });
  }
}

// ============================================================================
// Main Benchmark Runner
// ============================================================================
function findChromeBrowserPidByArg(markerArg) {
  try {
    const out = execFileSync('ps', ['-Ao', 'pid,ppid,args'], { encoding: 'utf8' });
    for (const line of out.split('\n')) {
      if (line.includes(markerArg) && !line.includes('--type=')) {
        const m = line.trim().match(/^(\d+)\s+/);
        if (m) return Number(m[1]);
      }
    }
  } catch {}
  return null;
}

async function launchBrowserAndProbe(origin, forceHeaded = false) {
  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'oosai-p0-main-'));
  const args = [
    '--enable-unsafe-webgpu',
    '--disable-gpu-sandbox',
    ...(forceHeaded ? ['--window-position=-2400,-2400'] : ['--headless=new']),
  ];
  const context = await chromium.launchPersistentContext(tmpProfile, {
    executablePath: CHROME_PATH,
    headless: !forceHeaded,
    args,
  });
  const page = context.pages()[0] || (await context.newPage());
  page.on('pageerror', (err) => console.error('[chrome pageerror]', err.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') console.error('[chrome console.error]', msg.text());
  });
  await page.goto(`${origin}/harness.html`, { waitUntil: 'domcontentloaded' });
  const probe = await page.evaluate(() => window.__phase0.runProbeWorker());
  const chromePid = findChromeBrowserPidByArg(tmpProfile);
  return { context, page, probe, headed: forceHeaded, chromePid, tmpProfile };
}

function median(arr) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : +((s[mid - 1] + s[mid]) / 2).toFixed(3);
}

function percentile(arr, p) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.floor((s.length - 1) * p));
  return s[idx];
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const quickCount = args.has('--quick') ? 6 : null;

  if (!fs.existsSync(MANIFEST_PATH)) {
    throw new Error(`Missing golden manifest at ${MANIFEST_PATH}. Run node scripts/generate-clinical-benchmark-dataset.mjs first.`);
  }
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  const clips = quickCount ? manifest.clips.slice(0, quickCount) : manifest.clips;
  const clipsById = new Map(clips.map((c) => [c.id, c]));
  console.log(`[phase0] Loaded ${clips.length} golden clinical clips (15 dB HVAC+click SNR)`);

  const { server, port, jsepRequests, forbiddenOrtRequests } = await startBenchmarkServer();
  const origin = `http://127.0.0.1:${port}`;
  console.log(`[phase0] Ephemeral COOP/COEP benchmark server listening at ${origin}`);

  let session = null;
  try {
    // 1. Launch real Chrome (try --headless=new with WebGPU first, fallback to offscreen headed if no adapter)
    session = await launchBrowserAndProbe(origin, args.has('--headed'));
    if (!session.probe.hw.webgpuAvailable && !session.headed) {
      console.log('[phase0] WebGPU adapter unavailable in --headless=new; relaunching headed Chrome offscreen for real Apple Metal WebGPU...');
      await session.context.close().catch(() => {});
      fs.rmSync(session.tmpProfile, { recursive: true, force: true });
      session = await launchBrowserAndProbe(origin, true);
    }

    const { page, probe, headed, chromePid } = session;
    console.log(`[phase0] Chrome launched (headed=${headed}, pid=${chromePid})`);
    console.log('[phase0] Dedicated Worker Hardware Probe:', JSON.stringify(probe.hw));
    console.log('[phase0] Single-JSEP ORT WASM Probe:', JSON.stringify(probe.jsep));

    // 2. MV3 Offscreen Nested Dedicated Worker Probe
    console.log('[phase0] Running real Chrome MV3 Offscreen nested Dedicated Worker probe...');
    const mv3Probe = await probeMv3OffscreenNestedWorker(headed);
    console.log('[phase0] MV3 Offscreen Probe:', JSON.stringify(mv3Probe));

    // 3. nlpWorker.terminate() RAM Reclamation Probe
    console.log('[phase0] Measuring nlpWorker.terminate() OS RSS reclamation with Medical-NER-ONNX (222 MB)...');
    const rssBeforeMB = getProcessTreeRssMB(chromePid);
    await page.evaluate(() =>
      window.__phase0.runNlpLifecycleInitAndExtract('onnx-community/Medical-NER-ONNX', [
        'Prescribe Dolo 650 mg twice daily and Pan 40 mg once daily.',
        'Chest X-ray shows mild pleural effusion with no pneumothorax.',
        'Patient denies chest pain; father had diabetes mellitus.',
      ])
    );
    const rssLoadedMB = getProcessTreeRssMB(chromePid);
    await page.evaluate(() => window.__phase0.terminateActiveNlpWorker());
    await new Promise((r) => setTimeout(r, 2000));
    const rssAfterTerminateMB = getProcessTreeRssMB(chromePid);
    const reclaimedMB = rssLoadedMB != null && rssAfterTerminateMB != null ? +(rssLoadedMB - rssAfterTerminateMB).toFixed(1) : null;
    const ramReclamationProbe = {
      rssBeforeMB,
      rssLoadedMB,
      rssAfterTerminateMB,
      reclaimedMB,
      passed: reclaimedMB !== null && reclaimedMB >= 40,
    };
    console.log('[phase0] RAM Reclamation Probe:', JSON.stringify(ramReclamationProbe));

    // 4. STT Sweep
    const sttConfigs = [
      {
        key: 'whisper-base.en_q8_wasm4_noprompt',
        modelId: 'Xenova/whisper-base.en',
        device: 'wasm',
        dtype: 'q8',
        numThreads: 4,
        promptText: '',
      },
      {
        key: 'whisper-base.en_q8_wasm4_prompt',
        modelId: 'Xenova/whisper-base.en',
        device: 'wasm',
        dtype: 'q8',
        numThreads: 4,
        promptText: CLINICAL_SPECIALTY_PROMPT,
      },
      ...(probe.hw.webgpuAvailable
        ? [
            {
              key: 'whisper-large-v3-turbo_q4f16_q4f16_webgpu_prompt',
              modelId: 'onnx-community/whisper-large-v3-turbo',
              device: 'webgpu',
              dtype: { encoder_model: 'q4f16', decoder_model_merged: 'q4f16' },
              numThreads: 4,
              promptText: CLINICAL_SPECIALTY_PROMPT,
            },
            ...(probe.hw.shaderF16
              ? [
                  {
                    key: 'whisper-large-v3-turbo_q4f16_fp16_webgpu_prompt',
                    modelId: 'onnx-community/whisper-large-v3-turbo',
                    device: 'webgpu',
                    dtype: { encoder_model: 'q4f16', decoder_model_merged: 'fp16' },
                    numThreads: 4,
                    promptText: CLINICAL_SPECIALTY_PROMPT,
                  },
                ]
              : []),
            {
              key: 'whisper-large-v3-turbo_q4_q4_webgpu_prompt',
              modelId: 'onnx-community/whisper-large-v3-turbo',
              device: 'webgpu',
              dtype: { encoder_model: 'q4', decoder_model_merged: 'q4' },
              numThreads: 4,
              promptText: CLINICAL_SPECIALTY_PROMPT,
            },
          ]
        : []),
      {
        key: 'distil-medium.en_q8_wasm4_noprompt',
        modelId: 'distil-whisper/distil-medium.en',
        device: 'wasm',
        dtype: 'q8',
        numThreads: 4,
        promptText: '',
      },
      {
        key: 'distil-medium.en_q8_wasm4_prompt',
        modelId: 'distil-whisper/distil-medium.en',
        device: 'wasm',
        dtype: 'q8',
        numThreads: 4,
        promptText: CLINICAL_SPECIALTY_PROMPT,
      },
      {
        key: 'whisper-small_q8_wasm4_noprompt',
        modelId: 'onnx-community/whisper-small',
        device: 'wasm',
        dtype: 'q8',
        numThreads: 4,
        promptText: '',
      },
      {
        key: 'whisper-small_q8_wasm4_prompt',
        modelId: 'onnx-community/whisper-small',
        device: 'wasm',
        dtype: 'q8',
        numThreads: 4,
        promptText: CLINICAL_SPECIALTY_PROMPT,
      },
      {
        key: 'distil-small.en_q8_wasm4_noprompt',
        modelId: 'onnx-community/distil-small.en',
        device: 'wasm',
        dtype: 'q8',
        numThreads: 4,
        promptText: '',
      },
      {
        key: 'distil-small.en_q8_wasm4_prompt',
        modelId: 'onnx-community/distil-small.en',
        device: 'wasm',
        dtype: 'q8',
        numThreads: 4,
        promptText: CLINICAL_SPECIALTY_PROMPT,
      },
      {
        key: 'moonshine-base_q8_wasm1_noprompt',
        modelId: 'onnx-community/moonshine-base-ONNX',
        device: 'wasm',
        dtype: 'q8',
        numThreads: 1,
        promptText: '',
      },
    ];

    const sttResults = [];
    let baselineUnpromptedWer = null;
    let baselinePromptedWer = null;

    if (!args.has('--skip-stt')) {
      for (const cfg of sttConfigs) {
        console.log(`\n[stt] Running ${cfg.key} (${clips.length} clips)...`);
        const tStart = Date.now();
        try {
          const out = await page.evaluate(
            ({ cfg: c, clips: cl }) => window.__phase0.runSttSweepModel({ ...c, clips: cl }),
            { cfg, clips }
          );
          const werSummary = computeMedTermWer(out.results, clipsById);
          if (cfg.key === 'whisper-base.en_q8_wasm4_noprompt') {
            baselineUnpromptedWer = werSummary.medTermWer;
          }
          if (cfg.key === 'whisper-base.en_q8_wasm4_prompt') {
            baselinePromptedWer = werSummary.medTermWer;
          }
          const rtfs = out.results.map((r) => r.rtf);
          const repCollapses = out.results.filter((r) => r.compressionRatio > 2.4).length;
          const relReduction =
            baselinePromptedWer != null && baselinePromptedWer > 0
              ? +(((baselinePromptedWer - werSummary.medTermWer) / baselinePromptedWer)).toFixed(4)
              : null;
          const relReductionUnprompted =
            baselineUnpromptedWer != null && baselineUnpromptedWer > 0
              ? +(((baselineUnpromptedWer - werSummary.medTermWer) / baselineUnpromptedWer)).toFixed(4)
              : null;

          const entry = {
            key: cfg.key,
            modelId: cfg.modelId,
            device: cfg.device,
            dtype: cfg.dtype,
            numThreads: cfg.numThreads,
            prompted: Boolean(cfg.promptText),
            loadMs: out.init.loadMs,
            wallSec: +((Date.now() - tStart) / 1000).toFixed(1),
            medTermWer: werSummary.medTermWer,
            relativeWerReductionVsBase: relReduction,
            relativeWerReductionVsUnpromptedBase: relReductionUnprompted,
            totalErrors: werSummary.totalErrors,
            totalRefWords: werSummary.totalRefWords,
            byCategory: werSummary.byCategory,
            byVoice: werSummary.byVoice,
            meanRtf: +(rtfs.reduce((a, b) => a + b, 0) / Math.max(1, rtfs.length)).toFixed(3),
            medianRtf: median(rtfs),
            p95Rtf: percentile(rtfs, 0.95),
            repetitionCollapses: repCollapses,
            sampleTranscripts: out.results.slice(0, 4).map((r) => ({ id: r.id, text: r.text, rtf: r.rtf })),
            clips: out.results,
          };
          sttResults.push(entry);
          console.log(
            `[stt] ${cfg.key}: MedTermWER=${(entry.medTermWer * 100).toFixed(1)}%` +
              (relReduction != null ? ` (vsPromptBase=${(relReduction * 100).toFixed(1)}%, vsUnpromptBase=${(relReductionUnprompted * 100).toFixed(1)}%)` : '') +
              `, medianRTF=${entry.medianRtf}, p95RTF=${entry.p95Rtf}, loadMs=${entry.loadMs}, repCollapses=${repCollapses}`
          );
        } catch (err) {
          console.error(`[stt] FAILED ${cfg.key}:`, err.message);
          sttResults.push({ key: cfg.key, modelId: cfg.modelId, error: String(err.message || err) });
        }
      }
    }

    // 5. NER Sweep
    const nerConfigs = [
      { key: 'biomedical-ner-all-ONNX_q8_wasm4', modelId: 'onnx-community/biomedical-ner-all-ONNX' },
      { key: 'Medical-NER-ONNX_q8_wasm4', modelId: 'onnx-community/Medical-NER-ONNX' },
    ];
    const nerResults = [];
    if (!args.has('--skip-ner')) {
      for (const cfg of nerConfigs) {
        console.log(`\n[ner] Running ${cfg.key} (${clips.length} clips)...`);
        const out = await page.evaluate(
          ({ cfg: c, clips: cl }) => window.__phase0.runNerSweepModel({ modelId: c.modelId, clips: cl }),
          { cfg, clips }
        );
        const metrics = scoreNerPredictions(out.results, clipsById);
        const latencies = out.results.map((r) => r.latencyMs);
        const entry = {
          key: cfg.key,
          modelId: cfg.modelId,
          loadMs: out.init.loadMs,
          labelCount: out.init.labelCount,
          medianLatencyMs: median(latencies),
          p95LatencyMs: percentile(latencies, 0.95),
          ...metrics,
        };
        nerResults.push(entry);
        console.log(
          `[ner] ${cfg.key}: spanF1=${(entry.spanF1 * 100).toFixed(1)}%, strictTypeF1=${(entry.strictTypeF1 * 100).toFixed(1)}%, assertionAcc=${(entry.assertionAccuracy * 100).toFixed(1)}%, medianLat=${entry.medianLatencyMs}ms`
        );
      }
    }

    // 6. Evaluate Phase 0 Gates & Recommendations
    const byKey = new Map(sttResults.map((r) => [r.key, r]));
    const dmNo = byKey.get('distil-medium.en_q8_wasm4_noprompt');
    const dmYes = byKey.get('distil-medium.en_q8_wasm4_prompt');
    const wsNo = byKey.get('whisper-small_q8_wasm4_noprompt');
    const wsYes = byKey.get('whisper-small_q8_wasm4_prompt');
    const turboQ4f16 = byKey.get('whisper-large-v3-turbo_q4f16_q4f16_webgpu_prompt');
    const turboFp16 = byKey.get('whisper-large-v3-turbo_q4f16_fp16_webgpu_prompt');

    const promptDeltas = {
      distilMediumWerDelta: dmNo && dmYes ? +(dmNo.medTermWer - dmYes.medTermWer).toFixed(4) : null,
      whisperSmallWerDelta: wsNo && wsYes ? +(wsNo.medTermWer - wsYes.medTermWer).toFixed(4) : null,
    };

    const bestWebGpu = [turboQ4f16, turboFp16].filter((x) => x && !x.error).sort((a, b) => a.medTermWer - b.medTermWer)[0];
    const bestCpuWasm = [dmYes, dmNo, wsYes, wsNo].filter((x) => x && !x.error).sort((a, b) => a.medTermWer - b.medTermWer)[0];

    const gates = {
      singleJsepOrtWasmPassed: Boolean(probe.jsep?.passed) && forbiddenOrtRequests.length === 0,
      forbiddenNonJsepRequests: [...new Set(forbiddenOrtRequests)],
      jsepFilesRequested: [...new Set(jsepRequests)],
      dedicatedWorkerWebGpuPassed: Boolean(probe.hw?.webgpuAvailable && probe.hw?.sharedArrayBuffer && probe.hw?.crossOriginIsolated),
      mv3OffscreenNestedWorkerPassed: Boolean(
        mv3Probe?.nestedWorker?.webgpuAvailable &&
          mv3Probe?.nestedWorker?.sharedArrayBuffer &&
          mv3Probe?.nestedWorker?.crossOriginIsolated
      ),
      nlpWorkerRamReclamationPassed: ramReclamationProbe.passed,
      webGpuWerReductionPassed: Boolean(bestWebGpu && bestWebGpu.relativeWerReductionVsBase >= 0.5),
      webGpuRtfGatePassed: Boolean(bestWebGpu && bestWebGpu.medianRtf < 0.35),
      cpuWasmWerReductionVsUnpromptedBasePassed: Boolean(bestCpuWasm && bestCpuWasm.relativeWerReductionVsUnpromptedBase >= 0.5),
      cpuWasmWerReductionVsPromptedBasePassed: Boolean(bestCpuWasm && bestCpuWasm.relativeWerReductionVsBase >= 0.5),
      cpuWasmRtfGatePassed: Boolean(bestCpuWasm && bestCpuWasm.medianRtf < 0.65),
    };

    const report = {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      clipCount: clips.length,
      chromeHeadedForWebGpu: headed,
      hardwareProbes: {
        dedicatedWorker: probe.hw,
        mv3OffscreenNestedWorker: mv3Probe,
        singleJsepOrtWasm: { ...probe.jsep, jsepFilesRequested: gates.jsepFilesRequested, forbiddenRequests: gates.forbiddenNonJsepRequests },
        nlpWorkerTerminateRam: ramReclamationProbe,
      },
      sttSweep: sttResults,
      promptDeltas,
      nerSweep: nerResults,
      gates,
      recommendations: {
        proWebGpuDefault: bestWebGpu?.key || null,
        standardCpuDefault: bestCpuWasm?.key || null,
        liteDefault: 'moonshine-base_q8_wasm1_noprompt',
      },
    };

    fs.mkdirSync(path.dirname(REPORT_PATH), { recursive: true });
    const tmpReport = `${REPORT_PATH}.tmp`;
    fs.writeFileSync(tmpReport, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    fs.renameSync(tmpReport, REPORT_PATH);

    console.log('\n==================== PHASE 0 SUMMARY ====================');
    console.log('Hardware Gates:', JSON.stringify(gates, null, 2));
    console.log('Prompt Deltas (<|startofprev|>):', JSON.stringify(promptDeltas));
    console.log('\nSTT Table:');
    for (const r of sttResults) {
      if (r.error) {
        console.log(`  - ${r.key}: ERROR (${r.error})`);
      } else {
        console.log(
          `  - ${r.key.padEnd(46)} | WER=${(r.medTermWer * 100).toFixed(1).padStart(5)}% | vsPrm=${r.relativeWerReductionVsBase != null ? (r.relativeWerReductionVsBase * 100).toFixed(1).padStart(5) + '%' : '  base'} | vsUnp=${r.relativeWerReductionVsUnpromptedBase != null ? (r.relativeWerReductionVsUnpromptedBase * 100).toFixed(1).padStart(5) + '%' : '  base'} | medRTF=${String(r.medianRtf).padStart(5)} | p95RTF=${String(r.p95Rtf).padStart(5)}`
        );
      }
    }
    console.log('\nNER Table:');
    for (const r of nerResults) {
      console.log(
        `  - ${r.key.padEnd(36)} | spanF1=${(r.spanF1 * 100).toFixed(1)}% | typeF1=${(r.strictTypeF1 * 100).toFixed(1)}% | assertAcc=${(r.assertionAccuracy * 100).toFixed(1)}% | medLat=${r.medianLatencyMs}ms`
      );
    }
    console.log(`\nReport written -> ${path.relative(ROOT, REPORT_PATH)}`);
  } finally {
    if (session?.context) await session.context.close().catch(() => {});
    if (session?.tmpProfile) fs.rmSync(session.tmpProfile, { recursive: true, force: true });
    server.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
