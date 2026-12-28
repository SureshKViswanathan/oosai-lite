import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import {
  CLINICAL_ANCHOR_FORMS,
  createFormularyMatcher,
  indianPhoneticDistance,
  normalizeFormularyEntry,
} from '../../shared/formularyMatcher.js';
import {
  apply,
  buildSpecialtyWhisperPrompt,
  buildTerminologyIndex,
  refineText,
  refineTranscriptLocally,
  runTerminologyEngine,
} from '../../shared/terminologyEngine.js';
import { DEFAULT_TERM_CORRECTIONS, applyTermCorrections } from '../../shared/termCorrections.js';
import { generateFormularyData } from '../../scripts/generate-indian-formulary.mjs';
import { createBackendServer } from '../../backend/src/server.js';
import { verifyAuditChain } from '../../backend/src/audit.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const PACK_PATH = path.join(ROOT, 'backend', 'data', 'packs', 'indian-formulary-v2.json');

const PACK_RAW = fs.readFileSync(PACK_PATH, 'utf8');
const PACK = JSON.parse(PACK_RAW);
const MATCHER = createFormularyMatcher(PACK.entries);

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createEcdsaKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const publicKeyJwk = publicKey.export({ format: 'jwk' });
  const sign = (message) =>
    crypto.sign('sha256', Buffer.from(message, 'utf8'), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64');
  return { publicKeyJwk, sign };
}

async function enrollWorkstation(baseUrl, deviceId = 'ws-form-1') {
  const kp = createEcdsaKeyPair();
  const fp = `fp-${deviceId}`;
  const nonce = `n-${Date.now()}-${Math.random()}`;
  const res = await fetch(`${baseUrl}/api/v1/auth/device`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      deviceId,
      workstationName: 'OPD-PULMO-01',
      browserFamily: 'Chrome',
      browserVersion: '136.0',
      browserFingerprint: fp,
      publicKeyJwk: kp.publicKeyJwk,
      enrollmentKey: 'ONEHEALTH-INTRANET-2026',
      attestationNonce: nonce,
      attestationSignature: kp.sign(`${deviceId}:${nonce}`),
    }),
  });
  const data = await res.json();
  assert.equal(res.status, 200);
  return {
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${data.accessToken}`,
      'X-OOSAI-Device-Id': deviceId,
      'X-OOSAI-Browser-Fingerprint': fp,
      'X-OOSAI-Browser': 'Chrome/136.0',
    },
  };
}

async function loginAdmin(baseUrl, deviceId = 'adm-form-1') {
  const fp = `fp-${deviceId}`;
  const res = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: 'admin',
      password: 'Admin@123',
      deviceId,
      workstationName: 'IT-ADMIN-FORMULARY',
      browserFamily: 'Chrome',
      browserVersion: '136.0',
      browserFingerprint: fp,
      enrollmentKey: 'ONEHEALTH-INTRANET-2026',
    }),
  });
  const data = await res.json();
  assert.equal(res.status, 200);
  return {
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${data.accessToken}`,
      'X-OOSAI-Device-Id': deviceId,
      'X-OOSAI-Browser-Fingerprint': fp,
      'X-OOSAI-Browser': 'Chrome/136.0',
    },
  };
}

describe('Offline Indian Pharmacy Brand Formulary Pack (v2.0)', () => {
  it('ships >= 5,000 deduplicated authentic Indian brands in < 1.5 MB deterministic JSON', () => {
    const byteSize = Buffer.byteLength(PACK_RAW, 'utf8');
    assert.ok(PACK.entries.length >= 5000, `Expected >= 5000 entries, got ${PACK.entries.length}`);
    assert.ok(byteSize < 1.5 * 1024 * 1024, `Expected < 1.5 MB, got ${(byteSize / 1024 / 1024).toFixed(2)} MB`);

    // Determinism check
    const regenerated = generateFormularyData();
    assert.equal(regenerated.count, PACK.entries.length);
    assert.deepEqual(regenerated.entries[0], PACK.entries[0]);
    assert.deepEqual(regenerated.entries[regenerated.entries.length - 1], PACK.entries[PACK.entries.length - 1]);

    // Deduplication + schema check
    const seen = new Set();
    const formSet = new Set(CLINICAL_ANCHOR_FORMS.FORMS);
    const brandSet = new Set();
    for (const e of PACK.entries) {
      assert.ok(e.brand && typeof e.brand === 'string');
      assert.ok(typeof e.generic === 'string');
      assert.ok(formSet.has(e.form), `Invalid form "${e.form}" on "${e.brand}"`);
      assert.ok(Array.isArray(e.strengths));
      assert.ok(typeof e.specialty === 'string' && e.specialty.length > 0);
      assert.ok(e.lasaGroup === null || typeof e.lasaGroup === 'string');
      assert.ok(Array.isArray(e.aliases));
      const key = `${e.brand.toLowerCase()}|${e.form}`;
      assert.ok(!seen.has(key), `Duplicate formulary entry: ${key}`);
      seen.add(key);
      brandSet.add(e.brand.toLowerCase());
    }

    // Must explicitly include every required Indian OP flagship brand
    const requiredBrands = [
      'Foracort', 'Asthalin', 'Montek LC', 'Flomist', 'Budecort', 'Duolin', 'Levolin', 'Seroflo',
      'Deriphyllin', 'Allegra', 'Ascoril', 'Mucomix', 'Nasivion', 'Glycomet GP1', 'Glycomet GP2',
      'Telma 40', 'Telma AM', 'Telma H', 'Ecosprin 75', 'Atorva', 'Rozavel', 'Concor', 'Cilacar',
      'Forxiga', 'Janumet', 'Mixtard', 'Lantus', 'Pan-D', 'Pan 40', 'Razo-D', 'Dolo 650', 'Calpol',
      'Augmentin 625', 'Azee 500', 'Ciplox', 'Monocef', 'Taxim-O', 'Zerodol-SP', 'Shelcal 500',
      'Neurobion Forte', 'Limcee', 'Becosules',
    ];
    for (const req of requiredBrands) {
      assert.ok(brandSet.has(req.toLowerCase()), `Missing required Indian OP brand "${req}"`);
    }

    assert.equal(MATCHER.size, PACK.entries.length);
    const topPulmo = MATCHER.getTopPromptTerms('pulmonology', 20);
    assert.equal(topPulmo.length, 20);
    assert.ok(topPulmo.includes('Foracort'));
    assert.ok(topPulmo.includes('Asthalin'));
  });
});

describe('Context-Anchor Phonetic Indian Drug Formulary Matcher', () => {
  it('achieves 100% accuracy on the exact hospital asthma/rhinitis test transcript and multi-word acoustic splits', () => {
    const hospitalRaw =
      'Cardiovascular system, S1S2H, normal no murmurs. Respiratory system bilateral air entry equal, scattered wheeze. ' +
      'Start photocaut 200 rotacaps one cap twice daily. Prescribe Asthylene Inhaler 2 puffs SOS. ' +
      'Start flow mist nasal spray two sprays once daily. Continue tablet montec lc one tab HS.';

    const res = refineTranscriptLocally(hospitalRaw, { formularyMatcher: MATCHER });
    assert.match(res.text, /S1 S2 heard/);
    assert.match(res.text, /Start Foracort 200 rotacaps/);
    assert.match(res.text, /Prescribe Asthalin Inhaler 2 puffs SOS/);
    assert.match(res.text, /Start Flomist nasal spray/);
    assert.match(res.text, /Continue tablet Montek LC one tab HS/);
    assert.ok(res.formularyApplied.length >= 4);
    assert.equal(res.formularySuggestions.length, 0);

    // Garbled dosage-form & frequency anchors + multi-word splits
    const c1 = MATCHER.matchText('Start for a court 200 rhota caps twice daily.');
    assert.equal(c1.text, 'Start Foracort 200 Rotacaps twice daily.');
    assert.equal(c1.text.slice(c1.applied[0].start, c1.applied[0].end), c1.applied[0].to);

    const c2 = MATCHER.matchText('Start as clean and halo 2 puffs as so as.');
    assert.equal(c2.text, 'Start Asthalin Inhaler 2 puffs SOS.');

    const c3 = MATCHER.matchText("Advise flow mist nasal's prey 2 sprays OD.");
    assert.equal(c3.text, 'Advise Flomist nasal spray 2 sprays OD.');

    const c4 = MATCHER.matchText('Start tablet montic in 1 tab HS.');
    assert.equal(c4.text, 'Start tablet Montek LC 1 tab HS.');

    // Indian-English exam/investigation exact term corrections
    const exam = applyTermCorrections(
      'Guard you vascular system as one has 200. Advise just extra be a view, absolute use in our full count, toutal s i g e. ' +
        'Diagnosis elegic rhinitis. Advise prince mouthorily after rotacaps.',
      DEFAULT_TERM_CORRECTIONS
    );
    assert.match(exam.text, /Cardiovascular system S1 S2/);
    assert.match(exam.text, /chest X-ray PA view/);
    assert.match(exam.text, /absolute eosinophil count/);
    assert.match(exam.text, /total serum IgE/);
    assert.match(exam.text, /allergic rhinitis/);
    assert.match(exam.text, /rinse mouth thoroughly/);
  });

  it('enforces 0% silent LASA flips, preserves numeric strengths, and never mutates unanchored ordinary prose', () => {
    // 1. ISMP LASA pairs MUST NEVER be auto-applied; emit Amber suggestions with isLasa: true
    const lasaCases = [
      'Start Tab Prednisolon 10 mg OD.',
      'Start Tab Metformine 500 mg BD.',
      'Prescribe Tab Celebreks 200 mg OD.',
      'Start Tab Hydroxyzyn 25 mg HS.',
      'Start Inj Dobutamin 250 mg IV.',
      'Start Inj Epinephrin 1 mg stat.',
      'Start Inj Humalogg 10 units before dinner.',
      'Continue Tab Lamisyl 250 mg OD.',
      'Continue Tab Zypreks 5 mg HS.',
    ];
    for (const sentence of lasaCases) {
      const r = MATCHER.matchText(sentence);
      assert.equal(r.text, sentence, `LASA safety violation: silently modified "${sentence}" -> "${r.text}"`);
      assert.equal(r.applied.length, 0);
      assert.ok(r.suggestions.length >= 1, `Expected Amber LASA suggestion for "${sentence}"`);
      assert.ok(r.suggestions[0].candidates.some((c) => c.isLasa === true));
      assert.equal(r.text.slice(r.suggestions[0].start, r.suggestions[0].end), r.suggestions[0].from);
    }

    // 2. Ordinary prose lacking clinical anchors is NEVER touched
    const proseCases = [
      'The flow mist over the valley cleared before sunrise.',
      'He appeared for a court hearing regarding medical leave.',
      'Please keep the ward as clean as possible during rounds.',
      'Continue normal diet and regular exercise every morning.',
      'Advise rest, warm saline gargles, and plenty of oral fluids.',
      'Start nebulization with normal saline twice daily.',
      'Stop smoking immediately and monitor home blood pressure.',
    ];
    for (const sentence of proseCases) {
      const r = MATCHER.matchText(sentence);
      assert.equal(r.text, sentence, `False positive on ordinary prose: "${sentence}" -> "${r.text}"`);
      assert.equal(r.applied.length, 0);
      assert.equal(r.suggestions.length, 0);
    }

    // 3. Exact Indian brands & numeric strength boundaries are preserved cleanly
    const exactCase = 'Start Tab Glycomet GP1 before breakfast and Telma 40 OD and Augmentin 625 BD.';
    const exactRes = MATCHER.matchText(exactCase);
    assert.equal(exactRes.text, exactCase);
    assert.equal(exactRes.applied.length, 0);

    // 4. Acoustic distance sanity checks
    assert.ok(indianPhoneticDistance('flow mist', 'Flomist') === 0);
    assert.ok(indianPhoneticDistance('for a court', 'Foracort') === 0);
    assert.ok(indianPhoneticDistance('photocaut', 'Foracort') < 0.15);
    assert.ok(indianPhoneticDistance('Asthylene', 'Asthalin') < 0.08);
    assert.ok(indianPhoneticDistance('Dolo', 'Foracort') > 0.5);
    assert.equal(normalizeFormularyEntry({ brand: 'Foracort', form: 'rotacap', strengths: '100|200' }).form, 'rotacaps');
  });

  it('guards potency vs volume doses and accurately resolves en-IN held-out phonetic variants', () => {
    // Critical potency safety guard: azithrom 500mg MUST NEVER silently rewrite to Acitrom (anticoagulant 1-4mg!)
    const acitromGuard = MATCHER.matchText('Prescribe tablet azithrom 500 mg once daily.', { specialty: 'pulmonology' });
    assert.ok(!/acitrom/i.test(acitromGuard.text), `Lethal potency mismatch: "${acitromGuard.text}"`);

    // Attached volume unit ("5ml") must NOT trigger potency mismatch penalty
    const volRes = MATCHER.matchText('Start syrup calpal 5ml SOS and syrup undem 4 ml before food.', { specialty: 'pediatrics' });
    assert.match(volRes.text, /\bCalpol 5ml\b/);
    assert.match(volRes.text, /\bOndem 4 ml\b/);

    // Post-nasal final stop reduction ("amlokine" / "amylokine" -> Amlokind, beating Amlopin)
    const amloRes = MATCHER.matchText('Start tablet amlokine 5 mg once daily and tablet rosuvers 10 mg at bedtime.', { specialty: 'cardiology' });
    assert.match(amloRes.text, /\bAmlokind 5 mg\b/);
    assert.match(amloRes.text, /\bRosuvas 10 mg\b/);

    // Word-final unreleased stop confusion ("betal up 25mg" -> Betaloc, beating Betacap)
    const betaRes = MATCHER.matchText('Continue tablet clopel at 75mg once daily and tablet betal up 25mg twice daily.', { specialty: 'cardiology' });
    assert.match(betaRes.text, /\bClopilet 75mg\b/);
    assert.match(betaRes.text, /\bBetaloc 25mg\b/);

    // Cross-word geminate consonant collapse + aspirated bilabial ("Phantose DSR" -> Pantocid DSR)
    const pantoRes = MATCHER.matchText('Start Capsule Phantose DSR before breakfast and Tablet Meftal Spaz SOS for pain.', { specialty: 'gastroenterology' });
    assert.match(pantoRes.text, /\bPantocid DSR\b/);
    assert.match(pantoRes.text, /\bMeftal Spas\b/);

    // Initial Z preservation ("Ziffy" -> Zifi, not Cefi) and leading "4 -> for" ("4 core" -> Foracort)
    const zifiRes = MATCHER.matchText('Start syrup Ziffy 100 mg twice daily.', { specialty: 'pediatrics' });
    assert.match(zifiRes.text, /\bZifi 100 mg\b/);
    const fourRes = MATCHER.matchText('Start 4 core 200 rotocaps twice daily.', { specialty: 'pulmonology' });
    assert.match(fourRes.text, /\bForacort 200 Rotacaps\b/);
  });

  it('protects generic INN drug names, drug classes, clinical prose, radiology dimensions, and cross-region spine levels from false rewrites', () => {
    const idx = buildTerminologyIndex(null, { formularyMatcher: MATCHER });

    // Generic INN prescriptions & drug classes MUST NEVER silently rewrite into proprietary brand names
    const protectedSentences = [
      'Start antacid syrup 10 ml before food.',
      'Continue pantoprazole 40 mg before breakfast.',
      'Start azithromycin 500 mg once daily.',
      'Start telmisartan 40 mg once daily.',
      'Start clopidogrel 75 mg once daily.',
      // Stage 1B clinical prose & radiology dimension safety guards
      'Switch from syrup to tablets after discharge.',
      'Switch from syrup to tablets once daily.',
      'SpO2 started to drop to 88 percent.',
      'Blood pressure began to drop after nitroglycerin.',
      'Patient is allergic to drops and sensitive to sprays.',
      'Patient unable to spray nasal medication properly.',
      'Converted to capsules once fever subsided.',
      'CT chest shows mass 12 x 15 at right lower lobe.',
      'Lesion 2 x 10 at apex of lung.',
      'Heart rate 70-80 at rest.',
      'Take 5-10 daily for three days.',
    ];
    for (const s of protectedSentences) {
      const r = runTerminologyEngine(s, idx, { formularyMatcher: MATCHER, specialty: 'general-medicine' });
      assert.equal(r.text, s, `Clinical safety false rewrite: "${s}" -> "${r.text}"`);
    }

    // Positive Stage 1B clinical normalization (valid dosing / FDC / spine / stutter / auscultation cases)
    assert.equal(
      runTerminologyEngine('Prescribe Asthalin Inhaler to puffs SOS.', idx, { formularyMatcher: MATCHER }).text,
      'Prescribe Asthalin Inhaler 2 puffs SOS.'
    );
    assert.equal(
      runTerminologyEngine('Prescribe Asthalin Inhaler to Pops SOS and Levolin Inhaler 2 POS SOS.', idx, { formularyMatcher: MATCHER }).text,
      'Prescribe Asthalin Inhaler 2 puffs SOS and Levolin Inhaler 2 puffs SOS.'
    );
    assert.equal(
      runTerminologyEngine('Continue Tablet Janumet 50-500 twice daily.', idx, { formularyMatcher: MATCHER }).text,
      'Continue Tablet Janumet 50/500 twice daily.'
    );
    assert.equal(
      runTerminologyEngine('MRI shows T9 L1 disc herniation and L4-liter 5-disc bulge.', idx, { formularyMatcher: MATCHER }).text,
      'MRI shows T9-L1 disc herniation and L4-L5 disc bulge.'
    );
    assert.equal(
      runTerminologyEngine('Post PCI follow up, S1, S2 herd, normal, cholethiasis ruled out.', idx, { formularyMatcher: MATCHER }).text,
      'Post PCI follow up, S1 S2 heard, normal, cholelithiasis ruled out.'
    );
    assert.equal(
      runTerminologyEngine('No no no chest pain.', idx, { formularyMatcher: MATCHER }).text,
      'No chest pain.'
    );
    // Glued unit tokens ("40mg"), spoken full units ("micrograms"), and colon after form prefix ("tablet:")
    assert.match(
      MATCHER.matchText('Continue tablet: Theronome 50 micrograms empty stomach.', { specialty: 'diabetology' }).text,
      /\bThyronorm 50 micrograms\b/
    );
    assert.match(
      MATCHER.matchText('Start capsule fan 40mg once daily.', { specialty: 'pediatrics' }).text,
      /\bPan 40mg\b/
    );

    // Production buildSpecialtyWhisperPrompt actually includes formularyPromptTerms when provided
    const mockBundle = {
      packs: [{ packKey: 'general-medicine', displayName: 'General Medicine', enabled: true, promptTerms: ['SpO2', 'HbA1c'] }],
    };
    const prompt = buildSpecialtyWhisperPrompt(mockBundle, ['general-medicine'], [], 560, {
      formularyPromptTerms: MATCHER.getTopPromptTerms('pulmonology', 20),
    });
    assert.ok(prompt.includes('Foracort') && prompt.includes('Flomist') && prompt.includes('Asthalin'));
  });

  it('meets < 5 ms per-utterance latency budget on the full 5,000+ brand formulary', () => {
    const utterances = [
      'Start photocaut 200 rotacaps twice daily.',
      'Prescribe Asthylene Inhaler 2 puffs SOS.',
      'Start flow mist nasal spray two sprays OD.',
      'Continue tablet montec lc one tab HS.',
      'Start Tab augmenton 625 twice daily for five days.',
      'Advise Cap pan dee before breakfast daily.',
      'Continue Tab telma 40 once daily in the morning.',
      'Start Tab zerodole sp twice daily after food.',
    ];
    // Warm up V8 JIT across all utterance shapes before timing
    for (const u of utterances) {
      MATCHER.matchText(u);
    }

    const times = [];
    for (let round = 0; round < 5; round++) {
      for (const u of utterances) {
        const r = MATCHER.matchText(u);
        times.push(r.elapsedMs);
      }
    }
    times.sort((a, b) => a - b);
    const p95 = times[Math.floor(times.length * 0.95)];
    const mean = times.reduce((s, v) => s + v, 0) / times.length;
    const p95BudgetMs = process.env.CI ? 15 : 5;
    assert.ok(mean < 5, `Mean latency ${mean.toFixed(2)}ms exceeded 5ms budget`);
    assert.ok(p95 < p95BudgetMs, `P95 latency ${p95.toFixed(2)}ms exceeded ${p95BudgetMs}ms budget`);
  });

  it('integrates cleanly with terminologyEngine apply(), refineText(), and buildTerminologyIndex()', () => {
    const idx = buildTerminologyIndex(null, { formularyMatcher: MATCHER });
    const r1 = runTerminologyEngine('S1S2H normal. Start photocaut 200 rotacaps BD.', idx);
    assert.match(r1.text, /S1 S2 heard/);
    assert.match(r1.text, /Foracort 200 rotacaps/);
    assert.ok(r1.formularyApplied.length >= 1);

    const pulmoEntries = PACK.entries.filter((e) => e.specialty === 'pulmonology');
    const r2 = refineText('Prescribe Asthylene Inhaler 2 puffs SOS.', { formularyEntries: pulmoEntries });
    assert.equal(r2.text, 'Prescribe Asthalin Inhaler 2 puffs SOS.');

    const r3 = apply('Start flow mist nasal spray OD.', { formularyMatcher: MATCHER });
    assert.equal(r3.text, 'Start Flomist nasal spray OD.');
    assert.equal(r3.formularyApplied.length, 1);
  });
});

describe('Backend Indian Drug Formulary APIs, ETag 304, CSV/JSON Import & Zero-Audio 415', () => {
  it('serves ETag-cached /api/v1/formulary/pack, specialty filter, admin JSON/CSV import, PHI/LASA guards, and HTTP 415', async () => {
    const tmp = makeTmpDir('oosai-form-api-');
    const app = createBackendServer({
      port: 0,
      host: '127.0.0.1',
      dbPath: path.join(tmp, 'test.sqlite'),
      seedDemoUsers: true,
      jwtSecret: 'test-formulary-secret-1234567890abcdef',
      enrollmentKey: 'ONEHEALTH-INTRANET-2026',
    });

    const { url } = await app.start();
    try {
      const ws = await enrollWorkstation(url, 'ws-form-api-1');
      const adm = await loginAdmin(url, 'adm-form-api-1');

      // 1. Unauthenticated access rejected
      const unauth = await fetch(`${url}/api/v1/formulary/pack`);
      assert.equal(unauth.status, 401);

      // 2. Workstation fetches full offline pack with strong ETag
      const packRes = await fetch(`${url}/api/v1/formulary/pack`, { headers: ws.headers });
      assert.equal(packRes.status, 200);
      const etag = packRes.headers.get('etag');
      assert.ok(etag && etag.startsWith('"oosai-formulary-'));
      const packData = await packRes.json();
      assert.ok(packData.count >= 5000);
      assert.equal(packData.entries.length, packData.count);

      // 3. If-None-Match -> 304 Not Modified
      const notMod = await fetch(`${url}/api/v1/formulary/pack`, {
        headers: { ...ws.headers, 'If-None-Match': etag },
      });
      assert.equal(notMod.status, 304);

      // 4. Optional ?specialty=pulmonology filter + independent ETag
      const pulmoRes = await fetch(`${url}/api/v1/formulary/pack?specialty=pulmonology`, { headers: ws.headers });
      assert.equal(pulmoRes.status, 200);
      const pulmoData = await pulmoRes.json();
      assert.ok(pulmoData.count > 50 && pulmoData.count < packData.count);
      assert.ok(pulmoData.entries.every((e) => e.specialty === 'pulmonology'));

      // 5. Non-admin workstation CANNOT import formulary
      const forbid = await fetch(`${url}/api/v1/formulary/import`, {
        method: 'POST',
        headers: ws.headers,
        body: JSON.stringify({ entries: [{ brand: 'HospTest', generic: 'Test', form: 'tablet' }] }),
      });
      assert.equal(forbid.status, 403);

      // 6. Admin JSON import adds custom brand, auto-tags LASA, rejects PHI row, and bumps ETag/version
      const impJson = await fetch(`${url}/api/v1/formulary/import`, {
        method: 'POST',
        headers: adm.headers,
        body: JSON.stringify({
          entries: [
            { brand: 'OneHealthResp 200', generic: 'Budesonide + Formoterol', form: 'rotacaps', strengths: ['200'], specialty: 'pulmonology' },
            { brand: 'Prednisolone', generic: 'Prednisolone Custom', form: 'tablet', strengths: ['10'], specialty: 'general-medicine' },
            { brand: 'Mr. Rajesh Kumar', generic: 'UHID 9876543210', form: 'tablet', specialty: 'general-medicine' },
          ],
        }),
      });
      assert.equal(impJson.status, 200);
      const impData = await impJson.json();
      assert.equal(impData.importedCount, 2);
      assert.equal(impData.skippedPhiCount, 1);
      assert.equal(impData.lasaFlaggedCount, 1);
      assert.ok(impData.etag !== etag);

      // 7. Admin raw CSV upload (`text/csv`) works too
      const impCsv = await fetch(`${url}/api/v1/formulary/import`, {
        method: 'POST',
        headers: { ...adm.headers, 'Content-Type': 'text/csv' },
        body: 'brand,generic,form,strengths,specialty\nCardioShield 40,Telmisartan,tablet,40,cardiology\n',
      });
      assert.equal(impCsv.status, 200);
      const csvData = await impCsv.json();
      assert.equal(csvData.importedCount, 1);

      // 8. Admin search finds newly imported brand
      const searchRes = await fetch(`${url}/api/v1/formulary/search?q=OneHealthResp`, { headers: adm.headers });
      assert.equal(searchRes.status, 200);
      const searchData = await searchRes.json();
      assert.equal(searchData.total, 1);
      assert.equal(searchData.entries[0].brand, 'OneHealthResp 200');
      assert.equal(searchData.entries[0].source, 'hospital');

      // 9. Zero-Audio Policy HTTP 415 AUDIO_FORBIDDEN permanently enforced!
      const audioRes = await fetch(`${url}/api/v1/formulary/import`, {
        method: 'POST',
        headers: { ...adm.headers, 'Content-Type': 'audio/wav' },
        body: Buffer.from('RIFF....WAVE'),
      });
      assert.equal(audioRes.status, 415);
      const audioJson = await audioRes.json();
      assert.equal(audioJson.code, 'AUDIO_FORBIDDEN');

      // 10. Audit hash chain remains 100% valid
      const chain = verifyAuditChain(app.db);
      assert.equal(chain.valid, true);
    } finally {
      await app.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
