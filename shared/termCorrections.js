/**
 * Medical & Radiology Term Corrections + Whisper Vocabulary Prompt Builder
 * Pure ESM — zero dependencies, runs in browser extension, backend, and Node unit tests.
 *
 * Precedence order when merging lists (later wins for same normalized `from` phrase):
 *   1. Built-in starter radiology/medical list (DEFAULT_TERM_CORRECTIONS)
 *   2. Optional central list synced from hospital backend (/api/v1/terms)
 *   3. IT managed policy list (storage.managed.termCorrections)
 *   4. Workstation/user overrides in Options page
 */

export const MAX_TERM_CORRECTIONS = 500;
export const MAX_TERM_LENGTH = 120;
export const MAX_PERSONAL_PROMPT_TERMS = 30;

// Compactly encoded starter radiology/medical/Indian-English term corrections (expanded to frozen {from, to} array)
const RAW_DEFAULT_TERMS =
  'plural effusion>pleural effusion|plural effusions>pleural effusions|new mo thorax>pneumothorax|new mot thorax>pneumothorax|new me thorax>pneumothorax|pneumo thorax>pneumothorax|new mothorax>pneumothorax|new methorax>pneumothorax|hydro pneumothorax>hydropneumothorax|at electasis>atelectasis|atelectaces>atelectasis|cardio megaly>cardiomegaly|cardio megali>cardiomegaly|guardio megali>cardiomegaly|cardiac saluette>cardiac silhouette|costo phrenic>costophrenic|cost of phrenic>costophrenic|cost of frenic>costophrenic|cost of frantic>costophrenic|cost of friendic>costophrenic|media stinal>mediastinal|media spinal>mediastinal|medius final>mediastinal|by lateral>bilateral|thy lateral>bilateral|chaste exery>chest X-ray|chest ex ray>chest X-ray|chaste x-ray>chest X-ray|chaste x ray>chest X-ray|chas x-ray>chest X-ray|chase x-ray>chest X-ray|chased x-ray>chest X-ray|chase x ray>chest X-ray|chased x ray>chest X-ray|lumbus spine>lumbar spine|feral edema>pedal edema|federal edema>pedal edema|petal edema>pedal edema|no milina>no melena|no melina>no melena|orcaponia>orthopnea|post-fecei>Post PCI|post-vci>Post PCI|chloral effusion>pleural effusion|cholelethiasis>cholelithiasis|orthoponia>orthopnea|orthopunia>orthopnea|acutatitis>acute otitis|acutotitis>acute otitis|no mummers>no murmurs|no-memors>no murmurs|no memors>no murmurs|bilateral ranchi>bilateral rhonchi|bilateral ronchi>bilateral rhonchi|bilateral raunchy>bilateral rhonchi|rotocaps>Rotacaps|rotor caps>Rotacaps|rispules>Respules|peri hilar>perihilar|para tracheal>paratracheal|bronchi ectasis>bronchiectasis|empha sema>emphysema|new monia>pneumonia|inter stitial>interstitial|hepato megaly>hepatomegaly|spleno megaly>splenomegaly|chole lithiasis>cholelithiasis|hydro nephrosis>hydronephrosis|retro peritoneal>retroperitoneal|sub arachnoid>subarachnoid|sub dural>subdural|lymph adenopathy>lymphadenopathy|calci fication>calcification|osteo fight>osteophyte|osteo fights>osteophytes|spondy losis>spondylosis|meta stasis>metastasis|meta stases>metastases|as a thermicin>Azithromycin|is a thermise in>Azithromycin|is a thromisin>Azithromycin|is a thromycin>Azithromycin|pantoprasal>Pantoprazole|panto prazole>Pantoprazole|para cetamol>Paracetamol|paracede in all>Paracetamol|met formin>Metformin|met form in>Metformin|metform in>Metformin|amlo dipine>Amlodipine|and loadapine>Amlodipine|emloaded pin>Amlodipine|milegrams>milligrams|miligrams>milligrams|a torvostat in>Atorvastatin|atorva statin>Atorvastatin|thioroid profil>Thyroid Profile|thyroid profil>Thyroid Profile|spo 2>SpO2|s1s2h>S1 S2 heard|s1 s2 h>S1 S2 heard|s 1 s 2 h>S1 S2 heard|as one has 200>S1 S2|guard you vascular>cardiovascular|guardio vascular>cardiovascular|just extra be a view>chest X-ray PA view|chest extra pa view>chest X-ray PA view|chest x-ray be a view>chest X-ray PA view|absolute use in our full count>absolute eosinophil count|absolute use in a fill count>absolute eosinophil count|toutal s i g e>total serum IgE|total s i g e>total serum IgE|total serum i g e>total serum IgE|prince mouthorily>rinse mouth thoroughly|rinse mouth orily>rinse mouth thoroughly|elegic rhinitis>allergic rhinitis|elergic rhinitis>allergic rhinitis|rhota caps>Rotacaps|rota caps>Rotacaps|as so as>SOS|nasal\'s prey>nasal spray|nasals prey>nasal spray|broncho dialator>bronchodilator|broncho dilator>bronchodilator|nebu lization>nebulization|ronkai>rhonchi|creptations>crepitations|use in ophelia>eosinophilia|hb a 1 c>HbA1c|h b a 1 c>HbA1c|echo cardiogram>echocardiogram|electro cardiogram>electrocardiogram|ultra sonography>ultrasonography';

export const DEFAULT_TERM_CORRECTIONS = Object.freeze(
  RAW_DEFAULT_TERMS.split('|').map((pair) => {
    const idx = pair.indexOf('>');
    return { from: pair.slice(0, idx), to: pair.slice(idx + 1) };
  })
);

function cleanPhrase(raw) {
  return String(raw ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_TERM_LENGTH);
}

/**
 * Normalizes array of `{ from, to }`, plain object `{ from: to }`, or multiline text
 * (`from => to` / `from -> to` / `from = to`) into a validated array of `{ from, to }`.
 * An empty `to` string is allowed when `allowDisable=true` (used to suppress an inherited default).
 */
export function normalizeTermCorrectionList(input, { allowDisable = false, maxRules = MAX_TERM_CORRECTIONS } = {}) {
  if (!input) return [];
  if (typeof input === 'string') {
    return parseTermCorrectionsText(input, { allowDisable, maxRules });
  }

  const limit =
    Number.isFinite(Number(maxRules)) && Number(maxRules) > 0
      ? Math.floor(Number(maxRules))
      : MAX_TERM_CORRECTIONS;

  const rawEntries = [];
  if (Array.isArray(input)) {
    for (const item of input) {
      if (item && typeof item === 'object') {
        rawEntries.push([
          item.from ?? item.from_phrase ?? item.spoken ?? item.pattern,
          item.to ?? item.to_phrase ?? item.replacement ?? item.value,
        ]);
      }
    }
  } else if (typeof input === 'object') {
    for (const [k, v] of Object.entries(input)) {
      rawEntries.push([k, v]);
    }
  }

  const out = [];
  const seen = new Map();
  for (const [rawFrom, rawTo] of rawEntries) {
    const from = cleanPhrase(rawFrom);
    const to = cleanPhrase(rawTo);
    if (!from) continue;
    if (!to && !allowDisable) continue;
    const key = from.toLowerCase();
    if (seen.has(key)) {
      out[seen.get(key)] = { from, to };
    } else if (out.length < limit) {
      seen.set(key, out.length);
      out.push({ from, to });
    }
  }
  return out;
}

/**
 * Parses multiline user-edited correction rules.
 * Supports `spoken phrase => replacement`, `spoken -> replacement`, or `spoken = replacement`.
 * Blank lines and `#` comments are ignored.
 */
export function parseTermCorrectionsText(text, { allowDisable = false, maxRules = MAX_TERM_CORRECTIONS } = {}) {
  const lines = String(text ?? '').split(/\r?\n/);
  const items = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) continue;
    const m = /^(.+?)\s*(?:=>|->|→|=)\s*(.*)$/.exec(line);
    if (!m) continue;
    items.push({ from: m[1], to: m[2] });
  }
  return normalizeTermCorrectionList(items, { allowDisable, maxRules });
}

export function formatTermCorrectionsText(list) {
  return normalizeTermCorrectionList(list)
    .map((item) => `${item.from} => ${item.to}`)
    .join('\n');
}

/**
 * Merges multiple layers of term corrections in ascending priority order with configurable rule cap.
 * Passing `{ from: '...', to: '' }` in a higher layer disables an inherited entry.
 */
export function mergeTermCorrectionsWithOptions(layers = [], { maxRules = MAX_TERM_CORRECTIONS } = {}) {
  const limit =
    Number.isFinite(Number(maxRules)) && Number(maxRules) > 0
      ? Math.floor(Number(maxRules))
      : MAX_TERM_CORRECTIONS;
  const layerList = Array.isArray(layers) ? layers : [];
  const map = new Map();
  for (const layer of layerList) {
    if (!layer) continue;
    const entries = normalizeTermCorrectionList(layer, { allowDisable: true, maxRules: limit });
    for (const entry of entries) {
      const key = entry.from.toLowerCase();
      if (!entry.to) {
        map.delete(key);
      } else {
        map.set(key, { from: entry.from, to: entry.to });
      }
      if (map.size > limit) {
        const firstKey = map.keys().next().value;
        if (firstKey !== undefined) map.delete(firstKey);
      }
    }
  }
  return Array.from(map.values());
}

/**
 * Merges multiple layers of term corrections in ascending priority order.
 * Passing `{ from: '...', to: '' }` in a higher layer disables an inherited entry.
 */
export function mergeTermCorrections(...layers) {
  return mergeTermCorrectionsWithOptions(layers, { maxRules: MAX_TERM_CORRECTIONS });
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasExplicitInternalCasing(str) {
  // Preserve explicit medical casing like SpO2, HbA1c, CT, MRI, Azithromycin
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

/**
 * Applies term corrections to a transcript string using longest-first, case-insensitive
 * whole-word/phrase matching (so multi-word rules take precedence over shorter substrings).
 */
export function applyTermCorrections(text, list = DEFAULT_TERM_CORRECTIONS) {
  const input = String(text ?? '');
  if (!input) {
    return { text: '', appliedCount: 0, applied: [] };
  }

  const normalized = normalizeTermCorrectionList(list);
  if (normalized.length === 0) {
    return { text: input, appliedCount: 0, applied: [] };
  }

  // Sort longest `from` phrases first so "plural effusions" matches before "plural effusion"
  const sorted = [...normalized].sort((a, b) => b.from.length - a.from.length);
  const lookup = new Map(sorted.map((item) => [item.from.toLowerCase(), item.to]));

  // Build single combined regex so replacements are never re-matched recursively
  const alternations = sorted
    .map((item) => {
      const tokens = item.from.split(/\s+/).map(escapeRegExp);
      return tokens.join('\\s+');
    })
    .join('|');

  // Word-ish boundary: not preceded/followed by ASCII letter or digit
  const regex = new RegExp(`(?<![A-Za-z0-9])(?:${alternations})(?![A-Za-z0-9])`, 'gi');

  let appliedCount = 0;
  const applied = [];

  const result = input.replace(regex, (matched) => {
    const key = matched.replace(/\s+/g, ' ').toLowerCase();
    const target = lookup.get(key);
    if (!target) return matched;
    const cased = matchReplacementCase(matched, target);
    if (cased !== matched) {
      appliedCount++;
      applied.push({ from: matched, to: cased });
    }
    return cased;
  });

  return { text: result, appliedCount, applied };
}

/**
 * Extracts up to `maxTerms` (default 30) unique personal target terms from an array of
 * `{ from, to }` / `{ from_phrase, to_phrase }` rules, plain string terms, or multiline text.
 */
export function extractPersonalPromptTerms(personalInput, maxTerms = MAX_PERSONAL_PROMPT_TERMS) {
  const cap =
    Number.isFinite(Number(maxTerms)) && Number(maxTerms) > 0
      ? Math.min(MAX_PERSONAL_PROMPT_TERMS, Math.floor(Number(maxTerms)))
      : MAX_PERSONAL_PROMPT_TERMS;
  if (!personalInput) return [];

  const candidates = [];
  if (typeof personalInput === 'string') {
    for (const item of parseTermCorrectionsText(personalInput, { maxRules: MAX_TERM_CORRECTIONS })) {
      candidates.push(item.to);
    }
  } else if (Array.isArray(personalInput)) {
    for (const item of personalInput) {
      if (typeof item === 'string') {
        const clean = cleanPhrase(item);
        if (clean) candidates.push(clean);
      } else if (item && typeof item === 'object') {
        const clean = cleanPhrase(
          item.to ?? item.to_phrase ?? item.replacement ?? item.value ?? item.term ?? ''
        );
        if (clean) candidates.push(clean);
      }
    }
  } else if (typeof personalInput === 'object') {
    for (const v of Object.values(personalInput)) {
      const clean = cleanPhrase(v);
      if (clean) candidates.push(clean);
    }
  }

  const out = [];
  const seen = new Set();
  for (const term of candidates) {
    const k = term.toLowerCase();
    if (!seen.has(k)) {
      seen.add(k);
      out.push(term);
      if (out.length >= cap) break;
    }
  }
  return out;
}

/**
 * Builds a concise Whisper initial prompt string biased toward radiology/clinical vocabulary
 * from the active term-correction list (capped strictly to stay well inside Whisper's decoder budget).
 * Supports optional `{ personalTerms, personalRules }` to prepend up to 30 unique personal target
 * words at the front of the prompt budget.
 */
export function buildWhisperVocabularyPrompt(
  list = DEFAULT_TERM_CORRECTIONS,
  maxCharsOrOptions = 320,
  optionsArg = {}
) {
  let effectiveList = list;
  let maxChars = 320;
  let opts = optionsArg && typeof optionsArg === 'object' ? optionsArg : {};

  // Support options passed as 1st arg: buildWhisperVocabularyPrompt({ list, maxChars, personalRules, personalTerms })
  if (
    list &&
    typeof list === 'object' &&
    !Array.isArray(list) &&
    ('personalRules' in list || 'personalTerms' in list || 'maxChars' in list || 'list' in list)
  ) {
    opts = list;
    effectiveList = list.list ?? DEFAULT_TERM_CORRECTIONS;
    if (typeof list.maxChars === 'number' && Number.isFinite(list.maxChars)) {
      maxChars = list.maxChars;
    }
  } else if (maxCharsOrOptions && typeof maxCharsOrOptions === 'object') {
    opts = maxCharsOrOptions;
    if (typeof maxCharsOrOptions.maxChars === 'number' && Number.isFinite(maxCharsOrOptions.maxChars)) {
      maxChars = maxCharsOrOptions.maxChars;
    }
  } else if (typeof maxCharsOrOptions === 'number' && Number.isFinite(maxCharsOrOptions)) {
    maxChars = maxCharsOrOptions;
  }

  const personalRaw = [];
  if (Array.isArray(opts.personalTerms)) personalRaw.push(...opts.personalTerms);
  if (Array.isArray(opts.personalRules)) personalRaw.push(...opts.personalRules);
  else if (typeof opts.personalRules === 'string') {
    personalRaw.push(...parseTermCorrectionsText(opts.personalRules));
  }
  const personalTargets = extractPersonalPromptTerms(personalRaw, MAX_PERSONAL_PROMPT_TERMS);

  const normalized = normalizeTermCorrectionList(effectiveList);
  const uniqueTargets = [];
  const seen = new Set();

  // Prepend up to 30 unique personal target words at the front of the prompt budget
  for (const term of personalTargets) {
    const k = term.toLowerCase();
    if (!seen.has(k)) {
      seen.add(k);
      uniqueTargets.push(term);
    }
  }

  for (const item of normalized) {
    const k = item.to.toLowerCase();
    if (!seen.has(k)) {
      seen.add(k);
      uniqueTargets.push(item.to);
    }
  }

  const prefix = 'Clinical and radiology dictation: ';
  let prompt = prefix;
  for (const term of uniqueTargets) {
    const sep = prompt.length === prefix.length ? '' : ', ';
    if (prompt.length + sep.length + term.length + 1 > maxChars) break;
    prompt += sep + term;
  }

  if (prompt === prefix) {
    return 'Clinical and radiology dictation: findings, impression, pleural effusion, pneumothorax, cardiomegaly.';
  }
  return `${prompt}.`;
}
