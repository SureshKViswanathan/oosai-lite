import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

import {
  DEFAULT_VOICE_TEMPLATES,
  matchDotMacroAtCaret,
  matchVoiceTemplateCommand,
  validateVoiceTemplate,
} from '../../shared/voiceTemplates.js';
import {
  DictationActionType,
  applyActionsToPlainText,
  parseDictationCommands,
} from '../../shared/dictationCommands.js';
import { createBackendServer } from '../../backend/src/server.js';
import { verifyAuditChain } from '../../backend/src/audit.js';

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

async function enrollWorkstation(baseUrl, deviceId = 'ws-tpl-1') {
  const kp = createEcdsaKeyPair();
  const fp = `fp-${deviceId}`;
  const nonce = `n-${Date.now()}-${Math.random()}`;
  const res = await fetch(`${baseUrl}/api/v1/auth/device`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      deviceId,
      workstationName: 'OPD-ROOM-05',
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

async function loginAdmin(baseUrl, deviceId = 'adm-tpl-1') {
  const fp = `fp-${deviceId}`;
  const res = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: 'admin',
      password: 'Admin@123',
      deviceId,
      workstationName: 'IT-ADMIN-TPL',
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

describe('Voice Templates & Dot-Macros (shared/voiceTemplates.js)', () => {
  it('provides >= 10 practical Indian OPD/Radiology default templates with required macros and triggers', () => {
    assert.ok(DEFAULT_VOICE_TEMPLATES.length >= 10);
    const byMacro = new Map(DEFAULT_VOICE_TEMPLATES.map((t) => [t.macro, t]));
    const required = [
      ['.chest', 'normal chest'],
      ['.cvs', 'normal cvs'],
      ['.abdomen', 'normal abdomen'],
      ['.cns', 'normal cns'],
      ['.asthma', 'asthma plan'],
      ['.uri', 'viral uri'],
      ['.htn', 'hypertension follow up'],
      ['.dm', 'diabetes follow up'],
      ['.cxr', 'normal chest x ray'],
      ['.usgabd', 'normal usg abdomen'],
    ];
    for (const [macro, trigger] of required) {
      const tpl = byMacro.get(macro);
      assert.ok(tpl, `Missing default voice template ${macro}`);
      assert.equal(tpl.trigger, trigger);
      assert.ok(tpl.text.length >= 20);
      assert.equal(validateVoiceTemplate(tpl).ok, true);
    }
  });

  it('normalizes macros/triggers and enforces strict non-PHI validation while allowing clinical values', () => {
    const ok = validateVoiceTemplate({
      macro: 'Asthma_Follow',
      trigger: 'Asthma Follow-Up',
      text: 'Continue ICS + LABA twice daily, rinse mouth thoroughly, review in 2 weeks if peak flow <80%.',
      specialty: 'pulmonology',
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.template.macro, '.asthma_follow');
    assert.equal(ok.template.trigger, 'asthma follow up');

    // Accepts alias keys (dotMacro, triggerPhrase, content)
    const okAlias = validateVoiceTemplate({
      dotMacro: '.peds',
      triggerPhrase: 'pediatric fever',
      content: 'Maintain oral hydration, tepid sponging, weight-based antipyretic SOS.',
    });
    assert.equal(okAlias.ok, true);
    assert.equal(okAlias.template.macro, '.peds');

    // Rejects invalid macros
    assert.equal(validateVoiceTemplate({ macro: '.a', trigger: 'short', text: 'Valid clinical advice text.' }).ok, false);
    assert.equal(validateVoiceTemplate({ macro: '.bad space', trigger: 'bad', text: 'Valid clinical advice text.' }).ok, false);

    // Rejects PHI (emails, URLs, phones, UHID/MRN, DOB dates, patient names/relations)
    assert.equal(
      validateVoiceTemplate({ macro: '.bad1', trigger: 'test', text: 'Email reports to patient@example.com immediately.' }).ok,
      false
    );
    assert.equal(
      validateVoiceTemplate({ macro: '.bad2', trigger: 'test', text: 'Call 9876543210 if symptoms worsen.' }).ok,
      false
    );
    assert.equal(
      validateVoiceTemplate({ macro: '.bad3', trigger: 'test', text: 'UHID 123456 follow up note.' }).ok,
      false
    );
    assert.equal(
      validateVoiceTemplate({ macro: '.bad4', trigger: 'test', text: 'Patient Mr. Rajesh Kumar reviewed on 12/05/2025.' }).ok,
      false
    );
    assert.equal(
      validateVoiceTemplate({ macro: '.bad5', trigger: 'test', text: 'Review S/o Suresh Sharma next week.' }).ok,
      false
    );
  });

  it('matches spoken template commands and inline caret dot-macros accurately', () => {
    const m1 = matchVoiceTemplateCommand('Examination findings. Insert normal chest template. Review in 1 week.');
    assert.equal(m1.matched, true);
    assert.equal(m1.template.macro, '.chest');
    assert.equal(m1.remainderBefore, 'Examination findings');
    assert.equal(m1.remainderAfter, 'Review in 1 week.');

    const m2 = matchVoiceTemplateCommand('Insert template asthma plan');
    assert.equal(m2.matched, true);
    assert.equal(m2.template.macro, '.asthma');

    const m3 = matchVoiceTemplateCommand('No template requested here.');
    assert.equal(m3.matched, false);

    // Caret dot-macro expansion
    const d1 = matchDotMacroAtCaret('Examination:\n.cvs');
    assert.equal(d1.matched, true);
    assert.equal(d1.macro, '.cvs');
    assert.equal(d1.startIndex, 'Examination:\n'.length);
    assert.match(d1.template.text, /S1 S2 heard/);

    const d2 = matchDotMacroAtCaret('.cxr');
    assert.equal(d2.matched, true);
    assert.equal(d2.startIndex, 0);

    // Guard against emails, profile IDs, decimals
    assert.equal(matchDotMacroAtCaret('dr.chest').matched, false);
    assert.equal(matchDotMacroAtCaret('version1.cxr').matched, false);
    assert.equal(matchDotMacroAtCaret('Hb 12.5').matched, false);
  });
});

describe('Expanded Dictation Commands & Strict Anatomical Colon Guard (shared/dictationCommands.js)', () => {
  it('supports Pneuparagraph, punctuation commands, all caps, delete last word/sentence, undo, replace, and insert template', () => {
    // 1. Whisper radiology spelling "Pneuparagraph"
    const pneu = parseDictationCommands('Bilateral lungs clear full stop Pneuparagraph Impression colon normal study full stop');
    const pneuOut = applyActionsToPlainText('', pneu.actions, []);
    assert.equal(pneuOut.text, 'Bilateral lungs clear.\n\nImpression: normal study.');

    // 2. Semicolon, hyphen, open/close bracket, all caps
    const punct = parseDictationCommands(
      'Blood hyphen pressure elevated semicolon repeat open bracket all caps ecg close bracket today full stop'
    );
    const punctOut = applyActionsToPlainText('', punct.actions, []);
    assert.equal(punctOut.text, 'Blood-pressure elevated; repeat (ECG) today.');

    // 3. Delete last word, delete last sentence, undo that, replace phrase
    const history = [];
    let state = applyActionsToPlainText(
      '',
      parseDictationCommands('Mild cough for three days. Mild fever yesterday.').actions,
      history
    );
    state = applyActionsToPlainText(state.text, parseDictationCommands('Delete last word.').actions, history);
    assert.equal(state.text, 'Mild cough for three days. Mild fever');

    // Undo restores the deleted word
    state = applyActionsToPlainText(state.text, parseDictationCommands('Undo that.').actions, history);
    assert.equal(state.text, 'Mild cough for three days. Mild fever yesterday.');

    // Delete last sentence removes only the second sentence
    state = applyActionsToPlainText(state.text, parseDictationCommands('Delete last sentence.').actions, history);
    assert.equal(state.text, 'Mild cough for three days.');

    // Replace phrase updates target word cleanly
    state = applyActionsToPlainText(state.text, parseDictationCommands('Replace mild with severe.').actions, history);
    assert.equal(state.text, 'severe cough for three days.');

    // Undo restores prior text before replace
    state = applyActionsToPlainText(state.text, parseDictationCommands('Undo that.').actions, history);
    assert.equal(state.text, 'Mild cough for three days.');

    // 4. Insert template command
    const tplParsed = parseDictationCommands('Exam colon insert normal cvs template');
    assert.ok(tplParsed.actions.some((a) => a.type === DictationActionType.INSERT_TEMPLATE && a.name === 'normal cvs'));
    const tplOut = applyActionsToPlainText('', tplParsed.actions, []);
    assert.match(tplOut.text, /^Exam: Cardiovascular system: S1 S2 heard/);

    const tplParsed2 = parseDictationCommands('Insert template asthma plan');
    const tplOut2 = applyActionsToPlainText('', tplParsed2.actions, []);
    assert.match(tplOut2.text, /Rinse mouth thoroughly/);
  });

  it('STRICTLY blocks anatomical and clinical uses of "colon" from becoming ":"', () => {
    const anatomicalCases = [
      'Wall thickening noted in the ascending colon.',
      'Polypoid lesion seen in descending colon.',
      'Transverse colon and sigmoid colon appear unremarkable.',
      'History of colon cancer with prior resection.',
      'Screening colonoscopy revealed a small colon polyp.',
      'Suspicious colon mass referred for colon biopsy and colon resection.',
      'Diverticulosis involving the right colon, left colon, and entire colon.',
      'Small bowel and colon appear normal with no colon dilatation.',
      'Inflammation in colon and dilation of colon noted. The colon appears mildly distended.',
      'Colonoscopy up to cecum, colon normal.',
      'Colon unremarkable.',
      'Bowel prep adequate. Colon normal.',
      'Mass noted in the ascending colon with suspected colon cancer requiring colon biopsy.',
      'Mass noted in the ascending colon with suspected colon cancer requiring colon biosee.',
    ];

    for (const sentence of anatomicalCases) {
      const parsed = parseDictationCommands(sentence);
      const out = applyActionsToPlainText('', parsed.actions, []);
      assert.ok(!out.text.includes(':'), `Anatomical false positive on "${sentence}" -> "${out.text}"`);
      assert.match(out.text, /\bcolon\b/i);
    }

    // Genuine spoken punctuation command still works (both inline heading & standalone)!
    const validColons = [
      ['Impression colon normal chest X-ray', 'Impression: normal chest X-ray'],
      ['Plan colon start Foracort 200', 'Plan: start Foracort 200'],
      ['Diagnosis colon bronchial asthma', 'Diagnosis: bronchial asthma'],
      ['Impression. Colon. Normal chest X-ray', 'Impression: Normal chest X-ray'],
    ];
    for (const [spoken, expected] of validColons) {
      const out = applyActionsToPlainText('', parseDictationCommands(spoken).actions, []);
      assert.equal(out.text, expected);
    }
    const standalone = applyActionsToPlainText('Findings', parseDictationCommands('colon').actions, []);
    assert.equal(standalone.text, 'Findings:');
  });
});

describe('Backend Profile & Department Voice Templates APIs + Admin Dashboard CSP', () => {
  it('supports GET/POST/DELETE /api/v1/profiles/:id/templates with PIN/token auth, ETag 304, merge, and admin templates', async () => {
    const tmp = makeTmpDir('oosai-tpl-api-');
    const app = createBackendServer({
      port: 0,
      host: '127.0.0.1',
      dbPath: path.join(tmp, 'test.sqlite'),
      seedDemoUsers: true,
      jwtSecret: 'test-templates-secret-1234567890abcdef',
      enrollmentKey: 'ONEHEALTH-INTRANET-2026',
    });

    const { url } = await app.start();
    try {
      const ws = await enrollWorkstation(url, 'ws-tpl-api-1');
      const adm = await loginAdmin(url, 'adm-tpl-api-1');

      // 1. Create a PIN-protected doctor profile
      const selRes = await fetch(`${url}/api/v1/profiles/select`, {
        method: 'POST',
        headers: ws.headers,
        body: JSON.stringify({
          profileId: 'dr.mehta',
          displayName: 'Dr. R. Mehta',
          specialtyPack: 'pulmonology',
          pin: '2468',
          createIfMissing: true,
        }),
      });
      assert.equal(selRes.status, 200);
      const selData = await selRes.json();
      const profHeaders = { ...ws.headers, 'X-OOSAI-Profile-Token': selData.profileToken };

      // 2. Missing profile token is rejected with 401
      const noTok = await fetch(`${url}/api/v1/profiles/dr.mehta/templates`, { headers: ws.headers });
      assert.equal(noTok.status, 401);

      // 3. GET templates returns all built-in department templates + ETag
      const get1 = await fetch(`${url}/api/v1/profiles/dr.mehta/templates`, { headers: profHeaders });
      assert.equal(get1.status, 200);
      const etag1 = get1.headers.get('etag');
      const body1 = await get1.json();
      assert.ok(body1.departmentCount >= 10);
      assert.equal(body1.personalCount, 0);

      // ETag 304 check
      const get304 = await fetch(`${url}/api/v1/profiles/dr.mehta/templates`, {
        headers: { ...profHeaders, 'If-None-Match': etag1 },
      });
      assert.equal(get304.status, 304);

      // 4. POST personal template (valid) + override department macro `.chest`
      const post1 = await fetch(`${url}/api/v1/profiles/dr.mehta/templates`, {
        method: 'POST',
        headers: profHeaders,
        body: JSON.stringify({
          macro: '.copd',
          trigger: 'copd plan',
          specialty: 'pulmonology',
          text: 'COPD action plan: Continue LAMA/LABA inhaler daily, strict smoking cessation, annual influenza vaccination.',
        }),
      });
      assert.equal(post1.status, 200);
      const p1Data = await post1.json();
      assert.equal(p1Data.template.macro, '.copd');
      assert.equal(p1Data.template.scope, 'personal');
      assert.ok(p1Data.templates.some((t) => t.macro === '.copd' && t.scope === 'personal'));

      // 5. PHI template rejected with 400
      const phiReject = await fetch(`${url}/api/v1/profiles/dr.mehta/templates`, {
        method: 'POST',
        headers: profHeaders,
        body: JSON.stringify({
          macro: '.badphi',
          trigger: 'bad phi',
          text: 'Patient Mr. Anil Verma UHID 9988776655 follow up.',
        }),
      });
      assert.equal(phiReject.status, 400);

      // 6. DELETE personal template succeeds; cannot delete built-in department template
      const delBad = await fetch(`${url}/api/v1/profiles/dr.mehta/templates/dept-chest`, {
        method: 'DELETE',
        headers: profHeaders,
      });
      assert.equal(delBad.status, 404);

      const delOk = await fetch(
        `${url}/api/v1/profiles/dr.mehta/templates/${encodeURIComponent(p1Data.template.id)}`,
        { method: 'DELETE', headers: profHeaders }
      );
      assert.equal(delOk.status, 200);
      const delData = await delOk.json();
      assert.ok(!delData.templates.some((t) => t.macro === '.copd'));

      // 7. Admin Department Voice Templates CRUD
      const admPost = await fetch(`${url}/api/v1/admin/templates`, {
        method: 'POST',
        headers: adm.headers,
        body: JSON.stringify({
          macro: '.cardiofu',
          trigger: 'cardiology follow up',
          specialty: 'cardiology',
          text: 'Continue dual antiplatelet therapy and statin. Monitor home BP and heart rate. Review with 2D Echo.',
        }),
      });
      assert.equal(admPost.status, 200);
      const admTpl = await admPost.json();
      assert.equal(admTpl.template.scope, 'department');

      // Doctor immediately inherits new department template!
      const get2 = await fetch(`${url}/api/v1/profiles/dr.mehta/templates`, { headers: profHeaders });
      const body2 = await get2.json();
      assert.ok(body2.templates.some((t) => t.macro === '.cardiofu' && t.scope === 'department'));

      // Admin deletes custom department template
      const admDel = await fetch(`${url}/api/v1/admin/templates/${encodeURIComponent(admTpl.template.id)}`, {
        method: 'DELETE',
        headers: adm.headers,
      });
      assert.equal(admDel.status, 200);

      // 8. Admin Dashboard HTML/JS exposes Drug Formulary + Voice Templates tabs with strict CSP
      const dashHtml = await (await fetch(`${url}/admin`)).text();
      assert.match(dashHtml, /btnTabFormulary/);
      assert.match(dashHtml, /btnTabTemplates/);
      assert.match(dashHtml, /Indian Drug Formulary Manager/);
      assert.match(dashHtml, /Department Voice Templates/);

      // 9. Audit chain remains intact
      assert.equal(verifyAuditChain(app.db).valid, true);
    } finally {
      await app.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
