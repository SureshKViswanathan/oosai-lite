import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import vm from 'node:vm';
import { DatabaseSync } from 'node:sqlite';

import {
  DEFAULT_TERM_CORRECTIONS,
  applyTermCorrections,
  buildWhisperVocabularyPrompt,
  formatTermCorrectionsText,
  mergeTermCorrections,
  normalizeTermCorrectionList,
  parseTermCorrectionsText,
} from '../../shared/termCorrections.js';
import {
  DictationActionType,
  applyActionsToPlainText,
  computeTextEditPlan,
  parseDictationCommands,
} from '../../shared/dictationCommands.js';
import {
  deleteLastInsertedFromEditable,
  extractFragmentTextWithNewlines,
  findDeepActiveEditable,
  getTextBeforeCursor,
  insertTextIntoEditable,
  isEditableElement,
} from '../../shared/textInsertion.js';
import {
  domainToMatchPatterns,
  isAllowedEmrHost,
  normalizeAllowedDomainEntry,
  normalizeAllowedDomainsList,
} from '../../shared/networkGuard.js';
import {
  loadEffectiveConfig,
  resetPreconfiguredCacheForTesting,
  saveManualItSetup,
  saveUserPrefs,
} from '../../extension/src/common/policyConfig.js';
import { createBackendServer } from '../../backend/src/server.js';
import { verifyAuditChain } from '../../backend/src/audit.js';
import { createOneHealthSandbox } from '../../scripts/onehealth-sandbox.mjs';
import { buildPreconfiguredLanPackages, renderDownloadPortalHtml, startLanStack } from '../../scripts/start-lan.mjs';
import { AUDIO_DIR, DEMO_SCRIPTS } from '../e2e/generate-test-audio.mjs';

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createEcdsaKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const publicKeyJwk = publicKey.export({ format: 'jwk' });
  const sign = (message) =>
    crypto.sign('sha256', Buffer.from(message, 'utf8'), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64');
  return { publicKeyJwk, sign };
}

describe('Term Corrections & Whisper Vocabulary Prompt', () => {
  it('applies starter radiology & medical corrections while preserving sentence casing and acronyms', () => {
    const r1 = applyTermCorrections(
      'Moderate right plural effusion and small apical new mo thorax with mild cardio megaly. Spo 2 is 98 percent.'
    );
    assert.equal(
      r1.text,
      'Moderate right pleural effusion and small apical pneumothorax with mild cardiomegaly. SpO2 is 98 percent.'
    );
    assert.equal(r1.appliedCount, 4);

    // Sentence-initial capitalization preserved
    const r2 = applyTermCorrections('Plural effusion noted bilaterally. New mo thorax ruled out.');
    assert.equal(r2.text, 'Pleural effusion noted bilaterally. Pneumothorax ruled out.');
    assert.equal(r2.appliedCount, 2);

    // Empty / no-match input safe
    const r3 = applyTermCorrections('');
    assert.equal(r3.text, '');
    assert.equal(r3.appliedCount, 0);
  });

  it('merges correction layers in precedence order and supports disabling inherited rules', () => {
    const merged = mergeTermCorrections(
      DEFAULT_TERM_CORRECTIONS,
      [{ from: 'plural effusion', to: 'bilateral pleural effusion' }, { from: 'lung nodule', to: 'pulmonary nodule' }],
      [{ from: 'plural effusion', to: 'pleural effusion' }],
      [{ from: 'new monia', to: '' }, { from: 'hep B', to: 'Hepatitis B' }]
    );

    const r1 = applyTermCorrections('Plural effusion with lung nodule and hep B and new monia.', merged);
    assert.equal(r1.text, 'Pleural effusion with pulmonary nodule and Hepatitis B and new monia.');
  });

  it('round-trips multiline rules text and builds bounded Whisper vocabulary prompt', () => {
    const text = '# comment\nplural effusion => pleural effusion\nnew mo thorax -> pneumothorax\ncardio megaly = cardiomegaly\n';
    const parsed = parseTermCorrectionsText(text);
    assert.equal(parsed.length, 3);
    assert.equal(formatTermCorrectionsText(parsed), 'plural effusion => pleural effusion\nnew mo thorax => pneumothorax\ncardio megaly => cardiomegaly');

    const prompt = buildWhisperVocabularyPrompt(DEFAULT_TERM_CORRECTIONS, 220);
    assert.ok(prompt.length <= 220, `Prompt exceeded cap: ${prompt.length}`);
    assert.match(prompt, /pleural effusion/i);
    assert.match(prompt, /pneumothorax/i);

    assert.deepEqual(normalizeTermCorrectionList(null), []);
  });
});

describe('General Dictation Spoken Command Parser & Edit Planner', () => {
  it('parses all supported spoken commands and applies term corrections cleanly', () => {
    const parsed = parseDictationCommands(
      'Bilateral lungs are clear full stop new paragraph no plural effusion comma no new mo thorax period Is there follow up question mark new line Stop dictation.',
      { termCorrections: DEFAULT_TERM_CORRECTIONS }
    );

    assert.equal(parsed.hasStopCommand, true);
    assert.equal(parsed.correctionCount, 2);
    assert.ok(parsed.commandCount >= 6);

    const history = [];
    const applied = applyActionsToPlainText('', parsed.actions, history);
    assert.equal(
      applied.text,
      'Bilateral lungs are clear.\n\nNo pleural effusion, no pneumothorax. Is there follow up?\n'
    );
  });

  it('protects medical/English uses of "period" from becoming punctuation', () => {
    const p1 = parseDictationCommands('Symptoms persisted for a period of three days. Menstrual period was normal.');
    assert.equal(p1.commandCount, 0);
    assert.equal(p1.actions.length, 1);
    assert.match(p1.actions[0].text, /a period of three days/i);
    assert.match(p1.actions[0].text, /Menstrual period was normal/i);

    const p2 = parseDictationCommands('No acute cardiopulmonary disease period');
    assert.equal(p2.commandCount, 1);
    const out = applyActionsToPlainText('', p2.actions, []);
    assert.equal(out.text, 'No acute cardiopulmonary disease.');

    // OBG / clinical possessive & verb contexts around "period"
    const p3 = parseDictationCommands('Her period started yesterday. Last period was normal.');
    assert.equal(p3.commandCount, 0);
    assert.match(p3.actions[0].text, /Her period started yesterday/i);
    assert.match(p3.actions[0].text, /Last period was normal/i);
  });

  it('handles standalone, inline, repeated, punctuation-coalesced, and empty-history "scratch that" commands', () => {
    const history = [];
    // Empty history -> safe noop
    const emptyPlan = computeTextEditPlan('Existing note.', { type: DictationActionType.SCRATCH }, history);
    assert.equal(emptyPlan.op, 'noop');

    // Progressive insertions followed by standalone scratch that
    let state = applyActionsToPlainText('', parseDictationCommands('Heart size is normal.').actions, history);
    state = applyActionsToPlainText(state.text, parseDictationCommands('Mild wrong phrase full stop').actions, history);
    assert.equal(state.text, 'Heart size is normal. Mild wrong phrase.');

    // Single "scratch that" removes BOTH " Mild wrong phrase" AND its spoken "full stop" "."!
    state = applyActionsToPlainText(state.text, parseDictationCommands('Scratch that.').actions, history);
    assert.equal(state.text, 'Heart size is normal.');
    assert.equal(state.scratchedCount, 1);

    // Punctuation replacement trims prior history entry so repeated "scratch that" never mismatches!
    state = applyActionsToPlainText(state.text, parseDictationCommands('Any chest pain.').actions, history);
    state = applyActionsToPlainText(state.text, parseDictationCommands('Question mark.').actions, history);
    assert.equal(state.text, 'Heart size is normal. Any chest pain?');
    state = applyActionsToPlainText(state.text, parseDictationCommands('Scratch that.').actions, history);
    assert.equal(state.text, 'Heart size is normal. Any chest pain');
    state = applyActionsToPlainText(state.text, parseDictationCommands('Scratch that.').actions, history);
    assert.equal(state.text, 'Heart size is normal.');

    // Inline scratch that inside a single utterance
    const inline = parseDictationCommands('Left lower lobe infiltrate. Scratch that. Lungs are clear.');
    const inlineRes = applyActionsToPlainText(state.text, inline.actions, history);
    assert.equal(inlineRes.text, 'Heart size is normal. Lungs are clear.');

    // Single-line <input> normalizes spoken "new line" to a space (never "\n")
    const nlParsed = parseDictationCommands('Chest CT new line with contrast');
    const nlSingle = applyActionsToPlainText('', nlParsed.actions, [], { singleLine: true });
    assert.equal(nlSingle.text, 'Chest CT with contrast');
  });

  it('avoids duplicate punctuation when Whisper emits periods before spoken punctuation commands', () => {
    const parsed = parseDictationCommands('No fracture. Full stop. Any tenderness. Question mark.');
    const res = applyActionsToPlainText('', parsed.actions, []);
    assert.equal(res.text, 'No fracture. Any tenderness?');
    assert.ok(!res.text.includes('..'));
    assert.ok(!res.text.includes('.?'));
  });
});

describe('Framework-Safe Text Insertion & Scratch-That Helpers', () => {
  function createMockInputElement(tagName = 'TEXTAREA', { initialValue = '', execCommandSucceeds = true, reactControlled = false } = {}) {
    let rawVal = initialValue;
    const events = [];
    let trackerVal = initialValue;
    const proto = {};
    Object.defineProperty(proto, 'value', {
      configurable: true,
      get() { return rawVal; },
      set(v) { rawVal = String(v); },
    });

    const mockWin = {
      HTMLTextAreaElement: { prototype: proto },
      HTMLInputElement: { prototype: proto },
      InputEvent: class MockInputEvent {
        constructor(type, init = {}) {
          this.type = type;
          this.bubbles = Boolean(init.bubbles);
          this.inputType = init.inputType || '';
          this.data = init.data ?? null;
        }
      },
      Event: class MockEvent {
        constructor(type, init = {}) {
          this.type = type;
          this.bubbles = Boolean(init.bubbles);
        }
      },
      focus() {},
    };

    const el = Object.create(proto);
    el.nodeType = 1;
    el.tagName = tagName;
    el.type = tagName === 'INPUT' ? 'text' : undefined;
    el.disabled = false;
    el.readOnly = false;
    el.isConnected = true;
    el.selectionStart = initialValue.length;
    el.selectionEnd = initialValue.length;
    el.setSelectionRange = (s, e) => {
      el.selectionStart = s;
      el.selectionEnd = e;
    };
    el.focus = () => {
      mockDoc.activeElement = el;
    };
    el.dispatchEvent = (ev) => {
      events.push(ev);
      if (reactControlled && ev.type === 'input' && rawVal !== trackerVal) {
        el.reactOnChangeCalls.push(rawVal);
        trackerVal = rawVal;
      }
      return true;
    };
    el.reactOnChangeCalls = [];

    if (reactControlled) {
      el._valueTracker = {
        getValue: () => trackerVal,
        setValue: (v) => { trackerVal = String(v); },
      };
      // React overrides instance `.value` setter to keep tracker in sync when React sets value
      Object.defineProperty(el, 'value', {
        configurable: true,
        get() { return rawVal; },
        set(v) {
          rawVal = String(v);
          trackerVal = rawVal;
        },
      });
    }

    const mockDoc = {
      activeElement: null,
      defaultView: mockWin,
      execCommand(cmd, _ui, arg) {
        if (!execCommandSucceeds) return false;
        if (cmd === 'insertText') {
          const s = el.selectionStart;
          const e = el.selectionEnd;
          rawVal = rawVal.slice(0, s) + String(arg) + rawVal.slice(e);
          el.selectionStart = el.selectionEnd = s + String(arg).length;
          el.dispatchEvent(new mockWin.InputEvent('input', { bubbles: true, inputType: 'insertText', data: String(arg) }));
          return true;
        }
        if (cmd === 'delete') {
          const s = el.selectionStart;
          const e = el.selectionEnd;
          rawVal = rawVal.slice(0, s) + rawVal.slice(e);
          el.selectionStart = el.selectionEnd = s;
          el.dispatchEvent(new mockWin.InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
          return true;
        }
        return false;
      },
    };
    el.ownerDocument = mockDoc;
    return { el, mockDoc, events };
  }

  it('inserts and scratches text via execCommand first and via React-safe native setter fallback', () => {
    // 1. Primary execCommand path (preserves native Ctrl+Z + triggers React onChange)
    const r1 = createMockInputElement('TEXTAREA', { initialValue: 'Findings:', execCommandSucceeds: true, reactControlled: true });
    const ins1 = insertTextIntoEditable(r1.el, ' Lungs are clear.', { topDoc: r1.mockDoc });
    assert.equal(ins1.ok, true);
    assert.equal(ins1.method, 'execCommand');
    assert.equal(r1.el.value, 'Findings: Lungs are clear.');
    assert.deepEqual(r1.el.reactOnChangeCalls, ['Findings: Lungs are clear.']);

    const del1 = deleteLastInsertedFromEditable(r1.el, ' Lungs are clear.', { topDoc: r1.mockDoc });
    assert.equal(del1.ok, true);
    assert.equal(del1.method, 'execCommand');
    assert.equal(r1.el.value, 'Findings:');

    // 2. Fallback nativeSetter path when execCommand returns false (still notifies React _valueTracker!)
    const r2 = createMockInputElement('TEXTAREA', { initialValue: 'Impression:', execCommandSucceeds: false, reactControlled: true });
    const ins2 = insertTextIntoEditable(r2.el, ' Normal study.', { topDoc: r2.mockDoc });
    assert.equal(ins2.ok, true);
    assert.equal(ins2.method, 'nativeSetter');
    assert.equal(r2.el.value, 'Impression: Normal study.');
    assert.deepEqual(r2.el.reactOnChangeCalls, ['Impression: Normal study.']);
    assert.ok(r2.events.some((e) => e.type === 'beforeinput'));
    assert.ok(r2.events.some((e) => e.type === 'input'));
    assert.ok(r2.events.some((e) => e.type === 'change'));
  });

  it('rejects non-editable / password / overlay elements and resolves same-origin iframe activeElement', () => {
    assert.equal(isEditableElement({ nodeType: 1, tagName: 'INPUT', type: 'password' }), false);
    assert.equal(isEditableElement({ nodeType: 1, tagName: 'INPUT', type: 'text', readOnly: true }), false);
    assert.equal(isEditableElement({ nodeType: 1, tagName: 'TEXTAREA', disabled: true }), false);
    assert.equal(isEditableElement({ nodeType: 1, tagName: 'TEXTAREA', parentNode: { id: 'oosai-lite-overlay-root' } }), false);
    assert.equal(isEditableElement({ nodeType: 1, tagName: 'DIV', isContentEditable: true }), true);

    const innerEditor = { nodeType: 1, tagName: 'DIV', isContentEditable: true };
    const topDoc = {
      activeElement: {
        tagName: 'IFRAME',
        contentDocument: { activeElement: innerEditor, body: {} },
      },
    };
    assert.equal(findDeepActiveEditable(topDoc), innerEditor);

    // Preserves block & <br> newlines when reading text before cursor in contenteditable editors!
    const brEmptyBlock = { nodeType: 1, tagName: 'BR', parentNode: null };
    const divEmptyLine = { nodeType: 1, tagName: 'DIV', childNodes: [brEmptyBlock] };
    brEmptyBlock.parentNode = divEmptyLine;
    const divCaretBlock = { nodeType: 1, tagName: 'DIV', childNodes: [] };
    const fragChromeParagraph = {
      nodeType: 11,
      childNodes: [
        { nodeType: 3, nodeValue: 'Findings' },
        divEmptyLine,
        divCaretBlock,
      ],
    };
    const extracted = extractFragmentTextWithNewlines(fragChromeParagraph);
    assert.equal(extracted, 'Findings\n\n');
    const nextPlan = computeTextEditPlan(extracted, { type: DictationActionType.TEXT, text: 'lungs are clear' }, []);
    assert.equal(nextPlan.text, 'Lungs are clear', 'Text after contenteditable paragraph break must be capitalized with zero leading space');

    // Saved selection is restored BEFORE el.focus() when form control was blurred
    const blurred = createMockInputElement('TEXTAREA', { initialValue: 'Hello World', execCommandSucceeds: true });
    blurred.el.selectionStart = 11;
    blurred.el.selectionEnd = 11;
    blurred.mockDoc.activeElement = null;
    assert.equal(
      getTextBeforeCursor(blurred.el, { savedSelection: { type: 'form', target: blurred.el, start: 5, end: 5 } }),
      'Hello'
    );
    const midIns = insertTextIntoEditable(blurred.el, ' Clinical', {
      savedSelection: { type: 'form', target: blurred.el, start: 5, end: 5 },
      topDoc: blurred.mockDoc,
    });
    assert.equal(midIns.ok, true);
    assert.equal(blurred.el.value, 'Hello Clinical World');
  });
});

describe('Managed Policy Precedence, Allowed Domains, Device-Only Auth & LAN Sandbox', () => {
  it('validates allowedDomains strictly and rejects over-broad public wildcards', () => {
    assert.equal(normalizeAllowedDomainEntry('pacs.vendor.com'), 'pacs.vendor.com');
    assert.equal(normalizeAllowedDomainEntry('https://rad.hospital.org:8443/viewer'), 'rad.hospital.org');
    assert.equal(normalizeAllowedDomainEntry('*.cloudrad.org'), '*.cloudrad.org');
    assert.equal(normalizeAllowedDomainEntry('*'), null);
    assert.equal(normalizeAllowedDomainEntry('*.com'), null);
    assert.equal(normalizeAllowedDomainEntry('<all_urls>'), null);

    const list = normalizeAllowedDomainsList(['pacs.vendor.com', '*', '*.com', '*.cloudrad.org']);
    assert.deepEqual(list, ['pacs.vendor.com', '*.cloudrad.org']);
    assert.deepEqual(domainToMatchPatterns('pacs.vendor.com'), ['https://pacs.vendor.com/*', 'http://pacs.vendor.com/*']);

    assert.equal(isAllowedEmrHost('pacs.vendor.com', list), true);
    assert.equal(isAllowedEmrHost('eu.cloudrad.org', list), true);
    assert.equal(isAllowedEmrHost('news.example.com', list), false);
    assert.equal(isAllowedEmrHost('10.20.30.40', []), true);
    assert.equal(isAllowedEmrHost('radiology.intranet', []), true);
  });

  it('prefers storage.managed enterprise policy over manual IT setup in policyConfig.js', async () => {
    const prevChrome = globalThis.chrome;
    const prevBrowser = globalThis.browser;
    const localStore = {};
    let managedStore = {};

    delete globalThis.browser;
    globalThis.chrome = {
      runtime: { id: 'test-ext', getURL: () => '' },
      storage: {
        local: {
          get: (keys, cb) => {
            const out = {};
            const list = Array.isArray(keys) ? keys : Object.keys(localStore);
            for (const k of list) if (k in localStore) out[k] = localStore[k];
            cb(out);
          },
          set: (items, cb) => {
            Object.assign(localStore, items);
            cb?.();
          },
        },
        managed: {
          get: (_keys, cb) => cb({ ...managedStore }),
        },
      },
    };
    resetPreconfiguredCacheForTesting();

    try {
      // Unconfigured initially
      let cfg = await loadEffectiveConfig();
      assert.equal(cfg.configured, false);
      assert.equal(cfg.whisperModel, 'Xenova/whisper-base.en');

      // Manual IT setup works when unmanaged
      await saveManualItSetup({
        serverUrl: 'http://10.10.1.5:8787',
        enrollmentKey: 'MANUAL-KEY-123456',
        workstationName: 'RAD-MANUAL-01',
        allowedDomains: ['pacs.vendor.com'],
      });
      await saveUserPrefs({ defaultMode: 'dictation-panel' });
      cfg = await loadEffectiveConfig();
      assert.equal(cfg.configured, true);
      assert.equal(cfg.policySource, 'manual');
      assert.equal(cfg.isManaged, false);
      assert.equal(cfg.serverUrl, 'http://10.10.1.5:8787');
      assert.equal(cfg.defaultMode, 'dictation-panel');

      // Enterprise storage.managed overrides manual IT setup AND is authoritative for allowedDomains!
      managedStore = {
        serverUrl: 'http://10.20.30.40:8787',
        enrollmentKey: 'GPO-MANAGED-KEY-9999',
        workstationName: 'RAD-GPO-09',
        allowedDomains: ['cloud.pacs-vendor.org'],
        whisperModel: 'Xenova/whisper-tiny.en',
        termCorrections: [{ from: 'myo carditis', to: 'myocarditis' }],
      };
      cfg = await loadEffectiveConfig();
      assert.equal(cfg.configured, true);
      assert.equal(cfg.policySource, 'managed');
      assert.equal(cfg.isManaged, true);
      assert.equal(cfg.serverUrl, 'http://10.20.30.40:8787');
      assert.equal(cfg.workstationName, 'RAD-GPO-09');
      assert.deepEqual(cfg.allowedDomains, ['cloud.pacs-vendor.org'], 'Managed policy allowedDomains must not union stale manual local domains');
      assert.ok(cfg.effectiveTermCorrections.some((t) => t.to === 'myocarditis'));

      // Partial managed policy (e.g. termCorrections only, no serverUrl) still applies cleanly!
      managedStore = {
        termCorrections: [{ from: 'sub carinal', to: 'subcarinal' }],
      };
      cfg = await loadEffectiveConfig();
      assert.equal(cfg.policySource, 'manual');
      assert.ok(cfg.effectiveTermCorrections.some((t) => t.to === 'subcarinal'));
    } finally {
      if (prevChrome === undefined) delete globalThis.chrome;
      else globalThis.chrome = prevChrome;
      if (prevBrowser !== undefined) globalThis.browser = prevBrowser;
      resetPreconfiguredCacheForTesting();
    }
  });

  it('supports passwordless device-only workstation auth, terms API, PHI-free dictation audit, admin revocation & legacy DB migration', async () => {
    const tmp = makeTmpDir('oosai-device-auth-');
    const dbPath = path.join(tmp, 'legacy.sqlite');

    // Create a legacy DB where devices.user_id is NOT NULL to prove migration succeeds without data loss
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        doctor_id INTEGER,
        doctor_name TEXT NOT NULL,
        department TEXT,
        role TEXT NOT NULL DEFAULT 'DOCTOR',
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );
      CREATE TABLE devices (
        device_id TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL,
        username TEXT NOT NULL,
        workstation_name TEXT NOT NULL,
        browser_family TEXT NOT NULL,
        browser_version TEXT NOT NULL,
        browser_fingerprint TEXT NOT NULL,
        extension_id TEXT,
        extension_version TEXT,
        public_key_jwk TEXT,
        status TEXT NOT NULL DEFAULT 'ACTIVE',
        first_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        last_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        revoked_at TEXT,
        FOREIGN KEY (user_id) REFERENCES users(id)
      );
      CREATE TABLE refresh_tokens (
        token_hash TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL,
        device_id TEXT NOT NULL,
        browser_fingerprint TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        revoked INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      );
    `);
    legacy.close();

    const app = createBackendServer({
      port: 0,
      dataDir: tmp,
      dbPath,
      seedDemoUsers: true,
    });
    await app.start();
    const baseUrl = `http://127.0.0.1:${app.server.address().port}`;

    try {
      const kp = createEcdsaKeyPair();
      const deviceId = 'ws-rad-001';
      const fp = 'fp-rad-chrome-001';
      const nonce1 = 'n-1';

      // 1. Missing enrollment key rejected (403)
      const badEnroll = await fetch(`${baseUrl}/api/v1/auth/device`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deviceId,
          workstationName: 'RAD-VIEW-01',
          browserFamily: 'Chrome',
          browserVersion: '136.0',
          browserFingerprint: fp,
          publicKeyJwk: kp.publicKeyJwk,
          attestationNonce: nonce1,
          attestationSignature: kp.sign(`${deviceId}:${nonce1}`),
        }),
      });
      assert.equal(badEnroll.status, 403);

      // 2. Valid enrollment key + ECDSA attestation succeeds with NO doctor password!
      const enrollRes = await fetch(`${baseUrl}/api/v1/auth/device`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deviceId,
          workstationName: 'RAD-VIEW-01',
          browserFamily: 'Chrome',
          browserVersion: '136.0',
          browserFingerprint: fp,
          publicKeyJwk: kp.publicKeyJwk,
          enrollmentKey: 'ONEHEALTH-INTRANET-2026',
          attestationNonce: nonce1,
          attestationSignature: kp.sign(`${deviceId}:${nonce1}`),
        }),
      });
      assert.equal(enrollRes.status, 200);
      const enrolled = await enrollRes.json();
      assert.equal(enrolled.authMode, 'WORKSTATION');
      assert.equal(enrolled.user, null);
      assert.ok(enrolled.accessToken);
      assert.ok(enrolled.refreshToken);

      const wsHeaders = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${enrolled.accessToken}`,
        'X-OOSAI-Device-Id': deviceId,
        'X-OOSAI-Browser-Fingerprint': fp,
        'X-OOSAI-Browser': 'Chrome/136.0',
      };

      // 3. Workstation token can access /auth/me, /masters/bundle, /terms, and /audit/events
      const me = await fetch(`${baseUrl}/api/v1/auth/me`, { headers: wsHeaders });
      assert.equal(me.status, 200);
      assert.equal((await me.json()).authMode, 'WORKSTATION');

      const masters = await fetch(`${baseUrl}/api/v1/masters/bundle`, { headers: wsHeaders });
      assert.equal(masters.status, 200);
      assert.ok((await masters.json()).prescriptions.length > 0);

      const termsGet = await fetch(`${baseUrl}/api/v1/terms`, { headers: wsHeaders });
      assert.equal(termsGet.status, 200);

      // 4. Workstation token is STRICTLY DENIED on ADMIN endpoints
      for (const adminPath of ['/api/v1/audit/summary', '/api/v1/devices', '/api/v1/users']) {
        const denied = await fetch(`${baseUrl}${adminPath}`, { headers: wsHeaders });
        assert.equal(denied.status, 403, `Workstation token must be forbidden on ${adminPath}`);
      }
      const deniedTermsPut = await fetch(`${baseUrl}/api/v1/terms`, {
        method: 'PUT',
        headers: wsHeaders,
        body: JSON.stringify({ terms: [{ from: 'a', to: 'b' }] }),
      });
      assert.equal(deniedTermsPut.status, 403);

      // 5. Workstation audit accepts dictation metrics & rejects transcript text!
      const okAudit = await fetch(`${baseUrl}/api/v1/audit/events`, {
        method: 'POST',
        headers: wsHeaders,
        body: JSON.stringify({
          events: [
            {
              eventType: 'DICTATION_STARTED',
              emrHost: 'pacs.hospital.local',
              metadata: { mode: 'voice-typing', source: 'hotkey', model: 'whisper-base.en', targetKind: 'textarea' },
            },
            {
              eventType: 'TEXT_INSERTED',
              emrHost: 'pacs.hospital.local',
              latencyMs: 420,
              metadata: { mode: 'voice-typing', insertedChars: 142, commandCount: 2, correctionCount: 1, targetKind: 'textarea' },
            },
            {
              eventType: 'DICTATION_STOPPED',
              emrHost: 'pacs.hospital.local',
              metadata: { mode: 'voice-typing', durationMs: 8500, insertedChars: 142, targetKind: 'textarea' },
            },
          ],
        }),
      });
      assert.equal(okAudit.status, 201);

      const badPhiAudit = await fetch(`${baseUrl}/api/v1/audit/events`, {
        method: 'POST',
        headers: wsHeaders,
        body: JSON.stringify({
          eventType: 'TEXT_INSERTED',
          emrHost: 'pacs.hospital.local',
          metadata: { text: 'Bilateral pleural effusion', insertedChars: 26 },
        }),
      });
      assert.equal(badPhiAudit.status, 400);
      assert.equal((await badPhiAudit.json()).code, 'CLINICAL_TEXT_FORBIDDEN_IN_AUDIT');

      // 6. Refresh token rotation works seamlessly for WORKSTATION tokens!
      const rotRes = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-OOSAI-Device-Id': deviceId,
          'X-OOSAI-Browser-Fingerprint': fp,
        },
        body: JSON.stringify({ refreshToken: enrolled.refreshToken }),
      });
      assert.equal(rotRes.status, 200);
      const rotated = await rotRes.json();
      assert.equal(rotated.authMode, 'WORKSTATION');
      const wsHeaders2 = { ...wsHeaders, Authorization: `Bearer ${rotated.accessToken}` };

      // 7. ADMIN logs in, updates central /api/v1/terms, reads workstation-visible terms, then revokes workstation!
      const admLogin = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'admin',
          password: 'Admin@123',
          deviceId: 'adm-ws-1',
          browserFamily: 'Chrome',
          browserFingerprint: 'fp-adm-1',
          enrollmentKey: 'ONEHEALTH-INTRANET-2026',
        }),
      }).then((r) => r.json());
      const admHeaders = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${admLogin.accessToken}`,
        'X-OOSAI-Device-Id': 'adm-ws-1',
        'X-OOSAI-Browser-Fingerprint': 'fp-adm-1',
      };

      const putTerms = await fetch(`${baseUrl}/api/v1/terms`, {
        method: 'PUT',
        headers: admHeaders,
        body: JSON.stringify({ terms: [{ from: 'sub carinal', to: 'subcarinal' }] }),
      });
      assert.equal(putTerms.status, 200);
      const wsTerms = await fetch(`${baseUrl}/api/v1/terms`, { headers: wsHeaders2 }).then((r) => r.json());
      assert.deepEqual(wsTerms.terms, [{ from: 'sub carinal', to: 'subcarinal' }]);

      // Admin revokes workstation -> active workstation JWT is rejected immediately!
      const rev = await fetch(`${baseUrl}/api/v1/devices/${deviceId}/revoke`, {
        method: 'POST',
        headers: admHeaders,
      });
      assert.equal(rev.status, 200);

      const afterRevoke = await fetch(`${baseUrl}/api/v1/auth/me`, { headers: wsHeaders2 });
      assert.equal(afterRevoke.status, 403);
      assert.equal((await afterRevoke.json()).code, 'DEVICE_REVOKED');

      assert.equal(verifyAuditChain(app.db).valid, true);
    } finally {
      await app.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('onehealth-sandbox rewrites Angular API base per validated Host header', async () => {
    const sandbox = createOneHealthSandbox(0, { host: '127.0.0.1', enableUiHelper: false });
    const info = await sandbox.start();
    try {
      const distDir = '/Users/pushparaj/projects/onehealth/oneemr-ui/dist/browser';
      const jsFile = fs.existsSync(distDir)
        ? fs.readdirSync(distDir).find((f) => f.endsWith('.js') && f.startsWith('main'))
        : null;
      if (jsFile) {
        const res1 = await fetch(`${info.url}/${jsFile}`, { headers: { Host: '192.168.10.55:4201' } });
        assert.equal(res1.status, 200);
        const body1 = await res1.text();
        assert.ok(!body1.includes('http://172.17.1.236:8080/'), 'Hardcoded IP must be rewritten');

        const res2 = await fetch(`${info.url}/${jsFile}`, { headers: { Host: 'bad host/inject' } });
        assert.equal(res2.status, 200);
        const body2 = await res2.text();
        assert.ok(!body2.includes('bad host/inject'), 'Malformed Host header must never be injected');
      }
    } finally {
      await sandbox.close();
    }
  });

  it('start:lan builds ready-to-load pre-configured extension zips with no-login workstation policy', async () => {
    const tmp = makeTmpDir('oosai-lan-zip-test-');
    try {
      const res = await buildPreconfiguredLanPackages({
        lanIp: '10.10.5.10',
        backendPort: 18788,
        enrollmentKey: 'HospitalLanEnrollKey_2026!',
        extraDomains: ['pacs.vendor.com'],
        downloadDir: tmp,
        targets: ['chrome'],
      });
      assert.deepEqual(res.zips, ['oosai-lite-chrome-lan.zip']);
      assert.equal(res.serverUrl, 'http://10.10.5.10:18788');
      const zipPath = path.join(tmp, 'oosai-lite-chrome-lan.zip');
      assert.ok(fs.existsSync(zipPath) && fs.statSync(zipPath).size > 10000);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('apiClient persists non-default backendUrl on enrollWorkstation and retries AuditOutbox cleanly after offline outage', async () => {
    const { enrollWorkstation, getBackendUrl, clearAuthSession, sendAuditBatch } = await import(
      '../../extension/src/common/apiClient.js'
    );
    const { tabsCreate, tabsUpdate } = await import('../../extension/src/common/browserApi.js');
    const { setDeviceKeyStoreForTesting } = await import('../../extension/src/common/deviceIdentity.js');
    const { AuditOutbox } = await import('../../extension/src/common/auditOutbox.js');

    const prevChrome = globalThis.chrome;
    const prevBrowser = globalThis.browser;
    const localStore = {};
    const keyMap = new Map();
    setDeviceKeyStoreForTesting({
      savePrivateKey: async (id, key) => { keyMap.set(id, key); },
      loadPrivateKey: async (id) => keyMap.get(id) || null,
      deletePrivateKey: async (id) => { keyMap.delete(id); },
    });

    delete globalThis.chrome;
    globalThis.browser = {
      runtime: { id: 'oosai-firefox-test', getManifest: () => ({ version: '1.1.0' }), getURL: (p) => `moz-extension://uuid-1/${p}` },
      storage: {
        local: {
          get: async (keys) => {
            const out = {};
            const list = Array.isArray(keys) ? keys : Object.keys(localStore);
            for (const k of list) if (k in localStore) out[k] = localStore[k];
            return out;
          },
          set: async (items) => Object.assign(localStore, items),
          remove: async (keys) => {
            for (const k of Array.isArray(keys) ? keys : [keys]) delete localStore[k];
          },
        },
        managed: {
          get: async () => ({}),
        },
      },
      tabs: {
        create: async (props) => ({ id: 42, ...props }),
        update: async (id, props) => ({ id, ...props }),
      },
    };
    resetPreconfiguredCacheForTesting();

    const tmp = makeTmpDir('oosai-apiclient-offline-');
    const dbPath = path.join(tmp, 'offline.sqlite');
    let app = createBackendServer({ port: 0, dataDir: tmp, dbPath, seedDemoUsers: false });
    await app.start();
    const port = app.server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // Promise-only tabsCreate / tabsUpdate work cleanly
      const createdTab = await tabsCreate({ url: 'moz-extension://uuid-1/onboarding/mic-setup.html?mode=capture', pinned: true });
      assert.equal(createdTab.id, 42);
      const updatedTab = await tabsUpdate(42, { active: true });
      assert.equal(updatedTab.active, true);

      // Enrolling against non-8787 ephemeral port persists backendUrl for subsequent getBackendUrl() / WARMUP_STT!
      const sess = await enrollWorkstation({
        backendUrl: baseUrl,
        enrollmentKey: 'ONEHEALTH-INTRANET-2026',
        workstationName: 'WS-PORT-CHECK',
      });
      assert.equal(sess.authMode, 'WORKSTATION');
      assert.equal(await getBackendUrl(), baseUrl, 'getBackendUrl() must resolve to the enrolled non-default port');

      // Save IT setup, stop the backend completely, clear session (simulating offline startup / token expiry)
      await saveManualItSetup({ serverUrl: baseUrl, enrollmentKey: 'ONEHEALTH-INTRANET-2026', workstationName: 'WS-PORT-CHECK' });
      await clearAuthSession();
      await app.close();
      app = null;

      // Enqueue workstation audit while backend is completely DOWN -> AuditOutbox MUST mark retryable (not permanent authFailed)!
      const outbox = new AuditOutbox({
        sendBatchFn: (events) => sendAuditBatch(events),
        isAuthenticatedFn: async () => (await loadEffectiveConfig()).configured,
        flushDelayMs: 50,
        baseBackoffMs: 100,
        maxBackoffMs: 500,
      });
      await outbox.enqueue({
        eventType: 'DICTATION_STOPPED',
        emrHost: '10.10.5.20',
        metadata: { mode: 'voice-typing', durationMs: 4200, insertedChars: 64, targetKind: 'textarea' },
      });

      const offlineFlush = await outbox.flush({ ignoreBackoff: true });
      assert.equal(offlineFlush.ok, false);
      assert.equal(offlineFlush.retryable, true, 'Offline configured workstation must return retryable=true so outbox retries');
      assert.equal(offlineFlush.pending, 1);
      outbox.cancelTimer();

      // Restart backend on the same port & DB -> AuditOutbox auto-enrolls and flushes the queued event!
      app = createBackendServer({ port, dataDir: tmp, dbPath, seedDemoUsers: false });
      await app.start();

      const recovered = await outbox.flush({ ignoreBackoff: true });
      assert.equal(recovered.ok, true);
      assert.equal(recovered.sent, 1);
      assert.equal(await outbox.getPendingCount(), 0);
      outbox.cancelTimer();

      const rows = app.db.prepare("SELECT * FROM audit_logs WHERE event_type = 'DICTATION_STOPPED'").all();
      assert.equal(rows.length, 1);
      assert.equal(rows[0].emr_host, '10.10.5.20');
      assert.equal(verifyAuditChain(app.db).valid, true);
    } finally {
      if (app) await app.close();
      fs.rmSync(tmp, { recursive: true, force: true });
      setDeviceKeyStoreForTesting(null);
      if (prevChrome === undefined) delete globalThis.chrome;
      else globalThis.chrome = prevChrome;
      if (prevBrowser === undefined) delete globalThis.browser;
      else globalThis.browser = prevBrowser;
      resetPreconfiguredCacheForTesting();
    }
  });
});

describe('LAN Demo Pages, Download Portal Links, Demo WAVs & Guide', () => {
  it('startLanStack serves demo pages on DEMO_PORT and links all demo pages from the download portal without touching default LAN ports', async () => {
    const tmp = makeTmpDir('oosai-lan-stack-test-');
    let stack = null;
    try {
      stack = await startLanStack({
        lanIp: '127.0.0.1',
        bindHost: '127.0.0.1',
        backendPort: 0,
        oneHealthPort: 0,
        demoPort: 0,
        downloadPort: 0,
        dbPath: path.join(tmp, 'test-lan.sqlite'),
        downloadDir: path.join(tmp, 'downloads'),
        jwtSecret: 'TestLanStackJwtSecret_AtLeast32Characters_2026!',
        enrollmentKey: 'TestLanEnrollKey_2026!',
        targets: ['chrome'],
      });

      assert.ok(stack.ports.demoPort > 0 && stack.ports.demoPort !== 4202);
      assert.ok(stack.ports.downloadPort > 0 && stack.ports.downloadPort !== 8789);
      assert.ok(stack.ports.backendPort > 0 && stack.ports.backendPort !== 8788);
      assert.ok(stack.ports.oneHealthPort > 0 && stack.ports.oneHealthPort !== 4201);

      // 1. Download portal HTML must link zip + all demo pages + OneHealth + /admin + simulated public note
      const portalRes = await fetch(stack.urls.downloads);
      assert.equal(portalRes.status, 200);
      const portalHtml = await portalRes.text();
      assert.ok(portalHtml.includes('oosai-lite-chrome-lan.zip'), 'Portal must link chrome zip');
      assert.ok(portalHtml.includes(stack.urls.demoControls), 'Portal must link /controls');
      assert.ok(portalHtml.includes(stack.urls.demoIframe), 'Portal must link /iframe-editor');
      assert.ok(portalHtml.includes(stack.urls.demoRadiology), 'Portal must link /radiology');
      assert.ok(portalHtml.includes(stack.urls.demoPublic), 'Portal must link /public');
      assert.ok(portalHtml.includes(stack.urls.oneHealth), 'Portal must link OneHealth sandbox');
      assert.ok(portalHtml.includes(stack.urls.admin), 'Portal must link /admin');
      assert.match(portalHtml, /Simulated Public Site/i, 'Portal must clearly label /public as Simulated Public Site');
      assert.match(portalHtml, /public-news\.example\.com/i, 'Portal must explain unlisted host alias inertness test');

      // Downloading the pre-configured zip succeeds; favicon returns 204; missing zip returns 404
      const zipRes = await fetch(`${stack.urls.downloads}oosai-lite-chrome-lan.zip`);
      assert.equal(zipRes.status, 200);
      assert.equal(zipRes.headers.get('content-type'), 'application/zip');
      const zipBuf = Buffer.from(await zipRes.arrayBuffer());
      assert.ok(zipBuf.length > 10000);

      const portalFavRes = await fetch(`${stack.urls.downloads}favicon.ico`);
      assert.equal(portalFavRes.status, 204);
      const missingZipRes = await fetch(`${stack.urls.downloads}does-not-exist.zip`);
      assert.equal(missingZipRes.status, 404);

      // 2. Demo site routes (/ and /controls, /iframe-editor, /radiology, /public, /favicon.ico, 404)
      //    All demo pages must include the live LAN Downloads Portal back-link even when downloadPort=0!
      const rootDemoRes = await fetch(`http://127.0.0.1:${stack.ports.demoPort}/`);
      assert.equal(rootDemoRes.status, 200);
      const controlsRes = await fetch(stack.urls.demoControls);
      assert.equal(controlsRes.status, 200);
      const controlsHtml = await controlsRes.text();
      assert.ok(controlsHtml.includes('id="plain-textarea"'));
      assert.ok(controlsHtml.includes('id="plain-input"'));
      assert.ok(controlsHtml.includes('id="plain-ce"'));
      assert.ok(controlsHtml.includes('id="react-textarea"'));
      assert.ok(controlsHtml.includes('id="rich-iframe"'));
      assert.ok(controlsHtml.includes(stack.urls.downloads), '/controls must link back to the bound download portal');

      const iframeRes = await fetch(stack.urls.demoIframe);
      assert.equal(iframeRes.status, 200);
      const iframeHtml = await iframeRes.text();
      assert.ok(iframeHtml.includes('id="iframe-editor-body"'));
      assert.ok(
        iframeHtml.includes('.standalone-only { display: none; }') && iframeHtml.includes('window.self === window.top'),
        '/iframe-editor must stay chrome-free when embedded in iframe and show standalone header/nav when opened top-level'
      );
      assert.ok(iframeHtml.includes(stack.urls.downloads), 'standalone /iframe-editor must link back to download portal');

      const radRes = await fetch(stack.urls.demoRadiology);
      assert.equal(radRes.status, 200);
      const radHtml = await radRes.text();
      assert.ok(radHtml.includes('id="rad-findings"'));
      assert.ok(radHtml.includes('id="rad-impression"'));
      assert.ok(radHtml.includes('id="secCtxBadge"'));
      assert.ok(radHtml.includes(stack.urls.downloads), '/radiology must link back to the bound download portal');

      const pubRes = await fetch(stack.urls.demoPublic);
      assert.equal(pubRes.status, 200);
      const pubHtml = await pubRes.text();
      assert.ok(pubHtml.includes('id="public-box"'));
      assert.match(pubHtml, /Simulated Public/i);
      assert.match(pubHtml, /public-news\.example\.com/i);
      assert.ok(pubHtml.includes(stack.urls.downloads), '/public must link back to the bound download portal');
      assert.ok(!pubHtml.includes('oosai-lite-overlay-root'));

      // Execute the actual inline <script> from /public against private IPs, intranet names, and public hosts!
      const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(pubHtml);
      assert.ok(scriptMatch, '/public must contain its hostname-boundary script');
      const runPublicBannerForHost = (hostname, port = '4202') => {
        const classes = new Set();
        const headingEl = { textContent: '' };
        const bodyEl = { innerHTML: '' };
        const noticeEl = { classList: { add: (c) => classes.add(c) } };
        const sandbox = {
          location: { hostname, port },
          document: {
            getElementById(id) {
              if (id === 'public-host-notice') return noticeEl;
              if (id === 'public-host-heading') return headingEl;
              if (id === 'public-host-body') return bodyEl;
              return null;
            },
          },
        };
        vm.runInNewContext(scriptMatch[1], sandbox);
        return { heading: headingEl.textContent, body: bodyEl.innerHTML, isInert: classes.has('inert') };
      };

      for (const intranetHost of [
        '10.10.5.10',
        '172.16.0.1',
        '172.17.0.232',
        '172.31.255.254',
        '192.168.1.50',
        '169.254.10.20',
        '127.0.0.1',
        '127.0.0.2',
        'localhost',
        '[::1]',
        'fc00::1',
        'fe80::1',
        '::ffff:192.168.1.5',
        'pacs.local',
        'emr.intranet',
        'rad.lan',
        'his.internal',
        'onehealth',
      ]) {
        const r = runPublicBannerForHost(intranetHost);
        assert.equal(r.isInert, false, `/public MUST treat intranet host "${intranetHost}" as simulated/intranet, not inert`);
        assert.match(r.heading, /Simulated Public Site/i, `Expected Simulated Public Site heading for "${intranetHost}"`);
      }

      for (const publicHost of [
        'public-news.example.com',
        'example.com',
        '8.8.8.8',
        '172.32.0.1',
        '172.15.0.1',
        '192.169.1.1',
        '10.999.0.1',
      ]) {
        const r = runPublicBannerForHost(publicHost);
        assert.equal(r.isInert, true, `/public MUST mark public host "${publicHost}" as inert`);
        assert.match(r.heading, /Unlisted Public Host/i, `Expected Unlisted Public Host heading for "${publicHost}"`);
      }

      const favRes = await fetch(`http://127.0.0.1:${stack.ports.demoPort}/favicon.ico`);
      assert.equal(favRes.status, 204);

      const missingRes = await fetch(`http://127.0.0.1:${stack.ports.demoPort}/does-not-exist`);
      assert.equal(missingRes.status, 404);
    } finally {
      if (stack) await stack.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('renderDownloadPortalHtml handles empty zip list and escapes untrusted characters safely', () => {
    const html = renderDownloadPortalHtml({
      files: [],
      lanIp: '10.0.0.5',
      backendPort: 8788,
      oneHealthPort: 4201,
      demoPort: 4202,
    });
    assert.ok(html.includes('No packages found'));
    assert.ok(html.includes('http://10.0.0.5:4202/controls'));
    assert.ok(html.includes('http://10.0.0.5:4202/radiology'));
    assert.ok(html.includes('http://10.0.0.5:4202/iframe-editor'));
    assert.ok(html.includes('http://10.0.0.5:4202/public'));

    const escaped = renderDownloadPortalHtml({
      files: ['a"<script>.zip'],
      lanIp: '10.0.0.5',
    });
    assert.ok(!escaped.includes('<script>'));
    assert.ok(escaped.includes('&lt;script&gt;'));
  });

  it('generated demo WAV files under tests/e2e/audio/ are valid 16kHz 16-bit mono PCM and scripts exercise spoken commands + starter term corrections', () => {
    assert.equal(DEMO_SCRIPTS.length, 3);
    const expectedIds = ['demo_clinical_note', 'demo_radiology_cxr', 'demo_radiology_ct'];
    assert.deepEqual(
      DEMO_SCRIPTS.map((s) => s.id),
      expectedIds
    );

    for (const script of DEMO_SCRIPTS) {
      const wavPath = path.join(AUDIO_DIR, `${script.id}.wav`);
      assert.ok(fs.existsSync(wavPath), `Missing demo WAV file: ${wavPath}`);
      const buf = fs.readFileSync(wavPath);
      assert.ok(buf.length > 44, `Demo WAV too small: ${script.id}.wav`);
      assert.equal(buf.toString('ascii', 0, 4), 'RIFF');
      assert.equal(buf.toString('ascii', 8, 12), 'WAVE');
      assert.equal(buf.readUInt16LE(20), 1, 'PCM format must be 1');
      assert.equal(buf.readUInt16LE(22), 1, 'Must be mono (1 channel)');
      assert.equal(buf.readUInt32LE(24), 16000, 'Must be 16kHz');
      assert.equal(buf.readUInt16LE(34), 16, 'Must be 16-bit PCM');
      const durSec = (buf.length - 44) / 2 / 16000;
      assert.ok(durSec >= 15, `Expected realistic duration >= 15s for ${script.id}.wav, got ${durSec.toFixed(1)}s`);
    }

    // Run deterministic command + starter term pipeline on all 3 scripts
    const runScript = (scriptId) => {
      const script = DEMO_SCRIPTS.find((s) => s.id === scriptId);
      let text = '';
      const history = [];
      let stopped = false;
      let totalCorrections = 0;
      for (const step of script.timeline) {
        if (!step.speak) continue;
        const parsed = parseDictationCommands(step.speak, { termCorrections: DEFAULT_TERM_CORRECTIONS });
        totalCorrections += parsed.correctionCount;
        const applied = applyActionsToPlainText(text, parsed.actions, history);
        text = applied.text;
        if (parsed.hasStopCommand) {
          stopped = true;
          break;
        }
      }
      return { text, stopped, totalCorrections };
    };

    const note = runScript('demo_clinical_note');
    assert.equal(note.stopped, true);
    assert.match(note.text, /\n\n/);
    assert.match(note.text, /Paracetamol/);

    const cxr = runScript('demo_radiology_cxr');
    assert.equal(cxr.stopped, true);
    assert.ok(cxr.totalCorrections >= 5, `CXR script should trigger >=5 starter term corrections, got ${cxr.totalCorrections}`);
    assert.match(cxr.text, /pleural effusion\./);
    assert.match(cxr.text, /costophrenic/);
    assert.match(cxr.text, /cardiomegaly/);
    assert.match(cxr.text, /mediastinal/);
    assert.match(cxr.text, /pneumothorax\./);
    assert.match(cxr.text, /\n\n/);
    assert.ok(!/decoy/i.test(cxr.text), 'CXR scratch that must remove decoy phrase');

    const ct = runScript('demo_radiology_ct');
    assert.equal(ct.stopped, true);
    assert.ok(ct.totalCorrections >= 7, `CT script should trigger >=7 starter term corrections, got ${ct.totalCorrections}`);
    assert.match(ct.text, /bronchiectasis/);
    assert.match(ct.text, /pleural effusion\./);
    assert.match(ct.text, /lymphadenopathy/);
    assert.match(ct.text, /retroperitoneal/);
    assert.match(ct.text, /hydronephrosis,/);
    assert.match(ct.text, /metastasis\./);
    assert.match(ct.text, /osteophytes/);
    assert.match(ct.text, /\n\n/);
    assert.ok(!/decoy/i.test(ct.text), 'CT scratch that must remove decoy phrase');
  });

  it('docs/DEMO-GUIDE.md documents all exact managed policy keys, scripts (1)-(4), WAV files, and /admin setup', () => {
    const guidePath = path.resolve(process.cwd(), 'docs', 'DEMO-GUIDE.md');
    const schemaPath = path.resolve(process.cwd(), 'extension', 'manifests', 'managed_schema.json');
    assert.ok(fs.existsSync(guidePath), 'docs/DEMO-GUIDE.md must exist');
    const guide = fs.readFileSync(guidePath, 'utf8');
    const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8'));

    for (const key of Object.keys(schema.properties || {})) {
      assert.ok(guide.includes(`\`${key}\``), `docs/DEMO-GUIDE.md must document policy key "${key}"`);
    }
    for (const token of [
      'npm run start:lan',
      'DEMO_PORT',
      '4202',
      '8789',
      'demo_clinical_note.wav',
      'demo_radiology_cxr.wav',
      'demo_radiology_ct.wav',
      'Dictation Panel',
      'Smart Fill',
      '+ Add / Switch Test Patient',
      'ws:<WORKSTATION_NAME>',
      'whisper-base.en',
      'bootstrap-admin',
      '/admin',
      'public-news.example.com',
    ]) {
      assert.ok(guide.includes(token), `docs/DEMO-GUIDE.md missing expected section/token "${token}"`);
    }
    assert.ok(!guide.includes('VOICE_REMOVE_APPLIED'), 'docs/DEMO-GUIDE.md should not claim unemitted VOICE_REMOVE_APPLIED event');
    assert.ok(!guide.includes('`User` appears as `workstation`'), 'docs/DEMO-GUIDE.md should accurately document ws:<WORKSTATION_NAME>');
  });
});
