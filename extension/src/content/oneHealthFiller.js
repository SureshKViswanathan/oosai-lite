/**
 * Single-Batch OneHealth Dynamic OP Form Auto-Filler + 1-Click Undo Engine
 * - Populates Angular 19 + Angular Material reactive controls in ONE batch pass
 * - NEVER clicks Submit or In Review
 * - Visually highlights every auto-filled field/row so the doctor can review at a glance
 * - Captures a complete undo snapshot so 1-Click Undo restores exact pre-fill state
 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function setNativeInputValue(input, value) {
  if (!input) return false;
  const proto = input.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  if (setter) setter.call(input, value);
  else input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }));
  input.dispatchEvent(new Event('change', { bubbles: true, cancelable: true }));
  return true;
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

/**
 * Wait for a selector to appear in the DOM (used for OneHealth click-to-edit cells & mat-autocomplete panels).
 */
async function waitForSelector(selector, root = document, timeoutMs = 1500) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const el = root.querySelector(selector);
    if (el) return el;
    await sleep(35);
  }
  return null;
}

/**
 * Wait for matching mat-option in Angular CDK overlay container.
 * When `fallbackMatchFn` is provided, prefers exact/primary `matchFn` across all options first
 * before falling back to substring matches (prevents e.g. "Abnormal" matching "Normal").
 */
async function waitForMatOption(matchFn, timeoutMs = 2000, fallbackMatchFn = null) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const options = Array.from(document.querySelectorAll('.cdk-overlay-container mat-option:not([aria-disabled="true"])'));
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

function normText(s) {
  return String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * Fill Vitals inputs (#VITALS or app-vitals)
 */
async function fillVitals(ops, undoRecord) {
  let count = 0;
  for (const op of ops) {
    const input = document.querySelector(op.selector) ||
      document.querySelector(
        `#VITALS input[formcontrolname="${op.fieldKey}"], #VITALS input[ng-reflect-name="${op.fieldKey}"], app-vitals input[formcontrolname="${op.fieldKey}"], app-common-vitals input[ng-reflect-name="${op.fieldKey}"]`
      );
    if (!input || input.readOnly) continue;

    undoRecord.inputs.push({ el: input, prevValue: input.value });
    input.focus();
    setNativeInputValue(input, op.value);
    input.dispatchEvent(new Event('blur', { bubbles: true }));
    highlightElement(input.closest('mat-form-field') || input, 'filled');
    count++;
  }
  return count;
}

/**
 * Fill Allergies (#ALLERGIES app-allergies or classic chip grid)
 */
async function fillAllergies(op, undoRecord) {
  let count = 0;
  const host = document.querySelector('#ALLERGIES, app-allergies') || document.querySelector('app-complaints');
  if (!host) return 0;

  const input = host.querySelector('input[formcontrolname="allergyInput"], input[placeholder*="allergy" i]');
  if (!input) return 0;

  for (const allergy of op.items || []) {
    // Skip if chip already exists
    const existingChips = Array.from(host.querySelectorAll('mat-chip-row')).map((c) => normText(c.textContent));
    if (existingChips.some((c) => c.includes(normText(allergy)))) continue;

    input.focus();
    setNativeInputValue(input, allergy);
    await sleep(180);

    const opt = await waitForMatOption((txt) => normText(txt) === normText(allergy) || normText(txt).includes(normText(allergy)), 600);
    if (opt) {
      opt.click();
    } else {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
    }
    await sleep(140);
    undoRecord.addedAllergies.push({ host, label: allergy });
    count++;
  }

  if (count > 0) highlightElement(host.querySelector('mat-form-field') || host, 'filled');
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

    for (const comp of op.items || []) {
      const rows = Array.from(tbody.querySelectorAll('tr'));
      // Find first empty row (cell 0 text is "Complaints" or empty)
      let rowIdx = rows.findIndex((tr) => {
        const c0 = normText(tr.cells[0]?.textContent);
        return !c0 || c0 === 'complaints';
      });
      if (rowIdx < 0) rowIdx = rows.length - 1;
      const tr = rows[rowIdx];
      if (!tr) continue;

      // 1. Complaint Name (cell 0)
      tr.cells[0].click();
      const nameInput = await waitForSelector(`input[data-key="${rowIdx}_complaint"]`, host, 1000);
      if (!nameInput) continue;

      nameInput.focus();
      setNativeInputValue(nameInput, comp.name);
      await sleep(360); // debounceTime(300) in OneHealth ComplaintsComponent!

      const opt = await waitForMatOption((txt) => normText(txt) === normText(comp.name) || normText(txt).includes(normText(comp.name)), 900);
      if (opt) {
        opt.click();
      } else {
        nameInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
      }
      await sleep(160);

      // 2. Frequency (cell 1, optional)
      const updatedRows = Array.from(tbody.querySelectorAll('tr'));
      const curRow = updatedRows[rowIdx];
      if (comp.frequency && curRow?.cells[1]) {
        curRow.cells[1].click();
        const freqInput = await waitForSelector(`input[data-key="${rowIdx}_frequency"]`, host, 700);
        if (freqInput) {
          setNativeInputValue(freqInput, comp.frequency);
          await sleep(100);
          const fOpt = await waitForMatOption((t) => normText(t).includes(normText(comp.frequency)), 300);
          if (fOpt) fOpt.click();
        }
      }

      // 3. Severity (cell 2)
      if (comp.severity && curRow?.cells[2]) {
        curRow.cells[2].click();
        const sevInput = await waitForSelector(`input[data-key="${rowIdx}_severity"]`, host, 700);
        if (sevInput) {
          setNativeInputValue(sevInput, comp.severity);
          await sleep(100);
          const sOpt = await waitForMatOption((t) => normText(t) === normText(comp.severity), 500);
          if (sOpt) sOpt.click();
        }
      }

      // 4. Duration (cell 3)
      if (comp.duration && curRow?.cells[3]) {
        curRow.cells[3].click();
        const durInput = await waitForSelector(`input[data-key="${rowIdx}_duration"]`, host, 700);
        if (durInput) {
          setNativeInputValue(durInput, comp.duration);
          await sleep(100);
          const dOpt = await waitForMatOption((t) => normText(t) === normText(comp.duration), 400);
          if (dOpt) dOpt.click();
          else durInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
        }
      }

      // Close active cell edit cleanly by clicking outside on section title
      const heading = host.querySelector('h2');
      if (heading) heading.click();
      await sleep(80);

      highlightElement(curRow, 'filled');
      undoRecord.addedComplaints.push({ host, rowIndex: rowIdx, name: comp.name });
      count++;
    }
    return count;
  }

  if (op.controlType === 'chip-add') {
    return fillCustomChipAdd(host, (op.items || []).map((c) => c.name), undoRecord);
  }

  // Classic chip-grid fallback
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
 * Fill OneHealth `app-custom-chip-add` widget (Clinical History, Family History, General Examination, Systemic Examination)
 */
async function fillCustomChipAdd(host, labels, undoRecord) {
  let count = 0;
  const chipHost = host.querySelector('app-custom-chip-add') || host;
  if (!chipHost) return 0;

  for (const label of labels) {
    const existing = Array.from(chipHost.querySelectorAll('mat-chip')).map((c) => normText(c.textContent));
    if (existing.some((e) => e.includes(normText(label)))) continue;

    const addBtn = chipHost.querySelector('.add-chip-button');
    if (addBtn) addBtn.click();

    const searchInput = await waitForSelector('input[placeholder="Search"]', chipHost, 800);
    if (!searchInput) continue;

    searchInput.focus();
    setNativeInputValue(searchInput, label);
    await sleep(360);

    const opt = await waitForMatOption((t) => normText(t) === normText(label) || normText(t).includes(normText(label)), 700);
    if (opt) {
      opt.click();
    } else {
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
    }
    await sleep(160);
    undoRecord.addedChips.push({ host: chipHost, label });
    count++;
  }

  if (count > 0) highlightElement(chipHost, 'filled');
  return count;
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
 * Fill Advice (#ADVICE / app-advice chip-autocomplete)
 */
async function fillAdvice(op, undoRecord) {
  let count = 0;
  const host = document.querySelector('#ADVICE, app-advice');
  if (!host) return 0;
  const input = host.querySelector('input[formcontrolname="adviceInput"], input[placeholder*="advice" i]');
  if (!input) return 0;

  for (const item of op.items || []) {
    const existingChips = Array.from(host.querySelectorAll('mat-chip-row')).map((c) => normText(c.textContent));
    if (existingChips.some((c) => c.includes(normText(item)))) continue;

    input.focus();
    setNativeInputValue(input, item);
    await sleep(180);

    const opt = await waitForMatOption((txt) => normText(txt) === normText(item) || normText(txt).includes(normText(item)), 500);
    if (opt) {
      opt.click();
    } else {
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
 * Fill Habits (#HABITS / app-habits)
 */
async function fillHabits(op, undoRecord, warnings = []) {
  let count = 0;
  const host = document.querySelector('#HABITS, app-habits');
  if (!host) return 0;

  const searchInput = host.querySelector('input[placeholder="Habits"], input[placeholder*="habit" i]');
  if (!searchInput) return 0;

  for (const habit of op.items || []) {
    const targetName = habit.habitName;
    if (!targetName) continue;

    // Skip if habit row already exists
    const existingRows = Array.from(host.querySelectorAll('[formarrayname="conditionDetails"] .condition-inputs'));
    if (existingRows.some((r) => normText(r.querySelector('span')?.textContent).includes(normText(targetName)))) {
      continue;
    }

    searchInput.focus();
    setNativeInputValue(searchInput, targetName);
    await sleep(380); // debounceTime(300) in OneHealth HabitsComponent

    const opt = await waitForMatOption(
      (txt) => normText(txt) === normText(targetName),
      1200,
      (txt) => normText(txt).includes(normText(targetName))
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

    // Find the newly added condition-inputs row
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
        const cOpt = await waitForMatOption((t) => normText(t) === normText(habit.consumption), 400);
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

  const heading = host.querySelector('h2');
  if (heading) heading.click();
  await sleep(60);
  return count;
}

function readMatSelectValueText(select) {
  if (!select) return '';
  const valEl = select.querySelector('.mat-mdc-select-value-text');
  return valEl ? (valEl.textContent || '').trim() : '';
}

/**
 * Helper to select an option from a single-select mat-select inside a container.
 * Returns `{ ok, prevText }` so Undo can restore prior selection accurately.
 */
async function fillSingleMatSelect(host, formControlName, targetText, highlight = true) {
  const select = host.querySelector(`mat-select[formcontrolname="${formControlName}"]`);
  if (!select) return { ok: false, prevText: '' };
  const prevText = readMatSelectValueText(select);
  select.click();
  await sleep(140);
  const opt = await waitForMatOption(
    (t) => normText(t) === normText(targetText),
    800,
    (t) => normText(t).includes(normText(targetText))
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

  // 1. pregnancyStatus MUST be set first because changing it calls resetWomenWellnessFields() and mounts *ngIf controls!
  const prevPregnancyStatus = getCheckedToggleValue(['Pregnant', 'Non Pregnant']);
  let pregnancyToggledFromEmpty = false;
  if (ww.pregnancyStatus) {
    const res = await clickWomenToggle(ww.pregnancyStatus);
    if (res.ok) {
      if (res.changed) {
        if (!prevPregnancyStatus) {
          pregnancyToggledFromEmpty = true;
          undoRecord.womenWellnessReset.push({
            host,
            toggleValue: ww.pregnancyStatus,
            prevToggleValue: '',
            triggersFullReset: true,
          });
        } else {
          undoRecord.womenWellnessReset.push({
            host,
            toggleValue: ww.pregnancyStatus,
            prevToggleValue: prevPregnancyStatus,
            triggersFullReset: false,
          });
        }
      }
      count++;
    }
  }

  // 2. Obstetric count inputs (gravida / para / living / abortion)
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

  // 3. Cycles toggle & cycle days
  if (ww.cycles) {
    const prevCycles = getCheckedToggleValue(['Regular', 'Irregular']);
    const res = await clickWomenToggle(ww.cycles);
    if (res.ok) {
      if (res.changed && !pregnancyToggledFromEmpty) {
        undoRecord.womenWellnessReset.push({
          host,
          toggleValue: ww.cycles,
          prevToggleValue: prevCycles,
          triggersFullReset: false,
        });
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

  // 4. Bleeding mat-select
  if (ww.bleeding) {
    const sel = await fillSingleMatSelect(host, 'bleeding', ww.bleeding);
    if (sel.ok) {
      undoRecord.womenWellnessSelects.push({ host, formControlName: 'bleeding', prevText: sel.prevText });
      count++;
    }
  }

  // 5. Uterus Palpable Corresponding Weeks (visible when Pregnant)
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

  // 6. Fetal Heart Rate select -> wait for conditional BPM input -> fill BPM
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

  // 7. Fetal Movements select
  if (ww.fetalMovements) {
    const sel = await fillSingleMatSelect(host, 'fetalMovements', ww.fetalMovements);
    if (sel.ok) {
      undoRecord.womenWellnessSelects.push({ host, formControlName: 'fetalMovements', prevText: sel.prevText });
      count++;
    }
  }

  // 8. Previous Pregnancy select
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
 * Fill Referred To Doctor (#REFFERED_TO_DOCTOR / app-referred-to-doctor)
 */
async function fillReferredToDoctor(op, undoRecord) {
  let count = 0;
  const host = document.querySelector('#REFFERED_TO_DOCTOR, app-referred-to-doctor');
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

    // Fallback: ReferredToDoctorComponent sets addOnBlur = true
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

/**
 * Fill Investigations / Services (#INVESTIGATIONS excel-table or classic app-procedures)
 */
async function fillInvestigations(op, undoRecord) {
  let count = 0;

  if (op.controlType === 'excel-table') {
    const host = document.querySelector('#INVESTIGATIONS, app-investigation');
    const tbody = host?.querySelector('tbody[formarrayname="services"]');
    if (!host || !tbody) return 0;

    for (const inv of op.items || []) {
      const targetName = inv.investigationName || inv.spokenName;
      // Avoid duplicates already in table
      const existingNames = Array.from(tbody.querySelectorAll('tr')).map((tr) => normText(tr.cells[0]?.textContent));
      if (existingNames.some((n) => n === normText(targetName))) continue;

      const rows = Array.from(tbody.querySelectorAll('tr'));
      let rowIdx = rows.findIndex((tr) => {
        const c0 = normText(tr.cells[0]?.textContent);
        return !c0 || c0 === 'service';
      });
      if (rowIdx < 0) rowIdx = rows.length - 1;
      const tr = rows[rowIdx];
      if (!tr) continue;

      tr.cells[0].click();
      const input = await waitForSelector(`input[data-key="${rowIdx}_service"], input[formcontrolname="investigationName"]`, host, 1000);
      if (!input) continue;

      input.focus();
      setNativeInputValue(input, targetName);
      await sleep(220);

      // Select from Angular Material autocomplete so OneHealth sets serviceItemId, department, itemType, unit!
      const opt = await waitForMatOption(
        (txt) => normText(txt) === normText(targetName) || normText(txt).includes(normText(targetName).slice(0, 12)),
        1800
      );
      if (opt) {
        opt.click();
        await sleep(220);
        const updatedRow = tbody.querySelectorAll('tr')[rowIdx];
        highlightElement(updatedRow || tr, 'filled');
        undoRecord.addedInvestigations.push({ host, name: targetName });
        count++;
      } else {
        highlightElement(tr, 'warn');
      }
    }

    // Dismiss active focus so blank trailing row isn't stuck open
    const heading = host.querySelector('h2');
    if (heading) heading.click();
    await sleep(60);
    return count;
  }

  // Classic app-procedures form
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
    const opt = await waitForMatOption((txt) => normText(txt) === normText(targetName) || normText(txt).includes(normText(targetName).slice(0, 10)), 1500);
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

/**
 * Fill Diagnosis (#DIAGNOSIS or classic app-diagnosis)
 */
async function fillDiagnosis(op, undoRecord) {
  let count = 0;
  const host = document.querySelector('#DIAGNOSIS, app-diagnosis');
  if (!host) return 0;

  if (op.controlType === 'diagnosis-form') {
    for (const diag of op.items || []) {
      // Switch diagnosis type toggle (Provisional / Secondary / Final)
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
      await sleep(360); // debounceTime(300) in DiagnosisComponent

      const opt = await waitForMatOption((txt) => normText(txt).includes(normText(diag.name)), 1200);
      if (opt) {
        opt.click(); // onNameSelected sets codeInput AND calls add()!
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

      undoRecord.addedDiagnoses.push({ host, name: diag.name, type: typeVal });
      count++;
    }
    if (count > 0) highlightElement(host.querySelector('.box') || host, 'filled');
    return count;
  }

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
 * Fill Care Plan (#CAREPLAN mat-select)
 */
async function fillCarePlan(op, undoRecord) {
  let count = 0;
  const host = document.querySelector('#CAREPLAN, app-care-plan');
  if (!host) return 0;
  const cp = op.value || {};

  if ((cp.selected || []).length > 0) {
    const select = host.querySelector('mat-select');
    if (select) {
      select.click();
      await sleep(150);
      for (const item of cp.selected) {
        const opt = await waitForMatOption((t) => normText(t) === normText(item), 600);
        if (opt && opt.getAttribute('aria-selected') !== 'true') {
          opt.click();
          await sleep(80);
          undoRecord.carePlanSelections.push({ host, label: item });
          count++;
        }
      }
      // Close mat-select backdrop cleanly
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

/**
 * Fill Medications (#MEDICATION dynamic visibleColumns table)
 */
async function fillMedications(op, undoRecord) {
  let count = 0;
  const host = document.querySelector('#MEDICATION, app-medication');
  const tbody = host?.querySelector('tbody[formarrayname="medications"]');
  if (!host || !tbody) return 0;

  const headers = Array.from(host.querySelectorAll('table thead th')).map((th) => normText(th.textContent));
  const colIdx = {
    name: headers.findIndex((h) => h.includes('medicine name') || h.includes('drug name')),
    frequency: headers.findIndex((h) => h === 'frequency'),
    dose: headers.findIndex((h) => h === 'dose'),
    when: headers.findIndex((h) => h === 'when'),
    duration: headers.findIndex((h) => h === 'duration'),
    route: headers.findIndex((h) => h.includes('route')),
    notes: headers.findIndex((h) => h.includes('notes') || h.includes('instructions')),
    details: headers.findIndex((h) => h === 'details'),
    type: headers.findIndex((h) => h === 'type'),
  };

  if (colIdx.name < 0) return 0;

  for (const med of op.items || []) {
    const targetName = med.productName || med.spokenName;
    // Skip duplicate already present
    const allRows = Array.from(tbody.querySelectorAll('tr')).filter((tr) => tr.cells.length >= headers.length - 1);
    const alreadyExists = allRows.some((tr) => normText(tr.cells[colIdx.name]?.textContent).includes(normText(targetName)));
    if (alreadyExists) continue;

    // Locate blank trailing row
    let rowIdx = allRows.findIndex((tr) => {
      const txt = normText(tr.cells[colIdx.name]?.textContent);
      return !txt || txt.startsWith('drug name') || txt === 'add';
    });
    if (rowIdx < 0) rowIdx = allRows.length - 1;
    const tr = allRows[rowIdx];
    if (!tr) continue;

    // 1. Select Medicine Name via OneHealth autocomplete (sets productId, productCode, medicineType & adds new row!)
    const nameCell = tr.cells[colIdx.name];
    const clickSpan = nameCell.querySelector('span') || nameCell;
    clickSpan.click();
    const drugInput = await waitForSelector(`input[formcontrolname="productName"][data-index="${rowIdx}"], input[formcontrolname="productName"]`, host, 1200);
    if (!drugInput) continue;

    drugInput.focus();
    setNativeInputValue(drugInput, targetName);
    await sleep(320);

    const drugOpt = await waitForMatOption(
      (txt) => normText(txt).startsWith(normText(targetName)) || normText(txt).includes(normText(targetName)),
      1800
    );
    if (!drugOpt) {
      highlightElement(tr, 'warn');
      continue;
    }
    drugOpt.click();
    await sleep(280);

    // Re-query current row after Angular updated template
    const curRows = Array.from(tbody.querySelectorAll('tr')).filter((r) => r.cells.length >= headers.length - 1);
    const curTr = curRows[rowIdx] || tr;

    // 2. Frequency (Daily / PRN SOS / STAT) — if column visible
    if (colIdx.frequency >= 0 && med.frequency) {
      await fillMedAutocompleteCell(host, curTr.cells[colIdx.frequency], 'frequency', med.frequency);
    }

    // 3. Dose (M-A-E-N popup grid in form-based-emr!) — if column visible
    if (colIdx.dose >= 0 && med.dose) {
      await fillMedDosePopupCell(host, curTr.cells[colIdx.dose], rowIdx, med.doseSlots || parseDoseSlots(med.dose));
    }

    // 4. When (Before food / After food) — if column visible
    if (colIdx.when >= 0 && med.when) {
      await fillMedAutocompleteCell(host, curTr.cells[colIdx.when], 'when', med.when);
    }

    // 5. Duration (e.g. "5 days") — if column visible
    if (colIdx.duration >= 0 && med.duration) {
      await fillMedAutocompleteCell(host, curTr.cells[colIdx.duration], 'duration', med.duration);
    }

    // 6. Administration Route — if visible for this doctor
    if (colIdx.route >= 0 && med.route) {
      await fillMedAutocompleteCell(host, curTr.cells[colIdx.route], 'route', med.route);
    }

    // 7. Notes / Instructions — if visible for this doctor
    if (colIdx.notes >= 0 && med.notes) {
      const cell = curTr.cells[colIdx.notes];
      (cell.querySelector('span') || cell).click();
      const inp = await waitForSelector('input[formcontrolname="notes"]', cell, 700);
      if (inp) {
        setNativeInputValue(inp, med.notes);
        inp.dispatchEvent(new Event('blur', { bubbles: true }));
        await sleep(100);
      }
    }

    highlightElement(curTr, 'filled');
    undoRecord.addedMedications.push({ host, productName: targetName });
    count++;
  }

  // Blur any remaining open cell by clicking section header
  const heading = host.querySelector('h2, h6');
  if (heading) heading.click();
  await sleep(80);
  return count;
}

function parseDoseSlots(doseStr) {
  const parts = String(doseStr || '1-0-0').split('-');
  if (parts.length === 4) return { M: parts[0], A: parts[1], E: parts[2], N: parts[3] };
  return { M: parts[0] || '1', A: parts[1] || '0', E: '0', N: parts[2] || '0' };
}

async function fillMedAutocompleteCell(host, cell, controlName, value) {
  if (!cell) return;
  let inp = cell.querySelector('input[matinput], input');
  if (!inp) {
    const clickTarget = cell.querySelector('span > span') || cell.querySelector('span') || cell;
    clickTarget.click();
    inp = await waitForSelector('input[matinput], input', cell, 900);
  }
  if (!inp) return;

  inp.focus();
  // For duration, OneHealth's generateSuggestions triggers on leading number e.g. "5" -> ["5 days", "5 weeks", ...]
  const queryVal = controlName === 'duration' ? String(value).match(/^\d+/)?.[0] || value : value;
  setNativeInputValue(inp, queryVal);
  await sleep(220);

  const opt = await waitForMatOption(
    (t) => normText(t) === normText(value) || normText(t).includes(normText(value)),
    900
  );
  if (opt) {
    opt.click();
    await sleep(180);
  } else {
    setNativeInputValue(inp, value);
    inp.dispatchEvent(new Event('blur', { bubbles: true }));
    await sleep(140);
  }
}

async function fillMedDosePopupCell(host, cell, rowIdx, slots) {
  if (!cell) return;
  let doseInput = cell.querySelector('input[formcontrolname="dose"]');
  if (!doseInput) {
    (cell.querySelector('span') || cell).click();
    doseInput = await waitForSelector('input[formcontrolname="dose"]', cell, 900);
  }
  if (!doseInput) return;

  // Trigger popup open
  doseInput.focus();
  await sleep(120);
  let popup = cell.querySelector('.popup');
  if (!popup) {
    doseInput.click();
    popup = await waitForSelector('.popup', cell, 600);
  }

  if (popup) {
    const slotOrder = Array.from(popup.querySelectorAll('.header-row > div')).map((d) => d.textContent.trim());
    const columns = Array.from(popup.querySelectorAll('.button-grid-row .button-column'));
    for (let idx = 0; idx < slotOrder.length; idx++) {
      const timeKey = slotOrder[idx]; // 'M', 'A', 'E', 'N'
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
    // Close popup cleanly by clicking outside
    const heading = host.querySelector('h2, h6');
    if (heading) heading.click();
    await sleep(120);
  }
}

/**
 * Fill Next Follow-up (`app-smart-date-picker` or classic datepicker)
 */
async function fillFollowUp(op, undoRecord) {
  const fu = op.value;
  if (!fu) return 0;

  const smartHost = document.querySelector('app-smart-date-picker');
  if (smartHost) {
    // First input is daysCtrl (accepts "5d", "2w", "1m")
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
    womenWellnessReset: [],
    womenWellnessSelects: [],
    addedHabits: [],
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
        if (host) n = await fillCustomChipAdd(host, op.items.map((x) => x.diseaseName), undoRecord);
      } else if (op.section === 'familyHistory') {
        const host = document.querySelector('#FAMILY_HISTORY, app-family-history');
        if (host) n = await fillCustomChipAdd(host, op.items.map((x) => x.diseaseName), undoRecord);
      } else if (op.section === 'generalWellness') n = await fillGeneralWellness(op, undoRecord);
      else if (op.section === 'womenWellness') n = await fillWomenWellness(op, undoRecord);
      else if (op.section === 'habits') n = await fillHabits(op, undoRecord, warnings);
      else if (op.section === 'generalExamination') {
        const host = document.querySelector('#GENERAL_EXAMINATION, app-general-examination');
        if (host) n = await fillCustomChipAdd(host, op.items, undoRecord);
      } else if (op.section === 'systemicExamination') n = await fillSystemicExamination(op, undoRecord);
      else if (op.section === 'investigations') n = await fillInvestigations(op, undoRecord);
      else if (op.section === 'diagnosis') n = await fillDiagnosis(op, undoRecord);
      else if (op.section === 'carePlan') n = await fillCarePlan(op, undoRecord);
      else if (op.section === 'advice') n = await fillAdvice(op, undoRecord);
      else if (op.section === 'referredToDoctor') n = await fillReferredToDoctor(op, undoRecord);
      else if (op.section === 'medication') n = await fillMedications(op, undoRecord);
      else if (op.section === 'followUp') n = await fillFollowUp(op, undoRecord);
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
 * 1-Click Undo: cleanly reverses every single auto-filled field, row, chip, diagnosis,
 * investigation, and medication from the last batch pass.
 */
export async function undoBatchFill(undoRecord) {
  if (!undoRecord) return { undoneCount: 0 };
  let undoneCount = 0;

  // 1. Restore scalar inputs (vitals, wellness, follow-up)
  for (const item of undoRecord.inputs || []) {
    if (item.el && document.contains(item.el)) {
      setNativeInputValue(item.el, item.prevValue ?? '');
      item.el.dispatchEvent(new Event('blur', { bubbles: true }));
      undoneCount++;
    }
  }

  // 1b. Restore button toggles (General Wellness hrs/mins, Follow-up SOS)
  for (const item of undoRecord.toggles || []) {
    if (item.restoreEl && document.contains(item.restoreEl)) {
      item.restoreEl.click();
      await sleep(50);
      undoneCount++;
    }
  }

  // 1c. Reset Women Wellness toggles (toggling active pregnancyStatus off triggers resetWomenWellnessFields!)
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

  // 1c-2. Revert Women Wellness mat-select controls when pregnancyStatus was NOT freshly reset
  //       (e.g. standalone `previousPregnancy` dictated without `pregnancyStatus`!)
  for (const item of [...(undoRecord.womenWellnessSelects || [])].reverse()) {
    if (!item.host || !document.contains(item.host) || womenWellnessHostsFullyReset.has(item.host)) continue;
    if (item.prevText) {
      const res = await fillSingleMatSelect(item.host, item.formControlName, item.prevText, false);
      if (res.ok) undoneCount++;
    } else {
      // If pregnancyStatus is empty, toggling Non Pregnant ON then OFF triggers OneHealth's resetWomenWellnessFields()
      // cleanly clearing standalone mat-selects (like previousPregnancy) back to '' without leaving pregnancyStatus set!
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

  // 1d. Remove added Habits rows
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

  // 2. Remove added allergies chips
  for (const item of undoRecord.addedAllergies || []) {
    const chips = Array.from(item.host.querySelectorAll('mat-chip-row'));
    const match = chips.find((c) => normText(c.textContent).includes(normText(item.label)));
    const removeBtn = match?.querySelector('button[matChipRemove], button');
    if (removeBtn) {
      removeBtn.click();
      await sleep(60);
      undoneCount++;
    }
  }

  // 2b. Remove added advice chips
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

  // 3. Remove added custom chips (clinical history, family history, general exam)
  for (const item of undoRecord.addedChips || []) {
    const chips = Array.from(item.host.querySelectorAll('mat-chip, mat-chip-row'));
    const match = chips.find((c) => normText(c.textContent).includes(normText(item.label)));
    const removeBtn = match?.querySelector('button[matChipRemove], button');
    if (removeBtn) {
      removeBtn.click();
      await sleep(60);
      undoneCount++;
    }
  }

  // 4. Clear added complaint rows (click cell -> clear -> blur)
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

  // 5. Delete added investigations via OneHealth's delete button
  for (const item of [...(undoRecord.addedInvestigations || [])].reverse()) {
    const rows = Array.from(item.host.querySelectorAll('tbody[formarrayname="services"] tr, table tr'));
    const matchRow = rows.find((tr) => normText(tr.cells[0]?.textContent) === normText(item.name));
    const delBtn = matchRow?.querySelector('button[mattooltip="Delete"], mat-icon');
    if (delBtn) {
      delBtn.click();
      await sleep(90);
      undoneCount++;
    }
  }

  // 6. Delete added diagnoses via OneHealth's delete icon
  for (const item of [...(undoRecord.addedDiagnoses || [])].reverse()) {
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

  // 7. Delete added medications via OneHealth's delete icon
  for (const item of [...(undoRecord.addedMedications || [])].reverse()) {
    const tbody = item.host.querySelector('tbody[formarrayname="medications"]');
    if (!tbody) continue;
    const rows = Array.from(tbody.querySelectorAll('tr'));
    const matchRow = rows.find((tr) => normText(tr.textContent).includes(normText(item.productName)));
    const delIcon = matchRow?.querySelector('mat-icon[mattooltip="Delete"], td:last-child mat-icon');
    if (delIcon) {
      delIcon.click();
      await sleep(100);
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
        const opt = await waitForMatOption((t) => normText(t) === normText(s.label), 500);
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

  clearAllHighlights();
  return { undoneCount };
}
