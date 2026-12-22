#!/usr/bin/env node
/**
 * Tamper-Evident Audit Hash Chain Verifier CLI
 * Opens the SQLite database strictly READ-ONLY (never mutates, never creates missing DBs, never re-signs rows!).
 * Exits 0 if audit_logs SHA-256 hash chain is completely intact; exits 1 if tampered, missing, or invalid.
 */

import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { loadConfig } from '../backend/src/config.js';
import { verifyAuditChain } from '../backend/src/audit.js';

const args = process.argv.slice(2);
let dbPath = null;
let jsonOut = false;

for (let i = 0; i < args.length; i++) {
  const tok = args[i];
  if (tok === '--help' || tok === '-h') {
    console.log('Usage: node scripts/verify-audit.mjs [--db <sqlite-path>] [--json]');
    process.exit(0);
  } else if (tok === '--db' && args[i + 1]) {
    dbPath = args[++i];
  } else if (tok.startsWith('--db=')) {
    dbPath = tok.slice('--db='.length);
  } else if (tok === '--json') {
    jsonOut = true;
  }
}

const config = loadConfig(dbPath ? { dbPath } : {});
if (!fs.existsSync(config.dbPath)) {
  console.error(`[verify-audit] ERROR: Database file not found at "${config.dbPath}"`);
  process.exit(1);
}

const db = new DatabaseSync(config.dbPath, { readOnly: true });

try {
  const result = verifyAuditChain(db);
  if (jsonOut) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.valid) {
    console.log(
      `[verify-audit] VALID: checked ${result.checkedCount} audit row(s) (ids ${result.firstId ?? '-'}..${result.lastId ?? '-'}, tip=${String(result.latestHash).slice(0, 16)}...)`
    );
  } else {
    console.error(
      `[verify-audit] TAMPER DETECTED at row id=${result.brokenAtId}: ${result.reason} (checked ${result.checkedCount} row(s))`
    );
  }
  process.exit(result.valid ? 0 : 1);
} catch (err) {
  console.error(`[verify-audit] ERROR: ${err?.message || err}`);
  process.exit(1);
} finally {
  db.close();
}
