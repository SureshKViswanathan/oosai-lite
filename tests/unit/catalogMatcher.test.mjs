import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  matchPrescription,
  matchInvestigation,
  matchDiagnosis,
  normalizeClinicalDataWithCatalogs,
} from '../../shared/catalogMatcher.js';
import { SEED_PRESCRIPTIONS, SEED_INVESTIGATIONS, SEED_DIAGNOSES } from '../../backend/src/seedData.js';

describe('Local Fuzzy + Phonetic Master Catalog Matcher', () => {
  it('matches exact, abbreviation, brand/molecule, and STT-misspelled prescriptions', () => {
    const r1 = matchPrescription({ spokenName: 'Dolo 650', strength: '650mg' }, SEED_PRESCRIPTIONS);
    assert.equal(r1.matched, true);
    assert.equal(r1.item.name, 'Dolo 650mg Tablet');

    const r2 = matchPrescription({ spokenName: 'asithromysin 500', strength: '500mg' }, SEED_PRESCRIPTIONS);
    assert.equal(r2.matched, true);
    assert.equal(r2.item.name, 'Azithromycin 500mg Tablet');

    const r3 = matchPrescription({ spokenName: 'Pan 40', strength: '40mg' }, SEED_PRESCRIPTIONS);
    assert.equal(r3.matched, true);
    assert.equal(r3.item.name, 'Pantoprazole 40mg Tablet');

    const r4 = matchPrescription({ spokenName: 'amlo 5', strength: '5mg' }, SEED_PRESCRIPTIONS);
    assert.equal(r4.matched, true);
    assert.equal(r4.item.name, 'Amlodipine 5mg Tablet');

    const r5 = matchPrescription({ spokenName: 'Zyxophilin 999mg', strength: '999mg' }, SEED_PRESCRIPTIONS);
    assert.equal(r5.matched, false);
  });

  it('matches abbreviations and phonetic investigations accurately', () => {
    assert.equal(matchInvestigation('CBC', SEED_INVESTIGATIONS).item.name, 'Complete Blood Count (CBC)');
    assert.equal(matchInvestigation('chest x-ray', SEED_INVESTIGATIONS).item.name, 'X-Ray Chest PA View');
    assert.equal(matchInvestigation('ECG', SEED_INVESTIGATIONS).item.name, 'Electrocardiogram (ECG)');
    assert.equal(matchInvestigation('HbA1c', SEED_INVESTIGATIONS).item.name, 'Glycated Hemoglobin (HbA1c)');
    assert.equal(matchInvestigation('LFT', SEED_INVESTIGATIONS).item.name, 'Liver Function Test (LFT)');
    assert.equal(matchInvestigation('Quantum Flux Scan', SEED_INVESTIGATIONS).matched, false);
  });

  it('normalizes mixed matched and unmatched items transparently', () => {
    const normalized = normalizeClinicalDataWithCatalogs(
      {
        medications: [
          { spokenName: 'Metformin 500', strength: '500mg', dose: '1-0-1', duration: '30 days' },
          { spokenName: 'Unknownium 99mg', strength: '99mg', dose: '1-0-0', duration: '5 days' },
        ],
        investigations: [
          { spokenName: 'FBS' },
          { spokenName: 'Alien Biopsy' },
        ],
        diagnoses: [
          { spokenName: 'Type 2 Diabetes', type: 'Final' },
        ],
      },
      {
        prescriptions: SEED_PRESCRIPTIONS,
        investigations: SEED_INVESTIGATIONS,
        diagnoses: SEED_DIAGNOSES,
      }
    );

    assert.equal(normalized.medications.length, 1);
    assert.equal(normalized.medications[0].productName, 'Metformin 500mg SR Tablet');
    assert.equal(normalized.unmatchedMedications.length, 1);
    assert.equal(normalized.investigations.length, 1);
    assert.equal(normalized.investigations[0].investigationName, 'Fasting Blood Sugar (FBS)');
    assert.equal(normalized.unmatchedInvestigations.length, 1);
    assert.equal(normalized.diagnoses[0].code, 'E11.9');
  });
});
