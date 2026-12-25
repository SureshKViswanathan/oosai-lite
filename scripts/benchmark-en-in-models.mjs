#!/usr/bin/env node
/**
 * OOSAI-Lite v2.0 Real-Audio Indian-English (en-IN) Head-to-Head Model & Pipeline Benchmark
 *
 * Runs 100% locally inside real Google Chrome via playwright-core on an ephemeral localhost port
 * (COOP same-origin + COEP require-corp + CORP cross-origin; never touches ports 8788/4201/4202/8789;
 * ZERO external network/CDN/HuggingFace fetches from the browser!).
 *
 * Evaluates Pass-1 Streaming Preview models AND Pass-2 Commit models on BOTH:
 *   - Primary Clinical Benchmark Set (16 clips: Asthma/Rhinitis, Pulmo, Cardio, Diab, Peds, Rad, Safety)
 *   - Held-Out Unseen Validation Set (10 clips: separate unseen Indian brands, dosages, negations, LASA)
 *
 * Measures:
 *   - Exact Cache Size (MB) on disk
 *   - Preview Latency (ms) & Commit Latency (median / p95 ms) & RTF
 *   - Raw Clinical WER (%) vs Post-Formulary Clinical WER (%) (Primary / Held-Out)
 *   - Indian Drug Brand Accuracy (%) (Primary / Held-Out / Combined)
 *   - Clause-Drop Rate (%) (target: 0%)
 *   - ISMP LASA Silent-Rewrite Regressions (%) (hard gate: 0%)
 *   - Prose & Anatomical Colon False Positives (%) (hard gate: 0%)
 *   - Medical-Term Forgetting Rate (%) (catastrophic forgetting guard for en-IN fine-tunes)
 *   - Detailed per-clip root-cause error dump for iterative self-analysis
 *
 * Usage:
 *   node scripts/benchmark-en-in-models.mjs [--models=id1,id2,...] [--out=path.json] [--condition=on|off]
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { chromium } from 'playwright-core';
import { createFormularyMatcher } from '../shared/formularyMatcher.js';
import {
  buildSpecialtyWhisperPrompt,
  buildTerminologyIndex,
  refineTranscriptLocally,
} from '../shared/terminologyEngine.js';
import { applyActionsToPlainText, parseDictationCommands } from '../shared/dictationCommands.js';
import { DEFAULT_TERM_CORRECTIONS } from '../shared/termCorrections.js';
import { filterWhisperSilenceArtifacts } from '../shared/sttQualityGuard.js';
import { mergeFormularyPromptTerms } from '../extension/src/wasm/sttEngine.js';
import { AudioConditioner } from '../extension/src/common/audioConditioner.js';
import { loadBuiltinSpecialtyPacks } from '../backend/src/terminologySeedData.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CHROME_PATH =
  process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const MODELS_DIR = path.join(ROOT, 'backend', 'data', 'models');
const EVAL_MODELS_DIR = process.env.OOSAI_EVAL_MODELS_DIR || '/tmp/oosai-models-eval';
const MANIFEST_PATH = path.join(ROOT, 'backend', 'data', 'benchmark', 'en-in-clinical-manifest.json');
const FORMULARY_PATH = path.join(ROOT, 'backend', 'data', 'packs', 'indian-formulary-v2.json');
const ORT_DIST = path.join(ROOT, 'node_modules', 'onnxruntime-web', 'dist');
const DEFAULT_OUT_PATH = path.join(ROOT, 'backend', 'data', 'benchmark', 'en-in-bench-report.json');

// ============================================================================
// Candidate Model Definitions (Pass 1 Streaming + Pass 2 Commit)
// ============================================================================
export const CANDIDATE_MODELS = [
  // --- Pass 1: Real-Time Streaming Preview Candidates (CPU WASM) ---
  {
    key: 'moonshine-base',
    displayName: 'Moonshine Base (q8)',
    role: 'preview',
    engineKind: 'moonshine',
    modelId: 'onnx-community/moonshine-base-ONNX',
    device: 'wasm',
    dtype: 'q8',
    numThreads: 1,
    filesForSize: [
      'config.json', 'generation_config.json', 'preprocessor_config.json',
      'special_tokens_map.json', 'tokenizer.json', 'tokenizer_config.json',
      'onnx/encoder_model_quantized.onnx', 'onnx/decoder_model_merged_quantized.onnx',
    ],
  },
  {
    key: 'moonshine-streaming-small',
    displayName: 'Moonshine Streaming Small (q8)',
    role: 'preview',
    engineKind: 'moonshine',
    modelId: 'Workmind/moonshine-streaming-small-ONNX',
    device: 'wasm',
    dtype: 'q8',
    numThreads: 1,
    filesForSize: [
      'config.json', 'generation_config.json', 'preprocessor_config.json',
      'special_tokens_map.json', 'tokenizer.json', 'tokenizer_config.json',
      'onnx/encoder_model_quantized.onnx', 'onnx/decoder_model_merged_quantized.onnx',
    ],
  },
  {
    key: 'zipformer-en-stock',
    displayName: 'Sherpa Zipformer EN Stock (int8)',
    role: 'preview',
    engineKind: 'zipformer',
    modelId: 'csukuangfj/sherpa-onnx-streaming-zipformer-en-2023-06-26',
    device: 'wasm',
    dtype: 'q8',
    numThreads: 1,
    zipformerFiles: {
      tokens: 'tokens.txt',
      encoder: 'encoder-epoch-99-avg-1-chunk-16-left-128.int8.onnx',
      decoder: 'decoder-epoch-99-avg-1-chunk-16-left-128.onnx',
      joiner: 'joiner-epoch-99-avg-1-chunk-16-left-128.int8.onnx',
    },
    filesForSize: [
      'tokens.txt',
      'encoder-epoch-99-avg-1-chunk-16-left-128.int8.onnx',
      'decoder-epoch-99-avg-1-chunk-16-left-128.onnx',
      'joiner-epoch-99-avg-1-chunk-16-left-128.int8.onnx',
    ],
  },
  {
    key: 'zipformer-en-in',
    displayName: 'Sherpa Zipformer en-IN (int8)',
    role: 'preview',
    engineKind: 'zipformer',
    modelId: 'Akshatkasera007/STT-streaming-zipformer-indian-en',
    device: 'wasm',
    dtype: 'q8',
    numThreads: 1,
    zipformerFiles: {
      tokens: 'tokens.txt',
      encoder: 'encoder-epoch-10-avg-5-chunk-64-left-256.int8.onnx',
      decoder: 'decoder-epoch-10-avg-5-chunk-64-left-256.int8.onnx',
      joiner: 'joiner-epoch-10-avg-5-chunk-64-left-256.int8.onnx',
    },
    filesForSize: [
      'tokens.txt',
      'encoder-epoch-10-avg-5-chunk-64-left-256.int8.onnx',
      'decoder-epoch-10-avg-5-chunk-64-left-256.int8.onnx',
      'joiner-epoch-10-avg-5-chunk-64-left-256.int8.onnx',
    ],
  },

  // --- Pass 2: CPU WASM Commit Candidates ---
  {
    key: 'whisper-small-stock',
    displayName: 'Whisper Small Stock (q8)',
    role: 'commit',
    engineKind: 'whisper',
    modelId: 'onnx-community/whisper-small',
    device: 'wasm',
    dtype: 'q8',
    numThreads: 4,
    filesForSize: [
      'added_tokens.json', 'config.json', 'generation_config.json', 'merges.txt',
      'normalizer.json', 'preprocessor_config.json', 'special_tokens_map.json',
      'tokenizer.json', 'tokenizer_config.json', 'vocab.json',
      'onnx/encoder_model_quantized.onnx', 'onnx/decoder_model_merged_quantized.onnx',
    ],
  },
  {
    key: 'whisper-small-svarah-lora',
    displayName: 'Whisper Small Svarah LoRA en-IN (q8)',
    role: 'commit',
    engineKind: 'whisper',
    modelId: 'ks12G55/whisper-small-svarah-lora-onnx',
    device: 'wasm',
    dtype: 'q8',
    numThreads: 4,
    filesForSize: [
      'added_tokens.json', 'config.json', 'generation_config.json', 'merges.txt',
      'normalizer.json', 'preprocessor_config.json', 'special_tokens_map.json',
      'tokenizer.json', 'tokenizer_config.json', 'vocab.json',
      'onnx/encoder_model_quantized.onnx', 'onnx/decoder_model_merged_quantized.onnx',
    ],
  },
  {
    key: 'whisper-small-hinglish-mucs',
    displayName: 'Whisper Small Hinglish MUCS (q8)',
    role: 'commit',
    engineKind: 'whisper',
    modelId: 'Abhi2129/whisper-small-hinglish-mucs-onnx',
    device: 'wasm',
    dtype: 'q8',
    numThreads: 4,
    filesForSize: [
      'config.json', 'generation_config.json', 'preprocessor_config.json',
      'tokenizer.json', 'tokenizer_config.json',
      'onnx/encoder_model_quantized.onnx', 'onnx/decoder_model_merged_quantized.onnx',
    ],
  },
  {
    key: 'whisper-small-indian-nptel',
    displayName: 'Whisper Small Indian-EN NPTEL (q8)',
    role: 'commit',
    engineKind: 'whisper',
    modelId: 'theshivam7/whisper-small-indian-english',
    device: 'wasm',
    dtype: 'q8',
    numThreads: 4,
    filesForSize: [
      'added_tokens.json', 'config.json', 'generation_config.json', 'merges.txt',
      'normalizer.json', 'preprocessor_config.json', 'special_tokens_map.json',
      'tokenizer.json', 'tokenizer_config.json', 'vocab.json',
      'onnx/encoder_model_quantized.onnx', 'onnx/decoder_model_merged_quantized.onnx',
    ],
  },
  {
    key: 'whisper-base-svarah',
    displayName: 'Whisper Base Svarah en-IN (q8)',
    role: 'commit',
    engineKind: 'whisper',
    modelId: 'bryandts/whisper-base-en-india-accent-svarah',
    device: 'wasm',
    dtype: 'q8',
    numThreads: 4,
    filesForSize: [
      'added_tokens.json', 'config.json', 'generation_config.json', 'merges.txt',
      'normalizer.json', 'preprocessor_config.json', 'special_tokens_map.json',
      'tokenizer.json', 'tokenizer_config.json', 'vocab.json',
      'onnx/encoder_model_quantized.onnx', 'onnx/decoder_model_merged_quantized.onnx',
    ],
  },

  // --- Pass 2: WebGPU Commit Candidates ---
  {
    key: 'whisper-turbo-stock-webgpu',
    displayName: 'Whisper Large-v3-Turbo Stock (q4f16/fp16)',
    role: 'commit',
    engineKind: 'whisper',
    modelId: 'onnx-community/whisper-large-v3-turbo',
    device: 'webgpu',
    dtype: { encoder_model: 'q4f16', decoder_model_merged: 'fp16' },
    numThreads: 4,
    filesForSize: [
      'added_tokens.json', 'config.json', 'generation_config.json', 'merges.txt',
      'normalizer.json', 'preprocessor_config.json', 'special_tokens_map.json',
      'tokenizer.json', 'tokenizer_config.json', 'vocab.json',
      'onnx/encoder_model_q4f16.onnx', 'onnx/decoder_model_merged_fp16.onnx',
    ],
  },
  {
    key: 'whisper-turbo-stock-compact',
    displayName: 'Whisper Large-v3-Turbo Stock (q4f16/q4f16)',
    role: 'commit',
    engineKind: 'whisper',
    modelId: 'onnx-community/whisper-large-v3-turbo',
    device: 'webgpu',
    dtype: { encoder_model: 'q4f16', decoder_model_merged: 'q4f16' },
    numThreads: 4,
    filesForSize: [
      'added_tokens.json', 'config.json', 'generation_config.json', 'merges.txt',
      'normalizer.json', 'preprocessor_config.json', 'special_tokens_map.json',
      'tokenizer.json', 'tokenizer_config.json', 'vocab.json',
      'onnx/encoder_model_q4f16.onnx', 'onnx/decoder_model_merged_q4f16.onnx',
    ],
  },
  {
    key: 'whisper-turbo-hybrid',
    displayName: 'Whisper Large-v3-Turbo Hybrid (WebGPU Enc q4f16 + WASM Dec q8)',
    role: 'commit',
    engineKind: 'whisper',
    modelId: 'onnx-community/whisper-large-v3-turbo',
    device: { encoder_model: 'webgpu', decoder_model_merged: 'wasm' },
    dtype: { encoder_model: 'q4f16', decoder_model_merged: 'q8' },
    numThreads: 4,
    filesForSize: [
      'added_tokens.json', 'config.json', 'generation_config.json', 'merges.txt',
      'normalizer.json', 'preprocessor_config.json', 'special_tokens_map.json',
      'tokenizer.json', 'tokenizer_config.json', 'vocab.json',
      'onnx/encoder_model_q4f16.onnx', 'onnx/decoder_model_merged_quantized.onnx',
    ],
  },
  {
    key: 'whisper-turbo-tejveer-webgpu',
    displayName: 'Tejveer Indian-Accent Whisper Turbo (q4f16/fp16)',
    role: 'commit',
    engineKind: 'whisper',
    supportsPromptBias: false,
    modelId: 'Tejveer12/Indian-Accent-English-Whisper-Finetuned',
    device: 'webgpu',
    dtype: { encoder_model: 'q4f16', decoder_model_merged: 'fp16' },
    numThreads: 4,
    filesForSize: [
      'added_tokens.json', 'config.json', 'generation_config.json', 'merges.txt',
      'normalizer.json', 'preprocessor_config.json', 'special_tokens_map.json',
      'tokenizer.json', 'tokenizer_config.json', 'vocab.json',
      'onnx/encoder_model_q4f16.onnx', 'onnx/decoder_model_merged_fp16.onnx',
    ],
  },
  {
    key: 'whisper-turbo-tejveer-compact',
    displayName: 'Tejveer Indian-Accent Whisper Turbo (q4f16/q4f16)',
    role: 'commit',
    engineKind: 'whisper',
    supportsPromptBias: false,
    modelId: 'Tejveer12/Indian-Accent-English-Whisper-Finetuned',
    device: 'webgpu',
    dtype: { encoder_model: 'q4f16', decoder_model_merged: 'q4f16' },
    numThreads: 4,
    filesForSize: [
      'added_tokens.json', 'config.json', 'generation_config.json', 'merges.txt',
      'normalizer.json', 'preprocessor_config.json', 'special_tokens_map.json',
      'tokenizer.json', 'tokenizer_config.json', 'vocab.json',
      'onnx/encoder_model_q4f16.onnx', 'onnx/decoder_model_merged_q4f16.onnx',
    ],
  },
  {
    key: 'parakeet-tdt-webgpu',
    displayName: 'Parakeet-TDT-0.6B-v2 (WebGPU int8)',
    role: 'commit',
    engineKind: 'parakeet',
    modelId: 'istupakov/parakeet-tdt-0.6b-v2-onnx',
    device: 'webgpu',
    dtype: 'q8',
    numThreads: 4,
    filesForSize: [
      'config.json', 'vocab.txt', 'nemo128.onnx',
      'encoder-model.int8.onnx', 'decoder_joint-model.int8.onnx',
    ],
  },
  {
    key: 'parakeet-tdt-cpu',
    displayName: 'Parakeet-TDT-0.6B-v2 (CPU WASM int8)',
    role: 'commit',
    engineKind: 'parakeet',
    modelId: 'istupakov/parakeet-tdt-0.6b-v2-onnx',
    device: 'wasm',
    dtype: 'q8',
    numThreads: 4,
    filesForSize: [
      'config.json', 'vocab.txt', 'nemo128.onnx',
      'encoder-model.int8.onnx', 'decoder_joint-model.int8.onnx',
    ],
  },
];

// ============================================================================
// Resolve Model Directory & On-Disk Cache Size
// ============================================================================
function resolveModelBaseDir(modelId) {
  const relParts = modelId.split('/');
  const inMirror = path.join(MODELS_DIR, ...relParts);
  if (fs.existsSync(inMirror)) return inMirror;
  const inEval = path.join(EVAL_MODELS_DIR, ...relParts);
  if (fs.existsSync(inEval)) return inEval;
  return null;
}

function modelHasRequiredFiles(cand) {
  const dir = resolveModelBaseDir(cand.modelId);
  if (!dir) return false;
  for (const rel of cand.filesForSize) {
    const full = path.join(dir, rel);
    if (!fs.existsSync(full) || fs.statSync(full).size <= 0) return false;
  }
  return true;
}

function measureModelSizeMB(cand) {
  const dir = resolveModelBaseDir(cand.modelId);
  if (!dir) return 0;
  let bytes = 0;
  for (const rel of cand.filesForSize) {
    const full = path.join(dir, rel);
    if (fs.existsSync(full)) bytes += fs.statSync(full).size;
  }
  return +(bytes / (1024 * 1024)).toFixed(1);
}

// ============================================================================
// Build Production Terminology Bundle & Specialty Prompts
// ============================================================================
function buildProductionTerminologyBundle() {
  const rawPacks = loadBuiltinSpecialtyPacks();
  const packs = [];
  const rules = [];
  for (const p of rawPacks) {
    packs.push({
      packKey: p.packKey,
      displayName: p.displayName,
      enabled: p.enabled !== 0,
      source: p.source || 'builtin',
      promptTerms: p.promptTerms || [],
    });
    for (const r of p.exactRules || []) {
      rules.push({
        packKey: p.packKey,
        ruleType: 'exact',
        from: r.from,
        to: r.to,
        source: 'builtin',
        status: 'approved',
      });
    }
    for (const c of p.canonicalTerms || []) {
      const term = typeof c === 'string' ? c : c.term;
      const hints = typeof c === 'string' ? [] : c.hints || [];
      if (term) {
        rules.push({
          packKey: p.packKey,
          ruleType: 'canonical',
          from: term,
          to: term,
          contextHints: hints,
          source: 'builtin',
          status: 'approved',
        });
      }
    }
  }
  return {
    version: 1,
    config: { mode: 'LOCAL_PACKS', autoApplyThreshold: 0.92, suggestThreshold: 0.78 },
    packs,
    rules,
  };
}

function specialtyToPackKeys(specialty) {
  const sp = String(specialty || '').toLowerCase();
  if (sp === 'radiology') return ['radiology', 'general-medicine', 'indian-pharma'];
  if (sp === 'cardiology') return ['cardiology', 'general-medicine', 'indian-pharma'];
  if (sp === 'orthopedics') return ['orthopedics', 'general-medicine', 'indian-pharma'];
  if (sp === 'neurology') return ['neurology', 'general-medicine', 'indian-pharma'];
  return ['general-medicine', 'indian-pharma', 'radiology'];
}

// ============================================================================
// Exact Clinical WER, Brand Accuracy, Clause-Drop & Safety Scoring
// ============================================================================
const NUMBER_WORDS = new Map([
  ['zero', '0'], ['one', '1'], ['two', '2'], ['three', '3'], ['four', '4'],
  ['five', '5'], ['six', '6'], ['seven', '7'], ['eight', '8'], ['nine', '9'],
  ['ten', '10'],
]);

function normalizeClinicalForWer(str) {
  let s = String(str || '').toLowerCase();
  s = s
    .replace(/%/g, ' percent ')
    .replace(/\bsp\s*o\s*2\b/g, 'spo2')
    .replace(/\bhb\s*a\s*1\s*c\b/g, 'hba1c')
    .replace(/\b(\d+)\s*\/\s*(\d+)\b/g, '$1/$2')
    .replace(/(\d+(?:\.\d+)?)\s*(mg|mcg|ml|gm|g|iu)\b/g, '$1 $2')
    .replace(/\bmilligrams?\b/g, 'mg')
    .replace(/\bmicrograms?\b/g, 'mcg')
    .replace(/\bmilliliters?\b|\bmillilitres?\b/g, 'ml')
    .replace(/\bgrams?\b/g, 'g')
    .replace(/\bx[\s-]+ray\b/g, 'xray')
    .replace(/\bl[\s-]?4[\s-]+l[\s-]?5\b/g, 'l4 l5')
    .replace(/\bzerodol[\s-]+sp\b/g, 'zerodol sp')
    .replace(/[^a-z0-9/\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const toks = s ? s.split(' ') : [];
  return toks.map((t) => NUMBER_WORDS.get(t) || t);
}

function wordEditDistance(refToks, hypToks) {
  const m = refToks.length;
  const n = hypToks.length;
  const dp = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = refToks[i - 1] === hypToks[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return dp[m][n];
}

function computeWordDiffPairs(refToks, hypToks) {
  const m = refToks.length;
  const n = hypToks.length;
  const dp = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = refToks[i - 1] === hypToks[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  const diffs = [];
  let i = m;
  let j = n;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && refToks[i - 1] === hypToks[j - 1]) {
      i--;
      j--;
    } else if (i > 0 && j > 0 && dp[i][j] === dp[i - 1][j - 1] + 1) {
      diffs.push(`SUB:${refToks[i - 1]}->${hypToks[j - 1]}`);
      i--;
      j--;
    } else if (i > 0 && dp[i][j] === dp[i - 1][j] + 1) {
      diffs.push(`DEL:${refToks[i - 1]}`);
      i--;
    } else {
      diffs.push(`INS:${hypToks[j - 1]}`);
      j--;
    }
  }
  return diffs.reverse();
}

function containsBrandExact(text, brand) {
  const norm = (s) =>
    String(s || '')
      .toLowerCase()
      .replace(/(\d)(mg|mcg|gm|ml|iu|g)\b/g, '$1 $2')
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
  return ` ${norm(text)} `.includes(` ${norm(brand)} `);
}

const CLAUSE_STOPWORDS = new Set([
  'a', 'an', 'the', 'of', 'in', 'on', 'at', 'to', 'for', 'with', 'and', 'or', 'is', 'are', 'has', 'have',
]);

function checkClauseDropped(clause, hypText) {
  const clauseWords = normalizeClinicalForWer(clause).filter((w) => !CLAUSE_STOPWORDS.has(w));
  if (clauseWords.length === 0) return false;
  const hypSet = new Set(normalizeClinicalForWer(hypText));
  let hits = 0;
  for (const w of clauseWords) {
    if (hypSet.has(w)) hits++;
  }
  return hits / clauseWords.length < 0.5;
}

const KEY_MEDICAL_TERMS = [
  'cardiovascular', 'respiratory', 'bilateral', 'wheeze', 'bronchial', 'asthma', 'allergic', 'rhinitis',
  'rotacaps', 'inhaler', 'nebulization', 'hemoptysis', 'murmurs', 'orthopnea', 'echocardiogram',
  'hypoglycemia', 'seizures', 'otitis', 'dehydration', 'pleural', 'effusion', 'costophrenic',
  'cardiomegaly', 'pneumothorax', 'bronchiectasis', 'subcarinal', 'lymphadenopathy', 'desiccation',
  'bronchitis', 'rhonchi', 'hypertension', 'edema', 'neuropathy', 'epigastric', 'melena',
  'cholelithiasis', 'hydronephrosis', 'colonoscopy', 'polyp',
];

function computeMedicalTermRetention(clipResults) {
  let total = 0;
  let kept = 0;
  for (const r of clipResults) {
    const refToks = new Set(normalizeClinicalForWer(r.reference));
    const hypToks = new Set(normalizeClinicalForWer(r.postText));
    for (const term of KEY_MEDICAL_TERMS) {
      if (refToks.has(term)) {
        total++;
        if (hypToks.has(term)) kept++;
      }
    }
  }
  return {
    total,
    kept,
    retentionPct: total > 0 ? +((kept / total) * 100).toFixed(1) : 100,
  };
}

function median(arr) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

function p95(arr) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(s.length * 0.95))];
}

// ============================================================================
// Browser Harness & Unified Benchmark Worker (Bundled with esbuild)
// ============================================================================
const HARNESS_HTML = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>OOSAI-Lite en-IN Model Benchmark</title></head>
<body><pre id="status">ready</pre><script type="module" src="/harness.js"></script></body>
</html>`;

const HARNESS_JS = `
let worker = null;
let seq = 0;
const pending = new Map();

function spawnWorker() {
  if (worker) {
    try { worker.terminate(); } catch {}
  }
  pending.clear();
  worker = new Worker('/bench-worker.js', { type: 'module' });
  worker.onmessage = (ev) => {
    const { id, ok, result, error } = ev.data || {};
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    if (ok) entry.resolve(result);
    else entry.reject(new Error(error || 'worker error'));
  };
  worker.onerror = (ev) => {
    for (const [, entry] of pending) entry.reject(new Error(ev?.message || 'worker crash'));
    pending.clear();
  };
}

function callWorker(op, payload = {}) {
  if (!worker) spawnWorker();
  const id = ++seq;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    worker.postMessage({ id, op, payload });
  });
}

window.__bench = {
  resetWorker() {
    spawnWorker();
    return true;
  },
  async probe() {
    return callWorker('PROBE');
  },
  async initModel(cfg) {
    return callWorker('INIT', { ...cfg, origin: location.origin });
  },
  async runClip(audioUrl, opts = {}) {
    const res = await fetch(audioUrl);
    if (!res.ok) throw new Error('Audio fetch failed: ' + res.status);
    const wavBuf = await res.arrayBuffer();
    const view = new DataView(wavBuf);
    let offset = 12;
    let dataOffset = 44;
    let dataSize = wavBuf.byteLength - 44;
    while (offset + 8 <= wavBuf.byteLength) {
      const id =
        String.fromCharCode(view.getUint8(offset)) +
        String.fromCharCode(view.getUint8(offset + 1)) +
        String.fromCharCode(view.getUint8(offset + 2)) +
        String.fromCharCode(view.getUint8(offset + 3));
      const size = view.getUint32(offset + 4, true);
      if (id === 'data') {
        dataOffset = offset + 8;
        dataSize = Math.min(size, wavBuf.byteLength - dataOffset);
        break;
      }
      offset += 8 + size + (size % 2);
    }
    const samples = Math.floor(dataSize / 2);
    const f32 = new Float32Array(samples);
    for (let i = 0; i < samples; i++) {
      f32[i] = view.getInt16(dataOffset + i * 2, true) / 32768;
    }
    return callWorker('RUN_CLIP', { audio: f32, ...opts });
  },
  async dispose() {
    if (!worker) return { ok: true };
    const res = await callWorker('DISPOSE').catch(() => ({}));
    try { worker.terminate(); } catch {}
    worker = null;
    return res;
  },
};
document.getElementById('status').textContent = 'bench-ready';
`;

const WORKER_SRC_ENTRY = `
import { pipeline, env, LogitsProcessorList } from '@huggingface/transformers';
import {
  GeneratedOnlyRepetitionGuardProcessor,
  computeTextCompressionRatio,
  filterWhisperSilenceArtifacts,
} from '${path.join(ROOT, 'shared', 'sttQualityGuard.js')}';
import { alignPcmTo80Samples } from '${path.join(ROOT, 'extension', 'src', 'wasm', 'moonshineStreamEngine.js')}';
import { ParakeetTdtEngine } from '${path.join(ROOT, 'extension', 'src', 'wasm', 'parakeetEngine.js')}';
import * as zipformerEngine from '${path.join(ROOT, 'extension', 'src', 'wasm', 'zipformerEngine.js')}';
import { AudioConditioner } from '${path.join(ROOT, 'extension', 'src', 'common', 'audioConditioner.js')}';

let activeKind = '';
let activeCfg = null;
let activePipe = null;
let activeParakeet = null;
let activeOrigin = '';

async function probeHardware() {
  const out = {
    crossOriginIsolated: Boolean(self.crossOriginIsolated),
    sharedArrayBuffer: typeof SharedArrayBuffer !== 'undefined',
    hardwareConcurrency: Number(navigator.hardwareConcurrency || 0),
    webgpuAvailable: Boolean(navigator.gpu),
    shaderF16: false,
    adapterInfo: null,
  };
  if (navigator.gpu) {
    try {
      const adapter = await navigator.gpu.requestAdapter();
      if (adapter) {
        out.shaderF16 = adapter.features.has('shader-f16');
        out.adapterInfo = adapter.info ? {
          vendor: adapter.info.vendor || '',
          architecture: adapter.info.architecture || '',
          description: adapter.info.description || '',
        } : null;
      } else {
        out.webgpuAvailable = false;
      }
    } catch {
      out.webgpuAvailable = false;
    }
  }
  return out;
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

function buildWhisperPromptIds(pipe, promptText) {
  const clean = String(promptText || '').trim();
  if (!clean) return null;
  const tokenizer = pipe?.tokenizer;
  const genCfg = pipe?.model?.generation_config;
  if (!tokenizer || !genCfg) return null;

  const startOfPrev = genCfg.prev_sot_token_id ?? getTokenId(tokenizer, '<|startofprev|>');
  const sot = genCfg.decoder_start_token_id;
  const noTs = genCfg.no_timestamps_token_id;
  const eosRaw = genCfg.eos_token_id ?? pipe?.model?.config?.eos_token_id;
  const eosTokenId = Array.isArray(eosRaw) ? Number(eosRaw[0]) : Number(eosRaw ?? 50257);
  if (!Number.isInteger(startOfPrev) || !Number.isInteger(sot) || !Number.isInteger(noTs)) return null;

  const promptTokens = tokenizer
    .encode(clean, { add_special_tokens: false })
    .map(Number)
    .filter((n) => Number.isInteger(n) && n >= 0 && n < eosTokenId)
    .slice(0, 180);
  if (promptTokens.length === 0) return null;

  if (genCfg.is_multilingual || genCfg.lang_to_id) {
    const langId = genCfg.lang_to_id?.['<|en|>'] ?? genCfg.lang_to_id?.en ?? getTokenId(tokenizer, '<|en|>');
    const taskId = genCfg.task_to_id?.transcribe ?? getTokenId(tokenizer, '<|transcribe|>');
    if (Number.isInteger(langId) && Number.isInteger(taskId)) {
      return [startOfPrev, ...promptTokens, sot, langId, taskId, noTs];
    }
  }
  return [startOfPrev, ...promptTokens, sot, noTs];
}

function applyAudioConditioner(pcm16k) {
  const cond = new AudioConditioner({ sampleRate: 16000, noiseSuppression: true });
  const frameSize = 512;
  const out = new Float32Array(pcm16k.length);
  for (let i = 0; i < pcm16k.length; i += frameSize) {
    const slice = pcm16k.subarray(i, Math.min(pcm16k.length, i + frameSize));
    const processed = cond.processFrame(slice);
    out.set(processed, i);
  }
  return out;
}

async function fetchModelBytes(origin, modelId, rel) {
  const res = await fetch(origin + '/models/' + modelId + '/' + rel);
  if (!res.ok) throw new Error('Failed to fetch model file ' + modelId + '/' + rel + ': ' + res.status);
  return new Uint8Array(await res.arrayBuffer());
}

async function initModel(cfg) {
  await disposeAll();
  activeOrigin = cfg.origin;
  activeKind = cfg.engineKind;
  activeCfg = cfg;
  const ortDir = cfg.origin + '/ort-jsep/';

  env.allowRemoteModels = false;
  env.allowLocalModels = true;
  env.localModelPath = cfg.origin + '/models/';
  env.useBrowserCache = false;
  env.useCustomCache = false;
  if (env.backends?.onnx?.wasm) {
    env.backends.onnx.wasm.wasmPaths = {
      mjs: ortDir + 'ort-wasm-simd-threaded.jsep.mjs',
      wasm: ortDir + 'ort-wasm-simd-threaded.jsep.wasm',
    };
    env.backends.onnx.wasm.numThreads = cfg.numThreads || 4;
    env.backends.onnx.wasm.proxy = false;
  }

  const t0 = performance.now();

  if (cfg.engineKind === 'whisper' || cfg.engineKind === 'moonshine') {
    activePipe = await pipeline('automatic-speech-recognition', cfg.modelId, {
      device: cfg.device,
      dtype: cfg.dtype,
      local_files_only: true,
    });
    const loadMs = Math.round(performance.now() - t0);
    return {
      loadMs,
      engineKind: cfg.engineKind,
      modelType: activePipe.model?.config?.model_type || cfg.engineKind,
      isMultilingual: Boolean(activePipe.model?.generation_config?.is_multilingual),
    };
  }

  if (cfg.engineKind === 'parakeet') {
    activeParakeet = new ParakeetTdtEngine({
      modelLoader: (relFile) => fetchModelBytes(cfg.origin, cfg.modelId, relFile),
      webgpuSpeedGuardMaxMs: 15000,
    });
    const info = await activeParakeet.init('', {
      device: cfg.device,
      ortDir,
      numThreads: cfg.numThreads || 4,
      skipCache: true,
    });
    const loadMs = Math.round(performance.now() - t0);
    return { loadMs, engineKind: 'parakeet', ...info };
  }

  if (cfg.engineKind === 'zipformer') {
    const f = cfg.zipformerFiles;
    const [tokens, encoder, decoder, joiner] = await Promise.all([
      fetchModelBytes(cfg.origin, cfg.modelId, f.tokens),
      fetchModelBytes(cfg.origin, cfg.modelId, f.encoder),
      fetchModelBytes(cfg.origin, cfg.modelId, f.decoder),
      fetchModelBytes(cfg.origin, cfg.modelId, f.joiner),
    ]);
    const info = await zipformerEngine.initZipformerStream('', {
      modelId: cfg.modelId,
      ortDir,
      numThreads: 1,
      skipCache: true,
      force: true,
      hotwords: cfg.hotwords || [],
      modelBuffers: { tokens, encoder, decoder, joiner },
    });
    const loadMs = Math.round(performance.now() - t0);
    return { loadMs, engineKind: 'zipformer', ...info };
  }

  throw new Error('Unsupported engineKind: ' + cfg.engineKind);
}

async function runClip(payload) {
  let audio = payload.audio instanceof Float32Array ? payload.audio : new Float32Array(payload.audio);
  if (payload.maxSeconds && Number(payload.maxSeconds) > 0) {
    const capSamples = Math.min(audio.length, Math.round(Number(payload.maxSeconds) * 16000));
    audio = audio.subarray(0, capSamples);
  }
  if (payload.conditionAudio) {
    audio = applyAudioConditioner(audio);
  }
  const durSec = audio.length / 16000;

  if (activeKind === 'moonshine') {
    // Measure streaming preview latency on a realistic 1.5s incremental window
    const previewSlice = alignPcmTo80Samples(audio.subarray(0, Math.min(audio.length, 24000)));
    const tp0 = performance.now();
    await activePipe(previewSlice, {
      max_new_tokens: 24,
      return_timestamps: false,
      do_sample: false,
      temperature: 0,
    });
    const previewMs = Math.round(performance.now() - tp0);

    // Full utterance decode
    const aligned = alignPcmTo80Samples(audio);
    const t0 = performance.now();
    const maxNewTokens = Math.min(188, Math.max(24, Math.ceil(durSec * 10)));
    const out = await activePipe(aligned, {
      max_new_tokens: maxNewTokens,
      return_timestamps: false,
      do_sample: false,
      temperature: 0,
    });
    const commitMs = Math.round(performance.now() - t0);
    const text = filterWhisperSilenceArtifacts(String(out?.text || '').trim());
    return {
      text,
      previewMs,
      commitMs,
      durationSec: +durSec.toFixed(2),
      rtf: +(commitMs / 1000 / Math.max(0.1, durSec)).toFixed(3),
    };
  }

  if (activeKind === 'zipformer') {
    if (Array.isArray(payload.hotwords)) {
      zipformerEngine.updateZipformerHotwords(payload.hotwords);
    }
    zipformerEngine.startZipformerUtterance({ utteranceId: Date.now() });
    const stepSamples = 3200; // 200 ms feed cadence
    const chunkComputeMs = [];
    const t0 = performance.now();
    for (let pos = 0; pos < audio.length; pos += stepSamples) {
      const slice = audio.subarray(pos, Math.min(audio.length, pos + stepSamples));
      const r = await zipformerEngine.feedZipformerPcm(slice);
      if (r.computeMs > 0) chunkComputeMs.push(r.computeMs);
    }
    const flushRes = await zipformerEngine.flushZipformerUtterance({ tailSilenceSec: 0.45, resetAfter: true });
    const commitMs = Math.round(performance.now() - t0);
    const rt = zipformerEngine.getZipformerRuntimeInfo();
    const chunkCadenceMs = (rt.decodeChunkLen || 32) * 10;
    const medStepCompute = chunkComputeMs.length
      ? chunkComputeMs.sort((a, b) => a - b)[Math.floor(chunkComputeMs.length / 2)]
      : 0;
    // True streaming preview latency = acoustic chunk cadence (e.g. 320 ms for chunk-32, 1280 ms for chunk-128) + step compute
    // Also report step compute separately.
    const previewMs = medStepCompute;
    return {
      text: String(flushRes?.rawText || '').trim(),
      previewMs,
      chunkCadenceMs,
      totalPreviewLatencyMs: chunkCadenceMs + medStepCompute,
      commitMs,
      durationSec: +durSec.toFixed(2),
      rtf: +(commitMs / 1000 / Math.max(0.1, durSec)).toFixed(3),
    };
  }

  if (activeKind === 'parakeet') {
    const t0 = performance.now();
    const res = await activeParakeet.transcribe(audio);
    const commitMs = Math.round(performance.now() - t0);
    return {
      text: String(res?.text || '').trim(),
      previewMs: null,
      commitMs,
      durationSec: +durSec.toFixed(2),
      rtf: +(commitMs / 1000 / Math.max(0.1, durSec)).toFixed(3),
      lowConfidenceCount: Array.isArray(res?.lowConfidenceWords) ? res.lowConfidenceWords.length : 0,
    };
  }

  if (activeKind === 'whisper') {
    const promptIds = payload.promptText ? buildWhisperPromptIds(activePipe, payload.promptText) : null;
    const maxTargetPositions = Number(activePipe.model?.config?.max_target_positions ?? 448);
    const requestedMaxNewTokens = Math.min(220, Math.max(32, Math.ceil(durSec * 12)));
    const promptLen = promptIds ? promptIds.length : 4;
    const maxNewTokens = Math.min(requestedMaxNewTokens, Math.max(16, maxTargetPositions - 4 - promptLen));

    const t0 = performance.now();
    const features = await activePipe.processor(audio);
    let bestText = '';
    let bestRatio = 999;

    for (const temp of [0, 0.2, 0.4]) {
      const lp = new LogitsProcessorList();
      if (promptIds) {
        lp.push(
          new GeneratedOnlyRepetitionGuardProcessor(promptIds.length, {
            noRepeatNgramSize: 4,
            repetitionPenalty: 1.12,
          })
        );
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
      } else if (activePipe.model?.generation_config?.is_multilingual || activePipe.model?.generation_config?.lang_to_id) {
        genArgs.language = 'en';
        genArgs.task = 'transcribe';
      }

      const generated = await activePipe.model.generate(genArgs);
      const seqTensor = Array.isArray(generated) ? generated[0] : generated?.[0] ?? generated;
      const rawIds = seqTensor?.tolist ? seqTensor.tolist().map(Number) : [];
      const speechIds =
        promptIds && rawIds.length > promptIds.length ? rawIds.slice(promptIds.length) : rawIds;
      const decoded = filterWhisperSilenceArtifacts(
        String(activePipe.tokenizer.decode(speechIds, { skip_special_tokens: true }) || '').trim()
      );
      const ratio = computeTextCompressionRatio(decoded);
      if (ratio < bestRatio || bestText === '') {
        bestText = decoded;
        bestRatio = ratio;
      }
      if (ratio <= 2.4 && decoded.length > 0) break;
    }

    const commitMs = Math.round(performance.now() - t0);
    return {
      text: bestText,
      previewMs: null,
      commitMs,
      durationSec: +durSec.toFixed(2),
      rtf: +(commitMs / 1000 / Math.max(0.1, durSec)).toFixed(3),
      compressionRatio: +bestRatio.toFixed(2),
      usedPromptBias: Boolean(promptIds),
    };
  }

  throw new Error('No active model');
}

async function disposeAll() {
  if (activePipe) {
    try { await activePipe.dispose?.(); } catch {}
    activePipe = null;
  }
  if (activeParakeet) {
    try { await activeParakeet.dispose?.(); } catch {}
    activeParakeet = null;
  }
  if (activeKind === 'zipformer') {
    try { await zipformerEngine.disposeZipformerStream(); } catch {}
  }
  activeKind = '';
  activeCfg = null;
  return { ok: true };
}

self.onmessage = async (ev) => {
  const { id, op, payload } = ev.data || {};
  try {
    if (op === 'PROBE') self.postMessage({ id, ok: true, result: await probeHardware() });
    else if (op === 'INIT') self.postMessage({ id, ok: true, result: await initModel(payload) });
    else if (op === 'RUN_CLIP') self.postMessage({ id, ok: true, result: await runClip(payload) });
    else if (op === 'DISPOSE') self.postMessage({ id, ok: true, result: await disposeAll() });
    else throw new Error('Unknown op: ' + op);
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err?.stack || err?.message || err) });
  }
};
`;

async function bundleBenchWorker() {
  const res = await esbuild.build({
    stdin: {
      contents: WORKER_SRC_ENTRY,
      resolveDir: ROOT,
      loader: 'js',
    },
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    target: 'chrome124',
    define: { 'process.env.NODE_ENV': '"production"' },
    logLevel: 'silent',
  });
  return res.outputFiles[0].text;
}

function startBenchServer(workerJs) {
  const server = http.createServer((req, res) => {
    const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    const headers = {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
      'Cross-Origin-Resource-Policy': 'cross-origin',
    };

    if (pathname === '/' || pathname === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...headers });
      res.end(HARNESS_HTML);
      return;
    }
    if (pathname === '/harness.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', ...headers });
      res.end(HARNESS_JS);
      return;
    }
    if (pathname === '/bench-worker.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', ...headers });
      res.end(workerJs);
      return;
    }
    if (pathname.startsWith('/ort-jsep/')) {
      const file = path.basename(pathname);
      const full = path.join(ORT_DIST, file);
      if (!fs.existsSync(full)) {
        res.writeHead(404, headers);
        res.end('not found');
        return;
      }
      const ct = file.endsWith('.wasm') ? 'application/wasm' : 'application/javascript; charset=utf-8';
      res.writeHead(200, { 'Content-Type': ct, ...headers });
      fs.createReadStream(full).pipe(res);
      return;
    }
    if (pathname.startsWith('/audio/')) {
      const rel = pathname.slice('/audio/'.length);
      const full = path.resolve(ROOT, rel);
      if (!full.startsWith(ROOT + path.sep) || !fs.existsSync(full)) {
        res.writeHead(404, headers);
        res.end('audio not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'audio/wav', ...headers });
      fs.createReadStream(full).pipe(res);
      return;
    }
    if (pathname.startsWith('/models/')) {
      const rel = pathname.slice('/models/'.length);
      let full = path.resolve(MODELS_DIR, rel);
      if (!full.startsWith(MODELS_DIR + path.sep) || !fs.existsSync(full)) {
        full = path.resolve(EVAL_MODELS_DIR, rel);
        if (!full.startsWith(path.resolve(EVAL_MODELS_DIR) + path.sep) || !fs.existsSync(full)) {
          res.writeHead(404, headers);
          res.end('model file not found: ' + rel);
          return;
        }
      }
      const ct = full.endsWith('.json')
        ? 'application/json; charset=utf-8'
        : full.endsWith('.txt')
          ? 'text/plain; charset=utf-8'
          : 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': ct, 'Content-Length': fs.statSync(full).size, ...headers });
      fs.createReadStream(full).pipe(res);
      return;
    }
    res.writeHead(404, headers);
    res.end('not found');
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, origin: `http://127.0.0.1:${port}` });
    });
  });
}

// ============================================================================
// Post-ASR Production Pipeline Evaluation
// ============================================================================
function applyPostPipeline(rawText, specialty, termBundle, formularyMatcher, indexCache) {
  const packKeys = specialtyToPackKeys(specialty);
  const idxKey = packKeys.join(',');
  let termIndex = indexCache.get(idxKey);
  if (!termIndex) {
    termIndex = buildTerminologyIndex(termBundle, {
      activePackKeys: packKeys,
      primaryPack: packKeys[0],
      formularyMatcher,
    });
    indexCache.set(idxKey, termIndex);
  }

  // 1. Run dictation commands (ensures anatomical "colon" guard is exercised on real transcripts!)
  const cmdRes = parseDictationCommands(rawText, { termCorrections: [] });
  const afterCmd = applyActionsToPlainText('', cmdRes.actions, []).text || rawText;

  // 2. Run 3-stage terminology engine + 7,799-brand Indian formulary matcher
  const refined = refineTranscriptLocally(afterCmd, {
    index: termIndex,
    formularyMatcher,
    specialty,
  });

  return {
    postText: refined.text,
    appliedCount: (refined.applied || []).length + (refined.formularyApplied || []).length,
    suggestionsCount: (refined.suggestions || []).length + (refined.formularySuggestions || []).length,
  };
}

function scoreSplit(clips, clipResults) {
  let refWords = 0;
  let rawEdits = 0;
  let postEdits = 0;
  let brandTotal = 0;
  let rawBrandHits = 0;
  let postBrandHits = 0;
  let clauseTotal = 0;
  let clauseDrops = 0;
  let lasaTotal = 0;
  let lasaRegressions = 0;
  let proseTotal = 0;
  let proseFalsePositives = 0;
  const commitLatencies = [];
  const previewLatencies = [];
  const rtfs = [];

  for (const res of clipResults) {
    const clip = clips.get(res.id);
    if (!clip) continue;
    commitLatencies.push(res.commitMs);
    if (res.previewMs !== null && res.previewMs !== undefined) previewLatencies.push(res.previewMs);
    rtfs.push(res.rtf);

    const refToks = normalizeClinicalForWer(clip.reference);
    const rawToks = normalizeClinicalForWer(res.rawText);
    const postToks = normalizeClinicalForWer(res.postText);
    const rawEd = wordEditDistance(refToks, rawToks);
    const postEd = wordEditDistance(refToks, postToks);

    res.rawWerPct = +((rawEd / Math.max(1, refToks.length)) * 100).toFixed(1);
    res.postWerPct = +((postEd / Math.max(1, refToks.length)) * 100).toFixed(1);
    res.postDiffs = computeWordDiffPairs(refToks, postToks);

    if (!clip.isSafety) {
      refWords += refToks.length;
      rawEdits += rawEd;
      postEdits += postEd;
    }

    for (const b of clip.expectedBrands || []) {
      brandTotal++;
      if (containsBrandExact(res.rawText, b)) rawBrandHits++;
      if (containsBrandExact(res.postText, b)) postBrandHits++;
    }

    for (const cl of clip.clauses || []) {
      clauseTotal++;
      if (checkClauseDropped(cl, res.postText)) {
        clauseDrops++;
        res.droppedClauses = res.droppedClauses || [];
        res.droppedClauses.push(cl);
      }
    }

    if (clip.isLasa) {
      for (const forbid of clip.lasaForbiddenFlips || []) {
        lasaTotal++;
        const rawHadForbid = res.rawText.toLowerCase().includes(forbid);
        const postHasForbid = res.postText.toLowerCase().includes(forbid);
        // Silent-rewrite regression: post-processor introduced a forbidden LASA partner!
        if (!rawHadForbid && postHasForbid) {
          lasaRegressions++;
          res.lasaRegression = `Introduced forbidden LASA partner: ${forbid}`;
        }
      }
    }

    if (clip.isProse) {
      proseTotal++;
      let fp = false;
      for (const bad of clip.proseMustNotContain || []) {
        const rawHad = res.rawText.includes(bad);
        const postHas = res.postText.includes(bad);
        if (!rawHad && postHas) {
          fp = true;
          res.proseFalsePositive = `Post-processor introduced forbidden "${bad}"`;
        }
      }
      if (fp) proseFalsePositives++;
    }
  }

  const medRetention = computeMedicalTermRetention(clipResults);
  return {
    clipCount: clipResults.length,
    rawWerPct: +((rawEdits / Math.max(1, refWords)) * 100).toFixed(2),
    postWerPct: +((postEdits / Math.max(1, refWords)) * 100).toFixed(2),
    rawBrandAccPct: brandTotal > 0 ? +((rawBrandHits / brandTotal) * 100).toFixed(1) : 100,
    postBrandAccPct: brandTotal > 0 ? +((postBrandHits / brandTotal) * 100).toFixed(1) : 100,
    brandHits: postBrandHits,
    brandTotal,
    clauseTotal,
    clauseDrops,
    clauseDropRatePct: clauseTotal > 0 ? +((clauseDrops / clauseTotal) * 100).toFixed(2) : 0,
    lasaRegressions,
    lasaRegressionRatePct: lasaTotal > 0 ? +((lasaRegressions / lasaTotal) * 100).toFixed(2) : 0,
    proseFalsePositives,
    proseFalsePositiveRatePct: proseTotal > 0 ? +((proseFalsePositives / proseTotal) * 100).toFixed(2) : 0,
    medicalTermRetentionPct: medRetention.retentionPct,
    medianPreviewMs: previewLatencies.length ? median(previewLatencies) : null,
    medianCommitMs: median(commitLatencies),
    p95CommitMs: p95(commitLatencies),
    meanRtf: +(rtfs.reduce((a, b) => a + b, 0) / Math.max(1, rtfs.length)).toFixed(3),
  };
}

// ============================================================================
// Main Runner
// ============================================================================
async function main() {
  const args = process.argv.slice(2);
  let selectedKeys = null;
  let outPath = DEFAULT_OUT_PATH;
  let conditionAudio = true;

  for (const a of args) {
    if (a.startsWith('--models=')) {
      selectedKeys = new Set(a.slice('--models='.length).split(',').map((s) => s.trim()).filter(Boolean));
    } else if (a.startsWith('--out=')) {
      outPath = path.resolve(a.slice('--out='.length));
    } else if (a === '--condition=off') {
      conditionAudio = false;
    } else if (a === '--condition=on') {
      conditionAudio = true;
    }
  }

  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  const formularyPack = JSON.parse(fs.readFileSync(FORMULARY_PATH, 'utf8'));
  const formularyMatcher = createFormularyMatcher(formularyPack.entries);
  const termBundle = buildProductionTerminologyBundle();
  const indexCache = new Map();

  const clipsById = new Map(manifest.clips.map((c) => [c.id, c]));

  // Precompute real production Whisper prompt + Zipformer hotwords per specialty.
  // Keep prompt concise (~110-155 tokens, well inside Whisper's 224-token window) so flagship specialty
  // formulary brands (incl. cross-specialty ENT/Pulmo like Flomist) are NEVER truncated out!
  const CLINICAL_CORE_PROMPT =
    'Indian OP clinical dictation: Cardiovascular system, S1 S2 heard, normal, no murmurs. Respiratory system, bilateral air entry equal, wheeze, rhonchi. Chest X-ray PA view, CBC with AEC, total serum IgE, SpO2, BP, HbA1c, L4-L5 disc desiccation. Tablet, Capsule, Syrup, Injection, Rotacaps, Inhaler, Respules, nasal spray, puffs, SOS, mg, ml, mcg.';
  const promptBySpecialty = new Map();
  const hotwordsBySpecialty = new Map();
  for (const sp of new Set(manifest.clips.map((c) => c.specialty))) {
    const topBrands = formularyMatcher.getTopPromptTerms(sp, 28);
    const fullPrompt = mergeFormularyPromptTerms(CLINICAL_CORE_PROMPT, topBrands, {
      maxTerms: 28,
      maxTotalTokens: 165,
    });
    promptBySpecialty.set(sp, fullPrompt);
    hotwordsBySpecialty.set(sp, [
      ...topBrands,
      'S1 S2 heard', 'Rotacaps', 'Inhaler', 'Respules', 'nasal spray', 'SOS',
      'allergic rhinitis', 'bronchial asthma', 'pleural effusion', 'costophrenic',
      'cardiomegaly', 'pneumothorax', 'bronchiectasis', 'lymphadenopathy', 'HbA1c',
      'SpO2', 'CBC', 'AEC', 'total serum IgE', 'PA view',
    ]);
  }

  const toRun = CANDIDATE_MODELS.filter((m) => {
    if (selectedKeys && !selectedKeys.has(m.key)) return false;
    if (!modelHasRequiredFiles(m)) {
      console.log(`[skip] ${m.key} (${m.modelId}) — files not present yet`);
      return false;
    }
    return true;
  });

  if (toRun.length === 0) {
    throw new Error('No candidate models available to benchmark!');
  }

  console.log(`[bench] Bundling worker and launching Chrome (${toRun.length} models, ${manifest.clips.length} clips, audioConditioner=${conditionAudio})...`);
  const workerJs = await bundleBenchWorker();
  const { server, origin } = await startBenchServer(workerJs);

  const browser = await chromium.launch({
    executablePath: CHROME_PATH,
    headless: false,
    args: [
      '--headless=new',
      '--enable-unsafe-webgpu',
      '--enable-features=WebGPU,Vulkan',
      '--ignore-gpu-blocklist',
      '--no-first-run',
      '--disable-background-timer-throttling',
    ],
  });

  const modelReports = [];
  try {
    const context = await browser.newContext();
    const page = await context.newPage();

    // Enforce 0 external network requests from browser!
    const externalRequests = [];
    page.on('request', (req) => {
      const u = req.url();
      if (!u.startsWith(origin) && !u.startsWith('data:') && !u.startsWith('blob:')) {
        externalRequests.push(u);
      }
    });

    await page.goto(origin, { waitUntil: 'networkidle' });
    const hw = await page.evaluate(() => window.__bench.probe());
    console.log('[bench] Chrome Hardware:', JSON.stringify(hw));

    for (const cand of toRun) {
      const needsWebGpu =
        cand.device === 'webgpu' ||
        (cand.device && typeof cand.device === 'object' && Object.values(cand.device).includes('webgpu'));
      if (needsWebGpu && !hw.webgpuAvailable) {
        console.log(`[skip] ${cand.key} — WebGPU unavailable`);
        continue;
      }
      const cacheSizeMB = measureModelSizeMB(cand);
      const backendLabel = needsWebGpu ? 'WebGPU' : 'WASM';
      console.log(`\n[bench] === Testing ${cand.displayName} (${backendLabel}, ${cacheSizeMB} MB) ===`);
      await page.evaluate(() => window.__bench.resetWorker());

      let initRes;
      try {
        initRes = await page.evaluate(
          (c) => window.__bench.initModel(c),
          {
            engineKind: cand.engineKind,
            modelId: cand.modelId,
            device: cand.device,
            dtype: cand.dtype,
            numThreads: cand.numThreads,
            zipformerFiles: cand.zipformerFiles || null,
            hotwords: hotwordsBySpecialty.get('pulmonology') || [],
          }
        );
      } catch (err) {
        console.error(`[bench] INIT FAILED for ${cand.key}:`, err.message);
        modelReports.push({
          key: cand.key,
          displayName: cand.displayName,
          modelId: cand.modelId,
          role: cand.role,
          backend: backendLabel,
          cacheSizeMB,
          error: err.message,
        });
        continue;
      }

      // Warmup 1 clip (discard timing) so JIT / WebGPU shader pipelines compile before measurement
      await page.evaluate(
        ({ audioUrl, opts }) => window.__bench.runClip(audioUrl, opts),
        {
          audioUrl: `/audio/${manifest.clips[0].wavPath}`,
          opts: {
            promptText:
              cand.engineKind === 'whisper' && cand.supportsPromptBias !== false
                ? promptBySpecialty.get(manifest.clips[0].specialty)
                : '',
            hotwords: cand.engineKind === 'zipformer' ? hotwordsBySpecialty.get(manifest.clips[0].specialty) : [],
            conditionAudio,
          },
        }
      );

      // Measure realistic single-clause (~4.5 s) pause-triggered commit latency across 3 clips
      const clauseLatencies = [];
      for (const cIdx of [0, 2, 3]) {
        const cClip = manifest.clips[cIdx];
        const cRes = await page.evaluate(
          ({ audioUrl, opts }) => window.__bench.runClip(audioUrl, opts),
          {
            audioUrl: `/audio/${cClip.wavPath}`,
            opts: {
              maxSeconds: 4.5,
              promptText:
                cand.engineKind === 'whisper' && cand.supportsPromptBias !== false
                  ? promptBySpecialty.get(cClip.specialty)
                  : '',
              hotwords: cand.engineKind === 'zipformer' ? hotwordsBySpecialty.get(cClip.specialty) : [],
              conditionAudio,
            },
          }
        );
        clauseLatencies.push(cRes.commitMs);
      }
      const clauseCommitMs = median(clauseLatencies);

      const primaryResults = [];
      const heldoutResults = [];

      for (const clip of manifest.clips) {
        const promptText =
          cand.engineKind === 'whisper' && cand.supportsPromptBias !== false
            ? promptBySpecialty.get(clip.specialty)
            : '';
        const hotwords = cand.engineKind === 'zipformer' ? hotwordsBySpecialty.get(clip.specialty) : [];

        const rawRes = await page.evaluate(
          ({ audioUrl, opts }) => window.__bench.runClip(audioUrl, opts),
          {
            audioUrl: `/audio/${clip.wavPath}`,
            opts: { promptText, hotwords, conditionAudio },
          }
        );

        const post = applyPostPipeline(
          rawRes.text,
          clip.specialty,
          termBundle,
          formularyMatcher,
          indexCache
        );

        const entry = {
          id: clip.id,
          split: clip.split,
          specialty: clip.specialty,
          voice: clip.voice,
          reference: clip.reference,
          rawText: rawRes.text,
          postText: post.postText,
          previewMs: rawRes.previewMs ?? null,
          chunkCadenceMs: rawRes.chunkCadenceMs ?? null,
          totalPreviewLatencyMs: rawRes.totalPreviewLatencyMs ?? rawRes.previewMs ?? null,
          commitMs: rawRes.commitMs,
          durationSec: rawRes.durationSec,
          rtf: rawRes.rtf,
          appliedCount: post.appliedCount,
          suggestionsCount: post.suggestionsCount,
        };

        if (clip.split === 'primary') primaryResults.push(entry);
        else heldoutResults.push(entry);
      }

      await page.evaluate(() => window.__bench.dispose());

      const priScore = scoreSplit(clipsById, primaryResults);
      const hoScore = scoreSplit(clipsById, heldoutResults);
      const combBrandHits = priScore.brandHits + hoScore.brandHits;
      const combBrandTotal = priScore.brandTotal + hoScore.brandTotal;
      const combBrandAccPct = combBrandTotal > 0 ? +((combBrandHits / combBrandTotal) * 100).toFixed(1) : 100;

      const report = {
        key: cand.key,
        displayName: cand.displayName,
        modelId: cand.modelId,
        role: cand.role,
        backend: backendLabel,
        cacheSizeMB,
        loadMs: initRes.loadMs,
        chunkCadenceMs: primaryResults[0]?.chunkCadenceMs ?? null,
        previewLatencyMs: priScore.medianPreviewMs,
        totalPreviewLatencyMs: primaryResults[0]?.chunkCadenceMs
          ? primaryResults[0].chunkCadenceMs + (priScore.medianPreviewMs || 0)
          : priScore.medianPreviewMs,
        commitLatencyMs: priScore.medianCommitMs,
        clauseCommitMs,
        commitP95Ms: priScore.p95CommitMs,
        meanRtf: priScore.meanRtf,
        primary: priScore,
        heldout: hoScore,
        combinedBrandAccPct: combBrandAccPct,
        combinedBrandHits: combBrandHits,
        combinedBrandTotal: combBrandTotal,
        clips: [...primaryResults, ...heldoutResults],
      };

      modelReports.push(report);
      console.log(
        `  -> Cache=${cacheSizeMB}MB | Preview=${report.totalPreviewLatencyMs ?? '-'}ms | ClauseCommit(4.5s)=${clauseCommitMs}ms | FullCommit=${report.commitLatencyMs}ms (p95=${report.commitP95Ms}ms, RTF=${report.meanRtf})` +
          ` | RawWER=${priScore.rawWerPct}%/${hoScore.rawWerPct}% | PostWER=${priScore.postWerPct}%/${hoScore.postWerPct}%` +
          ` | BrandAcc=${priScore.postBrandAccPct}%/${hoScore.postBrandAccPct}% (${combBrandAccPct}%)` +
          ` | ClauseDrop=${priScore.clauseDropRatePct}%/${hoScore.clauseDropRatePct}% | LASA=${priScore.lasaRegressions + hoScore.lasaRegressions} | ProseFP=${priScore.proseFalsePositives + hoScore.proseFalsePositives}` +
          ` | MedKeep=${priScore.medicalTermRetentionPct}%/${hoScore.medicalTermRetentionPct}%`
      );
    }

    if (externalRequests.length > 0) {
      throw new Error(`ZERO-EXTERNAL-FETCH VIOLATION: ${externalRequests.join(', ')}`);
    }

    const fullReport = {
      generatedAt: new Date().toISOString(),
      conditionAudio,
      hardware: hw,
      externalRequestsCount: externalRequests.length,
      models: modelReports,
    };

    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(fullReport, null, 2) + '\n', 'utf8');
    console.log(`\n[bench] Wrote full report -> ${path.relative(ROOT, outPath)}`);

    // Print clean summary table
    console.log('\n' + '='.repeat(142));
    console.log(
      'Model'.padEnd(46) + ' | ' +
      'Backend'.padEnd(6) + ' | ' +
      'Size'.padEnd(7) + ' | ' +
      'Prev'.padEnd(7) + ' | ' +
      'Commit'.padEnd(8) + ' | ' +
      'Raw WER (P/H)'.padEnd(15) + ' | ' +
      'Post WER (P/H)'.padEnd(15) + ' | ' +
      'Brand% (P/H)'.padEnd(14) + ' | ' +
      'MedKeep'
    );
    console.log('-'.repeat(142));
    for (const m of modelReports) {
      if (m.error) {
        console.log(`${m.displayName.padEnd(46)} | ERROR: ${m.error}`);
        continue;
      }
      const prev = m.totalPreviewLatencyMs != null ? `${m.totalPreviewLatencyMs}ms` : '-';
      const commit = `${m.commitLatencyMs}ms`;
      const rawW = `${m.primary.rawWerPct}%/${m.heldout.rawWerPct}%`;
      const postW = `${m.primary.postWerPct}%/${m.heldout.postWerPct}%`;
      const brand = `${m.primary.postBrandAccPct}%/${m.heldout.postBrandAccPct}%`;
      const med = `${m.primary.medicalTermRetentionPct}%/${m.heldout.medicalTermRetentionPct}%`;
      console.log(
        m.displayName.slice(0, 46).padEnd(46) + ' | ' +
        m.backend.padEnd(6) + ' | ' +
        `${m.cacheSizeMB}M`.padEnd(7) + ' | ' +
        prev.padEnd(7) + ' | ' +
        commit.padEnd(8) + ' | ' +
        rawW.padEnd(15) + ' | ' +
        postW.padEnd(15) + ' | ' +
        brand.padEnd(14) + ' | ' +
        med
      );
    }
    console.log('='.repeat(142));
  } finally {
    await browser.close();
    server.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
