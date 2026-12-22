#!/usr/bin/env node
/**
 * Full Real-Chrome E2E Test: Clinical Entity Extraction Tray, Hybrid Smart Fill Negation Exclusion,
 * Hardware/OPFS Cache Options UI, nlpWorker Lifecycle & Backend Range/Audio Policy Checks.
 *
 * Uses BACKEND_PORT = 8799 and ONEHEALTH_PORT = 4209 (never touches live LAN ports 8788/4201/4202/8789).
 * Zero external internet requests, zero audio bytes sent to server.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

import { createBackendServer } from '../../backend/src/server.js';
import { createOneHealthSandbox, TEST_PATIENTS } from '../../scripts/onehealth-sandbox.mjs';
import { buildTarget, resolveEmrMatchesConfig } from '../../scripts/build-extension.mjs';
import { createUniversalTestSite } from './universal-test-site.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const CHROME_PATH = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const BACKEND_PORT = 8799;
const ONEHEALTH_PORT = 4209;
const ENROLL_KEY = 'ONEHEALTH-INTRANET-2026';

async function callBridge(page, payload, timeoutMs = 120000) {
  return page.evaluate(
    ({ payload, timeoutMs }) => {
      return new Promise((resolve, reject) => {
        const requestId = `creq-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const timer = setTimeout(() => {
          window.removeEventListener('oosai:test-result', onRes);
          reject(new Error(`Bridge timeout (${timeoutMs}ms) for action=${payload.action}`));
        }, timeoutMs);
        function onRes(ev) {
          if (ev.detail?.requestId !== requestId) return;
          clearTimeout(timer);
          window.removeEventListener('oosai:test-result', onRes);
          if (ev.detail.ok) resolve(ev.detail.result);
          else reject(new Error(ev.detail.error || 'Bridge error'));
        }
        window.addEventListener('oosai:test-result', onRes);
        window.dispatchEvent(new CustomEvent('oosai:test-command', { detail: { ...payload, requestId } }));
      });
    },
    { payload, timeoutMs }
  );
}

function synthesizeNoteWav(tmpDir, name, text) {
  const wavPath = path.join(tmpDir, `${name}.wav`);
  execFileSync('/usr/bin/say', [
    '-v', 'Samantha',
    '-r', '155',
    '-o', wavPath,
    '--file-format=WAVE',
    '--data-format=LEI16@16000',
    text,
  ]);
  return wavPath;
}

async function openOneHealthPatientAssessment(page, sandboxUrl, patient) {
  await page.goto(`${sandboxUrl}/#/login`, { waitUntil: 'domcontentloaded' });
  await page.evaluate((pt) => {
    localStorage.setItem('token', 'onehealth-sandbox-jwt-token');
    localStorage.setItem('userId', 'dr.sharma');
    localStorage.setItem('doctorId', String(pt.doctorId));
    localStorage.setItem('organizationId', 'skshospital');
    localStorage.setItem('branchId', 'Salem');
    localStorage.removeItem('opQueueSearch');
  }, patient);

  await page.goto(`${sandboxUrl}/#/forms/op-queue`, { waitUntil: 'networkidle' });
  await page.waitForSelector('td:has-text("Checked-In")', { timeout: 15000 });
  await page.click('td:has-text("Checked-In")');
  await page.waitForSelector(`td:has-text("${patient.patientName}")`, { timeout: 15000 });
  await page.click(`td:has-text("${patient.patientName}")`);

  await page.waitForSelector('.section-wrapper[id]', { timeout: 15000 });
  await page.waitForSelector('#oosai-lite-overlay-root', { timeout: 15000 });
  await page.waitForTimeout(600);
}

async function main() {
  console.log('=== OOSAI-Lite Clinical Extraction, Hybrid Smart Fill & Cache UI Chrome E2E ===');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oosai-clin-e2e-'));
  const dbPath = path.join(tmpDir, 'clin-e2e.sqlite');

  // Seed a mock Range-testable binary asset inside temp modelsDir copy or verify modelsDir
  const modelsDir = path.join(tmpDir, 'models');
  fs.mkdirSync(path.join(modelsDir, 'onnx-community/test-range/onnx'), { recursive: true });
  const rangeBin = crypto.randomBytes(512);
  fs.writeFileSync(path.join(modelsDir, 'onnx-community/test-range/onnx/model.onnx_data'), rangeBin);
  // Also symlink real provisioned model subdirs/files if present in backend/data/models
  const realModelsDir = path.join(ROOT, 'backend', 'data', 'models');
  if (fs.existsSync(realModelsDir)) {
    for (const ent of fs.readdirSync(realModelsDir)) {
      const src = path.join(realModelsDir, ent);
      const dst = path.join(modelsDir, ent);
      if (!fs.existsSync(dst)) {
        fs.symlinkSync(src, dst);
      } else if (fs.statSync(src).isDirectory() && fs.statSync(dst).isDirectory()) {
        for (const sub of fs.readdirSync(src)) {
          const subDst = path.join(dst, sub);
          if (!fs.existsSync(subDst)) {
            fs.symlinkSync(path.join(src, sub), subDst);
          }
        }
      }
    }
  }

  const backend = createBackendServer({
    host: '127.0.0.1',
    port: BACKEND_PORT,
    dbPath,
    modelsDir,
    seedDemoUsers: false,
  });
  const backendInfo = await backend.start();
  console.log(`[e2e-clin] Backend started on ${backendInfo.url}`);

  const sandbox = createOneHealthSandbox(ONEHEALTH_PORT);
  const sandboxInfo = await sandbox.start();
  console.log(`[e2e-clin] OneHealth Sandbox started on ${sandboxInfo.url}`);

  const testSite = createUniversalTestSite({ host: '127.0.0.1', port: 0 });
  const siteInfo = await testSite.start();
  const radUrl = `http://127.0.0.1:${siteInfo.port}/radiology`;

  const extDir = path.join(tmpDir, 'ext-chrome');
  const emrConfig = resolveEmrMatchesConfig();
  await buildTarget('chrome', emrConfig, {
    outDir: extDir,
    quiet: true,
    preconfiguredPolicy: {
      serverUrl: backendInfo.url,
      enrollmentKey: ENROLL_KEY,
      workstationName: 'CLIN-EXT-E2E-01',
      whisperModel: 'Xenova/whisper-base.en',
      defaultMode: 'dictation-panel',
      enableMedicalExtraction: true,
      enableSemanticLinking: false,
      maxClientModelBudgetMB: 1000,
    },
  });

  const profileDir = path.join(tmpDir, 'chrome-profile');
  const context = await chromium.launchPersistentContext(profileDir, {
    executablePath: CHROME_PATH,
    headless: false,
    ignoreDefaultArgs: ['--disable-extensions'],
    args: [
      '--headless=new',
      '--enable-unsafe-extension-debugging',
      '--no-sandbox',
      '--disable-gpu',
    ],
  });
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);

  const audioViolations = [];
  const externalViolations = [];
  context.on('request', (req) => {
    const u = req.url();
    if (!u.startsWith('http://') && !u.startsWith('https://')) return;
    const parsed = new URL(u);
    if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
      externalViolations.push(u);
    }
    const ct = (req.headers()['content-type'] || '').toLowerCase();
    const post = req.postData() || '';
    if (ct.startsWith('audio/') || ct.includes('multipart/form-data') || post.includes('pcmBase64') || post.includes('UklGR')) {
      audioViolations.push({ url: u, ct });
    }
  });

  try {
    const browserCdp = await context.browser().newBrowserCDPSession();
    const loaded = await browserCdp.send('Extensions.loadUnpacked', { path: extDir });
    const extId = loaded.id;
    assert.ok(extId, 'Extension must load via CDP');
    console.log(`[e2e-clin] Loaded Chrome extension id=${extId}`);

    await new Promise((r) => setTimeout(r, 1200));

    // ---- 1. Dictation Panel Live Extraction Tray ----
    const panelPage = await context.newPage();
    await panelPage.goto(radUrl, { waitUntil: 'domcontentloaded' });
    await panelPage.waitForSelector('#oosai-lite-overlay-root', { timeout: 10000 });

    await panelPage.evaluate(() => {
      const root = document.getElementById('oosai-lite-overlay-root').shadowRoot;
      root.querySelector('[data-testid="oosai-open-panel-btn"]').click();
    });

    const dictationSample =
      'Patient has essential hypertension. Prescribe tablet Metformin 500 mg once daily. ' +
      'No chest pain, no pleural effusion. Possible bronchitis. Father had diabetes mellitus.';

    await callBridge(panelPage, {
      action: 'applyChunk',
      mode: 'dictation-panel',
      text: dictationSample,
    });

    // Wait for debounced (450ms) extraction tray to render
    await panelPage.waitForFunction(
      () => {
        const root = document.getElementById('oosai-lite-overlay-root')?.shadowRoot;
        const tray = root?.querySelector('[data-testid="oosai-extraction-tray"]');
        return Boolean(tray && !tray.classList.contains('hidden') && root.querySelectorAll('.ext-item').length >= 4);
      },
      { timeout: 15000 }
    );

    const traySnap = await panelPage.evaluate(() => {
      const root = document.getElementById('oosai-lite-overlay-root').shadowRoot;
      const items = Array.from(root.querySelectorAll('.ext-item')).map((el) => ({
        text: el.querySelector('.ext-text')?.textContent?.trim() || '',
        badge: el.querySelector('.ext-badge')?.textContent?.trim() || '',
        assertion: el.getAttribute('data-assertion') || '',
        attrs: Array.from(el.querySelectorAll('.ext-attr')).map((a) => a.textContent.trim()),
      }));
      return {
        title: root.getElementById('extTrayTitle')?.textContent?.trim() || '',
        items,
      };
    });
    console.log('[e2e-clin] Dictation Panel Extraction Tray:', JSON.stringify(traySnap));
    assert.match(traySnap.title, /^Extracted Medical Terms \(\d+\)$/);
    assert.ok(traySnap.items.some((i) => /hypertension/i.test(i.text) && i.badge === 'Affirmed'));
    assert.ok(
      traySnap.items.some(
        (i) => /metformin/i.test(i.text) && i.badge === 'Affirmed' && i.attrs.some((a) => /500\s*mg/i.test(a))
      ),
      'Metformin must show Affirmed badge + 500 mg bound attribute'
    );
    assert.ok(traySnap.items.some((i) => /chest pain/i.test(i.text) && i.badge === 'Negated'));
    assert.ok(traySnap.items.some((i) => /pleural effusion/i.test(i.text) && i.badge === 'Negated'));
    assert.ok(traySnap.items.some((i) => /bronchitis/i.test(i.text) && i.badge === 'Uncertain'));
    assert.ok(traySnap.items.some((i) => /diabetes/i.test(i.text) && i.badge === 'Family'));

    // Copy Structured JSON & Copy Clinical Bullets
    await panelPage.evaluate(() => {
      const root = document.getElementById('oosai-lite-overlay-root').shadowRoot;
      root.querySelector('[data-testid="oosai-copy-json"]').click();
    });
    await panelPage.waitForTimeout(150);
    const copiedJsonStr = await panelPage.evaluate(() => navigator.clipboard.readText());
    const copiedJson = JSON.parse(copiedJsonStr);
    assert.ok(Array.isArray(copiedJson.entities) && copiedJson.entities.length >= 5);
    assert.ok(copiedJson.entities.some((e) => e.assertion === 'NEGATED' && /chest pain/i.test(e.text)));

    await panelPage.evaluate(() => {
      const root = document.getElementById('oosai-lite-overlay-root').shadowRoot;
      root.querySelector('[data-testid="oosai-copy-bullets"]').click();
    });
    await panelPage.waitForTimeout(150);
    const copiedBullets = await panelPage.evaluate(() => navigator.clipboard.readText());
    assert.match(copiedBullets, /\[AFFIRMED\].*hypertension/i);
    assert.match(copiedBullets, /\[NEGATED\].*chest pain/i);

    // 1-click + Teach prefill from Extraction Tray
    await panelPage.evaluate(() => {
      const root = document.getElementById('oosai-lite-overlay-root').shadowRoot;
      root.querySelector('[data-testid="oosai-entity-teach-btn"]').click();
    });
    const teachPrefill = await panelPage.evaluate(() => {
      const root = document.getElementById('oosai-lite-overlay-root').shadowRoot;
      return {
        drawerOpen: !root.querySelector('[data-testid="oosai-teach-drawer"]').classList.contains('hidden'),
        fromVal: root.querySelector('[data-testid="oosai-teach-from"]').value,
      };
    });
    assert.equal(teachPrefill.drawerOpen, true);
    assert.ok(teachPrefill.fromVal.length > 0, '+ Teach button must prefill teachFromInput');
    await panelPage.close();

    // ---- 2. OneHealth Hybrid Smart Fill Negation Exclusion ----
    const ohPage = await context.newPage();
    await openOneHealthPatientAssessment(ohPage, sandboxInfo.url, TEST_PATIENTS[0]);

    const smartFillWavPath = synthesizeNoteWav(
      tmpDir,
      'hybrid_smartfill',
      'Diagnosed with essential hypertension. Prescribe tablet Metformin 500 mg once daily. No chest pain. Father had diabetes mellitus.'
    );
    const sfWavB64 = fs.readFileSync(smartFillWavPath).toString('base64');
    const sfRes = await callBridge(ohPage, {
      action: 'dictateWavBase64',
      wavBase64: sfWavB64,
      filename: 'hybrid_smartfill.wav',
    });
    assert.equal(sfRes.ok, true);
    console.log('[e2e-clin] OneHealth Hybrid Smart Fill transcript:', sfRes.transcript);

    const ohDom = await ohPage.evaluate(() => ({
      diagnoses: Array.from(document.querySelectorAll('#DIAGNOSIS .card p')).map((e) => e.textContent.trim()),
      medications: Array.from(document.querySelectorAll('#MEDICATION tbody tr')).map((tr) => tr.textContent.replace(/\s+/g, ' ').trim()),
    }));
    console.log('[e2e-clin] OneHealth rendered DOM:', ohDom);
    assert.ok(ohDom.diagnoses.some((d) => /hypertension/i.test(d)), 'Affirmed hypertension must populate #DIAGNOSIS');
    assert.equal(ohDom.diagnoses.some((d) => /chest pain/i.test(d)), false, 'NEGATED chest pain must NOT enter #DIAGNOSIS');
    assert.equal(ohDom.diagnoses.some((d) => /diabetes/i.test(d)), false, 'FAMILY diabetes must NOT enter #DIAGNOSIS');
    assert.ok(ohDom.medications.some((m) => /metformin/i.test(m)), 'Affirmed Metformin must populate #MEDICATION');
    assert.equal(sandbox.finalSubmissions.length, 0, 'Zero auto-submissions allowed');
    await ohPage.close();

    // ---- 3. Options / Cache & Hardware UI + 4. Layer 2 Neural NER OPFS Warmup, Disposal & Respawn ----
    const optPage = await context.newPage();
    await optPage.goto(`chrome-extension://${extId}/options/options.html`, { waitUntil: 'domcontentloaded' });
    await optPage.waitForFunction(
      () => !/Probing Hardware/i.test(document.querySelector('[data-testid="oosai-hardware-badge"]')?.textContent || ''),
      { timeout: 10000 }
    );

    const optSnap = await optPage.evaluate(() => ({
      hwBadge: document.querySelector('[data-testid="oosai-hardware-badge"]')?.textContent?.trim() || '',
      budgetText: document.querySelector('[data-testid="oosai-cache-budget-text"]')?.textContent?.trim() || '',
    }));
    console.log('[e2e-clin] Options UI state:', optSnap);
    assert.match(optSnap.hwBadge, /WebGPU|CPU 4-Thread WASM|CPU 1-Thread Lite/);
    assert.match(optSnap.budgetText, /MB \/ 1,?000 MB/);

    await optPage.click('[data-testid="oosai-clear-inactive"]');
    await optPage.waitForFunction(
      () => Boolean(document.getElementById('cacheMsg')?.textContent?.trim()),
      { timeout: 5000 }
    );
    const cacheMsg = await optPage.textContent('#cacheMsg');
    assert.ok(cacheMsg && !/error|failed/i.test(cacheMsg), `Unexpected clear-inactive message: ${cacheMsg}`);

    // WARMUP_STT caches STT + Layer 2 Neural NER (biomedical-ner-all-ONNX) into OPFS when mirror is available
    const warmupRes = await optPage.evaluate(
      () => new Promise((resolve) => chrome.runtime.sendMessage({ type: 'WARMUP_STT' }, resolve))
    );
    assert.equal(warmupRes?.ok, true, `WARMUP_STT failed: ${JSON.stringify(warmupRes)}`);
    assert.equal(warmupRes?.nlpWarmup?.ok, true, `Expected nlpWarmup.ok === true, got ${JSON.stringify(warmupRes?.nlpWarmup)}`);
    assert.equal(
      warmupRes?.nlpWarmup?.nerReady === true || warmupRes?.nlpWarmup?.cached === true,
      true,
      `Expected Layer 2 nerReady or cached after WARMUP_STT, got ${JSON.stringify(warmupRes?.nlpWarmup)}`
    );

    // nlpWorker lifecycle: ensure active + neural NER runs -> dispose/terminate -> verify respawn on follow-up extraction
    const ext1 = await optPage.evaluate(
      () => new Promise((resolve) => chrome.runtime.sendMessage({ type: 'EXTRACT_CLINICAL_ENTITIES', text: 'Mild pleural effusion.' }, resolve))
    );
    assert.equal(ext1?.ok, true);
    assert.equal(ext1?.nerReady, true, `Expected ext1.nerReady === true, got ${JSON.stringify(ext1)}`);
    assert.match(String(ext1?.nerEngine || ''), /biomedical-ner-all-ONNX/i);
    const pingAlive = await optPage.evaluate(
      () => new Promise((resolve) => chrome.runtime.sendMessage({ target: 'offscreen', type: 'OFFSCREEN_PING' }, resolve))
    );
    assert.equal(pingAlive?.nlpWorkerAlive, true, 'nlpWorker should be alive after extraction');

    const disposeRes = await optPage.evaluate(
      () => new Promise((resolve) => chrome.runtime.sendMessage({ target: 'offscreen', type: 'OFFSCREEN_DISPOSE_NLP' }, resolve))
    );
    assert.equal(disposeRes?.ok, true, `OFFSCREEN_DISPOSE_NLP failed: ${JSON.stringify(disposeRes)}`);
    const pingDisposed = await optPage.evaluate(
      () => new Promise((resolve) => chrome.runtime.sendMessage({ target: 'offscreen', type: 'OFFSCREEN_PING' }, resolve))
    );
    assert.equal(pingDisposed?.nlpWorkerAlive, false, 'nlpWorker should be terminated after disposal');

    const ext2 = await optPage.evaluate(
      () => new Promise((resolve) => chrome.runtime.sendMessage({ type: 'EXTRACT_CLINICAL_ENTITIES', text: 'Acute bronchitis.' }, resolve))
    );
    assert.equal(ext2?.ok, true);
    assert.ok(ext2.entities.some((e) => /bronchitis/i.test(e.text)), 'nlpWorker must respawn transparently');
    const pingRespawned = await optPage.evaluate(
      () => new Promise((resolve) => chrome.runtime.sendMessage({ target: 'offscreen', type: 'OFFSCREEN_PING' }, resolve))
    );
    assert.equal(pingRespawned?.nlpWorkerAlive, true);
    await optPage.close();

    // ---- 5. Backend 415 AUDIO_FORBIDDEN + 206/416 Range + CORS Check on 8799 ----
    const audio415 = await fetch(`${backendInfo.url}/api/v1/audit/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav' },
      body: Buffer.from('RIFF....WAVE'),
    });
    assert.equal(audio415.status, 415);
    assert.equal((await audio415.json()).code, 'AUDIO_FORBIDDEN');

    const extOrigin = `chrome-extension://${extId}`;
    const r206 = await fetch(`${backendInfo.url}/api/v1/models/onnx-community/test-range/onnx/model.onnx_data`, {
      headers: { Origin: extOrigin, Range: 'bytes=0-127' },
    });
    assert.equal(r206.status, 206);
    assert.equal(r206.headers.get('content-range'), 'bytes 0-127/512');
    assert.equal(r206.headers.get('access-control-allow-origin'), extOrigin);

    const r416 = await fetch(`${backendInfo.url}/api/v1/models/onnx-community/test-range/onnx/model.onnx_data`, {
      headers: { Range: 'bytes=9000-9999' },
    });
    assert.equal(r416.status, 416);

    assert.equal(audioViolations.length, 0, `Audio violations detected: ${JSON.stringify(audioViolations)}`);
    assert.equal(externalViolations.length, 0, `External requests detected: ${JSON.stringify(externalViolations)}`);

    console.log('\nALL CLINICAL EXTRACTION E2E CHECKS PASSED!');
  } finally {
    await context.close().catch(() => {});
    await testSite.close().catch(() => {});
    await sandbox.close().catch(() => {});
    await backend.close().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('\n[CLINICAL EXTRACTION E2E FAILED]', err);
  process.exit(1);
});
