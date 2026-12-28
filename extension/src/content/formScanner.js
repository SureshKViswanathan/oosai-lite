/**
 * Dynamic OP Consultation Form Scanner
 * Runs in the browser DOM right when the doctor stops recording.
 * Discovers the active doctor's dynamic OP sections, visible medication columns,
 * vitals controls, widget archetypes, and patient visit context — adapting automatically to:
 * - One Care / OneHealth Angular 21 dynamic `form-based-emr` (18+ dynamic sections, CDK v21 popovers)
 * - OneHealth Angular 19 dynamic `form-based-emr` (/forms/patient-assessment)
 * - OneHealth classic `/op/patient-assessment`
 * - Generic OP consultation forms
 */

function isVisible(el) {
  if (!el) return false;
  const style = window.getComputedStyle(el);
  return style.display !== 'none' && style.visibility !== 'hidden';
}

function textOf(el) {
  return (el?.textContent || '').replace(/\s+/g, ' ').trim();
}

export function extractPatientContext(root = document) {
  const profileBox = root.querySelector('.profile-box');
  if (!profileBox) {
    return { patientName: null, uhid: null, visitNumber: null, doctorName: null, host: location.host, path: location.pathname };
  }

  const subtitleSpans = Array.from(profileBox.querySelectorAll('.mat-subtitle-2')).map(textOf).filter(Boolean);
  const body1Spans = Array.from(profileBox.querySelectorAll('.mat-body-1')).map(textOf).filter(Boolean);
  const doctorEl = profileBox.querySelector('.mat-body-2.box');

  let patientName = subtitleSpans[0] || null;
  let uhid = null;
  let visitNumber = null;

  for (const txt of body1Spans) {
    if (txt.includes('|')) {
      const [u, v] = txt.split('|').map((s) => s.trim());
      if (u) uhid = u;
      if (v) visitNumber = v;
      break;
    }
  }

  // Fallback for Angular 21 profile-box text layout (e.g. "MRS.KALPANA | Female | 54Y", "003716 | OP/26004485")
  if (!patientName || !uhid) {
    const lines = (profileBox.innerText || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    for (const line of lines) {
      if (!patientName && /\|\s*(?:male|female|other)\s*\|/i.test(line)) {
        patientName = line.split('|')[0].trim();
      } else if (!uhid && /^[A-Za-z0-9_-]+\s*\|\s*[A-Za-z0-9/_-]+$/.test(line) && /op|ip|visit|\//i.test(line)) {
        const [u, v] = line.split('|').map((s) => s.trim());
        uhid = u || uhid;
        visitNumber = v || visitNumber;
      }
    }
  }

  return {
    patientName,
    uhid,
    visitNumber,
    doctorName: textOf(doctorEl) || null,
    host: location.host,
    path: location.pathname,
  };
}

const VITAL_SIGNATURES = [
  { key: 'temperature', labelRe: /\btemperature\b/i, unitRe: /°?\s*f\b/i, labelText: 'Temperature' },
  { key: 'pulse', labelRe: /\bpulse\b/i, unitRe: /^\s*bpm\s*$/i, labelText: 'Pulse' },
  { key: 'respiratory', labelRe: /\b(?:respiratory|rr)\b/i, unitRe: /^\s*(?:rpm|breaths\/min|\/min)\s*$/i, labelText: 'RR' },
  { key: 'bp', labelRe: /\b(?:blood\s*pressure|bp)\b/i, unitRe: /mmhg/i, labelText: 'BP' },
  { key: 'spO2', labelRe: /\bspo2\b/i, unitRe: /^\s*%\s*$/i, labelText: 'SpO2' },
  { key: 'height', labelRe: /\bheight\b/i, unitRe: /^\s*cm\s*$/i, labelText: 'Height' },
  { key: 'weight', labelRe: /\bweight\b/i, unitRe: /^\s*kg\s*$/i, labelText: 'Weight' },
  { key: 'bmi', labelRe: /\bbmi\b/i, unitRe: /kg\/m/i, labelText: 'BMI' },
  { key: 'grbs', labelRe: /\bgrbs\b/i, unitRe: /mg\/[dl]/i, labelText: 'GRBS' },
  { key: 'painScore', labelRe: /\bpain\s*score\b/i, unitRe: /\/10/i, labelText: 'Pain Score' },
  { key: 'performanceScore', labelRe: /\bperformance\s*score\b/i, unitRe: null, labelText: 'Performance Score' },
  { key: 'mac', labelRe: /\bmac\b/i, unitRe: null, labelText: 'MAC' },
];

function scanVitalsSection(container) {
  if (!container) return null;
  const fields = {};
  const allInputs = Array.from(container.querySelectorAll('input'));
  const assignedInputs = new Set();

  // Check Angular 21 split BP widget (`div.custom-bp-field` -> `.bp-input-sys` + `.bp-input-dia`)
  const bpSys = container.querySelector('input.bp-input-sys');
  const bpDia = container.querySelector('input.bp-input-dia');
  if (bpSys && bpDia) {
    assignedInputs.add(bpSys);
    assignedInputs.add(bpDia);
    const hostPrefix = container.id ? `#${CSS.escape(container.id)} ` : '';
    fields.bp = {
      key: 'bp',
      split: true,
      selector: `${hostPrefix}input.bp-input-sys`,
      sysSelector: `${hostPrefix}input.bp-input-sys`,
      diaSelector: `${hostPrefix}input.bp-input-dia`,
      inputId: null,
      labelText: 'BP',
      readOnly: Boolean(bpSys.readOnly || bpDia.readOnly),
    };
  }

  for (const sig of VITAL_SIGNATURES) {
    if (fields[sig.key]) continue;

    // 1. Direct attribute match (classic OP form + Angular dev mode)
    let input = container.querySelector(
      `input[formcontrolname="${sig.key}"], input[ng-reflect-name="${sig.key}"], input[name="${sig.key}"]`
    );

    // 2. Production-safe exact mat-label match (Angular 21 strips ng-reflect-* and binds [formControlName] as property)
    if (!input) {
      input = allInputs.find((inp) => {
        if (assignedInputs.has(inp)) return false;
        const fieldBox = inp.closest('mat-form-field');
        const labelTxt = textOf(fieldBox?.querySelector('mat-label, .mdc-floating-label'));
        return Boolean(labelTxt && sig.labelRe.test(labelTxt));
      });
    }

    // 3. Suffix / parent-row label fallback (only for unassigned inputs and non-null unitRe)
    if (!input) {
      input = allInputs.find((inp) => {
        if (assignedInputs.has(inp)) return false;
        const fieldBox = inp.closest('mat-form-field');
        const suffixTxt = textOf(fieldBox?.querySelector('[matsuffix], .mat-mdc-form-field-text-suffix'));
        const rowTxt = textOf(fieldBox?.parentElement);
        return (sig.unitRe && suffixTxt && sig.unitRe.test(suffixTxt)) || (rowTxt && sig.labelRe.test(rowTxt));
      });
    }

    if (input) {
      assignedInputs.add(input);
      const fieldBox = input.closest('mat-form-field');
      const liveLabel = textOf(fieldBox?.querySelector('mat-label, .mdc-floating-label')) || sig.labelText;
      const selector = input.id
        ? `#${CSS.escape(input.id)}`
        : `#${CSS.escape(container.id)} input[ng-reflect-name="${sig.key}"]`;
      fields[sig.key] = {
        key: sig.key,
        selector,
        labelText: liveLabel,
        inputId: input.id || null,
        readOnly: Boolean(input.readOnly),
      };
    }
  }

  if (Object.keys(fields).length === 0) return null;
  return {
    id: container.id || 'VITALS',
    mode: bpSys && bpDia ? 'reactive-inputs-v2' : 'reactive-inputs',
    fields,
  };
}

function scanMedicationColumns(container) {
  if (!container) return [];
  const headers = Array.from(container.querySelectorAll('table thead th')).map(textOf).filter(Boolean);
  return headers.filter((h) => h.toLowerCase() !== 'actions' && h.toLowerCase() !== 'action');
}

/**
 * Dynamically scans the active OP consultation page and returns its exact form schema.
 */
export function scanActiveOpForm(root = document) {
  const sections = {};
  let variant = 'generic-op-form';

  // Detect OneHealth / One Care Dynamic Form-Based EMR (/forms/patient-assessment)
  const dynamicWrappers = root.querySelectorAll('.section-wrapper[id]');
  if (dynamicWrappers.length > 0) {
    variant = 'onehealth-dynamic-op';
  } else if (root.querySelector('app-vitals') || root.querySelector('app-common-vitals') || root.querySelector('app-procedures') || root.querySelector('app-patient-assessment')) {
    variant = 'onehealth-classic-op';
  }

  // 1. Vitals
  const vitalsEl = root.querySelector('#VITALS') || root.querySelector('#vitals app-vitals') || root.querySelector('app-common-vitals') || root.querySelector('app-vitals');
  if (vitalsEl && isVisible(vitalsEl)) {
    const vitalsHost = vitalsEl.id ? vitalsEl : (vitalsEl.closest('[id]') || vitalsEl);
    const scanned = scanVitalsSection(vitalsHost);
    if (scanned) sections.vitals = scanned;
  }

  // 2. Allergies
  const allergiesEl = root.querySelector('#ALLERGIES') || root.querySelector('app-allergies');
  if (allergiesEl && isVisible(allergiesEl)) {
    sections.allergies = {
      id: allergiesEl.id || 'ALLERGIES',
      mode: 'chip-autocomplete',
      hasNkaChip: Boolean(allergiesEl.querySelector('mat-chip-listbox mat-chip-option')),
    };
  } else if (root.querySelector('#vitals app-complaints input[placeholder*="allergy" i]')) {
    sections.allergies = { id: 'vitals', mode: 'classic-chip-grid', hasNkaChip: false };
  }

  // 3. Complaints
  const complaintsEl = root.querySelector('#COMPLAINTS') || root.querySelector('app-complaints');
  if (complaintsEl && isVisible(complaintsEl)) {
    if (complaintsEl.querySelector('tbody[formarrayname="complaints"]')) {
      sections.complaints = { id: complaintsEl.id || 'COMPLAINTS', mode: 'excel-table' };
    } else if (complaintsEl.querySelector('app-custom-chip-add')) {
      sections.complaints = { id: complaintsEl.id || 'COMPLAINTS', mode: 'chip-add' };
    } else if (complaintsEl.querySelector('input[placeholder*="complaint" i]')) {
      sections.complaints = { id: complaintsEl.id || 'vitals', mode: 'classic-chip-grid' };
    }
  }

  // 4. Clinical History
  const clinHistEl = root.querySelector('#CLINICAL_HISTORY') || root.querySelector('app-clinical-history');
  if (clinHistEl && isVisible(clinHistEl)) {
    const mode = clinHistEl.querySelector('app-custom-chip-add') ? 'chip-add' : 'condition-details';
    sections.clinicalHistory = { id: clinHistEl.id || 'CLINICAL_HISTORY', mode };
  }

  // 4b. Past History / Co-Morbidities (#CO_MORBIDITIES / app-co-morbidities)
  const coMorbEl = root.querySelector('#CO_MORBIDITIES') || root.querySelector('app-co-morbidities');
  if (coMorbEl && isVisible(coMorbEl)) {
    const mode = coMorbEl.querySelector('app-custom-chip-add') ? 'chip-add' : 'condition-details';
    sections.coMorbidities = { id: coMorbEl.id || 'CO_MORBIDITIES', mode };
  }

  // 4c. On Drugs (#DRUG_HISTORY / app-drug-history)
  const drugHistEl = root.querySelector('#DRUG_HISTORY') || root.querySelector('app-drug-history');
  if (drugHistEl && isVisible(drugHistEl)) {
    const mode = drugHistEl.querySelector('tbody[formarrayname="drugs"]')
      ? 'drug-history-table'
      : drugHistEl.querySelector('app-custom-editor-add, .angular-editor-textarea')
        ? 'rich-text-editor'
        : 'drug-history-table';
    sections.drugHistory = { id: drugHistEl.id || 'DRUG_HISTORY', mode };
  }

  // 4d. Personal History (#PAST_HISTORY / app-past-history)
  const personalHistEl = root.querySelector('#PAST_HISTORY') || root.querySelector('app-past-history');
  if (personalHistEl && isVisible(personalHistEl)) {
    const mode = personalHistEl.querySelector('app-custom-chip-add') ? 'chip-add' : 'condition-details';
    sections.personalHistory = { id: personalHistEl.id || 'PAST_HISTORY', mode };
  }

  // 5. Family History
  const famHistEl = root.querySelector('#FAMILY_HISTORY') || root.querySelector('app-family-history');
  if (famHistEl && isVisible(famHistEl)) {
    const hasYesNoToggle = Boolean(famHistEl.querySelector('mat-button-toggle-group'));
    const mode = famHistEl.querySelector('app-custom-chip-add, textarea.family-history-default-note-input')
      ? 'chip-add'
      : hasYesNoToggle
        ? 'chip-add'
        : 'condition-details';
    sections.familyHistory = { id: famHistEl.id || 'FAMILY_HISTORY', mode, hasYesNoToggle };
  }

  // 5b. Ophthalmology (#OPHTHALMOLOGY / app-ophthalmology-chips)
  const ophthEl = root.querySelector('#OPHTHALMOLOGY') || root.querySelector('app-ophthalmology-chips');
  if (ophthEl && isVisible(ophthEl)) {
    sections.ophthalmology = { id: ophthEl.id || 'OPHTHALMOLOGY', mode: 'ophthalmology-tabs' };
  }

  // 6. General Wellness
  const wellnessEl = root.querySelector('#GENERAL_WELLNESS') || root.querySelector('app-general-wellness');
  if (wellnessEl && isVisible(wellnessEl)) {
    sections.generalWellness = { id: wellnessEl.id || 'GENERAL_WELLNESS', mode: 'group' };
  }

  // 7. Women Wellness
  const womenEl = root.querySelector('#WOMEN_WELLNESS') || root.querySelector('app-women-wellness');
  if (womenEl && isVisible(womenEl)) {
    sections.womenWellness = { id: womenEl.id || 'WOMEN_WELLNESS', mode: 'group' };
  }

  // 7b. Habits (#HABITS / app-habits — supports both Angular 21 chip-add + Yes/No toggle and Angular 19 habits-list)
  const habitsEl = root.querySelector('#HABITS') || root.querySelector('app-habits');
  if (habitsEl && isVisible(habitsEl)) {
    const hasYesNoToggle = Boolean(habitsEl.querySelector('mat-button-toggle-group'));
    const isChipAdd = Boolean(
      habitsEl.querySelector('app-custom-chip-add, textarea.habits-default-note-input') ||
      (hasYesNoToggle && !habitsEl.querySelector('input[placeholder="Habits"], [formarrayname="conditionDetails"]'))
    );
    sections.habits = {
      id: habitsEl.id || 'HABITS',
      mode: isChipAdd ? 'chip-add' : 'habits-list',
      hasYesNoToggle,
    };
  }

  // 8. General Examination
  const genExamEl = root.querySelector('#GENERAL_EXAMINATION') || root.querySelector('app-general-examination');
  if (genExamEl && isVisible(genExamEl)) {
    const mode = genExamEl.querySelector('app-custom-chip-add') ? 'chip-add' : 'group';
    sections.generalExamination = { id: genExamEl.id || 'GENERAL_EXAMINATION', mode };
  }

  // 9. Systemic Examination
  const sysExamEl = root.querySelector('#SYSTEMIC_EXAMINATION') || root.querySelector('app-systemic-examination');
  if (sysExamEl && isVisible(sysExamEl)) {
    sections.systemicExamination = { id: sysExamEl.id || 'SYSTEMIC_EXAMINATION', mode: 'systemic' };
  }

  // 10. Investigations / Services
  const invEl = root.querySelector('#INVESTIGATIONS') || root.querySelector('app-investigation');
  if (invEl && isVisible(invEl)) {
    sections.investigations = {
      id: invEl.id || 'INVESTIGATIONS',
      mode: 'excel-table',
      hasFavorites: Boolean(invEl.querySelector('div.chip')),
    };
  } else {
    const procEl = root.querySelector('app-procedures');
    if (procEl && isVisible(procEl)) {
      sections.investigations = { id: 'investigation', mode: 'classic-procedures', hasFavorites: false };
    }
  }

  // 11. Diagnosis
  const diagEl = root.querySelector('#DIAGNOSIS') || root.querySelector('app-diagnosis');
  if (diagEl && isVisible(diagEl)) {
    let mode = 'diagnosis-form';
    if (diagEl.querySelector('table.diagnosis-table, table.bordered-table')) mode = 'excel-view';
    else if (diagEl.querySelector('input[formcontrolname="provisionalDiagnosis"]')) mode = 'classic-diagnosis';
    sections.diagnosis = { id: diagEl.id || 'DIAGNOSIS', mode };
  }

  // 11b. General Reports (#VISIT_NOTE_EDITOR / app-visit-note-editor)
  const genReportsEl = root.querySelector('#VISIT_NOTE_EDITOR') || root.querySelector('app-visit-note-editor');
  if (genReportsEl && isVisible(genReportsEl)) {
    sections.generalReports = { id: genReportsEl.id || 'VISIT_NOTE_EDITOR', mode: 'rich-text-editor' };
  }

  // 12. Care Plan (#CAREPLAN mat-select OR Angular 21 #VISIT_NOTE / app-visitnote rich-text-editor)
  const carePlanEl = root.querySelector('#CAREPLAN') || root.querySelector('app-care-plan');
  const visitNoteEl = root.querySelector('#VISIT_NOTE') || root.querySelector('app-visitnote');
  if (carePlanEl && isVisible(carePlanEl)) {
    const mode = carePlanEl.querySelector('app-custom-editor-add, .angular-editor-textarea') ? 'rich-text-editor' : 'mat-select';
    sections.carePlan = { id: carePlanEl.id || 'CAREPLAN', mode };
  } else if (visitNoteEl && isVisible(visitNoteEl)) {
    sections.carePlan = { id: visitNoteEl.id || 'VISIT_NOTE', mode: 'rich-text-editor' };
  }

  // 13. Advice (#ADVICE / app-advice — Angular 21 rich-text-editor OR legacy chip-autocomplete)
  const adviceEl = root.querySelector('#ADVICE') || root.querySelector('app-advice');
  if (adviceEl && isVisible(adviceEl)) {
    const mode = adviceEl.querySelector('app-custom-editor-add, .angular-editor-textarea')
      ? 'rich-text-editor'
      : 'chip-autocomplete';
    sections.advice = { id: adviceEl.id || 'ADVICE', mode };
  }

  // 13b. Referred To Doctor (#REFERRED_TO_DOCTOR / #REFFERED_TO_DOCTOR / app-referred-to-doctor)
  const refDocEl =
    root.querySelector('#REFERRED_TO_DOCTOR') ||
    root.querySelector('#REFFERED_TO_DOCTOR') ||
    root.querySelector('app-referred-to-doctor');
  if (refDocEl && isVisible(refDocEl)) {
    sections.referredToDoctor = { id: refDocEl.id || 'REFFERED_TO_DOCTOR', mode: 'chip-input' };
  }

  // 14. Medications
  const medEl = root.querySelector('#MEDICATION') || root.querySelector('app-medication');
  if (medEl && isVisible(medEl)) {
    const visibleColumns = scanMedicationColumns(medEl);
    sections.medication = {
      id: medEl.id || 'MEDICATION',
      mode: variant === 'onehealth-classic-op' ? 'classic-medication-table' : 'medication-table',
      visibleColumns,
    };
  }

  // 15. Follow-up Date (#NEXT_FOLLOWUP / app-next-followup-date / app-smart-date-picker)
  const followUpWrapper = root.querySelector('#NEXT_FOLLOWUP') || root.querySelector('app-next-followup-date');
  const smartDateEl = (followUpWrapper && followUpWrapper.querySelector('app-smart-date-picker')) || root.querySelector('app-smart-date-picker');
  if (smartDateEl && isVisible(smartDateEl)) {
    const isV2 = Boolean(
      (smartDateEl.querySelector('input.mat-datepicker-input') && smartDateEl.querySelector('input[role="combobox"]')) ||
      smartDateEl.querySelector('mat-chip-listbox') ||
      (followUpWrapper && followUpWrapper.querySelector('.followup-pill-chip'))
    );
    sections.followUp = {
      id: followUpWrapper?.id || 'followUp',
      mode: isV2 ? 'smart-date-picker-v2' : 'smart-date-picker',
    };
  } else if (root.querySelector('input[matinput][ng-reflect-mat-datepicker], mat-datepicker-toggle')) {
    sections.followUp = { id: 'followUp', mode: 'classic-datepicker' };
  }

  const sectionKeys = Object.keys(sections);
  const isOpConsultationForm =
    variant !== 'generic-op-form' ||
    sectionKeys.length >= 2 ||
    /patient-assessment/i.test(location.pathname + location.hash);

  return {
    isOpConsultationForm,
    variant,
    scannedAt: new Date().toISOString(),
    sectionCount: sectionKeys.length,
    sectionKeys,
    sections,
    patientContext: extractPatientContext(root),
  };
}
