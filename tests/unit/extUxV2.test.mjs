import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');

// ---- Lightweight Deterministic DOM Harness for <textarea> & contenteditable in Node ----

function createClassList(initial = []) {
  const set = new Set(initial);
  return {
    add: (...cls) => cls.forEach((c) => set.add(c)),
    remove: (...cls) => cls.forEach((c) => set.delete(c)),
    toggle: (c, force) => {
      if (force === undefined) {
        if (set.has(c)) { set.delete(c); return false; }
        set.add(c); return true;
      }
      if (force) set.add(c);
      else set.delete(c);
      return Boolean(force);
    },
    contains: (c) => set.has(c),
  };
}

function createFakeEl(tagName = 'DIV') {
  const attrs = new Map();
  return {
    tagName: tagName.toUpperCase(),
    textContent: '',
    innerHTML: '',
    title: '',
    className: '',
    style: {},
    disabled: false,
    classList: createClassList(),
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => attrs.get(k) ?? null,
    addEventListener: () => {},
    removeEventListener: () => {},
    querySelector: () => null,
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({ left: 100, top: 200, width: 360, height: 60, right: 460, bottom: 260 }),
  };
}

function createFakeTextarea(initialValue = '') {
  const events = [];
  const doc = {
    activeElement: null,
    execCommand: () => false,
    defaultView: null,
  };
  const ta = {
    tagName: 'TEXTAREA',
    nodeType: 1,
    isConnected: true,
    isContentEditable: false,
    disabled: false,
    readOnly: false,
    value: String(initialValue),
    selectionStart: String(initialValue).length,
    selectionEnd: String(initialValue).length,
    ownerDocument: doc,
    closest: () => null,
    focus() { doc.activeElement = this; },
    setSelectionRange(s, e) {
      this.selectionStart = Math.max(0, Math.min(this.value.length, Number(s)));
      this.selectionEnd = Math.max(this.selectionStart, Math.min(this.value.length, Number(e)));
    },
    dispatchEvent(ev) { events.push(ev?.type || 'event'); return true; },
    getBoundingClientRect: () => ({ left: 80, top: 180, width: 420, height: 90, right: 500, bottom: 270 }),
    _events: events,
  };
  doc.activeElement = ta;
  return ta;
}

/**
 * Lightweight realistic contenteditable DOM harness supporting TreeWalker text nodes,
 * Range, Selection, and `getContentEditableLinearState` / `insertTextIntoEditable` /
 * `replaceSpanInContentEditable` without requiring jsdom!
 */
function createFakeContentEditable(initialText = '') {
  const events = [];
  let textNode;
  const ce = {
    tagName: 'DIV',
    nodeType: 1,
    isConnected: true,
    isContentEditable: true,
    contentEditable: 'true',
    childNodes: [],
    ownerDocument: null,
    closest: () => null,
    contains(n) { return n === this || this.childNodes.includes(n); },
    get textContent() { return this.childNodes.map((n) => n.nodeValue || '').join(''); },
    get innerText() { return this.textContent; },
    set textContent(v) {
      textNode.nodeValue = String(v ?? '');
      this.childNodes = [textNode];
    },
    focus() { doc.activeElement = this; },
    dispatchEvent(ev) { events.push(ev?.type || 'event'); return true; },
    getBoundingClientRect: () => ({ left: 60, top: 220, width: 440, height: 110, right: 500, bottom: 330 }),
    _events: events,
  };

  textNode = {
    nodeType: 3,
    nodeValue: String(initialText),
    parentNode: ce,
    parentElement: ce,
    isConnected: true,
  };
  ce.childNodes.push(textNode);

  const makeRange = (startC = textNode, startO = textNode.nodeValue.length, endC = textNode, endO = textNode.nodeValue.length) => ({
    startContainer: startC,
    startOffset: startO,
    endContainer: endC,
    endOffset: endO,
    get collapsed() { return this.startContainer === this.endContainer && this.startOffset === this.endOffset; },
    setStart(n, o) { this.startContainer = n; this.startOffset = o; },
    setEnd(n, o) { this.endContainer = n; this.endOffset = o; },
    setStartAfter(n) {
      const idx = ce.childNodes.indexOf(n);
      this.startContainer = ce;
      this.startOffset = idx >= 0 ? idx + 1 : ce.childNodes.length;
    },
    collapse(toStart = false) {
      if (toStart) { this.endContainer = this.startContainer; this.endOffset = this.startOffset; }
      else { this.startContainer = this.endContainer; this.startOffset = this.endOffset; }
    },
    cloneRange() { return makeRange(this.startContainer, this.startOffset, this.endContainer, this.endOffset); },
    selectNodeContents(el) { this.startContainer = el; this.startOffset = 0; this.endContainer = el; this.endOffset = el.childNodes.length; },
    toString() {
      const full = ce.textContent;
      const s = this.startContainer === textNode ? this.startOffset : this.startOffset === 0 ? 0 : full.length;
      const e = this.endContainer === textNode ? this.endOffset : this.endOffset === 0 ? 0 : full.length;
      return full.slice(s, e);
    },
    deleteContents() {
      if (this.startContainer === textNode && this.endContainer === textNode) {
        const s = Math.max(0, Math.min(textNode.nodeValue.length, this.startOffset));
        const e = Math.max(s, Math.min(textNode.nodeValue.length, this.endOffset));
        textNode.nodeValue = textNode.nodeValue.slice(0, s) + textNode.nodeValue.slice(e);
        this.endOffset = s;
      }
    },
    insertNode(newNode) {
      const textToAdd = String(newNode.nodeValue || '');
      const pos = this.startContainer === textNode ? Math.max(0, Math.min(textNode.nodeValue.length, this.startOffset)) : textNode.nodeValue.length;
      textNode.nodeValue = textNode.nodeValue.slice(0, pos) + textToAdd + textNode.nodeValue.slice(pos);
      this.startContainer = textNode;
      this.startOffset = pos + textToAdd.length;
      this.endContainer = textNode;
      this.endOffset = pos + textToAdd.length;
      // Keep single normalized textNode for deterministic Range math
      newNode.nodeValue = textToAdd;
      newNode._insertedEndPos = pos + textToAdd.length;
    },
  });

  let activeRange = makeRange(textNode, textNode.nodeValue.length, textNode, textNode.nodeValue.length);
  const sel = {
    get rangeCount() { return activeRange ? 1 : 0; },
    get anchorNode() { return activeRange?.startContainer || null; },
    get anchorOffset() { return activeRange?.startOffset || 0; },
    get focusNode() { return activeRange?.endContainer || null; },
    get focusOffset() { return activeRange?.endOffset || 0; },
    getRangeAt() { return activeRange; },
    removeAllRanges() { activeRange = null; },
    modify(alter, direction) {
      if (alter === 'extend' && direction === 'backward' && activeRange && activeRange.startContainer === textNode) {
        activeRange.startOffset = Math.max(0, activeRange.startOffset - 1);
      }
    },
    addRange(r) {
      if (r.startContainer === ce) {
        const offset = r.startOffset > 0 ? textNode.nodeValue.length : 0;
        activeRange = makeRange(textNode, offset, textNode, offset);
      } else {
        activeRange = r;
      }
    },
  };

  const win = { getSelection: () => sel };
  const doc = {
    activeElement: ce,
    defaultView: win,
    createRange: () => makeRange(),
    createTextNode: (t) => ({ nodeType: 3, nodeValue: String(t), parentNode: ce, parentElement: ce, isConnected: true }),
    createTreeWalker(root) {
      let idx = -1;
      return {
        currentNode: null,
        nextNode() {
          idx += 1;
          if (idx < root.childNodes.length) {
            this.currentNode = root.childNodes[idx];
            return true;
          }
          return false;
        },
      };
    },
    execCommand(cmd, _ui, val) {
      if (cmd === 'insertText' && activeRange) {
        activeRange.deleteContents();
        const pos = Math.max(0, Math.min(textNode.nodeValue.length, activeRange.startOffset));
        const ins = String(val ?? '');
        textNode.nodeValue = textNode.nodeValue.slice(0, pos) + ins + textNode.nodeValue.slice(pos);
        activeRange = makeRange(textNode, pos + ins.length, textNode, pos + ins.length);
        ce.dispatchEvent({ type: 'input' });
        return true;
      }
      if (cmd === 'delete' && activeRange) {
        activeRange.deleteContents();
        ce.dispatchEvent({ type: 'input' });
        return true;
      }
      return false;
    },
  };
  ce.ownerDocument = doc;
  return { ce, doc, win, sel, getText: () => ce.textContent };
}

function createFakeOverlay(callbacks = {}) {
  const calls = {
    glassUpdates: [],
    glassCleared: 0,
    micHealth: [],
    amberChips: [],
    polishedFlashes: 0,
    statusUpdates: [],
    panelStatusUpdates: [],
  };
  const overlay = {
    mounted: true,
    panelOpen: false,
    liveTypingStyle: 'glass-preview',
    els: { panelTextarea: createFakeTextarea('') },
    shadow: { activeElement: null },
    callbacks,
    setLiveTypingStyle(s) { this.liveTypingStyle = s; },
    setGlassPreviewTarget() {},
    updateGlassPreview(p) { calls.glassUpdates.push(p); },
    clearGlassPreview() { calls.glassCleared += 1; },
    setLiveStreamingActive() {},
    setLiveStreamingPreview() {},
    flashPolishedBadge() { calls.polishedFlashes += 1; },
    setMicHealth(h) { calls.micHealth.push(h); },
    showAmberConfidenceChips(items, opts) { calls.amberChips.push({ items, opts }); },
    clearAmberConfidenceChips() { calls.amberChips.push({ items: [], cleared: true }); },
    setTranscribing() {},
    setAudioLevel() {},
    setHandsFreeState() {},
    setDictationState() {},
    setStatus(s) { calls.statusUpdates.push(s); },
    setPanelStatus(s) { calls.panelStatusUpdates.push(s); },
    showErrorBanner() {},
    clearErrorBanner() {},
    showQuickFixChip() {},
    updatePanelTerminologyFeedback() {},
    setTerminologySpecialtyState() {},
    setDoctorProfileState() {},
    setMedicalExtractionEnabled() {},
    _persistLocalDraft() {},
    scrollPanelToBottom() {},
    getPanelText() { return this.els.panelTextarea.value; },
    setPanelText(v) { this.els.panelTextarea.value = String(v ?? ''); },
    clearPanelExtraction() {},
    calls,
  };
  return overlay;
}

// ---- Shared Mock Chrome Runtime (installed BEFORE importing browserApi.js!) ----
const EXT_ID = 'v2testext1234567890';
const EXT_ORIGIN = `chrome-extension://${EXT_ID}`;
const swLocalStore = new Map();
let swManagedStore = {};
const swRuntimeListeners = [];
const swEmittedRuntime = [];
const swSentTabMsgs = [];
let swOffscreenResponder = async () => ({ ok: true });
let swFetchResponder = async () => ({ ok: true, status: 200, headers: { get: () => '' }, json: async () => ({}) });

const origChrome = globalThis.chrome;
const origBrowser = globalThis.browser;
const origFetch = globalThis.fetch;
const origIndexedDb = globalThis.indexedDB;
const origLocation = globalThis.location;

delete globalThis.browser;
delete globalThis.indexedDB;
globalThis.location = { hostname: '127.0.0.1', pathname: '/opd', href: 'http://127.0.0.1:4200/opd', hash: '' };
globalThis.chrome = {
  runtime: {
    id: EXT_ID,
    getManifest: () => ({ version: '2.0.0' }),
    getURL: (p) => `${EXT_ORIGIN}/${String(p || '').replace(/^\/+/, '')}`,
    getContexts: async () => [{ contextType: 'OFFSCREEN_DOCUMENT' }],
    onMessage: { addListener: (fn) => swRuntimeListeners.push(fn) },
    onConnect: { addListener: () => {} },
    onInstalled: { addListener: () => {} },
    onStartup: { addListener: () => {} },
    sendMessage: (msg, cb) => {
      if (msg?.target === 'offscreen') {
        Promise.resolve(swOffscreenResponder(msg)).then((r) => cb?.(r), (e) => cb?.({ ok: false, error: e?.message }));
        return;
      }
      swEmittedRuntime.push(msg);
      cb?.({ ok: true });
    },
    openOptionsPage: async () => {},
  },
  offscreen: { createDocument: async () => {} },
  storage: {
    local: {
      get: (keys, cb) => {
        const out = {};
        if (Array.isArray(keys)) for (const k of keys) { if (swLocalStore.has(k)) out[k] = swLocalStore.get(k); }
        else if (typeof keys === 'string') { if (swLocalStore.has(keys)) out[keys] = swLocalStore.get(keys); }
        else for (const [k, v] of swLocalStore.entries()) out[k] = v;
        cb?.(out);
      },
      set: (obj, cb) => { for (const [k, v] of Object.entries(obj || {})) swLocalStore.set(k, v); cb?.(); },
      remove: (keys, cb) => { for (const k of (Array.isArray(keys) ? keys : [keys])) swLocalStore.delete(k); cb?.(); },
    },
    managed: { get: (_k, cb) => cb?.({ ...swManagedStore }) },
    onChanged: { addListener: () => {} },
  },
  tabs: {
    query: (_q, cb) => cb?.([{ id: 77, url: 'http://127.0.0.1:4200/opd', active: true }]),
    sendMessage: (tabId, msg, cb) => { swSentTabMsgs.push({ tabId, msg }); cb?.({ ok: true }); },
    create: (_opts, cb) => cb?.({ id: 99 }),
    onRemoved: { addListener: () => {} },
  },
  commands: { onCommand: { addListener: () => {} } },
  scripting: { getRegisteredContentScripts: async () => [], registerContentScripts: async () => {}, unregisterContentScripts: async () => {} },
  permissions: { contains: async () => false },
};
globalThis.fetch = async (url, opts = {}) => swFetchResponder(String(url), opts);

// ---- Suite 1-3: Adaptive Clean-Commit, Amber Chips, Spoken Commands & Dot-Macros ----

describe('v2.0 UX: Adaptive Clean-Commit, Flush Safety, Amber Chips, Commands & Dot-Macros', () => {
  let contentMod;
  let DictationOverlay;
  let origDoc;
  let origWin;

  before(async () => {
    origDoc = globalThis.document;
    origWin = globalThis.window;
    // Provide minimal Event polyfill if absent
    if (typeof globalThis.Event === 'undefined') {
      globalThis.Event = class Event { constructor(type) { this.type = type; } };
    }
    contentMod = await import('../../extension/src/content/contentMain.js');
    ({ DictationOverlay } = await import('../../extension/src/content/overlayWidget.js'));
  });

  after(() => {
    if (origDoc === undefined) delete globalThis.document;
    else globalThis.document = origDoc;
    if (origWin === undefined) delete globalThis.window;
    else globalThis.window = origWin;
  });

  it('Clean-Commit (glass-preview) streams interim text ONLY to Glass Strip and atomically inserts polished clinical text ONCE', async () => {
    const ta = createFakeTextarea('');
    globalThis.document = ta.ownerDocument;
    const overlay = createFakeOverlay();
    const sent = [];
    const app = new contentMod.OosaiUniversalContentApp({
      overlay,
      sendRuntimeMessage: async (m) => { sent.push(m); return { ok: true }; },
    });
    app.pageConfig.allowed = true;
    app.pageConfig.liveTypingStyle = 'glass-preview';
    app.activeSessionId = 'sess-clean-1';
    app.activeMode = 'voice-typing';
    app.liveState = 'RECORDING';
    app.lastEditableTarget = ta;

    // 1. Live streaming partials: MUST NOT pollute <textarea> DOM!
    await app.handleMicEvent({
      kind: 'stream_partial',
      sessionId: 'sess-clean-1',
      utteranceId: 1,
      rawText: 'start photo',
      computeMs: 18,
    });
    assert.equal(ta.value, '', 'glass-preview MUST NOT write raw garbled interim text into EMR field');
    assert.equal(overlay.calls.glassUpdates.length, 1);
    assert.match(overlay.calls.glassUpdates[0].text, /start photo/i);
    assert.equal(overlay.calls.glassUpdates[0].polishing, false);

    // 2. Natural pause commit with willPolish:true -> shows Polishing... shimmer, still zero DOM writes
    await app.handleMicEvent({
      kind: 'stream_utterance_final',
      sessionId: 'sess-clean-1',
      utteranceId: 1,
      rawText: 'start photocaut 200 rotacaps',
      willPolish: true,
      isFinal: false,
    });
    assert.equal(ta.value, '', 'holding for polish must keep EMR field clean');
    assert.equal(overlay.calls.glassUpdates.at(-1).polishing, true);

    // 3. Polish arrives -> formulary auto-fixes `photocaut` -> `Foracort`, inserts atomically ONCE!
    await app.handleMicEvent({
      kind: 'stream_utterance_polish',
      sessionId: 'sess-clean-1',
      utteranceId: 1,
      text: 'Start photocaut 200 rotacaps twice daily.',
      llmPolished: true,
    });
    assert.equal(ta.value, 'Start Foracort 200 rotacaps twice daily.');
    assert.equal(overlay.calls.polishedFlashes, 1);
    assert.ok(overlay.calls.glassCleared >= 1, 'Glass Preview Strip must hide after clean commit');
    assert.equal(app.glassPendingBuffer, null);
  });

  it('Critical Flush Safety: field blur, Stop click, and polish timeout commit pending Glass buffer with ZERO dropped words', async () => {
    const ta = createFakeTextarea('');
    globalThis.document = ta.ownerDocument;
    const overlay = createFakeOverlay();
    const app = new contentMod.OosaiUniversalContentApp({
      overlay,
      glassPolishFallbackMs: 40,
      sendRuntimeMessage: async (m) => {
        if (m.type === 'STOP_LIVE_DICTATION') return { ok: true, tailChunks: [] };
        return { ok: true };
      },
    });
    app.pageConfig.allowed = true;
    app.pageConfig.liveTypingStyle = 'glass-preview';
    app.activeSessionId = 'sess-flush-1';
    app.activeMode = 'voice-typing';
    app.liveState = 'RECORDING';
    app.lastEditableTarget = ta;

    // Case A: Blur while interim phrase is in Glass Strip -> immediately commits into field!
    await app.handleMicEvent({
      kind: 'stream_partial',
      sessionId: 'sess-flush-1',
      utteranceId: 10,
      rawText: 'patient has mild fever',
    });
    assert.equal(ta.value, '');
    const blurFlush = await app.flushGlassPendingBuffer('field_blur');
    assert.equal(blurFlush.flushed, true);
    assert.match(ta.value, /Patient has mild fever/i);

    // Late polish for same utterance after blur flush must NOT duplicate text!
    await app.handleMicEvent({
      kind: 'stream_utterance_polish',
      sessionId: 'sess-flush-1',
      utteranceId: 10,
      text: 'Patient has mild fever.',
    });
    assert.equal(ta.value.match(/fever/gi)?.length, 1, 'late polish must update in-place, never duplicate');

    // Case B: Stop click while interim phrase is in Glass Strip -> flushes cleanly before stop!
    await app.handleMicEvent({
      kind: 'stream_partial',
      sessionId: 'sess-flush-1',
      utteranceId: 11,
      rawText: 'advise rest',
    });
    await app.stopLiveDictation();
    assert.match(ta.value, /advise rest/i, 'Stop click must flush pending Glass buffer');

    // Case C: Rejected/dropped polish job -> safety fallback timer flushes cleanly!
    app.activeSessionId = 'sess-flush-2';
    app.activeMode = 'voice-typing';
    app.liveState = 'RECORDING';
    await app.handleMicEvent({
      kind: 'stream_utterance_final',
      sessionId: 'sess-flush-2',
      utteranceId: 12,
      rawText: 'review after five days',
      willPolish: true,
      isFinal: false,
    });
    assert.equal(app.glassPendingBuffer?.waitingForPolish, true);
    await new Promise((r) => setTimeout(r, 90));
    assert.match(ta.value, /review after (?:5|five) days/i, 'fallback timer must flush rejected/slow polish jobs');
  });

  it('Direct-in-Field mode preserves live streaming directly into the EMR field and never shows Glass Preview', async () => {
    const ta = createFakeTextarea('');
    globalThis.document = ta.ownerDocument;
    const overlay = createFakeOverlay();
    const app = new contentMod.OosaiUniversalContentApp({
      overlay,
      sendRuntimeMessage: async () => ({ ok: true }),
    });
    app.pageConfig.allowed = true;
    app.pageConfig.liveTypingStyle = 'direct-in-field';
    app.activeSessionId = 'sess-direct-1';
    app.activeMode = 'voice-typing';
    app.liveState = 'RECORDING';
    app.lastEditableTarget = ta;

    await app.handleMicEvent({
      kind: 'stream_partial',
      sessionId: 'sess-direct-1',
      utteranceId: 21,
      rawText: 'chest clear bilaterally',
      stableRawText: 'chest clear',
    });
    assert.equal(overlay.calls.glassUpdates.length, 0, 'direct-in-field must not show Glass Preview Strip');
    assert.match(ta.value, /Chest clear/i, 'direct-in-field must stream directly into field');
  });

  it('1-Click Amber Confidence Chip replaces span in BOTH <textarea> and contenteditable + dispatches SAVE_DOCTOR_RULE', async () => {
    const sent = [];
    const overlay = createFakeOverlay();
    const app = new contentMod.OosaiUniversalContentApp({
      overlay,
      sendRuntimeMessage: async (m) => {
        sent.push(m);
        if (m.type === 'SAVE_DOCTOR_RULE') {
          return { ok: true, profile: { isGuest: false, profileId: 'dr.rao', displayName: 'Dr. Rao' }, rules: [{ from: m.from, to: m.to }] };
        }
        return { ok: true };
      },
    });
    app.pageConfig.allowed = true;

    // 1. Textarea span replacement + auto-remember
    const ta = createFakeTextarea('Start fotocart 200 rotacaps BD');
    globalThis.document = ta.ownerDocument;
    app.lastEditableTarget = ta;

    const resTa = await app.handleAmberChipApply({
      item: { id: 'a1', from: 'fotocart', isLasa: false, targetEl: ta },
      candidate: { brand: 'Foracort', generic: 'Formoterol + Budesonide', form: 'Rotacaps', isLasa: false },
      rememberForMe: true,
    });
    assert.equal(resTa.ok, true);
    assert.equal(resTa.replaced, true);
    assert.equal(resTa.remembered, true);
    assert.equal(ta.value, 'Start Foracort 200 rotacaps BD');

    const saveMsg = sent.find((m) => m.type === 'SAVE_DOCTOR_RULE');
    assert.ok(saveMsg, 'must dispatch SAVE_DOCTOR_RULE when rememberForMe is true');
    assert.equal(saveMsg.from, 'fotocart');
    assert.equal(saveMsg.to, 'Foracort');
    assert.equal(saveMsg.fallbackToLocal, true);

    // 2. ContentEditable span replacement + LASA safety (replaces span, NEVER auto-remembers LASA!)
    sent.length = 0;
    const { ce, doc } = createFakeContentEditable('Start prednisone 10 mg daily');
    globalThis.document = doc;
    app.lastEditableTarget = ce;

    const resCe = await app.handleAmberChipApply({
      item: { id: 'a2', from: 'prednisone', isLasa: true, targetEl: ce },
      candidate: { brand: 'prednisolone', isLasa: true },
      rememberForMe: true,
    });
    assert.equal(resCe.ok, true);
    assert.equal(ce.textContent, 'Start prednisolone 10 mg daily');
    assert.equal(resCe.remembered, false, 'LASA pairs must NEVER auto-save into personal rules');
    assert.equal(sent.filter((m) => m.type === 'SAVE_DOCTOR_RULE').length, 0);
  });

  it('DictationOverlay renders Floating Glass Preview Strip, Mic Health hints & Amber Confidence Chip Bar', () => {
    const applied = [];
    const overlay = new DictationOverlay({
      onAmberChipApply: (p) => applied.push(p),
    });
    overlay.mounted = true;
    overlay.liveState = 'RECORDING';
    overlay.els = {
      glassAnchorWrap: createFakeEl('div'),
      glassPreviewStrip: createFakeEl('div'),
      glassHealthDot: createFakeEl('span'),
      glassHealthHint: createFakeEl('span'),
      glassAudioBar: createFakeEl('span'),
      glassPolishingBadge: createFakeEl('span'),
      glassPreviewText: createFakeEl('div'),
      pillHealthDot: createFakeEl('span'),
      amberChipBar: createFakeEl('div'),
      panelAmberChipBar: createFakeEl('div'),
    };
    overlay.els.glassAnchorWrap.classList.add('hidden');
    overlay.els.glassPreviewStrip.classList.add('hidden');
    overlay.els.glassHealthHint.classList.add('hidden');
    overlay.els.glassPolishingBadge.classList.add('hidden');
    overlay.els.amberChipBar.classList.add('hidden');

    // Mic health transitions
    overlay.setMicHealth({ status: 'too_quiet', rms: 0.004, snrDb: 6, clippedRatio: 0 });
    assert.equal(overlay.els.glassHealthDot.classList.contains('too_quiet'), true);
    assert.equal(overlay.els.glassHealthHint.textContent, 'Speak closer');
    assert.equal(overlay.els.glassHealthHint.classList.contains('hidden'), false);

    overlay.setMicHealth({ status: 'noisy', rms: 0.08, snrDb: 4, clippedRatio: 0 });
    assert.equal(overlay.els.glassHealthDot.classList.contains('noisy'), true);
    assert.equal(overlay.els.glassHealthHint.textContent, 'High clinic noise');

    overlay.setMicHealth({ status: 'clipping', rms: 0.9, snrDb: 12, clippedRatio: 0.14 });
    assert.equal(overlay.els.glassHealthDot.classList.contains('clipping'), true);
    assert.equal(overlay.els.glassHealthHint.textContent, 'Mic clipping');

    overlay.setMicHealth({ status: 'good', rms: 0.06, snrDb: 22, clippedRatio: 0 });
    assert.equal(overlay.els.glassHealthHint.classList.contains('hidden'), true);

    // Glass preview show + polishing shimmer + hide on direct-in-field
    const target = createFakeTextarea('hello');
    overlay.updateGlassPreview({ text: 'Start Foracort 200', polishing: true, targetEl: target });
    assert.equal(overlay.els.glassPreviewStrip.classList.contains('hidden'), false);
    assert.equal(overlay.els.glassPolishingBadge.classList.contains('hidden'), false);
    assert.equal(overlay.els.glassPreviewText.textContent, 'Start Foracort 200');

    overlay.setLiveTypingStyle('direct-in-field');
    assert.equal(overlay.els.glassPreviewStrip.classList.contains('hidden'), true);

    // Amber confidence chips render cleanly (including underscore form formatting: nasal_spray -> nasal spray)
    overlay.showAmberConfidenceChips(
      [
        { from: 'photocaut', candidates: [{ brand: 'Foracort 200', form: 'Rotacaps', score: 0.85 }] },
        { from: 'flowmist', candidates: [{ brand: 'Flomist', form: 'nasal_spray', score: 0.88 }] },
      ],
      { targetEl: target, autoDismissMs: 0 }
    );
    assert.equal(overlay.els.amberChipBar.classList.contains('hidden'), false);
    assert.match(overlay.els.amberChipBar.innerHTML, /photocaut \?/);
    assert.match(overlay.els.amberChipBar.innerHTML, /Foracort 200/);
    assert.match(overlay.els.amberChipBar.innerHTML, /Flomist nasal spray/);
    assert.ok(!overlay.els.amberChipBar.innerHTML.includes('nasal_spray'), 'must replace underscores in dosage form labels');
    overlay.clearAmberConfidenceChips();
    assert.equal(overlay.els.amberChipBar.classList.contains('hidden'), true);
  });

  it('Expanded spoken commands (delete_last_sentence, delete_last_word, replace_phrase, all_caps, insert_template, undo) work on BOTH <textarea> and contenteditable', async () => {
    const overlay = createFakeOverlay();
    const app = new contentMod.OosaiUniversalContentApp({
      overlay,
      sendRuntimeMessage: async () => ({ ok: true }),
    });
    app.pageConfig.allowed = true;

    // ---- A. <textarea> ----
    const ta = createFakeTextarea('Patient has mild fever. Cough for 3 days.');
    globalThis.document = ta.ownerDocument;
    app.lastEditableTarget = ta;

    await app.applyTranscribedChunk('delete last sentence', 'voice-typing');
    assert.equal(ta.value, 'Patient has mild fever.');

    await app.applyTranscribedChunk('undo', 'voice-typing');
    assert.equal(ta.value, 'Patient has mild fever. Cough for 3 days.');

    await app.applyTranscribedChunk('delete last word', 'voice-typing');
    assert.equal(ta.value, 'Patient has mild fever. Cough for 3');

    await app.applyTranscribedChunk('replace mild with high grade', 'voice-typing');
    assert.equal(ta.value, 'Patient has high grade fever. Cough for 3');

    await app.applyTranscribedChunk('all caps stat', 'voice-typing');
    assert.equal(ta.value, 'Patient has high grade fever. Cough for 3 STAT');

    await app.applyTranscribedChunk('insert normal chest template', 'voice-typing');
    assert.match(ta.value, /Chest clear bilaterally, normal vesicular breath sounds/);

    // ---- B. contenteditable ----
    const { ce, doc } = createFakeContentEditable('Abdomen soft. Mild epigastric tenderness.');
    globalThis.document = doc;
    app.lastEditableTarget = ce;
    app.lastEditableSelection = null;

    await app.applyTranscribedChunk('delete last sentence', 'voice-typing');
    assert.equal(ce.textContent, 'Abdomen soft.');

    await app.applyTranscribedChunk('replace soft with distended', 'voice-typing');
    assert.equal(ce.textContent, 'Abdomen distended.');

    await app.applyTranscribedChunk('delete last word', 'voice-typing');
    assert.equal(ce.textContent, 'Abdomen');

    await app.applyTranscribedChunk('insert asthma plan template', 'voice-typing');
    assert.match(ce.textContent, /Advised spacer technique and inhaler compliance/);
  });

  it('Dot-Macro expansion (.chest, .asthma, custom doctor template) works on BOTH <textarea> and contenteditable with single-step Undo', async () => {
    const overlay = createFakeOverlay();
    const app = new contentMod.OosaiUniversalContentApp({
      overlay,
      sendRuntimeMessage: async () => ({ ok: true }),
    });
    app.pageConfig.allowed = true;
    app.templateClient.setTemplates([
      { id: 'custom-1', macro: '.follow', trigger: 'short review', text: 'Review in 5 days with CBC report.', scope: 'personal' },
    ]);

    // 1. <textarea> with .chest + Space
    const ta = createFakeTextarea('Exam: .chest');
    globalThis.document = ta.ownerDocument;
    app.lastEditableTarget = ta;

    let prevented = false;
    const expandedTa = app.handleDotMacroKeydown({
      key: ' ',
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      target: ta,
      preventDefault: () => { prevented = true; },
    });
    assert.equal(expandedTa, true);
    assert.equal(prevented, true);
    assert.equal(
      ta.value,
      'Exam: Chest clear bilaterally, normal vesicular breath sounds, no rhonchi or crepitations. '
    );

    // Single-step Undo restores `.chest`!
    await app.applyTranscribedChunk('undo', 'voice-typing');
    assert.equal(ta.value, 'Exam: .chest');

    // 2. contenteditable with custom roaming `.follow` + Tab
    const { ce, doc } = createFakeContentEditable('Plan: .follow');
    globalThis.document = doc;
    app.lastEditableTarget = ce;

    let cePrevented = false;
    const expandedCe = app.handleDotMacroKeydown({
      key: 'Tab',
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      target: ce,
      preventDefault: () => { cePrevented = true; },
    });
    assert.equal(expandedCe, true);
    assert.equal(cePrevented, true);
    assert.equal(ce.textContent, 'Plan: Review in 5 days with CBC report.');

    // Undo on contenteditable restores `.follow`!
    await app.applyTranscribedChunk('undo', 'voice-typing');
    assert.equal(ce.textContent, 'Plan: .follow');
  });

  it('Cross-branch contracts: shared voiceTemplates return shape, formulary autoApplyThreshold & getTopPromptTerms delegation, and personal template override', async () => {
    const { createTemplateClient } = await import('../../extension/src/content/templateClient.js');
    const { createFormularyClient } = await import('../../extension/src/content/formularyClient.js');

    // 1. `shared/voiceTemplates.js` return shape (`{ matched, template: { text }, startIndex }`, NO top-level `.text`!)
    let voiceCmdCalls = 0;
    let dotMacroCalls = 0;
    const sharedVoiceMod = {
      DEFAULT_VOICE_TEMPLATES: [
        { id: 'dept-chest', macro: '.chest', trigger: 'normal chest', text: 'Dept chest clear.', scope: 'department' },
      ],
      resolveVoiceTemplateByName(name, tpls) {
        return tpls.find((t) => t.trigger === name.toLowerCase() || t.macro === name.toLowerCase()) || null;
      },
      matchVoiceTemplateCommand(rawText, tpls) {
        voiceCmdCalls += 1;
        if (/normal chest/i.test(rawText)) {
          const tpl = tpls.find((t) => t.macro === '.chest');
          return { matched: true, template: tpl, remainderBefore: '', remainderAfter: '' };
        }
        return { matched: false, template: null };
      },
      matchDotMacroAtCaret(before, tpls) {
        dotMacroCalls += 1;
        const idx = before.lastIndexOf('.chest');
        if (idx >= 0 && idx + 6 === before.length) {
          const tpl = tpls.find((t) => t.macro === '.chest');
          return { matched: true, macro: '.chest', startIndex: idx, template: tpl };
        }
        return { matched: false, macro: '', startIndex: -1, template: null };
      },
    };
    const tc = createTemplateClient({
      voiceTemplatesMod: sharedVoiceMod,
      initialTemplates: [
        { id: 'pers-chest', macro: '.chest', trigger: 'normal chest', text: 'Custom personal chest exam.', scope: 'personal' },
      ],
    });

    const cmdHit = tc.matchVoiceCommand('insert normal chest template');
    assert.equal(voiceCmdCalls, 1, 'must delegate to shared/voiceTemplates.js matchVoiceTemplateCommand');
    assert.equal(cmdHit?.text, 'Custom personal chest exam.');

    const dotHit = tc.matchDotMacroAtCaret('Findings: .chest');
    assert.equal(dotMacroCalls, 1, 'must delegate to shared/voiceTemplates.js matchDotMacroAtCaret');
    assert.equal(dotHit?.startOffset, 10, 'must read startIndex from shared/voiceTemplates.js');
    assert.equal(dotHit?.replaceLength, 6);
    assert.equal(dotHit?.text, 'Custom personal chest exam.');

    // Personal override of `.chest` must win in parseV2DictationActions!
    const parsedOverride = contentMod.parseV2DictationActions('insert normal chest template', { templateClient: tc });
    assert.equal(parsedOverride.actions[0]?.type, 'insert_template');
    assert.equal(parsedOverride.actions[0]?.template?.text, 'Custom personal chest exam.');

    // 2. `shared/formularyMatcher.js` `autoApplyThreshold` & `getTopPromptTerms` delegation
    const seenOpts = [];
    const fc = createFormularyClient({
      matcherFactory: () => ({
        size: 7799,
        matchText(text, opts = {}) {
          seenOpts.push({ text, opts });
          if (opts.autoApplyThreshold > 1) {
            return {
              text,
              applied: [],
              suggestions: [{ from: 'foracart', start: 4, end: 12, candidates: [{ brand: 'Foracort', form: 'rotacaps', score: 0.94, isLasa: false }] }],
              elapsedMs: 1.1,
            };
          }
          return { text, applied: [{ from: 'foracart', to: 'Foracort' }], suggestions: [], elapsedMs: 1.0 };
        },
        getTopPromptTerms(spec, lim) {
          return ['Foracort', 'Asthalin', 'Montek LC', 'Flomist'].slice(0, lim);
        },
      }),
    });
    assert.deepEqual(fc.getTopPromptTerms('pulmonology', 3), ['Foracort', 'Asthalin', 'Montek LC']);

    const overlay = createFakeOverlay();
    const app = new contentMod.OosaiUniversalContentApp({
      overlay,
      formularyClient: fc,
      templateClient: tc,
      sendRuntimeMessage: async () => ({ ok: true }),
    });
    const refined = await app._refineTextWithTerminology('Take foracart 200', {
      localOnly: true,
      lowConfidenceWords: [{ word: 'foracart', confidence: 0.42 }],
    });
    const lcCall = seenOpts.find((c) => c.text === 'Tab foracart');
    assert.ok(lcCall, 'must probe lowConfidenceWords against formulary matcher');
    assert.equal(lcCall.opts.autoApplyThreshold, 1.05, 'must pass autoApplyThreshold > 1 so lowConfidenceWords emit suggestions');
    assert.ok(refined.amberSuggestions.some((s) => s.from === 'foracart' && s.candidates[0]?.brand === 'Foracort'));
  });
});

// ---- Suite 4: Service Worker v2.0 Routes, Prefs Broadcast & Chrome SW Size Gate ----

describe('v2.0 Service Worker Routes, Prefs Forwarding & <= 135 KB Chrome Bundle Gate', () => {
  let swDispatch;

  before(async () => {
    const devIdMod = await import('../../extension/src/common/deviceIdentity.js');
    const keyMap = new Map();
    devIdMod.setDeviceKeyStoreForTesting({
      async savePrivateKey(id, key) { keyMap.set(id, key); },
      async loadPrivateKey(id) { return keyMap.get(id) || null; },
    });

    await import('../../extension/src/background/serviceWorker.js');
    assert.ok(swRuntimeListeners.length >= 1, 'serviceWorker.js must register runtime.onMessage listener');
    const listener = swRuntimeListeners[swRuntimeListeners.length - 1];
    swDispatch = (msg, sender = { id: EXT_ID, url: `${EXT_ORIGIN}/options/options.html` }) =>
      new Promise((resolve) => {
        let done = false;
        const keep = listener(msg, sender, (resp) => { done = true; resolve(resp); });
        if (!keep && !done) resolve(undefined);
      });
  });

  after(() => {
    if (origChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = origChrome;
    if (origBrowser === undefined) delete globalThis.browser;
    else globalThis.browser = origBrowser;
    globalThis.fetch = origFetch;
    if (origIndexedDb === undefined) delete globalThis.indexedDB;
    else globalThis.indexedDB = origIndexedDb;
    if (origLocation === undefined) delete globalThis.location;
    else globalThis.location = origLocation;
  });

  beforeEach(() => {
    swLocalStore.clear();
    swManagedStore = {};
    swEmittedRuntime.length = 0;
    swSentTabMsgs.length = 0;
    swLocalStore.set('oosai_it_setup_v1', { serverUrl: 'http://127.0.0.1:8787', enrollmentKey: 'K1', workstationName: 'OPD-01', allowedDomains: [] });
    swLocalStore.set('oosai_auth_session', { authMode: 'WORKSTATION', accessToken: 'jwt-v2', refreshToken: 'ref-v2', expiresAt: Date.now() + 3600_000, backendUrl: 'http://127.0.0.1:8787', device: { deviceId: 'd1', workstationName: 'OPD-01' } });
  });

  it('SYNC_FORMULARY_PACK caches entries with ETag 304 and feeds formularyPromptTerms on START_LIVE_DICTATION', async () => {
    let calls = 0;
    swFetchResponder = async (url, opts) => {
      if (url.endsWith('/api/v1/formulary/pack')) {
        calls += 1;
        if (opts.headers?.['If-None-Match'] === '"form-v2"') {
          return { ok: false, status: 304, headers: { get: () => '"form-v2"' }, json: async () => ({}) };
        }
        return {
          ok: true,
          status: 200,
          headers: { get: () => '"form-v2"' },
          json: async () => ({
            version: 2,
            etag: '"form-v2"',
            count: 2,
            entries: [
              { brand: 'Foracort', generic: 'Formoterol + Budesonide', form: 'Rotacaps', specialty: 'pulmonology' },
              { brand: 'Asthalin', generic: 'Salbutamol', form: 'Inhaler', specialty: 'pulmonology' },
            ],
          }),
        };
      }
      return { ok: false, status: 404, headers: { get: () => '' }, json: async () => ({}) };
    };

    const sync1 = await swDispatch({ type: 'SYNC_FORMULARY_PACK' });
    assert.equal(sync1.ok, true);
    assert.equal(sync1.count, 2);
    assert.equal(sync1.etag, '"form-v2"');
    assert.equal(sync1.entries.length, 2);

    const sync2 = await swDispatch({ type: 'SYNC_FORMULARY_PACK' });
    assert.equal(sync2.ok, true);
    assert.equal(sync2.notModified, true);
    assert.equal(calls, 2);

    // Verify START_LIVE_DICTATION forwards v2 flags + formularyPromptTerms + OFFSCREEN_MIC_HEALTH forwarding
    const offMsgs = [];
    swOffscreenResponder = async (m) => { offMsgs.push(m); return { ok: true, modelId: 'onnx-community/whisper-small' }; };
    const tabSender = { id: EXT_ID, url: 'http://127.0.0.1:4200/opd', tab: { id: 77, url: 'http://127.0.0.1:4200/opd' } };
    const startRes = await swDispatch({ type: 'START_LIVE_DICTATION', mode: 'voice-typing', specialtyPack: 'pulmonology' }, tabSender);
    assert.equal(startRes.ok, true);
    const micStart = offMsgs.find((m) => m.type === 'OFFSCREEN_MIC_START');
    assert.ok(micStart);
    assert.equal(micStart.liveTypingStyle, 'glass-preview');
    assert.equal(micStart.noiseSuppression, true);
    assert.equal(micStart.clinicalLlmEnabled, false);
    assert.ok(micStart.formularyPromptTerms.includes('Foracort'));

    await swDispatch({ type: 'OFFSCREEN_MIC_HEALTH', status: 'noisy', rms: 0.09, snrDb: 4.5, clippedRatio: 0 });
    const healthTabMsg = swSentTabMsgs.find((x) => x.tabId === 77 && x.msg?.event?.kind === 'mic_health');
    assert.ok(healthTabMsg, 'SW must forward OFFSCREEN_MIC_HEALTH to active mic tab');
    assert.equal(healthTabMsg.msg.event.status, 'noisy');
  });

  it('GET/SAVE/DELETE_VOICE_TEMPLATE proxy /api/v1/profiles/:profileId/templates with PIN token & broadcast updates', async () => {
    const seenHeaders = [];
    const templatesDb = [{ id: 1, macro: '.chest', trigger: 'normal chest', text: 'Chest clear.', scope: 'department' }];

    swFetchResponder = async (url, opts) => {
      if (url.endsWith('/api/v1/profiles/select')) {
        return {
          ok: true, status: 200, headers: { get: () => '"p1"' },
          json: async () => ({ ok: true, profileToken: 'tok-pin-99', profile: { profileId: 'dr.v2', displayName: 'Dr. V2', hasPin: true, termsVersion: 1 }, termsVersion: 1, rules: [] }),
        };
      }
      if (url.endsWith('/api/v1/profiles/dr.v2/templates') && (opts.method || 'GET') === 'GET') {
        seenHeaders.push(opts.headers?.['X-OOSAI-Profile-Token']);
        return { ok: true, status: 200, headers: { get: () => '"t1"' }, json: async () => ({ profileId: 'dr.v2', etag: '"t1"', templates: templatesDb }) };
      }
      if (url.endsWith('/api/v1/profiles/dr.v2/templates') && opts.method === 'POST') {
        seenHeaders.push(opts.headers?.['X-OOSAI-Profile-Token']);
        const body = JSON.parse(opts.body);
        const created = { id: 42, macro: body.macro, trigger: body.trigger, text: body.text, scope: 'personal' };
        templatesDb.push(created);
        return { ok: true, status: 201, headers: { get: () => '"t2"' }, json: async () => ({ ok: true, template: created, templates: templatesDb }) };
      }
      if (url.endsWith('/api/v1/profiles/dr.v2/templates/42') && opts.method === 'DELETE') {
        seenHeaders.push(opts.headers?.['X-OOSAI-Profile-Token']);
        const idx = templatesDb.findIndex((t) => t.id === 42);
        if (idx >= 0) templatesDb.splice(idx, 1);
        return { ok: true, status: 200, headers: { get: () => '"t3"' }, json: async () => ({ ok: true, deletedTemplateId: 42, templates: templatesDb }) };
      }
      return { ok: false, status: 404, headers: { get: () => '' }, json: async () => ({}) };
    };

    const sel = await swDispatch({ type: 'SELECT_DOCTOR_PROFILE', profileId: 'dr.v2', pin: '1234' });
    assert.equal(sel.ok, true);

    const g1 = await swDispatch({ type: 'GET_VOICE_TEMPLATES' });
    assert.equal(g1.ok, true);
    assert.equal(g1.templates.length, 1);

    const s1 = await swDispatch({ type: 'SAVE_VOICE_TEMPLATE', template: { trigger: 'copd plan', macro: '.copd', text: 'Start Foracort 200 BD.' } });
    assert.equal(s1.ok, true);
    assert.equal(s1.templates.length, 2);
    assert.ok(swSentTabMsgs.some((m) => m.msg?.type === 'OOSAI_VOICE_TEMPLATES_UPDATED'));

    const d1 = await swDispatch({ type: 'DELETE_VOICE_TEMPLATE', templateId: 42 });
    assert.equal(d1.ok, true);
    assert.equal(d1.templates.length, 1);
    assert.deepEqual(seenHeaders, ['tok-pin-99', 'tok-pin-99', 'tok-pin-99']);
  });

  it('SAVE_USER_PREFS & SWITCH_STT_MODEL persist/broadcast v2 prefs and resolve v2 profiles cleanly', async () => {
    const offCalls = [];
    swOffscreenResponder = async (m) => {
      offCalls.push(m);
      if (m.type === 'OFFSCREEN_PROBE_HARDWARE') return { ok: true, hardware: { webgpuAvailable: true, shaderF16: true, optimalWasmThreads: 4 } };
      if (m.type === 'OFFSCREEN_SWITCH_STT') return { ok: true, sttReady: true, modelId: m.modelId, runtimeBackend: 'webgpu', sttThreads: 1 };
      return { ok: true };
    };

    const prefRes = await swDispatch({
      type: 'SAVE_USER_PREFS',
      prefs: { liveTypingStyle: 'direct-in-field', noiseSuppression: false, clinicalLlmEnabled: true },
    });
    assert.equal(prefRes.ok, true);
    assert.equal(prefRes.prefs.liveTypingStyle, 'direct-in-field');
    assert.equal(prefRes.prefs.noiseSuppression, false);
    assert.equal(prefRes.prefs.clinicalLlmEnabled, true);
    assert.ok(swSentTabMsgs.some((m) => m.msg?.type === 'OOSAI_V2_PREFS_UPDATED'));
    assert.ok(offCalls.some((m) => m.type === 'OFFSCREEN_SET_CONFIG' && m.liveTypingStyle === 'direct-in-field'));

    const swRes = await swDispatch({
      type: 'SWITCH_STT_MODEL',
      prefs: { modelProfile: 'v2-pro-webgpu' },
    });
    assert.equal(swRes.ok, true);
    assert.equal(swRes.profileId, 'v2-pro-webgpu');
    assert.equal(swRes.modelId, 'istupakov/parakeet-tdt-0.6b-v2-onnx');

    // Also verify v2-pro-webgpu cleanly steps down to v2-standard-cpu when WebGPU is unavailable
    swOffscreenResponder = async (m) => {
      if (m.type === 'OFFSCREEN_PROBE_HARDWARE') return { ok: true, hardware: { webgpuAvailable: false, optimalWasmThreads: 4 } };
      if (m.type === 'OFFSCREEN_SWITCH_STT') return { ok: true, sttReady: true, modelId: m.modelId, runtimeBackend: 'wasm', sttThreads: 4 };
      return { ok: true };
    };
    await swDispatch({ type: 'PROBE_HARDWARE' });
    const cpuStepDown = await swDispatch({
      type: 'SWITCH_STT_MODEL',
      prefs: { modelProfile: 'v2-pro-webgpu' },
    });
    assert.equal(cpuStepDown.ok, true);
    assert.equal(cpuStepDown.profileId, 'v2-standard-cpu');
    assert.equal(cpuStepDown.modelId, 'onnx-community/whisper-small');
  });

  it('SECURITY: locked enterprise managed v1 modelProfile cannot be bypassed by user-stored v2ModelProfile', async () => {
    // User previously saved v2-pro-webgpu in local storage
    await swDispatch({ type: 'SAVE_USER_PREFS', prefs: { modelProfile: 'v2-pro-webgpu' } });

    // Enterprise IT policy locks workstation to v1 standard-cpu
    swManagedStore = { modelProfile: 'standard-cpu', lockModelProfile: true };
    const optState = await swDispatch({ type: 'GET_OPTIONS_STATE' });
    assert.equal(optState.ok, true);
    assert.equal(optState.modelProfileLocked, true);
    assert.equal(optState.modelProfile, 'standard-cpu', 'user v2ModelProfile MUST NOT override locked managed v1 profile');

    // Conversely, when IT itself sets managed v2-pro-webgpu, it IS respected
    swManagedStore = { modelProfile: 'v2-pro-webgpu', lockModelProfile: true };
    const optV2Managed = await swDispatch({ type: 'GET_OPTIONS_STATE' });
    assert.equal(optV2Managed.ok, true);
    assert.equal(optV2Managed.modelProfile, 'v2-pro-webgpu');
  });
});

// ---- Suite 5: Chrome SW <= 135 KB Bundle Gate, Schema & UI Wiring ----

describe('v2.0 Build Gate (Chrome SW <= 135 KB), Managed Schema & Options/Popup UI', () => {
  it('Chrome extension/dist/chrome/background/serviceWorker.js bundle size is strictly <= 135 KB', () => {
    const swPath = path.join(ROOT, 'extension', 'dist', 'chrome', 'background', 'serviceWorker.js');
    assert.ok(fs.existsSync(swPath), 'Chrome serviceWorker.js must exist after npm run build');
    const bytes = fs.statSync(swPath).size;
    const kb = bytes / 1024;
    assert.ok(kb <= 135, `Chrome serviceWorker.js must be <= 135 KB (measured ${kb.toFixed(2)} KB)`);
  });

  it('managed_schema.json, build-extension.mjs, options & popup include all v2.0 controls & invariants', () => {
    const schema = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension/manifests/managed_schema.json'), 'utf8'));
    assert.deepEqual(schema.properties.liveTypingStyle.enum, ['glass-preview', 'direct-in-field']);
    assert.equal(schema.properties.noiseSuppression.type, 'boolean');
    assert.equal(schema.properties.clinicalLlmEnabled.type, 'boolean');
    assert.equal(schema.properties.maxClientModelBudgetMB.maximum, 1536);
    for (const p of ['v2-pro-webgpu', 'v2-accent-webgpu', 'v2-standard-cpu', 'v2-lite-cpu']) {
      assert.ok(schema.properties.modelProfile.enum.includes(p), `managed_schema modelProfile missing ${p}`);
    }

    const buildSrc = fs.readFileSync(path.join(ROOT, 'scripts/build-extension.mjs'), 'utf8');
    assert.ok(buildSrc.includes('llmWorker.js'), 'build-extension.mjs must conditionally bundle llmWorker.js');

    const optHtml = fs.readFileSync(path.join(ROOT, 'extension/src/options/options.html'), 'utf8');
    const optJs = fs.readFileSync(path.join(ROOT, 'extension/src/options/options.js'), 'utf8');
    for (const tok of [
      'data-testid="oosai-v2-profile-cards"',
      'data-testid="oosai-live-typing-style"',
      'data-testid="oosai-noise-suppression"',
      'data-testid="oosai-clinical-llm-enabled"',
      'data-testid="oosai-llm-eligibility-badge"',
      'data-testid="oosai-formulary-card"',
      'data-testid="oosai-sync-formulary-btn"',
      'data-testid="oosai-templates-card"',
      'data-testid="oosai-tpl-add-btn"',
    ]) {
      assert.ok(optHtml.includes(tok), `options.html missing ${tok}`);
    }
    for (const tok of ['SYNC_FORMULARY_PACK', 'GET_VOICE_TEMPLATES', 'SAVE_VOICE_TEMPLATE', 'DELETE_VOICE_TEMPLATE', 'Parakeet-TDT-0.6B']) {
      assert.ok(optJs.includes(tok), `options.js missing ${tok}`);
    }

    const popHtml = fs.readFileSync(path.join(ROOT, 'extension/src/popup/popup.html'), 'utf8');
    const popJs = fs.readFileSync(path.join(ROOT, 'extension/src/popup/popup.js'), 'utf8');
    assert.ok(popHtml.includes('data-testid="oosai-popup-v2-status"'));
    assert.ok(popJs.includes('Parakeet-TDT-0.6B'));
  });
});
