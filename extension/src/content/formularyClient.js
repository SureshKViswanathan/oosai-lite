/**
 * Browser-side Indian Drug Formulary Client & Offline Matcher Adapter.
 *
 * - Caches the LAN-synced `/api/v1/formulary/pack` entries in IndexedDB (with memory fallback).
 * - Delegates fuzzy phonetic matching to `shared/formularyMatcher.js` (`createFormularyMatcher`)
 *   when present (bundled post-merge), and provides a lightweight LASA-safe fallback matcher
 *   for offline/pre-merge operation.
 * - 100% local in-browser execution: zero patient text ever leaves the browser.
 */

const IDB_NAME = 'oosai_formulary_idb_v2';
const IDB_STORE = 'packs';
const IDB_KEY = 'indian_formulary_pack';

const LASA_PAIRS = new Map();
for (const [a, b] of [
  ['prednisone', 'prednisolone'],
  ['metformin', 'metronidazole'],
  ['celexa', 'celebrex'],
  ['hydralazine', 'hydroxyzine'],
  ['vinblastine', 'vincristine'],
  ['chlorpromazine', 'chlorpropamide'],
  ['ephedrine', 'epinephrine'],
  ['dopamine', 'dobutamine'],
  ['clonidine', 'klonopin'],
  ['humalog', 'humulin'],
  ['lamictal', 'lamisil'],
  ['zyrtec', 'zyprexa'],
  ['hypertension', 'hypotension'],
  ['hyperkalemia', 'hypokalemia'],
  ['hyperglycemia', 'hypoglycemia'],
  ['hyperthyroidism', 'hypothyroidism'],
  ['ileum', 'ilium'],
  ['dysphagia', 'dysphasia'],
]) {
  if (!LASA_PAIRS.has(a)) LASA_PAIRS.set(a, new Set());
  if (!LASA_PAIRS.has(b)) LASA_PAIRS.set(b, new Set());
  LASA_PAIRS.get(a).add(b);
  LASA_PAIRS.get(b).add(a);
}

const CLINICAL_ANCHOR_RE =
  /\b(?:tab(?:let)?s?|cap(?:sule)?s?|syp|syrup|inj(?:ection)?|rotacap(?:s)?|inhaler|respule(?:s)?|nasal\s+spray|spray|drops?|oint(?:ment)?|cream|gel|susp(?:ension)?|powder|sachet|mdi|dpi|neb(?:ulizer)?|bd|od|tds|qid|hs|sos|stat|mg|mcg|ml|iu|puff(?:s)?)\b/i;

export const FALLBACK_INDIAN_FORMULARY = Object.freeze([
  { brand: 'Foracort', generic: 'Formoterol + Budesonide', form: 'Rotacaps / Inhaler', strengths: ['100', '200', '400'], specialty: 'pulmonology', lasaGroup: '', aliases: ['photocaut', 'photocart', 'foracart', 'foracord', 'foracot', 'four court', 'for court', 'foracourt'] },
  { brand: 'Asthalin', generic: 'Salbutamol', form: 'Inhaler / Respules', strengths: ['100mcg', '2mg', '4mg'], specialty: 'pulmonology', lasaGroup: '', aliases: ['astha lean', 'asthelin', 'asthaleen', 'astalin', 'asthalyn', 'asterlin'] },
  { brand: 'Montek LC', generic: 'Montelukast + Levocetirizine', form: 'Tablet', strengths: ['10mg/5mg'], specialty: 'pulmonology', lasaGroup: '', aliases: ['montec lc', 'monte lc', 'mon tech lc', 'montek else', 'montek elsi', 'montic lc'] },
  { brand: 'Flomist', generic: 'Fluticasone Propionate', form: 'Nasal Spray', strengths: ['50mcg'], specialty: 'ent', lasaGroup: '', aliases: ['flow mist', 'flomyst', 'flo mist', 'flomest'] },
  { brand: 'Budecort', generic: 'Budesonide', form: 'Respules / Inhaler', strengths: ['0.5mg', '100mcg', '200mcg'], specialty: 'pulmonology', lasaGroup: '', aliases: ['bude court', 'budacort', 'budecart', 'buda court'] },
  { brand: 'Duolin', generic: 'Ipratropium + Levosalbutamol', form: 'Respules / Inhaler', strengths: ['50mcg/20mcg'], specialty: 'pulmonology', lasaGroup: '', aliases: ['duo lean', 'duolen', 'do olin', 'duolyn'] },
  { brand: 'Levolin', generic: 'Levosalbutamol', form: 'Inhaler / Respules', strengths: ['50mcg', '0.63mg', '1.25mg'], specialty: 'pulmonology', lasaGroup: '', aliases: ['levo lean', 'levolyn', 'levalin'] },
  { brand: 'Seroflo', generic: 'Salmeterol + Fluticasone', form: 'Inhaler / Rotacaps', strengths: ['125', '250', '500'], specialty: 'pulmonology', lasaGroup: '', aliases: ['sero flow', 'seroflow', 'ceroflow'] },
  { brand: 'Deriphyllin', generic: 'Etofylline + Theophylline', form: 'Tablet / Retard', strengths: ['150', '300'], specialty: 'pulmonology', lasaGroup: '', aliases: ['derifilin', 'deriphylline', 'derry phyllin'] },
  { brand: 'Dolo', generic: 'Paracetamol', form: 'Tablet', strengths: ['500', '650'], specialty: 'general-medicine', lasaGroup: '', aliases: ['dollo', 'dollow'] },
  { brand: 'Pan-D', generic: 'Pantoprazole + Domperidone', form: 'Capsule', strengths: ['40mg/30mg'], specialty: 'gastroenterology', lasaGroup: '', aliases: ['pan d', 'pand', 'pan dee'] },
  { brand: 'Pantocid', generic: 'Pantoprazole', form: 'Tablet', strengths: ['40mg'], specialty: 'gastroenterology', lasaGroup: '', aliases: ['panto cid', 'pantosed', 'pantosid'] },
  { brand: 'Augmentin', generic: 'Amoxicillin + Clavulanic Acid', form: 'Tablet', strengths: ['375', '625', '1000'], specialty: 'general-medicine', lasaGroup: '', aliases: ['augment in', 'ogmentin', 'agumentin'] },
  { brand: 'Azithral', generic: 'Azithromycin', form: 'Tablet', strengths: ['250', '500'], specialty: 'general-medicine', lasaGroup: '', aliases: ['azitral', 'azithrol', 'azithrel'] },
  { brand: 'Telma', generic: 'Telmisartan', form: 'Tablet', strengths: ['20', '40', '80'], specialty: 'cardiology', lasaGroup: '', aliases: ['thelma', 'telmaa'] },
  { brand: 'Telma AM', generic: 'Telmisartan + Amlodipine', form: 'Tablet', strengths: ['40/5'], specialty: 'cardiology', lasaGroup: '', aliases: ['thelma am', 'telma a m'] },
  { brand: 'Ecosprin', generic: 'Aspirin', form: 'Tablet', strengths: ['75', '150'], specialty: 'cardiology', lasaGroup: '', aliases: ['eco sprin', 'ekosprin', 'ecospreen'] },
  { brand: 'Atorva', generic: 'Atorvastatin', form: 'Tablet', strengths: ['10', '20', '40'], specialty: 'cardiology', lasaGroup: '', aliases: ['atorvaa', 'atova'] },
  { brand: 'Glycomet GP1', generic: 'Glimepiride + Metformin', form: 'Tablet', strengths: ['1mg/500mg'], specialty: 'endocrinology', lasaGroup: '', aliases: ['glycomet gp 1', 'glycomet g p 1', 'glycomat gp1', 'glyco met gp1'] },
  { brand: 'Glycomet', generic: 'Metformin', form: 'Tablet', strengths: ['500', '850', '1000'], specialty: 'endocrinology', lasaGroup: '', aliases: ['glycomat', 'glyco met'] },
  { brand: 'Zerodol-SP', generic: 'Aceclofenac + Paracetamol + Serratiopeptidase', form: 'Tablet', strengths: ['100/325/15'], specialty: 'orthopedics', lasaGroup: '', aliases: ['zero doll sp', 'zerodol sp', 'zero dol sp'] },
  { brand: 'Shelcal', generic: 'Calcium + Vitamin D3', form: 'Tablet', strengths: ['500'], specialty: 'orthopedics', lasaGroup: '', aliases: ['shell cal', 'shelkal', 'shell call'] },
  { brand: 'Thyronorm', generic: 'Levothyroxine', form: 'Tablet', strengths: ['25mcg', '50mcg', '75mcg', '100mcg'], specialty: 'endocrinology', lasaGroup: '', aliases: ['thyro norm', 'tyronorm'] },
  { brand: 'Allegra', generic: 'Fexofenadine', form: 'Tablet', strengths: ['120', '180'], specialty: 'ent', lasaGroup: '', aliases: ['alegra', 'alligra'] },
  { brand: 'Mucinac', generic: 'Acetylcysteine', form: 'Effervescent Tablet', strengths: ['600'], specialty: 'pulmonology', lasaGroup: '', aliases: ['mucinak', 'muci nac'] },
]);

function normalizeToken(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isLasaCollision(aRaw, bRaw) {
  const a = normalizeToken(aRaw);
  const b = normalizeToken(bRaw);
  if (!a || !b || a === b) return false;
  if (LASA_PAIRS.get(a)?.has(b)) return true;
  const aToks = a.split(/[\s-]+/).filter(Boolean);
  const bToks = b.split(/[\s-]+/).filter(Boolean);
  for (const at of aToks) {
    const set = LASA_PAIRS.get(at);
    if (!set) continue;
    for (const bt of bToks) {
      if (set.has(bt)) return true;
    }
  }
  return false;
}

function indianPhoneticSkeleton(raw) {
  return normalizeToken(raw)
    .replace(/ph/g, 'f')
    .replace(/gh/g, 'g')
    .replace(/bh/g, 'b')
    .replace(/dh/g, 'd')
    .replace(/th/g, 't')
    .replace(/kh/g, 'k')
    .replace(/ch/g, 'c')
    .replace(/sh/g, 's')
    .replace(/ck/g, 'k')
    .replace(/c(?=[eiy])/g, 's')
    .replace(/c/g, 'k')
    .replace(/q/g, 'k')
    .replace(/w/g, 'v')
    .replace(/z/g, 's')
    .replace(/y/g, 'i')
    .replace(/ee|ea|ie/g, 'i')
    .replace(/oo|ou/g, 'u')
    .replace(/au|aw/g, 'o')
    .replace(/(.)\1+/g, '$1')
    .replace(/[\s-]+/g, '');
}

function levenshtein(a, b) {
  if (a === b) return 0;
  const n = a.length;
  const m = b.length;
  if (!n) return m;
  if (!m) return n;
  const prev = new Uint16Array(m + 1);
  const curr = new Uint16Array(m + 1);
  for (let j = 0; j <= m; j++) prev[j] = j;
  for (let i = 1; i <= n; i++) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= m; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      const del = prev[j] + 1;
      const ins = curr[j - 1] + 1;
      const sub = prev[j - 1] + cost;
      curr[j] = del < ins ? (del < sub ? del : sub) : (ins < sub ? ins : sub);
    }
    prev.set(curr);
  }
  return prev[m];
}

function phoneticSimilarity(a, b) {
  const sa = indianPhoneticSkeleton(a);
  const sb = indianPhoneticSkeleton(b);
  if (!sa || !sb) return 0;
  if (sa === sb) return 0.94;
  const maxLen = Math.max(sa.length, sb.length);
  const dist = levenshtein(sa, sb);
  return Math.max(0, 1 - dist / maxLen);
}

/**
 * Lightweight fallback formulary matcher used when `shared/formularyMatcher.js` is not yet present.
 * Matches the exact output contract `{ text, applied, suggestions, elapsedMs }`.
 */
export function createFallbackFormularyMatcher(entries = FALLBACK_INDIAN_FORMULARY) {
  const list = Array.isArray(entries) && entries.length ? entries : FALLBACK_INDIAN_FORMULARY;
  const aliasMap = new Map();
  const singleWordBrands = [];

  for (const raw of list) {
    const brand = String(raw?.brand || raw?.name || '').trim();
    if (!brand) continue;
    const entry = {
      brand,
      generic: String(raw?.generic || '').trim(),
      form: String(raw?.form || '').trim(),
      specialty: String(raw?.specialty || '').trim().toLowerCase(),
      lasaGroup: String(raw?.lasaGroup || '').trim(),
      aliases: Array.isArray(raw?.aliases) ? raw.aliases : [],
      normBrand: normalizeToken(brand),
      phonetic: indianPhoneticSkeleton(brand),
    };
    for (const al of entry.aliases) {
      const k = normalizeToken(al);
      if (k && k !== entry.normBrand) aliasMap.set(k, entry);
    }
    if (!entry.normBrand.includes(' ') && entry.normBrand.length >= 5) {
      singleWordBrands.push(entry);
    }
  }

  return {
    size: list.length,
    matchText(rawText, opts = {}) {
      const t0 = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
      const input = String(rawText || '');
      if (!input.trim()) {
        return { text: input, applied: [], suggestions: [], elapsedMs: 0 };
      }

      const autoThreshold = Number(opts.autoApplyThreshold ?? opts.autoThreshold ?? 0.9);
      const suggestThreshold = Number(opts.suggestThreshold ?? 0.74);
      const hasClinicalAnchor = CLINICAL_ANCHOR_RE.test(input);
      let working = input;
      const applied = [];
      const suggestions = [];
      const seenSuggestionKeys = new Set();

      // 1. Exact alias replacements (sorted longest-first)
      const aliasKeys = [...aliasMap.keys()].sort((a, b) => b.length - a.length);
      for (const aliasKey of aliasKeys) {
        const entry = aliasMap.get(aliasKey);
        const escaped = aliasKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
        const re = new RegExp(`\\b(${escaped})\\b`, 'gi');
        working = working.replace(re, (match, _g1, offset) => {
          const isLasa = Boolean(entry.lasaGroup) || isLasaCollision(match, entry.brand);
          if (isLasa) {
            const skey = `${match.toLowerCase()}->${entry.brand.toLowerCase()}`;
            if (!seenSuggestionKeys.has(skey)) {
              seenSuggestionKeys.add(skey);
              suggestions.push({
                from: match,
                start: offset,
                end: offset + match.length,
                candidates: [{ brand: entry.brand, generic: entry.generic, form: entry.form, score: 0.92, isLasa: true }],
              });
            }
            return match;
          }
          applied.push({
            from: match,
            to: entry.brand,
            start: offset,
            end: offset + match.length,
            score: 0.95,
            form: entry.form,
            generic: entry.generic,
          });
          return entry.brand;
        });
      }

      // 2. Fuzzy phonetic pass on clinical-anchored utterances for unknown single tokens (>= 6 chars)
      if (hasClinicalAnchor) {
        const tokenRe = /\b([A-Za-z][A-Za-z-]{4,24})\b/g;
        const replacements = [];
        let m;
        while ((m = tokenRe.exec(working)) !== null) {
          const tok = m[1];
          const normTok = normalizeToken(tok);
          if (!normTok || CLINICAL_ANCHOR_RE.test(tok)) continue;
          if (singleWordBrands.some((b) => b.normBrand === normTok)) continue;

          const scored = [];
          for (const b of singleWordBrands) {
            if (Math.abs(b.normBrand.length - normTok.length) > 4) continue;
            const sim = phoneticSimilarity(normTok, b.normBrand);
            if (sim >= suggestThreshold) {
              const isLasa = Boolean(b.lasaGroup) || isLasaCollision(tok, b.brand);
              scored.push({ entry: b, score: Number(sim.toFixed(3)), isLasa });
            }
          }
          if (!scored.length) continue;
          scored.sort((x, y) => y.score - x.score);
          const best = scored[0];
          const second = scored[1];
          const ambiguous = Boolean(second && best.score - second.score < 0.06);

          if (!best.isLasa && !ambiguous && best.score >= autoThreshold) {
            replacements.push({
              start: m.index,
              end: m.index + tok.length,
              from: tok,
              to: best.entry.brand,
              score: best.score,
              form: best.entry.form,
              generic: best.entry.generic,
            });
          } else {
            const skey = `${normTok}:${m.index}`;
            if (!seenSuggestionKeys.has(skey)) {
              seenSuggestionKeys.add(skey);
              suggestions.push({
                from: tok,
                start: m.index,
                end: m.index + tok.length,
                candidates: scored.slice(0, 3).map((s) => ({
                  brand: s.entry.brand,
                  generic: s.entry.generic,
                  form: s.entry.form,
                  score: s.score,
                  isLasa: s.isLasa,
                })),
              });
            }
          }
        }

        if (replacements.length) {
          let out = '';
          let cursor = 0;
          for (const r of replacements) {
            out += working.slice(cursor, r.start) + r.to;
            cursor = r.end;
            applied.push({
              from: r.from,
              to: r.to,
              start: r.start,
              end: r.end,
              score: r.score,
              form: r.form,
              generic: r.generic,
            });
          }
          out += working.slice(cursor);
          working = out;
        }
      }

      const t1 = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
      return {
        text: working,
        applied,
        suggestions,
        elapsedMs: Number((t1 - t0).toFixed(2)),
      };
    },
  };
}

function openFormularyDb() {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbGetPack() {
  const db = await openFormularyDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(IDB_KEY);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbSavePack(pack) {
  const db = await openFormularyDb();
  if (!db) return false;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(pack, IDB_KEY);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}

let sharedMatcherModPromise = null;
async function loadSharedFormularyMatcher() {
  if (!sharedMatcherModPromise) {
    sharedMatcherModPromise = (async () => {
      try {
        const mod = await import('../../../shared/formularyMatcher.js');
        if (mod && typeof mod.createFormularyMatcher === 'function') {
          return mod;
        }
      } catch {
        // Optional pre-merge fallback: `shared/formularyMatcher.js` not yet present.
      }
      return null;
    })();
  }
  return sharedMatcherModPromise;
}

export function createFormularyClient({
  sendMessage = null,
  matcherFactory = null,
  initialEntries = null,
} = {}) {
  let packMeta = { version: 0, etag: '', count: 0, syncedAt: null };
  let entries = Array.isArray(initialEntries) && initialEntries.length ? [...initialEntries] : [...FALLBACK_INDIAN_FORMULARY];
  let activeFactory = typeof matcherFactory === 'function' ? matcherFactory : null;
  let matcher = null;
  let readyPromise = null;

  function rebuildMatcher() {
    const factory = activeFactory || createFallbackFormularyMatcher;
    matcher = factory(entries);
    return matcher;
  }

  async function ensureSharedModule() {
    if (activeFactory) return;
    const mod = await loadSharedFormularyMatcher();
    if (mod && typeof mod.createFormularyMatcher === 'function') {
      activeFactory = mod.createFormularyMatcher;
      rebuildMatcher();
    }
  }

  rebuildMatcher();

  async function loadFromCache() {
    await ensureSharedModule();
    const cached = await idbGetPack();
    if (cached && Array.isArray(cached.entries) && cached.entries.length > 0) {
      entries = cached.entries;
      packMeta = {
        version: Number(cached.version || 1),
        etag: String(cached.etag || ''),
        count: Number(cached.count ?? cached.entries.length),
        syncedAt: cached.syncedAt || null,
      };
      rebuildMatcher();
      return { ok: true, source: 'idb', ...packMeta };
    }
    return { ok: true, source: 'fallback', ...packMeta, count: entries.length };
  }

  async function setPack(pack = {}) {
    await ensureSharedModule();
    if (Array.isArray(pack.entries) && pack.entries.length > 0) {
      entries = pack.entries;
      packMeta = {
        version: Number(pack.version || 1),
        etag: String(pack.etag || ''),
        count: Number(pack.count ?? pack.entries.length),
        syncedAt: pack.syncedAt || new Date().toISOString(),
      };
      rebuildMatcher();
      idbSavePack({ ...packMeta, entries }).catch(() => {});
    }
    return getStatus();
  }

  async function sync({ force = false } = {}) {
    await ensureSharedModule();
    if (typeof sendMessage !== 'function') {
      return { ok: true, offline: true, ...getStatus() };
    }
    try {
      const res = await sendMessage({
        type: force ? 'SYNC_FORMULARY_PACK' : 'GET_FORMULARY_PACK',
        force: Boolean(force),
      });
      if (res?.ok && Array.isArray(res.entries) && res.entries.length > 0) {
        await setPack(res);
      } else if (res?.ok && res.count > 0) {
        packMeta = {
          version: Number(res.version || packMeta.version || 0),
          etag: String(res.etag || packMeta.etag || ''),
          count: Number(res.count || packMeta.count || entries.length),
          syncedAt: res.syncedAt || packMeta.syncedAt,
        };
      }
      return { ok: Boolean(res?.ok ?? true), ...getStatus() };
    } catch {
      return { ok: true, offline: true, ...getStatus() };
    }
  }

  function init() {
    if (!readyPromise) {
      readyPromise = (async () => {
        await loadFromCache();
        if (typeof sendMessage === 'function') {
          await sync({ force: false });
        }
        return getStatus();
      })();
    }
    return readyPromise;
  }

  function matchText(text, opts = {}) {
    if (!matcher) rebuildMatcher();
    try {
      const res = matcher.matchText(String(text || ''), opts);
      return {
        text: typeof res?.text === 'string' ? res.text : String(text || ''),
        applied: Array.isArray(res?.applied) ? res.applied : [],
        suggestions: Array.isArray(res?.suggestions) ? res.suggestions : [],
        elapsedMs: Number(res?.elapsedMs || 0),
      };
    } catch {
      return { text: String(text || ''), applied: [], suggestions: [], elapsedMs: 0 };
    }
  }

  function getTopPromptTerms(specialty = '', limit = 30) {
    if (!matcher) rebuildMatcher();
    if (typeof matcher?.getTopPromptTerms === 'function') {
      try {
        const delegated = matcher.getTopPromptTerms(specialty || null, limit);
        if (Array.isArray(delegated) && delegated.length > 0) return delegated.slice(0, limit);
      } catch {}
    }
    const sp = String(specialty || '').trim().toLowerCase();
    const primary = [];
    const fallback = [];
    const seen = new Set();
    for (const e of entries) {
      const brand = String(e?.brand || e?.name || '').trim();
      if (!brand || seen.has(brand.toLowerCase())) continue;
      seen.add(brand.toLowerCase());
      const es = String(e?.specialty || '').trim().toLowerCase();
      if (sp && es && (es === sp || es.includes(sp) || sp.includes(es))) primary.push(brand);
      else fallback.push(brand);
      if (primary.length >= limit && fallback.length >= limit) break;
    }
    return [...primary, ...fallback].slice(0, limit);
  }

  function getStatus() {
    return {
      version: packMeta.version,
      etag: packMeta.etag,
      count: entries.length,
      syncedAt: packMeta.syncedAt,
      usingSharedMatcher: Boolean(activeFactory),
    };
  }

  return {
    init,
    loadFromCache,
    sync,
    setPack,
    matchText,
    getTopPromptTerms,
    getStatus,
    getEntries: () => entries,
  };
}
