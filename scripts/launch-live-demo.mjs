#!/usr/bin/env node
/**
 * Interactive Live Launcher:
 *  1. Starts OOSAI-Lite Ultra-Thin CPU Intranet Backend (http://127.0.0.1:8787 + /admin)
 *  2. Starts Real OneHealth Angular 19 EMR Sandbox (http://127.0.0.1:4200) with "+ Add / Switch Test Patient" UI
 *  3. Opens a visible Google Chrome window with the built MV3 extension (extension/dist/chrome) pre-loaded!
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createBackendServer } from '../backend/src/server.js';
import { createOneHealthSandbox, TEST_PATIENTS } from './onehealth-sandbox.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const EXT_DIR = path.join(ROOT, 'extension', 'dist', 'chrome');
const PROFILE_DIR = path.join(ROOT, 'backend', 'data', 'chrome-demo-profile');
const CHROME_PATH = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const BACKEND_PORT = Number(process.env.OOSAI_PORT || 8787);
const ONEHEALTH_PORT = Number(process.env.ONEHEALTH_PORT || 4200);

async function main() {
  if (!fs.existsSync(path.join(EXT_DIR, 'manifest.json'))) {
    throw new Error(`Extension bundle not found at ${EXT_DIR}. Run "npm run build" first.`);
  }
  fs.mkdirSync(PROFILE_DIR, { recursive: true });

  // 1. Start OOSAI-Lite Ultra-Thin CPU Backend (explicit demo seeding for local sandbox demo only)
  const backend = createBackendServer({
    port: BACKEND_PORT,
    modelsDir: path.join(ROOT, 'backend', 'data', 'models'),
    seedDemoUsers: true,
  });
  const backendInfo = await backend.start();
  console.log(`[live-demo] OOSAI-Lite CPU Backend running on ${backendInfo.url} (Audit Console: ${backendInfo.url}/admin)`);

  // 2. Start Real OneHealth Angular 19 EMR Sandbox with "+ Add / Switch Test Patient" helper
  const sandbox = createOneHealthSandbox(ONEHEALTH_PORT, { enableUiHelper: true });
  const sandboxInfo = await sandbox.start();
  console.log(`[live-demo] OneHealth EMR Sandbox running on ${sandboxInfo.url} (${TEST_PATIENTS.length} seeded test patients + Add Test Patient UI)`);

  // 3. Launch visible Google Chrome with unpacked MV3 extension loaded via CDP (Chrome 137+ safe)
  const context = await chromium.launchPersistentContext(PROFILE_DIR, {
    executablePath: CHROME_PATH,
    headless: false,
    viewport: null,
    ignoreDefaultArgs: ['--disable-extensions', '--enable-automation'],
    args: [
      '--enable-unsafe-extension-debugging',
      '--start-maximized',
    ],
  });

  // Grant microphone permission for local OneHealth EMR origin so doctors can click Start immediately
  await context.grantPermissions(['microphone'], { origin: sandboxInfo.url }).catch(() => {});

  const cdp = await context.browser().newBrowserCDPSession();
  const loadedExt = await cdp.send('Extensions.loadUnpacked', { path: EXT_DIR });
  console.log(`[live-demo] Loaded unpacked OOSAI-Lite MV3 extension id=${loadedExt.id}`);

  // Tab 1: OneHealth EMR OP Queue (pre-authenticated to OneHealth sandbox)
  const emrPage = context.pages()[0] || (await context.newPage());
  await emrPage.goto(`${sandboxInfo.url}/#/login`, { waitUntil: 'domcontentloaded' });
  await emrPage.evaluate(() => {
    localStorage.setItem('token', 'onehealth-sandbox-jwt-token');
    localStorage.setItem('userId', 'dr.sharma');
    localStorage.setItem('doctorId', '101');
    localStorage.setItem('organizationId', 'skshospital');
    localStorage.setItem('branchId', 'Salem');
    localStorage.removeItem('opQueueSearch');
  });
  await emrPage.goto(`${sandboxInfo.url}/#/forms/op-queue`, { waitUntil: 'networkidle' });
  try {
    await emrPage.waitForSelector('td:has-text("Checked-In")', { timeout: 10000 });
    await emrPage.click('td:has-text("Checked-In")');
  } catch {
    // User can click Checked-In manually if still loading
  }

  // Tab 2: OOSAI-Lite Intranet Audit Console
  const adminPage = await context.newPage();
  await adminPage.goto(`${backendInfo.url}/admin`, { waitUntil: 'domcontentloaded' });

  await emrPage.bringToFront();

  console.log('[live-demo] Ready!');
  console.log(`  - OneHealth EMR OP Queue : ${sandboxInfo.url}/#/forms/op-queue`);
  console.log(`  - Add Test Patient UI    : Bottom-left "+ Add / Switch Test Patient" button inside OneHealth`);
  console.log(`  - OOSAI-Lite Dock        : Appears bottom-right automatically on any OP Assessment page`);
  console.log(`  - Intranet Audit Console : ${backendInfo.url}/admin`);
  console.log(`  - Sample WAV files       : ${path.join(ROOT, 'tests', 'e2e', 'audio')}`);

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('\n[live-demo] Shutting down...');
    await context.close().catch(() => {});
    await sandbox.close().catch(() => {});
    await backend.close().catch(() => {});
    process.exit(0);
  };

  context.on('close', shutdown);
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[live-demo] Failed to launch:', err);
  process.exit(1);
});
