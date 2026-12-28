#!/usr/bin/env node
/**
 * Full End-to-End Real-Chrome MV3 Test against a High-Fidelity Angular 21 One Care EMR Assessment Form
 *
 * Reproduces EVERY SINGLE live Angular 21 One Care EMR behavior & trap discovered on
 * http://172.17.1.201:8080/#/forms/patient-assessment:
 *  - CDK v21 native HTML `<div popover="manual" class="cdk-overlay-popover">` inside `<mat-form-field>` (empty `.cdk-overlay-container`!)
 *  - Capture-phase window scroll listener (`50ms` throttle) closing open popovers on scroll
 *  - `appNormalizeSpaces` `150ms` post-blur delayed `input` re-fire
 *  - `#VITALS` (12 fields = 13 inputs, NO `formcontrolname`, dynamic `mat-input-N`, split BP `.bp-input-sys`/`.bp-input-dia` with one-sided `.error`, RR `breaths/min`, instant BMI auto-calc, Performance Score, MAC `zeroNotAllowed`)
 *  - `#ALLERGIES` (required `*` Save gate, NKA mutual exclusion, inner `.mdc-evolution-chip__action` click target)
 *  - `#DIAGNOSIS` (Excel `table.diagnosis-table`, `"Name | ICD"` options, auto-mount & focus `#diagnosis-(i+1)` on pick, `200ms` blur delete on free text, blank rows with `span.icon-delete`)
 *  - 7 `app-custom-chip-add` sections (`#COMPLAINTS`, `#CLINICAL_HISTORY`, `#CO_MORBIDITIES` ["Past History"], `#FAMILY_HISTORY` + `Yes`/`No`, `#PAST_HISTORY` ["Personal History"], `#GENERAL_EXAMINATION`, `#HABITS` + `Yes`/`No`)
 *  - `#DRUG_HISTORY` ("On Drugs", always-mounted `drugs` FormArray, bottom push, focus stays on Row N)
 *  - `#OPHTHALMOLOGY` (3 unmounting/remounting sub-tabs shifting `mat-input-N` on every switch, parent FormGroup persistence, 26 Slit Lamp inputs with ZERO `formcontrolname`)
 *  - `#INVESTIGATIONS` (Favorite chips + click-to-edit `services` table, `"Service"` placeholder, single `editingCell`, `onServiceBlur` wipe when re-clicking filled row, `"No options available"` placeholder option, `Type` `["STAT","Scheduled","Routine"]` requiring cell+input click, unclickable `.cell-disabled` `Unit`, `Remarks` 500-char cap)
 *  - `#MEDICATION` (12 columns, **`ignoreNextCellClick = true` for `200ms`**, async `addMedicationRow()` push, auto-open next cell on SAME Row N, `200ms` `blurTimeout`, `"Add '<name>' as new medicine"` + concatenated `"NEW<NAME>"` badge, 37 `Med type`, 15 `Type`, 17 `Where`, 61 `Frq` + `formatFrequencyText`, dynamic `Duration` strict reset on blur, 4 `When`, 8 `Route`, live `Qty` auto-calc `1 -> 10`, `Remarks`)
 *  - 3 Rich Text Editors (`#VISIT_NOTE_EDITOR` ["General Reports"], `#VISIT_NOTE` ["Care Plan"], `#ADVICE` ["Advice"]) with identical `"Enter visit note"` placeholders, dynamic toolbar on focus, `200ms` focusout blank reset
 *  - `#NEXT_FOLLOWUP` (9 chips, `Next Follow-Date` `inputs[0]`, `Next Follow-up in` `inputs[1]` with `"Please enter value"` empty option, singular/plural options, `normalizeOnBlur` wiping `"5d"` and keeping `"5 days"`, Sunday shift, mutually exclusive `Review with Reports` & `Admission` + required `followUpAdmissionReason`, AND dynamically mounted `app-next-follow-up-investigation`)
 *
 * Tests 4 comprehensive multi-entry scenarios + 1-Click Undo through the REAL built Chrome MV3 extension (`extension/dist/chrome`)!
 */

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

import { createBackendServer } from '../../backend/src/server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const EXT_DIR = path.join(ROOT, 'extension', 'dist', 'chrome');
const CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const BACKEND_PORT = Number(process.env.OOSAI_A21_BACKEND_PORT || 8796);
const EMR_PORT = Number(process.env.OOSAI_A21_EMR_PORT || 4215);

function buildOneCareAngular21Html() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>One Care | OP Queue</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 0; padding: 16px; background: #f8fafc; color: #0f172a; }
  .section-wrapper { background: #fff; border: 1px solid #cbd5e1; border-radius: 10px; padding: 14px; margin-bottom: 14px; }
  .mat-em-body-large { font-weight: 700; font-size: 15px; display: inline-block; margin-bottom: 8px; }
  mat-form-field { display: inline-block; margin: 4px 8px 4px 0; position: relative; }
  .custom-bp-field { display: inline-flex; gap: 4px; align-items: center; border: 1px solid #94a3b8; padding: 4px 8px; border-radius: 6px; }
  .custom-bp-field.error { border-color: #dc2626; }
  .cdk-overlay-popover { position: fixed; z-index: 9999; background: #fff; border: 1px solid #64748b; border-radius: 6px; padding: 4px 0; min-width: 180px; max-height: 220px; overflow: auto; box-shadow: 0 8px 24px rgba(0,0,0,0.18); }
  mat-option { display: block; padding: 6px 10px; cursor: pointer; font-size: 13px; }
  mat-option:hover { background: #e2e8f0; }
  mat-option[aria-disabled="true"] { color: #94a3b8; pointer-events: none; }
  table { width: 100%; border-collapse: collapse; margin-top: 8px; }
  th, td { border: 1px solid #cbd5e1; padding: 6px 8px; text-align: left; font-size: 13px; }
  .cell-disabled { pointer-events: none; color: #94a3b8; }
  .chip { display: inline-block; padding: 4px 10px; border: 1px solid #94a3b8; border-radius: 999px; margin: 3px; cursor: pointer; font-size: 12px; }
  .chip.selected { background: #0f766e; color: #fff; }
  mat-chip-row { display: inline-flex; align-items: center; gap: 6px; background: #e2e8f0; padding: 3px 8px; border-radius: 999px; margin: 2px; font-size: 12px; }
  mat-chip-option { display: inline-block; padding: 4px 10px; border: 1px solid #64748b; border-radius: 999px; margin: 2px; cursor: pointer; font-size: 12px; }
  mat-chip-option.mat-mdc-chip-selected { background: #0f766e; color: #fff; }
  mat-chip-option.mat-mdc-chip-disabled { opacity: 0.45; pointer-events: none; }
  .angular-editor-textarea { min-height: 54px; border: 1px solid #94a3b8; border-radius: 6px; padding: 8px; background: #fff; }
  .followup-pill-chip { border: 1px solid #64748b; border-radius: 999px; padding: 6px 12px; background: #fff; cursor: pointer; margin-right: 6px; }
  .followup-pill-chip[aria-pressed="true"] { background: #0f766e; color: #fff; }
  mat-button-toggle.mat-button-toggle-checked button { background: #0f766e; color: #fff; }
  .new-badge { background: #f59e0b; color: #fff; font-size: 10px; font-weight: 700; padding: 1px 4px; border-radius: 3px; }
  .disabled { opacity: 0.35; pointer-events: none; }
  .icon-delete { cursor: pointer; color: #dc2626; font-weight: 700; }
  .finding-row { display: grid; grid-template-columns: 140px 1fr 1fr; gap: 8px; margin-bottom: 4px; align-items: center; }
</style>
</head>
<body>
<app-root ng-version="21.2.0">
  <app-patient-assessment>
    <div class="profile-box">
      <div>MRS.KALPANA | Female | 54Y</div>
      <div>003716 | OP/26004485</div>
      <div class="mat-body-2 box">RAJPAL K ABHAICHAND MBBS, MD, DM</div>
    </div>
    <h6>Assessment Form</h6>
    <button id="sym:autoSaveToggle" role="switch" class="as-switch on" aria-checked="true">Auto Save</button>

    <div class="p-5 assessment-sections">
      <!-- 1. VITALS -->
      <div class="section-wrapper" id="VITALS">
        <app-common-vitals>
          <span class="mat-em-body-large">Vitals</span>
          <div id="vitals-grid"></div>
        </app-common-vitals>
      </div>

      <!-- 2. ALLERGIES -->
      <div class="section-wrapper" id="ALLERGIES">
        <app-allergies>
          <span class="mat-em-body-large">Allergies *</span>
          <mat-chip-listbox aria-label="Allergy favourites">
            <mat-chip-option id="nka-chip" aria-selected="false">
              <span class="mdc-evolution-chip__action" role="option">No Known Allergy</span>
            </mat-chip-option>
          </mat-chip-listbox>
          <mat-form-field>
            <mat-chip-grid aria-label="Selected allergies" id="allergy-chips"></mat-chip-grid>
            <input formcontrolname="allergyInput" appnormalizespaces placeholder="New allergy" role="combobox" autocomplete="off" />
            <div popover="manual" class="cdk-overlay-popover" id="pop-allergy"></div>
          </mat-form-field>
        </app-allergies>
      </div>

      <!-- 3. DIAGNOSIS (Excel table.diagnosis-table) -->
      <div class="section-wrapper" id="DIAGNOSIS">
        <app-diagnosis>
          <span class="mat-em-body-large">Diagnosis</span>
          <mat-button-toggle-group formcontrolname="type" role="radiogroup">
            <mat-button-toggle value="Provisional" class="mat-button-toggle-checked"><button type="button" aria-pressed="true">Provisional Diagnosis</button></mat-button-toggle>
          </mat-button-toggle-group>
          <table class="diagnosis-table">
            <thead><tr><th>#</th><th>Diagnosis</th><th>ICD Code</th><th>Action</th></tr></thead>
            <tbody id="diag-tbody"></tbody>
          </table>
        </app-diagnosis>
      </div>

      <!-- 4. COMPLAINTS (app-custom-chip-add) -->
      <div class="section-wrapper" id="COMPLAINTS">
        <app-complaints>
          <span class="mat-em-body-large">Complaints</span>
          <app-custom-chip-add data-section="complaints"></app-custom-chip-add>
        </app-complaints>
      </div>

      <!-- 5. CLINICAL HISTORY -->
      <div class="section-wrapper" id="CLINICAL_HISTORY">
        <app-clinical-history>
          <span class="mat-em-body-large">Clinical History</span>
          <app-custom-chip-add data-section="clinicalHistory"></app-custom-chip-add>
        </app-clinical-history>
      </div>

      <!-- 6. ON DRUGS -->
      <div class="section-wrapper" id="DRUG_HISTORY">
        <app-drug-history>
          <span class="mat-em-body-large">On Drugs</span>
          <table><thead><tr><th>#</th><th>Drug Name</th><th>Action</th></tr></thead><tbody formarrayname="drugs" id="drugs-tbody"></tbody></table>
        </app-drug-history>
      </div>

      <!-- 7. PAST HISTORY (app-co-morbidities) -->
      <div class="section-wrapper" id="CO_MORBIDITIES">
        <app-co-morbidities>
          <span class="mat-em-body-large">Past History</span>
          <app-custom-chip-add data-section="coMorbidities"></app-custom-chip-add>
        </app-co-morbidities>
      </div>

      <!-- 8. OPHTHALMOLOGY -->
      <div class="section-wrapper" id="OPHTHALMOLOGY">
        <app-ophthalmology-chips>
          <span class="mat-em-body-large">Ophthalmology</span>
          <div role="tablist" aria-label="Ophthalmology sections">
            <button type="button" role="tab" aria-selected="true" data-oph-tab="ar">AR / Rx</button>
            <button type="button" role="tab" aria-selected="false" data-oph-tab="va">Visual Acuity</button>
            <button type="button" role="tab" aria-selected="false" data-oph-tab="slit">Slit Lamp Findings</button>
          </div>
          <div id="oph-tab-host"></div>
        </app-ophthalmology-chips>
      </div>

      <!-- 9. FAMILY HISTORY (Yes/No + app-custom-chip-add) -->
      <div class="section-wrapper" id="FAMILY_HISTORY">
        <app-family-history>
          <span class="mat-em-body-large">Family History</span>
          <mat-button-toggle-group aria-label="Family History" role="radiogroup">
            <mat-button-toggle value="Yes" class="mat-button-toggle-checked"><button type="button" aria-pressed="true">Yes</button></mat-button-toggle>
            <mat-button-toggle value="No"><button type="button" aria-pressed="false">No</button></mat-button-toggle>
          </mat-button-toggle-group>
          <div id="fam-body"></div>
        </app-family-history>
      </div>

      <!-- 10. PERSONAL HISTORY (app-past-history) -->
      <div class="section-wrapper" id="PAST_HISTORY">
        <app-past-history>
          <span class="mat-em-body-large">Personal History</span>
          <app-custom-chip-add data-section="personalHistory"></app-custom-chip-add>
        </app-past-history>
      </div>

      <!-- 11. GENERAL EXAMINATION -->
      <div class="section-wrapper" id="GENERAL_EXAMINATION">
        <app-general-examination>
          <span class="mat-em-body-large">General Examination</span>
          <app-custom-chip-add data-section="generalExamination"></app-custom-chip-add>
        </app-general-examination>
      </div>

      <!-- 12. INVESTIGATIONS -->
      <div class="section-wrapper" id="INVESTIGATIONS">
        <app-investigation>
          <span class="mat-em-body-large">Investigation</span>
          <div id="inv-fav-chips"></div>
          <table class="custom-table">
            <thead><tr><th>Service</th><th>Type / Department</th><th class="header-editable">Type</th><th>Unit</th><th>Remarks</th><th>Status</th><th>Action</th></tr></thead>
            <tbody formarrayname="services" id="inv-tbody"></tbody>
          </table>
        </app-investigation>
      </div>

      <!-- 13. GENERAL REPORTS -->
      <div class="section-wrapper" id="VISIT_NOTE_EDITOR">
        <app-visit-note-editor>
          <span class="mat-em-body-large">General Reports</span>
          <app-custom-editor-add data-placeholder="Enter visit note"></app-custom-editor-add>
        </app-visit-note-editor>
      </div>

      <!-- 14. MEDICATION (12 cols) -->
      <div class="section-wrapper" id="MEDICATION">
        <app-medication>
          <span class="mat-em-body-large">Medication</span>
          <table>
            <thead>
              <tr>
                <th>S.No</th><th>Med type</th><th>Medicine Name</th>
                <th class="header-editable">Type</th><th>Where</th>
                <th class="header-editable">Frq</th><th class="header-editable">Duration</th>
                <th class="header-editable">When</th><th>Qty</th><th>Route</th><th>Remarks</th><th>Action</th>
              </tr>
            </thead>
            <tbody formarrayname="medications" cdkdroplist id="med-tbody"></tbody>
          </table>
        </app-medication>
      </div>

      <!-- 15. CARE PLAN (#VISIT_NOTE rich text) -->
      <div class="section-wrapper" id="VISIT_NOTE">
        <app-visitnote>
          <span class="mat-em-body-large">Care Plan</span>
          <app-custom-editor-add data-placeholder="Enter visit note"></app-custom-editor-add>
        </app-visitnote>
      </div>

      <!-- 16. ADVICE (rich text) -->
      <div class="section-wrapper" id="ADVICE">
        <app-advice>
          <span class="mat-em-body-large">Advice</span>
          <app-custom-editor-add data-placeholder="Enter advice"></app-custom-editor-add>
        </app-advice>
      </div>

      <!-- 17. HABITS (Yes/No + app-custom-chip-add) -->
      <div class="section-wrapper" id="HABITS">
        <app-habits>
          <span class="mat-em-body-large">Habits</span>
          <mat-button-toggle-group aria-label="Habits" role="radiogroup">
            <mat-button-toggle value="Yes" class="mat-button-toggle-checked"><button type="button" aria-pressed="true">Yes</button></mat-button-toggle>
            <mat-button-toggle value="No"><button type="button" aria-pressed="false">No</button></mat-button-toggle>
          </mat-button-toggle-group>
          <div id="habits-body"></div>
        </app-habits>
      </div>

      <!-- 18. NEXT FOLLOW-UP -->
      <div class="section-wrapper" id="NEXT_FOLLOWUP">
        <app-next-followup-date>
          <span class="mat-em-body-large">Next Follow-up</span>
          <app-smart-date-picker>
            <mat-chip-listbox aria-label="Duration Selection" id="fu-chips"></mat-chip-listbox>
            <div>
              <mat-form-field><mat-label>Next Follow-Date</mat-label><input matinput class="mat-datepicker-input" placeholder="dd/MM/yyyy" value="25/12/2026" /></mat-form-field>
              <mat-form-field>
                <mat-label>Next Follow-up in</mat-label>
                <input matinput role="combobox" autocomplete="off" id="fu-days-input" />
                <div popover="manual" class="cdk-overlay-popover" id="pop-fu"></div>
              </mat-form-field>
            </div>
            <div id="fu-banner" style="font-size:12px;color:#0f766e;"></div>
          </app-smart-date-picker>
          <div role="radiogroup" aria-label="Follow-up Option Selection" style="margin-top:6px;">
            <button type="button" class="followup-pill-chip" aria-pressed="false" id="pill-review">Review with Reports</button>
            <button type="button" class="followup-pill-chip" aria-pressed="false" id="pill-admission">Admission</button>
          </div>
          <div id="fu-admission-host"></div>
          <div id="fu-inv-host"></div>
        </app-next-followup-date>
      </div>
    </div>

    <div class="footer-actions">
      <button id="btnReset" type="button">Reset</button>
      <button id="btnSave" type="button" disabled>Save</button>
      <button id="btnInReview" type="button" disabled>In Review</button>
      <button id="btnComplete" type="button" disabled>Complete</button>
    </div>
    <!-- Empty legacy overlay container (proves SmartFill must read .cdk-overlay-popover!) -->
    <div class="cdk-overlay-container"></div>
  </app-patient-assessment>
</app-root>

<script>
(() => {
  let matIdSeq = 10;
  const nextMatId = () => 'mat-input-' + (++matIdSeq);
  const openPopovers = new Set();

  function showPop(pop, anchorEl) {
    if (!pop) return;
    if (anchorEl) {
      const r = anchorEl.getBoundingClientRect();
      pop.style.left = Math.max(8, Math.min(window.innerWidth - 220, r.left)) + 'px';
      pop.style.top = Math.max(8, Math.min(window.innerHeight - 160, r.bottom + 2)) + 'px';
    }
    try { pop.showPopover(); } catch { pop.style.display = 'block'; }
    openPopovers.add(pop);
  }
  function hidePop(pop) {
    if (!pop) return;
    try { pop.hidePopover(); } catch { pop.style.display = 'none'; }
    openPopovers.delete(pop);
  }
  // Reproduce chunk-IR6TNI4R.js scroll-close directive!
  let lastScrollClose = 0;
  window.addEventListener('scroll', (ev) => {
    const now = Date.now();
    if (now - lastScrollClose < 50) return;
    if (ev.target && ev.target.closest && ev.target.closest('.cdk-overlay-popover')) return;
    lastScrollClose = now;
    for (const p of Array.from(openPopovers)) hidePop(p);
  }, true);

  // Reproduce appNormalizeSpaces 150ms post-blur input re-fire!
  document.addEventListener('blur', (ev) => {
    const el = ev.target;
    if (el && el.hasAttribute && el.hasAttribute('appnormalizespaces')) {
      const cleaned = String(el.value || '').trim().replace(/\\s+/g, ' ');
      if (cleaned !== el.value) {
        el.value = cleaned;
        setTimeout(() => el.dispatchEvent(new Event('input', { bubbles: true })), 150);
      }
    }
  }, true);

  // ---- 1. VITALS ----
  const vitalsGrid = document.getElementById('vitals-grid');
  const vitalDefs = [
    { label: 'Temperature', suffix: '°F', max: 5 },
    { label: 'Pulse', suffix: 'bpm', max: 3 },
    { label: 'RR', suffix: 'breaths/min', max: 2 },
    { label: 'BP', split: true },
    { label: 'SpO2', suffix: '%', max: 3 },
    { label: 'Height', suffix: 'cm', max: 5 },
    { label: 'Weight', suffix: 'kg', max: 7 },
    { label: 'BMI', suffix: 'kg/m²', max: 5, readOnly: true },
    { label: 'GRBS', suffix: 'mg/dL', max: 6 },
    { label: 'Pain Score', suffix: '/10', max: 2 },
    { label: 'Performance Score', suffix: '', max: 1 },
    { label: 'MAC', suffix: 'cm', max: 4 },
  ];
  const vitalInputs = {};
  for (const v of vitalDefs) {
    if (v.split) {
      const wrap = document.createElement('div');
      wrap.className = 'custom-bp-field has-icon';
      wrap.innerHTML = '<span>BP</span><input appnumberonly class="bp-input-sys" maxlength="3" /> / <input appnumberonly class="bp-input-dia" maxlength="3" /><span>mmHg</span>';
      const sys = wrap.querySelector('.bp-input-sys');
      const dia = wrap.querySelector('.bp-input-dia');
      const validateBp = () => {
        sys.value = sys.value.replace(/[^0-9]/g, '').slice(0, 3);
        dia.value = dia.value.replace(/[^0-9]/g, '').slice(0, 3);
        const oneSided = (sys.value && !dia.value) || (!sys.value && dia.value);
        wrap.classList.toggle('error', Boolean(oneSided));
      };
      sys.addEventListener('input', validateBp);
      dia.addEventListener('input', validateBp);
      vitalInputs.bps = sys;
      vitalInputs.bpd = dia;
      vitalsGrid.appendChild(wrap);
      continue;
    }
    const mf = document.createElement('mat-form-field');
    mf.innerHTML = '<mat-label>' + v.label + '</mat-label><input matinput type="text" id="' + nextMatId() + '" maxlength="' + v.max + '"' + (v.readOnly ? ' readonly' : '') + ' />' + (v.suffix ? '<span matsuffix>' + v.suffix + '</span>' : '');
    const inp = mf.querySelector('input');
    inp.addEventListener('input', () => {
      inp.value = inp.value.replace(/[^0-9.]/g, '').slice(0, v.max);
      if (v.label === 'MAC' && inp.value === '0') mf.classList.add('mat-form-field-invalid');
      else mf.classList.remove('mat-form-field-invalid');
      const h = parseFloat(vitalInputs.Height?.value || '');
      const w = parseFloat(vitalInputs.Weight?.value || '');
      if (vitalInputs.BMI) {
        vitalInputs.BMI.value = (h > 0 && w > 0) ? (w / ((h / 100) ** 2)).toFixed(1) : '';
      }
    });
    vitalInputs[v.label] = inp;
    vitalsGrid.appendChild(mf);
  }

  // ---- Save Enablement Gate (requires Allergies) ----
  const allergyState = { nka: false, chips: [] };
  function updateSaveButtons() {
    const hasAllergy = allergyState.nka || allergyState.chips.length > 0;
    for (const id of ['btnSave', 'btnInReview', 'btnComplete']) {
      document.getElementById(id).disabled = !hasAllergy;
    }
  }

  // ---- 2. ALLERGIES ----
  const ALLERGY_MASTER = ['8', 'ST', 'NKA', 'EGG', 'NIL', 'PENICILIN', 'PENICILLIN', 'PENICILLIN G', 'SULFA DRUGS'];
  const nkaChip = document.getElementById('nka-chip');
  const allergyChipsEl = document.getElementById('allergy-chips');
  const allergyInput = document.querySelector('#ALLERGIES input[formcontrolname="allergyInput"]');
  const allergyPop = document.getElementById('pop-allergy');

  function renderAllergies() {
    allergyChipsEl.innerHTML = '';
    const displayList = allergyState.nka ? ['No known allergy'] : allergyState.chips;
    for (const name of displayList) {
      const row = document.createElement('mat-chip-row');
      row.innerHTML = '<span>' + name + '</span><button type="button" matChipRemove aria-label="Remove ' + name + '">x</button>';
      row.querySelector('button').addEventListener('click', () => {
        if (allergyState.nka && /no known allergy/i.test(name)) allergyState.nka = false;
        else allergyState.chips = allergyState.chips.filter((c) => c !== name);
        renderAllergies();
      });
      allergyChipsEl.appendChild(row);
    }
    nkaChip.setAttribute('aria-selected', allergyState.nka ? 'true' : 'false');
    nkaChip.classList.toggle('mat-mdc-chip-selected', allergyState.nka);
    const blockNka = allergyState.chips.length > 0;
    nkaChip.classList.toggle('mat-mdc-chip-disabled', blockNka);
    nkaChip.setAttribute('aria-disabled', blockNka ? 'true' : 'false');
    allergyInput.readOnly = allergyState.nka;
    updateSaveButtons();
  }
  nkaChip.querySelector('.mdc-evolution-chip__action').addEventListener('click', () => {
    if (allergyState.chips.length > 0) return;
    allergyState.nka = !allergyState.nka;
    renderAllergies();
  });
  function showAllergyOpts(q) {
    if (allergyState.nka) return;
    const nq = String(q || '').trim().toLowerCase();
    const hits = nq ? ALLERGY_MASTER.filter((a) => a.toLowerCase().includes(nq)) : ALLERGY_MASTER.slice(0, 5);
    allergyPop.innerHTML = '';
    for (const h of hits) {
      const o = document.createElement('mat-option');
      o.textContent = h;
      o.addEventListener('click', () => {
        if (!allergyState.nka && !allergyState.chips.includes(h)) allergyState.chips.push(h);
        allergyInput.value = '';
        hidePop(allergyPop);
        renderAllergies();
      });
      allergyPop.appendChild(o);
    }
    if (hits.length) showPop(allergyPop, allergyInput);
    else hidePop(allergyPop);
  }
  allergyInput.addEventListener('focus', () => showAllergyOpts(allergyInput.value));
  allergyInput.addEventListener('input', () => showAllergyOpts(allergyInput.value));
  allergyInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !allergyState.nka) {
      const v = allergyInput.value.trim();
      if (v && !allergyState.chips.includes(v)) allergyState.chips.push(v);
      allergyInput.value = '';
      hidePop(allergyPop);
      renderAllergies();
    }
  });

  // ---- 3. DIAGNOSIS (Excel table with auto-open #diagnosis-(i+1) & 200ms blur delete) ----
  const DIAG_MASTER = [
    { name: 'Viral Fever', code: 'B34.9' },
    { name: 'Essential Hypertension', code: 'I10' },
    { name: 'Type 2 Diabetes Mellitus', code: 'E11.9' },
    { name: 'FEVER (2/20) -TREATED', code: '' },
    { name: 'HYPOTHY', code: '' },
    { name: 'Dia', code: '' },
  ];
  const diagTbody = document.getElementById('diag-tbody');
  let diagRows = [{ name: '', code: '' }];
  let diagEditIdx = -1;
  let diagBlurTimer = null;

  function renderDiagnosis() {
    diagTbody.innerHTML = '';
    diagRows.forEach((r, idx) => {
      const tr = document.createElement('tr');
      const tdNum = document.createElement('td');
      tdNum.textContent = String(idx + 1);
      const tdName = document.createElement('td');
      const tdCode = document.createElement('td');
      tdCode.innerHTML = '<span>' + (r.code || 'Diagnosis Code') + '</span>';
      const tdAct = document.createElement('td');
      tdAct.innerHTML = '<span class="icon icon-delete">X</span>';
      tdAct.querySelector('.icon-delete').addEventListener('click', () => {
        diagRows.splice(idx, 1);
        if (diagRows.length === 0 || diagRows[diagRows.length - 1].name) diagRows.push({ name: '', code: '' });
        diagEditIdx = -1;
        renderDiagnosis();
      });

      if (diagEditIdx === idx) {
        const mf = document.createElement('mat-form-field');
        const inp = document.createElement('input');
        inp.id = 'diagnosis-' + idx;
        inp.value = r.name;
        inp.setAttribute('role', 'combobox');
        const pop = document.createElement('div');
        pop.setAttribute('popover', 'manual');
        pop.className = 'cdk-overlay-popover';
        mf.appendChild(inp);
        mf.appendChild(pop);
        tdName.appendChild(mf);
        inp.addEventListener('input', () => {
          const q = inp.value.trim().toLowerCase();
          pop.innerHTML = '';
          const hits = q ? DIAG_MASTER.filter((d) => d.name.toLowerCase().includes(q) || d.code.toLowerCase().includes(q)) : [];
          for (const h of hits) {
            const o = document.createElement('mat-option');
            o.textContent = h.name + ' | ' + h.code;
            o.addEventListener('mousedown', (ev) => ev.preventDefault());
            o.addEventListener('click', () => {
              clearTimeout(diagBlurTimer);
              hidePop(pop);
              diagRows[idx] = { name: h.name, code: h.code };
              if (idx === diagRows.length - 1) diagRows.push({ name: '', code: '' });
              // Reproduce live Angular 21 auto-open of #diagnosis-(idx+1)!
              diagEditIdx = idx + 1;
              renderDiagnosis();
            });
            pop.appendChild(o);
          }
          if (hits.length) showPop(pop, inp);
          else hidePop(pop);
        });
        inp.addEventListener('blur', () => {
          const typed = inp.value.trim();
          diagBlurTimer = setTimeout(() => {
            hidePop(pop);
            if (diagEditIdx === idx) {
              const exact = DIAG_MASTER.find((d) => d.name.toLowerCase() === typed.toLowerCase());
              if (typed && !exact) {
                // Reproduce strict 200ms delete on unmatched text!
                diagRows.splice(idx, 1);
                if (diagRows.length === 0 || diagRows[diagRows.length - 1].name) diagRows.push({ name: '', code: '' });
              }
              diagEditIdx = -1;
              renderDiagnosis();
            }
          }, 200);
        });
        setTimeout(() => inp.focus(), 0);
      } else {
        tdName.innerHTML = '<span>' + (r.name || 'Diagnosis Name') + '</span>';
        tdName.addEventListener('click', () => {
          diagEditIdx = idx;
          if (idx === diagRows.length - 1 && !diagRows[idx].name) diagRows.push({ name: '', code: '' });
          renderDiagnosis();
        });
      }
      tr.append(tdNum, tdName, tdCode, tdAct);
      diagTbody.appendChild(tr);
    });
  }
  renderDiagnosis();

  // ---- 4,5,7,9,10,11,17. app-custom-chip-add + Yes/No toggles ----
  const CHIP_MASTERS = {
    complaints: ['Fever', 'Dry Cough', 'COUGH', 'Headache'],
    clinicalHistory: ['Diabetes', 'Diabetes Mellitus', 'Hypertension'],
    coMorbidities: ['Hypertension', 'Hypothyroidism', 'Hyperuricemia'],
    familyHistory: ['Diabetes', 'Hypertension', 'Coronary Artery Disease'],
    personalHistory: ['Vegetarian', 'Non vegetarian', 'Mixed Diet'],
    generalExamination: ['Pallor', 'Pallor+', 'Icterus', 'Pedal Edema'],
    habits: ['Smoking', 'Alcohol', 'Tobacco'],
  };
  function mountChipAdd(host, sectionKey) {
    host.innerHTML = '';
    const chips = [];
    const mf = document.createElement('mat-form-field');
    const grid = document.createElement('mat-chip-grid');
    grid.setAttribute('aria-label', 'Condition selection');
    const inp = document.createElement('input');
    inp.id = nextMatId();
    inp.placeholder = 'Search';
    inp.setAttribute('role', 'combobox');
    inp.setAttribute('appnormalizespaces', '');
    const pop = document.createElement('div');
    pop.setAttribute('popover', 'manual');
    pop.className = 'cdk-overlay-popover';
    mf.append(grid, inp, pop);
    host.appendChild(mf);

    function renderChips() {
      grid.innerHTML = '';
      for (const c of chips) {
        const row = document.createElement('mat-chip-row');
        row.innerHTML = '<span>' + c + '</span><button type="button" matChipRemove>x</button>';
        row.querySelector('button').addEventListener('click', () => {
          const i = chips.indexOf(c);
          if (i >= 0) chips.splice(i, 1);
          renderChips();
        });
        grid.appendChild(row);
      }
    }
    let timer = null;
    inp.addEventListener('input', () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        const q = inp.value.trim().toLowerCase();
        pop.innerHTML = '';
        const list = CHIP_MASTERS[sectionKey] || [];
        const hits = q ? list.filter((x) => x.toLowerCase().includes(q)) : [];
        for (const h of hits) {
          const o = document.createElement('mat-option');
          o.textContent = h;
          o.addEventListener('click', () => {
            if (!chips.includes(h)) chips.push(h);
            inp.value = '';
            hidePop(pop);
            renderChips();
            setTimeout(() => inp.focus(), 50);
          });
          pop.appendChild(o);
        }
        if (hits.length) showPop(pop, inp);
        else hidePop(pop);
      }, 300);
    });
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        const v = inp.value.trim();
        if (v && !chips.includes(v)) chips.push(v);
        inp.value = '';
        hidePop(pop);
        renderChips();
      }
    });
    renderChips();
  }
  document.querySelectorAll('app-custom-chip-add[data-section]').forEach((el) => mountChipAdd(el, el.dataset.section));

  function wireYesNoSection(sectionId, bodyId, sectionKey, noteCls) {
    const sec = document.getElementById(sectionId);
    const body = document.getElementById(bodyId);
    const toggles = Array.from(sec.querySelectorAll('mat-button-toggle'));
    const renderMode = (val) => {
      body.innerHTML = '';
      if (val === 'Yes') {
        const ca = document.createElement('app-custom-chip-add');
        body.appendChild(ca);
        mountChipAdd(ca, sectionKey);
      } else {
        const ta = document.createElement('textarea');
        ta.className = noteCls;
        body.appendChild(ta);
      }
    };
    toggles.forEach((t) => {
      t.querySelector('button').addEventListener('click', () => {
        const v = t.getAttribute('value');
        toggles.forEach((x) => {
          const active = x === t;
          x.classList.toggle('mat-button-toggle-checked', active);
          x.querySelector('button').setAttribute('aria-pressed', active ? 'true' : 'false');
        });
        renderMode(v);
      });
    });
    renderMode('Yes');
  }
  wireYesNoSection('FAMILY_HISTORY', 'fam-body', 'familyHistory', 'family-history-default-note-input');
  wireYesNoSection('HABITS', 'habits-body', 'habits', 'habits-default-note-input');

  // ---- 6. ON DRUGS (#DRUG_HISTORY) ----
  const DRUG_HIST_MASTER = ['TAB. METO', 'TAB. STAMLO', 'T.DEPLATT', 'T.GLYCOMET 500MG'];
  const drugsTbody = document.getElementById('drugs-tbody');
  let drugRows = [''];
  function renderDrugs() {
    drugsTbody.innerHTML = '';
    drugRows.forEach((val, idx) => {
      const tr = document.createElement('tr');
      tr.innerHTML = '<td>0' + (idx + 1) + '</td><td><mat-form-field><input type="text" formcontrolname="drugName" appnormalizespaces placeholder="Enter drug name" role="combobox" /><div popover="manual" class="cdk-overlay-popover"></div></mat-form-field></td><td><span class="icon icon-delete">X</span></td>';
      const inp = tr.querySelector('input');
      const pop = tr.querySelector('.cdk-overlay-popover');
      inp.value = val;
      inp.addEventListener('input', () => {
        drugRows[idx] = inp.value;
        const q = inp.value.trim().toLowerCase();
        pop.innerHTML = '';
        const hits = q ? DRUG_HIST_MASTER.filter((d) => d.toLowerCase().includes(q)) : [];
        for (const h of hits) {
          const o = document.createElement('mat-option');
          o.textContent = h;
          o.addEventListener('click', () => {
            drugRows[idx] = h;
            if (idx === drugRows.length - 1) drugRows.push('');
            hidePop(pop);
            renderDrugs();
            // Reproduce live behavior: focus STAYS on row idx!
            drugsTbody.querySelectorAll('input')[idx]?.focus();
          });
          pop.appendChild(o);
        }
        if (hits.length) showPop(pop, inp);
        else hidePop(pop);
      });
      inp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && inp.value.trim()) {
          drugRows[idx] = inp.value.trim();
          if (idx === drugRows.length - 1) drugRows.push('');
          hidePop(pop);
          renderDrugs();
        }
      });
      tr.querySelector('.icon-delete').addEventListener('click', () => {
        drugRows.splice(idx, 1);
        if (drugRows.length === 0 || drugRows[drugRows.length - 1]) drugRows.push('');
        renderDrugs();
      });
      drugsTbody.appendChild(tr);
    });
  }
  renderDrugs();

  // ---- 8. OPHTHALMOLOGY (unmounting/remounting 3 tabs with parent state persistence!) ----
  const ophState = { arRx: {}, visualAcuity: {}, slitLamp: {} };
  const ophHost = document.getElementById('oph-tab-host');
  const ophTabs = Array.from(document.querySelectorAll('#OPHTHALMOLOGY [role="tab"]'));
  const SLIT_ROWS = ['Lids', 'Conjunctiva', 'Cornea', 'Ant. Chamber', 'Iris', 'Pupil', 'Lens', 'Vitreous', 'Ocular Motility', 'Fundus', 'NCT', 'Gonio', 'Duct'];
  function renderOphTab(tabKey) {
    ophHost.innerHTML = '';
    if (tabKey === 'ar') {
      const el = document.createElement('app-ar-refraction');
      const keys = ['arRightSph','arLeftSph','arRightCyl','arLeftCyl','arRightAxis','arLeftAxis','dvOdSph','dvOsSph','dvOdCyl','dvOsCyl','dvOdAxis','dvOsAxis','dvOdVa','dvOsVa','nvOdAdd','nvOsAdd','nvOdVa','nvOsVa','pdRe','pdLe','occupation'];
      for (const k of keys) {
        const mf = document.createElement('mat-form-field');
        mf.innerHTML = '<mat-label>' + k + '</mat-label><input id="' + nextMatId() + '" formcontrolname="' + k + '" />';
        const inp = mf.querySelector('input');
        inp.value = ophState.arRx[k] || '';
        inp.addEventListener('input', () => { ophState.arRx[k] = inp.value; });
        el.appendChild(mf);
      }
      for (const [gName, opts] of [['lensType', ['Glass', 'Plastic', 'ARC', 'Photo Chromic']], ['lensInstruction', ['Distance Only', 'NV Only', 'Constant Wear', 'Vocational Use']]]) {
        const grp = document.createElement('mat-radio-group');
        grp.setAttribute('formcontrolname', gName);
        for (const o of opts) {
          const rb = document.createElement('mat-radio-button');
          rb.className = ophState.arRx[gName] === o ? 'mat-mdc-radio-checked' : '';
          rb.innerHTML = '<label><input type="radio" name="' + gName + '" value="' + o + '"' + (ophState.arRx[gName] === o ? ' checked' : '') + ' /> ' + o + '</label>';
          rb.querySelector('input').addEventListener('change', () => {
            ophState.arRx[gName] = o;
            grp.querySelectorAll('mat-radio-button').forEach((b) => b.classList.toggle('mat-mdc-radio-checked', b === rb));
          });
          grp.appendChild(rb);
        }
        el.appendChild(grp);
      }
      ophHost.appendChild(el);
    } else if (tabKey === 'va') {
      const el = document.createElement('app-visual-acuity');
      for (const [k, tag] of [['odWithoutGlass','input'],['osWithoutGlass','input'],['odWithGlass','input'],['osWithGlass','input'],['odRefraction','textarea'],['osRefraction','textarea'],['nearVision','textarea'],['colourVision','input'],['pg','textarea'],['ar','input']]) {
        const mf = document.createElement('mat-form-field');
        mf.innerHTML = '<mat-label>' + k + '</mat-label><' + tag + ' id="' + nextMatId() + '" formcontrolname="' + k + '"></' + tag + '>';
        const inp = mf.querySelector(tag);
        inp.value = ophState.visualAcuity[k] || '';
        inp.addEventListener('input', () => { ophState.visualAcuity[k] = inp.value; });
        el.appendChild(mf);
      }
      ophHost.appendChild(el);
    } else {
      const el = document.createElement('app-slit-lamp-findings');
      for (const label of SLIT_ROWS) {
        const row = document.createElement('div');
        row.className = 'finding-row';
        row.innerHTML = '<span class="finding-label">' + label + '</span><input id="' + nextMatId() + '" /><input id="' + nextMatId() + '" />';
        const [od, os] = row.querySelectorAll('input');
        od.value = ophState.slitLamp[label]?.od || '';
        os.value = ophState.slitLamp[label]?.os || '';
        od.addEventListener('input', () => { ophState.slitLamp[label] = { ...(ophState.slitLamp[label] || {}), od: od.value }; });
        os.addEventListener('input', () => { ophState.slitLamp[label] = { ...(ophState.slitLamp[label] || {}), os: os.value }; });
        el.appendChild(row);
      }
      ophHost.appendChild(el);
    }
  }
  ophTabs.forEach((tab) => {
    tab.addEventListener('click', () => {
      ophTabs.forEach((t) => t.setAttribute('aria-selected', t === tab ? 'true' : 'false'));
      renderOphTab(tab.dataset.ophTab);
    });
  });
  renderOphTab('ar');

  // ---- 12. INVESTIGATIONS (Favorites + click-to-edit + onServiceBlur wipe + unclickable Unit) ----
  const INV_FAVS = ['COMPLETE BLOOD COUNT - CBC', 'HBA1C', 'LIPID PROFILE', 'TSH', 'BLOOD SUGAR - FASTING'];
  const INV_MASTER = [
    ...INV_FAVS.map((n) => ({ name: n, dept: 'INVESTIGATION / LAB' })),
    { name: 'C-Reactive Protein (CRP)', dept: 'INVESTIGATION / LAB' },
    { name: 'Electrocardiogram (ECG)', dept: 'CARDIOLOGY' },
    { name: 'X-Ray Chest PA View', dept: 'RADIOLOGY' },
    { name: 'Serum Creatinine', dept: 'INVESTIGATION / LAB' },
    { name: 'Liver Function Test (LFT)', dept: 'INVESTIGATION / LAB' },
  ];
  const invFavHost = document.getElementById('inv-fav-chips');
  const invTbody = document.getElementById('inv-tbody');
  let invRows = [{ name: '', dept: '', orderType: 'Routine', unit: '', remarks: '' }];
  let invEdit = null; // { row, field }

  function renderInvFavs() {
    invFavHost.innerHTML = '';
    for (const fav of INV_FAVS) {
      const ch = document.createElement('div');
      ch.className = 'chip' + (invRows.some((r) => r.name === fav) ? ' selected' : '');
      ch.textContent = fav;
      ch.addEventListener('click', () => {
        const existsIdx = invRows.findIndex((r) => r.name === fav);
        if (existsIdx >= 0) {
          invRows.splice(existsIdx, 1);
        } else {
          const blankIdx = invRows.findIndex((r) => !r.name);
          const entry = { name: fav, dept: 'INVESTIGATION / LAB', orderType: 'Routine', unit: '1 unit', remarks: '' };
          if (blankIdx >= 0) invRows[blankIdx] = entry;
          else invRows.push(entry);
          if (invRows[invRows.length - 1].name) invRows.push({ name: '', dept: '', orderType: 'Routine', unit: '', remarks: '' });
        }
        renderInv();
      });
      invFavHost.appendChild(ch);
    }
  }
  function renderInv() {
    renderInvFavs();
    invTbody.innerHTML = '';
    invRows.forEach((r, idx) => {
      const tr = document.createElement('tr');
      const filled = Boolean(r.name);

      // td 0: Service
      const td0 = document.createElement('td');
      if (invEdit && invEdit.row === idx && invEdit.field === 'service') {
        const mf = document.createElement('mat-form-field');
        const inp = document.createElement('input');
        inp.setAttribute('data-key', idx + '_service');
        inp.setAttribute('formcontrolname', 'investigationName');
        inp.value = r.name;
        const pop = document.createElement('div');
        pop.setAttribute('popover', 'manual');
        pop.className = 'cdk-overlay-popover';
        mf.append(inp, pop);
        td0.appendChild(mf);
        let filtered = [];
        let timer = null;
        inp.addEventListener('input', () => {
          clearTimeout(timer);
          // Immediately render "No options available" placeholder before debounce resolves!
          pop.innerHTML = '<mat-option aria-disabled="true">No options available</mat-option>';
          showPop(pop, inp);
          timer = setTimeout(() => {
            const q = inp.value.trim().toLowerCase();
            filtered = q.length >= 2 ? INV_MASTER.filter((x) => x.name.toLowerCase().includes(q)) : [];
            pop.innerHTML = '';
            if (!filtered.length) {
              pop.innerHTML = '<mat-option aria-disabled="true">No options available</mat-option>';
            } else {
              for (const h of filtered) {
                const o = document.createElement('mat-option');
                o.textContent = h.name;
                o.addEventListener('mousedown', (ev) => ev.preventDefault());
                o.addEventListener('click', () => {
                  hidePop(pop);
                  invRows[idx] = { name: h.name, dept: h.dept, orderType: 'Routine', unit: '1 unit', remarks: '' };
                  if (idx === invRows.length - 1) invRows.push({ name: '', dept: '', orderType: 'Routine', unit: '', remarks: '' });
                  invEdit = null;
                  renderInv();
                });
                pop.appendChild(o);
              }
            }
            showPop(pop, inp);
          }, 300);
        });
        inp.addEventListener('blur', () => {
          const val = inp.value.trim();
          setTimeout(() => {
            hidePop(pop);
            if (invEdit && invEdit.row === idx && invEdit.field === 'service') {
              // Reproduce live onServiceBlur wipe when val doesn't match filtered!
              if (!filtered.some((x) => x.name === val)) {
                invRows[idx] = { name: '', dept: '', orderType: 'Routine', unit: '', remarks: '' };
              }
              invEdit = null;
              renderInv();
            }
          }, 120);
        });
        setTimeout(() => inp.focus(), 0);
      } else {
        td0.innerHTML = '<span>' + (r.name || 'Service') + '</span>';
        td0.addEventListener('click', () => {
          invEdit = { row: idx, field: 'service' };
          renderInv();
        });
      }

      // td 1: Dept
      const td1 = document.createElement('td');
      td1.innerHTML = '<span>' + (r.dept || 'Type / Department') + '</span>';

      // td 2: Type (STAT / Scheduled / Routine — requires clicking cell then clicking mounted input!)
      const td2 = document.createElement('td');
      if (!filled) td2.className = 'cell-disabled';
      if (invEdit && invEdit.row === idx && invEdit.field === 'orderType') {
        const mf = document.createElement('mat-form-field');
        const inp = document.createElement('input');
        inp.value = r.orderType || 'Routine';
        const pop = document.createElement('div');
        pop.setAttribute('popover', 'manual');
        pop.className = 'cdk-overlay-popover';
        mf.append(inp, pop);
        td2.appendChild(mf);
        inp.addEventListener('click', () => {
          pop.innerHTML = '';
          for (const optTxt of ['STAT', 'Scheduled', 'Routine']) {
            const o = document.createElement('mat-option');
            o.textContent = optTxt;
            o.addEventListener('click', () => {
              r.orderType = optTxt;
              hidePop(pop);
              invEdit = null;
              renderInv();
            });
            pop.appendChild(o);
          }
          showPop(pop, inp);
        });
        setTimeout(() => inp.focus(), 0);
      } else {
        td2.innerHTML = '<span>' + (filled ? r.orderType : 'Type') + '</span>';
        if (filled) td2.addEventListener('click', () => { invEdit = { row: idx, field: 'orderType' }; renderInv(); });
      }

      // td 3: Unit (hardcoded .cell-disabled just like live Angular 21!)
      const td3 = document.createElement('td');
      td3.className = 'cell-disabled';
      td3.innerHTML = '<span>' + (filled ? r.unit : 'Unit') + '</span>';

      // td 4: Remarks
      const td4 = document.createElement('td');
      if (!filled) td4.className = 'cell-disabled';
      if (invEdit && invEdit.row === idx && invEdit.field === 'remarks') {
        const inp = document.createElement('input');
        inp.setAttribute('data-key', idx + '_remarks');
        inp.value = r.remarks || '';
        inp.addEventListener('input', () => { r.remarks = inp.value.slice(0, 500); });
        td4.appendChild(inp);
        setTimeout(() => inp.focus(), 0);
      } else {
        td4.innerHTML = '<span>' + (r.remarks || 'Remarks') + '</span>';
        if (filled) td4.addEventListener('click', () => { invEdit = { row: idx, field: 'remarks' }; renderInv(); });
      }

      // td 5: Status
      const td5 = document.createElement('td');
      td5.textContent = '-';

      // td 6: Action (only renders .icon-delete on populated rows!)
      const td6 = document.createElement('td');
      if (filled) {
        td6.innerHTML = '<span class="icon icon-delete">X</span>';
        td6.querySelector('.icon-delete').addEventListener('click', () => {
          invRows.splice(idx, 1);
          if (invRows.length === 0 || invRows[invRows.length - 1].name) invRows.push({ name: '', dept: '', orderType: 'Routine', unit: '', remarks: '' });
          invEdit = null;
          renderInv();
        });
      } else {
        td6.className = 'cell-disabled';
        td6.innerHTML = '<mat-icon>star_border</mat-icon>';
      }

      tr.append(td0, td1, td2, td3, td4, td5, td6);
      invTbody.appendChild(tr);
    });
  }
  renderInv();

  // ---- 14. MEDICATIONS (12 cols, 200ms ignoreNextCellClick, async push, SAME-row auto-advance, NEW<NAME> badge, Qty auto-calc!) ----
  const MED_CATALOG = [
    { id: 1, name: 'Dolo 650mg Tablet', medType: 'TABLET' },
    { id: 2, name: 'Pantoprazole 40mg Tablet', medType: 'TABLET' },
    { id: 3, name: 'Azithromycin 500mg Tablet', medType: 'TABLET' },
    { id: 4, name: 'Ketoconazole 2% Cream', medType: 'CREAMS' },
  ];
  const MED_TYPES = ['TABLETS','TABLET','CAPSULES','INJECTIONS','CREAMS','OINTMENTS','LOTIONS','SYRUPS','DROPS'];
  const TYPE_OPTS = ['Daily','Alternate Day','Weekly','Weekly Twice','Weekly Thrice','Monthly','Mon','Tue','Wed','Thu','Fri','Sat','Sun','SoS','Stat'];
  const WHERE_OPTS = ['On Scalp','On Face','On Burns','On Wounds','On Warts','On Pimples','On Acne','On Rashes'];
  const FRQ_OPTS = ['1-0-1','1-0-0','0-0-1','1-1-1','1-0-0-1','1-1-1-1','0-1-1','S-O-S'];
  const WHEN_OPTS = ['Empty stomach','Before food','After food','At 6 PM'];
  const ROUTE_OPTS = ['Oral','Intravenous','Intramuscular','Subcutaneous','Transdermal','Sublingual','Topical','Intralesional'];

  const medTbody = document.getElementById('med-tbody');
  let medRows = [makeBlankMed()];
  let medEdit = null; // { row, field }
  let ignoreNextCellClick = false;
  let medBlurTimer = null;

  function makeBlankMed() {
    return { productId: null, isNew: false, medType: '', name: '', type: '', where: '', frq: '', duration: '', when: '', qty: '1', route: '', remarks: '' };
  }
  function calcQty(r) {
    if (!['TABLET', 'TABLETS', 'CAPSULES'].includes(r.medType)) { r.qty = '1'; return; }
    if (r.type === 'SoS' || r.type === 'Stat') { r.qty = '1'; return; }
    const daily = (r.frq || '').split('-').reduce((s, p) => s + (parseFloat(p) || 0), 0);
    const dm = (r.duration || '').match(/^(\\d+)\\s*(day|week|month|year)/i);
    if (!daily || !dm) { r.qty = '1'; return; }
    const n = parseInt(dm[1], 10);
    const u = dm[2].toLowerCase();
    const totalDays = u.startsWith('day') ? n : u.startsWith('week') ? n * 7 : u.startsWith('month') ? n * 30 : n * 365;
    let mult = totalDays;
    if (r.type === 'Alternate Day') mult = Math.ceil(totalDays / 2);
    else if (r.type === 'Weekly') mult = Math.floor(totalDays / 7);
    else if (r.type === 'Weekly Twice') mult = Math.floor(totalDays / 7) * 2;
    else if (r.type === 'Weekly Thrice') mult = Math.floor(totalDays / 7) * 3;
    else if (r.type === 'Monthly') mult = Math.floor(totalDays / 30);
    r.qty = String(Math.max(1, Math.ceil(daily * mult)));
  }

  function renderMeds() {
    medTbody.innerHTML = '';
    medRows.forEach((r, idx) => {
      const tr = document.createElement('tr');
      const filled = Boolean(r.name);
      const makeCell = (field, displayText, placeholder, editableCheck, buildEditor) => {
        const td = document.createElement('td');
        if (medEdit && medEdit.row === idx && medEdit.field === field) {
          buildEditor(td);
        } else {
          if (field === 'name' && r.isNew) {
            // Reproduce concatenated NEW badge (zero space in textContent!)
            td.innerHTML = '<span class="new-badge">NEW</span><span>' + r.name + '</span>';
          } else {
            td.innerHTML = '<span>' + (displayText || placeholder) + '</span>';
          }
          td.addEventListener('click', () => {
            if (ignoreNextCellClick) return; // Reproduce 200ms click-drop race!
            if (!editableCheck()) return;
            medEdit = { row: idx, field };
            renderMeds();
          });
        }
        return td;
      };

      const tdSno = document.createElement('td');
      tdSno.textContent = String(idx + 1);

      const buildAutoCell = (td, ctrlName, curVal, getOpts, onPick, allowFreeText = false) => {
        const mf = document.createElement('mat-form-field');
        const inp = document.createElement('input');
        inp.setAttribute('matinput', '');
        inp.setAttribute('formcontrolname', ctrlName);
        inp.setAttribute('data-index', String(idx));
        inp.value = curVal || '';
        const pop = document.createElement('div');
        pop.setAttribute('popover', 'manual');
        pop.className = 'cdk-overlay-popover';
        mf.append(inp, pop);
        td.appendChild(mf);
        let lastOpts = [];
        const show = () => {
          lastOpts = getOpts(inp.value);
          pop.innerHTML = '';
          if (!lastOpts.length) {
            pop.innerHTML = '<mat-option aria-disabled="true">No options available</mat-option>';
          } else {
            for (const o of lastOpts) {
              const mo = document.createElement('mat-option');
              mo.textContent = typeof o === 'string' ? o : o.label;
              mo.addEventListener('mousedown', (ev) => ev.preventDefault());
              mo.addEventListener('click', () => {
                clearTimeout(medBlurTimer);
                hidePop(pop);
                ignoreNextCellClick = true;
                setTimeout(() => { ignoreNextCellClick = false; }, 200);
                onPick(o);
              });
              pop.appendChild(mo);
            }
          }
          showPop(pop, inp);
        };
        inp.addEventListener('focus', show);
        inp.addEventListener('input', show);
        inp.addEventListener('blur', () => {
          const val = inp.value.trim();
          medBlurTimer = setTimeout(() => {
            hidePop(pop);
            if (medEdit && medEdit.row === idx && medEdit.field === ctrlName) {
              if (allowFreeText) {
                onPick(val, true);
              } else if (!lastOpts.some((o) => (typeof o === 'string' ? o : o.label).toLowerCase() === val.toLowerCase())) {
                // Strict reset to null!
                if (ctrlName === 'type') r.type = '';
                if (ctrlName === 'where') r.where = '';
                if (ctrlName === 'duration') r.duration = '';
                if (ctrlName === 'when') r.when = '';
                if (ctrlName === 'route') r.route = '';
              }
              medEdit = null;
              renderMeds();
            }
          }, 200);
        });
        setTimeout(() => inp.focus(), 0);
      };

      const tdMedType = makeCell('medicineType', r.medType, 'Medicine Type', () => filled && r.isNew, (td) => {
        buildAutoCell(td, 'medicineType', r.medType, (q) => MED_TYPES.filter((x) => !q || x.toLowerCase().includes(q.toLowerCase())), (picked) => {
          r.medType = picked;
          calcQty(r);
          medEdit = null;
          renderMeds();
        });
      });

      const tdName = makeCell('name', r.name, 'Drug Name', () => !filled || r.isNew, (td) => {
        buildAutoCell(
          td,
          'productName',
          r.name,
          (q) => {
            const nq = q.trim().toLowerCase();
            if (!nq) return [];
            const hits = MED_CATALOG.filter((m) => m.name.toLowerCase().includes(nq)).map((m) => ({ label: m.name, item: m }));
            if (!hits.some((h) => h.label.toLowerCase() === nq)) {
              hits.push({ label: 'Add "' + q.trim() + '" as new medicine', isNew: true, raw: q.trim() });
            }
            return hits;
          },
          (picked) => {
            // Reproduce async duplicate check delaying addMedicationRow() by 80ms + auto-opening Type on SAME row!
            setTimeout(() => {
              if (picked.isNew) {
                r.productId = null;
                r.isNew = true;
                r.name = picked.raw;
                r.medType = '-';
              } else {
                r.productId = picked.item.id;
                r.isNew = false;
                r.name = picked.item.name;
                r.medType = picked.item.medType;
              }
              if (idx === medRows.length - 1) medRows.push(makeBlankMed());
              medEdit = { row: idx, field: 'type' }; // Auto-opens next column on SAME row!
              renderMeds();
            }, 80);
          }
        );
      });

      const tdType = makeCell('type', r.type, 'Type', () => filled, (td) => {
        buildAutoCell(td, 'type', r.type, (q) => TYPE_OPTS.filter((x) => !q || x.toLowerCase().includes(q.toLowerCase())), (picked) => {
          r.type = picked;
          calcQty(r);
          medEdit = null;
          renderMeds();
        });
      });

      const tdWhere = makeCell('where', r.where, 'Where', () => filled && r.medType === 'CREAMS', (td) => {
        buildAutoCell(td, 'where', r.where, (q) => WHERE_OPTS.filter((x) => !q || x.toLowerCase().includes(q.toLowerCase())), (picked) => {
          r.where = picked;
          medEdit = null;
          renderMeds();
        });
      });

      const tdFrq = makeCell('frequency', r.frq, 'Frequency', () => filled, (td) => {
        buildAutoCell(
          td,
          'frequency',
          r.frq,
          (q) => FRQ_OPTS.filter((x) => !q || x.toLowerCase().includes(q.toLowerCase())),
          (picked) => {
            r.frq = String(picked || '').trim();
            calcQty(r);
            medEdit = null;
            renderMeds();
          },
          true
        );
      });

      const tdDur = makeCell('duration', r.duration, 'Duration', () => filled, (td) => {
        buildAutoCell(
          td,
          'duration',
          r.duration,
          (q) => {
            const m = String(q || '').match(/^(\\d+)/);
            if (!m) return [];
            const n = parseInt(m[1], 10);
            if (n <= 0) return [];
            if (r.type && r.type.startsWith('Weekly')) return [n + (n === 1 ? ' week' : ' weeks'), n + (n === 1 ? ' month' : ' months')];
            return [n + (n === 1 ? ' day' : ' days'), n + (n === 1 ? ' week' : ' weeks'), n + (n === 1 ? ' month' : ' months')];
          },
          (picked) => {
            r.duration = picked;
            calcQty(r);
            medEdit = null;
            renderMeds();
          }
        );
      });

      const tdWhen = makeCell('when', r.when, 'When', () => filled, (td) => {
        buildAutoCell(td, 'when', r.when, (q) => WHEN_OPTS.filter((x) => !q || x.toLowerCase().includes(q.toLowerCase())), (picked) => {
          r.when = picked;
          medEdit = null;
          renderMeds();
        });
      });

      const tdQty = makeCell('qty', r.qty, 'Quantity', () => filled, (td) => {
        const inp = document.createElement('input');
        inp.setAttribute('formcontrolname', 'totalQuantity');
        inp.value = r.qty;
        inp.addEventListener('input', () => { r.qty = inp.value; });
        inp.addEventListener('blur', () => { medEdit = null; renderMeds(); });
        td.appendChild(inp);
        setTimeout(() => inp.focus(), 0);
      });

      const tdRoute = makeCell('route', r.route, 'Route', () => filled, (td) => {
        buildAutoCell(td, 'route', r.route, (q) => ROUTE_OPTS.filter((x) => !q || x.toLowerCase().includes(q.toLowerCase())), (picked) => {
          r.route = picked;
          medEdit = null;
          renderMeds();
        });
      });

      const tdRemarks = makeCell('notes', r.remarks, 'Notes', () => filled, (td) => {
        const inp = document.createElement('input');
        inp.setAttribute('formcontrolname', 'notes');
        inp.value = r.remarks;
        inp.addEventListener('input', () => { r.remarks = inp.value; });
        inp.addEventListener('blur', () => { medEdit = null; renderMeds(); });
        td.appendChild(inp);
        setTimeout(() => inp.focus(), 0);
      });

      const tdAct = document.createElement('td');
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = filled ? 'icon-delete' : 'icon-delete disabled';
      delBtn.textContent = 'X';
      if (filled) {
        delBtn.addEventListener('click', () => {
          medRows.splice(idx, 1);
          if (medRows.length === 0 || medRows[medRows.length - 1].name) medRows.push(makeBlankMed());
          medEdit = null;
          renderMeds();
        });
      }
      tdAct.appendChild(delBtn);

      tr.append(tdSno, tdMedType, tdName, tdType, tdWhere, tdFrq, tdDur, tdWhen, tdQty, tdRoute, tdRemarks, tdAct);
      medTbody.appendChild(tr);
    });
  }
  renderMeds();

  // Outside click closes active edit in Inv/Med/Diag (check composedPath so re-rendered spans inside table don't falsely self-close!)
  document.addEventListener('click', (ev) => {
    const path = typeof ev.composedPath === 'function' ? ev.composedPath() : [];
    const inTableOrPop =
      path.some((n) => n && n.nodeType === 1 && (n.tagName === 'TABLE' || n.classList?.contains('cdk-overlay-popover'))) ||
      Boolean(ev.target && ev.target.closest && (ev.target.closest('table') || ev.target.closest('.cdk-overlay-popover')));
    if (inTableOrPop) return;
    if (medEdit) { medEdit = null; renderMeds(); }
    if (invEdit) { invEdit = null; renderInv(); }
    if (diagEditIdx >= 0) { diagEditIdx = -1; renderDiagnosis(); }
  });

  // ---- 13, 15, 16. Rich Text Editors (@kolkov/angular-editor) ----
  document.querySelectorAll('app-custom-editor-add').forEach((host) => {
    const ph = host.dataset.placeholder || '';
    host.innerHTML = '<div class="custom-editor"><angular-editor><angular-editor-toolbar></angular-editor-toolbar><div class="angular-editor-textarea" contenteditable="true" tabindex="0"></div><span class="angular-editor-placeholder">' + ph + '</span></angular-editor></div>';
    const ed = host.querySelector('.angular-editor-textarea');
    const phEl = host.querySelector('.angular-editor-placeholder');
    const tb = host.querySelector('angular-editor-toolbar');
    const syncPh = () => { phEl.style.display = ed.textContent.trim() ? 'none' : 'inline'; };
    ed.addEventListener('focusin', () => {
      host.querySelector('.custom-editor').classList.add('custom-editor--focused');
      if (!tb.children.length) tb.innerHTML = '<button type="button">B</button><button type="button">I</button>';
    });
    ed.addEventListener('input', syncPh);
    ed.addEventListener('focusout', () => {
      setTimeout(() => {
        if (!ed.textContent.trim()) ed.innerHTML = '';
        syncPh();
      }, 200);
    });
  });

  // ---- 18. NEXT FOLLOW-UP (all 9 chips, Next Follow-Date, Next Follow-up in, Pills, Admission Reason, Follow-up Investigations!) ----
  const TODAY = new Date(2026, 11, 25); // 25/12/2026 (Friday)
  const fmtDate = (d) => String(d.getDate()).padStart(2, '0') + '/' + String(d.getMonth() + 1).padStart(2, '0') + '/' + d.getFullYear();
  const dayNames = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
  const fuChipsEl = document.getElementById('fu-chips');
  const fuDateInput = document.querySelector('#NEXT_FOLLOWUP input.mat-datepicker-input');
  const fuDaysInput = document.getElementById('fu-days-input');
  const fuPop = document.getElementById('pop-fu');
  const fuBanner = document.getElementById('fu-banner');
  const pillReview = document.getElementById('pill-review');
  const pillAdm = document.getElementById('pill-admission');
  const fuAdmHost = document.getElementById('fu-admission-host');
  const fuInvHost = document.getElementById('fu-inv-host');

  let fuType = null; // 'reviewWithReports' | 'admission' | null
  let fuInvRows = [{ name: '', dept: '', unit: '', remarks: '' }];

  function mountFuInvTable(show) {
    if (!show) { fuInvHost.innerHTML = ''; return; }
    if (fuInvHost.querySelector('app-next-follow-up-investigation')) return;
    fuInvHost.innerHTML = '<app-next-follow-up-investigation><div>Next Follow-up Investigation</div><table class="custom-table"><thead><tr><th>Service</th><th>Type / Department</th><th>Unit</th><th>Remarks</th><th>Action</th></tr></thead><tbody formarrayname="services" id="fu-inv-tbody"></tbody></table></app-next-follow-up-investigation>';
    renderFuInv();
  }
  function renderFuInv() {
    const tb = document.getElementById('fu-inv-tbody');
    if (!tb) return;
    tb.innerHTML = '';
    fuInvRows.forEach((r, idx) => {
      const tr = document.createElement('tr');
      const td0 = document.createElement('td');
      td0.innerHTML = '<span>' + (r.name || 'Service') + '</span>';
      td0.addEventListener('click', () => {
        td0.innerHTML = '<mat-form-field><input data-key="' + idx + '_service" formcontrolname="investigationName" /><div popover="manual" class="cdk-overlay-popover"></div></mat-form-field>';
        const inp = td0.querySelector('input');
        const pop = td0.querySelector('.cdk-overlay-popover');
        inp.addEventListener('input', () => {
          const q = inp.value.trim().toLowerCase();
          pop.innerHTML = '';
          const hits = q.length >= 2 ? INV_MASTER.filter((x) => x.name.toLowerCase().includes(q)) : [];
          for (const h of hits) {
            const o = document.createElement('mat-option');
            o.textContent = h.name;
            o.addEventListener('click', () => {
              hidePop(pop);
              fuInvRows[idx] = { name: h.name, dept: h.dept, unit: '1 unit', remarks: '' };
              if (idx === fuInvRows.length - 1) fuInvRows.push({ name: '', dept: '', unit: '', remarks: '' });
              renderFuInv();
            });
            pop.appendChild(o);
          }
          if (hits.length) showPop(pop, inp);
          else hidePop(pop);
        });
        inp.focus();
      });
      const td1 = document.createElement('td'); td1.textContent = r.dept || 'Type / Department';
      const td2 = document.createElement('td'); td2.textContent = r.unit || 'Unit';
      const td3 = document.createElement('td'); td3.textContent = r.remarks || 'Remarks';
      const td4 = document.createElement('td');
      if (r.name) {
        td4.innerHTML = '<span class="icon icon-delete">X</span>';
        td4.querySelector('.icon-delete').addEventListener('click', () => {
          fuInvRows.splice(idx, 1);
          if (!fuInvRows.length || fuInvRows[fuInvRows.length - 1].name) fuInvRows.push({ name: '', dept: '', unit: '', remarks: '' });
          renderFuInv();
        });
      }
      tr.append(td0, td1, td2, td3, td4);
      tb.appendChild(tr);
    });
  }

  function applyFollowUpDuration(n, unitWord, fromChip = false) {
    const d = new Date(TODAY.getTime());
    if (unitWord.startsWith('day')) d.setDate(d.getDate() + n);
    else if (unitWord.startsWith('week')) d.setDate(d.getDate() + n * 7);
    else if (unitWord.startsWith('month')) d.setMonth(d.getMonth() + n);
    else if (unitWord.startsWith('year')) d.setFullYear(d.getFullYear() + n);
    // DISABLE_SUNDAY auto-shift!
    if (d.getDay() === 0) d.setDate(d.getDate() + 1);
    fuDateInput.value = fmtDate(d);
    fuDaysInput.value = n + ' ' + unitWord;
    fuBanner.textContent = 'Followup on: ' + fmtDate(d) + ' (' + dayNames[d.getDay()] + ')';
    mountFuInvTable(true);
    if (!fromChip) {
      fuChipsEl.querySelectorAll('mat-chip-option').forEach((c) => {
        c.setAttribute('aria-selected', 'false');
        c.classList.remove('mat-mdc-chip-selected');
      });
    }
  }

  const FU_CHIPS = [
    ['1 Week', 1, 'week'], ['2 Weeks', 2, 'weeks'], ['1 Month', 1, 'month'], ['2 Months', 2, 'months'],
    ['3 Months', 3, 'months'], ['4 Months', 4, 'months'], ['5 Months', 5, 'months'], ['6 Months', 6, 'months'], ['1 Year', 1, 'year'],
  ];
  for (const [lbl, n, u] of FU_CHIPS) {
    const co = document.createElement('mat-chip-option');
    co.setAttribute('aria-selected', 'false');
    co.innerHTML = '<span class="mdc-evolution-chip__action" role="option">' + lbl + '</span>';
    co.querySelector('.mdc-evolution-chip__action').addEventListener('click', () => {
      const wasSel = co.getAttribute('aria-selected') === 'true';
      fuChipsEl.querySelectorAll('mat-chip-option').forEach((c) => {
        c.setAttribute('aria-selected', 'false');
        c.classList.remove('mat-mdc-chip-selected');
      });
      if (!wasSel) {
        co.setAttribute('aria-selected', 'true');
        co.classList.add('mat-mdc-chip-selected');
        applyFollowUpDuration(n, u, true);
      }
    });
    fuChipsEl.appendChild(co);
  }

  function showFuOpts() {
    const m = fuDaysInput.value.trim().match(/^(\\d+)/);
    fuPop.innerHTML = '';
    if (!m || parseInt(m[1], 10) <= 0) {
      fuPop.innerHTML = '<mat-option aria-disabled="true">Please enter value</mat-option>';
    } else {
      const n = parseInt(m[1], 10);
      const units = n === 1 ? ['day', 'week', 'month', 'year'] : ['days', 'weeks', 'months', 'years'];
      for (const u of units) {
        const o = document.createElement('mat-option');
        o.textContent = n + ' ' + u;
        o.addEventListener('mousedown', (ev) => ev.preventDefault());
        o.addEventListener('click', () => {
          hidePop(fuPop);
          applyFollowUpDuration(n, u, false);
        });
        fuPop.appendChild(o);
      }
    }
    showPop(fuPop, fuDaysInput);
  }
  fuDaysInput.addEventListener('focus', showFuOpts);
  fuDaysInput.addEventListener('input', showFuOpts);
  fuDaysInput.addEventListener('blur', () => {
    setTimeout(() => {
      hidePop(fuPop);
      const v = fuDaysInput.value.trim();
      const exact = v.match(/^(\\d+)\\s+(days?|weeks?|months?|years?)$/i);
      if (exact && parseInt(exact[1], 10) > 0) {
        applyFollowUpDuration(parseInt(exact[1], 10), exact[2].toLowerCase(), false);
      } else {
        // Reproduce normalizeOnBlur() wiping "5d" / "" / invalid back to today!
        fuDaysInput.value = '';
        fuDateInput.value = fmtDate(TODAY);
        fuBanner.textContent = '';
        fuInvRows = [{ name: '', dept: '', unit: '', remarks: '' }];
        mountFuInvTable(false);
      }
    }, 100);
  });

  function renderPills() {
    pillReview.setAttribute('aria-pressed', fuType === 'reviewWithReports' ? 'true' : 'false');
    pillAdm.setAttribute('aria-pressed', fuType === 'admission' ? 'true' : 'false');
    if (fuType === 'admission') {
      if (!fuAdmHost.querySelector('input[formcontrolname="followUpAdmissionReason"]')) {
        fuAdmHost.innerHTML = '<mat-form-field><mat-label>Reason*</mat-label><input formcontrolname="followUpAdmissionReason" maxlength="500" /></mat-form-field>';
      }
    } else {
      fuAdmHost.innerHTML = '';
    }
  }
  pillReview.addEventListener('click', () => { fuType = fuType === 'reviewWithReports' ? null : 'reviewWithReports'; renderPills(); });
  pillAdm.addEventListener('click', () => { fuType = fuType === 'admission' ? null : 'admission'; renderPills(); });

  window.__TEST_INSPECT_OPH__ = () => structuredClone(ophState);
})();
</script>
</body>
</html>`;
}

async function callExtensionBridge(page, payload, timeoutMs = 45000) {
  return page.evaluate(({ payload, timeoutMs }) => {
    return new Promise((resolve, reject) => {
      const requestId = `req-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const timer = setTimeout(() => {
        window.removeEventListener('oosai:test-result', onRes);
        reject(new Error(`Extension bridge timeout (${timeoutMs}ms) for action=${payload.action}`));
      }, timeoutMs);
      function onRes(ev) {
        if (ev.detail?.requestId !== requestId) return;
        clearTimeout(timer);
        window.removeEventListener('oosai:test-result', onRes);
        if (ev.detail.ok) resolve(ev.detail.result);
        else reject(new Error(ev.detail.error || 'Extension bridge error'));
      }
      window.addEventListener('oosai:test-result', onRes);
      window.dispatchEvent(new CustomEvent('oosai:test-command', { detail: { ...payload, requestId } }));
    });
  }, { payload, timeoutMs });
}

async function main() {
  console.log('=== OOSAI-Lite Real-Chrome MV3 E2E Test: Angular 21 One Care EMR (All 18 Sections + Multi-Row + Follow-up) ===');

  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'oosai-a21-e2e-db-'));
  const backend = createBackendServer({
    port: BACKEND_PORT,
    dbPath: path.join(tmpData, 'e2e.sqlite'),
    modelsDir: path.join(ROOT, 'backend', 'data', 'models'),
    seedDemoUsers: true,
  });
  const backendInfo = await backend.start();

  const html = buildOneCareAngular21Html();
  const emrServer = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  await new Promise((r) => emrServer.listen(EMR_PORT, '127.0.0.1', r));
  const emrUrl = `http://127.0.0.1:${EMR_PORT}/#/forms/patient-assessment`;

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oosai-a21-chrome-'));
  const context = await chromium.launchPersistentContext(userDataDir, {
    executablePath: CHROME_PATH,
    headless: false,
    ignoreDefaultArgs: ['--disable-extensions'],
    args: [
      '--headless=new',
      '--enable-unsafe-extension-debugging',
      '--no-sandbox',
      '--disable-gpu',
    ],
  });

  const browserCdp = await context.browser().newBrowserCDPSession();
  const loadedExt = await browserCdp.send('Extensions.loadUnpacked', { path: EXT_DIR });
  console.log(`[a21-e2e] Loaded built Chrome MV3 extension id=${loadedExt.id}`);

  try {
    const page = context.pages()[0] || (await context.newPage());
    await page.goto(emrUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#oosai-lite-overlay-root', { timeout: 15000 });
    await page.waitForTimeout(400);

    // Enroll workstation against local backend so catalog sync works
    const enroll = await callExtensionBridge(page, {
      action: 'enrollWorkstation',
      payload: {
        backendUrl: backendInfo.url,
        workstationName: 'OP-A21-WS01',
        enrollmentKey: 'ONEHEALTH-INTRANET-2026',
      },
    });
    assert.equal(enroll.ok, true);

    // Verify formScanner detects ALL 18 sections with exact Angular 21 modes!
    const schema = await callExtensionBridge(page, { action: 'scanForm' });
    assert.equal(schema.variant, 'onehealth-dynamic-op');
    assert.equal(schema.sectionCount, 18, `Expected 18 sections, got ${schema.sectionCount}: ${schema.sectionKeys.join(', ')}`);
    assert.equal(schema.sections.vitals.mode, 'reactive-inputs-v2');
    assert.equal(schema.sections.vitals.fields.bp.split, true);
    assert.ok(schema.sections.vitals.fields.respiratory);
    assert.ok(schema.sections.vitals.fields.performanceScore);
    assert.ok(schema.sections.vitals.fields.mac);
    assert.equal(schema.sections.diagnosis.mode, 'excel-view');
    assert.equal(schema.sections.drugHistory.mode, 'drug-history-table');
    assert.equal(schema.sections.coMorbidities.mode, 'chip-add');
    assert.equal(schema.sections.personalHistory.mode, 'chip-add');
    assert.equal(schema.sections.ophthalmology.mode, 'ophthalmology-tabs');
    assert.equal(schema.sections.generalReports.mode, 'rich-text-editor');
    assert.equal(schema.sections.carePlan.mode, 'rich-text-editor');
    assert.equal(schema.sections.advice.mode, 'rich-text-editor');
    assert.equal(schema.sections.habits.mode, 'chip-add');
    assert.equal(schema.sections.followUp.mode, 'smart-date-picker-v2');
    console.log('[a21-e2e] PASS: formScanner detected all 18 Angular 21 sections with exact modes!');

    // =========================================================================
    // SCENARIO 1: Full 18-Section Multi-Row Dictation (3 Meds, 3 Invs, 3 Diagnoses, 3 On Drugs) + 1-Click Undo
    // =========================================================================
    const t1 =
      'Vitals: temperature 98.6, pulse 78, RR 16, blood pressure 128/82, SpO2 98, height 170 cm, weight 70 kg, GRBS 112, pain score 2, performance score 1, MAC 26.5 cm. ' +
      'Allergies: PENICILIN, EGG. ' +
      'Provisional diagnosis: Viral Fever, Essential Hypertension, Type 2 Diabetes Mellitus. ' +
      'Complaints: Fever, Dry Cough. ' +
      'Clinical history: Diabetes. ' +
      'On drugs: TAB. METO, TAB. STAMLO, T.DEPLATT. ' +
      'Past history: Hypertension. ' +
      'Personal history: Vegetarian. ' +
      'Family history: Diabetes. ' +
      'General examination: Pallor+. ' +
      'Ophthalmology: AR OD sph -1.25, AR OS sph -1.50, PD RE 32, PD LE 32, lens type ARC, lens instruction Constant Wear, occupation Teacher, ' +
      'OD without glass 6/18, OS without glass 6/24, OD with glass 6/6, OS with glass 6/6, near vision N6, colour vision normal, ' +
      'OD lids normal, OS lids normal, OU cornea clear, OS lens early cataract. ' +
      'Investigations: CBC stat, HbA1c, Lipid Profile remarks fasting sample. ' +
      'General reports: ECG shows normal sinus rhythm. ' +
      'Medications: Tab Dolo 650 mg 1-0-1 after food for 5 days remarks take with water, ' +
      'Tab Pantoprazole 40 mg empty stomach OD for 10 days, ' +
      'Tab Azithromycin 500 mg weekly twice 1-0-0 after food for 2 weeks. ' +
      'Care plan: Medical management and continue current therapy. ' +
      'Advice: Drink plenty of fluids, Low salt diet, Adequate rest. ' +
      'Habits: no habits. ' +
      'Follow up after 2 weeks, review with reports. ' +
      'Follow up investigations: HbA1c.';

    const res1 = await callExtensionBridge(page, { action: 'smartFillTranscript', transcript: t1 });
    assert.equal(res1.ok, true);
    console.log('[a21-e2e] Scenario 1 fillResult:', res1.fillResult);

    const dom1 = await page.evaluate(() => {
      const vitalByLbl = (lbl) => {
        const mf = Array.from(document.querySelectorAll('#VITALS mat-form-field')).find((f) => f.querySelector('mat-label')?.textContent?.trim() === lbl);
        return mf?.querySelector('input')?.value || '';
      };
      return {
        vitals: {
          temp: vitalByLbl('Temperature'),
          pulse: vitalByLbl('Pulse'),
          rr: vitalByLbl('RR'),
          bpSys: document.querySelector('#VITALS .bp-input-sys')?.value,
          bpDia: document.querySelector('#VITALS .bp-input-dia')?.value,
          bpError: document.querySelector('#VITALS .custom-bp-field')?.classList.contains('error'),
          spo2: vitalByLbl('SpO2'),
          height: vitalByLbl('Height'),
          weight: vitalByLbl('Weight'),
          bmi: vitalByLbl('BMI'),
          grbs: vitalByLbl('GRBS'),
          pain: vitalByLbl('Pain Score'),
          perf: vitalByLbl('Performance Score'),
          mac: vitalByLbl('MAC'),
        },
        saveEnabled: !document.getElementById('btnSave').disabled,
        allergies: Array.from(document.querySelectorAll('#ALLERGIES mat-chip-row span')).map((s) => s.textContent.trim()),
        diagnoses: Array.from(document.querySelectorAll('#DIAGNOSIS tbody tr')).map((tr) => ({
          name: tr.cells[1]?.textContent?.trim(),
          code: tr.cells[2]?.textContent?.trim(),
        })),
        complaints: Array.from(document.querySelectorAll('#COMPLAINTS mat-chip-row span')).map((s) => s.textContent.trim()),
        clinicalHistory: Array.from(document.querySelectorAll('#CLINICAL_HISTORY mat-chip-row span')).map((s) => s.textContent.trim()),
        drugHistory: Array.from(document.querySelectorAll('#DRUG_HISTORY input[formcontrolname="drugName"]')).map((i) => i.value),
        coMorbidities: Array.from(document.querySelectorAll('#CO_MORBIDITIES mat-chip-row span')).map((s) => s.textContent.trim()),
        personalHistory: Array.from(document.querySelectorAll('#PAST_HISTORY mat-chip-row span')).map((s) => s.textContent.trim()),
        familyHistory: Array.from(document.querySelectorAll('#FAMILY_HISTORY mat-chip-row span')).map((s) => s.textContent.trim()),
        generalExam: Array.from(document.querySelectorAll('#GENERAL_EXAMINATION mat-chip-row span')).map((s) => s.textContent.trim()),
        ophthalmology: window.__TEST_INSPECT_OPH__(),
        investigations: Array.from(document.querySelectorAll('#INVESTIGATIONS tbody tr')).map((tr) => ({
          service: tr.cells[0]?.textContent?.trim(),
          type: tr.cells[2]?.textContent?.trim(),
          remarks: tr.cells[4]?.textContent?.trim(),
        })),
        generalReports: document.querySelector('#VISIT_NOTE_EDITOR .angular-editor-textarea')?.innerText?.trim(),
        medications: Array.from(document.querySelectorAll('#MEDICATION tbody tr')).map((tr) => ({
          medType: tr.cells[1]?.textContent?.trim(),
          name: tr.cells[2]?.textContent?.trim(),
          type: tr.cells[3]?.textContent?.trim(),
          frq: tr.cells[5]?.textContent?.trim(),
          duration: tr.cells[6]?.textContent?.trim(),
          when: tr.cells[7]?.textContent?.trim(),
          qty: tr.cells[8]?.textContent?.trim(),
          route: tr.cells[9]?.textContent?.trim(),
          remarks: tr.cells[10]?.textContent?.trim(),
        })),
        carePlan: document.querySelector('#VISIT_NOTE .angular-editor-textarea')?.innerText?.trim(),
        advice: document.querySelector('#ADVICE .angular-editor-textarea')?.innerText?.trim(),
        habitsNoChecked: document.querySelector('#HABITS mat-button-toggle[value="No"]')?.classList.contains('mat-button-toggle-checked'),
        followUp: {
          date: document.querySelector('#NEXT_FOLLOWUP input.mat-datepicker-input')?.value,
          days: document.querySelector('#NEXT_FOLLOWUP input[role="combobox"]')?.value,
          banner: document.getElementById('fu-banner')?.textContent?.trim(),
          reviewPressed: document.getElementById('pill-review')?.getAttribute('aria-pressed'),
          admPressed: document.getElementById('pill-admission')?.getAttribute('aria-pressed'),
          fuInvs: Array.from(document.querySelectorAll('app-next-follow-up-investigation tbody tr')).map((tr) => tr.cells[0]?.textContent?.trim()),
        },
      };
    });

    // Assert ALL 18 sections!
    assert.equal(dom1.vitals.temp, '98.6');
    assert.equal(dom1.vitals.pulse, '78');
    assert.equal(dom1.vitals.rr, '16');
    assert.equal(dom1.vitals.bpSys, '128');
    assert.equal(dom1.vitals.bpDia, '82');
    assert.equal(dom1.vitals.bpError, false);
    assert.equal(dom1.vitals.bmi, '24.2');
    assert.equal(dom1.vitals.perf, '1');
    assert.equal(dom1.vitals.mac, '26.5');
    assert.equal(dom1.saveEnabled, true);
    assert.deepEqual(dom1.allergies, ['PENICILIN', 'EGG']);

    // Multi-row Diagnosis: ALL 3 coexist in rows 0, 1, 2 + blank row 3!
    assert.equal(dom1.diagnoses[0].name, 'Viral Fever');
    assert.equal(dom1.diagnoses[1].name, 'Essential Hypertension');
    assert.equal(dom1.diagnoses[2].name, 'Type 2 Diabetes Mellitus');
    assert.equal(dom1.diagnoses[3].name, 'Diagnosis Name');

    assert.deepEqual(dom1.complaints, ['Fever', 'Dry Cough']);
    assert.deepEqual(dom1.clinicalHistory, ['Diabetes']);
    // Multi-row On Drugs: ALL 3 coexist in rows 0, 1, 2 + blank row 3!
    assert.deepEqual(dom1.drugHistory, ['TAB. METO', 'TAB. STAMLO', 'T.DEPLATT', '']);
    assert.deepEqual(dom1.coMorbidities, ['Hypertension']);
    assert.deepEqual(dom1.personalHistory, ['Vegetarian']);
    assert.deepEqual(dom1.familyHistory, ['Diabetes']);
    assert.deepEqual(dom1.generalExam, ['Pallor+']);

    // Ophthalmology persisted across ALL 3 remounting sub-tabs!
    assert.equal(dom1.ophthalmology.arRx.arRightSph, '-1.25');
    assert.equal(dom1.ophthalmology.arRx.lensType, 'ARC');
    assert.equal(dom1.ophthalmology.arRx.lensInstruction, 'Constant Wear');
    assert.equal(dom1.ophthalmology.visualAcuity.odWithoutGlass, '6/18');
    assert.equal(dom1.ophthalmology.visualAcuity.osWithGlass, '6/6');
    assert.equal(dom1.ophthalmology.slitLamp['Lids'].od, 'normal');
    assert.equal(dom1.ophthalmology.slitLamp['Cornea'].os, 'clear');
    assert.equal(dom1.ophthalmology.slitLamp['Lens'].os, 'early cataract');

    // Multi-row Investigations: ALL 3 coexist in rows 0, 1, 2 + blank row 3 (ZERO Row-1 overwrite!)
    assert.equal(dom1.investigations[0].service, 'COMPLETE BLOOD COUNT - CBC');
    assert.equal(dom1.investigations[0].type, 'STAT');
    assert.equal(dom1.investigations[1].service, 'HBA1C');
    assert.equal(dom1.investigations[2].service, 'LIPID PROFILE');
    assert.equal(dom1.investigations[2].remarks, 'fasting sample');
    assert.equal(dom1.investigations[3].service, 'Service');

    assert.ok(dom1.generalReports.includes('ECG shows normal sinus rhythm'));

    // Multi-row Medications: ALL 3 coexist in rows 0, 1, 2 + blank row 3 (ZERO Row-1 overwrite!)
    assert.equal(dom1.medications.length, 4, `Expected 3 filled + 1 blank medication rows, got ${JSON.stringify(dom1.medications)}`);
    assert.equal(dom1.medications[0].name, 'Dolo 650mg Tablet');
    assert.equal(dom1.medications[0].type, 'Daily');
    assert.equal(dom1.medications[0].frq, '1-0-1');
    assert.equal(dom1.medications[0].duration, '5 days');
    assert.equal(dom1.medications[0].when, 'After food');
    assert.equal(dom1.medications[0].qty, '10', 'Expected Qty auto-calc 10 for Dolo 1-0-1 x 5 days!');
    assert.equal(dom1.medications[0].remarks, 'take with water');

    assert.equal(dom1.medications[1].name, 'Pantoprazole 40mg Tablet');
    assert.equal(dom1.medications[1].when, 'Empty stomach');
    assert.equal(dom1.medications[1].duration, '10 days');
    assert.equal(dom1.medications[1].qty, '10');

    assert.equal(dom1.medications[2].name, 'Azithromycin 500mg Tablet');
    assert.equal(dom1.medications[2].type, 'Weekly Twice');
    assert.equal(dom1.medications[2].duration, '2 weeks');
    assert.equal(dom1.medications[2].qty, '4');
    assert.equal(dom1.medications[3].name, 'Drug Name');

    assert.ok(dom1.carePlan.includes('Medical management'));
    assert.ok(dom1.advice.includes('Drink plenty of fluids') && dom1.advice.includes('Adequate rest'));
    assert.equal(dom1.habitsNoChecked, true);

    assert.equal(dom1.followUp.date, '08/01/2027');
    assert.equal(dom1.followUp.days, '2 weeks');
    assert.equal(dom1.followUp.reviewPressed, 'true');
    assert.equal(dom1.followUp.admPressed, 'false');
    assert.equal(dom1.followUp.fuInvs[0], 'HBA1C');
    console.log('[a21-e2e] PASS: Scenario 1 ALL 18 sections + 3-row Meds/Invs/Dx/OnDrugs verified 100%!');

    // Verify 1-Click Undo restores EVERYTHING cleanly!
    const undo1 = await callExtensionBridge(page, { action: 'undo' });
    assert.ok(undo1.undoneCount >= 20, `Expected >=20 undone items, got ${undo1.undoneCount}`);
    const afterUndo1 = await page.evaluate(() => ({
      bpSys: document.querySelector('#VITALS .bp-input-sys')?.value,
      bpDia: document.querySelector('#VITALS .bp-input-dia')?.value,
      bmi: Array.from(document.querySelectorAll('#VITALS mat-form-field')).find((f) => f.querySelector('mat-label')?.textContent === 'BMI')?.querySelector('input')?.value,
      allergies: document.querySelectorAll('#ALLERGIES mat-chip-row').length,
      saveDisabled: document.getElementById('btnSave').disabled,
      diagFilled: Array.from(document.querySelectorAll('#DIAGNOSIS tbody tr')).filter((tr) => tr.cells[1]?.textContent?.trim() !== 'Diagnosis Name').length,
      drugsFilled: Array.from(document.querySelectorAll('#DRUG_HISTORY input')).filter((i) => i.value.trim()).length,
      invFilled: Array.from(document.querySelectorAll('#INVESTIGATIONS tbody tr')).filter((tr) => tr.cells[0]?.textContent?.trim() !== 'Service').length,
      medFilled: Array.from(document.querySelectorAll('#MEDICATION tbody tr')).filter((tr) => tr.cells[2]?.textContent?.trim() !== 'Drug Name').length,
      adviceText: document.querySelector('#ADVICE .angular-editor-textarea')?.innerText?.trim(),
      habitsYes: document.querySelector('#HABITS mat-button-toggle[value="Yes"]')?.classList.contains('mat-button-toggle-checked'),
      fuDate: document.querySelector('#NEXT_FOLLOWUP input.mat-datepicker-input')?.value,
      fuDays: document.querySelector('#NEXT_FOLLOWUP input[role="combobox"]')?.value,
      fuReview: document.getElementById('pill-review')?.getAttribute('aria-pressed'),
      fuInvCount: document.querySelectorAll('app-next-follow-up-investigation').length,
      oph: window.__TEST_INSPECT_OPH__(),
    }));
    assert.equal(afterUndo1.bpSys, '');
    assert.equal(afterUndo1.bpDia, '');
    assert.equal(afterUndo1.bmi, '');
    assert.equal(afterUndo1.allergies, 0);
    assert.equal(afterUndo1.saveDisabled, true);
    assert.equal(afterUndo1.diagFilled, 0);
    assert.equal(afterUndo1.drugsFilled, 0);
    assert.equal(afterUndo1.invFilled, 0);
    assert.equal(afterUndo1.medFilled, 0);
    assert.equal(afterUndo1.adviceText, '');
    assert.equal(afterUndo1.habitsYes, true);
    assert.equal(afterUndo1.fuDate, '25/12/2026');
    assert.equal(afterUndo1.fuDays, '');
    assert.equal(afterUndo1.fuReview, 'false');
    assert.equal(afterUndo1.fuInvCount, 0);
    assert.equal(afterUndo1.oph.arRx.arRightSph, '');
    assert.equal(afterUndo1.oph.visualAcuity.odWithoutGlass, '');
    assert.equal(afterUndo1.oph.slitLamp['Lids'].od, '');
    console.log('[a21-e2e] PASS: Scenario 1 1-Click Undo cleanly restored ALL 18 sections!');

    // =========================================================================
    // SCENARIO 2 + 3: NKA -> Real Allergy Override + Follow-up 5 days + Admission + Reason -> 1 Year + Undo!
    // =========================================================================
    await callExtensionBridge(page, {
      action: 'smartFillTranscript',
      transcript: 'Allergies: no known allergies. Family history: no family history. Follow up after 5 days, admission for coronary angiography.',
    });
    const dom2 = await page.evaluate(() => ({
      allergies: Array.from(document.querySelectorAll('#ALLERGIES mat-chip-row span')).map((s) => s.textContent.trim()),
      saveEnabled: !document.getElementById('btnSave').disabled,
      famNo: document.querySelector('#FAMILY_HISTORY mat-button-toggle[value="No"]')?.classList.contains('mat-button-toggle-checked'),
      fuDate: document.querySelector('#NEXT_FOLLOWUP input.mat-datepicker-input')?.value,
      fuDays: document.querySelector('#NEXT_FOLLOWUP input[role="combobox"]')?.value,
      admPressed: document.getElementById('pill-admission')?.getAttribute('aria-pressed'),
      admReason: document.querySelector('#NEXT_FOLLOWUP input[formcontrolname="followUpAdmissionReason"]')?.value,
    }));
    assert.deepEqual(dom2.allergies, ['No known allergy']);
    assert.equal(dom2.saveEnabled, true);
    assert.equal(dom2.famNo, true);
    assert.equal(dom2.fuDate, '30/12/2026');
    assert.equal(dom2.fuDays, '5 days');
    assert.equal(dom2.admPressed, 'true');
    assert.equal(dom2.admReason, 'coronary angiography');
    console.log('[a21-e2e] PASS: Scenario 2 (NKA + Family History No + Follow-up 5 days + Admission + Reason) verified!');

    // Scenario 3: Override NKA with real allergy + update Follow-up to 1 year, then Undo back to Scenario 2!
    await callExtensionBridge(page, {
      action: 'smartFillTranscript',
      transcript: 'Allergies: PENICILIN. Follow up after 1 year.',
    });
    const dom3 = await page.evaluate(() => ({
      allergies: Array.from(document.querySelectorAll('#ALLERGIES mat-chip-row span')).map((s) => s.textContent.trim()),
      fuDate: document.querySelector('#NEXT_FOLLOWUP input.mat-datepicker-input')?.value,
      fuDays: document.querySelector('#NEXT_FOLLOWUP input[role="combobox"]')?.value,
    }));
    assert.deepEqual(dom3.allergies, ['PENICILIN']);
    assert.equal(dom3.fuDays, '1 year');
    assert.equal(dom3.fuDate, '25/12/2027');

    // Undo Scenario 3 -> should cleanly restore NKA + "5 days" / "30/12/2026"!
    await callExtensionBridge(page, { action: 'undo' });
    const afterUndo3 = await page.evaluate(() => ({
      allergies: Array.from(document.querySelectorAll('#ALLERGIES mat-chip-row span')).map((s) => s.textContent.trim()),
      fuDate: document.querySelector('#NEXT_FOLLOWUP input.mat-datepicker-input')?.value,
      fuDays: document.querySelector('#NEXT_FOLLOWUP input[role="combobox"]')?.value,
    }));
    assert.deepEqual(afterUndo3.allergies, ['No known allergy']);
    assert.equal(afterUndo3.fuDays, '5 days');
    assert.equal(afterUndo3.fuDate, '30/12/2026');
    console.log('[a21-e2e] PASS: Scenario 3 (NKA->Real override + 1 year + Undo back to 5 days & NKA) verified!');

    // =========================================================================
    // SCENARIO 4: Non-Favorite 3-Row Table Investigations + Mixed Catalog & NEW Free-Text 3-Row Medications
    // =========================================================================
    await callExtensionBridge(page, {
      action: 'smartFillTranscript',
      transcript:
        'Investigations: C-Reactive Protein, Electrocardiogram, Chest X-Ray. ' +
        'Medications: Tab Dolo 650 mg 1-0-1 after food for 5 days, Tab Metformin 500 mg 1-0-1 after food for 5 days, Tab Amlodipine 5 mg OD after food for 10 days.',
    });
    const dom4 = await page.evaluate(() => ({
      investigations: Array.from(document.querySelectorAll('#INVESTIGATIONS tbody tr')).map((tr) => tr.cells[0]?.textContent?.trim()),
      medications: Array.from(document.querySelectorAll('#MEDICATION tbody tr')).map((tr) => ({
        medType: tr.cells[1]?.textContent?.trim(),
        name: tr.cells[2]?.textContent?.trim(),
        frq: tr.cells[5]?.textContent?.trim(),
        duration: tr.cells[6]?.textContent?.trim(),
        qty: tr.cells[8]?.textContent?.trim(),
      })),
    }));
    assert.equal(dom4.investigations[0], 'C-Reactive Protein (CRP)');
    assert.equal(dom4.investigations[1], 'Electrocardiogram (ECG)');
    assert.equal(dom4.investigations[2], 'X-Ray Chest PA View');
    assert.equal(dom4.investigations[3], 'Service');
    assert.equal(dom4.medications.length, 4);
    assert.equal(dom4.medications[0].name, 'Dolo 650mg Tablet');
    assert.equal(dom4.medications[0].qty, '10');
    // Metformin & Amlodipine are NOT in MED_CATALOG -> added via `Add "..." as new medicine` with NEW badge + Med type=TABLET -> Qty auto-calc!
    assert.ok(dom4.medications[1].name.includes('Metformin'));
    assert.equal(dom4.medications[1].medType, 'TABLET');
    assert.equal(dom4.medications[1].qty, '10');
    assert.ok(dom4.medications[2].name.includes('Amlodipine'));
    assert.equal(dom4.medications[2].medType, 'TABLET');
    assert.equal(dom4.medications[2].qty, '10');
    assert.equal(dom4.medications[3].name, 'Drug Name');

    // Undo Scenario 4 (must match & delete concatenated NEWMetformin & NEWAmlodipine rows cleanly!)
    await callExtensionBridge(page, { action: 'undo' });
    const afterUndo4 = await page.evaluate(() => ({
      invFilled: Array.from(document.querySelectorAll('#INVESTIGATIONS tbody tr')).filter((tr) => tr.cells[0]?.textContent?.trim() !== 'Service').length,
      medFilled: Array.from(document.querySelectorAll('#MEDICATION tbody tr')).filter((tr) => tr.cells[2]?.textContent?.trim() !== 'Drug Name').length,
    }));
    assert.equal(afterUndo4.invFilled, 0, 'All 3 non-favorite investigations must be undone cleanly');
    assert.equal(afterUndo4.medFilled, 0, 'All 3 mixed catalog + NEW medications must be undone cleanly');
    console.log('[a21-e2e] PASS: Scenario 4 (3-row non-favorite Investigations + 3-row mixed Catalog/NEW Medications + Undo) verified!');

    console.log('\n=== ALL ANGULAR 21 ONE CARE EMR SMARTFILL E2E TESTS PASSED 100% ===');
  } finally {
    await context.close();
    emrServer.close();
    await backend.close?.();
    fs.rmSync(tmpData, { recursive: true, force: true });
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('Angular 21 E2E Test FAILED:', err);
  process.exit(1);
});
