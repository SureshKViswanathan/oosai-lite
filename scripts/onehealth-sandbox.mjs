#!/usr/bin/env node
/**
 * OneHealth Real Angular UI Sandbox Server (Zero Modifications to /Users/pushparaj/projects/onehealth)
 * - Serves the REAL compiled OneHealth Angular 19 build from /Users/pushparaj/projects/onehealth/oneemr-ui/dist/browser
 * - Rewrites hardcoded hospital intranet IPs (172.17.1.*) in-memory on JS responses to this local sandbox
 * - Implements OneHealth Auth, OP Queue, Dynamic Doctor Templates, Master APIs (Prescriptions, Investigations,
 *   Diagnoses, Complaints, Allergies), and Assessment Save tracking for 3 test patients across 3 doctors!
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { URL } from 'node:url';
import {
  SEED_PRESCRIPTIONS,
  SEED_INVESTIGATIONS,
  SEED_DIAGNOSES,
  SEED_COMPLAINTS,
  SEED_ALLERGIES,
} from '../backend/src/seedData.js';

const ONEHEALTH_DIST = process.env.ONEHEALTH_DIST || '/Users/pushparaj/projects/onehealth/oneemr-ui/dist/browser';

export const TEST_DOCTORS = [
  { doctorId: 101, doctorCode: 'DOC101', doctorName: 'Dr. Rajesh Sharma', department: 'General Medicine' },
  { doctorId: 102, doctorCode: 'DOC102', doctorName: 'Dr. Meera Nair', department: 'Cardiology' },
  { doctorId: 103, doctorCode: 'DOC103', doctorName: 'Dr. Kavitha Sundaram', department: 'Obstetrics & Gynecology' },
  { doctorId: 104, doctorCode: 'DOC104', doctorName: 'Dr. Vikram Rao', department: 'Comprehensive OP (All Sections)' },
];

// Each doctor has a DIFFERENT dynamic OP consultation template!
export const DOCTOR_TEMPLATES = {
  101: [
    { id: 1, name: 'VITALS', displayName: 'Vitals' },
    { id: 2, name: 'ALLERGIES', displayName: 'Allergies' },
    { id: 3, name: 'COMPLAINTS', displayName: 'Complaints' },
    { id: 4, name: 'HABITS', displayName: 'Habits' },
    { id: 5, name: 'GENERAL_EXAMINATION', displayName: 'General Examination' },
    { id: 6, name: 'INVESTIGATIONS', displayName: 'Investigations' },
    { id: 7, name: 'DIAGNOSIS', displayName: 'Diagnosis' },
    { id: 8, name: 'MEDICATION', displayName: 'Medication' },
    { id: 9, name: 'ADVICE', displayName: 'Advice' },
    { id: 10, name: 'REFFERED_TO_DOCTOR', displayName: 'Referred To Doctor' },
  ],
  102: [
    { id: 1, name: 'VITALS', displayName: 'Vitals' },
    { id: 2, name: 'COMPLAINTS', displayName: 'Complaints' },
    { id: 3, name: 'CLINICAL_HISTORY', displayName: 'Clinical History' },
    { id: 4, name: 'GENERAL_WELLNESS', displayName: 'General Wellness' },
    { id: 5, name: 'SYSTEMIC_EXAMINATION', displayName: 'Systemic Examination' },
    { id: 6, name: 'INVESTIGATIONS', displayName: 'Investigations' },
    { id: 7, name: 'DIAGNOSIS', displayName: 'Diagnosis' },
    { id: 8, name: 'CAREPLAN', displayName: 'Care Plan' },
    { id: 9, name: 'MEDICATION', displayName: 'Medication' },
  ],
  103: [
    { id: 1, name: 'VITALS', displayName: 'Vitals' },
    { id: 2, name: 'ALLERGIES', displayName: 'Allergies' },
    { id: 3, name: 'COMPLAINTS', displayName: 'Complaints' },
    { id: 4, name: 'WOMEN_WELLNESS', displayName: 'Women Wellness' },
    { id: 5, name: 'INVESTIGATIONS', displayName: 'Investigations' },
    { id: 6, name: 'DIAGNOSIS', displayName: 'Diagnosis' },
    { id: 7, name: 'MEDICATION', displayName: 'Medication' },
    { id: 8, name: 'ADVICE', displayName: 'Advice' },
  ],
  104: [
    { id: 1, name: 'VITALS', displayName: 'Vitals' },
    { id: 2, name: 'ALLERGIES', displayName: 'Allergies' },
    { id: 3, name: 'COMPLAINTS', displayName: 'Complaints' },
    { id: 4, name: 'CLINICAL_HISTORY', displayName: 'Clinical History' },
    { id: 5, name: 'FAMILY_HISTORY', displayName: 'Family History' },
    { id: 6, name: 'HABITS', displayName: 'Habits' },
    { id: 7, name: 'GENERAL_WELLNESS', displayName: 'General Wellness' },
    { id: 8, name: 'WOMEN_WELLNESS', displayName: 'Women Wellness' },
    { id: 9, name: 'GENERAL_EXAMINATION', displayName: 'General Examination' },
    { id: 10, name: 'SYSTEMIC_EXAMINATION', displayName: 'Systemic Examination' },
    { id: 11, name: 'INVESTIGATIONS', displayName: 'Investigations' },
    { id: 12, name: 'DIAGNOSIS', displayName: 'Diagnosis' },
    { id: 13, name: 'CAREPLAN', displayName: 'Care Plan' },
    { id: 14, name: 'MEDICATION', displayName: 'Medication' },
    { id: 15, name: 'ADVICE', displayName: 'Advice' },
    { id: 16, name: 'REFFERED_TO_DOCTOR', displayName: 'Referred To Doctor' },
  ],
};

export const TEST_PATIENTS = [
  {
    id: 9001,
    hisPatientId: 9001,
    hisPatientVisitId: 8001,
    uhid: 'OH-2026-1001',
    visitNumber: 'OP-2026-001',
    patientName: 'Mr. Arun Kumar',
    gender: 'Male',
    age: '34 Y',
    dob: '1992-05-14',
    mobile: '9840111222',
    doctorId: 101,
    doctorName: 'Dr. Rajesh Sharma',
    visitStatus: 'CHECKED_IN',
    visitDate: new Date().toISOString(),
    checkInTime: new Date().toISOString(),
    nextFollowUpDate: null,
    insurance: false,
    mlc: false,
  },
  {
    id: 9002,
    hisPatientId: 9002,
    hisPatientVisitId: 8002,
    uhid: 'OH-2026-1002',
    visitNumber: 'OP-2026-002',
    patientName: 'Mrs. Lakshmi Devi',
    gender: 'Female',
    age: '58 Y',
    dob: '1968-02-20',
    mobile: '9840333444',
    doctorId: 102,
    doctorName: 'Dr. Meera Nair',
    visitStatus: 'CHECKED_IN',
    visitDate: new Date().toISOString(),
    checkInTime: new Date().toISOString(),
    nextFollowUpDate: null,
    insurance: true,
    mlc: false,
  },
  {
    id: 9003,
    hisPatientId: 9003,
    hisPatientVisitId: 8003,
    uhid: 'OH-2026-1003',
    visitNumber: 'OP-2026-003',
    patientName: 'Ms. Priya Menon',
    gender: 'Female',
    age: '29 Y',
    dob: '1997-08-11',
    mobile: '9840555666',
    doctorId: 103,
    doctorName: 'Dr. Kavitha Sundaram',
    visitStatus: 'CHECKED_IN',
    visitDate: new Date().toISOString(),
    checkInTime: new Date().toISOString(),
    nextFollowUpDate: null,
    insurance: false,
    mlc: false,
  },
];

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
};

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch { resolve({}); }
    });
  });
}

function sendJson(res, status, obj) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  });
  res.end(JSON.stringify(obj));
}

function renderSandboxPatientBarScript() {
  return `(() => {
  if (document.getElementById('oosai-sandbox-patient-bar')) return;

  function esc(v) {
    return String(v ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function ensureOneHealthSession(doctorId) {
    if (!localStorage.getItem('token')) localStorage.setItem('token', 'onehealth-sandbox-jwt-token');
    if (!localStorage.getItem('userId')) localStorage.setItem('userId', 'dr.sharma');
    if (!localStorage.getItem('organizationId')) localStorage.setItem('organizationId', 'skshospital');
    if (!localStorage.getItem('branchId')) localStorage.setItem('branchId', 'Salem');
    if (doctorId) localStorage.setItem('doctorId', String(doctorId));
    localStorage.removeItem('opQueueSearch');
  }

  function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

  async function waitForTdText(matchText, timeoutMs = 8000) {
    const start = Date.now();
    const needle = String(matchText).toLowerCase();
    while (Date.now() - start < timeoutMs) {
      const cells = Array.from(document.querySelectorAll('td'));
      const hit = cells.find((td) => (td.textContent || '').trim().toLowerCase().includes(needle));
      if (hit) return hit;
      await sleep(120);
    }
    return null;
  }

  async function navigateAndOpenPatient(patient, autoOpenForm) {
    ensureOneHealthSession(patient.doctorId);
    sessionStorage.setItem('oosai_sandbox_pending_open', JSON.stringify({
      patientName: patient.patientName,
      doctorId: patient.doctorId,
      autoOpenForm: Boolean(autoOpenForm),
      ts: Date.now(),
    }));
    if (location.hash === '#/forms/op-queue') {
      location.reload();
    } else {
      location.hash = '#/forms/op-queue';
      location.reload();
    }
  }

  async function resumePendingOpenIfAny() {
    const raw = sessionStorage.getItem('oosai_sandbox_pending_open');
    if (!raw) return;
    sessionStorage.removeItem('oosai_sandbox_pending_open');
    let pending;
    try { pending = JSON.parse(raw); } catch { return; }
    if (!pending || Date.now() - pending.ts > 20000) return;

    const checkedInTab = await waitForTdText('Checked-In', 8000);
    if (checkedInTab) {
      checkedInTab.click();
      await sleep(300);
    }
    if (pending.autoOpenForm && pending.patientName) {
      const ptCell = await waitForTdText(pending.patientName, 8000);
      if (ptCell) ptCell.click();
    }
  }

  function mountBar() {
    const host = document.createElement('div');
    host.id = 'oosai-sandbox-patient-bar';
    host.style.cssText = 'position:fixed;bottom:18px;left:18px;z-index:2147483630;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;';
    const shadow = host.attachShadow({ mode: 'open' });

    shadow.innerHTML = \`
      <style>
        * { box-sizing: border-box; }
        .pill-btn {
          display: inline-flex; align-items: center; gap: 7px;
          background: #0f172a; color: #f8fafc; border: 1px solid #38bdf8;
          border-radius: 999px; padding: 8px 14px; font-size: 12.5px; font-weight: 700;
          cursor: pointer; box-shadow: 0 10px 24px rgba(2,6,23,.4);
        }
        .pill-btn:hover { background: #1e293b; }
        .panel {
          display: none; width: 370px; margin-bottom: 10px;
          background: #0f172a; color: #f8fafc; border: 1px solid #334155;
          border-radius: 13px; box-shadow: 0 18px 40px rgba(2,6,23,.55); overflow: hidden;
        }
        .panel.open { display: block; }
        .hd {
          display: flex; justify-content: space-between; align-items: center;
          padding: 10px 13px; background: linear-gradient(135deg,#0369a1,#1e293b);
          border-bottom: 1px solid #334155; font-weight: 700; font-size: 13px;
        }
        .bd { padding: 11px 13px; display: flex; flex-direction: column; gap: 8px; max-height: 440px; overflow-y: auto; }
        .row { display: grid; grid-template-columns: 1fr 1fr; gap: 7px; }
        input, select {
          width: 100%; background: #1e293b; color: #f8fafc; border: 1px solid #475569;
          border-radius: 7px; padding: 7px 9px; font-size: 12px;
        }
        button.act {
          border: 0; border-radius: 7px; padding: 7px 10px; font-size: 12px; font-weight: 600;
          cursor: pointer; color: #fff; background: #0284c7;
        }
        button.act.sec { background: #334155; }
        button.act.ok { background: #16a34a; }
        button.mini {
          border: 0; border-radius: 6px; padding: 4px 8px; font-size: 11px; font-weight: 600;
          cursor: pointer; color: #fff; background: #0284c7;
        }
        .lbl { font-size: 10.5px; text-transform: uppercase; letter-spacing: .05em; color: #94a3b8; font-weight: 700; }
        .pt-list { display: flex; flex-direction: column; gap: 6px; }
        .pt-item {
          display: flex; justify-content: space-between; align-items: center; gap: 8px;
          background: #1e293b; border: 1px solid #334155; border-radius: 8px; padding: 7px 9px;
        }
        .pt-name { font-size: 12px; font-weight: 700; color: #f8fafc; }
        .pt-sub { font-size: 10.5px; color: #94a3b8; }
        .msg { font-size: 11.5px; color: #86efac; min-height: 15px; }
      </style>
      <div class="panel" id="panel">
        <div class="hd">
          <span>OneHealth Sandbox &mdash; Test Patients</span>
          <button class="mini" id="btnQueue" style="background:#334155;">OP Queue</button>
        </div>
        <div class="bd">
          <div class="lbl">Add New Test Patient</div>
          <input id="ptName" placeholder="Patient Full Name (e.g. Mr. Karthik Raja)" />
          <div class="row">
            <select id="ptGender">
              <option value="Male">Male</option>
              <option value="Female">Female</option>
              <option value="Other">Other</option>
            </select>
            <input id="ptAge" type="number" min="1" max="120" placeholder="Age (years)" value="38" />
          </div>
          <div class="row">
            <input id="ptMobile" placeholder="Mobile (optional)" />
            <select id="ptDoctor"></select>
          </div>
          <div class="row">
            <button class="act ok" id="btnAddOpen">+ Add &amp; Open OP Form</button>
            <button class="act sec" id="btnAddQueue">+ Add to Queue</button>
          </div>
          <div class="msg" id="msg"></div>

          <div class="lbl" style="margin-top:4px;">Active Test Patients in OP Queue</div>
          <div class="pt-list" id="ptList"></div>
        </div>
      </div>
      <button class="pill-btn" id="toggleBtn">+ Add / Switch Test Patient</button>
    \`;

    const panel = shadow.getElementById('panel');
    const toggleBtn = shadow.getElementById('toggleBtn');
    const ptName = shadow.getElementById('ptName');
    const ptGender = shadow.getElementById('ptGender');
    const ptAge = shadow.getElementById('ptAge');
    const ptMobile = shadow.getElementById('ptMobile');
    const ptDoctor = shadow.getElementById('ptDoctor');
    const ptList = shadow.getElementById('ptList');
    const msg = shadow.getElementById('msg');

    async function loadPatients() {
      const res = await fetch('/api/sandbox/patients');
      const data = await res.json();
      if (!ptDoctor.options.length) {
        ptDoctor.innerHTML = (data.doctors || [])
          .map((d) => \`<option value="\${d.doctorId}">\${esc(d.doctorName)} (\${esc(d.department)})</option>\`)
          .join('');
      }
      ptList.innerHTML = (data.patients || []).map((pt) => \`
        <div class="pt-item">
          <div>
            <div class="pt-name">\${esc(pt.patientName)} (\${esc(pt.gender)} / \${esc(pt.age)})</div>
            <div class="pt-sub">\${esc(pt.uhid)} &bull; \${esc(pt.visitNumber)} &bull; \${esc(pt.doctorName)}</div>
          </div>
          <button class="mini" data-open="\${pt.id}">Open</button>
        </div>
      \`).join('');

      ptList.querySelectorAll('button[data-open]').forEach((btn) => {
        btn.onclick = () => {
          const id = Number(btn.getAttribute('data-open'));
          const found = (data.patients || []).find((p) => p.id === id);
          if (found) navigateAndOpenPatient(found, true);
        };
      });
    }

    async function createPatient(autoOpenForm) {
      const name = ptName.value.trim();
      if (!name) {
        msg.style.color = '#fca5a5';
        msg.textContent = 'Please enter a patient name.';
        return;
      }
      msg.style.color = '#7dd3fc';
      msg.textContent = 'Creating test patient...';
      const res = await fetch('/api/sandbox/patients', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          patientName: name,
          gender: ptGender.value,
          age: ptAge.value,
          mobile: ptMobile.value.trim(),
          doctorId: Number(ptDoctor.value || 101),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        msg.style.color = '#fca5a5';
        msg.textContent = data.error || 'Failed to add patient';
        return;
      }
      ptName.value = '';
      ptMobile.value = '';
      msg.style.color = '#86efac';
      msg.textContent = \`Added \${data.patient.patientName} (\${data.patient.visitNumber})\`;
      await loadPatients();
      await navigateAndOpenPatient(data.patient, autoOpenForm);
    }

    toggleBtn.onclick = () => {
      panel.classList.toggle('open');
      if (panel.classList.contains('open')) loadPatients();
    };
    shadow.getElementById('btnAddOpen').onclick = () => createPatient(true);
    shadow.getElementById('btnAddQueue').onclick = () => createPatient(false);
    shadow.getElementById('btnQueue').onclick = () => {
      location.hash = '#/forms/op-queue';
      location.reload();
    };

    document.body.appendChild(host);
    resumePendingOpenIfAny();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mountBar);
  } else {
    mountBar();
  }
})();`;
}

export function createOneHealthSandbox(port = 4200, options = {}) {
  const listenHost = options.host || process.env.ONEHEALTH_HOST || '127.0.0.1';
  const enableUiHelper = options.enableUiHelper ?? (process.env.SANDBOX_UI_HELPER !== '0');
  const patients = TEST_PATIENTS.map((pt) => ({ ...pt }));
  let nextPatientSeq = patients.length + 1;
  const savedAssessments = [];
  const finalSubmissions = [];
  const customMasters = {
    'presenting-complaints': [...SEED_COMPLAINTS],
    allergy: [...SEED_ALLERGIES],
    'general-examination': [
      { id: 6001, name: 'Pallor' },
      { id: 6002, name: 'Icterus' },
      { id: 6003, name: 'Cyanosis' },
      { id: 6004, name: 'Clubbing' },
      { id: 6005, name: 'Pedal Edema' },
      { id: 6006, name: 'Lymphadenopathy' },
    ],
    'clinical-history': [
      { id: 7001, name: 'Hypertension' },
      { id: 7002, name: 'Diabetes Mellitus' },
      { id: 7003, name: 'Diabetes' },
      { id: 7004, name: 'Bronchial Asthma' },
      { id: 7005, name: 'Hypothyroidism' },
      { id: 7006, name: 'Coronary Artery Disease' },
    ],
    advice: [
      { id: 7101, name: 'Drink plenty of fluids' },
      { id: 7102, name: 'Adequate rest' },
      { id: 7103, name: 'Low salt diet' },
      { id: 7104, name: 'Steam inhalation' },
    ],
    cardiovascular: [
      { id: 7201, name: 'S1 S2 normal' },
      { id: 7202, name: 'No murmur' },
    ],
    respiratory: [
      { id: 7301, name: 'Bilateral air entry clear' },
      { id: 7302, name: 'Normal vesicular breath sounds' },
    ],
    abdomen: [
      { id: 7401, name: 'Soft non tender' },
    ],
    cns: [
      { id: 7501, name: 'Conscious and oriented' },
    ],
    habit: [
      { id: 7601, name: 'Smoking' },
      { id: 7602, name: 'Alcohol' },
      { id: 7603, name: 'Tobacco' },
      { id: 7604, name: 'Caffeine' },
    ],
  };

  let nextCustomId = 8000;
  const jsCache = new Map();

  const server = http.createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': '*',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      });
      res.end();
      return;
    }

    // Derive the public base URL from the Host header the browser used (LAN IP or localhost),
    // accepting only plain host[:port] values so the header can't inject content into rewritten JS.
    const rawHost = String(req.headers.host || '');
    const safeHost = /^[A-Za-z0-9.-]+(?::\d{1,5})?$/.test(rawHost) ? rawHost : `127.0.0.1:${port}`;
    const url = new URL(req.url, `http://${safeHost}`);
    const p = url.pathname;
    const baseLocal = `http://${safeHost}/`;

    // ---- OneHealth AuthServer APIs ----
    if (p === '/authserver/api/organizations-by-user') {
      return sendJson(res, 200, [{ id: 1, name: 'skshospital' }]);
    }
    if (p === '/authserver/api/branches-by-user-organization') {
      return sendJson(res, 200, [{ id: 1, name: 'Salem' }]);
    }
    if (p === '/authserver/api/auth' && req.method === 'POST') {
      const body = await readBody(req);
      return sendJson(res, 200, {
        token: 'onehealth-sandbox-jwt-token',
        userId: body.username || 'dr.sharma',
      });
    }

    // ---- Sandbox Test Patient Management API (Add/List/Delete Test Patients without modifying OneHealth!) ----
    if (p === '/api/sandbox/patients' && req.method === 'GET') {
      return sendJson(res, 200, { patients, doctors: TEST_DOCTORS, templates: DOCTOR_TEMPLATES });
    }
    if (p === '/api/sandbox/patients' && req.method === 'POST') {
      const body = await readBody(req);
      const rawName = String(body.patientName || '').trim();
      if (!rawName) {
        return sendJson(res, 400, { error: 'Patient name is required' });
      }
      const doctorId = Number(body.doctorId || 101);
      const doc = TEST_DOCTORS.find((d) => d.doctorId === doctorId) || TEST_DOCTORS[0];
      const seq = nextPatientSeq++;
      const ageNum = Math.max(0, Math.min(120, Number.parseInt(String(body.age || '35'), 10) || 35));
      const gender = ['Male', 'Female', 'Other'].includes(body.gender) ? body.gender : 'Male';
      const dobYear = new Date().getFullYear() - ageNum;
      const nowIso = new Date().toISOString();
      const newPatient = {
        id: 9000 + seq,
        hisPatientId: 9000 + seq,
        hisPatientVisitId: 8000 + seq,
        uhid: `OH-2026-${String(1000 + seq)}`,
        visitNumber: `OP-2026-${String(seq).padStart(3, '0')}`,
        patientName: rawName,
        gender,
        age: `${ageNum} Y`,
        dob: `${dobYear}-01-15`,
        mobile: String(body.mobile || `9840${String(100000 + seq * 137).slice(-6)}`).trim(),
        doctorId: doc.doctorId,
        doctorName: doc.doctorName,
        visitStatus: 'CHECKED_IN',
        visitDate: nowIso,
        checkInTime: nowIso,
        nextFollowUpDate: null,
        insurance: Boolean(body.insurance),
        mlc: false,
      };
      patients.unshift(newPatient);
      return sendJson(res, 201, { patient: newPatient, total: patients.length });
    }
    if (p.startsWith('/api/sandbox/patients/') && req.method === 'DELETE') {
      const id = Number(p.slice('/api/sandbox/patients/'.length));
      const idx = patients.findIndex((pt) => pt.id === id);
      if (idx < 0) return sendJson(res, 404, { error: 'Test patient not found' });
      const [removed] = patients.splice(idx, 1);
      return sendJson(res, 200, { deleted: removed });
    }
    if (p === '/sandbox-patient-bar.js' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(renderSandboxPatientBarScript());
      return;
    }

    // ---- OneHealth OP Queue & Doctors APIs ----
    if (p === '/api/doctors-list') {
      return sendJson(res, 200, { message: 'success', data: TEST_DOCTORS });
    }
    if (p === '/api/op-queue-list-in-emr') {
      const doctorId = Number(url.searchParams.get('doctorId') || 0);
      const search = String(url.searchParams.get('search') || '').trim().toLowerCase();
      let filtered = doctorId ? patients.filter((pt) => pt.doctorId === doctorId) : patients;
      if (search) {
        filtered = filtered.filter(
          (pt) =>
            pt.patientName.toLowerCase().includes(search) ||
            pt.uhid.toLowerCase().includes(search) ||
            pt.visitNumber.toLowerCase().includes(search) ||
            pt.mobile.includes(search)
        );
      }
      return sendJson(res, 200, {
        message: 'success',
        data: {
          queue: filtered,
          count: {
            scheduledCount: 0,
            arrivedCount: filtered.length,
            checkedInCount: filtered.length,
            inReviewCount: 0,
            completedCount: 0,
            closedCount: 0,
            cancelledCount: 0,
          },
          totalElements: filtered.length,
        },
      });
    }

    // ---- Dynamic Doctor-Specific OP Template API ----
    if (p === '/api/get-template-details-by-templateId-and-doctorId') {
      const doctorId = Number(url.searchParams.get('doctorId') || 101);
      const components = DOCTOR_TEMPLATES[doctorId] || DOCTOR_TEMPLATES[101];
      return sendJson(res, 200, {
        message: 'success',
        data: [{ id: doctorId, templateName: `Doctor-${doctorId}-OP`, components }],
      });
    }

    // ---- Assessment Section Initial Load APIs ----
    if (p.startsWith('/api/op-assessment-get')) {
      return sendJson(res, 200, {
        message: 'success',
        data: {
          vitals: {},
          allergy: [],
          presentingComplaints: [],
          investigationValues: [],
          diagnosis: [],
          medication: [],
          generalWellness: {},
          clinicalHistory: [],
          familyHistory: [],
          generalExamination: [],
          systemicExamination: {},
          cardiovascular: [],
          respiratory: [],
          abdomen: [],
          cns: [],
          advice: [],
          habit: [],
        },
      });
    }

    // ---- Master APIs: Prescriptions ----
    if (p === '/api/medicationList' || p === '/pharmacy/api/products-his') {
      const q = (url.searchParams.get('productName') || '').trim().toLowerCase();
      const matched = SEED_PRESCRIPTIONS.filter(
        (m) =>
          !q ||
          m.name.toLowerCase().includes(q) ||
          m.moleculeNames.toLowerCase().includes(q) ||
          (m.aliases || []).some((a) => a.toLowerCase().includes(q))
      ).slice(0, 15);
      if (p.includes('products-his')) {
        return sendJson(res, 200, { content: matched });
      }
      return sendJson(res, 200, { message: 'success', data: { content: matched } });
    }

    // ---- Master APIs: Investigations / Services ----
    if (p === '/api/get-investigation-data') {
      const q = (url.searchParams.get('searchText') || '').trim().toLowerCase();
      const matched = SEED_INVESTIGATIONS.filter(
        (inv) =>
          !q ||
          inv.name.toLowerCase().includes(q) ||
          inv.code.toLowerCase().includes(q) ||
          (inv.aliases || []).some((a) => a.toLowerCase().includes(q))
      ).slice(0, 15);
      return sendJson(res, 200, { message: 'success', data: matched });
    }

    if (p === '/his/api/service-item-package-dtos') {
      const q = (url.searchParams.get('itemNameOrCode') || '').trim().toLowerCase();
      const matched = SEED_INVESTIGATIONS.filter(
        (inv) => !q || inv.name.toLowerCase().includes(q) || inv.code.toLowerCase().includes(q)
      );
      return sendJson(res, 200, [
        {
          serviceItemPriceBookList: matched.map((inv) => ({
            serviceItem: {
              id: inv.id,
              name: inv.name,
              type: inv.type,
              departmentId: inv.department,
              unit: { name: inv.unit },
              startEndTimeRequired: inv.startEndTimeRequired,
            },
          })),
        },
      ]);
    }

    // ---- Master APIs: Diagnosis ----
    if (p === '/api/diagnosis-master-get') {
      const q = (url.searchParams.get('name') || '').trim().toLowerCase();
      const matched = SEED_DIAGNOSES.filter(
        (d) =>
          !q ||
          d.name.toLowerCase().includes(q) ||
          d.code.toLowerCase().includes(q) ||
          (d.aliases || []).some((a) => a.toLowerCase().includes(q))
      ).slice(0, 15);
      return sendJson(res, 200, { message: 'success', data: matched });
    }
    if (p === '/api/diagnosis-master-save' && req.method === 'POST') {
      const body = await readBody(req);
      const item = { id: ++nextCustomId, masterId: nextCustomId, name: body.name, code: body.code || 'R69' };
      return sendJson(res, 200, { message: 'success', data: item });
    }

    // ---- Master APIs: Complaints, Allergies, General Exam, Clinical History ----
    if (p.startsWith('/api/components-master-get-by-name/')) {
      const type = p.slice('/api/components-master-get-by-name/'.length);
      const q = (url.searchParams.get('name') || '').trim().toLowerCase();
      const list = customMasters[type] || [];
      const matched = list.filter((it) => !q || it.name.toLowerCase().includes(q)).slice(0, 15);
      return sendJson(res, 200, { message: 'success', data: matched });
    }
    if (p.startsWith('/api/components-master-save/') && req.method === 'POST') {
      const type = p.slice('/api/components-master-save/'.length);
      const body = await readBody(req);
      const item = { id: ++nextCustomId, name: body.name };
      if (!customMasters[type]) customMasters[type] = [];
      customMasters[type].push(item);
      return sendJson(res, 200, { message: 'success', data: item });
    }

    // ---- Assessment Save Tracking (detects any unwanted auto-submit!) ----
    if (p === '/api/op-investigation-records-save' && req.method === 'POST') {
      const body = await readBody(req);
      savedAssessments.push({ at: new Date().toISOString(), payload: body });
      if (body.finalSave === true || body.assessmentStatus === 'COMPLETED') {
        finalSubmissions.push({ at: new Date().toISOString(), payload: body });
      }
      return sendJson(res, 200, { message: 'success', data: { responseData: body } });
    }

    // ---- Misc OneHealth Auxiliary Endpoints (templates, favorites, compliance panel, lab results) ----
    if (p === '/api/get-last-medication') {
      return sendJson(res, 200, { message: 'success', data: null });
    }
    if (p === '/api/get-uploaded-files') {
      return sendJson(res, 200, []);
    }
    if (
      p === '/api/get-labResults-header-for-haematologyAndBiochemistry' ||
      p === '/api/get-haematologyAndBiochemistry-labResults' ||
      p === '/api/get-radiology-results' ||
      p === '/api/get-histopathology-results' ||
      p.startsWith('/api/get-microbiology')
    ) {
      return sendJson(res, 200, []);
    }
    if (p.startsWith('/api/v1/')) {
      return sendJson(res, 200, []);
    }
    if (p.startsWith('/api/') || p.startsWith('/his/') || p.startsWith('/pharmacy/') || p.startsWith('/compliance')) {
      return sendJson(res, 200, { message: 'success', data: [] });
    }

    // ---- Serve Real Compiled OneHealth Angular 19 App Static Files ----
    let rel = p === '/' ? 'index.html' : p.replace(/^\/+/, '');
    let filePath = path.join(ONEHEALTH_DIST, rel);
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      // Angular SPA fallback (for /forms/patient-assessment, /forms/op-queue, /op/patient-assessment, /login)
      filePath = path.join(ONEHEALTH_DIST, 'index.html');
    }

    const ext = path.extname(filePath).toLowerCase();
    if (ext === '.html') {
      let html = fs.readFileSync(filePath, 'utf8')
        .replace(/<link[^>]*fonts\.googleapis\.com[^>]*>/gi, '')
        .replace(/<link[^>]*fonts\.gstatic\.com[^>]*>/gi, '');
      if (enableUiHelper && html.includes('</body>')) {
        html = html.replace('</body>', '<script src="/sandbox-patient-bar.js"></script></body>');
      }
      res.writeHead(200, { 'Content-Type': MIME['.html'] });
      res.end(html);
      return;
    }
    if (ext === '.js' || ext === '.mjs') {
      const cacheKey = `${baseLocal}|${filePath}`;
      let content = jsCache.get(cacheKey);
      if (!content) {
        content = fs.readFileSync(filePath, 'utf8')
          .replaceAll('http://172.17.1.236:8080/', baseLocal)
          .replaceAll('http://172.17.1.207:8080/', baseLocal)
          .replaceAll('http://172.17.1.207:8080', baseLocal.replace(/\/$/, ''))
          .replaceAll('http://172.17.1.23:8096/', baseLocal)
          .replaceAll('http://172.17.1.201:3000/', baseLocal)
          .replaceAll('http://172.17.1.43:8080/', baseLocal)
          .replaceAll('http://172.17.1.23:8102/', baseLocal)
          .replaceAll('http://localhost:8105/', baseLocal);
        if (jsCache.size >= 128) {
          const oldest = jsCache.keys().next().value;
          if (oldest !== undefined) jsCache.delete(oldest);
        }
        jsCache.set(cacheKey, content);
      }
      res.writeHead(200, { 'Content-Type': MIME[ext] });
      res.end(content);
      return;
    }

    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    fs.createReadStream(filePath).pipe(res);
  });

  return {
    server,
    patients,
    savedAssessments,
    finalSubmissions,
    start() {
      return new Promise((resolve) => {
        server.listen(port, listenHost, () => {
          const boundPort = server.address()?.port ?? port;
          resolve({ host: listenHost, port: boundPort, url: `http://127.0.0.1:${boundPort}` });
        });
      });
    },
    close() {
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

if (process.argv[1] && process.argv[1].endsWith('onehealth-sandbox.mjs')) {
  const port = Number(process.env.ONEHEALTH_PORT || 4200);
  const sandbox = createOneHealthSandbox(port);
  sandbox.start().then(({ url }) => {
    console.log(`[onehealth-sandbox] Serving REAL OneHealth Angular UI on ${url}`);
    console.log(`[onehealth-sandbox] Seeded ${TEST_PATIENTS.length} test patients across ${TEST_DOCTORS.length} dynamic doctor templates`);
  });
}
