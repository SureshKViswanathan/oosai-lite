/**
 * Ultra-Thin Intranet Backend API Client
 * Strictly ZERO audio transmission — only handles:
 *  - Silent passwordless Workstation ECDSA enrollment & token refresh (default no-login mode)
 *  - Optional legacy user/admin authentication
 *  - Master catalog sync / proxy lookup (for OneHealth Smart Fill)
 *  - Optional central medical/radiology term-correction sync
 *  - Server-side audit event reporting (zero transcript text, zero audio)
 */

import { storageGet, storageSet, storageRemove } from './browserApi.js';
import { getOrCreateDeviceIdentity, signDeviceAttestation } from './deviceIdentity.js';
import { loadEffectiveConfig, saveBackendTermsCache } from './policyConfig.js';
import { validateIntranetBackendUrl } from '../../../shared/networkGuard.js';
import { validateCandidatePair } from '../../../shared/phiScrubber.js';

export const DEFAULT_BACKEND_URL = 'http://127.0.0.1:8787';
const DEFAULT_FETCH_TIMEOUT_MS = 6000;

let refreshSessionInFlight = null;
let enrollInFlight = null;

async function fetchWithTimeout(url, options = {}, timeoutMs = DEFAULT_FETCH_TIMEOUT_MS) {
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

export async function getBackendUrl() {
  const cfg = await loadEffectiveConfig().catch(() => null);
  if (cfg?.serverUrl) {
    return validateIntranetBackendUrl(cfg.serverUrl);
  }
  const res = await storageGet(['oosai_backend_url', 'oosai_auth_session']);
  const candidate = res.oosai_backend_url || res.oosai_auth_session?.backendUrl || DEFAULT_BACKEND_URL;
  return validateIntranetBackendUrl(candidate);
}

export async function setBackendUrl(url) {
  const validated = validateIntranetBackendUrl(url || DEFAULT_BACKEND_URL);
  await storageSet({ oosai_backend_url: validated });
  return validated;
}

export async function getAuthSession() {
  const res = await storageGet(['oosai_auth_session']);
  return res.oosai_auth_session || null;
}

export async function clearAuthSession() {
  await storageRemove(['oosai_auth_session']);
}

async function buildDeviceHeaders(accessToken = null) {
  const identity = await getOrCreateDeviceIdentity();
  const headers = {
    'Content-Type': 'application/json',
    'X-OOSAI-Device-Id': identity.deviceId,
    'X-OOSAI-Browser-Fingerprint': identity.browserFingerprint,
    'X-OOSAI-Browser': `${identity.browserFamily}/${identity.browserVersion}`,
    'X-OOSAI-Extension-Version': identity.extensionVersion,
  };
  if (accessToken) {
    headers['Authorization'] = `Bearer ${accessToken}`;
  }
  return { headers, identity };
}

/**
 * Silently enrolls (or re-authenticates) this workstation using its non-extractable ECDSA P-256 key
 * and IT's configured enrollment key. Zero doctor login required!
 */
export async function enrollWorkstation({
  backendUrl,
  enrollmentKey,
  workstationName,
  modelProfile,
  runtimeBackend,
} = {}) {
  if (enrollInFlight) return enrollInFlight;

  const task = (async () => {
    const cfg = await loadEffectiveConfig().catch(() => ({}));
    const rawUrl = backendUrl || cfg.serverUrl;
    if (!rawUrl) {
      const err = new Error('Intranet server URL is not configured yet');
      err.code = 'NOT_CONFIGURED';
      throw err;
    }
    const baseUrl = validateIntranetBackendUrl(rawUrl);
    const effectiveWsName = workstationName || cfg.workstationName || '';
    const effectiveEnrollKey =
      enrollmentKey !== undefined ? String(enrollmentKey || '').trim() : String(cfg.enrollmentKey || '').trim();
    const effectiveModelProfile =
      typeof modelProfile === 'string' && modelProfile.trim()
        ? modelProfile.trim()
        : typeof cfg.modelProfile === 'string' && cfg.modelProfile.trim()
          ? cfg.modelProfile.trim()
          : '';
    const effectiveRuntimeBackend =
      runtimeBackend === 'webgpu' || runtimeBackend === 'wasm' ? runtimeBackend : '';

    const identity = await getOrCreateDeviceIdentity(effectiveWsName);
    const nonce = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const attestationSignature = await signDeviceAttestation(identity, nonce);

    const res = await fetchWithTimeout(`${baseUrl}/api/v1/auth/device`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-OOSAI-Device-Id': identity.deviceId,
        'X-OOSAI-Browser-Fingerprint': identity.browserFingerprint,
        'X-OOSAI-Browser': `${identity.browserFamily}/${identity.browserVersion}`,
        'X-OOSAI-Extension-Version': identity.extensionVersion,
      },
      body: JSON.stringify({
        deviceId: identity.deviceId,
        workstationName: identity.workstationName,
        browserFamily: identity.browserFamily,
        browserVersion: identity.browserVersion,
        browserFingerprint: identity.browserFingerprint,
        extensionId: identity.extensionId,
        extensionVersion: identity.extensionVersion,
        publicKeyJwk: identity.publicKeyJwk,
        enrollmentKey: effectiveEnrollKey || undefined,
        ...(effectiveModelProfile ? { modelProfile: effectiveModelProfile } : {}),
        ...(effectiveRuntimeBackend ? { runtimeBackend: effectiveRuntimeBackend } : {}),
        attestationNonce: nonce,
        attestationSignature,
      }),
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || `Workstation enrollment failed (HTTP ${res.status})`);
      err.status = res.status;
      err.code = data.code || null;
      throw err;
    }

    const session = {
      authMode: 'WORKSTATION',
      accessToken: data.accessToken,
      refreshToken: data.refreshToken,
      expiresAt: Date.now() + (data.expiresIn || 3600) * 1000,
      user: null,
      device: data.device,
      backendUrl: baseUrl,
    };

    await storageSet({
      oosai_auth_session: session,
      ...(!cfg.isManaged ? { oosai_backend_url: baseUrl } : {}),
    });
    return session;
  })().finally(() => {
    if (enrollInFlight === task) {
      enrollInFlight = null;
    }
  });

  enrollInFlight = task;
  return task;
}

export async function loginDoctor({
  username,
  password,
  workstationName,
  enrollmentKey,
  backendUrl,
  modelProfile,
  runtimeBackend,
}) {
  if (backendUrl) await setBackendUrl(backendUrl);
  const baseUrl = await getBackendUrl();
  const identity = await getOrCreateDeviceIdentity(workstationName || '');
  const nonce = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const attestationSignature = await signDeviceAttestation(identity, nonce);
  const effectiveModelProfile = typeof modelProfile === 'string' ? modelProfile.trim() : '';
  const effectiveRuntimeBackend =
    runtimeBackend === 'webgpu' || runtimeBackend === 'wasm' ? runtimeBackend : '';

  const res = await fetchWithTimeout(`${baseUrl}/api/v1/auth/login`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-OOSAI-Device-Id': identity.deviceId,
      'X-OOSAI-Browser-Fingerprint': identity.browserFingerprint,
      'X-OOSAI-Browser': `${identity.browserFamily}/${identity.browserVersion}`,
      'X-OOSAI-Extension-Version': identity.extensionVersion,
    },
    body: JSON.stringify({
      username,
      password,
      deviceId: identity.deviceId,
      workstationName: identity.workstationName,
      browserFamily: identity.browserFamily,
      browserVersion: identity.browserVersion,
      browserFingerprint: identity.browserFingerprint,
      extensionId: identity.extensionId,
      extensionVersion: identity.extensionVersion,
      publicKeyJwk: identity.publicKeyJwk,
      enrollmentKey: enrollmentKey ? String(enrollmentKey).trim() : undefined,
      ...(effectiveModelProfile ? { modelProfile: effectiveModelProfile } : {}),
      ...(effectiveRuntimeBackend ? { runtimeBackend: effectiveRuntimeBackend } : {}),
      attestationNonce: nonce,
      attestationSignature,
    }),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Login failed (HTTP ${res.status})`);
    err.status = res.status;
    err.code = data.code || null;
    const retryAfterSec = Number(data.retryAfterSec || res.headers.get('retry-after') || 0);
    if (Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
      err.retryAfterSec = Math.ceil(retryAfterSec);
    }
    throw err;
  }

  const session = {
    authMode: 'USER',
    accessToken: data.accessToken,
    refreshToken: data.refreshToken,
    expiresAt: Date.now() + (data.expiresIn || 3600) * 1000,
    user: data.user,
    device: data.device,
    backendUrl: baseUrl,
  };

  await storageSet({ oosai_auth_session: session });
  return session;
}

export async function logoutDoctor() {
  const session = await getAuthSession();
  if (session?.accessToken) {
    try {
      const baseUrl = await getBackendUrl();
      const { headers } = await buildDeviceHeaders(session.accessToken);
      await fetchWithTimeout(`${baseUrl}/api/v1/auth/logout`, { method: 'POST', headers }, 3000);
    } catch {
      // Clear local session even if server unreachable
    }
  }
  await clearAuthSession();
}

export async function refreshAuthSession() {
  if (refreshSessionInFlight) return refreshSessionInFlight;

  const task = (async () => {
    const session = await getAuthSession();
    if (!session?.refreshToken) return null;
    const baseUrl = await getBackendUrl();
    const { headers } = await buildDeviceHeaders(null);
    let res;
    try {
      res = await fetchWithTimeout(`${baseUrl}/api/v1/auth/refresh`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ refreshToken: session.refreshToken }),
      });
    } catch {
      return null; // Network offline — keep existing session record for retry when back online
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (res.status === 401 || res.status === 403) {
        await clearAuthSession();
      }
      return null;
    }
    const updated = {
      authMode: data.authMode || session.authMode || 'WORKSTATION',
      accessToken: data.accessToken,
      refreshToken: data.refreshToken,
      expiresAt: Date.now() + (data.expiresIn || 3600) * 1000,
      user: data.user || null,
      device: data.device,
      backendUrl: baseUrl,
    };
    await storageSet({ oosai_auth_session: updated });
    return updated;
  })().finally(() => {
    if (refreshSessionInFlight === task) {
      refreshSessionInFlight = null;
    }
  });

  refreshSessionInFlight = task;
  return task;
}

/**
 * Ensures an active access token is available.
 * If configured via IT managed policy or manual IT setup, silently enrolls the workstation on demand.
 * NEVER throws on network failure so dictation works seamlessly even when the backend is unreachable!
 */
export async function ensureActiveSession({
  autoEnroll = true,
  modelProfile,
  runtimeBackend,
} = {}) {
  let session = await getAuthSession();
  const cfg = await loadEffectiveConfig().catch(() => null);
  const currentUrl = cfg?.serverUrl || '';

  // If IT policy switched serverUrl, clear stale session from old server and re-enroll
  if (session && currentUrl && session.backendUrl && session.backendUrl !== currentUrl) {
    await clearAuthSession();
    session = null;
  }

  if (session?.accessToken) {
    if (session.expiresAt && session.expiresAt <= Date.now() + 30_000) {
      const refreshed = await refreshAuthSession();
      if (refreshed?.accessToken) return refreshed;
      session = null;
    } else {
      return session;
    }
  }

  if (autoEnroll && cfg?.configured && cfg.serverUrl) {
    try {
      return await enrollWorkstation({
        backendUrl: cfg.serverUrl,
        enrollmentKey: cfg.enrollmentKey,
        workstationName: cfg.workstationName,
        ...(modelProfile ? { modelProfile } : {}),
        ...(runtimeBackend ? { runtimeBackend } : {}),
      });
    } catch {
      return null;
    }
  }

  return null;
}

async function authenticatedFetch(urlPath, { method = 'GET', extraHeaders = {}, body = undefined, timeoutMs = null } = {}) {
  let session = await ensureActiveSession({ autoEnroll: true });
  if (!session?.accessToken) throw new Error('Workstation not enrolled or server unreachable');
  const baseUrl = await getBackendUrl();

  const effectiveTimeout =
    typeof timeoutMs === 'number' && timeoutMs > 0
      ? timeoutMs
      : urlPath.includes('/masters/bundle') || urlPath.includes('/terminology/bundle')
        ? 10_000
        : DEFAULT_FETCH_TIMEOUT_MS;

  const doReq = async (token) => {
    const { headers } = await buildDeviceHeaders(token);
    return fetchWithTimeout(`${baseUrl}${urlPath}`, {
      method,
      headers: { ...headers, ...extraHeaders },
      body,
    }, effectiveTimeout);
  };

  let res = await doReq(session.accessToken);
  if (res.status === 401) {
    let recovered = null;
    if (session.refreshToken) {
      recovered = await refreshAuthSession();
    }
    if (!recovered?.accessToken) {
      await clearAuthSession();
      recovered = await ensureActiveSession({ autoEnroll: true });
    }
    if (recovered?.accessToken) {
      res = await doReq(recovered.accessToken);
    }
  }
  if (res.status === 403) {
    const clone = res.clone();
    const errJson = await clone.json().catch(() => ({}));
    if (errJson?.code === 'DEVICE_REVOKED') {
      await clearAuthSession();
    }
  }
  return res;
}

export async function fetchMasterBundle(sinceVersion = 0, etag = '') {
  const extraHeaders = etag ? { 'If-None-Match': etag } : {};
  const urlPath = `/api/v1/masters/bundle${sinceVersion ? `?sinceVersion=${sinceVersion}` : ''}`;
  const res = await authenticatedFetch(urlPath, { method: 'GET', extraHeaders });
  if (res.status === 304) {
    return { notModified: true };
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Catalog sync failed (HTTP ${res.status})`);
  }
  return { notModified: false, bundle: data };
}

export async function searchMasterCatalogApi(catalogType, query) {
  const q = String(query || '').trim();
  if (!q) return { source: 'none', items: [] };
  const urlPath = `/api/v1/masters/${encodeURIComponent(catalogType)}/search?q=${encodeURIComponent(q)}`;
  const res = await authenticatedFetch(urlPath, { method: 'GET' });
  const data = await res.json().catch(() => ({ items: [] }));
  if (!res.ok) {
    return { source: 'error', items: [], error: data.error };
  }
  return data;
}

export async function fetchCentralTerms() {
  const res = await authenticatedFetch('/api/v1/terms', { method: 'GET' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Central terms fetch failed (HTTP ${res.status})`);
  }
  const terms = await saveBackendTermsCache({
    version: data.version || 1,
    terms: Array.isArray(data.terms) ? data.terms : [],
  });
  return { version: data.version || 1, terms };
}

export async function fetchTerminologyBundle(etag = '') {
  const extraHeaders = etag ? { 'If-None-Match': etag } : {};
  const res = await authenticatedFetch('/api/v1/terminology/bundle', { method: 'GET', extraHeaders });
  if (res.status === 304) {
    return { notModified: true };
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Terminology bundle sync failed (HTTP ${res.status})`);
  }
  return { notModified: false, bundle: data };
}

/**
 * Transient text-only intranet refinement (`SERVER_TEXT` mode only; zero audio, zero retention).
 * Fast bounded timeout so offline/slow servers transparently fall back to LOCAL_PACKS!
 */
export async function refineTextWithServer(
  { text, specialtyPack = '', hostname = '', pathname = '' } = {},
  timeoutMs = 2800
) {
  try {
    const res = await authenticatedFetch('/api/v1/terminology/refine', {
      method: 'POST',
      timeoutMs,
      body: JSON.stringify({
        text: String(text || ''),
        specialtyPack,
        hostname,
        pathname,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        code: data.code || 'REFINE_FAILED',
        error: data.error || `Server refine failed (HTTP ${res.status})`,
        fallback: 'LOCAL_PACKS',
      };
    }
    return { ok: true, ...data };
  } catch (err) {
    return {
      ok: false,
      offline: true,
      code: 'SERVER_UNREACHABLE',
      error: err?.message || 'Server unreachable',
      fallback: 'LOCAL_PACKS',
    };
  }
}

/**
 * Submits a PHI-scrubbed terminology candidate (`origin: 'teach' | 'passive_diff'`).
 * Runs client-side PHI firewall FIRST before any network request leaves the workstation.
 */
export async function submitTerminologyCandidate({ from, to, specialtyPack = 'general-medicine', origin = 'teach' } = {}) {
  const check = validateCandidatePair(from, to, { origin });
  if (!check.ok) {
    return { ok: false, code: 'PHI_FIREWALL_REJECTED', phiCode: check.code, error: check.reason };
  }
  try {
    const res = await authenticatedFetch('/api/v1/terminology/candidates', {
      method: 'POST',
      body: JSON.stringify({
        from: check.from,
        to: check.to,
        specialtyPack,
        origin: check.origin,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        code: data.code || 'CANDIDATE_SUBMIT_FAILED',
        error: data.error || `Candidate submission failed (HTTP ${res.status})`,
      };
    }
    return { ok: true, ...data };
  } catch (err) {
    return {
      ok: false,
      offline: true,
      code: 'SERVER_UNREACHABLE',
      error: err?.message || 'Server unreachable',
    };
  }
}

export async function sendAuditBatch(events) {
  const list = Array.isArray(events) ? events : [events];
  if (list.length === 0) return { ok: true, recorded: 0 };

  const session = await ensureActiveSession({ autoEnroll: true });
  if (!session?.accessToken) {
    const cfg = await loadEffectiveConfig().catch(() => null);
    if (cfg?.configured) {
      // Configured workstation simply couldn't reach backend right now -> retry with backoff!
      return { ok: false, retryable: true, offline: true, error: 'Backend unreachable during auto-enrollment' };
    }
    return { ok: false, authFailed: true, skipped: true };
  }

  try {
    const res = await authenticatedFetch('/api/v1/audit/events', {
      method: 'POST',
      body: JSON.stringify({ events: list }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok) {
      return { ok: true, status: res.status, recorded: data.recorded ?? list.length };
    }
    if (res.status === 401 || res.status === 403) {
      return { ok: false, status: res.status, authFailed: true, error: data.error };
    }
    if (res.status === 400 || res.status === 413 || res.status === 415) {
      return {
        ok: false,
        status: res.status,
        permanentError: true,
        badIndex: typeof data.index === 'number' ? data.index : undefined,
        error: data.error,
      };
    }
    return { ok: false, status: res.status, retryable: true, error: data.error };
  } catch (err) {
    return { ok: false, retryable: true, error: err.message };
  }
}

export async function sendAuditEvent(event) {
  return sendAuditBatch([event]);
}
