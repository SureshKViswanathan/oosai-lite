/**
 * Persistent Batched Audit Outbox with Exponential Backoff Retry
 * - Stores pending audit events in extension storage.local so events survive SW restarts & network outages
 * - Coalesces bursts into single batched POST /api/v1/audit/events requests (<= 50 events/batch)
 * - Retries transient network/5xx/429 failures with capped exponential backoff
 */

import { storageGet, storageSet } from './browserApi.js';

const OUTBOX_STORAGE_KEY = 'oosai_audit_outbox_v1';
const MAX_OUTBOX_SIZE = 500;
const MAX_BATCH_SIZE = 50;

function makeClientEventId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID().replace(/-/g, '').slice(0, 20);
  }
  return `evt_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export class AuditOutbox {
  constructor({ sendBatchFn, isAuthenticatedFn, flushDelayMs = 250, baseBackoffMs = 1000, maxBackoffMs = 60_000 } = {}) {
    this.sendBatchFn = sendBatchFn;
    this.isAuthenticatedFn = isAuthenticatedFn;
    this.flushDelayMs = flushDelayMs;
    this.baseBackoffMs = baseBackoffMs;
    this.maxBackoffMs = maxBackoffMs;

    this.flushTimer = null;
    this.flushing = false;
    this.retryCount = 0;
    this.nextAttemptAt = 0;
    this.opChain = Promise.resolve();
  }

  _serialize(fn) {
    const p = this.opChain.then(fn, fn);
    this.opChain = p.catch(() => {});
    return p;
  }

  async _readQueue() {
    const res = await storageGet([OUTBOX_STORAGE_KEY]);
    const list = res?.[OUTBOX_STORAGE_KEY];
    return Array.isArray(list) ? list : [];
  }

  async _writeQueue(queue) {
    await storageSet({ [OUTBOX_STORAGE_KEY]: queue });
  }

  async getPendingCount() {
    const q = await this._readQueue();
    return q.length;
  }

  _scheduleFlush(delayMs) {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    const wait = Math.max(0, Math.round(delayMs));
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flush().catch(() => {});
    }, wait);
    if (typeof this.flushTimer?.unref === 'function') {
      this.flushTimer.unref();
    }
  }

  async enqueue(event) {
    const cleanEvent = {
      ...event,
      metadata: {
        ...(event?.metadata && typeof event.metadata === 'object' ? event.metadata : {}),
        clientEventId: event?.metadata?.clientEventId || makeClientEventId(),
      },
    };

    const queueLen = await this._serialize(async () => {
      const q = await this._readQueue();
      q.push(cleanEvent);
      if (q.length > MAX_OUTBOX_SIZE) {
        q.splice(0, q.length - MAX_OUTBOX_SIZE);
      }
      await this._writeQueue(q);
      return q.length;
    });

    const now = Date.now();
    if (this.nextAttemptAt > now) {
      this._scheduleFlush(this.nextAttemptAt - now);
    } else if (queueLen >= 15) {
      this._scheduleFlush(0);
    } else {
      this._scheduleFlush(this.flushDelayMs);
    }

    return { queued: true, pendingCount: queueLen };
  }

  async flush({ ignoreBackoff = false } = {}) {
    if (this.flushing) {
      return { ok: true, busy: true };
    }
    const now = Date.now();
    if (!ignoreBackoff && this.nextAttemptAt > now) {
      this._scheduleFlush(this.nextAttemptAt - now);
      return { ok: false, deferred: true, retryInMs: this.nextAttemptAt - now };
    }

    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }

    this.flushing = true;
    let totalSent = 0;
    let batchesSent = 0;

    try {
      while (true) {
        const snapshot = await this._serialize(() => this._readQueue());
        if (snapshot.length === 0) {
          this.retryCount = 0;
          this.nextAttemptAt = 0;
          return { ok: true, sent: totalSent, batches: batchesSent, pending: 0 };
        }

        if (typeof this.isAuthenticatedFn === 'function') {
          const authed = await this.isAuthenticatedFn().catch(() => false);
          if (!authed) {
            return { ok: false, reason: 'UNAUTHENTICATED', sent: totalSent, pending: snapshot.length };
          }
        }

        const batch = snapshot.slice(0, MAX_BATCH_SIZE);
        const batchIds = new Set(batch.map((e) => e?.metadata?.clientEventId).filter(Boolean));
        let res;
        try {
          res = await this.sendBatchFn(batch);
        } catch (err) {
          res = { ok: false, retryable: true, error: err?.message || String(err) };
        }

        if (res?.ok) {
          await this._serialize(async () => {
            const current = await this._readQueue();
            let removed = 0;
            const remaining = current.filter((item) => {
              const id = item?.metadata?.clientEventId;
              if (id && batchIds.has(id)) {
                removed++;
                return false;
              }
              return true;
            });
            // Safety fallback if items lacked clientEventId
            if (removed === 0 && batch.length > 0) {
              remaining.splice(0, batch.length);
            }
            await this._writeQueue(remaining);
          });
          totalSent += batch.length;
          batchesSent++;
          this.retryCount = 0;
          this.nextAttemptAt = 0;
          continue;
        }

        // Permanent validation error (400 / 415): drop the rejected event(s) so queue doesn't deadlock forever
        if (res?.permanentError) {
          await this._serialize(async () => {
            const current = await this._readQueue();
            let remaining;
            // If batch had >1 events and server gave failing index, drop only that bad event; else drop batch
            if (typeof res.badIndex === 'number' && batch.length > 1 && res.badIndex >= 0 && res.badIndex < batch.length) {
              const badId = batch[res.badIndex]?.metadata?.clientEventId;
              if (badId) {
                remaining = current.filter((item) => item?.metadata?.clientEventId !== badId);
              } else {
                remaining = [...current];
                remaining.splice(res.badIndex, 1);
              }
            } else {
              let removed = 0;
              remaining = current.filter((item) => {
                const id = item?.metadata?.clientEventId;
                if (id && batchIds.has(id)) {
                  removed++;
                  return false;
                }
                return true;
              });
              // Safety fallback if legacy queued items lacked clientEventId (prevents infinite retry loop!)
              if (removed === 0 && batch.length > 0) {
                remaining.splice(0, batch.length);
              }
            }
            await this._writeQueue(remaining);
          });
          continue;
        }

        // Auth failure (401/403): preserve events in storage until doctor re-authenticates
        if (res?.authFailed) {
          return { ok: false, reason: 'AUTH_REQUIRED', sent: totalSent, pending: snapshot.length };
        }

        // Transient failure (network down / 5xx / 429): exponential backoff + reschedule
        this.retryCount++;
        const backoff = Math.min(
          this.maxBackoffMs,
          this.baseBackoffMs * Math.pow(2, Math.max(0, this.retryCount - 1))
        );
        this.nextAttemptAt = Date.now() + backoff;
        this._scheduleFlush(backoff);
        return {
          ok: false,
          retryable: true,
          retryCount: this.retryCount,
          retryInMs: backoff,
          sent: totalSent,
          pending: snapshot.length,
        };
      }
    } finally {
      this.flushing = false;
    }
  }

  cancelTimer() {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }
}
