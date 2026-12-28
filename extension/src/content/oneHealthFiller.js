/**
 * Single-Batch OneHealth / One Care Dynamic OP Form Auto-Filler + 1-Click Undo Engine
 * - Populates Angular 21 (CDK v21 native popover overlays) & Angular 19 + Angular Material reactive controls in ONE batch pass
 * - Safely handles multi-row dynamic tables (Investigations, Medications, Diagnosis, On Drugs, Follow-up Investigations) without Row-1 overwrite
 * - Handles all Next Follow-up scenarios (chips, Next Follow-up in combobox, Review with Reports, Admission + Reason, Follow-up Investigations)
 * - NEVER clicks Submit, Save, Complete, or In Review
 * - Visually highlights every auto-filled field/row so the doctor can review at a glance
 * - Captures a complete undo snapshot so 1-Click Undo restores exact pre-fill state cleanly (without touching pre-existing saved rows)
 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function normText(s) {
  return String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
}

function cleanSpaces(s) {
  return String(s ?? '').trim().replace(/\s+/g, ' ');
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function setNativeInputValue(input, value, { normalizeWhitespace = true } = {}) {
  if (!input) return false;
  const finalVal = normalizeWhitespace ? cleanSpaces(value) : String(value ?? '');
  const proto = input.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  if (setter) setter.call(input, finalVal);
  else input.value = finalVal;
  input.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }));
  input.dispatchEvent(new Event('change', { bubbles: true, cancelable: true }));
  return true;
}

/**
 * Scroll target into view BEFORE opening any mat-autocomplete panel.
 * Angular 21 EMR attaches a capture-phase window scroll listener (50ms throttle) that closes open panels on scroll.
 */
async function scrollBeforeInteract(el) {
  if (!el || typeof el.scrollIntoView !== 'function') return;
  try {
    el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    await sleep(45);
  } catch {
    try {
      el.scrollIntoView({ block: 'center' });
      await sleep(45);
    } catch {}
  }
}

function highlightElement(el, kind = 'filled') {
  if (!el) return;
  el.classList.add(kind === 'filled' ? 'oosai-field-filled' : 'oosai-field-warn');
}

export function clearAllHighlights() {
  document.querySelectorAll('.oosai-field-filled, .oosai-field-warn').forEach((el) => {
    el.classList.remove('oosai-field-filled', 'oosai-field-warn');
  });
}

function ensureHighlightStylesInjected() {
  if (document.getElementById('oosai-highlight-styles')) return;
  const style = document.createElement('style');
  style.id = 'oosai-highlight-styles';
  style.textContent = `
    .oosai-field-filled {
      outline: 2px solid #16a34a !important;
      background-color: rgba(22, 163, 74, 0.08) !important;
      border-radius: 6px !important;
      transition: outline 0.2s ease, background-color 0.2s ease;
    }
    .oosai-field-warn {
      outline: 2px dashed #d97706 !important;
      background-color: rgba(217, 119, 6, 0.08) !important;
      border-radius: 6px !important;
    }
  `;
  document.head.appendChild(style);
}

async function waitForSelector(selector, root = document, timeoutMs = 1500) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const el = root.querySelector(selector);
    if (el) return el;
    await sleep(35);
  }
  return null;
}

async function waitUntil(predicateFn, timeoutMs = 1200, intervalMs = 40) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = predicateFn();
    if (val) return val;
    await sleep(intervalMs);
  }
  return false;
}

function isOptionElementVisible(el) {
  if (!el || !el.isConnected) return false;
  if (el.getAttribute('aria-disabled') === 'true' || el.classList.contains('mdc-list-item--disabled')) {
    return false;
  }
  const pop = typeof el.closest === 'function' ? el.closest('[popover]') : null;
  if (pop && typeof pop.matches === 'function') {
    try {
      if (!pop.matches(':popover-open')) return false;
    } catch {}
  }
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
  }
  if (typeof el.getBoundingClientRect === 'function') {
    const rect = el.getBoundingClientRect();
    // Allow synthetic DOM environments (where all rects are 0) while rejecting collapsed elements in real browsers
    if (rect.width === 0 && rect.height === 0 && typeof navigator !== 'undefined' && !/jsdom|happy-dom/i.test(navigator.userAgent || '')) {
      return false;
    }
  }
  return true;
}

function isPlaceholderMatOption(text) {
  const n = normText(text);
  return (
    !n ||
    n === 'no options available' ||
    n === 'please enter value' ||
    n === 'loading...' ||
    n === 'no data found'
  );
}

function isAddNewMedicineOption(text) {
  return /^add\s+["'].+["']\s+as\s+new\s+medicine$/i.test(normText(text));
}

const MAT_OPTION_SELECTOR = [
  '.cdk-overlay-popover mat-option:not([aria-disabled="true"])',
  '.cdk-overlay-container mat-option:not([aria-disabled="true"])',
  '.mat-mdc-autocomplete-panel mat-option:not([aria-disabled="true"])',
  '[role="listbox"] mat-option:not([aria-disabled="true"])',
  '[role="listbox"] [role="option"]:not([aria-disabled="true"])',
].join(', ');

function collectVisibleMatOptions(scopeRoot = null) {
  const seen = new Set();
  const out = [];
  const pushFrom = (root) => {
    if (!root || typeof root.querySelectorAll !== 'function') return;
    for (const el of root.querySelectorAll(MAT_OPTION_SELECTOR)) {
      if (seen.has(el)) continue;
      // Only include options from autocomplete/select overlays, never mat-chip-option pills inside page sections!
      if (el.tagName === 'MAT-CHIP-OPTION' || el.closest('mat-chip-listbox')) continue;
      if (!isOptionElementVisible(el)) continue;
      seen.add(el);
      out.push(el);
    }
  };
  if (scopeRoot && scopeRoot !== document) pushFrom(scopeRoot);
  pushFrom(document);
  return out;
}

/**
 * Wait for matching mat-option across BOTH Angular 21 native popover overlays (`.cdk-overlay-popover`)
 * and Angular 19 legacy `.cdk-overlay-container`.
 * Automatically ignores `"No options available"` / `"Please enter value"` placeholders, and excludes
 * `"Add '...' as new medicine"` unless `opts.allowAddNew` is true.
 */
async function waitForMatOption(matchFn, timeoutMs = 2000, fallbackMatchFn = null, opts = {}) {
  const { scopeRoot = null, allowAddNew = false } = opts;
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const rawOptions = collectVisibleMatOptions(scopeRoot);
    const options = rawOptions.filter((opt) => {
      const txt = (opt.textContent || '').trim();
      if (isPlaceholderMatOption(txt)) return false;
      if (!allowAddNew && isAddNewMedicineOption(txt)) return false;
      return true;
    });
    if (options.length > 0) {
      const exactHit = options.find((opt) => matchFn((opt.textContent || '').trim()));
      if (exactHit) return exactHit;
      if (fallbackMatchFn) {
        const subHit = options.find((opt) => fallbackMatchFn((opt.textContent || '').trim()));
        if (subHit) return subHit;
      }
    }
    await sleep(45);
  }
  return null;
}

let lastDismissClickAt = 0;

function dismissOpenEdit(host) {
  // Angular 21 sections use `.mat-em-body-large` (not h2/h6) and CDK v21 popovers have no .cdk-overlay-backdrop.
  // Clicking a non-table heading outside `table` triggers Angular's document:click outside-click handlers cleanly!
  const safeTarget =
    host?.querySelector('h2, h6, .section-title, .header-title, .mat-em-body-large') ||
    document.querySelector('app-patient-assessment h6, h6') ||
    document.querySelector('.cdk-overlay-backdrop');
  if (safeTarget && !safeTarget.closest('table')) {
    try {
      safeTarget.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      safeTarget.click();
      lastDismissClickAt = Date.now();
    } catch {}
  }
  if (document.activeElement && document.activeElement !== document.body && typeof document.activeElement.blur === 'function') {
    try { document.activeElement.blur(); } catch {}
  }
}

/**
 * Many Angular 19/21 table components (Complaints, Diagnosis, Medication, Investigations) listen to
 * `document:click` and schedule a 200ms `setTimeout(() => stopEditing())`. Waiting until >= 240ms
 * have elapsed since the last outside-click prevents a previous section's dismiss click from
 * killing the next section's newly opened edit cell mid-debounce.
 */
async function waitForSafeTableOpen(minElapsedMs = 240) {
  const elapsed = Date.now() - lastDismissClickAt;
  if (elapsed < minElapsedMs) {
    await sleep(minElapsedMs - elapsed);
  }
}

function resolveVitalInput(op) {
  const host = document.querySelector('#VITALS, app-common-vitals, app-vitals');
  if (!host) return null;

  // 1. Direct formcontrolname / ng-reflect-name / name
  let input = host.querySelector(
    `input[formcontrolname="${op.fieldKey}"], input[ng-reflect-name="${op.fieldKey}"], input[name="${op.fieldKey}"]`
  );
  if (input) return input;

  // 2. Stable mat-label match (survives Angular 21 mat-input-N re-numbering!)
  if (op.labelText) {
    const want = normText(op.labelText);
    const fields = Array.from(host.querySelectorAll('mat-form-field'));
    const matchField = fields.find((mf) => {
      const lbl = normText(mf.querySelector('mat-label, .mdc-floating-label')?.textContent);
      return lbl === want || lbl.startsWith(want);
    });
    if (matchField) {
      const inp = matchField.querySelector('input');
      if (inp) return inp;
    }
  }

  // 3. Fallback to scanned selector
  return op.selector ? document.querySelector(op.selector) : null;
}

/**
 * Fill Vitals inputs (#VITALS / app-common-vitals / app-vitals)
 * Supports Angular 21 split BP (`input.bp-input-sys` + `input.bp-input-dia`), RR (`breaths/min`),
 * Performance Score, MAC, and Angular 19 single-input BP.
 */
async function fillVitals(ops, undoRecord) {
  let count = 0;
  const host = document.querySelector('#VITALS, app-common-vitals, app-vitals');
  if (!host) return 0;

  for (const op of ops) {
    // Handle split BP (`120/80` -> bps="120" & bpd="80")
    const bpSys = op.fieldKey === 'bp' ? host.querySelector('input.bp-input-sys') : null;
    const bpDia = op.fieldKey === 'bp' ? host.querySelector('input.bp-input-dia') : null;
    if (op.fieldKey === 'bp' && bpSys && bpDia) {
      const m = String(op.value || '').match(/(\d{2,3})\s*\/\s*(\d{2,3})/);
      if (!m) continue; // Never fill one-sided BP (sets .custom-bp-field.error and blocks Auto-Save!)
      const [, sysVal, diaVal] = m;
      await scrollBeforeInteract(bpSys);
      undoRecord.inputs.push({ el: bpSys, prevValue: bpSys.value });
      undoRecord.inputs.push({ el: bpDia, prevValue: bpDia.value });
      bpSys.focus();
      setNativeInputValue(bpSys, sysVal);
      bpSys.dispatchEvent(new Event('blur', { bubbles: true }));
      await sleep(30);
      bpDia.focus();
      setNativeInputValue(bpDia, diaVal);
      bpDia.dispatchEvent(new Event('blur', { bubbles: true }));
      highlightElement(bpSys.closest('.custom-bp-field') || bpSys, 'filled');
      count++;
      continue;
    }

    const input = resolveVitalInput(op);
    if (!input || input.readOnly) continue;

    // Respect live EMR MAC zeroNotAllowed rule
    if (op.fieldKey === 'mac' && parseFloat(op.value) <= 0) continue;

    await scrollBeforeInteract(input);
    undoRecord.inputs.push({ el: input, prevValue: input.value });
    input.focus();
    setNativeInputValue(input, op.value);
    input.dispatchEvent(new Event('blur', { bubbles: true }));
    highlightElement(input.closest('mat-form-field') || input, 'filled');
    count++;
  }
  return count;
}

function getNkaChipOption(host) {
  if (!host) return null;
  const opts = Array.from(host.querySelectorAll('mat-chip-listbox mat-chip-option'));
  return opts.find((o) => /no\s+known\s+allerg/i.test(normText(o.textContent))) || null;
}

function isNkaSelected(host) {
  if (!host) return false;
  const nkaOpt = getNkaChipOption(host);
  if (nkaOpt && (nkaOpt.getAttribute('aria-selected') === 'true' || nkaOpt.classList.contains('mat-mdc-chip-selected'))) {
    return true;
  }
  return Array.from(host.querySelectorAll('mat-chip-row')).some((c) => /no\s+known\s+allerg/i.test(normText(c.textContent)));
}

function clickChipOptionSafely(chipOpt) {
  if (!chipOpt) return false;
  // Direct click on <mat-chip-option> can fail hit-testing in MDC; target inner action/button!
  const target =
    chipOpt.querySelector('.mdc-evolution-chip__action, button, [role="option"]') || chipOpt;
  target.click();
  return true;
}

/**
 * Fill Allergies (#ALLERGIES app-allergies or classic chip grid)
 * Handles Angular 21 NKA ("No Known Allergy") mutual exclusion cleanly.
 */
async function fillAllergies(op, undoRecord) {
  let count = 0;
  const host = document.querySelector('#ALLERGIES, app-allergies') || document.querySelector('app-complaints');
  if (!host) return 0;

  await scrollBeforeInteract(host);

  // Case 1: Explicit "No Known Allergy" (unlocks Save/In Review/Complete required gate!)
  if (op.noKnownAllergy && (!op.items || op.items.length === 0)) {
    const existingRealChips = Array.from(host.querySelectorAll('mat-chip-row')).filter(
      (c) => !/no\s+known\s+allerg/i.test(normText(c.textContent))
    );
    if (existingRealChips.length > 0 || isNkaSelected(host)) return 0;

    const nkaOpt = getNkaChipOption(host);
    if (nkaOpt && !nkaOpt.classList.contains('mat-mdc-chip-disabled') && nkaOpt.getAttribute('aria-disabled') !== 'true') {
      clickChipOptionSafely(nkaOpt);
      await sleep(160);
      highlightElement(nkaOpt.closest('mat-chip-listbox') || host, 'filled');
      undoRecord.allergyNka.push({ host, action: 'enabled' });
      return 1;
    }
    return 0;
  }

  const input = host.querySelector('input[formcontrolname="allergyInput"], input[placeholder*="allergy" i]');
  if (!input) return 0;

  // Case 2: Real allergies dictated while NKA is currently active -> remove NKA first!
  if ((op.items || []).length > 0 && isNkaSelected(host)) {
    const nkaRow = Array.from(host.querySelectorAll('mat-chip-row')).find((c) => /no\s+known\s+allerg/i.test(normText(c.textContent)));
    const removeBtn = nkaRow?.querySelector('button[matChipRemove], button');
    if (removeBtn) {
      removeBtn.click();
    } else {
      const nkaOpt = getNkaChipOption(host);
      if (nkaOpt) clickChipOptionSafely(nkaOpt);
    }
    await sleep(180);
    undoRecord.allergyNka.push({ host, action: 'removed_before_real' });
  }

  for (const allergy of op.items || []) {
    const needle = normText(allergy);
    const existingChips = Array.from(host.querySelectorAll('mat-chip-row')).map((c) => normText(c.textContent));
    if (existingChips.some((c) => c.includes(needle))) continue;

    input.focus();
    setNativeInputValue(input, allergy);
    await sleep(200);

    const opt = await waitForMatOption(
      (txt) => normText(txt) === needle,
      1200,
      (txt) => normText(txt).includes(needle),
      { scopeRoot: host }
    );
    let committedLabel = allergy;
    if (opt) {
      committedLabel = cleanSpaces(opt.textContent) || allergy;
      opt.click();
    } else {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
    }
    await sleep(200);
    undoRecord.addedAllergies.push({ host, label: committedLabel });
    count++;
  }

  dismissOpenEdit(host);
  await sleep(100);
  if (count > 0) highlightElement(host.querySelector('mat-form-field') || host, 'filled');
  return count;
}

function getCheckedYesNoToggle(host) {
  if (!host) return null;
  const toggles = Array.from(host.querySelectorAll('mat-button-toggle'));
  for (const t of toggles) {
    const btn = t.querySelector('button') || t;
    if (t.classList.contains('mat-button-toggle-checked') || btn.getAttribute('aria-pressed') === 'true') {
      return cleanSpaces(t.textContent);
    }
  }
  return null;
}

async function setYesNoToggle(host, desired, undoRecord) {
  if (!host || !desired) return false;
  const current = getCheckedYesNoToggle(host);
  if (normText(current) === normText(desired)) return false;

  const toggles = Array.from(host.querySelectorAll('mat-button-toggle'));
  const target = toggles.find((t) => normText(t.textContent) === normText(desired));
  if (!target) return false;
  const prevToggle = toggles.find((t) => normText(t.textContent) === normText(current));
  const btn = target.querySelector('button') || target;
  btn.click();
  await sleep(180);
  if (prevToggle) {
    undoRecord.yesNoToggles.push({ host, restoreLabel: current });
  }
  return true;
}

/**
 * Fill OneHealth / One Care `app-custom-chip-add` widget
 * Used by Complaints, Clinical History, Co-Morbidities (Past History), Family History,
 * Personal History (#PAST_HISTORY), General Examination, and Habits (Angular 21).
 */
async function fillCustomChipAdd(host, labels, undoRecord, opts = {}) {
  let count = 0;
  if (!host) return 0;

  await scrollBeforeInteract(host);

  // Handle destructive Yes/No toggles on #FAMILY_HISTORY and #HABITS
  if (opts.toggleValue === 'No') {
    const toggled = await setYesNoToggle(host, 'No', undoRecord);
    if (toggled) {
      highlightElement(host.querySelector('mat-button-toggle-group') || host, 'filled');
      return 1;
    }
    return 0;
  }
  if ((labels || []).length > 0 && host.querySelector('mat-button-toggle-group')) {
    const cur = getCheckedYesNoToggle(host);
    if (normText(cur) === 'no') {
      await setYesNoToggle(host, 'Yes', undoRecord);
      await waitForSelector('app-custom-chip-add input[placeholder="Search"], input[placeholder="Search"]', host, 1000);
    }
  }

  const chipHost = host.querySelector('app-custom-chip-add') || host;
  if (!chipHost) return 0;

  for (const label of labels || []) {
    const needle = normText(label);
    if (!needle) continue;
    const existing = Array.from(chipHost.querySelectorAll('mat-chip-row, mat-chip')).map((c) => normText(c.textContent));
    if (existing.some((e) => e === needle || e.includes(needle))) continue;

    // Angular 21 mounts input[placeholder="Search"] permanently; Angular 19 uses .add-chip-button
    let searchInput = chipHost.querySelector('input[placeholder="Search"], input[role="combobox"]');
    if (!searchInput) {
      const addBtn = chipHost.querySelector('.add-chip-button');
      if (addBtn) addBtn.click();
      searchInput = await waitForSelector('input[placeholder="Search"], input[role="combobox"]', chipHost, 800);
    }
    if (!searchInput) continue;

    searchInput.focus();
    setNativeInputValue(searchInput, label);
    await sleep(360); // debounceTime(300) in app-custom-chip-add

    const opt = await waitForMatOption(
      (t) => normText(t) === needle,
      750,
      (t) => normText(t).includes(needle),
      { scopeRoot: chipHost }
    );
    let committedLabel = label;
    if (opt) {
      committedLabel = cleanSpaces(opt.textContent) || label;
      opt.click();
    } else {
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
      searchInput.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
    }
    await sleep(180);
    undoRecord.addedChips.push({ host: chipHost, label: committedLabel });
    count++;
  }

  // Ensure search input is left empty so 150ms blur handler never commits stale text
  const trailingInput = chipHost.querySelector('input[placeholder="Search"], input[role="combobox"]');
  if (trailingInput && trailingInput.value) {
    setNativeInputValue(trailingInput, '');
  }
  dismissOpenEdit(host);
  await sleep(160);

  if (count > 0) highlightElement(chipHost, 'filled');
  return count;
}

/**
 * Fill Presenting Complaints (#COMPLAINTS excel-table, chip-add, or classic chip-grid)
 */
async function fillComplaints(op, undoRecord) {
  let count = 0;
  const host = document.querySelector('#COMPLAINTS, app-complaints');
  if (!host) return 0;

  if (op.controlType === 'excel-table') {
    const tbody = host.querySelector('tbody[formarrayname="complaints"]');
    if (!tbody) return 0;

    await scrollBeforeInteract(host);

    const isBlankComplaintRow = (tr) => {
      if (!tr || !tr.cells || tr.cells.length === 0) return false;
      const inp = tr.cells[0]?.querySelector('input');
      if (inp) return !cleanSpaces(inp.value);
      const c0 = normText(tr.cells[0]?.textContent);
      return !c0 || c0 === 'complaints';
    };

    for (const comp of op.items || []) {
      await waitForSafeTableOpen(240);
      const rows = Array.from(tbody.querySelectorAll('tr'));
      const rowIdx = rows.findIndex((tr) => isBlankComplaintRow(tr));
      if (rowIdx < 0) continue;
      const tr = rows[rowIdx];
      const prevRowCount = rows.length;

      let nameInput = tr.cells[0].querySelector(`input[data-key="${rowIdx}_complaint"], input`);
      if (!nameInput) {
        tr.cells[0].click();
        nameInput = await waitForCellInput(
          () => tbody.querySelectorAll('tr')[rowIdx]?.cells[0],
          `input[data-key="${rowIdx}_complaint"], input`,
          1000
        );
      }
      if (!nameInput) continue;

      nameInput.focus();
      setNativeInputValue(nameInput, comp.name);
      await sleep(360);

      const opt = await waitForMatOption(
        (txt) => normText(txt) === normText(comp.name),
        900,
        (txt) => normText(txt).includes(normText(comp.name)),
        { scopeRoot: host }
      );
      if (opt) opt.click();
      else nameInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
      await waitUntil(() => tbody.querySelectorAll('tr').length > prevRowCount, 700);
      await sleep(160);

      const curRow = tbody.querySelectorAll('tr')[rowIdx];
      if (comp.frequency && curRow?.cells[1]) {
        curRow.cells[1].click();
        const freqInput = await waitForCellInput(
          () => tbody.querySelectorAll('tr')[rowIdx]?.cells[1],
          `input[data-key="${rowIdx}_frequency"], input`,
          700
        );
        if (freqInput) {
          setNativeInputValue(freqInput, comp.frequency);
          await sleep(100);
          const fOpt = await waitForMatOption((t) => normText(t).includes(normText(comp.frequency)), 300, null, { scopeRoot: host });
          if (fOpt) fOpt.click();
        }
      }

      if (comp.severity && curRow?.cells[2]) {
        curRow.cells[2].click();
        const sevInput = await waitForCellInput(
          () => tbody.querySelectorAll('tr')[rowIdx]?.cells[2],
          `input[data-key="${rowIdx}_severity"], input`,
          700
        );
        if (sevInput) {
          setNativeInputValue(sevInput, comp.severity);
          await sleep(100);
          const sOpt = await waitForMatOption((t) => normText(t) === normText(comp.severity), 500, null, { scopeRoot: host });
          if (sOpt) sOpt.click();
        }
      }

      if (comp.duration && curRow?.cells[3]) {
        curRow.cells[3].click();
        const durInput = await waitForCellInput(
          () => tbody.querySelectorAll('tr')[rowIdx]?.cells[3],
          `input[data-key="${rowIdx}_duration"], input`,
          700
        );
        if (durInput) {
          setNativeInputValue(durInput, comp.duration);
          await sleep(100);
          const dOpt = await waitForMatOption((t) => normText(t) === normText(comp.duration), 400, null, { scopeRoot: host });
          if (dOpt) dOpt.click();
          else durInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
        }
      }

      dismissOpenEdit(host);
      await sleep(100);

      highlightElement(tbody.querySelectorAll('tr')[rowIdx] || curRow, 'filled');
      undoRecord.addedComplaints.push({ host, rowIndex: rowIdx, name: comp.name });
      count++;
    }
    return count;
  }

  if (op.controlType === 'chip-add') {
    return fillCustomChipAdd(host, (op.items || []).map((c) => c.name), undoRecord);
  }

  const input = host.querySelector('input[placeholder*="complaint" i]');
  if (input) {
    for (const comp of op.items || []) {
      const label = comp.duration ? `${comp.name} (${comp.duration})` : comp.name;
      input.focus();
      setNativeInputValue(input, label);
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
      await sleep(80);
      undoRecord.addedChips.push({ host, label });
      count++;
    }
    if (count > 0) highlightElement(input.closest('mat-form-field') || host, 'filled');
  }
  return count;
}

/**
 * Fill On Drugs (#DRUG_HISTORY / app-drug-history)
 * Always-mounted FormArray table; picking row N pushes row N+1 at bottom while focus stays on row N.
 */
async function fillDrugHistory(op, undoRecord) {
  const host = document.querySelector('#DRUG_HISTORY, app-drug-history');
  if (!host) return 0;

  if (op.controlType === 'rich-text-editor') {
    return fillRichTextEditor(host, (op.items || []).join('\n'), undoRecord);
  }

  const tbody = host.querySelector('tbody[formarrayname="drugs"]');
  if (!tbody) return 0;

  await scrollBeforeInteract(host);
  let count = 0;

  for (const drugName of op.items || []) {
    const needle = normText(drugName);
    if (!needle) continue;

    const existingInputs = Array.from(tbody.querySelectorAll('input[formcontrolname="drugName"]'));
    if (existingInputs.some((inp) => normText(inp.value) === needle)) continue;

    const targetInput = existingInputs.find((inp) => !cleanSpaces(inp.value)) || existingInputs[existingInputs.length - 1];
    if (!targetInput) continue;

    const prevCount = existingInputs.length;
    await scrollBeforeInteract(targetInput);
    targetInput.focus();
    setNativeInputValue(targetInput, drugName);
    await sleep(240); // 0ms debounce + network RTT

    const opt = await waitForMatOption(
      (txt) => normText(txt) === needle,
      900,
      (txt) => normText(txt).includes(needle),
      { scopeRoot: host }
    );

    let committedName = cleanSpaces(drugName);
    if (opt) {
      committedName = cleanSpaces(opt.textContent) || committedName;
      opt.click();
    } else {
      targetInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
      targetInput.dispatchEvent(new Event('blur', { bubbles: true }));
    }

    await waitUntil(
      () => tbody.querySelectorAll('input[formcontrolname="drugName"]').length > prevCount,
      900
    );
    await sleep(220);

    highlightElement(targetInput.closest('tr') || targetInput, 'filled');
    undoRecord.addedDrugHistory.push({ host, name: committedName });
    count++;
  }

  dismissOpenEdit(host);
  await sleep(100);
  return count;
}

/**
 * Fill `@kolkov/angular-editor` inside `<app-custom-editor-add>`
 * Used by General Reports (#VISIT_NOTE_EDITOR), Care Plan (#VISIT_NOTE), and Advice (#ADVICE).
 */
async function fillRichTextEditor(host, contentOrItems, undoRecord) {
  if (!host) return 0;
  const editor = host.querySelector('.angular-editor-textarea[contenteditable="true"], [contenteditable="true"]');
  if (!editor) return 0;

  const lines = Array.isArray(contentOrItems)
    ? contentOrItems.map(cleanSpaces).filter(Boolean)
    : String(contentOrItems || '')
        .split(/\r?\n/)
        .map(cleanSpaces)
        .filter(Boolean);
  if (lines.length === 0) return 0;

  await scrollBeforeInteract(editor);
  const prevHtml = editor.innerHTML;
  undoRecord.editors.push({ host, editor, prevHtml });

  editor.focus();
  editor.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
  await sleep(60);

  const existingText = cleanSpaces(editor.innerText || editor.textContent);
  const newHtml = lines.map((line, i) => (i === 0 && !existingText ? escapeHtml(line) : `<div>${escapeHtml(line)}</div>`)).join('');
  editor.innerHTML = existingText ? `${prevHtml}${newHtml}` : newHtml;

  try {
    editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: lines.join('\n') }));
  } catch {
    editor.dispatchEvent(new Event('input', { bubbles: true }));
  }
  await sleep(60);
  editor.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
  editor.dispatchEvent(new Event('blur', { bubbles: true }));
  await sleep(220); // past app-custom-editor-add 200ms focusout blank check

  highlightElement(host.querySelector('.custom-editor') || editor, 'filled');
  return lines.length;
}

/**
 * Fill General Wellness (#GENERAL_WELLNESS)
 */
async function fillGeneralWellness(op, undoRecord) {
  let count = 0;
  const host = document.querySelector('#GENERAL_WELLNESS, app-general-wellness');
  if (!host) return 0;
  const gw = op.value || {};

  if (gw.addSomeExercise) {
    const inp = host.querySelector('input[formcontrolname="addSomeExercise"]');
    if (inp) {
      undoRecord.inputs.push({ el: inp, prevValue: inp.value });
      setNativeInputValue(inp, gw.addSomeExercise);
      highlightElement(inp.closest('mat-form-field') || inp, 'filled');
      count++;
    }
  }
  if (gw.dietPlan) {
    const inp = host.querySelector('input[formcontrolname="dietPlan"]');
    if (inp) {
      undoRecord.inputs.push({ el: inp, prevValue: inp.value });
      setNativeInputValue(inp, gw.dietPlan);
      highlightElement(inp.closest('mat-form-field') || inp, 'filled');
      count++;
    }
  }
  if (gw.sleepDuration) {
    const unit = gw.durationUnit === 'mins' ? 'mins' : 'hrs';
    const prevActiveToggle = host.querySelector('mat-button-toggle.mat-button-toggle-checked button, mat-button-toggle[aria-pressed="true"] button');
    const toggle = host.querySelector(`mat-button-toggle[value="${unit}"] button, mat-button-toggle[value="${unit}"]`);
    if (toggle) {
      if (prevActiveToggle && prevActiveToggle !== toggle) {
        undoRecord.toggles.push({ restoreEl: prevActiveToggle });
      }
      toggle.click();
      await sleep(80);
    }
    const inp = host.querySelector('input[formcontrolname="sleepDuration"]');
    if (inp) {
      undoRecord.inputs.push({ el: inp, prevValue: inp.value });
      setNativeInputValue(inp, String(gw.sleepDuration));
      highlightElement(inp.closest('mat-form-field') || inp, 'filled');
      count++;
    }
  }
  return count;
}

/**
 * Fill Systemic Examination (#SYSTEMIC_EXAMINATION / app-systemic-examination)
 */
async function fillSystemicExamination(op, undoRecord) {
  let count = 0;
  const host = document.querySelector('#SYSTEMIC_EXAMINATION, app-systemic-examination');
  if (!host) return 0;
  const sys = op.value || {};

  const systemGroups = [
    ['cardiovascular', 'cardiovascularSystem'],
    ['respiratory', 'respiratorySystem'],
    ['abdomen', 'abdomenSystem'],
    ['cns', 'centralNervousSystem'],
  ];

  for (const [dataKey, formArrayName] of systemGroups) {
    const items = Array.isArray(sys[dataKey]) ? sys[dataKey] : [];
    if (!items.length) continue;
    const groupHost = host.querySelector(`[formarrayname="${formArrayName}"]`);
    if (groupHost) {
      count += await fillCustomChipAdd(groupHost, items, undoRecord);
    }
  }

  for (const [dataKey, controlName] of [['pupilsRightSize', 'pupilsRightSize'], ['pupilsLeftSize', 'pupilsLeftSize']]) {
    if (!sys[dataKey]) continue;
    const inp = host.querySelector(`input[formcontrolname="${controlName}"]`);
    if (inp) {
      undoRecord.inputs.push({ el: inp, prevValue: inp.value });
      inp.focus();
      setNativeInputValue(inp, String(sys[dataKey]));
      inp.dispatchEvent(new Event('blur', { bubbles: true }));
      highlightElement(inp.closest('mat-form-field') || inp, 'filled');
      count++;
    }
  }

  return count;
}

/**
 * Fill Ophthalmology (#OPHTHALMOLOGY / app-ophthalmology-chips)
 * Switches across AR / Rx, Visual Acuity, and Slit Lamp Findings sub-tabs (parent FormGroup persists values).
 */
async function fillOphthalmology(op, undoRecord) {
  const host = document.querySelector('#OPHTHALMOLOGY, app-ophthalmology-chips');
  if (!host) return 0;
  const data = op.value || {};
  const arRx = data.arRx || {};
  const va = data.visualAcuity || {};
  const slit = data.slitLamp || {};

  const tabs = Array.from(host.querySelectorAll('[role="tab"]'));
  const origActiveTab = tabs.find((t) => t.getAttribute('aria-selected') === 'true');
  const origTabLabel = cleanSpaces(origActiveTab?.textContent || '');
  let count = 0;
  const ophthUndo = { host, origTabLabel, arRx: [], radios: [], visualAcuity: [], slitLamp: [] };

  const selectSubTab = async (matcherRe, waitSel) => {
    const curTabs = Array.from(host.querySelectorAll('[role="tab"]'));
    const tab = curTabs.find((t) => matcherRe.test(normText(t.textContent)));
    if (!tab) return false;
    if (tab.getAttribute('aria-selected') !== 'true') {
      tab.click();
      await sleep(160);
    }
    if (waitSel) await waitForSelector(waitSel, host, 1000);
    return true;
  };

  await scrollBeforeInteract(host);

  // 1. AR / Rx tab
  if (Object.keys(arRx).length > 0) {
    if (await selectSubTab(/ar\s*\/?\s*rx/, 'app-ar-refraction')) {
      for (const [key, val] of Object.entries(arRx)) {
        if (val == null || val === '') continue;
        if (key === 'lensType' || key === 'lensInstruction') {
          const group = host.querySelector(`mat-radio-group[formcontrolname="${key}"]`);
          if (!group) continue;
          const prevChecked = group.querySelector('mat-radio-button.mat-mdc-radio-checked');
          const prevLabel = cleanSpaces(prevChecked?.textContent || '');
          const btns = Array.from(group.querySelectorAll('mat-radio-button'));
          const hit = btns.find((b) => normText(b.textContent) === normText(val));
          if (hit) {
            const clickEl = hit.querySelector('input[type="radio"], label, .mdc-radio') || hit;
            clickEl.click();
            await sleep(80);
            highlightElement(group, 'filled');
            ophthUndo.radios.push({ groupName: key, prevLabel });
            count++;
          }
          continue;
        }
        const inp = host.querySelector(`app-ar-refraction input[formcontrolname="${key}"]`);
        if (!inp) continue;
        ophthUndo.arRx.push({ key, prevValue: inp.value });
        inp.focus();
        setNativeInputValue(inp, String(val));
        inp.dispatchEvent(new Event('blur', { bubbles: true }));
        highlightElement(inp.closest('mat-form-field') || inp, 'filled');
        count++;
      }
    }
  }

  // 2. Visual Acuity tab
  if (Object.keys(va).length > 0) {
    if (await selectSubTab(/visual\s+acuity/, 'app-visual-acuity')) {
      for (const [key, val] of Object.entries(va)) {
        if (val == null || val === '') continue;
        const inp = host.querySelector(`app-visual-acuity [formcontrolname="${key}"]`);
        if (!inp) continue;
        ophthUndo.visualAcuity.push({ key, prevValue: inp.value });
        inp.focus();
        setNativeInputValue(inp, String(val));
        inp.dispatchEvent(new Event('blur', { bubbles: true }));
        highlightElement(inp.closest('mat-form-field') || inp, 'filled');
        count++;
      }
    }
  }

  // 3. Slit Lamp Findings tab (26 inputs, NO formcontrolname attribute -> match by .finding-row label + col 0=OD, 1=OS)
  if (Object.keys(slit).length > 0) {
    if (await selectSubTab(/slit\s+lamp/, 'app-slit-lamp-findings')) {
      const rows = Array.from(host.querySelectorAll('app-slit-lamp-findings .finding-row, app-slit-lamp-findings tbody tr'));
      for (const [rowLabel, vals] of Object.entries(slit)) {
        const want = normText(rowLabel);
        const row = rows.find((r) => {
          const firstTxt = normText(r.querySelector('.finding-label, .label, td:first-child, span')?.textContent || r.textContent);
          return firstTxt === want || firstTxt.startsWith(want);
        });
        if (!row) continue;
        const inputs = Array.from(row.querySelectorAll('input'));
        if (vals.od && inputs[0]) {
          ophthUndo.slitLamp.push({ rowLabel, side: 0, prevValue: inputs[0].value });
          inputs[0].focus();
          setNativeInputValue(inputs[0], String(vals.od));
          inputs[0].dispatchEvent(new Event('blur', { bubbles: true }));
          highlightElement(inputs[0].closest('mat-form-field') || inputs[0], 'filled');
          count++;
        }
        if (vals.os && inputs[1]) {
          ophthUndo.slitLamp.push({ rowLabel, side: 1, prevValue: inputs[1].value });
          inputs[1].focus();
          setNativeInputValue(inputs[1], String(vals.os));
          inputs[1].dispatchEvent(new Event('blur', { bubbles: true }));
          highlightElement(inputs[1].closest('mat-form-field') || inputs[1], 'filled');
          count++;
        }
      }
    }
  }

  // Restore original tab if we switched
  if (origTabLabel) {
    await selectSubTab(new RegExp(`^${origTabLabel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i'), null);
  }
  if (count > 0) undoRecord.ophthalmology.push(ophthUndo);
  return count;
}

/**
 * Fill Advice (#ADVICE / app-advice — rich-text-editor on Angular 21 OR chip-autocomplete on Angular 19)
 */
async function fillAdvice(op, undoRecord) {
  const host = document.querySelector('#ADVICE, app-advice');
  if (!host) return 0;

  if (op.controlType === 'rich-text-editor' || host.querySelector('.angular-editor-textarea')) {
    return fillRichTextEditor(host, op.items || [], undoRecord);
  }

  let count = 0;
  const input = host.querySelector('input[formcontrolname="adviceInput"], input[placeholder*="advice" i]');
  if (!input) return 0;

  for (const item of op.items || []) {
    const existingChips = Array.from(host.querySelectorAll('mat-chip-row')).map((c) => normText(c.textContent));
    if (existingChips.some((c) => c.includes(normText(item)))) continue;

    input.focus();
    setNativeInputValue(input, item);
    await sleep(180);

    const opt = await waitForMatOption(
      (txt) => normText(txt) === normText(item),
      500,
      (txt) => normText(txt).includes(normText(item)),
      { scopeRoot: host }
    );
    if (opt) opt.click();
    else {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
    }
    await sleep(140);
    undoRecord.addedAdvice.push({ host, label: item });
    count++;
  }

  if (count > 0) highlightElement(host.querySelector('mat-form-field') || host, 'filled');
  return count;
}

/**
 * Fill Habits (#HABITS / app-habits — Angular 21 chip-add + Yes/No toggle OR Angular 19 habits-list)
 */
async function fillHabits(op, undoRecord, warnings = []) {
  const host = document.querySelector('#HABITS, app-habits');
  if (!host) return 0;

  if (op.controlType === 'chip-add' || host.querySelector('app-custom-chip-add, textarea.habits-default-note-input')) {
    const labels = (op.items || []).map((h) => (typeof h === 'string' ? h : h.habitName)).filter(Boolean);
    return fillCustomChipAdd(host, labels, undoRecord, { toggleValue: op.toggleValue });
  }

  let count = 0;
  const searchInput = host.querySelector('input[placeholder="Habits"], input[placeholder*="habit" i]');
  if (!searchInput) return 0;

  for (const habit of op.items || []) {
    const targetName = habit.habitName;
    if (!targetName) continue;

    const existingRows = Array.from(host.querySelectorAll('[formarrayname="conditionDetails"] .condition-inputs'));
    if (existingRows.some((r) => normText(r.querySelector('span')?.textContent).includes(normText(targetName)))) {
      continue;
    }

    searchInput.focus();
    setNativeInputValue(searchInput, targetName);
    await sleep(380);

    const opt = await waitForMatOption(
      (txt) => normText(txt) === normText(targetName),
      1200,
      (txt) => normText(txt).includes(normText(targetName)),
      { scopeRoot: host }
    );
    if (!opt) {
      highlightElement(searchInput.closest('mat-form-field') || host, 'warn');
      setNativeInputValue(searchInput, '');
      searchInput.dispatchEvent(new Event('blur', { bubbles: true }));
      warnings.push({ category: 'habit', spoken: targetName, alternatives: [] });
      await sleep(80);
      continue;
    }

    opt.click();
    await sleep(200);

    const rows = Array.from(host.querySelectorAll('[formarrayname="conditionDetails"] .condition-inputs'));
    const row = rows.find((r) => normText(r.querySelector('span')?.textContent).includes(normText(targetName))) || rows[rows.length - 1];
    if (!row) continue;

    if (habit.habitPattern) {
      const pToggle = row.querySelector(
        `mat-button-toggle-group[formcontrolname="habitPattern"] mat-button-toggle[value="${habit.habitPattern}"] button, mat-button-toggle[value="${habit.habitPattern}"] button`
      );
      if (pToggle) {
        pToggle.click();
        await sleep(80);
      }
    }

    if (habit.habitHistory) {
      const hToggle = row.querySelector(
        `mat-button-toggle-group[formcontrolname="habitHistory"] mat-button-toggle[value="${habit.habitHistory}"] button, mat-button-toggle[value="${habit.habitHistory}"] button`
      );
      if (hToggle) {
        hToggle.click();
        await sleep(80);
      }
    }

    if (habit.consumption) {
      const consInp = row.querySelector('input[formcontrolname="consumption"]');
      if (consInp) {
        consInp.focus();
        setNativeInputValue(consInp, habit.consumption);
        await sleep(160);
        const cOpt = await waitForMatOption((t) => normText(t) === normText(habit.consumption), 400, null, { scopeRoot: host });
        if (cOpt) {
          cOpt.click();
          await sleep(80);
        } else {
          consInp.dispatchEvent(new Event('blur', { bubbles: true }));
          await sleep(60);
        }
      }
    }

    highlightElement(row, 'filled');
    undoRecord.addedHabits.push({ host, habitName: targetName });
    count++;
  }

  dismissOpenEdit(host);
  await sleep(60);
  return count;
}

function readMatSelectValueText(select) {
  if (!select) return '';
  const valEl = select.querySelector('.mat-mdc-select-value-text');
  return valEl ? (valEl.textContent || '').trim() : '';
}

async function fillSingleMatSelect(host, formControlName, targetText, highlight = true) {
  const select = host.querySelector(`mat-select[formcontrolname="${formControlName}"]`);
  if (!select) return { ok: false, prevText: '' };
  const prevText = readMatSelectValueText(select);
  select.click();
  await sleep(140);
  const opt = await waitForMatOption(
    (t) => normText(t) === normText(targetText),
    800,
    (t) => normText(t).includes(normText(targetText)),
    { scopeRoot: host }
  );
  if (opt) {
    opt.click();
    await sleep(140);
    if (highlight) highlightElement(select.closest('mat-form-field') || select, 'filled');
    return { ok: true, prevText };
  }
  const backdrop = document.querySelector('.cdk-overlay-backdrop');
  if (backdrop) backdrop.click();
  await sleep(80);
  return { ok: false, prevText };
}

/**
 * Fill Women Wellness (#WOMEN_WELLNESS / app-women-wellness)
 */
async function fillWomenWellness(op, undoRecord) {
  let count = 0;
  const host = document.querySelector('#WOMEN_WELLNESS, app-women-wellness');
  if (!host) return 0;
  const ww = op.value || {};

  const getCheckedToggleValue = (values) => {
    for (const v of values) {
      const t = host.querySelector(`mat-button-toggle[value="${v}"]`);
      const btn = t?.querySelector('button') || t;
      if (t?.classList.contains('mat-button-toggle-checked') || btn?.getAttribute('aria-pressed') === 'true') {
        return v;
      }
    }
    return '';
  };

  const clickWomenToggle = async (value) => {
    const toggle = host.querySelector(`mat-button-toggle[value="${value}"]`);
    if (!toggle) return { ok: false, changed: false };
    const btn = toggle.querySelector('button') || toggle;
    const isChecked =
      toggle.classList.contains('mat-button-toggle-checked') ||
      btn.getAttribute('aria-pressed') === 'true';
    if (!isChecked) {
      btn.click();
      await sleep(180);
    }
    highlightElement(toggle.closest('mat-button-toggle-group') || toggle, 'filled');
    return { ok: true, changed: !isChecked };
  };

  const prevPregnancyStatus = getCheckedToggleValue(['Pregnant', 'Non Pregnant']);
  let pregnancyToggledFromEmpty = false;
  if (ww.pregnancyStatus) {
    const res = await clickWomenToggle(ww.pregnancyStatus);
    if (res.ok) {
      if (res.changed) {
        if (!prevPregnancyStatus) {
          pregnancyToggledFromEmpty = true;
          undoRecord.womenWellnessReset.push({ host, toggleValue: ww.pregnancyStatus, prevToggleValue: '', triggersFullReset: true });
        } else {
          undoRecord.womenWellnessReset.push({ host, toggleValue: ww.pregnancyStatus, prevToggleValue: prevPregnancyStatus, triggersFullReset: false });
        }
      }
      count++;
    }
  }

  for (const fieldName of ['gravidaValue', 'paraValue', 'livingValue', 'abortionValue']) {
    if (ww[fieldName] === undefined || ww[fieldName] === '') continue;
    const inp = await waitForSelector(`input[formcontrolname="${fieldName}"]`, host, 800);
    if (inp && !inp.readOnly) {
      undoRecord.inputs.push({ el: inp, prevValue: inp.value });
      inp.focus();
      setNativeInputValue(inp, String(ww[fieldName]));
      inp.dispatchEvent(new Event('blur', { bubbles: true }));
      highlightElement(inp.closest('mat-form-field') || inp, 'filled');
      count++;
    }
  }

  if (ww.cycles) {
    const prevCycles = getCheckedToggleValue(['Regular', 'Irregular']);
    const res = await clickWomenToggle(ww.cycles);
    if (res.ok) {
      if (res.changed && !pregnancyToggledFromEmpty) {
        undoRecord.womenWellnessReset.push({ host, toggleValue: ww.cycles, prevToggleValue: prevCycles, triggersFullReset: false });
      }
      count++;
    }
  }
  if (ww.days !== undefined && ww.days !== '') {
    const daysInp = await waitForSelector('input[formcontrolname="days"]', host, 600);
    if (daysInp) {
      undoRecord.inputs.push({ el: daysInp, prevValue: daysInp.value });
      daysInp.focus();
      setNativeInputValue(daysInp, String(ww.days));
      daysInp.dispatchEvent(new Event('blur', { bubbles: true }));
      highlightElement(daysInp.closest('mat-form-field') || daysInp, 'filled');
      count++;
    }
  }

  if (ww.bleeding) {
    const sel = await fillSingleMatSelect(host, 'bleeding', ww.bleeding);
    if (sel.ok) {
      undoRecord.womenWellnessSelects.push({ host, formControlName: 'bleeding', prevText: sel.prevText });
      count++;
    }
  }

  if (ww.uterusPalpableCorrespondingWeeks !== undefined && ww.uterusPalpableCorrespondingWeeks !== '') {
    const uInp = await waitForSelector('input[formcontrolname="uterusPalpableCorrespondingWeeks"]', host, 700);
    if (uInp) {
      undoRecord.inputs.push({ el: uInp, prevValue: uInp.value });
      uInp.focus();
      setNativeInputValue(uInp, String(ww.uterusPalpableCorrespondingWeeks));
      uInp.dispatchEvent(new Event('blur', { bubbles: true }));
      highlightElement(uInp.closest('mat-form-field') || uInp, 'filled');
      count++;
    }
  }

  if (ww.fetalHeartRate) {
    const sel = await fillSingleMatSelect(host, 'fetalHeartRate', ww.fetalHeartRate);
    if (sel.ok) {
      undoRecord.womenWellnessSelects.push({ host, formControlName: 'fetalHeartRate', prevText: sel.prevText });
      count++;
      if (ww.fetalHeartRateValue !== undefined && ww.fetalHeartRateValue !== '') {
        await sleep(120);
        const fhrInp = await waitForSelector('input[formcontrolname="fetalHeartRateValue"]', host, 900);
        if (fhrInp) {
          undoRecord.inputs.push({ el: fhrInp, prevValue: fhrInp.value });
          fhrInp.focus();
          setNativeInputValue(fhrInp, String(ww.fetalHeartRateValue));
          fhrInp.dispatchEvent(new Event('blur', { bubbles: true }));
          highlightElement(fhrInp.closest('mat-form-field') || fhrInp, 'filled');
          count++;
        }
      }
    }
  }

  if (ww.fetalMovements) {
    const sel = await fillSingleMatSelect(host, 'fetalMovements', ww.fetalMovements);
    if (sel.ok) {
      undoRecord.womenWellnessSelects.push({ host, formControlName: 'fetalMovements', prevText: sel.prevText });
      count++;
    }
  }

  if (ww.previousPregnancy) {
    const sel = await fillSingleMatSelect(host, 'previousPregnancy', ww.previousPregnancy);
    if (sel.ok) {
      undoRecord.womenWellnessSelects.push({ host, formControlName: 'previousPregnancy', prevText: sel.prevText });
      count++;
    }
  }

  return count;
}

/**
 * Fill Referred To Doctor (#REFERRED_TO_DOCTOR / #REFFERED_TO_DOCTOR / app-referred-to-doctor)
 */
async function fillReferredToDoctor(op, undoRecord) {
  let count = 0;
  const host = document.querySelector('#REFERRED_TO_DOCTOR, #REFFERED_TO_DOCTOR, app-referred-to-doctor');
  if (!host) return 0;

  const input = host.querySelector('input[placeholder="New doctor..."], input[placeholder*="doctor" i], input');
  if (!input) return 0;

  for (const docName of op.items || []) {
    const existingChips = Array.from(host.querySelectorAll('mat-chip-row')).map((c) => normText(c.textContent));
    if (existingChips.some((c) => c.includes(normText(docName)))) continue;

    input.focus();
    setNativeInputValue(input, docName);
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
    await sleep(120);

    let afterChips = Array.from(host.querySelectorAll('mat-chip-row')).map((c) => normText(c.textContent));
    if (!afterChips.some((c) => c.includes(normText(docName)))) {
      input.dispatchEvent(new Event('blur', { bubbles: true }));
      await sleep(100);
      afterChips = Array.from(host.querySelectorAll('mat-chip-row')).map((c) => normText(c.textContent));
    }

    if (afterChips.some((c) => c.includes(normText(docName)))) {
      undoRecord.addedReferredDoctors.push({ host, label: docName });
      count++;
    }
  }

  if (count > 0) highlightElement(host.querySelector('mat-form-field') || host, 'filled');
  return count;
}

function normAlphaNum(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function isBlankInvestigationRow(tr) {
  if (!tr || !tr.cells || tr.cells.length === 0) return false;
  const lastCell = tr.cells[tr.cells.length - 1];
  // Angular 21 only renders span.icon-delete on populated rows (note: Angular 19 renders button[mattooltip="Delete"] on blank rows too!)
  if (lastCell?.querySelector('.icon-delete')) return false;
  const inp = tr.cells[0]?.querySelector('input');
  if (inp) return !cleanSpaces(inp.value);
  const c0 = normText(tr.cells[0]?.textContent);
  return !c0 || c0 === 'service';
}

function countFilledInvestigationRows(tbody) {
  return Array.from(tbody.querySelectorAll('tr')).filter((tr) => !isBlankInvestigationRow(tr)).length;
}

function findMatchingFavoriteChip(host, inv) {
  const chips = Array.from(host.querySelectorAll('div.chip'));
  if (!chips.length) return null;
  const candidates = [inv.investigationName, inv.spokenName].filter(Boolean).map(normAlphaNum);
  const invAliases = {
    cbc: ['complete blood count', 'cbc'],
    cbp: ['complete blood count', 'cbc'],
    hba1c: ['hba1c', 'glycated hemoglobin'],
    fbs: ['blood sugar fasting', 'fasting blood sugar'],
    ppbs: ['blood sugar postprandial', 'post prandial blood sugar'],
    rbs: ['blood sugar random', 'random blood sugar'],
    tsh: ['tsh', 'thyroid'],
    lft: ['liver function', 'lft'],
    rft: ['renal function', 'rft', 'kft'],
    lipid: ['lipid profile'],
    cxr: ['x ray chest', 'chest x ray'],
    ecg: ['ecg', 'electrocardiogram'],
  };
  const expanded = new Set(candidates);
  for (const c of candidates) {
    for (const [abbr, aliases] of Object.entries(invAliases)) {
      if (c === abbr || c.includes(abbr)) {
        aliases.forEach((a) => expanded.add(a));
      }
    }
  }

  let best = null;
  for (const chip of chips) {
    const raw = normText(chip.textContent);
    if (!raw || raw === 'favorite') continue;
    if (chip.classList.contains('selected') || chip.classList.contains('active')) continue;
    const chipClean = normAlphaNum(raw);
    for (const want of expanded) {
      if (!want) continue;
      if (chipClean === want) return chip;
      if (want.length >= 3 && (chipClean.includes(want) || want.includes(chipClean))) {
        best = best || chip;
      }
    }
  }
  return best;
}

async function waitForCellInput(getCellFn, inputSelector, timeoutMs = 1000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const cell = typeof getCellFn === 'function' ? getCellFn() : getCellFn;
    if (cell && cell.isConnected) {
      const el = cell.querySelector(inputSelector);
      if (el && el.isConnected) return el;
    }
    await sleep(35);
  }
  return null;
}

async function fillInvestigationRowMeta(host, tbody, rowIdx, inv) {
  const getRow = () => tbody.querySelectorAll('tr')[rowIdx];
  const tr = getRow();
  if (!tr) return;
  const headers = Array.from(host.querySelectorAll('table thead th')).map((th) => normText(th.textContent));
  const isV2InvTable = headers.some((h) => h.includes('type / department') || h.includes('remarks'));
  const typeCol = isV2InvTable ? headers.findIndex((h) => h === 'type') : -1;
  const remCol = headers.findIndex((h) => h.includes('remarks'));

  // Optional Order Type (`STAT` / `Scheduled` / `Routine`)
  const typeCellInit = typeCol >= 0 ? getRow()?.cells[typeCol] : null;
  if (inv.orderType && typeCellInit && !typeCellInit.classList.contains('cell-disabled')) {
    typeCellInit.click();
    const inp = await waitForCellInput(() => getRow()?.cells[typeCol], 'input', 700);
    if (inp) {
      inp.click(); // Angular 21 Type cell opens popover on clicking the mounted input!
      await sleep(140);
      const opt = await waitForMatOption(
        (t) => normText(t) === normText(inv.orderType),
        700,
        (t) => normText(t).includes(normText(inv.orderType)),
        { scopeRoot: host }
      );
      if (opt) {
        opt.click();
        await sleep(160);
      } else {
        dismissOpenEdit(host);
        await sleep(100);
      }
    }
  }

  // Optional Remarks (max 500 chars)
  const remCellInit = remCol >= 0 ? getRow()?.cells[remCol] : null;
  if (inv.remarks && remCellInit && !remCellInit.classList.contains('cell-disabled')) {
    remCellInit.click();
    const inp = await waitForCellInput(() => getRow()?.cells[remCol], `input[data-key="${rowIdx}_remarks"], input`, 700);
    if (inp) {
      inp.focus();
      setNativeInputValue(inp, String(inv.remarks).slice(0, 500));
      dismissOpenEdit(host);
      await sleep(120);
    }
  }
}

/**
 * Fill Investigations / Services (#INVESTIGATIONS excel-table or classic app-procedures)
 * Fixes Entry #2/#3 overwrite by:
 *  - Matching Favorite quick-add chips first (instant row append, zero API failure risk)
 *  - Strictly targeting trailing blank rows (text "Service" & NO .icon-delete) — NEVER re-clicking populated rows (which onServiceBlur wipes!)
 *  - Waiting for committed row count to increment before adding the next entry
 */
async function fillInvestigations(op, undoRecord, warnings = [], customHost = null) {
  let count = 0;

  if (op.controlType === 'excel-table' || customHost) {
    const host = customHost || document.querySelector('#INVESTIGATIONS, app-investigation');
    const tbody = host?.querySelector('tbody[formarrayname="services"]');
    if (!host || !tbody) return 0;

    await scrollBeforeInteract(host);

    for (const inv of op.items || []) {
      const targetName = cleanSpaces(inv.investigationName || inv.spokenName);
      if (!targetName) continue;
      const needle = normText(targetName);
      const spokenNeedle = normText(inv.spokenName || targetName);

      // Avoid duplicates already present in populated rows
      const existingNames = Array.from(tbody.querySelectorAll('tr'))
        .filter((tr) => !isBlankInvestigationRow(tr))
        .map((tr) => normText(tr.cells[0]?.textContent));
      if (existingNames.some((n) => n === needle || (spokenNeedle.length >= 3 && n.includes(spokenNeedle)))) continue;

      // Fast Path: Favorite chips (instant, resilient even if get-investigation-data returns 500)
      const favChip = !customHost ? findMatchingFavoriteChip(host, inv) : null;
      if (favChip) {
        const prevFilled = countFilledInvestigationRows(tbody);
        await scrollBeforeInteract(favChip);
        favChip.click();
        const added = await waitUntil(() => countFilledInvestigationRows(tbody) > prevFilled, 1000);
        if (added) {
          await sleep(160);
          const allRows = Array.from(tbody.querySelectorAll('tr'));
          const filledRows = allRows.filter((r) => !isBlankInvestigationRow(r));
          const addedRow = filledRows[filledRows.length - 1];
          const addedIdx = allRows.indexOf(addedRow);
          const committedName = cleanSpaces(addedRow?.cells[0]?.textContent || targetName);
          await fillInvestigationRowMeta(host, tbody, addedIdx, inv);
          dismissOpenEdit(host);
          await sleep(140);
          highlightElement(tbody.querySelectorAll('tr')[addedIdx] || addedRow, 'filled');
          undoRecord.addedInvestigations.push({ host, name: committedName });
          count++;
          continue;
        }
      }

      // Standard Click-to-Edit Path: strictly target trailing blank row!
      await waitForSafeTableOpen(240);
      const rows = Array.from(tbody.querySelectorAll('tr'));
      const rowIdx = rows.findIndex((tr) => isBlankInvestigationRow(tr));
      if (rowIdx < 0) continue;
      const tr = rows[rowIdx];
      const prevFilled = countFilledInvestigationRows(tbody);

      await scrollBeforeInteract(tr);
      // Reuse already-open empty input on blank row (Angular 19 auto-opens row+1 service after 100ms!)
      let input = tr.cells[0].querySelector(`input[data-key="${rowIdx}_service"], input[formcontrolname="investigationName"]`);
      if (!input) {
        tr.cells[0].click();
        input = await waitForCellInput(
          () => tbody.querySelectorAll('tr')[rowIdx]?.cells[0],
          `input[data-key="${rowIdx}_service"], input[formcontrolname="investigationName"]`,
          1000
        );
      }
      if (!input) continue;

      input.focus();
      setNativeInputValue(input, targetName);
      await sleep(380); // debounceTime(300)

      let opt = await waitForMatOption(
        (txt) => normText(txt) === needle,
        1500,
        (txt) => normText(txt).includes(needle.slice(0, Math.min(needle.length, 14))),
        { scopeRoot: host }
      );
      if (!opt && spokenNeedle !== needle && spokenNeedle.length >= 2) {
        setNativeInputValue(input, inv.spokenName);
        await sleep(380);
        opt = await waitForMatOption(
          (txt) => normText(txt) === spokenNeedle,
          1200,
          (txt) => normText(txt).includes(spokenNeedle),
          { scopeRoot: host }
        );
      }

      if (opt) {
        const optName = cleanSpaces(opt.textContent) || targetName;
        opt.click();
        await waitUntil(() => countFilledInvestigationRows(tbody) > prevFilled, 1000);
        await sleep(200);
        const updatedRow = tbody.querySelectorAll('tr')[rowIdx];
        const committedName = cleanSpaces(updatedRow?.cells[0]?.textContent || optName);
        await fillInvestigationRowMeta(host, tbody, rowIdx, inv);
        dismissOpenEdit(host);
        await sleep(140);
        highlightElement(tbody.querySelectorAll('tr')[rowIdx] || updatedRow || tr, 'filled');
        undoRecord.addedInvestigations.push({ host, name: committedName });
        count++;
      } else {
        // Clear cleanly so onServiceBlur doesn't leave dirty state
        setNativeInputValue(input, '');
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 27, bubbles: true }));
        dismissOpenEdit(host);
        await sleep(220);
        highlightElement(tr, 'warn');
        warnings.push({ category: 'investigation', spoken: targetName, alternatives: [] });
      }
    }

    // Dismiss any auto-focused trailing blank cell cleanly
    dismissOpenEdit(host);
    await sleep(120);
    return count;
  }

  // Classic app-procedures form (Angular 19 legacy)
  const host = document.querySelector('app-procedures');
  if (!host) return 0;
  const input = host.querySelector('input[formcontrolname="investigationName"]');
  const addBtn = host.querySelector('button[mat-mini-fab]');
  if (!input || !addBtn) return 0;

  for (const inv of op.items || []) {
    const targetName = inv.investigationName || inv.spokenName;
    input.focus();
    setNativeInputValue(input, targetName);
    await sleep(220);
    const opt = await waitForMatOption(
      (txt) => normText(txt) === normText(targetName),
      1500,
      (txt) => normText(txt).includes(normText(targetName).slice(0, 10)),
      { scopeRoot: host }
    );
    if (opt) {
      opt.click();
      await sleep(250);
      addBtn.click();
      await sleep(150);
      undoRecord.addedInvestigations.push({ host, name: targetName, classic: true });
      count++;
    }
  }
  if (count > 0) highlightElement(host.querySelector('table') || host, 'filled');
  return count;
}

function isBlankDiagnosisExcelRow(tr) {
  if (!tr || !tr.cells || tr.cells.length < 2) return false;
  const cell = tr.cells[1];
  const inp = cell.querySelector('input');
  if (inp) return !cleanSpaces(inp.value);
  const txt = normText(cell.textContent);
  return !txt || txt === 'diagnosis name';
}

function countFilledDiagnosisExcelRows(tbody) {
  return Array.from(tbody.querySelectorAll('tr')).filter((tr) => !isBlankDiagnosisExcelRow(tr)).length;
}

/**
 * Fill Diagnosis (#DIAGNOSIS — Angular 21 Excel `table.diagnosis-table`, Angular 19 `diagnosis-form`, or `classic-diagnosis`)
 * Handles Diagnosis Excel auto-open of `#diagnosis-(i+1)` and strict master-only blur deletion.
 */
async function fillDiagnosis(op, undoRecord, warnings = []) {
  let count = 0;
  const host = document.querySelector('#DIAGNOSIS, app-diagnosis');
  if (!host) return 0;

  // 1. Angular 21 Excel Table Mode (`table.diagnosis-table` / `table.bordered-table`)
  if (op.controlType === 'excel-view' || host.querySelector('table.diagnosis-table')) {
    const table = host.querySelector('table.diagnosis-table, table.bordered-table');
    const tbody = table?.querySelector('tbody');
    if (!tbody) return 0;

    await scrollBeforeInteract(host);

    for (const diag of op.items || []) {
      const targetName = cleanSpaces(diag.name || diag.spokenName);
      if (!targetName) continue;
      const needle = normText(targetName);
      const spokenNeedle = normText(diag.spokenName || targetName);
      const codeNeedle = normText(diag.code || '');

      // Switch diagnosis type toggle ONLY when not already checked (clicking an already-checked toggle blurs auto-opened #diagnosis-1!)
      const typeVal = diag.type || 'Provisional';
      const toggleEl = host.querySelector(`mat-button-toggle[value="${typeVal}"]`);
      const toggleBtn = toggleEl?.querySelector('button') || toggleEl;
      const alreadyChecked =
        toggleEl?.classList.contains('mat-button-toggle-checked') ||
        toggleBtn?.getAttribute('aria-pressed') === 'true';
      if (toggleBtn && !alreadyChecked) {
        toggleBtn.click();
        await sleep(220);
      }

      // Skip duplicates already committed
      const existingNames = Array.from(tbody.querySelectorAll('tr'))
        .filter((tr) => !isBlankDiagnosisExcelRow(tr))
        .map((tr) => normText(tr.cells[1]?.textContent));
      if (existingNames.some((n) => n === needle || n.includes(needle))) continue;

      const prevFilled = countFilledDiagnosisExcelRows(tbody);

      // CRITICAL: Picking Entry #1 auto-mounts & focuses `#diagnosis-1`! Reuse already-open empty input instead of re-clicking!
      await waitForSafeTableOpen(240);
      let diagInput = Array.from(tbody.querySelectorAll('input[id^="diagnosis-"]')).find((inp) => !cleanSpaces(inp.value)) || null;
      let targetRow = diagInput?.closest('tr') || null;

      if (!diagInput) {
        const rows = Array.from(tbody.querySelectorAll('tr'));
        const rowIdx = rows.findIndex((tr) => isBlankDiagnosisExcelRow(tr));
        if (rowIdx < 0) continue;
        targetRow = rows[rowIdx];
        await scrollBeforeInteract(targetRow);
        targetRow.cells[1].click();
        diagInput = await waitForCellInput(
          () => tbody.querySelectorAll('tr')[rowIdx]?.cells[1],
          `input#diagnosis-${rowIdx}, input[id^="diagnosis-"]`,
          1000
        );
      }
      if (!diagInput) continue;

      const matchDiagOpt = (txt, queryNeedle) => {
        const beforePipe = normText(txt.split('|')[0]);
        return beforePipe === queryNeedle;
      };
      const fallbackDiagOpt = (txt, queryNeedle) => {
        const beforePipe = normText(txt.split('|')[0]);
        const afterPipe = normText(txt.split('|')[1] || '');
        return beforePipe.includes(queryNeedle) || (codeNeedle && codeNeedle !== 'r69' && afterPipe === codeNeedle);
      };

      const queries = [];
      queries.push(targetName);
      if (spokenNeedle && spokenNeedle !== needle) queries.push(cleanSpaces(diag.spokenName));
      const firstWord = targetName.split(/\s+/)[0];
      if (firstWord && firstWord.length >= 3 && normText(firstWord) !== needle) queries.push(firstWord);

      let opt = null;
      for (const q of queries) {
        const qNeedle = normText(q);
        diagInput.focus();
        setNativeInputValue(diagInput, q);
        await sleep(240); // 0ms debounce in Excel mode
        opt = await waitForMatOption(
          (txt) => matchDiagOpt(txt, qNeedle),
          900,
          (txt) => fallbackDiagOpt(txt, qNeedle),
          { scopeRoot: host }
        );
        if (opt) break;
      }

      if (opt) {
        const optDisplay = cleanSpaces((opt.textContent || '').split('|')[0]) || targetName;
        opt.click();
        await waitUntil(() => countFilledDiagnosisExcelRows(tbody) > prevFilled, 900);
        await sleep(160);
        const filledRows = Array.from(tbody.querySelectorAll('tr')).filter((r) => !isBlankDiagnosisExcelRow(r));
        const committedRow = filledRows[filledRows.length - 1] || targetRow;
        const committedName = cleanSpaces(committedRow?.cells[1]?.textContent || optDisplay);
        highlightElement(committedRow, 'filled');
        undoRecord.addedDiagnoses.push({ host, name: committedName, type: typeVal, mode: 'excel-view' });
        count++;
      } else {
        // Strict Excel mode deletes unmatched text on blur after 200ms -> clear cleanly & warn!
        setNativeInputValue(diagInput, '');
        diagInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 27, bubbles: true }));
        dismissOpenEdit(host);
        await sleep(250);
        warnings.push({ category: 'diagnosis', spoken: targetName, alternatives: diag.alternatives || [] });
      }
    }

    // Dismiss auto-opened trailing `#diagnosis-N` cleanly
    const openTrailing = tbody.querySelector('input[id^="diagnosis-"]');
    if (openTrailing && !cleanSpaces(openTrailing.value)) {
      dismissOpenEdit(host);
      await sleep(220);
    }
    return count;
  }

  // 2. Angular 19 Form Mode (`diagnosis-form`)
  if (op.controlType === 'diagnosis-form') {
    for (const diag of op.items || []) {
      const typeVal = diag.type || 'Provisional';
      const toggleBtn = host.querySelector(`mat-button-toggle[value="${typeVal}"] button, mat-button-toggle[value="${typeVal}"]`);
      if (toggleBtn) {
        toggleBtn.click();
        await sleep(80);
      }

      const nameInput = host.querySelector('input[formcontrolname="diagnosisInput"]');
      const codeInput = host.querySelector('input[formcontrolname="codeInput"]');
      if (!nameInput) continue;

      nameInput.focus();
      setNativeInputValue(nameInput, diag.name);
      await sleep(360);

      const opt = await waitForMatOption((txt) => normText(txt).includes(normText(diag.name)), 1200, null, { scopeRoot: host });
      if (opt) {
        opt.click();
        await sleep(180);
      } else {
        if (codeInput) {
          setNativeInputValue(codeInput, diag.code || 'R69');
          await sleep(60);
        }
        const addBtn = host.querySelector('button[mattooltip="Add"], .box button[mat-icon-button]');
        if (addBtn) addBtn.click();
        await sleep(160);
      }

      undoRecord.addedDiagnoses.push({ host, name: diag.name, type: typeVal, mode: 'diagnosis-form' });
      count++;
    }
    if (count > 0) highlightElement(host.querySelector('.box') || host, 'filled');
    return count;
  }

  // 3. Classic Diagnosis Mode
  if (op.controlType === 'classic-diagnosis') {
    const provInput = host.querySelector('input[formcontrolname="provisionalDiagnosis"]');
    if (provInput && (op.items || []).length > 0) {
      undoRecord.inputs.push({ el: provInput, prevValue: provInput.value });
      const combined = op.items.map((d) => (d.code ? `${d.name} (${d.code})` : d.name)).join(', ');
      setNativeInputValue(provInput, combined);
      highlightElement(provInput.closest('mat-form-field') || provInput, 'filled');
      return op.items.length;
    }
  }

  return count;
}

/**
 * Fill Care Plan (#CAREPLAN mat-select OR Angular 21 #VISIT_NOTE rich-text-editor)
 */
async function fillCarePlan(op, undoRecord) {
  const host =
    document.querySelector('#CAREPLAN, app-care-plan') ||
    document.querySelector('#VISIT_NOTE, app-visitnote');
  if (!host) return 0;
  const cp = op.value || {};

  if (op.controlType === 'rich-text-editor' || host.querySelector('.angular-editor-textarea')) {
    const text = cleanSpaces(cp.rawText || cp.others || (cp.selected || []).join(', '));
    if (!text) return 0;
    return fillRichTextEditor(host, text, undoRecord);
  }

  let count = 0;
  if ((cp.selected || []).length > 0) {
    const select = host.querySelector('mat-select');
    if (select) {
      select.click();
      await sleep(150);
      for (const item of cp.selected) {
        const opt = await waitForMatOption((t) => normText(t) === normText(item), 600, null, { scopeRoot: host });
        if (opt && opt.getAttribute('aria-selected') !== 'true') {
          opt.click();
          await sleep(80);
          undoRecord.carePlanSelections.push({ host, label: item });
          count++;
        }
      }
      const backdrop = document.querySelector('.cdk-overlay-backdrop');
      if (backdrop) backdrop.click();
      else document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 27, bubbles: true }));
      await sleep(100);
      if (count > 0) highlightElement(select.closest('mat-form-field') || select, 'filled');
    }
  }
  if (cp.others) {
    const othersInput = host.querySelector('input[matinput], input');
    if (othersInput) {
      undoRecord.inputs.push({ el: othersInput, prevValue: othersInput.value });
      setNativeInputValue(othersInput, cp.others);
      othersInput.dispatchEvent(new Event('blur', { bubbles: true }));
      highlightElement(othersInput.closest('mat-form-field') || othersInput, 'filled');
      count++;
    }
  }
  return count;
}

function getMainMedicationRows(tbody, headerCount) {
  return Array.from(tbody.querySelectorAll('tr')).filter((tr) => tr.cells.length >= Math.max(4, headerCount - 1));
}

function stripNewBadgePrefix(txt) {
  return cleanSpaces(
    String(txt || '')
      .replace(/^new\s+/i, '')
      .replace(/^NEW(?=[A-Za-z0-9])/, '')
  );
}

function readMedNameCellText(cell) {
  if (!cell) return '';
  const clone = cell.cloneNode(true);
  clone.querySelectorAll('.new-badge, .badge, .med-new-badge').forEach((el) => el.remove());
  return stripNewBadgePrefix(clone.textContent || '');
}

function isBlankMedicationRow(tr, nameColIdx) {
  if (!tr || !tr.cells || nameColIdx < 0 || !tr.cells[nameColIdx]) return false;
  const actionCell = tr.cells[tr.cells.length - 1];
  const delBtn = actionCell?.querySelector('button, .icon-delete, mat-icon');
  // In Angular 21, blank row has button.disabled; populated row has enabled delete button
  if (delBtn && !delBtn.classList.contains('disabled') && !delBtn.disabled && actionCell.querySelector('.icon-delete, button:not(.disabled)')) {
    return false;
  }
  const nameCell = tr.cells[nameColIdx];
  const inp = nameCell.querySelector('input[formcontrolname="productName"]');
  if (inp) return !cleanSpaces(inp.value);
  const txt = normText(nameCell.textContent);
  return !txt || txt.startsWith('drug name') || txt === 'select drug' || txt === 'add';
}

function mapMedicationTypeForV2(med) {
  if (med.scheduleType) return med.scheduleType;
  const f = normText(med.frequency);
  if (f.includes('sos') || f.includes('prn')) return 'SoS';
  if (f === 'stat') return 'Stat';
  if (f.includes('alternate')) return 'Alternate Day';
  if (f.includes('thrice')) return 'Weekly Thrice';
  if (f.includes('twice')) return 'Weekly Twice';
  if (f.includes('weekly')) return 'Weekly';
  if (f.includes('monthly')) return 'Monthly';
  return 'Daily';
}

function mapMedicineTypeOption(rawType) {
  const t = normText(rawType);
  if (!t) return '';
  if (t.startsWith('tab')) return 'TABLET';
  if (t.startsWith('cap')) return 'CAPSULES';
  if (t.startsWith('syr') || t.startsWith('syp')) return 'SYRUPS';
  if (t.startsWith('inj')) return 'INJECTIONS';
  if (t.startsWith('oint')) return 'OINTMENTS';
  if (t.startsWith('cream')) return 'CREAMS';
  if (t.startsWith('gel')) return 'GELS';
  if (t.startsWith('drop')) return 'DROPS';
  if (t.startsWith('susp')) return 'SUSPENSIONS';
  if (t.startsWith('inhal')) return 'INHALERS';
  if (t.startsWith('lotion')) return 'LOTIONS';
  if (t.startsWith('powder')) return 'POWDERS';
  return rawType.toUpperCase();
}

function mapRouteOption(rawRoute) {
  const r = normText(rawRoute);
  if (!r) return '';
  if (r.startsWith('oral')) return 'Oral';
  if (r === 'iv' || r.includes('intravenous')) return 'Intravenous';
  if (r === 'im' || r.includes('intramuscular')) return 'Intramuscular';
  if (r === 'sc' || r.includes('subcutaneous')) return 'Subcutaneous';
  if (r.includes('transdermal')) return 'Transdermal';
  if (r.includes('sublingual')) return 'Sublingual';
  if (r.includes('topical')) return 'Topical';
  if (r.includes('intralesional')) return 'Intralesional';
  return rawRoute;
}

/**
 * Fill Medications (#MEDICATION — supports both Angular 21 12-column table AND Angular 19 table)
 * Eliminates Row-1 overwrite by:
 *  - Waiting >= 260ms after blur/select so Angular's 200ms `ignoreNextCellClick` & `blurTimeout` expire
 *  - Waiting for `addMedicationRow()` row count increment before advancing
 *  - Scoping `<input>` lookup strictly to the target blank row's `<td>` (never bare global fallback)
 *  - Mapping Angular 21 `Type`, `Where`, `Frq` (61 options + free-text), `Duration` (option click), `When`, `Route`, `Remarks`, and `NEW` `Med type`
 */
async function fillMedications(op, undoRecord, warnings = []) {
  let count = 0;
  const host = document.querySelector('#MEDICATION, app-medication');
  const tbody = host?.querySelector('tbody[formarrayname="medications"]');
  if (!host || !tbody) return 0;

  const headers = Array.from(host.querySelectorAll('table thead th')).map((th) => normText(th.textContent));
  const colIdx = {
    medType: headers.findIndex((h) => h === 'med type' || h === 'medicine type'),
    name: headers.findIndex((h) => h.includes('medicine name') || h.includes('drug name')),
    type: headers.findIndex((h) => h === 'type'),
    where: headers.findIndex((h) => h === 'where' || h === 'eye'),
    frq: headers.findIndex((h) => h === 'frq'),
    legacyFrequency: headers.findIndex((h) => h === 'frequency'),
    legacyDose: headers.findIndex((h) => h === 'dose'),
    duration: headers.findIndex((h) => h === 'duration'),
    when: headers.findIndex((h) => h === 'when'),
    qty: headers.findIndex((h) => h === 'qty' || h === 'quantity'),
    route: headers.findIndex((h) => h.includes('route')),
    notes: headers.findIndex((h) => h.includes('remarks') || h.includes('notes') || h.includes('instructions')),
  };

  if (colIdx.name < 0) return 0;
  const isV2Table = colIdx.frq >= 0 || colIdx.where >= 0 || headers.some((h) => h === 'remarks');

  await scrollBeforeInteract(host);

  for (const med of op.items || []) {
    const targetName = cleanSpaces(med.productName || med.spokenName);
    if (!targetName) continue;
    const needle = normText(targetName);
    const spokenNeedle = normText(med.spokenName || targetName);

    // Clear any open cell & let Angular's 200ms blurTimeout + 200ms ignoreNextCellClick expire!
    dismissOpenEdit(host);
    await waitForSafeTableOpen(260);

    const allRows = getMainMedicationRows(tbody, headers.length);
    const alreadyExists = allRows.some((tr) => {
      if (isBlankMedicationRow(tr, colIdx.name)) return false;
      const cellTxt = normText(readMedNameCellText(tr.cells[colIdx.name]));
      return cellTxt === needle || cellTxt.includes(needle) || (spokenNeedle.length >= 3 && cellTxt.includes(spokenNeedle));
    });
    if (alreadyExists) continue;

    let rowIdx = allRows.findIndex((tr) => isBlankMedicationRow(tr, colIdx.name));
    if (rowIdx < 0) rowIdx = allRows.length - 1;
    const tr = allRows[rowIdx];
    if (!tr || !isBlankMedicationRow(tr, colIdx.name)) continue;

    const prevRowCount = allRows.length;
    await scrollBeforeInteract(tr);

    const getLiveRow = () => getMainMedicationRows(tbody, headers.length)[rowIdx];
    const getLiveCell = (cIdx) => getLiveRow()?.cells[cIdx] || null;

    // 1. Activate Medicine Name cell strictly inside THIS row's live cell
    const nameCell = tr.cells[colIdx.name];
    const clickSpan = nameCell.querySelector('span') || nameCell;
    clickSpan.click();
    const drugInput = await waitForCellInput(
      () => getLiveCell(colIdx.name),
      `input[formcontrolname="productName"][data-index="${rowIdx}"], input[formcontrolname="productName"]`,
      1200
    );
    if (!drugInput) continue;

    // Search real catalog option first (try productName, then spokenName / shortened prefix)
    const searchQueries = [targetName];
    if (spokenNeedle && spokenNeedle !== needle) searchQueries.push(cleanSpaces(med.spokenName));
    const shortQ = targetName.split(/\s+/).slice(0, 2).join(' ');
    if (shortQ.length >= 3 && normText(shortQ) !== needle) searchQueries.push(shortQ);
    const firstWordQ = targetName.split(/\s+/)[0];
    if (firstWordQ.length >= 3 && normText(firstWordQ) !== normText(shortQ)) searchQueries.push(firstWordQ);

    let drugOpt = null;
    for (const q of searchQueries) {
      const qNeedle = normText(q);
      drugInput.focus();
      setNativeInputValue(drugInput, q);
      await sleep(360); // 300ms drugPager debounce
      drugOpt = await waitForMatOption(
        (txt) => normText(txt).startsWith(qNeedle),
        1200,
        (txt) => normText(txt).includes(qNeedle),
        { scopeRoot: host, allowAddNew: false }
      );
      if (drugOpt) break;
    }

    let addedAsNewMedicine = false;
    if (drugOpt) {
      drugOpt.click();
    } else if (isV2Table) {
      // Restore full targetName and check if live OP EMR offers `Add "<name>" as new medicine`
      drugInput.focus();
      setNativeInputValue(drugInput, targetName);
      await sleep(360);
      const addNewOpt = await waitForMatOption(
        (txt) => isAddNewMedicineOption(txt),
        800,
        null,
        { scopeRoot: host, allowAddNew: true }
      );
      if (addNewOpt) {
        addNewOpt.click();
        addedAsNewMedicine = true;
        warnings.push({ category: 'medication_new', spoken: targetName, alternatives: [] });
      } else {
        setNativeInputValue(drugInput, '');
        drugInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 27, bubbles: true }));
        dismissOpenEdit(host);
        await sleep(240);
        highlightElement(tr, 'warn');
        continue;
      }
    } else {
      highlightElement(tr, 'warn');
      continue;
    }

    // WAIT for async duplicate/prev-Rx checks + addMedicationRow() to append the next blank row,
    // AND wait >200ms so selectValue()'s `ignoreNextCellClick` expires before filling dependent columns!
    await waitUntil(() => getMainMedicationRows(tbody, headers.length).length > prevRowCount, 1400);
    await sleep(isV2Table ? 260 : 280);

    const curTr = getLiveRow() || tr;
    const committedName = readMedNameCellText(curTr.cells[colIdx.name]) || targetName;

    // 2. Med type (editable ONLY for NEW unmapped medicines -> enables live Qty auto-calculation!)
    if (isV2Table && addedAsNewMedicine && colIdx.medType >= 0 && med.medicineType) {
      const mappedMedType = mapMedicineTypeOption(med.medicineType);
      if (mappedMedType) {
        await fillMedAutocompleteCell(host, () => getLiveCell(colIdx.medType), 'medicineType', mappedMedType, {
          strictOptionOnly: true,
          postSelectWaitMs: 240,
        });
      }
    }

    // 3. Type (Angular 21: Daily / Alternate Day / Weekly / SoS / Stat) OR Legacy Frequency (Angular 19)
    if (colIdx.type >= 0 && isV2Table) {
      const typeVal = mapMedicationTypeForV2(med);
      if (typeVal) {
        await fillMedAutocompleteCell(host, () => getLiveCell(colIdx.type), 'type', typeVal, {
          strictOptionOnly: true,
          postSelectWaitMs: 240,
        });
      }
    } else if (colIdx.legacyFrequency >= 0 && med.frequency) {
      await fillMedAutocompleteCell(host, () => getLiveCell(colIdx.legacyFrequency), 'frequency', med.frequency, {
        strictOptionOnly: false,
        postSelectWaitMs: 180,
      });
    }

    // 4. Where (Angular 21: On Scalp, On Face, etc. — silently skipped if locked for medicine type)
    if (colIdx.where >= 0 && med.where) {
      await fillMedAutocompleteCell(host, () => getLiveCell(colIdx.where), 'where', med.where, {
        strictOptionOnly: true,
        postSelectWaitMs: 240,
      });
    }

    // 5. Frq (Angular 21: dual-mode M-A-N-E popup OR inline 61-option text autocomplete) OR Legacy Dose popup
    if (colIdx.frq >= 0 && med.dose) {
      const frqVal = normText(mapMedicationTypeForV2(med)) === 'sos' ? 'S-O-S' : med.dose;
      await fillMedFrqCellV2(host, () => getLiveCell(colIdx.frq), rowIdx, frqVal, med.doseSlots || parseDoseSlots(med.dose));
    } else if (colIdx.legacyDose >= 0 && med.dose) {
      await fillMedDosePopupCell(host, () => getLiveCell(colIdx.legacyDose), rowIdx, med.doseSlots || parseDoseSlots(med.dose));
    }

    // 6 & 7. Fill Duration & When in actual table column order so Angular's `selectValue -> enableEditing(getNextField())`
    // never re-opens an already-filled Duration/When cell and risks `onBlur` wiping it!
    // (Angular 19: When -> Duration; Angular 21: Duration -> When)
    const fillDurationStep = async () => {
      if (colIdx.duration >= 0 && med.duration) {
        await fillMedAutocompleteCell(host, () => getLiveCell(colIdx.duration), 'duration', med.duration, {
          strictOptionOnly: isV2Table,
          postSelectWaitMs: isV2Table ? 240 : 180,
        });
      }
    };
    const fillWhenStep = async () => {
      if (colIdx.when >= 0 && med.when) {
        await fillMedAutocompleteCell(host, () => getLiveCell(colIdx.when), 'when', med.when, {
          strictOptionOnly: isV2Table,
          postSelectWaitMs: isV2Table ? 240 : 180,
        });
      }
    };
    if (colIdx.when >= 0 && colIdx.duration >= 0 && colIdx.when < colIdx.duration) {
      await fillWhenStep();
      await fillDurationStep();
    } else {
      await fillDurationStep();
      await fillWhenStep();
    }

    // 8. Qty (ONLY override if doctor explicitly dictated a quantity; otherwise preserve EMR auto-calc!)
    if (colIdx.qty >= 0 && med.quantity) {
      const qtyCell = getLiveCell(colIdx.qty);
      if (qtyCell) {
        const clickEl = qtyCell.querySelector('span') || qtyCell;
        clickEl.click();
        const qtyInp = await waitForCellInput(() => getLiveCell(colIdx.qty), 'input', 700);
        if (qtyInp) {
          qtyInp.focus();
          setNativeInputValue(qtyInp, String(med.quantity));
          qtyInp.dispatchEvent(new Event('blur', { bubbles: true }));
          await sleep(220);
        }
      }
    }

    // 9. Administration Route
    if (colIdx.route >= 0 && med.route) {
      const mappedRoute = isV2Table ? mapRouteOption(med.route) : med.route;
      await fillMedAutocompleteCell(host, () => getLiveCell(colIdx.route), 'route', mappedRoute, {
        strictOptionOnly: isV2Table,
        postSelectWaitMs: isV2Table ? 240 : 180,
      });
    }

    // 10. Remarks / Notes (free text kept on blur)
    if (colIdx.notes >= 0 && med.notes) {
      const cell = getLiveCell(colIdx.notes);
      let inp = cell?.querySelector('input[formcontrolname="notes"], input');
      if (!inp && cell) {
        (cell.querySelector('span') || cell).click();
        inp = await waitForCellInput(() => getLiveCell(colIdx.notes), 'input[formcontrolname="notes"], input', 700);
      }
      if (inp) {
        inp.focus();
        setNativeInputValue(inp, med.notes);
        dismissOpenEdit(host);
        await sleep(220);
      }
    }

    highlightElement(getLiveRow() || curTr, 'filled');
    undoRecord.addedMedications.push({ host, productName: committedName });
    count++;
  }

  dismissOpenEdit(host);
  await sleep(220);
  return count;
}

function parseDoseSlots(doseStr) {
  const parts = String(doseStr || '1-0-0').split('-');
  if (parts.length === 4) return { M: parts[0], A: parts[1], E: parts[2], N: parts[3] };
  return { M: parts[0] || '1', A: parts[1] || '0', E: '0', N: parts[2] || '0' };
}

async function fillMedFrqCellV2(host, getCellFn, rowIdx, doseValue, slots) {
  const resolveCell = () => (typeof getCellFn === 'function' ? getCellFn() : getCellFn);
  const cell = resolveCell();
  if (!cell) return;
  let inp = cell.querySelector('input[formcontrolname="frequency"], input[formcontrolname="dose"], input');
  if (!inp) {
    (cell.querySelector('span > span') || cell.querySelector('span') || cell).click();
    await sleep(100);
    if (resolveCell()?.querySelector('.popup')) {
      return fillMedDosePopupCell(host, getCellFn, rowIdx, slots);
    }
    inp = await waitForCellInput(resolveCell, 'input[formcontrolname="frequency"], input[formcontrolname="dose"], input', 800);
  }
  if (!inp) return;

  if (resolveCell()?.querySelector('.popup')) {
    return fillMedDosePopupCell(host, getCellFn, rowIdx, slots);
  }

  inp.focus();
  setNativeInputValue(inp, doseValue);
  await sleep(180);

  const want = normText(doseValue);
  const opt = await waitForMatOption((t) => normText(t) === want, 600, null, { scopeRoot: host });
  if (opt) {
    opt.click();
    await sleep(240);
  } else {
    // Free-text frequency IS kept and normalized by formatFrequencyText() on blur + triggers calculateQuantity()!
    dismissOpenEdit(host);
    await sleep(240);
  }
}

async function fillMedAutocompleteCell(host, getCellFn, controlName, value, opts = {}) {
  const resolveCell = () => (typeof getCellFn === 'function' ? getCellFn() : getCellFn);
  const cell = resolveCell();
  if (!cell) return false;
  const { strictOptionOnly = false, postSelectWaitMs = 200 } = opts;

  let inp = cell.querySelector('input[matinput], input');
  if (!inp) {
    const clickTarget = cell.querySelector('span > span') || cell.querySelector('span') || cell;
    clickTarget.click();
    inp = await waitForCellInput(resolveCell, 'input[matinput], input', 700);
  }
  if (!inp) return false; // Cell locked/skipped (e.g. SKIP_WHERE_FIELDFOR_MEDICINE_TYPE or catalog Med type)

  inp.focus();
  // For duration, generateSuggestions triggers on leading digits e.g. "5" -> ["5 days", "5 weeks", "5 months"]
  const queryVal = controlName === 'duration' ? String(value).match(/^\d+/)?.[0] || value : value;
  setNativeInputValue(inp, queryVal);
  await sleep(200);

  const want = normText(value);
  // Fallback when "Empty stomach" isn't in legacy 2-option When list -> fall back to "Before food"
  const fallbackFn =
    controlName === 'when' && want === 'empty stomach'
      ? (t) => normText(t) === 'before food'
      : (t) => normText(t).includes(want);

  const opt = await waitForMatOption((t) => normText(t) === want, 900, fallbackFn, { scopeRoot: host });
  if (opt) {
    opt.click();
    await sleep(postSelectWaitMs);
    return true;
  }

  if (!strictOptionOnly) {
    setNativeInputValue(inp, value);
    inp.dispatchEvent(new Event('blur', { bubbles: true }));
    await sleep(postSelectWaitMs);
    return true;
  }

  // Strict dropdown: close cleanly so invalid text doesn't leave error/garbage
  inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 27, bubbles: true }));
  dismissOpenEdit(host);
  await sleep(postSelectWaitMs);
  return false;
}

async function fillMedDosePopupCell(host, getCellFn, rowIdx, slots) {
  const resolveCell = () => (typeof getCellFn === 'function' ? getCellFn() : getCellFn);
  const cell = resolveCell();
  if (!cell) return;
  let doseInput = cell.querySelector('input[formcontrolname="dose"], input[formcontrolname="frequency"]');
  if (!doseInput) {
    (cell.querySelector('span') || cell).click();
    doseInput = await waitForCellInput(resolveCell, 'input[formcontrolname="dose"], input[formcontrolname="frequency"]', 900);
  }
  if (!doseInput) return;

  doseInput.focus();
  await sleep(120);
  let popup = resolveCell()?.querySelector('.popup');
  if (!popup) {
    doseInput.click();
    popup = await waitForCellInput(resolveCell, '.popup', 600);
  }

  if (popup) {
    const slotOrder = Array.from(popup.querySelectorAll('.header-row > div')).map((d) => d.textContent.trim());
    const columns = Array.from(popup.querySelectorAll('.button-grid-row .button-column'));
    for (let idx = 0; idx < slotOrder.length; idx++) {
      const timeKey = slotOrder[idx];
      const rawVal = String(slots[timeKey] ?? '0');
      const targetBtnText = rawVal === '0.5' ? '½' : rawVal;
      const col = columns[idx];
      if (!col) continue;
      const buttons = Array.from(col.querySelectorAll('button'));
      const btn = buttons.find((b) => b.textContent.trim() === targetBtnText);
      if (btn) {
        btn.click();
        await sleep(50);
      } else {
        const slotInp = popup.querySelector(`input[data-time="${timeKey}"]`);
        if (slotInp) {
          setNativeInputValue(slotInp, rawVal);
          await sleep(40);
        }
      }
    }
    dismissOpenEdit(host);
    await waitForSafeTableOpen(240);
  }
}

function buildFollowUpExactLabel(fu) {
  if (!fu) return { count: 0, label: '' };
  if (fu.count && fu.unit && fu.unit !== 'sos') {
    const baseUnit = fu.unit.replace(/s$/, '');
    const word = fu.count === 1 ? baseUnit : `${baseUnit}s`;
    return { count: fu.count, label: `${fu.count} ${word}` };
  }
  if (fu.shorthand && fu.shorthand !== 'sos') {
    const m = String(fu.shorthand).match(/^(\d+(?:\.\d+)?)([dwmy])$/i);
    if (m) {
      const n = Math.max(1, Math.round(parseFloat(m[1])));
      const u = m[2].toLowerCase();
      const baseUnit = u === 'd' ? 'day' : u === 'w' ? 'week' : u === 'm' ? 'month' : 'year';
      const word = n === 1 ? baseUnit : `${baseUnit}s`;
      return { count: n, label: `${n} ${word}` };
    }
  }
  if (fu.days > 0) {
    const n = Math.round(fu.days);
    return { count: n, label: `${n} ${n === 1 ? 'day' : 'days'}` };
  }
  return { count: 0, label: '' };
}

/**
 * Fill Next Follow-up (`#NEXT_FOLLOWUP` / `app-smart-date-picker` v2 OR Angular 19 legacy `app-smart-date-picker`)
 * Covers all live Angular 21 scenarios:
 *  - `Next Follow-up in` combobox (`inputs[1]` — NEVER raw-filling `inputs[0]` datepicker!)
 *  - Duration quick chips (`1 Week` .. `1 Year`)
 *  - `Review with Reports` & `Admission` mutually exclusive pills + `followUpAdmissionReason`
 *  - Dynamically mounted `app-next-follow-up-investigation` sub-table
 */
async function fillFollowUp(op, undoRecord, warnings = []) {
  const fu = op.value;
  const fuInvs = op.followUpInvestigations || [];
  if (!fu && fuInvs.length === 0) return 0;

  const wrapper = document.querySelector('#NEXT_FOLLOWUP, app-next-followup-date');
  const smartHost = (wrapper && wrapper.querySelector('app-smart-date-picker')) || document.querySelector('app-smart-date-picker');
  if (!smartHost) return 0;

  // Angular 21 `smart-date-picker-v2`
  if (
    op.controlType === 'smart-date-picker-v2' ||
    (smartHost.querySelector('input.mat-datepicker-input') && smartHost.querySelector('input[role="combobox"]'))
  ) {
    const host = wrapper || smartHost;
    await scrollBeforeInteract(host);
    let count = 0;

    const daysInput = smartHost.querySelector('input[role="combobox"]');
    const dateInput = smartHost.querySelector('input.mat-datepicker-input');
    const prevDaysValue = daysInput ? daysInput.value : '';
    const prevDateValue = dateInput ? dateInput.value : '';
    const prevPills = Array.from(host.querySelectorAll('button.followup-pill-chip')).map((btn) => ({
      label: cleanSpaces(btn.textContent),
      pressed: btn.getAttribute('aria-pressed') === 'true',
    }));
    const followUpUndo = { host, smartHost, daysInput, dateInput, prevDaysValue, prevDateValue, prevPills, toggledPill: null };

    // 1. Duration / Date via `Next Follow-up in` combobox FIRST (populates Next Follow-Date, Next Follow-up in, AND banner cleanly,
    //    auto-shifts Sundays/blocked dates, and mounts Next Follow-up Investigation!). Only fall back to Duration Chips if daysInput absent.
    const { count: durCount, label: exactLabel } = buildFollowUpExactLabel(fu);
    if (durCount > 0 && exactLabel) {
      if (daysInput) {
        daysInput.focus();
        setNativeInputValue(daysInput, String(durCount));
        await sleep(160);
        const opt = await waitForMatOption((t) => normText(t) === normText(exactLabel), 800, null, { scopeRoot: smartHost });
        if (opt) {
          opt.click();
          await sleep(200);
        } else {
          // Exact "<int> <unit>" format is accepted & kept by normalizeOnBlur()! (NEVER "5d"!)
          setNativeInputValue(daysInput, exactLabel);
          daysInput.dispatchEvent(new Event('blur', { bubbles: true }));
          await sleep(200);
        }
        highlightElement(daysInput.closest('mat-form-field') || smartHost, 'filled');
        count++;
      } else {
        const chipOpts = Array.from(smartHost.querySelectorAll('mat-chip-listbox mat-chip-option'));
        const exactChip = chipOpts.find((c) => normText(c.textContent) === normText(exactLabel));
        if (exactChip && exactChip.getAttribute('aria-selected') !== 'true') {
          clickChipOptionSafely(exactChip);
          await sleep(200);
          highlightElement(smartHost, 'filled');
          count++;
        }
      }
    }

    // 2. Follow-up Option Pills ("Admission" vs "Review with Reports" — mutually exclusive)
    if (fu?.admission) {
      const admBtn = Array.from(host.querySelectorAll('button.followup-pill-chip')).find((b) => /admission/i.test(normText(b.textContent)));
      if (admBtn) {
        if (admBtn.getAttribute('aria-pressed') !== 'true') {
          admBtn.click();
          await sleep(180);
          followUpUndo.toggledPill = 'Admission';
        }
        highlightElement(admBtn, 'filled');
        count++;
        if (fu.admissionReason) {
          const reasonInp = await waitForSelector('input[formcontrolname="followUpAdmissionReason"]', host, 900);
          if (reasonInp) {
            undoRecord.inputs.push({ el: reasonInp, prevValue: reasonInp.value });
            reasonInp.focus();
            setNativeInputValue(reasonInp, String(fu.admissionReason).slice(0, 500));
            reasonInp.dispatchEvent(new Event('blur', { bubbles: true }));
            highlightElement(reasonInp.closest('mat-form-field') || reasonInp, 'filled');
            count++;
          }
        }
      }
    } else if (fu?.reviewWithReports) {
      const revBtn = Array.from(host.querySelectorAll('button.followup-pill-chip')).find((b) => /review\s+with\s+reports/i.test(normText(b.textContent)));
      if (revBtn) {
        if (revBtn.getAttribute('aria-pressed') !== 'true') {
          revBtn.click();
          await sleep(160);
          followUpUndo.toggledPill = 'Review with Reports';
        }
        highlightElement(revBtn, 'filled');
        count++;
      }
    }

    // 3. Dynamically mounted `app-next-follow-up-investigation` sub-table (mounts once future date is set)
    if (fuInvs.length > 0) {
      const fuInvHost = await waitForSelector('app-next-follow-up-investigation', host, 1000);
      if (fuInvHost) {
        count += await fillInvestigations(
          { section: 'followUpInvestigations', controlType: 'excel-table', items: fuInvs },
          undoRecord,
          warnings,
          fuInvHost
        );
      }
    }

    if (count > 0) undoRecord.followUpV2.push(followUpUndo);
    return count;
  }

  // Legacy Angular 19 `app-smart-date-picker` (inputs[0] is daysCtrl accepting "5d", "2w", "1m")
  if (!fu) return 0;
  const inputs = smartHost.querySelectorAll('input[matinput]');
  const daysInput = inputs[0];
  if (daysInput && fu.shorthand && fu.shorthand !== 'sos') {
    undoRecord.inputs.push({ el: daysInput, prevValue: daysInput.value });
    daysInput.focus();
    setNativeInputValue(daysInput, fu.shorthand);
    daysInput.dispatchEvent(new Event('blur', { bubbles: true }));
    highlightElement(daysInput.closest('mat-form-field') || smartHost, 'filled');
    return 1;
  }
  if (fu.shorthand === 'sos') {
    const sosBtn = smartHost.querySelector('mat-button-toggle[value="sos"] button, mat-button-toggle[value="sos"]');
    if (sosBtn) {
      undoRecord.toggles.push({ restoreEl: sosBtn });
      sosBtn.click();
      highlightElement(smartHost, 'filled');
      return 1;
    }
  }
  return 0;
}

/**
 * Execute the complete batch fill plan in ONE pass without auto-submitting!
 */
export async function executeBatchFill(plan) {
  ensureHighlightStylesInjected();
  clearAllHighlights();

  const undoRecord = {
    inputs: [],
    toggles: [],
    yesNoToggles: [],
    allergyNka: [],
    editors: [],
    ophthalmology: [],
    followUpV2: [],
    womenWellnessReset: [],
    womenWellnessSelects: [],
    addedHabits: [],
    addedDrugHistory: [],
    addedReferredDoctors: [],
    addedAllergies: [],
    addedAdvice: [],
    addedComplaints: [],
    addedChips: [],
    addedInvestigations: [],
    addedDiagnoses: [],
    carePlanSelections: [],
    addedMedications: [],
  };

  let totalFilled = 0;
  const filledBreakdown = {};
  const warnings = [];

  // Group vitals ops first
  const vitalOps = plan.operations.filter((o) => o.section === 'vitals');
  if (vitalOps.length > 0) {
    const n = await fillVitals(vitalOps, undoRecord);
    totalFilled += n;
    filledBreakdown.vitals = n;
  }

  for (const op of plan.operations) {
    if (op.section === 'vitals') continue;
    let n = 0;
    try {
      if (op.section === 'allergies') n = await fillAllergies(op, undoRecord);
      else if (op.section === 'complaints') n = await fillComplaints(op, undoRecord);
      else if (op.section === 'clinicalHistory') {
        const host = document.querySelector('#CLINICAL_HISTORY, app-clinical-history');
        if (host) n = await fillCustomChipAdd(host, op.items.map((x) => (typeof x === 'string' ? x : x.diseaseName)), undoRecord);
      } else if (op.section === 'coMorbidities') {
        const host = document.querySelector('#CO_MORBIDITIES, app-co-morbidities');
        if (host) n = await fillCustomChipAdd(host, op.items.map((x) => (typeof x === 'string' ? x : x.diseaseName)), undoRecord);
      } else if (op.section === 'personalHistory') {
        const host = document.querySelector('#PAST_HISTORY, app-past-history');
        if (host) n = await fillCustomChipAdd(host, op.items, undoRecord);
      } else if (op.section === 'drugHistory') n = await fillDrugHistory(op, undoRecord);
      else if (op.section === 'familyHistory') {
        const host = document.querySelector('#FAMILY_HISTORY, app-family-history');
        if (host) {
          n = await fillCustomChipAdd(
            host,
            (op.items || []).map((x) => (typeof x === 'string' ? x : x.diseaseName)),
            undoRecord,
            { toggleValue: op.toggleValue }
          );
        }
      } else if (op.section === 'ophthalmology') n = await fillOphthalmology(op, undoRecord);
      else if (op.section === 'generalWellness') n = await fillGeneralWellness(op, undoRecord);
      else if (op.section === 'womenWellness') n = await fillWomenWellness(op, undoRecord);
      else if (op.section === 'habits') n = await fillHabits(op, undoRecord, warnings);
      else if (op.section === 'generalExamination') {
        const host = document.querySelector('#GENERAL_EXAMINATION, app-general-examination');
        if (host) n = await fillCustomChipAdd(host, op.items, undoRecord);
      } else if (op.section === 'systemicExamination') n = await fillSystemicExamination(op, undoRecord);
      else if (op.section === 'investigations') n = await fillInvestigations(op, undoRecord, warnings);
      else if (op.section === 'diagnosis') n = await fillDiagnosis(op, undoRecord, warnings);
      else if (op.section === 'generalReports') {
        const host = document.querySelector('#VISIT_NOTE_EDITOR, app-visit-note-editor');
        if (host) n = await fillRichTextEditor(host, op.value, undoRecord);
      } else if (op.section === 'carePlan') n = await fillCarePlan(op, undoRecord);
      else if (op.section === 'advice') n = await fillAdvice(op, undoRecord);
      else if (op.section === 'referredToDoctor') n = await fillReferredToDoctor(op, undoRecord);
      else if (op.section === 'medication') n = await fillMedications(op, undoRecord, warnings);
      else if (op.section === 'followUp') n = await fillFollowUp(op, undoRecord, warnings);
    } catch (err) {
      console.warn(`[OOSAI-Lite] Failed filling section ${op.section}:`, err);
    }
    if (n > 0) {
      totalFilled += n;
      filledBreakdown[op.section] = (filledBreakdown[op.section] || 0) + n;
    }
  }

  return {
    totalFilled,
    filledBreakdown,
    warnings,
    undoRecord,
  };
}

/**
 * 1-Click Undo: cleanly reverses every single auto-filled field, row, chip, editor, ophthalmology value,
 * diagnosis, investigation, medication, and follow-up state from the last batch pass.
 */
export async function undoBatchFill(undoRecord) {
  if (!undoRecord) return { undoneCount: 0 };
  let undoneCount = 0;

  // 1. Restore scalar inputs (vitals incl. split BP, wellness, follow-up, admission reason)
  for (const item of undoRecord.inputs || []) {
    if (item.el && document.contains(item.el)) {
      setNativeInputValue(item.el, item.prevValue ?? '', { normalizeWhitespace: false });
      item.el.dispatchEvent(new Event('blur', { bubbles: true }));
      undoneCount++;
    }
  }

  // 1b. Restore button toggles (General Wellness hrs/mins, legacy Follow-up SOS)
  for (const item of undoRecord.toggles || []) {
    if (item.restoreEl && document.contains(item.restoreEl)) {
      item.restoreEl.click();
      await sleep(50);
      undoneCount++;
    }
  }

  // 1c. Reset Women Wellness toggles
  const womenWellnessHostsFullyReset = new Set();
  for (const item of [...(undoRecord.womenWellnessReset || [])].reverse()) {
    if (item.prevToggleValue) {
      const prevToggle = item.host?.querySelector(`mat-button-toggle[value="${item.prevToggleValue}"]`);
      const prevBtn = prevToggle?.querySelector('button') || prevToggle;
      if (prevBtn) {
        prevBtn.click();
        await sleep(120);
        undoneCount++;
      }
      continue;
    }
    const toggle = item.host?.querySelector(`mat-button-toggle[value="${item.toggleValue}"]`);
    const btn = toggle?.querySelector('button') || toggle;
    const isChecked =
      toggle?.classList.contains('mat-button-toggle-checked') ||
      btn?.getAttribute('aria-pressed') === 'true';
    if (btn && isChecked) {
      btn.click();
      await sleep(120);
      if (item.triggersFullReset) womenWellnessHostsFullyReset.add(item.host);
      undoneCount++;
    }
  }

  // 1c-2. Revert Women Wellness mat-select controls
  for (const item of [...(undoRecord.womenWellnessSelects || [])].reverse()) {
    if (!item.host || !document.contains(item.host) || womenWellnessHostsFullyReset.has(item.host)) continue;
    if (item.prevText) {
      const res = await fillSingleMatSelect(item.host, item.formControlName, item.prevText, false);
      if (res.ok) undoneCount++;
    } else {
      const pregChecked = ['Pregnant', 'Non Pregnant'].some((v) => {
        const t = item.host.querySelector(`mat-button-toggle[value="${v}"]`);
        return t?.classList.contains('mat-button-toggle-checked') || t?.querySelector('button')?.getAttribute('aria-pressed') === 'true';
      });
      if (!pregChecked) {
        const npToggle = item.host.querySelector('mat-button-toggle[value="Non Pregnant"]');
        const npBtn = npToggle?.querySelector('button') || npToggle;
        if (npBtn) {
          npBtn.click();
          await sleep(120);
          npBtn.click();
          await sleep(120);
          womenWellnessHostsFullyReset.add(item.host);
          undoneCount++;
        }
      }
    }
  }

  // 1d. Remove added Habits rows (legacy)
  for (const item of [...(undoRecord.addedHabits || [])].reverse()) {
    const rows = Array.from(item.host?.querySelectorAll('[formarrayname="conditionDetails"] .condition-inputs') || []);
    const matchRow = rows.find((r) => normText(r.querySelector('span')?.textContent).includes(normText(item.habitName)));
    const closeBtn = matchRow?.querySelector('button[mat-icon-button], button:has(mat-icon)');
    if (closeBtn) {
      closeBtn.click();
      await sleep(80);
      undoneCount++;
    }
  }

  // 1e. Remove added Referred To Doctor chips
  for (const item of undoRecord.addedReferredDoctors || []) {
    const chips = Array.from(item.host?.querySelectorAll('mat-chip-row') || []);
    const match = chips.find((c) => normText(c.textContent).includes(normText(item.label)));
    const removeBtn = match?.querySelector('button[matChipRemove], button');
    if (removeBtn) {
      removeBtn.click();
      await sleep(60);
      undoneCount++;
    }
  }

  // 2. Remove added allergies chips + restore NKA state
  for (const item of undoRecord.addedAllergies || []) {
    const chips = Array.from(item.host.querySelectorAll('mat-chip-row'));
    const match = chips.find((c) => normText(c.textContent).includes(normText(item.label)));
    const removeBtn = match?.querySelector('button[matChipRemove], button');
    if (removeBtn) {
      removeBtn.click();
      await sleep(80);
      undoneCount++;
    }
  }
  for (const item of [...(undoRecord.allergyNka || [])].reverse()) {
    if (item.action === 'enabled' && isNkaSelected(item.host)) {
      const nkaRow = Array.from(item.host.querySelectorAll('mat-chip-row')).find((c) => /no\s+known\s+allerg/i.test(normText(c.textContent)));
      const rmBtn = nkaRow?.querySelector('button[matChipRemove], button');
      if (rmBtn) rmBtn.click();
      else {
        const nkaOpt = getNkaChipOption(item.host);
        if (nkaOpt) clickChipOptionSafely(nkaOpt);
      }
      await sleep(120);
      undoneCount++;
    } else if (item.action === 'removed_before_real' && !isNkaSelected(item.host)) {
      const nkaOpt = getNkaChipOption(item.host);
      if (nkaOpt) {
        clickChipOptionSafely(nkaOpt);
        await sleep(120);
        undoneCount++;
      }
    }
  }

  // 2b. Remove added advice chips (legacy)
  for (const item of undoRecord.addedAdvice || []) {
    const chips = Array.from(item.host.querySelectorAll('mat-chip-row'));
    const match = chips.find((c) => normText(c.textContent).includes(normText(item.label)));
    const removeBtn = match?.querySelector('button[matChipRemove], button');
    if (removeBtn) {
      removeBtn.click();
      await sleep(60);
      undoneCount++;
    }
  }

  // 3. Remove added custom chips (complaints, clinical history, co-morbidities, family history, personal history, general exam, habits)
  for (const item of [...(undoRecord.addedChips || [])].reverse()) {
    const chips = Array.from(item.host.querySelectorAll('mat-chip-row, mat-chip'));
    const match = chips.find((c) => normText(c.textContent).includes(normText(item.label)));
    const removeBtn = match?.querySelector('button[matChipRemove], button');
    if (removeBtn) {
      removeBtn.click();
      await sleep(70);
      undoneCount++;
    }
  }

  // 3b. Restore Yes/No toggles on #FAMILY_HISTORY / #HABITS
  for (const item of [...(undoRecord.yesNoToggles || [])].reverse()) {
    const toggles = Array.from(item.host?.querySelectorAll('mat-button-toggle') || []);
    const target = toggles.find((t) => normText(t.textContent) === normText(item.restoreLabel));
    const btn = target?.querySelector('button') || target;
    if (btn) {
      btn.click();
      await sleep(140);
      undoneCount++;
    }
  }

  // 3c. Remove added On Drugs (#DRUG_HISTORY) rows
  for (const item of [...(undoRecord.addedDrugHistory || [])].reverse()) {
    const rows = Array.from(item.host?.querySelectorAll('tbody[formarrayname="drugs"] tr') || []);
    const matchRow = rows.find((tr) => normText(tr.querySelector('input[formcontrolname="drugName"]')?.value) === normText(item.name));
    const delBtn = matchRow?.querySelector('.icon-delete, button[mattooltip="Delete"]');
    if (delBtn) {
      delBtn.click();
      await sleep(120);
      undoneCount++;
    }
  }

  // 4. Clear added complaint rows (legacy excel-table)
  for (const item of [...(undoRecord.addedComplaints || [])].reverse()) {
    const tbody = item.host?.querySelector('tbody[formarrayname="complaints"]');
    if (!tbody) continue;
    const rows = Array.from(tbody.querySelectorAll('tr'));
    const matchRow = rows.find((tr) => normText(tr.cells[0]?.textContent) === normText(item.name));
    if (matchRow) {
      const idx = rows.indexOf(matchRow);
      for (const [colIndex, suffix] of [[3, 'duration'], [2, 'severity'], [1, 'frequency'], [0, 'complaint']]) {
        if (matchRow.cells[colIndex]) {
          matchRow.cells[colIndex].click();
          const inp = await waitForSelector(`input[data-key="${idx}_${suffix}"]`, item.host, 400);
          if (inp) {
            setNativeInputValue(inp, '');
            inp.dispatchEvent(new Event('blur', { bubbles: true }));
            await sleep(50);
          }
        }
      }
      undoneCount++;
    }
  }

  // 5. Delete added investigations (ONLY populated rows matching added name!)
  for (const item of [...(undoRecord.addedInvestigations || [])].reverse()) {
    const rows = Array.from(item.host.querySelectorAll('tbody[formarrayname="services"] tr, table tr'));
    const matchRow = rows.find((tr) => !isBlankInvestigationRow(tr) && normText(tr.cells[0]?.textContent) === normText(item.name));
    const delBtn = matchRow?.querySelector('.icon-delete, button[mattooltip="Delete"], td:last-child mat-icon');
    if (delBtn) {
      delBtn.click();
      await sleep(120);
      undoneCount++;
    }
  }

  // 6. Delete added diagnoses (Angular 21 Excel table OR Angular 19 card list)
  for (const item of [...(undoRecord.addedDiagnoses || [])].reverse()) {
    if (item.mode === 'excel-view') {
      const rows = Array.from(item.host.querySelectorAll('table.diagnosis-table tbody tr, table.bordered-table tbody tr'));
      const matchRow = rows.find((tr) => !isBlankDiagnosisExcelRow(tr) && normText(tr.cells[1]?.textContent) === normText(item.name));
      const delBtn = matchRow?.querySelector('.icon-delete, button[mattooltip="Delete"]');
      if (delBtn) {
        delBtn.click();
        await sleep(140);
        undoneCount++;
      }
      continue;
    }
    const toggleBtn = item.host.querySelector(`mat-button-toggle[value="${item.type}"] button, mat-button-toggle[value="${item.type}"]`);
    if (toggleBtn) {
      toggleBtn.click();
      await sleep(60);
    }
    const cards = Array.from(item.host.querySelectorAll('.card'));
    const card = cards.find((c) => normText(c.textContent).includes(normText(item.name)));
    const delIcon = card?.querySelector('mat-icon');
    if (delIcon) {
      delIcon.click();
      await sleep(80);
      undoneCount++;
    }
  }

  // 7. Delete added medications (matching with or without leading "NEW " badge!)
  for (const item of [...(undoRecord.addedMedications || [])].reverse()) {
    const tbody = item.host.querySelector('tbody[formarrayname="medications"]');
    if (!tbody) continue;
    const rows = Array.from(tbody.querySelectorAll('tr'));
    const want = normText(stripNewBadgePrefix(item.productName));
    const matchRow = rows.find((tr) => {
      const rowTxt = normText(tr.textContent);
      return rowTxt.includes(want);
    });
    const delBtn = matchRow?.querySelector(
      'td:last-child button:not(.disabled), td:last-child .icon-delete, mat-icon[mattooltip="Delete"], td:last-child mat-icon'
    );
    if (delBtn && !delBtn.classList.contains('disabled')) {
      delBtn.click();
      await sleep(140);
      undoneCount++;
    }
  }

  // 8. Deselect Care Plan mat-select options
  if ((undoRecord.carePlanSelections || []).length > 0) {
    const host = undoRecord.carePlanSelections[0].host;
    const select = host?.querySelector('mat-select');
    if (select) {
      select.click();
      await sleep(140);
      for (const s of undoRecord.carePlanSelections) {
        const opt = await waitForMatOption((t) => normText(t) === normText(s.label), 500, null, { scopeRoot: host });
        if (opt && opt.getAttribute('aria-selected') === 'true') {
          opt.click();
          await sleep(60);
          undoneCount++;
        }
      }
      const backdrop = document.querySelector('.cdk-overlay-backdrop');
      if (backdrop) backdrop.click();
      await sleep(80);
    }
  }

  // 9. Restore Rich Text Editors (#VISIT_NOTE_EDITOR, #VISIT_NOTE, #ADVICE)
  for (const item of [...(undoRecord.editors || [])].reverse()) {
    if (item.editor && document.contains(item.editor)) {
      item.editor.focus();
      item.editor.innerHTML = item.prevHtml ?? '';
      try {
        item.editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward', data: null }));
      } catch {
        item.editor.dispatchEvent(new Event('input', { bubbles: true }));
      }
      item.editor.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      item.editor.dispatchEvent(new Event('blur', { bubbles: true }));
      await sleep(220);
      undoneCount++;
    }
  }

  // 10. Restore Ophthalmology sub-tabs
  for (const rec of [...(undoRecord.ophthalmology || [])].reverse()) {
    const host = rec.host;
    if (!host || !document.contains(host)) continue;
    const pickTab = async (re, waitSel) => {
      const tab = Array.from(host.querySelectorAll('[role="tab"]')).find((t) => re.test(normText(t.textContent)));
      if (!tab) return false;
      if (tab.getAttribute('aria-selected') !== 'true') {
        tab.click();
        await sleep(160);
      }
      if (waitSel) await waitForSelector(waitSel, host, 800);
      return true;
    };

    if ((rec.arRx.length > 0 || rec.radios.length > 0) && (await pickTab(/ar\s*\/?\s*rx/, 'app-ar-refraction'))) {
      for (const f of rec.arRx) {
        const inp = host.querySelector(`app-ar-refraction input[formcontrolname="${f.key}"]`);
        if (inp) {
          setNativeInputValue(inp, f.prevValue ?? '', { normalizeWhitespace: false });
          inp.dispatchEvent(new Event('blur', { bubbles: true }));
          undoneCount++;
        }
      }
      for (const r of rec.radios) {
        if (r.prevLabel) {
          const group = host.querySelector(`mat-radio-group[formcontrolname="${r.groupName}"]`);
          const hit = Array.from(group?.querySelectorAll('mat-radio-button') || []).find((b) => normText(b.textContent) === normText(r.prevLabel));
          const clickEl = hit?.querySelector('input[type="radio"], label, .mdc-radio') || hit;
          if (clickEl) {
            clickEl.click();
            await sleep(60);
            undoneCount++;
          }
        }
      }
    }
    if (rec.visualAcuity.length > 0 && (await pickTab(/visual\s+acuity/, 'app-visual-acuity'))) {
      for (const f of rec.visualAcuity) {
        const inp = host.querySelector(`app-visual-acuity [formcontrolname="${f.key}"]`);
        if (inp) {
          setNativeInputValue(inp, f.prevValue ?? '', { normalizeWhitespace: false });
          inp.dispatchEvent(new Event('blur', { bubbles: true }));
          undoneCount++;
        }
      }
    }
    if (rec.slitLamp.length > 0 && (await pickTab(/slit\s+lamp/, 'app-slit-lamp-findings'))) {
      const rows = Array.from(host.querySelectorAll('app-slit-lamp-findings .finding-row, app-slit-lamp-findings tbody tr'));
      for (const f of rec.slitLamp) {
        const want = normText(f.rowLabel);
        const row = rows.find((r) => normText(r.querySelector('.finding-label, .label, td:first-child, span')?.textContent || r.textContent).startsWith(want));
        const inp = row?.querySelectorAll('input')?.[f.side];
        if (inp) {
          setNativeInputValue(inp, f.prevValue ?? '', { normalizeWhitespace: false });
          inp.dispatchEvent(new Event('blur', { bubbles: true }));
          undoneCount++;
        }
      }
    }
    if (rec.origTabLabel) {
      await pickTab(new RegExp(`^${rec.origTabLabel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i'), null);
    }
  }

  // 11. Restore Follow-up v2 (#NEXT_FOLLOWUP)
  for (const fu of [...(undoRecord.followUpV2 || [])].reverse()) {
    if (!fu.host || !document.contains(fu.host)) continue;
    // Restore pills
    for (const prev of fu.prevPills || []) {
      const btn = Array.from(fu.host.querySelectorAll('button.followup-pill-chip')).find((b) => normText(b.textContent) === normText(prev.label));
      if (!btn) continue;
      const curPressed = btn.getAttribute('aria-pressed') === 'true';
      if (curPressed !== prev.pressed) {
        btn.click();
        await sleep(140);
        undoneCount++;
      }
    }
    // Deselect any active duration chip & clear Next Follow-up in (cleanly resets Next Follow-Date to today & unmounts sub-table!)
    const selectedChips = Array.from(fu.smartHost.querySelectorAll('mat-chip-listbox mat-chip-option[aria-selected="true"]'));
    for (const sc of selectedChips) {
      clickChipOptionSafely(sc);
      await sleep(80);
    }
    if (fu.daysInput && document.contains(fu.daysInput)) {
      const prevDays = cleanSpaces(fu.prevDaysValue || '');
      if (prevDays) {
        const leadingNum = prevDays.match(/^\d+/)?.[0];
        fu.daysInput.focus();
        if (leadingNum) {
          setNativeInputValue(fu.daysInput, leadingNum);
          await sleep(160);
          const opt = await waitForMatOption((t) => normText(t) === normText(prevDays), 700, null, { scopeRoot: fu.smartHost });
          if (opt) {
            opt.click();
            await sleep(200);
          } else {
            setNativeInputValue(fu.daysInput, prevDays, { normalizeWhitespace: false });
            fu.daysInput.dispatchEvent(new Event('blur', { bubbles: true }));
            await sleep(200);
          }
        } else {
          setNativeInputValue(fu.daysInput, prevDays, { normalizeWhitespace: false });
          fu.daysInput.dispatchEvent(new Event('blur', { bubbles: true }));
          await sleep(200);
        }
      } else {
        fu.daysInput.focus();
        setNativeInputValue(fu.daysInput, '', { normalizeWhitespace: false });
        fu.daysInput.dispatchEvent(new Event('blur', { bubbles: true }));
        await sleep(220);
      }
      undoneCount++;
    }
  }

  clearAllHighlights();
  return { undoneCount };
}
