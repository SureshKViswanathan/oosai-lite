/**
 * OOSAI-Lite v2.0 Context-Anchor Indian Pharmacy Brand Formulary Matcher
 * Pure ESM — zero runtime dependencies, runs identically in browser extension,
 * Node backend, and unit tests. Performance target: < 5 ms per utterance on 5,000+ entries.
 *
 * Core Design:
 * - Only inspects 1-to-3 token slots adjacent to clinical prefix anchors
 *   (Tab/Tablet/Cap/Syp/Inj/Start/Continue/Prescribe/Advise/Stop/Add...) or suffix
 *   dosage/form anchors (rotacaps/inhaler/nasal spray/respules/drops/mg/mcg/ml/puffs/OD/BD/TDS/SOS/HS...).
 * - Ordinary prose lacking clinical anchors is NEVER touched.
 * - Uses Double-Metaphone + Indian-English Acoustic Substitution Cost Matrix
 *   (f<->ph, v<->w, t<->d, th<->t, r<->l, c/k<->g, s<->z/sh, non-rhotic r, space collapse)
 *   constrained by compatible dosage `form` when known.
 * - Safety & Confidence Policy:
 *   * Auto-apply ONLY when score >= 0.90 AND gap to #2 >= 0.08 AND NOT in an ISMP LASA pair.
 *   * Emit Amber Confidence `suggestions` for 0.76 <= score < 0.90 OR any LASA conflict.
 *   * Never silently mutate numeric strength/dose tokens (e.g. GP1 vs GP2, 40 vs 20).
 */

export const CLINICAL_ANCHOR_FORMS = Object.freeze({
  FORMS: Object.freeze([
    'tablet',
    'capsule',
    'rotacaps',
    'inhaler',
    'nasal_spray',
    'respules',
    'syrup',
    'drops',
    'injection',
    'ointment',
    'cream',
    'gel',
    'powder',
    'sachet',
  ]),
  PREFIX_FORM_ANCHORS: Object.freeze({
    tab: 'tablet',
    tabs: 'tablet',
    tablet: 'tablet',
    tablets: 'tablet',
    cap: 'capsule',
    caps: 'capsule',
    capsule: 'capsule',
    capsules: 'capsule',
    syp: 'syrup',
    syrup: 'syrup',
    susp: 'syrup',
    suspension: 'syrup',
    inj: 'injection',
    injection: 'injection',
    oint: 'ointment',
    ointment: 'ointment',
    cream: 'cream',
    gel: 'gel',
    drops: 'drops',
    drop: 'drops',
    inhaler: 'inhaler',
    rotacap: 'rotacaps',
    rotacaps: 'rotacaps',
    respule: 'respules',
    respules: 'respules',
    sachet: 'sachet',
    powder: 'powder',
    spray: 'nasal_spray',
  }),
  PREFIX_ACTION_ANCHORS: Object.freeze([
    'start',
    'started',
    'continue',
    'continued',
    'prescribe',
    'prescribed',
    'advise',
    'advised',
    'stop',
    'stopped',
    'add',
    'added',
    'rx',
    'take',
    'give',
    'use',
    'apply',
    'inhale',
    'nebulize',
    'nebulise',
  ]),
  SUFFIX_FORM_ANCHORS: Object.freeze({
    rotacaps: 'rotacaps',
    rotacap: 'rotacaps',
    rotocaps: 'rotacaps',
    rotocap: 'rotacaps',
    rotocats: 'rotacaps',
    'rhota caps': 'rotacaps',
    'rhota cap': 'rotacaps',
    'rota caps': 'rotacaps',
    'rota cap': 'rotacaps',
    'roto caps': 'rotacaps',
    'rotor caps': 'rotacaps',
    'rotor cap': 'rotacaps',
    inhaler: 'inhaler',
    inhalers: 'inhaler',
    'in haler': 'inhaler',
    'in hailer': 'inhaler',
    'and halo': 'inhaler',
    'in halo': 'inhaler',
    'an halo': 'inhaler',
    'nasal spray': 'nasal_spray',
    "nasal's prey": 'nasal_spray',
    'nasals prey': 'nasal_spray',
    'nasal sprey': 'nasal_spray',
    'nasal spay': 'nasal_spray',
    spray: 'nasal_spray',
    sprays: 'nasal_spray',
    respules: 'respules',
    respule: 'respules',
    rispules: 'respules',
    respuls: 'respules',
    'res pules': 'respules',
    'rest pules': 'respules',
    'risk fuels': 'respules',
    drops: 'drops',
    drop: 'drops',
    'eye drops': 'drops',
    'ear drops': 'drops',
    'nasal drops': 'drops',
    ointment: 'ointment',
    oint: 'ointment',
    cream: 'cream',
    gel: 'gel',
    syrup: 'syrup',
    syp: 'syrup',
    suspension: 'syrup',
    tablet: 'tablet',
    tablets: 'tablet',
    tab: 'tablet',
    tabs: 'tablet',
    capsule: 'capsule',
    capsules: 'capsule',
    cap: 'capsule',
    caps: 'capsule',
    injection: 'injection',
    inj: 'injection',
    sachet: 'sachet',
    sachets: 'sachet',
    powder: 'powder',
    puffs: 'inhaler',
    puff: 'inhaler',
  }),
  SUFFIX_DOSAGE_ANCHORS: Object.freeze([
    'mg',
    'mcg',
    'ml',
    'gm',
    'iu',
    'milligrams',
    'milligram',
    'micrograms',
    'microgram',
    'milliliters',
    'milliliter',
    'millilitres',
    'millilitre',
    'grams',
    'gram',
    'units',
    'puffs',
    'puff',
    'sprays',
    'spray',
    'drops',
    'drop',
    'od',
    'bd',
    'bid',
    'tds',
    'tid',
    'qid',
    'sos',
    'hs',
    'stat',
    'prn',
    'as so as',
    'once daily',
    'twice daily',
    'thrice daily',
    'at night',
    'at bedtime',
    'before food',
    'after food',
  ]),
  GARBLED_FORM_NORMALIZATIONS: Object.freeze({
    'rhota caps': 'Rotacaps',
    'rhota cap': 'Rotacaps',
    'rota caps': 'Rotacaps',
    'rota cap': 'Rotacaps',
    'roto caps': 'Rotacaps',
    'rotor caps': 'Rotacaps',
    'rotor cap': 'Rotacaps',
    rotocaps: 'Rotacaps',
    rotocap: 'Rotacaps',
    rotocats: 'Rotacaps',
    "nasal's prey": 'nasal spray',
    'nasals prey': 'nasal spray',
    'nasal sprey': 'nasal spray',
    'nasal spay': 'nasal spray',
    'in haler': 'Inhaler',
    'in hailer': 'Inhaler',
    'and halo': 'Inhaler',
    'in halo': 'Inhaler',
    'an halo': 'Inhaler',
    rispules: 'Respules',
    respuls: 'Respules',
    'res pules': 'Respules',
    'rest pules': 'Respules',
    'risk fuels': 'Respules',
    'as so as': 'SOS',
  }),
});

const FORM_SET = new Set(CLINICAL_ANCHOR_FORMS.FORMS);
const PREFIX_ACTION_SET = new Set(CLINICAL_ANCHOR_FORMS.PREFIX_ACTION_ANCHORS);
const DOSAGE_UNIT_SINGLE_SET = new Set([
  'mg', 'mcg', 'ml', 'gm', 'iu', 'units', 'puffs', 'puff', 'sprays', 'spray',
  'od', 'bd', 'bid', 'tds', 'tid', 'qid', 'sos', 'hs', 'stat', 'prn',
]);

// Compatible forms map: when a suffix like "puffs" appears, inhaler & rotacaps are both compatible;
// when "capsule" prefix is used for rotacaps, allow rotacaps as secondary match.
const COMPATIBLE_FORMS = Object.freeze({
  tablet: new Set(['tablet', 'capsule']),
  capsule: new Set(['capsule', 'tablet', 'rotacaps']),
  rotacaps: new Set(['rotacaps', 'inhaler']),
  inhaler: new Set(['inhaler', 'rotacaps']),
  nasal_spray: new Set(['nasal_spray', 'drops']),
  respules: new Set(['respules', 'inhaler']),
  syrup: new Set(['syrup', 'drops']),
  drops: new Set(['drops', 'nasal_spray', 'syrup']),
  injection: new Set(['injection']),
  ointment: new Set(['ointment', 'cream', 'gel']),
  cream: new Set(['cream', 'ointment', 'gel']),
  gel: new Set(['gel', 'cream', 'ointment']),
  powder: new Set(['powder', 'sachet']),
  sachet: new Set(['sachet', 'powder']),
});

// Everyday English & non-drug clinical words that should NEVER be rewritten when standing alone
// without a strong drug-form/dosage suffix anchor.
const NON_DRUG_STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'for', 'of', 'to', 'in', 'on', 'at', 'by', 'with', 'from',
  'as', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'have', 'has', 'had', 'do', 'does',
  'did', 'will', 'would', 'shall', 'should', 'can', 'could', 'may', 'might', 'must', 'this',
  'that', 'these', 'those', 'it', 'its', 'he', 'she', 'they', 'we', 'you', 'his', 'her', 'their',
  'my', 'our', 'your', 'not', 'no', 'nor', 'nil', 'none', 'if', 'then', 'than', 'but', 'so',
  'very', 'just', 'only', 'also', 'both', 'all', 'any', 'some', 'more', 'most', 'less', 'least',
  'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'half', 'quarter',
  'daily', 'weekly', 'monthly', 'morning', 'evening', 'night', 'bedtime', 'before', 'after',
  'food', 'meals', 'meal', 'water', 'warm', 'cold', 'hot', 'days', 'day', 'weeks', 'week',
  'months', 'month', 'hours', 'hour', 'minutes', 'minute', 'times', 'time', 'needed', 'regular',
  'normal', 'abnormal', 'mild', 'moderate', 'severe', 'acute', 'chronic', 'stable', 'clear',
  'diet', 'exercise', 'walk', 'walking', 'rest', 'sleep', 'smoking', 'alcohol', 'salt', 'sugar',
  'oil', 'fluids', 'hydration', 'gargles', 'steam', 'inhalation', 'physiotherapy', 'monitoring',
  'follow', 'followup', 'review', 'plan', 'advice', 'treatment', 'therapy', 'care', 'lifestyle',
  'restriction', 'control', 'check', 'chart', 'log', 'blood', 'pressure', 'pulse', 'heart',
  'lungs', 'lung', 'chest', 'pain', 'fever', 'cough', 'breath', 'breathing', 'wheeze', 'wheezing',
  'rhonchi', 'murmurs', 'murmur', 'patient', 'history', 'system', 'cardiovascular', 'respiratory',
  'bilateral', 'unilateral', 'left', 'right', 'upper', 'lower', 'equal', 'entry', 'air', 'entry',
  'scattered', 'sounds', 'heard', 'present', 'absent', 'negative', 'positive', 'possible',
  'clean', 'room', 'flow', 'mist', 'court', 'hearing', 'valley', 'hill', 'today', 'tomorrow',
  'yesterday', 'immediately', 'gradually', 'slowly', 'well', 'good', 'better', 'worse', 'same',
  'other', 'another', 'next', 'last', 'first', 'second', 'third', 'new', 'old', 'high', 'low',
  'oral', 'topical', 'local', 'nasal', 'eye', 'ear', 'skin', 'mouth', 'throat', 'rinse',
  'thoroughly', 'avoid', 'dust', 'smoke', 'triggers', 'allergic', 'rhinitis', 'asthma', 'viral',
  'nebulization', 'oxygen', 'investigation', 'investigations', 'report', 'scan', 'xray', 'view',
  'absolute', 'eosinophil', 'count', 'total', 'serum', 'ige', 'elevation', 'compression',
  'mobilization', 'weight', 'loss', 'reduction', 'cessation', 'counseling', 'counselling',
  'medication', 'medications', 'medicine', 'medicines', 'drug', 'drugs', 'dose', 'dosage',
  'current', 'existing', 'previous', 'prior', 'same', 'all', 'above', 'below',
  'saline', 'dextrose', 'ringer', 'lactate', 'protein', 'compress', 'pillow', 'reassurance',
  'sessions', 'foods', 'food', 'rich', 'brisk', 'aerobic', 'foot', 'annual', 'fundus',
  'fundoscopy', 'tobacco', 'consumption', 'completely', 'urgently', 'frequently', 'symptoms',
  'worsen', 'nebulizer', 'rotahaler', 'spacer', 'technique', 'demonstrated', 'precautions',
  'nutrition', 'portion', 'complex', 'carbohydrates', 'inspection', 'home', 'adherence',
  'skipping', 'doses', 'empty', 'stomach', 'breakfast', 'lunch', 'dinner', 'afternoon',
  'sponging', 'tepid', 'lukewarm', 'gargle', 'humidifier', 'exercises', 'stretching',
  'bandage', 'splint', 'brace', 'cast', 'sling', 'collar', 'dressing', 'sutures', 'wound',
  'ice', 'pack', 'heat', 'massage', 'traction', 'posture', 'footwear', 'hygiene', 'wash',
  'brush', 'eyes', 'ears', 'nose', 'sinus', 'neck', 'back', 'knee', 'ankle', 'wrist', 'elbow',
  'shoulder', 'hip', 'spine', 'lumbar', 'cervical', 'thoracic', 'abdomen', 'pelvis', 'liver',
  'spleen', 'kidney', 'kidneys', 'bladder', 'bowel', 'colon', 'rectum', 'brain', 'nerve',
  'muscle', 'joint', 'bone', 'tendon', 'artery', 'vein', 'valve', 'aorta', 'trachea', 'pleura',
  'lobe', 'wall', 'fluid', 'mass', 'lesion', 'nodule', 'cyst', 'stone', 'polyp', 'ulcer',
  'hernia', 'fracture', 'edema', 'swelling', 'bleeding', 'infection', 'inflammation', 'effusion',
  'pneumothorax', 'cardiomegaly', 'consolidation', 'collapse', 'stenosis', 'ischemia', 'infarct',
]);

// Built-in canonical ISMP LASA drug names so even custom/imported entries lacking lasaGroup stay protected
const BUILTIN_LASA_MAP = new Map([
  ['prednisone', 'prednisone-prednisolone'],
  ['prednisolone', 'prednisone-prednisolone'],
  ['metformin', 'metformin-metronidazole'],
  ['metronidazole', 'metformin-metronidazole'],
  ['celexa', 'celexa-celebrex'],
  ['celebrex', 'celexa-celebrex'],
  ['hydralazine', 'hydralazine-hydroxyzine'],
  ['hydroxyzine', 'hydralazine-hydroxyzine'],
  ['dopamine', 'dopamine-dobutamine'],
  ['dobutamine', 'dopamine-dobutamine'],
  ['ephedrine', 'ephedrine-epinephrine'],
  ['epinephrine', 'ephedrine-epinephrine'],
  ['humalog', 'humalog-humulin'],
  ['humulin', 'humalog-humulin'],
  ['novolog', 'novolog-novolin'],
  ['novolin', 'novolog-novolin'],
  ['lamictal', 'lamictal-lamisil'],
  ['lamisil', 'lamictal-lamisil'],
  ['zyrtec', 'zyrtec-zyprexa'],
  ['zyprexa', 'zyrtec-zyprexa'],
  ['clonidine', 'clonidine-klonopin'],
  ['klonopin', 'clonidine-klonopin'],
  ['clonazepam', 'clonazepam-clozapine'],
  ['clozapine', 'clonazepam-clozapine'],
  ['vinblastine', 'vinblastine-vincristine'],
  ['vincristine', 'vinblastine-vincristine'],
  ['chlorpromazine', 'chlorpromazine-chlorpropamide'],
  ['chlorpropamide', 'chlorpromazine-chlorpropamide'],
  ['carboplatin', 'carboplatin-cisplatin'],
  ['cisplatin', 'carboplatin-cisplatin'],
  ['glipizide', 'glipizide-glyburide'],
  ['glyburide', 'glipizide-glyburide'],
  ['tramadol', 'tramadol-trazodone'],
  ['trazodone', 'tramadol-trazodone'],
  ['cefazolin', 'cefazolin-ceftriaxone'],
  ['ceftriaxone', 'cefazolin-ceftriaxone'],
  ['lasix', 'lasix-losec'],
  ['losec', 'lasix-losec'],
  ['zoloft', 'zoloft-zocor'],
  ['zocor', 'zoloft-zocor'],
  ['losartan', 'losartan-lovastatin'],
  ['lovastatin', 'losartan-lovastatin'],
  ['aldactone', 'aldactone-aldomet'],
  ['aldomet', 'aldactone-aldomet'],
  ['morphine', 'morphine-hydromorphone'],
  ['hydromorphone', 'morphine-hydromorphone'],
  ['acitrom', 'acitrom-azithromycin'],
  ['warfarin', 'warfarin-high-alert'],
]);

const FORM_SYNONYMS = {
  tab: 'tablet',
  tabs: 'tablet',
  tablets: 'tablet',
  cap: 'capsule',
  caps: 'capsule',
  capsules: 'capsule',
  rotacap: 'rotacaps',
  rotocaps: 'rotacaps',
  mdi: 'inhaler',
  dpi: 'inhaler',
  inhalers: 'inhaler',
  spray: 'nasal_spray',
  'nasal spray': 'nasal_spray',
  nasalspray: 'nasal_spray',
  respule: 'respules',
  syp: 'syrup',
  suspension: 'syrup',
  susp: 'syrup',
  liquid: 'syrup',
  drop: 'drops',
  'eye drops': 'drops',
  'ear drops': 'drops',
  'nasal drops': 'drops',
  inj: 'injection',
  iv: 'injection',
  im: 'injection',
  oint: 'ointment',
  lotion: 'cream',
  sachets: 'sachet',
  granules: 'sachet',
};

export function normalizeForm(raw) {
  const s = String(raw || '').trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
  if (!s) return 'tablet';
  const underscore = s.replace(/\s+/g, '_');
  if (FORM_SET.has(underscore)) return underscore;
  if (FORM_SYNONYMS[s]) return FORM_SYNONYMS[s];
  if (FORM_SYNONYMS[underscore]) return FORM_SYNONYMS[underscore];
  return 'tablet';
}

/**
 * Normalizes a raw formulary entry into the strict v2.0 contract:
 * `{ brand, generic, form, strengths, specialty, lasaGroup, aliases }`
 */
export function normalizeFormularyEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const brand = String(raw.brand ?? raw.name ?? '').trim().replace(/\s+/g, ' ');
  if (!brand || brand.length < 2 || brand.length > 80) return null;

  const generic = String(raw.generic ?? raw.moleculeNames ?? raw.molecule ?? '').trim().replace(/\s+/g, ' ');
  const form = normalizeForm(raw.form ?? raw.dosageForm ?? raw.productCategoryName ?? 'tablet');

  let strengths = [];
  if (Array.isArray(raw.strengths)) {
    strengths = raw.strengths.map((s) => String(s ?? '').trim()).filter(Boolean);
  } else if (typeof raw.strengths === 'string' && raw.strengths.trim()) {
    strengths = raw.strengths.split(/[|;,]/).map((s) => s.trim()).filter(Boolean);
  } else if (raw.strength) {
    strengths = [String(raw.strength).trim()].filter(Boolean);
  }
  strengths = [...new Set(strengths)];

  const specialty =
    String(raw.specialty ?? 'general-medicine')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-') || 'general-medicine';

  const brandLower = brand.toLowerCase();
  const baseWord = brandLower.split(/[\s-]+/)[0];
  let lasaGroup = raw.lasaGroup ?? raw.lasa_group ?? null;
  if (lasaGroup !== null && lasaGroup !== undefined) {
    lasaGroup = String(lasaGroup).trim() || null;
  }
  if (!lasaGroup) {
    lasaGroup = BUILTIN_LASA_MAP.get(brandLower) || BUILTIN_LASA_MAP.get(baseWord) || null;
  }

  let aliases = [];
  if (Array.isArray(raw.aliases)) {
    aliases = raw.aliases.map((a) => String(a ?? '').trim()).filter(Boolean);
  } else if (typeof raw.aliases === 'string' && raw.aliases.trim()) {
    aliases = raw.aliases.split(/[|;]/).map((a) => a.trim()).filter(Boolean);
  }
  aliases = [...new Set(aliases.filter((a) => a.toLowerCase() !== brandLower))];

  return {
    brand,
    generic,
    form,
    strengths,
    specialty,
    lasaGroup,
    aliases,
  };
}

/**
 * Indian-English phonetic normalization for acoustic comparison.
 * Collapses spaces/hyphens and normalizes common Indian-English / Whisper phoneme conflations.
 */
function toIndianPhoneticNorm(str) {
  const words = String(str ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return '';
  const normWords = words.map((w) => {
    let s = w
      .replace(/ph/g, 'f')
      .replace(/th/g, 't')
      .replace(/dh/g, 'd')
      .replace(/bh/g, 'b')
      .replace(/kh/g, 'k')
      .replace(/gh/g, 'g')
      .replace(/ck/g, 'k')
      .replace(/qu/g, 'k')
      .replace(/q/g, 'k')
      .replace(/wh/g, 'v')
      .replace(/wr/g, 'r')
      .replace(/kn/g, 'n')
      .replace(/ow/g, 'o')
      .replace(/ou/g, 'o')
      .replace(/au/g, 'o')
      .replace(/aw/g, 'o')
      .replace(/oo/g, 'u')
      .replace(/ee/g, 'i')
      .replace(/ea/g, 'i')
      .replace(/ie/g, 'i')
      .replace(/ei/g, 'i')
      .replace(/ae/g, 'e')
      .replace(/oe/g, 'o')
      .replace(/ai/g, 'e')
      .replace(/y/g, 'i')
      .replace(/c(?=[ei])/g, 's')
      .replace(/c/g, 'k')
      .replace(/x/g, 'ks')
      .replace(/sh/g, 's')
      .replace(/zh/g, 'z')
      .replace(/w/g, 'v')
      .replace(/([a-z])\1+/g, '$1');
    if (s.length > 4 && s.endsWith('e') && !/[aeiou]e$/.test(s)) {
      s = s.slice(0, -1);
    }
    return s;
  });
  return normWords.join('').replace(/([a-z])\1+/g, '$1');
}

/**
 * Compact Double-Metaphone (primary + alternate keys) tuned for drug names & Indian-English acoustics.
 */
function doubleMetaphone(raw) {
  const s = String(raw ?? '')
    .toLowerCase()
    .replace(/[^a-z]/g, '');
  if (!s) return ['', ''];

  let pri = '';
  let alt = '';
  const len = s.length;
  let i = 0;

  // Skip silent initial pairs
  if (/^(?:gn|kn|pn|wr|ps)/.test(s)) {
    i = 1;
  }

  while (i < len && (pri.length < 10 || alt.length < 10)) {
    const ch = s[i];
    const next = s[i + 1] || '';
    const prev = i > 0 ? s[i - 1] : '';

    if ('aeiouy'.includes(ch)) {
      if (i === 0) {
        pri += 'A';
        alt += 'A';
      }
      i++;
      continue;
    }

    switch (ch) {
      case 'b':
        pri += 'P';
        alt += 'P';
        i += next === 'b' ? 2 : 1;
        break;
      case 'c':
        if (next === 'h') {
          pri += 'K';
          alt += 'X';
          i += 2;
        } else if ('eiy'.includes(next)) {
          pri += 'S';
          alt += 'S';
          i += 1;
        } else {
          pri += 'K';
          alt += 'K';
          i += next === 'c' || next === 'k' ? 2 : 1;
        }
        break;
      case 'd':
        if (next === 'g' && 'eiy'.includes(s[i + 2] || '')) {
          pri += 'J';
          alt += 'J';
          i += 2;
        } else {
          pri += 'T';
          alt += 'T';
          i += next === 'd' || next === 'h' ? 2 : 1;
        }
        break;
      case 'f':
        pri += 'F';
        alt += 'F';
        i += next === 'f' ? 2 : 1;
        break;
      case 'g':
        if (next === 'h') {
          if (i > 0 && !'aeiouy'.includes(prev)) {
            pri += 'K';
            alt += 'K';
          } else if (i === 0) {
            pri += 'K';
            alt += 'K';
          }
          i += 2;
        } else if ('eiy'.includes(next)) {
          pri += 'J';
          alt += 'K';
          i += 1;
        } else {
          pri += 'K';
          alt += 'K';
          i += next === 'g' ? 2 : 1;
        }
        break;
      case 'h':
        if ((i === 0 || 'aeiouy'.includes(prev)) && 'aeiouy'.includes(next)) {
          pri += 'H';
          alt += 'H';
        }
        i++;
        break;
      case 'j':
        pri += 'J';
        alt += 'J';
        i += next === 'j' ? 2 : 1;
        break;
      case 'k':
        pri += 'K';
        alt += 'K';
        i += next === 'k' || next === 'h' ? 2 : 1;
        break;
      case 'l':
        pri += 'L';
        alt += 'L';
        i += next === 'l' ? 2 : 1;
        break;
      case 'm':
        pri += 'M';
        alt += 'M';
        i += next === 'm' ? 2 : 1;
        break;
      case 'n':
        pri += 'N';
        alt += 'N';
        i += next === 'n' ? 2 : 1;
        break;
      case 'p':
        if (next === 'h') {
          pri += 'F';
          alt += 'F';
          i += 2;
        } else {
          pri += 'P';
          alt += 'P';
          i += next === 'p' ? 2 : 1;
        }
        break;
      case 'q':
        pri += 'K';
        alt += 'K';
        i += next === 'q' ? 2 : 1;
        break;
      case 'r':
        pri += 'R';
        // Non-rhotic Indian English: post-vocalic r before consonant can drop in alt key
        if (!('aeiouy'.includes(prev) && next && !'aeiouy'.includes(next))) {
          alt += 'R';
        }
        i += next === 'r' ? 2 : 1;
        break;
      case 's':
        if (next === 'h') {
          pri += 'X';
          alt += 'S';
          i += 2;
        } else {
          pri += 'S';
          alt += 'S';
          i += next === 's' ? 2 : 1;
        }
        break;
      case 't':
        if (next === 'h') {
          pri += 'T';
          alt += '0';
          i += 2;
        } else if (next === 'i' && (s[i + 2] === 'o' || s[i + 2] === 'a')) {
          pri += 'X';
          alt += 'X';
          i += 3;
        } else {
          pri += 'T';
          alt += 'T';
          i += next === 't' ? 2 : 1;
        }
        break;
      case 'v':
      case 'w':
        pri += 'V';
        alt += 'F';
        i += next === ch ? 2 : 1;
        break;
      case 'x':
        pri += 'KS';
        alt += 'KS';
        i++;
        break;
      case 'z':
        pri += i === 0 ? 'Z' : 'S';
        alt += 'S';
        i += next === 'z' ? 2 : 1;
        break;
      default:
        i++;
        break;
    }
  }

  return [pri.slice(0, 10), alt.slice(0, 10)];
}

function isVowel(ch) {
  return ch === 'a' || ch === 'e' || ch === 'i' || ch === 'o' || ch === 'u';
}

function isDigit(ch) {
  return ch >= '0' && ch <= '9';
}

function indianSubCost(ca, cb, isInitial, isFinal) {
  if (ca === cb) return 0;
  // Digits NEVER softly substitute into different digits or letters!
  if (isDigit(ca) || isDigit(cb)) return 1.8;

  if (isVowel(ca) && isVowel(cb)) return 0.25;
  if (isVowel(ca) || isVowel(cb)) return 0.90;

  const pair = ca < cb ? ca + cb : cb + ca;
  // High-frequency Indian-English acoustic confusions
  if (pair === 'dt') return isInitial ? 0.30 : 0.20;
  if (pair === 'gk') return isInitial ? 0.30 : 0.22;
  if (pair === 'fv') return 0.22;
  // Voiced/unvoiced sibilant z <-> s (kept distinct so Zifi beats Cefi and Pantocid beats Pantazee)
  if (pair === 'sz') return isInitial ? 0.42 : 0.24;
  // Indian-English aspirated bilabial p <-> ph/f (e.g. Pantocid <-> Phantocid/Fantosid, Pan <-> fan)
  if (pair === 'fp') return isInitial ? 0.28 : 0.24;
  if (pair === 'bp') return isInitial ? 0.32 : 0.25;
  if (pair === 'lr') return 0.30;
  if (pair === 'mn') return 0.30;
  // Indian-English alveolar tap / flapped r <-> t/d (e.g. Foracort <-> photocaut)
  if (pair === 'rt' || pair === 'dr') return isInitial ? 0.55 : 0.34;
  // Voiceless stop confusions (e.g. Asthalin <-> as clean: t <-> k)
  if (pair === 'kt') return isInitial ? 0.50 : 0.38;
  if (pair === 'pt') return 0.65;
  // Unreleased word-final voiceless stop confusion (p <-> k, e.g. betal up -> Betaloc),
  // whereas syllable-onset interior k vs p stays distinct (separates Amlokind vs Amlopin!)
  if (pair === 'kp') return isFinal ? 0.50 : 1.0;
  // Sibilant / affricate proximity
  if (pair === 'js' || pair === 'st') return 0.55;
  return 1.0;
}

function indianDelInsCost(str, idx) {
  const ch = str[idx];
  if (isDigit(ch)) return 1.5;
  if (isVowel(ch)) return 0.32;
  if (ch === 'h') return 0.20;
  // Non-rhotic Indian English: post-vocalic 'r' before consonant or word-end is often dropped
  if (ch === 'r' && idx > 0 && isVowel(str[idx - 1])) {
    const next = str[idx + 1] || '';
    if (!next || !isVowel(next)) return 0.22;
  }
  // Post-nasal word-final coronal stop deletion (nd -> n, nt -> n, e.g. Amlokind -> Amlokin, Asthakind -> Asthakin)
  if (idx === str.length - 1 && str.length >= 6 && (ch === 'd' || ch === 't') && str[idx - 1] === 'n') {
    return 0.22;
  }
  // Word-final coronal consonant reduction (e.g. Rosuvas -> Rozuva)
  if (idx === str.length - 1 && str.length >= 7 && (ch === 'd' || ch === 's')) {
    return 0.45;
  }
  return 1.15;
}

// Unweighted bounded edit similarity on Indian-phonetic normalized strings (for clean gap separation)
function fastNormEditSim(a, b) {
  if (a === b) return 1;
  const m = a.length;
  const n = b.length;
  if (!m || !n) return 0;
  const maxLen = m > n ? m : n;
  if (Math.abs(m - n) > 4) return 0;
  ensureDpCapacity(n);
  for (let j = 0; j <= n; j++) dpPrev[j] = j;
  for (let i = 1; i <= m; i++) {
    dpCurr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      const del = dpPrev[j] + 1;
      const ins = dpCurr[j - 1] + 1;
      const sub = dpPrev[j - 1] + cost;
      dpCurr[j] = del < ins ? (del < sub ? del : sub) : (ins < sub ? ins : sub);
    }
    const tmp = dpPrev;
    dpPrev = dpCurr;
    dpCurr = tmp;
  }
  return Math.max(0, 1 - dpPrev[n] / maxLen);
}

// Reusable typed DP rows to avoid allocations in hot loops
let dpPrev = new Float32Array(128);
let dpCurr = new Float32Array(128);

function ensureDpCapacity(len) {
  if (len + 1 > dpPrev.length) {
    const nextSize = Math.max(len + 16, dpPrev.length * 2);
    dpPrev = new Float32Array(nextSize);
    dpCurr = new Float32Array(nextSize);
  }
}

/**
 * Computes normalized Indian-English acoustic distance in [0, 1] between two strings.
 * 0.0 = acoustically identical, 1.0 = maximally distant.
 */
export function indianPhoneticDistance(aRaw, bRaw) {
  const a = toIndianPhoneticNorm(aRaw);
  const b = toIndianPhoneticNorm(bRaw);
  if (!a && !b) return 0;
  if (!a || !b) return 1;
  if (a === b) return 0;

  const m = a.length;
  const n = b.length;
  ensureDpCapacity(n);

  dpPrev[0] = 0;
  for (let j = 1; j <= n; j++) {
    dpPrev[j] = dpPrev[j - 1] + indianDelInsCost(b, j - 1);
  }

  for (let i = 1; i <= m; i++) {
    dpCurr[0] = dpPrev[0] + indianDelInsCost(a, i - 1);
    const ca = a[i - 1];
    const delCostA = indianDelInsCost(a, i - 1);
    for (let j = 1; j <= n; j++) {
      const cb = b[j - 1];
      const sub = dpPrev[j - 1] + indianSubCost(ca, cb, i === 1 && j === 1, i === m && j === n);
      const del = dpPrev[j] + delCostA;
      const ins = dpCurr[j - 1] + indianDelInsCost(b, j - 1);
      dpCurr[j] = sub < del ? (sub < ins ? sub : ins) : del < ins ? del : ins;
    }
    const tmp = dpPrev;
    dpPrev = dpCurr;
    dpCurr = tmp;
  }

  const maxLen = Math.max(m, n);
  const dist = dpPrev[n] / maxLen;
  return dist > 1 ? 1 : +dist.toFixed(4);
}

function extractNumbers(str) {
  const m = String(str || '').match(/\d+(?:\.\d+)?/g);
  return m ? m.map((x) => x.replace(/\.0+$/, '')) : [];
}

function extractBigrams(str) {
  const out = [];
  if (!str || str.length < 2) return out;
  for (let i = 0; i < str.length - 1; i++) {
    out.push(str.slice(i, i + 2));
  }
  return out;
}

function addPosting(map, key, idx, maxLen = 400) {
  if (!key) return;
  let arr = map.get(key);
  if (!arr) {
    map.set(key, [idx]);
    return;
  }
  if (arr.length >= maxLen) return;
  if (arr[arr.length - 1] !== idx) arr.push(idx);
}

function generateDeletes1(str) {
  const out = [];
  for (let i = 0; i < str.length; i++) {
    out.push(str.slice(0, i) + str.slice(i + 1));
  }
  return out;
}

const HYPHEN_SUFFIX_FORM_RE = /^(.+?)-(rotacaps?|rotocaps?|inhalers?|respules?|rispules?|tablets?|capsules?|syrups?|drops?|sprays?)$/i;
const ATTACHED_UNIT_TOKEN_RE = /^(\d+(?:\.\d+)?)(mg|mcg|ml|gm|iu)$/i;

function tokenizeWithSpans(text) {
  const tokens = [];
  const re = /[A-Za-z0-9]+(?:[-'][A-Za-z0-9]+)*/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const raw = m[0];
    const start = m.index;
    const hf = raw.includes('-') ? HYPHEN_SUFFIX_FORM_RE.exec(raw) : null;
    const c0 = raw.charCodeAt(0);
    const au = !hf && c0 >= 48 && c0 <= 57 ? ATTACHED_UNIT_TOKEN_RE.exec(raw) : null;
    if (hf && hf[1].length >= 2) {
      // Split trailing hyphenated dosage form (e.g. "Dual-Arne-Respules" -> ["Dual-Arne", "Respules"])
      // so the form acts as a clean suffix anchor!
      const head = hf[1];
      const tail = hf[2];
      const tailStart = start + head.length + 1;
      tokens.push({ raw: head, lower: head.toLowerCase(), start, end: start + head.length });
      tokens.push({ raw: tail, lower: tail.toLowerCase(), start: tailStart, end: tailStart + tail.length });
    } else if (au) {
      // Split attached numeric+unit token (e.g. "40mg" -> ["40", "mg"], "5ml" -> ["5", "ml"])
      // preserving exact original character spans so brands like "Pan 40" match "fan 40mg" cleanly!
      const numPart = au[1];
      const unitPart = au[2];
      const unitStart = start + numPart.length;
      tokens.push({ raw: numPart, lower: numPart.toLowerCase(), start, end: unitStart });
      tokens.push({ raw: unitPart, lower: unitPart.toLowerCase(), start: unitStart, end: unitStart + unitPart.length });
    } else {
      tokens.push({
        raw,
        lower: raw.toLowerCase(),
        start,
        end: start + raw.length,
      });
    }
  }
  return tokens;
}

function hasSentenceBreakBetween(text, tokA, tokB) {
  const between = text.slice(tokA.end, tokB.start);
  return /[.,;:!?\n()[\]]/.test(between);
}

function hasPrefixAnchorBreakBetween(text, tokA, tokB) {
  const between = text.slice(tokA.end, tokB.start);
  // Allow optional single ASR comma or colon right after a strong dosage-form prefix
  // (e.g. "Continue tablet, Pyronom 50 mcg", "Continue tablet: Theronome 50 micrograms")
  if (/[.;!?\n()[\]]/.test(between)) return true;
  if ((between.includes(',') || between.includes(':')) && !CLINICAL_ANCHOR_FORMS.PREFIX_FORM_ANCHORS[tokA.lower]) {
    return true;
  }
  return false;
}

function hasHardBreakBetween(text, tokA, tokB) {
  const between = text.slice(tokA.end, tokB.start);
  return /[.!?\n]/.test(between);
}

function isNumericToken(tokLower) {
  return /^\d+(?:\.\d+)?(?:mg|mcg|ml|gm|g|iu|%)?$/.test(tokLower);
}

function extractTokenNumericPrefix(tokLower) {
  const m = /^(\d+(?:\.\d+)?)/.exec(tokLower);
  return m ? m[1].replace(/\.0+$/, '') : null;
}

/**
 * Checks whether tokens starting at `idx` form a suffix dosage/form anchor.
 * Returns `{ length, form, isStrongForm, isGarbled, normalizedText, rawSpanStart, rawSpanEnd }` or null.
 */
function matchSuffixAnchorAt(tokens, text, idx) {
  if (idx >= tokens.length) return null;
  const t0 = tokens[idx];
  const l0 = t0.lower;

  // Check 3-word garbled/multi-word anchors first (e.g. "as so as")
  if (idx + 2 < tokens.length && !hasSentenceBreakBetween(text, tokens[idx], tokens[idx + 2])) {
    const tri = `${l0} ${tokens[idx + 1].lower} ${tokens[idx + 2].lower}`;
    if (tri === 'as so as') {
      return {
        length: 3,
        form: null,
        isStrongForm: false,
        isDosage: true,
        isGarbled: true,
        normalizedText: 'SOS',
        start: t0.start,
        end: tokens[idx + 2].end,
      };
    }
  }

  // Check 2-word anchors (e.g. "nasal spray", "rhota caps", "nasal's prey", "and halo", "once daily", "twice daily")
  if (idx + 1 < tokens.length && !hasSentenceBreakBetween(text, tokens[idx], tokens[idx + 1])) {
    const bi = `${l0} ${tokens[idx + 1].lower}`;
    const form2 = CLINICAL_ANCHOR_FORMS.SUFFIX_FORM_ANCHORS[bi];
    if (form2) {
      // Special guard for "and halo" / "in halo" / "an halo": require dosage cue immediately after (e.g. "2 puffs", "puffs", "SOS", "as so as", "BD", "OD")
      if (bi === 'and halo' || bi === 'in halo' || bi === 'an halo') {
        const afterIdx = idx + 2;
        let hasDosageAfter = false;
        if (afterIdx < tokens.length && !hasSentenceBreakBetween(text, tokens[idx + 1], tokens[afterIdx])) {
          const a0 = tokens[afterIdx].lower;
          const a1 = afterIdx + 1 < tokens.length ? tokens[afterIdx + 1].lower : '';
          if (
            DOSAGE_UNIT_SINGLE_SET.has(a0) ||
            (isNumericToken(a0) && (DOSAGE_UNIT_SINGLE_SET.has(a1) || a1 === 'puffs' || a1 === 'puff'))
          ) {
            hasDosageAfter = true;
          }
        }
        if (!hasDosageAfter) return null;
      }

      const norm = CLINICAL_ANCHOR_FORMS.GARBLED_FORM_NORMALIZATIONS[bi] || null;
      return {
        length: 2,
        form: form2,
        isStrongForm: true,
        isDosage: false,
        isGarbled: Boolean(norm),
        normalizedText: norm,
        start: t0.start,
        end: tokens[idx + 1].end,
      };
    }

    if (
      bi === 'once daily' ||
      bi === 'twice daily' ||
      bi === 'thrice daily' ||
      bi === 'at night' ||
      bi === 'at bedtime' ||
      bi === 'before food' ||
      bi === 'after food'
    ) {
      return {
        length: 2,
        form: null,
        isStrongForm: false,
        isDosage: true,
        isGarbled: false,
        normalizedText: null,
        start: t0.start,
        end: tokens[idx + 1].end,
      };
    }
  }

  // Check 1-word suffix form anchor
  const form1 = CLINICAL_ANCHOR_FORMS.SUFFIX_FORM_ANCHORS[l0];
  if (form1) {
    const norm = CLINICAL_ANCHOR_FORMS.GARBLED_FORM_NORMALIZATIONS[l0] || null;
    return {
      length: 1,
      form: form1,
      isStrongForm: true,
      isDosage: l0 === 'puffs' || l0 === 'puff' || l0 === 'sprays' || l0 === 'spray',
      isGarbled: Boolean(norm),
      normalizedText: norm,
      start: t0.start,
      end: t0.end,
    };
  }

  // Check 1-word dosage unit/frequency anchor
  if (DOSAGE_UNIT_SINGLE_SET.has(l0)) {
    return {
      length: 1,
      form: l0 === 'puffs' || l0 === 'puff' ? 'inhaler' : l0 === 'sprays' || l0 === 'spray' ? 'nasal_spray' : null,
      isStrongForm: false,
      isDosage: true,
      isGarbled: false,
      normalizedText: null,
      start: t0.start,
      end: t0.end,
    };
  }

  // Check attached unit token like "200mcg", "500mg", "5ml"
  const attachedUnitMatch = /^(\d+(?:\.\d+)?)(mg|mcg|ml|gm|iu)$/.exec(l0);
  if (attachedUnitMatch) {
    const isVol = attachedUnitMatch[2] === 'ml';
    return {
      length: 1,
      form: null,
      isStrongForm: false,
      isDosage: true,
      isGarbled: false,
      normalizedText: null,
      strengthValue: isVol ? null : attachedUnitMatch[1].replace(/\.0+$/, ''),
      isVolumeUnit: isVol,
      start: t0.start,
      end: t0.end,
    };
  }

  return null;
}

/**
 * Checks whether tokens immediately ending at `idx` form a prefix clinical anchor.
 */
function matchPrefixAnchorEndingAt(tokens, text, idx) {
  if (idx < 0 || idx >= tokens.length) return null;
  const l = tokens[idx].lower;
  const prefixForm = CLINICAL_ANCHOR_FORMS.PREFIX_FORM_ANCHORS[l] || null;
  if (prefixForm) {
    // Check if preceded by an action anchor like "Start Tab" or "Prescribe Tablet"
    const hasActionBefore =
      idx > 0 &&
      !hasSentenceBreakBetween(text, tokens[idx - 1], tokens[idx]) &&
      PREFIX_ACTION_SET.has(tokens[idx - 1].lower);
    return {
      form: prefixForm,
      isStrongForm: true,
      isActionOnly: false,
      hasActionBefore,
      anchorIndex: idx,
    };
  }
  if (PREFIX_ACTION_SET.has(l)) {
    return {
      form: null,
      isStrongForm: false,
      isActionOnly: true,
      hasActionBefore: false,
      anchorIndex: idx,
    };
  }
  return null;
}

/**
 * Creates an indexed, ultra-fast (< 5 ms/utterance on 5,000+ entries) Indian Formulary Matcher.
 */
export function createFormularyMatcher(rawEntries = []) {
  // Deduplicate and precompute phonetic/acoustic index structures once
  const dedup = new Map();
  for (const raw of Array.isArray(rawEntries) ? rawEntries : []) {
    const norm = normalizeFormularyEntry(raw);
    if (!norm) continue;
    const key = `${norm.brand.toLowerCase()}|${norm.form}`;
    if (!dedup.has(key)) {
      dedup.set(key, norm);
    }
  }

  const entries = [];
  const exactBrandLowerSet = new Set();
  const exactGenericWordSet = new Set([
    'antacid', 'antacids', 'antibiotic', 'antibiotics', 'analgesic', 'analgesics',
    'antipyretic', 'antihistamine', 'antihypertensive', 'anticoagulant', 'antiplatelet',
    'bronchodilator', 'corticosteroid', 'steroid', 'steroids', 'diuretic', 'laxative',
    'mucolytic', 'probiotic', 'saline', 'multivitamin', 'electrolyte', 'calcium',
    'folic', 'potassium', 'magnesium', 'insulin', 'oxygen', 'vitamin', 'vitamins',
    'hydration', 'gargles', 'inhalation',
  ]);
  const exactNormMap = new Map(); // indianNorm -> idx[]
  const exactAliasMap = new Map(); // aliasCompact -> idx[]
  const dmMap = new Map(); // dm code -> idx[]
  const bigramMap = new Map(); // 2-char indianNorm bigram -> idx[]
  const byFormMap = new Map(); // form -> idx[]
  const lasaGroupMap = new Map(); // lasaGroup -> idx[]

  for (const entry of dedup.values()) {
    const idx = entries.length;
    const brandLower = entry.brand.toLowerCase();
    const brandCompact = brandLower.replace(/[^a-z0-9]/g, '');
    const brandIndian = toIndianPhoneticNorm(entry.brand);
    const [dmPri, dmAlt] = doubleMetaphone(entry.brand);
    const brandNums = extractNumbers(entry.brand);
    const brandTokens = brandLower.split(/[\s-]+/).filter(Boolean);
    const trailingFdcSuffix =
      brandTokens.length >= 2 && /^[a-z]{1,2}$/.test(brandTokens[brandTokens.length - 1])
        ? brandTokens[brandTokens.length - 1]
        : null;
    const aliasNorms = entry.aliases.map((a) => ({
      raw: a,
      lower: a.toLowerCase(),
      compact: a.toLowerCase().replace(/[^a-z0-9]/g, ''),
      indian: toIndianPhoneticNorm(a),
    }));

    const prepared = {
      ...entry,
      idx,
      brandLower,
      brandCompact,
      brandIndian,
      dmPri,
      dmAlt,
      brandNums,
      trailingFdcSuffix,
      strengthSet: new Set(entry.strengths.map((s) => extractTokenNumericPrefix(s.toLowerCase()) || s.toLowerCase())),
      aliasNorms,
      tokenCount: entry.brand.split(/\s+/).length,
    };
    entries.push(prepared);
    exactBrandLowerSet.add(brandLower);
    exactBrandLowerSet.add(brandCompact);
    if (entry.generic) {
      for (const gw of entry.generic.toLowerCase().split(/[^a-z]+/)) {
        if (gw.length >= 5) exactGenericWordSet.add(gw);
      }
    }

    addPosting(exactNormMap, brandIndian, idx, 64);
    addPosting(exactNormMap, brandCompact, idx, 64);

    if (dmPri.length >= 2) {
      addPosting(dmMap, dmPri, idx, 250);
      if (dmPri.length >= 4 && dmPri.length <= 9) {
        for (const d1 of generateDeletes1(dmPri)) {
          addPosting(dmMap, d1, idx, 180);
        }
      }
    }
    if (dmAlt && dmAlt !== dmPri && dmAlt.length >= 2) {
      addPosting(dmMap, dmAlt, idx, 250);
      if (dmAlt.length >= 4 && dmAlt.length <= 9) {
        for (const d1 of generateDeletes1(dmAlt)) {
          addPosting(dmMap, d1, idx, 180);
        }
      }
    }

    for (const bg of extractBigrams(brandIndian)) {
      addPosting(bigramMap, bg, idx, 900);
    }

    for (const al of aliasNorms) {
      if (al.compact) addPosting(exactAliasMap, al.compact, idx, 32);
      if (al.indian) addPosting(exactNormMap, al.indian, idx, 32);
      const [aDm] = doubleMetaphone(al.raw);
      if (aDm.length >= 3) addPosting(dmMap, aDm, idx, 180);
    }

    let fArr = byFormMap.get(entry.form);
    if (!fArr) {
      fArr = [];
      byFormMap.set(entry.form, fArr);
    }
    fArr.push(idx);

    if (entry.lasaGroup) {
      let lArr = lasaGroupMap.get(entry.lasaGroup);
      if (!lArr) {
        lArr = [];
        lasaGroupMap.set(entry.lasaGroup, lArr);
      }
      lArr.push(idx);
    }
  }

  const totalEntries = entries.length;
  const scratchHits = new Float32Array(Math.max(1, totalEntries));

  function collectCandidates(slotRaw, slotIndian, slotCompact, preferredForm) {
    if (totalEntries === 0) return [];
    const touched = [];
    const addList = (list, weight) => {
      if (!list) return;
      for (let i = 0; i < list.length; i++) {
        const idx = list[i];
        if (scratchHits[idx] === 0) touched.push(idx);
        scratchHits[idx] += weight;
      }
    };

    // 1. Exact acoustic / alias hits (highest priority)
    addList(exactAliasMap.get(slotCompact), 120);
    addList(exactNormMap.get(slotIndian), 100);
    addList(exactNormMap.get(slotCompact), 100);

    // 2. Small form-bucket direct scan (inhaler, rotacaps, nasal_spray, respules, etc.)
    if (preferredForm) {
      const formList = byFormMap.get(preferredForm);
      if (formList && formList.length <= 320) {
        addList(formList, 18);
      }
    }

    // 3. Double-Metaphone primary, alt, and delete-1 (plus Indian-English initial F <-> P probe)
    const [qPri, qAlt] = doubleMetaphone(slotRaw);
    if (qPri.length >= 2) {
      addList(dmMap.get(qPri), 45);
      if (qPri[0] === 'F') addList(dmMap.get('P' + qPri.slice(1)), 38);
      else if (qPri[0] === 'P') addList(dmMap.get('F' + qPri.slice(1)), 28);
      if (qPri.length >= 4 && qPri.length <= 9) {
        for (const d1 of generateDeletes1(qPri)) {
          addList(dmMap.get(d1), 16);
        }
      }
    }
    if (qAlt && qAlt !== qPri && qAlt.length >= 2) {
      addList(dmMap.get(qAlt), 40);
      if (qAlt[0] === 'F') addList(dmMap.get('P' + qAlt.slice(1)), 32);
    }

    // 4. Indian-English acoustic bigrams (catches non-rhotic / consonant-shift garbles)
    const bgs = extractBigrams(slotIndian);
    const seenBg = new Set();
    for (let i = 0; i < bgs.length; i++) {
      const bg = bgs[i];
      if (seenBg.has(bg)) continue;
      seenBg.add(bg);
      const list = bigramMap.get(bg);
      if (list) {
        const w = 14 / Math.log2(list.length + 2);
        addList(list, w);
      }
    }

    // Boost form-compatible entries before top-K truncation
    const TOP_K = 48;
    if (preferredForm && touched.length > TOP_K) {
      const compat = COMPATIBLE_FORMS[preferredForm];
      for (let i = 0; i < touched.length; i++) {
        const idx = touched[i];
        const eForm = entries[idx].form;
        if (eForm === preferredForm) scratchHits[idx] += 22;
        else if (compat && compat.has(eForm)) scratchHits[idx] += 10;
      }
    }

    let selected;
    if (touched.length <= TOP_K) {
      selected = touched;
    } else {
      touched.sort((a, b) => scratchHits[b] - scratchHits[a]);
      selected = touched.slice(0, TOP_K);
    }

    for (let i = 0; i < touched.length; i++) {
      scratchHits[touched[i]] = 0;
    }
    return selected;
  }

  function scoreCandidate(slotRaw, slotCompact, slotIndian, slotNums, entry, ctx) {
    // Allow leading spoken numeral "4" -> "for" phonetic rescue ONLY for 2+ token slots against non-numeric brands
    // (e.g. "4 core" before "200 Rotacaps" -> "Foracort") without ever mutating numeric dosage strengths!
    let effSlotRaw = slotRaw;
    let effSlotIndian = slotIndian;
    let effSlotNums = slotNums;
    if (
      entry.brandNums.length === 0 &&
      slotNums.length === 1 &&
      slotNums[0] === '4' &&
      /^4\s+[a-z]/i.test(slotRaw) &&
      entry.brandIndian.startsWith('for')
    ) {
      effSlotRaw = slotRaw.replace(/^4\b/, 'for');
      effSlotIndian = toIndianPhoneticNorm(effSlotRaw);
      effSlotNums = [];
    }

    // Hard safety guard: NEVER mutate numeric strength / suffix digits to a different number
    // (e.g. "Glycomet GP1" != "Glycomet GP2", "Telma 40" != "Telma 20", "Augmentin 625" != "Augmentin 375")
    if (effSlotNums.length > 0 && entry.brandNums.length > 0) {
      if (effSlotNums.length !== entry.brandNums.length) return 0;
      for (let i = 0; i < effSlotNums.length; i++) {
        if (effSlotNums[i] !== entry.brandNums[i]) return 0;
      }
    } else if (effSlotNums.length > 0 && entry.brandNums.length === 0) {
      return 0;
    } else if (effSlotNums.length === 0 && entry.brandNums.length > 0) {
      return 0;
    }

    // Short 3-char slot guard: prevent stray 3-letter words ("Pox" -> "Opox") from fuzzy-rewriting
    if (slotCompact.length === 3 && entry.brandCompact.length >= 4 && !ctx.hasStrongFormAnchor) {
      return 0;
    }

    // Fast length-diff cutoff before DP (unless alias matches)
    const lenDiff = Math.abs(effSlotIndian.length - entry.brandIndian.length);
    let aliasExactHit = false;
    let aliasBestSim = 0;
    for (let i = 0; i < entry.aliasNorms.length; i++) {
      const al = entry.aliasNorms[i];
      if (al.compact === slotCompact || al.indian === effSlotIndian) {
        aliasExactHit = true;
        aliasBestSim = 0.985;
        break;
      }
      if (Math.abs(effSlotIndian.length - al.indian.length) <= 3) {
        const alSim = 1 - indianPhoneticDistance(effSlotRaw, al.raw);
        if (alSim > aliasBestSim) aliasBestSim = alSim;
      }
    }

    if (!aliasExactHit && lenDiff > 4 && aliasBestSim < 0.72) {
      return 0;
    }

    // Exact Indian-phonetic equivalence (e.g. "flow mist" === "Flomist", "for a court" === "Foracort", "montec lc" === "Montek LC")
    const exactPhoneticHit = effSlotIndian === entry.brandIndian;
    let sim;
    if (exactPhoneticHit) {
      sim = 0.99;
    } else {
      const distBrand = indianPhoneticDistance(effSlotRaw, entry.brand);
      if (slotCompact.length === 3 && distBrand > 0.16 && !aliasExactHit) {
        return 0;
      }
      const acousticSim = 1 - distBrand;
      const normEditSim = fastNormEditSim(effSlotIndian, entry.brandIndian);
      // Blend acoustic similarity (85%) with normalized edit similarity (15%) for sharp top-1 vs top-2 separation
      sim = 0.85 * acousticSim + 0.15 * normEditSim;

      // Slight length-ratio guard to prevent very short tokens matching long brand names
      const lenRatio =
        Math.min(effSlotIndian.length, entry.brandIndian.length) /
        Math.max(1, effSlotIndian.length, entry.brandIndian.length);
      if (lenRatio < 0.55) {
        sim *= lenRatio / 0.55;
      }
    }

    if (aliasBestSim > sim) sim = aliasBestSim;

    // Orthographic / initial-letter & shared-prefix tie-breaker (separates Ziffy->Zifi over Cefi, Betaloc over Betacap, Pantocid over Pantazee)
    if (sim >= 0.75) {
      const rawInit = effSlotRaw.trim().toLowerCase()[0];
      const brandInit = entry.brandLower[0];
      if (rawInit && brandInit && rawInit === brandInit) {
        sim += 0.025;
      }
      const rawComp = effSlotRaw.toLowerCase().replace(/[^a-z0-9]/g, '');
      sim += 0.02 * fastNormEditSim(rawComp, entry.brandCompact);
      if (effSlotIndian.length >= 5 && entry.brandIndian.length >= 5) {
        const p0a = effSlotIndian[0];
        const p0b = entry.brandIndian[0];
        const initEquiv = p0a === p0b || (p0a === 'f' && p0b === 'p') || (p0a === 'p' && p0b === 'f');
        if (initEquiv && effSlotIndian.slice(1, 5) === entry.brandIndian.slice(1, 5)) {
          sim += 0.02;
        }
      }
    }

    // Double-Metaphone alignment bonus (symmetric across exact & non-exact hits so exact matches keep full gap!)
    if (sim >= 0.72) {
      const [qPri, qAlt] = doubleMetaphone(effSlotRaw);
      if (qPri && (qPri === entry.dmPri || (qAlt && qAlt === entry.dmAlt && qPri[0] === entry.dmPri[0]))) {
        sim += 0.025;
      }
    }

    // Dosage-form compatibility adjustment (symmetric across exact & non-exact so rawScore gap stays faithful!)
    const prefForm = ctx.preferredForm;
    if (prefForm) {
      if (entry.form === prefForm) {
        sim += 0.035;
      } else {
        const compat = COMPATIBLE_FORMS[prefForm];
        if (compat && compat.has(entry.form)) {
          sim += 0.005;
        } else {
          // Incompatible form (e.g. nasal_spray anchor vs injection drug) -> strong penalty!
          sim -= 0.15;
        }
      }
    }

    // FDC active-ingredient suffix guard: if candidate has a 1-2 letter FDC suffix (e.g. "Becosules Z", "Telma H",
    // "Clopilet A", "Atorva F") while the spoken slot's last token does NOT match that suffix, penalize cleanly!
    if (!aliasExactHit && entry.trailingFdcSuffix) {
      const slotToks = ctx.slotTokens || [];
      const lastSlotTok = slotToks.length >= 2 ? slotToks[slotToks.length - 1] : '';
      const lastIsFdcLike = /^[a-z]{1,2}$/.test(lastSlotTok);
      if (ctx.slotTokenCount === 1 || (lastSlotTok !== entry.trailingFdcSuffix && (!lastIsFdcLike || entry.trailingFdcSuffix.length === 1))) {
        sim -= 0.12;
      }
    }

    // Adjacent numeric strength confirmation & CRITICAL strength-mismatch safety guard:
    // Only apply mismatch penalty on mass/potency units (mg/mcg/gm/iu) or standalone potency numbers
    // (NEVER on volume doses like "5 ml" or count nouns like "1 tab", "2 puffs"!).
    if (ctx.adjacentStrength && entry.strengthSet.size > 0) {
      if (entry.strengthSet.has(ctx.adjacentStrength)) {
        sim += 0.03;
      } else if (ctx.isStrengthUnit || (!ctx.isVolumeOrCountUnit && Number(ctx.adjacentStrength) >= 20)) {
        sim -= 0.16;
      }
    }

    // Specialty bonus (small tie-breaker, never overrides acoustic accuracy)
    if (ctx.specialty && entry.specialty === ctx.specialty) {
      sim += 0.015;
    }

    // Small penalty for action-only prefix with NO suffix dosage/form anchor (prevents false positives on weak context)
    if (!ctx.hasStrongAnchor) {
      sim -= 0.04;
    }

    // Return unclamped rawScore (>= 0) so top1 vs top2 gap is NEVER distorted by upper-bound clamping!
    return Math.max(0, +sim.toFixed(4));
  }

  function evaluateSlot(slotRaw, ctx, suggestThreshold) {
    const slotLower = slotRaw.toLowerCase().trim();
    const slotCompact = slotLower.replace(/[^a-z0-9]/g, '');
    if (slotCompact.length < 3) return null;

    // If the slot is ALREADY an exact canonical brand name or an exact generic INN/drug-class name, do NOT rewrite!
    if (exactBrandLowerSet.has(slotLower) || exactBrandLowerSet.has(slotCompact)) {
      return { alreadyExact: true };
    }
    const slotTokens =
      slotLower.includes(' ') || slotLower.includes('-')
        ? slotLower.split(/[\s-]+/).filter(Boolean)
        : [slotLower];
    if (
      exactGenericWordSet.has(slotLower) ||
      (slotTokens.length === 2 && isNumericToken(slotTokens[1]) && exactGenericWordSet.has(slotTokens[0]))
    ) {
      return { alreadyExact: true };
    }

    const slotIndian = toIndianPhoneticNorm(slotRaw);
    if (slotIndian.length < 3) return null;

    const slotNums = extractNumbers(slotRaw);
    const slotTokenCount = slotTokens.length;
    const scoreCtx = { ...ctx, slotTokenCount, slotTokens };
    const queryForCollect =
      slotNums.length === 1 && slotNums[0] === '4' && /^4\s+[a-z]/i.test(slotRaw)
        ? slotRaw.replace(/^4\b/, 'for')
        : slotRaw;
    const queryIndianForCollect =
      queryForCollect !== slotRaw ? toIndianPhoneticNorm(queryForCollect) : slotIndian;
    const queryCompactForCollect =
      queryForCollect !== slotRaw ? queryForCollect.toLowerCase().replace(/[^a-z0-9]/g, '') : slotCompact;
    const candIndices = collectCandidates(queryForCollect, queryIndianForCollect, queryCompactForCollect, ctx.preferredForm);
    if (candIndices.length === 0) return null;

    // Keep best scoring form entry per unique brand name
    const bestByBrand = new Map();
    for (let i = 0; i < candIndices.length; i++) {
      const entry = entries[candIndices[i]];
      const rawScore = scoreCandidate(slotRaw, slotCompact, slotIndian, slotNums, entry, scoreCtx);
      const displayScore = Math.min(0.999, rawScore);
      if (displayScore < suggestThreshold) continue;
      const prev = bestByBrand.get(entry.brandLower);
      if (!prev || rawScore > prev.rawScore) {
        bestByBrand.set(entry.brandLower, { entry, rawScore, score: displayScore });
      }
    }

    if (bestByBrand.size === 0) return null;

    const ranked = Array.from(bestByBrand.values()).sort((a, b) => b.rawScore - a.rawScore);
    const top1 = ranked[0];
    const top2 = ranked[1] || null;

    // Check ISMP LASA protection:
    // Protected if top1 has lasaGroup, OR top2 shares a lasaGroup with top1, OR slot matches a LASA root
    const slotBaseWord = slotLower.split(/[\s-]+/)[0];
    const isLasaConflict = Boolean(
      top1.entry.lasaGroup ||
        BUILTIN_LASA_MAP.has(slotLower) ||
        BUILTIN_LASA_MAP.has(slotBaseWord) ||
        (top2 && top2.entry.lasaGroup && top2.entry.lasaGroup === top1.entry.lasaGroup)
    );

    const candidates = ranked.slice(0, 3).map((r) => ({
      brand: r.entry.brand,
      generic: r.entry.generic,
      form: r.entry.form,
      score: r.score,
      isLasa: Boolean(r.entry.lasaGroup || isLasaConflict),
    }));

    // If top1 is in a LASA group, ensure its LASA group partner is also surfaced in suggestions for clinician review
    if (isLasaConflict && top1.entry.lasaGroup && candidates.length < 3) {
      const mates = lasaGroupMap.get(top1.entry.lasaGroup) || [];
      const seenBrands = new Set(candidates.map((c) => c.brand.toLowerCase()));
      for (const mIdx of mates) {
        const mate = entries[mIdx];
        if (!seenBrands.has(mate.brandLower)) {
          seenBrands.add(mate.brandLower);
          const mateScore = Math.min(
            0.999,
            scoreCandidate(slotRaw, slotCompact, slotIndian, slotNums, mate, scoreCtx)
          );
          candidates.push({
            brand: mate.brand,
            generic: mate.generic,
            form: mate.form,
            score: Math.max(0.5, mateScore),
            isLasa: true,
          });
          if (candidates.length >= 3) break;
        }
      }
    }

    return {
      alreadyExact: false,
      top1,
      top2,
      gap: top2 ? +(top1.rawScore - top2.rawScore).toFixed(4) : 1.0,
      isLasaConflict,
      candidates,
    };
  }

  /**
   * Matches and normalizes Indian pharmacy brand names adjacent to clinical anchors.
   */
  function matchText(
    rawText,
    { specialty = null, autoApplyThreshold = 0.90, suggestThreshold = 0.76 } = {}
  ) {
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const input = String(rawText ?? '');
    if (!input || totalEntries === 0) {
      return { text: input, applied: [], suggestions: [], elapsedMs: 0 };
    }

    const normSpec = specialty ? String(specialty).trim().toLowerCase() : null;
    const tokens = tokenizeWithSpans(input);
    if (tokens.length === 0) {
      return { text: input, applied: [], suggestions: [], elapsedMs: 0 };
    }

    // 1. Pre-scan all suffix dosage/form anchors across tokens (greedily skipping inner tokens of multi-word anchors)
    const suffixAnchors = [];
    const suffixAnchorMask = new Uint8Array(tokens.length);
    for (let i = 0; i < tokens.length; i++) {
      if (suffixAnchorMask[i]) continue;
      const sa = matchSuffixAnchorAt(tokens, input, i);
      if (sa) {
        suffixAnchors.push({ tokenIndex: i, ...sa });
        for (let k = i; k < i + sa.length && k < tokens.length; k++) {
          suffixAnchorMask[k] = 1;
        }
      }
    }

    // Map tokenIndex -> suffixAnchor starting there
    const suffixByTok = new Map();
    for (const sa of suffixAnchors) {
      if (!suffixByTok.has(sa.tokenIndex)) suffixByTok.set(sa.tokenIndex, sa);
    }

    // 2. Collect anchored candidate windows (each window has a range of tokens to inspect for 1-to-3 token slots)
    const candidateWindows = [];
    const windowKeys = new Set();

    const addWindow = (startTok, endTok, meta) => {
      const len = endTok - startTok + 1;
      if (startTok < 0 || endTok >= tokens.length || len < 1 || len > 3) return;
      if (len > 1 && hasSentenceBreakBetween(input, tokens[startTok], tokens[endTok])) return;
      // Don't let the drug slot itself start or end on a pure number alone, or swallow ANY suffix/prefix anchor token!
      if (len === 1 && isNumericToken(tokens[startTok].lower)) return;
      for (let k = startTok; k <= endTok; k++) {
        if (suffixAnchorMask[k]) return;
      }
      if (
        PREFIX_ACTION_SET.has(tokens[startTok].lower) ||
        CLINICAL_ANCHOR_FORMS.PREFIX_FORM_ANCHORS[tokens[startTok].lower]
      ) {
        return;
      }
      const wKey = `${startTok}:${endTok}`;
      if (windowKeys.has(wKey)) return;
      windowKeys.add(wKey);
      candidateWindows.push({ startTok, endTok, len, ...meta });
    };

    // 2A. Windows immediately BEFORE suffix anchors (allowing an optional numeric strength between drug and suffix anchor, e.g. "photocaut 200 rotacaps")
    for (const sa of suffixAnchors) {
      const anchorTok = sa.tokenIndex;
      // Skip if suffix anchor is preceded by a sentence break
      if (anchorTok === 0) continue;

      let slotEndTok = anchorTok - 1;
      let adjacentStrength = sa.strengthValue || null;
      const anchorTokLower = tokens[anchorTok]?.lower || '';
      const isStrengthUnit = Boolean(
        sa.strengthValue || /^(?:mg|mcg|gm|iu|milligrams?|micrograms?|grams?)$/.test(anchorTokLower)
      );
      const isVolumeOrCountUnit = Boolean(
        sa.isVolumeUnit || /^(?:ml|milliliters?|millilitres?|puffs?|sprays?|drops?|tabs?|tablets?|caps?|capsules?)$/.test(anchorTokLower)
      );

      // Skip optional numeric strength / dose directly before suffix anchor (e.g. "200 rotacaps", "2 puffs", "500 mg")
      if (
        slotEndTok >= 0 &&
        !hasSentenceBreakBetween(input, tokens[slotEndTok], tokens[anchorTok]) &&
        isNumericToken(tokens[slotEndTok].lower)
      ) {
        adjacentStrength = extractTokenNumericPrefix(tokens[slotEndTok].lower);
        // Also try including the numeric token in the slot (e.g. "augmenton 625 BD" -> "Augmentin 625")
        for (let spanLen = 3; spanLen >= 2; spanLen--) {
          const st = slotEndTok - spanLen + 1;
          if (st >= 0 && !hasSentenceBreakBetween(input, tokens[st], tokens[slotEndTok])) {
            const pref = st > 0 && !hasPrefixAnchorBreakBetween(input, tokens[st - 1], tokens[st])
              ? matchPrefixAnchorEndingAt(tokens, input, st - 1)
              : null;
            if (!PREFIX_ACTION_SET.has(tokens[st].lower) && !CLINICAL_ANCHOR_FORMS.PREFIX_FORM_ANCHORS[tokens[st].lower]) {
              addWindow(st, slotEndTok, {
                preferredForm: sa.form || pref?.form || null,
                adjacentStrength: null,
                hasStrongAnchor: Boolean(sa.isStrongForm || sa.isDosage || pref?.isStrongForm),
                hasStrongFormAnchor: Boolean(sa.isStrongForm || pref?.isStrongForm || sa.form),
                suffixAnchor: sa,
              });
            }
          }
        }
        slotEndTok -= 1;
      }

      // Allow optional single ASR comma immediately before a strong suffix form anchor (e.g. "dual-arm, respules")
      if (
        slotEndTok < 0 ||
        (sa.isStrongForm
          ? hasHardBreakBetween(input, tokens[slotEndTok], tokens[slotEndTok + 1])
          : hasSentenceBreakBetween(input, tokens[slotEndTok], tokens[slotEndTok + 1]))
      ) {
        continue;
      }

      for (let spanLen = 3; spanLen >= 1; spanLen--) {
        const st = slotEndTok - spanLen + 1;
        if (st < 0) continue;
        if (spanLen > 1 && hasSentenceBreakBetween(input, tokens[st], tokens[slotEndTok])) continue;
        // Do not absorb clinical prefix anchors into the drug slot!
        if (
          PREFIX_ACTION_SET.has(tokens[st].lower) ||
          CLINICAL_ANCHOR_FORMS.PREFIX_FORM_ANCHORS[tokens[st].lower]
        ) {
          continue;
        }
        // Check if there is a prefix anchor immediately before `st`
        const pref =
          st > 0 && !hasPrefixAnchorBreakBetween(input, tokens[st - 1], tokens[st])
            ? matchPrefixAnchorEndingAt(tokens, input, st - 1)
            : null;

        addWindow(st, slotEndTok, {
          preferredForm: sa.form || pref?.form || null,
          adjacentStrength,
          isStrengthUnit,
          isVolumeOrCountUnit,
          hasStrongAnchor: Boolean(sa.isStrongForm || sa.isDosage || pref?.isStrongForm),
          hasStrongFormAnchor: Boolean(sa.isStrongForm || pref?.isStrongForm || sa.form),
          suffixAnchor: sa,
        });
      }
    }

    // 2B. Windows immediately AFTER prefix anchors (e.g. "Tab montec lc", "Start tablet montic in", "Prescribe Asthylene Inhaler")
    for (let i = 0; i < tokens.length; i++) {
      const pref = matchPrefixAnchorEndingAt(tokens, input, i);
      if (!pref) continue;
      const startTok = i + 1;
      if (startTok >= tokens.length) continue;
      if (hasPrefixAnchorBreakBetween(input, tokens[i], tokens[startTok])) continue;
      // If next token is itself a form prefix (e.g. "Start Tablet ..."), let the form prefix iteration handle it!
      if (pref.isActionOnly && CLINICAL_ANCHOR_FORMS.PREFIX_FORM_ANCHORS[tokens[startTok].lower]) {
        continue;
      }

      for (let spanLen = 3; spanLen >= 1; spanLen--) {
        const endTok = startTok + spanLen - 1;
        if (endTok >= tokens.length) continue;
        if (spanLen > 1 && hasSentenceBreakBetween(input, tokens[startTok], tokens[endTok])) continue;
        // Stop slot before any suffix anchor or dose word ("one", "two", etc.)
        let hitsAnchor = false;
        for (let k = startTok; k <= endTok; k++) {
          if (suffixByTok.has(k)) {
            hitsAnchor = true;
            break;
          }
          if (k > startTok && (tokens[k].lower === 'one' || tokens[k].lower === 'two' || tokens[k].lower === 'once' || tokens[k].lower === 'twice')) {
            hitsAnchor = true;
            break;
          }
        }
        if (hitsAnchor) continue;

        // Peek ahead for an adjacent suffix anchor or numeric strength right after endTok
        let suffixAnchor = null;
        let adjacentStrength = null;
        let isStrengthUnit = false;
        let isVolumeOrCountUnit = false;
        const nextTok = endTok + 1;
        if (nextTok < tokens.length && !hasSentenceBreakBetween(input, tokens[endTok], tokens[nextTok])) {
          if (suffixByTok.has(nextTok)) {
            suffixAnchor = suffixByTok.get(nextTok);
            const ntLower = tokens[nextTok].lower;
            isStrengthUnit = Boolean(suffixAnchor?.strengthValue || /^(?:mg|mcg|gm|iu|milligrams?|micrograms?|grams?)$/.test(ntLower));
            isVolumeOrCountUnit = Boolean(
              suffixAnchor?.isVolumeUnit || /^(?:ml|milliliters?|millilitres?|puffs?|sprays?|drops?|tabs?|tablets?|caps?|capsules?)$/.test(ntLower)
            );
          } else if (isNumericToken(tokens[nextTok].lower)) {
            adjacentStrength = extractTokenNumericPrefix(tokens[nextTok].lower);
            if (nextTok + 1 < tokens.length && suffixByTok.has(nextTok + 1)) {
              suffixAnchor = suffixByTok.get(nextTok + 1);
              const uLower = tokens[nextTok + 1].lower;
              isStrengthUnit = /^(?:mg|mcg|gm|iu|milligrams?|micrograms?|grams?)$/.test(uLower);
              isVolumeOrCountUnit = /^(?:ml|milliliters?|millilitres?|puffs?|sprays?|drops?|tabs?|tablets?|caps?|capsules?)$/.test(uLower);
            }
          }
        }

        addWindow(startTok, endTok, {
          preferredForm: suffixAnchor?.form || pref.form || null,
          adjacentStrength,
          isStrengthUnit,
          isVolumeOrCountUnit,
          hasStrongAnchor: Boolean(pref.isStrongForm || suffixAnchor?.isStrongForm || suffixAnchor?.isDosage),
          hasStrongFormAnchor: Boolean(pref.isStrongForm || suffixAnchor?.isStrongForm || suffixAnchor?.form),
          suffixAnchor,
        });
      }
    }

    // 3. Evaluate all anchored windows and select best non-overlapping matches
    const evaluated = [];
    for (const win of candidateWindows) {
      // Stopword guard:
      // - For 1-token slots: if the token is a common English / non-drug word, skip!
      // - For multi-word slots: if ALL tokens are common non-drug words, require a STRONG form/dosage anchor
      //   (allows "flow mist" + "nasal spray", "for a court" + "200 rotacaps", "as clean" + "and halo 2 puffs",
      //    while blocking "normal diet" after "Continue"!)
      if (win.len === 1) {
        if (NON_DRUG_STOPWORDS.has(tokens[win.startTok].lower)) continue;
      } else {
        let allStop = true;
        for (let k = win.startTok; k <= win.endTok; k++) {
          if (!NON_DRUG_STOPWORDS.has(tokens[k].lower)) {
            allStop = false;
            break;
          }
        }
        if (allStop && !win.hasStrongFormAnchor) continue;
        // Even with a strong anchor, reject multi-word spans ending or starting on stray filler like "the" or "and" unless part of a known split
        if (tokens[win.startTok].lower === 'the' || tokens[win.endTok].lower === 'the' || tokens[win.endTok].lower === 'and') {
          continue;
        }
      }

      const startChar = tokens[win.startTok].start;
      const endChar = tokens[win.endTok].end;
      const slotRaw = input.slice(startChar, endChar);

      const res = evaluateSlot(
        slotRaw,
        {
          preferredForm: win.preferredForm,
          adjacentStrength: win.adjacentStrength,
          isStrengthUnit: Boolean(win.isStrengthUnit),
          isVolumeOrCountUnit: Boolean(win.isVolumeOrCountUnit),
          hasStrongAnchor: win.hasStrongAnchor,
          hasStrongFormAnchor: win.hasStrongFormAnchor,
          specialty: normSpec,
        },
        suggestThreshold
      );
      if (!res) continue;

      if (res.alreadyExact) {
        // Record exact match blocker so overlapping shorter/longer windows don't corrupt an already-exact brand!
        evaluated.push({
          ...win,
          startChar,
          endChar,
          slotRaw,
          alreadyExact: true,
          priorityScore: 10 + win.len,
        });
        continue;
      }

      // Count only non-numeric tokens for multi-word length tie-break so absorbing a trailing strength
      // ("betal up 25" -> Betacap 25) does not unfairly beat a higher-scoring brand ("betal up" -> Betaloc)!
      let alphaLen = 0;
      for (let k = win.startTok; k <= win.endTok; k++) {
        if (!isNumericToken(tokens[k].lower)) alphaLen++;
      }
      evaluated.push({
        ...win,
        startChar,
        endChar,
        slotRaw,
        alreadyExact: false,
        res,
        priorityScore: res.top1.rawScore + Math.max(0, alphaLen - 1) * 0.025 + (win.hasStrongAnchor ? 0.02 : 0),
      });
    }

    // Sort highest-priority first and greedily claim non-overlapping token spans
    evaluated.sort((a, b) => b.priorityScore - a.priorityScore || b.len - a.len || a.startTok - b.startTok);

    const claimedTokens = new Uint8Array(tokens.length);
    const chosenReplacements = []; // { start, end, from, to, score, form, generic }
    const chosenSuggestions = []; // { start, end, from, candidates }
    const matchedSuffixAnchors = new Set();

    for (const item of evaluated) {
      let overlaps = false;
      for (let k = item.startTok; k <= item.endTok; k++) {
        if (claimedTokens[k]) {
          overlaps = true;
          break;
        }
      }
      if (overlaps) continue;

      if (item.alreadyExact) {
        for (let k = item.startTok; k <= item.endTok; k++) claimedTokens[k] = 1;
        if (item.suffixAnchor && item.suffixAnchor.isGarbled) {
          matchedSuffixAnchors.add(item.suffixAnchor);
        }
        continue;
      }

      const { top1, gap, isLasaConflict, candidates } = item.res;
      const canAutoApply =
        !isLasaConflict &&
        top1.score >= autoApplyThreshold &&
        gap >= 0.08;

      for (let k = item.startTok; k <= item.endTok; k++) claimedTokens[k] = 1;
      if (item.suffixAnchor && item.suffixAnchor.isGarbled) {
        matchedSuffixAnchors.add(item.suffixAnchor);
      }

      if (canAutoApply) {
        chosenReplacements.push({
          start: item.startChar,
          end: item.endChar,
          from: item.slotRaw,
          to: top1.entry.brand,
          score: top1.score,
          form: top1.entry.form,
          generic: top1.entry.generic,
        });
      } else {
        chosenSuggestions.push({
          start: item.startChar,
          end: item.endChar,
          from: item.slotRaw,
          candidates,
        });
      }
    }

    // 4. Normalize garbled dosage-form / frequency anchors adjacent to clinical matches (e.g. "rhota caps" -> "Rotacaps",
    //    "nasal's prey" -> "nasal spray", "and halo" -> "Inhaler", "as so as" -> "SOS")
    for (const sa of suffixAnchors) {
      if (!sa.isGarbled || !sa.normalizedText) continue;
      // Only rewrite garbled anchor if it was tied to a matched drug OR appears in an immediate clinical prescription sentence
      let nearClinical = matchedSuffixAnchors.has(sa);
      if (!nearClinical) {
        // Check if within same sentence as a claimed drug or dosage token (e.g. "2 puffs as so as")
        for (let k = Math.max(0, sa.tokenIndex - 6); k < sa.tokenIndex; k++) {
          if (hasHardBreakBetween(input, tokens[k], tokens[sa.tokenIndex])) continue;
          if (claimedTokens[k] || DOSAGE_UNIT_SINGLE_SET.has(tokens[k].lower) || CLINICAL_ANCHOR_FORMS.SUFFIX_FORM_ANCHORS[tokens[k].lower]) {
            nearClinical = true;
            break;
          }
        }
      }
      if (!nearClinical) continue;

      let overlaps = false;
      for (let k = sa.tokenIndex; k < sa.tokenIndex + sa.length; k++) {
        if (claimedTokens[k]) {
          overlaps = true;
          break;
        }
      }
      if (overlaps) continue;
      for (let k = sa.tokenIndex; k < sa.tokenIndex + sa.length; k++) claimedTokens[k] = 1;

      const rawAnchor = input.slice(sa.start, sa.end);
      if (rawAnchor !== sa.normalizedText) {
        chosenReplacements.push({
          start: sa.start,
          end: sa.end,
          from: rawAnchor,
          to: sa.normalizedText,
          score: 0.99,
          form: sa.form || 'dosage_anchor',
          generic: '',
        });
      }
    }

    // 5. Apply all auto-applied replacements left-to-right and adjust offsets accurately
    chosenReplacements.sort((a, b) => a.start - b.start);
    chosenSuggestions.sort((a, b) => a.start - b.start);

    const shiftOffset = (origPos) => {
      let shift = 0;
      for (let i = 0; i < chosenReplacements.length; i++) {
        const rep = chosenReplacements[i];
        if (rep.end <= origPos) {
          shift += rep.to.length - (rep.end - rep.start);
        } else {
          break;
        }
      }
      return origPos + shift;
    };

    const parts = [];
    let cursor = 0;
    let delta = 0;
    const applied = [];

    for (const rep of chosenReplacements) {
      parts.push(input.slice(cursor, rep.start));
      parts.push(rep.to);
      const newStart = rep.start + delta;
      const newEnd = newStart + rep.to.length;
      applied.push({
        from: rep.from,
        to: rep.to,
        start: newStart,
        end: newEnd,
        score: rep.score,
        form: rep.form,
        generic: rep.generic,
      });
      delta += rep.to.length - (rep.end - rep.start);
      cursor = rep.end;
    }
    parts.push(input.slice(cursor));
    const finalText = chosenReplacements.length > 0 ? parts.join('') : input;

    const suggestions = chosenSuggestions.map((s) => ({
      from: s.from,
      start: shiftOffset(s.start),
      end: shiftOffset(s.end),
      candidates: s.candidates,
    }));

    const elapsedMs = +((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0).toFixed(2);
    return {
      text: finalText,
      applied,
      suggestions,
      elapsedMs,
    };
  }

  /**
   * Returns up to `limit` unique high-priority brand names for Whisper/ASR hotword prompting.
   * Prioritizes entries matching `specialty` (if provided) and flagship brands with aliases/multiple strengths.
   */
  function getTopPromptTerms(specialty = null, limit = 40) {
    const cap = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : 40;
    const normSpec = specialty ? String(specialty).trim().toLowerCase() : null;

    const flagshipPriority = [
      'Foracort', 'Asthalin', 'Montek LC', 'Flomist', 'Budecort', 'Duolin', 'Levolin', 'Seroflo',
      'Deriphyllin', 'Allegra', 'Ascoril', 'Mucomix', 'Nasivion', 'Glycomet GP1', 'Glycomet GP2',
      'Telma 40', 'Telma AM', 'Telma H', 'Ecosprin 75', 'Atorva', 'Rozavel', 'Concor', 'Cilacar',
      'Forxiga', 'Janumet', 'Mixtard', 'Lantus', 'Pan-D', 'Pan 40', 'Razo-D', 'Dolo 650', 'Calpol',
      'Augmentin 625', 'Azee 500', 'Ciplox', 'Monocef', 'Taxim-O', 'Zerodol-SP', 'Shelcal 500',
      'Neurobion Forte', 'Limcee', 'Becosules',
    ];
    const flagshipRank = new Map(flagshipPriority.map((b, i) => [b.toLowerCase(), i]));

    const relatedSpecialties = {
      pulmonology: new Set(['ent']),
      ent: new Set(['pulmonology']),
      diabetology: new Set(['endocrinology']),
      endocrinology: new Set(['diabetology']),
      pediatrics: new Set(['analgesics', 'infectious', 'gastroenterology']),
    };
    const relatedSet = normSpec ? relatedSpecialties[normSpec] || null : null;

    const scored = [];
    const seen = new Set();
    for (const e of entries) {
      if (seen.has(e.brandLower)) continue;
      seen.add(e.brandLower);
      let rank = 0;
      if (normSpec && e.specialty === normSpec) rank += 1000;
      else if (relatedSet && relatedSet.has(e.specialty)) rank += 750;
      const fIdx = flagshipRank.get(e.brandLower);
      if (fIdx !== undefined) rank += 500 - fIdx;
      if (e.aliases.length > 0) rank += 40;
      if (e.strengths.length > 1) rank += 15;
      scored.push({ brand: e.brand, rank });
    }

    scored.sort((a, b) => b.rank - a.rank || a.brand.localeCompare(b.brand));
    return scored.slice(0, cap).map((s) => s.brand);
  }

  return {
    matchText,
    getTopPromptTerms,
    size: totalEntries,
  };
}
