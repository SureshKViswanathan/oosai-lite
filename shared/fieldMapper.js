/**
 * Dynamic OP Form Field Mapper
 * Maps normalized clinical consultation data ONLY onto the scanned sections & fields
 * actually present on the active doctor's OP consultation form.
 * Produces a single-batch fill plan with transparent reporting of:
 * - operations to execute in one batch pass
 * - skipped items (dictated section not configured on this doctor's OP form)
 * - unmatched master catalog items (flagged for doctor review)
 */

export function buildBatchFillPlan(formSchema, normalizedData) {
  const sections = formSchema?.sections || {};
  const operations = [];
  const skippedNotOnForm = [];

  // 1. Vitals (map individual vital fields that exist on this doctor's form)
  const vitalsSection = sections.vitals;
  for (const [key, value] of Object.entries(normalizedData.vitals || {})) {
    if (value == null || value === '' || key === 'bmi') continue; // BMI auto-calculates from height+weight
    if (vitalsSection?.fields?.[key]) {
      operations.push({
        section: 'vitals',
        fieldKey: key,
        controlType: 'input',
        selector: vitalsSection.fields[key].selector,
        value: String(value),
      });
    } else {
      skippedNotOnForm.push({ section: 'vitals', field: key, value, reason: 'Vital field not present on active OP form' });
    }
  }

  // 2. Allergies
  if ((normalizedData.allergies || []).length > 0) {
    if (sections.allergies) {
      operations.push({
        section: 'allergies',
        controlType: sections.allergies.mode || 'chip-autocomplete',
        items: normalizedData.allergies,
      });
    } else {
      skippedNotOnForm.push({ section: 'allergies', items: normalizedData.allergies, reason: 'Allergies section not on active OP form' });
    }
  }

  // 3. Presenting Complaints
  if ((normalizedData.complaints || []).length > 0) {
    if (sections.complaints) {
      operations.push({
        section: 'complaints',
        controlType: sections.complaints.mode || 'excel-table',
        items: normalizedData.complaints,
      });
    } else {
      skippedNotOnForm.push({ section: 'complaints', items: normalizedData.complaints, reason: 'Complaints section not on active OP form' });
    }
  }

  // 4. Clinical History
  if ((normalizedData.clinicalHistory || []).length > 0) {
    if (sections.clinicalHistory) {
      operations.push({
        section: 'clinicalHistory',
        controlType: sections.clinicalHistory.mode || 'chip-add',
        items: normalizedData.clinicalHistory,
      });
    } else {
      skippedNotOnForm.push({ section: 'clinicalHistory', items: normalizedData.clinicalHistory, reason: 'Clinical History section not on active OP form' });
    }
  }

  // 5. Family History
  if ((normalizedData.familyHistory || []).length > 0) {
    if (sections.familyHistory) {
      operations.push({
        section: 'familyHistory',
        controlType: sections.familyHistory.mode || 'chip-add',
        items: normalizedData.familyHistory,
      });
    } else {
      skippedNotOnForm.push({ section: 'familyHistory', items: normalizedData.familyHistory, reason: 'Family History section not on active OP form' });
    }
  }

  // 6. General Wellness
  const gw = normalizedData.generalWellness || {};
  if (gw.addSomeExercise || gw.dietPlan || gw.sleepDuration) {
    if (sections.generalWellness) {
      operations.push({
        section: 'generalWellness',
        controlType: 'group',
        value: gw,
      });
    } else {
      skippedNotOnForm.push({ section: 'generalWellness', value: gw, reason: 'General Wellness section not on active OP form' });
    }
  }

  // 6b. Women Wellness
  const ww = normalizedData.womenWellness || {};
  if (Object.keys(ww).length > 0) {
    if (sections.womenWellness) {
      operations.push({
        section: 'womenWellness',
        controlType: sections.womenWellness.mode || 'group',
        value: ww,
      });
    } else {
      skippedNotOnForm.push({ section: 'womenWellness', value: ww, reason: 'Women Wellness section not on active OP form' });
    }
  }

  // 6c. Habits
  if ((normalizedData.habits || []).length > 0) {
    if (sections.habits) {
      operations.push({
        section: 'habits',
        controlType: sections.habits.mode || 'habits-list',
        items: normalizedData.habits,
      });
    } else {
      skippedNotOnForm.push({ section: 'habits', items: normalizedData.habits, reason: 'Habits section not on active OP form' });
    }
  }

  // 7. General Examination
  if ((normalizedData.generalExamination || []).length > 0) {
    if (sections.generalExamination) {
      operations.push({
        section: 'generalExamination',
        controlType: sections.generalExamination.mode || 'chip-add',
        items: normalizedData.generalExamination,
      });
    } else {
      skippedNotOnForm.push({ section: 'generalExamination', items: normalizedData.generalExamination, reason: 'General Examination section not on active OP form' });
    }
  }

  // 8. Systemic Examination
  const sys = normalizedData.systemicExamination || {};
  if (Object.keys(sys).length > 0) {
    if (sections.systemicExamination) {
      operations.push({
        section: 'systemicExamination',
        controlType: 'systemic',
        value: sys,
      });
    } else {
      skippedNotOnForm.push({ section: 'systemicExamination', value: sys, reason: 'Systemic Examination section not on active OP form' });
    }
  }

  // 9. Investigations / Services (matched only — unmatched stay highlighted in review panel!)
  if ((normalizedData.investigations || []).length > 0) {
    if (sections.investigations) {
      operations.push({
        section: 'investigations',
        controlType: sections.investigations.mode || 'excel-table',
        items: normalizedData.investigations,
      });
    } else {
      skippedNotOnForm.push({ section: 'investigations', items: normalizedData.investigations, reason: 'Investigations section not on active OP form' });
    }
  }

  // 10. Diagnosis
  if ((normalizedData.diagnoses || []).length > 0) {
    if (sections.diagnosis) {
      operations.push({
        section: 'diagnosis',
        controlType: sections.diagnosis.mode || 'diagnosis-form',
        items: normalizedData.diagnoses,
      });
    } else {
      skippedNotOnForm.push({ section: 'diagnosis', items: normalizedData.diagnoses, reason: 'Diagnosis section not on active OP form' });
    }
  }

  // 11. Care Plan
  const cp = normalizedData.carePlan || {};
  if ((cp.selected || []).length > 0 || cp.others) {
    if (sections.carePlan) {
      operations.push({
        section: 'carePlan',
        controlType: sections.carePlan.mode || 'mat-select',
        value: cp,
      });
    } else {
      skippedNotOnForm.push({ section: 'carePlan', value: cp, reason: 'Care Plan section not on active OP form' });
    }
  }

  // 12. Medications (matched only, mapped to doctor's exact visibleColumns!)
  if ((normalizedData.medications || []).length > 0) {
    if (sections.medication) {
      operations.push({
        section: 'medication',
        controlType: sections.medication.mode || 'medication-table',
        visibleColumns: sections.medication.visibleColumns || [],
        items: normalizedData.medications,
      });
    } else {
      skippedNotOnForm.push({ section: 'medication', items: normalizedData.medications, reason: 'Medication section not on active OP form' });
    }
  }

  // 13. Advice (#ADVICE / app-advice)
  if ((normalizedData.advice || []).length > 0) {
    if (sections.advice) {
      operations.push({
        section: 'advice',
        controlType: sections.advice.mode || 'chip-autocomplete',
        items: normalizedData.advice,
      });
    } else {
      skippedNotOnForm.push({ section: 'advice', items: normalizedData.advice, reason: 'Advice section not on active OP form' });
    }
  }

  // 13b. Referred To Doctor (#REFFERED_TO_DOCTOR / app-referred-to-doctor)
  if ((normalizedData.referredToDoctor || []).length > 0) {
    if (sections.referredToDoctor) {
      operations.push({
        section: 'referredToDoctor',
        controlType: sections.referredToDoctor.mode || 'chip-input',
        items: normalizedData.referredToDoctor,
      });
    } else {
      skippedNotOnForm.push({
        section: 'referredToDoctor',
        items: normalizedData.referredToDoctor,
        reason: 'Referred To Doctor section not on active OP form',
      });
    }
  }

  // 14. Follow-up
  if (normalizedData.followUp) {
    if (sections.followUp) {
      operations.push({
        section: 'followUp',
        controlType: sections.followUp.mode || 'smart-date-picker',
        value: normalizedData.followUp,
      });
    } else {
      skippedNotOnForm.push({ section: 'followUp', value: normalizedData.followUp, reason: 'Follow-up field not on active OP form' });
    }
  }

  return {
    formVariant: formSchema?.variant || 'unknown',
    patientContext: formSchema?.patientContext || null,
    operations,
    skippedNotOnForm,
    unmatchedCatalogItems: [
      ...(normalizedData.unmatchedMedications || []).map((m) => ({ category: 'medication', spoken: m.spokenName, alternatives: m.alternatives })),
      ...(normalizedData.unmatchedInvestigations || []).map((i) => ({ category: 'investigation', spoken: i.spokenName, alternatives: i.alternatives })),
      ...(normalizedData.unmatchedDiagnoses || []).map((d) => ({ category: 'diagnosis', spoken: d.spokenName, alternatives: d.alternatives })),
    ],
  };
}
