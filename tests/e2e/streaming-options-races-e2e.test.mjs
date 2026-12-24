#!/usr/bin/env node
/**
 * Real-Chrome MV3 E2E Verification:
 *  - Interactive Options UI live switching across streaming-cpu, streaming-hybrid, lite (streaming OFF),
 *    and tight 350 MB budget clamping + OPFS auto-eviction & no-reload non-model prefs saves
 *  - Real Chrome DOM race conditions in contentMain.js (_applyStreamPartial / _applyStreamUtteranceFinal /
 *    _applyStreamUtterancePolish) across <textarea>, <input>, <div contenteditable="true">, and Dictation Panel
 *  - Zero audio bytes transmitted and zero external internet requests
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

import { createBackendServer } from '../../backend/src/server.js';
import { createUniversalTestSite } from './universal-test-site.mjs';
import { buildTarget, resolveEmrMatchesConfig } from '../../scripts/build-extension.mjs';
import { DEFAULT_STREAMING_MODEL_ID } from '../../shared/modelCatalog.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const CHROME_PATH = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const BACKEND_PORT = 8794;

async function sendTestCmd(page, detail) {
  return page.evaluate((payload) => {
    return new Promise((resolve, reject) => {
      const requestId = `req-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const timer = setTimeout(() => {
        window.removeEventListener('oosai:test-result', onRes);
        reject(new Error(`oosai:test-command timed out for action=${payload?.action}`));
      }, 15_000);
      const onRes = (ev) => {
        if (ev?.detail?.requestId !== requestId) return;
        clearTimeout(timer);
        window.removeEventListener('oosai:test-result', onRes);
        if (ev.detail.ok) resolve(ev.detail.result);
        else reject(new Error(ev.detail.error || 'test-command failed'));
      };
      window.addEventListener('oosai:test-result', onRes);
      window.dispatchEvent(new CustomEvent('oosai:test-command', { detail: { requestId, ...payload } }));
    });
  }, detail);
}

async function waitForMsg(page, selector, pattern, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const txt = await page.evaluate((sel) => document.querySelector(sel)?.textContent?.trim() || '', selector);
    if (pattern.test(txt)) return txt;
    await page.waitForTimeout(250);
  }
  const last = await page.evaluate((sel) => document.querySelector(sel)?.textContent?.trim() || '', selector);
  throw new Error(`Timed out waiting for ${selector} to match ${pattern}; last="${last}"`);
}

async function main() {
  console.log('=== OOSAI-Lite Streaming Options UI Switching & DOM Race-Condition Chrome E2E ===');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oosai-stream-races-e2e-'));

  const dbPath = path.join(tmpDir, 'stream-races.sqlite');
  const backend = createBackendServer({
    host: '127.0.0.1',
    port: BACKEND_PORT,
    dbPath,
    modelsDir: path.join(ROOT, 'backend', 'data', 'models'),
    seedDemoUsers: false,
  });
  const backendInfo = await backend.start();
  const testSite = createUniversalTestSite({ host: '127.0.0.1', port: 0 });
  const siteInfo = await testSite.start();
  const controlsUrl = `http://127.0.0.1:${siteInfo.port}/controls`;

  const extDir = path.join(tmpDir, 'ext-chrome');
  const emrConfig = resolveEmrMatchesConfig({});
  await buildTarget('chrome', emrConfig, {
    outDir: extDir,
    quiet: true,
    preconfiguredPolicy: {
      serverUrl: backendInfo.url,
      enrollmentKey: 'ONEHEALTH-INTRANET-2026',
      workstationName: 'STREAM-RACES-WS01',
      modelProfile: 'auto',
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
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
    ],
  });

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
    if (ct.startsWith('audio/') || ct.includes('multipart/form-data') || post.includes('pcmBase64')) {
      audioViolations.push({ url: u, ct });
    }
  });

  try {
    const browserCdp = await context.browser().newBrowserCDPSession();
    const loaded = await browserCdp.send('Extensions.loadUnpacked', { path: extDir });
    const extId = loaded.id;
    assert.ok(extId, 'Extension must load via CDP');
    await new Promise((r) => setTimeout(r, 900));

    // =========================================================================
    // PART A: Interactive Options UI Switching, Checkbox Sync, OPFS Eviction & Budget Clamp
    // =========================================================================
    const optPage = await context.newPage();
    await optPage.goto(`chrome-extension://${extId}/options/options.html`, { waitUntil: 'domcontentloaded' });
    await optPage.waitForTimeout(700);

    // 1. Verify tight 350 MB budget hint on standard-cpu cleanly notes auto-disable of Zipformer (NOT red error!)
    await optPage.selectOption('#modelProfile', 'standard-cpu');
    await optPage.fill('#maxClientModelBudgetMB', '350');
    await optPage.dispatchEvent('#maxClientModelBudgetMB', 'input');
    const tightHint = await optPage.evaluate(() => ({
      text: document.getElementById('projectedBudgetHint')?.textContent?.trim() || '',
      color: document.getElementById('projectedBudgetHint')?.style.color || '',
    }));
    console.log('[e2e-stream] Tight 350 MB standard-cpu hint:', tightHint);
    assert.match(tightHint.text, /auto-disabled under 350 MB/i);
    assert.equal(tightHint.color, '', 'Tight 350 MB budget should not show red over-budget error');

    // Restore 1000 MB budget & switch to streaming-hybrid first
    await optPage.fill('#maxClientModelBudgetMB', '1000');
    await optPage.selectOption('#modelProfile', 'streaming-hybrid');
    const hybridBoxes = await optPage.evaluate(() => ({
      streamChecked: document.getElementById('enableLiveStreaming').checked,
      streamDisabled: document.getElementById('enableLiveStreaming').disabled,
      polishDisabled: document.getElementById('enableWhisperPolishOnPause').disabled,
    }));
    assert.equal(hybridBoxes.streamChecked, true);
    assert.equal(hybridBoxes.streamDisabled, true, 'streaming-hybrid must keep live streaming checked & locked');
    assert.equal(hybridBoxes.polishDisabled, false, 'streaming-hybrid must allow toggling Whisper polish');

    await optPage.click('#btnSavePrefs');
    const hybridMsg = await waitForMsg(optPage, '#prefsMsg', /Loaded locally:/i, 60_000);
    const hybridBadge = await optPage.textContent('#loadedModelBadge');
    const hybridCache = await optPage.evaluate(async () =>
      new Promise((r) => chrome.runtime.sendMessage({ type: 'GET_MODEL_CACHE_STATUS' }, r))
    );
    console.log('[e2e-stream] streaming-hybrid:', { hybridMsg, hybridBadge, models: hybridCache?.models?.map((m) => m.modelId) });
    assert.match(hybridBadge || '', /Live Stream \+ Whisper Base/i);
    assert.ok(hybridCache.models.some((m) => m.modelId === DEFAULT_STREAMING_MODEL_ID));
    assert.ok(hybridCache.models.some((m) => m.modelId === 'Xenova/whisper-base.en'));

    // Verify Popup displays "Live Stream + Whisper Base (local • Loaded)"
    const popupPage = await context.newPage();
    await popupPage.goto(`chrome-extension://${extId}/popup/popup.html`, { waitUntil: 'domcontentloaded' });
    await popupPage.waitForTimeout(500);
    const popupMetaHybrid = await popupPage.textContent('#modelMeta');
    console.log('[e2e-stream] Popup meta (streaming-hybrid):', popupMetaHybrid);
    assert.match(popupMetaHybrid || '', /Live Stream \+ Whisper Base \(local • Loaded\)/i);
    await popupPage.close();

    // Verify changing non-model preference (micProfile -> headset) saves WITHOUT triggering full model reload!
    await optPage.selectOption('#micProfile', 'headset');
    await optPage.click('#btnSavePrefs');
    const nonModelMsg = await waitForMsg(optPage, '#prefsMsg', /Preferences saved\./i, 10_000);
    console.log('[e2e-stream] Non-model prefs save in streaming-hybrid:', nonModelMsg);
    assert.match(nonModelMsg, /Preferences saved\./i);

    // 2. Switch to streaming-cpu -> Whisper Base MUST be evicted from OPFS & Whisper-tiny must NOT be pinned!
    await optPage.selectOption('#modelProfile', 'streaming-cpu');
    const cpuBoxes = await optPage.evaluate(() => ({
      streamChecked: document.getElementById('enableLiveStreaming').checked,
      streamDisabled: document.getElementById('enableLiveStreaming').disabled,
      polishChecked: document.getElementById('enableWhisperPolishOnPause').checked,
      polishDisabled: document.getElementById('enableWhisperPolishOnPause').disabled,
    }));
    assert.equal(cpuBoxes.streamChecked, true);
    assert.equal(cpuBoxes.streamDisabled, true);
    assert.equal(cpuBoxes.polishChecked, false);
    assert.equal(cpuBoxes.polishDisabled, true);

    await optPage.click('#btnSavePrefs');
    const cpuMsg = await waitForMsg(optPage, '#prefsMsg', /Loaded locally:/i, 60_000);
    const cpuBadge = await optPage.textContent('#loadedModelBadge');
    const cpuCache = await optPage.evaluate(async () =>
      new Promise((r) => chrome.runtime.sendMessage({ type: 'GET_MODEL_CACHE_STATUS' }, r))
    );
    console.log('[e2e-stream] streaming-cpu:', { cpuMsg, cpuBadge, models: cpuCache?.models?.map((m) => m.modelId) });
    assert.match(cpuBadge || '', /Sherpa Zipformer Live \(CPU WASM\)/i);
    assert.ok(cpuCache.models.some((m) => m.modelId === DEFAULT_STREAMING_MODEL_ID));
    assert.ok(
      !cpuCache.models.some((m) => m.modelId === 'Xenova/whisper-base.en'),
      'Switching to streaming-cpu MUST evict inactive Whisper Base from OPFS'
    );
    assert.ok(
      !cpuCache.models.some((m) => m.modelId === 'Xenova/whisper-tiny.en'),
      'streaming-cpu must NOT download or pin Whisper Tiny'
    );

    // Changing micProfile back to standard in streaming-cpu must ALSO save without reloading STT!
    await optPage.selectOption('#micProfile', 'standard');
    await optPage.click('#btnSavePrefs');
    const cpuPrefsSaveMsg = await waitForMsg(optPage, '#prefsMsg', /Preferences saved\./i, 10_000);
    assert.match(cpuPrefsSaveMsg, /Preferences saved\./i);

    // 3. Switch to lite with enableLiveStreaming: false -> Zipformer MUST be disposed & evicted from OPFS!
    await optPage.selectOption('#modelProfile', 'lite');
    await optPage.uncheck('#enableLiveStreaming');
    const litePolishDisabled = await optPage.isDisabled('#enableWhisperPolishOnPause');
    assert.equal(litePolishDisabled, true, 'Unchecking live streaming must disable Whisper polish checkbox');
    await optPage.click('#btnSavePrefs');
    const liteMsg = await waitForMsg(optPage, '#prefsMsg', /Loaded locally:/i, 60_000);
    const liteBadge = await optPage.textContent('#loadedModelBadge');
    const liteCache = await optPage.evaluate(async () =>
      new Promise((r) => chrome.runtime.sendMessage({ type: 'GET_MODEL_CACHE_STATUS' }, r))
    );
    console.log('[e2e-stream] lite (streaming OFF):', { liteMsg, liteBadge, models: liteCache?.models?.map((m) => m.modelId) });
    assert.ok(!/Live Stream/i.test(liteBadge || ''), `Expected no Live Stream prefix when disabled, got: ${liteBadge}`);
    assert.match(liteBadge || '', /Whisper Base/i);
    assert.ok(
      !liteCache.models.some((m) => m.modelId === DEFAULT_STREAMING_MODEL_ID),
      'Disabling live streaming MUST evict Zipformer from OPFS'
    );
    await optPage.close();

    // =========================================================================
    // PART B: Real Chrome DOM Streaming Race Conditions in contentMain.js
    // =========================================================================
    const page = await context.newPage();
    await page.goto(controlsUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#oosai-lite-overlay-root', { timeout: 10_000 });

    // Focus main textarea (#plain-textarea)
    const taSel = '#plain-textarea';
    const inpSel = '#plain-input';
    const ceSel = '#plain-ce';
    await page.fill(taSel, '');
    await page.click(taSel);

    // Case 1: Duplicate short phrases ("Normal." u1 + "Heart size normal. Normal." u2) -> u1 polish ONLY touches u1!
    await sendTestCmd(page, { action: 'micEvent', event: { kind: 'stream_utterance_final', utteranceId: 101, mode: 'voice-typing', rawText: 'NORMAL FULL STOP' } });
    await sendTestCmd(page, { action: 'micEvent', event: { kind: 'stream_utterance_final', utteranceId: 102, mode: 'voice-typing', rawText: 'HEART SIZE NORMAL FULL STOP NORMAL FULL STOP' } });
    assert.equal(await page.inputValue(taSel), 'Normal. Heart size normal. Normal.');
    await sendTestCmd(page, { action: 'micEvent', event: { kind: 'stream_utterance_polish', utteranceId: 101, mode: 'voice-typing', text: 'Normal lungs.' } });
    assert.equal(
      await page.inputValue(taSel),
      'Normal lungs. Heart size normal. Normal.',
      'u1 polish must replace ONLY u1 at its exact offset, never overwriting repeated "Normal." in u2'
    );

    // Case 2: Double-period guard (u1 "Bilateral lungs are clear" + u2 "Full stop" + u1 polish "Bilateral lungs are clear.")
    await page.fill(taSel, '');
    await page.click(taSel);
    await sendTestCmd(page, { action: 'micEvent', event: { kind: 'stream_utterance_final', utteranceId: 201, mode: 'voice-typing', rawText: 'BILATERAL LUNGS ARE CLEAR' } });
    await sendTestCmd(page, { action: 'micEvent', event: { kind: 'stream_utterance_final', utteranceId: 202, mode: 'voice-typing', rawText: 'FULL STOP' } });
    assert.equal(await page.inputValue(taSel), 'Bilateral lungs are clear.');
    await sendTestCmd(page, { action: 'micEvent', event: { kind: 'stream_utterance_polish', utteranceId: 201, mode: 'voice-typing', text: 'Bilateral lungs are clear.' } });
    assert.equal(await page.inputValue(taSel), 'Bilateral lungs are clear.', 'Must NEVER emit double period ".."');

    // Case 3: Focus-theft guard (u1 in textarea -> doctor clicks into #plain-input -> u1 polish skips without stealing focus!)
    await page.fill(taSel, '');
    await page.click(taSel);
    await sendTestCmd(page, { action: 'micEvent', event: { kind: 'stream_utterance_final', utteranceId: 301, mode: 'voice-typing', rawText: 'MILD WRONG DECOIL PACITY' } });
    await page.click(inpSel);
    await sendTestCmd(page, { action: 'micEvent', event: { kind: 'stream_utterance_polish', utteranceId: 301, mode: 'voice-typing', text: 'Mild wrong decoy opacity.' } });
    const activeIdAfterPolish = await page.evaluate(() => document.activeElement?.id || '');
    assert.equal(activeIdAfterPolish, 'plain-input', 'Background polish must NEVER steal focus from another field');
    assert.equal(await page.inputValue(taSel), 'Mild wrong decoil pacity');

    // Case 4: Selection preservation (non-overlapping) & skip (overlapping)
    await page.fill(taSel, '');
    await page.click(taSel);
    await sendTestCmd(page, { action: 'micEvent', event: { kind: 'stream_utterance_final', utteranceId: 401, mode: 'voice-typing', rawText: 'MILD DECOIL PACITY FULL STOP' } });
    await sendTestCmd(page, { action: 'micEvent', event: { kind: 'stream_utterance_final', utteranceId: 402, mode: 'voice-typing', rawText: 'NO PNEUMOTHORAX FULL STOP' } });
    // Select "No pneumothorax." (starts right after "Mild decoil pacity. ")
    await page.evaluate((sel) => {
      const el = document.querySelector(sel);
      const idx = el.value.indexOf('No pneumothorax.');
      el.setSelectionRange(idx, idx + 'No pneumothorax.'.length);
    }, taSel);
    await sendTestCmd(page, { action: 'micEvent', event: { kind: 'stream_utterance_polish', utteranceId: 401, mode: 'voice-typing', text: 'Mild decoy opacity.' } });
    const selAfter = await page.evaluate((sel) => {
      const el = document.querySelector(sel);
      return { val: el.value, selected: el.value.slice(el.selectionStart, el.selectionEnd) };
    }, taSel);
    assert.equal(selAfter.val, 'Mild decoy opacity. No pneumothorax.');
    assert.equal(selAfter.selected, 'No pneumothorax.', 'Non-overlapping user selection must be preserved across polish');

    // Case 4b: Default v2.0 Glass Preview mode buffers interim stream_partial in Floating Glass Strip without polluting <textarea>
    await page.fill(taSel, '');
    await page.click(taSel);
    await sendTestCmd(page, { action: 'micEvent', event: { kind: 'stream_partial', utteranceId: 490, mode: 'voice-typing', rawText: 'BILATERAL CHEST CLEAR', stableRawText: 'BILATERAL CHEST' } });
    assert.equal(await page.inputValue(taSel), '', 'Default glass-preview must buffer interim partials without writing into <textarea>');
    const glassPreviewTxt = await page.evaluate(() =>
      document.getElementById('oosai-lite-overlay-root')?.shadowRoot?.querySelector('[data-testid="oosai-glass-preview-text"]')?.textContent?.trim() || ''
    );
    assert.match(glassPreviewTxt, /bilateral chest clear/i, `Glass preview strip must show interim text (got "${glassPreviewTxt}")`);
    await sendTestCmd(page, { action: 'micEvent', event: { kind: 'stream_utterance_final', utteranceId: 490, mode: 'voice-typing', rawText: 'BILATERAL CHEST CLEAR FULL STOP', willPolish: false } });
    assert.equal(await page.inputValue(taSel), 'Bilateral chest clear.');

    // Switch liveTypingStyle to 'direct-in-field' via SW SAVE_USER_PREFS before Cases 5-8 (direct-in-field DOM race checks)
    const stylePage = await context.newPage();
    await stylePage.goto(`chrome-extension://${extId}/popup/popup.html`, { waitUntil: 'domcontentloaded' });
    const styleRes = await stylePage.evaluate(() =>
      new Promise((r) => chrome.runtime.sendMessage({ type: 'SAVE_USER_PREFS', prefs: { liveTypingStyle: 'direct-in-field' } }, r))
    );
    assert.equal(styleRes?.ok, true, 'Switching liveTypingStyle to direct-in-field via SAVE_USER_PREFS must succeed');
    await stylePage.close();
    await page.bringToFront();
    await page.waitForTimeout(150);

    // Case 5: Manual keystroke mid-stream freezes partial patching (userEdited = true)
    await page.fill(taSel, '');
    await page.click(taSel);
    await sendTestCmd(page, { action: 'micEvent', event: { kind: 'stream_partial', utteranceId: 501, mode: 'voice-typing', rawText: 'LUNGS ARE', stableRawText: 'LUNGS' } });
    assert.equal(await page.inputValue(taSel), 'Lungs');
    // Doctor manually types " XXX" mid-stream!
    await page.keyboard.type(' XXX');
    await sendTestCmd(page, { action: 'micEvent', event: { kind: 'stream_partial', utteranceId: 501, mode: 'voice-typing', rawText: 'LUNGS ARE CLEAR', stableRawText: 'LUNGS ARE' } });
    assert.equal(await page.inputValue(taSel), 'Lungs XXX', 'Manual doctor keystroke must freeze partial patching');

    // Case 6: "Scratch that" BEFORE late Whisper polish (must never resurrect!) AND AFTER polish (deletes polished text!)
    await page.fill(taSel, '');
    await page.click(taSel);
    await sendTestCmd(page, { action: 'micEvent', event: { kind: 'stream_utterance_final', utteranceId: 601, mode: 'voice-typing', rawText: 'WRONG DECOIL PACITY FULL STOP' } });
    await sendTestCmd(page, { action: 'micEvent', event: { kind: 'stream_utterance_final', utteranceId: 602, mode: 'voice-typing', rawText: 'SCRATCH THAT' } });
    assert.equal(await page.inputValue(taSel), '');
    await sendTestCmd(page, { action: 'micEvent', event: { kind: 'stream_utterance_polish', utteranceId: 601, mode: 'voice-typing', text: 'Wrong decoy opacity.' } });
    assert.equal(await page.inputValue(taSel), '', 'Late polish must NEVER resurrect a scratched utterance');

    await sendTestCmd(page, { action: 'micEvent', event: { kind: 'stream_utterance_final', utteranceId: 603, mode: 'voice-typing', rawText: 'DECOIL PACITY FULL STOP' } });
    await sendTestCmd(page, { action: 'micEvent', event: { kind: 'stream_utterance_polish', utteranceId: 603, mode: 'voice-typing', text: 'Decoy opacity.' } });
    assert.equal(await page.inputValue(taSel), 'Decoy opacity.');
    await sendTestCmd(page, { action: 'micEvent', event: { kind: 'stream_utterance_final', utteranceId: 604, mode: 'voice-typing', rawText: 'SCRATCH THAT' } });
    assert.equal(await page.inputValue(taSel), '', '"Scratch that" after polish must delete the polished text cleanly');

    // Case 7: Multi-sentence inline "Full stop" during live partials + u1 polish while u2 is mid-stream in <textarea>
    await page.fill(taSel, '');
    await page.click(taSel);
    await sendTestCmd(page, { action: 'micEvent', event: { kind: 'stream_partial', utteranceId: 701, mode: 'voice-typing', rawText: 'LUNGS ARE CLEAR FULL', stableRawText: 'LUNGS ARE CLEAR FULL' } });
    assert.equal(await page.inputValue(taSel), 'Lungs are clear', 'Trailing "full" must be held back');
    await sendTestCmd(page, { action: 'micEvent', event: { kind: 'stream_partial', utteranceId: 701, mode: 'voice-typing', rawText: 'LUNGS ARE CLEAR FULL STOP NO', stableRawText: 'LUNGS ARE CLEAR FULL STOP NO' } });
    assert.equal(await page.inputValue(taSel), 'Lungs are clear. No', 'Inline "full stop" must convert to ". " immediately once followed by next word');
    await sendTestCmd(page, { action: 'micEvent', event: { kind: 'stream_utterance_final', utteranceId: 701, mode: 'voice-typing', rawText: 'LUNGS ARE CLEAR FULL STOP NO DECOIL PACITY FULL STOP' } });
    // Now u2 starts streaming while u1's polish arrives!
    await sendTestCmd(page, { action: 'micEvent', event: { kind: 'stream_partial', utteranceId: 702, mode: 'voice-typing', rawText: 'HEART SIZE NORMAL', stableRawText: 'HEART SIZE' } });
    assert.equal(await page.inputValue(taSel), 'Lungs are clear. No decoil pacity. Heart size');
    await sendTestCmd(page, { action: 'micEvent', event: { kind: 'stream_utterance_polish', utteranceId: 701, mode: 'voice-typing', text: 'Lungs are clear. No decoy opacity.' } });
    assert.equal(await page.inputValue(taSel), 'Lungs are clear. No decoy opacity. Heart size');
    await sendTestCmd(page, { action: 'micEvent', event: { kind: 'stream_utterance_final', utteranceId: 702, mode: 'voice-typing', rawText: 'HEART SIZE NORMAL FULL STOP' } });
    assert.equal(await page.inputValue(taSel), 'Lungs are clear. No decoy opacity. Heart size normal.');

    // Case 8: contenteditable u1 polish arriving while u2 is mid-stream -> retroactively polishes u1 cleanly & preserves u2 caret!
    await page.evaluate((sel) => {
      const el = document.querySelector(sel);
      el.textContent = '';
      el.focus();
      const range = document.createRange();
      range.selectNodeContents(el);
      range.collapse(false);
      const s = window.getSelection();
      s.removeAllRanges();
      s.addRange(range);
    }, ceSel);
    await sendTestCmd(page, { action: 'micEvent', event: { kind: 'stream_utterance_final', utteranceId: 801, mode: 'voice-typing', rawText: 'MILD DECOIL PACITY FULL STOP' } });
    await sendTestCmd(page, { action: 'micEvent', event: { kind: 'stream_partial', utteranceId: 802, mode: 'voice-typing', rawText: 'NO PNEUMOTHORAX', stableRawText: 'NO' } });
    await sendTestCmd(page, { action: 'micEvent', event: { kind: 'stream_utterance_polish', utteranceId: 801, mode: 'voice-typing', text: 'Mild decoy opacity.' } });
    await sendTestCmd(page, { action: 'micEvent', event: { kind: 'stream_utterance_final', utteranceId: 802, mode: 'voice-typing', rawText: 'NO PNEUMOTHORAX FULL STOP' } });
    const ceText = await page.evaluate((sel) => document.querySelector(sel).textContent.replace(/\u00a0/g, ' ').trim(), ceSel);
    assert.equal(ceText, 'Mild decoy opacity. No pneumothorax.', 'contenteditable must retroactively polish u1 cleanly while u2 streams without corrupting DOM');

    // Case 8b: contenteditable rich-text editor with nested <p> + NBSP & multi-utterance delayed polish (Advice editor parity!)
    await page.evaluate((sel) => {
      const el = document.querySelector(sel);
      el.innerHTML = '<p></p>';
      const p = el.querySelector('p');
      el.focus();
      const range = document.createRange();
      range.selectNodeContents(p);
      range.collapse(false);
      const s = window.getSelection();
      s.removeAllRanges();
      s.addRange(range);
    }, ceSel);
    await sendTestCmd(page, { action: 'micEvent', event: { kind: 'stream_utterance_final', utteranceId: 811, mode: 'voice-typing', rawText: 'GUARD YOU VASCULAR SYSTEM NORMAL NO MURMURS' } });
    await sendTestCmd(page, { action: 'micEvent', event: { kind: 'stream_utterance_final', utteranceId: 812, mode: 'voice-typing', rawText: 'DIAGNOSIS MILD ACUTE EXAMINATION OF BRONCHIALAS' } });
    await sendTestCmd(page, { action: 'micEvent', event: { kind: 'stream_utterance_polish', utteranceId: 811, mode: 'voice-typing', text: 'Cardiovascular system normal, no murmurs.' } });
    await sendTestCmd(page, { action: 'micEvent', event: { kind: 'stream_utterance_polish', utteranceId: 812, mode: 'voice-typing', text: 'Diagnosis: mild acute exacerbation of bronchial asthma.' } });
    const ceMultiText = await page.evaluate((sel) => document.querySelector(sel).textContent.replace(/\u00a0/g, ' ').trim(), ceSel);
    assert.equal(
      ceMultiText,
      'Cardiovascular system normal, no murmurs. Diagnosis: mild acute exacerbation of bronchial asthma.',
      'contenteditable rich-text editor must retroactively polish every utterance in sequence'
    );

    // Case 9: Dictation Panel Clear cancels stale active utterance & late Whisper polish!
    await page.evaluate(() => {
      document.getElementById('oosai-lite-overlay-root').shadowRoot.querySelector('[data-testid="oosai-open-panel-btn"]').click();
    });
    await page.waitForTimeout(150);
    await sendTestCmd(page, { action: 'micEvent', event: { kind: 'stream_utterance_final', utteranceId: 901, mode: 'dictation-panel', rawText: 'MILD DECOIL PACITY FULL STOP' } });
    const panelBeforeClear = await page.evaluate(() => document.getElementById('oosai-lite-overlay-root').shadowRoot.getElementById('panelTextarea').value);
    assert.equal(panelBeforeClear, 'Mild decoil pacity.');
    await page.evaluate(() => {
      document.getElementById('oosai-lite-overlay-root').shadowRoot.getElementById('btnPanelClear').click();
    });
    await sendTestCmd(page, { action: 'micEvent', event: { kind: 'stream_utterance_polish', utteranceId: 901, mode: 'dictation-panel', text: 'Mild decoy opacity.' } });
    const panelAfterClear = await page.evaluate(() => document.getElementById('oosai-lite-overlay-root').shadowRoot.getElementById('panelTextarea').value);
    assert.equal(panelAfterClear, '', 'Late polish after Panel Clear must NOT write back into cleared panel');

    assert.equal(audioViolations.length, 0, `Audio TX violations: ${JSON.stringify(audioViolations)}`);
    assert.equal(externalViolations.length, 0, `External requests: ${JSON.stringify(externalViolations)}`);

    console.log('\n======================================================================');
    console.log('ALL STREAMING OPTIONS UI & DOM RACE-CONDITION CHROME E2E CHECKS PASSED!');
    console.log('======================================================================');
  } finally {
    await context.close().catch(() => {});
    await testSite.close().catch(() => {});
    await backend.close().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[e2e-stream] FAILED:', err);
  process.exit(1);
});
