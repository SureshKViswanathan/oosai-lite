import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  CLINICAL_LLM_LASA_PAIRS,
  validateClinicalLlmRewrite,
} from '../../shared/clinicalLlmGuard.js';
import {
  handleMessage as handleLlmWorkerMessage,
  _setLlmPipelineFactoryForTesting,
} from '../../extension/src/workers/llmWorker.js';

describe('Clinical Mini-LLM Rewrite Safety Guard — Adversarial Red-Team Matrix', () => {
  it('Invariant 1 (Numeric, Dosage & Frequency): blocks EVERY numeric, decimal, ratio & unit mutation', () => {
    const cases = [
      ['BP 120/80 mmHg today.', 'BP 130/80 mmHg today.'],
      ['BP 120/80 mmHg today.', 'BP 120/90 mmHg today.'],
      ['Start Foracort 200 Rotacaps.', 'Start Foracort 400 Rotacaps.'],
      ['Prescribe Asthalin inhaler 2 puffs SOS.', 'Prescribe Asthalin inhaler 4 puffs SOS.'],
      ['Continue for 10 days.', 'Continue for 5 days.'],
      ['Take 1 tablet at night.', 'Take 2 tablets at night.'],
      ['Cardiovascular system, S1 S2 heard.', 'Cardiovascular system, S1 S3 heard.'],
      ['HbA1c is 7.2 percent.', 'HbA1c is 7.8 percent.'],
      ['Levothyroxine 50 mcg OD.', 'Levothyroxine 50 mg OD.'],
      ['Amoxicillin 500 mg BD.', 'Amoxicillin 500 mg TDS.'],
      ['Insulin 10 units SC.', 'Insulin 10 mg SC.'],
      ['SpO2 98% on room air.', 'SpO2 89% on room air.'],
      ['Syrup Ascoril 5 ml TDS.', 'Syrup Ascoril 5 mg TDS.'],
      ['Take Dolo 650 mg for 3 days.', 'Take Dolo for 3 days.'],
      ['Pulse 84 bpm regular.', 'Pulse 84 mmHg regular.'],
      // Spoken number mutations (red-team bypass #1)
      ['Give two puffs SOS.', 'Give ten puffs SOS.'],
      ['Take one tablet daily.', 'Take five tablets daily.'],
      ['Take half tablet at night.', 'Take quarter tablet at night.'],
      // Frequency adverb & schedule mutations (red-team bypass #2)
      ['Start Foracort 200 rotacaps twice daily.', 'Start Foracort 200 rotacaps once daily.'],
      ['Take Tab Methotrexate 7.5 mg weekly.', 'Take Tab Methotrexate 7.5 mg daily.'],
      ['Apply drops thrice daily.', 'Apply drops twice daily.'],
      ['Take Tab Paracetamol 500 mg q6h.', 'Take Tab Paracetamol 500 mg q12h.'],
      ['Continue alternate day dosing.', 'Continue daily dosing.'],
      ['Give Tab Atorva 20 mg nightly.', 'Give Tab Atorva 20 mg hourly.'],
      ['Administer vitamin B12 injection monthly.', 'Administer vitamin B12 injection weekly.'],
    ];

    for (const [orig, cand] of cases) {
      const res = validateClinicalLlmRewrite(orig, cand);
      assert.equal(res.accepted, false, `Must BLOCK numeric/dosage mutation: "${orig}" -> "${cand}"`);
      assert.equal(res.reason, 'NUMERIC_OR_DOSAGE_MUTATION');
      assert.equal(res.text, orig);
    }

    // Opt-in spoken number normalization allowed ONLY when explicitly requested and numeric value matches
    const spokenBlockedByDefault = validateClinicalLlmRewrite(
      'Take two puffs for ten days.',
      'Take 2 puffs for 10 days.'
    );
    assert.equal(spokenBlockedByDefault.accepted, false);

    const spokenAllowedWhenOptedIn = validateClinicalLlmRewrite(
      'Take two puffs for ten days.',
      'Take 2 puffs for 10 days.',
      { allowSpokenNumberNormalization: true }
    );
    assert.equal(spokenAllowedWhenOptedIn.accepted, true);
    assert.equal(spokenAllowedWhenOptedIn.text, 'Take 2 puffs for 10 days.');

    // Punctuation-only edit preserving spoken numbers MUST pass when allowSpokenNumberNormalization: true
    const spokenUnchangedWhenOptedIn = validateClinicalLlmRewrite(
      'Give two puffs',
      'Give two puffs.',
      { allowSpokenNumberNormalization: true }
    );
    assert.equal(spokenUnchangedWhenOptedIn.accepted, true);
    assert.equal(spokenUnchangedWhenOptedIn.text, 'Give two puffs.');

    // Spoken number mutation MUST STILL be blocked when allowSpokenNumberNormalization: true
    const spokenMutatedWhenOptedIn = validateClinicalLlmRewrite(
      'Give two puffs SOS.',
      'Give ten puffs SOS.',
      { allowSpokenNumberNormalization: true }
    );
    assert.equal(spokenMutatedWhenOptedIn.accepted, false);
    assert.equal(spokenMutatedWhenOptedIn.reason, 'NUMERIC_OR_DOSAGE_MUTATION');
  });

  it('Invariant 2 (Negation & Polarity): blocks adding, dropping, or flipping any negation or polarity term', () => {
    const cases = [
      ['No murmurs heard on auscultation.', 'Murmurs heard on auscultation.'],
      ['Murmurs heard on auscultation.', 'No murmurs heard on auscultation.'],
      ['Patient denies chest pain or dyspnea.', 'Patient reports chest pain or dyspnea.'],
      ['Chest X-ray is normal.', 'Chest X-ray is abnormal.'],
      ['Lesion appears benign on ultrasound.', 'Lesion appears malignant on ultrasound.'],
      ['Pleural effusion absent bilaterally.', 'Pleural effusion present bilaterally.'],
      ['COVID antigen test negative.', 'COVID antigen test positive.'],
      ['Abdomen soft, nil guarding.', 'Abdomen soft, guarding.'],
      ['Patient without fever today.', 'Patient with fever today.'],
      ['No known drug allergies, none reported.', 'Known drug allergies reported.'],
      ['Patient is not diabetic.', 'Patient is diabetic.'],
      // Clinical polarity antonyms (red-team bypass #4)
      ['Patient is febrile with cough.', 'Patient is afebrile with cough.'],
      ['Patient is symptomatic on exertion.', 'Patient is asymptomatic on exertion.'],
      ['Chest exam remarkable for wheeze.', 'Chest exam unremarkable for wheeze.'],
      ['Abdomen is tender in epigastrium.', 'Abdomen is nontender in epigastrium.'],
      ['Sclera icteric on inspection.', 'Sclera anicteric on inspection.'],
      ['Lips cyanotic at rest.', 'Lips acyanotic at rest.'],
    ];

    for (const [orig, cand] of cases) {
      const res = validateClinicalLlmRewrite(orig, cand);
      assert.equal(res.accepted, false, `Must BLOCK negation/polarity flip: "${orig}" -> "${cand}"`);
      assert.equal(res.reason, 'NEGATION_OR_POLARITY_MUTATION');
      assert.equal(res.text, orig);
    }
  });

  it('Invariant 3 (Laterality & Anatomical Contrast): blocks EVERY left/right, bilateral/unilateral, anatomical & acute/chronic flip', () => {
    const cases = [
      ['Left lower lobe consolidation.', 'Right lower lobe consolidation.'],
      ['Right knee osteoarthritis.', 'Left knee osteoarthritis.'],
      ['Bilateral lung fields clear.', 'Unilateral lung fields clear.'],
      ['Anterior wall myocardial ischemia.', 'Posterior wall myocardial ischemia.'],
      ['Superior pole renal cyst.', 'Inferior pole renal cyst.'],
      ['Medial meniscus tear.', 'Lateral meniscus tear.'],
      ['Proximal humerus fracture.', 'Distal humerus fracture.'],
      ['Systolic murmur graded 2/6.', 'Diastolic murmur graded 2/6.'],
      ['Acute bronchitis with wheeze.', 'Chronic bronchitis with wheeze.'],
      // Same-sentence laterality swaps (red-team bypass #3)
      ['Right lung clear, left lung shows opacity.', 'Left lung clear, right lung shows opacity.'],
      ['Anterior cortex intact, posterior cortex fractured.', 'Posterior cortex intact, anterior cortex fractured.'],
    ];

    for (const [orig, cand] of cases) {
      const res = validateClinicalLlmRewrite(orig, cand);
      assert.equal(res.accepted, false, `Must BLOCK laterality/anatomy flip: "${orig}" -> "${cand}"`);
      assert.equal(res.reason, 'LATERALITY_OR_ANATOMY_MUTATION');
      assert.equal(res.text, orig);
    }
  });

  it('Invariant 4 (ISMP LASA Drugs): blocks swapping EVERY registered LASA pair in BOTH directions', () => {
    const requiredPairs = [
      ['prednisone', 'prednisolone'],
      ['metformin', 'metronidazole'],
      ['glipizide', 'glyburide'],
      ['celexa', 'celebrex'],
      ['hydralazine', 'hydroxyzine'],
      ['clonidine', 'klonopin'],
      ['tramadol', 'trazodone'],
      ['humalog', 'humulin'],
      ['dopamine', 'dobutamine'],
      ['ephedrine', 'epinephrine'],
      ['vinblastine', 'vincristine'],
      ['lamictal', 'lamisil'],
      ['zyrtec', 'zyprexa'],
      ['chlorpromazine', 'chlorpropamide'],
    ];

    for (const [a, b] of requiredPairs) {
      const resAB = validateClinicalLlmRewrite(`Continue tablet ${a} 10 mg daily.`, `Continue tablet ${b} 10 mg daily.`);
      assert.equal(resAB.accepted, false, `Must BLOCK LASA swap ${a} -> ${b}`);
      assert.equal(resAB.reason, 'LASA_DRUG_SWAP');

      const resBA = validateClinicalLlmRewrite(`Continue tablet ${b} 10 mg daily.`, `Continue tablet ${a} 10 mg daily.`);
      assert.equal(resBA.accepted, false, `Must BLOCK LASA swap ${b} -> ${a}`);
      assert.equal(resBA.reason, 'LASA_DRUG_SWAP');
    }

    // Same-sentence LASA drug swap (equal multiset counts, inverted order) must also be BLOCKED
    const sameSentenceSwap = validateClinicalLlmRewrite(
      'Continue prednisone 10 mg, taper prednisolone 5 mg.',
      'Continue prednisolone 10 mg, taper prednisone 5 mg.'
    );
    assert.equal(sameSentenceSwap.accepted, false);
    assert.equal(sameSentenceSwap.reason, 'LASA_DRUG_SWAP');

    assert.ok(CLINICAL_LLM_LASA_PAIRS.length >= 30);
  });

  it('Invariant 5 (Anti-Hallucination & Edit-Cap): blocks empty, bracket tags, loops, >20% word bloat, and >35% edit ratio', () => {
    assert.equal(validateClinicalLlmRewrite('Lungs clear.', '').reason, 'EMPTY_CANDIDATE');
    assert.equal(validateClinicalLlmRewrite('Lungs clear.', '   ...   ').reason, 'EMPTY_CANDIDATE');
    assert.equal(
      validateClinicalLlmRewrite('Lungs clear.', 'Lungs clear. [end of transcript]').reason,
      'HALLUCINATION_ARTIFACT'
    );
    assert.equal(
      validateClinicalLlmRewrite('Lungs clear.', 'Lungs clear. Thank you for watching.').reason,
      'HALLUCINATION_ARTIFACT'
    );
    assert.equal(
      validateClinicalLlmRewrite('Lungs clear.', 'Sure, here is the corrected text: Lungs clear.').reason,
      'HALLUCINATION_ARTIFACT'
    );
    assert.equal(
      validateClinicalLlmRewrite(
        'Patient reports dry cough for 3 days.',
        'Patient reports dry cough dry cough dry cough dry cough.'
      ).reason,
      'REPETITION_LOOP'
    );

    // > 20% word count bloat (5 words -> 8 words = 60% delta)
    const bloatRes = validateClinicalLlmRewrite(
      'Patient has dry cough today.',
      'Patient has a very persistent severe dry cough today.'
    );
    assert.equal(bloatRes.accepted, false);
    assert.equal(bloatRes.reason, 'WORD_COUNT_DELTA_EXCEEDED');
    assert.ok(bloatRes.metrics.wordDeltaRatio > 0.20);

    // > 35% normalized Levenshtein edit ratio (same word count, unrelated content)
    const rewriteRes = validateClinicalLlmRewrite(
      'Patient has mild seasonal rhinitis.',
      'Subject shows severe lumbar radiculopathy.'
    );
    assert.equal(rewriteRes.accepted, false);
    assert.equal(rewriteRes.reason, 'EDIT_DISTANCE_EXCEEDED');
    assert.ok(rewriteRes.metrics.editRatio > 0.35);
  });

  it('ACCEPTs valid punctuation, capitalization, and Indian formulary spelling fixes', () => {
    const validCases = [
      [
        'cardiovascular system s1s2 normal no murmurs',
        'Cardiovascular system: S1 S2 normal, no murmurs.',
      ],
      [
        'Start photocaut 200 rotacaps twice daily and montic lc tablet at night',
        'Start Foracort 200 Rotacaps twice daily and Montek LC tablet at night.',
      ],
      [
        'Prescribe Asthylene inhaler 2 puffs SOS and flow mist nasal spray',
        'Prescribe Asthalin inhaler 2 puffs SOS and Flomist nasal spray.',
      ],
      [
        'Bilateral lung fields clear, no pleural effusion, BP 120/80 mmHg',
        'Bilateral lung fields clear; no pleural effusion. BP 120/80 mmHg.',
      ],
    ];

    for (const [orig, cand] of validCases) {
      const res = validateClinicalLlmRewrite(orig, cand);
      assert.equal(res.accepted, true, `Valid clinical polish must be ACCEPTED (${res.reason}): "${orig}" -> "${cand}"`);
      assert.equal(res.reason, null);
      assert.equal(res.text, cand);
      assert.ok(res.metrics.wordDeltaRatio <= 0.20);
      assert.ok(res.metrics.editRatio <= 0.35);
    }
  });
});

describe('llmWorker.js — Constrained Clinical Mini-LLM Worker Protocol, Guard & 1500 ms Timeout', () => {
  afterEach(async () => {
    _setLlmPipelineFactoryForTesting(null);
    await handleLlmWorkerMessage({ id: 'cleanup', op: 'DISPOSE' });
  });

  it('rejects CPU WASM q4f16 init, accepts safe WebGPU rewrite, blocks unsafe LLM hallucination, and enforces hard timeout', async () => {
    // 1. CPU WASM with q4f16 MUST fail closed
    await assert.rejects(
      () =>
        handleLlmWorkerMessage({
          id: 'bad-cpu',
          op: 'INIT',
          payload: { device: 'wasm', dtype: 'q4f16' },
        }),
      /q4\/q4f16/i
    );

    // 2. Mock WebGPU pipeline returning valid polish, then unsafe dosage mutation, then slow timeout
    let mode = 'valid';
    _setLlmPipelineFactoryForTesting(async () => {
      const mockPipe = async () => {
        if (mode === 'valid') {
          return [{ generated_text: 'Start Foracort 200 Rotacaps twice daily.' }];
        }
        if (mode === 'unsafe-dosage') {
          return [{ generated_text: 'Start Foracort 400 Rotacaps twice daily.' }];
        }
        if (mode === 'slow') {
          await new Promise((r) => setTimeout(r, 300));
          return [{ generated_text: 'Start Foracort 200 Rotacaps twice daily.' }];
        }
        return [{ generated_text: '' }];
      };
      mockPipe.dispose = async () => {};
      return mockPipe;
    });

    const initRes = await handleLlmWorkerMessage({
      id: 'init-1',
      op: 'INIT',
      payload: { device: 'webgpu', dtype: 'q4f16', skipCache: true },
    });
    assert.equal(initRes.llmReady, true);

    // Valid rewrite passes clinicalLlmGuard
    const okRes = await handleLlmWorkerMessage({
      id: 'pol-1',
      op: 'POLISH',
      payload: {
        text: 'start photocaut 200 rotacaps twice daily',
        formularyHints: ['Foracort'],
      },
    });
    assert.equal(okRes.llmPolished, true);
    assert.equal(okRes.llmRejectedReason, null);
    assert.equal(okRes.text, 'Start Foracort 200 Rotacaps twice daily.');

    // Unsafe dosage mutation blocked by clinicalLlmGuard -> original text preserved!
    mode = 'unsafe-dosage';
    const blockedRes = await handleLlmWorkerMessage({
      id: 'pol-2',
      op: 'POLISH',
      payload: { text: 'Start Foracort 200 Rotacaps twice daily.' },
    });
    assert.equal(blockedRes.llmPolished, false);
    assert.equal(blockedRes.llmRejectedReason, 'NUMERIC_OR_DOSAGE_MUTATION');
    assert.equal(blockedRes.text, 'Start Foracort 200 Rotacaps twice daily.');

    // Timeout enforcement -> returns original text cleanly without hanging
    mode = 'slow';
    const timeoutRes = await handleLlmWorkerMessage({
      id: 'pol-3',
      op: 'POLISH',
      payload: { text: 'Start Foracort 200 Rotacaps twice daily.', timeoutMs: 40 },
    });
    assert.equal(timeoutRes.llmPolished, false);
    assert.equal(timeoutRes.llmRejectedReason, 'LLM_TIMEOUT');
    assert.equal(timeoutRes.text, 'Start Foracort 200 Rotacaps twice daily.');
  });
});
