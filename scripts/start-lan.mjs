#!/usr/bin/env node
/**
 * LAN Launcher (`npm run start:lan`)
 * Serves on 0.0.0.0 so other hospital/LAN workstations can connect immediately:
 *   1. OOSAI-Lite thin CPU backend (zero GPU, zero audio) — default OOSAI_PORT=8788
 *   2. OneHealth EMR Angular sandbox (with Host-header API base rewriting) — default ONEHEALTH_PORT=4201
 *   3. Universal & Radiology Demo Site (/controls, /iframe-editor, /radiology, /public) — default DEMO_PORT=4202
 *   4. Ready-to-load pre-configured extension download portal (zero doctor login, zero Chrome flags!) — default DOWNLOAD_PORT=8789
 *
 * Automatically builds pre-configured Chrome/Firefox/Safari extension zips containing a
 * `preconfigured-policy.json` wired to `http://<LAN_IP>:<OOSAI_PORT>` and `OOSAI_ENROLLMENT_KEY`,
 * so workstations enroll silently with their non-extractable ECDSA P-256 key on first load.
 *
 * Required env (the backend refuses to start on 0.0.0.0 without strong secrets):
 *   OOSAI_JWT_SECRET (>=32 chars), OOSAI_ENROLLMENT_KEY (>=16 chars)
 * Optional env:
 *   LAN_IP (auto-detected if omitted), OOSAI_PORT (8788), ONEHEALTH_PORT (4201),
 *   DEMO_PORT (4202), DOWNLOAD_PORT (8789), OOSAI_DB_PATH (backend/data/lan.sqlite),
 *   OOSAI_EXTRA_DOMAINS (comma-separated extra clinical/radiology domains),
 *   OOSAI_MODEL_PROFILE (auto | streaming-hybrid | streaming-cpu | pro-webgpu-fp16 | pro-webgpu-fp32 | standard-cpu | accent-cpu | lite; default auto),
 *   OOSAI_WHISPER_MODEL (optional legacy override: Xenova/whisper-base.en | Xenova/whisper-tiny.en),
 *   OOSAI_BOOTSTRAP_ADMIN_USER & OOSAI_BOOTSTRAP_ADMIN_PASSWORD (optional /admin IT login)
 */

import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createBackendServer } from '../backend/src/server.js';
import { createOneHealthSandbox } from './onehealth-sandbox.mjs';
import { createUniversalTestSite } from '../tests/e2e/universal-test-site.mjs';
import { buildTarget, resolveEmrMatchesConfig, writeReleaseMeta } from './build-extension.mjs';
import { isIntranetHost, normalizeAllowedDomainsList } from '../shared/networkGuard.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function parsePortEnv(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 && n <= 65535 ? n : fallback;
}

function detectLanIp() {
  const explicit = String(process.env.LAN_IP || '').trim();
  if (explicit) return explicit;
  const nets = os.networkInterfaces();
  for (const entries of Object.values(nets)) {
    for (const info of entries || []) {
      if (info && info.family === 'IPv4' && !info.internal && isIntranetHost(info.address)) {
        return info.address;
      }
    }
  }
  return '127.0.0.1';
}

function escHtml(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export async function buildPreconfiguredLanPackages({
  lanIp,
  backendPort,
  enrollmentKey,
  extraDomains = [],
  modelProfile = process.env.OOSAI_MODEL_PROFILE || 'auto',
  whisperModel = '',
  downloadDir = path.join(ROOT, 'lan-downloads'),
  targets = ['chrome', 'firefox', 'safari'],
} = {}) {
  const safeHost = /^[A-Za-z0-9.-]+$/.test(String(lanIp || '')) ? String(lanIp) : '127.0.0.1';
  const serverUrl = `http://${safeHost}:${backendPort}`;
  const allowedDomains = normalizeAllowedDomainsList([safeHost, ...extraDomains]);

  const extraMatches = allowedDomains.flatMap((d) => [`http://${d}/*`, `https://${d}/*`]);
  const emrConfig = resolveEmrMatchesConfig({
    ...process.env,
    OOSAI_EMR_MATCHES: [process.env.OOSAI_EMR_MATCHES || '', ...extraMatches].filter(Boolean).join(','),
  });

  const explicitWhisperModel = String(whisperModel || '').trim();
  const policy = {
    serverUrl,
    enrollmentKey: String(enrollmentKey || '').trim(),
    allowedDomains,
    modelProfile: String(modelProfile || 'auto').trim() || 'auto',
    ...(explicitWhisperModel ? { whisperModel: explicitWhisperModel } : {}),
    defaultMode: 'voice-typing',
  };

  fs.mkdirSync(downloadDir, { recursive: true });
  const stagingRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'oosai-lan-pkg-'));
  const zips = [];

  try {
    for (const target of targets) {
      const stageDir = path.join(stagingRoot, target);
      await buildTarget(target, emrConfig, {
        outDir: stageDir,
        preconfiguredPolicy: policy,
        quiet: true,
      });

      const zipName = `oosai-lite-${target}-lan.zip`;
      const zipPath = path.join(downloadDir, zipName);
      fs.rmSync(zipPath, { force: true });
      execFileSync('zip', ['-qr', zipPath, target], { cwd: stagingRoot, stdio: 'pipe' });
      zips.push(zipName);
    }
  } finally {
    fs.rmSync(stagingRoot, { recursive: true, force: true });
  }

  // Also mirror release-formatted zips + release-meta.json so /update and windows.cmd work out of the box on LAN
  const releaseZipsDir = path.join(downloadDir, 'release-zips');
  fs.mkdirSync(releaseZipsDir, { recursive: true });
  for (const target of targets) {
    const srcZip = path.join(downloadDir, `oosai-lite-${target}-lan.zip`);
    const dstZip = path.join(releaseZipsDir, `oosai-lite-${target}.zip`);
    if (fs.existsSync(srcZip)) {
      fs.copyFileSync(srcZip, dstZip);
    }
  }
  writeReleaseMeta({ zipsDir: releaseZipsDir, buildTag: 'lan', quiet: true });

  return { zips, serverUrl, allowedDomains, downloadDir, releaseZipsDir };
}

export function renderDownloadPortalHtml({
  files = [],
  lanIp = '127.0.0.1',
  backendPort = 8788,
  oneHealthPort = 4201,
  demoPort = 4202,
} = {}) {
  const links = files
    .map((f) => `<li><a href="/${encodeURIComponent(f)}">${escHtml(f)}</a></li>`)
    .join('');
  const emrUrl = `http://${lanIp}:${oneHealthPort}/#/forms/op-queue`;
  const backendUrl = `http://${lanIp}:${backendPort}`;
  const demoBase = `http://${lanIp}:${demoPort}`;
  const controlsUrl = `${demoBase}/controls`;
  const iframeUrl = `${demoBase}/iframe-editor`;
  const radiologyUrl = `${demoBase}/radiology`;
  const publicUrl = `${demoBase}/public`;
  const publicAliasUrl = `http://public-news.example.com:${demoPort}/public`;

  return `<!doctype html><meta charset="utf-8"><title>OOSAI-Lite LAN Extension Downloads &amp; Demo Pages</title>
<body style="font-family:system-ui,-apple-system,sans-serif;max-width:780px;margin:40px auto;line-height:1.6;padding:0 16px;color:#0f172a;">
<h2>OOSAI-Lite Clinical Voice Dictation — Pre-Configured LAN Packages</h2>
<p>These packages are pre-configured for <code>${escHtml(backendUrl)}</code> with silent workstation enrollment (no doctor login, no server keys to type, zero audio leaves the browser).</p>
<ul>${links || '<li>No packages found</li>'}</ul>
<h3>Install &amp; Use (Chrome / Edge — 60 seconds)</h3>
<ol>
  <li>Download and unzip <code>oosai-lite-chrome-lan.zip</code>.</li>
  <li>Open <code>chrome://extensions</code> (or <code>edge://extensions</code>), turn on <b>Developer mode</b>, click <b>Load unpacked</b>, and pick the unzipped <code>chrome</code> folder.</li>
  <li>Open any demo page below, any hospital web app, or the OneHealth sandbox.</li>
  <li>Click into any text box and press <b>Alt+Shift+V</b> (Voice Typing) or <b>Alt+Shift+D</b> (Dictation Panel), or click the floating <b>Dictate</b> button.</li>
  <li>On first click, allow microphone access once in the extension tab &mdash; works over plain HTTP intranet pages with no browser flags required!</li>
</ol>
<h3>Try It Now &mdash; Demo &amp; Test Pages</h3>
<ul>
  <li><b>Universal Test Controls</b> &mdash; <a href="${escHtml(controlsUrl)}">${escHtml(controlsUrl)}</a><br><span style="color:#475569;font-size:13px;">Plain textarea, text input, contenteditable rich editor, React-controlled <code>_valueTracker</code> textarea, and embedded same-origin iframe editor.</span></li>
  <li><b>Standalone Iframe Rich Editor</b> &mdash; <a href="${escHtml(iframeUrl)}">${escHtml(iframeUrl)}</a><br><span style="color:#475569;font-size:13px;">Standalone <code>contenteditable</code> editor (also embedded inside Test Controls).</span></li>
  <li><b>Radiology / PACS Report Mock (Plain HTTP)</b> &mdash; <a href="${escHtml(radiologyUrl)}">${escHtml(radiologyUrl)}</a><br><span style="color:#475569;font-size:13px;">Dark-mode PACS reporting workstation (Findings + Impression) demonstrating plain-HTTP mic capture with zero Chrome flags, spoken commands, and starter radiology term corrections.</span></li>
  <li><b>OneHealth EMR Sandbox (Smart Fill)</b> &mdash; <a href="${escHtml(emrUrl)}">${escHtml(emrUrl)}</a><br><span style="color:#475569;font-size:13px;">OP queue &amp; dynamic consultation templates with the optional <b>&#10024; Smart Fill</b> drawer and built-in Dictaphone WAV import.</span></li>
  <li><b>Simulated Public Site (Site-Boundary Note)</b> &mdash; <a href="${escHtml(publicUrl)}">${escHtml(publicUrl)}</a><br><span style="color:#475569;font-size:13px;">Note: opening <code>/public</code> via private IP <code>${escHtml(lanIp)}</code> is still an intranet host, so the extension <em>will</em> mount there. To verify <b>100% public-site inertness</b> (<code>SITE_NOT_ALLOWED</code>, zero DOM injected), either map an unlisted public host alias (e.g. add <code>${escHtml(lanIp)} public-news.example.com</code> to <code>/etc/hosts</code> or launch Chrome with <code>--host-resolver-rules="MAP public-news.example.com ${escHtml(lanIp)}"</code>) and visit <code>${escHtml(publicAliasUrl)}</code>, or open any real unlisted public website such as <code>https://example.com</code>.</span></li>
</ul>
<p style="color:#64748b;font-size:13px;">Hospital IT Audit Console: <a href="${escHtml(backendUrl)}/admin">${escHtml(backendUrl)}/admin</a> &bull; Full scripts &amp; admin setup: <code>docs/DEMO-GUIDE.md</code></p>
</body>`;
}

export function startDownloadServer({
  downloadDir,
  downloadPort,
  bindHost,
  lanIp,
  backendPort,
  oneHealthPort,
  demoPort = 4202,
}) {
  const server = http.createServer((req, res) => {
    const files = fs.existsSync(downloadDir)
      ? fs.readdirSync(downloadDir).filter((f) => f.endsWith('.zip')).sort()
      : [];
    const pathname = new URL(req.url, 'http://localhost').pathname;

    if (pathname === '/favicon.ico') {
      res.writeHead(204, { 'Cache-Control': 'no-store' });
      res.end();
      return;
    }

    const reqPath = pathname.slice(1);
    let name = '';
    try {
      name = decodeURIComponent(reqPath);
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad request');
      return;
    }

    if (name && files.includes(name)) {
      const fullPath = path.join(downloadDir, name);
      const safeName = name.replace(/["\\\r\n]/g, '_');
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="${safeName}"`,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      });
      fs.createReadStream(fullPath).pipe(res);
      return;
    }

    if (pathname !== '/' && pathname !== '/index.html') {
      res.writeHead(404, {
        'Content-Type': 'text/plain; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      });
      res.end('Not found');
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    });
    res.end(
      renderDownloadPortalHtml({
        files,
        lanIp,
        backendPort,
        oneHealthPort,
        demoPort,
      })
    );
  });

  return new Promise((resolve, reject) => {
    const onError = (err) => reject(err);
    server.once('error', onError);
    server.listen(downloadPort, bindHost, () => {
      server.removeListener('error', onError);
      resolve(server);
    });
  });
}

export async function startLanStack({
  lanIp = detectLanIp(),
  bindHost = process.env.OOSAI_BIND_HOST || '0.0.0.0',
  backendPort = parsePortEnv(process.env.OOSAI_PORT, 8788),
  oneHealthPort = parsePortEnv(process.env.ONEHEALTH_PORT, 4201),
  demoPort = parsePortEnv(process.env.DEMO_PORT, 4202),
  downloadPort = parsePortEnv(process.env.DOWNLOAD_PORT, 8789),
  dbPath = process.env.OOSAI_DB_PATH || path.join(ROOT, 'backend', 'data', 'lan.sqlite'),
  modelsDir = path.join(ROOT, 'backend', 'data', 'models'),
  downloadDir = process.env.OOSAI_LAN_DOWNLOAD_DIR || path.join(ROOT, 'lan-downloads'),
  extraDomains = normalizeAllowedDomainsList(process.env.OOSAI_EXTRA_DOMAINS || ''),
  modelProfile = process.env.OOSAI_MODEL_PROFILE || 'auto',
  whisperModel = process.env.OOSAI_WHISPER_MODEL || '',
  jwtSecret,
  enrollmentKey,
  targets = ['chrome', 'firefox', 'safari'],
} = {}) {
  const releaseZipsDir = path.join(downloadDir, 'release-zips');
  const backend = createBackendServer({
    host: bindHost,
    port: backendPort,
    dbPath,
    modelsDir,
    extensionsDir: releaseZipsDir,
    ...(jwtSecret !== undefined ? { jwtSecret } : {}),
    ...(enrollmentKey !== undefined ? { workstationEnrollmentKey: enrollmentKey } : {}),
  });
  const backendInfo = await backend.start();
  const actualBackendPort = backendInfo.port;

  let pkg;
  let sandbox;
  let demoSite;
  let downloads;

  try {
    pkg = await buildPreconfiguredLanPackages({
      lanIp,
      backendPort: actualBackendPort,
      enrollmentKey: backend.config.workstationEnrollmentKey,
      extraDomains,
      modelProfile,
      whisperModel,
      downloadDir,
      targets,
    });

    sandbox = createOneHealthSandbox(oneHealthPort, { host: bindHost, enableUiHelper: true });
    const sandboxInfo = await sandbox.start();
    const actualOneHealthPort = sandboxInfo.port;

    demoSite = createUniversalTestSite({
      host: bindHost,
      port: demoPort,
    });
    const demoInfo = await demoSite.start();
    const actualDemoPort = demoInfo.port;

    downloads = await startDownloadServer({
      downloadDir,
      downloadPort,
      bindHost,
      lanIp,
      backendPort: actualBackendPort,
      oneHealthPort: actualOneHealthPort,
      demoPort: actualDemoPort,
    });
    const actualDownloadPort = downloads.address()?.port ?? downloadPort;
    demoSite.setDownloadPortalUrl(`http://${lanIp}:${actualDownloadPort}/`);

    return {
      backend,
      sandbox,
      demoSite,
      downloads,
      pkg,
      lanIp,
      ports: {
        backendPort: actualBackendPort,
        oneHealthPort: actualOneHealthPort,
        demoPort: actualDemoPort,
        downloadPort: actualDownloadPort,
      },
      urls: {
        backend: `http://${lanIp}:${actualBackendPort}`,
        admin: `http://${lanIp}:${actualBackendPort}/admin`,
        oneHealth: `http://${lanIp}:${actualOneHealthPort}/#/forms/op-queue`,
        demoControls: `http://${lanIp}:${actualDemoPort}/controls`,
        demoIframe: `http://${lanIp}:${actualDemoPort}/iframe-editor`,
        demoRadiology: `http://${lanIp}:${actualDemoPort}/radiology`,
        demoPublic: `http://${lanIp}:${actualDemoPort}/public`,
        downloads: `http://${lanIp}:${actualDownloadPort}/`,
      },
      async close() {
        if (downloads) {
          await new Promise((resolve) => downloads.close(() => resolve()));
        }
        if (demoSite) await demoSite.close().catch(() => {});
        if (sandbox) await sandbox.close().catch(() => {});
        await backend.close().catch(() => {});
      },
    };
  } catch (err) {
    if (downloads) {
      await new Promise((resolve) => downloads.close(() => resolve())).catch(() => {});
    }
    if (demoSite) await demoSite.close().catch(() => {});
    if (sandbox) await sandbox.close().catch(() => {});
    await backend.close().catch(() => {});
    throw err;
  }
}

async function main() {
  const stack = await startLanStack();

  console.log('[lan] Listening on all interfaces (no-login, pre-configured workstation policy)');
  console.log(`  - OneHealth EMR Sandbox : ${stack.urls.oneHealth}`);
  console.log(`  - Demo Pages (Universal): ${stack.urls.demoControls}  (/radiology, /iframe-editor, /public)`);
  console.log(`  - OOSAI-Lite Backend    : ${stack.urls.backend}  (IT admin: /admin)`);
  console.log(`  - Extension Downloads   : ${stack.urls.downloads} (${stack.pkg.zips.join(', ')})`);

  const shutdown = async () => {
    await stack.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (process.argv[1] && process.argv[1].endsWith('start-lan.mjs')) {
  main().catch((err) => {
    console.error('[lan] Failed to start:', err.message || err);
    process.exit(1);
  });
}
