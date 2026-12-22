import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildTerminologyIndex,
  runTerminologyEngine,
  isLasaProtected,
  violatesNegationGuard,
} from '../../shared/terminologyEngine.js';
import {
  buildClinicalGazetteer,
  scanClinicalGazetteer,
} from '../../shared/clinicalGazetteer.js';
import {
  alignWordPieceAndSentencePieceTokens,
  sanitizeNerLabel,
} from '../../extension/src/wasm/nerEngine.js';
import { extractClinicalEntities } from '../../shared/clinicalExtractor.js';
import {
  quantizeFloat32ToInt8,
  cosineSimInt8,
  linkLowConfidenceEntities,
} from '../../shared/semanticTermLinker.js';
import { parseClinicalDictation } from '../../shared/clinicalParser.js';

describe('Clinical Extraction, Terminology Engine, Gazetteer, NER & Hybrid Smart Fill', () => {
  it('terminologyEngine performs split-token compound rescue, protects common phrases, fixes fused SpO2, and enforces LASA + negation safety', () => {
    const bundle = {
      version: 1,
      config: { mode: 'LOCAL_PACKS', autoApplyThreshold: 0.92, suggestThreshold: 0.78 },
      packs: [
        { packKey: 'general-medicine', displayName: 'General Medicine', enabled: 1, promptTerms: [] },
        { packKey: 'radiology', displayName: 'Radiology', enabled: 1, promptTerms: [] },
        { packKey: 'indian-pharma', displayName: 'Indian Pharma', enabled: 1, promptTerms: [] },
      ],
      rules: [
        { packKey: 'general-medicine', ruleType: 'canonical', from: 'Metformin', to: 'Metformin' },
        { packKey: 'general-medicine', ruleType: 'canonical', from: 'Atorvastatin', to: 'Atorvastatin' },
        { packKey: 'radiology', ruleType: 'canonical', from: 'hydropneumothorax', to: 'hydropneumothorax' },
        { packKey: 'radiology', ruleType: 'canonical', from: 'bronchiectasis', to: 'bronchiectasis' },
        { packKey: 'general-medicine', ruleType: 'canonical', from: 'hypertension', to: 'hypertension' },
        { packKey: 'general-medicine', ruleType: 'canonical', from: 'hypotension', to: 'hypotension' },
        // Deliberate unsafe exact rule trying to flip a LASA pair
        { packKey: 'general-medicine', ruleType: 'exact', from: 'hypertension', to: 'hypotension' },
        // Deliberate unsafe exact rule trying to drop negation
        { packKey: 'general-medicine', ruleType: 'exact', from: 'no fever', to: 'fever' },
      ],
      lasaBlocklist: [],
    };

    const index = buildTerminologyIndex(bundle, {
      primaryPack: 'radiology',
      activePackKeys: ['radiology', 'general-medicine', 'indian-pharma'],
    });

    // 1. Split-token compound rescue (Stage 1 & Stage 2 fuzzy compound)
    const r1 = runTerminologyEngine(
      'Continue metform in 500 mg and a torvostat in 20 mg; chest shows hydro pneumothorax and bronchi ectasis.',
      index
    );
    assert.match(r1.text, /\bMetformin\b/);
    assert.match(r1.text, /\bAtorvastatin\b/);
    assert.match(r1.text, /\bhydropneumothorax\b/);
    assert.match(r1.text, /\bbronchiectasis\b/);

    // 2. Non-mutation of common two-word phrases ("no body", "a cute")
    const r2 = runTerminologyEngine('There is no body ache and a cute little scar.', index);
    assert.equal(r2.text, 'There is no body ache and a cute little scar.');

    // 3. Fused SpO2 digit fix
    const r3 = runTerminologyEngine('Vitals: SPO 298 on room air, improved to SPO 2100 on oxygen.', index);
    assert.match(r3.text, /\bSpO2 98\b/);
    assert.match(r3.text, /\bSpO2 100\b/);

    // 4. LASA + negation safety
    const r4 = runTerminologyEngine('Patient has hypertension and no fever.', index);
    assert.match(r4.text, /\bhypertension\b/, 'LASA pair must NEVER silently flip to hypotension');
    assert.match(r4.text, /\bno fever\b/, 'Negation guard must NEVER strip "no"');
    assert.ok(r4.lasaProtected.some((x) => x.from === 'hypertension' && x.to === 'hypotension'));
    assert.equal(isLasaProtected('metformin', 'metronidazole'), true);
    assert.equal(isLasaProtected('ileum', 'ilium'), true);
    assert.equal(violatesNegationGuard('no pleural effusion', 'pleural effusion'), true);
    assert.equal(violatesNegationGuard('pleural effusion', 'pleural effusion'), false);
  });

  it('clinicalGazetteer matches Indian OP brands, RadLex, LOINC, and OneHealth masters in < 1 ms', () => {
    const masterBundle = {
      prescriptions: [
        { name: 'Tab Pantocid DSR', code: 'OH-RX-101', moleculeNames: 'Pantoprazole + Domperidone' },
      ],
      investigations: [
        { name: 'Serum Ferritin (Ferritin)', code: 'OH-LAB-202', loincCode: '2276-4' },
      ],
      diagnoses: [
        { name: 'Acute Viral Nasopharyngitis', code: 'J00' },
      ],
    };
    const gaz = buildClinicalGazetteer({ masterBundle });
    const sample =
      'Patient prescribed Dolo 650, Pan 40, Augmentin 625, and Pantocid DSR. ' +
      'CXR shows pleural effusion at costophrenic angle without hydropneumothorax. ' +
      'Order CBC, HbA1c, Serum Ferritin, and Chest X-ray. Diagnosis: Acute Viral Nasopharyngitis.';

    // Warm JIT once, then measure scan latency
    scanClinicalGazetteer(sample, gaz);
    const t0 = performance.now();
    const hits = scanClinicalGazetteer(sample, gaz);
    const elapsedMs = performance.now() - t0;

    assert.ok(elapsedMs < 1.0, `Expected < 1 ms gazetteer scan, took ${elapsedMs.toFixed(3)} ms`);
    const canonicals = hits.map((h) => h.canonical);
    assert.ok(canonicals.includes('Dolo 650'));
    assert.ok(canonicals.includes('Pan 40'));
    assert.ok(canonicals.includes('Augmentin 625'));
    assert.ok(canonicals.includes('Tab Pantocid DSR'));
    assert.ok(canonicals.includes('pleural effusion'));
    assert.ok(canonicals.includes('costophrenic angle'));
    assert.ok(canonicals.includes('hydropneumothorax'));
    assert.ok(canonicals.includes('Complete Blood Count (CBC)'));
    assert.ok(canonicals.includes('Glycated Hemoglobin (HbA1c)'));
    assert.ok(canonicals.includes('Serum Ferritin (Ferritin)'));
    assert.ok(canonicals.includes('Acute Viral Nasopharyngitis'));
  });

  it('nerEngine aligns WordPiece (##), SentencePiece (▁), and [UNK] tokens accurately and sanitizes malformed labels', () => {
    // 1. WordPiece alignment with ## continuations + [UNK]
    const wpText = 'Start atorvastatin for caféuria.';
    const wpTokens = ['[CLS]', 'Start', 'at', '##or', '##va', '##stat', '##in', 'for', '[UNK]', '.', '[SEP]'];
    const wpLabels = ['O', 'O', 'B-Medication', 'I-Medication', 'I-Medication', 'I-Medication', 'I-Medication', 'O', 'B-Sign_symptom', 'O', 'O'];
    const wpScores = [1, 1, 0.96, 0.94, 0.95, 0.92, 0.93, 1, 0.80, 1, 1];
    const wpSpans = alignWordPieceAndSentencePieceTokens(wpText, wpTokens, wpLabels, wpScores);

    assert.equal(wpSpans.length, 2);
    assert.equal(wpSpans[0].text, 'atorvastatin');
    assert.equal(wpText.slice(wpSpans[0].start, wpSpans[0].end), 'atorvastatin');
    assert.equal(wpSpans[0].type, 'TREATMENT');
    assert.equal(wpSpans[1].text, 'caféuria');
    assert.equal(wpText.slice(wpSpans[1].start, wpSpans[1].end), 'caféuria');
    assert.equal(wpSpans[1].type, 'PROBLEM');

    // 2. SentencePiece alignment with ▁ prefix tokens
    const spText = 'Bilateral pleural effusion noted.';
    const spTokens = ['<s>', '▁Bi', 'lateral', '▁pleural', '▁eff', 'usion', '▁noted', '.', '</s>'];
    const spLabels = ['O', 'O', 'O', 'B-Disease_disorder', 'I-Disease_disorder', 'I-Disease_disorder', 'O', 'O', 'O'];
    const spSpans = alignWordPieceAndSentencePieceTokens(spText, spTokens, spLabels);
    assert.equal(spSpans.length, 1);
    assert.equal(spSpans[0].text, 'pleural effusion');
    assert.equal(spText.slice(spSpans[0].start, spSpans[0].end), 'pleural effusion');
    assert.equal(spSpans[0].type, 'PROBLEM');

    // 3. sanitizeNerLabel malformed label fixes
    const fix1 = sanitizeNerLabel('Non[biological](noisy');
    assert.equal(fix1.cleanLabel, 'B-Nonbiological_location');
    const fix2 = sanitizeNerLabel('Personal_[back](extra)');
    assert.equal(fix2.cleanLabel, 'B-Personal_background');
    const fix3 = sanitizeNerLabel('B_Medication(tag)');
    assert.equal(fix3.cleanLabel, 'B-Medication');
    assert.equal(fix3.type, 'TREATMENT');
    const fix4 = sanitizeNerLabel('I-Disease_disorder[junk]');
    assert.equal(fix4.cleanLabel, 'I-Disease_disorder');
    assert.equal(fix4.type, 'PROBLEM');
  });

  it('clinicalExtractor handles NegEx/ConText, pseudo-negation, family negation, allergy guard, attribute binding & radiology/OBG regex fusion', () => {
    const gaz = buildClinicalGazetteer({ extraTerms: ['diabetes', 'pneumonia'] });
    const note =
      'Severe bilateral pleural effusion measuring 12 mm at lung base, no significant change in cardiomegaly. ' +
      'No pneumothorax seen. Possible pulmonary embolism. History of tuberculosis. ' +
      'No family history of diabetes. Mother had hypertension. ' +
      'Patient is allergic to Penicillin. Prescribe Azithromycin 500 mg 1-0-1 for 5 days. ' +
      'PI-RADS 4 lesion, BI-RADS 3, L4-L5 disc bulge, G2P1L1A0. BP 130/84 mmHg, SpO2 97%.';

    const extracted = extractClinicalEntities(note, {
      gazetteer: gaz,
      neuralSpans: [
        { text: 'tuberculosis', start: note.indexOf('tuberculosis'), end: note.indexOf('tuberculosis') + 12, type: 'PROBLEM', score: 0.91 },
      ],
    });

    const findEnt = (needle) =>
      extracted.entities.find((e) => e.text.toLowerCase() === needle.toLowerCase());

    const effusion = findEnt('pleural effusion');
    assert.equal(effusion?.assertion, 'AFFIRMED');
    assert.equal(effusion?.attributes?.severity, 'severe');
    assert.equal(effusion?.attributes?.laterality, 'bilateral');
    assert.equal(effusion?.attributes?.measurement, '12 mm');

    // Pseudo-negation ("no significant change in cardiomegaly") MUST remain AFFIRMED
    assert.equal(findEnt('cardiomegaly')?.assertion, 'AFFIRMED');

    // Direct negation
    assert.equal(findEnt('pneumothorax')?.assertion, 'NEGATED');

    // Uncertainty
    assert.equal(findEnt('pulmonary embolism')?.assertion, 'UNCERTAIN');

    // Historical
    assert.equal(findEnt('tuberculosis')?.assertion, 'HISTORICAL');

    // "No family history of diabetes" -> NEGATED (with subject FAMILY)
    const famDiabetes = findEnt('diabetes');
    assert.equal(famDiabetes?.assertion, 'NEGATED');
    assert.equal(famDiabetes?.subject, 'FAMILY');

    // Positive family history ("Mother had hypertension") -> FAMILY
    const famHtn = findEnt('hypertension');
    assert.equal(famHtn?.assertion, 'FAMILY');
    assert.equal(famHtn?.subject, 'FAMILY');

    // Allergy Context Guard
    const pen = findEnt('Penicillin');
    assert.equal(pen?.attributes?.allergyContext, true);

    // Treatment attribute binding
    const azith = findEnt('Azithromycin');
    assert.equal(azith?.assertion, 'AFFIRMED');
    assert.equal(azith?.attributes?.strength, '500 mg');
    assert.equal(azith?.attributes?.dose, '1-0-1');
    assert.equal(azith?.attributes?.duration, '5 days');

    // Frequency binding on separate treatment
    const freqEx = extractClinicalEntities('Prescribe Tab Dolo 650 mg BD for 3 days.');
    const dolo = freqEx.entities.find((e) => e.canonical === 'Dolo 650');
    assert.equal(dolo?.attributes?.frequency, 'BD');
    assert.equal(dolo?.attributes?.strength, '650 mg');
    assert.equal(dolo?.attributes?.duration, '3 days');

    // Structured radiology / OBG regex fusion & vitals
    assert.equal(extracted.vitals.bp, '130/84');
    assert.equal(extracted.vitals.spo2, '97%');
    assert.equal(extracted.findings.find((f) => f.type === 'PI-RADS')?.value, '4');
    assert.equal(extracted.findings.find((f) => f.type === 'BI-RADS')?.value, '3');
    assert.equal(extracted.findings.find((f) => f.type === 'SPINAL_LEVEL')?.value, 'L4-L5');
    assert.equal(extracted.findings.find((f) => f.type === 'OBG_PARITY')?.value, 'G2P1L1A0');
  });

  it('semanticTermLinker quantizes Float32->Int8, computes accurate cosine similarity, and sets read-only linkedCode with LASA guard', async () => {
    const vQuery = new Float32Array([0.8, 0.2, -0.4, 0.1]);
    const vGood = new Float32Array([0.79, 0.21, -0.39, 0.1]);
    const vLasa = new Float32Array([0.8, 0.2, -0.4, 0.1]); // Identical vector, but LASA-blocked!

    const qGood = quantizeFloat32ToInt8(vGood);
    const qLasa = quantizeFloat32ToInt8(vLasa);
    assert.equal(qGood.dim, 4);

    const simGood = cosineSimInt8(vQuery, qGood.int8, 0, qGood.scale, qGood.dim);
    assert.ok(simGood > 0.99, `Expected >0.99 cosine sim, got ${simGood}`);

    const packedIndex = {
      dim: 4,
      vectors: new Int8Array([...qLasa.int8, ...qGood.int8]),
      scales: new Float32Array([qLasa.scale, qGood.scale]),
      items: [
        { code: 'RX-LASA', system: 'RxNorm', preferredName: 'Metronidazole', type: 'TREATMENT' },
        { code: 'RX-MET', system: 'RxNorm', preferredName: 'Metformin Hydrochloride', type: 'TREATMENT' },
      ],
    };

    const entities = [
      { text: 'metformin', canonical: 'metformin', type: 'TREATMENT', assertion: 'NEGATED', confidence: 0.62, linkedCode: null },
      { text: 'Dolo 650', canonical: 'Dolo 650', type: 'TREATMENT', assertion: 'AFFIRMED', confidence: 0.96, linkedCode: null },
    ];

    await linkLowConfidenceEntities(entities, async () => vQuery, packedIndex);

    // First entity: LASA candidate 'Metronidazole' MUST be skipped -> links to 'Metformin Hydrochloride' as strictly read-only
    assert.equal(entities[0].text, 'metformin', 'Never mutate entity text');
    assert.equal(entities[0].assertion, 'NEGATED', 'Never mutate NegEx assertion');
    assert.equal(entities[0].linkedCode?.code, 'RX-MET');
    assert.equal(entities[0].linkedCode?.readOnly, true);

    // Second entity: confidence 0.96 >= 0.85 -> skipped
    assert.equal(entities[1].linkedCode, null);
  });

  it('clinicalParser Hybrid Smart Fill excludes NEGATED/FAMILY from diagnoses, protects allergies from medications, and routes affirmed freeform findings', () => {
    const transcript =
      'Patient is allergic to Penicillin. ' +
      'No pneumonia. No family history of diabetes mellitus. ' +
      'Father had hypertension. ' +
      'Diagnosed with acute bronchitis. ' +
      'Start Azithromycin 500 mg once daily after food for 3 days. ' +
      'Suggest CBC and Chest X-ray.';

    const parsed = parseClinicalDictation(transcript);

    // Allergies captured cleanly, Penicillin NEVER enters medications!
    assert.ok(parsed.allergies.some((a) => /penicillin/i.test(a)), 'Penicillin should route to allergies');
    assert.equal(
      parsed.medications.some((m) => /penicillin/i.test(m.spokenName)),
      false,
      'Allergic drug Penicillin must NEVER appear in medications'
    );

    // NEGATED ("No pneumonia") and FAMILY ("Father had hypertension", "No family history of diabetes mellitus") excluded from diagnoses!
    const diagNames = parsed.diagnoses.map((d) => d.spokenName.toLowerCase());
    assert.equal(diagNames.some((d) => d.includes('pneumonia')), false, 'NEGATED finding must not enter diagnoses');
    assert.equal(diagNames.some((d) => d.includes('hypertension')), false, 'FAMILY finding must not enter diagnoses');
    assert.equal(diagNames.some((d) => d.includes('diabetes')), false, 'NEGATED family finding must not enter diagnoses');
    assert.ok(diagNames.some((d) => d.includes('bronchitis')), 'Affirmed freeform diagnosis should route to diagnoses');

    // Positive family history routed to familyHistory
    assert.ok(
      parsed.familyHistory.some((f) => /hypertension/i.test(f.diseaseName)),
      'Positive family history should route to familyHistory'
    );
    assert.equal(
      parsed.familyHistory.some((f) => /diabetes/i.test(f.diseaseName)),
      false,
      'Negated family history must not enter familyHistory'
    );

    // Affirmed freeform medication & investigations routed cleanly
    assert.ok(parsed.medications.some((m) => /azithromycin/i.test(m.spokenName)));
    const invNames = parsed.investigations.map((i) => i.spokenName.toLowerCase());
    assert.ok(invNames.some((n) => n.includes('cbc')));
    assert.ok(invNames.some((n) => n.includes('chest x-ray')));
  });
});
