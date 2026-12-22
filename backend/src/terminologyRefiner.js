/**
 * Built-In Zero-GPU CPU Medical Terminology Context Refiner (Phase 3 `SERVER_TEXT`)
 * - Pure CPU, zero external internet dependency, zero GPU required
 * - Strict Zero-Retention Policy: executes purely in RAM; NEVER writes clinical text to disk/SQLite/logs
 * - Combines cached SymSpell + Metaphone index over full hospital ontology + clinical co-occurrence
 *   context disambiguator + strict LASA & negation safety guard
 * - Performance target: < 40 ms/request (typically 1-4 ms on CPU)
 */

import {
  buildTerminologyIndex,
  isLasaProtected,
  resolveSpecialtyRouting,
  runTerminologyEngine,
  violatesNegationGuard,
} from '../../shared/terminologyEngine.js';
import { SERVER_CONTEXT_DISAMBIGUATORS } from './terminologySeedData.js';

const MAX_INDEX_CACHE = 32;
const serverIndexCache = new Map();

function getOrBuildServerIndex(bundle, routing) {
  // Never cache draft or untagged bundles so Dry-Run Playground immediately reflects live edits!
  if (!bundle?.etag || bundle.isDraft) {
    return buildTerminologyIndex(bundle, {
      primaryPack: routing.primaryPack,
      activePackKeys: routing.activePackKeys,
    });
  }

  const cacheKey = `${bundle.etag}|${routing.primaryPack}|${routing.activePackKeys.join(',')}`;
  const existing = serverIndexCache.get(cacheKey);
  if (existing) return existing;

  const built = buildTerminologyIndex(bundle, {
    primaryPack: routing.primaryPack,
    activePackKeys: routing.activePackKeys,
  });

  if (serverIndexCache.size >= MAX_INDEX_CACHE) {
    const oldestKey = serverIndexCache.keys().next().value;
    if (oldestKey !== undefined) serverIndexCache.delete(oldestKey);
  }
  serverIndexCache.set(cacheKey, built);
  return built;
}

function tokenizeWithOffsets(text) {
  const out = [];
  const re = /[A-Za-z0-9]+(?:[-'][A-Za-z0-9]+)*/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    out.push({
      raw: m[0],
      lower: m[0].toLowerCase(),
      start: m.index,
      end: m.index + m[0].length,
    });
  }
  return out;
}

function preserveCase(matched, replacement) {
  if (!matched || !replacement) return replacement;
  if (/[A-Z]/.test(replacement)) return replacement;
  // Do not force Title-Case on multi-word expansions of ALL-CAPS acronyms (e.g. "MS" -> "mitral stenosis")
  if (matched.length >= 2 && matched === matched.toUpperCase()) {
    return replacement;
  }
  if (/^[A-Z]/.test(matched) && /^[a-z]/.test(replacement)) {
    return replacement[0].toUpperCase() + replacement.slice(1);
  }
  return replacement;
}

/**
 * Runs the built-in zero-GPU CPU clinical context refiner over a text payload in RAM.
 */
export function refineTextWithCpuEngine(text, bundle, options = {}) {
  const t0 = performance.now();
  const input = String(text ?? '');
  const routing = resolveSpecialtyRouting(bundle, {
    hostname: options.hostname || '',
    pathname: options.pathname || '',
    workstationName: options.workstationName || '',
    overridePackKey: options.specialtyPack || '',
  });

  if (!input.trim()) {
    return {
      refinedText: input,
      originalText: input,
      autoApplied: [],
      suggestions: [],
      lasaProtected: [],
      engine: 'cpu-ontology',
      primaryPack: routing.primaryPack,
      activePackKeys: routing.activePackKeys,
      latencyMs: +(performance.now() - t0).toFixed(2),
    };
  }

  const index = options.index || getOrBuildServerIndex(bundle, routing);
  const autoApplyThreshold = Number(options.autoApplyThreshold ?? bundle?.config?.autoApplyThreshold ?? 0.92);
  const suggestThreshold = Number(options.suggestThreshold ?? bundle?.config?.suggestThreshold ?? 0.78);

  // Pass 1: Run local 3-stage SymSpell + Metaphone + Exact + LASA engine
  const base = runTerminologyEngine(input, index, {
    mode: 'LOCAL_PACKS',
    autoApplyThreshold,
    suggestThreshold,
  });

  // Pass 2: Clinical co-occurrence context disambiguator (+/- 12 token window)
  const tokens = tokenizeWithOffsets(base.text);
  const autoApplied = [...base.autoApplied];
  const suggestions = [...base.suggestions];
  const lasaProtected = [...base.lasaProtected];
  const contextReplacements = [];

  const activePackSet = new Set(routing.activePackKeys);
  const disambiguators = SERVER_CONTEXT_DISAMBIGUATORS.filter((d) =>
    d.specialtyPacks.some((sp) => activePackSet.has(sp))
  );

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    // Collect +/- 12 neighbor tokens around `i`
    const windowSet = new Set();
    const lo = Math.max(0, i - 12);
    const hi = Math.min(tokens.length - 1, i + 12);
    for (let j = lo; j <= hi; j++) {
      if (j !== i) windowSet.add(tokens[j].lower);
    }

    let bestDisambig = null;
    for (const rule of disambiguators) {
      const matchedToken = rule.caseSensitiveToken
        ? tok.raw === rule.spoken
        : tok.lower === rule.spoken.toLowerCase();
      if (!matchedToken) continue;

      let hits = 0;
      for (const ct of rule.contextTokens) {
        if (windowSet.has(ct)) hits++;
      }
      if (hits < (rule.minContextHits || 1)) continue;

      if (!bestDisambig || hits > bestDisambig.hits) {
        bestDisambig = { rule, hits };
      }
    }

    if (!bestDisambig) continue;
    const { rule, hits } = bestDisambig;
    const casedRep = preserveCase(tok.raw, rule.replacement);
    if (casedRep === tok.raw) continue;
    if (violatesNegationGuard(tok.raw, casedRep)) continue;

    const lasaBlocked = rule.mode === 'suggest_lasa' || isLasaProtected(tok.raw, casedRep, index.lasaIndex);

    if (rule.mode === 'boost_auto' && !lasaBlocked && rule.confidence >= autoApplyThreshold) {
      contextReplacements.push({
        start: tok.start,
        end: tok.end,
        from: tok.raw,
        to: casedRep,
        confidence: rule.confidence,
        stage: 'cpu-context',
        packKey: routing.primaryPack,
      });
      // Remove any lower-tier suggestion for this exact span now that context promoted it
      for (let sIdx = suggestions.length - 1; sIdx >= 0; sIdx--) {
        const s = suggestions[sIdx];
        if (s.start === tok.start && s.end === tok.end) {
          suggestions.splice(sIdx, 1);
        }
      }
    } else {
      // Never silently overwrite LASA pairs or ambiguous clinical acronyms!
      const dup = suggestions.some(
        (s) => s.start === tok.start && s.end === tok.end && s.to.toLowerCase() === casedRep.toLowerCase()
      );
      if (!dup) {
        if (lasaBlocked) {
          lasaProtected.push({ from: tok.raw, to: casedRep, reason: 'LASA_CLINICAL_CONTRAST' });
        }
        suggestions.push({
          id: `sug-${suggestions.length + 1}`,
          from: tok.raw,
          to: casedRep,
          confidence: Math.min(0.91, +(rule.confidence + Math.min(0.04, (hits - 1) * 0.02)).toFixed(3)),
          stage: lasaBlocked ? 'cpu-context-lasa' : 'cpu-context',
          lasaFlagged: lasaBlocked,
          reason: lasaBlocked
            ? 'LASA safety guard: clinical context suggests reviewing this pair'
            : 'Clinical context disambiguation suggestion',
          packKey: routing.primaryPack,
          start: tok.start,
          end: tok.end,
        });
      }
    }
  }

  let refinedText = base.text;
  if (contextReplacements.length > 0) {
    contextReplacements.sort((a, b) => a.start - b.start);
    const shiftOffset = (origPos) => {
      let shift = 0;
      for (let i = 0; i < contextReplacements.length; i++) {
        const rep = contextReplacements[i];
        if (rep.end <= origPos) {
          shift += rep.to.length - (rep.end - rep.start);
        } else {
          break;
        }
      }
      return origPos + shift;
    };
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

    const parts = [];
    let cursor = 0;
    let delta = 0;
    for (const rep of contextReplacements) {
      parts.push(base.text.slice(cursor, rep.start));
      parts.push(rep.to);
      const newStart = rep.start + delta;
      const newEnd = newStart + rep.to.length;
      autoApplied.push({
        from: rep.from,
        to: rep.to,
        confidence: rep.confidence,
        stage: rep.stage,
        packKey: rep.packKey,
        start: newStart,
        end: newEnd,
      });
      delta += rep.to.length - (rep.end - rep.start);
      cursor = rep.end;
    }
    parts.push(base.text.slice(cursor));
    refinedText = parts.join('');
  }

  const latencyMs = +(performance.now() - t0).toFixed(2);
  return {
    refinedText,
    originalText: input,
    autoApplied,
    suggestions,
    lasaProtected,
    engine: 'cpu-ontology',
    primaryPack: routing.primaryPack,
    activePackKeys: routing.activePackKeys,
    latencyMs,
  };
}
