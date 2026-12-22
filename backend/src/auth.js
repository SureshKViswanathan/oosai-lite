/**
 * User + Browser + Device Authentication & Workstation Binding
 * - Signs HS256 JWTs bound strictly to { sub, userId, deviceId, browserFingerprint }
 * - Enrolls workstation/browser devices with WebCrypto ECDSA P-256 public key attestation
 * - Enforces per-IP + per-username brute-force protection & temporary lockout
 * - Detects rotated refresh-token reuse and revokes the whole token family + all device refresh tokens
 * - Throttles devices.last_seen_at DB writes to at most once per 60s per device
 */

import crypto from 'node:crypto';
import { hashPassword, verifyPassword } from './db.js';
import { writeAuditEvent } from './audit.js';

// Precomputed dummy scrypt hash used to equalize timing on unknown/disabled user logins
const DUMMY_PASSWORD_HASH = hashPassword('oosai-dummy-timing-equalization-2026!');

const MODEL_PROFILE_RE = /^[a-z0-9_-]{1,48}$/i;

function sanitizeModelProfile(val) {
  if (typeof val !== 'string') return '';
  const trimmed = val.trim();
  return MODEL_PROFILE_RE.test(trimmed) ? trimmed : '';
}

function sanitizeRuntimeBackend(val) {
  if (typeof val !== 'string') return '';
  const norm = val.trim().toLowerCase();
  return norm === 'webgpu' || norm === 'wasm' ? norm : '';
}

const lastSeenCacheByDb = new WeakMap();
const MAX_LAST_SEEN_ENTRIES = 10_000;

function getLastSeenMap(db) {
  let map = lastSeenCacheByDb.get(db);
  if (!map) {
    map = new Map();
    lastSeenCacheByDb.set(db, map);
  }
  return map;
}

function maybeTouchDeviceLastSeen(db, deviceId, throttleMs = 60_000, now = Date.now()) {
  const map = getLastSeenMap(db);
  const prev = map.get(deviceId);
  if (throttleMs > 0 && prev !== undefined && now - prev < throttleMs) {
    return false;
  }
  if (map.size >= MAX_LAST_SEEN_ENTRIES && !map.has(deviceId)) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(deviceId, now);
  db.prepare('UPDATE devices SET last_seen_at = ? WHERE device_id = ?').run(new Date(now).toISOString(), deviceId);
  return true;
}

function b64url(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function unb64url(str) {
  const pad = '='.repeat((4 - (str.length % 4)) % 4);
  return Buffer.from(str.replace(/-/g, '+').replace(/_/g, '/') + pad, 'base64');
}

export function signJwt(payload, secret, ttlSec) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'HS256', typ: 'JWT' };
  const body = { ...payload, iat: now, exp: now + ttlSec, jti: crypto.randomUUID() };
  const headB64 = b64url(JSON.stringify(header));
  const bodyB64 = b64url(JSON.stringify(body));
  const sig = b64url(crypto.createHmac('sha256', secret).update(`${headB64}.${bodyB64}`).digest());
  return `${headB64}.${bodyB64}.${sig}`;
}

function safeStringEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

export function verifyJwt(token, secret) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return { valid: false, reason: 'MALFORMED_TOKEN' };
  const [headB64, bodyB64, sigB64] = parts;
  const expected = b64url(crypto.createHmac('sha256', secret).update(`${headB64}.${bodyB64}`).digest());
  const a = Buffer.from(sigB64);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { valid: false, reason: 'INVALID_SIGNATURE' };
  }
  try {
    const header = JSON.parse(unb64url(headB64).toString('utf8'));
    if (header?.alg !== 'HS256') {
      return { valid: false, reason: 'INVALID_ALGORITHM' };
    }
    const payload = JSON.parse(unb64url(bodyB64).toString('utf8'));
    if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp) || payload.exp <= 0) {
      return { valid: false, reason: 'INVALID_EXPIRY' };
    }
    if (payload.exp < Math.floor(Date.now() / 1000)) {
      return { valid: false, reason: 'TOKEN_EXPIRED' };
    }
    return { valid: true, payload };
  } catch {
    return { valid: false, reason: 'INVALID_PAYLOAD' };
  }
}

export function verifyEcdsaSignature(publicKeyJwk, message, signatureBase64) {
  if (!publicKeyJwk || !signatureBase64) return false;
  try {
    const pubKey = crypto.createPublicKey({ key: publicKeyJwk, format: 'jwk' });
    const sigBuf = Buffer.from(signatureBase64, 'base64');
    // WebCrypto ECDSA produces IEEE P1363 (r||s 64 bytes for P-256)
    return crypto.verify('sha256', Buffer.from(message, 'utf8'), { key: pubKey, dsaEncoding: 'ieee-p1363' }, sigBuf);
  } catch {
    return false;
  }
}

function issueSessionTokens(
  db,
  config,
  user,
  deviceId,
  wsName,
  browserFamily,
  browserVersion,
  browserFingerprint,
  familyId = crypto.randomUUID(),
  deviceTokenEpoch = 1,
  modelProfile = '',
  runtimeBackend = ''
) {
  const claims = {
    sub: user.username,
    userId: user.id,
    doctorId: user.doctor_id,
    doctorName: user.doctor_name,
    department: user.department,
    role: user.role,
    deviceId,
    workstationName: wsName,
    browserFamily,
    browserFingerprint,
    ute: Number(user.token_epoch || 1),
    dte: Number(deviceTokenEpoch || 1),
  };

  const accessToken = signJwt(claims, config.jwtSecret, config.accessTokenTtlSec);
  const refreshToken = crypto.randomBytes(32).toString('hex');
  const refreshHash = crypto.createHash('sha256').update(refreshToken).digest('hex');
  const refreshExp = Math.floor(Date.now() / 1000) + config.refreshTokenTtlSec;

  db.prepare(
    'INSERT INTO refresh_tokens (token_hash, user_id, device_id, browser_fingerprint, family_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run(refreshHash, user.id, deviceId, browserFingerprint, familyId, refreshExp, new Date().toISOString());

  return {
    accessToken,
    refreshToken,
    expiresIn: config.accessTokenTtlSec,
    user: {
      id: user.id,
      username: user.username,
      doctorId: user.doctor_id,
      doctorName: user.doctor_name,
      department: user.department,
      role: user.role,
    },
    device: {
      deviceId,
      workstationName: wsName,
      browserFamily,
      browserVersion: browserVersion || 'unknown',
      modelProfile: modelProfile || '',
      runtimeBackend: runtimeBackend || '',
      status: 'ACTIVE',
    },
  };
}

export async function handleLogin(db, config, body, ipAddress, rateLimiter = null) {
  const raw = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const username = typeof raw.username === 'string' ? raw.username.trim() : '';
  const password = typeof raw.password === 'string' ? raw.password : '';
  const deviceId = typeof raw.deviceId === 'string' ? raw.deviceId.trim() : '';
  const workstationName = typeof raw.workstationName === 'string' ? raw.workstationName.trim() : '';
  const browserFamily = typeof raw.browserFamily === 'string' ? raw.browserFamily.trim() : '';
  const browserVersion = typeof raw.browserVersion === 'string' ? raw.browserVersion.trim() : '';
  const browserFingerprint = typeof raw.browserFingerprint === 'string' ? raw.browserFingerprint.trim() : '';
  const extensionId = typeof raw.extensionId === 'string' ? raw.extensionId.trim() : '';
  const extensionVersion = typeof raw.extensionVersion === 'string' ? raw.extensionVersion.trim() : '';
  const modelProfile = sanitizeModelProfile(raw.modelProfile ?? raw.model_profile);
  const runtimeBackend = sanitizeRuntimeBackend(raw.runtimeBackend ?? raw.runtime_backend);
  const publicKeyJwk =
    raw.publicKeyJwk && typeof raw.publicKeyJwk === 'object' && !Array.isArray(raw.publicKeyJwk)
      ? raw.publicKeyJwk
      : null;
  const enrollmentKey = typeof raw.enrollmentKey === 'string' ? raw.enrollmentKey : '';
  const attestationNonce = typeof raw.attestationNonce === 'string' ? raw.attestationNonce : '';
  const attestationSignature = typeof raw.attestationSignature === 'string' ? raw.attestationSignature : '';

  // 0. Brute-force protection (check per-IP and per-username lockout BEFORE expensive scrypt/crypto!)
  if (rateLimiter) {
    const check = rateLimiter.checkLogin(ipAddress, username);
    if (!check.allowed) {
      if (check.shouldAudit) {
        writeAuditEvent(db, {
          eventType: 'AUTH_LOCKED_OUT',
          username: username ? username.slice(0, 64) : null,
          deviceId: deviceId ? deviceId.slice(0, 64) : null,
          workstationName: workstationName || 'Unknown',
          browserFamily: browserFamily || 'unknown',
          browserVersion: browserVersion || 'unknown',
          metadata: {
            reason: check.scope === 'username' ? 'ACCOUNT_LOCKED' : 'IP_RATE_LIMITED',
            scope: check.scope,
            retryAfterSec: check.retryAfterSec,
          },
          ipAddress,
        });
      }
      return {
        status: 429,
        headers: { 'Retry-After': String(check.retryAfterSec) },
        body: {
          error:
            check.scope === 'username'
              ? `Account temporarily locked due to repeated failed login attempts. Retry in ${check.retryAfterSec}s.`
              : `Too many authentication attempts from this IP. Retry in ${check.retryAfterSec}s.`,
          code: check.code,
          retryAfterSec: check.retryAfterSec,
        },
      };
    }
  }

  if (!username || !password) {
    return { status: 400, body: { error: 'Username and password are required (must be non-empty strings)' } };
  }
  if (!deviceId || !browserFamily || !browserFingerprint) {
    return {
      status: 400,
      body: { error: 'Device ID, browser family, and browser fingerprint are required for workstation authentication' },
    };
  }

  const recordDeviceRejectIpFailure = () => {
    if (!rateLimiter) return;
    const rl = rateLimiter.recordLoginFailure(ipAddress, username, { countUserFailure: false });
    if (rl.ipNewlyLocked) {
      writeAuditEvent(db, {
        eventType: 'AUTH_LOCKED_OUT',
        username: String(username).slice(0, 64),
        deviceId: String(deviceId).slice(0, 64),
        workstationName: workstationName || 'Unknown',
        browserFamily,
        browserVersion: browserVersion || 'unknown',
        metadata: { reason: 'IP_RATE_LIMITED', scope: 'ip', retryAfterSec: rl.ipRetryAfterSec },
        ipAddress,
      });
    }
  };

  // Enforce intranet workstation enrollment key for EVERY first-time unknown device (missing OR mismatched!)
  const existingDevice = db.prepare('SELECT * FROM devices WHERE device_id = ?').get(deviceId);
  const providedEnrollKey = String(enrollmentKey ?? '').trim();
  if (!existingDevice && !safeStringEqual(providedEnrollKey, String(config.workstationEnrollmentKey))) {
    const enrollReason = providedEnrollKey ? 'INVALID_ENROLLMENT_KEY' : 'MISSING_ENROLLMENT_KEY';
    recordDeviceRejectIpFailure();
    writeAuditEvent(db, {
      eventType: 'DEVICE_REJECTED',
      username,
      deviceId,
      workstationName: workstationName || 'Unknown Workstation',
      browserFamily,
      browserVersion: browserVersion || 'unknown',
      extensionVersion: extensionVersion || '1.0.0',
      metadata: { reason: enrollReason },
      ipAddress,
    });
    return {
      status: 403,
      body: {
        error: 'Valid hospital workstation enrollment key is required for first-time device enrollment',
        code: 'INVALID_ENROLLMENT_KEY',
      },
    };
  }

  if (existingDevice && existingDevice.status === 'REVOKED') {
    recordDeviceRejectIpFailure();
    writeAuditEvent(db, {
      eventType: 'DEVICE_REJECTED',
      username,
      deviceId,
      workstationName: existingDevice.workstation_name,
      browserFamily,
      browserVersion: browserVersion || 'unknown',
      extensionVersion: extensionVersion || '1.0.0',
      metadata: { reason: 'DEVICE_REVOKED' },
      ipAddress,
    });
    return {
      status: 403,
      body: { error: 'This workstation/browser device has been revoked by Hospital IT', code: 'DEVICE_REVOKED' },
    };
  }

  // Returning device must preserve its bound browser family & fingerprint (prevents device_id hijacking across browsers)
  if (existingDevice) {
    const fpMismatch = existingDevice.browser_fingerprint && existingDevice.browser_fingerprint !== browserFingerprint;
    const famMismatch =
      existingDevice.browser_family &&
      existingDevice.browser_family.toLowerCase() !== String(browserFamily).toLowerCase();
    if (fpMismatch || famMismatch) {
      recordDeviceRejectIpFailure();
      writeAuditEvent(db, {
        eventType: 'DEVICE_REJECTED',
        username,
        deviceId,
        workstationName: existingDevice.workstation_name,
        browserFamily,
        browserVersion: browserVersion || 'unknown',
        extensionVersion: extensionVersion || '1.0.0',
        metadata: { reason: 'DEVICE_BINDING_MISMATCH', boundBrowser: existingDevice.browser_family },
        ipAddress,
      });
      return {
        status: 403,
        body: {
          error: 'Device ID is bound to a different browser/workstation fingerprint',
          code: 'DEVICE_BINDING_MISMATCH',
        },
      };
    }
  }

  // Enforce cryptographic device key attestation
  const storedKeyJwk = existingDevice?.public_key_jwk ? JSON.parse(existingDevice.public_key_jwk) : null;
  if (storedKeyJwk) {
    const sigOk =
      Boolean(attestationNonce && attestationSignature) &&
      verifyEcdsaSignature(storedKeyJwk, `${deviceId}:${attestationNonce}`, attestationSignature);
    if (!sigOk) {
      recordDeviceRejectIpFailure();
      writeAuditEvent(db, {
        eventType: 'DEVICE_REJECTED',
        username,
        deviceId,
        workstationName: existingDevice.workstation_name,
        browserFamily,
        browserVersion: browserVersion || 'unknown',
        metadata: { reason: 'INVALID_DEVICE_SIGNATURE' },
        ipAddress,
      });
      return {
        status: 403,
        body: {
          error: 'Cryptographic workstation device attestation failed against enrolled key',
          code: 'INVALID_DEVICE_SIGNATURE',
        },
      };
    }
  } else if (publicKeyJwk || attestationSignature) {
    const sigOk =
      Boolean(publicKeyJwk && attestationNonce && attestationSignature) &&
      verifyEcdsaSignature(publicKeyJwk, `${deviceId}:${attestationNonce}`, attestationSignature);
    if (!sigOk) {
      recordDeviceRejectIpFailure();
      writeAuditEvent(db, {
        eventType: 'DEVICE_REJECTED',
        username,
        deviceId,
        workstationName: workstationName || 'Unknown',
        browserFamily,
        browserVersion: browserVersion || 'unknown',
        metadata: { reason: 'INVALID_DEVICE_SIGNATURE' },
        ipAddress,
      });
      return {
        status: 403,
        body: { error: 'Cryptographic workstation device attestation failed', code: 'INVALID_DEVICE_SIGNATURE' },
      };
    }
  }

  // Verify user credentials (local SQLite hospital directory) with distinct non-sensitive audit reasons
  // and timing-equalized scrypt checks (never leak user existence in HTTP 401 body or log passwords!)
  const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
  let authFailReason = null;
  if (!user) {
    verifyPassword(password, DUMMY_PASSWORD_HASH);
    authFailReason = 'UNKNOWN_USER';
  } else if (user.active !== 1) {
    verifyPassword(password, DUMMY_PASSWORD_HASH);
    authFailReason = 'USER_DISABLED';
  } else if (!verifyPassword(password, user.password_hash)) {
    authFailReason = 'INVALID_PASSWORD';
  }

  if (authFailReason) {
    let lockMeta = null;
    let rlInfo = null;
    if (rateLimiter) {
      rlInfo = rateLimiter.recordLoginFailure(ipAddress, username, { countUserFailure: true });
      if (rlInfo.userNewlyLocked) {
        lockMeta = { reason: 'ACCOUNT_LOCKED', scope: 'username', retryAfterSec: rlInfo.userRetryAfterSec };
      } else if (rlInfo.ipNewlyLocked) {
        lockMeta = { reason: 'IP_RATE_LIMITED', scope: 'ip', retryAfterSec: rlInfo.ipRetryAfterSec };
      }
    }
    const failMetadata = {
      reason: authFailReason,
      ...(rlInfo && typeof rlInfo.userFailureCount === 'number'
        ? {
            failureCount: rlInfo.userFailureCount,
            remainingAttempts: rlInfo.userRemainingAttempts,
          }
        : {}),
      ...(lockMeta ? { triggeredLockout: lockMeta.scope } : {}),
    };
    writeAuditEvent(db, {
      eventType: 'AUTH_FAILED',
      userId: user?.id ?? null,
      username,
      doctorName: user?.doctor_name ?? null,
      deviceId,
      workstationName: workstationName || 'Unknown',
      browserFamily,
      browserVersion: browserVersion || 'unknown',
      extensionVersion: extensionVersion || '1.0.0',
      metadata: failMetadata,
      ipAddress,
    });
    if (lockMeta) {
      writeAuditEvent(db, {
        eventType: 'AUTH_LOCKED_OUT',
        userId: user?.id ?? null,
        username,
        doctorName: user?.doctor_name ?? null,
        deviceId,
        workstationName: workstationName || 'Unknown',
        browserFamily,
        browserVersion: browserVersion || 'unknown',
        extensionVersion: extensionVersion || '1.0.0',
        metadata: lockMeta,
        ipAddress,
      });
    }
    return { status: 401, body: { error: 'Invalid hospital username or password' } };
  }

  if (rateLimiter) {
    rateLimiter.recordLoginSuccess(username);
  }

  const wsName = workstationName || `WS-${deviceId.slice(0, 8).toUpperCase()}`;
  const nowIso = new Date().toISOString();
  let deviceTokenEpoch = 1;
  let sessionBody;

  // Atomically upsert enrolled workstation + issue session tokens (invalidating prior user's tokens on shared workstation switch)
  let effectiveModelProfile = modelProfile || existingDevice?.model_profile || '';
  let effectiveRuntimeBackend = runtimeBackend || existingDevice?.runtime_backend || '';
  db.exec('BEGIN IMMEDIATE');
  try {
    const curDev = db.prepare('SELECT * FROM devices WHERE device_id = ?').get(deviceId);
    if (!curDev) {
      db.prepare(`
        INSERT INTO devices (device_id, user_id, username, workstation_name, browser_family, browser_version, browser_fingerprint, extension_id, extension_version, public_key_jwk, status, token_epoch, model_profile, runtime_backend, first_seen_at, last_seen_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', 1, ?, ?, ?, ?)
      `).run(
        deviceId,
        user.id,
        user.username,
        wsName,
        browserFamily,
        browserVersion || 'unknown',
        browserFingerprint,
        extensionId || '',
        extensionVersion || '1.0.0',
        publicKeyJwk ? JSON.stringify(publicKeyJwk) : null,
        effectiveModelProfile,
        effectiveRuntimeBackend,
        nowIso,
        nowIso
      );
      writeAuditEvent(db, {
        eventType: 'DEVICE_ENROLL',
        userId: user.id,
        username: user.username,
        doctorName: user.doctor_name,
        deviceId,
        workstationName: wsName,
        browserFamily,
        browserVersion: browserVersion || 'unknown',
        extensionVersion: extensionVersion || '1.0.0',
        metadata: {
          ...(effectiveModelProfile ? { modelProfile: effectiveModelProfile } : {}),
          ...(effectiveRuntimeBackend ? { runtimeBackend: effectiveRuntimeBackend } : {}),
        },
        ipAddress,
      });
    } else {
      const switchedUser = curDev.user_id !== user.id;
      deviceTokenEpoch = Number(curDev.token_epoch || 1) + (switchedUser ? 1 : 0);
      effectiveModelProfile = modelProfile || curDev.model_profile || '';
      effectiveRuntimeBackend = runtimeBackend || curDev.runtime_backend || '';
      if (switchedUser) {
        db.prepare('UPDATE refresh_tokens SET revoked = 1 WHERE device_id = ? AND user_id != ? AND revoked = 0').run(
          deviceId,
          user.id
        );
      }
      db.prepare(`
        UPDATE devices
        SET user_id = ?, username = ?, workstation_name = ?, browser_version = ?, extension_id = ?, extension_version = ?, token_epoch = ?, auth_mode = 'USER', model_profile = ?, runtime_backend = ?, last_seen_at = ?
        WHERE device_id = ?
      `).run(
        user.id,
        user.username,
        wsName,
        browserVersion || curDev.browser_version || 'unknown',
        extensionId || curDev.extension_id,
        extensionVersion || curDev.extension_version,
        deviceTokenEpoch,
        effectiveModelProfile,
        effectiveRuntimeBackend,
        nowIso,
        deviceId
      );
      getLastSeenMap(db).set(deviceId, Date.now());
    }

    sessionBody = issueSessionTokens(
      db,
      config,
      user,
      deviceId,
      wsName,
      curDev ? curDev.browser_family : browserFamily,
      browserVersion || curDev?.browser_version || 'unknown',
      curDev ? curDev.browser_fingerprint : browserFingerprint,
      crypto.randomUUID(),
      deviceTokenEpoch,
      effectiveModelProfile,
      effectiveRuntimeBackend
    );

    writeAuditEvent(db, {
      eventType: 'AUTH_LOGIN',
      userId: user.id,
      username: user.username,
      doctorName: user.doctor_name,
      deviceId,
      workstationName: wsName,
      browserFamily: sessionBody.device.browserFamily,
      browserVersion: sessionBody.device.browserVersion,
      extensionVersion: extensionVersion || '1.0.0',
      ipAddress,
    });
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    throw err;
  }

  return {
    status: 200,
    body: sessionBody,
  };
}

function issueWorkstationTokens(
  db,
  config,
  deviceId,
  wsName,
  browserFamily,
  browserVersion,
  browserFingerprint,
  familyId = crypto.randomUUID(),
  deviceTokenEpoch = 1,
  modelProfile = '',
  runtimeBackend = ''
) {
  const wsSubject = `ws:${wsName}`;
  const claims = {
    tokenType: 'WORKSTATION',
    sub: wsSubject,
    userId: null,
    doctorId: null,
    doctorName: wsName,
    department: 'Workstation',
    role: 'WORKSTATION',
    deviceId,
    workstationName: wsName,
    browserFamily,
    browserFingerprint,
    dte: Number(deviceTokenEpoch || 1),
  };

  const accessToken = signJwt(claims, config.jwtSecret, config.accessTokenTtlSec);
  const refreshToken = crypto.randomBytes(32).toString('hex');
  const refreshHash = crypto.createHash('sha256').update(refreshToken).digest('hex');
  const refreshExp = Math.floor(Date.now() / 1000) + config.refreshTokenTtlSec;

  db.prepare(
    "INSERT INTO refresh_tokens (token_hash, user_id, device_id, browser_fingerprint, family_id, token_type, expires_at, created_at) VALUES (?, NULL, ?, ?, ?, 'WORKSTATION', ?, ?)"
  ).run(refreshHash, deviceId, browserFingerprint, familyId, refreshExp, new Date().toISOString());

  return {
    accessToken,
    refreshToken,
    expiresIn: config.accessTokenTtlSec,
    authMode: 'WORKSTATION',
    user: null,
    device: {
      deviceId,
      workstationName: wsName,
      browserFamily,
      browserVersion: browserVersion || 'unknown',
      authMode: 'DEVICE',
      modelProfile: modelProfile || '',
      runtimeBackend: runtimeBackend || '',
      status: 'ACTIVE',
    },
  };
}

/**
 * Passwordless Device-Only Workstation Enrollment & Token Issuance (`POST /api/v1/auth/device`)
 * - Used by extensions configured via browser managed policy or one-time IT setup (zero doctor login!)
 * - First-time enrollment requires valid hospital `enrollmentKey` + WebCrypto ECDSA P-256 attestation
 * - Returning devices authenticate with ECDSA P-256 signature against their enrolled public key
 * - Issues a scoped WORKSTATION JWT (can submit workstation audit events, sync catalogs & terms;
 *   cannot access ADMIN endpoints)
 */
export async function handleDeviceEnroll(db, config, body, ipAddress, rateLimiter = null) {
  const raw = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const deviceId = typeof raw.deviceId === 'string' ? raw.deviceId.trim() : '';
  const workstationName = typeof raw.workstationName === 'string' ? raw.workstationName.trim() : '';
  const browserFamily = typeof raw.browserFamily === 'string' ? raw.browserFamily.trim() : '';
  const browserVersion = typeof raw.browserVersion === 'string' ? raw.browserVersion.trim() : '';
  const browserFingerprint = typeof raw.browserFingerprint === 'string' ? raw.browserFingerprint.trim() : '';
  const extensionId = typeof raw.extensionId === 'string' ? raw.extensionId.trim() : '';
  const extensionVersion = typeof raw.extensionVersion === 'string' ? raw.extensionVersion.trim() : '';
  const modelProfile = sanitizeModelProfile(raw.modelProfile ?? raw.model_profile);
  const runtimeBackend = sanitizeRuntimeBackend(raw.runtimeBackend ?? raw.runtime_backend);
  const publicKeyJwk =
    raw.publicKeyJwk && typeof raw.publicKeyJwk === 'object' && !Array.isArray(raw.publicKeyJwk)
      ? raw.publicKeyJwk
      : null;
  const enrollmentKey = typeof raw.enrollmentKey === 'string' ? raw.enrollmentKey : '';
  const attestationNonce = typeof raw.attestationNonce === 'string' ? raw.attestationNonce : '';
  const attestationSignature = typeof raw.attestationSignature === 'string' ? raw.attestationSignature : '';

  if (rateLimiter) {
    const check = rateLimiter.checkLogin(ipAddress, '');
    if (!check.allowed) {
      if (check.shouldAudit) {
        writeAuditEvent(db, {
          eventType: 'AUTH_LOCKED_OUT',
          deviceId: deviceId ? deviceId.slice(0, 64) : null,
          workstationName: workstationName || 'Unknown',
          browserFamily: browserFamily || 'unknown',
          browserVersion: browserVersion || 'unknown',
          metadata: { reason: 'IP_RATE_LIMITED', scope: check.scope, retryAfterSec: check.retryAfterSec },
          ipAddress,
        });
      }
      return {
        status: 429,
        headers: { 'Retry-After': String(check.retryAfterSec) },
        body: {
          error: `Too many workstation enrollment attempts from this IP. Retry in ${check.retryAfterSec}s.`,
          code: check.code,
          retryAfterSec: check.retryAfterSec,
        },
      };
    }
  }

  if (!deviceId || !browserFamily || !browserFingerprint) {
    return {
      status: 400,
      body: { error: 'Device ID, browser family, and browser fingerprint are required for workstation enrollment' },
    };
  }

  const recordRejectIpFailure = () => {
    if (!rateLimiter) return;
    const rl = rateLimiter.recordLoginFailure(ipAddress, '', { countUserFailure: false });
    if (rl.ipNewlyLocked) {
      writeAuditEvent(db, {
        eventType: 'AUTH_LOCKED_OUT',
        deviceId: deviceId.slice(0, 64),
        workstationName: workstationName || 'Unknown',
        browserFamily,
        browserVersion: browserVersion || 'unknown',
        metadata: { reason: 'IP_RATE_LIMITED', scope: 'ip', retryAfterSec: rl.ipRetryAfterSec },
        ipAddress,
      });
    }
  };

  const existingDevice = db.prepare('SELECT * FROM devices WHERE device_id = ?').get(deviceId);
  const providedEnrollKey = String(enrollmentKey ?? '').trim();

  if (!existingDevice && !safeStringEqual(providedEnrollKey, String(config.workstationEnrollmentKey))) {
    const enrollReason = providedEnrollKey ? 'INVALID_ENROLLMENT_KEY' : 'MISSING_ENROLLMENT_KEY';
    recordRejectIpFailure();
    writeAuditEvent(db, {
      eventType: 'DEVICE_REJECTED',
      deviceId,
      workstationName: workstationName || 'Unknown Workstation',
      browserFamily,
      browserVersion: browserVersion || 'unknown',
      extensionVersion: extensionVersion || '1.0.0',
      metadata: { reason: enrollReason, authMode: 'DEVICE' },
      ipAddress,
    });
    return {
      status: 403,
      body: {
        error: 'Valid hospital workstation enrollment key is required for first-time device enrollment',
        code: 'INVALID_ENROLLMENT_KEY',
      },
    };
  }

  if (existingDevice && existingDevice.status === 'REVOKED') {
    recordRejectIpFailure();
    writeAuditEvent(db, {
      eventType: 'DEVICE_REJECTED',
      deviceId,
      workstationName: existingDevice.workstation_name,
      browserFamily,
      browserVersion: browserVersion || 'unknown',
      extensionVersion: extensionVersion || '1.0.0',
      metadata: { reason: 'DEVICE_REVOKED', authMode: 'DEVICE' },
      ipAddress,
    });
    return {
      status: 403,
      body: { error: 'This workstation/browser device has been revoked by Hospital IT', code: 'DEVICE_REVOKED' },
    };
  }

  if (existingDevice) {
    const fpMismatch = existingDevice.browser_fingerprint && existingDevice.browser_fingerprint !== browserFingerprint;
    const famMismatch =
      existingDevice.browser_family &&
      existingDevice.browser_family.toLowerCase() !== String(browserFamily).toLowerCase();
    if (fpMismatch || famMismatch) {
      recordRejectIpFailure();
      writeAuditEvent(db, {
        eventType: 'DEVICE_REJECTED',
        deviceId,
        workstationName: existingDevice.workstation_name,
        browserFamily,
        browserVersion: browserVersion || 'unknown',
        extensionVersion: extensionVersion || '1.0.0',
        metadata: { reason: 'DEVICE_BINDING_MISMATCH', boundBrowser: existingDevice.browser_family },
        ipAddress,
      });
      return {
        status: 403,
        body: {
          error: 'Device ID is bound to a different browser/workstation fingerprint',
          code: 'DEVICE_BINDING_MISMATCH',
        },
      };
    }
  }

  // Device-only auth ALWAYS requires valid ECDSA P-256 attestation
  const storedKeyJwk = existingDevice?.public_key_jwk ? JSON.parse(existingDevice.public_key_jwk) : null;
  const verifyKeyJwk = storedKeyJwk || publicKeyJwk;
  const sigOk =
    Boolean(verifyKeyJwk && attestationNonce && attestationSignature) &&
    verifyEcdsaSignature(verifyKeyJwk, `${deviceId}:${attestationNonce}`, attestationSignature);
  if (!sigOk) {
    recordRejectIpFailure();
    writeAuditEvent(db, {
      eventType: 'DEVICE_REJECTED',
      deviceId,
      workstationName: existingDevice?.workstation_name || workstationName || 'Unknown',
      browserFamily,
      browserVersion: browserVersion || 'unknown',
      extensionVersion: extensionVersion || '1.0.0',
      metadata: { reason: 'INVALID_DEVICE_SIGNATURE', authMode: 'DEVICE' },
      ipAddress,
    });
    return {
      status: 403,
      body: {
        error: 'Cryptographic workstation device attestation failed',
        code: 'INVALID_DEVICE_SIGNATURE',
      },
    };
  }

  const wsName = workstationName || existingDevice?.workstation_name || `WS-${deviceId.slice(0, 8).toUpperCase()}`;
  const wsSubject = `ws:${wsName}`;
  const nowIso = new Date().toISOString();
  let deviceTokenEpoch = Number(existingDevice?.token_epoch || 1);
  let effectiveModelProfile = modelProfile || existingDevice?.model_profile || '';
  let effectiveRuntimeBackend = runtimeBackend || existingDevice?.runtime_backend || '';
  let sessionBody;

  db.exec('BEGIN IMMEDIATE');
  try {
    const curDev = db.prepare('SELECT * FROM devices WHERE device_id = ?').get(deviceId);
    if (!curDev) {
      db.prepare(`
        INSERT INTO devices (
          device_id, user_id, username, workstation_name, browser_family, browser_version,
          browser_fingerprint, extension_id, extension_version, public_key_jwk, status,
          token_epoch, auth_mode, model_profile, runtime_backend, first_seen_at, last_seen_at
        ) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', 1, 'DEVICE', ?, ?, ?, ?)
      `).run(
        deviceId,
        wsSubject,
        wsName,
        browserFamily,
        browserVersion || 'unknown',
        browserFingerprint,
        extensionId || '',
        extensionVersion || '1.0.0',
        JSON.stringify(publicKeyJwk),
        effectiveModelProfile,
        effectiveRuntimeBackend,
        nowIso,
        nowIso
      );
      deviceTokenEpoch = 1;
      writeAuditEvent(db, {
        eventType: 'DEVICE_ENROLL',
        userId: null,
        username: wsSubject,
        doctorName: wsName,
        deviceId,
        workstationName: wsName,
        browserFamily,
        browserVersion: browserVersion || 'unknown',
        extensionVersion: extensionVersion || '1.0.0',
        metadata: {
          authMode: 'DEVICE',
          ...(effectiveModelProfile ? { modelProfile: effectiveModelProfile } : {}),
          ...(effectiveRuntimeBackend ? { runtimeBackend: effectiveRuntimeBackend } : {}),
        },
        ipAddress,
      });
    } else {
      deviceTokenEpoch = Number(curDev.token_epoch || 1);
      effectiveModelProfile = modelProfile || curDev.model_profile || '';
      effectiveRuntimeBackend = runtimeBackend || curDev.runtime_backend || '';
      db.prepare(`
        UPDATE devices
        SET user_id = NULL,
            username = ?,
            workstation_name = ?,
            browser_version = ?,
            extension_id = ?,
            extension_version = ?,
            public_key_jwk = COALESCE(public_key_jwk, ?),
            auth_mode = 'DEVICE',
            model_profile = ?,
            runtime_backend = ?,
            last_seen_at = ?
        WHERE device_id = ?
      `).run(
        wsSubject,
        wsName,
        browserVersion || curDev.browser_version || 'unknown',
        extensionId || curDev.extension_id,
        extensionVersion || curDev.extension_version,
        publicKeyJwk ? JSON.stringify(publicKeyJwk) : null,
        effectiveModelProfile,
        effectiveRuntimeBackend,
        nowIso,
        deviceId
      );
      getLastSeenMap(db).set(deviceId, Date.now());
    }

    sessionBody = issueWorkstationTokens(
      db,
      config,
      deviceId,
      wsName,
      curDev ? curDev.browser_family : browserFamily,
      browserVersion || curDev?.browser_version || 'unknown',
      curDev ? curDev.browser_fingerprint : browserFingerprint,
      crypto.randomUUID(),
      deviceTokenEpoch,
      effectiveModelProfile,
      effectiveRuntimeBackend
    );

    writeAuditEvent(db, {
      eventType: 'DEVICE_AUTH',
      userId: null,
      username: wsSubject,
      doctorName: wsName,
      deviceId,
      workstationName: wsName,
      browserFamily: sessionBody.device.browserFamily,
      browserVersion: sessionBody.device.browserVersion,
      extensionVersion: extensionVersion || '1.0.0',
      metadata: {
        authMode: 'DEVICE',
        ...(effectiveModelProfile ? { modelProfile: effectiveModelProfile } : {}),
        ...(effectiveRuntimeBackend ? { runtimeBackend: effectiveRuntimeBackend } : {}),
      },
      ipAddress,
    });
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    throw err;
  }

  return { status: 200, body: sessionBody };
}

export function handleRefreshToken(db, config, body, req, ipAddress, rateLimiter = null) {
  if (rateLimiter) {
    const check = rateLimiter.checkRefresh(ipAddress);
    if (!check.allowed) {
      if (check.shouldAudit) {
        writeAuditEvent(db, {
          eventType: 'AUTH_RATE_LIMITED',
          deviceId: String(req.headers['x-oosai-device-id'] || body?.deviceId || '').slice(0, 64) || null,
          metadata: { scope: check.scope, retryAfterSec: check.retryAfterSec },
          ipAddress,
        });
      }
      return {
        status: 429,
        headers: { 'Retry-After': String(check.retryAfterSec) },
        body: {
          error: `Too many failed token refresh attempts. Retry in ${check.retryAfterSec}s.`,
          code: check.code,
          retryAfterSec: check.retryAfterSec,
        },
      };
    }
  }

  const refreshToken = String(body?.refreshToken || '').trim();
  const reqDeviceId = String(req.headers['x-oosai-device-id'] || body?.deviceId || '').trim();
  const reqBrowserFp = String(req.headers['x-oosai-browser-fingerprint'] || body?.browserFingerprint || '').trim();
  const reqBrowser = String(req.headers['x-oosai-browser'] || '');

  if (!refreshToken) {
    return { status: 400, body: { error: 'refreshToken is required', code: 'MISSING_REFRESH_TOKEN' } };
  }
  if (!reqDeviceId || !reqBrowserFp) {
    return {
      status: 400,
      body: { error: 'Device ID and browser fingerprint headers are required', code: 'MISSING_DEVICE_HEADERS' },
    };
  }

  const recordRefreshFail = () => {
    if (!rateLimiter) return;
    const rl = rateLimiter.recordRefreshFailure(ipAddress);
    if (rl.newlyLocked) {
      writeAuditEvent(db, {
        eventType: 'AUTH_RATE_LIMITED',
        deviceId: reqDeviceId.slice(0, 64),
        metadata: { scope: 'refresh_ip', retryAfterSec: rl.retryAfterSec },
        ipAddress,
      });
    }
  };

  const tokenHash = crypto.createHash('sha256').update(refreshToken).digest('hex');
  const row = db.prepare('SELECT * FROM refresh_tokens WHERE token_hash = ?').get(tokenHash);
  const nowSec = Math.floor(Date.now() / 1000);

  if (!row) {
    recordRefreshFail();
    return { status: 401, body: { error: 'Refresh token is invalid, expired, or revoked', code: 'INVALID_REFRESH_TOKEN' } };
  }

  // Refresh-token reuse detection: replaying an already-rotated/revoked token revokes the entire token family,
  // all device refresh tokens, AND immediately bumps devices.token_epoch so all already-issued access JWTs
  // for this device are rejected immediately (not left valid until expiry)!
  if (row.revoked !== 0) {
    recordRefreshFail();
    let revokedCount = 0;
    db.exec('BEGIN IMMEDIATE');
    try {
      if (row.family_id) {
        const rFam = db
          .prepare('UPDATE refresh_tokens SET revoked = 1 WHERE (family_id = ? OR device_id = ?) AND revoked = 0')
          .run(row.family_id, row.device_id);
        revokedCount = Number(rFam.changes || 0);
      } else {
        const rDev = db
          .prepare('UPDATE refresh_tokens SET revoked = 1 WHERE device_id = ? AND revoked = 0')
          .run(row.device_id);
        revokedCount = Number(rDev.changes || 0);
      }
      db.prepare('UPDATE devices SET token_epoch = token_epoch + 1 WHERE device_id = ?').run(row.device_id);

      const userRow = db.prepare('SELECT username, doctor_name FROM users WHERE id = ?').get(row.user_id);
      const devRow = db
        .prepare('SELECT workstation_name, browser_family, browser_version FROM devices WHERE device_id = ?')
        .get(row.device_id);

      writeAuditEvent(db, {
        eventType: 'REFRESH_TOKEN_REUSE',
        userId: row.user_id,
        username: userRow?.username || null,
        doctorName: userRow?.doctor_name || null,
        deviceId: row.device_id,
        workstationName: devRow?.workstation_name || null,
        browserFamily: reqBrowser.split('/')[0] || devRow?.browser_family || 'unknown',
        browserVersion: reqBrowser.split('/')[1] || devRow?.browser_version || 'unknown',
        metadata: {
          reason: row.rotated_at ? 'ROTATED_TOKEN_REPLAY' : 'REVOKED_TOKEN_REPLAY',
          familyId: row.family_id || 'legacy',
          revokedTokensInFamily: revokedCount,
          invalidatedDeviceAccessTokens: true,
        },
        ipAddress,
      });
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }

    return {
      status: 401,
      body: {
        error: 'Refresh token reuse detected — all active access and refresh tokens for this workstation session have been revoked',
        code: 'REFRESH_TOKEN_REUSE_DETECTED',
      },
    };
  }

  if (row.expires_at < nowSec) {
    recordRefreshFail();
    return { status: 401, body: { error: 'Refresh token is invalid, expired, or revoked', code: 'INVALID_REFRESH_TOKEN' } };
  }

  if (row.device_id !== reqDeviceId || row.browser_fingerprint !== reqBrowserFp) {
    recordRefreshFail();
    writeAuditEvent(db, {
      eventType: 'DEVICE_REJECTED',
      userId: row.user_id,
      deviceId: reqDeviceId,
      browserFamily: reqBrowser.split('/')[0] || 'unknown',
      browserVersion: reqBrowser.split('/')[1] || 'unknown',
      metadata: { reason: 'REFRESH_DEVICE_BINDING_MISMATCH', expectedDeviceId: row.device_id },
      ipAddress,
    });
    return {
      status: 403,
      body: { error: 'Workstation/browser binding mismatch on token refresh', code: 'DEVICE_BINDING_MISMATCH' },
    };
  }

  const device = db.prepare('SELECT * FROM devices WHERE device_id = ?').get(row.device_id);
  if (!device || device.status !== 'ACTIVE') {
    recordRefreshFail();
    const userRow = db.prepare('SELECT username, doctor_name FROM users WHERE id = ?').get(row.user_id);
    writeAuditEvent(db, {
      eventType: 'DEVICE_REJECTED',
      userId: row.user_id,
      username: userRow?.username || null,
      doctorName: userRow?.doctor_name || null,
      deviceId: row.device_id,
      workstationName: device?.workstation_name || null,
      browserFamily: reqBrowser.split('/')[0] || device?.browser_family || 'unknown',
      browserVersion: reqBrowser.split('/')[1] || device?.browser_version || 'unknown',
      metadata: { reason: 'DEVICE_REVOKED', via: 'refresh' },
      ipAddress,
    });
    return { status: 403, body: { error: 'Workstation device is revoked or unknown', code: 'DEVICE_REVOKED' } };
  }

  const isWorkstationToken = row.user_id === null || row.token_type === 'WORKSTATION';
  let user = null;
  if (!isWorkstationToken) {
    user = db.prepare('SELECT * FROM users WHERE id = ?').get(row.user_id);
    if (!user || user.active !== 1) {
      recordRefreshFail();
      writeAuditEvent(db, {
        eventType: 'AUTH_FAILED',
        userId: user?.id ?? row.user_id,
        username: user?.username || null,
        doctorName: user?.doctor_name || null,
        deviceId: row.device_id,
        workstationName: device.workstation_name,
        browserFamily: reqBrowser.split('/')[0] || device.browser_family || 'unknown',
        browserVersion: reqBrowser.split('/')[1] || device.browser_version || 'unknown',
        metadata: { reason: user ? 'USER_DISABLED' : 'UNKNOWN_USER', via: 'refresh' },
        ipAddress,
      });
      return { status: 401, body: { error: 'User account is inactive or not found', code: 'USER_INACTIVE' } };
    }
  }

  // Rotate refresh token atomically (single-use within the same family_id)
  const familyId = row.family_id || crypto.randomUUID();
  let sessionBody;
  db.exec('BEGIN IMMEDIATE');
  try {
    const rotInfo = db
      .prepare('UPDATE refresh_tokens SET revoked = 1, rotated_at = ?, family_id = ? WHERE token_hash = ? AND revoked = 0')
      .run(new Date().toISOString(), familyId, tokenHash);
    if (Number(rotInfo.changes || 0) !== 1) {
      // Concurrent replay raced us — revoke whole family, device tokens, AND bump device token_epoch!
      const rFam = db
        .prepare('UPDATE refresh_tokens SET revoked = 1 WHERE (family_id = ? OR device_id = ?) AND revoked = 0')
        .run(familyId, device.device_id);
      db.prepare('UPDATE devices SET token_epoch = token_epoch + 1 WHERE device_id = ?').run(device.device_id);
      writeAuditEvent(db, {
        eventType: 'REFRESH_TOKEN_REUSE',
        userId: user?.id ?? null,
        username: user?.username || device.username || `ws:${device.workstation_name}`,
        doctorName: user?.doctor_name || device.workstation_name,
        deviceId: device.device_id,
        workstationName: device.workstation_name,
        browserFamily: reqBrowser.split('/')[0] || device.browser_family || 'unknown',
        browserVersion: reqBrowser.split('/')[1] || device.browser_version || 'unknown',
        metadata: {
          reason: 'CONCURRENT_ROTATION_REPLAY',
          familyId,
          revokedTokensInFamily: Number(rFam.changes || 0),
          invalidatedDeviceAccessTokens: true,
        },
        ipAddress,
      });
      db.exec('COMMIT');
      recordRefreshFail();
      return {
        status: 401,
        body: {
          error: 'Refresh token reuse detected — all active access and refresh tokens for this workstation session have been revoked',
          code: 'REFRESH_TOKEN_REUSE_DETECTED',
        },
      };
    }

    maybeTouchDeviceLastSeen(db, device.device_id, 0);

    sessionBody = isWorkstationToken
      ? issueWorkstationTokens(
          db,
          config,
          device.device_id,
          device.workstation_name,
          device.browser_family,
          reqBrowser.split('/')[1] || device.browser_version || 'unknown',
          device.browser_fingerprint,
          familyId,
          Number(device.token_epoch || 1),
          device.model_profile || '',
          device.runtime_backend || ''
        )
      : issueSessionTokens(
          db,
          config,
          user,
          device.device_id,
          device.workstation_name,
          device.browser_family,
          reqBrowser.split('/')[1] || device.browser_version || 'unknown',
          device.browser_fingerprint,
          familyId,
          Number(device.token_epoch || 1),
          device.model_profile || '',
          device.runtime_backend || ''
        );

    writeAuditEvent(db, {
      eventType: 'AUTH_REFRESH',
      userId: user?.id ?? null,
      username: user?.username || `ws:${device.workstation_name}`,
      doctorName: user?.doctor_name || device.workstation_name,
      deviceId: device.device_id,
      workstationName: device.workstation_name,
      browserFamily: device.browser_family,
      browserVersion: sessionBody.device.browserVersion,
      extensionVersion: String(req.headers['x-oosai-extension-version'] || device.extension_version || '1.0.0'),
      ipAddress,
    });
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    throw err;
  }

  return { status: 200, body: sessionBody };
}

export function revokeAccessToken(db, claims) {
  if (!claims?.jti) return;
  const nowSec = Math.floor(Date.now() / 1000);
  db.prepare('INSERT OR REPLACE INTO revoked_tokens (jti, expires_at, revoked_at) VALUES (?, ?, ?)').run(
    claims.jti,
    Number(claims.exp || nowSec + 3600),
    new Date().toISOString()
  );
  db.prepare('DELETE FROM revoked_tokens WHERE expires_at < ?').run(nowSec);
}

export function logoutAllUserSessions(db, userId, opts = {}) {
  const useImmediate = !db.isTransaction;
  db.exec(useImmediate ? 'BEGIN IMMEDIATE' : 'SAVEPOINT logout_all_tx');
  try {
    const user = db.prepare('SELECT id, username, doctor_name FROM users WHERE id = ?').get(userId);
    if (!user) {
      if (useImmediate) db.exec('ROLLBACK');
      else {
        db.exec('ROLLBACK TO SAVEPOINT logout_all_tx');
        db.exec('RELEASE SAVEPOINT logout_all_tx');
      }
      return { ok: false, revokedRefreshTokens: 0 };
    }
    db.prepare('UPDATE users SET token_epoch = token_epoch + 1 WHERE id = ?').run(user.id);
    const revInfo = db.prepare('UPDATE refresh_tokens SET revoked = 1 WHERE user_id = ? AND revoked = 0').run(user.id);
    const revokedRefreshTokens = Number(revInfo.changes || 0);
    writeAuditEvent(db, {
      eventType: 'AUTH_LOGOUT_ALL',
      userId: opts.actorUserId ?? user.id,
      username: opts.actor || user.username,
      doctorName: opts.actorName || user.doctor_name,
      deviceId: opts.deviceId ?? null,
      workstationName: opts.workstationName ?? null,
      browserFamily: opts.browserFamily ?? null,
      browserVersion: opts.browserVersion ?? null,
      extensionVersion: opts.extensionVersion ?? null,
      ipAddress: opts.ipAddress ?? null,
      metadata: {
        reason: opts.reason || 'LOGOUT_ALL_SESSIONS',
        targetUsername: user.username,
        revokedRefreshTokens,
      },
    });
    db.exec(useImmediate ? 'COMMIT' : 'RELEASE SAVEPOINT logout_all_tx');
    return { ok: true, username: user.username, revokedRefreshTokens };
  } catch (err) {
    try {
      if (useImmediate) db.exec('ROLLBACK');
      else {
        db.exec('ROLLBACK TO SAVEPOINT logout_all_tx');
        db.exec('RELEASE SAVEPOINT logout_all_tx');
      }
    } catch {}
    throw err;
  }
}

export function authenticateRequest(db, config, req, ipAddress) {
  const authHeader = String(req.headers['authorization'] || '');
  if (!authHeader.startsWith('Bearer ')) {
    return { ok: false, status: 401, error: 'Missing Bearer access token', code: 'MISSING_TOKEN' };
  }
  const token = authHeader.slice(7).trim();
  const verified = verifyJwt(token, config.jwtSecret);
  if (!verified.valid) {
    return { ok: false, status: 401, error: `Authentication failed: ${verified.reason}`, code: verified.reason };
  }

  const claims = verified.payload;

  // Reject explicitly logged-out JWTs immediately
  if (claims.jti) {
    const revokedRow = db.prepare('SELECT jti FROM revoked_tokens WHERE jti = ?').get(claims.jti);
    if (revokedRow) {
      return { ok: false, status: 401, error: 'Access token has been revoked (signed out)', code: 'TOKEN_REVOKED' };
    }
  }

  const reqDeviceId = String(req.headers['x-oosai-device-id'] || '');
  const reqBrowserFp = String(req.headers['x-oosai-browser-fingerprint'] || '');
  const reqBrowser = String(req.headers['x-oosai-browser'] || '');

  // Enforce strict user + browser + device binding!
  if (!reqDeviceId || !reqBrowserFp || reqDeviceId !== claims.deviceId || reqBrowserFp !== claims.browserFingerprint) {
    writeAuditEvent(db, {
      eventType: 'DEVICE_REJECTED',
      userId: claims.userId,
      username: claims.sub,
      doctorName: claims.doctorName,
      deviceId: reqDeviceId || 'MISSING',
      workstationName: claims.workstationName,
      browserFamily: reqBrowser.split('/')[0] || 'unknown',
      browserVersion: reqBrowser.split('/')[1] || 'unknown',
      metadata: { reason: 'DEVICE_BINDING_MISMATCH', expectedDeviceId: claims.deviceId },
      ipAddress,
    });
    return {
      ok: false,
      status: 403,
      error: 'Workstation/browser binding mismatch — token cannot be used across different browsers or workstations',
      code: 'DEVICE_BINDING_MISMATCH',
    };
  }

  const device = db.prepare('SELECT * FROM devices WHERE device_id = ?').get(claims.deviceId);
  if (!device || device.status !== 'ACTIVE') {
    return {
      ok: false,
      status: 403,
      error: 'Workstation device is revoked or unknown',
      code: 'DEVICE_REVOKED',
    };
  }

  const tokenDevEpoch = Number.isInteger(claims.dte) ? claims.dte : 1;
  if (tokenDevEpoch < Number(device.token_epoch || 1)) {
    return {
      ok: false,
      status: 401,
      error: 'Access token has been invalidated for this workstation session',
      code: 'TOKEN_REVOKED',
    };
  }

  // Device-only workstation JWT (no doctor login required)
  if (claims.tokenType === 'WORKSTATION' || claims.role === 'WORKSTATION') {
    if (device.auth_mode !== 'DEVICE' && device.user_id !== null) {
      return {
        ok: false,
        status: 401,
        error: 'Workstation token does not match current device authentication mode',
        code: 'TOKEN_REVOKED',
      };
    }
    const throttleMs = config?.lastSeenThrottleMs ?? 60_000;
    maybeTouchDeviceLastSeen(db, claims.deviceId, throttleMs);
    return { ok: true, auth: { ...claims, userId: null, role: 'WORKSTATION', browserHeader: reqBrowser, device } };
  }

  // Immediate per-device access-token invalidation (bumped on refresh-token reuse, logout, device revoke, or workstation user switch)
  if (device.user_id !== claims.userId) {
    return {
      ok: false,
      status: 401,
      error: 'Workstation session is now bound to a different user',
      code: 'TOKEN_REVOKED',
    };
  }

  const activeUser = db.prepare('SELECT id, active, token_epoch FROM users WHERE id = ?').get(claims.userId);
  if (!activeUser || activeUser.active !== 1) {
    return { ok: false, status: 401, error: 'User account is inactive', code: 'USER_INACTIVE' };
  }

  // Immediate per-user access-token invalidation (bumped on disable, password reset, logout-all)
  const tokenUserEpoch = Number.isInteger(claims.ute) ? claims.ute : 1;
  if (tokenUserEpoch < Number(activeUser.token_epoch || 1)) {
    return {
      ok: false,
      status: 401,
      error: 'Access token has been invalidated (credentials or user sessions updated)',
      code: 'TOKEN_REVOKED',
    };
  }

  // Throttled last_seen_at write (default at most once per 60s per device)
  const throttleMs = config?.lastSeenThrottleMs ?? 60_000;
  maybeTouchDeviceLastSeen(db, claims.deviceId, throttleMs);

  return { ok: true, auth: { ...claims, browserHeader: reqBrowser, device } };
}
