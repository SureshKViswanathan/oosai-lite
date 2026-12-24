/**
 * Roaming Per-User Personal Pronunciation Dictionary & Doctor Profile Service
 * - Pure Node 24 ESM (zero runtime npm dependencies)
 * - SQLite WAL persistence (`doctor_profiles` & `doctor_pronunciation_rules`)
 * - Optional 4-digit PIN hashed with crypto.scryptSync + crypto.timingSafeEqual
 * - Per-(profileId, ip) PIN brute-force rate limiter (5 fails -> 15 min lockout) backed by SQLite
 * - Short-lived HMAC-SHA256 signed profileToken bound to { profileId, deviceId, exp, pinFp }
 * - Strict non-PHI validation (letters, spaces, hyphens, apostrophes, slashes; max 80 chars; max 500 rules/profile)
 * - ISMP LASA & clinical negation safety guards (personal rules NEVER silently flip LASA contrasts)
 */

import crypto from 'node:crypto';
import { writeAuditEvent, normalizeUtcTimestamp } from './audit.js';
import { phoneticKey } from '../../shared/catalogMatcher.js';
import {
  buildLasaIndex,
  isLasaProtected,
  violatesNegationGuard,
} from '../../shared/terminologyEngine.js';
import {
  DEFAULT_VOICE_TEMPLATES,
  validateVoiceTemplate,
} from '../../shared/voiceTemplates.js';

export const DEPARTMENT_TEMPLATE_PROFILE_ID = '__department__';
export const MAX_PERSONAL_TEMPLATES = 100;

export const PROFILE_ID_RE = /^[a-z0-9._-]{2,48}$/;
export const PIN_RE = /^\d{4}$/;
export const SPECIALTY_PACK_RE = /^[a-z0-9][a-z0-9_-]{1,39}$/;
export const MAX_PERSONAL_RULES = 500;
export const MAX_PERSONAL_PHRASE_LEN = 80;
export const MIN_PERSONAL_PHRASE_LEN = 2;
export const PIN_MAX_FAILURES = 5;
export const PIN_WINDOW_MS = 15 * 60 * 1000;
export const PIN_LOCKOUT_MS = 15 * 60 * 1000;
export const DEFAULT_PROFILE_TOKEN_TTL_SEC = 12 * 3600;

const ALLOWED_RULE_SOURCES = new Set(['manual', 'inline_edit', 'migrated']);

// Letters, spaces, hyphens, apostrophes, slashes ONLY (must start and end with a letter; no digits/symbols)
const PERSONAL_PHRASE_RE = /^[A-Za-z]+(?:[\s'/-]+[A-Za-z]+)*$/;

const EMAIL_OR_URL_RE =
  /(?:@|https?:\/\/|www\.|\b[a-z0-9-]+\.(?:com|org|net|in|gov|edu|io|co|uk|us|local|intranet)\b)/i;

const IDENTIFIER_KEYWORD_RE =
  /\b(?:uhid|mrn|ipd|opd|pid|ssn|aadhaar|aadhar|passport|reg\s*no|patient\s*id|date\s+of\s+birth|dob|mobile|phone|email|address|pincode|zip\s*code)\b/i;

const PERSON_RELATION_RE = /\b(?:s\/o|d\/o|w\/o|son\s+of|daughter\s+of|wife\s+of)\b/i;

const PERSON_SALUTATION_RE = /\b(?:mr|mrs|ms|miss|shri|smt|kumari|patient)\b/i;

const DUMMY_PIN_HASH = hashProfilePin('0000');

function withImmediateTx(db, fn) {
  const ownTx = !db.isTransaction;
  db.exec(ownTx ? 'BEGIN IMMEDIATE' : 'SAVEPOINT doctor_profile_tx');
  try {
    const res = fn();
    db.exec(ownTx ? 'COMMIT' : 'RELEASE SAVEPOINT doctor_profile_tx');
    return res;
  } catch (err) {
    try {
      if (ownTx) db.exec('ROLLBACK');
      else {
        db.exec('ROLLBACK TO SAVEPOINT doctor_profile_tx');
        db.exec('RELEASE SAVEPOINT doctor_profile_tx');
      }
    } catch {}
    throw err;
  }
}

function b64url(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function unb64url(str) {
  const pad = '='.repeat((4 - (str.length % 4)) % 4);
  return Buffer.from(str.replace(/-/g, '+').replace(/_/g, '/') + pad, 'base64');
}

function pinFingerprint(pinHash) {
  if (!pinHash) return '';
  return crypto.createHash('sha256').update(String(pinHash)).digest('hex').slice(0, 12);
}

function escapeSqlLike(str) {
  return String(str || '').replace(/[\\%_]/g, '\\$&');
}

export function normalizeProfileId(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s || s.includes('..') || !PROFILE_ID_RE.test(s)) {
    return null;
  }
  return s;
}

export function normalizeDisplayName(raw, fallback = '') {
  const s = String(raw ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  return s || String(fallback || '').slice(0, 80);
}

export function normalizeSpecialtyPack(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s) return '';
  return SPECIALTY_PACK_RE.test(s) ? s : null;
}

export function hashProfilePin(pin, salt = crypto.randomBytes(16).toString('hex')) {
  const derived = crypto.scryptSync(String(pin), salt, 32).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyProfilePin(pin, storedHash) {
  const [salt, keyHex] = String(storedHash || '').split(':');
  if (!salt || !keyHex) return false;
  try {
    const derived = crypto.scryptSync(String(pin ?? ''), salt, 32);
    const expected = Buffer.from(keyHex, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

export function signProfileToken(
  { profileId, deviceId, pinHash = '' },
  secret,
  ttlSec = DEFAULT_PROFILE_TOKEN_TTL_SEC
) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'HS256', typ: 'OOSAI-PROFILE' };
  const payload = {
    typ: 'OOSAI-PROFILE',
    profileId: String(profileId),
    deviceId: String(deviceId),
    pinFp: pinFingerprint(pinHash),
    iat: now,
    exp: now + Math.max(60, Math.floor(Number(ttlSec || DEFAULT_PROFILE_TOKEN_TTL_SEC))),
  };
  const headB64 = b64url(JSON.stringify(header));
  const bodyB64 = b64url(JSON.stringify(payload));
  const sig = b64url(crypto.createHmac('sha256', String(secret)).update(`${headB64}.${bodyB64}`).digest());
  return `${headB64}.${bodyB64}.${sig}`;
}

export function verifyProfileToken(
  token,
  secret,
  { expectedProfileId = null, expectedDeviceId = null, currentPinHash = null, nowSec = Math.floor(Date.now() / 1000) } = {}
) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return { valid: false, code: 'PROFILE_TOKEN_MALFORMED', error: 'Malformed profile token' };
  const [headB64, bodyB64, sigB64] = parts;
  const expectedSig = b64url(
    crypto.createHmac('sha256', String(secret)).update(`${headB64}.${bodyB64}`).digest()
  );
  const a = Buffer.from(sigB64);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { valid: false, code: 'PROFILE_TOKEN_INVALID', error: 'Invalid profile token signature' };
  }
  try {
    const header = JSON.parse(unb64url(headB64).toString('utf8'));
    if (header?.alg !== 'HS256' || header?.typ !== 'OOSAI-PROFILE') {
      return { valid: false, code: 'PROFILE_TOKEN_INVALID', error: 'Invalid profile token header' };
    }
    const payload = JSON.parse(unb64url(bodyB64).toString('utf8'));
    if (payload?.typ !== 'OOSAI-PROFILE') {
      return { valid: false, code: 'PROFILE_TOKEN_INVALID', error: 'Invalid profile token type' };
    }
    if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp) || payload.exp < nowSec) {
      return { valid: false, code: 'PROFILE_TOKEN_EXPIRED', error: 'Profile token has expired; please re-select profile' };
    }
    if (expectedProfileId && payload.profileId !== expectedProfileId) {
      return { valid: false, code: 'PROFILE_TOKEN_MISMATCH', error: 'Profile token does not match requested profile' };
    }
    if (expectedDeviceId && payload.deviceId !== expectedDeviceId) {
      return { valid: false, code: 'PROFILE_TOKEN_DEVICE_MISMATCH', error: 'Profile token is bound to a different workstation' };
    }
    if (currentPinHash !== null && payload.pinFp !== pinFingerprint(currentPinHash)) {
      return { valid: false, code: 'PROFILE_TOKEN_REVOKED', error: 'Profile PIN was changed; please re-select profile' };
    }
    return { valid: true, payload };
  } catch {
    return { valid: false, code: 'PROFILE_TOKEN_INVALID', error: 'Invalid profile token payload' };
  }
}

function loadActiveLasaIndex(db) {
  try {
    const rows = db
      .prepare("SELECT from_phrase, to_phrase FROM terminology_rules WHERE rule_type = 'lasa_block' AND status = 'active'")
      .all();
    return buildLasaIndex(rows.map((r) => [r.from_phrase, r.to_phrase]));
  } catch {
    return buildLasaIndex([]);
  }
}

function cleanPhrase(raw) {
  return String(raw ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function validateSinglePersonalPhrase(phrase, label) {
  if (!phrase || phrase.length < MIN_PERSONAL_PHRASE_LEN) {
    return {
      ok: false,
      code: 'PHI_PHRASE_TOO_SHORT',
      error: `${label} phrase must be at least ${MIN_PERSONAL_PHRASE_LEN} characters`,
    };
  }
  if (phrase.length > MAX_PERSONAL_PHRASE_LEN) {
    return {
      ok: false,
      code: 'PHI_PHRASE_TOO_LONG',
      error: `${label} phrase exceeds ${MAX_PERSONAL_PHRASE_LEN}-character limit`,
    };
  }
  if (/\d/.test(phrase)) {
    return {
      ok: false,
      code: 'PHI_CONTAINS_DIGITS',
      error: `${label} phrase must not contain digits (blocks MRNs, phone numbers, dates, ages)`,
    };
  }
  if (EMAIL_OR_URL_RE.test(phrase)) {
    return {
      ok: false,
      code: 'PHI_EMAIL_OR_URL',
      error: `${label} phrase must not contain emails or URLs`,
    };
  }
  if (IDENTIFIER_KEYWORD_RE.test(phrase)) {
    return {
      ok: false,
      code: 'PHI_IDENTIFIER_PATTERN',
      error: `${label} phrase contains a restricted patient identifier keyword`,
    };
  }
  if (PERSON_RELATION_RE.test(phrase)) {
    return {
      ok: false,
      code: 'PHI_PERSON_RELATION',
      error: `${label} phrase contains a patient relation pattern`,
    };
  }
  if (PERSON_SALUTATION_RE.test(phrase.replace(/\./g, ' '))) {
    return {
      ok: false,
      code: 'PHI_PERSON_SALUTATION',
      error: `${label} phrase contains a patient salutation/title pattern`,
    };
  }
  if (!PERSONAL_PHRASE_RE.test(phrase)) {
    return {
      ok: false,
      code: 'PHI_INVALID_CHARACTERS',
      error: `${label} phrase may only contain letters, spaces, hyphens, apostrophes, and slashes`,
    };
  }
  return { ok: true };
}

/**
 * Validates a personal pronunciation rule `{ from, to }` against non-PHI, negation, and ISMP LASA guards.
 */
export function validatePersonalPronunciationRule(fromRaw, toRaw, lasaIndex = null) {
  const fromClean = cleanPhrase(fromRaw);
  const toClean = cleanPhrase(toRaw);

  const checkFrom = validateSinglePersonalPhrase(fromClean, 'Spoken');
  if (!checkFrom.ok) return checkFrom;

  const checkTo = validateSinglePersonalPhrase(toClean, 'Replacement');
  if (!checkTo.ok) return checkTo;

  const fromNormalized = fromClean.toLowerCase();
  if (fromNormalized === toClean.toLowerCase() && fromClean === toClean) {
    return {
      ok: false,
      code: 'RULE_IDENTICAL',
      error: 'Spoken phrase and replacement phrase must differ',
    };
  }

  if (violatesNegationGuard(fromClean, toClean)) {
    return {
      ok: false,
      code: 'NEGATION_GUARD_VIOLATION',
      error: 'Personal pronunciation rules cannot add, remove, or alter clinical negation words',
    };
  }

  if (isLasaProtected(fromClean, toClean, lasaIndex || buildLasaIndex([]))) {
    return {
      ok: false,
      code: 'LASA_RULE_BLOCKED',
      error: `Refusing personal rule "${fromClean}" -> "${toClean}": protected ISMP LASA / clinical-contrast pair`,
    };
  }

  return {
    ok: true,
    from: fromNormalized,
    to: toClean,
  };
}

function pinBucketKey(profileId, ipAddress) {
  const ipNorm = String(ipAddress || 'unknown').trim().toLowerCase() || 'unknown';
  return `profile-pin:${profileId}:${ipNorm}`;
}

function parseTsArray(rawJson, cutoff) {
  if (!rawJson) return [];
  try {
    const arr = JSON.parse(rawJson);
    if (!Array.isArray(arr)) return [];
    return arr.filter((t) => typeof t === 'number' && Number.isFinite(t) && t >= cutoff);
  } catch {
    return [];
  }
}

export function checkProfilePinRateLimit(db, profileId, ipAddress, now = Date.now()) {
  const key = pinBucketKey(profileId, ipAddress);
  const row = db
    .prepare('SELECT locked_until_ms FROM auth_rate_limits WHERE bucket_key = ?')
    .get(key);
  if (row && Number(row.locked_until_ms) > now) {
    return {
      allowed: false,
      retryAfterSec: Math.max(1, Math.ceil((Number(row.locked_until_ms) - now) / 1000)),
    };
  }
  return { allowed: true, retryAfterSec: 0 };
}

export function recordProfilePinFailure(db, profileId, ipAddress, now = Date.now()) {
  const key = pinBucketKey(profileId, ipAddress);
  const ipNorm = String(ipAddress || 'unknown').trim().toLowerCase() || 'unknown';
  const subject = `${profileId}@${ipNorm}`;

  return withImmediateTx(db, () => {
    const row = db
      .prepare('SELECT failure_timestamps_json, locked_until_ms FROM auth_rate_limits WHERE bucket_key = ?')
      .get(key);
    const failures = parseTsArray(row?.failure_timestamps_json, now - PIN_WINDOW_MS);
    failures.push(now);

    const prevLocked = Number(row?.locked_until_ms || 0);
    let lockedUntil = prevLocked;
    let locked = false;
    let newlyLocked = false;
    let storedFailures = failures;

    if (failures.length >= PIN_MAX_FAILURES) {
      newlyLocked = prevLocked <= now;
      lockedUntil = Math.max(prevLocked, now + PIN_LOCKOUT_MS);
      storedFailures = [];
      locked = true;
    }

    db.prepare(
      `INSERT INTO auth_rate_limits
        (bucket_key, scope, subject, failure_timestamps_json, failure_count, locked_until_ms, last_audit_ms, last_activity_ms, updated_at)
       VALUES (?, 'profile_pin', ?, ?, ?, ?, 0, ?, ?)
       ON CONFLICT(bucket_key) DO UPDATE SET
        failure_timestamps_json = excluded.failure_timestamps_json,
        failure_count = excluded.failure_count,
        locked_until_ms = excluded.locked_until_ms,
        last_activity_ms = excluded.last_activity_ms,
        updated_at = excluded.updated_at`
    ).run(
      key,
      subject,
      JSON.stringify(storedFailures),
      storedFailures.length,
      lockedUntil,
      now,
      new Date(now).toISOString()
    );

    return {
      locked,
      newlyLocked,
      retryAfterSec: locked ? Math.max(1, Math.ceil((lockedUntil - now) / 1000)) : 0,
      failureCount: locked ? PIN_MAX_FAILURES : storedFailures.length,
      attemptsRemaining: locked ? 0 : Math.max(0, PIN_MAX_FAILURES - storedFailures.length),
    };
  });
}

export function clearProfilePinFailures(db, profileId, ipAddress) {
  const key = pinBucketKey(profileId, ipAddress);
  withImmediateTx(db, () => {
    db.prepare('DELETE FROM auth_rate_limits WHERE bucket_key = ?').run(key);
  });
}

export function clearAllProfilePinLockouts(db, profileId) {
  const likePattern = `profile-pin:${escapeSqlLike(profileId)}:%`;
  withImmediateTx(db, () => {
    db.prepare("DELETE FROM auth_rate_limits WHERE bucket_key LIKE ? ESCAPE '\\'").run(likePattern);
  });
}

export function isSelfServiceProfilesAllowed(db) {
  try {
    const row = db.prepare('SELECT allow_self_service_profiles FROM terminology_config WHERE id = 1').get();
    if (!row || row.allow_self_service_profiles === undefined || row.allow_self_service_profiles === null) {
      return true;
    }
    return Number(row.allow_self_service_profiles) === 1;
  } catch {
    return true;
  }
}

export function setAllowSelfServiceProfiles(db, allowed, actorOpts = {}) {
  const nextVal = allowed ? 1 : 0;
  const nowIso = new Date().toISOString();
  const actor = actorOpts.actor || 'admin';
  withImmediateTx(db, () => {
    db.prepare(
      'UPDATE terminology_config SET allow_self_service_profiles = ?, updated_at = ?, updated_by = ? WHERE id = 1'
    ).run(nextVal, nowIso, actor);
    writeAuditEvent(db, {
      eventType: 'DOCTOR_PROFILE_SETTINGS_UPDATED',
      userId: actorOpts.actorUserId ?? null,
      username: actor,
      doctorName: actorOpts.actorName || actor,
      deviceId: actorOpts.deviceId ?? null,
      workstationName: actorOpts.workstationName ?? null,
      browserFamily: actorOpts.browserFamily ?? null,
      ipAddress: actorOpts.ipAddress ?? null,
      metadata: { allowSelfServiceProfiles: Boolean(nextVal) },
    });
  });
  return { ok: true, status: 200, allowSelfServiceProfiles: Boolean(nextVal) };
}

function mapProfileRow(row, ruleCount = 0, includeAdminFields = false) {
  const base = {
    profileId: row.profile_id,
    displayName: row.display_name,
    specialtyPack: row.specialty_pack || '',
    hasPin: Boolean(row.pin_hash),
    termsVersion: Number(row.terms_version || 1),
    ruleCount: Number(ruleCount ?? row.rule_count ?? 0),
    lastSeenAt: normalizeUtcTimestamp(row.last_seen_at),
  };
  if (includeAdminFields) {
    return {
      ...base,
      status: row.status,
      createdBy: row.created_by || 'self',
      createdAt: normalizeUtcTimestamp(row.created_at),
      updatedAt: normalizeUtcTimestamp(row.updated_at),
    };
  }
  return base;
}

function loadRulesForProfile(db, profileId) {
  return db
    .prepare(
      `SELECT id, from_phrase, to_phrase, specialty_pack, source, hit_count, updated_at
       FROM doctor_pronunciation_rules
       WHERE profile_id = ?
       ORDER BY id ASC`
    )
    .all(profileId)
    .map((r) => ({
      id: Number(r.id),
      from: r.from_phrase,
      to: r.to_phrase,
      specialtyPack: r.specialty_pack || '',
      source: r.source || 'manual',
      updatedAt: normalizeUtcTimestamp(r.updated_at),
    }));
}

export function computeProfileRulesEtag(profileId, termsVersion, rules) {
  const hash = crypto
    .createHash('sha256')
    .update(JSON.stringify(rules.map((r) => [r.id, r.from, r.to, r.specialtyPack])))
    .digest('hex')
    .slice(0, 16);
  return `"oosai-profile-${profileId}-v${Number(termsVersion || 1)}-${hash}"`;
}

export function listActiveDoctorProfiles(db) {
  const allowSelfService = isSelfServiceProfilesAllowed(db);
  const rows = db
    .prepare(
      `SELECT p.profile_id, p.display_name, p.specialty_pack, p.pin_hash, p.status, p.terms_version, p.last_seen_at,
              COUNT(r.id) AS rule_count
       FROM doctor_profiles p
       LEFT JOIN doctor_pronunciation_rules r ON r.profile_id = p.profile_id
       WHERE p.status = 'ACTIVE'
       GROUP BY p.profile_id
       ORDER BY p.display_name COLLATE NOCASE ASC`
    )
    .all();

  return {
    allowSelfService,
    profiles: rows.map((r) => mapProfileRow(r, r.rule_count, false)),
  };
}

export function listAllDoctorProfilesAdmin(db) {
  const allowSelfServiceProfiles = isSelfServiceProfilesAllowed(db);
  const rows = db
    .prepare(
      `SELECT p.profile_id, p.display_name, p.specialty_pack, p.pin_hash, p.status, p.terms_version,
              p.created_by, p.created_at, p.updated_at, p.last_seen_at,
              COUNT(r.id) AS rule_count
       FROM doctor_profiles p
       LEFT JOIN doctor_pronunciation_rules r ON r.profile_id = p.profile_id
       GROUP BY p.profile_id
       ORDER BY p.status ASC, p.last_seen_at DESC`
    )
    .all();

  return {
    allowSelfServiceProfiles,
    profiles: rows.map((r) => mapProfileRow(r, r.rule_count, true)),
  };
}

export function selectOrCreateDoctorProfile(db, config, body = {}, auth, ipAddress, options = {}) {
  const now = options.now ?? Date.now();
  const nowIso = new Date(now).toISOString();
  const raw = body && typeof body === 'object' && !Array.isArray(body) ? body : {};

  const profileId = normalizeProfileId(raw.profileId);
  if (!profileId) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_PROFILE_ID',
      error: 'profileId must be 2–48 lowercase characters matching [a-z0-9._-]',
    };
  }

  const createIfMissing = Boolean(raw.createIfMissing);
  const rawPin = raw.pin === undefined || raw.pin === null ? '' : String(raw.pin).trim();

  let profile = db.prepare('SELECT * FROM doctor_profiles WHERE profile_id = ?').get(profileId);
  let created = false;

  if (!profile) {
    if (!createIfMissing) {
      return {
        ok: false,
        status: 404,
        code: 'PROFILE_NOT_FOUND',
        error: `Doctor profile "${profileId}" does not exist`,
      };
    }

    if (!isSelfServiceProfilesAllowed(db) && auth?.role !== 'ADMIN') {
      return {
        ok: false,
        status: 403,
        code: 'SELF_SERVICE_DISABLED',
        error: 'Self-service doctor profile creation is disabled by Hospital IT',
      };
    }

    if (rawPin && !PIN_RE.test(rawPin)) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_PIN',
        error: 'Optional profile PIN must be exactly 4 digits',
      };
    }

    const specPack = normalizeSpecialtyPack(raw.specialtyPack ?? '');
    if (specPack === null) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_SPECIALTY_PACK',
        error: 'Invalid specialtyPack identifier',
      };
    }

    const displayName = normalizeDisplayName(raw.displayName, profileId);
    const pinHash = rawPin ? hashProfilePin(rawPin) : '';

    withImmediateTx(db, () => {
      db.prepare(
        `INSERT INTO doctor_profiles
          (profile_id, display_name, specialty_pack, pin_hash, status, terms_version, created_by, created_at, updated_at, last_seen_at)
         VALUES (?, ?, ?, ?, 'ACTIVE', 1, 'self', ?, ?, ?)`
      ).run(profileId, displayName, specPack, pinHash, nowIso, nowIso, nowIso);

      writeAuditEvent(db, {
        eventType: 'DOCTOR_PROFILE_CREATED',
        userId: auth?.userId ?? null,
        username: auth?.sub ?? null,
        doctorName: displayName,
        deviceId: auth?.deviceId ?? null,
        workstationName: auth?.workstationName ?? null,
        browserFamily: auth?.browserFamily ?? null,
        ipAddress,
        metadata: { profileId, createdBy: 'self', hasPin: Boolean(pinHash) },
      });
    });

    profile = db.prepare('SELECT * FROM doctor_profiles WHERE profile_id = ?').get(profileId);
    created = true;
  } else {
    if (profile.status !== 'ACTIVE') {
      return {
        ok: false,
        status: 403,
        code: 'PROFILE_DISABLED',
        error: `Doctor profile "${profileId}" has been disabled by Hospital IT`,
      };
    }

    if (profile.pin_hash) {
      const rlCheck = checkProfilePinRateLimit(db, profileId, ipAddress, now);
      if (!rlCheck.allowed) {
        return {
          ok: false,
          status: 429,
          headers: { 'Retry-After': String(rlCheck.retryAfterSec) },
          code: 'PROFILE_PIN_LOCKED',
          retryAfterSec: rlCheck.retryAfterSec,
          error: `Too many failed PIN attempts for this profile. Retry in ${rlCheck.retryAfterSec}s.`,
        };
      }

      if (!rawPin) {
        return {
          ok: false,
          status: 401,
          code: 'PIN_REQUIRED',
          error: '4-digit PIN is required to select this doctor profile',
        };
      }

      const pinMatches = PIN_RE.test(rawPin)
        ? verifyProfilePin(rawPin, profile.pin_hash)
        : (verifyProfilePin('0000', DUMMY_PIN_HASH), false);

      if (!pinMatches) {
        const failInfo = recordProfilePinFailure(db, profileId, ipAddress, now);
        if (failInfo.newlyLocked) {
          writeAuditEvent(db, {
            eventType: 'DOCTOR_PROFILE_PIN_LOCKED',
            userId: auth?.userId ?? null,
            username: auth?.sub ?? null,
            doctorName: profile.display_name,
            deviceId: auth?.deviceId ?? null,
            workstationName: auth?.workstationName ?? null,
            browserFamily: auth?.browserFamily ?? null,
            ipAddress,
            metadata: {
              profileId,
              reason: 'PROFILE_PIN_LOCKED',
              retryAfterSec: failInfo.retryAfterSec,
            },
          });
        }
        return {
          ok: false,
          status: 401,
          code: 'INVALID_PIN',
          attemptsRemaining: failInfo.attemptsRemaining,
          locked: failInfo.locked,
          ...(failInfo.locked ? { retryAfterSec: failInfo.retryAfterSec } : {}),
          error: failInfo.locked
            ? `Invalid PIN. Profile PIN entry is now locked for ${Math.ceil(failInfo.retryAfterSec / 60)} minutes.`
            : `Invalid 4-digit PIN (${failInfo.attemptsRemaining} attempt(s) remaining)`,
        };
      }

      clearProfilePinFailures(db, profileId, ipAddress);
    }

    db.prepare('UPDATE doctor_profiles SET last_seen_at = ? WHERE profile_id = ?').run(nowIso, profileId);
    profile = { ...profile, last_seen_at: nowIso };
  }

  const rules = loadRulesForProfile(db, profileId);
  const termsVersion = Number(profile.terms_version || 1);
  const etag = computeProfileRulesEtag(profileId, termsVersion, rules);
  const profileToken = signProfileToken(
    { profileId, deviceId: auth?.deviceId || 'unknown', pinHash: profile.pin_hash || '' },
    config.jwtSecret,
    options.profileTokenTtlSec || DEFAULT_PROFILE_TOKEN_TTL_SEC
  );

  return {
    ok: true,
    status: 200,
    etag,
    body: {
      ok: true,
      created,
      profileToken,
      profile: {
        ...mapProfileRow(profile, rules.length, false),
        status: profile.status,
      },
      termsVersion,
      etag,
      rules,
    },
  };
}

export function authorizeProfileAccess(db, config, profileIdRaw, profileToken, auth) {
  const profileId = normalizeProfileId(profileIdRaw);
  if (!profileId) {
    return { ok: false, status: 400, code: 'INVALID_PROFILE_ID', error: 'Malformed profileId' };
  }
  if (!profileToken) {
    return {
      ok: false,
      status: 401,
      code: 'PROFILE_TOKEN_REQUIRED',
      error: 'Missing X-OOSAI-Profile-Token header',
    };
  }
  const profile = db.prepare('SELECT * FROM doctor_profiles WHERE profile_id = ?').get(profileId);
  if (!profile) {
    return { ok: false, status: 404, code: 'PROFILE_NOT_FOUND', error: `Doctor profile "${profileId}" not found` };
  }
  if (profile.status !== 'ACTIVE') {
    return {
      ok: false,
      status: 403,
      code: 'PROFILE_DISABLED',
      error: `Doctor profile "${profileId}" is disabled`,
    };
  }

  const verified = verifyProfileToken(profileToken, config.jwtSecret, {
    expectedProfileId: profileId,
    expectedDeviceId: auth?.deviceId || null,
    currentPinHash: profile.pin_hash || '',
  });
  if (!verified.valid) {
    return { ok: false, status: 401, code: verified.code, error: verified.error };
  }

  return { ok: true, profile, tokenPayload: verified.payload };
}

export function getDoctorProfileRules(db, config, profileIdRaw, profileToken, auth) {
  const access = authorizeProfileAccess(db, config, profileIdRaw, profileToken, auth);
  if (!access.ok) return access;

  const { profile } = access;
  const rules = loadRulesForProfile(db, profile.profile_id);
  const termsVersion = Number(profile.terms_version || 1);
  const etag = computeProfileRulesEtag(profile.profile_id, termsVersion, rules);

  return {
    ok: true,
    status: 200,
    etag,
    body: {
      profileId: profile.profile_id,
      termsVersion,
      etag,
      rules,
    },
  };
}

export function upsertDoctorProfileRules(db, config, profileIdRaw, profileToken, body = {}, auth, ipAddress) {
  const access = authorizeProfileAccess(db, config, profileIdRaw, profileToken, auth);
  if (!access.ok) return access;

  const { profile } = access;
  const raw = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const isBulk = Array.isArray(raw.rules);
  const inputItems = isBulk ? raw.rules : [{ from: raw.from, to: raw.to, specialtyPack: raw.specialtyPack, source: raw.source }];

  if (isBulk && inputItems.length > MAX_PERSONAL_RULES) {
    return {
      ok: false,
      status: 400,
      code: 'MAX_RULES_EXCEEDED',
      error: `Cannot submit more than ${MAX_PERSONAL_RULES} personal pronunciation rules at once`,
    };
  }

  const lasaIndex = loadActiveLasaIndex(db);
  const warnings = [];
  const validItems = [];
  const seenFrom = new Map();

  for (let i = 0; i < inputItems.length; i++) {
    const item = inputItems[i];
    if (!item || typeof item !== 'object') {
      if (!isBulk) {
        return { ok: false, status: 400, code: 'INVALID_RULE', error: 'Rule must be an object with { from, to }' };
      }
      warnings.push({ index: i, from: '', to: '', code: 'INVALID_RULE', reason: 'Malformed rule entry' });
      continue;
    }

    const fromRaw = item.from ?? item.from_phrase ?? '';
    const toRaw = item.to ?? item.to_phrase ?? '';
    const checked = validatePersonalPronunciationRule(fromRaw, toRaw, lasaIndex);
    if (!checked.ok) {
      const warn = {
        index: i,
        from: String(fromRaw || '').slice(0, 80),
        to: String(toRaw || '').slice(0, 80),
        code: checked.code,
        reason: checked.error,
      };
      if (!isBulk) {
        return {
          ok: false,
          status: 400,
          code: checked.code,
          error: checked.error,
          warnings: [warn],
        };
      }
      warnings.push(warn);
      continue;
    }

    const specPack = normalizeSpecialtyPack(item.specialtyPack ?? item.specialty_pack ?? '');
    if (specPack === null) {
      const warn = {
        index: i,
        from: checked.from,
        to: checked.to,
        code: 'INVALID_SPECIALTY_PACK',
        reason: 'Invalid specialtyPack identifier',
      };
      if (!isBulk) {
        return { ok: false, status: 400, code: warn.code, error: warn.reason, warnings: [warn] };
      }
      warnings.push(warn);
      continue;
    }

    const srcRaw = String(item.source || 'manual').trim().toLowerCase();
    const source = ALLOWED_RULE_SOURCES.has(srcRaw) ? srcRaw : 'manual';

    const entry = { from: checked.from, to: checked.to, specialtyPack: specPack, source };
    if (seenFrom.has(entry.from)) {
      validItems[seenFrom.get(entry.from)] = entry;
    } else {
      seenFrom.set(entry.from, validItems.length);
      validItems.push(entry);
    }
  }

  const nowIso = new Date().toISOString();
  let savedCount = 0;
  let termsVersion = Number(profile.terms_version || 1);

  try {
    withImmediateTx(db, () => {
      if (validItems.length > 0) {
        const existingRows = db
          .prepare('SELECT from_phrase FROM doctor_pronunciation_rules WHERE profile_id = ?')
          .all(profile.profile_id);
        const existingSet = new Set(existingRows.map((r) => r.from_phrase));
        let netNew = 0;
        for (const item of validItems) {
          if (!existingSet.has(item.from)) netNew++;
        }
        if (existingSet.size + netNew > MAX_PERSONAL_RULES) {
          const err = new Error(`Personal pronunciation dictionary cannot exceed ${MAX_PERSONAL_RULES} rules per profile`);
          err.status = 400;
          err.code = 'MAX_RULES_EXCEEDED';
          throw err;
        }

        const upsertStmt = db.prepare(`
          INSERT INTO doctor_pronunciation_rules
            (profile_id, from_phrase, to_phrase, phonetic_key, specialty_pack, source, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(profile_id, from_phrase) DO UPDATE SET
            to_phrase = excluded.to_phrase,
            phonetic_key = excluded.phonetic_key,
            specialty_pack = excluded.specialty_pack,
            source = excluded.source,
            updated_at = excluded.updated_at
        `);

        for (const item of validItems) {
          upsertStmt.run(
            profile.profile_id,
            item.from,
            item.to,
            phoneticKey(item.to),
            item.specialtyPack,
            item.source,
            nowIso
          );
          savedCount++;
        }

        db.prepare(
          'UPDATE doctor_profiles SET terms_version = terms_version + 1, updated_at = ?, last_seen_at = ? WHERE profile_id = ?'
        ).run(nowIso, nowIso, profile.profile_id);

        const updatedProf = db
          .prepare('SELECT terms_version FROM doctor_profiles WHERE profile_id = ?')
          .get(profile.profile_id);
        termsVersion = Number(updatedProf?.terms_version || termsVersion + 1);

        // Strict PHI-free audit log (counts & profileId ONLY; zero spoken/target text logged)
        writeAuditEvent(db, {
          eventType: 'DOCTOR_TERM_UPDATED',
          userId: auth?.userId ?? null,
          username: auth?.sub ?? null,
          doctorName: profile.display_name,
          deviceId: auth?.deviceId ?? null,
          workstationName: auth?.workstationName ?? null,
          browserFamily: auth?.browserFamily ?? null,
          ipAddress,
          metadata: {
            profileId: profile.profile_id,
            action: isBulk ? 'bulk_upsert' : 'upsert',
            savedCount,
            skippedCount: warnings.length,
            termsVersion,
          },
        });
      }
    });
  } catch (err) {
    if (err.code === 'MAX_RULES_EXCEEDED') {
      return { ok: false, status: 400, code: err.code, error: err.message, warnings };
    }
    throw err;
  }

  const rules = loadRulesForProfile(db, profile.profile_id);
  const etag = computeProfileRulesEtag(profile.profile_id, termsVersion, rules);

  return {
    ok: true,
    status: 200,
    etag,
    body: {
      ok: true,
      profileId: profile.profile_id,
      termsVersion,
      etag,
      savedCount,
      skippedCount: warnings.length,
      rules,
      warnings,
    },
  };
}

export function deleteDoctorProfileRule(db, config, profileIdRaw, ruleIdRaw, profileToken, auth, ipAddress) {
  const access = authorizeProfileAccess(db, config, profileIdRaw, profileToken, auth);
  if (!access.ok) return access;

  const { profile } = access;
  const ruleId = Number(ruleIdRaw);
  if (!Number.isInteger(ruleId) || ruleId < 1) {
    return { ok: false, status: 400, code: 'INVALID_RULE_ID', error: 'ruleId must be a positive integer' };
  }

  const nowIso = new Date().toISOString();
  let deleted = false;
  let termsVersion = Number(profile.terms_version || 1);

  withImmediateTx(db, () => {
    const info = db
      .prepare('DELETE FROM doctor_pronunciation_rules WHERE id = ? AND profile_id = ?')
      .run(ruleId, profile.profile_id);
    if (Number(info.changes || 0) === 0) {
      return;
    }
    deleted = true;
    db.prepare(
      'UPDATE doctor_profiles SET terms_version = terms_version + 1, updated_at = ?, last_seen_at = ? WHERE profile_id = ?'
    ).run(nowIso, nowIso, profile.profile_id);
    const updatedProf = db
      .prepare('SELECT terms_version FROM doctor_profiles WHERE profile_id = ?')
      .get(profile.profile_id);
    termsVersion = Number(updatedProf?.terms_version || termsVersion + 1);

    writeAuditEvent(db, {
      eventType: 'DOCTOR_TERM_UPDATED',
      userId: auth?.userId ?? null,
      username: auth?.sub ?? null,
      doctorName: profile.display_name,
      deviceId: auth?.deviceId ?? null,
      workstationName: auth?.workstationName ?? null,
      browserFamily: auth?.browserFamily ?? null,
      ipAddress,
      metadata: {
        profileId: profile.profile_id,
        action: 'delete',
        ruleId,
        termsVersion,
      },
    });
  });

  if (!deleted) {
    return {
      ok: false,
      status: 404,
      code: 'RULE_NOT_FOUND',
      error: `Personal pronunciation rule #${ruleId} not found`,
    };
  }

  const rules = loadRulesForProfile(db, profile.profile_id);
  const etag = computeProfileRulesEtag(profile.profile_id, termsVersion, rules);

  return {
    ok: true,
    status: 200,
    etag,
    body: {
      ok: true,
      profileId: profile.profile_id,
      deletedRuleId: ruleId,
      termsVersion,
      etag,
      rules,
    },
  };
}

export function createDoctorProfileAdmin(db, body = {}, actorOpts = {}) {
  const raw = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const profileId = normalizeProfileId(raw.profileId);
  if (!profileId) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_PROFILE_ID',
      error: 'profileId must be 2–48 lowercase characters matching [a-z0-9._-]',
    };
  }

  const existing = db.prepare('SELECT profile_id FROM doctor_profiles WHERE profile_id = ?').get(profileId);
  if (existing) {
    return {
      ok: false,
      status: 409,
      code: 'PROFILE_EXISTS',
      error: `Doctor profile "${profileId}" already exists`,
    };
  }

  const rawPin = raw.pin === undefined || raw.pin === null ? '' : String(raw.pin).trim();
  if (rawPin && !PIN_RE.test(rawPin)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_PIN',
      error: 'Optional profile PIN must be exactly 4 digits',
    };
  }

  const specPack = normalizeSpecialtyPack(raw.specialtyPack ?? '');
  if (specPack === null) {
    return { ok: false, status: 400, code: 'INVALID_SPECIALTY_PACK', error: 'Invalid specialtyPack identifier' };
  }

  const displayName = normalizeDisplayName(raw.displayName, profileId);
  const pinHash = rawPin ? hashProfilePin(rawPin) : '';
  const nowIso = new Date().toISOString();
  const actor = actorOpts.actor || 'admin';

  withImmediateTx(db, () => {
    db.prepare(
      `INSERT INTO doctor_profiles
        (profile_id, display_name, specialty_pack, pin_hash, status, terms_version, created_by, created_at, updated_at, last_seen_at)
       VALUES (?, ?, ?, ?, 'ACTIVE', 1, 'admin', ?, ?, ?)`
    ).run(profileId, displayName, specPack, pinHash, nowIso, nowIso, nowIso);

    writeAuditEvent(db, {
      eventType: 'DOCTOR_PROFILE_CREATED',
      userId: actorOpts.actorUserId ?? null,
      username: actor,
      doctorName: actorOpts.actorName || actor,
      deviceId: actorOpts.deviceId ?? null,
      workstationName: actorOpts.workstationName ?? null,
      browserFamily: actorOpts.browserFamily ?? null,
      ipAddress: actorOpts.ipAddress ?? null,
      metadata: { profileId, createdBy: 'admin', hasPin: Boolean(pinHash) },
    });
  });

  const row = db.prepare('SELECT * FROM doctor_profiles WHERE profile_id = ?').get(profileId);
  return {
    ok: true,
    status: 201,
    profile: mapProfileRow(row, 0, true),
  };
}

export function patchDoctorProfileAdmin(db, profileIdRaw, body = {}, actorOpts = {}) {
  const profileId = normalizeProfileId(profileIdRaw);
  if (!profileId) {
    return { ok: false, status: 400, code: 'INVALID_PROFILE_ID', error: 'Invalid profileId' };
  }

  const existing = db.prepare('SELECT * FROM doctor_profiles WHERE profile_id = ?').get(profileId);
  if (!existing) {
    return { ok: false, status: 404, code: 'PROFILE_NOT_FOUND', error: `Doctor profile "${profileId}" not found` };
  }

  const raw = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  let nextStatus = existing.status;
  let nextDisplayName = existing.display_name;
  let nextSpecPack = existing.specialty_pack || '';
  let nextPinHash = existing.pin_hash || '';
  let pinChanged = false;

  if (raw.status !== undefined) {
    const st = String(raw.status).trim().toUpperCase();
    if (st !== 'ACTIVE' && st !== 'DISABLED') {
      return { ok: false, status: 400, code: 'INVALID_STATUS', error: 'status must be ACTIVE or DISABLED' };
    }
    nextStatus = st;
  }

  if (raw.displayName !== undefined) {
    const dn = normalizeDisplayName(raw.displayName, '');
    if (!dn) {
      return { ok: false, status: 400, code: 'INVALID_DISPLAY_NAME', error: 'displayName must be non-empty' };
    }
    nextDisplayName = dn;
  }

  if (raw.specialtyPack !== undefined) {
    const sp = normalizeSpecialtyPack(raw.specialtyPack);
    if (sp === null) {
      return { ok: false, status: 400, code: 'INVALID_SPECIALTY_PACK', error: 'Invalid specialtyPack identifier' };
    }
    nextSpecPack = sp;
  }

  if (raw.resetPin === true) {
    nextPinHash = '';
    pinChanged = true;
  } else if (raw.pin !== undefined) {
    const rawPin = String(raw.pin ?? '').trim();
    if (!rawPin) {
      nextPinHash = '';
      pinChanged = true;
    } else if (!PIN_RE.test(rawPin)) {
      return { ok: false, status: 400, code: 'INVALID_PIN', error: 'PIN must be exactly 4 digits' };
    } else {
      nextPinHash = hashProfilePin(rawPin);
      pinChanged = true;
    }
  }

  const nowIso = new Date().toISOString();
  const actor = actorOpts.actor || 'admin';

  withImmediateTx(db, () => {
    db.prepare(
      `UPDATE doctor_profiles
       SET display_name = ?, specialty_pack = ?, pin_hash = ?, status = ?, updated_at = ?
       WHERE profile_id = ?`
    ).run(nextDisplayName, nextSpecPack, nextPinHash, nextStatus, nowIso, profileId);

    if (pinChanged) {
      const likePattern = `profile-pin:${escapeSqlLike(profileId)}:%`;
      db.prepare("DELETE FROM auth_rate_limits WHERE bucket_key LIKE ? ESCAPE '\\'").run(likePattern);
    }

    writeAuditEvent(db, {
      eventType: 'DOCTOR_PROFILE_UPDATED',
      userId: actorOpts.actorUserId ?? null,
      username: actor,
      doctorName: actorOpts.actorName || actor,
      deviceId: actorOpts.deviceId ?? null,
      workstationName: actorOpts.workstationName ?? null,
      browserFamily: actorOpts.browserFamily ?? null,
      ipAddress: actorOpts.ipAddress ?? null,
      metadata: {
        profileId,
        status: nextStatus,
        resetPin: Boolean(raw.resetPin),
        hasPin: Boolean(nextPinHash),
      },
    });
  });

  const updated = db.prepare('SELECT * FROM doctor_profiles WHERE profile_id = ?').get(profileId);
  const countRow = db
    .prepare('SELECT COUNT(*) AS c FROM doctor_pronunciation_rules WHERE profile_id = ?')
    .get(profileId);

  return {
    ok: true,
    status: 200,
    profile: mapProfileRow(updated, countRow?.c || 0, true),
  };
}

// ============================================================================
// Voice Templates & Dot-Macros (Department + Roaming Personal Templates)
// ============================================================================

function mapTemplateRow(row) {
  return {
    id: String(row.id),
    macro: String(row.macro),
    trigger: String(row.trigger_phrase),
    title: String(row.title || row.trigger_phrase),
    specialty: String(row.specialty || 'general-medicine'),
    text: String(row.content),
    scope: row.scope === 'department' ? 'department' : 'personal',
    builtin: false,
    updatedAt: normalizeUtcTimestamp(row.updated_at),
  };
}

export function loadDepartmentVoiceTemplates(db) {
  const byMacro = new Map();
  for (const tpl of DEFAULT_VOICE_TEMPLATES) {
    byMacro.set(tpl.macro, {
      id: tpl.id,
      macro: tpl.macro,
      trigger: tpl.trigger,
      title: tpl.title,
      specialty: tpl.specialty,
      text: tpl.text,
      scope: 'department',
      builtin: true,
      updatedAt: null,
    });
  }

  try {
    const rows = db
      .prepare(
        `SELECT id, macro, trigger_phrase, title, specialty, content, scope, updated_at
         FROM doctor_voice_templates
         WHERE profile_id = ? AND scope = 'department'
         ORDER BY macro ASC`
      )
      .all(DEPARTMENT_TEMPLATE_PROFILE_ID);
    for (const row of rows) {
      const mapped = mapTemplateRow(row);
      byMacro.set(mapped.macro, mapped);
    }
  } catch {
    // Fallback gracefully if table missing
  }

  return Array.from(byMacro.values()).sort((a, b) => a.macro.localeCompare(b.macro));
}

function loadPersonalVoiceTemplates(db, profileId) {
  const rows = db
    .prepare(
      `SELECT id, macro, trigger_phrase, title, specialty, content, scope, updated_at
       FROM doctor_voice_templates
       WHERE profile_id = ? AND scope = 'personal'
       ORDER BY macro ASC`
    )
    .all(profileId);
  return rows.map(mapTemplateRow);
}

function mergeDepartmentAndPersonalTemplates(deptTemplates, personalTemplates) {
  const byMacro = new Map();
  for (const t of deptTemplates) byMacro.set(t.macro, t);
  for (const t of personalTemplates) byMacro.set(t.macro, t);
  return Array.from(byMacro.values()).sort((a, b) => a.macro.localeCompare(b.macro));
}

export function computeTemplatesEtag(profileId, templates) {
  const hash = crypto
    .createHash('sha256')
    .update(JSON.stringify(templates.map((t) => [t.id, t.macro, t.trigger, t.text, t.scope])))
    .digest('hex')
    .slice(0, 16);
  return `"oosai-tpl-${profileId}-${hash}"`;
}

export function getDoctorProfileTemplates(db, config, profileIdRaw, profileToken, auth) {
  const access = authorizeProfileAccess(db, config, profileIdRaw, profileToken, auth);
  if (!access.ok) return access;

  const { profile } = access;
  const deptTemplates = loadDepartmentVoiceTemplates(db);
  const personalTemplates = loadPersonalVoiceTemplates(db, profile.profile_id);
  const templates = mergeDepartmentAndPersonalTemplates(deptTemplates, personalTemplates);
  const etag = computeTemplatesEtag(profile.profile_id, templates);

  return {
    ok: true,
    status: 200,
    etag,
    body: {
      profileId: profile.profile_id,
      etag,
      departmentCount: deptTemplates.length,
      personalCount: personalTemplates.length,
      templates,
    },
  };
}

export function upsertDoctorProfileTemplate(db, config, profileIdRaw, profileToken, body = {}, auth, ipAddress) {
  const access = authorizeProfileAccess(db, config, profileIdRaw, profileToken, auth);
  if (!access.ok) return access;

  const { profile } = access;
  const checked = validateVoiceTemplate({ ...body, scope: 'personal' });
  if (!checked.ok) {
    return { ok: false, status: 400, code: checked.code, error: checked.error };
  }

  const tpl = checked.template;
  const nowIso = new Date().toISOString();
  let savedId = '';

  try {
    withImmediateTx(db, () => {
      const existingByMacro = db
        .prepare("SELECT id FROM doctor_voice_templates WHERE profile_id = ? AND macro = ? AND scope = 'personal'")
        .get(profile.profile_id, tpl.macro);

      if (!existingByMacro) {
        const countRow = db
          .prepare("SELECT COUNT(*) AS c FROM doctor_voice_templates WHERE profile_id = ? AND scope = 'personal'")
          .get(profile.profile_id);
        if (Number(countRow?.c || 0) >= MAX_PERSONAL_TEMPLATES) {
          const err = new Error(`Cannot exceed ${MAX_PERSONAL_TEMPLATES} personal voice templates per profile`);
          err.code = 'MAX_TEMPLATES_EXCEEDED';
          throw err;
        }
      }

      savedId =
        existingByMacro?.id ||
        `pers-${profile.profile_id}-${tpl.macro.slice(1)}-${crypto.randomBytes(4).toString('hex')}`;

      db.prepare(`
        INSERT INTO doctor_voice_templates
          (id, profile_id, scope, macro, trigger_phrase, title, specialty, content, updated_at)
        VALUES (?, ?, 'personal', ?, ?, ?, ?, ?, ?)
        ON CONFLICT(profile_id, macro) DO UPDATE SET
          trigger_phrase = excluded.trigger_phrase,
          title = excluded.title,
          specialty = excluded.specialty,
          content = excluded.content,
          updated_at = excluded.updated_at
      `).run(
        savedId,
        profile.profile_id,
        tpl.macro,
        tpl.trigger,
        tpl.title,
        tpl.specialty,
        tpl.text,
        nowIso
      );

      const finalRow = db
        .prepare("SELECT id FROM doctor_voice_templates WHERE profile_id = ? AND macro = ?")
        .get(profile.profile_id, tpl.macro);
      if (finalRow?.id) savedId = finalRow.id;

      db.prepare('UPDATE doctor_profiles SET last_seen_at = ?, updated_at = ? WHERE profile_id = ?').run(
        nowIso,
        nowIso,
        profile.profile_id
      );

      writeAuditEvent(db, {
        eventType: 'VOICE_TEMPLATE_UPDATED',
        userId: auth?.userId ?? null,
        username: auth?.sub ?? null,
        doctorName: profile.display_name,
        deviceId: auth?.deviceId ?? null,
        workstationName: auth?.workstationName ?? null,
        browserFamily: auth?.browserFamily ?? null,
        ipAddress,
        metadata: {
          profileId: profile.profile_id,
          scope: 'personal',
          action: existingByMacro ? 'update' : 'create',
        },
      });
    });
  } catch (err) {
    if (err.code === 'MAX_TEMPLATES_EXCEEDED') {
      return { ok: false, status: 400, code: err.code, error: err.message };
    }
    throw err;
  }

  const deptTemplates = loadDepartmentVoiceTemplates(db);
  const personalTemplates = loadPersonalVoiceTemplates(db, profile.profile_id);
  const templates = mergeDepartmentAndPersonalTemplates(deptTemplates, personalTemplates);
  const etag = computeTemplatesEtag(profile.profile_id, templates);
  const savedTemplate = personalTemplates.find((t) => t.id === savedId) || { ...tpl, id: savedId, scope: 'personal' };

  return {
    ok: true,
    status: 200,
    etag,
    body: {
      ok: true,
      profileId: profile.profile_id,
      etag,
      template: savedTemplate,
      templates,
    },
  };
}

export function deleteDoctorProfileTemplate(db, config, profileIdRaw, templateIdRaw, profileToken, auth, ipAddress) {
  const access = authorizeProfileAccess(db, config, profileIdRaw, profileToken, auth);
  if (!access.ok) return access;

  const { profile } = access;
  const templateId = String(templateIdRaw || '').trim();
  if (!templateId || templateId.length > 128) {
    return { ok: false, status: 400, code: 'INVALID_TEMPLATE_ID', error: 'Invalid templateId' };
  }

  let deleted = false;
  withImmediateTx(db, () => {
    const info = db
      .prepare("DELETE FROM doctor_voice_templates WHERE id = ? AND profile_id = ? AND scope = 'personal'")
      .run(templateId, profile.profile_id);
    if (Number(info.changes || 0) > 0) {
      deleted = true;
      writeAuditEvent(db, {
        eventType: 'VOICE_TEMPLATE_UPDATED',
        userId: auth?.userId ?? null,
        username: auth?.sub ?? null,
        doctorName: profile.display_name,
        deviceId: auth?.deviceId ?? null,
        workstationName: auth?.workstationName ?? null,
        browserFamily: auth?.browserFamily ?? null,
        ipAddress,
        metadata: {
          profileId: profile.profile_id,
          scope: 'personal',
          action: 'delete',
        },
      });
    }
  });

  if (!deleted) {
    return {
      ok: false,
      status: 404,
      code: 'TEMPLATE_NOT_FOUND',
      error: `Personal template "${templateId}" not found`,
    };
  }

  const deptTemplates = loadDepartmentVoiceTemplates(db);
  const personalTemplates = loadPersonalVoiceTemplates(db, profile.profile_id);
  const templates = mergeDepartmentAndPersonalTemplates(deptTemplates, personalTemplates);
  const etag = computeTemplatesEtag(profile.profile_id, templates);

  return {
    ok: true,
    status: 200,
    etag,
    body: {
      ok: true,
      profileId: profile.profile_id,
      deletedTemplateId: templateId,
      etag,
      templates,
    },
  };
}

export function listDepartmentTemplatesAdmin(db) {
  const templates = loadDepartmentVoiceTemplates(db);
  const builtinCount = templates.filter((t) => t.builtin).length;
  const customCount = templates.length - builtinCount;
  return {
    templates,
    builtinCount,
    customCount,
  };
}

export function upsertDepartmentTemplateAdmin(db, body = {}, actorOpts = {}) {
  const checked = validateVoiceTemplate({ ...body, scope: 'department' });
  if (!checked.ok) {
    return { ok: false, status: 400, code: checked.code, error: checked.error };
  }
  const tpl = checked.template;
  const nowIso = new Date().toISOString();
  const actor = actorOpts.actor || 'admin';
  let savedId = '';

  withImmediateTx(db, () => {
    const existing = db
      .prepare("SELECT id FROM doctor_voice_templates WHERE profile_id = ? AND macro = ? AND scope = 'department'")
      .get(DEPARTMENT_TEMPLATE_PROFILE_ID, tpl.macro);

    savedId = existing?.id || `dept-custom-${tpl.macro.slice(1)}-${crypto.randomBytes(4).toString('hex')}`;
    db.prepare(`
      INSERT INTO doctor_voice_templates
        (id, profile_id, scope, macro, trigger_phrase, title, specialty, content, updated_at)
      VALUES (?, ?, 'department', ?, ?, ?, ?, ?, ?)
      ON CONFLICT(profile_id, macro) DO UPDATE SET
        trigger_phrase = excluded.trigger_phrase,
        title = excluded.title,
        specialty = excluded.specialty,
        content = excluded.content,
        updated_at = excluded.updated_at
    `).run(
      savedId,
      DEPARTMENT_TEMPLATE_PROFILE_ID,
      tpl.macro,
      tpl.trigger,
      tpl.title,
      tpl.specialty,
      tpl.text,
      nowIso
    );

    writeAuditEvent(db, {
      eventType: 'VOICE_TEMPLATE_UPDATED',
      userId: actorOpts.actorUserId ?? null,
      username: actor,
      doctorName: actorOpts.actorName || actor,
      deviceId: actorOpts.deviceId ?? null,
      workstationName: actorOpts.workstationName ?? null,
      browserFamily: actorOpts.browserFamily ?? null,
      ipAddress: actorOpts.ipAddress ?? null,
      metadata: {
        scope: 'department',
        action: existing ? 'update' : 'create',
      },
    });
  });

  const all = loadDepartmentVoiceTemplates(db);
  const template = all.find((t) => t.macro === tpl.macro) || { ...tpl, id: savedId };
  return {
    ok: true,
    status: 200,
    template,
    templates: all,
  };
}

export function deleteDepartmentTemplateAdmin(db, templateIdRaw, actorOpts = {}) {
  const templateId = String(templateIdRaw || '').trim();
  if (!templateId || templateId.length > 128) {
    return { ok: false, status: 400, code: 'INVALID_TEMPLATE_ID', error: 'Invalid templateId' };
  }
  const actor = actorOpts.actor || 'admin';
  let deleted = false;

  withImmediateTx(db, () => {
    const info = db
      .prepare("DELETE FROM doctor_voice_templates WHERE id = ? AND profile_id = ? AND scope = 'department'")
      .run(templateId, DEPARTMENT_TEMPLATE_PROFILE_ID);
    if (Number(info.changes || 0) > 0) {
      deleted = true;
      writeAuditEvent(db, {
        eventType: 'VOICE_TEMPLATE_UPDATED',
        userId: actorOpts.actorUserId ?? null,
        username: actor,
        doctorName: actorOpts.actorName || actor,
        deviceId: actorOpts.deviceId ?? null,
        workstationName: actorOpts.workstationName ?? null,
        browserFamily: actorOpts.browserFamily ?? null,
        ipAddress: actorOpts.ipAddress ?? null,
        metadata: {
          scope: 'department',
          action: 'delete',
        },
      });
    }
  });

  if (!deleted) {
    return {
      ok: false,
      status: 404,
      code: 'TEMPLATE_NOT_FOUND',
      error: `Custom department template "${templateId}" not found (built-in defaults cannot be deleted, only overridden)`,
    };
  }

  return {
    ok: true,
    status: 200,
    deletedTemplateId: templateId,
    templates: loadDepartmentVoiceTemplates(db),
  };
}
