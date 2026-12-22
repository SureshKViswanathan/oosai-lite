/**
 * Offline In-Browser Clinical Neural NER Engine (Layer 2)
 * - Strictly offline/intranet-only: env.allowRemoteModels = false, env.useCustomCache = true (OPFS / CacheStorage).
 * - Uses AutoTokenizer + AutoModelForTokenClassification directly (never TokenClassificationPipeline)
 *   so WordPiece (##) and SentencePiece (▁) subword offsets align monotonically to exact character spans.
 * - Strictly CPU WASM with q8 quantization (zero q4/q4f16) and single-JSEP ORT WASM paths.
 * - Zero extApi.runtime / extApi.storage / browserApi imports so it runs identically in Dedicated Workers and Node tests.
 */

import { AutoTokenizer, AutoModelForTokenClassification, env } from '@huggingface/transformers';
import { createTransformersCustomCache } from '../common/modelCacheManager.js';
import { getModelSpec, assertCpuSafeDtype } from '../../../shared/modelCatalog.js';

export const DEFAULT_NER_MODEL_ID = 'onnx-community/biomedical-ner-all-ONNX';
export const FALLBACK_NER_MODEL_ID = 'onnx-community/Medical-NER-ONNX';
export const DEFAULT_WINDOW_TOKENS = 400;
export const DEFAULT_OVERLAP_TOKENS = 64;

export const CANONICAL_NER_TYPES = Object.freeze([
  'PROBLEM',
  'TREATMENT',
  'TEST',
  'ANATOMY',
  'MEASUREMENT',
  'DOSAGE',
  'FREQUENCY',
]);

const CANONICAL_SET = new Set(CANONICAL_NER_TYPES);

const SPECIAL_TOKENS = new Set([
  '[CLS]',
  '[SEP]',
  '[PAD]',
  '[MASK]',
  '<s>',
  '</s>',
  '<pad>',
  '<cls>',
  '<sep>',
  '<mask>',
]);

const UNKNOWN_TOKENS = new Set(['[UNK]', '<unk>']);

const ENTITY_TYPE_TO_CANONICAL = Object.freeze({
  DISEASE_DISORDER: 'PROBLEM',
  SIGN_SYMPTOM: 'PROBLEM',
  PROBLEM: 'PROBLEM',
  DISEASE: 'PROBLEM',
  DISORDER: 'PROBLEM',
  SYMPTOM: 'PROBLEM',

  MEDICATION: 'TREATMENT',
  THERAPEUTIC_PROCEDURE: 'TREATMENT',
  TREATMENT: 'TREATMENT',
  DRUG: 'TREATMENT',
  PROCEDURE: 'TREATMENT',

  DIAGNOSTIC_PROCEDURE: 'TEST',
  TEST: 'TEST',
  DIAGNOSTIC_TEST: 'TEST',
  LAB_TEST: 'TEST',

  BIOLOGICAL_STRUCTURE: 'ANATOMY',
  AREA: 'ANATOMY',
  ANATOMY: 'ANATOMY',
  BODY_PART: 'ANATOMY',
  ORGAN: 'ANATOMY',

  LAB_VALUE: 'MEASUREMENT',
  QUANTITATIVE_CONCEPT: 'MEASUREMENT',
  MASS: 'MEASUREMENT',
  VOLUME: 'MEASUREMENT',
  HEIGHT: 'MEASUREMENT',
  WEIGHT: 'MEASUREMENT',
  DISTANCE: 'MEASUREMENT',
  MEASUREMENT: 'MEASUREMENT',

  DOSAGE: 'DOSAGE',
  DOSE: 'DOSAGE',
  STRENGTH: 'DOSAGE',

  FREQUENCY: 'FREQUENCY',
});

let nerStatePromise = null;
let loadedBackendUrl = '';
let loadedModelId = DEFAULT_NER_MODEL_ID;
let nerReady = false;
let activeThreads = 1;
let nerQueue = Promise.resolve();

function resolveOrtDir(explicitOrtDir = null) {
  if (explicitOrtDir) {
    return explicitOrtDir.endsWith('/') ? explicitOrtDir : `${explicitOrtDir}/`;
  }
  if (typeof location !== 'undefined' && location.origin && location.origin !== 'null') {
    return `${location.origin}/vendor/ort/`;
  }
  return './vendor/ort/';
}

export function computeOptimalNerThreads() {
  const isolated = Boolean(globalThis.crossOriginIsolated);
  const hasSab = typeof SharedArrayBuffer !== 'undefined';
  if (!isolated || !hasSab) return 1;
  const hw = Number(globalThis.navigator?.hardwareConcurrency || 1);
  if (!Number.isFinite(hw) || hw < 1) return 1;
  return Math.min(4, Math.max(1, Math.floor(hw)));
}

function resolveNerModelId(modelId) {
  const raw = String(modelId || '').trim();
  if (!raw || raw === 'auto') return DEFAULT_NER_MODEL_ID;
  const spec = getModelSpec(raw);
  if (spec && spec.role === 'ner') return spec.id;
  return raw;
}

/**
 * Sanitizes raw BIO NER labels (fixing malformed labels in `biomedical-ner-all-ONNX`,
 * truncated/underscore prefixes, or noisy parenthesized/bracketed suffixes) and maps
 * Medical-NER (41 entity types) and biomedical-ner-all labels to the 7 canonical types:
 * `PROBLEM | TREATMENT | TEST | ANATOMY | MEASUREMENT | DOSAGE | FREQUENCY`.
 *
 * @param {string} rawLabel
 * @returns {{
 *   rawLabel: string,
 *   cleanLabel: string,
 *   bioPrefix: 'B' | 'I' | 'O',
 *   rawEntityType: string,
 *   type: 'PROBLEM' | 'TREATMENT' | 'TEST' | 'ANATOMY' | 'MEASUREMENT' | 'DOSAGE' | 'FREQUENCY' | null,
 *   canonicalType: 'PROBLEM' | 'TREATMENT' | 'TEST' | 'ANATOMY' | 'MEASUREMENT' | 'DOSAGE' | 'FREQUENCY' | null
 * }}
 */
export function sanitizeNerLabel(rawLabel) {
  const original = String(rawLabel ?? 'O').trim();
  if (!original || original.toUpperCase() === 'O') {
    return {
      rawLabel: original || 'O',
      cleanLabel: 'O',
      bioPrefix: 'O',
      rawEntityType: '',
      type: null,
      canonicalType: null,
    };
  }

  let fixed = original;
  // Known malformed labels in d4data/biomedical-ner-all-ONNX
  if (/Non\[?biological\]?/i.test(fixed)) {
    fixed = fixed.replace(/Non\[?biological\]?(?:\([^)]*\)?)?.*$/i, 'Nonbiological_location');
  }
  if (/Personal_?\[?back\]?/i.test(fixed)) {
    fixed = fixed.replace(/Personal_?\[?back\]?(?:\([^)]*\)?)?.*$/i, 'Personal_background');
  }

  // Normalize separator in truncated/underscore BIO prefixes ("B_Medication" -> "B-Medication")
  fixed = fixed.replace(/^([BI])[-_:\s]+/i, (_, p) => `${p.toUpperCase()}-`);

  // Strip stray bracketed/parenthesized suffixes (e.g. "B-Disease_disorder(noisy" or "[extra]")
  fixed = fixed.replace(/\s*[\[(][^)\]]*[\])]?\s*$/g, '').trim();

  let bioPrefix = 'B';
  let entityPart = fixed;
  const bioMatch = /^([BI])-(.+)$/.exec(fixed);
  if (bioMatch) {
    bioPrefix = bioMatch[1].toUpperCase();
    entityPart = bioMatch[2].trim();
  }

  // Clean remaining non-identifier punctuation inside entity name
  entityPart = entityPart.replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
  if (!entityPart || entityPart.toUpperCase() === 'O') {
    return {
      rawLabel: original,
      cleanLabel: 'O',
      bioPrefix: 'O',
      rawEntityType: '',
      type: null,
      canonicalType: null,
    };
  }

  const normalizedKey = entityPart.toUpperCase();
  const canonical =
    ENTITY_TYPE_TO_CANONICAL[normalizedKey] ||
    (CANONICAL_SET.has(normalizedKey) ? normalizedKey : null);

  return {
    rawLabel: original,
    cleanLabel: `${bioPrefix}-${entityPart}`,
    bioPrefix,
    rawEntityType: entityPart,
    type: canonical,
    canonicalType: canonical,
  };
}

function stripCombiningMarks(str) {
  return String(str).normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

function findTokenMatchInText(windowText, cleanToken, cursor) {
  if (!cleanToken) return -1;

  let searchStart = cursor;
  while (searchStart < windowText.length && /\s/.test(windowText[searchStart])) {
    searchStart++;
  }

  // 1. Immediate or close exact match
  let pos = windowText.indexOf(cleanToken, searchStart);
  if (pos >= 0 && pos - searchStart <= 24) {
    return pos;
  }

  // 2. Case-insensitive match (WordPiece uncased models like biomedical-ner-all)
  const sliceEnd = Math.min(windowText.length, searchStart + cleanToken.length + 28);
  const slice = windowText.slice(searchStart, sliceEnd);
  const lowerClean = cleanToken.toLowerCase();
  const relLower = slice.toLowerCase().indexOf(lowerClean);
  if (relLower >= 0) {
    return searchStart + relLower;
  }

  // 3. Accent-folded match for uncased BERT normalizers (e.g. "café" -> "cafe")
  const foldedClean = stripCombiningMarks(lowerClean);
  if (foldedClean && foldedClean === lowerClean) {
    let idx = searchStart;
    while (idx < sliceEnd) {
      if (/\s/.test(windowText[idx])) {
        idx++;
        continue;
      }
      // Try matching character-by-character from idx
      let wi = idx;
      let ci = 0;
      while (wi < windowText.length && ci < foldedClean.length) {
        const foldedChar = stripCombiningMarks(windowText[wi]).toLowerCase();
        if (!foldedChar) {
          wi++;
          continue;
        }
        if (foldedChar !== foldedClean[ci]) break;
        wi++;
        ci++;
      }
      if (ci === foldedClean.length) {
        return idx;
      }
      idx++;
    }
  }

  return -1;
}

function advanceCursorPastUnknownToken(text, cursor) {
  let pos = cursor;
  while (pos < text.length && /\s/.test(text[pos])) pos++;
  const start = pos;
  if (pos < text.length && /[\p{P}\p{S}]/u.test(text[pos])) {
    const cp = text.codePointAt(pos);
    pos += cp !== undefined && cp > 0xffff ? 2 : 1;
    while (pos < text.length && /[\p{M}\uFE0E\uFE0F]/u.test(text[pos])) {
      pos++;
    }
  } else {
    while (pos < text.length && !/[\s\p{P}\p{S}]/u.test(text[pos])) {
      const cp = text.codePointAt(pos);
      pos += cp !== undefined && cp > 0xffff ? 2 : 1;
    }
  }
  return { start, end: pos };
}

/**
 * Aligns raw WordPiece (`##`) and SentencePiece (`▁`) tokens monotonically forward
 * against `windowText` and decodes BIO tags into exact character-offset spans.
 *
 * Pure helper — requires zero WASM or model weights, making it directly unit-testable.
 *
 * @param {string} windowText
 * @param {string[]} rawTokens
 * @param {string[]} labels
 * @param {number[]} [scores]
 * @returns {Array<{ text: string, start: number, end: number, type: string, rawLabel: string, score: number, source: 'neural-ner' }>}
 */
export function alignWordPieceAndSentencePieceTokens(windowText, rawTokens = [], labels = [], scores = []) {
  const text = String(windowText ?? '');
  if (!text || !Array.isArray(rawTokens) || rawTokens.length === 0) {
    return [];
  }

  let cursor = 0;
  const tokenSpans = new Array(rawTokens.length);
  const subwordFlags = new Array(rawTokens.length);

  for (let t = 0; t < rawTokens.length; t++) {
    const rawTok = String(rawTokens[t] ?? '');
    if (!rawTok || SPECIAL_TOKENS.has(rawTok)) {
      tokenSpans[t] = null;
      subwordFlags[t] = false;
      continue;
    }

    if (UNKNOWN_TOKENS.has(rawTok)) {
      const unkSpan = advanceCursorPastUnknownToken(text, cursor);
      cursor = unkSpan.end;
      tokenSpans[t] = unkSpan.end > unkSpan.start ? unkSpan : null;
      subwordFlags[t] = false;
      continue;
    }

    // SentencePiece byte fallback tokens like <0x0A>
    if (/^<0x[0-9A-Fa-f]{2}>$/.test(rawTok)) {
      if (rawTok === '<0x0A>' || rawTok === '<0x0D>' || rawTok === '<0x20>') {
        while (cursor < text.length && /\s/.test(text[cursor])) cursor++;
      }
      tokenSpans[t] = null;
      subwordFlags[t] = false;
      continue;
    }

    const isWordPieceCont = rawTok.startsWith('##');
    const isSentencePieceStart = rawTok.startsWith('\u2581');
    subwordFlags[t] = isWordPieceCont || (!isSentencePieceStart && /^[A-Za-z0-9]+$/.test(rawTok));

    let clean = rawTok;
    if (isWordPieceCont) {
      clean = clean.slice(2);
    }
    clean = clean.replace(/^\u2581+/, '').replace(/\u2581/g, ' ').trim();

    if (!clean) {
      tokenSpans[t] = null;
      continue;
    }

    const pos = findTokenMatchInText(text, clean, cursor);
    if (pos >= 0) {
      const end = Math.min(text.length, pos + clean.length);
      tokenSpans[t] = { start: pos, end };
      cursor = end;
    } else {
      tokenSpans[t] = null;
    }
  }

  const entities = [];
  let current = null;

  const flushCurrent = () => {
    if (!current) return;
    let { start, end, type, rawLabel, scoreSum, scoreCount } = current;
    while (start < end && /\s/.test(text[start])) start++;
    while (end > start && /\s/.test(text[end - 1])) end--;
    if (end > start) {
      const avgScore = scoreCount > 0 ? scoreSum / scoreCount : 1;
      entities.push({
        text: text.slice(start, end),
        start,
        end,
        type,
        rawLabel,
        score: +Math.max(0, Math.min(1, avgScore)).toFixed(4),
        source: 'neural-ner',
      });
    }
    current = null;
  };

  const count = rawTokens.length;
  for (let t = 0; t < count; t++) {
    const span = tokenSpans[t];
    const parsed = sanitizeNerLabel(labels[t] ?? 'O');
    const rawScore = Number(scores?.[t]);
    const score = Number.isFinite(rawScore) ? rawScore : 1;

    if (!span || parsed.bioPrefix === 'O' || !parsed.type) {
      flushCurrent();
      continue;
    }

    const gap = current ? span.start - current.end : Infinity;
    const gapText = current && gap > 0 && gap <= 4 ? text.slice(current.end, span.start) : '';
    const crossesSentence = /[.;!?]/.test(gapText);

    const canMergeI =
      parsed.bioPrefix === 'I' &&
      current &&
      current.type === parsed.type &&
      gap >= 0 &&
      gap <= 4 &&
      !crossesSentence;

    const canMergeSameWordSubwordB =
      parsed.bioPrefix === 'B' &&
      current &&
      current.type === parsed.type &&
      gap === 0 &&
      Boolean(subwordFlags[t]);

    if (canMergeI || canMergeSameWordSubwordB) {
      current.end = Math.max(current.end, span.end);
      current.scoreSum += score;
      current.scoreCount += 1;
    } else {
      flushCurrent();
      current = {
        start: span.start,
        end: span.end,
        type: parsed.type,
        rawLabel: parsed.cleanLabel,
        scoreSum: score,
        scoreCount: 1,
      };
    }
  }
  flushCurrent();

  return entities;
}

function alignTokensOnly(text, rawTokens) {
  let cursor = 0;
  const tokenSpans = new Array(rawTokens.length);
  for (let t = 0; t < rawTokens.length; t++) {
    const rawTok = String(rawTokens[t] ?? '');
    if (!rawTok || SPECIAL_TOKENS.has(rawTok)) {
      tokenSpans[t] = null;
      continue;
    }
    if (UNKNOWN_TOKENS.has(rawTok)) {
      const unkSpan = advanceCursorPastUnknownToken(text, cursor);
      cursor = unkSpan.end;
      tokenSpans[t] = unkSpan.end > unkSpan.start ? unkSpan : null;
      continue;
    }
    if (/^<0x[0-9A-Fa-f]{2}>$/.test(rawTok)) {
      if (rawTok === '<0x0A>' || rawTok === '<0x0D>' || rawTok === '<0x20>') {
        while (cursor < text.length && /\s/.test(text[cursor])) cursor++;
      }
      tokenSpans[t] = null;
      continue;
    }
    let clean = rawTok.startsWith('##') ? rawTok.slice(2) : rawTok;
    clean = clean.replace(/^\u2581+/, '').replace(/\u2581/g, ' ').trim();
    if (!clean) {
      tokenSpans[t] = null;
      continue;
    }
    const pos = findTokenMatchInText(text, clean, cursor);
    if (pos >= 0) {
      const end = Math.min(text.length, pos + clean.length);
      tokenSpans[t] = { start: pos, end };
      cursor = end;
    } else {
      tokenSpans[t] = null;
    }
  }
  return tokenSpans;
}

function decodeLogitsToLabelsAndScores(logits, id2label) {
  const seqLen = logits.dims[1];
  const numLabels = logits.dims[2];
  const data = logits.data;
  const labels = new Array(seqLen);
  const scores = new Array(seqLen);

  for (let t = 0; t < seqLen; t++) {
    const base = t * numLabels;
    let bestIdx = 0;
    let maxLogit = -Infinity;
    for (let c = 0; c < numLabels; c++) {
      const val = data[base + c];
      if (val > maxLogit) {
        maxLogit = val;
        bestIdx = c;
      }
    }
    let sumExp = 0;
    for (let c = 0; c < numLabels; c++) {
      sumExp += Math.exp(data[base + c] - maxLogit);
    }
    labels[t] = id2label[bestIdx] || 'O';
    scores[t] = sumExp > 0 ? 1 / sumExp : 0;
  }

  return { labels, scores };
}

function deduplicateWindowSpans(spans) {
  if (spans.length <= 1) return spans;
  const sorted = [...spans].sort(
    (a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start) || b.score - a.score
  );
  const kept = [];

  for (const cand of sorted) {
    let merged = false;
    for (let i = 0; i < kept.length; i++) {
      const prev = kept[i];
      if (prev.type !== cand.type) continue;
      const overlapStart = Math.max(prev.start, cand.start);
      const overlapEnd = Math.min(prev.end, cand.end);
      if (overlapStart >= overlapEnd) continue;

      const overlapLen = overlapEnd - overlapStart;
      const minLen = Math.min(prev.end - prev.start, cand.end - cand.start);
      const exactMatch = prev.start === cand.start && prev.end === cand.end;
      const prevContainsCand = prev.start <= cand.start && prev.end >= cand.end;
      const candContainsPrev = cand.start <= prev.start && cand.end >= prev.end;

      if (exactMatch || prevContainsCand || candContainsPrev || overlapLen / minLen >= 0.5) {
        if (candContainsPrev && !prevContainsCand) {
          kept[i] = cand;
        } else if (exactMatch && cand.score > prev.score) {
          kept[i] = cand;
        } else if (!prevContainsCand && !candContainsPrev && cand.score > prev.score) {
          kept[i] = cand;
        }
        merged = true;
        break;
      }
    }
    if (!merged) kept.push(cand);
  }

  kept.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start));
  return kept;
}

function configureNerEnv(cleanBackend, threads, options = {}) {
  env.allowRemoteModels = false;
  env.allowLocalModels = true;
  if (typeof process !== 'undefined' && Boolean(process.versions?.node) && options.localModelPath) {
    env.localModelPath = options.localModelPath;
    env.useBrowserCache = false;
    env.useCustomCache = Boolean(options.useCustomCache);
    if (options.customCache) env.customCache = options.customCache;
    return;
  }
  env.localModelPath = `${cleanBackend}/api/v1/models/`;
  env.useBrowserCache = false;
  env.useCustomCache = true;
  env.customCache = options.customCache ?? createTransformersCustomCache(cleanBackend, options.cacheOptions);

  const ortDir = resolveOrtDir(options.ortDir);
  if (env.backends?.onnx?.wasm) {
    env.backends.onnx.wasm.wasmPaths = {
      mjs: `${ortDir}ort-wasm-simd-threaded.jsep.mjs`,
      wasm: `${ortDir}ort-wasm-simd-threaded.jsep.wasm`,
    };
    env.backends.onnx.wasm.numThreads = threads;
    env.backends.onnx.wasm.proxy = false;
  }
}

export function isNerReady() {
  return nerReady;
}

export function getNerRuntimeInfo() {
  return {
    nerReady,
    modelId: loadedModelId,
    device: 'wasm',
    dtype: 'q8',
    threads: nerReady ? activeThreads : computeOptimalNerThreads(),
  };
}

export async function disposeNerEngine() {
  const prev = nerStatePromise;
  nerStatePromise = null;
  nerReady = false;
  if (prev) {
    try {
      const state = await prev;
      await state?.model?.dispose?.();
    } catch {
      // Ignore cleanup errors
    }
  }
}

function createNormalizedProgressCallback(defaultModelId, onProgress) {
  if (typeof onProgress !== 'function') return undefined;
  const fileTotals = new Map();
  let lastAggregateTotal = 0;

  return (info) => {
    if (!info || typeof info !== 'object') return;
    if ('loadedBytes' in info || 'totalBytes' in info || 'pct' in info) {
      const totalBytes = Math.max(0, Number(info.totalBytes) || 0);
      const loadedBytes = Math.max(0, Number(info.loadedBytes) || 0);
      const pct = Math.max(0, Math.min(100, Math.round(Number(info.pct ?? 0))));
      if (totalBytes <= 0 && pct === 0) return;
      onProgress({
        modelId: info.modelId || defaultModelId,
        file: info.file || null,
        loadedBytes,
        totalBytes,
        pct,
        phase: info.phase || 'downloading',
      });
      return;
    }

    const status = String(info.status || '').toLowerCase();
    const modelId = info.name || info.model || defaultModelId;
    const file = info.file || null;
    const rawTotal = Number(info.total);
    const rawLoaded = Number(info.loaded);
    const fileKey = file ? `${modelId}:${file}` : '';

    let totalBytes = Number.isFinite(rawTotal) && rawTotal > 0 ? rawTotal : (fileKey ? fileTotals.get(fileKey) || 0 : 0);
    if (fileKey && Number.isFinite(rawTotal) && rawTotal > 0) {
      fileTotals.set(fileKey, rawTotal);
      lastAggregateTotal = Math.max(lastAggregateTotal, rawTotal);
    }

    let loadedBytes = Number.isFinite(rawLoaded) && rawLoaded >= 0 ? rawLoaded : 0;
    if (status === 'done' && totalBytes > 0 && loadedBytes === 0) {
      loadedBytes = totalBytes;
    }

    let pct = 0;
    if (Number.isFinite(Number(info.progress))) {
      pct = Math.max(0, Math.min(100, Math.round(Number(info.progress))));
    } else if (totalBytes > 0) {
      pct = Math.max(0, Math.min(100, Math.round((loadedBytes / totalBytes) * 100)));
    } else if (status === 'ready') {
      pct = 100;
    }

    // Avoid emitting placeholder initiate/download events with unknown (0) totalBytes -> "0% (0.0 / ? MB)"
    if (totalBytes <= 0 && status !== 'ready') {
      return;
    }

    const phase = status === 'ready' ? 'ready' : 'downloading';
    if (phase === 'ready') {
      const readyTotal = totalBytes > 0 ? totalBytes : lastAggregateTotal;
      onProgress({
        modelId,
        file,
        loadedBytes: readyTotal,
        totalBytes: readyTotal,
        pct: 100,
        phase: 'ready',
      });
      return;
    }

    onProgress({
      modelId,
      file,
      loadedBytes,
      totalBytes,
      pct,
      phase,
    });
  };
}

/**
 * Initializes the direct-tokenizer Clinical NER engine (`AutoTokenizer` + `AutoModelForTokenClassification`).
 * Strictly enforces `device: 'wasm'`, `dtype: 'q8'`, `allowRemoteModels = false`, and `useCustomCache = true`.
 *
 * @param {string} backendUrl
 * @param {string} [modelId]
 * @param {object} [options]
 */
export async function initNerEngine(backendUrl, modelId = DEFAULT_NER_MODEL_ID, options = {}) {
  const cleanBackend = String(backendUrl || 'http://127.0.0.1:8787').replace(/\/+$/, '');
  const desiredModelId = resolveNerModelId(modelId);
  const dtype = options.dtype || 'q8';
  const isNodeEnv = typeof process !== 'undefined' && Boolean(process.versions?.node);
  const requestedDevice = options.device || 'wasm';
  const device = isNodeEnv && requestedDevice === 'cpu' ? 'cpu' : requestedDevice;

  assertCpuSafeDtype('wasm', dtype);
  if (device !== 'wasm' && !(isNodeEnv && device === 'cpu')) {
    throw new Error(`nerEngine strictly executes on CPU WASM (received device="${device}")`);
  }

  if (nerStatePromise && loadedBackendUrl === cleanBackend && loadedModelId === desiredModelId) {
    return nerStatePromise;
  }

  if (nerStatePromise) {
    await disposeNerEngine();
  }

  loadedBackendUrl = cleanBackend;
  loadedModelId = desiredModelId;
  nerReady = false;

  const desiredThreads = Number.isInteger(options.numThreads)
    ? Math.max(1, options.numThreads)
    : computeOptimalNerThreads();
  const progressCallback = createNormalizedProgressCallback(desiredModelId, options.onProgress);

  nerStatePromise = (async () => {
    const loadWithThreads = async (threads) => {
      activeThreads = threads;
      configureNerEnv(cleanBackend, threads, options);
      const tokenizer = await AutoTokenizer.from_pretrained(desiredModelId, {
        local_files_only: true,
        progress_callback: progressCallback,
      });
      const model = await AutoModelForTokenClassification.from_pretrained(desiredModelId, {
        dtype,
        device,
        local_files_only: true,
        progress_callback: progressCallback,
      });

      const id2label = {};
      for (const [idx, raw] of Object.entries(model.config?.id2label || {})) {
        id2label[Number(idx)] = sanitizeNerLabel(raw).cleanLabel;
      }
      if (progressCallback) {
        progressCallback({ status: 'ready', name: desiredModelId });
      }
      return { tokenizer, model, id2label, modelId: desiredModelId };
    };

    try {
      const state = await loadWithThreads(desiredThreads);
      nerReady = true;
      return state;
    } catch (err) {
      if (desiredThreads > 1) {
        const state = await loadWithThreads(1);
        nerReady = true;
        return state;
      }
      throw err;
    }
  })().catch((err) => {
    nerStatePromise = null;
    nerReady = false;
    throw err;
  });

  return nerStatePromise;
}

async function runNerWindow(state, windowText, charOffset = 0, maxLength = 512) {
  const { tokenizer, model, id2label } = state;
  const inputs = tokenizer(windowText, {
    padding: false,
    truncation: true,
    max_length: maxLength,
  });
  const outputs = await model(inputs);
  const logits = outputs.logits;
  const ids = Array.from(inputs.input_ids.data, Number);
  const rawTokens = tokenizer.model.convert_ids_to_tokens(ids);
  const { labels, scores } = decodeLogitsToLabelsAndScores(logits, id2label);

  try {
    logits?.dispose?.();
  } catch {
    // Ignore tensor dispose errors
  }

  const spans = alignWordPieceAndSentencePieceTokens(windowText, rawTokens, labels, scores);
  if (charOffset === 0) return spans;
  return spans.map((sp) => ({
    ...sp,
    start: sp.start + charOffset,
    end: sp.end + charOffset,
  }));
}

/**
 * Extracts clinical entity spans using direct-tokenizer neural NER with
 * 400-token sliding windows (64-token overlap) and boundary deduplication.
 *
 * @param {string} text
 * @param {object} [options]
 * @returns {Promise<Array<{ text: string, start: number, end: number, type: string, rawLabel: string, score: number, source: 'neural-ner' }>>}
 */
export function extractNeuralNerSpans(text, options = {}) {
  const rawText = String(text ?? '');
  if (!rawText.trim()) {
    return Promise.resolve([]);
  }

  const run = async () => {
    let state;
    if (options.backendUrl || options.modelId || !nerStatePromise) {
      if (!options.backendUrl && !nerStatePromise) {
        throw new Error('nerEngine is not initialized; call initNerEngine(backendUrl, modelId) first');
      }
      state = await initNerEngine(
        options.backendUrl || loadedBackendUrl,
        options.modelId || loadedModelId,
        options
      );
    } else {
      state = await nerStatePromise;
    }

    const windowTokens = Math.max(64, Math.min(510, Number(options.windowTokens || DEFAULT_WINDOW_TOKENS)));
    const overlapTokens = Math.max(0, Math.min(windowTokens - 16, Number(options.overlapTokens || DEFAULT_OVERLAP_TOKENS)));
    const maxContentPerWindow = Math.max(32, windowTokens - 2);
    const stride = Math.max(16, maxContentPerWindow - overlapTokens);

    const fullEnc = state.tokenizer(rawText, { padding: false, truncation: false });
    const fullIds = Array.from(fullEnc.input_ids.data, Number);

    if (fullIds.length <= windowTokens) {
      const outputs = await state.model(fullEnc);
      const logits = outputs.logits;
      const rawTokens = state.tokenizer.model.convert_ids_to_tokens(fullIds);
      const { labels, scores } = decodeLogitsToLabelsAndScores(logits, state.id2label);
      try {
        logits?.dispose?.();
      } catch {}
      return alignWordPieceAndSentencePieceTokens(rawText, rawTokens, labels, scores);
    }

    // Long note (> 400 tokens): align tokens once to compute exact character window boundaries
    const fullRawTokens = state.tokenizer.model.convert_ids_to_tokens(fullIds);
    const fullTokenSpans = alignTokensOnly(rawText, fullRawTokens);
    const contentTokenIndices = [];
    for (let i = 0; i < fullTokenSpans.length; i++) {
      if (fullTokenSpans[i] !== null) {
        contentTokenIndices.push(i);
      }
    }

    if (contentTokenIndices.length === 0) {
      return runNerWindow(state, rawText, 0, 512);
    }

    const allSpans = [];
    for (let startIdx = 0; startIdx < contentTokenIndices.length; startIdx += stride) {
      const endIdx = Math.min(contentTokenIndices.length, startIdx + maxContentPerWindow);
      const charStart = fullTokenSpans[contentTokenIndices[startIdx]].start;
      const charEnd = fullTokenSpans[contentTokenIndices[endIdx - 1]].end;
      if (charEnd > charStart) {
        const winText = rawText.slice(charStart, charEnd);
        const winSpans = await runNerWindow(state, winText, charStart, 512);
        allSpans.push(...winSpans);
      }
      if (endIdx >= contentTokenIndices.length) break;
    }

    return deduplicateWindowSpans(allSpans);
  };

  const task = nerQueue.then(run, run);
  nerQueue = task.catch(() => {});
  return task;
}
