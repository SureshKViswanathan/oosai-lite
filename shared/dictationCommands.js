/**
 * General-Purpose Dictation Spoken Command Parser & Edit Planner
 * Pure ESM — zero dependencies, runs in content script, offscreen, and Node unit tests.
 *
 * Supported spoken commands:
 *   - "new line"       -> newline (\n)
 *   - "new paragraph"  -> double newline (\n\n)
 *   - "full stop" / "period" -> "." (with medical/English false-positive guard on "period")
 *   - "comma"          -> ","
 *   - "question mark"  -> "?"
 *   - "scratch that"   -> remove the last inserted phrase
 *   - "stop dictation" (and "stop recording") -> stop active dictation session
 */

import { applyTermCorrections } from './termCorrections.js';

export const DictationActionType = Object.freeze({
  TEXT: 'text',
  PUNCTUATION: 'punctuation',
  NEWLINE: 'newline',
  SCRATCH: 'scratch',
  STOP: 'stop',
});

// Words immediately before "period" that indicate English/clinical noun usage, NOT punctuation.
const PERIOD_FALSE_PRE_RE =
  /\b(?:a|the|this|that|each|every|her|his|my|their|its|last|next|first|second|third|normal|irregular|missed|heavy|delayed|late|early|monthly|for|during|after|before|over|within|menstrual|latency|latent|silent|incubation|prodromal|convalescent|recovery|follow[\s-]?up|refractory|grace|time|post[\s-]?op|postoperative|postpartum|gestation|gestational|waiting|observation|short|long|brief|extended|prolonged|recent|initial|same|\d+[\s-]?(?:day|week|month|year|hour|minute)s?)\s*$/i;

// Words immediately after "period" that indicate noun usage (not sentence-ending punctuation).
// Note: avoid blocking sentence starters like "Is there..." or "In the..."!
const PERIOD_FALSE_POST_RE =
  /^\s*(?:of|pain|cramps|bleeding|history|lasted|between|started|ended|began|stopped|was|were|regular|irregular|absent|missed|delayed)\b/i;

const COMMAND_SPECS = [
  { pattern: '(?:new|neu)[\\s-]*paragraph', type: DictationActionType.NEWLINE, count: 2, name: 'new paragraph' },
  { pattern: 'new\\s+line', type: DictationActionType.NEWLINE, count: 1, name: 'new line' },
  { pattern: 'full[\\s-]+stop', type: DictationActionType.PUNCTUATION, char: '.', name: 'full stop' },
  { pattern: 'question[\\s-]+mark', type: DictationActionType.PUNCTUATION, char: '?', name: 'question mark' },
  { pattern: 'scratch\\s+that', type: DictationActionType.SCRATCH, name: 'scratch that' },
  { pattern: 'stop[\\s-]*(?:[dt]ictation|recording)', type: DictationActionType.STOP, name: 'stop dictation' },
  { pattern: 'comma', type: DictationActionType.PUNCTUATION, char: ',', name: 'comma' },
  { pattern: 'period', type: DictationActionType.PUNCTUATION, char: '.', name: 'period', checkPeriodGuard: true },
];

const COMBINED_CMD_RE = new RegExp(
  `(?<![A-Za-z0-9])(${COMMAND_SPECS.map((s) => s.pattern).join('|')})(?![A-Za-z0-9])`,
  'gi'
);

function classifyCommand(matchedText) {
  const lower = matchedText.toLowerCase().replace(/[\s-]+/g, ' ').trim();
  if (/^(?:new|neu)\s*paragraph$/.test(lower)) return COMMAND_SPECS[0];
  if (lower === 'new line') return COMMAND_SPECS[1];
  if (lower === 'full stop') return COMMAND_SPECS[2];
  if (lower === 'question mark') return COMMAND_SPECS[3];
  if (lower === 'scratch that') return COMMAND_SPECS[4];
  if (/^stop\s*(?:[dt]ictation|recording)$/.test(lower)) return COMMAND_SPECS[5];
  if (lower === 'comma') return COMMAND_SPECS[6];
  if (lower === 'period') return COMMAND_SPECS[7];
  return null;
}

function shouldSkipPeriodCommand(raw, matchStart, matchEnd) {
  const before = raw.slice(Math.max(0, matchStart - 48), matchStart);
  const after = raw.slice(matchEnd, Math.min(raw.length, matchEnd + 36));
  // Strip any stray comma/space right before "period" only when checking phrase context?
  // No: if Whisper emitted a pause comma/period before "period" (e.g. "Lungs are clear. Period."),
  // `before` ends with "." or "," so PERIOD_FALSE_PRE_RE won't match — it's definitely a command!
  if (PERIOD_FALSE_PRE_RE.test(before)) return true;
  if (PERIOD_FALSE_POST_RE.test(after)) return true;
  return false;
}

function stripWhisperNoiseAroundCommand(text, { trimTrailingPunct = false, trimLeadingPunct = false } = {}) {
  let out = text;
  if (trimLeadingPunct) {
    // Whisper often writes "New line. The heart" or "Comma, normal" -> drop the redundant delimiter after the command
    out = out.replace(/^[\s.,;:!?]+/, '');
  }
  if (trimTrailingPunct) {
    // Whisper often writes "Lungs are clear. Full stop." -> drop Whisper's auto-period/comma before our explicit command
    out = out.replace(/[\s.,;:]+$/, '');
  }
  return out.replace(/\s+/g, ' ').trim();
}

/**
 * Parses a raw Whisper transcript chunk into an ordered list of dictation actions
 * and applies medical/radiology term corrections to every text action.
 */
export function parseDictationCommands(rawTranscript, { termCorrections = [] } = {}) {
  const raw = String(rawTranscript ?? '').replace(/\s+/g, ' ').trim();
  if (!raw) {
    return { actions: [], hasStopCommand: false, commandCount: 0, correctionCount: 0 };
  }

  const rawTokens = [];
  let cursor = 0;
  let match;
  COMBINED_CMD_RE.lastIndex = 0;

  while ((match = COMBINED_CMD_RE.exec(raw)) !== null) {
    const spec = classifyCommand(match[1]);
    if (!spec) continue;
    if (spec.checkPeriodGuard && shouldSkipPeriodCommand(raw, match.index, match.index + match[0].length)) {
      continue;
    }

    if (match.index > cursor) {
      rawTokens.push({ kind: 'raw_text', value: raw.slice(cursor, match.index) });
    }
    rawTokens.push({ kind: 'cmd', spec, raw: match[0] });
    cursor = match.index + match[0].length;
  }

  if (cursor < raw.length) {
    rawTokens.push({ kind: 'raw_text', value: raw.slice(cursor) });
  }

  const actions = [];
  let hasStopCommand = false;
  let commandCount = 0;
  let correctionCount = 0;

  for (let i = 0; i < rawTokens.length; i++) {
    const tok = rawTokens[i];
    if (tok.kind === 'raw_text') {
      const prevWasCmd = i > 0 && rawTokens[i - 1].kind === 'cmd';
      const nextCmd = i + 1 < rawTokens.length && rawTokens[i + 1].kind === 'cmd' ? rawTokens[i + 1].spec : null;
      const trimTrailingPunct = Boolean(
        nextCmd &&
          (nextCmd.type === DictationActionType.PUNCTUATION ||
            nextCmd.type === DictationActionType.STOP ||
            nextCmd.type === DictationActionType.NEWLINE)
      );
      const cleaned = stripWhisperNoiseAroundCommand(tok.value, {
        trimLeadingPunct: prevWasCmd,
        trimTrailingPunct,
      });
      if (!cleaned) continue;

      const corrected =
        Array.isArray(termCorrections) && termCorrections.length > 0
          ? applyTermCorrections(cleaned, termCorrections)
          : { text: cleaned, appliedCount: 0 };
      correctionCount += corrected.appliedCount;
      if (corrected.text) {
        actions.push({ type: DictationActionType.TEXT, text: corrected.text });
      }
      continue;
    }

    // Command token
    commandCount++;
    const spec = tok.spec;
    if (spec.type === DictationActionType.STOP) {
      hasStopCommand = true;
      actions.push({ type: DictationActionType.STOP });
      // Stop processing any trailing filler after "stop dictation"
      break;
    } else if (spec.type === DictationActionType.NEWLINE) {
      actions.push({ type: DictationActionType.NEWLINE, count: spec.count });
    } else if (spec.type === DictationActionType.PUNCTUATION) {
      actions.push({ type: DictationActionType.PUNCTUATION, char: spec.char });
    } else if (spec.type === DictationActionType.SCRATCH) {
      actions.push({ type: DictationActionType.SCRATCH });
    }
  }

  return { actions, hasStopCommand, commandCount, correctionCount };
}

function shouldCapitalizeNext(beforeText) {
  if (!beforeText) return true;
  if (/(?:^|\n)[ \t]*$/.test(beforeText)) return true;
  if (/[.!?][ \t]*$/.test(beforeText)) return true;
  return false;
}

function capitalizeInitialLetter(str) {
  if (!str) return str;
  // Don't disturb leading acronyms/symbols or already-uppercase starts
  if (/^[a-z]/.test(str)) {
    return str[0].toUpperCase() + str.slice(1);
  }
  return str;
}

/**
 * Computes the exact cursor-relative text edit for a single dictation action.
 * Pure function — maintains smart spacing, punctuation replacement (no ".." or " ."),
 * sentence-start capitalization, and scratch-that history.
 */
export function computeTextEditPlan(beforeCursorText, action, historyStack = [], { singleLine = false } = {}) {
  const before = String(beforeCursorText ?? '');

  if (!action || action.type === DictationActionType.STOP) {
    return { op: 'noop' };
  }

  if (action.type === DictationActionType.SCRATCH) {
    if (!Array.isArray(historyStack) || historyStack.length === 0) {
      return { op: 'noop', reason: 'EMPTY_HISTORY' };
    }
    const last = historyStack[historyStack.length - 1];
    if (!last || !last.insertedText) {
      return { op: 'noop', reason: 'EMPTY_HISTORY' };
    }
    return {
      op: 'scratch',
      deleteCount: last.insertedText.length,
      expectedText: last.insertedText,
    };
  }

  if (action.type === DictationActionType.NEWLINE) {
    if (singleLine) {
      // Single-line <input> strips "\n"; normalize spoken line break to a single separator space if needed
      if (!before || /\s$/.test(before)) {
        return { op: 'noop' };
      }
      return {
        op: 'insert',
        deleteBeforeCount: 0,
        text: ' ',
        recordInHistory: true,
      };
    }
    const trailingSpaces = /[ \t]+$/.exec(before)?.[0]?.length || 0;
    const text = action.count >= 2 ? '\n\n' : '\n';
    return {
      op: 'insert',
      deleteBeforeCount: trailingSpaces,
      text,
      recordInHistory: true,
    };
  }

  if (action.type === DictationActionType.PUNCTUATION) {
    const ch = action.char;
    // Trim trailing spaces and any redundant trailing Whisper period/comma before replacing with explicit punctuation
    const trailingMatch = /(?:[.,;:]?[ \t]*)$/.exec(before);
    const deleteBeforeCount = trailingMatch ? trailingMatch[0].length : 0;
    return {
      op: 'insert',
      deleteBeforeCount,
      text: ch,
      recordInHistory: true,
    };
  }

  if (action.type === DictationActionType.TEXT) {
    let chunk = String(action.text || '').trim();
    if (!chunk) return { op: 'noop' };

    if (shouldCapitalizeNext(before)) {
      chunk = capitalizeInitialLetter(chunk);
    }

    const needsLeadingSpace =
      before.length > 0 &&
      !/[\s(\[\{"'/\n-]$/.test(before) &&
      !/^[.,;:!?\])}"']/.test(chunk);

    const text = needsLeadingSpace ? ` ${chunk}` : chunk;
    return {
      op: 'insert',
      deleteBeforeCount: 0,
      text,
      recordInHistory: true,
    };
  }

  return { op: 'noop' };
}

/**
 * Updates the per-field "scratch that" history stack after an insertion.
 * - Adjusts prior history entries when `deletedBefore > 0` trimmed characters off them (prevents TEXT_MISMATCH
 *   on repeated "scratch that" after punctuation replacement).
 * - Coalesces punctuation spoken immediately after a TEXT phrase within the same utterance
 *   (e.g. "Mild wrong opacity full stop" -> "Scratch that" removes the whole phrase, not just ".").
 */
export function recordInsertionInHistory(
  historyStack,
  insertedText,
  { deletedBefore = 0, actionType = null, coalesceWithPrevious = false, maxHistory = 40 } = {}
) {
  if (!Array.isArray(historyStack)) return;

  let remDelete = Math.max(0, Number(deletedBefore || 0));
  while (remDelete > 0 && historyStack.length > 0) {
    const top = historyStack[historyStack.length - 1];
    const len = top?.insertedText?.length || 0;
    if (len <= remDelete) {
      historyStack.pop();
      remDelete -= len;
    } else {
      top.insertedText = top.insertedText.slice(0, len - remDelete);
      remDelete = 0;
    }
  }

  const text = String(insertedText ?? '');
  if (!text) return;

  if (
    coalesceWithPrevious &&
    actionType === DictationActionType.PUNCTUATION &&
    historyStack.length > 0 &&
    historyStack[historyStack.length - 1].insertedText &&
    !/\n$/.test(historyStack[historyStack.length - 1].insertedText)
  ) {
    historyStack[historyStack.length - 1].insertedText += text;
    return;
  }

  historyStack.push({ insertedText: text });
  if (historyStack.length > maxHistory) {
    historyStack.shift();
  }
}

/**
 * Convenience helper to apply a full parsed action sequence to a plain string
 * (useful for Dictation Panel buffer updates and deterministic unit testing).
 */
export function applyActionsToPlainText(initialText, actions, historyStack = [], { singleLine = false } = {}) {
  let text = String(initialText ?? '');
  let insertedChars = 0;
  let scratchedCount = 0;
  let prevActionWasTextInChunk = false;

  for (const action of actions) {
    const plan = computeTextEditPlan(text, action, historyStack, { singleLine });
    if (plan.op === 'insert') {
      const actualDeleted = Math.min(text.length, plan.deleteBeforeCount || 0);
      if (actualDeleted > 0) {
        text = text.slice(0, text.length - actualDeleted);
      }
      text += plan.text;
      insertedChars += plan.text.length;
      if (plan.recordInHistory) {
        recordInsertionInHistory(historyStack, plan.text, {
          deletedBefore: actualDeleted,
          actionType: action.type,
          coalesceWithPrevious: prevActionWasTextInChunk && action.type === DictationActionType.PUNCTUATION,
        });
      }
      prevActionWasTextInChunk = action.type === DictationActionType.TEXT;
    } else if (plan.op === 'scratch') {
      if (text.endsWith(plan.expectedText)) {
        text = text.slice(0, text.length - plan.expectedText.length);
        historyStack.pop();
        scratchedCount++;
      } else {
        // Fallback: if user edited slightly, still pop stale entry safely without corrupting unrelated text
        historyStack.pop();
      }
      prevActionWasTextInChunk = false;
    } else {
      prevActionWasTextInChunk = false;
    }
  }

  return { text, insertedChars, scratchedCount };
}
