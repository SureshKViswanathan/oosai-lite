#!/usr/bin/env node
/**
 * Synthesizes realistic 16kHz 16-bit mono PCM spoken English consultation WAV files
 * using macOS `say` so our E2E suite tests REAL in-browser WASM Whisper STT transcription
 * AND real `getUserMedia()` + `AudioWorkletNode` + offline WASM voice-command spotting
 * (zero mocked transcripts!).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const AUDIO_DIR = path.join(__dirname, 'audio');

export const TEST_SCRIPTS = [
  {
    id: 'patient1_arun_genmed',
    patientVisit: 'OP-2026-001',
    text:
      'Start recording. ' +
      'Vitals: temperature 101.2, pulse 92, blood pressure 130 over 84, SpO2 98, height 172, weight 74, pain score 4. ' +
      'Allergies: Penicillin. ' +
      'Complaints: fever for 3 days, dry cough for 5 days, headache for 2 days. ' +
      'Habits: smoking regular current 5 cigarettes per day, alcohol occasional previous 60 ml per day. ' +
      'General examination: pallor. ' +
      'Investigations: CBC, chest x-ray, lipid profile. ' +
      'Provisional diagnosis: viral fever. ' +
      'Medications: tablet Dolo 650 mg twice daily after food for 5 days, tablet Azithromycin 500 mg once daily after food for 3 days, tablet Pantoprazole 40 mg once daily before food for 5 days. ' +
      'Patient advice: drink plenty of fluids, adequate rest. ' +
      'Referred to doctor: Dr. David Thomas. ' +
      'Remove Azithromycin. Remove lipid profile. Remove headache. Remove alcohol. ' +
      'Follow up after 5 days. Stop recording.',
  },
  {
    id: 'patient2_lakshmi_cardio',
    patientVisit: 'OP-2026-002',
    text:
      'Start recording. ' +
      'Vitals: blood pressure 150 over 94, pulse 84, height 160, weight 68, GRBS 148. ' +
      'Allergies: Sulfa drugs. ' +
      'Complaints: chest pain for 2 days. ' +
      'Past history: hypertension for 5 years. ' +
      'General wellness: exercise walking 30 minutes daily, diet low salt diet, sleep 7 hours. ' +
      'Systemic examination: CVS S1 S2 normal, RS bilateral air entry clear, pupils right 3 mm, pupils left 3 mm. ' +
      'Investigations: ECG, lipid profile, fasting blood sugar. ' +
      'Final diagnosis: essential hypertension. ' +
      'Care plan: medical and preventive. ' +
      'Medications: tablet Amlodipine 5 mg once daily after food for 30 days, tablet Atorvastatin 20 mg at night after food for 30 days. ' +
      'Follow up after 2 weeks. Stop recording.',
  },
  {
    id: 'patient3_priya_obg_undo',
    patientVisit: 'OP-2026-003',
    text:
      'Start recording. ' +
      'Vitals: temperature 103. Restart recording. ' +
      'Vitals: temperature 98.6, pulse 78, blood pressure 116 over 74, SpO2 99. ' +
      'Allergies: Aspirin. ' +
      'Complaints: fatigue for 2 weeks. ' +
      'Women wellness: pregnant, gravida 2, para 1, living 1, abortion 0, cycles regular 28 days, bleeding normal, uterus palpable 20 weeks, fetal heart rate positive 144 bpm, fetal movements positive, previous pregnancy normal delivery. ' +
      'Investigations: CBC, thyroid profile. ' +
      'Provisional diagnosis: iron deficiency anemia. ' +
      'Medications: tablet Folic Acid 5 mg once daily after food for 30 days, tablet Zyxophilin 999 mg once daily for 5 days. ' +
      'Advice: adequate rest. ' +
      'Follow up after 1 month. Stop recording.',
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

function buildMono16kWav(pcmBuffer, sampleRate = 16000) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcmBuffer.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16); // PCM chunk size
  header.writeUInt16LE(1, 20); // PCM format
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28); // byte rate
  header.writeUInt16LE(2, 32); // block align
  header.writeUInt16LE(16, 34); // bits per sample
  header.write('data', 36);
  header.writeUInt32LE(pcmBuffer.length, 40);
  return Buffer.concat([header, pcmBuffer]);
}

function silenceBytes(seconds, sampleRate = 16000) {
  return Buffer.alloc(Math.round(seconds * sampleRate) * 2);
}

/**
 * Generates a realistic live-microphone WAV timeline exercising:
 *   IDLE -> Start -> dictate 180/110 -> Pause -> ignored chatter -> Resume ->
 *   Restart -> dictate 122/78 + pulse 74 -> Stop (auto-fill) -> Restart from STOPPED!
 */
export function generateMicVoiceCommandsWav() {
  fs.mkdirSync(AUDIO_DIR, { recursive: true });
  const outPath = path.join(AUDIO_DIR, 'voice_commands_mic_test.wav');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oosai-mic-wav-'));

  const timeline = [
    { silence: 0.9 },
    { speak: 'Start recording.' },
    { silence: 1.6 },
    { speak: 'Vitals: blood pressure 180 over 110.' },
    { silence: 1.6 },
    { speak: 'Pause recording.' },
    { silence: 1.6 },
    { speak: 'Pulse 150.' },
    { silence: 1.6 },
    { speak: 'Resume recording.' },
    { silence: 1.6 },
    { speak: 'Restart recording.' },
    { silence: 1.6 },
    { speak: 'Vitals: blood pressure 122 over 78, pulse 74. Allergies: Penicillin, Aspirin.' },
    { silence: 1.8 },
    { speak: 'Remove Aspirin.' },
    { silence: 1.6 },
    { speak: 'Stop recording.' },
    { silence: 6.0 },
    { speak: 'Restart recording.' },
    { silence: 2.0 },
  ];

  const pcmParts = [];
  try {
    let idx = 0;
    for (const step of timeline) {
      if (step.silence) {
        pcmParts.push(silenceBytes(step.silence, 16000));
      } else if (step.speak) {
        const clipPath = path.join(tmpDir, `clip_${++idx}.wav`);
        execFileSync('/usr/bin/say', [
          '-v', 'Samantha',
          '-r', '165',
          '-o', clipPath,
          '--file-format=WAVE',
          '--data-format=LEI16@16000',
          step.speak,
        ]);
        pcmParts.push(extractWavPcmData(fs.readFileSync(clipPath)));
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const fullWav = buildMono16kWav(Buffer.concat(pcmParts), 16000);
  fs.writeFileSync(outPath, fullWav);
  const durSec = ((fullWav.length - 44) / 2 / 16000).toFixed(1);
  console.log(`[audio] Generated voice_commands_mic_test.wav (${(fullWav.length / 1024).toFixed(1)} KB, ${durSec}s)`);
  return outPath;
}

export function generateAllTestAudio() {
  fs.mkdirSync(AUDIO_DIR, { recursive: true });
  const generated = [];

  for (const item of TEST_SCRIPTS) {
    const outPath = path.join(AUDIO_DIR, `${item.id}.wav`);
    execFileSync('/usr/bin/say', [
      '-v', 'Samantha',
      '-r', '165',
      '-o', outPath,
      '--file-format=WAVE',
      '--data-format=LEI16@16000',
      item.text,
    ]);
    const sizeKB = (fs.statSync(outPath).size / 1024).toFixed(1);
    generated.push({ ...item, wavPath: outPath, sizeKB });
    console.log(`[audio] Generated ${item.id}.wav (${sizeKB} KB)`);
  }
  return generated;
}

export const DEMO_SCRIPTS = [
  {
    id: 'demo_clinical_note',
    title: 'Script 1 — Generic Clinical Note (Plain Fields)',
    rate: '155',
    timeline: [
      { silence: 1.0 },
      { speak: '52 year old male reports low grade fever and dry cough for three days. Full stop.' },
      { silence: 1.6 },
      { speak: 'Blood pressure is 128 over 80. Comma. Pulse 84 per minute. Comma. Oxygen saturation 98 percent on room air. Full stop.' },
      { silence: 1.6 },
      { speak: 'New paragraph. Advised tablet Paracetamol 650 mg twice daily after food and adequate hydration. Full stop.' },
      { silence: 1.6 },
      { speak: 'Continue regular Metformin 500 mg and Amlodipine 5 mg once daily. Full stop.' },
      { silence: 1.6 },
      { speak: 'Follow up in five days for clinical review. Full stop.' },
      { silence: 1.6 },
      { speak: 'Stop dictation.', rate: '135' },
      { silence: 8.0 },
    ],
  },
  {
    id: 'demo_radiology_cxr',
    title: 'Script 2A — Chest X-Ray Report (Radiology Mock)',
    rate: '155',
    timeline: [
      { silence: 1.0 },
      { speak: 'Bilateral lungs are clear, comma, no focal consolidation or plural effusion. Full stop.' },
      { silence: 1.6 },
      { speak: 'Mild left lower lobe decoy opacity noted. Full stop.' },
      { silence: 1.6 },
      { speak: 'Scratch that.' },
      { silence: 1.6 },
      { speak: 'Bilateral cost of phrenic angles are sharp and clear. Full stop.' },
      { silence: 1.6 },
      { speak: 'New paragraph. Cardiac silhouette is normal with no cardio megaly, and the media spinal contour is normal. Full stop.' },
      { silence: 1.6 },
      { speak: 'No new mo thorax. Full stop.' },
      { silence: 1.6 },
      { speak: 'Stop dictation.', rate: '135' },
      { silence: 8.0 },
    ],
  },
  {
    id: 'demo_radiology_ct',
    title: 'Script 2B — Contrast CT Chest & Upper Abdomen Report (Radiology Mock)',
    rate: '155',
    timeline: [
      { silence: 1.0 },
      { speak: 'Contrast enhanced CT chest shows clear lung fields with no bronchi ectasis or plural effusion. Full stop.' },
      { silence: 1.6 },
      { speak: 'Small right apical calcified decoy nodule seen. Full stop.' },
      { silence: 1.6 },
      { speak: 'Scratch that.' },
      { silence: 1.6 },
      { speak: 'No abnormal lymph adenopathy or retro peritoneal mass is identified. Full stop.' },
      { silence: 1.6 },
      { speak: 'New paragraph. Upper abdomen shows no hydro nephrosis. Comma. No gallstones. Comma. And no suspicious bone meta stasis. Full stop.' },
      { silence: 1.6 },
      { speak: 'Mild thoracic spine degenerative osteo fights noted. Full stop.' },
      { silence: 1.6 },
      { speak: 'Stop dictation.', rate: '135' },
      { silence: 8.0 },
    ],
  },
];

function synthesizeTimelineWav(timeline, outPath, { voice = 'Samantha', rate = '155' } = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oosai-timeline-wav-'));
  const pcmParts = [];
  try {
    let idx = 0;
    for (const step of timeline) {
      if (step.silence) {
        pcmParts.push(silenceBytes(step.silence, 16000));
      } else if (step.speak) {
        const clipPath = path.join(tmpDir, `clip_${++idx}.wav`);
        execFileSync('/usr/bin/say', [
          '-v', voice,
          '-r', String(step.rate || rate),
          '-o', clipPath,
          '--file-format=WAVE',
          '--data-format=LEI16@16000',
          step.speak,
        ]);
        pcmParts.push(extractWavPcmData(fs.readFileSync(clipPath)));
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const fullWav = buildMono16kWav(Buffer.concat(pcmParts), 16000);
  fs.writeFileSync(outPath, fullWav);
  const durSec = ((fullWav.length - 44) / 2 / 16000).toFixed(1);
  return { outPath, sizeKB: (fullWav.length / 1024).toFixed(1), durSec };
}

export function generateDemoAudio() {
  fs.mkdirSync(AUDIO_DIR, { recursive: true });
  const generated = [];
  for (const script of DEMO_SCRIPTS) {
    const outPath = path.join(AUDIO_DIR, `${script.id}.wav`);
    const info = synthesizeTimelineWav(script.timeline, outPath, { rate: script.rate || '155' });
    generated.push({ ...script, wavPath: info.outPath, sizeKB: info.sizeKB, durSec: info.durSec });
    console.log(`[audio] Generated ${script.id}.wav (${info.sizeKB} KB, ${info.durSec}s)`);
  }
  return generated;
}

if (process.argv[1] && process.argv[1].endsWith('generate-test-audio.mjs')) {
  generateAllTestAudio();
  generateMicVoiceCommandsWav();
  generateDemoAudio();
}
