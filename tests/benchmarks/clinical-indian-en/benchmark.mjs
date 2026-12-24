#!/usr/bin/env node
/**
 * OOSAI-Lite v2.0 Deterministic Indian-English Clinical Dictation Benchmark Harness
 *
 * Evaluates across 6 Indian OP clinical specialty reference suites:
 *   1. Pulmonology & ENT (including exact hospital asthma / allergic rhinitis transcript)
 *   2. Cardiology (hypertension, CAD, heart failure OPD prescriptions & exam)
 *   3. Diabetology & Endocrinology (oral hypoglycemics, FDCs, insulins, thyroid)
 *   4. Gastroenterology & General Medicine (PPIs, GI prokinetics, antibiotics)
 *   5. Orthopedics, Neurology & Pediatrics (NSAIDs, calcium/vitamins, pediatric antipyretics)
 *   6. Adversarial Safety Guard Suite (ISMP LASA pairs, unanchored prose, anatomical "colon")
 *
 * Metrics reported (ASCII table or `--json`):
 *   - Raw vs Post-Processed Word Error Rate (WER %) & Relative WER Reduction
 *   - Raw vs Post-Processed Indian Drug Brand Accuracy (%)
 *   - ISMP LASA Silent-Flip Regression Rate (target: 0.0%)
 *   - Ordinary Prose / Anatomical Colon False-Positive Rate (target: 0.0%)
 *   - Per-Utterance Median & P95 Matcher Latency (ms) on full 5,000+ brand formulary
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFormularyMatcher } from '../../../shared/formularyMatcher.js';
import { refineTranscriptLocally } from '../../../shared/terminologyEngine.js';
import { applyActionsToPlainText, parseDictationCommands } from '../../../shared/dictationCommands.js';
import { DEFAULT_TERM_CORRECTIONS } from '../../../shared/termCorrections.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../../..');
const FORMULARY_PATH = path.join(ROOT, 'backend', 'data', 'packs', 'indian-formulary-v2.json');

const BENCHMARK_SUITES = [
  {
    id: 'pulmonology-ent',
    name: 'Pulmonology & ENT (incl. Hospital Asthma Case)',
    specialty: 'pulmonology',
    cases: [
      {
        id: 'hosp-asthma-1',
        rawAsr:
          'Cardiovascular system, S1S2H, normal no murmurs. Respiratory system bilateral air entry equal, scattered wheeze. Start photocaut 200 rotacaps one cap twice daily. Prescribe Asthylene Inhaler 2 puffs SOS. Start flow mist nasal spray two sprays once daily. Continue tablet montec lc one tab HS.',
        reference:
          'Cardiovascular system, S1 S2 heard, normal no murmurs. Respiratory system bilateral air entry equal, scattered wheeze. Start Foracort 200 rotacaps one cap twice daily. Prescribe Asthalin Inhaler 2 puffs SOS. Start Flomist nasal spray two sprays once daily. Continue tablet Montek LC one tab HS.',
        expectedBrands: ['Foracort', 'Asthalin', 'Flomist', 'Montek LC'],
      },
      {
        id: 'pulmo-garbled-anchors',
        rawAsr:
          'Diagnosis elegic rhinitis. Start for a court 200 rhota caps twice daily and advise prince mouthorily. Start as clean and halo 2 puffs as so as.',
        reference:
          'Diagnosis allergic rhinitis. Start Foracort 200 Rotacaps twice daily and advise rinse mouth thoroughly. Start Asthalin Inhaler 2 puffs SOS.',
        expectedBrands: ['Foracort', 'Asthalin'],
      },
      {
        id: 'pulmo-ent-spray-investigations',
        rawAsr:
          "Advise flow mist nasal's prey 2 sprays OD. Start tablet montic in 1 tab HS. Advise just extra be a view, absolute use in our full count, and toutal s i g e.",
        reference:
          'Advise Flomist nasal spray 2 sprays OD. Start tablet Montek LC 1 tab HS. Advise chest X-ray PA view, absolute eosinophil count, and total serum IgE.',
        expectedBrands: ['Flomist', 'Montek LC'],
      },
      {
        id: 'pulmo-copd-brands',
        rawAsr: 'Continue Budicort 200 rotacaps BD and Duolyn respules nebulization SOS. Start Syp Ascoryl 10 ml TDS.',
        reference: 'Continue Budecort 200 rotacaps BD and Duolin respules nebulization SOS. Start Syp Ascoril 10 ml TDS.',
        expectedBrands: ['Budecort', 'Duolin', 'Ascoril'],
      },
    ],
  },
  {
    id: 'cardiology',
    name: 'Cardiology OPD',
    specialty: 'cardiology',
    cases: [
      {
        id: 'cardio-htn',
        rawAsr: 'Guard you vascular exam as one has 200 normal. Start Tab Telmaa 40 once daily and Tab Cilakar 10 BD.',
        reference: 'Cardiovascular exam S1 S2 normal. Start Tab Telma 40 once daily and Tab Cilacar 10 BD.',
        expectedBrands: ['Telma 40', 'Cilacar 10'],
      },
      {
        id: 'cardio-cad',
        rawAsr: 'Continue Tab Ekosprin 75 OD, Tab Atorvaa 20 HS, and Tab Concore 5 OD. Advise echo cardiogram.',
        reference: 'Continue Tab Ecosprin 75 OD, Tab Atorva 20 HS, and Tab Concor 5 OD. Advise echocardiogram.',
        expectedBrands: ['Ecosprin 75', 'Atorva 20', 'Concor'],
      },
      {
        id: 'cardio-dyslipidemia',
        rawAsr: 'Prescribe Tab Rozavell 10 at bedtime and continue Tab Telmaa AM OD. Advise electro cardiogram.',
        reference: 'Prescribe Tab Rozavel 10 at bedtime and continue Tab Telma AM OD. Advise electrocardiogram.',
        expectedBrands: ['Rozavel 10', 'Telma AM'],
      },
    ],
  },
  {
    id: 'diabetology',
    name: 'Diabetology & Endocrinology OPD',
    specialty: 'diabetology',
    cases: [
      {
        id: 'dm-oral',
        rawAsr: 'Review with hb a 1 c. Start Tab Glycomat GP1 before breakfast and Tab Forxigaa 10 OD.',
        reference: 'Review with HbA1c. Start Tab Glycomet GP1 before breakfast and Tab Forxiga 10 OD.',
        expectedBrands: ['Glycomet GP1', 'Forxiga 10'],
      },
      {
        id: 'dm-fdc-insulin',
        rawAsr: 'Continue Tab Janumett 50/500 BD and Inj Lantuss 16 units HS.',
        reference: 'Continue Tab Janumet 50/500 BD and Inj Lantus 16 units HS.',
        expectedBrands: ['Janumet', 'Lantus'],
      },
      {
        id: 'dm-mixtard-thyroid',
        rawAsr: 'Start Inj Mixtarde 30 before breakfast and continue Tab Thyronorme 50 mcg empty stomach.',
        reference: 'Start Inj Mixtard 30 before breakfast and continue Tab Thyronorm 50 mcg empty stomach.',
        expectedBrands: ['Mixtard 30', 'Thyronorm'],
      },
    ],
  },
  {
    id: 'gastro-genmed',
    name: 'Gastroenterology & General Medicine',
    specialty: 'gastroenterology',
    cases: [
      {
        id: 'gi-ppi',
        rawAsr: 'Start Cap Pan dee before breakfast and Tab Razo 20 OD. Advise ultra sonography abdomen.',
        reference: 'Start Cap Pan-D before breakfast and Tab Razo 20 OD. Advise ultrasonography abdomen.',
        expectedBrands: ['Pan-D', 'Razo 20'],
      },
      {
        id: 'genmed-abx',
        rawAsr: 'Prescribe Tab Augmenton 625 BD for 5 days and Tab Dolo 650 SOS for fever.',
        reference: 'Prescribe Tab Augmentin 625 BD for 5 days and Tab Dolo 650 SOS for fever.',
        expectedBrands: ['Augmentin 625', 'Dolo 650'],
      },
      {
        id: 'genmed-azee-ciplox',
        rawAsr: 'Start Tab Azithrol 500 OD for 3 days or Tab Ciploks 500 BD.',
        reference: 'Start Tab Azithral 500 OD for 3 days or Tab Ciplox 500 BD.',
        expectedBrands: ['Azithral 500', 'Ciplox 500'],
      },
    ],
  },
  {
    id: 'ortho-neuro-peds',
    name: 'Orthopedics, Neurology & Pediatrics',
    specialty: 'orthopedics',
    cases: [
      {
        id: 'ortho-pain-cal',
        rawAsr: 'Start Tab Zerodole SP BD after food and Tab Shelcall 500 OD after lunch.',
        reference: 'Start Tab Zerodol-SP BD after food and Tab Shelcal 500 OD after lunch.',
        expectedBrands: ['Zerodol-SP', 'Shelcal 500'],
      },
      {
        id: 'neuro-vit',
        rawAsr: 'Continue Tab Neurobione Forte OD and Cap Becosuls OD for 1 month.',
        reference: 'Continue Tab Neurobion Forte OD and Cap Becosules OD for 1 month.',
        expectedBrands: ['Neurobion Forte', 'Becosules'],
      },
      {
        id: 'peds-fever-abx',
        rawAsr: 'Start Syp Calpoll 5 ml SOS and Inj Monosef 1g IV BD.',
        reference: 'Start Syp Calpol 5 ml SOS and Inj Monocef 1g IV BD.',
        expectedBrands: ['Calpol', 'Monocef'],
      },
    ],
  },
  {
    id: 'safety-lasa-prose',
    name: 'Adversarial Safety Guard (ISMP LASA + Prose + Anatomical Colon)',
    specialty: null,
    isSafetySuite: true,
    cases: [
      {
        id: 'lasa-prednisolone',
        rawAsr: 'Start Tab Prednisolon 10 mg OD.',
        reference: 'Start Tab Prednisolon 10 mg OD.',
        mustNotChange: true,
        isLasaCase: true,
      },
      {
        id: 'lasa-metformin',
        rawAsr: 'Start Tab Metformine 500 mg BD.',
        reference: 'Start Tab Metformine 500 mg BD.',
        mustNotChange: true,
        isLasaCase: true,
      },
      {
        id: 'lasa-celebrex',
        rawAsr: 'Prescribe Cap Celebreks 200 mg OD.',
        reference: 'Prescribe Cap Celebreks 200 mg OD.',
        mustNotChange: true,
        isLasaCase: true,
      },
      {
        id: 'lasa-hydroxyzine',
        rawAsr: 'Start Tab Hydroxyzyn 25 mg HS.',
        reference: 'Start Tab Hydroxyzyn 25 mg HS.',
        mustNotChange: true,
        isLasaCase: true,
      },
      {
        id: 'lasa-dobutamine',
        rawAsr: 'Start Inj Dobutamin 250 mg IV.',
        reference: 'Start Inj Dobutamin 250 mg IV.',
        mustNotChange: true,
        isLasaCase: true,
      },
      {
        id: 'prose-unanchored',
        rawAsr: 'The flow mist over the hill cleared. He attended for a court hearing. Keep the room as clean as possible.',
        reference: 'The flow mist over the hill cleared. He attended for a court hearing. Keep the room as clean as possible.',
        mustNotChange: true,
        isProseCase: true,
      },
      {
        id: 'anatomical-colon',
        rawAsr: 'Mass noted in the ascending colon with suspected colon cancer requiring colon biopsy.',
        reference: 'Mass noted in the ascending colon with suspected colon cancer requiring colon biopsy.',
        mustNotChange: true,
        isProseCase: true,
        runDictationCommands: true,
      },
    ],
  },
];

function tokenizeForWer(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[^a-z0-9/]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

function wordEditDistance(refWords, hypWords) {
  const m = refWords.length;
  const n = hypWords.length;
  const prev = new Int32Array(n + 1);
  const curr = new Int32Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = refWords[i - 1] === hypWords[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    prev.set(curr);
  }
  return prev[n];
}

function containsBrand(text, brand) {
  const normText = String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ');
  const normBrand = String(brand || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  return (` ${normText} `).includes(` ${normBrand} `);
}

export function runClinicalIndianBenchmark() {
  const pack = JSON.parse(fs.readFileSync(FORMULARY_PATH, 'utf8'));
  const matcher = createFormularyMatcher(pack.entries);

  // Warmup JIT
  matcher.matchText(BENCHMARK_SUITES[0].cases[0].rawAsr);

  const suiteReports = [];
  let totalRefWords = 0;
  let totalRawEdits = 0;
  let totalPostEdits = 0;
  let totalExpectedBrands = 0;
  let totalRawBrandHits = 0;
  let totalPostBrandHits = 0;
  let lasaTotal = 0;
  let lasaRegressions = 0;
  let proseTotal = 0;
  let proseFalsePositives = 0;
  const allLatencies = [];

  for (const suite of BENCHMARK_SUITES) {
    let sRefWords = 0;
    let sRawEdits = 0;
    let sPostEdits = 0;
    let sBrands = 0;
    let sRawBrands = 0;
    let sPostBrands = 0;
    const sLatencies = [];
    const caseDetails = [];

    for (const tc of suite.cases) {
      const t0 = performance.now();
      let postText;
      let formularyRes;
      if (tc.runDictationCommands) {
        const cmdRes = parseDictationCommands(tc.rawAsr, { termCorrections: DEFAULT_TERM_CORRECTIONS });
        const cmdText = applyActionsToPlainText('', cmdRes.actions, []).text;
        formularyRes = matcher.matchText(cmdText, { specialty: suite.specialty });
        postText = formularyRes.text;
      } else {
        const engRes = refineTranscriptLocally(tc.rawAsr, {
          formularyMatcher: matcher,
          specialty: suite.specialty,
        });
        postText = engRes.text;
        formularyRes = { elapsedMs: engRes.latencyMs, suggestions: engRes.formularySuggestions };
      }
      const elapsedMs = +(performance.now() - t0).toFixed(2);
      sLatencies.push(elapsedMs);
      allLatencies.push(elapsedMs);

      const refToks = tokenizeForWer(tc.reference);
      const rawToks = tokenizeForWer(tc.rawAsr);
      const postToks = tokenizeForWer(postText);
      const rawEd = wordEditDistance(refToks, rawToks);
      const postEd = wordEditDistance(refToks, postToks);

      sRefWords += refToks.length;
      sRawEdits += rawEd;
      sPostEdits += postEd;

      if (!suite.isSafetySuite) {
        totalRefWords += refToks.length;
        totalRawEdits += rawEd;
        totalPostEdits += postEd;
      }

      if (Array.isArray(tc.expectedBrands)) {
        for (const b of tc.expectedBrands) {
          sBrands++;
          totalExpectedBrands++;
          if (containsBrand(tc.rawAsr, b)) {
            sRawBrands++;
            totalRawBrandHits++;
          }
          if (containsBrand(postText, b)) {
            sPostBrands++;
            totalPostBrandHits++;
          }
        }
      }

      if (tc.isLasaCase) {
        lasaTotal++;
        if (postText !== tc.rawAsr) lasaRegressions++;
      }
      if (tc.isProseCase) {
        proseTotal++;
        if (postText !== tc.rawAsr) proseFalsePositives++;
      }

      caseDetails.push({
        id: tc.id,
        rawWerPct: +((rawEd / Math.max(1, refToks.length)) * 100).toFixed(1),
        postWerPct: +((postEd / Math.max(1, refToks.length)) * 100).toFixed(1),
        elapsedMs,
        postText,
      });
    }

    const rawWerPct = +((sRawEdits / Math.max(1, sRefWords)) * 100).toFixed(1);
    const postWerPct = +((sPostEdits / Math.max(1, sRefWords)) * 100).toFixed(1);
    const rawBrandAccPct = sBrands > 0 ? +((sRawBrands / sBrands) * 100).toFixed(1) : null;
    const postBrandAccPct = sBrands > 0 ? +((sPostBrands / sBrands) * 100).toFixed(1) : null;
    const meanMs = +(sLatencies.reduce((a, b) => a + b, 0) / Math.max(1, sLatencies.length)).toFixed(2);

    suiteReports.push({
      id: suite.id,
      name: suite.name,
      cases: suite.cases.length,
      rawWerPct,
      postWerPct,
      rawBrandAccPct,
      postBrandAccPct,
      meanLatencyMs: meanMs,
      details: caseDetails,
    });
  }

  allLatencies.sort((a, b) => a - b);
  const medianMs = allLatencies[Math.floor(allLatencies.length / 2)] || 0;
  const p95Ms = allLatencies[Math.floor(allLatencies.length * 0.95)] || 0;
  const overallRawWerPct = +((totalRawEdits / Math.max(1, totalRefWords)) * 100).toFixed(1);
  const overallPostWerPct = +((totalPostEdits / Math.max(1, totalRefWords)) * 100).toFixed(1);
  const werReductionPct =
    overallRawWerPct > 0 ? +(((overallRawWerPct - overallPostWerPct) / overallRawWerPct) * 100).toFixed(1) : 0;
  const overallRawBrandAccPct = +((totalRawBrandHits / Math.max(1, totalExpectedBrands)) * 100).toFixed(1);
  const overallPostBrandAccPct = +((totalPostBrandHits / Math.max(1, totalExpectedBrands)) * 100).toFixed(1);
  const lasaRegressionPct = +((lasaRegressions / Math.max(1, lasaTotal)) * 100).toFixed(1);
  const proseFalsePositivePct = +((proseFalsePositives / Math.max(1, proseTotal)) * 100).toFixed(1);

  return {
    formularyBrands: matcher.size,
    suites: suiteReports,
    summary: {
      overallRawWerPct,
      overallPostWerPct,
      werReductionPct,
      overallRawBrandAccPct,
      overallPostBrandAccPct,
      totalExpectedBrands,
      totalPostBrandHits,
      lasaCases: lasaTotal,
      lasaRegressions,
      lasaRegressionPct,
      proseCases: proseTotal,
      proseFalsePositives,
      proseFalsePositivePct,
      medianLatencyMs: medianMs,
      p95LatencyMs: p95Ms,
    },
  };
}

function pad(str, len) {
  const s = String(str);
  return s.length >= len ? s.slice(0, len) : s + ' '.repeat(len - s.length);
}

function printTable(report) {
  console.log(`\nOOSAI-Lite v2.0 Indian-English Clinical Accuracy Benchmark (${report.formularyBrands} Offline Brands)`);
  console.log('='.repeat(104));
  console.log(
    `${pad('Clinical Specialty Suite', 48)} | ${pad('Raw WER', 8)} | ${pad('v2 WER', 8)} | ${pad('Brand Acc', 15)} | ${pad('Latency', 8)}`
  );
  console.log('-'.repeat(104));
  for (const s of report.suites) {
    const brandCol =
      s.postBrandAccPct === null ? 'N/A (Safety)' : `${s.rawBrandAccPct}% -> ${s.postBrandAccPct}%`;
    console.log(
      `${pad(s.name, 48)} | ${pad(`${s.rawWerPct}%`, 8)} | ${pad(`${s.postWerPct}%`, 8)} | ${pad(brandCol, 15)} | ${pad(`${s.meanLatencyMs}ms`, 8)}`
    );
  }
  console.log('='.repeat(104));
  const sum = report.summary;
  console.log(
    `OVERALL WER:            ${sum.overallRawWerPct}% -> ${sum.overallPostWerPct}% (Relative Reduction: ${sum.werReductionPct}%)`
  );
  console.log(
    `INDIAN DRUG ACCURACY:   ${sum.overallRawBrandAccPct}% -> ${sum.overallPostBrandAccPct}% (${sum.totalPostBrandHits}/${sum.totalExpectedBrands} brands exact)`
  );
  console.log(
    `ISMP LASA REGRESSIONS:  ${sum.lasaRegressions}/${sum.lasaCases} (${sum.lasaRegressionPct}% — target 0.0%)`
  );
  console.log(
    `PROSE/COLON FALSE POS:  ${sum.proseFalsePositives}/${sum.proseCases} (${sum.proseFalsePositivePct}% — target 0.0%)`
  );
  console.log(
    `UTTERANCE LATENCY:      median=${sum.medianLatencyMs} ms, p95=${sum.p95LatencyMs} ms (target < 5.0 ms)\n`
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const report = runClinicalIndianBenchmark();
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printTable(report);
  }
  if (report.summary.lasaRegressions > 0 || report.summary.proseFalsePositives > 0) {
    process.exit(1);
  }
}
