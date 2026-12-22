import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { extractClinicalEntities } from '../../shared/clinicalExtractor.js';
import { parseClinicalDictation } from '../../shared/clinicalParser.js';
import { alignWordPieceAndSentencePieceTokens } from '../../extension/src/wasm/nerEngine.js';
import { deduplicateSplitOverlap } from '../../shared/sttQualityGuard.js';

describe('Gate 2 Empirical Challenger Regression Tests (Safety & Boundary Bugs)', () => {
  it('excludes negated family history with intervening modifier ("No significant family history of ...") from FAMILY and familyHistory', () => {
    const input = 'No significant family history of diabetes mellitus or hypertension.';
    const extracted = extractClinicalEntities(input);
    const dm = extracted.entities.find((e) => e.canonical === 'diabetes mellitus');
    const htn = extracted.entities.find((e) => e.canonical === 'hypertension');

    assert.equal(dm?.assertion, 'NEGATED', 'Negated family history must be marked NEGATED even with "significant"');
    assert.equal(htn?.assertion, 'NEGATED', 'Negated family history must be marked NEGATED even with "significant"');

    const parsed = parseClinicalDictation(input);
    assert.equal(parsed.diagnoses.length, 0);
    assert.equal(parsed.familyHistory.length, 0, 'Negated family history must not populate familyHistory');
  });

  it('marks trailing post-entity ", cannot rule out" as UNCERTAIN instead of AFFIRMED', () => {
    const input = 'Patient diagnosed with pulmonary embolism, cannot rule out.';
    const extracted = extractClinicalEntities(input);
    const pe = extracted.entities.find((e) => e.canonical === 'pulmonary embolism');

    assert.equal(pe?.assertion, 'UNCERTAIN', 'Trailing "cannot rule out" must set assertion=UNCERTAIN');

    const parsed = parseClinicalDictation(input);
    const peDiag = parsed.diagnoses.find((d) => /pulmonary embolism/i.test(d.spokenName));
    assert.equal(peDiag?.type, 'Provisional');
    assert.equal(peDiag?.uncertain, true);
  });

  it('excludes negated items in subsequent sentences from familyHistory and clinicalHistory', () => {
    const famParsed = parseClinicalDictation('Family history of diabetes mellitus. No hypertension.');
    assert.equal(
      famParsed.familyHistory.some((f) => /hypertension/i.test(f.diseaseName)),
      false,
      'Negated "No hypertension" must not leak into familyHistory'
    );

    const histParsed = parseClinicalDictation('Past history of diabetes mellitus for 5 years. No hypertension.');
    assert.equal(
      histParsed.clinicalHistory.some((h) => /hypertension/i.test(h.diseaseName)),
      false,
      'Negated "No hypertension" must not leak into clinicalHistory'
    );
  });

  it('alignWordPieceAndSentencePieceTokens preserves entities around [UNK] Unicode punctuation and >28-char whitespace', () => {
    const curlyText = 'Patient has “fever” today.';
    const curlySpans = alignWordPieceAndSentencePieceTokens(
      curlyText,
      ['[CLS]', 'Patient', 'has', '[UNK]', 'fever', '[UNK]', 'today', '.', '[SEP]'],
      ['O', 'O', 'O', 'O', 'B-PROBLEM', 'O', 'O', 'O', 'O']
    );
    assert.equal(curlySpans.length, 1);
    assert.equal(curlySpans[0].text, 'fever');
    assert.equal(curlyText.slice(curlySpans[0].start, curlySpans[0].end), 'fever');

    const dashText = 'pain—fever';
    const dashSpans = alignWordPieceAndSentencePieceTokens(
      dashText,
      ['[CLS]', 'pain', '[UNK]', 'fever', '[SEP]'],
      ['O', 'B-PROBLEM', 'O', 'B-PROBLEM', 'O']
    );
    assert.deepEqual(
      dashSpans.map((s) => s.text),
      ['pain', 'fever']
    );

    const multiLineText = 'Fever' + '\n'.repeat(35) + 'cough.';
    const multiLineSpans = alignWordPieceAndSentencePieceTokens(
      multiLineText,
      ['[CLS]', 'Fever', 'cough', '.', '[SEP]'],
      ['O', 'B-PROBLEM', 'B-PROBLEM', 'O', 'O']
    );
    assert.deepEqual(
      multiLineSpans.map((s) => s.text),
      ['Fever', 'cough']
    );
  });

  it('deduplicateSplitOverlap handles Unicode em-dash boundaries across split segments', () => {
    assert.equal(
      deduplicateSplitOverlap('Patient has pleural effusion', 'Pleural effusion—minimal on left.'),
      'minimal on left.'
    );
    assert.equal(
      deduplicateSplitOverlap('Patient has "pleural effusion"', '"Pleural effusion"—minimal on left.'),
      'minimal on left.'
    );
  });
});
