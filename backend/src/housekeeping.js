/**
 * Periodic SQLite Housekeeping & Audit Retention Job
 * - Purges expired refresh_tokens, revoked_tokens, and stale auth_rate_limits buckets
 * - Purges audit_logs older than auditRetentionDays using UTC unixepoch comparison (compatible with
 *   both legacy SQLite UTC strings and ISO-8601 UTC Z timestamps)
 * - Safely advances both anchor_hash and incremental verification checkpoint in audit_chain_state
 */

import { writeAuditEvent } from './audit.js';
import { purgeStaleRateLimits } from './rateLimiter.js';

export function runHousekeeping(db, options = {}) {
  const nowMs = options.nowMs ?? Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const nowIso = new Date(nowMs).toISOString();
  const auditRetentionDays = Number(options.auditRetentionDays ?? 90);

  let purgedRefreshTokens = 0;
  let purgedRevokedTokens = 0;
  let purgedRateLimits = 0;
  let purgedAuditLogs = 0;

  // 1. Purge expired refresh tokens, expired revoked access tokens, and stale rate-limit buckets
  const r1 = db.prepare('DELETE FROM refresh_tokens WHERE expires_at < ?').run(nowSec);
  purgedRefreshTokens = Number(r1.changes || 0);

  const r2 = db.prepare('DELETE FROM revoked_tokens WHERE expires_at < ?').run(nowSec);
  purgedRevokedTokens = Number(r2.changes || 0);

  purgedRateLimits = purgeStaleRateLimits(db, nowMs);

  // 2. Purge old audit logs strictly in contiguous prefix order to preserve hash-chain integrity!
  if (auditRetentionDays > 0) {
    const cutoffSec = (nowMs - auditRetentionDays * 86400 * 1000) / 1000;
    db.exec('BEGIN IMMEDIATE');
    try {
      // Find newest contiguous prefix ID where created_at < cutoff
      const firstKept = db
        .prepare("SELECT id FROM audit_logs WHERE unixepoch(created_at, 'subsec') >= ? ORDER BY id ASC LIMIT 1")
        .get(cutoffSec);

      let lastPurgeRow;
      if (firstKept) {
        lastPurgeRow = db
          .prepare('SELECT id, row_hash FROM audit_logs WHERE id < ? ORDER BY id DESC LIMIT 1')
          .get(firstKept.id);
      } else {
        lastPurgeRow = db
          .prepare("SELECT id, row_hash FROM audit_logs WHERE unixepoch(created_at, 'subsec') < ? ORDER BY id DESC LIMIT 1")
          .get(cutoffSec);
      }

      if (lastPurgeRow && lastPurgeRow.row_hash) {
        const chainRow = db.prepare('SELECT * FROM audit_chain_state WHERE id = 1').get();
        const delInfo = db.prepare('DELETE FROM audit_logs WHERE id <= ?').run(lastPurgeRow.id);
        purgedAuditLogs = Number(delInfo.changes || 0);

        const hasCheckpointCols = chainRow && 'verified_last_id' in chainRow;
        if (hasCheckpointCols && chainRow.verified_at) {
          const prevCpId = Number(chainRow.verified_last_id || 0);
          if (lastPurgeRow.id < prevCpId) {
            // Subtract ONLY the exact rows purged here instead of re-counting remaining rows,
            // so any prior illicit mid-prefix deletion remains detectable by incremental verification!
            const nextVerifiedCount = Math.max(0, Number(chainRow.verified_row_count || 0) - purgedAuditLogs);
            db.prepare(
              `UPDATE audit_chain_state
               SET anchor_after_id = ?,
                   anchor_hash = ?,
                   verified_anchor_after_id = ?,
                   verified_anchor_hash = ?,
                   verified_row_count = ?,
                   updated_at = ?
               WHERE id = 1`
            ).run(
              lastPurgeRow.id,
              lastPurgeRow.row_hash,
              lastPurgeRow.id,
              lastPurgeRow.row_hash,
              nextVerifiedCount,
              nowIso
            );
          } else {
            db.prepare(
              `UPDATE audit_chain_state
               SET anchor_after_id = ?,
                   anchor_hash = ?,
                   verified_last_id = ?,
                   verified_last_hash = ?,
                   verified_row_count = 0,
                   verified_anchor_after_id = ?,
                   verified_anchor_hash = ?,
                   verified_at = ?,
                   updated_at = ?
               WHERE id = 1`
            ).run(
              lastPurgeRow.id,
              lastPurgeRow.row_hash,
              lastPurgeRow.id,
              lastPurgeRow.row_hash,
              lastPurgeRow.id,
              lastPurgeRow.row_hash,
              nowIso,
              nowIso
            );
          }
        } else {
          db.prepare(
            'UPDATE audit_chain_state SET anchor_after_id = ?, anchor_hash = ?, updated_at = ? WHERE id = 1'
          ).run(lastPurgeRow.id, lastPurgeRow.row_hash, nowIso);
        }
      }

      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    if (purgedAuditLogs > 0) {
      writeAuditEvent(db, {
        eventType: 'AUDIT_RETENTION_PURGE',
        metadata: { purgedCount: purgedAuditLogs, retentionDays: auditRetentionDays },
      });
    }
  }

  return {
    purgedRefreshTokens,
    purgedRevokedTokens,
    purgedRateLimits,
    purgedAuditLogs,
  };
}
