/**
 * 100% Offline In-Browser VAD Utterance Segmenter, Command Matcher & Progressive Transcription Cache
 * Works strictly with local 16kHz PCM frames + vad_dsp.wasm speech flags
 * and local WASM Whisper STT (ZERO cloud SpeechRecognition, ZERO audio over network).
 */

import { RecordingState, VoiceCommand, detectVoiceCommand } from './voiceCommands.js';

export { detectVoiceCommand };

function concatFrames(frames) {
  let total = 0;
  for (const f of frames) total += f.length;
  const out = new Float32Array(total);
  let pos = 0;
  for (const f of frames) {
    out.set(f, pos);
    pos += f.length;
  }
  return out;
}

function sliceChunks(chunks, startSample, endSample) {
  const s = Math.max(0, startSample);
  const e = Math.max(s, endSample);
  if (e <= s) return new Float32Array(0);
  const out = new Float32Array(e - s);
  let pos = 0;
  let writePos = 0;
  for (const chunk of chunks) {
    const cStart = pos;
    const cEnd = pos + chunk.length;
    if (cEnd > s && cStart < e) {
      const from = Math.max(0, s - cStart);
      const to = Math.min(chunk.length, e - cStart);
      out.set(chunk.subarray(from, to), writePos);
      writePos += to - from;
    }
    pos = cEnd;
    if (pos >= e) break;
  }
  return writePos === out.length ? out : out.subarray(0, writePos);
}

const TAIL_LIFECYCLE_PATTERNS = [
  {
    command: VoiceCommand.RESTART,
    regex: /(?:^|[.!?,;\s])(?:(?:okay|ok|please|assistant|oosai)\s+)?(?:restart\s+(?:recording|dictation|session)|start\s+over)[.!?,;\s]*$/i,
  },
  {
    command: VoiceCommand.PAUSE,
    regex: /(?:^|[.!?,;\s])(?:(?:okay|ok|please|assistant|oosai)\s+)?(?:pause|hold)\s+(?:recording|dictation|session)[.!?,;\s]*$/i,
  },
  {
    command: VoiceCommand.RESUME,
    regex: /(?:^|[.!?,;\s])(?:(?:okay|ok|please|assistant|oosai)\s+)?(?:resume|continue|unpause)\s+(?:recording|dictation|session)[.!?,;\s]*$/i,
  },
  {
    command: VoiceCommand.STOP,
    regex: /(?:^|[.!?,;\s])(?:(?:okay|ok|please|assistant|oosai)\s+)?(?:stop|end|finish)\s+(?:recording|dictation|session)[.!?,;\s]*$/i,
  },
  {
    command: VoiceCommand.START,
    regex: /(?:^|[.!?,;\s])(?:(?:okay|ok|please|assistant|oosai)\s+)?(?:start|begin)\s+(?:recording|dictation|session)[.!?,;\s]*$/i,
  },
];

const INLINE_RESTART_PATTERN =
  /(?:^|[.!?,;\s])(?:(?:okay|ok|please|assistant|oosai)\s+)?(?:restart\s+(?:recording|dictation|session)|start\s+over)[.!?,;\s]*/gi;

const CLINICAL_SECTION_HEADER_RE =
  /\b(?:vitals|allergies|(?:presenting\s+)?complaints|habits|general\s+exam(?:ination)?|systemic\s+exam(?:ination)?|investigations|(?:provisional|secondary|final)\s+diagnosis|diagnosis|medications|prescriptions|patient\s+advice|advice|care\s+plan|referred\s+to\s+doctor|follow[\s-]+up|(?:past|clinical|family)\s+history|general\s+wellness|women(?:'s)?\s+wellness)\b/gi;

const REMOVE_SENTENCE_SPLIT_RE =
  /(?<!\b(?:Dr|Mr|Mrs|Ms|Prof|Tab|Cap|Inj))[.!?;\n]+\s+(?=\S)/i;

const INLINE_OR_LEADING_REMOVE_RE =
  /(?:^|[.!?\n]\s*)(?:(?:actually|sorry|wait|please|okay|ok)\s+)?(?:remove|delete|cancel|scratch|clear|omit|drop)\s+(.+)$/i;

const FILLER_PREFIX_ONLY_RE =
  /^(?:actually|sorry|wait|please|okay|ok|hey(?:\s+assistant)?|assistant|oosai)[.!?,;\s]*$/i;

function splitRemoveTargetAndRemainder(rawTail) {
  const trimmedTail = String(rawTail || '').trim();
  if (!trimmedTail) return { target: '', afterText: '' };

  let candidate = trimmedTail;
  let afterPunct = '';

  const punctMatch = REMOVE_SENTENCE_SPLIT_RE.exec(trimmedTail);
  if (punctMatch) {
    candidate = trimmedTail.slice(0, punctMatch.index).trim();
    afterPunct = trimmedTail.slice(punctMatch.index + punctMatch[0].length).trim();
  }

  // Also split if an unpunctuated clinical section header begins inside `candidate`
  // (e.g., "headache Habits Smoking regular current 5 cigarettes per day")
  CLINICAL_SECTION_HEADER_RE.lastIndex = 0;
  let hdrMatch;
  while ((hdrMatch = CLINICAL_SECTION_HEADER_RE.exec(candidate)) !== null) {
    const hIdx = hdrMatch.index;
    const beforeHdr = candidate.slice(0, hIdx).replace(/[,;:\s]+$/, '').trim();
    const afterHdrInCand = candidate.slice(hIdx).trim();
    const afterHdrContent = candidate
      .slice(hIdx + hdrMatch[0].length)
      .replace(/^[\s.:,;]+/, '')
      .trim();
    if (beforeHdr.length >= 2 && (afterHdrContent.length > 0 || afterPunct.length > 0)) {
      const combinedAfter = afterPunct ? `${afterHdrInCand} ${afterPunct}`.trim() : afterHdrInCand;
      return {
        target: beforeHdr.replace(/[.!?,;\s]+$/, '').trim(),
        afterText: combinedAfter,
      };
    }
  }

  return {
    target: candidate.replace(/[.!?,;\s]+$/, '').trim(),
    afterText: afterPunct,
  };
}

export function isVoiceCommandAllowedInState(state, command) {
  if (command === VoiceCommand.START) {
    return state === RecordingState.IDLE || state === RecordingState.STOPPED;
  }
  if (command === VoiceCommand.PAUSE) {
    return state === RecordingState.RECORDING;
  }
  if (command === VoiceCommand.RESUME) {
    return state === RecordingState.PAUSED;
  }
  if (command === VoiceCommand.RESTART) {
    return (
      state === RecordingState.RECORDING ||
      state === RecordingState.PAUSED ||
      state === RecordingState.STOPPED
    );
  }
  if (command === VoiceCommand.STOP) {
    return state === RecordingState.RECORDING || state === RecordingState.PAUSED;
  }
  if (command === VoiceCommand.REMOVE) {
    return state === RecordingState.RECORDING || state === RecordingState.PAUSED;
  }
  return false;
}

function finalizeStrippedPrefix(beforeText, matchedText) {
  let cleaned = String(beforeText || '').trim();
  if (!cleaned || FILLER_PREFIX_ONLY_RE.test(cleaned)) {
    return '';
  }
  const leadChar = String(matchedText || '')[0];
  if ((leadChar === '.' || leadChar === '!' || leadChar === '?') && !/[.!?]$/.test(cleaned)) {
    cleaned += leadChar;
  }
  return cleaned;
}

/**
 * Detects an explicit multi-word lifecycle command at the tail of a longer utterance
 * (e.g. "...follow up in 5 days. Stop recording.") while avoiding false positives on
 * clinical speech like "stop smoking".
 */
export function detectTrailingLifecycleCommand(transcript) {
  const clean = String(transcript || '').trim();
  if (!clean) return null;

  const direct = detectVoiceCommand(clean);
  if (direct) return direct;

  for (const { command, regex } of TAIL_LIFECYCLE_PATTERNS) {
    const m = clean.match(regex);
    if (m) {
      return { command, raw: m[0].trim(), target: null };
    }
  }

  return null;
}

/**
 * Single-pass Smart Fill command inspector for progressive STT transcripts.
 * During RECORDING, inspects a progressive segment's transcript ONCE for standalone,
 * trailing, or inline lifecycle commands (PAUSE / RESUME / RESTART / STOP / REMOVE)
 * without running a duplicate `_processSpotter` STT pass.
 */
export function inspectProgressiveTranscriptForCommands(transcript, state = RecordingState.RECORDING) {
  const clean = String(transcript || '').trim();
  if (!clean) return null;

  const direct = detectVoiceCommand(clean);
  if (
    direct &&
    direct.command !== VoiceCommand.REMOVE &&
    isVoiceCommandAllowedInState(state, direct.command)
  ) {
    return {
      command: direct.command,
      action: direct.command.toUpperCase(),
      raw: direct.raw,
      target: direct.target || null,
      beforeText: '',
      cleanedText: '',
      afterText: '',
      isStandalone: true,
    };
  }

  if (isVoiceCommandAllowedInState(state, VoiceCommand.RESTART)) {
    INLINE_RESTART_PATTERN.lastIndex = 0;
    let lastRestart = null;
    let match;
    while ((match = INLINE_RESTART_PATTERN.exec(clean)) !== null) {
      lastRestart = match;
    }
    if (lastRestart) {
      const afterText = clean
        .slice(lastRestart.index + lastRestart[0].length)
        .replace(/^[.,;:\s]+/, '')
        .trim();
      const before = clean.slice(0, lastRestart.index).trim();
      return {
        command: VoiceCommand.RESTART,
        action: 'RESTART',
        raw: lastRestart[0].trim(),
        target: null,
        beforeText: '',
        cleanedText: '',
        afterText,
        isStandalone: !before && !afterText,
      };
    }
  }

  for (const { command, regex } of TAIL_LIFECYCLE_PATTERNS) {
    const m = clean.match(regex);
    if (m && isVoiceCommandAllowedInState(state, command)) {
      const cleanedText = finalizeStrippedPrefix(clean.slice(0, m.index), m[0]);
      return {
        command,
        action: command.toUpperCase(),
        raw: m[0].trim(),
        target: null,
        beforeText: cleanedText,
        cleanedText,
        afterText: '',
        isStandalone: cleanedText.length === 0,
      };
    }
  }

  if (isVoiceCommandAllowedInState(state, VoiceCommand.REMOVE)) {
    const rm = clean.match(INLINE_OR_LEADING_REMOVE_RE);
    if (rm) {
      const beforeText = finalizeStrippedPrefix(clean.slice(0, rm.index), rm[0]);
      const { target, afterText } = splitRemoveTargetAndRemainder(rm[1]);
      if (target) {
        const cleanedText = [beforeText, afterText].filter(Boolean).join(' ').trim();
        return {
          command: VoiceCommand.REMOVE,
          action: 'REMOVE',
          raw: rm[0].trim(),
          target,
          beforeText,
          cleanedText,
          afterText,
          isStandalone: cleanedText.length === 0,
        };
      }
    }
  }

  return null;
}

export const spotLifecycleCommandInTranscript = inspectProgressiveTranscriptForCommands;

/**
 * Segments continuous 16kHz microphone PCM frames into discrete utterances using
 * local VAD speech activity flags. Emits candidate PCM windows for local WASM Whisper
 * command spotting when a speech burst finishes with a brief silence gap.
 */
export class OfflineCommandSegmenter {
  constructor(options = {}) {
    this.sampleRate = options.sampleRate || 16000;
    this.preRollSamples = Math.round(((options.preRollMs ?? 320) / 1000) * this.sampleRate);
    this.silenceHangoverSamples = Math.round(((options.silenceHangoverMs ?? 520) / 1000) * this.sampleRate);
    this.minUtteranceSamples = Math.round(((options.minUtteranceMs ?? 200) / 1000) * this.sampleRate);
    this.maxShortCommandSamples = Math.round(((options.maxShortCommandMs ?? 3600) / 1000) * this.sampleRate);
    this.tailWindowSamples = Math.round(((options.tailWindowMs ?? 2600) / 1000) * this.sampleRate);
    this.reset();
  }

  reset() {
    this.preRollFrames = [];
    this.preRollLength = 0;
    this.inSpeech = false;
    this.utteranceFrames = [];
    this.utteranceLength = 0;
    this.speechSamples = 0;
    this.trailingSilenceSamples = 0;
    this.wasTrimmed = false;
  }

  pushFrame(frame16k, isSpeech) {
    if (!frame16k || frame16k.length === 0) return null;
    const copy = new Float32Array(frame16k.length);
    copy.set(frame16k);

    if (!this.inSpeech) {
      if (isSpeech) {
        this.inSpeech = true;
        this.utteranceFrames = [...this.preRollFrames, copy];
        this.utteranceLength = this.preRollLength + copy.length;
        this.speechSamples = copy.length;
        this.trailingSilenceSamples = 0;
        this.preRollFrames = [];
        this.preRollLength = 0;
      } else {
        this.preRollFrames.push(copy);
        this.preRollLength += copy.length;
        while (this.preRollLength > this.preRollSamples && this.preRollFrames.length > 1) {
          const dropped = this.preRollFrames.shift();
          this.preRollLength -= dropped.length;
        }
      }
      return null;
    }

    // Currently inside a speech utterance
    this.utteranceFrames.push(copy);
    this.utteranceLength += copy.length;

    if (isSpeech) {
      this.speechSamples += copy.length;
      this.trailingSilenceSamples = 0;
      // Cap unbounded memory growth on very long continuous monologues by keeping only the latest tailWindow + hangover
      const maxBuffered = this.maxShortCommandSamples + this.tailWindowSamples;
      if (this.utteranceLength > maxBuffered) {
        const keepTarget = this.tailWindowSamples + this.preRollSamples;
        let dropped = 0;
        while (this.utteranceLength - dropped > keepTarget && this.utteranceFrames.length > 1) {
          dropped += this.utteranceFrames.shift().length;
        }
        this.utteranceLength -= dropped;
        this.wasTrimmed = true;
      }
      return null;
    }

    this.trailingSilenceSamples += copy.length;
    if (this.trailingSilenceSamples < this.silenceHangoverSamples) {
      return null;
    }

    // Silence hangover reached -> finalize utterance
    const fullPcm = concatFrames(this.utteranceFrames);
    const totalSpeechSamples = this.speechSamples;
    const wasLong = Boolean(this.wasTrimmed) || totalSpeechSamples > this.maxShortCommandSamples;

    this.wasTrimmed = false;
    this.reset();

    if (totalSpeechSamples < this.minUtteranceSamples) {
      return null;
    }

    if (wasLong) {
      const start = Math.max(0, fullPcm.length - this.tailWindowSamples);
      const tailPcm = fullPcm.slice(start);
      return {
        pcm: tailPcm,
        durationMs: Math.round((tailPcm.length / this.sampleRate) * 1000),
        utteranceSamples: fullPcm.length,
        speechMs: Math.round((totalSpeechSamples / this.sampleRate) * 1000),
        isTailOnly: true,
      };
    }

    return {
      pcm: fullPcm,
      durationMs: Math.round((fullPcm.length / this.sampleRate) * 1000),
      utteranceSamples: fullPcm.length,
      speechMs: Math.round((totalSpeechSamples / this.sampleRate) * 1000),
      isTailOnly: false,
    };
  }
}

function splitChunksAroundRange(chunks, totalSamples, startSample, endSample) {
  const s = Math.max(0, Math.min(totalSamples, startSample));
  const e = Math.max(s, Math.min(totalSamples, endSample));
  const before = [];
  const after = [];
  let pos = 0;

  for (const chunk of chunks) {
    const cStart = pos;
    const cEnd = pos + chunk.length;
    if (cEnd <= s) {
      before.push(chunk);
    } else if (cStart >= e) {
      after.push(chunk);
    } else {
      if (cStart < s) {
        before.push(chunk.subarray(0, s - cStart));
      }
      if (cEnd > e) {
        after.push(chunk.subarray(e - cStart));
      }
    }
    pos = cEnd;
  }

  return {
    beforeChunks: before,
    beforeSamples: s,
    afterChunks: after,
    afterSamples: totalSamples - e,
    removedSamples: e - s,
  };
}

/**
 * Chronological Recorded Audio + Inline Remove Timeline
 * - Supports exact sample-range excision (never deletes clinical speech that arrived after a command!)
 * - Anchors live voice `remove` commands (both during RECORDING and during PAUSED) at their exact
 *   chronological position relative to surrounding audio segments so positional/bulk removes never
 *   delete items dictated AFTER the remove!
 * - Notifies mutation listeners whenever a segment range is excised or split so progressive
 *   background transcription caches are invalidated accurately.
 */
export class RecordedAudioTimeline {
  constructor(options = {}) {
    this.onMutate = typeof options.onMutate === 'function' ? options.onMutate : null;
    this.reset();
  }

  setMutationListener(fn) {
    this.onMutate = typeof fn === 'function' ? fn : null;
  }

  _notifyMutate(evt) {
    if (this.onMutate) {
      try {
        this.onMutate(evt);
      } catch {}
    }
  }

  reset() {
    this.nextSegId = 1;
    this.segmentById = new Map();
    this.items = [];
    this.activeSegment = this._createAudioSegment();
    this.items.push(this.activeSegment);
    this.totalRecordedSamples = 0;
    this.retainedPcmSamples = 0;
    this.compactedPcmSamples = 0;
    this._notifyMutate({ type: 'reset' });
  }

  _createAudioSegment(chunks = [], totalSamples = 0, compactedSamples = 0) {
    const seg = {
      id: this.nextSegId++,
      type: 'audio',
      chunks,
      totalSamples,
      compactedSamples,
      removedOffset: 0,
      splitChild: null,
    };
    this.segmentById.set(seg.id, seg);
    return seg;
  }

  _resolveSegment(segmentId, origStart, origEnd) {
    let seg = this.segmentById.get(segmentId);
    let adjStart = origStart;
    let adjEnd = origEnd;
    while (seg) {
      if (seg.splitChild && adjStart >= seg.splitChild.origSplitEnd) {
        adjStart -= seg.splitChild.origSplitEnd;
        adjEnd -= seg.splitChild.origSplitEnd;
        seg = seg.splitChild.seg;
      } else {
        break;
      }
    }
    if (!seg) return null;
    adjStart = Math.max(0, adjStart - seg.removedOffset);
    adjEnd = Math.max(adjStart, adjEnd - seg.removedOffset);
    return { seg, start: adjStart, end: adjEnd };
  }

  appendFrame(frame16k) {
    if (!frame16k || frame16k.length === 0) {
      return {
        segmentId: this.activeSegment.id,
        endSample: this.activeSegment.totalSamples + this.activeSegment.removedOffset,
        bufferEndSample: this.activeSegment.totalSamples,
      };
    }
    this.activeSegment.chunks.push(frame16k);
    this.activeSegment.totalSamples += frame16k.length;
    this.totalRecordedSamples += frame16k.length;
    this.retainedPcmSamples += frame16k.length;
    return {
      segmentId: this.activeSegment.id,
      endSample: this.activeSegment.totalSamples + this.activeSegment.removedOffset,
      bufferEndSample: this.activeSegment.totalSamples,
    };
  }

  /**
   * Returns a Float32Array slice in current buffer coordinates [bufStart, bufEnd) of a segment.
   */
  sliceSegmentBuffer(segmentId, bufStart, bufEnd) {
    const seg = this.segmentById.get(segmentId);
    if (!seg) return new Float32Array(0);
    const compacted = seg.compactedSamples || 0;
    const relStart = Math.max(0, bufStart - compacted);
    const relEnd = Math.max(relStart, Math.min(bufEnd, seg.totalSamples) - compacted);
    if (relEnd <= relStart) return new Float32Array(0);
    return sliceChunks(seg.chunks, relStart, relEnd);
  }

  /**
   * Frees raw PCM chunks in [seg.compactedSamples, upToBufSample) once progressive transcription
   * has safely cached their text, keeping RAM strictly bounded during long dictation sessions!
   */
  compactPrefix(segmentId, upToBufSample) {
    const seg = this.segmentById.get(segmentId);
    if (!seg) return 0;
    const compacted = seg.compactedSamples || 0;
    const target = Math.min(seg.totalSamples, Math.max(compacted, Math.floor(upToBufSample)));
    let toDrop = target - compacted;
    if (toDrop <= 0) return 0;

    const droppedTotal = toDrop;
    let idx = 0;
    while (idx < seg.chunks.length && toDrop >= seg.chunks[idx].length) {
      toDrop -= seg.chunks[idx].length;
      idx++;
    }
    if (idx > 0) {
      seg.chunks.splice(0, idx);
    }
    if (toDrop > 0 && seg.chunks.length > 0) {
      // Use .slice() (not .subarray()) so the old backing ArrayBuffer is eligible for GC immediately
      seg.chunks[0] = seg.chunks[0].slice(toDrop);
    }

    seg.compactedSamples = target;
    this.retainedPcmSamples = Math.max(0, this.retainedPcmSamples - droppedTotal);
    this.compactedPcmSamples += droppedTotal;
    return droppedTotal;
  }

  /**
   * Excises ONLY [origStart, origEnd) from the given segment without touching samples before or after!
   */
  exciseRange(segmentId, origStart, origEnd) {
    const resolved = this._resolveSegment(segmentId, origStart, origEnd);
    if (!resolved) return 0;
    const { seg } = resolved;
    const compacted = seg.compactedSamples || 0;
    const start = Math.max(compacted, resolved.start);
    const end = Math.max(start, Math.min(seg.totalSamples, resolved.end));
    if (end <= start || seg.totalSamples <= compacted) return 0;

    const relStart = start - compacted;
    const relEnd = end - compacted;
    const relTotal = seg.totalSamples - compacted;
    const { beforeChunks, beforeSamples, afterChunks, afterSamples, removedSamples } =
      splitChunksAroundRange(seg.chunks, relTotal, relStart, relEnd);
    seg.chunks = [...beforeChunks, ...afterChunks];
    seg.totalSamples = compacted + beforeSamples + afterSamples;
    seg.removedOffset += removedSamples;
    this.totalRecordedSamples = Math.max(0, this.totalRecordedSamples - removedSamples);
    this.retainedPcmSamples = Math.max(0, this.retainedPcmSamples - removedSamples);

    this._notifyMutate({
      type: 'excise',
      segmentId: seg.id,
      bufferStart: start,
      bufferEnd: end,
      removedSamples,
    });
    return removedSamples;
  }

  /**
   * Excises a range specified in current segment buffer coordinates [bufStart, bufEnd).
   */
  exciseBufferRange(segmentId, bufStart, bufEnd) {
    const seg = this.segmentById.get(segmentId);
    if (!seg) return 0;
    const offset = seg.removedOffset || 0;
    const safeStart = Math.max(0, Math.min(seg.totalSamples, bufStart));
    const safeEnd = Math.max(safeStart, Math.min(seg.totalSamples, bufEnd));
    if (safeEnd <= safeStart) return 0;
    return this.exciseRange(segmentId, safeStart + offset, safeEnd + offset);
  }

  /**
   * Exports all uncompacted audio samples captured strictly AFTER `bufEnd` in `segmentId`
   * (plus any subsequent audio segments) so inline RESTART preserves post-restart speech!
   */
  exportAudioAfterBufferPoint(segmentId, bufEnd) {
    const seg = this.segmentById.get(segmentId);
    if (!seg) return [];
    const segIdx = this.items.indexOf(seg);
    if (segIdx < 0) return [];
    const out = [];
    const tailInSeg = this.sliceSegmentBuffer(segmentId, bufEnd, seg.totalSamples);
    if (tailInSeg.length > 0) {
      out.push(tailInSeg);
    }
    for (let i = segIdx + 1; i < this.items.length; i++) {
      const item = this.items[i];
      if (item.type === 'audio' && item.totalSamples > (item.compactedSamples || 0)) {
        const chunk = this.sliceSegmentBuffer(item.id, item.compactedSamples || 0, item.totalSamples);
        if (chunk.length > 0) out.push(chunk);
      }
    }
    return out;
  }

  /**
   * Excises everything in `segmentId` from `bufFrom` to the end of the segment AND discards any
   * trailing segments/items captured after `segmentId` (preventing async STT decode races on
   * PAUSE / STOP from leaking post-command audio into the timeline).
   */
  exciseFromBufferPointToEnd(segmentId, bufFrom) {
    const seg = this.segmentById.get(segmentId);
    if (!seg) return 0;
    const segIdx = this.items.indexOf(seg);
    let removedTotal = this.exciseBufferRange(segmentId, bufFrom, Number.MAX_SAFE_INTEGER);

    const discardedSegmentIds = [];
    if (segIdx >= 0 && segIdx < this.items.length - 1) {
      const trailing = this.items.splice(segIdx + 1);
      for (const item of trailing) {
        if (item.type === 'audio') {
          discardedSegmentIds.push(item.id);
          const uncompacted = Math.max(0, item.totalSamples - (item.compactedSamples || 0));
          removedTotal += uncompacted;
          this.totalRecordedSamples = Math.max(0, this.totalRecordedSamples - item.totalSamples);
          this.retainedPcmSamples = Math.max(0, this.retainedPcmSamples - uncompacted);
          this.segmentById.delete(item.id);
        }
      }
      seg.splitChild = null;
      this.activeSegment = seg;
    }

    if (discardedSegmentIds.length > 0 || removedTotal > 0) {
      const safeStart = Math.max(seg.compactedSamples || 0, Math.min(seg.totalSamples, bufFrom));
      this._notifyMutate({
        type: 'excise',
        segmentId: seg.id,
        bufferStart: safeStart,
        bufferEnd: Number.MAX_SAFE_INTEGER,
        removedSamples: removedTotal,
        truncatedTail: true,
        discardedSegmentIds,
      });
    }
    return removedTotal;
  }

  /**
   * Excises a live spoken `remove <target>` utterance during RECORDING and inserts a chronological
   * remove marker right between the pre-remove audio and any post-remove audio!
   */
  insertRemoveAtRange(segmentId, origStart, origEnd, target) {
    const cleanTarget = String(target || '').trim();
    if (!cleanTarget) return false;

    const resolved = this._resolveSegment(segmentId, origStart, origEnd);
    if (!resolved) {
      return this.insertRemoveAtCurrentEnd(cleanTarget);
    }

    const { seg } = resolved;
    const compacted = seg.compactedSamples || 0;
    const start = Math.max(compacted, resolved.start);
    const end = Math.max(start, Math.min(seg.totalSamples, resolved.end));
    const relStart = start - compacted;
    const relEnd = end - compacted;
    const relTotal = seg.totalSamples - compacted;
    const { beforeChunks, beforeSamples, afterChunks, afterSamples, removedSamples } =
      splitChunksAroundRange(seg.chunks, relTotal, relStart, relEnd);

    const segIdx = this.items.indexOf(seg);
    if (segIdx < 0) return this.insertRemoveAtCurrentEnd(cleanTarget);

    // Original segment keeps only pre-remove audio
    seg.chunks = beforeChunks;
    seg.totalSamples = compacted + beforeSamples;
    this.totalRecordedSamples = Math.max(0, this.totalRecordedSamples - removedSamples);
    this.retainedPcmSamples = Math.max(0, this.retainedPcmSamples - removedSamples);

    const removeMarker = { type: 'remove', target: cleanTarget };
    const afterSeg = this._createAudioSegment(afterChunks, afterSamples, 0);
    seg.splitChild = { seg: afterSeg, origSplitEnd: end + seg.removedOffset };

    this.items.splice(segIdx + 1, 0, removeMarker, afterSeg);
    if (this.activeSegment === seg) {
      this.activeSegment = afterSeg;
    }

    this._notifyMutate({
      type: 'split',
      segmentId: seg.id,
      bufferStart: start,
      bufferEnd: end,
      afterSegmentId: afterSeg.id,
      afterSamples,
    });
    return true;
  }

  /**
   * Inserts a chronological remove marker for a range specified in current buffer coordinates.
   */
  insertRemoveAtBufferRange(segmentId, bufStart, bufEnd, target) {
    const seg = this.segmentById.get(segmentId);
    if (!seg) return this.insertRemoveAtCurrentEnd(target);
    const offset = seg.removedOffset || 0;
    return this.insertRemoveAtRange(segmentId, bufStart + offset, bufEnd + offset, target);
  }

  /**
   * Inserts a chronological remove marker at the current pause/end boundary and starts a fresh
   * audio segment for any subsequent speech after Resume.
   */
  insertRemoveAtCurrentEnd(target) {
    const cleanTarget = String(target || '').trim();
    if (!cleanTarget) return false;

    const prevSegId = this.activeSegment.id;
    const removeMarker = { type: 'remove', target: cleanTarget };
    const nextSeg = this._createAudioSegment();
    this.items.push(removeMarker, nextSeg);
    this.activeSegment = nextSeg;

    this._notifyMutate({
      type: 'boundary',
      segmentId: prevSegId,
      afterSegmentId: nextSeg.id,
    });
    return true;
  }

  getTotalRecordedSamples() {
    return this.totalRecordedSamples;
  }

  getRetainedPcmSamples() {
    return this.retainedPcmSamples;
  }

  getCompactedPcmSamples() {
    return this.compactedPcmSamples;
  }

  exportSegmentsWithMeta() {
    const out = [];
    for (const item of this.items) {
      if (item.type === 'remove') {
        out.push({ type: 'remove', target: item.target });
      } else if (item.type === 'audio' && item.totalSamples > 0) {
        out.push({
          type: 'audio',
          segmentId: item.id,
          totalSamples: item.totalSamples,
          compactedSamples: item.compactedSamples || 0,
          pcm: concatFrames(item.chunks),
        });
      }
    }
    return out;
  }

  exportSegments() {
    return this.exportSegmentsWithMeta().map((item) =>
      item.type === 'remove'
        ? { type: 'remove', target: item.target }
        : { type: 'audio', pcm: item.pcm }
    );
  }
}

/**
 * Progressive Background Transcription Coordinator for RecordedAudioTimeline
 * - Detects finalized silence-delimited speech segments during RECORDING so background WASM STT
 *   can decode them BEFORE STOP (leaving only the final tail for post-STOP latency!)
 * - Automatically invalidates any cached/in-flight segment affected by RecordedAudioTimeline
 *   exciseRange() or insertRemoveAtRange() while keeping earlier untouched segments cached!
 */
export class ProgressiveTranscriptionTracker {
  constructor(timeline, options = {}) {
    this.timeline = timeline;
    this.sampleRate = options.sampleRate || 16000;
    this.minSegmentSamples = Math.round(((options.minSegmentMs ?? 3000) / 1000) * this.sampleRate);
    this.minSpeechSamples = Math.round(((options.minSpeechMs ?? 1200) / 1000) * this.sampleRate);
    this.silenceSplitSamples = Math.round(((options.silenceSplitMs ?? 700) / 1000) * this.sampleRate);
    this.maxSegmentSamples = Math.round(((options.maxSegmentMs ?? 15000) / 1000) * this.sampleRate);
    this.hardMaxSamples = Math.round(((options.hardMaxMs ?? 18000) / 1000) * this.sampleRate);
    this.splitOverlapSamples = Math.max(
      0,
      Math.round(((options.splitOverlapMs ?? 0) / 1000) * this.sampleRate)
    );
    this.preRollSamples = Math.max(
      0,
      Math.round(((options.preRollMs ?? 320) / 1000) * this.sampleRate)
    );
    this.commandFlushSilenceSamples =
      options.commandFlushSilenceMs != null
        ? Math.max(0, Math.round((options.commandFlushSilenceMs / 1000) * this.sampleRate))
        : null;
    this.minCommandSpeechSamples = Math.max(
      0,
      Math.round(((options.minCommandSpeechMs ?? 350) / 1000) * this.sampleRate)
    );
    this.compactGuardSamples = Math.round(((options.compactGuardMs ?? 15000) / 1000) * this.sampleRate);

    this.epoch = 0;
    this.nextJobId = 1;
    this.entriesBySegment = new Map(); // segmentId -> Map<jobId, entry>
    this.cursor = null;

    if (this.timeline?.setMutationListener) {
      this.timeline.setMutationListener((evt) => this.handleTimelineMutation(evt));
    }
  }

  reset() {
    this.epoch++;
    this.entriesBySegment.clear();
    this.cursor = null;
  }

  handleTimelineMutation(evt) {
    if (!evt) return;
    if (evt.type === 'reset') {
      this.epoch++;
      this.entriesBySegment.clear();
      this.cursor = null;
      return;
    }

    if (evt.type === 'excise' || evt.type === 'split') {
      const discardedSet = Array.isArray(evt.discardedSegmentIds) && evt.discardedSegmentIds.length > 0
        ? new Set(evt.discardedSegmentIds)
        : null;
      if (discardedSet) {
        for (const discId of discardedSet) {
          const discMap = this.entriesBySegment.get(discId);
          if (discMap) {
            for (const entry of discMap.values()) {
              entry.invalidated = true;
            }
            this.entriesBySegment.delete(discId);
          }
        }
      }

      const segMap = this.entriesBySegment.get(evt.segmentId);
      if (segMap) {
        for (const [jobId, entry] of segMap) {
          // Any cached/in-flight range extending past the excision start is invalidated immediately!
          // Entries strictly before bufferStart (bufEnd <= bufferStart) remain byte-for-byte valid.
          if (entry.bufEnd > evt.bufferStart) {
            entry.invalidated = true;
            segMap.delete(jobId);
          }
        }
        if (segMap.size === 0) {
          this.entriesBySegment.delete(evt.segmentId);
        }
      }

      if (evt.type === 'split') {
        this.maybeCompactSegment(evt.segmentId, { ignoreGuard: true });
        // Move active cursor cleanly to the new post-remove segment
        this.cursor = {
          segmentId: evt.afterSegmentId,
          bufStart: 0,
          firstSpeechSample: null,
          speechSamples: 0,
          trailingSilenceSamples: 0,
          sawSpeech: false,
        };
      } else if (
        this.cursor &&
        (this.cursor.segmentId === evt.segmentId || discardedSet?.has(this.cursor.segmentId))
      ) {
        if (
          discardedSet?.has(this.cursor.segmentId) ||
          evt.truncatedTail ||
          this.cursor.bufStart > evt.bufferStart ||
          (this.cursor.bufStart === evt.bufferStart && this.cursor.sawSpeech)
        ) {
          // Roll cursor back to the end of the last surviving cached entry on this segment
          let safeStart = 0;
          const remaining = this.entriesBySegment.get(evt.segmentId);
          if (remaining) {
            for (const entry of remaining.values()) {
              if (!entry.invalidated && entry.bufEnd > safeStart) {
                safeStart = entry.bufEnd;
              }
            }
          }
          this.cursor = {
            segmentId: evt.segmentId,
            bufStart: safeStart,
            firstSpeechSample: null,
            speechSamples: 0,
            trailingSilenceSamples: 0,
            sawSpeech: false,
          };
        }
      }
      return;
    }

    if (evt.type === 'boundary') {
      this.maybeCompactSegment(evt.segmentId, { ignoreGuard: true });
      this.cursor = {
        segmentId: evt.afterSegmentId,
        bufStart: 0,
        firstSpeechSample: null,
        speechSamples: 0,
        trailingSilenceSamples: 0,
        sawSpeech: false,
      };
    }
  }

  /**
   * Observe a newly appended 16kHz frame on the timeline and return a finalized progressive
   * transcription job `{ jobId, epoch, segmentId, bufStart, bufEnd, pcm }` if a natural
   * silence-delimited boundary was reached.
   */
  observeFrame(frameRef, frameLength, isSpeech) {
    if (!frameRef || !frameLength) return null;
    const { segmentId, bufferEndSample } = frameRef;

    if (!this.cursor || this.cursor.segmentId !== segmentId) {
      this.cursor = {
        segmentId,
        bufStart: Math.max(0, bufferEndSample - frameLength),
        firstSpeechSample: null,
        speechSamples: 0,
        trailingSilenceSamples: 0,
        sawSpeech: false,
      };
    }

    const c = this.cursor;
    if (isSpeech) {
      if (!c.sawSpeech) {
        c.sawSpeech = true;
        c.firstSpeechSample = Math.max(c.bufStart, bufferEndSample - frameLength);
      }
      c.speechSamples += frameLength;
      c.trailingSilenceSamples = 0;
    } else if (c.sawSpeech) {
      c.trailingSilenceSamples += frameLength;
    } else {
      c.trailingSilenceSamples += frameLength;
      // Fold long pure-silence runs (e.g. pausing to examine patient) into a zero-cost empty cached span
      // so leading dead air never inflates the next speech segment or triggers premature mid-word cuts!
      const pureSilenceSpan = bufferEndSample - c.bufStart;
      const keepPreRoll = Math.max(
        this.preRollSamples,
        Math.min(Math.round(0.5 * this.sampleRate), Math.floor(this.minSegmentSamples / 4))
      );
      if (pureSilenceSpan >= this.maxSegmentSamples && pureSilenceSpan > keepPreRoll + 800) {
        const silEnd = bufferEndSample - keepPreRoll;
        const entry = {
          jobId: this.nextJobId++,
          epoch: this.epoch,
          segmentId,
          bufStart: c.bufStart,
          bufEnd: silEnd,
          status: 'completed',
          text: '',
          latencyMs: 0,
          durationSec: +((silEnd - c.bufStart) / this.sampleRate).toFixed(2),
          invalidated: false,
          promise: null,
        };
        let segMap = this.entriesBySegment.get(segmentId);
        if (!segMap) {
          segMap = new Map();
          this.entriesBySegment.set(segmentId, segMap);
        }
        segMap.set(entry.jobId, entry);
        c.bufStart = silEnd;
        c.trailingSilenceSamples = keepPreRoll;
        c.overlapSamples = 0;
        this.maybeCompactSegment(segmentId);
      }
    }

    const spanSamples = bufferEndSample - c.bufStart;
    const activeSpeechSpan = c.sawSpeech && c.firstSpeechSample !== null ? bufferEndSample - c.firstSpeechSample : 0;

    const silenceReady =
      c.sawSpeech &&
      c.speechSamples >= this.minSpeechSamples &&
      spanSamples >= this.minSegmentSamples &&
      c.trailingSilenceSamples >= this.silenceSplitSamples;

    const commandFlushReady =
      this.commandFlushSilenceSamples !== null &&
      c.sawSpeech &&
      c.speechSamples >= this.minCommandSpeechSamples &&
      c.trailingSilenceSamples >= this.commandFlushSilenceSamples;

    const softMaxReady =
      c.sawSpeech &&
      c.speechSamples >= this.minSpeechSamples &&
      activeSpeechSpan >= this.maxSegmentSamples &&
      !isSpeech;

    const hardMaxReady =
      c.sawSpeech &&
      c.speechSamples >= this.minSpeechSamples &&
      activeSpeechSpan >= this.hardMaxSamples;

    if (!silenceReady && !commandFlushReady && !softMaxReady && !hardMaxReady) {
      return null;
    }

    const isNaturalPause = silenceReady || commandFlushReady;
    const bufStart = c.bufStart;
    const bufEnd = bufferEndSample;
    const pcm = this.timeline.sliceSegmentBuffer(segmentId, bufStart, bufEnd);
    if (pcm.length < 800) {
      return null;
    }

    const prevOverlapSamples = Number(c.overlapSamples || 0);
    const forcedSplit = !isNaturalPause;
    const entry = {
      jobId: this.nextJobId++,
      epoch: this.epoch,
      segmentId,
      bufStart,
      bufEnd,
      firstSpeechSample: c.firstSpeechSample,
      overlapSamples: prevOverlapSamples,
      hasOverlapPrefix: prevOverlapSamples > 0,
      forcedSplit,
      status: 'pending',
      text: '',
      latencyMs: 0,
      durationSec: +(pcm.length / this.sampleRate).toFixed(2),
      invalidated: false,
      promise: null,
    };

    let segMap = this.entriesBySegment.get(segmentId);
    if (!segMap) {
      segMap = new Map();
      this.entriesBySegment.set(segmentId, segMap);
    }
    segMap.set(entry.jobId, entry);

    const nextOverlap =
      forcedSplit && this.splitOverlapSamples > 0
        ? Math.min(this.splitOverlapSamples, Math.max(0, bufEnd - bufStart - 800))
        : 0;

    // Advance cursor cleanly for subsequent speech (retaining 150ms overlap on forced splits)
    this.cursor = {
      segmentId,
      bufStart: bufEnd - nextOverlap,
      overlapSamples: nextOverlap,
      firstSpeechSample: null,
      speechSamples: 0,
      trailingSilenceSamples: 0,
      sawSpeech: false,
    };

    return { ...entry, pcm };
  }

  attachJobPromise(segmentId, jobId, promise) {
    const entry = this.entriesBySegment.get(segmentId)?.get(jobId);
    if (entry && !entry.invalidated) {
      entry.promise = promise;
    }
  }

  completeJob(segmentId, jobId, epoch, result) {
    if (epoch !== this.epoch) return false;
    const entry = this.entriesBySegment.get(segmentId)?.get(jobId);
    if (!entry || entry.invalidated) return false;
    entry.status = 'completed';
    entry.text = String(result?.text || '').trim();
    entry.latencyMs = Number(result?.latencyMs || 0);
    entry.durationSec = Number(result?.durationSec || entry.durationSec);
    this.maybeCompactSegment(segmentId);
    return true;
  }

  /**
   * Compacts raw PCM prefix in RecordedAudioTimeline for all contiguous completed progressive
   * segments safely behind the live command-excision guard window.
   */
  maybeCompactSegment(segmentId, { ignoreGuard = false } = {}) {
    if (!this.timeline || typeof this.timeline.compactPrefix !== 'function') return 0;
    const seg = this.timeline.segmentById?.get(segmentId);
    if (!seg) return 0;
    const segMap = this.entriesBySegment.get(segmentId);
    if (!segMap || segMap.size === 0) return 0;

    const compacted = seg.compactedSamples || 0;
    const isActive = this.timeline.activeSegment === seg;
    const maxAllowedEnd =
      isActive && !ignoreGuard
        ? Math.max(compacted, seg.totalSamples - this.compactGuardSamples)
        : seg.totalSamples;
    if (maxAllowedEnd <= compacted) return 0;

    const completed = Array.from(segMap.values())
      .filter((e) => !e.invalidated && e.status === 'completed' && e.bufEnd > compacted && e.bufEnd <= maxAllowedEnd)
      .sort((a, b) => a.bufStart - b.bufStart);

    let coveredUpTo = compacted;
    for (const entry of completed) {
      if (entry.bufStart <= coveredUpTo && entry.bufEnd > coveredUpTo) {
        coveredUpTo = entry.bufEnd;
      } else if (entry.bufStart > coveredUpTo) {
        break;
      }
    }

    if (coveredUpTo > compacted) {
      return this.timeline.compactPrefix(segmentId, coveredUpTo);
    }
    return 0;
  }

  getStats() {
    let completedSegments = 0;
    let pendingSegments = 0;
    for (const segMap of this.entriesBySegment.values()) {
      for (const entry of segMap.values()) {
        if (entry.invalidated) continue;
        if (entry.status === 'completed') completedSegments++;
        else if (entry.status === 'pending') pendingSegments++;
      }
    }
    return { completedSegments, pendingSegments };
  }

  failJob(segmentId, jobId) {
    const segMap = this.entriesBySegment.get(segmentId);
    if (!segMap) return;
    const entry = segMap.get(jobId);
    if (entry) {
      entry.invalidated = true;
      segMap.delete(jobId);
    }
  }

  /**
   * Awaits any in-flight still-valid progressive jobs (bounded timeout) before building post-STOP plan.
   */
  async settleInFlight(timeoutMs = 1500) {
    const pending = [];
    for (const segMap of this.entriesBySegment.values()) {
      for (const entry of segMap.values()) {
        if (!entry.invalidated && entry.status === 'pending' && entry.promise) {
          pending.push(entry.promise.catch(() => {}));
        }
      }
    }
    if (pending.length === 0) return;
    let timer = null;
    try {
      await Promise.race([
        Promise.all(pending),
        new Promise((r) => {
          timer = setTimeout(r, timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  /**
   * Builds the exact chronological post-STOP transcription plan from exported timeline segments,
   * reusing all valid completed progressive segments and scheduling ONLY uncovered tails/gaps!
   */
  buildPostStopPlan(timelineSegmentsWithMeta) {
    const plan = [];
    let reusedSegments = 0;
    let reusedSamples = 0;
    let remainingSamples = 0;

    for (const seg of timelineSegmentsWithMeta) {
      if (seg.type === 'remove') {
        plan.push({ type: 'remove', target: seg.target });
        continue;
      }
      const compacted = Number(seg.compactedSamples || 0);
      const totalSamples = Number(seg.totalSamples ?? (compacted + (seg.pcm?.length || 0)));
      if (seg.type !== 'audio' || totalSamples < 800) {
        continue;
      }

      const segMap = this.entriesBySegment.get(seg.segmentId);
      const validCached = segMap
        ? Array.from(segMap.values())
            .filter(
              (e) =>
                !e.invalidated &&
                e.status === 'completed' &&
                e.bufStart >= 0 &&
                e.bufEnd > e.bufStart &&
                e.bufEnd <= totalSamples
            )
            .sort((a, b) => a.bufStart - b.bufStart)
        : [];

      const sliceFromTail = (startBuf, endBuf) => {
        if (!seg.pcm || seg.pcm.length === 0) return new Float32Array(0);
        const relStart = Math.max(0, startBuf - compacted);
        const relEnd = Math.min(seg.pcm.length, Math.max(relStart, endBuf - compacted));
        if (relEnd <= relStart) return new Float32Array(0);
        return relStart === 0 && relEnd === seg.pcm.length ? seg.pcm : seg.pcm.subarray(relStart, relEnd);
      };

      let pos = 0;
      let lastEntry = null;
      for (const entry of validCached) {
        if (entry.bufEnd <= pos) continue; // already completely covered
        if (entry.bufStart < pos && !entry.hasOverlapPrefix) {
          continue; // safety guard against unexpected overlap
        }
        if (entry.bufStart - pos >= 800) {
          const gapStart =
            lastEntry?.forcedSplit && this.splitOverlapSamples > 0 && pos >= this.splitOverlapSamples + compacted
              ? pos - this.splitOverlapSamples
              : pos;
          const gapPcm = sliceFromTail(gapStart, entry.bufStart);
          if (gapPcm.length >= 800) {
            plan.push({
              type: 'transcribe_pcm',
              pcm: gapPcm,
              hasOverlapPrefix: gapStart < pos,
              previousText: gapStart < pos ? lastEntry?.text || '' : '',
            });
            remainingSamples += entry.bufStart - pos;
          }
        }
        const effectiveSamples =
          entry.bufStart < pos ? entry.bufEnd - pos : entry.bufEnd - entry.bufStart;
        plan.push({
          type: 'cached_text',
          text: entry.text,
          durationSec: entry.durationSec,
          samples: effectiveSamples,
          forcedSplit: Boolean(entry.forcedSplit),
        });
        reusedSegments++;
        reusedSamples += effectiveSamples;
        pos = entry.bufEnd;
        lastEntry = entry;
      }

      if (totalSamples - pos >= 800) {
        const tailStart =
          lastEntry?.forcedSplit && this.splitOverlapSamples > 0 && pos >= this.splitOverlapSamples + compacted
            ? pos - this.splitOverlapSamples
            : pos;
        const tailPcm = sliceFromTail(tailStart, totalSamples);
        if (tailPcm.length >= 800) {
          plan.push({
            type: 'transcribe_pcm',
            pcm: tailPcm,
            hasOverlapPrefix: tailStart < pos,
            previousText: tailStart < pos ? lastEntry?.text || '' : '',
          });
          remainingSamples += totalSamples - pos;
        }
      }
    }

    return {
      plan,
      reusedSegments,
      reusedSamples,
      remainingSamples,
    };
  }
}
