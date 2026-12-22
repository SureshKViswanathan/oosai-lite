#!/usr/bin/env node
/**
 * Phase 0 Clinical Benchmark Dataset Generator
 * Synthesizes 28 reproducible 16 kHz mono 16-bit PCM WAV clips in tests/e2e/audio/benchmark/
 * using macOS `/usr/bin/say` (Indian English Rishi, Aman, Tara + US Samantha + UK Daniel)
 * mixed with deterministic synthetic 15 dB SNR HVAC + keyboard click noise floor,
 * and writes backend/data/benchmark/clinical-golden-manifest.json.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
export const BENCHMARK_AUDIO_DIR = path.join(ROOT, 'tests', 'e2e', 'audio', 'benchmark');
export const MANIFEST_PATH = path.join(ROOT, 'backend', 'data', 'benchmark', 'clinical-golden-manifest.json');

const SAMPLE_RATE = 16000;
const NOISE_SNR_DB = 15;

export const GOLDEN_CLIPS = [
  // --- Category: op_prescription (10 clips) ---
  {
    id: 'op_01_rishi',
    category: 'op_prescription',
    voice: 'Rishi',
    rate: 155,
    cleanText: 'Prescribe tablet Dolo 650 mg twice daily after food for 5 days and capsule Pan 40 mg once daily before breakfast.',
    medicalTerms: ['Dolo 650', 'Pan 40'],
    entities: [
      { text: 'Dolo 650', type: 'TREATMENT', assertion: 'PRESENT' },
      { text: '650 mg', type: 'DOSAGE', assertion: 'PRESENT' },
      { text: 'twice daily', type: 'FREQUENCY', assertion: 'PRESENT' },
      { text: 'Pan 40', type: 'TREATMENT', assertion: 'PRESENT' },
      { text: '40 mg', type: 'DOSAGE', assertion: 'PRESENT' },
      { text: 'once daily', type: 'FREQUENCY', assertion: 'PRESENT' },
    ],
  },
  {
    id: 'op_02_aman',
    category: 'op_prescription',
    voice: 'Aman',
    rate: 160,
    cleanText: 'Start tablet Augmentin 625 mg twice daily for 5 days for acute tonsillitis, and tablet Azithral 500 mg once daily.',
    medicalTerms: ['Augmentin 625', 'tonsillitis', 'Azithral 500'],
    entities: [
      { text: 'Augmentin 625', type: 'TREATMENT', assertion: 'PRESENT' },
      { text: '625 mg', type: 'DOSAGE', assertion: 'PRESENT' },
      { text: 'twice daily', type: 'FREQUENCY', assertion: 'PRESENT' },
      { text: 'acute tonsillitis', type: 'PROBLEM', assertion: 'PRESENT' },
      { text: 'Azithral 500', type: 'TREATMENT', assertion: 'PRESENT' },
      { text: '500 mg', type: 'DOSAGE', assertion: 'PRESENT' },
      { text: 'once daily', type: 'FREQUENCY', assertion: 'PRESENT' },
    ],
  },
  {
    id: 'op_03_tara',
    category: 'op_prescription',
    voice: 'Tara',
    rate: 155,
    cleanText: 'Continue tablet Telma 40 mg every morning and tablet Glycomet 500 mg twice daily with meals for hypertension and type 2 diabetes mellitus.',
    medicalTerms: ['Telma 40', 'Glycomet 500', 'hypertension', 'diabetes mellitus'],
    entities: [
      { text: 'Telma 40', type: 'TREATMENT', assertion: 'PRESENT' },
      { text: '40 mg', type: 'DOSAGE', assertion: 'PRESENT' },
      { text: 'Glycomet 500', type: 'TREATMENT', assertion: 'PRESENT' },
      { text: '500 mg', type: 'DOSAGE', assertion: 'PRESENT' },
      { text: 'twice daily', type: 'FREQUENCY', assertion: 'PRESENT' },
      { text: 'hypertension', type: 'PROBLEM', assertion: 'PRESENT' },
      { text: 'type 2 diabetes mellitus', type: 'PROBLEM', assertion: 'PRESENT' },
    ],
  },
  {
    id: 'op_04_rishi',
    category: 'op_prescription',
    voice: 'Rishi',
    rate: 165,
    cleanText: 'Add tablet Atorva 20 mg at bedtime and tablet Ecosprin 75 mg once daily after lunch for dyslipidemia and coronary artery disease.',
    medicalTerms: ['Atorva 20', 'Ecosprin 75', 'dyslipidemia', 'coronary artery disease'],
    entities: [
      { text: 'Atorva 20', type: 'TREATMENT', assertion: 'PRESENT' },
      { text: '20 mg', type: 'DOSAGE', assertion: 'PRESENT' },
      { text: 'Ecosprin 75', type: 'TREATMENT', assertion: 'PRESENT' },
      { text: '75 mg', type: 'DOSAGE', assertion: 'PRESENT' },
      { text: 'once daily', type: 'FREQUENCY', assertion: 'PRESENT' },
      { text: 'dyslipidemia', type: 'PROBLEM', assertion: 'PRESENT' },
      { text: 'coronary artery disease', type: 'PROBLEM', assertion: 'PRESENT' },
    ],
  },
  {
    id: 'op_05_aman',
    category: 'op_prescription',
    voice: 'Aman',
    rate: 155,
    sayText: 'Advise tablet Montair L C at night for allergic rhinitis, tablet Shelcal 500 mg once daily, and capsule Becosules daily for 30 days.',
    cleanText: 'Advise tablet Montair LC at night for allergic rhinitis, tablet Shelcal 500 mg once daily, and capsule Becosules daily for 30 days.',
    medicalTerms: ['Montair LC', 'allergic rhinitis', 'Shelcal 500', 'Becosules'],
    entities: [
      { text: 'Montair LC', type: 'TREATMENT', assertion: 'PRESENT' },
      { text: 'allergic rhinitis', type: 'PROBLEM', assertion: 'PRESENT' },
      { text: 'Shelcal 500', type: 'TREATMENT', assertion: 'PRESENT' },
      { text: '500 mg', type: 'DOSAGE', assertion: 'PRESENT' },
      { text: 'once daily', type: 'FREQUENCY', assertion: 'PRESENT' },
      { text: 'Becosules', type: 'TREATMENT', assertion: 'PRESENT' },
    ],
  },
  {
    id: 'op_06_tara',
    category: 'op_prescription',
    voice: 'Tara',
    rate: 160,
    cleanText: 'Medication reconciliation: tablet Metformin 500 mg twice daily, tablet Amlodipine 5 mg once daily, and tablet Atorvastatin 20 mg at night.',
    medicalTerms: ['Metformin', 'Amlodipine', 'Atorvastatin'],
    entities: [
      { text: 'Metformin', type: 'TREATMENT', assertion: 'PRESENT' },
      { text: '500 mg', type: 'DOSAGE', assertion: 'PRESENT' },
      { text: 'twice daily', type: 'FREQUENCY', assertion: 'PRESENT' },
      { text: 'Amlodipine', type: 'TREATMENT', assertion: 'PRESENT' },
      { text: '5 mg', type: 'DOSAGE', assertion: 'PRESENT' },
      { text: 'once daily', type: 'FREQUENCY', assertion: 'PRESENT' },
      { text: 'Atorvastatin', type: 'TREATMENT', assertion: 'PRESENT' },
      { text: '20 mg', type: 'DOSAGE', assertion: 'PRESENT' },
    ],
  },
  {
    id: 'op_07_samantha',
    category: 'op_prescription',
    voice: 'Samantha',
    rate: 160,
    cleanText: 'Patient presents with acute gastroenteritis; prescribe capsule Pan 40 mg before breakfast and tablet Dolo 650 mg SOS for fever.',
    medicalTerms: ['gastroenteritis', 'Pan 40', 'Dolo 650', 'fever'],
    entities: [
      { text: 'acute gastroenteritis', type: 'PROBLEM', assertion: 'PRESENT' },
      { text: 'Pan 40', type: 'TREATMENT', assertion: 'PRESENT' },
      { text: '40 mg', type: 'DOSAGE', assertion: 'PRESENT' },
      { text: 'Dolo 650', type: 'TREATMENT', assertion: 'PRESENT' },
      { text: '650 mg', type: 'DOSAGE', assertion: 'PRESENT' },
      { text: 'fever', type: 'PROBLEM', assertion: 'PRESENT' },
    ],
  },
  {
    id: 'op_08_daniel',
    category: 'op_prescription',
    voice: 'Daniel',
    rate: 155,
    cleanText: 'Chronic kidney disease stage 3; adjust Glycomet 500 mg, continue Amlodipine 5 mg and Telma 40 mg, check serum creatinine.',
    medicalTerms: ['chronic kidney disease', 'Glycomet 500', 'Amlodipine', 'Telma 40', 'serum creatinine'],
    entities: [
      { text: 'Chronic kidney disease', type: 'PROBLEM', assertion: 'PRESENT' },
      { text: 'Glycomet 500', type: 'TREATMENT', assertion: 'PRESENT' },
      { text: '500 mg', type: 'DOSAGE', assertion: 'PRESENT' },
      { text: 'Amlodipine', type: 'TREATMENT', assertion: 'PRESENT' },
      { text: '5 mg', type: 'DOSAGE', assertion: 'PRESENT' },
      { text: 'Telma 40', type: 'TREATMENT', assertion: 'PRESENT' },
      { text: '40 mg', type: 'DOSAGE', assertion: 'PRESENT' },
      { text: 'serum creatinine', type: 'TEST', assertion: 'PRESENT' },
    ],
  },
  {
    id: 'op_09_rishi',
    category: 'op_prescription',
    voice: 'Rishi',
    rate: 160,
    sayText: 'Upper respiratory tract infection with wheezing; start Augmentin 625 mg twice daily and Montair L C once at bedtime.',
    cleanText: 'Upper respiratory tract infection with wheezing; start Augmentin 625 mg twice daily and Montair LC once at bedtime.',
    medicalTerms: ['upper respiratory tract infection', 'wheezing', 'Augmentin 625', 'Montair LC'],
    entities: [
      { text: 'Upper respiratory tract infection', type: 'PROBLEM', assertion: 'PRESENT' },
      { text: 'wheezing', type: 'PROBLEM', assertion: 'PRESENT' },
      { text: 'Augmentin 625', type: 'TREATMENT', assertion: 'PRESENT' },
      { text: '625 mg', type: 'DOSAGE', assertion: 'PRESENT' },
      { text: 'twice daily', type: 'FREQUENCY', assertion: 'PRESENT' },
      { text: 'Montair LC', type: 'TREATMENT', assertion: 'PRESENT' },
    ],
  },
  {
    id: 'op_10_aman',
    category: 'op_prescription',
    voice: 'Aman',
    rate: 165,
    cleanText: 'Post angioplasty prophylaxis: continue Ecosprin 75 mg, Atorvastatin 40 mg, and Metformin 500 mg after food.',
    medicalTerms: ['angioplasty', 'Ecosprin 75', 'Atorvastatin', 'Metformin'],
    entities: [
      { text: 'angioplasty', type: 'TREATMENT', assertion: 'PRESENT' },
      { text: 'Ecosprin 75', type: 'TREATMENT', assertion: 'PRESENT' },
      { text: '75 mg', type: 'DOSAGE', assertion: 'PRESENT' },
      { text: 'Atorvastatin', type: 'TREATMENT', assertion: 'PRESENT' },
      { text: '40 mg', type: 'DOSAGE', assertion: 'PRESENT' },
      { text: 'Metformin', type: 'TREATMENT', assertion: 'PRESENT' },
      { text: '500 mg', type: 'DOSAGE', assertion: 'PRESENT' },
    ],
  },

  // --- Category: radiology (10 clips) ---
  {
    id: 'rad_01_rishi',
    category: 'radiology',
    voice: 'Rishi',
    rate: 150,
    cleanText: 'Chest X-ray shows mild right pleural effusion with blunting of the right costophrenic angle and mild cardiomegaly.',
    medicalTerms: ['pleural effusion', 'costophrenic', 'cardiomegaly'],
    entities: [
      { text: 'Chest X-ray', type: 'TEST', assertion: 'PRESENT' },
      { text: 'pleural effusion', type: 'PROBLEM', assertion: 'PRESENT' },
      { text: 'costophrenic angle', type: 'ANATOMY', assertion: 'PRESENT' },
      { text: 'cardiomegaly', type: 'PROBLEM', assertion: 'PRESENT' },
    ],
  },
  {
    id: 'rad_02_aman',
    category: 'radiology',
    voice: 'Aman',
    rate: 155,
    cleanText: 'Emergency chest radiograph reveals a large left pneumothorax with mediastinal shift and right basal hydropneumothorax.',
    medicalTerms: ['pneumothorax', 'mediastinal shift', 'hydropneumothorax'],
    entities: [
      { text: 'chest radiograph', type: 'TEST', assertion: 'PRESENT' },
      { text: 'pneumothorax', type: 'PROBLEM', assertion: 'PRESENT' },
      { text: 'mediastinal shift', type: 'PROBLEM', assertion: 'PRESENT' },
      { text: 'hydropneumothorax', type: 'PROBLEM', assertion: 'PRESENT' },
    ],
  },
  {
    id: 'rad_03_tara',
    category: 'radiology',
    voice: 'Tara',
    rate: 150,
    cleanText: 'HRCT chest demonstrates cylindrical bronchiectasis in the bilateral lower lobes and prominent subcarinal lymphadenopathy.',
    medicalTerms: ['bronchiectasis', 'subcarinal lymphadenopathy'],
    entities: [
      { text: 'HRCT chest', type: 'TEST', assertion: 'PRESENT' },
      { text: 'bronchiectasis', type: 'PROBLEM', assertion: 'PRESENT' },
      { text: 'bilateral lower lobes', type: 'ANATOMY', assertion: 'PRESENT' },
      { text: 'subcarinal lymphadenopathy', type: 'PROBLEM', assertion: 'PRESENT' },
    ],
  },
  {
    id: 'rad_04_samantha',
    category: 'radiology',
    voice: 'Samantha',
    rate: 155,
    sayText: 'Multiparametric MRI prostate shows a 14 millimeter peripheral zone lesion scored P I rads 4 with restricted diffusion.',
    cleanText: 'Multiparametric MRI prostate shows a 14 millimeter peripheral zone lesion scored PI-RADS 4 with restricted diffusion.',
    medicalTerms: ['prostate', 'PI-RADS 4', 'restricted diffusion'],
    entities: [
      { text: 'MRI prostate', type: 'TEST', assertion: 'PRESENT' },
      { text: 'prostate', type: 'ANATOMY', assertion: 'PRESENT' },
      { text: 'peripheral zone lesion', type: 'PROBLEM', assertion: 'PRESENT' },
      { text: 'PI-RADS 4', type: 'MEASUREMENT', assertion: 'PRESENT' },
      { text: 'restricted diffusion', type: 'PROBLEM', assertion: 'PRESENT' },
    ],
  },
  {
    id: 'rad_05_daniel',
    category: 'radiology',
    voice: 'Daniel',
    rate: 155,
    sayText: 'Bilateral screening mammogram reveals a circumscribed oval mass in the left breast categorized as B I rads 3, recommend 6 month follow up.',
    cleanText: 'Bilateral screening mammogram reveals a circumscribed oval mass in the left breast categorized as BI-RADS 3, recommend 6 month follow up.',
    medicalTerms: ['mammogram', 'BI-RADS 3'],
    entities: [
      { text: 'mammogram', type: 'TEST', assertion: 'PRESENT' },
      { text: 'oval mass', type: 'PROBLEM', assertion: 'PRESENT' },
      { text: 'left breast', type: 'ANATOMY', assertion: 'PRESENT' },
      { text: 'BI-RADS 3', type: 'MEASUREMENT', assertion: 'PRESENT' },
    ],
  },
  {
    id: 'rad_06_rishi',
    category: 'radiology',
    voice: 'Rishi',
    rate: 155,
    sayText: 'MRI lumbar spine shows L 4 L 5 disc desiccation with broad based posterior disc bulge causing mild neural foraminal narrowing.',
    cleanText: 'MRI lumbar spine shows L4-L5 disc desiccation with broad based posterior disc bulge causing mild neural foraminal narrowing.',
    medicalTerms: ['L4-L5 disc desiccation', 'disc bulge', 'foraminal narrowing'],
    entities: [
      { text: 'MRI lumbar spine', type: 'TEST', assertion: 'PRESENT' },
      { text: 'L4-L5 disc desiccation', type: 'PROBLEM', assertion: 'PRESENT' },
      { text: 'disc bulge', type: 'PROBLEM', assertion: 'PRESENT' },
      { text: 'neural foraminal narrowing', type: 'PROBLEM', assertion: 'PRESENT' },
    ],
  },
  {
    id: 'rad_07_aman',
    category: 'radiology',
    voice: 'Aman',
    rate: 155,
    cleanText: 'CT pulmonary angiography is negative for pulmonary embolism, no pleural effusion, and sharp bilateral costophrenic angles.',
    medicalTerms: ['pulmonary embolism', 'pleural effusion', 'costophrenic'],
    entities: [
      { text: 'CT pulmonary angiography', type: 'TEST', assertion: 'PRESENT' },
      { text: 'pulmonary embolism', type: 'PROBLEM', assertion: 'NEGATED' },
      { text: 'pleural effusion', type: 'PROBLEM', assertion: 'NEGATED' },
      { text: 'costophrenic angles', type: 'ANATOMY', assertion: 'PRESENT' },
    ],
  },
  {
    id: 'rad_08_tara',
    category: 'radiology',
    voice: 'Tara',
    rate: 155,
    cleanText: 'Follow up chest X-ray shows resolution of pneumothorax and persistent mild cardiomegaly with clear lung fields.',
    medicalTerms: ['pneumothorax', 'cardiomegaly'],
    entities: [
      { text: 'chest X-ray', type: 'TEST', assertion: 'PRESENT' },
      { text: 'pneumothorax', type: 'PROBLEM', assertion: 'NEGATED' },
      { text: 'cardiomegaly', type: 'PROBLEM', assertion: 'PRESENT' },
    ],
  },
  {
    id: 'rad_09_samantha',
    category: 'radiology',
    voice: 'Samantha',
    rate: 150,
    cleanText: 'Contrast CT thorax shows traction bronchiectasis, subcarinal lymphadenopathy measuring 16 millimeters, and minimal left hydropneumothorax.',
    medicalTerms: ['bronchiectasis', 'subcarinal lymphadenopathy', 'hydropneumothorax'],
    entities: [
      { text: 'Contrast CT thorax', type: 'TEST', assertion: 'PRESENT' },
      { text: 'bronchiectasis', type: 'PROBLEM', assertion: 'PRESENT' },
      { text: 'subcarinal lymphadenopathy', type: 'PROBLEM', assertion: 'PRESENT' },
      { text: 'hydropneumothorax', type: 'PROBLEM', assertion: 'PRESENT' },
    ],
  },
  {
    id: 'rad_10_daniel',
    category: 'radiology',
    voice: 'Daniel',
    rate: 155,
    sayText: 'MRI lumbar spine notes L 4 L 5 disc desiccation without significant spinal canal stenosis and normal conus medullaris.',
    cleanText: 'MRI lumbar spine notes L4-L5 disc desiccation without significant spinal canal stenosis and normal conus medullaris.',
    medicalTerms: ['L4-L5 disc desiccation', 'spinal canal stenosis'],
    entities: [
      { text: 'MRI lumbar spine', type: 'TEST', assertion: 'PRESENT' },
      { text: 'L4-L5 disc desiccation', type: 'PROBLEM', assertion: 'PRESENT' },
      { text: 'spinal canal stenosis', type: 'PROBLEM', assertion: 'NEGATED' },
    ],
  },

  // --- Category: vitals (4 clips) ---
  {
    id: 'vit_01_rishi',
    category: 'vitals',
    voice: 'Rishi',
    rate: 155,
    sayText: 'Vitals recorded in triage: S P O 2 98 percent on room air, B P 130 over 84, pulse 86 beats per minute, temperature 99.4 degrees.',
    cleanText: 'Vitals recorded in triage: SpO2 98% on room air, BP 130/84, pulse 86 beats per minute, temperature 99.4 degrees.',
    medicalTerms: ['SpO2 98%', 'BP 130/84'],
    entities: [
      { text: 'SpO2 98%', type: 'MEASUREMENT', assertion: 'PRESENT' },
      { text: 'BP 130/84', type: 'MEASUREMENT', assertion: 'PRESENT' },
      { text: 'pulse 86', type: 'MEASUREMENT', assertion: 'PRESENT' },
      { text: 'temperature 99.4', type: 'MEASUREMENT', assertion: 'PRESENT' },
    ],
  },
  {
    id: 'vit_02_aman',
    category: 'vitals',
    voice: 'Aman',
    rate: 155,
    sayText: 'Follow up vitals: B P 130 over 84, S P O 2 98 percent, random blood sugar 142, body weight 72 kilograms.',
    cleanText: 'Follow up vitals: BP 130/84, SpO2 98%, random blood sugar 142, body weight 72 kilograms.',
    medicalTerms: ['BP 130/84', 'SpO2 98%'],
    entities: [
      { text: 'BP 130/84', type: 'MEASUREMENT', assertion: 'PRESENT' },
      { text: 'SpO2 98%', type: 'MEASUREMENT', assertion: 'PRESENT' },
      { text: 'random blood sugar', type: 'TEST', assertion: 'PRESENT' },
    ],
  },
  {
    id: 'vit_03_tara',
    category: 'vitals',
    voice: 'Tara',
    rate: 155,
    sayText: 'Resting B P 130 over 84, S P O 2 98 percent on room air, respiratory rate 18 per minute, pulse 78 per minute.',
    cleanText: 'Resting BP 130/84, SpO2 98% on room air, respiratory rate 18 per minute, pulse 78 per minute.',
    medicalTerms: ['BP 130/84', 'SpO2 98%'],
    entities: [
      { text: 'BP 130/84', type: 'MEASUREMENT', assertion: 'PRESENT' },
      { text: 'SpO2 98%', type: 'MEASUREMENT', assertion: 'PRESENT' },
    ],
  },
  {
    id: 'vit_04_samantha',
    category: 'vitals',
    voice: 'Samantha',
    rate: 160,
    sayText: 'Post nebulization vitals improved to S P O 2 98 percent and B P 130 over 84 with clear bilateral air entry.',
    cleanText: 'Post nebulization vitals improved to SpO2 98% and BP 130/84 with clear bilateral air entry.',
    medicalTerms: ['SpO2 98%', 'BP 130/84'],
    entities: [
      { text: 'nebulization', type: 'TREATMENT', assertion: 'PRESENT' },
      { text: 'SpO2 98%', type: 'MEASUREMENT', assertion: 'PRESENT' },
      { text: 'BP 130/84', type: 'MEASUREMENT', assertion: 'PRESENT' },
    ],
  },

  // --- Category: negated_family (4 clips) ---
  {
    id: 'neg_01_rishi',
    category: 'negated_family',
    voice: 'Rishi',
    rate: 155,
    cleanText: 'Patient reports dry cough for 4 days, has no chest pain, denies dyspnea, and father had diabetes mellitus.',
    medicalTerms: ['dry cough', 'chest pain', 'dyspnea', 'diabetes mellitus'],
    entities: [
      { text: 'dry cough', type: 'PROBLEM', assertion: 'PRESENT' },
      { text: 'chest pain', type: 'PROBLEM', assertion: 'NEGATED' },
      { text: 'dyspnea', type: 'PROBLEM', assertion: 'NEGATED' },
      { text: 'diabetes mellitus', type: 'PROBLEM', assertion: 'FAMILY' },
    ],
  },
  {
    id: 'neg_02_aman',
    category: 'negated_family',
    voice: 'Aman',
    rate: 155,
    cleanText: 'Denies fever or chills, no orthopnea or pedal edema, mother had hypertension and ischemic heart disease.',
    medicalTerms: ['fever', 'chills', 'orthopnea', 'pedal edema', 'hypertension', 'ischemic heart disease'],
    entities: [
      { text: 'fever', type: 'PROBLEM', assertion: 'NEGATED' },
      { text: 'chills', type: 'PROBLEM', assertion: 'NEGATED' },
      { text: 'orthopnea', type: 'PROBLEM', assertion: 'NEGATED' },
      { text: 'pedal edema', type: 'PROBLEM', assertion: 'NEGATED' },
      { text: 'hypertension', type: 'PROBLEM', assertion: 'FAMILY' },
      { text: 'ischemic heart disease', type: 'PROBLEM', assertion: 'FAMILY' },
    ],
  },
  {
    id: 'neg_03_tara',
    category: 'negated_family',
    voice: 'Tara',
    rate: 155,
    cleanText: 'No chest pain, no palpitations, denies dyspnea on exertion; family history shows father had diabetes mellitus.',
    medicalTerms: ['chest pain', 'palpitations', 'dyspnea', 'diabetes mellitus'],
    entities: [
      { text: 'chest pain', type: 'PROBLEM', assertion: 'NEGATED' },
      { text: 'palpitations', type: 'PROBLEM', assertion: 'NEGATED' },
      { text: 'dyspnea', type: 'PROBLEM', assertion: 'NEGATED' },
      { text: 'diabetes mellitus', type: 'PROBLEM', assertion: 'FAMILY' },
    ],
  },
  {
    id: 'neg_04_daniel',
    category: 'negated_family',
    voice: 'Daniel',
    rate: 155,
    cleanText: 'Chest examination shows no pneumothorax, no pleural effusion, denies hemoptysis, and complains of mild generalized weakness.',
    medicalTerms: ['pneumothorax', 'pleural effusion', 'hemoptysis', 'generalized weakness'],
    entities: [
      { text: 'pneumothorax', type: 'PROBLEM', assertion: 'NEGATED' },
      { text: 'pleural effusion', type: 'PROBLEM', assertion: 'NEGATED' },
      { text: 'hemoptysis', type: 'PROBLEM', assertion: 'NEGATED' },
      { text: 'generalized weakness', type: 'PROBLEM', assertion: 'PRESENT' },
    ],
  },
];

function extractWavPcmData(wavBuf) {
  let offset = 12;
  while (offset + 8 <= wavBuf.length) {
    const id = wavBuf.toString('ascii', offset, offset + 4);
    const size = wavBuf.readUInt32LE(offset + 4);
    if (id === 'data') {
      return wavBuf.subarray(offset + 8, Math.min(wavBuf.length, offset + 8 + size));
    }
    offset += 8 + size + (size % 2);
  }
  throw new Error('WAV missing data chunk');
}

function buildMono16kWav(pcmInt16Buffer, sampleRate = SAMPLE_RATE) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcmInt16Buffer.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcmInt16Buffer.length, 40);
  return Buffer.concat([header, pcmInt16Buffer]);
}

function createMulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashString(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h;
}

/**
 * Generates deterministic synthetic HVAC rumble + subtle white room floor + sparse keyboard clicks
 * scaled to exact target SNR (default 15 dB) relative to active speech RMS.
 */
function mixDeterministicClinicalNoise(cleanFloat32, seed, snrDb = NOISE_SNR_DB) {
  const n = cleanFloat32.length;
  // Compute active speech RMS (frames > 0.01) so leading/trailing silence doesn't skew SNR
  let sumSq = 0;
  let activeCount = 0;
  for (let i = 0; i < n; i++) {
    const v = cleanFloat32[i];
    if (Math.abs(v) > 0.008) {
      sumSq += v * v;
      activeCount++;
    }
  }
  const speechRms = activeCount > 0 ? Math.sqrt(sumSq / activeCount) : 0.08;
  const targetNoiseRms = speechRms / Math.pow(10, snrDb / 20);

  const rand = createMulberry32(seed);
  const rawNoise = new Float32Array(n);
  let lp = 0;
  const lpAlpha = 0.06; // ~160 Hz HVAC rumble low-pass

  // Pre-generate deterministic keyboard click events every ~1.4s - 2.6s
  const clickStarts = [];
  let pos = Math.floor((0.6 + rand() * 1.1) * SAMPLE_RATE);
  while (pos < n - 300) {
    clickStarts.push(pos);
    pos += Math.floor((1.1 + rand() * 1.6) * SAMPLE_RATE);
  }

  for (let i = 0; i < n; i++) {
    const w = rand() * 2 - 1;
    lp = lp + lpAlpha * (w - lp);
    const t = i / SAMPLE_RATE;
    const hum = 0.25 * Math.sin(2 * Math.PI * 60 * t) + 0.12 * Math.sin(2 * Math.PI * 120 * t);
    rawNoise[i] = lp * 1.6 + hum * 0.18 + w * 0.16;
  }

  // Inject deterministic damped keyboard click transients
  for (const start of clickStarts) {
    const clickLen = 180; // ~11 ms
    const freq = 1800 + rand() * 1400;
    const amp = 0.9 + rand() * 0.6;
    for (let k = 0; k < clickLen && start + k < n; k++) {
      const env = Math.exp(-k / 28);
      const clickSample = amp * env * (Math.sin((2 * Math.PI * freq * k) / SAMPLE_RATE) * 0.6 + (rand() * 2 - 1) * 0.4);
      rawNoise[start + k] += clickSample;
    }
  }

  // Measure raw noise RMS and scale exactly to targetNoiseRms
  let noiseSq = 0;
  for (let i = 0; i < n; i++) noiseSq += rawNoise[i] * rawNoise[i];
  const rawNoiseRms = Math.sqrt(noiseSq / Math.max(1, n)) || 1e-6;
  const scale = targetNoiseRms / rawNoiseRms;

  const mixed = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const v = cleanFloat32[i] + rawNoise[i] * scale;
    mixed[i] = Math.max(-0.995, Math.min(0.995, v));
  }
  return mixed;
}

function pcmBytesToFloat32(pcmBytes) {
  const count = Math.floor(pcmBytes.length / 2);
  const out = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    out[i] = pcmBytes.readInt16LE(i * 2) / 32768;
  }
  return out;
}

function float32ToPcmBytes(float32) {
  const buf = Buffer.allocUnsafe(float32.length * 2);
  for (let i = 0; i < float32.length; i++) {
    const s = Math.max(-1, Math.min(1, float32[i]));
    const int16 = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
    buf.writeInt16LE(Math.max(-32768, Math.min(32767, int16)), i * 2);
  }
  return buf;
}

export function generateClinicalBenchmarkDataset() {
  fs.mkdirSync(BENCHMARK_AUDIO_DIR, { recursive: true });
  fs.mkdirSync(path.dirname(MANIFEST_PATH), { recursive: true });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oosai-bench-wav-'));
  const manifestClips = [];

  try {
    const padLead = new Float32Array(Math.round(0.35 * SAMPLE_RATE));
    const padTrail = new Float32Array(Math.round(0.45 * SAMPLE_RATE));

    for (const clip of GOLDEN_CLIPS) {
      const rawClipPath = path.join(tmpDir, `${clip.id}_raw.wav`);
      const textToSpeak = clip.sayText || clip.cleanText;
      execFileSync('/usr/bin/say', [
        '-v', clip.voice,
        '-r', String(clip.rate || 155),
        '-o', rawClipPath,
        '--file-format=WAVE',
        '--data-format=LEI16@16000',
        textToSpeak,
      ]);

      const rawPcm = extractWavPcmData(fs.readFileSync(rawClipPath));
      const speechF32 = pcmBytesToFloat32(rawPcm);
      const paddedF32 = new Float32Array(padLead.length + speechF32.length + padTrail.length);
      paddedF32.set(padLead, 0);
      paddedF32.set(speechF32, padLead.length);
      paddedF32.set(padTrail, padLead.length + speechF32.length);

      const noisyF32 = mixDeterministicClinicalNoise(paddedF32, hashString(clip.id), NOISE_SNR_DB);
      const wavBuf = buildMono16kWav(float32ToPcmBytes(noisyF32), SAMPLE_RATE);

      const outPath = path.join(BENCHMARK_AUDIO_DIR, `${clip.id}.wav`);
      fs.writeFileSync(outPath, wavBuf);

      const relWavPath = path.relative(ROOT, outPath).split(path.sep).join('/');
      const durationSec = +(noisyF32.length / SAMPLE_RATE).toFixed(2);
      manifestClips.push({
        id: clip.id,
        category: clip.category,
        voice: clip.voice,
        wavPath: relWavPath,
        durationSec,
        cleanText: clip.cleanText,
        medicalTerms: clip.medicalTerms,
        entities: clip.entities,
        noiseDb: NOISE_SNR_DB,
      });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const manifest = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    sampleRate: SAMPLE_RATE,
    noiseDb: NOISE_SNR_DB,
    clipCount: manifestClips.length,
    clips: manifestClips,
  };

  const tmpManifest = `${MANIFEST_PATH}.tmp`;
  fs.writeFileSync(tmpManifest, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpManifest, MANIFEST_PATH);

  console.log(`[dataset] Generated ${manifestClips.length} 16 kHz mono WAV clips (15 dB HVAC+click SNR) -> ${path.relative(ROOT, BENCHMARK_AUDIO_DIR)}`);
  console.log(`[dataset] Wrote manifest -> ${path.relative(ROOT, MANIFEST_PATH)}`);
  return manifest;
}

if (process.argv[1] && process.argv[1].endsWith('generate-clinical-benchmark-dataset.mjs')) {
  generateClinicalBenchmarkDataset();
}
