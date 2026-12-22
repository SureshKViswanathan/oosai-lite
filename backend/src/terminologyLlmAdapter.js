/**
 * Optional Pluggable Intranet / Private-VPC OpenAI-Compatible LLM Terminology Adapter (Phase 3)
 * - Strictly opt-in: runs ONLY when OOSAI_TERM_MAX_MODE=SERVER_TEXT, OOSAI_TERM_LLM_URL is valid,
 *   and /admin enables `server_text_use_llm = 1`.
 * - Pre-LLM Deterministic PHI Masking (`maskPhiForLlm`): strips dates, UHIDs/MRNs, phones, ages,
 *   emails, URLs, and salutation+names into `[PHI_n]` before any prompt leaves this process.
 * - Diff-Only Prompt Contract (`temperature: 0`, strict JSON array of minimal medical-term spans).
 * - Post-LLM Clinical Safety Verifier (`verifyLlmEdits`): rejects any edit that alters numbers/
 *   dosages/units, flips clinical negations, touches `[PHI_n]` placeholders, or rewrites >25% of
 *   words; downgrades any LASA pair to suggestion-only (never silently auto-applied).
 * - Strict timeout & error fallback to the built-in zero-GPU CPU refiner.
 * - NEVER exposes or logs `OOSAI_TERM_LLM_API_KEY`.
 */

import { maskPhiForLlm, unmaskPhiFromLlm } from '../../shared/phiScrubber.js';
import {
  DEFAULT_AUTO_APPLY_THRESHOLD,
  DEFAULT_SUGGEST_THRESHOLD,
  buildLasaIndex,
  isLasaProtected,
  violatesNegationGuard,
} from '../../shared/terminologyEngine.js';
import { validateLlmEndpointUrl } from '../../shared/networkGuard.js';

const DOSAGE_UNIT_TOKENS_RE =
  /(?<![A-Za-z0-9])[+-]?\d+(?:[./]\d+)?(?:\s*(?:%|(?:mg|mcg|ug|ml|l|g|gm|kg|iu|units?|mmhg|bpm|cm|mm|meq|mmol)(?![A-Za-z0-9])))?/gi;
const STANDALONE_UNITS_RE =
  /(?:%|(?<![A-Za-z0-9])(?:mg|mcg|ug|ml|gm|kg|iu|units?|mmhg|bpm|cm|mm|meq|mmol)(?![A-Za-z0-9]))/gi;
const RAW_DIGITS_RE = /\d+/g;
const PHI_PLACEHOLDER_RE = /\[PHI_\d+\]/g;
const MAX_REWRITE_WORD_RATIO = 0.25;

function extractNumericAndUnitSignature(text) {
  const s = String(text || '');
  const nums = (s.match(DOSAGE_UNIT_TOKENS_RE) || []).map((t) => t.toLowerCase().replace(/\s+/g, ''));
  const units = (s.match(STANDALONE_UNITS_RE) || []).map((t) => t.toLowerCase());
  const rawDigits = s.match(RAW_DIGITS_RE) || [];
  return { nums, units, rawDigits };
}

function altersNumbersOrDosageUnits(original, replacement) {
  const a = extractNumericAndUnitSignature(original);
  const b = extractNumericAndUnitSignature(replacement);
  if (a.rawDigits.length !== b.rawDigits.length) return true;
  for (let i = 0; i < a.rawDigits.length; i++) {
    if (a.rawDigits[i] !== b.rawDigits[i]) return true;
  }
  if (a.nums.length !== b.nums.length) return true;
  for (let i = 0; i < a.nums.length; i++) {
    if (a.nums[i] !== b.nums[i]) return true;
  }
  if (a.units.length !== b.units.length) return true;
  for (let i = 0; i < a.units.length; i++) {
    if (a.units[i] !== b.units[i]) return true;
  }
  return false;
}

function touchesPhiPlaceholder(original, replacement) {
  const a = String(original || '').match(PHI_PLACEHOLDER_RE) || [];
  const b = String(replacement || '').match(PHI_PLACEHOLDER_RE) || [];
  if (a.length > 0 || b.length > 0) return true;
  return false;
}

function countWords(str) {
  return (String(str || '').match(/[A-Za-z0-9]+/g) || []).length;
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Post-LLM Clinical Safety Verifier.
 * Audits every proposed LLM diff span BEFORE anything touches the clinical text:
 *  - Rejects edits touching `[PHI_n]` placeholders
 *  - Rejects edits altering any numbers, dosages, measurements, or units
 *  - Rejects edits adding/removing/swapping negation tokens (`no`, `not`, `without`, `negative`, ...)
 *  - Rejects edits rewriting >25% of total words (blocks paraphrasing)
 *  - Downgrades any LASA/clinical-contrast pair to a LASA-flagged suggestion (never silently applied!)
 */
export function verifyLlmEdits(
  originalText,
  proposedEdits = [],
  {
    lasaIndex = buildLasaIndex(),
    autoApplyThreshold = DEFAULT_AUTO_APPLY_THRESHOLD,
    suggestThreshold = DEFAULT_SUGGEST_THRESHOLD,
    specialtyPack = 'general-medicine',
  } = {}
) {
  const text = String(originalText ?? '');
  const totalWords = Math.max(1, countWords(text));
  const acceptedAuto = [];
  const acceptedSuggestions = [];
  const rejected = [];
  const lasaProtected = [];

  if (!Array.isArray(proposedEdits) || proposedEdits.length === 0) {
    return {
      refinedText: text,
      autoApplied: [],
      suggestions: [],
      lasaProtected: [],
      rejected: [],
    };
  }

  let modifiedWordBudget = 0;
  const spansToApply = [];
  const usedRanges = [];

  const overlapsUsed = (s, e) => usedRanges.some(([us, ue]) => s < ue && e > us);

  for (const rawEdit of proposedEdits) {
    const orig = String(rawEdit?.original ?? rawEdit?.from ?? '').trim();
    const rep = String(rawEdit?.replacement ?? rawEdit?.to ?? '').trim();
    const confRaw = Number(rawEdit?.confidence ?? 0.85);
    const confidence = Number.isFinite(confRaw) ? Math.max(0, Math.min(1, +confRaw.toFixed(3))) : 0.85;

    if (!orig || !rep || orig === rep) {
      rejected.push({ original: orig, replacement: rep, reason: 'EMPTY_OR_IDENTICAL' });
      continue;
    }

    if (touchesPhiPlaceholder(orig, rep)) {
      rejected.push({ original: orig, replacement: rep, reason: 'PHI_PLACEHOLDER_ALTERED' });
      continue;
    }

    if (altersNumbersOrDosageUnits(orig, rep)) {
      rejected.push({ original: orig, replacement: rep, reason: 'DOSAGE_OR_NUMBER_ALTERED' });
      continue;
    }

    if (violatesNegationGuard(orig, rep)) {
      rejected.push({ original: orig, replacement: rep, reason: 'NEGATION_FLIP_REJECTED' });
      continue;
    }

    // Locate first non-overlapping whole-phrase match in originalText (supports duplicate typos!)
    const re = new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(orig)}(?![A-Za-z0-9])`, 'g');
    let foundAny = false;
    let start = -1;
    let end = -1;
    let match;
    while ((match = re.exec(text)) !== null) {
      foundAny = true;
      const ms = match.index;
      const me = ms + match[0].length;
      if (!overlapsUsed(ms, me)) {
        start = ms;
        end = me;
        break;
      }
    }
    if (!foundAny) {
      rejected.push({ original: orig, replacement: rep, reason: 'SPAN_NOT_FOUND' });
      continue;
    }
    if (start < 0) {
      rejected.push({ original: orig, replacement: rep, reason: 'OVERLAPPING_SPAN' });
      continue;
    }

    const spanWords = Math.max(countWords(orig), countWords(rep));
    // Reject single edits or cumulative edits rewriting >25% of the clinical note!
    // (Allow 1 single-word fix on very short 1-3 word snippets if replacement is 1 word)
    const maxAllowedWords = totalWords <= 3 ? 1 : Math.floor(totalWords * MAX_REWRITE_WORD_RATIO);
    if (spanWords > Math.max(1, maxAllowedWords) || modifiedWordBudget + spanWords > Math.max(1, maxAllowedWords)) {
      rejected.push({ original: orig, replacement: rep, reason: 'EXCEEDS_25_PERCENT_REWRITE_CAP' });
      continue;
    }

    if (isLasaProtected(orig, rep, lasaIndex)) {
      usedRanges.push([start, end]);
      lasaProtected.push({ from: orig, to: rep, reason: 'LLM_LASA_DOWNGRADED' });
      acceptedSuggestions.push({
        id: `llm-sug-${acceptedSuggestions.length + 1}`,
        from: orig,
        to: rep,
        confidence: Math.min(confidence, autoApplyThreshold - 0.02),
        stage: 'llm-lasa-guard',
        lasaFlagged: true,
        reason: 'LASA safety guard: LLM suggestion downgraded for manual review',
        packKey: specialtyPack,
        start,
        end,
      });
      continue;
    }

    if (confidence < suggestThreshold) {
      rejected.push({ original: orig, replacement: rep, reason: 'BELOW_SUGGEST_THRESHOLD' });
      continue;
    }

    usedRanges.push([start, end]);
    modifiedWordBudget += spanWords;

    if (confidence >= autoApplyThreshold) {
      spansToApply.push({ start, end, from: orig, to: rep, confidence });
    } else {
      acceptedSuggestions.push({
        id: `llm-sug-${acceptedSuggestions.length + 1}`,
        from: orig,
        to: rep,
        confidence,
        stage: 'llm',
        lasaFlagged: false,
        reason: 'LLM medical terminology suggestion',
        packKey: specialtyPack,
        start,
        end,
      });
    }
  }

  let refinedText = text;
  if (spansToApply.length > 0) {
    spansToApply.sort((a, b) => a.start - b.start);
    const shiftOffset = (origPos) => {
      let shift = 0;
      for (let i = 0; i < spansToApply.length; i++) {
        const sp = spansToApply[i];
        if (sp.end <= origPos) {
          shift += sp.to.length - (sp.end - sp.start);
        } else {
          break;
        }
      }
      return origPos + shift;
    };
    for (const s of acceptedSuggestions) {
      if (typeof s.start === 'number' && typeof s.end === 'number') {
        s.start = shiftOffset(s.start);
        s.end = shiftOffset(s.end);
      }
    }

    const parts = [];
    let cursor = 0;
    let delta = 0;
    for (const sp of spansToApply) {
      parts.push(text.slice(cursor, sp.start));
      parts.push(sp.to);
      const newStart = sp.start + delta;
      const newEnd = newStart + sp.to.length;
      acceptedAuto.push({
        from: sp.from,
        to: sp.to,
        confidence: sp.confidence,
        stage: 'llm',
        packKey: specialtyPack,
        start: newStart,
        end: newEnd,
      });
      delta += sp.to.length - (sp.end - sp.start);
      cursor = sp.end;
    }
    parts.push(text.slice(cursor));
    refinedText = parts.join('');
  }

  return {
    refinedText,
    autoApplied: acceptedAuto,
    suggestions: acceptedSuggestions,
    lasaProtected,
    rejected,
  };
}

function extractEditsFromLlmResponse(data) {
  const content = data?.choices?.[0]?.message?.content;
  if (!content || typeof content !== 'string') return null;

  let jsonStr = content.trim();
  // Strip optional markdown code fences if a local model wrapped its JSON output
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(jsonStr);
  if (fence) jsonStr = fence[1].trim();

  let parsed;
  try {
    parsed = JSON.parse(jsonStr);
  } catch {
    return null;
  }

  if (Array.isArray(parsed)) return parsed;
  if (Array.isArray(parsed?.edits)) return parsed.edits;
  if (Array.isArray(parsed?.corrections)) return parsed.corrections;
  return null;
}

function buildLlmChatEndpoint(validatedUrl) {
  const parsed = new URL(validatedUrl);
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  let finalPath;
  if (/\/chat\/completions$/i.test(cleanPath)) {
    finalPath = cleanPath;
  } else if (/\/v1$/i.test(cleanPath)) {
    finalPath = `${cleanPath}/chat/completions`;
  } else {
    finalPath = `${cleanPath}/v1/chat/completions`;
  }
  return `${parsed.origin}${finalPath}${parsed.search || ''}`;
}

function unmaskWithCoordinateMap(maskedText, placeholders = [], spanLists = []) {
  const src = String(maskedText ?? '');
  const valid = (placeholders || []).filter((p) => p?.token);
  if (valid.length === 0) {
    return { text: src, spanLists };
  }
  const byToken = new Map(valid.map((p) => [p.token, p.original]));
  const tokenRe = new RegExp(valid.map((p) => escapeRegExp(p.token)).join('|'), 'g');
  const occurrences = [];
  const parts = [];
  let cursor = 0;
  let m;
  while ((m = tokenRe.exec(src)) !== null) {
    const orig = byToken.get(m[0]);
    if (orig === undefined) continue;
    parts.push(src.slice(cursor, m.index));
    parts.push(orig);
    occurrences.push({
      start: m.index,
      end: m.index + m[0].length,
      diff: orig.length - m[0].length,
    });
    cursor = m.index + m[0].length;
  }
  parts.push(src.slice(cursor));
  const text = parts.length > 1 ? parts.join('') : unmaskPhiFromLlm(src, placeholders);

  const mapPos = (pos) => {
    let shift = 0;
    for (let i = 0; i < occurrences.length; i++) {
      if (occurrences[i].end <= pos) shift += occurrences[i].diff;
      else break;
    }
    return pos + shift;
  };

  const mappedLists = spanLists.map((list) =>
    (list || []).map((item) =>
      typeof item?.start === 'number' && typeof item?.end === 'number'
        ? { ...item, start: mapPos(item.start), end: mapPos(item.end) }
        : item
    )
  );
  return { text, spanLists: mappedLists };
}

/**
 * Invokes the optional intranet/private-VPC OpenAI-compatible LLM adapter on top of the CPU refiner
 * result, applying deterministic pre-LLM PHI masking, `temperature: 0` diff-only JSON prompting,
 * post-LLM safety verification, and transparent timeout/error fallback to the CPU refiner.
 */
export async function refineWithOptionalLlm(cpuResult, options = {}) {
  const t0 = performance.now();
  const termCfg = options.config?.terminology || {};
  const fetchImpl = options.fetchImpl || globalThis.fetch;

  if (!termCfg.llmUrl || typeof fetchImpl !== 'function') {
    return { ...cpuResult, llmUsed: false, llmFallback: false };
  }

  let validatedUrl;
  try {
    validatedUrl = validateLlmEndpointUrl(termCfg.llmUrl, {
      allowPrivateVpc: termCfg.llmAllowPrivateVpc,
      allowedHosts: termCfg.llmAllowedHosts,
      allowedOrigins: options.config?.allowedOrigins,
    });
  } catch {
    return { ...cpuResult, llmUsed: false, llmFallback: true, llmFallbackReason: 'INVALID_LLM_URL' };
  }

  const endpoint = buildLlmChatEndpoint(validatedUrl);

  const timeoutMs = Math.max(200, Math.min(15_000, Number(termCfg.llmTimeoutMs || 2500)));
  const specialtyPack = cpuResult.primaryPack || options.specialtyPack || 'general-medicine';
  const { maskedText, placeholders } = maskPhiForLlm(cpuResult.refinedText || '');

  const systemPrompt =
    'You are a strict clinical speech-to-text terminology proofreader. ' +
    'Return ONLY valid JSON: {"edits":[{"original":"...","replacement":"...","confidence":0.95}]}. ' +
    'Fix ONLY clear medical/radiology/drug speech-recognition spelling mistakes. ' +
    'NEVER paraphrase, NEVER change numbers/dosages/units, NEVER change negations (no/not/without/negative), ' +
    'NEVER touch [PHI_n] placeholders, and NEVER flip opposite clinical terms (left/right, hypertension/hypotension, ileum/ilium). ' +
    'If no medical terminology errors exist, return {"edits":[]}.';

  const userPrompt = `Specialty: ${specialtyPack}\nText:\n${maskedText}`;

  const headers = { 'Content-Type': 'application/json' };
  if (termCfg.llmApiKey) {
    headers['Authorization'] = `Bearer ${termCfg.llmApiKey}`;
  }

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`LLM timeout after ${timeoutMs}ms`));
  }, timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();

  let llmJson = null;
  try {
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers,
      redirect: 'error',
      signal: controller.signal,
      body: JSON.stringify({
        model: termCfg.llmModel || 'default',
        temperature: 0,
        max_tokens: 512,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
      }),
    });
    if (!res.ok) {
      return {
        ...cpuResult,
        llmUsed: false,
        llmFallback: true,
        llmFallbackReason: `LLM_HTTP_${res.status}`,
      };
    }
    llmJson = await res.json();
  } catch (err) {
    const isTimeout = timedOut || err?.name === 'AbortError' || controller.signal.aborted;
    return {
      ...cpuResult,
      llmUsed: false,
      llmFallback: true,
      llmFallbackReason: isTimeout ? 'LLM_TIMEOUT' : 'LLM_NETWORK_ERROR',
    };
  } finally {
    clearTimeout(timer);
  }

  const proposedEdits = extractEditsFromLlmResponse(llmJson);
  if (proposedEdits === null) {
    return {
      ...cpuResult,
      llmUsed: false,
      llmFallback: true,
      llmFallbackReason: 'LLM_INVALID_JSON',
    };
  }

  const lasaIndex = options.lasaIndex || buildLasaIndex();
  const verified = verifyLlmEdits(maskedText, proposedEdits, {
    lasaIndex,
    autoApplyThreshold: options.autoApplyThreshold ?? DEFAULT_AUTO_APPLY_THRESHOLD,
    suggestThreshold: options.suggestThreshold ?? DEFAULT_SUGGEST_THRESHOLD,
    specialtyPack,
  });

  // Restore opaque [PHI_n] tokens back into refined output and remap verified span offsets to unmasked coordinates
  const unmasked = unmaskWithCoordinateMap(verified.refinedText, placeholders, [
    verified.autoApplied,
    verified.suggestions,
  ]);
  const [mappedAutoApplied, mappedSuggestions] = unmasked.spanLists;
  const totalLatencyMs = +(Number(cpuResult.latencyMs || 0) + (performance.now() - t0)).toFixed(2);

  return {
    ...cpuResult,
    refinedText: unmasked.text,
    autoApplied: [...(cpuResult.autoApplied || []), ...mappedAutoApplied],
    suggestions: [...(cpuResult.suggestions || []), ...mappedSuggestions],
    lasaProtected: [...(cpuResult.lasaProtected || []), ...verified.lasaProtected],
    llmRejectedCount: verified.rejected.length,
    engine: 'cpu-ontology+llm',
    llmUsed: true,
    llmFallback: false,
    latencyMs: totalLatencyMs,
  };
}
