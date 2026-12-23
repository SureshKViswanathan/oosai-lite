/**
 * Audit Blockers & Majors Comprehensive Regression Suite
 * Covers every defect verified during the /deep-challenge audit:
 *  - Blocker 1: Allergen prescribed as medication & active drug misclassified as allergy
 *  - Blocker 2: Negated, ruled-out, resolved, family & cross-clause leakage + PSEUDO_NEGATION_RE statefulness
 *  - Blocker 3: customCache undefined miss, variant-keyed completeModels, pinned eviction, ensureCachedFn fallback ladder
 *  - Blocker 4: Auto WebGPU selection on Chromium deviceMemoryGB=8 cap + low free storage quota downgrade
 *  - Blocker 5: start-lan auto profile policy, Options/saveUserPrefs clearing legacy whisperModel, sttModel WebGPU/budget guard
 *  - Major 6: Post-download budget check, OPFS per-part write amplification, SW/micEngine pinning, lite default & pro fallback
 *  - Major 7: Dictation panel close PHI leak guard, Layer 1 Gazetteer codes, progress flicker prevention
 *  - Major 8: micEngine host bundle isolation, Smart-Fill inline RESTART audio preservation & simultaneous STOP strip
 *  - Major 9 & 10: Ops scripts/nginx/env, auth model_profile/runtime_backend persistence, /admin pagination & v1.2.0 manifests
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { extractClinicalEntities } from '../../shared/clinicalExtractor.js';
import { parseClinicalDictation } from '../../shared/clinicalParser.js';
import { getFilesForVariant, selectProfileForHardware } from '../../shared/modelCatalog.js';
import { resolveTargetsForArgs } from '../../scripts/download-whisper-model.mjs';
import { buildPreconfiguredLanPackages } from '../../scripts/start-lan.mjs';
import {
  evictAllModels,
  createTransformersCustomCache,
  ensureModelCached,
  getBudgetStatus,
} from '../../extension/src/common/modelCacheManager.js';
import {
  initWasmStt,
  normalizeTransformersProgress,
} from '../../extension/src/wasm/sttEngine.js';
import {
  loadEffectiveConfig,
  resetPreconfiguredCacheForTesting,
  resolveEffectiveSttModel,
  saveUserPrefs,
} from '../../extension/src/common/policyConfig.js';
import { ExtensionMicEngine } from '../../extension/src/offscreen/micEngine.js';
import { RecordingState, VoiceCommand } from '../../shared/voiceCommands.js';
import { DictationOverlay } from '../../extension/src/content/overlayWidget.js';
import { createBackendServer } from '../../backend/src/server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function makeFakeOpfsRoot() {
  const dirs = new Map();
  const files = new Map();
  const stats = {
    createWritableCalls: new Map(), // key -> count
    closeCalls: new Map(), // key -> count
  };

  const makeDirHandle = (prefix) => ({
    kind: 'directory',
    async getDirectoryHandle(name, opts = {}) {
      const next = prefix ? `${prefix}/${name}` : name;
      if (!dirs.has(next)) {
        if (!opts.create) {
          const e = new Error(`NotFoundError: ${next}`);
          e.name = 'NotFoundError';
          throw e;
        }
        dirs.set(next, true);
      }
      return makeDirHandle(next);
    },
    async getFileHandle(name, opts = {}) {
      const key = prefix ? `${prefix}/${name}` : name;
      if (!files.has(key)) {
        if (!opts.create) {
          const e = new Error(`NotFoundError: ${key}`);
          e.name = 'NotFoundError';
          throw e;
        }
        files.set(key, new Uint8Array(0));
      }
      return {
        kind: 'file',
        async getFile() {
          const data = files.get(key) || new Uint8Array(0);
          return {
            size: data.byteLength,
            async text() {
              return Buffer.from(data).toString('utf8');
            },
            async arrayBuffer() {
              return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
            },
            slice(start = 0, end = data.byteLength) {
              const sub = data.subarray(Math.max(0, start), Math.min(data.byteLength, end));
              return {
                size: sub.byteLength,
                async arrayBuffer() {
                  return sub.buffer.slice(sub.byteOffset, sub.byteOffset + sub.byteLength);
                },
              };
            },
          };
        },
        async createWritable(wOpts = {}) {
          stats.createWritableCalls.set(key, (stats.createWritableCalls.get(key) || 0) + 1);
          let buf = wOpts.keepExistingData
            ? Buffer.from(files.get(key) || new Uint8Array(0))
            : Buffer.alloc(0);
          let cursor = 0;
          return {
            async seek(pos) {
              cursor = pos;
            },
            async write(chunk) {
              let data;
              if (chunk && typeof chunk === 'object' && chunk.type === 'write') {
                if (typeof chunk.position === 'number') cursor = chunk.position;
                data = Buffer.isBuffer(chunk.data)
                  ? chunk.data
                  : typeof chunk.data === 'string'
                    ? Buffer.from(chunk.data, 'utf8')
                    : Buffer.from(chunk.data);
              } else {
                data = Buffer.isBuffer(chunk)
                  ? chunk
                  : typeof chunk === 'string'
                    ? Buffer.from(chunk, 'utf8')
                    : Buffer.from(chunk);
              }
              const needed = cursor + data.length;
              if (needed > buf.length) {
                const grown = Buffer.alloc(needed);
                buf.copy(grown);
                buf = grown;
              }
              data.copy(buf, cursor);
              cursor += data.length;
            },
            async close() {
              stats.closeCalls.set(key, (stats.closeCalls.get(key) || 0) + 1);
              files.set(key, new Uint8Array(buf));
            },
          };
        },
      };
    },
    async removeEntry(name, opts = {}) {
      const target = prefix ? `${prefix}/${name}` : name;
      files.delete(target);
      dirs.delete(target);
      if (opts.recursive) {
        const sub = `${target}/`;
        for (const k of [...files.keys()]) {
          if (k.startsWith(sub)) files.delete(k);
        }
        for (const k of [...dirs.keys()]) {
          if (k.startsWith(sub)) dirs.delete(k);
        }
      }
    },
  });

  dirs.set('', true);
  return { root: makeDirHandle(''), files, dirs, stats };
}

function makeSpeechFrame(samples = 1600, amp = 0.25, freqHz = 440) {
  const out = new Float32Array(samples);
  for (let i = 0; i < samples; i++) {
    out[i] = amp * Math.sin((2 * Math.PI * freqHz * i) / 16000);
  }
  return out;
}

describe('Blocker 1: Clinical Safety — Allergen vs Active Medication Separation', () => {
  it('routes "Penicillin hypersensitivity, prescribe Azithromycin 500 mg." to allergies + medications cleanly', () => {
    const text = 'Penicillin hypersensitivity, prescribe Azithromycin 500 mg.';
    const ext = extractClinicalEntities(text);
    const pen = ext.entities.find((e) => /penicillin/i.test(e.text));
    const azi = ext.entities.find((e) => /azithromycin/i.test(e.text));
    assert.ok(pen, 'Expected Penicillin entity');
    assert.ok(azi, 'Expected Azithromycin entity');
    assert.equal(pen.attributes?.allergyContext, true, 'Penicillin must have allergyContext: true');
    assert.equal(Boolean(azi.attributes?.allergyContext), false, 'Azithromycin must NOT have allergyContext: true');

    const parsed = parseClinicalDictation(text, [], { extractedEntities: ext.entities });
    assert.ok(
      parsed.allergies.some((a) => /penicillin/i.test(a)),
      `Expected Penicillin in allergies, got ${JSON.stringify(parsed.allergies)}`
    );
    assert.equal(
      parsed.medications.some((m) => /penicillin/i.test(m.spokenName)),
      false,
      `Penicillin must NEVER be prescribed as medication: ${JSON.stringify(parsed.medications)}`
    );
    assert.ok(
      parsed.medications.some((m) => /azithromycin/i.test(m.spokenName)),
      `Expected Azithromycin in medications, got ${JSON.stringify(parsed.medications)}`
    );
  });

  it('routes "Penicillin allergy, prescribe Azithromycin 500 mg." without swallowing Azithromycin into allergies', () => {
    const text = 'Penicillin allergy, prescribe Azithromycin 500 mg.';
    const ext = extractClinicalEntities(text);
    const parsed = parseClinicalDictation(text, [], { extractedEntities: ext.entities });
    assert.ok(parsed.allergies.some((a) => /penicillin/i.test(a)));
    assert.equal(parsed.allergies.some((a) => /azithromycin/i.test(a)), false);
    assert.ok(parsed.medications.some((m) => /azithromycin/i.test(m.spokenName)));
    assert.equal(parsed.medications.some((m) => /penicillin/i.test(m.spokenName)), false);
  });

  it('stops allergy scope on "continue/start/tab" so active drugs go to medications, never allergies', () => {
    const t1 = 'Allergic to penicillin, continue Metformin 500 mg daily.';
    const ext1 = extractClinicalEntities(t1);
    const pen1 = ext1.entities.find((e) => /penicillin/i.test(e.text));
    const met1 = ext1.entities.find((e) => /metformin/i.test(e.text));
    assert.equal(pen1?.attributes?.allergyContext, true);
    assert.equal(Boolean(met1?.attributes?.allergyContext), false);

    const parsed1 = parseClinicalDictation(t1, [], { extractedEntities: ext1.entities });
    assert.ok(parsed1.allergies.some((a) => /penicillin/i.test(a)));
    assert.equal(
      parsed1.allergies.some((a) => /metformin/i.test(a)),
      false,
      `Metformin must NEVER be misclassified as an allergy: ${JSON.stringify(parsed1.allergies)}`
    );
    assert.ok(
      parsed1.medications.some((m) => /metformin/i.test(m.spokenName)),
      `Expected Metformin in medications, got ${JSON.stringify(parsed1.medications)}`
    );

    const t2 = 'Allergic to aspirin, start Tab Clopidogrel 75 mg OD.';
    const ext2 = extractClinicalEntities(t2);
    const parsed2 = parseClinicalDictation(t2, [], { extractedEntities: ext2.entities });
    assert.ok(parsed2.allergies.some((a) => /aspirin/i.test(a)));
    assert.equal(parsed2.allergies.some((a) => /clopidogrel/i.test(a)), false);
    assert.ok(parsed2.medications.some((m) => /clopidogrel/i.test(m.spokenName)));
  });

  it('preserves multi-allergen lists and excludes negated allergies while allowing prescribed drugs', () => {
    const multi = extractClinicalEntities('Allergic to penicillin, sulfa drugs.');
    const pen = multi.entities.find((e) => /penicillin/i.test(e.text));
    const sulfa = multi.entities.find((e) => /sulfa/i.test(e.text));
    assert.equal(pen?.attributes?.allergyContext, true);
    assert.equal(sulfa?.attributes?.allergyContext, true);

    const negText = 'No penicillin allergy, prescribe Azithromycin 500 mg.';
    const negExt = extractClinicalEntities(negText);
    const parsedNeg = parseClinicalDictation(negText, [], { extractedEntities: negExt.entities });
    assert.equal(parsedNeg.allergies.some((a) => /penicillin/i.test(a)), false);
    assert.equal(parsedNeg.medications.some((m) => /penicillin/i.test(m.spokenName)), false);
    assert.ok(parsedNeg.medications.some((m) => /azithromycin/i.test(m.spokenName)));
  });

  it('handles bare post-drug allergy, explicit Allergy header + continue med, historical allergy, advise stopper, and family allergy vs patient tolerance', () => {
    // 1. Bare "Penicillin allergy, Metformin 500 mg daily." must NOT treat "allergy" as forward pre-trigger for Metformin
    const barePost = 'Penicillin allergy, Metformin 500 mg daily.';
    const bareExt = extractClinicalEntities(barePost);
    const bareParsed = parseClinicalDictation(barePost, [], { extractedEntities: bareExt.entities });
    assert.deepEqual(bareParsed.allergies, ['Penicillin']);
    assert.ok(bareParsed.medications.some((m) => /metformin/i.test(m.spokenName)));

    // 2. Explicit "Allergy to penicillin, continue Metformin 500 mg daily." splits inline prescribing clause cleanly
    const expAllergy = 'Allergy to penicillin, continue Metformin 500 mg daily.';
    const expExt = extractClinicalEntities(expAllergy);
    const expParsed = parseClinicalDictation(expAllergy, [], { extractedEntities: expExt.entities });
    assert.deepEqual(expParsed.allergies, ['Penicillin']);
    assert.ok(expParsed.medications.some((m) => /metformin/i.test(m.spokenName)));

    // 3. Historical patient allergy ("History of penicillin allergy") MUST still be captured in allergies!
    const histAllergy = 'History of penicillin allergy, prescribe Azithromycin 500 mg.';
    const histExt = extractClinicalEntities(histAllergy);
    const histParsed = parseClinicalDictation(histAllergy, [], { extractedEntities: histExt.entities });
    assert.deepEqual(histParsed.allergies, ['Penicillin']);
    assert.ok(histParsed.medications.some((m) => /azithromycin/i.test(m.spokenName)));

    // 4. "advise" stops allergy scope; "started" resets prior negation; "Denies taking aspirin" stays NEGATED
    const advText = 'Allergic to penicillin, advise Paracetamol 500 mg BD.';
    const advParsed = parseClinicalDictation(advText, [], { extractedEntities: extractClinicalEntities(advText).entities });
    assert.deepEqual(advParsed.allergies, ['Penicillin']);
    assert.ok(advParsed.medications.some((m) => /paracetamol/i.test(m.spokenName)));

    const startedText = 'No fever, started Azithromycin 500 mg BD.';
    const startedParsed = parseClinicalDictation(startedText, [], {
      extractedEntities: extractClinicalEntities(startedText).entities,
    });
    assert.deepEqual(startedParsed.complaints, []);
    assert.ok(startedParsed.medications.some((m) => /azithromycin/i.test(m.spokenName)));

    const deniesTaking = 'Denies taking aspirin, continue Metformin 500 mg daily.';
    const deniesParsed = parseClinicalDictation(deniesTaking, [], {
      extractedEntities: extractClinicalEntities(deniesTaking).entities,
    });
    assert.equal(deniesParsed.medications.some((m) => /aspirin/i.test(m.spokenName)), false);
    assert.ok(deniesParsed.medications.some((m) => /metformin/i.test(m.spokenName)));

    // 5. Family allergy + patient tolerance + prescribed drug: mother's allergy != patient allergy, tolerated drug != prescribed drug
    const famMix = 'Mother had penicillin anaphylaxis, patient tolerates amoxicillin, take Augmentin 625 mg BD.';
    const famParsed = parseClinicalDictation(famMix, [], { extractedEntities: extractClinicalEntities(famMix).entities });
    assert.deepEqual(famParsed.allergies, []);
    assert.equal(famParsed.medications.some((m) => /amoxicillin/i.test(m.spokenName)), false);
    assert.ok(famParsed.medications.some((m) => /augmentin/i.test(m.spokenName)));
  });
});

describe('Blocker 2: Negated, Ruled-Out, Resolved, Family & Cross-Clause Offset Containment', () => {
  it('never leaks affirmed terms from Advice into freeform complaints via substring match', () => {
    const text1 = 'Patient has no fever, denies headache. Advice: take Dolo if headache.';
    const ext1 = extractClinicalEntities(text1);
    const parsed1 = parseClinicalDictation(text1, [], { extractedEntities: ext1.entities });
    assert.deepEqual(parsed1.complaints, [], `No complaints expected, got ${JSON.stringify(parsed1.complaints)}`);
    assert.deepEqual(parsed1.medications, [], `Advice Dolo must not leak into medications`);
    assert.ok(parsed1.advice.some((a) => /dolo/i.test(a)));

    // Also test across spoken-number normalization & newlines to verify offset map fidelity
    const text2 = 'Patient has no fever for three days,\ndenies headache.\nAdvice: take Dolo 650 mg if headache.';
    const ext2 = extractClinicalEntities(text2);
    const parsed2 = parseClinicalDictation(text2, [], { extractedEntities: ext2.entities });
    assert.deepEqual(parsed2.complaints, [], `Expected empty complaints with spoken-number/newline offset mapping`);
    assert.deepEqual(parsed2.medications, []);
  });

  it('screens Diagnosis clauses for post-negation, comma-carried negation, uncertain, and family history', () => {
    const ruledOut = parseClinicalDictation('Diagnosis: pneumonia ruled out.');
    assert.deepEqual(ruledOut.diagnoses, []);

    const cannotRuleOut = parseClinicalDictation('Diagnosis: pneumonia cannot be ruled out.');
    assert.equal(cannotRuleOut.diagnoses.length, 1);
    assert.match(cannotRuleOut.diagnoses[0].spokenName, /pneumonia/i);
    assert.equal(cannotRuleOut.diagnoses[0].type, 'Provisional');
    assert.equal(cannotRuleOut.diagnoses[0].uncertain, true);

    const commaNeg = parseClinicalDictation('Diagnosis: no chest pain, dyspnea.');
    assert.deepEqual(commaNeg.diagnoses, [], `Expected both chest pain & dyspnea excluded`);

    const negWithReset = parseClinicalDictation('Diagnosis: no chest pain, but viral fever.');
    assert.equal(negWithReset.diagnoses.length, 1);
    assert.match(negWithReset.diagnoses[0].spokenName, /viral fever/i);

    const diagWithFamily = parseClinicalDictation('Diagnosis: viral fever. Father had diabetes mellitus.');
    assert.equal(diagWithFamily.diagnoses.length, 1);
    assert.match(diagWithFamily.diagnoses[0].spokenName, /viral fever/i);
    assert.equal(
      diagWithFamily.diagnoses.some((d) => /diabetes/i.test(d.spokenName)),
      false,
      'Family diabetes must never enter patient diagnoses'
    );
    assert.ok(
      diagWithFamily.familyHistory.some((f) => /diabetes/i.test(f.diseaseName) && /father/i.test(f.relationship)),
      `Expected father diabetes routed to familyHistory, got ${JSON.stringify(diagWithFamily.familyHistory)}`
    );
  });

  it('prioritizes FAMILY over HISTORICAL when family precedes history cue ("Father has history of diabetes mellitus.")', () => {
    const text = 'Father has history of diabetes mellitus.';
    const ext = extractClinicalEntities(text);
    const dm = ext.entities.find((e) => /diabetes/i.test(e.text));
    assert.ok(dm, 'Expected diabetes entity');
    assert.equal(dm.assertion, 'FAMILY');
    assert.equal(dm.subject, 'FAMILY');

    const parsed = parseClinicalDictation(text, [], { extractedEntities: ext.entities });
    assert.ok(
      parsed.familyHistory.some((f) => /diabetes/i.test(f.diseaseName)),
      `Expected familyHistory entry, got ${JSON.stringify(parsed.familyHistory)}`
    );
    assert.equal(parsed.clinicalHistory.length, 0, 'Family history must not leak into patient clinicalHistory');
    assert.equal(parsed.diagnoses.length, 0);

    // Negated family history must stay NEGATED/FAMILY and be excluded everywhere
    for (const negText of [
      'Father has no history of diabetes mellitus.',
      'No paternal history of diabetes mellitus.',
    ]) {
      const ne = extractClinicalEntities(negText);
      const dmNeg = ne.entities.find((e) => /diabetes/i.test(e.text));
      assert.equal(dmNeg?.assertion, 'NEGATED', `Expected NEGATED for "${negText}"`);
      assert.equal(dmNeg?.subject, 'FAMILY', `Expected subject FAMILY for "${negText}"`);
      const np = parseClinicalDictation(negText, [], { extractedEntities: ne.entities });
      assert.equal(np.familyHistory.length, 0);
      assert.equal(np.clinicalHistory.length, 0);
      assert.equal(np.diagnoses.length, 0);
    }
  });

  it('marks "resolution of ..." and "... has resolved" as NEGATED and excludes them from complaints/diagnoses', () => {
    for (const text of ['Shows resolution of pneumothorax.', 'Pneumothorax has resolved.']) {
      const ext = extractClinicalEntities(text);
      const ptx = ext.entities.find((e) => /pneumothorax/i.test(e.text));
      assert.ok(ptx, `Expected pneumothorax entity in "${text}"`);
      assert.equal(ptx.assertion, 'NEGATED', `Expected NEGATED for "${text}"`);

      const parsed = parseClinicalDictation(text, [], { extractedEntities: ext.entities });
      assert.equal(parsed.complaints.some((c) => /pneumothorax/i.test(c.name)), false);
      assert.equal(parsed.diagnoses.some((d) => /pneumothorax/i.test(d.spokenName)), false);
    }
  });

  it('keeps PSEUDO_NEGATION_RE stateless across consecutive calls (zero alternating flips)', () => {
    const radText = 'No significant change in PI-RADS 4 lesion. No significant change in BI-RADS 3 lesion.';
    const entText = 'No significant change in pneumothorax. No significant change in pleural effusion.';
    for (let i = 0; i < 6; i++) {
      const extRad = extractClinicalEntities(radText);
      const pirads = extRad.findings.find((f) => /pi-?rads/i.test(f.type));
      const birads = extRad.findings.find((f) => /bi-?rads/i.test(f.type));
      assert.equal(pirads?.assertion, 'AFFIRMED', `Iteration ${i}: PI-RADS flipped to ${pirads?.assertion}`);
      assert.equal(birads?.assertion, 'AFFIRMED', `Iteration ${i}: BI-RADS flipped to ${birads?.assertion}`);

      const extEnt = extractClinicalEntities(entText);
      const ptx = extEnt.entities.find((e) => /pneumothorax/i.test(e.text));
      const eff = extEnt.entities.find((e) => /pleural effusion/i.test(e.text));
      assert.equal(ptx?.assertion, 'AFFIRMED', `Iteration ${i}: pneumothorax flipped to ${ptx?.assertion}`);
      assert.equal(eff?.assertion, 'AFFIRMED', `Iteration ${i}: pleural effusion flipped to ${eff?.assertion}`);
    }
  });

  it('screens leading-subject negations, post-negations with trailing context, comma-separated family clauses, and preserves partial resolution & Gram negative sepsis', () => {
    assert.deepEqual(parseClinicalDictation('Diagnosis: shows resolution of pneumothorax.').diagnoses, []);
    assert.deepEqual(parseClinicalDictation('Diagnosis: pneumonia ruled out on CT.').diagnoses, []);
    assert.deepEqual(parseClinicalDictation('Diagnosis: patient has no chest pain, dyspnea.').diagnoses, []);
    assert.deepEqual(parseClinicalDictation('Complaints: patient denies fever, headache.').complaints, []);

    // Comma-separated family clauses must NEVER wipe out earlier patient diagnoses/history/complaints!
    const commaFamDiag = parseClinicalDictation('Diagnosis: viral fever, father had diabetes mellitus.');
    assert.equal(commaFamDiag.diagnoses.length, 1);
    assert.match(commaFamDiag.diagnoses[0].spokenName, /viral fever/i);
    assert.ok(commaFamDiag.familyHistory.some((f) => /diabetes/i.test(f.diseaseName) && /father/i.test(f.relationship)));

    const commaFamHist = parseClinicalDictation('Past history: hypertension, father had diabetes mellitus.');
    assert.equal(commaFamHist.clinicalHistory.length, 1);
    assert.match(commaFamHist.clinicalHistory[0].diseaseName, /hypertension/i);
    assert.ok(commaFamHist.familyHistory.some((f) => /diabetes/i.test(f.diseaseName) && /father/i.test(f.relationship)));

    const commaFamComp = parseClinicalDictation('Complaints: fever for 3 days, father had diabetes.');
    assert.equal(commaFamComp.complaints.length, 1);
    assert.match(commaFamComp.complaints[0].name, /fever/i);

    // Partial resolution is still an active finding; Gram negative sepsis is an affirmed diagnosis while COVID-19 negative is excluded
    const partialRes = parseClinicalDictation('Diagnosis: bilateral pneumonia partially resolved, cannot rule out tuberculosis.');
    assert.equal(partialRes.diagnoses.length, 2);
    assert.ok(partialRes.diagnoses.some((d) => /pneumonia/i.test(d.spokenName) && !d.uncertain));
    assert.ok(partialRes.diagnoses.some((d) => /tuberculosis/i.test(d.spokenName) && d.uncertain === true));

    const gramNeg = parseClinicalDictation('Diagnosis: Gram negative sepsis, COVID-19 negative.');
    assert.equal(gramNeg.diagnoses.length, 1);
    assert.match(gramNeg.diagnoses[0].spokenName, /gram negative sepsis/i);

    // "has been ruled out" & "has completely resolved" in freeform clinicalExtractor
    const ruledOutFree = extractClinicalEntities('Pneumonia has been ruled out. Pneumothorax has completely resolved.');
    assert.equal(ruledOutFree.entities.find((e) => /pneumonia/i.test(e.text))?.assertion, 'NEGATED');
    assert.equal(ruledOutFree.entities.find((e) => /pneumothorax/i.test(e.text))?.assertion, 'NEGATED');
  });
});

describe('Blocker 3 & Major 6a/7c: Custom Cache, Variant Keying, Pinning, Post-Download Budget, OPFS Writes & Fallback Ladder', () => {
  it('returns undefined on miss, respects pinned LRU eviction, enforces post-download budget, avoids OPFS chunk write amplification & progress flicker', async () => {
    const origNav = globalThis.navigator;
    const origFetch = globalThis.fetch;
    const origCaches = globalThis.caches;
    const fakeOpfs = makeFakeOpfsRoot();

    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { storage: { getDirectory: async () => fakeOpfs.root } },
    });
    Object.defineProperty(globalThis, 'caches', { configurable: true, value: undefined });

    try {
      await evictAllModels();

      // 1. customCache.match returns undefined (never synthetic HTTP 404)
      const cache = createTransformersCustomCache('http://127.0.0.1:8799', {
        budgetMB: 1, // 1 MiB
        pinnedModelIds: ['onnx-community/silero-vad'],
      });
      const miss = await cache.match('http://127.0.0.1:8799/api/v1/models/onnx-community/whisper-small/optional.json');
      assert.equal(miss, undefined, 'Cache miss MUST return undefined, never synthetic Response(404)');

      // 2. customCache.put honors pinnedModelIds during LRU eviction
      const pinnedPayload = new Uint8Array(400 * 1024).fill(1);
      const unpinnedPayload = new Uint8Array(400 * 1024).fill(2);
      const newPayload = new Uint8Array(400 * 1024).fill(3);

      await cache.put(
        'http://127.0.0.1:8799/api/v1/models/onnx-community/silero-vad/onnx/model.onnx',
        new Response(pinnedPayload)
      );
      await cache.put(
        'http://127.0.0.1:8799/api/v1/models/Xenova/whisper-tiny.en/onnx/encoder.onnx',
        new Response(unpinnedPayload)
      );
      // This third 400 KB file pushes total over 1 MiB -> must evict unpinned whisper-tiny.en, NOT pinned silero-vad!
      await cache.put(
        'http://127.0.0.1:8799/api/v1/models/Xenova/whisper-base.en/onnx/encoder.onnx',
        new Response(newPayload)
      );

      assert.ok(
        await cache.match('http://127.0.0.1:8799/api/v1/models/onnx-community/silero-vad/onnx/model.onnx'),
        'Pinned silero-vad must survive LRU eviction'
      );
      assert.equal(
        await cache.match('http://127.0.0.1:8799/api/v1/models/Xenova/whisper-tiny.en/onnx/encoder.onnx'),
        undefined,
        'Unpinned whisper-tiny.en should have been evicted'
      );

      // Trying to put another 400 KB when both remaining models are pinned must throw MODEL_BUDGET_EXCEEDED
      const strictCache = createTransformersCustomCache('http://127.0.0.1:8799', {
        budgetMB: 1,
        pinnedModelIds: ['onnx-community/silero-vad', 'Xenova/whisper-base.en'],
      });
      await assert.rejects(
        () =>
          strictCache.put(
            'http://127.0.0.1:8799/api/v1/models/onnx-community/biomedical-ner-all-ONNX/onnx/model.onnx',
            new Response(new Uint8Array(400 * 1024).fill(4))
          ),
        (err) => err?.code === 'MODEL_BUDGET_EXCEEDED'
      );

      await evictAllModels();

      // 3. OPFS write amplification & progress flicker & variant-keyed completeModels
      const multiChunkBytes = Buffer.alloc(12 * 1024, 0x41);
      const smallConfigBytes = Buffer.from('{"model_type":"whisper"}', 'utf8');

      const whisperSmallFiles = getFilesForVariant('onnx-community/whisper-small', 'cpu-q8').files;
      const filesMap = new Map();
      for (const f of whisperSmallFiles) {
        filesMap.set(
          `onnx-community/whisper-small/${f}`,
          f.endsWith('encoder_model_quantized.onnx') ? multiChunkBytes : smallConfigBytes
        );
      }
      const turboFp16Files = getFilesForVariant('onnx-community/whisper-large-v3-turbo', 'webgpu-fp16').files;
      const turboCompactFiles = getFilesForVariant('onnx-community/whisper-large-v3-turbo', 'webgpu-fp16-compact').files;
      for (const f of new Set([...turboFp16Files, ...turboCompactFiles])) {
        filesMap.set(`onnx-community/whisper-large-v3-turbo/${f}`, smallConfigBytes);
      }

      const buildModelManifestEntries = (modelId) => {
        const prefix = `${modelId}/`;
        const entries = {};
        for (const [k, buf] of filesMap.entries()) {
          if (k.startsWith(prefix)) {
            entries[k.slice(prefix.length)] = { bytes: buf.length, sha256: sha256Hex(buf) };
          }
        }
        return entries;
      };

      const manifest = {
        schemaVersion: 2,
        models: {
          'onnx-community/whisper-small': { files: buildModelManifestEntries('onnx-community/whisper-small') },
          'onnx-community/whisper-large-v3-turbo': {
            files: buildModelManifestEntries('onnx-community/whisper-large-v3-turbo'),
          },
        },
      };

      const fetchedUrls = [];
      globalThis.fetch = async (url, init = {}) => {
        const u = String(url);
        fetchedUrls.push(u);
        if (u.endsWith('/manifest.json')) {
          return new Response(JSON.stringify(manifest), { status: 200 });
        }
        const rel = u.split('/models/')[1];
        const buf = filesMap.get(rel);
        if (!buf) return new Response('Not found', { status: 404 });

        // Stream encoder_model_quantized.onnx in 12 separate 1 KiB ReadableStream chunks!
        if (rel.endsWith('encoder_model_quantized.onnx') && init.headers?.Range) {
          const stream = new ReadableStream({
            start(controller) {
              for (let off = 0; off < buf.length; off += 1024) {
                controller.enqueue(new Uint8Array(buf.subarray(off, off + 1024)));
              }
              controller.close();
            },
          });
          return new Response(stream, {
            status: 206,
            headers: {
              'Content-Range': `bytes 0-${buf.length - 1}/${buf.length}`,
              'Content-Length': String(buf.length),
            },
          });
        }
        return new Response(buf, {
          status: 206,
          headers: {
            'Content-Range': `bytes 0-${buf.length - 1}/${buf.length}`,
            'Content-Length': String(buf.length),
          },
        });
      };

      fakeOpfs.stats.createWritableCalls.clear();
      const progressEvents = [];
      const res1 = await ensureModelCached('http://127.0.0.1:8799', 'onnx-community/whisper-small', 'cpu-q8', {
        budgetMB: 500,
        onProgress: (ev) => progressEvents.push(ev),
      });
      assert.equal(res1.complete, true);
      assert.equal(res1.variantKey, 'cpu-q8');

      const encoderPartKey = 'oosai-models/onnx-community/whisper-small/onnx/encoder_model_quantized.onnx.part';
      const encoderOpfsKey = 'oosai-models/onnx-community/whisper-small/onnx/encoder_model_quantized.onnx';
      assert.equal(
        fakeOpfs.stats.createWritableCalls.get(encoderPartKey),
        1,
        `Expected 1 createWritable call on .part for 12-chunk Range part, got ${fakeOpfs.stats.createWritableCalls.get(encoderPartKey)}`
      );
      // Verify _index.json was NOT rewritten on every single 1 KiB stream chunk (12 chunks -> far fewer index writes)
      const indexKey = 'oosai-models/_index.json';
      const idxBefore = JSON.parse(Buffer.from(fakeOpfs.files.get(indexKey)).toString('utf8'));
      assert.equal(idxBefore.completeModels['onnx-community/whisper-small::cpu-q8']?.variantKey, 'cpu-q8');

      // Verify progress flicker fix: simulate 1 cached + 1 uncached file by deleting one file from OPFS
      fakeOpfs.files.delete(encoderOpfsKey);
      const idxRaw = JSON.parse(Buffer.from(fakeOpfs.files.get(indexKey)).toString('utf8'));
      delete idxRaw.completeModels['onnx-community/whisper-small::cpu-q8'];
      fakeOpfs.files.set(indexKey, new Uint8Array(Buffer.from(JSON.stringify(idxRaw), 'utf8')));

      const partialProgress = [];
      fakeOpfs.stats.createWritableCalls.clear();
      await ensureModelCached('http://127.0.0.1:8799', 'onnx-community/whisper-small', 'cpu-q8', {
        budgetMB: 500,
        onProgress: (ev) => partialProgress.push(ev),
      });
      const indexWritesFor12ChunkFile = fakeOpfs.stats.createWritableCalls.get(indexKey) || 0;
      assert.ok(
        indexWritesFor12ChunkFile <= 4,
        `Expected _index.json written once per Range part (<=4 total), got ${indexWritesFor12ChunkFile} for 12 stream chunks`
      );
      const readyEvents = partialProgress.filter((e) => e.phase === 'ready');
      assert.equal(
        readyEvents.length,
        1,
        `Expected exactly 1 'ready' event at the end, got ${readyEvents.length}: ${JSON.stringify(partialProgress)}`
      );
      assert.equal(partialProgress[partialProgress.length - 1].phase, 'ready');

      // 3b. Variant switching on same modelId (webgpu-fp16 -> webgpu-fp16-compact) updates composite completeModels key
      await evictAllModels();
      await ensureModelCached('http://127.0.0.1:8799', 'onnx-community/whisper-large-v3-turbo', 'webgpu-fp16', {
        budgetMB: 1000,
      });
      const idxFp16 = JSON.parse(Buffer.from(fakeOpfs.files.get(indexKey)).toString('utf8'));
      assert.ok(idxFp16.completeModels['onnx-community/whisper-large-v3-turbo::webgpu-fp16']);

      fetchedUrls.length = 0;
      const switchRes = await ensureModelCached(
        'http://127.0.0.1:8799',
        'onnx-community/whisper-large-v3-turbo',
        'webgpu-fp16-compact',
        { budgetMB: 1000 }
      );
      assert.equal(switchRes.complete, true);
      assert.equal(switchRes.variantKey, 'webgpu-fp16-compact');
      assert.ok(
        fetchedUrls.some((u) => u.includes('decoder_model_merged_q4f16.onnx')),
        'Switching variant must fetch new variant files instead of hitting old variant'
      );
      const idxCompact = JSON.parse(Buffer.from(fakeOpfs.files.get(indexKey)).toString('utf8'));
      assert.ok(idxCompact.completeModels['onnx-community/whisper-large-v3-turbo::webgpu-fp16-compact']);
      assert.equal(
        idxCompact.completeModels['onnx-community/whisper-large-v3-turbo::webgpu-fp16'],
        undefined,
        'Old variant completeModels key must be pruned after switching variants'
      );

      // 4. Post-download budget check when manifest omits sizes (using real 'fp32' variant & null bytes guard!)
      await evictAllModels();
      const oversizedBuf = Buffer.alloc(3.5 * 1024 * 1024, 0x55); // 3.5 MiB > 3 MiB budget (while catalog silero-vad ~2.1 MiB passes pre-check!)
      const smallMetaBuf = Buffer.from('MIT License', 'utf8');
      const deceptiveManifest = {
        schemaVersion: 1,
        models: {
          'onnx-community/silero-vad': {
            files: {
              LICENSE: { bytes: smallMetaBuf.length, sha256: sha256Hex(smallMetaBuf) },
              'README.md': { bytes: smallMetaBuf.length, sha256: sha256Hex(smallMetaBuf) },
              'onnx/model.onnx': { bytes: null, sha256: sha256Hex(oversizedBuf) }, // null bytes must NOT become expectedBytes=0!
            },
          },
        },
      };
      globalThis.fetch = async (url) => {
        const u = String(url);
        if (u.endsWith('/manifest.json')) {
          return new Response(JSON.stringify(deceptiveManifest), { status: 200 });
        }
        const payload = u.endsWith('model.onnx') ? oversizedBuf : smallMetaBuf;
        return new Response(payload, {
          status: 200,
          headers: { 'Content-Length': String(payload.length) },
        });
      };

      await assert.rejects(
        () =>
          ensureModelCached('http://127.0.0.1:8799', 'onnx-community/silero-vad', 'fp32', {
            budgetMB: 3, // 3 MiB
          }),
        (err) => err?.code === 'MODEL_BUDGET_EXCEEDED'
      );
      const afterOverrun = await getBudgetStatus({ budgetMB: 3 });
      assert.equal(afterOverrun.usedBytes, 0, 'Oversized model must be evicted after post-download budget check');

      // 5. Model downloaded by ensureModelCached without pinnedModelIds (or later unpinned) MUST be evictable by customCache.put()
      await evictAllModels();
      const modABuf = Buffer.alloc(700 * 1024, 0x22);
      const smallManifest = {
        schemaVersion: 1,
        models: {
          'org/old-model': {
            files: { 'weights.bin': { bytes: null, sha256: sha256Hex(modABuf) } },
          },
        },
      };
      fakeOpfs.stats.createWritableCalls.clear();
      globalThis.fetch = async (url) => {
        if (String(url).endsWith('/manifest.json')) {
          return new Response(JSON.stringify(smallManifest), { status: 200 });
        }
        // HTTP 200 without Content-Length whose size (700 KiB -> test 128 KiB exact multiple of 64 KiB)
        const exactBuf = modABuf;
        return new Response(exactBuf, { status: 200 });
      };
      await ensureModelCached('http://127.0.0.1:8799', 'org/old-model', null, {
        budgetMB: 1,
        chunkBytes: 64 * 1024,
      });
      // Now customCache.put() with a new pinned model must be able to evict org/old-model cleanly!
      const nextCache = createTransformersCustomCache('http://127.0.0.1:8799', {
        budgetMB: 1,
        pinnedModelIds: ['Xenova/whisper-tiny.en'],
      });
      await nextCache.put(
        'http://127.0.0.1:8799/api/v1/models/Xenova/whisper-tiny.en/onnx/encoder.onnx',
        new Response(new Uint8Array(500 * 1024).fill(7))
      );
      assert.equal(
        await nextCache.match('http://127.0.0.1:8799/api/v1/models/org/old-model/weights.bin'),
        undefined,
        'Previously cached unpinned model must be evictable by customCache.put()'
      );
      assert.ok(
        await nextCache.match('http://127.0.0.1:8799/api/v1/models/Xenova/whisper-tiny.en/onnx/encoder.onnx')
      );
    } finally {
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNav });
      globalThis.fetch = origFetch;
      Object.defineProperty(globalThis, 'caches', { configurable: true, value: origCaches });
    }
  });

  it('normalizeTransformersProgress ignores per-file done and emits ready only on pipeline ready', () => {
    assert.equal(normalizeTransformersProgress({ status: 'done', file: 'config.json' }), null);
    assert.equal(normalizeTransformersProgress({ status: 'done', file: 'onnx/encoder.onnx' }), null);
    const ready = normalizeTransformersProgress({ status: 'ready' });
    assert.equal(ready?.phase, 'ready');
    assert.equal(ready?.pct, 100);
  });

  it('sttEngine.initWasmStt invokes ensureCachedFn across EVERY fallback rung and aborts immediately on AbortError', async () => {
    const calls = [];
    await assert.rejects(
      () =>
        initWasmStt('http://127.0.0.1:8799', {
          modelId: 'onnx-community/whisper-large-v3-turbo',
          variantKey: 'webgpu-fp16',
          device: 'webgpu',
          forceWebGpuRetry: true,
          ensureCachedFn: async (modelId, variantKey) => {
            calls.push(`${modelId}::${variantKey}`);
            throw new Error(`simulated cache miss for ${modelId}::${variantKey}`);
          },
        }),
      /simulated cache miss/i
    );

    assert.deepEqual(calls, [
      'onnx-community/whisper-large-v3-turbo::webgpu-fp16',
      'onnx-community/whisper-large-v3-turbo::webgpu-fp16-compact',
      'onnx-community/whisper-large-v3-turbo::webgpu-fp32',
      'onnx-community/whisper-small::cpu-q8',
      'Xenova/whisper-base.en::cpu-q8',
      'Xenova/whisper-tiny.en::cpu-q8',
    ]);

    const abortCalls = [];
    await assert.rejects(
      () =>
        initWasmStt('http://127.0.0.1:8799', {
          modelId: 'onnx-community/whisper-large-v3-turbo',
          variantKey: 'webgpu-fp16',
          device: 'webgpu',
          forceWebGpuRetry: true,
          ensureCachedFn: async (modelId, variantKey) => {
            abortCalls.push(`${modelId}::${variantKey}`);
            const err = new Error('Aborted');
            err.name = 'AbortError';
            throw err;
          },
        }),
      (err) => err?.name === 'AbortError'
    );
    assert.deepEqual(abortCalls, ['onnx-community/whisper-large-v3-turbo::webgpu-fp16']);
  });
});

describe('Blocker 4 & Major 6e: Auto WebGPU Selection (deviceMemoryGB=8, Quota) & Provisioner Profiles', () => {
  it('selects pro-webgpu-fp16 at Chromium deviceMemoryGB=8 cap and downgrades when free storage < 1536 MB', () => {
    const okWebGpu = selectProfileForHardware({
      webgpuAvailable: true,
      shaderF16: true,
      deviceMemoryGB: 8,
      maxBufferSize: 1024 * 1024 * 1024,
      hardwareConcurrency: 8,
      storageQuotaMB: 4096,
      storageUsageMB: 1024, // 3072 MB free
    });
    assert.equal(okWebGpu.profileId, 'pro-webgpu-fp16');

    const lowQuota = selectProfileForHardware({
      webgpuAvailable: true,
      shaderF16: true,
      deviceMemoryGB: 8,
      maxBufferSize: 1024 * 1024 * 1024,
      hardwareConcurrency: 8,
      optimalWasmThreads: 4,
      storageQuotaMB: 2048,
      storageUsageMB: 1024, // 1024 MB free < 1536 MB
    });
    assert.equal(lowQuota.profileId, 'standard-cpu');

    const tinyQuota = selectProfileForHardware({
      webgpuAvailable: false,
      deviceMemoryGB: 8,
      hardwareConcurrency: 8,
      optimalWasmThreads: 4,
      storageQuotaMB: 600,
      storageUsageMB: 200, // 400 MB free < 512 MB
    });
    assert.equal(tinyQuota.profileId, 'lite');
  });

  it('provisions whisper-small CPU fallback in --profile pro and whisper-base.en in --profile lite', () => {
    const proModels = resolveTargetsForArgs({ profile: 'pro' }).map((t) => t.modelId);
    assert.ok(proModels.includes('onnx-community/whisper-large-v3-turbo'));
    assert.ok(proModels.includes('onnx-community/whisper-small'), '--profile pro must include whisper-small fallback');
    assert.ok(proModels.includes('onnx-community/silero-vad'));
    assert.ok(proModels.includes('onnx-community/biomedical-ner-all-ONNX'));

    const liteModels = resolveTargetsForArgs({ profile: 'lite' }).map((t) => t.modelId);
    assert.ok(liteModels.includes('Xenova/whisper-base.en'));
    assert.equal(liteModels.includes('onnx-community/moonshine-base-ONNX'), false);
  });
});

describe('Blocker 5: start-lan Default Policy, saveUserPrefs & policyConfig sttModel Guard', () => {
  it('buildPreconfiguredLanPackages defaults to modelProfile: "auto" and omits whisperModel unless explicitly passed', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oosai-lan-policy-test-'));
    try {
      await buildPreconfiguredLanPackages({
        lanIp: '127.0.0.1',
        backendPort: 8799,
        enrollmentKey: 'test-enroll-key-123456',
        downloadDir: tmpDir,
        targets: ['chrome'],
      });

      const zipContent = execFileSync(
        'unzip',
        ['-p', path.join(tmpDir, 'oosai-lite-chrome-lan.zip'), 'chrome/preconfigured-policy.json'],
        { encoding: 'utf8' }
      );
      const parsedZipPolicy = JSON.parse(zipContent);
      assert.equal(parsedZipPolicy.modelProfile, 'auto');
      assert.equal('whisperModel' in parsedZipPolicy, false, 'Default LAN policy must NOT hardcode whisperModel');

      // Explicit legacy whisperModel override IS emitted when intentionally supplied
      await buildPreconfiguredLanPackages({
        lanIp: '127.0.0.1',
        backendPort: 8799,
        enrollmentKey: 'test-enroll-key-123456',
        whisperModel: 'Xenova/whisper-tiny.en',
        downloadDir: tmpDir,
        targets: ['chrome'],
      });
      const explicitZipContent = execFileSync(
        'unzip',
        ['-p', path.join(tmpDir, 'oosai-lite-chrome-lan.zip'), 'chrome/preconfigured-policy.json'],
        { encoding: 'utf8' }
      );
      const parsedExplicitPolicy = JSON.parse(explicitZipContent);
      assert.equal(parsedExplicitPolicy.whisperModel, 'Xenova/whisper-tiny.en');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('saveUserPrefs({ whisperModel: "" }) clears legacy whisperModel and resolveEffectiveSttModel guards WebGPU + budget', async () => {
    const origBrowser = globalThis.browser;
    const origChrome = globalThis.chrome;
    const localStore = {
      oosai_user_prefs_v1: {
        modelProfile: 'auto',
        whisperModel: 'Xenova/whisper-base.en',
      },
    };
    const mockStorage = {
      local: {
        async get(keys) {
          if (typeof keys === 'string') return { [keys]: localStore[keys] };
          if (Array.isArray(keys)) return Object.fromEntries(keys.map((k) => [k, localStore[k]]));
          return { ...localStore };
        },
        async set(obj) {
          Object.assign(localStore, obj);
        },
      },
      managed: { async get() { return {}; } },
    };
    globalThis.browser = { storage: mockStorage, runtime: { getURL: (p) => p } };
    globalThis.chrome = undefined;

    try {
      resetPreconfiguredCacheForTesting();
      await saveUserPrefs({ modelProfile: 'auto', whisperModel: '' });
      assert.equal(
        'whisperModel' in localStore.oosai_user_prefs_v1,
        false,
        'Empty whisperModel must delete legacy override'
      );

      const cfg = await loadEffectiveConfig();
      assert.equal(cfg.modelProfile, 'auto');
      assert.equal(cfg.whisperModelExplicit, false);

      // Explicit WebGPU sttModel on a non-WebGPU machine MUST fall back to CPU-safe model/variant!
      const cpuGuarded = resolveEffectiveSttModel(
        { ...cfg, sttModel: 'onnx-community/whisper-large-v3-turbo', maxClientModelBudgetMB: 1024 },
        {
          webgpuAvailable: false,
          shaderF16: false,
          deviceMemoryGB: 8,
          hardwareConcurrency: 8,
          optimalWasmThreads: 4,
        }
      );
      assert.equal(cpuGuarded.sttModel, 'onnx-community/whisper-small');
      assert.equal(cpuGuarded.sttVariant, 'cpu-q8');
      assert.equal(cpuGuarded.sttFallbackFrom, 'onnx-community/whisper-large-v3-turbo');

      // Explicit WebGPU sttModel on WebGPU machine with tight budget recomputes approxTotalBytes & clamps includeEmbed!
      const budgetGuarded = resolveEffectiveSttModel(
        {
          ...cfg,
          sttModel: 'onnx-community/whisper-large-v3-turbo',
          enableSemanticLinking: true,
          maxClientModelBudgetMB: 800,
        },
        { webgpuAvailable: true, shaderF16: true, deviceMemoryGB: 8, maxBufferSize: 1024 * 1024 * 1024, hardwareConcurrency: 8 }
      );
      assert.equal(budgetGuarded.sttVariant, 'webgpu-fp16');
      assert.equal(budgetGuarded.includeEmbed, false, 'Tight 800 MB budget must clamp SapBERT includeEmbed to false');
      assert.ok(
        budgetGuarded.approxTotalBytes <= 800 * 1024 * 1024,
        `Expected approxTotalBytes <= 800 MiB, got ${budgetGuarded.approxTotalBytes}`
      );
    } finally {
      globalThis.browser = origBrowser;
      globalThis.chrome = origChrome;
    }
  });
});

describe('Major 7a/7b & Major 8: Panel PHI Guard, Gazetteer Codes, MicEngine Pinning/RESTART/STOP & Bundle Isolation', () => {
  it('DictationOverlay never persists PHI when panelOpen is false and renders Layer 1 Gazetteer codes', () => {
    const origSessionStorage = globalThis.sessionStorage;
    const ssMap = new Map();
    Object.defineProperty(globalThis, 'sessionStorage', {
      configurable: true,
      value: {
        getItem: (k) => (ssMap.has(k) ? ssMap.get(k) : null),
        setItem: (k, v) => ssMap.set(k, String(v)),
        removeItem: (k) => ssMap.delete(k),
      },
    });

    try {
      const closedCallbacks = [];
      const overlay = new DictationOverlay({
        onPanelClose: (opts) => closedCallbacks.push(opts),
      });
      overlay.panelOpen = true;
      overlay._persistLocalDraft('Patient chest pain');
      assert.equal(ssMap.size, 1);

      // Closing with clearDraft must clear sessionStorage and block subsequent non-empty writes while closed!
      overlay.panelOpen = false;
      overlay._persistLocalDraft('');
      assert.equal(ssMap.size, 0);

      overlay._persistLocalDraft('Tail chunk PHI after close');
      assert.equal(ssMap.size, 0, 'Closed panel MUST NEVER persist PHI into sessionStorage');

      // Gazetteer code fallback rendering when linkedCode is null
      const entityList = {
        innerHTML: '',
        querySelectorAll: () => [],
      };
      overlay.mounted = true;
      overlay.medicalExtractionEnabled = true;
      overlay.extractionTrayOpen = true;
      overlay.els = {
        panelExtractionTray: { classList: { add() {}, remove() {} } },
        extTrayTitle: { textContent: '' },
        btnExtTrayToggle: { setAttribute() {} },
        extTrayChevron: { innerHTML: '' },
        extTrayBody: { classList: { toggle() {} } },
        extEntityList: entityList,
        btnExtCopyJson: { disabled: false },
        btnExtCopyBullets: { disabled: false },
        panelTextarea: { value: 'HbA1c elevated' },
      };
      overlay.setPanelExtraction({
        entities: [
          {
            text: 'HbA1c',
            canonical: 'HbA1c',
            type: 'TEST',
            assertion: 'AFFIRMED',
            code: '4548-4',
            codeSystem: 'LOINC',
            linkedCode: null,
          },
        ],
      });
      assert.match(entityList.innerHTML, /LOINC: 4548-4/);
      assert.match(entityList.innerHTML, /Clinical catalog code/);
    } finally {
      Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: origSessionStorage });
    }
  });

  it('ExtensionMicEngine passes pinnedModelIds to sileroVad.init, preserves post-RESTART audio, and strips STOP during PROCESSING', async () => {
    const vadInitCalls = [];
    const fakeVad = {
      engine: 'silero-v5',
      session: null,
      hangoverMs: 900,
      setThresholds() {},
      setHangoverMs(ms) { this.hangoverMs = ms; },
      reset() {},
      async init(backendUrl, opts) {
        vadInitCalls.push({ backendUrl, opts });
        this.session = { mock: true };
      },
    };

    const sttResponses = [];
    const engine = new ExtensionMicEngine(() => {}, {
      vadProcessor: fakeVad,
      transcribePcm: async () => sttResponses.shift() || { text: '', latencyMs: 10, durationSec: 1 },
      getRuntimeInfo: () => ({
        sttReady: true,
        modelId: 'onnx-community/whisper-small',
        engine: 'whisper-small-wasm',
        sttThreads: 2,
        runtimeBackend: 'wasm',
        crossOriginIsolated: false,
      }),
    });
    engine._openMicStream = async () => ({ ok: true, captureMode: 'mock' });
    engine._closeMicStream = () => {};

    // 1. Start session with pinnedModelIds -> forwarded to sileroVad.init cacheOptions
    const started = await engine.start({
      mode: 'smart-fill',
      backendUrl: 'http://127.0.0.1:8799',
      modelId: 'onnx-community/whisper-small',
      budgetMB: 1000,
      pinnedModelIds: ['d4data/biomedical-ner-all'],
    });
    assert.equal(started.ok, true);
    assert.equal(vadInitCalls.length, 1);
    const pinned = vadInitCalls[0].opts?.cacheOptions?.pinnedModelIds || [];
    assert.ok(pinned.includes('onnx-community/whisper-small'));
    assert.ok(pinned.includes('onnx-community/silero-vad'));
    assert.ok(pinned.includes('d4data/biomedical-ner-all'));

    // 2. Inline RESTART preserves audio recorded AFTER job.bufEnd!
    const preAudio = makeSpeechFrame(4000, 0.25, 300);
    const postAudio = makeSpeechFrame(4000, 0.25, 600);
    const ref1 = engine.audioTimeline.appendFrame(preAudio);
    engine.audioTimeline.appendFrame(postAudio);

    // Manually enqueue a pending progressive job covering [0..4000) while [4000..8000) is already captured
    const segMap = new Map();
    segMap.set(1, {
      jobId: 1,
      epoch: engine.progressiveTracker.epoch,
      segmentId: ref1.segmentId,
      bufStart: 0,
      bufEnd: 4000,
      status: 'pending',
      text: '',
      invalidated: false,
      promise: null,
    });
    engine.progressiveTracker.entriesBySegment.set(ref1.segmentId, segMap);

    sttResponses.push({ text: 'Old chief complaint. Restart recording. New fever', latencyMs: 12, durationSec: 0.25 });
    await engine._processProgressive({
      jobId: 1,
      epoch: engine.progressiveTracker.epoch,
      workerEpoch: engine.workerEpoch,
      sessionId: engine.sessionId,
      mode: 'smart-fill',
      segmentId: ref1.segmentId,
      bufStart: 0,
      bufEnd: 4000,
      pcm: preAudio,
      hasOverlapPrefix: false,
    });

    // Post-RESTART audio (4000 samples) MUST survive in the reset timeline!
    assert.equal(
      engine.audioTimeline.getTotalRecordedSamples(),
      4000,
      'Inline RESTART must preserve audio recorded after job.bufEnd'
    );
    assert.equal(engine._postRestartCarriedText, 'New fever');
    assert.equal(engine.progressiveTracker.cursor?.bufStart, 0);

    // Finalizing decodes preserved post-restart audio and combines with carried text
    sttResponses.push({ text: 'for three days.', latencyMs: 15, durationSec: 0.25 });
    const stoppedRestart = await engine.stop({ emitResultEvent: false });
    assert.equal(stoppedRestart.transcript, 'New fever for three days.');

    // 3. Simultaneous click+voice STOP race during RecordingState.PROCESSING strips trailing "Stop recording."
    await engine.start({
      mode: 'smart-fill',
      backendUrl: 'http://127.0.0.1:8799',
      modelId: 'onnx-community/whisper-small',
    });
    const speechPcm = makeSpeechFrame(4000, 0.25, 440);
    const ref2 = engine.audioTimeline.appendFrame(speechPcm);
    const segMap2 = new Map();
    const job2Epoch = engine.progressiveTracker.epoch;
    segMap2.set(2, {
      jobId: 2,
      epoch: job2Epoch,
      segmentId: ref2.segmentId,
      bufStart: 0,
      bufEnd: 4000,
      status: 'pending',
      text: '',
      invalidated: false,
      promise: null,
    });
    engine.progressiveTracker.entriesBySegment.set(ref2.segmentId, segMap2);

    let resolveInFlight;
    engine._transcribePcmFn = () =>
      new Promise((resolve) => {
        resolveInFlight = resolve;
      });

    const progPromise = engine._processProgressive({
      jobId: 2,
      epoch: job2Epoch,
      workerEpoch: engine.workerEpoch,
      sessionId: engine.sessionId,
      mode: 'smart-fill',
      segmentId: ref2.segmentId,
      bufStart: 0,
      bufEnd: 4000,
      pcm: speechPcm,
      hasOverlapPrefix: false,
    });

    // User clicks Stop BEFORE progressive STT returns -> state transitions to PROCESSING!
    const stopPromise = engine.stop({ emitResultEvent: false });
    assert.equal(engine.session.state, RecordingState.PROCESSING);

    resolveInFlight({ text: 'Complaints: high grade fever. Stop recording.', latencyMs: 15, durationSec: 0.25 });
    await progPromise;
    const stopRes = await stopPromise;

    assert.equal(
      /stop recording/i.test(stopRes.transcript),
      false,
      `Literal "Stop recording." leaked into transcript: "${stopRes.transcript}"`
    );
    assert.match(stopRes.transcript, /Complaints: high grade fever/i);
  });

  it('keeps offscreen.js & mic-setup.js host bundles free of @huggingface/transformers ML runtime', () => {
    const offscreenDist = path.join(ROOT, 'extension/dist/chrome/offscreen/offscreen.js');
    const micSetupDist = path.join(ROOT, 'extension/dist/chrome/onboarding/mic-setup.js');
    if (fs.existsSync(offscreenDist) && fs.existsSync(micSetupDist)) {
      for (const filePath of [offscreenDist, micSetupDist]) {
        const stat = fs.statSync(filePath);
        const content = fs.readFileSync(filePath, 'utf8');
        assert.ok(stat.size < 500 * 1024, `${path.basename(filePath)} bloated to ${stat.size} bytes`);
        assert.equal(content.includes('AutomaticSpeechRecognitionPipeline'), false);
        assert.equal(content.includes('@huggingface/transformers'), false);
      }
    }
  });
});

describe('Major 9 & 10: Ops Configs, Auth Telemetry Persistence, /admin Pagination & v1.2.0 Manifests', () => {
  it('persists model_profile & runtime_backend in handleLogin and preserves them across token refresh', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oosai-auth-telemetry-'));
    const app = createBackendServer({
      port: 0,
      dataDir: tmpDir,
      modelsDir: path.join(tmpDir, 'models'),
      dbPath: path.join(tmpDir, 'test.sqlite'),
      seedDemoUsers: true,
    });
    fs.mkdirSync(path.join(tmpDir, 'models'), { recursive: true });
    await app.start();
    const baseUrl = `http://127.0.0.1:${app.server.address().port}`;

    try {
      const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
      const publicKeyJwk = publicKey.export({ format: 'jwk' });
      const deviceId = `ws-${crypto.randomUUID()}`;
      const browserFingerprint = `fp-${crypto.randomUUID()}`;

      const nonce = 'nonce-telemetry-test';
      const sig = crypto.sign('sha256', Buffer.from(`${deviceId}:${nonce}`, 'utf8'), {
        key: privateKey,
        dsaEncoding: 'ieee-p1363',
      });

      const loginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'dr.sharma',
          password: 'Password@123',
          deviceId,
          workstationName: 'OPD-Room-1',
          browserFamily: 'chrome',
          browserVersion: '132.0',
          browserFingerprint,
          extensionId: 'test-ext',
          extensionVersion: '1.2.0',
          modelProfile: 'pro-webgpu-fp16',
          runtimeBackend: 'webgpu',
          enrollmentKey: app.config.workstationEnrollmentKey,
          publicKeyJwk,
          attestationNonce: nonce,
          attestationSignature: sig.toString('base64'),
        }),
      });
      assert.equal(loginRes.status, 200);
      const loginData = await loginRes.json();
      assert.equal(loginData.device.modelProfile, 'pro-webgpu-fp16');
      assert.equal(loginData.device.runtimeBackend, 'webgpu');

      // Verify persisted directly in SQLite devices table
      const devRow = app.db
        .prepare('SELECT model_profile, runtime_backend FROM devices WHERE device_id = ?')
        .get(deviceId);
      assert.equal(devRow.model_profile, 'pro-webgpu-fp16');
      assert.equal(devRow.runtime_backend, 'webgpu');

      // Verify refresh preserves telemetry on device response
      const refRes = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          refreshToken: loginData.refreshToken,
          deviceId,
          browserFingerprint,
        }),
      });
      assert.equal(refRes.status, 200);
      const refData = await refRes.json();
      assert.equal(refData.device.modelProfile, 'pro-webgpu-fp16');
      assert.equal(refData.device.runtimeBackend, 'webgpu');
    } finally {
      await app.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('verifies install.sh packs copy, nginx /_internal_models/ headers + 4g cache, env docs, /admin pagination & v1.2.0 manifests', () => {
    const installSh = fs.readFileSync(path.join(ROOT, 'deploy/install.sh'), 'utf8');
    assert.match(installSh, /backend\/data\/packs/, 'deploy/install.sh non-rsync loop must copy backend/data/packs');

    const nginxConf = fs.readFileSync(path.join(ROOT, 'deploy/nginx/oosai-lite.conf'), 'utf8');
    assert.match(nginxConf, /max_size=4g/);
    assert.match(nginxConf, /location\s+\/_internal_models\//);
    assert.match(nginxConf, /etag\s+off;/);
    assert.match(nginxConf, /\$upstream_http_etag/);
    assert.match(nginxConf, /\$upstream_http_access_control_allow_origin/);
    assert.match(nginxConf, /\$upstream_http_access_control_expose_headers/);
    assert.match(nginxConf, /\$upstream_http_vary/);
    const internalBlock = nginxConf.match(/location\s+\/_internal_models\/\s*\{[\s\S]*?\n\s*\}/)?.[0] || '';
    assert.equal(
      /add_header\s+Cache-Control\b/i.test(internalBlock),
      false,
      'location /_internal_models/ must NOT duplicate Cache-Control (Nginx inherits it natively across X-Accel-Redirect)'
    );

    const envExample = fs.readFileSync(path.join(ROOT, 'deploy/oosai-lite.env.example'), 'utf8');
    assert.match(envExample, /OOSAI_NGINX_ACCEL_PREFIX/);
    assert.match(envExample, /OOSAI_MODEL_PROFILE/);

    const adminDashboard = fs.readFileSync(path.join(ROOT, 'backend/src/adminDashboard.js'), 'utf8');
    assert.equal(adminDashboard.includes('.slice(0, 200)'), false, '/admin rules table must not truncate with .slice(0, 200)');
    assert.match(adminDashboard, /TERM_RULES_PAGE_SIZE\s*=\s*100/);
    assert.match(adminDashboard, /btnTermRulesPrev/);
    assert.match(adminDashboard, /btnTermRulesNext/);
    assert.match(adminDashboard, /termRulesPageInfo/);
    assert.match(adminDashboard, /'Showing '\s*\+\s*startNum/);

    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    for (const browser of ['chrome', 'firefox', 'safari']) {
      const manifest = JSON.parse(
        fs.readFileSync(path.join(ROOT, `extension/manifests/manifest.${browser}.json`), 'utf8')
      );
      assert.equal(manifest.version, pkg.version, `manifest.${browser}.json version must match package.json (${pkg.version})`);
    }
  });

  it('paginates /api/v1/terminology/packs live with limit=100 & offset=0/100 across >120 seeded rules', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oosai-admin-page-test-'));
    const app = createBackendServer({
      port: 0,
      dataDir: tmpDir,
      modelsDir: path.join(tmpDir, 'models'),
      dbPath: path.join(tmpDir, 'test.sqlite'),
      seedDemoUsers: true,
    });
    fs.mkdirSync(path.join(tmpDir, 'models'), { recursive: true });
    await app.start();
    const baseUrl = `http://127.0.0.1:${app.server.address().port}`;

    try {
      // Login as admin to get Bearer JWT
      const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
      const publicKeyJwk = publicKey.export({ format: 'jwk' });
      const deviceId = `ws-admin-${crypto.randomUUID()}`;
      const browserFingerprint = `fp-admin-${crypto.randomUUID()}`;
      const nonce = 'nonce-page-test';
      const sig = crypto.sign('sha256', Buffer.from(`${deviceId}:${nonce}`, 'utf8'), {
        key: privateKey,
        dsaEncoding: 'ieee-p1363',
      });
      const loginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'admin',
          password: 'Admin@123',
          deviceId,
          workstationName: 'IT-ADMIN-01',
          browserFamily: 'chrome',
          browserVersion: '132.0',
          browserFingerprint,
          extensionId: 'admin-ui',
          extensionVersion: '1.2.0',
          enrollmentKey: app.config.workstationEnrollmentKey,
          publicKeyJwk,
          attestationNonce: nonce,
          attestationSignature: sig.toString('base64'),
        }),
      });
      assert.equal(loginRes.status, 200);
      const { accessToken } = await loginRes.json();

      // Seed 125 rules into custom-hospital pack directly
      const insertStmt = app.db.prepare(
        `INSERT OR IGNORE INTO terminology_rules (pack_key, rule_type, from_phrase, to_phrase, phonetic_key, context_hints_json, status, source, updated_at)
         VALUES ('custom-hospital', 'exact', ?, ?, '', '[]', 'active', 'test', ?)`
      );
      const nowIso = new Date().toISOString();
      for (let i = 1; i <= 125; i++) {
        const tag = String(i).padStart(3, '0');
        insertStmt.run(`spoken phrase ${tag}`, `corrected term ${tag}`, nowIso);
      }

      const authHeaders = {
        Authorization: `Bearer ${accessToken}`,
        'X-OOSAI-Device-Id': deviceId,
        'X-OOSAI-Browser-Fingerprint': browserFingerprint,
      };
      const p1Res = await fetch(
        `${baseUrl}/api/v1/terminology/packs?packKey=custom-hospital&limit=100&offset=0`,
        { headers: authHeaders }
      );
      assert.equal(p1Res.status, 200);
      const p1 = await p1Res.json();
      assert.ok(p1.totalRules >= 125, `Expected >=125 totalRules, got ${p1.totalRules}`);
      assert.equal(p1.rules.length, 100, 'Page 1 must return exactly 100 rules');
      assert.equal(p1.limit, 100);
      assert.equal(p1.offset, 0);

      const p2Res = await fetch(
        `${baseUrl}/api/v1/terminology/packs?packKey=custom-hospital&limit=100&offset=100`,
        { headers: authHeaders }
      );
      assert.equal(p2Res.status, 200);
      const p2 = await p2Res.json();
      assert.equal(p2.totalRules, p1.totalRules);
      assert.equal(p2.rules.length, p1.totalRules - 100, 'Page 2 must return remaining rules');
      assert.equal(p2.offset, 100);
      // Ensure zero overlap between page 1 and page 2 rule IDs
      const p1Ids = new Set(p1.rules.map((r) => r.id));
      assert.equal(p2.rules.some((r) => p1Ids.has(r.id)), false, 'Page 1 and Page 2 must be disjoint');
    } finally {
      await app.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
