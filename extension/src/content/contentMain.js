/**
 * General-Purpose Content Script Orchestrator (Any Intranet / IT-Approved Web App)
 *
 * Two First-Class Dictation Workflows:
 *   1. Voice Typing: progressive pause-triggered text insertion directly at the cursor in any
 *      <input>, <textarea>, contenteditable rich-text editor, or same-origin <iframe> editor,
 *      with framework-safe events (React/Angular/Vue) + native Ctrl+Z + spoken commands
 *      ("new line", "new paragraph", "full stop"/"period", "comma", "question mark",
 *       "scratch that", "stop dictation") + medical/radiology term corrections.
 *   2. Dictation Panel: floating review/edit panel with local-only draft (sessionStorage,
 *      cleared after Insert or Close), "Insert into field" (last focused field), and "Copy".
 *   3. Optional OneHealth Smart Fill: appears ONLY on OneHealth OP consultation forms,
 *      reusing structured clinical parsing, SW inverted-index catalog matching, single-batch
 *      auto-fill (never auto-submits), and 1-Click Undo.
 *
 * Microphone capture & WASM Whisper STT run in the extension's secure offscreen context
 * (so plain-HTTP intranet radiology/EMR sites work without insecure-origin flags or per-site
 * mic prompts; falls back cleanly on HTTPS/localhost in browsers without Offscreen API).
 */

import { extApi, sendRuntimeMessage } from '../common/browserApi.js';
import {
  decodeWavTo16kFloat32,
  encodeFloat32ToInt16Base64,
} from '../common/audioDsp.js';
import {
  RecordingState,
  VoiceCommand,
  preprocessTranscriptCommands,
} from '../../../shared/voiceCommands.js';
import {
  DictationActionType,
  computeTextEditPlan,
  parseDictationCommands,
  recordInsertionInHistory,
} from '../../../shared/dictationCommands.js';
import {
  captureEditableSelection,
  deleteLastInsertedFromEditable,
  findDeepActiveEditable,
  getEditableHost,
  getEditableKind,
  getTextBeforeCursor,
  insertTextIntoEditable,
  isEditableElement,
  isSingleLineInput,
} from '../../../shared/textInsertion.js';
import { isLoopbackHost } from '../../../shared/networkGuard.js';
import { applyTermCorrections, mergeTermCorrections } from '../../../shared/termCorrections.js';
import {
  buildSpecialtyWhisperPrompt,
  buildTerminologyIndex,
  isLasaProtected,
  resolveSpecialtyRouting,
  runTerminologyEngine,
  violatesNegationGuard,
} from '../../../shared/terminologyEngine.js';
import {
  extractPassiveDiffCandidate,
  validateCandidatePair,
} from '../../../shared/phiScrubber.js';
import { parseClinicalDictation } from '../../../shared/clinicalParser.js';
import { extractClinicalEntities } from '../../../shared/clinicalExtractor.js';
import { applyRemoveCommands } from '../../../shared/removeEngine.js';
import { buildBatchFillPlan } from '../../../shared/fieldMapper.js';
import { scanActiveOpForm } from './formScanner.js';
import { executeBatchFill, undoBatchFill } from './oneHealthFiller.js';
import { DictationOverlay } from './overlayWidget.js';

// Max 3.0s (48,000 samples = 96KB Int16 = ~128KB base64) per streamed Port chunk
const PCM_STREAM_CHUNK_SAMPLES = 48_000;

class SttStreamClient {
  constructor() {
    this.port = null;
    this.portOpenedAt = 0;
    this.nextReqId = 1;
    this.pending = new Map();
  }

  _ensurePort() {
    if (this.port && this.pending.size === 0 && Date.now() - this.portOpenedAt > 210_000) {
      this.disconnect();
    }
    if (this.port) return this.port;
    if (!extApi?.runtime?.connect) return null;

    const port = extApi.runtime.connect({ name: 'oosai-stt-stream' });
    port.onMessage.addListener((msg) => {
      if (!msg || msg.op !== 'STREAM_RESULT') return;
      const waiter = this.pending.get(msg.requestId);
      if (!waiter) return;
      this.pending.delete(msg.requestId);
      waiter.resolve(msg);
    });
    port.onDisconnect.addListener(() => {
      if (this.port === port) {
        this.port = null;
        this.portOpenedAt = 0;
      }
      for (const [id, waiter] of this.pending) {
        this.pending.delete(id);
        waiter.reject(new Error('STT stream port disconnected'));
      }
    });
    this.port = port;
    this.portOpenedAt = Date.now();
    return port;
  }

  async _transcribePcmOnce(float32Pcm, opts = {}) {
    const port = this._ensurePort();
    if (!port) {
      const pcmBase64 = encodeFloat32ToInt16Base64(float32Pcm);
      const res = await sendRuntimeMessage({ type: 'TRANSCRIBE_PCM', pcmBase64, ...opts });
      return { ...res, ipcBytesSent: pcmBase64.length, maxIpcChunkBytes: pcmBase64.length, ipcChunkCount: 1 };
    }

    const requestId = `c-${this.nextReqId++}`;
    let totalIpcBytes = 0;
    let maxIpcChunkBytes = 0;
    let ipcChunkCount = 0;

    const resultPromise = new Promise((resolve, reject) => {
      this.pending.set(requestId, { resolve, reject });
    });

    try {
      port.postMessage({ op: 'STREAM_START', requestId, ...opts });
      for (let offset = 0; offset < float32Pcm.length; offset += PCM_STREAM_CHUNK_SAMPLES) {
        const slice = float32Pcm.subarray(offset, Math.min(float32Pcm.length, offset + PCM_STREAM_CHUNK_SAMPLES));
        const pcmBase64 = encodeFloat32ToInt16Base64(slice);
        totalIpcBytes += pcmBase64.length;
        if (pcmBase64.length > maxIpcChunkBytes) maxIpcChunkBytes = pcmBase64.length;
        ipcChunkCount++;
        port.postMessage({ op: 'STREAM_CHUNK', requestId, pcmBase64 });
      }
      port.postMessage({ op: 'STREAM_FINALIZE', requestId });
    } catch (err) {
      this.pending.delete(requestId);
      try { port.postMessage({ op: 'STREAM_ABORT', requestId }); } catch {}
      throw err;
    }

    const res = await resultPromise;
    return { ...res, ipcBytesSent: totalIpcBytes, maxIpcChunkBytes, ipcChunkCount };
  }

  async transcribePcmChunked(float32Pcm, opts = {}) {
    try {
      const res = await this._transcribePcmOnce(float32Pcm, opts);
      if (!res?.ok && /port disconnected|port unavailable/i.test(String(res?.error || ''))) {
        this.disconnect();
        return await this._transcribePcmOnce(float32Pcm, opts);
      }
      return res;
    } catch (err) {
      if (/disconnected|port closed|Extension context/i.test(String(err?.message || ''))) {
        this.disconnect();
        return await this._transcribePcmOnce(float32Pcm, opts);
      }
      throw err;
    }
  }

  disconnect() {
    if (this.port) {
      try { this.port.disconnect(); } catch {}
      this.port = null;
      this.portOpenedAt = 0;
    }
  }
}

function hasOpFormDomCandidate() {
  return Boolean(
    document.querySelector(
      '.section-wrapper[id], app-vitals, app-common-vitals, app-procedures, app-patient-assessment, #VITALS, #MEDICATION'
    )
  );
}

function isMutationInsideOverlay(mutation) {
  const host = document.getElementById('oosai-lite-overlay-root');
  if (!host) return false;
  if (mutation.target === host || host.contains(mutation.target)) return true;
  if (mutation.addedNodes.length > 0 || mutation.removedNodes.length > 0) {
    const allNodes = [...mutation.addedNodes, ...mutation.removedNodes];
    if (allNodes.length > 0 && allNodes.every((n) => n === host || host.contains(n))) {
      return true;
    }
  }
  return false;
}

class OosaiUniversalContentApp {
  constructor() {
    this.overlay = new DictationOverlay({
      onMainMicClick: () => this.handleMainMicClick(),
      onPauseResumeToggle: () => this.handlePauseResumeToggle(),
      onTogglePanel: () => this.handleTogglePanel(),
      onPanelMicToggle: () => this.handlePanelMicToggle(),
      onPanelInsert: (text) => this.handlePanelInsert(text),
      onPanelCopy: (text) => this.handlePanelCopy(text),
      onPanelClear: () => {
        this.panelHistory = [];
        this.lastPanelDictatedText = '';
        this._clearPanelExtractionState();
      },
      onPanelClose: ({ clearDraft = true } = {}) => {
        if (clearDraft) {
          this.panelHistory = [];
          this.lastPanelDictatedText = '';
          this._clearPanelExtractionState();
        }
        if (this.activeMode === 'dictation-panel' && (this.liveState === RecordingState.RECORDING || this.liveState === RecordingState.PAUSED)) {
          this.stopLiveDictation({ discardTail: Boolean(clearDraft) }).catch(() => {});
        }
      },
      onPanelOpen: (draftText) => {
        if (String(draftText || '').trim()) {
          this._schedulePanelExtraction(draftText, { delayMs: 50 });
        }
      },
      onCopyExtractedJson: (extraction) => this.handleCopyExtractedJson(extraction),
      onCopyExtractedBullets: (extraction) => this.handleCopyExtractedBullets(extraction),
      onPanelSmartFill: (text) => this.runSmartFillFromTranscript(text, { source: 'panel' }),
      onSpecialtyOverride: (packKey) => {
        this.setSpecialtyOverride(packKey).catch(() => {});
      },
      onQuickFixApply: (suggestion) => this.handleQuickFixApply(suggestion),
      onPanelSuggestionAccept: (suggestion) => this.handlePanelSuggestionAccept(suggestion),
      onTeachTermSubmit: (payload) => this.handleTeachTermSubmit(payload),
      onPanelTextEdit: (val) => this.handlePanelManualEdit(val),
      onSmartFillOpen: () => {
        if (
          this.activeMode &&
          this.activeMode !== 'smart-fill' &&
          (this.liveState === RecordingState.RECORDING || this.liveState === RecordingState.PAUSED)
        ) {
          this.stopLiveDictation().catch(() => {});
        }
      },
      onSmartFillCommand: (cmd) => this.handleSmartFillCommand(cmd),
      onToggleHandsFree: () => this.toggleHandsFreeSmartFill(),
      onUndo: () => this.handleUndo(),
      onWavUpload: (buf, filename) => this.processWavBuffer(buf, filename),
    });

    this.sttStream = new SttStreamClient();

    this.pageConfig = {
      allowed: false,
      defaultMode: 'voice-typing',
      whisperModel: 'Xenova/whisper-base.en',
      modelProfile: 'auto',
      effectiveProfileId: 'standard-cpu',
      sttModel: '',
      nerModel: 'auto',
      enableMedicalExtraction: true,
      enableSemanticLinking: false,
      micProfile: 'standard',
      runtimeBackend: 'wasm',
      workstationName: '',
      termCorrections: [],
      policyTermCorrections: [],
      userTermCorrections: [],
      terminologyBundle: null,
      hostname: location.hostname,
    };

    // Terminology engine state (specialty routing, cached SymSpell/Metaphone index, LASA guard)
    this.terminologyBundle = null;
    this.specialtyOverride = '';
    this.specialtyRouting = {
      primaryPack: 'general-medicine',
      primaryDisplayName: 'General Medicine',
      activePackKeys: ['general-medicine', 'hospital-masters', 'custom-hospital'],
      overridden: false,
      matchedRule: null,
    };
    this.terminologyIndex = null;
    this.terminologyIndexCacheKey = '';
    this.activeWhisperPrompt = '';
    this.lastTerminologyDiagnostics = null;
    this.lastPanelDictatedText = '';
    this.suppressPanelEditEvent = false;
    this.passiveDiffTimer = null;
    this.panelExtractTimer = null;
    this.panelExtractSeq = 0;
    this.lastPanelExtraction = null;
    this.submittedPassiveKeys = new Set();
    this.lastVoiceTypingEditWindow = null; // { el, textSnapshot, at }

    // Active dictation state
    this.activeSessionId = null;
    this.activeMode = null; // 'voice-typing' | 'dictation-panel' | 'smart-fill'
    this.liveState = RecordingState.IDLE;
    this.sessionStartedAt = 0;
    this.sessionInsertedChars = 0;
    this.sessionCommandCount = 0;
    this.sessionCorrectionCount = 0;
    this.sessionLastTargetKind = 'none';
    this.handsFreeEnabled = false;

    // Target editable tracking (top document + accessible same-origin iframes)
    this.lastEditableTarget = null;
    this.lastEditableSelection = null;
    this.trackedIframeDocs = new WeakSet();
    this.voiceTypingHistoryByEl = new WeakMap(); // el -> [{ insertedText }]
    this.panelHistory = [];

    // OneHealth Smart Fill state
    this.isOneHealthForm = false;
    this.lastUndoRecord = null;
    this.lastPipelineResult = null;
    this.lastHref = location.href;
    this.lastCandidateCount = 0;
    this.domObserver = null;
    this.routeDebounceTimer = null;
    this.routeFollowupTimer = null;

    // Live dictation transcript chunk telemetry (useful for E2E verification)
    this.insertedChunksLog = [];
    this.chunkApplyChain = Promise.resolve();
    this.initPromise = null;
  }

  init() {
    if (this.initPromise) return this.initPromise;
    // Register runtime listener synchronously so on-demand scripting.executeScript never races!
    this.registerRuntimeListener();

    this.initPromise = (async () => {
      const cfg = await sendRuntimeMessage({ type: 'GET_PAGE_CONFIG' }).catch(() => null);
      if (!cfg?.ok || !cfg.allowed) {
        // Public / disallowed site: stay 100% inert (no DOM, no page listeners)!
        return;
      }

      this.pageConfig = {
        ...this.pageConfig,
        ...cfg,
      };

      this.overlay.mount();
      this.overlay.setMedicalExtractionEnabled(this.pageConfig.enableMedicalExtraction !== false);
      this._rebuildTerminologyState(cfg.terminologyBundle || null);
      this.attachFocusAndIframeTrackers();
      this.startRouteAndDomObservers();
      this.evaluateOneHealthPresence(true);

      // Test bridge gated strictly to loopback hosts (and never exposed on non-loopback production sites!)
      if (isLoopbackHost(location.hostname)) {
        this.registerLoopbackTestBridge();
      }
    })();

    return this.initPromise;
  }

  registerRuntimeListener() {
    extApi?.runtime?.onMessage?.addListener((msg, _sender, sendResponse) => {
      if (!msg || !msg.type) return false;

      if (msg.type === 'OOSAI_PING') {
        (async () => {
          if (this.initPromise) await this.initPromise.catch(() => {});
          if (!this.pageConfig.allowed) {
            sendResponse({ ok: false, code: 'SITE_NOT_ALLOWED', mounted: false });
            return;
          }
          sendResponse({ ok: true, mounted: this.overlay.mounted, mode: this.activeMode, state: this.liveState });
        })();
        return true;
      }

      if (msg.type === 'OOSAI_TRIGGER_MODE') {
        (async () => {
          if (this.initPromise) await this.initPromise.catch(() => {});
          await this.refreshPageConfig();
          if (!this.pageConfig.allowed) {
            sendResponse({ ok: false, code: 'SITE_NOT_ALLOWED', error: 'Site is not allowed for dictation.' });
            return;
          }
          if (!this.overlay.mounted) {
            this.overlay.mount();
            this.attachFocusAndIframeTrackers();
          }
          const mode = msg.mode || this.pageConfig.defaultMode || 'voice-typing';
          const source = msg.source || 'hotkey';
          const res = await this.triggerWorkflowMode(mode, source);
          sendResponse({ ok: true, ...res });
        })().catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
        return true;
      }

      if (msg.type === 'OOSAI_MIC_EVENT') {
        if (this.pageConfig.allowed) {
          this.handleMicEvent(msg.event).catch(() => {});
        }
        sendResponse({ ok: true });
        return false;
      }

      return false;
    });
  }

  async refreshPageConfig() {
    const cfg = await sendRuntimeMessage({
      type: 'GET_PAGE_CONFIG',
      overridePackKey: this.specialtyOverride || '',
      tabTitle: document.title || '',
    }).catch(() => null);
    if (cfg?.ok && cfg.allowed) {
      this.pageConfig = { ...this.pageConfig, ...cfg };
      this.overlay.setMedicalExtractionEnabled(this.pageConfig.enableMedicalExtraction !== false);
      this._rebuildTerminologyState(cfg.terminologyBundle || this.terminologyBundle);
    }
    return this.pageConfig;
  }

  _rebuildTerminologyState(bundle = null) {
    this.terminologyBundle = bundle || null;
    const mode = this.terminologyBundle?.config?.mode || 'OFF';
    const routing = resolveSpecialtyRouting(this.terminologyBundle, {
      hostname: location.hostname,
      pathname: location.pathname,
      workstationName: this.pageConfig.workstationName || '',
      overridePackKey: this.specialtyOverride || '',
    });
    this.specialtyRouting = routing;

    const policyRules = this.pageConfig.policyTermCorrections || [];
    const userRules = this.pageConfig.userTermCorrections || [];
    const key = JSON.stringify([
      this.terminologyBundle?.etag || this.terminologyBundle?.version || 0,
      mode,
      routing.primaryPack,
      routing.activePackKeys,
      policyRules,
      userRules,
    ]);

    if (key !== this.terminologyIndexCacheKey || !this.terminologyIndex) {
      this.terminologyIndex = buildTerminologyIndex(this.terminologyBundle, {
        primaryPack: routing.primaryPack,
        activePackKeys: routing.activePackKeys,
        policyTermCorrections: policyRules,
        userTermCorrections: userRules,
      });
      this.terminologyIndexCacheKey = key;
    }

    this.activeWhisperPrompt = buildSpecialtyWhisperPrompt(
      this.terminologyBundle,
      routing,
      this.pageConfig.termCorrections || []
    );

    this.overlay.setTerminologySpecialtyState({
      mode,
      primaryPack: routing.primaryPack,
      displayName: routing.primaryDisplayName,
      overridden: routing.overridden,
      packs: this.terminologyBundle?.packs || [],
    });
  }

  async setSpecialtyOverride(packKey) {
    this.specialtyOverride = String(packKey || '').trim();
    if (this.terminologyBundle?.scoped) {
      const res = await sendRuntimeMessage({
        type: 'GET_TERMINOLOGY_BUNDLE',
        scoped: true,
        overridePackKey: this.specialtyOverride,
        tabUrl: location.href,
        tabTitle: document.title || '',
      }).catch(() => null);
      if (res?.ok && res.bundle) {
        this.terminologyBundle = res.bundle;
        this.pageConfig.terminologyBundle = res.bundle;
      }
    }
    this._rebuildTerminologyState(this.terminologyBundle);
    return {
      ok: true,
      primaryPack: this.specialtyRouting.primaryPack,
      displayName: this.specialtyRouting.primaryDisplayName,
      overridden: this.specialtyRouting.overridden,
      whisperPrompt: this.activeWhisperPrompt,
    };
  }

  async _refineTextWithTerminology(text) {
    const clean = String(text ?? '');
    const mode = this.terminologyBundle?.config?.mode || 'OFF';
    if (!clean.trim()) {
      return {
        text: clean,
        autoApplied: [],
        suggestions: [],
        lasaProtected: [],
        engine: mode === 'OFF' ? 'exact-only' : 'local-symspell-phonetic',
        fellBackToLocal: false,
      };
    }

    if (mode === 'SERVER_TEXT') {
      const serverRes = await sendRuntimeMessage({
        type: 'REFINE_TERMINOLOGY_SERVER',
        text: clean,
        specialtyPack: this.specialtyRouting?.primaryPack || '',
        hostname: location.hostname,
        pathname: location.pathname,
        timeoutMs: 2500,
      }).catch(() => ({ ok: false, offline: true, fallback: 'LOCAL_PACKS' }));

      if (serverRes?.ok && typeof serverRes.refinedText === 'string') {
        let refinedText = serverRes.refinedText;
        const autoApplied = [...(serverRes.autoApplied || [])];
        const lasaProtected = [...(serverRes.lasaProtected || [])];
        // Apply higher-precedence local managed-policy & user-options overrides (LASA & negation guarded!)
        const localOverrideRules = mergeTermCorrections(
          this.pageConfig.policyTermCorrections || [],
          this.pageConfig.userTermCorrections || []
        );
        if (localOverrideRules.length > 0) {
          const lasaIdx = this.terminologyIndex?.lasaIndex;
          const safeLocalRules = localOverrideRules.filter((r) => {
            if (violatesNegationGuard(r.from, r.to)) return false;
            if (isLasaProtected(r.from, r.to, lasaIdx)) {
              lasaProtected.push({ from: r.from, to: r.to, reason: 'LASA_CLINICAL_CONTRAST' });
              return false;
            }
            return true;
          });
          if (safeLocalRules.length > 0) {
            const ovRes = applyTermCorrections(refinedText, safeLocalRules);
            if (ovRes.appliedCount > 0) {
              refinedText = ovRes.text;
              for (const a of ovRes.applied) {
                autoApplied.push({ ...a, confidence: 1.0, stage: 'local-override', packKey: 'user-options' });
              }
            }
          }
        }
        const out = {
          text: refinedText,
          autoApplied,
          suggestions: serverRes.suggestions || [],
          lasaProtected,
          engine: serverRes.engine || 'cpu-ontology',
          fellBackToLocal: false,
        };
        this.lastTerminologyDiagnostics = {
          mode: 'SERVER_TEXT',
          ...out,
          primaryPack: serverRes.primaryPack || this.specialtyRouting.primaryPack,
          latencyMs: serverRes.latencyMs || 0,
        };
        return out;
      }

      // Transparent offline fallback to LOCAL_PACKS — never interrupts dictation!
      const localFallback = runTerminologyEngine(clean, this.terminologyIndex, {
        mode: 'LOCAL_PACKS',
        fallbackExactRules: this.pageConfig.termCorrections || [],
      });
      const out = {
        text: localFallback.text,
        autoApplied: localFallback.autoApplied,
        suggestions: localFallback.suggestions,
        lasaProtected: localFallback.lasaProtected,
        engine: 'local-fallback',
        fellBackToLocal: true,
      };
      this.lastTerminologyDiagnostics = {
        mode: 'SERVER_TEXT',
        ...out,
        primaryPack: this.specialtyRouting.primaryPack,
        latencyMs: localFallback.latencyMs,
      };
      return out;
    }

    const local = runTerminologyEngine(clean, this.terminologyIndex, {
      mode,
      fallbackExactRules: this.pageConfig.termCorrections || [],
    });
    const out = {
      text: local.text,
      autoApplied: local.autoApplied,
      suggestions: local.suggestions,
      lasaProtected: local.lasaProtected,
      engine: mode === 'OFF' ? 'exact-only' : 'local-symspell-phonetic',
      fellBackToLocal: false,
    };
    this.lastTerminologyDiagnostics = {
      mode,
      ...out,
      primaryPack: this.specialtyRouting.primaryPack,
      latencyMs: local.latencyMs,
    };
    return out;
  }

  _findLastWholePhraseMatch(text, fromPhrase) {
    const escaped = String(fromPhrase || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (!escaped) return null;
    const re = new RegExp(`(?<![A-Za-z0-9])${escaped}(?![A-Za-z0-9])`, 'gi');
    let lastMatch = null;
    let m;
    while ((m = re.exec(String(text || ''))) !== null) {
      lastMatch = { index: m.index, length: m[0].length };
    }
    return lastMatch;
  }

  _replaceLastOccurrenceInTarget(target, fromPhrase, toPhrase, { allowOverlay = false } = {}) {
    if (!target || !fromPhrase || !toPhrase) return false;
    const tag = (target.tagName || '').toUpperCase();
    if (tag === 'TEXTAREA' || tag === 'INPUT') {
      const val = String(target.value || '');
      const match = this._findLastWholePhraseMatch(val, fromPhrase);
      if (!match) return false;
      const idx = match.index;
      const end = idx + match.length;
      const next = val.slice(0, idx) + toPhrase + val.slice(end);
      try {
        target.setSelectionRange(idx, end);
        const ins = insertTextIntoEditable(target, toPhrase, {
          savedSelection: { type: 'form', target, start: idx, end },
          topDoc: document,
          allowOverlay,
        });
        if (ins.ok) return true;
      } catch {}
      // Safe fallback via native value setter
      const proto = tag === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(target, next);
      else target.value = next;
      target.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    }
    if (target.isContentEditable) {
      // Walk text nodes in reverse so rich HTML formatting (<p>, <b>, <br>) & Ctrl+Z undo stay intact!
      const doc = target.ownerDocument || document;
      const win = doc.defaultView || window;
      const textNodes = [];
      const walker = doc.createTreeWalker(target, 4 /* NodeFilter.SHOW_TEXT */);
      while (walker.nextNode()) {
        textNodes.push(walker.currentNode);
      }
      for (let i = textNodes.length - 1; i >= 0; i--) {
        const node = textNodes[i];
        const nodeVal = String(node.nodeValue || '');
        const match = this._findLastWholePhraseMatch(nodeVal, fromPhrase);
        if (!match) continue;
        try {
          const range = doc.createRange();
          range.setStart(node, match.index);
          range.setEnd(node, match.index + match.length);
          const sel = win.getSelection?.();
          if (sel) {
            target.focus?.();
            sel.removeAllRanges();
            sel.addRange(range);
          }
          let done = false;
          if (typeof doc.execCommand === 'function') {
            done = Boolean(doc.execCommand('insertText', false, toPhrase));
          }
          if (!done) {
            range.deleteContents();
            const repNode = doc.createTextNode(toPhrase);
            range.insertNode(repNode);
            if (sel) {
              const after = doc.createRange();
              after.setStartAfter(repNode);
              after.collapse(true);
              sel.removeAllRanges();
              sel.addRange(after);
            }
            target.dispatchEvent(new Event('input', { bubbles: true }));
          }
          return true;
        } catch {
          node.nodeValue =
            nodeVal.slice(0, match.index) + toPhrase + nodeVal.slice(match.index + match.length);
          target.dispatchEvent(new Event('input', { bubbles: true }));
          return true;
        }
      }
      return false;
    }
    return false;
  }

  handleQuickFixApply(suggestion) {
    if (!suggestion) return false;
    const target = this._resolveTargetEditable();
    if (!target) return false;
    const ok = this._replaceLastOccurrenceInTarget(target, suggestion.from, suggestion.to);
    if (ok) {
      this.overlay.setStatus(`Applied: ${suggestion.to}`);
    }
    return ok;
  }

  handlePanelSuggestionAccept(suggestion) {
    if (!suggestion || !this.overlay.els.panelTextarea) return false;
    const ta = this.overlay.els.panelTextarea;
    const ok = this._replaceLastOccurrenceInTarget(ta, suggestion.from, suggestion.to, { allowOverlay: true });
    if (ok) {
      this.overlay._persistLocalDraft(ta.value);
      this.lastPanelDictatedText = ta.value;
      this.overlay.setPanelStatus(`Applied suggestion: "${suggestion.from}" -> "${suggestion.to}"`);
      this._schedulePanelExtraction(ta.value, { delayMs: 450 });
    }
    return ok;
  }

  _clearPanelExtractionState() {
    if (this.panelExtractTimer) {
      clearTimeout(this.panelExtractTimer);
      this.panelExtractTimer = null;
    }
    this.panelExtractSeq += 1;
    this.lastPanelExtraction = null;
    this.overlay.clearPanelExtraction();
  }

  _schedulePanelExtraction(text, { delayMs = 450 } = {}) {
    if (this.pageConfig.enableMedicalExtraction === false) {
      this._clearPanelExtractionState();
      return;
    }
    if (this.panelExtractTimer) {
      clearTimeout(this.panelExtractTimer);
      this.panelExtractTimer = null;
    }
    const clean = String(text ?? '');
    if (!clean.trim()) {
      this.panelExtractSeq += 1;
      this.lastPanelExtraction = null;
      this.overlay.clearPanelExtraction();
      return;
    }
    if (delayMs <= 0) {
      this._runPanelExtraction(clean).catch(() => {});
      return;
    }
    this.panelExtractTimer = setTimeout(() => {
      this.panelExtractTimer = null;
      this._runPanelExtraction(this.overlay.getPanelText() || clean).catch(() => {});
    }, delayMs);
  }

  async _runPanelExtraction(rawText) {
    if (this.pageConfig.enableMedicalExtraction === false) return null;
    const clean = String(rawText ?? '');
    if (!clean.trim()) {
      this.lastPanelExtraction = null;
      this.overlay.clearPanelExtraction();
      return null;
    }
    const seq = ++this.panelExtractSeq;
    let res = await sendRuntimeMessage({
      type: 'EXTRACT_CLINICAL_ENTITIES',
      text: clean,
      overridePackKey: this.specialtyOverride || '',
      tabUrl: location.href,
      tabTitle: document.title || '',
    }).catch(() => null);

    if (res?.disabled) {
      this._clearPanelExtractionState();
      return null;
    }
    if (!res?.ok || !Array.isArray(res.entities)) {
      const local = extractClinicalEntities(clean);
      res = {
        ok: true,
        entities: local.entities || [],
        vitals: local.vitals || {},
        findings: local.findings || [],
        nerEngine: 'gazetteer+negex',
        latencyMs: local.latencyMs || 0,
      };
    }

    if (seq !== this.panelExtractSeq) return null;
    if (!this.overlay.panelOpen && !this.overlay.getPanelText().trim()) return null;

    this.lastPanelExtraction = res;
    this.overlay.setPanelExtraction(res);
    return res;
  }

  async _copyTextToClipboard(text) {
    const clean = String(text || '');
    if (!clean) return false;
    let copied = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(clean);
        copied = true;
      }
    } catch {
      copied = false;
    }
    if (!copied) {
      try {
        const tmp = document.createElement('textarea');
        tmp.value = clean;
        tmp.setAttribute('readonly', '');
        tmp.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;';
        document.body.appendChild(tmp);
        tmp.select();
        copied = Boolean(document.execCommand('copy'));
        tmp.remove();
      } catch {
        copied = false;
      }
    }
    return copied;
  }

  _sanitizeAuditIdentifier(raw, fallback = '') {
    const s = String(raw || '').split('/').pop().trim();
    if (!s) return fallback;
    return s.replace(/[^a-z0-9._-]/gi, '-').slice(0, 48) || fallback;
  }

  async handleCopyExtractedJson(extraction = this.lastPanelExtraction) {
    const entities = Array.isArray(extraction?.entities) ? extraction.entities : [];
    const payload = {
      entities: entities.map((e) => ({
        text: e.text,
        canonical: e.canonical || e.text,
        type: e.type,
        assertion: e.assertion || 'AFFIRMED',
        subject: e.subject || 'PATIENT',
        attributes: e.attributes || {},
        ...(e.linkedCode
          ? { linkedCode: e.linkedCode }
          : e.code
            ? { code: e.code, ...(e.codeSystem ? { codeSystem: e.codeSystem } : {}) }
            : {}),
      })),
      vitals: extraction?.vitals || {},
      findings: extraction?.findings || [],
      nerEngine: extraction?.nerEngine || 'gazetteer+negex',
    };
    const jsonText = JSON.stringify(payload, null, 2);
    const copied = await this._copyTextToClipboard(jsonText);
    this.overlay.setPanelStatus(
      copied
        ? `Copied structured JSON (${entities.length} terms).`
        : 'Copy blocked by browser.'
    );
    if (copied) {
      const negatedCount = entities.filter((e) => e?.assertion === 'NEGATED').length;
      this.emitAudit('PANEL_COPIED', {
        metadata: {
          mode: 'dictation-panel',
          insertedChars: jsonText.length,
          targetKind: 'clipboard',
          extractedEntityCount: entities.length,
          negatedEntityCount: negatedCount,
          nerEngine: this._sanitizeAuditIdentifier(extraction?.nerEngine, 'gazetteer-negex'),
          modelProfile: this._sanitizeAuditIdentifier(
            this.pageConfig.effectiveProfileId || this.pageConfig.modelProfile,
            'auto'
          ),
        },
      });
    }
    return { ok: copied, entityCount: entities.length, chars: jsonText.length };
  }

  async handleCopyExtractedBullets(extraction = this.lastPanelExtraction) {
    const entities = Array.isArray(extraction?.entities) ? extraction.entities : [];
    const ATTR_ORDER = [
      'laterality',
      'severity',
      'anatomy',
      'measurement',
      'strength',
      'dose',
      'frequency',
      'duration',
      'timing',
    ];
    const lines = entities.map((e) => {
      const assertion = e?.assertion || 'AFFIRMED';
      const attrs = e?.attributes && typeof e.attributes === 'object' ? e.attributes : {};
      const attrParts = [];
      if (attrs.allergyContext) attrParts.push('allergy context');
      for (const k of ATTR_ORDER) {
        if (attrs[k]) attrParts.push(`${k}: ${attrs[k]}`);
      }
      const attrStr = attrParts.length > 0 ? ` (${attrParts.join(', ')})` : '';
      const codeStr = e?.linkedCode?.code
        ? ` [${e.linkedCode.system || 'UMLS'}: ${e.linkedCode.code}${e.linkedCode.preferredName ? ` - ${e.linkedCode.preferredName}` : ''}]`
        : e?.code
          ? ` [${e.codeSystem || 'Code'}: ${e.code}]`
          : '';
      return `- [${assertion}] ${e?.text || ''} (${e?.type || 'TERM'})${attrStr}${codeStr}`;
    });
    const vitalsEntries = Object.entries(extraction?.vitals || {}).filter(([, v]) => v !== undefined && v !== '');
    if (vitalsEntries.length > 0) {
      lines.push(`- [VITALS] ${vitalsEntries.map(([k, v]) => `${k}: ${v}`).join(', ')}`);
    }
    const bulletsText = lines.join('\n');
    if (!bulletsText) {
      this.overlay.setPanelStatus('No extracted medical terms to copy.');
      return { ok: false, entityCount: 0, chars: 0 };
    }
    const copied = await this._copyTextToClipboard(bulletsText);
    this.overlay.setPanelStatus(
      copied
        ? `Copied clinical bullets (${entities.length} terms).`
        : 'Copy blocked by browser.'
    );
    if (copied) {
      const negatedCount = entities.filter((e) => e?.assertion === 'NEGATED').length;
      this.emitAudit('PANEL_COPIED', {
        metadata: {
          mode: 'dictation-panel',
          insertedChars: bulletsText.length,
          targetKind: 'clipboard',
          extractedEntityCount: entities.length,
          negatedEntityCount: negatedCount,
          nerEngine: this._sanitizeAuditIdentifier(extraction?.nerEngine, 'gazetteer-negex'),
          modelProfile: this._sanitizeAuditIdentifier(
            this.pageConfig.effectiveProfileId || this.pageConfig.modelProfile,
            'auto'
          ),
        },
      });
    }
    return { ok: copied, entityCount: entities.length, chars: bulletsText.length };
  }

  async handleTeachTermSubmit({ from, to, specialtyPack } = {}) {
    const check = validateCandidatePair(from, to, { origin: 'teach' });
    if (!check.ok) {
      return { ok: false, code: 'PHI_FIREWALL_REJECTED', phiCode: check.code, error: check.reason };
    }
    const pack = specialtyPack || this.specialtyRouting?.primaryPack || 'general-medicine';
    return sendRuntimeMessage({
      type: 'SUBMIT_TERMINOLOGY_CANDIDATE',
      from: check.from,
      to: check.to,
      specialtyPack: pack,
      origin: 'teach',
    });
  }

  handlePanelManualEdit(nextVal) {
    if (this.suppressPanelEditEvent) return;
    this._schedulePanelExtraction(nextVal, { delayMs: 450 });
    if (!this.terminologyBundle?.config?.passiveLearningEnabled) return;
    const prev = this.lastPanelDictatedText;
    if (!prev || prev === nextVal) return;
    this._schedulePassiveDiffCapture(prev, nextVal, () => {
      this.lastPanelDictatedText = nextVal;
    });
  }

  _isMidWordDeletion(beforeText, afterText) {
    const aTokens = String(beforeText || '').match(/[A-Za-z0-9'-]+/g) || [];
    const bTokens = String(afterText || '').match(/[A-Za-z0-9'-]+/g) || [];
    if (bTokens.length >= aTokens.length) return false;
    let p = 0;
    while (p < bTokens.length && aTokens[p].toLowerCase() === bTokens[p].toLowerCase()) p++;
    let s = 0;
    while (
      s < bTokens.length - p &&
      aTokens[aTokens.length - 1 - s].toLowerCase() === bTokens[bTokens.length - 1 - s].toLowerCase()
    ) {
      s++;
    }
    const deletedCount = aTokens.length - p - s;
    const insertedCount = bTokens.length - p - s;
    // Doctor deleted 1-3 words (e.g. Backspace before typing replacement) — preserve original snapshot!
    return deletedCount >= 1 && deletedCount <= 3 && insertedCount === 0;
  }

  _schedulePassiveDiffCapture(prevText, nextText, onDone, { delayMs = 1100 } = {}) {
    if (!this.terminologyBundle?.config?.passiveLearningEnabled) return;
    if (this.passiveDiffTimer) clearTimeout(this.passiveDiffTimer);
    const run = () => {
      this.passiveDiffTimer = null;
      const cand = extractPassiveDiffCandidate(prevText, nextText);
      if (cand) {
        const key = `${cand.from.toLowerCase()}=>${cand.to.toLowerCase()}`;
        if (!this.submittedPassiveKeys.has(key)) {
          this.submittedPassiveKeys.add(key);
          sendRuntimeMessage({
            type: 'SUBMIT_TERMINOLOGY_CANDIDATE',
            from: cand.from,
            to: cand.to,
            specialtyPack: this.specialtyRouting?.primaryPack || 'general-medicine',
            origin: 'passive_diff',
          }).catch(() => {});
        }
        if (typeof onDone === 'function') onDone();
        return;
      }
      // Keep original snapshot across temporary 1-3 word Backspace deletions so retyping still diffs cleanly
      if (!this._isMidWordDeletion(prevText, nextText)) {
        if (typeof onDone === 'function') onDone();
      }
    };
    if (delayMs <= 0) {
      run();
    } else {
      this.passiveDiffTimer = setTimeout(run, delayMs);
    }
  }

  // ---- Editable Element & Same-Origin Iframe Tracking ----

  _rememberEditable(node) {
    const host = getEditableHost(node);
    if (host && isEditableElement(host)) {
      this.lastEditableTarget = host;
      const sel = captureEditableSelection(host);
      if (sel) this.lastEditableSelection = sel;
    }
  }

  _bindDocumentFocusListeners(doc) {
    if (!doc || this.trackedIframeDocs.has(doc)) return;
    this.trackedIframeDocs.add(doc);

    const onFocusOrSelect = (ev) => {
      const target = ev?.target || doc.activeElement;
      if (target) this._rememberEditable(target);
      const active = findDeepActiveEditable(document);
      if (active) this._rememberEditable(active);
    };

    doc.addEventListener('focusin', onFocusOrSelect, true);
    doc.addEventListener('mouseup', onFocusOrSelect, true);
    doc.addEventListener('keyup', onFocusOrSelect, true);
    const handlePassiveVoiceTypingEvent = (ev, immediate = false) => {
      if (!this.terminologyBundle?.config?.passiveLearningEnabled) return;
      const win = this.lastVoiceTypingEditWindow;
      if (!win || !win.el) return;
      const matchesTarget =
        ev.target === win.el || (win.el.isContentEditable && ev.target && win.el.contains(ev.target));
      if (!matchesTarget) return;
      if (Date.now() - win.at > 30_000) {
        this.lastVoiceTypingEditWindow = null;
        return;
      }
      const nextVal = win.el.isContentEditable
        ? String(win.el.innerText ?? win.el.textContent ?? '')
        : String(win.el.value || '');
      if (nextVal && nextVal !== win.textSnapshot) {
        const prev = win.textSnapshot;
        this._schedulePassiveDiffCapture(
          prev,
          nextVal,
          () => {
            if (this.lastVoiceTypingEditWindow && this.lastVoiceTypingEditWindow.el === win.el) {
              this.lastVoiceTypingEditWindow.textSnapshot = nextVal;
            }
          },
          { delayMs: immediate ? 0 : 1100 }
        );
      }
    };

    doc.addEventListener('input', (ev) => handlePassiveVoiceTypingEvent(ev, false), true);
    doc.addEventListener('focusout', (ev) => handlePassiveVoiceTypingEvent(ev, true), true);
    doc.addEventListener('selectionchange', () => {
      const active = findDeepActiveEditable(document);
      if (active) this._rememberEditable(active);
    });
  }

  _scanAndBindSameOriginIframes(rootDoc = document) {
    let iframes;
    try {
      iframes = rootDoc.querySelectorAll('iframe');
    } catch {
      return;
    }
    for (const frame of iframes) {
      const bindFrame = () => {
        try {
          const innerDoc = frame.contentDocument;
          if (!innerDoc) return;
          this._bindDocumentFocusListeners(innerDoc);
          this._scanAndBindSameOriginIframes(innerDoc);
        } catch {
          // Cross-origin iframe — safely skipped
        }
      };
      bindFrame();
      if (!frame.__oosaiLoadHooked) {
        frame.__oosaiLoadHooked = true;
        frame.addEventListener('load', bindFrame);
      }
    }
  }

  attachFocusAndIframeTrackers() {
    this._bindDocumentFocusListeners(document);
    this._scanAndBindSameOriginIframes(document);
    const current = findDeepActiveEditable(document);
    if (current) this._rememberEditable(current);
  }

  _resolveTargetEditable() {
    const deepActive = findDeepActiveEditable(document);
    if (deepActive && isEditableElement(deepActive)) {
      this.lastEditableTarget = deepActive;
      const sel = captureEditableSelection(deepActive);
      if (sel) this.lastEditableSelection = sel;
      return deepActive;
    }
    if (this.lastEditableTarget && this.lastEditableTarget.isConnected && isEditableElement(this.lastEditableTarget)) {
      return this.lastEditableTarget;
    }
    return null;
  }

  _getHistoryStack(el) {
    let stack = this.voiceTypingHistoryByEl.get(el);
    if (!stack) {
      stack = [];
      this.voiceTypingHistoryByEl.set(el, stack);
    }
    return stack;
  }

  // ---- Route & OneHealth OP Form Detection (Event-Driven, Zero Polling!) ----

  startRouteAndDomObservers() {
    const scheduleEvaluation = (forceRouteCheck = false, delayMs = 220) => {
      if (this.routeDebounceTimer) clearTimeout(this.routeDebounceTimer);
      this.routeDebounceTimer = setTimeout(() => {
        this.routeDebounceTimer = null;
        this._scanAndBindSameOriginIframes(document);
        this.evaluateOneHealthPresence(forceRouteCheck);
      }, delayMs);
    };

    const onRouteChange = () => {
      this.lastHref = location.href;
      this._rebuildTerminologyState(this.terminologyBundle);
      scheduleEvaluation(true, 180);
      if (this.routeFollowupTimer) clearTimeout(this.routeFollowupTimer);
      this.routeFollowupTimer = setTimeout(() => {
        this.routeFollowupTimer = null;
        this.evaluateOneHealthPresence(true);
      }, 450);
    };

    window.addEventListener('hashchange', onRouteChange);
    window.addEventListener('popstate', onRouteChange);

    if (typeof MutationObserver !== 'undefined') {
      const rootNode = document.body || document.documentElement;
      if (rootNode) {
        this.domObserver = new MutationObserver((mutations) => {
          const hrefChanged = location.href !== this.lastHref;
          if (hrefChanged) {
            this.lastHref = location.href;
            scheduleEvaluation(true, 180);
            return;
          }
          let relevant = false;
          for (let i = 0; i < mutations.length; i++) {
            if (!isMutationInsideOverlay(mutations[i])) {
              relevant = true;
              break;
            }
          }
          if (!relevant) return;
          scheduleEvaluation(false, 240);
        });
        this.domObserver.observe(rootNode, { childList: true, subtree: true });
      }
    }
  }

  evaluateOneHealthPresence(forceScan = false) {
    const isAssessmentUrl = /patient-assessment/i.test(location.pathname + location.hash);
    const hasCandidate = hasOpFormDomCandidate();
    const candidateCount = hasCandidate ? document.querySelectorAll('.section-wrapper[id]').length : 0;

    if (!forceScan && !this.isOneHealthForm && !hasCandidate && !isAssessmentUrl) {
      return;
    }
    if (!forceScan && this.isOneHealthForm && candidateCount === this.lastCandidateCount && (hasCandidate || isAssessmentUrl)) {
      return;
    }
    this.lastCandidateCount = candidateCount;

    const schema = scanActiveOpForm();
    this.isOneHealthForm = Boolean(schema.isOpConsultationForm);
    this.overlay.setOneHealthFormVisible(
      this.isOneHealthForm,
      this.isOneHealthForm ? `${schema.sectionCount} active OP sections` : ''
    );
  }

  // ---- Audit Emission (Workstation-Attributed, Strictly Zero Transcript Text & Zero Audio) ----

  emitAudit(eventType, details = {}) {
    return sendRuntimeMessage({
      type: 'AUDIT_EVENT',
      event: {
        eventType,
        emrHost: location.hostname,
        ...details,
      },
    }).catch(() => {});
  }

  // ---- Workflow Triggers (Voice Typing, Dictation Panel, Smart Fill) ----

  async triggerWorkflowMode(mode, source = 'button') {
    const isActive = this.liveState === RecordingState.RECORDING || this.liveState === RecordingState.PAUSED;

    if (mode === 'dictation-panel') {
      if (this.overlay.panelOpen && this.activeMode === 'dictation-panel' && isActive) {
        await this.stopLiveDictation();
        return { action: 'stopped-panel' };
      }
      if (isActive && this.activeMode && this.activeMode !== 'dictation-panel') {
        await this.stopLiveDictation();
      }
      this.overlay.openPanel();
      if (source === 'hotkey' || source === 'popup' || source === 'mic-button') {
        await this.startLiveDictation('dictation-panel', { source: source === 'mic-button' ? 'button' : source });
      }
      return { action: 'opened-panel' };
    }

    // Voice Typing toggle
    if (this.activeMode === 'voice-typing' && isActive) {
      await this.stopLiveDictation();
      return { action: 'stopped-voice-typing' };
    }
    if (isActive && this.activeMode && this.activeMode !== 'voice-typing') {
      await this.stopLiveDictation();
    }
    // Never leave the Dictation Panel visually open while Voice Typing is actively inserting into page fields!
    if (this.overlay.panelOpen) {
      this.overlay.closePanel({ clearDraft: false });
    }
    await this.startLiveDictation('voice-typing', { source: source === 'mic-button' ? 'button' : source });
    return { action: 'started-voice-typing' };
  }

  async handleTogglePanel() {
    if (this.overlay.panelOpen) {
      this.overlay.closePanel({ clearDraft: true });
      return;
    }

    const isActive = this.liveState === RecordingState.RECORDING || this.liveState === RecordingState.PAUSED;
    if (isActive && this.activeMode === 'smart-fill') {
      await this.stopLiveDictation();
    }

    this.overlay.openPanel();

    // If Voice Typing is already actively recording when the doctor opens the Panel,
    // immediately switch that live session to Dictation Panel so spoken text flows into #panelTextarea!
    if (isActive && this.activeMode === 'voice-typing' && this.activeSessionId) {
      this.activeMode = 'dictation-panel';
      this.sessionLastTargetKind = 'panel';
      await sendRuntimeMessage({ type: 'SWITCH_LIVE_DICTATION_MODE', mode: 'dictation-panel' }).catch(() => {});
      this.overlay.setDictationState(
        'dictation-panel',
        this.liveState,
        this.liveState === RecordingState.PAUSED ? 'Paused' : 'Listening (Panel)...'
      );
    }
  }

  async handleMainMicClick() {
    if (this.liveState === RecordingState.RECORDING || this.liveState === RecordingState.PAUSED) {
      await this.stopLiveDictation();
      return;
    }
    await this.refreshPageConfig();
    const mode = this.overlay.panelOpen
      ? 'dictation-panel'
      : this.pageConfig.defaultMode || 'voice-typing';
    await this.triggerWorkflowMode(mode, 'mic-button');
  }

  async handlePanelMicToggle() {
    if (this.activeMode === 'dictation-panel' && (this.liveState === RecordingState.RECORDING || this.liveState === RecordingState.PAUSED)) {
      await this.stopLiveDictation();
    } else {
      await this.refreshPageConfig();
      await this.startLiveDictation('dictation-panel', { source: 'panel' });
    }
  }

  async handlePauseResumeToggle() {
    if (this.liveState === RecordingState.RECORDING) {
      const res = await sendRuntimeMessage({ type: 'PAUSE_LIVE_DICTATION' });
      if (res?.ok) {
        this.liveState = RecordingState.PAUSED;
        this.overlay.setDictationState(this.activeMode, RecordingState.PAUSED, 'Paused');
      }
    } else if (this.liveState === RecordingState.PAUSED) {
      const res = await sendRuntimeMessage({ type: 'RESUME_LIVE_DICTATION' });
      if (res?.ok) {
        this.liveState = RecordingState.RECORDING;
        this.overlay.setDictationState(this.activeMode, RecordingState.RECORDING, 'Listening...');
      }
    }
  }

  async startLiveDictation(mode, { source = 'button', handsFree = false } = {}) {
    await this.refreshPageConfig();
    if (mode === 'voice-typing') {
      const target = this._resolveTargetEditable();
      if (!target) {
        this.overlay.setStatus('Click an input field first');
        return { ok: false, error: 'Click into any text field before starting Voice Typing.' };
      }
      this.sessionLastTargetKind = getEditableKind(target, document);
    } else if (mode === 'dictation-panel') {
      this.overlay.openPanel();
      this.sessionLastTargetKind = 'panel';
    } else if (mode === 'smart-fill') {
      this.sessionLastTargetKind = 'onehealth-form';
    }

    const sessionId = `dict-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    this.overlay.setDictationState(mode, RecordingState.PROCESSING, 'Starting mic...');

    const res = await sendRuntimeMessage({
      type: 'START_LIVE_DICTATION',
      sessionId,
      mode,
      handsFree,
      specialtyPack: this.specialtyOverride || this.specialtyRouting?.primaryPack || '',
      initialPrompt: this.activeWhisperPrompt || '',
    });

    if (!res?.ok) {
      this.liveState = RecordingState.IDLE;
      this.activeMode = null;
      this.activeSessionId = null;
      if (res?.code === 'MIC_PERMISSION_REQUIRED') {
        this.overlay.setDictationState(mode, RecordingState.IDLE, 'Allow mic in opened tab');
      } else if (res?.code === 'CAPTURE_TAB_UNAVAILABLE') {
        this.overlay.setDictationState(mode, RecordingState.IDLE, 'Mic bridge tab unavailable');
      } else {
        this.overlay.setDictationState(mode, RecordingState.IDLE, res?.error || 'Mic unavailable');
      }
      return res;
    }

    this.activeSessionId = res.sessionId || sessionId;
    this.activeMode = mode;
    this.handsFreeEnabled = Boolean(handsFree);
    this.liveState = handsFree ? RecordingState.IDLE : RecordingState.RECORDING;
    this.sessionStartedAt = Date.now();
    this.sessionInsertedChars = 0;
    this.sessionCommandCount = 0;
    this.sessionCorrectionCount = 0;
    this.insertedChunksLog = [];

    this.overlay.setHandsFreeState(this.handsFreeEnabled);
    this.overlay.setDictationState(
      mode,
      this.liveState,
      handsFree ? 'Hands-free standby...' : mode === 'dictation-panel' ? 'Listening (Panel)...' : 'Listening...'
    );

    if (!handsFree) {
      this.emitAudit('DICTATION_STARTED', {
        metadata: {
          mode,
          source,
          model: String(res.modelId || this.pageConfig.sttModel || this.pageConfig.whisperModel).split('/').pop(),
          targetKind: this.sessionLastTargetKind,
        },
      });
    }

    return res;
  }

  async stopLiveDictation({ keepHandsFree = false, skipChunkChainWait = false, discardTail = false } = {}) {
    if (!this.activeSessionId) return { ok: true };
    const modeAtStop = this.activeMode || 'voice-typing';
    const startedAt = this.sessionStartedAt;
    this.liveState = RecordingState.PROCESSING;
    this.overlay.setDictationState(modeAtStop, RecordingState.PROCESSING, discardTail ? 'Closing...' : 'Finishing...');

    const res = await sendRuntimeMessage(
      discardTail
        ? { type: 'ABORT_LIVE_DICTATION' }
        : { type: 'STOP_LIVE_DICTATION', keepHandsFree }
    ).catch((err) => ({ ok: false, error: err?.message || String(err) }));

    // Ensure any earlier progressive chunks finish before applying final tail chunks
    if (!skipChunkChainWait) {
      await this.chunkApplyChain.catch(() => {});
    }

    if (discardTail) {
      if (modeAtStop === 'dictation-panel') {
        this.panelHistory = [];
        this.lastPanelDictatedText = '';
        this.overlay.clearLocalDraft();
        this._clearPanelExtractionState();
      }
      const durationMs = startedAt ? Math.max(0, Date.now() - startedAt) : Number(res?.durationMs || 0);
      this.emitAudit('DICTATION_STOPPED', {
        metadata: {
          mode: modeAtStop,
          durationMs,
          insertedChars: this.sessionInsertedChars,
          commandCount: this.sessionCommandCount,
          correctionCount: this.sessionCorrectionCount,
          model: String(res?.modelId || this.pageConfig.sttModel || this.pageConfig.whisperModel).split('/').pop(),
          targetKind: this.sessionLastTargetKind,
        },
      });
      this.activeSessionId = null;
      this.activeMode = null;
      this.liveState = RecordingState.IDLE;
      this.overlay.setAudioLevel(0);
      this.overlay.setDictationState(modeAtStop, RecordingState.IDLE, 'Ready');
      return { ok: true, discardedTail: true };
    }

    if (modeAtStop === 'smart-fill') {
      if (res?.smartFillResult) {
        await this._handleSmartFillResultEvent(res.smartFillResult);
      } else if (!res?.ok) {
        this.liveState = RecordingState.STOPPED;
        this.overlay.setDictationState('smart-fill', RecordingState.STOPPED, res?.error || 'Stop failed.');
        if (!keepHandsFree) {
          this.activeSessionId = null;
          this.activeMode = null;
        }
      }
      return res;
    }

    // Deterministically apply any uncovered tail chunks returned inline by STOP_LIVE_DICTATION
    if (Array.isArray(res?.tailChunks) && res.tailChunks.length > 0) {
      for (const tailEvt of res.tailChunks) {
        if (modeAtStop === 'dictation-panel' && !this.overlay.panelOpen) break;
        await this._enqueueChunkApply(tailEvt.text || '', modeAtStop, tailEvt, { suppressAutoStop: true });
      }
    }

    // Trigger clean extraction settle on Stop in Dictation Panel mode (never blocks Voice Typing)
    if (modeAtStop === 'dictation-panel' && this.overlay.panelOpen && this.pageConfig.enableMedicalExtraction !== false) {
      const panelText = this.overlay.getPanelText();
      if (panelText.trim()) {
        this._schedulePanelExtraction(panelText, { delayMs: 0 });
      }
    }

    const durationMs = startedAt ? Math.max(0, Date.now() - startedAt) : Number(res?.durationMs || 0);
    this.emitAudit('DICTATION_STOPPED', {
      metadata: {
        mode: modeAtStop,
        durationMs,
        insertedChars: this.sessionInsertedChars,
        commandCount: this.sessionCommandCount,
        correctionCount: this.sessionCorrectionCount,
        model: String(res?.modelId || this.pageConfig.sttModel || this.pageConfig.whisperModel).split('/').pop(),
        targetKind: this.sessionLastTargetKind,
      },
    });

    this.activeSessionId = null;
    this.activeMode = null;
    this.liveState = RecordingState.IDLE;
    this.overlay.setAudioLevel(0);
    this.overlay.setDictationState(
      modeAtStop,
      RecordingState.IDLE,
      this.sessionInsertedChars > 0 ? `Done (${this.sessionInsertedChars} chars)` : 'Ready'
    );

    return res;
  }

  async _enqueueChunkApply(rawText, mode, meta = {}, opts = {}) {
    const task = this.chunkApplyChain.then(() => this.applyTranscribedChunk(rawText, mode, meta, opts));
    this.chunkApplyChain = task.catch(() => {});
    const res = await task;
    // Trigger spoken "stop dictation" AFTER chunkApplyChain resolves so stopLiveDictation() NEVER self-deadlocks!
    if (res?.shouldAutoStop) {
      await this.stopLiveDictation({ skipChunkChainWait: true });
    }
    return res;
  }

  async _handleSmartFillResultEvent(evt) {
    if (evt.empty || !evt.transcript) {
      this.liveState = RecordingState.STOPPED;
      this.overlay.setDictationState('smart-fill', RecordingState.STOPPED, 'No speech captured.');
      if (!this.handsFreeEnabled) {
        this.activeSessionId = null;
        this.activeMode = null;
      }
      return;
    }
    await this.runSmartFillFromTranscript(evt.transcript, {
      source: this.handsFreeEnabled ? 'hands-free' : 'mic',
      trailingRemoves: evt.trailingRemoves || [],
      sttMeta: evt,
    });
    this.liveState = RecordingState.STOPPED;
    this.overlay.setDictationState(
      'smart-fill',
      RecordingState.STOPPED,
      this.lastPipelineResult
        ? `Filled ${this.lastPipelineResult.fillResult.totalFilled} field(s) (STT ${evt.sttLatencyMs}ms).`
        : 'Ready'
    );
    if (!this.handsFreeEnabled) {
      this.activeSessionId = null;
      this.activeMode = null;
    }
  }

  // ---- Incoming Offscreen Mic Events ----

  async handleMicEvent(evt) {
    if (!evt || !evt.kind) return;

    if (evt.kind === 'level') {
      this.overlay.setAudioLevel(evt.rms || 0);
      return;
    }

    if (evt.kind === 'state_change') {
      this.liveState = evt.state || this.liveState;
      this.overlay.setDictationState(evt.mode || this.activeMode, this.liveState);
      return;
    }

    if (evt.kind === 'session_stopped') {
      if (evt.sessionId && this.activeSessionId && evt.sessionId !== this.activeSessionId) return;
      const prevMode = this.activeMode || evt.mode || 'voice-typing';
      this.activeSessionId = null;
      this.activeMode = null;
      this.handsFreeEnabled = false;
      this.liveState = RecordingState.IDLE;
      this.overlay.setAudioLevel(0);
      this.overlay.setHandsFreeState(false);
      const statusMsg =
        evt.reason === 'superseded'
          ? 'Switched to another tab'
          : evt.reason === 'capture_tab_closed'
            ? 'Mic bridge tab closed'
            : 'Ready';
      this.overlay.setDictationState(prevMode, RecordingState.IDLE, statusMsg);
      return;
    }

    if (evt.kind === 'transcript_chunk') {
      if (evt.sessionId && evt.sessionId !== this.activeSessionId) return;
      const mode =
        this.activeMode === 'dictation-panel' || (this.overlay.panelOpen && this.activeMode && this.activeMode !== 'smart-fill')
          ? 'dictation-panel'
          : evt.mode || this.activeMode || 'voice-typing';
      await this._enqueueChunkApply(evt.text || '', mode, evt);
      return;
    }

    if (evt.kind === 'smart_fill_command') {
      if (evt.command === VoiceCommand.START) {
        this.emitAudit('SESSION_STARTED', { metadata: { mode: 'smart-fill', source: 'hands-free' } });
      } else if (evt.command === VoiceCommand.PAUSE) {
        this.emitAudit('SESSION_PAUSED', { metadata: { mode: 'smart-fill' } });
      } else if (evt.command === VoiceCommand.RESUME) {
        this.emitAudit('SESSION_RESUMED', { metadata: { mode: 'smart-fill' } });
      } else if (evt.command === VoiceCommand.RESTART) {
        this.emitAudit('SESSION_RESTARTED', { metadata: { mode: 'smart-fill' } });
      }
      return;
    }

    if (evt.kind === 'smart_fill_result') {
      await this._handleSmartFillResultEvent(evt);
    }
  }

  /**
   * Parses spoken commands + runs 3-tier medical terminology engine (OFF / LOCAL_PACKS / SERVER_TEXT
   * with LASA guard & offline fallback) and inserts directly into the active editable field or Dictation Panel.
   */
  async applyTranscribedChunk(rawText, mode, meta = {}, { suppressAutoStop = false } = {}) {
    const parsed = parseDictationCommands(rawText, {
      termCorrections: [],
    });
    if (parsed.actions.length === 0) return { insertedChars: 0, stopped: false };

    const chunkAutoApplied = [];
    const chunkSuggestions = [];
    const chunkLasaProtected = [];
    let chunkCorrectionCount = 0;

    for (const action of parsed.actions) {
      if (action.type !== DictationActionType.TEXT) continue;
      const refined = await this._refineTextWithTerminology(action.text);
      action.text = refined.text;
      if (refined.autoApplied?.length) {
        chunkAutoApplied.push(...refined.autoApplied);
        chunkCorrectionCount += refined.autoApplied.length;
      }
      if (refined.suggestions?.length) {
        chunkSuggestions.push(...refined.suggestions);
      }
      if (refined.lasaProtected?.length) {
        chunkLasaProtected.push(...refined.lasaProtected);
      }
    }

    this.sessionCommandCount += parsed.commandCount;
    this.sessionCorrectionCount += chunkCorrectionCount;

    let chunkInsertedChars = 0;
    let scratched = 0;
    let prevActionWasTextInChunk = false;

    const effectiveMode =
      mode === 'dictation-panel' || (this.activeMode === 'dictation-panel' && mode !== 'smart-fill')
        ? 'dictation-panel'
        : mode;

    if (effectiveMode === 'dictation-panel') {
      if (!this.overlay.panelOpen) {
        return { insertedChars: 0, stopped: false };
      }
      const textarea = this.overlay.els.panelTextarea;
      if (textarea) {
        const panelFocused = this.overlay.shadow?.activeElement === textarea;
        this.suppressPanelEditEvent = true;
        try {
          for (const action of parsed.actions) {
            if (action.type === DictationActionType.STOP) break;
            const curVal = String(textarea.value || '');
            const endSel = { type: 'form', target: textarea, start: curVal.length, end: curVal.length };
            const beforeText = panelFocused
              ? getTextBeforeCursor(textarea)
              : getTextBeforeCursor(textarea, { savedSelection: endSel });
            const plan = computeTextEditPlan(beforeText, action, this.panelHistory);
            if (plan.op === 'insert') {
              const ins = insertTextIntoEditable(textarea, plan.text, {
                deleteBeforeCount: plan.deleteBeforeCount,
                savedSelection: panelFocused ? null : endSel,
                topDoc: document,
                allowOverlay: true,
              });
              if (ins.ok) {
                chunkInsertedChars += ins.insertedChars;
                if (plan.recordInHistory) {
                  recordInsertionInHistory(this.panelHistory, ins.insertedText, {
                    deletedBefore: ins.deletedBefore || 0,
                    actionType: action.type,
                    coalesceWithPrevious: prevActionWasTextInChunk && action.type === DictationActionType.PUNCTUATION,
                  });
                }
              }
              prevActionWasTextInChunk = action.type === DictationActionType.TEXT;
            } else if (plan.op === 'scratch') {
              const del = deleteLastInsertedFromEditable(textarea, plan.expectedText, {
                savedSelection: panelFocused ? null : endSel,
                topDoc: document,
                allowOverlay: true,
              });
              this.panelHistory.pop();
              if (del.ok) scratched++;
              prevActionWasTextInChunk = false;
            } else {
              prevActionWasTextInChunk = false;
            }
          }
        } finally {
          this.suppressPanelEditEvent = false;
        }
        this.overlay._persistLocalDraft(textarea.value);
        this.lastPanelDictatedText = textarea.value;
        this.overlay.scrollPanelToBottom();
        if (chunkAutoApplied.length > 0 || chunkSuggestions.length > 0) {
          this.overlay.updatePanelTerminologyFeedback({
            autoApplied: chunkAutoApplied,
            suggestions: chunkSuggestions,
          });
        }
        // Debounced (450 ms) clinical entity extraction ONLY in Dictation Panel (Voice Typing stays zero-NER-latency!)
        if (this.pageConfig.enableMedicalExtraction !== false && textarea.value.trim()) {
          this._schedulePanelExtraction(textarea.value, { delayMs: 450 });
        }
      }
    } else {
      // Voice Typing directly into the focused page/iframe editable field!
      const target = this._resolveTargetEditable();
      if (!target) {
        this.overlay.setStatus('Focus a field to insert');
        return { insertedChars: 0, stopped: false };
      }
      this.sessionLastTargetKind = getEditableKind(target, document);
      const singleLine = isSingleLineInput(target);
      const history = this._getHistoryStack(target);

      for (const action of parsed.actions) {
        if (action.type === DictationActionType.STOP) break;
        const beforeText = getTextBeforeCursor(target, {
          savedRange: this.lastEditableSelection?.range,
          savedSelection: this.lastEditableSelection,
        });
        const plan = computeTextEditPlan(beforeText, action, history, { singleLine });

        if (plan.op === 'insert') {
          const ins = insertTextIntoEditable(target, plan.text, {
            deleteBeforeCount: plan.deleteBeforeCount,
            savedSelection: this.lastEditableSelection,
            topDoc: document,
          });
          if (ins.ok) {
            chunkInsertedChars += ins.insertedChars;
            this.lastEditableSelection = captureEditableSelection(target);
            if (plan.recordInHistory) {
              recordInsertionInHistory(history, ins.insertedText, {
                deletedBefore: ins.deletedBefore || 0,
                actionType: action.type,
                coalesceWithPrevious: prevActionWasTextInChunk && action.type === DictationActionType.PUNCTUATION,
              });
            }
          }
          prevActionWasTextInChunk = action.type === DictationActionType.TEXT;
        } else if (plan.op === 'scratch') {
          const del = deleteLastInsertedFromEditable(target, plan.expectedText, {
            savedSelection: this.lastEditableSelection,
            topDoc: document,
          });
          history.pop();
          if (del.ok) {
            scratched++;
            this.lastEditableSelection = captureEditableSelection(target);
          }
          prevActionWasTextInChunk = false;
        } else {
          prevActionWasTextInChunk = false;
        }
      }
      // Snapshot target editor for Voice Typing quick-fix chip & opt-in 30s passive diff window
      if (chunkInsertedChars > 0) {
        const snapText = target.isContentEditable
          ? String(target.innerText ?? target.textContent ?? '')
          : String(target.value || '');
        this.lastVoiceTypingEditWindow = { el: target, textSnapshot: snapText, at: Date.now() };
      }
      if (chunkSuggestions.length > 0 && (this.terminologyBundle?.config?.mode || 'OFF') !== 'OFF') {
        this.overlay.showQuickFixChip(chunkSuggestions[0], 8000);
      }
    }

    this.sessionInsertedChars += chunkInsertedChars;
    this.insertedChunksLog.push({
      mode: effectiveMode,
      rawText,
      insertedChars: chunkInsertedChars,
      scratched,
      hasStopCommand: parsed.hasStopCommand,
      autoApplied: chunkAutoApplied,
      suggestions: chunkSuggestions,
      lasaProtected: chunkLasaProtected,
      modelId: meta.modelId || this.pageConfig.sttModel || this.pageConfig.whisperModel,
      at: Date.now(),
    });

    if (chunkInsertedChars > 0) {
      this.emitAudit('TEXT_INSERTED', {
        latencyMs: Number(meta.latencyMs || 0),
        metadata: {
          mode: effectiveMode,
          insertedChars: chunkInsertedChars,
          commandCount: parsed.commandCount,
          correctionCount: chunkCorrectionCount,
          ...(chunkSuggestions.length > 0 ? { suggestionCount: chunkSuggestions.length } : {}),
          targetKind: effectiveMode === 'dictation-panel' ? 'panel' : this.sessionLastTargetKind,
          model: String(meta.modelId || this.pageConfig.sttModel || this.pageConfig.whisperModel).split('/').pop(),
        },
      });
    }

    if (scratched > 0) {
      this.overlay.setStatus('Scratched last phrase');
      if (effectiveMode === 'dictation-panel') this.overlay.setPanelStatus('Scratched last phrase');
    } else if (chunkInsertedChars > 0 && !parsed.hasStopCommand) {
      this.overlay.setStatus(`Inserted (+${chunkInsertedChars})`);
      if (effectiveMode === 'dictation-panel') this.overlay.setPanelStatus(`Dictated (+${chunkInsertedChars} chars)`);
    }

    if (
      !suppressAutoStop &&
      parsed.hasStopCommand &&
      (this.liveState === RecordingState.RECORDING || this.liveState === RecordingState.PAUSED)
    ) {
      return { insertedChars: chunkInsertedChars, stopped: true, shouldAutoStop: true };
    }

    return { insertedChars: chunkInsertedChars, stopped: false, shouldAutoStop: false };
  }

  // ---- Dictation Panel Actions (Insert into Field / Copy) ----

  async handlePanelInsert(draftText) {
    // If the doctor clicked Insert while still actively dictating into the Panel,
    // stop and flush the final spoken tail into the panel before inserting!
    if (
      this.activeMode === 'dictation-panel' &&
      (this.liveState === RecordingState.RECORDING || this.liveState === RecordingState.PAUSED)
    ) {
      await this.stopLiveDictation();
      draftText = this.overlay.getPanelText();
    }

    const clean = String(draftText || '');
    if (!clean.trim()) {
      this.overlay.setPanelStatus('Nothing to insert yet.');
      return { ok: false, error: 'Empty draft' };
    }
    const target = this._resolveTargetEditable();
    if (!target) {
      this.overlay.setPanelStatus('Click into a report or form field first, then click Insert.');
      return { ok: false, error: 'No target field focused' };
    }

    const beforeText = getTextBeforeCursor(target, {
      savedRange: this.lastEditableSelection?.range,
      savedSelection: this.lastEditableSelection,
    });
    const needsSpace = beforeText.length > 0 && !/[\s\n]$/.test(beforeText) && !/^[.,;:!?\n]/.test(clean);
    const toInsert = needsSpace ? ` ${clean}` : clean;

    const ins = insertTextIntoEditable(target, toInsert, {
      savedSelection: this.lastEditableSelection,
      topDoc: document,
    });
    if (!ins.ok) {
      this.overlay.setPanelStatus(ins.error || 'Insert failed.');
      return ins;
    }

    const history = this._getHistoryStack(target);
    recordInsertionInHistory(history, ins.insertedText, { deletedBefore: ins.deletedBefore || 0 });
    this.lastEditableSelection = captureEditableSelection(target);

    // Clear local draft and close the floating panel immediately after insert so the doctor's field is unobstructed!
    this.panelHistory = [];
    this.overlay.closePanel({ clearDraft: true });
    this.overlay.setPanelStatus(`Inserted ${ins.insertedChars} chars and cleared draft.`);
    this.overlay.setStatus(`Inserted (${ins.insertedChars} chars)`);

    this.emitAudit('TEXT_INSERTED', {
      metadata: {
        mode: 'dictation-panel',
        insertedChars: ins.insertedChars,
        targetKind: ins.kind,
        model: String(this.pageConfig.sttModel || this.pageConfig.whisperModel).split('/').pop(),
      },
    });
    return ins;
  }

  async handlePanelCopy(draftText) {
    if (
      this.activeMode === 'dictation-panel' &&
      (this.liveState === RecordingState.RECORDING || this.liveState === RecordingState.PAUSED)
    ) {
      await this.stopLiveDictation();
      draftText = this.overlay.getPanelText();
    }
    const clean = String(draftText || '');
    if (!clean.trim()) {
      this.overlay.setPanelStatus('Nothing to copy.');
      return { ok: false };
    }
    let copied = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(clean);
        copied = true;
      }
    } catch {
      copied = false;
    }
    if (!copied && this.overlay.els.panelTextarea) {
      try {
        this.overlay.els.panelTextarea.focus();
        this.overlay.els.panelTextarea.select();
        copied = Boolean(document.execCommand('copy'));
      } catch {
        copied = false;
      }
    }

    this.overlay.setPanelStatus(copied ? `Copied ${clean.length} chars to clipboard.` : 'Copy blocked by browser.');
    if (copied) {
      this.emitAudit('PANEL_COPIED', {
        metadata: {
          mode: 'dictation-panel',
          insertedChars: clean.length,
          targetKind: 'clipboard',
        },
      });
    }
    return { ok: copied, chars: clean.length };
  }

  // ---- Optional OneHealth OP Smart Fill Workflow ----

  async handleSmartFillCommand(cmd) {
    if (cmd === VoiceCommand.START) {
      return this.startLiveDictation('smart-fill', { source: 'button', handsFree: false });
    }
    if (cmd === VoiceCommand.PAUSE) {
      const res = await sendRuntimeMessage({ type: 'PAUSE_LIVE_DICTATION' });
      if (res?.ok) {
        this.liveState = RecordingState.PAUSED;
        this.overlay.setDictationState('smart-fill', RecordingState.PAUSED, 'Paused');
        this.emitAudit('SESSION_PAUSED', { metadata: { mode: 'smart-fill' } });
      }
      return res;
    }
    if (cmd === VoiceCommand.RESUME) {
      const res = await sendRuntimeMessage({ type: 'RESUME_LIVE_DICTATION' });
      if (res?.ok) {
        this.liveState = RecordingState.RECORDING;
        this.overlay.setDictationState('smart-fill', RecordingState.RECORDING, 'Listening (Smart Fill)...');
        this.emitAudit('SESSION_RESUMED', { metadata: { mode: 'smart-fill' } });
      }
      return res;
    }
    if (cmd === VoiceCommand.RESTART) {
      const res = await sendRuntimeMessage({ type: 'RESTART_LIVE_DICTATION' });
      if (res?.ok) {
        this.liveState = RecordingState.RECORDING;
        this.overlay.setDictationState('smart-fill', RecordingState.RECORDING, 'Restarted — listening...');
        this.emitAudit('SESSION_RESTARTED', { metadata: { mode: 'smart-fill' } });
      }
      return res;
    }
    if (cmd === VoiceCommand.STOP) {
      return this.stopLiveDictation({ keepHandsFree: this.handsFreeEnabled });
    }
    return { ok: false, error: `Unknown command: ${cmd}` };
  }

  async toggleHandsFreeSmartFill() {
    if (this.handsFreeEnabled) {
      this.handsFreeEnabled = false;
      this.overlay.setHandsFreeState(false);
      await sendRuntimeMessage({ type: 'ABORT_LIVE_DICTATION' }).catch(() => {});
      this.activeSessionId = null;
      this.activeMode = null;
      this.liveState = RecordingState.IDLE;
      this.overlay.setDictationState('smart-fill', RecordingState.IDLE, 'Hands-free OFF');
      return { enabled: false };
    }
    const res = await this.startLiveDictation('smart-fill', { source: 'hands-free', handsFree: true });
    return { enabled: Boolean(res?.ok), ...res };
  }

  async processWavBuffer(arrayBuffer, filename = 'dictation.wav', externalRemoves = []) {
    const t0 = performance.now();
    this.overlay.setDictationState('smart-fill', RecordingState.PROCESSING, 'Decoding WAV locally...');
    const float32Pcm = await decodeWavTo16kFloat32(arrayBuffer);

    const sttRes = await this.sttStream.transcribePcmChunked(float32Pcm, {
      specialtyPack: this.specialtyOverride || this.specialtyRouting?.primaryPack || '',
      initialPrompt: this.activeWhisperPrompt || '',
    });
    if (!sttRes?.ok) {
      this.overlay.setDictationState('smart-fill', RecordingState.STOPPED, `STT failed: ${sttRes?.error || 'unknown'}`);
      throw new Error(sttRes?.error || 'STT failed');
    }

    const result = await this.runSmartFillFromTranscript(sttRes.text || '', {
      source: 'wav-import',
      trailingRemoves: externalRemoves,
      sttMeta: sttRes,
      tStart: t0,
    });
    void filename;
    this.overlay.setDictationState(
      'smart-fill',
      RecordingState.STOPPED,
      `Filled ${result.fillResult.totalFilled} field(s) in ${result.totalLatencyMs}ms (STT ${sttRes.latencyMs}ms).`
    );
    return result;
  }

  async runSmartFillFromTranscript(rawTranscript, { source = 'mic', trailingRemoves = [], sttMeta = {}, tStart = performance.now() } = {}) {
    const termRefined = await this._refineTextWithTerminology(rawTranscript);
    const correctedTranscript = termRefined.text || applyTermCorrections(rawTranscript, this.pageConfig.termCorrections || []).text;
    const preprocessed = preprocessTranscriptCommands(correctedTranscript);

    const enableMedicalExtraction = this.pageConfig.enableMedicalExtraction !== false;
    let extractedEntities = null;
    let extractionMeta = null;
    if (enableMedicalExtraction && preprocessed.cleanedText.trim()) {
      const extRes = await sendRuntimeMessage({
        type: 'EXTRACT_CLINICAL_ENTITIES',
        text: preprocessed.cleanedText,
        overridePackKey: this.specialtyOverride || '',
        tabUrl: location.href,
        tabTitle: document.title || '',
      }).catch(() => null);
      if (extRes?.ok && Array.isArray(extRes.entities)) {
        extractedEntities = extRes.entities;
        extractionMeta = extRes;
      } else {
        const localExt = extractClinicalEntities(preprocessed.cleanedText);
        extractedEntities = localExt.entities || [];
        extractionMeta = { nerEngine: 'gazetteer+negex', entities: extractedEntities };
      }
    }

    const parsed = parseClinicalDictation(preprocessed.cleanedText, [], {
      extractedEntities: extractedEntities || undefined,
      enableMedicalExtraction,
    });
    const { cleanedData, appliedRemovals, unmatchedRemovals } = applyRemoveCommands(parsed, trailingRemoves);

    const matchRes = await sendRuntimeMessage({ type: 'MATCH_CLINICAL_DATA', cleanedData });
    if (!matchRes?.ok || !matchRes.normalized) {
      throw new Error(matchRes?.error || 'Master catalog matching failed');
    }

    const formSchema = scanActiveOpForm();
    const fillPlan = buildBatchFillPlan(formSchema, matchRes.normalized);
    const fillResult = await executeBatchFill(fillPlan);
    const totalLatencyMs = Math.round(performance.now() - tStart);

    this.lastUndoRecord = fillResult.undoRecord;
    const unmatched = {
      medications: matchRes.normalized.unmatchedMedications || [],
      investigations: matchRes.normalized.unmatchedInvestigations || [],
      diagnoses: matchRes.normalized.unmatchedDiagnoses || [],
    };
    const totalUnmatched =
      unmatched.medications.length + unmatched.investigations.length + unmatched.diagnoses.length;
    const skippedSections = Array.from(new Set((fillPlan.skippedNotOnForm || []).map((s) => s.section).filter(Boolean)));

    const allExtracted = Array.isArray(extractedEntities)
      ? extractedEntities
      : Array.isArray(parsed.extractedEntities)
        ? parsed.extractedEntities
        : [];
    const extractedEntityCount = allExtracted.length;
    const negatedEntityCount = allExtracted.filter((e) => e?.assertion === 'NEGATED').length;
    const rawBackend =
      sttMeta.runtimeBackend ||
      (/-webgpu$/i.test(String(sttMeta.engine || '')) ? 'webgpu' : '') ||
      this.pageConfig.runtimeBackend ||
      'wasm';
    const runtimeBackend = rawBackend === 'webgpu' ? 'webgpu' : 'wasm';
    const nerEngine = this._sanitizeAuditIdentifier(
      extractionMeta?.nerEngine,
      enableMedicalExtraction ? 'gazetteer-negex' : 'disabled'
    );
    const modelProfile = this._sanitizeAuditIdentifier(
      this.pageConfig.effectiveProfileId || this.pageConfig.modelProfile,
      'auto'
    );

    const pipelineResult = {
      ok: true,
      transcript: rawTranscript,
      cleanedTranscript: preprocessed.cleanedText,
      restarted: preprocessed.restarted,
      detectedCommands: preprocessed.detectedCommands,
      extractedEntities: allExtracted,
      extractedEntityCount,
      negatedEntityCount,
      nerEngine,
      modelProfile,
      runtimeBackend,
      appliedRemovals,
      unmatchedRemovals,
      unmatched,
      skippedSections,
      fillPlan,
      fillResult: {
        totalFilled: fillResult.totalFilled,
        filledBreakdown: fillResult.filledBreakdown,
        warnings: fillResult.warnings,
      },
      sttLatencyMs: Number(sttMeta.latencyMs ?? sttMeta.sttLatencyMs ?? 0),
      totalLatencyMs,
      audioDurationSec: Number(sttMeta.durationSec ?? sttMeta.audioDurationSec ?? 0),
      sttEngine: sttMeta.engine || `${String(this.pageConfig.sttModel || this.pageConfig.whisperModel).split('/').pop()}-wasm`,
      modelId: sttMeta.modelId || this.pageConfig.sttModel || this.pageConfig.whisperModel,
      vadEngine: sttMeta.vadEngine || 'wasm',
      sttThreads: Number(sttMeta.sttThreads || 1),
      crossOriginIsolated: Boolean(sttMeta.crossOriginIsolated),
      maxIpcChunkBytes: Number(sttMeta.maxIpcChunkBytes || 0),
      ipcChunkCount: Number(sttMeta.ipcChunkCount || 0),
      progressiveSegmentsReused: Number(sttMeta.progressiveSegmentsReused || 0),
    };

    this.lastPipelineResult = pipelineResult;
    this.overlay.showSmartFillReview({
      transcript: preprocessed.cleanedText || rawTranscript,
      fillResult,
      appliedRemovals,
      unmatched,
      skippedSections,
      canUndo: Boolean(this.lastUndoRecord),
    });

    const removedCategories = {};
    for (const r of appliedRemovals) {
      const cat = String(r.section || 'other').replace(/[^a-z0-9_-]/gi, '').slice(0, 32) || 'other';
      removedCategories[cat] = (removedCategories[cat] || 0) + 1;
    }

    await this.emitAudit('FORM_AUTOFILLED', {
      patientVisitRef: formSchema.patientContext?.visitRef || null,
      filledCount: fillResult.totalFilled,
      unmatchedCount: totalUnmatched,
      removedCount: appliedRemovals.length,
      latencyMs: totalLatencyMs,
      metadata: {
        mode: 'smart-fill',
        source,
        variant: formSchema.variant,
        filledBreakdown: fillResult.filledBreakdown,
        skippedSections,
        ...(appliedRemovals.length > 0 ? { removedCategories } : {}),
        sttEngine: pipelineResult.sttEngine,
        vadEngine: pipelineResult.vadEngine,
        sttThreads: pipelineResult.sttThreads,
        progressiveSegments: pipelineResult.progressiveSegmentsReused,
        audioDurationSec: pipelineResult.audioDurationSec,
        extractedEntityCount,
        negatedEntityCount,
        modelProfile,
        runtimeBackend,
        nerEngine,
      },
    });

    return pipelineResult;
  }

  async handleUndo() {
    if (!this.lastUndoRecord) return { ok: false, error: 'Nothing to undo' };
    const undone = await undoBatchFill(this.lastUndoRecord);
    this.lastUndoRecord = null;
    this.overlay.setUndoEnabled(false);
    this.overlay.setStatus('Auto-fill undone');
    await this.emitAudit('FORM_UNDONE', {
      metadata: { mode: 'smart-fill', undoneCount: undone.undoneCount },
    });
    return { ok: true, ...undone };
  }

  // ---- Loopback-Only E2E Bridge ----

  registerLoopbackTestBridge() {
    window.addEventListener('oosai:test-command', async (ev) => {
      const detail = ev.detail || {};
      const requestId = detail.requestId || '';
      try {
        let result;
        if (detail.action === 'getStatus') {
          result = await sendRuntimeMessage({ type: 'GET_STATUS' });
        } else if (detail.action === 'enrollWorkstation') {
          const r = await sendRuntimeMessage({ type: 'ENROLL_WORKSTATION', payload: detail.payload || {} });
          if (!r?.ok) {
            throw new Error(r?.error || 'Workstation enrollment failed');
          }
          result = r;
        } else if (detail.action === 'saveItSetup') {
          result = await sendRuntimeMessage({ type: 'SAVE_IT_SETUP', payload: detail.payload || {} });
        } else if (detail.action === 'saveUserPrefs') {
          result = await sendRuntimeMessage({ type: 'SAVE_USER_PREFS', prefs: detail.prefs || {} });
          await this.refreshPageConfig();
        } else if (detail.action === 'scanForm') {
          result = scanActiveOpForm();
        } else if (detail.action === 'warmupStt') {
          result = await sendRuntimeMessage({ type: 'WARMUP_STT', modelId: detail.modelId });
        } else if (detail.action === 'flushAudit') {
          result = await sendRuntimeMessage({ type: 'FLUSH_AUDIT_OUTBOX' });
        } else if (detail.action === 'triggerMode') {
          result = await this.triggerWorkflowMode(detail.mode || 'voice-typing', detail.source || 'hotkey');
        } else if (detail.action === 'stopLiveDictation') {
          result = await this.stopLiveDictation({ keepHandsFree: Boolean(detail.keepHandsFree) });
        } else if (detail.action === 'panelInsert') {
          result = await this.handlePanelInsert(detail.text !== undefined ? detail.text : this.overlay.getPanelText());
        } else if (detail.action === 'panelCopy') {
          result = await this.handlePanelCopy(detail.text !== undefined ? detail.text : this.overlay.getPanelText());
        } else if (detail.action === 'enableHandsFree') {
          const r = await this.startLiveDictation('smart-fill', { source: 'hands-free', handsFree: true });
          result = { enabled: Boolean(r?.ok), ...r };
        } else if (detail.action === 'disableHandsFree') {
          this.handsFreeEnabled = false;
          this.overlay.setHandsFreeState(false);
          result = await sendRuntimeMessage({ type: 'ABORT_LIVE_DICTATION' });
          this.activeSessionId = null;
          this.activeMode = null;
          this.liveState = RecordingState.IDLE;
        } else if (detail.action === 'getSessionState') {
          const micState = await sendRuntimeMessage({ type: 'GET_LIVE_MIC_STATE' }).catch(() => ({}));
          const pageHeapBytes = Number(globalThis.performance?.memory?.usedJSHeapSize || 0);
          const pageJsHeapUsedMB = pageHeapBytes > 0 ? +(pageHeapBytes / 1024 / 1024).toFixed(2) : null;
          result = {
            ...micState,
            offscreenJsHeapUsedMB: micState?.jsHeapUsedMB ?? null,
            jsHeapUsedMB: pageJsHeapUsedMB,
            activeMode: this.activeMode,
            liveState: this.liveState,
            isOneHealthForm: this.isOneHealthForm,
            panelOpen: this.overlay.panelOpen,
            panelText: this.overlay.getPanelText(),
            extractedEntities: this.lastPanelExtraction?.entities || [],
            lastPanelExtraction: this.lastPanelExtraction,
            insertedChunksLog: [...this.insertedChunksLog],
            lastPipelineResult: this.lastPipelineResult,
          };
        } else if (detail.action === 'extractEntities') {
          result = await this._runPanelExtraction(
            detail.text !== undefined ? detail.text : this.overlay.getPanelText()
          );
        } else if (detail.action === 'dictateWavBase64') {
          const bin = atob(detail.wavBase64);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          result = await this.processWavBuffer(bytes.buffer, detail.filename || 'test.wav', detail.voiceCommands || []);
        } else if (detail.action === 'command') {
          result = await this.handleSmartFillCommand(detail.command);
        } else if (detail.action === 'undo') {
          result = await this.handleUndo();
        } else if (detail.action === 'syncTerminology') {
          const syncRes = await sendRuntimeMessage({ type: 'SYNC_TERMINOLOGY_BUNDLE', force: Boolean(detail.force) });
          await this.refreshPageConfig();
          result = {
            ...syncRes,
            version: this.terminologyBundle?.version || 0,
            etag: this.terminologyBundle?.etag || '',
            mode: this.terminologyBundle?.config?.mode || 'OFF',
            primaryPack: this.specialtyRouting.primaryPack,
            whisperPrompt: this.activeWhisperPrompt,
          };
        } else if (detail.action === 'getTerminologyState') {
          result = {
            version: this.terminologyBundle?.version || 0,
            etag: this.terminologyBundle?.etag || '',
            checksumSha256: this.terminologyBundle?.checksumSha256 || '',
            mode: this.terminologyBundle?.config?.mode || 'OFF',
            passiveLearningEnabled: Boolean(this.terminologyBundle?.config?.passiveLearningEnabled),
            routing: this.specialtyRouting,
            whisperPrompt: this.activeWhisperPrompt,
            lastDiagnostics: this.lastTerminologyDiagnostics,
          };
        } else if (detail.action === 'setSpecialtyOverride') {
          result = await this.setSpecialtyOverride(detail.packKey || '');
        } else if (detail.action === 'applyChunk') {
          result = await this._enqueueChunkApply(detail.text || '', detail.mode || 'voice-typing', detail.meta || {});
        } else if (detail.action === 'teachTerm') {
          result = await this.handleTeachTermSubmit(detail.payload || {});
        }
        window.dispatchEvent(new CustomEvent('oosai:test-result', { detail: { requestId, ok: true, result } }));
      } catch (err) {
        window.dispatchEvent(
          new CustomEvent('oosai:test-result', {
            detail: { requestId, ok: false, error: err?.message || String(err) },
          })
        );
      }
    });
  }
}

// Idempotent boot (safe when injected on demand via scripting.executeScript!)
if (!window.__OOSAI_CONTENT_LOADED__) {
  window.__OOSAI_CONTENT_LOADED__ = true;
  const app = new OosaiUniversalContentApp();
  app.init().catch(() => {});
}
