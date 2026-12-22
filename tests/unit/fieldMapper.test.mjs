import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildBatchFillPlan } from '../../shared/fieldMapper.js';

describe('Dynamic OP Form Field Mapper', () => {
  it('maps advice and systemicExamination when present on active doctor form and skips when absent', () => {
    const normalized = {
      vitals: { bp: '120/80' },
      advice: ['Drink plenty of fluids', 'Adequate rest'],
      systemicExamination: {
        cardiovascular: ['S1 S2 normal'],
        respiratory: ['Bilateral air entry clear'],
        pupilsRightSize: '3',
        pupilsLeftSize: '3',
      },
      allergies: ['Penicillin'],
      medications: [],
      investigations: [],
      diagnoses: [],
      unmatchedMedications: [],
      unmatchedInvestigations: [],
      unmatchedDiagnoses: [],
    };

    const fullSchema = {
      variant: 'onehealth-dynamic-op',
      sections: {
        vitals: { fields: { bp: { selector: '#bp' } } },
        advice: { id: 'ADVICE', mode: 'chip-autocomplete' },
        systemicExamination: { id: 'SYSTEMIC_EXAMINATION', mode: 'systemic' },
      },
    };

    const plan1 = buildBatchFillPlan(fullSchema, normalized);
    assert.ok(plan1.operations.some((o) => o.section === 'advice' && o.items.length === 2));
    assert.ok(plan1.operations.some((o) => o.section === 'systemicExamination' && o.value.pupilsRightSize === '3'));
    assert.ok(plan1.skippedNotOnForm.some((s) => s.section === 'allergies'));

    const minimalSchema = {
      variant: 'onehealth-dynamic-op',
      sections: {
        vitals: { fields: { bp: { selector: '#bp' } } },
      },
    };
    const plan2 = buildBatchFillPlan(minimalSchema, normalized);
    assert.ok(plan2.skippedNotOnForm.some((s) => s.section === 'advice'));
    assert.ok(plan2.skippedNotOnForm.some((s) => s.section === 'systemicExamination'));
  });

  it('maps habits, womenWellness, and referredToDoctor when present and skips when absent', () => {
    const normalized = {
      vitals: {},
      habits: [{ habitName: 'Smoking', habitPattern: 'regular', habitHistory: 'current', consumption: '5 Nos/Day' }],
      womenWellness: { pregnancyStatus: 'Pregnant', gravidaValue: '2', fetalHeartRate: 'Positive', fetalHeartRateValue: '144' },
      referredToDoctor: ['Dr. Suresh Nair'],
      medications: [],
      investigations: [],
      diagnoses: [],
      unmatchedMedications: [],
      unmatchedInvestigations: [],
      unmatchedDiagnoses: [],
    };

    const fullSchema = {
      variant: 'onehealth-dynamic-op',
      sections: {
        habits: { id: 'HABITS', mode: 'habits-list' },
        womenWellness: { id: 'WOMEN_WELLNESS', mode: 'group' },
        referredToDoctor: { id: 'REFFERED_TO_DOCTOR', mode: 'chip-input' },
      },
    };
    const p1 = buildBatchFillPlan(fullSchema, normalized);
    assert.ok(p1.operations.some((o) => o.section === 'habits' && o.items.length === 1));
    assert.ok(p1.operations.some((o) => o.section === 'womenWellness' && o.value.pregnancyStatus === 'Pregnant'));
    assert.ok(p1.operations.some((o) => o.section === 'referredToDoctor' && o.items[0] === 'Dr. Suresh Nair'));
    assert.equal(p1.skippedNotOnForm.length, 0);

    const p2 = buildBatchFillPlan({ variant: 'onehealth-dynamic-op', sections: {} }, normalized);
    assert.ok(p2.skippedNotOnForm.some((s) => s.section === 'habits'));
    assert.ok(p2.skippedNotOnForm.some((s) => s.section === 'womenWellness'));
    assert.ok(p2.skippedNotOnForm.some((s) => s.section === 'referredToDoctor'));
  });
});
