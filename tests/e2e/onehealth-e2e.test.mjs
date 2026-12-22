#!/usr/bin/env node
/**
 * Full End-to-End Test: OOSAI-Lite MV3 Extension + Ultra-Thin CPU Backend + REAL OneHealth Angular 19 App
 *
 * Tests in REAL Google Chrome:
 *  1. Launches Chrome with built MV3 extension (extension/dist/chrome)
 *  2. Monitors ALL network requests across browser context:
 *     - Proves ZERO bytes of audio are ever sent to any server
 *     - Proves ZERO external internet requests (100% intranet-only)
 *  3. Authenticates doctor + browser + workstation ECDSA device binding + IndexedDB catalog sync
 *  4. Opens REAL OneHealth EMR Angular app (/Users/pushparaj/projects/onehealth/oneemr-ui/dist/browser)
 *     and tests 3 distinct test patients with 3 DIFFERENT doctor-specific dynamic OP templates:
 *     - Patient 1 (General Medicine): real spoken WAV -> WASM Whisper STT -> remove commands (Azithromycin, Lipid Profile, Headache) -> single-batch auto-fill
 *     - Patient 2 (Cardiology): different dynamic template (Clinical History, General Wellness, Care Plan; NO Allergies -> skipped cleanly!)
 *     - Patient 3 (OBG/General): inline `restart` command, unmatched drug flagged (Zyxophilin), AND 1-Click Undo verification!
 *  5. Asserts ZERO auto-submissions (finalSubmissions === 0)
 *  6. Verifies complete server-side audit trail (workstation, browser, doctor, counts, latency)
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
import { generateAllTestAudio, generateMicVoiceCommandsWav } from './generate-test-audio.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const EXT_DIR = path.join(ROOT, 'extension', 'dist', 'chrome');
const CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const BACKEND_PORT = Number(process.env.OOSAI_E2E_BACKEND_PORT || 8795);
const ONEHEALTH_PORT = Number(process.env.OOSAI_E2E_EMR_PORT || 4205);

async function callExtensionBridge(page, payload, timeoutMs = 120000) {
  return page.evaluate(({ payload, timeoutMs }) => {
    return new Promise((resolve, reject) => {
      const requestId = `req-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const timer = setTimeout(() => {
        window.removeEventListener('oosai:test-result', onRes);
        reject(new Error(`Extension bridge timeout (${timeoutMs}ms) for action=${payload.action}`));
      }, timeoutMs);

      function onRes(ev) {
        if (ev.detail?.requestId !== requestId) return;
        clearTimeout(timer);
        window.removeEventListener('oosai:test-result', onRes);
        if (ev.detail.ok) resolve(ev.detail.result);
        else reject(new Error(ev.detail.error || 'Extension bridge error'));
      }
      window.addEventListener('oosai:test-result', onRes);
      window.dispatchEvent(new CustomEvent('oosai:test-command', { detail: { ...payload, requestId } }));
    });
  }, { payload, timeoutMs });
}

async function openOneHealthPatientAssessment(page, sandboxUrl, patient) {
  // Set OneHealth doctor session in localStorage, then navigate through the REAL OneHealth OP Queue (Hash routing!)
  await page.goto(`${sandboxUrl}/#/login`, { waitUntil: 'domcontentloaded' });
  await page.evaluate((pt) => {
    localStorage.setItem('token', 'onehealth-sandbox-jwt-token');
    localStorage.setItem('userId', 'dr.sharma');
    localStorage.setItem('doctorId', String(pt.doctorId));
    localStorage.setItem('organizationId', 'skshospital');
    localStorage.setItem('branchId', 'Salem');
    localStorage.removeItem('opQueueSearch');
  }, patient);

  // Navigate to REAL OneHealth OP Queue -> click Checked-In tab -> click test patient row!
  await page.goto(`${sandboxUrl}/#/forms/op-queue`, { waitUntil: 'networkidle' });
  await page.waitForSelector('td:has-text("Checked-In")', { timeout: 15000 });
  await page.click('td:has-text("Checked-In")');
  await page.waitForSelector(`td:has-text("${patient.patientName}")`, { timeout: 15000 });
  await page.click(`td:has-text("${patient.patientName}")`);

  // Wait for OneHealth's dynamic PatientAssessmentComponent to load this doctor's dynamic template sections!
  await page.waitForSelector('.section-wrapper[id]', { timeout: 15000 });
  await page.waitForSelector('#oosai-lite-overlay-root', { timeout: 15000 });
  await page.waitForTimeout(600);
}

async function main() {
  console.log('=== OOSAI-Lite End-to-End Integration Test against REAL OneHealth EMR ===');

  // 1. Synthesize real spoken consultation WAV files + live-mic voice command timeline WAV
  const audioItems = generateAllTestAudio();
  const micVoiceCommandsWav = generateMicVoiceCommandsWav();

  // 2. Start Ultra-Thin CPU Intranet Backend (isolated temp SQLite DB, real Whisper model mirror!)
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'oosai-e2e-db-'));
  const backend = createBackendServer({
    port: BACKEND_PORT,
    dbPath: path.join(tmpData, 'e2e.sqlite'),
    modelsDir: path.join(ROOT, 'backend', 'data', 'models'),
    seedDemoUsers: true,
  });
  const backendInfo = await backend.start();
  console.log(`[e2e] Backend started on ${backendInfo.url}`);

  // 3. Start OneHealth Sandbox serving REAL compiled Angular 19 OneHealth app
  const sandbox = createOneHealthSandbox(ONEHEALTH_PORT);
  const sandboxInfo = await sandbox.start();
  console.log(`[e2e] OneHealth Angular UI started on ${sandboxInfo.url}`);

  // 4. Launch REAL Google Chrome and load our built MV3 extension via CDP Extensions.loadUnpacked (Chrome 137+ safe)
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oosai-chrome-profile-'));
  const context = await chromium.launchPersistentContext(userDataDir, {
    executablePath: CHROME_PATH,
    headless: false,
    ignoreDefaultArgs: ['--disable-extensions'],
    args: [
      '--headless=new',
      '--enable-unsafe-extension-debugging',
      '--no-sandbox',
      '--disable-gpu', // Explicitly verify ZERO GPU needed on client too!
      '--autoplay-policy=no-user-gesture-required',
    ],
  });

  const browserCdp = await context.browser().newBrowserCDPSession();
  const loadedExt = await browserCdp.send('Extensions.loadUnpacked', { path: EXT_DIR });
  console.log(`[e2e] Loaded unpacked Chrome MV3 extension id=${loadedExt.id}`);

  // Verify Chrome MV3 serviceWorker.js is slim (WASM STT lives in offscreen.js, not SW!)
  const swBytes = fs.statSync(path.join(EXT_DIR, 'background', 'serviceWorker.js')).size;
  assert.ok(swBytes < 160 * 1024, `Expected slim Chrome serviceWorker.js < 160KB, got ${(swBytes / 1024).toFixed(1)}KB`);
  console.log(`[e2e] Verified slim Chrome MV3 serviceWorker.js (${(swBytes / 1024).toFixed(1)} KB)`);

  // Track EVERY outgoing HTTP request across the browser context!
  const networkLog = [];
  const audioViolations = [];
  const externalViolations = [];
  const consoleErrors = [];

  context.on('request', (req) => {
    const url = req.url();
    if (url.startsWith('chrome-extension://') || url.startsWith('data:') || url.startsWith('blob:')) return;
    const headers = req.headers();
    const ct = (headers['content-type'] || '').toLowerCase();
    const postData = req.postData() || '';
    networkLog.push({ method: req.method(), url, ct, postSize: postData.length });

    if (
      !url.startsWith('http://127.0.0.1:') &&
      !url.startsWith('http://localhost:') &&
      !url.startsWith('ws://172.17.')
    ) {
      externalViolations.push(url);
    }
    if (
      ct.includes('audio/') ||
      ct.includes('multipart/form-data') ||
      postData.includes('pcmBase64') ||
      postData.includes('audioBase64')
    ) {
      audioViolations.push({ url, ct });
    }
  });

  try {
    const page = context.pages()[0] || (await context.newPage());
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
        console.error('[browser error]', msg.text());
      }
    });

    // =========================================================================
    // TEST PATIENT 1: Mr. Arun Kumar (Dr. Rajesh Sharma — General Medicine OP)
    // =========================================================================
    const pt1 = TEST_PATIENTS[0];
    console.log(`\n--- Test Patient 1: ${pt1.patientName} (${pt1.visitNumber}, ${pt1.doctorName}) ---`);
    await openOneHealthPatientAssessment(page, sandboxInfo.url, pt1);

    // Verify optional OneHealth "Smart Fill" button IS shown on OneHealth OP forms (and zero doctor login UI!)
    const ohOverlayCheck = await page.evaluate(() => {
      const root = document.getElementById('oosai-lite-overlay-root')?.shadowRoot;
      const sfBtn = root?.querySelector('[data-testid="oosai-smart-fill-btn"]');
      return {
        smartFillVisible: Boolean(sfBtn && !sfBtn.classList.contains('hidden')),
        hasLoginBox: Boolean(root?.querySelector('#authBox, #loginUser, #loginPass')),
      };
    });
    assert.equal(ohOverlayCheck.smartFillVisible, true, 'Smart Fill button MUST appear on OneHealth OP forms');
    assert.equal(ohOverlayCheck.hasLoginBox, false, 'Doctor login UI must NOT exist on the simplified overlay');

    // Verify first-time workstation enrollment WITHOUT enrollmentKey is rejected (no silent default fallback!)
    let missingKeyErr = null;
    try {
      await callExtensionBridge(page, {
        action: 'enrollWorkstation',
        payload: {
          backendUrl: backendInfo.url,
          workstationName: 'OP-GENMED-WS01',
        },
      });
    } catch (err) {
      missingKeyErr = err;
    }
    assert.ok(missingKeyErr, 'First-time workstation enrollment without enrollmentKey MUST fail (no silent fallback)');

    // Passwordless workstation enrollment via IT setup / managed policy flow (zero doctor login!)
    const enrollRes = await callExtensionBridge(page, {
      action: 'enrollWorkstation',
      payload: {
        backendUrl: backendInfo.url,
        workstationName: 'OP-GENMED-WS01',
        enrollmentKey: 'ONEHEALTH-INTRANET-2026',
      },
    });
    assert.equal(enrollRes.ok, true);
    assert.equal(enrollRes.session.authMode, 'WORKSTATION');
    assert.equal(enrollRes.session.user, null);
    console.log(`[e2e] Silently enrolled workstation ${enrollRes.session.device.workstationName} (${enrollRes.session.device.browserFamily} ${enrollRes.session.device.browserVersion}, zero doctor login)`);

    const schema1 = await callExtensionBridge(page, { action: 'scanForm' });
    assert.equal(schema1.variant, 'onehealth-dynamic-op');
    assert.ok(schema1.sectionKeys.includes('vitals'));
    assert.ok(schema1.sectionKeys.includes('allergies'));
    assert.ok(schema1.sectionKeys.includes('complaints'));
    assert.ok(schema1.sectionKeys.includes('habits'), 'Patient 1 form should include HABITS');
    assert.ok(schema1.sectionKeys.includes('investigations'));
    assert.ok(schema1.sectionKeys.includes('diagnosis'));
    assert.ok(schema1.sectionKeys.includes('medication'));
    assert.ok(schema1.sectionKeys.includes('referredToDoctor'), 'Patient 1 form should include REFFERED_TO_DOCTOR');
    console.log(`[e2e] Patient 1 scanned sections: ${schema1.sectionKeys.join(', ')}`);

    // Feed REAL spoken WAV audio into extension -> In-Browser WASM VAD + WASM Whisper STT!
    // Also exercise pause -> resume voice commands!
    const wav1 = fs.readFileSync(audioItems[0].wavPath).toString('base64');
    const res1 = await callExtensionBridge(page, {
      action: 'dictateWavBase64',
      wavBase64: wav1,
      filename: 'patient1_arun_genmed.wav',
      voiceCommands: ['pause', 'resume'],
    });
    assert.equal(res1.ok, true);
    console.log(
      `[e2e] Patient 1 WASM Whisper Transcript (stt=${res1.sttLatencyMs}ms, total=${res1.totalLatencyMs}ms, engine=${res1.sttEngine}, threads=${res1.sttThreads}, coi=${res1.crossOriginIsolated}, maxIpcChunk=${res1.maxIpcChunkBytes}B, vad=${res1.vadEngine}):`
    );
    assert.ok(res1.maxIpcChunkBytes > 0 && res1.maxIpcChunkBytes <= 180 * 1024, `Expected chunked Port IPC <= 180KB, got ${res1.maxIpcChunkBytes}B`);
    assert.equal(res1.crossOriginIsolated, true, 'Expected Chrome offscreen COOP/COEP crossOriginIsolated === true');
    assert.ok(res1.sttThreads >= 2, `Expected multi-threaded WASM Whisper (>=2 threads), got ${res1.sttThreads}`);
    console.log(`      "${res1.transcript}"`);
    console.log(`[e2e] Patient 1 Fill Result:`, res1.fillResult, 'Applied Removals:', res1.appliedRemovals);

    // Assert REAL rendered OneHealth Angular DOM values!
    const dom1 = await page.evaluate(() => {
      const vitalVal = (key) =>
        document.querySelector(`#VITALS input[ng-reflect-name="${key}"], #VITALS input[formcontrolname="${key}"]`)?.value || '';
      return {
        temperature: vitalVal('temperature'),
        pulse: vitalVal('pulse'),
        bp: vitalVal('bp'),
        spO2: vitalVal('spO2'),
        height: vitalVal('height'),
        weight: vitalVal('weight'),
        bmi: vitalVal('bmi'),
        painScore: vitalVal('painScore'),
        allergies: Array.from(document.querySelectorAll('#ALLERGIES mat-chip-row')).map((e) => e.textContent.trim()),
        complaints: Array.from(document.querySelectorAll('#COMPLAINTS tbody tr')).map((tr) => tr.cells[0]?.textContent?.trim()),
        habits: Array.from(document.querySelectorAll('#HABITS .condition-inputs')).map((row) => ({
          name: row.querySelector('span')?.textContent?.trim() || '',
          pattern: row.querySelector('mat-button-toggle-group[formcontrolname="habitPattern"] .mat-button-toggle-checked')?.textContent?.trim() || '',
          history: row.querySelector('mat-button-toggle-group[formcontrolname="habitHistory"] .mat-button-toggle-checked')?.textContent?.trim() || '',
          consumption: row.querySelector('input[formcontrolname="consumption"]')?.value || '',
        })),
        investigations: Array.from(document.querySelectorAll('#INVESTIGATIONS tbody tr')).map((tr) => tr.cells[0]?.textContent?.trim()),
        diagnoses: Array.from(document.querySelectorAll('#DIAGNOSIS .card p')).map((e) => e.textContent.trim()),
        medications: Array.from(document.querySelectorAll('#MEDICATION tbody tr')).map((tr) => tr.textContent.replace(/\s+/g, ' ').trim()),
        advice: Array.from(document.querySelectorAll('#ADVICE mat-chip-row')).map((e) => e.textContent.trim()),
        referredToDoctor: Array.from(document.querySelectorAll('#REFFERED_TO_DOCTOR mat-chip-row')).map((e) => e.textContent.trim()),
        followUpDays: document.querySelector('app-smart-date-picker input')?.value || '',
      };
    });
    console.log('[e2e] Patient 1 Rendered OneHealth DOM:', JSON.stringify(dom1, null, 2));

    assert.equal(dom1.bp, '130/84');
    assert.equal(dom1.pulse, '92');
    assert.equal(dom1.spO2, '98');
    assert.equal(dom1.height, '172');
    assert.equal(dom1.weight, '74');
    assert.ok(parseFloat(dom1.bmi) > 24 && parseFloat(dom1.bmi) < 26, `Expected auto-calculated BMI ~25, got ${dom1.bmi}`);
    assert.ok(dom1.allergies.some((a) => /penicillin/i.test(a)), 'Expected Penicillin allergy chip');
    assert.ok(dom1.complaints.some((c) => /fever/i.test(c)), 'Expected Fever complaint row');
    assert.ok(!dom1.complaints.some((c) => /headache/i.test(c)), 'Headache must have been REMOVED by voice command!');
    assert.ok(
      dom1.habits.some((h) => /smoking/i.test(h.name) && /regular/i.test(h.pattern) && /current/i.test(h.history) && /5\s+Nos\/Day/i.test(h.consumption)),
      `Expected Smoking habit (regular, current, 5 Nos/Day), got ${JSON.stringify(dom1.habits)}`
    );
    assert.ok(!dom1.habits.some((h) => /alcohol/i.test(h.name)), 'Alcohol habit must have been REMOVED by voice command!');
    assert.ok(dom1.investigations.some((i) => /complete blood count/i.test(i)), 'Expected CBC investigation matched & filled');
    assert.ok(!dom1.investigations.some((i) => /lipid/i.test(i)), 'Lipid Profile must have been REMOVED by voice command!');
    assert.ok(dom1.diagnoses.some((d) => /viral fever/i.test(d) && /B34\.9/.test(d)), 'Expected Viral Fever | B34.9 diagnosis');
    assert.ok(dom1.medications.some((m) => /Dolo 650mg Tablet/i.test(m)), 'Expected Dolo 650mg Tablet matched & filled');
    assert.ok(dom1.medications.some((m) => /Pantoprazole 40mg Tablet/i.test(m)), 'Expected Pantoprazole 40mg Tablet matched & filled');
    assert.ok(!dom1.medications.some((m) => /Azithromycin/i.test(m)), 'Azithromycin must have been REMOVED by voice command!');
    assert.ok(dom1.advice.some((a) => /fluids/i.test(a)), `Expected Advice chip ("Drink plenty of fluids"), got ${JSON.stringify(dom1.advice)}`);
    assert.ok(
      dom1.referredToDoctor.some((d) => /david\s+thomas/i.test(d)),
      `Expected Referred To Doctor chip ("Dr. David Thomas"), got ${JSON.stringify(dom1.referredToDoctor)}`
    );
    assert.equal(dom1.followUpDays, '5d');

    // Verify 1-Click Undo cleanly reverts HABITS (Smoking) and REFFERED_TO_DOCTOR (Dr. David Thomas)
    // while preserving OneHealth's pre-existing ReferredToDoctor chips (Dr.Ram / Dr.Sam)!
    const undo1 = await callExtensionBridge(page, { action: 'undo' });
    assert.ok(undo1.undoneCount >= 10, `Expected Patient 1 undo >=10 changes, got ${undo1.undoneCount}`);
    await page.waitForTimeout(200);
    const dom1AfterUndo = await page.evaluate(() => ({
      habits: Array.from(document.querySelectorAll('#HABITS .condition-inputs')).length,
      referredToDoctor: Array.from(document.querySelectorAll('#REFFERED_TO_DOCTOR mat-chip-row')).map((e) => e.textContent.trim()),
    }));
    assert.equal(dom1AfterUndo.habits, 0, 'HABITS row (Smoking) must be removed after 1-Click Undo');
    assert.ok(
      !dom1AfterUndo.referredToDoctor.some((d) => /david\s+thomas/i.test(d)),
      `Added Dr. David Thomas chip must be removed after 1-Click Undo, got ${JSON.stringify(dom1AfterUndo.referredToDoctor)}`
    );
    assert.ok(
      dom1AfterUndo.referredToDoctor.some((d) => /dr\.ram/i.test(d)),
      'Pre-existing OneHealth Dr.Ram chip must be preserved after 1-Click Undo'
    );

    // =========================================================================
    // TEST PATIENT 2: Mrs. Lakshmi Devi (Dr. Meera Nair — Cardiology Dynamic Template)
    // =========================================================================
    const pt2 = TEST_PATIENTS[1];
    console.log(`\n--- Test Patient 2: ${pt2.patientName} (${pt2.visitNumber}, ${pt2.doctorName}) ---`);
    await openOneHealthPatientAssessment(page, sandboxInfo.url, pt2);

    const schema2 = await callExtensionBridge(page, { action: 'scanForm' });
    assert.ok(!schema2.sectionKeys.includes('allergies'), 'Cardiology doctor template should NOT include allergies');
    assert.ok(schema2.sectionKeys.includes('generalWellness'), 'Cardiology doctor template SHOULD include generalWellness');
    assert.ok(schema2.sectionKeys.includes('systemicExamination'), 'Cardiology doctor template SHOULD include systemicExamination');
    assert.ok(schema2.sectionKeys.includes('carePlan'), 'Cardiology doctor template SHOULD include carePlan');
    console.log(`[e2e] Patient 2 scanned sections: ${schema2.sectionKeys.join(', ')}`);

    const wav2 = fs.readFileSync(audioItems[1].wavPath).toString('base64');
    const res2 = await callExtensionBridge(page, {
      action: 'dictateWavBase64',
      wavBase64: wav2,
      filename: 'patient2_lakshmi_cardio.wav',
    });
    assert.equal(res2.ok, true);
    console.log(`[e2e] Patient 2 WASM Whisper Transcript (stt=${res2.sttLatencyMs}ms, total=${res2.totalLatencyMs}ms, threads=${res2.sttThreads}):`);
    console.log(`      "${res2.transcript}"`);
    console.log(`[e2e] Patient 2 Fill Result:`, res2.fillResult, 'Skipped:', res2.fillPlan.skippedNotOnForm);

    const dom2 = await page.evaluate(() => {
      const vitalVal = (key) =>
        document.querySelector(`#VITALS input[ng-reflect-name="${key}"], #VITALS input[formcontrolname="${key}"]`)?.value || '';
      const val = (sel) => document.querySelector(sel)?.value || '';
      return {
        bp: vitalVal('bp'),
        pulse: vitalVal('pulse'),
        grbs: vitalVal('grbs'),
        exercise: val('#GENERAL_WELLNESS input[formcontrolname="addSomeExercise"]'),
        dietPlan: val('#GENERAL_WELLNESS input[formcontrolname="dietPlan"]'),
        sleepDuration: val('#GENERAL_WELLNESS input[formcontrolname="sleepDuration"]'),
        sysCvsChips: Array.from(document.querySelectorAll('#SYSTEMIC_EXAMINATION [formarrayname="cardiovascularSystem"] mat-chip')).map((e) => e.textContent.trim()),
        sysRsChips: Array.from(document.querySelectorAll('#SYSTEMIC_EXAMINATION [formarrayname="respiratorySystem"] mat-chip')).map((e) => e.textContent.trim()),
        pupilsRight: val('#SYSTEMIC_EXAMINATION input[formcontrolname="pupilsRightSize"]'),
        pupilsLeft: val('#SYSTEMIC_EXAMINATION input[formcontrolname="pupilsLeftSize"]'),
        carePlanText: document.querySelector('#CAREPLAN mat-select')?.textContent?.trim() || '',
        investigations: Array.from(document.querySelectorAll('#INVESTIGATIONS tbody tr')).map((tr) => tr.cells[0]?.textContent?.trim()),
        diagnoses: Array.from(document.querySelectorAll('#DIAGNOSIS .card p')).map((e) => e.textContent.trim()),
        medications: Array.from(document.querySelectorAll('#MEDICATION tbody tr')).map((tr) => tr.textContent.replace(/\s+/g, ' ').trim()),
        advice: Array.from(document.querySelectorAll('#ADVICE mat-chip-row')).map((e) => e.textContent.trim()),
        followUpDays: document.querySelector('app-smart-date-picker input')?.value || '',
      };
    });
    console.log('[e2e] Patient 2 Rendered OneHealth DOM:', JSON.stringify(dom2, null, 2));

    assert.equal(dom2.bp, '150/94');
    assert.equal(dom2.pulse, '84');
    assert.equal(dom2.grbs, '148');
    assert.ok(dom2.exercise.toLowerCase().includes('walking') && !dom2.exercise.toLowerCase().includes('sleep'), `Expected clean General Wellness exercise, got "${dom2.exercise}"`);
    assert.ok(/low[\s-]?salt/i.test(dom2.dietPlan) && !dom2.dietPlan.toLowerCase().includes('sleep'), `Expected clean General Wellness diet, got "${dom2.dietPlan}"`);
    assert.equal(dom2.sleepDuration, '7');
    assert.ok(dom2.sysCvsChips.length > 0, `Expected Systemic Exam CVS chip filled, got ${JSON.stringify(dom2.sysCvsChips)}`);
    assert.ok(dom2.sysRsChips.length > 0, `Expected Systemic Exam RS chip filled, got ${JSON.stringify(dom2.sysRsChips)}`);
    assert.equal(dom2.pupilsRight, '3');
    assert.equal(dom2.pupilsLeft, '3');
    assert.ok(dom2.carePlanText.includes('Medical'), 'Expected Care Plan Medical selected');
    assert.ok(dom2.investigations.some((i) => /Electrocardiogram/i.test(i)), 'Expected ECG matched & filled');
    assert.ok(dom2.investigations.some((i) => /Lipid Profile/i.test(i)), 'Expected Lipid Profile matched & filled');
    assert.ok(dom2.diagnoses.some((d) => /Essential Hypertension/i.test(d) && /I10/.test(d)), 'Expected Essential Hypertension | I10');
    assert.ok(dom2.medications.some((m) => /Amlodipine 5mg Tablet/i.test(m) && /Daily/i.test(m) && /30 days/i.test(m)), `Expected Amlodipine 5mg Tablet with Daily & 30 days, got ${JSON.stringify(dom2.medications)}`);
    assert.ok(dom2.medications.some((m) => /Atorvastatin 20mg Tablet/i.test(m) && /After food/i.test(m) && /30 days/i.test(m)), `Expected Atorvastatin 20mg Tablet with After food & 30 days, got ${JSON.stringify(dom2.medications)}`);
    assert.equal(dom2.followUpDays, '2w');
    assert.ok(res2.fillPlan.skippedNotOnForm.some((s) => s.section === 'allergies'), 'Expected Allergies transparently flagged as skipped (not on Cardiology template)');

    // =========================================================================
    // TEST PATIENT 3: Ms. Priya Menon (Restart + Unmatched Drug + 1-Click Undo!)
    // =========================================================================
    const pt3 = TEST_PATIENTS[2];
    console.log(`\n--- Test Patient 3: ${pt3.patientName} (${pt3.visitNumber}, ${pt3.doctorName}) ---`);
    await openOneHealthPatientAssessment(page, sandboxInfo.url, pt3);

    const wav3 = fs.readFileSync(audioItems[2].wavPath).toString('base64');
    const res3 = await callExtensionBridge(page, {
      action: 'dictateWavBase64',
      wavBase64: wav3,
      filename: 'patient3_priya_obg_undo.wav',
    });
    assert.equal(res3.ok, true);
    console.log(`[e2e] Patient 3 WASM Whisper Transcript (stt=${res3.sttLatencyMs}ms, total=${res3.totalLatencyMs}ms, threads=${res3.sttThreads}):`);
    console.log(`      "${res3.transcript}"`);
    console.log(`[e2e] Patient 3 Unmatched Master Items:`, res3.fillPlan.unmatchedCatalogItems);

    const readDom3 = () =>
      page.evaluate(() => {
        const val = (sel) => document.querySelector(sel)?.value || '';
        const txt = (sel) => document.querySelector(sel)?.textContent?.trim() || '';
        const checkedToggle = (vals) => {
          for (const v of vals) {
            const t = document.querySelector(`#WOMEN_WELLNESS mat-button-toggle[value="${v}"]`);
            if (t?.classList.contains('mat-button-toggle-checked') || t?.querySelector('button[aria-pressed="true"]')) {
              return v;
            }
          }
          return '';
        };
        return {
          temperature: val('#VITALS input[ng-reflect-name="temperature"], #VITALS input[formcontrolname="temperature"]'),
          bp: val('#VITALS input[ng-reflect-name="bp"], #VITALS input[formcontrolname="bp"]'),
          allergies: Array.from(document.querySelectorAll('#ALLERGIES mat-chip-row')).map((e) => e.textContent.trim()),
          advice: Array.from(document.querySelectorAll('#ADVICE mat-chip-row')).map((e) => e.textContent.trim()),
          medications: Array.from(document.querySelectorAll('#MEDICATION tbody tr')).map((tr) => tr.textContent.replace(/\s+/g, ' ').trim()),
          womenWellness: {
            pregnancyStatus: checkedToggle(['Pregnant', 'Non Pregnant']),
            gravidaValue: val('#WOMEN_WELLNESS input[formcontrolname="gravidaValue"]'),
            paraValue: val('#WOMEN_WELLNESS input[formcontrolname="paraValue"]'),
            livingValue: val('#WOMEN_WELLNESS input[formcontrolname="livingValue"]'),
            abortionValue: val('#WOMEN_WELLNESS input[formcontrolname="abortionValue"]'),
            cycles: checkedToggle(['Regular', 'Irregular']),
            days: val('#WOMEN_WELLNESS input[formcontrolname="days"]'),
            bleeding: txt('#WOMEN_WELLNESS mat-select[formcontrolname="bleeding"]'),
            uterusWeeks: val('#WOMEN_WELLNESS input[formcontrolname="uterusPalpableCorrespondingWeeks"]'),
            fetalHeartRate: txt('#WOMEN_WELLNESS mat-select[formcontrolname="fetalHeartRate"]'),
            fetalHeartRateValue: val('#WOMEN_WELLNESS input[formcontrolname="fetalHeartRateValue"]'),
            fetalMovements: txt('#WOMEN_WELLNESS mat-select[formcontrolname="fetalMovements"]'),
            previousPregnancy: txt('#WOMEN_WELLNESS mat-select[formcontrolname="previousPregnancy"]'),
          },
        };
      });

    const dom3BeforeUndo = await readDom3();
    console.log('[e2e] Patient 3 DOM Before Undo:', JSON.stringify(dom3BeforeUndo, null, 2));

    assert.equal(dom3BeforeUndo.temperature, '98.6', 'Inline Restart must have discarded temperature 103 and kept 98.6!');
    assert.equal(dom3BeforeUndo.bp, '116/74');
    assert.ok(dom3BeforeUndo.advice.some((a) => /rest/i.test(a)), `Expected Patient 3 Advice chip before undo, got ${JSON.stringify(dom3BeforeUndo.advice)}`);
    assert.ok(dom3BeforeUndo.medications.some((m) => /Folic Acid 5mg Tablet/i.test(m)), 'Expected Folic Acid 5mg Tablet filled');
    assert.ok(res3.fillPlan.unmatchedCatalogItems.some((u) => u.category === 'medication'), 'Expected unknown drug Zyxophilin flagged as unmatched');

    // Assert REAL OneHealth WOMEN_WELLNESS controls filled cleanly!
    const wwBefore = dom3BeforeUndo.womenWellness;
    assert.equal(wwBefore.pregnancyStatus, 'Pregnant');
    assert.equal(wwBefore.gravidaValue, '2');
    assert.equal(wwBefore.paraValue, '1');
    assert.equal(wwBefore.livingValue, '1');
    assert.equal(wwBefore.abortionValue, '0');
    assert.equal(wwBefore.cycles, 'Regular');
    assert.equal(wwBefore.days, '28');
    assert.ok(/Normal/i.test(wwBefore.bleeding), `Expected bleeding Normal, got "${wwBefore.bleeding}"`);
    assert.equal(wwBefore.uterusWeeks, '20');
    assert.ok(/Positive/i.test(wwBefore.fetalHeartRate), `Expected FHR Positive, got "${wwBefore.fetalHeartRate}"`);
    assert.equal(wwBefore.fetalHeartRateValue, '144');
    assert.ok(/Positive/i.test(wwBefore.fetalMovements), `Expected Fetal Movements Positive, got "${wwBefore.fetalMovements}"`);
    assert.ok(/Normal Delivery/i.test(wwBefore.previousPregnancy), `Expected Previous Pregnancy Normal Delivery, got "${wwBefore.previousPregnancy}"`);

    // Execute 1-Click Undo & verify clean revert (including WOMEN_WELLNESS)!
    const undoRes = await callExtensionBridge(page, { action: 'undo' });
    assert.ok(undoRes.undoneCount >= 10, `Expected >=10 undone changes, got ${undoRes.undoneCount}`);
    await page.waitForTimeout(250);

    const dom3AfterUndo = await readDom3();
    console.log('[e2e] Patient 3 DOM After 1-Click Undo:', JSON.stringify(dom3AfterUndo, null, 2));
    assert.equal(dom3AfterUndo.temperature, '');
    assert.equal(dom3AfterUndo.bp, '');
    assert.equal(dom3AfterUndo.allergies.length, 0);
    assert.equal(dom3AfterUndo.advice.length, 0, 'Advice chip must be removed after 1-Click Undo');
    assert.ok(!dom3AfterUndo.medications.some((m) => /Folic Acid/i.test(m)), 'Folic Acid row must be deleted after 1-Click Undo');
    assert.equal(dom3AfterUndo.womenWellness.pregnancyStatus, '', 'Women Wellness pregnancyStatus must be reset after 1-Click Undo');
    assert.equal(dom3AfterUndo.womenWellness.gravidaValue, '', 'Women Wellness gravidaValue must be cleared after 1-Click Undo');
    assert.equal(dom3AfterUndo.womenWellness.previousPregnancy, '', 'Women Wellness previousPregnancy must be cleared after 1-Click Undo');

    // Verify standalone previousPregnancy (dictated WITHOUT pregnancyStatus) fills AND reverts via 1-Click Undo!
    const standalonePrevPregWav = path.join(tmpData, 'standalone_prev_preg.wav');
    execFileSync('/usr/bin/say', [
      '-v', 'Samantha',
      '-r', '165',
      '-o', standalonePrevPregWav,
      '--file-format=WAVE',
      '--data-format=LEI16@16000',
      'Women wellness: previous pregnancy LSCS.',
    ]);
    const res3Standalone = await callExtensionBridge(page, {
      action: 'dictateWavBase64',
      wavBase64: fs.readFileSync(standalonePrevPregWav).toString('base64'),
      filename: 'standalone_prev_preg.wav',
    });
    assert.equal(res3Standalone.ok, true);
    const dom3StandaloneBefore = await readDom3();
    assert.equal(dom3StandaloneBefore.womenWellness.pregnancyStatus, '', 'pregnancyStatus should remain empty');
    assert.ok(
      /LSCS/i.test(dom3StandaloneBefore.womenWellness.previousPregnancy),
      `Expected standalone previousPregnancy LSCS, got "${dom3StandaloneBefore.womenWellness.previousPregnancy}"`
    );
    const undoStandalone = await callExtensionBridge(page, { action: 'undo' });
    assert.ok(undoStandalone.undoneCount >= 1, `Expected standalone previousPregnancy undo >=1, got ${undoStandalone.undoneCount}`);
    await page.waitForTimeout(200);
    const dom3StandaloneAfter = await readDom3();
    assert.equal(dom3StandaloneAfter.womenWellness.pregnancyStatus, '', 'pregnancyStatus must stay empty after standalone undo');
    assert.equal(dom3StandaloneAfter.womenWellness.previousPregnancy, '', 'Standalone previousPregnancy MUST clear after 1-Click Undo');

    // Flush persistent batched audit outbox cleanly before verifying server-side audit trail
    await callExtensionBridge(page, { action: 'flushAudit' });

    // =========================================================================
    // GLOBAL SECURITY, ZERO-AUDIO, NO-AUTO-SUBMIT, LIVE PROXY & AUTHENTICATED ADMIN CONSOLE ASSERTIONS
    // =========================================================================
    assert.equal(audioViolations.length, 0, `Zero-audio policy violated! ${JSON.stringify(audioViolations)}`);
    assert.equal(externalViolations.length, 0, `Intranet-only violated! External URLs: ${JSON.stringify(externalViolations)}`);
    assert.equal(sandbox.finalSubmissions.length, 0, 'OOSAI-Lite MUST NEVER auto-submit the OneHealth OP form!');

    const ng0900Errors = consoleErrors.filter((e) => e.includes('NG0900'));
    assert.equal(ng0900Errors.length, 0, `Expected 0 Angular NG0900 console errors, got ${ng0900Errors.length}`);

    // Verify live text-only master proxy fallback was queried for unmatched drug (Zyxophilin)
    assert.ok(
      networkLog.some((r) => r.url.includes('/api/v1/masters/prescriptions/search?q=')),
      'Expected live master API proxy fallback search for unmatched prescription'
    );

    // Verify unauthenticated ?adminView=1 bypass is STRICTLY BLOCKED (401)!
    const unauthCheck = await fetch(`${backendInfo.url}/api/v1/audit/summary?adminView=1`);
    assert.equal(unauthCheck.status, 401, 'Unauthenticated ?adminView=1 MUST be rejected with 401');

    // Open REAL /admin Dashboard in Chrome, authenticate as ADMIN, and verify rendered audit console!
    const adminPage = await context.newPage();
    await adminPage.goto(`${backendInfo.url}/admin`, { waitUntil: 'domcontentloaded' });
    const loginVisible = await adminPage.isVisible('#loginSection');
    assert.equal(loginVisible, true, 'Admin console must require sign-in before showing audit data');
    await adminPage.fill('#adminUser', 'admin');
    await adminPage.fill('#adminPass', 'Admin@123');
    await adminPage.fill('#adminEnrollKey', 'ONEHEALTH-INTRANET-2026');
    await adminPage.click('#btnAdminLogin');
    await adminPage.waitForSelector('#dashboardSection:not(.hidden)', { timeout: 10000 });
    await adminPage.waitForSelector('#logsBody tr', { timeout: 10000 });

    const adminDom = await adminPage.evaluate(() => ({
      kpis: document.getElementById('kpis')?.textContent || '',
      tzBadge: document.getElementById('tzBadge')?.textContent || '',
      firstTimeTitle: document.querySelector('#logsBody tr td')?.getAttribute('title') || '',
      devicesRows: document.querySelectorAll('#devicesBody tr').length,
      doctorsText: document.getElementById('doctorsBody')?.textContent || '',
      logsRows: document.querySelectorAll('#logsBody tr').length,
      storedIdentity: localStorage.getItem('oosai_admin_device_v1') || '',
    }));
    console.log('[e2e] Authenticated /admin Console DOM:', { ...adminDom, storedIdentity: adminDom.storedIdentity.slice(0, 120) });
    assert.ok(adminDom.kpis.includes('0 Bytes'), 'Admin console must display 0 Bytes audio sent to server');
    assert.ok(adminDom.kpis.includes('Verified'), 'Admin console must show Verified audit hash chain');
    assert.ok(adminDom.tzBadge.startsWith('TZ: '), 'Admin console must display detected local timezone');
    assert.ok(adminDom.firstTimeTitle.startsWith('UTC: ') && adminDom.firstTimeTitle.endsWith('Z'), 'Audit timestamp cells must carry unambiguous UTC ISO tooltip');
    assert.ok(!adminDom.storedIdentity.includes('privateKeyJwk'), 'Admin console MUST NOT store extractable privateKeyJwk in localStorage');
    assert.ok(adminDom.storedIdentity.includes('indexeddb-non-extractable'), 'Admin console must use non-extractable IndexedDB key');
    assert.ok(adminDom.devicesRows >= 2, 'Admin console must list enrolled doctor & admin workstations');
    assert.ok(adminDom.logsRows >= 10, 'Admin console must display server-side audit logs');

    // Verify Failed Auth quick filter surfaces readable reason ("Missing enrollment key") & Full Verify works!
    await adminPage.click('#btnShowFailedLogs');
    await adminPage.waitForFunction(
      () => document.getElementById('logsBody')?.textContent?.includes('Missing enrollment key'),
      { timeout: 10000 }
    );
    await adminPage.click('#btnVerifyChain');
    await adminPage.waitForFunction(
      () => document.getElementById('chainStatusMsg')?.textContent?.includes('full scan'),
      { timeout: 10000 }
    );
    await adminPage.click('#btnExportCsv');
    await adminPage.waitForFunction(
      () => document.getElementById('auditActionMsg')?.textContent?.includes('Exported'),
      { timeout: 10000 }
    );
    await adminPage.close();

    // Verify in REAL Chrome that a pre-existing legacy extractable JWK identity in localStorage
    // transparently migrates -> non-extractable IndexedDB CryptoKey and authenticates an ALREADY-ENROLLED
    // device via ECDSA attestation WITHOUT requiring enrollmentKey!
    const legacyMigPage = await context.newPage();
    const legacyEcPair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const legacyPubJwk = legacyEcPair.publicKey.export({ format: 'jwk' });
    const legacyPrivJwk = legacyEcPair.privateKey.export({ format: 'jwk' });
    const legacyDevId = 'legacy-admin-chrome-mig-01';
    const legacyFp = `adm-fp-${legacyDevId}-Chrome`;
    const adminRow = backend.db.prepare("SELECT id FROM users WHERE username = 'admin'").get();
    backend.db
      .prepare(
        `INSERT INTO devices (device_id, user_id, username, workstation_name, browser_family, browser_version, browser_fingerprint, public_key_jwk, status)
         VALUES (?, ?, 'admin', 'LEGACY-ADMIN-CONSOLE', 'Chrome', '130.0', ?, ?, 'ACTIVE')`
      )
      .run(legacyDevId, adminRow.id, legacyFp, JSON.stringify(legacyPubJwk));

    await legacyMigPage.goto(`${backendInfo.url}/admin`, { waitUntil: 'domcontentloaded' });
    await legacyMigPage.evaluate(
      ({ devId, fp, pubJwk, privJwk }) => {
        sessionStorage.removeItem('oosai_admin_session_v1');
        localStorage.setItem(
          'oosai_admin_device_v1',
          JSON.stringify({
            deviceId: devId,
            workstationName: 'LEGACY-ADMIN-CONSOLE',
            browserFamily: 'Chrome',
            browserFingerprint: fp,
            publicKeyJwk: pubJwk,
            privateKeyJwk: privJwk,
          })
        );
      },
      { devId: legacyDevId, fp: legacyFp, pubJwk: legacyPubJwk, privJwk: legacyPrivJwk }
    );
    await legacyMigPage.reload({ waitUntil: 'domcontentloaded' });
    await legacyMigPage.fill('#adminUser', 'admin');
    await legacyMigPage.fill('#adminPass', 'Admin@123');
    // Intentionally leave #adminEnrollKey BLANK: login succeeds ONLY if migrated non-extractable IndexedDB key signs attestation!
    await legacyMigPage.click('#btnAdminLogin');
    await legacyMigPage.waitForSelector('#dashboardSection:not(.hidden)', { timeout: 10000 });
    const migratedIdentityRaw = await legacyMigPage.evaluate(() => localStorage.getItem('oosai_admin_device_v1') || '');
    const migratedIdentity = JSON.parse(migratedIdentityRaw);
    assert.equal(migratedIdentity.deviceId, legacyDevId, 'Migration must preserve enrolled deviceId');
    assert.equal(migratedIdentity.privateKeyJwk, undefined, 'Legacy privateKeyJwk MUST be purged from localStorage after migration');
    assert.equal(migratedIdentity.keyStorage, 'indexeddb-non-extractable');
    console.log('[e2e] Verified live Chrome legacy JWK -> non-extractable IndexedDB CryptoKey migration (authenticated without enrollmentKey)');
    await legacyMigPage.close();

    // Authenticate as ADMIN via API to inspect exact JSON audit summary & logs
    const adminApiLogin = await fetch(`${backendInfo.url}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'admin',
        password: 'Admin@123',
        deviceId: 'e2e-admin-verifier',
        workstationName: 'E2E-ADMIN-VERIFIER',
        browserFamily: 'Node',
        browserVersion: '24',
        browserFingerprint: 'fp-e2e-admin',
        enrollmentKey: 'ONEHEALTH-INTRANET-2026',
      }),
    }).then((r) => r.json());
    const adminApiHeaders = {
      Authorization: `Bearer ${adminApiLogin.accessToken}`,
      'X-OOSAI-Device-Id': 'e2e-admin-verifier',
      'X-OOSAI-Browser-Fingerprint': 'fp-e2e-admin',
    };

    const auditSummary = await fetch(`${backendInfo.url}/api/v1/audit/summary`, { headers: adminApiHeaders }).then((r) => r.json());
    const auditLogs = await fetch(`${backendInfo.url}/api/v1/audit/logs?limit=100`, { headers: adminApiHeaders }).then((r) => r.json());
    const auditVerify = await fetch(`${backendInfo.url}/api/v1/audit/verify`, { headers: adminApiHeaders }).then((r) => r.json());
    assert.equal(auditVerify.valid, true, `Expected tamper-evident audit chain valid, got ${JSON.stringify(auditVerify)}`);

    // Verify PHI-free audit hygiene: NO clinical drug names or appliedRemovals in audit_logs metadata!
    const serializedAuditLogs = JSON.stringify(auditLogs.logs);
    assert.ok(!serializedAuditLogs.includes('appliedRemovals'), 'Audit logs MUST NOT contain clinical appliedRemovals');
    assert.ok(!/azithromycin|pantoprazole|dolo\s*650|lipid profile/i.test(serializedAuditLogs), 'Audit logs MUST NOT leak clinical drug/test names');

    // Verify batched audit outbox coalesced client events into fewer HTTP POSTs
    const auditPostReqs = networkLog.filter((r) => r.method === 'POST' && r.url.includes('/api/v1/audit/events')).length;
    console.log(`[e2e] Audit outbox HTTP POSTs: ${auditPostReqs} for ${auditSummary.totalEvents} recorded audit events (chain valid=${auditVerify.valid})`);
    assert.ok(auditPostReqs < 18, `Expected batched audit POSTs (<18), got ${auditPostReqs}`);
    const eventTypes = new Set(auditLogs.logs.map((l) => l.event_type));
    console.log('\n[e2e] Backend Audit Summary:', JSON.stringify(auditSummary, null, 2));

    const wsAudit = auditSummary.byDoctor.find((d) => d.username === 'ws:OP-GENMED-WS01');
    assert.ok(wsAudit, `Expected workstation audit summary row for ws:OP-GENMED-WS01, got ${JSON.stringify(auditSummary.byDoctor)}`);
    assert.equal(wsAudit.total_voice_removes, 4, `Expected exact 4 voice removes (not double-counted!), got ${wsAudit.total_voice_removes}`);

    for (const requiredEvt of [
      'DEVICE_ENROLL',
      'DEVICE_AUTH',
      'AUTH_LOGIN',
      'CATALOG_SYNC',
      'FORM_AUTOFILLED',
      'FORM_UNDONE',
    ]) {
      assert.ok(eventTypes.has(requiredEvt), `Missing required server audit event: ${requiredEvt}`);
    }
    assert.equal(auditSummary.serverFootprint.gpuRequired, false);
    assert.equal(auditSummary.serverFootprint.audioProcessingOnServer, false);

    // =========================================================================
    // TEST CASE 4: REAL navigator.mediaDevices.getUserMedia() + AudioWorkletNode
    // + 100% OFFLINE IN-BROWSER WASM VOICE COMMANDS (start -> pause -> resume ->
    //   restart -> stop -> auto-fill -> restart from STOPPED!)
    // =========================================================================
    console.log('\n--- Test Case 4: Real Chrome getUserMedia + AudioWorkletNode + Offline WASM Voice Commands ---');
    const micProfileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oosai-chrome-mic-profile-'));
    const micAudioViolations = [];
    const micExternalViolations = [];
    let micContext;
    try {
      micContext = await chromium.launchPersistentContext(micProfileDir, {
        executablePath: CHROME_PATH,
        headless: false,
        ignoreDefaultArgs: ['--disable-extensions'],
        args: [
          '--headless=new',
          '--enable-unsafe-extension-debugging',
          '--no-sandbox',
          '--disable-gpu',
          '--autoplay-policy=no-user-gesture-required',
          '--use-fake-ui-for-media-stream',
          '--use-fake-device-for-media-stream',
          `--use-file-for-fake-audio-capture=${micVoiceCommandsWav}%noloop`,
        ],
      });

      const micExtDir = path.join(micProfileDir, 'ext-managed');
      await buildTarget('chrome', resolveEmrMatchesConfig(), {
        outDir: micExtDir,
        quiet: true,
        preconfiguredPolicy: {
          serverUrl: backendInfo.url,
          enrollmentKey: 'ONEHEALTH-INTRANET-2026',
          workstationName: 'OP-MIC-WORKLET-WS02',
          whisperModel: 'Xenova/whisper-base.en',
          defaultMode: 'voice-typing',
        },
      });
      const micCdp = await micContext.browser().newBrowserCDPSession();
      await micCdp.send('Extensions.loadUnpacked', { path: micExtDir });

      micContext.on('request', (req) => {
        const u = req.url();
        if (u.startsWith('chrome-extension://') || u.startsWith('data:') || u.startsWith('blob:')) return;
        const ct = (req.headers()['content-type'] || '').toLowerCase();
        const postData = req.postData() || '';
        if (!u.startsWith('http://127.0.0.1:') && !u.startsWith('http://localhost:') && !u.startsWith('ws://172.17.')) {
          micExternalViolations.push(u);
        }
        if (ct.includes('audio/') || ct.includes('multipart/form-data') || postData.includes('pcmBase64')) {
          micAudioViolations.push({ url: u, ct });
        }
      });

      const micPage = micContext.pages()[0] || (await micContext.newPage());
      await openOneHealthPatientAssessment(micPage, sandboxInfo.url, pt1);

      // Workstation silently auto-enrolls from simulated managed policy (zero doctor login!)
      await micPage.waitForTimeout(800);

      // Warm up local WASM Whisper BEFORE opening the fake mic stream so every spoken command decodes fast!
      const warmRes = await callExtensionBridge(micPage, { action: 'warmupStt' }, 120000);
      assert.equal(warmRes.ok, true, 'Expected offline WASM Whisper warmup to succeed');

      // Enable hands-free offline WASM voice-command monitor (calls real getUserMedia + AudioWorkletNode!)
      const hfRes = await callExtensionBridge(micPage, { action: 'enableHandsFree' });
      assert.equal(hfRes.enabled, true, 'Expected hands-free offline monitor to start');
      assert.equal(
        hfRes.captureMode,
        'audio-worklet',
        `Expected real AudioWorkletNode capture mode, got "${hfRes.captureMode}"`
      );
      console.log(`[e2e] Real getUserMedia() active with captureMode=${hfRes.captureMode}`);

      // Poll until full spoken command timeline completes: start -> pause -> resume -> restart -> stop -> restart(from STOPPED)!
      const deadline = Date.now() + 60000;
      let micState = null;
      while (Date.now() < deadline) {
        micState = await callExtensionBridge(micPage, { action: 'getSessionState' });
        const cmds = (micState.spottedCommands || []).map((c) => c.command);
        const hasRestartFromStopped = (micState.spottedCommands || []).some(
          (c) => c.command === 'restart' && c.stateBefore === 'STOPPED'
        );
        if (cmds.includes('stop') && hasRestartFromStopped) {
          break;
        }
        await micPage.waitForTimeout(500);
      }

      const spottedSeq = (micState?.spottedCommands || []).map((c) => `${c.stateBefore}->${c.command}`);
      console.log('[e2e] Offline WASM Spotted Live Voice Commands:', spottedSeq);
      console.log(
        '[e2e] Live-Mic Post-Stop Transcript:',
        micState?.lastPipelineResult?.transcript,
        `(stt=${micState?.lastPipelineResult?.sttLatencyMs}ms, total=${micState?.lastPipelineResult?.totalLatencyMs}ms, progressiveReused=${micState?.lastPipelineResult?.progressiveSegmentsReused})`
      );

      const cmdNames = (micState?.spottedCommands || []).map((c) => c.command);
      assert.ok(cmdNames.includes('start'), `Expected offline spotter to detect START, got ${JSON.stringify(spottedSeq)}`);
      assert.ok(cmdNames.includes('pause'), `Expected offline spotter to detect PAUSE, got ${JSON.stringify(spottedSeq)}`);
      assert.ok(cmdNames.includes('resume'), `Expected offline spotter to detect RESUME, got ${JSON.stringify(spottedSeq)}`);
      assert.ok(cmdNames.includes('restart'), `Expected offline spotter to detect RESTART, got ${JSON.stringify(spottedSeq)}`);
      assert.ok(cmdNames.includes('remove'), `Expected offline spotter to detect REMOVE, got ${JSON.stringify(spottedSeq)}`);
      assert.ok(cmdNames.includes('stop'), `Expected offline spotter to detect STOP, got ${JSON.stringify(spottedSeq)}`);
      assert.ok(
        (micState?.spottedCommands || []).some((c) => c.command === 'restart' && c.stateBefore === 'STOPPED'),
        `Expected offline spotter to detect RESTART from STOPPED state, got ${JSON.stringify(spottedSeq)}`
      );

      // Verify real OneHealth DOM values filled from live AudioWorkletNode capture after RESTART + live REMOVE!
      const micDom = await micPage.evaluate(() => ({
        bp: document.querySelector('#VITALS input[ng-reflect-name="bp"], #VITALS input[formcontrolname="bp"]')?.value || '',
        pulse: document.querySelector('#VITALS input[ng-reflect-name="pulse"], #VITALS input[formcontrolname="pulse"]')?.value || '',
        allergies: Array.from(document.querySelectorAll('#ALLERGIES mat-chip-row')).map((e) => e.textContent.trim()),
      }));
      console.log('[e2e] Live-Mic Rendered OneHealth DOM:', micDom);
      assert.equal(micDom.bp, '122/78', `Expected BP 122/78 after live-mic RESTART (discarding 180/110), got "${micDom.bp}"`);
      assert.equal(micDom.pulse, '74', `Expected Pulse 74 (ignoring paused 150), got "${micDom.pulse}"`);
      assert.ok(micDom.allergies.some((a) => /penicillin/i.test(a)), `Expected Penicillin allergy chip, got ${JSON.stringify(micDom.allergies)}`);
      assert.ok(!micDom.allergies.some((a) => /aspirin/i.test(a)), `Expected Aspirin REMOVED by live offline voice command, got ${JSON.stringify(micDom.allergies)}`);

      await callExtensionBridge(micPage, { action: 'disableHandsFree' });
      assert.equal(micAudioViolations.length, 0, `Live-mic zero-audio violated: ${JSON.stringify(micAudioViolations)}`);
      assert.equal(micExternalViolations.length, 0, `Live-mic intranet-only violated: ${JSON.stringify(micExternalViolations)}`);
      assert.equal(sandbox.finalSubmissions.length, 0, 'Live-mic flow MUST NEVER auto-submit');
    } finally {
      if (micContext) await micContext.close();
      fs.rmSync(micProfileDir, { recursive: true, force: true });
    }

    // Verify in real Chrome that non-loopback intranet host NEVER exposes oosai:test-command bridge!
    const intranetGuardPage = await context.newPage();
    await intranetGuardPage.route('http://emr.hospital.local/**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: '<!doctype html><html><body><div class="section-wrapper" id="VITALS"><input formcontrolname="bp" /></div></body></html>',
      })
    );
    await intranetGuardPage.goto('http://emr.hospital.local/forms/patient-assessment', { waitUntil: 'domcontentloaded' });
    await intranetGuardPage.waitForSelector('#oosai-lite-overlay-root', { timeout: 10000 });
    let bridgeRejectedOnNonLoopback = false;
    try {
      await callExtensionBridge(intranetGuardPage, { action: 'getStatus' }, 1500);
    } catch (err) {
      bridgeRejectedOnNonLoopback = /timeout/i.test(err.message);
    }
    assert.equal(
      bridgeRejectedOnNonLoopback,
      true,
      'oosai:test-command bridge MUST be inert on non-loopback hospital intranet hosts!'
    );
    await intranetGuardPage.close();

    console.log('\n======================================================================');
    console.log('ALL E2E ASSERTIONS PASSED!');
    console.log(`- Real OneHealth Angular 19 OP Forms tested: 3 patients / 3 doctor templates (incl. HABITS, WOMEN_WELLNESS, REFFERED_TO_DOCTOR)`);
    console.log(`- Real In-Browser WASM Whisper STT + WASM VAD: 3 spoken WAV consultations + live getUserMedia AudioWorkletNode stream`);
    console.log(`- 100% Offline WASM Voice Commands verified: start -> pause -> resume -> restart -> stop -> restart(from STOPPED)`);
    console.log(`- Audio bytes sent to server: 0 (verified across ${networkLog.length} HTTP requests)`);
    console.log(`- External internet requests: 0 (100% intranet-only)`);
    console.log(`- Auto-submissions triggered: 0 (manual review enforced)`);
    console.log(`- Backend CPU-only RSS RAM: ${auditSummary.serverFootprint.rssMB} MB`);
    console.log('======================================================================');
  } finally {
    await context.close();
    await sandbox.close();
    await backend.close();
    fs.rmSync(userDataDir, { recursive: true, force: true });
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('\n[E2E FAILED]', err);
  process.exit(1);
});
