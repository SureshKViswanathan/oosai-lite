import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { createBackendServer } from '../../backend/src/server.js';
import {
  compareSemver,
  generateWindowsUpdaterCmd,
  generateWindowsUpdaterPs1,
  getExtensionReleaseInfo,
  parseBrowserTarget,
  validateSafeServerBaseUrl,
} from '../../backend/src/extensionRelease.js';
import { writeReleaseMeta } from '../../scripts/build-extension.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function createEcdsaKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const publicKeyJwk = publicKey.export({ format: 'jwk' });
  const sign = (message) =>
    crypto.sign('sha256', Buffer.from(message, 'utf8'), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64');
  return { publicKeyJwk, sign };
}

async function enrollDevice(baseUrl, deviceId, workstationName, extensionVersion) {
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
      extensionVersion,
      publicKeyJwk: kp.publicKeyJwk,
      enrollmentKey: 'ONEHEALTH-INTRANET-2026',
      attestationNonce: nonce,
      attestationSignature: kp.sign(`${deviceId}:${nonce}`),
    }),
  });
  assert.equal(res.status, 200);
}

async function loginAdmin(baseUrl, deviceId = 'adm-rel-1') {
  const fp = `fp-${deviceId}`;
  const res = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: 'admin',
      password: 'Admin@123',
      deviceId,
      workstationName: 'IT-ADMIN-REL',
      browserFamily: 'Chrome',
      browserVersion: '136.0',
      browserFingerprint: fp,
      extensionVersion: '1.3.0',
      enrollmentKey: 'ONEHEALTH-INTRANET-2026',
    }),
  });
  const data = await res.json();
  assert.equal(res.status, 200);
  return {
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${data.accessToken}`,
      'X-OOSAI-Device-Id': deviceId,
      'X-OOSAI-Browser-Fingerprint': fp,
      'X-OOSAI-Browser': 'Chrome/136.0',
    },
  };
}

describe('Workstream 3: Centralized Zero-Internet On-Premises Extension Updates & Admin Compliance', () => {
  it('writes release-meta.json with exact SHA-256 digests and falls back to dynamic SHA-256 outside Docker', () => {
    const tmp = makeTmpDir('oosai-ext-meta-');
    try {
      const chromeZip = Buffer.from('PK\x03\x04fake-chrome-extension-zip-bytes-v1.3.0');
      const firefoxZip = Buffer.from('PK\x03\x04fake-firefox-extension-zip-bytes-v1.3.0');
      const safariZip = Buffer.from('PK\x03\x04fake-safari-extension-zip-bytes-v1.3.0');
      fs.writeFileSync(path.join(tmp, 'oosai-lite-chrome.zip'), chromeZip);
      fs.writeFileSync(path.join(tmp, 'oosai-lite-firefox.zip'), firefoxZip);
      fs.writeFileSync(path.join(tmp, 'oosai-lite-safari.zip'), safariZip);

      // 1. Dynamic fallback when release-meta.json does not exist yet
      const dynamicInfo = getExtensionReleaseInfo({ extensionsDir: tmp });
      assert.equal(dynamicInfo.meta.artifacts.chrome.bytes, chromeZip.length);
      assert.equal(dynamicInfo.meta.artifacts.chrome.sha256, sha256Hex(chromeZip));
      assert.equal(dynamicInfo.meta.artifacts.firefox.sha256, sha256Hex(firefoxZip));
      assert.equal(dynamicInfo.meta.artifacts.safari.sha256, sha256Hex(safariZip));

      // 2. Baked release-meta.json via scripts/build-extension.mjs writeReleaseMeta()
      const { outPath, meta } = writeReleaseMeta({
        zipsDir: tmp,
        version: '1.3.0',
        buildTag: 'v1.3.0-build.42',
        publishedAt: '2026-12-23T19:00:00.000Z',
        releaseNotes: 'Instant model switching + roaming personal pronunciation + zero-admin auto-updater.',
        quiet: true,
      });
      assert.ok(fs.existsSync(outPath));
      assert.equal(meta.version, '1.3.0');
      assert.equal(meta.artifacts.chrome.sha256, sha256Hex(chromeZip));

      const bakedInfo = getExtensionReleaseInfo({ extensionsDir: tmp });
      assert.equal(bakedInfo.meta.version, '1.3.0');
      assert.equal(bakedInfo.meta.buildTag, 'v1.3.0-build.42');
      assert.equal(bakedInfo.meta.artifacts.chrome.url, '/api/v1/extension/download/chrome.zip');
      assert.equal(bakedInfo.meta.artifacts.chrome.sha256, sha256Hex(chromeZip));

      // 3. CLI invocation used by Dockerfile Stage 1 (`--write-release-meta`) works with zero node_modules
      const cliOut = execFileSync(
        process.execPath,
        [path.join(ROOT, 'scripts', 'build-extension.mjs'), '--write-release-meta', tmp],
        {
          env: {
            ...process.env,
            APP_VERSION: '1.3.1',
            BUILD_TAG: 'v1.3.1-cli',
            BUILD_DATE: '2026-12-23T20:00:00Z',
            RELEASE_NOTES: 'CLI-generated Docker release meta',
          },
          encoding: 'utf8',
        }
      );
      assert.match(cliOut, /Wrote release metadata/);
      const cliMeta = JSON.parse(fs.readFileSync(path.join(tmp, 'release-meta.json'), 'utf8'));
      assert.equal(cliMeta.version, '1.3.1');
      assert.equal(cliMeta.buildTag, 'v1.3.1-cli');
      assert.equal(cliMeta.artifacts.chrome.sha256, sha256Hex(chromeZip));

      // Semver & browser parser helpers
      assert.equal(compareSemver('1.3.0', '1.2.0'), 1);
      assert.equal(compareSemver('1.2.0', '1.3.0'), -1);
      assert.equal(compareSemver('v1.3.0', '1.3.0'), 0);
      assert.equal(parseBrowserTarget('chrome'), 'chrome');
      assert.equal(parseBrowserTarget('chrome.zip'), 'chrome');
      assert.equal(parseBrowserTarget('FIREFOX.ZIP'), 'firefox');
      assert.equal(parseBrowserTarget('safari'), 'safari');
      assert.equal(parseBrowserTarget('../package.json'), null);
      assert.equal(parseBrowserTarget('edge'), null);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('generates a strict Zero-Admin %LOCALAPPDATA% Windows updater script immune to PowerShell/Batch injection', () => {
    // Reject unsafe Host/URL payloads
    for (const bad of [
      "http://ihmsserv2:8787'; calc.exe; #",
      'http://ihmsserv2:8787/$(whoami)',
      'http://ihmsserv2:8787`id`',
      'http://ihmsserv2:8787 & calc',
      'ftp://ihmsserv2:8787',
      'http://ihmsserv2:8787/extra/path',
    ]) {
      assert.equal(validateSafeServerBaseUrl(bad), null, `Must reject unsafe server URL: ${bad}`);
      assert.throws(() => generateWindowsUpdaterCmd(bad));
    }

    const base = 'http://ihmsserv2:8787';
    assert.equal(validateSafeServerBaseUrl(base), base);

    const ps1 = generateWindowsUpdaterPs1(base);
    assert.ok(ps1.includes("$ServerUrl = 'http://ihmsserv2:8787'"));
    assert.ok(ps1.includes("Join-Path $env:LOCALAPPDATA 'OOSAI-Lite'"));
    assert.ok(ps1.includes('/api/v1/extension/version'));
    assert.ok(ps1.includes('/api/v1/extension/download/chrome.zip'));
    assert.ok(ps1.includes('Get-FileHash -LiteralPath $zipPath -Algorithm SHA256'));
    assert.ok(ps1.includes('Move-Item -LiteralPath $ExtDir -Destination $BackupDir -Force'));
    assert.ok(ps1.includes('$pa[$i] -match "^\\d+$"'));
    // Zero admin paths / registry / external internet
    assert.equal(/Program Files|HKLM|System32|runas|https:\/\/github\.com/i.test(ps1), false);

    const cmd = generateWindowsUpdaterCmd(base);
    assert.ok(cmd.includes('%LOCALAPPDATA%\\OOSAI-Lite'));
    assert.ok(cmd.includes('%APPDATA%\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\OOSAI-Lite-Updater.vbs'));
    assert.equal(/Program Files|HKLM|System32|runas/i.test(cmd), false);

    // Every batch command line must stay well under Windows cmd.exe 8,191-char limit
    for (const line of cmd.split(/\r?\n/)) {
      assert.ok(line.length < 7500, `Batch line too long for cmd.exe (${line.length} chars)`);
    }

    // Decode embedded Base64 PS1 & VBS payloads and verify integrity
    const b64Matches = [...cmd.matchAll(/FromBase64String\('([A-Za-z0-9+/=]+)'\)/g)];
    assert.equal(b64Matches.length, 2);
    const decodedPs1 = Buffer.from(b64Matches[0][1], 'base64').toString('utf8');
    const decodedVbs = Buffer.from(b64Matches[1][1], 'base64').toString('utf8');
    assert.equal(decodedPs1, ps1);
    assert.ok(decodedVbs.includes('WScript.Shell'));
    assert.ok(decodedVbs.includes('\\OOSAI-Lite\\update-oosai.ps1'));
    assert.ok(decodedVbs.includes('-WindowStyle Hidden'));
  });

  it('serves /api/v1/extension/version (ETag 304), /download/:browser (SHA-256), /update (strict CSP), /updater/windows.cmd, and /admin compliance & Doctor Profiles UI', async () => {
    const tmp = makeTmpDir('oosai-ext-srv-');
    const zipsDir = path.join(tmp, 'zips');
    fs.mkdirSync(zipsDir, { recursive: true });
    const chromeBuf = Buffer.from('PK\x03\x04oosai-chrome-zip-test-payload-1.3.0');
    const firefoxBuf = Buffer.from('PK\x03\x04oosai-firefox-zip-test-payload-1.3.0');
    fs.writeFileSync(path.join(zipsDir, 'oosai-lite-chrome.zip'), chromeBuf);
    fs.writeFileSync(path.join(zipsDir, 'oosai-lite-firefox.zip'), firefoxBuf);
    writeReleaseMeta({
      zipsDir,
      version: '1.3.0',
      buildTag: 'v1.3.0-build.9',
      publishedAt: '2026-12-23T19:30:00.000Z',
      releaseNotes: 'Test v1.3.0 release notes <script>alert(1)</script>',
      quiet: true,
    });

    const app = createBackendServer({
      port: 0,
      dataDir: tmp,
      dbPath: path.join(tmp, 'rel.sqlite'),
      extensionsDir: zipsDir,
      seedDemoUsers: true,
    });
    await app.start();
    const baseUrl = `http://127.0.0.1:${app.server.address().port}`;

    try {
      // 1. GET /api/v1/extension/version + ETag 304
      const verRes = await fetch(`${baseUrl}/api/v1/extension/version`);
      assert.equal(verRes.status, 200);
      assert.equal(verRes.headers.get('cache-control'), 'no-cache');
      const etag = verRes.headers.get('etag');
      assert.ok(etag);
      const verData = await verRes.json();
      assert.equal(verData.version, '1.3.0');
      assert.equal(verData.buildTag, 'v1.3.0-build.9');
      assert.equal(verData.artifacts.chrome.sha256, sha256Hex(chromeBuf));
      assert.equal(verData.artifacts.chrome.bytes, chromeBuf.length);
      assert.equal(verData.artifacts.firefox.sha256, sha256Hex(firefoxBuf));

      const ver304 = await fetch(`${baseUrl}/api/v1/extension/version`, {
        headers: { 'If-None-Match': etag },
      });
      assert.equal(ver304.status, 304);

      // 2. GET /api/v1/extension/download/chrome AND chrome.zip stream exact bytes + X-OOSAI-SHA256
      for (const pathSuffix of ['chrome', 'chrome.zip']) {
        const dlRes = await fetch(`${baseUrl}/api/v1/extension/download/${pathSuffix}`);
        assert.equal(dlRes.status, 200);
        assert.equal(dlRes.headers.get('content-type'), 'application/zip');
        assert.equal(dlRes.headers.get('x-oosai-sha256'), sha256Hex(chromeBuf));
        assert.match(dlRes.headers.get('content-disposition') || '', /filename="oosai-lite-chrome\.zip"/);
        const downloaded = Buffer.from(await dlRes.arrayBuffer());
        assert.deepEqual(downloaded, chromeBuf);
      }

      // Missing safari zip -> 404 ARTIFACT_NOT_FOUND; traversal -> 404 INVALID_BROWSER_TARGET
      const missRes = await fetch(`${baseUrl}/api/v1/extension/download/safari.zip`);
      assert.equal(missRes.status, 404);
      assert.equal((await missRes.json()).code, 'ARTIFACT_NOT_FOUND');

      const badTarget = await fetch(`${baseUrl}/api/v1/extension/download/..%2Fpackage.json`);
      assert.equal(badTarget.status, 404);

      // 3. GET /api/v1/extension/updater/windows.cmd
      const cmdRes = await fetch(`${baseUrl}/api/v1/extension/updater/windows.cmd`);
      assert.equal(cmdRes.status, 200);
      assert.match(cmdRes.headers.get('content-disposition') || '', /oosai-install-updater\.cmd/);
      const cmdText = await cmdRes.text();
      assert.ok(cmdText.includes(baseUrl));
      assert.ok(cmdText.includes('%LOCALAPPDATA%\\OOSAI-Lite'));

      // 4. GET /update HTML (strict CSP, zero inline script, XSS-escaped release notes)
      const updRes = await fetch(`${baseUrl}/update`);
      assert.equal(updRes.status, 200);
      assert.match(updRes.headers.get('content-security-policy') || '', /default-src 'none'/);
      const updHtml = await updRes.text();
      assert.ok(updHtml.includes('v1.3.0'));
      assert.ok(updHtml.includes('/api/v1/extension/download/chrome.zip'));
      assert.ok(updHtml.includes('/api/v1/extension/updater/windows.cmd'));
      assert.ok(updHtml.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), 'Release notes must be HTML-escaped');
      assert.equal(/<script\b/i.test(updHtml), false, '/update must contain zero <script> tags');

      const updCssRes = await fetch(`${baseUrl}/update/update.css`);
      assert.equal(updCssRes.status, 200);
      assert.match(updCssRes.headers.get('content-type') || '', /text\/css/);

      // 5. Admin Extension Version Compliance in /api/v1/audit/summary & /admin UI
      await enrollDevice(baseUrl, 'ws-old-1', 'OPD-OLD-PC', '1.2.0');
      await enrollDevice(baseUrl, 'ws-new-1', 'OPD-NEW-PC', '1.3.0');
      const adm = await loginAdmin(baseUrl);

      const sumRes = await fetch(`${baseUrl}/api/v1/audit/summary`, { headers: adm.headers });
      assert.equal(sumRes.status, 200);
      const sum = await sumRes.json();
      assert.equal(sum.extensionRelease.version, '1.3.0');
      assert.equal(sum.extensionVersionCompliance.serverVersion, '1.3.0');
      // ws-new-1 (1.3.0) + adm-rel-1 (1.3.0) = 2 up to date; ws-old-1 (1.2.0) = 1 outdated
      assert.equal(sum.extensionVersionCompliance.upToDate, 2);
      assert.equal(sum.extensionVersionCompliance.outdated, 1);
      const oldWs = sum.workstations.find((w) => w.device_id === 'ws-old-1');
      const newWs = sum.workstations.find((w) => w.device_id === 'ws-new-1');
      assert.equal(oldWs.extension_version, '1.2.0');
      assert.equal(oldWs.extensionCompliance, 'outdated');
      assert.equal(newWs.extension_version, '1.3.0');
      assert.equal(newWs.extensionCompliance, 'up_to_date');

      // Verify /admin HTML & JS include Extension compliance + Doctor Profiles tab
      const adminHtml = await (await fetch(`${baseUrl}/admin`)).text();
      assert.ok(adminHtml.includes('btnTabProfiles'));
      assert.ok(adminHtml.includes('tabPanelProfiles'));
      assert.ok(adminHtml.includes('allowSelfServiceProfilesCheck'));
      assert.ok(adminHtml.includes('createProfileForm'));
      assert.ok(adminHtml.includes('doctorProfilesBody'));
      assert.ok(adminHtml.includes('extComplianceBadge'));
      const adminJs = await (await fetch(`${baseUrl}/admin/admin.js`)).text();
      assert.ok(adminJs.includes('/api/v1/admin/profiles'));
      assert.ok(adminJs.includes('data-reset-pin-profile'));
      assert.ok(adminJs.includes('data-toggle-profile-status'));
      assert.ok(adminJs.includes('Up to date'));
      assert.ok(adminJs.includes('Outdated'));

      // 6. Verify Dockerfile generates release-meta.json (inheriting package.json when APP_VERSION is unset) & sets OOSAI_EXTENSIONS_DIR
      const dockerfile = fs.readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');
      assert.match(dockerfile, /ARG APP_VERSION=""/);
      assert.match(dockerfile, /--write-release-meta \/out\/extensions\/zips/);
      assert.match(dockerfile, /OOSAI_EXTENSIONS_DIR=\/app\/extensions\/zips/);
    } finally {
      await app.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
