/**
 * General-Purpose Dictation Spoken Command Parser & Edit Planner (v2.0 Expanded)
 * Pure ESM — zero dependencies, runs in content script, offscreen, and Node unit tests.
 *
 * Supported spoken commands:
 *   - "new line"                   -> newline (\n)
 *   - "new paragraph" / "Pneuparagraph" -> double newline (\n\n)
 *   - "full stop" / "period"       -> "." (with medical/English false-positive guard on "period")
 *   - "comma"                      -> ","
 *   - "question mark"              -> "?"
 *   - "colon"                      -> ":" (with strict anatomical false-positive guard!)
 *   - "semicolon"                  -> ";"
 *   - "hyphen"                     -> "-"
 *   - "open bracket" / "close bracket" -> "(" / ")"
 *   - "scratch that"               -> remove the last inserted phrase
 *   - "delete last sentence"       -> remove the last sentence
 *   - "delete last word"           -> remove the last word
 *   - "undo that"                  -> undo last edit
 *   - "all caps <word>"            -> insert uppercased word
 *   - "replace <old> with <new>"   -> replace last occurrence of <old> with <new>
 *   - "insert <name> template" / "insert template <name>" -> expand clinical voice template
 *   - "stop dictation" / "stop recording" -> stop active dictation session
 */

import { applyTermCorrections } from './termCorrections.js';
import { DEFAULT_VOICE_TEMPLATES, resolveVoiceTemplateByName } from './voiceTemplates.js';

export const DictationActionType = Object.freeze({
  TEXT: 'text',
  PUNCTUATION: 'punctuation',
  NEWLINE: 'newline',
  SCRATCH: 'scratch',
  STOP: 'stop',
  DELETE_LAST_SENTENCE: 'delete_last_sentence',
  DELETE_LAST_WORD: 'delete_last_word',
  UNDO: 'undo',
  REPLACE_PHRASE: 'replace_phrase',
  ALL_CAPS: 'all_caps',
  INSERT_TEMPLATE: 'insert_template',
});

// Words immediately before "period" that indicate English/clinical noun usage, NOT punctuation.
const PERIOD_FALSE_PRE_RE =
  /\b(?:a|the|this|that|each|every|her|his|my|their|its|last|next|first|second|third|normal|irregular|missed|heavy|delayed|late|early|monthly|for|during|after|before|over|within|menstrual|latency|latent|silent|incubation|prodromal|convalescent|recovery|follow[\s-]?up|refractory|grace|time|post[\s-]?op|postoperative|postpartum|gestation|gestational|waiting|observation|short|long|brief|extended|prolonged|recent|initial|same|\d+[\s-]?(?:day|week|month|year|hour|minute)s?)\s*$/i;

// Words immediately after "period" that indicate noun usage (not sentence-ending punctuation).
const PERIOD_FALSE_POST_RE =
  /^\s*(?:of|pain|cramps|bleeding|history|lasted|between|started|ended|began|stopped|was|were|regular|irregular|absent|missed|delayed)\b/i;

// Strict anatomical false-positive guard for "colon": NEVER turn anatomical colon into ":"!
const COLON_FALSE_PRE_RE =
  /\b(?:ascending|descending|transverse|sigmoid|right|left|entire|whole|distal|proximal|mid|upper|lower|large|small|redundant|dilated|distended|normal|abnormal|healthy|inflamed|ischemic|irritable|spastic|toxic|mega|hepatic|splenic|recto|ileo|ceco|cecum|rectum|bowel|subtotal|total|partial|unprepped|prepped|perforated|obstructed|resected|resecting|diverticular|ulcerative|malignant|benign|involving|affecting|requiring|needs|needing|showing|suggesting|suspecting|demonstrating|revealing|evaluating|assessing|examining|inspecting|visualizing|biopsying|regarding|about|over|under|across|beyond|and|or|in|of|the|a|an|this|that|his|her|their|patient's|into|from|within|through|along|around|near|via|to|at|for|on|with|without)\s*$/i;

const COLON_ANATOMICAL_UTTERANCE_RE =
  /\b(?:ascending|descending|transverse|sigmoid)\s+colon\b|\b(?:colonoscopy|colectomy|colorectal|colonic)\b|\bcolon\s+(?:cancer|carcinoma|polyp|polyps|mass|masses|lesion|biopsy|resection|wall|lumen|mucosa)\b/i;

const COLON_HEADING_PRE_RE =
  /\b(?:findings|impression|diagnosis|plan|advice|history|vitals|examination|medications|investigations|technique|comparison|indication|note|summary|assessment|allergies|complaints|prescription|rx|treatment|follow[\s-]?up|systemic|local|chief\s+complaints?)\s*$/i;

const COLON_FALSE_POST_RE =
  /^\s*(?:cancer|cancers|carcinoma|adenocarcinoma|adenoma|neoplasm|malignancy|metastasis|tumor|tumour|polyp|polyps|polyposis|mass|masses|lesion|lesions|biopsy|biopsies|resection|resections|surgery|perforation|obstruction|stricture|dilation|dilatation|distension|distention|spasm|volvulus|ischemia|colitis|fistula|abscess|ulcer|ulceration|stent|anastomosis|decompression|bleeding|bleed|hemorrhage|haemorrhage|inflammation|wall|lumen|mucosa|length|diameter|caliber|calibre|patency|motility|diverticula|diverticulosis|diverticulitis|loop|loops|segment|segments|flexure|transit|prep|preparation|cleansing|screening|surveillance|is|are|was|were|appear|appears|show|shows|showed|demonstrate|demonstrates|reveal|reveals|have|has|had|contain|contains|filled|and)\b/i;

// Ordered longest / parameterized commands first so combined regex matches greedily
const COMMAND_SPECS = [
  {
    id: 'insert_template_post',
    pattern: 'insert\\s+([A-Za-z0-9._-]+(?:\\s+[A-Za-z0-9._-]+){0,4})\\s+template',
    type: DictationActionType.INSERT_TEMPLATE,
    name: 'insert template',
  },
  {
    id: 'insert_template_pre',
    pattern: 'insert\\s+template\\s+([A-Za-z0-9._-]+(?:\\s+[A-Za-z0-9._-]+){0,4})',
    type: DictationActionType.INSERT_TEMPLATE,
    name: 'insert template',
  },
  {
    id: 'replace_phrase',
    pattern: "replace\\s+([A-Za-z0-9'/-]+(?:\\s+[A-Za-z0-9'/-]+){0,3})\\s+with\\s+([A-Za-z0-9'/-]+(?:\\s+[A-Za-z0-9'/-]+){0,3})",
    type: DictationActionType.REPLACE_PHRASE,
    name: 'replace phrase',
  },
  {
    id: 'all_caps',
    pattern: "all[\\s-]+caps\\s+([A-Za-z][A-Za-z0-9'-]{0,39})",
    type: DictationActionType.ALL_CAPS,
    name: 'all caps',
  },
  {
    id: 'delete_last_sentence',
    pattern: 'delete[\\s-]+last[\\s-]+sentence',
    type: DictationActionType.DELETE_LAST_SENTENCE,
    name: 'delete last sentence',
  },
  {
    id: 'delete_last_word',
    pattern: 'delete[\\s-]+last[\\s-]+word',
    type: DictationActionType.DELETE_LAST_WORD,
    name: 'delete last word',
  },
  {
    id: 'undo_that',
    pattern: 'undo[\\s-]+that',
    type: DictationActionType.UNDO,
    name: 'undo that',
  },
  {
    id: 'new_paragraph',
    pattern: '(?:new|p?neu)[\\s-]*paragraph',
    type: DictationActionType.NEWLINE,
    count: 2,
    name: 'new paragraph',
  },
  {
    id: 'new_line',
    pattern: 'new\\s+line',
    type: DictationActionType.NEWLINE,
    count: 1,
    name: 'new line',
  },
  {
    id: 'full_stop',
    pattern: 'full[\\s-]+stop',
    type: DictationActionType.PUNCTUATION,
    char: '.',
    name: 'full stop',
  },
  {
    id: 'question_mark',
    pattern: 'question[\\s-]+mark',
    type: DictationActionType.PUNCTUATION,
    char: '?',
    name: 'question mark',
  },
  {
    id: 'open_bracket',
    pattern: 'open[\\s-]+(?:bracket|parenthesis)',
    type: DictationActionType.PUNCTUATION,
    char: '(',
    name: 'open bracket',
  },
  {
    id: 'close_bracket',
    pattern: 'close[\\s-]+(?:bracket|parenthesis)',
    type: DictationActionType.PUNCTUATION,
    char: ')',
    name: 'close bracket',
  },
  {
    id: 'scratch_that',
    pattern: 'scratch\\s+that',
    type: DictationActionType.SCRATCH,
    name: 'scratch that',
  },
  {
    id: 'stop_dictation',
    pattern: 'stop[\\s-]*(?:[dt]ictation|recording)',
    type: DictationActionType.STOP,
    name: 'stop dictation',
  },
  {
    id: 'semicolon',
    pattern: 'semi[\\s-]*colon',
    type: DictationActionType.PUNCTUATION,
    char: ';',
    name: 'semicolon',
  },
  {
    id: 'colon',
    pattern: 'colon',
    type: DictationActionType.PUNCTUATION,
    char: ':',
    name: 'colon',
    checkColonGuard: true,
  },
  {
    id: 'hyphen',
    pattern: 'hyphen',
    type: DictationActionType.PUNCTUATION,
    char: '-',
    name: 'hyphen',
  },
  {
    id: 'comma',
    pattern: 'comma',
    type: DictationActionType.PUNCTUATION,
    char: ',',
    name: 'comma',
  },
  {
    id: 'period',
    pattern: 'period',
    type: DictationActionType.PUNCTUATION,
    char: '.',
    name: 'period',
    checkPeriodGuard: true,
  },
];

// Build non-capturing outer groups for combined scan, then classify precisely
const COMBINED_CMD_RE = new RegExp(
  `(?<![A-Za-z0-9])(${COMMAND_SPECS.map((s) => `(?:${s.pattern})`).join('|')})(?![A-Za-z0-9])`,
  'gi'
);

const SPEC_REGEXES = COMMAND_SPECS.map((spec) => ({
  spec,
  re: new RegExp(`^${spec.pattern}$`, 'i'),
}));

function classifyCommand(matchedText) {
  const trimmed = String(matchedText || '').trim();
  for (let i = 0; i < SPEC_REGEXES.length; i++) {
    const { spec, re } = SPEC_REGEXES[i];
    const m = re.exec(trimmed);
    if (m) {
      return { spec, captures: m.slice(1) };
    }
  }
  return null;
}

function shouldSkipPeriodCommand(raw, matchStart, matchEnd) {
  const before = raw.slice(Math.max(0, matchStart - 48), matchStart);
  const after = raw.slice(matchEnd, Math.min(raw.length, matchEnd + 36));
  if (PERIOD_FALSE_PRE_RE.test(before)) return true;
  if (PERIOD_FALSE_POST_RE.test(after)) return true;
  return false;
}

function shouldSkipColonCommand(raw, matchStart, matchEnd) {
  const before = raw.slice(Math.max(0, matchStart - 48), matchStart);
  const after = raw.slice(matchEnd, Math.min(raw.length, matchEnd + 42));
  if (COLON_FALSE_PRE_RE.test(before)) return true;
  if (COLON_FALSE_POST_RE.test(after)) return true;
  if (COLON_ANATOMICAL_UTTERANCE_RE.test(raw) && !COLON_HEADING_PRE_RE.test(before)) {
    return true;
  }
  if ((matchStart === 0 || /[,;.!?\n]\s*$/.test(before)) && /^\s*[A-Za-z0-9]/.test(after)) {
    return true;
  }
  return false;
}

function stripWhisperNoiseAroundCommand(text, { trimTrailingPunct = false, trimLeadingPunct = false } = {}) {
  let out = text;
  if (trimLeadingPunct) {
    out = out.replace(/^[\s.,;:!?]+/, '');
  }
  if (trimTrailingPunct) {
    out = out.replace(/[\s.,;:]+$/, '');
  }
  return out.replace(/\s+/g, ' ').trim();
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Parses a raw Whisper transcript chunk into an ordered list of dictation actions
 * and applies medical/radiology term corrections to every text action.
 */
export function parseDictationCommands(
  rawTranscript,
  { termCorrections = [], templates = DEFAULT_VOICE_TEMPLATES } = {}
) {
  const raw = String(rawTranscript ?? '').replace(/\s+/g, ' ').trim();
  if (!raw) {
    return { actions: [], hasStopCommand: false, commandCount: 0, correctionCount: 0 };
  }

  const rawTokens = [];
  let cursor = 0;
  let match;
  COMBINED_CMD_RE.lastIndex = 0;

  while ((match = COMBINED_CMD_RE.exec(raw)) !== null) {
    const classified = classifyCommand(match[1]);
    if (!classified) continue;
    const { spec, captures } = classified;
    if (spec.checkPeriodGuard && shouldSkipPeriodCommand(raw, match.index, match.index + match[0].length)) {
      continue;
    }
    if (spec.checkColonGuard && shouldSkipColonCommand(raw, match.index, match.index + match[0].length)) {
      continue;
    }

    if (match.index > cursor) {
      rawTokens.push({ kind: 'raw_text', value: raw.slice(cursor, match.index) });
    }
    rawTokens.push({ kind: 'cmd', spec, captures, raw: match[0] });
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
    const { spec, captures } = tok;
    if (spec.type === DictationActionType.STOP) {
      hasStopCommand = true;
      actions.push({ type: DictationActionType.STOP });
      break;
    } else if (spec.type === DictationActionType.NEWLINE) {
      actions.push({ type: DictationActionType.NEWLINE, count: spec.count });
    } else if (spec.type === DictationActionType.PUNCTUATION) {
      actions.push({ type: DictationActionType.PUNCTUATION, char: spec.char });
    } else if (spec.type === DictationActionType.SCRATCH) {
      actions.push({ type: DictationActionType.SCRATCH });
    } else if (spec.type === DictationActionType.DELETE_LAST_SENTENCE) {
      actions.push({ type: DictationActionType.DELETE_LAST_SENTENCE });
    } else if (spec.type === DictationActionType.DELETE_LAST_WORD) {
      actions.push({ type: DictationActionType.DELETE_LAST_WORD });
    } else if (spec.type === DictationActionType.UNDO) {
      actions.push({ type: DictationActionType.UNDO });
    } else if (spec.type === DictationActionType.ALL_CAPS) {
      const word = String(captures[0] || '').trim();
      if (word) {
        actions.push({ type: DictationActionType.ALL_CAPS, text: word.toUpperCase() });
      }
    } else if (spec.type === DictationActionType.REPLACE_PHRASE) {
      const from = String(captures[0] || '').trim();
      const to = String(captures[1] || '').trim();
      if (from && to) {
        actions.push({ type: DictationActionType.REPLACE_PHRASE, from, to });
      }
    } else if (spec.type === DictationActionType.INSERT_TEMPLATE) {
      const name = String(captures[0] || '').trim();
      const template = resolveVoiceTemplateByName(name, templates);
      actions.push({ type: DictationActionType.INSERT_TEMPLATE, name, template });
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
  if (/^[a-z]/.test(str)) {
    return str[0].toUpperCase() + str.slice(1);
  }
  return str;
}

function computeDeleteLastSentenceCount(before) {
  if (!before) return 0;
  // Strip trailing horizontal whitespace first so we target the actual sentence
  const trimmedRight = before.replace(/[ \t]+$/, '');
  if (!trimmedRight) return before.length;

  // If ends with newline(s), delete just the trailing newline block
  if (trimmedRight.endsWith('\n')) {
    const nlMatch = /\n+$/.exec(trimmedRight);
    return (before.length - trimmedRight.length) + (nlMatch ? nlMatch[0].length : 1);
  }

  // Search backwards before any terminal punctuation on the last sentence
  let scanEnd = trimmedRight.length;
  while (scanEnd > 0 && /[.!?]/.test(trimmedRight[scanEnd - 1])) {
    scanEnd--;
  }

  let cutPos = 0;
  for (let i = scanEnd - 1; i >= 0; i--) {
    const ch = trimmedRight[i];
    if (ch === '\n') {
      cutPos = i + 1;
      break;
    }
    if ((ch === '.' || ch === '!' || ch === '?') && (i + 1 >= scanEnd || /\s/.test(trimmedRight[i + 1]))) {
      cutPos = i + 1;
      break;
    }
  }

  return before.length - cutPos;
}

function computeDeleteLastWordCount(before) {
  if (!before) return 0;
  // Match optional preceding space + last word/punctuation token + any trailing spaces
  const m = /(?:[ \t]*\S+[ \t]*|[ \t]+)$/.exec(before);
  if (!m) return 0;
  return m[0].length;
}

function findLastPhraseMatch(before, phrase) {
  if (!before || !phrase) return null;
  const tokens = phrase.trim().split(/\s+/).map(escapeRegExp);
  if (tokens.length === 0) return null;
  const re = new RegExp(`(?<![A-Za-z0-9])(${tokens.join('\\s+')})(?![A-Za-z0-9])`, 'gi');
  let last = null;
  let m;
  while ((m = re.exec(before)) !== null) {
    last = { start: m.index, end: m.index + m[0].length, matchedText: m[0] };
  }
  return last;
}

/**
 * Computes the exact cursor-relative text edit for a single dictation action.
 * Pure function — maintains smart spacing, punctuation replacement (no ".." or " ."),
 * sentence-start capitalization, voice templates, voice edits, and scratch-that/undo history.
 */
export function computeTextEditPlan(
  beforeCursorText,
  action,
  historyStack = [],
  { singleLine = false, templates = DEFAULT_VOICE_TEMPLATES } = {}
) {
  const before = String(beforeCursorText ?? '');

  if (!action || action.type === DictationActionType.STOP) {
    return { op: 'noop' };
  }

  if (action.type === DictationActionType.SCRATCH || action.type === DictationActionType.UNDO) {
    if (!Array.isArray(historyStack) || historyStack.length === 0) {
      return { op: 'noop', reason: 'EMPTY_HISTORY' };
    }
    const last = historyStack[historyStack.length - 1];
    if (!last) {
      return { op: 'noop', reason: 'EMPTY_HISTORY' };
    }
    if (last.kind === 'replace' && typeof last.previousText === 'string') {
      return {
        op: 'undo_replace',
        previousText: last.previousText,
      };
    }
    if (!last.insertedText) {
      return { op: 'noop', reason: 'EMPTY_HISTORY' };
    }
    return {
      op: 'scratch',
      deleteCount: last.insertedText.length,
      expectedText: last.insertedText,
    };
  }

  if (action.type === DictationActionType.DELETE_LAST_SENTENCE) {
    const deleteCount = computeDeleteLastSentenceCount(before);
    if (deleteCount <= 0) return { op: 'noop', reason: 'NOTHING_TO_DELETE' };
    return {
      op: 'delete_last_sentence',
      deleteCount,
      expectedText: before.slice(before.length - deleteCount),
    };
  }

  if (action.type === DictationActionType.DELETE_LAST_WORD) {
    const deleteCount = computeDeleteLastWordCount(before);
    if (deleteCount <= 0) return { op: 'noop', reason: 'NOTHING_TO_DELETE' };
    return {
      op: 'delete_last_word',
      deleteCount,
      expectedText: before.slice(before.length - deleteCount),
    };
  }

  if (action.type === DictationActionType.REPLACE_PHRASE) {
    const found = findLastPhraseMatch(before, action.from);
    if (!found) {
      return { op: 'noop', reason: 'PHRASE_NOT_FOUND' };
    }
    return {
      op: 'replace_phrase',
      start: found.start,
      end: found.end,
      from: found.matchedText,
      to: String(action.to || ''),
    };
  }

  if (action.type === DictationActionType.NEWLINE) {
    if (singleLine) {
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
    if (ch === '(') {
      const needsSpace = before.length > 0 && !/[\s(\[\{"'/\n-]$/.test(before);
      return {
        op: 'insert',
        deleteBeforeCount: 0,
        text: needsSpace ? ' (' : '(',
        recordInHistory: true,
      };
    }
    if (ch === ')' || ch === '-') {
      const trailingSpaces = /[ \t]+$/.exec(before)?.[0]?.length || 0;
      return {
        op: 'insert',
        deleteBeforeCount: trailingSpaces,
        text: ch,
        recordInHistory: true,
      };
    }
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

  if (action.type === DictationActionType.ALL_CAPS) {
    const chunk = String(action.text || '').trim().toUpperCase();
    if (!chunk) return { op: 'noop' };
    const needsLeadingSpace = before.length > 0 && !/[\s(\[\{"'/\n-]$/.test(before);
    return {
      op: 'insert',
      deleteBeforeCount: 0,
      text: needsLeadingSpace ? ` ${chunk}` : chunk,
      recordInHistory: true,
    };
  }

  if (action.type === DictationActionType.INSERT_TEMPLATE) {
    const tpl = action.template || resolveVoiceTemplateByName(action.name, templates);
    const tplText = String(tpl?.text ?? tpl?.content ?? '').trim();
    if (!tplText) {
      return { op: 'noop', reason: 'TEMPLATE_NOT_FOUND' };
    }
    const needsLeadingSpace = before.length > 0 && !/[\s(\[\{"'/\n-]$/.test(before);
    return {
      op: 'insert',
      deleteBeforeCount: 0,
      text: needsLeadingSpace ? ` ${tplText}` : tplText,
      recordInHistory: true,
      template: tpl,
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
 * Updates the per-field "scratch that" / "undo that" history stack after an insertion.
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
    if (top?.kind === 'replace') break;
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
export function applyActionsToPlainText(
  initialText,
  actions,
  historyStack = [],
  { singleLine = false, templates = DEFAULT_VOICE_TEMPLATES } = {}
) {
  let text = String(initialText ?? '');
  let insertedChars = 0;
  let scratchedCount = 0;
  let prevActionWasTextInChunk = false;

  for (const action of actions) {
    const plan = computeTextEditPlan(text, action, historyStack, { singleLine, templates });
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
      prevActionWasTextInChunk =
        action.type === DictationActionType.TEXT || action.type === DictationActionType.ALL_CAPS;
    } else if (plan.op === 'scratch') {
      if (text.endsWith(plan.expectedText)) {
        text = text.slice(0, text.length - plan.expectedText.length);
        historyStack.pop();
        scratchedCount++;
      } else {
        historyStack.pop();
      }
      prevActionWasTextInChunk = false;
    } else if (plan.op === 'undo_replace') {
      text = plan.previousText;
      historyStack.pop();
      scratchedCount++;
      prevActionWasTextInChunk = false;
    } else if (plan.op === 'delete_last_sentence' || plan.op === 'delete_last_word') {
      const prevSnapshot = text;
      const cut = Math.min(text.length, plan.deleteCount || 0);
      text = text.slice(0, text.length - cut);
      if (Array.isArray(historyStack)) {
        historyStack.push({ kind: 'replace', previousText: prevSnapshot });
      }
      scratchedCount++;
      prevActionWasTextInChunk = false;
    } else if (plan.op === 'replace_phrase') {
      const prevSnapshot = text;
      text = text.slice(0, plan.start) + plan.to + text.slice(plan.end);
      if (Array.isArray(historyStack)) {
        historyStack.push({ kind: 'replace', previousText: prevSnapshot });
      }
      prevActionWasTextInChunk = false;
    } else {
      prevActionWasTextInChunk = false;
    }
  }

  return { text, insertedChars, scratchedCount };
}
