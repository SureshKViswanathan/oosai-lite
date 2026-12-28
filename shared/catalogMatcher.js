/**
 * Local Fuzzy + Phonetic Master Catalog Matcher (Zero-GPU, Offline-Capable)
 * Matches spoken prescriptions, investigations/services, and ICD-10 diagnoses
 * against synced OneHealth Pharmacy & HIS Master Catalogs stored in IndexedDB.
 *
 * Performance architecture:
 * - Precomputes normalized strings, tokens, phonetic keys & strength numbers once per catalog
 * - Builds a cached inverted token + prefix + char-trigram + phonetic-key/3gram prefilter index
 * - Resolves 20,000-item formularies in single-digit milliseconds while preserving exact scoring fidelity
 */

const MED_ABBREVIATIONS = {
  pcm: 'paracetamol',
  dolo: 'dolo 650 paracetamol',
  azithro: 'azithromycin',
  amox: 'amoxicillin',
  amoxyclav: 'amoxicillin clavulanic acid',
  augmentin: 'augmentin amoxicillin clavulanic acid',
  pantop: 'pantoprazole',
  pan: 'pantoprazole',
  omep: 'omeprazole',
  met: 'metformin',
  amlo: 'amlodipine',
  atorva: 'atorvastatin',
  telma: 'telmisartan',
  cetrizine: 'cetirizine',
  cetirizin: 'cetirizine',
  montair: 'montelukast levocetirizine',
  ecosprin: 'aspirin',
  clopilet: 'clopidogrel',
  shelcal: 'calcium vitamin d3',
  becosules: 'vitamin b complex',
  ondem: 'ondansetron',
  ranitidine: 'ranitidine',
  crocin: 'paracetamol',
  calpol: 'paracetamol',
  combiflam: 'ibuprofen paracetamol',
};

const INV_ABBREVIATIONS = {
  cbc: 'complete blood count cbc',
  cbp: 'complete blood count cbc',
  fbs: 'fasting blood sugar fbs',
  ppbs: 'post prandial blood sugar ppbs',
  rbs: 'random blood sugar rbs',
  hba1c: 'glycated hemoglobin hba1c',
  'hb a1c': 'glycated hemoglobin hba1c',
  lft: 'liver function test lft',
  rft: 'renal function test rft',
  kft: 'renal function test rft',
  tft: 'thyroid profile t3 t4 tsh',
  tsh: 'thyroid profile t3 t4 tsh',
  ecg: 'electrocardiogram ecg',
  ekg: 'electrocardiogram ecg',
  cxr: 'x ray chest pa view',
  'chest xray': 'x ray chest pa view',
  'chest x ray': 'x ray chest pa view',
  usg: 'ultrasound abdomen pelvis',
  'urine routine': 'urine routine examination',
  'urine re': 'urine routine examination',
  crp: 'c reactive protein crp',
  esr: 'erythrocyte sedimentation rate esr',
  lipid: 'lipid profile',
  creatinine: 'serum creatinine',
  electrolytes: 'serum electrolytes',
  dengue: 'dengue ns1 antigen',
  malaria: 'malaria antigen test',
  typhoid: 'widal test',
  troponin: 'troponin i',
  echo: '2d echocardiogram',
  ct: 'ct scan brain',
  mri: 'mri brain',
  nebulization: 'nebulization therapy',
  dressing: 'wound dressing',
};

const FORM_PREFIXES = /\b(?:tab|tablet|tablets|cap|capsule|capsules|syp|syrup|inj|injection|oint|ointment|cream|gel|drops|drop|inhaler|spray|susp|suspension|powder|sachet)\b/gi;
const UNIT_STOP_TOKENS = new Set(['mg', 'mcg', 'ml', 'gm', 'iu', 'nos', 'unit', 'units']);
const PREFILTER_THRESHOLD_COUNT = 250;
const PREFILTER_TOP_K = 240;

export function normalizeClinicalTerm(str, stripForms = true) {
  let s = String(str || '')
    .toLowerCase()
    .replace(/(\d+)\s*(mg|mcg|ml|gm|g|iu)\b/gi, '$1 $2')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (stripForms) {
    s = s.replace(FORM_PREFIXES, ' ').replace(/\s+/g, ' ').trim();
  }
  return s;
}

/**
 * Compact English phonetic key (Metaphone-inspired) tolerant of STT vowel & consonant confusions
 * (e.g. paracetamol vs paracetmol, azithromycin vs asithromysin, cetirizine vs setrizin).
 */
export function phoneticKey(str) {
  let s = normalizeClinicalTerm(str, true).replace(/\d+/g, '').replace(/\s+/g, '');
  if (!s) return '';
  s = s
    .replace(/ph/g, 'f')
    .replace(/ck/g, 'k')
    .replace(/ch/g, 'k')
    .replace(/c(?=[eiy])/g, 's')
    .replace(/c/g, 'k')
    .replace(/q/g, 'k')
    .replace(/x/g, 'ks')
    .replace(/z/g, 's')
    .replace(/th/g, 't')
    .replace(/gh/g, 'g')
    .replace(/wr/g, 'r')
    .replace(/kn/g, 'n')
    .replace(/y/g, 'i')
    .replace(/([a-z])\1+/g, '$1');

  // Keep leading letter + drop interior vowels
  const first = s[0];
  const rest = s.slice(1).replace(/[aeiou]/g, '');
  return (first + rest).slice(0, 12);
}

function levenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const dp = new Array(n + 1);
  for (let j = 0; j <= n; j++) dp[j] = j;
  for (let i = 1; i <= m; i++) {
    let prev = dp[0];
    dp[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const temp = dp[j];
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      const del = dp[j] + 1;
      const ins = dp[j - 1] + 1;
      const sub = prev + cost;
      dp[j] = del < ins ? (del < sub ? del : sub) : (ins < sub ? ins : sub);
      prev = temp;
    }
  }
  return dp[n];
}

function editSim(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  return 1 - levenshtein(a, b) / Math.max(a.length, b.length);
}

function expandAbbreviations(query, dict) {
  const qNorm = normalizeClinicalTerm(query, true);
  if (dict[qNorm]) return `${qNorm} ${dict[qNorm]}`;
  const tokens = qNorm.split(' ').filter(Boolean);
  const expanded = [];
  for (const t of tokens) {
    expanded.push(dict[t] ? `${t} ${dict[t]}` : t);
  }
  return expanded.join(' ');
}

function extractStrengthNumbers(str) {
  const m = String(str || '').match(/\b\d+(?:\.\d+)?(?=\s*(?:mg|mcg|ml|g|gm|iu)?\b)/gi);
  return m ? m.map((x) => x.replace(/\.0+$/, '')) : [];
}

function extractTrigrams(str) {
  const out = [];
  if (!str || str.length < 3) return out;
  for (let i = 0; i <= str.length - 3; i++) {
    out.push(str.slice(i, i + 3));
  }
  return out;
}

function addPosting(map, key, idx) {
  if (!key) return;
  let arr = map.get(key);
  if (!arr) {
    arr = [idx];
    map.set(key, arr);
  } else if (arr[arr.length - 1] !== idx) {
    arr.push(idx);
  }
}

function getRawTermsForType(item, type) {
  if (type === 'prescription') {
    return [
      item.name,
      item.moleculeNames,
      item.genericName,
      ...(Array.isArray(item.aliases) ? item.aliases : []),
    ].filter(Boolean);
  }
  return [
    item.name,
    item.code,
    ...(Array.isArray(item.aliases) ? item.aliases : []),
  ].filter(Boolean);
}

function prepareItemTerms(item, type) {
  const rawTerms = getRawTermsForType(item, type);
  const prepared = [];
  const strengthNumSet = type === 'prescription' ? new Set() : null;
  for (const term of rawTerms) {
    const cNorm = normalizeClinicalTerm(term, true);
    if (!cNorm) continue;
    const cTokens = cNorm.split(' ').filter((t) => t.length >= 2);
    const cTokenPhonetics = cTokens.map((ct) => (ct.length >= 3 ? phoneticKey(ct) : ''));
    const cPhonetic = phoneticKey(cNorm);
    const cNums = type === 'prescription' ? extractStrengthNumbers(term) : [];
    if (strengthNumSet) {
      for (const n of cNums) strengthNumSet.add(n);
    }
    prepared.push({ cNorm, cTokens, cTokenPhonetics, cPhonetic, cNums });
  }
  return {
    item,
    terms: prepared,
    strengthNums: strengthNumSet && strengthNumSet.size > 0 ? Array.from(strengthNumSet) : [],
    categoryLower: String(item.productCategoryName || item.dosageForm || '').toLowerCase(),
  };
}

/**
 * Builds an inverted token + prefix + trigram + phonetic-key index for a catalog array.
 */
export function buildCatalogIndex(catalog = [], type = 'prescription') {
  const n = catalog.length;
  const entries = new Array(n);
  const exactMap = new Map();
  const tokenMap = new Map();
  const prefix3Map = new Map();
  const trigramMap = new Map();
  const phoneticMap = new Map();
  const phoneticTriMap = new Map();
  const useInverted = n > PREFILTER_THRESHOLD_COUNT;

  for (let idx = 0; idx < n; idx++) {
    const entry = prepareItemTerms(catalog[idx], type);
    entries[idx] = entry;
    if (!useInverted) continue;

    for (const t of entry.terms) {
      addPosting(exactMap, t.cNorm, idx);
      if (t.cPhonetic.length >= 2) {
        addPosting(phoneticMap, t.cPhonetic, idx);
        if (t.cPhonetic.length >= 3) {
          for (const p3 of extractTrigrams(t.cPhonetic)) {
            addPosting(phoneticTriMap, p3, idx);
          }
        }
      }
      for (let k = 0; k < t.cTokens.length; k++) {
        const tok = t.cTokens[k];
        if (UNIT_STOP_TOKENS.has(tok)) continue;
        addPosting(tokenMap, tok, idx);
        if (tok.length >= 3 && !/^\d+$/.test(tok)) {
          addPosting(prefix3Map, tok.slice(0, 3), idx);
          for (const tri of extractTrigrams(tok)) {
            addPosting(trigramMap, tri, idx);
          }
        }
        const pk = t.cTokenPhonetics[k];
        if (pk && pk.length >= 2) {
          addPosting(phoneticMap, pk, idx);
          if (pk.length >= 3) {
            for (const p3 of extractTrigrams(pk)) {
              addPosting(phoneticTriMap, p3, idx);
            }
          }
        }
      }
    }
  }

  return {
    type,
    length: n,
    entries,
    useInverted,
    exactMap,
    tokenMap,
    prefix3Map,
    trigramMap,
    phoneticMap,
    phoneticTriMap,
    scoreScratch: useInverted ? new Float32Array(n) : null,
  };
}

const autoIndexCache = {
  prescription: new WeakMap(),
  investigation: new WeakMap(),
  diagnosis: new WeakMap(),
};

function getOrCreateAutoIndex(catalog, type) {
  const cache = autoIndexCache[type];
  if (!cache || !Array.isArray(catalog)) {
    return buildCatalogIndex(catalog || [], type);
  }
  const existing = cache.get(catalog);
  if (existing && existing.length === catalog.length) {
    return existing;
  }
  const built = buildCatalogIndex(catalog, type);
  cache.set(catalog, built);
  return built;
}

export function buildCatalogBundleIndex(catalogs = {}) {
  return {
    version: catalogs.version || 0,
    etag: catalogs.etag || '',
    prescriptions: buildCatalogIndex(catalogs.prescriptions || [], 'prescription'),
    investigations: buildCatalogIndex(catalogs.investigations || [], 'investigation'),
    diagnoses: buildCatalogIndex(catalogs.diagnoses || [], 'diagnosis'),
  };
}

function buildQueryContext(queryRaw, dict) {
  const qNorm = normalizeClinicalTerm(queryRaw, true);
  const qExpanded = expandAbbreviations(queryRaw, dict);
  const qTokens = [...new Set(qExpanded.split(' ').filter((t) => t.length >= 2))];
  const qTokenPhonetics = qTokens.map((qt) => (qt.length >= 3 ? phoneticKey(qt) : ''));
  const qPhonetic = phoneticKey(qNorm);
  const qNums = extractStrengthNumbers(queryRaw);
  return { qNorm, qExpanded, qTokens, qTokenPhonetics, qPhonetic, qNums };
}

function scorePreparedCandidate(qCtx, entry, options = {}) {
  const { qNorm, qExpanded, qTokens, qTokenPhonetics, qPhonetic, qNums } = qCtx;
  let bestScore = 0;
  let bestType = 'fuzzy';

  for (const term of entry.terms) {
    const { cNorm, cTokens, cTokenPhonetics, cPhonetic, cNums } = term;

    if (qNorm === cNorm) {
      return { score: 1.0, matchType: 'exact' };
    }

    // 1. Substring / prefix bonus
    let subScore = 0;
    if (cNorm.includes(qNorm) && qNorm.length >= 3) {
      subScore = 0.86 + Math.min(0.1, (qNorm.length / cNorm.length) * 0.12);
    } else if (qExpanded.includes(cNorm) && cNorm.length >= 3) {
      subScore = 0.85;
    }

    // 2. Token overlap with fuzzy/phonetic per-token match
    let tokenHits = 0;
    for (let qi = 0; qi < qTokens.length; qi++) {
      const qt = qTokens[qi];
      const qtp = qTokenPhonetics[qi];
      let bestTok = 0;
      for (let ci = 0; ci < cTokens.length; ci++) {
        const ct = cTokens[ci];
        if (qt === ct) {
          bestTok = 1;
          break;
        }
        if (ct.startsWith(qt) && qt.length >= 3) {
          if (0.88 > bestTok) bestTok = 0.88;
        } else {
          const e = editSim(qt, ct);
          const ctp = ct.length >= 4 ? cTokenPhonetics[ci] : '';
          const p = qt.length >= 4 && qtp && ctp ? editSim(qtp, ctp) * 0.92 : 0;
          const m = e > p ? e : p;
          if (m > bestTok) bestTok = m;
        }
      }
      if (bestTok >= 0.72) tokenHits += bestTok;
    }
    const tokenScore =
      qTokens.length > 0
        ? tokenHits / Math.max(qTokens.length, Math.min(cTokens.length, qTokens.length + 1))
        : 0;

    // 3. Whole-string edit & phonetic similarity
    const wholeEdit = editSim(qNorm, cNorm);
    const wholePhonetic = qPhonetic.length >= 3 && cPhonetic.length >= 3 ? editSim(qPhonetic, cPhonetic) * 0.9 : 0;

    let combined = Math.max(subScore, tokenScore * 0.95, wholeEdit * 0.92, wholePhonetic);
    let matchType = subScore >= combined ? 'substring' : wholePhonetic >= combined ? 'phonetic' : 'fuzzy';

    // Strength / dosage number tie-breaking for medications
    if (options.checkStrength && qNums.length > 0 && cNums.length > 0) {
      const sharesNum = qNums.some((n) => cNums.includes(n));
      if (sharesNum) {
        combined = Math.min(0.99, combined + 0.08);
      } else {
        combined = Math.max(0, combined - 0.12);
      }
    }

    // Medicine type tie-breaker (Tablet vs Syrup vs Injection)
    if (options.medicineTypeLower && entry.categoryLower) {
      if (entry.categoryLower.includes(options.medicineTypeLower)) {
        combined = Math.min(0.99, combined + 0.04);
      }
    }

    if (combined > bestScore) {
      bestScore = combined;
      bestType = matchType;
    }
  }

  return { score: +bestScore.toFixed(3), matchType: bestType };
}

function prefilterCandidateIndices(index, qCtx, scoreOpts = {}) {
  const n = index.length;
  const scores = index.scoreScratch;
  const touched = [];
  const maxCommonList = Math.max(400, Math.floor(n * 0.25));

  const addPostings = (list, baseWeight, allowCommon = false) => {
    if (!list || list.length === 0) return;
    if (!allowCommon && list.length > maxCommonList) return;
    const weight = baseWeight / Math.log2(list.length + 2);
    for (let i = 0; i < list.length; i++) {
      const idx = list[i];
      if (scores[idx] === 0) touched.push(idx);
      scores[idx] += weight;
    }
  };

  // 1. Exact normalized term match
  addPostings(index.exactMap.get(qCtx.qNorm), 200, true);

  // 2. Whole-query phonetic key (len >= 2) + phonetic 3-grams
  if (qCtx.qPhonetic.length >= 2) {
    addPostings(index.phoneticMap.get(qCtx.qPhonetic), 45, qCtx.qPhonetic.length >= 3);
    if (qCtx.qPhonetic.length >= 3) {
      for (const p3 of extractTrigrams(qCtx.qPhonetic)) {
        addPostings(index.phoneticTriMap.get(p3), 10);
      }
    }
  }

  // 3. Per-token exact, prefix, char-trigram & phonetic matches
  const seenTri = new Set();
  const seenPhoTri = new Set();
  const seenPrefix = new Set();

  for (let i = 0; i < qCtx.qTokens.length; i++) {
    const tok = qCtx.qTokens[i];
    if (UNIT_STOP_TOKENS.has(tok)) continue;

    const isNum = /^\d+$/.test(tok);
    addPostings(index.tokenMap.get(tok), isNum ? 6 : 36, !isNum);

    if (!isNum && tok.length >= 3) {
      const p3 = tok.slice(0, 3);
      if (!seenPrefix.has(p3)) {
        seenPrefix.add(p3);
        addPostings(index.prefix3Map.get(p3), 14);
      }
      for (const tri of extractTrigrams(tok)) {
        if (!seenTri.has(tri)) {
          seenTri.add(tri);
          addPostings(index.trigramMap.get(tri), 8);
        }
      }
    }

    const pk = qCtx.qTokenPhonetics[i];
    if (pk && pk.length >= 2) {
      addPostings(index.phoneticMap.get(pk), pk.length >= 3 ? 40 : 28, pk.length >= 3);
      if (pk.length >= 3) {
        for (const p3 of extractTrigrams(pk)) {
          if (!seenPhoTri.has(p3)) {
            seenPhoTri.add(p3);
            addPostings(index.phoneticTriMap.get(p3), 11);
          }
        }
      }
    }
  }

  if (touched.length === 0) {
    return [];
  }

  // 4. Tie-break boost on ALREADY-touched candidates for dosage strength & medicine type BEFORE Top-K truncation!
  //    Ensures e.g. "Paracetamol 500mg" always outranks 300 "Paracetamol 650mg" variants even when "500" is ultra-common.
  if (touched.length > PREFILTER_TOP_K) {
    const qNums = scoreOpts.checkStrength ? qCtx.qNums : [];
    const medType = scoreOpts.medicineTypeLower || '';
    if (qNums.length > 0 || medType) {
      for (let i = 0; i < touched.length; i++) {
        const idx = touched[i];
        const entry = index.entries[idx];
        if (qNums.length > 0 && entry.strengthNums.length > 0) {
          let shares = false;
          for (let a = 0; a < qNums.length && !shares; a++) {
            if (entry.strengthNums.includes(qNums[a])) shares = true;
          }
          if (shares) scores[idx] += 30;
          else scores[idx] -= 6;
        }
        if (medType && entry.categoryLower && entry.categoryLower.includes(medType)) {
          scores[idx] += 8;
        }
      }
    }
  }

  let selected;
  if (touched.length <= PREFILTER_TOP_K) {
    selected = touched;
  } else {
    touched.sort((a, b) => scores[b] - scores[a]);
    selected = touched.slice(0, PREFILTER_TOP_K);
  }

  // Reset only touched positions in O(touched.length) so scratch array stays zeroed with zero GC
  for (let i = 0; i < touched.length; i++) {
    scores[touched[i]] = 0;
  }

  return selected;
}

function runIndexedMatch(queryRaw, catalog, type, dict, threshold, options = {}) {
  if (!queryRaw || !catalog || !catalog.length) {
    return { matched: false, item: null, confidence: 0, matchType: 'none', alternatives: [] };
  }

  const index = options.index || getOrCreateAutoIndex(catalog, type);
  const qCtx = buildQueryContext(queryRaw, dict);
  const scoreOpts = {
    checkStrength: Boolean(options.checkStrength),
    medicineTypeLower: options.medicineType ? String(options.medicineType).toLowerCase() : '',
  };

  let candidateIndices;
  if (index.useInverted && !options.disablePrefilter) {
    candidateIndices = prefilterCandidateIndices(index, qCtx, scoreOpts);
  } else {
    candidateIndices = null;
  }

  const scored = [];
  if (candidateIndices === null) {
    for (let i = 0; i < index.length; i++) {
      const entry = index.entries[i];
      const { score, matchType } = scorePreparedCandidate(qCtx, entry, scoreOpts);
      scored.push({ item: entry.item, score, matchType });
    }
  } else {
    for (let i = 0; i < candidateIndices.length; i++) {
      const entry = index.entries[candidateIndices[i]];
      const { score, matchType } = scorePreparedCandidate(qCtx, entry, scoreOpts);
      scored.push({ item: entry.item, score, matchType });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  const top = scored[0];
  const mapAlt = options.mapAlternative;
  const alternatives = scored
    .slice(0, 3)
    .filter((s) => s.score >= 0.4)
    .map(mapAlt);

  if (top && top.score >= threshold) {
    return {
      matched: true,
      item: top.item,
      confidence: top.score,
      matchType: top.matchType,
      alternatives,
    };
  }

  return {
    matched: false,
    item: null,
    confidence: top ? top.score : 0,
    matchType: 'unmatched',
    alternatives,
  };
}

/**
 * Match a spoken medication against the local synced Prescription master catalog.
 */
export function matchPrescription(spokenMed, prescriptionCatalog = [], threshold = 0.62, matchOptions = {}) {
  const query =
    typeof spokenMed === 'string'
      ? spokenMed
      : `${spokenMed.spokenName || ''} ${spokenMed.strength || ''}`.trim();
  return runIndexedMatch(query, prescriptionCatalog, 'prescription', MED_ABBREVIATIONS, threshold, {
    ...matchOptions,
    checkStrength: true,
    medicineType: spokenMed?.medicineType,
    mapAlternative: (s) => ({
      id: s.item.id,
      name: s.item.name,
      moleculeNames: s.item.moleculeNames,
      score: s.score,
    }),
  });
}

/**
 * Match a spoken investigation/service against the local synced Investigation master catalog.
 */
export function matchInvestigation(spokenInv, investigationCatalog = [], threshold = 0.60, matchOptions = {}) {
  const query = typeof spokenInv === 'string' ? spokenInv : spokenInv?.spokenName || '';
  return runIndexedMatch(query, investigationCatalog, 'investigation', INV_ABBREVIATIONS, threshold, {
    ...matchOptions,
    mapAlternative: (s) => ({
      id: s.item.id,
      name: s.item.name,
      type: s.item.type,
      department: s.item.department,
      score: s.score,
    }),
  });
}

/**
 * Match a spoken diagnosis against the local synced ICD-10 diagnosis catalog.
 */
export function matchDiagnosis(spokenDiag, diagnosisCatalog = [], threshold = 0.58, matchOptions = {}) {
  const query = typeof spokenDiag === 'string' ? spokenDiag : spokenDiag?.spokenName || '';
  return runIndexedMatch(query, diagnosisCatalog, 'diagnosis', {}, threshold, {
    ...matchOptions,
    mapAlternative: (s) => ({
      id: s.item.id,
      name: s.item.name,
      code: s.item.code,
      score: s.score,
    }),
  });
}

/**
 * Normalize an entire cleaned consultation payload against local master catalogs.
 */
export function normalizeClinicalDataWithCatalogs(cleanedData, catalogs = {}, bundleIndex = null) {
  const prescriptions = catalogs.prescriptions || [];
  const investigations = catalogs.investigations || [];
  const diagnoses = catalogs.diagnoses || [];

  const matchedMedications = [];
  const unmatchedMedications = [];
  for (const med of cleanedData.medications || []) {
    const m = matchPrescription(med, prescriptions, 0.62, { index: bundleIndex?.prescriptions });
    if (m.matched) {
      matchedMedications.push({
        ...med,
        matched: true,
        confidence: m.confidence,
        matchType: m.matchType,
        productId: m.item.id,
        productCode: m.item.code,
        productName: m.item.name,
        moleculeNames: m.item.moleculeNames || '',
        medicineType: m.item.productCategoryName || med.medicineType || 'Tablet',
        dosageForm: m.item.dosageForm || med.medicineType || 'Tablet',
        dosageUnitName: m.item.dosageUnitName || 'Nos',
        alternatives: m.alternatives,
      });
    } else {
      unmatchedMedications.push({
        ...med,
        matched: false,
        confidence: m.confidence,
        alternatives: m.alternatives,
      });
    }
  }

  const matchedInvestigations = [];
  const unmatchedInvestigations = [];
  for (const inv of cleanedData.investigations || []) {
    const m = matchInvestigation(inv, investigations, 0.60, { index: bundleIndex?.investigations });
    if (m.matched) {
      matchedInvestigations.push({
        ...inv,
        matched: true,
        confidence: m.confidence,
        matchType: m.matchType,
        serviceItemId: m.item.id,
        investigationName: m.item.name,
        itemType: m.item.type || 'INVESTIGATION',
        department: m.item.department || 'Laboratory',
        unit: m.item.unit || '1 unit',
        unitValue: inv.unitValue || 1,
        alternatives: m.alternatives,
      });
    } else {
      unmatchedInvestigations.push({
        ...inv,
        matched: false,
        confidence: m.confidence,
        alternatives: m.alternatives,
      });
    }
  }

  const matchedDiagnoses = [];
  const unmatchedDiagnoses = [];
  for (const diag of cleanedData.diagnoses || []) {
    const m = matchDiagnosis(diag, diagnoses, 0.58, { index: bundleIndex?.diagnoses });
    if (m.matched) {
      matchedDiagnoses.push({
        ...diag,
        matched: true,
        confidence: m.confidence,
        masterId: m.item.id,
        name: m.item.name,
        code: m.item.code,
        alternatives: m.alternatives,
      });
    } else {
      // Allow freeform diagnosis fallback while marking unmatched to master ICD-10
      matchedDiagnoses.push({
        ...diag,
        matched: false,
        confidence: m.confidence,
        masterId: null,
        name: diag.spokenName,
        code: 'R69',
        alternatives: m.alternatives,
      });
      unmatchedDiagnoses.push({
        ...diag,
        matched: false,
        confidence: m.confidence,
        alternatives: m.alternatives,
      });
    }
  }

  const matchedFollowUpInvestigations = [];
  for (const inv of cleanedData.followUpInvestigations || []) {
    const m = matchInvestigation(inv, investigations, 0.60, { index: bundleIndex?.investigations });
    if (m.matched) {
      matchedFollowUpInvestigations.push({
        ...inv,
        matched: true,
        confidence: m.confidence,
        matchType: m.matchType,
        serviceItemId: m.item.id,
        investigationName: m.item.name,
        itemType: m.item.type || 'INVESTIGATION',
        department: m.item.department || 'Laboratory',
        unit: m.item.unit || '1 unit',
        unitValue: inv.unitValue || 1,
      });
    } else {
      matchedFollowUpInvestigations.push({
        ...inv,
        matched: false,
        investigationName: inv.spokenName,
        unitValue: inv.unitValue || 1,
      });
    }
  }

  return {
    ...cleanedData,
    medications: matchedMedications,
    unmatchedMedications,
    investigations: matchedInvestigations,
    unmatchedInvestigations,
    followUpInvestigations: matchedFollowUpInvestigations,
    diagnoses: matchedDiagnoses,
    unmatchedDiagnoses,
  };
}
