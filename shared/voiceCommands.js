/**
 * Voice Command State Machine & Command Phrase Parser
 * Supports: start, pause, resume, restart, stop, remove
 * Pure ESM - runs in browser extension and Node.js tests with zero dependencies.
 */

export const RecordingState = Object.freeze({
  IDLE: 'IDLE',
  RECORDING: 'RECORDING',
  PAUSED: 'PAUSED',
  PROCESSING: 'PROCESSING',
  STOPPED: 'STOPPED',
});

export const VoiceCommand = Object.freeze({
  START: 'start',
  PAUSE: 'pause',
  RESUME: 'resume',
  RESTART: 'restart',
  STOP: 'stop',
  REMOVE: 'remove',
});

const LIFECYCLE_PATTERNS = [
  { command: VoiceCommand.RESTART, regex: /\b(?:hey\s+assistant\s+|assistant\s+|oosai\s+|doctor\s+assistant\s+)?(?:restart|start\s+over|reset)\s*(?:recording|dictation|session)?\b/i },
  { command: VoiceCommand.RESUME, regex: /\b(?:hey\s+assistant\s+|assistant\s+|oosai\s+|doctor\s+assistant\s+)?(?:resume|continue|unpause)\s*(?:recording|dictation|session)?\b/i },
  { command: VoiceCommand.PAUSE, regex: /\b(?:hey\s+assistant\s+|assistant\s+|oosai\s+|doctor\s+assistant\s+)?(?:pause|hold)\s*(?:recording|dictation|session)?\b/i },
  { command: VoiceCommand.STOP, regex: /\b(?:hey\s+assistant\s+|assistant\s+|oosai\s+|doctor\s+assistant\s+)?(?:stop|end|finish)\s*(?:recording|dictation|session)?\b/i },
  { command: VoiceCommand.START, regex: /\b(?:hey\s+assistant\s+|assistant\s+|oosai\s+|doctor\s+assistant\s+)?(?:start|begin)\s*(?:recording|dictation|session)?\b/i },
];

const STANDALONE_COMMAND_PATTERNS = [
  { command: VoiceCommand.RESTART, regex: /^(?:okay\s+|ok\s+|please\s+|hey\s+assistant\s+|assistant\s+|oosai\s+)?(?:restart|start\s+over|reset)(?:\s+(?:recording|dictation|session))?[.!?,;\s]*$/i },
  { command: VoiceCommand.RESUME, regex: /^(?:okay\s+|ok\s+|please\s+|hey\s+assistant\s+|assistant\s+|oosai\s+)?(?:resume|continue|unpause)(?:\s+(?:recording|dictation|session))?[.!?,;\s]*$/i },
  { command: VoiceCommand.PAUSE, regex: /^(?:okay\s+|ok\s+|please\s+|hey\s+assistant\s+|assistant\s+|oosai\s+)?(?:pause|hold)(?:\s+(?:recording|dictation|session))?[.!?,;\s]*$/i },
  { command: VoiceCommand.STOP, regex: /^(?:okay\s+|ok\s+|please\s+|hey\s+assistant\s+|assistant\s+|oosai\s+)?(?:stop|end|finish)(?:\s+(?:recording|dictation|session))?[.!?,;\s]*$/i },
  { command: VoiceCommand.START, regex: /^(?:okay\s+|ok\s+|please\s+|hey\s+assistant\s+|assistant\s+|oosai\s+)?(?:start|begin)(?:\s+(?:recording|dictation|session))?[.!?,;\s]*$/i },
];

const REMOVE_PHRASE_REGEX = /^(?:actually\s+|sorry\s+|wait\s+|please\s+|okay\s+|ok\s+)?(?:remove|delete|cancel|scratch|clear|omit|drop)\s+(.+?)[.!?,;\s]*$/i;

/**
 * Detect whether a short utterance (from live command spotting) is a voice command.
 */
export function detectVoiceCommand(utterance) {
  const clean = String(utterance || '').trim();
  if (!clean) return null;

  for (const { command, regex } of STANDALONE_COMMAND_PATTERNS) {
    if (regex.test(clean)) {
      return { command, raw: clean, target: null };
    }
  }

  const removeMatch = clean.match(REMOVE_PHRASE_REGEX);
  if (removeMatch) {
    return {
      command: VoiceCommand.REMOVE,
      raw: clean,
      target: removeMatch[1].trim(),
    };
  }

  return null;
}

/**
 * Strip boundary lifecycle command phrases ("start recording", "stop recording", "pause", "resume", "restart")
 * from a full consultation transcript so they never pollute clinical fields.
 * Also handles inline "restart recording" by discarding all dictated text before the restart!
 */
export function preprocessTranscriptCommands(transcript) {
  const raw = String(transcript || '').trim();
  if (!raw) {
    return { cleanedText: '', detectedCommands: [], restarted: false };
  }

  const detectedCommands = [];
  let text = raw;
  let restarted = false;

  // If "restart recording" / "restart dictation" / "start over" appears mid-transcript,
  // discard everything dictated prior to the last restart command.
  const restartGlobal = /\b(?:(?:okay|ok|please|assistant|oosai)\s+)?(?:restart\s+(?:recording|dictation|session)|start\s+over)\b[.!?,;\s]*/gi;
  let lastRestartEnd = -1;
  let match;
  while ((match = restartGlobal.exec(text)) !== null) {
    lastRestartEnd = match.index + match[0].length;
    detectedCommands.push({ command: VoiceCommand.RESTART, raw: match[0].trim() });
  }
  if (lastRestartEnd >= 0) {
    text = text.slice(lastRestartEnd).trim();
    restarted = true;
  }

  // Strip leading start command (e.g. "Start recording. Blood pressure...")
  const leadingStart = /^(?:(?:okay|ok|please|hey\s+assistant|assistant|oosai)\s+)?(?:start|begin)(?:\s+(?:recording|dictation|session))?\b[.!?,;:\s]*/i;
  const startMatch = text.match(leadingStart);
  if (startMatch) {
    detectedCommands.push({ command: VoiceCommand.START, raw: startMatch[0].trim() });
    text = text.slice(startMatch[0].length).trim();
  }

  // Strip trailing stop command (e.g. "...follow up in 5 days. Stop recording.")
  const trailingStop = /[\s.!?,;]*(?:(?:okay|ok|please|hey\s+assistant|assistant|oosai)\s+)?(?:stop|end|finish)(?:\s+(?:recording|dictation|session))?[.!?,;\s]*$/i;
  const stopMatch = text.match(trailingStop);
  if (stopMatch && stopMatch[0].trim().length > 0) {
    detectedCommands.push({ command: VoiceCommand.STOP, raw: stopMatch[0].trim() });
    text = text.slice(0, text.length - stopMatch[0].length).trim();
  }

  // Strip standalone pause/resume phrases inside transcript (plus explicit multi-word forms after commas/spaces)
  const inlinePauseResume = /(?:^|[.!?;]\s*)(?:(?:okay|ok|please|assistant|oosai)\s+)?(?:pause|resume|continue|unpause)(?:\s+(?:recording|dictation|session))?(?=[.!?,;\s]|$)|(?:^|[.!?,;\s])(?:(?:okay|ok|please|assistant|oosai)\s+)?(?:pause|resume|unpause)\s+(?:recording|dictation|session)(?=[.!?,;\s]|$)/gi;
  text = text.replace(inlinePauseResume, (m) => {
    const cmd = /pause/i.test(m) && !/unpause/i.test(m) ? VoiceCommand.PAUSE : VoiceCommand.RESUME;
    detectedCommands.push({ command: cmd, raw: m.trim() });
    return '. ';
  });

  // Clean up redundant punctuation
  text = text.replace(/\s+/g, ' ').replace(/^[.,;:\s]+/, '').trim();

  return { cleanedText: text, detectedCommands, restarted };
}

/**
 * Recording Session State Machine
 */
export class VoiceSessionController {
  constructor(onTransition = null) {
    this.state = RecordingState.IDLE;
    this.startedAt = null;
    this.pausedAt = null;
    this.totalPausedMs = 0;
    this.history = [];
    this.inlineRemoves = [];
    this.onTransition = typeof onTransition === 'function' ? onTransition : () => {};
  }

  canExecute(command) {
    switch (command) {
      case VoiceCommand.START:
        return this.state === RecordingState.IDLE || this.state === RecordingState.STOPPED;
      case VoiceCommand.PAUSE:
        return this.state === RecordingState.RECORDING;
      case VoiceCommand.RESUME:
        return this.state === RecordingState.PAUSED;
      case VoiceCommand.RESTART:
        return [RecordingState.RECORDING, RecordingState.PAUSED, RecordingState.STOPPED].includes(this.state);
      case VoiceCommand.STOP:
        return this.state === RecordingState.RECORDING || this.state === RecordingState.PAUSED;
      case VoiceCommand.REMOVE:
        return this.state === RecordingState.RECORDING || this.state === RecordingState.PAUSED || this.state === RecordingState.STOPPED;
      default:
        return false;
    }
  }

  dispatch(command, payload = {}) {
    const prev = this.state;
    const now = Date.now();

    if (!this.canExecute(command)) {
      return {
        accepted: false,
        reason: `Command "${command}" is not allowed in state "${prev}"`,
        prevState: prev,
        state: this.state,
      };
    }

    let action = command;
    switch (command) {
      case VoiceCommand.START:
        this.state = RecordingState.RECORDING;
        this.startedAt = now;
        this.pausedAt = null;
        this.totalPausedMs = 0;
        this.inlineRemoves = [];
        break;
      case VoiceCommand.PAUSE:
        this.state = RecordingState.PAUSED;
        this.pausedAt = now;
        break;
      case VoiceCommand.RESUME:
        if (this.pausedAt) {
          this.totalPausedMs += now - this.pausedAt;
          this.pausedAt = null;
        }
        this.state = RecordingState.RECORDING;
        break;
      case VoiceCommand.RESTART:
        this.state = RecordingState.RECORDING;
        this.startedAt = now;
        this.pausedAt = null;
        this.totalPausedMs = 0;
        this.inlineRemoves = [];
        break;
      case VoiceCommand.STOP:
        if (this.pausedAt) {
          this.totalPausedMs += now - this.pausedAt;
          this.pausedAt = null;
        }
        this.state = RecordingState.PROCESSING;
        break;
      case VoiceCommand.REMOVE:
        if (payload?.target) {
          this.inlineRemoves.push({
            target: String(payload.target).trim(),
            anchoredInTimeline: Boolean(payload?.anchoredInTimeline),
            at: now,
          });
        }
        break;
    }

    const event = {
      command: action,
      prevState: prev,
      state: this.state,
      timestamp: now,
      payload,
    };
    this.history.push(event);
    this.onTransition(event);

    return { accepted: true, ...event };
  }

  markProcessingComplete() {
    if (this.state === RecordingState.PROCESSING) {
      const prev = this.state;
      this.state = RecordingState.STOPPED;
      this.onTransition({ command: 'processed', prevState: prev, state: this.state, timestamp: Date.now() });
    }
  }

  reset() {
    const prev = this.state;
    this.state = RecordingState.IDLE;
    this.startedAt = null;
    this.pausedAt = null;
    this.totalPausedMs = 0;
    this.inlineRemoves = [];
    if (prev !== RecordingState.IDLE) {
      this.onTransition({ command: 'reset', prevState: prev, state: this.state, timestamp: Date.now() });
    }
  }

  getActiveDurationMs() {
    if (!this.startedAt) return 0;
    const end = this.pausedAt || Date.now();
    return Math.max(0, end - this.startedAt - this.totalPausedMs);
  }

  getSnapshot() {
    return {
      state: this.state,
      startedAt: this.startedAt,
      activeDurationMs: this.getActiveDurationMs(),
      inlineRemoves: [...this.inlineRemoves],
      history: [...this.history],
    };
  }
}

export { LIFECYCLE_PATTERNS };
