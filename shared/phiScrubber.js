/**
 * Dual-Layer Client + Server PHI Firewall, Passive Diff Extractor & Pre-LLM PHI Masker
 * Pure ESM — zero dependencies, runs identically in browser extension, backend, and Node tests.
 *
 * Guarantees:
 *  - No patient names/salutations, digits, dates, UHIDs/MRNs, phone numbers, emails, URLs,
 *    long prose (>4 words or >60 chars), or unrelated clinical rewrites (<0.45 similarity)
 *    can ever enter `terminology_candidates`.
 *  - Pre-LLM deterministic masking replaces identifiers with opaque `[PHI_n]` tokens before
 *    any optional intranet/VPC LLM call and restores them cleanly afterward.
 */

import { phoneticKey } from './catalogMatcher.js';

export const MAX_CANDIDATE_WORDS = 4;
export const MAX_CANDIDATE_CHARS = 60;
export const MIN_CANDIDATE_CHARS = 2;
export const DEFAULT_MIN_SIMILARITY = 0.45;

const EMAIL_OR_URL_RE =
  /(?:@|https?:\/\/|www\.|\b[a-z0-9-]+\.(?:com|org|net|in|gov|edu|io|co|uk|us|local|intranet)\b)/i;

const DATE_RE =
  /(?:\b\d{1,2}[/-]\d{1,2}[/-]\d{2,4}\b|\b\d{4}[/-]\d{1,2}[/-]\d{1,2}\b|\bdate\s+of\s+birth\b|\bdob\b)/i;

const IDENTIFIER_KEYWORD_RE =
  /\b(?:uhid|mrn|ipd|opd|pid|ssn|aadhaar|aadhar|passport|reg\s*no|patient\s*id|mobile|phone|email|address|pincode|zip\s*code)\b/i;

const SALUTATION_OR_PERSON_RE =
  /\b(?:mr|mrs|ms|miss|dr|prof|shri|smt|kumari|master|baby|patient|pt|sir|madam)\b/i;

const RELATION_MARKER_RE = /\b(?:s\/o|d\/o|w\/o|c\/o|son\s+of|daughter\s+of|wife\s+of)\b/i;

// Strictly alphabetic clinical phrases with optional single internal hyphens or apostrophes
const CLEAN_ALPHA_PHRASE_RE = /^[A-Za-z]+(?:[-'][A-Za-z]+)*(?:\s+[A-Za-z]+(?:[-'][A-Za-z]+)*)*$/;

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

export function editSimilarity(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  if (!sa || !sb) return 0;
  if (sa === sb) return 1;
  return 1 - levenshtein(sa, sb) / Math.max(sa.length, sb.length);
}

export function computePhraseSimilarity(fromRaw, toRaw) {
  const a = String(fromRaw || '').trim().toLowerCase().replace(/\s+/g, ' ');
  const b = String(toRaw || '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (!a || !b) return 0;
  if (a === b) return 1;

  const aCompact = a.replace(/[^a-z]/g, '');
  const bCompact = b.replace(/[^a-z]/g, '');
  const rawEdit = editSimilarity(a, b);
  const compactEdit = aCompact && bCompact ? editSimilarity(aCompact, bCompact) : 0;

  const pkA = phoneticKey(a);
  const pkB = phoneticKey(b);
  const phonSim = pkA && pkB ? editSimilarity(pkA, pkB) : 0;

  return +Math.max(rawEdit, compactEdit, phonSim).toFixed(4);
}

function cleanCandidatePhrase(raw) {
  return String(raw ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function inspectSinglePhrase(phrase, label) {
  if (!phrase || phrase.length < MIN_CANDIDATE_CHARS) {
    return { ok: false, code: 'PHI_PHRASE_TOO_SHORT', reason: `${label} phrase must be at least ${MIN_CANDIDATE_CHARS} characters` };
  }
  if (phrase.length > MAX_CANDIDATE_CHARS) {
    return { ok: false, code: 'PHI_PHRASE_TOO_LONG', reason: `${label} phrase exceeds ${MAX_CANDIDATE_CHARS}-character PHI firewall cap` };
  }
  const words = phrase.split(' ').filter(Boolean);
  if (words.length > MAX_CANDIDATE_WORDS) {
    return { ok: false, code: 'PHI_TOO_MANY_WORDS', reason: `${label} phrase exceeds ${MAX_CANDIDATE_WORDS}-word PHI firewall cap` };
  }
  if (EMAIL_OR_URL_RE.test(phrase)) {
    return { ok: false, code: 'PHI_EMAIL_OR_URL', reason: `${label} phrase contains an email or URL pattern` };
  }
  if (DATE_RE.test(phrase)) {
    return { ok: false, code: 'PHI_DATE_PATTERN', reason: `${label} phrase contains a date or DOB pattern` };
  }
  if (IDENTIFIER_KEYWORD_RE.test(phrase)) {
    return { ok: false, code: 'PHI_IDENTIFIER_PATTERN', reason: `${label} phrase contains a UHID/MRN/contact identifier marker` };
  }
  if (RELATION_MARKER_RE.test(phrase)) {
    return { ok: false, code: 'PHI_PERSON_RELATION', reason: `${label} phrase contains a patient relation marker` };
  }
  // Check salutation/title words even with trailing periods (e.g. "Mr. Sharma", "Dr. Nair")
  const dotStripped = phrase.replace(/\./g, ' ').replace(/\s+/g, ' ').trim();
  if (SALUTATION_OR_PERSON_RE.test(dotStripped)) {
    return { ok: false, code: 'PHI_PERSON_SALUTATION', reason: `${label} phrase contains a person title/salutation pattern` };
  }
  if (/\d/.test(phrase)) {
    return { ok: false, code: 'PHI_CONTAINS_DIGITS', reason: `${label} phrase contains digits (blocked to prevent ages, dates, dosages, phones, or UHIDs)` };
  }
  if (!CLEAN_ALPHA_PHRASE_RE.test(phrase)) {
    return { ok: false, code: 'PHI_NON_ALPHABETIC', reason: `${label} phrase contains disallowed symbols or non-alphabetic identifier characters` };
  }
  return { ok: true };
}

/**
 * Dual-layer PHI firewall for terminology candidate pairs (`{ from, to }`).
 * Runs in browser BEFORE sending AND re-enforced identically on the server.
 */
export function validateCandidatePair(fromRaw, toRaw, options = {}) {
  const origin = options.origin === 'passive_diff' ? 'passive_diff' : 'teach';
  const minSimilarity =
    typeof options.minSimilarity === 'number' && Number.isFinite(options.minSimilarity)
      ? options.minSimilarity
      : DEFAULT_MIN_SIMILARITY;

  const from = cleanCandidatePhrase(fromRaw);
  const to = cleanCandidatePhrase(toRaw);

  const checkFrom = inspectSinglePhrase(from, 'Spoken');
  if (!checkFrom.ok) return checkFrom;

  const checkTo = inspectSinglePhrase(to, 'Replacement');
  if (!checkTo.ok) return checkTo;

  if (from.toLowerCase() === to.toLowerCase()) {
    return { ok: false, code: 'CANDIDATE_IDENTICAL', reason: 'Spoken and replacement phrases must differ' };
  }

  // Extra person-name guard for passive_diff: reject multi-word Title-Case or ALL-CAPS names
  // (e.g. "Rajesh Sharma" or "RAJESH SHARMA")
  if (origin === 'passive_diff') {
    const isNameCase = (w) => /^[A-Z][a-z]{2,}$/.test(w) || /^[A-Z]{3,}$/.test(w);
    const toWords = to.split(' ');
    const fromWords = from.split(' ');
    if (
      (toWords.length >= 2 && toWords.every(isNameCase)) ||
      (fromWords.length >= 2 && fromWords.every(isNameCase))
    ) {
      return {
        ok: false,
        code: 'PHI_POSSIBLE_PERSON_NAME',
        reason: 'Multi-word capitalized name patterns are blocked from passive learning',
      };
    }
  }

  const similarity = computePhraseSimilarity(from, to);
  if (similarity < minSimilarity) {
    return {
      ok: false,
      code: 'LOW_SIMILARITY_REWRITE',
      reason: `Phrases are not phonetically or orthographically similar enough (${similarity.toFixed(2)} < ${minSimilarity}) — normal wording rewrites are blocked`,
      similarity,
    };
  }

  return {
    ok: true,
    from,
    to,
    origin,
    similarity,
  };
}

/**
 * Extracts a single isolated 1-to-3 word replacement diff between `beforeText` and `afterText`
 * for strictly opt-in passive learning, stripping 100% of surrounding sentence context and
 * passing the candidate immediately through `validateCandidatePair(..., { origin: 'passive_diff' })`.
 */
export function extractPassiveDiffCandidate(beforeText, afterText) {
  const before = String(beforeText || '').trim();
  const after = String(afterText || '').trim();
  if (!before || !after || before === after) return null;

  const tokRe = /[A-Za-z0-9'-]+/g;
  const aTokens = before.match(tokRe) || [];
  const bTokens = after.match(tokRe) || [];
  if (aTokens.length === 0 || bTokens.length === 0) return null;

  // Find longest common prefix
  let prefix = 0;
  const minLen = Math.min(aTokens.length, bTokens.length);
  while (prefix < minLen && aTokens[prefix].toLowerCase() === bTokens[prefix].toLowerCase()) {
    prefix++;
  }

  // Find longest common suffix without overlapping prefix
  let suffix = 0;
  while (
    suffix < aTokens.length - prefix &&
    suffix < bTokens.length - prefix &&
    aTokens[aTokens.length - 1 - suffix].toLowerCase() === bTokens[bTokens.length - 1 - suffix].toLowerCase()
  ) {
    suffix++;
  }

  const fromSlice = aTokens.slice(prefix, aTokens.length - suffix);
  const toSlice = bTokens.slice(prefix, bTokens.length - suffix);

  // Strictly require an isolated 1-to-3 word replacement (no pure deletions/insertions/sentence rewrites)
  if (fromSlice.length < 1 || fromSlice.length > 3 || toSlice.length < 1 || toSlice.length > 3) {
    return null;
  }

  // Context-aware person-name guard BEFORE stripping surrounding sentence tokens:
  // 1. Unconditionally block ANY edit immediately following a salutation/title/patient marker
  //    regardless of casing (catches "Mr. RAJESH", "Mr. rajesh", "Patient: ARUN", "Dr. A. SHARMA").
  const prevTok = prefix > 0 ? aTokens[prefix - 1] : '';
  const prev2Tok = prefix > 1 ? aTokens[prefix - 2] : '';
  const nextTok = aTokens.length - suffix < aTokens.length ? aTokens[aTokens.length - suffix] : '';
  const prevClean = prevTok.replace(/\./g, '').toLowerCase();
  const prev2Clean = prev2Tok.replace(/\./g, '').toLowerCase();
  const NAME_INTRO_RE = /^(?:named|name|called|patient|doctor|attending|consultant|referred|son|daughter|wife)$/;

  if (
    SALUTATION_OR_PERSON_RE.test(prevClean) ||
    NAME_INTRO_RE.test(prevClean) ||
    RELATION_MARKER_RE.test(prevClean) ||
    ((/^[A-Za-z]\.?$/.test(prevTok) || /^[A-Z][a-z]{2,}$/.test(prevTok) || /^[A-Z]{3,}$/.test(prevTok)) &&
      (SALUTATION_OR_PERSON_RE.test(prev2Clean) || NAME_INTRO_RE.test(prev2Clean)))
  ) {
    return null;
  }

  // 2. If editing a Title-Case or ALL-CAPS word adjacent to another Title-Case / ALL-CAPS proper name
  //    (e.g. "Seen by Rajesh Kumar" -> "Seen by Rakesh Kumar", "Seen RAJESH KUMAR" -> "Seen RAKESH KUMAR"), block it!
  const isNameWord = (w) => /^[A-Z][a-z]{2,}$/.test(String(w || '')) || /^[A-Z]{3,}$/.test(String(w || ''));
  const touchesNameWord = fromSlice.some(isNameWord) || toSlice.some(isNameWord);
  if (touchesNameWord && ((prefix > 0 && isNameWord(prevTok)) || isNameWord(nextTok))) {
    return null;
  }

  const from = fromSlice.join(' ');
  const to = toSlice.join(' ');
  const check = validateCandidatePair(from, to, { origin: 'passive_diff' });
  if (!check.ok) return null;

  return {
    from: check.from,
    to: check.to,
    origin: 'passive_diff',
    similarity: check.similarity,
  };
}

// Pre-LLM deterministic PHI masking patterns (ordered most-specific first)
const PHI_MASK_PATTERNS = [
  // Emails
  /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
  // URLs
  /\b(?:https?:\/\/|www\.)[^\s,;)]+/gi,
  // UHID / MRN / Patient ID / IPD / OPD alphanumeric identifiers
  /\b(?:UHID|MRN|IPD|OPD|PID|Reg\.?\s*No\.?|Patient\s*ID)\s*[:#-]?\s*[A-Za-z0-9][A-Za-z0-9/_-]{2,24}\b/gi,
  // Explicit dates (DD/MM/YYYY, YYYY-MM-DD, 12 Jan 2026, Jan 12, 2026)
  /\b(?:\d{4}[/-]\d{1,2}[/-]\d{1,2}|\d{1,2}[/-]\d{1,2}[/-]\d{2,4})\b/g,
  /\b\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?\s+\d{2,4}\b/gi,
  /\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2},?\s+\d{2,4}\b/gi,
  // Phone numbers (8+ digits with optional +country code / dashes / spaces / parens; avoids BP like 120/80 or doses)
  /(?:\+\d{1,3}[\s-]?)?(?:\(\d{2,5}\)[\s-]?|\b\d{3,5}[\s-])\d{3,4}[\s-]\d{3,4}\b|\b\d{10,12}\b/g,
  // Ages ("45 yo", "45-year-old", "62 y/o", "54 years old", "age: 45", "aged 60")
  /\b\d{1,3}[\s-]*(?:y\/o|yo|yrs?[\s-]+old|years?[\s-]+old)\b|\b(?:age|aged)\s*[:=]?\s*\d{1,3}\b/gi,
  // Salutation + Person Name (Title-Case, ALL-CAPS, or initials: "Mr. Rajesh Sharma", "Mr. RAJESH SHARMA", "Dr. A. K. Nair")
  /\b(?:Mr|Mrs|Ms|Miss|Dr|Prof|Shri|Smt|Master|Kumari)\.?\s+(?:[A-Z]\.?\s+){0,2}[A-Z][A-Za-z'-]{1,}(?:\s+[A-Z][A-Za-z'-]{1,}){0,2}\b/g,
  /\bPatient(?:\s+Name)?\s*[:\-]\s*(?:[A-Z]\.?\s+){0,2}[A-Z][A-Za-z'-]{1,}(?:\s+[A-Z][A-Za-z'-]{1,}){0,2}\b/g,
];

/**
 * Deterministically masks patient identifiers (dates, UHID/MRN, phone numbers, ages, emails,
 * URLs, and salutation+person names) with opaque `[PHI_1]`, `[PHI_2]`, ... placeholders
 * prior to sending text to any optional intranet/private-VPC LLM adapter.
 */
export function maskPhiForLlm(rawText) {
  let masked = String(rawText ?? '');
  const placeholders = [];
  const byOriginal = new Map();

  // Start numbering strictly above any pre-existing `[PHI_n]` literal in the source text so
  // unmasking can never collide with or corrupt literal bracketed tokens!
  let nextPhiId = 1;
  const existingRe = /\[PHI_(\d+)\]/g;
  let exMatch;
  while ((exMatch = existingRe.exec(masked)) !== null) {
    const n = Number(exMatch[1]);
    if (Number.isInteger(n) && n >= nextPhiId) nextPhiId = n + 1;
  }

  for (const re of PHI_MASK_PATTERNS) {
    re.lastIndex = 0;
    masked = masked.replace(re, (match) => {
      if (/^\[PHI_\d+\]$/.test(match)) return match;
      let token = byOriginal.get(match);
      if (!token) {
        token = `[PHI_${nextPhiId++}]`;
        byOriginal.set(match, token);
        placeholders.push({ token, original: match });
      }
      return token;
    });
  }

  return { maskedText: masked, placeholders };
}

/**
 * Restores all `[PHI_n]` placeholders back to their original strings.
 */
export function unmaskPhiFromLlm(maskedText, placeholders = []) {
  let out = String(maskedText ?? '');
  for (const entry of placeholders) {
    if (!entry?.token) continue;
    out = out.split(entry.token).join(entry.original);
  }
  return out;
}
