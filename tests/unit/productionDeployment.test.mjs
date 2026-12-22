import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { createBackendServer } from '../../backend/src/server.js';
import { openDatabase } from '../../backend/src/db.js';
import {
  AUDIT_GENESIS_HASH,
  computeAuditRowHash,
  writeAuditEvent,
  verifyAuditChain,
  verifyAuditChainIncremental,
  getAuditSummary,
  queryAuditLogsPage,
  formatAuditLogsCsv,
} from '../../backend/src/audit.js';
import { runHousekeeping } from '../../backend/src/housekeeping.js';
import { runPreflight } from '../../deploy/preflight.mjs';
import {
  RecordedAudioTimeline,
  ProgressiveTranscriptionTracker,
} from '../../shared/offlineVoiceSpotter.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function apiLogin(baseUrl, body, extraHeaders = {}) {
  const res = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, headers: res.headers, data };
}

function makeAuthHeaders(token, deviceId, browserFp, browser = 'Chrome/130.0') {
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    'X-OOSAI-Device-Id': deviceId,
    'X-OOSAI-Browser-Fingerprint': browserFp,
    'X-OOSAI-Browser': browser,
  };
}

/**
 * Starts a tiny Node HTTP reverse proxy that forwards requests to `targetPort`
 * while appending a configurable simulated client IP to X-Forwarded-For (just like
 * Nginx `$proxy_add_x_forwarded_for`) and setting X-Forwarded-Proto: https.
 */
function startSimulatedProxy(targetPort) {
  let simulatedClientIp = '10.50.1.10';
  const proxyServer = http.createServer((clientReq, clientRes) => {
    const incomingXff = clientReq.headers['x-forwarded-for'];
    const nextXff = incomingXff ? `${incomingXff}, ${simulatedClientIp}` : simulatedClientIp;
    const headers = {
      ...clientReq.headers,
      'x-forwarded-for': nextXff,
      'x-forwarded-proto': 'https',
      'x-real-ip': simulatedClientIp,
    };
    const upstreamReq = http.request(
      {
        hostname: '127.0.0.1',
        port: targetPort,
        path: clientReq.url,
        method: clientReq.method,
        headers,
      },
      (upstreamRes) => {
        clientRes.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
        upstreamRes.pipe(clientRes);
      }
    );
    upstreamReq.on('error', (err) => {
      if (!clientRes.headersSent) {
        clientRes.writeHead(502, { 'Content-Type': 'application/json' });
        clientRes.end(JSON.stringify({ error: err.message }));
      }
    });
    clientReq.pipe(upstreamReq);
  });

  return {
    setSimulatedClientIp(ip) {
      simulatedClientIp = ip;
    },
    start() {
      return new Promise((resolve) => {
        proxyServer.listen(0, '127.0.0.1', () => {
          const { port } = proxyServer.address();
          resolve({ port, url: `http://127.0.0.1:${port}` });
        });
      });
    },
    close() {
      return new Promise((resolve) => proxyServer.close(() => resolve()));
    },
  };
}

describe('Admin Logs Overhaul & Production Limits Hardening Suite', () => {
  it('Admin Logs 1, 2, 4: UTC ISO-8601 timestamps (preserving legacy chain), AUTH_FAILED reason codes, filtering, keyset pagination & audited CSV export', async () => {
    const tmp = makeTmpDir('oosai-admin-logs-');
    const dbPath = path.join(tmp, 'logs.sqlite');
    const app = createBackendServer({
      port: 0,
      dataDir: tmp,
      dbPath,
      seedDemoUsers: true,
      loginMaxFailuresPerUser: 10,
      loginMaxFailuresPerIp: 30,
    });
    await app.start();
    const baseUrl = `http://127.0.0.1:${app.server.address().port}`;

    try {
      // Seed a legacy-format UTC row (without Z) directly via writeAuditEvent with explicit createdAt
      writeAuditEvent(app.db, {
        eventType: 'AUTH_FAILED',
        username: 'dr.sharma',
        workstationName: 'LEGACY-WS-01',
        browserFamily: 'Chrome',
        createdAt: '2026-12-18 09:53:29',
      });
      // Seed a same-day later ISO row to verify date-range comparison does NOT suffer from ' ' < 'T' bug!
      writeAuditEvent(app.db, {
        eventType: 'SESSION_STARTED',
        username: 'dr.sharma',
        workstationName: 'OP-ROOM-01',
        browserFamily: 'Chrome',
        createdAt: '2026-12-18T08:00:00.000Z',
      });

      // Trigger every distinct non-sensitive login failure reason (never logging password!)
      // 1. Missing enrollment key
      const rMissingKey = await apiLogin(baseUrl, {
        username: 'dr.sharma',
        password: 'SuperSecretAttempt!999',
        deviceId: 'dev-fail-1',
        workstationName: 'OP-ROOM-02',
        browserFamily: 'Firefox',
        browserFingerprint: 'fp-fail-1',
      });
      assert.equal(rMissingKey.status, 403);

      // 2. Wrong enrollment key
      const rWrongKey = await apiLogin(baseUrl, {
        username: 'dr.sharma',
        password: 'SuperSecretAttempt!999',
        deviceId: 'dev-fail-1',
        workstationName: 'OP-ROOM-02',
        browserFamily: 'Firefox',
        browserFingerprint: 'fp-fail-1',
        enrollmentKey: 'WRONG-ENROLL-KEY',
      });
      assert.equal(rWrongKey.status, 403);

      // 3. Wrong password
      const rWrongPwd = await apiLogin(baseUrl, {
        username: 'dr.sharma',
        password: 'WrongPasswordAttempt!888',
        deviceId: 'dev-fail-2',
        workstationName: 'OP-ROOM-02',
        browserFamily: 'Firefox',
        browserFingerprint: 'fp-fail-2',
        enrollmentKey: 'ONEHEALTH-INTRANET-2026',
      });
      assert.equal(rWrongPwd.status, 401);

      // 4. Unknown user
      const rUnknownUser = await apiLogin(baseUrl, {
        username: 'ghost.doctor',
        password: 'GhostPassword!777',
        deviceId: 'dev-fail-3',
        workstationName: 'OP-ROOM-03',
        browserFamily: 'Safari',
        browserFingerprint: 'fp-fail-3',
        enrollmentKey: 'ONEHEALTH-INTRANET-2026',
      });
      assert.equal(rUnknownUser.status, 401);

      // 5. Login as ADMIN, disable dr.kavitha, then try login as disabled user
      const adm = await apiLogin(baseUrl, {
        username: 'admin',
        password: 'Admin@123',
        deviceId: 'adm-dev-1',
        workstationName: 'IT-ADMIN-01',
        browserFamily: 'Chrome',
        browserFingerprint: 'fp-adm-1',
        enrollmentKey: 'ONEHEALTH-INTRANET-2026',
      });
      assert.equal(adm.status, 200);
      const admHeaders = makeAuthHeaders(adm.data.accessToken, 'adm-dev-1', 'fp-adm-1');

      await fetch(`${baseUrl}/api/v1/users/dr.kavitha/disable`, {
        method: 'POST',
        headers: admHeaders,
        body: '{}',
      });
      const rDisabled = await apiLogin(baseUrl, {
        username: 'dr.kavitha',
        password: 'Password@123',
        deviceId: 'dev-fail-4',
        workstationName: 'OP-ROOM-04',
        browserFamily: 'Chrome',
        browserFingerprint: 'fp-fail-4',
        enrollmentKey: 'ONEHEALTH-INTRANET-2026',
      });
      assert.equal(rDisabled.status, 401);

      // 6. Enroll dr.meera, revoke device, try login on revoked device
      const meera = await apiLogin(baseUrl, {
        username: 'dr.meera',
        password: 'Password@123',
        deviceId: 'dev-meera-rev',
        workstationName: 'OP-CARDIO-01',
        browserFamily: 'Chrome',
        browserFingerprint: 'fp-meera-rev',
        enrollmentKey: 'ONEHEALTH-INTRANET-2026',
      });
      assert.equal(meera.status, 200);
      const meeraHeaders = makeAuthHeaders(meera.data.accessToken, 'dev-meera-rev', 'fp-meera-rev');

      // Non-ADMIN MUST be forbidden from CSV export!
      const docExportRes = await fetch(`${baseUrl}/api/v1/audit/export`, { headers: meeraHeaders });
      assert.equal(docExportRes.status, 403);
      assert.equal((await docExportRes.json()).code, 'ADMIN_REQUIRED');

      await fetch(`${baseUrl}/api/v1/devices/dev-meera-rev/revoke`, {
        method: 'POST',
        headers: admHeaders,
        body: '{}',
      });
      const rRevokedDev = await apiLogin(baseUrl, {
        username: 'dr.meera',
        password: 'Password@123',
        deviceId: 'dev-meera-rev',
        workstationName: 'OP-CARDIO-01',
        browserFamily: 'Chrome',
        browserFingerprint: 'fp-meera-rev',
      });
      assert.equal(rRevokedDev.status, 403);

      // Verify stored audit reasons & zero password leakage
      const allPage = await fetch(`${baseUrl}/api/v1/audit/logs?limit=100`, { headers: admHeaders }).then((r) => r.json());
      const serialized = JSON.stringify(allPage.logs);
      assert.ok(!serialized.includes('SuperSecretAttempt'), 'Audit logs MUST NEVER store attempted password');
      assert.ok(!serialized.includes('WrongPasswordAttempt'), 'Audit logs MUST NEVER store attempted password');
      assert.ok(!serialized.includes('WRONG-ENROLL-KEY'), 'Audit logs MUST NEVER store attempted enrollment key');

      const reasons = new Set(allPage.logs.map((l) => l.reason).filter(Boolean));
      for (const expectedReason of [
        'MISSING_ENROLLMENT_KEY',
        'INVALID_ENROLLMENT_KEY',
        'INVALID_PASSWORD',
        'UNKNOWN_USER',
        'USER_DISABLED',
        'DEVICE_REVOKED',
      ]) {
        assert.ok(reasons.has(expectedReason), `Expected audit reason "${expectedReason}", got ${JSON.stringify([...reasons])}`);
      }

      // Every emitted timestamp MUST be unambiguous UTC ISO-8601 ending with Z (including normalized legacy row!)
      for (const log of allPage.logs) {
        assert.ok(String(log.created_at).endsWith('Z'), `Expected UTC ISO-8601 Z timestamp, got "${log.created_at}"`);
      }
      // Raw DB legacy row MUST remain untouched so hash chain verifies 100% intact!
      const rawLegacy = app.db.prepare("SELECT created_at FROM audit_logs WHERE workstation_name = 'LEGACY-WS-01'").get();
      assert.equal(rawLegacy.created_at, '2026-12-18 09:53:29');
      assert.equal(verifyAuditChain(app.db).valid, true);

      // Date-range filtering across mixed legacy ('2026-12-18 09:53:29') and ISO ('2026-12-18T08:00:00.000Z') rows
      const rangePage = await fetch(
        `${baseUrl}/api/v1/audit/logs?from=2026-12-18T09:00:00Z&to=2026-12-18T10:00:00Z`,
        { headers: admHeaders }
      ).then((r) => r.json());
      assert.equal(rangePage.logs.length, 1);
      assert.equal(rangePage.logs[0].workstation_name, 'LEGACY-WS-01');
      assert.equal(rangePage.logs[0].created_at, '2026-12-18T09:53:29Z');

      // Invalid date range returns 400
      const badDate = await fetch(`${baseUrl}/api/v1/audit/logs?from=not-a-date`, { headers: admHeaders });
      assert.equal(badDate.status, 400);

      // Filter by workstation + browserFamily + eventType
      const filtered = await fetch(
        `${baseUrl}/api/v1/audit/logs?workstation=OP-ROOM-02&browserFamily=firefox&eventType=AUTH_FAILED,DEVICE_REJECTED`,
        { headers: admHeaders }
      ).then((r) => r.json());
      assert.equal(filtered.logs.length, 3);
      assert.ok(filtered.logs.every((l) => l.workstation_name === 'OP-ROOM-02' && l.browser_family === 'Firefox'));

      // Keyset pagination beyond fixed limit: walk page-by-page (limit=4) and verify exact disjoint set == totalMatched
      const seenIds = [];
      let cursor = null;
      let expectedTotal = null;
      for (let guard = 0; guard < 20; guard++) {
        const qs = `limit=4${cursor ? `&beforeId=${cursor}` : ''}`;
        const p = await fetch(`${baseUrl}/api/v1/audit/logs?${qs}`, { headers: admHeaders }).then((r) => r.json());
        if (expectedTotal === null) expectedTotal = p.totalMatched;
        for (const row of p.logs) seenIds.push(row.id);
        if (!p.hasMore) break;
        assert.ok(p.nextBeforeId, 'Expected nextBeforeId when hasMore=true');
        cursor = p.nextBeforeId;
      }
      assert.equal(seenIds.length, expectedTotal);
      assert.equal(new Set(seenIds).size, expectedTotal, 'Paginated pages must have zero duplicates');

      // CSV export (filtered view) — ADMIN only, formula-injection neutralized, audited as AUDIT_LOG_EXPORTED!
      const csvInjectionSample = formatAuditLogsCsv([
        { id: 1, created_at: '2026-12-19T00:00:00Z', event_type: 'TEST', username: '=cmd|calc', metadata_json: '+1+1' },
      ]);
      assert.ok(csvInjectionSample.includes("'=cmd|calc"), 'CSV export MUST neutralize leading "=" formula injection');
      assert.ok(csvInjectionSample.includes("'+1+1"), 'CSV export MUST neutralize leading "+" formula injection');

      const exportRes = await fetch(`${baseUrl}/api/v1/audit/export?workstation=OP-ROOM-02`, { headers: admHeaders });
      assert.equal(exportRes.status, 200);
      assert.match(exportRes.headers.get('content-type') || '', /text\/csv/);
      assert.match(exportRes.headers.get('content-disposition') || '', /attachment; filename="oosai-audit-.*\.csv"/);
      assert.equal(exportRes.headers.get('x-oosai-export-rows'), '3');
      const csvBody = await exportRes.text();
      assert.ok(csvBody.startsWith('id,created_at_utc,event_type,reason,'));
      assert.ok(csvBody.includes('INVALID_PASSWORD'));
      assert.ok(csvBody.includes('MISSING_ENROLLMENT_KEY'));

      // Verify AUDIT_LOG_EXPORTED was recorded in the hash chain
      const exportAudit = app.db
        .prepare("SELECT * FROM audit_logs WHERE event_type = 'AUDIT_LOG_EXPORTED' ORDER BY id DESC LIMIT 1")
        .get();
      assert.ok(exportAudit, 'Expected AUDIT_LOG_EXPORTED audit event');
      const exportMeta = JSON.parse(exportAudit.metadata_json);
      assert.equal(exportMeta.exportedRows, 3);
      assert.equal(exportMeta.filters.workstation, 'OP-ROOM-02');
      assert.equal(verifyAuditChain(app.db).valid, true);
    } finally {
      await app.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('Limit (a): SQLite lockouts persist across restarts, stay atomic across concurrent processes, and support ADMIN API + CLI unlock (audited)', async () => {
    const tmp = makeTmpDir('oosai-limit-a-');
    const dbPath = path.join(tmp, 'lockout.sqlite');

    // Boot instance 1, trigger user lockout on dr.sharma (3 failures)
    const app1 = createBackendServer({
      port: 0,
      dataDir: tmp,
      dbPath,
      seedDemoUsers: true,
      loginMaxFailuresPerUser: 3,
      loginMaxFailuresPerIp: 20,
      userLockoutSec: 300,
    });
    await app1.start();
    const url1 = `http://127.0.0.1:${app1.server.address().port}`;

    for (let i = 0; i < 3; i++) {
      const r = await apiLogin(url1, {
        username: 'dr.sharma',
        password: 'WrongPassword!1',
        deviceId: 'lock-ws-1',
        browserFamily: 'Chrome',
        browserFingerprint: 'fp-lock-1',
        enrollmentKey: 'ONEHEALTH-INTRANET-2026',
      });
      assert.equal(r.status, 401);
    }
    // Confirm locked before restart
    const locked1 = await apiLogin(url1, {
      username: 'dr.sharma',
      password: 'Password@123',
      deviceId: 'lock-ws-1',
      browserFamily: 'Chrome',
      browserFingerprint: 'fp-lock-1',
      enrollmentKey: 'ONEHEALTH-INTRANET-2026',
    });
    assert.equal(locked1.status, 429);
    assert.equal(locked1.data.code, 'ACCOUNT_LOCKED');

    // Close instance 1 completely (process restart!)
    await app1.close();

    // Boot instance 2 on the SAME SQLite DB -> dr.sharma MUST STILL BE LOCKED!
    const app2 = createBackendServer({
      port: 0,
      dataDir: tmp,
      dbPath,
      seedDemoUsers: false,
      loginMaxFailuresPerUser: 3,
      loginMaxFailuresPerIp: 20,
      userLockoutSec: 300,
    });
    await app2.start();
    const url2 = `http://127.0.0.1:${app2.server.address().port}`;

    try {
      const lockedAfterRestart = await apiLogin(url2, {
        username: 'dr.sharma',
        password: 'Password@123',
        deviceId: 'lock-ws-1',
        browserFamily: 'Chrome',
        browserFingerprint: 'fp-lock-1',
        enrollmentKey: 'ONEHEALTH-INTRANET-2026',
      });
      assert.equal(lockedAfterRestart.status, 429, 'Lockout MUST survive backend restart!');
      assert.equal(lockedAfterRestart.data.code, 'ACCOUNT_LOCKED');

      // Login as admin, inspect GET /api/v1/auth/lockouts, and unlock dr.sharma via API
      const adm = await apiLogin(url2, {
        username: 'admin',
        password: 'Admin@123',
        deviceId: 'adm-lock-1',
        browserFamily: 'Chrome',
        browserFingerprint: 'fp-adm-lock-1',
        enrollmentKey: 'ONEHEALTH-INTRANET-2026',
      });
      assert.equal(adm.status, 200);
      const admHeaders = makeAuthHeaders(adm.data.accessToken, 'adm-lock-1', 'fp-adm-lock-1');

      const lockList = await fetch(`${url2}/api/v1/auth/lockouts`, { headers: admHeaders }).then((r) => r.json());
      assert.ok(
        lockList.lockouts.some((l) => l.scope === 'username' && l.subject === 'dr.sharma'),
        `Expected dr.sharma in active lockouts, got ${JSON.stringify(lockList)}`
      );

      const unlockApi = await fetch(`${url2}/api/v1/auth/unlock`, {
        method: 'POST',
        headers: admHeaders,
        body: JSON.stringify({ username: 'dr.sharma' }),
      });
      assert.equal(unlockApi.status, 200);
      assert.equal((await unlockApi.json()).clearedBuckets, 1);

      // dr.sharma can now log in immediately!
      const okLogin = await apiLogin(url2, {
        username: 'dr.sharma',
        password: 'Password@123',
        deviceId: 'lock-ws-1',
        browserFamily: 'Chrome',
        browserFingerprint: 'fp-lock-1',
        enrollmentKey: 'ONEHEALTH-INTRANET-2026',
      });
      assert.equal(okLogin.status, 200);

      // Multi-process concurrency test: two separate Node child processes concurrently record failures
      // for dr.meera against the SAME SQLite file (3 each = 6 total across 2 processes, threshold = 4)
      const workerCode = `
        import { openDatabase } from ${JSON.stringify(path.join(ROOT, 'backend/src/db.js'))};
        import { AuthRateLimiter } from ${JSON.stringify(path.join(ROOT, 'backend/src/rateLimiter.js'))};
        const db = openDatabase(process.argv[1], { seedDemoUsers: false, seedCatalogs: false });
        const rl = new AuthRateLimiter({ loginMaxFailuresPerUser: 4, loginMaxFailuresPerIp: 50, userLockoutSec: 300 }, db);
        let lockedHits = 0;
        for (let i = 0; i < 3; i++) {
          const chk = rl.checkLogin('10.20.30.40', 'dr.meera');
          if (!chk.allowed) { lockedHits++; continue; }
          rl.recordLoginFailure('10.20.30.40', 'dr.meera');
        }
        db.close();
        console.log(JSON.stringify({ lockedHits }));
      `;
      const runChild = () =>
        new Promise((resolve, reject) => {
          const p = spawn(process.execPath, ['--input-type=module', '-e', workerCode, dbPath], {
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          let out = '';
          let err = '';
          p.stdout.on('data', (d) => (out += d));
          p.stderr.on('data', (d) => (err += d));
          p.on('close', (code) => {
            if (code !== 0) reject(new Error(`Worker failed (${code}): ${err}`));
            else resolve(JSON.parse(out.trim()));
          });
        });

      const [w1, w2] = await Promise.all([runChild(), runChild()]);
      assert.equal(w1.lockedHits + w2.lockedHits, 2, 'Exactly 4 failures should trigger lockout and block the remaining 2 across processes');

      // Unlock dr.meera via manage-users CLI and verify audited AUTH_LOCKOUT_UNLOCKED!
      const cli = path.join(ROOT, 'scripts', 'manage-users.mjs');
      const cliUnlockOut = execFileSync(process.execPath, [cli, '--db', dbPath, 'unlock', '--username', 'dr.meera'], {
        encoding: 'utf8',
      });
      assert.match(cliUnlockOut, /Unlocked username target "dr\.meera" \(cleared 1 lockout bucket/);

      const meeraOk = await apiLogin(url2, {
        username: 'dr.meera',
        password: 'Password@123',
        deviceId: 'lock-ws-meera',
        browserFamily: 'Chrome',
        browserFingerprint: 'fp-lock-meera',
        enrollmentKey: 'ONEHEALTH-INTRANET-2026',
      });
      assert.equal(meeraOk.status, 200);

      const unlockAudits = app2.db
        .prepare("SELECT * FROM audit_logs WHERE event_type = 'AUTH_LOCKOUT_UNLOCKED'")
        .all();
      assert.equal(unlockAudits.length, 2, 'Both API and CLI unlocks must be audited');
      assert.equal(verifyAuditChain(app2.db).valid, true);
    } finally {
      await app2.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('Limit (b): immediately invalidates already-issued access JWTs on refresh-reuse, device revoke, user disable+re-enable, password reset, and logout-all', async () => {
    const tmp = makeTmpDir('oosai-limit-b-');
    const dbPath = path.join(tmp, 'tokens.sqlite');
    const app = createBackendServer({
      port: 0,
      dataDir: tmp,
      dbPath,
      seedDemoUsers: true,
    });
    await app.start();
    const baseUrl = `http://127.0.0.1:${app.server.address().port}`;

    try {
      const adm = await apiLogin(baseUrl, {
        username: 'admin',
        password: 'Admin@123',
        deviceId: 'adm-b',
        browserFamily: 'Chrome',
        browserFingerprint: 'fp-adm-b',
        enrollmentKey: 'ONEHEALTH-INTRANET-2026',
      });
      const admHeaders = makeAuthHeaders(adm.data.accessToken, 'adm-b', 'fp-adm-b');

      // 1. Refresh-token reuse immediately kills active access JWT on that device!
      const s1 = await apiLogin(baseUrl, {
        username: 'dr.sharma',
        password: 'Password@123',
        deviceId: 'dev-b-1',
        browserFamily: 'Chrome',
        browserFingerprint: 'fp-b-1',
        enrollmentKey: 'ONEHEALTH-INTRANET-2026',
      });
      const rot = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: 'POST',
        headers: makeAuthHeaders('', 'dev-b-1', 'fp-b-1'),
        body: JSON.stringify({ refreshToken: s1.data.refreshToken }),
      }).then((r) => r.json());
      const activeHeadersAfterRot = makeAuthHeaders(rot.accessToken, 'dev-b-1', 'fp-b-1');
      assert.equal((await fetch(`${baseUrl}/api/v1/auth/me`, { headers: activeHeadersAfterRot })).status, 200);

      // Replay old refresh token -> kills active access JWT immediately!
      const replay = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: 'POST',
        headers: makeAuthHeaders('', 'dev-b-1', 'fp-b-1'),
        body: JSON.stringify({ refreshToken: s1.data.refreshToken }),
      });
      assert.equal(replay.status, 401);
      const afterReuseMe = await fetch(`${baseUrl}/api/v1/auth/me`, { headers: activeHeadersAfterRot });
      assert.equal(afterReuseMe.status, 401);
      assert.equal((await afterReuseMe.json()).code, 'TOKEN_REVOKED');

      // 2. Password reset immediately kills already-issued access JWTs!
      const s2 = await apiLogin(baseUrl, {
        username: 'dr.sharma',
        password: 'Password@123',
        deviceId: 'dev-b-1',
        browserFamily: 'Chrome',
        browserFingerprint: 'fp-b-1',
      });
      const h2 = makeAuthHeaders(s2.data.accessToken, 'dev-b-1', 'fp-b-1');
      assert.equal((await fetch(`${baseUrl}/api/v1/auth/me`, { headers: h2 })).status, 200);

      const resetRes = await fetch(`${baseUrl}/api/v1/users/dr.sharma/reset-password`, {
        method: 'POST',
        headers: admHeaders,
        body: JSON.stringify({ password: 'Sharma#Reset2026!New' }),
      });
      assert.equal(resetRes.status, 200);
      const afterResetMe = await fetch(`${baseUrl}/api/v1/auth/me`, { headers: h2 });
      assert.equal(afterResetMe.status, 401);
      assert.equal((await afterResetMe.json()).code, 'TOKEN_REVOKED');

      // 3. User disable kills access JWT AND stays dead even after immediate re-enable!
      const s3 = await apiLogin(baseUrl, {
        username: 'dr.sharma',
        password: 'Sharma#Reset2026!New',
        deviceId: 'dev-b-1',
        browserFamily: 'Chrome',
        browserFingerprint: 'fp-b-1',
      });
      const h3 = makeAuthHeaders(s3.data.accessToken, 'dev-b-1', 'fp-b-1');
      assert.equal((await fetch(`${baseUrl}/api/v1/auth/me`, { headers: h3 })).status, 200);

      await fetch(`${baseUrl}/api/v1/users/dr.sharma/disable`, { method: 'POST', headers: admHeaders, body: '{}' });
      assert.equal((await fetch(`${baseUrl}/api/v1/auth/me`, { headers: h3 })).status, 401);

      await fetch(`${baseUrl}/api/v1/users/dr.sharma/enable`, { method: 'POST', headers: admHeaders, body: '{}' });
      const afterReenableMe = await fetch(`${baseUrl}/api/v1/auth/me`, { headers: h3 });
      assert.equal(afterReenableMe.status, 401, 'Pre-disable access JWT MUST remain invalid even after re-enable!');
      assert.equal((await afterReenableMe.json()).code, 'TOKEN_REVOKED');

      // 4. Self logout-all & ADMIN logout-all across TWO devices immediately kill ALL access JWTs!
      const devA = await apiLogin(baseUrl, {
        username: 'dr.sharma',
        password: 'Sharma#Reset2026!New',
        deviceId: 'dev-b-1',
        browserFamily: 'Chrome',
        browserFingerprint: 'fp-b-1',
      });
      const devB = await apiLogin(baseUrl, {
        username: 'dr.sharma',
        password: 'Sharma#Reset2026!New',
        deviceId: 'dev-b-2',
        browserFamily: 'Firefox',
        browserFingerprint: 'fp-b-2',
        enrollmentKey: 'ONEHEALTH-INTRANET-2026',
      });
      const hA = makeAuthHeaders(devA.data.accessToken, 'dev-b-1', 'fp-b-1');
      const hB = makeAuthHeaders(devB.data.accessToken, 'dev-b-2', 'fp-b-2', 'Firefox/130.0');
      assert.equal((await fetch(`${baseUrl}/api/v1/auth/me`, { headers: hA })).status, 200);
      assert.equal((await fetch(`${baseUrl}/api/v1/auth/me`, { headers: hB })).status, 200);

      const logoutAll = await fetch(`${baseUrl}/api/v1/auth/logout-all`, { method: 'POST', headers: hA, body: '{}' });
      assert.equal(logoutAll.status, 200);
      assert.equal((await fetch(`${baseUrl}/api/v1/auth/me`, { headers: hA })).status, 401);
      assert.equal((await fetch(`${baseUrl}/api/v1/auth/me`, { headers: hB })).status, 401);

      // 5. Device revoke kills access JWT immediately (403 DEVICE_REVOKED)
      const devC = await apiLogin(baseUrl, {
        username: 'dr.sharma',
        password: 'Sharma#Reset2026!New',
        deviceId: 'dev-b-2',
        browserFamily: 'Firefox',
        browserFingerprint: 'fp-b-2',
      });
      const hC = makeAuthHeaders(devC.data.accessToken, 'dev-b-2', 'fp-b-2', 'Firefox/130.0');
      assert.equal((await fetch(`${baseUrl}/api/v1/auth/me`, { headers: hC })).status, 200);
      await fetch(`${baseUrl}/api/v1/devices/dev-b-2/revoke`, { method: 'POST', headers: admHeaders, body: '{}' });
      const afterDevRev = await fetch(`${baseUrl}/api/v1/auth/me`, { headers: hC });
      assert.equal(afterDevRev.status, 403);
      assert.equal((await afterDevRev.json()).code, 'DEVICE_REVOKED');
    } finally {
      await app.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('Limit (c): incremental audit-chain checkpoint keeps 100,000+ row dashboard summary fast and detects tail truncation & mid-prefix deletion', async () => {
    const tmp = makeTmpDir('oosai-limit-c-100k-');
    const dbPath = path.join(tmp, 'large-100k.sqlite');
    const db = openDatabase(dbPath, { seedDemoUsers: false, seedCatalogs: false });

    try {
      const ROW_COUNT = 100_000;
      const insertStmt = db.prepare(`
        INSERT INTO audit_logs (
          event_type, user_id, username, doctor_name, device_id, workstation_name,
          browser_family, browser_version, extension_version, emr_host,
          patient_visit_ref, filled_count, unmatched_count, removed_count,
          latency_ms, metadata_json, ip_address, created_at, prev_hash, row_hash
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      // Bulk-insert 100,000 genuinely SHA-256 hash-chained rows inside a single transaction
      const tInsert0 = performance.now();
      let prev = AUDIT_GENESIS_HASH;
      db.exec('BEGIN IMMEDIATE');
      try {
        for (let i = 1; i <= ROW_COUNT; i++) {
          const isFill = i % 10 === 0;
          const row = {
            event_type: isFill ? 'FORM_AUTOFILLED' : 'FORM_SCANNED',
            user_id: 1,
            username: i % 2 === 0 ? 'dr.sharma' : 'dr.meera',
            doctor_name: i % 2 === 0 ? 'Dr. Rajesh Sharma' : 'Dr. Meera Nair',
            device_id: 'ws-bench-1',
            workstation_name: 'OP-BENCH-01',
            browser_family: 'Chrome',
            browser_version: '130.0',
            extension_version: '1.0.0',
            emr_host: '127.0.0.1:4200',
            patient_visit_ref: null,
            filled_count: isFill ? 6 : 0,
            unmatched_count: 0,
            removed_count: 0,
            latency_ms: isFill ? 450 : 12,
            metadata_json: null,
            ip_address: '10.10.1.5',
            created_at: '2026-12-18T10:00:00.000Z',
          };
          const h = computeAuditRowHash(prev, row);
          insertStmt.run(
            row.event_type,
            row.user_id,
            row.username,
            row.doctor_name,
            row.device_id,
            row.workstation_name,
            row.browser_family,
            row.browser_version,
            row.extension_version,
            row.emr_host,
            row.patient_visit_ref,
            row.filled_count,
            row.unmatched_count,
            row.removed_count,
            row.latency_ms,
            row.metadata_json,
            row.ip_address,
            row.created_at,
            prev,
            h
          );
          prev = h;
        }
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
      const insertMs = Math.round(performance.now() - tInsert0);

      // First summary run initializes the checkpoint (full scan of 100k rows)
      const tFull0 = performance.now();
      const firstSummary = getAuditSummary(db);
      const fullMs = Math.round(performance.now() - tFull0);
      assert.equal(firstSummary.auditChain.valid, true);
      assert.equal(firstSummary.auditChain.checkedCount, ROW_COUNT);
      assert.equal(firstSummary.auditChain.mode, 'full');

      // Append 20 fresh rows and refresh dashboard summary -> MUST verify ONLY the 20 new rows & stay fast!
      for (let j = 0; j < 20; j++) {
        writeAuditEvent(db, {
          eventType: 'SESSION_STARTED',
          username: 'dr.sharma',
          doctorName: 'Dr. Rajesh Sharma',
          workstationName: 'OP-BENCH-01',
          browserFamily: 'Chrome',
        });
      }

      const tInc0 = performance.now();
      const incSummary = getAuditSummary(db);
      const incMs = Math.round(performance.now() - tInc0);
      assert.equal(incSummary.auditChain.valid, true);
      assert.equal(incSummary.auditChain.mode, 'incremental');
      assert.equal(incSummary.auditChain.checkedCount, ROW_COUNT + 20);
      assert.equal(incSummary.auditChain.newlyVerifiedCount, 20);
      assert.ok(
        incMs < 250,
        `Expected incremental getAuditSummary() on 100,020 rows < 250ms, got ${incMs}ms (full scan was ${fullMs}ms, insert ${insertMs}ms)`
      );
      console.log(
        `[bench-100k] 100,020 rows: initial full summary=${fullMs}ms, incremental summary (+20 rows)=${incMs}ms`
      );

      // Tail truncation detection: attacker deletes the last 5 rows!
      db.prepare('DELETE FROM audit_logs WHERE id > ?').run(ROW_COUNT + 15);
      const incTruncated = verifyAuditChainIncremental(db);
      assert.equal(incTruncated.valid, false);
      assert.equal(incTruncated.reason, 'CHECKPOINT_TAIL_TRUNCATED');

      // Full verify & read-only verify-audit CLI MUST ALSO catch tail truncation relative to checkpoint!
      const fullTruncated = verifyAuditChain(db);
      assert.equal(fullTruncated.valid, false);
      assert.equal(fullTruncated.reason, 'CHECKPOINT_TAIL_TRUNCATED');

      const verifyCli = path.join(ROOT, 'scripts', 'verify-audit.mjs');
      let cliCaughtTrunc = false;
      try {
        execFileSync(process.execPath, [verifyCli, '--db', dbPath], { stdio: 'pipe' });
      } catch (err) {
        cliCaughtTrunc = err.status === 1 && /CHECKPOINT_TAIL_TRUNCATED/.test(String(err.stderr || ''));
      }
      assert.equal(cliCaughtTrunc, true, 'verify-audit CLI MUST fail with CHECKPOINT_TAIL_TRUNCATED');

      // Test mid-prefix deletion & retention housekeeping on a smaller fresh DB
      const smallDb = openDatabase(path.join(tmp, 'small.sqlite'), { seedCatalogs: false });
      try {
        writeAuditEvent(smallDb, { eventType: 'SESSION_STARTED', createdAt: '2020-01-01T00:00:00.000Z' });
        writeAuditEvent(smallDb, { eventType: 'SESSION_STOPPED', createdAt: '2020-01-02T00:00:00.000Z' });
        writeAuditEvent(smallDb, { eventType: 'FORM_SCANNED' });
        writeAuditEvent(smallDb, { eventType: 'FORM_AUTOFILLED' });

        // Establish checkpoint
        assert.equal(verifyAuditChainIncremental(smallDb).valid, true);
        // Legitimate retention purges 2020 prefix -> incremental AND full verify MUST remain valid!
        const hk = runHousekeeping(smallDb, { auditRetentionDays: 30 });
        assert.equal(hk.purgedAuditLogs, 2);
        const afterHkInc = verifyAuditChainIncremental(smallDb);
        assert.equal(afterHkInc.valid, true, `Expected valid incremental chain after retention, got ${JSON.stringify(afterHkInc)}`);
        assert.equal(verifyAuditChain(smallDb).valid, true);

        // Delete a row strictly BEFORE checkpoint (mid-table deletion) -> caught by incremental count check!
        const firstKept = smallDb.prepare('SELECT id FROM audit_logs ORDER BY id ASC LIMIT 1').get();
        smallDb.prepare('DELETE FROM audit_logs WHERE id = ?').run(firstKept.id);
        const midDel = verifyAuditChainIncremental(smallDb);
        assert.equal(midDel.valid, false);
        assert.equal(midDel.reason, 'ROW_COUNT_MISMATCH_BEFORE_CHECKPOINT');
      } finally {
        smallDb.close();
      }
    } finally {
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('Limit (d): simulated reverse-proxy hop verifies trustProxy loopback/intranet/untrusted client IP resolution, audit IP & per-IP rate limiting + preflight validator', async () => {
    const tmp = makeTmpDir('oosai-limit-d-');

    // A. Simulated reverse proxy with OOSAI_TRUST_PROXY=loopback
    const appLoopback = createBackendServer({
      port: 0,
      dataDir: tmp,
      dbPath: path.join(tmp, 'proxy-loopback.sqlite'),
      seedDemoUsers: true,
      trustProxy: 'loopback',
      loginMaxFailuresPerUser: 20,
      loginMaxFailuresPerIp: 3,
      ipLockoutSec: 300,
    });
    await appLoopback.start();
    const proxyLoop = startSimulatedProxy(appLoopback.server.address().port);
    const proxyLoopInfo = await proxyLoop.start();

    try {
      // Client A (10.50.1.10) tries spoofing X-Forwarded-For with rotating fake IPs across 3 bad logins:
      // Proxy appends 10.50.1.10 as rightmost hop -> backend MUST resolve 10.50.1.10 every time and lock ONLY 10.50.1.10!
      proxyLoop.setSimulatedClientIp('10.50.1.10');
      for (let i = 0; i < 3; i++) {
        const r = await apiLogin(
          proxyLoopInfo.url,
          {
            username: `spoof-user-${i}`,
            password: 'BadPassword!123',
            deviceId: `dev-proxy-a-${i}`,
            browserFamily: 'Chrome',
            browserFingerprint: `fp-proxy-a-${i}`,
            enrollmentKey: 'ONEHEALTH-INTRANET-2026',
          },
          { 'X-Forwarded-For': `203.0.113.${i + 1}` }
        );
        assert.equal(r.status, 401);
      }
      // 4th attempt from Client A MUST be IP-locked (429) even with another spoofed XFF!
      const lockedA = await apiLogin(
        proxyLoopInfo.url,
        {
          username: 'dr.sharma',
          password: 'Password@123',
          deviceId: 'dev-proxy-a-4',
          browserFamily: 'Chrome',
          browserFingerprint: 'fp-proxy-a-4',
          enrollmentKey: 'ONEHEALTH-INTRANET-2026',
        },
        { 'X-Forwarded-For': '198.51.100.77' }
      );
      assert.equal(lockedA.status, 429);
      assert.equal(lockedA.data.code, 'AUTH_RATE_LIMITED');

      // Client B (10.50.1.20) through the EXACT SAME loopback proxy MUST NOT be blocked and MUST log 10.50.1.20!
      proxyLoop.setSimulatedClientIp('10.50.1.20');
      const okB = await apiLogin(
        proxyLoopInfo.url,
        {
          username: 'dr.sharma',
          password: 'Password@123',
          deviceId: 'dev-proxy-b-1',
          browserFamily: 'Chrome',
          browserFingerprint: 'fp-proxy-b-1',
          enrollmentKey: 'ONEHEALTH-INTRANET-2026',
        },
        { 'X-Forwarded-For': '8.8.8.8' }
      );
      assert.equal(okB.status, 200);
      const loginIpB = appLoopback.db
        .prepare("SELECT ip_address FROM audit_logs WHERE event_type = 'AUTH_LOGIN' ORDER BY id DESC LIMIT 1")
        .get().ip_address;
      assert.equal(loginIpB, '10.50.1.20', 'Audit log MUST record real client IP behind loopback proxy');

      const failIpsA = appLoopback.db
        .prepare("SELECT DISTINCT ip_address FROM audit_logs WHERE event_type = 'AUTH_FAILED'")
        .all()
        .map((r) => r.ip_address);
      assert.deepEqual(failIpsA, ['10.50.1.10']);
    } finally {
      await proxyLoop.close();
      await appLoopback.close();
    }

    // B. Simulated reverse proxy with OOSAI_TRUST_PROXY=intranet (ignores spoofed leftmost intranet IP!)
    const appIntranet = createBackendServer({
      port: 0,
      dataDir: tmp,
      dbPath: path.join(tmp, 'proxy-intranet.sqlite'),
      seedDemoUsers: true,
      trustProxy: 'intranet',
      loginMaxFailuresPerUser: 20,
      loginMaxFailuresPerIp: 2,
      ipLockoutSec: 300,
    });
    await appIntranet.start();
    const proxyIntra = startSimulatedProxy(appIntranet.server.address().port);
    const proxyIntraInfo = await proxyIntra.start();
    try {
      proxyIntra.setSimulatedClientIp('10.60.2.30');
      for (let i = 0; i < 2; i++) {
        const r = await apiLogin(
          proxyIntraInfo.url,
          {
            username: `intra-bad-${i}`,
            password: 'BadPassword!123',
            deviceId: `dev-intra-${i}`,
            browserFamily: 'Chrome',
            browserFingerprint: `fp-intra-${i}`,
            enrollmentKey: 'ONEHEALTH-INTRANET-2026',
          },
          { 'X-Forwarded-For': `10.99.99.${i + 1}` } // Spoofed private IP!
        );
        assert.equal(r.status, 401);
      }
      const lockedIntra = await apiLogin(
        proxyIntraInfo.url,
        {
          username: 'dr.sharma',
          password: 'Password@123',
          deviceId: 'dev-intra-3',
          browserFamily: 'Chrome',
          browserFingerprint: 'fp-intra-3',
          enrollmentKey: 'ONEHEALTH-INTRANET-2026',
        },
        { 'X-Forwarded-For': '10.88.88.88' }
      );
      assert.equal(lockedIntra.status, 429);
      const loggedIps = appIntranet.db
        .prepare("SELECT DISTINCT ip_address FROM audit_logs WHERE event_type = 'AUTH_FAILED'")
        .all()
        .map((r) => r.ip_address);
      assert.deepEqual(loggedIps, ['10.60.2.30'], 'intranet mode MUST ignore spoofed leftmost private IP');
    } finally {
      await proxyIntra.close();
      await appIntranet.close();
    }

    // C. Untrusted peer (OOSAI_TRUST_PROXY=off AND explicit list excluding 127.0.0.1) MUST ignore spoofed XFF!
    const appUntrusted = createBackendServer({
      port: 0,
      dataDir: tmp,
      dbPath: path.join(tmp, 'proxy-untrusted.sqlite'),
      seedDemoUsers: true,
      trustProxy: '10.99.0.1', // 127.0.0.1 is NOT trusted!
      loginMaxFailuresPerUser: 20,
      loginMaxFailuresPerIp: 2,
      ipLockoutSec: 300,
    });
    await appUntrusted.start();
    const untrustedUrl = `http://127.0.0.1:${appUntrusted.server.address().port}`;
    try {
      for (let i = 0; i < 2; i++) {
        const r = await apiLogin(
          untrustedUrl,
          {
            username: `direct-bad-${i}`,
            password: 'BadPassword!123',
            deviceId: `dev-dir-${i}`,
            browserFamily: 'Chrome',
            browserFingerprint: `fp-dir-${i}`,
            enrollmentKey: 'ONEHEALTH-INTRANET-2026',
          },
          { 'X-Forwarded-For': `10.77.77.${i + 1}`, 'X-Forwarded-Proto': 'https' }
        );
        assert.equal(r.status, 401);
      }
      const lockedDirect = await apiLogin(
        untrustedUrl,
        {
          username: 'dr.sharma',
          password: 'Password@123',
          deviceId: 'dev-dir-3',
          browserFamily: 'Chrome',
          browserFingerprint: 'fp-dir-3',
          enrollmentKey: 'ONEHEALTH-INTRANET-2026',
        },
        { 'X-Forwarded-For': '10.77.77.99' }
      );
      assert.equal(lockedDirect.status, 429, 'Untrusted peer rotating XFF MUST still hit per-IP lockout on 127.0.0.1');
      const directIps = appUntrusted.db
        .prepare("SELECT DISTINCT ip_address FROM audit_logs WHERE event_type = 'AUTH_FAILED'")
        .all()
        .map((r) => r.ip_address);
      assert.deepEqual(directIps, ['127.0.0.1'], 'Spoofed XFF from untrusted peer MUST be ignored');
    } finally {
      await appUntrusted.close();
    }

    // D. deploy/preflight.mjs validation checks (fails bad configs, passes valid prod config)
    const badEnvPath = path.join(tmp, 'bad.env');
    fs.writeFileSync(
      badEnvPath,
      [
        'NODE_ENV=production',
        'OOSAI_HOST=127.0.0.1',
        'OOSAI_JWT_SECRET=short',
        'OOSAI_ENROLLMENT_KEY=ONEHEALTH-INTRANET-2026',
        'OOSAI_SEED_DEMO=1',
        'OOSAI_TRUST_PROXY=not-an-ip-or-mode',
        'OOSAI_ALLOWED_ORIGINS=*,http://bad-origin/with-path',
        `OOSAI_MODELS_DIR=${path.join(tmp, 'empty-models')}`,
        `OOSAI_DB_PATH=${path.join(tmp, 'missing-dir', 'db.sqlite')}`,
      ].join('\n')
    );
    const badRes = runPreflight({ envFile: badEnvPath });
    assert.equal(badRes.ok, false);
    const failedNames = new Set(badRes.checks.filter((c) => c.status === 'FAIL').map((c) => c.name));
    assert.ok(failedNames.has('secrets'));
    assert.ok(failedNames.has('trust_proxy'));
    assert.ok(failedNames.has('allowed_origins'));
    assert.ok(failedNames.has('whisper_models'));
    assert.ok(failedNames.has('db_dir_writable'));

    // Valid production env file pointing to real provisioned Whisper models & writable data dir MUST PASS!
    const goodEnvPath = path.join(tmp, 'good.env');
    const goodDbDir = path.join(tmp, 'prod-data');
    fs.mkdirSync(goodDbDir, { recursive: true });
    fs.writeFileSync(
      goodEnvPath,
      [
        'NODE_ENV=production',
        'OOSAI_HOST=127.0.0.1',
        'OOSAI_PORT=8787',
        'OOSAI_JWT_SECRET=9f8e7d6c5b4a39281716151413121110aabbccddeeff00112233445566778899',
        'OOSAI_ENROLLMENT_KEY=HospitalProdEnrollKey_2026_XYZ!',
        'OOSAI_TRUST_PROXY=loopback',
        'OOSAI_ALLOWED_ORIGINS=https://emr.myhospital.org',
        'OOSAI_SEED_DEMO=0',
        `OOSAI_DATA_DIR=${goodDbDir}`,
        `OOSAI_DB_PATH=${path.join(goodDbDir, 'oosai-lite.sqlite')}`,
        `OOSAI_MODELS_DIR=${path.join(ROOT, 'backend', 'data', 'models')}`,
      ].join('\n')
    );
    const goodRes = runPreflight({ envFile: goodEnvPath });
    assert.equal(goodRes.ok, true, `Expected valid prod preflight to pass, got ${JSON.stringify(goodRes.checks, null, 2)}`);

    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('Limit (e) unit check: RecordedAudioTimeline + ProgressiveTranscriptionTracker compacts raw PCM prefix to stay bounded over a 10-minute session', () => {
    const sr = 16000;
    const timeline = new RecordedAudioTimeline();
    const tracker = new ProgressiveTranscriptionTracker(timeline, {
      sampleRate: sr,
      minSegmentMs: 3000,
      minSpeechMs: 1200,
      silenceSplitMs: 700,
      maxSegmentMs: 15000,
      hardMaxMs: 18000,
      compactGuardMs: 15000,
    });

    const frameSamples = 1600; // 100ms frames
    const speechFrame = new Float32Array(frameSamples).fill(0.1);
    const silenceFrame = new Float32Array(frameSamples);

    let peakRetainedSamples = 0;
    let completedJobs = 0;

    // Simulate 10 full minutes (600s = 6,000 frames): repeating 5s speech + 1s silence cycles
    for (let f = 0; f < 6000; f++) {
      const cyclePos = f % 60;
      const isSpeech = cyclePos < 50;
      const frame = isSpeech ? speechFrame : silenceFrame;
      const ref = timeline.appendFrame(frame);
      const job = tracker.observeFrame(ref, frame.length, isSpeech);
      if (job) {
        tracker.completeJob(job.segmentId, job.jobId, job.epoch, {
          text: `Segment ${++completedJobs}.`,
          latencyMs: 120,
          durationSec: 6.0,
        });
      }
      const retained = timeline.getRetainedPcmSamples();
      if (retained > peakRetainedSamples) peakRetainedSamples = retained;
    }

    assert.equal(timeline.getTotalRecordedSamples(), 600 * sr);
    assert.ok(completedJobs >= 90, `Expected >=90 progressive jobs over 10 min, got ${completedJobs}`);
    assert.ok(
      timeline.getCompactedPcmSamples() >= 550 * sr,
      `Expected >=550s of raw PCM freed via compaction, got ${(timeline.getCompactedPcmSamples() / sr).toFixed(1)}s`
    );
    // Peak retained PCM in RAM MUST stay under 35s (~2.2 MB) instead of 600s (~38.4 MB)!
    assert.ok(
      peakRetainedSamples <= 35 * sr,
      `Expected bounded peak retained PCM <= 35s, got ${(peakRetainedSamples / sr).toFixed(1)}s`
    );

    // Late remove command at the end of the 10-minute session MUST still excise cleanly & split without losing cached segments!
    const curSegId = timeline.activeSegment.id;
    const tipOrig = timeline.activeSegment.totalSamples + timeline.activeSegment.removedOffset;
    const okRemove = timeline.insertRemoveAtRange(curSegId, tipOrig - 2 * sr, tipOrig, 'headache');
    assert.equal(okRemove, true);

    const exported = timeline.exportSegmentsWithMeta();
    const postStopPlan = tracker.buildPostStopPlan(exported);
    assert.ok(postStopPlan.reusedSegments >= 90, `Expected >=90 reused segments, got ${postStopPlan.reusedSegments}`);
    assert.ok(
      postStopPlan.remainingSamples <= 10 * sr,
      `Expected short post-STOP remaining tail <= 10s, got ${(postStopPlan.remainingSamples / sr).toFixed(2)}s`
    );
    assert.ok(postStopPlan.plan.some((p) => p.type === 'remove' && p.target === 'headache'));
  });

  it('Adversarial hardening regressions: type validation, shared-workstation token invalidation, housekeeping tamper preservation, X-Forwarded-Proto HSTS, preflight isolation, backup env parser & CLI stdin', async () => {
    const tmp = makeTmpDir('oosai-adv-reg-');
    const dbPath = path.join(tmp, 'adv.sqlite');
    const app = createBackendServer({
      port: 0,
      dataDir: tmp,
      dbPath,
      seedDemoUsers: true,
      trustProxy: 'loopback',
    });
    const started = await app.start();
    assert.ok(started.port > 0, `app.start() with port:0 must return actual ephemeral port, got ${started.port}`);
    assert.equal(started.url, `http://127.0.0.1:${started.port}`);

    const proxy = startSimulatedProxy(started.port);
    const proxyInfo = await proxy.start();

    try {
      // 1. Non-string JSON types on /api/v1/auth/login MUST return 400 cleanly (never 500!)
      const rBadObj = await apiLogin(started.url, {
        username: { bad: 1 },
        password: 'x',
        deviceId: 'dev-bad-type',
        browserFamily: 'Chrome',
        browserFingerprint: 'fp-bad',
      });
      assert.equal(rBadObj.status, 400);

      const rBadPwdNum = await apiLogin(started.url, {
        username: 'dr.sharma',
        password: 12345,
        deviceId: 'dev-bad-type',
        browserFamily: 'Chrome',
        browserFingerprint: 'fp-bad',
        enrollmentKey: 'ONEHEALTH-INTRANET-2026',
      });
      assert.equal(rBadPwdNum.status, 400);

      // 2. Shared-workstation user switch MUST immediately invalidate prior user's access JWT & refresh token!
      const sharmaSess = await apiLogin(started.url, {
        username: 'dr.sharma',
        password: 'Password@123',
        deviceId: 'shared-ws-1',
        workstationName: 'OP-SHARED-01',
        browserFamily: 'Chrome',
        browserFingerprint: 'fp-shared-1',
        enrollmentKey: 'ONEHEALTH-INTRANET-2026',
      });
      assert.equal(sharmaSess.status, 200);
      const sharmaHdrs = makeAuthHeaders(sharmaSess.data.accessToken, 'shared-ws-1', 'fp-shared-1');
      assert.equal((await fetch(`${started.url}/api/v1/auth/me`, { headers: sharmaHdrs })).status, 200);

      const meeraSess = await apiLogin(started.url, {
        username: 'dr.meera',
        password: 'Password@123',
        deviceId: 'shared-ws-1',
        workstationName: 'OP-SHARED-01',
        browserFamily: 'Chrome',
        browserFingerprint: 'fp-shared-1',
      });
      assert.equal(meeraSess.status, 200);
      const staleSharma = await fetch(`${started.url}/api/v1/auth/me`, { headers: sharmaHdrs });
      assert.equal(staleSharma.status, 401, 'Prior user access JWT on shared workstation MUST be rejected after another user signs in');
      assert.equal((await staleSharma.json()).code, 'TOKEN_REVOKED');

      // 3. CLI manage-users --password-stdin + live immediate JWT invalidation via CLI logout-all!
      const cli = path.join(ROOT, 'scripts', 'manage-users.mjs');
      const meeraHdrs = makeAuthHeaders(meeraSess.data.accessToken, 'shared-ws-1', 'fp-shared-1');
      assert.equal((await fetch(`${started.url}/api/v1/auth/me`, { headers: meeraHdrs })).status, 200);
      execFileSync(process.execPath, [cli, '--db', dbPath, 'logout-all', '--username', 'dr.meera'], { stdio: 'pipe' });
      const meeraAfterCliLogout = await fetch(`${started.url}/api/v1/auth/me`, { headers: meeraHdrs });
      assert.equal(meeraAfterCliLogout.status, 401, 'CLI logout-all MUST immediately invalidate live server access JWT');

      execFileSync(
        process.execPath,
        [cli, '--db', dbPath, 'reset-password', '--username', 'dr.meera', '--password-stdin'],
        { input: 'Meera#Stdin2026!Ok\n', stdio: ['pipe', 'pipe', 'pipe'] }
      );
      const meeraNewLogin = await apiLogin(started.url, {
        username: 'dr.meera',
        password: 'Meera#Stdin2026!Ok',
        deviceId: 'shared-ws-1',
        browserFamily: 'Chrome',
        browserFingerprint: 'fp-shared-1',
      });
      assert.equal(meeraNewLogin.status, 200);

      // 4. X-Forwarded-Proto: https sets HSTS ONLY through trusted proxy, NOT from untrusted direct peer!
      const proxiedHealth = await fetch(`${proxyInfo.url}/api/v1/health`);
      assert.match(proxiedHealth.headers.get('strict-transport-security') || '', /max-age=31536000/);

      const appOff = createBackendServer({
        port: 0,
        dataDir: tmp,
        dbPath: path.join(tmp, 'off.sqlite'),
        trustProxy: 'off',
      });
      const offInfo = await appOff.start();
      try {
        const spoofedProto = await fetch(`${offInfo.url}/api/v1/health`, {
          headers: { 'X-Forwarded-Proto': 'https' },
        });
        assert.equal(
          spoofedProto.headers.get('strict-transport-security'),
          null,
          'Spoofed X-Forwarded-Proto from untrusted peer MUST NOT trigger HSTS'
        );
      } finally {
        await appOff.close();
      }

      // 5. byDoctor.failed_auth_events includes DEVICE_REJECTED consistently with failedLoginSummary!
      await apiLogin(started.url, {
        username: 'dr.sharma',
        password: 'Password@123',
        deviceId: 'unregistered-ws-99',
        browserFamily: 'Chrome',
        browserFingerprint: 'fp-unreg-99',
      });
      const summary = getAuditSummary(app.db);
      const sharmaDoc = summary.byDoctor.find((d) => d.username === 'dr.sharma');
      assert.ok(sharmaDoc && sharmaDoc.failed_auth_events >= 1, 'byDoctor.failed_auth_events must include DEVICE_REJECTED');

      // 6. CSV leading-whitespace formula neutralization
      const csvWsFormula = formatAuditLogsCsv([
        { id: 1, created_at: '2026-12-19T00:00:00Z', event_type: 'TEST', username: '  =HYPERLINK("x")' },
      ]);
      assert.ok(csvWsFormula.includes("'  =HYPERLINK"), 'Leading-space formula must be neutralized in CSV');

      // 7. Housekeeping MUST NOT mask a pre-existing mid-prefix deletion!
      const hkDbPath = path.join(tmp, 'hk-tamper.sqlite');
      const hkDb = openDatabase(hkDbPath, { seedCatalogs: false });
      try {
        writeAuditEvent(hkDb, { eventType: 'SESSION_STARTED', createdAt: '2020-01-01T00:00:00.000Z' });
        writeAuditEvent(hkDb, { eventType: 'SESSION_STOPPED', createdAt: '2020-01-02T00:00:00.000Z' });
        writeAuditEvent(hkDb, { eventType: 'FORM_SCANNED' });
        writeAuditEvent(hkDb, { eventType: 'FORM_SCANNED' });
        writeAuditEvent(hkDb, { eventType: 'FORM_AUTOFILLED' });
        assert.equal(verifyAuditChainIncremental(hkDb).valid, true);
        hkDb.prepare('DELETE FROM audit_logs WHERE id = 4').run();
        assert.equal(verifyAuditChainIncremental(hkDb).reason, 'ROW_COUNT_MISMATCH_BEFORE_CHECKPOINT');
        runHousekeeping(hkDb, { auditRetentionDays: 30 });
        const postHk = verifyAuditChainIncremental(hkDb);
        assert.equal(postHk.valid, false, 'Housekeeping MUST NOT mask prior mid-prefix tampering!');
        assert.equal(postHk.reason, 'ROW_COUNT_MISMATCH_BEFORE_CHECKPOINT');
      } finally {
        hkDb.close();
      }

      // 8. Preflight: zero ambient process.env leakage + numeric validation + world-readable env file warning!
      const envDir = path.join(tmp, 'pf-data');
      fs.mkdirSync(envDir, { recursive: true });
      const pfEnvPath = path.join(tmp, 'pf.env');
      fs.writeFileSync(
        pfEnvPath,
        [
          'NODE_ENV=production',
          'OOSAI_HOST=127.0.0.1',
          'OOSAI_PORT=8787',
          'OOSAI_JWT_SECRET=9f8e7d6c5b4a39281716151413121110aabbccddeeff00112233445566778899',
          'OOSAI_ENROLLMENT_KEY=HospitalProdEnrollKey_2026_XYZ!',
          'OOSAI_TRUST_PROXY=loopback',
          `OOSAI_DATA_DIR=${envDir}`,
          `OOSAI_MODELS_DIR=${path.join(ROOT, 'backend', 'data', 'models')}`,
        ].join('\n'),
        { mode: 0o644 }
      );
      const prevDbEnv = process.env.OOSAI_DB_PATH;
      process.env.OOSAI_DB_PATH = '/nonexistent/ambient/leaked.sqlite';
      try {
        const pfRes = runPreflight({ envFile: pfEnvPath });
        assert.equal(pfRes.ok, true, `Preflight must not leak ambient process.env.OOSAI_DB_PATH: ${JSON.stringify(pfRes.checks)}`);
        assert.equal(pfRes.configSummary.dbPath, path.join(envDir, 'oosai-lite.sqlite'));
        assert.ok(
          pfRes.checks.some((c) => c.name === 'env_file_permissions' && c.status === 'WARN'),
          'Expected warning on world-readable 0644 env file'
        );
        fs.chmodSync(pfEnvPath, 0o640);
        const pfSecure = runPreflight({ envFile: pfEnvPath });
        assert.ok(!pfSecure.checks.some((c) => c.name === 'env_file_permissions'), '0640 env file should not warn');
      } finally {
        if (prevDbEnv === undefined) delete process.env.OOSAI_DB_PATH;
        else process.env.OOSAI_DB_PATH = prevDbEnv;
      }

      const badNumRes = runPreflight({
        env: {
          NODE_ENV: 'production',
          OOSAI_PORT: 'not-a-port',
          OOSAI_ACCESS_TTL: '1h',
          OOSAI_JWT_SECRET: '9f8e7d6c5b4a39281716151413121110aabbccddeeff00112233445566778899',
          OOSAI_ENROLLMENT_KEY: 'HospitalProdEnrollKey_2026_XYZ!',
          OOSAI_DATA_DIR: envDir,
          OOSAI_MODELS_DIR: path.join(ROOT, 'backend', 'data', 'models'),
        },
      });
      assert.equal(badNumRes.ok, false);
      assert.ok(badNumRes.checks.some((c) => c.name === 'numeric_config' && c.status === 'FAIL'));

      // 9. backup-sqlite.sh parses `export OOSAI_DB_PATH=... # inline comment` cleanly!
      const bkEnv = path.join(tmp, 'bk.env');
      fs.writeFileSync(bkEnv, `export OOSAI_DB_PATH="${dbPath}" # inline comment\n`);
      const bkOut = execFileSync(
        'bash',
        [path.join(ROOT, 'deploy', 'backup-sqlite.sh'), '--app-dir', ROOT, '--env', bkEnv, '--out-dir', path.join(tmp, 'backups')],
        { encoding: 'utf8' }
      );
      assert.match(bkOut, /\[backup-sqlite\] SUCCESS:/);

      // 10. Extension apiClient.refreshAuthSession() single-flight deduplication prevents false REFRESH_TOKEN_REUSE!
      const memStore = { oosai_backend_url: started.url };
      const keyMap = new Map();
      const prevChrome = globalThis.chrome;
      const prevBrowser = globalThis.browser;
      globalThis.browser = {
        runtime: { id: 'test-ext', getManifest: () => ({ version: '1.0.0' }) },
        storage: {
          local: {
            get: async (keys) => {
              const out = {};
              for (const k of Array.isArray(keys) ? keys : [keys]) {
                if (k in memStore) out[k] = memStore[k];
              }
              return out;
            },
            set: async (obj) => Object.assign(memStore, obj),
            remove: async (keys) => {
              for (const k of Array.isArray(keys) ? keys : [keys]) delete memStore[k];
            },
          },
        },
      };
      const devIdentityMod = await import('../../extension/src/common/deviceIdentity.js');
      devIdentityMod.setDeviceKeyStoreForTesting({
        savePrivateKey: async (id, key) => { keyMap.set(id, key); },
        loadPrivateKey: async (id) => keyMap.get(id) || null,
      });
      try {
        const apiClient = await import('../../extension/src/common/apiClient.js');
        const extSess = await apiClient.loginDoctor({
          username: 'dr.meera',
          password: 'Meera#Stdin2026!Ok',
          workstationName: 'OP-EXT-DEDUP-01',
          enrollmentKey: 'ONEHEALTH-INTRANET-2026',
          backendUrl: started.url,
        });
        assert.ok(extSess.refreshToken);
        const [ref1, ref2, ref3] = await Promise.all([
          apiClient.refreshAuthSession(),
          apiClient.refreshAuthSession(),
          apiClient.refreshAuthSession(),
        ]);
        assert.ok(ref1?.accessToken && ref2?.accessToken && ref3?.accessToken, 'All 3 concurrent refreshes must resolve to the same fresh session');
        assert.equal(ref1.accessToken, ref2.accessToken);
        assert.equal(ref2.accessToken, ref3.accessToken);
        const extIdentity = await devIdentityMod.getOrCreateDeviceIdentity();
        const verifyFresh = await fetch(`${started.url}/api/v1/auth/me`, {
          headers: makeAuthHeaders(ref1.accessToken, extIdentity.deviceId, extIdentity.browserFingerprint),
        });
        assert.equal(verifyFresh.status, 200, 'Deduplicated refresh MUST NOT trigger REFRESH_TOKEN_REUSE revocation!');
      } finally {
        devIdentityMod.setDeviceKeyStoreForTesting(null);
        if (prevChrome === undefined) delete globalThis.chrome;
        else globalThis.chrome = prevChrome;
        if (prevBrowser === undefined) delete globalThis.browser;
        else globalThis.browser = prevBrowser;
      }
    } finally {
      await proxy.close();
      await app.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
