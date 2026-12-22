/**
 * OOSAI-Lite Layer 3 Clinical Entity Extractor (Pure ESM, Zero Dependencies, < 1 ms)
 *
 * Fuses:
 *  - Layer 1: Clinical Gazetteer (`scanClinicalGazetteer`)
 *  - Layer 2: Optional Neural NER spans (`neuralSpans`)
 *  - Layer 3: Sentence-bounded NegEx / ConText (`AFFIRMED | NEGATED | UNCERTAIN | HISTORICAL | FAMILY`),
 *             Allergy Context Guard, Attribute/Relation Linking, and Structured Clinical Regex Fusion
 *             (Vitals, PI-RADS, BI-RADS, Spinal Levels, OBG Parity).
 */

import { buildClinicalGazetteer, scanClinicalGazetteer } from './clinicalGazetteer.js';

let cachedDefaultGazetteer = null;
function getDefaultGazetteer() {
  if (!cachedDefaultGazetteer) {
    cachedDefaultGazetteer = buildClinicalGazetteer();
  }
  return cachedDefaultGazetteer;
}

const CORE_ENTITY_TYPES = new Set(['PROBLEM', 'TREATMENT', 'TEST', 'ANATOMY']);
const ATTRIBUTE_SPAN_TYPES = new Set(['DOSAGE', 'FREQUENCY', 'MEASUREMENT', 'SEVERITY', 'DURATION', 'LATERALITY']);

const MODIFIER_ONLY_WORDS_RE =
  /^(?:bilateral|left|right|unilateral|mild|moderate|severe|minimal|marked|gross|acute|chronic|trace|small|large|\s)+$/i;

// Pseudo-negation phrases that must NEVER flip an entity to NEGATED
const PSEUDO_NEGATION_RE =
  /\b(?:no\s+(?:significant\s+|interval\s+)?change(?:s)?|no\s+(?:significant\s+)?increase|no\s+(?:significant\s+)?decrease|no\s+worsening)\b/gi;
const PSEUDO_NEGATION_TEST_RE =
  /\b(?:no\s+(?:significant\s+|interval\s+)?change(?:s)?|no\s+(?:significant\s+)?increase|no\s+(?:significant\s+)?decrease|no\s+worsening)\b/i;

// Uncertain phrases (checked before plain negation so "cannot rule out" / "not ruled out" -> UNCERTAIN)
const UNCERTAIN_PRE_RE =
  /\b(?:cannot\s+rule\s+out|can't\s+rule\s+out|not\s+ruled\s+out|rule\s+out|possible|possibly|probable|probably|suspected|suspect|likely|equivocal|differential(?:\s+diagnosis)?(?:\s+of)?|questionable)\b/gi;

const FAMILY_PRE_RE =
  /\b(?:family\s+history(?:\s+of)?|f\/h\/o|mother\s+(?:had|has|with)|father\s+(?:had|has|with)|grandfather\s+(?:had|has|with)|grandmother\s+(?:had|has|with)|sibling\s+(?:had|has|with)|brother\s+(?:had|has|with)|sister\s+(?:had|has|with)|parents?\s+(?:had|has|with)|paternal|maternal)\b/gi;

const NEGATED_PRE_RE =
  /\b(?:no\s+evidence\s+of|no\s+sign(?:s)?\s+of|negative\s+for|free\s+of|unremarkable\s+for|ruled\s+out|(?<!partial\s)resolution\s+of|(?<!partially\s)(?<!incompletely\s)resolved|denies|denied|absent|without|not\s+seen|no)\b/gi;

const HISTORICAL_PRE_RE =
  /\b(?:past\s+(?:medical\s+)?history(?:\s+of)?|history\s+of|h\/o|k\/c\/o|known\s+case\s+of|prior\s+history(?:\s+of)?|prior|previous(?:ly)?)\b/gi;

const AFFIRMATIVE_RESET_RE =
  /\b(?:complains?\s+of|complaining\s+of|presents?\s+with|positive\s+for|confirmed|diagnosed\s+with|prescribe|prescribed|continue|continuing|continued|resume|resumed|start|started(?:\s+on)?|take|give|given|tolerates?|tolerated|rx|advise|advised|shows?|showed|noted|reveals?|revealed|has|had|having)\b/gi;

const POST_NEGATION_RE =
  /^\s*(?:[,:\-–—(]\s*)?(?:(?:(?:has|have|had)\s+been|(?:is|are|was|were|has|have|had))\s+)?(?:(?:now|completely|fully|entirely)\s+)?(?:absent|not\s+seen|ruled\s+out|negative|excluded|resolved)\b/i;
const POST_UNCERTAIN_RE =
  /^\s*(?:[,:\-–—(]\s*)?(?:(?:is|are|was|were|seems?|appears?)\s+)?(?:possible|possibly|probable|probably|suspected|likely|equivocal|questionable|not\s+ruled\s+out|cannot\s+(?:be\s+)?ruled?\s+out|can't\s+(?:be\s+)?ruled?\s+out|to\s+(?:be\s+)?ruled?\s+out)\b/i;
const POST_HISTORICAL_RE = /^\s*(?:in\s+the\s+past|previously)\b/i;

const ALLERGY_CONTEXT_RE =
  /\b(?:allergic\s+to|allerg(?:y|ies)\s*(?:to|:)?|intoleran(?:t|ce)\s+to|reaction\s+to|hypersensitiv(?:e|ity)\s+to)\b/gi;
const ALLERGY_STOPPER_RE =
  /\b(?:continue|continuing|continued|resume|resumed|prescribe|prescribed|start|started|give|given|take|taking|advise|advised|order|ordered|tolerat(?:es?|ed|ing)|patient\s+(?:is\s+)?on|rx|tab(?:let)?s?|cap(?:sule)?s?|syp|syrup|inj(?:ection)?|inhaler)\b/i;
const POST_ALLERGY_CONTEXT_RE =
  /^\s*(?:allerg(?:y|ic)|hypersensitivit(?:y|ies)|anaphylax(?:is|tic)|intoleran(?:ce|t)|rash|reaction)\b/i;

const LATERALITY_RE = /\b(bilateral|left|right|unilateral)\b/gi;
const SEVERITY_RE = /\b(mild|moderate|severe|minimal|marked|gross|acute|chronic|trace|small|large)\b/gi;
const MEASUREMENT_RE = /\b(\d+(?:\.\d+)?\s*(?:mm|cm|ml|cc|%|hu|kpa))\b/gi;
const STRENGTH_RE = /\b(\d+(?:\.\d+)?\s*(?:mg|mcg|g|gm|ml|iu|%|mg\/\d+\s*ml))\b/gi;
const DOSE_RE =
  /\b(\d+(?:\.\d+)?\s*-\s*\d+(?:\.\d+)?\s*-\s*\d+(?:\.\d+)?(?:\s*-\s*\d+(?:\.\d+)?)?|\d+(?:\.\d+)?\s*(?:tab(?:let)?s?|cap(?:sule)?s?|puffs?|drops?|tsp))\b/gi;
const FREQUENCY_RE =
  /\b(once\s+daily|twice\s+daily|thrice\s+daily|three\s+times\s+(?:a\s+)?daily|four\s+times\s+(?:a\s+)?daily|every\s+\d+\s+hours?|od|bd|bid|tds|tid|qid|hs|sos|prn|stat|at\s+night|at\s+bedtime)\b/gi;
const DURATION_RE = /\b(?:for\s+)?(\d+\s*(?:days?|weeks?|months?|years?))\b/gi;
const TIMING_RE =
  /\b(after\s+food|before\s+food|after\s+meals?|before\s+meals?|before\s+breakfast|after\s+breakfast|after\s+dinner|with\s+food|empty\s+stomach)\b/gi;

const CLAUSE_BREAK_RE =
  /(?:\r?\n+|[;!?]+|\.(?!\d)(?<!\b(?:Dr|Mr|Mrs|Ms|Prof|vs|no)\.)|\b(?:but|however|except|apart\s+from|although|though|yet|whereas)\b)/gi;

function splitClausesWithOffsets(text) {
  const clauses = [];
  CLAUSE_BREAK_RE.lastIndex = 0;
  let last = 0;
  let m;
  while ((m = CLAUSE_BREAK_RE.exec(text)) !== null) {
    if (m.index > last) {
      clauses.push({ start: last, end: m.index, text: text.slice(last, m.index) });
    }
    // Keep conjunction start for next clause if it is a word break like "but" / "except"
    last = /^[.;!?\s]/.test(m[0]) ? m.index + m[0].length : m.index + m[0].length;
  }
  if (last < text.length) {
    clauses.push({ start: last, end: text.length, text: text.slice(last) });
  }
  if (clauses.length === 0 && text.length > 0) {
    clauses.push({ start: 0, end: text.length, text });
  }
  return clauses;
}

function normalizeNeuralSpans(neuralSpans, rawText) {
  if (!Array.isArray(neuralSpans) || neuralSpans.length === 0) return [];
  const out = [];
  for (const sp of neuralSpans) {
    if (!sp || typeof sp !== 'object') continue;
    const start = Number(sp.start);
    const end = Number(sp.end);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > rawText.length) {
      continue;
    }
    const type = String(sp.type || 'PROBLEM').toUpperCase();
    const text = sp.text ? String(sp.text) : rawText.slice(start, end);
    const confidence = Number(sp.score ?? sp.confidence ?? 0.86);
    out.push({
      text,
      start,
      end,
      type,
      canonical: sp.canonical || text.toLowerCase(),
      source: 'neural-ner',
      confidence: Number.isFinite(confidence) ? confidence : 0.86,
      rawLabel: sp.rawLabel || undefined,
    });
  }
  return out;
}

function fuseGazetteerAndNeuralSpans(gazSpans, nerSpans, rawText) {
  const fused = [];
  const usedNer = new Uint8Array(nerSpans.length);

  for (const g of gazSpans) {
    let merged = { ...g, attributes: {} };
    for (let j = 0; j < nerSpans.length; j++) {
      if (usedNer[j]) continue;
      const n = nerSpans[j];
      if (!(g.start < n.end && n.start < g.end)) continue;

      const gCore = CORE_ENTITY_TYPES.has(g.type);
      const nCore = CORE_ENTITY_TYPES.has(n.type);

      // Allow core entity + overlapping dosage/measurement/attribute span to coexist cleanly
      if (gCore && !nCore && ATTRIBUTE_SPAN_TYPES.has(n.type)) {
        continue;
      }

      // Overlapping core spans: merge cleanly
      usedNer[j] = 1;
      const overlapStart = Math.max(g.start, n.start);
      const overlapEnd = Math.min(g.end, n.end);
      const overlapLen = overlapEnd - overlapStart;
      const minLen = Math.min(g.end - g.start, n.end - n.start);
      if (overlapLen <= 0 || overlapLen / minLen < 0.35) continue;

      // Check if neural span wraps gazetteer span with just a modifier (e.g. "bilateral pleural effusion")
      if (n.start <= g.start && n.end >= g.end && (n.end - n.start) > (g.end - g.start)) {
        const prefix = rawText.slice(n.start, g.start).trim();
        const suffix = rawText.slice(g.end, n.end).trim();
        const extraIsModifier =
          (!prefix || MODIFIER_ONLY_WORDS_RE.test(prefix)) &&
          (!suffix || MODIFIER_ONLY_WORDS_RE.test(suffix));

        if (!extraIsModifier) {
          // Longer clinical compound from neural NER (e.g. "subcarinal lymphadenopathy" over "lymphadenopathy")
          merged.start = n.start;
          merged.end = n.end;
          merged.text = rawText.slice(n.start, n.end);
          if (merged.canonical.toLowerCase() === g.text.toLowerCase()) {
            merged.canonical = merged.text.toLowerCase();
          }
        }
      }

      merged.source = 'gazetteer+ner';
      merged.confidence = +Math.max(merged.confidence, n.confidence, 0.95).toFixed(4);
    }
    fused.push(merged);
  }

  for (let j = 0; j < nerSpans.length; j++) {
    if (usedNer[j]) continue;
    const n = nerSpans[j];
    // Skip duplicate attribute-only modifiers if not part of 7 canonical types
    if (!CORE_ENTITY_TYPES.has(n.type) && n.type !== 'MEASUREMENT' && n.type !== 'DOSAGE' && n.type !== 'FREQUENCY') {
      continue;
    }
    // Check if an identical or containing core entity of the SAME type already exists
    const dup = fused.some(
      (f) => f.type === n.type && f.start <= n.start && f.end >= n.end
    );
    if (dup) continue;
    fused.push({
      ...n,
      attributes: {},
    });
  }

  fused.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start));
  return fused;
}

function collectMatches(re, str, offset = 0) {
  const out = [];
  re.lastIndex = 0;
  let m;
  while ((m = re.exec(str)) !== null) {
    out.push({
      text: m[0],
      value: m[1] || m[0],
      start: offset + m.index,
      end: offset + m.index + m[0].length,
    });
  }
  return out;
}

function overlapsAny(start, end, ranges) {
  for (let i = 0; i < ranges.length; i++) {
    if (start < ranges[i].end && end > ranges[i].start) return true;
  }
  return false;
}

function applyNegExAndContext(entities, clauses, rawText) {
  for (const clause of clauses) {
    const cText = clause.text;
    const cStart = clause.start;

    // Mask pseudo-negations ("no change", "no increase", etc.)
    const pseudoRanges = collectMatches(PSEUDO_NEGATION_RE, cText, cStart);

    const familyTriggers = collectMatches(FAMILY_PRE_RE, cText, cStart);
    const uncertainTriggers = collectMatches(UNCERTAIN_PRE_RE, cText, cStart);
    const negTriggers = collectMatches(NEGATED_PRE_RE, cText, cStart).filter(
      (t) => !overlapsAny(t.start, t.end, pseudoRanges)
    );
    const histTriggers = collectMatches(HISTORICAL_PRE_RE, cText, cStart).filter(
      (t) => !overlapsAny(t.start, t.end, familyTriggers)
    );
    const resetTriggers = collectMatches(AFFIRMATIVE_RESET_RE, cText, cStart);
    const clauseEntities = entities.filter((e) => e.start >= cStart && e.end <= clause.end);
    // Exclude bare post-entity "allergy"/"allergies" (e.g. "Penicillin allergy, Metformin 500 mg")
    // from acting as forward pre-allergy triggers for subsequent medications in the same clause.
    const allergyTriggers = collectMatches(ALLERGY_CONTEXT_RE, cText, cStart).filter((t) => {
      if (!/^allerg(?:y|ies)$/i.test(t.text.trim())) return true;
      const followsEntity = clauseEntities.some(
        (prev) =>
          (prev.type === 'TREATMENT' || prev.type === 'PROBLEM') &&
          prev.end <= t.start &&
          /^\s*$/.test(rawText.slice(prev.end, t.start))
      );
      return !followsEntity;
    });
    for (const ent of clauseEntities) {
      let assertion = 'AFFIRMED';
      let subject = 'PATIENT';

      // Find nearest triggers strictly before entity.start in this clause
      const preFamily = familyTriggers.filter((t) => t.end <= ent.start).pop();
      const preUncertain = uncertainTriggers.filter((t) => t.end <= ent.start).pop();
      const preNeg = negTriggers.filter((t) => t.end <= ent.start).pop();
      const preHist = histTriggers.filter((t) => t.end <= ent.start).pop();

      // Determine which pre-trigger is closest, respecting affirmative resetters
      const candidates = [];
      const notReset = (trig) => {
        if (!trig) return false;
        // Family triggers like "Father had ..." include "had" inside the trigger itself; only check resetters strictly AFTER trig.end
        return !resetTriggers.some((r) => r.start >= trig.end && r.end <= ent.start);
      };

      if (notReset(preNeg)) candidates.push({ kind: 'NEGATED', pos: preNeg.end, trig: preNeg });
      if (notReset(preUncertain)) candidates.push({ kind: 'UNCERTAIN', pos: preUncertain.end, trig: preUncertain });
      if (notReset(preHist)) candidates.push({ kind: 'HISTORICAL', pos: preHist.end, trig: preHist });
      if (notReset(preFamily)) candidates.push({ kind: 'FAMILY', pos: preFamily.end, trig: preFamily });

      if (candidates.length > 0) {
        candidates.sort((a, b) => b.pos - a.pos);
        const top = candidates[0];

        // Family vs Historical precedence: when preFamily precedes preHist in the same clause
        // with no affirmative resetter between them (e.g. "Father has history of diabetes mellitus."),
        // classify as FAMILY / subject=FAMILY rather than HISTORICAL / PATIENT.
        const familyPrecededHist =
          top.kind === 'HISTORICAL' &&
          notReset(preFamily) &&
          preFamily.end <= top.trig.start &&
          !resetTriggers.some((r) => r.start >= preFamily.end && r.end <= top.trig.start);

        const isNegImmediatelyBefore = (trig) => {
          if (
            !preNeg ||
            !trig ||
            preNeg.end > trig.start ||
            trig.start - preNeg.end > 32 ||
            resetTriggers.some((r) => r.start >= preNeg.end && r.end <= trig.start)
          ) {
            return false;
          }
          const betweenNegAndHist = rawText.slice(preNeg.end, trig.start);
          const betweenWords = betweenNegAndHist.trim() ? betweenNegAndHist.trim().split(/\s+/) : [];
          const hasEntityBetween = clauseEntities.some(
            (e) => e.start >= preNeg.end && e.end <= trig.start
          );
          return !/[,.;:!?]/.test(betweenNegAndHist) && betweenWords.length <= 3 && !hasEntityBetween;
        };

        // Negation before "family history of" or "history of" (e.g. "No significant family history of X",
        // "No history of X", "Denies any history of X", "Father has no history of X", "No paternal history of X")
        let isNegatedPrefixedHistory = false;
        if (top.kind === 'FAMILY' || top.kind === 'HISTORICAL') {
          if (isNegImmediatelyBefore(top.trig)) {
            isNegatedPrefixedHistory = true;
          } else if (familyPrecededHist && isNegImmediatelyBefore(preFamily)) {
            isNegatedPrefixedHistory = true;
          }
        }

        if (isNegatedPrefixedHistory) {
          assertion = 'NEGATED';
          if (top.kind === 'FAMILY' || familyPrecededHist) subject = 'FAMILY';
        } else if (top.kind === 'FAMILY' || familyPrecededHist) {
          assertion = 'FAMILY';
          subject = 'FAMILY';
        } else {
          assertion = top.kind;
        }
      }

      // Check post-entity triggers within the remainder of the clause (if still AFFIRMED)
      if (assertion === 'AFFIRMED') {
        const afterEnd = Math.min(clause.end, ent.end + 48);
        const afterSlice = rawText.slice(ent.end, afterEnd);
        if (POST_UNCERTAIN_RE.test(afterSlice)) {
          assertion = 'UNCERTAIN';
        } else if (POST_NEGATION_RE.test(afterSlice)) {
          assertion = 'NEGATED';
        } else if (POST_HISTORICAL_RE.test(afterSlice)) {
          assertion = 'HISTORICAL';
        }
      }

      // Allergy Context Guard (both pre-entity trigger with stopper & post-entity lookahead within clause)
      if (ent.type === 'TREATMENT' || ent.type === 'PROBLEM') {
        let isAllergyCtx = false;
        const preAllergy = allergyTriggers.filter((t) => t.end <= ent.start).pop();
        if (preAllergy) {
          const between = rawText.slice(preAllergy.end, ent.start);
          if (!ALLERGY_STOPPER_RE.test(between)) {
            isAllergyCtx = true;
          }
        }
        if (!isAllergyCtx) {
          const afterClauseSlice = rawText.slice(ent.end, clause.end);
          if (POST_ALLERGY_CONTEXT_RE.test(afterClauseSlice)) {
            isAllergyCtx = true;
          }
        }
        if (isAllergyCtx) {
          ent.attributes = ent.attributes || {};
          ent.attributes.allergyContext = true;
        }
      }

      ent.assertion = assertion;
      ent.subject = subject;
    }
  }
}

function linkAttributesToEntities(entities, clauses, rawText, findings) {
  for (const clause of clauses) {
    const cText = clause.text;
    const cStart = clause.start;
    const clauseEntities = entities.filter((e) => e.start >= cStart && e.end <= clause.end);
    if (clauseEntities.length === 0) continue;

    const lateralities = collectMatches(LATERALITY_RE, cText, cStart);
    const severities = collectMatches(SEVERITY_RE, cText, cStart);
    const measurements = collectMatches(MEASUREMENT_RE, cText, cStart);
    const strengths = collectMatches(STRENGTH_RE, cText, cStart);
    const doses = collectMatches(DOSE_RE, cText, cStart);
    const frequencies = collectMatches(FREQUENCY_RE, cText, cStart);
    const durations = collectMatches(DURATION_RE, cText, cStart);
    const timings = collectMatches(TIMING_RE, cText, cStart);

    const anatomyEntities = clauseEntities.filter((e) => e.type === 'ANATOMY');
    const spinalFindings = findings.filter(
      (f) => f.type === 'SPINAL_LEVEL' && f.start >= cStart && f.end <= clause.end
    );

    const problems = clauseEntities.filter((e) => e.type === 'PROBLEM' || e.type === 'ANATOMY');
    const treatments = clauseEntities.filter((e) => e.type === 'TREATMENT');

    for (let i = 0; i < problems.length; i++) {
      const ent = problems[i];
      const prevEnd = i > 0 ? problems[i - 1].end : cStart;
      const nextStart = i + 1 < problems.length ? problems[i + 1].start : clause.end;

      const lat = lateralities.find(
        (m) =>
          (m.end <= ent.start && m.start >= Math.max(prevEnd, ent.start - 40)) ||
          (m.start >= ent.end && m.end <= Math.min(nextStart, ent.end + 28))
      );
      if (lat) ent.attributes.laterality = lat.value.toLowerCase();

      const sev = severities.find(
        (m) =>
          (m.end <= ent.start && m.start >= Math.max(prevEnd, ent.start - 35)) ||
          (m.start >= ent.end && m.end <= Math.min(nextStart, ent.end + 24))
      );
      if (sev) ent.attributes.severity = sev.value.toLowerCase();

      const meas = measurements.find(
        (m) =>
          (m.end <= ent.start && m.start >= Math.max(prevEnd, ent.start - 35)) ||
          (m.start >= ent.end && m.end <= Math.min(nextStart, ent.end + 45))
      );
      if (meas) ent.attributes.measurement = meas.value.replace(/\s+/g, ' ').trim();

      if (ent.type === 'PROBLEM') {
        const anat = anatomyEntities.find(
          (a) =>
            (a.end <= ent.start && ent.start - a.end <= 30) ||
            (a.start >= ent.end && a.start - ent.end <= 35)
        );
        if (anat) {
          ent.attributes.anatomy = anat.canonical || anat.text;
          // Inherit laterality from anatomy if problem didn't get it directly (e.g. "effusion at right lung base")
          if (!ent.attributes.laterality && anat.attributes?.laterality) {
            ent.attributes.laterality = anat.attributes.laterality;
          }
        } else {
          const sp = spinalFindings.find(
            (s) =>
              (s.end <= ent.start && ent.start - s.end <= 16) ||
              (s.start >= ent.end && s.start - ent.end <= 20)
          );
          if (sp) ent.attributes.anatomy = sp.value;
        }
      }
    }

    for (let i = 0; i < treatments.length; i++) {
      const ent = treatments[i];
      if (ent.attributes?.allergyContext) continue;
      const nextTreatStart = i + 1 < treatments.length ? treatments[i + 1].start : clause.end;
      const windowEnd = Math.min(nextTreatStart, ent.end + 90);

      // Check inside entity text first (e.g. "Dolo 650mg Tablet") or immediately following entity
      const postStr = strengths.find((m) => m.start >= ent.start && m.end <= windowEnd);
      if (postStr) {
        ent.attributes.strength = postStr.value.replace(/\s+/g, ' ').trim();
      } else {
        // Check trailing number inside brand name like "Dolo 650" followed by "mg"
        const trailingNum = rawText.slice(ent.start, Math.min(windowEnd, ent.end + 10)).match(/\b(\d{2,4}\s*(?:mg|mcg|ml|gm|iu))\b/i);
        if (trailingNum) {
          ent.attributes.strength = trailingNum[1].replace(/\s+/g, ' ').trim();
        }
      }

      const dose = doses.find((m) => m.start >= ent.end && m.end <= windowEnd);
      if (dose) ent.attributes.dose = dose.value.replace(/\s+/g, ' ').trim();

      const freq = frequencies.find((m) => m.start >= ent.end && m.end <= windowEnd);
      if (freq) ent.attributes.frequency = freq.value.replace(/\s+/g, ' ').trim();

      const dur = durations.find((m) => m.start >= ent.end && m.end <= windowEnd);
      if (dur) ent.attributes.duration = dur.value.replace(/\s+/g, ' ').trim();

      const tim = timings.find((m) => m.start >= ent.end && m.end <= windowEnd);
      if (tim) ent.attributes.timing = tim.value.replace(/\s+/g, ' ').trim();
    }
  }
}

function extractStructuredVitalsAndFindings(rawText, clauses) {
  const vitals = {};
  const findings = [];

  // Vitals
  const bpMatch =
    rawText.match(/\b(?:blood\s+pressure|b\.?\s*p\.?)\s*(?:[:=\-]|is|of|at|was)?\s*(\d{2,3})\s*[/\\-]\s*(\d{2,3})(?:\s*mm\s*hg)?\b/i) ||
    rawText.match(/\b(\d{2,3})\s*\/\s*(\d{2,3})\s*mm\s*hg\b/i);
  if (bpMatch) {
    const sys = parseInt(bpMatch[1], 10);
    const dia = parseInt(bpMatch[2], 10);
    if (sys >= 50 && sys <= 300 && dia >= 30 && dia <= 200) {
      vitals.bp = `${sys}/${dia}`;
      vitals.systolic = sys;
      vitals.diastolic = dia;
    }
  }

  const spo2Match = rawText.match(
    /\b(?:sp\s*o\s*2|s\.?\s*p\.?\s*o\.?\s*2|spo2|oxygen\s+sat(?:uration)?|o2\s+sat(?:uration)?)\s*(?:[:=\-]|is|of|at|was)?\s*(\d{2,3})\s*(?:%|percent)?\b/i
  );
  if (spo2Match) {
    const val = parseInt(spo2Match[1], 10);
    if (val >= 50 && val <= 100) {
      vitals.spo2 = `${val}%`;
    }
  }

  const tempMatch = rawText.match(
    /\b(?:temp(?:erature)?)\s*(?:[:=\-]|is|of|at|was)?\s*(\d{2,3}(?:\.\d{1,2})?)\s*(?:°?\s*([fc])|deg(?:rees?)?\s*([fc]))?\b/i
  );
  if (tempMatch) {
    const num = parseFloat(tempMatch[1]);
    if (num >= 30 && num <= 110) {
      const unit = (tempMatch[2] || tempMatch[3] || (num < 45 ? 'C' : 'F')).toUpperCase();
      vitals.temp = `${tempMatch[1]} ${unit}`;
    }
  }

  const hrMatch = rawText.match(
    /\b(?:heart\s+rate|h\.?\s*r\.?|pulse(?:\s+rate)?|p\.?\s*r\.?)\s*(?:[:=\-]|is|of|at|was)?\s*(\d{2,3})\s*(?:bpm|\/min|beats\/min)?\b/i
  );
  if (hrMatch) {
    const val = parseInt(hrMatch[1], 10);
    if (val >= 30 && val <= 240) {
      vitals.hr = `${val} bpm`;
    }
  }

  const rrMatch = rawText.match(
    /\b(?:respiratory\s+rate|resp(?:iration)?\s+rate|r\.?\s*r\.?)\s*(?:[:=\-]|is|of|at|was)?\s*(\d{1,2})\s*(?:\/min|rpm|breaths\/min)?\b/i
  );
  if (rrMatch) {
    const val = parseInt(rrMatch[1], 10);
    if (val >= 6 && val <= 60) {
      vitals.rr = `${val} /min`;
    }
  }

  // Structured Clinical Findings (PI-RADS, BI-RADS, Spinal Levels, OBG Parity)
  const findClauseAssertion = (pos) => {
    const cl = clauses.find((c) => pos >= c.start && pos <= c.end);
    if (!cl) return 'AFFIRMED';
    const pre = rawText.slice(cl.start, pos);
    if (/\b(?:no|without|absent|negative\s+for)\b/i.test(pre) && !PSEUDO_NEGATION_TEST_RE.test(pre)) {
      return 'NEGATED';
    }
    return 'AFFIRMED';
  };

  const piradsRe = /\bPI[\s-]?RADS\s*(?:score\s*(?:of|:)?\s*|category\s*)?([1-5])\b/gi;
  let m;
  while ((m = piradsRe.exec(rawText)) !== null) {
    findings.push({
      type: 'PI-RADS',
      category: 'RADS',
      value: m[1],
      text: m[0],
      start: m.index,
      end: m.index + m[0].length,
      assertion: findClauseAssertion(m.index),
    });
  }

  const biradsRe = /\bBI[\s-]?RADS\s*(?:score\s*(?:of|:)?\s*|category\s*)?([0-6][abc]?)\b/gi;
  while ((m = biradsRe.exec(rawText)) !== null) {
    findings.push({
      type: 'BI-RADS',
      category: 'RADS',
      value: m[1].toUpperCase(),
      text: m[0],
      start: m.index,
      end: m.index + m[0].length,
      assertion: findClauseAssertion(m.index),
    });
  }

  const spinalRe = /\b(?:C[1-7]|T(?:1[0-2]|[1-9])|L[1-5]|S1)(?:\s*[-/–]\s*(?:C[1-7]|T(?:1[0-2]|[1-9])|L[1-5]|S1))?\b/g;
  while ((m = spinalRe.exec(rawText)) !== null) {
    // For single levels like "T1" or "S1", require spinal/disc/level context or range hyphen to avoid false matches
    const isRange = /[-/–]/.test(m[0]);
    if (!isRange) {
      const ctxSlice = rawText.slice(Math.max(0, m.index - 24), Math.min(rawText.length, m.index + m[0].length + 24));
      if (!/\b(?:disc|spine|vertebra|level|radiculopathy|stenosis|herniation|desiccation|prolapse|bulge|fracture|spondyl)\b/i.test(ctxSlice)) {
        continue;
      }
    }
    findings.push({
      type: 'SPINAL_LEVEL',
      category: 'ANATOMY',
      value: m[0].replace(/\s+/g, ''),
      text: m[0],
      start: m.index,
      end: m.index + m[0].length,
      assertion: 'AFFIRMED',
    });
  }

  const obgParityRe = /\bG\s*(\d+)\s*P\s*(\d+)(?:\s*L\s*(\d+))?(?:\s*A\s*(\d+))?\b/gi;
  while ((m = obgParityRe.exec(rawText)) !== null) {
    const val = `G${m[1]}P${m[2]}${m[3] !== undefined ? `L${m[3]}` : ''}${m[4] !== undefined ? `A${m[4]}` : ''}`;
    findings.push({
      type: 'OBG_PARITY',
      category: 'OBSTETRIC',
      value: val,
      text: m[0],
      start: m.index,
      end: m.index + m[0].length,
      assertion: 'AFFIRMED',
    });
  }

  findings.sort((a, b) => a.start - b.start);
  return { vitals, findings };
}

/**
 * Extracts structured clinical entities, NegEx/ConText assertions, allergy guards,
 * bound attributes, vitals, and structured radiology/OBG regex findings in < 1 ms.
 */
export function extractClinicalEntities(
  text,
  { gazetteer = undefined, neuralSpans = [], semanticLinker = null } = {}
) {
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const rawText = String(text ?? '');

  if (!rawText.trim()) {
    return { entities: [], vitals: {}, findings: [], latencyMs: 0 };
  }

  // Layer 1: Clinical Gazetteer
  let gazSpans = [];
  if (gazetteer !== false) {
    const activeGaz = gazetteer || getDefaultGazetteer();
    gazSpans = scanClinicalGazetteer(rawText, activeGaz);
  }

  // Layer 2: Normalize Neural NER spans and fuse with Layer 1
  const nerSpans = normalizeNeuralSpans(neuralSpans, rawText);
  const fused = fuseGazetteerAndNeuralSpans(gazSpans, nerSpans, rawText);

  // Layer 3: Clause splitting, NegEx/ConText, Allergy Context Guard, Structured Regex Fusion, Attribute Linking
  const clauses = splitClausesWithOffsets(rawText);
  const { vitals, findings } = extractStructuredVitalsAndFindings(rawText, clauses);

  applyNegExAndContext(fused, clauses, rawText);
  linkAttributesToEntities(fused, clauses, rawText, findings);

  const entities = fused.map((ent, idx) => ({
    id: `ent-${idx + 1}`,
    text: ent.text,
    canonical: ent.canonical,
    type: ent.type,
    start: ent.start,
    end: ent.end,
    assertion: ent.assertion || 'AFFIRMED',
    subject: ent.subject || 'PATIENT',
    confidence: ent.confidence,
    source: ent.source,
    ...(ent.code ? { code: ent.code } : {}),
    ...(ent.codeSystem ? { codeSystem: ent.codeSystem } : {}),
    attributes: ent.attributes || {},
    linkedCode: ent.linkedCode ?? null,
  }));

  if (typeof semanticLinker === 'function') {
    try {
      semanticLinker(entities);
    } catch {
      // Non-fatal optional sync hook
    }
  }

  const latencyMs = +((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0).toFixed(2);
  return {
    entities,
    vitals,
    findings,
    latencyMs,
  };
}
