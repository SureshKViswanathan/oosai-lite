/**
 * Semi-Structured Clinical English Dictation Parser (Browser-First, Zero-GPU)
 * Extracts outpatient (OP) consultation fields from Whisper/STT transcripts:
 * - Vitals (BP, Pulse, Temp, SpO2, RR, Height, Weight, BMI, GRBS, Pain Score)
 * - Allergies
 * - Presenting Complaints (name, frequency, severity, duration)
 * - Clinical History & Family History (disease, years, months, remarks, relationship)
 * - General Wellness (exercise, diet, sleep duration)
 * - General & Systemic Examination
 * - Investigations / Services / Labs
 * - Diagnosis (Provisional, Secondary, Final)
 * - Medications / Prescriptions (type, name, strength, frequency, M-A-N dose, duration, when, route, notes)
 * - Care Plan & Advice
 * - Next Follow-up Date / Duration
 * - Ordered `remove` directives (for removeEngine.js)
 */

import { preprocessTranscriptCommands } from './voiceCommands.js';
import { extractClinicalEntities } from './clinicalExtractor.js';

const WORD_NUMBERS = {
  zero: 0, oh: 0, o: 0,
  one: 1, two: 2, three: 3, four: 4, five: 5,
  six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15,
  sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
  twenty: 20, thirty: 30, forty: 40, fifty: 50,
  sixty: 60, seventy: 70, eighty: 80, ninety: 90,
  half: 0.5,
};

// Separator between a clinical field label and its value.
// Tolerates Whisper pause punctuation (",", " , ", ".", ":", ";", "=", "-", "–", "—")
// and optional spoken connectors ("is", "are", "of", "at", "was", "around", "about", "equals").
const VSEP =
  '(?:\\s*[,.:;=\\-–—]+\\s*(?:(?:is|are|of|at|was|around|about|equals?)\\s*[,.:;=\\-–—]*\\s*)?|\\s+(?:is|are|of|at|was|around|about|equals?)\\s*[,.:;=\\-–—]*\\s*|\\s+)';
const VSEP_OPT =
  '(?:\\s*[,.:;=\\-–—]+\\s*(?:(?:is|are|of|at|was|around|about|equals?)\\s*[,.:;=\\-–—]*\\s*)?|\\s+(?:is|are|of|at|was|around|about|equals?)\\s*[,.:;=\\-–—]*\\s*|\\s*)';

function createIdentityPosMap(len) {
  const map = new Int32Array(len + 1);
  for (let i = 0; i <= len; i++) map[i] = i;
  return map;
}

function replaceTrackingOffsets(str, posMap, regex, replacer) {
  const flags = regex.flags.includes('g') ? regex.flags : `${regex.flags}g`;
  const re = new RegExp(regex.source, flags);
  let out = '';
  const nextMap = [];
  let lastIdx = 0;
  let m;
  while ((m = re.exec(str)) !== null) {
    const matchStart = m.index;
    const matchEnd = matchStart + m[0].length;
    if (matchStart > lastIdx) {
      out += str.slice(lastIdx, matchStart);
      for (let i = lastIdx; i < matchStart; i++) nextMap.push(posMap[i]);
    }
    let replacement;
    if (typeof replacer === 'function') {
      replacement = String(replacer(...m, matchStart, str));
    } else {
      replacement = String(replacer).replace(/\$(\d+|&|\$)/g, (_, tok) => {
        if (tok === '$') return '$';
        if (tok === '&') return m[0];
        const idx = Number(tok);
        return m[idx] !== undefined ? m[idx] : '';
      });
    }
    const origStart = posMap[matchStart];
    out += replacement;
    for (let k = 0; k < replacement.length; k++) {
      nextMap.push(origStart);
    }
    lastIdx = matchEnd;
    if (m[0].length === 0) {
      if (re.lastIndex < str.length) {
        out += str[re.lastIndex];
        nextMap.push(posMap[re.lastIndex]);
        re.lastIndex++;
        lastIdx = re.lastIndex;
      } else {
        break;
      }
    }
  }
  if (lastIdx < str.length) {
    out += str.slice(lastIdx);
    for (let i = lastIdx; i < str.length; i++) nextMap.push(posMap[i]);
  }
  nextMap.push(posMap[str.length]);
  return { text: out, posMap: Int32Array.from(nextMap) };
}

function normalizeSpokenNumbersWithMap(input) {
  let state = {
    text: String(input || ''),
    posMap: createIdentityPosMap(String(input || '').length),
  };
  const apply = (re, replacer) => {
    state = replaceTrackingOffsets(state.text, state.posMap, re, replacer);
  };

  // Convert common spoken triplets like "one zero one" or "one, zero, one" -> "1-0-1"
  apply(
    /\b(zero|one|two|half)\s*(?:,\s*|\s+(?:dash|hyphen)\s+|\s+)(zero|one|two|half)\s*(?:,\s*|\s+(?:dash|hyphen)\s+|\s+)(zero|one|two|half)(?:\s*(?:,\s*|\s+(?:dash|hyphen)\s+|\s+)(zero|one|two|half))?\b/gi,
    (_, a, b, c, d) => {
      const map = (w) => {
        const k = w.toLowerCase();
        return k === 'half' ? '0.5' : String(WORD_NUMBERS[k] ?? w);
      };
      return d ? `${map(a)}-${map(b)}-${map(c)}-${map(d)}` : `${map(a)}-${map(b)}-${map(c)}`;
    }
  );

  // Convert spoken "X hundred and Y" or "one hundred" / "two hundred"
  apply(
    /\b(one|two)\s+hundred(?:\s+(?:and\s+)?(?:(twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:\s+(one|two|three|four|five|six|seven|eight|nine))?|(ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen)|(one|two|three|four|five|six|seven|eight|nine)))?\b/gi,
    (_, h, t, u, teen, single) => {
      let val = WORD_NUMBERS[h.toLowerCase()] * 100;
      if (t) val += WORD_NUMBERS[t.toLowerCase()] + (u ? WORD_NUMBERS[u.toLowerCase()] : 0);
      else if (teen) val += WORD_NUMBERS[teen.toLowerCase()];
      else if (single) val += WORD_NUMBERS[single.toLowerCase()];
      return String(val);
    }
  );

  apply(
    /\b(one|two)\s+(twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:\s+(one|two|three|four|five|six|seven|eight|nine))?\b/gi,
    (_, h, t, u) => {
      const val = WORD_NUMBERS[h.toLowerCase()] * 100 + WORD_NUMBERS[t.toLowerCase()] + (u ? WORD_NUMBERS[u.toLowerCase()] : 0);
      return String(val);
    }
  );

  // Spoken tens + units: "ninety eight" -> "98"
  apply(/\b(twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)[\s-]+(one|two|three|four|five|six|seven|eight|nine)\b/gi, (_, t, u) => {
    return String(WORD_NUMBERS[t.toLowerCase()] + WORD_NUMBERS[u.toLowerCase()]);
  });

  // Spoken decimals with "point": "98 point six" / "98, point 6" / "thirty eight point five" -> "98.6"
  apply(
    /\b(\d+|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|zero|one|two|three|four|five|six|seven|eight|nine)\s*,?\s*point\s*,?\s*(\d|zero|oh|one|two|three|four|five|six|seven|eight|nine)(?:\s+(\d|zero|oh|one|two|three|four|five|six|seven|eight|nine))?\b/gi,
    (_, whole, d1, d2) => {
      const w = /^\d+$/.test(whole) ? whole : String(WORD_NUMBERS[whole.toLowerCase()] ?? whole);
      const f1 = /^\d$/.test(d1) ? d1 : String(WORD_NUMBERS[d1.toLowerCase()] ?? d1);
      const f2 = d2 ? (/^\d$/.test(d2) ? d2 : String(WORD_NUMBERS[d2.toLowerCase()] ?? d2)) : '';
      return `${w}.${f1}${f2}`;
    }
  );

  // Spoken standalone numbers before clinical units/durations
  apply(
    /\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)\b(?=\s*,?\s*(?:days?|weeks?|months?|years?|hours?|hrs?|mins?|minutes?|mg|mcg|ml|milliliters?|g|gm|%|percent|bpm|rpm|mmhg|mm|millimet(?:er|re)s?|cm|kg|cigarettes?|packs?|units?|nos?|per|out\s+of\s+10|\/10|over|by|times))/gi,
    (w) => String(WORD_NUMBERS[w.toLowerCase()] ?? w)
  );

  // Spoken standalone single numbers right AFTER explicit vital/obstetric/wellness labels
  apply(
    new RegExp(
      `(\\b(?:pulse(?:\\s+rate)?|heart\\s+rate|h\\.?\\s*r\\.?|p\\.?\\s*r\\.?|temp(?:erature)?|sp\\s*[o0]\\s*2|oxygen\\s+sat(?:uration)?|saturation|respiratory(?:\\s+rate)?|resp(?:iration)?(?:\\s+rate)?|r\\.?\\s*r\\.?|height|weight|grbs|rbs|blood\\s+sugar|pain(?:\\s+score)?|performance(?:\\s+score)?|mid[\\s-]?arm\\s+circumference|mac|sleep(?:\\s+duration)?|grav[ie][dt]a|para|parity|living|abortions?)(?![A-Za-z0-9])${VSEP})(zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)\\b`,
      'gi'
    ),
    (_, prefix, w) => `${prefix}${WORD_NUMBERS[w.toLowerCase()] ?? w}`
  );

  // Spoken numbers right AFTER "over" or "by" for blood pressure ("120, over eighty" -> "120 over 80")
  apply(
    /\b(\d{2,3})\s*,?\s*(over|by)\s*,?\s*(forty|fifty|sixty|seventy|eighty|ninety|hundred)(?:\s+(one|two|three|four|five|six|seven|eight|nine))?\b/gi,
    (_, sys, prep, t, u) => {
      const base = t.toLowerCase() === 'hundred' ? 100 : (WORD_NUMBERS[t.toLowerCase()] || 0);
      return `${sys} ${prep} ${base + (u ? WORD_NUMBERS[u.toLowerCase()] : 0)}`;
    }
  );

  // Spoken diastolic word right after BP systolic + comma ("BP, 120, eighty" -> "BP, 120, 80")
  apply(
    new RegExp(
      `(\\b(?:blood\\s+pressure|b\\.?\\s*p\\.?)(?![A-Za-z0-9])${VSEP}\\d{2,3}\\s*,\\s*)(forty|fifty|sixty|seventy|eighty|ninety|hundred)(?:\\s+(one|two|three|four|five|six|seven|eight|nine))?\\b`,
      'gi'
    ),
    (_, prefix, t, u) => {
      const base = t.toLowerCase() === 'hundred' ? 100 : (WORD_NUMBERS[t.toLowerCase()] || 0);
      return `${prefix}${base + (u ? WORD_NUMBERS[u.toLowerCase()] : 0)}`;
    }
  );

  // Normalize "120 over 80", "120, over 80", or "120 by 80" -> "120/80"
  apply(/\b(\d{2,3})\s*,?\s*(?:over|by)\s*,?\s*(\d{2,3})\b/gi, '$1/$2');

  return state;
}

/**
 * Normalize common spoken number expressions used in vitals, doses, and durations.
 */
export function normalizeSpokenNumbers(input) {
  return normalizeSpokenNumbersWithMap(input).text;
}

const SECTION_HEADER_REGEX = new RegExp(
  '(?:^|[.!?;\\n]\\s*|\\b)(?:' +
    '(?<vitals>(?:patient\\s+)?vitals?)' +
    '|(?<allergies>(?:drug\\s+|known\\s+)?allerg(?:y|ies))' +
    '|(?<complaints>(?:presenting\\s+|chief\\s+)?complaints?|c\\/o|complaining\\s+of|complains\\s+of|symptoms?)' +
    '|(?<drugHistory>(?:on|current(?:ly\\s+taking)?)\\s+drugs?|drug\\s+history|current\\s+medications?)' +
    '|(?<coMorbidities>co[\\s-]?morbidit(?:y|ies))' +
    '|(?<personalHistory>personal\\s+history)' +
    '|(?<clinicalHistory>(?:past\\s+medical\\s+|past\\s+|clinical\\s+|medical\\s+)history|known\\s+case\\s+of|k\\/c\\/o)' +
    '|(?<familyHistory>family\\s+history)' +
    '|(?<ophthalmology>ophthalmology|eye\\s+exam(?:ination)?|ar\\s*\\/\\s*rx|visual\\s+acuity|slit\\s+lamp(?:\\s+findings)?)' +
    '|(?<womenWellness>women(?:\'s)?\\s+wellness|obstetric(?:s)?(?:\\s+history)?|obg(?:\\s+history)?|gyne(?:c(?:ology|ological)?)?\\s+history)' +
    '|(?<generalWellness>general\\s+wellness|lifestyle|wellness)' +
    '|(?<habits>(?:personal\\s+|social\\s+)?habits?)' +
    '|(?<generalExam>general\\s+exam(?:ination)?)' +
    '|(?<systemicExam>systemic\\s+exam(?:ination)?)' +
    '|(?<followUpInvestigations>(?:next\\s+)?follow[\\s-]?up\\s+(?:investigations?|labs?|tests?))' +
    '|(?<investigations>investigations?(?:\\s+and\\s+services)?|lab(?:\\s+tests?|\\s+orders?|s)?|tests?(?:\\s+ordered)?|order\\s+(?:tests?|investigations?|labs?)|services?)' +
    '|(?<generalReports>general\\s+reports?|visit\\s+note(?:\\s+editor)?|clinical\\s+reports?)' +
    '|(?<finalDiagnosis>final\\s+diagnos(?:is|es))' +
    '|(?<secondaryDiagnosis>secondary\\s+diagnos(?:is|es))' +
    '|(?<provisionalDiagnosis>(?:provisional\\s+|working\\s+)?diagnos(?:is|es)|impression|assessment)' +
    '|(?<medications>medications?|prescriptions?|prescribe|rx|medicines?|drugs?|meds)' +
    '|(?<carePlan>care\\s*plan)' +
    '|(?<advice>(?:patient\\s+)?advice|instructions?|counsel(?:l)?ing)' +
    '|(?<referredToDoctor>refer(?:red)?\\s+to(?:\\s+doctors?)?|referral(?:s)?|cross\\s+consult(?:ation)?)' +
    '|(?<followUp>(?:next\\s+)?follow[\\s-]?up(?:\\s+on|\\s+after|\\s+in)?|review(?:\\s+after|\\s+in)?)' +
    '|(?<remove>(?:actually\\s+|sorry\\s+|wait\\s+|please\\s+)?(?:remove|delete|cancel|scratch|omit|drop))' +
  ')(?=\\s*[:\\-,.–—]*\\s+|$)',
  'gi'
);

// Detects an implicit vitals transition (e.g. "Allergies: none. Pulse, 72. Blood pressure, 120/80.")
// ONLY when an unmistakable strict vital label is immediately followed by a numeric reading.
const IMPLICIT_VITAL_TRIGGER_RE = new RegExp(
  '(?:^|[.!?;,]\\s*)(?=(?:' +
    '(?:blood\\s+pressure|b\\.?\\s*p\\.?)(?![A-Za-z0-9])' + VSEP + '\\d{2,3}\\s*(?:[\\/\\-]|,\\s*|\\s+)\\s*\\d{2,3}\\b' +
    '|(?:temp(?:erature)?|pulse(?:\\s+rate)?|heart\\s+rate|h\\.?\\s*r\\.?|p\\.?\\s*r\\.?|respiratory(?:\\s+rate)?|resp(?:iration)?(?:\\s+rate)?|r\\.?\\s*r\\.?|height|weight|g\\.?\\s*r\\.?\\s*b\\.?\\s*s\\.?|r\\.?\\s*b\\.?\\s*s\\.?|random\\s+blood\\s+sugar|blood\\s+sugar|pain\\s+score|performance\\s+score|mid[\\s-]?arm\\s+circumference)(?![A-Za-z0-9])' + VSEP + '\\d{1,3}(?:\\.\\d{1,2})?(?!\\s*(?:days?|weeks?|months?|years?|mg|mcg|ml))\\b' +
    '|(?:sp\\s*[o0]\\s*2|s\\.?\\s*p\\.?\\s*[o0]\\.?\\s*2|spo\\s+two|oxygen\\s+sat(?:uration)?|o2\\s+sat(?:uration)?)(?![A-Za-z])' + VSEP_OPT + '\\d{2,3}\\b' +
  '))',
  'gi'
);

/**
 * Split normalized transcript into ordered clauses tagged with section or remove intent,
 * preserving exact `{ start, end }` character offsets mapped back to `rawSource`.
 */
function splitIntoClauses(text, basePosMap = null, rawSource = null) {
  const inputText = String(text || '');
  const srcText = typeof rawSource === 'string' ? rawSource : inputText;
  let state = {
    text: inputText,
    posMap: basePosMap || createIdentityPosMap(inputText.length),
  };
  state = replaceTrackingOffsets(state.text, state.posMap, /\r?\n+/g, '. ');
  state = replaceTrackingOffsets(state.text, state.posMap, /\s*;\s*/g, '. ');

  const leadWs = state.text.match(/^\s*/)[0].length;
  const trailWs = state.text.match(/\s*$/)[0].length;
  const trimEnd = Math.max(leadWs, state.text.length - trailWs);
  const normalized = state.text.slice(leadWs, trimEnd);
  const posMap = state.posMap.subarray(leadWs, trimEnd + 1);

  const sliceSpan = (normStart, normEnd, trimReStart = null, trimReEnd = null) => {
    const rawSlice = normalized.slice(normStart, normEnd);
    let sOff = normStart;
    let eOff = normEnd;
    let body = rawSlice;
    if (trimReStart) {
      const lm = body.match(trimReStart);
      if (lm) {
        sOff += lm[0].length;
        body = body.slice(lm[0].length);
      }
    }
    if (trimReEnd) {
      const tm = body.match(trimReEnd);
      if (tm) {
        eOff -= tm[0].length;
        body = body.slice(0, body.length - tm[0].length);
      }
    }
    const leadSpace = body.match(/^\s*/)[0].length;
    const trailSpace = body.match(/\s*$/)[0].length;
    sOff += leadSpace;
    eOff = Math.max(sOff, eOff - trailSpace);
    const content = body.trim();
    const rawStart = posMap[Math.min(sOff, posMap.length - 1)];
    const rawEnd = posMap[Math.min(eOff, posMap.length - 1)];
    return {
      content,
      normStart: sOff,
      normEnd: eOff,
      start: rawStart,
      end: Math.max(rawStart, rawEnd),
      rawContent: srcText.slice(rawStart, Math.max(rawStart, rawEnd)),
    };
  };

  // First extract all section/remove matches across the normalized text
  const matches = [];
  let m;
  SECTION_HEADER_REGEX.lastIndex = 0;
  while ((m = SECTION_HEADER_REGEX.exec(normalized)) !== null) {
    const groups = m.groups || {};
    const kind = Object.keys(groups).find((k) => groups[k] !== undefined);
    if (!kind) continue;

    // Avoid false positives when a word like "history", "review", "services", "tests", "advice"
    // is embedded inside a normal phrase like "no history of" or "blood test"
    const matchText = m[0];
    const startIdx = m.index;
    const before = normalized.slice(Math.max(0, startIdx - 18), startIdx);

    // Don't treat "no allergies" / "no known drug allergies" / "no significant family history" / "no history" as cutting off "no"
    if (
      /\b(?:no(?:\s+(?:known|significant|relevant|prior))?(?:\s+drug)?|denies(?:\s+any)?|without(?:\s+any)?|negative\s+for)\s*$/i.test(before) &&
      (kind === 'allergies' || kind === 'clinicalHistory' || kind === 'familyHistory' || kind === 'personalHistory' || kind === 'coMorbidities' || kind === 'drugHistory' || kind === 'medications' || kind === 'habits')
    ) {
      continue;
    }
    // Don't treat post-drug "Penicillin allergy, prescribe..." as an Allergies section header
    if (
      kind === 'allergies' &&
      /^allergy$/i.test(matchText.trim()) &&
      /[A-Za-z0-9]\s+$/.test(before) &&
      !/^\s*(?::|to\b)/i.test(normalized.slice(startIdx + matchText.length))
    ) {
      continue;
    }
    // Don't treat "drug" in "drug allergy / drug allergies" or "sulfa drugs" as medications / drugHistory section
    if ((kind === 'medications' || kind === 'drugHistory') && (/^\s*allerg/i.test(normalized.slice(m.index + matchText.length, m.index + matchText.length + 15)) || /\bsulfa\s*$/i.test(before))) {
      continue;
    }
    // Don't split on sub-headers like "visual acuity" or "slit lamp" when we are already inside an ophthalmology section
    if (kind === 'ophthalmology') {
      const prevM = matches[matches.length - 1];
      if (prevM && prevM.kind === 'ophthalmology') {
        continue;
      }
    }
    // Only treat bare "prescribe" as a medications section header when followed by ":" or at clause start with a medication form/word
    if (kind === 'medications' && /^prescribe$/i.test(matchText.trim())) {
      const afterHeader = normalized.slice(startIdx + matchText.length);
      const hasColon = /^\s*:/.test(afterHeader);
      const atClauseStart = startIdx === 0 || /(?:^|[.!?;]\s*)$/.test(normalized.slice(0, startIdx));
      const startsWithMedWord =
        /^\s*[,.\-–—]*\s*(?:tab(?:let)?s?|cap(?:sule)?s?|syp|syrup|inj(?:ection)?|oint(?:ment)?|cream|gel|drops?|inhaler|spray|susp(?:ension)?|powder|sachet|lotion)\b/i.test(
          afterHeader
        );
      if (!hasColon && !(atClauseStart && startsWithMedWord)) {
        continue;
      }
    }
    // If we are inside an active `remove` sentence (no sentence-ending punctuation since last remove),
    // do not split on target-type nouns like "drug", "medication", "test", "complaint", "allergy" inside the remove target!
    // However, if a comma or completed target precedes a non-target clinical section (e.g. ", follow up after 5 days"
    // or unpunctuated Whisper "remove alcohol Follow up after 5 days") or any explicit clinical section header
    // followed by ":" or clear section content (e.g. "Remove headache Habits Smoking regular..."), allow splitting!
    const prevMatch = matches[matches.length - 1];
    if (prevMatch && prevMatch.kind === 'remove' && kind !== 'remove') {
      const between = normalized.slice(prevMatch.contentStart, startIdx);
      const startsNewSentence = /^[.!?;]/.test(matchText);
      const hasCommaBoundary = /,/.test(between);
      const nonTargetSection = ['followUp', 'followUpInvestigations', 'carePlan', 'advice', 'generalReports', 'ophthalmology', 'womenWellness', 'generalWellness', 'systemicExam', 'generalExam', 'referredToDoctor'].includes(kind);
      const trimmedBetween = between.replace(/^[,.:;\-\s]+/, '').trim();
      const hasCompletedTarget =
        trimmedBetween.length > 0 &&
        !/\b(?:remove|delete|cancel|scratch|omit|drop|clear|all|last|previous|the|my|and|or)$/i.test(trimmedBetween);
      const afterMatch = normalized.slice(startIdx + matchText.length);
      const hasColonAfterHeader = /^\s*:/.test(afterMatch);
      const hasClearSectionContent =
        (kind === 'habits' &&
          /^\s*[,.\-–—]*\s*(?:smoking|alcohol|tobacco|chewing|pan|gutka|betel|vaping|no\s+habits?|none|nil)\b/i.test(afterMatch)) ||
        (kind === 'vitals' &&
          /^\s*[,.\-–—]*\s*(?:blood\s+pressure|b\.?\s*p\.?|pulse|heart\s+rate|temp(?:erature)?|sp\s*[o0]\s*2|respiratory|rr|height|weight|grbs|rbs|pain\s+score)\b/i.test(afterMatch)) ||
        (kind === 'medications' &&
          /^\s*[,.\-–—]*\s*(?:tab(?:let)?s?|cap(?:sule)?s?|syp|syrup|inj(?:ection)?|oint(?:ment)?|cream|gel|drops?|inhaler|spray|susp(?:ension)?|none|nil)\b/i.test(afterMatch)) ||
        (kind === 'allergies' &&
          /^\s*[,.\-–—]*\s*(?:penicillin|sulfa|aspirin|ibuprofen|nsaid|latex|none|nil|no\s+known|nkda|nka)\b/i.test(afterMatch)) ||
        (kind === 'investigations' &&
          /^\s*[,.\-–—]*\s*(?:cbc|cbp|crp|esr|ecg|ekg|cxr|chest\s+x[\s-]?ray|lipid|lft|rft|kft|tft|tsh|hba1c|fbs|ppbs|rbs|urine|ultrasound|usg|ct|mri|echo|none|nil)\b/i.test(afterMatch)) ||
        (kind === 'complaints' &&
          /^\s*[,.\-–—]*\s*(?:fever|cough|dry\s+cough|headache|chest\s+pain|pain|vomiting|nausea|diarrhea|dyspnea|shortness\s+of\s+breath|sore\s+throat|none|nil)\b/i.test(afterMatch)) ||
        ((kind === 'provisionalDiagnosis' || kind === 'finalDiagnosis' || kind === 'secondaryDiagnosis' || kind === 'clinicalHistory' || kind === 'familyHistory') &&
          !/^\s*(?:$|[,.;!?]|\band\b|\bor\b|\bfor\b|\bfrom\b)/i.test(afterMatch));
      const hasCompletedTargetBeforeSection =
        hasCompletedTarget && (nonTargetSection || hasColonAfterHeader || hasClearSectionContent);
      if (!startsNewSentence && !/[.!?;]/.test(between) && !(hasCommaBoundary && nonTargetSection) && !hasCompletedTargetBeforeSection) {
        continue;
      }
    }
    // Don't treat "remove X" inside medication notes like "drop" (eye drops!) as a remove command!
    if (kind === 'remove' && /\b(?:eye|ear|nasal|oral)\s*$/i.test(before)) {
      continue;
    }
    // Don't treat "drop" followed by "in" / "each" / "eye" / "ear" / "to" as remove
    if (kind === 'remove' && /\bdrop\b/i.test(matchText)) {
      const after = normalized.slice(m.index + matchText.length, m.index + matchText.length + 25);
      if (/^\s*(?:in|into|each|both|left|right|eye|ear|nose|twice|once|daily)/i.test(after)) {
        continue;
      }
    }
    // Don't split on "instruction(s)" inside Ophthalmology "lens instruction Constant Wear"
    if (kind === 'advice' && /\blens\s*$/i.test(before)) {
      continue;
    }
    // Don't split on "tests" if preceded by "function" / "blood" / "liver" / "renal" / "thyroid"
    if (kind === 'investigations' && /\b(?:function|blood|liver|renal|kidney|thyroid|sugar|urine|stool|allergy)\s*$/i.test(before)) {
      continue;
    }
    // Don't split on "prescribe" if preceded by "remove" / "cancel" / "delete"
    if (kind === 'medications' && /\b(?:remove|delete|cancel|clear|all|last)\s*$/i.test(before)) {
      continue;
    }
    if (kind === 'investigations' && /\b(?:remove|delete|cancel|clear|all|last)\s*$/i.test(before)) {
      continue;
    }
    if (kind === 'complaints' && /\b(?:remove|delete|cancel|clear|all|last)\s*$/i.test(before)) {
      continue;
    }
    if (kind === 'allergies' && /\b(?:remove|delete|cancel|clear|all|last)\s*$/i.test(before)) {
      continue;
    }
    if ((kind === 'provisionalDiagnosis' || kind === 'finalDiagnosis' || kind === 'secondaryDiagnosis' || kind === 'habits' || kind === 'womenWellness' || kind === 'referredToDoctor' || kind === 'drugHistory' || kind === 'coMorbidities' || kind === 'personalHistory' || kind === 'generalReports' || kind === 'ophthalmology' || kind === 'followUpInvestigations') && /\b(?:remove|delete|cancel|clear|all|last)\s*$/i.test(before)) {
      continue;
    }

    // Don't split on "vitals" inside "vitals stable" / "vitals normal" (general exam phrase)
    if (kind === 'vitals') {
      const after = normalized.slice(m.index + matchText.length, m.index + matchText.length + 24);
      if (/^\s*(?:are\s+)?(?:stable|normal|within\s+normal)/i.test(after)) {
        continue;
      }
    }
    // Don't split on "symptoms" inside "no symptoms" / "if symptoms persist"
    if (kind === 'complaints' && /\b(?:no|if|for|when|with)\s*$/i.test(before)) {
      continue;
    }

    matches.push({
      kind,
      rawHeader: matchText.trim(),
      start: startIdx,
      contentStart: startIdx + matchText.length,
      implicit: false,
    });
  }

  // Merge implicit vital starts (e.g. "Allergies: none. Pulse, 72. BP, 120/80.") so doctors don't have
  // to say "Vitals" before reading vitals after another section!
  const implicitHits = [];
  let vm;
  IMPLICIT_VITAL_TRIGGER_RE.lastIndex = 0;
  while ((vm = IMPLICIT_VITAL_TRIGGER_RE.exec(normalized)) !== null) {
    const startIdx = vm.index;
    const contentStart = startIdx + vm[0].length;
    if (vm[0].length === 0) {
      IMPLICIT_VITAL_TRIGGER_RE.lastIndex = startIdx + 1;
    }
    if (matches.some((em) => contentStart >= em.start && contentStart <= em.contentStart + 2)) {
      continue;
    }
    // Find the latest explicit match strictly before this vital trigger
    let prevExplicit = null;
    for (const em of matches) {
      if (em.start < startIdx) prevExplicit = em;
      else break;
    }
    if (prevExplicit) {
      if (prevExplicit.kind === 'vitals' || prevExplicit.kind === 'womenWellness') continue;
      if (prevExplicit.kind === 'remove') {
        const between = normalized.slice(prevExplicit.contentStart, startIdx);
        if (!/[.!?;]/.test(between)) continue;
      }
    }
    implicitHits.push({
      kind: 'vitals',
      rawHeader: '',
      start: startIdx,
      contentStart,
      implicit: true,
    });
  }

  if (implicitHits.length > 0) {
    const combined = [...matches, ...implicitHits].sort((a, b) => a.start - b.start);
    matches.length = 0;
    for (const item of combined) {
      const prev = matches[matches.length - 1];
      // Keep consecutive implicit vitals grouped into a single vitals clause
      if (item.implicit && prev && prev.kind === 'vitals') continue;
      matches.push(item);
    }
  }

  if (matches.length === 0) {
    const span = sliceSpan(0, normalized.length);
    return [{ kind: 'freeform', content: normalized, rawContent: span.rawContent, start: span.start, end: span.end, order: 0 }];
  }

  const clauses = [];
  if (matches[0].start > 2) {
    const leadSpan = sliceSpan(0, matches[0].start, /^[.,;:\s]+/, /[.,;:\s]+$/);
    if (leadSpan.content) {
      clauses.push({
        kind: 'freeform',
        content: leadSpan.content,
        rawContent: leadSpan.rawContent,
        start: leadSpan.start,
        end: leadSpan.end,
        order: 0,
      });
    }
  }

  for (let i = 0; i < matches.length; i++) {
    const curr = matches[i];
    const nextStart = i + 1 < matches.length ? matches[i + 1].start : normalized.length;
    const bodySpan = sliceSpan(curr.contentStart, nextStart, /^[:\-,.\s]+/, /[.,;\s]+$/);
    let body = bodySpan.content;
    if (body || curr.kind === 'remove') {
      // If a remove clause has a trailing non-remove sentence (e.g. "remove Azithromycin. Follow up..."),
      // only the first sentence belongs to remove if next header wasn't matched.
      if (curr.kind === 'remove') {
        const dotMatch = body.match(/(?<!\bDr)(?<!\bMr)(?<!\bMrs)(?<!\bMs)(?<!\bTab)(?<!\bCap)(?<!\bInj)(?<!\bSyp)[.!?]\s+/i);
        const dotIdx = dotMatch ? dotMatch.index : -1;
        if (dotIdx > 0) {
          const removeSpan = sliceSpan(bodySpan.normStart, bodySpan.normStart + dotIdx);
          const restSpan = sliceSpan(bodySpan.normStart + dotIdx + 1, bodySpan.normEnd);
          clauses.push({
            kind: 'remove',
            content: removeSpan.content,
            rawContent: removeSpan.rawContent,
            start: removeSpan.start,
            end: removeSpan.end,
            rawHeader: curr.rawHeader,
            order: clauses.length,
          });
          if (restSpan.content) {
            clauses.push({
              kind: 'freeform',
              content: restSpan.content,
              rawContent: restSpan.rawContent,
              start: restSpan.start,
              end: restSpan.end,
              order: clauses.length,
            });
          }
          continue;
        }
      }
      if (curr.kind === 'allergies') {
        const medSplitRe =
          /(?:,\s*|[.!?]\s+)(?=(?:continue|continuing|continued|resume|resumed|prescribe|prescribed|start|started|give|given|take|rx|tab(?:let)?s?|cap(?:sule)?s?|syp|syrup|inj(?:ection)?|inhaler)\b)/i;
        const ms = medSplitRe.exec(body);
        if (ms && ms.index > 0) {
          const allergySpan = sliceSpan(bodySpan.normStart, bodySpan.normStart + ms.index);
          const restSpan = sliceSpan(bodySpan.normStart + ms.index + ms[0].length, bodySpan.normEnd);
          if (allergySpan.content) {
            clauses.push({
              kind: 'allergies',
              rawHeader: curr.rawHeader,
              content: allergySpan.content,
              rawContent: allergySpan.rawContent,
              start: allergySpan.start,
              end: allergySpan.end,
              order: clauses.length,
              implicit: Boolean(curr.implicit),
            });
          }
          if (restSpan.content) {
            clauses.push({
              kind: 'freeform',
              content: restSpan.content,
              rawContent: restSpan.rawContent,
              start: restSpan.start,
              end: restSpan.end,
              order: clauses.length,
            });
          }
          continue;
        }
      }
      if (curr.kind === 'medications') {
        const sentRe =
          /(?<!\bDr)(?<!\bMr)(?<!\bMrs)(?<!\bMs)(?<!\bTab)(?<!\bCap)(?<!\bInj)(?<!\bSyp)(?<!\bOint)(?<!\bSusp)[.!?]\s+/gi;
        let sm;
        while ((sm = sentRe.exec(body)) !== null) {
          const nextSentenceStart = sm.index + sm[0].length;
          const nextSentence = body.slice(nextSentenceStart).split(/[.!?]\s+/)[0].trim();
          const hasMedFormOrDosing =
            /^(?:\d+(?:\.\d+)?(?:\s*\/\s*\d+(?:\.\d+)?)?\s*(?:mg|mcg|g|gm|ml|iu|%)\b|(?:for\s+|x\s+)?\d+\s*(?:days?|weeks?|months?|years?)\b|once\s+(?:a\s+day|daily)|twice\s+(?:a\s+day|daily)|thrice\s+(?:a\s+day|daily)|four\s+times\s+(?:a\s+day|daily)|\d\s+times\s+(?:a\s+day|daily)|daily\b|every\s+\d+\s+hours?\b|1\s+staley|one\s+staley|od\b|bd\b|bid\b|tds\b|tid\b|qid\b|hs\b|sos\b|prn\b|stat\b|(?:before|after|with)\s+(?:food|meals?|breakfast|lunch|dinner)|empty\s+stomach\b|[012](?:\.5)?\s*[-\s]\s*[012](?:\.5)?\s*[-\s]\s*[012](?:\.5)?)/i.test(
              nextSentence
            ) ||
            /\b(?:tab(?:let)?s?|cap(?:sule)?s?|syp|syrup|inj(?:ection)?|oint(?:ment)?|cream|gel|drops?|inhaler|spray|susp(?:ension)?|powder|sachet|lotion)\b/i.test(
              nextSentence
            ) ||
            /\b(?:\d+(?:\.\d+)?\s*(?:mg|mcg|gm|ml|iu)|od|bd|bid|tds|tid|qid|hs|sos|prn|once\s+daily|twice\s+daily|thrice\s+daily)\b/i.test(
              nextSentence
            );
          const startsNonMedClinical =
            /^(?:no\b|denies\b|denied\b|without\b|negative\s+for\b|absent\b|allergic\b|allerg(?:y|ies)\b|father\b|mother\b|sibling\b|brother\b|sister\b|family\s+history\b|history\s+of\b|patient\s+(?:has|had|presents|complains|is\s+allergic|denies)\b|diagnosed\b|diagnosis\b|impression\b|assessment\b|order(?:ed)?\b|advise[d]?\b|suggest(?:ed)?\b)/i.test(
              nextSentence
            );
          if (!hasMedFormOrDosing || startsNonMedClinical) {
            const medSpan = sliceSpan(bodySpan.normStart, bodySpan.normStart + sm.index);
            const restSpan = sliceSpan(bodySpan.normStart + nextSentenceStart, bodySpan.normEnd);
            if (medSpan.content) {
              clauses.push({
                kind: curr.kind,
                rawHeader: curr.rawHeader,
                content: medSpan.content,
                rawContent: medSpan.rawContent,
                start: medSpan.start,
                end: medSpan.end,
                order: clauses.length,
                implicit: Boolean(curr.implicit),
              });
            }
            if (restSpan.content) {
              clauses.push({
                kind: 'freeform',
                content: restSpan.content,
                rawContent: restSpan.rawContent,
                start: restSpan.start,
                end: restSpan.end,
                order: clauses.length,
              });
            }
            body = '';
            break;
          }
        }
        if (!body) continue;
      }
      clauses.push({
        kind: curr.kind,
        rawHeader: curr.rawHeader,
        content: body,
        rawContent: bodySpan.rawContent,
        start: bodySpan.start,
        end: bodySpan.end,
        order: clauses.length,
        implicit: Boolean(curr.implicit),
      });
    }
  }

  return clauses;
}

/**
 * Parse vitals from text chunk (also runs over freeform text).
 * Tolerates Whisper commas/periods/dashes between label and reading (e.g. "pulse , 72", "BP, 120/80").
 */
export function parseVitalsFromText(text, target = {}, options = {}) {
  const s = String(text || '');
  const { allowHomophones = false } = options;

  // Blood Pressure (tolerates "BP, 120/80", "B.P. 120/80", "blood pressure, 120, 80", and Whisper homophones inside explicit vitals)
  const bpRe = allowHomophones
    ? new RegExp(`\\b(?:(?:blood|blog|blud)\\s+pressure|pressure|b\\.?\\s*p\\.?)(?![A-Za-z0-9])${VSEP}(\\d{2,3})\\s*(?:[\\/\\-]|,\\s*|\\s+)\\s*(\\d{2,3})\\b`, 'i')
    : new RegExp(`\\b(?:blood\\s+pressure|b\\.?\\s*p\\.?)(?![A-Za-z0-9])${VSEP}(\\d{2,3})\\s*(?:[\\/\\-]|,\\s*|\\s+)\\s*(\\d{2,3})\\b`, 'i');
  const bpMatch = s.match(bpRe);
  if (bpMatch) {
    const sys = parseInt(bpMatch[1], 10);
    const dia = parseInt(bpMatch[2], 10);
    if (sys >= 50 && sys <= 260 && dia >= 30 && dia <= 160 && sys > dia) {
      target.bp = `${bpMatch[1]}/${bpMatch[2]}`;
    }
  }

  // Temperature (°F default in OneHealth, converts °C if specified or value < 45)
  const tempMatch = s.match(
    new RegExp(
      `\\b(?:temp(?:erature)?)(?![A-Za-z0-9])${VSEP}(\\d{2,3}(?:\\.\\d{1,2})?)\\s*(?:°?\\s*(c|celsius|centigrade|f|fahrenheit|degrees?)?)?\\b`,
      'i'
    )
  );
  if (tempMatch) {
    let val = parseFloat(tempMatch[1]);
    const unit = (tempMatch[2] || '').toLowerCase();
    if (val >= 34 && val <= 112) {
      if (unit.startsWith('c') || (val >= 34 && val <= 43)) {
        val = +((val * 9) / 5 + 32).toFixed(1);
      }
      target.temperature = String(val);
    }
  }

  // Pulse / Heart Rate (tolerates "pulse , 72", "pulse. 72", "HR, 84", and Whisper homophones inside explicit vitals)
  const pulseRe = allowHomophones
    ? new RegExp(
        `\\b(?:pulse(?:\\s+rate)?|heart\\s+rate|h\\.?\\s*r\\.?|p\\.?\\s*r\\.?|paul(?:s)?|polls?|pals?|palse)(?![A-Za-z0-9])${VSEP}(\\d{2,3})(?!\\s*(?:days?|weeks?|months?|years?|hours?|hrs?|mins?|minutes?|mg|mcg|ml|cm|kg|%))\\b`,
        'i'
      )
    : new RegExp(
        `\\b(?:pulse(?:\\s+rate)?|heart\\s+rate|h\\.?\\s*r\\.?|p\\.?\\s*r\\.?)(?![A-Za-z0-9])${VSEP}(\\d{2,3})(?!\\s*(?:days?|weeks?|months?|years?|hours?|hrs?|mins?|minutes?|mg|mcg|ml|cm|kg|%))\\b`,
        'i'
      );
  const pulseMatch = s.match(pulseRe);
  if (pulseMatch) {
    const pVal = parseInt(pulseMatch[1], 10);
    if (pVal >= 30 && pVal <= 240) {
      target.pulse = pulseMatch[1];
    }
  }

  // SpO2 (tolerates "SpO2, 98", "SpO2 , 98%", "S.P.O.2, 98", and fused Whisper "SPO 298" / "SpO298")
  const spo2Match = s.match(
    new RegExp(
      `\\b(?:sp\\s*[o0]\\s*2|s\\.?\\s*p\\.?\\s*[o0]\\.?\\s*2|spo\\s+two|oxygen\\s+sat(?:uration)?|o2\\s+sat(?:uration)?|saturation)(?![A-Za-z])${VSEP_OPT}(\\d{2,3})\\s*(?:%|percent)?`,
      'i'
    )
  );
  if (spo2Match) {
    const spoVal = parseInt(spo2Match[1], 10);
    if (spoVal >= 50 && spoVal <= 100) {
      target.spO2 = spo2Match[1];
    }
  }

  // Respiratory Rate (supports "respiratory, 18", "respiratory rate, 18", "RR, 16", "resp 20")
  const rrMatch = s.match(
    new RegExp(
      `\\b(?:respiratory(?:\\s+rate)?|resp(?:iration)?(?:\\s+rate)?|r\\.?\\s*r\\.?)(?![A-Za-z0-9])${VSEP}(\\d{1,2})\\s*(?:rpm|\\/min|per\\s+min(?:ute)?|breaths?(?:\\s+per\\s+min(?:ute)?)?)?\\b`,
      'i'
    )
  );
  if (rrMatch) {
    const rrVal = parseInt(rrMatch[1], 10);
    if (rrVal >= 6 && rrVal <= 60) {
      target.respiratory = rrMatch[1];
    }
  }

  // Height (cm or ft/in; tolerates "height, 172", "height , 5 ft 8 in", and homophone "high 172" inside explicit vitals)
  const heightReFtIn = allowHomophones
    ? new RegExp(`\\b(?:height|(?<!fever\\s+is\\s+)(?<!is\\s+)high)(?![A-Za-z0-9])${VSEP}(\\d)\\s*(?:feet|foot|ft|')\\s*(\\d{1,2})?\\s*(?:inches|inch|in|")?`, 'i')
    : new RegExp(`\\bheight(?![A-Za-z0-9])${VSEP}(\\d)\\s*(?:feet|foot|ft|')\\s*(\\d{1,2})?\\s*(?:inches|inch|in|")?`, 'i');
  const heightReCm = allowHomophones
    ? new RegExp(`\\b(?:height|(?<!fever\\s+is\\s+)(?<!is\\s+)high)(?![A-Za-z0-9])${VSEP}(\\d{2,3}(?:\\.\\d)?)\\s*(?:cm|centimeters?)?(?!\\s*(?:fever|bp|sugar|days?|weeks?|hours?|mins?|minutes?|mg|mcg))\\b`, 'i')
    : new RegExp(`\\bheight(?![A-Za-z0-9])${VSEP}(\\d{2,3}(?:\\.\\d)?)\\s*(?:cm|centimeters?)?\\b`, 'i');

  const heightFtIn = s.match(heightReFtIn);
  if (heightFtIn) {
    const cm = Math.round(parseInt(heightFtIn[1], 10) * 30.48 + (heightFtIn[2] ? parseInt(heightFtIn[2], 10) * 2.54 : 0));
    target.height = String(cm);
  } else {
    const heightCm = s.match(heightReCm);
    if (heightCm) {
      const hVal = parseFloat(heightCm[1]);
      if (hVal >= 40 && hVal <= 240) target.height = String(Math.round(hVal));
    }
  }

  // Weight (kg; tolerates "weight, 74", "weight , 74 kg", and homophone "wait 74" inside explicit vitals)
  const weightRe = allowHomophones
    ? new RegExp(`\\b(?:weight|wait)(?![A-Za-z0-9])${VSEP}(\\d{1,3}(?:\\.\\d)?)\\s*(?:kg|kgs|kilograms?)?(?!\\s*(?:mins?|minutes?|hrs?|hours?|secs?|seconds?|days?|weeks?|months?))\\b`, 'i')
    : new RegExp(`\\bweight(?![A-Za-z0-9])${VSEP}(\\d{1,3}(?:\\.\\d)?)\\s*(?:kg|kgs|kilograms?)?(?!\\s*(?:mins?|minutes?|hrs?|hours?|secs?|seconds?|days?|weeks?|months?))\\b`, 'i');
  const weightMatch = s.match(weightRe);
  if (weightMatch) {
    const wVal = parseFloat(weightMatch[1]);
    if (wVal >= 2 && wVal <= 250) target.weight = weightMatch[1];
  }

  // Auto-calculate BMI if height & weight present
  if (target.height && target.weight) {
    const h = parseFloat(target.height);
    const w = parseFloat(target.weight);
    if (h > 0 && w > 0) {
      target.bmi = String(+(w / ((h / 100) ** 2)).toFixed(1));
    }
  }

  // GRBS / RBS (tolerates "GRBS, 148", "blood sugar, 140")
  const grbsMatch = s.match(
    new RegExp(
      `\\b(?:g\\.?\\s*r\\.?\\s*b\\.?\\s*s\\.?|r\\.?\\s*b\\.?\\s*s\\.?|random\\s+blood\\s+sugar|blood\\s+sugar|c\\.?\\s*b\\.?\\s*s\\.?)(?![A-Za-z0-9])${VSEP}(\\d{2,3})\\s*(?:mg\\/dl|mg\\s*%)?\\b`,
      'i'
    )
  );
  if (grbsMatch) {
    const gVal = parseInt(grbsMatch[1], 10);
    if (gVal >= 20 && gVal <= 800) {
      target.grbs = grbsMatch[1];
    }
  }

  // Pain Score (tolerates "pain score, 4", "pain, 4/10", and never captures "chest pain 3 days")
  const painMatch = s.match(
    new RegExp(
      `\\bpain(?:\\s+score)?(?![A-Za-z0-9])${VSEP}(\\d{1,2})(?:\\s*(?:\\/|out\\s+of)\\s*10)?(?!\\s*(?:days?|weeks?|months?|years?|hours?|hrs?|mins?|minutes?|times?))\\b`,
      'i'
    )
  );
  if (painMatch) {
    const p = Math.min(10, Math.max(0, parseInt(painMatch[1], 10)));
    target.painScore = String(p);
  }

  // Performance Score (0-5 integer on live Angular 21 EMR, maxlength=1)
  const perfMatch = s.match(
    new RegExp(
      `\\b(?:performance\\s+score|ecog(?:\\s+score)?)(?![A-Za-z0-9])${VSEP}(\\d)(?:\\s*(?:\\/|out\\s+of)\\s*[45])?\\b`,
      'i'
    )
  );
  if (perfMatch) {
    const ps = parseInt(perfMatch[1], 10);
    if (ps >= 0 && ps <= 5) {
      target.performanceScore = String(ps);
    }
  }

  // MAC (Mid-Arm Circumference in cm, > 0 and <= 99.9; live EMR sets zeroNotAllowed=true and maxlength=4)
  const macMatch = s.match(
    new RegExp(
      `\\b(?:mid[\\s-]?arm\\s+circumference|mac)(?![A-Za-z0-9])${VSEP}(\\d{1,2}(?:\\.\\d)?)\\s*(?:cm|centimeters?)?\\b`,
      'i'
    )
  );
  if (macMatch) {
    const mVal = parseFloat(macMatch[1]);
    if (mVal > 0 && mVal <= 99.9) {
      target.mac = macMatch[1];
    }
  }

  return target;
}

/**
 * Split list items cleanly on commas, semicolons, "and" (while preserving known compound phrases)
 */
function splitClinicalItems(text) {
  const protectedText = String(text || '')
    .replace(/\b(Dr|Mr|Mrs|Ms|Tab|Cap|Inj|Syp|Oint|Susp)\.\s+/gi, '$1__DOT__ ')
    .replace(/\b(amoxicillin)\s+and\s+(clavulan(?:ate|ic\s+acid))\b/gi, '$1 + $2')
    .replace(/\b(t3|t4)\s+and\s+(tsh)\b/gi, '$1, $2')
    .replace(/\b(nausea)\s+and\s+(vomiting)\b/gi, '$1__AND__$2')
    .replace(/\b(cough)\s+and\s+(cold)\b/gi, '$1__AND__$2')
    .replace(/\b(s1)\s+and\s+(s2)\b/gi, '$1 $2')
    .replace(/\b(before|after)\s+and\s+/gi, '$1 ');

  return protectedText
    .split(/(?:\s*,\s*|\s*;\s*|\s*\.\s+|\s+\band\b\s+|\s+\balso\b\s+)/i)
    .map((x) => x.replace(/__AND__/g, ' and ').replace(/__DOT__/g, '.').trim())
    .filter((x) => x.length > 0);
}

function titleCase(str) {
  return String(str || '')
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/(^|\s)\S/g, (t) => t.toUpperCase());
}

/**
 * Parse complaints like "severe dry cough for 5 days", "fever, 3 days", "mild headache, 2 times a day, 1 week"
 */
function parseComplaintsClause(text) {
  let cleaned = text.replace(/^(?:of|are|is|patient\s+presents?\s+with|patient\s+has)\s+/i, '').trim();
  // Whisper often omits commas between back-to-back complaints ("Fever for 3 days Dry Cough for 5 days Headache for 2 days")
  cleaned = cleaned.replace(/\b(\d+\s*(?:hours?|days?|weeks?|months?|years?))\s+(?=[A-Za-z])/gi, '$1, ');

  // Re-attach comma-split modifiers (e.g. "fever, moderate, 3 days" or "severe, dry cough, 5 days")
  const DURATION_ONLY_RE = /^(?:for\s+|since\s+|x\s+|last\s+)?\d+\s*(?:hours?|days?|weeks?|months?|years?)$/i;
  const FREQ_ONLY_RE = /^(?:\d+\s+times\s+a\s+(?:day|week|month)|intermittent|continuous|occasional|frequent)$/i;
  const SEV_ONLY_RE = /^(?:mild|moderate|severe|profound)$/i;

  const results = [];
  for (const sentence of splitClinicalSentences(cleaned)) {
    if (!sentence || /^(?:none|nil|no\s+complaints?)$/i.test(sentence)) continue;

    const rawItems = splitClinicalItems(sentence);
    const items = [];
    let pendingPrefix = '';
    for (let i = 0; i < rawItems.length; i++) {
      const cur = rawItems[i].trim();
      if (!cur) continue;
      if (DURATION_ONLY_RE.test(cur) || FREQ_ONLY_RE.test(cur)) {
        if (items.length > 0) {
          items[items.length - 1] = `${items[items.length - 1]} ${cur}`;
        }
        continue;
      }
      if (SEV_ONLY_RE.test(cur)) {
        const next = rawItems[i + 1]?.trim() || '';
        const nextIsMod = !next || DURATION_ONLY_RE.test(next) || FREQ_ONLY_RE.test(next);
        if (items.length > 0 && nextIsMod && !/\b(?:mild|moderate|severe|profound)\b/i.test(items[items.length - 1])) {
          items[items.length - 1] = `${items[items.length - 1]} ${cur}`;
        } else {
          pendingPrefix = pendingPrefix ? `${pendingPrefix} ${cur}` : cur;
        }
        continue;
      }
      items.push(pendingPrefix ? `${pendingPrefix} ${cur}` : cur);
      pendingPrefix = '';
    }

    let negationActive = false;
    let familyActive = false;
    for (const raw of items) {
      let part = raw.trim();
      if (!part || /^(?:none|nil|no\s+complaints?)$/i.test(part)) continue;

      const isPseudoNeg = DIAG_PSEUDO_NEG_RE.test(part);
      const isPreNeg = !isPseudoNeg && DIAG_NEGATION_RE.test(part);
      const isPostNeg = !isPseudoNeg && DIAG_POST_NEGATION_RE.test(part);

      if (DIAG_FAMILY_RE.test(part)) {
        familyActive = true;
        if (isPreNeg) negationActive = true;
        continue;
      }
      if (familyActive) {
        if (DIAG_AFFIRMATIVE_RESET_RE.test(part) || /^patient\b/i.test(part)) {
          familyActive = false;
          negationActive = false;
        } else {
          continue;
        }
      }

      if (isPreNeg) {
        negationActive = true;
        continue;
      }
      if (isPostNeg) continue;
      if (negationActive) {
        if (DIAG_AFFIRMATIVE_RESET_RE.test(part)) {
          negationActive = false;
        } else {
          continue;
        }
      }

      let severity = '';
      const sevMatch = part.match(/\b(mild|moderate|severe|profound)\b/i);
      if (sevMatch) {
        severity = titleCase(sevMatch[1]);
        part = part.replace(sevMatch[0], ' ').trim();
      }

      let frequency = '';
      const freqMatch = part.match(/\b(\d+\s+times\s+a\s+(?:day|week|month)|intermittent|continuous|occasional|frequent)\b/i);
      if (freqMatch) {
        frequency = freqMatch[1].trim();
        part = part.replace(freqMatch[0], ' ').trim();
      }

      let duration = '';
      const durMatch = part.match(/\b(?:for\s+|since\s+|x\s+|last\s+)?(\d+\s*(?:hours?|days?|weeks?|months?|years?))\b/i);
      if (durMatch) {
        duration = durMatch[1].replace(/\s+/g, ' ').trim();
        part = part.replace(durMatch[0], ' ').trim();
      }

      const name = part
        .replace(/^[,.:;\-\s]+|[,.:;\-\s]+$/g, '')
        .replace(/\b(?:of|for|since|with|lasting|duration)\s*$/i, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (name.length >= 2) {
        results.push({
          name: titleCase(name),
          severity: severity || 'Moderate',
          frequency: frequency || '',
          duration: duration || '',
          raw,
        });
      }
    }
  }
  return results;
}

const KNOWN_ALLERGY_BOUNDARY = /\b(penicillin|aspirin|sulfa\s+drugs?|sulfa|ibuprofen|nsaids?|amoxicillin|cephalosporins?|latex|peanuts?|shellfish|pollen|dust|eggs?|milk|iodine|contrast\s+dye|morphine|codeine)\b/gi;

const NO_KNOWN_ALLERGY_RE = /^(?:none|nil|no\s+known(?:\s+drug)?\s+allerg(?:y|ies)|nkda|nka|no\s+allerg(?:y|ies))$/i;

function isNoKnownAllergyClause(text) {
  const cleaned = String(text || '').replace(/^(?:to|are|is|of|include)\s+/i, '').trim();
  return NO_KNOWN_ALLERGY_RE.test(cleaned);
}

function parseAllergiesClause(text) {
  const cleaned = text.replace(/^(?:to|are|is|of|include)\s+/i, '').trim();
  if (NO_KNOWN_ALLERGY_RE.test(cleaned)) {
    return [];
  }
  // If Whisper omits commas between back-to-back known allergies ("Penicillin Aspirin"), split them cleanly
  if (!/[,;.]/.test(cleaned) && !/\band\b/i.test(cleaned)) {
    const hits = [...cleaned.matchAll(KNOWN_ALLERGY_BOUNDARY)];
    if (hits.length >= 2) {
      return hits.map((h) => titleCase(h[0].trim()));
    }
  }
  return splitClinicalItems(cleaned)
    .map((a) => a.replace(/^(?:allergic\s+to|allergy\s+to|to)\s+/i, '').trim())
    .filter((a) => a.length >= 2 && !/^(?:none|nil|no)$/i.test(a))
    .map((a) => titleCase(a));
}

function isNegativeHistoryClause(text) {
  const cleaned = String(text || '').replace(/^(?:of|is|are|includes?)\s+/i, '').trim();
  return /^(?:none|nil|no|no\s+significant(?:\s+family)?(?:\s+history)?|nothing\s+significant|no\s+family\s+history|negative)$/i.test(cleaned);
}

function isNegativeHabitsClause(text) {
  const cleaned = String(text || '').replace(/^(?:are|is|of|include|includes)\s+/i, '').trim();
  return /^(?:none|nil|no|no\s+(?:personal\s+|social\s+)?habits?|nothing\s+significant)$/i.test(cleaned);
}

function parseDrugHistoryClause(text) {
  const cleaned = String(text || '').replace(/^(?:are|is|of|include|includes|taking|currently\s+taking)\s+/i, '').trim();
  if (!cleaned || /^(?:none|nil|no\s+(?:drugs?|medications?))$/i.test(cleaned)) return [];
  return splitClinicalItems(cleaned)
    .map((item) => item.replace(/^(?:taking|on|currently\s+on)\s+/i, '').trim())
    .filter((item) => item.length >= 2 && !/^(?:none|nil|no)$/i.test(item));
}

function parseSimpleHistoryChipsClause(text) {
  const cleaned = String(text || '').replace(/^(?:of|is|are|includes?)\s+/i, '').trim();
  if (!cleaned || /^(?:none|nil|no\s+significant|nothing\s+significant)$/i.test(cleaned)) return [];
  return splitClinicalItems(cleaned)
    .map((item) => item.trim())
    .filter((item) => item.length >= 2 && !/^(?:none|nil|no)$/i.test(item))
    .map((item) => titleCase(item));
}

function parseOphthalmologyClause(text, target = { arRx: {}, visualAcuity: {}, slitLamp: {} }) {
  const s = String(text || '').trim();
  if (!s) return target;
  if (!target.arRx) target.arRx = {};
  if (!target.visualAcuity) target.visualAcuity = {};
  if (!target.slitLamp) target.slitLamp = {};

  const numSign = '([+-]?\\d+(?:\\.\\d{1,2})?)';
  const vaVal = '(\\d+\\s*\\/\\s*\\d+(?:\\s*[+-]\\d)?|cf|hm|pl|npl|n\\d+)';
  // Do NOT consume '-' as a separator so signed sphere/cylinder values like "-1.25" keep their sign!
  const OPH_SEP = '(?:\\s*[,.:;=]+\\s*(?:(?:is|of|at)\\s+)?|\\s+(?:is|of|at)\\s+|\\s+)';

  // Visual Acuity fields
  const odWo = s.match(new RegExp(`\\b(?:od|right(?:\\s+eye)?)\\s+(?:without\\s+glass(?:es)?|unaided|ucva)${VSEP}${vaVal}`, 'i'))
    || s.match(new RegExp(`\\b(?:without\\s+glass(?:es)?|unaided|ucva)\\s+(?:od|right(?:\\s+eye)?)${VSEP}${vaVal}`, 'i'));
  if (odWo) target.visualAcuity.odWithoutGlass = odWo[1].replace(/\s+/g, '');

  const osWo = s.match(new RegExp(`\\b(?:os|left(?:\\s+eye)?)\\s+(?:without\\s+glass(?:es)?|unaided|ucva)${VSEP}${vaVal}`, 'i'))
    || s.match(new RegExp(`\\b(?:without\\s+glass(?:es)?|unaided|ucva)\\s+(?:os|left(?:\\s+eye)?)${VSEP}${vaVal}`, 'i'));
  if (osWo) target.visualAcuity.osWithoutGlass = osWo[1].replace(/\s+/g, '');

  const odW = s.match(new RegExp(`\\b(?:od|right(?:\\s+eye)?)\\s+(?:with\\s+glass(?:es)?|aided|bcva)${VSEP}${vaVal}`, 'i'))
    || s.match(new RegExp(`\\b(?:with\\s+glass(?:es)?|aided|bcva)\\s+(?:od|right(?:\\s+eye)?)${VSEP}${vaVal}`, 'i'));
  if (odW) target.visualAcuity.odWithGlass = odW[1].replace(/\s+/g, '');

  const osW = s.match(new RegExp(`\\b(?:os|left(?:\\s+eye)?)\\s+(?:with\\s+glass(?:es)?|aided|bcva)${VSEP}${vaVal}`, 'i'))
    || s.match(new RegExp(`\\b(?:with\\s+glass(?:es)?|aided|bcva)\\s+(?:os|left(?:\\s+eye)?)${VSEP}${vaVal}`, 'i'));
  if (osW) target.visualAcuity.osWithGlass = osW[1].replace(/\s+/g, '');

  const nearVa = s.match(new RegExp(`\\bnear\\s+(?:vision|v\\/?a)${VSEP}([^,.;]+)`, 'i'));
  if (nearVa) target.visualAcuity.nearVision = nearVa[1].trim();

  const colVis = s.match(new RegExp(`\\bcolou?r\\s+vision${VSEP}([^,.;]+)`, 'i'));
  if (colVis) target.visualAcuity.colourVision = colVis[1].trim();

  // AR / Rx fields
  const setArRx = (re, key) => {
    const m = s.match(re);
    if (m) target.arRx[key] = m[1].trim();
  };
  setArRx(new RegExp(`\\bar\\s+(?:od|right)\\s+sph(?:ere)?${OPH_SEP}${numSign}`, 'i'), 'arRightSph');
  setArRx(new RegExp(`\\bar\\s+(?:os|left)\\s+sph(?:ere)?${OPH_SEP}${numSign}`, 'i'), 'arLeftSph');
  setArRx(new RegExp(`\\bar\\s+(?:od|right)\\s+cyl(?:inder)?${OPH_SEP}${numSign}`, 'i'), 'arRightCyl');
  setArRx(new RegExp(`\\bar\\s+(?:os|left)\\s+cyl(?:inder)?${OPH_SEP}${numSign}`, 'i'), 'arLeftCyl');
  setArRx(new RegExp(`\\bar\\s+(?:od|right)\\s+axis${OPH_SEP}(\\d{1,3})`, 'i'), 'arRightAxis');
  setArRx(new RegExp(`\\bar\\s+(?:os|left)\\s+axis${OPH_SEP}(\\d{1,3})`, 'i'), 'arLeftAxis');

  setArRx(new RegExp(`\\bdv\\s+(?:od|right)\\s+sph(?:ere)?${OPH_SEP}${numSign}`, 'i'), 'dvOdSph');
  setArRx(new RegExp(`\\bdv\\s+(?:os|left)\\s+sph(?:ere)?${OPH_SEP}${numSign}`, 'i'), 'dvOsSph');
  setArRx(new RegExp(`\\bdv\\s+(?:od|right)\\s+cyl(?:inder)?${OPH_SEP}${numSign}`, 'i'), 'dvOdCyl');
  setArRx(new RegExp(`\\bdv\\s+(?:os|left)\\s+cyl(?:inder)?${OPH_SEP}${numSign}`, 'i'), 'dvOsCyl');
  setArRx(new RegExp(`\\bdv\\s+(?:od|right)\\s+axis${OPH_SEP}(\\d{1,3})`, 'i'), 'dvOdAxis');
  setArRx(new RegExp(`\\bdv\\s+(?:os|left)\\s+axis${OPH_SEP}(\\d{1,3})`, 'i'), 'dvOsAxis');
  setArRx(new RegExp(`\\bdv\\s+(?:od|right)\\s+v\\/?a${OPH_SEP}${vaVal}`, 'i'), 'dvOdVa');
  setArRx(new RegExp(`\\bdv\\s+(?:os|left)\\s+v\\/?a${OPH_SEP}${vaVal}`, 'i'), 'dvOsVa');
  setArRx(new RegExp(`\\bnv\\s+(?:od|right)\\s+add${OPH_SEP}${numSign}`, 'i'), 'nvOdAdd');
  setArRx(new RegExp(`\\bnv\\s+(?:os|left)\\s+add${OPH_SEP}${numSign}`, 'i'), 'nvOsAdd');
  setArRx(new RegExp(`\\bnv\\s+(?:od|right)\\s+v\\/?a${OPH_SEP}${vaVal}`, 'i'), 'nvOdVa');
  setArRx(new RegExp(`\\bnv\\s+(?:os|left)\\s+v\\/?a${OPH_SEP}${vaVal}`, 'i'), 'nvOsVa');

  setArRx(new RegExp(`\\bpd\\s+(?:re|od|right)${VSEP}(\\d{2}(?:\\.\\d)?)`, 'i'), 'pdRe');
  setArRx(new RegExp(`\\bpd\\s+(?:le|os|left)${VSEP}(\\d{2}(?:\\.\\d)?)`, 'i'), 'pdLe');

  const lensTypeM = s.match(/\blens\s+type[\s:,=-]*(photo\s*chromic|glass|plastic|arc)\b/i);
  if (lensTypeM) {
    const v = lensTypeM[1].toLowerCase().replace(/\s+/g, '');
    target.arRx.lensType = v === 'photochromic' ? 'Photo Chromic' : v === 'arc' ? 'ARC' : titleCase(lensTypeM[1]);
  }
  const lensInstM = s.match(/\blens\s+instructions?[\s:,=-]*(distance\s+only|nv\s+only|constant\s+wear|vocational\s+use)\b/i);
  if (lensInstM) {
    const v = lensInstM[1].toLowerCase();
    target.arRx.lensInstruction = v.startsWith('nv') ? 'NV Only' : titleCase(v);
  }
  const occM = s.match(new RegExp(`\\boccupation${VSEP}([^,.;]+)`, 'i'));
  if (occM) target.arRx.occupation = occM[1].trim();

  // Slit Lamp Findings (13 rows x OD/OS)
  const slitRows = [
    ['Lids', 'lids?'],
    ['Conjunctiva', 'conjunctiva'],
    ['Cornea', 'cornea'],
    ['Ant. Chamber', 'ant\\.?\\s*chamber|anterior\\s+chamber'],
    ['Iris', 'iris'],
    ['Pupil', 'pupils?'],
    ['Lens', 'lens(?!\\s+(?:type|instructions?))'],
    ['Vitreous', 'vitreous'],
    ['Ocular Motility', 'ocular\\s+motility|motility'],
    ['Fundus', 'fundus'],
    ['NCT', 'nct'],
    ['Gonio', 'gonio(?:scopy)?'],
    ['Duct', 'duct'],
  ];
  for (const [label, pat] of slitRows) {
    const odRe = new RegExp(`\\b(?:(?:od|right(?:\\s+eye)?)\\s+(?:${pat})|(?:${pat})\\s+(?:od|right(?:\\s+eye)?))${VSEP}([^,.;]+)`, 'i');
    const osRe = new RegExp(`\\b(?:(?:os|left(?:\\s+eye)?)\\s+(?:${pat})|(?:${pat})\\s+(?:os|left(?:\\s+eye)?))${VSEP}([^,.;]+)`, 'i');
    const ouRe = new RegExp(`\\b(?:(?:ou|both(?:\\s+eyes)?)\\s+(?:${pat})|(?:${pat})\\s+(?:ou|both(?:\\s+eyes)?))${VSEP}([^,.;]+)`, 'i');
    const mOu = s.match(ouRe);
    if (mOu) {
      if (!target.slitLamp[label]) target.slitLamp[label] = {};
      target.slitLamp[label].od = mOu[1].trim();
      target.slitLamp[label].os = mOu[1].trim();
    }
    const mOd = s.match(odRe);
    if (mOd) {
      if (!target.slitLamp[label]) target.slitLamp[label] = {};
      target.slitLamp[label].od = mOd[1].trim();
    }
    const mOs = s.match(osRe);
    if (mOs) {
      if (!target.slitLamp[label]) target.slitLamp[label] = {};
      target.slitLamp[label].os = mOs[1].trim();
    }
  }

  return target;
}

function parseClinicalHistoryClause(text, familyOut = null) {
  const cleaned = text.replace(/^(?:of|is|are|includes?)\s+/i, '').trim();
  if (/^(?:none|nil|no\s+significant|nothing\s+significant)$/i.test(cleaned)) return [];

  // Re-attach comma-split durations ("diabetes, 5 years, hypertension, 3 years")
  const DUR_MOD_RE = /^(?:for\s+|since\s+)?\d{1,2}\s*(?:years?|yrs?|months?|mos?)$/i;
  const results = [];

  for (const sentence of splitClinicalSentences(cleaned)) {
    if (!sentence || /^(?:none|nil|no\s+significant|nothing\s+significant)$/i.test(sentence)) continue;

    const items = [];
    for (const raw of splitClinicalItems(sentence)) {
      if (items.length > 0 && DUR_MOD_RE.test(raw)) {
        items[items.length - 1] = `${items[items.length - 1]} ${raw}`;
      } else {
        items.push(raw);
      }
    }

    let negationActive = false;
    let familyActive = false;
    let activeFamilyRel = '';
    for (const raw of items) {
      let part = raw.trim();
      if (!part) continue;
      const isPseudoNeg = DIAG_PSEUDO_NEG_RE.test(part);
      const isPreNeg = !isPseudoNeg && DIAG_NEGATION_RE.test(part);
      const isPostNeg = !isPseudoNeg && DIAG_POST_NEGATION_RE.test(part);

      if (DIAG_FAMILY_RE.test(part)) {
        familyActive = true;
        if (isPreNeg) {
          negationActive = true;
        } else {
          negationActive = false;
          const parsedFam = parseFamilyHistoryClause(part);
          if (parsedFam.length > 0 && parsedFam[0].relationship) {
            activeFamilyRel = parsedFam[0].relationship;
          }
          if (Array.isArray(familyOut)) {
            for (const f of parsedFam) familyOut.push(f);
          }
        }
        continue;
      }
      if (familyActive) {
        if (DIAG_AFFIRMATIVE_RESET_RE.test(part) || /^patient\b/i.test(part)) {
          familyActive = false;
          activeFamilyRel = '';
          negationActive = false;
        } else {
          if (!negationActive && !isPreNeg && !isPostNeg && Array.isArray(familyOut)) {
            const parsedFam = parseFamilyHistoryClause(activeFamilyRel ? `${activeFamilyRel} had ${part}` : part);
            for (const f of parsedFam) familyOut.push(f);
          } else if (isPreNeg) {
            negationActive = true;
          }
          continue;
        }
      }

      if (isPreNeg) {
        negationActive = true;
        continue;
      }
      if (isPostNeg) continue;
      if (negationActive) {
        if (DIAG_AFFIRMATIVE_RESET_RE.test(part)) negationActive = false;
        else continue;
      }

      let years = null;
      let months = null;

      const yrMatch = part.match(/\b(?:for\s+|since\s+)?(\d{1,2})\s*(?:years?|yrs?)\b/i);
      if (yrMatch) {
        years = parseInt(yrMatch[1], 10);
        part = part.replace(yrMatch[0], ' ').trim();
      }
      const moMatch = part.match(/\b(?:for\s+|since\s+)?(\d{1,2})\s*(?:months?|mos?)\b/i);
      if (moMatch) {
        months = parseInt(moMatch[1], 10);
        part = part.replace(moMatch[0], ' ').trim();
      }

      const diseaseName = part.replace(/^(?:had|has)\s+/i, '').replace(/\b(?:for|since|of)\s*$/i, '').replace(/\s+/g, ' ').trim();
      if (DIAG_NEGATION_RE.test(diseaseName) && !DIAG_PSEUDO_NEG_RE.test(diseaseName)) continue;
      if (DIAG_POST_NEGATION_RE.test(diseaseName) && !DIAG_PSEUDO_NEG_RE.test(diseaseName)) continue;
      if (diseaseName.length >= 2) {
        results.push({
          diseaseName: titleCase(diseaseName),
          years,
          months,
          remarks: '',
        });
      }
    }
  }
  return results;
}

function parseFamilyHistoryClause(text) {
  const cleaned = text.replace(/^(?:of|is|are)\s+/i, '').trim();
  if (/^(?:none|nil|no\s+significant|nothing\s+significant)$/i.test(cleaned)) return [];

  // Re-attach comma-split relationships ("diabetes, father, hypertension, mother")
  const REL_MOD_RE = /^(?:in\s+)?(?:father|mother|brother|sister|grandfather|grandmother|paternal|maternal|sibling|parent)$/i;
  const items = [];
  for (const raw of splitClinicalItems(cleaned)) {
    if (items.length > 0 && REL_MOD_RE.test(raw)) {
      items[items.length - 1] = `${items[items.length - 1]} ${raw}`;
    } else {
      items.push(raw);
    }
  }

  const results = [];
  for (const raw of items) {
    let part = raw.trim();
    if (!part) continue;
    if (DIAG_NEGATION_RE.test(part) && !DIAG_PSEUDO_NEG_RE.test(part)) continue;
    let relationship = '';
    const relMatch = part.match(/\b(?:in\s+)?(father|mother|brother|sister|grandfather|grandmother|paternal|maternal|sibling|parent)\b/i);
    if (relMatch) {
      relationship = titleCase(relMatch[1]);
      part = part.replace(relMatch[0], ' ').trim();
    }
    const diseaseName = part
      .replace(/^(?:(?:had|has)\s+)?(?:a\s+)?(?:(?:past\s+|medical\s+|family\s+)?history\s+of\s+|h\/o\s+)?/i, '')
      .replace(/^(?:had|has|with)\s+/i, '')
      .replace(/\b(?:in|of|history)\s*$/i, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (DIAG_NEGATION_RE.test(diseaseName) && !DIAG_PSEUDO_NEG_RE.test(diseaseName)) continue;
    if (DIAG_POST_NEGATION_RE.test(diseaseName) && !DIAG_PSEUDO_NEG_RE.test(diseaseName)) continue;
    if (diseaseName.length >= 2) {
      results.push({
        diseaseName: titleCase(diseaseName),
        relationship,
        years: null,
        months: null,
        remarks: relationship ? `In ${relationship}` : '',
      });
    }
  }
  return results;
}

function parseGeneralWellnessClause(text, target = {}) {
  const s = String(text || '');
  const exMatch = s.match(
    new RegExp(
      `\\b(?:exercise|physical\\s+activity|workout)(?![A-Za-z0-9])${VSEP}(.+?)(?=\\s*(?:[.,;]|\\bdiet(?:\\s+plan)?\\b|\\bsleep(?:\\s+duration)?\\b|$))`,
      'i'
    )
  );
  if (exMatch) target.addSomeExercise = exMatch[1].trim();

  const dietMatch = s.match(
    new RegExp(
      `\\b(?:diet(?:\\s+plan)?)(?![A-Za-z0-9])${VSEP}(.+?)(?=\\s*(?:[.,;]|\\bsleep(?:\\s+duration)?\\b|\\bexercise\\b|$))`,
      'i'
    )
  );
  if (dietMatch) target.dietPlan = dietMatch[1].trim();

  const sleepMatch = s.match(
    new RegExp(
      `\\bsleep(?:\\s+duration)?(?![A-Za-z0-9])${VSEP}(\\d{1,2})\\s*(hours?|hrs?|minutes?|mins?)\\b`,
      'i'
    )
  );
  if (sleepMatch) {
    target.sleepDuration = sleepMatch[1];
    target.durationUnit = /min/i.test(sleepMatch[2]) ? 'mins' : 'hrs';
  }
  return target;
}

function parseSmallWordNumber(token) {
  const t = String(token || '').trim().toLowerCase();
  if (/^\d+$/.test(t)) return t;
  if (t in WORD_NUMBERS && Number.isInteger(WORD_NUMBERS[t])) return String(WORD_NUMBERS[t]);
  return null;
}

/**
 * Parse Habits (#HABITS / app-habits):
 * e.g. "Smoking regular current 5 nos per day, Alcohol occasional previous 60 ml per day"
 */
function parseHabitsClause(text) {
  let cleaned = String(text || '').replace(/^(?:are|is|of|include|includes)\s+/i, '').trim();
  if (!cleaned || /^(?:none|nil|no\s+habits?)$/i.test(cleaned)) return [];

  // Insert comma boundaries if Whisper runs habits back-to-back after a consumption unit
  cleaned = cleaned.replace(
    /\b(\d+(?:\.\d+)?[\s-]*(?:milliliters?|ml|units?|nos?\.?|numbers?|cigarettes?|packs?|times?)(?:\s*(?:\/|\b(?:per|a|every)\b)\s*(?:day|week)|\s+(?:daily|weekly)))\s+(?=[A-Za-z])/gi,
    '$1, '
  );

  const rawItems = splitClinicalItems(cleaned);
  // Re-attach comma-split habit attributes ("smoking, regular, current, 5 nos per day")
  const HABIT_MOD_RE =
    /^(?:occas?s?ion[ae]l(?:ly)?|occational(?:ly)?|social|infrequent|regular(?:ly)?|habitual|previous(?:ly)?|past|former|ex|stopped|quit|current(?:ly)?|active|present|daily|weekly|\d+(?:\.\d+)?[\s-]*(?:milliliters?|ml|m\.?l\.?|units?|nos?\.?|numbers?|notes?|cigarettes?|packs?|times?|\/|\bper\b).*)$/i;
  const items = [];
  for (const raw of rawItems) {
    if (items.length > 0 && HABIT_MOD_RE.test(raw)) {
      items[items.length - 1] = `${items[items.length - 1]} ${raw}`;
    } else {
      items.push(raw);
    }
  }
  const results = [];

  for (const raw of items) {
    let part = raw.trim();
    if (!part || /^(?:none|nil|no)$/i.test(part)) continue;

    let habitPattern = '';
    if (/\b(?:occas?s?ion[ae]l(?:ly)?|occational(?:ly)?|social|infrequent)\b/i.test(part)) {
      habitPattern = 'occasional';
      part = part.replace(/\b(?:occas?s?ion[ae]l(?:ly)?|occational(?:ly)?|social|infrequent)\b/gi, ' ').trim();
    } else if (/\b(?:regular(?:ly)?|habitual)\b/i.test(part)) {
      habitPattern = 'regular';
      part = part.replace(/\b(?:regular(?:ly)?|habitual)\b/gi, ' ').trim();
    }

    let habitHistory = '';
    if (/\b(?:previous(?:ly)?|past|former|ex|stopped|quit)\b/i.test(part)) {
      habitHistory = 'previous';
      part = part.replace(/\b(?:previous(?:ly)?|past|former|ex|stopped|quit)\b/gi, ' ').trim();
    } else if (/\b(?:current(?:ly)?|active|present)\b/i.test(part)) {
      habitHistory = 'current';
      part = part.replace(/\b(?:current(?:ly)?|active|present)\b/gi, ' ').trim();
    }

    let consumption = '';
    const consMatch =
      part.match(
        /\b(\d+(?:\.\d+)?)[\s-]*(milliliters?|ml|m\.?l\.?|units?|nos?\.?|numbers?|notes?|cigarettes?|packs?|times?)(?:\s*(?:\/|\b(?:per|a|every)\b)\s*(day|daily|week|weekly)|\s+(daily|weekly))?\b/i
      ) || part.match(/\b(\d+(?:\.\d+)?)\s*(?:\/|\b(?:per|a|every)\b)\s*(day|week)\b/i);

    if (consMatch) {
      const qty = consMatch[1];
      const rawUnit = (consMatch[2] || '').toLowerCase();
      const period = (consMatch[3] || consMatch[4] || '').toLowerCase();
      let unitLabel = 'Nos/Day';
      if (rawUnit.startsWith('ml') || rawUnit.startsWith('m.l') || rawUnit.startsWith('milli')) unitLabel = 'ml/Day';
      else if (rawUnit.startsWith('unit')) unitLabel = 'Unit/Day';
      else if (rawUnit.startsWith('pack')) unitLabel = 'Pack/Week';
      else if (rawUnit.startsWith('time')) unitLabel = 'Times/Week';
      else if (rawUnit === 'week' || period.startsWith('week')) unitLabel = 'Times/Week';
      else unitLabel = 'Nos/Day';
      consumption = `${qty} ${unitLabel}`;
      part = part.replace(consMatch[0], ' ').trim();
    }

    // If "daily" still remains as pattern cue
    if (!habitPattern && /\bdaily\b/i.test(part)) {
      habitPattern = 'regular';
      part = part.replace(/\bdaily\b/gi, ' ').trim();
    }

    const habitName = part
      .replace(/\b(?:habit|consumption|intake|use|user|of|for|at|with)\b/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    if (habitName.length >= 2) {
      results.push({
        habitName: titleCase(habitName),
        habitPattern,
        habitHistory,
        consumption,
        raw,
      });
    }
  }

  return results;
}

/**
 * Parse Women Wellness (#WOMEN_WELLNESS / app-women-wellness)
 */
function parseWomenWellnessClause(text, target = {}) {
  const s = String(text || '');

  // Pregnancy Status (check Non Pregnant BEFORE Pregnant!)
  if (/\b(?:non[\s-]?pregnant|not\s+pregnant)\b/i.test(s)) {
    target.pregnancyStatus = 'Non Pregnant';
  } else if (/\bpregnant\b/i.test(s)) {
    target.pregnancyStatus = 'Pregnant';
  }

  // Obstetric shorthand G2 P1 L1 A0
  const gplaMatch = s.match(/\bg\s*(\d{1,2})\s*p\s*(\d{1,2})(?:\s*l\s*(\d{1,2}))?(?:\s*a\s*(\d{1,2}))?\b/i);
  if (gplaMatch) {
    target.gravidaValue = gplaMatch[1];
    target.paraValue = gplaMatch[2];
    if (gplaMatch[3] !== undefined) target.livingValue = gplaMatch[3];
    if (gplaMatch[4] !== undefined) target.abortionValue = gplaMatch[4];
  }

  const numToken = '(\\d{1,2}|zero|oh|one|two|three|four|five|six|seven|eight|nine|ten)';
  const gMatch = s.match(new RegExp(`\\bgrav[ie][dt]a(?![A-Za-z0-9])${VSEP}${numToken}\\b`, 'i'));
  if (gMatch) {
    const v = parseSmallWordNumber(gMatch[1]);
    if (v !== null) target.gravidaValue = v;
  }
  const pMatch = s.match(new RegExp(`\\b(?:para|parity)(?![A-Za-z0-9])${VSEP}${numToken}\\b`, 'i'));
  if (pMatch) {
    const v = parseSmallWordNumber(pMatch[1]);
    if (v !== null) target.paraValue = v;
  } else if (/\bpara(?:one|wan|won)\b/i.test(s)) {
    target.paraValue = '1';
  }
  const lMatch = s.match(new RegExp(`\\b(?:living|live)(?![A-Za-z0-9])${VSEP}${numToken}\\b`, 'i'));
  if (lMatch) {
    const v = parseSmallWordNumber(lMatch[1]);
    if (v !== null) target.livingValue = v;
  }
  const aMatch = s.match(new RegExp(`\\babortions?(?![A-Za-z0-9])${VSEP}${numToken}\\b`, 'i'));
  if (aMatch) {
    const v = parseSmallWordNumber(aMatch[1]);
    if (v !== null) target.abortionValue = v;
  }

  // Cycles (Irregular BEFORE Regular!)
  if (new RegExp(`\\b(?:cycles?(?![A-Za-z0-9])${VSEP}irregular|irregular\\s+cycles?)\\b`, 'i').test(s)) {
    target.cycles = 'Irregular';
  } else if (new RegExp(`\\b(?:cycles?(?![A-Za-z0-9])${VSEP}regular|regular\\s+cycles?)\\b`, 'i').test(s)) {
    target.cycles = 'Regular';
  }

  // Cycle Days (handles "cycles regular 28 days", "cycles regular, 28 days", "28 days cycles", "days, 28")
  const daysMatch =
    s.match(new RegExp(`\\bcycles?(?![A-Za-z0-9])${VSEP}(?:regular|irregular)?[,;:\\s]*(?:every|of|for)?\\s*(\\d{1,2})\\s*days?\\b`, 'i')) ||
    s.match(/\b(\d{1,2})\s*days?\s+cycles?\b/i) ||
    s.match(new RegExp(`\\bcycle\\s+days?(?![A-Za-z0-9])${VSEP}(\\d{1,2})\\b`, 'i')) ||
    s.match(new RegExp(`\\bdays(?![A-Za-z0-9])${VSEP}(\\d{1,2})\\b`, 'i'));
  if (daysMatch) {
    const d = parseInt(daysMatch[1], 10);
    if (d >= 1 && d <= 90) target.days = daysMatch[1];
  }

  // Bleeding (check Normal With Clot BEFORE Normal!)
  const bleedMatch = s.match(
    new RegExp(
      `\\bbleeding(?![A-Za-z0-9])${VSEP}(normal\\s+with\\s+clots?|decreased?|reduced|scanty|increased?|heavy|excessive|normal)\\b`,
      'i'
    )
  );
  if (bleedMatch) {
    const b = bleedMatch[1].toLowerCase();
    if (b.includes('clot')) target.bleeding = 'Normal With Clot';
    else if (b.startsWith('dec') || b.startsWith('red') || b.startsWith('scant')) target.bleeding = 'Decrease';
    else if (b.startsWith('inc') || b.startsWith('heav') || b.startsWith('excess')) target.bleeding = 'Increase';
    else target.bleeding = 'Normal';
  }

  // Uterus Palpable Corresponding Weeks (tolerates Whisper tiny.en phonetic variants: euterous/palatable)
  const uterusMatch = s.match(
    new RegExp(
      `\\b(?:(?:u|eu)ter(?:us|ous)(?:\\s+(?:palpable|palatable))?(?:\\s+corresponding(?:\\s+to)?)?|fundal\\s+height)(?![A-Za-z0-9])${VSEP}(\\d{1,2})\\s*(?:weeks?|wks?)\\b`,
      'i'
    )
  );
  if (uterusMatch) {
    target.uterusPalpableCorrespondingWeeks = uterusMatch[1];
  }

  // Fetal Heart Rate (status + optional BPM; tolerates Whisper tiny.en phonetic variants & punctuation before BPM)
  const fhrMatch = s.match(
    new RegExp(
      `\\b(?:(?:f[ie]+(?:t|d)[aeo]l|fiddle)\\s*h(?:eart|ard)\\s*(?:rate|sound|beat)|fhr)(?![A-Za-z0-9])${VSEP}(positive|present|heard|audible|negative|absent)?[,.;:\\s]*(?:at\\s+|of\\s+)?(\\d{2,3})?\\s*(?:bpm|beats?\\s*per\\s*minute)?\\b`,
      'i'
    )
  );
  if (fhrMatch && (fhrMatch[1] || fhrMatch[2])) {
    const statusRaw = (fhrMatch[1] || '').toLowerCase();
    const bpmRaw = fhrMatch[2] || '';
    if (statusRaw === 'negative' || statusRaw === 'absent') {
      target.fetalHeartRate = 'Negative';
    } else {
      target.fetalHeartRate = 'Positive';
    }
    if (bpmRaw) {
      const bpm = parseInt(bpmRaw, 10);
      if (bpm >= 60 && bpm <= 220) {
        target.fetalHeartRateValue = String(bpm);
      }
    }
  }

  // Fetal Movements (tolerates Whisper tiny.en phonetic variants of "fetal")
  const fmMatch = s.match(
    new RegExp(
      `\\b(?:(?:f[ie]+(?:t|d)[aeo]l|fiddle)\\s+movements?|fm)(?![A-Za-z0-9])${VSEP}(positive|present|good|felt|active|normal|negative|absent|reduced)\\b`,
      'i'
    )
  );
  if (fmMatch) {
    const fm = fmMatch[1].toLowerCase();
    target.fetalMovements = (fm === 'negative' || fm === 'absent' || fm === 'reduced') ? 'Negative' : 'Positive';
  }

  // Previous Pregnancy (strictly scoped after `previous pregnancy`, including Whisper-small dropped-C homophones)
  const prevPregMatch = s.match(
    new RegExp(
      `\\bprevious\\s+pregnanc(?:y|ies)(?![A-Za-z0-9])${VSEP}(normal(?:\\s+vaginal)?(?:\\s+delivery)?|nvd|l\\.?s\\.?c\\.?s|l\\.?s\\.?s|l\\.?s\\.?c|l\\.?s\\.?e\\.?s|c[\\s-]?section|cesarean|caesarean|instrumental(?:\\s+delivery)?|vacuum|forceps)\\b`,
      'i'
    )
  );
  if (prevPregMatch) {
    const pp = prevPregMatch[1].toLowerCase();
    const ppAlpha = pp.replace(/[^a-z]/g, '');
    if (
      ppAlpha === 'lscs' ||
      ppAlpha === 'lss' ||
      ppAlpha === 'lsc' ||
      ppAlpha === 'lses' ||
      pp.includes('section') ||
      pp.includes('cesar') ||
      pp.includes('caesar')
    ) {
      target.previousPregnancy = 'LSCS';
    } else if (pp.includes('instrument') || pp.includes('vacuum') || pp.includes('forcep')) {
      target.previousPregnancy = 'Instrumental Delivery';
    } else {
      target.previousPregnancy = 'Normal Delivery';
    }
  }

  return target;
}

/**
 * Parse Referred To Doctor (#REFFERED_TO_DOCTOR / app-referred-to-doctor)
 */
function parseReferredToDoctorClause(text) {
  const cleaned = String(text || '')
    .replace(/^(?:is|are|to|include|includes)\s+/i, '')
    .trim();
  if (!cleaned || /^(?:none|nil|no\s+referral)$/i.test(cleaned)) return [];

  return splitClinicalItems(cleaned)
    .map((item) =>
      item
        .replace(/^(?:refer(?:red)?\s+to\s+)/i, '')
        .replace(/^doctor\s+/i, 'Dr. ')
        .replace(/^dr\.?\s+/i, 'Dr. ')
        .replace(/\s+/g, ' ')
        .trim()
    )
    .filter((item) => item.length >= 2 && !/^(?:none|nil|dr\.?)$/i.test(item))
    .map((item) => {
      if (/^Dr\.\s+/i.test(item)) {
        return `Dr. ${titleCase(item.replace(/^Dr\.\s+/i, ''))}`;
      }
      return titleCase(item);
    });
}

function parseGeneralExamClause(text) {
  const cleaned = text.replace(/^(?:is|shows?|reveals?|:)\s+/i, '').trim();
  return splitClinicalItems(cleaned).filter((x) => x.length >= 2).map((x) => titleCase(x));
}

function parseSystemicExamClause(text, target = {}) {
  const s = String(text || '');
  const sysBoundary = '(?=\\s*(?:[.;]|,\\s*(?:cvs|cardiovascular|rs|r\\s+s|are\\s+s|respiratory|p\\/a|abdomen|abdominal|cns|central\\s+nervous|neuro(?:logical)?|pupils?)\\b|$))';

  const cvs = s.match(
    new RegExp(`\\b(?:cvs(?=\\s|s\\d|[,.:;\\-])|cardiovascular(?:\\s+system)?)${VSEP_OPT}(.+?)${sysBoundary}`, 'i')
  );
  if (cvs && cvs[1].trim()) target.cardiovascular = (target.cardiovascular || []).concat(cvs[1].replace(/[,;\s]+$/, '').trim());

  const rs = s.match(
    new RegExp(`\\b(?:rs|r\\s+s|are\\s+s|respiratory(?:\\s+system)?)(?![A-Za-z0-9])${VSEP}(.+?)${sysBoundary}`, 'i')
  );
  if (rs) {
    const cleanRs = rs[1].replace(/\bby\s+lateral\b/gi, 'bilateral').replace(/[,;\s]+$/, '').trim();
    if (cleanRs) target.respiratory = (target.respiratory || []).concat(cleanRs);
  }

  const abd = s.match(
    new RegExp(`\\b(?:p\\/a|abdomen(?:\\s+system)?|abdominal)(?![A-Za-z0-9])${VSEP}(.+?)${sysBoundary}`, 'i')
  );
  if (abd && abd[1].trim()) target.abdomen = (target.abdomen || []).concat(abd[1].replace(/[,;\s]+$/, '').trim());

  const cns = s.match(
    new RegExp(`\\b(?:cns|central\\s+nervous(?:\\s+system)?|neuro(?:logical)?)(?![A-Za-z0-9])${VSEP}(.+?)${sysBoundary}`, 'i')
  );
  if (cns && cns[1].trim()) target.cns = (target.cns || []).concat(cns[1].replace(/[,;\s]+$/, '').trim());

  const pr = s.match(new RegExp(`\\bpupils?\\s+(?:right|write)(?![A-Za-z0-9])${VSEP}(\\d)\\s*(?:mm|millimet(?:er|re)s?)\\b`, 'i'));
  if (pr) target.pupilsRightSize = pr[1];
  const pl = s.match(new RegExp(`\\bpupils?\\s+left(?![A-Za-z0-9])${VSEP}(\\d)\\s*(?:mm|millimet(?:er|re)s?)\\b`, 'i'));
  if (pl) target.pupilsLeftSize = pl[1];

  return target;
}

const KNOWN_INV_BOUNDARY = /\b(complete\s+blood\s+count|cbc|cbp|fasting\s+blood\s+sugar|fbs|post\s+prandial\s+blood\s+sugar|ppbs|glycated\s+hemoglobin|hba1c|hb\s*a1c|lipid\s+profile|liver\s+function\s+test|lft|renal\s+function\s+test|rft|kft|serum\s+creatinine|serum\s+electrolytes|thyroid\s+profile|tft|tsh|c[\s-]?reactive\s+protein|crp|esr|urine\s+routine(?:\s+examination)?|urine\s+culture|dengue\s+ns1|malaria\s+antigen|widal|troponin\s*i|electrocardiogram|ecg|ekg|2d\s+echo(?:cardiogram)?|chest\s+x[\s-]?ray|x[\s-]?ray\s+chest(?:\s+pa\s+view)?|cxr|ultrasound\s+abdomen(?:\s+and\s+pelvis)?|obstetric\s+ultrasound|nebulization(?:\s+therapy)?|wound\s+dressing|treadmill\s+test|tmt)\b/gi;

function parseInvestigationsClause(text) {
  let cleaned = text
    .replace(/^(?:ordered|advised|required|needed|include|are|is|for|do|get|please|order)\s+/i, '')
    .trim();
  if (/^(?:none|nil|no\s+investigations?)$/i.test(cleaned)) return [];

  // If Whisper omitted commas between back-to-back tests ("CBC Chest X-Ray Lipid profile"), insert comma boundaries
  if (!/[,;.]/.test(cleaned) && !/\band\b/i.test(cleaned)) {
    const hits = [...cleaned.matchAll(KNOWN_INV_BOUNDARY)];
    if (hits.length >= 2) {
      return hits.map((h) => ({ spokenName: h[0].trim(), unitValue: 1 }));
    }
  }

  return splitClinicalItems(cleaned)
    .map((item) => item.replace(/^(?:order|do|get|test|check|advise)\s+/i, '').trim())
    .filter((item) => item.length >= 2 && !/^(?:none|nil)$/i.test(item))
    .map((rawItem) => {
      let item = rawItem;
      let orderType = '';
      let remarks = '';
      const remMatch = item.match(/\b(?:remarks?|note)\s*[:\-]?\s*(.+)$/i);
      if (remMatch) {
        remarks = remMatch[1].trim();
        item = item.slice(0, remMatch.index).trim();
      }
      const otMatch = item.match(/\b(stat|urgent|scheduled|routine)\b/i);
      if (otMatch) {
        const ot = otMatch[1].toLowerCase();
        orderType = ot === 'stat' || ot === 'urgent' ? 'STAT' : ot === 'scheduled' ? 'Scheduled' : 'Routine';
        item = item.replace(otMatch[0], ' ').replace(/\s+/g, ' ').trim();
      }
      return {
        spokenName: item,
        unitValue: 1,
        ...(orderType ? { orderType } : {}),
        ...(remarks ? { remarks } : {}),
      };
    })
    .filter((inv) => inv.spokenName.length >= 2);
}

const DIAG_NEGATION_RE =
  /^(?:(?:patient|pt|history|exam(?:ination)?|imaging|ct|mri|x[\s-]?ray|usg|ultrasound|chest\s+x[\s-]?ray|repeat\s+\w+)\s+)?(?:(?:has|had|shows?|showed|reveals?|revealed|demonstrates?|demonstrated)\s+)?(?:no\s+(?:evidence\s+of\s+|sign(?:s)?\s+of\s+)?|denies\s+|denied\s+|absent\s+|without\s+|negative\s+for\s+|ruled\s+out\s+|free\s+of\s+|not\s+(?:seen\s+)?|(?<!partial\s)resolution\s+of\s+|(?<!partially\s)(?<!incompletely\s)resolved\s+)/i;
const DIAG_POST_NEGATION_RE =
  /(?:^|[\s,:\-–—(])(?:(?:(?:has|have|had)\s+been|(?:is|are|was|were|has|have|had))\s+)?(?:(?:now|completely|fully|entirely)\s+)?(?:(?:absent|not\s+seen|ruled\s+out|excluded|(?<!partially\s)(?<!incompletely\s)resolved)(?:\s*$|\s+(?:on|in|by|after|since|with|at)\b)|(?<!gram[\s-])(?<!triple[\s-])(?<!rh[\s-])negative(?:\s*$|\s+(?:on|by)\b))/i;
const DIAG_PSEUDO_NEG_RE = /^no\s+(?:significant\s+|interval\s+)?(?:change|increase|decrease|worsening)\b/i;
const DIAG_UNCERTAIN_RE =
  /\b(?:cannot\s+(?:be\s+)?ruled?\s+out|can't\s+(?:be\s+)?ruled?\s+out|not\s+ruled\s+out|to\s+(?:be\s+)?ruled?\s+out|rule\s+out|possible|possibly|probable|probably|suspected|suspect|likely|equivocal|differential(?:\s+diagnosis)?(?:\s+of)?|questionable)\b/i;
const DIAG_FAMILY_RE =
  /\b(?:family\s+history(?:\s+of)?|f\/h\/o|mother\s+(?:had|has|with)|father\s+(?:had|has|with)|grandfather\s+(?:had|has|with)|grandmother\s+(?:had|has|with)|sibling\s+(?:had|has|with)|brother\s+(?:had|has|with)|sister\s+(?:had|has|with)|parents?\s+(?:had|has|with)|paternal|maternal)\b/i;
const DIAG_AFFIRMATIVE_RESET_RE =
  /\b(?:confirmed|positive\s+for|diagnosed(?:\s+with)?|presents?\s+with|complains?\s+of|shows?|noted|consistent\s+with|suggestive\s+of)\b/i;

function splitClinicalSentences(text) {
  const protectedText = String(text || '').replace(/\b(Dr|Mr|Mrs|Ms|Prof)\.\s+/gi, '$1__DOT__ ');
  return protectedText
    .split(/(?:\r?\n+|[;!?]+|\.(?!\d)(?:\s+|$)|\b(?:but|however|except|although|though|whereas)\b)/i)
    .map((s) => s.replace(/__DOT__/g, '.').trim())
    .filter(Boolean);
}

function parseDiagnosisClause(text, type = 'Provisional', familyOut = null) {
  const cleaned = String(text || '').replace(/^(?:is|are|of|includes?)\s+/i, '').trim();
  if (!cleaned || /^(?:none|nil)$/i.test(cleaned)) return [];

  const results = [];
  for (const sentence of splitClinicalSentences(cleaned)) {
    if (!sentence || /^(?:none|nil)$/i.test(sentence)) continue;

    // Clause-level NegEx & Family screening across comma/conjunction items in the same sentence
    const items = splitClinicalItems(sentence);
    let negationActive = false;
    let familyActive = false;
    let activeFamilyRel = '';
    for (const rawItem of items) {
      const d = rawItem.trim();
      if (d.length < 2 || /^(?:none|nil)$/i.test(d)) continue;

      const isUncertain = DIAG_UNCERTAIN_RE.test(d);
      const isPseudoNeg = DIAG_PSEUDO_NEG_RE.test(d);
      const isPreNeg = !isUncertain && !isPseudoNeg && DIAG_NEGATION_RE.test(d);
      const isPostNeg = !isUncertain && !isPseudoNeg && DIAG_POST_NEGATION_RE.test(d);

      if (DIAG_FAMILY_RE.test(d)) {
        familyActive = true;
        if (isPreNeg) {
          negationActive = true;
        } else {
          negationActive = false;
          const parsedFam = parseFamilyHistoryClause(d);
          if (parsedFam.length > 0 && parsedFam[0].relationship) {
            activeFamilyRel = parsedFam[0].relationship;
          }
          if (Array.isArray(familyOut)) {
            for (const f of parsedFam) familyOut.push(f);
          }
        }
        continue;
      }

      if (familyActive) {
        if (DIAG_AFFIRMATIVE_RESET_RE.test(d) || /^patient\b/i.test(d)) {
          familyActive = false;
          activeFamilyRel = '';
          negationActive = false;
        } else {
          if (!negationActive && !isPreNeg && !isPostNeg && Array.isArray(familyOut)) {
            const parsedFam = parseFamilyHistoryClause(activeFamilyRel ? `${activeFamilyRel} had ${d}` : d);
            for (const f of parsedFam) familyOut.push(f);
          } else if (isPreNeg) {
            negationActive = true;
          }
          continue;
        }
      }

      if (isPreNeg) {
        negationActive = true;
        continue;
      }
      if (isPostNeg) {
        continue;
      }
      if (negationActive) {
        if (DIAG_AFFIRMATIVE_RESET_RE.test(d)) {
          negationActive = false;
        } else {
          continue;
        }
      }

      if (isUncertain) {
        results.push({
          spokenName: titleCase(d),
          text: d,
          type: 'Provisional',
          uncertain: true,
        });
      } else {
        results.push({
          spokenName: titleCase(d),
          type,
        });
      }
    }
  }
  return results;
}

/**
 * Parse a single medication entry into OneHealth's structured medication row fields.
 */
export function parseSingleMedication(rawChunk) {
  let text = normalizeSpokenNumbers(String(rawChunk || '')).trim();
  if (!text || text.length < 2) return null;

  text = text.replace(/^(?:prescribe|prescribed|start|started|give|given|take|taking|add|continue|continuing|continued|resume|resumed|rx)\s+/i, '').trim();

  // Medicine Type prefix
  let medicineType = '';
  const formMatch = text.match(/^(tab(?:let)?s?|cap(?:sule)?s?|syp|syrup|inj(?:ection)?|oint(?:ment)?|cream|gel|drops?|inhaler|spray|powder|sachet|susp(?:ension)?|lotion)\b\.?\s*/i);
  if (formMatch) {
    const f = formMatch[1].toLowerCase();
    if (f.startsWith('tab')) medicineType = 'Tablet';
    else if (f.startsWith('cap')) medicineType = 'Capsule';
    else if (f.startsWith('syp') || f.startsWith('syr')) medicineType = 'Syrup';
    else if (f.startsWith('inj')) medicineType = 'Injection';
    else if (f.startsWith('oint')) medicineType = 'Ointment';
    else if (f.startsWith('drop')) medicineType = 'Drops';
    else if (f.startsWith('susp')) medicineType = 'Suspension';
    else medicineType = titleCase(f);
    text = text.slice(formMatch[0].length).trim();
  }

  // Extract Duration (e.g. "for 5 days", "for 2 weeks", "x 10 days", "30 days")
  let duration = '';
  const durMatch = text.match(/\b(?:for\s+|x\s+)?(\d+)\s*(days?|weeks?|months?|years?)\b/i);
  if (durMatch) {
    const n = parseInt(durMatch[1], 10);
    let unit = durMatch[2].toLowerCase();
    if (!unit.endsWith('s') && n !== 1) unit += 's';
    if (unit.endsWith('s') && n === 1) unit = unit.slice(0, -1);
    duration = `${n} ${unit}`;
    text = text.replace(durMatch[0], ' ').trim();
  }

  // Extract When ("empty stomach", "before food", "after food", "with food", "at 6 pm")
  let when = '';
  const whenMatch = text.match(/\b(empty\s+stomach|before\s+(?:food|meals?|breakfast|dinner)|after\s+(?:food|meals?|breakfast|dinner)|with\s+(?:food|meals?)|at\s+6\s*p\.?m\.?)\b/i);
  if (whenMatch) {
    const w = whenMatch[1].toLowerCase();
    if (w.includes('empty')) when = 'Empty stomach';
    else if (w.includes('before')) when = 'Before food';
    else if (w.includes('6')) when = 'At 6 PM';
    else when = 'After food';
    text = text.replace(whenMatch[0], ' ').trim();
  }

  // Extract Where (live Angular 21 EMR 17 options: On Scalp, On Face, On Burns, etc.)
  let where = '';
  const whereMatch = text.match(
    /\b(?:apply\s+)?(on\s+(?:scalp|face|burns|wounds|warts|pimples|acne|scars|scabies|itchy\s+areas|rashes|dark\s+areas|dry\s+skin|wet\s+skin|ringworm|wrinkles|stretch\s+marks))\b/i
  );
  if (whereMatch) {
    where = titleCase(whereMatch[1]);
    text = text.replace(whereMatch[0], ' ').trim();
  }

  // Extract Route
  let route = '';
  const routeMatch = text.match(/\b(oral(?:ly)?|intravenous|iv|intramuscular|im|subcutaneous|sc|topical|transdermal|sublingual|intralesional|inhalation)\b/i);
  if (routeMatch) {
    const r = routeMatch[1].toLowerCase();
    if (r === 'iv' || r === 'intravenous') route = 'intravenous';
    else if (r === 'im' || r === 'intramuscular') route = 'intramuscular';
    else if (r === 'sc' || r === 'subcutaneous') route = 'subcutaneous';
    else if (r.startsWith('oral')) route = 'oral';
    else route = r;
    text = text.replace(routeMatch[0], ' ').trim();
  }

  // Extract optional explicit Qty ("qty 10" / "quantity 15")
  let quantity = '';
  const qtyMatch = text.match(/\b(?:qty|quantity)\s*[:=\-]?\s*(\d{1,3})\b/i);
  if (qtyMatch) {
    quantity = qtyMatch[1];
    text = text.replace(qtyMatch[0], ' ').trim();
  }

  // Extract Schedule Type (live Angular 21 EMR `Type` column: Daily, Alternate Day, Weekly, Weekly Twice, Weekly Thrice, Monthly, SoS, Stat)
  let scheduleType = '';
  const schedMatch = text.match(/\b(alternate\s+day|weekly\s+thrice|weekly\s+twice|once\s+(?:a\s+)?week|weekly|monthly)\b/i);
  if (schedMatch) {
    const sc = schedMatch[1].toLowerCase();
    if (sc.includes('alternate')) scheduleType = 'Alternate Day';
    else if (sc.includes('thrice')) scheduleType = 'Weekly Thrice';
    else if (sc.includes('twice')) scheduleType = 'Weekly Twice';
    else if (sc.includes('month')) scheduleType = 'Monthly';
    else scheduleType = 'Weekly';
    text = text.replace(schedMatch[0], ' ').trim();
  }

  // Extract Dose / Frequency Pattern (M-A-N or M-A-E-N or OD/BD/TDS/SOS/STAT)
  let frequency = 'Daily';
  let dose = '';
  let doseSlots = { M: '0', A: '0', E: '0', N: '0' };

  const man4Match = text.match(/\b(\d(?:\.5)?|½)\s*-\s*(\d(?:\.5)?|½)\s*-\s*(\d(?:\.5)?|½)\s*-\s*(\d(?:\.5)?|½)\b/) ||
    text.match(/\b([012](?:\.5)?|½)\s+([012](?:\.5)?|½)\s+([012](?:\.5)?|½)\s+([012](?:\.5)?|½)\b/);
  const man3Match = !man4Match
    ? (text.match(/\b(\d(?:\.5)?|½)\s*-\s*(\d(?:\.5)?|½)\s*-\s*(\d(?:\.5)?|½)\b/) ||
       text.match(/\b([012](?:\.5)?|½)\s+([012](?:\.5)?|½)\s+([012](?:\.5)?|½)\b/))
    : null;

  if (man4Match) {
    doseSlots = { M: man4Match[1], A: man4Match[2], E: man4Match[3], N: man4Match[4] };
    dose = `${man4Match[1]}-${man4Match[2]}-${man4Match[3]}-${man4Match[4]}`;
    frequency = 'Daily';
    text = text.replace(man4Match[0], ' ').trim();
  } else if (man3Match) {
    doseSlots = { M: man3Match[1], A: man3Match[2], E: '0', N: man3Match[3] };
    dose = `${man3Match[1]}-${man3Match[2]}-${man3Match[3]}`;
    frequency = 'Daily';
    text = text.replace(man3Match[0], ' ').trim();
  } else if (/\b(?:sos|prn|as\s+needed|when\s+required)\b/i.test(text)) {
    frequency = 'PRN SOS';
    if (!scheduleType) scheduleType = 'SoS';
    dose = '1-0-0';
    doseSlots = { M: '1', A: '0', E: '0', N: '0' };
    text = text.replace(/\b(?:prn\s+sos|sos|prn|as\s+needed|when\s+required)\b/gi, ' ').trim();
  } else if (/\bstat\b/i.test(text)) {
    frequency = 'STAT';
    if (!scheduleType) scheduleType = 'Stat';
    dose = '1-0-0';
    doseSlots = { M: '1', A: '0', E: '0', N: '0' };
    text = text.replace(/\bstat\b/gi, ' ').trim();
  } else if (/\b(?:qid|four\s+times\s+(?:a\s+day|daily)|4\s+times\s+(?:a\s+day|daily)|every\s+6\s+hours)\b/i.test(text)) {
    frequency = 'Daily';
    dose = '1-1-1-1';
    doseSlots = { M: '1', A: '1', E: '1', N: '1' };
    text = text.replace(/\b(?:qid|four\s+times\s+(?:a\s+day|daily)|4\s+times\s+(?:a\s+day|daily)|every\s+6\s+hours)\b/gi, ' ').trim();
  } else if (/\b(?:tds|tid|thrice\s+(?:a\s+day|daily)|three\s+times\s+(?:a\s+day|daily)|3\s+times\s+(?:a\s+day|daily)|every\s+8\s+hours)\b/i.test(text)) {
    frequency = 'Daily';
    dose = '1-1-1';
    doseSlots = { M: '1', A: '1', E: '0', N: '1' };
    text = text.replace(/\b(?:tds|tid|thrice\s+(?:a\s+day|daily)|three\s+times\s+(?:a\s+day|daily)|3\s+times\s+(?:a\s+day|daily)|every\s+8\s+hours)\b/gi, ' ').trim();
  } else if (/\b(?:bd|bid|twice\s+(?:a\s+day|daily)|two\s+times\s+(?:a\s+day|daily)|2\s+times\s+(?:a\s+day|daily)|morning\s+and\s+night|every\s+12\s+hours)\b/i.test(text)) {
    frequency = 'Daily';
    dose = '1-0-1';
    doseSlots = { M: '1', A: '0', E: '0', N: '1' };
    text = text.replace(/\b(?:bd|bid|twice\s+(?:a\s+day|daily)|two\s+times\s+(?:a\s+day|daily)|2\s+times\s+(?:a\s+day|daily)|morning\s+and\s+night|every\s+12\s+hours)\b/gi, ' ').trim();
  } else if (/\b(?:hs|at\s+(?:night|bedtime)|bedtime|nightly)\b/i.test(text)) {
    frequency = 'Daily';
    dose = '0-0-1';
    doseSlots = { M: '0', A: '0', E: '0', N: '1' };
    text = text.replace(/\b(?:hs|at\s+(?:night|bedtime)|bedtime|nightly)\b/gi, ' ').trim();
  } else if (/\b(?:od|once\s+(?:a\s+day|daily)|1\s+staley|one\s+staley|1\s+time\s+(?:a\s+day|daily)|daily|every\s+morning)\b/i.test(text)) {
    frequency = 'Daily';
    dose = '1-0-0';
    doseSlots = { M: '1', A: '0', E: '0', N: '0' };
    text = text.replace(/\b(?:od|once\s+(?:a\s+day|daily)|1\s+staley|one\s+staley|1\s+time\s+(?:a\s+day|daily)|daily|every\s+morning)\b/gi, ' ').trim();
  }
  if (!scheduleType) scheduleType = frequency === 'PRN SOS' ? 'SoS' : frequency === 'STAT' ? 'Stat' : 'Daily';

  if (!dose) {
    dose = '1-0-0';
    doseSlots = { M: '1', A: '0', E: '0', N: '0' };
  }

  // Extract trailing notes / remarks like "for fever", "if pain", or "remarks take with water"
  let notes = '';
  const remNoteMatch = text.match(/\b(?:remarks?|instructions?)\s*[:\-]?\s*([^,;.]+)$/i);
  if (remNoteMatch) {
    notes = remNoteMatch[1].trim();
    text = text.slice(0, remNoteMatch.index).trim();
  } else {
    const noteMatch = text.match(/\b((?:for|if)\s+(?:fever|pain|headache|cough|acidity|bp|sugar|nausea|vomiting|sleep|itching|allergy)[^,;.]*)$/i);
    if (noteMatch) {
      notes = noteMatch[1].trim();
      text = text.replace(noteMatch[0], ' ').trim();
    }
  }

  // Extract strength (keep in spokenName too for matching!)
  const strengthMatch = text.match(/\b(\d+(?:\.\d+)?(?:\s*\/\s*\d+(?:\.\d+)?)?\s*(?:mg|mcg|g|gm|ml|iu|%))\b/i);
  const strength = strengthMatch ? strengthMatch[1].replace(/\s+/g, '').toLowerCase() : '';

  const spokenName = text
    .replace(/^[,.:;\-\s]+|[,.:;\-\s]+$/g, '')
    .replace(/\b(?:per\s+day|daily|a\s+day|tablet|tablets|capsule|capsules|syrup|for|at|with)\s*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (spokenName.length < 2) return null;

  return {
    spokenName,
    medicineType: medicineType || '',
    strength,
    frequency: frequency || 'Daily',
    scheduleType,
    dose: dose || '1-0-0',
    doseSlots,
    duration: duration || '5 days',
    when: when || 'After food',
    ...(where ? { where } : {}),
    ...(quantity ? { quantity } : {}),
    route: route || 'oral',
    notes,
    raw: rawChunk.trim(),
  };
}

function parseMedicationsClause(text) {
  let cleaned = text.replace(/^(?:are|is|include|prescribe)\s+/i, '').trim();
  if (/^(?:none|nil|no\s+medications?)$/i.test(cleaned)) return [];

  // Normalize comma-separated numeric dose triplets/quads before splitting on commas ("1, 0, 1" -> "1-0-1")
  cleaned = cleaned.replace(
    /\b([012](?:\.5)?|½)\s*,\s*([012](?:\.5)?|½)\s*,\s*([012](?:\.5)?|½)(?:\s*,\s*([012](?:\.5)?|½))?\b/g,
    (_, a, b, c, d) => (d ? `${a}-${b}-${c}-${d}` : `${a}-${b}-${c}`)
  );

  // Rejoin Whisper punctuation right after dosage form ("Tablet, Dolo" -> "Tablet Dolo", "Tab., Dolo" -> "Tab Dolo")
  cleaned = cleaned.replace(
    /\b(tablet|tablets|tab\.?|capsule|capsules|cap\.?|syrup|syp\.?|injection|inj\.?|ointment|oint\.?|cream|gel|drops?|inhaler|spray|suspension|susp\.?)\s*[,;:\-]+\s*/gi,
    '$1 '
  );

  // Split on commas, semicolons, periods, or "and" ONLY when followed by a medication cue or drug name.
  // Protect bare dosage forms immediately followed by "and" (e.g. Whisper splitting "tablet amlodipine" -> "tablet and loadapine").
  const protectedStr = cleaned
    .replace(/\btabletts?\b/gi, 'tablet')
    .replace(/\b(tablets?|tabs?\.?|capsules?|caps?\.?|syrups?|syp\.?|injections?|inj\.?|ointment|oint\.?|cream|gel|drops?|inhaler)\s+and\s+/gi, '$1__AND__')
    .replace(/\b(amoxicillin)\s+and\s+(clavulan(?:ate|ic\s+acid))\b/gi, '$1 + $2')
    .replace(/\b(morning)\s+and\s+(night)\b/gi, '$1__AND__$2')
    .replace(/\b(paracetamol)\s+and\s+(aceclofenac|ibuprofen|tramadol)\b/gi, '$1 + $2');

  const rawChunks = protectedStr
    .split(/(?:\s*,\s*|\s*;\s*|\s*\.\s+|\s+\band\s+(?=(?:tab|cap|syp|inj|oint|cream|gel|drop|inhaler|[a-z]{3,}\s+\d))|\s+(?=(?:tablets?|tabs?\.?|capsules?|caps?\.?|syrups?|syp\.?|injections?|inj\.?)\s+(?!(?:daily|once|twice|thrice|od|bd|bid|tds|tid|qid|hs|sos|prn|stat|at|after|before|with|for)\b)[a-z]))/i)
    .map((c) => c.replace(/__AND__/g, ' and ').trim())
    .filter(Boolean);

  // Re-attach dangling dosing/strength/duration/timing/route/note fragments split across Whisper commas or periods
  // (e.g. "Tablet, Dolo, 650 mg, 1-0-1, after food, 5 days")
  const chunks = [];
  const DOSING_CONTINUATION_RE =
    /^(?:\d+(?:\.\d+)?(?:\s*\/\s*\d+(?:\.\d+)?)?\s*(?:mg|mcg|g|gm|ml|iu|%)\b|(?:for\s+|x\s+)?\d+\s*(?:days?|weeks?|months?|years?)\b|once\s+(?:a\s+day|daily|a\s+week|weekly)|twice\s+(?:a\s+day|daily)|thrice\s+(?:a\s+day|daily)|four\s+times\s+(?:a\s+day|daily)|\d\s+times\s+(?:a\s+day|daily)|daily\b|alternate\s+day\b|weekly(?:\s+(?:twice|thrice))?\b|monthly\b|every\s+\d+\s+hours?\b|every\s+morning\b|morning\s+and\s+night\b|1\s+staley|one\s+staley|od\b|bd\b|bid\b|tds\b|tid\b|qid\b|hs\b|sos\b|prn\b|stat\b|as\s+needed\b|when\s+required\b|at\s+(?:night|bedtime|6\s*p\.?m\.?)|bedtime\b|nightly\b|(?:before|after|with)\s+(?:food|meals?|breakfast|lunch|dinner)|empty\s+stomach\b|(?:apply\s+)?on\s+(?:scalp|face|burns|wounds|warts|pimples|acne|scars|scabies|itchy\s+areas|rashes|dark\s+areas|dry\s+skin|wet\s+skin|ringworm|wrinkles|stretch\s+marks)\b|(?:qty|quantity)\s*[:=\-]?\s*\d+\b|(?:remarks?|instructions?)\b|(?:oral(?:ly)?|intravenous|iv|intramuscular|im|subcutaneous|sc|topical|transdermal|sublingual|intralesional|inhalation)\b|(?:for|if)\s+(?:fever|pain|headache|cough|acidity|bp|sugar|nausea|vomiting|sleep|itching|allergy)\b|[012](?:\.5)?\s*[-\s]\s*[012](?:\.5)?\s*[-\s]\s*[012](?:\.5)?(?:\s*[-\s]\s*[012](?:\.5)?)?)/i;
  const FORM_ONLY_RE = /^(?:tablet|tablets|tab\.?|capsule|capsules|cap\.?|syrup|syp\.?|injection|inj\.?|ointment|oint\.?|cream|gel|drops?|inhaler|spray|suspension|susp\.?)$/i;

  let pendingForm = '';
  for (const c of rawChunks) {
    if (FORM_ONLY_RE.test(c)) {
      pendingForm = c;
      continue;
    }
    if (chunks.length > 0 && !pendingForm && DOSING_CONTINUATION_RE.test(c)) {
      chunks[chunks.length - 1] = `${chunks[chunks.length - 1]} ${c}`;
    } else {
      chunks.push(pendingForm ? `${pendingForm} ${c}` : c);
      pendingForm = '';
    }
  }

  const meds = [];
  for (const chunk of chunks) {
    const parsed = parseSingleMedication(chunk);
    if (parsed) meds.push(parsed);
  }
  return meds;
}

function parseCarePlanClause(text) {
  const known = ['Medical', 'Investigative', 'Preventive', 'Physiotherapy', 'Rehabilative', 'Surgical'];
  const selected = [];
  const lower = text.toLowerCase();
  for (const k of known) {
    if (lower.includes(k.toLowerCase()) || (k === 'Rehabilative' && lower.includes('rehab'))) {
      selected.push(k);
    }
  }
  const rawText = String(text || '').trim();
  const others = selected.length === 0 ? rawText : '';
  return { selected, others, rawText };
}

function parseFollowUpClause(text) {
  const raw = String(text || '')
    .replace(/^(?:after|in|on|is|for|at|by)[,.:;\-\s]+/i, '')
    .trim();
  if (!raw) return null;

  const reviewWithReports = /\b(?:review\s+with\s+reports?|with\s+reports?|bring\s+reports?)\b/i.test(raw);
  let admission = false;
  let admissionReason = '';
  const admMatch = raw.match(/\b(?:for\s+)?(?:admission|admit)(?:\s+(?:reason|for)\s*[:\-]?\s*|\s*[:\-]\s*)?([^;.]*)/i);
  if (admMatch) {
    admission = true;
    const candReason = String(admMatch[1] || '')
      .replace(/\b(?:review\s+with\s+reports?|with\s+reports?)\b/gi, '')
      .replace(/^[,.:;\-\s]+|[,.:;\-\s]+$/g, '')
      .trim();
    if (candReason && !/^(?:\d+\s*(?:days?|weeks?|months?|years?))$/i.test(candReason)) {
      admissionReason = candReason;
    }
  }

  let base = null;
  if (/\bsos\b/i.test(raw)) {
    base = { shorthand: 'sos', days: 0, count: 0, unit: 'sos', label: 'SOS' };
  } else if (/\btomorrow\b/i.test(raw)) {
    base = { shorthand: '1d', days: 1, count: 1, unit: 'day', label: '1 day' };
  } else if (/\bnext\s+week\b/i.test(raw)) {
    base = { shorthand: '1w', days: 7, count: 1, unit: 'week', label: '1 week' };
  } else if (/\bnext\s+month\b/i.test(raw)) {
    base = { shorthand: '1m', days: 30, count: 1, unit: 'month', label: '1 month' };
  } else if (/\bnext\s+year\b/i.test(raw)) {
    base = { shorthand: '1y', days: 365, count: 1, unit: 'year', label: '1 year' };
  } else {
    const m = raw.match(/\b(\d+(?:\.\d+)?)\s*(days?|d|weeks?|w|months?|m|years?|yrs?|y)\b/i);
    if (m) {
      const n = Math.max(1, Math.round(parseFloat(m[1])));
      const u = m[2].toLowerCase()[0];
      const days = u === 'd' ? n : u === 'w' ? n * 7 : u === 'm' ? n * 30 : n * 365;
      const unitBase = u === 'd' ? 'day' : u === 'w' ? 'week' : u === 'm' ? 'month' : 'year';
      const unitWord = n === 1 ? unitBase : `${unitBase}s`;
      base = { shorthand: `${parseFloat(m[1])}${u}`, days, count: n, unit: unitWord, label: `${n} ${unitWord}` };
    }
  }

  if (!base && !reviewWithReports && !admission) return null;
  return {
    ...(base || { shorthand: '', days: 0, count: 0, unit: '', label: '' }),
    ...(reviewWithReports ? { reviewWithReports: true } : {}),
    ...(admission ? { admission: true, admissionReason } : {}),
  };
}

const FREEFORM_DIAGNOSTIC_CUE_RE =
  /\b(?:diagnosed(?:\s+with|\s+as)?|diagnosis|diagnoses|impression|assessment|provisional|final|differential|working\s+diagnosis|consistent\s+with|suggestive\s+of)\b/i;
const FREEFORM_FINAL_DIAG_CUE_RE =
  /\b(?:final\s+diagnos(?:is|es)|confirmed\s+diagnos(?:is|es)|final\s+impression)\b/i;
const FREEFORM_MED_CONTEXT_RE =
  /\b(?:prescribe|prescribed|start|started|give|take|taking|continue|continuing|continued|resume|resumed|rx|tablet|tablets|tab|capsule|capsules|cap|syrup|syp|injection|inj|inhaler|ointment|cream|drops?)\b/i;
const FREEFORM_REL_RE =
  /\b(?:in\s+)?(father|mother|brother|sister|grandfather|grandmother|paternal|maternal|sibling|parent)\b/i;

function normEntityKey(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function getSentenceSliceAround(text, start = 0, end = 0) {
  const s = String(text || '');
  if (!s) return '';
  const safeStart = Math.max(0, Math.min(s.length, start));
  const safeEnd = Math.max(safeStart, Math.min(s.length, end));
  let left = 0;
  for (let i = safeStart - 1; i >= 0; i--) {
    if (s[i] === '\n' || s[i] === ';' || s[i] === '!' || s[i] === '?') {
      left = i + 1;
      break;
    }
    if (s[i] === '.' && (i + 1 >= s.length || /\s/.test(s[i + 1]))) {
      const prefix = s.slice(Math.max(0, i - 4), i + 1);
      if (!/\b(?:Dr|Mr|Mrs|Ms)\.$/i.test(prefix)) {
        left = i + 1;
        break;
      }
    }
  }
  let right = s.length;
  for (let i = safeEnd; i < s.length; i++) {
    if (s[i] === '\n' || s[i] === ';' || s[i] === '!' || s[i] === '?') {
      right = i;
      break;
    }
    if (s[i] === '.' && (i + 1 >= s.length || /\s/.test(s[i + 1]))) {
      const prefix = s.slice(Math.max(0, i - 4), i + 1);
      if (!/\b(?:Dr|Mr|Mrs|Ms)\.$/i.test(prefix)) {
        right = i;
        break;
      }
    }
  }
  return s.slice(left, right).trim();
}

function extractDurationNearEntity(sentence, entityText) {
  const s = String(sentence || '');
  const idx = entityText ? s.toLowerCase().indexOf(entityText.toLowerCase()) : -1;
  const tail = idx >= 0 ? s.slice(idx + entityText.length) : s;
  const m = tail.match(/^\s*(?:for|since|x|last)?\s*(\d+\s*(?:hours?|days?|weeks?|months?|years?))\b/i);
  return m ? m[1].replace(/\s+/g, ' ').trim() : '';
}

function buildMedicationChunkFromEntity(rawLabel, attrs = {}) {
  const parts = [rawLabel];
  if (attrs.strength) {
    const cleanStr = String(attrs.strength).trim();
    const numMatch = cleanStr.match(/^(\d+(?:\.\d+)?)\s*(.+)$/);
    const labelHasStrength = new RegExp(`\\b${cleanStr.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(rawLabel);
    if (!labelHasStrength) {
      if (numMatch && new RegExp(`\\b${numMatch[1]}\\s*$`).test(rawLabel)) {
        parts[0] = `${rawLabel} ${numMatch[2]}`;
      } else {
        parts.push(cleanStr);
      }
    }
  }
  if (attrs.dose) parts.push(String(attrs.dose).trim());
  if (attrs.frequency) parts.push(String(attrs.frequency).trim());
  if (attrs.timing) parts.push(String(attrs.timing).trim());
  if (attrs.duration) parts.push(`for ${String(attrs.duration).trim()}`);
  return parts.filter(Boolean).join(' ');
}

function fuseEntitiesIntoResult(entities, clauseText, order, result) {
  if (!Array.isArray(entities) || entities.length === 0) return;

  for (const ent of entities) {
    if (!ent || typeof ent !== 'object') continue;
    const type = String(ent.type || '').toUpperCase();
    const assertion = String(ent.assertion || 'AFFIRMED').toUpperCase();
    const subject = String(ent.subject || 'PATIENT').toUpperCase();
    const attrs = ent.attributes && typeof ent.attributes === 'object' ? ent.attributes : {};
    const rawLabel = String(ent.text || ent.canonical || '').trim();
    if (!rawLabel || rawLabel.length < 2) continue;

    const labelKey = normEntityKey(rawLabel);
    const canonKey = normEntityKey(ent.canonical || rawLabel);

    let sentence = clauseText;
    if (
      typeof ent.start === 'number' &&
      typeof ent.end === 'number' &&
      ent.start >= 0 &&
      ent.end <= clauseText.length &&
      clauseText.slice(ent.start, ent.end).toLowerCase() === rawLabel.toLowerCase()
    ) {
      sentence = getSentenceSliceAround(clauseText, ent.start, ent.end) || clauseText;
    } else {
      const pos = clauseText.toLowerCase().indexOf(rawLabel.toLowerCase());
      if (pos >= 0) {
        sentence = getSentenceSliceAround(clauseText, pos, pos + rawLabel.length) || clauseText;
      }
    }

    if (type === 'PROBLEM') {
      // Strictly exclude NEGATED problems from diagnoses, complaints, familyHistory, and clinicalHistory
      if (assertion === 'NEGATED') continue;

      if (attrs.allergyContext) {
        if ((assertion === 'AFFIRMED' || assertion === 'HISTORICAL') && subject === 'PATIENT') {
          const exists = result.allergies.some((a) => {
            const k = normEntityKey(a);
            return k === labelKey || k === canonKey;
          });
          if (!exists) {
            const item = titleCase(rawLabel);
            result.allergies.push(item);
            result._sectionOrders.allergies.push(order);
            result.timeline.push({ section: 'allergies', item, order });
          }
        }
        continue;
      }

      if (subject === 'FAMILY' || assertion === 'FAMILY') {
        const exists = result.familyHistory.some((f) => {
          const k = normEntityKey(f.diseaseName);
          return k === labelKey || k === canonKey;
        });
        if (!exists) {
          const relMatch = sentence.match(FREEFORM_REL_RE);
          const relationship = relMatch ? titleCase(relMatch[1]) : '';
          const item = {
            diseaseName: titleCase(rawLabel),
            relationship,
            years: null,
            months: null,
            remarks: relationship ? `In ${relationship}` : '',
          };
          result.familyHistory.push(item);
          result._sectionOrders.familyHistory.push(order);
          result.timeline.push({ section: 'familyHistory', item, order });
        }
        continue;
      }

      if (assertion === 'HISTORICAL') {
        const exists = result.clinicalHistory.some((h) => {
          const k = normEntityKey(h.diseaseName);
          return k === labelKey || k === canonKey;
        });
        if (!exists) {
          const yrMatch = sentence.match(/\b(?:for\s+|since\s+)?(\d{1,2})\s*(?:years?|yrs?)\b/i);
          const moMatch = sentence.match(/\b(?:for\s+|since\s+)?(\d{1,2})\s*(?:months?|mos?)\b/i);
          const item = {
            diseaseName: titleCase(rawLabel),
            years: yrMatch ? parseInt(yrMatch[1], 10) : null,
            months: moMatch ? parseInt(moMatch[1], 10) : null,
            remarks: '',
          };
          result.clinicalHistory.push(item);
          result._sectionOrders.clinicalHistory.push(order);
          result.timeline.push({ section: 'clinicalHistory', item, order });
        }
        continue;
      }

      const hasDiagCue = FREEFORM_DIAGNOSTIC_CUE_RE.test(sentence);

      if (assertion === 'UNCERTAIN') {
        // Excluded from Final diagnosis; only added as Provisional + uncertain:true when diagnostic cue present
        if (!hasDiagCue) continue;
        const exists = result.diagnoses.some((d) => {
          const k = normEntityKey(d.spokenName || d.text);
          return k === labelKey || k === canonKey;
        });
        if (!exists) {
          const item = {
            spokenName: titleCase(rawLabel),
            text: rawLabel,
            type: 'Provisional',
            uncertain: true,
          };
          result.diagnoses.push(item);
          result._sectionOrders.diagnoses.push(order);
          result.timeline.push({ section: 'diagnoses', item, order });
        }
        continue;
      }

      if (assertion === 'AFFIRMED' && subject === 'PATIENT') {
        if (hasDiagCue) {
          const exists = result.diagnoses.some((d) => {
            const k = normEntityKey(d.spokenName || d.text);
            return k === labelKey || k === canonKey;
          });
          if (!exists) {
            const diagType = FREEFORM_FINAL_DIAG_CUE_RE.test(sentence) ? 'Final' : 'Provisional';
            const item = {
              spokenName: titleCase(rawLabel),
              type: diagType,
            };
            result.diagnoses.push(item);
            result._sectionOrders.diagnoses.push(order);
            result.timeline.push({ section: 'diagnoses', item, order });
          }
        } else {
          const exists = result.complaints.some((c) => {
            const k = normEntityKey(c.name);
            return k === labelKey || k === canonKey;
          });
          if (!exists) {
            const item = {
              name: titleCase(rawLabel),
              severity: attrs.severity ? titleCase(attrs.severity) : 'Moderate',
              frequency: '',
              duration: attrs.duration || extractDurationNearEntity(sentence, rawLabel),
              raw: rawLabel,
            };
            result.complaints.push(item);
            result._sectionOrders.complaints.push(order);
            result.timeline.push({ section: 'complaints', item, order });
          }
        }
      }
    } else if (type === 'TREATMENT') {
      if (attrs.allergyContext) {
        if ((assertion === 'AFFIRMED' || assertion === 'HISTORICAL') && subject === 'PATIENT') {
          const exists = result.allergies.some((a) => {
            const k = normEntityKey(a);
            return k === labelKey || k === canonKey;
          });
          if (!exists) {
            const item = titleCase(rawLabel);
            result.allergies.push(item);
            result._sectionOrders.allergies.push(order);
            result.timeline.push({ section: 'allergies', item, order });
          }
        }
        continue;
      }

      if (assertion !== 'AFFIRMED') continue;

      const hasBoundAttr = Boolean(attrs.strength || attrs.dose || attrs.frequency || attrs.duration || attrs.timing);
      let medContextSlice = sentence;
      const entPosInSent = sentence.toLowerCase().indexOf(rawLabel.toLowerCase());
      if (entPosInSent >= 0) {
        const leftComma = sentence.lastIndexOf(',', entPosInSent);
        const rightComma = sentence.indexOf(',', entPosInSent + rawLabel.length);
        medContextSlice = sentence.slice(
          leftComma >= 0 ? leftComma + 1 : 0,
          rightComma >= 0 ? rightComma : sentence.length
        );
      }
      const hasMedCtx = FREEFORM_MED_CONTEXT_RE.test(medContextSlice);
      if (!hasBoundAttr && !hasMedCtx) continue;

      const medChunk = buildMedicationChunkFromEntity(rawLabel, attrs);
      const parsedMed = parseSingleMedication(medChunk);
      if (!parsedMed) continue;

      const medKey = normEntityKey(parsedMed.spokenName);
      const exists = result.medications.some((m) => {
        const mk = normEntityKey(m.spokenName);
        return mk === medKey || mk === labelKey || mk.includes(labelKey) || labelKey.includes(mk);
      });
      if (!exists) {
        result.medications.push(parsedMed);
        result._sectionOrders.medications.push(order);
        result.timeline.push({ section: 'medications', item: parsedMed, order });
      }
    } else if (type === 'TEST') {
      if (assertion !== 'AFFIRMED') continue;
      const exists = result.investigations.some((inv) => {
        const ik = normEntityKey(inv.spokenName);
        return ik === labelKey || ik === canonKey;
      });
      if (!exists) {
        const item = {
          spokenName: rawLabel,
          unitValue: 1,
        };
        result.investigations.push(item);
        result._sectionOrders.investigations.push(order);
        result.timeline.push({ section: 'investigations', item, order });
      }
    }
  }
}

/**
 * Main parser entry point.
 * Returns structured clinical consultation data + chronological timeline (events)
 * so the removeEngine can resolve both specific and positional ("remove last medication") commands accurately.
 */
export function parseClinicalDictation(rawTranscript, extraInlineRemoves = [], options = {}) {
  const safeOptions = options && typeof options === 'object' ? options : {};
  const { cleanedText, detectedCommands, restarted } = preprocessTranscriptCommands(rawTranscript);
  const { text: normalized, posMap: normPosMap } = normalizeSpokenNumbersWithMap(cleanedText);
  const clauses = splitIntoClauses(normalized, normPosMap, cleanedText);

  const result = {
    rawTranscript: String(rawTranscript || ''),
    cleanedTranscript: cleanedText,
    normalizedTranscript: normalized,
    detectedLifecycleCommands: detectedCommands,
    restarted,
    vitals: {},
    allergies: [],
    noKnownAllergy: false,
    complaints: [],
    clinicalHistory: [],
    pastHistory: [],
    coMorbidities: [],
    personalHistory: [],
    drugHistory: [],
    familyHistory: [],
    noFamilyHistory: false,
    ophthalmology: { arRx: {}, visualAcuity: {}, slitLamp: {} },
    generalWellness: {},
    womenWellness: {},
    habits: [],
    noHabits: false,
    generalExamination: [],
    systemicExamination: {},
    investigations: [],
    followUpInvestigations: [],
    generalReports: '',
    diagnoses: [],
    medications: [],
    carePlan: { selected: [], others: '', rawText: '' },
    advice: [],
    referredToDoctor: [],
    followUp: null,
    removeDirectives: [],
    extractedEntities: [],
    timeline: [],
    _sectionOrders: {
      vitals: {},
      allergies: [],
      complaints: [],
      clinicalHistory: [],
      coMorbidities: [],
      personalHistory: [],
      drugHistory: [],
      familyHistory: [],
      womenWellness: {},
      habits: [],
      generalExamination: [],
      investigations: [],
      followUpInvestigations: [],
      diagnoses: [],
      medications: [],
      advice: [],
      referredToDoctor: [],
      followUp: null,
    },
  };

  const freeformClauses = [];

  for (const clause of clauses) {
    switch (clause.kind) {
      case 'vitals': {
        const beforeSnap = { ...result.vitals };
        parseVitalsFromText(clause.content, result.vitals, { allowHomophones: !clause.implicit });
        for (const k of Object.keys(result.vitals)) {
          if (beforeSnap[k] !== result.vitals[k]) {
            result._sectionOrders.vitals[k] = clause.order;
            result.timeline.push({ section: 'vitals', key: k, value: result.vitals[k], order: clause.order });
          }
        }
        break;
      }
      case 'allergies': {
        if (isNoKnownAllergyClause(clause.content)) {
          if (result.allergies.length === 0) result.noKnownAllergy = true;
          break;
        }
        const items = parseAllergiesClause(clause.content);
        if (items.length > 0) result.noKnownAllergy = false;
        for (const a of items) {
          result.allergies.push(a);
          result._sectionOrders.allergies.push(clause.order);
          result.timeline.push({ section: 'allergies', item: a, order: clause.order });
        }
        break;
      }
      case 'drugHistory': {
        const items = parseDrugHistoryClause(clause.content);
        for (const d of items) {
          result.drugHistory.push(d);
          result._sectionOrders.drugHistory.push(clause.order);
          result.timeline.push({ section: 'drugHistory', item: d, order: clause.order });
        }
        break;
      }
      case 'coMorbidities': {
        const items = parseClinicalHistoryClause(clause.content);
        for (const h of items) {
          result.coMorbidities.push(h);
          result._sectionOrders.coMorbidities.push(clause.order);
          result.timeline.push({ section: 'coMorbidities', item: h, order: clause.order });
        }
        break;
      }
      case 'personalHistory': {
        const items = parseSimpleHistoryChipsClause(clause.content);
        for (const p of items) {
          result.personalHistory.push(p);
          result._sectionOrders.personalHistory.push(clause.order);
          result.timeline.push({ section: 'personalHistory', item: p, order: clause.order });
        }
        break;
      }
      case 'ophthalmology': {
        parseOphthalmologyClause(clause.content, result.ophthalmology);
        result.timeline.push({ section: 'ophthalmology', value: result.ophthalmology, order: clause.order });
        break;
      }
      case 'generalReports': {
        const txt = String(clause.content || '').trim();
        if (txt) {
          result.generalReports = result.generalReports ? `${result.generalReports}\n${txt}` : txt;
          result.timeline.push({ section: 'generalReports', item: txt, order: clause.order });
        }
        break;
      }
      case 'followUpInvestigations': {
        const items = parseInvestigationsClause(clause.content);
        for (const inv of items) {
          result.followUpInvestigations.push(inv);
          result._sectionOrders.followUpInvestigations.push(clause.order);
          result.timeline.push({ section: 'followUpInvestigations', item: inv, order: clause.order });
        }
        break;
      }
      case 'complaints': {
        const items = parseComplaintsClause(clause.content);
        for (const c of items) {
          result.complaints.push(c);
          result._sectionOrders.complaints.push(clause.order);
          result.timeline.push({ section: 'complaints', item: c, order: clause.order });
        }
        break;
      }
      case 'clinicalHistory': {
        const familyFromHist = [];
        const items = parseClinicalHistoryClause(clause.content, familyFromHist);
        const cleanHeader = String(clause.rawHeader || '').replace(/^[.!?;,\s]+/, '').trim();
        const isExplicitPast = /^past\s+history$/i.test(cleanHeader);
        for (const h of items) {
          result.clinicalHistory.push(h);
          if (isExplicitPast) result.pastHistory.push(h);
          result._sectionOrders.clinicalHistory.push(clause.order);
          result.timeline.push({ section: 'clinicalHistory', item: h, order: clause.order });
        }
        for (const f of familyFromHist) {
          const fk = normEntityKey(f.diseaseName);
          if (!result.familyHistory.some((x) => normEntityKey(x.diseaseName) === fk)) {
            result.familyHistory.push(f);
            result._sectionOrders.familyHistory.push(clause.order);
            result.timeline.push({ section: 'familyHistory', item: f, order: clause.order });
          }
        }
        break;
      }
      case 'familyHistory': {
        if (isNegativeHistoryClause(clause.content)) {
          if (result.familyHistory.length === 0) result.noFamilyHistory = true;
          break;
        }
        const items = parseFamilyHistoryClause(clause.content);
        if (items.length > 0) result.noFamilyHistory = false;
        for (const f of items) {
          result.familyHistory.push(f);
          result._sectionOrders.familyHistory.push(clause.order);
          result.timeline.push({ section: 'familyHistory', item: f, order: clause.order });
        }
        break;
      }
      case 'generalWellness': {
        parseGeneralWellnessClause(clause.content, result.generalWellness);
        result.timeline.push({ section: 'generalWellness', value: { ...result.generalWellness }, order: clause.order });
        break;
      }
      case 'womenWellness': {
        const beforeSnap = { ...result.womenWellness };
        parseWomenWellnessClause(clause.content, result.womenWellness);
        for (const k of Object.keys(result.womenWellness)) {
          if (beforeSnap[k] !== result.womenWellness[k]) {
            result._sectionOrders.womenWellness[k] = clause.order;
            result.timeline.push({ section: 'womenWellness', key: k, value: result.womenWellness[k], order: clause.order });
          }
        }
        break;
      }
      case 'habits': {
        if (isNegativeHabitsClause(clause.content)) {
          if (result.habits.length === 0) result.noHabits = true;
          break;
        }
        const items = parseHabitsClause(clause.content);
        if (items.length > 0) result.noHabits = false;
        for (const h of items) {
          result.habits.push(h);
          result._sectionOrders.habits.push(clause.order);
          result.timeline.push({ section: 'habits', item: h, order: clause.order });
        }
        break;
      }
      case 'generalExam': {
        const items = parseGeneralExamClause(clause.content);
        for (const g of items) {
          result.generalExamination.push(g);
          result._sectionOrders.generalExamination.push(clause.order);
          result.timeline.push({ section: 'generalExamination', item: g, order: clause.order });
        }
        break;
      }
      case 'systemicExam': {
        parseSystemicExamClause(clause.content, result.systemicExamination);
        result.timeline.push({ section: 'systemicExamination', value: { ...result.systemicExamination }, order: clause.order });
        break;
      }
      case 'investigations': {
        const items = parseInvestigationsClause(clause.content);
        for (const inv of items) {
          result.investigations.push(inv);
          result._sectionOrders.investigations.push(clause.order);
          result.timeline.push({ section: 'investigations', item: inv, order: clause.order });
        }
        break;
      }
      case 'provisionalDiagnosis':
      case 'secondaryDiagnosis':
      case 'finalDiagnosis': {
        const type = clause.kind === 'finalDiagnosis' ? 'Final' : clause.kind === 'secondaryDiagnosis' ? 'Secondary' : 'Provisional';
        const familyFromDiag = [];
        const items = parseDiagnosisClause(clause.content, type, familyFromDiag);
        for (const d of items) {
          result.diagnoses.push(d);
          result._sectionOrders.diagnoses.push(clause.order);
          result.timeline.push({ section: 'diagnoses', item: d, order: clause.order });
        }
        for (const f of familyFromDiag) {
          const fk = normEntityKey(f.diseaseName);
          if (!result.familyHistory.some((x) => normEntityKey(x.diseaseName) === fk)) {
            result.familyHistory.push(f);
            result._sectionOrders.familyHistory.push(clause.order);
            result.timeline.push({ section: 'familyHistory', item: f, order: clause.order });
          }
        }
        break;
      }
      case 'medications': {
        const items = parseMedicationsClause(clause.content);
        for (const med of items) {
          result.medications.push(med);
          result._sectionOrders.medications.push(clause.order);
          result.timeline.push({ section: 'medications', item: med, order: clause.order });
        }
        break;
      }
      case 'carePlan': {
        const cp = parseCarePlanClause(clause.content);
        result.carePlan.selected = [...new Set([...result.carePlan.selected, ...cp.selected])];
        if (cp.others) result.carePlan.others = cp.others;
        if (cp.rawText) {
          result.carePlan.rawText = result.carePlan.rawText
            ? `${result.carePlan.rawText}\n${cp.rawText}`
            : cp.rawText;
        }
        break;
      }
      case 'advice': {
        const items = splitClinicalItems(clause.content).filter((a) => a.length >= 2);
        for (const a of items) {
          result.advice.push(a);
          result._sectionOrders.advice.push(clause.order);
          result.timeline.push({ section: 'advice', item: a, order: clause.order });
        }
        break;
      }
      case 'referredToDoctor': {
        const items = parseReferredToDoctorClause(clause.content);
        for (const doc of items) {
          result.referredToDoctor.push(doc);
          result._sectionOrders.referredToDoctor.push(clause.order);
          result.timeline.push({ section: 'referredToDoctor', item: doc, order: clause.order });
        }
        break;
      }
      case 'followUp': {
        const fu = parseFollowUpClause(clause.content);
        if (fu) {
          if (result.followUp) {
            result.followUp = {
              ...result.followUp,
              ...(fu.shorthand ? { shorthand: fu.shorthand, days: fu.days, count: fu.count, unit: fu.unit, label: fu.label } : {}),
              ...(fu.reviewWithReports ? { reviewWithReports: true, admission: false, admissionReason: '' } : {}),
              ...(fu.admission ? { admission: true, reviewWithReports: false, admissionReason: fu.admissionReason || result.followUp.admissionReason || '' } : {}),
            };
          } else {
            result.followUp = fu;
          }
          result._sectionOrders.followUp = clause.order;
        }
        break;
      }
      case 'remove': {
        const target = clause.content.trim();
        if (target) {
          result.removeDirectives.push({
            raw: `${clause.rawHeader || 'remove'} ${target}`.trim(),
            target,
            order: clause.order,
          });
          result.timeline.push({ section: 'remove', target, order: clause.order });
        }
        break;
      }
      case 'freeform': {
        // Opportunistically extract vitals (strict labels, NO homophones!) & wellness
        const beforeSnap = { ...result.vitals };
        parseVitalsFromText(clause.content, result.vitals, { allowHomophones: false });
        for (const k of Object.keys(result.vitals)) {
          if (beforeSnap[k] !== result.vitals[k]) {
            result._sectionOrders.vitals[k] = clause.order;
            result.timeline.push({ section: 'vitals', key: k, value: result.vitals[k], order: clause.order });
          }
        }
        parseGeneralWellnessClause(clause.content, result.generalWellness);
        freeformClauses.push(clause);
        break;
      }
    }
  }

  // Hybrid medical extraction over freeform clauses (runs AFTER explicit section parsers so dedup works accurately)
  if (safeOptions.enableMedicalExtraction !== false && freeformClauses.length > 0) {
    if (Array.isArray(safeOptions.extractedEntities)) {
      result.extractedEntities = safeOptions.extractedEntities;
      const nonFreeformText = clauses
        .filter((c) => c.kind !== 'freeform')
        .map((c) => c.content.toLowerCase())
        .join(' ');

      for (const ent of safeOptions.extractedEntities) {
        if (!ent || typeof ent !== 'object') continue;
        const hasOffsets =
          Number.isInteger(ent.start) &&
          Number.isInteger(ent.end) &&
          ent.start >= 0 &&
          ent.end > ent.start;

        if (hasOffsets) {
          // Bind pre-extracted entities strictly by character-offset containment (NEVER substring `.includes()`)
          const matchingFreeform = freeformClauses.find(
            (fc) =>
              Number.isInteger(fc.start) &&
              Number.isInteger(fc.end) &&
              ent.start >= fc.start &&
              ent.end <= fc.end
          );
          if (matchingFreeform) {
            const localEnt = {
              ...ent,
              start: ent.start - matchingFreeform.start,
              end: ent.end - matchingFreeform.start,
            };
            fuseEntitiesIntoResult(
              [localEnt],
              matchingFreeform.rawContent || matchingFreeform.content,
              matchingFreeform.order,
              result
            );
          }
        } else {
          // Synthetic entity without character offsets: only match if absent from all non-freeform sections
          const needle = String(ent.text || ent.canonical || '').trim().toLowerCase();
          if (!needle || nonFreeformText.includes(needle)) continue;
          const matchingFreeform = freeformClauses.find((fc) => fc.content.toLowerCase().includes(needle));
          if (matchingFreeform) {
            fuseEntitiesIntoResult([ent], matchingFreeform.content, matchingFreeform.order, result);
          }
        }
      }
    } else {
      for (const fc of freeformClauses) {
        const extracted = extractClinicalEntities(fc.content, {
          gazetteer: safeOptions.gazetteer,
          neuralSpans: safeOptions.neuralSpans,
          semanticLinker: safeOptions.semanticLinker,
        });
        if (Array.isArray(extracted?.entities) && extracted.entities.length > 0) {
          result.extractedEntities.push(...extracted.entities);
          fuseEntitiesIntoResult(extracted.entities, fc.content, fc.order, result);
        }
      }
    }
  }

  // Append any explicitly captured live inline remove voice commands
  for (const r of extraInlineRemoves || []) {
    if (r?.target) {
      result.removeDirectives.push({
        raw: `remove ${r.target}`,
        target: String(r.target).trim(),
        order: clauses.length + result.removeDirectives.length,
        source: 'live-command',
      });
    }
  }

  return result;
}
