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
  storageManagedGet,
  tabsCreate,
  tabsQuery,
  tabsSendMessage,
  tabsUpdate,
} from '../common/browserApi.js';
import {
  getAuthSession,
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
import { buildWhisperVocabularyPrompt } from '../../../shared/termCorrections.js';
import {
  buildSpecialtyWhisperPrompt,
  buildTerminologyIndex,
  resolveSpecialtyRouting,
  runTerminologyEngine,
} from '../../../shared/terminologyEngine.js';
import {
  domainToMatchPatterns,
  isAllowedEmrHost,
  isLoopbackHost,
  validateExtensionSender,
} from '../../../shared/networkGuard.js';
import {
  CLIENT_CACHE_DEFAULT_BUDGET_MB,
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
  'CLEAR_INACTIVE_MODELS',
  'CANCEL_MODEL_DOWNLOAD',
]);

const DYNAMIC_SCRIPT_ID = 'oosai-policy-domains';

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
let captureTabId = null; // Extension-context capture host tab for browsers without Offscreen API (Firefox/Safari)
let creatingCaptureTab = null;
let lastMicSetupOpenedAt = 0;
let silentBootstrapPromise = null;
let cachedHardwareProbe = null;
let hardwareProbeInFlight = null;
let lastRuntimeBackend = '';
let autoPreloadAttempted = false;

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
  'maxClientModelBudgetMB',
  'micProfile',
  'autoPreloadModels',
];

async function getManagedLockedKeys() {
  const managed = await storageManagedGet(null).catch(() => ({}));
  if (!managed || typeof managed !== 'object') return [];
  return MANAGED_LOCKABLE_KEYS.filter(
    (k) => managed[k] !== undefined && managed[k] !== null && managed[k] !== ''
  );
}

function getPinnedModelsForEffective(effective) {
  return Array.from(
    new Set(
      [
        effective?.sttModel,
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
      const res = await runSttMessage({
        type: 'OFFSCREEN_PROBE_HARDWARE',
        policy: {
          modelProfile: cfg.modelProfile,
          nerModel: cfg.nerModel,
          enableSemanticLinking: cfg.enableSemanticLinking,
          maxClientModelBudgetMB: cfg.maxClientModelBudgetMB,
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

      // Sync central terms, versioned terminology packs & OneHealth master catalogs in the background (non-blocking)
      fetchCentralTerms().catch(() => {});
      syncTerminologyBundleIfAuthenticated(false).catch(() => {});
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
    if (captureTabId !== null && tabId === captureTabId) {
      captureTabId = null;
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
    if (activeMicSession && activeMicSession.tabId === tabId) {
      activeMicSession = null;
      sendOffscreenControl({ type: 'OFFSCREEN_MIC_ABORT' }, { createIfMissing: false }).catch(() => {});
    }
  });
}

async function ensureCaptureTab({ activate = false } = {}) {
  const captureUrl = extApi?.runtime?.getURL?.('onboarding/mic-setup.html?mode=capture');
  if (!captureUrl || !extApi?.tabs?.create) return null;

  if (captureTabId !== null) {
    const alive = await tabsSendMessage(captureTabId, { target: 'capture-tab', type: 'CAPTURE_TAB_PING' }).catch(() => null);
    if (alive?.ok) {
      if (activate) await tabsUpdate(captureTabId, { active: true }).catch(() => {});
      return captureTabId;
    }
    captureTabId = null;
  }

  if (creatingCaptureTab) {
    return creatingCaptureTab;
  }

  const task = (async () => {
    // Reuse an already-open capture tab if one exists from before SW went idle
    const existingTabs = await tabsQuery({ url: captureUrl }).catch(() => []);
    let tab = existingTabs[0] || null;
    if (!tab) {
      try {
        tab = await tabsCreate({ url: captureUrl, active: activate, pinned: true });
      } catch {
        tab = await tabsCreate({ url: captureUrl, active: activate }).catch(() => null);
      }
    }
    if (!tab?.id) return null;

    const deadline = Date.now() + 4500;
    while (Date.now() < deadline) {
      const ping = await tabsSendMessage(tab.id, { target: 'capture-tab', type: 'CAPTURE_TAB_PING' }).catch(() => null);
      if (ping?.ok) {
        captureTabId = tab.id;
        return captureTabId;
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    return null;
  })().finally(() => {
    if (creatingCaptureTab === task) creatingCaptureTab = null;
  });

  creatingCaptureTab = task;
  return task;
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

  // Browsers without Chrome Offscreen API (Firefox / Safari): route live mic capture
  // through our secure extension-context capture bridge tab (onboarding/mic-setup.html?mode=capture)
  // so plain-HTTP hospital intranet apps still work with zero page-context getUserMedia!
  if (!createIfMissing && captureTabId === null) {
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
    } else {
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

async function computeWhisperPromptForSender(cfg, sender, { overridePackKey = '', customPrompt = '' } = {}) {
  if (customPrompt && typeof customPrompt === 'string' && customPrompt.trim()) {
    return customPrompt.trim().slice(0, 360);
  }
  const bundle = await getCachedTerminologyBundle();
  if (!bundle || bundle.config?.mode === 'OFF') {
    return buildWhisperVocabularyPrompt(cfg.effectiveTermCorrections);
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
  return buildSpecialtyWhisperPrompt(bundle, routing, cfg.effectiveTermCorrections);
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
  const [bundle, identity] = await Promise.all([
    getCachedTerminologyBundle().catch(() => null),
    getOrCreateDeviceIdentity(cfg?.workstationName || '').catch(() => null),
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
  const indexKey = JSON.stringify([
    bundle?.etag || bundle?.version || 0,
    mode,
    routing.primaryPack,
    routing.activePackKeys,
    cfg?.policyTermCorrections || [],
    cfg?.userTermCorrections || [],
  ]);

  if (cachedSwTermIndex.key !== indexKey || !cachedSwTermIndex.index) {
    cachedSwTermIndex = {
      key: indexKey,
      index: buildTerminologyIndex(bundle, {
        primaryPack: routing.primaryPack,
        activePackKeys: routing.activePackKeys,
        policyTermCorrections: cfg?.policyTermCorrections || [],
        userTermCorrections: cfg?.userTermCorrections || [],
      }),
    };
  }

  return runTerminologyEngine(text, cachedSwTermIndex.index, {
    mode,
    fallbackExactRules: cfg?.effectiveTermCorrections || [],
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
          if (evt && activeMicSession?.tabId) {
            if (evt.kind === 'session_stopped' && activeMicSession.sessionId === evt.sessionId) {
              activeMicSession = null;
            }
            tabsSendMessage(activeMicSession.tabId, { type: 'OOSAI_MIC_EVENT', event: evt }).catch(() => {});
          }
          sendResponse({ ok: true });
          return;
        }

        case 'MIC_PERMISSION_GRANTED': {
          await saveUserPrefs({ micPermissionGranted: true });
          sendResponse({ ok: true });
          return;
        }

        case 'GET_STATUS': {
          const cfg = await loadEffectiveConfig();
          cachedAllowedDomains = cfg.allowedDomains || [];
          const quickEff = resolveEffectiveModelsSafe(cfg, cachedHardwareProbe || {});
          // Non-blocking / bounded silent enrollment so Popup never hangs when backend is unreachable
          const session = await ensureSessionFast(1200, getSessionTelemetryOpts(cfg, quickEff));
          if (session?.accessToken) {
            auditOutbox.flush().catch(() => {});
          }
          const [backendUrl, identity, catalogs, termBundle, pendingAudit] = await Promise.all([
            getBackendUrl().catch(() => cfg.serverUrl || ''),
            getOrCreateDeviceIdentity(cfg.workstationName || ''),
            loadCatalogBundle(),
            getCachedTerminologyBundle(),
            auditOutbox.getPendingCount(),
          ]);

          let sttInfo = {
            sttReady: false,
            modelId: cfg.whisperModel,
            sttThreads: 1,
            crossOriginIsolated: false,
            micActive: Boolean(activeMicSession),
          };
          let cacheStatus = null;
          try {
            const ping = await runSttMessage({
              type: 'OFFSCREEN_PING',
              budgetMB: cfg.maxClientModelBudgetMB,
            });
            if (ping?.ok) {
              if (ping.runtimeBackend) lastRuntimeBackend = ping.runtimeBackend;
              cacheStatus = ping.cache || null;
              sttInfo = {
                sttReady: Boolean(ping.sttReady),
                modelId: ping.modelId || cfg.whisperModel,
                sttThreads: Number(ping.sttThreads || 1),
                crossOriginIsolated: Boolean(ping.crossOriginIsolated),
                micActive: Boolean(ping.micActive || activeMicSession),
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
          if (msg.includeActiveTab) {
            const tabs = await tabsQuery({ active: true, currentWindow: true });
            const evalRes = evaluateTabUrlAllowed(tabs[0]?.url || '', cfg.allowedDomains);
            activeTabAllowed = evalRes.allowed;
            activeTabReason = evalRes.reason;
          }

          const enrolled = Boolean(session?.accessToken && session.expiresAt > Date.now());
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
            nerModel: effective.nerModel,
            enableMedicalExtraction: cfg.enableMedicalExtraction,
            enableSemanticLinking: cfg.enableSemanticLinking,
            maxClientModelBudgetMB: cfg.maxClientModelBudgetMB,
            micProfile: cfg.micProfile,
            autoPreloadModels: cfg.autoPreloadModels,
            hardware: hwProbe || null,
            cache: cacheStatus,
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
          // Kick off silent workstation enrollment + term/catalog sync without blocking page init!
          bootstrapWorkstationSilently().catch(() => {});
          let [termBundle, identity] = await Promise.all([
            getCachedTerminologyBundle(),
            getOrCreateDeviceIdentity(cfg.workstationName || '').catch(() => null),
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
          const [identity, termBundle, managedLockedKeys] = await Promise.all([
            getOrCreateDeviceIdentity(cfg.workstationName || ''),
            getCachedTerminologyBundle(),
            getManagedLockedKeys(),
          ]);
          const effective = await resolveEffectiveModelsWithProbe(cfg);
          // Never expose plaintext enrollmentKey over IPC to the Options page DOM!
          const { enrollmentKey: _redactedEnrollKey, ...safeCfg } = cfg;
          void _redactedEnrollKey;
          sendResponse({
            ok: true,
            ...safeCfg,
            managedLockedKeys,
            effectiveProfileId: effective.profileId,
            effectiveSttModel: effective.sttModel,
            effectiveSttVariant: effective.sttVariant,
            effectiveNerModel: effective.nerModel,
            hardware: cachedHardwareProbe,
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
          sendResponse({ ok: true, prefs: saved, effectiveTermCorrections: cfg.effectiveTermCorrections });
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
          const initialPrompt = await computeWhisperPromptForSender(cfg, sender, {
            overridePackKey: msg.specialtyPack || '',
            customPrompt: msg.initialPrompt || '',
          });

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
          });

          if (res?.ok) {
            if (res.runtimeBackend) lastRuntimeBackend = res.runtimeBackend;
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
          const effective = resolveEffectiveModelsSafe(cfg, hwProbe);
          const targetModelId = msg.modelId || effective.sttModel || cfg.whisperModel;
          const useEffectiveVariant = !msg.modelId || msg.modelId === effective.sttModel;
          const res = await runSttMessage({
            type: 'OFFSCREEN_WARMUP_STT',
            backendUrl,
            modelId: targetModelId,
            variantKey: msg.variantKey || (useEffectiveVariant ? effective.sttVariant : undefined),
            budgetMB: msg.budgetMB ?? effective.budgetMB ?? cfg.maxClientModelBudgetMB,
            pinnedModelIds: Array.isArray(msg.pinnedModelIds)
              ? msg.pinnedModelIds
              : getPinnedModelsForEffective(effective),
            micProfile: msg.micProfile || cfg.micProfile || 'standard',
            modelProfile: effective.profileId || cfg.modelProfile,
          });
          if (res?.runtimeBackend) {
            lastRuntimeBackend = res.runtimeBackend;
          }
          let nlpWarmup = null;
          if (res?.ok && cfg.enableMedicalExtraction !== false) {
            nlpWarmup = await warmupNlpForEffective(backendUrl, cfg, effective, {
              nerModel: msg.nerModel,
              enableSemanticLinking: msg.enableSemanticLinking,
              budgetMB: msg.budgetMB,
              pinnedModelIds: Array.from(
                new Set([targetModelId, ...getPinnedModelsForEffective(effective)].filter(Boolean))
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
          if (res?.runtimeBackend) {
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
          const cfg = await loadEffectiveConfig().catch(() => ({}));
          const res = await runSttMessage({
            type: 'OFFSCREEN_PROBE_HARDWARE',
            policy: {
              modelProfile: cfg.modelProfile,
              nerModel: cfg.nerModel,
              enableSemanticLinking: cfg.enableSemanticLinking,
              maxClientModelBudgetMB: cfg.maxClientModelBudgetMB,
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
