/**
 * Ultra-thin CPU Intranet Server Configuration
 * Zero GPU, zero audio processing, minimal footprint.
 * Enforces explicit strong secrets on non-loopback binds or production mode.
 */

import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isLoopbackHost, validateLlmEndpointUrl } from '../../shared/networkGuard.js';

export const TERMINOLOGY_MODE_RANK = Object.freeze({
  OFF: 0,
  LOCAL_PACKS: 1,
  SERVER_TEXT: 2,
});

export function normalizeTerminologyMode(raw, fallback = null) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const upper = String(raw).trim().toUpperCase();
  return Object.prototype.hasOwnProperty.call(TERMINOLOGY_MODE_RANK, upper) ? upper : null;
}

export function isModeWithinCeiling(mode, maxMode = 'LOCAL_PACKS') {
  const m = normalizeTerminologyMode(mode);
  const ceil = normalizeTerminologyMode(maxMode, 'LOCAL_PACKS');
  if (!m || !ceil) return false;
  return TERMINOLOGY_MODE_RANK[m] <= TERMINOLOGY_MODE_RANK[ceil];
}

export function clampTerminologyMode(mode, maxMode = 'LOCAL_PACKS') {
  const m = normalizeTerminologyMode(mode, 'LOCAL_PACKS');
  const ceil = normalizeTerminologyMode(maxMode, 'LOCAL_PACKS');
  return TERMINOLOGY_MODE_RANK[m] <= TERMINOLOGY_MODE_RANK[ceil] ? m : ceil;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BACKEND_ROOT = path.resolve(__dirname, '..');

export const DEV_DEFAULT_JWT_SECRET = crypto
  .createHash('sha256')
  .update('oosai-lite-intranet-dev-secret-change-in-prod')
  .digest('hex');

export const DEV_DEFAULT_ENROLLMENT_KEY = 'ONEHEALTH-INTRANET-2026';

const WEAK_SECRET_PATTERNS = new Set([
  'secret',
  'changeme',
  'change-me',
  'password',
  'default',
  'oosai-secret',
  DEV_DEFAULT_JWT_SECRET,
  DEV_DEFAULT_ENROLLMENT_KEY.toLowerCase(),
]);

function parseBoolEnv(raw, defaultVal = false) {
  if (raw === undefined || raw === null || raw === '') return defaultVal;
  const s = String(raw).trim().toLowerCase();
  if (s === '1' || s === 'true' || s === 'yes' || s === 'on') return true;
  if (s === '0' || s === 'false' || s === 'no' || s === 'off') return false;
  return defaultVal;
}

function normalizeNginxAccelPrefix(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const withLeading = s.startsWith('/') ? s : `/${s}`;
  return withLeading.replace(/\/+$/, '') || '';
}

function parseNumberEnv(raw, defaultVal, { min = -Infinity, max = Infinity } = {}) {
  if (raw === undefined || raw === null || raw === '') return defaultVal;
  const n = Number(raw);
  if (!Number.isFinite(n)) return defaultVal;
  return Math.min(max, Math.max(min, n));
}

function parseTrustProxy(raw) {
  if (raw === undefined || raw === null || raw === '' || raw === false) {
    return { mode: 'off', trustedIps: [] };
  }
  if (raw === true) {
    return { mode: 'loopback', trustedIps: [] };
  }
  const s = String(raw).trim();
  const lower = s.toLowerCase();
  if (lower === '0' || lower === 'false' || lower === 'off' || lower === 'no') {
    return { mode: 'off', trustedIps: [] };
  }
  if (lower === '1' || lower === 'true' || lower === 'loopback') {
    return { mode: 'loopback', trustedIps: [] };
  }
  if (lower === 'intranet' || lower === 'private') {
    return { mode: 'intranet', trustedIps: [] };
  }
  const ips = s
    .split(',')
    .map((ip) => ip.trim().toLowerCase())
    .filter(Boolean);
  return ips.length > 0 ? { mode: 'list', trustedIps: ips } : { mode: 'off', trustedIps: [] };
}

export function loadConfig(overrides = {}) {
  const dataDir = overrides.dataDir || process.env.OOSAI_DATA_DIR || path.join(BACKEND_ROOT, 'data');
  const host = String(overrides.host || process.env.OOSAI_HOST || '127.0.0.1').trim();
  const nodeEnv = String(overrides.nodeEnv ?? process.env.NODE_ENV ?? 'development').trim().toLowerCase();

  const explicitJwtSecret = overrides.jwtSecret ?? process.env.OOSAI_JWT_SECRET;
  const explicitEnrollmentKey = overrides.workstationEnrollmentKey ?? process.env.OOSAI_ENROLLMENT_KEY;

  const hasExplicitJwtSecret = Boolean(explicitJwtSecret && String(explicitJwtSecret).trim());
  const hasExplicitEnrollmentKey = Boolean(explicitEnrollmentKey && String(explicitEnrollmentKey).trim());

  const seedDemoUsers =
    overrides.seedDemoUsers !== undefined
      ? Boolean(overrides.seedDemoUsers)
      : parseBoolEnv(process.env.OOSAI_SEED_DEMO, false);

  const bootstrapAdminUser = String(
    overrides.bootstrapAdminUser ?? process.env.OOSAI_BOOTSTRAP_ADMIN_USER ?? ''
  ).trim();
  const bootstrapAdminPassword = String(
    overrides.bootstrapAdminPassword ?? process.env.OOSAI_BOOTSTRAP_ADMIN_PASSWORD ?? ''
  );
  const bootstrapAdminName = String(
    overrides.bootstrapAdminName ?? process.env.OOSAI_BOOTSTRAP_ADMIN_NAME ?? 'Hospital IT Administrator'
  ).trim();

  const trustProxyRaw = overrides.trustProxy !== undefined ? overrides.trustProxy : process.env.OOSAI_TRUST_PROXY;

  const allowedOrigins = Array.isArray(overrides.allowedOrigins)
    ? overrides.allowedOrigins.map((s) => String(s).trim()).filter(Boolean)
    : (process.env.OOSAI_ALLOWED_ORIGINS || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

  const rawMaxMode = overrides.termMaxMode ?? process.env.OOSAI_TERM_MAX_MODE;
  const parsedMaxMode = normalizeTerminologyMode(rawMaxMode, 'LOCAL_PACKS');
  const termMaxModeInvalid = Boolean(rawMaxMode !== undefined && rawMaxMode !== null && String(rawMaxMode).trim() !== '' && !parsedMaxMode);
  const termMaxMode = parsedMaxMode || 'LOCAL_PACKS';

  const rawDefaultMode = overrides.termDefaultMode ?? process.env.OOSAI_TERM_DEFAULT_MODE;
  const parsedDefaultMode = normalizeTerminologyMode(rawDefaultMode, 'LOCAL_PACKS');
  const termDefaultModeInvalid = Boolean(
    rawDefaultMode !== undefined && rawDefaultMode !== null && String(rawDefaultMode).trim() !== '' && !parsedDefaultMode
  );
  const termDefaultMode = clampTerminologyMode(parsedDefaultMode || 'LOCAL_PACKS', termMaxMode);

  const termAllowPassiveLearning =
    overrides.termAllowPassiveLearning !== undefined
      ? Boolean(overrides.termAllowPassiveLearning)
      : parseBoolEnv(process.env.OOSAI_TERM_ALLOW_PASSIVE_LEARNING, false);

  const termLlmUrl = String(overrides.termLlmUrl ?? process.env.OOSAI_TERM_LLM_URL ?? '').trim();
  const termLlmApiKey = String(overrides.termLlmApiKey ?? process.env.OOSAI_TERM_LLM_API_KEY ?? '').trim();
  const termLlmModel = String(overrides.termLlmModel ?? process.env.OOSAI_TERM_LLM_MODEL ?? '').trim();
  const termLlmTimeoutMs = parseNumberEnv(
    overrides.termLlmTimeoutMs ?? process.env.OOSAI_TERM_LLM_TIMEOUT_MS,
    2500,
    { min: 200, max: 15_000 }
  );
  const termLlmAllowPrivateVpc =
    overrides.termLlmAllowPrivateVpc !== undefined
      ? Boolean(overrides.termLlmAllowPrivateVpc)
      : parseBoolEnv(process.env.OOSAI_TERM_LLM_ALLOW_PRIVATE_VPC, false);
  const termLlmAllowedHosts = Array.isArray(overrides.termLlmAllowedHosts)
    ? overrides.termLlmAllowedHosts.map((s) => String(s).trim()).filter(Boolean)
    : String(process.env.OOSAI_TERM_LLM_ALLOWED_HOSTS || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

  return {
    host,
    port: parseNumberEnv(overrides.port ?? process.env.OOSAI_PORT, 8787, { min: 0, max: 65535 }),
    nodeEnv,
    isProduction: nodeEnv === 'production',
    isLoopbackBind: isLoopbackHost(host),
    dataDir,
    dbPath: overrides.dbPath || process.env.OOSAI_DB_PATH || path.join(dataDir, 'oosai-lite.sqlite'),
    modelsDir: overrides.modelsDir || process.env.OOSAI_MODELS_DIR || path.join(dataDir, 'models'),
    nginxAccelPrefix: normalizeNginxAccelPrefix(
      overrides.nginxAccelPrefix ?? process.env.OOSAI_NGINX_ACCEL_PREFIX
    ),
    jwtSecret: hasExplicitJwtSecret ? String(explicitJwtSecret).trim() : DEV_DEFAULT_JWT_SECRET,
    hasExplicitJwtSecret,
    accessTokenTtlSec: parseNumberEnv(overrides.accessTokenTtlSec ?? process.env.OOSAI_ACCESS_TTL, 3600, { min: 60 }),
    refreshTokenTtlSec: parseNumberEnv(overrides.refreshTokenTtlSec ?? process.env.OOSAI_REFRESH_TTL, 86400 * 7, { min: 300 }),
    workstationEnrollmentKey: hasExplicitEnrollmentKey
      ? String(explicitEnrollmentKey).trim()
      : DEV_DEFAULT_ENROLLMENT_KEY,
    hasExplicitEnrollmentKey,
    seedDemoUsers,
    bootstrapAdminPartial: Boolean((bootstrapAdminUser && !bootstrapAdminPassword) || (!bootstrapAdminUser && bootstrapAdminPassword)),
    bootstrapAdmin:
      bootstrapAdminUser && bootstrapAdminPassword
        ? {
            username: bootstrapAdminUser,
            password: bootstrapAdminPassword,
            doctorName: bootstrapAdminName || 'Hospital IT Administrator',
          }
        : null,
    trustProxy: parseTrustProxy(trustProxyRaw),
    auditRetentionDays: parseNumberEnv(overrides.auditRetentionDays ?? process.env.OOSAI_AUDIT_RETENTION_DAYS, 90, { min: 0 }),
    cleanupIntervalMs: parseNumberEnv(overrides.cleanupIntervalMs ?? process.env.OOSAI_CLEANUP_INTERVAL_MS, 15 * 60 * 1000, { min: 1000 }),
    lastSeenThrottleMs: parseNumberEnv(overrides.lastSeenThrottleMs ?? process.env.OOSAI_LAST_SEEN_THROTTLE_MS, 60_000, { min: 0 }),
    rateLimit: {
      loginMaxFailuresPerUser: parseNumberEnv(overrides.loginMaxFailuresPerUser ?? process.env.OOSAI_LOGIN_MAX_FAILURES_USER, 5, { min: 1 }),
      loginMaxFailuresPerIp: parseNumberEnv(overrides.loginMaxFailuresPerIp ?? process.env.OOSAI_LOGIN_MAX_FAILURES_IP, 15, { min: 1 }),
      refreshMaxFailuresPerIp: parseNumberEnv(overrides.refreshMaxFailuresPerIp ?? process.env.OOSAI_REFRESH_MAX_FAILURES_IP, 15, { min: 1 }),
      windowSec: parseNumberEnv(overrides.rateLimitWindowSec ?? process.env.OOSAI_LOGIN_WINDOW_SEC, 300, { min: 10 }),
      userLockoutSec: parseNumberEnv(overrides.userLockoutSec ?? process.env.OOSAI_LOGIN_LOCKOUT_SEC, 300, { min: 1 }),
      ipLockoutSec: parseNumberEnv(overrides.ipLockoutSec ?? process.env.OOSAI_IP_LOCKOUT_SEC, 900, { min: 1 }),
    },
    oneHealthEmrUrl: overrides.oneHealthEmrUrl || process.env.ONEHEALTH_EMR_URL || '',
    oneHealthAuthUrl: overrides.oneHealthAuthUrl || process.env.ONEHEALTH_AUTH_URL || '',
    allowedOrigins,
    terminology: {
      maxMode: termMaxMode,
      defaultMode: termDefaultMode,
      rawMaxMode: rawMaxMode ?? null,
      rawDefaultMode: rawDefaultMode ?? null,
      maxModeInvalid: termMaxModeInvalid,
      defaultModeInvalid: termDefaultModeInvalid,
      allowPassiveLearning: termAllowPassiveLearning,
      llmUrl: termLlmUrl,
      llmApiKey: termLlmApiKey,
      llmModel: termLlmModel,
      llmTimeoutMs: termLlmTimeoutMs,
      llmAllowPrivateVpc: termLlmAllowPrivateVpc,
      llmAllowedHosts: termLlmAllowedHosts,
    },
  };
}

const PLACEHOLDER_SECRET_RE =
  /replace[_-]?with|^change[_-]?me|^your[_-]?(?:strong|secret|jwt|enrollment)|<[^>]+>/i;

function isStrongSecret(secret, minLen) {
  if (!secret || typeof secret !== 'string') return false;
  const trimmed = secret.trim();
  if (trimmed.length < minLen) return false;
  if (WEAK_SECRET_PATTERNS.has(trimmed.toLowerCase())) return false;
  if (WEAK_SECRET_PATTERNS.has(trimmed)) return false;
  if (PLACEHOLDER_SECRET_RE.test(trimmed)) return false;
  // Reject trivial single-character repetition (e.g. "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
  if (new Set(trimmed).size < 6) return false;
  return true;
}

/**
 * Validates security-critical configuration before binding the HTTP server.
 * Refuses to start when bound to a non-loopback host or when NODE_ENV=production
 * unless strong explicit OOSAI_JWT_SECRET and OOSAI_ENROLLMENT_KEY are supplied.
 */
export function validateServerConfig(config) {
  if (config.bootstrapAdminPartial) {
    throw new Error(
      'Refusing to start OOSAI-Lite backend: both OOSAI_BOOTSTRAP_ADMIN_USER and OOSAI_BOOTSTRAP_ADMIN_PASSWORD must be set together'
    );
  }

  // Always enforce terminology hard ceilings & LLM intranet/VPC boundary (even on loopback!)
  const termProblems = [];
  if (config.terminology?.maxModeInvalid) {
    termProblems.push(
      `Invalid OOSAI_TERM_MAX_MODE="${config.terminology.rawMaxMode}" (expected OFF, LOCAL_PACKS, or SERVER_TEXT)`
    );
  }
  if (config.terminology?.defaultModeInvalid) {
    termProblems.push(
      `Invalid OOSAI_TERM_DEFAULT_MODE="${config.terminology.rawDefaultMode}" (expected OFF, LOCAL_PACKS, or SERVER_TEXT)`
    );
  }
  if (config.terminology?.llmUrl) {
    try {
      validateLlmEndpointUrl(config.terminology.llmUrl, {
        allowPrivateVpc: config.terminology.llmAllowPrivateVpc,
        allowedHosts: config.terminology.llmAllowedHosts,
        allowedOrigins: config.allowedOrigins,
      });
    } catch (err) {
      termProblems.push(err.message);
    }
  }
  if (termProblems.length > 0) {
    throw new Error(`Refusing to start OOSAI-Lite backend with invalid terminology configuration:\n  - ${termProblems.join('\n  - ')}`);
  }

  const requiresHardenedSecrets = Boolean(config.isProduction || !config.isLoopbackBind);
  if (!requiresHardenedSecrets) {
    return { hardened: false };
  }

  const problems = [];
  if (!config.hasExplicitJwtSecret) {
    problems.push('OOSAI_JWT_SECRET must be explicitly set when binding non-loopback or running in production');
  } else if (!isStrongSecret(config.jwtSecret, 32)) {
    problems.push(
      'OOSAI_JWT_SECRET must be a strong non-default secret of at least 32 characters with sufficient entropy'
    );
  }

  if (!config.hasExplicitEnrollmentKey) {
    problems.push('OOSAI_ENROLLMENT_KEY must be explicitly set when binding non-loopback or running in production');
  } else if (!isStrongSecret(config.workstationEnrollmentKey, 16)) {
    problems.push(
      'OOSAI_ENROLLMENT_KEY must be a strong non-default key of at least 16 characters (never ONEHEALTH-INTRANET-2026)'
    );
  }

  if (config.isProduction && config.seedDemoUsers) {
    problems.push('OOSAI_SEED_DEMO=1 is forbidden when NODE_ENV=production');
  }

  if (problems.length > 0) {
    throw new Error(`Refusing to start OOSAI-Lite backend with insecure configuration:\n  - ${problems.join('\n  - ')}`);
  }

  return { hardened: true };
}
