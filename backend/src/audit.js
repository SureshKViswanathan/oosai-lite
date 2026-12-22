/**
 * Server-Side Audit Logging, Strict PHI-Free Metadata Hygiene & Tamper-Evident Hash Chain
 * - Enforces allow-listed, size-capped client metadata with zero clinical free text
 * - Caps batch ingestion size (MAX_AUDIT_BATCH_SIZE = 50)
 * - Maintains a SHA-256 hash chain (prev_hash -> row_hash) across audit_logs with retention anchor support
 * - Provides full chain verification for /api/v1/audit/verify and scripts/verify-audit.mjs
 */

import crypto from 'node:crypto';

export const MAX_AUDIT_BATCH_SIZE = 50;
export const MAX_AUDIT_METADATA_BYTES = 2048;
export const AUDIT_GENESIS_HASH = 'GENESIS';

const CLIENT_ALLOWED_EVENT_TYPES = new Set([
  'SESSION_STARTED',
  'SESSION_PAUSED',
  'SESSION_RESUMED',
  'SESSION_RESTARTED',
  'SESSION_STOPPED',
  'DICTATION_STARTED',
  'DICTATION_STOPPED',
  'TEXT_INSERTED',
  'PANEL_COPIED',
  'FORM_SCANNED',
  'VOICE_REMOVE_APPLIED',
  'FORM_AUTOFILLED',
  'FORM_UNDONE',
  'EXTENSION_EVENT',
  'STT_WARMUP',
]);

const FORBIDDEN_CLINICAL_KEYS = new Set([
  'appliedremovals',
  'transcript',
  'rawtranscript',
  'clinicaltext',
  'medications',
  'prescriptions',
  'diagnoses',
  'complaints',
  'allergies',
  'investigations',
  'patientname',
  'notes',
  'freetext',
  'drugname',
  'filename',
  'speech',
  'text',
  'body',
  'content',
  'dictation',
  'removed',
  'directive',
]);

const IDENT_RE = /^[a-z0-9_-]{1,48}$/i;
const ENGINE_RE = /^[a-z0-9._-]{1,48}$/i;
const CLIENT_ID_RE = /^[a-z0-9_-]{1,64}$/i;
const VISIT_REF_RE = /^[a-z0-9._:/-]{1,64}$/i;
const HOST_RE = /^[a-z0-9.:\[\]-]{1,128}$/i;
const ALLOWED_SOURCES = new Set(['mic', 'wav-import', 'hands-free', 'popup', 'hotkey', 'button', 'panel', 'extension-offscreen']);
const ALLOWED_MODES = new Set(['voice-typing', 'dictation-panel', 'smart-fill']);
const ALLOWED_TARGET_KINDS = new Set(['input', 'textarea', 'contenteditable', 'iframe-editor', 'panel', 'onehealth-form', 'clipboard', 'none']);

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
}

function validateStringArray(val, maxItems, re, fieldName) {
  if (!Array.isArray(val) || val.length > maxItems) {
    return { ok: false, error: `metadata.${fieldName} must be an array of at most ${maxItems} identifiers` };
  }
  const clean = [];
  for (const item of val) {
    if (typeof item !== 'string' || !re.test(item)) {
      return { ok: false, error: `metadata.${fieldName} contains invalid identifier` };
    }
    clean.push(item);
  }
  return { ok: true, value: clean };
}

function validateCountMap(val, maxEntries, fieldName) {
  if (!isPlainObject(val)) {
    return { ok: false, error: `metadata.${fieldName} must be a plain object mapping identifiers to counts` };
  }
  const entries = Object.entries(val);
  if (entries.length > maxEntries) {
    return { ok: false, error: `metadata.${fieldName} exceeds maximum ${maxEntries} entries` };
  }
  const clean = {};
  for (const [k, v] of entries) {
    if (!IDENT_RE.test(k)) {
      return { ok: false, error: `metadata.${fieldName} contains invalid key "${k}"` };
    }
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 10000) {
      return { ok: false, error: `metadata.${fieldName}.${k} must be a non-negative integer` };
    }
    clean[k] = v;
  }
  return { ok: true, value: clean };
}

/**
 * Strictly validates and sanitizes a client-submitted audit event.
 * Rejects clinical free text, unallowlisted metadata keys, oversized metadata, or malformed IDs.
 */
export function validateClientAuditEvent(raw) {
  if (!isPlainObject(raw)) {
    return { ok: false, code: 'INVALID_AUDIT_EVENT', error: 'Audit event must be a JSON object' };
  }

  const eventType = String(raw.eventType || 'EXTENSION_EVENT').trim().toUpperCase();
  if (!CLIENT_ALLOWED_EVENT_TYPES.has(eventType)) {
    return {
      ok: false,
      code: 'AUDIT_EVENT_TYPE_NOT_ALLOWED',
      error: `Audit eventType "${eventType}" is not permitted from client`,
    };
  }

  let emrHost = null;
  if (raw.emrHost !== undefined && raw.emrHost !== null && raw.emrHost !== '') {
    const h = String(raw.emrHost).trim();
    if (!HOST_RE.test(h)) {
      return { ok: false, code: 'INVALID_AUDIT_FIELD', error: 'emrHost must be a valid host[:port] identifier' };
    }
    emrHost = h;
  }

  let patientVisitRef = null;
  if (raw.patientVisitRef !== undefined && raw.patientVisitRef !== null && raw.patientVisitRef !== '') {
    const ref = String(raw.patientVisitRef).trim();
    if (!VISIT_REF_RE.test(ref)) {
      return {
        ok: false,
        code: 'INVALID_AUDIT_FIELD',
        error: 'patientVisitRef must be a short alphanumeric reference ID (no clinical prose)',
      };
    }
    patientVisitRef = ref;
  }

  const parseCount = (v, max = 100000) => {
    if (v === undefined || v === null || v === '') return 0;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0 || n > max) return null;
    return Math.round(n);
  };

  const filledCount = parseCount(raw.filledCount, 10000);
  const unmatchedCount = parseCount(raw.unmatchedCount, 10000);
  const removedCount = parseCount(raw.removedCount, 10000);
  const latencyMs = parseCount(raw.latencyMs, 3600000);
  if (filledCount === null || unmatchedCount === null || removedCount === null || latencyMs === null) {
    return { ok: false, code: 'INVALID_AUDIT_FIELD', error: 'Audit counts and latencyMs must be non-negative numbers' };
  }

  let cleanMeta = null;
  if (raw.metadata !== undefined && raw.metadata !== null) {
    if (!isPlainObject(raw.metadata)) {
      return { ok: false, code: 'INVALID_AUDIT_METADATA', error: 'Audit metadata must be a plain JSON object' };
    }
    const rawMetaJson = JSON.stringify(raw.metadata);
    if (Buffer.byteLength(rawMetaJson, 'utf8') > MAX_AUDIT_METADATA_BYTES) {
      return {
        ok: false,
        code: 'AUDIT_METADATA_TOO_LARGE',
        error: `Audit metadata exceeds ${MAX_AUDIT_METADATA_BYTES}-byte maximum`,
      };
    }

    cleanMeta = {};
    for (const [key, val] of Object.entries(raw.metadata)) {
      const kNorm = key.toLowerCase().replace(/[^a-z0-9]/g, '');
      if (FORBIDDEN_CLINICAL_KEYS.has(kNorm)) {
        return {
          ok: false,
          code: 'CLINICAL_TEXT_FORBIDDEN_IN_AUDIT',
          error: `Clinical/PHI field "${key}" is strictly forbidden in audit metadata`,
        };
      }

      if (val === undefined || val === null) continue;

      switch (key) {
        case 'source': {
          if (typeof val !== 'string' || !ALLOWED_SOURCES.has(val)) {
            return { ok: false, code: 'INVALID_AUDIT_METADATA', error: 'metadata.source must be an allowed capture source' };
          }
          cleanMeta.source = val;
          break;
        }
        case 'variant': {
          if (typeof val !== 'string' || !IDENT_RE.test(val)) {
            return { ok: false, code: 'INVALID_AUDIT_METADATA', error: 'metadata.variant must be a valid form variant identifier' };
          }
          cleanMeta.variant = val;
          break;
        }
        case 'sections': {
          const check = validateStringArray(val, 30, IDENT_RE, 'sections');
          if (!check.ok) return { ok: false, code: 'INVALID_AUDIT_METADATA', error: check.error };
          cleanMeta.sections = check.value;
          break;
        }
        case 'skippedSections': {
          const check = validateStringArray(val, 30, IDENT_RE, 'skippedSections');
          if (!check.ok) return { ok: false, code: 'INVALID_AUDIT_METADATA', error: check.error };
          cleanMeta.skippedSections = check.value;
          break;
        }
        case 'filledBreakdown': {
          const check = validateCountMap(val, 30, 'filledBreakdown');
          if (!check.ok) return { ok: false, code: 'INVALID_AUDIT_METADATA', error: check.error };
          cleanMeta.filledBreakdown = check.value;
          break;
        }
        case 'removedCategories': {
          const check = validateCountMap(val, 20, 'removedCategories');
          if (!check.ok) return { ok: false, code: 'INVALID_AUDIT_METADATA', error: check.error };
          cleanMeta.removedCategories = check.value;
          break;
        }
        case 'sttEngine': {
          if (typeof val !== 'string' || !ENGINE_RE.test(val)) {
            return { ok: false, code: 'INVALID_AUDIT_METADATA', error: 'metadata.sttEngine must be a valid engine identifier' };
          }
          cleanMeta.sttEngine = val;
          break;
        }
        case 'vadEngine': {
          if (typeof val !== 'string' || !ENGINE_RE.test(val)) {
            return { ok: false, code: 'INVALID_AUDIT_METADATA', error: 'metadata.vadEngine must be a valid VAD identifier' };
          }
          cleanMeta.vadEngine = val;
          break;
        }
        case 'audioDurationSec': {
          if (typeof val !== 'number' || !Number.isFinite(val) || val < 0 || val > 86400) {
            return { ok: false, code: 'INVALID_AUDIT_METADATA', error: 'metadata.audioDurationSec must be a valid non-negative duration' };
          }
          cleanMeta.audioDurationSec = +val.toFixed(2);
          break;
        }
        case 'undoneCount':
        case 'progressiveSegments':
        case 'idx': {
          if (typeof val !== 'number' || !Number.isInteger(val) || val < 0 || val > 100000) {
            return { ok: false, code: 'INVALID_AUDIT_METADATA', error: `metadata.${key} must be a non-negative integer` };
          }
          cleanMeta[key] = val;
          break;
        }
        case 'sttThreads': {
          if (typeof val !== 'number' || !Number.isInteger(val) || val < 1 || val > 32) {
            return { ok: false, code: 'INVALID_AUDIT_METADATA', error: 'metadata.sttThreads must be an integer between 1 and 32' };
          }
          cleanMeta.sttThreads = val;
          break;
        }
        case 'clientEventId': {
          if (typeof val !== 'string' || !CLIENT_ID_RE.test(val)) {
            return { ok: false, code: 'INVALID_AUDIT_METADATA', error: 'metadata.clientEventId must be a valid short ID' };
          }
          cleanMeta.clientEventId = val;
          break;
        }
        case 'mode': {
          if (typeof val !== 'string' || !ALLOWED_MODES.has(val)) {
            return { ok: false, code: 'INVALID_AUDIT_METADATA', error: 'metadata.mode must be an allowed dictation mode' };
          }
          cleanMeta.mode = val;
          break;
        }
        case 'targetKind': {
          if (typeof val !== 'string' || !ALLOWED_TARGET_KINDS.has(val)) {
            return { ok: false, code: 'INVALID_AUDIT_METADATA', error: 'metadata.targetKind must be an allowed field kind' };
          }
          cleanMeta.targetKind = val;
          break;
        }
        case 'model': {
          if (typeof val !== 'string' || !ENGINE_RE.test(val)) {
            return { ok: false, code: 'INVALID_AUDIT_METADATA', error: 'metadata.model must be a valid model identifier' };
          }
          cleanMeta.model = val;
          break;
        }
        case 'insertedChars':
        case 'durationMs': {
          if (typeof val !== 'number' || !Number.isInteger(val) || val < 0 || val > 86_400_000) {
            return { ok: false, code: 'INVALID_AUDIT_METADATA', error: `metadata.${key} must be a non-negative integer` };
          }
          cleanMeta[key] = val;
          break;
        }
        case 'commandCount':
        case 'correctionCount':
        case 'suggestionCount': {
          if (typeof val !== 'number' || !Number.isInteger(val) || val < 0 || val > 10000) {
            return { ok: false, code: 'INVALID_AUDIT_METADATA', error: `metadata.${key} must be a non-negative integer` };
          }
          cleanMeta[key] = val;
          break;
        }
        case 'specialtyPack':
        case 'termMode': {
          if (typeof val !== 'string' || !IDENT_RE.test(val)) {
            return { ok: false, code: 'INVALID_AUDIT_METADATA', error: `metadata.${key} must be a valid short identifier` };
          }
          cleanMeta[key] = val;
          break;
        }
        case 'extractedEntityCount':
        case 'negatedEntityCount': {
          if (typeof val !== 'number' || !Number.isInteger(val) || val < 0 || val > 10000) {
            return {
              ok: false,
              code: 'INVALID_AUDIT_METADATA',
              error: `metadata.${key} must be an integer between 0 and 10000`,
            };
          }
          cleanMeta[key] = val;
          break;
        }
        case 'modelProfile': {
          if (typeof val !== 'string' || !IDENT_RE.test(val)) {
            return {
              ok: false,
              code: 'INVALID_AUDIT_METADATA',
              error: 'metadata.modelProfile must be a valid short identifier',
            };
          }
          cleanMeta.modelProfile = val;
          break;
        }
        case 'runtimeBackend': {
          if (val !== 'webgpu' && val !== 'wasm') {
            return {
              ok: false,
              code: 'INVALID_AUDIT_METADATA',
              error: 'metadata.runtimeBackend must be "webgpu" or "wasm"',
            };
          }
          cleanMeta.runtimeBackend = val;
          break;
        }
        case 'nerEngine': {
          if (typeof val !== 'string' || !ENGINE_RE.test(val)) {
            return {
              ok: false,
              code: 'INVALID_AUDIT_METADATA',
              error: 'metadata.nerEngine must be a valid engine identifier',
            };
          }
          cleanMeta.nerEngine = val;
          break;
        }
        default:
          return {
            ok: false,
            code: 'AUDIT_METADATA_KEY_NOT_ALLOWED',
            error: `Audit metadata key "${key}" is not on the strict allow-list`,
          };
      }
    }

    if (Object.keys(cleanMeta).length === 0) {
      cleanMeta = null;
    } else if (Buffer.byteLength(JSON.stringify(cleanMeta), 'utf8') > MAX_AUDIT_METADATA_BYTES) {
      return {
        ok: false,
        code: 'AUDIT_METADATA_TOO_LARGE',
        error: `Audit metadata exceeds ${MAX_AUDIT_METADATA_BYTES}-byte maximum`,
      };
    }
  }

  return {
    ok: true,
    event: {
      eventType,
      emrHost,
      patientVisitRef,
      filledCount,
      unmatchedCount,
      removedCount,
      latencyMs,
      metadata: cleanMeta,
    },
  };
}

export function formatUtcTimestamp(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
}

/**
 * Normalizes legacy SQLite UTC strings ("YYYY-MM-DD HH:MM:SS") and ISO-8601 strings
 * into unambiguous UTC ISO-8601 with trailing "Z" at read/API emit time without
 * ever mutating hashed DB columns of existing rows.
 */
export function normalizeUtcTimestamp(ts) {
  if (ts === null || ts === undefined) return null;
  const s = String(ts).trim();
  if (!s) return null;
  // Legacy SQLite datetime('now') format without zone marker: "2026-12-18 09:53:27" or ".123"
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(s)) {
    return `${s.replace(' ', 'T')}Z`;
  }
  // ISO string without trailing zone marker: treat as UTC
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(s)) {
    return `${s}Z`;
  }
  // Already has Z
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/i.test(s)) {
    return s.endsWith('z') ? `${s.slice(0, -1)}Z` : s;
  }
  // Explicit timezone offset -> normalize to UTC Z
  const ms = Date.parse(s);
  if (Number.isFinite(ms)) {
    return new Date(ms).toISOString();
  }
  return s;
}

export function computeAuditRowHash(prevHash, row) {
  const canonical = JSON.stringify([
    String(prevHash || AUDIT_GENESIS_HASH),
    row.event_type ?? 'UNKNOWN',
    row.user_id ?? null,
    row.username ?? null,
    row.doctor_name ?? null,
    row.device_id ?? null,
    row.workstation_name ?? null,
    row.browser_family ?? null,
    row.browser_version ?? null,
    row.extension_version ?? null,
    row.emr_host ?? null,
    row.patient_visit_ref ?? null,
    Number(row.filled_count || 0),
    Number(row.unmatched_count || 0),
    Number(row.removed_count || 0),
    Number(row.latency_ms || 0),
    row.metadata_json ?? null,
    row.ip_address ?? null,
    row.created_at ?? '',
  ]);
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

function getChainAnchorHash(db) {
  try {
    const row = db.prepare('SELECT anchor_hash FROM audit_chain_state WHERE id = 1').get();
    if (row?.anchor_hash) return row.anchor_hash;
  } catch {
    // Table may not exist yet during early init
  }
  return AUDIT_GENESIS_HASH;
}

function readChainState(db) {
  const cols = new Set(
    db
      .prepare('PRAGMA table_info(audit_chain_state)')
      .all()
      .map((c) => c.name)
  );
  const hasCheckpointCols =
    cols.has('verified_last_id') &&
    cols.has('verified_last_hash') &&
    cols.has('verified_row_count') &&
    cols.has('verified_at') &&
    cols.has('verified_anchor_after_id') &&
    cols.has('verified_anchor_hash');

  if (!hasCheckpointCols) {
    const row = db.prepare('SELECT anchor_after_id, anchor_hash FROM audit_chain_state WHERE id = 1').get();
    return {
      hasCheckpointCols: false,
      anchorAfterId: Number(row?.anchor_after_id ?? 0),
      anchorHash: row?.anchor_hash || AUDIT_GENESIS_HASH,
      verifiedLastId: 0,
      verifiedLastHash: AUDIT_GENESIS_HASH,
      verifiedRowCount: 0,
      verifiedAt: null,
      verifiedAnchorAfterId: 0,
      verifiedAnchorHash: AUDIT_GENESIS_HASH,
      hasActiveCheckpoint: false,
      checkpointAnchorMatches: false,
    };
  }

  const row = db
    .prepare(
      `SELECT anchor_after_id, anchor_hash, verified_last_id, verified_last_hash,
              verified_row_count, verified_at, verified_anchor_after_id, verified_anchor_hash
       FROM audit_chain_state WHERE id = 1`
    )
    .get();

  const anchorAfterId = Number(row?.anchor_after_id ?? 0);
  const anchorHash = row?.anchor_hash || AUDIT_GENESIS_HASH;
  const verifiedLastId = Number(row?.verified_last_id ?? 0);
  const verifiedLastHash = row?.verified_last_hash || AUDIT_GENESIS_HASH;
  const verifiedRowCount = Number(row?.verified_row_count ?? 0);
  const verifiedAt = row?.verified_at ? normalizeUtcTimestamp(row.verified_at) : null;
  const verifiedAnchorAfterId = Number(row?.verified_anchor_after_id ?? 0);
  const verifiedAnchorHash = row?.verified_anchor_hash || AUDIT_GENESIS_HASH;

  const checkpointAnchorMatches =
    verifiedAnchorAfterId === anchorAfterId && verifiedAnchorHash === anchorHash;
  const hasActiveCheckpoint = Boolean(verifiedAt && checkpointAnchorMatches);

  return {
    hasCheckpointCols: true,
    anchorAfterId,
    anchorHash,
    verifiedLastId,
    verifiedLastHash,
    verifiedRowCount,
    verifiedAt,
    verifiedAnchorAfterId,
    verifiedAnchorHash,
    hasActiveCheckpoint,
    checkpointAnchorMatches,
  };
}

function withReadSnapshot(db, fn) {
  const startedTx = !db.isTransaction;
  if (startedTx) db.exec('BEGIN DEFERRED');
  try {
    const result = fn();
    if (startedTx) db.exec('COMMIT');
    return result;
  } catch (err) {
    if (startedTx) {
      try { db.exec('ROLLBACK'); } catch {}
    }
    throw err;
  }
}

function persistChainCheckpoint(
  db,
  { anchorAfterId, anchorHash, verifiedLastId, verifiedLastHash, verifiedRowCount, verifiedAt, allowSameId = false }
) {
  const useImmediate = !db.isTransaction;
  db.exec(useImmediate ? 'BEGIN IMMEDIATE' : 'SAVEPOINT audit_cp_write');
  try {
    // Monotonic guard: NEVER overwrite a newer checkpoint backwards if another verifier raced ahead!
    db.prepare(
      `UPDATE audit_chain_state
       SET verified_last_id = ?,
           verified_last_hash = ?,
           verified_row_count = ?,
           verified_at = ?,
           verified_anchor_after_id = ?,
           verified_anchor_hash = ?,
           updated_at = ?
       WHERE id = 1
         AND anchor_after_id = ?
         AND anchor_hash = ?
         AND (
           verified_at IS NULL
           OR verified_anchor_after_id != anchor_after_id
           OR verified_anchor_hash != anchor_hash
           OR verified_last_id < ?
           OR (? = 1 AND verified_last_id = ?)
         )`
    ).run(
      verifiedLastId,
      verifiedLastHash,
      verifiedRowCount,
      verifiedAt,
      anchorAfterId,
      anchorHash,
      verifiedAt,
      anchorAfterId,
      anchorHash,
      verifiedLastId,
      allowSameId ? 1 : 0,
      verifiedLastId
    );
    db.exec(useImmediate ? 'COMMIT' : 'RELEASE SAVEPOINT audit_cp_write');
  } catch (err) {
    try {
      if (useImmediate) {
        db.exec('ROLLBACK');
      } else {
        db.exec('ROLLBACK TO SAVEPOINT audit_cp_write');
        db.exec('RELEASE SAVEPOINT audit_cp_write');
      }
    } catch {}
    throw err;
  }
}

export function writeAuditEvent(db, evt) {
  const metadataJson = evt.metadata ? JSON.stringify(evt.metadata) : null;
  if (metadataJson && Buffer.byteLength(metadataJson, 'utf8') > MAX_AUDIT_METADATA_BYTES * 2) {
    throw new Error('Server audit metadata exceeds safety cap');
  }

  const createdAt = evt.createdAt || formatUtcTimestamp();
  const rowData = {
    event_type: evt.eventType || 'UNKNOWN',
    user_id: evt.userId ?? null,
    username: evt.username ?? null,
    doctor_name: evt.doctorName ?? null,
    device_id: evt.deviceId ?? null,
    workstation_name: evt.workstationName ?? null,
    browser_family: evt.browserFamily ?? null,
    browser_version: evt.browserVersion ?? null,
    extension_version: evt.extensionVersion ?? null,
    emr_host: evt.emrHost ?? null,
    patient_visit_ref: evt.patientVisitRef ?? null,
    filled_count: Number(evt.filledCount || 0),
    unmatched_count: Number(evt.unmatchedCount || 0),
    removed_count: Number(evt.removedCount || 0),
    latency_ms: Number(evt.latencyMs || 0),
    metadata_json: metadataJson,
    ip_address: evt.ipAddress ?? null,
    created_at: createdAt,
  };

  // Acquire an IMMEDIATE write lock when not already inside a caller transaction so concurrent
  // processes (e.g. backend server + manage-users CLI) serialize cleanly via busy_timeout instead
  // of failing on SQLite WAL deferred read-to-write lock upgrades!
  const useImmediateTx = !db.isTransaction;
  db.exec(useImmediateTx ? 'BEGIN IMMEDIATE' : 'SAVEPOINT audit_chain_write');
  try {
    const lastRow = db.prepare('SELECT row_hash FROM audit_logs ORDER BY id DESC LIMIT 1').get();
    const prevHash = lastRow?.row_hash || getChainAnchorHash(db);
    const rowHash = computeAuditRowHash(prevHash, rowData);

    const stmt = db.prepare(`
      INSERT INTO audit_logs (
        event_type, user_id, username, doctor_name, device_id, workstation_name,
        browser_family, browser_version, extension_version, emr_host,
        patient_visit_ref, filled_count, unmatched_count, removed_count,
        latency_ms, metadata_json, ip_address, created_at, prev_hash, row_hash
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const info = stmt.run(
      rowData.event_type,
      rowData.user_id,
      rowData.username,
      rowData.doctor_name,
      rowData.device_id,
      rowData.workstation_name,
      rowData.browser_family,
      rowData.browser_version,
      rowData.extension_version,
      rowData.emr_host,
      rowData.patient_visit_ref,
      rowData.filled_count,
      rowData.unmatched_count,
      rowData.removed_count,
      rowData.latency_ms,
      rowData.metadata_json,
      rowData.ip_address,
      rowData.created_at,
      prevHash,
      rowHash
    );
    db.exec(useImmediateTx ? 'COMMIT' : 'RELEASE SAVEPOINT audit_chain_write');
    return { id: Number(info.lastInsertRowid), prevHash, rowHash };
  } catch (err) {
    try {
      if (useImmediateTx) {
        db.exec('ROLLBACK');
      } else {
        db.exec('ROLLBACK TO SAVEPOINT audit_chain_write');
        db.exec('RELEASE SAVEPOINT audit_chain_write');
      }
    } catch {}
    throw err;
  }
}

/**
 * Full verification of the tamper-evident SHA-256 hash chain across all retained audit_logs rows.
 * Also detects tail truncation relative to a persisted verified checkpoint (if present).
 * Safe on read-only DB connections when updateCheckpoint is false (default).
 */
export function verifyAuditChain(db, { updateCheckpoint = false } = {}) {
  const scanResult = withReadSnapshot(db, () => {
    const state = readChainState(db);
    const { anchorAfterId, anchorHash } = state;

    const stmt = db.prepare('SELECT * FROM audit_logs ORDER BY id ASC');
    let expectedPrev = anchorHash;
    let checkedCount = 0;
    let firstId = null;
    let lastId = null;
    let latestHash = anchorHash;
    let seenCheckpointHash = null;

    for (const r of stmt.iterate()) {
      if (firstId === null) firstId = r.id;
      lastId = r.id;
      checkedCount++;

      if (r.id <= anchorAfterId) {
        return {
          done: true,
          result: {
            valid: false,
            mode: 'full',
            checkedCount,
            newlyVerifiedCount: checkedCount,
            checkpointId: state.verifiedLastId,
            firstId,
            lastId,
            anchorAfterId,
            anchorHash,
            latestHash,
            verifiedAt: state.verifiedAt,
            brokenAtId: r.id,
            reason: 'ROW_ID_BEFORE_ANCHOR',
          },
        };
      }
      if (!r.prev_hash || !r.row_hash) {
        return {
          done: true,
          result: {
            valid: false,
            mode: 'full',
            checkedCount,
            newlyVerifiedCount: checkedCount,
            checkpointId: state.verifiedLastId,
            firstId,
            lastId,
            anchorAfterId,
            anchorHash,
            latestHash,
            verifiedAt: state.verifiedAt,
            brokenAtId: r.id,
            reason: 'MISSING_HASH_COLUMNS',
          },
        };
      }
      if (r.prev_hash !== expectedPrev) {
        return {
          done: true,
          result: {
            valid: false,
            mode: 'full',
            checkedCount,
            newlyVerifiedCount: checkedCount,
            checkpointId: state.verifiedLastId,
            firstId,
            lastId,
            anchorAfterId,
            anchorHash,
            latestHash,
            verifiedAt: state.verifiedAt,
            brokenAtId: r.id,
            reason: 'PREV_HASH_MISMATCH',
          },
        };
      }
      const recomputed = computeAuditRowHash(r.prev_hash, r);
      if (r.row_hash !== recomputed) {
        return {
          done: true,
          result: {
            valid: false,
            mode: 'full',
            checkedCount,
            newlyVerifiedCount: checkedCount,
            checkpointId: state.verifiedLastId,
            firstId,
            lastId,
            anchorAfterId,
            anchorHash,
            latestHash,
            verifiedAt: state.verifiedAt,
            brokenAtId: r.id,
            reason: 'ROW_HASH_TAMPERED',
          },
        };
      }

      if (state.hasActiveCheckpoint && r.id === state.verifiedLastId) {
        seenCheckpointHash = r.row_hash;
      }

      expectedPrev = r.row_hash;
      latestHash = r.row_hash;
    }

    // Detect tail truncation or checkpoint replacement even if the remaining prefix is internally consistent!
    if (state.hasActiveCheckpoint && state.verifiedLastId > anchorAfterId) {
      if ((lastId ?? 0) < state.verifiedLastId || seenCheckpointHash === null) {
        return {
          done: true,
          result: {
            valid: false,
            mode: 'full',
            checkedCount,
            newlyVerifiedCount: checkedCount,
            checkpointId: state.verifiedLastId,
            firstId,
            lastId,
            anchorAfterId,
            anchorHash,
            latestHash,
            verifiedAt: state.verifiedAt,
            brokenAtId: state.verifiedLastId,
            reason: 'CHECKPOINT_TAIL_TRUNCATED',
          },
        };
      }
      if (seenCheckpointHash !== state.verifiedLastHash) {
        return {
          done: true,
          result: {
            valid: false,
            mode: 'full',
            checkedCount,
            newlyVerifiedCount: checkedCount,
            checkpointId: state.verifiedLastId,
            firstId,
            lastId,
            anchorAfterId,
            anchorHash,
            latestHash,
            verifiedAt: state.verifiedAt,
            brokenAtId: state.verifiedLastId,
            reason: 'CHECKPOINT_HASH_MISMATCH',
          },
        };
      }
    }

    return {
      done: false,
      state,
      checkedCount,
      firstId,
      lastId,
      anchorAfterId,
      anchorHash,
      latestHash,
    };
  });

  if (scanResult.done) return scanResult.result;

  const { state, checkedCount, firstId, lastId, anchorAfterId, anchorHash, latestHash } = scanResult;
  const verifiedAt = formatUtcTimestamp();
  const nextCheckpointId = lastId ?? anchorAfterId;
  if (updateCheckpoint && state.hasCheckpointCols) {
    persistChainCheckpoint(db, {
      anchorAfterId,
      anchorHash,
      verifiedLastId: nextCheckpointId,
      verifiedLastHash: latestHash,
      verifiedRowCount: checkedCount,
      verifiedAt,
      allowSameId: true,
    });
  }

  return {
    valid: true,
    mode: 'full',
    checkedCount,
    newlyVerifiedCount: checkedCount,
    checkpointId: nextCheckpointId,
    firstId,
    lastId,
    anchorAfterId,
    anchorHash,
    latestHash,
    verifiedAt: updateCheckpoint ? verifiedAt : state.verifiedAt || verifiedAt,
    brokenAtId: null,
    reason: null,
  };
}

/**
 * Incremental audit-chain verification using the persisted checkpoint in audit_chain_state.
 * - On first run (or if anchor changed unexpectedly), performs a full verification and persists checkpoint.
 * - On subsequent refreshes, verifies the checkpoint row itself + prefix row count + ONLY newly added rows
 *   (id > verified_last_id) inside a WAL read snapshot so concurrent housekeeping can never race it,
 *   detecting tail truncation, checkpoint mutation, mid-table deletion, or tail tampering
 *   in O(new rows) time even on tables with 100,000+ rows!
 */
export function verifyAuditChainIncremental(db) {
  const incScan = withReadSnapshot(db, () => {
    const state = readChainState(db);
    if (!state.hasCheckpointCols || !state.hasActiveCheckpoint) {
      return { needsFull: true, hasCheckpointCols: state.hasCheckpointCols };
    }

    const {
      anchorAfterId,
      anchorHash,
      verifiedLastId: cpId,
      verifiedLastHash: cpHash,
      verifiedRowCount: cpCount,
      verifiedAt: prevVerifiedAt,
    } = state;

    const firstRow = db.prepare('SELECT MIN(id) AS firstId FROM audit_logs').get();
    const firstId = firstRow?.firstId ?? null;

    // Reject any stray rows at or before retention anchor
    const beforeAnchor = db.prepare('SELECT id FROM audit_logs WHERE id <= ? LIMIT 1').get(anchorAfterId);
    if (beforeAnchor) {
      return {
        done: true,
        result: {
          valid: false,
          mode: 'incremental',
          checkedCount: cpCount,
          newlyVerifiedCount: 0,
          checkpointId: cpId,
          firstId,
          lastId: cpId,
          anchorAfterId,
          anchorHash,
          latestHash: cpHash,
          verifiedAt: prevVerifiedAt,
          brokenAtId: beforeAnchor.id,
          reason: 'ROW_ID_BEFORE_ANCHOR',
        },
      };
    }

    // Verify checkpoint row still exists & matches persisted hash (detects tail truncation & checkpoint tampering!)
    if (cpId > anchorAfterId) {
      const cpRow = db.prepare('SELECT * FROM audit_logs WHERE id = ?').get(cpId);
      if (!cpRow) {
        return {
          done: true,
          result: {
            valid: false,
            mode: 'incremental',
            checkedCount: 0,
            newlyVerifiedCount: 0,
            checkpointId: cpId,
            firstId,
            lastId: null,
            anchorAfterId,
            anchorHash,
            latestHash: cpHash,
            verifiedAt: prevVerifiedAt,
            brokenAtId: cpId,
            reason: 'CHECKPOINT_TAIL_TRUNCATED',
          },
        };
      }
      if (!cpRow.prev_hash || !cpRow.row_hash) {
        return {
          done: true,
          result: {
            valid: false,
            mode: 'incremental',
            checkedCount: 0,
            newlyVerifiedCount: 0,
            checkpointId: cpId,
            firstId,
            lastId: cpId,
            anchorAfterId,
            anchorHash,
            latestHash: cpHash,
            verifiedAt: prevVerifiedAt,
            brokenAtId: cpId,
            reason: 'MISSING_HASH_COLUMNS',
          },
        };
      }
      if (cpRow.row_hash !== cpHash) {
        return {
          done: true,
          result: {
            valid: false,
            mode: 'incremental',
            checkedCount: 0,
            newlyVerifiedCount: 0,
            checkpointId: cpId,
            firstId,
            lastId: cpId,
            anchorAfterId,
            anchorHash,
            latestHash: cpHash,
            verifiedAt: prevVerifiedAt,
            brokenAtId: cpId,
            reason: 'CHECKPOINT_HASH_MISMATCH',
          },
        };
      }
      if (computeAuditRowHash(cpRow.prev_hash, cpRow) !== cpRow.row_hash) {
        return {
          done: true,
          result: {
            valid: false,
            mode: 'incremental',
            checkedCount: 0,
            newlyVerifiedCount: 0,
            checkpointId: cpId,
            firstId,
            lastId: cpId,
            anchorAfterId,
            anchorHash,
            latestHash: cpHash,
            verifiedAt: prevVerifiedAt,
            brokenAtId: cpId,
            reason: 'ROW_HASH_TAMPERED',
          },
        };
      }

      // Fast PK index count check catches mid-prefix row deletions before the checkpoint
      const prefixCount = db.prepare('SELECT COUNT(*) AS c FROM audit_logs WHERE id <= ?').get(cpId).c;
      if (prefixCount !== cpCount) {
        return {
          done: true,
          result: {
            valid: false,
            mode: 'incremental',
            checkedCount: prefixCount,
            newlyVerifiedCount: 0,
            checkpointId: cpId,
            firstId,
            lastId: cpId,
            anchorAfterId,
            anchorHash,
            latestHash: cpHash,
            verifiedAt: prevVerifiedAt,
            brokenAtId: cpId,
            reason: 'ROW_COUNT_MISMATCH_BEFORE_CHECKPOINT',
          },
        };
      }
    } else if (cpHash !== anchorHash) {
      return {
        done: true,
        result: {
          valid: false,
          mode: 'incremental',
          checkedCount: 0,
          newlyVerifiedCount: 0,
          checkpointId: cpId,
          firstId,
          lastId: null,
          anchorAfterId,
          anchorHash,
          latestHash: cpHash,
          verifiedAt: prevVerifiedAt,
          brokenAtId: cpId,
          reason: 'CHECKPOINT_HASH_MISMATCH',
        },
      };
    }

    // Verify ONLY newly appended rows after cpId
    const stmt = db.prepare('SELECT * FROM audit_logs WHERE id > ? ORDER BY id ASC');
    let expectedPrev = cpHash;
    let newChecked = 0;
    let lastId = cpId > anchorAfterId ? cpId : null;
    let latestHash = cpHash;

    for (const r of stmt.iterate(cpId)) {
      lastId = r.id;
      newChecked++;

      if (!r.prev_hash || !r.row_hash) {
        return {
          done: true,
          result: {
            valid: false,
            mode: 'incremental',
            checkedCount: cpCount + newChecked,
            newlyVerifiedCount: newChecked,
            checkpointId: cpId,
            firstId,
            lastId,
            anchorAfterId,
            anchorHash,
            latestHash,
            verifiedAt: prevVerifiedAt,
            brokenAtId: r.id,
            reason: 'MISSING_HASH_COLUMNS',
          },
        };
      }
      if (r.prev_hash !== expectedPrev) {
        return {
          done: true,
          result: {
            valid: false,
            mode: 'incremental',
            checkedCount: cpCount + newChecked,
            newlyVerifiedCount: newChecked,
            checkpointId: cpId,
            firstId,
            lastId,
            anchorAfterId,
            anchorHash,
            latestHash,
            verifiedAt: prevVerifiedAt,
            brokenAtId: r.id,
            reason: 'PREV_HASH_MISMATCH',
          },
        };
      }
      const recomputed = computeAuditRowHash(r.prev_hash, r);
      if (r.row_hash !== recomputed) {
        return {
          done: true,
          result: {
            valid: false,
            mode: 'incremental',
            checkedCount: cpCount + newChecked,
            newlyVerifiedCount: newChecked,
            checkpointId: cpId,
            firstId,
            lastId,
            anchorAfterId,
            anchorHash,
            latestHash,
            verifiedAt: prevVerifiedAt,
            brokenAtId: r.id,
            reason: 'ROW_HASH_TAMPERED',
          },
        };
      }

      expectedPrev = r.row_hash;
      latestHash = r.row_hash;
    }

    return {
      done: false,
      anchorAfterId,
      anchorHash,
      cpCount,
      prevVerifiedAt,
      firstId,
      lastId,
      latestHash,
      newChecked,
    };
  });

  if (incScan.needsFull) {
    return verifyAuditChain(db, { updateCheckpoint: incScan.hasCheckpointCols });
  }
  if (incScan.done) return incScan.result;

  const { anchorAfterId, anchorHash, cpCount, prevVerifiedAt, firstId, lastId, latestHash, newChecked } = incScan;
  const totalVerified = cpCount + newChecked;
  const nextCheckpointId = lastId ?? anchorAfterId;
  const verifiedAt = newChecked > 0 ? formatUtcTimestamp() : prevVerifiedAt;

  if (newChecked > 0) {
    persistChainCheckpoint(db, {
      anchorAfterId,
      anchorHash,
      verifiedLastId: nextCheckpointId,
      verifiedLastHash: latestHash,
      verifiedRowCount: totalVerified,
      verifiedAt,
      allowSameId: false,
    });
  }

  return {
    valid: true,
    mode: 'incremental',
    checkedCount: totalVerified,
    newlyVerifiedCount: newChecked,
    checkpointId: nextCheckpointId,
    firstId,
    lastId,
    anchorAfterId,
    anchorHash,
    latestHash,
    verifiedAt,
    brokenAtId: null,
    reason: null,
  };
}

function parseFilterDateToEpochSec(raw, isEnd = false) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return { ok: true, value: null };
  const s = String(raw).trim();
  // Pure date YYYY-MM-DD
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const iso = isEnd ? `${s}T23:59:59.999Z` : `${s}T00:00:00.000Z`;
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return { ok: false, error: `Invalid date "${s}"` };
    return { ok: true, value: ms / 1000 };
  }
  const normalized = normalizeUtcTimestamp(s);
  const ms = Date.parse(normalized || s);
  if (!Number.isFinite(ms)) {
    return { ok: false, error: `Invalid timestamp "${s}" (expected ISO-8601 date/time)` };
  }
  return { ok: true, value: ms / 1000 };
}

function mapAuditRowForOutput(r) {
  const metadata = r.metadata_json ? safeParseJson(r.metadata_json) : null;
  return {
    ...r,
    created_at: normalizeUtcTimestamp(r.created_at),
    metadata,
    reason: metadata && typeof metadata.reason === 'string' ? metadata.reason : null,
  };
}

export function queryAuditLogsPage(db, filters = {}) {
  const baseWhere = [];
  const baseParams = [];

  if (filters.username) {
    baseWhere.push('username = ?');
    baseParams.push(String(filters.username).trim());
  }
  if (filters.deviceId) {
    baseWhere.push('device_id = ?');
    baseParams.push(String(filters.deviceId).trim());
  }
  if (filters.workstation) {
    baseWhere.push('LOWER(workstation_name) = LOWER(?)');
    baseParams.push(String(filters.workstation).trim());
  }
  if (filters.browserFamily) {
    baseWhere.push('LOWER(browser_family) = LOWER(?)');
    baseParams.push(String(filters.browserFamily).trim());
  }
  if (filters.eventType) {
    const types = String(filters.eventType)
      .split(',')
      .map((t) => t.trim().toUpperCase())
      .filter(Boolean)
      .slice(0, 20);
    if (types.length === 1) {
      baseWhere.push('event_type = ?');
      baseParams.push(types[0]);
    } else if (types.length > 1) {
      baseWhere.push(`event_type IN (${types.map(() => '?').join(', ')})`);
      baseParams.push(...types);
    }
  }

  const fromParsed = parseFilterDateToEpochSec(filters.from, false);
  if (!fromParsed.ok) {
    return { ok: false, status: 400, code: 'INVALID_DATE_RANGE', error: fromParsed.error };
  }
  const toParsed = parseFilterDateToEpochSec(filters.to, true);
  if (!toParsed.ok) {
    return { ok: false, status: 400, code: 'INVALID_DATE_RANGE', error: toParsed.error };
  }
  if (fromParsed.value !== null && toParsed.value !== null && fromParsed.value > toParsed.value) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_DATE_RANGE',
      error: '"from" timestamp must not be later than "to" timestamp',
    };
  }
  if (fromParsed.value !== null) {
    baseWhere.push("unixepoch(created_at, 'subsec') >= ?");
    baseParams.push(fromParsed.value);
  }
  if (toParsed.value !== null) {
    baseWhere.push("unixepoch(created_at, 'subsec') <= ?");
    baseParams.push(toParsed.value);
  }

  const pageWhere = [...baseWhere];
  const pageParams = [...baseParams];

  if (filters.beforeId !== undefined && filters.beforeId !== null && String(filters.beforeId).trim() !== '') {
    const bid = Number(filters.beforeId);
    if (!Number.isInteger(bid) || bid < 1) {
      return { ok: false, status: 400, code: 'INVALID_CURSOR', error: 'beforeId must be a positive integer' };
    }
    pageWhere.push('id < ?');
    pageParams.push(bid);
  }

  const maxLimit = Number(filters.maxLimit || 500);
  const rawLimit = Number(filters.limit || 60);
  const limit = Number.isFinite(rawLimit) ? Math.min(maxLimit, Math.max(1, Math.floor(rawLimit))) : 60;

  const whereClause = pageWhere.length ? 'WHERE ' + pageWhere.join(' AND ') : '';
  const sql = `
    SELECT * FROM audit_logs
    ${whereClause}
    ORDER BY id DESC
    LIMIT ?
  `;
  const rows = db.prepare(sql).all(...pageParams, limit + 1);
  const hasMore = rows.length > limit;
  const sliced = hasMore ? rows.slice(0, limit) : rows;
  const logs = sliced.map(mapAuditRowForOutput);
  const nextBeforeId = hasMore && logs.length > 0 ? logs[logs.length - 1].id : null;

  let totalMatched = null;
  if (filters.includeTotal !== false) {
    const countSql = `
      SELECT COUNT(*) AS c FROM audit_logs
      ${baseWhere.length ? 'WHERE ' + baseWhere.join(' AND ') : ''}
    `;
    totalMatched = db.prepare(countSql).get(...baseParams).c;
  }

  return {
    ok: true,
    logs,
    hasMore,
    nextBeforeId,
    totalMatched,
    limit,
  };
}

export function queryAuditLogs(db, filters = {}) {
  const res = queryAuditLogsPage(db, { ...filters, includeTotal: false });
  if (!res.ok) return [];
  return res.logs;
}

function escapeCsvCell(val) {
  if (val === null || val === undefined) return '';
  let s = String(val);
  // Prevent CSV / spreadsheet formula injection (including whitespace-prefixed formulas) in Excel/LibreOffice Calc
  if (/^[\s]*[=+\-@]|^[\t\r]/.test(s)) {
    s = `'${s}`;
  }
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

const CSV_COLUMNS = [
  'id',
  'created_at_utc',
  'event_type',
  'reason',
  'username',
  'doctor_name',
  'device_id',
  'workstation_name',
  'browser_family',
  'browser_version',
  'extension_version',
  'emr_host',
  'patient_visit_ref',
  'filled_count',
  'unmatched_count',
  'removed_count',
  'latency_ms',
  'ip_address',
  'metadata_json',
];

export function formatAuditLogsCsv(rows) {
  const lines = [CSV_COLUMNS.join(',')];
  for (const r of rows) {
    const reason = r.reason ?? r.metadata?.reason ?? '';
    const line = [
      r.id,
      r.created_at,
      r.event_type,
      reason,
      r.username,
      r.doctor_name,
      r.device_id,
      r.workstation_name,
      r.browser_family,
      r.browser_version,
      r.extension_version,
      r.emr_host,
      r.patient_visit_ref,
      r.filled_count,
      r.unmatched_count,
      r.removed_count,
      r.latency_ms,
      r.ip_address,
      r.metadata_json,
    ]
      .map(escapeCsvCell)
      .join(',');
    lines.push(line);
  }
  return lines.join('\r\n') + '\r\n';
}

export function getAuditSummary(db) {
  const nowMs = Date.now();
  const since24hSec = (nowMs - 24 * 3600 * 1000) / 1000;

  const totalEvents = db.prepare('SELECT COUNT(*) AS c FROM audit_logs').get().c;
  const byEventType = db
    .prepare('SELECT event_type, COUNT(*) AS count FROM audit_logs GROUP BY event_type ORDER BY count DESC')
    .all();
  const byBrowser = db
    .prepare(
      'SELECT browser_family, COUNT(*) AS count FROM audit_logs WHERE browser_family IS NOT NULL GROUP BY browser_family ORDER BY count DESC'
    )
    .all();
  const byWorkstation = db
    .prepare(
      `SELECT device_id, workstation_name, browser_family, browser_version, username, status, model_profile, runtime_backend, first_seen_at, last_seen_at, revoked_at
       FROM devices ORDER BY last_seen_at DESC`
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

  const byDoctor = db
    .prepare(
      `SELECT username,
        COALESCE(MAX(doctor_name), username) AS doctor_name,
        COUNT(*) AS total_events,
        SUM(CASE WHEN event_type = 'FORM_AUTOFILLED' THEN 1 ELSE 0 END) AS autofill_sessions,
        SUM(CASE WHEN event_type = 'FORM_AUTOFILLED' THEN filled_count ELSE 0 END) AS total_fields_filled,
        SUM(CASE WHEN event_type = 'FORM_AUTOFILLED' THEN unmatched_count ELSE 0 END) AS total_unmatched,
        SUM(CASE WHEN event_type = 'FORM_AUTOFILLED' THEN removed_count ELSE 0 END) AS total_voice_removes,
        SUM(CASE WHEN event_type IN ('AUTH_FAILED', 'AUTH_LOCKED_OUT', 'AUTH_RATE_LIMITED', 'DEVICE_REJECTED') THEN 1 ELSE 0 END) AS failed_auth_events
       FROM audit_logs
       WHERE username IS NOT NULL
       GROUP BY username
       ORDER BY total_events DESC`
    )
    .all();

  // Active lockouts from SQLite auth_rate_limits
  let activeLockouts = [];
  try {
    activeLockouts = db
      .prepare(
        `SELECT bucket_key, scope, subject, failure_count, locked_until_ms, last_activity_ms
         FROM auth_rate_limits
         WHERE locked_until_ms > ?
         ORDER BY locked_until_ms DESC`
      )
      .all(nowMs)
      .map((r) => ({
        bucketKey: r.bucket_key,
        scope: r.scope,
        subject: r.subject,
        failureCount: Number(r.failure_count || 0),
        lockedUntil: new Date(Number(r.locked_until_ms)).toISOString(),
        retryAfterSec: Math.max(1, Math.ceil((Number(r.locked_until_ms) - nowMs) / 1000)),
        lastActivityAt: r.last_activity_ms ? new Date(Number(r.last_activity_ms)).toISOString() : null,
      }));
  } catch {
    activeLockouts = [];
  }

  // Last 24h failed-auth exact totals (covering index seek on idx_audit_type_created_unix)
  const failCountRows = db
    .prepare(
      `SELECT event_type, COUNT(*) AS count
       FROM audit_logs
       WHERE event_type IN ('AUTH_FAILED', 'AUTH_LOCKED_OUT', 'AUTH_RATE_LIMITED', 'DEVICE_REJECTED')
         AND unixepoch(created_at, 'subsec') >= ?
       GROUP BY event_type`
    )
    .all(since24hSec);

  let authFailed24h = 0;
  let lockouts24h = 0;
  let deviceRejected24h = 0;
  let totalFailures24h = 0;
  for (const r of failCountRows) {
    const c = Number(r.count || 0);
    totalFailures24h += c;
    if (r.event_type === 'AUTH_FAILED') authFailed24h += c;
    else if (r.event_type === 'AUTH_LOCKED_OUT' || r.event_type === 'AUTH_RATE_LIMITED') lockouts24h += c;
    else if (r.event_type === 'DEVICE_REJECTED') deviceRejected24h += c;
  }

  // Bounded reason breakdown from latest 2,000 failed-auth rows in last 24h
  const recentFailures = db
    .prepare(
      `SELECT event_type, metadata_json
       FROM audit_logs
       WHERE event_type IN ('AUTH_FAILED', 'AUTH_LOCKED_OUT', 'AUTH_RATE_LIMITED', 'DEVICE_REJECTED')
         AND unixepoch(created_at, 'subsec') >= ?
       ORDER BY id DESC
       LIMIT 2000`
    )
    .all(since24hSec);

  const byReasonMap = new Map();
  for (const r of recentFailures) {
    const meta = r.metadata_json ? safeParseJson(r.metadata_json) : null;
    const reason = meta?.reason || (r.event_type === 'AUTH_FAILED' ? 'UNSPECIFIED' : r.event_type);
    byReasonMap.set(reason, (byReasonMap.get(reason) || 0) + 1);
  }
  const byReason24h = Array.from(byReasonMap.entries())
    .map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => b.count - a.count);

  const usernames = db
    .prepare('SELECT DISTINCT username FROM audit_logs WHERE username IS NOT NULL ORDER BY username ASC')
    .all()
    .map((r) => r.username);
  const workstations = db
    .prepare(
      'SELECT DISTINCT workstation_name FROM audit_logs WHERE workstation_name IS NOT NULL ORDER BY workstation_name ASC'
    )
    .all()
    .map((r) => r.workstation_name);

  // Fast incremental verification (persisted checkpoint; verifies only newly appended rows!)
  const chainVerification = verifyAuditChainIncremental(db);
  const mem = process.memoryUsage();
  return {
    totalEvents,
    activeWorkstations: byWorkstation.filter((d) => d.status === 'ACTIVE').length,
    totalWorkstations: byWorkstation.length,
    byEventType,
    byBrowser,
    byDoctor,
    workstations: byWorkstation,
    activeLockouts,
    failedLoginSummary: {
      windowHours: 24,
      total: totalFailures24h,
      authFailed: authFailed24h,
      lockouts: lockouts24h,
      deviceRejected: deviceRejected24h,
      byReason: byReason24h,
      reasonBreakdownCapped: totalFailures24h > recentFailures.length,
    },
    filterOptions: {
      eventTypes: byEventType.map((e) => e.event_type).sort(),
      usernames,
      workstations,
      browsers: byBrowser.map((b) => b.browser_family).sort(),
    },
    auditChain: {
      valid: chainVerification.valid,
      mode: chainVerification.mode,
      checkedCount: chainVerification.checkedCount,
      newlyVerifiedCount: chainVerification.newlyVerifiedCount,
      checkpointId: chainVerification.checkpointId,
      verifiedAt: chainVerification.verifiedAt,
      brokenAtId: chainVerification.brokenAtId,
      reason: chainVerification.reason,
      latestHash: chainVerification.latestHash,
    },
    serverFootprint: {
      gpuRequired: false,
      audioProcessingOnServer: false,
      rssMB: +(mem.rss / 1024 / 1024).toFixed(1),
      heapUsedMB: +(mem.heapUsed / 1024 / 1024).toFixed(1),
      uptimeSec: Math.round(process.uptime()),
    },
  };
}

function safeParseJson(s) {
  try { return JSON.parse(s); } catch { return null; }
}
