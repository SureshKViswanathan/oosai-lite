#!/usr/bin/env node
/**
 * Optional ~10-Minute Live Fake-Mic Soak E2E Test (`npm run test:e2e:soak`)
 * NOT part of default `npm test`.
 *
 * Drives a continuous ~10-minute (default OOSAI_SOAK_SECONDS=600) real Chrome getUserMedia()
 * + AudioWorkletNode + vad_dsp.wasm + multi-threaded WASM Whisper session against REAL
 * OneHealth Angular 19 OP forms, with periodic:
 *   - Pause -> ignored chatter -> Resume cycles
 *   - Mid-session Restart (discarding pre-restart decoy vitals & resetting buffers)
 *   - Live spoken Remove commands (pre-restart and post-restart)
 *   - Progressive background transcription + RecordedAudioTimeline raw PCM prefix compaction
 *
 * Asserts:
 *   - Strictly bounded extension PCM buffers (retainedPcmBytes << uncompacted 10-min PCM)
 *   - Active progressive compaction freeing minutes of raw PCM during recording
 *   - Bounded spotter/progressive queues and bounded Chrome JS heap & backend RSS
 *   - Progressive transcription keeps post-STOP latency low
 *   - Exact final OneHealth DOM auto-fill (with zero auto-submissions)
 *   - Strictly ZERO audio bytes sent to server and ZERO external internet requests
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

import { openDatabase } from '../../backend/src/db.js';
import { verifyAuditChain } from '../../backend/src/audit.js';
import { createOneHealthSandbox, TEST_PATIENTS } from '../../scripts/onehealth-sandbox.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const EXT_DIR = path.join(ROOT, 'extension', 'dist', 'chrome');
const CHROME_PATH = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const BACKEND_PORT = Number(process.env.OOSAI_SOAK_BACKEND_PORT || 8787);
const ONEHEALTH_PORT = Number(process.env.OOSAI_SOAK_EMR_PORT || 4200);
const TARGET_DURATION_SEC = Math.max(90, Number(process.env.OOSAI_SOAK_SECONDS || 600));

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
    '-r', '165',
    '-o', clipPath,
    '--file-format=WAVE',
    '--data-format=LEI16@16000',
    text,
  ]);
  return extractWavPcmData(fs.readFileSync(clipPath));
}

function buildSoakWav(tmpDir, targetSec) {
  const clips = {
    start: synthesizeClipPcm(tmpDir, 'cmd_start', 'Start recording.'),
    pause: synthesizeClipPcm(tmpDir, 'cmd_pause', 'Pause recording.'),
    resume: synthesizeClipPcm(tmpDir, 'cmd_resume', 'Resume recording.'),
    restart: synthesizeClipPcm(tmpDir, 'cmd_restart', 'Restart recording.'),
    stop: synthesizeClipPcm(tmpDir, 'cmd_stop', 'Stop recording.'),
    preVitals: synthesizeClipPcm(
      tmpDir,
      'pre_vitals',
      'Vitals: temperature 103.5, blood pressure 188 over 114, pulse 128.'
    ),
    pausedNoise: synthesizeClipPcm(tmpDir, 'paused_noise', 'Pulse 160. Allergies: Latex.'),
    preComplaint: synthesizeClipPcm(tmpDir, 'pre_complaint', 'Complaints: sneezing for 3 days.'),
    preRemove: synthesizeClipPcm(tmpDir, 'pre_remove', 'Remove sneezing.'),
    fillerA: synthesizeClipPcm(
      tmpDir,
      'filler_a',
      'Patient reports steady progress since yesterday morning and is tolerating oral intake comfortably.'
    ),
    fillerB: synthesizeClipPcm(
      tmpDir,
      'filler_b',
      'Follow up consultation notes reviewed carefully with patient and family members during outpatient evaluation.'
    ),
    postVitals: synthesizeClipPcm(
      tmpDir,
      'post_vitals',
      'Vitals: temperature 100.4, pulse 88, blood pressure 126 over 82, SpO2 98, height 170, weight 70.'
    ),
    postAllergies: synthesizeClipPcm(tmpDir, 'post_allergies', 'Allergies: Penicillin, Aspirin.'),
    removeAspirin: synthesizeClipPcm(tmpDir, 'rm_aspirin', 'Remove Aspirin.'),
    postComplaints: synthesizeClipPcm(
      tmpDir,
      'post_complaints',
      'Complaints: fever for 3 days, dry cough for 4 days, headache for 2 days.'
    ),
    removeHeadache: synthesizeClipPcm(tmpDir, 'rm_headache', 'Remove headache.'),
    postHabits: synthesizeClipPcm(
      tmpDir,
      'post_habits',
      'Habits: smoking regular current 5 cigarettes per day.'
    ),
    postInvestigations: synthesizeClipPcm(
      tmpDir,
      'post_investigations',
      'Investigations: CBC, chest x-ray, lipid profile.'
    ),
    removeLipid: synthesizeClipPcm(tmpDir, 'rm_lipid', 'Remove lipid profile.'),
    postDiagnosis: synthesizeClipPcm(tmpDir, 'post_diagnosis', 'Provisional diagnosis: viral fever.'),
    postMedications: synthesizeClipPcm(
      tmpDir,
      'post_medications',
      'Medications: tablet Dolo 650 mg twice daily after food for 5 days, tablet Azithromycin 500 mg once daily after food for 3 days, tablet Pantoprazole 40 mg once daily before food for 5 days.'
    ),
    removeAzithro: synthesizeClipPcm(tmpDir, 'rm_azithro', 'Remove Azithromycin.'),
    postAdvice: synthesizeClipPcm(tmpDir, 'post_advice', 'Patient advice: drink plenty of fluids, adequate rest.'),
    postReferral: synthesizeClipPcm(tmpDir, 'post_referral', 'Referred to doctor: Dr. David Thomas.'),
    postFollowUp: synthesizeClipPcm(tmpDir, 'post_followup', 'Follow up after 5 days.'),
  };

  const parts = [];
  let totalBytes = 0;
  const pushPcm = (buf) => {
    parts.push(buf);
    totalBytes += buf.length;
  };
  const pushSil = (sec) => pushPcm(silenceBytes(sec, 16000));
  const curSec = () => totalBytes / 32000;

  const pushPauseResumeCycle = () => {
    pushPcm(clips.pause);
    pushSil(2.0);
    pushPcm(clips.pausedNoise);
    pushSil(2.0);
    pushPcm(clips.resume);
    pushSil(2.0);
  };

  // Start recording
  pushSil(1.0);
  pushPcm(clips.start);
  pushSil(2.0);

  // Phase 1 (~30% of duration): pre-restart dictation + pause/resume + live remove -> Restart!
  const restartAtSec = Math.round(targetSec * 0.30);
  pushPcm(clips.preVitals);
  pushSil(2.0);
  pushPcm(clips.preComplaint);
  pushSil(2.0);
  pushPcm(clips.preRemove);
  pushSil(2.0);

  let preCycles = 0;
  let didPrePause = false;
  while (curSec() < restartAtSec - 14) {
    if (!didPrePause && curSec() >= restartAtSec * 0.5) {
      pushPauseResumeCycle();
      didPrePause = true;
      continue;
    }
    pushPcm(preCycles % 2 === 0 ? clips.fillerA : clips.fillerB);
    pushSil(2.0);
    preCycles++;
  }
  if (!didPrePause) {
    pushPauseResumeCycle();
    didPrePause = true;
  }

  // Mid-session Restart — discards all pre-restart decoy vitals & resets buffers cleanly!
  pushPcm(clips.restart);
  pushSil(2.2);

  // Phase 2 (~70% of duration): long progressive consultation + periodic pause/resume + full clinical orders + live removes -> Stop!
  pushPcm(clips.postVitals);
  pushSil(2.0);

  // Leave ~65s at the end for the structured clinical sections + 4 live removes + Stop
  const finalOrdersStartSec = targetSec - 68;
  const pauseMark1 = restartAtSec + Math.round((finalOrdersStartSec - restartAtSec) * 0.35);
  const pauseMark2 = restartAtSec + Math.round((finalOrdersStartSec - restartAtSec) * 0.72);
  let didPostPause1 = false;
  let didPostPause2 = false;
  let postFillerIdx = 0;

  while (curSec() < finalOrdersStartSec) {
    if (!didPostPause1 && curSec() >= pauseMark1) {
      pushPauseResumeCycle();
      didPostPause1 = true;
      continue;
    }
    if (!didPostPause2 && curSec() >= pauseMark2) {
      pushPauseResumeCycle();
      didPostPause2 = true;
      continue;
    }
    pushPcm(postFillerIdx % 2 === 0 ? clips.fillerA : clips.fillerB);
    pushSil(2.0);
    postFillerIdx++;
  }
  if (!didPostPause1) {
    pushPauseResumeCycle();
    didPostPause1 = true;
  }
  if (!didPostPause2) {
    pushPcm(clips.fillerA);
    pushSil(2.0);
    pushPauseResumeCycle();
    didPostPause2 = true;
  }

  // Structured clinical orders + 4 live remove commands
  pushPcm(clips.postAllergies);
  pushSil(2.0);
  pushPcm(clips.removeAspirin);
  pushSil(2.0);

  pushPcm(clips.postComplaints);
  pushSil(2.0);
  pushPcm(clips.removeHeadache);
  pushSil(2.0);

  pushPcm(clips.postHabits);
  pushSil(2.0);

  pushPcm(clips.postInvestigations);
  pushSil(2.0);
  pushPcm(clips.removeLipid);
  pushSil(2.0);

  pushPcm(clips.postDiagnosis);
  pushSil(2.0);

  pushPcm(clips.postMedications);
  pushSil(2.0);
  pushPcm(clips.removeAzithro);
  pushSil(2.0);

  pushPcm(clips.postAdvice);
  pushSil(2.0);
  pushPcm(clips.postReferral);
  pushSil(2.0);
  pushPcm(clips.postFollowUp);
  pushSil(2.4);

  // Final Stop recording!
  pushPcm(clips.stop);
  pushSil(5.0);

  const wavPath = path.join(tmpDir, 'soak_10min_mic.wav');
  const wavBuf = buildMono16kWav(Buffer.concat(parts), 16000);
  fs.writeFileSync(wavPath, wavBuf);
  const durationSec = +((wavBuf.length - 44) / 32000).toFixed(1);
  return { wavPath, durationSec, wavSizeMB: +(wavBuf.length / 1024 / 1024).toFixed(2) };
}

async function callExtensionBridge(page, payload, timeoutMs = 120000) {
  return page.evaluate(({ payload, timeoutMs }) => {
    return new Promise((resolve, reject) => {
      const requestId = `soak-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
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

async function startIsolatedBackendProcess({ port, dbPath, modelsDir }) {
  const child = spawn(process.execPath, [path.join(ROOT, 'backend', 'src', 'server.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      OOSAI_HOST: '127.0.0.1',
      OOSAI_PORT: String(port),
      OOSAI_DB_PATH: dbPath,
      OOSAI_MODELS_DIR: modelsDir,
      OOSAI_SEED_DEMO: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stderrBuf = '';
  child.stderr.on('data', (d) => {
    stderrBuf += d.toString('utf8');
  });

  const url = `http://127.0.0.1:${port}`;
  const startDeadline = Date.now() + 15000;
  while (Date.now() < startDeadline) {
    if (child.exitCode !== null) {
      throw new Error(`Isolated backend exited early (${child.exitCode}): ${stderrBuf.trim()}`);
    }
    try {
      const res = await fetch(`${url}/api/v1/health`);
      if (res.ok) {
        return {
          url,
          port,
          async getRssMB() {
            const r = await fetch(`${url}/api/v1/health`);
            const j = await r.json();
            return Number(j.rssMB || 0);
          },
          async close() {
            if (child.exitCode !== null) return;
            await new Promise((resolve) => {
              const t = setTimeout(() => {
                try {
                  child.kill('SIGKILL');
                } catch {}
                resolve();
              }, 3000);
              child.once('exit', () => {
                clearTimeout(t);
                resolve();
              });
              try {
                child.kill('SIGTERM');
              } catch {
                clearTimeout(t);
                resolve();
              }
            });
          },
        };
      }
    } catch {
      // retry until server listens
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  try {
    child.kill('SIGKILL');
  } catch {}
  throw new Error(`Isolated backend failed to start on ${url} within 15s: ${stderrBuf.trim()}`);
}

async function main() {
  console.log(`=== OOSAI-Lite ~${Math.round(TARGET_DURATION_SEC / 60)}-Minute Live Fake-Mic Soak E2E Test ===`);
  if (!fs.existsSync(path.join(EXT_DIR, 'manifest.json'))) {
    throw new Error(`Extension bundle not found at ${EXT_DIR}. Run "npm run build" first.`);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oosai-soak-'));
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oosai-soak-chrome-'));

  console.log(`[soak] Synthesizing ${TARGET_DURATION_SEC}s spoken fake-mic consultation WAV...`);
  const wavInfo = buildSoakWav(tmpDir, TARGET_DURATION_SEC);
  console.log(`[soak] Built ${wavInfo.wavPath} (${wavInfo.durationSec}s, ${wavInfo.wavSizeMB} MB)`);

  const dbPath = path.join(tmpDir, 'soak.sqlite');
  const backend = await startIsolatedBackendProcess({
    port: BACKEND_PORT,
    dbPath,
    modelsDir: path.join(ROOT, 'backend', 'data', 'models'),
  });
  const backendInfo = { url: backend.url, port: backend.port };
  const sandbox = createOneHealthSandbox(ONEHEALTH_PORT);
  const sandboxInfo = await sandbox.start();

  const audioViolations = [];
  const externalViolations = [];
  let totalHttpRequests = 0;
  let context = null;

  try {
    context = await chromium.launchPersistentContext(profileDir, {
      executablePath: CHROME_PATH,
      headless: false,
      ignoreDefaultArgs: ['--disable-extensions'],
      args: [
        '--headless=new',
        '--enable-unsafe-extension-debugging',
        '--no-sandbox',
        '--disable-gpu',
        '--enable-precise-memory-info',
        '--autoplay-policy=no-user-gesture-required',
        '--use-fake-ui-for-media-stream',
        '--use-fake-device-for-media-stream',
        `--use-file-for-fake-audio-capture=${wavInfo.wavPath}%noloop`,
      ],
    });

    const cdp = await context.browser().newBrowserCDPSession();
    await cdp.send('Extensions.loadUnpacked', { path: EXT_DIR });

    context.on('request', (req) => {
      const u = req.url();
      if (u.startsWith('chrome-extension://') || u.startsWith('data:') || u.startsWith('blob:')) return;
      totalHttpRequests++;
      const ct = (req.headers()['content-type'] || '').toLowerCase();
      const postData = req.postData() || '';
      if (!u.startsWith('http://127.0.0.1:') && !u.startsWith('http://localhost:') && !u.startsWith('ws://172.17.')) {
        externalViolations.push(u);
      }
      if (ct.includes('audio/') || ct.includes('multipart/form-data') || postData.includes('pcmBase64') || postData.includes('audioBase64')) {
        audioViolations.push({ url: u, ct });
      }
    });

    const page = context.pages()[0] || (await context.newPage());
    const pt1 = TEST_PATIENTS[0];
    await openOneHealthPatientAssessment(page, sandboxInfo.url, pt1);

    const enrollRes = await callExtensionBridge(page, {
      action: 'enrollWorkstation',
      payload: {
        backendUrl: backendInfo.url,
        workstationName: 'OP-SOAK-WS01',
        enrollmentKey: 'ONEHEALTH-INTRANET-2026',
      },
    });
    assert.equal(enrollRes.ok, true);

    const warmRes = await callExtensionBridge(page, { action: 'warmupStt' }, 120000);
    assert.equal(warmRes.ok, true);
    console.log(`[soak] WASM Whisper warmed up (threads=${warmRes.sttThreads}, coi=${warmRes.crossOriginIsolated})`);

    const startRssMB = await backend.getRssMB();
    const tSessionStart = Date.now();
    const hfRes = await callExtensionBridge(page, { action: 'enableHandsFree' });
    assert.equal(hfRes.enabled, true);
    assert.equal(hfRes.captureMode, 'audio-worklet');
    console.log(`[soak] Live AudioWorkletNode fake-mic session started (target ~${wavInfo.durationSec}s)...`);

    let peakRetainedPcmBytes = 0;
    let maxCompactedSamples = 0;
    let maxRecordedSamples = 0;
    let maxSpotterQueueLen = 0;
    let maxProgressiveQueueLen = 0;
    let minJsHeapMB = Infinity;
    let peakJsHeapMB = 0;
    let endJsHeapMB = 0;
    let minOffHeapMB = Infinity;
    let peakOffHeapMB = 0;
    let endOffHeapMB = 0;
    let sawRestart = false;
    let lastLogAt = 0;
    let finalState = null;

    const deadline = Date.now() + (wavInfo.durationSec + 90) * 1000;
    while (Date.now() < deadline) {
      const st = await callExtensionBridge(page, { action: 'getSessionState' });
      const retainedBytes = Number(st.retainedPcmBytes || 0);
      const compactedSamples = Number(st.compactedPcmSamples || 0);
      const recordedSamples = Number(st.recordedSamples || 0);

      if (retainedBytes > peakRetainedPcmBytes) peakRetainedPcmBytes = retainedBytes;
      if (compactedSamples > maxCompactedSamples) maxCompactedSamples = compactedSamples;
      if (recordedSamples > maxRecordedSamples) maxRecordedSamples = recordedSamples;
      if ((st.spotterQueueLen || 0) > maxSpotterQueueLen) maxSpotterQueueLen = st.spotterQueueLen;
      if ((st.progressiveQueueLen || 0) > maxProgressiveQueueLen) maxProgressiveQueueLen = st.progressiveQueueLen;
      if (typeof st.jsHeapUsedMB === 'number' && st.jsHeapUsedMB > 0) {
        if (st.jsHeapUsedMB < minJsHeapMB) minJsHeapMB = st.jsHeapUsedMB;
        if (st.jsHeapUsedMB > peakJsHeapMB) peakJsHeapMB = st.jsHeapUsedMB;
        endJsHeapMB = st.jsHeapUsedMB;
      }
      if (typeof st.offscreenJsHeapUsedMB === 'number' && st.offscreenJsHeapUsedMB > 0) {
        if (st.offscreenJsHeapUsedMB < minOffHeapMB) minOffHeapMB = st.offscreenJsHeapUsedMB;
        if (st.offscreenJsHeapUsedMB > peakOffHeapMB) peakOffHeapMB = st.offscreenJsHeapUsedMB;
        endOffHeapMB = st.offscreenJsHeapUsedMB;
      }

      const cmds = (st.spottedCommands || []).map((c) => c.command);
      if (cmds.includes('restart')) sawRestart = true;

      const elapsedSec = Math.round((Date.now() - tSessionStart) / 1000);
      if (elapsedSec - lastLogAt >= 45) {
        lastLogAt = elapsedSec;
        const backendRssMB = await backend.getRssMB();
        console.log(
          `[soak t=${elapsedSec}s/${Math.round(wavInfo.durationSec)}s] state=${st.state}, ` +
          `recorded=${(recordedSamples / 16000).toFixed(1)}s, retainedPCM=${(retainedBytes / 1024 / 1024).toFixed(2)}MB, ` +
          `compacted=${(compactedSamples / 16000).toFixed(1)}s, progDone=${st.progressiveCompletedCount}, ` +
          `queues=(${st.spotterQueueLen},${st.progressiveQueueLen}), jsHeap=${st.jsHeapUsedMB ?? 'n/a'}MB, backendRSS=${backendRssMB}MB, cmds=${cmds.length}`
        );
      }

      if (st.state === 'STOPPED' && st.lastPipelineResult?.ok) {
        finalState = st;
        break;
      }
      await page.waitForTimeout(3000);
    }

    assert.ok(finalState, `Soak session did not complete STOP & fill within ${wavInfo.durationSec + 90}s`);
    await callExtensionBridge(page, { action: 'disableHandsFree' });
    await callExtensionBridge(page, { action: 'flushAudit' });

    const elapsedTotalSec = +((Date.now() - tSessionStart) / 1000).toFixed(1);
    const endRssMB = await backend.getRssMB();
    const pipe = finalState.lastPipelineResult;
    const cmds = (finalState.spottedCommands || []).map((c) => c.command);

    // Inspect REAL rendered OneHealth Angular DOM values!
    const dom = await page.evaluate(() => {
      const vitalVal = (key) =>
        document.querySelector(`#VITALS input[ng-reflect-name="${key}"], #VITALS input[formcontrolname="${key}"]`)?.value || '';
      return {
        temperature: vitalVal('temperature'),
        pulse: vitalVal('pulse'),
        bp: vitalVal('bp'),
        spO2: vitalVal('spO2'),
        height: vitalVal('height'),
        weight: vitalVal('weight'),
        allergies: Array.from(document.querySelectorAll('#ALLERGIES mat-chip-row')).map((e) => e.textContent.trim()),
        complaints: Array.from(document.querySelectorAll('#COMPLAINTS tbody tr')).map((tr) => tr.cells[0]?.textContent?.trim()),
        habits: Array.from(document.querySelectorAll('#HABITS .condition-inputs')).map((row) => row.querySelector('span')?.textContent?.trim() || ''),
        investigations: Array.from(document.querySelectorAll('#INVESTIGATIONS tbody tr')).map((tr) => tr.cells[0]?.textContent?.trim()),
        diagnoses: Array.from(document.querySelectorAll('#DIAGNOSIS .card p')).map((e) => e.textContent.trim()),
        medications: Array.from(document.querySelectorAll('#MEDICATION tbody tr')).map((tr) => tr.textContent.replace(/\s+/g, ' ').trim()),
        advice: Array.from(document.querySelectorAll('#ADVICE mat-chip-row')).map((e) => e.textContent.trim()),
        referredToDoctor: Array.from(document.querySelectorAll('#REFFERED_TO_DOCTOR mat-chip-row')).map((e) => e.textContent.trim()),
        followUpDays: document.querySelector('app-smart-date-picker input')?.value || '',
      };
    });

    const peakRetainedMB = +(peakRetainedPcmBytes / 1024 / 1024).toFixed(2);
    const compactedSec = +(maxCompactedSamples / 16000).toFixed(1);
    const peakRecordedSec = +(maxRecordedSamples / 16000).toFixed(1);
    const auditDb = openDatabase(dbPath, { seedDemoUsers: false });
    let chainVerify;
    try {
      chainVerify = verifyAuditChain(auditDb);
    } finally {
      auditDb.close();
    }

    console.log('\n==================== SOAK TEST MEASUREMENTS ====================');
    console.log(`  WAV Duration             : ${wavInfo.durationSec}s (${(wavInfo.durationSec / 60).toFixed(2)} min)`);
    console.log(`  Wall-Clock Elapsed       : ${elapsedTotalSec}s`);
    console.log(`  Spotted Commands (${cmds.length})    : ${cmds.join(', ')}`);
    console.log(`  Peak Recorded Timeline   : ${peakRecordedSec}s (uncompacted raw PCM would be ${(peakRecordedSec * 64 / 1024).toFixed(2)} MB)`);
    console.log(`  Peak Retained PCM RAM    : ${peakRetainedMB} MB (BOUNDED via progressive compaction)`);
    console.log(`  Compacted PCM Freed      : ${compactedSec}s (${(compactedSec * 64 / 1024).toFixed(2)} MB freed)`);
    console.log(`  Max Queues (spot, prog)  : (${maxSpotterQueueLen}, ${maxProgressiveQueueLen})`);
    console.log(`  Progressive Segs Reused  : ${pipe.progressiveSegmentsReused}`);
    console.log(`  Post-STOP STT Latency    : ${pipe.sttLatencyMs} ms`);
    console.log(`  Post-STOP Total Latency  : ${pipe.totalLatencyMs} ms`);
    console.log(`  Page JS Heap (min/pk/end): ${minJsHeapMB === Infinity ? 'n/a' : minJsHeapMB} / ${peakJsHeapMB} / ${endJsHeapMB} MB`);
    console.log(`  Offscreen Heap (min/pk/e): ${minOffHeapMB === Infinity ? 'n/a' : minOffHeapMB} / ${peakOffHeapMB} / ${endOffHeapMB} MB`);
    console.log(`  Backend RSS (start/end)  : ${startRssMB} / ${endRssMB} MB`);
    console.log(`  Total HTTP Requests      : ${totalHttpRequests} (audio violations: ${audioViolations.length}, external: ${externalViolations.length})`);
    console.log(`  Auto-Submissions         : ${sandbox.finalSubmissions.length}`);
    console.log(`  Audit Chain Integrity    : valid=${chainVerify.valid} (${chainVerify.checkedCount} rows)`);
    console.log('  Final Rendered DOM       :', JSON.stringify(dom));
    console.log('================================================================\n');

    // Assertions
    const pauseCount = cmds.filter((c) => c === 'pause').length;
    const resumeCount = cmds.filter((c) => c === 'resume').length;
    assert.ok(cmds.includes('start'), 'Expected START command spotted');
    assert.ok(pauseCount >= 3, `Expected all 3 PAUSE commands spotted across 10-min session (incl. past 5-min MV3 SW boundary), got ${pauseCount}`);
    assert.ok(resumeCount >= 3, `Expected all 3 RESUME commands spotted across 10-min session, got ${resumeCount}`);
    assert.ok(sawRestart && cmds.includes('restart'), 'Expected RESTART command spotted');
    assert.ok(cmds.includes('remove'), 'Expected REMOVE command(s) spotted');
    assert.ok(cmds.includes('stop'), 'Expected STOP command spotted');

    // Bounded extension PCM buffer & active compaction
    assert.ok(peakRetainedMB < 8.0, `Expected bounded retained PCM < 8 MB over long session, got ${peakRetainedMB} MB`);
    const minCompactedExpected = TARGET_DURATION_SEC >= 300 ? 150 : 20;
    assert.ok(
      compactedSec >= minCompactedExpected,
      `Expected >= ${minCompactedExpected}s of PCM compacted during soak, got ${compactedSec}s`
    );
    assert.ok(maxSpotterQueueLen <= 4, `Spotter queue exceeded cap: ${maxSpotterQueueLen}`);
    assert.ok(maxProgressiveQueueLen <= 6, `Progressive queue exceeded cap: ${maxProgressiveQueueLen}`);

    // Progressive transcription kept post-STOP latency low!
    const minProgSegs = TARGET_DURATION_SEC >= 300 ? 15 : 3;
    assert.ok(
      pipe.progressiveSegmentsReused >= minProgSegs,
      `Expected >= ${minProgSegs} progressive segments reused on STOP, got ${pipe.progressiveSegmentsReused}`
    );
    assert.ok(
      pipe.sttLatencyMs < 15000,
      `Expected low post-STOP STT latency (<15s) thanks to progressive transcription, got ${pipe.sttLatencyMs}ms`
    );

    // Memory bounds (page heap stays bounded; offscreen WASM heap returns cleanly after GC with zero leak)
    if (peakJsHeapMB > 0) {
      assert.ok(peakJsHeapMB < 512, `Expected bounded Chrome page JS heap < 512 MB, got ${peakJsHeapMB} MB`);
    }
    if (endOffHeapMB > 0) {
      assert.ok(
        endOffHeapMB < 512,
        `Expected offscreen WASM JS heap to return < 512 MB at session end (no memory leak), got ${endOffHeapMB} MB`
      );
    }
    assert.ok(endRssMB < 250, `Expected thin CPU backend RSS < 250 MB, got ${endRssMB} MB`);

    // Final OneHealth DOM accuracy (pre-restart 188/114 & paused Latex discarded; 4 removes applied!)
    assert.equal(dom.bp, '126/82', `Expected post-restart BP 126/82, got "${dom.bp}"`);
    assert.equal(dom.pulse, '88', `Expected post-restart Pulse 88 (ignoring paused 160), got "${dom.pulse}"`);
    assert.equal(dom.spO2, '98');
    assert.ok(dom.allergies.some((a) => /penicillin/i.test(a)), `Expected Penicillin allergy, got ${JSON.stringify(dom.allergies)}`);
    assert.ok(!dom.allergies.some((a) => /aspirin/i.test(a)), `Aspirin must be removed, got ${JSON.stringify(dom.allergies)}`);
    assert.ok(!dom.allergies.some((a) => /latex/i.test(a)), `Paused Latex must be ignored, got ${JSON.stringify(dom.allergies)}`);
    assert.ok(dom.complaints.some((c) => /fever/i.test(c)), `Expected Fever complaint, got ${JSON.stringify(dom.complaints)}`);
    assert.ok(!dom.complaints.some((c) => /headache/i.test(c)), `Headache must be removed, got ${JSON.stringify(dom.complaints)}`);
    assert.ok(dom.habits.some((h) => /smoking/i.test(h)), `Expected Smoking habit, got ${JSON.stringify(dom.habits)}`);
    assert.ok(dom.investigations.some((i) => /complete blood count/i.test(i)), `Expected CBC, got ${JSON.stringify(dom.investigations)}`);
    assert.ok(!dom.investigations.some((i) => /lipid/i.test(i)), `Lipid profile must be removed, got ${JSON.stringify(dom.investigations)}`);
    assert.ok(dom.diagnoses.some((d) => /viral fever/i.test(d) && /B34\.9/.test(d)), `Expected Viral Fever | B34.9, got ${JSON.stringify(dom.diagnoses)}`);
    assert.ok(dom.medications.some((m) => /Dolo 650mg Tablet/i.test(m)), `Expected Dolo 650mg, got ${JSON.stringify(dom.medications)}`);
    assert.ok(dom.medications.some((m) => /Pantoprazole 40mg Tablet/i.test(m)), `Expected Pantoprazole 40mg, got ${JSON.stringify(dom.medications)}`);
    assert.ok(!dom.medications.some((m) => /Azithromycin/i.test(m)), `Azithromycin must be removed, got ${JSON.stringify(dom.medications)}`);
    assert.ok(dom.advice.some((a) => /fluids/i.test(a)), `Expected fluids advice, got ${JSON.stringify(dom.advice)}`);
    assert.ok(dom.referredToDoctor.some((d) => /david\s+thomas/i.test(d)), `Expected Dr. David Thomas, got ${JSON.stringify(dom.referredToDoctor)}`);
    assert.equal(dom.followUpDays, '5d');

    // Zero audio, zero external, zero auto-submit, valid audit chain
    assert.equal(audioViolations.length, 0, `Zero-audio violated: ${JSON.stringify(audioViolations)}`);
    assert.equal(externalViolations.length, 0, `Intranet-only violated: ${JSON.stringify(externalViolations)}`);
    assert.equal(sandbox.finalSubmissions.length, 0, 'Soak session MUST NEVER auto-submit');
    assert.equal(chainVerify.valid, true, 'Audit hash chain must remain valid');

    console.log('[soak] ALL SOAK E2E ASSERTIONS PASSED!');
  } finally {
    if (context) await context.close().catch(() => {});
    await sandbox.close().catch(() => {});
    await backend.close().catch(() => {});
    fs.rmSync(profileDir, { recursive: true, force: true });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('\n[SOAK E2E FAILED]', err);
  process.exit(1);
});
