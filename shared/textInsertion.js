/**
 * Framework-Safe Text Insertion & Scratch-That Helpers
 * Supports:
 *   - Native <input> and <textarea>
 *   - React / Angular / Vue controlled inputs (native prototype value setter + _valueTracker reset + InputEvent)
 *   - contenteditable rich-text editors (ProseMirror, Quill, TinyMCE, CKEditor, plain contenteditable)
 *   - Same-origin <iframe> editors (recursive traversal using target ownerDocument / defaultView)
 *   - Native Ctrl+Z undo preservation via document.execCommand('insertText' / 'delete') first with safe fallback
 */

const NON_TEXT_INPUT_TYPES = new Set([
  'button',
  'checkbox',
  'color',
  'date',
  'datetime-local',
  'file',
  'hidden',
  'image',
  'month',
  'password',
  'radio',
  'range',
  'reset',
  'submit',
  'time',
  'week',
]);

export function isInsideOosaiOverlay(el) {
  if (!el || typeof el !== 'object') return false;
  let cur = el;
  let guard = 0;
  while (cur && guard++ < 40) {
    if (cur.id === 'oosai-lite-overlay-root' || cur.id === 'oosai-sandbox-patient-bar') {
      return true;
    }
    if (cur.parentNode) {
      cur = cur.parentNode;
    } else if (cur.host) {
      cur = cur.host;
    } else {
      break;
    }
  }
  return false;
}

export function isEditableElement(el, { allowOverlay = false } = {}) {
  if (!el || typeof el !== 'object' || el.nodeType !== 1) return false;
  if (!allowOverlay && isInsideOosaiOverlay(el)) return false;

  const tag = String(el.tagName || '').toUpperCase();
  if (tag === 'TEXTAREA') {
    return !el.disabled && !el.readOnly;
  }
  if (tag === 'INPUT') {
    const type = String(el.type || 'text').toLowerCase();
    if (NON_TEXT_INPUT_TYPES.has(type)) return false;
    return !el.disabled && !el.readOnly;
  }
  if (el.isContentEditable) return true;
  const ce = typeof el.getAttribute === 'function' ? el.getAttribute('contenteditable') : null;
  if (ce !== null && ce !== undefined) {
    const v = String(ce).toLowerCase();
    return v === '' || v === 'true' || v === 'plaintext-only';
  }
  return false;
}

export function isFormTextControl(el) {
  if (!el) return false;
  const tag = String(el.tagName || '').toUpperCase();
  return tag === 'INPUT' || tag === 'TEXTAREA';
}

export function isSingleLineInput(el) {
  if (!el) return false;
  return String(el.tagName || '').toUpperCase() === 'INPUT';
}

export function getEditableHost(node) {
  let cur = node;
  let guard = 0;
  while (cur && guard++ < 40) {
    if (cur.nodeType === 1 && isEditableElement(cur)) {
      // For contenteditable, climb to the outermost contenteditable root inside the same document
      if (!isFormTextControl(cur)) {
        let top = cur;
        while (top.parentElement && isEditableElement(top.parentElement) && !isFormTextControl(top.parentElement)) {
          top = top.parentElement;
        }
        return top;
      }
      return cur;
    }
    cur = cur.parentNode || cur.host || null;
  }
  return null;
}

/**
 * Traverses activeElement through open shadow roots and accessible same-origin iframes.
 */
export function findDeepActiveEditable(rootDoc = typeof document !== 'undefined' ? document : null) {
  if (!rootDoc) return null;
  let curDoc = rootDoc;
  let active = curDoc.activeElement || null;
  let depth = 0;

  while (active && depth++ < 12) {
    if (isInsideOosaiOverlay(active)) return null;

    if (active.shadowRoot && active.shadowRoot.activeElement) {
      active = active.shadowRoot.activeElement;
      continue;
    }

    const tag = String(active.tagName || '').toUpperCase();
    if (tag === 'IFRAME' || tag === 'FRAME') {
      try {
        const innerDoc = active.contentDocument;
        if (!innerDoc) return null;
        // Handle designMode="on" iframes as well as contenteditable body / inputs inside iframe
        if (innerDoc.designMode === 'on' && innerDoc.body) {
          return innerDoc.body;
        }
        if (innerDoc.activeElement && innerDoc.activeElement !== innerDoc.body) {
          curDoc = innerDoc;
          active = innerDoc.activeElement;
          continue;
        }
        if (innerDoc.body && isEditableElement(innerDoc.body)) {
          return innerDoc.body;
        }
        return null;
      } catch {
        // Cross-origin iframe — cannot access safely
        return null;
      }
    }

    return getEditableHost(active);
  }

  return null;
}

export function isElementInIframe(el, topDoc = typeof document !== 'undefined' ? document : null) {
  if (!el || !el.ownerDocument || !topDoc) return false;
  return el.ownerDocument !== topDoc;
}

export function getEditableKind(el, topDoc = typeof document !== 'undefined' ? document : null) {
  if (!el) return 'none';
  if (isElementInIframe(el, topDoc)) return 'iframe-editor';
  const tag = String(el.tagName || '').toUpperCase();
  if (tag === 'TEXTAREA') return 'textarea';
  if (tag === 'INPUT') return 'input';
  return 'contenteditable';
}

function getNativeValueSetter(el) {
  const win = el?.ownerDocument?.defaultView || globalThis;
  const tag = String(el?.tagName || '').toUpperCase();
  const proto = tag === 'TEXTAREA' ? win?.HTMLTextAreaElement?.prototype : win?.HTMLInputElement?.prototype;
  const desc = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;
  return typeof desc?.set === 'function' ? desc.set : null;
}

function dispatchInputEvents(el, { inputType = 'insertText', data = null, emitChange = false } = {}) {
  const win = el?.ownerDocument?.defaultView || globalThis;
  const InputEvCtor = win?.InputEvent || globalThis.InputEvent || win?.Event || globalThis.Event;
  const EvCtor = win?.Event || globalThis.Event;

  try {
    el.dispatchEvent(
      new InputEvCtor('input', {
        bubbles: true,
        cancelable: false,
        inputType,
        data,
      })
    );
  } catch {
    if (EvCtor) {
      el.dispatchEvent(new EvCtor('input', { bubbles: true }));
    }
  }

  if (emitChange && EvCtor) {
    try {
      el.dispatchEvent(new EvCtor('change', { bubbles: true }));
    } catch {}
  }
}

function dispatchBeforeInput(el, { inputType = 'insertText', data = null } = {}) {
  const win = el?.ownerDocument?.defaultView || globalThis;
  const InputEvCtor = win?.InputEvent || globalThis.InputEvent;
  if (!InputEvCtor) return true;
  try {
    const ev = new InputEvCtor('beforeinput', {
      bubbles: true,
      cancelable: true,
      inputType,
      data,
    });
    return el.dispatchEvent(ev);
  } catch {
    return true;
  }
}

function setFormValueSafely(el, nextValue, nextCaretPos, { inputType = 'insertText', data = null } = {}) {
  const prevValue = String(el.value ?? '');

  // Notify React 16+ internal value tracker of the previous value so React's onChange fires!
  const tracker = el._valueTracker;
  if (tracker && typeof tracker.setValue === 'function') {
    try {
      tracker.setValue(prevValue);
    } catch {}
  }

  dispatchBeforeInput(el, { inputType, data });

  const nativeSetter = getNativeValueSetter(el);
  if (nativeSetter) {
    nativeSetter.call(el, nextValue);
  } else {
    el.value = nextValue;
  }

  try {
    if (typeof el.setSelectionRange === 'function') {
      el.setSelectionRange(nextCaretPos, nextCaretPos);
    }
  } catch {
    // Some input types (e.g. email in older engines) disallow setSelectionRange
  }

  dispatchInputEvents(el, { inputType, data, emitChange: true });
}

function readSelectionBounds(el) {
  const val = String(el.value ?? '');
  let start = val.length;
  let end = val.length;
  try {
    if (typeof el.selectionStart === 'number' && typeof el.selectionEnd === 'number') {
      start = el.selectionStart;
      end = el.selectionEnd;
    }
  } catch {}
  return { start: Math.max(0, Math.min(val.length, start)), end: Math.max(0, Math.min(val.length, end)) };
}

const BLOCK_TAG_NAMES = new Set([
  'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'DD', 'DIV', 'DL', 'DT',
  'FIELDSET', 'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM', 'H1', 'H2', 'H3',
  'H4', 'H5', 'H6', 'HEADER', 'HR', 'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE',
  'SECTION', 'TABLE', 'TR', 'UL',
]);

function isBlockElementNode(node) {
  return Boolean(node && node.nodeType === 1 && BLOCK_TAG_NAMES.has(String(node.tagName || '').toUpperCase()));
}

function isPlaceholderBrInBlock(brNode) {
  const parent = brNode?.parentNode;
  if (!parent || !isBlockElementNode(parent)) return false;
  // Chrome/Firefox insert a trailing sentinel <br> inside an empty block (<div><br></div>)
  const children = parent.childNodes || [];
  let nonEmptySiblings = 0;
  for (let i = 0; i < children.length; i++) {
    const ch = children[i];
    if (ch === brNode) continue;
    if (ch.nodeType === 3 && !ch.nodeValue) continue;
    nonEmptySiblings++;
  }
  return nonEmptySiblings === 0;
}

/**
 * Extracts text from a cloned DOM fragment while preserving line breaks from <br>
 * and block-element boundaries (<div>, <p>, <li>, etc.), unlike Range.prototype.toString().
 */
export function extractFragmentTextWithNewlines(root) {
  if (!root) return '';
  let out = '';
  let hasSeenContent = false;

  const walk = (node) => {
    if (!node) return;
    if (node.nodeType === 3) {
      const val = String(node.nodeValue || '').replace(/\u00a0/g, ' ');
      if (val) {
        out += val;
        hasSeenContent = true;
      }
      return;
    }
    if (node.nodeType === 1) {
      const tag = String(node.tagName || '').toUpperCase();
      if (tag === 'BR') {
        if (!isPlaceholderBrInBlock(node)) {
          out += '\n';
          hasSeenContent = true;
        }
        return;
      }
      const isBlock = BLOCK_TAG_NAMES.has(tag);
      if (isBlock && hasSeenContent) {
        out += '\n';
      }
      const children = node.childNodes || [];
      for (let i = 0; i < children.length; i++) {
        walk(children[i]);
      }
      if (isBlock && children.length === 0 && !hasSeenContent) {
        // First empty block — no leading newline
      }
      return;
    }
    // DocumentFragment or other container
    const children = node.childNodes || [];
    for (let i = 0; i < children.length; i++) {
      walk(children[i]);
    }
  };

  walk(root);
  return out;
}

/**
 * Returns the text immediately before the current cursor/caret (for smart spacing & capitalization).
 * Preserves line breaks across <br> and <div>/<p> blocks inside contenteditable editors.
 */
export function getTextBeforeCursor(el, { savedRange = null, savedSelection = null, maxChars = 64 } = {}) {
  if (!el) return '';
  if (isFormTextControl(el)) {
    const val = String(el.value ?? '');
    const doc = el.ownerDocument;
    const useSaved =
      savedSelection?.type === 'form' &&
      (!savedSelection.target || savedSelection.target === el) &&
      doc?.activeElement !== el;
    const start = useSaved
      ? Math.max(0, Math.min(val.length, savedSelection.start))
      : readSelectionBounds(el).start;
    return val.slice(Math.max(0, start - maxChars), start);
  }

  const doc = el.ownerDocument;
  const win = doc?.defaultView;
  const sel = win?.getSelection?.();
  let range = null;

  if (sel && sel.rangeCount > 0) {
    const r = sel.getRangeAt(0);
    if (el.contains(r.startContainer)) range = r;
  }
  const effectiveSavedRange =
    savedRange ||
    (savedSelection?.type === 'range' && (!savedSelection.target || savedSelection.target === el)
      ? savedSelection.range
      : null);
  if (!range && effectiveSavedRange && el.contains(effectiveSavedRange.startContainer)) {
    range = effectiveSavedRange;
  }
  if (!range) {
    const txt = String(el.innerText ?? el.textContent ?? '').replace(/\u00a0/g, ' ');
    return txt.slice(Math.max(0, txt.length - maxChars));
  }

  try {
    const pre = doc.createRange();
    pre.selectNodeContents(el);
    pre.setEnd(range.startContainer, range.startOffset);
    const txt =
      typeof pre.cloneContents === 'function'
        ? extractFragmentTextWithNewlines(pre.cloneContents())
        : pre.toString();
    return txt.slice(Math.max(0, txt.length - maxChars));
  } catch {
    const txt = String(el.innerText ?? el.textContent ?? '').replace(/\u00a0/g, ' ');
    return txt.slice(Math.max(0, txt.length - maxChars));
  }
}

export function captureEditableSelection(el) {
  if (!el) return null;
  if (isFormTextControl(el)) {
    return { type: 'form', target: el, ...readSelectionBounds(el) };
  }
  const win = el.ownerDocument?.defaultView;
  const sel = win?.getSelection?.();
  if (sel && sel.rangeCount > 0) {
    const r = sel.getRangeAt(0);
    if (el.contains(r.startContainer)) {
      return { type: 'range', target: el, range: r.cloneRange() };
    }
  }
  return null;
}

function ensureContentEditableSelection(el, savedSelection = null) {
  const doc = el.ownerDocument;
  const win = doc?.defaultView;
  if (!doc || !win) return null;

  try {
    if (typeof win.focus === 'function') win.focus();
    if (typeof el.focus === 'function') el.focus();
  } catch {}

  const sel = win.getSelection?.();
  if (!sel) return null;

  if (sel.rangeCount > 0) {
    const existing = sel.getRangeAt(0);
    if (el.contains(existing.startContainer)) {
      return sel;
    }
  }

  if (savedSelection?.type === 'range' && savedSelection.range && el.contains(savedSelection.range.startContainer)) {
    try {
      sel.removeAllRanges();
      sel.addRange(savedSelection.range.cloneRange());
      return sel;
    } catch {}
  }

  // Place caret at end of contenteditable
  const range = doc.createRange();
  range.selectNodeContents(el);
  range.collapse(false);
  sel.removeAllRanges();
  sel.addRange(range);
  return sel;
}

function normalizeNbsp(str) {
  return String(str ?? '').replace(/\u00a0/g, ' ');
}

function createContentEditableFragment(doc, text) {
  const frag = doc.createDocumentFragment();
  const lines = String(text).split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (i > 0) {
      frag.appendChild(doc.createElement('br'));
    }
    if (lines[i].length > 0) {
      frag.appendChild(doc.createTextNode(lines[i]));
    }
  }
  return frag;
}

/**
 * Inserts text into any editable element (<input>, <textarea>, contenteditable, or same-origin iframe editor)
 * in a framework-safe way while preserving native Ctrl+Z undo wherever supported.
 */
export function insertTextIntoEditable(
  el,
  text,
  { deleteBeforeCount = 0, savedSelection = null, topDoc = typeof document !== 'undefined' ? document : null, allowOverlay = false } = {}
) {
  if (!el || !isEditableElement(el, { allowOverlay })) {
    return { ok: false, error: 'Target element is not editable', insertedChars: 0 };
  }
  const str = String(text ?? '');
  const delBefore = Math.max(0, Number(deleteBeforeCount || 0));
  const doc = el.ownerDocument;
  const win = doc?.defaultView;
  const kind = getEditableKind(el, topDoc);

  if (isFormTextControl(el)) {
    const prevValue = String(el.value ?? '');
    const rootActive = typeof el.getRootNode === 'function' ? el.getRootNode()?.activeElement : null;
    const wasFocused = doc?.activeElement === el || rootActive === el;
    let { start, end } = readSelectionBounds(el);
    if (
      savedSelection?.type === 'form' &&
      (!savedSelection.target || savedSelection.target === el) &&
      !wasFocused
    ) {
      start = Math.max(0, Math.min(prevValue.length, savedSelection.start));
      end = Math.max(start, Math.min(prevValue.length, savedSelection.end));
    }

    try {
      if (typeof win?.focus === 'function') win.focus();
      if (typeof el.focus === 'function') el.focus();
    } catch {}

    // Single-line <input> strips "\n"; normalize line breaks to space if any slipped through
    const insertStr = isSingleLineInput(el) ? str.replace(/\n+/g, ' ') : str;
    const replaceFrom = Math.max(0, start - delBefore);
    const expectedValue = prevValue.slice(0, replaceFrom) + insertStr + prevValue.slice(end);
    const expectedCaret = replaceFrom + insertStr.length;

    // 1. Try native execCommand('insertText') first so native Ctrl+Z undo stack & browser events work!
    let execWorked = false;
    if (typeof doc?.execCommand === 'function' && doc.activeElement === el) {
      try {
        if (typeof el.setSelectionRange === 'function') {
          el.setSelectionRange(replaceFrom, end);
        }
        // Snapshot React _valueTracker before execCommand so React's onChange detects the mutation
        const tracker = el._valueTracker;
        if (tracker && typeof tracker.setValue === 'function') {
          tracker.setValue(prevValue);
        }
        const cmdOk = doc.execCommand('insertText', false, insertStr);
        if (cmdOk && String(el.value ?? '') === expectedValue) {
          execWorked = true;
          try {
            if (typeof el.setSelectionRange === 'function') {
              el.setSelectionRange(expectedCaret, expectedCaret);
            }
          } catch {}
        }
      } catch {
        execWorked = false;
      }
    }

    // 2. Framework-safe fallback using native prototype setter + InputEvent
    if (!execWorked) {
      setFormValueSafely(el, expectedValue, expectedCaret, {
        inputType: 'insertText',
        data: insertStr,
      });
    }

    return {
      ok: true,
      method: execWorked ? 'execCommand' : 'nativeSetter',
      kind,
      insertedText: insertStr,
      insertedChars: insertStr.length,
      deletedBefore: start - replaceFrom,
    };
  }

  // contenteditable (top-level or inside same-origin iframe)
  const sel = ensureContentEditableSelection(el, savedSelection);
  if (!sel) {
    return { ok: false, error: 'Unable to establish selection in contenteditable', insertedChars: 0 };
  }

  // Delete `delBefore` chars immediately before caret if requested (e.g. replacing trailing space/period before punctuation)
  if (delBefore > 0 && typeof sel.modify === 'function') {
    try {
      for (let i = 0; i < delBefore; i++) {
        sel.modify('extend', 'backward', 'character');
      }
    } catch {}
  }

  const beforeTextContent = String(el.textContent ?? '');
  let execWorked = false;

  if (typeof doc.execCommand === 'function') {
    try {
      const cmdOk = doc.execCommand('insertText', false, str);
      const afterTextContent = String(el.textContent ?? '');
      // Note: inserting pure "\n" may create <br>/<div> without changing textContent length
      if (cmdOk && (afterTextContent !== beforeTextContent || str.includes('\n') || str.length === 0)) {
        execWorked = true;
      }
    } catch {
      execWorked = false;
    }
  }

  if (!execWorked) {
    try {
      const range = sel.rangeCount > 0 ? sel.getRangeAt(0) : doc.createRange();
      if (sel.rangeCount === 0) {
        range.selectNodeContents(el);
        range.collapse(false);
      }
      dispatchBeforeInput(el, { inputType: 'insertText', data: str });
      range.deleteContents();
      const frag = createContentEditableFragment(doc, str);
      const lastNode = frag.lastChild;
      range.insertNode(frag);
      if (lastNode) {
        const afterRange = doc.createRange();
        afterRange.setStartAfter(lastNode);
        afterRange.collapse(true);
        sel.removeAllRanges();
        sel.addRange(afterRange);
      }
      dispatchInputEvents(el, { inputType: 'insertText', data: str, emitChange: false });
    } catch (err) {
      return { ok: false, error: err?.message || 'Contenteditable insertion failed', insertedChars: 0 };
    }
  }

  return {
    ok: true,
    method: execWorked ? 'execCommand' : 'range',
    kind,
    insertedText: str,
    insertedChars: str.length,
    deletedBefore: delBefore,
  };
}

/**
 * Removes the last inserted phrase (`expectedText`) right before the cursor (for "scratch that").
 * Uses execCommand('delete') first so native Ctrl+Z can even undo the scratch!
 */
export function deleteLastInsertedFromEditable(
  el,
  expectedText,
  { savedSelection = null, topDoc = typeof document !== 'undefined' ? document : null, allowOverlay = false } = {}
) {
  if (!el || !isEditableElement(el, { allowOverlay }) || !expectedText) {
    return { ok: false, deletedChars: 0 };
  }
  const targetStr = String(expectedText);
  const len = targetStr.length;
  const doc = el.ownerDocument;
  const win = doc?.defaultView;
  const kind = getEditableKind(el, topDoc);

  if (isFormTextControl(el)) {
    const prevValue = String(el.value ?? '');
    const rootActive = typeof el.getRootNode === 'function' ? el.getRootNode()?.activeElement : null;
    const wasFocused = doc?.activeElement === el || rootActive === el;
    let { start } = readSelectionBounds(el);
    if (
      savedSelection?.type === 'form' &&
      (!savedSelection.target || savedSelection.target === el) &&
      !wasFocused
    ) {
      start = Math.max(0, Math.min(prevValue.length, savedSelection.start));
    }

    try {
      if (typeof win?.focus === 'function') win.focus();
      if (typeof el.focus === 'function') el.focus();
    } catch {}

    let delStart = -1;
    let delEnd = -1;
    if (start >= len && prevValue.slice(start - len, start) === targetStr) {
      delStart = start - len;
      delEnd = start;
    } else if (prevValue.endsWith(targetStr)) {
      delStart = prevValue.length - len;
      delEnd = prevValue.length;
    } else {
      return { ok: false, reason: 'TEXT_MISMATCH', deletedChars: 0 };
    }

    const expectedValue = prevValue.slice(0, delStart) + prevValue.slice(delEnd);
    let execWorked = false;

    if (typeof doc?.execCommand === 'function' && doc.activeElement === el) {
      try {
        if (typeof el.setSelectionRange === 'function') {
          el.setSelectionRange(delStart, delEnd);
        }
        const tracker = el._valueTracker;
        if (tracker && typeof tracker.setValue === 'function') {
          tracker.setValue(prevValue);
        }
        const cmdOk = doc.execCommand('delete', false);
        if (cmdOk && String(el.value ?? '') === expectedValue) {
          execWorked = true;
        }
      } catch {
        execWorked = false;
      }
    }

    if (!execWorked) {
      setFormValueSafely(el, expectedValue, delStart, {
        inputType: 'deleteContentBackward',
        data: null,
      });
    }

    return { ok: true, method: execWorked ? 'execCommand' : 'nativeSetter', kind, deletedChars: len };
  }

  // contenteditable scratch-that
  const sel = ensureContentEditableSelection(el, savedSelection);
  if (!sel) return { ok: false, deletedChars: 0 };

  // Special case: scratching pure newline(s) ("\n" or "\n\n") inserted across block/BR elements
  if (/^\n+$/.test(targetStr) && typeof doc.execCommand === 'function') {
    const beforeHtml = String(el.innerHTML ?? '');
    for (let i = 0; i < len; i++) {
      doc.execCommand('delete', false);
    }
    if (String(el.innerHTML ?? '') !== beforeHtml) {
      return { ok: true, method: 'execCommand', kind, deletedChars: len };
    }
  }

  if (typeof sel.modify === 'function') {
    const tryExtendAndDelete = (stepCount, expectedCandidate) => {
      const origRange = sel.rangeCount > 0 ? sel.getRangeAt(0).cloneRange() : null;
      sel.collapseToEnd();
      for (let i = 0; i < stepCount; i++) {
        sel.modify('extend', 'backward', 'character');
      }
      const selectedNorm = normalizeNbsp(sel.toString());
      const expectedNorm = normalizeNbsp(expectedCandidate);
      if (selectedNorm === expectedNorm || (expectedNorm.trim() && selectedNorm.trim() === expectedNorm.trim())) {
        let deleted = false;
        if (typeof doc.execCommand === 'function') {
          deleted = Boolean(doc.execCommand('delete', false));
        }
        if (!deleted && sel.rangeCount > 0) {
          sel.getRangeAt(0).deleteContents();
          dispatchInputEvents(el, { inputType: 'deleteContentBackward', data: null });
        }
        return { ok: true, method: deleted ? 'execCommand' : 'range', kind, deletedChars: stepCount };
      }
      if (origRange) {
        sel.removeAllRanges();
        sel.addRange(origRange);
      }
      return null;
    };

    try {
      const exactHit = tryExtendAndDelete(len, targetStr);
      if (exactHit) return exactHit;

      // If phrase started with a leading space that the browser collapsed at a block boundary, retry without it
      const trimmedLeading = targetStr.replace(/^\s+/, '');
      if (trimmedLeading && trimmedLeading.length !== len) {
        const trimmedHit = tryExtendAndDelete(trimmedLeading.length, trimmedLeading);
        if (trimmedHit) return trimmedHit;
      }
    } catch {}
  }

  // Fallback for synthetic/non-modify environments: trim from trailing text node if exact suffix matches
  const walker = typeof doc.createTreeWalker === 'function' ? doc.createTreeWalker(el, 4 /* SHOW_TEXT */) : null;
  if (walker) {
    let lastTextNode = null;
    while (walker.nextNode()) lastTextNode = walker.currentNode;
    if (lastTextNode && normalizeNbsp(lastTextNode.nodeValue).endsWith(normalizeNbsp(targetStr))) {
      lastTextNode.nodeValue = lastTextNode.nodeValue.slice(0, lastTextNode.nodeValue.length - len);
      dispatchInputEvents(el, { inputType: 'deleteContentBackward', data: null });
      return { ok: true, method: 'textNode', kind, deletedChars: len };
    }
  }

  return { ok: false, reason: 'TEXT_MISMATCH', deletedChars: 0 };
}

function collectContentEditableTextMap(el) {
  const segments = [];
  let cursor = 0;

  const walk = (node) => {
    if (!node) return;
    if (node.nodeType === 3 /* TEXT_NODE */) {
      const raw = String(node.nodeValue || '');
      const start = cursor;
      cursor += raw.length;
      segments.push({ node, start, end: cursor, raw });
      return;
    }
    const children = node.childNodes;
    if (!children) return;
    for (let i = 0; i < children.length; i++) {
      walk(children[i]);
    }
  };
  walk(el);

  const rawText = segments.map((s) => s.raw).join('');
  const text = normalizeNbsp(rawText);
  return { segments, rawText, text, length: cursor };
}

function resolveDomPointToLinearOffset(el, segments, targetContainer, targetOffset) {
  if (!targetContainer) return null;
  if (targetContainer.nodeType === 3 /* TEXT_NODE */) {
    for (const seg of segments) {
      if (seg.node === targetContainer) {
        const clamped = Math.max(0, Math.min(seg.raw.length, Number(targetOffset || 0)));
        return seg.start + clamped;
      }
    }
    return null;
  }

  // Element container: walk document order until reaching (targetContainer, targetOffset)
  let foundOffset = null;
  let cursor = 0;
  const walk = (node) => {
    if (foundOffset !== null || !node) return;
    if (node.nodeType === 3 /* TEXT_NODE */) {
      cursor += String(node.nodeValue || '').length;
      return;
    }
    const children = node.childNodes || [];
    if (node === targetContainer) {
      const clampedIdx = Math.max(0, Math.min(children.length, Number(targetOffset || 0)));
      for (let i = 0; i < clampedIdx; i++) {
        walk(children[i]);
        if (foundOffset !== null) return;
      }
      foundOffset = cursor;
      return;
    }
    for (let i = 0; i < children.length; i++) {
      walk(children[i]);
      if (foundOffset !== null) return;
    }
  };
  walk(el);
  return foundOffset;
}

function resolveLinearOffsetToDomPoint(segments, offset, { preferNextOnBoundary = false } = {}) {
  if (!segments || segments.length === 0) return null;
  const total = segments[segments.length - 1].end;
  const clamped = Math.max(0, Math.min(total, Number(offset || 0)));
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (clamped < seg.end) {
      return { node: seg.node, offset: Math.max(0, clamped - seg.start) };
    }
    if (clamped === seg.end) {
      if (preferNextOnBoundary && i + 1 < segments.length && segments[i + 1].raw.length > 0) {
        return { node: segments[i + 1].node, offset: 0 };
      }
      return { node: seg.node, offset: seg.raw.length };
    }
  }
  const last = segments[segments.length - 1];
  return { node: last.node, offset: last.raw.length };
}

/**
 * Returns a linear NBSP-normalized text view and selection offsets `[selStart, selEnd]`
 * for any `contenteditable` rich-text editor (Quill, CKEditor, TinyMCE, ProseMirror, plain DOM).
 */
export function getContentEditableLinearState(el, savedSelection = null) {
  if (!el || !el.isContentEditable) {
    return { text: '', selStart: 0, selEnd: 0, length: 0, segments: [] };
  }
  const map = collectContentEditableTextMap(el);
  const doc = el.ownerDocument;
  const win = doc?.defaultView;
  const sel = win?.getSelection?.();
  let range = null;

  if (sel && sel.rangeCount > 0) {
    const r = sel.getRangeAt(0);
    if (el.contains(r.startContainer) && el.contains(r.endContainer)) {
      range = r;
    }
  }
  if (
    !range &&
    savedSelection?.type === 'range' &&
    savedSelection.range &&
    (!savedSelection.target || savedSelection.target === el) &&
    el.contains(savedSelection.range.startContainer) &&
    el.contains(savedSelection.range.endContainer)
  ) {
    range = savedSelection.range;
  }

  let selStart = map.length;
  let selEnd = map.length;
  if (range) {
    const s = resolveDomPointToLinearOffset(el, map.segments, range.startContainer, range.startOffset);
    const e = resolveDomPointToLinearOffset(el, map.segments, range.endContainer, range.endOffset);
    if (typeof s === 'number' && typeof e === 'number') {
      selStart = Math.min(s, e);
      selEnd = Math.max(s, e);
    }
  }

  return {
    text: map.text,
    selStart,
    selEnd,
    length: map.length,
    segments: map.segments,
  };
}

/**
 * Retroactively replaces an exact character span `[absStart, absEnd)` inside any `contenteditable`
 * rich-text editor while preserving the doctor's live caret/selection (even while a newer utterance
 * is streaming after `absEnd`!) and firing framework-safe input events.
 */
export function replaceSpanInContentEditable(
  el,
  {
    absStart,
    absEnd,
    polishedText,
    nextSelStart,
    nextSelEnd,
    wasAtCaret = false,
    savedSelection = null,
    topDoc = typeof document !== 'undefined' ? document : null,
  } = {}
) {
  if (!el || !el.isContentEditable) {
    return { ok: false, error: 'Target element is not contenteditable' };
  }
  const doc = el.ownerDocument;
  const win = doc?.defaultView;
  if (!doc || !win) {
    return { ok: false, error: 'Missing document/window for contenteditable' };
  }

  const map = collectContentEditableTextMap(el);
  const startIdx = Math.max(0, Math.min(map.length, Number(absStart || 0)));
  const endIdx = Math.max(startIdx, Math.min(map.length, Number(absEnd || 0)));
  const str = String(polishedText ?? '');
  if (endIdx <= startIdx && !str) {
    return { ok: false, error: 'Empty contenteditable replacement range' };
  }

  const startPt = resolveLinearOffsetToDomPoint(map.segments, startIdx, { preferNextOnBoundary: true });
  const endPt = resolveLinearOffsetToDomPoint(map.segments, endIdx, { preferNextOnBoundary: false });
  if (!startPt || !endPt) {
    return { ok: false, error: 'Unable to map contenteditable offsets to DOM text nodes' };
  }

  const sel = ensureContentEditableSelection(el, savedSelection);
  if (!sel) {
    return { ok: false, error: 'Unable to acquire selection in contenteditable' };
  }

  const expectedNormText = map.text.slice(0, startIdx) + normalizeNbsp(str) + map.text.slice(endIdx);
  const replaceRange = doc.createRange();
  replaceRange.setStart(startPt.node, startPt.offset);
  replaceRange.setEnd(endPt.node, endPt.offset);
  sel.removeAllRanges();
  sel.addRange(replaceRange);

  let execWorked = false;
  if (typeof doc.execCommand === 'function') {
    try {
      const cmdOk = doc.execCommand('insertText', false, str);
      const afterMap = collectContentEditableTextMap(el);
      if (cmdOk && afterMap.text === expectedNormText) {
        execWorked = true;
      }
    } catch {
      execWorked = false;
    }
  }

  if (!execWorked) {
    try {
      // Re-resolve cleanly in case execCommand partially altered selection
      const retryMap = collectContentEditableTextMap(el);
      if (retryMap.text !== expectedNormText) {
        const retryStart = resolveLinearOffsetToDomPoint(retryMap.segments, startIdx, { preferNextOnBoundary: true });
        const retryEnd = resolveLinearOffsetToDomPoint(retryMap.segments, endIdx, { preferNextOnBoundary: false });
        if (!retryStart || !retryEnd) {
          return { ok: false, error: 'Unable to re-resolve contenteditable DOM range' };
        }
        const r = doc.createRange();
        r.setStart(retryStart.node, retryStart.offset);
        r.setEnd(retryEnd.node, retryEnd.offset);
        dispatchBeforeInput(el, { inputType: 'insertText', data: str });
        r.deleteContents();
        const frag = createContentEditableFragment(doc, str);
        r.insertNode(frag);
        dispatchInputEvents(el, { inputType: 'insertText', data: str, emitChange: false });
      }
    } catch (err) {
      return { ok: false, error: err?.message || 'Contenteditable range replacement failed' };
    }
  }

  // Restore caret or non-overlapping user selection accurately inside the updated DOM
  const finalMap = collectContentEditableTextMap(el);
  const restoreStartIdx = wasAtCaret
    ? Math.min(finalMap.length, startIdx + str.length)
    : Number.isFinite(Number(nextSelStart))
      ? Math.max(0, Math.min(finalMap.length, Number(nextSelStart)))
      : finalMap.length;
  const restoreEndIdx = wasAtCaret
    ? restoreStartIdx
    : Number.isFinite(Number(nextSelEnd))
      ? Math.max(restoreStartIdx, Math.min(finalMap.length, Number(nextSelEnd)))
      : restoreStartIdx;

  const rStartPt = resolveLinearOffsetToDomPoint(finalMap.segments, restoreStartIdx, { preferNextOnBoundary: false });
  const rEndPt = resolveLinearOffsetToDomPoint(finalMap.segments, restoreEndIdx, { preferNextOnBoundary: false });
  if (rStartPt && rEndPt) {
    try {
      const caretRange = doc.createRange();
      caretRange.setStart(rStartPt.node, rStartPt.offset);
      caretRange.setEnd(rEndPt.node, rEndPt.offset);
      sel.removeAllRanges();
      sel.addRange(caretRange);
    } catch {}
  }

  return {
    ok: true,
    method: execWorked ? 'execCommand' : 'range',
    kind: getEditableKind(el, topDoc),
    selection: captureEditableSelection(el),
  };
}
