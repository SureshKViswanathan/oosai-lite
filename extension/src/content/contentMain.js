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
  computeIncrementalTextDiff,
  formatStreamingClinicalText,
  resolvePolishReplacementSpan,
  splitCommandHoldback,
} from '../../../shared/streamingFormatter.js';
import {
  filterWhisperSilenceArtifacts,
  validateWhisperPolishCandidate,
} from '../../../shared/sttQualityGuard.js';
import {
  captureEditableSelection,
  deleteLastInsertedFromEditable,
  findDeepActiveEditable,
  getContentEditableLinearState,
  getEditableHost,
  getEditableKind,
  getTextBeforeCursor,
  insertTextIntoEditable,
  isEditableElement,
  isSingleLineInput,
  replaceSpanInContentEditable,
} from '../../../shared/textInsertion.js';
import { isLoopbackHost } from '../../../shared/networkGuard.js';
import { applyTermCorrections, mergeTermCorrections } from '../../../shared/termCorrections.js';
import * as terminologyEngine from '../../../shared/terminologyEngine.js';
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
import { createFormularyClient } from './formularyClient.js';
import { createTemplateClient } from './templateClient.js';

const V2_DELETE_SENTENCE_RE = /^(?:delete|remove|erase)\s+(?:the\s+)?last\s+sentence[.!?]*$/i;
const V2_DELETE_WORD_RE = /^(?:delete|remove|erase)\s+(?:the\s+)?(?:last|that)\s+word[.!?]*$/i;
const V2_UNDO_RE = /^(?:undo(?:\s+(?:that|last(?:\s+(?:edit|change|action|insertion))?))?)[.!?]*$/i;
const V2_REPLACE_PHRASE_RE = /^(?:replace|change)\s+(.+?)\s+(?:with|to)\s+(.+?)[.!?]*$/i;
const V2_ALL_CAPS_RE = /^(?:all\s+caps|capitalize\s+all)\s+(.+?)[.!?]*$/i;

/**
 * Computes how many characters before the caret belong to the last sentence (including
 * trailing whitespace and the single separator space after the preceding sentence).
 */
export function computeSentenceDeleteCount(beforeText) {
  const s = String(beforeText || '');
  if (!s) return 0;
  const trimmedEnd = s.replace(/[ \t]+$/, '');
  if (!trimmedEnd) return s.length;
  // Ignore a single sentence-ending punctuation mark at the very end of the sentence being deleted
  const body = trimmedEnd.replace(/[.!?]+$/, '');
  if (!body) return s.length;

  let boundary = -1;
  for (let i = body.length - 1; i >= 0; i--) {
    const ch = body[i];
    if (ch === '\n') {
      boundary = i + 1;
      break;
    }
    if (ch === '.' || ch === '!' || ch === '?') {
      // Avoid splitting decimal numbers like 98.6
      const prev = i > 0 ? body[i - 1] : '';
      const next = i + 1 < body.length ? body[i + 1] : '';
      if (ch === '.' && /\d/.test(prev) && /\d/.test(next)) continue;
      boundary = i + 1;
      break;
    }
  }
  if (boundary <= 0) return s.length;
  return s.length - boundary;
}

/**
 * Computes how many characters before the caret belong to the last word (including any
 * immediately trailing spaces and a single preceding separator space on the same line).
 */
export function computeWordDeleteCount(beforeText) {
  const s = String(beforeText || '');
  if (!s) return 0;
  let i = s.length;
  while (i > 0 && (s[i - 1] === ' ' || s[i - 1] === '\t')) i--;
  if (i === 0) return s.length;
  if (s[i - 1] === '\n') return s.length - (i - 1);
  // Consume trailing punctuation attached to the word (e.g. "fever.")
  while (i > 0 && /[.,;:!?)'"\]]/.test(s[i - 1])) i--;
  // Consume word characters (letters, digits, hyphens, slashes, apostrophes)
  while (i > 0 && /[A-Za-z0-9'/-]/.test(s[i - 1])) i--;
  // Also trim a single leading space before the deleted word if preceded by content on the same line
  if (i > 0 && (s[i - 1] === ' ' || s[i - 1] === '\t') && i > 1 && s[i - 2] !== '\n') {
    i--;
  }
  return Math.max(1, s.length - i);
}

/**
 * Framework-safe span replacement inside `<input>` or `<textarea>`.
 */
export function replaceSpanInInput(
  target,
  { start, end, text, nextSelStart = null, nextSelEnd = null, wasAtCaret = true, allowOverlay = false } = {}
) {
  if (!target) return { ok: false, error: 'Missing target' };
  const tag = String(target.tagName || '').toUpperCase();
  if (tag !== 'INPUT' && tag !== 'TEXTAREA') return { ok: false, error: 'Not a form input' };
  const val = String(target.value || '');
  const s = Math.max(0, Math.min(val.length, Number(start || 0)));
  const e = Math.max(s, Math.min(val.length, Number(end ?? s)));
  const rep = String(text ?? '');
  const nextVal = val.slice(0, s) + rep + val.slice(e);
  const caretAfter = s + rep.length;
  const finalStart = !wasAtCaret && Number.isFinite(nextSelStart) ? nextSelStart : caretAfter;
  const finalEnd = !wasAtCaret && Number.isFinite(nextSelEnd) ? nextSelEnd : caretAfter;

  try {
    if (typeof target.setSelectionRange === 'function') {
      target.setSelectionRange(s, e);
    }
    const ins = insertTextIntoEditable(target, rep, {
      savedSelection: { type: 'form', target, start: s, end: e },
      topDoc: typeof document !== 'undefined' ? document : null,
      allowOverlay,
    });
    if (ins.ok) {
      if (typeof target.setSelectionRange === 'function') {
        target.setSelectionRange(finalStart, finalEnd);
      }
      return { ok: true, start: s, end: s + rep.length, value: target.value };
    }
  } catch {}

  const proto =
    tag === 'TEXTAREA'
      ? typeof HTMLTextAreaElement !== 'undefined' ? HTMLTextAreaElement.prototype : null
      : typeof HTMLInputElement !== 'undefined' ? HTMLInputElement.prototype : null;
  const setter = proto ? Object.getOwnPropertyDescriptor(proto, 'value')?.set : null;
  if (setter) setter.call(target, nextVal);
  else target.value = nextVal;
  if (typeof target.setSelectionRange === 'function') {
    try { target.setSelectionRange(finalStart, finalEnd); } catch {}
  }
  try {
    target.dispatchEvent?.(new Event('input', { bubbles: true }));
  } catch {}
  return { ok: true, start: s, end: s + rep.length, value: target.value };
}

/**
 * Parses both v1.4 and v2.0 spoken dictation commands (`delete_last_sentence`, `delete_last_word`,
 * `undo`, `replace_phrase`, `all_caps`, `insert_template`), delegating seamlessly to
 * `shared/dictationCommands.js` once merged while providing full pre-merge coverage.
 */
export function parseV2DictationActions(rawText, { templateClient = null, termCorrections = [] } = {}) {
  const base = parseDictationCommands(String(rawText || ''), {
    termCorrections,
    ...(typeof templateClient?.getTemplates === 'function' ? { templates: templateClient.getTemplates() } : {}),
  });
  const actions = [];
  let extraCommands = 0;

  for (const act of base.actions || []) {
    if (act.type === 'insert_template' || act.type === DictationActionType.INSERT_TEMPLATE) {
      const lookupKey = act.name || act.trigger || act.template?.macro || act.template?.trigger || '';
      const tpl = templateClient?.matchByName?.(lookupKey) || act.template || null;
      actions.push({ type: 'insert_template', name: act.name || tpl?.trigger || '', template: tpl });
      continue;
    }
    if (act.type !== DictationActionType.TEXT) {
      actions.push(act);
      continue;
    }
    const text = String(act.text || '').trim();
    if (!text) continue;

    if (V2_DELETE_SENTENCE_RE.test(text)) {
      actions.push({ type: 'delete_last_sentence' });
      extraCommands += 1;
      continue;
    }
    if (V2_DELETE_WORD_RE.test(text)) {
      actions.push({ type: 'delete_last_word' });
      extraCommands += 1;
      continue;
    }
    if (V2_UNDO_RE.test(text)) {
      actions.push({ type: 'undo' });
      extraCommands += 1;
      continue;
    }
    const repM = V2_REPLACE_PHRASE_RE.exec(text);
    if (repM && repM[1].trim() && repM[2].trim()) {
      actions.push({ type: 'replace_phrase', from: repM[1].trim(), to: repM[2].trim() });
      extraCommands += 1;
      continue;
    }
    const capsM = V2_ALL_CAPS_RE.exec(text);
    if (capsM && capsM[1].trim()) {
      actions.push({ type: 'all_caps', text: capsM[1].trim() });
      extraCommands += 1;
      continue;
    }
    const tplHit = templateClient?.matchVoiceCommand?.(text);
    if (tplHit && tplHit.text) {
      actions.push({ type: 'insert_template', name: tplHit.trigger || tplHit.macro || text, template: tplHit.template || tplHit });
      extraCommands += 1;
      continue;
    }
    actions.push(act);
  }

  return {
    actions,
    hasStopCommand: Boolean(base.hasStopCommand),
    commandCount: Number(base.commandCount || 0) + extraCommands,
  };
}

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

const REMEMBER_EMAIL_OR_URL_RE =
  /(?:@|https?:\/\/|www\.|\b[a-z0-9-]+\.(?:com|org|net|in|gov|edu|io|co|uk|us|local|intranet)\b)/i;
const REMEMBER_DATE_RE =
  /(?:\b\d{1,2}[/-]\d{1,2}[/-]\d{2,4}\b|\b\d{4}[/-]\d{1,2}[/-]\d{1,2}\b|\bdate\s+of\s+birth\b|\bdob\b)/i;
const REMEMBER_ID_RE =
  /\b(?:uhid|mrn|ipd|opd|pid|ssn|aadhaar|aadhar|passport|reg\s*no|patient\s*id|mobile|phone|email|address|pincode|zip\s*code)\b/i;
const REMEMBER_SALUTATION_RE = /\b(?:mr|mrs|ms|miss|shri|smt|kumari|patient)\b/i;
const REMEMBER_CONTEXT_SALUTATION_RE =
  /\b(?:mr|mrs|ms|miss|dr|prof|shri|smt|kumari|master|baby|patient|pt|sir|madam)\b/i;
const REMEMBER_RELATION_RE = /\b(?:s\/o|d\/o|w\/o|c\/o|son\s+of|daughter\s+of|wife\s+of)\b/i;
const REMEMBER_NAME_INTRO_RE =
  /^(?:named|name|called|patient|doctor|attending|consultant|referred|son|daughter|wife)$/;
const REMEMBER_CLEAN_RE = /^[A-Za-z]+(?:[-'/][A-Za-z]+)*(?:\s+[A-Za-z]+(?:[-'/][A-Za-z]+)*)*$/;

function isPhiSafePersonalPhrase(raw) {
  const s = String(raw || '').trim();
  if (s.length < 2 || s.length > 80) return false;
  if (/\d/.test(s)) return false;
  if (REMEMBER_EMAIL_OR_URL_RE.test(s)) return false;
  if (REMEMBER_DATE_RE.test(s) || REMEMBER_ID_RE.test(s) || REMEMBER_RELATION_RE.test(s)) return false;
  if (REMEMBER_SALUTATION_RE.test(s.replace(/\./g, ' '))) return false;
  if (!REMEMBER_CLEAN_RE.test(s)) return false;
  const words = s.split(/\s+/).filter(Boolean);
  if (words.length < 1 || words.length > 4) return false;
  const isNameCase = (w) => /^[A-Z][a-z]{2,}$/.test(w) || /^[A-Z]{3,}$/.test(w);
  if (words.length >= 2 && words.every(isNameCase)) return false;
  return true;
}

/**
 * Extracts a single short manual phrase edit (1-4 words, non-PHI, no digits) from Dictation Panel
 * text for the non-blocking "Fix & Remember for Me" chip.
 */
function extractPersonalEditCandidate(beforeText, afterText) {
  const before = String(beforeText || '').trim();
  const after = String(afterText || '').trim();
  if (!before || !after || before === after) return null;

  const tokRe = /[A-Za-z0-9'/-]+/g;
  const aTokens = before.match(tokRe) || [];
  const bTokens = after.match(tokRe) || [];
  if (aTokens.length === 0 || bTokens.length === 0) return null;

  let prefix = 0;
  const minLen = Math.min(aTokens.length, bTokens.length);
  while (prefix < minLen && aTokens[prefix].toLowerCase() === bTokens[prefix].toLowerCase()) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < aTokens.length - prefix &&
    suffix < bTokens.length - prefix &&
    aTokens[aTokens.length - 1 - suffix].toLowerCase() === bTokens[bTokens.length - 1 - suffix].toLowerCase()
  ) {
    suffix++;
  }

  const fromSlice = aTokens.slice(prefix, aTokens.length - suffix);
  const toSlice = bTokens.slice(prefix, bTokens.length - suffix);
  if (fromSlice.length < 1 || fromSlice.length > 4 || toSlice.length < 1 || toSlice.length > 4) {
    return null;
  }

  // Context-aware person-name guard BEFORE stripping surrounding sentence context
  const prevTok = prefix > 0 ? aTokens[prefix - 1] : '';
  const prev2Tok = prefix > 1 ? aTokens[prefix - 2] : '';
  const prevClean = prevTok.replace(/\./g, '').toLowerCase();
  const prev2Clean = prev2Tok.replace(/\./g, '').toLowerCase();
  if (
    REMEMBER_CONTEXT_SALUTATION_RE.test(prevClean) ||
    REMEMBER_NAME_INTRO_RE.test(prevClean) ||
    REMEMBER_RELATION_RE.test(prevClean) ||
    ((/^[A-Za-z]\.?$/.test(prevTok) || /^[A-Z][a-z]{2,}$/.test(prevTok) || /^[A-Z]{3,}$/.test(prevTok)) &&
      (REMEMBER_CONTEXT_SALUTATION_RE.test(prev2Clean) || REMEMBER_NAME_INTRO_RE.test(prev2Clean)))
  ) {
    return null;
  }

  const from = fromSlice.join(' ').trim();
  const to = toSlice.join(' ').trim();
  if (!from || !to || from === to) return null;
  if (!isPhiSafePersonalPhrase(from) || !isPhiSafePersonalPhrase(to)) return null;
  return { from, to };
}

function prependPersonalTermsFallback(basePrompt, personalRules = [], maxChars = 260) {
  if (!Array.isArray(personalRules) || personalRules.length === 0) return basePrompt;
  const uniqueTargets = [];
  const seen = new Set();
  for (const r of personalRules) {
    const t = String(r?.to ?? r?.to_phrase ?? '').trim();
    if (!t) continue;
    const k = t.toLowerCase();
    if (!seen.has(k)) {
      seen.add(k);
      uniqueTargets.push(t);
      if (uniqueTargets.length >= 30) break;
    }
  }
  if (uniqueTargets.length === 0) return basePrompt;
  const colonIdx = String(basePrompt || '').indexOf(':');
  const prefix = colonIdx >= 0 ? basePrompt.slice(0, colonIdx + 1) + ' ' : 'Clinical dictation: ';
  const existingBody = (colonIdx >= 0 ? basePrompt.slice(colonIdx + 1) : String(basePrompt || ''))
    .replace(/\.$/, '')
    .trim();
  const existingTerms = existingBody
    ? existingBody
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : [];
  const combined = [];
  const outSeen = new Set();
  for (const t of [...uniqueTargets, ...existingTerms]) {
    const k = t.toLowerCase();
    if (!outSeen.has(k)) {
      outSeen.add(k);
      combined.push(t);
    }
  }
  let out = prefix;
  for (const term of combined) {
    const sep = out.length === prefix.length ? '' : ', ';
    if (out.length + sep.length + term.length + 1 > maxChars) break;
    out += sep + term;
  }
  return out === prefix ? basePrompt : `${out}.`;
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

export class OosaiUniversalContentApp {
  constructor(deps = {}) {
    this._sendRuntimeMessage =
      typeof deps.sendRuntimeMessage === 'function' ? deps.sendRuntimeMessage : sendRuntimeMessage;
    this.formularyClient =
      deps.formularyClient ||
      createFormularyClient({
        sendMessage: (m) => this._sendRuntimeMessage(m),
      });
    this.templateClient =
      deps.templateClient ||
      createTemplateClient({
        sendMessage: (m) => this._sendRuntimeMessage(m),
      });

    this.overlay =
      deps.overlay ||
      new DictationOverlay({
      onMainMicClick: () => this.handleMainMicClick(),
      onPauseResumeToggle: () => this.handlePauseResumeToggle(),
      onTogglePanel: () => this.handleTogglePanel(),
      onPanelMicToggle: () => this.handlePanelMicToggle(),
      onPanelInsert: (text) => this.handlePanelInsert(text),
      onPanelCopy: (text) => this.handlePanelCopy(text),
      onPanelClear: () => {
        this.panelHistory = [];
        this.lastPanelDictatedText = '';
        this._clearStreamStateForPanel();
        this._clearPanelExtractionState();
        this.overlay.clearAmberConfidenceChips();
      },
      onPanelClose: ({ clearDraft = true } = {}) => {
        if (clearDraft) {
          this.panelHistory = [];
          this.lastPanelDictatedText = '';
          this._clearStreamStateForPanel();
          this._clearPanelExtractionState();
          this.overlay.clearAmberConfidenceChips();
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
      onAmberChipApply: (payload) => this.handleAmberChipApply(payload),
      onAmberChipDismiss: () => {},
      onPanelSuggestionAccept: (suggestion) => this.handlePanelSuggestionAccept(suggestion),
      onTeachTermSubmit: (payload) => this.handleTeachTermSubmit(payload),
      onPanelTextEdit: (val) => this.handlePanelManualEdit(val),
      onOpenSettings: () => this._sendRuntimeMessage({ type: 'OPEN_OPTIONS_PAGE' }).catch(() => {}),
      onListDoctorProfiles: () =>
        this._sendRuntimeMessage({ type: 'LIST_DOCTOR_PROFILES' }).catch((err) => ({
          ok: false,
          error: err?.message || 'Unable to load profiles',
        })),
      onSelectDoctorProfile: (payload) => this.handleSelectDoctorProfile(payload),
      onRememberSaveForMe: (cand) => this.handleRememberSaveForMe(cand),
      onRememberSubmitHospital: (cand) => this.handleRememberSubmitHospital(cand),
      onRememberDismiss: (cand) => this.handleRememberDismiss(cand),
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
      liveTypingStyle: 'glass-preview',
      noiseSuppression: true,
      clinicalLlmEnabled: false,
      micProfile: 'standard',
      runtimeBackend: 'wasm',
      workstationName: '',
      termCorrections: [],
      policyTermCorrections: [],
      userTermCorrections: [],
      doctorProfile: { isGuest: true, profileId: '', displayName: 'Guest', allowSelfService: true },
      personalRules: [],
      voiceTemplates: [],
      terminologyBundle: null,
      hostname: typeof location !== 'undefined' ? location.hostname : 'localhost',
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
    this.rememberEditTimer = null;
    this.handledRememberKeys = new Set();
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
    this.lastHref = typeof location !== 'undefined' ? location.href : '';
    this.lastCandidateCount = 0;
    this.domObserver = null;
    this.routeDebounceTimer = null;
    this.routeFollowupTimer = null;

    // Live dictation transcript chunk telemetry (useful for E2E verification)
    this.insertedChunksLog = [];
    this.chunkApplyChain = Promise.resolve();
    this.initPromise = null;

    // True word-by-word streaming utterance & background Whisper polish state
    this.activeStreamUtterance = null; // { utteranceId, mode, target, baseBeforeText, baseDeletedCount, insertedText, userEdited }
    this.recentStreamUtterances = new Map(); // utteranceId -> { utteranceId, mode, target, baseBeforeText, insertedText, historyEntry, scratched, polished }
    this.scratchedStreamUtteranceIds = new Set();

    // v2.0 Adaptive Clean-Commit Glass Preview Buffer (zero garbled DOM writes + blur/stop/tab flush safety)
    this.glassPendingBuffer = null; // { uttId, sessionId, mode, target, savedSelection, baseBeforeText, rawText, previewText, waitingForPolish, flushTimer, committed, evt }
    this.glassPolishFallbackMs = Number(deps.glassPolishFallbackMs || 1800);
    this._visibilityFlushBound = false;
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
      this.overlay.setDoctorProfileState(this.pageConfig.doctorProfile || null);
      this.overlay.setLiveTypingStyle(this.pageConfig.liveTypingStyle || 'glass-preview');
      if (Array.isArray(cfg.voiceTemplates) && cfg.voiceTemplates.length > 0) {
        this.templateClient.setTemplates(cfg.voiceTemplates);
      }
      this.formularyClient.init().catch(() => {});
      this.templateClient.init().catch(() => {});
      this._bindPanelDotMacroListener();
      this._bindVisibilityFlushListeners();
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

      if (msg.type === 'OOSAI_DOCTOR_PROFILE_UPDATED') {
        if (this.pageConfig.allowed) {
          this.pageConfig.doctorProfile = msg.doctorProfile || { isGuest: true, profileId: '', displayName: 'Guest' };
          this.pageConfig.personalRules = Array.isArray(msg.personalRules) ? msg.personalRules : [];
          this.overlay.setDoctorProfileState(this.pageConfig.doctorProfile);
          this._rebuildTerminologyState(this.terminologyBundle);
          this.templateClient.sync(this.pageConfig.doctorProfile?.profileId || '').catch(() => {});
        }
        sendResponse({ ok: true });
        return false;
      }

      if (msg.type === 'OOSAI_V2_PREFS_UPDATED') {
        if (this.pageConfig.allowed && msg.prefs && typeof msg.prefs === 'object') {
          if (msg.prefs.liveTypingStyle) {
            const prevStyle = this.pageConfig.liveTypingStyle;
            this.pageConfig.liveTypingStyle = msg.prefs.liveTypingStyle;
            this.overlay.setLiveTypingStyle(this.pageConfig.liveTypingStyle);
            if (prevStyle === 'glass-preview' && this.pageConfig.liveTypingStyle === 'direct-in-field') {
              this.flushGlassPendingBuffer('style_switched').catch(() => {});
            }
          }
          if (msg.prefs.noiseSuppression !== undefined) {
            this.pageConfig.noiseSuppression = Boolean(msg.prefs.noiseSuppression);
          }
          if (msg.prefs.clinicalLlmEnabled !== undefined) {
            this.pageConfig.clinicalLlmEnabled = Boolean(msg.prefs.clinicalLlmEnabled);
          }
        }
        sendResponse({ ok: true });
        return false;
      }

      if (msg.type === 'OOSAI_VOICE_TEMPLATES_UPDATED') {
        if (this.pageConfig.allowed && Array.isArray(msg.templates)) {
          this.pageConfig.voiceTemplates = msg.templates;
          this.templateClient.setTemplates(msg.templates);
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
      this.overlay.setDoctorProfileState(this.pageConfig.doctorProfile || null);
      this.overlay.setLiveTypingStyle(this.pageConfig.liveTypingStyle || 'glass-preview');
      if (Array.isArray(cfg.voiceTemplates) && cfg.voiceTemplates.length > 0) {
        this.templateClient.setTemplates(cfg.voiceTemplates);
      }
      this._rebuildTerminologyState(cfg.terminologyBundle || this.terminologyBundle);
    }
    return this.pageConfig;
  }

  _rebuildTerminologyState(bundle = null) {
    this.terminologyBundle = bundle || null;
    const mode = this.terminologyBundle?.config?.mode || 'OFF';
    const routing = resolveSpecialtyRouting(this.terminologyBundle, {
      hostname: typeof location !== 'undefined' ? location.hostname : '',
      pathname: typeof location !== 'undefined' ? location.pathname : '/',
      workstationName: this.pageConfig.workstationName || '',
      overridePackKey: this.specialtyOverride || '',
    });
    this.specialtyRouting = routing;

    const policyRules = this.pageConfig.policyTermCorrections || [];
    const userRules = this.pageConfig.userTermCorrections || [];
    const personalRules = Array.isArray(this.pageConfig.personalRules) ? this.pageConfig.personalRules : [];
    const hasV13Engine = typeof terminologyEngine.refineTranscriptLocally === 'function';
    const effectiveUserRules = hasV13Engine ? userRules : mergeTermCorrections(userRules, personalRules);

    const key = JSON.stringify([
      this.terminologyBundle?.etag || this.terminologyBundle?.version || 0,
      mode,
      routing.primaryPack,
      routing.activePackKeys,
      policyRules,
      userRules,
      personalRules,
    ]);

    if (key !== this.terminologyIndexCacheKey || !this.terminologyIndex) {
      this.terminologyIndex = buildTerminologyIndex(this.terminologyBundle, {
        primaryPack: routing.primaryPack,
        activePackKeys: routing.activePackKeys,
        policyTermCorrections: policyRules,
        userTermCorrections: effectiveUserRules,
        personalRules,
      });
      this.terminologyIndexCacheKey = key;
    }

    const basePrompt = buildSpecialtyWhisperPrompt(
      this.terminologyBundle,
      routing,
      this.pageConfig.termCorrections || [],
      260,
      { personalRules }
    );
    this.activeWhisperPrompt = hasV13Engine
      ? basePrompt
      : prependPersonalTermsFallback(basePrompt, personalRules, 260);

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
    sendRuntimeMessage({
      type: 'REFRESH_STREAM_HOTWORDS',
      overridePackKey: this.specialtyOverride || '',
    }).catch(() => {});
    return {
      ok: true,
      primaryPack: this.specialtyRouting.primaryPack,
      displayName: this.specialtyRouting.primaryDisplayName,
      overridden: this.specialtyRouting.overridden,
      whisperPrompt: this.activeWhisperPrompt,
    };
  }

  async _refineTextWithTerminology(text, { localOnly = false, lowConfidenceWords = [] } = {}) {
    const rawClean = String(text ?? '');
    const mode = this.terminologyBundle?.config?.mode || 'OFF';
    if (!rawClean.trim()) {
      return {
        text: rawClean,
        autoApplied: [],
        suggestions: [],
        amberSuggestions: [],
        lasaProtected: [],
        engine: mode === 'OFF' ? 'exact-only' : 'local-symspell-phonetic',
        fellBackToLocal: false,
      };
    }

    // Step 1: 100% local in-browser Indian Drug Formulary phonetic matcher (LASA-safe)
    const formRes = this.formularyClient
      ? this.formularyClient.matchText(rawClean, { specialty: this.specialtyRouting?.primaryPack || '' })
      : { text: rawClean, applied: [], suggestions: [] };
    const clean = typeof formRes?.text === 'string' && formRes.text ? formRes.text : rawClean;
    const formAutoApplied = Array.isArray(formRes?.applied)
      ? formRes.applied.map((a) => ({ ...a, stage: 'indian-formulary', packKey: 'indian-formulary' }))
      : [];
    const amberSuggestions = Array.isArray(formRes?.suggestions)
      ? formRes.suggestions.map((s) => ({ ...s, source: 'formulary' }))
      : [];

    // Step 1b: Enrich lowConfidenceWords from STT engine with close formulary candidates for Amber Chips
    if (Array.isArray(lowConfidenceWords) && lowConfidenceWords.length > 0 && this.formularyClient) {
      const seenAmber = new Set(amberSuggestions.map((s) => String(s.from || '').toLowerCase()));
      for (const lc of lowConfidenceWords) {
        const word = typeof lc === 'string' ? lc.trim() : String(lc?.word || lc?.text || '').trim();
        if (!word || word.length < 4 || seenAmber.has(word.toLowerCase())) continue;
        const probe = this.formularyClient.matchText(`Tab ${word}`, {
          autoApplyThreshold: 1.05,
          autoThreshold: 1.05,
          suggestThreshold: 0.72,
          specialty: this.specialtyRouting?.primaryPack || '',
        });
        const hit = probe?.suggestions?.find((s) => String(s.from || '').toLowerCase() === word.toLowerCase()) || probe?.suggestions?.[0];
        if (hit && Array.isArray(hit.candidates) && hit.candidates.length > 0) {
          seenAmber.add(word.toLowerCase());
          amberSuggestions.push({
            from: word,
            start: -1,
            end: -1,
            confidence: typeof lc === 'object' ? Number(lc?.confidence ?? lc?.probability ?? 0.5) : 0.5,
            isLasa: Boolean(hit.candidates.some((c) => c.isLasa)),
            candidates: hit.candidates,
            source: 'low_confidence',
          });
        }
      }
    }

    const personalRules = Array.isArray(this.pageConfig.personalRules) ? this.pageConfig.personalRules : [];
    const fallbackWithPersonal = mergeTermCorrections(
      this.pageConfig.termCorrections || [],
      personalRules
    );
    const runLocalRefine = (targetMode) => {
      if (typeof terminologyEngine.refineTranscriptLocally === 'function') {
        return terminologyEngine.refineTranscriptLocally(clean, {
          index: this.terminologyIndex,
          bundle: this.terminologyBundle,
          mode: targetMode,
          primaryPack: this.specialtyRouting?.primaryPack,
          activePackKeys: this.specialtyRouting?.activePackKeys,
          policyTermCorrections: this.pageConfig.policyTermCorrections || [],
          userTermCorrections: this.pageConfig.userTermCorrections || [],
          personalRules,
          fallbackExactRules: fallbackWithPersonal,
        });
      }
      return runTerminologyEngine(clean, this.terminologyIndex, {
        mode: targetMode,
        fallbackExactRules: fallbackWithPersonal,
      });
    };

    const mergeAmberWithTermSuggestions = (termSuggestions = []) => {
      const merged = [...amberSuggestions];
      const seen = new Set(merged.map((s) => String(s.from || '').toLowerCase()));
      for (const s of termSuggestions || []) {
        if (!s?.from || !s?.to || seen.has(String(s.from).toLowerCase())) continue;
        seen.add(String(s.from).toLowerCase());
        merged.push({
          from: s.from,
          start: -1,
          end: -1,
          isLasa: Boolean(s.lasaFlagged),
          candidates: [{ brand: s.to, generic: '', form: '', score: Number(s.confidence || 0.8), isLasa: Boolean(s.lasaFlagged) }],
          source: 'terminology',
        });
      }
      return merged;
    };

    if (mode === 'SERVER_TEXT' && !localOnly) {
      const serverRes = await this._sendRuntimeMessage({
        type: 'REFINE_TERMINOLOGY_SERVER',
        text: clean,
        specialtyPack: this.specialtyRouting?.primaryPack || '',
        hostname: typeof location !== 'undefined' ? location.hostname : '',
        pathname: typeof location !== 'undefined' ? location.pathname : '/',
        timeoutMs: 2500,
      }).catch(() => ({ ok: false, offline: true, fallback: 'LOCAL_PACKS' }));

      if (serverRes?.ok && typeof serverRes.refinedText === 'string') {
        let refinedText = serverRes.refinedText;
        const autoApplied = [...formAutoApplied, ...(serverRes.autoApplied || [])];
        const lasaProtected = [...(serverRes.lasaProtected || [])];
        // Apply higher-precedence local managed-policy, user-options & personal doctor rules (LASA & negation guarded!)
        const localOverrideRules = mergeTermCorrections(
          this.pageConfig.policyTermCorrections || [],
          this.pageConfig.userTermCorrections || [],
          personalRules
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
                autoApplied.push({ ...a, confidence: 1.0, stage: 'local-override', packKey: 'personal' });
              }
            }
          }
        }
        const out = {
          text: refinedText,
          autoApplied,
          suggestions: serverRes.suggestions || [],
          amberSuggestions: mergeAmberWithTermSuggestions(serverRes.suggestions || []),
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
      const localFallback = runLocalRefine('LOCAL_PACKS');
      const out = {
        text: localFallback.text,
        autoApplied: [...formAutoApplied, ...(localFallback.autoApplied || [])],
        suggestions: localFallback.suggestions || [],
        amberSuggestions: mergeAmberWithTermSuggestions(localFallback.suggestions || []),
        lasaProtected: localFallback.lasaProtected || [],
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

    const local = runLocalRefine(mode);
    const out = {
      text: local.text,
      autoApplied: [...formAutoApplied, ...(local.autoApplied || [])],
      suggestions: local.suggestions || [],
      amberSuggestions: mergeAmberWithTermSuggestions(local.suggestions || []),
      lasaProtected: local.lasaProtected || [],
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
      const curSelEnd = typeof target.selectionEnd === 'number' ? target.selectionEnd : val.length;
      const wasAtCaret = curSelEnd === end;
      const delta = toPhrase.length - match.length;
      const nextSel = curSelEnd >= end ? Math.max(0, curSelEnd + delta) : curSelEnd;
      const res = replaceSpanInInput(target, {
        start: idx,
        end,
        text: toPhrase,
        nextSelStart: nextSel,
        nextSelEnd: nextSel,
        wasAtCaret,
        allowOverlay,
      });
      if (res.ok && !allowOverlay) {
        this.lastEditableSelection = captureEditableSelection(target);
      }
      return Boolean(res.ok);
    }
    if (target.isContentEditable) {
      // First try v1.4.2 linear-offset span replacement (handles cross-node spans & preserves rich formatting!)
      try {
        const ceState = getContentEditableLinearState(target, this.lastEditableSelection);
        const match = this._findLastWholePhraseMatch(ceState.text, fromPhrase);
        if (match) {
          const absStart = match.index;
          const absEnd = absStart + match.length;
          const delta = toPhrase.length - match.length;
          const wasAtCaret = ceState.selEnd === absEnd;
          const nextSel = ceState.selEnd >= absEnd ? Math.max(0, ceState.selEnd + delta) : ceState.selEnd;
          const ceRes = replaceSpanInContentEditable(target, {
            absStart,
            absEnd,
            polishedText: toPhrase,
            nextSelStart: nextSel,
            nextSelEnd: nextSel,
            wasAtCaret,
            savedSelection: this.lastEditableSelection,
            topDoc: typeof document !== 'undefined' ? document : null,
          });
          if (ceRes?.ok) {
            this.lastEditableSelection = ceRes.selection || captureEditableSelection(target);
            return true;
          }
        }
      } catch {}

      // Fallback: walk text nodes in reverse so rich HTML formatting (<p>, <b>, <br>) & Ctrl+Z stay intact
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

  async handleAmberChipApply({ item, candidate, rememberForMe = false } = {}) {
    if (!item?.from || !candidate?.brand) return { ok: false, replaced: false };
    const isPanel = this.overlay.panelOpen && (this.activeMode === 'dictation-panel' || !item.targetEl || item.targetEl === this.overlay.els?.panelTextarea);
    const target = isPanel
      ? this.overlay.els?.panelTextarea
      : item.targetEl && item.targetEl.isConnected !== false
        ? item.targetEl
        : this._resolveTargetEditable();
    if (!target) return { ok: false, replaced: false };

    const replacement = candidate.brand;
    const replaced = this._replaceLastOccurrenceInTarget(target, item.from, replacement, { allowOverlay: isPanel });
    if (replaced) {
      const history = isPanel ? this.panelHistory : this._getHistoryStack(target);
      history.push({ op: 'replace', from: item.from, to: replacement, insertedText: replacement });
      if (isPanel) {
        this.overlay._persistLocalDraft(target.value);
        this.lastPanelDictatedText = target.value;
        this.overlay.setPanelStatus(`Replaced "${item.from}" \u2192 "${replacement}"`);
        this._schedulePanelExtraction(target.value, { delayMs: 350 });
      } else {
        this.overlay.setStatus(`Replaced: ${replacement}`);
      }
    }

    let remembered = false;
    let rememberRes = null;
    if (rememberForMe && !item.isLasa && !candidate.isLasa) {
      const lasaIdx = this.terminologyIndex?.lasaIndex;
      const safe =
        !violatesNegationGuard(item.from, replacement) &&
        !isLasaProtected(item.from, replacement, lasaIdx) &&
        isPhiSafePersonalPhrase(item.from) &&
        isPhiSafePersonalPhrase(replacement);
      if (safe) {
        rememberRes = await this._sendRuntimeMessage({
          type: 'SAVE_DOCTOR_RULE',
          from: item.from,
          to: replacement,
          specialtyPack: this.specialtyRouting?.primaryPack || '',
          source: 'inline_edit',
          fallbackToLocal: true,
        }).catch((err) => ({ ok: false, error: err?.message || 'Save failed' }));
        if (rememberRes?.ok) {
          remembered = true;
          if (rememberRes.savedLocally && Array.isArray(rememberRes.userTermCorrections)) {
            this.pageConfig.userTermCorrections = rememberRes.userTermCorrections;
          } else {
            if (rememberRes.profile) {
              this.pageConfig.doctorProfile = rememberRes.profile;
              this.overlay.setDoctorProfileState(rememberRes.profile);
            }
            if (Array.isArray(rememberRes.rules)) {
              this.pageConfig.personalRules = rememberRes.rules;
            }
          }
          this._rebuildTerminologyState(this.terminologyBundle);
          const msg = `Replaced & remembered "${item.from}" \u2192 "${replacement}"`;
          if (isPanel) this.overlay.setPanelStatus(msg);
          else this.overlay.setStatus(msg);
        }
      }
    }

    return { ok: replaced, replaced, remembered, rememberRes };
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

  async handleSelectDoctorProfile(payload = {}) {
    const res = await sendRuntimeMessage({
      type: 'SELECT_DOCTOR_PROFILE',
      ...payload,
    }).catch((err) => ({ ok: false, error: err?.message || 'Profile switch failed' }));
    if (res?.ok) {
      this.pageConfig.doctorProfile = res.profile || { isGuest: true, profileId: '', displayName: 'Guest' };
      this.pageConfig.personalRules = Array.isArray(res.rules) ? res.rules : [];
      this.overlay.setDoctorProfileState(this.pageConfig.doctorProfile);
      this._rebuildTerminologyState(this.terminologyBundle);
    }
    return res;
  }

  async handleRememberSaveForMe(cand) {
    if (!cand?.from || !cand?.to) return { ok: false };
    const key = `${cand.from.toLowerCase()}=>${cand.to.toLowerCase()}`;
    this.handledRememberKeys.add(key);
    this.lastPanelDictatedText = this.overlay.getPanelText();
    const res = await sendRuntimeMessage({
      type: 'SAVE_DOCTOR_RULE',
      from: cand.from,
      to: cand.to,
      specialtyPack: this.specialtyRouting?.primaryPack || '',
      source: 'inline_edit',
      fallbackToLocal: true,
    }).catch((err) => ({ ok: false, error: err?.message || 'Save failed' }));

    if (res?.ok) {
      if (res.savedLocally) {
        if (Array.isArray(res.userTermCorrections)) {
          this.pageConfig.userTermCorrections = res.userTermCorrections;
        }
        this._rebuildTerminologyState(this.terminologyBundle);
        this.overlay.setPanelStatus(
          `Saved "${cand.from}" -> "${cand.to}" locally (Guest). Select a Doctor Profile to sync across PCs.`
        );
      } else {
        if (res.profile) {
          this.pageConfig.doctorProfile = res.profile;
          this.overlay.setDoctorProfileState(res.profile);
        }
        if (Array.isArray(res.rules)) {
          this.pageConfig.personalRules = res.rules;
        }
        this._rebuildTerminologyState(this.terminologyBundle);
        const who = this.pageConfig.doctorProfile?.displayName || 'your profile';
        this.overlay.setPanelStatus(`Saved "${cand.from}" -> "${cand.to}" for ${who} (synced across PCs).`);
      }
    } else {
      this.overlay.setPanelStatus(res?.error || 'Could not save pronunciation rule.');
    }
    return res;
  }

  async handleRememberSubmitHospital(cand) {
    if (!cand?.from || !cand?.to) return { ok: false };
    const key = `${cand.from.toLowerCase()}=>${cand.to.toLowerCase()}`;
    this.handledRememberKeys.add(key);
    this.lastPanelDictatedText = this.overlay.getPanelText();
    const res = await this.handleTeachTermSubmit({
      from: cand.from,
      to: cand.to,
      specialtyPack: this.specialtyRouting?.primaryPack || 'general-medicine',
    });
    if (res?.ok) {
      this.overlay.setPanelStatus(
        res.suppressed
          ? 'Note: this term pair was previously rejected by Hospital IT.'
          : `Submitted "${cand.from}" -> "${cand.to}" to Hospital IT review queue.`
      );
    } else {
      this.overlay.setPanelStatus(res?.error || 'Rejected by PHI firewall or server unreachable.');
    }
    return res;
  }

  handleRememberDismiss(cand) {
    if (cand?.from && cand?.to) {
      this.handledRememberKeys.add(`${cand.from.toLowerCase()}=>${cand.to.toLowerCase()}`);
    }
    this.lastPanelDictatedText = this.overlay.getPanelText();
  }

  handlePanelManualEdit(nextVal) {
    if (this.suppressPanelEditEvent) return;
    this._schedulePanelExtraction(nextVal, { delayMs: 450 });
    const prev = this.lastPanelDictatedText;
    if (!prev || prev === nextVal) return;

    // Inline "Fix & Remember for Me" chip (works in both Doctor Profile & Guest modes, independent of passive learning)
    if (this.rememberEditTimer) clearTimeout(this.rememberEditTimer);
    this.rememberEditTimer = setTimeout(() => {
      this.rememberEditTimer = null;
      const latestVal = this.overlay.getPanelText();
      const cand = extractPersonalEditCandidate(this.lastPanelDictatedText, latestVal);
      if (cand) {
        const lasaIdx = this.terminologyIndex?.lasaIndex;
        const safe = !violatesNegationGuard(cand.from, cand.to) && !isLasaProtected(cand.from, cand.to, lasaIdx);
        const key = `${cand.from.toLowerCase()}=>${cand.to.toLowerCase()}`;
        if (safe && !this.handledRememberKeys.has(key)) {
          const profileName =
            !this.pageConfig.doctorProfile?.isGuest && this.pageConfig.doctorProfile?.displayName
              ? this.pageConfig.doctorProfile.displayName
              : 'Guest';
          this.overlay.showRememberChip({ from: cand.from, to: cand.to, profileName });
        }
        return;
      }
      if (!this._isMidWordDeletion(this.lastPanelDictatedText, latestVal)) {
        this.overlay.hideRememberChip();
        if (!this.terminologyBundle?.config?.passiveLearningEnabled) {
          this.lastPanelDictatedText = latestVal;
        }
      }
    }, 650);

    if (!this.terminologyBundle?.config?.passiveLearningEnabled) return;
    this._schedulePassiveDiffCapture(prev, nextVal, () => {
      this.lastPanelDictatedText = nextVal;
    });
  }

  _isMidWordDeletion(beforeText, afterText) {
    const aTokens = String(beforeText || '').match(/[A-Za-z0-9'/-]+/g) || [];
    const bTokens = String(afterText || '').match(/[A-Za-z0-9'/-]+/g) || [];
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
    // Doctor deleted 1-4 words (e.g. Backspace before typing replacement) — preserve original snapshot!
    return deletedCount >= 1 && deletedCount <= 4 && insertedCount === 0;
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
    doc.addEventListener(
      'focusout',
      (ev) => {
        handlePassiveVoiceTypingEvent(ev, true);
        // Critical Flush Safety: if the doctor blurs the field while an interim phrase sits in the Glass Strip,
        // flush immediately into the original field so zero dictated words are ever lost!
        const pending = this.glassPendingBuffer;
        if (pending && !pending.committed && pending.mode === 'voice-typing') {
          const blurredTarget =
            ev.target === pending.target ||
            (pending.target?.isContentEditable && ev.target && pending.target.contains?.(ev.target));
          const relatedInside =
            ev.relatedTarget &&
            (ev.relatedTarget === pending.target ||
              pending.target?.contains?.(ev.relatedTarget) ||
              ev.relatedTarget.id === 'oosai-lite-overlay-root');
          if (blurredTarget && !relatedInside) {
            this.flushGlassPendingBuffer('field_blur').catch(() => {});
          }
        }
      },
      true
    );
    doc.addEventListener('keydown', (ev) => this.handleDotMacroKeydown(ev, { allowOverlay: false }), true);
    doc.addEventListener('selectionchange', () => {
      const active = findDeepActiveEditable(document);
      if (active) this._rememberEditable(active);
    });
  }

  _bindPanelDotMacroListener() {
    const ta = this.overlay?.els?.panelTextarea;
    if (!ta || ta.__oosaiMacroBound) return;
    ta.__oosaiMacroBound = true;
    ta.addEventListener('keydown', (ev) => this.handleDotMacroKeydown(ev, { allowOverlay: true }));
  }

  _bindVisibilityFlushListeners() {
    if (this._visibilityFlushBound || typeof document === 'undefined') return;
    this._visibilityFlushBound = true;
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden' && this.glassPendingBuffer && !this.glassPendingBuffer.committed) {
        this.flushGlassPendingBuffer('tab_hidden').catch(() => {});
      }
    });
    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', () => {
        if (this.glassPendingBuffer && !this.glassPendingBuffer.committed) {
          this.flushGlassPendingBuffer('page_hide').catch(() => {});
        }
      });
    }
  }

  /**
   * Expands `.macro` dot-macros (e.g. `.chest`, `.asthma`, custom doctor templates) when Space,
   * Tab, or Enter is pressed immediately after the macro token, recording single-step Undo.
   */
  handleDotMacroKeydown(ev, { allowOverlay = false } = {}) {
    if (!ev || ev.ctrlKey || ev.metaKey || ev.altKey) return false;
    const key = ev.key;
    if (key !== ' ' && key !== 'Tab' && key !== 'Enter') return false;

    const rawTarget = ev.target;
    const target = allowOverlay
      ? rawTarget
      : getEditableHost(rawTarget) || (isEditableElement(rawTarget) ? rawTarget : null);
    if (!target) return false;
    if (!allowOverlay && !isEditableElement(target)) return false;

    const savedSel = allowOverlay ? null : captureEditableSelection(target);
    const beforeText = getTextBeforeCursor(target, {
      savedRange: savedSel?.range,
      savedSelection: savedSel,
      maxChars: 64,
    });
    const match = this.templateClient?.matchDotMacroAtCaret?.(beforeText);
    if (!match || !match.text || !match.replaceLength) return false;

    ev.preventDefault?.();
    const singleLine = !allowOverlay && isSingleLineInput(target);
    const body = singleLine ? match.text.replace(/\s*\n+\s*/g, ' ').trim() : match.text;
    const suffix = key === ' ' ? ' ' : key === 'Enter' && !singleLine ? '\n' : '';
    const expanded = body + suffix;

    if (allowOverlay) this.suppressPanelEditEvent = true;
    let ins;
    try {
      if (target.isContentEditable && !allowOverlay) {
        const ceState = getContentEditableLinearState(target, savedSel);
        const absEnd = ceState.selEnd;
        const absStart = Math.max(0, absEnd - match.replaceLength);
        const ceRes = replaceSpanInContentEditable(target, {
          absStart,
          absEnd,
          polishedText: expanded,
          nextSelStart: absStart + expanded.length,
          nextSelEnd: absStart + expanded.length,
          wasAtCaret: true,
          savedSelection: savedSel,
          topDoc: typeof document !== 'undefined' ? document : null,
        });
        ins = ceRes?.ok
          ? { ok: true, insertedText: expanded, insertedChars: expanded.length, deletedBefore: match.replaceLength }
          : insertTextIntoEditable(target, expanded, {
              deleteBeforeCount: match.replaceLength,
              savedSelection: savedSel,
              topDoc: typeof document !== 'undefined' ? document : null,
              allowOverlay,
            });
      } else {
        ins = insertTextIntoEditable(target, expanded, {
          deleteBeforeCount: match.replaceLength,
          savedSelection: savedSel,
          topDoc: typeof document !== 'undefined' ? document : null,
          allowOverlay,
        });
      }
    } finally {
      if (allowOverlay) this.suppressPanelEditEvent = false;
    }

    if (!ins?.ok) return false;
    const history = allowOverlay ? this.panelHistory : this._getHistoryStack(target);
    history.push({
      op: 'macro',
      macro: match.macro,
      insertedText: expanded,
      deletedBefore: match.replaceLength,
    });
    if (allowOverlay) {
      this.overlay._persistLocalDraft(target.value);
      this.lastPanelDictatedText = target.value;
      this.overlay.setPanelStatus(`Expanded ${match.macro}`);
      this._schedulePanelExtraction(target.value, { delayMs: 350 });
    } else {
      this.lastEditableSelection = captureEditableSelection(target);
      this.overlay.setStatus(`Expanded ${match.macro}`);
    }
    return true;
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
    return this._sendRuntimeMessage({
      type: 'AUDIT_EVENT',
      event: {
        eventType,
        emrHost: typeof location !== 'undefined' ? location.hostname : '',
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
      await this.flushGlassPendingBuffer('mode_switch').catch(() => {});
      this.activeMode = 'dictation-panel';
      this.activeStreamUtterance = null;
      this.sessionLastTargetKind = 'panel';
      await this._sendRuntimeMessage({ type: 'SWITCH_LIVE_DICTATION_MODE', mode: 'dictation-panel' }).catch(() => {});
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

  _formatSttErrorMessage(evt = {}) {
    const code = String(evt?.code || '').trim();
    const rawErr = String(evt?.error || '').trim();
    if (code === 'MODEL_NOT_FOUND') {
      return rawErr || 'Local AI model files not found on hospital server. Check Settings.';
    }
    if (code === 'SERVER_UNREACHABLE') {
      return rawErr || 'Cannot reach hospital intranet server to load AI model. Check Settings.';
    }
    if (code === 'MODEL_BUDGET_EXCEEDED') {
      return rawErr || 'Selected model exceeds client 1 GB cache budget. Switch model in Settings.';
    }
    if (code === 'STT_CHUNK_TIMEOUT') {
      return rawErr || 'Speech decode timed out on this PC. Try switching to Standard CPU in Settings.';
    }
    if (code === 'MODEL_CHECKSUM_MISMATCH') {
      return rawErr || 'Model integrity check failed. Clear cache and retry in Settings.';
    }
    if (code === 'STT_INIT_FAILED' || code === 'STT_DECODE_FAILED') {
      return rawErr || 'Local speech engine failed to transcribe audio. Open Settings to switch model.';
    }
    return rawErr || (code ? `Speech error (${code})` : 'Local speech transcription failed.');
  }

  async startLiveDictation(mode, { source = 'button', handsFree = false } = {}) {
    await this.refreshPageConfig();
    this.overlay.clearErrorBanner();
    this.overlay.setTranscribing(false, mode);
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

    const formularyPromptTerms = this.formularyClient
      ? this.formularyClient.getTopPromptTerms(this.specialtyOverride || this.specialtyRouting?.primaryPack || '', 30)
      : [];

    const res = await this._sendRuntimeMessage({
      type: 'START_LIVE_DICTATION',
      sessionId,
      mode,
      handsFree,
      specialtyPack: this.specialtyOverride || this.specialtyRouting?.primaryPack || '',
      initialPrompt: this.activeWhisperPrompt || '',
      liveTypingStyle: this.pageConfig.liveTypingStyle || 'glass-preview',
      noiseSuppression: this.pageConfig.noiseSuppression !== false,
      clinicalLlmEnabled: Boolean(this.pageConfig.clinicalLlmEnabled),
      formularyPromptTerms,
    });

    if (!res?.ok) {
      this.liveState = RecordingState.IDLE;
      this.activeMode = null;
      this.activeSessionId = null;
      const errMsg =
        res?.code === 'MIC_PERMISSION_REQUIRED'
          ? 'Microphone permission required — allow access in the opened tab.'
          : res?.code === 'CAPTURE_TAB_UNAVAILABLE'
            ? 'Mic bridge tab unavailable.'
            : res?.error || 'Mic unavailable';
      this.overlay.setDictationState(mode, RecordingState.IDLE, errMsg);
      this.overlay.showErrorBanner(errMsg, {
        showOpenSettings: res?.code !== 'MIC_PERMISSION_REQUIRED',
        mode,
      });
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
    this.activeStreamUtterance = null;
    this._clearGlassPendingBuffer();
    this.recentStreamUtterances.clear();
    this.scratchedStreamUtteranceIds.clear();
    if (mode === 'voice-typing' && this.lastEditableTarget) {
      this.overlay.setGlassPreviewTarget(this.lastEditableTarget);
    } else if (mode === 'dictation-panel' && this.overlay.els?.panelTextarea) {
      this.overlay.setGlassPreviewTarget(this.overlay.els.panelTextarea);
    }

    this.overlay.setHandsFreeState(this.handsFreeEnabled);
    this.overlay.setLiveStreamingActive(Boolean(res.streaming && res.streamReady));
    this.overlay.setDictationState(
      mode,
      this.liveState,
      handsFree
        ? 'Hands-free standby...'
        : mode === 'dictation-panel'
          ? res.streaming && res.streamReady
            ? 'Live streaming (Panel)...'
            : 'Listening (Panel)...'
          : res.streaming && res.streamReady
            ? 'Live streaming...'
            : 'Listening...'
    );
    if (res.sttLoading && !res.sttReady) {
      this.overlay.setSttLoading({ phase: 'loading', modelId: res.modelId || this.pageConfig.sttModel });
    }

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
    // Critical Flush Safety: commit any interim phrase held in the Glass Preview Strip before stopping!
    if (discardTail) {
      this._clearGlassPendingBuffer();
    } else if (this.glassPendingBuffer && !this.glassPendingBuffer.committed) {
      await this.flushGlassPendingBuffer('stop_dictation').catch(() => {});
    }
    this.liveState = RecordingState.PROCESSING;
    this.overlay.setDictationState(modeAtStop, RecordingState.PROCESSING, discardTail ? 'Closing...' : 'Finishing...');

    const res = await this._sendRuntimeMessage(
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
      this.overlay.setTranscribing(false, modeAtStop);
      if (res?.smartFillResult) {
        await this._handleSmartFillResultEvent(res.smartFillResult);
      } else if (!res?.ok) {
        const errMsg = this._formatSttErrorMessage(res);
        this.liveState = RecordingState.STOPPED;
        this.overlay.setDictationState('smart-fill', RecordingState.STOPPED, errMsg);
        this.overlay.showErrorBanner(errMsg, { showOpenSettings: true, mode: 'smart-fill' });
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
        if (tailEvt.kind === 'stream_utterance_final' || tailEvt.type === 'OFFSCREEN_STREAM_COMMIT') {
          await this._enqueueStreamEvent(
            () => this._applyStreamUtteranceFinal(tailEvt, modeAtStop, { suppressAutoStop: true, forceImmediateCommit: true }),
            modeAtStop
          );
        } else {
          await this._enqueueChunkApply(tailEvt.text || '', modeAtStop, tailEvt, { suppressAutoStop: true });
        }
      }
    }
    if (this.glassPendingBuffer && !this.glassPendingBuffer.committed) {
      await this.flushGlassPendingBuffer('stop_tail_flush').catch(() => {});
    }
    this.activeStreamUtterance = null;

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
    this.overlay.setTranscribing(false, modeAtStop);

    // NEVER fail silently if STOP_LIVE_DICTATION returned ok: false or an error!
    if (res && res.ok === false) {
      const stopErr = this._formatSttErrorMessage(res);
      this.overlay.setDictationState(modeAtStop, RecordingState.IDLE, stopErr);
      this.overlay.showErrorBanner(stopErr, { showOpenSettings: true, mode: modeAtStop });
      return res;
    }

    this.overlay.setDictationState(
      modeAtStop,
      RecordingState.IDLE,
      this.sessionInsertedChars > 0 ? `Done (${this.sessionInsertedChars} chars)` : 'Ready'
    );

    return res;
  }

  async _enqueueChunkApply(rawText, mode, meta = {}, opts = {}) {
    const task = this.chunkApplyChain.then(() => this.applyTranscribedChunk(rawText, mode, meta, opts));
    this.chunkApplyChain = task.catch((err) => {
      const errMsg = err?.message || 'Failed to insert transcribed text.';
      this.overlay.showErrorBanner(errMsg, { showOpenSettings: false, mode });
    });
    const res = await task;
    // Trigger spoken "stop dictation" AFTER chunkApplyChain resolves so stopLiveDictation() NEVER self-deadlocks!
    if (res?.shouldAutoStop) {
      await this.stopLiveDictation({ skipChunkChainWait: true });
    }
    return res;
  }

  async _handleSmartFillResultEvent(evt) {
    if (evt && evt.ok === false) {
      const errMsg = this._formatSttErrorMessage(evt);
      this.liveState = RecordingState.STOPPED;
      this.overlay.setDictationState('smart-fill', RecordingState.STOPPED, errMsg);
      this.overlay.showErrorBanner(errMsg, { showOpenSettings: true, mode: 'smart-fill' });
      if (!this.handsFreeEnabled) {
        this.activeSessionId = null;
        this.activeMode = null;
      }
      return;
    }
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
    if (!evt) return;
    const kind =
      evt.kind ||
      (evt.type === 'OFFSCREEN_MIC_HEALTH'
        ? 'mic_health'
        : evt.type === 'OFFSCREEN_STREAM_PARTIAL'
          ? 'stream_partial'
          : evt.type === 'OFFSCREEN_STREAM_COMMIT'
            ? 'stream_utterance_final'
            : evt.type === 'OFFSCREEN_STREAM_POLISH'
              ? 'stream_utterance_polish'
              : evt.type === 'OFFSCREEN_STT_RESULT'
                ? 'transcript_chunk'
                : '');
    if (!kind) return;

    if (kind === 'level') {
      this.overlay.setAudioLevel(evt.rms || 0);
      return;
    }

    if (kind === 'mic_health' || evt.type === 'OFFSCREEN_MIC_HEALTH') {
      if (evt.sessionId && this.activeSessionId && evt.sessionId !== this.activeSessionId) return;
      this.overlay.setMicHealth(evt);
      return;
    }

    if (evt.kind === 'stt_loading') {
      if (evt.sessionId && this.activeSessionId && evt.sessionId !== this.activeSessionId) return;
      this.overlay.setSttLoading({
        pct: evt.pct,
        phase: evt.phase || 'loading',
        modelId: evt.modelId || this.pageConfig.sttModel,
      });
      return;
    }

    if (evt.kind === 'stt_ready') {
      if (evt.sessionId && this.activeSessionId && evt.sessionId !== this.activeSessionId) return;
      const isStreamOnlyNotification =
        Boolean(evt.streaming) && evt.whisperReady === false && !this.pageConfig.streamingOnly;
      if (evt.modelId && !isStreamOnlyNotification) this.pageConfig.sttModel = evt.modelId;
      if (evt.runtimeBackend && !isStreamOnlyNotification) this.pageConfig.runtimeBackend = evt.runtimeBackend;
      this.overlay.setSttReady(evt);
      return;
    }

    if (evt.kind === 'chunk_transcribing') {
      if (evt.sessionId && this.activeSessionId && evt.sessionId !== this.activeSessionId) return;
      this.overlay.setTranscribing(Boolean(evt.active), this.activeMode);
      return;
    }

    if (evt.kind === 'stt_error') {
      if (evt.sessionId && this.activeSessionId && evt.sessionId !== this.activeSessionId) return;
      if (evt.code === 'ABORT_ERR' && !this.activeSessionId) return;
      const errMsg = this._formatSttErrorMessage(evt);
      this.overlay.showErrorBanner(errMsg, { showOpenSettings: true, mode: this.activeMode });
      return;
    }

    if (kind === 'state_change') {
      this.liveState = evt.state || this.liveState;
      this.overlay.setDictationState(evt.mode || this.activeMode, this.liveState);
      return;
    }

    if (kind === 'session_stopped') {
      if (evt.sessionId && this.activeSessionId && evt.sessionId !== this.activeSessionId) return;
      if (this.glassPendingBuffer && !this.glassPendingBuffer.committed) {
        await this.flushGlassPendingBuffer('session_stopped').catch(() => {});
      }
      const prevMode = this.activeMode || evt.mode || 'voice-typing';
      this.activeSessionId = null;
      this.activeMode = null;
      this.handsFreeEnabled = false;
      this.liveState = RecordingState.IDLE;
      this.overlay.setAudioLevel(0);
      this.overlay.setTranscribing(false, prevMode);
      this.overlay.setHandsFreeState(false);
      const statusMsg =
        evt.reason === 'superseded'
          ? 'Switched to another tab'
          : evt.reason === 'capture_tab_closed'
            ? 'Mic bridge tab closed'
            : evt.reason === 'model_switched'
              ? 'Model switched'
              : 'Ready';
      this.overlay.setDictationState(prevMode, RecordingState.IDLE, statusMsg);
      return;
    }

    if (kind === 'transcript_chunk') {
      if (evt.sessionId && this.activeSessionId && evt.sessionId !== this.activeSessionId) return;
      this.overlay.setTranscribing(false, this.activeMode);
      const mode =
        this.activeMode === 'dictation-panel' || (this.overlay.panelOpen && this.activeMode && this.activeMode !== 'smart-fill')
          ? 'dictation-panel'
          : evt.mode || this.activeMode || 'voice-typing';
      await this._enqueueChunkApply(evt.text || '', mode, evt);
      return;
    }

    if (kind === 'stream_partial') {
      if (evt.sessionId && this.activeSessionId && evt.sessionId !== this.activeSessionId) return;
      const mode =
        this.activeMode === 'dictation-panel' || (this.overlay.panelOpen && this.activeMode && this.activeMode !== 'smart-fill')
          ? 'dictation-panel'
          : evt.mode || this.activeMode || 'voice-typing';
      await this._enqueueStreamEvent(() => this._applyStreamPartial(evt, mode), mode);
      return;
    }

    if (kind === 'stream_utterance_final') {
      if (evt.sessionId && this.activeSessionId && evt.sessionId !== this.activeSessionId) return;
      const mode =
        this.activeMode === 'dictation-panel' || (this.overlay.panelOpen && this.activeMode && this.activeMode !== 'smart-fill')
          ? 'dictation-panel'
          : evt.mode || this.activeMode || 'voice-typing';
      await this._enqueueStreamEvent(() => this._applyStreamUtteranceFinal(evt, mode), mode);
      return;
    }

    if (kind === 'stream_utterance_polish') {
      const mode = evt.mode || this.activeMode || 'voice-typing';
      await this._enqueueStreamEvent(() => this._applyStreamUtterancePolish(evt, mode), mode);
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

  async _enqueueStreamEvent(fn, mode) {
    const task = this.chunkApplyChain.then(fn);
    this.chunkApplyChain = task.catch((err) => {
      const errMsg = err?.message || 'Failed to insert live streaming text.';
      this.overlay.showErrorBanner(errMsg, { showOpenSettings: false, mode });
    });
    const res = await task;
    if (res?.shouldAutoStop) {
      await this.stopLiveDictation({ skipChunkChainWait: true });
    }
    return res;
  }

  _clearStreamStateForPanel() {
    if (this.activeStreamUtterance?.mode === 'dictation-panel') {
      this.activeStreamUtterance = null;
    }
    if (this.glassPendingBuffer?.mode === 'dictation-panel') {
      this._clearGlassPendingBuffer();
    }
    for (const [id, rec] of this.recentStreamUtterances.entries()) {
      if (rec?.isPanel) {
        this.recentStreamUtterances.delete(id);
      }
    }
  }

  _isGlassPreviewMode(mode) {
    return mode !== 'smart-fill' && (this.pageConfig.liveTypingStyle || 'glass-preview') === 'glass-preview';
  }

  _clearGlassPendingBuffer() {
    if (this.glassPendingBuffer?.flushTimer) {
      clearTimeout(this.glassPendingBuffer.flushTimer);
    }
    this.glassPendingBuffer = null;
    this.overlay.clearGlassPreview();
  }

  _armGlassPolishFallbackTimer(uttId, delayMs = this.glassPolishFallbackMs) {
    if (!this.glassPendingBuffer || this.glassPendingBuffer.uttId !== uttId) return;
    if (this.glassPendingBuffer.flushTimer) {
      clearTimeout(this.glassPendingBuffer.flushTimer);
    }
    this.glassPendingBuffer.flushTimer = setTimeout(() => {
      if (this.glassPendingBuffer && this.glassPendingBuffer.uttId === uttId && !this.glassPendingBuffer.committed) {
        this.flushGlassPendingBuffer('polish_timeout').catch(() => {});
      }
    }, Math.max(20, Number(delayMs || 1800)));
  }

  /**
   * Critical Flush Safety: immediately commits any pending interim/polishing phrase held in the
   * Floating Glass Preview Strip so Stop, field blur, tab switch, or mode change NEVER drops text!
   */
  async flushGlassPendingBuffer(reason = 'flush') {
    const pending = this.glassPendingBuffer;
    if (!pending || pending.committed) return { flushed: false, insertedChars: 0 };
    pending.committed = true;
    if (pending.flushTimer) {
      clearTimeout(pending.flushTimer);
      pending.flushTimer = null;
    }
    this.glassPendingBuffer = null;
    this.overlay.clearGlassPreview();

    const textToCommit = String(pending.rawText || pending.previewText || '').trim();
    if (!textToCommit) return { flushed: false, insertedChars: 0 };

    const res = await this._commitCleanGlassUtterance({
      uttId: pending.uttId,
      sessionId: pending.sessionId,
      rawText: textToCommit,
      mode: pending.mode,
      target: pending.target,
      savedSelection: pending.savedSelection,
      baseBeforeText: pending.baseBeforeText,
      evt: pending.evt || {},
      isPolished: false,
      suppressAutoStop: reason === 'stop_dictation' || reason === 'stop_tail_flush' || reason === 'session_stopped',
    });
    return { flushed: true, reason, ...res };
  }

  _recordStreamUtteranceForPolish({ uttId, sessionId, mode, target, isPanel, singleLine, baseBeforeText, insertedText, historyEntry, polished = false }) {
    if (!uttId || !insertedText || !target) return;
    const tag = String(target.tagName || '').toUpperCase();
    let startOffset = null;
    if (tag === 'TEXTAREA' || tag === 'INPUT') {
      const val = String(target.value || '');
      const endPos =
        typeof target.selectionEnd === 'number' && Number.isFinite(target.selectionEnd)
          ? target.selectionEnd
          : val.length;
      const candidateStart = endPos - insertedText.length;
      if (candidateStart >= 0 && val.slice(candidateStart, endPos) === insertedText) {
        startOffset = candidateStart;
      }
    } else if (target.isContentEditable) {
      const ceState = getContentEditableLinearState(target, this.lastEditableSelection);
      const normInserted = insertedText.replace(/\u00a0/g, ' ');
      const candidateStart = ceState.selEnd - normInserted.length;
      if (candidateStart >= 0 && ceState.text.slice(candidateStart, ceState.selEnd) === normInserted) {
        startOffset = candidateStart;
      }
    }
    this.recentStreamUtterances.set(uttId, {
      utteranceId: uttId,
      sessionId: sessionId || this.activeSessionId || '',
      mode,
      target,
      isPanel,
      singleLine,
      baseBeforeText,
      baseDeletedCount: 0,
      startOffset,
      insertedText,
      historyEntry: historyEntry || null,
      scratched: false,
      polished: Boolean(polished),
    });
    if (this.recentStreamUtterances.size > 10) {
      const oldest = this.recentStreamUtterances.keys().next().value;
      if (oldest !== undefined) this.recentStreamUtterances.delete(oldest);
    }
  }

  async _commitCleanGlassUtterance({
    uttId = 0,
    sessionId = '',
    rawText = '',
    mode = 'voice-typing',
    target = null,
    savedSelection = null,
    baseBeforeText = '',
    evt = {},
    isPolished = false,
    suppressAutoStop = false,
  } = {}) {
    const cleanRaw = filterWhisperSilenceArtifacts(String(rawText || '').trim());
    if (!cleanRaw) return { insertedChars: 0, shouldAutoStop: false };

    const isPanel = mode === 'dictation-panel';
    const resolvedTarget = target && target.isConnected !== false
      ? target
      : this._resolveStreamTargetAndSelection(mode).target;
    if (!resolvedTarget) return { insertedChars: 0, shouldAutoStop: false };

    // Ensure target & selection are preserved if this was triggered by blur/tab-switch
    if (!isPanel && resolvedTarget !== this.lastEditableTarget) {
      this.lastEditableTarget = resolvedTarget;
    }
    if (!isPanel && savedSelection) {
      this.lastEditableSelection = savedSelection;
    }

    const beforeCtx =
      baseBeforeText ||
      getTextBeforeCursor(resolvedTarget, {
        savedRange: savedSelection?.range,
        savedSelection,
        maxChars: 64,
      });
    const formatted = isPolished
      ? cleanRaw
      : formatStreamingClinicalText(cleanRaw, { previousText: beforeCtx });

    const res = await this.applyTranscribedChunk(formatted, mode, evt, {
      suppressAutoStop,
      explicitTarget: resolvedTarget,
      explicitSavedSelection: savedSelection,
      utteranceId: uttId,
      isPolished,
    });

    if (uttId > 0 && res?.lastInsertedText) {
      const history = isPanel ? this.panelHistory : this._getHistoryStack(resolvedTarget);
      const histEntry = history[history.length - 1] || null;
      if (histEntry) histEntry.utteranceId = uttId;
      this._recordStreamUtteranceForPolish({
        uttId,
        sessionId: sessionId || evt.sessionId || this.activeSessionId || '',
        mode,
        target: resolvedTarget,
        isPanel,
        singleLine: !isPanel && isSingleLineInput(resolvedTarget),
        baseBeforeText: beforeCtx,
        insertedText: res.lastInsertedText,
        historyEntry: histEntry,
        polished: isPolished,
      });
    }

    if (isPolished) {
      this.overlay.flashPolishedBadge();
    }
    return res;
  }

  _resolveStreamTargetAndSelection(mode) {
    const isPanel = mode === 'dictation-panel';
    if (isPanel) {
      if (!this.overlay.panelOpen || !this.overlay.els.panelTextarea) {
        return { target: null, isPanel: true, savedSelection: null, panelFocused: false };
      }
      const textarea = this.overlay.els.panelTextarea;
      const panelFocused = this.overlay.shadow?.activeElement === textarea;
      const curVal = String(textarea.value || '');
      const hasActiveSelection =
        panelFocused &&
        typeof textarea.selectionStart === 'number' &&
        typeof textarea.selectionEnd === 'number' &&
        textarea.selectionStart !== textarea.selectionEnd;
      const useCaretPos = panelFocused && !hasActiveSelection;
      if (hasActiveSelection && typeof textarea.setSelectionRange === 'function') {
        textarea.setSelectionRange(curVal.length, curVal.length);
      }
      const endSel = { type: 'form', target: textarea, start: curVal.length, end: curVal.length };
      return {
        target: textarea,
        isPanel: true,
        savedSelection: useCaretPos ? null : endSel,
        panelFocused: useCaretPos,
      };
    }
    const target = this._resolveTargetEditable();
    if (!target) {
      return { target: null, isPanel: false, savedSelection: null, panelFocused: false };
    }
    this.sessionLastTargetKind = getEditableKind(target, document);
    return {
      target,
      isPanel: false,
      savedSelection: this.lastEditableSelection,
      panelFocused: false,
    };
  }

  async _renderStreamActions(rawText, baseBeforeText, { singleLine = false, localOnly = false, lowConfidenceWords = [] } = {}) {
    const formatted = formatStreamingClinicalText(rawText, { previousText: baseBeforeText });
    const parsed = parseV2DictationActions(formatted, { templateClient: this.templateClient, termCorrections: [] });
    const autoApplied = [];
    const suggestions = [];
    const amberSuggestions = [];
    const lasaProtected = [];
    let correctionCount = 0;

    for (const action of parsed.actions) {
      if (action.type !== DictationActionType.TEXT) continue;
      const refined = await this._refineTextWithTerminology(action.text, { localOnly, lowConfidenceWords });
      action.text = refined.text;
      if (refined.autoApplied?.length) {
        autoApplied.push(...refined.autoApplied);
        correctionCount += refined.autoApplied.length;
      }
      if (refined.suggestions?.length) suggestions.push(...refined.suggestions);
      if (refined.amberSuggestions?.length) amberSuggestions.push(...refined.amberSuggestions);
      if (refined.lasaProtected?.length) lasaProtected.push(...refined.lasaProtected);
    }

    let virtualBefore = String(baseBeforeText || '');
    let rendered = '';
    let baseDeletedCount = 0;
    let hasScratch = false;
    let hasImmediateV2Command = false;

    for (const action of parsed.actions) {
      if (action.type === DictationActionType.STOP) break;
      if (action.type === DictationActionType.SCRATCH) {
        hasScratch = true;
        break;
      }
      if (
        action.type === 'delete_last_sentence' ||
        action.type === 'delete_last_word' ||
        action.type === 'undo' ||
        action.type === 'replace_phrase' ||
        action.type === 'all_caps' ||
        action.type === 'insert_template'
      ) {
        hasImmediateV2Command = true;
        break;
      }
      const plan = computeTextEditPlan(virtualBefore, action, [], { singleLine });
      if (plan.op === 'insert') {
        const del = Math.max(0, Number(plan.deleteBeforeCount || 0));
        if (del > 0) {
          if (del <= rendered.length) {
            rendered = rendered.slice(0, rendered.length - del);
          } else {
            baseDeletedCount += del - rendered.length;
            rendered = '';
          }
          virtualBefore = virtualBefore.slice(0, Math.max(0, virtualBefore.length - del));
        }
        rendered += plan.text;
        virtualBefore += plan.text;
      }
    }

    return {
      formatted,
      parsed,
      rendered,
      baseDeletedCount,
      hasScratch,
      hasImmediateV2Command,
      autoApplied,
      suggestions,
      amberSuggestions,
      lasaProtected,
      correctionCount,
    };
  }

  _patchEditableForStream({ target, isPanel, savedSelection, deleteBeforeCount, insertText }) {
    if (!target || (deleteBeforeCount === 0 && !insertText)) {
      return { ok: true, insertedChars: 0 };
    }
    if (isPanel) this.suppressPanelEditEvent = true;
    try {
      const ins = insertTextIntoEditable(target, insertText, {
        deleteBeforeCount,
        savedSelection,
        topDoc: document,
        allowOverlay: isPanel,
      });
      if (ins.ok) {
        if (isPanel) {
          this.overlay._persistLocalDraft(target.value);
          this.lastPanelDictatedText = target.value;
          this.overlay.scrollPanelToBottom();
        } else {
          this.lastEditableSelection = captureEditableSelection(target);
        }
      }
      return ins;
    } finally {
      if (isPanel) this.suppressPanelEditEvent = false;
    }
  }

  async _applyStreamPartial(evt, mode) {
    const uttId = Number(evt.utteranceId || 0);
    const rawText = String(evt.rawText || evt.text || '').trim();
    if (!uttId || !rawText) return { insertedChars: 0 };

    const { target, isPanel, savedSelection } = this._resolveStreamTargetAndSelection(mode);
    if (!target) {
      if (!isPanel) this.overlay.setStatus('Focus a field to insert');
      return { insertedChars: 0 };
    }

    // v2.0 Adaptive Clean-Commit (`liveTypingStyle === 'glass-preview'`, default):
    // Stream interim text ONLY into the Floating Glass Preview Strip — NEVER pollute the EMR field DOM!
    if (this._isGlassPreviewMode(mode)) {
      if (
        this.glassPendingBuffer &&
        !this.glassPendingBuffer.committed &&
        this.glassPendingBuffer.uttId !== uttId
      ) {
        await this.flushGlassPendingBuffer('next_utterance');
      }
      const baseBeforeText =
        this.glassPendingBuffer && this.glassPendingBuffer.uttId === uttId
          ? this.glassPendingBuffer.baseBeforeText
          : getTextBeforeCursor(target, {
              savedRange: savedSelection?.range,
              savedSelection,
              maxChars: 64,
            });
      const previewText = formatStreamingClinicalText(rawText, { previousText: baseBeforeText });
      this.glassPendingBuffer = {
        uttId,
        sessionId: evt.sessionId || this.activeSessionId || '',
        mode,
        target,
        savedSelection,
        baseBeforeText,
        rawText,
        previewText,
        waitingForPolish: false,
        flushTimer: this.glassPendingBuffer?.uttId === uttId ? this.glassPendingBuffer.flushTimer : null,
        committed: false,
        evt,
      };
      this.overlay.setLiveStreamingPreview(previewText, evt.computeMs);
      this.overlay.updateGlassPreview({ text: previewText, polishing: false, targetEl: target });
      return { insertedChars: 0, glassBuffered: true };
    }

    if (
      !this.activeStreamUtterance ||
      this.activeStreamUtterance.utteranceId !== uttId ||
      this.activeStreamUtterance.mode !== mode ||
      this.activeStreamUtterance.target !== target
    ) {
      const baseBeforeText = getTextBeforeCursor(target, {
        savedRange: savedSelection?.range,
        savedSelection,
        maxChars: 64,
      });
      this.activeStreamUtterance = {
        utteranceId: uttId,
        mode,
        target,
        baseBeforeText,
        baseDeletedCount: 0,
        insertedText: '',
        userEdited: false,
      };
    }

    const active = this.activeStreamUtterance;
    const previewFormatted = formatStreamingClinicalText(rawText, { previousText: active.baseBeforeText });
    this.overlay.setLiveStreamingPreview(previewFormatted, evt.computeMs);

    if (active.userEdited) return { insertedChars: 0 };

    const candidateRaw =
      typeof evt.stableRawText === 'string' ? evt.stableRawText.trim() : rawText;
    const { stableRaw } = splitCommandHoldback(candidateRaw);
    if (!stableRaw) return { insertedChars: 0 };

    const singleLine = !isPanel && isSingleLineInput(target);
    const render = await this._renderStreamActions(stableRaw, active.baseBeforeText, {
      singleLine,
      localOnly: true,
    });
    if (render.hasScratch || render.hasImmediateV2Command || render.parsed.hasStopCommand) {
      // Wait for stream_utterance_final to execute destructive/v2 commands cleanly
      return { insertedChars: 0 };
    }

    // Safety guard: verify user hasn't moved caret or manually edited our active span
    if (active.insertedText.length > 0) {
      const curBefore = getTextBeforeCursor(target, {
        savedRange: savedSelection?.range,
        savedSelection,
        maxChars: Math.max(64, active.insertedText.length + 16),
      }).replace(/\u00a0/g, ' ');
      if (!curBefore.endsWith(active.insertedText.replace(/\u00a0/g, ' '))) {
        active.userEdited = true;
        return { insertedChars: 0 };
      }
    }

    let deleteBeforeCount = 0;
    let insertText = '';
    if (render.baseDeletedCount > active.baseDeletedCount) {
      deleteBeforeCount = active.insertedText.length + (render.baseDeletedCount - active.baseDeletedCount);
      insertText = render.rendered;
    } else if (render.baseDeletedCount === active.baseDeletedCount) {
      const diff = computeIncrementalTextDiff(active.insertedText, render.rendered);
      if (diff.noOp) return { insertedChars: 0 };
      deleteBeforeCount = diff.deleteBeforeCount;
      insertText = diff.insertText;
    } else {
      return { insertedChars: 0 };
    }

    const ins = this._patchEditableForStream({
      target,
      isPanel,
      savedSelection,
      deleteBeforeCount,
      insertText,
    });
    if (ins.ok) {
      active.insertedText = render.rendered;
      active.baseDeletedCount = render.baseDeletedCount;
    }
    return { insertedChars: Number(ins.insertedChars || 0) };
  }

  async _applyStreamUtteranceFinal(evt, mode, { suppressAutoStop = false, forceImmediateCommit = false } = {}) {
    const uttId = Number(evt.utteranceId || 0);
    const rawText = String(evt.rawText || evt.text || '').trim();
    if (!rawText) {
      if (this.activeStreamUtterance?.utteranceId === uttId) {
        this.activeStreamUtterance = null;
      }
      if (this.glassPendingBuffer?.uttId === uttId) {
        this._clearGlassPendingBuffer();
      }
      return { insertedChars: 0, shouldAutoStop: false };
    }

    const { target, isPanel, savedSelection } = this._resolveStreamTargetAndSelection(mode);
    if (!target) {
      this.activeStreamUtterance = null;
      if (!isPanel) this.overlay.setStatus('Focus a field to insert');
      return { insertedChars: 0, shouldAutoStop: false };
    }

    // v2.0 Adaptive Clean-Commit path (`glass-preview`)
    if (this._isGlassPreviewMode(mode)) {
      if (
        this.glassPendingBuffer &&
        !this.glassPendingBuffer.committed &&
        this.glassPendingBuffer.uttId !== uttId
      ) {
        await this.flushGlassPendingBuffer('next_utterance_final');
      }
      const prevPending = this.glassPendingBuffer?.uttId === uttId ? this.glassPendingBuffer : null;
      const commitTarget = prevPending?.target && prevPending.target.isConnected !== false ? prevPending.target : target;
      const commitSel = prevPending?.savedSelection || savedSelection;
      const baseBeforeText =
        prevPending?.baseBeforeText ??
        getTextBeforeCursor(commitTarget, {
          savedRange: commitSel?.range,
          savedSelection: commitSel,
          maxChars: 64,
        });
      const previewFormatted = formatStreamingClinicalText(rawText, { previousText: baseBeforeText });
      const quickParsed = parseV2DictationActions(previewFormatted, { templateClient: this.templateClient });
      const hasImmediateCommand =
        quickParsed.hasStopCommand ||
        quickParsed.actions.some(
          (a) =>
            a.type === DictationActionType.SCRATCH ||
            a.type === 'delete_last_sentence' ||
            a.type === 'delete_last_word' ||
            a.type === 'undo' ||
            a.type === 'replace_phrase' ||
            a.type === 'insert_template'
        );

      // Hold in Glass Strip with "Polishing..." shimmer if a background polish pass is expected
      if (evt.willPolish === true && evt.isFinal !== true && !forceImmediateCommit && !hasImmediateCommand) {
        this.glassPendingBuffer = {
          uttId,
          sessionId: evt.sessionId || this.activeSessionId || '',
          mode,
          target: commitTarget,
          savedSelection: commitSel,
          baseBeforeText,
          rawText,
          previewText: previewFormatted,
          waitingForPolish: true,
          flushTimer: prevPending?.flushTimer || null,
          committed: false,
          evt,
        };
        this.overlay.updateGlassPreview({ text: previewFormatted, polishing: true, targetEl: commitTarget });
        this._armGlassPolishFallbackTimer(uttId);
        return { insertedChars: 0, holdingForPolish: true, shouldAutoStop: false };
      }

      // Commit cleanly & atomically right now!
      this._clearGlassPendingBuffer();
      return this._commitCleanGlassUtterance({
        uttId,
        sessionId: evt.sessionId || this.activeSessionId || '',
        rawText,
        mode,
        target: commitTarget,
        savedSelection: commitSel,
        baseBeforeText,
        evt,
        isPolished: Boolean(evt.isFinal && evt.llmPolished),
        suppressAutoStop,
      });
    }

    const hadActive =
      this.activeStreamUtterance &&
      this.activeStreamUtterance.utteranceId === uttId &&
      this.activeStreamUtterance.mode === mode &&
      this.activeStreamUtterance.target === target;

    const active = hadActive
      ? this.activeStreamUtterance
      : {
          utteranceId: uttId,
          mode,
          target,
          baseBeforeText: getTextBeforeCursor(target, {
            savedRange: savedSelection?.range,
            savedSelection,
            maxChars: 64,
          }),
          baseDeletedCount: 0,
          insertedText: '',
          userEdited: false,
        };
    this.activeStreamUtterance = null;

    const singleLine = !isPanel && isSingleLineInput(target);
    const formatted = formatStreamingClinicalText(rawText, { previousText: active.baseBeforeText });
    const parsed = parseV2DictationActions(formatted, { templateClient: this.templateClient, termCorrections: [] });
    if (parsed.actions.length === 0) {
      return { insertedChars: 0, shouldAutoStop: false };
    }

    const hasScratchOrV2Cmd = parsed.actions.some(
      (a) =>
        a.type === DictationActionType.SCRATCH ||
        a.type === 'delete_last_sentence' ||
        a.type === 'delete_last_word' ||
        a.type === 'undo' ||
        a.type === 'replace_phrase' ||
        a.type === 'all_caps' ||
        a.type === 'insert_template'
    );
    const history = isPanel ? this.panelHistory : this._getHistoryStack(target);

    // If this utterance contains SCRATCH or an expanded v2 command, undo partial text from THIS
    // utterance first, then execute cleanly via applyTranscribedChunk!
    if (hasScratchOrV2Cmd) {
      if (active.insertedText.length > 0 && !active.userEdited) {
        const curBefore = getTextBeforeCursor(target, {
          savedRange: savedSelection?.range,
          savedSelection,
          maxChars: Math.max(64, active.insertedText.length + 16),
        });
        if (curBefore.endsWith(active.insertedText)) {
          this._patchEditableForStream({
            target,
            isPanel,
            savedSelection,
            deleteBeforeCount: active.insertedText.length,
            insertText: '',
          });
        }
      }
      return this.applyTranscribedChunk(formatted, mode, evt, { suppressAutoStop });
    }

    // Standard non-scratch streaming utterance finalization
    const render = await this._renderStreamActions(rawText, active.baseBeforeText, {
      singleLine,
      localOnly: false,
      lowConfidenceWords: evt.lowConfidenceWords || [],
    });
    this.sessionCommandCount += render.parsed.commandCount;
    this.sessionCorrectionCount += render.correctionCount;

    let finalInserted = active.insertedText;
    if (!active.userEdited) {
      let curMatches = true;
      if (active.insertedText.length > 0) {
        const curBefore = getTextBeforeCursor(target, {
          savedRange: savedSelection?.range,
          savedSelection,
          maxChars: Math.max(64, active.insertedText.length + 16),
        }).replace(/\u00a0/g, ' ');
        curMatches = curBefore.endsWith(active.insertedText.replace(/\u00a0/g, ' '));
      }
      if (curMatches) {
        let deleteBeforeCount = 0;
        let insertText = '';
        if (render.baseDeletedCount > active.baseDeletedCount) {
          deleteBeforeCount = active.insertedText.length + (render.baseDeletedCount - active.baseDeletedCount);
          insertText = render.rendered;
        } else {
          const diff = computeIncrementalTextDiff(active.insertedText, render.rendered);
          deleteBeforeCount = diff.deleteBeforeCount;
          insertText = diff.insertText;
        }
        if (deleteBeforeCount > 0 || insertText) {
          const ins = this._patchEditableForStream({
            target,
            isPanel,
            savedSelection,
            deleteBeforeCount,
            insertText,
          });
          if (ins.ok) {
            finalInserted = render.rendered;
          }
        }
      }
    }

    const finalChars = finalInserted.length;
    if (finalChars > 0) {
      recordInsertionInHistory(history, finalInserted, {
        deletedBefore: render.baseDeletedCount || 0,
        actionType: DictationActionType.TEXT,
      });
      const histEntry = history[history.length - 1];
      if (histEntry && uttId > 0) {
        histEntry.utteranceId = uttId;
      }

      if (uttId > 0) {
        const tag = String(target.tagName || '').toUpperCase();
        let startOffset = null;
        if (tag === 'TEXTAREA' || tag === 'INPUT') {
          const val = String(target.value || '');
          const endPos =
            typeof target.selectionEnd === 'number' && Number.isFinite(target.selectionEnd)
              ? target.selectionEnd
              : val.length;
          const candidateStart = endPos - finalInserted.length;
          if (candidateStart >= 0 && val.slice(candidateStart, endPos) === finalInserted) {
            startOffset = candidateStart;
          }
        } else if (target.isContentEditable) {
          const ceState = getContentEditableLinearState(target, this.lastEditableSelection);
          const normInserted = finalInserted.replace(/\u00a0/g, ' ');
          const candidateStart = ceState.selEnd - normInserted.length;
          if (candidateStart >= 0 && ceState.text.slice(candidateStart, ceState.selEnd) === normInserted) {
            startOffset = candidateStart;
          }
        }
        this.recentStreamUtterances.set(uttId, {
          utteranceId: uttId,
          sessionId: evt.sessionId || this.activeSessionId || '',
          mode,
          target,
          isPanel,
          singleLine,
          baseBeforeText: active.baseBeforeText,
          baseDeletedCount: Number(render.baseDeletedCount || 0),
          startOffset,
          insertedText: finalInserted,
          historyEntry: histEntry || null,
          scratched: false,
          polished: false,
        });
        if (this.recentStreamUtterances.size > 10) {
          const oldest = this.recentStreamUtterances.keys().next().value;
          if (oldest !== undefined) this.recentStreamUtterances.delete(oldest);
        }
      }

      this.sessionInsertedChars += finalChars;
      if (isPanel) {
        if (render.autoApplied.length > 0 || render.suggestions.length > 0) {
          this.overlay.updatePanelTerminologyFeedback({
            autoApplied: render.autoApplied,
            suggestions: render.suggestions,
          });
        }
        if (render.amberSuggestions?.length > 0) {
          this.overlay.showAmberConfidenceChips(
            render.amberSuggestions.map((s) => ({ ...s, targetEl: target })),
            { targetEl: target }
          );
        }
        if (this.pageConfig.enableMedicalExtraction !== false && target.value.trim()) {
          this._schedulePanelExtraction(target.value, { delayMs: 450 });
        }
        this.overlay.setPanelStatus(`Live (+${finalChars} chars)`);
      } else {
        const snapText = target.isContentEditable
          ? String(target.innerText ?? target.textContent ?? '')
          : String(target.value || '');
        this.lastVoiceTypingEditWindow = { el: target, textSnapshot: snapText, at: Date.now() };
        if (render.amberSuggestions?.length > 0) {
          this.overlay.showAmberConfidenceChips(
            render.amberSuggestions.map((s) => ({ ...s, targetEl: target })),
            { targetEl: target }
          );
        } else if (render.suggestions.length > 0 && (this.terminologyBundle?.config?.mode || 'OFF') !== 'OFF') {
          this.overlay.showQuickFixChip(render.suggestions[0], 8000);
        }
        this.overlay.setStatus(`Live (+${finalChars})`);
      }

      this.insertedChunksLog.push({
        mode,
        rawText,
        insertedChars: finalChars,
        scratched: 0,
        hasStopCommand: render.parsed.hasStopCommand,
        autoApplied: render.autoApplied,
        suggestions: render.suggestions,
        lasaProtected: render.lasaProtected,
        modelId: evt.modelId || this.pageConfig.streamModel || this.pageConfig.sttModel,
        streaming: true,
        at: Date.now(),
      });

      this.emitAudit('TEXT_INSERTED', {
        latencyMs: Number(evt.latencyMs || evt.computeMs || 0),
        metadata: {
          mode,
          insertedChars: finalChars,
          commandCount: render.parsed.commandCount,
          correctionCount: render.correctionCount,
          ...(render.suggestions.length > 0 ? { suggestionCount: render.suggestions.length } : {}),
          targetKind: isPanel ? 'panel' : this.sessionLastTargetKind,
          model: String(evt.modelId || 'sherpa-zipformer-en').split('/').pop(),
        },
      });
    }

    const shouldAutoStop =
      !suppressAutoStop &&
      render.parsed.hasStopCommand &&
      (this.liveState === RecordingState.RECORDING || this.liveState === RecordingState.PAUSED);

    return { insertedChars: finalChars, stopped: shouldAutoStop, shouldAutoStop };
  }

  async _applyStreamUtterancePolish(evt, mode) {
    const uttId = Number(evt.utteranceId || 0);
    const rawPolished = filterWhisperSilenceArtifacts(String(evt.text || '').trim());
    if (!uttId || !rawPolished) return { polished: false };
    if (this.scratchedStreamUtteranceIds.has(uttId)) return { polished: false };

    // v2.0 Adaptive Clean-Commit: if this utterance is currently held in the Floating Glass Preview Strip,
    // commit the polished clinical text ONCE atomically instead of ever polluting the DOM with raw interim text!
    if (
      this.glassPendingBuffer &&
      !this.glassPendingBuffer.committed &&
      this.glassPendingBuffer.uttId === uttId
    ) {
      const pending = this.glassPendingBuffer;
      pending.committed = true;
      if (pending.flushTimer) {
        clearTimeout(pending.flushTimer);
        pending.flushTimer = null;
      }
      this.glassPendingBuffer = null;
      this.overlay.clearGlassPreview();
      const res = await this._commitCleanGlassUtterance({
        uttId,
        sessionId: evt.sessionId || pending.sessionId,
        rawText: rawPolished,
        mode: pending.mode || mode,
        target: pending.target,
        savedSelection: pending.savedSelection,
        baseBeforeText: pending.baseBeforeText,
        evt,
        isPolished: true,
      });
      return { polished: true, cleanCommit: true, ...res };
    }

    const rec = this.recentStreamUtterances.get(uttId);
    if (!rec || rec.scratched || rec.polished || !rec.target || !rec.target.isConnected) {
      return { polished: false };
    }
    if (rec.sessionId && evt.sessionId && rec.sessionId !== evt.sessionId) {
      return { polished: false };
    }
    if (rec.isPanel && !this.overlay.panelOpen) {
      return { polished: false };
    }

    const preGuard = validateWhisperPolishCandidate(rec.insertedText, rawPolished);
    if (!preGuard.accepted) {
      rec.polished = true;
      return { polished: false, skippedReason: preGuard.reason };
    }

    const target = rec.target;
    const isPanel = rec.isPanel;

    // Never steal focus away if the doctor actively moved focus to a different page field!
    if (!isPanel) {
      const targetDoc = target.ownerDocument || document;
      const activeEl = targetDoc?.activeElement;
      const focusInsideTarget =
        Boolean(activeEl) &&
        (activeEl === target ||
          (typeof target.contains === 'function' && target.contains(activeEl)) ||
          activeEl.contentDocument === targetDoc);
      const focusMovedElsewhere =
        activeEl &&
        !focusInsideTarget &&
        activeEl !== targetDoc.body &&
        activeEl !== targetDoc.documentElement &&
        activeEl.id !== 'oosai-lite-overlay-root';
      if (focusMovedElsewhere) {
        rec.polished = true;
        return { polished: false, skippedReason: 'FOCUS_MOVED' };
      }
    }

    const render = await this._renderStreamActions(rawPolished, rec.baseBeforeText, {
      singleLine: rec.singleLine,
      localOnly: false,
      lowConfidenceWords: evt.lowConfidenceWords || [],
    });
    if (render.hasScratch || render.parsed.hasStopCommand) {
      rec.polished = true;
      return { polished: false };
    }

    let polishedText = render.rendered;
    if (!polishedText || polishedText === rec.insertedText) {
      rec.polished = true;
      return { polished: false };
    }

    const postGuard = validateWhisperPolishCandidate(rec.insertedText, polishedText);
    if (!postGuard.accepted) {
      rec.polished = true;
      return { polished: false, skippedReason: postGuard.reason };
    }

    const oldText = rec.insertedText;
    let replaced = false;

    const tag = String(target.tagName || '').toUpperCase();
    if (tag === 'TEXTAREA' || tag === 'INPUT') {
      const val = String(target.value || '');
      const curSelEnd = typeof target.selectionEnd === 'number' ? target.selectionEnd : val.length;
      const curSelStart = typeof target.selectionStart === 'number' ? target.selectionStart : curSelEnd;

      // Protect all OTHER live utterances & any active mid-stream span on the same field from accidental overwrite
      const protectedSpans = [];
      for (const [otherId, other] of this.recentStreamUtterances.entries()) {
        if (otherId === uttId || !other || other.target !== target || other.scratched) continue;
        if (
          typeof other.startOffset === 'number' &&
          other.insertedText &&
          val.slice(other.startOffset, other.startOffset + other.insertedText.length) === other.insertedText
        ) {
          protectedSpans.push([other.startOffset, other.startOffset + other.insertedText.length]);
        }
      }
      if (
        this.activeStreamUtterance &&
        this.activeStreamUtterance.target === target &&
        this.activeStreamUtterance.utteranceId !== uttId &&
        this.activeStreamUtterance.insertedText.length > 0
      ) {
        const activeLen = this.activeStreamUtterance.insertedText.length;
        if (curSelEnd >= activeLen && val.slice(curSelEnd - activeLen, curSelEnd) === this.activeStreamUtterance.insertedText) {
          protectedSpans.push([curSelEnd - activeLen, curSelEnd]);
        }
      }

      const span = resolvePolishReplacementSpan({
        val,
        oldText,
        polishedText,
        expectedStart: rec.startOffset,
        selStart: curSelStart,
        selEnd: curSelEnd,
        protectedSpans,
        extraBaseDelete: Math.max(0, Number(render.baseDeletedCount || 0) - Number(rec.baseDeletedCount || 0)),
      });

      if (span.found) {
        polishedText = span.polishedText;
        if (isPanel) this.suppressPanelEditEvent = true;
        try {
          if (typeof target.setSelectionRange === 'function') {
            target.setSelectionRange(span.absStart, span.absEnd);
          }
          const ins = insertTextIntoEditable(target, polishedText, {
            savedSelection: { type: 'form', target, start: span.absStart, end: span.absEnd },
            topDoc: document,
            allowOverlay: isPanel,
          });
          if (ins.ok) {
            replaced = true;
            rec.startOffset = span.absStart;
            if (!span.wasAtCaret && typeof target.setSelectionRange === 'function') {
              target.setSelectionRange(span.nextSelStart, span.nextSelEnd);
            }
            if (span.deltaLen !== 0) {
              for (const [otherId, other] of this.recentStreamUtterances.entries()) {
                if (otherId === uttId || !other || other.target !== target) continue;
                if (typeof other.startOffset === 'number' && other.startOffset >= span.absEnd) {
                  other.startOffset = Math.max(0, other.startOffset + span.deltaLen);
                }
              }
            }
            if (isPanel) {
              this.overlay._persistLocalDraft(target.value);
              this.lastPanelDictatedText = target.value;
            } else {
              this.lastEditableSelection = captureEditableSelection(target);
            }
          }
        } finally {
          if (isPanel) this.suppressPanelEditEvent = false;
        }
      }
    } else if (target.isContentEditable) {
      // Full retroactive span-safe polish for contenteditable rich-text editors (Quill, CKEditor,
      // TinyMCE, ProseMirror, Angular/iframe editors) with NBSP normalization & protected spans!
      const ceState = getContentEditableLinearState(target, this.lastEditableSelection);
      const val = ceState.text;
      const curSelStart = ceState.selStart;
      const curSelEnd = ceState.selEnd;
      const normOldText = oldText.replace(/\u00a0/g, ' ');

      const protectedSpans = [];
      for (const [otherId, other] of this.recentStreamUtterances.entries()) {
        if (otherId === uttId || !other || other.target !== target || other.scratched) continue;
        const normOther = String(other.insertedText || '').replace(/\u00a0/g, ' ');
        if (
          typeof other.startOffset === 'number' &&
          normOther &&
          val.slice(other.startOffset, other.startOffset + normOther.length) === normOther
        ) {
          protectedSpans.push([other.startOffset, other.startOffset + normOther.length]);
        }
      }
      if (
        this.activeStreamUtterance &&
        this.activeStreamUtterance.target === target &&
        this.activeStreamUtterance.utteranceId !== uttId &&
        this.activeStreamUtterance.insertedText.length > 0
      ) {
        const normActive = this.activeStreamUtterance.insertedText.replace(/\u00a0/g, ' ');
        const activeLen = normActive.length;
        if (curSelEnd >= activeLen && val.slice(curSelEnd - activeLen, curSelEnd) === normActive) {
          protectedSpans.push([curSelEnd - activeLen, curSelEnd]);
        }
      }

      const span = resolvePolishReplacementSpan({
        val,
        oldText: normOldText,
        polishedText,
        expectedStart: rec.startOffset,
        selStart: curSelStart,
        selEnd: curSelEnd,
        protectedSpans,
        extraBaseDelete: Math.max(0, Number(render.baseDeletedCount || 0) - Number(rec.baseDeletedCount || 0)),
      });

      if (span.found) {
        polishedText = span.polishedText;
        const ceRes = replaceSpanInContentEditable(target, {
          absStart: span.absStart,
          absEnd: span.absEnd,
          polishedText,
          nextSelStart: span.nextSelStart,
          nextSelEnd: span.nextSelEnd,
          wasAtCaret: span.wasAtCaret,
          savedSelection: this.lastEditableSelection,
          topDoc: document,
        });
        if (ceRes.ok) {
          replaced = true;
          rec.startOffset = span.absStart;
          if (span.deltaLen !== 0) {
            for (const [otherId, other] of this.recentStreamUtterances.entries()) {
              if (otherId === uttId || !other || other.target !== target) continue;
              if (typeof other.startOffset === 'number' && other.startOffset >= span.absEnd) {
                other.startOffset = Math.max(0, other.startOffset + span.deltaLen);
              }
            }
          }
          this.lastEditableSelection = ceRes.selection || captureEditableSelection(target);
        }
      }
    }

    rec.polished = true;
    if (replaced) {
      rec.insertedText = polishedText;
      if (rec.historyEntry) {
        rec.historyEntry.insertedText = polishedText;
      }
      this.overlay.flashPolishedBadge();
      if (render.amberSuggestions?.length > 0) {
        this.overlay.showAmberConfidenceChips(
          render.amberSuggestions.map((s) => ({ ...s, targetEl: target })),
          { targetEl: target }
        );
      }
      if (isPanel && this.pageConfig.enableMedicalExtraction !== false && target.value.trim()) {
        this._schedulePanelExtraction(target.value, { delayMs: 350 });
      }
      if (!isPanel) {
        const snapText = target.isContentEditable
          ? String(target.innerText ?? target.textContent ?? '')
          : String(target.value || '');
        this.lastVoiceTypingEditWindow = { el: target, textSnapshot: snapText, at: Date.now() };
      }
    }
    void mode;
    return { polished: replaced };
  }

  /**
   * Executes a single v1.4 or v2.0 dictation action on either `<input>`/`<textarea>` or `contenteditable`
   * (including Dictation Panel), handling `delete_last_sentence`, `delete_last_word`, `undo`,
   * `replace_phrase`, `all_caps`, `insert_template`, `scratch`, punctuation, and text insertions.
   */
  _executeDictationAction({
    action,
    target,
    history,
    isPanel = false,
    singleLine = false,
    savedSelection = null,
    useCaretPos = true,
    prevActionWasTextInChunk = false,
  }) {
    const getCurSel = () => {
      if (isPanel) {
        const curVal = String(target.value || '');
        return useCaretPos ? null : { type: 'form', target, start: curVal.length, end: curVal.length };
      }
      return savedSelection || this.lastEditableSelection;
    };
    const getBefore = (maxChars = 160) => {
      const sel = getCurSel();
      return getTextBeforeCursor(target, {
        savedRange: sel?.range,
        savedSelection: sel,
        maxChars,
      });
    };
    const updateSelAfter = () => {
      if (!isPanel) this.lastEditableSelection = captureEditableSelection(target);
    };

    // 1. DELETE_LAST_SENTENCE / DELETE_LAST_WORD
    if (action.type === 'delete_last_sentence' || action.type === 'delete_last_word') {
      const before = getBefore(action.type === 'delete_last_sentence' ? 600 : 120);
      const delCount =
        action.type === 'delete_last_sentence'
          ? computeSentenceDeleteCount(before)
          : computeWordDeleteCount(before);
      if (delCount <= 0) return { insertedChars: 0, scratched: 0, lastInsertedText: '', isText: false };
      const deletedText = before.slice(before.length - delCount);
      const sel = getCurSel();
      if (isPanel && !useCaretPos && typeof target.setSelectionRange === 'function') {
        const len = String(target.value || '').length;
        target.setSelectionRange(len, len);
      }
      let ins;
      if (target.isContentEditable && !isPanel) {
        const ceState = getContentEditableLinearState(target, sel);
        const absEnd = ceState.selEnd;
        const absStart = Math.max(0, absEnd - delCount);
        const ceRes = replaceSpanInContentEditable(target, {
          absStart,
          absEnd,
          polishedText: '',
          nextSelStart: absStart,
          nextSelEnd: absStart,
          wasAtCaret: true,
          savedSelection: sel,
          topDoc: typeof document !== 'undefined' ? document : null,
        });
        ins = ceRes?.ok
          ? { ok: true }
          : insertTextIntoEditable(target, '', {
              deleteBeforeCount: delCount,
              savedSelection: sel,
              topDoc: typeof document !== 'undefined' ? document : null,
              allowOverlay: isPanel,
            });
      } else {
        ins = insertTextIntoEditable(target, '', {
          deleteBeforeCount: delCount,
          savedSelection: sel,
          topDoc: typeof document !== 'undefined' ? document : null,
          allowOverlay: isPanel,
        });
      }
      if (ins.ok) {
        history.push({ op: 'delete', deletedText, insertedText: '' });
        updateSelAfter();
        return { insertedChars: 0, scratched: 1, lastInsertedText: '', isText: false };
      }
      return { insertedChars: 0, scratched: 0, lastInsertedText: '', isText: false };
    }

    // 2. UNDO (handles insertions, dot-macro expansions, phrase replacements, and sentence/word deletions!)
    if (action.type === 'undo') {
      const popped = history.pop();
      if (!popped) {
        try {
          const doc = target.ownerDocument || (typeof document !== 'undefined' ? document : null);
          if (doc && typeof doc.execCommand === 'function') doc.execCommand('undo');
        } catch {}
        return { insertedChars: 0, scratched: 0, lastInsertedText: '', isText: false };
      }
      if (popped.utteranceId) {
        this.scratchedStreamUtteranceIds.add(popped.utteranceId);
        const rec = this.recentStreamUtterances.get(popped.utteranceId);
        if (rec) rec.scratched = true;
      }
      const sel = getCurSel();
      if (popped.op === 'delete' && popped.deletedText) {
        const ins = insertTextIntoEditable(target, popped.deletedText, {
          savedSelection: sel,
          topDoc: typeof document !== 'undefined' ? document : null,
          allowOverlay: isPanel,
        });
        if (ins.ok) updateSelAfter();
        return { insertedChars: ins.ok ? popped.deletedText.length : 0, scratched: ins.ok ? 1 : 0, lastInsertedText: '', isText: false };
      }
      if (popped.op === 'replace' && popped.from && popped.to) {
        const ok = this._replaceLastOccurrenceInTarget(target, popped.to, popped.from, { allowOverlay: isPanel });
        if (ok) updateSelAfter();
        return { insertedChars: 0, scratched: ok ? 1 : 0, lastInsertedText: '', isText: false };
      }
      if (popped.op === 'macro' && popped.insertedText) {
        const del = deleteLastInsertedFromEditable(target, popped.insertedText, {
          savedSelection: sel,
          topDoc: typeof document !== 'undefined' ? document : null,
          allowOverlay: isPanel,
        });
        if (del.ok && popped.macro) {
          insertTextIntoEditable(target, popped.macro, {
            savedSelection: isPanel ? getCurSel() : captureEditableSelection(target),
            topDoc: typeof document !== 'undefined' ? document : null,
            allowOverlay: isPanel,
          });
        }
        if (del.ok) updateSelAfter();
        return { insertedChars: 0, scratched: del.ok ? 1 : 0, lastInsertedText: '', isText: false };
      }
      const del = deleteLastInsertedFromEditable(target, popped.insertedText || '', {
        savedSelection: sel,
        topDoc: typeof document !== 'undefined' ? document : null,
        allowOverlay: isPanel,
      });
      if (del.ok) updateSelAfter();
      return { insertedChars: 0, scratched: del.ok ? 1 : 0, lastInsertedText: '', isText: false };
    }

    // 3. REPLACE_PHRASE (`replace <from> with <to>`)
    if (action.type === 'replace_phrase' && action.from && action.to) {
      const ok = this._replaceLastOccurrenceInTarget(target, action.from, action.to, { allowOverlay: isPanel });
      if (ok) {
        history.push({ op: 'replace', from: action.from, to: action.to, insertedText: action.to });
        updateSelAfter();
      }
      return { insertedChars: ok ? action.to.length : 0, scratched: 0, lastInsertedText: '', isText: false };
    }

    // 4. ALL_CAPS (`all caps <phrase>`) & INSERT_TEMPLATE (`insert <name> template`)
    let effectiveAction = action;
    if (action.type === 'all_caps') {
      const upper = String(action.text || '').toUpperCase();
      if (!upper) return { insertedChars: 0, scratched: 0, lastInsertedText: '', isText: false };
      effectiveAction = { type: DictationActionType.TEXT, text: upper };
    } else if (action.type === 'insert_template') {
      const tpl = action.template?.text ? action.template : this.templateClient?.matchByName?.(action.name || '');
      if (!tpl?.text) return { insertedChars: 0, scratched: 0, lastInsertedText: '', isText: false };
      const body = singleLine ? tpl.text.replace(/\s*\n+\s*/g, ' ').trim() : tpl.text;
      effectiveAction = { type: DictationActionType.TEXT, text: body };
    }

    // 5. Standard v1.4 insert / punctuation / newline / scratch
    const sel = getCurSel();
    const beforeText = getBefore(120);
    const plan = computeTextEditPlan(beforeText, effectiveAction, history, { singleLine });
    if (plan.op === 'insert') {
      if (isPanel && !useCaretPos && typeof target.setSelectionRange === 'function') {
        const len = String(target.value || '').length;
        target.setSelectionRange(len, len);
      }
      const ins = insertTextIntoEditable(target, plan.text, {
        deleteBeforeCount: plan.deleteBeforeCount,
        savedSelection: sel,
        topDoc: typeof document !== 'undefined' ? document : null,
        allowOverlay: isPanel,
      });
      if (ins.ok) {
        updateSelAfter();
        if (plan.recordInHistory) {
          recordInsertionInHistory(history, ins.insertedText, {
            deletedBefore: ins.deletedBefore || 0,
            actionType: effectiveAction.type,
            coalesceWithPrevious:
              prevActionWasTextInChunk && effectiveAction.type === DictationActionType.PUNCTUATION,
          });
        }
        return {
          insertedChars: ins.insertedChars,
          scratched: 0,
          lastInsertedText: ins.insertedText,
          isText: effectiveAction.type === DictationActionType.TEXT,
        };
      }
      return { insertedChars: 0, scratched: 0, lastInsertedText: '', isText: false };
    }

    if (plan.op === 'scratch') {
      const del = deleteLastInsertedFromEditable(target, plan.expectedText, {
        savedSelection: sel,
        topDoc: typeof document !== 'undefined' ? document : null,
        allowOverlay: isPanel,
      });
      const popped = history.pop();
      if (popped?.utteranceId) {
        this.scratchedStreamUtteranceIds.add(popped.utteranceId);
        const rec = this.recentStreamUtterances.get(popped.utteranceId);
        if (rec) rec.scratched = true;
      }
      if (del.ok) updateSelAfter();
      return { insertedChars: 0, scratched: del.ok ? 1 : 0, lastInsertedText: '', isText: false };
    }

    return { insertedChars: 0, scratched: 0, lastInsertedText: '', isText: false };
  }

  /**
   * Parses spoken commands + runs local Indian Drug Formulary matcher & 3-tier medical terminology
   * engine (OFF / LOCAL_PACKS / SERVER_TEXT with LASA guard & offline fallback) and inserts cleanly
   * into the active editable field or Dictation Panel.
   */
  async applyTranscribedChunk(
    rawText,
    mode,
    meta = {},
    { suppressAutoStop = false, explicitTarget = null, explicitSavedSelection = null } = {}
  ) {
    const cleanedRawText = filterWhisperSilenceArtifacts(String(rawText ?? ''));
    if (!cleanedRawText) return { insertedChars: 0, stopped: false };
    const parsed = parseV2DictationActions(cleanedRawText, {
      templateClient: this.templateClient,
      termCorrections: [],
    });
    if (parsed.actions.length === 0) return { insertedChars: 0, stopped: false };

    const chunkAutoApplied = [];
    const chunkSuggestions = [];
    const chunkAmberSuggestions = [];
    const chunkLasaProtected = [];
    let chunkCorrectionCount = 0;

    for (const action of parsed.actions) {
      if (action.type !== DictationActionType.TEXT) continue;
      const refined = await this._refineTextWithTerminology(action.text, {
        lowConfidenceWords: meta?.lowConfidenceWords || [],
      });
      action.text = refined.text;
      if (refined.autoApplied?.length) {
        chunkAutoApplied.push(...refined.autoApplied);
        chunkCorrectionCount += refined.autoApplied.length;
      }
      if (refined.suggestions?.length) {
        chunkSuggestions.push(...refined.suggestions);
      }
      if (refined.amberSuggestions?.length) {
        chunkAmberSuggestions.push(...refined.amberSuggestions);
      }
      if (refined.lasaProtected?.length) {
        chunkLasaProtected.push(...refined.lasaProtected);
      }
    }

    this.sessionCommandCount += parsed.commandCount;
    this.sessionCorrectionCount += chunkCorrectionCount;

    let chunkInsertedChars = 0;
    let scratched = 0;
    let lastInsertedText = '';
    let prevActionWasTextInChunk = false;

    const effectiveMode =
      mode === 'dictation-panel' || (this.activeMode === 'dictation-panel' && mode !== 'smart-fill')
        ? 'dictation-panel'
        : mode;

    if (effectiveMode === 'dictation-panel') {
      if (!this.overlay.panelOpen) {
        return { insertedChars: 0, stopped: false };
      }
      const textarea = explicitTarget || this.overlay.els.panelTextarea;
      if (textarea) {
        const panelFocused = this.overlay.shadow?.activeElement === textarea;
        const hasActiveSelection =
          panelFocused &&
          typeof textarea.selectionStart === 'number' &&
          typeof textarea.selectionEnd === 'number' &&
          textarea.selectionStart !== textarea.selectionEnd;
        const useCaretPos = panelFocused && !hasActiveSelection;
        this.suppressPanelEditEvent = true;
        try {
          for (const action of parsed.actions) {
            if (action.type === DictationActionType.STOP) break;
            const step = this._executeDictationAction({
              action,
              target: textarea,
              history: this.panelHistory,
              isPanel: true,
              singleLine: false,
              useCaretPos,
              prevActionWasTextInChunk,
            });
            chunkInsertedChars += step.insertedChars;
            scratched += step.scratched;
            if (step.lastInsertedText) lastInsertedText += step.lastInsertedText;
            prevActionWasTextInChunk = step.isText;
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
        if (chunkAmberSuggestions.length > 0) {
          this.overlay.showAmberConfidenceChips(
            chunkAmberSuggestions.map((s) => ({ ...s, targetEl: textarea })),
            { targetEl: textarea }
          );
        }
        // Debounced (450 ms) clinical entity extraction ONLY in Dictation Panel (Voice Typing stays zero-NER-latency!)
        if (this.pageConfig.enableMedicalExtraction !== false && textarea.value.trim()) {
          this._schedulePanelExtraction(textarea.value, { delayMs: 450 });
        }
      }
    } else {
      // Voice Typing directly into the focused page/iframe editable field!
      const target = explicitTarget || this._resolveTargetEditable();
      if (!target) {
        this.overlay.setStatus('Focus a field to insert');
        return { insertedChars: 0, stopped: false };
      }
      this.sessionLastTargetKind = getEditableKind(target, typeof document !== 'undefined' ? document : null);
      const singleLine = isSingleLineInput(target);
      const history = this._getHistoryStack(target);

      for (const action of parsed.actions) {
        if (action.type === DictationActionType.STOP) break;
        const step = this._executeDictationAction({
          action,
          target,
          history,
          isPanel: false,
          singleLine,
          savedSelection: explicitSavedSelection || this.lastEditableSelection,
          prevActionWasTextInChunk,
        });
        chunkInsertedChars += step.insertedChars;
        scratched += step.scratched;
        if (step.lastInsertedText) lastInsertedText += step.lastInsertedText;
        prevActionWasTextInChunk = step.isText;
      }
      // Snapshot target editor for Voice Typing quick-fix chip & opt-in 30s passive diff window
      if (chunkInsertedChars > 0) {
        const snapText = target.isContentEditable
          ? String(target.innerText ?? target.textContent ?? '')
          : String(target.value || '');
        this.lastVoiceTypingEditWindow = { el: target, textSnapshot: snapText, at: Date.now() };
      }
      if (chunkAmberSuggestions.length > 0) {
        this.overlay.showAmberConfidenceChips(
          chunkAmberSuggestions.map((s) => ({ ...s, targetEl: target })),
          { targetEl: target }
        );
      } else if (chunkSuggestions.length > 0 && (this.terminologyBundle?.config?.mode || 'OFF') !== 'OFF') {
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
      amberSuggestions: chunkAmberSuggestions,
      lasaProtected: chunkLasaProtected,
      llmPolished: Boolean(meta?.llmPolished),
      llmRejectedReason: meta?.llmRejectedReason || null,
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
      return { insertedChars: chunkInsertedChars, lastInsertedText, stopped: true, shouldAutoStop: true };
    }

    return { insertedChars: chunkInsertedChars, lastInsertedText, stopped: false, shouldAutoStop: false };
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
    this._clearStreamStateForPanel();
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
        } else if (detail.action === 'micEvent') {
          await this.handleMicEvent(detail.event || {});
          result = { ok: true };
        } else if (detail.action === 'selectDoctorProfile') {
          result = await this.handleSelectDoctorProfile(detail.payload || {});
        } else if (detail.action === 'saveDoctorRule') {
          result = await sendRuntimeMessage({ type: 'SAVE_DOCTOR_RULE', ...(detail.payload || {}) });
          await this.refreshPageConfig();
        } else if (detail.action === 'getDoctorProfileState') {
          result = {
            doctorProfile: this.pageConfig.doctorProfile,
            personalRules: this.pageConfig.personalRules || [],
            whisperPrompt: this.activeWhisperPrompt,
          };
        } else if (detail.action === 'switchSttModel') {
          result = await sendRuntimeMessage({ type: 'SWITCH_STT_MODEL', ...(detail.payload || {}) });
          await this.refreshPageConfig();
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

// Idempotent boot (safe when injected on demand via scripting.executeScript & safe to import in Node unit tests!)
if (typeof window !== 'undefined' && typeof document !== 'undefined' && !window.__OOSAI_CONTENT_LOADED__) {
  window.__OOSAI_CONTENT_LOADED__ = true;
  const app = new OosaiUniversalContentApp();
  app.init().catch(() => {});
}
