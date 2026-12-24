/**
 * Built-in Node 24 SQLite (WAL mode) persistence layer.
 * Zero native build dependencies, minimal RAM & CPU footprint.
 * - Opt-in demo user seeding (seedDemoUsers=true only; NEVER seeded by default)
 * - Supports explicit initial ADMIN bootstrap with strict password policy
 * - Auto-migrates existing SQLite DBs for token family tracking & audit hash chain
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  SEED_USERS,
  SEED_PRESCRIPTIONS,
  SEED_INVESTIGATIONS,
  SEED_DIAGNOSES,
  SEED_COMPLAINTS,
  SEED_ALLERGIES,
} from './seedData.js';
import { AUDIT_GENESIS_HASH, computeAuditRowHash, writeAuditEvent } from './audit.js';
import {
  SEED_SPECIALTY_PACKS,
  SEED_ROUTING_RULES,
  SEED_LASA_BLOCKLIST,
} from './terminologySeedData.js';
import { phoneticKey } from '../../shared/catalogMatcher.js';

const BANNED_PASSWORDS = new Set([
  'password@123',
  'admin@123',
  'password@1234',
  'admin@123456',
  'welcome@1234',
  'qwerty@12345',
  'hospital@123',
]);

export function validatePasswordPolicy(password, username = '') {
  const pwd = String(password ?? '');
  const reasons = [];
  if (pwd.length < 12) reasons.push('must be at least 12 characters long');
  if (pwd.length > 128) reasons.push('must not exceed 128 characters');
  if (!/[A-Z]/.test(pwd)) reasons.push('must contain at least one uppercase letter');
  if (!/[a-z]/.test(pwd)) reasons.push('must contain at least one lowercase letter');
  if (!/[0-9]/.test(pwd)) reasons.push('must contain at least one digit');
  if (!/[^A-Za-z0-9\s]/.test(pwd)) reasons.push('must contain at least one special character');
  if (/\s/.test(pwd)) reasons.push('must not contain whitespace');
  if (BANNED_PASSWORDS.has(pwd.toLowerCase())) {
    reasons.push('must not use a known weak or demo password');
  }
  const cleanUser = String(username || '').trim().toLowerCase();
  if (cleanUser.length >= 3 && pwd.toLowerCase().includes(cleanUser)) {
    reasons.push('must not contain the username');
  }
  return reasons.length === 0
    ? { valid: true, reasons: [] }
    : { valid: false, reasons, error: `Password policy violation: ${reasons.join('; ')}` };
}

export function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const derived = crypto.scryptSync(password, salt, 32).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password, storedHash) {
  const [salt, keyHex] = String(storedHash || '').split(':');
  if (!salt || !keyHex) return false;
  const derived = crypto.scryptSync(password, salt, 32);
  const expected = Buffer.from(keyHex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

function getTableInfo(db, tableName) {
  return db.prepare(`PRAGMA table_info(${tableName})`).all();
}

function getColumnNames(db, tableName) {
  return new Set(getTableInfo(db, tableName).map((c) => c.name));
}

function runSchemaMigrations(db) {
  const userCols = getColumnNames(db, 'users');
  if (!userCols.has('token_epoch')) {
    db.exec('ALTER TABLE users ADD COLUMN token_epoch INTEGER NOT NULL DEFAULT 1;');
  }

  const deviceInfo = getTableInfo(db, 'devices');
  const deviceCols = new Set(deviceInfo.map((c) => c.name));
  const deviceUserCol = deviceInfo.find((c) => c.name === 'user_id');
  if (!deviceCols.has('token_epoch')) {
    db.exec('ALTER TABLE devices ADD COLUMN token_epoch INTEGER NOT NULL DEFAULT 1;');
  }
  if (!deviceCols.has('auth_mode')) {
    db.exec("ALTER TABLE devices ADD COLUMN auth_mode TEXT NOT NULL DEFAULT 'USER';");
  }
  if (!deviceCols.has('model_profile')) {
    db.exec("ALTER TABLE devices ADD COLUMN model_profile TEXT DEFAULT '';");
  }
  if (!deviceCols.has('runtime_backend')) {
    db.exec("ALTER TABLE devices ADD COLUMN runtime_backend TEXT DEFAULT '';");
  }
  // Migrate legacy devices table where user_id was NOT NULL so device-only workstation enrollment works cleanly!
  if (deviceUserCol && deviceUserCol.notnull === 1) {
    db.exec('PRAGMA foreign_keys = OFF;');
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(`
        CREATE TABLE devices_v2 (
          device_id TEXT PRIMARY KEY,
          user_id INTEGER,
          username TEXT NOT NULL DEFAULT 'workstation',
          workstation_name TEXT NOT NULL,
          browser_family TEXT NOT NULL,
          browser_version TEXT NOT NULL,
          browser_fingerprint TEXT NOT NULL,
          extension_id TEXT,
          extension_version TEXT,
          public_key_jwk TEXT,
          status TEXT NOT NULL DEFAULT 'ACTIVE',
          token_epoch INTEGER NOT NULL DEFAULT 1,
          auth_mode TEXT NOT NULL DEFAULT 'USER',
          model_profile TEXT DEFAULT '',
          runtime_backend TEXT DEFAULT '',
          first_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
          last_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
          revoked_at TEXT,
          FOREIGN KEY (user_id) REFERENCES users(id)
        );
        INSERT INTO devices_v2 (
          device_id, user_id, username, workstation_name, browser_family, browser_version,
          browser_fingerprint, extension_id, extension_version, public_key_jwk, status,
          token_epoch, auth_mode, model_profile, runtime_backend, first_seen_at, last_seen_at, revoked_at
        )
        SELECT
          device_id, user_id, username, workstation_name, browser_family, browser_version,
          browser_fingerprint, extension_id, extension_version, public_key_jwk, status,
          token_epoch, auth_mode, COALESCE(model_profile, ''), COALESCE(runtime_backend, ''), first_seen_at, last_seen_at, revoked_at
        FROM devices;
        DROP TABLE devices;
        ALTER TABLE devices_v2 RENAME TO devices;
      `);
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    } finally {
      db.exec('PRAGMA foreign_keys = ON;');
    }
  }

  const refreshInfo = getTableInfo(db, 'refresh_tokens');
  const refreshCols = new Set(refreshInfo.map((c) => c.name));
  const refreshUserCol = refreshInfo.find((c) => c.name === 'user_id');
  if (!refreshCols.has('family_id')) {
    db.exec('ALTER TABLE refresh_tokens ADD COLUMN family_id TEXT;');
  }
  if (!refreshCols.has('rotated_at')) {
    db.exec('ALTER TABLE refresh_tokens ADD COLUMN rotated_at TEXT;');
  }
  if (!refreshCols.has('token_type')) {
    db.exec("ALTER TABLE refresh_tokens ADD COLUMN token_type TEXT NOT NULL DEFAULT 'USER';");
  }
  if (refreshUserCol && refreshUserCol.notnull === 1) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(`
        CREATE TABLE refresh_tokens_v2 (
          token_hash TEXT PRIMARY KEY,
          user_id INTEGER,
          device_id TEXT NOT NULL,
          browser_fingerprint TEXT NOT NULL,
          family_id TEXT,
          token_type TEXT NOT NULL DEFAULT 'USER',
          expires_at INTEGER NOT NULL,
          revoked INTEGER NOT NULL DEFAULT 0,
          rotated_at TEXT,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        );
        INSERT INTO refresh_tokens_v2 (
          token_hash, user_id, device_id, browser_fingerprint, family_id,
          token_type, expires_at, revoked, rotated_at, created_at
        )
        SELECT
          token_hash, user_id, device_id, browser_fingerprint, family_id,
          token_type, expires_at, revoked, rotated_at, created_at
        FROM refresh_tokens;
        DROP TABLE refresh_tokens;
        ALTER TABLE refresh_tokens_v2 RENAME TO refresh_tokens;
      `);
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS term_corrections (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      from_phrase TEXT UNIQUE NOT NULL,
      to_phrase TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );

    CREATE TABLE IF NOT EXISTS terminology_config (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      mode TEXT NOT NULL DEFAULT 'LOCAL_PACKS',
      passive_learning_enabled INTEGER NOT NULL DEFAULT 0,
      server_text_use_llm INTEGER NOT NULL DEFAULT 0,
      auto_apply_threshold REAL NOT NULL DEFAULT 0.92,
      suggest_threshold REAL NOT NULL DEFAULT 0.78,
      active_release_version INTEGER NOT NULL DEFAULT 1,
      allow_self_service_profiles INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      updated_by TEXT
    );

    CREATE TABLE IF NOT EXISTS doctor_profiles (
      profile_id TEXT PRIMARY KEY,
      display_name TEXT NOT NULL,
      specialty_pack TEXT NOT NULL DEFAULT '',
      pin_hash TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'ACTIVE',
      terms_version INTEGER NOT NULL DEFAULT 1,
      created_by TEXT NOT NULL DEFAULT 'self',
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      last_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );

    CREATE TABLE IF NOT EXISTS doctor_pronunciation_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      profile_id TEXT NOT NULL,
      from_phrase TEXT NOT NULL,
      to_phrase TEXT NOT NULL,
      phonetic_key TEXT NOT NULL DEFAULT '',
      specialty_pack TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'manual',
      hit_count INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      UNIQUE(profile_id, from_phrase),
      FOREIGN KEY (profile_id) REFERENCES doctor_profiles(profile_id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_doctor_rules_profile
      ON doctor_pronunciation_rules(profile_id);
    CREATE INDEX IF NOT EXISTS idx_doctor_profiles_status
      ON doctor_profiles(status, last_seen_at DESC);

    CREATE TABLE IF NOT EXISTS specialty_packs (
      pack_key TEXT PRIMARY KEY,
      display_name TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      source TEXT NOT NULL DEFAULT 'builtin',
      prompt_terms_json TEXT NOT NULL DEFAULT '[]',
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );

    CREATE TABLE IF NOT EXISTS specialty_routing_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      priority INTEGER NOT NULL DEFAULT 100,
      match_type TEXT NOT NULL,
      pattern TEXT NOT NULL,
      pack_keys_json TEXT NOT NULL DEFAULT '[]',
      enabled INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );

    CREATE TABLE IF NOT EXISTS terminology_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pack_key TEXT NOT NULL,
      rule_type TEXT NOT NULL,
      from_phrase TEXT NOT NULL,
      to_phrase TEXT NOT NULL,
      phonetic_key TEXT NOT NULL DEFAULT '',
      context_hints_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'active',
      source TEXT NOT NULL DEFAULT 'builtin',
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_term_rules_unique
      ON terminology_rules(pack_key, rule_type, LOWER(from_phrase), LOWER(to_phrase));
    CREATE INDEX IF NOT EXISTS idx_term_rules_pack_status
      ON terminology_rules(pack_key, status, rule_type);

    CREATE TABLE IF NOT EXISTS terminology_candidates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      from_phrase TEXT NOT NULL,
      to_phrase TEXT NOT NULL,
      specialty_pack TEXT NOT NULL DEFAULT 'general-medicine',
      origin TEXT NOT NULL DEFAULT 'teach',
      hit_count INTEGER NOT NULL DEFAULT 1,
      distinct_workstations INTEGER NOT NULL DEFAULT 1,
      workstation_hashes_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'pending',
      reviewed_by TEXT,
      reviewed_at TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_term_candidates_unique
      ON terminology_candidates(LOWER(from_phrase), LOWER(to_phrase), specialty_pack);
    CREATE INDEX IF NOT EXISTS idx_term_candidates_status
      ON terminology_candidates(status, distinct_workstations DESC, hit_count DESC);

    CREATE TABLE IF NOT EXISTS terminology_releases (
      version INTEGER PRIMARY KEY,
      etag TEXT NOT NULL,
      checksum_sha256 TEXT NOT NULL,
      bundle_json TEXT NOT NULL,
      rule_count INTEGER NOT NULL DEFAULT 0,
      published_by TEXT,
      published_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      notes TEXT
    );

    CREATE TABLE IF NOT EXISTS hospital_formulary (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      brand TEXT NOT NULL,
      brand_lower TEXT NOT NULL,
      generic TEXT NOT NULL DEFAULT '',
      form TEXT NOT NULL DEFAULT 'tablet',
      strengths_json TEXT NOT NULL DEFAULT '[]',
      specialty TEXT NOT NULL DEFAULT 'general-medicine',
      lasa_group TEXT,
      aliases_json TEXT NOT NULL DEFAULT '[]',
      source TEXT NOT NULL DEFAULT 'hospital',
      active INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      UNIQUE(brand_lower, form)
    );

    CREATE INDEX IF NOT EXISTS idx_hospital_formulary_spec
      ON hospital_formulary(specialty, active);

    CREATE TABLE IF NOT EXISTS doctor_voice_templates (
      id TEXT PRIMARY KEY,
      profile_id TEXT NOT NULL DEFAULT '__department__',
      scope TEXT NOT NULL DEFAULT 'personal',
      macro TEXT NOT NULL,
      trigger_phrase TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      specialty TEXT NOT NULL DEFAULT 'general-medicine',
      content TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      UNIQUE(profile_id, macro)
    );

    CREATE INDEX IF NOT EXISTS idx_doctor_voice_templates_profile
      ON doctor_voice_templates(profile_id, scope);
  `);

  const termCfgCols = getColumnNames(db, 'terminology_config');
  if (!termCfgCols.has('allow_self_service_profiles')) {
    db.exec('ALTER TABLE terminology_config ADD COLUMN allow_self_service_profiles INTEGER NOT NULL DEFAULT 1;');
  }

  const auditCols = getColumnNames(db, 'audit_logs');
  const hadRowHashCol = auditCols.has('row_hash');
  if (!auditCols.has('prev_hash')) {
    db.exec('ALTER TABLE audit_logs ADD COLUMN prev_hash TEXT;');
  }
  if (!hadRowHashCol) {
    db.exec('ALTER TABLE audit_logs ADD COLUMN row_hash TEXT;');
  }

  const chainCols = getColumnNames(db, 'audit_chain_state');
  if (!chainCols.has('verified_last_id')) {
    db.exec('ALTER TABLE audit_chain_state ADD COLUMN verified_last_id INTEGER NOT NULL DEFAULT 0;');
  }
  if (!chainCols.has('verified_last_hash')) {
    db.exec("ALTER TABLE audit_chain_state ADD COLUMN verified_last_hash TEXT NOT NULL DEFAULT 'GENESIS';");
  }
  if (!chainCols.has('verified_row_count')) {
    db.exec('ALTER TABLE audit_chain_state ADD COLUMN verified_row_count INTEGER NOT NULL DEFAULT 0;');
  }
  if (!chainCols.has('verified_at')) {
    db.exec('ALTER TABLE audit_chain_state ADD COLUMN verified_at TEXT;');
  }
  if (!chainCols.has('verified_anchor_after_id')) {
    db.exec('ALTER TABLE audit_chain_state ADD COLUMN verified_anchor_after_id INTEGER NOT NULL DEFAULT 0;');
  }
  if (!chainCols.has('verified_anchor_hash')) {
    db.exec("ALTER TABLE audit_chain_state ADD COLUMN verified_anchor_hash TEXT NOT NULL DEFAULT 'GENESIS';");
  }

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_refresh_family ON refresh_tokens(family_id);
    CREATE INDEX IF NOT EXISTS idx_refresh_expires ON refresh_tokens(expires_at);
    CREATE INDEX IF NOT EXISTS idx_refresh_device ON refresh_tokens(device_id);
    CREATE INDEX IF NOT EXISTS idx_revoked_expires ON revoked_tokens(expires_at);
    CREATE INDEX IF NOT EXISTS idx_auth_rl_locked ON auth_rate_limits(locked_until_ms);
    CREATE INDEX IF NOT EXISTS idx_auth_rl_activity ON auth_rate_limits(last_activity_ms);
    CREATE INDEX IF NOT EXISTS idx_audit_browser ON audit_logs(browser_family);
    CREATE INDEX IF NOT EXISTS idx_audit_workstation ON audit_logs(workstation_name);
    CREATE INDEX IF NOT EXISTS idx_audit_doctor_stats ON audit_logs(username, doctor_name, event_type, filled_count, unmatched_count, removed_count);
    CREATE INDEX IF NOT EXISTS idx_audit_created_unix ON audit_logs(unixepoch(created_at, 'subsec'));
    CREATE INDEX IF NOT EXISTS idx_audit_type_created_unix ON audit_logs(event_type, unixepoch(created_at, 'subsec'));
  `);

  db.prepare(
    'INSERT OR IGNORE INTO audit_chain_state (id, anchor_after_id, anchor_hash, verified_anchor_after_id, verified_anchor_hash) VALUES (1, 0, ?, 0, ?)'
  ).run(AUDIT_GENESIS_HASH, AUDIT_GENESIS_HASH);

  // Backfill ONLY during genuine one-time migration from a legacy DB that lacked the row_hash column!
  // NEVER backfill when row_hash already existed, otherwise nulling row_hash on a tampered row would be silently re-signed!
  if (!hadRowHashCol) {
    const rows = db.prepare('SELECT * FROM audit_logs ORDER BY id ASC').all();
    if (rows.length > 0) {
      const anchor =
        db.prepare('SELECT anchor_hash FROM audit_chain_state WHERE id = 1').get()?.anchor_hash || AUDIT_GENESIS_HASH;
      const upd = db.prepare('UPDATE audit_logs SET prev_hash = ?, row_hash = ? WHERE id = ?');
      db.exec('BEGIN IMMEDIATE');
      try {
        let prev = anchor;
        for (const r of rows) {
          const h = computeAuditRowHash(prev, r);
          upd.run(prev, h, r.id);
          prev = h;
        }
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    }
  }
}

export function openDatabase(dbPath, options = {}) {
  const {
    seedDemoUsers = false,
    bootstrapAdmin = null,
    seedCatalogs = true,
    terminologyDefaultMode = 'LOCAL_PACKS',
  } = options;
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  // Set busy_timeout FIRST so concurrent process startups never fail with SQLITE_BUSY on PRAGMA journal_mode = WAL!
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA foreign_keys = ON;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      doctor_id INTEGER,
      doctor_name TEXT NOT NULL,
      department TEXT,
      role TEXT NOT NULL DEFAULT 'DOCTOR',
      active INTEGER NOT NULL DEFAULT 1,
      token_epoch INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );

    CREATE TABLE IF NOT EXISTS devices (
      device_id TEXT PRIMARY KEY,
      user_id INTEGER,
      username TEXT NOT NULL DEFAULT 'workstation',
      workstation_name TEXT NOT NULL,
      browser_family TEXT NOT NULL,
      browser_version TEXT NOT NULL,
      browser_fingerprint TEXT NOT NULL,
      extension_id TEXT,
      extension_version TEXT,
      public_key_jwk TEXT,
      status TEXT NOT NULL DEFAULT 'ACTIVE',
      token_epoch INTEGER NOT NULL DEFAULT 1,
      auth_mode TEXT NOT NULL DEFAULT 'USER',
      model_profile TEXT DEFAULT '',
      runtime_backend TEXT DEFAULT '',
      first_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      last_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      revoked_at TEXT,
      FOREIGN KEY (user_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS refresh_tokens (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER,
      device_id TEXT NOT NULL,
      browser_fingerprint TEXT NOT NULL,
      family_id TEXT,
      token_type TEXT NOT NULL DEFAULT 'USER',
      expires_at INTEGER NOT NULL,
      revoked INTEGER NOT NULL DEFAULT 0,
      rotated_at TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );

    CREATE TABLE IF NOT EXISTS term_corrections (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      from_phrase TEXT UNIQUE NOT NULL,
      to_phrase TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );

    CREATE TABLE IF NOT EXISTS revoked_tokens (
      jti TEXT PRIMARY KEY,
      expires_at INTEGER NOT NULL,
      revoked_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );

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

    CREATE TABLE IF NOT EXISTS master_catalog (
      catalog_type TEXT NOT NULL,
      item_id TEXT NOT NULL,
      name TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      PRIMARY KEY (catalog_type, item_id)
    );

    CREATE TABLE IF NOT EXISTS catalog_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS audit_chain_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      anchor_after_id INTEGER NOT NULL DEFAULT 0,
      anchor_hash TEXT NOT NULL DEFAULT 'GENESIS',
      verified_last_id INTEGER NOT NULL DEFAULT 0,
      verified_last_hash TEXT NOT NULL DEFAULT 'GENESIS',
      verified_row_count INTEGER NOT NULL DEFAULT 0,
      verified_at TEXT,
      verified_anchor_after_id INTEGER NOT NULL DEFAULT 0,
      verified_anchor_hash TEXT NOT NULL DEFAULT 'GENESIS',
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_type TEXT NOT NULL,
      user_id INTEGER,
      username TEXT,
      doctor_name TEXT,
      device_id TEXT,
      workstation_name TEXT,
      browser_family TEXT,
      browser_version TEXT,
      extension_version TEXT,
      emr_host TEXT,
      patient_visit_ref TEXT,
      filled_count INTEGER DEFAULT 0,
      unmatched_count INTEGER DEFAULT 0,
      removed_count INTEGER DEFAULT 0,
      latency_ms INTEGER DEFAULT 0,
      metadata_json TEXT,
      ip_address TEXT,
      prev_hash TEXT,
      row_hash TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );

    CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_audit_device ON audit_logs(device_id);
    CREATE INDEX IF NOT EXISTS idx_audit_user ON audit_logs(username);
    CREATE INDEX IF NOT EXISTS idx_audit_type ON audit_logs(event_type);
  `);

  runSchemaMigrations(db);
  seedInitialData(db, { seedDemoUsers, bootstrapAdmin, seedCatalogs, terminologyDefaultMode });
  return db;
}

function extractHarvestTermsFromMasterRow(catalogType, name, payloadJson) {
  const out = [];
  const addClean = (raw, hints = []) => {
    const s = String(raw || '')
      .replace(/\([^)]*\)/g, ' ')
      .replace(/\b\d+(?:\.\d+)?\s*(?:mg|mcg|ml|gm|g|iu|%|nos|unit|units|sr|xl|duo|tablet|tablets|capsule|capsules|syrup|gel|powder|inhaler|sachet)\b/gi, ' ')
      .replace(/\b(?:tablet|tablets|capsule|capsules|syrup|gel|powder|inhaler|sachet|view|test|profile|examination)\b/gi, ' ')
      .replace(/[^A-Za-z\s'-]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!s || s.length < 4 || s.length > 50) return;
    const words = s.split(' ').filter(Boolean);
    if (words.length < 1 || words.length > 3) return;
    out.push({ term: s, hints });
    if (words.length > 1 && words[0].length >= 5) {
      out.push({ term: words[0], hints });
    }
  };

  let payload = null;
  try {
    payload = JSON.parse(payloadJson);
  } catch {
    payload = null;
  }

  const baseHints =
    catalogType === 'prescription'
      ? ['tablet', 'capsule', 'mg', 'dose', 'daily', 'twice', 'prescription']
      : catalogType === 'investigation'
        ? ['test', 'lab', 'serum', 'blood', 'scan', 'ultrasound', 'xray']
        : ['diagnosis', 'acute', 'chronic', 'disease'];

  addClean(name, baseHints);
  if (payload?.moleculeNames) {
    for (const part of String(payload.moleculeNames).split('+')) {
      addClean(part, baseHints);
    }
  }
  if (Array.isArray(payload?.aliases)) {
    for (const al of payload.aliases) {
      addClean(al, baseHints);
    }
  }
  return out;
}

function seedTerminologyData(db, { terminologyDefaultMode = 'LOCAL_PACKS' } = {}) {
  const nowIso = new Date().toISOString();
  const safeMode = ['OFF', 'LOCAL_PACKS', 'SERVER_TEXT'].includes(String(terminologyDefaultMode).toUpperCase())
    ? String(terminologyDefaultMode).toUpperCase()
    : 'LOCAL_PACKS';

  db.prepare(
    `INSERT OR IGNORE INTO terminology_config
      (id, mode, passive_learning_enabled, server_text_use_llm, auto_apply_threshold, suggest_threshold, active_release_version, updated_at, updated_by)
     VALUES (1, ?, 0, 0, 0.92, 0.78, 1, ?, 'system-seed')`
  ).run(safeMode, nowIso);

  const packCount = db.prepare('SELECT COUNT(*) AS c FROM specialty_packs').get().c;
  if (packCount === 0) {
    const insPack = db.prepare(
      `INSERT OR IGNORE INTO specialty_packs (pack_key, display_name, enabled, source, prompt_terms_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    );
    const insRule = db.prepare(
      `INSERT OR IGNORE INTO terminology_rules
        (pack_key, rule_type, from_phrase, to_phrase, phonetic_key, context_hints_json, status, source, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)`
    );

    db.exec('BEGIN IMMEDIATE');
    try {
      for (const pack of SEED_SPECIALTY_PACKS) {
        if (pack.packKey === 'indian-formulary-v2') continue;
        insPack.run(
          pack.packKey,
          pack.displayName,
          pack.enabled ? 1 : 0,
          pack.source,
          JSON.stringify(pack.promptTerms || []),
          nowIso
        );
        for (const ex of pack.exactRules || []) {
          insRule.run(
            pack.packKey,
            'exact',
            ex.from,
            ex.to,
            phoneticKey(ex.to),
            JSON.stringify([]),
            'builtin',
            nowIso
          );
        }
        for (const canon of pack.canonicalTerms || []) {
          insRule.run(
            pack.packKey,
            'canonical',
            canon.term,
            canon.term,
            phoneticKey(canon.term),
            JSON.stringify(canon.hints || []),
            'builtin',
            nowIso
          );
        }
      }

      // Seed default LASA blocklist
      for (const pair of SEED_LASA_BLOCKLIST) {
        insRule.run(
          'general-medicine',
          'lasa_block',
          pair.from,
          pair.to,
          phoneticKey(pair.from),
          JSON.stringify([]),
          'builtin',
          nowIso
        );
      }

      // Seed default specialty routing rules
      const routeCount = db.prepare('SELECT COUNT(*) AS c FROM specialty_routing_rules').get().c;
      if (routeCount === 0) {
        const insRoute = db.prepare(
          `INSERT INTO specialty_routing_rules (priority, match_type, pattern, pack_keys_json, enabled, updated_at)
           VALUES (?, ?, ?, ?, 1, ?)`
        );
        for (const rr of SEED_ROUTING_RULES) {
          insRoute.run(rr.priority, rr.matchType, rr.pattern, JSON.stringify(rr.packKeys), nowIso);
        }
      }

      // Migrate any legacy term_corrections rows into custom-hospital
      const legacyTerms = db.prepare('SELECT from_phrase, to_phrase FROM term_corrections ORDER BY id ASC').all();
      for (const lt of legacyTerms) {
        insRule.run(
          'custom-hospital',
          'exact',
          lt.from_phrase,
          lt.to_phrase,
          phoneticKey(lt.to_phrase),
          JSON.stringify([]),
          'admin',
          nowIso
        );
      }

      // Auto-harvest any existing master_catalog terms into hospital-masters
      const masterRows = db
        .prepare("SELECT catalog_type, name, payload_json FROM master_catalog WHERE catalog_type IN ('prescription', 'investigation', 'diagnosis')")
        .all();
      const harvestedPrompts = [];
      const seenHarvest = new Set();
      for (const mr of masterRows) {
        for (const entry of extractHarvestTermsFromMasterRow(mr.catalog_type, mr.name, mr.payload_json)) {
          const k = entry.term.toLowerCase();
          if (seenHarvest.has(k)) continue;
          seenHarvest.add(k);
          insRule.run(
            'hospital-masters',
            'canonical',
            entry.term,
            entry.term,
            phoneticKey(entry.term),
            JSON.stringify(entry.hints),
            'master_harvest',
            nowIso
          );
          if (harvestedPrompts.length < 30) {
            harvestedPrompts.push(entry.term);
          }
        }
      }
      if (harvestedPrompts.length > 0) {
        db.prepare('UPDATE specialty_packs SET prompt_terms_json = ?, updated_at = ? WHERE pack_key = ?').run(
          JSON.stringify(harvestedPrompts),
          nowIso,
          'hospital-masters'
        );
      }

      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

  // Ensure immutable initial v1 release snapshot exists
  const relCount = db.prepare('SELECT COUNT(*) AS c FROM terminology_releases').get().c;
  if (relCount === 0) {
    const packs = db
      .prepare('SELECT pack_key, display_name, enabled, source, prompt_terms_json FROM specialty_packs ORDER BY pack_key ASC')
      .all()
      .map((p) => ({
        packKey: p.pack_key,
        displayName: p.display_name,
        enabled: Boolean(p.enabled),
        source: p.source,
        promptTerms: JSON.parse(p.prompt_terms_json || '[]'),
      }));
    const routingRules = db
      .prepare('SELECT id, priority, match_type, pattern, pack_keys_json, enabled FROM specialty_routing_rules ORDER BY priority ASC, id ASC')
      .all()
      .map((r) => ({
        id: r.id,
        priority: r.priority,
        matchType: r.match_type,
        pattern: r.pattern,
        packKeys: JSON.parse(r.pack_keys_json || '[]'),
        enabled: Boolean(r.enabled),
      }));
    const activeRules = db
      .prepare("SELECT pack_key, rule_type, from_phrase, to_phrase, phonetic_key, context_hints_json, source FROM terminology_rules WHERE status = 'active' ORDER BY id ASC")
      .all()
      .map((r) => ({
        packKey: r.pack_key,
        ruleType: r.rule_type,
        from: r.from_phrase,
        to: r.to_phrase,
        phoneticKey: r.phonetic_key,
        contextHints: JSON.parse(r.context_hints_json || '[]'),
        source: r.source,
      }));
    const lasaBlocklist = activeRules
      .filter((r) => r.ruleType === 'lasa_block')
      .map((r) => [r.from, r.to]);

    const snapshot = {
      version: 1,
      packs,
      routingRules,
      rules: activeRules,
      lasaBlocklist,
    };
    const snapshotJson = JSON.stringify(snapshot);
    const checksum = crypto.createHash('sha256').update(snapshotJson).digest('hex');
    const etag = `"oosai-term-v1-${checksum.slice(0, 16)}"`;

    db.prepare(
      `INSERT OR IGNORE INTO terminology_releases
        (version, etag, checksum_sha256, bundle_json, rule_count, published_by, published_at, notes)
       VALUES (1, ?, ?, ?, ?, 'system-seed', ?, 'Initial curated specialty packs release')`
    ).run(etag, checksum, snapshotJson, activeRules.length, nowIso);
  }
}

function seedInitialData(db, { seedDemoUsers, bootstrapAdmin, seedCatalogs, terminologyDefaultMode }) {
  // Demo accounts are ONLY seeded when explicitly requested (OOSAI_SEED_DEMO=1 or seedDemoUsers: true)
  if (seedDemoUsers) {
    const userCount = db.prepare('SELECT COUNT(*) AS c FROM users').get().c;
    if (userCount === 0) {
      const insertUser = db.prepare(
        'INSERT INTO users (username, password_hash, doctor_id, doctor_name, department, role) VALUES (?, ?, ?, ?, ?, ?)'
      );
      for (const u of SEED_USERS) {
        insertUser.run(u.username, hashPassword(u.password), u.doctorId, u.doctorName, u.department, u.role);
      }
    }
  }

  // Secure initial ADMIN bootstrap path via env/config
  if (bootstrapAdmin?.username && bootstrapAdmin?.password) {
    const existing = db.prepare('SELECT id FROM users WHERE username = ?').get(bootstrapAdmin.username);
    if (!existing) {
      const policy = validatePasswordPolicy(bootstrapAdmin.password, bootstrapAdmin.username);
      if (!policy.valid) {
        throw new Error(`Bootstrap admin rejected: ${policy.error}`);
      }
      db.prepare(
        'INSERT INTO users (username, password_hash, doctor_id, doctor_name, department, role, active) VALUES (?, ?, ?, ?, ?, ?, 1)'
      ).run(
        bootstrapAdmin.username,
        hashPassword(bootstrapAdmin.password),
        1,
        bootstrapAdmin.doctorName || 'Hospital IT Administrator',
        'Hospital IT',
        'ADMIN'
      );
      writeAuditEvent(db, {
        eventType: 'ADMIN_BOOTSTRAPPED',
        username: bootstrapAdmin.username,
        doctorName: bootstrapAdmin.doctorName || 'Hospital IT Administrator',
        metadata: { actor: 'startup-bootstrap' },
      });
    }
  }

  if (seedCatalogs) {
    const catalogCount = db.prepare('SELECT COUNT(*) AS c FROM master_catalog').get().c;
    if (catalogCount === 0) {
      const insertItem = db.prepare(
        'INSERT OR REPLACE INTO master_catalog (catalog_type, item_id, name, payload_json, version) VALUES (?, ?, ?, ?, 1)'
      );
      for (const p of SEED_PRESCRIPTIONS) {
        insertItem.run('prescription', String(p.id), p.name, JSON.stringify(p));
      }
      for (const inv of SEED_INVESTIGATIONS) {
        insertItem.run('investigation', String(inv.id), inv.name, JSON.stringify(inv));
      }
      for (const d of SEED_DIAGNOSES) {
        insertItem.run('diagnosis', String(d.id), d.name, JSON.stringify(d));
      }
      for (const c of SEED_COMPLAINTS) {
        insertItem.run('complaint', String(c.id), c.name, JSON.stringify(c));
      }
      for (const a of SEED_ALLERGIES) {
        insertItem.run('allergy', String(a.id), a.name, JSON.stringify(a));
      }
      db.prepare('INSERT OR REPLACE INTO catalog_meta (key, value) VALUES (?, ?)').run('version', '1');
      db.prepare('INSERT OR REPLACE INTO catalog_meta (key, value) VALUES (?, ?)').run('lastSyncAt', new Date().toISOString());
    }
  }

  seedTerminologyData(db, { terminologyDefaultMode });
}
