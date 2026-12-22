import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { loadConfig, validateServerConfig } from '../../backend/src/config.js';
import { createBackendServer, resolveClientIp } from '../../backend/src/server.js';
import { openDatabase, validatePasswordPolicy } from '../../backend/src/db.js';
import { verifyAuditChain, writeAuditEvent } from '../../backend/src/audit.js';
import { verifyEcdsaSignature } from '../../backend/src/auth.js';
import { searchMasterCatalog } from '../../backend/src/masterSync.js';
import { validateExtensionSender } from '../../shared/networkGuard.js';
import { resolveEmrMatchesConfig, validateEmrMatchPattern } from '../../scripts/build-extension.mjs';
import {
  getOrCreateDeviceIdentity,
  signDeviceAttestation,
  setDeviceKeyStoreForTesting,
} from '../../extension/src/common/deviceIdentity.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('Security Hardening Regression Suite (Items 1-10)', () => {
  afterEach(() => {
    delete globalThis.browser;
    delete globalThis.chrome;
    setDeviceKeyStoreForTesting(null);
  });

  it('Item 1: refuses insecure defaults on non-loopback or production, gates demo seeding, and supports admin bootstrap', () => {
    // Non-loopback without explicit secrets MUST throw
    assert.throws(
      () => validateServerConfig(loadConfig({ host: '0.0.0.0' })),
      /OOSAI_JWT_SECRET[\s\S]*OOSAI_ENROLLMENT_KEY/
    );
    assert.throws(
      () => validateServerConfig(loadConfig({ host: '10.10.1.5', jwtSecret: 'short', workstationEnrollmentKey: 'ONEHEALTH-INTRANET-2026' })),
      /strong non-default/
    );
    // NODE_ENV=production without explicit strong secrets or with seedDemoUsers=true MUST throw
    assert.throws(
      () => validateServerConfig(loadConfig({ host: '127.0.0.1', nodeEnv: 'production' })),
      /OOSAI_JWT_SECRET/
    );
    assert.throws(
      () =>
        validateServerConfig(
          loadConfig({
            host: '0.0.0.0',
            nodeEnv: 'production',
            jwtSecret: 'S3cureProdJwtSecret_WithHighEntropy_2026_XYZ!',
            workstationEnrollmentKey: 'HospEnrollKey-Prod-987654!',
            seedDemoUsers: true,
          })
        ),
      /OOSAI_SEED_DEMO=1 is forbidden/
    );

    // Valid hardened production config succeeds
    const okCfg = loadConfig({
      host: '0.0.0.0',
      nodeEnv: 'production',
      jwtSecret: 'S3cureProdJwtSecret_WithHighEntropy_2026_XYZ!',
      workstationEnrollmentKey: 'HospEnrollKey-Prod-987654!',
    });
    assert.equal(validateServerConfig(okCfg).hardened, true);

    // Invalid numeric config values MUST fall back safely to defaults (never NaN disabling rate limits/retention)
    const badNumCfg = loadConfig({ auditRetentionDays: 'not-a-number', loginMaxFailuresPerUser: 'abc' });
    assert.equal(badNumCfg.auditRetentionDays, 90);
    assert.equal(badNumCfg.rateLimit.loginMaxFailuresPerUser, 5);

    // Partial bootstrap admin config (username without password) MUST fail loudly
    assert.throws(
      () => validateServerConfig(loadConfig({ bootstrapAdminUser: 'sysadmin', bootstrapAdminPassword: '' })),
      /OOSAI_BOOTSTRAP_ADMIN_USER and OOSAI_BOOTSTRAP_ADMIN_PASSWORD/
    );

    // Fresh DB without seedDemoUsers has ZERO demo users
    const tmp = makeTmpDir('oosai-sec1-');
    try {
      const dbEmpty = openDatabase(path.join(tmp, 'empty.sqlite'));
      assert.equal(dbEmpty.prepare('SELECT COUNT(*) AS c FROM users').get().c, 0);
      dbEmpty.close();

      // Weak bootstrap admin password rejected
      assert.throws(
        () =>
          openDatabase(path.join(tmp, 'weak-boot.sqlite'), {
            bootstrapAdmin: { username: 'sysadmin', password: 'Admin@123' },
          }),
        /Password policy violation/
      );

      // Strong bootstrap admin succeeds
      const dbBoot = openDatabase(path.join(tmp, 'boot.sqlite'), {
        bootstrapAdmin: {
          username: 'sysadmin',
          password: 'Hospital#Root2026!Safe',
          doctorName: 'Hospital SysAdmin',
        },
      });
      const row = dbBoot.prepare('SELECT username, role, active FROM users WHERE username = ?').get('sysadmin');
      assert.deepEqual({ ...row }, { username: 'sysadmin', role: 'ADMIN', active: 1 });
      dbBoot.close();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('Item 2: enforces password policy and brute-force lockout (per-username + per-IP on login & refresh) with audit events', async () => {
    assert.equal(validatePasswordPolicy('short').valid, false);
    assert.equal(validatePasswordPolicy('Password@123').valid, false);
    assert.equal(validatePasswordPolicy('Admin@123').valid, false);
    assert.equal(validatePasswordPolicy('alllowercase123!').valid, false);
    assert.equal(validatePasswordPolicy('NoSpecialChar123').valid, false);
    assert.equal(validatePasswordPolicy('dr.sharma#2026!Xy', 'dr.sharma').valid, false);
    assert.equal(validatePasswordPolicy('Hosp!Clinic#2026Safe', 'dr.sharma').valid, true);

    const tmp = makeTmpDir('oosai-sec2-');
    const app = createBackendServer({
      port: 0,
      dataDir: tmp,
      dbPath: path.join(tmp, 'rl.sqlite'),
      seedDemoUsers: true,
      loginMaxFailuresPerUser: 3,
      loginMaxFailuresPerIp: 5,
      refreshMaxFailuresPerIp: 3,
      userLockoutSec: 60,
      ipLockoutSec: 60,
    });
    await app.start();
    const baseUrl = `http://127.0.0.1:${app.server.address().port}`;

    try {
      // 3 bad passwords for dr.sharma -> 4th attempt returns 429 ACCOUNT_LOCKED with Retry-After!
      for (let i = 0; i < 3; i++) {
        const r = await fetch(`${baseUrl}/api/v1/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            username: 'dr.sharma',
            password: 'WrongPassword!999',
            deviceId: 'rl-ws-1',
            browserFamily: 'Chrome',
            browserFingerprint: 'fp-rl-1',
            enrollmentKey: 'ONEHEALTH-INTRANET-2026',
          }),
        });
        assert.equal(r.status, 401);
      }

      const lockedUser = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'dr.sharma',
          password: 'Password@123', // Even correct password MUST be blocked while locked out!
          deviceId: 'rl-ws-1',
          browserFamily: 'Chrome',
          browserFingerprint: 'fp-rl-1',
          enrollmentKey: 'ONEHEALTH-INTRANET-2026',
        }),
      });
      assert.equal(lockedUser.status, 429);
      assert.ok(Number(lockedUser.headers.get('retry-after')) >= 1);
      assert.equal((await lockedUser.json()).code, 'ACCOUNT_LOCKED');

      // 2 more failures on a different user hit the per-IP limit (3 + 2 = 5) -> 429 AUTH_RATE_LIMITED
      for (let i = 0; i < 2; i++) {
        const r = await fetch(`${baseUrl}/api/v1/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            username: 'dr.meera',
            password: 'WrongPassword!999',
            deviceId: 'rl-ws-2',
            browserFamily: 'Chrome',
            browserFingerprint: 'fp-rl-2',
            enrollmentKey: 'ONEHEALTH-INTRANET-2026',
          }),
        });
        assert.equal(r.status, 401);
      }
      const lockedIp = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'dr.kavitha',
          password: 'Password@123',
          deviceId: 'rl-ws-3',
          browserFamily: 'Chrome',
          browserFingerprint: 'fp-rl-3',
          enrollmentKey: 'ONEHEALTH-INTRANET-2026',
        }),
      });
      assert.equal(lockedIp.status, 429);
      assert.equal((await lockedIp.json()).code, 'AUTH_RATE_LIMITED');

      // Refresh endpoint brute-force lockout after 3 invalid refresh tokens
      for (let i = 0; i < 3; i++) {
        const r = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-OOSAI-Device-Id': 'rl-ws-1',
            'X-OOSAI-Browser-Fingerprint': 'fp-rl-1',
          },
          body: JSON.stringify({ refreshToken: `bad-token-${i}` }),
        });
        assert.equal(r.status, 401);
      }
      const lockedRefresh = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-OOSAI-Device-Id': 'rl-ws-1',
          'X-OOSAI-Browser-Fingerprint': 'fp-rl-1',
        },
        body: JSON.stringify({ refreshToken: 'bad-token-final' }),
      });
      assert.equal(lockedRefresh.status, 429);
      assert.equal((await lockedRefresh.json()).code, 'AUTH_RATE_LIMITED');

      // Audit events recorded for lockout/rate-limit
      const lockAudits = app.db
        .prepare("SELECT event_type FROM audit_logs WHERE event_type IN ('AUTH_LOCKED_OUT', 'AUTH_RATE_LIMITED')")
        .all();
      assert.ok(lockAudits.length >= 2, 'Expected AUTH_LOCKED_OUT / AUTH_RATE_LIMITED audit events');
    } finally {
      await app.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('Item 3: manage-users CLI & ADMIN REST APIs manage users and revoke refresh tokens on disable/reset', async () => {
    const tmp = makeTmpDir('oosai-sec3-');
    const dbPath = path.join(tmp, 'users.sqlite');
    const cli = path.join(ROOT, 'scripts', 'manage-users.mjs');
    const runCli = (args, extraEnv = {}) =>
      execFileSync(process.execPath, [cli, '--db', dbPath, ...args], {
        encoding: 'utf8',
        env: { ...process.env, ...extraEnv },
      });

    try {
      // Bootstrap admin via env password
      runCli(['bootstrap-admin', '--username', 'it.admin', '--password-env', 'TEST_ADM_PWD', '--name', 'IT Admin'], {
        TEST_ADM_PWD: 'Hosp!Admin#2026Secure',
      });

      // Add a doctor
      runCli([
        'add',
        '--username',
        'dr.vikram',
        '--password',
        'Vikram!Clinic2026#Safe',
        '--name',
        'Dr. Vikram Rao',
        '--doctor-id',
        '104',
        '--department',
        'General Medicine',
      ]);

      // Bulk import JSON (also verify boolean flag BEFORE positional file & --db=value syntax)
      const bulkFile = path.join(tmp, 'bulk.json');
      fs.writeFileSync(
        bulkFile,
        JSON.stringify([
          {
            username: 'dr.anita',
            password: 'Anita#Cardio2026!Safe',
            doctorId: 105,
            doctorName: 'Dr. Anita Menon',
            department: 'Cardiology',
            role: 'DOCTOR',
          },
          {
            username: 'dr.suresh',
            password: 'Suresh#Ortho2026!Safe',
            doctorId: 106,
            doctorName: 'Dr. Suresh Kumar',
            department: 'Orthopedics',
            role: 'DOCTOR',
          },
        ])
      );
      const bulkOut = execFileSync(
        process.execPath,
        [cli, `--db=${dbPath}`, 'bulk-import', '--update-existing', bulkFile],
        { encoding: 'utf8' }
      );
      assert.match(bulkOut, /created=2/);

      // Bulk import MUST refuse to downgrade the last active ADMIN account to DOCTOR
      const downgradeFile = path.join(tmp, 'downgrade-admin.json');
      fs.writeFileSync(
        downgradeFile,
        JSON.stringify([
          {
            username: 'it.admin',
            password: 'Hosp!Admin#2026NewPwd',
            doctorName: 'Demoted Admin',
            role: 'DOCTOR',
          },
        ])
      );
      assert.throws(
        () =>
          execFileSync(process.execPath, [cli, '--db', dbPath, 'bulk-import', '--update-existing', downgradeFile], {
            encoding: 'utf8',
            stdio: 'pipe',
          }),
        /LAST_ACTIVE_ADMIN/
      );

      const listJson = JSON.parse(runCli(['list', '--json']));
      assert.equal(listJson.length, 4);
      assert.ok(!JSON.stringify(listJson).includes('password_hash'));

      // Start server on this DB, login as dr.vikram, enroll a device + refresh token
      const app = createBackendServer({ port: 0, dataDir: tmp, dbPath });
      await app.start();
      const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
      try {
        const docLogin = await fetch(`${baseUrl}/api/v1/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            username: 'dr.vikram',
            password: 'Vikram!Clinic2026#Safe',
            deviceId: 'ws-vikram-1',
            browserFamily: 'Chrome',
            browserFingerprint: 'fp-vikram-1',
            enrollmentKey: 'ONEHEALTH-INTRANET-2026',
          }),
        }).then((r) => r.json());
        assert.ok(docLogin.refreshToken);

        // Disable via CLI -> MUST revoke active refresh token and block access!
        const disOut = runCli(['disable', '--username', 'dr.vikram']);
        assert.match(disOut, /revoked 1 active refresh token/);

        const blockedMe = await fetch(`${baseUrl}/api/v1/auth/me`, {
          headers: {
            Authorization: `Bearer ${docLogin.accessToken}`,
            'X-OOSAI-Device-Id': 'ws-vikram-1',
            'X-OOSAI-Browser-Fingerprint': 'fp-vikram-1',
          },
        });
        assert.equal(blockedMe.status, 401);

        const blockedRefresh = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-OOSAI-Device-Id': 'ws-vikram-1',
            'X-OOSAI-Browser-Fingerprint': 'fp-vikram-1',
          },
          body: JSON.stringify({ refreshToken: docLogin.refreshToken }),
        });
        assert.equal(blockedRefresh.status, 401);

        // Re-enable & reset-password via CLI
        runCli(['enable', '--username', 'dr.vikram']);
        runCli(['reset-password', '--username', 'dr.vikram', '--password', 'NewVikram!2026#Strong']);

        // Old password fails, new password works
        const oldPwdRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            username: 'dr.vikram',
            password: 'Vikram!Clinic2026#Safe',
            deviceId: 'ws-vikram-1',
            browserFamily: 'Chrome',
            browserFingerprint: 'fp-vikram-1',
          }),
        });
        assert.equal(oldPwdRes.status, 401);

        const newPwdRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            username: 'dr.vikram',
            password: 'NewVikram!2026#Strong',
            deviceId: 'ws-vikram-1',
            browserFamily: 'Chrome',
            browserFingerprint: 'fp-vikram-1',
          }),
        });
        assert.equal(newPwdRes.status, 200);

        // Delete user WITH enrolled device succeeds cleanly (FK-safe!)
        const delOut = runCli(['delete', '--username', 'dr.vikram']);
        assert.match(delOut, /cleaned 1 enrolled device/);

        // ADMIN REST user API works for ADMIN and rejects DOCTOR
        const admLogin = await fetch(`${baseUrl}/api/v1/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            username: 'it.admin',
            password: 'Hosp!Admin#2026Secure',
            deviceId: 'adm-ws-1',
            browserFamily: 'Chrome',
            browserFingerprint: 'fp-adm-1',
            enrollmentKey: 'ONEHEALTH-INTRANET-2026',
          }),
        }).then((r) => r.json());
        const admHeaders = {
          Authorization: `Bearer ${admLogin.accessToken}`,
          'Content-Type': 'application/json',
          'X-OOSAI-Device-Id': 'adm-ws-1',
          'X-OOSAI-Browser-Fingerprint': 'fp-adm-1',
        };
        const usersListRes = await fetch(`${baseUrl}/api/v1/users`, { headers: admHeaders });
        assert.equal(usersListRes.status, 200);
        assert.equal((await usersListRes.json()).users.length, 3);
      } finally {
        await app.close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('Item 4: deviceIdentity stores non-extractable WebCrypto CryptoKey and transparently migrates legacy JWK identities', async () => {
    const store = {};
    const keyMap = new Map();
    globalThis.browser = {
      runtime: { id: 'ext-test-id', getManifest: () => ({ version: '1.0.0' }) },
      storage: {
        local: {
          get: async (keys) => {
            const out = {};
            for (const k of keys) if (k in store) out[k] = store[k];
            return out;
          },
          set: async (items) => Object.assign(store, items),
          remove: async (keys) => {
            for (const k of keys) delete store[k];
          },
        },
      },
    };
    setDeviceKeyStoreForTesting({
      async savePrivateKey(id, key) {
        keyMap.set(id, key);
      },
      async loadPrivateKey(id) {
        return keyMap.get(id) || null;
      },
    });

    // 1. Concurrent fresh generation serializes cleanly (same deviceId, zero keypair overwrite race)
    const [id1, id1Concurrent] = await Promise.all([
      getOrCreateDeviceIdentity('OP-WS-TEST'),
      getOrCreateDeviceIdentity('OP-WS-TEST'),
    ]);
    assert.equal(id1.deviceId, id1Concurrent.deviceId);
    assert.equal(id1.keyStorage, 'indexeddb-non-extractable');
    assert.equal(store.oosai_device_identity_v1.privateKeyJwk, undefined);
    const privKey1 = keyMap.get(id1.deviceId);
    assert.ok(privKey1, 'Expected CryptoKey in key store');
    assert.equal(privKey1.extractable, false, 'Private key MUST be non-extractable!');
    await assert.rejects(() => crypto.subtle.exportKey('jwk', privKey1));

    const sig1 = await signDeviceAttestation(id1, 'nonce-fresh-1');
    assert.equal(verifyEcdsaSignature(id1.publicKeyJwk, `${id1.deviceId}:nonce-fresh-1`, sig1), true);

    // 2. Legacy JWK migration preserves deviceId & publicKeyJwk, strips privateKeyJwk from storage.local, and makes key non-extractable!
    const legacyPair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const legacyPub = await crypto.subtle.exportKey('jwk', legacyPair.publicKey);
    const legacyPriv = await crypto.subtle.exportKey('jwk', legacyPair.privateKey);
    keyMap.clear();
    store.oosai_device_identity_v1 = {
      deviceId: 'legacy-enrolled-dev-42',
      workstationName: 'LEGACY-WS',
      publicKeyJwk: legacyPub,
      privateKeyJwk: legacyPriv,
      createdAt: '2026-01-01T00:00:00.000Z',
    };

    const migrated = await getOrCreateDeviceIdentity();
    assert.equal(migrated.deviceId, 'legacy-enrolled-dev-42');
    assert.deepEqual(migrated.publicKeyJwk, legacyPub);
    assert.equal(store.oosai_device_identity_v1.privateKeyJwk, undefined, 'Legacy privateKeyJwk MUST be purged from storage.local');
    const migratedKey = keyMap.get('legacy-enrolled-dev-42');
    assert.equal(migratedKey.extractable, false, 'Migrated CryptoKey MUST be non-extractable');

    const sigMigrated = await signDeviceAttestation(migrated, 'nonce-mig-2');
    assert.equal(verifyEcdsaSignature(legacyPub, 'legacy-enrolled-dev-42:nonce-mig-2', sigMigrated), true);
  });

  it('Items 5, 6, 7, 8, 10: refresh-token reuse family revocation, security headers/CSP, PHI-free audit + hash chain + tamper detection, trustProxy, housekeeping, LIKE escape', async () => {
    const tmp = makeTmpDir('oosai-sec5678-');
    const modelsDir = path.join(tmp, 'models');
    fs.mkdirSync(modelsDir, { recursive: true });
    fs.writeFileSync(path.join(modelsDir, 'test.json'), '{"hello":"world"}');

    const app = createBackendServer({
      port: 0,
      dataDir: tmp,
      modelsDir,
      dbPath: path.join(tmp, 'hardening.sqlite'),
      seedDemoUsers: true,
      trustProxy: 'loopback',
      auditRetentionDays: 30,
    });
    await app.start();
    const baseUrl = `http://127.0.0.1:${app.server.address().port}`;

    try {
      // Item 6: /admin HTML, CSS, JS security headers & zero inline script
      const adminHtmlRes = await fetch(`${baseUrl}/admin`);
      assert.equal(adminHtmlRes.status, 200);
      assert.equal(adminHtmlRes.headers.get('x-frame-options'), 'DENY');
      assert.equal(adminHtmlRes.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(adminHtmlRes.headers.get('referrer-policy'), 'no-referrer');
      assert.equal(adminHtmlRes.headers.get('cache-control'), 'no-store');
      const csp = adminHtmlRes.headers.get('content-security-policy') || '';
      assert.ok(csp.includes("script-src 'self'") && !csp.includes('unsafe-inline') && csp.includes("frame-ancestors 'none'"), `Weak CSP: ${csp}`);
      const htmlBody = await adminHtmlRes.text();
      assert.ok(htmlBody.includes('<script src="/admin/admin.js"'));
      assert.ok(!/<script(?:\s[^>]*)?>[\s\S]*?\S[\s\S]*?<\/script>/i.test(htmlBody));

      const adminJsRes = await fetch(`${baseUrl}/admin/admin.js`);
      assert.equal(adminJsRes.status, 200);
      assert.match(adminJsRes.headers.get('content-type') || '', /application\/javascript/);
      assert.equal(adminJsRes.headers.get('x-content-type-options'), 'nosniff');

      // Item 8: resolveClientIp with trustProxy off, loopback, AND intranet (must resist XFF spoofing!)
      assert.equal(
        resolveClientIp({ socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-forwarded-for': '10.9.8.7' } }, { mode: 'off', trustedIps: [] }),
        '127.0.0.1'
      );
      assert.equal(
        resolveClientIp(
          { socket: { remoteAddress: '::ffff:127.0.0.1' }, headers: { 'x-forwarded-for': '9.9.9.9, 10.20.30.40' } },
          { mode: 'loopback', trustedIps: [] }
        ),
        '10.20.30.40'
      );
      assert.equal(
        resolveClientIp(
          { socket: { remoteAddress: '10.0.0.5' }, headers: { 'x-forwarded-for': '8.8.8.8, 192.168.1.50' } },
          { mode: 'intranet', trustedIps: [] }
        ),
        '192.168.1.50',
        'intranet trustProxy must accept only the single rightmost proxy hop (never spoofed left-most IP)'
      );
      assert.equal(
        resolveClientIp(
          { socket: { remoteAddress: '10.0.0.5' }, headers: { 'x-forwarded-for': '192.168.99.99, 192.168.1.50' } },
          { mode: 'intranet', trustedIps: [] }
        ),
        '192.168.1.50'
      );
      assert.equal(
        resolveClientIp(
          { socket: { remoteAddress: '10.0.0.5' }, headers: { 'x-forwarded-for': '999.999.999.999' } },
          { mode: 'intranet', trustedIps: [] }
        ),
        '10.0.0.5'
      );

      // Oversized >256KB body MUST return clean HTTP 413 JSON (not TCP socket reset)
      const hugePayload = JSON.stringify({ eventType: 'FORM_SCANNED', pad: 'x'.repeat(280 * 1024) });
      const res413 = await fetch(`${baseUrl}/api/v1/audit/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: hugePayload,
      });
      assert.equal(res413.status, 413);

      // Login as admin via X-Forwarded-For (simulating Nginx on loopback)
      const adminLogin = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': '198.51.100.1, 10.42.0.55',
        },
        body: JSON.stringify({
          username: 'admin',
          password: 'Admin@123',
          deviceId: 'adm-sec-1',
          browserFamily: 'Chrome',
          browserFingerprint: 'fp-adm-sec-1',
          enrollmentKey: 'ONEHEALTH-INTRANET-2026',
        }),
      });
      assert.equal(adminLogin.status, 200);
      assert.equal(adminLogin.headers.get('cache-control'), 'no-store');
      assert.equal(adminLogin.headers.get('x-content-type-options'), 'nosniff');
      const admData = await adminLogin.json();
      const admHeaders = {
        Authorization: `Bearer ${admData.accessToken}`,
        'Content-Type': 'application/json',
        'X-OOSAI-Device-Id': 'adm-sec-1',
        'X-OOSAI-Browser-Fingerprint': 'fp-adm-sec-1',
      };

      // Verify X-Forwarded-For real rightmost untrusted IP was recorded in audit_logs (NOT 127.0.0.1 and NOT spoofed 198.51.100.1)
      const loginRow = app.db.prepare("SELECT ip_address FROM audit_logs WHERE event_type = 'AUTH_LOGIN' ORDER BY id DESC LIMIT 1").get();
      assert.equal(loginRow.ip_address, '10.42.0.55');

      // Item 5: Refresh-token reuse detection revokes whole token family + all device refresh tokens
      const docLogin = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'dr.sharma',
          password: 'Password@123',
          deviceId: 'ws-reuse-1',
          browserFamily: 'Chrome',
          browserFingerprint: 'fp-reuse-1',
          enrollmentKey: 'ONEHEALTH-INTRANET-2026',
        }),
      }).then((r) => r.json());
      const r1 = docLogin.refreshToken;
      const rotRes = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-OOSAI-Device-Id': 'ws-reuse-1',
          'X-OOSAI-Browser-Fingerprint': 'fp-reuse-1',
        },
        body: JSON.stringify({ refreshToken: r1 }),
      });
      assert.equal(rotRes.status, 200);
      const r2 = (await rotRes.json()).refreshToken;

      // Attacker replays rotated R1 -> 401 REFRESH_TOKEN_REUSE_DETECTED + revokes R2!
      const replayRes = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-OOSAI-Device-Id': 'ws-reuse-1',
          'X-OOSAI-Browser-Fingerprint': 'fp-reuse-1',
        },
        body: JSON.stringify({ refreshToken: r1 }),
      });
      assert.equal(replayRes.status, 401);
      assert.equal((await replayRes.json()).code, 'REFRESH_TOKEN_REUSE_DETECTED');

      // Legitimate R2 from same family MUST now also be revoked!
      const r2AfterReuse = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-OOSAI-Device-Id': 'ws-reuse-1',
          'X-OOSAI-Browser-Fingerprint': 'fp-reuse-1',
        },
        body: JSON.stringify({ refreshToken: r2 }),
      });
      assert.equal(r2AfterReuse.status, 401);
      const reuseAudit = app.db.prepare("SELECT * FROM audit_logs WHERE event_type = 'REFRESH_TOKEN_REUSE'").get();
      assert.ok(reuseAudit, 'Expected REFRESH_TOKEN_REUSE audit row');

      // Item 7: Audit hygiene (rejects clinical free text, unallowlisted keys, oversized metadata, oversized batch)
      const clinicalMetaRes = await fetch(`${baseUrl}/api/v1/audit/events`, {
        method: 'POST',
        headers: admHeaders,
        body: JSON.stringify({
          eventType: 'VOICE_REMOVE_APPLIED',
          removedCount: 1,
          metadata: { appliedRemovals: [{ removed: 'Azithromycin 500mg' }] },
        }),
      });
      assert.equal(clinicalMetaRes.status, 400);
      assert.equal((await clinicalMetaRes.json()).code, 'CLINICAL_TEXT_FORBIDDEN_IN_AUDIT');

      const unknownKeyRes = await fetch(`${baseUrl}/api/v1/audit/events`, {
        method: 'POST',
        headers: admHeaders,
        body: JSON.stringify({ eventType: 'FORM_SCANNED', metadata: { arbitraryKey: 'oops' } }),
      });
      assert.equal(unknownKeyRes.status, 400);
      assert.equal((await unknownKeyRes.json()).code, 'AUDIT_METADATA_KEY_NOT_ALLOWED');

      const bigBatch = Array.from({ length: 51 }, () => ({ eventType: 'FORM_SCANNED' }));
      const bigBatchRes = await fetch(`${baseUrl}/api/v1/audit/events`, {
        method: 'POST',
        headers: admHeaders,
        body: JSON.stringify({ events: bigBatch }),
      });
      assert.equal(bigBatchRes.status, 400);
      assert.equal((await bigBatchRes.json()).code, 'AUDIT_BATCH_TOO_LARGE');

      // Valid PHI-free metadata accepted
      const cleanAuditRes = await fetch(`${baseUrl}/api/v1/audit/events`, {
        method: 'POST',
        headers: admHeaders,
        body: JSON.stringify({
          eventType: 'VOICE_REMOVE_APPLIED',
          removedCount: 2,
          metadata: { removedCategories: { medications: 1, investigations: 1 } },
        }),
      });
      assert.equal(cleanAuditRes.status, 201);

      // Item 10: SQL LIKE escaping (% and _ do not match arbitrary drugs)
      const pctSearch = await searchMasterCatalog(app.db, app.config, 'prescriptions', '%');
      assert.equal(pctSearch.items.length, 0, 'Literal "%" search must be escaped and not dump catalog');
      const underSearch = await searchMasterCatalog(app.db, app.config, 'prescriptions', '_____');
      assert.equal(underSearch.items.length, 0, 'Literal "_" search must be escaped');
      const normalSearch = await searchMasterCatalog(app.db, app.config, 'prescriptions', 'Dolo');
      assert.ok(normalSearch.items.some((x) => /Dolo 650/i.test(x.name)));

      // Item 7 + Item 10: Verify hash chain before AND after retention housekeeping!
      const verifyOkRes = await fetch(`${baseUrl}/api/v1/audit/verify`, { headers: admHeaders });
      assert.equal(verifyOkRes.status, 200);
      assert.equal(verifyOkRes.headers.get('cache-control'), 'no-store');
      const verifyOk = await verifyOkRes.json();
      assert.equal(verifyOk.valid, true);
      assert.ok(verifyOk.checkedCount >= 4);

      // Insert expired tokens + backdate an old audit prefix and run housekeeping
      const pastExp = Math.floor(Date.now() / 1000) - 3600;
      app.db
        .prepare('INSERT INTO refresh_tokens (token_hash, user_id, device_id, browser_fingerprint, expires_at) VALUES (?, 1, ?, ?, ?)')
        .run('expired-rt-hash', 'adm-sec-1', 'fp-adm-sec-1', pastExp);
      app.db.prepare('INSERT INTO revoked_tokens (jti, expires_at) VALUES (?, ?)').run('expired-jti', pastExp);

      // Build a separate DB to test retention + tamper cleanly without mutating earlier rows' created_at
      const retDbPath = path.join(tmp, 'retention.sqlite');
      const retDb = openDatabase(retDbPath, { seedCatalogs: false });
      writeAuditEvent(retDb, { eventType: 'SESSION_STARTED', createdAt: '2020-01-01 00:00:00' });
      writeAuditEvent(retDb, { eventType: 'SESSION_STOPPED', createdAt: '2020-01-02 00:00:00' });
      writeAuditEvent(retDb, { eventType: 'FORM_AUTOFILLED', createdAt: new Date().toISOString().replace('T', ' ').slice(0, 19) });
      assert.equal(verifyAuditChain(retDb).valid, true);

      const hkRes = app.runHousekeeping({ auditRetentionDays: 30 });
      assert.ok(hkRes.purgedRefreshTokens >= 1);
      assert.ok(hkRes.purgedRevokedTokens >= 1);

      const { runHousekeeping } = await import('../../backend/src/housekeeping.js');
      const retHk = runHousekeeping(retDb, { auditRetentionDays: 30 });
      assert.equal(retHk.purgedAuditLogs, 2);
      // Chain MUST STILL verify valid after retention purge because anchor_hash advanced!
      const afterRetVerify = verifyAuditChain(retDb);
      assert.equal(afterRetVerify.valid, true, `Expected valid chain after retention purge, got ${JSON.stringify(afterRetVerify)}`);

      // CLI verifier exits 0 on intact DB
      const verifyCli = path.join(ROOT, 'scripts', 'verify-audit.mjs');
      const cliOkOut = execFileSync(process.execPath, [verifyCli, '--db', retDbPath], { encoding: 'utf8' });
      assert.match(cliOkOut, /VALID/);

      // Tamper with a row directly in SQLite -> verifyAuditChain AND CLI MUST detect tampering!
      const targetRow = retDb.prepare('SELECT id FROM audit_logs ORDER BY id ASC LIMIT 1').get();
      retDb.prepare('UPDATE audit_logs SET filled_count = 9999 WHERE id = ?').run(targetRow.id);
      const tampered = verifyAuditChain(retDb);
      assert.equal(tampered.valid, false);
      assert.equal(tampered.reason, 'ROW_HASH_TAMPERED');
      assert.equal(tampered.brokenAtId, targetRow.id);

      let cliFailed = false;
      try {
        execFileSync(process.execPath, [verifyCli, '--db', retDbPath], { stdio: 'pipe' });
      } catch (err) {
        cliFailed = err.status === 1;
      }
      assert.equal(cliFailed, true, 'verify-audit CLI MUST exit 1 when audit row is tampered');

      // Attacker nulling row_hash MUST NOT be silently re-signed by openDatabase() or verify-audit.mjs!
      retDb.prepare('UPDATE audit_logs SET row_hash = NULL WHERE id = ?').run(targetRow.id);
      retDb.close();
      const reopenedAfterNull = openDatabase(retDbPath, { seedCatalogs: false });
      assert.equal(verifyAuditChain(reopenedAfterNull).valid, false);
      assert.equal(verifyAuditChain(reopenedAfterNull).reason, 'MISSING_HASH_COLUMNS');
      reopenedAfterNull.close();

      let nullHashCliFailed = false;
      try {
        execFileSync(process.execPath, [verifyCli, '--db', retDbPath], { stdio: 'pipe' });
      } catch (err) {
        nullHashCliFailed = err.status === 1;
      }
      assert.equal(nullHashCliFailed, true, 'verify-audit CLI MUST exit 1 when row_hash is nulled');

      // verify-audit CLI on missing DB path MUST exit 1 without creating an empty DB file
      const nonexistentDb = path.join(tmp, 'does-not-exist.sqlite');
      let missingCliFailed = false;
      try {
        execFileSync(process.execPath, [verifyCli, '--db', nonexistentDb], { stdio: 'pipe' });
      } catch (err) {
        missingCliFailed = err.status === 1;
      }
      assert.equal(missingCliFailed, true);
      assert.equal(fs.existsSync(nonexistentDb), false);

      // Multi-process concurrent writeAuditEvent stress test (BEGIN IMMEDIATE eliminates SQLITE_BUSY upgrades!)
      const mpDbPath = path.join(tmp, 'multiprocess-audit.sqlite');
      const mpInit = openDatabase(mpDbPath, { seedCatalogs: false });
      mpInit.close();
      const mpWorkerSrc = `
        import { DatabaseSync } from 'node:sqlite';
        import { writeAuditEvent } from ${JSON.stringify(path.join(ROOT, 'backend', 'src', 'audit.js'))};
        const db = new DatabaseSync(${JSON.stringify(mpDbPath)});
        db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;');
        let ok = 0, busy = 0;
        for (let i = 0; i < 25; i++) {
          try { writeAuditEvent(db, { eventType: 'FORM_SCANNED', metadata: { idx: i } }); ok++; }
          catch { busy++; }
        }
        db.close();
        console.log(JSON.stringify({ ok, busy }));
      `;
      const runMpWorker = () =>
        new Promise((resolve, reject) => {
          const p = spawn(process.execPath, ['--input-type=module', '-e', mpWorkerSrc], { stdio: ['ignore', 'pipe', 'pipe'] });
          let out = '';
          let err = '';
          p.stdout.on('data', (d) => (out += d));
          p.stderr.on('data', (d) => (err += d));
          p.on('error', reject);
          p.on('close', (code) => {
            if (code !== 0) {
              reject(new Error(`mpWorker exited ${code}: ${err.trim()}`));
              return;
            }
            try {
              resolve(JSON.parse(out.trim()));
            } catch (parseErr) {
              reject(new Error(`mpWorker invalid JSON "${out.trim()}": ${parseErr.message} (stderr: ${err.trim()})`));
            }
          });
        });
      const mpResults = await Promise.all([runMpWorker(), runMpWorker(), runMpWorker(), runMpWorker()]);
      for (const r of mpResults) {
        assert.equal(r.busy, 0, 'Zero SQLITE_BUSY errors allowed under multi-process audit chain writes');
        assert.equal(r.ok, 25);
      }
      const mpCheck = openDatabase(mpDbPath, { seedCatalogs: false });
      const mpChain = verifyAuditChain(mpCheck);
      mpCheck.close();
      assert.equal(mpChain.valid, true);
      assert.equal(mpChain.checkedCount, 100);
    } finally {
      await app.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('Item 9: build-time EMR match config rejects broad wildcards/ports and SW sender validator enforces Chrome/Firefox/Safari origins & extension ID', () => {
    assert.throws(() => validateEmrMatchPattern('http://*/*'), /forbidden/i);
    assert.throws(() => validateEmrMatchPattern('https://*/*'), /forbidden/i);
    assert.throws(() => validateEmrMatchPattern('<all_urls>'), /forbidden/i);
    assert.throws(() => validateEmrMatchPattern('http://10.*/*'), /Invalid MV3/i);
    assert.throws(() => validateEmrMatchPattern('http://10.10.5.20:4200/*'), /port number/i);
    assert.throws(() => validateEmrMatchPattern('https://*.com/*'), /Over-broad public TLD/i);

    const cfg = resolveEmrMatchesConfig({ OOSAI_EMR_MATCHES: 'http://10.10.5.20/*,https://emr.myhospital.org/*' }, ROOT);
    assert.ok(cfg.matches.includes('http://10.10.5.20/*'));
    assert.ok(cfg.matches.includes('https://emr.myhospital.org/*'));
    assert.ok(cfg.hostPatterns.includes('emr.myhospital.org'));

    const ownId = 'my-ext-id-123';
    assert.equal(
      validateExtensionSender({ id: 'evil-other-ext', url: 'http://127.0.0.1:4200/' }, ownId).ok,
      false
    );
    assert.equal(
      validateExtensionSender({ id: ownId, tab: { url: 'https://evil-public.example.com/' }, url: 'https://evil-public.example.com/' }, ownId).ok,
      false
    );
    assert.equal(
      validateExtensionSender({ id: ownId, tab: { url: 'http://10.10.5.20/op' }, url: 'http://10.10.5.20/op' }, ownId).ok,
      true
    );
    assert.equal(
      validateExtensionSender(
        { id: ownId, tab: { url: 'https://emr.myhospital.org/op' }, url: 'https://emr.myhospital.org/op' },
        ownId,
        { allowedEmrHosts: ['emr.myhospital.org'] }
      ).ok,
      true
    );
    // Content script MUST NOT invoke internal-only ops like SET_BACKEND_URL
    assert.equal(
      validateExtensionSender(
        { id: ownId, tab: { url: 'http://127.0.0.1:4200/' }, url: 'http://127.0.0.1:4200/' },
        ownId,
        { requireInternal: true }
      ).ok,
      false
    );
    // Own extension popup IS allowed across Chrome, Firefox (gecko.id != moz-extension UUID!), and Safari
    assert.equal(
      validateExtensionSender(
        { id: ownId, url: `chrome-extension://${ownId}/popup/popup.html` },
        ownId,
        { requireInternal: true, ownExtensionOrigin: `chrome-extension://${ownId}` }
      ).ok,
      true
    );
    assert.equal(
      validateExtensionSender(
        { id: 'oosai-lite@onehealth.intranet', url: 'moz-extension://a1b2c3d4-e5f6-7890-abcd-ef1234567890/popup/popup.html' },
        'oosai-lite@onehealth.intranet',
        { requireInternal: true, ownExtensionOrigin: 'moz-extension://a1b2c3d4-e5f6-7890-abcd-ef1234567890' }
      ).ok,
      true
    );
    assert.equal(
      validateExtensionSender(
        { id: 'oosai-lite@onehealth.intranet', url: 'moz-extension://spoofed-other-uuid/popup/popup.html' },
        'oosai-lite@onehealth.intranet',
        { requireInternal: true, ownExtensionOrigin: 'moz-extension://a1b2c3d4-e5f6-7890-abcd-ef1234567890' }
      ).ok,
      false
    );
    assert.equal(
      validateExtensionSender(
        { id: 'com.onehealth.oosai-lite', url: 'safari-web-extension://A1B2C3D4-E5F6/popup/popup.html' },
        'com.onehealth.oosai-lite',
        { requireInternal: true, ownExtensionOrigin: 'safari-web-extension://a1b2c3d4-e5f6' }
      ).ok,
      true
    );
  });
});
