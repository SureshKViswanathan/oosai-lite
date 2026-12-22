/**
 * SQLite-Backed Persistent Brute-Force Protection & Temporary Lockout Limiter
 * - Persists login/refresh lockout & sliding-window failure counters in SQLite `auth_rate_limits`
 * - Survives restarts and shares state atomically across multiple backend processes via BEGIN IMMEDIATE + WAL
 * - Supports ADMIN unlock (by username, IP, bucketKey, or all) with tamper-evident audit logging
 * - Zero external dependencies; falls back to an internal in-memory SQLite DB only if no `db` is supplied
 */

import { DatabaseSync } from 'node:sqlite';
import { writeAuditEvent } from './audit.js';

const MAX_BUCKETS = 10_000;
const AUDIT_THROTTLE_MS = 60_000;

function ensureRateLimitTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS auth_rate_limits (
      bucket_key TEXT PRIMARY KEY,
      scope TEXT NOT NULL,
      subject TEXT NOT NULL,
      failure_timestamps_json TEXT NOT NULL DEFAULT '[]',
      failure_count INTEGER NOT NULL DEFAULT 0,
      locked_until_ms INTEGER NOT NULL DEFAULT 0,
      last_audit_ms INTEGER NOT NULL DEFAULT 0,
      last_activity_ms INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
    CREATE INDEX IF NOT EXISTS idx_auth_rl_locked ON auth_rate_limits(locked_until_ms);
    CREATE INDEX IF NOT EXISTS idx_auth_rl_activity ON auth_rate_limits(last_activity_ms);
  `);
}

function withImmediateTx(db, fn) {
  const useImmediate = !db.isTransaction;
  db.exec(useImmediate ? 'BEGIN IMMEDIATE' : 'SAVEPOINT rl_tx');
  try {
    const result = fn();
    db.exec(useImmediate ? 'COMMIT' : 'RELEASE SAVEPOINT rl_tx');
    return result;
  } catch (err) {
    try {
      if (useImmediate) {
        db.exec('ROLLBACK');
      } else {
        db.exec('ROLLBACK TO SAVEPOINT rl_tx');
        db.exec('RELEASE SAVEPOINT rl_tx');
      }
    } catch {}
    throw err;
  }
}

function parseTimestamps(rawJson, cutoff) {
  if (!rawJson) return [];
  try {
    const arr = JSON.parse(rawJson);
    if (!Array.isArray(arr)) return [];
    return arr.filter((t) => typeof t === 'number' && Number.isFinite(t) && t >= cutoff);
  } catch {
    return [];
  }
}

function normalizeSubject(val, fallback = 'unknown') {
  return String(val ?? fallback).trim().toLowerCase() || fallback;
}

export class AuthRateLimiter {
  constructor(options = {}, db = null) {
    this.loginMaxFailuresPerUser = options.loginMaxFailuresPerUser ?? 5;
    this.loginMaxFailuresPerIp = options.loginMaxFailuresPerIp ?? 15;
    this.refreshMaxFailuresPerIp = options.refreshMaxFailuresPerIp ?? 15;
    this.windowMs = (options.windowSec ?? 300) * 1000;
    this.userLockoutMs = (options.userLockoutSec ?? 300) * 1000;
    this.ipLockoutMs = (options.ipLockoutSec ?? 900) * 1000;

    if (db) {
      this.db = db;
      this._ownsDb = false;
    } else {
      this.db = new DatabaseSync(':memory:');
      this._ownsDb = true;
    }
    ensureRateLimitTable(this.db);
  }

  _pruneIfNeeded(now) {
    const countRow = this.db.prepare('SELECT COUNT(*) AS c FROM auth_rate_limits').get();
    if (!countRow || countRow.c < MAX_BUCKETS) return;
    const staleCutoff = now - Math.max(this.windowMs, this.ipLockoutMs);
    this.db
      .prepare('DELETE FROM auth_rate_limits WHERE locked_until_ms <= ? AND last_activity_ms < ?')
      .run(now, staleCutoff);

    const after = this.db.prepare('SELECT COUNT(*) AS c FROM auth_rate_limits').get().c;
    if (after >= MAX_BUCKETS) {
      const excess = after - Math.floor(MAX_BUCKETS * 0.8);
      if (excess > 0) {
        this.db
          .prepare(
            'DELETE FROM auth_rate_limits WHERE bucket_key IN (SELECT bucket_key FROM auth_rate_limits ORDER BY locked_until_ms ASC, last_activity_ms ASC LIMIT ?)'
          )
          .run(excess);
      }
    }
  }

  _checkKey(bucketKey, now) {
    const row = this.db
      .prepare('SELECT locked_until_ms, last_audit_ms FROM auth_rate_limits WHERE bucket_key = ?')
      .get(bucketKey);
    if (!row || row.locked_until_ms <= now) {
      return { blocked: false, retryAfterSec: 0, shouldAudit: false };
    }

    const retryAfterSec = Math.max(1, Math.ceil((row.locked_until_ms - now) / 1000));
    let shouldAudit = false;
    if (now - Number(row.last_audit_ms || 0) >= AUDIT_THROTTLE_MS) {
      // Atomic compare-and-swap so concurrent blocked requests across multiple processes audit at most once per 60s
      const upd = this.db
        .prepare(
          'UPDATE auth_rate_limits SET last_audit_ms = ?, updated_at = ? WHERE bucket_key = ? AND last_audit_ms = ?'
        )
        .run(now, new Date(now).toISOString(), bucketKey, Number(row.last_audit_ms || 0));
      shouldAudit = Number(upd.changes || 0) === 1;
    }
    return { blocked: true, retryAfterSec, shouldAudit };
  }

  _recordKeyFailureInTx(bucketKey, scope, subject, maxFailures, lockoutMs, now) {
    const row = this.db
      .prepare(
        'SELECT failure_timestamps_json, locked_until_ms, last_audit_ms FROM auth_rate_limits WHERE bucket_key = ?'
      )
      .get(bucketKey);

    const cutoff = now - this.windowMs;
    const failures = parseTimestamps(row?.failure_timestamps_json, cutoff);
    failures.push(now);

    const prevLockedUntil = Number(row?.locked_until_ms || 0);
    let lockedUntil = prevLockedUntil;
    let lastAuditMs = Number(row?.last_audit_ms || 0);
    let locked = false;
    let newlyLocked = false;
    let storedFailures = failures;

    if (failures.length >= maxFailures) {
      newlyLocked = prevLockedUntil <= now;
      lockedUntil = Math.max(prevLockedUntil, now + lockoutMs);
      storedFailures = [];
      locked = true;
      if (newlyLocked) lastAuditMs = now;
    }

    this.db
      .prepare(
        `INSERT INTO auth_rate_limits
          (bucket_key, scope, subject, failure_timestamps_json, failure_count, locked_until_ms, last_audit_ms, last_activity_ms, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(bucket_key) DO UPDATE SET
          scope = excluded.scope,
          subject = excluded.subject,
          failure_timestamps_json = excluded.failure_timestamps_json,
          failure_count = excluded.failure_count,
          locked_until_ms = excluded.locked_until_ms,
          last_audit_ms = excluded.last_audit_ms,
          last_activity_ms = excluded.last_activity_ms,
          updated_at = excluded.updated_at`
      )
      .run(
        bucketKey,
        scope,
        subject,
        JSON.stringify(storedFailures),
        storedFailures.length,
        lockedUntil,
        lastAuditMs,
        now,
        new Date(now).toISOString()
      );

    if (locked) {
      return {
        locked: true,
        newlyLocked,
        retryAfterSec: Math.max(1, Math.ceil((lockedUntil - now) / 1000)),
        failureCount: maxFailures,
        remaining: 0,
      };
    }

    return {
      locked: false,
      newlyLocked: false,
      retryAfterSec: 0,
      failureCount: storedFailures.length,
      remaining: Math.max(0, maxFailures - storedFailures.length),
    };
  }

  checkLogin(ipAddress, username, now = Date.now()) {
    const ipNorm = normalizeSubject(ipAddress, 'unknown');
    const ipRes = this._checkKey(`login:ip:${ipNorm}`, now);
    if (ipRes.blocked) {
      return {
        allowed: false,
        scope: 'ip',
        code: 'AUTH_RATE_LIMITED',
        retryAfterSec: ipRes.retryAfterSec,
        shouldAudit: ipRes.shouldAudit,
      };
    }

    const userNorm = String(username || '').trim().toLowerCase();
    if (userNorm) {
      const userRes = this._checkKey(`login:user:${userNorm}`, now);
      if (userRes.blocked) {
        return {
          allowed: false,
          scope: 'username',
          code: 'ACCOUNT_LOCKED',
          retryAfterSec: userRes.retryAfterSec,
          shouldAudit: userRes.shouldAudit,
        };
      }
    }

    return { allowed: true };
  }

  recordLoginFailure(ipAddress, username, { countUserFailure = true } = {}, now = Date.now()) {
    const ipNorm = normalizeSubject(ipAddress, 'unknown');
    const userNorm = String(username || '').trim().toLowerCase();

    return withImmediateTx(this.db, () => {
      this._pruneIfNeeded(now);
      const ipStatus = this._recordKeyFailureInTx(
        `login:ip:${ipNorm}`,
        'ip',
        ipNorm,
        this.loginMaxFailuresPerIp,
        this.ipLockoutMs,
        now
      );

      let userStatus = { locked: false, newlyLocked: false, retryAfterSec: 0, failureCount: 0, remaining: null };
      if (countUserFailure && userNorm) {
        userStatus = this._recordKeyFailureInTx(
          `login:user:${userNorm}`,
          'username',
          userNorm,
          this.loginMaxFailuresPerUser,
          this.userLockoutMs,
          now
        );
      }

      return {
        ipLocked: ipStatus.locked,
        ipNewlyLocked: ipStatus.newlyLocked,
        ipRetryAfterSec: ipStatus.retryAfterSec || 0,
        userLocked: userStatus.locked,
        userNewlyLocked: userStatus.newlyLocked,
        userRetryAfterSec: userStatus.retryAfterSec || 0,
        userFailureCount: userStatus.failureCount,
        userRemainingAttempts: userStatus.remaining,
      };
    });
  }

  recordLoginSuccess(username) {
    const userNorm = String(username || '').trim().toLowerCase();
    if (!userNorm) return;
    withImmediateTx(this.db, () => {
      this.db.prepare('DELETE FROM auth_rate_limits WHERE bucket_key = ?').run(`login:user:${userNorm}`);
    });
  }

  checkRefresh(ipAddress, now = Date.now()) {
    const ipNorm = normalizeSubject(ipAddress, 'unknown');
    const res = this._checkKey(`refresh:ip:${ipNorm}`, now);
    if (res.blocked) {
      return {
        allowed: false,
        scope: 'refresh_ip',
        code: 'AUTH_RATE_LIMITED',
        retryAfterSec: res.retryAfterSec,
        shouldAudit: res.shouldAudit,
      };
    }
    return { allowed: true };
  }

  recordRefreshFailure(ipAddress, now = Date.now()) {
    const ipNorm = normalizeSubject(ipAddress, 'unknown');
    return withImmediateTx(this.db, () => {
      this._pruneIfNeeded(now);
      return this._recordKeyFailureInTx(
        `refresh:ip:${ipNorm}`,
        'refresh_ip',
        ipNorm,
        this.refreshMaxFailuresPerIp,
        this.ipLockoutMs,
        now
      );
    });
  }

  listLockouts(now = Date.now()) {
    return listActiveLockouts(this.db, now);
  }

  unlock(target, opts = {}) {
    return unlockRateLimit(this.db, target, opts);
  }
}

export function listActiveLockouts(db, now = Date.now()) {
  try {
    const rows = db
      .prepare(
        `SELECT bucket_key, scope, subject, failure_count, locked_until_ms, last_activity_ms, updated_at
         FROM auth_rate_limits
         WHERE locked_until_ms > ?
         ORDER BY locked_until_ms DESC`
      )
      .all(now);
    return rows.map((r) => ({
      bucketKey: r.bucket_key,
      scope: r.scope,
      subject: r.subject,
      failureCount: Number(r.failure_count || 0),
      lockedUntil: new Date(Number(r.locked_until_ms)).toISOString(),
      retryAfterSec: Math.max(1, Math.ceil((Number(r.locked_until_ms) - now) / 1000)),
      lastActivityAt: r.last_activity_ms ? new Date(Number(r.last_activity_ms)).toISOString() : null,
    }));
  } catch {
    return [];
  }
}

export function unlockRateLimit(db, target = {}, opts = {}) {
  const bucketKey = typeof target.bucketKey === 'string' ? target.bucketKey.trim() : '';
  const username = typeof target.username === 'string' ? target.username.trim().toLowerCase() : '';
  const ip = typeof target.ip === 'string' ? target.ip.trim().toLowerCase() : '';
  const all = Boolean(target.all);

  if (!bucketKey && !username && !ip && !all) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_UNLOCK_TARGET',
      error: 'Specify username, ip, bucketKey, or all=true to unlock',
    };
  }

  let clearedBuckets = 0;
  let scope = 'bucket';
  let subject = bucketKey;

  withImmediateTx(db, () => {
    if (all) {
      scope = 'all';
      subject = '*';
      const info = db.prepare('DELETE FROM auth_rate_limits').run();
      clearedBuckets = Number(info.changes || 0);
    } else if (bucketKey) {
      const existing = db
        .prepare('SELECT scope, subject FROM auth_rate_limits WHERE bucket_key = ?')
        .get(bucketKey);
      if (existing) {
        scope = existing.scope;
        subject = existing.subject;
      }
      const info = db.prepare('DELETE FROM auth_rate_limits WHERE bucket_key = ?').run(bucketKey);
      clearedBuckets = Number(info.changes || 0);
    } else if (username) {
      scope = 'username';
      subject = username;
      const info = db
        .prepare('DELETE FROM auth_rate_limits WHERE bucket_key = ?')
        .run(`login:user:${username}`);
      clearedBuckets = Number(info.changes || 0);
    } else if (ip) {
      scope = 'ip';
      subject = ip;
      const info = db
        .prepare('DELETE FROM auth_rate_limits WHERE bucket_key IN (?, ?)')
        .run(`login:ip:${ip}`, `refresh:ip:${ip}`);
      clearedBuckets = Number(info.changes || 0);
    }

    writeAuditEvent(db, {
      eventType: 'AUTH_LOCKOUT_UNLOCKED',
      userId: opts.actorUserId ?? null,
      username: opts.actor || 'cli',
      doctorName: opts.actorName || 'CLI Admin',
      deviceId: opts.deviceId ?? null,
      workstationName: opts.workstationName ?? null,
      browserFamily: opts.browserFamily ?? null,
      ipAddress: opts.ipAddress ?? null,
      metadata: {
        reason: 'ADMIN_UNLOCK',
        scope,
        target: subject,
        clearedBuckets,
      },
    });
  });

  return {
    ok: true,
    status: 200,
    unlocked: true,
    scope,
    target: subject,
    clearedBuckets,
  };
}

export function purgeStaleRateLimits(db, nowMs = Date.now(), staleMs = 24 * 3600 * 1000) {
  try {
    const cutoff = nowMs - staleMs;
    const info = db
      .prepare('DELETE FROM auth_rate_limits WHERE locked_until_ms <= ? AND last_activity_ms < ?')
      .run(nowMs, cutoff);
    return Number(info.changes || 0);
  } catch {
    return 0;
  }
}
