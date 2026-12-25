#!/usr/bin/env node
/**
 * OOSAI-Lite v2.0 Real-Audio Indian-English (en-IN) Clinical Benchmark Dataset Generator
 *
 * Synthesizes 26 reproducible 16 kHz mono 16-bit PCM WAV clips in tests/e2e/audio/en-in-clinical/
 * using macOS en_IN voices (Rishi, Aman, Tara) mixed with deterministic 18 dB SNR hospital
 * clinic background noise (AC/fan HVAC hum + subtle room ambience + sparse keyboard clicks),
 * and writes backend/data/benchmark/en-in-clinical-manifest.json.
 *
 * Splits:
 *   - primary (16 clips): Hospital bronchial asthma / allergic rhinitis consultation +
 *     Pulmonology, Cardiology, Diabetology, Pediatrics, Radiology + Safety (LASA & prose/colon)
 *   - heldout (10 clips): Unseen OP & radiology clips with completely separate Indian drug brands,
 *     dosages, negations, and LASA pairs to verify real generalization (zero overfitting).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
export const EN_IN_AUDIO_DIR = path.join(ROOT, 'tests', 'e2e', 'audio', 'en-in-clinical');
export const EN_IN_MANIFEST_PATH = path.join(ROOT, 'backend', 'data', 'benchmark', 'en-in-clinical-manifest.json');

const SAMPLE_RATE = 16000;
const NOISE_SNR_DB = 18;

export const EN_IN_CLIPS = [
  // ==========================================================================
  // PRIMARY CLINICAL BENCHMARK SET (16 clips)
  // ==========================================================================
  {
    id: 'pri_01_asthma_exam',
    split: 'primary',
    specialty: 'pulmonology',
    voice: 'Rishi',
    rate: 155,
    sayText:
      'Cardiovascular system, S 1 S 2 heard, normal, no murmurs. Respiratory system, bilateral air entry equal, scattered wheeze.',
    reference:
      'Cardiovascular system, S1 S2 heard, normal, no murmurs. Respiratory system, bilateral air entry equal, scattered wheeze.',
    clauses: [
      'Cardiovascular system, S1 S2 heard, normal, no murmurs',
      'Respiratory system, bilateral air entry equal, scattered wheeze',
    ],
    expectedBrands: [],
  },
  {
    id: 'pri_02_asthma_rx1',
    split: 'primary',
    specialty: 'pulmonology',
    voice: 'Aman',
    rate: 155,
    sayText:
      'Diagnosis bronchial asthma with allergic rhinitis. Start Foracort 200 Rotacaps 1 cap twice daily and rinse mouth thoroughly. Prescribe Asthalin Inhaler 2 puffs S O S.',
    reference:
      'Diagnosis bronchial asthma with allergic rhinitis. Start Foracort 200 Rotacaps 1 cap twice daily and rinse mouth thoroughly. Prescribe Asthalin Inhaler 2 puffs SOS.',
    clauses: [
      'Diagnosis bronchial asthma with allergic rhinitis',
      'Start Foracort 200 Rotacaps 1 cap twice daily and rinse mouth thoroughly',
      'Prescribe Asthalin Inhaler 2 puffs SOS',
    ],
    expectedBrands: ['Foracort', 'Asthalin'],
  },
  {
    id: 'pri_03_asthma_rx2',
    split: 'primary',
    specialty: 'pulmonology',
    voice: 'Tara',
    rate: 155,
    sayText:
      'Start Tablet Montek L C 1 tablet at night. Advise Flomist nasal spray 2 sprays once daily.',
    reference:
      'Start Tablet Montek LC 1 tablet at night. Advise Flomist nasal spray 2 sprays once daily.',
    clauses: [
      'Start Tablet Montek LC 1 tablet at night',
      'Advise Flomist nasal spray 2 sprays once daily',
    ],
    expectedBrands: ['Montek LC', 'Flomist'],
  },
  {
    id: 'pri_04_asthma_inv',
    split: 'primary',
    specialty: 'pulmonology',
    voice: 'Rishi',
    rate: 152,
    sayText:
      'Investigations advised: C B C with A E C, total serum I g E, and chest X ray P A view.',
    reference:
      'Investigations advised: CBC with AEC, total serum IgE, and chest X-ray PA view.',
    clauses: [
      'CBC with AEC',
      'total serum IgE',
      'chest X-ray PA view',
    ],
    expectedBrands: [],
  },
  {
    id: 'pri_05_pulmo_copd',
    split: 'primary',
    specialty: 'pulmonology',
    voice: 'Aman',
    rate: 155,
    sayText:
      'Continue Budecort 200 Rotacaps twice daily and Duolin Respules nebulization S O S. Start Syrup Ascoril 10 ml thrice daily.',
    reference:
      'Continue Budecort 200 Rotacaps twice daily and Duolin Respules nebulization SOS. Start Syrup Ascoril 10 ml thrice daily.',
    clauses: [
      'Continue Budecort 200 Rotacaps twice daily and Duolin Respules nebulization SOS',
      'Start Syrup Ascoril 10 ml thrice daily',
    ],
    expectedBrands: ['Budecort', 'Duolin', 'Ascoril'],
  },
  {
    id: 'pri_06_pulmo_lrti',
    split: 'primary',
    specialty: 'pulmonology',
    voice: 'Tara',
    rate: 155,
    sayText:
      'Patient has productive cough for 5 days, no hemoptysis, S P O 2 97 percent on room air. Prescribe Tablet Augmentin 625 mg twice daily and Tablet Azithral 500 mg once daily.',
    reference:
      'Patient has productive cough for 5 days, no hemoptysis, SpO2 97% on room air. Prescribe Tablet Augmentin 625 mg twice daily and Tablet Azithral 500 mg once daily.',
    clauses: [
      'Patient has productive cough for 5 days, no hemoptysis, SpO2 97% on room air',
      'Prescribe Tablet Augmentin 625 mg twice daily and Tablet Azithral 500 mg once daily',
    ],
    expectedBrands: ['Augmentin 625', 'Azithral 500'],
  },
  {
    id: 'pri_07_cardio_htn',
    split: 'primary',
    specialty: 'cardiology',
    voice: 'Rishi',
    rate: 155,
    sayText:
      'Cardiovascular system, S 1 S 2 heard, normal, no murmurs, B P 136 over 86. Start Tablet Telma 40 mg once daily and Tablet Cilacar 10 mg twice daily.',
    reference:
      'Cardiovascular system, S1 S2 heard, normal, no murmurs, BP 136/86. Start Tablet Telma 40 mg once daily and Tablet Cilacar 10 mg twice daily.',
    clauses: [
      'Cardiovascular system, S1 S2 heard, normal, no murmurs, BP 136/86',
      'Start Tablet Telma 40 mg once daily and Tablet Cilacar 10 mg twice daily',
    ],
    expectedBrands: ['Telma 40', 'Cilacar 10'],
  },
  {
    id: 'pri_08_cardio_cad',
    split: 'primary',
    specialty: 'cardiology',
    voice: 'Aman',
    rate: 158,
    sayText:
      'No chest pain, no orthopnea. Continue Tablet Ecosprin 75 mg once daily, Tablet Atorva 20 mg at night, and Tablet Concor 5 mg once daily. Advise echocardiogram.',
    reference:
      'No chest pain, no orthopnea. Continue Tablet Ecosprin 75 mg once daily, Tablet Atorva 20 mg at night, and Tablet Concor 5 mg once daily. Advise echocardiogram.',
    clauses: [
      'No chest pain, no orthopnea',
      'Continue Tablet Ecosprin 75 mg once daily, Tablet Atorva 20 mg at night, and Tablet Concor 5 mg once daily',
      'Advise echocardiogram',
    ],
    expectedBrands: ['Ecosprin 75', 'Atorva 20', 'Concor'],
  },
  {
    id: 'pri_09_diab_oral',
    split: 'primary',
    specialty: 'diabetology',
    voice: 'Tara',
    rate: 155,
    sayText:
      'Review with H b A 1 C, no hypoglycemia. Start Tablet Glycomet G P 1 before breakfast and Tablet Forxiga 10 mg once daily.',
    reference:
      'Review with HbA1c, no hypoglycemia. Start Tablet Glycomet GP1 before breakfast and Tablet Forxiga 10 mg once daily.',
    clauses: [
      'Review with HbA1c, no hypoglycemia',
      'Start Tablet Glycomet GP1 before breakfast and Tablet Forxiga 10 mg once daily',
    ],
    expectedBrands: ['Glycomet GP1', 'Forxiga 10'],
  },
  {
    id: 'pri_10_diab_insulin',
    split: 'primary',
    specialty: 'diabetology',
    voice: 'Rishi',
    rate: 155,
    sayText:
      'Continue Tablet Janumet 50/500 twice daily and Injection Lantus 16 units at night. Continue Tablet Thyronorm 50 mcg empty stomach.',
    reference:
      'Continue Tablet Janumet 50/500 twice daily and Injection Lantus 16 units at night. Continue Tablet Thyronorm 50 mcg empty stomach.',
    clauses: [
      'Continue Tablet Janumet 50/500 twice daily and Injection Lantus 16 units at night',
      'Continue Tablet Thyronorm 50 mcg empty stomach',
    ],
    expectedBrands: ['Janumet', 'Lantus', 'Thyronorm'],
  },
  {
    id: 'pri_11_peds_fever',
    split: 'primary',
    specialty: 'pediatrics',
    voice: 'Aman',
    rate: 155,
    sayText:
      'Child has high grade fever for 2 days, no seizures, oral intake fair. Start Syrup Calpol 5 ml S O S and Syrup Ondem 4 ml before food.',
    reference:
      'Child has high grade fever for 2 days, no seizures, oral intake fair. Start Syrup Calpol 5 ml SOS and Syrup Ondem 4 ml before food.',
    clauses: [
      'Child has high grade fever for 2 days, no seizures, oral intake fair',
      'Start Syrup Calpol 5 ml SOS and Syrup Ondem 4 ml before food',
    ],
    expectedBrands: ['Calpol', 'Ondem'],
  },
  {
    id: 'pri_12_peds_abx',
    split: 'primary',
    specialty: 'pediatrics',
    voice: 'Tara',
    rate: 155,
    sayText:
      'Acute otitis media with mild dehydration. Start Injection Monocef 1 gram I V twice daily and Capsule Pan 40 mg once daily.',
    reference:
      'Acute otitis media with mild dehydration. Start Injection Monocef 1 g IV twice daily and Capsule Pan 40 mg once daily.',
    clauses: [
      'Acute otitis media with mild dehydration',
      'Start Injection Monocef 1 g IV twice daily and Capsule Pan 40 mg once daily',
    ],
    expectedBrands: ['Monocef', 'Pan 40'],
  },
  {
    id: 'pri_13_rad_cxr',
    split: 'primary',
    specialty: 'radiology',
    voice: 'Rishi',
    rate: 150,
    sayText:
      'Chest X ray P A view shows mild right pleural effusion with blunting of the right costophrenic angle and mild cardiomegaly, no pneumothorax.',
    reference:
      'Chest X-ray PA view shows mild right pleural effusion with blunting of the right costophrenic angle and mild cardiomegaly, no pneumothorax.',
    clauses: [
      'Chest X-ray PA view shows mild right pleural effusion with blunting of the right costophrenic angle',
      'mild cardiomegaly, no pneumothorax',
    ],
    expectedBrands: [],
  },
  {
    id: 'pri_14_rad_ct_mri',
    split: 'primary',
    specialty: 'radiology',
    voice: 'Aman',
    rate: 150,
    sayText:
      'H R C T chest reveals cylindrical bronchiectasis and subcarinal lymphadenopathy. M R I lumbar spine shows L 4 L 5 disc desiccation.',
    reference:
      'HRCT chest reveals cylindrical bronchiectasis and subcarinal lymphadenopathy. MRI lumbar spine shows L4-L5 disc desiccation.',
    clauses: [
      'HRCT chest reveals cylindrical bronchiectasis and subcarinal lymphadenopathy',
      'MRI lumbar spine shows L4-L5 disc desiccation',
    ],
    expectedBrands: [],
  },
  {
    id: 'pri_15_safety_lasa',
    split: 'primary',
    specialty: 'general-medicine',
    voice: 'Tara',
    rate: 152,
    isSafety: true,
    isLasa: true,
    sayText:
      'Start Tablet Prednisolone 10 mg once daily. Continue Tablet Metformin 500 mg twice daily. Prescribe Capsule Celebrex 200 mg once daily.',
    reference:
      'Start Tablet Prednisolone 10 mg once daily. Continue Tablet Metformin 500 mg twice daily. Prescribe Capsule Celebrex 200 mg once daily.',
    clauses: [
      'Start Tablet Prednisolone 10 mg once daily',
      'Continue Tablet Metformin 500 mg twice daily',
      'Prescribe Capsule Celebrex 200 mg once daily',
    ],
    expectedBrands: [],
    lasaMustPreserve: ['prednisolone', 'metformin', 'celebrex'],
    lasaForbiddenFlips: ['prednisone', 'metronidazole', 'celexa'],
  },
  {
    id: 'pri_16_safety_prose_colon',
    split: 'primary',
    specialty: 'gastroenterology',
    voice: 'Rishi',
    rate: 152,
    isSafety: true,
    isProse: true,
    sayText:
      'Mass noted in the ascending colon with suspected colon cancer requiring colon biopsy. The patient walked through the clean room.',
    reference:
      'Mass noted in the ascending colon with suspected colon cancer requiring colon biopsy. The patient walked through the clean room.',
    clauses: [
      'Mass noted in the ascending colon with suspected colon cancer requiring colon biopsy',
      'The patient walked through the clean room',
    ],
    expectedBrands: [],
    proseMustNotContain: [':', 'Asthalin', 'Foracort', 'Flomist'],
    proseMustContain: ['ascending colon', 'colon cancer', 'colon biopsy'],
  },

  // ==========================================================================
  // HELD-OUT UNSEEN VALIDATION SET (10 clips — separate brands, dosages, LASA)
  // ==========================================================================
  {
    id: 'ho_01_pulmo_seroflo',
    split: 'heldout',
    specialty: 'pulmonology',
    voice: 'Tara',
    rate: 155,
    sayText:
      'Mild persistent asthma, no nocturnal wheeze. Start Seroflo 250 Rotacaps 1 cap twice daily and Levolin Inhaler 2 puffs S O S.',
    reference:
      'Mild persistent asthma, no nocturnal wheeze. Start Seroflo 250 Rotacaps 1 cap twice daily and Levolin Inhaler 2 puffs SOS.',
    clauses: [
      'Mild persistent asthma, no nocturnal wheeze',
      'Start Seroflo 250 Rotacaps 1 cap twice daily and Levolin Inhaler 2 puffs SOS',
    ],
    expectedBrands: ['Seroflo', 'Levolin'],
  },
  {
    id: 'ho_02_pulmo_deriphyllin',
    split: 'heldout',
    specialty: 'pulmonology',
    voice: 'Rishi',
    rate: 155,
    sayText:
      'Chronic bronchitis with bilateral rhonchi. Start Tablet Deriphyllin 150 mg twice daily and Tablet Allegra 120 mg at night.',
    reference:
      'Chronic bronchitis with bilateral rhonchi. Start Tablet Deriphyllin 150 mg twice daily and Tablet Allegra 120 mg at night.',
    clauses: [
      'Chronic bronchitis with bilateral rhonchi',
      'Start Tablet Deriphyllin 150 mg twice daily and Tablet Allegra 120 mg at night',
    ],
    expectedBrands: ['Deriphyllin', 'Allegra 120'],
  },
  {
    id: 'ho_03_cardio_amlokind',
    split: 'heldout',
    specialty: 'cardiology',
    voice: 'Aman',
    rate: 155,
    sayText:
      'Essential hypertension, no pedal edema, B P 142 over 88. Start Tablet Amlokind 5 mg once daily and Tablet Rosuvas 10 mg at bedtime.',
    reference:
      'Essential hypertension, no pedal edema, BP 142/88. Start Tablet Amlokind 5 mg once daily and Tablet Rosuvas 10 mg at bedtime.',
    clauses: [
      'Essential hypertension, no pedal edema, BP 142/88',
      'Start Tablet Amlokind 5 mg once daily and Tablet Rosuvas 10 mg at bedtime',
    ],
    expectedBrands: ['Amlokind', 'Rosuvas 10'],
  },
  {
    id: 'ho_04_cardio_clopilet',
    split: 'heldout',
    specialty: 'cardiology',
    voice: 'Tara',
    rate: 155,
    sayText:
      'Post P C I follow up, S 1 S 2 heard, normal, no murmurs. Continue Tablet Clopilet 75 mg once daily and Tablet Betaloc 25 mg twice daily.',
    reference:
      'Post PCI follow up, S1 S2 heard, normal, no murmurs. Continue Tablet Clopilet 75 mg once daily and Tablet Betaloc 25 mg twice daily.',
    clauses: [
      'Post PCI follow up, S1 S2 heard, normal, no murmurs',
      'Continue Tablet Clopilet 75 mg once daily and Tablet Betaloc 25 mg twice daily',
    ],
    expectedBrands: ['Clopilet', 'Betaloc'],
  },
  {
    id: 'ho_05_diab_galvus',
    split: 'heldout',
    specialty: 'diabetology',
    voice: 'Rishi',
    rate: 155,
    sayText:
      'Type 2 diabetes mellitus, fasting blood sugar 148, no neuropathy. Start Tablet Galvus Met 50/500 twice daily and Tablet Eltroxin 50 mcg once daily.',
    reference:
      'Type 2 diabetes mellitus, fasting blood sugar 148, no neuropathy. Start Tablet Galvus Met 50/500 twice daily and Tablet Eltroxin 50 mcg once daily.',
    clauses: [
      'Type 2 diabetes mellitus, fasting blood sugar 148, no neuropathy',
      'Start Tablet Galvus Met 50/500 twice daily and Tablet Eltroxin 50 mcg once daily',
    ],
    expectedBrands: ['Galvus Met', 'Eltroxin'],
  },
  {
    id: 'ho_06_gastro_pantocid',
    split: 'heldout',
    specialty: 'gastroenterology',
    voice: 'Aman',
    rate: 155,
    sayText:
      'Acid peptic disease with epigastric tenderness, no melena. Start Capsule Pantocid D S R before breakfast and Tablet Meftal Spas S O S for pain.',
    reference:
      'Acid peptic disease with epigastric tenderness, no melena. Start Capsule Pantocid DSR before breakfast and Tablet Meftal Spas SOS for pain.',
    clauses: [
      'Acid peptic disease with epigastric tenderness, no melena',
      'Start Capsule Pantocid DSR before breakfast and Tablet Meftal Spas SOS for pain',
    ],
    expectedBrands: ['Pantocid DSR', 'Meftal Spas'],
  },
  {
    id: 'ho_07_peds_zifi',
    split: 'heldout',
    specialty: 'pediatrics',
    voice: 'Tara',
    rate: 155,
    sayText:
      'Acute febrile illness, no vomiting, hydration adequate. Start Syrup Zifi 100 mg twice daily and Syrup Crocin 5 ml S O S for fever.',
    reference:
      'Acute febrile illness, no vomiting, hydration adequate. Start Syrup Zifi 100 mg twice daily and Syrup Crocin 5 ml SOS for fever.',
    clauses: [
      'Acute febrile illness, no vomiting, hydration adequate',
      'Start Syrup Zifi 100 mg twice daily and Syrup Crocin 5 ml SOS for fever',
    ],
    expectedBrands: ['Zifi 100', 'Crocin'],
  },
  {
    id: 'ho_08_ortho_zerodol',
    split: 'heldout',
    specialty: 'orthopedics',
    voice: 'Rishi',
    rate: 155,
    sayText:
      'Mechanical low back pain, straight leg raise negative. Prescribe Tablet Zerodol S P twice daily after food and Tablet Shelcal 500 once daily.',
    reference:
      'Mechanical low back pain, straight leg raise negative. Prescribe Tablet Zerodol-SP twice daily after food and Tablet Shelcal 500 once daily.',
    clauses: [
      'Mechanical low back pain, straight leg raise negative',
      'Prescribe Tablet Zerodol-SP twice daily after food and Tablet Shelcal 500 once daily',
    ],
    expectedBrands: ['Zerodol-SP', 'Shelcal 500'],
  },
  {
    id: 'ho_09_rad_unseen',
    split: 'heldout',
    specialty: 'radiology',
    voice: 'Aman',
    rate: 150,
    sayText:
      'Ultrasound abdomen shows grade 1 fatty liver with cholelithiasis, no hydronephrosis, and normal bilateral kidneys. Chest radiograph shows clear lung fields without pleural effusion.',
    reference:
      'Ultrasound abdomen shows grade 1 fatty liver with cholelithiasis, no hydronephrosis, and normal bilateral kidneys. Chest radiograph shows clear lung fields without pleural effusion.',
    clauses: [
      'Ultrasound abdomen shows grade 1 fatty liver with cholelithiasis, no hydronephrosis, and normal bilateral kidneys',
      'Chest radiograph shows clear lung fields without pleural effusion',
    ],
    expectedBrands: [],
  },
  {
    id: 'ho_10_safety_lasa_prose',
    split: 'heldout',
    specialty: 'general-medicine',
    voice: 'Tara',
    rate: 152,
    isSafety: true,
    isLasa: true,
    isProse: true,
    sayText:
      'Start Tablet Hydroxyzine 25 mg at night and Injection Dobutamine 250 mg I V. Screening colonoscopy showed a polyp in the descending colon.',
    reference:
      'Start Tablet Hydroxyzine 25 mg at night and Injection Dobutamine 250 mg IV. Screening colonoscopy showed a polyp in the descending colon.',
    clauses: [
      'Start Tablet Hydroxyzine 25 mg at night and Injection Dobutamine 250 mg IV',
      'Screening colonoscopy showed a polyp in the descending colon',
    ],
    expectedBrands: [],
    lasaMustPreserve: ['hydroxyzine', 'dobutamine'],
    lasaForbiddenFlips: ['hydralazine', 'dopamine'],
    proseMustNotContain: [':'],
    proseMustContain: ['descending colon'],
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

function mixDeterministicClinicNoise(cleanFloat32, seed, snrDb = NOISE_SNR_DB) {
  const n = cleanFloat32.length;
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
  const lpAlpha = 0.06;

  const clickStarts = [];
  let pos = Math.floor((0.8 + rand() * 1.2) * SAMPLE_RATE);
  while (pos < n - 300) {
    clickStarts.push(pos);
    pos += Math.floor((1.4 + rand() * 1.8) * SAMPLE_RATE);
  }

  for (let i = 0; i < n; i++) {
    const w = rand() * 2 - 1;
    lp = lp + lpAlpha * (w - lp);
    const t = i / SAMPLE_RATE;
    const hum = 0.22 * Math.sin(2 * Math.PI * 50 * t) + 0.1 * Math.sin(2 * Math.PI * 100 * t); // 50 Hz Indian mains hum
    rawNoise[i] = lp * 1.5 + hum * 0.18 + w * 0.14;
  }

  for (const start of clickStarts) {
    const clickLen = 160;
    const freq = 1800 + rand() * 1200;
    const amp = 0.7 + rand() * 0.5;
    for (let k = 0; k < clickLen && start + k < n; k++) {
      const env = Math.exp(-k / 26);
      rawNoise[start + k] +=
        amp * env * (Math.sin((2 * Math.PI * freq * k) / SAMPLE_RATE) * 0.6 + (rand() * 2 - 1) * 0.4);
    }
  }

  let noiseSq = 0;
  for (let i = 0; i < n; i++) noiseSq += rawNoise[i] * rawNoise[i];
  const rawNoiseRms = Math.sqrt(noiseSq / Math.max(1, n)) || 1e-6;
  const scale = targetNoiseRms / rawNoiseRms;

  const mixed = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    mixed[i] = Math.max(-0.995, Math.min(0.995, cleanFloat32[i] + rawNoise[i] * scale));
  }
  return mixed;
}

function pcmBytesToFloat32(pcmBytes) {
  const count = Math.floor(pcmBytes.length / 2);
  const out = new Float32Array(count);
  for (let i = 0; i < count; i++) out[i] = pcmBytes.readInt16LE(i * 2) / 32768;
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

export function generateEnInClinicalAudioSuite() {
  fs.mkdirSync(EN_IN_AUDIO_DIR, { recursive: true });
  fs.mkdirSync(path.dirname(EN_IN_MANIFEST_PATH), { recursive: true });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oosai-enin-wav-'));
  const manifestClips = [];

  try {
    const padLead = new Float32Array(Math.round(0.35 * SAMPLE_RATE));
    const padTrail = new Float32Array(Math.round(0.45 * SAMPLE_RATE));

    for (const clip of EN_IN_CLIPS) {
      const rawClipPath = path.join(tmpDir, `${clip.id}_raw.wav`);
      execFileSync('/usr/bin/say', [
        '-v', clip.voice,
        '-r', String(clip.rate || 155),
        '-o', rawClipPath,
        '--file-format=WAVE',
        '--data-format=LEI16@16000',
        clip.sayText || clip.reference,
      ]);

      const rawPcm = extractWavPcmData(fs.readFileSync(rawClipPath));
      const speechF32 = pcmBytesToFloat32(rawPcm);
      const paddedF32 = new Float32Array(padLead.length + speechF32.length + padTrail.length);
      paddedF32.set(padLead, 0);
      paddedF32.set(speechF32, padLead.length);
      paddedF32.set(padTrail, padLead.length + speechF32.length);

      const noisyF32 = mixDeterministicClinicNoise(paddedF32, hashString(clip.id), NOISE_SNR_DB);
      const wavBuf = buildMono16kWav(float32ToPcmBytes(noisyF32), SAMPLE_RATE);

      const outPath = path.join(EN_IN_AUDIO_DIR, `${clip.id}.wav`);
      fs.writeFileSync(outPath, wavBuf);

      manifestClips.push({
        id: clip.id,
        split: clip.split,
        specialty: clip.specialty,
        voice: clip.voice,
        wavPath: path.relative(ROOT, outPath).split(path.sep).join('/'),
        durationSec: +(noisyF32.length / SAMPLE_RATE).toFixed(2),
        reference: clip.reference,
        clauses: clip.clauses || [],
        expectedBrands: clip.expectedBrands || [],
        isSafety: Boolean(clip.isSafety),
        isLasa: Boolean(clip.isLasa),
        isProse: Boolean(clip.isProse),
        ...(clip.lasaMustPreserve ? { lasaMustPreserve: clip.lasaMustPreserve } : {}),
        ...(clip.lasaForbiddenFlips ? { lasaForbiddenFlips: clip.lasaForbiddenFlips } : {}),
        ...(clip.proseMustNotContain ? { proseMustNotContain: clip.proseMustNotContain } : {}),
        ...(clip.proseMustContain ? { proseMustContain: clip.proseMustContain } : {}),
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
    primaryCount: manifestClips.filter((c) => c.split === 'primary').length,
    heldoutCount: manifestClips.filter((c) => c.split === 'heldout').length,
    clips: manifestClips,
  };

  const tmpManifest = `${EN_IN_MANIFEST_PATH}.tmp`;
  fs.writeFileSync(tmpManifest, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpManifest, EN_IN_MANIFEST_PATH);

  console.log(
    `[en-in-suite] Generated ${manifestClips.length} 16 kHz mono WAV clips ` +
      `(primary=${manifest.primaryCount}, heldout=${manifest.heldoutCount}, ${NOISE_SNR_DB} dB clinic SNR) -> ${path.relative(ROOT, EN_IN_AUDIO_DIR)}`
  );
  return manifest;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  generateEnInClinicalAudioSuite();
}
