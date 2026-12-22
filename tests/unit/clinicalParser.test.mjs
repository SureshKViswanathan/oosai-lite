import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseClinicalDictation, parseSingleMedication } from '../../shared/clinicalParser.js';

describe('Clinical Dictation Parser', () => {
  it('parses vitals, allergies, complaints, investigations, diagnosis, medications, and follow-up', () => {
    const transcript =
      'Start recording. Vitals: temperature 101.2, pulse 94, blood pressure one twenty over eighty, SpO2 98 percent, height 172 cm, weight 74 kg, pain score 4 out of 10. ' +
      'Allergies: Penicillin and Sulfa drugs. ' +
      'Complaints: fever for 3 days, severe dry cough for 5 days, mild headache for 2 days. ' +
      'Investigations: CBC, CRP, Chest X-ray. ' +
      'Provisional diagnosis: Viral fever and acute bronchitis. ' +
      'Medications: Tab Dolo 650 mg 1-0-1 after food for 5 days, Tab Azithromycin 500 mg once daily after food for 3 days, Tab Pantoprazole 40 mg before food OD for 5 days. ' +
      'Follow up after 5 days. Stop recording.';

    const p = parseClinicalDictation(transcript);
    assert.equal(p.vitals.temperature, '101.2');
    assert.equal(p.vitals.pulse, '94');
    assert.equal(p.vitals.bp, '120/80');
    assert.equal(p.vitals.spO2, '98');
    assert.equal(p.vitals.height, '172');
    assert.equal(p.vitals.weight, '74');
    assert.equal(p.vitals.bmi, '25');
    assert.equal(p.vitals.painScore, '4');

    assert.deepEqual(p.allergies, ['Penicillin', 'Sulfa Drugs']);
    assert.equal(p.complaints.length, 3);
    assert.equal(p.complaints[0].name, 'Fever');
    assert.equal(p.complaints[0].duration, '3 days');
    assert.equal(p.complaints[1].severity, 'Severe');
    assert.equal(p.complaints[1].name, 'Dry Cough');

    assert.equal(p.investigations.length, 3);
    assert.equal(p.diagnoses.length, 2);
    assert.equal(p.diagnoses[0].type, 'Provisional');

    assert.equal(p.medications.length, 3);
    assert.equal(p.medications[0].dose, '1-0-1');
    assert.equal(p.medications[0].when, 'After food');
    assert.equal(p.medications[0].duration, '5 days');
    assert.equal(p.medications[1].dose, '1-0-0');
    assert.equal(p.medications[2].when, 'Before food');

    assert.equal(p.followUp.shorthand, '5d');
    assert.equal(p.followUp.days, 5);
  });

  it('converts Celsius temperature to Fahrenheit and handles no known allergies cleanly', () => {
    const p = parseClinicalDictation('Vitals temperature 38.5 celsius, BP 140/90. Allergies: no known drug allergies.');
    assert.equal(p.vitals.temperature, '101.3');
    assert.equal(p.vitals.bp, '140/90');
    assert.deepEqual(p.allergies, []);
  });

  it('handles spoken number triplets and SOS/TDS/BD/HS medication shorthand', () => {
    const m1 = parseSingleMedication('Tab Paracetamol 650 mg one zero one after food for five days');
    assert.equal(m1.dose, '1-0-1');

    const m2 = parseSingleMedication('Tab Dolo 650 SOS for fever');
    assert.equal(m2.frequency, 'PRN SOS');
    assert.equal(m2.notes, 'for fever');

    const m3 = parseSingleMedication('Tab Atorvastatin 20 mg at night for 30 days');
    assert.equal(m3.dose, '0-0-1');
    assert.equal(m3.duration, '30 days');
  });

  it('handles Whisper unpunctuated clauses, period-terminated headers, homophones, and general wellness boundaries', () => {
    const whisperOut =
      'Vitals. Temperature 101.2. Pulse 92. Blood pressure 130/84. SPO 298. High 172. Wait 74. ' +
      'Allergies. Penicillin Complaints Fever for 3 days Dry Cough for 5 days Headache for 2 days ' +
      'General Wellness Exercise walking 30 minutes daily Diet Low-Salt Diet Sleep 7 hours ' +
      'Investigations CBC Chest X-Ray Lipid profile. Follow up after five days.';
    const p = parseClinicalDictation(whisperOut);
    assert.equal(p.vitals.height, '172');
    assert.equal(p.vitals.weight, '74');
    assert.equal(p.vitals.spO2, '98');
    assert.deepEqual(p.allergies, ['Penicillin']);
    assert.equal(p.complaints.length, 3);
    assert.equal(p.generalWellness.addSomeExercise, 'walking 30 minutes daily');
    assert.equal(p.generalWellness.dietPlan, 'Low-Salt Diet');
    assert.equal(p.generalWellness.sleepDuration, '7');
    assert.equal(p.investigations.length, 3);
    assert.equal(p.followUp.shorthand, '5d');
  });

  it('handles space-separated digit dose triplets, spoken point decimals, one hundred BP, and ignores freeform homophones', () => {
    const m = parseSingleMedication('Tab Dolo 650 mg 1 0 1 after food for 5 days');
    assert.equal(m.dose, '1-0-1');
    assert.deepEqual(m.doseSlots, { M: '1', A: '0', E: '0', N: '1' });

    const m4 = parseSingleMedication('Tab Paracetamol 500 mg 1 1 1 1 for 3 days');
    assert.equal(m4.dose, '1-1-1-1');

    const p = parseClinicalDictation(
      'Wait 15 minutes after taking medicine. Fever is high 102. ' +
      'Vitals: temperature ninety eight point six, BP one hundred over seventy. ' +
      'Advice: drink plenty of fluids, adequate rest.'
    );
    assert.equal(p.vitals.height, undefined, 'Freeform "high 102" must NOT invent height');
    assert.equal(p.vitals.weight, undefined, 'Freeform "wait 15" must NOT invent weight');
    assert.equal(p.vitals.bmi, undefined);
    assert.equal(p.vitals.temperature, '98.6');
    assert.equal(p.vitals.bp, '100/70');
    assert.deepEqual(p.advice, ['drink plenty of fluids', 'adequate rest']);

    // Default doseSlots must match default dose '1-0-0' (never 0-0-0-0!)
    const defaultDose = parseSingleMedication('Tab Amlodipine 5 mg');
    assert.equal(defaultDose.dose, '1-0-0');
    assert.deepEqual(defaultDose.doseSlots, { M: '1', A: '0', E: '0', N: '0' });

    // Whisper period-split medication + one-word "Careplan" + Systemic Exam homophones
    const p2 = parseClinicalDictation(
      'Systemic examination, CVSS1S2 normal, are S by lateral air entry clear. pupils write 3 mm, pupils left 3 mm. ' +
      'Final diagnosis: essential hypertension. Careplan Medical and preventive. ' +
      'Medications: Tablet Amlodipine 5 mg. 1 Staley After Food for 30 Days.'
    );
    assert.ok(p2.systemicExamination.cardiovascular[0].includes('S1S2'));
    assert.ok(/bilateral air entry clear/i.test(p2.systemicExamination.respiratory[0]));
    assert.equal(p2.systemicExamination.pupilsRightSize, '3');
    assert.equal(p2.systemicExamination.pupilsLeftSize, '3');
    assert.deepEqual(p2.carePlan.selected, ['Medical', 'Preventive']);
    assert.equal(p2.diagnoses.length, 1);
    assert.equal(p2.medications.length, 1);
    assert.equal(p2.medications[0].duration, '30 days');
    assert.deepEqual(p2.medications[0].doseSlots, { M: '1', A: '0', E: '0', N: '0' });
  });

  it('parses HABITS, WOMEN_WELLNESS, and REFFERED_TO_DOCTOR sections cleanly', () => {
    const t =
      'Habits: smoking regular current 5 nos per day, alcohol occasional previous 60 ml per day. ' +
      'Women wellness: pregnant, gravida 2, para 1, living 1, abortion 0, cycles regular 28 days, bleeding normal, ' +
      'uterus palpable 20 weeks, fetal heart rate positive 144 bpm, fetal movements positive, previous pregnancy normal delivery. ' +
      'Referred to doctor: Dr. Suresh Nair, Doctor Anita Rao.';

    const p = parseClinicalDictation(t);
    assert.equal(p.habits.length, 2);
    assert.equal(p.habits[0].habitName, 'Smoking');
    assert.equal(p.habits[0].habitPattern, 'regular');
    assert.equal(p.habits[0].habitHistory, 'current');
    assert.equal(p.habits[0].consumption, '5 Nos/Day');
    assert.equal(p.habits[1].habitName, 'Alcohol');
    assert.equal(p.habits[1].habitPattern, 'occasional');
    assert.equal(p.habits[1].habitHistory, 'previous');
    assert.equal(p.habits[1].consumption, '60 ml/Day');

    assert.equal(p.womenWellness.pregnancyStatus, 'Pregnant');
    assert.equal(p.womenWellness.gravidaValue, '2');
    assert.equal(p.womenWellness.paraValue, '1');
    assert.equal(p.womenWellness.livingValue, '1');
    assert.equal(p.womenWellness.abortionValue, '0');
    assert.equal(p.womenWellness.cycles, 'Regular');
    assert.equal(p.womenWellness.days, '28');
    assert.equal(p.womenWellness.bleeding, 'Normal');
    assert.equal(p.womenWellness.uterusPalpableCorrespondingWeeks, '20');
    assert.equal(p.womenWellness.fetalHeartRate, 'Positive');
    assert.equal(p.womenWellness.fetalHeartRateValue, '144');
    assert.equal(p.womenWellness.fetalMovements, 'Positive');
    assert.equal(p.womenWellness.previousPregnancy, 'Normal Delivery');

    assert.deepEqual(p.referredToDoctor, ['Dr. Suresh Nair', 'Dr. Anita Rao']);

    // Verify Non Pregnant + Irregular + Normal With Clot + LSCS + GPLA shorthand
    const p2 = parseClinicalDictation(
      'Women wellness: non pregnant, G3 P2 L2 A1, cycles irregular 35 days, bleeding normal with clot, previous pregnancy LSCS. ' +
      'Habits: no habits.'
    );
    assert.equal(p2.womenWellness.pregnancyStatus, 'Non Pregnant');
    assert.equal(p2.womenWellness.gravidaValue, '3');
    assert.equal(p2.womenWellness.abortionValue, '1');
    assert.equal(p2.womenWellness.cycles, 'Irregular');
    assert.equal(p2.womenWellness.days, '35');
    assert.equal(p2.womenWellness.bleeding, 'Normal With Clot');
    assert.equal(p2.womenWellness.previousPregnancy, 'LSCS');
    assert.deepEqual(p2.habits, []);

    // Whisper spoken word numbers & hyphenated milliliters + comma-separated follow-up after remove
    const p3 = parseClinicalDictation(
      'Habits: Smoking Regular Current Five Cigarettes per Day, Alcohol Occational Previous 60-milliliters per Day. ' +
      'Patient advice: drink plenty of fluids. Remove alcohol, follow up after five days.'
    );
    assert.equal(p3.habits.length, 2);
    assert.equal(p3.habits[0].habitName, 'Smoking');
    assert.equal(p3.habits[0].consumption, '5 Nos/Day');
    assert.equal(p3.habits[1].habitName, 'Alcohol');
    assert.equal(p3.habits[1].habitPattern, 'occasional');
    assert.equal(p3.habits[1].consumption, '60 ml/Day');
    assert.deepEqual(p3.advice, ['drink plenty of fluids']);
    assert.equal(p3.followUp.shorthand, '5d');

    // Whisper tiny.en phonetic OBG variations inside Women Wellness
    const p4 = parseClinicalDictation(
      'Women wellness. Pregnant. Gravita 2. Parawan. Living 1. Abortion 0. Euterous palatable 20 weeks. Fiedelhard Rate Positive 144 BPM Fiedel Movements Positive.'
    );
    assert.equal(p4.womenWellness.gravidaValue, '2');
    assert.equal(p4.womenWellness.paraValue, '1');
    assert.equal(p4.womenWellness.uterusPalpableCorrespondingWeeks, '20');
    assert.equal(p4.womenWellness.fetalHeartRate, 'Positive');
    assert.equal(p4.womenWellness.fetalHeartRateValue, '144');
    assert.equal(p4.womenWellness.fetalMovements, 'Positive');

    // Whisper tiny.en BP + Pulse homophones ("Blog Pressure 122/78. Paul 74.") ONLY inside explicit Vitals clause
    // + unpunctuated back-to-back allergies ("Allergies Penicillin Aspirin")
    const p5 = parseClinicalDictation('Vitals. Blog Pressure 122/78. Paul 74. Allergies Penicillin Aspirin.');
    assert.equal(p5.vitals.bp, '122/78');
    assert.equal(p5.vitals.pulse, '74');
    assert.deepEqual(p5.allergies, ['Penicillin', 'Aspirin']);

    // Freeform "Paul 74" outside explicit Vitals clause must NOT invent pulse
    const p5Free = parseClinicalDictation('Patient named Paul 74 visited today.');
    assert.equal(p5Free.vitals.pulse, undefined);

    // Comma-separated cycles/days & FHR status/BPM + plural "Referred to doctors"
    const p6 = parseClinicalDictation(
      'Women wellness: pregnant, cycles regular, 28 days, fetal heart rate positive, 144 bpm. ' +
      'Referred to doctors: Dr. Meera Nair and Dr. Suresh Kumar.'
    );
    assert.equal(p6.womenWellness.cycles, 'Regular');
    assert.equal(p6.womenWellness.days, '28');
    assert.equal(p6.womenWellness.fetalHeartRate, 'Positive');
    assert.equal(p6.womenWellness.fetalHeartRateValue, '144');
    assert.deepEqual(p6.referredToDoctor, ['Dr. Meera Nair', 'Dr. Suresh Kumar']);
  });

  it('parses Whisper comma/period/dash-separated vitals, implicit vitals, and comma-split sections accurately', () => {
    // Exact user-reported failure: "pulse , 72" + Whisper pause commas across all vitals
    const commaVitals =
      'Vitals, blood pressure, 128/82, pulse , 72, temperature , 98.6, SpO2, 98%, ' +
      'respiratory, 18, height , 172 cm, weight , 74 kg, GRBS , 148, pain score , 4 out of 10.';
    const p1 = parseClinicalDictation(commaVitals);
    assert.equal(p1.vitals.bp, '128/82');
    assert.equal(p1.vitals.pulse, '72');
    assert.equal(p1.vitals.temperature, '98.6');
    assert.equal(p1.vitals.spO2, '98');
    assert.equal(p1.vitals.respiratory, '18');
    assert.equal(p1.vitals.height, '172');
    assert.equal(p1.vitals.weight, '74');
    assert.equal(p1.vitals.bmi, '25');
    assert.equal(p1.vitals.grbs, '148');
    assert.equal(p1.vitals.painScore, '4');

    // Period/dash separators, spoken single numbers after commas, and comma-separated BP
    const p2 = parseClinicalDictation(
      'B.P., one twenty, eighty. Pulse. eighty. Temp - 99.4. Respiratory rate, eighteen. Pain score, four.'
    );
    assert.equal(p2.vitals.bp, '120/80');
    assert.equal(p2.vitals.pulse, '80');
    assert.equal(p2.vitals.temperature, '99.4');
    assert.equal(p2.vitals.respiratory, '18');
    assert.equal(p2.vitals.painScore, '4');

    // Implicit vitals without saying "Vitals" + comma-split complaints, history, wellness, exam, habits, meds & follow-up
    const commaFull =
      'Allergies, none. Pulse , 72. Blood pressure, 130/84. Temperature, 100.4. SpO2, 97. ' +
      'Complaints, fever, mild, 3 days, severe, dry cough, 5 days. ' +
      'Past history, diabetes, 5 years, hypertension, 3 years. ' +
      'Family history, diabetes, father, hypertension, mother. ' +
      'General wellness, exercise, brisk walking 30 minutes, diet, low salt diet, sleep, 7 hours. ' +
      'Habits, smoking, regular, current, 5 nos per day, alcohol, occasional, previous, 60 ml per day. ' +
      'Systemic examination, CVS, S1 S2 normal, RS, bilateral air entry clear, abdomen, soft, non-tender, CNS, conscious oriented, pupils right, 3 mm, pupils left, 3 mm. ' +
      'Diagnosis, viral fever. ' +
      'Medications, Tablet, Dolo, 650 mg, 1, 0, 1, after food, 5 days. Tablet, Azithromycin, 500 mg, once daily, after food, 3 days. ' +
      'Follow up, after, 5 days.';
    const p3 = parseClinicalDictation(commaFull);
    assert.deepEqual(p3.allergies, []);
    assert.equal(p3.vitals.pulse, '72');
    assert.equal(p3.vitals.bp, '130/84');
    assert.equal(p3.vitals.temperature, '100.4');
    assert.equal(p3.vitals.spO2, '97');

    assert.equal(p3.complaints.length, 2);
    assert.equal(p3.complaints[0].name, 'Fever');
    assert.equal(p3.complaints[0].severity, 'Mild');
    assert.equal(p3.complaints[0].duration, '3 days');
    assert.equal(p3.complaints[1].name, 'Dry Cough');
    assert.equal(p3.complaints[1].severity, 'Severe');
    assert.equal(p3.complaints[1].duration, '5 days');

    assert.equal(p3.clinicalHistory.length, 2);
    assert.equal(p3.clinicalHistory[0].diseaseName, 'Diabetes');
    assert.equal(p3.clinicalHistory[0].years, 5);
    assert.equal(p3.clinicalHistory[1].diseaseName, 'Hypertension');
    assert.equal(p3.clinicalHistory[1].years, 3);

    assert.equal(p3.familyHistory.length, 2);
    assert.equal(p3.familyHistory[0].relationship, 'Father');
    assert.equal(p3.familyHistory[1].relationship, 'Mother');

    assert.equal(p3.generalWellness.addSomeExercise, 'brisk walking 30 minutes');
    assert.equal(p3.generalWellness.dietPlan, 'low salt diet');
    assert.equal(p3.generalWellness.sleepDuration, '7');

    assert.equal(p3.habits.length, 2);
    assert.equal(p3.habits[0].habitName, 'Smoking');
    assert.equal(p3.habits[0].habitPattern, 'regular');
    assert.equal(p3.habits[0].habitHistory, 'current');
    assert.equal(p3.habits[0].consumption, '5 Nos/Day');
    assert.equal(p3.habits[1].habitName, 'Alcohol');
    assert.equal(p3.habits[1].consumption, '60 ml/Day');

    assert.equal(p3.systemicExamination.cardiovascular[0], 'S1 S2 normal');
    assert.equal(p3.systemicExamination.respiratory[0], 'bilateral air entry clear');
    assert.equal(p3.systemicExamination.abdomen[0], 'soft, non-tender');
    assert.equal(p3.systemicExamination.cns[0], 'conscious oriented');
    assert.equal(p3.systemicExamination.pupilsRightSize, '3');
    assert.equal(p3.systemicExamination.pupilsLeftSize, '3');

    assert.equal(p3.medications.length, 2);
    assert.equal(p3.medications[0].medicineType, 'Tablet');
    assert.equal(p3.medications[0].spokenName, 'Dolo 650 mg');
    assert.equal(p3.medications[0].dose, '1-0-1');
    assert.equal(p3.medications[0].when, 'After food');
    assert.equal(p3.medications[0].duration, '5 days');
    assert.equal(p3.medications[1].medicineType, 'Tablet');
    assert.equal(p3.medications[1].spokenName, 'Azithromycin 500 mg');
    assert.equal(p3.medications[1].dose, '1-0-0');
    assert.equal(p3.medications[1].duration, '3 days');

    assert.equal(p3.followUp.shorthand, '5d');

    // Negative safety guards: clinical phrases must NOT falsely populate vitals
    const safeCheck = parseClinicalDictation(
      'Complaints: chest pain, 3 days. Past history: high blood pressure for 5 years. General examination: vitals stable, afebrile.'
    );
    assert.equal(safeCheck.vitals.painScore, undefined, 'Duration "chest pain, 3 days" must NOT invent painScore');
    assert.equal(safeCheck.vitals.bp, undefined, '"high blood pressure for 5 years" must NOT invent BP');
    assert.equal(safeCheck.complaints[0].name, 'Chest Pain');
    assert.equal(safeCheck.complaints[0].duration, '3 days');
    assert.equal(safeCheck.clinicalHistory[0].diseaseName, 'High Blood Pressure');
    assert.equal(safeCheck.clinicalHistory[0].years, 5);
  });

  it('handles empty or garbage input safely without crashing', () => {
    const empty = parseClinicalDictation('');
    assert.deepEqual(empty.medications, []);
    assert.deepEqual(empty.investigations, []);
    assert.deepEqual(empty.vitals, {});
  });
});
