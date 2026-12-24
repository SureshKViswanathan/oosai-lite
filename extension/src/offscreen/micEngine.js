/**
 * Extension-Context Live Microphone Capture + Offline WASM VAD + Progressive Whisper Engine
 * Runs strictly inside the browser extension's own secure origin (Chrome Offscreen Document
 * with USER_MEDIA, or Firefox/Safari extension capture context):
 *  - Works on plain-HTTP hospital intranet & radiology apps without insecure-origin flags!
 *  - Single extension-level microphone permission (zero per-site mic prompts!)
 *  - Audio NEVER leaves the browser!
 *
 * Supports:
 *  - 'voice-typing' / 'dictation-panel': responsive progressive pause-triggered transcription
 *  - 'smart-fill': OneHealth OP structured dictation with offline voice-command spotting
 *    (start, pause, resume, restart, remove, stop), progressive caching & raw PCM compaction
 */

import { extApi } from '../common/browserApi.js';
import {
  MIC_PROFILES,
  concatFloat32Arrays,
  createHighPassFilter80Hz,
  getMicConstraints,
  normalizeRmsToTarget,
  resampleTo16kAntiAliased,
  trimSilence,
} from '../common/audioDsp.js';
import { AudioConditioner } from '../common/audioConditioner.js';
import { SileroVadProcessor } from '../wasm/sileroVad.js';
import {
  deduplicateSplitOverlap,
  filterWhisperSilenceArtifacts,
  validateWhisperPolishCandidate,
} from '../../../shared/sttQualityGuard.js';
import { validateClinicalLlmRewrite } from '../../../shared/clinicalLlmGuard.js';
import { formatStreamingClinicalText } from '../../../shared/streamingFormatter.js';
import {
  RecordingState,
  VoiceCommand,
  VoiceSessionController,
  detectVoiceCommand,
} from '../../../shared/voiceCommands.js';
import {
  OfflineCommandSegmenter,
  ProgressiveTranscriptionTracker,
  RecordedAudioTimeline,
  detectTrailingLifecycleCommand,
  inspectProgressiveTranscriptForCommands,
} from '../../../shared/offlineVoiceSpotter.js';
import { DEFAULT_MODEL_ID, DEFAULT_STREAMING_MODEL_ID } from '../../../shared/modelCatalog.js';

const STANDALONE_SHORT_COMMAND_RE =
  /^(?:(?:please|okay|ok)\s+)?(?:scratch\s+that|undo\s+that|delete\s+that|stop\s+(?:dictation|recording)|end\s+(?:dictation|recording)|finish\s+(?:dictation|recording)|new\s+(?:line|paragraph)|next\s+(?:line|paragraph)|full\s+stop|period|comma|question\s+mark|exclamation\s+(?:mark|point)|colon|semicolon|semi\s+colon)[.!?,;\s]*$/i;

const STREAM_FEED_MIN_SAMPLES = 1920; // 120 ms @ 16 kHz -> crisp live pacing into Zipformer 320 ms chunks
const STREAM_POST_HANGOVER_SILENCE_SAMPLES = 2560; // 160 ms after 360 ms Silero hangover (~520 ms total pause)
const STREAM_MIN_SPEECH_SAMPLES = 2400; // 150 ms minimum speech for utterance flush
const STREAM_MAX_CLAUSE_SAMPLES = 14 * 16000; // 14 s max continuous speech before clean clause split
const STREAM_POLISH_MIN_SPEECH_SAMPLES = 6400; // 400 ms min speech for background Whisper polish
const STREAM_POLISH_MAX_SAMPLES = 16 * 16000; // 16 s max utterance for background Whisper polish
const MIC_HEALTH_THROTTLE_MS = 600;
const SEAM_OVERLAP_MS = 150;
const SEAM_OVERLAP_MAX_GAP_MS = 2500;
const MEMORY_GOVERNOR_SLOW_RTF_THRESHOLD = 2.5;
const MEMORY_GOVERNOR_SLOW_STREAK_LIMIT = 2;
const CLINICAL_LLM_TIMEOUT_MS = 1500;

export const DEFAULT_CHUNK_TIMEOUT_WASM_MS = 25_000;
export const DEFAULT_CHUNK_TIMEOUT_WEBGPU_MS = 15_000;

const KNOWN_STT_ERROR_CODES = new Set([
  'MODEL_NOT_FOUND',
  'SERVER_UNREACHABLE',
  'STT_INIT_FAILED',
  'MODEL_BUDGET_EXCEEDED',
  'STT_CHUNK_TIMEOUT',
  'STT_DECODE_FAILED',
  'MODEL_CHECKSUM_MISMATCH',
  'WEBGPU_TOO_SLOW',
  'WEBGPU_DEVICE_LOST',
  'ABORT_ERR',
  'STT_SWITCH_RESET',
]);

export function classifySttError(err, fallbackCode = 'STT_DECODE_FAILED') {
  const rawCode = String(err?.code || '').trim();
  const rawName = String(err?.name || '').trim();
  const message = String(err?.message || err || 'Local speech recognition failed').trim();

  if (rawName === 'AbortError' || rawCode === 'ABORT_ERR') {
    return { code: 'ABORT_ERR', error: message || 'Local speech recognition aborted' };
  }
  if (KNOWN_STT_ERROR_CODES.has(rawCode)) {
    return { code: rawCode, error: message };
  }
  if (/MODEL_BUDGET_EXCEEDED|exceeds.*budget/i.test(message)) {
    return { code: 'MODEL_BUDGET_EXCEEDED', error: message };
  }
  if (/MODEL_CHECKSUM_MISMATCH|checksum|sha256/i.test(message)) {
    return { code: 'MODEL_CHECKSUM_MISMATCH', error: message };
  }
  if (/\b404\b|not found|unknown model/i.test(message)) {
    return { code: 'MODEL_NOT_FOUND', error: message };
  }
  if (/timed?\s*out|timeout/i.test(message)) {
    return { code: 'STT_CHUNK_TIMEOUT', error: message };
  }
  if (/failed to fetch|network|ECONNREFUSED|unreachable|fetch failed|manifest\.json/i.test(message)) {
    return { code: 'SERVER_UNREACHABLE', error: message };
  }
  return { code: fallbackCode, error: message || 'Local speech recognition failed' };
}

function isPermissionError(err) {
  const name = String(err?.name || '');
  const msg = String(err?.message || '');
  return (
    name === 'NotAllowedError' ||
    name === 'PermissionDeniedError' ||
    name === 'SecurityError' ||
    /permission|not allowed|dismissed/i.test(msg)
  );
}

export class ExtensionMicEngine {
  constructor(emitEvent, sttBridge = null) {
    this.emitEvent = typeof emitEvent === 'function' ? emitEvent : () => {};
    this._transcribePcmFn =
      typeof sttBridge?.transcribePcm === 'function'
        ? sttBridge.transcribePcm
        : async () => {
            throw new Error('ExtensionMicEngine requires sttBridge.transcribePcm worker callback');
          };
    this._getSttRuntimeInfoFn =
      typeof sttBridge?.getRuntimeInfo === 'function'
        ? sttBridge.getRuntimeInfo
        : () => ({
            sttReady: false,
            modelId: this.modelId || DEFAULT_MODEL_ID,
            engine: `${String(this.modelId || DEFAULT_MODEL_ID).split('/').pop()}-wasm`,
            sttThreads: 1,
            runtimeBackend: 'wasm',
            crossOriginIsolated: Boolean(globalThis.crossOriginIsolated),
          });
    this._onTranscribeTimeoutFn =
      typeof sttBridge?.onTranscribeTimeout === 'function'
        ? sttBridge.onTranscribeTimeout
        : null;
    this._streamStartFn =
      typeof sttBridge?.streamStart === 'function' ? sttBridge.streamStart : null;
    this._streamFeedPcmFn =
      typeof sttBridge?.streamFeedPcm === 'function' ? sttBridge.streamFeedPcm : null;
    this._streamFlushFn =
      typeof sttBridge?.streamFlush === 'function' ? sttBridge.streamFlush : null;
    this._streamResetFn =
      typeof sttBridge?.streamReset === 'function' ? sttBridge.streamReset : null;
    this._getStreamRuntimeInfoFn =
      typeof sttBridge?.getStreamRuntimeInfo === 'function'
        ? sttBridge.getStreamRuntimeInfo
        : () => ({ streamReady: false, modelId: DEFAULT_STREAMING_MODEL_ID, engine: '' });
    this._polishWithLlmFn =
      typeof sttBridge?.polishWithLlm === 'function' ? sttBridge.polishWithLlm : null;
    this._deviceMemoryOverrideGB =
      sttBridge?.deviceMemoryGB !== undefined ? Number(sttBridge.deviceMemoryGB) : null;
    this._chunkTimeoutWasmMs =
      Number(sttBridge?.chunkTimeoutWasmMs) > 0
        ? Number(sttBridge.chunkTimeoutWasmMs)
        : DEFAULT_CHUNK_TIMEOUT_WASM_MS;
    this._chunkTimeoutWebGpuMs =
      Number(sttBridge?.chunkTimeoutWebGpuMs) > 0
        ? Number(sttBridge.chunkTimeoutWebGpuMs)
        : DEFAULT_CHUNK_TIMEOUT_WEBGPU_MS;
    this._emittedSttReadyForSession = false;
    this._lastSttError = null;
    this._hadSuccessfulChunk = false;
    this._needsWhisperContextReset = true;

    this.sessionId = null;
    this.mode = null; // 'voice-typing' | 'dictation-panel' | 'smart-fill'
    this.backendUrl = 'http://127.0.0.1:8787';
    this.modelId = DEFAULT_MODEL_ID;
    this.variantKey = null;
    this.budgetMB = undefined;
    this.pinnedModelIds = [];
    this.initialPrompt = '';
    this.formularyPromptTerms = [];
    this.micProfile = 'standard';
    this.noiseSuppression = true;
    this.clinicalLlmEnabled = false;
    this.clinicalLlmModelId = null;
    this.liveTypingStyle = 'glass-preview';
    this.startedAt = 0;

    // True word-by-word streaming state (Moonshine Streaming / Sherpa-ONNX Zipformer2 + optional background polish)
    this.streamingEnabled = false;
    this.polishOnPause = false;
    this.streamModelId = DEFAULT_STREAMING_MODEL_ID;
    this.streamHotwords = [];
    this._streamFallbackActive = false;
    this._streamReady = false;
    this._streamUtteranceSeq = 0;
    this._activeStreamUttId = 0;
    this._activeStreamPcmChunks = [];
    this._activeStreamTotalSamples = 0;
    this._activeStreamSpeechSamples = 0;
    this._activeStreamSilenceSamples = 0;
    this._activeStreamPendingSend = [];
    this._activeStreamPendingSamples = 0;
    this._activeStreamLastText = '';
    this._streamChain = Promise.resolve();
    this._polishQueue = [];
    this._polishBusy = false;
    this._polishInFlightPromise = null;

    // 150 ms acoustic seam overlap & deterministic word-boundary deduplication state
    this._lastStreamOverlapTail = null;
    this._lastStreamFlushAt = 0;
    this._lastCommittedStreamText = '';
    this._lastPolishedStreamText = '';
    this._utteranceHasSeamOverlap = new Map();

    // Worker Memory Governor (low-RAM <= 4 GB & slow commit > 2.5x real-time protection)
    this._memoryGovernor = {
      lowRam: false,
      degraded: false,
      reason: null,
      slowCommitStreak: 0,
      lastRtf: 0,
      deviceMemoryGB: null,
    };

    this.mediaStream = null;
    this.audioContext = null;
    this.sourceNode = null;
    this.workletNode = null;
    this.fallbackNode = null;
    this.silentGainNode = null;
    this.captureMode = null;
    this.micGeneration = 0;
    this.lastLevelSentAt = 0;
    this.lastHealthSentAt = 0;

    this.hpf = null;
    this.hpfSampleRate = 0;
    this.audioConditioner =
      sttBridge?.audioConditioner ||
      new AudioConditioner({
        sampleRate: 16000,
        noiseSuppression: this.noiseSuppression,
      });
    this.sileroVad =
      sttBridge?.vadProcessor ||
      new SileroVadProcessor({
        startThreshold: 0.42,
        endThreshold: 0.28,
        preRollMs: 500,
        overlapMs: SEAM_OVERLAP_MS,
        hangoverMs: 900,
        sampleRate: 16000,
      });
    this._wasVadSpeech = false;

    this.session = new VoiceSessionController((evt) => {
      this.emitEvent({
        kind: 'state_change',
        sessionId: this.sessionId,
        mode: this.mode,
        state: evt.state,
        command: evt.command,
      });
    });

    this.audioTimeline = new RecordedAudioTimeline();
    this.progressiveTracker = new ProgressiveTranscriptionTracker(this.audioTimeline);
    this.commandSegmenter = new OfflineCommandSegmenter({
      sampleRate: 16000,
      preRollMs: 320,
      silenceHangoverMs: 520,
      minUtteranceMs: 200,
      maxShortCommandMs: 3600,
      tailWindowMs: 2600,
    });

    this._lastStreamOverlapTail = null;
    this._lastStreamFlushAt = 0;
    this._lastCommittedStreamText = '';
    this._lastPolishedStreamText = '';
    this._utteranceHasSeamOverlap.clear();
    if (this.audioConditioner) this.audioConditioner.reset();
    this.handsFreeEnabled = false;
    this.vadChain = Promise.resolve();
    this.spotterQueue = [];
    this.progressiveQueue = [];
    this.sttWorkerBusy = false;
    this.workerEpoch = 0;
    this.spottedCommands = [];
    this.spottedCommandsTotal = 0;
    this.stoppingPromise = null;
    this._lastProgressiveTextBySegment = new Map();
    this._postRestartCarriedText = '';
  }

  _hasStreamBridge() {
    return Boolean(this._streamFeedPcmFn && this._streamFlushFn && this._streamStartFn);
  }

  _isStreamingModeActive() {
    return Boolean(
      this.streamingEnabled &&
        !this._streamFallbackActive &&
        this._hasStreamBridge() &&
        this.mode !== 'smart-fill'
    );
  }

  notifyStreamReady(streamInfo = {}) {
    this._streamReady = true;
    this._streamFallbackActive = false;
    if (streamInfo?.modelId) {
      this.streamModelId = streamInfo.modelId;
    }
    this._syncVadHangover();
    if (this.sessionId && !this._emittedSttReadyForSession) {
      const rt = this._getSttRuntimeInfoFn() || {};
      const hasWhisperLoaded = Boolean(rt.sttReady && rt.modelId && !String(rt.modelId).includes('zipformer'));
      this.emitSttReady({
        sessionId: this.sessionId,
        modelId: hasWhisperLoaded ? rt.modelId : streamInfo?.modelId || this.streamModelId,
        runtimeBackend: hasWhisperLoaded ? rt.runtimeBackend || 'wasm' : 'wasm',
        sttThreads: hasWhisperLoaded ? Number(rt.sttThreads || 1) : 1,
        streaming: true,
        streamReady: true,
        streamModelId: streamInfo?.modelId || this.streamModelId,
        whisperReady: hasWhisperLoaded,
      });
    }
  }

  updateStreamHotwords(hotwords = []) {
    this.streamHotwords = Array.isArray(hotwords) ? [...hotwords] : [];
  }

  setConfig({
    noiseSuppression,
    clinicalLlmEnabled,
    clinicalLlmModelId,
    liveTypingStyle,
    formularyPromptTerms,
  } = {}) {
    if (noiseSuppression !== undefined) {
      this.noiseSuppression = Boolean(noiseSuppression);
      if (this.audioConditioner && typeof this.audioConditioner.setNoiseSuppression === 'function') {
        this.audioConditioner.setNoiseSuppression(this.noiseSuppression);
      }
    }
    if (clinicalLlmEnabled !== undefined) {
      this.clinicalLlmEnabled = Boolean(clinicalLlmEnabled) && !this._memoryGovernor.degraded;
    }
    if (clinicalLlmModelId !== undefined) {
      this.clinicalLlmModelId = clinicalLlmModelId ? String(clinicalLlmModelId) : null;
    }
    if (liveTypingStyle !== undefined) {
      this.liveTypingStyle = liveTypingStyle === 'direct-in-field' ? 'direct-in-field' : 'glass-preview';
    }
    if (Array.isArray(formularyPromptTerms)) {
      this.formularyPromptTerms = formularyPromptTerms
        .map((t) => String(t || '').trim())
        .filter(Boolean)
        .slice(0, 40);
    }
    return {
      ok: true,
      noiseSuppression: this.noiseSuppression,
      clinicalLlmEnabled: this.clinicalLlmEnabled,
      clinicalLlmModelId: this.clinicalLlmModelId,
      liveTypingStyle: this.liveTypingStyle,
      formularyPromptTermsCount: this.formularyPromptTerms.length,
    };
  }

  _evaluateMemoryGovernorOnStart() {
    const rawMem =
      this._deviceMemoryOverrideGB !== null && Number.isFinite(this._deviceMemoryOverrideGB)
        ? this._deviceMemoryOverrideGB
        : Number(globalThis.navigator?.deviceMemory);
    const deviceMemoryGB = Number.isFinite(rawMem) && rawMem > 0 ? rawMem : null;
    const runtimeBackend = this._getRuntimeBackend();
    const isLowRamCpu = deviceMemoryGB !== null && deviceMemoryGB <= 4 && runtimeBackend !== 'webgpu';

    this._memoryGovernor = {
      lowRam: isLowRamCpu,
      degraded: isLowRamCpu,
      reason: isLowRamCpu ? 'low-ram-single-model' : null,
      slowCommitStreak: 0,
      lastRtf: 0,
      deviceMemoryGB,
    };

    if (isLowRamCpu) {
      // Avoid dual-model OOM on <= 4 GB OPD PCs by keeping single-model execution only
      this.polishOnPause = false;
      this.clinicalLlmEnabled = false;
    }
  }

  _observeCommitRtf(latencyMs, durationSec) {
    const durMs = Number(durationSec) * 1000;
    const lat = Number(latencyMs);
    if (!Number.isFinite(durMs) || durMs < 800 || !Number.isFinite(lat) || lat <= 0) return;
    const rtf = lat / durMs;
    this._memoryGovernor.lastRtf = +rtf.toFixed(2);
    if (rtf > MEMORY_GOVERNOR_SLOW_RTF_THRESHOLD) {
      this._memoryGovernor.slowCommitStreak += 1;
      if (this._memoryGovernor.slowCommitStreak >= MEMORY_GOVERNOR_SLOW_STREAK_LIMIT) {
        this._memoryGovernor.degraded = true;
        this._memoryGovernor.reason = 'slow-commit-rtf';
        this.polishOnPause = false;
        this.clinicalLlmEnabled = false;
        this._polishQueue = [];
      }
    } else {
      this._memoryGovernor.slowCommitStreak = 0;
    }
  }

  async _maybeRunClinicalLlmPolish(text) {
    const clean = String(text || '').trim();
    if (
      !clean ||
      !this.clinicalLlmEnabled ||
      this._memoryGovernor.degraded ||
      !this._polishWithLlmFn ||
      this._getRuntimeBackend() !== 'webgpu'
    ) {
      return { text: clean, llmPolished: false, llmRejectedReason: null, attempted: false };
    }

    let timer = null;
    let timedOut = false;
    const rawPromise = Promise.resolve().then(() =>
      this._polishWithLlmFn({
        text: clean,
        backendUrl: this.backendUrl,
        modelId: this.clinicalLlmModelId,
        budgetMB: this.budgetMB,
        pinnedModelIds: this.pinnedModelIds,
        formularyHints: this.formularyPromptTerms,
        timeoutMs: CLINICAL_LLM_TIMEOUT_MS,
      })
    );
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        const err = new Error('Clinical Mini-LLM timed out');
        err.code = 'LLM_TIMEOUT';
        reject(err);
      }, CLINICAL_LLM_TIMEOUT_MS);
      if (typeof timer.unref === 'function') timer.unref();
    });

    try {
      const res = await Promise.race([rawPromise, timeoutPromise]);
      const candidate = String(res?.text || '').trim();
      if (!candidate || res?.llmPolished === false) {
        return {
          text: clean,
          llmPolished: false,
          llmRejectedReason: res?.llmRejectedReason ?? null,
          attempted: true,
        };
      }
      // Defense-in-depth deterministic clinical safety guard before emitting to EMR
      const guard = validateClinicalLlmRewrite(clean, candidate);
      if (!guard.accepted) {
        return {
          text: clean,
          llmPolished: false,
          llmRejectedReason: guard.reason || 'GUARD_REJECTED',
          attempted: true,
        };
      }
      return {
        text: guard.text,
        llmPolished: guard.text !== clean,
        llmRejectedReason: null,
        attempted: true,
      };
    } catch (err) {
      if (timedOut) rawPromise.catch(() => {});
      return {
        text: clean,
        llmPolished: false,
        llmRejectedReason: timedOut ? 'LLM_TIMEOUT' : err?.code || 'LLM_FAILED',
        attempted: true,
      };
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    }
  }

  notifyStreamFallback() {
    if (this._streamFallbackActive) return;
    this._streamFallbackActive = true;
    this._streamReady = false;
    this._resetActiveStreamUtterance();
    this._syncVadHangover();
  }

  _resetActiveStreamUtterance() {
    this._activeStreamUttId = 0;
    this._activeStreamPcmChunks = [];
    this._activeStreamTotalSamples = 0;
    this._activeStreamSpeechSamples = 0;
    this._activeStreamSilenceSamples = 0;
    this._activeStreamPendingSend = [];
    this._activeStreamPendingSamples = 0;
    this._activeStreamLastText = '';
  }

  _getRuntimeBackend() {
    const info = this._getSttRuntimeInfoFn();
    return info?.runtimeBackend === 'webgpu' ? 'webgpu' : 'wasm';
  }

  _syncVadHangover(runtimeBackend = this._getRuntimeBackend()) {
    const hangoverMs = this._isStreamingModeActive()
      ? 360
      : runtimeBackend === 'webgpu'
        ? 420
        : 520;
    this.sileroVad.setHangoverMs(hangoverMs);
    return hangoverMs;
  }

  _getSettleTimeoutMs(runtimeBackend = this._getRuntimeBackend()) {
    return runtimeBackend === 'webgpu' ? 8000 : 20000;
  }

  _getChunkTimeoutMs(runtimeBackend = this._getRuntimeBackend()) {
    return runtimeBackend === 'webgpu' ? this._chunkTimeoutWebGpuMs : this._chunkTimeoutWasmMs;
  }

  emitSttLoading({
    sessionId = this.sessionId,
    modelId = this.modelId,
    pct = 0,
    phase = 'loading',
  } = {}) {
    if (!sessionId) return;
    const clampedPct = Number.isFinite(Number(pct))
      ? Math.max(0, Math.min(100, Math.round(Number(pct))))
      : 0;
    this.emitEvent({
      kind: 'stt_loading',
      sessionId,
      modelId: modelId || this.modelId || DEFAULT_MODEL_ID,
      pct: clampedPct,
      phase: String(phase || 'loading'),
    });
  }

  emitSttReady({
    sessionId = this.sessionId,
    modelId = this.modelId,
    runtimeBackend,
    sttThreads,
    degradedFromWebGpu,
    degradedReason,
    streaming,
    streamReady,
    streamModelId,
    whisperReady,
  } = {}) {
    if (!sessionId) return;
    const rt = this._getSttRuntimeInfoFn() || {};
    const stRt = this._getStreamRuntimeInfoFn() || {};
    this._emittedSttReadyForSession = true;
    this._lastSttError = null;
    const isStreamActive =
      streaming !== undefined
        ? Boolean(streaming)
        : Boolean(this._isStreamingModeActive() && (this._streamReady || stRt.streamReady));
    const isStreamReady =
      streamReady !== undefined ? Boolean(streamReady) : Boolean(this._streamReady || stRt.streamReady);
    const hasWhisperReady =
      whisperReady !== undefined
        ? Boolean(whisperReady)
        : Boolean(rt.sttReady && !String(rt.modelId || '').includes('zipformer'));
    this.emitEvent({
      kind: 'stt_ready',
      sessionId,
      modelId: modelId || rt.modelId || this.modelId || DEFAULT_MODEL_ID,
      runtimeBackend: runtimeBackend || rt.runtimeBackend || 'wasm',
      sttThreads: Number(sttThreads ?? rt.sttThreads ?? 1) || 1,
      degradedFromWebGpu: Boolean(degradedFromWebGpu ?? rt.degradedFromWebGpu),
      degradedReason: degradedReason !== undefined ? degradedReason : (rt.degradedReason ?? null),
      streaming: isStreamActive,
      streamReady: isStreamReady,
      whisperReady: hasWhisperReady,
      ...(streamModelId || stRt.modelId ? { streamModelId: streamModelId || stRt.modelId } : {}),
      polishOnPause: Boolean(this.polishOnPause),
    });
  }

  emitSttError({
    sessionId = this.sessionId,
    code = 'STT_DECODE_FAILED',
    error = 'Local speech recognition failed',
    modelId = this.modelId,
  } = {}) {
    const cleanCode = String(code || 'STT_DECODE_FAILED');
    const cleanError = String(error || 'Local speech recognition failed');
    const cleanModelId = modelId || this.modelId || DEFAULT_MODEL_ID;
    this._lastSttError = { code: cleanCode, error: cleanError, modelId: cleanModelId };
    if (!sessionId) return;
    this.emitEvent({
      kind: 'stt_error',
      sessionId,
      code: cleanCode,
      error: cleanError,
      modelId: cleanModelId,
    });
  }

  emitChunkTranscribing({ sessionId = this.sessionId, active = false } = {}) {
    if (!sessionId) return;
    this.emitEvent({
      kind: 'chunk_transcribing',
      sessionId,
      active: Boolean(active),
    });
  }

  async _transcribeChunkWithTimeout(
    pcm,
    transcribeOpts,
    { sessionId = this.sessionId, emitIndicator = true } = {}
  ) {
    const runtimeBackend = this._getRuntimeBackend();
    const timeoutMs = this._getChunkTimeoutMs(runtimeBackend);
    if (emitIndicator) {
      this.emitChunkTranscribing({ sessionId, active: true });
    }

    let timer = null;
    let timedOut = false;
    let rawPromise;
    try {
      rawPromise = Promise.resolve(this._transcribePcmFn(pcm, this.backendUrl, transcribeOpts));
    } catch (syncErr) {
      rawPromise = Promise.reject(syncErr);
    }

    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        const err = new Error(
          `Local speech decode timed out after ${Math.round(timeoutMs / 1000)}s (${runtimeBackend.toUpperCase()}). Resetting speech engine.`
        );
        err.code = 'STT_CHUNK_TIMEOUT';
        err.timeoutMs = timeoutMs;
        err.runtimeBackend = runtimeBackend;
        reject(err);
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
    });

    try {
      const sttRes = await Promise.race([rawPromise, timeoutPromise]);
      if (sttRes?.runtimeBackend) {
        this._syncVadHangover(sttRes.runtimeBackend);
      }
      this._hadSuccessfulChunk = true;
      this._lastSttError = null;
      if (!this._emittedSttReadyForSession) {
        this.emitSttReady({
          sessionId,
          modelId: sttRes?.modelId || this.modelId,
          runtimeBackend: sttRes?.runtimeBackend || this._getRuntimeBackend(),
          sttThreads: sttRes?.sttThreads ?? this._getSttRuntimeInfoFn()?.sttThreads ?? 1,
          degradedFromWebGpu: Boolean(sttRes?.degradedFromWebGpu),
          degradedReason: sttRes?.degradedReason ?? null,
        });
      }
      return sttRes;
    } catch (err) {
      if (timedOut) {
        // Prevent unhandled rejection when the hung underlying STT promise later aborts/rejects
        rawPromise.catch(() => {});
        if (this._onTranscribeTimeoutFn) {
          await Promise.resolve(
            this._onTranscribeTimeoutFn({
              sessionId,
              modelId: this.modelId,
              runtimeBackend,
              timeoutMs,
            })
          ).catch(() => {});
        }
      }
      throw err;
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (emitIndicator) {
        this.emitChunkTranscribing({ sessionId, active: false });
      }
    }
  }

  _buildSttTranscribeOpts(extra = {}) {
    let resetContext = extra.resetContext;
    if (resetContext === undefined && this._needsWhisperContextReset) {
      resetContext = true;
      this._needsWhisperContextReset = false;
    }
    return {
      modelId: this.modelId,
      variantKey: this.variantKey,
      ...(this.budgetMB !== undefined ? { budgetMB: this.budgetMB } : {}),
      ...(Array.isArray(this.pinnedModelIds) && this.pinnedModelIds.length > 0
        ? { pinnedModelIds: this.pinnedModelIds }
        : {}),
      ...(Array.isArray(this.formularyPromptTerms) && this.formularyPromptTerms.length > 0
        ? { formularyPromptTerms: this.formularyPromptTerms }
        : {}),
      ...extra,
      ...(resetContext ? { resetContext: true } : {}),
    };
  }

  _configureTrackerForMode(mode) {
    this.audioTimeline.reset();
    this._lastProgressiveTextBySegment.clear();
    if (mode === 'smart-fill') {
      this.progressiveTracker = new ProgressiveTranscriptionTracker(this.audioTimeline, {
        sampleRate: 16000,
        minSegmentMs: 2500,
        minSpeechMs: 450,
        silenceSplitMs: 300,
        commandFlushSilenceMs: 350,
        minCommandSpeechMs: 180,
        maxSegmentMs: 16000,
        hardMaxMs: 20000,
        splitOverlapMs: 150,
        preRollMs: 320,
        compactGuardMs: 15000,
      });
    } else {
      // Responsive pause-triggered streaming fallback (5.5s soft / 7.5s hard max & 180ms forced-split overlap)
      this.progressiveTracker = new ProgressiveTranscriptionTracker(this.audioTimeline, {
        sampleRate: 16000,
        minSegmentMs: 650,
        minSpeechMs: 240,
        silenceSplitMs: 180,
        maxSegmentMs: 5500,
        hardMaxMs: 7500,
        splitOverlapMs: 180,
        preRollMs: 320,
        compactGuardMs: 3000,
      });
    }
  }

  async _loadWorklet(audioContext) {
    const workletUrl =
      typeof location !== 'undefined' &&
      /^(?:chrome-extension|moz-extension|safari-web-extension):$/i.test(location.protocol)
        ? `${location.origin}/content/pcmWorkletProcessor.js`
        : extApi?.runtime?.getURL
          ? extApi.runtime.getURL('content/pcmWorkletProcessor.js')
          : '../content/pcmWorkletProcessor.js';

    await audioContext.audioWorklet.addModule(workletUrl);
  }

  async _openMicStream() {
    if (this.mediaStream && this.audioContext) {
      if (this.audioContext.state === 'suspended') {
        await this.audioContext.resume().catch(() => {});
      }
      return { ok: true, captureMode: this.captureMode };
    }

    if (!navigator.mediaDevices?.getUserMedia) {
      return { ok: false, code: 'MIC_UNAVAILABLE', error: 'Microphone API unavailable in this browser context' };
    }

    const gen = ++this.micGeneration;
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: getMicConstraints(this.micProfile),
      });
    } catch (err) {
      if (isPermissionError(err)) {
        return {
          ok: false,
          code: 'MIC_PERMISSION_REQUIRED',
          error: 'Microphone permission is required for OOSAI-Lite. Please allow access once.',
        };
      }
      return { ok: false, code: 'MIC_ERROR', error: err?.message || 'Unable to access microphone' };
    }

    if (gen !== this.micGeneration) {
      try { stream.getTracks().forEach((t) => t.stop()); } catch {}
      return { ok: false, code: 'CANCELLED', error: 'Microphone start cancelled' };
    }

    try {
      this.mediaStream = stream;
      const AudioCtx = globalThis.AudioContext || globalThis.webkitAudioContext;
      this.audioContext = new AudioCtx();
      if (this.audioContext.state === 'suspended') {
        await this.audioContext.resume().catch(() => {});
      }

      this.sourceNode = this.audioContext.createMediaStreamSource(this.mediaStream);
      this.silentGainNode = this.audioContext.createGain();
      this.silentGainNode.gain.value = 0;

      let workletReady = false;
      if (this.audioContext.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
        try {
          await this._loadWorklet(this.audioContext);
          this.workletNode = new AudioWorkletNode(this.audioContext, 'oosai-pcm-processor', {
            numberOfInputs: 1,
            numberOfOutputs: 1,
            channelCount: 1,
            processorOptions: { frameMs: 40 },
          });
          this.workletNode.port.onmessage = (event) => {
            if (event.data?.type === 'pcm' && event.data.samples) {
              this._onIncomingPcm(event.data.samples, event.data.sampleRate || this.audioContext?.sampleRate || 48000);
            }
          };
          this.sourceNode.connect(this.workletNode);
          this.workletNode.connect(this.silentGainNode);
          this.silentGainNode.connect(this.audioContext.destination);
          this.captureMode = 'audio-worklet';
          workletReady = true;
        } catch (err) {
          try { this.workletNode?.disconnect(); } catch {}
          this.workletNode = null;
          console.warn('[OOSAI-Lite offscreen] AudioWorkletNode fallback:', err?.message || err);
        }
      }

      if (!workletReady) {
        this.fallbackNode = this.audioContext.createScriptProcessor(4096, 1, 1);
        this.fallbackNode.onaudioprocess = (ev) => {
          const input = ev.inputBuffer.getChannelData(0);
          const copy = new Float32Array(input.length);
          copy.set(input);
          this._onIncomingPcm(copy, this.audioContext?.sampleRate || 48000);
        };
        this.sourceNode.connect(this.fallbackNode);
        this.fallbackNode.connect(this.silentGainNode);
        this.silentGainNode.connect(this.audioContext.destination);
        this.captureMode = 'script-processor-fallback';
      }

      return { ok: true, captureMode: this.captureMode };
    } catch (err) {
      this._closeMicStream();
      return { ok: false, code: 'AUDIO_INIT_ERROR', error: err?.message || String(err) };
    }
  }

  _closeMicStream() {
    this.micGeneration++;
    if (this.workletNode) {
      try {
        this.workletNode.port.postMessage({ type: 'stop' });
        this.workletNode.port.onmessage = null;
        this.workletNode.disconnect();
      } catch {}
    }
    if (this.fallbackNode) {
      try {
        this.fallbackNode.onaudioprocess = null;
        this.fallbackNode.disconnect();
      } catch {}
    }
    try { this.sourceNode?.disconnect(); } catch {}
    try { this.silentGainNode?.disconnect(); } catch {}
    try { this.mediaStream?.getTracks()?.forEach((t) => t.stop()); } catch {}
    try { this.audioContext?.close(); } catch {}

    this.workletNode = null;
    this.fallbackNode = null;
    this.sourceNode = null;
    this.silentGainNode = null;
    this.mediaStream = null;
    this.audioContext = null;
    this.captureMode = null;
    this.hpf = null;
    this.hpfSampleRate = 0;
  }

  async start({
    sessionId,
    mode = 'voice-typing',
    backendUrl = 'http://127.0.0.1:8787',
    modelId = DEFAULT_MODEL_ID,
    variantKey = null,
    budgetMB,
    pinnedModelIds = [],
    initialPrompt = '',
    formularyPromptTerms = [],
    handsFree = false,
    micProfile = 'standard',
    noiseSuppression = true,
    clinicalLlmEnabled = false,
    clinicalLlmModelId = null,
    liveTypingStyle = 'glass-preview',
    streamingEnabled = false,
    polishOnPause = false,
    streamModelId = DEFAULT_STREAMING_MODEL_ID,
    hotwords = [],
  }) {
    const nextMicProfile = micProfile === 'headset' ? 'headset' : 'standard';

    // Cleanly stop any prior session first
    if (this.mediaStream && (!handsFree || this.mode !== mode || this.micProfile !== nextMicProfile)) {
      await this.abort();
    }

    this.sessionId = sessionId || `sess-${Date.now()}`;
    this.mode = mode;
    this.backendUrl = backendUrl || 'http://127.0.0.1:8787';
    this.modelId = modelId || DEFAULT_MODEL_ID;
    this.variantKey = variantKey ? String(variantKey) : null;
    this.budgetMB =
      budgetMB !== undefined && budgetMB !== null && Number.isFinite(Number(budgetMB))
        ? Number(budgetMB)
        : undefined;
    this.streamingEnabled = Boolean(streamingEnabled && mode !== 'smart-fill' && this._hasStreamBridge());
    this.polishOnPause = Boolean(this.streamingEnabled && polishOnPause);
    this.streamModelId = streamModelId || DEFAULT_STREAMING_MODEL_ID;
    this.streamHotwords = Array.isArray(hotwords) ? [...hotwords] : [];
    this.noiseSuppression = noiseSuppression !== false;
    this.clinicalLlmEnabled = Boolean(clinicalLlmEnabled);
    this.clinicalLlmModelId = clinicalLlmModelId ? String(clinicalLlmModelId) : null;
    this.liveTypingStyle = liveTypingStyle === 'direct-in-field' ? 'direct-in-field' : 'glass-preview';
    this.formularyPromptTerms = Array.isArray(formularyPromptTerms)
      ? formularyPromptTerms.map((t) => String(t || '').trim()).filter(Boolean).slice(0, 40)
      : [];
    this._streamFallbackActive = false;
    this._streamReady = Boolean(this._getStreamRuntimeInfoFn()?.streamReady);
    this._resetActiveStreamUtterance();
    this._polishQueue = [];
    this._lastStreamOverlapTail = null;
    this._lastStreamFlushAt = 0;
    this._lastCommittedStreamText = '';
    this._lastPolishedStreamText = '';
    this._utteranceHasSeamOverlap.clear();
    this.lastHealthSentAt = 0;

    // Evaluate Worker Memory Governor (low-RAM <= 4 GB protection)
    this._evaluateMemoryGovernorOnStart();

    this.pinnedModelIds = Array.from(
      new Set(
        [
          this.modelId,
          ...(this.streamingEnabled ? [this.streamModelId] : []),
          'onnx-community/silero-vad',
          ...(Array.isArray(pinnedModelIds) ? pinnedModelIds : []),
        ].filter(Boolean)
      )
    );
    this.initialPrompt = String(initialPrompt || '');
    this.handsFreeEnabled = Boolean(handsFree);
    this.micProfile = nextMicProfile;
    this.workerEpoch++;
    this.spotterQueue = [];
    this.progressiveQueue = [];
    this._lastProgressiveTextBySegment.clear();
    this._postRestartCarriedText = '';
    this._wasVadSpeech = false;
    this._emittedSttReadyForSession = false;
    this._lastSttError = null;
    this._hadSuccessfulChunk = false;
    this._needsWhisperContextReset = true;
    if (this.hpf) this.hpf.reset();
    if (this.audioConditioner) {
      this.audioConditioner.setNoiseSuppression(this.noiseSuppression);
      this.audioConditioner.reset();
    }
    this.commandSegmenter.reset();
    this._configureTrackerForMode(mode);
    this.session.reset();

    const vadStart = this.micProfile === 'headset' ? 0.38 : 0.42;
    const vadEnd = this.micProfile === 'headset' ? 0.25 : 0.28;
    this.sileroVad.setThresholds(vadStart, vadEnd);
    this._syncVadHangover();
    this.sileroVad.reset();

    if (mode === 'smart-fill') {
      this.spottedCommands = [];
      this.spottedCommandsTotal = 0;
    }

    const [micRes] = await Promise.all([
      this._openMicStream(),
      this.sileroVad
        .init(this.backendUrl, {
          force: !this.sileroVad.session && Boolean(this.backendUrl),
          cacheOptions: {
            ...(this.budgetMB !== undefined ? { budgetMB: this.budgetMB } : {}),
            pinnedModelIds: this.pinnedModelIds,
          },
        })
        .catch(() => null),
    ]);
    if (!micRes.ok) {
      this.sessionId = null;
      this.mode = null;
      this._lastStreamOverlapTail = null;
    this._lastStreamFlushAt = 0;
    this._lastCommittedStreamText = '';
    this._lastPolishedStreamText = '';
    this._utteranceHasSeamOverlap.clear();
    if (this.audioConditioner) this.audioConditioner.reset();
    this.handsFreeEnabled = false;
      return micRes;
    }

    if (!handsFree) {
      this.startedAt = Date.now();
      this.session.dispatch(VoiceCommand.START);
    }

    const stRt = this._getStreamRuntimeInfoFn() || {};
    return {
      ok: true,
      sessionId: this.sessionId,
      mode: this.mode,
      state: this.session.state,
      captureMode: micRes.captureMode,
      handsFreeEnabled: this.handsFreeEnabled,
      micProfile: this.micProfile,
      vadEngine: this.sileroVad.engine,
      vadHangoverMs: this.sileroVad.hangoverMs,
      streamingEnabled: this.streamingEnabled,
      streamReady: Boolean(stRt.streamReady),
      streamModelId: this.streamingEnabled ? this.streamModelId : null,
      polishOnPause: this.polishOnPause,
      ...this._getSttRuntimeInfoFn(),
    };
  }

  pause() {
    if (!this.sessionId) return { ok: false, error: 'No active dictation session' };
    const tr = this.session.dispatch(VoiceCommand.PAUSE);
    this.commandSegmenter.reset();
    this.sileroVad.reset();
    this._wasVadSpeech = false;
    if (this._isStreamingModeActive() && this._activeStreamUttId > 0) {
      this._flushCurrentStreamUtterance(this.workerEpoch, this.sessionId, this.mode, { allowPolish: true });
    }
    return { ok: tr.accepted, state: this.session.state, reason: tr.reason };
  }

  resume() {
    if (!this.sessionId) return { ok: false, error: 'No active dictation session' };
    const tr = this.session.dispatch(VoiceCommand.RESUME);
    this.commandSegmenter.reset();
    this.sileroVad.reset();
    this._wasVadSpeech = false;
    return { ok: tr.accepted, state: this.session.state, reason: tr.reason };
  }

  restart() {
    if (!this.sessionId) return { ok: false, error: 'No active dictation session' };
    this.workerEpoch++;
    this.spotterQueue = [];
    this.progressiveQueue = [];
    this._polishQueue = [];
    this._resetActiveStreamUtterance();
    if (this._streamResetFn) {
      this._streamResetFn(0).catch(() => {});
    }
    this._lastProgressiveTextBySegment.clear();
    this._postRestartCarriedText = '';
    this._wasVadSpeech = false;
    this._emittedSttReadyForSession = false;
    this._lastSttError = null;
    this._hadSuccessfulChunk = false;
    this._needsWhisperContextReset = true;
    this._lastStreamOverlapTail = null;
    this._lastStreamFlushAt = 0;
    this._lastCommittedStreamText = '';
    this._lastPolishedStreamText = '';
    this._utteranceHasSeamOverlap.clear();
    if (this.hpf) this.hpf.reset();
    if (this.audioConditioner) this.audioConditioner.reset();
    this.commandSegmenter.reset();
    this.sileroVad.reset();
    this._configureTrackerForMode(this.mode);
    const tr = this.session.dispatch(VoiceCommand.RESTART);
    this.startedAt = Date.now();
    return { ok: tr.accepted, state: this.session.state, reason: tr.reason };
  }

  setMode(nextMode) {
    if (!this.sessionId) return { ok: false, error: 'No active dictation session' };
    const allowed = nextMode === 'dictation-panel' || nextMode === 'voice-typing';
    if (!allowed || this.mode === 'smart-fill') {
      return { ok: false, error: 'Live mode switch is supported only between voice-typing and dictation-panel' };
    }
    this.mode = nextMode;
    for (const job of this.progressiveQueue) {
      if (job && job.mode !== 'smart-fill') {
        job.mode = nextMode;
      }
    }
    if (this._isStreamingModeActive()) {
      // Cleanly cut over utterance tracking to the new target mode (Voice Typing <-> Dictation Panel)
      this._resetActiveStreamUtterance();
      if (this._streamResetFn) {
        this._streamResetFn(0).catch(() => {});
      }
    }
    return { ok: true, sessionId: this.sessionId, mode: this.mode, state: this.session.state };
  }

  async abort() {
    this.workerEpoch++;
    this.spotterQueue = [];
    this.progressiveQueue = [];
    this._polishQueue = [];
    this._resetActiveStreamUtterance();
    if (this._streamResetFn) {
      this._streamResetFn(0).catch(() => {});
    }
    this.streamingEnabled = false;
    this.polishOnPause = false;
    this._streamFallbackActive = false;
    this._lastProgressiveTextBySegment.clear();
    this._postRestartCarriedText = '';
    this._wasVadSpeech = false;
    this._emittedSttReadyForSession = false;
    this._lastSttError = null;
    this._hadSuccessfulChunk = false;
    this._needsWhisperContextReset = true;
    this._lastStreamOverlapTail = null;
    this._lastStreamFlushAt = 0;
    this._lastCommittedStreamText = '';
    this._lastPolishedStreamText = '';
    this._utteranceHasSeamOverlap.clear();
    if (this.audioConditioner) this.audioConditioner.reset();
    this.handsFreeEnabled = false;
    this.commandSegmenter.reset();
    this.sileroVad.reset();
    this._closeMicStream();
    this.audioTimeline.reset();
    this.progressiveTracker.reset();
    this.session.reset();
    this.sessionId = null;
    this.mode = null;
    this.variantKey = null;
    this.budgetMB = undefined;
    this.pinnedModelIds = [];
    return { ok: true };
  }

  async stop({ keepHandsFree = false, emitResultEvent = true } = {}) {
    if (this.stoppingPromise) return this.stoppingPromise;
    if (!this.sessionId) return { ok: true, alreadyStopped: true, tailChunks: [] };

    const activeSessionId = this.sessionId;
    const activeMode = this.mode;
    const epochAtStop = this.workerEpoch;
    const durationMs = this.startedAt ? Math.max(0, Date.now() - this.startedAt) : 0;

    const runStop = async () => {
      const canStop = this.session.canExecute(VoiceCommand.STOP);
      if (canStop) {
        this.session.dispatch(VoiceCommand.STOP);
      }

      if (!keepHandsFree) {
        this._lastStreamOverlapTail = null;
    this._lastStreamFlushAt = 0;
    this._lastCommittedStreamText = '';
    this._lastPolishedStreamText = '';
    this._utteranceHasSeamOverlap.clear();
    if (this.audioConditioner) this.audioConditioner.reset();
    this.handsFreeEnabled = false;
        this._closeMicStream();
      } else {
        this.commandSegmenter.reset();
        this.sileroVad.reset();
        this._wasVadSpeech = false;
      }

      this.spotterQueue = [];
      this.progressiveQueue = [];

      // Wait for pending VAD chain frames to flush
      await this.vadChain.catch(() => {});

      if (activeMode === 'smart-fill') {
        try {
          const result = await this._finalizeSmartFillSession(activeSessionId, epochAtStop, durationMs, {
            emitResultEvent,
          });
          return { ...result, smartFillResult: result };
        } finally {
          this.session.markProcessingComplete();
          if (!keepHandsFree) {
            this.sessionId = null;
            this.mode = null;
          }
        }
      }

      // Voice Typing / Dictation Panel — True Word-by-Word Streaming Path (Sherpa-ONNX Zipformer2)
      if (this._isStreamingModeActive()) {
        let tailLatencyMs = 0;
        let tailText = '';
        const tailChunks = [];
        const stRt = this._getStreamRuntimeInfoFn() || {};
        const sttMeta = {
          ...this._getSttRuntimeInfoFn(),
          modelId: stRt.modelId || this.streamModelId || this.modelId,
          engine: stRt.engine || 'sherpa-zipformer-wasm',
        };
        let tailError = null;

        try {
          if (this._activeStreamUttId > 0) {
            const flushedEvt = await this._flushCurrentStreamUtterance(
              epochAtStop,
              activeSessionId,
              activeMode,
              { allowPolish: false, emitImmediately: emitResultEvent, forceFinal: true }
            );
            if (flushedEvt?.rawText) {
              tailText = flushedEvt.rawText;
              tailLatencyMs += Number(flushedEvt.latencyMs || 0);
              tailChunks.push({
                ...flushedEvt,
                text: flushedEvt.rawText,
                isFinal: true,
              });
            }
          } else {
            await this._streamChain.catch(() => {});
          }

          // Bounded wait (up to 900 ms) ONLY if a background Whisper polish is nearly finished
          if (this._polishInFlightPromise) {
            await Promise.race([
              this._polishInFlightPromise.catch(() => {}),
              new Promise((r) => {
                const t = setTimeout(r, 900);
                if (typeof t.unref === 'function') t.unref();
              }),
            ]);
          }
        } catch (err) {
          tailError = classifySttError(err, 'STT_DECODE_FAILED');
          this.emitSttError({
            sessionId: activeSessionId,
            code: tailError.code,
            error: tailError.error,
            modelId: sttMeta.modelId,
          });
        } finally {
          this.workerEpoch++;
          this._polishQueue = [];
          this._resetActiveStreamUtterance();
          if (this._streamResetFn) {
            this._streamResetFn(0).catch(() => {});
          }
          this.audioTimeline.reset();
          this.progressiveTracker.reset();
          this._lastProgressiveTextBySegment.clear();
          this.session.markProcessingComplete();
          this.session.reset();
          this.sessionId = null;
          this.mode = null;
        }

        const terminalError =
          tailError || (!this._hadSuccessfulChunk && !tailText && this._lastSttError ? this._lastSttError : null);

        if (emitResultEvent) {
          this.emitEvent({
            kind: 'session_stopped',
            sessionId: activeSessionId,
            mode: activeMode,
            durationMs,
            tailLatencyMs,
            modelId: sttMeta.modelId,
            engine: sttMeta.engine,
            streaming: true,
            ...(terminalError ? { ok: false, code: terminalError.code, error: terminalError.error } : {}),
          });
        }

        if (terminalError) {
          return {
            ok: false,
            code: terminalError.code,
            error: terminalError.error,
            sessionId: activeSessionId,
            mode: activeMode,
            durationMs,
            tailText,
            tailChunks,
            tailLatencyMs,
            modelId: sttMeta.modelId,
            engine: sttMeta.engine,
            streaming: true,
          };
        }

        return {
          ok: true,
          sessionId: activeSessionId,
          mode: activeMode,
          durationMs,
          tailText,
          tailChunks,
          tailLatencyMs,
          modelId: sttMeta.modelId,
          engine: sttMeta.engine,
          streaming: true,
        };
      }

      // Voice Typing / Dictation Panel (Whisper Progressive Fallback): await in-flight progressive jobs
      await this.progressiveTracker.settleInFlight(this._getSettleTimeoutMs()).catch(() => {});

      const tailSegments = this.audioTimeline.exportSegmentsWithMeta();
      const { plan } = this.progressiveTracker.buildPostStopPlan(tailSegments);
      let tailLatencyMs = 0;
      let tailText = '';
      const tailChunks = [];
      let sttMeta = this._getSttRuntimeInfoFn();
      const trimThresh = 0.006;
      let tailError = null;

      try {
        for (const step of plan) {
          if (step.type !== 'transcribe_pcm' || !step.pcm || step.pcm.length < 1600) continue;
          const trimmed = trimSilence(step.pcm, trimThresh);
          if (trimmed.length < 1600) continue; // < 0.1s speech
          const normalizedUtterance = normalizeRmsToTarget(trimmed);
          const sttRes = await this._transcribeChunkWithTimeout(
            normalizedUtterance,
            this._buildSttTranscribeOpts({ initialPrompt: this.initialPrompt }),
            { sessionId: activeSessionId, emitIndicator: true }
          );
          tailLatencyMs += Number(sttRes?.latencyMs || 0);
          sttMeta = {
            ...sttMeta,
            modelId: sttRes?.modelId || sttMeta.modelId,
            engine: sttRes?.engine || sttMeta.engine,
          };
          let chunk = String(sttRes?.text || '').trim();
          if (chunk && step.hasOverlapPrefix && step.previousText) {
            chunk = deduplicateSplitOverlap(step.previousText, chunk);
          }
          if (chunk) {
            const llmRes = await this._maybeRunClinicalLlmPolish(chunk);
            const finalTailChunk = llmRes.text || chunk;
            tailText = tailText ? `${tailText} ${finalTailChunk}` : finalTailChunk;
            const chunkEvent = {
              kind: 'transcript_chunk',
              sessionId: activeSessionId,
              mode: activeMode,
              text: finalTailChunk,
              latencyMs: sttRes.latencyMs || 0,
              durationSec: sttRes.durationSec || 0,
              modelId: sttRes.modelId || this.modelId,
              engine: sttRes.engine || sttMeta.engine,
              usedPromptBias: Boolean(sttRes.usedPromptBias),
              ...(Array.isArray(sttRes.words) && sttRes.words.length > 0 ? { words: sttRes.words } : {}),
              ...(Array.isArray(sttRes.lowConfidenceWords) && sttRes.lowConfidenceWords.length > 0
                ? { lowConfidenceWords: sttRes.lowConfidenceWords }
                : {}),
              ...(llmRes.attempted
                ? { llmPolished: llmRes.llmPolished, llmRejectedReason: llmRes.llmRejectedReason }
                : {}),
              isFinal: true,
            };
            tailChunks.push(chunkEvent);
            // Only push via side-channel event when stop() wasn't initiated by caller awaiting the response
            if (emitResultEvent) {
              this.emitEvent(chunkEvent);
            }
          }
        }
      } catch (err) {
        tailError = classifySttError(err, 'STT_DECODE_FAILED');
        this.emitSttError({
          sessionId: activeSessionId,
          code: tailError.code,
          error: tailError.error,
          modelId: this.modelId,
        });
      } finally {
        this.audioTimeline.reset();
        this.progressiveTracker.reset();
        this._lastProgressiveTextBySegment.clear();
        this.session.markProcessingComplete();
        this.session.reset();
        this.sessionId = null;
        this.mode = null;
      }

      const terminalError =
        tailError || (!this._hadSuccessfulChunk && !tailText && this._lastSttError ? this._lastSttError : null);

      if (emitResultEvent) {
        this.emitEvent({
          kind: 'session_stopped',
          sessionId: activeSessionId,
          mode: activeMode,
          durationMs,
          tailLatencyMs,
          modelId: sttMeta.modelId,
          engine: sttMeta.engine,
          ...(terminalError ? { ok: false, code: terminalError.code, error: terminalError.error } : {}),
        });
      }

      if (terminalError) {
        return {
          ok: false,
          code: terminalError.code,
          error: terminalError.error,
          sessionId: activeSessionId,
          mode: activeMode,
          durationMs,
          tailText,
          tailChunks,
          tailLatencyMs,
          modelId: sttMeta.modelId,
          engine: sttMeta.engine,
        };
      }

      return {
        ok: true,
        sessionId: activeSessionId,
        mode: activeMode,
        durationMs,
        tailText,
        tailChunks,
        tailLatencyMs,
        modelId: sttMeta.modelId,
        engine: sttMeta.engine,
      };
    };

    const task = runStop().finally(() => {
      if (this.stoppingPromise === task) this.stoppingPromise = null;
    });
    this.stoppingPromise = task;
    return task;
  }

  async _finalizeSmartFillSession(activeSessionId, epochAtStop, durationMs, { emitResultEvent = true } = {}) {
    await this.progressiveTracker.settleInFlight(this._getSettleTimeoutMs()).catch(() => {});
    const timelineItems = this.audioTimeline.exportSegmentsWithMeta();
    const audioSegs = timelineItems.filter((it) => it.type === 'audio' && it.totalSamples > 0);
    const totalSamples = audioSegs.reduce((acc, s) => acc + s.totalSamples, 0);
    const sttMeta = this._getSttRuntimeInfoFn();
    const carriedRestartText = this._postRestartCarriedText;
    this._postRestartCarriedText = '';

    if (totalSamples < 800 && !carriedRestartText) {
      const emptyPayload = {
        kind: 'smart_fill_result',
        sessionId: activeSessionId,
        ok: true,
        empty: true,
        transcript: '',
        durationMs,
        modelId: sttMeta.modelId,
        engine: sttMeta.engine,
        vadEngine: this.sileroVad.engine,
      };
      if (emitResultEvent) this.emitEvent(emptyPayload);
      return emptyPayload;
    }

    const { plan, reusedSegments } = this.progressiveTracker.buildPostStopPlan(timelineItems);
    let sttLatencyMs = 0;
    let modelIdUsed = this.modelId;
    let engineUsed = sttMeta.engine;
    let sttThreads = sttMeta.sttThreads;
    let crossOriginIsolated = sttMeta.crossOriginIsolated;
    const assembledParts = [];
    if (carriedRestartText) {
      assembledParts.push(carriedRestartText);
    }
    const trailingRemoves = [];
    const trimThresh = 0.006;
    let tailError = null;

    try {
      for (const step of plan) {
        if (step.type === 'remove') {
          assembledParts.push(`Remove ${step.target}.`);
        } else if (step.type === 'cached_text') {
          if (step.text) assembledParts.push(step.text);
        } else if (step.type === 'transcribe_pcm' && step.pcm && step.pcm.length >= 800) {
          const trimmed = trimSilence(step.pcm, trimThresh);
          if (trimmed.length >= 800) {
            const normalizedUtterance = normalizeRmsToTarget(trimmed);
            const res = await this._transcribeChunkWithTimeout(
              normalizedUtterance,
              this._buildSttTranscribeOpts({ initialPrompt: this.initialPrompt }),
              { sessionId: activeSessionId, emitIndicator: true }
            );
            sttLatencyMs += Number(res?.latencyMs || 0);
            modelIdUsed = res.modelId || modelIdUsed;
            engineUsed = res.engine || engineUsed;
            sttThreads = res.sttThreads || sttThreads;
            crossOriginIsolated = Boolean(res.crossOriginIsolated);
            let partText = String(res?.text || '').trim();
            if (partText && step.hasOverlapPrefix && step.previousText) {
              partText = deduplicateSplitOverlap(step.previousText, partText);
            }
            if (partText) {
              // Strip any trailing "stop recording" command from post-stop tail audio
              const tailCmd = inspectProgressiveTranscriptForCommands(partText, RecordingState.RECORDING);
              if (tailCmd && tailCmd.command === VoiceCommand.STOP) {
                partText = tailCmd.isStandalone ? '' : String(tailCmd.cleanedText || '').trim();
              }
            }
            if (partText) assembledParts.push(partText);
          }
        }
      }
    } catch (err) {
      tailError = classifySttError(err, 'STT_DECODE_FAILED');
      this.emitSttError({
        sessionId: activeSessionId,
        code: tailError.code,
        error: tailError.error,
        modelId: this.modelId,
      });
    }

    for (const r of this.session.inlineRemoves || []) {
      if (!r.anchoredInTimeline && r.target) {
        trailingRemoves.push(r.target);
      }
    }

    const transcript = assembledParts.join(' ').replace(/\s+/g, ' ').trim();
    const audioDurationSec = +(totalSamples / 16000).toFixed(2);

    this.audioTimeline.reset();
    this.progressiveTracker.reset();
    this._lastProgressiveTextBySegment.clear();

    const terminalError =
      tailError || (!this._hadSuccessfulChunk && !transcript && this._lastSttError ? this._lastSttError : null);

    const payload = {
      kind: 'smart_fill_result',
      sessionId: activeSessionId,
      ok: !terminalError,
      ...(terminalError ? { code: terminalError.code, error: terminalError.error } : {}),
      transcript,
      trailingRemoves,
      durationMs,
      audioDurationSec,
      sttLatencyMs,
      progressiveSegmentsReused: reusedSegments,
      modelId: modelIdUsed,
      engine: engineUsed,
      sttThreads,
      crossOriginIsolated,
      vadEngine: this.sileroVad.engine,
    };
    if (emitResultEvent) {
      this.emitEvent(payload);
    }
    void epochAtStop;
    return payload;
  }

  _onIncomingPcm(samples, sampleRate) {
    const state = this.session.state;
    if (state === RecordingState.PROCESSING) return;

    const sr = Number(sampleRate) > 0 ? Number(sampleRate) : this.audioContext?.sampleRate || 48000;
    if (!this.hpf || this.hpfSampleRate !== sr) {
      this.hpf = createHighPassFilter80Hz(sr);
      this.hpfSampleRate = sr;
    }

    const filtered = this.hpf.process(samples);
    const resampledRaw = resampleTo16kAntiAliased(filtered, sr);
    if (resampledRaw.length === 0) return;

    // Condition 16 kHz PCM (80 Hz HPF, toggleable clinic denoiser, smooth AGC, soft-tanh limiter) BEFORE Silero VAD
    const resampled = this.audioConditioner
      ? this.audioConditioner.processFrame(resampledRaw)
      : resampledRaw;

    let frameRef = null;
    if (state === RecordingState.RECORDING) {
      frameRef = this.audioTimeline.appendFrame(resampled);
    }

    const shouldProcess =
      state === RecordingState.RECORDING ||
      (this.mode === 'smart-fill' &&
        (state === RecordingState.PAUSED ||
          (this.handsFreeEnabled && (state === RecordingState.IDLE || state === RecordingState.STOPPED))));

    if (!shouldProcess) return;

    const epoch = this.workerEpoch;
    const activeSessionId = this.sessionId;
    const activeMode = this.mode;

    this.vadChain = this.vadChain
      .then(async () => {
        if (epoch !== this.workerEpoch) return;
        const curState = this.session.state;
        if (curState === RecordingState.PROCESSING) return;

        const vadRes = await this.sileroVad.processSamples(resampled);
        const rms = vadRes.rms;
        const isSpeech = Boolean(vadRes.isSpeech);
        const prevVadSpeech = this._wasVadSpeech;
        this._wasVadSpeech = isSpeech;

        const now = Date.now();
        if (now - this.lastLevelSentAt >= 110) {
          this.lastLevelSentAt = now;
          this.emitEvent({
            kind: 'level',
            sessionId: activeSessionId,
            rms: curState === RecordingState.PAUSED ? +(rms * 0.35).toFixed(4) : +rms.toFixed(4),
          });
        }

        if (
          curState === RecordingState.RECORDING &&
          this.audioConditioner &&
          now - this.lastHealthSentAt >= MIC_HEALTH_THROTTLE_MS
        ) {
          this.lastHealthSentAt = now;
          const health = this.audioConditioner.getHealthSnapshot();
          this.emitEvent({
            kind: 'mic_health',
            type: 'OFFSCREEN_MIC_HEALTH',
            sessionId: activeSessionId,
            status: health.status,
            rms: health.rms,
            snrDb: health.snrDb,
            clippedRatio: health.clippedRatio,
          });
        }

        // Consume 320 ms pre-roll ring on speech onset so quiet consonant onsets aren't clipped
        let onsetPreRoll = null;
        if (!prevVadSpeech && isSpeech) {
          onsetPreRoll = this.sileroVad.consumePreRoll();
        }

        // 1. Smart-fill command spotter runs ONLY when PAUSED or handsFree (IDLE / STOPPED);
        //    during RECORDING, single-pass spotting inspects _processProgressive's transcript!
        if (activeMode === 'smart-fill' && curState !== RecordingState.RECORDING) {
          if (onsetPreRoll && onsetPreRoll.length > 0 && this.commandSegmenter.preRollLength === 0) {
            this.commandSegmenter.pushFrame(onsetPreRoll, false);
          }
          const utterance = this.commandSegmenter.pushFrame(resampled, isSpeech);
          if (utterance) {
            this._enqueueSpotter({
              ...utterance,
              segmentId: frameRef?.segmentId || null,
              segmentEndSample: frameRef?.endSample || 0,
              epoch,
              sessionId: activeSessionId,
              stateAtCapture: curState,
            });
          }
        }

        // 2a. True Word-by-Word Streaming Path (Sherpa-ONNX Zipformer2 WASM) during RECORDING
        if (curState === RecordingState.RECORDING && this._isStreamingModeActive()) {
          this._observeStreamingFrame({
            resampled,
            onsetPreRoll,
            isSpeech,
            epoch,
            sessionId: activeSessionId,
            mode: activeMode,
          });
          // Keep raw audio timeline bounded in streaming mode so long sessions stay memory-lean
          if (frameRef && frameRef.bufferEndSample > 30 * 16000 && this._activeStreamUttId === 0) {
            this.audioTimeline.compactPrefix(frameRef.segmentId, frameRef.bufferEndSample - 2 * 16000);
          }
          return;
        }

        // 2b. Progressive silence-delimited Whisper transcription during RECORDING (Smart Fill & fallback)
        if (curState === RecordingState.RECORDING && frameRef) {
          const progJob = this.progressiveTracker.observeFrame(frameRef, resampled.length, isSpeech);
          if (progJob) {
            this._enqueueProgressive({
              ...progJob,
              workerEpoch: epoch,
              sessionId: activeSessionId,
              mode: activeMode,
            });
          }
        }
      })
      .catch(() => {});
  }

  _resolveCurrentEmitMode(fallbackMode, sessionId) {
    if (this.sessionId === sessionId && (this.mode === 'dictation-panel' || this.mode === 'voice-typing')) {
      return this.mode;
    }
    return fallbackMode || 'voice-typing';
  }

  _observeStreamingFrame({ resampled, onsetPreRoll, isSpeech, epoch, sessionId, mode }) {
    if (this._activeStreamUttId === 0) {
      if (!isSpeech) return;
      const uttId = ++this._streamUtteranceSeq;
      this._activeStreamUttId = uttId;
      this._activeStreamPcmChunks = [];
      this._activeStreamTotalSamples = 0;
      this._activeStreamSpeechSamples = 0;
      this._activeStreamSilenceSamples = 0;
      this._activeStreamPendingSend = [];
      this._activeStreamPendingSamples = 0;
      this._activeStreamLastText = '';

      if (onsetPreRoll && onsetPreRoll.length > 0) {
        const preCopy = new Float32Array(onsetPreRoll);
        this._activeStreamPcmChunks.push(preCopy);
        this._activeStreamTotalSamples += preCopy.length;
        this._activeStreamPendingSend.push(preCopy);
        this._activeStreamPendingSamples += preCopy.length;
      } else if (
        this._lastStreamOverlapTail &&
        this._lastStreamOverlapTail.length > 0 &&
        Date.now() - this._lastStreamFlushAt <= SEAM_OVERLAP_MAX_GAP_MS
      ) {
        // Prepend 150 ms acoustic seam overlap so consecutive pause-split clause openings are never clipped
        const overlapCopy = new Float32Array(this._lastStreamOverlapTail);
        this._activeStreamPcmChunks.push(overlapCopy);
        this._activeStreamTotalSamples += overlapCopy.length;
        this._activeStreamPendingSend.push(overlapCopy);
        this._activeStreamPendingSamples += overlapCopy.length;
        this._utteranceHasSeamOverlap.set(uttId, true);
      }
      this._lastStreamOverlapTail = null;
      this._activeStreamPcmChunks.push(resampled);
      this._activeStreamTotalSamples += resampled.length;
      this._activeStreamSpeechSamples += resampled.length;
      this._activeStreamPendingSend.push(resampled);
      this._activeStreamPendingSamples += resampled.length;

      const initPcm = concatFloat32Arrays(this._activeStreamPendingSend);
      this._activeStreamPendingSend = [];
      this._activeStreamPendingSamples = 0;

      this._enqueueStreamStep(async () => {
        if (epoch !== this.workerEpoch || !this._isStreamingModeActive()) return;
        try {
          await this._streamStartFn({
            utteranceId: uttId,
            hotwords: this.streamHotwords,
          });
        } catch (err) {
          if (err?.code === 'MODEL_NOT_FOUND' || err?.code === 'STREAM_NOT_READY') {
            this.notifyStreamFallback();
          }
          return;
        }
        await this._sendStreamFeedNow(uttId, initPcm, epoch, sessionId, mode);
      });
      return;
    }

    const uttId = this._activeStreamUttId;
    this._activeStreamPcmChunks.push(resampled);
    this._activeStreamTotalSamples += resampled.length;
    this._activeStreamPendingSend.push(resampled);
    this._activeStreamPendingSamples += resampled.length;

    if (isSpeech) {
      this._activeStreamSpeechSamples += resampled.length;
      this._activeStreamSilenceSamples = 0;
    } else {
      this._activeStreamSilenceSamples += resampled.length;
    }

    const endpointReached =
      !isSpeech &&
      this._activeStreamSpeechSamples >= STREAM_MIN_SPEECH_SAMPLES &&
      this._activeStreamSilenceSamples >= STREAM_POST_HANGOVER_SILENCE_SAMPLES;

    const maxClauseReached = this._activeStreamTotalSamples >= STREAM_MAX_CLAUSE_SAMPLES;

    if (endpointReached || maxClauseReached) {
      this._flushCurrentStreamUtterance(epoch, sessionId, mode, {
        allowPolish: true,
        emitImmediately: true,
      });
      return;
    }

    if (this._activeStreamPendingSamples >= STREAM_FEED_MIN_SAMPLES) {
      const feedPcm = concatFloat32Arrays(this._activeStreamPendingSend);
      this._activeStreamPendingSend = [];
      this._activeStreamPendingSamples = 0;
      this._enqueueStreamStep(async () => {
        if (epoch !== this.workerEpoch || !this._isStreamingModeActive()) return;
        await this._sendStreamFeedNow(uttId, feedPcm, epoch, sessionId, mode);
      });
    }
  }

  _enqueueStreamStep(fn) {
    const task = this._streamChain.then(fn, fn);
    this._streamChain = task.catch(() => {});
    return task;
  }

  async _sendStreamFeedNow(uttId, pcm, epoch, sessionId, mode) {
    if (!pcm || pcm.length === 0) return null;
    try {
      const res = await this._streamFeedPcmFn(pcm, {
        utteranceId: uttId,
        backendUrl: this.backendUrl,
        modelId: this.streamModelId,
        budgetMB: this.budgetMB,
        pinnedModelIds: this.pinnedModelIds,
        hotwords: this.streamHotwords,
      });
      if (epoch !== this.workerEpoch) return null;
      this._streamReady = true;
      if (!this._emittedSttReadyForSession) {
        const rt = this._getSttRuntimeInfoFn() || {};
        const hasWhisperLoaded = Boolean(rt.sttReady && rt.modelId && !String(rt.modelId).includes('zipformer'));
        this.emitSttReady({
          sessionId,
          modelId: hasWhisperLoaded ? rt.modelId : res?.modelId || this.streamModelId,
          runtimeBackend: hasWhisperLoaded ? rt.runtimeBackend || 'wasm' : 'wasm',
          sttThreads: hasWhisperLoaded ? Number(rt.sttThreads || 1) : 1,
          streaming: true,
          streamReady: true,
          streamModelId: res?.modelId || this.streamModelId,
          whisperReady: hasWhisperLoaded,
        });
      }
      const rawText = String(res?.rawText || '').trim();
      const stableRawText =
        typeof res?.stableRawText === 'string' ? res.stableRawText.trim() : rawText;
      const emitKey = `${rawText}\u0000${stableRawText}`;
      if (rawText && (res?.changed || emitKey !== this._activeStreamLastText)) {
        this._activeStreamLastText = emitKey;
        this._hadSuccessfulChunk = true;
        this.emitEvent({
          kind: 'stream_partial',
          sessionId,
          mode: this._resolveCurrentEmitMode(mode, sessionId),
          utteranceId: uttId,
          rawText,
          stableRawText,
          computeMs: Number(res?.computeMs || 0),
          latencyMs: Number(res?.computeMs || 0),
          modelId: res?.modelId || this.streamModelId,
          engine: res?.engine || 'sherpa-zipformer-wasm',
        });
      }
      return res;
    } catch (err) {
      if (err?.code === 'MODEL_NOT_FOUND' || err?.code === 'STREAM_NOT_READY') {
        this.notifyStreamFallback();
      }
      return null;
    }
  }

  _flushCurrentStreamUtterance(
    epoch,
    sessionId,
    mode,
    { allowPolish = true, emitImmediately = true, forceFinal = false } = {}
  ) {
    const uttId = this._activeStreamUttId;
    if (!uttId) return Promise.resolve(null);

    const pendingTail =
      this._activeStreamPendingSend.length > 0
        ? concatFloat32Arrays(this._activeStreamPendingSend)
        : new Float32Array(0);
    const uttPcm =
      this._activeStreamPcmChunks.length > 0
        ? concatFloat32Arrays(this._activeStreamPcmChunks)
        : new Float32Array(0);
    const speechSamples = this._activeStreamSpeechSamples;
    // Capture 150 ms acoustic boundary overlap tail for the next consecutive pause-split utterance
    const vadTail =
      typeof this.sileroVad?.getOverlapTailSamples === 'function'
        ? this.sileroVad.getOverlapTailSamples(SEAM_OVERLAP_MS)
        : new Float32Array(0);
    const overlapSamples = Math.round((SEAM_OVERLAP_MS / 1000) * 16000);
    this._lastStreamOverlapTail =
      vadTail.length > 0
        ? vadTail
        : uttPcm.length > 0
          ? uttPcm.slice(Math.max(0, uttPcm.length - overlapSamples))
          : null;
    this._lastStreamFlushAt = Date.now();
    this._resetActiveStreamUtterance();

    return this._enqueueStreamStep(async () => {
      if (epoch !== this.workerEpoch) return null;
      if (pendingTail.length > 0) {
        await this._sendStreamFeedNow(uttId, pendingTail, epoch, sessionId, mode);
      }
      let flushRes;
      try {
        flushRes = await this._streamFlushFn({
          utteranceId: uttId,
          tailSilenceSec: 0.55,
          resetAfter: true,
        });
      } catch (err) {
        if (err?.code === 'MODEL_NOT_FOUND' || err?.code === 'STREAM_NOT_READY') {
          this.notifyStreamFallback();
        }
        return null;
      }

      if (epoch !== this.workerEpoch && !forceFinal) return null;

      let finalRawText = String(flushRes?.rawText || '').trim();
      if (!finalRawText) {
        this._utteranceHasSeamOverlap.delete(uttId);
        return null;
      }
      if (
        this._utteranceHasSeamOverlap.get(uttId) &&
        !STANDALONE_SHORT_COMMAND_RE.test(finalRawText) &&
        this._lastCommittedStreamText
      ) {
        const deduped = deduplicateSplitOverlap(this._lastCommittedStreamText, finalRawText);
        if (deduped) finalRawText = deduped;
      }
      this._lastCommittedStreamText = finalRawText;
      this._hadSuccessfulChunk = true;

      const emitMode = this._resolveCurrentEmitMode(mode, sessionId);
      const isShortCmd = STANDALONE_SHORT_COMMAND_RE.test(finalRawText);
      const willPolish = Boolean(
        allowPolish &&
          this.polishOnPause &&
          !isShortCmd &&
          speechSamples >= STREAM_POLISH_MIN_SPEECH_SAMPLES &&
          uttPcm.length >= STREAM_POLISH_MIN_SPEECH_SAMPLES &&
          uttPcm.length <= STREAM_POLISH_MAX_SAMPLES
      );
      if (!willPolish) {
        this._utteranceHasSeamOverlap.delete(uttId);
      }

      const finalEvt = {
        kind: 'stream_utterance_final',
        sessionId,
        mode: emitMode,
        utteranceId: uttId,
        rawText: finalRawText,
        text: finalRawText,
        computeMs: Number(flushRes?.computeMs || 0),
        latencyMs: Number(flushRes?.totalComputeMs || flushRes?.computeMs || 0),
        modelId: flushRes?.modelId || this.streamModelId,
        engine: flushRes?.engine || 'sherpa-zipformer-wasm',
        willPolish,
        isFinal: forceFinal,
      };

      if (emitImmediately) {
        this.emitEvent(finalEvt);
      }

      if (willPolish) {
        this._enqueuePolishJob({
          utteranceId: uttId,
          pcm: uttPcm,
          rawText: finalRawText,
          epoch,
          sessionId,
          mode: emitMode,
        });
      }

      return finalEvt;
    });
  }

  _enqueuePolishJob(job) {
    // Keep background polish queue bounded (up to 6 pending utterances) so continuous clinical notes don't drop polish
    if (this._polishQueue.length >= 6) {
      this._polishQueue.shift();
    }
    this._polishQueue.push(job);
    if (!this._polishBusy) {
      this._drainPolishQueue();
    }
  }

  async _drainPolishQueue() {
    this._polishBusy = true;
    try {
      while (this._polishQueue.length > 0) {
        const job = this._polishQueue.shift();
        if (!job || job.epoch !== this.workerEpoch) continue;
        const trimmed = trimSilence(job.pcm, 0.006);
        if (trimmed.length < 1600) continue;
        const normalized = normalizeRmsToTarget(trimmed);

        const task = (async () => {
          try {
            const sttRes = await this._transcribeChunkWithTimeout(
              normalized,
              this._buildSttTranscribeOpts({ initialPrompt: this.initialPrompt }),
              { sessionId: job.sessionId, emitIndicator: false }
            );
            if (job.epoch !== this.workerEpoch) return;
            this._observeCommitRtf(sttRes?.latencyMs, sttRes?.durationSec);
            const rawPolished = filterWhisperSilenceArtifacts(String(sttRes?.text || '').trim());
            if (!rawPolished) {
              if (String(sttRes?.text || '').trim()) {
                this._needsWhisperContextReset = true;
              }
              return;
            }
            const formattedDraft = formatStreamingClinicalText(job.rawText || '');
            const guard = validateWhisperPolishCandidate(formattedDraft || job.rawText || '', rawPolished);
            if (!guard.accepted) {
              if (guard.reason === 'EMPTY_OR_ARTIFACT' || guard.reason === 'REPETITION_LOOP') {
                this._needsWhisperContextReset = true;
              }
              return;
            }
            let polishedText = guard.text;
            if (
              this._utteranceHasSeamOverlap.get(job.utteranceId) &&
              !STANDALONE_SHORT_COMMAND_RE.test(polishedText) &&
              this._lastPolishedStreamText
            ) {
              const seamDeduped = deduplicateSplitOverlap(this._lastPolishedStreamText, polishedText);
              if (seamDeduped) polishedText = seamDeduped;
            }
            this._utteranceHasSeamOverlap.delete(job.utteranceId);

            // Optional WebGPU Clinical Mini-LLM copy-edit stage (1500 ms timeout + clinicalLlmGuard)
            const llmRes = await this._maybeRunClinicalLlmPolish(polishedText);
            const finalPolishedText = llmRes.text || polishedText;
            this._lastPolishedStreamText = finalPolishedText;

            this.emitEvent({
              kind: 'stream_utterance_polish',
              sessionId: job.sessionId,
              mode: this._resolveCurrentEmitMode(job.mode, job.sessionId),
              utteranceId: job.utteranceId,
              text: finalPolishedText,
              draftText: job.rawText || '',
              latencyMs: Number(sttRes?.latencyMs || 0),
              modelId: sttRes?.modelId || this.modelId,
              engine: sttRes?.engine || '',
              usedPromptBias: Boolean(sttRes?.usedPromptBias),
              ...(Array.isArray(sttRes?.words) && sttRes.words.length > 0 ? { words: sttRes.words } : {}),
              ...(Array.isArray(sttRes?.lowConfidenceWords) && sttRes.lowConfidenceWords.length > 0
                ? { lowConfidenceWords: sttRes.lowConfidenceWords }
                : {}),
              ...(llmRes.attempted
                ? { llmPolished: llmRes.llmPolished, llmRejectedReason: llmRes.llmRejectedReason }
                : {}),
            });
          } catch {
            // Silent non-blocking failure: the live Zipformer text is ALREADY in the doctor's field!
          }
        })();

        this._polishInFlightPromise = task;
        await task;
        if (this._polishInFlightPromise === task) {
          this._polishInFlightPromise = null;
        }
      }
    } finally {
      this._polishBusy = false;
      this._polishInFlightPromise = null;
    }
  }

  _enqueueSpotter(candidate) {
    if (this.spotterQueue.length >= 4) {
      this.spotterQueue.shift();
    }
    this.spotterQueue.push(candidate);
    if (!this.sttWorkerBusy) this._drainQueues();
  }

  _enqueueProgressive(job) {
    if (this.progressiveQueue.length >= 6) {
      const dropped = this.progressiveQueue.shift();
      this.progressiveTracker.failJob(dropped.segmentId, dropped.jobId);
    }
    this.progressiveQueue.push(job);
    if (!this.sttWorkerBusy) this._drainQueues();
  }

  async _drainQueues() {
    this.sttWorkerBusy = true;
    try {
      while (this.spotterQueue.length > 0 || this.progressiveQueue.length > 0) {
        if (this.spotterQueue.length > 0) {
          const cand = this.spotterQueue.shift();
          await this._processSpotter(cand);
          continue;
        }
        if (this.progressiveQueue.length > 0) {
          const job = this.progressiveQueue.shift();
          await this._processProgressive(job);
        }
      }
    } finally {
      this.sttWorkerBusy = false;
    }
  }

  _isSpotterCommandAllowed(state, command) {
    if (command === VoiceCommand.START) return state === RecordingState.IDLE || state === RecordingState.STOPPED;
    if (command === VoiceCommand.PAUSE) return state === RecordingState.RECORDING;
    if (command === VoiceCommand.RESUME) return state === RecordingState.PAUSED;
    if (command === VoiceCommand.RESTART) {
      return state === RecordingState.RECORDING || state === RecordingState.PAUSED || state === RecordingState.STOPPED;
    }
    if (command === VoiceCommand.STOP) return state === RecordingState.RECORDING || state === RecordingState.PAUSED;
    if (command === VoiceCommand.REMOVE) return state === RecordingState.RECORDING || state === RecordingState.PAUSED;
    return false;
  }

  _recordAndEmitSmartFillCommand({ command, raw, target = null, transcript = '', stateBefore, sessionId }) {
    this.spottedCommandsTotal++;
    const cmdRecord = {
      command,
      raw,
      target: target || null,
      transcript,
      stateBefore,
      at: Date.now(),
    };
    this.spottedCommands.push(cmdRecord);
    if (this.spottedCommands.length > 200) {
      this.spottedCommands.splice(0, this.spottedCommands.length - 200);
    }

    this.emitEvent({
      kind: 'smart_fill_command',
      sessionId,
      ...cmdRecord,
    });
  }

  async _processSpotter(candidate) {
    if (candidate.epoch !== this.workerEpoch) return;
    if (this.session.state === RecordingState.PROCESSING) return;
    if (this.session.state === RecordingState.RECORDING) return;

    const trimmed = trimSilence(candidate.pcm, 0.006);
    if (trimmed.length < 800) return;

    const normalizedUtterance = normalizeRmsToTarget(trimmed);
    let sttRes;
    try {
      sttRes = await this._transcribeChunkWithTimeout(
        normalizedUtterance,
        this._buildSttTranscribeOpts({ skipPrompt: true }),
        { sessionId: candidate.sessionId, emitIndicator: false }
      );
    } catch (err) {
      if (candidate.epoch === this.workerEpoch) {
        const classified = classifySttError(err, 'STT_DECODE_FAILED');
        this.emitSttError({
          sessionId: candidate.sessionId,
          code: classified.code,
          error: classified.error,
          modelId: this.modelId,
        });
      }
      return;
    }
    if (!sttRes?.text || candidate.epoch !== this.workerEpoch) return;

    const curState = this.session.state;
    if (curState === RecordingState.PROCESSING || curState === RecordingState.RECORDING) return;

    const detected = candidate.isTailOnly
      ? detectTrailingLifecycleCommand(sttRes.text)
      : detectVoiceCommand(sttRes.text) || detectTrailingLifecycleCommand(sttRes.text);
    if (!detected || !this._isSpotterCommandAllowed(curState, detected.command)) return;

    this._recordAndEmitSmartFillCommand({
      command: detected.command,
      raw: detected.raw,
      target: detected.target || null,
      transcript: sttRes.text,
      stateBefore: curState,
      sessionId: candidate.sessionId,
    });

    if (detected.command === VoiceCommand.REMOVE) {
      let anchored = false;
      if (curState === RecordingState.PAUSED) {
        anchored = this.audioTimeline.insertRemoveAtCurrentEnd(detected.target);
      }
      this.session.dispatch(VoiceCommand.REMOVE, {
        target: detected.target,
        anchoredInTimeline: anchored,
      });
      return;
    }

    if (detected.command === VoiceCommand.START) {
      this.startedAt = Date.now();
      this._configureTrackerForMode('smart-fill');
      this.commandSegmenter.reset();
      this.sileroVad.reset();
      this._wasVadSpeech = false;
      this.session.dispatch(VoiceCommand.START);
    } else if (detected.command === VoiceCommand.PAUSE) {
      this.pause();
    } else if (detected.command === VoiceCommand.RESUME) {
      this.resume();
    } else if (detected.command === VoiceCommand.RESTART) {
      this.restart();
    } else if (detected.command === VoiceCommand.STOP) {
      await this.stop({ keepHandsFree: this.handsFreeEnabled });
    }
  }

  _prepareProgressiveAudio(job) {
    if (this.sileroVad.engine === 'silero-v5' && typeof job.firstSpeechSample === 'number') {
      const preRollMs = Number(this.sileroVad.preRollMs) || 500;
      const preRollSamples = Math.round((preRollMs / 1000) * 16000);
      const onsetRel = Math.max(0, job.firstSpeechSample - job.bufStart - preRollSamples);
      if (onsetRel > 0 && job.pcm.length - onsetRel >= 1200) {
        const skippedHasSpeech = trimSilence(job.pcm.subarray(0, onsetRel), 0.008).length > 0;
        if (!skippedHasSpeech) {
          return job.pcm.subarray(onsetRel);
        }
      }
    }
    return trimSilence(job.pcm, 0.006);
  }

  _dedupChunkAgainstPrevious(segmentId, rawText, hasOverlapPrefix) {
    let text = String(rawText || '').trim();
    if (!text) return '';
    if (hasOverlapPrefix) {
      const prev = this._lastProgressiveTextBySegment.get(segmentId);
      if (prev) {
        text = deduplicateSplitOverlap(prev, text);
      }
    }
    return text;
  }

  async _processProgressive(job) {
    if (job.workerEpoch !== this.workerEpoch) {
      this.progressiveTracker.failJob(job.segmentId, job.jobId);
      return;
    }
    if (this.session.state !== RecordingState.RECORDING) {
      this.progressiveTracker.failJob(job.segmentId, job.jobId);
      return;
    }

    const audioToTranscribe = this._prepareProgressiveAudio(job);
    if (audioToTranscribe.length < 1200) {
      this.progressiveTracker.completeJob(job.segmentId, job.jobId, job.epoch, {
        text: '',
        latencyMs: 0,
        durationSec: 0,
      });
      return;
    }

    const normalizedUtterance = normalizeRmsToTarget(audioToTranscribe);
    const outcomePromise = this._transcribeChunkWithTimeout(
      normalizedUtterance,
      this._buildSttTranscribeOpts({ initialPrompt: this.initialPrompt }),
      { sessionId: job.sessionId, emitIndicator: true }
    ).then(
      (res) => ({ ok: true, res }),
      (err) => ({ ok: false, err })
    );

    this.progressiveTracker.attachJobPromise(job.segmentId, job.jobId, outcomePromise);
    const outcome = await outcomePromise;
    if (!outcome.ok) {
      this.progressiveTracker.failJob(job.segmentId, job.jobId);
      if (job.workerEpoch === this.workerEpoch) {
        const classified = classifySttError(outcome.err, 'STT_DECODE_FAILED');
        this.emitSttError({
          sessionId: job.sessionId,
          code: classified.code,
          error: classified.error,
          modelId: this.modelId,
        });
      }
      return;
    }

    const sttRes = outcome.res;
    if (!sttRes || job.workerEpoch !== this.workerEpoch) {
      this.progressiveTracker.failJob(job.segmentId, job.jobId);
      return;
    }

    const rawText = String(sttRes.text || '').trim();
    const emitMode =
      this.sessionId === job.sessionId && (this.mode === 'dictation-panel' || this.mode === 'voice-typing')
        ? this.mode
        : job.mode;

    // Single-pass Smart Fill spotting during RECORDING (plus trailing STOP strip during PROCESSING)
    if (emitMode === 'smart-fill') {
      const curState = this.session.state;

      // Simultaneous click+voice stop race: if stop() transitioned state to PROCESSING while
      // this progressive job was in-flight, STILL strip trailing "stop recording" text so
      // literal "Stop recording." never leaks into the finalized transcript!
      if (curState === RecordingState.PROCESSING) {
        let cleanedProcessingText = rawText;
        if (cleanedProcessingText) {
          const stopCheck = inspectProgressiveTranscriptForCommands(
            cleanedProcessingText,
            RecordingState.RECORDING
          );
          if (stopCheck && stopCheck.command === VoiceCommand.STOP) {
            cleanedProcessingText = stopCheck.isStandalone ? '' : String(stopCheck.cleanedText || '').trim();
          }
        }
        const finalChunk = this._dedupChunkAgainstPrevious(
          job.segmentId,
          cleanedProcessingText,
          job.hasOverlapPrefix
        );
        this.progressiveTracker.completeJob(job.segmentId, job.jobId, job.epoch, {
          ...sttRes,
          text: finalChunk,
        });
        if (finalChunk) {
          this._lastProgressiveTextBySegment.set(job.segmentId, finalChunk);
        }
        return;
      }

      const detected =
        rawText && curState === RecordingState.RECORDING
          ? inspectProgressiveTranscriptForCommands(rawText, curState)
          : null;

      if (detected && this._isSpotterCommandAllowed(curState, detected.command)) {
        this._recordAndEmitSmartFillCommand({
          command: detected.command,
          raw: detected.raw,
          target: detected.target || null,
          transcript: rawText,
          stateBefore: curState,
          sessionId: job.sessionId,
        });

        if (detected.command === VoiceCommand.RESTART) {
          const carried = detected.afterText || '';
          const preservedAfterChunks = this.audioTimeline.exportAudioAfterBufferPoint(
            job.segmentId,
            job.bufEnd
          );
          this.progressiveTracker.completeJob(job.segmentId, job.jobId, job.epoch, {
            ...sttRes,
            text: '',
          });
          this.restart();
          let preservedSegId = null;
          let preservedSamples = 0;
          let preservedHasSpeech = false;
          for (const chunk of preservedAfterChunks) {
            if (chunk && chunk.length > 0) {
              const ref = this.audioTimeline.appendFrame(chunk);
              if (ref) {
                preservedSegId = ref.segmentId;
                preservedSamples += chunk.length;
                if (!preservedHasSpeech && trimSilence(chunk, 0.006).length > 0) {
                  preservedHasSpeech = true;
                }
              }
            }
          }
          if (preservedSegId !== null && preservedSamples > 0) {
            this.progressiveTracker.cursor = {
              segmentId: preservedSegId,
              bufStart: 0,
              overlapSamples: 0,
              firstSpeechSample: preservedHasSpeech ? 0 : null,
              speechSamples: preservedHasSpeech ? preservedSamples : 0,
              trailingSilenceSamples: 0,
              sawSpeech: preservedHasSpeech,
            };
          }
          if (carried) {
            this._postRestartCarriedText = carried;
          }
          return;
        }

        if (detected.command === VoiceCommand.REMOVE) {
          const hasCleanedText = Boolean(detected.cleanedText && detected.cleanedText.trim());
          if (detected.isStandalone || !hasCleanedText) {
            this.progressiveTracker.completeJob(job.segmentId, job.jobId, job.epoch, {
              ...sttRes,
              text: '',
            });
            const anchored = this.audioTimeline.insertRemoveAtBufferRange(
              job.segmentId,
              job.bufStart,
              job.bufEnd,
              detected.target
            );
            this.session.dispatch(VoiceCommand.REMOVE, {
              target: detected.target,
              anchoredInTimeline: anchored,
            });
          } else {
            const beforeText = detected.beforeText
              ? this._dedupChunkAgainstPrevious(
                  job.segmentId,
                  detected.beforeText,
                  job.hasOverlapPrefix
                )
              : '';
            const afterText = detected.afterText || '';
            const parts = [];
            if (beforeText) parts.push(beforeText);
            parts.push(`Remove ${detected.target}.`);
            if (afterText) parts.push(afterText);
            const combinedText = parts.join(' ').trim();
            this.progressiveTracker.completeJob(job.segmentId, job.jobId, job.epoch, {
              ...sttRes,
              text: combinedText,
            });
            this._lastProgressiveTextBySegment.set(job.segmentId, combinedText);
            this.session.dispatch(VoiceCommand.REMOVE, {
              target: detected.target,
              anchoredInTimeline: true,
            });
          }
          return;
        }

        // PAUSE or STOP: excise from command start (standalone) or command end (!standalone) through
        // the end of the timeline so any audio captured during async Whisper decode never leaks!
        if (detected.isStandalone) {
          this.progressiveTracker.completeJob(job.segmentId, job.jobId, job.epoch, {
            ...sttRes,
            text: '',
          });
          this.audioTimeline.exciseFromBufferPointToEnd(job.segmentId, job.bufStart);
        } else {
          const cleanPrefix = this._dedupChunkAgainstPrevious(
            job.segmentId,
            detected.cleanedText,
            job.hasOverlapPrefix
          );
          this.progressiveTracker.completeJob(job.segmentId, job.jobId, job.epoch, {
            ...sttRes,
            text: cleanPrefix,
          });
          if (cleanPrefix) {
            this._lastProgressiveTextBySegment.set(job.segmentId, cleanPrefix);
          }
          this.audioTimeline.exciseFromBufferPointToEnd(job.segmentId, job.bufEnd);
        }

        // Discard any queued progressive jobs captured after the PAUSE/STOP utterance
        while (this.progressiveQueue.length > 0) {
          const stale = this.progressiveQueue.shift();
          this.progressiveTracker.failJob(stale.segmentId, stale.jobId);
        }

        if (detected.command === VoiceCommand.PAUSE) {
          this.pause();
        } else if (detected.command === VoiceCommand.STOP) {
          await this.stop({ keepHandsFree: this.handsFreeEnabled });
        }
        return;
      }

      const finalSmartFillChunk = this._dedupChunkAgainstPrevious(
        job.segmentId,
        rawText,
        job.hasOverlapPrefix
      );
      this.progressiveTracker.completeJob(job.segmentId, job.jobId, job.epoch, {
        ...sttRes,
        text: finalSmartFillChunk,
      });
      if (finalSmartFillChunk) {
        this._lastProgressiveTextBySegment.set(job.segmentId, finalSmartFillChunk);
      }
      return;
    }

    // Voice Typing & Dictation Panel: deduplicate forced-split overlap and emit immediately
    this._observeCommitRtf(sttRes?.latencyMs, sttRes?.durationSec);
    const chunkText = this._dedupChunkAgainstPrevious(
      job.segmentId,
      rawText,
      job.hasOverlapPrefix
    );
    const llmRes = chunkText
      ? await this._maybeRunClinicalLlmPolish(chunkText)
      : { text: '', llmPolished: false, llmRejectedReason: null, attempted: false };
    const finalChunkText = llmRes.text || chunkText;
    const accepted = this.progressiveTracker.completeJob(job.segmentId, job.jobId, job.epoch, {
      ...sttRes,
      text: finalChunkText,
    });
    if (accepted && finalChunkText) {
      this._lastProgressiveTextBySegment.set(job.segmentId, finalChunkText);
      this.emitEvent({
        kind: 'transcript_chunk',
        sessionId: job.sessionId,
        mode: emitMode,
        text: finalChunkText,
        latencyMs: sttRes.latencyMs || 0,
        durationSec: sttRes.durationSec || 0,
        modelId: sttRes.modelId || this.modelId,
        engine: sttRes.engine || '',
        usedPromptBias: Boolean(sttRes.usedPromptBias),
        ...(Array.isArray(sttRes.words) && sttRes.words.length > 0 ? { words: sttRes.words } : {}),
        ...(Array.isArray(sttRes.lowConfidenceWords) && sttRes.lowConfidenceWords.length > 0
          ? { lowConfidenceWords: sttRes.lowConfidenceWords }
          : {}),
        ...(llmRes.attempted
          ? { llmPolished: llmRes.llmPolished, llmRejectedReason: llmRes.llmRejectedReason }
          : {}),
        isFinal: false,
      });
    }
  }

  getState() {
    const retainedSamples = this.audioTimeline.getRetainedPcmSamples();
    const progStats = this.progressiveTracker.getStats();
    const jsHeapBytes = Number(globalThis.performance?.memory?.usedJSHeapSize || 0);
    return {
      active: Boolean(this.mediaStream),
      sessionId: this.sessionId,
      mode: this.mode,
      ...this.session.getSnapshot(),
      captureMode: this.captureMode,
      handsFreeEnabled: this.handsFreeEnabled,
      micProfile: this.micProfile,
      vadEngine: this.sileroVad.engine,
      vadHangoverMs: this.sileroVad.hangoverMs,
      micActive: Boolean(this.mediaStream),
      recordedSamples: this.audioTimeline.getTotalRecordedSamples(),
      retainedPcmSamples: retainedSamples,
      retainedPcmBytes: retainedSamples * 4,
      compactedPcmSamples: this.audioTimeline.getCompactedPcmSamples(),
      progressiveCompletedCount: progStats.completedSegments,
      progressivePendingCount: progStats.pendingSegments,
      spotterQueueLen: this.spotterQueue.length,
      progressiveQueueLen: this.progressiveQueue.length,
      jsHeapUsedMB: jsHeapBytes > 0 ? +(jsHeapBytes / 1024 / 1024).toFixed(2) : null,
      spottedCommandsTotal: this.spottedCommandsTotal,
      spottedCommands: [...this.spottedCommands],
      streamingEnabled: this.streamingEnabled,
      streamingActive: this._isStreamingModeActive(),
      polishOnPause: this.polishOnPause,
      noiseSuppression: this.noiseSuppression,
      clinicalLlmEnabled: this.clinicalLlmEnabled,
      liveTypingStyle: this.liveTypingStyle,
      micHealth: this.audioConditioner ? this.audioConditioner.getHealthSnapshot() : null,
      memoryGovernor: { ...this._memoryGovernor },
      streamReady: Boolean(this._getStreamRuntimeInfoFn()?.streamReady),
      streamModelId: this.streamingEnabled ? this.streamModelId : null,
      ...this._getSttRuntimeInfoFn(),
    };
  }
}
