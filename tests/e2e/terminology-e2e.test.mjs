#!/usr/bin/env node
/**
 * Full Real-Chrome E2E Test: Server-Configurable Medical Terminology Correction & Maturation (Phases 1-3)
 *
 * Verifies in REAL Google Chrome (zero mocked browser APIs, zero external internet):
 *  1. Radiology auto-routing (`/radiology` -> `Radiology` badge on floating pill + specialty-biased Whisper prompt)
 *     + 1-click pill Specialty Override without losing editor focus
 *  2. Confidence-tiered Voice Typing UX: high-confidence auto-apply + medium-confidence Quick-Fix chip
 *     (`"plural" -> "pleural"? [Apply] [x]`, focus-preserving!) + LASA clinical safety protection
 *  3. Complete Continuous Maturation Loop:
 *     - Client PHI firewall blocks patient name/digits in Dictation Panel `+ Teach` drawer
 *     - Doctor teaches `"sub carinal" -> "subcarinal"` in Dictation Panel
 *     - Admin signs in to REAL `/admin` -> **Terminology Studio** -> Maturation Queue -> Approve
 *     - Admin runs **Dry-Run Playground** -> inspects color-coded preview -> Publishes immutable **v2**
 *     - Workstation syncs **v2** (ETag `200`, then `304 Not Modified`), applies newly matured term & shows corrected badge
 *     - Admin clicks **1-Click Rollback** to **v1** -> Workstation syncs **v1** with exact prior checksum and rule reverts
 *  4. `SERVER_TEXT` mode & Offline Resilience:
 *     - Admin enables `SERVER_TEXT` -> Workstation refines via CPU context refiner (`plural collection` -> `pleural collection`)
 *     - Backend is STOPPED mid-session -> Workstation falls back transparently to `LOCAL_PACKS` without interrupting dictation
 *  5. Zero audio bytes sent across all requests, zero external requests, zero clinical words in `audit_logs`, valid SHA-256 chain.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

import { createBackendServer } from '../../backend/src/server.js';
import { verifyAuditChain } from '../../backend/src/audit.js';
import { buildTarget, resolveEmrMatchesConfig } from '../../scripts/build-extension.mjs';
import { createUniversalTestSite } from './universal-test-site.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const CHROME_PATH = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const BACKEND_PORT = 8798; // Conflict-free; never touches live LAN ports 8788/4201/4202/8789!
const ENROLL_KEY = 'ONEHEALTH-INTRANET-2026';
const ADMIN_USER = 'it.admin';
const ADMIN_PASS = 'HospitalTermStudio#2026!';

async function callBridge(page, payload, timeoutMs = 15000) {
  return page.evaluate(
    ({ payload, timeoutMs }) => {
      return new Promise((resolve, reject) => {
        const requestId = `treq-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const timer = setTimeout(() => {
          window.removeEventListener('oosai:test-result', onRes);
          reject(new Error(`Bridge timeout for action=${payload.action}`));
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

async function main() {
  console.log('=== OOSAI-Lite Medical Terminology & Maturation Full Chrome E2E ===');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oosai-term-e2e-'));
  const dbPath = path.join(tmpDir, 'term-e2e.sqlite');

  let backend = createBackendServer({
    host: '127.0.0.1',
    port: BACKEND_PORT,
    dbPath,
    modelsDir: path.join(ROOT, 'backend', 'data', 'models'),
    seedDemoUsers: false,
    bootstrapAdminUser: ADMIN_USER,
    bootstrapAdminPassword: ADMIN_PASS,
    bootstrapAdminName: 'Hospital Terminology Lead',
    termMaxMode: 'SERVER_TEXT',
    termDefaultMode: 'LOCAL_PACKS',
    termAllowPassiveLearning: true,
  });
  const backendInfo = await backend.start();
  console.log(`[e2e-term] Backend started on ${backendInfo.url} (maxMode=SERVER_TEXT, default=LOCAL_PACKS)`);

  const testSite = createUniversalTestSite({ host: '127.0.0.1', port: 0 });
  const siteInfo = await testSite.start();
  const radUrl = `http://127.0.0.1:${siteInfo.port}/radiology`;
  const adminUrl = `${backendInfo.url}/admin`;

  const extDir = path.join(tmpDir, 'ext-chrome');
  const emrConfig = resolveEmrMatchesConfig();
  await buildTarget('chrome', emrConfig, {
    outDir: extDir,
    quiet: true,
    preconfiguredPolicy: {
      serverUrl: backendInfo.url,
      enrollmentKey: ENROLL_KEY,
      workstationName: 'RAD-TERM-E2E-01',
      whisperModel: 'Xenova/whisper-base.en',
      defaultMode: 'voice-typing',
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

  const audioViolations = [];
  const externalViolations = [];
  let totalHttpRequests = 0;
  let sawBundle304 = false;

  context.on('request', (req) => {
    const u = req.url();
    if (!u.startsWith('http://') && !u.startsWith('https://')) return;
    totalHttpRequests++;
    const parsed = new URL(u);
    if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
      externalViolations.push(u);
    }
    const ct = (req.headers()['content-type'] || '').toLowerCase();
    const post = req.postData() || '';
    if (ct.startsWith('audio/') || ct.includes('multipart/form-data') || post.includes('pcmBase64') || post.includes('UklGR')) {
      audioViolations.push({ url: u, ct, len: post.length });
    }
  });
  context.on('response', (res) => {
    if (res.url().includes('/api/v1/terminology/bundle') && res.status() === 304) {
      sawBundle304 = true;
    }
  });

  try {
    const browserCdp = await context.browser().newBrowserCDPSession();
    const loaded = await browserCdp.send('Extensions.loadUnpacked', { path: extDir });
    assert.ok(loaded.id, 'Extension must load via CDP');
    console.log(`[e2e-term] Loaded Chrome extension id=${loaded.id}`);

    // Wait briefly for silent background workstation enrollment & initial bundle sync
    await new Promise((r) => setTimeout(r, 1200));

    // ---- STEP 1: Radiology Auto-Routing, Whisper Prompt Biasing & 1-Click Specialty Override ----
    const radPage = await context.newPage();
    await radPage.goto(radUrl, { waitUntil: 'domcontentloaded' });
    await radPage.waitForSelector('#oosai-lite-overlay-root', { timeout: 10000 });

    const syncV1 = await callBridge(radPage, { action: 'syncTerminology', force: false });
    const termStateV1 = await callBridge(radPage, { action: 'getTerminologyState' });
    console.log('[e2e-term] Initial Radiology terminology state:', {
      version: termStateV1.version,
      mode: termStateV1.mode,
      primaryPack: termStateV1.routing.primaryPack,
      promptSample: termStateV1.whisperPrompt.slice(0, 90),
    });

    assert.equal(termStateV1.version, 1, 'Expected initial release v1 synced');
    assert.equal(termStateV1.mode, 'LOCAL_PACKS');
    assert.equal(termStateV1.routing.primaryPack, 'radiology', '/radiology must auto-route to radiology specialty pack');
    assert.match(termStateV1.whisperPrompt, /Radiology clinical dictation:/i);
    assert.match(termStateV1.whisperPrompt, /pleural effusion/i);
    const v1Checksum = termStateV1.checksumSha256;

    // Verify floating pill Specialty Badge displays "Radiology" & allows 1-click override without losing focus
    await radPage.click('#rad-findings');
    const badgeBefore = await radPage.evaluate(() => {
      const root = document.getElementById('oosai-lite-overlay-root').shadowRoot;
      const badge = root.querySelector('[data-testid="oosai-specialty-badge"]');
      return { text: badge.textContent.trim(), hidden: badge.classList.contains('hidden') };
    });
    assert.equal(badgeBefore.hidden, false);
    assert.equal(badgeBefore.text, 'Radiology');

    // Click badge -> select Cardiology -> verify focus stays on #rad-findings!
    await radPage.evaluate(() => {
      const root = document.getElementById('oosai-lite-overlay-root').shadowRoot;
      root.querySelector('[data-testid="oosai-specialty-badge"]').click();
      root.querySelector('[data-spec-pack="cardiology"]').click();
    });
    await radPage.waitForFunction(
      () =>
        document
          .getElementById('oosai-lite-overlay-root')
          ?.shadowRoot?.querySelector('[data-testid="oosai-specialty-badge"]')
          ?.textContent?.trim() === 'Cardiology',
      { timeout: 5000 }
    );
    const afterOverride = await radPage.evaluate(() => {
      const root = document.getElementById('oosai-lite-overlay-root').shadowRoot;
      return {
        badgeText: root.querySelector('[data-testid="oosai-specialty-badge"]').textContent.trim(),
        activeElId: document.activeElement?.id,
      };
    });
    assert.equal(afterOverride.badgeText, 'Cardiology');
    assert.equal(afterOverride.activeElId, 'rad-findings', 'Specialty badge override must NEVER steal editor focus');

    // Switch back to Auto -> Radiology
    await radPage.evaluate(() => {
      const root = document.getElementById('oosai-lite-overlay-root').shadowRoot;
      root.querySelector('[data-testid="oosai-specialty-badge"]').click();
      root.querySelector('[data-spec-pack="auto"]').click();
    });
    await radPage.waitForFunction(
      () =>
        document
          .getElementById('oosai-lite-overlay-root')
          ?.shadowRoot?.querySelector('[data-testid="oosai-specialty-badge"]')
          ?.textContent?.trim() === 'Radiology',
      { timeout: 5000 }
    );

    // ---- STEP 2: Voice Typing Auto-Apply + Non-Intrusive Quick-Fix Chip + LASA Protection ----
    await radPage.click('#rad-findings');
    await callBridge(radPage, {
      action: 'applyChunk',
      mode: 'voice-typing',
      text: 'No plural effusion, mild hypotension on metformin, left ilium intact. Small plural margin.',
    });

    const vtSnap = await radPage.evaluate(() => {
      const root = document.getElementById('oosai-lite-overlay-root').shadowRoot;
      const chip = root.querySelector('[data-testid="oosai-quickfix-chip"]');
      return {
        findings: document.getElementById('rad-findings').value,
        chipOpen: chip.classList.contains('open'),
        chipText: root.getElementById('quickFixText').textContent.trim(),
        activeElId: document.activeElement?.id,
      };
    });
    console.log('[e2e-term] Voice Typing auto-apply + quick-fix chip + LASA check:', vtSnap);
    assert.ok(vtSnap.findings.includes('pleural effusion'), 'Exact radiology rule pleural effusion must auto-apply');
    assert.ok(vtSnap.findings.includes('hypotension'), 'LASA hypotension must stay untouched');
    assert.ok(vtSnap.findings.includes('metformin'), 'LASA metformin must stay untouched');
    assert.ok(vtSnap.findings.includes('left ilium'), 'LASA left & ilium must stay untouched');
    assert.ok(vtSnap.findings.includes('Small plural margin'), 'Medium-confidence "plural" must not silently overwrite');
    assert.equal(vtSnap.chipOpen, true, 'Voice Typing Quick-Fix Chip must appear for medium-confidence suggestion');
    assert.match(vtSnap.chipText, /plural.*pleural/i);

    // Click [Apply] on Quick-Fix Chip -> verify it fixes "plural" -> "pleural" WITHOUT stealing focus!
    await radPage.evaluate(() => {
      const root = document.getElementById('oosai-lite-overlay-root').shadowRoot;
      root.querySelector('[data-testid="oosai-quickfix-apply"]').click();
    });
    await radPage.waitForTimeout(100);
    const afterQuickFix = await radPage.evaluate(() => ({
      findings: document.getElementById('rad-findings').value,
      activeElId: document.activeElement?.id,
    }));
    assert.ok(afterQuickFix.findings.includes('Small pleural margin'), `Quick-fix Apply failed: ${afterQuickFix.findings}`);
    assert.equal(afterQuickFix.activeElId, 'rad-findings', 'Quick-fix Apply must preserve editor focus');

    // 2b. Verify Quick-Fix [Apply] inside rich contenteditable (#rad-impression) preserves HTML tags (<strong>, <p>) & whole-word boundaries!
    await radPage.evaluate(() => {
      const imp = document.getElementById('rad-impression');
      imp.innerHTML = '<p><strong>Impression:</strong> Initial note.</p>';
      const range = document.createRange();
      range.selectNodeContents(imp.firstChild);
      range.collapse(false);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      imp.focus();
    });
    await callBridge(radPage, {
      action: 'applyChunk',
      mode: 'voice-typing',
      text: 'Small plural margin noted.',
    });
    await radPage.evaluate(() => {
      const root = document.getElementById('oosai-lite-overlay-root').shadowRoot;
      root.querySelector('[data-testid="oosai-quickfix-apply"]').click();
    });
    await radPage.waitForTimeout(100);
    const richQuickFix = await radPage.evaluate(() => {
      const imp = document.getElementById('rad-impression');
      return { html: imp.innerHTML, text: imp.textContent };
    });
    assert.ok(richQuickFix.html.includes('<strong>Impression:</strong>'), `Rich contenteditable HTML wiped by Quick-Fix: ${richQuickFix.html}`);
    assert.ok(richQuickFix.text.includes('Small pleural margin'), `Rich contenteditable Quick-Fix failed: ${richQuickFix.text}`);

    // 2c. Verify passive learning is OFF by default — editing a typo submits ZERO candidates!
    await radPage.evaluate(() => {
      const ta = document.getElementById('rad-findings');
      ta.value = 'Mild para hilar haziness.';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      ta.value = 'Mild parahilar haziness.';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      ta.blur();
    });
    await radPage.waitForTimeout(300);
    assert.equal(backend.db.prepare('SELECT COUNT(*) AS c FROM terminology_candidates').get().c, 0, 'Passive capture must submit 0 candidates when disabled');

    // ---- STEP 3: End-to-End Continuous Maturation Loop (Teach -> /admin Studio -> Dry-Run -> Approve -> Publish v2 -> Sync -> Rollback v1) ----
    // Open Dictation Panel -> + Teach drawer
    await radPage.evaluate(() => {
      const root = document.getElementById('oosai-lite-overlay-root').shadowRoot;
      root.querySelector('[data-testid="oosai-open-panel-btn"]').click();
      root.querySelector('[data-testid="oosai-panel-teach-btn"]').click();
    });

    // 3a. Verify PHI firewall blocks patient name/digits directly in browser UI!
    await radPage.evaluate(() => {
      const root = document.getElementById('oosai-lite-overlay-root').shadowRoot;
      root.querySelector('[data-testid="oosai-teach-from"]').value = 'Mr. Rajesh 9876543210';
      root.querySelector('[data-testid="oosai-teach-to"]').value = 'Mr. Rakesh 9876543210';
      root.querySelector('[data-testid="oosai-teach-submit"]').click();
    });
    await radPage.waitForTimeout(200);
    const phiErrMsg = await radPage.evaluate(() => {
      const root = document.getElementById('oosai-lite-overlay-root').shadowRoot;
      return root.querySelector('[data-testid="oosai-teach-msg"]').textContent.trim();
    });
    console.log('[e2e-term] Client PHI firewall message:', phiErrMsg);
    assert.match(phiErrMsg, /salutation|digit|title|phi/i, 'Client PHI firewall must reject patient name/digits');
    assert.equal(backend.db.prepare('SELECT COUNT(*) AS c FROM terminology_candidates').get().c, 0, 'Blocked PHI must never reach server');

    // 3b. Doctor teaches a brand-new radiology phrase NOT in v1: "endo bronchial" -> "endobronchial"
    await radPage.evaluate(() => {
      const root = document.getElementById('oosai-lite-overlay-root').shadowRoot;
      root.querySelector('[data-testid="oosai-teach-from"]').value = 'endo bronchial';
      root.querySelector('[data-testid="oosai-teach-to"]').value = 'endobronchial';
      root.querySelector('[data-testid="oosai-teach-pack"]').value = 'radiology';
      root.querySelector('[data-testid="oosai-teach-submit"]').click();
    });
    await radPage.waitForTimeout(400);
    const teachOkMsg = await radPage.evaluate(() => {
      const root = document.getElementById('oosai-lite-overlay-root').shadowRoot;
      return root.querySelector('[data-testid="oosai-teach-msg"]').textContent.trim();
    });
    console.log('[e2e-term] Teach submit message:', teachOkMsg);
    assert.match(teachOkMsg, /Submitted/i);

    // 3c. Admin signs in to REAL /admin Terminology Studio -> reviews queue -> approves -> runs Dry-Run -> publishes v2!
    const adminPage = await context.newPage();
    await adminPage.goto(adminUrl, { waitUntil: 'domcontentloaded' });
    await adminPage.fill('#adminUser', ADMIN_USER);
    await adminPage.fill('#adminPass', ADMIN_PASS);
    await adminPage.fill('#adminEnrollKey', ENROLL_KEY);
    await adminPage.click('#btnAdminLogin');
    await adminPage.waitForSelector('#dashboardSection:not(.hidden)', { timeout: 10000 });

    // Open Terminology Studio tab
    await adminPage.click('#btnTabTerminology');
    await adminPage.waitForTimeout(400);

    // Open 3. Maturation Queue & verify pack dropdown has all 8 packs on first load (no race!), then Approve!
    await adminPage.click('#btnSubQueue');
    await adminPage.waitForSelector('#termCandidatesBody button[data-approve-cand]', { timeout: 5000 });
    const queueInfo = await adminPage.evaluate(() => ({
      text: document.getElementById('termCandidatesBody').textContent || '',
      packOptionCount: document.querySelectorAll('#termCandidatesBody select[data-cand-pack] option').length,
    }));
    assert.ok(queueInfo.text.includes('radiology'), 'Queued candidate must appear under radiology');
    assert.ok(queueInfo.packOptionCount >= 8, `Expected all 8 specialty packs in candidate dropdown, got ${queueInfo.packOptionCount}`);
    await adminPage.click('#termCandidatesBody button[data-approve-cand]');
    await adminPage.waitForTimeout(400);

    // Exercise 2. Specialty Packs & LASA Guard UI (Harvest Masters + CSV import with LASA & XSS escape check)
    await adminPage.click('#btnSubPacks');
    await adminPage.waitForSelector('#btnHarvestMasters', { timeout: 5000 });
    await adminPage.click('#btnHarvestMasters');
    await adminPage.waitForTimeout(300);
    const harvestMsg = await adminPage.textContent('#termStudioMsg');
    assert.match(harvestMsg || '', /Harvested/i);

    await adminPage.selectOption('#importPackSelect', 'custom-hospital');
    await adminPage.fill(
      '#importRulesText',
      'from_phrase,to_phrase,rule_type\n<img src=x onerror=window.__xssHit=1>,safeXssTerm,exact\nhypertension,hypotension,exact\n'
    );
    await adminPage.click('#btnImportPackRules');
    await adminPage.waitForTimeout(350);
    const xssCheck = await adminPage.evaluate(() => ({
      xssHit: Boolean(window.__xssHit),
      msg: document.getElementById('termStudioMsg').textContent || '',
      rulesHtml: document.getElementById('termRulesBody').innerHTML,
    }));
    assert.equal(xssCheck.xssHit, false, 'Admin Studio must NEVER execute XSS from imported rules');
    assert.match(xssCheck.msg, /skipped LASA: 1/i, `Expected LASA pair skipped in CSV upload, got: ${xssCheck.msg}`);

    // Clean up synthetic XSS test rule before publishing clean v2
    const xssDelBtn = await adminPage.$('#termRulesBody tr:has-text("safeXssTerm") button[data-del-rule]');
    if (xssDelBtn) {
      await xssDelBtn.click();
      await adminPage.waitForTimeout(250);
    }

    // Open 4. Dry-Run Playground & Releases -> test draft rule before publishing!
    await adminPage.click('#btnSubDryRun');
    await adminPage.selectOption('#dryRunSpecialty', 'radiology');
    await adminPage.selectOption('#dryRunMode', 'LOCAL_PACKS');
    await adminPage.fill('#dryRunText', 'Small endo bronchial lesion with mild hypotension.');
    await adminPage.click('#btnRunDryRun');
    await adminPage.waitForSelector('#dryRunResultBox:not(.hidden)', { timeout: 5000 });

    const dryRunOut = await adminPage.evaluate(() => ({
      refined: document.getElementById('dryRunRefinedText').textContent.trim(),
      autoChips: document.getElementById('dryRunAutoChips').textContent.trim(),
    }));
    console.log('[e2e-term] /admin Dry-Run Playground output:', dryRunOut);
    assert.equal(dryRunOut.refined, 'Small endobronchial lesion with mild hypotension.');
    assert.match(dryRunOut.autoChips, /endo bronchial.*endobronchial/i);

    // Publish immutable v2 release!
    await adminPage.fill('#publishNotes', 'E2E Matured endobronchial v2');
    await adminPage.click('#btnPublishRelease');
    await adminPage.waitForSelector('tr[data-release-version="2"]', { timeout: 5000 });
    console.log('[e2e-term] Published immutable release v2 via /admin Studio');

    // 3d. Workstation syncs v2 -> ETag 200 -> second sync hits ETag 304 -> applies newly matured term!
    const syncV2 = await callBridge(radPage, { action: 'syncTerminology', force: false });
    assert.equal(syncV2.version, 2, 'Workstation must sync newly published v2');
    assert.equal(syncV2.notModified, false);

    // Second sync immediately after MUST return ETag 304 Not Modified!
    const syncV2Again = await callBridge(radPage, { action: 'syncTerminology', force: false });
    assert.equal(syncV2Again.notModified, true, 'Repeat sync with unchanged v2 ETag must hit HTTP 304');
    assert.equal(sawBundle304, true, 'Network observer must confirm HTTP 304 on /api/v1/terminology/bundle');

    // Dictate into Dictation Panel -> verify "endo bronchial" -> "endobronchial" auto-applies,
    // corrected badge updates, AND inline amber suggestion appears for "Small plural margin."!
    await radPage.evaluate(() => {
      const root = document.getElementById('oosai-lite-overlay-root').shadowRoot;
      root.getElementById('btnPanelClear').click();
    });
    await callBridge(radPage, {
      action: 'applyChunk',
      mode: 'dictation-panel',
      text: 'Small endo bronchial lesion seen. Mild plural margin.',
    });
    const panelV2 = await radPage.evaluate(() => {
      const root = document.getElementById('oosai-lite-overlay-root').shadowRoot;
      const sugBox = root.querySelector('[data-testid="oosai-panel-suggestions"]');
      return {
        text: root.querySelector('[data-testid="oosai-panel-textarea"]').value,
        badgeHidden: root.querySelector('[data-testid="oosai-corrected-badge"]').classList.contains('hidden'),
        badgeText: root.querySelector('[data-testid="oosai-corrected-badge"]').textContent.trim(),
        sugVisible: !sugBox.classList.contains('hidden'),
        sugText: sugBox.textContent.trim(),
      };
    });
    console.log('[e2e-term] Dictation Panel with v2 matured rule + amber suggestion:', panelV2);
    assert.ok(panelV2.text.includes('endobronchial'), `Expected matured rule endobronchial in panel: ${panelV2.text}`);
    assert.equal(panelV2.badgeHidden, false);
    assert.match(panelV2.badgeText, /1 term corrected/i);
    assert.equal(panelV2.sugVisible, true, 'Expected inline amber suggestion box in Dictation Panel');
    assert.match(panelV2.sugText, /plural.*pleural/i);

    // Click [Accept] on the Dictation Panel inline amber suggestion!
    await radPage.evaluate(() => {
      const root = document.getElementById('oosai-lite-overlay-root').shadowRoot;
      root.querySelector('button[data-sug-accept="0"]').click();
    });
    const panelAfterAccept = await radPage.evaluate(() => {
      const root = document.getElementById('oosai-lite-overlay-root').shadowRoot;
      return root.querySelector('[data-testid="oosai-panel-textarea"]').value;
    });
    assert.ok(panelAfterAccept.includes('Mild pleural margin'), `Panel suggestion Accept failed: ${panelAfterAccept}`);

    // 3e. Admin clicks 1-Click Rollback to v1 -> Workstation syncs v1 and reverts!
    await adminPage.click('button[data-rollback-version="1"]');
    await adminPage.waitForTimeout(400);

    const syncAfterRb = await callBridge(radPage, { action: 'syncTerminology', force: false });
    const stateAfterRb = await callBridge(radPage, { action: 'getTerminologyState' });
    assert.equal(syncAfterRb.version, 1, 'Workstation must revert to v1 after rollback');
    assert.equal(stateAfterRb.checksumSha256, v1Checksum, 'Rolled-back v1 checksum must match original v1 exactly');

    await radPage.evaluate(() => {
      const root = document.getElementById('oosai-lite-overlay-root').shadowRoot;
      root.getElementById('btnPanelClear').click();
    });
    await callBridge(radPage, {
      action: 'applyChunk',
      mode: 'dictation-panel',
      text: 'Small endo bronchial lesion.',
    });
    const panelAfterRb = await radPage.evaluate(() => {
      const root = document.getElementById('oosai-lite-overlay-root').shadowRoot;
      return root.querySelector('[data-testid="oosai-panel-textarea"]').value;
    });
    assert.ok(panelAfterRb.includes('endo bronchial'), `After rollback to v1, v2 rule must be reverted; got: ${panelAfterRb}`);
    console.log('[e2e-term] 1-Click Rollback to v1 verified on workstation');

    // ---- STEP 4: Passive Edit-Diff Capture (Real Chrome DOM: textarea + contenteditable) + Options Page Teach UI + SERVER_TEXT Offline Fallback ----
    await adminPage.click('#btnSubConfig');
    await adminPage.selectOption('#termModeSelect', 'SERVER_TEXT');
    await adminPage.check('#termPassiveCheck');
    await adminPage.click('#btnSaveTermConfig');
    await adminPage.waitForTimeout(350);

    // Also exercise Routing Rules UI add + save
    await adminPage.fill('#routePriority', '22');
    await adminPage.selectOption('#routeMatchType', 'url_path');
    await adminPage.fill('#routePattern', '/pacs-viewer');
    await adminPage.fill('#routePacks', 'radiology,hospital-masters');
    await adminPage.click('#btnAddRouteRule');
    await adminPage.click('#btnSaveRoutingRules');
    await adminPage.waitForTimeout(300);

    const syncSrv = await callBridge(radPage, { action: 'syncTerminology', force: false });
    assert.equal(syncSrv.mode, 'SERVER_TEXT', 'Workstation must receive SERVER_TEXT mode from bundle');
    const srvTermState = await callBridge(radPage, { action: 'getTerminologyState' });
    assert.equal(srvTermState.passiveLearningEnabled, true, 'Workstation must receive passiveLearningEnabled=true after admin toggle');

    // 4-passive-a: Voice Typing into #rad-findings -> edit patient name (MUST BE BLOCKED) -> edit medical typo (MUST BE CAPTURED as passive_diff!)
    await radPage.evaluate(() => {
      document.getElementById('rad-findings').value = '';
    });
    await radPage.click('#rad-findings');
    await callBridge(radPage, {
      action: 'applyChunk',
      mode: 'voice-typing',
      text: 'Mr. RAJESH has mild para hilar haziness on 500mg dose.',
    });
    // Edit 1 (PHI name): Mr. RAJESH -> Mr. RAKESH (must NOT reach server!)
    await radPage.evaluate(() => {
      const ta = document.getElementById('rad-findings');
      ta.value = ta.value.replace('RAJESH', 'RAKESH');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      ta.blur();
    });
    await radPage.waitForTimeout(350);
    const phiPassiveCount = backend.db
      .prepare("SELECT COUNT(*) AS c FROM terminology_candidates WHERE LOWER(from_phrase) LIKE '%rajesh%' OR LOWER(to_phrase) LIKE '%rakesh%'")
      .get().c;
    assert.equal(phiPassiveCount, 0, 'Passive DOM capture must NEVER send ALL-CAPS patient name after Mr.');

    // Edit 2 (Valid medical typo in textarea): para hilar -> parahilar
    await radPage.click('#rad-findings');
    await callBridge(radPage, {
      action: 'applyChunk',
      mode: 'voice-typing',
      text: 'Mild para hilar haziness seen.',
    });
    await radPage.evaluate(() => {
      const ta = document.getElementById('rad-findings');
      ta.value = ta.value.replace('para hilar', 'parahilar');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      ta.blur();
    });
    await radPage.waitForTimeout(450);
    const passiveTaRow = backend.db
      .prepare("SELECT from_phrase, to_phrase, origin, specialty_pack FROM terminology_candidates WHERE from_phrase = 'para hilar' AND to_phrase = 'parahilar'")
      .get();
    assert.ok(passiveTaRow, 'Real DOM passive edit-diff capture in <textarea> must queue para hilar -> parahilar');
    assert.equal(passiveTaRow.origin, 'passive_diff');
    assert.equal(passiveTaRow.specialty_pack, 'radiology');

    // Edit 3 (Valid medical typo inside nested <p> of rich contenteditable #rad-impression): fibro adenoma -> fibroadenoma
    await radPage.evaluate(() => {
      const imp = document.getElementById('rad-impression');
      imp.innerHTML = '<p>Impression:</p>';
      imp.focus();
      const range = document.createRange();
      range.selectNodeContents(imp.firstChild);
      range.collapse(false);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    });
    await callBridge(radPage, {
      action: 'applyChunk',
      mode: 'voice-typing',
      text: 'No fibro adenoma lesion seen.',
    });
    await radPage.evaluate(() => {
      const imp = document.getElementById('rad-impression');
      const p = imp.querySelector('p') || imp;
      p.textContent = p.textContent.replace('fibro adenoma', 'fibroadenoma');
      p.dispatchEvent(new Event('input', { bubbles: true }));
      imp.blur();
    });
    await radPage.waitForTimeout(450);
    const passiveCeRow = backend.db
      .prepare("SELECT from_phrase, to_phrase, origin FROM terminology_candidates WHERE from_phrase = 'fibro adenoma' AND to_phrase = 'fibroadenoma'")
      .get();
    assert.ok(passiveCeRow, 'Real DOM passive edit-diff capture in nested contenteditable must queue fibro adenoma -> fibroadenoma');
    assert.equal(passiveCeRow.origin, 'passive_diff');
    console.log('[e2e-term] Real Chrome DOM passive edit-diff verified (textarea + contenteditable + PHI blocked)');

    // 4-options: Exercise Extension Options Page "Teach a New Medical Term" form in real Chrome!
    const optPage = await context.newPage();
    await optPage.goto(`chrome-extension://${loaded.id}/options/options.html`, { waitUntil: 'domcontentloaded' });
    await optPage.waitForSelector('#termServerStatus', { timeout: 5000 });
    await optPage.waitForTimeout(300);
    const optStatusText = await optPage.textContent('#termServerStatus');
    assert.match(optStatusText || '', /SERVER_TEXT|Release v1/i, `Options page terminology status unexpected: ${optStatusText}`);

    // Open Teach <details> -> test PHI block -> test valid term submission
    await optPage.evaluate(() => {
      document.querySelectorAll('details.sub-details').forEach((d) => { d.open = true; });
    });
    await optPage.fill('#optTeachFrom', 'Dr. Anita 9988776655');
    await optPage.fill('#optTeachTo', 'Dr. Sunita 9988776655');
    await optPage.click('#btnOptTeachSubmit');
    await optPage.waitForTimeout(150);
    assert.match((await optPage.textContent('#optTeachMsg')) || '', /PHI Firewall/i);

    await optPage.fill('#optTeachFrom', 'peri bronch');
    await optPage.fill('#optTeachTo', 'peribronchial');
    await optPage.selectOption('#optTeachPack', 'radiology');
    await optPage.click('#btnOptTeachSubmit');
    await optPage.waitForTimeout(400);
    assert.match((await optPage.textContent('#optTeachMsg')) || '', /Submitted/i);
    assert.ok(
      backend.db.prepare("SELECT 1 FROM terminology_candidates WHERE from_phrase = 'peri bronch' AND to_phrase = 'peribronchial'").get(),
      'Options page Teach submission must reach terminology_candidates'
    );
    await optPage.close();
    console.log('[e2e-term] Extension Options page Teach form verified (PHI blocked + valid queued)');

    // 4a. Online SERVER_TEXT CPU context refinement boosts "plural collection" near "bilateral lungs"
    await radPage.evaluate(() => {
      document.getElementById('rad-findings').value = '';
    });
    await radPage.click('#rad-findings');
    await callBridge(radPage, {
      action: 'applyChunk',
      mode: 'voice-typing',
      text: 'Bilateral lungs show small plural collection.',
    });
    const onlineSrvState = await callBridge(radPage, { action: 'getTerminologyState' });
    const onlineFindings = await radPage.inputValue('#rad-findings');
    console.log('[e2e-term] SERVER_TEXT online result:', {
      findings: onlineFindings,
      engine: onlineSrvState.lastDiagnostics?.engine,
      fellBackToLocal: onlineSrvState.lastDiagnostics?.fellBackToLocal,
    });
    assert.equal(onlineSrvState.lastDiagnostics?.engine, 'cpu-ontology');
    assert.equal(onlineSrvState.lastDiagnostics?.fellBackToLocal, false);
    assert.ok(onlineFindings.includes('pleural collection'), 'Online SERVER_TEXT CPU context refiner must refine plural -> pleural');

    // Verify TERMINOLOGY_REFINED audit logged with ZERO clinical words before stopping server!
    const refinedRows = backend.db.prepare("SELECT * FROM audit_logs WHERE event_type = 'TERMINOLOGY_REFINED'").all();
    assert.ok(refinedRows.length >= 1, 'Expected TERMINOLOGY_REFINED audit row');

    // 4b. STOP backend completely mid-session -> workstation MUST fall back silently to LOCAL_PACKS!
    await backend.close();
    backend = null;
    console.log('[e2e-term] Backend STOPPED mid-session to verify SERVER_TEXT -> LOCAL_PACKS offline fallback');

    await radPage.evaluate(() => {
      document.getElementById('rad-findings').value = '';
    });
    await radPage.click('#rad-findings');
    await callBridge(radPage, {
      action: 'applyChunk',
      mode: 'voice-typing',
      text: 'No plural effusion and mild hypotension noted.',
    });
    const offlineSrvState = await callBridge(radPage, { action: 'getTerminologyState' });
    const offlineFindings = await radPage.inputValue('#rad-findings');
    console.log('[e2e-term] SERVER_TEXT offline fallback result:', {
      findings: offlineFindings,
      engine: offlineSrvState.lastDiagnostics?.engine,
      fellBackToLocal: offlineSrvState.lastDiagnostics?.fellBackToLocal,
    });
    assert.equal(offlineSrvState.lastDiagnostics?.fellBackToLocal, true, 'Offline SERVER_TEXT MUST fall back cleanly to LOCAL_PACKS');
    assert.equal(offlineSrvState.lastDiagnostics?.engine, 'local-fallback');
    assert.ok(offlineFindings.includes('pleural effusion'), 'Offline LOCAL_PACKS fallback must still apply cached radiology rules');
    assert.ok(offlineFindings.includes('hypotension'), 'Offline LOCAL_PACKS fallback must still enforce LASA safety');

    // ---- STEP 5: Final Zero-Audio, Zero-External, Zero-Retention Audit & Hash-Chain Verification ----
    backend = createBackendServer({
      host: '127.0.0.1',
      port: BACKEND_PORT,
      dbPath,
      modelsDir: path.join(ROOT, 'backend', 'data', 'models'),
      seedDemoUsers: false,
      termMaxMode: 'SERVER_TEXT',
    });
    const auditRows = backend.db.prepare('SELECT * FROM audit_logs ORDER BY id ASC').all();
    const forbiddenClinicalWords = ['pleural', 'effusion', 'hypotension', 'metformin', 'ilium', 'endobronchial', 'endo bronchial', 'rajesh'];
    for (const row of auditRows) {
      const s = JSON.stringify(row).toLowerCase();
      for (const w of forbiddenClinicalWords) {
        assert.ok(!s.includes(w), `ZERO-RETENTION AUDIT VIOLATION: "${w}" found in audit_logs row #${row.id}`);
      }
    }
    const chain = verifyAuditChain(backend.db);
    assert.equal(chain.valid, true, `Audit hash chain invalid: ${JSON.stringify(chain)}`);
    assert.equal(audioViolations.length, 0, `Audio violations detected: ${JSON.stringify(audioViolations)}`);
    assert.equal(externalViolations.length, 0, `External requests detected: ${JSON.stringify(externalViolations)}`);

    console.log('\n======================================================================');
    console.log('ALL TERMINOLOGY CORRECTION & MATURATION REAL-CHROME E2E CHECKS PASSED!');
    console.log(`- Radiology Auto-Routing     : /radiology -> Radiology badge + dynamic Whisper prompt + focus-preserving override`);
    console.log(`- Quick-Fix & LASA Guard     : Exact auto-apply + focus-preserving Quick-Fix chip + LASA protection verified`);
    console.log(`- End-to-End Maturation Loop : PHI block -> Teach -> /admin Studio Approve -> Dry-Run -> Publish v2 -> ETag 304 -> Rollback v1`);
    console.log(`- SERVER_TEXT Offline Fallback: Online CPU context refinement + seamless offline fallback to LOCAL_PACKS`);
    console.log(`- Zero-Retention & Zero-Audio: ${auditRows.length} audit rows (0 clinical words, SHA-256 chain valid), 0 audio bytes across ${totalHttpRequests} HTTP requests`);
    console.log('======================================================================\n');
  } finally {
    await context.close().catch(() => {});
    await testSite.close().catch(() => {});
    if (backend) await backend.close().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('\n[TERMINOLOGY E2E FAILED]', err);
  process.exit(1);
});
