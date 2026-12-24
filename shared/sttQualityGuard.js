/**
 * STT Quality Guard Utilities (Pure ESM — Zero Browser or Node-Only Imports)
 *
 * Runs identically in:
 * - Chrome / Firefox / Safari Dedicated Web Workers (sttWorker.js)
 * - Browser Offscreen / Capture-Tab / Window contexts
 * - Node.js unit tests (without importing @huggingface/transformers or node:zlib)
 */

/**
 * Zero-dependency callable base class matching @huggingface/transformers `Callable`.
 * Allows `LogitsProcessorList._call` to invoke `processor(input_ids, logits)` directly
 * as a function while also supporting `processor._call(input_ids, logits)`.
 */
export class Callable {
  constructor() {
    const closure = function (...args) {
      return closure._call(...args);
    };
    return Object.setPrototypeOf(closure, new.target.prototype);
  }

  _call(..._args) {
    throw new Error('Must implement _call method in subclass');
  }
}

/**
 * Repetition and n-gram guard that strictly inspects ONLY generated tokens
 * (`row.slice(this.promptLength)`), NEVER penalizing or banning tokens inside
 * the `<|startofprev|>` prompt prefix `[0, promptLength)`.
 */
export class GeneratedOnlyRepetitionGuardProcessor extends Callable {
  /**
   * @param {number} promptLength Number of prefix/prompt tokens to skip.
   * @param {{ noRepeatNgramSize?: number, repetitionPenalty?: number }} [options]
   */
  constructor(promptLength = 0, { noRepeatNgramSize = 4, repetitionPenalty = 1.12 } = {}) {
    super();
    this.promptLength =
      Number.isFinite(promptLength) && promptLength > 0 ? Math.floor(promptLength) : 0;
    this.noRepeatNgramSize =
      Number.isFinite(noRepeatNgramSize) && noRepeatNgramSize >= 0
        ? Math.floor(noRepeatNgramSize)
        : 4;
    this.repetitionPenalty =
      Number.isFinite(repetitionPenalty) && repetitionPenalty > 0 ? repetitionPenalty : 1.12;
  }

  /**
   * Mutates batch logits in-place and returns `logits`.
   * @param {Array<Array<bigint|number>|{ slice?: Function, length: number }>} input_ids
   * @param {any} logits Tensor or array-like batch of `{ data: Float32Array }`
   */
  _call(input_ids, logits) {
    if (!input_ids || typeof input_ids.length !== 'number') {
      return logits;
    }

    for (let i = 0; i < input_ids.length; ++i) {
      const row = input_ids[i];
      if (!row || row.length <= this.promptLength) {
        continue;
      }

      const batchLogitsData =
        logits?.[i]?.data ?? (input_ids.length === 1 ? logits?.data : null);
      if (!batchLogitsData || typeof batchLogitsData.length !== 'number') {
        continue;
      }

      const sliced = typeof row.slice === 'function'
        ? row.slice(this.promptLength)
        : Array.prototype.slice.call(row, this.promptLength);
      const genIds = Array.from(sliced, Number);
      if (genIds.length === 0) {
        continue;
      }

      // 1. Apply repetition penalty strictly to generated tokens (HuggingFace semantics)
      if (this.repetitionPenalty !== 1.0) {
        const seenTokens = new Set(genIds);
        for (const token of seenTokens) {
          if (!Number.isInteger(token) || token < 0 || token >= batchLogitsData.length) {
            continue;
          }
          const logit = batchLogitsData[token];
          if (!Number.isFinite(logit)) {
            continue;
          }
          if (logit < 0) {
            batchLogitsData[token] = logit * this.repetitionPenalty;
          } else {
            batchLogitsData[token] = logit / this.repetitionPenalty;
          }
        }
      }

      // 2. Block any token that would complete a repeated n-gram within genIds
      const n = this.noRepeatNgramSize;
      if (n === 1) {
        for (const token of new Set(genIds)) {
          if (Number.isInteger(token) && token >= 0 && token < batchLogitsData.length) {
            batchLogitsData[token] = -Infinity;
          }
        }
      } else if (n >= 2 && genIds.length >= n) {
        const prefixLen = n - 1;
        const suffixStart = genIds.length - prefixLen;
        const maxStart = genIds.length - n;

        for (let j = 0; j <= maxStart; ++j) {
          let match = true;
          for (let k = 0; k < prefixLen; ++k) {
            if (genIds[j + k] !== genIds[suffixStart + k]) {
              match = false;
              break;
            }
          }
          if (match) {
            const bannedToken = genIds[j + prefixLen];
            if (
              Number.isInteger(bannedToken) &&
              bannedToken >= 0 &&
              bannedToken < batchLogitsData.length
            ) {
              batchLogitsData[bannedToken] = -Infinity;
            }
          }
        }
      }
    }

    return logits;
  }
}

/**
 * Encodes a string into UTF-8 bytes without requiring Node-only `Buffer`.
 * @param {string} str
 * @returns {Uint8Array}
 */
function encodeUtf8Bytes(str) {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(str);
  }
  const out = [];
  for (let i = 0; i < str.length; i++) {
    let code = str.charCodeAt(i);
    if (code < 0x80) {
      out.push(code);
    } else if (code < 0x800) {
      out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(++i);
      const cp = 0x10000 + (((code & 0x3ff) << 10) | (next & 0x3ff));
      out.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f)
      );
    } else {
      out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    }
  }
  return new Uint8Array(out);
}

/**
 * Computes UTF-8 byte length divided by pure-JS LZ77/LZSS compressed byte length
 * (zero `node:zlib` import so it executes cleanly in browser Workers).
 * Ratios `> 2.4` indicate a Whisper repetition loop.
 *
 * @param {string} text
 * @returns {number} Finite ratio >= 0
 */
export function computeTextCompressionRatio(text) {
  const str = typeof text === 'string' ? text : String(text ?? '');
  if (!str) return 0;

  const bytes = encodeUtf8Bytes(str);
  const len = bytes.length;
  if (len === 0) return 0;

  // LZSS accounting: 1 flag bit per token (1 flag byte per 8 items),
  // 1 byte per literal, 2 bytes per short match (3..17 bytes, 4096-byte window),
  // 3 bytes per extended match (18..272 bytes, 4096-byte window).
  const WINDOW_SIZE = 4096;
  const MAX_MATCH = 272;
  const head = new Map();

  let itemCount = 0;
  let payloadBytes = 0;
  let i = 0;

  while (i < len) {
    let bestLen = 0;

    if (i + 2 < len) {
      const trigram = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
      const candidates = head.get(trigram);
      if (candidates) {
        for (let c = candidates.length - 1; c >= 0; c--) {
          const j = candidates[c];
          if (i - j > WINDOW_SIZE) break;
          let matchLen = 3;
          const limit = Math.min(MAX_MATCH, len - i);
          while (matchLen < limit && bytes[j + matchLen] === bytes[i + matchLen]) {
            matchLen++;
          }
          if (matchLen > bestLen) {
            bestLen = matchLen;
            if (bestLen === limit) break;
          }
        }
      }
    }

    if (bestLen >= 3) {
      // Index intermediate trigrams inside the matched span for future long matches
      const stepEnd = Math.min(i + bestLen, len - 2);
      for (let k = i; k < stepEnd; k++) {
        const tri = (bytes[k] << 16) | (bytes[k + 1] << 8) | bytes[k + 2];
        let list = head.get(tri);
        if (!list) {
          list = [];
          head.set(tri, list);
        }
        list.push(k);
        if (list.length > 32) list.shift();
      }

      payloadBytes += bestLen <= 17 ? 2 : 3;
      itemCount += 1;
      i += bestLen;
    } else {
      if (i + 2 < len) {
        const tri = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
        let list = head.get(tri);
        if (!list) {
          list = [];
          head.set(tri, list);
        }
        list.push(i);
        if (list.length > 32) list.shift();
      }
      payloadBytes += 1;
      itemCount += 1;
      i += 1;
    }
  }

  const flagBytes = Math.ceil(itemCount / 8);
  const compressedBytes = Math.max(1, flagBytes + payloadBytes);
  const ratio = len / compressedBytes;
  return Number.isFinite(ratio) && ratio >= 0 ? ratio : 0;
}

const BRACKETED_ARTIFACT_RE =
  /\[(?:music|blank_audio|blank\s+audio|applause|laughter|laughing|silence|inaudible|crosstalk|noise|background(?:\s+\w+){0,3}|cough|coughing|sigh|sighing|bell|beep|cheering|clapping|footsteps|snoring|snort|snorting|whispering|foreign(?:\s+\w+){0,2}|sound(?:\s+\w+){0,2}|audio(?:\s+\w+){0,2}|end(?:\s+of\s+(?:transcript|transcription|audio|recording|speech|text|file|clip|session|message|dictation))?|transcript|transcription|no\s+(?:speech|audio|sound)|speaking(?:\s+\w+){0,3}|throat\s+clearing|clearing\s+throat|breathing|yawning|chuckle|chuckling|gasp|gasping|panting|groaning|typing|clicking|static|pause|unclear|unintelligible|indistinct|muffled|buzzing|humming|ringing)\]/gi;

const PAREN_ARTIFACT_RE =
  /\((?:music|blank_audio|blank\s+audio|applause|laughter|laughing|silence|inaudible|crosstalk|background\s+noise|cheering|clapping|snoring|end\s+of\s+(?:transcript|transcription|audio|recording|speech)|no\s+(?:speech|audio)|throat\s+clearing|breathing|coughing|sighing|yawning|static|unintelligible|indistinct)\)/gi;

const WHISPER_SPECIAL_TOKEN_RE = /<\|[^|\n]{1,40}\|>/g;

const WHISPER_HALLUCINATION_PHRASES_RE = [
  /(^|[.!?\n]\s*|\s+)(?:end\s+of\s+(?:transcript|transcription|audio|recording))[.!]*(?=\s|$|[.!?])/gi,
  /(^|[.!?\n]\s*|\s+)(?:thank you(?:\s+so\s+much)?|thanks)\s+for\s+(?:watching|listening)[.!]*(?=\s|$|[.!?])/gi,
  /(^|[.!?\n]\s*|\s+)please\s+subscribe(?:\s+to\s+(?:my|our|the)\s+channel)?[.!]*(?=\s|$|[.!?])/gi,
  /(^|[.!?\n]\s*|\s+)(?:like\s+and\s+)?subscribe\s+to\s+(?:my|our|the)\s+channel[.!]*(?=\s|$|[.!?])/gi,
  /(^|[.!?\n]\s*|\s+)don['’]?t\s+forget\s+to\s+subscribe[.!]*(?=\s|$|[.!?])/gi,
  /^()subscribe[.!\s]*$/gi,
  /(^|[.!?\n]\s*|\s+)(?:subtitles|captions|transcribed)\s+by\s+[^.!?\n]+[.!]*(?=\s|$|[.!?])/gi,
  /(^|[.!?\n]\s*|\s+)amara\.org\b[.!]*/gi,
  /(^|[.!?\n]\s*|\s+)MBC(?:\s+뉴스)?[.!]*(?=\s|$|[.!?])/g,
  /^()mbc[.!\s]*$/gi,
];

/**
 * Strips Whisper silence/hallucination artifacts while preserving legitimate clinical text.
 * @param {string} text
 * @returns {string}
 */
export function filterWhisperSilenceArtifacts(text) {
  if (typeof text !== 'string' || !text.trim()) {
    return '';
  }

  let cleaned = text
    .replace(WHISPER_SPECIAL_TOKEN_RE, ' ')
    .replace(BRACKETED_ARTIFACT_RE, ' ')
    .replace(PAREN_ARTIFACT_RE, ' ')
    .replace(/♪[^♪\n]*♪/g, ' ')
    .replace(/[♪♫]+/g, ' ');

  for (const pattern of WHISPER_HALLUCINATION_PHRASES_RE) {
    cleaned = cleaned.replace(pattern, (_full, lead) => (lead ? lead : ' '));
  }

  // Collapse standalone repetitive punctuation loops (e.g. "....", "----", ". . . . .", "????")
  cleaned = cleaned
    .replace(/(?:^|\s)(?:[.!?,\-–—~]\s*){4,}(?=\s|$)/g, ' ')
    .replace(/([.!?,;:\-–—~])\1{3,}/g, ' ')
    .replace(/\s+([.,!?;:])/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .trim();

  // Strip orphaned leading punctuation left after removing a leading tag/phrase
  cleaned = cleaned.replace(/^[,;:\-–—~.\s]+(?=\S)/, '').trim();

  if (!cleaned || /^[\s.,!?;:\-–—~…'"()[\]]+$/.test(cleaned)) {
    return '';
  }

  return cleaned;
}

/**
 * Detects Whisper repetition/hallucination loops such as the same 1..6-word phrase
 * repeating >= 3 consecutive times (e.g. "end of transcript end of transcript end of transcript").
 * @param {string} text
 * @returns {boolean}
 */
export function hasRepetitiveHallucinationLoop(text) {
  const clean = String(text || '').toLowerCase().replace(/[^a-z0-9\s]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!clean) return false;
  const words = clean.split(' ');
  if (words.length < 3) return false;

  for (let n = 1; n <= Math.min(6, Math.floor(words.length / 3)); n++) {
    for (let i = 0; i <= words.length - n * 3; i++) {
      let repeats = 1;
      while (i + (repeats + 1) * n <= words.length) {
        let same = true;
        for (let k = 0; k < n; k++) {
          if (words[i + k] !== words[i + repeats * n + k]) {
            same = false;
            break;
          }
        }
        if (!same) break;
        repeats++;
      }
      if (repeats >= 3) {
        // Ignore legitimate short clinical repetitions like "1 1 1" unless 4+ repeats or multi-word phrase
        if (n >= 2 || repeats >= 4) return true;
      }
    }
  }
  return false;
}

function buildCharTrigrams(str) {
  const norm = String(str || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const grams = new Set();
  if (!norm) return grams;
  if (norm.length < 3) {
    grams.add(norm);
    return grams;
  }
  for (let i = 0; i <= norm.length - 3; i++) {
    grams.add(norm.slice(i, i + 3));
  }
  return grams;
}

function computeTrigramDice(a, b) {
  const ga = buildCharTrigrams(a);
  const gb = buildCharTrigrams(b);
  if (ga.size === 0 || gb.size === 0) return 0;
  let overlap = 0;
  for (const g of ga) {
    if (gb.has(g)) overlap++;
  }
  return (2 * overlap) / (ga.size + gb.size);
}

/**
 * Safety gate ensuring background Whisper polish NEVER destroys or overwrites a doctor's
 * real live Zipformer clinical utterance with a Whisper hallucination, truncation, or unrelated phrase.
 *
 * @param {string} draftText
 * @param {string} polishedText
 * @returns {{ accepted: boolean, reason: string, text: string }}
 */
export function validateWhisperPolishCandidate(draftText, polishedText) {
  const rawPolished = String(polishedText || '').trim();
  if (!rawPolished) {
    return { accepted: false, reason: 'EMPTY_OR_ARTIFACT', text: '' };
  }

  const cleanPolished = filterWhisperSilenceArtifacts(rawPolished);
  if (!cleanPolished) {
    return { accepted: false, reason: 'EMPTY_OR_ARTIFACT', text: '' };
  }

  // Reject any residual bracketed/special meta tokens that escaped filtering
  if (/^\s*(?:\[[^\]\n]{2,40}\]|\([^)\n]{2,40}\))\s*$/.test(cleanPolished)) {
    return { accepted: false, reason: 'EMPTY_OR_ARTIFACT', text: '' };
  }

  if (hasRepetitiveHallucinationLoop(cleanPolished) || computeTextCompressionRatio(cleanPolished) > 2.2) {
    return { accepted: false, reason: 'REPETITION_LOOP', text: '' };
  }

  const cleanDraft = filterWhisperSilenceArtifacts(String(draftText || '').trim());
  if (!cleanDraft) {
    return { accepted: true, reason: 'OK', text: cleanPolished };
  }

  const draftWords = cleanDraft.toLowerCase().match(/[a-z0-9]+/g) || [];
  const polishWords = cleanPolished.toLowerCase().match(/[a-z0-9]+/g) || [];
  const polishWordSet = new Set(polishWords);
  let sharedWords = 0;
  for (const w of draftWords) {
    if (polishWordSet.has(w)) sharedWords++;
  }
  const trigramDice = computeTrigramDice(cleanDraft, cleanPolished);

  if (draftWords.length >= 3 || cleanDraft.length >= 15) {
    if (cleanPolished.length < Math.floor(cleanDraft.length * 0.45)) {
      return { accepted: false, reason: 'POLISH_TRUNCATED', text: '' };
    }
    if (cleanPolished.length > Math.max(Math.ceil(cleanDraft.length * 2.4), cleanDraft.length + 60)) {
      return { accepted: false, reason: 'POLISH_HALLUCINATION_BLOAT', text: '' };
    }
    if (sharedWords === 0 && trigramDice < 0.22) {
      return { accepted: false, reason: 'POLISH_UNRELATED', text: '' };
    }
  } else if (cleanDraft.length >= 4) {
    if (
      sharedWords === 0 &&
      trigramDice < 0.12 &&
      (cleanPolished.length > cleanDraft.length * 2.5 || cleanPolished.length < cleanDraft.length * 0.35)
    ) {
      return { accepted: false, reason: 'POLISH_UNRELATED', text: '' };
    }
  }

  return { accepted: true, reason: 'OK', text: cleanPolished };
}

/**
 * Tokenizes text into word tokens with original character offsets and
 * case/punctuation-normalized comparison keys.
 * @param {string} text
 */
function tokenizeForOverlap(text) {
  const tokens = [];
  const wordRe = /[^\s\u2012-\u2015\-–—]+/gu;
  let match;
  while ((match = wordRe.exec(text)) !== null) {
    const raw = match[0];
    const norm = raw
      .toLowerCase()
      .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
    if (!norm) continue;
    tokens.push({
      raw,
      norm,
      start: match.index,
      end: match.index + raw.length,
    });
  }
  return tokens;
}

/**
 * Removes 1..maxOverlapWords boundary overlap when a forced-split overlap
 * re-decodes trailing words of `prevText` at the start of `nextText`.
 * Matching is case- and punctuation-tolerant.
 *
 * @param {string} prevText
 * @param {string} nextText
 * @param {{ maxOverlapWords?: number }} [options]
 * @returns {string}
 */
export function deduplicateSplitOverlap(prevText, nextText, { maxOverlapWords = 6 } = {}) {
  const nextStr = typeof nextText === 'string' ? nextText.trim() : String(nextText ?? '').trim();
  if (!nextStr) return '';

  const prevStr = typeof prevText === 'string' ? prevText.trim() : String(prevText ?? '').trim();
  if (!prevStr) return nextStr;

  const cap =
    Number.isFinite(maxOverlapWords) && maxOverlapWords >= 1 ? Math.floor(maxOverlapWords) : 6;

  const prevTokens = tokenizeForOverlap(prevStr);
  const nextTokens = tokenizeForOverlap(nextStr);
  if (prevTokens.length === 0 || nextTokens.length === 0) {
    return nextStr;
  }

  const maxK = Math.min(cap, prevTokens.length, nextTokens.length);
  for (let k = maxK; k >= 1; k--) {
    let allMatch = true;
    const prevStart = prevTokens.length - k;
    for (let j = 0; j < k; j++) {
      if (prevTokens[prevStart + j].norm !== nextTokens[j].norm) {
        allMatch = false;
        break;
      }
    }
    if (allMatch) {
      const cutOffset = nextTokens[k - 1].end;
      const remainder = nextStr
        .slice(cutOffset)
        .replace(/^[\s.,;:\u2012-\u2015\-–—!?]+/, '')
        .trim();
      return remainder;
    }
  }

  return nextStr;
}

/**
 * Estimates BPE token count for a string when no `tokenizerEncodeFn` is supplied.
 * Approximates GPT-2/Whisper BPE (~1 token per 4 chars per word, min 1 per word).
 * @param {string} text
 * @returns {number}
 */
function estimateTokenCount(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return 0;
  const words = trimmed.split(/\s+/);
  let total = 0;
  for (const w of words) {
    total += Math.max(1, Math.ceil(w.length / 4));
  }
  return total;
}

function measureTokens(text, tokenizerEncodeFn) {
  if (!text) return 0;
  if (typeof tokenizerEncodeFn === 'function') {
    const encoded = tokenizerEncodeFn(text);
    return encoded && typeof encoded.length === 'number' ? encoded.length : 0;
  }
  return estimateTokenCount(text);
}

/**
 * Fits a leading slice of words within `maxTokens`.
 */
function takePrefixWithinBudget(text, maxTokens, tokenizerEncodeFn) {
  const clean = String(text || '').trim();
  if (!clean || maxTokens <= 0) return '';
  if (measureTokens(clean, tokenizerEncodeFn) <= maxTokens) return clean;

  const words = clean.split(/\s+/);
  let lo = 0;
  let hi = words.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    const candidate = words.slice(0, mid).join(' ');
    if (measureTokens(candidate, tokenizerEncodeFn) <= maxTokens) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return words.slice(0, lo).join(' ').replace(/[,;:\s]+$/, '').trim();
}

/**
 * Fits a trailing slice of words within `maxTokens`.
 */
function takeSuffixWithinBudget(text, maxTokens, tokenizerEncodeFn) {
  const clean = String(text || '').trim();
  if (!clean || maxTokens <= 0) return '';
  if (measureTokens(clean, tokenizerEncodeFn) <= maxTokens) return clean;

  const words = clean.split(/\s+/);
  let lo = 0;
  let hi = words.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    const candidate = words.slice(words.length - mid).join(' ');
    if (measureTokens(candidate, tokenizerEncodeFn) <= maxTokens) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return words.slice(words.length - lo).join(' ').trim();
}

/**
 * Combines ~100 tokens of `specialtyPrompt` + ~50 tokens of trailing
 * `recentTranscriptText` safely within `maxTotalTokens`.
 *
 * @param {string} specialtyPrompt
 * @param {string} recentTranscriptText
 * @param {{ maxTotalTokens?: number, tokenizerEncodeFn?: (text: string) => ArrayLike<number> }} [options]
 * @returns {string}
 */
export function buildRollingContextPrompt(
  specialtyPrompt,
  recentTranscriptText,
  { maxTotalTokens = 150, tokenizerEncodeFn } = {}
) {
  const totalBudget =
    Number.isFinite(maxTotalTokens) && maxTotalTokens > 0 ? Math.floor(maxTotalTokens) : 0;
  if (totalBudget === 0) return '';

  const recentBudget = Math.floor(totalBudget / 3); // ~50 for 150
  const specialtyBudget = totalBudget - recentBudget; // ~100 for 150

  let specialtyPart = takePrefixWithinBudget(specialtyPrompt, specialtyBudget, tokenizerEncodeFn);
  const specialtyTokens = measureTokens(specialtyPart, tokenizerEncodeFn);

  const remainingForRecent = Math.min(
    recentBudget + Math.max(0, specialtyBudget - specialtyTokens),
    totalBudget - specialtyTokens
  );
  // Keep recent tail bounded (~50 tokens when specialtyPrompt is non-empty; up to recentBudget/remaining)
  const effectiveRecentBudget = specialtyPart
    ? Math.min(recentBudget, remainingForRecent)
    : Math.min(recentBudget, totalBudget);

  let recentPart = takeSuffixWithinBudget(
    recentTranscriptText,
    effectiveRecentBudget,
    tokenizerEncodeFn
  );

  const joinParts = (a, b) => {
    if (a && b) return `${a} ${b}`;
    return a || b || '';
  };

  let combined = joinParts(specialtyPart, recentPart);

  // Guard against BPE token boundary merging exceeding maxTotalTokens
  while (combined && measureTokens(combined, tokenizerEncodeFn) > totalBudget) {
    if (recentPart) {
      const rWords = recentPart.split(/\s+/);
      rWords.shift();
      recentPart = rWords.join(' ');
    } else if (specialtyPart) {
      const sWords = specialtyPart.split(/\s+/);
      sWords.pop();
      specialtyPart = sWords.join(' ');
    } else {
      break;
    }
    combined = joinParts(specialtyPart, recentPart);
  }

  return combined;
}
