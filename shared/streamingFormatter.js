/**
 * Clinical Live Streaming Text Formatter, Spoken Command Holdback & Incremental Diff Planner
 * Pure ESM with zero external dependencies (runs in extension content/workers & Node tests).
 *
 * Converts raw streaming ASR output (e.g. Sherpa-ONNX Zipformer uppercase unpunctuated tokens)
 * into clean, natural clinical prose in < 0.2 ms:
 *  - Spoken clinical numbers, vitals (BP 128/80), dosages (650 mg, 500 mcg, 10 mL),
 *    percentages (98%), rates (84/min), ages (52-year-old), and durations (5 days)
 *  - Smart sentence casing with clinical acronym preservation (BP, SpO2, CXR, CT, MRI, ECG, HbA1c...)
 *  - Spoken command tail holdback during partial streaming so "Scratch that" / "Stop dictation" /
 *    "New paragraph" never flash literally in the clinical chart
 *  - Minimal common-prefix incremental diff for zero-flicker word-by-word caret insertion
 */

const CLINICAL_ACRONYMS = new Map([
  ['bp', 'BP'],
  ['hr', 'HR'],
  ['rr', 'RR'],
  ['spo2', 'SpO2'],
  ['o2', 'O2'],
  ['bmi', 'BMI'],
  ['ecg', 'ECG'],
  ['ekg', 'EKG'],
  ['cxr', 'CXR'],
  ['ct', 'CT'],
  ['hrct', 'HRCT'],
  ['mri', 'MRI'],
  ['mra', 'MRA'],
  ['mrcp', 'MRCP'],
  ['usg', 'USG'],
  ['pet', 'PET'],
  ['pacs', 'PACS'],
  ['ris', 'RIS'],
  ['opd', 'OPD'],
  ['ipd', 'IPD'],
  ['icu', 'ICU'],
  ['nicu', 'NICU'],
  ['picu', 'PICU'],
  ['iv', 'IV'],
  ['im', 'IM'],
  ['sc', 'SC'],
  ['po', 'PO'],
  ['od', 'OD'],
  ['bd', 'BD'],
  ['bid', 'BID'],
  ['tds', 'TDS'],
  ['tid', 'TID'],
  ['qid', 'QID'],
  ['prn', 'PRN'],
  ['stat', 'STAT'],
  ['cbc', 'CBC'],
  ['esr', 'ESR'],
  ['crp', 'CRP'],
  ['lft', 'LFT'],
  ['rft', 'RFT'],
  ['kft', 'KFT'],
  ['tft', 'TFT'],
  ['tsh', 'TSH'],
  ['hba1c', 'HbA1c'],
  ['fbs', 'FBS'],
  ['ppbs', 'PPBS'],
  ['rbs', 'RBS'],
  ['abg', 'ABG'],
  ['inr', 'INR'],
  ['aptt', 'APTT'],
  ['hiv', 'HIV'],
  ['hbsag', 'HBsAg'],
  ['hcv', 'HCV'],
  ['vdrl', 'VDRL'],
  ['tb', 'TB'],
  ['afb', 'AFB'],
  ['copd', 'COPD'],
  ['cad', 'CAD'],
  ['chf', 'CHF'],
  ['ckd', 'CKD'],
  ['cld', 'CLD'],
  ['cva', 'CVA'],
  ['tia', 'TIA'],
  ['dvt', 'DVT'],
  ['mi', 'MI'],
  ['nstemi', 'NSTEMI'],
  ['stemi', 'STEMI'],
  ['af', 'AF'],
  ['svt', 'SVT'],
  ['vt', 'VT'],
  ['htn', 'HTN'],
  ['dm', 'DM'],
  ['t2dm', 'T2DM'],
  ['t1dm', 'T1DM'],
  ['gerd', 'GERD'],
  ['ibs', 'IBS'],
  ['ibd', 'IBD'],
  ['uti', 'UTI'],
  ['urti', 'URTI'],
  ['lrti', 'LRTI'],
  ['bph', 'BPH'],
  ['pcos', 'PCOS'],
  ['lscs', 'LSCS'],
  ['lmp', 'LMP'],
  ['edd', 'EDD'],
  ['anc', 'ANC'],
  ['pnc', 'PNC'],
  ['nsaid', 'NSAID'],
  ['nsaids', 'NSAIDs'],
  ['ace', 'ACE'],
  ['arb', 'ARB'],
  ['ppi', 'PPI'],
  ['ssri', 'SSRI'],
  ['flair', 'FLAIR'],
  ['dwi', 'DWI'],
  ['adc', 'ADC'],
  ['t1w', 'T1W'],
  ['t2w', 'T2W'],
  ['pi-rads', 'PI-RADS'],
  ['bi-rads', 'BI-RADS'],
  ['ti-rads', 'TI-RADS'],
  ['x-ray', 'X-ray'],
  ['xray', 'X-ray'],
  ['dr', 'Dr'],
]);

const ONES = Object.freeze({
  zero: 0,
  oh: 0,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19,
});

const TENS = Object.freeze({
  twenty: 20,
  thirty: 30,
  forty: 40,
  fifty: 50,
  sixty: 60,
  seventy: 70,
  eighty: 80,
  ninety: 90,
});

function isNumberWord(w) {
  return (
    Object.prototype.hasOwnProperty.call(ONES, w) ||
    Object.prototype.hasOwnProperty.call(TENS, w) ||
    w === 'hundred' ||
    w === 'thousand'
  );
}

/**
 * Parses a sequence of English number tokens (including spoken shorthand like "one twenty eight" -> 128
 * and decimals like "ninety eight point six" -> "98.6").
 * Returns `{ valueStr, numValue, consumed }` or null if invalid.
 */
function parseSpokenNumberTokens(tokens, startIdx) {
  const n = tokens.length;
  let i = startIdx;
  if (i >= n) return null;

  const first = tokens[i];
  if (first === 'oh' || !isNumberWord(first)) return null;
  if (first === 'hundred' || first === 'thousand') return null;

  let total = 0;
  let current = 0;
  let count = 0;
  let lastKind = ''; // 'one' | 'teen' | 'ten' | 'hundred' | 'thousand'

  while (i < n) {
    const w = tokens[i];
    if (w === 'and') {
      if (
        (lastKind === 'hundred' || lastKind === 'thousand') &&
        i + 1 < n &&
        isNumberWord(tokens[i + 1]) &&
        tokens[i + 1] !== 'hundred' &&
        tokens[i + 1] !== 'thousand'
      ) {
        i++;
        continue;
      }
      break;
    }
    if (!isNumberWord(w)) break;

    if (w === 'thousand') {
      if (current === 0 || lastKind === 'thousand') break;
      total += current * 1000;
      current = 0;
      lastKind = 'thousand';
      i++;
      count++;
      continue;
    }
    if (w === 'hundred') {
      if (current === 0 || current >= 100 || lastKind === 'hundred') break;
      current *= 100;
      lastKind = 'hundred';
      i++;
      count++;
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(TENS, w)) {
      const tv = TENS[w];
      // Support clinical hundred-omission shorthand like "one twenty" (120) or "two forty" (240),
      // bounded to 100-399 and NEVER merging across a percentage (prevents "SpO2 98%" -> "298%")
      const afterTensIdx =
        i + 1 < n && Object.prototype.hasOwnProperty.call(ONES, tokens[i + 1]) && ONES[tokens[i + 1]] >= 1 && ONES[tokens[i + 1]] <= 9
          ? i + 2
          : i + 1;
      const afterTensTok = afterTensIdx < n ? tokens[afterTensIdx] : '';
      const isPercentAfter = afterTensTok === 'percent' || afterTensTok === 'percentage';
      if (lastKind === 'one' && current >= 1 && current <= 3 && total === 0 && !isPercentAfter) {
        current = current * 100 + tv;
      } else if (lastKind === 'hundred' || lastKind === 'thousand' || count === 0) {
        current += tv;
      } else {
        break;
      }
      lastKind = 'ten';
      i++;
      count++;
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(ONES, w)) {
      const ov = ONES[w];
      if (w === 'oh' && lastKind !== 'one') break;
      if (count === 0) {
        current = ov;
        lastKind = ov >= 10 ? 'teen' : 'one';
      } else if (lastKind === 'ten' && ov >= 1 && ov <= 9) {
        current += ov;
        lastKind = 'one_after_ten';
      } else if (lastKind === 'hundred' || lastKind === 'thousand') {
        current += ov;
        lastKind = ov >= 10 ? 'teen' : 'one';
      } else if (
        lastKind === 'one' &&
        current >= 1 &&
        current <= 3 &&
        total === 0 &&
        ov >= 10 &&
        ov <= 19 &&
        tokens[i + 1] !== 'percent' &&
        tokens[i + 1] !== 'percentage'
      ) {
        // Clinical shorthand: "one fourteen" -> 114
        current = current * 100 + ov;
        lastKind = 'teen';
      } else {
        break;
      }
      i++;
      count++;
      continue;
    }
    break;
  }

  if (count === 0) return null;
  const intVal = total + current;
  let valueStr = String(intVal);
  let numValue = intVal;

  // Optional decimal part ("point five", "point six", "point two five")
  if (i + 1 < n && tokens[i] === 'point' && Object.prototype.hasOwnProperty.call(ONES, tokens[i + 1]) && ONES[tokens[i + 1]] <= 9) {
    let decStr = '';
    let j = i + 1;
    while (j < n && Object.prototype.hasOwnProperty.call(ONES, tokens[j]) && ONES[tokens[j]] <= 9 && decStr.length < 3) {
      decStr += String(ONES[tokens[j]]);
      j++;
    }
    if (decStr) {
      valueStr = `${intVal}.${decStr}`;
      numValue = Number(valueStr);
      i = j;
    }
  }

  return { valueStr, numValue, consumed: i - startIdx, wordCount: count };
}

const CLINICAL_UNIT_MAP = Object.freeze({
  milligram: 'mg',
  milligrams: 'mg',
  milligrans: 'mg',
  millograms: 'mg',
  milligramme: 'mg',
  milligrammes: 'mg',
  miligram: 'mg',
  miligrams: 'mg',
  milegram: 'mg',
  milegrams: 'mg',
  mg: 'mg',
  microgram: 'mcg',
  micrograms: 'mcg',
  micrograns: 'mcg',
  mcg: 'mcg',
  gram: 'g',
  grams: 'g',
  milliliter: 'mL',
  milliliters: 'mL',
  millilitre: 'mL',
  millilitres: 'mL',
  ml: 'mL',
  liter: 'L',
  liters: 'L',
  litre: 'L',
  litres: 'L',
  centimeter: 'cm',
  centimeters: 'cm',
  centimetre: 'cm',
  centimetres: 'cm',
  cm: 'cm',
  millimeter: 'mm',
  millimeters: 'mm',
  millimetre: 'mm',
  millimetres: 'mm',
  mm: 'mm',
  kilogram: 'kg',
  kilograms: 'kg',
  kg: 'kg',
  bpm: 'bpm',
  mmhg: 'mmHg',
});

const DURATION_OR_COUNT_UNITS = new Set([
  'day',
  'days',
  'week',
  'weeks',
  'month',
  'months',
  'year',
  'years',
  'hour',
  'hours',
  'minute',
  'minutes',
  'tablet',
  'tablets',
  'capsule',
  'capsules',
  'drop',
  'drops',
  'puff',
  'puffs',
  'dose',
  'doses',
  'unit',
  'units',
  'times',
]);

const PRECEDING_CLINICAL_NUMBER_CUES = new Set([
  'pulse',
  'hr',
  'bp',
  'pressure',
  'rate',
  'saturation',
  'spo2',
  'temperature',
  'temp',
  'weight',
  'height',
  'bmi',
  'sugar',
  'glucose',
  'dolo',
  'pan',
  'pantop',
  'ecosprin',
  'atorva',
  'telma',
  'metformin',
  'amlodipine',
  'paracetamol',
  'azithromycin',
  'grade',
  'stage',
  'type',
  'for',
  'in',
  'after',
  'every',
  'times',
  'age',
  'aged',
]);

const VERTEBRAL_NUM_WORDS = Object.freeze({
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
});

function normalizeSpacedClinicalAcronyms(text) {
  let out = String(text || '');
  // Spoken SpO2 variants ("s p o two", "s p o 2", and Zipformer's "p o two" when followed by saturation 60-100 / percent)
  out = out.replace(/\bs\s+p\s+o\s+(?:2|two)\b/gi, 'SpO2');
  out = out.replace(
    /\bp\s+o\s+(?:2|two)(?=\s+(?:(?:sixty|seventy|eighty|ninety|one\s+hundred|[6-9]\d|100)\b|percent\b))/gi,
    'SpO2'
  );
  out = out.replace(
    /\bo\s+(?:2|two)(?=\s+(?:(?:sixty|seventy|eighty|ninety|one\s+hundred|[6-9]\d|100)\b|percent\b))/gi,
    'O2'
  );
  // HbA1c, PI-RADS, BI-RADS, TI-RADS
  out = out.replace(/\bh\s+b\s+a\s+(?:1|one)\s+c\b/gi, 'HbA1c');
  out = out.replace(/\bp\s+i\s+rads?\b/gi, 'PI-RADS');
  out = out.replace(/\bb\s+i\s+rads?\b/gi, 'BI-RADS');
  out = out.replace(/\bt\s+i\s+rads?\b/gi, 'TI-RADS');
  // Spaced 3-letter clinical acronyms (none of these letter sequences form English words)
  out = out.replace(/\bm\s+r\s+i\b/gi, 'MRI');
  out = out.replace(/\be\s+c\s+g\b/gi, 'ECG');
  out = out.replace(/\be\s+k\s+g\b/gi, 'EKG');
  out = out.replace(/\bc\s+x\s+r\b/gi, 'CXR');
  out = out.replace(/\bc\s+b\s+c\b/gi, 'CBC');
  out = out.replace(/\be\s+s\s+r\b/gi, 'ESR');
  out = out.replace(/\bc\s+r\s+p\b/gi, 'CRP');
  out = out.replace(/\bl\s+f\s+t\b/gi, 'LFT');
  out = out.replace(/\br\s+f\s+t\b/gi, 'RFT');
  out = out.replace(/\bk\s+f\s+t\b/gi, 'KFT');
  out = out.replace(/\bt\s+f\s+t\b/gi, 'TFT');
  out = out.replace(/\bt\s+s\s+h\b/gi, 'TSH');
  out = out.replace(/\ba\s+b\s+g\b/gi, 'ABG');
  out = out.replace(/\bi\s+n\s+r\b/gi, 'INR');
  out = out.replace(/\bh\s+i\s+v\b/gi, 'HIV');
  out = out.replace(/\bh\s+c\s+v\b/gi, 'HCV');
  out = out.replace(/\bu\s+t\s+i\b/gi, 'UTI');
  out = out.replace(/\bi\s+c\s+u\b/gi, 'ICU');
  out = out.replace(/\bo\s+p\s+d\b/gi, 'OPD');
  out = out.replace(/\bi\s+p\s+d\b/gi, 'IPD');
  out = out.replace(/\bb\s+m\s+i\b/gi, 'BMI');
  out = out.replace(/\bt\s+d\s+s\b/gi, 'TDS');
  out = out.replace(/\bt\s+i\s+d\b/gi, 'TID');
  out = out.replace(/\bq\s+i\s+d\b/gi, 'QID');
  out = out.replace(/\bp\s+r\s+n\b/gi, 'PRN');
  // Spaced 2-letter clinical acronyms (avoiding any standalone English words)
  out = out.replace(/\bb\s+p\b/gi, 'BP');
  out = out.replace(/\bc\s+t\b/gi, 'CT');
  out = out.replace(/\bh\s+r\b/gi, 'HR');
  out = out.replace(/\br\s+r\b/gi, 'RR');
  out = out.replace(/\bi\s+v\b/gi, 'IV');
  out = out.replace(/\bt\s+b\b/gi, 'TB');
  out = out.replace(/\bb\s+d\b/gi, 'BD');
  out = out.replace(/\bo\s+d\b/gi, 'OD');

  // Vertebral level pairs ("l four l five", "l five s one", "c five to c six")
  const vNumPat = 'one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|1[0-2]|[1-9]';
  const vPairRe = new RegExp(
    `\\b([clts])\\s+(${vNumPat})\\s+(to\\s+)?([clts])\\s+(${vNumPat})\\b`,
    'gi'
  );
  out = out.replace(vPairRe, (_m, l1, n1, sep, l2, n2) => {
    const d1 = VERTEBRAL_NUM_WORDS[n1.toLowerCase()] || n1;
    const d2 = VERTEBRAL_NUM_WORDS[n2.toLowerCase()] || n2;
    return `${l1.toUpperCase()}${d1}${sep ? ' to ' : ' '}${l2.toUpperCase()}${d2}`;
  });
  const vSingleRe = new RegExp(
    `\\b([clts])\\s+(${vNumPat})(?=\\s+(?:disc|disk|dis|vertebra|level|foraminal|nerve|root|bulge|herniation|stenosis|desiccation|protrusion|fracture|spine|spinal)\\b)`,
    'gi'
  );
  out = out.replace(vSingleRe, (_m, l1, n1) => {
    const d1 = VERTEBRAL_NUM_WORDS[n1.toLowerCase()] || n1;
    return `${l1.toUpperCase()}${d1}`;
  });
  return out;
}

/**
 * Converts spoken English clinical numbers, vitals, and measurements to compact clinical notation.
 * Leaves ambiguous prose ("one of the", "no one") strictly untouched!
 */
export function normalizeSpokenClinicalNumbers(text) {
  const input = String(text || '');
  if (!input.trim()) return input;

  // Normalize spaced clinical acronyms, "per cent" -> "percent", "x ray" -> "x-ray", and "milli grams" before token pass
  const prepped = normalizeSpacedClinicalAcronyms(input)
    .replace(/\bper\s+cent\b/gi, 'percent')
    .replace(/\bx\s+ray\b/gi, 'x-ray')
    .replace(/\bex\s+ray\b/gi, 'x-ray')
    .replace(/\bmilli\s+grams?\b/gi, 'milligrams')
    .replace(/\bmill\s+of\s+rams?\b/gi, 'milligrams');

  const rawTokens = prepped.split(/\s+/).filter(Boolean);
  const lowerTokens = rawTokens.map((t) => t.toLowerCase());
  const out = [];

  let i = 0;
  while (i < rawTokens.length) {
    const parsed = parseSpokenNumberTokens(lowerTokens, i);
    if (!parsed) {
      out.push(rawTokens[i]);
      i++;
      continue;
    }

    const nextIdx = i + parsed.consumed;
    const nextTok = nextIdx < lowerTokens.length ? lowerTokens[nextIdx] : '';
    const next2Tok = nextIdx + 1 < lowerTokens.length ? lowerTokens[nextIdx + 1] : '';
    const prevTok = out.length > 0 ? out[out.length - 1].toLowerCase().replace(/[^a-z0-9]+/g, '') : '';

    // 1. Blood pressure / ratio: "<num1> over <num2>" (e.g. "128/80")
    if (nextTok === 'over' && nextIdx + 1 < lowerTokens.length) {
      const denom = parseSpokenNumberTokens(lowerTokens, nextIdx + 1);
      if (denom && parsed.numValue >= 40 && parsed.numValue <= 300 && denom.numValue >= 20 && denom.numValue <= 200) {
        out.push(`${parsed.valueStr}/${denom.valueStr}`);
        i = nextIdx + 1 + denom.consumed;
        continue;
      }
    }

    // 2. Age phrase: "<num> year old" / "<num> years old" -> "52-year-old"
    if ((nextTok === 'year' || nextTok === 'years') && next2Tok === 'old') {
      out.push(`${parsed.valueStr}-year-old`);
      i = nextIdx + 2;
      continue;
    }

    // 3. Percentage: "<num> percent" -> "98%"
    if (nextTok === 'percent' || nextTok === 'percentage') {
      out.push(`${parsed.valueStr}%`);
      i = nextIdx + 1;
      continue;
    }

    // 4. Rate: "<num> per minute" -> "84/min"
    if (nextTok === 'per' && (next2Tok === 'minute' || next2Tok === 'min')) {
      out.push(`${parsed.valueStr}/min`);
      i = nextIdx + 2;
      continue;
    }

    // 5. Clinical units: "<num> milligrams" -> "650 mg"
    if (Object.prototype.hasOwnProperty.call(CLINICAL_UNIT_MAP, nextTok)) {
      out.push(`${parsed.valueStr} ${CLINICAL_UNIT_MAP[nextTok]}`);
      i = nextIdx + 1;
      continue;
    }

    // 6. Clinical duration / count units: "<num> days" -> "5 days" or ranges "<num1> to <num2> days" -> "5 to 7 days"
    if (nextTok === 'to' && nextIdx + 1 < lowerTokens.length) {
      const upperRange = parseSpokenNumberTokens(lowerTokens, nextIdx + 1);
      if (upperRange) {
        const afterUpperIdx = nextIdx + 1 + upperRange.consumed;
        const afterUpperTok = afterUpperIdx < lowerTokens.length ? lowerTokens[afterUpperIdx] : '';
        if (
          DURATION_OR_COUNT_UNITS.has(afterUpperTok) ||
          Object.prototype.hasOwnProperty.call(CLINICAL_UNIT_MAP, afterUpperTok)
        ) {
          out.push(parsed.valueStr);
          out.push('to');
          if (Object.prototype.hasOwnProperty.call(CLINICAL_UNIT_MAP, afterUpperTok)) {
            out.push(`${upperRange.valueStr} ${CLINICAL_UNIT_MAP[afterUpperTok]}`);
            i = afterUpperIdx + 1;
          } else {
            out.push(upperRange.valueStr);
            i = afterUpperIdx;
          }
          continue;
        }
      }
    }

    if (DURATION_OR_COUNT_UNITS.has(nextTok) && (parsed.numValue !== 1 || PRECEDING_CLINICAL_NUMBER_CUES.has(prevTok))) {
      out.push(parsed.valueStr);
      i = nextIdx;
      continue;
    }

    // 7. Preceded by vital / drug cue (e.g. "pulse 84", "dolo 650", "pan 40") or compound number >= 20 or decimal
    const isCompoundOrDecimal =
      parsed.valueStr.includes('.') ||
      parsed.numValue >= 20 ||
      (parsed.wordCount >= 2 && parsed.numValue >= 10);
    if (isCompoundOrDecimal || (PRECEDING_CLINICAL_NUMBER_CUES.has(prevTok) && (parsed.numValue !== 1 || nextTok === 'day'))) {
      // Never convert standalone "one" unless clearly clinical
      if (parsed.numValue === 1 && !parsed.valueStr.includes('.') && !Object.prototype.hasOwnProperty.call(CLINICAL_UNIT_MAP, nextTok)) {
        out.push(rawTokens[i]);
        i++;
        continue;
      }
      out.push(parsed.valueStr);
      i = nextIdx;
      continue;
    }

    // Keep small ambiguous single-word numbers ("one", "two") as spoken text when no clinical context
    for (let k = i; k < nextIdx; k++) {
      out.push(rawTokens[k]);
    }
    i = nextIdx;
  }

  return out.join(' ');
}

function isPredominantlyUppercase(text) {
  const letters = String(text || '').match(/[A-Za-z]/g);
  if (!letters || letters.length === 0) return false;
  let upper = 0;
  for (const ch of letters) {
    if (ch >= 'A' && ch <= 'Z') upper++;
  }
  return upper / letters.length >= 0.85;
}

function shouldCapitalizeStart(previousText = '') {
  const prev = String(previousText || '');
  if (!prev || prev.trim().length === 0) return true;
  if (/(?:[.!?]\s*|\n\s*)$/.test(prev)) return true;
  return false;
}

function restoreClinicalAcronyms(text) {
  return String(text || '').replace(/\b([A-Za-z][A-Za-z0-9'-]*)\b/g, (word) => {
    const lower = word.toLowerCase();
    if (lower === 'i') return 'I';
    if (lower === "i'm") return "I'm";
    if (lower === "i've") return "I've";
    if (lower === "i'll") return "I'll";
    const mapped = CLINICAL_ACRONYMS.get(lower);
    if (mapped) return mapped;
    // Vertebral levels like L4, L5, C5, T12, S1
    if (/^[clts][1-9]\d?$/i.test(word) && Number(word.slice(1)) <= 12) {
      return word.toUpperCase();
    }
    return word;
  });
}

/**
 * Formats raw streaming ASR text (uppercase Zipformer tokens or mixed-case text) into clean,
 * clinical sentence-cased prose with spoken numbers/vitals/units normalized.
 * Leaves spoken dictation commands ("full stop", "comma", "new paragraph", "scratch that", "stop dictation")
 * intact so `parseDictationCommands()` executes them cleanly afterward.
 */
export function formatStreamingClinicalText(rawText, { previousText = '' } = {}) {
  const trimmed = String(rawText || '').replace(/\s+/g, ' ').trim();
  if (!trimmed) return '';

  const wasAllCaps = isPredominantlyUppercase(trimmed);
  let text = wasAllCaps ? trimmed.toLowerCase() : trimmed;

  text = normalizeSpokenClinicalNumbers(text);
  text = restoreClinicalAcronyms(text);

  if (wasAllCaps && shouldCapitalizeStart(previousText)) {
    text = text.replace(/^([a-z])/, (m) => m.toUpperCase());
  }

  return text;
}

// Trailing spoken command words/prefixes held back during LIVE partial streaming
// so commands never flash literally inside the patient's chart before completing!
const COMPLETE_HOLD_COMMANDS = new Set([
  'comma',
  'period',
  'colon',
  'semicolon',
  'semi colon',
  'full stop',
  'question mark',
  'exclamation mark',
  'exclamation point',
  'new line',
  'next line',
  'new paragraph',
  'next paragraph',
  'scratch that',
  'undo that',
  'delete that',
  'stop dictation',
  'stop recording',
  'end dictation',
  'end recording',
  'finish dictation',
  'finish recording',
  'open bracket',
  'close bracket',
  'open parenthesis',
  'close parenthesis',
]);

const PREFIX_HOLD_TOKENS = new Set([
  'full',
  'new',
  'next',
  'scratch',
  'undo',
  'delete',
  'stop',
  'end',
  'finish',
  'question',
  'exclamation',
  'semi',
  'open',
  'close',
]);

// Two-word command starter -> allowed second-word completions so partial mid-word commands
// like "new paragra", "stop dic", "full sto", "scratch th" NEVER flash in the clinical field!
const TWO_WORD_COMMAND_PARTNERS = Object.freeze({
  full: ['stop'],
  new: ['line', 'paragraph'],
  next: ['line', 'paragraph'],
  scratch: ['that'],
  undo: ['that'],
  delete: ['that'],
  stop: ['dictation', 'recording'],
  end: ['dictation', 'recording'],
  finish: ['dictation', 'recording'],
  question: ['mark'],
  exclamation: ['mark', 'point'],
  semi: ['colon'],
  open: ['bracket', 'parenthesis'],
  close: ['bracket', 'parenthesis'],
});

/**
 * Splits a partial streaming transcript into `{ stableRaw, heldBackRaw }` during live partials
 * so trailing spoken command prefixes ("stop", "scratch", "full", "new", "new paragra", "stop dic",
 * "stop dictation") do not prematurely appear as literal text before the command finishes or flushes.
 * Never call on finalized utterances (final utterances should execute all commands directly!).
 */
export function splitCommandHoldback(rawText) {
  const clean = String(rawText || '').replace(/\s+/g, ' ').trim();
  if (!clean) return { stableRaw: '', heldBackRaw: '' };

  const words = clean.split(' ');
  const len = words.length;
  const last1 = words[len - 1].toLowerCase().replace(/[^a-z]+/g, '');
  const prev1 = len >= 2 ? words[len - 2].toLowerCase().replace(/[^a-z]+/g, '') : '';
  const last2 = prev1 ? `${prev1} ${last1}` : '';

  // Hold back 2-word complete command at tail (e.g. "... clear full stop", "... scratch that", "... stop dictation")
  if (last2 && COMPLETE_HOLD_COMMANDS.has(last2)) {
    return {
      stableRaw: words.slice(0, len - 2).join(' '),
      heldBackRaw: words.slice(len - 2).join(' '),
    };
  }

  // Hold back 2-word partial command prefix at tail (e.g. "new paragra", "stop dic", "full sto", "scratch th")
  if (prev1 && last1 && Object.prototype.hasOwnProperty.call(TWO_WORD_COMMAND_PARTNERS, prev1)) {
    const partners = TWO_WORD_COMMAND_PARTNERS[prev1];
    if (partners.some((p) => p.startsWith(last1))) {
      return {
        stableRaw: words.slice(0, len - 2).join(' '),
        heldBackRaw: words.slice(len - 2).join(' '),
      };
    }
  }

  // Hold back 1-word command or 1-word prefix of a 2-word command at tail
  if (last1 && (COMPLETE_HOLD_COMMANDS.has(last1) || PREFIX_HOLD_TOKENS.has(last1))) {
    return {
      stableRaw: words.slice(0, len - 1).join(' '),
      heldBackRaw: words.slice(len - 1).join(' '),
    };
  }

  return { stableRaw: clean, heldBackRaw: '' };
}

/**
 * Computes the minimal suffix edit needed to transition `prevInserted` -> `nextTarget`
 * inside an active live utterance without flickering already-typed prefix characters.
 */
export function computeIncrementalTextDiff(prevInserted, nextTarget) {
  const prev = String(prevInserted ?? '');
  const next = String(nextTarget ?? '');
  if (prev === next) {
    return { commonPrefixLen: prev.length, deleteBeforeCount: 0, insertText: '', noOp: true };
  }
  const minLen = Math.min(prev.length, next.length);
  let common = 0;
  while (common < minLen && prev.charCodeAt(common) === next.charCodeAt(common)) {
    common++;
  }
  return {
    commonPrefixLen: common,
    deleteBeforeCount: prev.length - common,
    insertText: next.slice(common),
    noOp: false,
  };
}

/**
 * Safely locates the exact span for background Whisper polish inside a textarea/input value.
 * - Prefers the exact recorded `expectedStart` offset so short repeated phrases ("Normal.")
 *   never overwrite a later utterance.
 * - Refuses to overlap protected later/active utterance spans, active user selections, or a
 *   caret moved inside the utterance for manual editing.
 * - Deduplicates trailing punctuation when the next character already supplies the same mark
 *   (prevents "Bilateral lungs are clear.." when Utterance 2 was spoken "Full stop").
 */
export function resolvePolishReplacementSpan({
  val = '',
  oldText = '',
  polishedText = '',
  expectedStart = null,
  selStart = null,
  selEnd = null,
  protectedSpans = [],
  extraBaseDelete = 0,
} = {}) {
  const full = String(val ?? '');
  const oldStr = String(oldText ?? '');
  let nextStr = String(polishedText ?? '');
  if (!oldStr || !nextStr) return { found: false, reason: 'EMPTY' };

  const curEnd = typeof selEnd === 'number' && Number.isFinite(selEnd) ? selEnd : full.length;
  const curStart = typeof selStart === 'number' && Number.isFinite(selStart) ? selStart : curEnd;
  const spans = Array.isArray(protectedSpans) ? protectedSpans : [];

  const overlapsProtected = (s, e) =>
    spans.some(([ps, pe]) => typeof ps === 'number' && typeof pe === 'number' && s < pe && e > ps);

  let absStart = -1;
  if (
    typeof expectedStart === 'number' &&
    Number.isInteger(expectedStart) &&
    expectedStart >= 0 &&
    expectedStart + oldStr.length <= full.length &&
    full.slice(expectedStart, expectedStart + oldStr.length) === oldStr &&
    !overlapsProtected(expectedStart, expectedStart + oldStr.length)
  ) {
    absStart = expectedStart;
  } else if (typeof expectedStart === 'number' && Number.isInteger(expectedStart) && expectedStart >= 0) {
    // Allow small drift (±64 chars) if an earlier edit shifted offsets, picking closest non-overlapping match
    const winStart = Math.max(0, expectedStart - 64);
    const winEnd = Math.min(full.length, expectedStart + oldStr.length + 64);
    let searchFrom = winStart;
    let bestDist = Infinity;
    while (searchFrom <= winEnd - oldStr.length) {
      const idx = full.indexOf(oldStr, searchFrom);
      if (idx === -1 || idx + oldStr.length > winEnd) break;
      if (!overlapsProtected(idx, idx + oldStr.length)) {
        const dist = Math.abs(idx - expectedStart);
        if (dist < bestDist) {
          bestDist = dist;
          absStart = idx;
        }
      }
      searchFrom = idx + 1;
    }
  } else {
    const winStart = Math.max(0, curEnd - oldStr.length - 320);
    let searchEnd = curEnd;
    while (searchEnd >= winStart + oldStr.length) {
      const idx = full.lastIndexOf(oldStr, searchEnd - oldStr.length);
      if (idx < winStart) break;
      if (!overlapsProtected(idx, idx + oldStr.length)) {
        absStart = idx;
        break;
      }
      searchEnd = idx;
    }
  }

  if (absStart < 0) return { found: false, reason: 'SPAN_NOT_FOUND' };

  const absEnd = absStart + oldStr.length;

  // Guard against touching an active non-collapsed user selection or a caret placed inside this span
  const hasSelection = curStart !== curEnd;
  if (hasSelection) {
    if (curStart < absEnd && curEnd > absStart) {
      return { found: false, reason: 'SELECTION_OVERLAP' };
    }
  } else if (curEnd > absStart && curEnd < absEnd) {
    return { found: false, reason: 'CARET_INSIDE_SPAN' };
  }

  // Deduplicate trailing punctuation if the very next character already has that punctuation
  const charAfter = full.charAt(absEnd);
  if (charAfter && /^[.,;!?]$/.test(charAfter) && nextStr.endsWith(charAfter)) {
    nextStr = nextStr.slice(0, -1);
  }
  if (!nextStr || (nextStr === oldStr && !(extraBaseDelete > 0))) {
    return { found: false, reason: 'NO_OP_AFTER_DEDUP' };
  }

  let effectiveStart = absStart;
  const trimBase = Math.max(0, Number(extraBaseDelete || 0));
  if (trimBase > 0 && effectiveStart >= trimBase && !overlapsProtected(effectiveStart - trimBase, absEnd)) {
    if (!(hasSelection && curStart < absEnd && curEnd > effectiveStart - trimBase) && !(curEnd > effectiveStart - trimBase && curEnd < absEnd)) {
      effectiveStart -= trimBase;
    }
  }

  const deltaLen = nextStr.length - (absEnd - effectiveStart);
  const nextSelStart = curStart >= absEnd ? Math.max(0, curStart + deltaLen) : curStart;
  const nextSelEnd = curEnd >= absEnd ? Math.max(0, curEnd + deltaLen) : curEnd;

  return {
    found: true,
    absStart: effectiveStart,
    absEnd,
    polishedText: nextStr,
    deltaLen,
    wasAtCaret: !hasSelection && absEnd === curEnd,
    nextSelStart,
    nextSelEnd,
  };
}
