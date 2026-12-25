#!/usr/bin/env node
/**
 * OOSAI-Lite Pre-Deployment Preflight Validator (`npm run preflight`)
 * Validates a target .env file (or current process.env) BEFORE go-live:
 *  1. Node.js runtime & built-in node:sqlite support
 *  2. Secrets strength & production config guard (OOSAI_JWT_SECRET >= 32 chars,
 *     non-default OOSAI_ENROLLMENT_KEY >= 16 chars, OOSAI_SEED_DEMO=0 in prod, no partial bootstrap)
 *  3. OOSAI_TRUST_PROXY syntax & reverse-proxy sanity (rejects invalid tokens/IPs)
 *  4. OOSAI_ALLOWED_ORIGINS validation (forbids "*", malformed URLs, non-canonical origins)
 *  5. Whisper Tiny EN (q8) offline ONNX model files present & non-empty in OOSAI_MODELS_DIR
 *  6. Writable SQLite database directory (real create/write/unlink probe)
 *  7. Existing SQLite DB audit hash-chain integrity + active ADMIN presence check (if DB exists)
 *
 * Usage:
 *   node deploy/preflight.mjs [--env /etc/oosai-lite/oosai-lite.env] [--json] [--allow-dev]
 */

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { loadConfig, validateServerConfig, DEV_DEFAULT_ENROLLMENT_KEY } from '../backend/src/config.js';
import { verifyAuditChain } from '../backend/src/audit.js';
import { isLoopbackHost, validateLlmEndpointUrl } from '../shared/networkGuard.js';
import { MODEL_PROFILES, getModelSpec, getProfileSpec, getFilesForVariant } from '../shared/modelCatalog.js';

const DEFAULT_DATA_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'backend', 'data');

export const MODEL_ASSET_NAMES = [
  'config.json',
  'generation_config.json',
  'preprocessor_config.json',
  'tokenizer.json',
  'tokenizer_config.json',
  'vocab.json',
  'merges.txt',
  'normalizer.json',
  'special_tokens_map.json',
  'added_tokens.json',
  'onnx/encoder_model_quantized.onnx',
  'onnx/decoder_model_merged_quantized.onnx',
];

export const REQUIRED_MODEL_FILES = MODEL_ASSET_NAMES.map((f) => `Xenova/whisper-base.en/${f}`);
export const FALLBACK_MODEL_FILES = MODEL_ASSET_NAMES.map((f) => `Xenova/whisper-tiny.en/${f}`);

export function getProfileFiles(spec) {
  if (!spec) return [];
  const components = [[spec.vadModel, 'fp32']];
  if (!spec.streamingOnly && spec.sttModel) {
    components.push([spec.sttModel, spec.sttVariant]);
  }
  if (spec.streamModel) {
    components.push([spec.streamModel, spec.streamVariant || null]);
  }
  components.push([spec.defaultNerModel, 'cpu-q8']);

  const seen = new Set();
  const list = [];
  for (const [modelId, variantKey] of components) {
    if (!modelId) continue;
    let info = getFilesForVariant(modelId, variantKey);
    if (!info) {
      const modelSpec = getModelSpec(modelId);
      const variantNames = modelSpec ? Object.keys(modelSpec.variants || {}) : [];
      if (variantKey && variantNames.length === 1) {
        info = getFilesForVariant(modelId, null);
      } else {
        throw new Error(
          `Profile "${spec.id || 'unknown'}" references unknown model/variant "${modelId}" (${variantKey || 'default'})`
        );
      }
    }
    for (const f of info.files) {
      const rel = `${info.modelId}/${f}`;
      if (!seen.has(rel)) {
        seen.add(rel);
        list.push(rel);
      }
    }
  }
  return list;
}

const KNOWN_TRUST_PROXY_KEYWORDS = new Set(['0', '1', 'false', 'true', 'off', 'no', 'loopback', 'intranet', 'private']);

export function parseEnvFile(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const env = {};
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const cleaned = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eqIdx = cleaned.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = cleaned.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let val = cleaned.slice(eqIdx + 1).trim();
    if (val.startsWith('"')) {
      let out = '';
      let closed = false;
      for (let i = 1; i < val.length; i++) {
        if (val[i] === '\\' && i + 1 < val.length) {
          out += val[++i];
        } else if (val[i] === '"') {
          closed = true;
          break;
        } else {
          out += val[i];
        }
      }
      val = closed ? out : val;
    } else if (val.startsWith("'")) {
      const closeIdx = val.indexOf("'", 1);
      if (closeIdx >= 1) {
        val = val.slice(1, closeIdx);
      }
    } else {
      // Strip inline comments preceded by whitespace for unquoted values
      const hashIdx = val.search(/\s+#/);
      if (hashIdx >= 0) val = val.slice(0, hashIdx).trim();
    }
    env[key] = val;
  }
  return env;
}

function validateTrustProxySetting(rawVal) {
  if (rawVal === undefined || rawVal === null || String(rawVal).trim() === '') {
    return { valid: true, mode: 'off', normalized: 'off' };
  }
  const s = String(rawVal).trim();
  const lower = s.toLowerCase();
  if (KNOWN_TRUST_PROXY_KEYWORDS.has(lower)) {
    const mode =
      lower === '0' || lower === 'false' || lower === 'off' || lower === 'no'
        ? 'off'
        : lower === '1' || lower === 'true' || lower === 'loopback'
          ? 'loopback'
          : 'intranet';
    return { valid: true, mode, normalized: mode };
  }
  const ips = s
    .split(',')
    .map((x) => x.trim().replace(/^\[|\]$/g, ''))
    .filter(Boolean);
  if (ips.length === 0) {
    return { valid: false, error: 'OOSAI_TRUST_PROXY cannot be empty list' };
  }
  const invalid = ips.filter((ip) => net.isIP(ip) === 0);
  if (invalid.length > 0) {
    return {
      valid: false,
      error: `Invalid OOSAI_TRUST_PROXY value(s): ${invalid.join(', ')} (expected off, loopback, intranet, or comma-separated IPv4/IPv6 addresses)`,
    };
  }
  return { valid: true, mode: 'list', normalized: ips.join(',') };
}

function validateAllowedOriginsSetting(rawVal) {
  if (rawVal === undefined || rawVal === null || String(rawVal).trim() === '') {
    return { valid: true, origins: [] };
  }
  const list = Array.isArray(rawVal)
    ? rawVal.map((x) => String(x || '').trim()).filter(Boolean)
    : String(rawVal)
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean);

  const problems = [];
  for (const origin of list) {
    if (origin === '*' || origin.includes('*')) {
      problems.push(`Wildcard origin "${origin}" is forbidden in OOSAI_ALLOWED_ORIGINS`);
      continue;
    }
    try {
      const parsed = new URL(origin);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        problems.push(`Origin "${origin}" must use http: or https:`);
      } else if (parsed.username || parsed.password) {
        problems.push(`Origin "${origin}" must not contain embedded credentials`);
      } else if (parsed.origin !== origin) {
        problems.push(`Origin "${origin}" must be a canonical origin without path/query/trailing slash (use "${parsed.origin}")`);
      }
    } catch {
      problems.push(`Malformed URL in OOSAI_ALLOWED_ORIGINS: "${origin}"`);
    }
  }
  return problems.length === 0 ? { valid: true, origins: list } : { valid: false, problems };
}

export function runPreflight(options = {}) {
  const { envFile = null, env: rawEnvOverride = null, allowDev = false } = options;
  const checks = [];
  const add = (name, status, detail) => checks.push({ name, status, detail });

  // 1. Load target environment
  let targetEnv = rawEnvOverride ? { ...rawEnvOverride } : { ...process.env };
  if (envFile) {
    if (!fs.existsSync(envFile)) {
      add('env_file', 'FAIL', `Environment file not found: ${envFile}`);
      return { ok: false, checks };
    }
    try {
      const parsed = parseEnvFile(envFile);
      targetEnv = rawEnvOverride ? { ...parsed, ...rawEnvOverride } : { ...parsed };
      add('env_file', 'PASS', `Loaded ${Object.keys(parsed).length} variable(s) from ${envFile}`);
      try {
        const mode = fs.statSync(envFile).mode & 0o777;
        if ((mode & 0o007) !== 0 && !allowDev) {
          add(
            'env_file_permissions',
            'WARN',
            `Env file ${envFile} has mode 0${mode.toString(8)} (world-accessible); recommend chmod 0640 and chown root:oosai`
          );
        }
      } catch {}
    } catch (err) {
      add('env_file', 'FAIL', `Failed to read ${envFile}: ${err.message}`);
      return { ok: false, checks };
    }
  }

  // 2. Node runtime check
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  if (nodeMajor >= 22) {
    add('node_runtime', 'PASS', `Node.js v${process.versions.node} with built-in node:sqlite`);
  } else {
    add('node_runtime', 'FAIL', `Node.js >= 22 required; found v${process.versions.node}`);
  }

  // Validate explicit numeric knobs (catch typos like OOSAI_PORT=abc or OOSAI_ACCESS_TTL=1h instead of silent fallback)
  const numericProblems = [];
  const checkIntVar = (name, min, max) => {
    const raw = targetEnv[name];
    if (raw === undefined || raw === null || String(raw).trim() === '') return;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min || n > max) {
      numericProblems.push(`${name}="${raw}" must be an integer between ${min} and ${max}`);
    }
  };
  checkIntVar('OOSAI_PORT', 1, 65535);
  checkIntVar('OOSAI_ACCESS_TTL', 60, 86400 * 30);
  checkIntVar('OOSAI_REFRESH_TTL', 300, 86400 * 365);
  checkIntVar('OOSAI_AUDIT_RETENTION_DAYS', 0, 36500);
  checkIntVar('OOSAI_LOGIN_MAX_FAILURES_USER', 1, 1000);
  checkIntVar('OOSAI_LOGIN_MAX_FAILURES_IP', 1, 10000);
  checkIntVar('OOSAI_REFRESH_MAX_FAILURES_IP', 1, 10000);
  checkIntVar('OOSAI_LOGIN_WINDOW_SEC', 10, 86400);
  checkIntVar('OOSAI_LOGIN_LOCKOUT_SEC', 1, 86400 * 7);
  checkIntVar('OOSAI_IP_LOCKOUT_SEC', 1, 86400 * 7);
  checkIntVar('OOSAI_TERM_LLM_TIMEOUT_MS', 200, 15000);
  if (numericProblems.length > 0) {
    add('numeric_config', 'FAIL', numericProblems.join('; '));
  }

  // Build config strictly from targetEnv (zero ambient process.env leakage when --env or env override is passed!)
  const resolvedDataDir = targetEnv.OOSAI_DATA_DIR || DEFAULT_DATA_DIR;
  const resolvedDbPath = targetEnv.OOSAI_DB_PATH || path.join(resolvedDataDir, 'oosai-lite.sqlite');
  const resolvedModelsDir = targetEnv.OOSAI_MODELS_DIR || path.join(resolvedDataDir, 'models');
  const overrides = {
    nodeEnv: targetEnv.NODE_ENV ?? (allowDev ? 'development' : 'production'),
    host: targetEnv.OOSAI_HOST ?? '127.0.0.1',
    port: targetEnv.OOSAI_PORT ?? 8787,
    dataDir: resolvedDataDir,
    dbPath: resolvedDbPath,
    modelsDir: resolvedModelsDir,
    jwtSecret: targetEnv.OOSAI_JWT_SECRET ?? '',
    workstationEnrollmentKey: targetEnv.OOSAI_ENROLLMENT_KEY ?? '',
    accessTokenTtlSec: targetEnv.OOSAI_ACCESS_TTL ?? 3600,
    refreshTokenTtlSec: targetEnv.OOSAI_REFRESH_TTL ?? 86400 * 7,
    seedDemoUsers:
      targetEnv.OOSAI_SEED_DEMO === '1' ||
      String(targetEnv.OOSAI_SEED_DEMO || '').toLowerCase() === 'true',
    bootstrapAdminUser: targetEnv.OOSAI_BOOTSTRAP_ADMIN_USER ?? '',
    bootstrapAdminPassword: targetEnv.OOSAI_BOOTSTRAP_ADMIN_PASSWORD ?? '',
    bootstrapAdminName: targetEnv.OOSAI_BOOTSTRAP_ADMIN_NAME ?? 'Hospital IT Administrator',
    trustProxy: targetEnv.OOSAI_TRUST_PROXY ?? 'off',
    auditRetentionDays: targetEnv.OOSAI_AUDIT_RETENTION_DAYS ?? 90,
    cleanupIntervalMs: targetEnv.OOSAI_CLEANUP_INTERVAL_MS ?? 15 * 60 * 1000,
    lastSeenThrottleMs: targetEnv.OOSAI_LAST_SEEN_THROTTLE_MS ?? 60_000,
    loginMaxFailuresPerUser: targetEnv.OOSAI_LOGIN_MAX_FAILURES_USER ?? 5,
    loginMaxFailuresPerIp: targetEnv.OOSAI_LOGIN_MAX_FAILURES_IP ?? 15,
    refreshMaxFailuresPerIp: targetEnv.OOSAI_REFRESH_MAX_FAILURES_IP ?? 15,
    rateLimitWindowSec: targetEnv.OOSAI_LOGIN_WINDOW_SEC ?? 300,
    userLockoutSec: targetEnv.OOSAI_LOGIN_LOCKOUT_SEC ?? 300,
    ipLockoutSec: targetEnv.OOSAI_IP_LOCKOUT_SEC ?? 900,
    allowedOrigins: targetEnv.OOSAI_ALLOWED_ORIGINS
      ? String(targetEnv.OOSAI_ALLOWED_ORIGINS)
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : [],
    oneHealthEmrUrl: targetEnv.ONEHEALTH_EMR_URL ?? '',
    oneHealthAuthUrl: targetEnv.ONEHEALTH_AUTH_URL ?? '',
    termMaxMode: targetEnv.OOSAI_TERM_MAX_MODE ?? 'LOCAL_PACKS',
    termDefaultMode: targetEnv.OOSAI_TERM_DEFAULT_MODE ?? 'LOCAL_PACKS',
    termAllowPassiveLearning:
      targetEnv.OOSAI_TERM_ALLOW_PASSIVE_LEARNING === '1' ||
      String(targetEnv.OOSAI_TERM_ALLOW_PASSIVE_LEARNING || '').toLowerCase() === 'true',
    termLlmUrl: targetEnv.OOSAI_TERM_LLM_URL ?? '',
    termLlmApiKey: targetEnv.OOSAI_TERM_LLM_API_KEY ?? '',
    termLlmModel: targetEnv.OOSAI_TERM_LLM_MODEL ?? '',
    termLlmTimeoutMs: targetEnv.OOSAI_TERM_LLM_TIMEOUT_MS ?? 2500,
    termLlmAllowPrivateVpc:
      targetEnv.OOSAI_TERM_LLM_ALLOW_PRIVATE_VPC === '1' ||
      String(targetEnv.OOSAI_TERM_LLM_ALLOW_PRIVATE_VPC || '').toLowerCase() === 'true',
    termLlmAllowedHosts: targetEnv.OOSAI_TERM_LLM_ALLOWED_HOSTS
      ? String(targetEnv.OOSAI_TERM_LLM_ALLOWED_HOSTS)
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : [],
  };

  const config = loadConfig(overrides);

  if (!allowDev && targetEnv.NODE_ENV && config.nodeEnv !== 'production') {
    add(
      'node_env',
      'WARN',
      `NODE_ENV="${targetEnv.NODE_ENV}" is not "production"; set NODE_ENV=production to enforce hardened runtime errors & guards`
    );
  }

  // 3. Security configuration & secret strength check (strict production check unless --allow-dev)
  const checkConfig = allowDev ? config : { ...config, isProduction: true, nodeEnv: 'production' };
  try {
    validateServerConfig(checkConfig);
    // Catch unfilled template placeholders explicitly
    if (/REPLACE_WITH_/i.test(config.jwtSecret) || /REPLACE_WITH_/i.test(config.workstationEnrollmentKey)) {
      add('secrets', 'FAIL', 'Placeholder value "REPLACE_WITH_..." detected in OOSAI_JWT_SECRET or OOSAI_ENROLLMENT_KEY');
    } else if (config.workstationEnrollmentKey === DEV_DEFAULT_ENROLLMENT_KEY && !allowDev) {
      add('secrets', 'FAIL', 'OOSAI_ENROLLMENT_KEY must not use dev default ONEHEALTH-INTRANET-2026');
    } else {
      add(
        'secrets',
        'PASS',
        `Strong OOSAI_JWT_SECRET (${config.jwtSecret.length} chars) & non-default OOSAI_ENROLLMENT_KEY (${config.workstationEnrollmentKey.length} chars); OOSAI_SEED_DEMO=${config.seedDemoUsers ? '1' : '0'}`
      );
    }
  } catch (err) {
    add('secrets', 'FAIL', err.message.replace(/\s+/g, ' ').trim());
  }

  // Warn if lingering startup bootstrap password is still in env file
  if (config.bootstrapAdmin?.password) {
    add(
      'bootstrap_admin_env',
      'WARN',
      'OOSAI_BOOTSTRAP_ADMIN_PASSWORD is set in env; remove it after initial admin creation (prefer manage-users CLI)'
    );
  }

  // 4. Trust-proxy validation
  const tpCheck = validateTrustProxySetting(targetEnv.OOSAI_TRUST_PROXY);
  if (!tpCheck.valid) {
    add('trust_proxy', 'FAIL', tpCheck.error);
  } else if (!allowDev && isLoopbackHost(config.host) && tpCheck.mode === 'off') {
    add(
      'trust_proxy',
      'WARN',
      'OOSAI_HOST is loopback (127.0.0.1) with OOSAI_TRUST_PROXY=off; if behind local Nginx/Caddy, set OOSAI_TRUST_PROXY=loopback'
    );
  } else {
    add('trust_proxy', 'PASS', `OOSAI_TRUST_PROXY=${tpCheck.normalized} (host=${config.host}:${config.port})`);
  }

  // 5. Allowed CORS origins validation
  const corsCheck = validateAllowedOriginsSetting(targetEnv.OOSAI_ALLOWED_ORIGINS);
  if (!corsCheck.valid) {
    add('allowed_origins', 'FAIL', corsCheck.problems.join('; '));
  } else {
    add(
      'allowed_origins',
      'PASS',
      corsCheck.origins.length > 0
        ? `${corsCheck.origins.length} explicit origin(s) validated (no wildcards)`
        : 'Default intranet + browser-extension CORS allowlist active'
    );
  }

  // 5b. Terminology hard security ceilings & optional LLM endpoint boundary check
  const termProblems = [];
  if (config.terminology.maxModeInvalid) {
    termProblems.push(
      `Invalid OOSAI_TERM_MAX_MODE="${targetEnv.OOSAI_TERM_MAX_MODE}" (expected OFF, LOCAL_PACKS, or SERVER_TEXT)`
    );
  }
  if (config.terminology.defaultModeInvalid) {
    termProblems.push(
      `Invalid OOSAI_TERM_DEFAULT_MODE="${targetEnv.OOSAI_TERM_DEFAULT_MODE}" (expected OFF, LOCAL_PACKS, or SERVER_TEXT)`
    );
  }
  if (config.terminology.llmUrl) {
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
    add('terminology_ceilings', 'FAIL', termProblems.join('; '));
  } else {
    const llmDesc = config.terminology.llmUrl
      ? `optional LLM configured (${config.terminology.llmModel || 'default-model'}, timeout=${config.terminology.llmTimeoutMs}ms)`
      : 'zero-GPU CPU only (no LLM)';
    add(
      'terminology_ceilings',
      'PASS',
      `OOSAI_TERM_MAX_MODE=${config.terminology.maxMode}, default=${config.terminology.defaultMode}, passiveLearningCeiling=${config.terminology.allowPassiveLearning ? '1' : '0'}, ${llmDesc}`
    );
  }

  // 6. Offline Clinical AI / Whisper ONNX model mirror & manifest.json validation
  const checkModelSet = (files) => {
    const missing = [];
    let bytes = 0;
    for (const rel of files) {
      const full = path.join(config.modelsDir, rel);
      if (!fs.existsSync(full)) {
        missing.push(rel);
      } else {
        const st = fs.statSync(full);
        if (!st.isFile() || st.size <= 0) {
          missing.push(`${rel} (empty)`);
        } else {
          bytes += st.size;
        }
      }
    }
    return { missing, bytes };
  };

  let manifestData = null;
  const manifestPath = path.join(config.modelsDir, 'manifest.json');
  if (fs.existsSync(manifestPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (!parsed || parsed.schemaVersion !== 1 || !parsed.models || typeof parsed.models !== 'object') {
        add('model_manifest', 'FAIL', `Invalid manifest.json schema in ${manifestPath}`);
      } else {
        manifestData = parsed;
        const manifestProblems = [];
        let manifestFileCount = 0;
        for (const [modelId, entry] of Object.entries(parsed.models)) {
          const files = entry?.files || {};
          for (const [rel, meta] of Object.entries(files)) {
            manifestFileCount++;
            const full = path.join(config.modelsDir, ...modelId.split('/'), rel);
            if (!fs.existsSync(full)) {
              manifestProblems.push(`missing ${modelId}/${rel}`);
            } else {
              const st = fs.statSync(full);
              if (!st.isFile() || (Number.isFinite(meta?.bytes) && st.size !== meta.bytes)) {
                manifestProblems.push(`size mismatch ${modelId}/${rel} (expected ${meta?.bytes}, got ${st.size})`);
              }
            }
          }
        }
        if (manifestProblems.length > 0) {
          add(
            'model_manifest',
            'FAIL',
            `manifest.json inconsistency (${manifestProblems.length} issue(s), e.g. ${manifestProblems[0]})`
          );
        } else {
          add(
            'model_manifest',
            'PASS',
            `manifest.json valid (${Object.keys(parsed.models).length} model(s), ${manifestFileCount} file(s) size-verified)`
          );
        }
      }
    } catch (err) {
      add('model_manifest', 'FAIL', `Failed to parse manifest.json in ${manifestPath}: ${err.message}`);
    }
  }

  const explicitProfile = String(targetEnv.OOSAI_MODEL_PROFILE || '').trim();
  const isExplicitNonAuto = Boolean(explicitProfile && explicitProfile !== 'auto');
  const validProfileIds = Object.keys(MODEL_PROFILES);

  if (isExplicitNonAuto) {
    const profileSpec = getProfileSpec(explicitProfile);
    if (!profileSpec) {
      add(
        'whisper_models',
        'FAIL',
        `Unknown OOSAI_MODEL_PROFILE="${explicitProfile}" (expected one of: ${validProfileIds.join(', ')})`
      );
    } else {
      const profileFiles = getProfileFiles(profileSpec);
      const profileCheck = profileFiles.length > 0 ? checkModelSet(profileFiles) : { missing: ['unconfigured'], bytes: 0 };
      if (profileCheck.missing.length === 0) {
        add(
          'whisper_models',
          'PASS',
          `Profile "${profileSpec.id}" complete (${profileFiles.length} file(s), ${(profileCheck.bytes / 1024 / 1024).toFixed(1)} MB)${manifestData ? ' with manifest.json' : ''} in ${config.modelsDir}`
        );
      } else {
        add(
          'whisper_models',
          'FAIL',
          `Missing ${profileCheck.missing.length}/${profileFiles.length} file(s) for configured OOSAI_MODEL_PROFILE="${explicitProfile}" (e.g. ${profileCheck.missing[0]}). Run "npm run setup:models -- --profile ${explicitProfile}".`
        );
      }
    }
  } else {
    // OOSAI_MODEL_PROFILE is unset or "auto": accept any complete provisioned profile tier
    // (checking richer tiers before lighter subsets so e.g. streaming-hybrid is reported over lite),
    // then fall back to legacy Whisper Base EN / Tiny EN mirrors for v1.0 backwards compatibility.
    const autoCandidateIds = [
      'v2-en-in-webgpu',
      'v2-en-in-cpu',
      'v2-pro-webgpu',
      'v2-accent-webgpu',
      'v2-standard-cpu',
      'v2-lite-cpu',
      'standard-cpu',
      'pro-webgpu-fp16',
      'pro-webgpu-fp32',
      'streaming-hybrid',
      'streaming-cpu',
      'lite',
    ];
    let matchedAuto = null;
    let standardFailure = null;
    for (const candidateId of autoCandidateIds) {
      const candSpec = getProfileSpec(candidateId);
      if (!candSpec) continue;
      const candFiles = getProfileFiles(candSpec);
      const candCheck = candFiles.length > 0 ? checkModelSet(candFiles) : { missing: ['unconfigured'], bytes: 0 };
      if (candCheck.missing.length === 0) {
        matchedAuto = { spec: candSpec, files: candFiles, check: candCheck };
        break;
      }
      if (candidateId === 'standard-cpu') {
        standardFailure = { spec: candSpec, files: candFiles, check: candCheck };
      }
    }

    const baseCheck = checkModelSet(REQUIRED_MODEL_FILES);
    const tinyCheck = checkModelSet(FALLBACK_MODEL_FILES);

    if (matchedAuto) {
      add(
        'whisper_models',
        'PASS',
        `Profile "${matchedAuto.spec.id}" complete (${matchedAuto.files.length} file(s), ${(matchedAuto.check.bytes / 1024 / 1024).toFixed(1)} MB)${manifestData ? ' with manifest.json' : ''} in ${config.modelsDir}`
      );
    } else if (baseCheck.missing.length === 0) {
      const fallbackNote =
        tinyCheck.missing.length === 0
          ? ` + Whisper Tiny EN fallback (${(tinyCheck.bytes / 1024 / 1024).toFixed(1)} MB)`
          : ' (Tiny EN fallback not provisioned)';
      add(
        'whisper_models',
        'PASS',
        `All ${REQUIRED_MODEL_FILES.length} Whisper Base EN (q8) files present (${(baseCheck.bytes / 1024 / 1024).toFixed(1)} MB)${fallbackNote} in ${config.modelsDir}`
      );
    } else if (tinyCheck.missing.length === 0) {
      add(
        'whisper_models',
        'WARN',
        `Whisper Base EN missing (${baseCheck.missing.length} file(s)); Whisper Tiny EN fallback is present (${(tinyCheck.bytes / 1024 / 1024).toFixed(1)} MB). Run "npm run setup:models" to provision Base EN.`
      );
    } else {
      const refFail = standardFailure || { spec: { id: 'standard-cpu' }, files: [], check: { missing: ['unconfigured'] } };
      add(
        'whisper_models',
        'FAIL',
        `Missing ${refFail.check.missing.length}/${refFail.files.length} profile "${refFail.spec.id}" file(s) (and no complete streaming-hybrid, streaming-cpu, lite, or legacy Whisper Base EN mirror) in ${config.modelsDir} (e.g. ${refFail.check.missing[0]}). Run "npm run setup:models".`
      );
    }
  }

  // 7. Writable DB directory probe
  const dbDir = path.dirname(config.dbPath);
  try {
    if (!fs.existsSync(dbDir)) {
      add('db_dir_writable', 'FAIL', `Database directory does not exist: ${dbDir}`);
    } else {
      const probeFile = path.join(dbDir, `.oosai-preflight-${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`);
      fs.writeFileSync(probeFile, 'ok');
      fs.unlinkSync(probeFile);
      add('db_dir_writable', 'PASS', `Database directory writable: ${dbDir}`);
    }
  } catch (err) {
    add('db_dir_writable', 'FAIL', `Database directory "${dbDir}" is not writable: ${err.message}`);
  }

  // 8. Existing SQLite DB read-only audit chain & admin check (if DB file already exists)
  if (fs.existsSync(config.dbPath)) {
    let roDb = null;
    try {
      roDb = new DatabaseSync(config.dbPath, { readOnly: true });
      const chain = verifyAuditChain(roDb);
      if (!chain.valid) {
        add(
          'existing_db_audit_chain',
          'FAIL',
          `Audit hash chain TAMPERED at row #${chain.brokenAtId} (${chain.reason})`
        );
      } else {
        add(
          'existing_db_audit_chain',
          'PASS',
          `Existing DB audit hash chain intact (${chain.checkedCount} row(s), tip ${String(chain.latestHash).slice(0, 12)})`
        );
      }
      const adminRow = roDb.prepare("SELECT COUNT(*) AS c FROM users WHERE role = 'ADMIN' AND active = 1").get();
      if (!adminRow || adminRow.c === 0) {
        add(
          'admin_account',
          'WARN',
          'No active ADMIN account found in existing DB — bootstrap via `npm run manage:users -- bootstrap-admin`'
        );
      } else {
        add('admin_account', 'PASS', `${adminRow.c} active ADMIN account(s) configured`);
      }
    } catch (err) {
      add('existing_db_audit_chain', 'FAIL', `Failed to open/verify existing SQLite DB "${config.dbPath}": ${err.message}`);
    } finally {
      try { roDb?.close(); } catch {}
    }
  } else {
    add('existing_db_audit_chain', 'PASS', `Fresh database path (will initialize on first start): ${config.dbPath}`);
  }

  const failed = checks.filter((c) => c.status === 'FAIL');
  const warnings = checks.filter((c) => c.status === 'WARN');
  return {
    ok: failed.length === 0,
    failedCount: failed.length,
    warningCount: warnings.length,
    checks,
    configSummary: {
      host: config.host,
      port: config.port,
      nodeEnv: config.nodeEnv,
      dbPath: config.dbPath,
      modelsDir: config.modelsDir,
      trustProxy: config.trustProxy.mode,
      termMaxMode: config.terminology.maxMode,
      termDefaultMode: config.terminology.defaultMode,
      termAllowPassiveLearning: config.terminology.allowPassiveLearning,
      termLlmConfigured: Boolean(config.terminology.llmUrl),
    },
  };
}

// CLI entrypoint
const __filename = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const args = process.argv.slice(2);
  let envFile = null;
  let jsonOut = false;
  let allowDev = false;

  for (let i = 0; i < args.length; i++) {
    const tok = args[i];
    if (tok === '--help' || tok === '-h') {
      console.log('Usage: node deploy/preflight.mjs [--env <path>] [--json] [--allow-dev]');
      process.exit(0);
    } else if (tok === '--env' && args[i + 1]) {
      envFile = args[++i];
    } else if (tok.startsWith('--env=')) {
      envFile = tok.slice('--env='.length);
    } else if (tok === '--json') {
      jsonOut = true;
    } else if (tok === '--allow-dev') {
      allowDev = true;
    }
  }

  const result = runPreflight({ envFile, allowDev });
  if (jsonOut) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log('=== OOSAI-Lite Deployment Preflight Check ===');
    for (const c of result.checks) {
      const icon = c.status === 'PASS' ? '[PASS]' : c.status === 'WARN' ? '[WARN]' : '[FAIL]';
      console.log(`  ${icon} ${c.name}: ${c.detail}`);
    }
    console.log(
      result.ok
        ? `\n[preflight] READY FOR GO-LIVE (0 failures, ${result.warningCount} warning(s))`
        : `\n[preflight] BLOCKED (${result.failedCount} failure(s), ${result.warningCount} warning(s))`
    );
  }
  process.exit(result.ok ? 0 : 1);
}
