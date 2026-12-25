/**
 * Ultra-slim SW Terminology Helpers (LASA/negation guards, specialty routing, Whisper prompt).
 */
import { DEFAULT_TERM_CORRECTIONS, MAX_PERSONAL_PROMPT_TERMS, buildWhisperVocabularyPrompt, extractPersonalPromptTerms, normalizeTermCorrectionList } from '../../../shared/termCorrections.js';

const PAIRS = 'hypertension:hypotension,hyperkalemia:hypokalemia,hyperglycemia:hypoglycemia,hyperthyroidism:hypothyroidism,hypernatremia:hyponatremia,hypercalcemia:hypocalcemia,ileum:ilium,dysphagia:dysphasia,left:right,anterior:posterior,medial:lateral,superior:inferior,proximal:distal,benign:malignant,present:absent,positive:negative,normal:abnormal,acute:chronic,systolic:diastolic,euthyroid:hypothyroid,euthyroid:hyperthyroid,celexa:celebrex,metformin:metronidazole,prednisone:prednisolone,hydralazine:hydroxyzine,vinblastine:vincristine,chlorpromazine:chlorpropamide,ephedrine:epinephrine,dopamine:dobutamine,clonidine:klonopin,humalog:humulin,lamictal:lamisil,zyrtec:zyprexa';
const NEG = new Set("no not without negative non absent none denies denied never neither nor nil nothing nowhere cannot can't don't doesn't didn't isn't aren't wasn't weren't hasn't haven't had't hadn't won't wouldn't couldn't shouldn't mustn't ain't".split(' '));
const norm = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9'\s-]/g, ' ').replace(/\s+/g, ' ').trim();
const toks = (s) => (s ? s.split(/[\s-]+/).filter(Boolean) : []);
const link = (m, a, b) => { if (a && b && a !== b) { (m.get(a) || m.set(a, new Set()).get(a)).add(b); (m.get(b) || m.set(b, new Set()).get(b)).add(a); } };
const BASE = new Map();
for (const p of PAIRS.split(',')) link(BASE, ...p.split(':'));

export function isLasaProtected(aRaw, bRaw, extra) {
  let m = BASE;
  if (extra?.length) {
    m = new Map([...BASE].map(([k, v]) => [k, new Set(v)]));
    for (const x of extra) link(m, norm(Array.isArray(x) ? x[0] : x?.from ?? x?.a), norm(Array.isArray(x) ? x[1] : x?.to ?? x?.b));
  }
  const a = norm(aRaw), b = norm(bRaw);
  if (!a || !b || a === b) return false;
  if (m.get(a)?.has(b)) return true;
  const ad = a.replace(/-/g, ''), bd = b.replace(/-/g, '');
  if (ad !== bd && m.get(ad)?.has(bd)) return true;
  const aT = toks(a), bT = toks(b), aS = new Set(aT), bS = new Set(bT);
  return aT.some((x) => !bS.has(x) && m.get(x) && bT.some((y) => !aS.has(y) && m.get(x).has(y)));
}

export function violatesNegationGuard(a, b) {
  const x = toks(norm(a)).filter((t) => NEG.has(t)), y = toks(norm(b)).filter((t) => NEG.has(t));
  return x.length !== y.length || x.some((v, i) => v !== y[i]);
}

const glob = (p, v) => new RegExp(`^${p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`, 'i').test(v);

export function resolveSpecialtyRouting(bundle, ctx = {}) {
  const en = (bundle?.packs || []).filter((p) => p && p.enabled !== false && p.enabled !== 0);
  const byK = new Map(en.map((p) => [p.packKey || p.pack_key, p]));
  const pick = (ks) => [...new Set(ks.filter((k) => k && (!byK.size || byK.has(k))))];
  const ov = String(ctx.overridePackKey || '').trim();
  const ret = (ks, overridden, matchedRule) => {
    const active = pick([...ks, 'hospital-masters', 'custom-hospital']), pk = active[0] || ks[0] || 'general-medicine', p = byK.get(pk);
    return { primaryPack: pk, primaryDisplayName: p?.displayName || p?.display_name || (overridden ? pk : 'General Medicine'), activePackKeys: active.length ? active : [pk], overridden, matchedRule };
  };
  if (ov && ov !== 'auto' && (!byK.size || byK.has(ov))) return ret([ov], true, null);
  let rule = null, routed = [];
  for (const r of (bundle?.routingRules || []).filter((x) => x && x.enabled !== false && x.enabled !== 0).sort((a, b) => Number(a.priority ?? 100) - Number(b.priority ?? 100))) {
    const t = String(r.matchType ?? r.match_type ?? '').toLowerCase(), pat = String(r.pattern || '').trim().toLowerCase();
    const matchStr = (v) => (pat.includes('*') ? glob(pat, v) : v.startsWith(pat));
    const ok = pat && ((t === 'domain' && ctx.hostname && glob(pat, ctx.hostname.trim().toLowerCase())) || (t === 'url_path' && (pat === '/' || matchStr((ctx.pathname || '/').trim().toLowerCase()))) || (t === 'workstation_prefix' && ctx.workstationName && matchStr(ctx.workstationName.trim().toLowerCase())));
    if (!ok) continue;
    const hit = pick(r.packKeys || r.pack_keys || []);
    if (hit.length) { rule = r; routed = hit; break; }
  }
  if (!routed.length) { routed = pick(['general-medicine', 'hospital-masters']); if (!routed.length && en.length) routed = [en[0].packKey || en[0].pack_key]; }
  return ret(routed, false, rule);
}

export function buildSpecialtyWhisperPrompt(bundle, routing, extra = [], maxChars = 260, opts = {}) {
  const personal = extractPersonalPromptTerms([...(opts.personalTerms || []), ...(opts.personalRules || [])], MAX_PERSONAL_PROMPT_TERMS);
  const fTerms = Array.isArray(opts.formularyPromptTerms) ? opts.formularyPromptTerms : [];
  if (!bundle?.packs?.length) return buildWhisperVocabularyPrompt(extra?.length ? extra : DEFAULT_TERM_CORRECTIONS, maxChars, { personalTerms: [...personal, ...fTerms].slice(0, MAX_PERSONAL_PROMPT_TERMS) });
  const ks = Array.isArray(routing) ? routing : routing?.activePackKeys || ['general-medicine', 'hospital-masters', 'custom-hospital'];
  const byK = new Map(bundle.packs.map((p) => [p.packKey || p.pack_key, p]));
  const seen = new Set(), terms = [], push = (t) => { const c = String(t || '').trim(); if (c && !seen.has(c.toLowerCase())) { seen.add(c.toLowerCase()); terms.push(c); } };
  personal.forEach(push);
  if (fTerms.length) { fTerms.slice(0, 28).forEach(push); 'Tablet,Capsule,Syrup,Injection,Rotacaps,Inhaler,Respules,nasal spray,puffs,SOS,SpO2,BP,HbA1c,CBC,AEC,IgE,PA view'.split(',').forEach(push); }
  for (const k of ks) { const p = byK.get(k); if (p && p.enabled !== false && p.enabled !== 0) (p.promptTerms || p.prompt_terms || []).forEach(push); }
  normalizeTermCorrectionList(extra).forEach((r) => push(r.to));
  const nm = (!Array.isArray(routing) && routing?.primaryDisplayName) || byK.get(ks[0])?.displayName || 'Clinical';
  const pre = fTerms.length ? `${nm} clinical dictation. Standard medical English examination, investigations, and prescriptions including ` : `${nm} clinical dictation: `;
  let out = pre;
  for (const t of terms) { const sep = out.length === pre.length ? '' : ', '; if (out.length + sep.length + t.length + 1 > maxChars) break; out += sep + t; }
  return out === pre ? buildWhisperVocabularyPrompt(DEFAULT_TERM_CORRECTIONS, maxChars, { personalTerms: personal }) : `${out}.`;
}
