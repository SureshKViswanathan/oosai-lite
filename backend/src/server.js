#!/usr/bin/env node
/**
 * OOSAI-Lite Ultra-Thin CPU Intranet Backend
 * - Pure Node 24 (node:http + node:sqlite + node:crypto + node:zlib)
 * - ZERO GPU, ZERO server-side STT/LLM, ZERO audio accepted (strict 415 enforcement)
 * - Responsibilities ONLY:
 *   1. User + Browser + Device authentication, brute-force protection & workstation binding
 *   2. Cached/compressed Master catalog sync/proxy (Prescriptions, Investigations, Diagnoses, Complaints)
 *   3. Tamper-evident hash-chained server-side audit logging across workstations & browsers
 *   4. Static intranet mirror for offline browser Whisper ONNX weights (strong ETag + immutable cache)
 */

import http from 'node:http';
import net from 'node:net';
import { URL } from 'node:url';
import { loadConfig, validateServerConfig } from './config.js';
import { openDatabase } from './db.js';
import { checkRequestAudioPolicy, scanObjectForAudioPayload } from './audioPolicy.js';
import {
  handleLogin,
  handleDeviceEnroll,
  handleRefreshToken,
  authenticateRequest,
  revokeAccessToken,
  logoutAllUserSessions,
} from './auth.js';
import { normalizeTermCorrectionList } from '../../shared/termCorrections.js';
import {
  buildTerminologyIndex,
  buildLasaIndex,
  resolveSpecialtyRouting,
  runTerminologyEngine,
} from '../../shared/terminologyEngine.js';
import {
  getTerminologyConfig,
  updateTerminologyConfig,
  listSpecialtyPacks,
  updateSpecialtyPacks,
  importPackRules,
  harvestMastersToPack,
  submitTerminologyCandidate,
  listTerminologyCandidates,
  approveTerminologyCandidate,
  rejectTerminologyCandidate,
  publishTerminologyRelease,
  rollbackTerminologyRelease,
  listTerminologyReleases,
  getTerminologyBundleCached,
  getDraftTerminologyBundle,
  getLegacyTermsFacade,
  replaceLegacyTermsFacade,
} from './terminologyStore.js';
import { refineTextWithCpuEngine } from './terminologyRefiner.js';
import { refineWithOptionalLlm } from './terminologyLlmAdapter.js';
import { AuthRateLimiter, listActiveLockouts, unlockRateLimit } from './rateLimiter.js';
import {
  getMasterBundleCached,
  matchesIfNoneMatch,
  selectContentEncoding,
  searchMasterCatalog,
} from './masterSync.js';
import {
  MAX_AUDIT_BATCH_SIZE,
  validateClientAuditEvent,
  writeAuditEvent,
  queryAuditLogsPage,
  formatAuditLogsCsv,
  normalizeUtcTimestamp,
  getAuditSummary,
  verifyAuditChain,
} from './audit.js';
import {
  listUsers,
  createUser,
  resetUserPassword,
  setUserActive,
  forceLogoutUser,
  deleteUser,
} from './users.js';
import { runHousekeeping } from './housekeeping.js';
import { serveModelAsset } from './modelMirror.js';
import {
  renderAdminDashboardHtml,
  renderAdminDashboardCss,
  renderAdminDashboardJs,
} from './adminDashboard.js';
import {
  listActiveDoctorProfiles,
  listAllDoctorProfilesAdmin,
  selectOrCreateDoctorProfile,
  getDoctorProfileRules,
  upsertDoctorProfileRules,
  deleteDoctorProfileRule,
  createDoctorProfileAdmin,
  patchDoctorProfileAdmin,
  setAllowSelfServiceProfiles,
  getDoctorProfileTemplates,
  upsertDoctorProfileTemplate,
  deleteDoctorProfileTemplate,
  listDepartmentTemplatesAdmin,
  upsertDepartmentTemplateAdmin,
  deleteDepartmentTemplateAdmin,
} from './doctorProfiles.js';
import {
  getFormularyPackCached,
  getFormularyStats,
  importHospitalFormulary,
  searchFormulary,
} from './formularyStore.js';
import {
  UPDATE_PAGE_CSP,
  compareSemver,
  generateWindowsUpdaterCmd,
  getExtensionReleaseInfo,
  renderUpdatePageCss,
  renderUpdatePageHtml,
  serveExtensionDownload,
  validateSafeServerBaseUrl,
} from './extensionRelease.js';
import { evaluateCorsOrigin, isIntranetHost, isLoopbackHost } from '../../shared/networkGuard.js';

const MAX_JSON_BODY = 256 * 1024; // 256KB max (prevents accidental/malicious audio uploads!)
const MAX_REFINE_BODY = 64 * 1024; // 64KB strict cap on SERVER_TEXT /api/v1/terminology/refine
const MAX_PACK_IMPORT_BODY = 2 * 1024 * 1024; // 2MB cap for bulk CSV/JSON specialty pack import
const MAX_CSV_EXPORT_ROWS = 25_000;
const CANDIDATE_RL_WINDOW_MS = 5 * 60 * 1000;
const CANDIDATE_RL_MAX_PER_WINDOW = 30;
const ALLOWED_CORS_HEADERS =
  'Content-Type, Authorization, X-OOSAI-Device-Id, X-OOSAI-Browser-Fingerprint, X-OOSAI-Browser, X-OOSAI-Extension-Version, X-OOSAI-Profile-Token, If-None-Match, Range, If-Range';
const ALLOWED_CORS_METHODS = 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS';
const EXPOSED_CORS_HEADERS =
  'ETag, X-OOSAI-Audio-Policy, X-OOSAI-SHA256, Retry-After, Content-Disposition, X-OOSAI-Export-Rows, X-OOSAI-Export-Truncated, Content-Range, Accept-Ranges, Content-Length';

const BASE_SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
};

const API_SECURITY_HEADERS = {
  ...BASE_SECURITY_HEADERS,
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
  'X-OOSAI-Audio-Policy': 'ZERO-AUDIO-IN-BROWSER-ONLY',
};

const NO_STORE_HEADERS = {
  'Cache-Control': 'no-store',
  Pragma: 'no-cache',
};

const ADMIN_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

function normalizeIp(ip) {
  const s = String(ip || '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  if (!s) return 'unknown';
  if (s.startsWith('::ffff:')) {
    const v4 = s.slice(7);
    if (net.isIP(v4) === 4) return v4;
  }
  return s;
}

function isTrustedProxyAddress(ip, trustProxy) {
  if (!trustProxy || trustProxy.mode === 'off') return false;
  const norm = normalizeIp(ip);
  if (trustProxy.mode === 'loopback') return isLoopbackHost(norm);
  if (trustProxy.mode === 'intranet') return isIntranetHost(norm);
  if (trustProxy.mode === 'list') {
    return trustProxy.trustedIps.some((trusted) => normalizeIp(trusted) === norm);
  }
  return false;
}

/**
 * Safely resolves client IP address.
 * - Ignores X-Forwarded-For unless OOSAI_TRUST_PROXY is opted in AND the direct socket peer
 *   is a trusted proxy.
 * - In 'intranet' mode (single-hop LAN reverse proxy where clients themselves have intranet IPs),
 *   only the single rightmost proxy-appended hop is accepted so LAN clients cannot spoof XFF.
 * - In 'loopback' or explicit IP 'list' mode, walks XFF right-to-left across trusted proxy hops
 *   and returns the first untrusted client IP, stopping safely on malformed entries.
 */
export function resolveClientIp(req, trustProxy) {
  const remoteRaw = req?.socket?.remoteAddress || 'unknown';
  const remote = normalizeIp(remoteRaw);
  if (!isTrustedProxyAddress(remote, trustProxy)) {
    return remote;
  }

  const xffRaw = req?.headers?.['x-forwarded-for'];
  if (!xffRaw) return remote;

  const rawHops = String(xffRaw)
    .split(',')
    .map((h) => normalizeIp(h))
    .filter(Boolean);

  if (rawHops.length === 0) return remote;

  if (trustProxy.mode === 'intranet') {
    const rightmost = rawHops[rawHops.length - 1];
    return net.isIP(rightmost) !== 0 ? rightmost : remote;
  }

  // Walk right-to-left across explicit/loopback proxy-appended hops and pick the first untrusted client IP
  for (let i = rawHops.length - 1; i >= 0; i--) {
    const hop = rawHops[i];
    if (net.isIP(hop) === 0) return remote;
    if (!isTrustedProxyAddress(hop, trustProxy)) {
      return hop;
    }
  }
  return net.isIP(rawHops[0]) !== 0 ? rawHops[0] : remote;
}

/**
 * Safely resolves external client protocol ('https' or 'http').
 * Honors X-Forwarded-Proto ONLY when the direct socket peer is a trusted proxy
 * (ignores spoofed X-Forwarded-Proto headers from untrusted peers!).
 */
export function resolveClientProto(req, trustProxy) {
  if (req?.socket?.encrypted) return 'https';
  const remote = normalizeIp(req?.socket?.remoteAddress || 'unknown');
  if (!isTrustedProxyAddress(remote, trustProxy)) {
    return 'http';
  }
  const raw = req?.headers?.['x-forwarded-proto'];
  if (!raw) return 'http';
  const hops = String(raw)
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const rightmost = hops[hops.length - 1];
  return rightmost === 'https' ? 'https' : 'http';
}

function buildCorsHeaders(allowOriginHeader) {
  if (!allowOriginHeader) return {};
  return {
    'Access-Control-Allow-Origin': allowOriginHeader,
    'Access-Control-Allow-Headers': ALLOWED_CORS_HEADERS,
    'Access-Control-Allow-Methods': ALLOWED_CORS_METHODS,
    'Access-Control-Expose-Headers': EXPOSED_CORS_HEADERS,
    Vary: 'Origin',
  };
}

function mergeVaryHeaders(baseHeaders, extraVaryToken) {
  const out = { ...baseHeaders };
  const existing = out.Vary || out.vary || '';
  const parts = existing
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (extraVaryToken && !parts.some((p) => p.toLowerCase() === extraVaryToken.toLowerCase())) {
    parts.push(extraVaryToken);
  }
  if (parts.length > 0) {
    delete out.vary;
    out.Vary = parts.join(', ');
  }
  return out;
}

function sendJson(res, status, data, extraHeaders = {}, corsHeaders = {}, { noStore = true } = {}) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload, 'utf8'),
    ...API_SECURITY_HEADERS,
    ...(noStore ? NO_STORE_HEADERS : {}),
    ...corsHeaders,
    ...extraHeaders,
  });
  res.end(payload);
}

function readTextBody(req, maxBytes = MAX_PACK_IMPORT_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        req.pause();
        const kb = Math.round(maxBytes / 1024);
        reject(Object.assign(new Error(`Request payload exceeds ${kb}KB limit`), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function readJsonBody(req, maxBytes = MAX_JSON_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        // Pause rather than req.destroy() so the HTTP 413 response flushes cleanly before closing
        req.pause();
        const kb = Math.round(maxBytes / 1024);
        reject(Object.assign(new Error(`Request payload exceeds ${kb}KB limit`), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('Invalid JSON body'), { status: 400 }));
      }
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

export function createBackendServer(configOverrides = {}) {
  const config = loadConfig(configOverrides);
  validateServerConfig(config);

  const db = openDatabase(config.dbPath, {
    seedDemoUsers: config.seedDemoUsers,
    bootstrapAdmin: config.bootstrapAdmin,
    terminologyDefaultMode: config.terminology?.defaultMode || 'LOCAL_PACKS',
  });

  const rateLimiter = new AuthRateLimiter(config.rateLimit, db);
  const candidateBuckets = new Map(); // deviceId -> timestamps[] (bounded sliding-window rate limit)
  const checkCandidateRateLimit = (deviceId) => {
    const now = Date.now();
    const key = String(deviceId || 'anon');
    if (candidateBuckets.size > 10_000) {
      for (const [k, arr] of candidateBuckets) {
        const fresh = arr.filter((t) => now - t < CANDIDATE_RL_WINDOW_MS);
        if (fresh.length === 0) candidateBuckets.delete(k);
        else candidateBuckets.set(k, fresh);
      }
    }
    const existing = (candidateBuckets.get(key) || []).filter((t) => now - t < CANDIDATE_RL_WINDOW_MS);
    if (existing.length >= CANDIDATE_RL_MAX_PER_WINDOW) {
      const oldest = existing[0] || now;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + CANDIDATE_RL_WINDOW_MS - now) / 1000));
      candidateBuckets.set(key, existing);
      return { allowed: false, retryAfterSec };
    }
    existing.push(now);
    candidateBuckets.set(key, existing);
    return { allowed: true, retryAfterSec: 0 };
  };
  const adminHtmlBuf = Buffer.from(renderAdminDashboardHtml(), 'utf8');
  const adminCssBuf = Buffer.from(renderAdminDashboardCss(), 'utf8');
  const adminJsBuf = Buffer.from(renderAdminDashboardJs(), 'utf8');
  const updateCssBuf = Buffer.from(renderUpdatePageCss(), 'utf8');
  const extensionsDirOverride = configOverrides.extensionsDir || '';

  // Periodic housekeeping timer (expired refresh/revoked tokens + audit retention window)
  const cleanupTimer = setInterval(() => {
    try {
      runHousekeeping(db, { auditRetentionDays: config.auditRetentionDays });
    } catch {
      // Do not crash background cleanup loop
    }
  }, config.cleanupIntervalMs);
  if (typeof cleanupTimer.unref === 'function') {
    cleanupTimer.unref();
  }

  const server = http.createServer(async (req, res) => {
    let corsHeaders = {};
    try {
      const ipAddress = resolveClientIp(req, config.trustProxy);
      const clientProto = resolveClientProto(req, config.trustProxy);
      if (clientProto === 'https') {
        res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
      }
      const corsEval = evaluateCorsOrigin(req.headers.origin, config.allowedOrigins);
      if (!corsEval.allowed) {
        return sendJson(res, 403, {
          error: 'Origin is not permitted by OOSAI-Lite intranet CORS policy',
          code: 'CORS_ORIGIN_FORBIDDEN',
        });
      }
      corsHeaders = buildCorsHeaders(corsEval.allowOriginHeader);

      let url;
      try {
        url = new URL(req.url, `${clientProto}://${req.headers.host || 'localhost'}`);
      } catch {
        return sendJson(res, 400, { error: 'Malformed request URL' }, {}, corsHeaders);
      }
      const pathname = url.pathname;
      const method = req.method.toUpperCase();

      // CORS preflight
      if (method === 'OPTIONS') {
        res.writeHead(204, {
          ...API_SECURITY_HEADERS,
          ...corsHeaders,
        });
        res.end();
        return;
      }

      // 1. Strict Zero-Audio Policy check on all requests
      const audioCheck = checkRequestAudioPolicy(req);
      if (!audioCheck.allowed) {
        writeAuditEvent(db, {
          eventType: 'AUDIO_POLICY_BLOCKED',
          deviceId: String(req.headers['x-oosai-device-id'] || 'UNKNOWN'),
          browserFamily: String(req.headers['x-oosai-browser'] || '').split('/')[0] || 'unknown',
          metadata: { pathname, reason: audioCheck.reason },
          ipAddress,
        });
        return sendJson(res, audioCheck.status, { error: audioCheck.reason, code: 'AUDIO_FORBIDDEN' }, {}, corsHeaders);
      }

      // 2. Public health & capabilities
      if (method === 'GET' && pathname === '/api/v1/health') {
        const mem = process.memoryUsage();
        return sendJson(
          res,
          200,
          {
            status: 'ok',
            service: 'oosai-lite-backend',
            gpuRequired: false,
            zeroAudioPolicy: true,
            rssMB: +(mem.rss / 1024 / 1024).toFixed(1),
            uptimeSec: Math.round(process.uptime()),
          },
          {},
          corsHeaders,
          { noStore: false }
        );
      }

      // 3. Static Intranet Clinical AI ONNX Model Mirror (read-only static files, HTTP Range, strong ETag, immutable cache)
      if ((method === 'GET' || method === 'HEAD') && pathname.startsWith('/api/v1/models/')) {
        const relPath = pathname.slice('/api/v1/models/'.length);
        return await serveModelAsset(config.modelsDir, relPath, req, res, corsHeaders, {
          nginxAccelPrefix: config.nginxAccelPrefix,
        });
      }

      // 3b. Centralized Zero-Internet On-Premises Extension Release & Zero-Admin Windows Updater (public intranet read-only)
      if ((method === 'GET' || method === 'HEAD') && pathname === '/api/v1/extension/version') {
        const rel = getExtensionReleaseInfo({ extensionsDir: extensionsDirOverride });
        if (matchesIfNoneMatch(req.headers['if-none-match'], rel.etag)) {
          res.writeHead(304, {
            ETag: rel.etag,
            'Cache-Control': 'no-cache',
            ...API_SECURITY_HEADERS,
            ...corsHeaders,
          });
          res.end();
          return;
        }
        const payload = JSON.stringify(rel.meta);
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(payload, 'utf8'),
          ETag: rel.etag,
          'Cache-Control': 'no-cache',
          ...API_SECURITY_HEADERS,
          ...corsHeaders,
        });
        res.end(method === 'HEAD' ? undefined : payload);
        return;
      }

      if ((method === 'GET' || method === 'HEAD') && pathname.startsWith('/api/v1/extension/download/')) {
        const rawBrowser = pathname.slice('/api/v1/extension/download/'.length);
        return await serveExtensionDownload(extensionsDirOverride, rawBrowser, req, res, corsHeaders);
      }

      if (method === 'GET' && pathname === '/api/v1/extension/updater/windows.cmd') {
        const rawBase = `${clientProto}://${req.headers.host || '127.0.0.1:8787'}`;
        const safeBase = validateSafeServerBaseUrl(rawBase);
        if (!safeBase) {
          return sendJson(
            res,
            400,
            { error: 'Invalid Host header for Windows updater generation', code: 'INVALID_HOST_HEADER' },
            {},
            corsHeaders
          );
        }
        const cmdText = generateWindowsUpdaterCmd(safeBase);
        const cmdBuf = Buffer.from(cmdText, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Content-Length': cmdBuf.length,
          'Content-Disposition': 'attachment; filename="oosai-install-updater.cmd"',
          ...BASE_SECURITY_HEADERS,
          ...NO_STORE_HEADERS,
          ...corsHeaders,
        });
        res.end(cmdBuf);
        return;
      }

      if (method === 'GET' && pathname === '/update') {
        const rel = getExtensionReleaseInfo({ extensionsDir: extensionsDirOverride });
        const safeBase = validateSafeServerBaseUrl(`${clientProto}://${req.headers.host || ''}`) || '';
        const htmlBuf = Buffer.from(renderUpdatePageHtml(rel.meta, safeBase), 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': htmlBuf.length,
          'Content-Security-Policy': UPDATE_PAGE_CSP,
          'Cross-Origin-Resource-Policy': 'same-origin',
          'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
          ...BASE_SECURITY_HEADERS,
          ...NO_STORE_HEADERS,
        });
        res.end(htmlBuf);
        return;
      }

      if (method === 'GET' && pathname === '/update/update.css') {
        res.writeHead(200, {
          'Content-Type': 'text/css; charset=utf-8',
          'Content-Length': updateCssBuf.length,
          'Cross-Origin-Resource-Policy': 'same-origin',
          'Cache-Control': 'no-cache',
          ...BASE_SECURITY_HEADERS,
        });
        res.end(updateCssBuf);
        return;
      }

      // 4. Intranet Audit & Workstation Dashboard (HTML + external JS + external CSS with strict CSP)
      if (method === 'GET' && (pathname === '/admin' || pathname === '/')) {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': adminHtmlBuf.length,
          'Content-Security-Policy': ADMIN_CSP,
          'Cross-Origin-Resource-Policy': 'same-origin',
          'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
          ...BASE_SECURITY_HEADERS,
          ...NO_STORE_HEADERS,
        });
        res.end(adminHtmlBuf);
        return;
      }

      if (method === 'GET' && pathname === '/admin/admin.css') {
        res.writeHead(200, {
          'Content-Type': 'text/css; charset=utf-8',
          'Content-Length': adminCssBuf.length,
          'Cross-Origin-Resource-Policy': 'same-origin',
          'Cache-Control': 'no-cache',
          ...BASE_SECURITY_HEADERS,
        });
        res.end(adminCssBuf);
        return;
      }

      if (method === 'GET' && pathname === '/admin/admin.js') {
        res.writeHead(200, {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Content-Length': adminJsBuf.length,
          'Cross-Origin-Resource-Policy': 'same-origin',
          'Cache-Control': 'no-cache',
          ...BASE_SECURITY_HEADERS,
        });
        res.end(adminJsBuf);
        return;
      }

      // Parse & scan JSON/CSV body for mutating endpoints
      let body = {};
      if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
        const isPackImport =
          method === 'POST' &&
          (/^\/api\/v1\/terminology\/packs\/[^/]+\/import$/.test(pathname) ||
            pathname === '/api/v1/formulary/import');
        const bodyLimit =
          pathname === '/api/v1/terminology/refine'
            ? MAX_REFINE_BODY
            : isPackImport
              ? MAX_PACK_IMPORT_BODY
              : MAX_JSON_BODY;
        const rawCt = String(req.headers['content-type'] || '').toLowerCase();
        const isRawCsvFormulary =
          method === 'POST' &&
          pathname === '/api/v1/formulary/import' &&
          (rawCt.startsWith('text/csv') || rawCt.startsWith('text/plain'));
        try {
          if (isRawCsvFormulary) {
            body = { csv: await readTextBody(req, bodyLimit) };
          } else {
            body = await readJsonBody(req, bodyLimit);
          }
        } catch (err) {
          const status = err.status || 400;
          const extra = status === 413 ? { Connection: 'close' } : {};
          return sendJson(res, status, { error: err.message }, extra, corsHeaders);
        }
        const audioHit = scanObjectForAudioPayload(body);
        if (audioHit) {
          writeAuditEvent(db, {
            eventType: 'AUDIO_POLICY_BLOCKED',
            deviceId: String(req.headers['x-oosai-device-id'] || body?.deviceId || 'UNKNOWN'),
            browserFamily: String(req.headers['x-oosai-browser'] || '').split('/')[0] || 'unknown',
            metadata: { pathname, reason: audioHit },
            ipAddress,
          });
          return sendJson(
            res,
            415,
            {
              error: `Zero-audio policy violation: ${audioHit}. Audio must never be transmitted to the server.`,
              code: 'AUDIO_FORBIDDEN',
            },
            {},
            corsHeaders
          );
        }
      }

      // 5. Auth endpoints (login, passwordless workstation enrollment & refresh token rotation with brute-force protection)
      if (method === 'POST' && pathname === '/api/v1/auth/login') {
        const result = await handleLogin(db, config, body, ipAddress, rateLimiter);
        return sendJson(res, result.status, result.body, result.headers || {}, corsHeaders);
      }

      if (method === 'POST' && pathname === '/api/v1/auth/device') {
        const result = await handleDeviceEnroll(db, config, body, ipAddress, rateLimiter);
        return sendJson(res, result.status, result.body, result.headers || {}, corsHeaders);
      }

      if (method === 'POST' && pathname === '/api/v1/auth/refresh') {
        const result = handleRefreshToken(db, config, body, req, ipAddress, rateLimiter);
        return sendJson(res, result.status, result.body, result.headers || {}, corsHeaders);
      }

      // 6. All remaining /api/v1/* endpoints require authenticated User OR Workstation Device JWT!
      const authRes = authenticateRequest(db, config, req, ipAddress);
      if (!authRes.ok) {
        return sendJson(res, authRes.status, { error: authRes.error, code: authRes.code }, {}, corsHeaders);
      }
      const { auth } = authRes;

      // Auth verify / session check
      if (method === 'GET' && pathname === '/api/v1/auth/me') {
        return sendJson(
          res,
          200,
          {
            authMode: auth.role === 'WORKSTATION' ? 'WORKSTATION' : 'USER',
            user:
              auth.role === 'WORKSTATION'
                ? null
                : {
                    id: auth.userId,
                    username: auth.sub,
                    doctorId: auth.doctorId,
                    doctorName: auth.doctorName,
                    department: auth.department,
                    role: auth.role,
                  },
            device: {
              deviceId: auth.deviceId,
              workstationName: auth.workstationName,
              browserFamily: auth.browserFamily,
              authMode: auth.device.auth_mode || (auth.role === 'WORKSTATION' ? 'DEVICE' : 'USER'),
              modelProfile: auth.device.model_profile || '',
              runtimeBackend: auth.device.runtime_backend || '',
              status: auth.device.status,
            },
          },
          {},
          corsHeaders
        );
      }

      if (method === 'POST' && pathname === '/api/v1/auth/logout') {
        db.exec('BEGIN IMMEDIATE');
        try {
          revokeAccessToken(db, auth);
          db.prepare('UPDATE devices SET token_epoch = token_epoch + 1 WHERE device_id = ?').run(auth.deviceId);
          if (auth.userId === null || auth.role === 'WORKSTATION') {
            db.prepare('UPDATE refresh_tokens SET revoked = 1 WHERE device_id = ?').run(auth.deviceId);
          } else {
            db.prepare('UPDATE refresh_tokens SET revoked = 1 WHERE user_id = ? AND device_id = ?').run(
              auth.userId,
              auth.deviceId
            );
          }
          writeAuditEvent(db, {
            eventType: 'AUTH_LOGOUT',
            userId: auth.userId,
            username: auth.sub,
            doctorName: auth.doctorName,
            deviceId: auth.deviceId,
            workstationName: auth.workstationName,
            browserFamily: auth.browserFamily,
            browserVersion: auth.device.browser_version,
            extensionVersion: String(req.headers['x-oosai-extension-version'] || auth.device.extension_version),
            ipAddress,
          });
          db.exec('COMMIT');
        } catch (err) {
          try { db.exec('ROLLBACK'); } catch {}
          throw err;
        }
        return sendJson(res, 200, { loggedOut: true }, {}, corsHeaders);
      }

      if (method === 'POST' && pathname === '/api/v1/auth/logout-all') {
        if (auth.userId === null || auth.role === 'WORKSTATION') {
          return sendJson(res, 403, { error: 'User account required for logout-all', code: 'USER_REQUIRED' }, {}, corsHeaders);
        }
        revokeAccessToken(db, auth);
        const result = logoutAllUserSessions(db, auth.userId, {
          actor: auth.sub,
          actorUserId: auth.userId,
          actorName: auth.doctorName,
          deviceId: auth.deviceId,
          workstationName: auth.workstationName,
          browserFamily: auth.browserFamily,
          browserVersion: auth.device.browser_version,
          extensionVersion: String(req.headers['x-oosai-extension-version'] || auth.device.extension_version),
          ipAddress,
          reason: 'SELF_LOGOUT_ALL',
        });
        return sendJson(
          res,
          200,
          { loggedOutAll: true, revokedRefreshTokens: result.revokedRefreshTokens },
          {},
          corsHeaders
        );
      }

      if (method === 'GET' && pathname === '/api/v1/auth/lockouts') {
        if (auth.role !== 'ADMIN') {
          return sendJson(
            res,
            403,
            { error: 'Admin role required to inspect active lockouts', code: 'ADMIN_REQUIRED' },
            {},
            corsHeaders
          );
        }
        return sendJson(res, 200, { lockouts: listActiveLockouts(db) }, {}, corsHeaders);
      }

      if (method === 'POST' && pathname === '/api/v1/auth/unlock') {
        if (auth.role !== 'ADMIN') {
          return sendJson(
            res,
            403,
            { error: 'Admin role required to unlock login lockouts', code: 'ADMIN_REQUIRED' },
            {},
            corsHeaders
          );
        }
        const r = unlockRateLimit(db, body, {
          actor: auth.sub,
          actorUserId: auth.userId,
          actorName: auth.doctorName,
          deviceId: auth.deviceId,
          workstationName: auth.workstationName,
          browserFamily: auth.browserFamily,
          ipAddress,
        });
        return sendJson(res, r.status, r.ok ? r : { error: r.error, code: r.code }, {}, corsHeaders);
      }

      // 7. Master Catalog Sync Bundle (version-cached serialized + precomputed strong ETag + br/gzip)
      if (method === 'GET' && pathname === '/api/v1/masters/bundle') {
        const cached = getMasterBundleCached(db);
        const ifNoneMatch = req.headers['if-none-match'];
        const sinceVersion = Number(url.searchParams.get('sinceVersion') || 0);
        if (matchesIfNoneMatch(ifNoneMatch, cached.etag) || (sinceVersion > 0 && sinceVersion >= cached.version)) {
          const headers304 = mergeVaryHeaders(
            {
              ETag: cached.etag,
              ...API_SECURITY_HEADERS,
              ...NO_STORE_HEADERS,
              ...corsHeaders,
            },
            'Accept-Encoding'
          );
          res.writeHead(304, headers304);
          res.end();
          return;
        }

        writeAuditEvent(db, {
          eventType: 'CATALOG_SYNC',
          userId: auth.userId,
          username: auth.sub,
          doctorName: auth.doctorName,
          deviceId: auth.deviceId,
          workstationName: auth.workstationName,
          browserFamily: auth.browserFamily,
          browserVersion: auth.device.browser_version,
          extensionVersion: String(req.headers['x-oosai-extension-version'] || auth.device.extension_version),
          metadata: {
            version: cached.version,
            prescriptions: cached.counts.prescriptions,
            investigations: cached.counts.investigations,
            diagnoses: cached.counts.diagnoses,
          },
          ipAddress,
        });

        const enc = selectContentEncoding(req.headers['accept-encoding']);
        const outBuf = enc === 'br' ? cached.brBuf : enc === 'gzip' ? cached.gzipBuf : cached.jsonBuf;
        const headers200 = mergeVaryHeaders(
          {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': outBuf.length,
            ...(enc !== 'identity' ? { 'Content-Encoding': enc } : {}),
            ETag: cached.etag,
            ...API_SECURITY_HEADERS,
            ...NO_STORE_HEADERS,
            ...corsHeaders,
          },
          'Accept-Encoding'
        );
        res.writeHead(200, headers200);
        res.end(outBuf);
        return;
      }

      // Live proxy search fallback for prescriptions / investigations / diagnoses
      if (method === 'GET' && /^\/api\/v1\/masters\/(prescriptions|investigations|diagnoses)\/search$/.test(pathname)) {
        const type = pathname.split('/')[4];
        const q = url.searchParams.get('q') || '';
        const result = await searchMasterCatalog(db, config, type, q);
        return sendJson(res, 200, result, {}, corsHeaders);
      }

      // Optional central medical/radiology term-correction list (backward-compatible facade over `custom-hospital`)
      if (method === 'GET' && pathname === '/api/v1/terms') {
        return sendJson(res, 200, getLegacyTermsFacade(db), {}, corsHeaders);
      }

      if (method === 'PUT' && pathname === '/api/v1/terms') {
        if (auth.role !== 'ADMIN') {
          return sendJson(
            res,
            403,
            { error: 'Admin role required to update central term corrections', code: 'ADMIN_REQUIRED' },
            {},
            corsHeaders
          );
        }
        const resTerms = replaceLegacyTermsFacade(db, config, body, {
          actor: auth.sub,
          actorUserId: auth.userId,
          actorName: auth.doctorName,
          deviceId: auth.deviceId,
          workstationName: auth.workstationName,
          browserFamily: auth.browserFamily,
          ipAddress,
        });
        return sendJson(res, 200, resTerms, {}, corsHeaders);
      }

      // 7b. Server-Configurable Medical Terminology Correction & Maturation APIs
      if (method === 'GET' && pathname === '/api/v1/terminology/bundle') {
        const cached = getTerminologyBundleCached(db, config);
        const ifNoneMatch = req.headers['if-none-match'];
        if (matchesIfNoneMatch(ifNoneMatch, cached.etag)) {
          const headers304 = mergeVaryHeaders(
            {
              ETag: cached.etag,
              ...API_SECURITY_HEADERS,
              ...NO_STORE_HEADERS,
              ...corsHeaders,
            },
            'Accept-Encoding'
          );
          res.writeHead(304, headers304);
          res.end();
          return;
        }
        const enc = selectContentEncoding(req.headers['accept-encoding']);
        const outBuf = enc === 'br' ? cached.brBuf : enc === 'gzip' ? cached.gzipBuf : cached.jsonBuf;
        const headers200 = mergeVaryHeaders(
          {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': outBuf.length,
            ...(enc !== 'identity' ? { 'Content-Encoding': enc } : {}),
            ETag: cached.etag,
            ...API_SECURITY_HEADERS,
            ...NO_STORE_HEADERS,
            ...corsHeaders,
          },
          'Accept-Encoding'
        );
        res.writeHead(200, headers200);
        res.end(outBuf);
        return;
      }

      if (method === 'POST' && pathname === '/api/v1/terminology/refine') {
        const termCfg = getTerminologyConfig(db, config);
        if (termCfg.mode !== 'SERVER_TEXT') {
          return sendJson(
            res,
            403,
            {
              error: `Server text refinement is disabled (current effective mode: ${termCfg.mode}, env ceiling: ${termCfg.maxMode})`,
              code: 'TERMINOLOGY_SERVER_TEXT_DISABLED',
            },
            {},
            corsHeaders
          );
        }
        const inputText = typeof body?.text === 'string' ? body.text : '';
        if (!inputText.trim()) {
          return sendJson(
            res,
            200,
            {
              refinedText: inputText,
              autoApplied: [],
              suggestions: [],
              lasaProtected: [],
              engine: 'cpu-ontology',
              latencyMs: 0,
            },
            {},
            corsHeaders
          );
        }

        const cachedBundle = getTerminologyBundleCached(db, config).bundle;
        let result = refineTextWithCpuEngine(inputText, cachedBundle, {
          specialtyPack: typeof body?.specialtyPack === 'string' ? body.specialtyPack : '',
          hostname: typeof body?.hostname === 'string' ? body.hostname : '',
          pathname: typeof body?.pathname === 'string' ? body.pathname : '',
          workstationName: auth.workstationName || '',
          autoApplyThreshold: termCfg.autoApplyThreshold,
          suggestThreshold: termCfg.suggestThreshold,
        });

        if (termCfg.serverTextUseLlm && termCfg.llmConfigured) {
          const lasaIdx = buildLasaIndex(cachedBundle.lasaBlocklist || []);
          result = await refineWithOptionalLlm(result, {
            config,
            lasaIndex: lasaIdx,
            autoApplyThreshold: termCfg.autoApplyThreshold,
            suggestThreshold: termCfg.suggestThreshold,
            specialtyPack: result.primaryPack,
            fetchImpl: configOverrides.llmFetchImpl || globalThis.fetch,
          });
        }

        // Strict zero-retention audit: logs ONLY numeric counts, specialty, latency, and engine (ZERO clinical text!)
        writeAuditEvent(db, {
          eventType: 'TERMINOLOGY_REFINED',
          userId: auth.userId,
          username: auth.sub,
          doctorName: auth.doctorName,
          deviceId: auth.deviceId,
          workstationName: auth.workstationName,
          browserFamily: auth.browserFamily,
          browserVersion: auth.device.browser_version,
          extensionVersion: String(req.headers['x-oosai-extension-version'] || auth.device.extension_version),
          latencyMs: Math.round(result.latencyMs || 0),
          metadata: {
            specialty: result.primaryPack,
            charCount: inputText.length,
            autoAppliedCount: (result.autoApplied || []).length,
            suggestionCount: (result.suggestions || []).length,
            latencyMs: Math.round(result.latencyMs || 0),
            engine: result.engine,
          },
          ipAddress,
        });

        return sendJson(
          res,
          200,
          {
            refinedText: result.refinedText,
            autoApplied: result.autoApplied || [],
            suggestions: result.suggestions || [],
            lasaProtected: result.lasaProtected || [],
            primaryPack: result.primaryPack,
            activePackKeys: result.activePackKeys,
            engine: result.engine,
            llmFallback: Boolean(result.llmFallback),
            latencyMs: result.latencyMs,
          },
          {},
          corsHeaders
        );
      }

      if (method === 'POST' && pathname === '/api/v1/terminology/candidates') {
        const rl = checkCandidateRateLimit(auth.deviceId);
        if (!rl.allowed) {
          return sendJson(
            res,
            429,
            {
              error: `Candidate submission rate limit exceeded. Retry in ${rl.retryAfterSec}s.`,
              code: 'CANDIDATE_RATE_LIMITED',
              retryAfterSec: rl.retryAfterSec,
            },
            { 'Retry-After': String(rl.retryAfterSec) },
            corsHeaders
          );
        }
        const resCand = submitTerminologyCandidate(db, config, body, {
          actor: auth.sub,
          actorUserId: auth.userId,
          actorName: auth.doctorName,
          deviceId: auth.deviceId,
          workstationName: auth.workstationName,
          browserFamily: auth.browserFamily,
          ipAddress,
        });
        return sendJson(
          res,
          resCand.status,
          resCand.ok ? resCand : { error: resCand.error, code: resCand.code, phiCode: resCand.phiCode },
          {},
          corsHeaders
        );
      }

      // ADMIN-Only Terminology Governance & Maturation Studio Endpoints
      if (pathname.startsWith('/api/v1/terminology/')) {
        if (auth.role !== 'ADMIN') {
          return sendJson(
            res,
            403,
            { error: 'Admin role required for terminology studio governance', code: 'ADMIN_REQUIRED' },
            {},
            corsHeaders
          );
        }
        const actorOpts = {
          actor: auth.sub,
          actorUserId: auth.userId,
          actorName: auth.doctorName,
          deviceId: auth.deviceId,
          workstationName: auth.workstationName,
          browserFamily: auth.browserFamily,
          ipAddress,
        };

        if (method === 'GET' && pathname === '/api/v1/terminology/config') {
          return sendJson(res, 200, getTerminologyConfig(db, config), {}, corsHeaders);
        }

        if (method === 'PUT' && pathname === '/api/v1/terminology/config') {
          const r = updateTerminologyConfig(db, config, body, actorOpts);
          return sendJson(res, r.status, r.ok ? r.config : { error: r.error, code: r.code }, {}, corsHeaders);
        }

        if (method === 'GET' && pathname === '/api/v1/terminology/packs') {
          const data = listSpecialtyPacks(db, {
            packKey: url.searchParams.get('packKey') || '',
            search: url.searchParams.get('search') || '',
            ruleType: url.searchParams.get('ruleType') || '',
            includeRules: url.searchParams.get('includeRules') !== '0',
            limit: url.searchParams.get('limit'),
            offset: url.searchParams.get('offset'),
          });
          return sendJson(res, 200, data, {}, corsHeaders);
        }

        if (method === 'PUT' && pathname === '/api/v1/terminology/packs') {
          const r = updateSpecialtyPacks(db, body, actorOpts);
          return sendJson(res, r.status, r.ok ? r : { error: r.error, code: r.code }, {}, corsHeaders);
        }

        const importMatch = /^\/api\/v1\/terminology\/packs\/([^/]+)\/import$/.exec(pathname);
        if (method === 'POST' && importMatch) {
          let packKey;
          try {
            packKey = decodeURIComponent(importMatch[1]);
          } catch {
            return sendJson(res, 400, { error: 'Malformed packKey' }, {}, corsHeaders);
          }
          const r = importPackRules(db, packKey, body, actorOpts);
          return sendJson(res, r.status, r.ok ? r : { error: r.error, code: r.code }, {}, corsHeaders);
        }

        if (method === 'POST' && pathname === '/api/v1/terminology/harvest-masters') {
          const r = harvestMastersToPack(db, actorOpts);
          return sendJson(res, r.status, r, {}, corsHeaders);
        }

        if (method === 'GET' && pathname === '/api/v1/terminology/candidates') {
          const candidates = listTerminologyCandidates(db, {
            status: url.searchParams.get('status') || 'pending',
            specialtyPack: url.searchParams.get('specialtyPack') || '',
            limit: url.searchParams.get('limit') || 100,
          });
          return sendJson(res, 200, { candidates }, {}, corsHeaders);
        }

        const candAction = /^\/api\/v1\/terminology\/candidates\/(\d+)\/(approve|reject)$/.exec(pathname);
        if (method === 'POST' && candAction) {
          const id = Number(candAction[1]);
          const action = candAction[2];
          const r =
            action === 'approve'
              ? approveTerminologyCandidate(db, id, body || {}, actorOpts)
              : rejectTerminologyCandidate(db, id, actorOpts);
          return sendJson(res, r.status, r.ok ? r : { error: r.error, code: r.code }, {}, corsHeaders);
        }

        if (method === 'POST' && pathname === '/api/v1/terminology/dry-run') {
          const sampleText = typeof body?.text === 'string' ? body.text : '';
          const useDraft = body?.useDraft !== false;
          const bundle = useDraft
            ? getDraftTerminologyBundle(db, config)
            : getTerminologyBundleCached(db, config).bundle;
          const requestedMode = String(body?.mode || bundle.config.mode || 'LOCAL_PACKS').toUpperCase();
          const specialtyPack = typeof body?.specialtyPack === 'string' ? body.specialtyPack : '';

          if (requestedMode === 'SERVER_TEXT') {
            const termCfg = getTerminologyConfig(db, config);
            let resRef = refineTextWithCpuEngine(sampleText, bundle, {
              specialtyPack,
              hostname: body?.hostname || '',
              pathname: body?.pathname || '',
              workstationName: body?.workstationName || '',
              autoApplyThreshold: bundle.config.autoApplyThreshold,
              suggestThreshold: bundle.config.suggestThreshold,
            });
            if (body?.useLlm && termCfg.llmConfigured && termCfg.maxMode === 'SERVER_TEXT') {
              const lasaIdx = buildLasaIndex(bundle.lasaBlocklist || []);
              resRef = await refineWithOptionalLlm(resRef, {
                config,
                lasaIndex: lasaIdx,
                autoApplyThreshold: bundle.config.autoApplyThreshold,
                suggestThreshold: bundle.config.suggestThreshold,
                specialtyPack: resRef.primaryPack,
                fetchImpl: configOverrides.llmFetchImpl || globalThis.fetch,
              });
            }
            return sendJson(
              res,
              200,
              {
                mode: 'SERVER_TEXT',
                originalText: sampleText,
                refinedText: resRef.refinedText,
                autoApplied: resRef.autoApplied,
                suggestions: resRef.suggestions,
                lasaProtected: resRef.lasaProtected,
                primaryPack: resRef.primaryPack,
                activePackKeys: resRef.activePackKeys,
                engine: resRef.engine,
                latencyMs: resRef.latencyMs,
              },
              {},
              corsHeaders
            );
          }

          const routing = resolveSpecialtyRouting(bundle, {
            hostname: body?.hostname || '',
            pathname: body?.pathname || '',
            workstationName: body?.workstationName || '',
            overridePackKey: specialtyPack,
          });
          const index = buildTerminologyIndex(bundle, {
            primaryPack: routing.primaryPack,
            activePackKeys: routing.activePackKeys,
          });
          const localRes = runTerminologyEngine(sampleText, index, {
            mode: requestedMode === 'OFF' ? 'OFF' : 'LOCAL_PACKS',
          });
          return sendJson(
            res,
            200,
            {
              mode: localRes.mode,
              originalText: sampleText,
              refinedText: localRes.text,
              autoApplied: localRes.autoApplied,
              suggestions: localRes.suggestions,
              lasaProtected: localRes.lasaProtected,
              primaryPack: routing.primaryPack,
              activePackKeys: routing.activePackKeys,
              engine: requestedMode === 'OFF' ? 'exact-only' : 'local-symspell-phonetic',
              latencyMs: localRes.latencyMs,
            },
            {},
            corsHeaders
          );
        }

        if (method === 'POST' && pathname === '/api/v1/terminology/publish') {
          const r = publishTerminologyRelease(db, config, { notes: body?.notes || '' }, actorOpts);
          return sendJson(res, r.status, r, {}, corsHeaders);
        }

        const rbMatch = /^\/api\/v1\/terminology\/rollback\/(\d+)$/.exec(pathname);
        if (method === 'POST' && rbMatch) {
          const r = rollbackTerminologyRelease(db, config, Number(rbMatch[1]), actorOpts);
          return sendJson(res, r.status, r.ok ? r : { error: r.error, code: r.code }, {}, corsHeaders);
        }

        if (method === 'GET' && pathname === '/api/v1/terminology/releases') {
          return sendJson(res, 200, { releases: listTerminologyReleases(db) }, {}, corsHeaders);
        }
      }

      // 7c. Roaming Per-User Doctor Profiles & Personal Pronunciation Dictionary (Workstation / User Bearer JWT required)
      if (method === 'GET' && pathname === '/api/v1/profiles') {
        return sendJson(res, 200, listActiveDoctorProfiles(db), {}, corsHeaders);
      }

      if (method === 'POST' && pathname === '/api/v1/profiles/select') {
        const result = selectOrCreateDoctorProfile(db, config, body, auth, ipAddress, {
          profileTokenTtlSec: configOverrides.profileTokenTtlSec,
        });
        if (!result.ok) {
          return sendJson(
            res,
            result.status,
            {
              error: result.error,
              code: result.code,
              ...(result.attemptsRemaining !== undefined ? { attemptsRemaining: result.attemptsRemaining } : {}),
              ...(result.locked !== undefined ? { locked: result.locked } : {}),
              ...(result.retryAfterSec !== undefined ? { retryAfterSec: result.retryAfterSec } : {}),
            },
            result.headers || {},
            corsHeaders
          );
        }
        return sendJson(res, result.status, result.body, result.etag ? { ETag: result.etag } : {}, corsHeaders);
      }

      const profileRulesMatch = /^\/api\/v1\/profiles\/([^/]+)\/rules$/.exec(pathname);
      if (profileRulesMatch) {
        let profileIdParam;
        try {
          profileIdParam = decodeURIComponent(profileRulesMatch[1]);
        } catch {
          return sendJson(res, 400, { error: 'Malformed profileId', code: 'INVALID_PROFILE_ID' }, {}, corsHeaders);
        }
        const profileToken = String(req.headers['x-oosai-profile-token'] || '').trim();

        if (method === 'GET') {
          const r = getDoctorProfileRules(db, config, profileIdParam, profileToken, auth);
          if (!r.ok) {
            return sendJson(res, r.status, { error: r.error, code: r.code }, {}, corsHeaders);
          }
          if (matchesIfNoneMatch(req.headers['if-none-match'], r.etag)) {
            res.writeHead(304, {
              ETag: r.etag,
              ...API_SECURITY_HEADERS,
              ...NO_STORE_HEADERS,
              ...corsHeaders,
            });
            res.end();
            return;
          }
          return sendJson(res, 200, r.body, { ETag: r.etag }, corsHeaders);
        }

        if (method === 'PUT') {
          const r = upsertDoctorProfileRules(db, config, profileIdParam, profileToken, body, auth, ipAddress);
          if (!r.ok) {
            return sendJson(
              res,
              r.status,
              { error: r.error, code: r.code, ...(r.warnings ? { warnings: r.warnings } : {}) },
              {},
              corsHeaders
            );
          }
          return sendJson(res, r.status, r.body, r.etag ? { ETag: r.etag } : {}, corsHeaders);
        }
      }

      const profileRuleDeleteMatch = /^\/api\/v1\/profiles\/([^/]+)\/rules\/([^/]+)$/.exec(pathname);
      if (method === 'DELETE' && profileRuleDeleteMatch) {
        let profileIdParam;
        try {
          profileIdParam = decodeURIComponent(profileRuleDeleteMatch[1]);
        } catch {
          return sendJson(res, 400, { error: 'Malformed profileId', code: 'INVALID_PROFILE_ID' }, {}, corsHeaders);
        }
        const profileToken = String(req.headers['x-oosai-profile-token'] || '').trim();
        const r = deleteDoctorProfileRule(
          db,
          config,
          profileIdParam,
          profileRuleDeleteMatch[2],
          profileToken,
          auth,
          ipAddress
        );
        if (!r.ok) {
          return sendJson(res, r.status, { error: r.error, code: r.code }, {}, corsHeaders);
        }
        return sendJson(res, r.status, r.body, r.etag ? { ETag: r.etag } : {}, corsHeaders);
      }

      // 7c-2. Indian Pharmacy Brand Formulary Pack & Admin Import APIs
      if (method === 'GET' && pathname === '/api/v1/formulary/pack') {
        const specialty = url.searchParams.get('specialty') || null;
        const cached = getFormularyPackCached(db, { specialty });
        if (matchesIfNoneMatch(req.headers['if-none-match'], cached.etag)) {
          const headers304 = mergeVaryHeaders(
            {
              ETag: cached.etag,
              ...API_SECURITY_HEADERS,
              ...NO_STORE_HEADERS,
              ...corsHeaders,
            },
            'Accept-Encoding'
          );
          res.writeHead(304, headers304);
          res.end();
          return;
        }
        const enc = selectContentEncoding(req.headers['accept-encoding']);
        const outBuf = enc === 'br' ? cached.brBuf : enc === 'gzip' ? cached.gzipBuf : cached.jsonBuf;
        const headers200 = mergeVaryHeaders(
          {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': outBuf.length,
            ...(enc !== 'identity' ? { 'Content-Encoding': enc } : {}),
            ETag: cached.etag,
            ...API_SECURITY_HEADERS,
            ...NO_STORE_HEADERS,
            ...corsHeaders,
          },
          'Accept-Encoding'
        );
        res.writeHead(200, headers200);
        res.end(outBuf);
        return;
      }

      if (method === 'GET' && pathname === '/api/v1/formulary/stats') {
        return sendJson(res, 200, getFormularyStats(db), {}, corsHeaders);
      }

      if (method === 'GET' && pathname === '/api/v1/formulary/search') {
        if (auth.role !== 'ADMIN') {
          return sendJson(
            res,
            403,
            { error: 'Admin role required to browse hospital formulary', code: 'ADMIN_REQUIRED' },
            {},
            corsHeaders
          );
        }
        const result = searchFormulary(db, {
          q: url.searchParams.get('q') || '',
          specialty: url.searchParams.get('specialty') || '',
          form: url.searchParams.get('form') || '',
          source: url.searchParams.get('source') || '',
          limit: url.searchParams.get('limit') || 50,
          offset: url.searchParams.get('offset') || 0,
        });
        return sendJson(res, 200, result, {}, corsHeaders);
      }

      if (method === 'POST' && pathname === '/api/v1/formulary/import') {
        if (auth.role !== 'ADMIN') {
          return sendJson(
            res,
            403,
            { error: 'Admin role required to import hospital formulary', code: 'ADMIN_REQUIRED' },
            {},
            corsHeaders
          );
        }
        const r = importHospitalFormulary(db, body, {
          actor: auth.sub,
          actorUserId: auth.userId,
          actorName: auth.doctorName,
          deviceId: auth.deviceId,
          workstationName: auth.workstationName,
          browserFamily: auth.browserFamily,
          ipAddress,
        });
        return sendJson(
          res,
          r.status,
          r.ok ? r : { error: r.error, code: r.code, ...(r.warnings ? { warnings: r.warnings } : {}) },
          r.etag ? { ETag: r.etag } : {},
          corsHeaders
        );
      }

      // 7c-3. Voice Templates & Dot-Macros per Doctor Profile (merged Department + Personal)
      const profileTemplatesMatch = /^\/api\/v1\/profiles\/([^/]+)\/templates$/.exec(pathname);
      if (profileTemplatesMatch) {
        let profileIdParam;
        try {
          profileIdParam = decodeURIComponent(profileTemplatesMatch[1]);
        } catch {
          return sendJson(res, 400, { error: 'Malformed profileId', code: 'INVALID_PROFILE_ID' }, {}, corsHeaders);
        }
        const profileToken = String(req.headers['x-oosai-profile-token'] || '').trim();

        if (method === 'GET') {
          const r = getDoctorProfileTemplates(db, config, profileIdParam, profileToken, auth);
          if (!r.ok) {
            return sendJson(res, r.status, { error: r.error, code: r.code }, {}, corsHeaders);
          }
          if (matchesIfNoneMatch(req.headers['if-none-match'], r.etag)) {
            res.writeHead(304, {
              ETag: r.etag,
              ...API_SECURITY_HEADERS,
              ...NO_STORE_HEADERS,
              ...corsHeaders,
            });
            res.end();
            return;
          }
          return sendJson(res, 200, r.body, { ETag: r.etag }, corsHeaders);
        }

        if (method === 'POST') {
          const r = upsertDoctorProfileTemplate(db, config, profileIdParam, profileToken, body, auth, ipAddress);
          if (!r.ok) {
            return sendJson(res, r.status, { error: r.error, code: r.code }, {}, corsHeaders);
          }
          return sendJson(res, r.status, r.body, r.etag ? { ETag: r.etag } : {}, corsHeaders);
        }
      }

      const profileTemplateDeleteMatch = /^\/api\/v1\/profiles\/([^/]+)\/templates\/([^/]+)$/.exec(pathname);
      if (method === 'DELETE' && profileTemplateDeleteMatch) {
        let profileIdParam;
        let templateIdParam;
        try {
          profileIdParam = decodeURIComponent(profileTemplateDeleteMatch[1]);
          templateIdParam = decodeURIComponent(profileTemplateDeleteMatch[2]);
        } catch {
          return sendJson(res, 400, { error: 'Malformed profileId or templateId', code: 'INVALID_PARAM' }, {}, corsHeaders);
        }
        const profileToken = String(req.headers['x-oosai-profile-token'] || '').trim();
        const r = deleteDoctorProfileTemplate(
          db,
          config,
          profileIdParam,
          templateIdParam,
          profileToken,
          auth,
          ipAddress
        );
        if (!r.ok) {
          return sendJson(res, r.status, { error: r.error, code: r.code }, {}, corsHeaders);
        }
        return sendJson(res, r.status, r.body, r.etag ? { ETag: r.etag } : {}, corsHeaders);
      }

      // 7c-4. Admin Department Voice Templates Governance APIs (ADMIN role required)
      if (pathname === '/api/v1/admin/templates' || pathname.startsWith('/api/v1/admin/templates/')) {
        if (auth.role !== 'ADMIN') {
          return sendJson(
            res,
            403,
            { error: 'Admin role required to manage department voice templates', code: 'ADMIN_REQUIRED' },
            {},
            corsHeaders
          );
        }
        const actorOpts = {
          actor: auth.sub,
          actorUserId: auth.userId,
          actorName: auth.doctorName,
          deviceId: auth.deviceId,
          workstationName: auth.workstationName,
          browserFamily: auth.browserFamily,
          ipAddress,
        };
        if (method === 'GET' && pathname === '/api/v1/admin/templates') {
          return sendJson(res, 200, listDepartmentTemplatesAdmin(db), {}, corsHeaders);
        }
        if (method === 'POST' && pathname === '/api/v1/admin/templates') {
          const r = upsertDepartmentTemplateAdmin(db, body, actorOpts);
          return sendJson(
            res,
            r.status,
            r.ok ? r : { error: r.error, code: r.code },
            {},
            corsHeaders
          );
        }
        const delTplMatch = /^\/api\/v1\/admin\/templates\/([^/]+)$/.exec(pathname);
        if (method === 'DELETE' && delTplMatch) {
          let templateIdParam;
          try {
            templateIdParam = decodeURIComponent(delTplMatch[1]);
          } catch {
            return sendJson(res, 400, { error: 'Malformed templateId', code: 'INVALID_TEMPLATE_ID' }, {}, corsHeaders);
          }
          const r = deleteDepartmentTemplateAdmin(db, templateIdParam, actorOpts);
          return sendJson(
            res,
            r.status,
            r.ok ? r : { error: r.error, code: r.code },
            {},
            corsHeaders
          );
        }
      }

      // 7d. IT Admin Doctor Profile Governance APIs (ADMIN role strictly required)
      if (pathname === '/api/v1/admin/profiles' || pathname.startsWith('/api/v1/admin/profiles/')) {
        if (auth.role !== 'ADMIN') {
          return sendJson(
            res,
            403,
            { error: 'Admin role required to manage doctor profiles', code: 'ADMIN_REQUIRED' },
            {},
            corsHeaders
          );
        }
        const actorOpts = {
          actor: auth.sub,
          actorUserId: auth.userId,
          actorName: auth.doctorName,
          deviceId: auth.deviceId,
          workstationName: auth.workstationName,
          browserFamily: auth.browserFamily,
          ipAddress,
        };

        if (method === 'GET' && pathname === '/api/v1/admin/profiles') {
          return sendJson(res, 200, listAllDoctorProfilesAdmin(db), {}, corsHeaders);
        }

        if (method === 'POST' && pathname === '/api/v1/admin/profiles') {
          const r = createDoctorProfileAdmin(db, body, actorOpts);
          return sendJson(
            res,
            r.status,
            r.ok ? { ok: true, profile: r.profile } : { error: r.error, code: r.code },
            {},
            corsHeaders
          );
        }

        if (method === 'PUT' && pathname === '/api/v1/admin/profiles/settings') {
          if (typeof body?.allowSelfServiceProfiles !== 'boolean') {
            return sendJson(
              res,
              400,
              { error: 'allowSelfServiceProfiles must be a boolean', code: 'INVALID_SETTING' },
              {},
              corsHeaders
            );
          }
          const r = setAllowSelfServiceProfiles(db, body.allowSelfServiceProfiles, actorOpts);
          return sendJson(res, r.status, { ok: true, allowSelfServiceProfiles: r.allowSelfServiceProfiles }, {}, corsHeaders);
        }

        const adminProfPatchMatch = /^\/api\/v1\/admin\/profiles\/([^/]+)$/.exec(pathname);
        if (method === 'PATCH' && adminProfPatchMatch) {
          let targetProfileId;
          try {
            targetProfileId = decodeURIComponent(adminProfPatchMatch[1]);
          } catch {
            return sendJson(res, 400, { error: 'Malformed profileId', code: 'INVALID_PROFILE_ID' }, {}, corsHeaders);
          }
          const r = patchDoctorProfileAdmin(db, targetProfileId, body, actorOpts);
          return sendJson(
            res,
            r.status,
            r.ok ? { ok: true, profile: r.profile } : { error: r.error, code: r.code },
            {},
            corsHeaders
          );
        }
      }

      // 8. Audit Event Ingestion (single or bounded batch with strict allow-listed metadata validation)
      if (method === 'POST' && pathname === '/api/v1/audit/events') {
        const events = Array.isArray(body.events) ? body.events : [body];
        if (events.length === 0) {
          return sendJson(res, 400, { error: 'Audit batch must contain at least one event', code: 'EMPTY_AUDIT_BATCH' }, {}, corsHeaders);
        }
        if (events.length > MAX_AUDIT_BATCH_SIZE) {
          return sendJson(
            res,
            400,
            {
              error: `Audit batch exceeds maximum size of ${MAX_AUDIT_BATCH_SIZE} events`,
              code: 'AUDIT_BATCH_TOO_LARGE',
            },
            {},
            corsHeaders
          );
        }

        const validatedEvents = [];
        for (let i = 0; i < events.length; i++) {
          const check = validateClientAuditEvent(events[i]);
          if (!check.ok) {
            return sendJson(
              res,
              400,
              { error: check.error, code: check.code, index: i },
              {},
              corsHeaders
            );
          }
          validatedEvents.push(check.event);
        }

        const extVersion = String(req.headers['x-oosai-extension-version'] || auth.device.extension_version || '1.0.0');
        const [bFam, bVer] = String(
          req.headers['x-oosai-browser'] || `${auth.browserFamily}/${auth.device.browser_version}`
        ).split('/');

        db.exec('BEGIN IMMEDIATE');
        try {
          for (const ev of validatedEvents) {
            writeAuditEvent(db, {
              eventType: ev.eventType,
              userId: auth.userId,
              username: auth.sub,
              doctorName: auth.doctorName,
              deviceId: auth.deviceId,
              workstationName: auth.workstationName,
              browserFamily: bFam || auth.browserFamily,
              browserVersion: bVer || auth.device.browser_version,
              extensionVersion: extVersion,
              emrHost: ev.emrHost,
              patientVisitRef: ev.patientVisitRef,
              filledCount: ev.filledCount,
              unmatchedCount: ev.unmatchedCount,
              removedCount: ev.removedCount,
              latencyMs: ev.latencyMs,
              metadata: ev.metadata,
              ipAddress,
            });
          }
          db.exec('COMMIT');
        } catch (err) {
          try { db.exec('ROLLBACK'); } catch {}
          throw err;
        }
        return sendJson(res, 201, { recorded: validatedEvents.length }, {}, corsHeaders);
      }

      if (method === 'GET' && pathname === '/api/v1/audit/logs') {
        const page = queryAuditLogsPage(db, {
          username:
            auth.role === 'ADMIN'
              ? url.searchParams.get('username')
              : auth.role === 'WORKSTATION'
                ? null
                : auth.sub,
          deviceId: auth.role === 'ADMIN' ? url.searchParams.get('deviceId') : auth.deviceId,
          workstation: auth.role === 'ADMIN' ? url.searchParams.get('workstation') : null,
          browserFamily: url.searchParams.get('browserFamily'),
          eventType: url.searchParams.get('eventType'),
          from: url.searchParams.get('from'),
          to: url.searchParams.get('to'),
          beforeId: url.searchParams.get('beforeId'),
          limit: url.searchParams.get('limit'),
        });
        if (!page.ok) {
          return sendJson(res, page.status || 400, { error: page.error, code: page.code }, {}, corsHeaders);
        }
        return sendJson(
          res,
          200,
          {
            logs: page.logs,
            hasMore: page.hasMore,
            nextBeforeId: page.nextBeforeId,
            totalMatched: page.totalMatched,
            limit: page.limit,
          },
          {},
          corsHeaders
        );
      }

      if (method === 'GET' && pathname === '/api/v1/audit/export') {
        if (auth.role !== 'ADMIN') {
          return sendJson(
            res,
            403,
            { error: 'Admin role required to export audit logs', code: 'ADMIN_REQUIRED' },
            {},
            corsHeaders
          );
        }
        const exportFilters = {
          username: url.searchParams.get('username') || null,
          deviceId: url.searchParams.get('deviceId') || null,
          workstation: url.searchParams.get('workstation') || null,
          browserFamily: url.searchParams.get('browserFamily') || null,
          eventType: url.searchParams.get('eventType') || null,
          from: url.searchParams.get('from') || null,
          to: url.searchParams.get('to') || null,
        };
        const page = queryAuditLogsPage(db, {
          ...exportFilters,
          limit: MAX_CSV_EXPORT_ROWS,
          maxLimit: MAX_CSV_EXPORT_ROWS,
          includeTotal: false,
        });
        if (!page.ok) {
          return sendJson(res, page.status || 400, { error: page.error, code: page.code }, {}, corsHeaders);
        }

        const activeFilters = {};
        for (const [k, v] of Object.entries(exportFilters)) {
          if (v && String(v).trim()) activeFilters[k] = String(v).trim().slice(0, 128);
        }

        writeAuditEvent(db, {
          eventType: 'AUDIT_LOG_EXPORTED',
          userId: auth.userId,
          username: auth.sub,
          doctorName: auth.doctorName,
          deviceId: auth.deviceId,
          workstationName: auth.workstationName,
          browserFamily: auth.browserFamily,
          browserVersion: auth.device.browser_version,
          metadata: {
            reason: 'CSV_EXPORT',
            format: 'csv',
            exportedRows: page.logs.length,
            truncated: Boolean(page.hasMore),
            filters: activeFilters,
          },
          ipAddress,
        });

        const csvBuf = Buffer.from(formatAuditLogsCsv(page.logs), 'utf8');
        const stamp = new Date().toISOString().replace(/[:.]/g, '').replace('T', '-').slice(0, 15) + 'Z';
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Length': csvBuf.length,
          'Content-Disposition': `attachment; filename="oosai-audit-${stamp}.csv"`,
          'X-OOSAI-Export-Rows': String(page.logs.length),
          'X-OOSAI-Export-Truncated': page.hasMore ? '1' : '0',
          ...API_SECURITY_HEADERS,
          ...NO_STORE_HEADERS,
          ...corsHeaders,
        });
        res.end(csvBuf);
        return;
      }

      if (method === 'GET' && pathname === '/api/v1/audit/summary') {
        if (auth.role !== 'ADMIN') {
          return sendJson(
            res,
            403,
            { error: 'Admin role required to access hospital-wide audit summary', code: 'ADMIN_REQUIRED' },
            {},
            corsHeaders
          );
        }
        const summary = getAuditSummary(db);
        const relInfo = getExtensionReleaseInfo({ extensionsDir: extensionsDirOverride });
        const serverExtVersion = relInfo.meta.version;
        const devVersionRows = db
          .prepare('SELECT device_id, extension_version FROM devices')
          .all();
        const extVerByDevice = new Map(devVersionRows.map((r) => [r.device_id, r.extension_version || '']));

        let upToDateCount = 0;
        let outdatedCount = 0;
        let unknownVersionCount = 0;
        summary.workstations = (summary.workstations || []).map((w) => {
          const extVer = extVerByDevice.get(w.device_id) || '';
          let extCompliance = 'unknown';
          if (extVer) {
            extCompliance = compareSemver(extVer, serverExtVersion) >= 0 ? 'up_to_date' : 'outdated';
          }
          if (w.status === 'ACTIVE') {
            if (extCompliance === 'up_to_date') upToDateCount++;
            else if (extCompliance === 'outdated') outdatedCount++;
            else unknownVersionCount++;
          }
          return {
            ...w,
            extension_version: extVer,
            extensionVersion: extVer,
            extensionCompliance: extCompliance,
          };
        });
        summary.extensionRelease = {
          version: serverExtVersion,
          buildTag: relInfo.meta.buildTag,
          publishedAt: relInfo.meta.publishedAt,
        };
        summary.extensionVersionCompliance = {
          serverVersion: serverExtVersion,
          upToDate: upToDateCount,
          outdated: outdatedCount,
          unknown: unknownVersionCount,
        };
        return sendJson(res, 200, summary, {}, corsHeaders);
      }

      if (method === 'GET' && pathname === '/api/v1/audit/verify') {
        if (auth.role !== 'ADMIN') {
          return sendJson(
            res,
            403,
            { error: 'Admin role required to verify audit hash chain', code: 'ADMIN_REQUIRED' },
            {},
            corsHeaders
          );
        }
        return sendJson(res, 200, verifyAuditChain(db, { updateCheckpoint: true }), {}, corsHeaders);
      }

      // 9. Workstation / Device Governance (ADMIN only)
      if (method === 'GET' && pathname === '/api/v1/devices') {
        if (auth.role !== 'ADMIN') {
          return sendJson(
            res,
            403,
            { error: 'Admin role required to list enrolled workstation devices', code: 'ADMIN_REQUIRED' },
            {},
            corsHeaders
          );
        }
        const devices = db
          .prepare(
            'SELECT device_id, username, workstation_name, browser_family, browser_version, extension_version, status, model_profile, runtime_backend, first_seen_at, last_seen_at, revoked_at FROM devices ORDER BY last_seen_at DESC'
          )
          .all()
          .map((d) => ({
            ...d,
            model_profile: d.model_profile || '',
            runtime_backend: d.runtime_backend || '',
            modelProfile: d.model_profile || '',
            runtimeBackend: d.runtime_backend || '',
            first_seen_at: normalizeUtcTimestamp(d.first_seen_at),
            last_seen_at: normalizeUtcTimestamp(d.last_seen_at),
            revoked_at: normalizeUtcTimestamp(d.revoked_at),
          }));
        return sendJson(res, 200, { devices }, {}, corsHeaders);
      }

      if (method === 'POST' && /^\/api\/v1\/devices\/[^/]+\/revoke$/.test(pathname)) {
        if (auth.role !== 'ADMIN') {
          return sendJson(
            res,
            403,
            { error: 'Admin role required to revoke workstation devices', code: 'ADMIN_REQUIRED' },
            {},
            corsHeaders
          );
        }
        let targetDeviceId;
        try {
          targetDeviceId = decodeURIComponent(pathname.split('/')[4]);
        } catch {
          return sendJson(res, 400, { error: 'Malformed device ID' }, {}, corsHeaders);
        }
        const existing = db.prepare('SELECT device_id, workstation_name FROM devices WHERE device_id = ?').get(targetDeviceId);
        if (!existing) {
          return sendJson(res, 404, { error: 'Device not found', deviceId: targetDeviceId }, {}, corsHeaders);
        }
        db.exec('BEGIN IMMEDIATE');
        try {
          db.prepare("UPDATE devices SET status = 'REVOKED', revoked_at = ?, token_epoch = token_epoch + 1 WHERE device_id = ?").run(
            new Date().toISOString(),
            targetDeviceId
          );
          db.prepare('UPDATE refresh_tokens SET revoked = 1 WHERE device_id = ?').run(targetDeviceId);
          writeAuditEvent(db, {
            eventType: 'DEVICE_REVOKED',
            userId: auth.userId,
            username: auth.sub,
            doctorName: auth.doctorName,
            deviceId: targetDeviceId,
            workstationName: existing.workstation_name || auth.workstationName,
            browserFamily: auth.browserFamily,
            metadata: { reason: 'ADMIN_DEVICE_REVOKE', revokedBy: auth.sub },
            ipAddress,
          });
          db.exec('COMMIT');
        } catch (err) {
          try { db.exec('ROLLBACK'); } catch {}
          throw err;
        }
        return sendJson(res, 200, { revoked: true, deviceId: targetDeviceId }, {}, corsHeaders);
      }

      // 10. User Management REST APIs (ADMIN only)
      if (pathname === '/api/v1/users' || pathname.startsWith('/api/v1/users/')) {
        if (auth.role !== 'ADMIN') {
          return sendJson(
            res,
            403,
            { error: 'Admin role required for user management', code: 'ADMIN_REQUIRED' },
            {},
            corsHeaders
          );
        }
        const actorOpts = {
          actor: auth.sub,
          actorUserId: auth.userId,
          actorName: auth.doctorName,
          deviceId: auth.deviceId,
          workstationName: auth.workstationName,
          browserFamily: auth.browserFamily,
          ipAddress,
        };

        if (method === 'GET' && pathname === '/api/v1/users') {
          return sendJson(res, 200, { users: listUsers(db) }, {}, corsHeaders);
        }
        if (method === 'POST' && pathname === '/api/v1/users') {
          const r = createUser(db, body, actorOpts);
          return sendJson(res, r.status, r.ok ? { user: r.user } : { error: r.error, code: r.code, reasons: r.reasons }, {}, corsHeaders);
        }
        const actionMatch = /^\/api\/v1\/users\/([^/]+)\/(reset-password|disable|enable|unlock|logout-all)$/.exec(pathname);
        if (method === 'POST' && actionMatch) {
          let targetUser;
          try {
            targetUser = decodeURIComponent(actionMatch[1]);
          } catch {
            return sendJson(res, 400, { error: 'Malformed username' }, {}, corsHeaders);
          }
          const action = actionMatch[2];
          let r;
          if (action === 'reset-password') {
            r = resetUserPassword(db, targetUser, body?.password, actorOpts);
          } else if (action === 'disable') {
            r = setUserActive(db, targetUser, false, { ...actorOpts, force: Boolean(body?.force) });
          } else if (action === 'enable') {
            r = setUserActive(db, targetUser, true, actorOpts);
          } else if (action === 'unlock') {
            r = unlockRateLimit(db, { username: targetUser }, actorOpts);
          } else {
            r = forceLogoutUser(db, targetUser, actorOpts);
          }
          return sendJson(res, r.status, r.ok ? r : { error: r.error, code: r.code, reasons: r.reasons }, {}, corsHeaders);
        }
        const delMatch = /^\/api\/v1\/users\/([^/]+)$/.exec(pathname);
        if (method === 'DELETE' && delMatch) {
          let targetUser;
          try {
            targetUser = decodeURIComponent(delMatch[1]);
          } catch {
            return sendJson(res, 400, { error: 'Malformed username' }, {}, corsHeaders);
          }
          const r = deleteUser(db, targetUser, actorOpts);
          return sendJson(res, r.status, r.ok ? r : { error: r.error, code: r.code }, {}, corsHeaders);
        }
      }

      return sendJson(res, 404, { error: 'Not Found', pathname }, {}, corsHeaders);
    } catch (err) {
      if (config.isProduction) {
        console.error('[oosai-lite-backend] Unhandled request error:', err?.message || err);
      }
      if (!res.headersSent) {
        return sendJson(
          res,
          500,
          config.isProduction
            ? { error: 'Internal server error' }
            : { error: 'Internal server error', detail: err?.message || 'Unexpected error' },
          {},
          corsHeaders
        );
      }
      try {
        res.end();
      } catch {}
    }
  });

  return {
    server,
    db,
    config,
    rateLimiter,
    runHousekeeping(opts = {}) {
      return runHousekeeping(db, { auditRetentionDays: config.auditRetentionDays, ...opts });
    },
    start() {
      return new Promise((resolve) => {
        server.listen(config.port, config.host, () => {
          const addr = server.address();
          const boundPort = typeof addr === 'object' && addr ? addr.port : config.port;
          const hostForUrl = config.host.includes(':') && !config.host.startsWith('[') ? `[${config.host}]` : config.host;
          resolve({ host: config.host, port: boundPort, url: `http://${hostForUrl}:${boundPort}` });
        });
      });
    },
    close() {
      clearInterval(cleanupTimer);
      return new Promise((resolve) => {
        server.close(() => {
          try {
            db.close();
          } catch {}
          resolve();
        });
        if (typeof server.closeIdleConnections === 'function') {
          server.closeIdleConnections();
        }
      });
    },
  };
}

// Run directly if invoked via CLI
if (process.argv[1] && process.argv[1].endsWith('server.js')) {
  const app = createBackendServer();
  let shuttingDown = false;
  const gracefulShutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[oosai-lite-backend] Received ${signal}, shutting down cleanly...`);
    const forceTimer = setTimeout(() => {
      console.error('[oosai-lite-backend] Forced exit after graceful shutdown timeout');
      process.exit(1);
    }, 8000);
    if (typeof forceTimer.unref === 'function') forceTimer.unref();
    app.close().then(
      () => process.exit(0),
      () => process.exit(1)
    );
  };
  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));

  app.start().then(({ url }) => {
    const mem = (process.memoryUsage().rss / 1024 / 1024).toFixed(1);
    console.log(`[oosai-lite-backend] Listening on ${url} (CPU-only, zero-audio, RSS=${mem}MB)`);
    console.log(`[oosai-lite-backend] Admin Audit Console: ${url}/admin`);
  });
}
