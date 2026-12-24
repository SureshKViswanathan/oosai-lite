/**
 * Cross-Browser MV3 Background Coordinator (Chrome Service Worker / Firefox & Safari Background)
 * Coordinates:
 *  - Managed policy (`storage.managed`), preconfigured IT bundles, and one-time IT setup (zero doctor login!)
 *  - Silent cryptographic ECDSA P-256 workstation enrollment + device-only token refresh
 *  - Runtime intranet + IT-policy site boundary enforcement (`activeTab` on-demand injection +
 *    dynamic `scripting.registerContentScripts` for IT-approved domains; public sites stay inert)
 *  - Extension-context live microphone capture + progressive WASM Whisper (Base EN default, Tiny EN fallback)
 *    via Chrome Offscreen Document (`USER_MEDIA` + `WORKERS`) so plain-HTTP intranet apps work seamlessly
 *  - Strict sender validation on all runtime messages & ports
 *  - IndexedDB master catalog sync + in-SW inverted-index matching for OneHealth Smart Fill
 *  - Persistent batched server-side audit outbox (workstation-attributed, zero transcript text, zero audio!)
 */

import {
  extApi,
  getExtensionId,
  getExtensionOrigin,
  getExtensionVersion,
  sendRuntimeMessage,
  storageGet,
  storageManagedGet,
  storageRemove,
  storageSet,
  tabsCreate,
  tabsQuery,
  tabsSendMessage,
  tabsUpdate,
} from '../common/browserApi.js';
import {
  getAuthSession,
  clearAuthSession,
  refreshAuthSession,
  getBackendUrl,
  setBackendUrl,
  ensureActiveSession,
  enrollWorkstation,
  loginDoctor,
  logoutDoctor,
  fetchMasterBundle,
  fetchCentralTerms,
  fetchTerminologyBundle,
  refineTextWithServer,
  submitTerminologyCandidate,
  searchMasterCatalogApi,
  sendAuditBatch,
} from '../common/apiClient.js';
import {
  loadEffectiveConfig,
  resolveEffectiveSttModel,
  saveManualItSetup,
  saveUserPrefs,
} from '../common/policyConfig.js';
import { getOrCreateDeviceIdentity } from '../common/deviceIdentity.js';
import {
  loadCatalogBundle,
  saveCatalogBundle,
  loadTerminologyBundle,
  saveTerminologyBundle,
} from '../common/catalogDb.js';
import { AuditOutbox } from '../common/auditOutbox.js';
import {
  buildCatalogBundleIndex,
  normalizeClinicalDataWithCatalogs,
} from '../../../shared/catalogMatcher.js';
import {
  buildWhisperVocabularyPrompt,
  mergeTermCorrections,
  normalizeTermCorrectionList,
} from '../../../shared/termCorrections.js';
import {
  buildSpecialtyWhisperPrompt,
  buildTerminologyIndex,
  isLasaProtected,
  refineTranscriptLocally,
  resolveSpecialtyRouting,
  violatesNegationGuard,
} from '../../../shared/terminologyEngine.js';
import {
  domainToMatchPatterns,
  isAllowedEmrHost,
  isLoopbackHost,
  validateExtensionSender,
  validateIntranetBackendUrl,
} from '../../../shared/networkGuard.js';
import {
  clearCaptureTabIfMatches,
  ensureCaptureTab,
  getCaptureTabId,
} from './captureTabBridge.js';
import {
  CLIENT_CACHE_DEFAULT_BUDGET_MB,
  DEFAULT_STREAMING_MODEL_ID,
  getModelSpec,
} from '../../../shared/modelCatalog.js';

const BUILD_ALLOWED_EMR_HOSTS =
  typeof __OOSAI_ALLOWED_EMR_HOSTS__ !== 'undefined' && Array.isArray(__OOSAI_ALLOWED_EMR_HOSTS__)
    ? __OOSAI_ALLOWED_EMR_HOSTS__
    : [];

const INTERNAL_ONLY_MESSAGES = new Set([
  'SET_BACKEND_URL',
  'GET_CATALOGS',
  'GET_OPTIONS_STATE',
  'SAVE_USER_PREFS',
  'SAVE_IT_SETUP',
  'SYNC_CENTRAL_TERMS',
  'SYNC_DYNAMIC_SCRIPTS',
  'TRIGGER_ACTIVE_TAB_MODE',
  'MIC_PERMISSION_GRANTED',
  'OFFSCREEN_MIC_EVENT',
  'MODEL_DOWNLOAD_PROGRESS',
  'STT_RUNTIME_UPDATED',
  'DOCTOR_PROFILE_CHANGED',
  'CLEAR_INACTIVE_MODELS',
  'CANCEL_MODEL_DOWNLOAD',
]);

const DYNAMIC_SCRIPT_ID = 'oosai-policy-domains';
const ACTIVE_DOCTOR_PROFILE_KEY = 'oosai_active_doctor_profile_v1';
const DOCTOR_RULES_CACHE_KEY = 'oosai_doctor_rules_cache_v1';
const UPDATE_STATUS_KEY = 'oosai_update_status_v1';
const WEBGPU_TOO_SLOW_KEY = 'oosai_webgpu_too_slow_v1';
const UPDATE_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;
const PROFILE_FETCH_TIMEOUT_MS = 6000;
const MAX_PERSONAL_RULES = 500;
const MAX_PERSONAL_RULE_CHARS = 80;

let creatingOffscreen = null;
let offscreenPort = null;
let offscreenPortOpenedAt = 0;
let connectingOffscreenPort = null;
let loginInFlight = false;
let nextStreamId = 1;
const pendingOffscreenStreams = new Map();

let cachedCatalogState = null;
let cachedTerminologyBundle = null;
let terminologySyncInFlight = null;
let lastSyncedLexiconKey = '';
let cachedSwTermIndex = { key: '', index: null };
let cachedAllowedDomains = [];
let activeMicSession = null; // { sessionId, tabId, mode, hostname, startedAt, modelId }
let lastMicSetupOpenedAt = 0;
let silentBootstrapPromise = null;
let cachedHardwareProbe = null;
let hardwareProbeInFlight = null;
let lastRuntimeBackend = '';
let autoPreloadAttempted = false;
let lastLoadedSttInfo = {
  sttReady: false,
  modelId: '',
  runtimeBackend: '',
  sttThreads: 1,
  degradedFromWebGpu: false,
  degradedReason: null,
  variantKey: null,
  engine: '',
  streamReady: false,
  streamModelId: '',
  streaming: false,
};
let cachedUpdateStatus = null;
let updateCheckInFlight = null;
let updateCheckTimer = null;
let cachedActiveDoctorProfile = undefined; // undefined = not loaded from storage yet; null = Guest
let cachedDoctorRulesByProfile = null;
let lastAllowSelfService = true;

const MANAGED_LOCKABLE_KEYS = [
  'serverUrl',
  'enrollmentKey',
  'workstationName',
  'allowedDomains',
  'defaultMode',
  'whisperModel',
  'modelProfile',
  'sttModel',
  'nerModel',
  'enableMedicalExtraction',
  'enableSemanticLinking',
  'enableLiveStreaming',
  'enableWhisperPolishOnPause',
  'maxClientModelBudgetMB',
  'micProfile',
  'autoPreloadModels',
];

async function getManagedLockedKeys() {
  const managed = await storageManagedGet(null).catch(() => ({}));
  if (!managed || typeof managed !== 'object') return [];
  const lockExplicit = managed.lockModelProfile === true || managed.lockModelProfile === 'true';
  const hasManagedSttModel =
    managed.sttModel !== undefined && managed.sttModel !== null && String(managed.sttModel).trim() !== '';
  return MANAGED_LOCKABLE_KEYS.filter((k) => {
    if (managed[k] === undefined || managed[k] === null || managed[k] === '') return false;
    if (k === 'modelProfile') {
      const val = String(managed.modelProfile).trim();
      return lockExplicit || hasManagedSttModel || (val !== '' && val !== 'auto');
    }
    return true;
  });
}

function updateLoadedSttInfo(info = {}) {
  if (!info || typeof info !== 'object') return lastLoadedSttInfo;
  if (info.runtimeBackend) lastRuntimeBackend = info.runtimeBackend;
  lastLoadedSttInfo = {
    ...lastLoadedSttInfo,
    ...(info.sttReady !== undefined ? { sttReady: Boolean(info.sttReady) } : {}),
    ...(info.modelId ? { modelId: String(info.modelId) } : {}),
    ...(info.runtimeBackend ? { runtimeBackend: String(info.runtimeBackend) } : {}),
    ...(info.sttThreads !== undefined ? { sttThreads: Number(info.sttThreads || 1) } : {}),
    ...(info.degradedFromWebGpu !== undefined
      ? { degradedFromWebGpu: Boolean(info.degradedFromWebGpu) }
      : {}),
    ...(info.degradedReason !== undefined
      ? { degradedReason: info.degradedReason ? String(info.degradedReason) : null }
      : {}),
    ...(info.variantKey !== undefined ? { variantKey: info.variantKey } : {}),
    ...(info.engine ? { engine: String(info.engine) } : {}),
    ...(info.streamReady !== undefined ? { streamReady: Boolean(info.streamReady) } : {}),
    ...(info.streamModelId !== undefined ? { streamModelId: String(info.streamModelId || '') } : {}),
    ...(info.streaming !== undefined ? { streaming: Boolean(info.streaming) } : {}),
  };
  if (lastLoadedSttInfo.degradedReason === 'webgpu-too-slow') {
    persistWebGpuTooSlowFlag().catch(() => {});
  }
  return lastLoadedSttInfo;
}

async function persistWebGpuTooSlowFlag() {
  const adapterLabel = getAdapterLabelFromProbe(cachedHardwareProbe);
  const existing = (await storageGet([WEBGPU_TOO_SLOW_KEY]).catch(() => ({})))[WEBGPU_TOO_SLOW_KEY] || {};
  const byAdapter = {
    ...(existing.byAdapter && typeof existing.byAdapter === 'object' ? existing.byAdapter : {}),
    ...(adapterLabel ? { [adapterLabel]: true } : {}),
  };
  const globalTooSlow = adapterLabel ? Boolean(existing.webgpuTooSlow) : true;
  await storageSet({
    [WEBGPU_TOO_SLOW_KEY]: {
      webgpuTooSlow: globalTooSlow,
      degradedReason: 'webgpu-too-slow',
      adapterLabel,
      byAdapter,
      updatedAt: new Date().toISOString(),
    },
  }).catch(() => {});
  // When adapterLabel is known, persist per-adapter webgpuTooSlowByAdapter ONLY (never poison other GPUs globally!)
  const prefPatch = adapterLabel
    ? { webgpuTooSlowByAdapter: byAdapter }
    : { webgpuTooSlow: true };
  await saveUserPrefs(prefPatch).catch(() => {});
}

async function clearWebGpuTooSlowFlag(adapterLabel = '') {
  const cleanLabel = String(adapterLabel || getAdapterLabelFromProbe(cachedHardwareProbe) || '').trim();
  const existing = (await storageGet([WEBGPU_TOO_SLOW_KEY]).catch(() => ({})))[WEBGPU_TOO_SLOW_KEY] || {};
  const byAdapter = {
    ...(existing.byAdapter && typeof existing.byAdapter === 'object' ? existing.byAdapter : {}),
  };
  if (cleanLabel) {
    delete byAdapter[cleanLabel];
    for (const k of Object.keys(byAdapter)) {
      if (k.trim().toLowerCase() === cleanLabel.toLowerCase()) delete byAdapter[k];
    }
  }
  const hasRemainingSlowAdapters = Object.values(byAdapter).some(Boolean);
  await storageSet({
    [WEBGPU_TOO_SLOW_KEY]: {
      webgpuTooSlow: false,
      degradedReason: hasRemainingSlowAdapters ? 'webgpu-too-slow' : null,
      adapterLabel: cleanLabel,
      byAdapter,
      updatedAt: new Date().toISOString(),
    },
  }).catch(() => {});
  await saveUserPrefs({ webgpuTooSlow: false, webgpuTooSlowByAdapter: byAdapter }).catch(() => {});
}

async function readWebGpuTooSlowState(adapterLabel = '') {
  const res = await storageGet([WEBGPU_TOO_SLOW_KEY]).catch(() => ({}));
  const raw = res?.[WEBGPU_TOO_SLOW_KEY];
  if (!raw || typeof raw !== 'object') {
    return { globalWebgpuTooSlow: false, webgpuTooSlow: false, degradedReason: null, byAdapter: {} };
  }
  const byAdapter = raw.byAdapter && typeof raw.byAdapter === 'object' ? raw.byAdapter : {};
  const cleanLabel = String(adapterLabel || getAdapterLabelFromProbe(cachedHardwareProbe) || '').trim();
  const matchedAdapter = cleanLabel
    ? Boolean(
        byAdapter[cleanLabel] ||
          Object.entries(byAdapter).some(([k, v]) => Boolean(v) && k.trim().toLowerCase() === cleanLabel.toLowerCase())
      )
    : Object.values(byAdapter).some(Boolean);
  const globalWebgpuTooSlow = Boolean(raw.webgpuTooSlow);
  const webgpuTooSlow = globalWebgpuTooSlow || matchedAdapter;
  return {
    globalWebgpuTooSlow,
    webgpuTooSlow,
    degradedReason: webgpuTooSlow ? String(raw.degradedReason || 'webgpu-too-slow') : null,
    byAdapter,
  };
}

function getAdapterLabelFromProbe(probe) {
  if (!probe || typeof probe !== 'object') return '';
  if (typeof probe.adapterLabel === 'string' && probe.adapterLabel.trim()) return probe.adapterLabel.trim();
  const info = probe.adapterInfo;
  if (!info || typeof info !== 'object') return '';
  return [info.vendor, info.architecture, info.device, info.description]
    .map((x) => String(x || '').trim())
    .filter(Boolean)
    .join(' ')
    .trim();
}

// ---- Centralized Zero-Internet Extension Update Check (Semver + ETag) ----

function parseSemverParts(raw) {
  const clean = String(raw || '')
    .trim()
    .replace(/^v/i, '')
    .split('-')[0];
  if (!/^\d+(?:\.\d+){0,2}$/.test(clean)) return null;
  const parts = clean.split('.').map((n) => Number.parseInt(n, 10) || 0);
  while (parts.length < 3) parts.push(0);
  return parts;
}

function compareSemver(a, b) {
  const pa = parseSemverParts(a);
  const pb = parseSemverParts(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i++) {
    if (pa[i] > pb[i]) return 1;
    if (pa[i] < pb[i]) return -1;
  }
  return 0;
}

function isNewerSemver(serverVersion, localVersion) {
  return compareSemver(serverVersion, localVersion) > 0;
}

async function loadCachedUpdateStatus() {
  if (cachedUpdateStatus) return cachedUpdateStatus;
  const res = await storageGet([UPDATE_STATUS_KEY]).catch(() => ({}));
  if (res?.[UPDATE_STATUS_KEY] && typeof res[UPDATE_STATUS_KEY] === 'object') {
    cachedUpdateStatus = res[UPDATE_STATUS_KEY];
  }
  return cachedUpdateStatus;
}

function formatUpdateStatusForUi(cached, baseUrl = '') {
  const localVersion = getExtensionVersion();
  const serverVersion = String(cached?.serverVersion || '').trim();
  const available = Boolean(serverVersion && isNewerSemver(serverVersion, localVersion));
  const cleanBase = String(baseUrl || '').replace(/\/+$/, '');
  const updateUrl = String(cached?.updatePageUrl || (cleanBase ? `${cleanBase}/update` : '')).trim();
  return {
    available,
    localVersion,
    serverVersion,
    buildTag: String(cached?.buildTag || ''),
    publishedAt: String(cached?.publishedAt || ''),
    releaseNotes: String(cached?.releaseNotes || ''),
    updateUrl,
    checkedAt: cached?.checkedAt || null,
  };
}

function scheduleNextUpdateCheck() {
  if (updateCheckTimer) {
    clearTimeout(updateCheckTimer);
    updateCheckTimer = null;
  }
  updateCheckTimer = setTimeout(() => {
    updateCheckTimer = null;
    checkExtensionUpdate({ force: true }).catch(() => {});
  }, UPDATE_CHECK_INTERVAL_MS);
  if (typeof updateCheckTimer.unref === 'function') {
    updateCheckTimer.unref();
  }
}

async function fetchWithShortTimeout(url, options = {}, timeoutMs = 5000) {
  if (typeof AbortController !== 'function' || !timeoutMs || timeoutMs <= 0) {
    return fetch(url, options);
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error(`Request timed out after ${timeoutMs}ms`)), timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();
  try {
    return await fetch(url, { ...options, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function checkExtensionUpdate({ force = false } = {}) {
  if (!force && updateCheckInFlight) return updateCheckInFlight;
  const task = (async () => {
    const cached = await loadCachedUpdateStatus();
    const cfg = await loadEffectiveConfig().catch(() => ({}));
    const rawBase = cfg?.serverUrl || (await getBackendUrl().catch(() => ''));
    let baseUrl = '';
    if (rawBase) {
      try {
        baseUrl = validateIntranetBackendUrl(rawBase);
      } catch {
        baseUrl = '';
      }
    }
    if (!baseUrl) {
      return formatUpdateStatusForUi(cached, '');
    }

    const lastCheckedMs = cached?.checkedAt ? Date.parse(cached.checkedAt) : 0;
    const sameServer = cached?.serverUrl === baseUrl;
    if (
      !force &&
      sameServer &&
      Number.isFinite(lastCheckedMs) &&
      Date.now() - lastCheckedMs < UPDATE_CHECK_INTERVAL_MS
    ) {
      scheduleNextUpdateCheck();
      return formatUpdateStatusForUi(cached, baseUrl);
    }

    try {
      const headers = { Accept: 'application/json' };
      if (!force && sameServer && cached?.etag) {
        headers['If-None-Match'] = cached.etag;
      }
      const res = await fetchWithShortTimeout(
        `${baseUrl}/api/v1/extension/version`,
        { method: 'GET', headers, cache: 'no-cache' },
        5000
      );
      const nowIso = new Date().toISOString();
      const localVersion = getExtensionVersion();
      if (res.status === 304 && cached) {
        const next = {
          ...cached,
          serverUrl: baseUrl,
          localVersion,
          updateAvailable: isNewerSemver(cached.serverVersion, localVersion),
          updatePageUrl: `${baseUrl}/update`,
          checkedAt: nowIso,
        };
        cachedUpdateStatus = next;
        await storageSet({ [UPDATE_STATUS_KEY]: next }).catch(() => {});
        scheduleNextUpdateCheck();
        return formatUpdateStatusForUi(next, baseUrl);
      }
      if (!res.ok) {
        scheduleNextUpdateCheck();
        return formatUpdateStatusForUi(cached, baseUrl);
      }
      const data = await res.json().catch(() => null);
      if (data && typeof data === 'object' && data.version) {
        const etag = res.headers?.get?.('etag') || '';
        const serverVersion = String(data.version).trim();
        const next = {
          serverUrl: baseUrl,
          etag,
          serverVersion,
          localVersion,
          updateAvailable: isNewerSemver(serverVersion, localVersion),
          buildTag: String(data.buildTag || ''),
          publishedAt: String(data.publishedAt || ''),
          releaseNotes: String(data.releaseNotes || ''),
          artifacts: data.artifacts && typeof data.artifacts === 'object' ? data.artifacts : null,
          updatePageUrl: `${baseUrl}/update`,
          checkedAt: nowIso,
        };
        cachedUpdateStatus = next;
        await storageSet({ [UPDATE_STATUS_KEY]: next }).catch(() => {});
        scheduleNextUpdateCheck();
        return formatUpdateStatusForUi(next, baseUrl);
      }
    } catch {
      // Never block or throw if server is offline or /api/v1/extension/version is absent
    }
    scheduleNextUpdateCheck();
    return formatUpdateStatusForUi(cached, baseUrl);
  })().finally(() => {
    if (updateCheckInFlight === task) updateCheckInFlight = null;
  });
  if (!force) updateCheckInFlight = task;
  return task;
}

// ---- Roaming Per-User Doctor Profile & Personal Pronunciation Dictionary ----

const PERSONAL_EMAIL_OR_URL_RE =
  /(?:@|https?:\/\/|www\.|\b[a-z0-9-]+\.(?:com|org|net|in|gov|edu|io|co|uk|us|local|intranet)\b)/i;
const PERSONAL_DATE_RE =
  /(?:\b\d{1,2}[/-]\d{1,2}[/-]\d{2,4}\b|\b\d{4}[/-]\d{1,2}[/-]\d{1,2}\b|\bdate\s+of\s+birth\b|\bdob\b)/i;
const PERSONAL_ID_RE =
  /\b(?:uhid|mrn|ipd|opd|pid|ssn|aadhaar|aadhar|passport|reg\s*no|patient\s*id|mobile|phone|email|address|pincode|zip\s*code)\b/i;
const PERSONAL_SALUTATION_RE = /\b(?:mr|mrs|ms|miss|shri|smt|kumari|patient)\b/i;
const PERSONAL_CLEAN_RE = /^[A-Za-z]+(?:[-'/][A-Za-z]+)*(?:\s+[A-Za-z]+(?:[-'/][A-Za-z]+)*)*$/;

function validatePersonalRulePair(fromRaw, toRaw) {
  const from = String(fromRaw ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const to = String(toRaw ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  for (const [label, val] of [
    ['Spoken', from],
    ['Replacement', to],
  ]) {
    if (!val || val.length < 2) {
      return { ok: false, code: 'PHI_PHRASE_TOO_SHORT', error: `${label} phrase must be at least 2 characters` };
    }
    if (val.length > MAX_PERSONAL_RULE_CHARS) {
      return {
        ok: false,
        code: 'PHI_PHRASE_TOO_LONG',
        error: `${label} phrase must be at most ${MAX_PERSONAL_RULE_CHARS} characters`,
      };
    }
    if (/\d/.test(val)) {
      return { ok: false, code: 'PHI_CONTAINS_DIGITS', error: `${label} phrase cannot contain digits` };
    }
    if (PERSONAL_EMAIL_OR_URL_RE.test(val)) {
      return { ok: false, code: 'PHI_EMAIL_OR_URL', error: `${label} phrase cannot contain emails or URLs` };
    }
    if (PERSONAL_DATE_RE.test(val) || PERSONAL_ID_RE.test(val)) {
      return { ok: false, code: 'PHI_IDENTIFIER_PATTERN', error: `${label} phrase cannot contain patient identifiers` };
    }
    if (PERSONAL_SALUTATION_RE.test(val.replace(/\./g, ' '))) {
      return { ok: false, code: 'PHI_PERSON_SALUTATION', error: `${label} phrase cannot contain person salutations` };
    }
    if (!PERSONAL_CLEAN_RE.test(val)) {
      return {
        ok: false,
        code: 'PHI_NON_ALPHABETIC',
        error: `${label} phrase must use letters, spaces, hyphens, apostrophes, or slashes only`,
      };
    }
  }
  if (from === to) {
    return { ok: false, code: 'RULE_IDENTICAL', error: 'Spoken and replacement phrases must differ' };
  }
  if (violatesNegationGuard(from, to)) {
    return { ok: false, code: 'NEGATION_GUARD_BLOCKED', error: 'Rule cannot invert clinical negation' };
  }
  if (isLasaProtected(from, to)) {
    return {
      ok: false,
      code: 'LASA_PROTECTED_PAIR',
      error: `Blocked by ISMP LASA safety guard: "${from}" -> "${to}" cannot be silently overwritten`,
    };
  }
  return { ok: true, from, to };
}

function normalizePersonalRuleRecord(r) {
  if (!r || typeof r !== 'object') return null;
  const from = String(r.from ?? r.from_phrase ?? '').trim();
  const to = String(r.to ?? r.to_phrase ?? '').trim();
  if (!from || !to) return null;
  return {
    ...(r.id !== undefined && r.id !== null ? { id: r.id } : {}),
    from,
    to,
    specialtyPack: String(r.specialtyPack ?? r.specialty_pack ?? '').trim(),
    source: String(r.source || 'manual'),
    ...(r.updatedAt || r.updated_at ? { updatedAt: String(r.updatedAt || r.updated_at) } : {}),
  };
}

function normalizePersonalRulesList(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Map();
  for (const item of list) {
    const rec = normalizePersonalRuleRecord(item);
    if (!rec) continue;
    const key = rec.from.toLowerCase();
    if (seen.has(key)) {
      out[seen.get(key)] = rec;
    } else if (out.length < MAX_PERSONAL_RULES) {
      seen.set(key, out.length);
      out.push(rec);
    }
  }
  return out;
}

async function loadDoctorProfileStore() {
  if (cachedActiveDoctorProfile !== undefined && cachedDoctorRulesByProfile !== null) {
    return { active: cachedActiveDoctorProfile, rulesByProfile: cachedDoctorRulesByProfile };
  }
  const res = await storageGet([ACTIVE_DOCTOR_PROFILE_KEY, DOCTOR_RULES_CACHE_KEY]).catch(() => ({}));
  const rawActive = res?.[ACTIVE_DOCTOR_PROFILE_KEY];
  cachedActiveDoctorProfile =
    rawActive && typeof rawActive === 'object' && rawActive.profileId ? rawActive : null;
  const rawMap = res?.[DOCTOR_RULES_CACHE_KEY];
  cachedDoctorRulesByProfile = rawMap && typeof rawMap === 'object' ? { ...rawMap } : {};
  return { active: cachedActiveDoctorProfile, rulesByProfile: cachedDoctorRulesByProfile };
}

async function saveActiveDoctorProfile(active) {
  cachedActiveDoctorProfile = active && active.profileId ? { ...active } : null;
  if (cachedActiveDoctorProfile) {
    await storageSet({ [ACTIVE_DOCTOR_PROFILE_KEY]: cachedActiveDoctorProfile }).catch(() => {});
  } else {
    await storageRemove([ACTIVE_DOCTOR_PROFILE_KEY]).catch(() => {});
  }
}

async function saveDoctorRulesCacheEntry(profileId, entry) {
  const { rulesByProfile } = await loadDoctorProfileStore();
  const key = String(profileId || '').trim().toLowerCase();
  if (!key) return;
  rulesByProfile[key] = {
    profileId: key,
    displayName: String(entry.displayName || key),
    specialtyPack: String(entry.specialtyPack || ''),
    hasPin: Boolean(entry.hasPin),
    termsVersion: Number(entry.termsVersion || 1),
    etag: String(entry.etag || ''),
    rules: normalizePersonalRulesList(entry.rules || []),
    cachedAt: new Date().toISOString(),
  };
  cachedDoctorRulesByProfile = rulesByProfile;
  await storageSet({ [DOCTOR_RULES_CACHE_KEY]: rulesByProfile }).catch(() => {});
}

function buildPublicDoctorProfile(active, rules = []) {
  if (!active || !active.profileId) {
    return {
      isGuest: true,
      profileId: '',
      displayName: 'Guest',
      specialtyPack: '',
      hasPin: false,
      termsVersion: 0,
      ruleCount: 0,
      allowSelfService: lastAllowSelfService,
      lastSyncedAt: null,
    };
  }
  return {
    isGuest: false,
    profileId: active.profileId,
    displayName: active.displayName || active.profileId,
    specialtyPack: active.specialtyPack || '',
    hasPin: Boolean(active.hasPin),
    termsVersion: Number(active.termsVersion || 1),
    ruleCount: Array.isArray(rules) ? rules.length : Number(active.ruleCount || 0),
    allowSelfService: lastAllowSelfService,
    lastSyncedAt: active.lastSyncedAt || null,
    hasToken: Boolean(active.profileToken),
  };
}

async function getActiveDoctorState() {
  const { active, rulesByProfile } = await loadDoctorProfileStore();
  if (!active || !active.profileId) {
    return {
      activeInternal: null,
      doctorProfile: buildPublicDoctorProfile(null, []),
      personalRules: [],
    };
  }
  const cacheEntry = rulesByProfile[active.profileId.toLowerCase()];
  const personalRules = normalizePersonalRulesList(cacheEntry?.rules || active.personalRules || []);
  return {
    activeInternal: active,
    doctorProfile: buildPublicDoctorProfile(active, personalRules),
    personalRules,
  };
}

async function broadcastDoctorProfileChanged() {
  cachedSwTermIndex = { key: '', index: null };
  const { doctorProfile, personalRules } = await getActiveDoctorState();
  sendRuntimeMessage({
    type: 'DOCTOR_PROFILE_CHANGED',
    doctorProfile,
    personalRules,
  }).catch(() => {});
  const tabs = await tabsQuery({}).catch(() => []);
  for (const tab of tabs) {
    if (!tab?.id) continue;
    tabsSendMessage(tab.id, {
      type: 'OOSAI_DOCTOR_PROFILE_UPDATED',
      doctorProfile,
      personalRules,
    }).catch(() => {});
  }
  refreshActiveStreamHotwords(null, '').catch(() => {});
}

async function refreshActiveStreamHotwords(sender = null, overridePackKey = '') {
  if (!lastLoadedSttInfo.streamReady && !activeMicSession) return;
  const cfg = await loadEffectiveConfig().catch(() => null);
  if (!cfg) return;
  const hotwords = await computeStreamingHotwordsForSender(cfg, sender, { overridePackKey }).catch(() => []);
  await sendOffscreenControl(
    { type: 'OFFSCREEN_UPDATE_STREAM_HOTWORDS', hotwords },
    { createIfMissing: false }
  ).catch(() => {});
}

async function authenticatedProfileFetch(
  urlPath,
  { method = 'GET', extraHeaders = {}, body = undefined, timeoutMs = PROFILE_FETCH_TIMEOUT_MS } = {}
) {
  const cfg = await loadEffectiveConfig().catch(() => ({}));
  const eff = resolveEffectiveModelsSafe(cfg, cachedHardwareProbe || {});
  let session = await ensureActiveSession({
    autoEnroll: true,
    ...getSessionTelemetryOpts(cfg, eff),
  });
  if (!session?.accessToken) {
    const err = new Error('Workstation not enrolled or server unreachable');
    err.code = 'OFFLINE_OR_UNENROLLED';
    throw err;
  }
  const baseUrl = validateIntranetBackendUrl(await getBackendUrl());
  const identity = await getOrCreateDeviceIdentity(cfg.workstationName || '');

  const doReq = async (token) => {
    const headers = {
      'Content-Type': 'application/json',
      'X-OOSAI-Device-Id': identity.deviceId,
      'X-OOSAI-Browser-Fingerprint': identity.browserFingerprint,
      'X-OOSAI-Browser': `${identity.browserFamily}/${identity.browserVersion}`,
      'X-OOSAI-Extension-Version': identity.extensionVersion,
      Authorization: `Bearer ${token}`,
      ...extraHeaders,
    };
    return fetchWithShortTimeout(
      `${baseUrl}${urlPath}`,
      {
        method,
        headers,
        ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
      },
      timeoutMs
    );
  };

  let res = await doReq(session.accessToken);
  if (res.status === 401) {
    const clone = typeof res.clone === 'function' ? res.clone() : null;
    const errJson = clone ? await clone.json().catch(() => ({})) : {};
    const code = String(errJson?.code || '');
    const isProfileAuthError =
      code === 'INVALID_PIN' ||
      code === 'PIN_REQUIRED' ||
      code.startsWith('PROFILE_TOKEN') ||
      (urlPath.includes('/profiles/select') && !code);
    if (!isProfileAuthError) {
      let recovered = session.refreshToken ? await refreshAuthSession().catch(() => null) : null;
      if (!recovered?.accessToken) {
        await clearAuthSession().catch(() => {});
        recovered = await ensureActiveSession({
          autoEnroll: true,
          ...getSessionTelemetryOpts(cfg, eff),
        });
      }
      if (recovered?.accessToken) {
        res = await doReq(recovered.accessToken);
      }
    }
  }
  if (res.status === 403) {
    const clone = res.clone ? res.clone() : null;
    const errJson = clone ? await clone.json().catch(() => ({})) : {};
    if (errJson?.code === 'DEVICE_REVOKED') {
      await clearAuthSession().catch(() => {});
    }
  }
  return res;
}

async function syncActiveDoctorRulesInBackground({ force = false } = {}) {
  const { activeInternal, personalRules } = await getActiveDoctorState();
  if (!activeInternal?.profileId || !activeInternal?.profileToken) {
    return { ok: true, guest: !activeInternal?.profileId, rules: personalRules, termsVersion: activeInternal?.termsVersion || 0 };
  }
  const pid = activeInternal.profileId;
  const extraHeaders = { 'X-OOSAI-Profile-Token': activeInternal.profileToken };
  if (!force && activeInternal.etag) {
    extraHeaders['If-None-Match'] = activeInternal.etag;
  }
  try {
    const res = await authenticatedProfileFetch(`/api/v1/profiles/${encodeURIComponent(pid)}/rules`, {
      method: 'GET',
      extraHeaders,
    });
    if (res.status === 304) {
      const updated = { ...activeInternal, lastSyncedAt: new Date().toISOString() };
      await saveActiveDoctorProfile(updated);
      return {
        ok: true,
        notModified: true,
        profile: buildPublicDoctorProfile(updated, personalRules),
        termsVersion: Number(updated.termsVersion || 1),
        rules: personalRules,
      };
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        code: data.code || (res.status === 401 ? 'PROFILE_TOKEN_EXPIRED' : 'SYNC_FAILED'),
        error: data.error || `Failed to sync personal rules (HTTP ${res.status})`,
        profile: buildPublicDoctorProfile(activeInternal, personalRules),
        termsVersion: Number(activeInternal.termsVersion || 1),
        rules: personalRules,
      };
    }
    const nextRules = normalizePersonalRulesList(data.rules || []);
    const nextEtag = res.headers?.get?.('etag') || data.etag || '';
    const nextVersion = Number(data.termsVersion ?? activeInternal.termsVersion ?? 1);
    const updated = {
      ...activeInternal,
      termsVersion: nextVersion,
      etag: nextEtag,
      lastSyncedAt: new Date().toISOString(),
    };
    await saveActiveDoctorProfile(updated);
    await saveDoctorRulesCacheEntry(pid, {
      displayName: updated.displayName,
      specialtyPack: updated.specialtyPack,
      hasPin: updated.hasPin,
      termsVersion: nextVersion,
      etag: nextEtag,
      rules: nextRules,
    });
    await broadcastDoctorProfileChanged();
    return {
      ok: true,
      notModified: false,
      profile: buildPublicDoctorProfile(updated, nextRules),
      termsVersion: nextVersion,
      etag: nextEtag,
      rules: nextRules,
    };
  } catch (err) {
    return {
      ok: true,
      offline: true,
      warning: err?.message || 'Offline — using cached personal rules',
      profile: buildPublicDoctorProfile(activeInternal, personalRules),
      termsVersion: Number(activeInternal.termsVersion || 1),
      rules: personalRules,
    };
  }
}

function getPinnedModelsForEffective(effective) {
  return Array.from(
    new Set(
      [
        ...(effective?.streamingOnly ? [] : [effective?.sttModel]),
        ...(effective?.enableLiveStreaming ? [effective?.streamModel || DEFAULT_STREAMING_MODEL_ID] : []),
        effective?.vadModel,
        effective?.nerModel,
        effective?.embedModel,
        effective?.vectorsModel,
      ].filter(Boolean)
    )
  );
}

function getSessionTelemetryOpts(cfg = {}, effective = null) {
  const modelProfile = effective?.profileId || cfg?.modelProfile || 'auto';
  const runtimeBackend =
    lastRuntimeBackend || (cachedHardwareProbe?.webgpuAvailable ? 'webgpu' : 'wasm');
  return { modelProfile, runtimeBackend };
}

function resolveEffectiveModelsSafe(cfg = {}, probe = cachedHardwareProbe) {
  return resolveEffectiveSttModel(cfg, probe || {});
}

async function probeHardwareCached(cfg = {}, { refresh = false } = {}) {
  if (!refresh && cachedHardwareProbe) {
    return cachedHardwareProbe;
  }
  if (hardwareProbeInFlight) {
    return hardwareProbeInFlight;
  }
  const task = (async () => {
    try {
      const slowState = await readWebGpuTooSlowState().catch(() => ({
        globalWebgpuTooSlow: false,
        byAdapter: {},
      }));
      const webgpuTooSlow = Boolean(cfg.webgpuTooSlow || slowState.globalWebgpuTooSlow);
      const webgpuTooSlowByAdapter = {
        ...(slowState.byAdapter || {}),
        ...(cfg.webgpuTooSlowByAdapter && typeof cfg.webgpuTooSlowByAdapter === 'object'
          ? cfg.webgpuTooSlowByAdapter
          : {}),
      };
      const res = await runSttMessage({
        type: 'OFFSCREEN_PROBE_HARDWARE',
        policy: {
          modelProfile: cfg.modelProfile,
          nerModel: cfg.nerModel,
          enableSemanticLinking: cfg.enableSemanticLinking,
          maxClientModelBudgetMB: cfg.maxClientModelBudgetMB,
          webgpuTooSlow,
          webgpuTooSlowByAdapter,
        },
      });
      if (res?.ok) {
        const hw = res.hardware || res;
        if (hw && ('webgpuAvailable' in hw || 'optimalWasmThreads' in hw)) {
          cachedHardwareProbe = hw;
          if (!lastRuntimeBackend && cachedHardwareProbe?.webgpuAvailable !== undefined) {
            lastRuntimeBackend = cachedHardwareProbe.webgpuAvailable ? 'webgpu' : 'wasm';
          }
          return cachedHardwareProbe;
        }
      }
    } catch {}
    return cachedHardwareProbe || {};
  })().finally(() => {
    if (hardwareProbeInFlight === task) {
      hardwareProbeInFlight = null;
    }
  });
  hardwareProbeInFlight = task;
  return task;
}

async function warmupNlpForEffective(backendUrl, cfg, effective, overrides = {}) {
  if (cfg?.enableMedicalExtraction === false && overrides.force !== true) {
    return { ok: true, skipped: true, reason: 'medical-extraction-disabled' };
  }
  const rawNer = overrides.nerModel ?? effective?.nerModel ?? cfg?.nerModel ?? 'auto';
  const resolvedNer =
    rawNer && rawNer !== 'auto'
      ? getModelSpec(rawNer)?.id || rawNer
      : 'onnx-community/biomedical-ner-all-ONNX';
  const enableSemanticLinking = Boolean(
    overrides.enableSemanticLinking ?? effective?.includeEmbed ?? cfg?.enableSemanticLinking ?? false
  );
  const embedModel = enableSemanticLinking
    ? overrides.embedModel || effective?.embedModel || 'MaunikG/SapBERT-from-PubMedBERT-fulltext-ONNX'
    : undefined;
  const vectorsModel = enableSemanticLinking
    ? overrides.vectorsModel || effective?.vectorsModel || 'catalog-vectors/v1'
    : undefined;
  const budgetMB =
    overrides.budgetMB ?? effective?.budgetMB ?? cfg?.maxClientModelBudgetMB ?? CLIENT_CACHE_DEFAULT_BUDGET_MB;
  const pinnedModelIds = Array.isArray(overrides.pinnedModelIds)
    ? overrides.pinnedModelIds
    : getPinnedModelsForEffective(effective);

  return runSttMessage({
    type: 'OFFSCREEN_INIT_NLP',
    ensureCache: true,
    backendUrl: backendUrl || cfg?.serverUrl || '',
    nerModel: resolvedNer,
    enableSemanticLinking,
    ...(embedModel ? { embedModel } : {}),
    ...(vectorsModel ? { vectorsModel } : {}),
    budgetMB,
    pinnedModelIds,
  }).catch((err) => ({ ok: false, error: err?.message || String(err) }));
}

async function resolveEffectiveModelsWithProbe(cfg = {}, { allowProbe = true } = {}) {
  let probe = cachedHardwareProbe;
  if (!probe && allowProbe) {
    probe = await probeHardwareCached(cfg, { refresh: true }).catch(() => null);
  }
  return resolveEffectiveModelsSafe(cfg, probe || {});
}

const auditOutbox = new AuditOutbox({
  sendBatchFn: (events) => sendAuditBatch(events),
  // Allow configured workstations to proceed into sendAuditBatch even while offline so
  // network failures trigger exponential backoff retries instead of stalling forever!
  isAuthenticatedFn: async () => {
    const existing = await getAuthSession().catch(() => null);
    if (existing?.accessToken) return true;
    const cfg = await loadEffectiveConfig().catch(() => null);
    return Boolean(cfg?.configured);
  },
  flushDelayMs: 250,
  baseBackoffMs: 1000,
  maxBackoffMs: 60_000,
});

function getCombinedAllowedHosts(extraDomains = cachedAllowedDomains) {
  return [...BUILD_ALLOWED_EMR_HOSTS, ...(Array.isArray(extraDomains) ? extraDomains : [])];
}

function evaluateTabUrlAllowed(rawUrl, allowedDomains = cachedAllowedDomains) {
  const s = String(rawUrl || '').trim();
  if (!s) return { allowed: false, hostname: '', reason: 'No active web page.' };
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    return { allowed: false, hostname: '', reason: 'Unsupported page URL.' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      allowed: false,
      hostname: parsed.hostname || '',
      reason: 'Dictation works on hospital intranet and approved HTTP/HTTPS clinical pages.',
    };
  }
  if (!isAllowedEmrHost(parsed.hostname, getCombinedAllowedHosts(allowedDomains))) {
    return {
      allowed: false,
      hostname: parsed.hostname,
      reason: `Public site (${parsed.hostname}) is not on Hospital IT's allowed clinical domains list.`,
    };
  }
  return { allowed: true, hostname: parsed.hostname, reason: '' };
}

async function checkSenderAsync(sender, { requireInternal = false } = {}) {
  const ownId = getExtensionId();
  const ownOrigin = getExtensionOrigin();
  const first = validateExtensionSender(sender, ownId, {
    requireInternal,
    allowedEmrHosts: getCombinedAllowedHosts(),
    ownExtensionOrigin: ownOrigin,
  });
  if (first.ok || first.reason !== 'NON_INTRANET_EMR_TAB') {
    return first;
  }
  // Reload policy domains in case SW woke from idle before cachedAllowedDomains populated
  const cfg = await loadEffectiveConfig().catch(() => null);
  if (cfg?.allowedDomains) {
    cachedAllowedDomains = cfg.allowedDomains;
  }
  return validateExtensionSender(sender, ownId, {
    requireInternal,
    allowedEmrHosts: getCombinedAllowedHosts(),
    ownExtensionOrigin: ownOrigin,
  });
}

/**
 * Dynamically registers contentMain.js for IT-configured extra domains (e.g. cloud PACS/radiology)
 * whenever the extension holds host permission for those domains (via enterprise policy or user opt-in).
 */
async function syncDynamicContentScripts() {
  const cfg = await loadEffectiveConfig().catch(() => null);
  if (!cfg) return { registered: 0 };
  cachedAllowedDomains = cfg.allowedDomains || [];

  if (!extApi?.scripting?.registerContentScripts) {
    return { registered: 0, unsupported: true };
  }

  const candidateMatches = [];
  const seen = new Set();
  for (const domain of cachedAllowedDomains) {
    for (const pat of domainToMatchPatterns(domain)) {
      if (!seen.has(pat)) {
        seen.add(pat);
        candidateMatches.push(pat);
      }
    }
  }

  // Filter strictly to origins currently permitted so registerContentScripts never fails
  const permittedMatches = [];
  for (const pat of candidateMatches) {
    try {
      const hasPerm = extApi?.permissions?.contains
        ? await extApi.permissions.contains({ origins: [pat] })
        : false;
      if (hasPerm) permittedMatches.push(pat);
    } catch {}
  }

  try {
    const existing = (await extApi.scripting.getRegisteredContentScripts?.({ ids: [DYNAMIC_SCRIPT_ID] })) || [];
    if (existing.length > 0) {
      await extApi.scripting.unregisterContentScripts({ ids: [DYNAMIC_SCRIPT_ID] });
    }
  } catch {}

  if (permittedMatches.length === 0) {
    return { registered: 0 };
  }

  try {
    await extApi.scripting.registerContentScripts([
      {
        id: DYNAMIC_SCRIPT_ID,
        matches: permittedMatches,
        js: ['content/contentMain.js'],
        runAt: 'document_idle',
        persistAcrossSessions: true,
      },
    ]);
    return { registered: permittedMatches.length, matches: permittedMatches };
  } catch (err) {
    return { registered: 0, error: err?.message || String(err) };
  }
}

async function ensureContentScriptInjected(tabId, tabUrl) {
  const cfg = await loadEffectiveConfig().catch(() => ({ allowedDomains: [] }));
  cachedAllowedDomains = cfg.allowedDomains || [];

  const urlCheck = evaluateTabUrlAllowed(tabUrl, cachedAllowedDomains);
  if (!urlCheck.allowed) {
    return { ok: false, code: 'SITE_NOT_ALLOWED', error: urlCheck.reason };
  }

  // Check if contentMain.js is already running in this tab
  try {
    const ping = await tabsSendMessage(tabId, { type: 'OOSAI_PING' });
    if (ping?.ok) {
      return { ok: true, injected: false, hostname: urlCheck.hostname };
    }
  } catch {}

  if (!extApi?.scripting?.executeScript) {
    return { ok: false, code: 'SCRIPTING_UNAVAILABLE', error: 'Cannot inject dictation script on this tab.' };
  }

  try {
    await extApi.scripting.executeScript({
      target: { tabId },
      files: ['content/contentMain.js'],
    });
    // Wait deterministically for the injected content script's runtime listener & init to come online
    const deadline = Date.now() + 1800;
    while (Date.now() < deadline) {
      const ping = await tabsSendMessage(tabId, { type: 'OOSAI_PING' }).catch(() => null);
      if (ping?.ok) {
        return { ok: true, injected: true, hostname: urlCheck.hostname };
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    return { ok: true, injected: true, hostname: urlCheck.hostname };
  } catch (err) {
    return {
      ok: false,
      code: 'INJECTION_FAILED',
      error: `Unable to activate dictation on this page: ${err?.message || String(err)}`,
    };
  }
}

async function triggerModeOnTab(tab, mode, source = 'hotkey') {
  if (!tab?.id) {
    return { ok: false, code: 'NO_ACTIVE_TAB', error: 'No active tab found.' };
  }
  const inj = await ensureContentScriptInjected(tab.id, tab.url);
  if (!inj.ok) return inj;

  try {
    const res = await tabsSendMessage(tab.id, {
      type: 'OOSAI_TRIGGER_MODE',
      mode,
      source,
    });
    return { ok: true, ...res };
  } catch (err) {
    return { ok: false, error: err?.message || 'Failed to trigger dictation on active tab' };
  }
}

/**
 * Silent background workstation enrollment + catalog/term sync + outbox flush.
 * Never throws or blocks offline dictation!
 */
function bootstrapWorkstationSilently() {
  if (silentBootstrapPromise) return silentBootstrapPromise;
  const task = (async () => {
    try {
      const cfg = await loadEffectiveConfig();
      cachedAllowedDomains = cfg.allowedDomains || [];
      await syncDynamicContentScripts().catch(() => {});
      if (!cfg.configured) return { configured: false, enrolled: false };

      const effective = await resolveEffectiveModelsWithProbe(cfg, {
        allowProbe: Boolean(extApi?.offscreen?.createDocument),
      });
      const session = await ensureActiveSession({
        autoEnroll: true,
        ...getSessionTelemetryOpts(cfg, effective),
      });
      if (!session?.accessToken) {
        return { configured: true, enrolled: false };
      }

      // Sync central terms, versioned terminology packs, active doctor rules, extension updates & OneHealth master catalogs in the background (non-blocking)
      fetchCentralTerms().catch(() => {});
      syncTerminologyBundleIfAuthenticated(false).catch(() => {});
      syncActiveDoctorRulesInBackground({ force: false }).catch(() => {});
      checkExtensionUpdate({ force: false }).catch(() => {});
      syncCatalogsIfAuthenticated(false).catch(() => {});
      auditOutbox.flush().catch(() => {});

      if (cfg.autoPreloadModels && !autoPreloadAttempted && extApi?.offscreen?.createDocument) {
        autoPreloadAttempted = true;
        getBackendUrl()
          .then(async (backendUrl) => {
            const probe = await probeHardwareCached(cfg).catch(() => ({}));
            const eff = resolveEffectiveModelsSafe(cfg, probe);
            await runSttMessage({
              type: 'OFFSCREEN_WARMUP_STT',
              backendUrl,
              modelId: eff.sttModel || cfg.whisperModel,
              variantKey: eff.sttVariant || null,
              enableLiveStreaming: Boolean(eff.enableLiveStreaming),
              streamingOnly: Boolean(eff.streamingOnly),
              streamModelId: eff.streamModel || DEFAULT_STREAMING_MODEL_ID,
              streamVariant: eff.streamVariant || 'cpu-int8',
              budgetMB: eff.budgetMB ?? cfg.maxClientModelBudgetMB,
              pinnedModelIds: getPinnedModelsForEffective(eff),
            });
            if (cfg.enableMedicalExtraction !== false) {
              await warmupNlpForEffective(backendUrl, cfg, eff);
            }
          })
          .catch(() => {});
      }

      return {
        configured: true,
        enrolled: true,
        device: session.device,
        modelProfile: effective.profileId,
      };
    } catch {
      return { configured: false, enrolled: false };
    }
  })().finally(() => {
    if (silentBootstrapPromise === task) silentBootstrapPromise = null;
  });
  silentBootstrapPromise = task;
  return task;
}

// Kick off silent bootstrap on SW startup / install / policy update
bootstrapWorkstationSilently().catch(() => {});

if (extApi?.runtime?.onInstalled) {
  extApi.runtime.onInstalled.addListener(() => {
    bootstrapWorkstationSilently().catch(() => {});
  });
}
if (extApi?.runtime?.onStartup) {
  extApi.runtime.onStartup.addListener(() => {
    bootstrapWorkstationSilently().catch(() => {});
  });
}
if (extApi?.storage?.onChanged) {
  extApi.storage.onChanged.addListener((_changes, area) => {
    if (area === 'managed') {
      bootstrapWorkstationSilently().catch(() => {});
    }
  });
}

// Keyboard shortcuts (`commands` in manifest — user-customizable in browser shortcut settings)
if (extApi?.commands?.onCommand) {
  extApi.commands.onCommand.addListener(async (command) => {
    const mode = command === 'toggle-dictation-panel' ? 'dictation-panel' : 'voice-typing';
    const tabs = await tabsQuery({ active: true, currentWindow: true });
    if (tabs[0]) {
      await triggerModeOnTab(tabs[0], mode, 'hotkey').catch(() => {});
    }
  });
}

// Automatically release microphone if the active dictation tab or Firefox/Safari capture-tab closes
if (extApi?.tabs?.onRemoved) {
  extApi.tabs.onRemoved.addListener((tabId) => {
    if (!(typeof __OOSAI_USE_OFFSCREEN__ === 'boolean' && __OOSAI_USE_OFFSCREEN__)) {
      if (clearCaptureTabIfMatches(tabId)) {
        if (offscreenPort) {
          try { offscreenPort.disconnect(); } catch {}
          offscreenPort = null;
          offscreenPortOpenedAt = 0;
        }
        if (activeMicSession?.tabId) {
          const prev = activeMicSession;
          activeMicSession = null;
          tabsSendMessage(prev.tabId, {
            type: 'OOSAI_MIC_EVENT',
            event: { kind: 'session_stopped', sessionId: prev.sessionId, reason: 'capture_tab_closed' },
          }).catch(() => {});
        }
        return;
      }
    }
    if (activeMicSession && activeMicSession.tabId === tabId) {
      activeMicSession = null;
      sendOffscreenControl({ type: 'OFFSCREEN_MIC_ABORT' }, { createIfMissing: false }).catch(() => {});
    }
  });
}

async function ensureOffscreenDocument() {
  if (!extApi?.offscreen?.createDocument) {
    return false;
  }
  const offscreenUrl = extApi.runtime.getURL('offscreen/offscreen.html');

  if (typeof extApi.runtime.getContexts === 'function') {
    const existing = await extApi.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [offscreenUrl],
    });
    if (existing.length > 0) return true;
  }

  if (creatingOffscreen) {
    await creatingOffscreen;
    return true;
  }

  creatingOffscreen = extApi.offscreen.createDocument({
    url: 'offscreen/offscreen.html',
    reasons: ['USER_MEDIA', 'WORKERS'],
    justification:
      'Capture microphone inside secure extension context and run offline WASM Whisper STT & VAD locally with zero audio sent to server',
  });

  try {
    await creatingOffscreen;
  } catch (err) {
    if (!String(err?.message || '').includes('single offscreen')) {
      throw err;
    }
  } finally {
    creatingOffscreen = null;
  }
  return true;
}

async function sendOffscreenControl(payload, { createIfMissing = true } = {}) {
  const hasOffscreen = await ensureOffscreenDocument();
  if (hasOffscreen) {
    return sendRuntimeMessage({ ...payload, target: 'offscreen' });
  }
  if (typeof __OOSAI_USE_OFFSCREEN__ === 'boolean' && __OOSAI_USE_OFFSCREEN__) {
    return { ok: false, code: 'OFFSCREEN_UNAVAILABLE', error: 'Offscreen document unavailable' };
  }

  // Browsers without Chrome Offscreen API (Firefox / Safari): route live mic capture
  // through our secure extension-context capture bridge tab (onboarding/mic-setup.html?mode=capture)
  // so plain-HTTP hospital intranet apps still work with zero page-context getUserMedia!
  if (!createIfMissing && getCaptureTabId() === null) {
    if (payload.type === 'OFFSCREEN_MIC_GET_STATE') {
      return { ok: true, active: false, micActive: false, state: 'IDLE' };
    }
    return { ok: true };
  }

  const tabId = await ensureCaptureTab({ activate: false });
  if (!tabId) {
    return {
      ok: false,
      code: 'CAPTURE_TAB_UNAVAILABLE',
      error: 'Unable to start extension microphone bridge tab in this browser',
    };
  }

  const res = await tabsSendMessage(tabId, { ...payload, target: 'capture-tab' }).catch((err) => ({
    ok: false,
    error: err?.message || String(err),
  }));

  if (res?.code === 'MIC_PERMISSION_REQUIRED') {
    await tabsUpdate(tabId, { active: true }).catch(() => {});
  }
  return res;
}

async function getOrCreateOffscreenPort() {
  if (
    offscreenPort &&
    pendingOffscreenStreams.size === 0 &&
    !activeMicSession &&
    Date.now() - offscreenPortOpenedAt > 210_000
  ) {
    try { offscreenPort.disconnect(); } catch {}
    offscreenPort = null;
    offscreenPortOpenedAt = 0;
  }
  if (offscreenPort) return offscreenPort;
  if (connectingOffscreenPort) return connectingOffscreenPort;

  const task = (async () => {
    const hasOffscreen = await ensureOffscreenDocument();
    let port = null;
    if (hasOffscreen) {
      if (offscreenPort) return offscreenPort;
      port = extApi.runtime.connect({ name: 'oosai-offscreen-stt' });
    } else if (!(typeof __OOSAI_USE_OFFSCREEN__ === 'boolean' && __OOSAI_USE_OFFSCREEN__)) {
      const tabId = await ensureCaptureTab({ activate: false });
      if (!tabId) return null;
      if (offscreenPort) return offscreenPort;
      port =
        typeof extApi?.tabs?.connect === 'function'
          ? extApi.tabs.connect(tabId, { name: 'oosai-offscreen-stt' })
          : extApi.runtime.connect({ name: 'oosai-offscreen-stt' });
    }
    if (!port) return null;

    port.onMessage.addListener((msg) => {
      if (!msg || msg.op !== 'STREAM_RESULT') return;
      const entry = pendingOffscreenStreams.get(msg.requestId);
      pendingOffscreenStreams.delete(msg.requestId);
      if (!entry) return;
      try {
        entry.clientPort.postMessage({
          ...msg,
          requestId: entry.clientReqId,
        });
      } catch {}
    });
    port.onDisconnect.addListener(() => {
      if (offscreenPort === port) {
        offscreenPort = null;
        offscreenPortOpenedAt = 0;
      }
      for (const [id, entry] of pendingOffscreenStreams) {
        pendingOffscreenStreams.delete(id);
        try {
          entry.clientPort.postMessage({
            op: 'STREAM_RESULT',
            requestId: entry.clientReqId,
            ok: false,
            error: 'Offscreen STT port disconnected',
          });
        } catch {}
      }
    });
    offscreenPort = port;
    offscreenPortOpenedAt = Date.now();
    return port;
  })().finally(() => {
    if (connectingOffscreenPort === task) connectingOffscreenPort = null;
  });

  connectingOffscreenPort = task;
  return task;
}

async function runSttMessage(payload) {
  const hasOffscreen = await ensureOffscreenDocument();
  if (hasOffscreen) {
    return sendRuntimeMessage({ ...payload, target: 'offscreen' });
  }
  if (typeof __OOSAI_USE_OFFSCREEN__ === 'boolean' && __OOSAI_USE_OFFSCREEN__) {
    return { ok: false, code: 'OFFSCREEN_UNAVAILABLE', error: 'Offscreen document unavailable' };
  }

  const tabId = await ensureCaptureTab({ activate: false });
  if (!tabId) {
    return {
      ok: false,
      code: 'CAPTURE_TAB_UNAVAILABLE',
      error: 'Unable to start extension compute/microphone bridge tab in this browser',
    };
  }
  return tabsSendMessage(tabId, { ...payload, target: 'capture-tab' });
}

async function getCachedCatalogState(forceReload = false) {
  if (!forceReload && cachedCatalogState?.bundle?.prescriptions?.length) {
    return cachedCatalogState;
  }
  const bundle = await loadCatalogBundle();
  if (
    cachedCatalogState &&
    cachedCatalogState.version === bundle.version &&
    cachedCatalogState.etag === bundle.etag &&
    cachedCatalogState.bundle.prescriptions.length === bundle.prescriptions.length
  ) {
    return cachedCatalogState;
  }
  const index = buildCatalogBundleIndex(bundle);
  cachedCatalogState = {
    version: bundle.version,
    etag: bundle.etag,
    bundle,
    index,
  };
  return cachedCatalogState;
}

async function getCachedTerminologyBundle() {
  if (cachedTerminologyBundle) return cachedTerminologyBundle;
  const loaded = await loadTerminologyBundle();
  if (loaded) cachedTerminologyBundle = loaded;
  return cachedTerminologyBundle;
}

async function syncTerminologyBundleIfAuthenticated(force = false) {
  if (!force && terminologySyncInFlight) return terminologySyncInFlight;
  const task = (async () => {
    const cached = await getCachedTerminologyBundle();
    const cfg = await loadEffectiveConfig().catch(() => ({}));
    const eff = resolveEffectiveModelsSafe(cfg, cachedHardwareProbe || {});
    const session = await ensureActiveSession({
      autoEnroll: true,
      ...getSessionTelemetryOpts(cfg, eff),
    });
    if (!session?.accessToken) {
      return { synced: false, reason: 'offline-or-unenrolled', bundle: cached };
    }
    try {
      const res = await fetchTerminologyBundle(force ? '' : cached?.etag || '');
      if (res.notModified) {
        return { synced: true, notModified: true, bundle: cached };
      }
      if (res.bundle) {
        await saveTerminologyBundle(res.bundle);
        cachedTerminologyBundle = res.bundle;
        lastSyncedLexiconKey = '';
        cachedSwTermIndex = { key: '', index: null };
        return { synced: true, notModified: false, bundle: res.bundle };
      }
      return { synced: false, bundle: cached };
    } catch (err) {
      return { synced: false, error: err?.message || String(err), bundle: cached };
    }
  })().finally(() => {
    if (terminologySyncInFlight === task) terminologySyncInFlight = null;
  });
  if (!force) terminologySyncInFlight = task;
  return task;
}

function parseSenderTabUrl(tabUrl = '') {
  let hostname = '';
  let pathname = '/';
  try {
    const u = new URL(tabUrl || '');
    hostname = u.hostname || '';
    pathname = u.pathname || '/';
  } catch {}
  return { hostname, pathname };
}

/**
 * Scopes a terminologyBundle strictly to the active specialty packs resolved for the
 * sender tab (`activePackKeys` + `custom-hospital` + `lasaBlocklist` + `config`),
 * avoiding cloning 5,000-term inactive specialty rule packs into every unrelated tab.
 */
function buildScopedTerminologyBundle(
  bundle,
  { tabUrl = '', tabTitle = '', workstationName = '', overridePackKey = '' } = {}
) {
  if (!bundle || typeof bundle !== 'object') return null;

  const { hostname, pathname } = parseSenderTabUrl(tabUrl);
  const routing = resolveSpecialtyRouting(bundle, {
    hostname,
    pathname,
    workstationName,
    title: tabTitle,
    overridePackKey,
  });

  const activePackKeys = Array.isArray(routing?.activePackKeys) && routing.activePackKeys.length > 0
    ? routing.activePackKeys
    : ['general-medicine', 'hospital-masters', 'custom-hospital'];
  const activeSet = new Set([...activePackKeys, 'custom-hospital']);

  const scopedPacks = Array.isArray(bundle.packs)
    ? bundle.packs
        .filter((p) => p && p.enabled !== false && p.enabled !== 0)
        .map((p) => {
          const pk = p.packKey || p.pack_key;
          return {
            packKey: pk,
            displayName: p.displayName || p.display_name || pk,
            enabled: Boolean(p.enabled),
            source: p.source,
            promptTerms: activeSet.has(pk) ? (p.promptTerms || p.prompt_terms || []) : [],
          };
        })
    : [];

  const scopedRules = Array.isArray(bundle.rules)
    ? bundle.rules.filter((r) => {
        if (!r || r.status === 'disabled') return false;
        const rt = r.ruleType || r.rule_type;
        if (rt === 'lasa_block') return true;
        const pk = r.packKey || r.pack_key || 'general-medicine';
        return activeSet.has(pk);
      })
    : [];

  return {
    version: bundle.version,
    etag: bundle.etag,
    checksumSha256: bundle.checksumSha256,
    publishedAt: bundle.publishedAt,
    config: bundle.config,
    packs: scopedPacks,
    routingRules: Array.isArray(bundle.routingRules) ? bundle.routingRules : [],
    rules: scopedRules,
    lasaBlocklist: Array.isArray(bundle.lasaBlocklist) ? bundle.lasaBlocklist : [],
    activePackKeys,
    primaryPack: routing?.primaryPack || activePackKeys[0] || 'general-medicine',
    scoped: true,
  };
}

async function computeStreamingHotwordsForSender(cfg, sender, { overridePackKey = '' } = {}) {
  const [bundle, { personalRules }] = await Promise.all([
    getCachedTerminologyBundle().catch(() => null),
    getActiveDoctorState(),
  ]);
  // Engine enforces LASA safety & deduplication; pass spoken commands + active clinical terms
  const out = [
    'FULL STOP',
    'COMMA',
    'QUESTION MARK',
    'NEW LINE',
    'NEW PARAGRAPH',
    'SCRATCH THAT',
    'STOP DICTATION',
    'STOP RECORDING',
  ];
  for (const r of Array.isArray(personalRules) ? personalRules : []) {
    if (r?.to || r?.to_phrase) out.push(r.to || r.to_phrase);
  }
  if (bundle && bundle.config?.mode !== 'OFF') {
    const { hostname, pathname } = parseSenderTabUrl(sender?.url || sender?.tab?.url || '');
    const identity = await getOrCreateDeviceIdentity(cfg?.workstationName || '').catch(() => null);
    const routing = resolveSpecialtyRouting(bundle, {
      hostname,
      pathname,
      workstationName: cfg?.workstationName || identity?.workstationName || '',
      title: sender?.tab?.title || '',
      overridePackKey,
    });
    const activeSet = new Set(routing?.activePackKeys || ['general-medicine']);
    for (const p of Array.isArray(bundle.packs) ? bundle.packs : []) {
      if (!activeSet.has(p?.packKey || p?.pack_key)) continue;
      for (const t of p.promptTerms || p.prompt_terms || []) out.push(t);
    }
    for (const r of Array.isArray(bundle.rules) ? bundle.rules : []) {
      if (!activeSet.has(r?.packKey || r?.pack_key || 'general-medicine')) continue;
      if ((r?.ruleType || r?.rule_type) === 'lasa_block') continue;
      if (r?.toPhrase || r?.to_phrase || r?.to) out.push(r.toPhrase || r.to_phrase || r.to);
    }
  }
  for (const r of Array.isArray(cfg?.effectiveTermCorrections) ? cfg.effectiveTermCorrections : []) {
    if (r?.to) out.push(r.to);
  }
  return out.slice(0, 220);
}

async function computeWhisperPromptForSender(cfg, sender, { overridePackKey = '', customPrompt = '' } = {}) {
  if (customPrompt && typeof customPrompt === 'string' && customPrompt.trim()) {
    return customPrompt.trim().slice(0, 360);
  }
  const [bundle, { personalRules }] = await Promise.all([
    getCachedTerminologyBundle(),
    getActiveDoctorState(),
  ]);
  if (!bundle || bundle.config?.mode === 'OFF') {
    return buildWhisperVocabularyPrompt(cfg.effectiveTermCorrections, 320, { personalRules });
  }
  const { hostname, pathname } = parseSenderTabUrl(sender?.url || sender?.tab?.url || '');
  const identity = await getOrCreateDeviceIdentity(cfg.workstationName || '').catch(() => null);
  const wsName = cfg.workstationName || identity?.workstationName || '';
  const routing = resolveSpecialtyRouting(bundle, {
    hostname,
    pathname,
    workstationName: wsName,
    title: sender?.tab?.title || '',
    overridePackKey,
  });
  return buildSpecialtyWhisperPrompt(bundle, routing, cfg.effectiveTermCorrections, 260, {
    personalRules,
  });
}

async function buildLexiconSyncPayload(sender, cfg, { overridePackKey = '' } = {}) {
  const [catalogState, termBundle, identity] = await Promise.all([
    getCachedCatalogState().catch(() => null),
    getCachedTerminologyBundle().catch(() => null),
    getOrCreateDeviceIdentity(cfg?.workstationName || '').catch(() => null),
  ]);
  const masterBundle = catalogState?.bundle || null;
  const wsName = cfg?.workstationName || identity?.workstationName || '';
  const tabUrl = sender?.url || sender?.tab?.url || '';
  const tabTitle = sender?.tab?.title || '';
  const terminologyBundle = termBundle
    ? buildScopedTerminologyBundle(termBundle, {
        tabUrl,
        tabTitle,
        workstationName: wsName,
        overridePackKey,
      })
    : null;
  const key = JSON.stringify([
    masterBundle?.version || 0,
    masterBundle?.etag || '',
    terminologyBundle?.version || 0,
    terminologyBundle?.etag || '',
    terminologyBundle?.activePackKeys || [],
  ]);
  return { masterBundle, terminologyBundle, key };
}

async function runSwTerminologyEngine(cfg, sender, text, { overridePackKey = '', tabUrl = '', tabTitle = '' } = {}) {
  const [bundle, identity, { personalRules }] = await Promise.all([
    getCachedTerminologyBundle().catch(() => null),
    getOrCreateDeviceIdentity(cfg?.workstationName || '').catch(() => null),
    getActiveDoctorState(),
  ]);
  const wsName = cfg?.workstationName || identity?.workstationName || '';
  const effectiveUrl = tabUrl || sender?.url || sender?.tab?.url || '';
  const effectiveTitle = tabTitle || sender?.tab?.title || '';
  const { hostname, pathname } = parseSenderTabUrl(effectiveUrl);

  const routing = bundle
    ? resolveSpecialtyRouting(bundle, {
        hostname,
        pathname,
        workstationName: wsName,
        title: effectiveTitle,
        overridePackKey,
      })
    : {
        primaryPack: 'general-medicine',
        activePackKeys: ['general-medicine', 'hospital-masters', 'custom-hospital'],
      };

  const mode = bundle?.config?.mode || 'OFF';
  const fallbackWithPersonal = mergeTermCorrections(cfg?.effectiveTermCorrections || [], personalRules);

  const indexKey = JSON.stringify([
    bundle?.etag || bundle?.version || 0,
    mode,
    routing.primaryPack,
    routing.activePackKeys,
    cfg?.policyTermCorrections || [],
    cfg?.userTermCorrections || [],
    personalRules,
  ]);

  if (cachedSwTermIndex.key !== indexKey || !cachedSwTermIndex.index) {
    cachedSwTermIndex = {
      key: indexKey,
      index: buildTerminologyIndex(bundle, {
        primaryPack: routing.primaryPack,
        activePackKeys: routing.activePackKeys,
        policyTermCorrections: cfg?.policyTermCorrections || [],
        userTermCorrections: cfg?.userTermCorrections || [],
        personalRules,
      }),
    };
  }

  return refineTranscriptLocally(text, {
    index: cachedSwTermIndex.index,
    mode,
    personalRules,
    fallbackExactRules: fallbackWithPersonal,
  });
}

async function syncCatalogsIfAuthenticated(force = false) {
  const cfg = await loadEffectiveConfig().catch(() => ({}));
  const eff = resolveEffectiveModelsSafe(cfg, cachedHardwareProbe || {});
  const session = await ensureActiveSession({
    autoEnroll: true,
    ...getSessionTelemetryOpts(cfg, eff),
  });
  const cached = await loadCatalogBundle();
  if (!session?.accessToken) {
    return { synced: false, reason: 'offline-or-unenrolled', cached };
  }
  try {
    const res = await fetchMasterBundle(force ? 0 : cached.version, force ? '' : cached.etag);
    if (res.notModified) {
      return { synced: true, notModified: true, cached };
    }
    await saveCatalogBundle(res.bundle);
    cachedCatalogState = {
      version: res.bundle.version,
      etag: res.bundle.etag,
      bundle: res.bundle,
      index: buildCatalogBundleIndex(res.bundle),
    };
    lastSyncedLexiconKey = '';
    return { synced: true, notModified: false, cached: res.bundle };
  } catch (err) {
    return { synced: false, error: err.message, cached };
  }
}

async function matchClinicalDataInSw(cleanedData) {
  let state = await getCachedCatalogState();
  if (!state.bundle.prescriptions.length) {
    await syncCatalogsIfAuthenticated(true);
    state = await getCachedCatalogState(true);
  }

  let normalized = normalizeClinicalDataWithCatalogs(cleanedData, state.bundle, state.index);

  let augmented = false;
  let liveSearchCount = 0;
  let workingCatalogs = null;

  const ensureWorkingCatalogs = () => {
    if (!workingCatalogs) {
      workingCatalogs = {
        prescriptions: [...state.bundle.prescriptions],
        investigations: [...state.bundle.investigations],
        diagnoses: [...state.bundle.diagnoses],
      };
    }
    return workingCatalogs;
  };

  const mergeUnique = (targetArr, incoming) => {
    const seen = new Set(targetArr.map((x) => `${x.id ?? ''}:${String(x.name || '').toLowerCase()}`));
    for (const item of incoming || []) {
      const k = `${item.id ?? ''}:${String(item.name || '').toLowerCase()}`;
      if (!seen.has(k)) {
        seen.add(k);
        targetArr.push(item);
        augmented = true;
      }
    }
  };

  for (const um of normalized.unmatchedMedications || []) {
    const term = String(um.spokenName || '').split(/\s+/).slice(0, 2).join(' ').trim();
    if (term.length < 3) continue;
    liveSearchCount++;
    const live = await searchMasterCatalogApi('prescriptions', term).catch(() => null);
    if (Array.isArray(live?.items) && live.items.length > 0) {
      mergeUnique(ensureWorkingCatalogs().prescriptions, live.items);
    }
  }
  for (const ui of normalized.unmatchedInvestigations || []) {
    const term = String(ui.spokenName || '').split(/\s+/).slice(0, 3).join(' ').trim();
    if (term.length < 2) continue;
    liveSearchCount++;
    const live = await searchMasterCatalogApi('investigations', term).catch(() => null);
    if (Array.isArray(live?.items) && live.items.length > 0) {
      mergeUnique(ensureWorkingCatalogs().investigations, live.items);
    }
  }
  for (const ud of normalized.unmatchedDiagnoses || []) {
    const term = String(ud.spokenName || '').split(/\s+/).slice(0, 3).join(' ').trim();
    if (term.length < 3) continue;
    liveSearchCount++;
    const live = await searchMasterCatalogApi('diagnoses', term).catch(() => null);
    if (Array.isArray(live?.items) && live.items.length > 0) {
      mergeUnique(ensureWorkingCatalogs().diagnoses, live.items);
    }
  }

  if (augmented && workingCatalogs) {
    normalized = normalizeClinicalDataWithCatalogs(cleanedData, workingCatalogs);
  }

  return { normalized, liveSearchCount, catalogVersion: state.version };
}

function openMicOnboardingOnce() {
  const now = Date.now();
  if (now - lastMicSetupOpenedAt < 3000) return;
  lastMicSetupOpenedAt = now;
  const url = extApi?.runtime?.getURL?.('onboarding/mic-setup.html?autoClose=1');
  if (url) {
    tabsCreate({ url, active: true }).catch(() => {});
  }
}

async function ensureSessionFast(timeoutMs = 1200, telemetryOpts = {}) {
  const cached = await getAuthSession().catch(() => null);
  if (cached?.accessToken && (!cached.expiresAt || cached.expiresAt > Date.now() + 30_000)) {
    return cached;
  }
  // Start silent auto-enroll/refresh, but cap UI wait so offline servers never freeze Popup/Options!
  const enrollPromise = ensureActiveSession({ autoEnroll: true, ...telemetryOpts }).catch(() => null);
  return Promise.race([
    enrollPromise,
    new Promise((resolve) => {
      const t = setTimeout(() => resolve(cached), timeoutMs);
      if (typeof t.unref === 'function') t.unref();
    }),
  ]);
}

// Long-lived chunked PCM streaming Port (WAV upload / fallback paths — never blocks when offline!)
extApi.runtime.onConnect.addListener((clientPort) => {
  if (!clientPort || clientPort.name !== 'oosai-stt-stream') return;

  const clientReqToInternal = new Map();
  let portChain = Promise.resolve();
  let senderVerified = null;

  clientPort.onMessage.addListener((msg) => {
    if (!msg || !msg.op) return;
    portChain = portChain
      .then(async () => {
        if (senderVerified === null) {
          senderVerified = await checkSenderAsync(clientPort.sender, { requireInternal: false });
        }
        if (!senderVerified.ok) {
          try { clientPort.disconnect(); } catch {}
          return;
        }

        const { op, requestId } = msg;
        if (op === 'STREAM_START') {
          // Non-blocking background workstation enrollment attempt; NEVER block offline STT!
          bootstrapWorkstationSilently().catch(() => {});
          const [backendUrl, cfg] = await Promise.all([getBackendUrl(), loadEffectiveConfig()]);
          const effective = await resolveEffectiveModelsWithProbe(cfg);
          const targetModelId = msg.modelId || effective.sttModel || cfg.whisperModel;
          const useEffectiveVariant = !msg.modelId || msg.modelId === effective.sttModel;
          const initialPrompt = msg.skipPrompt
            ? ''
            : await computeWhisperPromptForSender(cfg, clientPort.sender, {
                overridePackKey: msg.specialtyPack || '',
                customPrompt: msg.initialPrompt || '',
              });
          const offPort = await getOrCreateOffscreenPort();
          if (!offPort) {
            clientPort.postMessage({
              op: 'STREAM_RESULT',
              requestId,
              ok: false,
              error: 'Offscreen/capture-tab STT host unavailable',
            });
            return;
          }
          const internalId = `st-${nextStreamId++}`;
          clientReqToInternal.set(requestId, { internalId });
          pendingOffscreenStreams.set(internalId, { clientPort, clientReqId: requestId });
          offPort.postMessage({
            op: 'STREAM_START',
            requestId: internalId,
            backendUrl,
            modelId: targetModelId,
            variantKey: msg.variantKey || (useEffectiveVariant ? effective.sttVariant : undefined),
            budgetMB: msg.budgetMB ?? effective.budgetMB ?? cfg.maxClientModelBudgetMB,
            pinnedModelIds: Array.isArray(msg.pinnedModelIds)
              ? msg.pinnedModelIds
              : getPinnedModelsForEffective(effective),
            initialPrompt,
            skipPrompt: Boolean(msg.skipPrompt),
          });
          return;
        }

        const mapping = clientReqToInternal.get(requestId);
        if (!mapping) return;

        if (op === 'STREAM_CHUNK') {
          if (offscreenPort) {
            offscreenPort.postMessage({
              op: 'STREAM_CHUNK',
              requestId: mapping.internalId,
              pcmBase64: msg.pcmBase64,
            });
          }
          return;
        }

        if (op === 'STREAM_ABORT') {
          clientReqToInternal.delete(requestId);
          pendingOffscreenStreams.delete(mapping.internalId);
          try { offscreenPort?.postMessage({ op: 'STREAM_ABORT', requestId: mapping.internalId }); } catch {}
          return;
        }

        if (op === 'STREAM_FINALIZE') {
          clientReqToInternal.delete(requestId);
          if (offscreenPort) {
            offscreenPort.postMessage({ op: 'STREAM_FINALIZE', requestId: mapping.internalId });
          } else {
            pendingOffscreenStreams.delete(mapping.internalId);
            clientPort.postMessage({
              op: 'STREAM_RESULT',
              requestId,
              ok: false,
              error: 'Offscreen/capture-tab STT port unavailable',
            });
          }
        }
      })
      .catch((err) => {
        try {
          clientPort.postMessage({
            op: 'STREAM_RESULT',
            requestId: msg.requestId,
            ok: false,
            error: err?.message || String(err),
          });
        } catch {}
      });
  });

  clientPort.onDisconnect.addListener(() => {
    for (const [, mapping] of clientReqToInternal) {
      pendingOffscreenStreams.delete(mapping.internalId);
      try { offscreenPort?.postMessage({ op: 'STREAM_ABORT', requestId: mapping.internalId }); } catch {}
    }
    clientReqToInternal.clear();
  });
});

extApi.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target === 'offscreen' || msg.target === 'capture-tab') return false;

  (async () => {
    const senderCheck = await checkSenderAsync(sender, {
      requireInternal: INTERNAL_ONLY_MESSAGES.has(msg.type),
    });
    if (!senderCheck.ok) {
      sendResponse({
        ok: false,
        error: `Unauthorized message sender (${senderCheck.reason})`,
        code: senderCheck.reason,
      });
      return;
    }

    try {
      switch (msg.type) {
        case 'OFFSCREEN_MIC_EVENT': {
          const evt = msg.event;
          if (evt?.kind === 'stt_ready') {
            const isStreamOnlyEvt = Boolean(evt.streaming && evt.whisperReady === false);
            updateLoadedSttInfo({
              ...(isStreamOnlyEvt
                ? {}
                : {
                    sttReady: true,
                    modelId: evt.modelId,
                    runtimeBackend: evt.runtimeBackend,
                    sttThreads: evt.sttThreads,
                    degradedFromWebGpu: evt.degradedFromWebGpu,
                    degradedReason: evt.degradedReason,
                  }),
              ...(evt.streaming !== undefined ? { streaming: Boolean(evt.streaming) } : {}),
              ...(evt.streamModelId || evt.streamReady
                ? {
                    streamReady: Boolean(evt.streamReady ?? true),
                    ...(evt.streamModelId ? { streamModelId: evt.streamModelId } : {}),
                  }
                : {}),
            });
            if (evt.degradedReason === 'webgpu-too-slow') {
              await persistWebGpuTooSlowFlag();
            }
            sendRuntimeMessage({
              type: 'STT_RUNTIME_UPDATED',
              runtime: lastLoadedSttInfo,
            }).catch(() => {});
          }
          if (evt && activeMicSession?.tabId) {
            if (evt.kind === 'session_stopped' && activeMicSession.sessionId === evt.sessionId) {
              activeMicSession = null;
            }
            tabsSendMessage(activeMicSession.tabId, { type: 'OOSAI_MIC_EVENT', event: evt }).catch(() => {});
          }
          sendResponse({ ok: true });
          return;
        }

        case 'OPEN_OPTIONS_PAGE': {
          try {
            if (extApi?.runtime?.openOptionsPage) {
              await extApi.runtime.openOptionsPage();
            } else {
              const url = extApi?.runtime?.getURL?.('options/options.html');
              if (url) await tabsCreate({ url, active: true });
            }
            sendResponse({ ok: true });
          } catch (err) {
            const url = extApi?.runtime?.getURL?.('options/options.html');
            if (url) await tabsCreate({ url, active: true }).catch(() => {});
            sendResponse({ ok: Boolean(url), error: url ? undefined : err?.message || String(err) });
          }
          return;
        }

        case 'OPEN_UPDATE_PAGE': {
          const cfg = await loadEffectiveConfig().catch(() => ({}));
          const rawUrl = cfg?.serverUrl || (await getBackendUrl().catch(() => ''));
          if (!rawUrl) {
            sendResponse({ ok: false, error: 'Intranet server URL is not configured.' });
            return;
          }
          const baseUrl = validateIntranetBackendUrl(rawUrl);
          const updateUrl = `${baseUrl}/update`;
          await tabsCreate({ url: updateUrl, active: true });
          sendResponse({ ok: true, url: updateUrl });
          return;
        }

        case 'CHECK_EXTENSION_UPDATE': {
          const updateStatus = await checkExtensionUpdate({ force: Boolean(msg.force) });
          sendResponse({ ok: true, updateStatus });
          return;
        }

        case 'STT_RUNTIME_UPDATED':
        case 'DOCTOR_PROFILE_CHANGED': {
          // Broadcast notification consumed by open Options / Popup views
          sendResponse({ ok: true });
          return;
        }

        case 'MIC_PERMISSION_GRANTED': {
          await saveUserPrefs({ micPermissionGranted: true });
          sendResponse({ ok: true });
          return;
        }

        case 'GET_POPUP_STATE':
        case 'GET_STATUS': {
          const cfg = await loadEffectiveConfig();
          cachedAllowedDomains = cfg.allowedDomains || [];
          const quickEff = resolveEffectiveModelsSafe(cfg, cachedHardwareProbe || {});
          // Non-blocking / bounded silent enrollment so Popup never hangs when backend is unreachable
          const session = await ensureSessionFast(1200, getSessionTelemetryOpts(cfg, quickEff));
          if (session?.accessToken) {
            auditOutbox.flush().catch(() => {});
          }
          const [backendUrl, identity, catalogs, termBundle, pendingAudit, doctorState, cachedUpd, slowState] =
            await Promise.all([
              getBackendUrl().catch(() => cfg.serverUrl || ''),
              getOrCreateDeviceIdentity(cfg.workstationName || ''),
              loadCatalogBundle(),
              getCachedTerminologyBundle(),
              auditOutbox.getPendingCount(),
              getActiveDoctorState(),
              (async () => {
                const existing = await loadCachedUpdateStatus();
                if (existing?.serverVersion) {
                  checkExtensionUpdate({ force: false }).catch(() => {});
                  return existing;
                }
                const fresh = await Promise.race([
                  checkExtensionUpdate({ force: false }).catch(() => null),
                  new Promise((r) => setTimeout(() => r(null), 600)),
                ]);
                return (await loadCachedUpdateStatus()) || fresh || existing;
              })(),
              readWebGpuTooSlowState(),
            ]);

          let sttInfo = {
            sttReady: Boolean(lastLoadedSttInfo.sttReady),
            modelId: lastLoadedSttInfo.modelId || cfg.whisperModel,
            sttThreads: Number(lastLoadedSttInfo.sttThreads || 1),
            crossOriginIsolated: false,
            micActive: Boolean(activeMicSession),
            degradedFromWebGpu: Boolean(lastLoadedSttInfo.degradedFromWebGpu),
            degradedReason: lastLoadedSttInfo.degradedReason || slowState.degradedReason || null,
          };
          let cacheStatus = null;
          try {
            const ping = await runSttMessage({
              type: 'OFFSCREEN_PING',
              budgetMB: cfg.maxClientModelBudgetMB,
            });
            if (ping?.ok) {
              updateLoadedSttInfo(ping);
              cacheStatus = ping.cache || null;
              sttInfo = {
                sttReady: Boolean(ping.sttReady),
                modelId: ping.modelId || cfg.whisperModel,
                sttThreads: Number(ping.sttThreads || 1),
                crossOriginIsolated: Boolean(ping.crossOriginIsolated),
                micActive: Boolean(ping.micActive || activeMicSession),
                degradedFromWebGpu: Boolean(ping.degradedFromWebGpu),
                degradedReason:
                  ping.degradedReason || lastLoadedSttInfo.degradedReason || slowState.degradedReason || null,
                ...(ping.runtimeBackend ? { runtimeBackend: ping.runtimeBackend } : {}),
                ...(ping.variantKey ? { variantKey: ping.variantKey } : {}),
              };
            }
          } catch {}

          const hwProbe = await probeHardwareCached(cfg, { refresh: !cachedHardwareProbe });
          const effective = resolveEffectiveModelsSafe(cfg, hwProbe);
          if (!sttInfo.sttReady) {
            sttInfo.modelId = effective.sttModel || cfg.whisperModel;
          }

          let activeTabAllowed = true;
          let activeTabReason = '';
          if (msg.includeActiveTab || msg.type === 'GET_POPUP_STATE') {
            const tabs = await tabsQuery({ active: true, currentWindow: true });
            const evalRes = evaluateTabUrlAllowed(tabs[0]?.url || '', cfg.allowedDomains);
            activeTabAllowed = evalRes.allowed;
            activeTabReason = evalRes.reason;
          }

          const enrolled = Boolean(session?.accessToken && session.expiresAt > Date.now());
          const updateStatus = formatUpdateStatusForUi(cachedUpd, backendUrl || cfg.serverUrl || '');
          sendResponse({
            ok: true,
            configured: cfg.configured,
            policySource: cfg.policySource,
            isManaged: cfg.isManaged,
            enrolled,
            authenticated: enrolled,
            authMode: session?.authMode || (enrolled ? 'WORKSTATION' : 'OFFLINE'),
            user: session?.user || null,
            device: session?.device || {
              deviceId: identity.deviceId,
              workstationName: cfg.workstationName || identity.workstationName,
              browserFamily: identity.browserFamily,
              browserVersion: identity.browserVersion,
            },
            backendUrl,
            defaultMode: cfg.defaultMode,
            whisperModel: cfg.whisperModel,
            modelProfile: cfg.modelProfile,
            effectiveProfileId: effective.profileId,
            sttModel: effective.sttModel,
            sttVariant: effective.sttVariant,
            streamModel: effective.streamModel || null,
            enableLiveStreaming: Boolean(effective.enableLiveStreaming),
            enableWhisperPolishOnPause: Boolean(effective.enableWhisperPolishOnPause),
            streamingOnly: Boolean(effective.streamingOnly),
            nerModel: effective.nerModel,
            enableMedicalExtraction: cfg.enableMedicalExtraction,
            enableSemanticLinking: cfg.enableSemanticLinking,
            maxClientModelBudgetMB: cfg.maxClientModelBudgetMB,
            micProfile: cfg.micProfile,
            autoPreloadModels: cfg.autoPreloadModels,
            hardware: hwProbe || null,
            cache: cacheStatus,
            loadedSttInfo: { ...lastLoadedSttInfo },
            webgpuTooSlow: Boolean(slowState.webgpuTooSlow || cfg.webgpuTooSlow || sttInfo.degradedReason === 'webgpu-too-slow'),
            updateStatus,
            doctorProfile: doctorState.doctorProfile,
            micPermissionGranted: cfg.micPermissionGranted,
            allowedDomains: cfg.allowedDomains,
            termCorrections: cfg.effectiveTermCorrections,
            activeTabAllowed,
            activeTabReason,
            extensionVersion: getExtensionVersion(),
            catalogSummary: {
              version: catalogs.version,
              lastSyncAt: catalogs.lastSyncAt,
              prescriptions: catalogs.prescriptions.length,
              investigations: catalogs.investigations.length,
              diagnoses: catalogs.diagnoses.length,
            },
            terminologySummary: termBundle
              ? {
                  version: termBundle.version,
                  etag: termBundle.etag,
                  mode: termBundle.config?.mode || 'LOCAL_PACKS',
                  passiveLearningEnabled: Boolean(termBundle.config?.passiveLearningEnabled),
                  packCount: (termBundle.packs || []).length,
                  ruleCount: (termBundle.rules || []).length,
                }
              : null,
            auditOutboxPending: pendingAudit,
            ...sttInfo,
          });
          return;
        }

        case 'GET_PAGE_CONFIG': {
          const cfg = await loadEffectiveConfig();
          cachedAllowedDomains = cfg.allowedDomains || [];
          const tabUrl = sender.url || sender.tab?.url || '';
          const allowedCheck = evaluateTabUrlAllowed(tabUrl, cfg.allowedDomains);
          if (!allowedCheck.allowed) {
            sendResponse({ ok: true, allowed: false, reason: allowedCheck.reason });
            return;
          }
          // Kick off silent workstation enrollment + term/catalog/profile/update sync without blocking page init!
          bootstrapWorkstationSilently().catch(() => {});
          let [termBundle, identity, doctorState] = await Promise.all([
            getCachedTerminologyBundle(),
            getOrCreateDeviceIdentity(cfg.workstationName || '').catch(() => null),
            getActiveDoctorState(),
          ]);
          if (!termBundle && cfg.configured) {
            // Fast bounded initial bundle sync so first page load picks up specialty packs promptly
            const fastSync = await Promise.race([
              syncTerminologyBundleIfAuthenticated(false).catch(() => null),
              new Promise((r) => setTimeout(() => r(null), 900)),
            ]);
            if (fastSync?.bundle) termBundle = fastSync.bundle;
          } else if (cfg.configured) {
            // Non-blocking ETag 304 background check for new published releases
            syncTerminologyBundleIfAuthenticated(false).catch(() => {});
          }
          if (cfg.configured && doctorState.activeInternal?.profileId) {
            syncActiveDoctorRulesInBackground({ force: false }).catch(() => {});
          }
          const effective = await resolveEffectiveModelsWithProbe(cfg, {
            allowProbe: Boolean(extApi?.offscreen?.createDocument),
          });
          const wsName = cfg.workstationName || identity?.workstationName || '';
          const scopedTerminologyBundle = termBundle
            ? buildScopedTerminologyBundle(termBundle, {
                tabUrl,
                tabTitle: sender?.tab?.title || msg.tabTitle || '',
                workstationName: wsName,
                overridePackKey: msg.overridePackKey || '',
              })
            : null;
          sendResponse({
            ok: true,
            allowed: true,
            configured: cfg.configured,
            defaultMode: cfg.defaultMode,
            whisperModel: cfg.whisperModel,
            modelProfile: cfg.modelProfile,
            effectiveProfileId: effective.profileId,
            sttModel: effective.sttModel,
            streamModel: effective.streamModel || null,
            enableLiveStreaming: Boolean(effective.enableLiveStreaming),
            enableWhisperPolishOnPause: Boolean(effective.enableWhisperPolishOnPause),
            streamingOnly: Boolean(effective.streamingOnly),
            nerModel: effective.nerModel,
            enableMedicalExtraction: cfg.enableMedicalExtraction,
            enableSemanticLinking: cfg.enableSemanticLinking,
            maxClientModelBudgetMB: cfg.maxClientModelBudgetMB,
            micProfile: cfg.micProfile,
            runtimeBackend:
              lastRuntimeBackend || (cachedHardwareProbe?.webgpuAvailable ? 'webgpu' : 'wasm'),
            micPermissionGranted: cfg.micPermissionGranted,
            workstationName: wsName,
            termCorrections: cfg.effectiveTermCorrections,
            policyTermCorrections: cfg.policyTermCorrections,
            userTermCorrections: cfg.userTermCorrections,
            doctorProfile: doctorState.doctorProfile,
            personalRules: doctorState.personalRules,
            terminologyBundle: scopedTerminologyBundle,
            hostname: allowedCheck.hostname,
          });
          return;
        }

        case 'GET_OPTIONS_STATE': {
          const cfg = await loadEffectiveConfig();
          cachedAllowedDomains = cfg.allowedDomains || [];
          const quickEff = resolveEffectiveModelsSafe(cfg, cachedHardwareProbe || {});
          const session = await ensureSessionFast(1200, getSessionTelemetryOpts(cfg, quickEff));
          const [identity, termBundle, managedLockedKeys, doctorState, cachedUpd, slowState] =
            await Promise.all([
              getOrCreateDeviceIdentity(cfg.workstationName || ''),
              getCachedTerminologyBundle(),
              getManagedLockedKeys(),
              getActiveDoctorState(),
              (async () => {
                const existing = await loadCachedUpdateStatus();
                if (existing?.serverVersion) {
                  checkExtensionUpdate({ force: false }).catch(() => {});
                  return existing;
                }
                const fresh = await Promise.race([
                  checkExtensionUpdate({ force: false }).catch(() => null),
                  new Promise((r) => setTimeout(() => r(null), 600)),
                ]);
                return (await loadCachedUpdateStatus()) || fresh || existing;
              })(),
              readWebGpuTooSlowState(),
            ]);
          // Bounded offscreen ping so Settings always shows what model is actually loaded in memory
          const pingRes = await Promise.race([
            runSttMessage({
              type: 'OFFSCREEN_PING',
              budgetMB: cfg.maxClientModelBudgetMB,
            }).catch(() => null),
            new Promise((r) => setTimeout(() => r(null), 1200)),
          ]);
          if (pingRes?.ok) {
            updateLoadedSttInfo(pingRes);
          }
          const effective = await resolveEffectiveModelsWithProbe(cfg);
          const updateStatus = formatUpdateStatusForUi(cachedUpd, cfg.serverUrl || '');
          const effectiveDegradedReason =
            lastLoadedSttInfo.degradedReason || slowState.degradedReason || null;
          // Never expose plaintext enrollmentKey over IPC to the Options page DOM!
          const { enrollmentKey: _redactedEnrollKey, ...safeCfg } = cfg;
          void _redactedEnrollKey;
          sendResponse({
            ok: true,
            ...safeCfg,
            managedLockedKeys,
            modelProfileLocked:
              cfg.modelProfileLocked !== undefined
                ? Boolean(cfg.modelProfileLocked)
                : managedLockedKeys.includes('modelProfile'),
            effectiveProfileId: effective.profileId,
            effectiveSttModel: effective.sttModel,
            effectiveSttVariant: effective.sttVariant,
            effectiveStreamModel: effective.streamModel || null,
            effectiveEnableLiveStreaming: Boolean(effective.enableLiveStreaming),
            effectiveEnableWhisperPolishOnPause: Boolean(effective.enableWhisperPolishOnPause),
            effectiveStreamingOnly: Boolean(effective.streamingOnly),
            effectiveNerModel: effective.nerModel,
            hardware: cachedHardwareProbe,
            loadedSttInfo: {
              ...lastLoadedSttInfo,
              degradedReason: effectiveDegradedReason,
            },
            degradedReason: effectiveDegradedReason,
            webgpuTooSlow: Boolean(
              slowState.webgpuTooSlow || cfg.webgpuTooSlow || effectiveDegradedReason === 'webgpu-too-slow'
            ),
            updateStatus,
            doctorProfile: doctorState.doctorProfile,
            personalRules: doctorState.personalRules,
            enrolled: Boolean(session?.accessToken),
            terminologyBundleSummary: termBundle
              ? {
                  version: termBundle.version,
                  mode: termBundle.config?.mode || 'LOCAL_PACKS',
                  passiveLearningEnabled: Boolean(termBundle.config?.passiveLearningEnabled),
                  packs: (termBundle.packs || []).map((p) => ({
                    packKey: p.packKey,
                    displayName: p.displayName,
                  })),
                }
              : null,
            device: session?.device || {
              deviceId: identity.deviceId,
              workstationName: cfg.workstationName || identity.workstationName,
              browserFamily: identity.browserFamily,
              browserVersion: identity.browserVersion,
            },
          });
          return;
        }

        case 'SAVE_USER_PREFS': {
          const saved = await saveUserPrefs(msg.prefs || {});
          const cfg = await loadEffectiveConfig();
          if (msg.prefs?.userTermCorrections !== undefined) {
            refreshActiveStreamHotwords(sender, '').catch(() => {});
          }
          sendResponse({ ok: true, prefs: saved, effectiveTermCorrections: cfg.effectiveTermCorrections });
          return;
        }

        case 'REFRESH_STREAM_HOTWORDS': {
          await refreshActiveStreamHotwords(sender, msg.overridePackKey || '');
          sendResponse({ ok: true });
          return;
        }

        case 'SWITCH_STT_MODEL': {
          if (senderCheck.kind !== 'internal' && !isLoopbackHost(senderCheck.hostname)) {
            sendResponse({
              ok: false,
              code: 'INTERNAL_EXTENSION_PAGE_REQUIRED',
              error: 'SWITCH_STT_MODEL is only allowed from extension pages or loopback test hosts',
            });
            return;
          }
          if (msg.prefs && typeof msg.prefs === 'object') {
            await saveUserPrefs(msg.prefs);
          }
          const [backendUrl, cfg] = await Promise.all([
            getBackendUrl().catch(() => ''),
            loadEffectiveConfig(),
          ]);
          const hwProbe = await probeHardwareCached(cfg, { refresh: !cachedHardwareProbe });
          const forceWebGpuRetry = Boolean(msg.forceWebGpuRetry);
          const effective = resolveEffectiveModelsSafe(
            { ...cfg, ...(forceWebGpuRetry ? { forceWebGpuRetry: true } : {}) },
            forceWebGpuRetry ? { ...hwProbe, webgpuTooSlow: false } : hwProbe
          );
          const targetModelId = msg.modelId || effective.sttModel || cfg.whisperModel;
          const useEffectiveVariant = !msg.modelId || msg.modelId === effective.sttModel;
          const targetVariant =
            msg.variantKey !== undefined
              ? msg.variantKey
              : useEffectiveVariant
                ? effective.sttVariant || null
                : null;
          const budgetMB =
            msg.budgetMB ?? effective.budgetMB ?? cfg.maxClientModelBudgetMB ?? CLIENT_CACHE_DEFAULT_BUDGET_MB;
          const pinnedModelIds = Array.isArray(msg.pinnedModelIds)
            ? msg.pinnedModelIds
            : Array.from(
                new Set(
                  [...(effective.streamingOnly ? [] : [targetModelId]), ...getPinnedModelsForEffective(effective)].filter(Boolean)
                )
              );

          // Abort any live mic capture cleanly before tearing down the STT pipeline
          if (activeMicSession) {
            const prev = activeMicSession;
            activeMicSession = null;
            await sendOffscreenControl({ type: 'OFFSCREEN_MIC_ABORT' }, { createIfMissing: false }).catch(() => {});
            if (prev.tabId) {
              tabsSendMessage(prev.tabId, {
                type: 'OOSAI_MIC_EVENT',
                event: { kind: 'session_stopped', sessionId: prev.sessionId, reason: 'model_switched' },
              }).catch(() => {});
            }
          }

          const hotwords = effective.enableLiveStreaming
            ? await computeStreamingHotwordsForSender(cfg, sender).catch(() => [])
            : [];

          let switchRes = await runSttMessage({
            type: 'OFFSCREEN_SWITCH_STT',
            backendUrl: backendUrl || cfg.serverUrl || '',
            modelId: targetModelId,
            variantKey: targetVariant,
            enableLiveStreaming: Boolean(effective.enableLiveStreaming),
            enableWhisperPolishOnPause: Boolean(effective.enableWhisperPolishOnPause),
            streamingOnly: Boolean(effective.streamingOnly),
            streamModelId: effective.streamModel || DEFAULT_STREAMING_MODEL_ID,
            streamVariant: effective.streamVariant || 'cpu-int8',
            hotwords,
            budgetMB,
            pinnedModelIds,
            forceTerminateIfBusy: msg.forceTerminateIfBusy !== false,
            ...(msg.forceWebGpuRetry !== undefined
              ? { forceWebGpuRetry: Boolean(msg.forceWebGpuRetry) }
              : {}),
          });

          // Defensive fallback for capture-tab or pre-v1.3 hosts lacking OFFSCREEN_SWITCH_STT
          if (
            !switchRes?.ok &&
            /Unknown (?:offscreen|capture) message:\s*OFFSCREEN_SWITCH_STT/i.test(String(switchRes?.error || ''))
          ) {
            await runSttMessage({ type: 'OFFSCREEN_DISPOSE_STT' }).catch(() => {});
            const evictRes = await runSttMessage({
              type: 'OFFSCREEN_CLEAR_INACTIVE_MODELS',
              activeModelIds: pinnedModelIds,
              budgetMB,
            }).catch(() => ({ freedBytes: 0, removedModels: [] }));
            const warmRes = await runSttMessage({
              type: 'OFFSCREEN_WARMUP_STT',
              backendUrl: backendUrl || cfg.serverUrl || '',
              modelId: targetModelId,
              variantKey: targetVariant,
              budgetMB,
              pinnedModelIds,
            });
            switchRes = {
              ...warmRes,
              evictedBytes: Number(evictRes?.freedBytes || 0),
              evictedModels: Array.isArray(evictRes?.removedModels) ? evictRes.removedModels : [],
            };
          }

          if (switchRes?.ok) {
            const isStreamOnlyRes = Boolean(switchRes.streamingOnly);
            updateLoadedSttInfo({
              sttReady: isStreamOnlyRes ? false : Boolean(switchRes.sttReady ?? true),
              modelId: switchRes.modelId || targetModelId,
              runtimeBackend: switchRes.runtimeBackend || lastRuntimeBackend || 'wasm',
              sttThreads: Number(switchRes.sttThreads || 1),
              degradedFromWebGpu: Boolean(switchRes.degradedFromWebGpu),
              degradedReason: switchRes.degradedReason ? String(switchRes.degradedReason) : null,
              variantKey: switchRes.variantKey ?? targetVariant,
              engine: switchRes.engine || '',
              ...(switchRes.streamReady !== undefined ? { streamReady: Boolean(switchRes.streamReady) } : {}),
              ...(switchRes.streamModelId !== undefined ? { streamModelId: String(switchRes.streamModelId || '') } : {}),
              streaming: Boolean(switchRes.streamReady || isStreamOnlyRes),
            });
            if (switchRes.degradedReason === 'webgpu-too-slow') {
              await persistWebGpuTooSlowFlag();
            } else if (switchRes.runtimeBackend === 'webgpu' && !switchRes.degradedFromWebGpu) {
              await clearWebGpuTooSlowFlag(getAdapterLabelFromProbe(hwProbe));
              if (cachedHardwareProbe && typeof cachedHardwareProbe === 'object') {
                cachedHardwareProbe = { ...cachedHardwareProbe, webgpuTooSlow: false };
              }
            }
            sendRuntimeMessage({
              type: 'STT_RUNTIME_UPDATED',
              runtime: { ...lastLoadedSttInfo },
              evictedBytes: Number(switchRes.evictedBytes ?? switchRes.freedBytes ?? 0),
              evictedModels: Array.isArray(switchRes.evictedModels)
                ? switchRes.evictedModels
                : Array.isArray(switchRes.removedModels)
                  ? switchRes.removedModels
                  : [],
            }).catch(() => {});
          }

          sendResponse({
            ok: Boolean(switchRes?.ok),
            ...(switchRes?.error ? { error: switchRes.error } : {}),
            ...(switchRes?.code ? { code: switchRes.code } : {}),
            evictedBytes: Number(switchRes?.evictedBytes ?? switchRes?.freedBytes ?? 0),
            evictedModels: Array.isArray(switchRes?.evictedModels)
              ? switchRes.evictedModels
              : Array.isArray(switchRes?.removedModels)
                ? switchRes.removedModels
                : [],
            modelId: switchRes?.modelId || lastLoadedSttInfo.modelId || targetModelId,
            runtimeBackend: switchRes?.runtimeBackend || lastLoadedSttInfo.runtimeBackend || 'wasm',
            sttThreads: Number(switchRes?.sttThreads || lastLoadedSttInfo.sttThreads || 1),
            degradedFromWebGpu: Boolean(switchRes?.degradedFromWebGpu),
            degradedReason: switchRes?.degradedReason ? String(switchRes.degradedReason) : null,
            sttReady: Boolean(switchRes?.sttReady ?? (switchRes?.ok && !switchRes?.streamingOnly)),
            streamReady: Boolean(switchRes?.streamReady),
            streamModelId: switchRes?.streamModelId || '',
            streamingOnly: Boolean(switchRes?.streamingOnly),
            profileId: effective.profileId,
          });
          return;
        }

        case 'GET_ACTIVE_DOCTOR_PROFILE': {
          const state = await getActiveDoctorState();
          sendResponse({
            ok: true,
            doctorProfile: state.doctorProfile,
            personalRules: state.personalRules,
          });
          return;
        }

        case 'LIST_DOCTOR_PROFILES': {
          const { active, rulesByProfile } = await loadDoctorProfileStore();
          const activeRules = active?.profileId
            ? normalizePersonalRulesList(rulesByProfile[active.profileId.toLowerCase()]?.rules || [])
            : [];
          const activeProfile = buildPublicDoctorProfile(active, activeRules);
          try {
            const res = await authenticatedProfileFetch('/api/v1/profiles', { method: 'GET' });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) {
              sendResponse({
                ok: false,
                status: res.status,
                code: data.code || 'LIST_PROFILES_FAILED',
                error: data.error || `Could not load doctor profiles (HTTP ${res.status})`,
                allowSelfService: lastAllowSelfService,
                profiles: [],
                activeProfile,
              });
              return;
            }
            lastAllowSelfService = data.allowSelfService !== false;
            const profiles = Array.isArray(data.profiles) ? data.profiles : [];
            sendResponse({
              ok: true,
              allowSelfService: lastAllowSelfService,
              profiles,
              activeProfile: { ...activeProfile, allowSelfService: lastAllowSelfService },
            });
          } catch (err) {
            const cachedProfiles = Object.values(rulesByProfile || {}).map((c) => ({
              profileId: c.profileId,
              displayName: c.displayName || c.profileId,
              specialtyPack: c.specialtyPack || '',
              hasPin: Boolean(c.hasPin),
              termsVersion: Number(c.termsVersion || 1),
              ruleCount: Array.isArray(c.rules) ? c.rules.length : 0,
              offlineCached: true,
            }));
            sendResponse({
              ok: cachedProfiles.length > 0,
              offline: true,
              error: err?.message || 'Server unreachable',
              allowSelfService: lastAllowSelfService,
              profiles: cachedProfiles,
              activeProfile,
            });
          }
          return;
        }

        case 'SELECT_DOCTOR_PROFILE': {
          const rawId = String(msg.profileId || '').trim().toLowerCase();
          if (msg.guest === true || !rawId || rawId === 'guest') {
            await saveActiveDoctorProfile(null);
            await broadcastDoctorProfileChanged();
            sendResponse({
              ok: true,
              guest: true,
              profile: buildPublicDoctorProfile(null, []),
              termsVersion: 0,
              rules: [],
            });
            return;
          }

          const payload = {
            profileId: rawId,
            ...(msg.displayName ? { displayName: String(msg.displayName).trim() } : {}),
            ...(msg.specialtyPack ? { specialtyPack: String(msg.specialtyPack).trim() } : {}),
            ...(msg.pin !== undefined && msg.pin !== '' ? { pin: String(msg.pin).trim() } : {}),
            ...(msg.createIfMissing !== undefined ? { createIfMissing: Boolean(msg.createIfMissing) } : {}),
          };

          try {
            const res = await authenticatedProfileFetch('/api/v1/profiles/select', {
              method: 'POST',
              body: payload,
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) {
              const retryAfterSec = Number(data.retryAfterSec || res.headers?.get?.('retry-after') || 0);
              sendResponse({
                ok: false,
                status: res.status,
                code: data.code || 'SELECT_PROFILE_FAILED',
                error: data.error || `Could not select profile (HTTP ${res.status})`,
                ...(Number.isFinite(retryAfterSec) && retryAfterSec > 0
                  ? { retryAfterSec: Math.ceil(retryAfterSec) }
                  : {}),
              });
              return;
            }
            const prof = data.profile || {};
            const profileId = String(prof.profileId || rawId).trim().toLowerCase();
            const displayName = String(prof.displayName || msg.displayName || profileId).trim();
            const specialtyPack = String(prof.specialtyPack || '').trim();
            const hasPin = Boolean(prof.hasPin);
            const termsVersion = Number(data.termsVersion ?? prof.termsVersion ?? 1);
            const etag = res.headers?.get?.('etag') || data.etag || '';
            const rules = normalizePersonalRulesList(data.rules || []);

            const activeRecord = {
              profileId,
              displayName,
              specialtyPack,
              hasPin,
              profileToken: String(data.profileToken || ''),
              termsVersion,
              etag,
              lastSyncedAt: new Date().toISOString(),
            };
            await saveActiveDoctorProfile(activeRecord);
            await saveDoctorRulesCacheEntry(profileId, {
              displayName,
              specialtyPack,
              hasPin,
              termsVersion,
              etag,
              rules,
            });
            await broadcastDoctorProfileChanged();
            sendResponse({
              ok: true,
              created: Boolean(data.created),
              profile: buildPublicDoctorProfile(activeRecord, rules),
              termsVersion,
              etag,
              rules,
            });
          } catch (err) {
            // Offline fallback ONLY for cached profiles that do NOT require a PIN
            const { rulesByProfile } = await loadDoctorProfileStore();
            const cached = rulesByProfile[rawId];
            if (cached && !cached.hasPin && !msg.createIfMissing) {
              const offlineActive = {
                profileId: cached.profileId,
                displayName: cached.displayName || cached.profileId,
                specialtyPack: cached.specialtyPack || '',
                hasPin: false,
                profileToken: '',
                termsVersion: Number(cached.termsVersion || 1),
                etag: cached.etag || '',
                lastSyncedAt: cached.cachedAt || null,
              };
              const rules = normalizePersonalRulesList(cached.rules || []);
              await saveActiveDoctorProfile(offlineActive);
              await broadcastDoctorProfileChanged();
              sendResponse({
                ok: true,
                offline: true,
                profile: buildPublicDoctorProfile(offlineActive, rules),
                termsVersion: offlineActive.termsVersion,
                rules,
                warning: 'Offline — loaded cached personal pronunciation rules',
              });
              return;
            }
            sendResponse({
              ok: false,
              offline: true,
              code: 'SERVER_UNREACHABLE',
              error: err?.message || 'Unable to reach hospital server to select profile',
            });
          }
          return;
        }

        case 'SYNC_DOCTOR_RULES': {
          const syncRes = await syncActiveDoctorRulesInBackground({ force: Boolean(msg.force) });
          sendResponse(syncRes);
          return;
        }

        case 'SAVE_DOCTOR_RULE': {
          const check = validatePersonalRulePair(msg.from, msg.to);
          if (!check.ok) {
            sendResponse({ ok: false, code: check.code, error: check.error });
            return;
          }
          const { activeInternal } = await getActiveDoctorState();
          // Guest-mode fallback when explicitly requested (e.g. inline "Save for Me" while in Guest mode)
          if (!activeInternal?.profileId) {
            if (msg.fallbackToLocal) {
              const cfg = await loadEffectiveConfig();
              const mergedLocal = mergeTermCorrections(cfg.userTermCorrections || [], [
                { from: check.from, to: check.to },
              ]);
              await saveUserPrefs({ userTermCorrections: mergedLocal });
              await broadcastDoctorProfileChanged();
              sendResponse({
                ok: true,
                savedLocally: true,
                guest: true,
                rule: { from: check.from, to: check.to },
                userTermCorrections: mergedLocal,
              });
              return;
            }
            sendResponse({
              ok: false,
              code: 'NO_ACTIVE_PROFILE',
              error: 'Select a Doctor Profile first to save synced personal rules.',
            });
            return;
          }
          if (!activeInternal.profileToken) {
            sendResponse({
              ok: false,
              code: 'PROFILE_TOKEN_REQUIRED',
              error: 'Re-select your Doctor Profile while connected to save synced rules.',
            });
            return;
          }

          const pid = activeInternal.profileId;
          const res = await authenticatedProfileFetch(`/api/v1/profiles/${encodeURIComponent(pid)}/rules`, {
            method: 'PUT',
            extraHeaders: { 'X-OOSAI-Profile-Token': activeInternal.profileToken },
            body: {
              from: check.from,
              to: check.to,
              ...(msg.specialtyPack ? { specialtyPack: String(msg.specialtyPack).trim() } : {}),
              source: msg.source === 'inline_edit' ? 'inline_edit' : 'manual',
            },
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) {
            sendResponse({
              ok: false,
              status: res.status,
              code: data.code || 'SAVE_RULE_FAILED',
              error: data.error || `Failed to save personal rule (HTTP ${res.status})`,
              ...(Array.isArray(data.warnings) ? { warnings: data.warnings } : {}),
            });
            return;
          }
          const nextRules = normalizePersonalRulesList(data.rules || []);
          const nextVersion = Number(data.termsVersion ?? activeInternal.termsVersion ?? 1);
          const nextEtag = res.headers?.get?.('etag') || data.etag || '';
          const updated = {
            ...activeInternal,
            termsVersion: nextVersion,
            etag: nextEtag,
            lastSyncedAt: new Date().toISOString(),
          };
          await saveActiveDoctorProfile(updated);
          await saveDoctorRulesCacheEntry(pid, {
            displayName: updated.displayName,
            specialtyPack: updated.specialtyPack,
            hasPin: updated.hasPin,
            termsVersion: nextVersion,
            etag: nextEtag,
            rules: nextRules,
          });
          await broadcastDoctorProfileChanged();
          sendResponse({
            ok: true,
            profile: buildPublicDoctorProfile(updated, nextRules),
            termsVersion: nextVersion,
            etag: nextEtag,
            rules: nextRules,
            savedCount: Number(data.savedCount ?? 1),
            skippedCount: Number(data.skippedCount ?? 0),
            warnings: Array.isArray(data.warnings) ? data.warnings : [],
          });
          return;
        }

        case 'SAVE_DOCTOR_RULES_BULK': {
          const { activeInternal } = await getActiveDoctorState();
          if (!activeInternal?.profileId || !activeInternal.profileToken) {
            sendResponse({
              ok: false,
              code: 'NO_ACTIVE_PROFILE',
              error: 'Select an active Doctor Profile while connected to migrate/save rules.',
            });
            return;
          }
          const incoming = Array.isArray(msg.rules) ? msg.rules : [];
          if (incoming.length === 0) {
            sendResponse({ ok: false, code: 'EMPTY_RULES', error: 'No rules provided to save.' });
            return;
          }
          const sanitized = [];
          const localWarnings = [];
          for (const item of incoming) {
            const check = validatePersonalRulePair(item?.from, item?.to);
            if (check.ok) {
              sanitized.push({
                from: check.from,
                to: check.to,
                ...(item?.specialtyPack ? { specialtyPack: String(item.specialtyPack).trim() } : {}),
                source: item?.source === 'inline_edit' ? 'inline_edit' : 'manual',
              });
            } else {
              localWarnings.push({
                from: String(item?.from || ''),
                to: String(item?.to || ''),
                code: check.code,
                reason: check.error,
              });
            }
          }
          if (sanitized.length === 0) {
            sendResponse({
              ok: false,
              code: 'ALL_RULES_REJECTED',
              error: localWarnings[0]?.reason || 'All rules were blocked by PHI/LASA safety validation.',
              warnings: localWarnings,
            });
            return;
          }
          const pid = activeInternal.profileId;
          const res = await authenticatedProfileFetch(`/api/v1/profiles/${encodeURIComponent(pid)}/rules`, {
            method: 'PUT',
            extraHeaders: { 'X-OOSAI-Profile-Token': activeInternal.profileToken },
            body: { rules: sanitized },
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) {
            sendResponse({
              ok: false,
              status: res.status,
              code: data.code || 'SAVE_BULK_FAILED',
              error: data.error || `Failed to save rules (HTTP ${res.status})`,
              warnings: [...localWarnings, ...(Array.isArray(data.warnings) ? data.warnings : [])],
            });
            return;
          }
          const nextRules = normalizePersonalRulesList(data.rules || []);
          const nextVersion = Number(data.termsVersion ?? activeInternal.termsVersion ?? 1);
          const nextEtag = res.headers?.get?.('etag') || data.etag || '';
          const updated = {
            ...activeInternal,
            termsVersion: nextVersion,
            etag: nextEtag,
            lastSyncedAt: new Date().toISOString(),
          };
          await saveActiveDoctorProfile(updated);
          await saveDoctorRulesCacheEntry(pid, {
            displayName: updated.displayName,
            specialtyPack: updated.specialtyPack,
            hasPin: updated.hasPin,
            termsVersion: nextVersion,
            etag: nextEtag,
            rules: nextRules,
          });
          await broadcastDoctorProfileChanged();
          sendResponse({
            ok: true,
            profile: buildPublicDoctorProfile(updated, nextRules),
            termsVersion: nextVersion,
            etag: nextEtag,
            rules: nextRules,
            savedCount: Number(data.savedCount ?? sanitized.length),
            skippedCount: Number(data.skippedCount ?? 0) + localWarnings.length,
            warnings: [...localWarnings, ...(Array.isArray(data.warnings) ? data.warnings : [])],
          });
          return;
        }

        case 'DELETE_DOCTOR_RULE': {
          const { activeInternal } = await getActiveDoctorState();
          if (!activeInternal?.profileId || !activeInternal.profileToken) {
            sendResponse({
              ok: false,
              code: 'NO_ACTIVE_PROFILE',
              error: 'Select an active Doctor Profile while connected to delete rules.',
            });
            return;
          }
          const ruleId = msg.ruleId;
          if (ruleId === undefined || ruleId === null || String(ruleId).trim() === '') {
            sendResponse({ ok: false, code: 'MISSING_RULE_ID', error: 'Rule ID is required.' });
            return;
          }
          const pid = activeInternal.profileId;
          const res = await authenticatedProfileFetch(
            `/api/v1/profiles/${encodeURIComponent(pid)}/rules/${encodeURIComponent(String(ruleId))}`,
            {
              method: 'DELETE',
              extraHeaders: { 'X-OOSAI-Profile-Token': activeInternal.profileToken },
            }
          );
          const data = await res.json().catch(() => ({}));
          if (!res.ok) {
            sendResponse({
              ok: false,
              status: res.status,
              code: data.code || 'DELETE_RULE_FAILED',
              error: data.error || `Failed to delete rule (HTTP ${res.status})`,
            });
            return;
          }
          const nextRules = normalizePersonalRulesList(data.rules || []);
          const nextVersion = Number(data.termsVersion ?? activeInternal.termsVersion ?? 1);
          const nextEtag = res.headers?.get?.('etag') || data.etag || '';
          const updated = {
            ...activeInternal,
            termsVersion: nextVersion,
            etag: nextEtag,
            lastSyncedAt: new Date().toISOString(),
          };
          await saveActiveDoctorProfile(updated);
          await saveDoctorRulesCacheEntry(pid, {
            displayName: updated.displayName,
            specialtyPack: updated.specialtyPack,
            hasPin: updated.hasPin,
            termsVersion: nextVersion,
            etag: nextEtag,
            rules: nextRules,
          });
          await broadcastDoctorProfileChanged();
          sendResponse({
            ok: true,
            profile: buildPublicDoctorProfile(updated, nextRules),
            deletedRuleId: data.deletedRuleId ?? ruleId,
            termsVersion: nextVersion,
            etag: nextEtag,
            rules: nextRules,
          });
          return;
        }

        case 'SAVE_IT_SETUP': {
          const existingCfg = await loadEffectiveConfig();
          if (existingCfg.isManaged) {
            sendResponse({
              ok: false,
              error: 'Workstation configuration is locked by Browser Enterprise Managed Policy',
            });
            return;
          }
          const saved = await saveManualItSetup(msg.payload || {});
          cachedAllowedDomains = saved.allowedDomains || [];
          await syncDynamicContentScripts().catch(() => {});

          let enrolled = false;
          let device = null;
          let enrollError = '';
          const nextCfg = await loadEffectiveConfig().catch(() => existingCfg);
          const effective = await resolveEffectiveModelsWithProbe(nextCfg);
          try {
            const session = await enrollWorkstation({
              backendUrl: saved.serverUrl,
              enrollmentKey: saved.enrollmentKey,
              workstationName: saved.workstationName,
              modelProfile: effective.profileId || nextCfg.modelProfile,
              runtimeBackend:
                lastRuntimeBackend || (cachedHardwareProbe?.webgpuAvailable ? 'webgpu' : 'wasm'),
            });
            enrolled = Boolean(session?.accessToken);
            device = session?.device || null;
            fetchCentralTerms().catch(() => {});
            syncTerminologyBundleIfAuthenticated(true).catch(() => {});
            syncCatalogsIfAuthenticated(true).catch(() => {});
            auditOutbox.flush({ ignoreBackoff: true }).catch(() => {});
          } catch (err) {
            enrollError = err?.message || String(err);
          }

          sendResponse({ ok: true, saved, enrolled, device, enrollError });
          return;
        }

        case 'ENROLL_WORKSTATION': {
          // Content-script callers may invoke ENROLL_WORKSTATION only from loopback E2E bridges,
          // and never to override an enterprise-managed policy!
          if (senderCheck.kind !== 'internal' && !isLoopbackHost(senderCheck.hostname)) {
            sendResponse({
              ok: false,
              code: 'INTERNAL_EXTENSION_PAGE_REQUIRED',
              error: 'Workstation enrollment cannot be initiated from non-loopback page scripts',
            });
            return;
          }
          const curCfg = await loadEffectiveConfig();
          if (curCfg.isManaged && msg.payload?.backendUrl && msg.payload.backendUrl !== curCfg.serverUrl) {
            sendResponse({
              ok: false,
              code: 'MANAGED_POLICY_LOCKED',
              error: 'Cannot override managed serverUrl',
            });
            return;
          }
          const effective = await resolveEffectiveModelsWithProbe(curCfg);
          const session = await enrollWorkstation({
            modelProfile: effective.profileId || curCfg.modelProfile,
            runtimeBackend:
              lastRuntimeBackend || (cachedHardwareProbe?.webgpuAvailable ? 'webgpu' : 'wasm'),
            ...(msg.payload || {}),
          });
          const syncRes = await syncCatalogsIfAuthenticated(true);
          await syncTerminologyBundleIfAuthenticated(true).catch(() => {});
          fetchCentralTerms().catch(() => {});
          auditOutbox.flush({ ignoreBackoff: true }).catch(() => {});
          sendResponse({ ok: true, session, sync: syncRes });
          return;
        }

        case 'SYNC_CENTRAL_TERMS': {
          const [res, termSync] = await Promise.all([
            fetchCentralTerms().catch((err) => ({ version: 0, terms: [], error: err?.message })),
            syncTerminologyBundleIfAuthenticated(true),
          ]);
          sendResponse({ ok: true, ...res, terminology: termSync });
          return;
        }

        case 'SYNC_TERMINOLOGY_BUNDLE': {
          const res = await syncTerminologyBundleIfAuthenticated(Boolean(msg.force));
          sendResponse({ ok: true, ...res });
          return;
        }

        case 'GET_TERMINOLOGY_BUNDLE': {
          const bundle = await getCachedTerminologyBundle();
          if (bundle && (msg.scoped || msg.tabUrl)) {
            const cfg = await loadEffectiveConfig().catch(() => null);
            const scoped = buildScopedTerminologyBundle(bundle, {
              tabUrl: msg.tabUrl || sender?.url || sender?.tab?.url || '',
              tabTitle: msg.tabTitle || sender?.tab?.title || '',
              workstationName: cfg?.workstationName || '',
              overridePackKey: msg.overridePackKey || '',
            });
            sendResponse({ ok: true, bundle: scoped });
            return;
          }
          sendResponse({ ok: true, bundle: bundle || null });
          return;
        }

        case 'RUN_TERMINOLOGY_ENGINE': {
          const cfg = await loadEffectiveConfig();
          const result = await runSwTerminologyEngine(cfg, sender, msg.text || '', {
            overridePackKey: msg.overridePackKey || '',
            tabUrl: msg.tabUrl || '',
            tabTitle: msg.tabTitle || '',
          });
          sendResponse({ ok: true, ...result });
          return;
        }

        case 'REFINE_TERMINOLOGY_SERVER': {
          const res = await refineTextWithServer(
            {
              text: msg.text || '',
              specialtyPack: msg.specialtyPack || '',
              hostname: msg.hostname || senderCheck.hostname || '',
              pathname: msg.pathname || '',
            },
            Number(msg.timeoutMs || 2800)
          );
          sendResponse(res);
          return;
        }

        case 'SUBMIT_TERMINOLOGY_CANDIDATE': {
          const res = await submitTerminologyCandidate({
            from: msg.from,
            to: msg.to,
            specialtyPack: msg.specialtyPack || 'general-medicine',
            origin: msg.origin === 'passive_diff' ? 'passive_diff' : 'teach',
          });
          sendResponse(res);
          return;
        }

        case 'SYNC_DYNAMIC_SCRIPTS': {
          const res = await syncDynamicContentScripts();
          sendResponse({ ok: true, ...res });
          return;
        }

        case 'TRIGGER_ACTIVE_TAB_MODE': {
          const tabs = await tabsQuery({ active: true, currentWindow: true });
          const res = await triggerModeOnTab(tabs[0], msg.mode || 'voice-typing', msg.source || 'popup');
          sendResponse(res);
          return;
        }

        case 'START_LIVE_DICTATION': {
          const tabId = sender.tab?.id;
          const cfg = await loadEffectiveConfig();
          const effective = await resolveEffectiveModelsWithProbe(cfg);
          const backendUrl = await getBackendUrl().catch(() => cfg.serverUrl || 'http://127.0.0.1:8787');
          const mode = msg.mode || cfg.defaultMode || 'voice-typing';
          const sessionId = msg.sessionId || `mic-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
          const targetModelId = msg.modelId || effective.sttModel || cfg.whisperModel;
          const useEffectiveVariant = !msg.modelId || msg.modelId === effective.sttModel;
          const [initialPrompt, hotwords] = await Promise.all([
            computeWhisperPromptForSender(cfg, sender, {
              overridePackKey: msg.specialtyPack || '',
              customPrompt: msg.initialPrompt || '',
            }),
            effective.enableLiveStreaming && mode !== 'smart-fill'
              ? computeStreamingHotwordsForSender(cfg, sender, {
                  overridePackKey: msg.specialtyPack || '',
                }).catch(() => [])
              : Promise.resolve([]),
          ]);

          // If another tab was actively recording, notify it cleanly so its pill never gets stuck red!
          if (activeMicSession && activeMicSession.tabId && activeMicSession.tabId !== tabId) {
            const prev = activeMicSession;
            activeMicSession = null;
            tabsSendMessage(prev.tabId, {
              type: 'OOSAI_MIC_EVENT',
              event: { kind: 'session_stopped', sessionId: prev.sessionId, reason: 'superseded' },
            }).catch(() => {});
          }

          // Kick off silent enrollment in background (never blocks dictation!)
          bootstrapWorkstationSilently().catch(() => {});

          const enableLiveStreaming =
            msg.enableLiveStreaming !== undefined
              ? Boolean(msg.enableLiveStreaming)
              : Boolean(effective.enableLiveStreaming && mode !== 'smart-fill');
          const enableWhisperPolishOnPause =
            msg.enableWhisperPolishOnPause !== undefined
              ? Boolean(msg.enableWhisperPolishOnPause)
              : Boolean(effective.enableWhisperPolishOnPause);

          const res = await sendOffscreenControl({
            type: 'OFFSCREEN_MIC_START',
            sessionId,
            mode,
            backendUrl,
            modelId: targetModelId,
            variantKey: msg.variantKey || (useEffectiveVariant ? effective.sttVariant : undefined),
            micProfile: msg.micProfile || cfg.micProfile || 'standard',
            modelProfile: effective.profileId || cfg.modelProfile,
            budgetMB: msg.budgetMB ?? effective.budgetMB ?? cfg.maxClientModelBudgetMB,
            pinnedModelIds: Array.isArray(msg.pinnedModelIds)
              ? msg.pinnedModelIds
              : getPinnedModelsForEffective(effective),
            initialPrompt,
            handsFree: Boolean(msg.handsFree),
            enableLiveStreaming,
            enableWhisperPolishOnPause,
            streamingOnly: Boolean(effective.streamingOnly),
            streamModelId: msg.streamModelId || effective.streamModel || DEFAULT_STREAMING_MODEL_ID,
            streamVariant: effective.streamVariant || 'cpu-int8',
            hotwords,
          });

          if (res?.ok) {
            updateLoadedSttInfo(res);
            activeMicSession = {
              sessionId,
              tabId,
              mode,
              hostname: senderCheck.hostname || '',
              startedAt: Date.now(),
              modelId: res.modelId || targetModelId,
            };
            if (!cfg.micPermissionGranted) {
              saveUserPrefs({ micPermissionGranted: true }).catch(() => {});
            }
            sendResponse({ ok: true, ...res, sessionId });
            return;
          }

          if (res?.code === 'MIC_PERMISSION_REQUIRED') {
            if (extApi?.offscreen?.createDocument) {
              openMicOnboardingOnce();
            }
            sendResponse(res);
            return;
          }

          sendResponse(res || { ok: false, error: 'Failed to start extension microphone capture' });
          return;
        }

        case 'PAUSE_LIVE_DICTATION': {
          const res = await sendOffscreenControl({ type: 'OFFSCREEN_MIC_PAUSE' }, { createIfMissing: false });
          sendResponse(res);
          return;
        }

        case 'RESUME_LIVE_DICTATION': {
          const res = await sendOffscreenControl({ type: 'OFFSCREEN_MIC_RESUME' }, { createIfMissing: false });
          sendResponse(res);
          return;
        }

        case 'RESTART_LIVE_DICTATION': {
          const res = await sendOffscreenControl({ type: 'OFFSCREEN_MIC_RESTART' }, { createIfMissing: false });
          sendResponse(res);
          return;
        }

        case 'SWITCH_LIVE_DICTATION_MODE': {
          const nextMode = msg.mode === 'dictation-panel' ? 'dictation-panel' : 'voice-typing';
          const res = await sendOffscreenControl(
            { type: 'OFFSCREEN_MIC_SET_MODE', mode: nextMode },
            { createIfMissing: false }
          );
          if (res?.ok && activeMicSession) {
            activeMicSession.mode = nextMode;
          }
          sendResponse(res);
          return;
        }

        case 'STOP_LIVE_DICTATION': {
          const keepHandsFree = Boolean(msg.keepHandsFree);
          // Request deterministic inline delivery of tailChunks / smartFillResult so clearing
          // activeMicSession can NEVER race and drop the final dictated phrase!
          const res = await sendOffscreenControl(
            { type: 'OFFSCREEN_MIC_STOP', keepHandsFree, emitResultEvent: false },
            { createIfMissing: false }
          );
          if (!keepHandsFree) activeMicSession = null;
          sendResponse(res);
          return;
        }

        case 'ABORT_LIVE_DICTATION': {
          activeMicSession = null;
          const res = await sendOffscreenControl({ type: 'OFFSCREEN_MIC_ABORT' }, { createIfMissing: false });
          sendResponse(res);
          return;
        }

        case 'GET_LIVE_MIC_STATE': {
          const res = await sendOffscreenControl({ type: 'OFFSCREEN_MIC_GET_STATE' }, { createIfMissing: false });
          sendResponse(res);
          return;
        }

        // Legacy user login kept for compatibility if invoked by tests/tools
        case 'LOGIN': {
          if (loginInFlight) {
            sendResponse({
              ok: false,
              code: 'LOGIN_IN_PROGRESS',
              error: 'Sign-in is already in progress. Please wait.',
            });
            return;
          }
          loginInFlight = true;
          try {
            const loginCfg = await loadEffectiveConfig().catch(() => ({}));
            const loginEff = resolveEffectiveModelsSafe(loginCfg, cachedHardwareProbe || {});
            const session = await loginDoctor({
              ...getSessionTelemetryOpts(loginCfg, loginEff),
              ...(msg.payload || {}),
            });
            const syncRes = await syncCatalogsIfAuthenticated(true);
            auditOutbox.flush({ ignoreBackoff: true }).catch(() => {});
            sendResponse({ ok: true, session, sync: syncRes });
          } finally {
            loginInFlight = false;
          }
          return;
        }

        case 'LOGOUT': {
          await auditOutbox.flush({ ignoreBackoff: true }).catch(() => {});
          await logoutDoctor();
          sendResponse({ ok: true });
          return;
        }

        case 'SET_BACKEND_URL': {
          await setBackendUrl(msg.url);
          sendResponse({ ok: true, backendUrl: await getBackendUrl() });
          return;
        }

        case 'SYNC_CATALOGS': {
          const res = await syncCatalogsIfAuthenticated(Boolean(msg.force));
          sendResponse({ ok: true, ...res });
          return;
        }

        case 'GET_CATALOGS': {
          const state = await getCachedCatalogState();
          sendResponse({ ok: true, catalogs: state.bundle });
          return;
        }

        case 'MATCH_CLINICAL_DATA': {
          // Uses workstation token (or cached IndexedDB catalogs if server is offline!)
          const matched = await matchClinicalDataInSw(msg.cleanedData || {});
          sendResponse({ ok: true, ...matched });
          return;
        }

        case 'SEARCH_MASTER_CATALOG': {
          const result = await searchMasterCatalogApi(msg.catalogType, msg.query);
          sendResponse({ ok: true, ...result });
          return;
        }

        case 'WARMUP_STT': {
          const [backendUrl, cfg] = await Promise.all([getBackendUrl(), loadEffectiveConfig()]);
          const hwProbe = await probeHardwareCached(cfg, { refresh: !cachedHardwareProbe });
          const forceWebGpuRetry = Boolean(msg.forceWebGpuRetry);
          const effective = resolveEffectiveModelsSafe(
            { ...cfg, ...(forceWebGpuRetry ? { forceWebGpuRetry: true } : {}) },
            hwProbe
          );
          const targetModelId = msg.modelId || effective.sttModel || cfg.whisperModel;
          const useEffectiveVariant = !msg.modelId || msg.modelId === effective.sttModel;
          const hotwords = effective.enableLiveStreaming
            ? await computeStreamingHotwordsForSender(cfg, sender).catch(() => [])
            : [];
          const res = await runSttMessage({
            type: 'OFFSCREEN_WARMUP_STT',
            backendUrl,
            modelId: targetModelId,
            variantKey: msg.variantKey || (useEffectiveVariant ? effective.sttVariant : undefined),
            enableLiveStreaming: Boolean(effective.enableLiveStreaming),
            streamingOnly: Boolean(effective.streamingOnly),
            streamModelId: effective.streamModel || DEFAULT_STREAMING_MODEL_ID,
            streamVariant: effective.streamVariant || 'cpu-int8',
            hotwords,
            budgetMB: msg.budgetMB ?? effective.budgetMB ?? cfg.maxClientModelBudgetMB,
            pinnedModelIds: Array.isArray(msg.pinnedModelIds)
              ? msg.pinnedModelIds
              : getPinnedModelsForEffective(effective),
            micProfile: msg.micProfile || cfg.micProfile || 'standard',
            modelProfile: effective.profileId || cfg.modelProfile,
          });
          if (res?.ok) {
            updateLoadedSttInfo({
              ...res,
              sttReady: res.streamingOnly ? false : Boolean(res.sttReady ?? true),
            });
            sendRuntimeMessage({
              type: 'STT_RUNTIME_UPDATED',
              runtime: { ...lastLoadedSttInfo },
            }).catch(() => {});
          } else if (res?.runtimeBackend) {
            lastRuntimeBackend = res.runtimeBackend;
          }
          let nlpWarmup = null;
          if (res?.ok && cfg.enableMedicalExtraction !== false) {
            nlpWarmup = await warmupNlpForEffective(backendUrl, cfg, effective, {
              nerModel: msg.nerModel,
              enableSemanticLinking: msg.enableSemanticLinking,
              budgetMB: msg.budgetMB,
              pinnedModelIds: Array.from(
                new Set(
                  [...(effective.streamingOnly ? [] : [targetModelId]), ...getPinnedModelsForEffective(effective)].filter(Boolean)
                )
              ),
            });
          }
          sendResponse({
            ...res,
            profileId: effective.profileId,
            ...(nlpWarmup ? { nlpWarmup } : {}),
          });
          return;
        }

        case 'TRANSCRIBE_PCM': {
          // NEVER block local offline transcription if server is unreachable!
          bootstrapWorkstationSilently().catch(() => {});
          const [backendUrl, cfg] = await Promise.all([getBackendUrl(), loadEffectiveConfig()]);
          const effective = await resolveEffectiveModelsWithProbe(cfg);
          const targetModelId = msg.modelId || effective.sttModel || cfg.whisperModel;
          const useEffectiveVariant = !msg.modelId || msg.modelId === effective.sttModel;
          const initialPrompt = msg.skipPrompt
            ? ''
            : await computeWhisperPromptForSender(cfg, sender, {
                overridePackKey: msg.specialtyPack || '',
                customPrompt: msg.initialPrompt || '',
              });
          const res = await runSttMessage({
            type: 'OFFSCREEN_TRANSCRIBE_PCM',
            pcmBase64: msg.pcmBase64,
            backendUrl,
            modelId: targetModelId,
            variantKey: msg.variantKey || (useEffectiveVariant ? effective.sttVariant : undefined),
            budgetMB: msg.budgetMB ?? effective.budgetMB ?? cfg.maxClientModelBudgetMB,
            pinnedModelIds: Array.isArray(msg.pinnedModelIds)
              ? msg.pinnedModelIds
              : getPinnedModelsForEffective(effective),
            initialPrompt,
            skipPrompt: Boolean(msg.skipPrompt),
          });
          if (res?.ok) {
            updateLoadedSttInfo({ ...res, sttReady: true });
            sendRuntimeMessage({
              type: 'STT_RUNTIME_UPDATED',
              runtime: { ...lastLoadedSttInfo },
            }).catch(() => {});
          } else if (res?.runtimeBackend) {
            lastRuntimeBackend = res.runtimeBackend;
          }
          sendResponse(res);
          return;
        }

        case 'MODEL_DOWNLOAD_PROGRESS': {
          // Offscreen / capture-tab emits MODEL_DOWNLOAD_PROGRESS directly to all extension contexts (Options/Popup)
          sendResponse({ ok: true });
          return;
        }

        case 'PROBE_HARDWARE': {
          const [cfg, slowState] = await Promise.all([
            loadEffectiveConfig().catch(() => ({})),
            readWebGpuTooSlowState().catch(() => ({ globalWebgpuTooSlow: false, byAdapter: {} })),
          ]);
          const webgpuTooSlow = Boolean(cfg.webgpuTooSlow || slowState.globalWebgpuTooSlow);
          const webgpuTooSlowByAdapter = {
            ...(slowState.byAdapter || {}),
            ...(cfg.webgpuTooSlowByAdapter && typeof cfg.webgpuTooSlowByAdapter === 'object'
              ? cfg.webgpuTooSlowByAdapter
              : {}),
          };
          const res = await runSttMessage({
            type: 'OFFSCREEN_PROBE_HARDWARE',
            policy: {
              modelProfile: cfg.modelProfile,
              nerModel: cfg.nerModel,
              enableSemanticLinking: cfg.enableSemanticLinking,
              maxClientModelBudgetMB: cfg.maxClientModelBudgetMB,
              webgpuTooSlow,
              webgpuTooSlowByAdapter,
              ...(msg.policy || {}),
            },
          });
          if (res?.ok) {
            cachedHardwareProbe = res.hardware || res;
            if (!lastRuntimeBackend && cachedHardwareProbe?.webgpuAvailable !== undefined) {
              lastRuntimeBackend = cachedHardwareProbe.webgpuAvailable ? 'webgpu' : 'wasm';
            }
          }
          sendResponse(res);
          return;
        }

        case 'GET_MODEL_CACHE_STATUS': {
          const cfg = await loadEffectiveConfig();
          const res = await runSttMessage({
            type: 'OFFSCREEN_CACHE_STATUS',
            budgetMB: msg.budgetMB ?? cfg.maxClientModelBudgetMB ?? CLIENT_CACHE_DEFAULT_BUDGET_MB,
          });
          sendResponse(res);
          return;
        }

        case 'CLEAR_INACTIVE_MODELS': {
          const cfg = await loadEffectiveConfig();
          const effective = await resolveEffectiveModelsWithProbe(cfg);
          const activeModelIds = Array.isArray(msg.activeModelIds)
            ? msg.activeModelIds
            : getPinnedModelsForEffective(effective);
          const res = await runSttMessage({
            type: 'OFFSCREEN_CLEAR_INACTIVE_MODELS',
            activeModelIds,
            budgetMB: msg.budgetMB ?? cfg.maxClientModelBudgetMB ?? CLIENT_CACHE_DEFAULT_BUDGET_MB,
          });
          sendResponse(res);
          return;
        }

        case 'CANCEL_MODEL_DOWNLOAD': {
          const res = await runSttMessage({ type: 'OFFSCREEN_CANCEL_DOWNLOAD' });
          sendResponse(res);
          return;
        }

        case 'DISPOSE_NLP_WORKER': {
          if (senderCheck.kind !== 'internal' && !isLoopbackHost(senderCheck.hostname)) {
            sendResponse({
              ok: false,
              code: 'INTERNAL_EXTENSION_PAGE_REQUIRED',
              error: 'DISPOSE_NLP_WORKER is only allowed from extension pages or loopback test hosts',
            });
            return;
          }
          const res = await runSttMessage({ type: 'OFFSCREEN_DISPOSE_NLP' });
          sendResponse(res);
          return;
        }

        case 'SYNC_LEXICON': {
          const cfg = await loadEffectiveConfig();
          let masterBundle = msg.masterBundle;
          let terminologyBundle = msg.terminologyBundle;
          let lexiconKey = '';
          if (masterBundle === undefined || terminologyBundle === undefined) {
            const lexicon = await buildLexiconSyncPayload(sender, cfg, {
              overridePackKey: msg.overridePackKey || '',
            });
            if (masterBundle === undefined) masterBundle = lexicon.masterBundle;
            if (terminologyBundle === undefined) terminologyBundle = lexicon.terminologyBundle;
            lexiconKey = lexicon.key;
          }
          const res = await runSttMessage({
            type: 'OFFSCREEN_SYNC_LEXICON',
            masterBundle: masterBundle ?? null,
            terminologyBundle: terminologyBundle ?? null,
          });
          if (res?.ok && lexiconKey) {
            lastSyncedLexiconKey = lexiconKey;
          }
          sendResponse(res);
          return;
        }

        case 'EXTRACT_CLINICAL_ENTITIES': {
          const [backendUrl, cfg] = await Promise.all([
            getBackendUrl().catch(() => ''),
            loadEffectiveConfig(),
          ]);
          if (cfg.enableMedicalExtraction === false && msg.force !== true) {
            sendResponse({
              ok: true,
              disabled: true,
              entities: [],
              vitals: {},
              findings: [],
              nerEngine: 'disabled',
              latencyMs: 0,
            });
            return;
          }
          const effective = await resolveEffectiveModelsWithProbe(cfg);
          const lexicon =
            msg.masterBundle === undefined && msg.terminologyBundle === undefined
              ? await buildLexiconSyncPayload(sender, cfg, {
                  overridePackKey: msg.overridePackKey || '',
                })
              : null;

          const hasExplicitBundles = msg.masterBundle !== undefined || msg.terminologyBundle !== undefined;
          const shouldPushLexicon =
            hasExplicitBundles ||
            (lexicon && lexicon.key !== lastSyncedLexiconKey && Boolean(lexicon.masterBundle || lexicon.terminologyBundle));

          const rawNer = msg.nerModel ?? effective.nerModel ?? cfg.nerModel ?? 'auto';
          const resolvedNer =
            rawNer && rawNer !== 'auto'
              ? getModelSpec(rawNer)?.id || rawNer
              : 'onnx-community/biomedical-ner-all-ONNX';
          const enableSemanticLinking = Boolean(
            msg.enableSemanticLinking !== undefined
              ? msg.enableSemanticLinking
              : effective.includeEmbed
          );
          const embedModel = enableSemanticLinking
            ? msg.embedModel || effective.embedModel || 'MaunikG/SapBERT-from-PubMedBERT-fulltext-ONNX'
            : undefined;
          const vectorsModel = enableSemanticLinking
            ? msg.vectorsModel || effective.vectorsModel || 'catalog-vectors/v1'
            : undefined;

          const extractMsg = {
            type: 'OFFSCREEN_EXTRACT_ENTITIES',
            text: msg.text || '',
            options: msg.options || {},
            backendUrl: backendUrl || cfg.serverUrl || '',
            nerModel: resolvedNer,
            embedModel,
            vectorsModel,
            enableSemanticLinking,
            budgetMB:
              msg.budgetMB ?? effective.budgetMB ?? cfg.maxClientModelBudgetMB ?? CLIENT_CACHE_DEFAULT_BUDGET_MB,
            pinnedModelIds: Array.isArray(msg.pinnedModelIds)
              ? msg.pinnedModelIds
              : getPinnedModelsForEffective(effective),
            ...(hasExplicitBundles
              ? {
                  ...(msg.masterBundle !== undefined ? { masterBundle: msg.masterBundle } : {}),
                  ...(msg.terminologyBundle !== undefined ? { terminologyBundle: msg.terminologyBundle } : {}),
                }
              : shouldPushLexicon
                ? {
                    masterBundle: lexicon.masterBundle,
                    terminologyBundle: lexicon.terminologyBundle,
                  }
                : {}),
          };

          let res = await runSttMessage(extractMsg);
          // If offscreen/capture-tab restarted while SW remembered lastSyncedLexiconKey, replay lexicon once and retry
          if (
            res?.ok &&
            !res.lexiconSynced &&
            !shouldPushLexicon &&
            lexicon &&
            (lexicon.masterBundle || lexicon.terminologyBundle)
          ) {
            await runSttMessage({
              type: 'OFFSCREEN_SYNC_LEXICON',
              masterBundle: lexicon.masterBundle,
              terminologyBundle: lexicon.terminologyBundle,
            }).catch(() => {});
            res = await runSttMessage(extractMsg);
          }

          if (res?.ok && lexicon && (shouldPushLexicon || res.lexiconSynced)) {
            lastSyncedLexiconKey = lexicon.key;
          }
          sendResponse(res);
          return;
        }

        case 'AUDIT_EVENT': {
          const queued = await auditOutbox.enqueue(msg.event);
          sendResponse({ ok: true, result: queued });
          return;
        }

        case 'FLUSH_AUDIT_OUTBOX': {
          const res = await auditOutbox.flush({ ignoreBackoff: true });
          sendResponse({ ok: true, result: res });
          return;
        }

        default:
          sendResponse({ ok: false, error: `Unknown message type: ${msg.type}` });
      }
    } catch (err) {
      sendResponse({
        ok: false,
        error: err?.message || String(err),
        ...(err?.code ? { code: err.code } : {}),
        ...(typeof err?.status === 'number' ? { status: err.status } : {}),
        ...(typeof err?.retryAfterSec === 'number' && err.retryAfterSec > 0
          ? { retryAfterSec: err.retryAfterSec }
          : {}),
      });
    }
  })();

  return true;
});
