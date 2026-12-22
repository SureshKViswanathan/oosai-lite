import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createBackendServer } from '../../backend/src/server.js';

describe('Ultra-Thin CPU Intranet Backend Integration Tests', () => {
  let app;
  let baseUrl;
  let tmpDir;
  let modelsDir;
  let siblingSecretDir;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oosai-backend-test-'));
    modelsDir = path.join(tmpDir, 'models');
    siblingSecretDir = path.join(tmpDir, 'models-secret');
    fs.mkdirSync(modelsDir, { recursive: true });
    fs.mkdirSync(siblingSecretDir, { recursive: true });
    fs.writeFileSync(path.join(modelsDir, 'ok.json'), '{"ok":true}');
    fs.writeFileSync(path.join(siblingSecretDir, 'secret.txt'), 'TOP_SECRET_DO_NOT_LEAK');

    app = createBackendServer({
      port: 0,
      dataDir: tmpDir,
      modelsDir,
      dbPath: path.join(tmpDir, 'test.sqlite'),
      seedDemoUsers: true,
    });
    await app.start();
    const addr = app.server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('reports zero-GPU & zero-audio health with minimal RSS memory', async () => {
    const res = await fetch(`${baseUrl}/api/v1/health`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.gpuRequired, false);
    assert.equal(data.zeroAudioPolicy, true);
    assert.ok(data.rssMB < 250, `Expected low RSS memory, got ${data.rssMB}MB`);
  });

  it('strictly blocks raw audio MIME types, snake_case audio keys, and base64 WAV headers with HTTP 415', async () => {
    const r1 = await fetch(`${baseUrl}/api/v1/audit/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav' },
      body: Buffer.from('RIFF....WAVE'),
    });
    assert.equal(r1.status, 415);
    assert.equal((await r1.json()).code, 'AUDIO_FORBIDDEN');

    const r2 = await fetch(`${baseUrl}/api/v1/audit/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ eventType: 'TEST', audioBase64: 'UklGRg==' }),
    });
    assert.equal(r2.status, 415);
    assert.equal((await r2.json()).code, 'AUDIO_FORBIDDEN');

    // Snake_case audio key inside metadata
    const r3 = await fetch(`${baseUrl}/api/v1/audit/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ eventType: 'TEST', metadata: { audio_base64: 'AAAA' } }),
    });
    assert.equal(r3.status, 415);
    assert.equal((await r3.json()).code, 'AUDIO_FORBIDDEN');

    // Disguised raw RIFF/WAVE binary base64 under an innocent key name
    const wavHeaderB64 = Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ').toString('base64');
    const r4 = await fetch(`${baseUrl}/api/v1/audit/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ eventType: 'TEST', metadata: { innocentNote: wavHeaderB64 } }),
    });
    assert.equal(r4.status, 415);
    assert.equal((await r4.json()).code, 'AUDIO_FORBIDDEN');
  });

  it('blocks unauthenticated adminView bypass and sibling-directory model path traversal', async () => {
    const unauthSummary = await fetch(`${baseUrl}/api/v1/audit/summary?adminView=1`);
    assert.equal(unauthSummary.status, 401);

    const unauthLogs = await fetch(`${baseUrl}/api/v1/audit/logs?adminView=1`);
    assert.equal(unauthLogs.status, 401);

    // Sibling prefix path traversal (../models-secret/secret.txt) MUST be blocked with 403
    const traversal = await fetch(`${baseUrl}/api/v1/models/..%2Fmodels-secret%2Fsecret.txt`);
    assert.equal(traversal.status, 403);

    // Malformed percent encoding MUST return 400 cleanly (never hang)
    const malformed = await fetch(`${baseUrl}/api/v1/models/%E0%A4%A`);
    assert.equal(malformed.status, 400);

    // Valid model asset serves 200
    const okAsset = await fetch(`${baseUrl}/api/v1/models/ok.json`);
    assert.equal(okAsset.status, 200);
    assert.deepEqual(await okAsset.json(), { ok: true });
  });

  it('enforces intranet & browser-extension CORS origins and blocks public internet origins', async () => {
    const allowedOrigins = [
      'chrome-extension://abcdefghijklmnop',
      'moz-extension://12345678-aaaa-bbbb-cccc',
      'safari-web-extension://9999-test-ext',
      'http://127.0.0.1:4200',
      'http://10.10.5.20:8080',
    ];
    for (const origin of allowedOrigins) {
      const r = await fetch(`${baseUrl}/api/v1/health`, { headers: { Origin: origin } });
      assert.equal(r.status, 200, `Expected ${origin} to be allowed`);
      assert.equal(r.headers.get('access-control-allow-origin'), origin);
      assert.equal(r.headers.get('vary'), 'Origin');
    }

    // Disallowed public internet origin MUST be rejected with 403 and NO ACAO header
    const badHealth = await fetch(`${baseUrl}/api/v1/health`, {
      headers: { Origin: 'https://evil-public-site.example.com' },
    });
    assert.equal(badHealth.status, 403);
    assert.equal(badHealth.headers.get('access-control-allow-origin'), null);
    assert.equal((await badHealth.json()).code, 'CORS_ORIGIN_FORBIDDEN');

    const badPreflight = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil-public-site.example.com' },
    });
    assert.equal(badPreflight.status, 403);
    assert.equal(badPreflight.headers.get('access-control-allow-origin'), null);

    const badModel = await fetch(`${baseUrl}/api/v1/models/ok.json`, {
      headers: { Origin: 'https://evil-public-site.example.com' },
    });
    assert.equal(badModel.status, 403);
    assert.equal(badModel.headers.get('access-control-allow-origin'), null);

    // Allowed extension origin reading missing model asset (404) MUST still get CORS headers (not opaque error)
    const missingModelCors = await fetch(`${baseUrl}/api/v1/models/does-not-exist.onnx`, {
      headers: { Origin: 'chrome-extension://abcdefghijklmnop' },
    });
    assert.equal(missingModelCors.status, 404);
    assert.equal(missingModelCors.headers.get('access-control-allow-origin'), 'chrome-extension://abcdefghijklmnop');

    // Non-canonical Origin header with path/credentials MUST be rejected with 403
    const badPathOrigin = await fetch(`${baseUrl}/api/v1/health`, {
      headers: { Origin: 'http://127.0.0.1:4200/evil' },
    });
    assert.equal(badPathOrigin.status, 403);
    assert.equal(badPathOrigin.headers.get('access-control-allow-origin'), null);

    // Explicit allowedOrigins config permits exact configured origin while still rejecting others
    const customTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oosai-cors-test-'));
    const customApp = createBackendServer({
      port: 0,
      dataDir: customTmp,
      modelsDir,
      dbPath: path.join(customTmp, 'cors.sqlite'),
      allowedOrigins: ['https://emr.myhospital.org'],
    });
    try {
      await customApp.start();
      const customUrl = `http://127.0.0.1:${customApp.server.address().port}`;
      const okCustom = await fetch(`${customUrl}/api/v1/health`, {
        headers: { Origin: 'https://emr.myhospital.org' },
      });
      assert.equal(okCustom.status, 200);
      assert.equal(okCustom.headers.get('access-control-allow-origin'), 'https://emr.myhospital.org');

      const stillBlocked = await fetch(`${customUrl}/api/v1/health`, {
        headers: { Origin: 'https://other-public.org' },
      });
      assert.equal(stillBlocked.status, 403);
    } finally {
      await customApp.close();
      fs.rmSync(customTmp, { recursive: true, force: true });
    }
  });

  it('enforces enrollment key, ECDSA attestation, anti-hijack binding, refresh rotation, RBAC, logout revocation, concurrent writes, and device revocation', async () => {
    // 0. Unknown workstation missing enrollmentKey MUST be rejected with 403
    const noKeyRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'dr.sharma',
        password: 'Password@123',
        deviceId: 'rogue-unregistered-ws',
        browserFamily: 'Chrome',
        browserFingerprint: 'fp-rogue',
      }),
    });
    assert.equal(noKeyRes.status, 403);
    assert.equal((await noKeyRes.json()).code, 'INVALID_ENROLLMENT_KEY');

    // Generate real ECDSA P-256 workstation keypair
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const publicKeyJwk = publicKey.export({ format: 'jwk' });
    const deviceId = 'ws-test-device-001';
    const browserFp = 'fp-chrome-159-test';
    const signNonce = (n) =>
      crypto.sign('sha256', Buffer.from(`${deviceId}:${n}`), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64');

    // 1. Login & enroll workstation with valid enrollment key + ECDSA attestation
    const loginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'dr.sharma',
        password: 'Password@123',
        deviceId,
        workstationName: 'OP-ROOM-01',
        browserFamily: 'Chrome',
        browserVersion: '159.0',
        browserFingerprint: browserFp,
        extensionVersion: '1.0.0',
        publicKeyJwk,
        enrollmentKey: 'ONEHEALTH-INTRANET-2026',
        attestationNonce: 'nonce-12345',
        attestationSignature: signNonce('nonce-12345'),
      }),
    });
    assert.equal(loginRes.status, 200);
    const loginData = await loginRes.json();
    assert.ok(loginData.accessToken);
    assert.ok(loginData.refreshToken);
    assert.equal(loginData.user.doctorName, 'Dr. Rajesh Sharma');

    // 1b. Hijack attempts on existing enrolled device MUST fail:
    //     - omitting ECDSA signature
    const omitSigRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'dr.sharma',
        password: 'Password@123',
        deviceId,
        browserFamily: 'Chrome',
        browserFingerprint: browserFp,
      }),
    });
    assert.equal(omitSigRes.status, 403);
    assert.equal((await omitSigRes.json()).code, 'INVALID_DEVICE_SIGNATURE');

    //     - swapping attacker ECDSA keypair
    const attackerKeys = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const attackerSig = crypto.sign('sha256', Buffer.from(`${deviceId}:att-nonce`), { key: attackerKeys.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64');
    const swapKeyRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'dr.sharma',
        password: 'Password@123',
        deviceId,
        browserFamily: 'Chrome',
        browserFingerprint: browserFp,
        publicKeyJwk: attackerKeys.publicKey.export({ format: 'jwk' }),
        attestationNonce: 'att-nonce',
        attestationSignature: attackerSig,
      }),
    });
    assert.equal(swapKeyRes.status, 403);
    assert.equal((await swapKeyRes.json()).code, 'INVALID_DEVICE_SIGNATURE');

    //     - swapping browser fingerprint / browser family
    const swapBrowserRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'dr.sharma',
        password: 'Password@123',
        deviceId,
        browserFamily: 'Safari',
        browserFingerprint: 'fp-safari-other',
        attestationNonce: 'nonce-swap',
        attestationSignature: signNonce('nonce-swap'),
      }),
    });
    assert.equal(swapBrowserRes.status, 403);
    assert.equal((await swapBrowserRes.json()).code, 'DEVICE_BINDING_MISMATCH');

    const goodHeaders = {
      Authorization: `Bearer ${loginData.accessToken}`,
      'Content-Type': 'application/json',
      'X-OOSAI-Device-Id': deviceId,
      'X-OOSAI-Browser-Fingerprint': browserFp,
      'X-OOSAI-Browser': 'Chrome/159.0',
      'X-OOSAI-Extension-Version': '1.0.0',
    };

    // 2. Reject token replayed from a different workstation/browser (403 DEVICE_BINDING_MISMATCH)
    const stolenRes = await fetch(`${baseUrl}/api/v1/masters/bundle`, {
      headers: {
        ...goodHeaders,
        'X-OOSAI-Device-Id': 'other-workstation-999',
        'X-OOSAI-Browser-Fingerprint': 'fp-firefox-999',
      },
    });
    assert.equal(stolenRes.status, 403);
    assert.equal((await stolenRes.json()).code, 'DEVICE_BINDING_MISMATCH');

    // 3. Master catalog sync + 304 ETag caching
    const catRes = await fetch(`${baseUrl}/api/v1/masters/bundle`, { headers: goodHeaders });
    assert.equal(catRes.status, 200);
    const etag = catRes.headers.get('etag');
    const bundle = await catRes.json();
    assert.ok(bundle.prescriptions.length >= 30);
    assert.ok(bundle.investigations.length >= 25);

    const cat304 = await fetch(`${baseUrl}/api/v1/masters/bundle`, {
      headers: { ...goodHeaders, 'If-None-Match': etag },
    });
    assert.equal(cat304.status, 304);

    // 4. RBAC: regular DOCTOR cannot dump all workstations or hospital-wide audit summary
    assert.equal((await fetch(`${baseUrl}/api/v1/devices`, { headers: goodHeaders })).status, 403);
    assert.equal((await fetch(`${baseUrl}/api/v1/audit/summary`, { headers: goodHeaders })).status, 403);

    // 5. Refresh token rotation & device binding enforcement
    const badRefresh = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-OOSAI-Device-Id': 'other-ws',
        'X-OOSAI-Browser-Fingerprint': 'other-fp',
      },
      body: JSON.stringify({ refreshToken: loginData.refreshToken }),
    });
    assert.equal(badRefresh.status, 403);
    assert.equal((await badRefresh.json()).code, 'DEVICE_BINDING_MISMATCH');

    const okRefresh = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-OOSAI-Device-Id': deviceId,
        'X-OOSAI-Browser-Fingerprint': browserFp,
        'X-OOSAI-Browser': 'Chrome/159.0',
      },
      body: JSON.stringify({ refreshToken: loginData.refreshToken }),
    });
    assert.equal(okRefresh.status, 200);
    const refreshedData = await okRefresh.json();
    assert.ok(refreshedData.accessToken);
    assert.notEqual(refreshedData.refreshToken, loginData.refreshToken);

    // Reusing rotated (consumed) refresh token MUST fail with 401 AND immediately invalidate active access JWTs!
    const replayRefresh = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-OOSAI-Device-Id': deviceId,
        'X-OOSAI-Browser-Fingerprint': browserFp,
      },
      body: JSON.stringify({ refreshToken: loginData.refreshToken }),
    });
    assert.equal(replayRefresh.status, 401);
    assert.equal((await replayRefresh.json()).code, 'REFRESH_TOKEN_REUSE_DETECTED');

    // Already-issued access token from the compromised session MUST now be rejected immediately (401 TOKEN_REVOKED)!
    const staleAfterReuse = await fetch(`${baseUrl}/api/v1/auth/me`, {
      headers: { ...goodHeaders, Authorization: `Bearer ${refreshedData.accessToken}` },
    });
    assert.equal(staleAfterReuse.status, 401);
    assert.equal((await staleAfterReuse.json()).code, 'TOKEN_REVOKED');

    // Re-authenticate cleanly after reuse revocation to continue audit ingestion & logout checks
    const postReuseLogin = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'dr.sharma',
        password: 'Password@123',
        deviceId,
        workstationName: 'OP-ROOM-01',
        browserFamily: 'Chrome',
        browserVersion: '159.0',
        browserFingerprint: browserFp,
        attestationNonce: 'nonce-post-reuse',
        attestationSignature: signNonce('nonce-post-reuse'),
      }),
    }).then((r) => r.json());
    assert.ok(postReuseLogin.accessToken);
    const refreshedHeaders = { ...goodHeaders, Authorization: `Bearer ${postReuseLogin.accessToken}` };

    // 6. Server-side audit event ingestion (including VOICE_REMOVE_APPLIED + FORM_AUTOFILLED) & concurrent SQLite writes
    await fetch(`${baseUrl}/api/v1/audit/events`, {
      method: 'POST',
      headers: refreshedHeaders,
      body: JSON.stringify({ eventType: 'VOICE_REMOVE_APPLIED', removedCount: 2 }),
    });
    const auditRes = await fetch(`${baseUrl}/api/v1/audit/events`, {
      method: 'POST',
      headers: refreshedHeaders,
      body: JSON.stringify({
        eventType: 'FORM_AUTOFILLED',
        emrHost: '127.0.0.1:4200',
        patientVisitRef: 'OP-2026-001',
        filledCount: 14,
        unmatchedCount: 1,
        removedCount: 2,
        latencyMs: 1850,
      }),
    });
    assert.equal(auditRes.status, 201);

    const concurrent = await Promise.all(
      Array.from({ length: 15 }, (_, idx) =>
        fetch(`${baseUrl}/api/v1/audit/events`, {
          method: 'POST',
          headers: refreshedHeaders,
          body: JSON.stringify({ eventType: 'FORM_SCANNED', metadata: { idx } }),
        })
      )
    );
    assert.ok(concurrent.every((r) => r.status === 201), 'All concurrent audit writes must succeed');

    // 7. Logout immediately revokes the active access token (401 TOKEN_REVOKED)
    const logoutRes = await fetch(`${baseUrl}/api/v1/auth/logout`, { method: 'POST', headers: refreshedHeaders, body: '{}' });
    assert.equal(logoutRes.status, 200);
    const afterLogout = await fetch(`${baseUrl}/api/v1/auth/me`, { headers: refreshedHeaders });
    assert.equal(afterLogout.status, 401);
    assert.equal((await afterLogout.json()).code, 'TOKEN_REVOKED');

    // Re-login legitimately with stored ECDSA key to verify admin revocation next
    const relogin = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'dr.sharma',
        password: 'Password@123',
        deviceId,
        workstationName: 'OP-ROOM-01',
        browserFamily: 'Chrome',
        browserVersion: '159.0',
        browserFingerprint: browserFp,
        attestationNonce: 'nonce-relogin',
        attestationSignature: signNonce('nonce-relogin'),
      }),
    }).then((r) => r.json());
    const reloginHeaders = { ...goodHeaders, Authorization: `Bearer ${relogin.accessToken}` };

    // 8. Admin login verifies audit summary (including non-double-counted voice removes!) & revokes workstation
    const adminLogin = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'admin',
        password: 'Admin@123',
        deviceId: 'admin-ws-01',
        workstationName: 'IT-CONSOLE',
        browserFamily: 'Firefox',
        browserVersion: '130.0',
        browserFingerprint: 'fp-admin-ff',
        enrollmentKey: 'ONEHEALTH-INTRANET-2026',
      }),
    }).then((r) => r.json());

    const adminHeaders = {
      Authorization: `Bearer ${adminLogin.accessToken}`,
      'Content-Type': 'application/json',
      'X-OOSAI-Device-Id': 'admin-ws-01',
      'X-OOSAI-Browser-Fingerprint': 'fp-admin-ff',
    };

    const sumRes = await fetch(`${baseUrl}/api/v1/audit/summary`, { headers: adminHeaders });
    assert.equal(sumRes.status, 200);
    const summary = await sumRes.json();
    assert.equal(summary.activeWorkstations, 2);
    assert.ok(summary.byEventType.some((e) => e.event_type === 'FORM_AUTOFILLED'));
    assert.ok(summary.byEventType.some((e) => e.event_type === 'DEVICE_REJECTED'));
    assert.ok(summary.byEventType.some((e) => e.event_type === 'AUDIO_POLICY_BLOCKED'));
    assert.ok(summary.byEventType.some((e) => e.event_type === 'AUTH_REFRESH'));
    const sharmaStats = summary.byDoctor.find((d) => d.username === 'dr.sharma');
    assert.equal(sharmaStats.total_voice_removes, 2, 'Voice removes must NOT be double-counted across VOICE_REMOVE_APPLIED + FORM_AUTOFILLED');

    const devListRes = await fetch(`${baseUrl}/api/v1/devices`, { headers: adminHeaders });
    assert.equal(devListRes.status, 200);
    assert.ok((await devListRes.json()).devices.length >= 2);

    const revRes = await fetch(`${baseUrl}/api/v1/devices/${deviceId}/revoke`, {
      method: 'POST',
      headers: adminHeaders,
      body: '{}',
    });
    assert.equal(revRes.status, 200);

    const blockedAfterRevoke = await fetch(`${baseUrl}/api/v1/auth/me`, { headers: reloginHeaders });
    assert.equal(blockedAfterRevoke.status, 403);
    assert.equal((await blockedAfterRevoke.json()).code, 'DEVICE_REVOKED');
  });
});
