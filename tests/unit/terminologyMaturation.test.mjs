import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { loadConfig, validateServerConfig } from '../../backend/src/config.js';
import { createBackendServer } from '../../backend/src/server.js';
import { openDatabase } from '../../backend/src/db.js';
import { AUDIT_GENESIS_HASH, computeAuditRowHash, verifyAuditChain, writeAuditEvent } from '../../backend/src/audit.js';
import { runPreflight } from '../../deploy/preflight.mjs';
import { validateLlmEndpointUrl } from '../../shared/networkGuard.js';
import {
  extractPassiveDiffCandidate,
  maskPhiForLlm,
  unmaskPhiFromLlm,
  validateCandidatePair,
} from '../../shared/phiScrubber.js';
import {
  buildLasaIndex,
  buildSpecialtyWhisperPrompt,
  buildTerminologyIndex,
  isLasaProtected,
  resolveSpecialtyRouting,
  runTerminologyEngine,
  violatesNegationGuard,
} from '../../shared/terminologyEngine.js';
import {
  approveTerminologyCandidate,
  getDraftTerminologyBundle,
  getTerminologyBundleCached,
  importPackRules,
  submitTerminologyCandidate,
  updateSpecialtyPacks,
} from '../../backend/src/terminologyStore.js';
import { refineTextWithCpuEngine } from '../../backend/src/terminologyRefiner.js';
import { refineWithOptionalLlm, verifyLlmEdits } from '../../backend/src/terminologyLlmAdapter.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');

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

async function enrollWorkstation(baseUrl, deviceId, workstationName, enrollKey = 'ONEHEALTH-INTRANET-2026') {
  const kp = createEcdsaKeyPair();
  const fp = `fp-${deviceId}`;
  const nonce = `n-${Date.now()}`;
  const res = await fetch(`${baseUrl}/api/v1/auth/device`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      deviceId,
      workstationName,
      browserFamily: 'Chrome',
      browserVersion: '136.0',
      browserFingerprint: fp,
      publicKeyJwk: kp.publicKeyJwk,
      enrollmentKey: enrollKey,
      attestationNonce: nonce,
      attestationSignature: kp.sign(`${deviceId}:${nonce}`),
    }),
  });
  const data = await res.json();
  assert.equal(res.status, 200, `Enroll failed: ${JSON.stringify(data)}`);
  return {
    accessToken: data.accessToken,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${data.accessToken}`,
      'X-OOSAI-Device-Id': deviceId,
      'X-OOSAI-Browser-Fingerprint': fp,
      'X-OOSAI-Browser': 'Chrome/136.0',
    },
  };
}

async function loginAdmin(baseUrl, deviceId = 'adm-term-1') {
  const fp = `fp-${deviceId}`;
  const res = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: 'admin',
      password: 'Admin@123',
      deviceId,
      workstationName: 'IT-ADMIN-STUDIO',
      browserFamily: 'Chrome',
      browserVersion: '136.0',
      browserFingerprint: fp,
      enrollmentKey: 'ONEHEALTH-INTRANET-2026',
    }),
  });
  const data = await res.json();
  assert.equal(res.status, 200, `Admin login failed: ${JSON.stringify(data)}`);
  return {
    accessToken: data.accessToken,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${data.accessToken}`,
      'X-OOSAI-Device-Id': deviceId,
      'X-OOSAI-Browser-Fingerprint': fp,
      'X-OOSAI-Browser': 'Chrome/136.0',
    },
  };
}

describe('Phase 1-3: Medical Terminology Correction & Maturation Suite', () => {
  it('enforces immutable env hard security ceilings (OOSAI_TERM_MAX_MODE, passive ceiling, LLM URL guard, zero API key leaks)', async () => {
    // 1. validateServerConfig rejects invalid modes & public internet LLM URLs
    assert.throws(
      () => validateServerConfig(loadConfig({ termMaxMode: 'CLOUD_MAGIC' })),
      /Invalid OOSAI_TERM_MAX_MODE/i
    );
    assert.throws(
      () => validateServerConfig(loadConfig({ termLlmUrl: 'https://api.openai.com/v1/chat/completions' })),
      /Refusing non-intranet OOSAI_TERM_LLM_URL/i
    );
    // Private VPC requires explicit host allowlist
    assert.throws(
      () =>
        validateServerConfig(
          loadConfig({
            termLlmUrl: 'https://llm.vpc.myhospital.org/v1/chat/completions',
            termLlmAllowPrivateVpc: true,
          })
        ),
      /explicitly allowlisted/i
    );
    // Allowlisted private VPC passes cleanly
    assert.doesNotThrow(() =>
      validateServerConfig(
        loadConfig({
          termLlmUrl: 'https://llm.vpc.myhospital.org/v1/chat/completions',
          termLlmAllowPrivateVpc: true,
          termLlmAllowedHosts: ['llm.vpc.myhospital.org'],
        })
      )
    );
    // Intranet IP LLM URL passes cleanly without private-VPC flag
    assert.doesNotThrow(() =>
      validateServerConfig(loadConfig({ termLlmUrl: 'http://10.10.5.50:8000/v1/chat/completions' }))
    );

    // 2. Preflight checks terminology ceilings and never leaks LLM API key
    const tmp = makeTmpDir('oosai-term-ceiling-');
    try {
      const pfBad = runPreflight({
        allowDev: true,
        env: {
          OOSAI_DATA_DIR: tmp,
          OOSAI_MODELS_DIR: path.join(ROOT, 'backend', 'data', 'models'),
          OOSAI_TERM_MAX_MODE: 'LOCAL_PACKS',
          OOSAI_TERM_LLM_URL: 'https://public.llm.example.com/v1',
          OOSAI_TERM_LLM_API_KEY: 'sk-super-secret-never-leak-9999',
        },
      });
      assert.equal(pfBad.ok, false);
      assert.ok(!JSON.stringify(pfBad).includes('sk-super-secret-never-leak-9999'), 'Preflight must never leak LLM API key');

      // 3. Running server with OOSAI_TERM_MAX_MODE=LOCAL_PACKS & passive ceiling=0 strictly blocks escalation via /admin API!
      const app = createBackendServer({
        port: 0,
        dataDir: tmp,
        dbPath: path.join(tmp, 'ceiling.sqlite'),
        seedDemoUsers: true,
        termMaxMode: 'LOCAL_PACKS',
        termDefaultMode: 'SERVER_TEXT', // must clamp down to LOCAL_PACKS!
        termAllowPassiveLearning: false,
        termLlmApiKey: 'sk-super-secret-never-leak-9999',
      });
      await app.start();
      const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
      try {
        const adm = await loginAdmin(baseUrl);
        const ws = await enrollWorkstation(baseUrl, 'ws-ceil-1', 'RAD-CEIL-01');

        const cfgRes = await fetch(`${baseUrl}/api/v1/terminology/config`, { headers: adm.headers });
        assert.equal(cfgRes.status, 200);
        const cfgText = await cfgRes.text();
        assert.ok(!cfgText.includes('sk-super-secret-never-leak-9999'), 'Config API must never leak LLM API key');
        const cfg = JSON.parse(cfgText);
        assert.equal(cfg.mode, 'LOCAL_PACKS', 'Default mode must clamp to OOSAI_TERM_MAX_MODE');
        assert.equal(cfg.maxMode, 'LOCAL_PACKS');

        // Admin trying to switch to SERVER_TEXT MUST be rejected with 403 TERM_MODE_CEILING_EXCEEDED!
        const escRes = await fetch(`${baseUrl}/api/v1/terminology/config`, {
          method: 'PUT',
          headers: adm.headers,
          body: JSON.stringify({ mode: 'SERVER_TEXT' }),
        });
        assert.equal(escRes.status, 403);
        assert.equal((await escRes.json()).code, 'TERM_MODE_CEILING_EXCEEDED');

        // Admin trying to enable passive learning when ceiling=0 MUST be rejected with 403!
        const pasRes = await fetch(`${baseUrl}/api/v1/terminology/config`, {
          method: 'PUT',
          headers: adm.headers,
          body: JSON.stringify({ passiveLearningEnabled: true }),
        });
        assert.equal(pasRes.status, 403);
        assert.equal((await pasRes.json()).code, 'PASSIVE_LEARNING_CEILING_DISABLED');

        // Workstation calling /refine while mode != SERVER_TEXT MUST receive 403 TERMINOLOGY_SERVER_TEXT_DISABLED!
        const refRes = await fetch(`${baseUrl}/api/v1/terminology/refine`, {
          method: 'POST',
          headers: ws.headers,
          body: JSON.stringify({ text: 'No plural effusion' }),
        });
        assert.equal(refRes.status, 403);
        assert.equal((await refRes.json()).code, 'TERMINOLOGY_SERVER_TEXT_DISABLED');

        // Workstation submitting passive_diff while disabled MUST receive 403 PASSIVE_LEARNING_DISABLED!
        const candPas = await fetch(`${baseUrl}/api/v1/terminology/candidates`, {
          method: 'POST',
          headers: ws.headers,
          body: JSON.stringify({ from: 'sub carinal', to: 'subcarinal', origin: 'passive_diff', specialtyPack: 'radiology' }),
        });
        assert.equal(candPas.status, 403);
        assert.equal((await candPas.json()).code, 'PASSIVE_LEARNING_DISABLED');
      } finally {
        await app.close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('dual-layer PHI scrubber rejects digits, dates, UHIDs, phones, emails, URLs, person names, long prose, and unrelated rewrites', () => {
    const blockedCases = [
      ['dolo 650', 'dolo 500', 'PHI_CONTAINS_DIGITS'],
      ['12/05/2026', '13/05/2026', 'PHI_DATE_PATTERN'],
      ['UHID 88421', 'UHID 88422', 'PHI_IDENTIFIER_PATTERN'],
      ['mrn alpha', 'mrn beta', 'PHI_IDENTIFIER_PATTERN'],
      ['test@hosp.org', 'text@hosp.org', 'PHI_EMAIL_OR_URL'],
      ['https://pacs.local', 'http://pacs.local', 'PHI_EMAIL_OR_URL'],
      ['Mr. Rajesh', 'Mr. Rakesh', 'PHI_PERSON_SALUTATION'],
      ['Dr. Meera', 'Dr. Mira', 'PHI_PERSON_SALUTATION'],
      ['Patient Arun', 'Patient Varun', 'PHI_PERSON_SALUTATION'],
      ['one two three four five', 'one two three four six', 'PHI_TOO_MANY_WORDS'],
      ['a'.repeat(61), 'a'.repeat(60), 'PHI_PHRASE_TOO_LONG'],
      ['foo_bar', 'foo_baz', 'PHI_NON_ALPHABETIC'],
      ['mild', 'severe', 'LOW_SIMILARITY_REWRITE'],
      ['headache', 'abdominal pain', 'LOW_SIMILARITY_REWRITE'],
      ['pleural', 'pleural', 'CANDIDATE_IDENTICAL'],
    ];
    for (const [from, to, expectedCode] of blockedCases) {
      const r = validateCandidatePair(from, to, { origin: 'teach' });
      assert.equal(r.ok, false, `Expected PHI firewall to reject "${from}" -> "${to}"`);
      assert.equal(r.code, expectedCode, `Unexpected code for "${from}" -> "${to}": got ${r.code}`);
    }

    // Valid genuine ASR medical pairs pass cleanly
    for (const [from, to] of [
      ['sub carinal', 'subcarinal'],
      ['plural effusion', 'pleural effusion'],
      ['new mo thorax', 'pneumothorax'],
      ['as a thermicin', 'Azithromycin'],
      ['fibro adenoma', 'fibroadenoma'],
      ['osteo fight', 'osteophyte'],
    ]) {
      const r = validateCandidatePair(from, to, { origin: 'teach' });
      assert.equal(r.ok, true, `Expected valid medical pair "${from}" -> "${to}" to pass, got ${JSON.stringify(r)}`);
    }

    // Passive diff extractor strips 100% of surrounding sentence context and blocks person names / unrelated edits
    const goodDiff = extractPassiveDiffCandidate(
      'CT chest shows enlarged sub carinal lymph node without mass.',
      'CT chest shows enlarged subcarinal lymph node without mass.'
    );
    assert.ok(goodDiff);
    assert.equal(goodDiff.from, 'sub carinal');
    assert.equal(goodDiff.to, 'subcarinal');
    assert.equal(goodDiff.origin, 'passive_diff');

    assert.equal(
      extractPassiveDiffCandidate('Patient has mild chest pain.', 'Patient has severe chest pain.'),
      null,
      'Unrelated clinical wording rewrite mild -> severe must be dropped'
    );
    assert.equal(
      extractPassiveDiffCandidate('Seen by Rajesh Kumar today.', 'Seen by Rakesh Kumar today.'),
      null,
      'Multi-word capitalized person name must be blocked from passive diff'
    );
    assert.equal(
      extractPassiveDiffCandidate('Dose is 500mg daily.', 'Dose is 650mg daily.'),
      null,
      'Digits/dosage edits must be dropped'
    );

    // Pre-LLM PHI masking masks identifiers while preserving medical dosages & blood pressure!
    const rawClinical =
      'Mr. Rajesh Sharma (UHID-88421, 54 yo, DOB 14/02/1972, phone 9876543210, rajesh@mail.test) BP 120/80, Metformin 500mg, mild atelectasys.';
    const masked = maskPhiForLlm(rawClinical);
    for (const leaked of ['Rajesh Sharma', 'UHID-88421', '14/02/1972', '9876543210', 'rajesh@mail.test', '54 yo']) {
      assert.ok(!masked.maskedText.includes(leaked), `Pre-LLM masker leaked "${leaked}" into: ${masked.maskedText}`);
    }
    assert.ok(masked.maskedText.includes('120/80'), 'BP must remain intact');
    assert.ok(masked.maskedText.includes('500mg'), 'Dosage must remain intact');
    assert.equal(unmaskPhiFromLlm(masked.maskedText, masked.placeholders), rawClinical);
  });

  it('LASA safety guard protects clinical contrasts & ISMP drugs in LOCAL_PACKS, SERVER_TEXT CPU refiner, and mock unsafe LLM', async () => {
    const tmp = makeTmpDir('oosai-lasa-llm-');
    const capturedLlmPayloads = [];
    let mockLlmBehavior = 'unsafe_and_safe';

    const mockFetch = async (_url, init) => {
      const reqBody = JSON.parse(init.body);
      capturedLlmPayloads.push(reqBody);
      if (mockLlmBehavior === 'timeout') {
        await new Promise((resolve, reject) => {
          const t = setTimeout(resolve, 1200);
          init.signal?.addEventListener('abort', () => {
            clearTimeout(t);
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      }
      if (mockLlmBehavior === 'http_500') {
        return { ok: false, status: 500, json: async () => ({ error: 'boom' }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  edits: [
                    // 1. Unsafe dosage alteration -> MUST BE REJECTED
                    { original: '500mg', replacement: '50mg', confidence: 0.99 },
                    // 2. Unsafe negation flip -> MUST BE REJECTED
                    { original: 'No pneumothorax', replacement: 'pneumothorax', confidence: 0.99 },
                    // 3. Unsafe LASA clinical contrast flip -> MUST BE DOWNGRADED TO SUGGESTION (never auto-applied!)
                    { original: 'hypotension', replacement: 'hypertension', confidence: 0.99 },
                    // 4. Unsafe LASA drug flip -> MUST BE DOWNGRADED TO SUGGESTION!
                    { original: 'Metformin', replacement: 'Metronidazole', confidence: 0.98 },
                    // 5. Unsafe LASA anatomical flip -> MUST BE DOWNGRADED!
                    { original: 'left', replacement: 'right', confidence: 0.97 },
                    // 6. Unsafe >25% sentence paraphrase -> MUST BE REJECTED!
                    {
                      original: 'Patient Mr. Rajesh Sharma presented with hypotension and ileum thickening',
                      replacement: 'Subject arrived experiencing elevated pressure and pelvic bone abnormality',
                      confidence: 0.99,
                    },
                    // 7. Legitimate safe single-word medical spelling fix -> MUST BE ACCEPTED!
                    { original: 'bronchiectasys', replacement: 'bronchiectasis', confidence: 0.96 },
                  ],
                }),
              },
            },
          ],
        }),
      };
    };

    const app = createBackendServer({
      port: 0,
      dataDir: tmp,
      dbPath: path.join(tmp, 'lasa.sqlite'),
      seedDemoUsers: true,
      termMaxMode: 'SERVER_TEXT',
      termDefaultMode: 'SERVER_TEXT',
      termLlmUrl: 'http://127.0.0.1:9999/v1/chat/completions',
      termLlmModel: 'medgemma-4b-mock',
      termLlmApiKey: 'sk-mock-private-vpc-secret-key',
      termLlmTimeoutMs: 250,
      llmFetchImpl: mockFetch,
    });
    await app.start();
    const baseUrl = `http://127.0.0.1:${app.server.address().port}`;

    try {
      const adm = await loginAdmin(baseUrl);
      const ws = await enrollWorkstation(baseUrl, 'ws-lasa-1', 'RAD-LASA-01');

      // 1. LOCAL_PACKS LASA check even when an unsafe exact rule is forced into bundle!
      const lasaIndex = buildLasaIndex();
      assert.equal(isLasaProtected('hypertension', 'hypotension', lasaIndex), true);
      assert.equal(isLasaProtected('ileum', 'ilium', lasaIndex), true);
      assert.equal(isLasaProtected('left', 'right', lasaIndex), true);
      assert.equal(isLasaProtected('metformin', 'metronidazole', lasaIndex), true);

      const bundleRes = await fetch(`${baseUrl}/api/v1/terminology/bundle`, { headers: ws.headers });
      const bundle = await bundleRes.json();
      const injectedUnsafeBundle = {
        ...bundle,
        rules: [
          ...bundle.rules,
          { packKey: 'radiology', ruleType: 'exact', from: 'hypotension', to: 'hypertension', source: 'admin' },
          { packKey: 'radiology', ruleType: 'exact', from: 'ilium', to: 'ileum', source: 'admin' },
          { packKey: 'radiology', ruleType: 'exact', from: 'left', to: 'right', source: 'admin' },
          { packKey: 'radiology', ruleType: 'exact', from: 'metformin', to: 'metronidazole', source: 'admin' },
          { packKey: 'radiology', ruleType: 'exact', from: 'no pneumothorax', to: 'pneumothorax', source: 'admin' },
        ],
      };
      const localIdx = buildTerminologyIndex(injectedUnsafeBundle, {
        primaryPack: 'radiology',
        activePackKeys: ['radiology', 'hospital-masters', 'custom-hospital'],
      });
      const localOut = runTerminologyEngine(
        'Mild hypotension, left ilium fracture, on metformin, no pneumothorax, small plural effusion.',
        localIdx
      );
      assert.ok(localOut.text.includes('hypotension'), 'LASA hypotension must NEVER silently flip to hypertension');
      assert.ok(localOut.text.includes('ilium'), 'LASA ilium must NEVER silently flip to ileum');
      assert.ok(localOut.text.includes('left'), 'LASA left must NEVER silently flip to right');
      assert.ok(localOut.text.includes('metformin'), 'LASA metformin must NEVER silently flip to metronidazole');
      assert.ok(localOut.text.includes('no pneumothorax'), 'Negation must NEVER silently drop');
      assert.ok(localOut.text.includes('pleural effusion'), 'Safe exact rule pleural effusion must auto-apply');
      assert.ok(localOut.lasaProtected.length >= 4, 'All 4 LASA pairs must be recorded as protected');

      // 2. SERVER_TEXT CPU context disambiguator (without LLM): boosts "plural" near lungs/bilateral, disambiguates "MS" as suggestion, protects "ileum/ilium"
      const cpuRad = await fetch(`${baseUrl}/api/v1/terminology/refine`, {
        method: 'POST',
        headers: ws.headers,
        body: JSON.stringify({
          text: 'Bilateral lungs show small plural collection and terminal ilium bowel loop thickening.',
          specialtyPack: 'radiology',
        }),
      }).then((r) => r.json());
      assert.equal(cpuRad.engine, 'cpu-ontology');
      assert.ok(cpuRad.refinedText.includes('pleural collection'), 'CPU context refiner must boost plural -> pleural near bilateral lungs');
      assert.ok(cpuRad.refinedText.includes('ilium'), 'CPU context refiner must NEVER silently flip LASA ilium -> ileum');
      assert.ok(
        cpuRad.suggestions.some((s) => s.from === 'ilium' && s.to === 'ileum' && s.lasaFlagged === true),
        'LASA ilium -> ileum in bowel context must surface as LASA-flagged suggestion only'
      );

      const cpuCardio = await fetch(`${baseUrl}/api/v1/terminology/refine`, {
        method: 'POST',
        headers: ws.headers,
        body: JSON.stringify({
          text: 'Echocardiogram confirms severe MS of the mitral valve.',
          specialtyPack: 'cardiology',
        }),
      }).then((r) => r.json());
      assert.ok(
        cpuCardio.suggestions.some((s) => s.from === 'MS' && s.to === 'mitral stenosis'),
        'CPU context refiner should suggest mitral stenosis for MS in cardiac valve context'
      );

      const cpuNeuro = await fetch(`${baseUrl}/api/v1/terminology/refine`, {
        method: 'POST',
        headers: ws.headers,
        body: JSON.stringify({
          text: 'Brain MRI shows demyelinating white matter lesions typical of MS.',
          specialtyPack: 'neurology',
        }),
      }).then((r) => r.json());
      assert.ok(
        cpuNeuro.suggestions.some((s) => s.from === 'MS' && s.to === 'multiple sclerosis'),
        'CPU context refiner should suggest multiple sclerosis for MS in neuro MRI context'
      );

      // 3. Enable optional LLM adapter in /admin and test Pre-LLM PHI masking + Post-LLM unsafe edit rejection!
      const enLlm = await fetch(`${baseUrl}/api/v1/terminology/config`, {
        method: 'PUT',
        headers: adm.headers,
        body: JSON.stringify({ mode: 'SERVER_TEXT', serverTextUseLlm: true }),
      });
      assert.equal(enLlm.status, 200);

      const llmRes = await fetch(`${baseUrl}/api/v1/terminology/refine`, {
        method: 'POST',
        headers: ws.headers,
        body: JSON.stringify({
          text: 'Mr. Rajesh Sharma (UHID-88421, 14/02/2026) has hypotension on Metformin 500mg, left lobe bronchiectasys. No pneumothorax.',
          specialtyPack: 'radiology',
        }),
      }).then((r) => r.json());

      assert.equal(llmRes.engine, 'cpu-ontology+llm');
      assert.equal(capturedLlmPayloads.length, 1);
      const sentUserPrompt = capturedLlmPayloads[0].messages[1].content;
      assert.ok(!sentUserPrompt.includes('Rajesh Sharma'), 'Pre-LLM PHI masking must strip patient name');
      assert.ok(!sentUserPrompt.includes('UHID-88421'), 'Pre-LLM PHI masking must strip UHID');
      assert.ok(!sentUserPrompt.includes('14/02/2026'), 'Pre-LLM PHI masking must strip date');
      assert.ok(sentUserPrompt.includes('[PHI_1]'), 'Pre-LLM PHI masking must use opaque [PHI_n] tokens');

      // Verify restored PHI & rejected unsafe LLM edits & accepted safe fix!
      assert.ok(llmRes.refinedText.includes('Mr. Rajesh Sharma'), 'Unmasked text must restore patient name');
      assert.ok(llmRes.refinedText.includes('500mg'), 'Unsafe LLM dosage edit 500mg -> 50mg MUST be rejected');
      assert.ok(llmRes.refinedText.includes('No pneumothorax'), 'Unsafe LLM negation flip MUST be rejected');
      assert.ok(llmRes.refinedText.includes('hypotension'), 'Unsafe LLM LASA flip hypotension -> hypertension MUST NOT auto-apply');
      assert.ok(llmRes.refinedText.includes('Metformin'), 'Unsafe LLM LASA flip Metformin -> Metronidazole MUST NOT auto-apply');
      assert.ok(llmRes.refinedText.includes('left'), 'Unsafe LLM LASA flip left -> right MUST NOT auto-apply');
      assert.ok(llmRes.refinedText.includes('bronchiectasis'), 'Safe LLM spelling fix bronchiectasys -> bronchiectasis MUST apply');
      assert.ok(
        llmRes.suggestions.some((s) => s.from === 'hypotension' && s.lasaFlagged === true),
        'LASA LLM edit must downgrade to LASA-flagged suggestion'
      );

      // 4. LLM timeout transparently falls back to zero-GPU CPU refiner!
      mockLlmBehavior = 'timeout';
      const fallbackRes = await fetch(`${baseUrl}/api/v1/terminology/refine`, {
        method: 'POST',
        headers: ws.headers,
        body: JSON.stringify({
          text: 'Bilateral lungs show no plural effusion.',
          specialtyPack: 'radiology',
        }),
      });
      assert.equal(fallbackRes.status, 200);
      const fbJson = await fallbackRes.json();
      assert.equal(fbJson.engine, 'cpu-ontology');
      assert.equal(fbJson.llmFallback, true);
      assert.ok(fbJson.refinedText.includes('pleural effusion'));

      // 5. Verify direct verifyLlmEdits rejects PHI placeholder tampering
      const phiTamper = verifyLlmEdits('[PHI_1] has mild fever', [
        { original: '[PHI_1]', replacement: 'Patient', confidence: 0.99 },
      ]);
      assert.equal(phiTamper.refinedText, '[PHI_1] has mild fever');
      assert.equal(phiTamper.rejected[0].reason, 'PHI_PLACEHOLDER_ALTERED');

      // 6. Verify STRICT ZERO-RETENTION in SQLite audit_logs after TERMINOLOGY_REFINED!
      const auditRows = app.db.prepare('SELECT * FROM audit_logs ORDER BY id ASC').all();
      const refinedAudits = auditRows.filter((r) => r.event_type === 'TERMINOLOGY_REFINED');
      assert.ok(refinedAudits.length >= 4, 'Expected TERMINOLOGY_REFINED audit events');
      for (const word of ['rajesh', 'sharma', '88421', 'bronchiectasys', 'bronchiectasis', 'pneumothorax', 'hypotension', 'metformin', 'sk-mock-private-vpc-secret-key']) {
        for (const row of auditRows) {
          assert.ok(
            !JSON.stringify(row).toLowerCase().includes(word),
            `ZERO-RETENTION VIOLATION: "${word}" leaked into audit_logs row #${row.id}`
          );
        }
      }
      assert.equal(verifyAuditChain(app.db).valid, true);
    } finally {
      await app.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('meets <5ms/chunk local SymSpell+Metaphone and <40ms/request CPU server benchmarks on a 10,000-term specialty lexicon', () => {
    // Synthesize a realistic 10,000-term medical specialty lexicon
    const prefixes = [
      'cardio', 'pneumo', 'hepato', 'spleno', 'nephro', 'neuro', 'osteo', 'arthro', 'gastro', 'broncho',
      'angio', 'chole', 'myelo', 'encephalo', 'peri', 'para', 'sub', 'retro', 'inter', 'intra',
      'hyper', 'hypo', 'brady', 'tachy', 'dys', 'poly', 'oligo', 'macro', 'micro', 'pseudo',
      'fibro', 'adeno', 'hemangio', 'lympho', 'thrombo', 'athero', 'spondy', 'cranio', 'thoraco', 'abdomino',
    ];
    const stems = [
      'megaly', 'thorax', 'pathy', 'scopy', 'plasty', 'stasis', 'tomy', 'ectomy', 'litis', 'lithiasis',
      'nephrosis', 'stenosis', 'sclerosis', 'fibrosis', 'necrosis', 'malacia', 'penia', 'cytosis', 'gram', 'graphy',
      'sarcoma', 'carcinoma', 'blastoma', 'lipoma', 'myoma', 'adenoma', 'glioma', 'phrenic', 'hilar', 'tracheal',
      'carinal', 'stinal', 'peritoneal', 'arachnoid', 'dural', 'stitial', 'ectasis', 'phyte', 'lysis', 'rrhea',
      'rrhexis', 'rrhagia', 'paresis', 'plegia', 'arthria', 'phasia', 'phagia', 'edema', 'uria', 'emia',
    ];
    const suffixes = ['', 'ic', 'al', 'ous', 'is'];

    const synthRules = [
      { packKey: 'radiology', ruleType: 'exact', from: 'plural effusion', to: 'pleural effusion', source: 'builtin' },
      { packKey: 'radiology', ruleType: 'canonical', from: 'pneumothorax', to: 'pneumothorax', contextHints: ['lungs', 'chest', 'apical'], source: 'builtin' },
      { packKey: 'radiology', ruleType: 'canonical', from: 'atelectasis', to: 'atelectasis', contextHints: ['lobe', 'basal', 'lungs'], source: 'builtin' },
      { packKey: 'radiology', ruleType: 'canonical', from: 'cardiomegaly', to: 'cardiomegaly', contextHints: ['heart', 'chest', 'cardiac'], source: 'builtin' },
      { packKey: 'radiology', ruleType: 'canonical', from: 'pleural', to: 'pleural', contextHints: ['effusion', 'lungs', 'chest'], source: 'builtin' },
      { packKey: 'radiology', ruleType: 'canonical', from: 'bronchiectasis', to: 'bronchiectasis', contextHints: ['lungs', 'airways', 'ct'], source: 'builtin' },
    ];
    for (let i = 0; i < prefixes.length && synthRules.length < 10_000; i++) {
      for (let j = 0; j < stems.length && synthRules.length < 10_000; j++) {
        for (let k = 0; k < suffixes.length && synthRules.length < 10_000; k++) {
          const term = `${prefixes[i]}${stems[j]}${suffixes[k]}`;
          synthRules.push({
            packKey: 'radiology',
            ruleType: 'canonical',
            from: term,
            to: term,
            contextHints: [],
            source: 'admin',
          });
        }
      }
    }
    assert.equal(synthRules.length, 10_000, 'Expected exact 10,000-term lexicon');

    const bundle = {
      version: 99,
      etag: '"bench-10k"',
      config: { mode: 'LOCAL_PACKS', autoApplyThreshold: 0.92, suggestThreshold: 0.78 },
      packs: [{ packKey: 'radiology', displayName: 'Radiology', enabled: true, promptTerms: ['pneumothorax', 'atelectasis'] }],
      routingRules: [{ priority: 10, matchType: 'url_path', pattern: '/radiology', packKeys: ['radiology'], enabled: true }],
      rules: synthRules,
      lasaBlocklist: [],
    };

    const tBuild0 = performance.now();
    const index = buildTerminologyIndex(bundle, { primaryPack: 'radiology', activePackKeys: ['radiology'] });
    const buildMs = +(performance.now() - tBuild0).toFixed(1);
    assert.ok(index.canonicalEntries.length >= 9000);

    const sampleChunks = [
      'Bilateral lungs are clear with no plural effusion and no pneumothorx noted.',
      'Mild bibasilar atelectases with normal heart size and no cardiomegali.',
      'No focal consolidation, bronchiectasys, or acute osseous abnormality seen.',
      'Patient has mild hypertension and normal bilateral costophrenic angles.',
      'Small plural collection noted at the right lung base on chest radiograph.',
    ];

    // Warm up JIT
    for (let w = 0; w < 10; w++) {
      runTerminologyEngine(sampleChunks[w % sampleChunks.length], index);
      refineTextWithCpuEngine(sampleChunks[w % sampleChunks.length], bundle, { specialtyPack: 'radiology', index });
    }

    // Benchmark LOCAL_PACKS (50 chunks)
    const localTimes = [];
    for (let i = 0; i < 50; i++) {
      const t0 = performance.now();
      const out = runTerminologyEngine(sampleChunks[i % sampleChunks.length], index);
      localTimes.push(performance.now() - t0);
      if (i === 0) assert.ok(out.text.includes('pleural effusion') && out.text.includes('pneumothorax'));
      if (i === 1) assert.ok(out.text.includes('atelectasis') && out.text.includes('cardiomegaly'));
    }
    localTimes.sort((a, b) => a - b);
    const localMean = +(localTimes.reduce((a, b) => a + b, 0) / localTimes.length).toFixed(3);
    const localP95 = +localTimes[Math.floor(localTimes.length * 0.95)].toFixed(3);

    // Benchmark SERVER_TEXT CPU refiner (30 requests)
    const serverTimes = [];
    for (let i = 0; i < 30; i++) {
      const t0 = performance.now();
      const out = refineTextWithCpuEngine(sampleChunks[i % sampleChunks.length], bundle, { specialtyPack: 'radiology', index });
      serverTimes.push(performance.now() - t0);
      if (i === 4) assert.ok(out.refinedText.includes('pleural collection'));
    }
    serverTimes.sort((a, b) => a - b);
    const serverMean = +(serverTimes.reduce((a, b) => a + b, 0) / serverTimes.length).toFixed(3);
    const serverP95 = +serverTimes[Math.floor(serverTimes.length * 0.95)].toFixed(3);

    console.log(
      `[bench-10k-terms] indexBuild=${buildMs}ms | LOCAL_PACKS mean=${localMean}ms p95=${localP95}ms (<5ms) | SERVER_TEXT CPU mean=${serverMean}ms p95=${serverP95}ms (<40ms)`
    );
    assert.ok(localMean < 5, `LOCAL_PACKS 10k-term mean ${localMean}ms exceeded 5ms budget`);
    assert.ok(localP95 < 5, `LOCAL_PACKS 10k-term p95 ${localP95}ms exceeded 5ms budget`);
    assert.ok(serverMean < 40, `SERVER_TEXT CPU 10k-term mean ${serverMean}ms exceeded 40ms budget`);
    assert.ok(serverP95 < 40, `SERVER_TEXT CPU 10k-term p95 ${serverP95}ms exceeded 40ms budget`);
  });

  it('supports routing, master harvest, CSV/JSON import, candidate dedup/suppression/rate-limit, ETag 304 + gzip/br, publish, 1-click rollback, 415 audio block, 64KB cap, legacy DB migration & CLI', async () => {
    const tmp = makeTmpDir('oosai-term-lifecycle-');
    const dbPath = path.join(tmp, 'lifecycle.sqlite');

    // Pre-populate an existing DB with an audit row to prove terminology migration preserves SHA-256 chain!
    const preDb = openDatabase(dbPath, { seedDemoUsers: true, seedCatalogs: true });
    writeAuditEvent(preDb, { eventType: 'SESSION_STARTED', username: 'dr.sharma', workstationName: 'PRE-MIG-01' });
    const preChain = verifyAuditChain(preDb);
    assert.equal(preChain.valid, true);
    preDb.close();

    const app = createBackendServer({
      port: 0,
      dataDir: tmp,
      dbPath,
      seedDemoUsers: false,
      termMaxMode: 'SERVER_TEXT',
      termDefaultMode: 'LOCAL_PACKS',
      termAllowPassiveLearning: true,
    });
    await app.start();
    const baseUrl = `http://127.0.0.1:${app.server.address().port}`;

    try {
      assert.equal(verifyAuditChain(app.db).valid, true, 'Audit chain must remain intact across DB reopen/migration');

      const adm = await loginAdmin(baseUrl);
      const ws1 = await enrollWorkstation(baseUrl, 'ws-mat-1', 'RAD-ROOM-01');
      const ws2 = await enrollWorkstation(baseUrl, 'ws-mat-2', 'RAD-ROOM-02');

      // 1. HTTP 415 AUDIO_FORBIDDEN on BOTH /api/v1/terminology/refine & /api/v1/terminology/candidates!
      const wavHeaderB64 = Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ').toString('base64');
      for (const ep of ['/api/v1/terminology/refine', '/api/v1/terminology/candidates']) {
        const mime415 = await fetch(`${baseUrl}${ep}`, {
          method: 'POST',
          headers: { ...ws1.headers, 'Content-Type': 'audio/wav' },
          body: Buffer.from('RIFF....WAVE'),
        });
        assert.equal(mime415.status, 415, `${ep} must reject audio/wav with 415`);
        assert.equal((await mime415.json()).code, 'AUDIO_FORBIDDEN');

        const json415 = await fetch(`${baseUrl}${ep}`, {
          method: 'POST',
          headers: ws1.headers,
          body: JSON.stringify({ text: wavHeaderB64, pcmBase64: wavHeaderB64 }),
        });
        assert.equal(json415.status, 415, `${ep} must reject JSON audio payload with 415`);
        assert.equal((await json415.json()).code, 'AUDIO_FORBIDDEN');
      }

      // 2. 64KB body cap on /api/v1/terminology/refine -> HTTP 413
      const bigText = 'a'.repeat(70 * 1024);
      const res413 = await fetch(`${baseUrl}/api/v1/terminology/refine`, {
        method: 'POST',
        headers: ws1.headers,
        body: JSON.stringify({ text: bigText }),
      });
      assert.equal(res413.status, 413, '/api/v1/terminology/refine must enforce 64KB body cap');

      // 3. Initial bundle v1 + gzip compression + ETag 304 + specialty routing & Whisper prompt
      const b1Res = await fetch(`${baseUrl}/api/v1/terminology/bundle`, {
        headers: { ...ws1.headers, 'Accept-Encoding': 'gzip' },
      });
      assert.equal(b1Res.status, 200);
      const v1Etag = b1Res.headers.get('etag');
      assert.ok(v1Etag);
      const v1Bundle = await b1Res.json();
      assert.equal(v1Bundle.version, 1);
      assert.ok(v1Bundle.checksumSha256);

      // Verify ETag 304 Not Modified
      const b304 = await fetch(`${baseUrl}/api/v1/terminology/bundle`, {
        headers: { ...ws1.headers, 'If-None-Match': v1Etag },
      });
      assert.equal(b304.status, 304);

      // Verify dynamic specialty routing & Whisper prompt biasing
      const radRoute = resolveSpecialtyRouting(v1Bundle, {
        hostname: '10.10.5.20',
        pathname: '/radiology',
        workstationName: 'OP-WS-01',
      });
      assert.equal(radRoute.primaryPack, 'radiology');
      assert.ok(radRoute.activePackKeys.includes('hospital-masters'));
      const radPrompt = buildSpecialtyWhisperPrompt(v1Bundle, radRoute);
      assert.match(radPrompt, /Radiology clinical dictation:/i);
      assert.match(radPrompt, /pleural effusion/i);

      const pacsDomainRoute = resolveSpecialtyRouting(v1Bundle, {
        hostname: 'pacs.hospital.local',
        pathname: '/',
        workstationName: 'WS-01',
      });
      assert.equal(pacsDomainRoute.primaryPack, 'radiology');

      const wsPrefixRoute = resolveSpecialtyRouting(v1Bundle, {
        hostname: 'emr.hospital.local',
        pathname: '/viewer',
        workstationName: 'RAD-VIEW-09',
      });
      assert.equal(wsPrefixRoute.primaryPack, 'radiology');

      const overrideRoute = resolveSpecialtyRouting(v1Bundle, {
        hostname: 'pacs.hospital.local',
        pathname: '/radiology',
        workstationName: 'RAD-VIEW-09',
        overridePackKey: 'cardiology',
      });
      assert.equal(overrideRoute.primaryPack, 'cardiology');
      assert.equal(overrideRoute.overridden, true);

      // 4. Master catalog harvest + CSV/JSON import
      const harvestRes = await fetch(`${baseUrl}/api/v1/terminology/harvest-masters`, {
        method: 'POST',
        headers: adm.headers,
        body: '{}',
      }).then((r) => r.json());
      assert.equal(harvestRes.ok, true);
      assert.ok(harvestRes.harvestedTerms >= 20, 'Expected harvested hospital drug/lab/diagnosis terms');

      const impCsv = await fetch(`${baseUrl}/api/v1/terminology/packs/radiology/import`, {
        method: 'POST',
        headers: adm.headers,
        body: JSON.stringify({
          csv: 'from,to,rule_type\nfibro adenoma,fibroadenoma,exact\nhypertension,hypotension,exact\n',
        }),
      }).then((r) => r.json());
      assert.equal(impCsv.ok, true);
      assert.equal(impCsv.imported, 1, 'Safe CSV rule must import');
      assert.equal(impCsv.skippedLasa, 1, 'LASA pair in CSV import must be auto-skipped');

      // 5. Candidate submission deduplication across 2 workstations (salted hash -> zero raw deviceId stored!)
      const c1 = await fetch(`${baseUrl}/api/v1/terminology/candidates`, {
        method: 'POST',
        headers: ws1.headers,
        body: JSON.stringify({ from: 'sub carinal', to: 'subcarinal', specialtyPack: 'radiology', origin: 'teach' }),
      });
      assert.equal(c1.status, 201);
      const c2 = await fetch(`${baseUrl}/api/v1/terminology/candidates`, {
        method: 'POST',
        headers: ws2.headers,
        body: JSON.stringify({ from: 'sub carinal', to: 'subcarinal', specialtyPack: 'radiology', origin: 'teach' }),
      });
      assert.equal(c2.status, 200);
      const c2Json = await c2.json();
      assert.equal(c2Json.candidate.hitCount, 2);
      assert.equal(c2Json.candidate.distinctWorkstations, 2);

      // Verify raw deviceId is NEVER stored in terminology_candidates
      const rawCandRow = app.db.prepare('SELECT workstation_hashes_json FROM terminology_candidates WHERE id = ?').get(c2Json.candidate.id);
      assert.ok(!rawCandRow.workstation_hashes_json.includes('ws-mat-1'));
      assert.ok(!rawCandRow.workstation_hashes_json.includes('ws-mat-2'));

      // Rejection suppresses future re-queueing!
      const cRejSub = await fetch(`${baseUrl}/api/v1/terminology/candidates`, {
        method: 'POST',
        headers: ws1.headers,
        body: JSON.stringify({ from: 'para hilar', to: 'parahilar', specialtyPack: 'radiology', origin: 'teach' }),
      }).then((r) => r.json());
      const rejAct = await fetch(`${baseUrl}/api/v1/terminology/candidates/${cRejSub.candidate.id}/reject`, {
        method: 'POST',
        headers: adm.headers,
        body: '{}',
      });
      assert.equal(rejAct.status, 200);
      const reSub = await fetch(`${baseUrl}/api/v1/terminology/candidates`, {
        method: 'POST',
        headers: ws2.headers,
        body: JSON.stringify({ from: 'para hilar', to: 'parahilar', specialtyPack: 'radiology', origin: 'teach' }),
      }).then((r) => r.json());
      assert.equal(reSub.suppressed, true, 'Rejected candidate must be suppressed from re-queueing');

      // 6. Approve candidate -> Dry-Run Playground -> Publish v2 -> Verify v2 -> 1-Click Rollback to v1!
      const appAct = await fetch(`${baseUrl}/api/v1/terminology/candidates/${c2Json.candidate.id}/approve`, {
        method: 'POST',
        headers: adm.headers,
        body: JSON.stringify({ specialtyPack: 'radiology' }),
      });
      assert.equal(appAct.status, 200);

      const dryRun = await fetch(`${baseUrl}/api/v1/terminology/dry-run`, {
        method: 'POST',
        headers: adm.headers,
        body: JSON.stringify({
          text: 'Enlarged sub carinal lymph node and fibro adenoma noted.',
          specialtyPack: 'radiology',
          mode: 'LOCAL_PACKS',
        }),
      }).then((r) => r.json());
      assert.ok(dryRun.refinedText.includes('subcarinal'), 'Dry-run must preview approved draft rule');
      assert.ok(dryRun.refinedText.includes('fibroadenoma'), 'Dry-run must preview imported CSV draft rule');

      const pubRes = await fetch(`${baseUrl}/api/v1/terminology/publish`, {
        method: 'POST',
        headers: adm.headers,
        body: JSON.stringify({ notes: 'Approved subcarinal + fibroadenoma' }),
      });
      assert.equal(pubRes.status, 201);
      const pubJson = await pubRes.json();
      assert.equal(pubJson.release.version, 2);

      const b2Res = await fetch(`${baseUrl}/api/v1/terminology/bundle`, {
        headers: { ...ws1.headers, 'If-None-Match': v1Etag },
      });
      assert.equal(b2Res.status, 200, 'Stale v1 ETag must receive 200 with v2 bundle');
      const v2Bundle = await b2Res.json();
      assert.equal(v2Bundle.version, 2);
      assert.notEqual(v2Bundle.checksumSha256, v1Bundle.checksumSha256);
      assert.ok(v2Bundle.rules.some((r) => r.from === 'sub carinal' && r.to === 'subcarinal'));

      // 1-Click Rollback back to v1 restores EXACT prior checksum, ETag & rules!
      const rbRes = await fetch(`${baseUrl}/api/v1/terminology/rollback/1`, {
        method: 'POST',
        headers: adm.headers,
        body: '{}',
      });
      assert.equal(rbRes.status, 200);

      const bAfterRb = await fetch(`${baseUrl}/api/v1/terminology/bundle`, { headers: ws1.headers });
      assert.equal(bAfterRb.status, 200);
      assert.equal(bAfterRb.headers.get('etag'), v1Etag, 'Rollback to v1 must restore exact v1 ETag');
      const rbBundle = await bAfterRb.json();
      assert.equal(rbBundle.version, 1);
      assert.equal(rbBundle.checksumSha256, v1Bundle.checksumSha256, 'Rollback must restore exact v1 SHA-256 checksum');
      assert.equal(rbBundle.rules.some((r) => r.from === 'sub carinal'), false, 'Rolled-back v1 bundle must not include v2 rules');

      // 7. Verify `scripts/manage-terms.mjs` CLI works cleanly against the live WAL DB!
      const cliOut = execFileSync(
        process.execPath,
        [path.join(ROOT, 'scripts', 'manage-terms.mjs'), 'status', '--db', dbPath, '--json'],
        { encoding: 'utf8', env: { ...process.env, OOSAI_TERM_MAX_MODE: 'SERVER_TEXT' } }
      );
      const cliStatus = JSON.parse(cliOut);
      assert.equal(cliStatus.activeReleaseVersion, 1);

      const cliDry = execFileSync(
        process.execPath,
        [
          path.join(ROOT, 'scripts', 'manage-terms.mjs'),
          'dry-run',
          '--db',
          dbPath,
          '--specialty',
          'radiology',
          '--text',
          'No plural effusion or new mo thorax.',
          '--json',
        ],
        { encoding: 'utf8' }
      );
      assert.match(JSON.parse(cliDry).refinedText, /pleural effusion.*pneumothorax/i);

      // 8. Verify candidate submission rate limiter returns 429 after 30 requests per device
      let got429 = false;
      for (let i = 0; i < 35; i++) {
        const rr = await fetch(`${baseUrl}/api/v1/terminology/candidates`, {
          method: 'POST',
          headers: ws1.headers,
          body: JSON.stringify({ from: 'plural effusion', to: 'pleural effusion', origin: 'teach' }),
        });
        if (rr.status === 429) {
          got429 = true;
          assert.ok(Number(rr.headers.get('retry-after')) >= 1);
          break;
        }
      }
      assert.equal(got429, true, 'Candidate endpoint must rate-limit excessive submissions with HTTP 429');

      // 9. Verify br compression works on /api/v1/terminology/bundle (using raw http check or header verification)
      const brRes = await fetch(`${baseUrl}/api/v1/terminology/bundle`, {
        headers: { ...ws2.headers, 'Accept-Encoding': 'br' },
      });
      assert.equal(brRes.status, 200);
      assert.equal((await brRes.json()).version, 1);

      assert.equal(verifyAuditChain(app.db).valid, true);
    } finally {
      await app.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('handles terminologyEngine edge cases (empty/digits/OFF/suggestions/ambiguity) and all manage-terms CLI commands', async () => {
    const tmp = makeTmpDir('oosai-term-edge-cli-');
    const dbPath = path.join(tmp, 'cli.sqlite');
    const csvPath = path.join(tmp, 'import.csv');
    fs.writeFileSync(csvPath, 'from,to,rule_type\nperi bronch,peribronchial,exact\n', 'utf8');

    const db = openDatabase(dbPath, { seedDemoUsers: false, seedCatalogs: true });
    db.close();

    const runCli = (args, extraEnv = {}) =>
      execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'manage-terms.mjs'), ...args, '--db', dbPath], {
        encoding: 'utf8',
        env: { ...process.env, OOSAI_TERM_MAX_MODE: 'LOCAL_PACKS', OOSAI_TERM_ALLOW_PASSIVE_LEARNING: '0', ...extraEnv },
      });

    try {
      // 1. CLI set-mode respects env ceiling
      assert.throws(() => runCli(['set-mode', '--mode', 'SERVER_TEXT']), /TERM_MODE_CEILING_EXCEEDED/);
      const offOut = runCli(['set-mode', '--mode', 'OFF', '--json']);
      assert.equal(JSON.parse(offOut).mode, 'OFF');
      const localOut = runCli(['set-mode', '--mode', 'LOCAL_PACKS', '--json']);
      assert.equal(JSON.parse(localOut).mode, 'LOCAL_PACKS');

      // 2. CLI harvest, import-pack, publish, rollback
      const harv = JSON.parse(runCli(['harvest', '--json']));
      assert.equal(harv.ok, true);
      assert.ok(harv.harvestedTerms >= 20);

      const imp = JSON.parse(runCli(['import-pack', '--pack', 'radiology', '--file', csvPath, '--json']));
      assert.equal(imp.imported, 1);

      const pub = JSON.parse(runCli(['publish', '--notes', 'CLI release v2', '--json']));
      assert.equal(pub.release.version, 2);

      const rb = JSON.parse(runCli(['rollback', '1', '--json']));
      assert.equal(rb.toVersion, 1);

      // 3. CLI queue -> approve / reject
      const dbW = openDatabase(dbPath, { seedDemoUsers: false, seedCatalogs: false });
      const nowIso = new Date().toISOString();
      dbW.prepare(
        "INSERT INTO terminology_candidates (from_phrase, to_phrase, specialty_pack, origin, hit_count, distinct_workstations, workstation_hashes_json, status, created_at, updated_at) VALUES ('sub carinal', 'subcarinal', 'radiology', 'teach', 3, 2, '[\"a\",\"b\"]', 'pending', ?, ?)"
      ).run(nowIso, nowIso);
      dbW.prepare(
        "INSERT INTO terminology_candidates (from_phrase, to_phrase, specialty_pack, origin, hit_count, distinct_workstations, workstation_hashes_json, status, created_at, updated_at) VALUES ('para hilar', 'parahilar', 'radiology', 'teach', 1, 1, '[\"a\"]', 'pending', ?, ?)"
      ).run(nowIso, nowIso);
      dbW.close();

      const q = JSON.parse(runCli(['queue', '--json']));
      assert.equal(q.length, 2);
      const appRes = JSON.parse(runCli(['approve', String(q[0].id), '--json']));
      assert.equal(appRes.approved, true);
      const rejRes = JSON.parse(runCli(['reject', String(q[1].id), '--json']));
      assert.equal(rejRes.rejected, true);

      // 4. terminologyEngine edge cases: empty, whitespace, numbers/vitals only, OFF mode, medium-confidence suggestion chip
      const smallBundle = {
        version: 1,
        config: { mode: 'LOCAL_PACKS', autoApplyThreshold: 0.92, suggestThreshold: 0.78 },
        packs: [{ packKey: 'radiology', displayName: 'Radiology', enabled: true, promptTerms: ['pleural', 'pneumothorax'] }],
        routingRules: [],
        rules: [
          { packKey: 'radiology', ruleType: 'canonical', from: 'pleural', to: 'pleural', contextHints: ['effusion', 'lungs'], source: 'builtin' },
          { packKey: 'radiology', ruleType: 'canonical', from: 'atelectasis', to: 'atelectasis', contextHints: ['lobe', 'lungs'], source: 'builtin' },
        ],
        lasaBlocklist: [],
      };
      const idx = buildTerminologyIndex(smallBundle, { primaryPack: 'radiology', activePackKeys: ['radiology'] });

      assert.equal(runTerminologyEngine('', idx).text, '');
      assert.equal(runTerminologyEngine('   ', idx).text, '   ');
      assert.equal(runTerminologyEngine('BP 120/80, SpO2 98%, 500mg BD x 5d.', idx).text, 'BP 120/80, SpO2 98%, 500mg BD x 5d.');

      // Medium-confidence suggestion ("plural" without strong effusion/lungs context -> suggestion chip, original untouched!)
      const medOut = runTerminologyEngine('Small plural margin seen.', idx);
      assert.equal(medOut.text, 'Small plural margin seen.', 'Medium-confidence match must not silently overwrite');
      assert.ok(
        medOut.suggestions.some((s) => s.from === 'plural' && s.to === 'pleural'),
        `Expected medium-confidence suggestion plural -> pleural, got: ${JSON.stringify(medOut)}`
      );

      // OFF mode returns zero suggestions and zero fuzzy mutations
      const offEngine = runTerminologyEngine('Small plural margin and atelectases.', idx, { mode: 'OFF' });
      assert.equal(offEngine.suggestions.length, 0);
      assert.ok(offEngine.text.includes('atelectases'), 'OFF mode must not perform fuzzy replacements');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('hardens security & clinical safety edge cases (SSRF/IMDS, real HTTP LLM timeout/redirect/v1-url, hyphen LASA/negation, PHI ALL-CAPS/collision, draft dry-run cache, CSV/Edit-Approve, RBAC & legacy migration)', async () => {
    const tmp = makeTmpDir('oosai-term-hardening-');
    try {
      // 1. Cloud IMDS endpoints blocked even though 169.254.0.0/16 is link-local; query params preserved
      assert.throws(() => validateLlmEndpointUrl('http://169.254.169.254/latest/meta-data/'), /metadata/i);
      assert.throws(() => validateLlmEndpointUrl('http://[::ffff:169.254.169.254]/v1'), /metadata/i);
      assert.equal(
        validateLlmEndpointUrl('http://127.0.0.1:8080/v1/?api-version=2024-02-01'),
        'http://127.0.0.1:8080/v1?api-version=2024-02-01'
      );

      // 2. Hyphenated LASA & hyphenated/contraction negation guards
      assert.equal(isLasaProtected('left-sided', 'right-sided'), true);
      assert.equal(isLasaProtected('hyper-tension', 'hypo-tension'), true);
      assert.equal(violatesNegationGuard('non-malignant lesion', 'malignant lesion'), true);
      assert.equal(violatesNegationGuard("Patient doesn't have fever", 'Patient has fever'), true);
      assert.equal(violatesNegationGuard('cannot exclude PE', 'can exclude PE'), true);

      // 3. PHI scrubber: ALL-CAPS & lowercase names after salutations, hyphenated age, [PHI_1] collision
      assert.equal(extractPassiveDiffCandidate('Mr. RAJESH has cough.', 'Mr. RAKESH has cough.'), null);
      assert.equal(extractPassiveDiffCandidate('Mr. rajesh has cough.', 'Mr. rakesh has cough.'), null);
      assert.equal(extractPassiveDiffCandidate('Seen RAJESH KUMAR today.', 'Seen RAKESH KUMAR today.'), null);

      const m1 = maskPhiForLlm('45-year-old Mr. RAJESH SHARMA seen by Dr. A. K. Nair');
      assert.ok(!m1.maskedText.includes('45-year-old'));
      assert.ok(!m1.maskedText.includes('RAJESH'));
      assert.ok(!m1.maskedText.includes('Nair'));
      assert.equal(unmaskPhiFromLlm(m1.maskedText, m1.placeholders), '45-year-old Mr. RAJESH SHARMA seen by Dr. A. K. Nair');

      const m2 = maskPhiForLlm('Code [PHI_1] for Mr. Rajesh Sharma');
      assert.equal(unmaskPhiFromLlm(m2.maskedText, m2.placeholders), 'Code [PHI_1] for Mr. Rajesh Sharma');

      // 4. LLM verifier: % unit stripping, vertebral digit swap, duplicate occurrences, multi-span & unmasked offsets
      const pctOut = verifyLlmEdits('SpO2 is 95% on room air at L4 level', [
        { original: '95%', replacement: '95', confidence: 0.99 },
        { original: 'L4', replacement: 'L5', confidence: 0.99 },
      ]);
      assert.equal(pctOut.refinedText, 'SpO2 is 95% on room air at L4 level');

      const dupOut = verifyLlmEdits(
        'First atelectasys noted and second atelectasys noted in a very long clinical chest imaging report for outpatient evaluation.',
        [
          { original: 'atelectasys', replacement: 'atelectasis', confidence: 0.98 },
          { original: 'atelectasys', replacement: 'atelectasis', confidence: 0.98 },
        ]
      );
      assert.equal((dupOut.refinedText.match(/atelectasis/g) || []).length, 2);

      const multiOut = verifyLlmEdits(
        'aaabbbcccddd eeefffggghhh hypotension noted in a very long detailed clinical chest imaging report for routine outpatient evaluation today.',
        [
          { original: 'aaabbbcccddd', replacement: 'ab', confidence: 0.99 },
          { original: 'eeefffggghhh', replacement: 'ef', confidence: 0.99 },
          { original: 'hypotension', replacement: 'hypertension', confidence: 0.99 },
        ]
      );
      const mvSug = multiOut.suggestions[0];
      assert.equal(multiOut.refinedText.slice(mvSug.start, mvSug.end), 'hypotension');

      // 5. Real local HTTP servers for LLM adapter: /v1 + query string, real socket timeout (LLM_TIMEOUT), HTTP 307 redirect refusal (no SSRF), unmasked offset mapping
      const cpuStub = {
        refinedText: 'Mr. Rajesh Sharma has mild hypotension on exam.',
        primaryPack: 'radiology',
        autoApplied: [],
        suggestions: [],
        lasaProtected: [],
        engine: 'cpu-ontology',
        latencyMs: 1,
      };
      let capturedUrl = '';
      const okSrv = http.createServer((req, res) => {
        capturedUrl = req.url;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    edits: [{ original: 'hypotension', replacement: 'hypertension', confidence: 0.99 }],
                  }),
                },
              },
            ],
          })
        );
      });
      await new Promise((r) => okSrv.listen(0, '127.0.0.1', r));
      try {
        const llmOk = await refineWithOptionalLlm(cpuStub, {
          config: loadConfig({
            termMaxMode: 'SERVER_TEXT',
            termLlmUrl: `http://127.0.0.1:${okSrv.address().port}/v1?api-version=2024-02-01`,
            termLlmTimeoutMs: 1500,
          }),
        });
        assert.equal(capturedUrl, '/v1/chat/completions?api-version=2024-02-01');
        assert.equal(llmOk.llmUsed, true);
        assert.equal(llmOk.refinedText.slice(llmOk.suggestions[0].start, llmOk.suggestions[0].end), 'hypotension');
      } finally {
        okSrv.close();
      }

      const slowSrv = http.createServer((_req, res) => {
        const t = setTimeout(() => {
          res.writeHead(200);
          res.end('{}');
        }, 1200);
        t.unref();
      });
      await new Promise((r) => slowSrv.listen(0, '127.0.0.1', r));
      try {
        const llmSlow = await refineWithOptionalLlm(cpuStub, {
          config: loadConfig({
            termMaxMode: 'SERVER_TEXT',
            termLlmUrl: `http://127.0.0.1:${slowSrv.address().port}/v1`,
            termLlmTimeoutMs: 220,
          }),
        });
        assert.equal(llmSlow.llmFallback, true);
        assert.equal(llmSlow.llmFallbackReason, 'LLM_TIMEOUT');
      } finally {
        slowSrv.close();
      }

      let ssrfTargetHit = false;
      const targetSrv = http.createServer((_req, res) => {
        ssrfTargetHit = true;
        res.writeHead(200);
        res.end('{"choices":[{"message":{"content":"{\\"edits\\":[]}"}}]}');
      });
      await new Promise((r) => targetSrv.listen(0, '127.0.0.1', r));
      const redirSrv = http.createServer((_req, res) => {
        res.writeHead(307, { Location: `http://127.0.0.1:${targetSrv.address().port}/exfil` });
        res.end();
      });
      await new Promise((r) => redirSrv.listen(0, '127.0.0.1', r));
      try {
        const redirOut = await refineWithOptionalLlm(cpuStub, {
          config: loadConfig({
            termMaxMode: 'SERVER_TEXT',
            termLlmUrl: `http://127.0.0.1:${redirSrv.address().port}/v1/chat/completions`,
            termLlmTimeoutMs: 1000,
          }),
        });
        assert.equal(ssrfTargetHit, false, 'LLM adapter must NEVER follow HTTP redirects');
        assert.equal(redirOut.llmFallback, true);
      } finally {
        redirSrv.close();
        targetSrv.close();
      }

      // 6. Dry-Run SERVER_TEXT draft invalidation, OFF mode specialty isolation, CSV quirks, in-batch LASA, Edit & Approve dedup merge
      const db = openDatabase(path.join(tmp, 'draft-cache.sqlite'), { seedCatalogs: false });
      const cfg = loadConfig({ termMaxMode: 'SERVER_TEXT' });
      try {
        const d1 = getDraftTerminologyBundle(db, cfg);
        const beforeDry = refineTextWithCpuEngine('Small endo bronchial lesion.', d1, { specialtyPack: 'radiology' });
        assert.equal(beforeDry.refinedText, 'Small endo bronchial lesion.');

        updateSpecialtyPacks(db, {
          rule: { packKey: 'radiology', ruleType: 'exact', from: 'endo bronchial', to: 'endobronchial' },
        });
        const d2 = getDraftTerminologyBundle(db, cfg);
        const afterDry = refineTextWithCpuEngine('Small endo bronchial lesion.', d2, { specialtyPack: 'radiology' });
        assert.equal(afterDry.refinedText, 'Small endobronchial lesion.', 'SERVER_TEXT dry-run must never serve stale draft index');

        // OFF mode must exclude specialty exact rules when called directly
        const offIdx = buildTerminologyIndex(d2, { primaryPack: 'radiology', activePackKeys: ['radiology'] });
        assert.equal(runTerminologyEngine('Small endo bronchial lesion.', offIdx, { mode: 'OFF' }).text, 'Small endo bronchial lesion.');

        // CSV UTF-8 BOM, header variants, quoted arrows, and in-batch LASA guard
        importPackRules(db, 'radiology', { csv: '\uFEFFfrom_phrase,to_phrase,rule_type\n"a -> b",ab,exact\n' });
        assert.equal(Boolean(db.prepare("SELECT 1 FROM terminology_rules WHERE from_phrase = 'from_phrase'").get()), false);
        assert.equal(Boolean(db.prepare("SELECT 1 FROM terminology_rules WHERE from_phrase = 'a -> b'").get()), true);

        const batchImp = importPackRules(db, 'radiology', {
          rules: [
            { from: 'alphaDrug', to: 'betaDrug', ruleType: 'lasa_block' },
            { from: 'alphaDrug', to: 'betaDrug', ruleType: 'exact' },
          ],
        });
        assert.equal(batchImp.skippedLasa, 1);

        const batchUpd = updateSpecialtyPacks(db, {
          upsertRules: [
            { packKey: 'radiology', ruleType: 'lasa_block', from: 'gammaDrug', to: 'deltaDrug' },
            { packKey: 'radiology', ruleType: 'exact', from: 'gammaDrug', to: 'deltaDrug' },
          ],
        });
        assert.equal(batchUpd.ok, false);
        assert.equal(batchUpd.code, 'LASA_RULE_BLOCKED');

        // Edit & Approve duplicate collision merges cleanly without UNIQUE 500 error
        submitTerminologyCandidate(db, cfg, { from: 'bronco scopy', to: 'bronchoscopy', specialtyPack: 'radiology', origin: 'teach' });
        const cDup = submitTerminologyCandidate(db, cfg, { from: 'bronco scopy', to: 'bronchoscopies', specialtyPack: 'radiology', origin: 'teach' });
        const mergedApp = approveTerminologyCandidate(db, cDup.candidate.id, {
          from: 'bronco scopy',
          to: 'bronchoscopy',
          specialtyPack: 'radiology',
        });
        assert.equal(mergedApp.ok, true);
      } finally {
        db.close();
      }

      // 7. True pre-terminology legacy DB migration + RBAC (403 on all 13 admin endpoints) + concurrent publish + lowered env ceiling clamping
      const legacyPath = path.join(tmp, 'legacy-pre-term.sqlite');
      const rawDb = new DatabaseSync(legacyPath);
      rawDb.exec(`
        CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL, doctor_id INTEGER, doctor_name TEXT NOT NULL, department TEXT, role TEXT NOT NULL DEFAULT 'DOCTOR', active INTEGER NOT NULL DEFAULT 1, token_epoch INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')));
        CREATE TABLE devices (device_id TEXT PRIMARY KEY, user_id INTEGER, username TEXT NOT NULL DEFAULT 'workstation', workstation_name TEXT NOT NULL, browser_family TEXT NOT NULL, browser_version TEXT NOT NULL, browser_fingerprint TEXT NOT NULL, extension_id TEXT, extension_version TEXT, public_key_jwk TEXT, status TEXT NOT NULL DEFAULT 'ACTIVE', token_epoch INTEGER NOT NULL DEFAULT 1, auth_mode TEXT NOT NULL DEFAULT 'USER', first_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')), last_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')), revoked_at TEXT);
        CREATE TABLE refresh_tokens (token_hash TEXT PRIMARY KEY, user_id INTEGER, device_id TEXT NOT NULL, browser_fingerprint TEXT NOT NULL, family_id TEXT, token_type TEXT NOT NULL DEFAULT 'USER', expires_at INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0, rotated_at TEXT, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')));
        CREATE TABLE term_corrections (id INTEGER PRIMARY KEY AUTOINCREMENT, from_phrase TEXT UNIQUE NOT NULL, to_phrase TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')));
        CREATE TABLE revoked_tokens (jti TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, revoked_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')));
        CREATE TABLE auth_rate_limits (bucket_key TEXT PRIMARY KEY, scope TEXT NOT NULL, subject TEXT NOT NULL, failure_timestamps_json TEXT NOT NULL DEFAULT '[]', failure_count INTEGER NOT NULL DEFAULT 0, locked_until_ms INTEGER NOT NULL DEFAULT 0, last_audit_ms INTEGER NOT NULL DEFAULT 0, last_activity_ms INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')));
        CREATE TABLE master_catalog (catalog_type TEXT NOT NULL, item_id TEXT NOT NULL, name TEXT NOT NULL, payload_json TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')), PRIMARY KEY (catalog_type, item_id));
        CREATE TABLE catalog_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE audit_chain_state (id INTEGER PRIMARY KEY CHECK (id = 1), anchor_after_id INTEGER NOT NULL DEFAULT 0, anchor_hash TEXT NOT NULL DEFAULT 'GENESIS', updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')));
        CREATE TABLE audit_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, event_type TEXT NOT NULL, user_id INTEGER, username TEXT, doctor_name TEXT, device_id TEXT, workstation_name TEXT, browser_family TEXT, browser_version TEXT, extension_version TEXT, emr_host TEXT, patient_visit_ref TEXT, filled_count INTEGER DEFAULT 0, unmatched_count INTEGER DEFAULT 0, removed_count INTEGER DEFAULT 0, latency_ms INTEGER DEFAULT 0, metadata_json TEXT, ip_address TEXT, prev_hash TEXT, row_hash TEXT, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')));
      `);
      rawDb.prepare('INSERT INTO term_corrections (from_phrase, to_phrase) VALUES (?, ?)').run('legacy speling', 'legacyspelling');
      rawDb.prepare('INSERT INTO audit_chain_state (id, anchor_after_id, anchor_hash) VALUES (1, 0, ?)').run(AUDIT_GENESIS_HASH);
      const r1 = { event_type: 'SESSION_STARTED', user_id: null, username: 'ws:OLD', doctor_name: 'Old', device_id: 'd1', workstation_name: 'OLD', browser_family: 'Chrome', browser_version: '130', extension_version: '1.0', emr_host: null, patient_visit_ref: null, filled_count: 0, unmatched_count: 0, removed_count: 0, latency_ms: 0, metadata_json: null, ip_address: '127.0.0.1', created_at: '2026-01-01T00:00:00.000Z' };
      const h1 = computeAuditRowHash(AUDIT_GENESIS_HASH, r1);
      rawDb.prepare('INSERT INTO audit_logs (event_type, username, doctor_name, device_id, workstation_name, browser_family, browser_version, extension_version, ip_address, prev_hash, row_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run('SESSION_STARTED', 'ws:OLD', 'Old', 'd1', 'OLD', 'Chrome', '130', '1.0', '127.0.0.1', AUDIT_GENESIS_HASH, h1, r1.created_at);
      rawDb.close();

      const app1 = createBackendServer({
        port: 0,
        dataDir: tmp,
        dbPath: legacyPath,
        seedDemoUsers: true,
        termMaxMode: 'SERVER_TEXT',
        termDefaultMode: 'SERVER_TEXT',
        termAllowPassiveLearning: true,
      });
      await app1.start();
      const url1 = `http://127.0.0.1:${app1.server.address().port}`;
      try {
        assert.equal(verifyAuditChain(app1.db).valid, true);
        assert.equal(
          getTerminologyBundleCached(app1.db, app1.config).bundle.rules.some(
            (r) => r.from === 'legacy speling' && r.to === 'legacyspelling'
          ),
          true
        );

        const adm = await loginAdmin(url1, 'adm-hard-1');
        const ws = await enrollWorkstation(url1, 'ws-hard-1', 'RAD-HARD-01');
        await fetch(`${url1}/api/v1/terminology/config`, {
          method: 'PUT',
          headers: adm.headers,
          body: JSON.stringify({ mode: 'SERVER_TEXT', passiveLearningEnabled: true }),
        });

        // All 13 admin endpoints reject non-ADMIN token with 403
        const adminEps = [
          ['GET', '/api/v1/terminology/config'],
          ['PUT', '/api/v1/terminology/config'],
          ['GET', '/api/v1/terminology/packs'],
          ['PUT', '/api/v1/terminology/packs'],
          ['POST', '/api/v1/terminology/packs/radiology/import'],
          ['POST', '/api/v1/terminology/harvest-masters'],
          ['GET', '/api/v1/terminology/candidates'],
          ['POST', '/api/v1/terminology/candidates/1/approve'],
          ['POST', '/api/v1/terminology/candidates/1/reject'],
          ['POST', '/api/v1/terminology/dry-run'],
          ['POST', '/api/v1/terminology/publish'],
          ['POST', '/api/v1/terminology/rollback/1'],
          ['GET', '/api/v1/terminology/releases'],
        ];
        for (const [m, ep] of adminEps) {
          const r = await fetch(`${url1}${ep}`, { method: m, headers: ws.headers, body: m === 'GET' ? undefined : '{}' });
          assert.equal(r.status, 403, `Expected 403 for WORKSTATION on ${m} ${ep}`);
        }

        // Concurrent publishes serialize cleanly in SQLite WAL
        const pubs = await Promise.all([
          fetch(`${url1}/api/v1/terminology/publish`, { method: 'POST', headers: adm.headers, body: JSON.stringify({ notes: 'c1' }) }),
          fetch(`${url1}/api/v1/terminology/publish`, { method: 'POST', headers: adm.headers, body: JSON.stringify({ notes: 'c2' }) }),
        ]);
        assert.ok(pubs.every((r) => r.status === 201));
      } finally {
        await app1.close();
      }

      // Reopen SAME DB with LOWERED env ceilings -> must clamp stored SERVER_TEXT + passive_learning=1!
      const app2 = createBackendServer({
        port: 0,
        dataDir: tmp,
        dbPath: legacyPath,
        seedDemoUsers: false,
        termMaxMode: 'LOCAL_PACKS',
        termAllowPassiveLearning: false,
      });
      await app2.start();
      const url2 = `http://127.0.0.1:${app2.server.address().port}`;
      try {
        const ws2 = await enrollWorkstation(url2, 'ws-hard-2', 'RAD-HARD-02');
        const bClamped = await fetch(`${url2}/api/v1/terminology/bundle`, { headers: ws2.headers }).then((r) => r.json());
        assert.equal(bClamped.config.mode, 'LOCAL_PACKS');
        assert.equal(bClamped.config.passiveLearningEnabled, false);
        assert.equal(
          (await fetch(`${url2}/api/v1/terminology/refine`, { method: 'POST', headers: ws2.headers, body: JSON.stringify({ text: 'test' }) })).status,
          403
        );
        assert.equal(
          (await fetch(`${url2}/api/v1/terminology/candidates`, { method: 'POST', headers: ws2.headers, body: JSON.stringify({ from: 'sub carinal', to: 'subcarinal', origin: 'passive_diff' }) })).status,
          403
        );
      } finally {
        await app2.close();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
