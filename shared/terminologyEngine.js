/**
 * OOSAI-Lite Local 3-Stage Medical Terminology Engine (Pure ESM, Zero Dependencies)
 * Runs identically in browser extension content scripts, service worker, backend CPU refiner,
 * and Node unit tests. Performance target: < 5 ms/chunk even on 10,000-term specialty lexicons.
 *
 * Pipeline:
 *  - Dynamic Specialty Pack Routing (domain / url_path / workstation_prefix + 1-click override)
 *  - Dynamic Whisper `<|startofprev|>` prompt builder from active specialty packs
 *  - Stage 1: Exact Approved Phrase Rules (longest-first single-pass, precedence-merged)
 *  - Stage 2: Local SymSpell (delete-1/2) + Metaphone Phonetic Fuzzy Matcher
 *  - Stage 3: LASA / Clinical-Contrast & Negation Safety Guard + Confidence-Tiered Output
 *             (auto-apply >= 0.92 & unambiguous gap >= 0.10 & non-LASA; suggest >= 0.78 or LASA)
 */

import { phoneticKey } from './catalogMatcher.js';
import { createFormularyMatcher } from './formularyMatcher.js';
import {
  DEFAULT_TERM_CORRECTIONS,
  MAX_PERSONAL_PROMPT_TERMS,
  applyTermCorrections,
  buildWhisperVocabularyPrompt,
  extractPersonalPromptTerms,
  mergeTermCorrections,
  mergeTermCorrectionsWithOptions,
  normalizeTermCorrectionList,
} from './termCorrections.js';

export const TERMINOLOGY_MODES = Object.freeze(['OFF', 'LOCAL_PACKS', 'SERVER_TEXT']);

export const DEFAULT_AUTO_APPLY_THRESHOLD = 0.92;
export const DEFAULT_SUGGEST_THRESHOLD = 0.78;
export const UNAMBIGUOUS_GAP_THRESHOLD = 0.10;

const MAX_POSTINGS_PER_KEY = 48;
const MAX_CANDIDATES_PER_SPAN = 36;
const SYMSPELL_PREFIX_LEN = 7;
const MAX_SERVER_PACK_RULES = 20000;

const COMMON_TWO_WORD_PHRASES = new Set([
  'no body',
  'a cute',
  'in active',
  'in side',
  'a part',
  'for ever',
  'can not',
  'no where',
  'with out',
  'to day',
  'be fore',
  'over dose',
  'to night',
  'with in',
  'in stead',
  'in deed',
  'how ever',
  'may be',
  'some times',
  'every thing',
  'any thing',
  'no thing',
  'other wise',
  'there fore',
  'al ways',
  'al ready',
  'al though',
  'un til',
  'un less',
  'per haps',
  'a round',
  'a long',
  'a cross',
  'a bove',
  'a mong',
  'a gainst',
  'be cause',
  'be tween',
  'be hind',
  'be low',
  'be side',
  'in to',
  'on to',
  'up on',
]);

const COMMON_ENGLISH_COMPOUNDS = new Set([
  'nobody', 'acute', 'inactive', 'inside', 'apart', 'forever', 'cannot', 'nowhere',
  'without', 'today', 'before', 'overdose', 'tonight', 'within', 'instead', 'indeed',
  'however', 'maybe', 'sometimes', 'everything', 'anything', 'nothing', 'otherwise',
  'therefore', 'always', 'already', 'although', 'until', 'unless', 'perhaps', 'around',
  'along', 'across', 'above', 'among', 'against', 'because', 'between', 'behind',
  'below', 'beside', 'into', 'onto', 'upon',
]);

export const DEFAULT_LASA_PAIRS = Object.freeze([
  // Clinical opposites & anatomical contrasts (NEVER silently flip!)
  ['hypertension', 'hypotension'],
  ['hyperkalemia', 'hypokalemia'],
  ['hyperglycemia', 'hypoglycemia'],
  ['hyperthyroidism', 'hypothyroidism'],
  ['hypernatremia', 'hyponatremia'],
  ['hypercalcemia', 'hypocalcemia'],
  ['ileum', 'ilium'],
  ['dysphagia', 'dysphasia'],
  ['left', 'right'],
  ['anterior', 'posterior'],
  ['medial', 'lateral'],
  ['superior', 'inferior'],
  ['proximal', 'distal'],
  ['benign', 'malignant'],
  ['present', 'absent'],
  ['positive', 'negative'],
  ['normal', 'abnormal'],
  ['acute', 'chronic'],
  ['systolic', 'diastolic'],
  ['euthyroid', 'hypothyroid'],
  ['euthyroid', 'hyperthyroid'],
  // High-alert ISMP Look-Alike/Sound-Alike (LASA) drug pairs
  ['celexa', 'celebrex'],
  ['metformin', 'metronidazole'],
  ['prednisone', 'prednisolone'],
  ['hydralazine', 'hydroxyzine'],
  ['vinblastine', 'vincristine'],
  ['chlorpromazine', 'chlorpropamide'],
  ['ephedrine', 'epinephrine'],
  ['dopamine', 'dobutamine'],
  ['clonidine', 'klonopin'],
  ['humalog', 'humulin'],
  ['lamictal', 'lamisil'],
  ['zyrtec', 'zyprexa'],
]);

export const NEGATION_TOKENS = new Set([
  'no',
  'not',
  'without',
  'negative',
  'non',
  'absent',
  'none',
  'denies',
  'denied',
  'never',
  'neither',
  'nor',
  'nil',
  'nothing',
  'nowhere',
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
  "ain't",
]);

// Everyday English & standard clinical prose words that must never be fuzzy-mutated on their own
const COMMON_ENGLISH_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'have', 'been', 'were', 'was', 'are',
  'their', 'there', 'which', 'about', 'would', 'could', 'should', 'after', 'before', 'under',
  'over', 'between', 'through', 'during', 'since', 'while', 'where', 'when', 'what', 'also',
  'into', 'onto', 'upon', 'than', 'then', 'them', 'they', 'your', 'some', 'more', 'most',
  'very', 'much', 'many', 'such', 'each', 'both', 'only', 'just', 'well', 'good', 'poor',
  'patient', 'patients', 'history', 'report', 'study', 'exam', 'examination', 'shows', 'showed',
  'shown', 'seen', 'noted', 'found', 'mild', 'moderate', 'severe', 'small', 'large', 'minimal',
  'marked', 'diffuse', 'focal', 'bilateral', 'unilateral', 'clear', 'lungs', 'lung', 'heart',
  'chest', 'size', 'pain', 'ache', 'fever', 'cough', 'days', 'weeks', 'months', 'years', 'daily',
  'twice', 'once', 'take', 'tablet', 'tablets', 'capsule', 'capsules', 'syrup', 'start', 'stop',
  'continue', 'follow', 'visit', 'review', 'advice', 'advised', 'findings', 'impression',
  'technique', 'comparison', 'clinical', 'indication', 'conclusion', 'summary', 'appears',
  'within', 'limits', 'unremarkable', 'stable', 'unchanged', 'present', 'absent', 'normal',
  'abnormal', 'positive', 'negative', 'left', 'right', 'upper', 'lower', 'middle', 'anterior',
  'posterior', 'medial', 'lateral', 'superior', 'inferior', 'proximal', 'distal', 'acute',
  'chronic', 'benign', 'malignant', 'base', 'bases', 'lobe', 'lobes', 'wall', 'walls', 'fluid',
  'free', 'mass', 'masses', 'lesion', 'lesions', 'nodule', 'nodules', 'space', 'spaces', 'angle',
  'angles', 'bone', 'bones', 'soft', 'tissue', 'tissues', 'blood', 'pressure', 'pulse', 'rate',
  'rhythm', 'sound', 'sounds', 'breath', 'breathing', 'shortness', 'without', 'denies', 'none',
  'neither', 'never', 'other', 'further', 'prior', 'previous', 'recent', 'today', 'yesterday',
  'tomorrow', 'morning', 'evening', 'night', 'hours', 'minutes', 'area', 'areas', 'region',
  'level', 'levels', 'grade', 'stage', 'type', 'form', 'side', 'sides', 'aspect', 'border',
  'margin', 'margins', 'contour', 'pattern', 'change', 'changes', 'evidence', 'sign', 'signs',
  'symptom', 'symptoms', 'complaint', 'complaints', 'diagnosis', 'plan', 'treatment', 'therapy',
  'dose', 'oral', 'regular', 'irregular', 'thick', 'thin', 'fluid', 'solid', 'cystic', 'dense',
  'mildly', 'moderately', 'severely', 'slightly', 'grossly', 'essentially', 'otherwise', 'likely',
  'unlikely', 'possible', 'probable', 'suspected', 'ruled', 'consistent', 'compatible', 'suggestive',
  'wrong', 'decoy', 'test', 'sample', 'phrase', 'text', 'note', 'notes', 'line', 'paragraph',
  'period', 'comma', 'question', 'scratch', 'dictation', 'recording', 'voice', 'typing', 'panel',
  'plain', 'rich', 'editor', 'tracked', 'iframe', 'controls', 'insert', 'inserted', 'opacity',
  'opacities', 'shadow', 'shadows', 'infiltrate', 'infiltrates', 'density', 'densities',
  'cardiopulmonary', 'abnormality', 'abnormalities', 'disease', 'disorder', 'condition', 'status',
  'liver', 'spleen', 'kidney', 'kidneys', 'brain', 'spine', 'pelvis', 'abdomen', 'thorax',
  'neck', 'head', 'knee', 'shoulder', 'ankle', 'wrist', 'elbow', 'hand', 'foot', 'hip', 'joint',
  'joints', 'muscle', 'muscles', 'nerve', 'nerves', 'artery', 'vein', 'vessel', 'vessels', 'valve',
  'valves', 'chamber', 'chambers', 'aorta', 'trachea', 'bronchus', 'colon', 'stomach', 'bowel',
  'bladder', 'uterus', 'ovary', 'ovaries', 'cervix', 'fetal', 'fetus', 'placenta', 'pregnancy',
  'pregnant', 'maternal', 'uterine', 'pelvic', 'abdominal', 'thoracic', 'cranial', 'cervical',
  'lumbar', 'sacral', 'dorsal', 'ventral', 'central', 'peripheral', 'apical', 'basal', 'hilar',
  'mediastinum', 'pleura', 'pericardium', 'myocardium', 'endocardium', 'diaphragm', 'ribs',
  'fracture', 'fractures', 'dislocation', 'effusion', 'effusions', 'edema', 'swelling', 'bleeding',
  'hemorrhage', 'infarct', 'ischemia', 'stenosis', 'occlusion', 'thrombus', 'embolism', 'aneurysm',
  'stone', 'stones', 'calculi', 'calculus', 'cyst', 'cysts', 'tumor', 'polyp', 'ulcer', 'hernia',
  'infection', 'inflammation', 'fibrosis', 'scarring', 'collapse', 'consolidation', 'congestion',
  'enlargement', 'enlarged', 'dilated', 'dilation', 'narrowing', 'narrowed', 'thickening',
  'thickened', 'calcified', 'enhancing', 'enhancement', 'contrast', 'noncontrast', 'coronal',
  'sagittal', 'axial', 'view', 'views', 'scan', 'scans', 'image', 'images', 'imaging', 'ultrasound',
]);

function normalizeText(str) {
  return String(str ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9'\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function compactAlpha(str) {
  return String(str ?? '').toLowerCase().replace(/[^a-z]/g, '');
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function globToRegExp(pattern) {
  const clean = String(pattern || '').trim().toLowerCase();
  if (!clean) return null;
  const escaped = clean.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`, 'i');
}

/**
 * Bounded Levenshtein distance with early cutoff when distance exceeds `maxDist`.
 */
export function boundedLevenshtein(a, b, maxDist = 4) {
  const m = a.length;
  const n = b.length;
  if (a === b) return 0;
  if (Math.abs(m - n) > maxDist) return maxDist + 1;
  if (m === 0) return n;
  if (n === 0) return m;

  let prev = new Int16Array(n + 1);
  let curr = new Int16Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;

  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    let rowMin = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      const del = prev[j] + 1;
      const ins = curr[j - 1] + 1;
      const sub = prev[j - 1] + cost;
      const v = del < ins ? (del < sub ? del : sub) : (ins < sub ? ins : sub);
      curr[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > maxDist) return maxDist + 1;
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[n];
}

function fastEditSimilarity(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const maxLen = Math.max(a.length, b.length);
  const maxDist = Math.max(2, Math.ceil(maxLen * 0.45));
  const d = boundedLevenshtein(a, b, maxDist);
  if (d > maxDist) return 0;
  return 1 - d / maxLen;
}

/**
 * Builds a fast bidirectional LASA lookup index from built-in defaults + server LASA rules.
 */
export function buildLasaIndex(extraPairs = []) {
  const pairMap = new Map();
  const addPair = (aRaw, bRaw) => {
    const a = normalizeText(aRaw);
    const b = normalizeText(bRaw);
    if (!a || !b || a === b) return;
    if (!pairMap.has(a)) pairMap.set(a, new Set());
    if (!pairMap.has(b)) pairMap.set(b, new Set());
    pairMap.get(a).add(b);
    pairMap.get(b).add(a);
  };

  for (const [a, b] of DEFAULT_LASA_PAIRS) {
    addPair(a, b);
  }
  for (const item of extraPairs || []) {
    if (Array.isArray(item) && item.length >= 2) {
      addPair(item[0], item[1]);
    } else if (item && typeof item === 'object') {
      addPair(item.from ?? item.from_phrase ?? item.a, item.to ?? item.to_phrase ?? item.b);
    }
  }
  return pairMap;
}

const DEFAULT_LASA_INDEX = buildLasaIndex();

function extractSafetyTokens(normStr) {
  return String(normStr || '')
    .split(/[\s-]+/)
    .filter(Boolean);
}

/**
 * Checks whether replacing `fromRaw` with `toRaw` would flip a LASA or clinical-contrast pair.
 * Checks whole-phrase pairs, de-hyphenated compact forms (e.g. "hyper-tension" -> "hypo-tension"),
 * AND differing word/hyphen sub-tokens (e.g. "left-sided" -> "right-sided", "metformin 500mg" -> "metronidazole 500mg").
 */
export function isLasaProtected(fromRaw, toRaw, lasaIndex = DEFAULT_LASA_INDEX) {
  const index = lasaIndex || DEFAULT_LASA_INDEX;
  const a = normalizeText(fromRaw);
  const b = normalizeText(toRaw);
  if (!a || !b || a === b) return false;

  if (index.get(a)?.has(b)) return true;

  const aDehyphen = a.replace(/-/g, '');
  const bDehyphen = b.replace(/-/g, '');
  if (aDehyphen !== bDehyphen && index.get(aDehyphen)?.has(bDehyphen)) return true;

  const aTokens = extractSafetyTokens(a);
  const bTokens = extractSafetyTokens(b);
  const bSet = new Set(bTokens);
  const aSet = new Set(aTokens);

  for (const at of aTokens) {
    if (bSet.has(at)) continue;
    const mates = index.get(at);
    if (!mates) continue;
    for (const bt of bTokens) {
      if (aSet.has(bt)) continue;
      if (mates.has(bt)) return true;
    }
  }
  return false;
}

/**
 * Ensures no edit ever drops, inserts, or swaps negation tokens (`no`, `not`, `without`,
 * `non-*` prefixes, or negative contractions like `doesn't`, `cannot`, `isn't`).
 */
export function violatesNegationGuard(originalRaw, replacementRaw) {
  const extractNegs = (s) =>
    extractSafetyTokens(normalizeText(s)).filter((t) => NEGATION_TOKENS.has(t));

  const aNegs = extractNegs(originalRaw);
  const bNegs = extractNegs(replacementRaw);
  if (aNegs.length !== bNegs.length) return true;
  for (let i = 0; i < aNegs.length; i++) {
    if (aNegs[i] !== bNegs[i]) return true;
  }
  return false;
}

function matchesRoutingRule(rule, { hostname = '', pathname = '', workstationName = '' } = {}) {
  const type = String(rule.matchType ?? rule.match_type ?? '').toLowerCase();
  const pattern = String(rule.pattern || '').trim();
  if (!type || !pattern) return false;

  if (type === 'domain') {
    const h = String(hostname || '').trim().toLowerCase();
    if (!h) return false;
    const re = globToRegExp(pattern);
    return Boolean(re && re.test(h));
  }

  if (type === 'url_path') {
    const p = String(pathname || '/').trim().toLowerCase();
    const patLower = pattern.toLowerCase();
    if (patLower === '/') return true;
    if (patLower.includes('*')) {
      const re = globToRegExp(patLower);
      return Boolean(re && re.test(p));
    }
    return p === patLower || p.startsWith(patLower.endsWith('/') ? patLower : `${patLower}/`) || p.startsWith(patLower);
  }

  if (type === 'workstation_prefix') {
    const ws = String(workstationName || '').trim().toLowerCase();
    if (!ws) return false;
    const patLower = pattern.toLowerCase();
    if (patLower.includes('*')) {
      const re = globToRegExp(patLower);
      return Boolean(re && re.test(ws));
    }
    return ws.startsWith(patLower);
  }

  return false;
}

/**
 * Resolves the active specialty packs for a tab based on synced server routing rules,
 * or an explicit 1-click doctor tab override.
 */
export function resolveSpecialtyRouting(bundle = null, context = {}) {
  const packs = Array.isArray(bundle?.packs) ? bundle.packs : [];
  const enabledPacks = packs.filter((p) => p && p.enabled !== false && p.enabled !== 0);
  const enabledByKey = new Map(enabledPacks.map((p) => [p.packKey || p.pack_key, p]));

  const filterEnabled = (keys) => {
    const out = [];
    const seen = new Set();
    for (const k of keys) {
      if (!k || seen.has(k)) continue;
      if (enabledByKey.size === 0 || enabledByKey.has(k)) {
        seen.add(k);
        out.push(k);
      }
    }
    return out;
  };

  const override = String(context.overridePackKey || '').trim();
  if (override && override !== 'auto' && (enabledByKey.size === 0 || enabledByKey.has(override))) {
    const activePackKeys = filterEnabled([override, 'hospital-masters', 'custom-hospital']);
    const packObj = enabledByKey.get(override);
    return {
      primaryPack: override,
      primaryDisplayName: packObj?.displayName || packObj?.display_name || override,
      activePackKeys: activePackKeys.length > 0 ? activePackKeys : [override],
      overridden: true,
      matchedRule: null,
    };
  }

  const routingRules = Array.isArray(bundle?.routingRules)
    ? [...bundle.routingRules]
        .filter((r) => r && r.enabled !== false && r.enabled !== 0)
        .sort((a, b) => Number(a.priority ?? 100) - Number(b.priority ?? 100))
    : [];

  let matchedRule = null;
  let routedKeys = [];
  for (const rule of routingRules) {
    if (matchesRoutingRule(rule, context)) {
      const keys = Array.isArray(rule.packKeys)
        ? rule.packKeys
        : Array.isArray(rule.pack_keys)
          ? rule.pack_keys
          : [];
      const enabledMatches = filterEnabled(keys);
      if (enabledMatches.length > 0) {
        matchedRule = rule;
        routedKeys = enabledMatches;
        break;
      }
    }
  }

  if (routedKeys.length === 0) {
    routedKeys = filterEnabled(['general-medicine', 'hospital-masters']);
    if (routedKeys.length === 0 && enabledPacks.length > 0) {
      routedKeys = [enabledPacks[0].packKey || enabledPacks[0].pack_key];
    }
  }

  const activePackKeys = filterEnabled([...routedKeys, 'hospital-masters', 'custom-hospital']);
  const primaryPack = activePackKeys[0] || 'general-medicine';
  const packObj = enabledByKey.get(primaryPack);

  return {
    primaryPack,
    primaryDisplayName: packObj?.displayName || packObj?.display_name || 'General Medicine',
    activePackKeys: activePackKeys.length > 0 ? activePackKeys : ['general-medicine'],
    overridden: false,
    matchedRule,
  };
}

/**
 * Dynamically builds Whisper's `<|startofprev|>` vocabulary prompt from active specialty packs
 * + optional doctor personal pronunciation terms (up to 30 unique target words prepended first)
 * + optional extra IT/user terms, capped cleanly to stay inside Whisper's decoder window.
 */
export function buildSpecialtyWhisperPrompt(
  bundle = null,
  routingOrKeys = null,
  extraTerms = [],
  maxCharsOrOptions = 260,
  optionsArg = {}
) {
  let maxChars = 260;
  let opts = optionsArg && typeof optionsArg === 'object' ? optionsArg : {};
  if (maxCharsOrOptions && typeof maxCharsOrOptions === 'object') {
    opts = maxCharsOrOptions;
    if (typeof maxCharsOrOptions.maxChars === 'number' && Number.isFinite(maxCharsOrOptions.maxChars)) {
      maxChars = maxCharsOrOptions.maxChars;
    }
  } else if (typeof maxCharsOrOptions === 'number' && Number.isFinite(maxCharsOrOptions)) {
    maxChars = maxCharsOrOptions;
  }

  const personalInput = [];
  if (Array.isArray(opts.personalTerms)) personalInput.push(...opts.personalTerms);
  if (Array.isArray(opts.personalRules)) personalInput.push(...opts.personalRules);
  const personalTargets = extractPersonalPromptTerms(personalInput, MAX_PERSONAL_PROMPT_TERMS);
  const formularyTerms = Array.isArray(opts.formularyPromptTerms)
    ? opts.formularyPromptTerms.map((t) => String(t || '').trim()).filter(Boolean)
    : [];

  if (!bundle || !Array.isArray(bundle.packs) || bundle.packs.length === 0) {
    return buildWhisperVocabularyPrompt(
      extraTerms && extraTerms.length > 0 ? extraTerms : DEFAULT_TERM_CORRECTIONS,
      maxChars,
      { personalTerms: [...personalTargets, ...formularyTerms].slice(0, MAX_PERSONAL_PROMPT_TERMS) }
    );
  }

  const activeKeys = Array.isArray(routingOrKeys)
    ? routingOrKeys
    : Array.isArray(routingOrKeys?.activePackKeys)
      ? routingOrKeys.activePackKeys
      : ['general-medicine', 'hospital-masters', 'custom-hospital'];

  const primaryDisplayName =
    (routingOrKeys && !Array.isArray(routingOrKeys) && routingOrKeys.primaryDisplayName) ||
    bundle.packs.find((p) => (p.packKey || p.pack_key) === activeKeys[0])?.displayName ||
    'Clinical';

  const packByKey = new Map(bundle.packs.map((p) => [p.packKey || p.pack_key, p]));
  const seen = new Set();
  const terms = [];
  const pushTerm = (t) => {
    const clean = String(t || '').trim();
    if (!clean) return;
    const k = clean.toLowerCase();
    if (!seen.has(k)) {
      seen.add(k);
      terms.push(clean);
    }
  };

  // Prepend up to 30 unique personal target words at the front of the Whisper prompt budget
  for (const pt of personalTargets) pushTerm(pt);

  // Include specialty formulary drug brands + generalizable clinical dosage-form vocabulary when provided
  if (formularyTerms.length > 0) {
    for (const ft of formularyTerms.slice(0, 28)) pushTerm(ft);
    for (const unit of ['Tablet', 'Capsule', 'Syrup', 'Injection', 'Rotacaps', 'Inhaler', 'Respules', 'nasal spray', 'puffs', 'SOS', 'SpO2', 'BP', 'HbA1c', 'CBC', 'AEC', 'IgE', 'PA view']) {
      pushTerm(unit);
    }
  }

  for (const key of activeKeys) {
    const p = packByKey.get(key);
    if (!p || p.enabled === false || p.enabled === 0) continue;
    const promptTerms = Array.isArray(p.promptTerms)
      ? p.promptTerms
      : Array.isArray(p.prompt_terms)
        ? p.prompt_terms
        : [];
    for (const pt of promptTerms) pushTerm(pt);
  }

  for (const item of normalizeTermCorrectionList(extraTerms)) {
    pushTerm(item.to);
  }

  // Punctuated sentence prefix when formulary prompting is active prevents Whisper from mimicking
  // colon-heavy keyword lists (e.g. dropping periods or inserting "tablet:" mid-prescription).
  const prefix =
    formularyTerms.length > 0
      ? `${primaryDisplayName} clinical dictation. Standard medical English examination, investigations, and prescriptions including `
      : `${primaryDisplayName} clinical dictation: `;
  let prompt = prefix;
  for (const term of terms) {
    const sep = prompt.length === prefix.length ? '' : ', ';
    if (prompt.length + sep.length + term.length + 1 > maxChars) break;
    prompt += sep + term;
  }

  if (prompt === prefix) {
    return buildWhisperVocabularyPrompt(DEFAULT_TERM_CORRECTIONS, maxChars, { personalTerms: personalTargets });
  }
  return `${prompt}.`;
}

function addSymSpellPosting(map, key, idx) {
  if (!key || key.length < 2) return;
  let arr = map.get(key);
  if (!arr) {
    map.set(key, [idx]);
    return;
  }
  if (arr.length >= MAX_POSTINGS_PER_KEY) return;
  if (arr[arr.length - 1] !== idx) {
    arr.push(idx);
  }
}

function generateDeletes1(str) {
  const out = [];
  const len = str.length;
  for (let i = 0; i < len; i++) {
    out.push(str.slice(0, i) + str.slice(i + 1));
  }
  return out;
}

function generatePrefixDeletes2(str) {
  const prefix = str.length > SYMSPELL_PREFIX_LEN ? str.slice(0, SYMSPELL_PREFIX_LEN) : str;
  const len = prefix.length;
  const out = [];
  if (len < 4) return out;
  for (let i = 0; i < len; i++) {
    const d1 = prefix.slice(0, i) + prefix.slice(i + 1);
    out.push(d1);
    for (let j = i; j < d1.length; j++) {
      out.push(d1.slice(0, j) + d1.slice(j + 1));
    }
  }
  return out;
}

function hasExplicitInternalCasing(str) {
  return /[A-Z]/.test(str);
}

function matchReplacementCase(matchedText, replacement) {
  if (!matchedText || !replacement) return replacement;
  if (hasExplicitInternalCasing(replacement)) return replacement;
  if (/^[A-Z]/.test(matchedText) && /^[a-z]/.test(replacement)) {
    return replacement[0].toUpperCase() + replacement.slice(1);
  }
  return replacement;
}

function compileExactLayer(mergedExact, exactPackLookup) {
  const exactSorted = [...mergedExact].sort((a, b) => b.from.length - a.from.length);
  const exactLookup = new Map();
  for (const item of exactSorted) {
    exactLookup.set(item.from.toLowerCase(), {
      from: item.from,
      to: item.to,
      packKey: exactPackLookup.get(item.from.toLowerCase()) || 'custom-hospital',
    });
  }
  const exactRegex =
    exactSorted.length > 0
      ? new RegExp(
          `(?<![A-Za-z0-9])(?:${exactSorted
            .map((item) => item.from.split(/\s+/).map(escapeRegExp).join('\\s+'))
            .join('|')})(?![A-Za-z0-9])`,
          'gi'
        )
      : null;
  return { exactLookup, exactRegex };
}

function normalizePersonalRuleEntries(personalRules = []) {
  return normalizeTermCorrectionList(personalRules, { allowDisable: true, maxRules: 500 });
}

/**
 * Compiles an in-memory SymSpell + Metaphone + Exact + LASA index for the given bundle & active packs.
 * Intended to be built ONCE per `(releaseVersion, activePackKeys, extraLayers, personalRules)` and reused per chunk!
 */
export function buildTerminologyIndex(
  bundle = null,
  {
    activePackKeys = null,
    primaryPack = null,
    policyTermCorrections = [],
    userTermCorrections = [],
    personalRules = [],
    formularyMatcher = null,
    formularyEntries = null,
  } = {}
) {
  const mode = TERMINOLOGY_MODES.includes(bundle?.config?.mode) ? bundle.config.mode : 'LOCAL_PACKS';
  const autoApplyThreshold = Number(bundle?.config?.autoApplyThreshold ?? DEFAULT_AUTO_APPLY_THRESHOLD);
  const suggestThreshold = Number(bundle?.config?.suggestThreshold ?? DEFAULT_SUGGEST_THRESHOLD);

  const enabledPacks = Array.isArray(bundle?.packs)
    ? bundle.packs.filter((p) => p && p.enabled !== false && p.enabled !== 0)
    : [];
  const enabledKeySet = new Set(enabledPacks.map((p) => p.packKey || p.pack_key));

  const activeKeys = Array.isArray(activePackKeys) && activePackKeys.length > 0
    ? activePackKeys.filter((k) => enabledKeySet.size === 0 || enabledKeySet.has(k))
    : enabledPacks.length > 0
      ? enabledPacks.map((p) => p.packKey || p.pack_key)
      : ['general-medicine', 'hospital-masters', 'custom-hospital'];

  const activeSet = new Set(activeKeys);
  const resolvedPrimary = primaryPack || activeKeys[0] || 'general-medicine';

  // Build LASA index from built-in defaults + bundle lasaBlocklist + lasa_block rules
  const extraLasa = [];
  if (Array.isArray(bundle?.lasaBlocklist)) {
    extraLasa.push(...bundle.lasaBlocklist);
  }
  const bundleRules = Array.isArray(bundle?.rules) ? bundle.rules : [];
  for (const r of bundleRules) {
    if (!r || r.status === 'disabled') continue;
    const rt = r.ruleType || r.rule_type;
    if (rt === 'lasa_block') {
      extraLasa.push([r.from ?? r.from_phrase, r.to ?? r.to_phrase]);
    }
  }
  const lasaIndex = buildLasaIndex(extraLasa);

  // Layer exact rules in strict precedence (later wins for same normalized `from` phrase):
  // builtin < master_harvest < server_specialty < custom-hospital < managed_policy < user_options < personalRules
  const builtinRules = [];
  const masterHarvestExact = [];
  const specialtyExact = [];
  const customHospitalExact = [];
  const normalizedPersonal = normalizePersonalRuleEntries(personalRules);

  for (const r of bundleRules) {
    if (!r || r.status === 'disabled') continue;
    const rt = r.ruleType || r.rule_type;
    if (rt !== 'exact') continue;
    const pk = r.packKey || r.pack_key || 'general-medicine';
    if (!activeSet.has(pk) && pk !== 'custom-hospital') continue;
    const entry = {
      from: String(r.from ?? r.from_phrase ?? '').trim(),
      to: String(r.to ?? r.to_phrase ?? '').trim(),
      packKey: pk,
      source: r.source || 'builtin',
    };
    if (!entry.from || !entry.to) continue;
    if (pk === 'custom-hospital') customHospitalExact.push(entry);
    else if (entry.source === 'master_harvest' || pk === 'hospital-masters') masterHarvestExact.push(entry);
    else if (entry.source === 'builtin') builtinRules.push(entry);
    else specialtyExact.push(entry);
  }

  const offExactRules = mergeTermCorrections(
    DEFAULT_TERM_CORRECTIONS,
    policyTermCorrections,
    userTermCorrections,
    normalizedPersonal
  );

  const mergedExact = mergeTermCorrectionsWithOptions(
    [
      DEFAULT_TERM_CORRECTIONS,
      builtinRules,
      masterHarvestExact,
      specialtyExact,
      customHospitalExact,
      policyTermCorrections,
      userTermCorrections,
      normalizedPersonal,
    ],
    { maxRules: MAX_SERVER_PACK_RULES }
  );

  // Track pack ownership for merged exact rules (for attribution)
  const exactPackLookup = new Map();
  for (const r of [...builtinRules, ...masterHarvestExact, ...specialtyExact, ...customHospitalExact]) {
    exactPackLookup.set(r.from.toLowerCase(), r.packKey);
  }
  for (const r of normalizeTermCorrectionList(policyTermCorrections)) {
    exactPackLookup.set(r.from.toLowerCase(), 'managed-policy');
  }
  for (const r of normalizeTermCorrectionList(userTermCorrections)) {
    exactPackLookup.set(r.from.toLowerCase(), 'user-options');
  }
  for (const r of normalizedPersonal) {
    if (r.to) exactPackLookup.set(r.from.toLowerCase(), 'personal');
  }

  // Precompile Stage 1 single-pass longest-first regex
  const { exactLookup, exactRegex } = compileExactLayer(mergedExact, exactPackLookup);

  // Build Stage 2 Canonical Lexicon + SymSpell + Metaphone index
  const canonicalEntries = [];
  const exactCanonicalSet = new Set();
  const seenCanon = new Map();
  const deleteMap = new Map();
  const phoneticMap = new Map();

  const registerCanonical = (termRaw, packKey, contextHints = []) => {
    const term = String(termRaw || '').trim();
    const norm = normalizeText(term);
    if (!norm || norm.length < 4 || /\d/.test(norm)) return;
    const words = norm.split(' ').filter(Boolean);
    if (words.length > 3) return;

    const existingIdx = seenCanon.get(norm);
    if (existingIdx !== undefined) {
      const existing = canonicalEntries[existingIdx];
      if (packKey === resolvedPrimary) existing.isPrimaryPack = true;
      for (const h of contextHints || []) {
        const hn = normalizeText(h);
        if (hn) existing.contextHints.add(hn);
      }
      return;
    }

    const compact = compactAlpha(norm);
    if (compact.length < 4) return;
    const pKey = phoneticKey(norm);
    const idx = canonicalEntries.length;
    const hintsSet = new Set();
    for (const h of contextHints || []) {
      const hn = normalizeText(h);
      if (hn) hintsSet.add(hn);
    }

    canonicalEntries.push({
      term,
      norm,
      compact,
      phonetic: pKey,
      wordCount: words.length,
      packKey,
      isPrimaryPack: packKey === resolvedPrimary,
      contextHints: hintsSet,
    });
    seenCanon.set(norm, idx);
    exactCanonicalSet.add(norm);

    // SymSpell exact + full delete-1 (catches single-edit typos anywhere in the word!)
    addSymSpellPosting(deleteMap, norm, idx);
    if (norm.length <= 24) {
      for (const d1 of generateDeletes1(norm)) {
        addSymSpellPosting(deleteMap, d1, idx);
      }
    }
    // SymSpell prefix delete-2 (catches 2-edit prefix typos in O(1) memory)
    for (const d2 of generatePrefixDeletes2(norm)) {
      addSymSpellPosting(deleteMap, d2, idx);
    }
    // Multi-word compound compact form (allows matching split STT words like "bronchi ectasis")
    if (words.length === 1 && compact.length >= 6 && compact.length <= 22) {
      addSymSpellPosting(deleteMap, compact, idx);
    } else if (words.length > 1 && compact.length <= 24) {
      addSymSpellPosting(deleteMap, compact, idx);
    }

    // Metaphone phonetic key + phonetic delete-1
    if (pKey && pKey.length >= 3) {
      addSymSpellPosting(phoneticMap, pKey, idx);
      if (pKey.length >= 4 && pKey.length <= 12) {
        for (const pd1 of generateDeletes1(pKey)) {
          addSymSpellPosting(phoneticMap, pd1, idx);
        }
      }
    }
  };

  for (const r of bundleRules) {
    if (!r || r.status === 'disabled') continue;
    const rt = r.ruleType || r.rule_type;
    const pk = r.packKey || r.pack_key || 'general-medicine';
    if (!activeSet.has(pk) && pk !== 'custom-hospital') continue;
    const hints = Array.isArray(r.contextHints)
      ? r.contextHints
      : Array.isArray(r.context_hints)
        ? r.context_hints
        : [];
    if (rt === 'canonical') {
      registerCanonical(r.to ?? r.to_phrase ?? r.from ?? r.from_phrase, pk, hints);
    } else if (rt === 'exact') {
      registerCanonical(r.to ?? r.to_phrase, pk, hints);
    }
  }

  // Protect doctor personal target terms from Stage 2 fuzzy mutation
  for (const pr of normalizedPersonal) {
    if (pr.to) {
      const normTo = normalizeText(pr.to);
      if (normTo) exactCanonicalSet.add(normTo);
    }
  }

  // Also ensure LASA terms are in exactCanonicalSet so Stage 2 never fuzzy-mutates a properly spelled LASA word!
  for (const term of lasaIndex.keys()) {
    exactCanonicalSet.add(term);
  }

  const compiledFormularyMatcher =
    formularyMatcher && typeof formularyMatcher.matchText === 'function'
      ? formularyMatcher
      : Array.isArray(formularyEntries) && formularyEntries.length > 0
        ? createFormularyMatcher(formularyEntries)
        : null;

  return {
    version: Number(bundle?.version || 0),
    mode,
    primaryPack: resolvedPrimary,
    activePackKeys: activeKeys,
    autoApplyThreshold,
    suggestThreshold,
    lasaIndex,
    offExactRules,
    exactRules: mergedExact,
    exactPackLookup,
    exactLookup,
    exactRegex,
    personalRulesSig: JSON.stringify(normalizedPersonal),
    canonicalEntries,
    exactCanonicalSet,
    deleteMap,
    phoneticMap,
    formularyMatcher: compiledFormularyMatcher,
  };
}

function tokenizeWithSpans(text) {
  const tokens = [];
  const re = /[A-Za-z0-9]+(?:[-'][A-Za-z0-9]+)*/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    tokens.push({
      raw: m[0],
      lower: m[0].toLowerCase(),
      start: m.index,
      end: m.index + m[0].length,
    });
  }
  return tokens;
}

function collectSymSpellCandidates(index, spanNorm, spanCompact, spanPhonetic) {
  const seen = new Set();
  const candidates = [];
  const pushList = (list) => {
    if (!list) return;
    for (let i = 0; i < list.length; i++) {
      const idx = list[i];
      if (!seen.has(idx)) {
        seen.add(idx);
        candidates.push(idx);
        if (candidates.length >= MAX_CANDIDATES_PER_SPAN) return true;
      }
    }
    return false;
  };

  // 1. Highest priority: exact phonetic match & exact compact match
  if (spanPhonetic && pushList(index.phoneticMap.get(spanPhonetic))) return candidates;
  if (pushList(index.deleteMap.get(spanNorm))) return candidates;
  if (spanCompact !== spanNorm && pushList(index.deleteMap.get(spanCompact))) return candidates;

  // 2. Delete-1 of query
  if (spanNorm.length >= 4 && spanNorm.length <= 24) {
    const d1List = generateDeletes1(spanNorm);
    for (let i = 0; i < d1List.length; i++) {
      if (pushList(index.deleteMap.get(d1List[i]))) return candidates;
    }
  }
  if (spanCompact !== spanNorm && spanCompact.length >= 5 && spanCompact.length <= 22) {
    const cd1 = generateDeletes1(spanCompact);
    for (let i = 0; i < cd1.length; i++) {
      if (pushList(index.deleteMap.get(cd1[i]))) return candidates;
    }
  }

  // 3. Phonetic delete-1
  if (spanPhonetic && spanPhonetic.length >= 4) {
    const pd1 = generateDeletes1(spanPhonetic);
    for (let i = 0; i < pd1.length; i++) {
      if (pushList(index.phoneticMap.get(pd1[i]))) return candidates;
    }
  }

  // 4. Prefix delete-2 of query
  if (spanNorm.length >= 5) {
    const d2List = generatePrefixDeletes2(spanNorm);
    for (let i = 0; i < d2List.length; i++) {
      if (pushList(index.deleteMap.get(d2List[i]))) return candidates;
    }
  }

  return candidates;
}

/**
 * Executes the 3-stage local terminology engine over a dictated text chunk.
 * Runs in < 5 ms/chunk even on 10,000-term lexicons.
 */
export function runTerminologyEngine(rawText, index, options = {}) {
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const originalText = String(rawText ?? '');
  const mode = options.mode || index?.mode || 'LOCAL_PACKS';

  if (!originalText) {
    return {
      text: '',
      originalText: '',
      mode,
      primaryPack: index?.primaryPack || 'general-medicine',
      activePackKeys: index?.activePackKeys || ['general-medicine'],
      autoApplied: [],
      suggestions: [],
      lasaProtected: [],
      formularyApplied: [],
      formularySuggestions: [],
      appliedCount: 0,
      latencyMs: 0,
    };
  }

  // Mode OFF: built-in + policy + user + personal exact rules only (zero specialty packs, zero fuzzy, zero suggestions)
  if (mode === 'OFF' || !index) {
    const baseFallback = options.fallbackExactRules || index?.offExactRules || DEFAULT_TERM_CORRECTIONS;
    const personalOverlay = Array.isArray(options.personalRules) && options.personalRules.length > 0
      ? normalizePersonalRuleEntries(options.personalRules)
      : [];
    const fallbackRules = personalOverlay.length > 0
      ? mergeTermCorrectionsWithOptions([baseFallback, personalOverlay], { maxRules: MAX_SERVER_PACK_RULES })
      : baseFallback;
    const personalKeySet = new Set(personalOverlay.filter((r) => r.to).map((r) => r.from.toLowerCase()));
    const res = applyTermCorrections(originalText, fallbackRules);
    const lasaIdx = index?.lasaIndex || DEFAULT_LASA_INDEX;
    // Still honor hard LASA & negation safety invariant even in OFF mode!
    let safeText = originalText;
    const autoApplied = [];
    const lasaProtected = [];
    if (res.appliedCount > 0) {
      const matchedLower = new Set(res.applied.map((a) => a.from.replace(/\s+/g, ' ').toLowerCase()));
      const safeRules = fallbackRules.filter((r) => {
        if (violatesNegationGuard(r.from, r.to)) return false;
        if (isLasaProtected(r.from, r.to, lasaIdx)) {
          if (matchedLower.has(r.from.toLowerCase())) {
            lasaProtected.push({ from: r.from, to: r.to, reason: 'LASA_BLOCKED' });
          }
          return false;
        }
        return true;
      });
      const safeRes = applyTermCorrections(originalText, safeRules);
      safeText = safeRes.text;
      for (const a of safeRes.applied) {
        const key = a.from.replace(/\s+/g, ' ').toLowerCase();
        autoApplied.push({
          ...a,
          confidence: 1.0,
          stage: 'exact',
          packKey: personalKeySet.has(key) ? 'personal' : 'builtin',
        });
      }
    }
    const latencyMs = +((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0).toFixed(2);
    return {
      text: safeText,
      originalText,
      mode: 'OFF',
      primaryPack: index?.primaryPack || 'general-medicine',
      activePackKeys: index?.activePackKeys || ['general-medicine'],
      autoApplied,
      suggestions: [],
      lasaProtected,
      formularyApplied: [],
      formularySuggestions: [],
      appliedCount: autoApplied.length,
      latencyMs,
    };
  }

  // If caller passed runtime personalRules not already compiled into `index`, cheaply overlay Stage 1 exact rules
  let effectiveIndex = index;
  if (Array.isArray(options.personalRules) && options.personalRules.length > 0) {
    const normalizedPersonal = normalizePersonalRuleEntries(options.personalRules);
    const sig = JSON.stringify(normalizedPersonal);
    if (sig !== index.personalRulesSig) {
      const overlaidExact = mergeTermCorrectionsWithOptions(
        [index.exactRules || DEFAULT_TERM_CORRECTIONS, normalizedPersonal],
        { maxRules: MAX_SERVER_PACK_RULES }
      );
      const overlaidPackLookup = new Map(index.exactPackLookup || []);
      for (const pr of normalizedPersonal) {
        if (pr.to) overlaidPackLookup.set(pr.from.toLowerCase(), 'personal');
      }
      const { exactLookup, exactRegex } = compileExactLayer(overlaidExact, overlaidPackLookup);
      const overlaidCanonicalSet = new Set(index.exactCanonicalSet || []);
      for (const pr of normalizedPersonal) {
        if (pr.to) {
          const normTo = normalizeText(pr.to);
          if (normTo) overlaidCanonicalSet.add(normTo);
        }
      }
      effectiveIndex = {
        ...index,
        exactRules: overlaidExact,
        exactPackLookup: overlaidPackLookup,
        exactLookup,
        exactRegex,
        personalRulesSig: sig,
        exactCanonicalSet: overlaidCanonicalSet,
      };
    }
  }

  const autoApplyThreshold = Number(
    options.autoApplyThreshold ?? effectiveIndex.autoApplyThreshold ?? DEFAULT_AUTO_APPLY_THRESHOLD
  );
  const suggestThreshold = Number(
    options.suggestThreshold ?? effectiveIndex.suggestThreshold ?? DEFAULT_SUGGEST_THRESHOLD
  );
  const lasaIndex = effectiveIndex.lasaIndex || DEFAULT_LASA_INDEX;

  const autoApplied = [];
  const suggestions = [];
  const lasaProtected = [];
  const stage1ProtectedRanges = []; // character ranges in post-Stage-1 text

  // ---- STAGE 1: Exact Approved Phrase Rules (Single-Pass Longest-First + LASA/Negation Safety Guard) ----
  let stage1Text = originalText;
  if (effectiveIndex.exactRegex) {
    effectiveIndex.exactRegex.lastIndex = 0;
    const outParts = [];
    let lastPos = 0;
    let outLen = 0;
    let m;

    while ((m = effectiveIndex.exactRegex.exec(originalText)) !== null) {
      const matched = m[0];
      const key = matched.replace(/\s+/g, ' ').toLowerCase();
      const rule = effectiveIndex.exactLookup.get(key);
      if (!rule) continue;

      const prefix = originalText.slice(lastPos, m.index);
      outParts.push(prefix);
      outLen += prefix.length;

      const cased = matchReplacementCase(matched, rule.to);
      if (cased === matched) {
        outParts.push(matched);
        stage1ProtectedRanges.push([outLen, outLen + matched.length]);
        outLen += matched.length;
        lastPos = m.index + matched.length;
        continue;
      }

      if (violatesNegationGuard(matched, cased)) {
        outParts.push(matched);
        stage1ProtectedRanges.push([outLen, outLen + matched.length]);
        outLen += matched.length;
        lastPos = m.index + matched.length;
        continue;
      }

      if (isLasaProtected(matched, cased, lasaIndex)) {
        outParts.push(matched);
        const start = outLen;
        const end = outLen + matched.length;
        stage1ProtectedRanges.push([start, end]);
        lasaProtected.push({ from: matched, to: cased, reason: 'LASA_CLINICAL_CONTRAST' });
        suggestions.push({
          id: `sug-${suggestions.length + 1}`,
          from: matched,
          to: cased,
          confidence: 0.9,
          stage: 'exact-lasa-guard',
          lasaFlagged: true,
          reason: 'LASA safety guard: never silently overwritten',
          packKey: rule.packKey,
          start,
          end,
        });
        outLen = end;
        lastPos = m.index + matched.length;
        continue;
      }

      // Safe exact auto-apply!
      outParts.push(cased);
      const start = outLen;
      const end = outLen + cased.length;
      stage1ProtectedRanges.push([start, end]);
      autoApplied.push({
        from: matched,
        to: cased,
        confidence: 1.0,
        stage: 'exact',
        packKey: rule.packKey,
        start,
        end,
      });
      outLen = end;
      lastPos = m.index + matched.length;
    }

    if (lastPos > 0) {
      outParts.push(originalText.slice(lastPos));
      stage1Text = outParts.join('');
    }
  }

  // ---- STAGE 1B: Generalizable Clinical Pattern Normalizer (SpO2, S1 S2, BP, FDC slash/suffix, dosing units) ----
  const applyStage1bRegexPass = (regex, buildReplacement, stageName, { allowNegationStutter = false } = {}) => {
    const reps = [];
    let rm;
    regex.lastIndex = 0;
    while ((rm = regex.exec(stage1Text)) !== null) {
      const matched = rm[0];
      const replacement = buildReplacement(rm);
      const negSafe = allowNegationStutter ? true : !violatesNegationGuard(matched, replacement);
      if (replacement && replacement !== matched && negSafe) {
        reps.push({
          start: rm.index,
          end: rm.index + matched.length,
          from: matched,
          to: replacement,
        });
      }
    }
    if (reps.length === 0) return;
    const shiftOff = (origPos) => {
      let shift = 0;
      for (let r = 0; r < reps.length; r++) {
        const rep = reps[r];
        if (rep.end <= origPos) {
          shift += rep.to.length - (rep.end - rep.start);
        } else if (rep.start < origPos) {
          return rep.start + shift + rep.to.length;
        } else {
          break;
        }
      }
      return origPos + shift;
    };
    for (let r = 0; r < stage1ProtectedRanges.length; r++) {
      stage1ProtectedRanges[r][0] = shiftOff(stage1ProtectedRanges[r][0]);
      stage1ProtectedRanges[r][1] = shiftOff(stage1ProtectedRanges[r][1]);
    }
    for (const a of autoApplied) {
      if (typeof a.start === 'number' && typeof a.end === 'number') {
        a.start = shiftOff(a.start);
        a.end = shiftOff(a.end);
      }
    }
    for (const s of suggestions) {
      if (typeof s.start === 'number' && typeof s.end === 'number') {
        s.start = shiftOff(s.start);
        s.end = shiftOff(s.end);
      }
    }
    const parts = [];
    let cursor = 0;
    let delta = 0;
    for (const rep of reps) {
      parts.push(stage1Text.slice(cursor, rep.start));
      parts.push(rep.to);
      const newStart = rep.start + delta;
      const newEnd = newStart + rep.to.length;
      stage1ProtectedRanges.push([newStart, newEnd]);
      autoApplied.push({
        from: rep.from,
        to: rep.to,
        confidence: 0.99,
        stage: stageName,
        packKey: 'builtin',
        start: newStart,
        end: newEnd,
      });
      delta += rep.to.length - (rep.end - rep.start);
      cursor = rep.end;
    }
    parts.push(stage1Text.slice(cursor));
    stage1Text = parts.join('');
  };

  if (/s\s*\.?\s*[pb]\s*\.?\s*[o0]\s*\.?\s*2/i.test(stage1Text)) {
    applyStage1bRegexPass(
      /\b(s\s*\.?\s*[pb]\s*\.?\s*[o0]\s*\.?\s*2)\s*(100|[5-9]\d)\b/gi,
      (m) => `SpO2 ${m[2]}`,
      'regex-spo2'
    );
  }
  // Cardiac auscultation ("S1-S2 HERD", "S1, S2 herd", "S1S2 heard", "S1S2HRD", "S1S2H" -> "S1 S2 heard")
  if (/\bs\s*1[\s,-]*s\s*2/i.test(stage1Text)) {
    applyStage1bRegexPass(
      /\bS\s*1[\s,-]*S\s*2[\s,-]*(?:heard|herd|hrd|h)\b/gi,
      () => 'S1 S2 heard',
      'regex-auscultation'
    );
    applyStage1bRegexPass(/\bS1S2\b/gi, () => 'S1 S2', 'regex-auscultation');
  }
  // Blood pressure ratio ("BP136 over 86", "BP-142/88", "BP 142 over 88", "BP136/86" -> "BP 136/86")
  if (/\bbp[\s-]*\d/i.test(stage1Text)) {
    applyStage1bRegexPass(
      /\bBP[\s-]*(\d{2,3})\s*(?:over|\/)\s*(\d{2,3})\b/gi,
      (m) => `BP ${m[1]}/${m[2]}`,
      'regex-bp'
    );
  }
  // Spinal level mishearing ("L4 liter 5 disc", "L4-liter 5-disc" -> "L4-L5 disc", "T12 L1 disc" -> "T12-L1 disc")
  // Preserves each anatomical region letter cleanly so cross-region levels (e.g. T9 L1, T12 L1, L5 S1) are NEVER altered!
  if (/\b[CTLS]\d{1,2}[\s-]+(?:liter|el|[CTLS])[\s-]*\d{1,2}[\s-]+(?:disc|disk|vertebra|level)\b/i.test(stage1Text)) {
    applyStage1bRegexPass(
      /\bL([1-4])[\s-]+(?:liter|el)[\s-]*([2-5])[\s-]+(disc|disk|vertebra|level)\b/gi,
      (m) => (Number(m[2]) === Number(m[1]) + 1 ? `L${m[1]}-L${m[2]} ${m[3]}` : m[0]),
      'regex-spine-level'
    );
    applyStage1bRegexPass(
      /\b([CTLS])(\d{1,2})\s+([CTLS])(\d{1,2})(?=\s+(?:disc|disk|vertebra|level)\b)/gi,
      (m) => `${m[1].toUpperCase()}${m[2]}-${m[3].toUpperCase()}${m[4]}`,
      'regex-spine-level'
    );
  }
  // Immediate negation stutter deduplication ("no no nocturnal" / "no no no chest pain" -> "no ...") — preserves negation polarity!
  if (/\bno\s+no\b/i.test(stage1Text)) {
    applyStage1bRegexPass(/\b(no)(?:\s+no)+\b/gi, (m) => m[1], 'regex-stutter', { allowNegationStutter: true });
  }
  // Anatomical GI colon & biopsy phonetic repairs (runs AFTER dictationCommands so never becomes ":")
  if (/\b(?:ascending|transverse|descending|sigmoid)\s+column\b/i.test(stage1Text)) {
    applyStage1bRegexPass(
      /\b(ascending|transverse|descending|sigmoid)\s+column\b/gi,
      (m) => `${m[1]} colon`,
      'regex-gi-colon'
    );
  }
  if (/\b(?:biosee|biocy|biocee|biasy)\b/i.test(stage1Text)) {
    applyStage1bRegexPass(/\b(?:biosee|biocy|biocee|biasy)\b/gi, () => 'biopsy', 'regex-clinical-phonetic');
  }
  if (/\bcholethiasis\b/i.test(stage1Text)) {
    applyStage1bRegexPass(/\bcholethiasis\b/gi, () => 'cholelithiasis', 'regex-clinical-phonetic');
  }
  // Spoken homophone "to" before PLURAL clinical dosing units followed by frequency/route cues
  // ("Inhaler to puffs SOS" -> "2 puffs SOS", "nasal spray to sprays once daily" -> "2 sprays once daily")
  // Strictly blocks singular infinitive verbs ("started to drop", "unable to spray") and transition/allergy prose ("switch to tablets", "allergic to drops")!
  if (/\bto\s+(?:puffs|sprays|tablets|tabs|capsules|caps|drops)\s+(?:sos|bd|od|tds|qid|hs|prn|stat|once|twice|thrice|daily|at\s+(?:night|bedtime)|before|after|every|in\s+each|each\s+nostril)\b/i.test(stage1Text)) {
    const DOSE_TO_BLOCK_PRE_RE =
      /\b(?:switch(?:ed|ing)?|shift(?:ed|ing)?|convert(?:ed|ing)?|chang(?:e|ed|ing)|transition(?:ed|ing)?|allergic|allergy|sensitive|sensitivity|intoleran(?:t|ce)|refractory|resistant|response|responding|adverse|due|prior|compared|related|unable|able|from|began|started|starting|continues|continuing)\b/i;
    applyStage1bRegexPass(
      /\bto\s+(puffs|sprays|tablets|tabs|capsules|caps|drops)(?=\s+(?:sos|bd|od|tds|qid|hs|prn|stat|once|twice|thrice|daily|at\s+(?:night|bedtime)|before|after|every|in\s+each|each\s+nostril)\b)/gi,
      (m) => {
        const pre = stage1Text.slice(Math.max(0, m.index - 32), m.index);
        if (DOSE_TO_BLOCK_PRE_RE.test(pre)) return m[0];
        return `2 ${m[1].toLowerCase()}`;
      },
      'regex-dose-num'
    );
  }
  // Garbled puff homophones immediately between count ("2" / "to") and frequency ("2 FOX SOS", "2 POS SOS", "to Pops SOS" -> "2 puffs SOS")
  if (/\b(?:to|\d+)\s+(?:pofs|pox|fox|pos|pops)\s+(?:sos|bd|od|tds)\b/i.test(stage1Text)) {
    applyStage1bRegexPass(
      /\b(?:(to)|(\d+))\s+(?:pofs|pox|fox|pos|pops)\s+(SOS|BD|OD|TDS)\b/gi,
      (m) => `${m[1] ? '2' : m[2]} puffs ${m[3].toUpperCase()}`,
      'regex-dose-unit'
    );
  }
  // Attached 2-letter uppercase FDC suffix + dose digit before dosage form ("Montek LC1 Tablet" -> "Montek LC 1 tablet")
  if (/\b(?:LC|AB|AM|SP|XL|SR|CR|DT)[12]\s+(?:tablet|tab|cap|capsule)/i.test(stage1Text)) {
    applyStage1bRegexPass(
      /\b(LC|AB|AM|SP|XL|SR|CR|DT)([12])\s+(tablets?|tabs?|capsules?|caps?)\b/gi,
      (m) => `${m[1].toUpperCase()} ${m[2]} ${m[3].toLowerCase()}`,
      'regex-fdc-space'
    );
  }
  // FDC strength ratio ("50-500 twice", "50 x 500 twice", "50 by 500 twice" -> "50/500 twice")
  // Strictly requires dosing frequency (never bare "at apex"/"at rest"), plausible FDC strength values,
  // and blocks radiology dimensions ("mass 12 x 15") and vital/dose ranges ("Heart rate 70-80", "Take 5-10 daily")!
  if (/\b\d{1,3}\s*(?:x|by|-)\s*\d{2,4}\s+(?:once|twice|thrice|od|bd|tds|qid|hs|daily|at\s+(?:night|bedtime|breakfast|lunch|dinner))\b/i.test(stage1Text)) {
    const FDC_BLOCK_PRE_RE =
      /\b(?:mass|lesion|nodule|cyst|ulcer|size|measur(?:ing|es|ed)|dimension|heart\s+rate|pulse|hr|rr|bp|blood\s+pressure|glucose|sugar|hb|age|weight|height|walk(?:ing)?|take|for|between|from)\s*$/i;
    applyStage1bRegexPass(
      /\b(\d{1,3})\s*(x|by|-)\s*(\d{2,4})(?=\s+(?:once|twice|thrice|od|bd|tds|qid|hs|daily|at\s+(?:night|bedtime|breakfast|lunch|dinner))\b)/gi,
      (m) => {
        const a = Number(m[1]);
        const sep = m[2].toLowerCase();
        const b = Number(m[3]);
        const pre = stage1Text.slice(Math.max(0, m.index - 32), m.index);
        if (FDC_BLOCK_PRE_RE.test(pre)) return m[0];
        if (sep === '-' && a < b && b - a <= 30) return m[0];
        if (!(b >= 100 || (a >= 100 && b >= 25))) return m[0];
        return `${m[1]}/${m[3]}`;
      },
      'regex-fdc-ratio'
    );
  }
  // Clinical dosing unit spacing ("50m g" -> "50 mg", "10m l" -> "10 ml", "microgramms" -> "micrograms")
  if (/\bmicrogramms?\b/i.test(stage1Text)) {
    applyStage1bRegexPass(/\bmicrogramms\b/gi, () => 'micrograms', 'regex-unit');
  }
  if (/\b\d+(?:\.\d+)?\s*(?:m\s+g|m\s+l|m\s+c\s+g)\b/i.test(stage1Text)) {
    applyStage1bRegexPass(
      /\b(\d+(?:\.\d+)?)\s*m\s+g\b/gi,
      (m) => `${m[1]} mg`,
      'regex-unit'
    );
    applyStage1bRegexPass(
      /\b(\d+(?:\.\d+)?)\s*m\s+l\b/gi,
      (m) => `${m[1]} ml`,
      'regex-unit'
    );
    applyStage1bRegexPass(
      /\b(\d+(?:\.\d+)?)\s*m\s+c\s+g\b/gi,
      (m) => `${m[1]} mcg`,
      'regex-unit'
    );
  }

  // ---- STAGE 1C: Optional Context-Anchor Indian Drug Formulary Matcher ----
  const formularyApplied = [];
  const formularySuggestions = [];
  const activeFormularyMatcher =
    options.formularyMatcher && typeof options.formularyMatcher.matchText === 'function'
      ? options.formularyMatcher
      : effectiveIndex.formularyMatcher && typeof effectiveIndex.formularyMatcher.matchText === 'function'
        ? effectiveIndex.formularyMatcher
        : Array.isArray(options.formularyEntries) && options.formularyEntries.length > 0
          ? createFormularyMatcher(options.formularyEntries)
          : null;

  if (activeFormularyMatcher) {
    const fRes = activeFormularyMatcher.matchText(stage1Text, {
      specialty: options.specialty ?? null,
      autoApplyThreshold: options.formularyAutoApplyThreshold ?? 0.90,
      suggestThreshold: options.formularySuggestThreshold ?? 0.76,
    });
    if (fRes.applied.length > 0) {
      // Shift prior Stage 1 offsets using pre-replacement coordinates reconstructed from fRes.applied
      let cumDelta = 0;
      const origReps = fRes.applied.map((a) => {
        const origStart = a.start - cumDelta;
        const origEnd = origStart + a.from.length;
        const delta = a.to.length - a.from.length;
        cumDelta += delta;
        return { origStart, origEnd, delta };
      });
      const shiftFormOffset = (pos) => {
        let shift = 0;
        for (let r = 0; r < origReps.length; r++) {
          if (origReps[r].origEnd <= pos) shift += origReps[r].delta;
          else break;
        }
        return pos + shift;
      };
      for (let r = 0; r < stage1ProtectedRanges.length; r++) {
        stage1ProtectedRanges[r][0] = shiftFormOffset(stage1ProtectedRanges[r][0]);
        stage1ProtectedRanges[r][1] = shiftFormOffset(stage1ProtectedRanges[r][1]);
      }
      for (const a of autoApplied) {
        if (typeof a.start === 'number' && typeof a.end === 'number') {
          a.start = shiftFormOffset(a.start);
          a.end = shiftFormOffset(a.end);
        }
      }
      for (const s of suggestions) {
        if (typeof s.start === 'number' && typeof s.end === 'number') {
          s.start = shiftFormOffset(s.start);
          s.end = shiftFormOffset(s.end);
        }
      }

      stage1Text = fRes.text;
      for (const fa of fRes.applied) {
        stage1ProtectedRanges.push([fa.start, fa.end]);
        formularyApplied.push(fa);
        autoApplied.push({
          from: fa.from,
          to: fa.to,
          confidence: fa.score,
          stage: 'formulary',
          packKey: 'indian-formulary-v2',
          form: fa.form,
          generic: fa.generic,
          start: fa.start,
          end: fa.end,
        });
      }
    }

    for (const fsug of fRes.suggestions) {
      stage1ProtectedRanges.push([fsug.start, fsug.end]);
      formularySuggestions.push(fsug);
      const topCand = fsug.candidates?.[0];
      if (topCand) {
        const isLasa = Boolean(topCand.isLasa);
        if (isLasa) {
          lasaProtected.push({ from: fsug.from, to: topCand.brand, reason: 'FORMULARY_LASA_GUARD' });
        }
        suggestions.push({
          id: `sug-${suggestions.length + 1}`,
          from: fsug.from,
          to: topCand.brand,
          confidence: topCand.score,
          stage: 'formulary',
          lasaFlagged: isLasa,
          reason: isLasa
            ? 'ISMP LASA drug pair: review before applying'
            : 'Indian formulary brand suggestion',
          packKey: 'indian-formulary-v2',
          candidates: fsug.candidates,
          start: fsug.start,
          end: fsug.end,
        });
      }
    }
  }

  // ---- STAGE 2 + STAGE 3: SymSpell + Metaphone Phonetic Fuzzy Matcher + LASA Guard ----
  if (effectiveIndex.canonicalEntries.length === 0) {
    const latencyMs = +((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0).toFixed(2);
    return {
      text: stage1Text,
      originalText,
      mode,
      primaryPack: effectiveIndex.primaryPack,
      activePackKeys: effectiveIndex.activePackKeys,
      autoApplied,
      suggestions,
      lasaProtected,
      formularyApplied,
      formularySuggestions,
      appliedCount: autoApplied.length,
      latencyMs,
    };
  }

  const tokens = tokenizeWithSpans(stage1Text);
  if (tokens.length === 0) {
    const latencyMs = +((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0).toFixed(2);
    return {
      text: stage1Text,
      originalText,
      mode,
      primaryPack: effectiveIndex.primaryPack,
      activePackKeys: effectiveIndex.activePackKeys,
      autoApplied,
      suggestions,
      lasaProtected,
      formularyApplied,
      formularySuggestions,
      appliedCount: autoApplied.length,
      latencyMs,
    };
  }

  // Precompute extra context hints if passed explicitly by caller
  const extraCtxSet = new Set();
  if (Array.isArray(options.extraContextWords)) {
    for (const w of options.extraContextWords) {
      const wn = normalizeText(w);
      if (wn) extraCtxSet.add(wn);
    }
  }

  // Build sentence-scoped local context window (+/- 5 tokens without crossing . ! ? \n)
  const buildLocalContextSet = (startTokIdx, endTokIdx) => {
    const ctx = new Set(extraCtxSet);
    for (let left = startTokIdx - 1; left >= Math.max(0, startTokIdx - 5); left--) {
      const between = stage1Text.slice(tokens[left].end, tokens[left + 1].start);
      if (/[.!?\n]/.test(between)) break;
      ctx.add(tokens[left].lower);
    }
    for (let right = endTokIdx + 1; right <= Math.min(tokens.length - 1, endTokIdx + 5); right++) {
      const between = stage1Text.slice(tokens[right - 1].end, tokens[right].start);
      if (/[.!?\n]/.test(between)) break;
      ctx.add(tokens[right].lower);
    }
    return ctx;
  };

  const overlapsStage1 = (start, end) => {
    for (let i = 0; i < stage1ProtectedRanges.length; i++) {
      const [ps, pe] = stage1ProtectedRanges[i];
      if (start < pe && end > ps) return true;
    }
    return false;
  };

  const claimedTokens = new Uint8Array(tokens.length);
  const fuzzyReplacements = []; // { start, end, from, to, confidence, packKey }

  for (let spanLen = 3; spanLen >= 1; spanLen--) {
    if (tokens.length < spanLen) continue;
    for (let i = 0; i <= tokens.length - spanLen; i++) {
      // Skip if any token in span is already claimed
      let alreadyClaimed = false;
      for (let k = 0; k < spanLen; k++) {
        if (claimedTokens[i + k]) {
          alreadyClaimed = true;
          break;
        }
      }
      if (alreadyClaimed) continue;

      const firstTok = tokens[i];
      const lastTok = tokens[i + spanLen - 1];
      const start = firstTok.start;
      const end = lastTok.end;
      if (overlapsStage1(start, end)) continue;

      // Ensure multi-word spans don't bridge across sentence punctuation (.,;!?:\n)
      if (spanLen > 1) {
        const rawBetween = stage1Text.slice(start, end);
        if (/[.,;:!?\n()[\]]/.test(rawBetween)) continue;
      }

      const rawSpan = stage1Text.slice(start, end);
      if (/\d/.test(rawSpan)) continue;

      const spanNorm = normalizeText(rawSpan);
      if (!spanNorm || spanNorm.length < 4) continue;
      if (spanLen > 1 && COMMON_TWO_WORD_PHRASES.has(spanNorm)) continue;
      if (
        spanLen === 3 &&
        (COMMON_TWO_WORD_PHRASES.has(`${tokens[i].lower} ${tokens[i + 1].lower}`) ||
          COMMON_TWO_WORD_PHRASES.has(`${tokens[i + 1].lower} ${tokens[i + 2].lower}`))
      ) {
        continue;
      }
      if (effectiveIndex.exactCanonicalSet.has(spanNorm)) continue;

      if (spanLen === 1) {
        if (COMMON_ENGLISH_WORDS.has(spanNorm) || NEGATION_TOKENS.has(spanNorm)) continue;
      } else {
        // Multi-word span: skip if every constituent word is common English/negation unless compound joins them
        let hasNeg = false;
        let allCommon = true;
        for (let k = 0; k < spanLen; k++) {
          const w = tokens[i + k].lower;
          if (NEGATION_TOKENS.has(w)) hasNeg = true;
          if (!COMMON_ENGLISH_WORDS.has(w) && !effectiveIndex.exactCanonicalSet.has(w)) allCommon = false;
        }
        if (hasNeg) continue;
        // Skip multi-word spans composed purely of common English words unless compactly matching a single canonical word
        const spanCompactCheck = compactAlpha(spanNorm);
        if (allCommon && !effectiveIndex.exactCanonicalSet.has(spanCompactCheck)) continue;
      }

      const spanCompact = compactAlpha(spanNorm);
      if (spanCompact.length < 4) continue;
      const spanPhonetic = phoneticKey(spanNorm);

      const candIndices = collectSymSpellCandidates(effectiveIndex, spanNorm, spanCompact, spanPhonetic);
      if (candIndices.length === 0) continue;

      const localCtxSet = buildLocalContextSet(i, i + spanLen - 1);
      let best1 = null;
      let best2Score = 0;

      for (let c = 0; c < candIndices.length; c++) {
        const entry = effectiveIndex.canonicalEntries[candIndices[c]];
        if (entry.norm === spanNorm) continue;

        // Avoid stretching a single short word into a 3-word phrase or vice versa
        if (spanLen === 1 && entry.wordCount > 1 && Math.abs(spanCompact.length - entry.compact.length) > 3) {
          continue;
        }
        if (spanLen > 1 && entry.wordCount === 1) {
          // Multi-word span -> single-word compound only if compact strings are genuinely close
          if (Math.abs(spanCompact.length - entry.compact.length) > 2) continue;
        }

        const rawEditSim = fastEditSimilarity(spanNorm, entry.norm);
        const compactEditSim =
          spanLen > 1 || entry.wordCount > 1 ? fastEditSimilarity(spanCompact, entry.compact) * 0.98 : 0;
        const editSim = rawEditSim >= compactEditSim ? rawEditSim : compactEditSim;
        if (editSim < 0.52) continue;

        const phoneticSim =
          spanPhonetic && entry.phonetic ? fastEditSimilarity(spanPhonetic, entry.phonetic) : 0;
        if (phoneticSim < 0.65) continue;

        // Context bonus: clinical co-occurrence hit (within same sentence) > primary specialty pack > general pack
        let contextBonus = 0.50;
        let hasContextHit = false;
        if (entry.contextHints.size > 0) {
          for (const hint of entry.contextHints) {
            if (localCtxSet.has(hint)) {
              hasContextHit = true;
              break;
            }
          }
        }
        if (hasContextHit) {
          contextBonus = 1.0;
        } else if (entry.isPrimaryPack && entry.packKey !== 'general-medicine') {
          contextBonus = 0.68;
        }

        let score = +(0.50 * phoneticSim + 0.35 * editSim + 0.15 * contextBonus).toFixed(4);
        if (
          (spanLen === 2 || spanLen === 3) &&
          spanCompact.length >= 6 &&
          !COMMON_ENGLISH_WORDS.has(entry.norm) &&
          !COMMON_ENGLISH_COMPOUNDS.has(entry.norm) &&
          Math.abs(spanCompact.length - entry.compact.length) <= 1
        ) {
          if (spanCompact === entry.compact) {
            score = Math.max(score, 0.96);
          } else if (
            entry.compact.length >= 8 &&
            phoneticSim >= 0.80 &&
            boundedLevenshtein(spanCompact, entry.compact, 1) <= 1
          ) {
            score = Math.max(score, 0.93);
          }
        }
        if (score < suggestThreshold) continue;

        if (!best1 || score > best1.score) {
          if (best1 && best1.entry.norm !== entry.norm) {
            best2Score = Math.max(best2Score, best1.score);
          }
          best1 = { entry, score, phoneticSim, editSim, contextBonus, hasContextHit };
        } else if (entry.norm !== best1.entry.norm && score > best2Score) {
          best2Score = score;
        }
      }

      if (!best1) continue;

      const casedReplacement = matchReplacementCase(rawSpan, best1.entry.term);
      if (casedReplacement === rawSpan) continue;
      if (violatesNegationGuard(rawSpan, casedReplacement)) continue;

      const lasaBlocked = isLasaProtected(rawSpan, casedReplacement, lasaIndex);
      const scoreGap = best1.score - best2Score;
      const canAutoApply =
        !lasaBlocked &&
        best1.score >= autoApplyThreshold &&
        (best2Score === 0 || scoreGap >= UNAMBIGUOUS_GAP_THRESHOLD);

      if (canAutoApply) {
        for (let k = 0; k < spanLen; k++) claimedTokens[i + k] = 1;
        fuzzyReplacements.push({
          start,
          end,
          from: rawSpan,
          to: casedReplacement,
          confidence: best1.score,
          packKey: best1.entry.packKey,
        });
      } else {
        for (let k = 0; k < spanLen; k++) claimedTokens[i + k] = 1;
        if (lasaBlocked) {
          lasaProtected.push({ from: rawSpan, to: casedReplacement, reason: 'LASA_CLINICAL_CONTRAST' });
        }
        suggestions.push({
          id: `sug-${suggestions.length + 1}`,
          from: rawSpan,
          to: casedReplacement,
          confidence: best1.score,
          stage: 'fuzzy',
          lasaFlagged: lasaBlocked,
          reason: lasaBlocked
            ? 'LASA safety guard: review before applying'
            : best1.score >= autoApplyThreshold
              ? 'Ambiguous close candidates — confirm suggestion'
              : 'Medium-confidence medical term suggestion',
          packKey: best1.entry.packKey,
          start,
          end,
        });
      }
    }
  }

  // Apply Stage 2 auto-applied replacements cleanly left-to-right
  let finalText = stage1Text;
  if (fuzzyReplacements.length > 0) {
    fuzzyReplacements.sort((a, b) => a.start - b.start);
    const shiftOffset = (origPos) => {
      let shift = 0;
      for (let i = 0; i < fuzzyReplacements.length; i++) {
        const rep = fuzzyReplacements[i];
        if (rep.end <= origPos) {
          shift += rep.to.length - (rep.end - rep.start);
        } else {
          break;
        }
      }
      return origPos + shift;
    };

    // Shift existing Stage 1 autoApplied and all suggestion offsets cleanly from original stage1Text coordinates
    for (const a of autoApplied) {
      if (typeof a.start === 'number' && typeof a.end === 'number') {
        a.start = shiftOffset(a.start);
        a.end = shiftOffset(a.end);
      }
    }
    for (const s of suggestions) {
      if (typeof s.start === 'number' && typeof s.end === 'number') {
        s.start = shiftOffset(s.start);
        s.end = shiftOffset(s.end);
      }
    }
    for (const fa of formularyApplied) {
      if (typeof fa.start === 'number' && typeof fa.end === 'number') {
        fa.start = shiftOffset(fa.start);
        fa.end = shiftOffset(fa.end);
      }
    }
    for (const fsug of formularySuggestions) {
      if (typeof fsug.start === 'number' && typeof fsug.end === 'number') {
        fsug.start = shiftOffset(fsug.start);
        fsug.end = shiftOffset(fsug.end);
      }
    }

    const parts = [];
    let cursor = 0;
    let delta = 0;

    for (const rep of fuzzyReplacements) {
      parts.push(stage1Text.slice(cursor, rep.start));
      parts.push(rep.to);
      const newStart = rep.start + delta;
      const newEnd = newStart + rep.to.length;
      autoApplied.push({
        from: rep.from,
        to: rep.to,
        confidence: rep.confidence,
        stage: 'fuzzy',
        packKey: rep.packKey,
        start: newStart,
        end: newEnd,
      });
      delta += rep.to.length - (rep.end - rep.start);
      cursor = rep.end;
    }
    parts.push(stage1Text.slice(cursor));
    finalText = parts.join('');
  }

  const latencyMs = +((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0).toFixed(2);
  return {
    text: finalText,
    originalText,
    mode,
    primaryPack: effectiveIndex.primaryPack,
    activePackKeys: effectiveIndex.activePackKeys,
    autoApplied,
    suggestions,
    lasaProtected,
    formularyApplied,
    formularySuggestions,
    appliedCount: autoApplied.length,
    latencyMs,
  };
}

/**
 * High-level local transcript refiner supporting roaming per-doctor `personalRules`
 * and optional v2.0 Indian Drug Formulary matching (`formularyMatcher` / `formularyEntries`)
 * with strict precedence:
 *   Personal Rules > User Local > Managed Policy > Hospital IT Specialty Packs > Built-in Rules
 * while preserving ISMP LASA and clinical negation safety guards across all modes.
 */
export function refineTranscriptLocally(rawText, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const personalRules = Array.isArray(opts.personalRules) ? opts.personalRules : [];

  let index = opts.index || null;
  if (!index) {
    index = buildTerminologyIndex(opts.bundle || null, {
      activePackKeys: opts.activePackKeys || null,
      primaryPack: opts.primaryPack || null,
      policyTermCorrections: opts.policyTermCorrections || [],
      userTermCorrections: opts.userTermCorrections || [],
      personalRules,
      formularyMatcher: opts.formularyMatcher || null,
      formularyEntries: opts.formularyEntries || null,
    });
  }

  return runTerminologyEngine(rawText, index, {
    mode: opts.mode || index.mode || 'LOCAL_PACKS',
    personalRules,
    fallbackExactRules: opts.fallbackExactRules,
    autoApplyThreshold: opts.autoApplyThreshold,
    suggestThreshold: opts.suggestThreshold,
    extraContextWords: opts.extraContextWords,
    formularyMatcher: opts.formularyMatcher || null,
    formularyEntries: opts.formularyEntries || null,
    specialty: opts.specialty ?? null,
    formularyAutoApplyThreshold: opts.formularyAutoApplyThreshold,
    formularySuggestThreshold: opts.formularySuggestThreshold,
  });
}

export const refineText = refineTranscriptLocally;

export function apply(rawText, indexOrOptions = {}, maybeOptions = {}) {
  if (indexOrOptions && typeof indexOrOptions === 'object' && 'exactLookup' in indexOrOptions) {
    return runTerminologyEngine(rawText, indexOrOptions, maybeOptions);
  }
  return refineTranscriptLocally(rawText, indexOrOptions);
}
