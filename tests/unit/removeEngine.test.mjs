import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseClinicalDictation } from '../../shared/clinicalParser.js';
import { applyRemoveCommands } from '../../shared/removeEngine.js';

describe('Clinical Remove Command Engine', () => {
  it('removes specific dictated medications, investigations, complaints, and vitals', () => {
    const transcript =
      'Vitals: BP 130/85, temperature 100.4, pain score 5. ' +
      'Complaints: fever for 2 days, headache for 1 day. ' +
      'Investigations: CBC, Chest X-ray, Lipid Profile. ' +
      'Medications: Tab Dolo 650 mg 1-0-1 for 5 days, Tab Azithromycin 500 mg OD for 3 days, Tab Cetirizine 10 mg HS for 5 days. ' +
      'Remove Azithromycin. Remove Chest X-ray. Remove complaint headache. Remove pain score.';

    const parsed = parseClinicalDictation(transcript);
    const { cleanedData, appliedRemovals, unmatchedRemovals } = applyRemoveCommands(parsed);

    assert.equal(unmatchedRemovals.length, 0);
    assert.equal(appliedRemovals.length, 4);
    assert.equal(cleanedData.medications.length, 2);
    assert.ok(!cleanedData.medications.some((m) => /azithro/i.test(m.spokenName)));
    assert.equal(cleanedData.investigations.length, 2);
    assert.ok(!cleanedData.investigations.some((i) => /chest/i.test(i.spokenName)));
    assert.equal(cleanedData.complaints.length, 1);
    assert.equal(cleanedData.complaints[0].name, 'Fever');
    assert.equal(cleanedData.vitals.painScore, undefined);
    assert.equal(cleanedData.vitals.bp, '130/85');
  });

  it('handles positional ("remove last medication") and bulk ("remove all investigations") removes', () => {
    const transcript =
      'Investigations: CBC, ECG. ' +
      'Medications: Tab Amlodipine 5 mg OD for 30 days, Tab Atorvastatin 20 mg HS for 30 days. ' +
      'Remove last medication. Remove all investigations.';

    const parsed = parseClinicalDictation(transcript);
    const { cleanedData, appliedRemovals } = applyRemoveCommands(parsed);

    assert.equal(cleanedData.medications.length, 1);
    assert.ok(/amlodipine/i.test(cleanedData.medications[0].spokenName));
    assert.equal(cleanedData.investigations.length, 0);
    assert.equal(appliedRemovals.length, 2);
  });

  it('does not falsely match vital alias "pr" inside "Remove lipid profile"', () => {
    const parsed = parseClinicalDictation(
      'Vitals: pulse 92, BP 130/84. Investigations: CBC, Lipid profile. Remove lipid profile.'
    );
    const { cleanedData, appliedRemovals } = applyRemoveCommands(parsed);
    assert.equal(cleanedData.vitals.pulse, '92');
    assert.equal(cleanedData.investigations.length, 1);
    assert.equal(appliedRemovals[0].section, 'investigations');
  });

  it('enforces chronological order when new items are dictated AFTER positional, bulk, or specific removes', () => {
    const t1 =
      'Medications: Tab Dolo 650 mg OD, Tab Azithromycin 500 mg OD. ' +
      'Remove last medication. ' +
      'Medications: Tab Pantoprazole 40 mg OD.';
    const r1 = applyRemoveCommands(parseClinicalDictation(t1));
    const names1 = r1.cleanedData.medications.map((m) => m.spokenName);
    assert.equal(names1.length, 2);
    assert.ok(names1.some((n) => /dolo/i.test(n)));
    assert.ok(names1.some((n) => /pantoprazole/i.test(n)), 'Pantoprazole dictated AFTER remove last must be preserved');
    assert.ok(!names1.some((n) => /azithromycin/i.test(n)), 'Azithromycin dictated BEFORE remove last must be removed');

    const t2 =
      'Investigations: CBC, Lipid profile. ' +
      'Remove all investigations. ' +
      'Investigations: ECG.';
    const r2 = applyRemoveCommands(parseClinicalDictation(t2));
    assert.equal(r2.cleanedData.investigations.length, 1);
    assert.equal(r2.cleanedData.investigations[0].spokenName, 'ECG');

    const t3 =
      'Medications: Tab Azithromycin 500 mg OD. ' +
      'Remove Azithromycin. ' +
      'Medications: Tab Azithromycin 250 mg OD.';
    const r3 = applyRemoveCommands(parseClinicalDictation(t3));
    assert.equal(r3.cleanedData.medications.length, 1);
    assert.match(r3.cleanedData.medications[0].spokenName, /250/);
  });

  it('removes habits, women wellness fields, and referred doctors cleanly', () => {
    const transcript =
      'Habits: smoking regular current 5 nos per day, alcohol occasional previous 60 ml per day. ' +
      'Women wellness: pregnant, gravida 2, para 1, fetal heart rate positive 144 bpm, previous pregnancy LSCS. ' +
      'Referred to doctor: Dr. Suresh Nair, Dr. Anita Rao. ' +
      'Remove alcohol. Remove fetal heart rate. Remove Dr. Anita Rao.';

    const parsed = parseClinicalDictation(transcript);
    const { cleanedData, appliedRemovals, unmatchedRemovals } = applyRemoveCommands(parsed);

    assert.equal(unmatchedRemovals.length, 0);
    assert.equal(appliedRemovals.length, 3);
    assert.equal(cleanedData.habits.length, 1);
    assert.equal(cleanedData.habits[0].habitName, 'Smoking');
    assert.equal(cleanedData.womenWellness.fetalHeartRate, undefined);
    assert.equal(cleanedData.womenWellness.fetalHeartRateValue, undefined);
    assert.equal(cleanedData.womenWellness.pregnancyStatus, 'Pregnant');
    assert.deepEqual(cleanedData.referredToDoctor, ['Dr. Suresh Nair']);

    // Bulk women wellness removal
    const p2 = parseClinicalDictation('Women wellness: pregnant, gravida 1. Remove women wellness.');
    const r2 = applyRemoveCommands(p2);
    assert.deepEqual(r2.cleanedData.womenWellness, {});
    assert.equal(r2.appliedRemovals.length, 1);

    // Named "remove previous pregnancy" MUST remove previousPregnancy (NOT trigger positional "previous" on fetalMovements!)
    const p3 = parseClinicalDictation(
      'Women wellness: pregnant, previous pregnancy normal delivery, fetal movements positive. Remove previous pregnancy.'
    );
    const r3 = applyRemoveCommands(p3);
    assert.equal(r3.cleanedData.womenWellness.previousPregnancy, undefined);
    assert.equal(r3.cleanedData.womenWellness.fetalMovements, 'Positive');

    // "remove fetal heart rate value" MUST remove only fetalHeartRateValue (keeping fetalHeartRate!)
    const p4 = parseClinicalDictation(
      'Women wellness: pregnant, fetal heart rate positive 144 bpm. Remove fetal heart rate value.'
    );
    const r4 = applyRemoveCommands(p4);
    assert.equal(r4.cleanedData.womenWellness.fetalHeartRate, 'Positive');
    assert.equal(r4.cleanedData.womenWellness.fetalHeartRateValue, undefined);

    // "remove chest pain" & "remove fasting blood sugar" MUST NOT hijack vitals.painScore or vitals.grbs!
    const p5 = parseClinicalDictation(
      'Vitals: pain score 4, GRBS 148. Complaints: chest pain for 2 days, fever for 1 day. ' +
      'Investigations: fasting blood sugar, ECG. Remove chest pain. Remove fasting blood sugar.'
    );
    const r5 = applyRemoveCommands(p5);
    assert.equal(r5.cleanedData.vitals.painScore, '4', 'vitals.painScore must NOT be hijacked by "remove chest pain"');
    assert.equal(r5.cleanedData.vitals.grbs, '148', 'vitals.grbs must NOT be hijacked by "remove fasting blood sugar"');
    assert.equal(r5.cleanedData.complaints.length, 1);
    assert.equal(r5.cleanedData.complaints[0].name, 'Fever');
    assert.equal(r5.cleanedData.investigations.length, 1);
    assert.equal(r5.cleanedData.investigations[0].spokenName, 'ECG');
  });

  it('reports unmatched remove instructions gracefully without corrupting state', () => {
    const parsed = parseClinicalDictation('Medications: Tab Dolo 650 mg OD. Remove nonexistent drug foo.');
    const { cleanedData, unmatchedRemovals } = applyRemoveCommands(parsed);
    assert.equal(cleanedData.medications.length, 1);
    assert.equal(unmatchedRemovals.length, 1);
  });
});
