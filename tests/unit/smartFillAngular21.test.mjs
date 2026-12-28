import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseClinicalDictation, parseSingleMedication } from '../../shared/clinicalParser.js';
import { applyRemoveCommands } from '../../shared/removeEngine.js';
import { normalizeClinicalDataWithCatalogs } from '../../shared/catalogMatcher.js';
import { buildBatchFillPlan } from '../../shared/fieldMapper.js';
import { SEED_PRESCRIPTIONS, SEED_INVESTIGATIONS, SEED_DIAGNOSES } from '../../backend/src/seedData.js';

describe('Angular 21 One Care EMR SmartFill — Parser, Mapper & Remove Engine', () => {
  it('parses all 18 One Care EMR sections including split BP, Performance Score, MAC, NKA, On Drugs, Past/Personal History, Ophthalmology, General Reports, Medication v2 columns, and Follow-up scenarios', () => {
    const transcript =
      'Vitals: temperature 98.6, pulse 78, RR 16, blood pressure 128/82, SpO2 98, height 170 cm, weight 70 kg, GRBS 112, pain score 2, performance score 1, MAC 26.5 cm. ' +
      'Allergies: no known allergies. ' +
      'Provisional diagnosis: viral fever, essential hypertension, type 2 diabetes mellitus. ' +
      'Complaints: fever for 3 days, dry cough for 5 days. ' +
      'Clinical history: diabetes for 5 years. ' +
      'On drugs: Tab. Meto, Tab. Stamlo, T.Deplatt. ' +
      'Past history: hypertension for 3 years. ' +
      'Personal history: vegetarian. ' +
      'Family history: diabetes in father. ' +
      'General examination: pallor. ' +
      'Ophthalmology: AR OD sph -1.25, AR OS sph -1.50, AR OD cyl -0.50, AR OD axis 90, PD RE 32, PD LE 32, lens type ARC, lens instruction Constant Wear, occupation Software Engineer, ' +
      'OD without glass 6/18, OS without glass 6/24, OD with glass 6/6, OS with glass 6/6, near vision N6, colour vision normal, ' +
      'OD lids normal, OS lids normal, OU cornea clear, OD lens clear, OS lens early cataract. ' +
      'Investigations: CBC stat, HbA1c, Lipid Profile remarks fasting sample. ' +
      'General reports: ECG shows normal sinus rhythm. ' +
      'Medications: Tab Dolo 650 mg 1-0-1 after food for 5 days remarks take with water, ' +
      'Tab Pantoprazole 40 mg empty stomach OD for 10 days, ' +
      'Tab Azithromycin 500 mg weekly twice 1-0-0 after food for 2 weeks. ' +
      'Care plan: Medical management and regular follow up with reports. ' +
      'Advice: drink plenty of fluids, low salt diet, adequate rest. ' +
      'Habits: no habits. ' +
      'Follow up after 2 weeks, review with reports. ' +
      'Follow up investigations: HbA1c.';

    const p = parseClinicalDictation(transcript);

    // Vitals
    assert.equal(p.vitals.temperature, '98.6');
    assert.equal(p.vitals.pulse, '78');
    assert.equal(p.vitals.respiratory, '16');
    assert.equal(p.vitals.bp, '128/82');
    assert.equal(p.vitals.spO2, '98');
    assert.equal(p.vitals.height, '170');
    assert.equal(p.vitals.weight, '70');
    assert.equal(p.vitals.grbs, '112');
    assert.equal(p.vitals.painScore, '2');
    assert.equal(p.vitals.performanceScore, '1');
    assert.equal(p.vitals.mac, '26.5');

    // Allergies NKA
    assert.deepEqual(p.allergies, []);
    assert.equal(p.noKnownAllergy, true);

    // Multi-row Diagnosis, Complaints, History, On Drugs
    assert.equal(p.diagnoses.length, 3);
    assert.equal(p.complaints.length, 2);
    assert.equal(p.drugHistory.length, 3);
    assert.equal(p.pastHistory.length, 1);
    assert.equal(p.pastHistory[0].diseaseName, 'Hypertension');
    assert.deepEqual(p.personalHistory, ['Vegetarian']);
    assert.equal(p.familyHistory.length, 1);
    assert.equal(p.generalExamination.length, 1);

    // Ophthalmology (all 3 sub-tabs)
    assert.equal(p.ophthalmology.arRx.arRightSph, '-1.25');
    assert.equal(p.ophthalmology.arRx.arLeftSph, '-1.50');
    assert.equal(p.ophthalmology.arRx.arRightAxis, '90');
    assert.equal(p.ophthalmology.arRx.pdRe, '32');
    assert.equal(p.ophthalmology.arRx.lensType, 'ARC');
    assert.equal(p.ophthalmology.arRx.lensInstruction, 'Constant Wear');
    assert.equal(p.ophthalmology.arRx.occupation, 'Software Engineer');
    assert.equal(p.ophthalmology.visualAcuity.odWithoutGlass, '6/18');
    assert.equal(p.ophthalmology.visualAcuity.osWithGlass, '6/6');
    assert.equal(p.ophthalmology.visualAcuity.nearVision, 'N6');
    assert.equal(p.ophthalmology.slitLamp['Lids'].od, 'normal');
    assert.equal(p.ophthalmology.slitLamp['Cornea'].od, 'clear');
    assert.equal(p.ophthalmology.slitLamp['Cornea'].os, 'clear');
    assert.equal(p.ophthalmology.slitLamp['Lens'].os, 'early cataract');

    // Investigations with orderType & remarks
    assert.equal(p.investigations.length, 3);
    assert.equal(p.investigations[0].orderType, 'STAT');
    assert.equal(p.investigations[2].remarks, 'fasting sample');

    // General Reports & Care Plan rich text
    assert.ok(p.generalReports.includes('normal sinus rhythm'));
    assert.ok(p.carePlan.rawText.includes('Medical management'));

    // Medications v2 columns (3 entries)
    assert.equal(p.medications.length, 3);
    assert.equal(p.medications[0].scheduleType, 'Daily');
    assert.equal(p.medications[0].dose, '1-0-1');
    assert.equal(p.medications[0].notes, 'take with water');
    assert.equal(p.medications[1].when, 'Empty stomach');
    assert.equal(p.medications[2].scheduleType, 'Weekly Twice');
    assert.equal(p.medications[2].duration, '2 weeks');

    // Habits negative toggle
    assert.deepEqual(p.habits, []);
    assert.equal(p.noHabits, true);

    // Follow-up & Follow-up Investigations
    assert.equal(p.followUp.shorthand, '2w');
    assert.equal(p.followUp.count, 2);
    assert.equal(p.followUp.label, '2 weeks');
    assert.equal(p.followUp.reviewWithReports, true);
    assert.equal(p.followUpInvestigations.length, 1);
  });

  it('parses Follow-up years, Admission + Reason, and Medication Where + Qty cleanly', () => {
    const p1 = parseClinicalDictation('Follow up after 1 year.');
    assert.equal(p1.followUp.shorthand, '1y');
    assert.equal(p1.followUp.count, 1);
    assert.equal(p1.followUp.label, '1 year');

    const p2 = parseClinicalDictation('Follow up after 5 days, admission for coronary angiography.');
    assert.equal(p2.followUp.shorthand, '5d');
    assert.equal(p2.followUp.label, '5 days');
    assert.equal(p2.followUp.admission, true);
    assert.equal(p2.followUp.admissionReason, 'coronary angiography');

    const p3 = parseClinicalDictation('Follow up: admission reason elective cataract surgery.');
    assert.equal(p3.followUp.admission, true);
    assert.equal(p3.followUp.admissionReason, 'elective cataract surgery');

    const m = parseSingleMedication('Cream Ketoconazole apply on scalp alternate day 0-0-1 for 2 weeks qty 1 topical');
    assert.equal(m.where, 'On Scalp');
    assert.equal(m.scheduleType, 'Alternate Day');
    assert.equal(m.quantity, '1');
    assert.equal(m.route, 'topical');
  });

  it('maps Angular 21 schema sections accurately, routing Past History to coMorbidities when present and Clinical History otherwise', () => {
    const parsed = parseClinicalDictation(
      'Vitals: BP 130/80, RR 18, performance score 1, MAC 25.5. ' +
      'Allergies: no known allergies. ' +
      'Clinical history: diabetes 5 years. ' +
      'Past history: hypertension 3 years. ' +
      'On drugs: Tab. Meto. ' +
      'Personal history: vegetarian. ' +
      'Family history: no family history. ' +
      'General reports: CXR clear. ' +
      'Care plan: Continue current therapy. ' +
      'Advice: Low salt diet. ' +
      'Habits: no habits. ' +
      'Follow up after 1 week, review with reports.'
    );
    const { cleanedData } = applyRemoveCommands(parsed);
    const normalized = normalizeClinicalDataWithCatalogs(cleanedData, {
      prescriptions: SEED_PRESCRIPTIONS,
      investigations: SEED_INVESTIGATIONS,
      diagnoses: SEED_DIAGNOSES,
    });

    const ng21Schema = {
      variant: 'onehealth-dynamic-op',
      sections: {
        vitals: {
          mode: 'reactive-inputs-v2',
          fields: {
            bp: { split: true, sysSelector: '#VITALS .bp-input-sys', diaSelector: '#VITALS .bp-input-dia' },
            respiratory: { selector: '#m1', labelText: 'RR' },
            performanceScore: { selector: '#m2', labelText: 'Performance Score' },
            mac: { selector: '#m3', labelText: 'MAC' },
          },
        },
        allergies: { id: 'ALLERGIES', mode: 'chip-autocomplete', hasNkaChip: true },
        clinicalHistory: { id: 'CLINICAL_HISTORY', mode: 'chip-add' },
        coMorbidities: { id: 'CO_MORBIDITIES', mode: 'chip-add' },
        drugHistory: { id: 'DRUG_HISTORY', mode: 'drug-history-table' },
        personalHistory: { id: 'PAST_HISTORY', mode: 'chip-add' },
        familyHistory: { id: 'FAMILY_HISTORY', mode: 'chip-add', hasYesNoToggle: true },
        generalReports: { id: 'VISIT_NOTE_EDITOR', mode: 'rich-text-editor' },
        carePlan: { id: 'VISIT_NOTE', mode: 'rich-text-editor' },
        advice: { id: 'ADVICE', mode: 'rich-text-editor' },
        habits: { id: 'HABITS', mode: 'chip-add', hasYesNoToggle: true },
        followUp: { id: 'NEXT_FOLLOWUP', mode: 'smart-date-picker-v2' },
      },
    };

    const plan = buildBatchFillPlan(ng21Schema, normalized);
    assert.ok(plan.operations.some((o) => o.section === 'vitals' && o.fieldKey === 'bp' && o.split === true));
    assert.ok(plan.operations.some((o) => o.section === 'vitals' && o.fieldKey === 'mac' && o.value === '25.5'));
    assert.ok(plan.operations.some((o) => o.section === 'allergies' && o.noKnownAllergy === true));
    assert.ok(plan.operations.some((o) => o.section === 'clinicalHistory' && o.items.length === 1 && o.items[0].diseaseName === 'Diabetes'));
    assert.ok(plan.operations.some((o) => o.section === 'coMorbidities' && o.items.length === 1 && o.items[0].diseaseName === 'Hypertension'));
    assert.ok(plan.operations.some((o) => o.section === 'drugHistory' && o.items[0] === 'Tab. Meto'));
    assert.ok(plan.operations.some((o) => o.section === 'personalHistory' && o.items[0] === 'Vegetarian'));
    assert.ok(plan.operations.some((o) => o.section === 'familyHistory' && o.toggleValue === 'No'));
    assert.ok(plan.operations.some((o) => o.section === 'habits' && o.toggleValue === 'No'));
    assert.ok(plan.operations.some((o) => o.section === 'generalReports' && o.controlType === 'rich-text-editor'));
    assert.ok(plan.operations.some((o) => o.section === 'carePlan' && o.controlType === 'rich-text-editor'));
    assert.ok(plan.operations.some((o) => o.section === 'advice' && o.controlType === 'rich-text-editor'));
    assert.ok(plan.operations.some((o) => o.section === 'followUp' && o.controlType === 'smart-date-picker-v2'));
    assert.equal(plan.skippedNotOnForm.length, 0);
  });

  it('supports remove commands on On Drugs, Past/Personal History, and new Vitals', () => {
    const p = parseClinicalDictation(
      'Vitals: performance score 2, MAC 25. On drugs: Tab. Meto, Tab. Stamlo. Remove Tab. Meto and remove MAC.'
    );
    const { cleanedData, appliedRemovals } = applyRemoveCommands(p);
    assert.equal(cleanedData.vitals.mac, undefined);
    assert.equal(cleanedData.vitals.performanceScore, '2');
    assert.deepEqual(cleanedData.drugHistory, ['Tab. Stamlo']);
    assert.equal(appliedRemovals.length, 2);
  });
});
