/**
 * Deterministic Clinical Mini-LLM Rewrite Safety Guard (Pure ESM, Zero Dependencies)
 *
 * Enforces 5 strict clinical safety invariants on EVERY candidate rewrite produced by
 * an in-browser Clinical Mini-LLM (Qwen2.5-0.5B-Instruct / Gemma-3-1B-IT) before text
 * can ever reach a doctor's EMR field:
 *   1. Numeric, Dosage & Frequency Invariant
 *   2. Negation & Polarity Invariant
 *   3. Laterality & Anatomical Contrast Invariant
 *   4. ISMP LASA Drug Invariant
 *   5. Anti-Hallucination & Edit-Cap Invariant (<= 20% word delta, <= 0.35 normalized Levenshtein)
 */

const F = Object.freeze;

export const CLINICAL_LLM_LASA_PAIRS = F([
  // High-alert ISMP Look-Alike / Sound-Alike (LASA) drug pairs
  F(['prednisone', 'prednisolone']),
  F(['metformin', 'metronidazole']),
  F(['glipizide', 'glyburide']),
  F(['celexa', 'celebrex']),
  F(['hydralazine', 'hydroxyzine']),
  F(['clonidine', 'klonopin']),
  F(['tramadol', 'trazodone']),
  F(['vinblastine', 'vincristine']),
  F(['chlorpromazine', 'chlorpropamide']),
  F(['ephedrine', 'epinephrine']),
  F(['dopamine', 'dobutamine']),
  F(['humalog', 'humulin']),
  F(['novolog', 'novolin']),
  F(['lamictal', 'lamisil']),
  F(['zyrtec', 'zyprexa']),
  F(['morphine', 'hydromorphone']),
  F(['fentanyl', 'sufentanil']),
  F(['heparin', 'hespan']),
  F(['taxol', 'taxotere']),
  F(['oxcarbazepine', 'carbamazepine']),
  F(['clonazepam', 'lorazepam']),
  F(['albuterol', 'atenolol']),
  F(['folic', 'folinic']),
  F(['risperdal', 'ropinirole']),
  F(['sertraline', 'cetirizine']),
  F(['amlodipine', 'amiloride']),
  F(['carvedilol', 'captopril']),
  F(['losartan', 'valsartan']),
  F(['azithromycin', 'erythromycin']),
  F(['foracort', 'foradil']),
  // Clinical opposites & high-risk confusables mirrored from DEFAULT_LASA_PAIRS
  F(['hypertension', 'hypotension']),
  F(['hyperkalemia', 'hypokalemia']),
  F(['hyperglycemia', 'hypoglycemia']),
  F(['hyperthyroidism', 'hypothyroidism']),
  F(['hypernatremia', 'hyponatremia']),
  F(['hypercalcemia', 'hypocalcemia']),
  F(['ileum', 'ilium']),
  F(['dysphagia', 'dysphasia']),
  F(['euthyroid', 'hypothyroid']),
  F(['euthyroid', 'hyperthyroid']),
]);

export const LATERALITY_ANATOMICAL_PAIRS = F([
  F(['left', 'right']),
  F(['bilateral', 'unilateral']),
  F(['anterior', 'posterior']),
  F(['superior', 'inferior']),
  F(['medial', 'lateral']),
  F(['proximal', 'distal']),
  F(['systolic', 'diastolic']),
  F(['acute', 'chronic']),
  F(['dorsal', 'ventral']),
  F(['ipsilateral', 'contralateral']),
  F(['hypertension', 'hypotension']),
  F(['hyperkalemia', 'hypokalemia']),
  F(['hyperglycemia', 'hypoglycemia']),
  F(['hyperthyroidism', 'hypothyroidism']),
  F(['hypernatremia', 'hyponatremia']),
  F(['hypercalcemia', 'hypocalcemia']),
  F(['ileum', 'ilium']),
  F(['dysphagia', 'dysphasia']),
]);

export const NEGATION_AND_POLARITY_TOKENS = F([
  'no',
  'not',
  'nil',
  'none',
  'without',
  'denies',
  'denied',
  'absent',
  'negative',
  'never',
  'neither',
  'nor',
  'non',
  'cannot',
  "can't",
  "don't",
  "doesn't",
  "didn't",
  "isn't",
  "aren't",
  "wasn't",
  "weren't",
  "hasn't",
  "haven't",
  "hadn't",
  "won't",
  "wouldn't",
  "couldn't",
  "shouldn't",
  "mustn't",
  'normal',
  'abnormal',
  'benign',
  'malignant',
  'present',
  'positive',
  'febrile',
  'afebrile',
  'symptomatic',
  'asymptomatic',
  'remarkable',
  'unremarkable',
  'tender',
  'nontender',
  'icteric',
  'anicteric',
  'cyanotic',
  'acyanotic',
  'reactive',
  'nonreactive',
  'unreactive',
  'palpable',
  'nonpalpable',
  'impalpable',
  'displaced',
  'nondisplaced',
  'undisplaced',
  'stable',
  'unstable',
]);

const NEGATION_POLARITY_SET = new Set(NEGATION_AND_POLARITY_TOKENS);

const LATERALITY_TERM_SET = new Set(
  LATERALITY_ANATOMICAL_PAIRS.flatMap((pair) => pair)
);

const SPOKEN_NUMBER_WORDS = F({
  zero: '0',
  one: '1',
  two: '2',
  three: '3',
  four: '4',
  five: '5',
  six: '6',
  seven: '7',
  eight: '8',
  nine: '9',
  ten: '10',
  eleven: '11',
  twelve: '12',
  thirteen: '13',
  fourteen: '14',
  fifteen: '15',
  sixteen: '16',
  seventeen: '17',
  eighteen: '18',
  nineteen: '19',
  twenty: '20',
  thirty: '30',
  forty: '40',
  fifty: '50',
  sixty: '60',
  seventy: '70',
  eighty: '80',
  ninety: '90',
  hundred: '100',
  thousand: '1000',
  half: '0.5',
  quarter: '0.25',
});

// Strict canonical mapping for dosage, measurement & frequency units (never collapses distinct units or schedules!)
const UNIT_CANONICAL_MAP = F({
  mg: 'mg',
  milligram: 'mg',
  milligrams: 'mg',
  mcg: 'mcg',
  ug: 'mcg',
  'µg': 'mcg',
  microgram: 'mcg',
  micrograms: 'mcg',
  ml: 'ml',
  milliliter: 'ml',
  milliliters: 'ml',
  millilitre: 'ml',
  millilitres: 'ml',
  g: 'g',
  gm: 'g',
  gms: 'g',
  gram: 'g',
  grams: 'g',
  kg: 'kg',
  iu: 'iu',
  unit: 'units',
  units: 'units',
  '%': '%',
  percent: '%',
  mmhg: 'mmhg',
  bpm: 'bpm',
  puff: 'puffs',
  puffs: 'puffs',
  spray: 'sprays',
  sprays: 'sprays',
  drop: 'drops',
  drops: 'drops',
  day: 'days',
  days: 'days',
  week: 'weeks',
  weeks: 'weeks',
  month: 'months',
  months: 'months',
  hour: 'hours',
  hours: 'hours',
  od: 'od',
  bd: 'bd',
  bid: 'bid',
  tds: 'tds',
  tid: 'tid',
  qid: 'qid',
  sos: 'sos',
  hs: 'hs',
  prn: 'prn',
  stat: 'stat',
  // Dosing frequency adverbs & interval schedules (e.g. Methotrexate weekly vs daily!)
  once: 'once',
  twice: 'twice',
  thrice: 'thrice',
  daily: 'daily',
  nightly: 'nightly',
  hourly: 'hourly',
  weekly: 'weekly',
  biweekly: 'biweekly',
  fortnightly: 'fortnightly',
  monthly: 'monthly',
  alternate: 'alternate',
  qod: 'qod',
  qhs: 'qhs',
  qam: 'qam',
  qpm: 'qpm',
  q2h: 'q2h',
  q4h: 'q4h',
  q6h: 'q6h',
  q8h: 'q8h',
  q12h: 'q12h',
  q24h: 'q24h',
});

// Units that may attach directly to numbers (e.g. "500mg", "98%", "120/80mmHg", "20IU", "5ml")
const ATTACHED_UNIT_RE =
  /(\d+(?:\.\d+)?)\s*(%|mmhg|mcg|µg|ug|mg|ml|kg|gm|gms|g|iu|bpm|units?|puffs?|sprays?|drops?)(?![a-z0-9])/gi;

const HALLUCINATION_PATTERNS = F([
  /\[(?:end\s+of\s+(?:transcript|transcription|audio|recording|dictation|text|speech)|blank_audio|blank\s+audio|music|silence|applause|laughter|inaudible|noise)\]/i,
  /\((?:end\s+of\s+(?:transcript|transcription|audio|recording)|music|blank_audio|silence)\)/i,
  /<\|[^|\n]{1,40}\|>/,
  /\b(?:thank you(?:\s+so\s+much)?|thanks)\s+for\s+(?:watching|listening)\b/i,
  /\bplease\s+subscribe\b/i,
  /\bsubtitles\s+by\b/i,
  /\bamara\.org\b/i,
  /\bend\s+of\s+(?:transcript|transcription|recording)\b/i,
  /```/,
  /^(?:sure[,!.\s]|here\s+is\s+the\s+(?:corrected|edited|revised)|corrected\s+(?:text|transcript)\s*:|revised\s+(?:text|transcript)\s*:|output\s*:)/i,
]);

function buildLasaLookup(extraPairs = []) {
  const map = new Map();
  const add = (aRaw, bRaw) => {
    const a = String(aRaw || '').trim().toLowerCase();
    const b = String(bRaw || '').trim().toLowerCase();
    if (!a || !b || a === b) return;
    if (!map.has(a)) map.set(a, new Set());
    if (!map.has(b)) map.set(b, new Set());
    map.get(a).add(b);
    map.get(b).add(a);
  };
  for (const [a, b] of CLINICAL_LLM_LASA_PAIRS) add(a, b);
  for (const pair of extraPairs || []) {
    if (Array.isArray(pair) && pair.length >= 2) add(pair[0], pair[1]);
    else if (pair && typeof pair === 'object') add(pair.a ?? pair.from, pair.b ?? pair.to);
  }
  return map;
}

const DEFAULT_LASA_LOOKUP = buildLasaLookup();

function tokenizeWords(text) {
  return String(text || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

function tokenizeSafetyWords(text) {
  const norm = String(text || '')
    .toLowerCase()
    .replace(/[’`]/g, "'")
    .replace(/[^a-z0-9'%/-]+/g, ' ')
    .trim();
  if (!norm) return [];
  return norm
    .split(/[\s/-]+/)
    .map((w) => w.replace(/^'+|'+$/g, ''))
    .filter(Boolean);
}

function normalizeForEditDistance(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function levenshteinDistance(a, b) {
  if (a === b) return 0;
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;

  let prev = new Int32Array(n + 1);
  let curr = new Int32Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;

  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      const del = prev[j] + 1;
      const ins = curr[j - 1] + 1;
      const sub = prev[j - 1] + cost;
      curr[j] = del < ins ? (del < sub ? del : sub) : (ins < sub ? ins : sub);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n];
}

function hasRepetitiveLoop(text) {
  const clean = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return false;
  const words = clean.split(' ');
  if (words.length < 3) return false;

  for (let n = 1; n <= Math.min(6, Math.floor(words.length / 3)); n++) {
    for (let i = 0; i <= words.length - n * 3; i++) {
      let repeats = 1;
      while (i + (repeats + 1) * n <= words.length) {
        let same = true;
        for (let k = 0; k < n; k++) {
          if (words[i + k] !== words[i + repeats * n + k]) {
            same = false;
            break;
          }
        }
        if (!same) break;
        repeats++;
      }
      if ((n >= 2 && repeats >= 3) || (n === 1 && repeats >= 4)) {
        return true;
      }
    }
  }
  return false;
}

function normalizeSpokenNumbersInText(text) {
  return String(text || '').replace(/\b([a-z]+)\b/gi, (match, word) => {
    const key = word.toLowerCase();
    return Object.prototype.hasOwnProperty.call(SPOKEN_NUMBER_WORDS, key)
      ? SPOKEN_NUMBER_WORDS[key]
      : match;
  });
}

function canonicalizeNumericValue(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.includes('.')) {
    const n = Number(s);
    return Number.isFinite(n) ? String(n) : s;
  }
  return s.replace(/^0+(?=\d)/, '') || '0';
}

function extractNumbersAndRatios(text, { allowSpokenNumberNormalization = false } = {}) {
  const prepared = allowSpokenNumberNormalization ? normalizeSpokenNumbersInText(text) : String(text || '');
  const ratios = [];
  const ratioRe = /(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)/g;
  let m;
  while ((m = ratioRe.exec(prepared)) !== null) {
    ratios.push(`${canonicalizeNumericValue(m[1])}/${canonicalizeNumericValue(m[2])}`);
  }

  const numbers = [];
  const numRe = /\d+(?:\.\d+)?/g;
  while ((m = numRe.exec(prepared)) !== null) {
    numbers.push(canonicalizeNumericValue(m[0]));
  }

  return { numbers, ratios };
}

function extractDosageUnits(text) {
  const s = String(text || '');
  const units = [];

  // Normalize attached number+unit expressions (e.g. "500mg" -> "500 mg", "98%" -> "98 %")
  const separated = s
    .replace(ATTACHED_UNIT_RE, '$1 $2')
    .replace(/%/g, ' % ')
    .replace(/\/min\b/gi, ' bpm ')
    .toLowerCase();

  const rawTokens = separated.match(/%|q\d+h|[a-zµ]+/g) || [];
  for (const tok of rawTokens) {
    if (Object.prototype.hasOwnProperty.call(UNIT_CANONICAL_MAP, tok)) {
      units.push(UNIT_CANONICAL_MAP[tok]);
    }
  }
  return units;
}

function extractSpokenNumberTokens(tokens) {
  const out = [];
  for (const t of tokens) {
    if (Object.prototype.hasOwnProperty.call(SPOKEN_NUMBER_WORDS, t)) {
      out.push(t);
    }
  }
  return out;
}

function arraysEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function countTokenMultiset(tokens, filterSet) {
  const counts = new Map();
  for (const t of tokens) {
    if (filterSet && !filterSet.has(t)) continue;
    counts.set(t, (counts.get(t) || 0) + 1);
  }
  return counts;
}

function hasLasaSwap(origTokens, candTokens, lasaLookup) {
  // 1. Ordered LASA sequence check: catches same-sentence LASA swaps
  //    (e.g. "Prednisone 10 mg, Prednisolone 5 mg" -> "Prednisolone 10 mg, Prednisone 5 mg")
  const origLasaSeq = origTokens.filter((t) => lasaLookup.has(t));
  const candLasaSeq = candTokens.filter((t) => lasaLookup.has(t));
  if (origLasaSeq.length === candLasaSeq.length) {
    for (let i = 0; i < origLasaSeq.length; i++) {
      if (origLasaSeq[i] !== candLasaSeq[i] && lasaLookup.get(origLasaSeq[i])?.has(candLasaSeq[i])) {
        return true;
      }
    }
  }

  // 2. Multiset count diff check
  const origCounts = countTokenMultiset(origTokens, null);
  const candCounts = countTokenMultiset(candTokens, null);

  for (const [term, origCount] of origCounts.entries()) {
    const mates = lasaLookup.get(term);
    if (!mates) continue;
    const candCount = candCounts.get(term) || 0;
    if (candCount < origCount) {
      // A LASA-protected term decreased or disappeared; check if any LASA mate increased or appeared
      for (const mate of mates) {
        if ((candCounts.get(mate) || 0) > (origCounts.get(mate) || 0)) {
          return true;
        }
      }
    }
  }

  // 3. Also guard against de-hyphenated compound LASA forms (e.g. "hyper-tension" -> "hypo-tension")
  const origSet = new Set(origTokens);
  const candSet = new Set(candTokens);
  for (const ot of origSet) {
    if (candSet.has(ot)) continue;
    const mates = lasaLookup.get(ot);
    if (!mates) continue;
    for (const ct of candSet) {
      if (origSet.has(ct)) continue;
      if (mates.has(ct)) return true;
    }
  }
  return false;
}

/**
 * Validates a candidate Clinical Mini-LLM rewrite against all 5 deterministic safety invariants.
 *
 * @param {string} originalText
 * @param {string} candidateText
 * @param {{
 *   allowSpokenNumberNormalization?: boolean,
 *   maxWordDeltaRatio?: number,
 *   maxEditRatio?: number,
 *   extraLasaPairs?: Array<[string, string] | { a?: string, b?: string, from?: string, to?: string }>
 * }} [opts]
 * @returns {{
 *   accepted: boolean,
 *   text: string,
 *   reason: string | null,
 *   metrics: { wordDeltaRatio: number, editRatio: number }
 * }}
 */
export function validateClinicalLlmRewrite(originalText, candidateText, opts = {}) {
  const orig = typeof originalText === 'string' ? originalText.trim() : String(originalText ?? '').trim();
  const cand = typeof candidateText === 'string' ? candidateText.trim() : String(candidateText ?? '').trim();

  const maxWordDeltaRatio =
    Number.isFinite(Number(opts.maxWordDeltaRatio)) && Number(opts.maxWordDeltaRatio) >= 0
      ? Number(opts.maxWordDeltaRatio)
      : 0.20;
  const maxEditRatio =
    Number.isFinite(Number(opts.maxEditRatio)) && Number(opts.maxEditRatio) >= 0
      ? Number(opts.maxEditRatio)
      : 0.35;

  const origWords = tokenizeWords(orig);
  const candWords = tokenizeWords(cand);
  const wordDeltaRatio =
    origWords.length === 0
      ? candWords.length === 0
        ? 0
        : 1
      : +(Math.abs(candWords.length - origWords.length) / origWords.length).toFixed(4);

  const normOrig = normalizeForEditDistance(orig);
  const normCand = normalizeForEditDistance(cand);
  const maxCharLen = Math.max(1, normOrig.length, normCand.length);
  const editRatio = +(levenshteinDistance(normOrig, normCand) / maxCharLen).toFixed(4);
  const metrics = { wordDeltaRatio, editRatio };

  const reject = (reason) => ({
    accepted: false,
    text: orig,
    reason,
    metrics,
  });

  // 5a. Empty / garbled / hallucination / repetition checks
  if (!orig) {
    return cand ? reject('EMPTY_ORIGINAL') : { accepted: true, text: '', reason: null, metrics };
  }
  if (!cand || /^[\s.,!?;:\-–—~…'"()[\]]+$/.test(cand)) {
    return reject('EMPTY_CANDIDATE');
  }
  for (const pat of HALLUCINATION_PATTERNS) {
    if (pat.test(cand)) {
      return reject('HALLUCINATION_ARTIFACT');
    }
  }
  if (hasRepetitiveLoop(cand) && !hasRepetitiveLoop(orig)) {
    return reject('REPETITION_LOOP');
  }

  // Exact identity fast-path
  if (orig === cand) {
    return { accepted: true, text: cand, reason: null, metrics };
  }

  const origSafetyTokens = tokenizeSafetyWords(orig);
  const candSafetyTokens = tokenizeSafetyWords(cand);

  // 1. Numeric, Dosage & Frequency Invariant
  const allowSpokenNum = Boolean(opts.allowSpokenNumberNormalization);
  const origNum = extractNumbersAndRatios(orig, {
    allowSpokenNumberNormalization: allowSpokenNum,
  });
  const candNum = extractNumbersAndRatios(cand, {
    allowSpokenNumberNormalization: allowSpokenNum,
  });
  if (!arraysEqual(origNum.ratios, candNum.ratios) || !arraysEqual(origNum.numbers, candNum.numbers)) {
    return reject('NUMERIC_OR_DOSAGE_MUTATION');
  }
  if (!allowSpokenNum) {
    const origSpoken = extractSpokenNumberTokens(origSafetyTokens);
    const candSpoken = extractSpokenNumberTokens(candSafetyTokens);
    if (!arraysEqual(origSpoken, candSpoken)) {
      return reject('NUMERIC_OR_DOSAGE_MUTATION');
    }
  }

  const origUnits = extractDosageUnits(orig);
  const candUnits = extractDosageUnits(cand);
  if (!arraysEqual(origUnits, candUnits)) {
    return reject('NUMERIC_OR_DOSAGE_MUTATION');
  }

  // 2. Negation & Polarity Invariant
  const origNegSeq = origSafetyTokens.filter((t) => NEGATION_POLARITY_SET.has(t));
  const candNegSeq = candSafetyTokens.filter((t) => NEGATION_POLARITY_SET.has(t));
  if (!arraysEqual(origNegSeq, candNegSeq)) {
    return reject('NEGATION_OR_POLARITY_MUTATION');
  }

  // 3. Laterality & Anatomical Contrast Invariant (strict ordered sequence!)
  const origLatSeq = origSafetyTokens.filter((t) => LATERALITY_TERM_SET.has(t));
  const candLatSeq = candSafetyTokens.filter((t) => LATERALITY_TERM_SET.has(t));
  if (!arraysEqual(origLatSeq, candLatSeq)) {
    return reject('LATERALITY_OR_ANATOMY_MUTATION');
  }

  // 4. ISMP LASA Drug Invariant
  const lasaLookup =
    Array.isArray(opts.extraLasaPairs) && opts.extraLasaPairs.length > 0
      ? buildLasaLookup(opts.extraLasaPairs)
      : DEFAULT_LASA_LOOKUP;
  if (hasLasaSwap(origSafetyTokens, candSafetyTokens, lasaLookup)) {
    return reject('LASA_DRUG_SWAP');
  }

  // 5b. Edit-cap invariants (word count delta <= 20%, normalized Levenshtein <= 0.35)
  if (wordDeltaRatio > maxWordDeltaRatio + 1e-9) {
    return reject('WORD_COUNT_DELTA_EXCEEDED');
  }
  if (editRatio > maxEditRatio + 1e-9) {
    return reject('EDIT_DISTANCE_EXCEEDED');
  }

  return {
    accepted: true,
    text: cand,
    reason: null,
    metrics,
  };
}

export default validateClinicalLlmRewrite;
