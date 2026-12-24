/**
 * Offline Indian Pharmacy Brand Formulary Store & Hospital Override Manager
 * - Pure Node 24 ESM (zero external runtime dependencies: node:fs, node:crypto, node:zlib, node:sqlite)
 * - Loads `backend/data/packs/indian-formulary-v2.json` baseline (5,000+ brands) once into RAM
 * - Merges hospital overrides persisted in SQLite `hospital_formulary`
 * - Supports CSV & JSON bulk import with strict non-PHI sanitization & automatic ISMP LASA protection
 * - WeakMap-cached compact JSON/gzip/br pack serialization with strong ETag & optional `?specialty=` filter
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { writeAuditEvent } from './audit.js';
import { normalizeFormularyEntry } from '../../shared/formularyMatcher.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const FORMULARY_PACK_PATH = path.resolve(__dirname, '../data/packs/indian-formulary-v2.json');

const MAX_IMPORT_ENTRIES = 25_000;
const FORMULARY_PHI_RE =
  /(?:@|https?:\/\/|www\.|\b\d{1,2}[/-]\d{1,2}[/-](?:19|20)\d{2}\b|\b(?:19|20)\d{2}[/-]\d{1,2}[/-]\d{1,2}\b|\b(?:uhid|mrn|aadhaar|aadhar|ssn|passport|date\s+of\s+birth|dob)\b|\b(?:s\/o|d\/o|w\/o|c\/o|son\s+of|daughter\s+of|wife\s+of)\b|\b\d{10,12}\b|\b(?:mr|mrs|miss|shri|smt|kumari)\.?\s+[A-Za-z])/i;

let cachedBaseline = null;
const packCacheByDb = new WeakMap();

export function invalidateFormularyCache(db) {
  packCacheByDb.delete(db);
}

function withImmediateTx(db, fn) {
  const ownTx = !db.isTransaction;
  db.exec(ownTx ? 'BEGIN IMMEDIATE' : 'SAVEPOINT formulary_tx');
  try {
    const res = fn();
    db.exec(ownTx ? 'COMMIT' : 'RELEASE SAVEPOINT formulary_tx');
    return res;
  } catch (err) {
    try {
      if (ownTx) db.exec('ROLLBACK');
      else {
        db.exec('ROLLBACK TO SAVEPOINT formulary_tx');
        db.exec('RELEASE SAVEPOINT formulary_tx');
      }
    } catch {}
    throw err;
  }
}

export function loadBaselineFormulary(packPath = FORMULARY_PACK_PATH) {
  if (packPath === FORMULARY_PACK_PATH && cachedBaseline) {
    return cachedBaseline;
  }
  if (!fs.existsSync(packPath)) {
    return { version: '2.0.0', entries: [], clinicalLexicon: [] };
  }
  const raw = JSON.parse(fs.readFileSync(packPath, 'utf8'));
  const entries = [];
  for (const item of Array.isArray(raw?.entries) ? raw.entries : []) {
    const norm = normalizeFormularyEntry(item);
    if (norm) entries.push(norm);
  }
  const loaded = {
    version: String(raw?.version || '2.0.0'),
    entries,
    clinicalLexicon: Array.isArray(raw?.clinicalLexicon) ? raw.clinicalLexicon : [],
  };
  if (packPath === FORMULARY_PACK_PATH) {
    cachedBaseline = loaded;
  }
  return loaded;
}

function getFormularyVersion(db) {
  try {
    const row = db.prepare("SELECT value FROM catalog_meta WHERE key = 'formulary_version'").get();
    const num = Number(row?.value);
    if (Number.isInteger(num) && num >= 1) return num;
  } catch {
    // Table may not exist on read-only minimal DB
  }
  return 2;
}

function safeJsonArray(raw) {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function getMergedFormularyEntries(db, { specialty = null, includeSource = false } = {}) {
  const baseline = loadBaselineFormulary();
  const merged = new Map();

  for (const e of baseline.entries) {
    const key = `${e.brand.toLowerCase()}|${e.form}`;
    merged.set(key, includeSource ? { ...e, source: 'baseline' } : e);
  }

  let overrideRows = [];
  try {
    overrideRows = db
      .prepare(
        `SELECT brand, brand_lower, generic, form, strengths_json, specialty, lasa_group, aliases_json, source, active
         FROM hospital_formulary
         ORDER BY id ASC`
      )
      .all();
  } catch {
    overrideRows = [];
  }

  for (const row of overrideRows) {
    const key = `${String(row.brand_lower || row.brand || '').toLowerCase()}|${String(row.form || 'tablet').toLowerCase()}`;
    if (Number(row.active) === 0) {
      merged.delete(key);
      continue;
    }
    const norm = normalizeFormularyEntry({
      brand: row.brand,
      generic: row.generic,
      form: row.form,
      strengths: safeJsonArray(row.strengths_json),
      specialty: row.specialty,
      lasaGroup: row.lasa_group || null,
      aliases: safeJsonArray(row.aliases_json),
    });
    if (!norm) continue;
    merged.set(key, includeSource ? { ...norm, source: row.source || 'hospital' } : norm);
  }

  const normSpec = specialty ? String(specialty).trim().toLowerCase() : '';
  const entries = [];
  for (const e of merged.values()) {
    if (normSpec && e.specialty !== normSpec) continue;
    entries.push(e);
  }

  entries.sort((a, b) => {
    const sc = a.specialty.localeCompare(b.specialty);
    if (sc !== 0) return sc;
    const bc = a.brand.localeCompare(b.brand);
    if (bc !== 0) return bc;
    return a.form.localeCompare(b.form);
  });

  return entries;
}

/**
 * Returns versioned, ETag-indexed, pre-compressed (`jsonBuf`, `gzipBuf`, `brBuf`) formulary pack.
 */
export function getFormularyPackCached(db, { specialty = null } = {}) {
  const normSpec = specialty ? String(specialty).trim().toLowerCase() : '';
  const cacheKey = normSpec || '__all__';
  const version = getFormularyVersion(db);

  let dbMap = packCacheByDb.get(db);
  if (dbMap && dbMap.version === version && dbMap.entries.has(cacheKey)) {
    return dbMap.entries.get(cacheKey);
  }
  if (!dbMap || dbMap.version !== version) {
    dbMap = { version, entries: new Map() };
    packCacheByDb.set(db, dbMap);
  }

  const entries = getMergedFormularyEntries(db, { specialty: normSpec || null });
  const hash = crypto
    .createHash('sha256')
    .update(`${version}:${cacheKey}:${entries.length}:`)
    .update(JSON.stringify(entries))
    .digest('hex')
    .slice(0, 16);
  const etag = `"oosai-formulary-v${version}-${normSpec || 'all'}-${hash}"`;

  const payloadObj = {
    version,
    etag,
    ...(normSpec ? { specialty: normSpec } : {}),
    count: entries.length,
    entries,
  };
  const jsonBuf = Buffer.from(JSON.stringify(payloadObj), 'utf8');
  const gzipBuf = zlib.gzipSync(jsonBuf, { level: 6 });
  const brBuf = zlib.brotliCompressSync(jsonBuf, {
    params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 },
  });

  const cached = {
    version,
    etag,
    count: entries.length,
    specialty: normSpec || null,
    payloadObj,
    jsonBuf,
    gzipBuf,
    brBuf,
  };

  // Bound per-DB specialty cache size
  if (dbMap.entries.size >= 24) {
    const oldest = dbMap.entries.keys().next().value;
    if (oldest !== undefined) dbMap.entries.delete(oldest);
  }
  dbMap.entries.set(cacheKey, cached);
  return cached;
}

function parseCsvLine(line) {
  const fields = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      fields.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  fields.push(cur.trim());
  return fields;
}

export function parseFormularyCsv(csvText) {
  const lines = String(csvText ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
  if (lines.length === 0) return [];

  const firstFields = parseCsvLine(lines[0]).map((h) => h.toLowerCase().replace(/[^a-z0-9]/g, ''));
  let startIdx = 0;
  let colMap = { brand: 0, generic: 1, form: 2, strengths: 3, specialty: 4, lasaGroup: 5, aliases: 6 };

  if (firstFields.includes('brand') || firstFields.includes('name')) {
    startIdx = 1;
    colMap = {
      brand: firstFields.findIndex((h) => h === 'brand' || h === 'name' || h === 'brandname'),
      generic: firstFields.findIndex((h) => h === 'generic' || h === 'molecule' || h === 'moleculenames'),
      form: firstFields.findIndex((h) => h === 'form' || h === 'dosageform'),
      strengths: firstFields.findIndex((h) => h === 'strengths' || h === 'strength'),
      specialty: firstFields.findIndex((h) => h === 'specialty' || h === 'department'),
      lasaGroup: firstFields.findIndex((h) => h === 'lasagroup' || h === 'lasa'),
      aliases: firstFields.findIndex((h) => h === 'aliases' || h === 'alias'),
    };
  }

  const out = [];
  for (let i = startIdx; i < lines.length; i++) {
    const cols = parseCsvLine(lines[i]);
    const get = (idx) => (idx >= 0 && idx < cols.length ? cols[idx] : '');
    const brand = get(colMap.brand);
    if (!brand) continue;
    out.push({
      brand,
      generic: get(colMap.generic),
      form: get(colMap.form) || 'tablet',
      strengths: get(colMap.strengths),
      specialty: get(colMap.specialty) || 'general-medicine',
      lasaGroup: get(colMap.lasaGroup) || null,
      aliases: get(colMap.aliases),
    });
  }
  return out;
}

function containsPhiInFormularyRow(entry) {
  const fields = [entry.brand, entry.generic, entry.specialty, ...(entry.aliases || [])];
  for (const f of fields) {
    if (f && FORMULARY_PHI_RE.test(String(f))) return true;
  }
  return false;
}

/**
 * Bulk-imports hospital formulary entries from JSON `{ entries }` or CSV text.
 * Enforces non-PHI sanitization, normalizes dosage forms, preserves/auto-tags ISMP LASA groups,
 * invalidates ETag caches, and writes a PHI-free audit log.
 */
export function importHospitalFormulary(db, payload, actorOpts = {}) {
  let rawEntries = [];
  let importFormat = 'json';

  if (typeof payload === 'string') {
    importFormat = 'csv';
    rawEntries = parseFormularyCsv(payload);
  } else if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    if (Array.isArray(payload.entries)) {
      importFormat = 'json';
      rawEntries = payload.entries;
    } else if (typeof payload.csv === 'string') {
      importFormat = 'csv';
      rawEntries = parseFormularyCsv(payload.csv);
    } else if (typeof payload.text === 'string') {
      const trimmed = payload.text.trim();
      if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
        try {
          const parsed = JSON.parse(trimmed);
          rawEntries = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.entries) ? parsed.entries : [];
          importFormat = 'json';
        } catch {
          return { ok: false, status: 400, code: 'INVALID_JSON', error: 'Malformed JSON formulary payload' };
        }
      } else {
        importFormat = 'csv';
        rawEntries = parseFormularyCsv(trimmed);
      }
    } else {
      return {
        ok: false,
        status: 400,
        code: 'MISSING_FORMULARY_ENTRIES',
        error: 'Provide JSON `{ entries: [...] }` or CSV `{ csv: "..." }` text',
      };
    }
  } else if (Array.isArray(payload)) {
    rawEntries = payload;
  } else {
    return { ok: false, status: 400, code: 'INVALID_PAYLOAD', error: 'Invalid formulary import payload' };
  }

  if (rawEntries.length === 0) {
    return { ok: false, status: 400, code: 'EMPTY_IMPORT', error: 'No formulary entries found to import' };
  }
  if (rawEntries.length > MAX_IMPORT_ENTRIES) {
    return {
      ok: false,
      status: 400,
      code: 'IMPORT_LIMIT_EXCEEDED',
      error: `Formulary import exceeds ${MAX_IMPORT_ENTRIES} entry cap`,
    };
  }

  const validEntries = [];
  const warnings = [];
  let skippedPhi = 0;
  let skippedInvalid = 0;
  let lasaFlaggedCount = 0;

  for (let i = 0; i < rawEntries.length; i++) {
    const norm = normalizeFormularyEntry(rawEntries[i]);
    if (!norm) {
      skippedInvalid++;
      if (warnings.length < 25) warnings.push({ index: i, code: 'INVALID_ENTRY', reason: 'Missing or invalid brand' });
      continue;
    }
    if (containsPhiInFormularyRow(norm)) {
      skippedPhi++;
      if (warnings.length < 25) warnings.push({ index: i, code: 'PHI_REJECTED', reason: 'Row rejected by non-PHI guard' });
      continue;
    }
    if (norm.lasaGroup) lasaFlaggedCount++;
    validEntries.push(norm);
  }

  if (validEntries.length === 0) {
    return {
      ok: false,
      status: 400,
      code: skippedPhi > 0 ? 'PHI_REJECTED' : 'NO_VALID_ENTRIES',
      error:
        skippedPhi > 0
          ? 'All submitted formulary rows were rejected by the non-PHI safety guard'
          : 'No valid formulary entries to import',
      warnings,
    };
  }

  const nowIso = new Date().toISOString();
  const actor = actorOpts.actor || 'admin';
  let nextVersion = 2;

  withImmediateTx(db, () => {
    const upsertStmt = db.prepare(`
      INSERT INTO hospital_formulary
        (brand, brand_lower, generic, form, strengths_json, specialty, lasa_group, aliases_json, source, active, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'hospital', 1, ?)
      ON CONFLICT(brand_lower, form) DO UPDATE SET
        brand = excluded.brand,
        generic = excluded.generic,
        strengths_json = excluded.strengths_json,
        specialty = excluded.specialty,
        lasa_group = COALESCE(excluded.lasa_group, hospital_formulary.lasa_group),
        aliases_json = excluded.aliases_json,
        source = 'hospital',
        active = 1,
        updated_at = excluded.updated_at
    `);

    for (const e of validEntries) {
      upsertStmt.run(
        e.brand,
        e.brand.toLowerCase(),
        e.generic,
        e.form,
        JSON.stringify(e.strengths),
        e.specialty,
        e.lasaGroup || null,
        JSON.stringify(e.aliases),
        nowIso
      );
    }

    nextVersion = getFormularyVersion(db) + 1;
    db.prepare("INSERT INTO catalog_meta (key, value) VALUES ('formulary_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(
      String(nextVersion)
    );

    // Strictly PHI-free audit log: counts, format & version only
    writeAuditEvent(db, {
      eventType: 'FORMULARY_IMPORTED',
      userId: actorOpts.actorUserId ?? null,
      username: actor,
      doctorName: actorOpts.actorName || actor,
      deviceId: actorOpts.deviceId ?? null,
      workstationName: actorOpts.workstationName ?? null,
      browserFamily: actorOpts.browserFamily ?? null,
      ipAddress: actorOpts.ipAddress ?? null,
      metadata: {
        format: importFormat,
        importedCount: validEntries.length,
        skippedCount: skippedInvalid + skippedPhi,
        skippedPhiCount: skippedPhi,
        lasaFlaggedCount,
        version: nextVersion,
      },
    });
  });

  invalidateFormularyCache(db);
  const pack = getFormularyPackCached(db);

  return {
    ok: true,
    status: 200,
    version: pack.version,
    etag: pack.etag,
    importedCount: validEntries.length,
    skippedCount: skippedInvalid + skippedPhi,
    skippedPhiCount: skippedPhi,
    lasaFlaggedCount,
    totalCount: pack.count,
    warnings,
  };
}

export function getFormularyStats(db) {
  const baseline = loadBaselineFormulary();
  const pack = getFormularyPackCached(db);
  let hospitalOverrideCount = 0;
  try {
    const row = db.prepare('SELECT COUNT(*) AS c FROM hospital_formulary WHERE active = 1').get();
    hospitalOverrideCount = Number(row?.c || 0);
  } catch {
    hospitalOverrideCount = 0;
  }

  const specialtyCounts = {};
  const formCounts = {};
  let lasaCount = 0;
  for (const e of pack.payloadObj.entries) {
    specialtyCounts[e.specialty] = (specialtyCounts[e.specialty] || 0) + 1;
    formCounts[e.form] = (formCounts[e.form] || 0) + 1;
    if (e.lasaGroup) lasaCount++;
  }

  return {
    version: pack.version,
    etag: pack.etag,
    totalCount: pack.count,
    baselineCount: baseline.entries.length,
    hospitalOverrideCount,
    lasaCount,
    specialtyCounts,
    formCounts,
  };
}

export function searchFormulary(
  db,
  { q = '', specialty = '', form = '', source = '', limit = 50, offset = 0 } = {}
) {
  const all = getMergedFormularyEntries(db, {
    specialty: specialty || null,
    includeSource: true,
  });
  const qLower = String(q || '').trim().toLowerCase();
  const formLower = String(form || '').trim().toLowerCase();
  const srcLower = String(source || '').trim().toLowerCase();

  const filtered = all.filter((e) => {
    if (formLower && e.form !== formLower) return false;
    if (srcLower && e.source !== srcLower) return false;
    if (!qLower) return true;
    if (e.brand.toLowerCase().includes(qLower)) return true;
    if (e.generic.toLowerCase().includes(qLower)) return true;
    if (Array.isArray(e.aliases) && e.aliases.some((a) => a.toLowerCase().includes(qLower))) return true;
    return false;
  });

  const lim = Math.max(1, Math.min(200, Math.floor(Number(limit) || 50)));
  const off = Math.max(0, Math.floor(Number(offset) || 0));

  return {
    total: filtered.length,
    limit: lim,
    offset: off,
    entries: filtered.slice(off, off + lim),
  };
}
