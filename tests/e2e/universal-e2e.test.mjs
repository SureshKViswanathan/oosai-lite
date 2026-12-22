#!/usr/bin/env node
/**
 * Full End-to-End Test: Universal Voice Typing, Dictation Panel, Plain-HTTP Radiology,
 * Spoken Commands ("scratch that", punctuation, paragraphs, "stop dictation"), Term Corrections,
 * Framework-Controlled Inputs & Same-Origin Iframes, Public-Site Inertness, and Zero-Login
 * Managed Policy Auto-Enrollment!
 *
 * Runs in REAL Google Chrome with fake microphone WAV audio and ZERO --unsafely-treat-insecure-origin-as-secure!
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

import { createBackendServer } from '../../backend/src/server.js';
import { verifyAuditChain } from '../../backend/src/audit.js';
import { buildTarget, resolveEmrMatchesConfig } from '../../scripts/build-extension.mjs';
import { isIntranetHost } from '../../shared/networkGuard.js';
import { createUniversalTestSite } from './universal-test-site.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const CHROME_PATH = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const BACKEND_PORT = 8797; // Avoid 8787 and user's LAN ports 8788/4201/8789!

function pickPrivateIpv4() {
  const nets = os.networkInterfaces();
  for (const entries of Object.values(nets)) {
    for (const info of entries || []) {
      if (info && info.family === 'IPv4' && !info.internal && isIntranetHost(info.address)) {
        return info.address;
      }
    }
  }
  return null;
}

function extractWavPcmData(wavBuf) {
  let offset = 12;
  while (offset + 8 <= wavBuf.length) {
    const id = wavBuf.toString('ascii', offset, offset + 4);
    const size = wavBuf.readUInt32LE(offset + 4);
    if (id === 'data') {
      return wavBuf.subarray(offset + 8, Math.min(wavBuf.length, offset + 8 + size));
    }
    offset += 8 + size + (size % 2);
  }
  throw new Error('WAV missing data chunk');
}

function buildMono16kWav(pcmBuffer, sampleRate = 16000) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcmBuffer.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcmBuffer.length, 40);
  return Buffer.concat([header, pcmBuffer]);
}

function silenceBytes(seconds, sampleRate = 16000) {
  return Buffer.alloc(Math.round(seconds * sampleRate) * 2);
}

function synthesizeClipPcm(tmpDir, name, text) {
  const clipPath = path.join(tmpDir, `${name}.wav`);
  execFileSync('/usr/bin/say', [
    '-v', 'Samantha',
    '-r', '155',
    '-o', clipPath,
    '--file-format=WAVE',
    '--data-format=LEI16@16000',
    text,
  ]);
  return extractWavPcmData(fs.readFileSync(clipPath));
}

function buildRadiologyDictationWav(tmpDir) {
  const u1 = synthesizeClipPcm(
    tmpDir,
    'rad_u1',
    'Bilateral lungs are clear. Comma. No plural effusion. Full stop.'
  );
  const u2 = synthesizeClipPcm(
    tmpDir,
    'rad_u2',
    'Mild wrong decoy opacity. Full stop.'
  );
  const u3 = synthesizeClipPcm(
    tmpDir,
    'rad_u3',
    'Scratch that.'
  );
  const u4 = synthesizeClipPcm(
    tmpDir,
    'rad_u4',
    'New paragraph. No pneumothorax. Full stop.'
  );
  const u5 = synthesizeClipPcm(
    tmpDir,
    'rad_u5',
    'Stop dictation.'
  );

  const combined = Buffer.concat([
    silenceBytes(1.0),
    u1,
    silenceBytes(1.6),
    u2,
    silenceBytes(1.6),
    u3,
    silenceBytes(1.6),
    u4,
    silenceBytes(1.6),
    u5,
    silenceBytes(8.0), // Long trailing silence so loop doesn't restart before stop completes
  ]);

  const outPath = path.join(tmpDir, 'radiology_voice_typing.wav');
  fs.writeFileSync(outPath, buildMono16kWav(combined));
  return outPath;
}

async function main() {
  console.log('=== OOSAI-Lite Universal Voice Typing, Radiology & No-Login Policy E2E ===');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oosai-univ-e2e-'));
  const wavPath = buildRadiologyDictationWav(tmpDir);
  const privateIp = pickPrivateIpv4();
  const radHost = privateIp || 'radiology.intranet';
  console.log(`[e2e-univ] Plain-HTTP radiology origin host: ${radHost} (privateIp=${privateIp || 'none -> intranet fallback'})`);

  // 1. Start thin CPU backend with ZERO demo users (proves no doctor login/accounts needed!)
  const dbPath = path.join(tmpDir, 'univ.sqlite');
  let backend = createBackendServer({
    host: '127.0.0.1',
    port: BACKEND_PORT,
    dbPath,
    modelsDir: path.join(ROOT, 'backend', 'data', 'models'),
    seedDemoUsers: false,
  });
  const backendInfo = await backend.start();
  console.log(`[e2e-univ] Backend started on ${backendInfo.url} (seedDemoUsers=false)`);

  // 2. Start local zero-internet test site (controls, iframe, radiology, public)
  const testSite = createUniversalTestSite({ host: '0.0.0.0', port: 0 });
  const siteInfo = await testSite.start();
  const radUrl = `http://${radHost}:${siteInfo.port}/radiology`;
  const controlsUrl = `http://127.0.0.1:${siteInfo.port}/controls`;
  const publicUrl = `http://public-news.example.com:${siteInfo.port}/public`;
  console.log(`[e2e-univ] Test site listening on port ${siteInfo.port}`);

  // 3. Build temp extension copy with simulated IT managed policy (preconfigured-policy.json)
  //    and default Whisper Base EN model + private IP host permission!
  const extDir = path.join(tmpDir, 'ext-chrome');
  const emrConfig = resolveEmrMatchesConfig({
    OOSAI_EMR_MATCHES: privateIp ? `http://${privateIp}/*` : '',
  });
  await buildTarget('chrome', emrConfig, {
    outDir: extDir,
    quiet: true,
    preconfiguredPolicy: {
      serverUrl: backendInfo.url,
      enrollmentKey: 'ONEHEALTH-INTRANET-2026',
      workstationName: 'RAD-PACS-WS01',
      allowedDomains: privateIp ? [privateIp] : [],
      whisperModel: 'Xenova/whisper-base.en',
      defaultMode: 'voice-typing',
      termCorrections: [
        { from: 'wrong decoy', to: 'wrong decoy' },
      ],
    },
  });

  // 4. Launch REAL Chrome with fake mic audio — NOTE: ZERO --unsafely-treat-insecure-origin-as-secure!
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
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      `--use-file-for-fake-audio-capture=${wavPath}`,
      '--host-resolver-rules=MAP radiology.intranet 127.0.0.1, MAP public-news.example.com 127.0.0.1',
    ],
  });

  const audioViolations = [];
  const externalViolations = [];
  let totalHttpRequests = 0;

  context.on('request', (req) => {
    const u = req.url();
    if (!u.startsWith('http://') && !u.startsWith('https://')) return;
    totalHttpRequests++;
    const parsed = new URL(u);
    const allowedHosts = new Set(['127.0.0.1', 'localhost', 'radiology.intranet', 'public-news.example.com']);
    if (privateIp) allowedHosts.add(privateIp);
    if (!allowedHosts.has(parsed.hostname)) {
      externalViolations.push(u);
    }
    const ct = (req.headers()['content-type'] || '').toLowerCase();
    const post = req.postData() || '';
    if (
      ct.startsWith('audio/') ||
      ct.includes('multipart/form-data') ||
      post.includes('pcmBase64') ||
      post.includes('UklGR')
    ) {
      audioViolations.push({ url: u, ct, len: post.length });
    }
  });

  try {
    const browserCdp = await context.browser().newBrowserCDPSession();
    const loaded = await browserCdp.send('Extensions.loadUnpacked', { path: extDir });
    const extId = loaded.id;
    assert.ok(extId, 'Extension must load via CDP');
    console.log(`[e2e-univ] Loaded Chrome MV3 extension id=${extId}`);

    // Wait briefly for silent background workstation auto-enrollment
    await new Promise((r) => setTimeout(r, 1200));

    // ---- STEP 1: Verify Silent Auto-Enrollment & Zero Login UI in Popup ----
    const popupPage = await context.newPage();
    await popupPage.goto(`chrome-extension://${extId}/popup/popup.html`, { waitUntil: 'domcontentloaded' });
    await popupPage.waitForTimeout(600);

    const popupState = await popupPage.evaluate(() => ({
      doctorViewVisible: getComputedStyle(document.getElementById('doctorView')).display !== 'none',
      itSetupVisible: getComputedStyle(document.getElementById('itSetupView')).display !== 'none',
      hasLoginInput: Boolean(document.querySelector('#username, #password, #loginCard')),
      statusText: document.getElementById('statusPill')?.textContent?.trim() || '',
      modelMeta: document.getElementById('modelMeta')?.textContent?.trim() || '',
    }));
    console.log('[e2e-univ] Popup state (no-login policy):', popupState);
    assert.equal(popupState.doctorViewVisible, true, 'Doctor view must show immediately without login');
    assert.equal(popupState.itSetupVisible, false, 'IT setup must be hidden when managed policy exists');
    assert.equal(popupState.hasLoginInput, false, 'Zero doctor login UI must exist');
    assert.match(popupState.modelMeta, /Whisper Base/i, 'Default model must be Whisper Base');

    // Verify backend DB silently enrolled workstation RAD-PACS-WS01 with NO user!
    const devRow = backend.db
      .prepare("SELECT * FROM devices WHERE workstation_name = 'RAD-PACS-WS01'")
      .get();
    assert.ok(devRow, 'Workstation RAD-PACS-WS01 must auto-enroll silently from simulated managed policy');
    assert.equal(devRow.user_id, null, 'Device-only enrollment must have NULL user_id');
    assert.equal(devRow.auth_mode, 'DEVICE', 'Device auth_mode must be DEVICE');
    assert.equal(devRow.status, 'ACTIVE');

    // Verify GET_OPTIONS_STATE never leaks plaintext enrollmentKey over IPC to Options UI
    const optionsState = await popupPage.evaluate(async () => {
      return new Promise((resolve) => {
        chrome.runtime.sendMessage({ type: 'GET_OPTIONS_STATE' }, (r) => resolve(r));
      });
    });
    assert.equal(optionsState?.ok, true);
    assert.equal(optionsState.hasEnrollmentKey, true);
    assert.equal(optionsState.enrollmentKey, undefined, 'GET_OPTIONS_STATE must NEVER leak plaintext enrollmentKey');

    // Warm up Whisper Base EN model once so first live voice-typing utterance is fast & deterministic!
    const warmupRes = await popupPage.evaluate(async () => {
      return new Promise((resolve) => {
        chrome.runtime.sendMessage({ type: 'WARMUP_STT' }, (r) => resolve(r));
      });
    });
    console.log('[e2e-univ] Warmup STT result:', warmupRes);
    assert.equal(warmupRes?.ok, true, `Warmup failed: ${JSON.stringify(warmupRes)}`);
    assert.equal(warmupRes.modelId, 'Xenova/whisper-base.en', 'Default STT model must be Xenova/whisper-base.en');
    assert.equal(warmupRes.crossOriginIsolated, true, 'Chrome offscreen must be crossOriginIsolated');
    await popupPage.close();

    // ---- STEP 2: Plain-HTTP Radiology Page (isSecureContext === false!) + Progressive Voice Typing + Spoken Commands ----
    const radPage = await context.newPage();
    await radPage.goto(radUrl, { waitUntil: 'domcontentloaded' });
    await radPage.waitForSelector('#oosai-lite-overlay-root', { timeout: 10000 });

    const radCtx = await radPage.evaluate(() => {
      const root = document.getElementById('oosai-lite-overlay-root')?.shadowRoot;
      const sfBtn = root?.querySelector('[data-testid="oosai-smart-fill-btn"]');
      return {
        origin: location.origin,
        isSecureContext: window.isSecureContext,
        hasPageMediaDevices: Boolean(navigator.mediaDevices),
        hasMicBtn: Boolean(root?.querySelector('[data-testid="oosai-mic-btn"]')),
        smartFillVisible: sfBtn ? !sfBtn.classList.contains('hidden') : false,
      };
    });
    console.log('[e2e-univ] Plain-HTTP Radiology context:', radCtx);
    assert.equal(radCtx.isSecureContext, false, 'Radiology test page MUST be a plain-HTTP insecure context');
    assert.equal(radCtx.hasPageMediaDevices, false, 'Page-context getUserMedia MUST be unavailable over plain HTTP');
    assert.equal(radCtx.hasMicBtn, true, 'Floating Mic button must mount automatically on radiology app');
    assert.equal(radCtx.smartFillVisible, false, 'OneHealth Smart Fill button must stay HIDDEN on radiology pages');

    // Click into Findings textarea and click the floating Mic button (offscreen USER_MEDIA captures fake WAV!)
    await radPage.click('#rad-findings');
    await radPage.evaluate(() => {
      const btn = document.getElementById('oosai-lite-overlay-root').shadowRoot.querySelector('[data-testid="oosai-mic-btn"]');
      btn.click();
    });

    // Observe progressive insertion across pauses until "Stop dictation" stops the mic automatically!
    const observedSnapshots = [];
    let sawProgressiveBeforeStop = false;
    let sawDecoyBeforeScratch = false;
    let stoppedCleanly = false;
    const deadline = Date.now() + 45_000;

    while (Date.now() < deadline) {
      const snap = await radPage.evaluate(() => {
        const val = document.getElementById('rad-findings').value;
        const root = document.getElementById('oosai-lite-overlay-root').shadowRoot;
        const micLabel = root.getElementById('pillMicLabel')?.textContent?.trim() || '';
        const status = root.getElementById('pillStatus')?.textContent?.trim() || '';
        return { val, micLabel, status };
      });

      if (observedSnapshots.length === 0 || observedSnapshots[observedSnapshots.length - 1].val !== snap.val) {
        observedSnapshots.push(snap);
        console.log(`[e2e-univ] Findings update (mic=${snap.micLabel}, status="${snap.status}"): ${JSON.stringify(snap.val)}`);
      }
      if (snap.val.length > 10 && snap.micLabel === 'Stop') {
        sawProgressiveBeforeStop = true;
      }
      if (/decoy|opacity/i.test(snap.val)) {
        sawDecoyBeforeScratch = true;
      }
      if (snap.micLabel === 'Dictate' && snap.val.length > 20 && /pneumothorax/i.test(snap.val)) {
        stoppedCleanly = true;
        break;
      }
      await radPage.waitForTimeout(300);
    }

    const finalFindings = await radPage.evaluate(() => document.getElementById('rad-findings').value);
    console.log('[e2e-univ] Final Findings text:', JSON.stringify(finalFindings));
    assert.equal(sawProgressiveBeforeStop, true, 'Voice Typing MUST insert text progressively while still recording');
    assert.equal(stoppedCleanly, true, '"Stop dictation" spoken command must stop recording automatically');
    assert.match(finalFindings, /lungs are clear,/i, 'Expected spoken "comma" to insert comma punctuation');
    assert.match(finalFindings, /pleural effusion/i, 'Expected pleural effusion (Base EN + term correction)');
    assert.match(finalFindings, /pneumothorax/i, 'Expected pneumothorax');
    assert.match(finalFindings, /\n\n/, 'Expected "new paragraph" to insert blank line');
    assert.ok(!/wrong\s+decoy|decoy\s+opacity/i.test(finalFindings), `"scratch that" must remove decoy phrase (sawDecoyBeforeScratch=${sawDecoyBeforeScratch}), got: ${finalFindings}`);
    assert.ok(!/stop\s+dictation/i.test(finalFindings), '"stop dictation" must not be inserted as text');

    // Verify native Ctrl+Z / Cmd+Z undo works on the Voice-Typed textarea!
    await radPage.focus('#rad-findings');
    const beforeUndoLen = finalFindings.length;
    await radPage.keyboard.press(process.platform === 'darwin' ? 'Meta+z' : 'Control+z');
    await radPage.waitForTimeout(150);
    const afterUndoVal = await radPage.evaluate(() => document.getElementById('rad-findings').value);
    console.log('[e2e-univ] After native undo:', JSON.stringify(afterUndoVal));
    assert.ok(afterUndoVal.length < beforeUndoLen, 'Native Ctrl+Z / Cmd+Z must undo inserted dictation cleanly');

    // ---- STEP 3: Live Dictation Panel Updating While Open (Direct Panel Dictate + Live Switch from Voice Typing) ----
    await radPage.click('#rad-impression');
    // 3a. Open Panel, click Panel Dictate button, and verify #panelTextarea updates LIVE while Panel stays open!
    await radPage.evaluate(() => {
      const root = document.getElementById('oosai-lite-overlay-root').shadowRoot;
      root.querySelector('[data-testid="oosai-open-panel-btn"]').click();
      root.querySelector('[data-testid="oosai-panel-mic-btn"]').click();
    });

    let livePanelText = '';
    const panelDeadline = Date.now() + 25_000;
    while (Date.now() < panelDeadline) {
      const snap = await radPage.evaluate(() => {
        const root = document.getElementById('oosai-lite-overlay-root').shadowRoot;
        return {
          open: root.querySelector('[data-testid="oosai-dictation-panel"]').classList.contains('open'),
          val: root.querySelector('[data-testid="oosai-panel-textarea"]').value,
          panelBtnText: root.querySelector('[data-testid="oosai-panel-mic-btn"]').textContent.trim(),
          panelStatus: root.getElementById('panelStatus')?.textContent?.trim() || '',
        };
      });
      if (snap.val.length >= 10) {
        livePanelText = snap.val;
        assert.equal(snap.open, true, 'Dictation Panel must remain open while receiving live chunks');
        console.log(`[e2e-univ] Live Dictation Panel updated while open (btn="${snap.panelBtnText}", status="${snap.panelStatus}"): ${JSON.stringify(snap.val)}`);
        break;
      }
      await radPage.waitForTimeout(300);
    }
    assert.ok(livePanelText.length >= 10, `Dictation Panel textarea MUST update live while open, got: ${JSON.stringify(livePanelText)}`);

    // Stop panel dictation via Panel Stop button and wait for clean idle
    await radPage.evaluate(() => {
      const root = document.getElementById('oosai-lite-overlay-root').shadowRoot;
      const btn = root.querySelector('[data-testid="oosai-panel-mic-btn"]');
      if (/Stop/i.test(btn.textContent || '')) btn.click();
    });
    const panelStopWait = Date.now() + 12_000;
    while (Date.now() < panelStopWait) {
      const idle = await radPage.evaluate(() => {
        const root = document.getElementById('oosai-lite-overlay-root').shadowRoot;
        return root.getElementById('pillMicLabel')?.textContent?.trim() === 'Dictate';
      });
      if (idle) break;
      await radPage.waitForTimeout(200);
    }

    // Close panel (clears draft), then test 3b: Start Voice Typing FIRST, then click Panel mid-session ->
    // active dictation must live-switch into Dictation Panel and populate #panelTextarea while open!
    await radPage.evaluate(() => {
      const root = document.getElementById('oosai-lite-overlay-root').shadowRoot;
      root.getElementById('btnClosePanel').click();
    });
    await radPage.waitForTimeout(150);
    await radPage.click('#rad-impression');
    await radPage.evaluate(() => {
      document.getElementById('rad-impression').textContent = '';
      const root = document.getElementById('oosai-lite-overlay-root').shadowRoot;
      root.querySelector('[data-testid="oosai-mic-btn"]').click();
    });
    await radPage.waitForTimeout(450);
    await radPage.evaluate(() => {
      const root = document.getElementById('oosai-lite-overlay-root').shadowRoot;
      root.querySelector('[data-testid="oosai-open-panel-btn"]').click();
    });

    let switchedPanelText = '';
    const switchDeadline = Date.now() + 25_000;
    while (Date.now() < switchDeadline) {
      const snap = await radPage.evaluate(() => {
        const root = document.getElementById('oosai-lite-overlay-root').shadowRoot;
        return {
          open: root.querySelector('[data-testid="oosai-dictation-panel"]').classList.contains('open'),
          val: root.querySelector('[data-testid="oosai-panel-textarea"]').value,
          panelBtnText: root.querySelector('[data-testid="oosai-panel-mic-btn"]').textContent.trim(),
        };
      });
      if (snap.val.length >= 10) {
        switchedPanelText = snap.val;
        assert.equal(snap.open, true);
        console.log(`[e2e-univ] Mid-session Voice Typing -> Panel live switch populated #panelTextarea: ${JSON.stringify(snap.val)}`);
        break;
      }
      await radPage.waitForTimeout(300);
    }
    assert.ok(switchedPanelText.length >= 10, `Opening Panel mid-dictation MUST switch live output into #panelTextarea, got: ${JSON.stringify(switchedPanelText)}`);

    // Stop live panel session cleanly, set deterministic impression text, and verify Insert into field + draft clear
    await radPage.evaluate(() => {
      const root = document.getElementById('oosai-lite-overlay-root').shadowRoot;
      const btn = root.querySelector('[data-testid="oosai-panel-mic-btn"]');
      if (/Stop/i.test(btn.textContent || '')) btn.click();
    });
    const switchStopWait = Date.now() + 12_000;
    while (Date.now() < switchStopWait) {
      const idle = await radPage.evaluate(() => {
        const root = document.getElementById('oosai-lite-overlay-root').shadowRoot;
        return root.getElementById('pillMicLabel')?.textContent?.trim() === 'Dictate';
      });
      if (idle) break;
      await radPage.waitForTimeout(200);
    }

    await radPage.evaluate(() => {
      document.getElementById('rad-impression').textContent = '';
      const root = document.getElementById('oosai-lite-overlay-root').shadowRoot;
      const panel = root.querySelector('[data-testid="oosai-dictation-panel"]');
      if (!panel.classList.contains('open')) {
        root.querySelector('[data-testid="oosai-open-panel-btn"]').click();
      }
      const ta = root.querySelector('[data-testid="oosai-panel-textarea"]');
      ta.value = 'No acute cardiopulmonary abnormality. No pleural effusion or pneumothorax.';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const draftBeforeInsert = await radPage.evaluate(() => sessionStorage.getItem('oosai_lite_panel_draft_v1'));
    assert.match(draftBeforeInsert || '', /No acute cardiopulmonary abnormality/);

    await radPage.evaluate(() => {
      const root = document.getElementById('oosai-lite-overlay-root').shadowRoot;
      root.querySelector('[data-testid="oosai-panel-insert"]').click();
    });
    await radPage.waitForTimeout(200);

    const panelInsertResult = await radPage.evaluate(() => {
      const root = document.getElementById('oosai-lite-overlay-root').shadowRoot;
      return {
        impressionText: document.getElementById('rad-impression').textContent.trim(),
        panelValAfter: root.querySelector('[data-testid="oosai-panel-textarea"]').value,
        sessionDraftAfter: sessionStorage.getItem('oosai_lite_panel_draft_v1'),
      };
    });
    console.log('[e2e-univ] Dictation Panel insert result:', panelInsertResult);
    assert.equal(
      panelInsertResult.impressionText,
      'No acute cardiopulmonary abnormality. No pleural effusion or pneumothorax.'
    );
    assert.equal(panelInsertResult.panelValAfter, '', 'Panel textarea must clear after Insert into field');
    assert.equal(panelInsertResult.sessionDraftAfter, null, 'sessionStorage local draft must clear after insert');

    // ---- STEP 3b: Real Offline-Server Resilience + Manual Stop Tail Delivery + Outbox Recovery ----
    // Flush prior audit events, then STOP the backend server completely!
    const helperExtPage = await context.newPage();
    await helperExtPage.goto(`chrome-extension://${extId}/popup/popup.html`, { waitUntil: 'domcontentloaded' });
    await helperExtPage.evaluate(
      () => new Promise((resolve) => chrome.runtime.sendMessage({ type: 'FLUSH_AUDIT_OUTBOX' }, (r) => resolve(r)))
    );
    await new Promise((r) => setTimeout(r, 300));
    const auditCountBeforeOutage = backend.db.prepare('SELECT COUNT(*) AS c FROM audit_logs').get().c;

    await backend.close();
    backend = null;
    console.log(`[e2e-univ] Backend STOPPED for offline-resilience test (prior audit rows=${auditCountBeforeOutage})`);

    // GET_STATUS must respond fast (<2.5s) even while server is completely down!
    const tOfflineStatus0 = Date.now();
    const offlineStatus = await helperExtPage.evaluate(
      () => new Promise((resolve) => chrome.runtime.sendMessage({ type: 'GET_STATUS' }, (r) => resolve(r)))
    );
    const offlineStatusMs = Date.now() - tOfflineStatus0;
    assert.equal(offlineStatus?.ok, true);
    assert.ok(offlineStatusMs < 2500, `GET_STATUS must not hang when offline (took ${offlineStatusMs}ms)`);

    // Dictate live into the contenteditable Impression editor on the plain-HTTP radiology page while backend is DOWN,
    // and click Stop MANUALLY to prove both offline cached-WASM dictation AND deterministic tail delivery on manual Stop!
    await radPage.bringToFront();
    await radPage.evaluate(() => {
      document.getElementById('rad-impression').textContent = '';
    });
    await radPage.click('#rad-impression');
    await radPage.evaluate(() => {
      const btn = document.getElementById('oosai-lite-overlay-root').shadowRoot.querySelector('[data-testid="oosai-mic-btn"]');
      btn.click();
    });

    // Wait for live speech capture while server is OFFLINE, then manually click Stop
    // (proving both offline cached-WASM dictation AND deterministic tail delivery on manual Stop!)
    let offlineCaptured = '';
    const offlineDeadline = Date.now() + 22_000;
    while (Date.now() < offlineDeadline) {
      const snap = await radPage.evaluate(() => {
        const root = document.getElementById('oosai-lite-overlay-root').shadowRoot;
        return {
          text: document.getElementById('rad-impression').textContent.trim(),
          status: root.getElementById('pillStatus')?.textContent?.trim(),
          micLabel: root.getElementById('pillMicLabel')?.textContent?.trim(),
        };
      });
      offlineCaptured = snap.text;
      if (offlineCaptured.length >= 10) break;
      const micSt = await helperExtPage.evaluate(
        () => new Promise((resolve) => chrome.runtime.sendMessage({ type: 'GET_LIVE_MIC_STATE' }, (r) => resolve(r)))
      );
      if ((micSt?.recordedSamples || 0) >= 16000 * 14) break;
      await radPage.waitForTimeout(400);
    }
    const wasStillRecording = await radPage.evaluate(() => {
      const root = document.getElementById('oosai-lite-overlay-root').shadowRoot;
      const lbl = root.getElementById('pillMicLabel')?.textContent?.trim();
      if (lbl === 'Stop') {
        root.querySelector('[data-testid="oosai-mic-btn"]').click();
        return true;
      }
      return false;
    });
    if (wasStillRecording) {
      const stopWait = Date.now() + 15_000;
      while (Date.now() < stopWait) {
        const ready = await radPage.evaluate(() => {
          const root = document.getElementById('oosai-lite-overlay-root').shadowRoot;
          const btn = root.querySelector('[data-testid="oosai-mic-btn"]');
          const lbl = root.getElementById('pillMicLabel')?.textContent?.trim();
          return lbl === 'Dictate' && !btn.disabled;
        });
        if (ready) break;
        await radPage.waitForTimeout(200);
      }
    }
    const postStopDiag = await radPage.evaluate(() => {
      const root = document.getElementById('oosai-lite-overlay-root').shadowRoot;
      return {
        impressionText: document.getElementById('rad-impression').textContent.trim(),
        status: root.getElementById('pillStatus')?.textContent?.trim(),
      };
    });
    offlineCaptured = postStopDiag.impressionText;
    console.log(`[e2e-univ] Offline-server plain-HTTP dictation result (manualStop=${wasStillRecording}, status="${postStopDiag.status}"): ${JSON.stringify(offlineCaptured)}`);
    assert.ok(offlineCaptured.length >= 10, `Dictation MUST succeed while backend server is completely unreachable, got: "${offlineCaptured}"`);

    // Wait briefly for AuditOutbox to enqueue & retain events while backend is down
    await new Promise((r) => setTimeout(r, 400));
    const pendingWhileOffline = await helperExtPage.evaluate(
      () => new Promise((resolve) => chrome.runtime.sendMessage({ type: 'GET_STATUS' }, (r) => resolve(r?.auditOutboxPending || 0)))
    );
    console.log(`[e2e-univ] AuditOutbox pending while backend offline: ${pendingWhileOffline}`);
    assert.ok(pendingWhileOffline >= 2, `Expected >=2 audit events queued in outbox while offline, got ${pendingWhileOffline}`);

    // Restart backend on same port & DB -> queued offline audit events MUST flush cleanly!
    backend = createBackendServer({
      host: '127.0.0.1',
      port: BACKEND_PORT,
      dbPath,
      modelsDir: path.join(ROOT, 'backend', 'data', 'models'),
      seedDemoUsers: false,
    });
    await backend.start();
    const flushAfterRecovery = await helperExtPage.evaluate(
      () => new Promise((resolve) => chrome.runtime.sendMessage({ type: 'FLUSH_AUDIT_OUTBOX' }, (r) => resolve(r)))
    );
    console.log('[e2e-univ] AuditOutbox recovery flush after backend restart:', flushAfterRecovery);
    const auditCountAfterRecovery = backend.db.prepare('SELECT COUNT(*) AS c FROM audit_logs').get().c;
    assert.ok(
      auditCountAfterRecovery > auditCountBeforeOutage,
      `Offline audit rows must flush to SQLite after server recovery (before=${auditCountBeforeOutage}, after=${auditCountAfterRecovery})`
    );
    await helperExtPage.close();

    // ---- STEP 4: Framework-Safe Insertion Across ALL 5 Field Types (incl. React-controlled & Same-Origin Iframe!) ----
    const ctrlPage = await context.newPage();
    await ctrlPage.goto(controlsUrl, { waitUntil: 'networkidle' });
    await ctrlPage.waitForSelector('#oosai-lite-overlay-root', { timeout: 10000 });

    const insertViaPanel = async (text) => {
      await ctrlPage.evaluate((txt) => {
        const root = document.getElementById('oosai-lite-overlay-root').shadowRoot;
        const panel = root.querySelector('[data-testid="oosai-dictation-panel"]');
        if (!panel.classList.contains('open')) {
          root.querySelector('[data-testid="oosai-open-panel-btn"]').click();
        }
        const ta = root.querySelector('[data-testid="oosai-panel-textarea"]');
        ta.value = txt;
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        root.querySelector('[data-testid="oosai-panel-insert"]').click();
      }, text);
      await ctrlPage.waitForTimeout(150);
    };

    // 4a. Plain textarea
    await ctrlPage.click('#plain-textarea');
    await insertViaPanel('Plain textarea dictation ok.');
    assert.equal(await ctrlPage.inputValue('#plain-textarea'), 'Plain textarea dictation ok.');

    // 4b. Plain text input
    await ctrlPage.click('#plain-input');
    await insertViaPanel('Chest CT Report');
    assert.equal(await ctrlPage.inputValue('#plain-input'), 'Chest CT Report');

    // 4c. Contenteditable div
    await ctrlPage.click('#plain-ce');
    await insertViaPanel('Rich div contenteditable ok.');
    assert.equal((await ctrlPage.textContent('#plain-ce')).trim(), 'Rich div contenteditable ok.');

    // 4d. Simulated React-controlled textarea (_valueTracker!)
    await ctrlPage.click('#react-textarea');
    await insertViaPanel('React tracked report text.');
    const reactRes = await ctrlPage.evaluate(() => ({
      value: document.getElementById('react-textarea').value,
      mirror: document.getElementById('react-state-mirror').textContent,
      count: Number(document.getElementById('react-change-count').textContent),
    }));
    console.log('[e2e-univ] React-controlled textarea result:', reactRes);
    assert.equal(reactRes.value, 'React tracked report text.');
    assert.equal(reactRes.mirror, 'React tracked report text.', 'React controlled state mirror must register insertion!');
    assert.ok(reactRes.count >= 1, 'React onChange handler must fire!');

    // 4e. Rich-text editor inside a same-origin <iframe>!
    const iframeHandle = await ctrlPage.frameLocator('#rich-iframe');
    await iframeHandle.locator('#iframe-editor-body').click();
    await ctrlPage.waitForTimeout(150);
    await insertViaPanel('Iframe rich editor report text.');
    const iframeText = (await iframeHandle.locator('#iframe-editor-body').textContent()).trim();
    console.log('[e2e-univ] Same-origin iframe editor result:', JSON.stringify(iframeText));
    assert.equal(iframeText, 'Iframe rich editor report text.');

    // ---- STEP 5: Public / Unlisted Origin Must Stay 100% Inert! ----
    const publicPage = await context.newPage();
    await publicPage.goto(publicUrl, { waitUntil: 'domcontentloaded' });
    await publicPage.waitForTimeout(900);

    const publicDom = await publicPage.evaluate(() => ({
      origin: location.origin,
      hasOverlay: Boolean(document.getElementById('oosai-lite-overlay-root')),
    }));
    console.log('[e2e-univ] Public unlisted site check:', publicDom);
    assert.equal(publicDom.hasOverlay, false, 'Public unlisted site must have ZERO extension DOM injected');

    // Also verify SW strictly refuses on-demand injection / popup trigger on the public tab!
    const triggerCheckPage = await context.newPage();
    await triggerCheckPage.goto(`chrome-extension://${extId}/popup/popup.html`, { waitUntil: 'domcontentloaded' });
    await publicPage.bringToFront();
    const publicTriggerRes = await triggerCheckPage.evaluate(async () => {
      return new Promise((resolve) => {
        chrome.runtime.sendMessage({ type: 'TRIGGER_ACTIVE_TAB_MODE', mode: 'voice-typing', source: 'popup' }, (r) =>
          resolve(r)
        );
      });
    });
    console.log('[e2e-univ] Public site trigger rejection:', publicTriggerRes);
    assert.equal(publicTriggerRes?.ok, false, 'Triggering dictation on a public site must be refused');
    assert.equal(publicTriggerRes?.code, 'SITE_NOT_ALLOWED');
    assert.equal(
      await publicPage.evaluate(() => Boolean(document.getElementById('oosai-lite-overlay-root'))),
      false,
      'Public site must remain 100% inert even after trigger attempt'
    );

    // Flush audit outbox via extension context
    await triggerCheckPage.evaluate(async () => {
      return new Promise((resolve) => {
        chrome.runtime.sendMessage({ type: 'FLUSH_AUDIT_OUTBOX' }, (r) => resolve(r));
      });
    });
    await new Promise((r) => setTimeout(r, 400));

    // ---- STEP 6: Verify Server-Side Workstation Audit Trail, ZERO Transcript Text & ZERO Audio ----
    const auditRows = backend.db.prepare('SELECT * FROM audit_logs ORDER BY id ASC').all();
    const eventTypes = auditRows.map((r) => r.event_type);
    console.log(`[e2e-univ] Audit rows (${auditRows.length}):`, [...new Set(eventTypes)].join(', '));

    assert.ok(eventTypes.includes('DEVICE_ENROLL'), 'Expected DEVICE_ENROLL');
    assert.ok(eventTypes.includes('DICTATION_STARTED'), 'Expected DICTATION_STARTED');
    assert.ok(eventTypes.includes('TEXT_INSERTED'), 'Expected TEXT_INSERTED');
    assert.ok(eventTypes.includes('DICTATION_STOPPED'), 'Expected DICTATION_STOPPED');

    const insertedRows = auditRows.filter((r) => r.event_type === 'TEXT_INSERTED');
    assert.ok(insertedRows.length >= 2, 'Expected multiple workstation TEXT_INSERTED audit rows');
    assert.ok(
      insertedRows.some((r) => {
        const meta = r.metadata_json ? JSON.parse(r.metadata_json) : {};
        return r.workstation_name === 'RAD-PACS-WS01' && r.emr_host === radHost && meta.insertedChars > 0;
      }),
      'Expected radiology hostname + workstation + insertedChars audit record'
    );

    // STRICT ZERO-TEXT / ZERO-PHI AUDIT PROOF across EVERY row & column!
    const forbiddenDictatedWords = [
      'pleural',
      'effusion',
      'pneumothorax',
      'bilateral',
      'lungs',
      'decoy',
      'opacity',
      'cardiopulmonary',
      'iframe rich editor',
      'react tracked',
    ];
    for (const row of auditRows) {
      const serialized = JSON.stringify(row).toLowerCase();
      for (const word of forbiddenDictatedWords) {
        assert.ok(
          !serialized.includes(word),
          `PRIVACY VIOLATION: dictated word "${word}" leaked into audit_logs row #${row.id}: ${serialized}`
        );
      }
    }

    const chain = verifyAuditChain(backend.db);
    assert.equal(chain.valid, true, `Audit hash chain must be valid: ${JSON.stringify(chain)}`);

    assert.equal(audioViolations.length, 0, `ZERO-AUDIO VIOLATION: ${JSON.stringify(audioViolations)}`);
    assert.equal(externalViolations.length, 0, `EXTERNAL REQUEST VIOLATION: ${JSON.stringify(externalViolations)}`);

    console.log('\n======================================================================');
    console.log('ALL UNIVERSAL & RADIOLOGY E2E ASSERTIONS PASSED!');
    console.log(`- Plain-HTTP Radiology Origin: ${radUrl} (isSecureContext=false, zero Chrome insecure-origin flag!)`);
    console.log(`- Workstation Auto-Enrolled  : RAD-PACS-WS01 (zero doctor login, zero user accounts, enrollmentKey redacted from Options IPC)`);
    console.log(`- Default Local WASM Model   : Xenova/whisper-base.en (q8, multi-thread COI)`);
    console.log(`- Progressive Voice Typing   : Verified + spoken commands (comma, full stop, new paragraph, punctuated scratch that, stop dictation) + native Undo`);
    console.log(`- Offline Server Resilience  : Verified live dictation + manual Stop while backend was stopped, followed by AuditOutbox flush on restart`);
    console.log(`- Dictation Panel & 5 Inputs : Plain textarea, text input, contenteditable, React _valueTracker textarea, same-origin iframe editor`);
    console.log(`- Public Unlisted Origin     : ${publicUrl} stayed 100% inert (SITE_NOT_ALLOWED)`);
    console.log(`- Audit Rows Verified        : ${auditRows.length} rows, 0 leaked transcript words, SHA-256 chain intact`);
    console.log(`- Audio Bytes to Server      : 0 (across ${totalHttpRequests} HTTP requests)`);
    console.log(`- External Internet Requests : 0`);
    console.log('======================================================================\n');
  } finally {
    await context.close().catch(() => {});
    await testSite.close().catch(() => {});
    if (backend) await backend.close().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('\n[UNIVERSAL E2E FAILED]', err);
  process.exit(1);
});
