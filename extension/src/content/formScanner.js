/**
 * Dynamic OP Consultation Form Scanner
 * Runs in the browser DOM right when the doctor stops recording.
 * Discovers the active doctor's dynamic OP sections, visible medication columns,
 * vitals controls, and patient visit context — adapting automatically to
 * OneHealth `form-based-emr` (dynamic doctor templates), OneHealth classic `/op/patient-assessment`,
 * or generic OP consultation forms.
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
  { key: 'height', labelRe: /\bheight\b/i, unitRe: /^\s*cm\s*$/i },
  { key: 'weight', labelRe: /\bweight\b/i, unitRe: /^\s*kg\s*$/i },
  { key: 'bmi', labelRe: /\bbmi\b/i, unitRe: /kg\/m/i },
  { key: 'pulse', labelRe: /\bpulse\b/i, unitRe: /^\s*bpm\s*$/i },
  { key: 'spO2', labelRe: /\bspo2\b/i, unitRe: /^\s*%\s*$/i },
  { key: 'temperature', labelRe: /\btemperature\b/i, unitRe: /°?\s*f\b/i },
  { key: 'respiratory', labelRe: /\brespiratory\b/i, unitRe: /^\s*rpm\s*$/i },
  { key: 'bp', labelRe: /\bblood\s*pressure\b/i, unitRe: /mmhg/i },
  { key: 'grbs', labelRe: /\bgrbs\b/i, unitRe: /mg\/[dl]/i },
  { key: 'painScore', labelRe: /\bpain\s*score\b/i, unitRe: /\/10/i },
];

function scanVitalsSection(container) {
  if (!container) return null;
  const fields = {};
  const allInputs = Array.from(container.querySelectorAll('input'));

  for (const sig of VITAL_SIGNATURES) {
    // 1. Direct attribute match (classic OP form + Angular dev mode)
    let input = container.querySelector(
      `input[formcontrolname="${sig.key}"], input[ng-reflect-name="${sig.key}"], input[name="${sig.key}"]`
    );

    // 2. Production-safe label + matSuffix unit fallback (works even when Angular strips ng-reflect-*)
    if (!input) {
      input = allInputs.find((inp) => {
        const fieldBox = inp.closest('mat-form-field');
        const suffixTxt = textOf(fieldBox?.querySelector('[matsuffix], .mat-mdc-form-field-text-suffix'));
        const rowTxt = textOf(fieldBox?.parentElement);
        return (suffixTxt && sig.unitRe.test(suffixTxt)) || (rowTxt && sig.labelRe.test(rowTxt));
      });
    }

    if (input) {
      const selector = input.id
        ? `#${CSS.escape(input.id)}`
        : `#${CSS.escape(container.id)} input[ng-reflect-name="${sig.key}"]`;
      fields[sig.key] = {
        key: sig.key,
        selector,
        inputId: input.id || null,
        readOnly: Boolean(input.readOnly),
      };
    }
  }

  if (Object.keys(fields).length === 0) return null;
  return {
    id: container.id,
    mode: 'reactive-inputs',
    fields,
  };
}

function scanMedicationColumns(container) {
  if (!container) return [];
  const headers = Array.from(container.querySelectorAll('table thead th')).map(textOf).filter(Boolean);
  return headers.filter((h) => h.toLowerCase() !== 'actions');
}

/**
 * Dynamically scans the active OP consultation page and returns its exact form schema.
 */
export function scanActiveOpForm(root = document) {
  const sections = {};
  let variant = 'generic-op-form';

  // Detect OneHealth Dynamic Form-Based EMR (/forms/patient-assessment)
  const dynamicWrappers = root.querySelectorAll('.section-wrapper[id]');
  if (dynamicWrappers.length > 0) {
    variant = 'onehealth-dynamic-op';
  } else if (root.querySelector('app-vitals') || root.querySelector('app-procedures') || root.querySelector('app-patient-assessment')) {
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
    sections.allergies = { id: allergiesEl.id || 'ALLERGIES', mode: 'chip-autocomplete' };
  } else if (root.querySelector('#vitals app-complaints input[placeholder*="allergy" i]')) {
    sections.allergies = { id: 'vitals', mode: 'classic-chip-grid' };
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

  // 5. Family History
  const famHistEl = root.querySelector('#FAMILY_HISTORY') || root.querySelector('app-family-history');
  if (famHistEl && isVisible(famHistEl)) {
    const mode = famHistEl.querySelector('app-custom-chip-add') ? 'chip-add' : 'condition-details';
    sections.familyHistory = { id: famHistEl.id || 'FAMILY_HISTORY', mode };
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

  // 7b. Habits (#HABITS / app-habits)
  const habitsEl = root.querySelector('#HABITS') || root.querySelector('app-habits');
  if (habitsEl && isVisible(habitsEl)) {
    sections.habits = { id: habitsEl.id || 'HABITS', mode: 'habits-list' };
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
    sections.investigations = { id: invEl.id || 'INVESTIGATIONS', mode: 'excel-table' };
  } else {
    const procEl = root.querySelector('app-procedures');
    if (procEl && isVisible(procEl)) {
      sections.investigations = { id: 'investigation', mode: 'classic-procedures' };
    }
  }

  // 11. Diagnosis
  const diagEl = root.querySelector('#DIAGNOSIS') || root.querySelector('app-diagnosis');
  if (diagEl && isVisible(diagEl)) {
    let mode = 'diagnosis-form';
    if (diagEl.querySelector('table.bordered-table')) mode = 'excel-view';
    else if (diagEl.querySelector('input[formcontrolname="provisionalDiagnosis"]')) mode = 'classic-diagnosis';
    sections.diagnosis = { id: diagEl.id || 'DIAGNOSIS', mode };
  }

  // 12. Care Plan
  const carePlanEl = root.querySelector('#CAREPLAN') || root.querySelector('app-care-plan');
  if (carePlanEl && isVisible(carePlanEl)) {
    sections.carePlan = { id: carePlanEl.id || 'CAREPLAN', mode: 'mat-select' };
  }

  // 13. Advice (#ADVICE / app-advice)
  const adviceEl = root.querySelector('#ADVICE') || root.querySelector('app-advice');
  if (adviceEl && isVisible(adviceEl)) {
    sections.advice = { id: adviceEl.id || 'ADVICE', mode: 'chip-autocomplete' };
  }

  // 13b. Referred To Doctor (#REFFERED_TO_DOCTOR / app-referred-to-doctor)
  const refDocEl = root.querySelector('#REFFERED_TO_DOCTOR') || root.querySelector('app-referred-to-doctor');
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

  // 14. Follow-up Date
  const smartDateEl = root.querySelector('app-smart-date-picker');
  if (smartDateEl && isVisible(smartDateEl)) {
    sections.followUp = { id: 'followUp', mode: 'smart-date-picker' };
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
