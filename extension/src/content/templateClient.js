/**
 * Browser-side Voice Templates & Dot-Macro Client Adapter.
 *
 * - Delegates template matching & dot-macro resolution to `shared/voiceTemplates.js`
 *   when available (bundled post-merge), with a complete 10-template Indian OPD/Radiology
 *   fallback pre-merge.
 * - Merges roaming Doctor Profile templates synced via `GET_VOICE_TEMPLATES` on top of
 *   department defaults (personal overrides department/default on matching macro or trigger).
 */

export const DEFAULT_OPD_VOICE_TEMPLATES = Object.freeze([
  {
    id: 'builtin-chest',
    macro: '.chest',
    trigger: 'normal chest',
    title: 'Normal Chest Exam',
    specialty: 'pulmonology',
    scope: 'department',
    text: 'Chest clear bilaterally, normal vesicular breath sounds, no rhonchi or crepitations.',
  },
  {
    id: 'builtin-cvs',
    macro: '.cvs',
    trigger: 'normal cvs',
    title: 'Normal Cardiovascular Exam',
    specialty: 'cardiology',
    scope: 'department',
    text: 'S1, S2 normal, no murmurs, no gallop, regular rate and rhythm.',
  },
  {
    id: 'builtin-abdomen',
    macro: '.abdomen',
    trigger: 'normal abdomen',
    title: 'Normal Abdomen Exam',
    specialty: 'gastroenterology',
    scope: 'department',
    text: 'Abdomen soft, non-tender, non-distended, no organomegaly, bowel sounds normal.',
  },
  {
    id: 'builtin-cns',
    macro: '.cns',
    trigger: 'normal cns',
    title: 'Normal CNS Exam',
    specialty: 'neurology',
    scope: 'department',
    text: 'Conscious, oriented to time, place, and person. No focal neurological deficit. Pupils equal and reactive to light.',
  },
  {
    id: 'builtin-asthma',
    macro: '.asthma',
    trigger: 'asthma plan',
    title: 'Asthma Follow-up Plan',
    specialty: 'pulmonology',
    scope: 'department',
    text: 'Advised spacer technique and inhaler compliance. Avoid dust, smoke, and cold triggers. Review in 2 weeks or earlier if breathlessness worsens.',
  },
  {
    id: 'builtin-uri',
    macro: '.uri',
    trigger: 'uri plan',
    title: 'URI Supportive Plan',
    specialty: 'general-medicine',
    scope: 'department',
    text: 'Advised warm saline gargles, steam inhalation, adequate hydration, and rest. Review if fever persists beyond 3 days or breathing difficulty develops.',
  },
  {
    id: 'builtin-htn',
    macro: '.htn',
    trigger: 'hypertension follow up',
    title: 'Hypertension Follow-up',
    specialty: 'cardiology',
    scope: 'department',
    text: 'Advised low-salt DASH diet, regular 30-minute brisk walking, home BP monitoring chart, and strict medication adherence. Review in 4 weeks.',
  },
  {
    id: 'builtin-dm',
    macro: '.dm',
    trigger: 'diabetes follow up',
    title: 'Diabetes Follow-up',
    specialty: 'endocrinology',
    scope: 'department',
    text: 'Advised diabetic diet, regular physical activity, foot care, and periodic FBS/PPBS/HbA1c monitoring. Review in 4 weeks with blood sugar log.',
  },
  {
    id: 'builtin-cxr',
    macro: '.cxr',
    trigger: 'normal chest xray',
    title: 'Normal Chest X-Ray',
    specialty: 'radiology',
    scope: 'department',
    text: 'Both lung fields are clear. Cardiomediastinal silhouette is normal. Costophrenic angles are clear. No focal consolidation, pleural effusion, or pneumothorax.',
  },
  {
    id: 'builtin-usgabd',
    macro: '.usgabd',
    trigger: 'normal usg abdomen',
    title: 'Normal USG Abdomen',
    specialty: 'radiology',
    scope: 'department',
    text: 'Liver normal in size and echotexture, no focal lesion. Gallbladder distended, no calculi. Pancreas, spleen, and both kidneys normal. No free fluid in peritoneal cavity.',
  },
]);

function normKey(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9.\s_-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeTemplateItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const trigger = String(raw.trigger ?? raw.triggerPhrase ?? raw.name ?? raw.title ?? '').trim();
  let macro = String(raw.macro ?? raw.dotMacro ?? '').trim().toLowerCase();
  if (macro && !macro.startsWith('.')) macro = `.${macro}`;
  const text = String(raw.text ?? raw.body ?? raw.content ?? '').trim();
  if (!text || (!trigger && !macro)) return null;
  const resolvedTrigger = trigger || macro.slice(1);
  return {
    id: raw.id ?? `tpl-${macro || normKey(resolvedTrigger)}`,
    macro,
    trigger: resolvedTrigger,
    title: String(raw.title ?? raw.name ?? resolvedTrigger).trim(),
    specialty: String(raw.specialty ?? raw.specialtyPack ?? '').trim(),
    scope: String(raw.scope || 'personal').trim(),
    text,
  };
}

let sharedTemplatesModPromise = null;
async function loadSharedVoiceTemplates() {
  if (!sharedTemplatesModPromise) {
    sharedTemplatesModPromise = (async () => {
      try {
        const mod = await import('../../../shared/voiceTemplates.js');
        if (mod && !mod.__OOSAI_OPTIONAL_STUB__) {
          return mod;
        }
      } catch {
        // Optional pre-merge fallback: `shared/voiceTemplates.js` not yet present.
      }
      return null;
    })();
  }
  return sharedTemplatesModPromise;
}

export function createTemplateClient({
  sendMessage = null,
  voiceTemplatesMod = null,
  initialTemplates = null,
} = {}) {
  let sharedMod = voiceTemplatesMod || null;
  let customTemplates = [];
  let mergedTemplates = [];

  function rebuildMerged() {
    const baseDefaults = Array.isArray(sharedMod?.DEFAULT_VOICE_TEMPLATES) && sharedMod.DEFAULT_VOICE_TEMPLATES.length
      ? sharedMod.DEFAULT_VOICE_TEMPLATES
      : DEFAULT_OPD_VOICE_TEMPLATES;

    if (typeof sharedMod?.mergeTemplates === 'function') {
      mergedTemplates = sharedMod.mergeTemplates(baseDefaults, customTemplates);
      return mergedTemplates;
    }

    const byMacro = new Map();
    const byTrigger = new Map();
    const ordered = [];

    const upsert = (raw) => {
      const item = normalizeTemplateItem(raw);
      if (!item) return;
      const mKey = item.macro ? item.macro.toLowerCase() : '';
      const tKey = normKey(item.trigger);
      let existingIdx = -1;
      if (mKey && byMacro.has(mKey)) existingIdx = byMacro.get(mKey);
      else if (tKey && byTrigger.has(tKey)) existingIdx = byTrigger.get(tKey);

      if (existingIdx >= 0) {
        ordered[existingIdx] = item;
        if (mKey) byMacro.set(mKey, existingIdx);
        if (tKey) byTrigger.set(tKey, existingIdx);
      } else {
        const idx = ordered.length;
        ordered.push(item);
        if (mKey) byMacro.set(mKey, idx);
        if (tKey) byTrigger.set(tKey, idx);
      }
    };

    for (const d of baseDefaults) upsert(d);
    for (const c of customTemplates) upsert(c);
    mergedTemplates = ordered;
    return mergedTemplates;
  }

  if (Array.isArray(initialTemplates)) {
    customTemplates = initialTemplates.map(normalizeTemplateItem).filter(Boolean);
  }
  rebuildMerged();

  async function init() {
    if (!sharedMod) {
      sharedMod = await loadSharedVoiceTemplates();
      rebuildMerged();
    }
    if (typeof sendMessage === 'function') {
      await sync();
    }
    return mergedTemplates;
  }

  function setTemplates(list) {
    customTemplates = Array.isArray(list) ? list.map(normalizeTemplateItem).filter(Boolean) : [];
    return rebuildMerged();
  }

  async function sync(profileId = '') {
    if (!sharedMod) {
      sharedMod = await loadSharedVoiceTemplates();
    }
    if (typeof sendMessage !== 'function') {
      return rebuildMerged();
    }
    try {
      const res = await sendMessage({
        type: 'GET_VOICE_TEMPLATES',
        ...(profileId ? { profileId } : {}),
      });
      if (res?.ok && Array.isArray(res.templates)) {
        return setTemplates(res.templates);
      }
    } catch {
      // Keep cached/default templates when offline.
    }
    return rebuildMerged();
  }

  function matchByName(rawName) {
    if (typeof sharedMod?.resolveVoiceTemplateByName === 'function') {
      const hit = sharedMod.resolveVoiceTemplateByName(rawName, mergedTemplates);
      if (hit && hit.text) return hit;
    }
    const cleaned = normKey(rawName)
      .replace(/^insert\s+/i, '')
      .replace(/\btemplate\b/gi, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!cleaned) return null;
    const dotForm = cleaned.startsWith('.') ? cleaned : `.${cleaned.replace(/\s+/g, '')}`;
    const noDot = cleaned.replace(/^\.+/, '');

    for (const tpl of mergedTemplates) {
      const m = String(tpl.macro || '').toLowerCase();
      const tr = normKey(tpl.trigger);
      const ti = normKey(tpl.title);
      if (
        (m && (m === cleaned || m === dotForm || m.slice(1) === noDot)) ||
        (tr && (tr === cleaned || tr === noDot)) ||
        (ti && (ti === cleaned || ti === noDot))
      ) {
        return tpl;
      }
    }
    return null;
  }

  function matchVoiceCommand(rawText) {
    const text = String(rawText || '').trim();
    if (!text) return null;
    if (typeof sharedMod?.matchVoiceTemplateCommand === 'function') {
      const hit = sharedMod.matchVoiceTemplateCommand(text, mergedTemplates);
      const resolvedText = hit?.text || hit?.template?.text || '';
      if (hit && hit.matched !== false && resolvedText) {
        const tpl = hit.template || null;
        return {
          template: tpl,
          id: hit.id ?? tpl?.id,
          macro: hit.macro || tpl?.macro || '',
          trigger: hit.trigger || tpl?.trigger || '',
          text: resolvedText,
          ...(hit.remainderBefore ? { remainderBefore: hit.remainderBefore } : {}),
          ...(hit.remainderAfter ? { remainderAfter: hit.remainderAfter } : {}),
        };
      }
    }
    const stripped = text.replace(/[.!?]+$/g, '').trim();
    // Patterns: "insert normal chest template", "insert template normal chest", "insert asthma plan", "normal chest template"
    let candidate = '';
    const m1 = /^(?:insert|expand|add)\s+(?:template\s+)?(.+?)(?:\s+template)?$/i.exec(stripped);
    if (m1) candidate = m1[1];
    else {
      const m2 = /^(.+?)\s+template$/i.exec(stripped);
      if (m2) candidate = m2[1];
    }
    if (!candidate) return null;
    const tpl = matchByName(candidate);
    if (!tpl) return null;
    return {
      template: tpl,
      id: tpl.id,
      macro: tpl.macro,
      trigger: tpl.trigger,
      text: tpl.text,
    };
  }

  function matchDotMacroAtCaret(textBeforeCaret) {
    const before = String(textBeforeCaret || '');
    if (!before) return null;
    if (typeof sharedMod?.matchDotMacroAtCaret === 'function') {
      const hit = sharedMod.matchDotMacroAtCaret(before, mergedTemplates);
      const resolvedText = hit?.text || hit?.template?.text || '';
      if (hit && hit.matched !== false && resolvedText) {
        const macro = hit.macro || hit.template?.macro || '';
        const startOffset = Number.isFinite(Number(hit.startIndex))
          ? Number(hit.startIndex)
          : Number.isFinite(Number(hit.startOffset))
            ? Number(hit.startOffset)
            : Math.max(0, before.length - macro.length);
        const macroLen = Number(hit.replaceLength ?? (macro ? macro.length : Math.max(0, before.length - startOffset)));
        return {
          macro,
          startOffset,
          replaceLength: macroLen,
          template: hit.template || null,
          text: resolvedText,
        };
      }
    }
    const m = /(?:^|[\s(\[{])(\.[a-z][a-z0-9_-]{1,24})$/i.exec(before);
    if (!m) return null;
    const macro = m[1].toLowerCase();
    const tpl = mergedTemplates.find((t) => String(t.macro || '').toLowerCase() === macro);
    if (!tpl) return null;
    return {
      macro: tpl.macro,
      startOffset: before.length - m[1].length,
      replaceLength: m[1].length,
      template: tpl,
      text: tpl.text,
    };
  }

  return {
    init,
    sync,
    setTemplates,
    getTemplates: () => [...mergedTemplates],
    getCustomTemplates: () => [...customTemplates],
    matchByName,
    matchVoiceCommand,
    matchDotMacroAtCaret,
  };
}
