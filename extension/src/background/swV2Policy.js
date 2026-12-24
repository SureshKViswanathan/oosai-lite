/**
 * Slim v2.0 Policy, Prefs, Formulary Cache & Voice Templates Helper for Service Worker.
 */
import { storageGet, storageManagedGet, storageSet } from '../common/browserApi.js';
import { CLIENT_CACHE_BYTES_PER_MB as MB, CLIENT_CACHE_DEFAULT_BUDGET_MB as DEF_MB, MODEL_PROFILES } from '../../../shared/modelCatalog.js';

export const V2_PREFS_KEY = 'oosai_v2_prefs_v1';
export const FORMULARY_PACK_KEY = 'oosai_formulary_pack_v2';
export const VOICE_TEMPLATES_CACHE_KEY = 'oosai_voice_templates_cache_v1';
export const DEFAULT_LIVE_TYPING_STYLE = 'glass-preview';
export const DEFAULT_CLINICAL_LLM_MODEL_ID = 'onnx-community/Qwen2.5-0.5B-Instruct';

const VAD = 'onnx-community/silero-vad', NER = 'onnx-community/biomedical-ner-all-ONNX';
const MS = 'Workmind/moonshine-streaming-small-ONNX', WS = 'onnx-community/whisper-small';
export const V2_MODEL_PROFILES = Object.fromEntries([
  ['v2-pro-webgpu', 'istupakov/parakeet-tdt-0.6b-v2-onnx', 'webgpu-int8', MS, 1, 890, DEFAULT_CLINICAL_LLM_MODEL_ID],
  ['v2-accent-webgpu', 'onnx-community/whisper-large-v3-turbo', 'webgpu-fp16-compact', MS, 1, 795, DEFAULT_CLINICAL_LLM_MODEL_ID],
  ['v2-standard-cpu', WS, 'cpu-q8', MS, 0, 480, null],
  ['v2-lite-cpu', WS, 'cpu-q8', 'onnx-community/moonshine-base-ONNX', 0, 390, null],
].map(([id, sttModel, sttVariant, streamModel, g, mb, llmModel]) => [
  id, { id, sttModel, sttVariant, streamModel, streamVariant: 'cpu-q8', llmModel, vadModel: VAD, defaultNerModel: NER, requiresWebGpu: !!g, approxTotalBytesCore: mb * MB },
]));

const sget = (k) => storageGet([k]).then((r) => r?.[k]).catch(() => null);
const sset = (k, v) => storageSet({ [k]: v }).catch(() => {});
export const isV2ProfileId = (id) => Boolean(id && V2_MODEL_PROFILES[String(id).trim()]);
export const sanitizeLiveTypingStyle = (r, fb = DEFAULT_LIVE_TYPING_STYLE) => {
  const s = String(r || '').trim().toLowerCase();
  return s === 'glass-preview' || s === 'direct-in-field' ? s : fb;
};
const asB = (v) => (typeof v === 'boolean' ? v : v === 'true' ? true : v === 'false' ? false : undefined);
const clampB = (v) => { const n = Number(v); return Number.isFinite(n) && n >= 256 ? Math.min(1536, Math.floor(n)) : null; };

export async function loadV2Prefs(mOv) {
  const [m = {}, s = {}] = await Promise.all([mOv || storageManagedGet(null).catch(() => ({})), sget(V2_PREFS_KEY)]);
  const mNs = asB(m?.noiseSuppression), mLlm = asB(m?.clinicalLlmEnabled);
  const mProf = String(m?.modelProfile || '').trim();
  const mLocksProf = m?.lockModelProfile === true || m?.lockModelProfile === 'true' || !!String(m?.sttModel ?? '').trim() || (!!mProf && mProf !== 'auto');
  const v2ModelProfileFromManaged = isV2ProfileId(mProf);
  return {
    liveTypingStyle: sanitizeLiveTypingStyle(sanitizeLiveTypingStyle(m?.liveTypingStyle, '') || s?.liveTypingStyle),
    noiseSuppression: mNs ?? (s?.noiseSuppression !== undefined ? !!s.noiseSuppression : true),
    clinicalLlmEnabled: mLlm ?? !!s?.clinicalLlmEnabled,
    v2ModelProfile: v2ModelProfileFromManaged ? mProf : mLocksProf ? '' : isV2ProfileId(s?.v2ModelProfile) ? s.v2ModelProfile : '',
    v2ModelProfileFromManaged,
    v2BudgetMB: clampB(m?.maxClientModelBudgetMB) ?? clampB(s?.maxClientModelBudgetMB),
  };
}

export async function saveV2Prefs(p = {}) {
  if (!p || typeof p !== 'object') return loadV2Prefs();
  const next = { ...(await sget(V2_PREFS_KEY)) };
  if (p.liveTypingStyle !== undefined) next.liveTypingStyle = sanitizeLiveTypingStyle(p.liveTypingStyle);
  const ns = asB(p.noiseSuppression), llm = asB(p.clinicalLlmEnabled), b = clampB(p.maxClientModelBudgetMB);
  if (ns !== undefined) next.noiseSuppression = ns;
  if (llm !== undefined) next.clinicalLlmEnabled = llm;
  if (p.modelProfile !== undefined) next.v2ModelProfile = isV2ProfileId(p.modelProfile) ? String(p.modelProfile).trim() : '';
  if (b) next.maxClientModelBudgetMB = b;
  next.updatedAt = new Date().toISOString();
  await sset(V2_PREFS_KEY, next);
  return loadV2Prefs();
}

export const mergeV2Config = (base = {}, v2 = {}) => ({
  ...base,
  modelProfile: base.modelProfileLocked
    ? (v2.v2ModelProfileFromManaged && isV2ProfileId(v2.v2ModelProfile) ? v2.v2ModelProfile : base.modelProfile)
    : v2.v2ModelProfile || base.modelProfile || 'auto',
  maxClientModelBudgetMB: v2.v2BudgetMB > Number(base.maxClientModelBudgetMB || 0) ? v2.v2BudgetMB : base.maxClientModelBudgetMB,
  liveTypingStyle: v2.liveTypingStyle || DEFAULT_LIVE_TYPING_STYLE,
  noiseSuppression: v2.noiseSuppression !== undefined ? !!v2.noiseSuppression : true,
  clinicalLlmEnabled: !!v2.clinicalLlmEnabled,
});

export function resolveEffectiveModelsV2(cfg = {}, probe = {}, resolveBase) {
  const req = String(cfg?.modelProfile || '').trim(), base = resolveBase(cfg, probe || {});
  const blocked = probe?.webgpuAvailable === false || !!(cfg?.webgpuTooSlow && !cfg?.forceWebGpuRetry);
  const llmOn = !!(cfg?.clinicalLlmEnabled && !blocked && probe?.webgpuAvailable === true);
  const cat = req && MODEL_PROFILES[req];
  if (cat) return { ...base, llmModel: llmOn ? cat.llmModel || cat.optionalLlmModel || DEFAULT_CLINICAL_LLM_MODEL_ID : null, clinicalLlmEnabled: llmOn };
  if (!isV2ProfileId(req)) return { ...base, llmModel: llmOn ? DEFAULT_CLINICAL_LLM_MODEL_ID : null, clinicalLlmEnabled: llmOn };
  const sp = V2_MODEL_PROFILES[req].requiresWebGpu && blocked ? V2_MODEL_PROFILES['v2-standard-cpu'] : V2_MODEL_PROFILES[req];
  const st = cfg?.enableLiveStreaming !== false;
  return {
    ...base, profileId: sp.id, profile: sp, sttModel: sp.sttModel, sttVariant: sp.sttVariant,
    streamModel: st ? sp.streamModel : null, streamVariant: st ? sp.streamVariant : null,
    enableLiveStreaming: st, enableWhisperPolishOnPause: st && cfg?.enableWhisperPolishOnPause !== false, streamingOnly: false,
    vadModel: sp.vadModel, nerModel: cfg?.nerModel && cfg.nerModel !== 'auto' ? cfg.nerModel : sp.defaultNerModel,
    llmModel: llmOn ? sp.llmModel || DEFAULT_CLINICAL_LLM_MODEL_ID : null, clinicalLlmEnabled: llmOn,
    budgetMB: Number(cfg?.maxClientModelBudgetMB || DEF_MB), approxTotalBytes: sp.approxTotalBytesCore,
  };
}

export async function loadCachedFormularyPack() {
  const p = await sget(FORMULARY_PACK_KEY), entries = Array.isArray(p?.entries) ? p.entries : [];
  return { version: Number(p?.version || 0), etag: String(p?.etag || ''), count: Number(p?.count ?? entries.length), syncedAt: p?.syncedAt || null, entries };
}

export async function saveCachedFormularyPack(p) {
  const entries = Array.isArray(p?.entries) ? p.entries : [];
  const next = { version: Number(p?.version || 1), etag: String(p?.etag || ''), count: Number(p?.count ?? entries.length), syncedAt: p?.syncedAt || new Date().toISOString(), entries };
  await sset(FORMULARY_PACK_KEY, next);
  return next;
}

export function extractTopFormularyPromptTerms(entries = [], spRaw = '', lim = 40) {
  const sp = String(spRaw || '').trim().toLowerCase(), hi = [], lo = [], seen = new Set();
  for (const e of entries || []) {
    const b = String(e?.brand || e?.name || '').trim();
    if (!b || seen.has(b.toLowerCase())) continue;
    seen.add(b.toLowerCase());
    const es = String(e?.specialty || '').trim().toLowerCase();
    (sp && es && (es === sp || es.includes(sp) || sp.includes(es)) ? hi : lo).push(b);
    if (hi.length >= lim && lo.length >= lim) break;
  }
  return [...hi, ...lo].slice(0, lim);
}

export function normalizeVoiceTemplateRecord(r) {
  if (!r || typeof r !== 'object') return null;
  const tr = String(r.trigger ?? r.triggerPhrase ?? r.trigger_phrase ?? r.title ?? r.name ?? '').trim();
  let macro = String(r.macro ?? r.dotMacro ?? r.dot_macro ?? '').trim().toLowerCase();
  if (macro && macro[0] !== '.') macro = `.${macro}`;
  const text = String(r.text ?? r.body ?? r.content ?? '').trim();
  if (!text || (!tr && !macro)) return null;
  const trigger = tr || macro.slice(1);
  return { ...(r.id != null ? { id: r.id } : {}), title: String(r.title ?? r.name ?? trigger).trim(), trigger, macro, dotMacro: macro, text, specialty: String(r.specialty ?? r.specialtyPack ?? r.specialty_pack ?? '').trim(), scope: String(r.scope || 'personal').trim() };
}

const normList = (list) => {
  const out = [], seen = new Set();
  for (const it of Array.isArray(list) ? list : []) {
    const rec = normalizeVoiceTemplateRecord(it), k = rec && `${rec.id ?? ''}:${rec.macro || rec.trigger.toLowerCase()}`;
    if (rec && !seen.has(k)) { seen.add(k); out.push(rec); }
  }
  return out;
};

export async function loadCachedVoiceTemplates(key = '_guest') {
  return normList((await sget(VOICE_TEMPLATES_CACHE_KEY))?.[(key || '_guest').toLowerCase()]?.templates);
}

export async function saveCachedVoiceTemplates(key = '_guest', templates = []) {
  const map = { ...(await sget(VOICE_TEMPLATES_CACHE_KEY)) }, list = normList(templates);
  map[(key || '_guest').toLowerCase()] = { templates: list, updatedAt: new Date().toISOString() };
  await sset(VOICE_TEMPLATES_CACHE_KEY, map);
  return list;
}
