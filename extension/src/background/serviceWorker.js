/**
 * Cross-Browser MV3 Background Coordinator (Chrome SW / Firefox & Safari Background)
 * Slim v2.0 coordinator: policy/ECDSA auth, sender validation, offscreen/worker orchestration,
 * Indian formulary pack sync (ETag), roaming doctor profiles & voice templates, Smart Fill & AuditOutbox.
 */

import {
  extApi, getExtensionId, getExtensionOrigin, getExtensionVersion, sendRuntimeMessage,
  storageGet, storageManagedGet, storageRemove, storageSet,
  tabsCreate, tabsQuery, tabsSendMessage, tabsUpdate,
} from '../common/browserApi.js';
import {
  getAuthSession, clearAuthSession, refreshAuthSession, getBackendUrl, setBackendUrl,
  ensureActiveSession, enrollWorkstation, loginDoctor, logoutDoctor, fetchMasterBundle,
  fetchCentralTerms, fetchTerminologyBundle, refineTextWithServer, submitTerminologyCandidate,
  searchMasterCatalogApi, sendAuditBatch,
} from '../common/apiClient.js';
import { loadEffectiveConfig, resolveEffectiveSttModel, saveManualItSetup, saveUserPrefs } from '../common/policyConfig.js';
import { getOrCreateDeviceIdentity } from '../common/deviceIdentity.js';
import { loadCatalogBundle, saveCatalogBundle, loadTerminologyBundle, saveTerminologyBundle } from '../common/catalogDb.js';
import { AuditOutbox } from '../common/auditOutbox.js';
import { buildCatalogBundleIndex, normalizeClinicalDataWithCatalogs } from '../../../shared/catalogMatcher.js';
import { applyTermCorrections, buildWhisperVocabularyPrompt, mergeTermCorrections } from '../../../shared/termCorrections.js';
import { buildSpecialtyWhisperPrompt, isLasaProtected, resolveSpecialtyRouting, violatesNegationGuard } from './swTerminologySlim.js';
import {
  DEFAULT_CLINICAL_LLM_MODEL_ID as DEF_LLM, extractTopFormularyPromptTerms, loadCachedFormularyPack,
  loadCachedVoiceTemplates, loadV2Prefs, mergeV2Config, normalizeVoiceTemplateRecord,
  resolveEffectiveModelsV2, saveCachedFormularyPack, saveCachedVoiceTemplates, saveV2Prefs,
} from './swV2Policy.js';
import { domainToMatchPatterns, isAllowedEmrHost, isLoopbackHost, validateExtensionSender, validateIntranetBackendUrl } from '../../../shared/networkGuard.js';
import { clearCaptureTabIfMatches, ensureCaptureTab, getCaptureTabId } from './captureTabBridge.js';
import { CLIENT_CACHE_DEFAULT_BUDGET_MB as DEF_MB, DEFAULT_STREAMING_MODEL_ID as DEF_STREAM, getModelSpec } from '../../../shared/modelCatalog.js';

const BUILD_HOSTS = typeof __OOSAI_ALLOWED_EMR_HOSTS__ !== 'undefined' && Array.isArray(__OOSAI_ALLOWED_EMR_HOSTS__) ? __OOSAI_ALLOWED_EMR_HOSTS__ : [];
const INTERNAL_ONLY = new Set('SET_BACKEND_URL GET_CATALOGS GET_OPTIONS_STATE SAVE_USER_PREFS SAVE_IT_SETUP SYNC_CENTRAL_TERMS SYNC_DYNAMIC_SCRIPTS TRIGGER_ACTIVE_TAB_MODE MIC_PERMISSION_GRANTED OFFSCREEN_MIC_EVENT OFFSCREEN_MIC_HEALTH MODEL_DOWNLOAD_PROGRESS STT_RUNTIME_UPDATED DOCTOR_PROFILE_CHANGED V2_PREFS_UPDATED VOICE_TEMPLATES_UPDATED SAVE_VOICE_TEMPLATE DELETE_VOICE_TEMPLATE CLEAR_INACTIVE_MODELS CANCEL_MODEL_DOWNLOAD'.split(' '));
const LOCKABLE = 'serverUrl enrollmentKey workstationName allowedDomains defaultMode whisperModel modelProfile liveTypingStyle noiseSuppression clinicalLlmEnabled sttModel nerModel enableMedicalExtraction enableSemanticLinking enableLiveStreaming enableWhisperPolishOnPause maxClientModelBudgetMB micProfile autoPreloadModels'.split(' ');

const DYN_ID = 'oosai-policy-domains', PROF_KEY = 'oosai_active_doctor_profile_v1', RULES_KEY = 'oosai_doctor_rules_cache_v1';
const UPD_KEY = 'oosai_update_status_v1', SLOW_KEY = 'oosai_webgpu_too_slow_v1', UPD_TTL = 14_400_000;
const P_HDR = 'X-OOSAI-Profile-Token', P_API = '/api/v1/profiles', SLOW_R = 'webgpu-too-slow';
const GM = 'general-medicine', BIO_NER = 'onnx-community/biomedical-ner-all-ONNX', MIC_EV = 'OOSAI_MIC_EVENT';

let creatingOff = null, offPort = null, offPortAt = 0;
let loginBusy = false, nextSid = 1;
const pendStreams = new Map(), flights = new Map();
let catState = null, termBundle = null, formPack = null, lastLexKey = '';
let allowedDoms = [], activeMic = null, lastMicTabAt = 0;
let cachedHw = null, lastBackend = '', autoPreloaded = false;
let updCache = null, updTimer = null;
let actProf = undefined, rulesMap = null, allowSelfSvc = true;
let loadedStt = { sttReady: false, modelId: '', runtimeBackend: '', sttThreads: 1, degradedFromWebGpu: false, degradedReason: null, variantKey: null, engine: '', streamReady: false, streamModelId: '', streaming: false };

const nowIso = () => new Date().toISOString();
const sg = (k) => storageGet([k]).then((r) => r?.[k]).catch(() => null);
const ss = (o) => storageSet(o).catch(() => {});
const once = (k, force, fn) => {
  if (!force && flights.has(k)) return flights.get(k);
  const p = Promise.resolve().then(fn).finally(() => { if (flights.get(k) === p) flights.delete(k); });
  if (!force) flights.set(k, p);
  return p;
};
const raceTo = (p, ms, fb = null) => Promise.race([p.catch(() => fb), new Promise((r) => { const t = setTimeout(() => r(fb), ms); t.unref?.(); })]);
const errR = (code, error, x = {}) => ({ ok: false, code, error, ...x });
const pUrl = (id, tail = '') => `${P_API}/${encodeURIComponent(id)}${tail}`;
const pHdr = (tok) => (tok ? { [P_HDR]: tok } : {});
const emitMic = (tabId, event) => { if (tabId) tabsSendMessage(tabId, { type: MIC_EV, event }).catch(() => {}); };
const loadCfg = async () => mergeV2Config(await loadEffectiveConfig(), await loadV2Prefs());
const resolveEff = (cfg = {}, p = cachedHw) => resolveEffectiveModelsV2(cfg, p || {}, resolveEffectiveSttModel);
const telem = (cfg = {}, eff = null) => ({ modelProfile: eff?.profileId || cfg?.modelProfile || 'auto', runtimeBackend: lastBackend || (cachedHw?.webgpuAvailable ? 'webgpu' : 'wasm') });
const adapterLbl = (p) => (typeof p?.adapterLabel === 'string' && p.adapterLabel.trim()) || (p?.adapterInfo ? [p.adapterInfo.vendor, p.adapterInfo.architecture, p.adapterInfo.device, p.adapterInfo.description].filter(Boolean).join(' ').trim() : '');
const cleanStr = (v) => String(v ?? '').trim();
const openExtTab = (rel) => { const u = extApi?.runtime?.getURL?.(rel); if (u) tabsCreate({ url: u, active: true }).catch(() => {}); return u; };

async function getLockedKeys() {
  const m = await storageManagedGet(null).catch(() => ({}));
  if (!m || typeof m !== 'object') return [];
  const lockP = m.lockModelProfile === true || m.lockModelProfile === 'true', hasStt = !!cleanStr(m.sttModel);
  return LOCKABLE.filter((k) => {
    const v = m[k];
    return v !== undefined && v !== null && v !== '' && (k !== 'modelProfile' || lockP || hasStt || String(v).trim() !== 'auto');
  });
}

function setLoadedStt(i = {}) {
  if (!i || typeof i !== 'object') return loadedStt;
  if (i.runtimeBackend) lastBackend = i.runtimeBackend;
  const n = { ...loadedStt };
  for (const k of ['sttReady', 'degradedFromWebGpu', 'streamReady', 'streaming']) if (i[k] !== undefined) n[k] = !!i[k];
  for (const k of ['modelId', 'runtimeBackend', 'engine']) if (i[k]) n[k] = String(i[k]);
  if (i.sttThreads !== undefined) n.sttThreads = Number(i.sttThreads || 1);
  if (i.degradedReason !== undefined) n.degradedReason = i.degradedReason ? String(i.degradedReason) : null;
  if (i.variantKey !== undefined) n.variantKey = i.variantKey;
  if (i.streamModelId !== undefined) n.streamModelId = String(i.streamModelId || '');
  loadedStt = n;
  if (n.degradedReason === SLOW_R) setSlowGpu(true).catch(() => {});
  return n;
}

const publishStt = (info, x = {}) => { setLoadedStt(info); sendRuntimeMessage({ type: 'STT_RUNTIME_UPDATED', runtime: { ...loadedStt }, ...x }).catch(() => {}); };

async function setSlowGpu(slow, ov = '') {
  const lbl = cleanStr(ov || adapterLbl(cachedHw)), prev = (await sg(SLOW_KEY)) || {}, byAdapter = { ...(prev.byAdapter || {}) };
  if (slow) {
    if (lbl) byAdapter[lbl] = true;
    await ss({ [SLOW_KEY]: { webgpuTooSlow: lbl ? !!prev.webgpuTooSlow : true, degradedReason: SLOW_R, adapterLabel: lbl, byAdapter, updatedAt: nowIso() } });
    await saveUserPrefs(lbl ? { webgpuTooSlowByAdapter: byAdapter } : { webgpuTooSlow: true }).catch(() => {});
    return;
  }
  if (lbl) for (const k of Object.keys(byAdapter)) if (k.trim().toLowerCase() === lbl.toLowerCase()) delete byAdapter[k];
  await ss({ [SLOW_KEY]: { webgpuTooSlow: false, degradedReason: Object.values(byAdapter).some(Boolean) ? SLOW_R : null, adapterLabel: lbl, byAdapter, updatedAt: nowIso() } });
  await saveUserPrefs({ webgpuTooSlow: false, webgpuTooSlowByAdapter: byAdapter }).catch(() => {});
}

async function readSlowGpu(ov = '') {
  const raw = await sg(SLOW_KEY);
  if (!raw || typeof raw !== 'object') return { globalWebgpuTooSlow: false, webgpuTooSlow: false, degradedReason: null, byAdapter: {} };
  const byAdapter = raw.byAdapter || {}, lbl = cleanStr(ov || adapterLbl(cachedHw));
  const hit = lbl ? !!(byAdapter[lbl] || Object.entries(byAdapter).some(([k, v]) => v && k.trim().toLowerCase() === lbl.toLowerCase())) : Object.values(byAdapter).some(Boolean);
  const webgpuTooSlow = !!raw.webgpuTooSlow || hit;
  return { globalWebgpuTooSlow: !!raw.webgpuTooSlow, webgpuTooSlow, degradedReason: webgpuTooSlow ? String(raw.degradedReason || SLOW_R) : null, byAdapter };
}

function isNewerVer(s, l) {
  const p = (r) => { const c = cleanStr(r).replace(/^v/i, '').split('-')[0]; return /^\d+(?:\.\d+){0,2}$/.test(c) ? c.split('.').map((n) => +n || 0).concat(0, 0).slice(0, 3) : null; };
  const a = p(s), b = p(l);
  return !!(a && b && (a[0] !== b[0] ? a[0] > b[0] : a[1] !== b[1] ? a[1] > b[1] : a[2] > b[2]));
}

const loadUpd = async () => updCache || (updCache = (await sg(UPD_KEY)) || null);
const fmtUpd = (c, base = '') => {
  const localVersion = getExtensionVersion(), serverVersion = cleanStr(c?.serverVersion), b = String(base || '').replace(/\/+$/, '');
  return { available: !!(serverVersion && isNewerVer(serverVersion, localVersion)), localVersion, serverVersion, buildTag: String(c?.buildTag || ''), publishedAt: String(c?.publishedAt || ''), releaseNotes: String(c?.releaseNotes || ''), updateUrl: cleanStr(c?.updatePageUrl || (b ? `${b}/update` : '')), checkedAt: c?.checkedAt || null };
};

async function fetchTimed(url, opts = {}, ms = 5000) {
  if (typeof AbortController !== 'function' || !ms) return fetch(url, opts);
  const c = new AbortController(), t = setTimeout(() => c.abort(new Error(`Timeout ${ms}ms`)), ms);
  t.unref?.();
  try { return await fetch(url, { ...opts, signal: c.signal }); } finally { clearTimeout(t); }
}

const checkUpdate = ({ force = false } = {}) => once('upd', force, async () => {
  const sched = () => { if (updTimer) clearTimeout(updTimer); updTimer = setTimeout(() => { updTimer = null; checkUpdate({ force: true }).catch(() => {}); }, UPD_TTL); updTimer.unref?.(); };
  const c = await loadUpd(), cfg = await loadEffectiveConfig().catch(() => ({}));
  let base = '';
  try { const raw = cfg?.serverUrl || (await getBackendUrl().catch(() => '')); if (raw) base = validateIntranetBackendUrl(raw); } catch {}
  if (!base) return fmtUpd(c, '');
  const same = c?.serverUrl === base, ms = c?.checkedAt ? Date.parse(c.checkedAt) : 0;
  if (!force && same && Number.isFinite(ms) && Date.now() - ms < UPD_TTL) { sched(); return fmtUpd(c, base); }
  try {
    const res = await fetchTimed(`${base}/api/v1/extension/version`, { method: 'GET', cache: 'no-cache', headers: { Accept: 'application/json', ...(!force && same && c?.etag ? { 'If-None-Match': c.etag } : {}) } });
    const localVersion = getExtensionVersion();
    if (res.status === 304 && c) {
      updCache = { ...c, serverUrl: base, localVersion, updateAvailable: isNewerVer(c.serverVersion, localVersion), updatePageUrl: `${base}/update`, checkedAt: nowIso() };
      await ss({ [UPD_KEY]: updCache });
    } else if (res.ok) {
      const d = await res.json().catch(() => null);
      if (d?.version) {
        const sv = cleanStr(d.version);
        updCache = { serverUrl: base, etag: res.headers?.get?.('etag') || '', serverVersion: sv, localVersion, updateAvailable: isNewerVer(sv, localVersion), buildTag: String(d.buildTag || ''), publishedAt: String(d.publishedAt || ''), releaseNotes: String(d.releaseNotes || ''), artifacts: d.artifacts || null, updatePageUrl: `${base}/update`, checkedAt: nowIso() };
        await ss({ [UPD_KEY]: updCache });
      }
    }
  } catch {}
  sched();
  return fmtUpd(updCache || c, base);
});

async function fastUpd() {
  const c = await loadUpd();
  if (c?.serverVersion) { checkUpdate().catch(() => {}); return c; }
  const f = await raceTo(checkUpdate(), 600);
  return (await loadUpd()) || f || c;
}

const BAD_RE = [
  /(?:@|https?:\/\/|www\.|\b[a-z0-9-]+\.(?:com|org|net|in|gov|edu|io|co|uk|us|local|intranet)\b)/i,
  /(?:\b\d{1,2}[/-]\d{1,2}[/-]\d{2,4}\b|\b\d{4}[/-]\d{1,2}[/-]\d{1,2}\b|\b(?:date\s+of\s+birth|dob|uhid|mrn|ipd|opd|pid|ssn|aadha?ar|passport|reg\s*no|patient\s*id|mobile|phone|email|address|pincode|zip\s*code)\b)/i,
];
const SALUT_RE = /\b(?:mr|mrs|ms|miss|shri|smt|kumari|patient)\b/i;
const ALPHA_RE = /^[A-Za-z]+(?:[-'/][A-Za-z]+)*(?:\s+[A-Za-z]+(?:[-'/][A-Za-z]+)*)*$/;

function validateRule(fRaw, tRaw) {
  const cl = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
  const from = cl(fRaw), to = cl(tRaw);
  for (const v of [from, to]) {
    if (v.length < 2 || v.length > 80) return errR(v.length < 2 ? 'PHI_PHRASE_TOO_SHORT' : 'PHI_PHRASE_TOO_LONG', 'Invalid length');
    if (/\d/.test(v)) return errR('PHI_CONTAINS_DIGITS', 'No digits');
    if (BAD_RE[0].test(v)) return errR('PHI_EMAIL_OR_URL', 'Blocked');
    if (BAD_RE[1].test(v)) return errR('PHI_IDENTIFIER_PATTERN', 'Blocked');
    if (SALUT_RE.test(v.replace(/\./g, ' '))) return errR('PHI_PERSON_SALUTATION', 'Blocked');
    if (!ALPHA_RE.test(v)) return errR('PHI_NON_ALPHABETIC', 'Letters only');
  }
  if (from === to) return errR('RULE_IDENTICAL', 'Identical');
  if (violatesNegationGuard(from, to)) return errR('NEGATION_GUARD_BLOCKED', 'Negation blocked');
  if (isLasaProtected(from, to)) return errR('LASA_PROTECTED_PAIR', `LASA: ${from}/${to}`);
  return { ok: true, from, to };
}

function normRules(list) {
  const out = [], seen = new Map();
  for (const r of Array.isArray(list) ? list : []) {
    const from = cleanStr(r?.from ?? r?.from_phrase), to = cleanStr(r?.to ?? r?.to_phrase);
    if (!from || !to) continue;
    const rec = { ...(r.id != null ? { id: r.id } : {}), from, to, specialtyPack: cleanStr(r.specialtyPack ?? r.specialty_pack), source: String(r.source || 'manual'), ...(r.updatedAt || r.updated_at ? { updatedAt: String(r.updatedAt || r.updated_at) } : {}) };
    const k = from.toLowerCase();
    if (seen.has(k)) out[seen.get(k)] = rec;
    else if (out.length < 500) { seen.set(k, out.length); out.push(rec); }
  }
  return out;
}

async function loadProfStore() {
  if (actProf !== undefined && rulesMap !== null) return { active: actProf, map: rulesMap };
  const r = await storageGet([PROF_KEY, RULES_KEY]).catch(() => ({}));
  actProf = r?.[PROF_KEY]?.profileId ? r[PROF_KEY] : null;
  rulesMap = r?.[RULES_KEY] && typeof r[RULES_KEY] === 'object' ? { ...r[RULES_KEY] } : {};
  return { active: actProf, map: rulesMap };
}

async function saveProf(p) {
  actProf = p?.profileId ? { ...p } : null;
  await (actProf ? ss({ [PROF_KEY]: actProf }) : storageRemove([PROF_KEY]).catch(() => {}));
}

const pubProf = (a, rules = []) =>
  !a?.profileId
    ? { isGuest: true, profileId: '', displayName: 'Guest', specialtyPack: '', hasPin: false, termsVersion: 0, ruleCount: 0, allowSelfService: allowSelfSvc, lastSyncedAt: null }
    : { isGuest: false, profileId: a.profileId, displayName: a.displayName || a.profileId, specialtyPack: a.specialtyPack || '', hasPin: !!a.hasPin, termsVersion: Number(a.termsVersion || 1), ruleCount: Array.isArray(rules) ? rules.length : Number(a.ruleCount || 0), allowSelfService: allowSelfSvc, lastSyncedAt: a.lastSyncedAt || null, hasToken: !!a.profileToken };

async function getDocState() {
  const { active, map } = await loadProfStore();
  if (!active?.profileId) return { activeInternal: null, doctorProfile: pubProf(null), personalRules: [] };
  const personalRules = normRules(map[active.profileId.toLowerCase()]?.rules || active.personalRules);
  return { activeInternal: active, doctorProfile: pubProf(active, personalRules), personalRules };
}

async function broadcastAll(tabMsg, rtMsg) {
  if (rtMsg) sendRuntimeMessage(rtMsg).catch(() => {});
  for (const t of await tabsQuery({}).catch(() => [])) if (t?.id) tabsSendMessage(t.id, tabMsg).catch(() => {});
}

async function broadcastProf() {
  const { doctorProfile, personalRules } = await getDocState();
  await broadcastAll({ type: 'OOSAI_DOCTOR_PROFILE_UPDATED', doctorProfile, personalRules }, { type: 'DOCTOR_PROFILE_CHANGED', doctorProfile, personalRules });
  refreshHotwords().catch(() => {});
}

async function commitRules(active, data = {}, res = null) {
  const rules = normRules(data.rules), termsVersion = Number(data.termsVersion ?? active.termsVersion ?? 1), etag = res?.headers?.get?.('etag') || data.etag || '';
  const upd = { ...active, termsVersion, etag, lastSyncedAt: nowIso() };
  await saveProf(upd);
  const { map } = await loadProfStore(), k = active.profileId.toLowerCase();
  map[k] = { profileId: k, displayName: upd.displayName || k, specialtyPack: upd.specialtyPack || '', hasPin: !!upd.hasPin, termsVersion, etag, rules, cachedAt: nowIso() };
  rulesMap = map;
  await ss({ [RULES_KEY]: map });
  await broadcastProf();
  return { profile: pubProf(upd, rules), termsVersion, etag, rules };
}

async function authFetch(urlPath, { method = 'GET', extraHeaders = {}, body, timeoutMs = 6000 } = {}) {
  const cfg = await loadCfg().catch(() => ({}));
  let sess = await ensureActiveSession({ autoEnroll: true, ...telem(cfg, resolveEff(cfg)) });
  if (!sess?.accessToken) { const e = new Error('Offline or unenrolled'); e.code = 'OFFLINE_OR_UNENROLLED'; throw e; }
  const base = validateIntranetBackendUrl(await getBackendUrl()), id = await getOrCreateDeviceIdentity(cfg.workstationName || '');
  const req = (tok) => fetchTimed(`${base}${urlPath}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-OOSAI-Device-Id': id.deviceId, 'X-OOSAI-Browser-Fingerprint': id.browserFingerprint, 'X-OOSAI-Browser': `${id.browserFamily}/${id.browserVersion}`, 'X-OOSAI-Extension-Version': id.extensionVersion, Authorization: `Bearer ${tok}`, ...extraHeaders },
    ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  }, timeoutMs);
  let res = await req(sess.accessToken);
  if (res.status === 401) {
    const code = String((typeof res.clone === 'function' ? await res.clone().json().catch(() => ({})) : {})?.code || '');
    if (!(code === 'INVALID_PIN' || code === 'PIN_REQUIRED' || code.startsWith('PROFILE_TOKEN') || (urlPath.includes('/profiles/select') && !code))) {
      let rec = sess.refreshToken ? await refreshAuthSession().catch(() => null) : null;
      if (!rec?.accessToken) { await clearAuthSession().catch(() => {}); rec = await ensureActiveSession({ autoEnroll: true, ...telem(cfg, resolveEff(cfg)) }); }
      if (rec?.accessToken) res = await req(rec.accessToken);
    }
  }
  if (res.status === 403 && typeof res.clone === 'function' && (await res.clone().json().catch(() => ({})))?.code === 'DEVICE_REVOKED') await clearAuthSession().catch(() => {});
  return res;
}

async function apiJson(path, opts = {}, fail = 'REQUEST_FAILED') {
  const res = await authFetch(path, opts), data = await res.json().catch(() => ({}));
  return { res, data, ok: res.ok, err: res.ok ? null : errR(data.code || fail, data.error || `HTTP ${res.status}`, { status: res.status }) };
}

const getFormCached = async () => formPack?.entries ? formPack : (formPack = await loadCachedFormularyPack());
const getFormTerms = async (sp = '', lim = 40) => extractTopFormularyPromptTerms((await getFormCached().catch(() => null))?.entries || [], sp, lim);

const syncFormulary = ({ force = false, specialty = '' } = {}) => once('form', force || !!specialty, async () => {
  const cached = await getFormCached(), q = specialty ? `?specialty=${encodeURIComponent(specialty.trim())}` : '';
  try {
    const res = await authFetch(`/api/v1/formulary/pack${q}`, { extraHeaders: !force && !specialty && cached?.etag ? { 'If-None-Match': cached.etag } : {}, timeoutMs: 10_000 });
    if (res.status === 304) return { ok: true, notModified: true, ...(formPack = await saveCachedFormularyPack({ ...cached, syncedAt: nowIso() })) };
    const d = await res.json().catch(() => ({}));
    if (!res.ok) return { ok: false, status: res.status, error: d.error || `HTTP ${res.status}`, ...cached };
    const entries = Array.isArray(d.entries) ? d.entries : [], meta = { version: Number(d.version || cached.version || 1), etag: res.headers?.get?.('etag') || d.etag || '', count: Number(d.count ?? entries.length), entries };
    return specialty ? { ok: true, notModified: false, ...meta, syncedAt: nowIso() } : { ok: true, notModified: false, ...(formPack = await saveCachedFormularyPack(meta)) };
  } catch (e) { return { ok: true, offline: true, warning: e?.message || 'Offline', ...cached }; }
});

async function broadcastV2(cfg, eff) {
  const prefs = { liveTypingStyle: cfg.liveTypingStyle, noiseSuppression: cfg.noiseSuppression, clinicalLlmEnabled: cfg.clinicalLlmEnabled, modelProfile: cfg.modelProfile };
  await broadcastAll({ type: 'OOSAI_V2_PREFS_UPDATED', prefs }, { type: 'V2_PREFS_UPDATED', prefs });
  off('SET_CONFIG', { liveTypingStyle: cfg.liveTypingStyle, noiseSuppression: !!cfg.noiseSuppression, clinicalLlmEnabled: !!(eff?.clinicalLlmEnabled ?? cfg.clinicalLlmEnabled), clinicalLlmModelId: eff?.llmModel || DEF_LLM, formularyPromptTerms: await getFormTerms('', 40).catch(() => []) }, { createIfMissing: false }).catch(() => {});
}

async function handleTemplates(action, msg) {
  const { activeInternal: act } = await getDocState(), pid = cleanStr(msg.profileId || act?.profileId).toLowerCase(), key = pid || '_guest', hdrs = pHdr(act?.profileToken);
  const saveEmit = async (list) => {
    const saved = await saveCachedVoiceTemplates(key, list);
    await broadcastAll({ type: 'OOSAI_VOICE_TEMPLATES_UPDATED', profileId: pid, templates: saved }, { type: 'VOICE_TEMPLATES_UPDATED', profileId: pid, templates: saved });
    return saved;
  };
  if (action === 'GET') {
    if (!pid) return { ok: true, guest: true, profileId: '', templates: await loadCachedVoiceTemplates(key) };
    try {
      const { res, data, ok, err } = await apiJson(pUrl(pid, '/templates'), { extraHeaders: hdrs }, 'GET_TEMPLATES_FAILED');
      if (!ok) return { ...err, profileId: pid, templates: await loadCachedVoiceTemplates(pid) };
      return { ok: true, profileId: pid, etag: res.headers?.get?.('etag') || data.etag || '', templates: await saveCachedVoiceTemplates(pid, data.templates || []) };
    } catch (e) { return { ok: true, offline: true, warning: e?.message || 'Offline', profileId: pid, templates: await loadCachedVoiceTemplates(pid) }; }
  }
  if (action === 'SAVE') {
    const tpl = normalizeVoiceTemplateRecord(msg.template || msg);
    if (!tpl) return errR('INVALID_TEMPLATE', 'Trigger/macro and text required.');
    const cur = await loadCachedVoiceTemplates(key);
    if (!pid) {
      const item = { ...tpl, id: tpl.id || `local-${Date.now()}`, scope: 'local' };
      return { ok: true, guest: true, savedLocally: true, template: item, templates: await saveEmit([...cur.filter((t) => String(t.id) !== String(item.id) && (!item.macro || t.macro !== item.macro)), item]) };
    }
    const { data, ok, err } = await apiJson(pUrl(pid, '/templates'), { method: 'POST', extraHeaders: hdrs, body: { ...(tpl.id != null ? { id: tpl.id } : {}), title: tpl.title, trigger: tpl.trigger, macro: tpl.macro, dotMacro: tpl.macro, text: tpl.text, specialty: tpl.specialty || '' } }, 'SAVE_TEMPLATE_FAILED');
    if (!ok) return err;
    const list = await saveEmit(Array.isArray(data.templates) ? data.templates : [...cur.filter((t) => String(t.id) !== String(data.template?.id ?? tpl.id)), data.template || tpl]);
    return { ok: true, profileId: pid, template: normalizeVoiceTemplateRecord(data.template || tpl), templates: list };
  }
  const tid = msg.templateId ?? msg.id;
  if (tid == null || !cleanStr(tid)) return errR('MISSING_TEMPLATE_ID', 'Template ID required.');
  const cur = await loadCachedVoiceTemplates(key);
  if (!pid) return { ok: true, guest: true, deletedTemplateId: tid, templates: await saveEmit(cur.filter((t) => String(t.id) !== String(tid))) };
  const { data, ok, err } = await apiJson(pUrl(pid, `/templates/${encodeURIComponent(String(tid))}`), { method: 'DELETE', extraHeaders: hdrs }, 'DELETE_TEMPLATE_FAILED');
  return ok ? { ok: true, profileId: pid, deletedTemplateId: data.deletedTemplateId ?? tid, templates: await saveEmit(Array.isArray(data.templates) ? data.templates : cur.filter((t) => String(t.id) !== String(tid))) } : err;
}

async function syncDoctorRules({ force = false } = {}) {
  const { activeInternal: act, personalRules: pr } = await getDocState();
  if (!act?.profileId || !act?.profileToken) return { ok: true, guest: !act?.profileId, rules: pr, termsVersion: act?.termsVersion || 0 };
  try {
    const res = await authFetch(pUrl(act.profileId, '/rules'), { extraHeaders: { ...pHdr(act.profileToken), ...(!force && act.etag ? { 'If-None-Match': act.etag } : {}) } });
    if (res.status === 304) { const u = { ...act, lastSyncedAt: nowIso() }; await saveProf(u); return { ok: true, notModified: true, profile: pubProf(u, pr), termsVersion: Number(u.termsVersion || 1), rules: pr }; }
    const d = await res.json().catch(() => ({}));
    return res.ok ? { ok: true, notModified: false, ...(await commitRules(act, d, res)) } : { ok: false, status: res.status, code: d.code || (res.status === 401 ? 'PROFILE_TOKEN_EXPIRED' : 'SYNC_FAILED'), error: d.error || `HTTP ${res.status}`, profile: pubProf(act, pr), termsVersion: Number(act.termsVersion || 1), rules: pr };
  } catch (e) { return { ok: true, offline: true, warning: e?.message || 'Offline', profile: pubProf(act, pr), termsVersion: Number(act.termsVersion || 1), rules: pr }; }
}

const pinned = (e) => [...new Set([...(e?.streamingOnly ? [] : [e?.sttModel]), ...(e?.enableLiveStreaming ? [e?.streamModel || DEF_STREAM] : []), ...(e?.clinicalLlmEnabled && e?.llmModel ? [e.llmModel] : []), e?.vadModel, e?.nerModel, e?.embedModel, e?.vectorsModel].filter(Boolean))];
const sttArgs = (cfg, eff, msg = {}) => {
  const modelId = msg.modelId || eff.sttModel || cfg.whisperModel;
  return { modelId, variantKey: msg.variantKey !== undefined ? msg.variantKey : (!msg.modelId || msg.modelId === eff.sttModel) ? eff.sttVariant || null : null, budgetMB: msg.budgetMB ?? eff.budgetMB ?? cfg.maxClientModelBudgetMB ?? DEF_MB, pinnedModelIds: Array.isArray(msg.pinnedModelIds) ? msg.pinnedModelIds : [...new Set([...(eff.streamingOnly ? [] : [modelId]), ...pinned(eff)].filter(Boolean))] };
};
const probePol = (cfg = {}, slow = {}, ov = {}) => ({ modelProfile: cfg.modelProfile, nerModel: cfg.nerModel, enableSemanticLinking: cfg.enableSemanticLinking, maxClientModelBudgetMB: cfg.maxClientModelBudgetMB, webgpuTooSlow: !!(cfg.webgpuTooSlow || slow.globalWebgpuTooSlow), webgpuTooSlowByAdapter: { ...(slow.byAdapter || {}), ...(cfg.webgpuTooSlowByAdapter || {}) }, ...ov });

const probeHw = (cfg = {}, { refresh = false } = {}) => (!refresh && cachedHw ? Promise.resolve(cachedHw) : once('hw', false, async () => {
  try {
    const res = await sttOff('PROBE_HARDWARE', { policy: probePol(cfg, await readSlowGpu().catch(() => ({}))) });
    const hw = res?.ok ? res.hardware || res : null;
    if (hw && ('webgpuAvailable' in hw || 'optimalWasmThreads' in hw)) { cachedHw = hw; if (!lastBackend && hw.webgpuAvailable !== undefined) lastBackend = hw.webgpuAvailable ? 'webgpu' : 'wasm'; return cachedHw; }
  } catch {}
  return cachedHw || {};
}));

const resolveWithProbe = async (cfg = {}, { allowProbe = true } = {}) => resolveEff(cfg, cachedHw || (allowProbe ? await probeHw(cfg, { refresh: true }).catch(() => null) : null) || {});

function nlpArgs(backendUrl, cfg, eff, ov = {}) {
  const raw = ov.nerModel ?? eff?.nerModel ?? cfg?.nerModel ?? 'auto', sem = !!(ov.enableSemanticLinking ?? eff?.includeEmbed ?? cfg?.enableSemanticLinking);
  return { backendUrl: backendUrl || cfg?.serverUrl || '', nerModel: raw && raw !== 'auto' ? getModelSpec(raw)?.id || raw : BIO_NER, enableSemanticLinking: sem, ...(sem ? { embedModel: ov.embedModel || eff?.embedModel || 'MaunikG/SapBERT-from-PubMedBERT-fulltext-ONNX', vectorsModel: ov.vectorsModel || eff?.vectorsModel || 'catalog-vectors/v1' } : {}), budgetMB: ov.budgetMB ?? eff?.budgetMB ?? cfg?.maxClientModelBudgetMB ?? DEF_MB, pinnedModelIds: Array.isArray(ov.pinnedModelIds) ? ov.pinnedModelIds : pinned(eff) };
}

const auditOutbox = new AuditOutbox({
  sendBatchFn: (events) => sendAuditBatch(events),
  isAuthenticatedFn: async () => !!((await getAuthSession().catch(() => null))?.accessToken || (await loadEffectiveConfig().catch(() => null))?.configured),
  flushDelayMs: 250, baseBackoffMs: 1000, maxBackoffMs: 60_000,
});

const allHosts = (ex = allowedDoms) => [...BUILD_HOSTS, ...(Array.isArray(ex) ? ex : [])];
function evalTabUrl(raw, doms = allowedDoms) {
  const s = cleanStr(raw);
  if (!s) return { allowed: false, hostname: '', reason: 'No active web page.' };
  let u; try { u = new URL(s); } catch { return { allowed: false, hostname: '', reason: 'Unsupported URL.' }; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { allowed: false, hostname: u.hostname || '', reason: 'HTTP/HTTPS only.' };
  return isAllowedEmrHost(u.hostname, allHosts(doms)) ? { allowed: true, hostname: u.hostname, reason: '' } : { allowed: false, hostname: u.hostname, reason: `Site (${u.hostname}) not allowed by IT policy.` };
}

async function checkSender(sender, { requireInternal = false } = {}) {
  const id = getExtensionId(), origin = getExtensionOrigin();
  const r1 = validateExtensionSender(sender, id, { requireInternal, allowedEmrHosts: allHosts(), ownExtensionOrigin: origin });
  if (r1.ok || r1.reason !== 'NON_INTRANET_EMR_TAB') return r1;
  const cfg = await loadEffectiveConfig().catch(() => null);
  if (cfg?.allowedDomains) allowedDoms = cfg.allowedDomains;
  return validateExtensionSender(sender, id, { requireInternal, allowedEmrHosts: allHosts(), ownExtensionOrigin: origin });
}

async function syncDynScripts() {
  const cfg = await loadEffectiveConfig().catch(() => null);
  if (!cfg) return { registered: 0 };
  allowedDoms = cfg.allowedDomains || [];
  if (!extApi?.scripting?.registerContentScripts) return { registered: 0, unsupported: true };
  const perm = [];
  for (const pat of new Set(allowedDoms.flatMap((d) => domainToMatchPatterns(d)))) { try { if (await extApi?.permissions?.contains?.({ origins: [pat] })) perm.push(pat); } catch {} }
  try { if ((await extApi.scripting.getRegisteredContentScripts?.({ ids: [DYN_ID] }))?.length) await extApi.scripting.unregisterContentScripts({ ids: [DYN_ID] }); } catch {}
  if (!perm.length) return { registered: 0 };
  try { await extApi.scripting.registerContentScripts([{ id: DYN_ID, matches: perm, js: ['content/contentMain.js'], runAt: 'document_idle', persistAcrossSessions: true }]); return { registered: perm.length, matches: perm }; }
  catch (e) { return { registered: 0, error: e?.message || String(e) }; }
}

async function triggerMode(tab, mode, source = 'hotkey') {
  if (!tab?.id) return errR('NO_ACTIVE_TAB', 'No active tab.');
  const cfg = await loadEffectiveConfig().catch(() => ({ allowedDomains: [] }));
  allowedDoms = cfg.allowedDomains || [];
  const chk = evalTabUrl(tab.url, allowedDoms);
  if (!chk.allowed) return errR('SITE_NOT_ALLOWED', chk.reason);
  let alive = !!(await tabsSendMessage(tab.id, { type: 'OOSAI_PING' }).catch(() => null))?.ok;
  if (!alive) {
    if (!extApi?.scripting?.executeScript) return errR('SCRIPTING_UNAVAILABLE', 'Cannot inject script.');
    try {
      await extApi.scripting.executeScript({ target: { tabId: tab.id }, files: ['content/contentMain.js'] });
      for (const end = Date.now() + 1800; Date.now() < end; ) { if ((await tabsSendMessage(tab.id, { type: 'OOSAI_PING' }).catch(() => null))?.ok) break; await new Promise((r) => setTimeout(r, 50)); }
    } catch (e) { return errR('INJECTION_FAILED', e?.message || String(e)); }
  }
  try { return { ok: true, ...(await tabsSendMessage(tab.id, { type: 'OOSAI_TRIGGER_MODE', mode, source })) }; }
  catch (e) { return { ok: false, error: e?.message || 'Trigger failed' }; }
}

const bootstrapSilently = () => once('boot', false, async () => {
  try {
    const cfg = await loadCfg();
    allowedDoms = cfg.allowedDomains || [];
    await syncDynScripts().catch(() => {});
    if (!cfg.configured) return { configured: false, enrolled: false };
    const eff = await resolveWithProbe(cfg, { allowProbe: !!extApi?.offscreen?.createDocument });
    const sess = await ensureActiveSession({ autoEnroll: true, ...telem(cfg, eff) });
    if (!sess?.accessToken) return { configured: true, enrolled: false };
    fetchCentralTerms().catch(() => {}); syncTermBundle(false).catch(() => {}); syncFormulary().catch(() => {});
    syncDoctorRules().catch(() => {}); checkUpdate().catch(() => {}); syncCatalogs(false).catch(() => {}); auditOutbox.flush().catch(() => {});
    if (cfg.autoPreloadModels && !autoPreloaded && extApi?.offscreen?.createDocument) {
      autoPreloaded = true;
      getBackendUrl().then(async (backendUrl) => {
        const e = resolveEff(cfg, await probeHw(cfg).catch(() => ({})));
        await sttOff('WARMUP_STT', { backendUrl, ...sttArgs(cfg, e), ...streamOpts(e) });
        if (cfg.enableMedicalExtraction !== false) await sttOff('INIT_NLP', { ensureCache: true, ...nlpArgs(backendUrl, cfg, e) }).catch(() => {});
      }).catch(() => {});
    }
    return { configured: true, enrolled: true, device: sess.device, modelProfile: eff.profileId };
  } catch { return { configured: false, enrolled: false }; }
});

bootstrapSilently().catch(() => {});
extApi?.runtime?.onInstalled?.addListener(() => bootstrapSilently().catch(() => {}));
extApi?.runtime?.onStartup?.addListener(() => bootstrapSilently().catch(() => {}));
extApi?.storage?.onChanged?.addListener((_c, a) => { if (a === 'managed') bootstrapSilently().catch(() => {}); });
extApi?.commands?.onCommand?.addListener(async (c) => {
  const tabs = await tabsQuery({ active: true, currentWindow: true });
  if (tabs[0]) await triggerMode(tabs[0], c === 'toggle-dictation-panel' ? 'dictation-panel' : 'voice-typing', 'hotkey').catch(() => {});
});
extApi?.tabs?.onRemoved?.addListener((tabId) => {
  if (!(typeof __OOSAI_USE_OFFSCREEN__ === 'boolean' && __OOSAI_USE_OFFSCREEN__) && clearCaptureTabIfMatches(tabId)) {
    try { offPort?.disconnect(); } catch {}
    offPort = null; offPortAt = 0;
    if (activeMic?.tabId) { const p = activeMic; activeMic = null; emitMic(p.tabId, { kind: 'session_stopped', sessionId: p.sessionId, reason: 'capture_tab_closed' }); }
    return;
  }
  if (activeMic?.tabId === tabId) { activeMic = null; off('MIC_ABORT', {}, { createIfMissing: false }).catch(() => {}); }
});

async function ensureOffscreen() {
  if (!extApi?.offscreen?.createDocument) return false;
  const url = extApi.runtime.getURL('offscreen/offscreen.html');
  if (typeof extApi.runtime.getContexts === 'function' && (await extApi.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'], documentUrls: [url] })).length) return true;
  if (creatingOff) { await creatingOff; return true; }
  creatingOff = extApi.offscreen.createDocument({ url: 'offscreen/offscreen.html', reasons: ['USER_MEDIA', 'WORKERS'], justification: 'Offline local browser audio & clinical AI' });
  try { await creatingOff; } catch (e) { if (!String(e?.message || '').includes('single offscreen')) throw e; } finally { creatingOff = null; }
  return true;
}

async function sendOffscreen(payload, { createIfMissing = true } = {}) {
  if (await ensureOffscreen()) return sendRuntimeMessage({ ...payload, target: 'offscreen' });
  if (typeof __OOSAI_USE_OFFSCREEN__ === 'boolean' && __OOSAI_USE_OFFSCREEN__) return errR('OFFSCREEN_UNAVAILABLE', 'Offscreen unavailable');
  if (!createIfMissing && getCaptureTabId() === null) return payload.type === 'OFFSCREEN_MIC_GET_STATE' ? { ok: true, active: false, micActive: false, state: 'IDLE' } : { ok: true };
  const tabId = await ensureCaptureTab({ activate: false });
  if (!tabId) return errR('CAPTURE_TAB_UNAVAILABLE', 'Capture tab unavailable');
  const res = await tabsSendMessage(tabId, { ...payload, target: 'capture-tab' }).catch((e) => ({ ok: false, error: e?.message || String(e) }));
  if (res?.code === 'MIC_PERMISSION_REQUIRED') await tabsUpdate(tabId, { active: true }).catch(() => {});
  return res;
}
const off = (t, r = {}, o) => sendOffscreen({ type: `OFFSCREEN_${t}`, ...r }, o);
const sttOff = (t, r = {}) => sendOffscreen({ type: `OFFSCREEN_${t}`, ...r }, { createIfMissing: true });

const getOffPort = () => {
  if (offPort && !pendStreams.size && !activeMic && Date.now() - offPortAt > 210_000) { try { offPort.disconnect(); } catch {} offPort = null; offPortAt = 0; }
  if (offPort) return Promise.resolve(offPort);
  return once('port', false, async () => {
    let port = null;
    if (await ensureOffscreen()) port = offPort || extApi.runtime.connect({ name: 'oosai-offscreen-stt' });
    else if (!(typeof __OOSAI_USE_OFFSCREEN__ === 'boolean' && __OOSAI_USE_OFFSCREEN__)) {
      const tid = await ensureCaptureTab({ activate: false });
      if (tid) port = offPort || (typeof extApi?.tabs?.connect === 'function' ? extApi.tabs.connect(tid, { name: 'oosai-offscreen-stt' }) : extApi.runtime.connect({ name: 'oosai-offscreen-stt' }));
    }
    if (!port || port === offPort) return port;
    port.onMessage.addListener((m) => { if (m?.op === 'STREAM_RESULT') { const e = pendStreams.get(m.requestId); pendStreams.delete(m.requestId); if (e) try { e.clientPort.postMessage({ ...m, requestId: e.clientReqId }); } catch {} } });
    port.onDisconnect.addListener(() => {
      if (offPort === port) { offPort = null; offPortAt = 0; }
      for (const [id, e] of pendStreams) { pendStreams.delete(id); try { e.clientPort.postMessage({ op: 'STREAM_RESULT', requestId: e.clientReqId, ok: false, error: 'Port disconnected' }); } catch {} }
    });
    offPort = port; offPortAt = Date.now();
    return port;
  });
};

async function getCatState(force = false) {
  if (!force && catState?.bundle?.prescriptions?.length) return catState;
  const b = await loadCatalogBundle();
  if (catState && catState.version === b.version && catState.etag === b.etag && catState.bundle.prescriptions.length === b.prescriptions.length) return catState;
  return (catState = { version: b.version, etag: b.etag, bundle: b, index: buildCatalogBundleIndex(b) });
}

const getTermBundle = async () => termBundle || (termBundle = await loadTerminologyBundle());

const syncTermBundle = (force = false) => once('term', force, async () => {
  const c = await getTermBundle(), cfg = await loadCfg().catch(() => ({}));
  if (!(await ensureActiveSession({ autoEnroll: true, ...telem(cfg, resolveEff(cfg)) }))?.accessToken) return { synced: false, reason: 'offline-or-unenrolled', bundle: c };
  try {
    const res = await fetchTerminologyBundle(force ? '' : c?.etag || '');
    if (res.notModified) return { synced: true, notModified: true, bundle: c };
    if (res.bundle) { await saveTerminologyBundle(res.bundle); termBundle = res.bundle; lastLexKey = ''; return { synced: true, notModified: false, bundle: res.bundle }; }
    return { synced: false, bundle: c };
  } catch (e) { return { synced: false, error: e?.message || String(e), bundle: c }; }
});

const parseUrl = (u = '') => { try { const p = new URL(u); return { hostname: p.hostname || '', pathname: p.pathname || '/' }; } catch { return { hostname: '', pathname: '/' }; } };

function scopeTerms(b, { tabUrl = '', tabTitle = '', workstationName = '', overridePackKey = '' } = {}) {
  if (!b || typeof b !== 'object') return null;
  const rt = resolveSpecialtyRouting(b, { ...parseUrl(tabUrl), workstationName, title: tabTitle, overridePackKey });
  const activePackKeys = rt?.activePackKeys?.length ? rt.activePackKeys : [GM, 'hospital-masters', 'custom-hospital'];
  const set = new Set([...activePackKeys, 'custom-hospital']);
  return {
    version: b.version, etag: b.etag, checksumSha256: b.checksumSha256, publishedAt: b.publishedAt, config: b.config,
    packs: (b.packs || []).filter((p) => p && p.enabled !== false && p.enabled !== 0).map((p) => { const pk = p.packKey || p.pack_key; return { packKey: pk, displayName: p.displayName || p.display_name || pk, enabled: !!p.enabled, source: p.source, promptTerms: set.has(pk) ? p.promptTerms || p.prompt_terms || [] : [] }; }),
    routingRules: b.routingRules || [],
    rules: (b.rules || []).filter((r) => r && r.status !== 'disabled' && ((r.ruleType || r.rule_type) === 'lasa_block' || set.has(r.packKey || r.pack_key || GM))),
    lasaBlocklist: b.lasaBlocklist || [], activePackKeys, primaryPack: rt?.primaryPack || activePackKeys[0] || GM, scoped: true,
  };
}

async function computeHotwords(cfg, sender, ov = '') {
  const [b, { personalRules }] = await Promise.all([getTermBundle().catch(() => null), getDocState()]);
  const out = ['FULL STOP', 'COMMA', 'QUESTION MARK', 'NEW LINE', 'NEW PARAGRAPH', 'SCRATCH THAT', 'STOP DICTATION', 'STOP RECORDING'];
  for (const r of personalRules) if (r?.to || r?.to_phrase) out.push(r.to || r.to_phrase);
  if (b && b.config?.mode !== 'OFF') {
    const id = await getOrCreateDeviceIdentity(cfg?.workstationName || '').catch(() => null);
    const set = new Set(resolveSpecialtyRouting(b, { ...parseUrl(sender?.url || sender?.tab?.url || ''), workstationName: cfg?.workstationName || id?.workstationName || '', title: sender?.tab?.title || '', overridePackKey: ov })?.activePackKeys || [GM]);
    for (const p of b.packs || []) if (set.has(p?.packKey || p?.pack_key)) out.push(...(p.promptTerms || p.prompt_terms || []));
    for (const r of b.rules || []) if (set.has(r?.packKey || r?.pack_key || GM) && (r?.ruleType || r?.rule_type) !== 'lasa_block') { const t = r?.toPhrase || r?.to_phrase || r?.to; if (t) out.push(t); }
  }
  for (const r of cfg?.effectiveTermCorrections || []) if (r?.to) out.push(r.to);
  return out.slice(0, 220);
}

async function refreshHotwords(sender = null, ov = '') {
  if (!loadedStt.streamReady && !activeMic) return;
  const cfg = await loadEffectiveConfig().catch(() => null);
  if (cfg) await off('UPDATE_STREAM_HOTWORDS', { hotwords: await computeHotwords(cfg, sender, ov).catch(() => []) }, { createIfMissing: false }).catch(() => {});
}

async function whisperPrompt(cfg, sender, { overridePackKey = '', customPrompt = '', formularyPromptTerms = [] } = {}) {
  if (customPrompt?.trim()) return customPrompt.trim().slice(0, 360);
  const [b, { personalRules }] = await Promise.all([getTermBundle(), getDocState()]);
  if (!b || b.config?.mode === 'OFF') return buildWhisperVocabularyPrompt(cfg.effectiveTermCorrections, 320, { personalRules });
  const id = await getOrCreateDeviceIdentity(cfg.workstationName || '').catch(() => null);
  const rt = resolveSpecialtyRouting(b, { ...parseUrl(sender?.url || sender?.tab?.url || ''), workstationName: cfg.workstationName || id?.workstationName || '', title: sender?.tab?.title || '', overridePackKey });
  return buildSpecialtyWhisperPrompt(b, rt, cfg.effectiveTermCorrections, 560, { personalRules, formularyPromptTerms });
}

async function buildLex(sender, cfg, ov = '') {
  const [cat, tb, id] = await Promise.all([getCatState().catch(() => null), getTermBundle().catch(() => null), getOrCreateDeviceIdentity(cfg?.workstationName || '').catch(() => null)]);
  const masterBundle = cat?.bundle || null;
  const terminologyBundle = tb ? scopeTerms(tb, { tabUrl: sender?.url || sender?.tab?.url || '', tabTitle: sender?.tab?.title || '', workstationName: cfg?.workstationName || id?.workstationName || '', overridePackKey: ov }) : null;
  return { masterBundle, terminologyBundle, key: JSON.stringify([masterBundle?.version || 0, masterBundle?.etag || '', terminologyBundle?.version || 0, terminologyBundle?.etag || '', terminologyBundle?.activePackKeys || []]) };
}

async function syncCatalogs(force = false) {
  const cfg = await loadCfg().catch(() => ({})), cached = await loadCatalogBundle();
  if (!(await ensureActiveSession({ autoEnroll: true, ...telem(cfg, resolveEff(cfg)) }))?.accessToken) return { synced: false, reason: 'offline', cached };
  try {
    const res = await fetchMasterBundle(force ? 0 : cached.version, force ? '' : cached.etag);
    if (res.notModified) return { synced: true, notModified: true, cached };
    await saveCatalogBundle(res.bundle);
    catState = { version: res.bundle.version, etag: res.bundle.etag, bundle: res.bundle, index: buildCatalogBundleIndex(res.bundle) };
    lastLexKey = '';
    return { synced: true, notModified: false, cached: res.bundle };
  } catch (e) { return { synced: false, error: e.message, cached }; }
}

async function matchClinical(cleanedData) {
  let st = await getCatState();
  if (!st.bundle.prescriptions.length) { await syncCatalogs(true); st = await getCatState(true); }
  let normalized = normalizeClinicalDataWithCatalogs(cleanedData, st.bundle, st.index), aug = false, liveSearchCount = 0, work = null;
  for (const [uk, ck, mw, mc] of [['unmatchedMedications', 'prescriptions', 2, 3], ['unmatchedInvestigations', 'investigations', 3, 2], ['unmatchedDiagnoses', 'diagnoses', 3, 3]]) {
    for (const it of normalized[uk] || []) {
      const term = String(it.spokenName || '').split(/\s+/).slice(0, mw).join(' ').trim();
      if (term.length < mc) continue;
      liveSearchCount++;
      const live = await searchMasterCatalogApi(ck, term).catch(() => null);
      if (!live?.items?.length) continue;
      if (!work) work = { prescriptions: [...st.bundle.prescriptions], investigations: [...st.bundle.investigations], diagnoses: [...st.bundle.diagnoses] };
      const seen = new Set(work[ck].map((x) => `${x.id ?? ''}:${String(x.name || '').toLowerCase()}`));
      for (const h of live.items) { const k = `${h.id ?? ''}:${String(h.name || '').toLowerCase()}`; if (!seen.has(k)) { seen.add(k); work[ck].push(h); aug = true; } }
    }
  }
  if (aug && work) normalized = normalizeClinicalDataWithCatalogs(cleanedData, work);
  return { normalized, liveSearchCount, catalogVersion: st.version };
}

async function ensureSessionFast(ms = 1200, opts = {}) {
  const c = await getAuthSession().catch(() => null);
  return c?.accessToken && (!c.expiresAt || c.expiresAt > Date.now() + 30_000) ? c : raceTo(ensureActiveSession({ autoEnroll: true, ...opts }), ms, c);
}

const formSummary = (p) => ({ version: Number(p?.version || 0), count: Number(p?.count || 0), etag: String(p?.etag || ''), syncedAt: p?.syncedAt || null });
const devFallback = (s, cfg, id) => s?.device || { deviceId: id.deviceId, workstationName: cfg.workstationName || id.workstationName, browserFamily: id.browserFamily, browserVersion: id.browserVersion };
const streamOpts = (eff, ov = {}) => { const sm = ov.streamModelId || eff.streamModel || DEF_STREAM; return { enableLiveStreaming: !!(ov.enableLiveStreaming ?? eff.enableLiveStreaming), enableWhisperPolishOnPause: !!(ov.enableWhisperPolishOnPause ?? eff.enableWhisperPolishOnPause), streamingOnly: !!eff.streamingOnly, streamModelId: sm, streamVariant: ov.streamVariant || (/moonshine/i.test(sm) ? 'cpu-q8' : eff.streamVariant || 'cpu-int8') }; };
const modelCfg = (cfg, eff, fp, pre = '') => {
  const k = (n) => (pre ? `${pre}${n[0].toUpperCase()}${n.slice(1)}` : n);
  return { [k('sttModel')]: eff.sttModel, [k('sttVariant')]: eff.sttVariant, [k('streamModel')]: eff.streamModel || null, [k('enableLiveStreaming')]: !!eff.enableLiveStreaming, [k('enableWhisperPolishOnPause')]: !!eff.enableWhisperPolishOnPause, [k('streamingOnly')]: !!eff.streamingOnly, [k('nerModel')]: eff.nerModel, effectiveProfileId: eff.profileId, formularySummary: formSummary(fp), ...(pre ? {} : { defaultMode: cfg.defaultMode, whisperModel: cfg.whisperModel, modelProfile: cfg.modelProfile, enableMedicalExtraction: cfg.enableMedicalExtraction, enableSemanticLinking: cfg.enableSemanticLinking, maxClientModelBudgetMB: cfg.maxClientModelBudgetMB, micProfile: cfg.micProfile, liveTypingStyle: cfg.liveTypingStyle, noiseSuppression: cfg.noiseSuppression, clinicalLlmEnabled: cfg.clinicalLlmEnabled }) };
};
const activeTab = async () => (await tabsQuery({ active: true, currentWindow: true }))[0];
const requireInternal = (sc) => (sc.kind !== 'internal' && !isLoopbackHost(sc.hostname) ? errR('INTERNAL_EXTENSION_PAGE_REQUIRED', 'Forbidden') : null);
const reqProf = async () => { const { activeInternal: a } = await getDocState(); return !a?.profileId || !a.profileToken ? { err: errR('NO_ACTIVE_PROFILE', 'Select profile online.') } : { act: a }; };

extApi.runtime.onConnect.addListener((cp) => {
  if (cp?.name !== 'oosai-stt-stream') return;
  const map = new Map();
  let chain = Promise.resolve(), ok = null;
  cp.onMessage.addListener((m) => {
    if (!m?.op) return;
    chain = chain.then(async () => {
      if (ok === null) ok = (await checkSender(cp.sender)).ok;
      if (!ok) { try { cp.disconnect(); } catch {} return; }
      const { op, requestId } = m;
      if (op === 'STREAM_START') {
        bootstrapSilently().catch(() => {});
        const [backendUrl, cfg] = await Promise.all([getBackendUrl(), loadCfg()]);
        const eff = await resolveWithProbe(cfg), initialPrompt = m.skipPrompt ? '' : await whisperPrompt(cfg, cp.sender, { overridePackKey: m.specialtyPack || '', customPrompt: m.initialPrompt || '' });
        const port = await getOffPort();
        if (!port) { cp.postMessage({ op: 'STREAM_RESULT', requestId, ok: false, error: 'STT host unavailable' }); return; }
        const iid = `st-${nextSid++}`;
        map.set(requestId, iid); pendStreams.set(iid, { clientPort: cp, clientReqId: requestId });
        port.postMessage({ op: 'STREAM_START', requestId: iid, backendUrl, ...sttArgs(cfg, eff, m), initialPrompt, skipPrompt: !!m.skipPrompt });
        return;
      }
      const iid = map.get(requestId);
      if (!iid) return;
      if (op === 'STREAM_CHUNK') offPort?.postMessage({ op: 'STREAM_CHUNK', requestId: iid, pcmBase64: m.pcmBase64 });
      else if (op === 'STREAM_ABORT') { map.delete(requestId); pendStreams.delete(iid); try { offPort?.postMessage({ op: 'STREAM_ABORT', requestId: iid }); } catch {} }
      else if (op === 'STREAM_FINALIZE') { map.delete(requestId); if (offPort) offPort.postMessage({ op: 'STREAM_FINALIZE', requestId: iid }); else { pendStreams.delete(iid); cp.postMessage({ op: 'STREAM_RESULT', requestId, ok: false, error: 'Port unavailable' }); } }
    }).catch((e) => { try { cp.postMessage({ op: 'STREAM_RESULT', requestId: m.requestId, ok: false, error: e?.message || String(e) }); } catch {} });
  });
  cp.onDisconnect.addListener(() => { for (const iid of map.values()) { pendStreams.delete(iid); try { offPort?.postMessage({ op: 'STREAM_ABORT', requestId: iid }); } catch {} } map.clear(); });
});

const PASS_MIC = { PAUSE_LIVE_DICTATION: 'MIC_PAUSE', RESUME_LIVE_DICTATION: 'MIC_RESUME', RESTART_LIVE_DICTATION: 'MIC_RESTART', GET_LIVE_MIC_STATE: 'MIC_GET_STATE' };
const ACK_ONLY = new Set(['STT_RUNTIME_UPDATED', 'DOCTOR_PROFILE_CHANGED', 'V2_PREFS_UPDATED', 'VOICE_TEMPLATES_UPDATED', 'MODEL_DOWNLOAD_PROGRESS']);

async function dispatch(msg, sender, sc) {
  if (PASS_MIC[msg.type]) return off(PASS_MIC[msg.type], {}, { createIfMissing: false });
  if (ACK_ONLY.has(msg.type)) return { ok: true };

  switch (msg.type) {
    case 'OFFSCREEN_MIC_EVENT': {
      const ev = msg.event;
      if (ev?.kind === 'stt_ready') {
        const so = !!(ev.streaming && ev.whisperReady === false);
        publishStt({ ...(so ? {} : { sttReady: true, modelId: ev.modelId, runtimeBackend: ev.runtimeBackend, sttThreads: ev.sttThreads, degradedFromWebGpu: ev.degradedFromWebGpu, degradedReason: ev.degradedReason }), ...(ev.streaming !== undefined ? { streaming: !!ev.streaming } : {}), ...(ev.streamModelId || ev.streamReady ? { streamReady: !!(ev.streamReady ?? true), ...(ev.streamModelId ? { streamModelId: ev.streamModelId } : {}) } : {}) });
        if (ev.degradedReason === SLOW_R) await setSlowGpu(true);
      }
      if (ev && activeMic?.tabId) {
        if (ev.kind === 'session_stopped' && activeMic.sessionId === ev.sessionId) activeMic = null;
        emitMic(activeMic?.tabId, ev);
      }
      return { ok: true };
    }
    case 'OFFSCREEN_MIC_HEALTH':
      emitMic(activeMic?.tabId, { kind: 'mic_health', type: 'OFFSCREEN_MIC_HEALTH', sessionId: msg.sessionId || activeMic?.sessionId, status: msg.status || 'good', rms: Number(msg.rms || 0), snrDb: Number(msg.snrDb || 0), clippedRatio: Number(msg.clippedRatio || 0) });
      return { ok: true };

    case 'OPEN_OPTIONS_PAGE':
      try { if (extApi?.runtime?.openOptionsPage) await extApi.runtime.openOptionsPage(); else openExtTab('options/options.html'); return { ok: true }; }
      catch (e) { return openExtTab('options/options.html') ? { ok: true } : { ok: false, error: e?.message || String(e) }; }

    case 'OPEN_UPDATE_PAGE': {
      const raw = (await loadEffectiveConfig().catch(() => ({})))?.serverUrl || (await getBackendUrl().catch(() => ''));
      if (!raw) return { ok: false, error: 'Server URL not configured.' };
      const url = `${validateIntranetBackendUrl(raw)}/update`;
      await tabsCreate({ url, active: true });
      return { ok: true, url };
    }
    case 'CHECK_EXTENSION_UPDATE': return { ok: true, updateStatus: await checkUpdate({ force: !!msg.force }) };
    case 'MIC_PERMISSION_GRANTED': await saveUserPrefs({ micPermissionGranted: true }); return { ok: true };

    case 'GET_POPUP_STATE':
    case 'GET_STATUS': {
      const cfg = await loadCfg();
      allowedDoms = cfg.allowedDomains || [];
      const sess = await ensureSessionFast(1200, telem(cfg, resolveEff(cfg)));
      if (sess?.accessToken) auditOutbox.flush().catch(() => {});
      const [backendUrl, id, cats, tb, fp, auditOutboxPending, doc, upd, slow] = await Promise.all([
        getBackendUrl().catch(() => cfg.serverUrl || ''), getOrCreateDeviceIdentity(cfg.workstationName || ''), loadCatalogBundle(),
        getTermBundle(), getFormCached().catch(() => null), auditOutbox.getPendingCount(), getDocState(), fastUpd(), readSlowGpu(),
      ]);
      const p = await sttOff('PING', { budgetMB: cfg.maxClientModelBudgetMB }).catch(() => null);
      if (p?.ok) setLoadedStt(p);
      const hw = await probeHw(cfg, { refresh: !cachedHw }), eff = resolveEff(cfg, hw);
      const sttReady = !!(p?.ok ? p.sttReady : loadedStt.sttReady);
      const stt = { sttReady, modelId: sttReady ? (p?.modelId || loadedStt.modelId || cfg.whisperModel) : (eff.sttModel || cfg.whisperModel), sttThreads: Number(p?.sttThreads || loadedStt.sttThreads || 1), crossOriginIsolated: !!p?.crossOriginIsolated, micActive: !!(p?.micActive || activeMic), degradedFromWebGpu: !!(p?.ok ? p.degradedFromWebGpu : loadedStt.degradedFromWebGpu), degradedReason: p?.degradedReason || loadedStt.degradedReason || slow.degradedReason || null, ...(p?.runtimeBackend ? { runtimeBackend: p.runtimeBackend } : {}), ...(p?.variantKey ? { variantKey: p.variantKey } : {}) };
      const tabEv = (msg.includeActiveTab || msg.type === 'GET_POPUP_STATE') ? evalTabUrl((await tabsQuery({ active: true, currentWindow: true }))[0]?.url || '', cfg.allowedDomains) : { allowed: true, reason: '' };
      const enrolled = !!(sess?.accessToken && sess.expiresAt > Date.now());
      return {
        ok: true, configured: cfg.configured, policySource: cfg.policySource, isManaged: cfg.isManaged, enrolled, authenticated: enrolled,
        authMode: sess?.authMode || (enrolled ? 'WORKSTATION' : 'OFFLINE'), user: sess?.user || null, device: devFallback(sess, cfg, id), backendUrl,
        ...modelCfg(cfg, eff, fp), autoPreloadModels: cfg.autoPreloadModels, hardware: hw || null, cache: p?.cache || null, loadedSttInfo: { ...loadedStt },
        webgpuTooSlow: !!(slow.webgpuTooSlow || cfg.webgpuTooSlow || stt.degradedReason === SLOW_R),
        updateStatus: fmtUpd(upd, backendUrl || cfg.serverUrl || ''), doctorProfile: doc.doctorProfile, micPermissionGranted: cfg.micPermissionGranted,
        allowedDomains: cfg.allowedDomains, termCorrections: cfg.effectiveTermCorrections, activeTabAllowed: tabEv.allowed, activeTabReason: tabEv.reason, extensionVersion: getExtensionVersion(),
        catalogSummary: { version: cats.version, lastSyncAt: cats.lastSyncAt, prescriptions: cats.prescriptions.length, investigations: cats.investigations.length, diagnoses: cats.diagnoses.length },
        terminologySummary: tb ? { version: tb.version, etag: tb.etag, mode: tb.config?.mode || 'LOCAL_PACKS', passiveLearningEnabled: !!tb.config?.passiveLearningEnabled, packCount: (tb.packs || []).length, ruleCount: (tb.rules || []).length } : null,
        auditOutboxPending, ...stt,
      };
    }

    case 'GET_PAGE_CONFIG': {
      const cfg = await loadCfg();
      allowedDoms = cfg.allowedDomains || [];
      const tabUrl = sender.url || sender.tab?.url || '', chk = evalTabUrl(tabUrl, cfg.allowedDomains);
      if (!chk.allowed) return { ok: true, allowed: false, reason: chk.reason };
      bootstrapSilently().catch(() => {});
      let [tb, id, doc, fp] = await Promise.all([getTermBundle(), getOrCreateDeviceIdentity(cfg.workstationName || '').catch(() => null), getDocState(), getFormCached().catch(() => null)]);
      const voiceTemplates = await loadCachedVoiceTemplates(doc.activeInternal?.profileId || '_guest').catch(() => []);
      if (!tb && cfg.configured) { const f = await raceTo(syncTermBundle(false), 900); if (f?.bundle) tb = f.bundle; }
      else if (cfg.configured) syncTermBundle(false).catch(() => {});
      if (cfg.configured && doc.activeInternal?.profileId) syncDoctorRules().catch(() => {});
      const eff = await resolveWithProbe(cfg, { allowProbe: !!extApi?.offscreen?.createDocument }), ws = cfg.workstationName || id?.workstationName || '';
      return { ok: true, allowed: true, configured: cfg.configured, ...modelCfg(cfg, eff, fp), runtimeBackend: lastBackend || (cachedHw?.webgpuAvailable ? 'webgpu' : 'wasm'), micPermissionGranted: cfg.micPermissionGranted, workstationName: ws, termCorrections: cfg.effectiveTermCorrections, policyTermCorrections: cfg.policyTermCorrections, userTermCorrections: cfg.userTermCorrections, doctorProfile: doc.doctorProfile, personalRules: doc.personalRules, voiceTemplates, terminologyBundle: tb ? scopeTerms(tb, { tabUrl, tabTitle: sender?.tab?.title || msg.tabTitle || '', workstationName: ws, overridePackKey: msg.overridePackKey || '' }) : null, hostname: chk.hostname };
    }

    case 'GET_OPTIONS_STATE': {
      const cfg = await loadCfg();
      allowedDoms = cfg.allowedDomains || [];
      const sess = await ensureSessionFast(1200, telem(cfg, resolveEff(cfg)));
      const [id, tb, fp, managedLockedKeys, doc, upd, slow, p] = await Promise.all([
        getOrCreateDeviceIdentity(cfg.workstationName || ''), getTermBundle(), getFormCached().catch(() => null),
        getLockedKeys(), getDocState(), fastUpd(), readSlowGpu(), raceTo(sttOff('PING', { budgetMB: cfg.maxClientModelBudgetMB }), 1200),
      ]);
      if (p?.ok) setLoadedStt(p);
      const eff = await resolveWithProbe(cfg), degradedReason = loadedStt.degradedReason || slow.degradedReason || null;
      const { enrollmentKey: _r, ...safeCfg } = cfg; void _r;
      return { ok: true, ...safeCfg, managedLockedKeys, modelProfileLocked: cfg.modelProfileLocked !== undefined ? !!cfg.modelProfileLocked : managedLockedKeys.includes('modelProfile'), ...modelCfg(cfg, eff, fp, 'effective'), hardware: cachedHw, loadedSttInfo: { ...loadedStt, degradedReason }, degradedReason, webgpuTooSlow: !!(slow.webgpuTooSlow || cfg.webgpuTooSlow || degradedReason === SLOW_R), updateStatus: fmtUpd(upd, cfg.serverUrl || ''), doctorProfile: doc.doctorProfile, personalRules: doc.personalRules, enrolled: !!sess?.accessToken, terminologyBundleSummary: tb ? { version: tb.version, mode: tb.config?.mode || 'LOCAL_PACKS', passiveLearningEnabled: !!tb.config?.passiveLearningEnabled, packs: (tb.packs || []).map((x) => ({ packKey: x.packKey, displayName: x.displayName })) } : null, device: devFallback(sess, cfg, id) };
    }

    case 'SAVE_USER_PREFS': {
      const p = msg.prefs || {}, [saved, v2] = await Promise.all([saveUserPrefs(p), saveV2Prefs(p)]), cfg = await loadCfg();
      if (p.userTermCorrections !== undefined) refreshHotwords(sender).catch(() => {});
      if (p.liveTypingStyle !== undefined || p.noiseSuppression !== undefined || p.clinicalLlmEnabled !== undefined || p.modelProfile !== undefined) await broadcastV2(cfg, resolveEff(cfg)).catch(() => {});
      return { ok: true, prefs: { ...saved, liveTypingStyle: v2.liveTypingStyle, noiseSuppression: v2.noiseSuppression, clinicalLlmEnabled: v2.clinicalLlmEnabled, modelProfile: cfg.modelProfile }, effectiveTermCorrections: cfg.effectiveTermCorrections };
    }

    case 'SYNC_FORMULARY_PACK': return syncFormulary({ force: !!msg.force, specialty: cleanStr(msg.specialty) });
    case 'GET_FORMULARY_PACK': {
      let pack = await getFormCached();
      if (!pack.entries.length && (await loadEffectiveConfig().catch(() => ({})))?.configured) {
        const f = await raceTo(syncFormulary(), 1200);
        if (f?.ok && Array.isArray(f.entries)) pack = f;
      }
      return { ok: true, ...pack };
    }
    case 'GET_VOICE_TEMPLATES': return handleTemplates('GET', msg);
    case 'SAVE_VOICE_TEMPLATE': return handleTemplates('SAVE', msg);
    case 'DELETE_VOICE_TEMPLATE': return handleTemplates('DELETE', msg);
    case 'REFRESH_STREAM_HOTWORDS': await refreshHotwords(sender, msg.overridePackKey || ''); return { ok: true };

    case 'SWITCH_STT_MODEL': {
      const forbid = requireInternal(sc); if (forbid) return forbid;
      if (msg.prefs && typeof msg.prefs === 'object') await Promise.all([saveUserPrefs(msg.prefs), saveV2Prefs(msg.prefs)]);
      const [backendUrl, cfg] = await Promise.all([getBackendUrl().catch(() => ''), loadCfg()]);
      const hw = await probeHw(cfg, { refresh: !cachedHw }), retry = !!msg.forceWebGpuRetry;
      const eff = resolveEff({ ...cfg, ...(retry ? { forceWebGpuRetry: true } : {}) }, retry ? { ...hw, webgpuTooSlow: false } : hw), args = sttArgs(cfg, eff, msg);
      if (activeMic) { const prev = activeMic; activeMic = null; await off('MIC_ABORT', {}, { createIfMissing: false }).catch(() => {}); emitMic(prev.tabId, { kind: 'session_stopped', sessionId: prev.sessionId, reason: 'model_switched' }); }
      let swRes = await sttOff('SWITCH_STT', { backendUrl: backendUrl || cfg.serverUrl || '', ...args, ...streamOpts(eff), hotwords: eff.enableLiveStreaming ? await computeHotwords(cfg, sender).catch(() => []) : [], forceTerminateIfBusy: msg.forceTerminateIfBusy !== false, ...(msg.forceWebGpuRetry !== undefined ? { forceWebGpuRetry: retry } : {}) });
      if (!swRes?.ok && /Unknown (?:offscreen|capture) message:\s*OFFSCREEN_SWITCH_STT/i.test(String(swRes?.error || ''))) {
        await sttOff('DISPOSE_STT').catch(() => {});
        const ev = await sttOff('CLEAR_INACTIVE_MODELS', { activeModelIds: args.pinnedModelIds, budgetMB: args.budgetMB }).catch(() => ({ freedBytes: 0, removedModels: [] }));
        swRes = { ...(await sttOff('WARMUP_STT', { backendUrl: backendUrl || cfg.serverUrl || '', ...args })), evictedBytes: Number(ev?.freedBytes || 0), evictedModels: ev?.removedModels || [] };
      }
      const evictedBytes = Number(swRes?.evictedBytes ?? swRes?.freedBytes ?? 0), evictedModels = swRes?.evictedModels || swRes?.removedModels || [], so = !!swRes?.streamingOnly;
      const sttInfo = { sttReady: !so && !!(swRes?.sttReady ?? swRes?.ok), modelId: swRes?.modelId || loadedStt.modelId || args.modelId, runtimeBackend: swRes?.runtimeBackend || lastBackend || 'wasm', sttThreads: Number(swRes?.sttThreads || loadedStt.sttThreads || 1), degradedFromWebGpu: !!swRes?.degradedFromWebGpu, degradedReason: swRes?.degradedReason ? String(swRes.degradedReason) : null, streamReady: !!swRes?.streamReady, streamModelId: String(swRes?.streamModelId || '') };
      if (swRes?.ok) {
        publishStt({ ...sttInfo, variantKey: swRes.variantKey ?? args.variantKey, engine: swRes.engine || '', streaming: !!(swRes.streamReady || so) }, { evictedBytes, evictedModels });
        if (swRes.degradedReason === SLOW_R) await setSlowGpu(true);
        else if (swRes.runtimeBackend === 'webgpu' && !swRes.degradedFromWebGpu) { await setSlowGpu(false, adapterLbl(hw)); if (cachedHw) cachedHw = { ...cachedHw, webgpuTooSlow: false }; }
        broadcastV2(cfg, eff).catch(() => {});
      }
      return { ok: !!swRes?.ok, ...(swRes?.error ? { error: swRes.error } : {}), ...(swRes?.code ? { code: swRes.code } : {}), evictedBytes, evictedModels, ...sttInfo, streamingOnly: so, profileId: eff.profileId };
    }

    case 'GET_ACTIVE_DOCTOR_PROFILE': { const s = await getDocState(); return { ok: true, doctorProfile: s.doctorProfile, personalRules: s.personalRules }; }
    case 'LIST_DOCTOR_PROFILES': {
      const { active, map } = await loadProfStore(), activeProfile = pubProf(active, active?.profileId ? normRules(map[active.profileId.toLowerCase()]?.rules) : []);
      try {
        const { data, ok, err } = await apiJson(P_API, {}, 'LIST_PROFILES_FAILED');
        if (!ok) return { ...err, allowSelfService: allowSelfSvc, profiles: [], activeProfile };
        allowSelfSvc = data.allowSelfService !== false;
        return { ok: true, allowSelfService: allowSelfSvc, profiles: data.profiles || [], activeProfile: { ...activeProfile, allowSelfService: allowSelfSvc } };
      } catch (e) {
        const cached = Object.values(map).map((c) => ({ profileId: c.profileId, displayName: c.displayName || c.profileId, specialtyPack: c.specialtyPack || '', hasPin: !!c.hasPin, termsVersion: Number(c.termsVersion || 1), ruleCount: (c.rules || []).length, offlineCached: true }));
        return { ok: cached.length > 0, offline: true, error: e?.message || 'Offline', allowSelfService: allowSelfSvc, profiles: cached, activeProfile };
      }
    }
    case 'SELECT_DOCTOR_PROFILE': {
      const rawId = cleanStr(msg.profileId).toLowerCase();
      if (msg.guest === true || !rawId || rawId === 'guest') { await saveProf(null); await broadcastProf(); return { ok: true, guest: true, profile: pubProf(null), termsVersion: 0, rules: [] }; }
      try {
        const { res, data, ok, err } = await apiJson(`${P_API}/select`, { method: 'POST', body: { profileId: rawId, ...(msg.displayName ? { displayName: msg.displayName.trim() } : {}), ...(msg.specialtyPack ? { specialtyPack: msg.specialtyPack.trim() } : {}), ...(msg.pin ? { pin: cleanStr(msg.pin) } : {}), ...(msg.createIfMissing !== undefined ? { createIfMissing: !!msg.createIfMissing } : {}) } }, 'SELECT_PROFILE_FAILED');
        if (!ok) { const r = Number(data.retryAfterSec || res.headers?.get?.('retry-after') || 0); return { ...err, ...(r > 0 ? { retryAfterSec: Math.ceil(r) } : {}) }; }
        const p = data.profile || {}, rec = { profileId: cleanStr(p.profileId || rawId).toLowerCase(), displayName: cleanStr(p.displayName || msg.displayName || rawId), specialtyPack: cleanStr(p.specialtyPack), hasPin: !!p.hasPin, profileToken: String(data.profileToken || ''), termsVersion: Number(data.termsVersion ?? p.termsVersion ?? 1), etag: res.headers?.get?.('etag') || data.etag || '' };
        return { ok: true, created: !!data.created, ...(await commitRules(rec, { ...data, termsVersion: rec.termsVersion, etag: rec.etag }, res)) };
      } catch (e) {
        const c = (await loadProfStore()).map[rawId];
        if (c && !c.hasPin && !msg.createIfMissing) {
          const offP = { profileId: c.profileId, displayName: c.displayName || c.profileId, specialtyPack: c.specialtyPack || '', hasPin: false, profileToken: '', termsVersion: Number(c.termsVersion || 1), etag: c.etag || '', lastSyncedAt: c.cachedAt || null }, rules = normRules(c.rules);
          await saveProf(offP); await broadcastProf();
          return { ok: true, offline: true, profile: pubProf(offP, rules), termsVersion: offP.termsVersion, rules, warning: 'Offline' };
        }
        return { ok: false, offline: true, code: 'SERVER_UNREACHABLE', error: e?.message || 'Offline' };
      }
    }
    case 'SYNC_DOCTOR_RULES': return syncDoctorRules({ force: !!msg.force });
    case 'SAVE_DOCTOR_RULE': {
      const c = validateRule(msg.from, msg.to);
      if (!c.ok) return c;
      const { activeInternal: act } = await getDocState();
      if (!act?.profileId) {
        if (!msg.fallbackToLocal) return errR('NO_ACTIVE_PROFILE', 'Select a Doctor Profile first.');
        const merged = mergeTermCorrections((await loadEffectiveConfig()).userTermCorrections || [], [{ from: c.from, to: c.to }]);
        await saveUserPrefs({ userTermCorrections: merged }); await broadcastProf();
        return { ok: true, savedLocally: true, guest: true, rule: { from: c.from, to: c.to }, userTermCorrections: merged };
      }
      if (!act.profileToken) return errR('PROFILE_TOKEN_REQUIRED', 'Re-select profile online.');
      const { res, data, ok, err } = await apiJson(pUrl(act.profileId, '/rules'), { method: 'PUT', extraHeaders: pHdr(act.profileToken), body: { from: c.from, to: c.to, ...(msg.specialtyPack ? { specialtyPack: msg.specialtyPack.trim() } : {}), source: msg.source === 'inline_edit' ? 'inline_edit' : 'manual' } }, 'SAVE_RULE_FAILED');
      return ok ? { ok: true, ...(await commitRules(act, data, res)), savedCount: Number(data.savedCount ?? 1), skippedCount: Number(data.skippedCount ?? 0), warnings: data.warnings || [] } : { ...err, ...(Array.isArray(data.warnings) ? { warnings: data.warnings } : {}) };
    }
    case 'SAVE_DOCTOR_RULES_BULK': {
      const { act, err: pErr } = await reqProf(); if (pErr) return pErr;
      const inc = Array.isArray(msg.rules) ? msg.rules : [];
      if (!inc.length) return errR('EMPTY_RULES', 'No rules.');
      const san = [], lw = [];
      for (const it of inc) { const c = validateRule(it?.from, it?.to); if (c.ok) san.push({ from: c.from, to: c.to, ...(it?.specialtyPack ? { specialtyPack: it.specialtyPack.trim() } : {}), source: it?.source === 'inline_edit' ? 'inline_edit' : 'manual' }); else lw.push({ from: String(it?.from || ''), to: String(it?.to || ''), code: c.code, reason: c.error }); }
      if (!san.length) return errR('ALL_RULES_REJECTED', lw[0]?.reason || 'All rejected.', { warnings: lw });
      const { res, data, ok, err } = await apiJson(pUrl(act.profileId, '/rules'), { method: 'PUT', extraHeaders: pHdr(act.profileToken), body: { rules: san } }, 'SAVE_BULK_FAILED');
      return ok ? { ok: true, ...(await commitRules(act, data, res)), savedCount: Number(data.savedCount ?? san.length), skippedCount: Number(data.skippedCount ?? 0) + lw.length, warnings: [...lw, ...(data.warnings || [])] } : { ...err, warnings: [...lw, ...(data.warnings || [])] };
    }
    case 'DELETE_DOCTOR_RULE': {
      const { act, err: pErr } = await reqProf(); if (pErr) return pErr;
      if (msg.ruleId == null || !cleanStr(msg.ruleId)) return errR('MISSING_RULE_ID', 'Rule ID required.');
      const { res, data, ok, err } = await apiJson(pUrl(act.profileId, `/rules/${encodeURIComponent(String(msg.ruleId))}`), { method: 'DELETE', extraHeaders: pHdr(act.profileToken) }, 'DELETE_RULE_FAILED');
      return ok ? { ok: true, ...(await commitRules(act, data, res)), deletedRuleId: data.deletedRuleId ?? msg.ruleId } : err;
    }

    case 'SAVE_IT_SETUP': {
      const cur = await loadEffectiveConfig();
      if (cur.isManaged) return { ok: false, error: 'Locked by Enterprise Managed Policy' };
      const saved = await saveManualItSetup(msg.payload || {});
      allowedDoms = saved.allowedDomains || [];
      await syncDynScripts().catch(() => {});
      let enrolled = false, device = null, enrollError = '';
      const cfg = await loadCfg().catch(() => cur);
      try {
        const s = await enrollWorkstation({ backendUrl: saved.serverUrl, enrollmentKey: saved.enrollmentKey, workstationName: saved.workstationName, ...telem(cfg, await resolveWithProbe(cfg)) });
        enrolled = !!s?.accessToken; device = s?.device || null;
        fetchCentralTerms().catch(() => {}); syncTermBundle(true).catch(() => {}); syncFormulary({ force: true }).catch(() => {}); syncCatalogs(true).catch(() => {}); auditOutbox.flush({ ignoreBackoff: true }).catch(() => {});
      } catch (e) { enrollError = e?.message || String(e); }
      return { ok: true, saved, enrolled, device, enrollError };
    }
    case 'ENROLL_WORKSTATION': {
      const forbid = requireInternal(sc); if (forbid) return forbid;
      const cfg = await loadCfg();
      if (cfg.isManaged && msg.payload?.backendUrl && msg.payload.backendUrl !== cfg.serverUrl) return errR('MANAGED_POLICY_LOCKED', 'Cannot override managed serverUrl');
      const session = await enrollWorkstation({ ...telem(cfg, await resolveWithProbe(cfg)), ...(msg.payload || {}) }), sync = await syncCatalogs(true);
      await syncTermBundle(true).catch(() => {}); fetchCentralTerms().catch(() => {}); auditOutbox.flush({ ignoreBackoff: true }).catch(() => {});
      return { ok: true, session, sync };
    }
    case 'SYNC_CENTRAL_TERMS': { const [r, terminology] = await Promise.all([fetchCentralTerms().catch((e) => ({ version: 0, terms: [], error: e?.message })), syncTermBundle(true)]); return { ok: true, ...r, terminology }; }
    case 'SYNC_TERMINOLOGY_BUNDLE': return { ok: true, ...(await syncTermBundle(!!msg.force)) };
    case 'GET_TERMINOLOGY_BUNDLE': {
      const b = await getTermBundle();
      if (b && (msg.scoped || msg.tabUrl)) {
        const cfg = await loadEffectiveConfig().catch(() => null);
        return { ok: true, bundle: scopeTerms(b, { tabUrl: msg.tabUrl || sender?.url || sender?.tab?.url || '', tabTitle: msg.tabTitle || sender?.tab?.title || '', workstationName: cfg?.workstationName || '', overridePackKey: msg.overridePackKey || '' }) };
      }
      return { ok: true, bundle: b || null };
    }
    case 'RUN_TERMINOLOGY_ENGINE': {
      const cfg = await loadEffectiveConfig(), [b, { personalRules }] = await Promise.all([getTermBundle().catch(() => null), getDocState()]), lasaProtected = [];
      const rules = mergeTermCorrections(cfg.effectiveTermCorrections, personalRules).filter((r) => !violatesNegationGuard(r.from, r.to) && (!isLasaProtected(r.from, r.to, b?.lasaBlocklist) || (lasaProtected.push({ from: r.from, to: r.to, reason: 'LASA_BLOCKED' }), false)));
      const res = applyTermCorrections(String(msg.text || ''), rules);
      return { ok: true, text: res.text, originalText: String(msg.text || ''), mode: b?.config?.mode || 'OFF', autoApplied: res.applied || [], suggestions: [], lasaProtected, appliedCount: res.appliedCount || 0, latencyMs: 0 };
    }
    case 'REFINE_TERMINOLOGY_SERVER': return refineTextWithServer({ text: msg.text || '', specialtyPack: msg.specialtyPack || '', hostname: msg.hostname || sc.hostname || '', pathname: msg.pathname || '' }, Number(msg.timeoutMs || 2800));
    case 'SUBMIT_TERMINOLOGY_CANDIDATE': return submitTerminologyCandidate({ from: msg.from, to: msg.to, specialtyPack: msg.specialtyPack || GM, origin: msg.origin === 'passive_diff' ? 'passive_diff' : 'teach' });
    case 'SYNC_DYNAMIC_SCRIPTS': return { ok: true, ...(await syncDynScripts()) };
    case 'TRIGGER_ACTIVE_TAB_MODE': return triggerMode(await activeTab(), msg.mode || 'voice-typing', msg.source || 'popup');

    case 'START_LIVE_DICTATION': {
      const tabId = sender.tab?.id, cfg = await loadCfg(), eff = await resolveWithProbe(cfg);
      const backendUrl = await getBackendUrl().catch(() => cfg.serverUrl || 'http://127.0.0.1:8787'), mode = msg.mode || cfg.defaultMode || 'voice-typing';
      const sessionId = msg.sessionId || `mic-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, args = sttArgs(cfg, eff, msg);
      const formularyPromptTerms = Array.isArray(msg.formularyPromptTerms) ? msg.formularyPromptTerms.slice(0, 40) : await getFormTerms(msg.specialtyPack || '', 40).catch(() => []);
      const [initialPrompt, hotwords] = await Promise.all([
        whisperPrompt(cfg, sender, { overridePackKey: msg.specialtyPack || '', customPrompt: msg.initialPrompt || '', formularyPromptTerms }),
        eff.enableLiveStreaming && mode !== 'smart-fill' ? computeHotwords(cfg, sender, msg.specialtyPack || '').catch(() => []) : [],
      ]);
      if (activeMic?.tabId && activeMic.tabId !== tabId) { const p = activeMic; activeMic = null; emitMic(p.tabId, { kind: 'session_stopped', sessionId: p.sessionId, reason: 'superseded' }); }
      bootstrapSilently().catch(() => {});
      const res = await off('MIC_START', {
        sessionId, mode, backendUrl, ...args, micProfile: msg.micProfile || cfg.micProfile || 'standard', modelProfile: eff.profileId || cfg.modelProfile,
        initialPrompt, handsFree: !!msg.handsFree, ...streamOpts(eff, { ...msg, enableLiveStreaming: msg.enableLiveStreaming !== undefined ? !!msg.enableLiveStreaming : !!(eff.enableLiveStreaming && mode !== 'smart-fill') }),
        hotwords, noiseSuppression: msg.noiseSuppression !== undefined ? !!msg.noiseSuppression : !!cfg.noiseSuppression,
        clinicalLlmEnabled: msg.clinicalLlmEnabled !== undefined ? !!msg.clinicalLlmEnabled : !!(eff.clinicalLlmEnabled ?? cfg.clinicalLlmEnabled),
        clinicalLlmModelId: eff.llmModel || DEF_LLM, liveTypingStyle: msg.liveTypingStyle || cfg.liveTypingStyle, formularyPromptTerms,
      });
      if (res?.ok) {
        setLoadedStt(res);
        activeMic = { sessionId, tabId, mode, hostname: sc.hostname || '', startedAt: Date.now(), modelId: res.modelId || args.modelId };
        if (!cfg.micPermissionGranted) saveUserPrefs({ micPermissionGranted: true }).catch(() => {});
        return { ok: true, ...res, sessionId };
      }
      if (res?.code === 'MIC_PERMISSION_REQUIRED' && extApi?.offscreen?.createDocument && Date.now() - lastMicTabAt >= 3000) { lastMicTabAt = Date.now(); openExtTab('onboarding/mic-setup.html?autoClose=1'); }
      return res || { ok: false, error: 'Mic start failed' };
    }
    case 'SWITCH_LIVE_DICTATION_MODE': { const mode = msg.mode === 'dictation-panel' ? 'dictation-panel' : 'voice-typing', res = await off('MIC_SET_MODE', { mode }, { createIfMissing: false }); if (res?.ok && activeMic) activeMic.mode = mode; return res; }
    case 'STOP_LIVE_DICTATION': { const keepHandsFree = !!msg.keepHandsFree, res = await off('MIC_STOP', { keepHandsFree, emitResultEvent: false }, { createIfMissing: false }); if (!keepHandsFree) activeMic = null; return res; }
    case 'ABORT_LIVE_DICTATION': activeMic = null; return off('MIC_ABORT', {}, { createIfMissing: false });

    case 'LOGIN': {
      if (loginBusy) return errR('LOGIN_IN_PROGRESS', 'Sign-in in progress.');
      loginBusy = true;
      try { const cfg = await loadCfg().catch(() => ({})), session = await loginDoctor({ ...telem(cfg, resolveEff(cfg)), ...(msg.payload || {}) }), sync = await syncCatalogs(true); auditOutbox.flush({ ignoreBackoff: true }).catch(() => {}); return { ok: true, session, sync }; }
      finally { loginBusy = false; }
    }
    case 'LOGOUT': await auditOutbox.flush({ ignoreBackoff: true }).catch(() => {}); await logoutDoctor(); return { ok: true };
    case 'SET_BACKEND_URL': await setBackendUrl(msg.url); return { ok: true, backendUrl: await getBackendUrl() };
    case 'SYNC_CATALOGS': return { ok: true, ...(await syncCatalogs(!!msg.force)) };
    case 'GET_CATALOGS': return { ok: true, catalogs: (await getCatState()).bundle };
    case 'MATCH_CLINICAL_DATA': return { ok: true, ...(await matchClinical(msg.cleanedData || {})) };
    case 'SEARCH_MASTER_CATALOG': return { ok: true, ...(await searchMasterCatalogApi(msg.catalogType, msg.query)) };

    case 'WARMUP_STT': {
      const [backendUrl, cfg] = await Promise.all([getBackendUrl(), loadCfg()]), eff = resolveEff({ ...cfg, ...(msg.forceWebGpuRetry ? { forceWebGpuRetry: true } : {}) }, await probeHw(cfg, { refresh: !cachedHw })), args = sttArgs(cfg, eff, msg);
      const res = await sttOff('WARMUP_STT', { backendUrl, ...args, ...streamOpts(eff), hotwords: eff.enableLiveStreaming ? await computeHotwords(cfg, sender).catch(() => []) : [], micProfile: msg.micProfile || cfg.micProfile || 'standard', modelProfile: eff.profileId || cfg.modelProfile });
      if (res?.ok) publishStt({ ...res, sttReady: !res.streamingOnly && !!(res.sttReady ?? true) }); else if (res?.runtimeBackend) lastBackend = res.runtimeBackend;
      const nlpWarmup = res?.ok && cfg.enableMedicalExtraction !== false ? await sttOff('INIT_NLP', { ensureCache: true, ...nlpArgs(backendUrl, cfg, eff, { ...msg, pinnedModelIds: args.pinnedModelIds }) }).catch((e) => ({ ok: false, error: e?.message || String(e) })) : null;
      return { ...res, profileId: eff.profileId, ...(nlpWarmup ? { nlpWarmup } : {}) };
    }
    case 'TRANSCRIBE_PCM': {
      bootstrapSilently().catch(() => {});
      const [backendUrl, cfg] = await Promise.all([getBackendUrl(), loadCfg()]), eff = await resolveWithProbe(cfg);
      const initialPrompt = msg.skipPrompt ? '' : await whisperPrompt(cfg, sender, { overridePackKey: msg.specialtyPack || '', customPrompt: msg.initialPrompt || '' });
      const res = await sttOff('TRANSCRIBE_PCM', { pcmBase64: msg.pcmBase64, backendUrl, ...sttArgs(cfg, eff, msg), initialPrompt, skipPrompt: !!msg.skipPrompt });
      if (res?.ok) publishStt({ ...res, sttReady: true }); else if (res?.runtimeBackend) lastBackend = res.runtimeBackend;
      return res;
    }
    case 'PROBE_HARDWARE': {
      const [cfg, slow] = await Promise.all([loadCfg().catch(() => ({})), readSlowGpu().catch(() => ({}))]);
      const res = await sttOff('PROBE_HARDWARE', { policy: probePol(cfg, slow, msg.policy || {}) });
      if (res?.ok) { cachedHw = res.hardware || res; if (!lastBackend && cachedHw?.webgpuAvailable !== undefined) lastBackend = cachedHw.webgpuAvailable ? 'webgpu' : 'wasm'; }
      return res;
    }
    case 'GET_MODEL_CACHE_STATUS': return sttOff('CACHE_STATUS', { budgetMB: msg.budgetMB ?? (await loadCfg()).maxClientModelBudgetMB ?? DEF_MB });
    case 'CLEAR_INACTIVE_MODELS': { const cfg = await loadCfg(), eff = await resolveWithProbe(cfg); return sttOff('CLEAR_INACTIVE_MODELS', { activeModelIds: Array.isArray(msg.activeModelIds) ? msg.activeModelIds : pinned(eff), budgetMB: msg.budgetMB ?? cfg.maxClientModelBudgetMB ?? DEF_MB }); }
    case 'CANCEL_MODEL_DOWNLOAD': return sttOff('CANCEL_DOWNLOAD');
    case 'DISPOSE_NLP_WORKER': return requireInternal(sc) || sttOff('DISPOSE_NLP');

    case 'SYNC_LEXICON': {
      const cfg = await loadEffectiveConfig();
      let { masterBundle, terminologyBundle } = msg, key = '';
      if (masterBundle === undefined || terminologyBundle === undefined) { const lex = await buildLex(sender, cfg, msg.overridePackKey || ''); if (masterBundle === undefined) masterBundle = lex.masterBundle; if (terminologyBundle === undefined) terminologyBundle = lex.terminologyBundle; key = lex.key; }
      const res = await sttOff('SYNC_LEXICON', { masterBundle: masterBundle ?? null, terminologyBundle: terminologyBundle ?? null });
      if (res?.ok && key) lastLexKey = key;
      return res;
    }
    case 'EXTRACT_CLINICAL_ENTITIES': {
      const [backendUrl, cfg] = await Promise.all([getBackendUrl().catch(() => ''), loadCfg()]);
      if (cfg.enableMedicalExtraction === false && msg.force !== true) return { ok: true, disabled: true, entities: [], vitals: {}, findings: [], nerEngine: 'disabled', latencyMs: 0 };
      const eff = await resolveWithProbe(cfg), hasExp = msg.masterBundle !== undefined || msg.terminologyBundle !== undefined;
      const lex = hasExp ? null : await buildLex(sender, cfg, msg.overridePackKey || '');
      const pushLex = hasExp || (lex && lex.key !== lastLexKey && !!(lex.masterBundle || lex.terminologyBundle));
      const payload = { text: msg.text || '', options: msg.options || {}, ...nlpArgs(backendUrl, cfg, eff, msg), ...(hasExp ? { ...(msg.masterBundle !== undefined ? { masterBundle: msg.masterBundle } : {}), ...(msg.terminologyBundle !== undefined ? { terminologyBundle: msg.terminologyBundle } : {}) } : pushLex ? { masterBundle: lex.masterBundle, terminologyBundle: lex.terminologyBundle } : {}) };
      let res = await sttOff('EXTRACT_ENTITIES', payload);
      if (res?.ok && !res.lexiconSynced && !pushLex && lex && (lex.masterBundle || lex.terminologyBundle)) { await sttOff('SYNC_LEXICON', { masterBundle: lex.masterBundle, terminologyBundle: lex.terminologyBundle }).catch(() => {}); res = await sttOff('EXTRACT_ENTITIES', payload); }
      if (res?.ok && lex && (pushLex || res.lexiconSynced)) lastLexKey = lex.key;
      return res;
    }
    case 'AUDIT_EVENT': return { ok: true, result: await auditOutbox.enqueue(msg.event) };
    case 'FLUSH_AUDIT_OUTBOX': return { ok: true, result: await auditOutbox.flush({ ignoreBackoff: true }) };
    default: return { ok: false, error: `Unknown message: ${msg.type}` };
  }
}

extApi.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target === 'offscreen' || msg.target === 'capture-tab') return false;
  (async () => {
    const sc = await checkSender(sender, { requireInternal: INTERNAL_ONLY.has(msg.type) });
    if (!sc.ok) { sendResponse(errR(sc.reason, `Unauthorized sender (${sc.reason})`)); return; }
    try { sendResponse(await dispatch(msg, sender, sc)); }
    catch (err) { sendResponse({ ok: false, error: err?.message || String(err), ...(err?.code ? { code: err.code } : {}), ...(typeof err?.status === 'number' ? { status: err.status } : {}), ...(typeof err?.retryAfterSec === 'number' && err.retryAfterSec > 0 ? { retryAfterSec: err.retryAfterSec } : {}) }); }
  })();
  return true;
});
