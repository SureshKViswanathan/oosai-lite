/**
 * OOSAI-Lite v2.0 Clinical Voice Templates & Dot-Macros (Pure ESM, Zero Dependencies)
 * - Ships 12 practical Indian OPD & Radiology templates out-of-the-box
 * - Strict non-PHI validation (blocks emails, URLs, phone/Aadhaar numbers, UHID/MRN, DOB, patient names)
 * - Clean dot-macro normalization (`.[a-z0-9_-]{2,24}`) and spoken trigger normalization
 * - Supports both voice commands ("insert normal chest template" / "insert template asthma plan")
 *   and inline caret dot-macros (".chest", ".asthma", ".cxr", etc.)
 */

export const DOT_MACRO_RE = /^\.[a-z0-9_-]{2,24}$/;
export const MAX_TEMPLATE_TEXT_LEN = 4000;
export const MIN_TEMPLATE_TEXT_LEN = 5;
export const MAX_TEMPLATE_TRIGGER_LEN = 80;

const TEMPLATE_PHI_EMAIL_URL_RE =
  /(?:[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}|https?:\/\/|www\.)/i;

const TEMPLATE_PHI_LONG_DIGITS_RE = /\b(?:\+?\d[\d\s-]{8,14}\d|\d{10,12})\b/;

const TEMPLATE_PHI_ID_RE =
  /\b(?:uhid|mrn|ipd\s*no|opd\s*no|pid|aadhaar|aadhar|ssn|passport|patient\s*id|reg\s*no|dob|date\s+of\s+birth)\s*[:#-]?\s*[a-z0-9/-]*/i;

const TEMPLATE_PHI_DATE_RE = /\b(?:\d{1,2}[/-]\d{1,2}[/-](?:19|20)\d{2}|(?:19|20)\d{2}[/-]\d{1,2}[/-]\d{1,2})\b/;

const TEMPLATE_PHI_RELATION_RE =
  /\b(?:s\/o|d\/o|w\/o|c\/o|son\s+of|daughter\s+of|wife\s+of)\s+[A-Za-z]/i;

const TEMPLATE_PHI_SALUTATION_RE =
  /\b(?:mr|mrs|ms|miss|shri|smt|kumari)\.?\s+[A-Za-z]{2,25}\b/i;

export const DEFAULT_VOICE_TEMPLATES = Object.freeze([
  Object.freeze({
    id: 'dept-chest',
    macro: '.chest',
    trigger: 'normal chest',
    title: 'Normal Chest Examination',
    specialty: 'general-medicine',
    text: 'Respiratory system: Bilateral air entry equal, normal vesicular breath sounds heard. No rhonchi, no crepitations.',
    scope: 'department',
  }),
  Object.freeze({
    id: 'dept-cvs',
    macro: '.cvs',
    trigger: 'normal cvs',
    title: 'Normal CVS Examination',
    specialty: 'cardiology',
    text: 'Cardiovascular system: S1 S2 heard, normal rate and regular rhythm. No murmurs or added sounds.',
    scope: 'department',
  }),
  Object.freeze({
    id: 'dept-abdomen',
    macro: '.abdomen',
    trigger: 'normal abdomen',
    title: 'Normal Per Abdomen Examination',
    specialty: 'gastroenterology',
    text: 'Per abdomen: Soft, non-tender, no guarding or rigidity. No organomegaly. Bowel sounds present.',
    scope: 'department',
  }),
  Object.freeze({
    id: 'dept-cns',
    macro: '.cns',
    trigger: 'normal cns',
    title: 'Normal CNS Examination',
    specialty: 'neurology',
    text: 'Central nervous system: Conscious, alert, oriented to time, place, and person. Cranial nerves intact. No focal neurological deficit.',
    scope: 'department',
  }),
  Object.freeze({
    id: 'dept-asthma',
    macro: '.asthma',
    trigger: 'asthma plan',
    title: 'Bronchial Asthma OPD Action Plan',
    specialty: 'pulmonology',
    text: 'Asthma action plan: Proper inhaler and rotahaler technique demonstrated. Rinse mouth thoroughly with water after every inhaled corticosteroid dose. Avoid dust, smoke, and known allergic triggers. Use reliever inhaler SOS for acute wheeze or breathlessness. Review urgently if rescue puffs are needed frequently or symptoms worsen.',
    scope: 'department',
  }),
  Object.freeze({
    id: 'dept-uri',
    macro: '.uri',
    trigger: 'viral uri',
    title: 'Viral URI Supportive OPD Plan',
    specialty: 'general-medicine',
    text: 'Viral upper respiratory tract infection advice: Maintain adequate warm oral hydration, warm saline gargles twice daily, and steam inhalation. Take symptomatic antipyretic SOS for fever. Avoid unnecessary antibiotics. Review if high-grade fever persists beyond 3 days or breathlessness develops.',
    scope: 'department',
  }),
  Object.freeze({
    id: 'dept-htn',
    macro: '.htn',
    trigger: 'hypertension follow up',
    title: 'Hypertension OPD Follow-Up',
    specialty: 'cardiology',
    text: 'Hypertension follow-up advice: Strict low-salt DASH diet (<5 g salt/day), daily brisk walking for 30 minutes, tobacco and alcohol cessation. Maintain a home blood pressure log and continue antihypertensive therapy without skipping doses. Review with serum creatinine, electrolytes, and fasting lipid profile.',
    scope: 'department',
  }),
  Object.freeze({
    id: 'dept-dm',
    macro: '.dm',
    trigger: 'diabetes follow up',
    title: 'Type 2 Diabetes Mellitus Follow-Up',
    specialty: 'diabetology',
    text: 'Diabetes follow-up advice: Adhere to medical nutrition therapy with complex carbohydrates and portion control, regular aerobic exercise 150 minutes/week, daily foot inspection, and annual dilated fundus examination. Continue prescribed glycemic therapy and review with FBS, PPBS, and HbA1c.',
    scope: 'department',
  }),
  Object.freeze({
    id: 'dept-cxr',
    macro: '.cxr',
    trigger: 'normal chest x ray',
    title: 'Normal Chest X-Ray PA View',
    specialty: 'radiology',
    text: 'Chest X-ray PA view: Bilateral lung fields are clear with no focal consolidation, pleural effusion, or pneumothorax. Cardiac silhouette and mediastinal contours are within normal limits. Bilateral costophrenic angles are sharp. Impression: Normal chest radiograph.',
    scope: 'department',
  }),
  Object.freeze({
    id: 'dept-usgabd',
    macro: '.usgabd',
    trigger: 'normal usg abdomen',
    title: 'Normal USG Whole Abdomen',
    specialty: 'radiology',
    text: 'USG whole abdomen: Liver is normal in size and echotexture with no focal lesion or intrahepatic biliary radical dilatation. Gallbladder is well distended with normal wall thickness and no calculi. Spleen, pancreas, and bilateral kidneys are normal with no hydronephrosis or calculus. Urinary bladder is well distended. No free fluid in peritoneal cavity. Impression: Normal abdominal ultrasonography.',
    scope: 'department',
  }),
  Object.freeze({
    id: 'dept-ent',
    macro: '.ent',
    trigger: 'normal ent',
    title: 'Normal ENT Examination',
    specialty: 'ent',
    text: 'ENT examination: Bilateral tympanic membranes intact and pearly grey. Nasal septum central, mucosa normal without polyps. Posterior pharyngeal wall clear, tonsils not enlarged.',
    scope: 'department',
  }),
  Object.freeze({
    id: 'dept-opdadvice',
    macro: '.opdadvice',
    trigger: 'general opd advice',
    title: 'General OPD Follow-Up Precautions',
    specialty: 'general-medicine',
    text: 'General OPD advice: Take prescribed medications regularly as directed. Maintain adequate oral hydration and balanced nutrition. Report immediately to emergency in case of chest pain, breathlessness, persistent high fever, or worsening symptoms.',
    scope: 'department',
  }),
]);

export function normalizeMacro(raw) {
  const cleaned = String(raw ?? '')
    .trim()
    .toLowerCase();
  if (!cleaned) return '';
  const withDot = cleaned.startsWith('.') ? cleaned : `.${cleaned}`;
  return DOT_MACRO_RE.test(withDot) ? withDot : '';
}

export function normalizeTrigger(raw) {
  return String(raw ?? '')
    .toLowerCase()
    .replace(/[-_]+/g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Validates and normalizes a voice template / dot-macro object with strict non-PHI guards.
 * Accepts canonical keys `{ id, macro, trigger, text, title, specialty, scope }`
 * as well as aliases (`dotMacro`, `triggerPhrase`, `name`, `content`, `body`).
 */
export function validateVoiceTemplate(tpl) {
  if (!tpl || typeof tpl !== 'object' || Array.isArray(tpl)) {
    return { ok: false, code: 'INVALID_TEMPLATE', error: 'Template must be an object' };
  }

  const rawMacro = tpl.macro ?? tpl.dotMacro ?? tpl.dot_macro ?? '';
  const macro = normalizeMacro(rawMacro);
  if (!macro) {
    return {
      ok: false,
      code: 'INVALID_MACRO',
      error: 'Dot-macro must match .[a-z0-9_-]{2,24} (e.g. .chest, .asthma)',
    };
  }

  const rawTrigger = tpl.trigger ?? tpl.triggerPhrase ?? tpl.trigger_phrase ?? tpl.name ?? macro.slice(1);
  const trigger = normalizeTrigger(rawTrigger);
  if (!trigger || trigger.length < 2 || trigger.length > MAX_TEMPLATE_TRIGGER_LEN) {
    return {
      ok: false,
      code: 'INVALID_TRIGGER',
      error: `Template trigger phrase must be 2-${MAX_TEMPLATE_TRIGGER_LEN} alphanumeric characters`,
    };
  }

  const rawText = String(tpl.text ?? tpl.content ?? tpl.body ?? '')
    .replace(/\r\n/g, '\n')
    .trim();
  if (rawText.length < MIN_TEMPLATE_TEXT_LEN || rawText.length > MAX_TEMPLATE_TEXT_LEN) {
    return {
      ok: false,
      code: 'INVALID_TEMPLATE_TEXT',
      error: `Template text must be ${MIN_TEMPLATE_TEXT_LEN}-${MAX_TEMPLATE_TEXT_LEN} characters`,
    };
  }

  // Non-PHI checks on trigger, title, and template text
  const title = String(tpl.title ?? trigger).replace(/[\r\n\t]+/g, ' ').trim().slice(0, 100);
  const combinedForPhi = `${trigger}\n${title}\n${rawText}`;

  if (TEMPLATE_PHI_EMAIL_URL_RE.test(combinedForPhi)) {
    return {
      ok: false,
      code: 'PHI_EMAIL_OR_URL',
      error: 'Voice templates must not contain email addresses or URLs',
    };
  }
  if (TEMPLATE_PHI_LONG_DIGITS_RE.test(combinedForPhi)) {
    return {
      ok: false,
      code: 'PHI_PHONE_OR_ID_NUMBER',
      error: 'Voice templates must not contain phone numbers or 10+ digit identifier numbers',
    };
  }
  if (TEMPLATE_PHI_ID_RE.test(combinedForPhi)) {
    return {
      ok: false,
      code: 'PHI_PATIENT_IDENTIFIER',
      error: 'Voice templates must not contain patient identifiers (UHID, MRN, Aadhaar, DOB, etc.)',
    };
  }
  if (TEMPLATE_PHI_DATE_RE.test(combinedForPhi)) {
    return {
      ok: false,
      code: 'PHI_EXPLICIT_DATE',
      error: 'Voice templates must not contain specific patient dates',
    };
  }
  if (TEMPLATE_PHI_RELATION_RE.test(combinedForPhi) || TEMPLATE_PHI_SALUTATION_RE.test(combinedForPhi)) {
    return {
      ok: false,
      code: 'PHI_PERSON_NAME',
      error: 'Voice templates must not contain patient names or family relation patterns',
    };
  }

  const specialty =
    String(tpl.specialty ?? 'general-medicine')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .slice(0, 40) || 'general-medicine';

  const rawScope = String(tpl.scope ?? 'personal').trim().toLowerCase();
  const scope = rawScope === 'department' ? 'department' : 'personal';

  const id = String(tpl.id || `${scope === 'department' ? 'dept' : 'tpl'}-${macro.slice(1)}`).trim().slice(0, 64);

  return {
    ok: true,
    template: {
      id,
      macro,
      trigger,
      title,
      specialty,
      text: rawText,
      scope,
    },
  };
}

function normalizeTemplateList(templates) {
  const src = Array.isArray(templates) && templates.length > 0 ? templates : DEFAULT_VOICE_TEMPLATES;
  const out = [];
  for (const item of src) {
    if (!item || typeof item !== 'object') continue;
    const macro = normalizeMacro(item.macro ?? item.dotMacro ?? '');
    const trigger = normalizeTrigger(item.trigger ?? item.triggerPhrase ?? item.name ?? '');
    const text = String(item.text ?? item.content ?? item.body ?? '').trim();
    if (!text || (!macro && !trigger)) continue;
    out.push({
      id: item.id || (macro ? `tpl-${macro.slice(1)}` : `tpl-${trigger.replace(/\s+/g, '-')}`),
      macro,
      trigger,
      title: String(item.title || trigger || macro),
      specialty: String(item.specialty || 'general-medicine'),
      text,
      scope: item.scope === 'department' ? 'department' : 'personal',
    });
  }
  return out;
}

/**
 * Resolves a spoken template name or macro string (e.g. "normal chest", "chest", ".chest", "normal chest x-ray")
 * against a list of templates.
 */
export function resolveVoiceTemplateByName(nameRaw, templates = DEFAULT_VOICE_TEMPLATES) {
  const list = normalizeTemplateList(templates);
  const normName = normalizeTrigger(nameRaw);
  const normDot = normalizeMacro(nameRaw);
  if (!normName && !normDot) return null;

  // 1. Exact trigger or exact macro match (personal templates win over department if both exist)
  const sorted = [...list].sort((a, b) => (a.scope === 'personal' ? -1 : 1) - (b.scope === 'personal' ? -1 : 1));
  for (const tpl of sorted) {
    if (normDot && tpl.macro === normDot) return tpl;
    if (normName && tpl.trigger === normName) return tpl;
    if (normName && tpl.macro && tpl.macro.slice(1) === normName) return tpl;
  }

  // 2. Compact match ignoring spaces (e.g. "usg abd" -> ".usgabd", "chest xray" -> "normal chest x ray")
  const compactName = normName.replace(/\s+/g, '');
  for (const tpl of sorted) {
    if (tpl.macro && tpl.macro.slice(1).replace(/[-_]/g, '') === compactName) return tpl;
    if (tpl.trigger && tpl.trigger.replace(/\s+/g, '') === compactName) return tpl;
  }

  return null;
}

const VOICE_TEMPLATE_CMD_PATTERNS = [
  // "insert template <name>" / "expand template <name>" / "use template <name>"
  /(?:^|[\s.,;:!?])(?:insert|expand|use)\s+template\s+([A-Za-z0-9._-]+(?:\s+[A-Za-z0-9._-]+){0,4})(?=$|[\s.,;:!?])/i,
  // "insert <name> template" / "expand <name> template" / "add <name> template"
  /(?:^|[\s.,;:!?])(?:insert|expand|use|add)\s+([A-Za-z0-9._-]+(?:\s+[A-Za-z0-9._-]+){0,4})\s+template(?=$|[\s.,;:!?])/i,
];

/**
 * Matches spoken voice template commands inside dictated text:
 *   - "insert normal chest template"
 *   - "insert template asthma plan"
 *   - "insert cxr template"
 * Returns `{ matched, template, remainderBefore, remainderAfter }`.
 */
export function matchVoiceTemplateCommand(rawText, templates = DEFAULT_VOICE_TEMPLATES) {
  const text = String(rawText ?? '');
  if (!text.trim()) {
    return { matched: false, template: null, remainderBefore: text, remainderAfter: '' };
  }

  const list = normalizeTemplateList(templates);
  if (list.length === 0) {
    return { matched: false, template: null, remainderBefore: text, remainderAfter: '' };
  }

  // Build explicit longest-first patterns from available triggers & macros for high precision
  const triggersAndMacros = [];
  for (const tpl of list) {
    if (tpl.trigger) triggersAndMacros.push({ key: tpl.trigger, tpl });
    if (tpl.macro) {
      triggersAndMacros.push({ key: tpl.macro.slice(1), tpl });
      triggersAndMacros.push({ key: tpl.macro, tpl });
    }
  }
  triggersAndMacros.sort((a, b) => b.key.length - a.key.length);

  for (const { key, tpl } of triggersAndMacros) {
    const keyRe = key
      .split(/\s+/)
      .map(escapeRegExp)
      .join('[\\s-]+');

    const pat1 = new RegExp(
      `(?<![A-Za-z0-9])(?:insert|expand|use|add)\\s+${keyRe}\\s+template(?![A-Za-z0-9])`,
      'i'
    );
    const pat2 = new RegExp(
      `(?<![A-Za-z0-9])(?:insert|expand|use)\\s+template\\s+${keyRe}(?![A-Za-z0-9])`,
      'i'
    );

    const m = pat1.exec(text) || pat2.exec(text);
    if (m) {
      const before = text.slice(0, m.index).replace(/[\s.,;:]+$/, '').trim();
      const after = text.slice(m.index + m[0].length).replace(/^[\s.,;:]+/, '').trim();
      return {
        matched: true,
        template: tpl,
        remainderBefore: before,
        remainderAfter: after,
      };
    }
  }

  // Generic fallback check with normalized trigger resolution
  for (const re of VOICE_TEMPLATE_CMD_PATTERNS) {
    const m = re.exec(text);
    if (!m) continue;
    const candidateName = m[1];
    const resolved = resolveVoiceTemplateByName(candidateName, list);
    if (resolved) {
      const leadLen = /^[\s.,;:!?]/.test(m[0]) ? 1 : 0;
      const matchStart = m.index + leadLen;
      const matchEnd = m.index + m[0].length;
      const before = text.slice(0, matchStart).replace(/[\s.,;:]+$/, '').trim();
      const after = text.slice(matchEnd).replace(/^[\s.,;:]+/, '').trim();
      return {
        matched: true,
        template: resolved,
        remainderBefore: before,
        remainderAfter: after,
      };
    }
  }

  return { matched: false, template: null, remainderBefore: text, remainderAfter: '' };
}

/**
 * Detects a dot-macro immediately before the caret (e.g. ".chest", "Exam:\n.cvs").
 * Guarded against emails, domains, decimals, and profile IDs (e.g. "dr.chest", "1.50" never match).
 * Returns `{ matched, macro, startIndex, template }`.
 */
export function matchDotMacroAtCaret(textBeforeCaret, templates = DEFAULT_VOICE_TEMPLATES) {
  const before = String(textBeforeCaret ?? '');
  if (!before) {
    return { matched: false, macro: null, startIndex: -1, template: null };
  }

  const m = /(?:^|[\s(\[{,:;])(\.[a-z0-9_-]{2,24})$/i.exec(before);
  if (!m) {
    return { matched: false, macro: null, startIndex: -1, template: null };
  }

  const rawMacro = m[1];
  const macro = rawMacro.toLowerCase();
  const startIndex = before.length - rawMacro.length;

  const list = normalizeTemplateList(templates);
  // Personal template overrides department template on the same macro
  let found = null;
  for (const tpl of list) {
    if (tpl.macro === macro) {
      if (!found || tpl.scope === 'personal') {
        found = tpl;
      }
    }
  }

  if (!found) {
    return { matched: false, macro: null, startIndex: -1, template: null };
  }

  return {
    matched: true,
    macro: found.macro,
    startIndex,
    template: found,
  };
}
