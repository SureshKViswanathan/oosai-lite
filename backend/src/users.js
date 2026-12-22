/**
 * Hospital User Directory Management (used by scripts/manage-users.mjs & ADMIN REST APIs)
 * - Enforces strong password policy on all created/reset/bootstrapped users
 * - Revokes refresh tokens on disable, password reset, and deletion
 * - Never exposes password_hash
 */

import { hashPassword, validatePasswordPolicy } from './db.js';
import { normalizeUtcTimestamp, writeAuditEvent } from './audit.js';
import { logoutAllUserSessions } from './auth.js';

export { validatePasswordPolicy };

const USERNAME_RE = /^[a-zA-Z0-9._-]{3,64}$/;
const ALLOWED_ROLES = new Set(['DOCTOR', 'ADMIN']);

function sanitizeUserRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    username: row.username,
    doctorId: row.doctor_id,
    doctorName: row.doctor_name,
    department: row.department,
    role: row.role,
    active: Boolean(row.active),
    createdAt: normalizeUtcTimestamp(row.created_at),
  };
}

export function listUsers(db) {
  const rows = db
    .prepare(
      'SELECT id, username, doctor_id, doctor_name, department, role, active, created_at FROM users ORDER BY id ASC'
    )
    .all();
  return rows.map(sanitizeUserRow);
}

export function getUserByUsername(db, username) {
  const row = db
    .prepare(
      'SELECT id, username, doctor_id, doctor_name, department, role, active, created_at FROM users WHERE username = ?'
    )
    .get(String(username || '').trim());
  return sanitizeUserRow(row);
}

export function createUser(db, input, opts = {}) {
  const username = String(input?.username || '').trim();
  const password = String(input?.password ?? '');
  const doctorName = String(input?.doctorName || input?.name || '').trim();
  const department = String(input?.department || '').trim() || null;
  const role = String(input?.role || 'DOCTOR').trim().toUpperCase();
  const doctorId =
    input?.doctorId !== undefined && input?.doctorId !== null && input?.doctorId !== ''
      ? Number(input.doctorId)
      : null;

  if (!USERNAME_RE.test(username)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_USERNAME',
      error: 'Username must be 3-64 characters using only letters, digits, ".", "_", or "-"',
    };
  }
  if (!doctorName || doctorName.length > 120) {
    return { ok: false, status: 400, code: 'INVALID_NAME', error: 'doctorName is required (max 120 chars)' };
  }
  if (!ALLOWED_ROLES.has(role)) {
    return { ok: false, status: 400, code: 'INVALID_ROLE', error: 'role must be DOCTOR or ADMIN' };
  }
  if (doctorId !== null && (!Number.isInteger(doctorId) || doctorId < 0)) {
    return { ok: false, status: 400, code: 'INVALID_DOCTOR_ID', error: 'doctorId must be a non-negative integer' };
  }

  const pwdCheck = validatePasswordPolicy(password, username);
  if (!pwdCheck.valid) {
    return { ok: false, status: 400, code: 'WEAK_PASSWORD', error: pwdCheck.error, reasons: pwdCheck.reasons };
  }

  const pwdHash = hashPassword(password);
  db.exec('BEGIN IMMEDIATE');
  try {
    const existing = db.prepare('SELECT id FROM users WHERE username = ?').get(username);
    if (existing) {
      db.exec('ROLLBACK');
      return { ok: false, status: 409, code: 'USER_EXISTS', error: `User "${username}" already exists` };
    }

    const info = db
      .prepare(
        'INSERT INTO users (username, password_hash, doctor_id, doctor_name, department, role, active, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?)'
      )
      .run(username, pwdHash, doctorId, doctorName, department, role, new Date().toISOString());

    writeAuditEvent(db, {
      eventType: 'USER_CREATED',
      userId: opts.actorUserId ?? null,
      username: opts.actor || 'cli',
      doctorName: opts.actorName || 'CLI Admin',
      ipAddress: opts.ipAddress ?? null,
      metadata: { targetUsername: username, role },
    });

    const created = db
      .prepare(
        'SELECT id, username, doctor_id, doctor_name, department, role, active, created_at FROM users WHERE id = ?'
      )
      .get(Number(info.lastInsertRowid));

    db.exec('COMMIT');
    return { ok: true, status: 201, user: sanitizeUserRow(created) };
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    throw err;
  }
}

export function resetUserPassword(db, usernameRaw, newPassword, opts = {}) {
  const username = String(usernameRaw || '').trim();
  const user = db.prepare('SELECT id, username, doctor_name FROM users WHERE username = ?').get(username);
  if (!user) {
    return { ok: false, status: 404, code: 'USER_NOT_FOUND', error: `User "${username}" not found` };
  }

  const pwdCheck = validatePasswordPolicy(newPassword, username);
  if (!pwdCheck.valid) {
    return { ok: false, status: 400, code: 'WEAK_PASSWORD', error: pwdCheck.error, reasons: pwdCheck.reasons };
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('UPDATE users SET password_hash = ?, token_epoch = token_epoch + 1 WHERE id = ?').run(
      hashPassword(newPassword),
      user.id
    );
    const revInfo = db.prepare('UPDATE refresh_tokens SET revoked = 1 WHERE user_id = ? AND revoked = 0').run(user.id);
    writeAuditEvent(db, {
      eventType: 'USER_PASSWORD_RESET',
      userId: opts.actorUserId ?? null,
      username: opts.actor || 'cli',
      doctorName: opts.actorName || 'CLI Admin',
      ipAddress: opts.ipAddress ?? null,
      metadata: {
        reason: 'PASSWORD_RESET',
        targetUsername: username,
        revokedRefreshTokens: Number(revInfo.changes || 0),
        invalidatedAccessTokens: true,
      },
    });
    db.exec('COMMIT');
    return {
      ok: true,
      status: 200,
      username,
      revokedRefreshTokens: Number(revInfo.changes || 0),
      invalidatedAccessTokens: true,
    };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function setUserActive(db, usernameRaw, active, opts = {}) {
  const username = String(usernameRaw || '').trim();
  const nextActive = active ? 1 : 0;

  db.exec('BEGIN IMMEDIATE');
  try {
    const user = db.prepare('SELECT id, username, role, active FROM users WHERE username = ?').get(username);
    if (!user) {
      db.exec('ROLLBACK');
      return { ok: false, status: 404, code: 'USER_NOT_FOUND', error: `User "${username}" not found` };
    }

    if (!nextActive && user.role === 'ADMIN' && !opts.force) {
      const otherActiveAdmins = db
        .prepare("SELECT COUNT(*) AS c FROM users WHERE role = 'ADMIN' AND active = 1 AND id != ?")
        .get(user.id).c;
      if (otherActiveAdmins === 0) {
        db.exec('ROLLBACK');
        return {
          ok: false,
          status: 400,
          code: 'LAST_ACTIVE_ADMIN',
          error: 'Cannot disable the last active ADMIN account (pass force=true to override)',
        };
      }
    }

    if (!nextActive) {
      db.prepare('UPDATE users SET active = 0, token_epoch = token_epoch + 1 WHERE id = ?').run(user.id);
    } else {
      db.prepare('UPDATE users SET active = 1 WHERE id = ?').run(user.id);
    }
    let revokedRefreshTokens = 0;
    if (!nextActive) {
      const revInfo = db
        .prepare('UPDATE refresh_tokens SET revoked = 1 WHERE user_id = ? AND revoked = 0')
        .run(user.id);
      revokedRefreshTokens = Number(revInfo.changes || 0);
    }
    writeAuditEvent(db, {
      eventType: nextActive ? 'USER_ENABLED' : 'USER_DISABLED',
      userId: opts.actorUserId ?? null,
      username: opts.actor || 'cli',
      doctorName: opts.actorName || 'CLI Admin',
      ipAddress: opts.ipAddress ?? null,
      metadata: {
        reason: nextActive ? 'ACCOUNT_ENABLED' : 'ACCOUNT_DISABLED',
        targetUsername: username,
        revokedRefreshTokens,
        ...(!nextActive ? { invalidatedAccessTokens: true } : {}),
      },
    });
    db.exec('COMMIT');
    return { ok: true, status: 200, username, active: Boolean(nextActive), revokedRefreshTokens };
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    throw err;
  }
}

export function deleteUser(db, usernameRaw, opts = {}) {
  const username = String(usernameRaw || '').trim();

  db.exec('BEGIN IMMEDIATE');
  try {
    const user = db.prepare('SELECT id, username, role FROM users WHERE username = ?').get(username);
    if (!user) {
      db.exec('ROLLBACK');
      return { ok: false, status: 404, code: 'USER_NOT_FOUND', error: `User "${username}" not found` };
    }

    if (user.role === 'ADMIN' && !opts.force) {
      const otherActiveAdmins = db
        .prepare("SELECT COUNT(*) AS c FROM users WHERE role = 'ADMIN' AND active = 1 AND id != ?")
        .get(user.id).c;
      if (otherActiveAdmins === 0) {
        db.exec('ROLLBACK');
        return {
          ok: false,
          status: 400,
          code: 'LAST_ACTIVE_ADMIN',
          error: 'Cannot delete the last active ADMIN account (pass force=true to override)',
        };
      }
    }

    const revInfo = db.prepare('DELETE FROM refresh_tokens WHERE user_id = ?').run(user.id);
    const devInfo = db.prepare('DELETE FROM devices WHERE user_id = ?').run(user.id);
    db.prepare('DELETE FROM users WHERE id = ?').run(user.id);
    writeAuditEvent(db, {
      eventType: 'USER_DELETED',
      userId: opts.actorUserId ?? null,
      username: opts.actor || 'cli',
      doctorName: opts.actorName || 'CLI Admin',
      ipAddress: opts.ipAddress ?? null,
      metadata: {
        targetUsername: username,
        deletedDevices: Number(devInfo.changes || 0),
        deletedRefreshTokens: Number(revInfo.changes || 0),
      },
    });
    db.exec('COMMIT');
    return {
      ok: true,
      status: 200,
      deleted: true,
      username,
      deletedDevices: Number(devInfo.changes || 0),
    };
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    throw err;
  }
}

export function forceLogoutUser(db, usernameRaw, opts = {}) {
  const username = String(usernameRaw || '').trim();
  const user = db.prepare('SELECT id, username FROM users WHERE username = ?').get(username);
  if (!user) {
    return { ok: false, status: 404, code: 'USER_NOT_FOUND', error: `User "${username}" not found` };
  }
  const res = logoutAllUserSessions(db, user.id, {
    ...opts,
    reason: opts.reason || 'ADMIN_FORCE_LOGOUT_ALL',
  });
  return {
    ok: true,
    status: 200,
    username: user.username,
    revokedRefreshTokens: res.revokedRefreshTokens,
    invalidatedAccessTokens: true,
  };
}

export function bulkImportUsers(db, usersList, opts = {}) {
  if (!Array.isArray(usersList) || usersList.length === 0) {
    return { ok: false, status: 400, code: 'INVALID_IMPORT', error: 'Import payload must be a non-empty JSON array' };
  }
  if (usersList.length > 1000) {
    return { ok: false, status: 400, code: 'IMPORT_TOO_LARGE', error: 'Maximum 1000 users per bulk import' };
  }

  const updateExisting = Boolean(opts.updateExisting);
  const errors = [];
  const prepared = [];
  const seenUsernames = new Set();

  for (let i = 0; i < usersList.length; i++) {
    const item = usersList[i];
    const username = String(item?.username || '').trim();
    const password = String(item?.password ?? '');
    const doctorName = String(item?.doctorName || item?.name || '').trim();
    const department = String(item?.department || '').trim() || null;
    const role = String(item?.role || 'DOCTOR').trim().toUpperCase();
    const doctorId =
      item?.doctorId !== undefined && item?.doctorId !== null && item?.doctorId !== ''
        ? Number(item.doctorId)
        : null;

    if (!USERNAME_RE.test(username)) {
      errors.push({ index: i, username, error: 'Invalid username format' });
      continue;
    }
    if (seenUsernames.has(username)) {
      errors.push({ index: i, username, error: 'Duplicate username in import file' });
      continue;
    }
    seenUsernames.add(username);

    if (!doctorName || doctorName.length > 120) {
      errors.push({ index: i, username, error: 'Missing or invalid doctorName' });
      continue;
    }
    if (!ALLOWED_ROLES.has(role)) {
      errors.push({ index: i, username, error: 'Role must be DOCTOR or ADMIN' });
      continue;
    }
    if (doctorId !== null && (!Number.isInteger(doctorId) || doctorId < 0)) {
      errors.push({ index: i, username, error: 'Invalid doctorId' });
      continue;
    }
    const pwdCheck = validatePasswordPolicy(password, username);
    if (!pwdCheck.valid) {
      errors.push({ index: i, username, error: pwdCheck.error });
      continue;
    }

    prepared.push({ username, password, doctorName, department, role, doctorId });
  }

  if (errors.length > 0) {
    return { ok: false, status: 400, code: 'BULK_IMPORT_VALIDATION_FAILED', error: 'Validation failed', errors };
  }

  let created = 0;
  let updated = 0;
  let skipped = 0;

  db.exec('BEGIN IMMEDIATE');
  try {
    const hadActiveAdminBefore =
      db.prepare("SELECT COUNT(*) AS c FROM users WHERE role = 'ADMIN' AND active = 1").get().c > 0;
    const findStmt = db.prepare('SELECT id FROM users WHERE username = ?');
    const insStmt = db.prepare(
      'INSERT INTO users (username, password_hash, doctor_id, doctor_name, department, role, active, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?)'
    );
    const updStmt = db.prepare(
      'UPDATE users SET password_hash = ?, doctor_id = ?, doctor_name = ?, department = ?, role = ?, active = 1, token_epoch = token_epoch + 1 WHERE id = ?'
    );
    const revStmt = db.prepare('UPDATE refresh_tokens SET revoked = 1 WHERE user_id = ? AND revoked = 0');
    const nowIso = new Date().toISOString();

    for (const u of prepared) {
      const existing = findStmt.get(u.username);
      if (existing) {
        if (!updateExisting) {
          skipped++;
          continue;
        }
        updStmt.run(hashPassword(u.password), u.doctorId, u.doctorName, u.department, u.role, existing.id);
        revStmt.run(existing.id);
        updated++;
      } else {
        insStmt.run(u.username, hashPassword(u.password), u.doctorId, u.doctorName, u.department, u.role, nowIso);
        created++;
      }
    }

    if (hadActiveAdminBefore && !opts.force) {
      const remainingActiveAdmins = db
        .prepare("SELECT COUNT(*) AS c FROM users WHERE role = 'ADMIN' AND active = 1")
        .get().c;
      if (remainingActiveAdmins === 0) {
        db.exec('ROLLBACK');
        return {
          ok: false,
          status: 400,
          code: 'LAST_ACTIVE_ADMIN',
          error: 'Bulk import would downgrade the last active ADMIN account',
        };
      }
    }

    writeAuditEvent(db, {
      eventType: 'USER_BULK_IMPORT',
      userId: opts.actorUserId ?? null,
      username: opts.actor || 'cli',
      doctorName: opts.actorName || 'CLI Admin',
      ipAddress: opts.ipAddress ?? null,
      metadata: { created, updated, skipped },
    });

    db.exec('COMMIT');
    return { ok: true, status: 200, created, updated, skipped };
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    throw err;
  }
}
