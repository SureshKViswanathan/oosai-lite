/**
 * Clinical Dictation `remove` Command Engine
 * Applies spoken remove/delete/cancel/scratch instructions to parsed consultation data
 * BEFORE single-batch form auto-fill.
 *
 * Supports:
 * - Specific item removal across medications, investigations, complaints, diagnoses, allergies, history, advice, vitals
 * - Scoped removal: "remove medication paracetamol", "remove investigation chest x-ray", "remove diagnosis viral fever"
 * - Positional removal: "remove last medication", "remove last investigation", "remove last item", "remove that"
 * - Bulk removal: "remove all medications", "remove all investigations", "remove all allergies"
 * - Fuzzy/phonetic tolerance so "remove azithro" removes "Azithromycin 500mg"
 */

function norm(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\b(?:tablet|tablets|tab|capsule|capsules|cap|syrup|syp|injection|inj|test|lab|service|investigation|medication|medicine|drug|prescription|complaint|diagnosis|allergy|habit|referral|referred|doctor|dr|the|my|from|list)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function levenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return dp[m][n];
}

function similarity(query, candidate) {
  const q = norm(query);
  const c = norm(candidate);
  if (!q || !c) return 0;
  if (q === c) return 1;
  if (c.includes(q) || q.includes(c)) return 0.9;

  const qTokens = q.split(' ').filter(Boolean);
  const cTokens = c.split(' ').filter(Boolean);
  let matched = 0;
  for (const qt of qTokens) {
    for (const ct of cTokens) {
      if (ct === qt || ct.startsWith(qt) || qt.startsWith(ct)) {
        matched += 1;
        break;
      }
      const dist = levenshtein(qt, ct);
      if (qt.length >= 4 && dist <= Math.floor(qt.length / 3)) {
        matched += 0.85;
        break;
      }
    }
  }
  const tokenScore = matched / Math.max(qTokens.length, 1);
  const editScore = 1 - levenshtein(q, c) / Math.max(q.length, c.length, 1);
  return Math.max(tokenScore * 0.92, editScore);
}

const VITAL_ALIASES = {
  bp: ['bp', 'blood pressure'],
  temperature: ['temperature', 'temp', 'fever value'],
  pulse: ['pulse', 'heart rate', 'hr', 'pr'],
  spO2: ['spo2', 'oxygen', 'oxygen saturation', 'saturation'],
  respiratory: ['respiratory', 'respiratory rate', 'rr'],
  height: ['height'],
  weight: ['weight'],
  grbs: ['grbs', 'rbs', 'random blood sugar', 'blood sugar'],
  painScore: ['pain score', 'pain'],
  performanceScore: ['performance score', 'ecog'],
  mac: ['mac', 'mid arm circumference'],
};

const WOMEN_WELLNESS_ALIASES = {
  fetalHeartRateValue: ['fetal heart rate value', 'fhr value', 'fhr bpm'],
  fetalHeartRate: ['fetal heart rate', 'fhr'],
  fetalMovements: ['fetal movements', 'fetal movement'],
  previousPregnancy: ['previous pregnancy'],
  pregnancyStatus: ['pregnancy status', 'non pregnant', 'pregnant'],
  uterusPalpableCorrespondingWeeks: ['uterus palpable', 'uterus weeks', 'fundal height'],
  gravidaValue: ['gravida'],
  paraValue: ['para', 'parity'],
  livingValue: ['living'],
  abortionValue: ['abortion', 'abortions'],
  days: ['cycle days', 'menstrual days'],
  cycles: ['cycles', 'cycle'],
  bleeding: ['bleeding'],
};

function matchesVitalAlias(vitalKey, alias, lower) {
  if (vitalKey === 'painScore' && alias === 'pain') {
    // Only match bare "pain" (not clinical complaints like "chest pain", "back pain", "abdominal pain")
    return /^(?:the\s+|my\s+)?(?:vital\s+)?pain$/i.test(lower);
  }
  if (vitalKey === 'grbs' && alias === 'blood sugar') {
    // Never hijack laboratory blood sugar tests ("fasting blood sugar", "post prandial blood sugar")
    if (/\b(?:fasting|post\s*prandial|pp)\s+blood\s+sugar\b/i.test(lower)) return false;
  }
  return new RegExp(`\\b${alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(lower);
}

function detectScope(targetText) {
  const t = targetText.toLowerCase();
  if (/\b(?:on\s+drugs?|drug\s+history|current\s+medications?)\b/.test(t)) return 'drugHistory';
  if (/\b(?:co[\s-]?morbidit(?:y|ies))\b/.test(t)) return 'coMorbidities';
  if (/\b(?:personal\s+history)\b/.test(t)) return 'personalHistory';
  if (/\b(?:general\s+reports?|visit\s+note)\b/.test(t)) return 'generalReports';
  if (/\b(?:follow[\s-]?up\s+(?:investigations?|labs?|tests?))\b/.test(t)) return 'followUpInvestigations';
  if (/\b(?:medications?|medicines?|drugs?|prescriptions?|tablets?|capsules?|syrups?)\b/.test(t)) return 'medications';
  if (/\b(?:investigations?|labs?|tests?|services?|scans?|x[\s-]?rays?)\b/.test(t)) return 'investigations';
  if (/\b(?:complaints?|symptoms?)\b/.test(t)) return 'complaints';
  if (/\b(?:diagnos(?:is|es))\b/.test(t)) return 'diagnoses';
  if (/\b(?:allerg(?:y|ies))\b/.test(t)) return 'allergies';
  if (/\b(?:clinical\s+history|past\s+history|medical\s+history)\b/.test(t)) return 'clinicalHistory';
  if (/\b(?:family\s+history)\b/.test(t)) return 'familyHistory';
  if (/\b(?:habits?)\b/.test(t)) return 'habits';
  if (/\b(?:women(?:'s)?\s+wellness|obstetric(?:s)?|obg)\b/.test(t)) return 'womenWellness';
  if (/\b(?:referr(?:al|als|ed)(?:\s+to)?(?:\s+doctors?)?|doctors?)\b/.test(t)) return 'referredToDoctor';
  if (/\b(?:advice|instructions?)\b/.test(t)) return 'advice';
  if (/\b(?:follow[\s-]?up)\b/.test(t)) return 'followUp';
  if (/\b(?:vitals?)\b/.test(t)) return 'vitals';
  return null;
}

function getItemLabel(section, item) {
  if (typeof item === 'string') return item;
  return (
    item?.spokenName ||
    item?.productName ||
    item?.investigationName ||
    item?.habitName ||
    item?.name ||
    item?.diseaseName ||
    ''
  );
}

/**
 * Apply all remove directives cleanly to a parsed clinical consultation object.
 * Does not mutate the input object.
 */
export function applyRemoveCommands(parsed) {
  const cleaned = structuredClone(parsed);
  const sectionOrders = cleaned._sectionOrders || {};
  const appliedRemovals = [];
  const unmatchedRemovals = [];

  const directives = parsed.removeDirectives || [];
  if (directives.length === 0) {
    delete cleaned._sectionOrders;
    return { cleanedData: cleaned, appliedRemovals, unmatchedRemovals };
  }

  const isBeforeDirective = (sec, idx, dirOrder) => {
    if (typeof dirOrder !== 'number') return true;
    const arr = sectionOrders[sec];
    if (!Array.isArray(arr) || idx >= arr.length) return true;
    return arr[idx] < dirOrder;
  };

  const spliceItem = (sec, idx) => {
    const [removed] = cleaned[sec].splice(idx, 1);
    if (Array.isArray(sectionOrders[sec]) && idx < sectionOrders[sec].length) {
      sectionOrders[sec].splice(idx, 1);
    }
    return removed;
  };

  const isVitalBeforeDirective = (vitalKey, dirOrder) => {
    if (typeof dirOrder !== 'number') return true;
    const o = sectionOrders.vitals?.[vitalKey];
    return typeof o === 'number' ? o < dirOrder : true;
  };

  const isWomenFieldBeforeDirective = (fieldKey, dirOrder) => {
    if (typeof dirOrder !== 'number') return true;
    const o = sectionOrders.womenWellness?.[fieldKey];
    return typeof o === 'number' ? o < dirOrder : true;
  };

  for (const directive of directives) {
    const rawTarget = String(directive.target || '').trim();
    if (!rawTarget) continue;
    const dirOrder = directive.order;

    // Support compound remove targets like "remove Azithromycin and Chest X-ray"
    const subTargets = rawTarget
      .split(/\s*(?:,\s*|\s+and\s+)\s*/i)
      .map((x) => x.replace(/^(?:remove|delete|cancel|scratch|omit|drop)\s+/i, '').trim())
      .filter(Boolean);

    for (const target of subTargets) {
      const lower = target.toLowerCase();
      const scope = detectScope(lower);

      // 1. Bulk removal ("all medications", "all investigations", "women wellness", etc.) — ONLY items dictated BEFORE this remove!
      if (/\ball\b/.test(lower) || (scope === 'womenWellness' && /^(?:women(?:'s)?\s+wellness|obstetric(?:s)?|obg)$/.test(lower))) {
        if (scope === 'vitals') {
          const keysToRemove = Object.keys(cleaned.vitals).filter((k) => isVitalBeforeDirective(k, dirOrder));
          for (const k of keysToRemove) {
            delete cleaned.vitals[k];
            if (sectionOrders.vitals) delete sectionOrders.vitals[k];
          }
          appliedRemovals.push({ directive: directive.raw, section: 'vitals', removed: `${keysToRemove.length} vitals` });
          continue;
        }
        if (scope === 'womenWellness' && cleaned.womenWellness) {
          const keysToRemove = Object.keys(cleaned.womenWellness).filter((k) => isWomenFieldBeforeDirective(k, dirOrder));
          for (const k of keysToRemove) {
            delete cleaned.womenWellness[k];
            if (sectionOrders.womenWellness) delete sectionOrders.womenWellness[k];
          }
          appliedRemovals.push({
            directive: directive.raw,
            section: 'womenWellness',
            removed: `${keysToRemove.length} women wellness fields`,
          });
          continue;
        }
        if (scope && Array.isArray(cleaned[scope])) {
          const removedLabels = [];
          const keptItems = [];
          const keptOrders = [];
          cleaned[scope].forEach((it, idx) => {
            if (isBeforeDirective(scope, idx, dirOrder)) {
              removedLabels.push(getItemLabel(scope, it));
            } else {
              keptItems.push(it);
              if (Array.isArray(sectionOrders[scope])) keptOrders.push(sectionOrders[scope][idx]);
            }
          });
          cleaned[scope] = keptItems;
          if (Array.isArray(sectionOrders[scope])) sectionOrders[scope] = keptOrders;
          appliedRemovals.push({ directive: directive.raw, section: scope, removed: removedLabels });
          continue;
        }
      }

      // 2. Follow-up removal (only if dictated before this remove)
      if (scope === 'followUp' && cleaned.followUp) {
        const fuOrder = sectionOrders.followUp;
        if (typeof dirOrder !== 'number' || typeof fuOrder !== 'number' || fuOrder < dirOrder) {
          const old = cleaned.followUp;
          cleaned.followUp = null;
          sectionOrders.followUp = null;
          appliedRemovals.push({ directive: directive.raw, section: 'followUp', removed: old.label || old.shorthand });
          continue;
        }
      }

      // 3. Positional removal ("last medication", "last investigation", "last item", "that")
      //    Strictly targets the LAST item dictated BEFORE this remove directive!
      //    Exclude named clinical fields containing "previous" (e.g. "previous pregnancy").
      const isNamedPreviousField = /\bprevious\s+(?:pregnanc(?:y|ies)|history|surgery|delivery)\b/i.test(lower);
      if (!isNamedPreviousField && /\b(?:last|previous|that|it)\b/.test(lower)) {
        if (scope && Array.isArray(cleaned[scope]) && cleaned[scope].length > 0) {
          let targetIdx = -1;
          for (let idx = cleaned[scope].length - 1; idx >= 0; idx--) {
            if (isBeforeDirective(scope, idx, dirOrder)) {
              targetIdx = idx;
              break;
            }
          }
          if (targetIdx >= 0) {
            const popped = spliceItem(scope, targetIdx);
            appliedRemovals.push({
              directive: directive.raw,
              section: scope,
              removed: getItemLabel(scope, popped),
            });
            continue;
          }
        }

        // Remove the most recently dictated item before this remove directive from timeline
        const priorEvents = (parsed.timeline || []).filter(
          (e) => e.order < dirOrder && e.section !== 'remove'
        );
        let removedSomething = false;
        for (let i = priorEvents.length - 1; i >= 0; i--) {
          const ev = priorEvents[i];
          if (ev.section === 'vitals' && cleaned.vitals[ev.key] !== undefined && isVitalBeforeDirective(ev.key, dirOrder)) {
            const val = cleaned.vitals[ev.key];
            delete cleaned.vitals[ev.key];
            if (sectionOrders.vitals) delete sectionOrders.vitals[ev.key];
            appliedRemovals.push({ directive: directive.raw, section: 'vitals', removed: `${ev.key}: ${val}` });
            removedSomething = true;
            break;
          }
          if (
            ev.section === 'womenWellness' &&
            cleaned.womenWellness?.[ev.key] !== undefined &&
            isWomenFieldBeforeDirective(ev.key, dirOrder)
          ) {
            const val = cleaned.womenWellness[ev.key];
            delete cleaned.womenWellness[ev.key];
            if (sectionOrders.womenWellness) delete sectionOrders.womenWellness[ev.key];
            appliedRemovals.push({ directive: directive.raw, section: 'womenWellness', removed: `${ev.key}: ${val}` });
            removedSomething = true;
            break;
          }
          if (Array.isArray(cleaned[ev.section]) && cleaned[ev.section].length > 0) {
            let targetIdx = -1;
            for (let idx = cleaned[ev.section].length - 1; idx >= 0; idx--) {
              if (isBeforeDirective(ev.section, idx, dirOrder)) {
                targetIdx = idx;
                break;
              }
            }
            if (targetIdx >= 0) {
              const popped = spliceItem(ev.section, targetIdx);
              appliedRemovals.push({
                directive: directive.raw,
                section: ev.section,
                removed: getItemLabel(ev.section, popped),
              });
              removedSomething = true;
              break;
            }
          }
        }
        if (removedSomething) continue;
      }

      // 4. Specific vital removal ("remove blood pressure", "remove temperature") — word-boundary & scope safe!
      let vitalRemoved = false;
      if (scope === null || scope === 'vitals') {
        for (const [vitalKey, aliases] of Object.entries(VITAL_ALIASES)) {
          const matchedAlias = aliases.some((a) => matchesVitalAlias(vitalKey, a, lower));
          if (cleaned.vitals[vitalKey] !== undefined && matchedAlias && isVitalBeforeDirective(vitalKey, dirOrder)) {
            const oldVal = cleaned.vitals[vitalKey];
            delete cleaned.vitals[vitalKey];
            if (sectionOrders.vitals) delete sectionOrders.vitals[vitalKey];
            if (vitalKey === 'height' || vitalKey === 'weight') {
              delete cleaned.vitals.bmi;
            }
            appliedRemovals.push({ directive: directive.raw, section: 'vitals', removed: `${vitalKey}: ${oldVal}` });
            vitalRemoved = true;
            break;
          }
        }
      }
      if (vitalRemoved) continue;

      // 4b. Specific Women Wellness field removal ("remove fetal heart rate value", "remove previous pregnancy", etc.)
      let wwRemoved = false;
      if ((scope === null || scope === 'womenWellness') && cleaned.womenWellness && Object.keys(cleaned.womenWellness).length > 0) {
        let bestWw = null;
        for (const [wwKey, aliases] of Object.entries(WOMEN_WELLNESS_ALIASES)) {
          if (cleaned.womenWellness[wwKey] === undefined || !isWomenFieldBeforeDirective(wwKey, dirOrder)) continue;
          for (const a of aliases) {
            if (new RegExp(`\\b${a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(lower)) {
              if (!bestWw || a.length > bestWw.aliasLen) {
                bestWw = { wwKey, aliasLen: a.length };
              }
            }
          }
        }
        if (bestWw) {
          const { wwKey } = bestWw;
          const oldVal = cleaned.womenWellness[wwKey];
          delete cleaned.womenWellness[wwKey];
          if (sectionOrders.womenWellness) delete sectionOrders.womenWellness[wwKey];
          if (wwKey === 'fetalHeartRate') {
            delete cleaned.womenWellness.fetalHeartRateValue;
            if (sectionOrders.womenWellness) delete sectionOrders.womenWellness.fetalHeartRateValue;
          }
          appliedRemovals.push({ directive: directive.raw, section: 'womenWellness', removed: `${wwKey}: ${oldVal}` });
          wwRemoved = true;
        }
      }
      if (wwRemoved) continue;

      // 5. Fuzzy item removal across scoped section or all list sections (strictly respecting temporal order!)
      // NOTE: if scope was inferred from a dosage form like "Tab. Meto" and cleaned.medications is empty while drugHistory has items, also search drugHistory!
      let candidateSections = scope && Array.isArray(cleaned[scope])
        ? [scope]
        : [
            'medications',
            'investigations',
            'followUpInvestigations',
            'complaints',
            'diagnoses',
            'allergies',
            'drugHistory',
            'habits',
            'referredToDoctor',
            'clinicalHistory',
            'coMorbidities',
            'personalHistory',
            'familyHistory',
            'advice',
            'generalExamination',
          ];
      if (scope === 'medications' && (cleaned.medications || []).length === 0 && (cleaned.drugHistory || []).length > 0) {
        candidateSections = ['drugHistory', 'medications'];
      }

      let best = { score: 0, section: null, index: -1, label: '' };
      for (const sec of candidateSections) {
        const list = cleaned[sec] || [];
        list.forEach((item, idx) => {
          if (!isBeforeDirective(sec, idx, dirOrder)) return;
          const label = getItemLabel(sec, item);
          const sc = similarity(target, label);
          if (sc > best.score) {
            best = { score: sc, section: sec, index: idx, label };
          }
        });
      }

      if (best.score >= 0.58 && best.section && best.index >= 0) {
        spliceItem(best.section, best.index);
        appliedRemovals.push({
          directive: directive.raw,
          section: best.section,
          removed: best.label,
          confidence: +best.score.toFixed(2),
        });
      } else {
        unmatchedRemovals.push({
          directive: directive.raw,
          target,
          reason: 'No matching dictated item found to remove',
        });
      }
    }
  }

  delete cleaned._sectionOrders;
  return { cleanedData: cleaned, appliedRemovals, unmatchedRemovals };
}
