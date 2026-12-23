import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

import { openDatabase } from '../../backend/src/db.js';
import { createBackendServer } from '../../backend/src/server.js';
import { verifyAuditChain } from '../../backend/src/audit.js';
import {
  MAX_PERSONAL_RULES,
  hashProfilePin,
  normalizeProfileId,
  signProfileToken,
  validatePersonalPronunciationRule,
  verifyProfilePin,
  verifyProfileToken,
} from '../../backend/src/doctorProfiles.js';
import {
  buildSpecialtyWhisperPrompt,
  buildTerminologyIndex,
  refineTranscriptLocally,
} from '../../shared/terminologyEngine.js';
import {
  DEFAULT_TERM_CORRECTIONS,
  MAX_PERSONAL_PROMPT_TERMS,
  buildWhisperVocabularyPrompt,
} from '../../shared/termCorrections.js';

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createEcdsaKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const publicKeyJwk = publicKey.export({ format: 'jwk' });
  const sign = (message) =>
    crypto.sign('sha256', Buffer.from(message, 'utf8'), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64');
  return { publicKeyJwk, sign };
}

async function enrollWorkstation(baseUrl, deviceId, workstationName, { extVersion = '1.3.0' } = {}) {
  const kp = createEcdsaKeyPair();
  const fp = `fp-${deviceId}`;
  const nonce = `n-${Date.now()}-${Math.random()}`;
  const res = await fetch(`${baseUrl}/api/v1/auth/device`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      deviceId,
      workstationName,
      browserFamily: 'Chrome',
      browserVersion: '136.0',
      browserFingerprint: fp,
      extensionVersion: extVersion,
      publicKeyJwk: kp.publicKeyJwk,
      enrollmentKey: 'ONEHEALTH-INTRANET-2026',
      attestationNonce: nonce,
      attestationSignature: kp.sign(`${deviceId}:${nonce}`),
    }),
  });
  const data = await res.json();
  assert.equal(res.status, 200, `Enroll failed: ${JSON.stringify(data)}`);
  return {
    deviceId,
    accessToken: data.accessToken,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${data.accessToken}`,
      'X-OOSAI-Device-Id': deviceId,
      'X-OOSAI-Browser-Fingerprint': fp,
      'X-OOSAI-Browser': 'Chrome/136.0',
      'X-OOSAI-Extension-Version': extVersion,
    },
  };
}

async function loginAdmin(baseUrl, deviceId = 'adm-prof-1') {
  const fp = `fp-${deviceId}`;
  const res = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: 'admin',
      password: 'Admin@123',
      deviceId,
      workstationName: 'IT-ADMIN-PROFILES',
      browserFamily: 'Chrome',
      browserVersion: '136.0',
      browserFingerprint: fp,
      enrollmentKey: 'ONEHEALTH-INTRANET-2026',
    }),
  });
  const data = await res.json();
  assert.equal(res.status, 200, `Admin login failed: ${JSON.stringify(data)}`);
  return {
    deviceId,
    accessToken: data.accessToken,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${data.accessToken}`,
      'X-OOSAI-Device-Id': deviceId,
      'X-OOSAI-Browser-Fingerprint': fp,
      'X-OOSAI-Browser': 'Chrome/136.0',
    },
  };
}

describe('Workstream 4: Roaming Doctor Profiles, Non-PHI/LASA Validation & Shared Engine Precedence', () => {
  it('auto-migrates legacy SQLite DBs with doctor_profiles, doctor_pronunciation_rules (CASCADE), and allow_self_service_profiles', () => {
    const tmp = makeTmpDir('oosai-prof-mig-');
    const dbPath = path.join(tmp, 'legacy.sqlite');
    try {
      // Simulate pre-v1.3 SQLite DB lacking allow_self_service_profiles and doctor_* tables
      const rawDb = new DatabaseSync(dbPath);
      rawDb.exec(`
        CREATE TABLE users (
          id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL,
          doctor_id INTEGER, doctor_name TEXT NOT NULL, department TEXT, role TEXT NOT NULL DEFAULT 'DOCTOR',
          active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        );
        CREATE TABLE devices (
          device_id TEXT PRIMARY KEY, user_id INTEGER, username TEXT NOT NULL DEFAULT 'ws',
          workstation_name TEXT NOT NULL, browser_family TEXT NOT NULL, browser_version TEXT NOT NULL,
          browser_fingerprint TEXT NOT NULL, extension_id TEXT, extension_version TEXT, public_key_jwk TEXT,
          status TEXT NOT NULL DEFAULT 'ACTIVE', first_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
          last_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')), revoked_at TEXT
        );
        CREATE TABLE refresh_tokens (
          token_hash TEXT PRIMARY KEY, user_id INTEGER, device_id TEXT NOT NULL,
          browser_fingerprint TEXT NOT NULL, expires_at INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        );
        CREATE TABLE revoked_tokens (jti TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, revoked_at TEXT);
        CREATE TABLE auth_rate_limits (
          bucket_key TEXT PRIMARY KEY, scope TEXT NOT NULL, subject TEXT NOT NULL,
          failure_timestamps_json TEXT NOT NULL DEFAULT '[]', failure_count INTEGER NOT NULL DEFAULT 0,
          locked_until_ms INTEGER NOT NULL DEFAULT 0, last_audit_ms INTEGER NOT NULL DEFAULT 0,
          last_activity_ms INTEGER NOT NULL DEFAULT 0, updated_at TEXT
        );
        CREATE TABLE master_catalog (catalog_type TEXT NOT NULL, item_id TEXT NOT NULL, name TEXT NOT NULL, payload_json TEXT NOT NULL, version INTEGER DEFAULT 1, updated_at TEXT, PRIMARY KEY (catalog_type, item_id));
        CREATE TABLE catalog_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE audit_chain_state (id INTEGER PRIMARY KEY CHECK (id = 1), anchor_after_id INTEGER DEFAULT 0, anchor_hash TEXT DEFAULT 'GENESIS', updated_at TEXT);
        CREATE TABLE audit_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, event_type TEXT NOT NULL, user_id INTEGER, username TEXT, doctor_name TEXT, device_id TEXT, workstation_name TEXT, browser_family TEXT, browser_version TEXT, extension_version TEXT, emr_host TEXT, patient_visit_ref TEXT, filled_count INTEGER DEFAULT 0, unmatched_count INTEGER DEFAULT 0, removed_count INTEGER DEFAULT 0, latency_ms INTEGER DEFAULT 0, metadata_json TEXT, ip_address TEXT, created_at TEXT);
        CREATE TABLE terminology_config (
          id INTEGER PRIMARY KEY CHECK (id = 1), mode TEXT NOT NULL DEFAULT 'LOCAL_PACKS',
          passive_learning_enabled INTEGER NOT NULL DEFAULT 0, server_text_use_llm INTEGER NOT NULL DEFAULT 0,
          auto_apply_threshold REAL NOT NULL DEFAULT 0.92, suggest_threshold REAL NOT NULL DEFAULT 0.78,
          active_release_version INTEGER NOT NULL DEFAULT 1, updated_at TEXT, updated_by TEXT
        );
        INSERT INTO terminology_config (id, mode) VALUES (1, 'LOCAL_PACKS');
      `);
      rawDb.close();

      const db = openDatabase(dbPath, { seedCatalogs: false });
      try {
        const cfg = db.prepare('SELECT allow_self_service_profiles FROM terminology_config WHERE id = 1').get();
        assert.equal(cfg.allow_self_service_profiles, 1);

        // Verify CASCADE delete works cleanly
        db.prepare("INSERT INTO doctor_profiles (profile_id, display_name) VALUES ('dr.cascade', 'Dr. Cascade')").run();
        db.prepare(
          "INSERT INTO doctor_pronunciation_rules (profile_id, from_phrase, to_phrase) VALUES ('dr.cascade', 'sub carinal', 'subcarinal')"
        ).run();
        assert.equal(
          db.prepare("SELECT COUNT(*) AS c FROM doctor_pronunciation_rules WHERE profile_id = 'dr.cascade'").get().c,
          1
        );
        db.prepare("DELETE FROM doctor_profiles WHERE profile_id = 'dr.cascade'").run();
        assert.equal(
          db.prepare("SELECT COUNT(*) AS c FROM doctor_pronunciation_rules WHERE profile_id = 'dr.cascade'").get().c,
          0
        );
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('validates profileIds, scrypt PIN hashing, signed HMAC profileTokens, non-PHI & ISMP LASA guards', () => {
    assert.equal(normalizeProfileId('Dr.Sharma'), 'dr.sharma');
    assert.equal(normalizeProfileId('emp_1042-rad'), 'emp_1042-rad');
    for (const bad of ['', 'a', 'dr sharma', '../etc', 'dr..sharma', 'bad@id', 'x'.repeat(49)]) {
      assert.equal(normalizeProfileId(bad), null, `Expected "${bad}" to be rejected`);
    }

    const hash = hashProfilePin('4829');
    assert.ok(hash.includes(':') && !hash.includes('4829'));
    assert.equal(verifyProfilePin('4829', hash), true);
    assert.equal(verifyProfilePin('4828', hash), false);
    assert.equal(verifyProfilePin('', hash), false);

    const secret = 'test-secret-0123456789abcdef0123456789abcdef';
    const tok = signProfileToken({ profileId: 'dr.sharma', deviceId: 'ws-1', pinHash: hash }, secret, 300);
    assert.equal(
      verifyProfileToken(tok, secret, { expectedProfileId: 'dr.sharma', expectedDeviceId: 'ws-1', currentPinHash: hash }).valid,
      true
    );
    assert.equal(
      verifyProfileToken(tok, secret, { expectedProfileId: 'dr.other', expectedDeviceId: 'ws-1', currentPinHash: hash }).code,
      'PROFILE_TOKEN_MISMATCH'
    );
    assert.equal(
      verifyProfileToken(tok, secret, { expectedProfileId: 'dr.sharma', expectedDeviceId: 'ws-2', currentPinHash: hash }).code,
      'PROFILE_TOKEN_DEVICE_MISMATCH'
    );
    assert.equal(
      verifyProfileToken(tok, secret, { expectedProfileId: 'dr.sharma', expectedDeviceId: 'ws-1', currentPinHash: '' }).code,
      'PROFILE_TOKEN_REVOKED'
    );
    assert.equal(
      verifyProfileToken(tok, 'wrong-secret', { expectedProfileId: 'dr.sharma', expectedDeviceId: 'ws-1' }).code,
      'PROFILE_TOKEN_INVALID'
    );

    // Valid clinical phrases (including slashes, hyphens, apostrophes)
    for (const [from, to] of [
      ['sub carinal', 'subcarinal'],
      ['status post', 's/p'],
      ['rule out', 'r/o'],
      ['parkinsons disease', "Parkinson's disease"],
      ['non small cell', 'non-small-cell'],
      ['copd', 'COPD'],
    ]) {
      const r = validatePersonalPronunciationRule(from, to);
      assert.equal(r.ok, true, `Expected valid rule "${from}" -> "${to}" to pass, got ${JSON.stringify(r)}`);
    }

    // Strict non-PHI & safety rejections
    const blocked = [
      ['dolo 650', 'dolo', 'PHI_CONTAINS_DIGITS'],
      ['phone 9876543210', 'contact', 'PHI_CONTAINS_DIGITS'],
      ['doc@hospital.org', 'doctor', 'PHI_EMAIL_OR_URL'],
      ['https://pacs.local', 'pacs', 'PHI_EMAIL_OR_URL'],
      ['mrn alpha', 'alpha', 'PHI_IDENTIFIER_PATTERN'],
      ['uhid code', 'code', 'PHI_IDENTIFIER_PATTERN'],
      ['Mr. Rajesh', 'Rakesh', 'PHI_PERSON_SALUTATION'],
      ['son of ramesh', 'ramesh', 'PHI_PERSON_RELATION'],
      ['a'.repeat(81), 'pleural', 'PHI_PHRASE_TOO_LONG'],
      ['foo_bar', 'foobar', 'PHI_INVALID_CHARACTERS'],
      ['no fever', 'fever', 'NEGATION_GUARD_VIOLATION'],
      ['hydralazine', 'hydroxyzine', 'LASA_RULE_BLOCKED'],
      ['left', 'right', 'LASA_RULE_BLOCKED'],
      ['hypertension', 'hypotension', 'LASA_RULE_BLOCKED'],
      ['metformin', 'metronidazole', 'LASA_RULE_BLOCKED'],
      ['pleural', 'pleural', 'RULE_IDENTICAL'],
    ];
    for (const [from, to, expectedCode] of blocked) {
      const r = validatePersonalPronunciationRule(from, to);
      assert.equal(r.ok, false, `Expected "${from}" -> "${to}" to fail`);
      assert.equal(r.code, expectedCode, `Expected ${expectedCode} for "${from}" -> "${to}", got ${r.code}`);
    }
  });

  it('supports end-to-end roaming across two workstations, PIN rate-limit lockout, ETag 304, 500-rule cap, audio 415, and IT Admin controls', async () => {
    const tmp = makeTmpDir('oosai-prof-e2e-');
    const app = createBackendServer({
      port: 0,
      dataDir: tmp,
      dbPath: path.join(tmp, 'profiles.sqlite'),
      seedDemoUsers: true,
    });
    await app.start();
    const baseUrl = `http://127.0.0.1:${app.server.address().port}`;

    try {
      const ws1 = await enrollWorkstation(baseUrl, 'ws-roam-1', 'OPD-ROOM-01');
      const ws2 = await enrollWorkstation(baseUrl, 'ws-roam-2', 'RAD-ROOM-02');
      const adm = await loginAdmin(baseUrl);

      // 1. Unauthenticated requests rejected with 401
      const unauth = await fetch(`${baseUrl}/api/v1/profiles`);
      assert.equal(unauth.status, 401);

      // 2. Non-admin workstation blocked from /api/v1/admin/profiles
      const wsAdmin = await fetch(`${baseUrl}/api/v1/admin/profiles`, { headers: ws1.headers });
      assert.equal(wsAdmin.status, 403);
      assert.equal((await wsAdmin.json()).code, 'ADMIN_REQUIRED');

      // 3. Initial list shows allowSelfService: true, empty profiles
      const list0 = await (await fetch(`${baseUrl}/api/v1/profiles`, { headers: ws1.headers })).json();
      assert.equal(list0.allowSelfService, true);
      assert.deepEqual(list0.profiles, []);

      // 4. Doctor self-creates PIN-protected profile on Workstation 1
      const sel1Res = await fetch(`${baseUrl}/api/v1/profiles/select`, {
        method: 'POST',
        headers: ws1.headers,
        body: JSON.stringify({
          profileId: 'dr.sharma',
          displayName: 'Dr. Rajesh Sharma',
          specialtyPack: 'radiology',
          pin: '4829',
          createIfMissing: true,
        }),
      });
      assert.equal(sel1Res.status, 200);
      const sel1 = await sel1Res.json();
      assert.equal(sel1.ok, true);
      assert.equal(sel1.created, true);
      assert.ok(sel1.profileToken);
      assert.equal(sel1.profile.hasPin, true);
      assert.equal(sel1.profile.profileId, 'dr.sharma');
      assert.equal(sel1.termsVersion, 1);

      // 5. Missing profile token on /rules -> 401; wrong workstation using ws1's profileToken -> 401!
      const noTokRes = await fetch(`${baseUrl}/api/v1/profiles/dr.sharma/rules`, { headers: ws1.headers });
      assert.equal(noTokRes.status, 401);
      const crossDeviceRes = await fetch(`${baseUrl}/api/v1/profiles/dr.sharma/rules`, {
        headers: { ...ws2.headers, 'X-OOSAI-Profile-Token': sel1.profileToken },
      });
      assert.equal(crossDeviceRes.status, 401);
      assert.equal((await crossDeviceRes.json()).code, 'PROFILE_TOKEN_DEVICE_MISMATCH');

      // 6. Save single personal rule on PC #1 + verify LASA & PHI rejection + audio 415 enforcement
      const put1Res = await fetch(`${baseUrl}/api/v1/profiles/dr.sharma/rules`, {
        method: 'PUT',
        headers: { ...ws1.headers, 'X-OOSAI-Profile-Token': sel1.profileToken },
        body: JSON.stringify({ from: 'sub carinal', to: 'subcarinal', source: 'inline_edit' }),
      });
      assert.equal(put1Res.status, 200);
      const put1 = await put1Res.json();
      assert.equal(put1.ok, true);
      assert.equal(put1.termsVersion, 2);
      assert.equal(put1.rules.length, 1);
      assert.equal(put1.rules[0].from, 'sub carinal');
      assert.equal(put1.rules[0].to, 'subcarinal');

      // Single LASA rule rejected with 400
      const lasaPut = await fetch(`${baseUrl}/api/v1/profiles/dr.sharma/rules`, {
        method: 'PUT',
        headers: { ...ws1.headers, 'X-OOSAI-Profile-Token': sel1.profileToken },
        body: JSON.stringify({ from: 'hydralazine', to: 'hydroxyzine' }),
      });
      assert.equal(lasaPut.status, 400);
      assert.equal((await lasaPut.json()).code, 'LASA_RULE_BLOCKED');

      // Bulk PUT saves valid rules and warns on LASA/PHI without saving unsafe ones
      const bulkRes = await fetch(`${baseUrl}/api/v1/profiles/dr.sharma/rules`, {
        method: 'PUT',
        headers: { ...ws1.headers, 'X-OOSAI-Profile-Token': sel1.profileToken },
        body: JSON.stringify({
          rules: [
            { from: 'status post', to: 's/p', source: 'manual' },
            { from: 'left', to: 'right' },
            { from: 'patient 12345', to: 'patient' },
          ],
        }),
      });
      assert.equal(bulkRes.status, 200);
      const bulk = await bulkRes.json();
      assert.equal(bulk.savedCount, 1);
      assert.equal(bulk.skippedCount, 2);
      assert.equal(bulk.rules.length, 2);
      assert.equal(bulk.warnings.length, 2);
      assert.ok(bulk.warnings.some((w) => w.code === 'LASA_RULE_BLOCKED'));
      assert.ok(bulk.warnings.some((w) => w.code === 'PHI_CONTAINS_DIGITS'));

      // Strict 415 AUDIO_FORBIDDEN check on PATCH & PUT
      const audioPatch = await fetch(`${baseUrl}/api/v1/admin/profiles/dr.sharma`, {
        method: 'PATCH',
        headers: adm.headers,
        body: JSON.stringify({ audioBase64: 'UklGRiQAAABXQVZFZm10' }),
      });
      assert.equal(audioPatch.status, 415);
      assert.equal((await audioPatch.json()).code, 'AUDIO_FORBIDDEN');

      // 7. Doctor moves to PC #2, authenticates with PIN, receives all personal rules, and ETag 304 works!
      const sel2Res = await fetch(`${baseUrl}/api/v1/profiles/select`, {
        method: 'POST',
        headers: ws2.headers,
        body: JSON.stringify({ profileId: 'dr.sharma', pin: '4829' }),
      });
      assert.equal(sel2Res.status, 200);
      const sel2 = await sel2Res.json();
      assert.equal(sel2.created, false);
      assert.equal(sel2.rules.length, 2);
      assert.ok(sel2.etag);

      const rules200 = await fetch(`${baseUrl}/api/v1/profiles/dr.sharma/rules`, {
        headers: { ...ws2.headers, 'X-OOSAI-Profile-Token': sel2.profileToken },
      });
      assert.equal(rules200.status, 200);
      const etag = rules200.headers.get('etag');
      assert.ok(etag);

      const rules304 = await fetch(`${baseUrl}/api/v1/profiles/dr.sharma/rules`, {
        headers: {
          ...ws2.headers,
          'X-OOSAI-Profile-Token': sel2.profileToken,
          'If-None-Match': etag,
        },
      });
      assert.equal(rules304.status, 304);

      // 8. Delete rule bumps termsVersion & invalidates old ETag
      const delId = sel2.rules[0].id;
      const delRes = await fetch(`${baseUrl}/api/v1/profiles/dr.sharma/rules/${delId}`, {
        method: 'DELETE',
        headers: { ...ws1.headers, 'X-OOSAI-Profile-Token': sel1.profileToken },
      });
      assert.equal(delRes.status, 200);
      const delData = await delRes.json();
      assert.equal(delData.rules.length, 1);
      assert.ok(delData.termsVersion > sel2.termsVersion);

      const rulesAfterDel = await fetch(`${baseUrl}/api/v1/profiles/dr.sharma/rules`, {
        headers: {
          ...ws2.headers,
          'X-OOSAI-Profile-Token': sel2.profileToken,
          'If-None-Match': etag,
        },
      });
      assert.equal(rulesAfterDel.status, 200);
      assert.equal((await rulesAfterDel.json()).rules.length, 1);

      // 9. Verify DOCTOR_TERM_UPDATED audit log has ZERO clinical phrases and valid hash chain
      const auditRows = app.db
        .prepare("SELECT event_type, metadata_json FROM audit_logs WHERE event_type = 'DOCTOR_TERM_UPDATED'")
        .all();
      assert.ok(auditRows.length >= 2);
      for (const row of auditRows) {
        assert.ok(!String(row.metadata_json).includes('subcarinal'), 'Audit metadata must never log rule phrases');
        assert.ok(!String(row.metadata_json).includes('4829'), 'Audit metadata must never log PIN');
      }
      assert.equal(verifyAuditChain(app.db).valid, true);

      // 10. PIN brute-force rate limiter: 5 failed attempts -> 15 min lockout (6th attempt with RIGHT PIN returns 429!)
      for (let i = 1; i <= 5; i++) {
        const badPinRes = await fetch(`${baseUrl}/api/v1/profiles/select`, {
          method: 'POST',
          headers: ws2.headers,
          body: JSON.stringify({ profileId: 'dr.sharma', pin: '9999' }),
        });
        assert.equal(badPinRes.status, 401);
        const body = await badPinRes.json();
        assert.equal(body.code, 'INVALID_PIN');
        if (i === 5) assert.equal(body.locked, true);
      }

      const lockedRes = await fetch(`${baseUrl}/api/v1/profiles/select`, {
        method: 'POST',
        headers: ws2.headers,
        body: JSON.stringify({ profileId: 'dr.sharma', pin: '4829' }),
      });
      assert.equal(lockedRes.status, 429);
      assert.ok(Number(lockedRes.headers.get('retry-after')) >= 60);
      assert.equal((await lockedRes.json()).code, 'PROFILE_PIN_LOCKED');

      // 11. Admin Reset PIN clears PIN, clears lockout, AND invalidates old profileToken!
      const resetRes = await fetch(`${baseUrl}/api/v1/admin/profiles/dr.sharma`, {
        method: 'PATCH',
        headers: adm.headers,
        body: JSON.stringify({ resetPin: true }),
      });
      assert.equal(resetRes.status, 200);
      assert.equal((await resetRes.json()).profile.hasPin, false);

      // Old token issued before PIN reset is immediately revoked
      const staleTokRes = await fetch(`${baseUrl}/api/v1/profiles/dr.sharma/rules`, {
        headers: { ...ws1.headers, 'X-OOSAI-Profile-Token': sel1.profileToken },
      });
      assert.equal(staleTokRes.status, 401);
      assert.equal((await staleTokRes.json()).code, 'PROFILE_TOKEN_REVOKED');

      // Re-selecting after reset succeeds without PIN (lockout cleared!)
      const unlockedRes = await fetch(`${baseUrl}/api/v1/profiles/select`, {
        method: 'POST',
        headers: ws2.headers,
        body: JSON.stringify({ profileId: 'dr.sharma' }),
      });
      assert.equal(unlockedRes.status, 200);
      const freshSel = await unlockedRes.json();

      // 12. Admin Disable / Enable profile & Self-service toggle
      const disableRes = await fetch(`${baseUrl}/api/v1/admin/profiles/dr.sharma`, {
        method: 'PATCH',
        headers: adm.headers,
        body: JSON.stringify({ status: 'DISABLED' }),
      });
      assert.equal(disableRes.status, 200);
      const disabledUse = await fetch(`${baseUrl}/api/v1/profiles/dr.sharma/rules`, {
        headers: { ...ws2.headers, 'X-OOSAI-Profile-Token': freshSel.profileToken },
      });
      assert.equal(disabledUse.status, 403);
      assert.equal((await disabledUse.json()).code, 'PROFILE_DISABLED');

      await fetch(`${baseUrl}/api/v1/admin/profiles/dr.sharma`, {
        method: 'PATCH',
        headers: adm.headers,
        body: JSON.stringify({ status: 'ACTIVE' }),
      });

      const settingsRes = await fetch(`${baseUrl}/api/v1/admin/profiles/settings`, {
        method: 'PUT',
        headers: adm.headers,
        body: JSON.stringify({ allowSelfServiceProfiles: false }),
      });
      assert.equal(settingsRes.status, 200);
      assert.equal((await settingsRes.json()).allowSelfServiceProfiles, false);

      const blockedSelf = await fetch(`${baseUrl}/api/v1/profiles/select`, {
        method: 'POST',
        headers: ws1.headers,
        body: JSON.stringify({ profileId: 'dr.selfblocked', displayName: 'Blocked', createIfMissing: true }),
      });
      assert.equal(blockedSelf.status, 403);
      assert.equal((await blockedSelf.json()).code, 'SELF_SERVICE_DISABLED');

      // Admin can still create profiles even when self-service is disabled
      const adminCreate = await fetch(`${baseUrl}/api/v1/admin/profiles`, {
        method: 'POST',
        headers: adm.headers,
        body: JSON.stringify({ profileId: 'dr.patel', displayName: 'Dr. Anita Patel', specialtyPack: 'cardiology' }),
      });
      assert.equal(adminCreate.status, 201);

      // 13. Enforce MAX_PERSONAL_RULES = 500 cap
      const patelSel = await (
        await fetch(`${baseUrl}/api/v1/profiles/select`, {
          method: 'POST',
          headers: ws1.headers,
          body: JSON.stringify({ profileId: 'dr.patel' }),
        })
      ).json();

      const words = Array.from({ length: MAX_PERSONAL_RULES }, (_, i) => {
        // Pure alphabetic unique words (no digits!)
        const a = String.fromCharCode(97 + Math.floor(i / 676) % 26);
        const b = String.fromCharCode(97 + Math.floor(i / 26) % 26);
        const c = String.fromCharCode(97 + (i % 26));
        return { from: `spoken ${a}${b}${c}`, to: `target ${a}${b}${c}` };
      });
      const fill500 = await fetch(`${baseUrl}/api/v1/profiles/dr.patel/rules`, {
        method: 'PUT',
        headers: { ...ws1.headers, 'X-OOSAI-Profile-Token': patelSel.profileToken },
        body: JSON.stringify({ rules: words }),
      });
      assert.equal(fill500.status, 200);
      assert.equal((await fill500.json()).rules.length, MAX_PERSONAL_RULES);

      const overflow501 = await fetch(`${baseUrl}/api/v1/profiles/dr.patel/rules`, {
        method: 'PUT',
        headers: { ...ws1.headers, 'X-OOSAI-Profile-Token': patelSel.profileToken },
        body: JSON.stringify({ from: 'overflow phrase', to: 'overflow target' }),
      });
      assert.equal(overflow501.status, 400);
      assert.equal((await overflow501.json()).code, 'MAX_RULES_EXCEEDED');
    } finally {
      await app.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('applies Personal > Hospital IT Specialty Packs > Built-in precedence in refineTranscriptLocally while preserving LASA safety and prepending up to 30 personal Whisper prompt terms', () => {
    const hospitalBundle = {
      version: 2,
      config: { mode: 'LOCAL_PACKS', autoApplyThreshold: 0.92, suggestThreshold: 0.78 },
      packs: [
        {
          packKey: 'radiology',
          displayName: 'Radiology',
          enabled: true,
          promptTerms: ['cardiomegaly', 'atelectasis', 'pneumothorax'],
        },
        {
          packKey: 'custom-hospital',
          displayName: 'Hospital Custom',
          enabled: true,
          promptTerms: ['subcarinal'],
        },
      ],
      routingRules: [],
      rules: [
        // Hospital overrides built-in "new monia" -> "hospital pneumonia"
        { packKey: 'radiology', ruleType: 'exact', from: 'new monia', to: 'hospital pneumonia', source: 'admin' },
        // Hospital defines "plural effusion" -> "pleural effusion"
        { packKey: 'custom-hospital', ruleType: 'exact', from: 'plural effusion', to: 'pleural effusion', source: 'admin' },
      ],
      lasaBlocklist: [],
    };

    // 1. Hospital IT overrides Built-in when no personal rule conflicts
    const rHospital = refineTranscriptLocally('Suspected new monia and plural effusion.', {
      bundle: hospitalBundle,
      primaryPack: 'radiology',
      activePackKeys: ['radiology', 'custom-hospital'],
    });
    assert.equal(rHospital.text, 'Suspected hospital pneumonia and pleural effusion.');

    // 2. Personal Rules override BOTH Hospital IT Specialty Packs and Built-in Rules!
    const personalRules = [
      { from: 'new monia', to: 'lobar pneumonia' },
      { from: 'plural effusion', to: 'bilateral pleural effusion' },
      { from: 'my custom term', to: 'spondylolisthesis' },
      // Malicious/accidental LASA personal rule MUST NOT silently flip!
      { from: 'hydralazine', to: 'hydroxyzine' },
      { from: 'left', to: 'right' },
    ];
    const rPersonal = refineTranscriptLocally(
      'Suspected new monia with plural effusion and my custom term. Give hydralazine on left side.',
      {
        bundle: hospitalBundle,
        primaryPack: 'radiology',
        activePackKeys: ['radiology', 'custom-hospital'],
        personalRules,
      }
    );
    assert.ok(rPersonal.text.includes('lobar pneumonia'), `Personal rule should override hospital pack: ${rPersonal.text}`);
    assert.ok(rPersonal.text.includes('bilateral pleural effusion'));
    assert.ok(rPersonal.text.includes('spondylolisthesis'));
    assert.ok(rPersonal.text.includes('hydralazine'), 'LASA guard must NEVER silently flip hydralazine -> hydroxyzine');
    assert.ok(rPersonal.text.includes('left side'), 'LASA guard must NEVER silently flip left -> right');
    assert.ok(rPersonal.lasaProtected.some((l) => l.from.toLowerCase() === 'hydralazine'));
    assert.ok(rPersonal.lasaProtected.some((l) => l.from.toLowerCase() === 'left'));

    // Also verify overlay onto pre-compiled index AND OFF mode LASA protection
    const prebuiltIdx = buildTerminologyIndex(hospitalBundle, {
      primaryPack: 'radiology',
      activePackKeys: ['radiology', 'custom-hospital'],
    });
    const rOverlay = refineTranscriptLocally('Check new monia and hydralazine.', {
      index: prebuiltIdx,
      personalRules,
    });
    assert.equal(rOverlay.text, 'Check lobar pneumonia and hydralazine.');

    const rOff = refineTranscriptLocally('Check new monia and hydralazine.', {
      mode: 'OFF',
      personalRules,
    });
    assert.equal(rOff.text, 'Check lobar pneumonia and hydralazine.');
    assert.ok(rOff.lasaProtected.some((l) => l.from.toLowerCase() === 'hydralazine'));

    // 3. Whisper prompt boost prepends up to 30 unique personal target words at the front of the prompt budget!
    const manyPersonal = Array.from({ length: 40 }, (_, i) => ({
      from: `p${i}`,
      to: `DocTerm${String.fromCharCode(65 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}`,
    }));
    // Add a duplicate (different case) to confirm deduplication
    manyPersonal.unshift({ from: 'dup', to: 'doctermaa' });

    const promptBasic = buildWhisperVocabularyPrompt(DEFAULT_TERM_CORRECTIONS, 1200, {
      personalRules: manyPersonal,
    });
    assert.ok(promptBasic.startsWith('Clinical and radiology dictation: doctermaa, DocTermBa,'), promptBasic);
    // 31st unique personal term (index 31 in unique order -> DocTermEb) must NOT be included before default terms!
    const thirtyFirst = manyPersonal[MAX_PERSONAL_PROMPT_TERMS + 1].to;
    assert.ok(!promptBasic.includes(thirtyFirst), `Must cap personal prompt terms at 30, unexpectedly found ${thirtyFirst}`);

    const promptSpec = buildSpecialtyWhisperPrompt(
      hospitalBundle,
      { primaryPack: 'radiology', primaryDisplayName: 'Radiology', activePackKeys: ['radiology', 'custom-hospital'] },
      [],
      220,
      { personalRules: [{ from: 'spondy', to: 'Spondylolisthesis' }, { from: 'subc', to: 'Subcarinal' }] }
    );
    assert.ok(
      promptSpec.startsWith('Radiology clinical dictation: Spondylolisthesis, Subcarinal, cardiomegaly'),
      `Personal terms must appear at the front of specialty Whisper prompt: ${promptSpec}`
    );
    assert.ok(promptSpec.length <= 220);
  });
});
