#!/usr/bin/env node
/**
 * Int8 SapBERT Clinical Catalog Vector Builder
 * - Reads curated packs from backend/data/packs/*.json (or falls back gracefully to
 *   backend/src/terminologySeedData.js) + OneHealth / starter clinical master catalogs
 *   from backend/src/seedData.js.
 * - Uses @huggingface/transformers locally (allowRemoteModels = false) with SapBERT
 *   [CLS]-token pooling + L2 normalization and quantizeFloat32ToInt8() to produce:
 *     - backend/data/models/catalog-vectors/v1/vectors.bin  (packed Int8Array[count * 768])
 *     - backend/data/models/catalog-vectors/v1/index.json   ({ schemaVersion, dim, count, scales, items })
 * - Updates backend/data/models/manifest.json atomically for 'catalog-vectors/v1'.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { AutoTokenizer, AutoModel, env } from '@huggingface/transformers';
import { quantizeFloat32ToInt8 } from '../shared/semanticTermLinker.js';
import { SEED_SPECIALTY_PACKS } from '../backend/src/terminologySeedData.js';
import {
  SEED_PRESCRIPTIONS,
  SEED_INVESTIGATIONS,
  SEED_DIAGNOSES,
  SEED_COMPLAINTS,
  SEED_ALLERGIES,
} from '../backend/src/seedData.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const DEFAULT_MODELS_DIR = path.join(ROOT, 'backend', 'data', 'models');
const DEFAULT_PACKS_DIR = path.join(ROOT, 'backend', 'data', 'packs');
const DEFAULT_OUT_DIR = path.join(DEFAULT_MODELS_DIR, 'catalog-vectors', 'v1');
const SAPBERT_MODEL_ID = 'MaunikG/SapBERT-from-PubMedBERT-fulltext-ONNX';

const DRUG_SUFFIX_RE =
  /(?:mycin|cillin|prazole|statin|sartan|dipine|olol|formin|glimepiride|gliptin|gliflozin|floxacin|vir|mab|pam|lam|zepam|caine|fenac|coxib|tidine|setron|lukast|tadine|rizine|conazole|phylline|terol|sonide|solone|sone|parin|xaban|grel|platin|rubicin|nitrate|thiazide|fibrate|cycline|navir)$/i;
const TEST_KEYWORD_RE =
  /\b(?:scan|mri|ct|x-?ray|ultrasound|usg|echo|echocardiogram|echocardiography|ecg|ekg|electrocardiogram|angiography|endoscopy|colonoscopy|biopsy|profile|panel|test|assay|culture|serum|troponin|cardiotocography|mammography|dexa|eeg|emg|spirometry|audiometry|urinalysis|hba1c|cbc|cbp|fbs|ppbs|rbs|lft|rft|kft|tft|tsh|crp|esr|tmt|ogtt|ctpa)\b/i;
const ANATOMY_KEYWORD_RE =
  /\b(?:lung|lungs|lobe|lobes|costophrenic|mediastinal|mediastinum|perihilar|paratracheal|subcarinal|hilum|pleura|pleural\s+space|pericardium|diaphragm|vertebra|vertebral|spine|cervical|thoracic|lumbar|sacral|aorta|trachea|bronchus|ventricle|atrium|valve|hip|knee|shoulder|ankle|wrist|elbow|acetabulum|meniscus|ileum|ilium|liver|spleen|kidney|kidneys|gallbladder|pancreas|prostate|breast|brain|uterus|ovary|ovaries|cervix|coronary\s+artery)\b/i;
const PROCEDURE_SUFFIX_RE = /(?:ectomy|plasty|otomy|ostomy|stomy)$/i;
const TEST_SUFFIX_RE = /(?:scopy|graphy|metry)$/i;

function inferEntityType(term, packKey = '') {
  const lower = String(term || '').trim().toLowerCase();
  if (TEST_KEYWORD_RE.test(lower) || TEST_SUFFIX_RE.test(lower)) return 'TEST';
  if (ANATOMY_KEYWORD_RE.test(lower)) return 'ANATOMY';
  if (DRUG_SUFFIX_RE.test(lower) || PROCEDURE_SUFFIX_RE.test(lower) || packKey === 'indian-pharma') {
    return 'TREATMENT';
  }
  return 'PROBLEM';
}

function loadPacksFromDiskOrSeed(packsDir) {
  const loadedPacks = [];
  if (fs.existsSync(packsDir)) {
    const files = fs
      .readdirSync(packsDir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('.json'))
      .map((e) => e.name)
      .sort();

    for (const file of files) {
      try {
        const parsed = JSON.parse(fs.readFileSync(path.join(packsDir, file), 'utf8'));
        if (Array.isArray(parsed)) {
          loadedPacks.push(...parsed);
        } else if (parsed && typeof parsed === 'object') {
          if (Array.isArray(parsed.packs)) {
            loadedPacks.push(...parsed.packs);
          } else {
            if (!parsed.packKey && !parsed.pack_key) {
              parsed.packKey = file.replace(/\.json$/i, '');
            }
            loadedPacks.push(parsed);
          }
        }
      } catch (err) {
        console.warn(`[warn] Skipping unreadable pack ${file}: ${err.message}`);
      }
    }
  }

  if (loadedPacks.length > 0) {
    return { source: 'packs-dir', packs: loadedPacks };
  }
  return { source: 'seed-fallback', packs: SEED_SPECIALTY_PACKS };
}

/**
 * Collects and deduplicates clinical concepts from OneHealth starter catalogs
 * and specialty packs into uniform concept records ready for SapBERT embedding.
 */
export function collectCatalogConcepts({ packsDir = DEFAULT_PACKS_DIR, maxTerms = 0 } = {}) {
  const seen = new Set();
  const concepts = [];

  const addConcept = ({ text, preferredName, type, code, system, packKey }) => {
    const cleanText = String(text || '').replace(/\s+/g, ' ').trim();
    if (!cleanText || cleanText.length < 2) return;
    const cleanPref = String(preferredName || cleanText).replace(/\s+/g, ' ').trim();
    const normType = String(type || 'PROBLEM').toUpperCase();
    const cleanCode = String(code || '').trim();
    const cleanSystem = String(system || 'OOSAI-Catalog').trim();
    if (!cleanCode) return;

    const dedupeKey = `${cleanText.toLowerCase()}|${normType}|${cleanCode}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);

    concepts.push({
      text: cleanText,
      preferredName: cleanPref,
      type: normType,
      code: cleanCode,
      system: cleanSystem,
      packKey: String(packKey || 'starter'),
    });
  };

  // 1. OneHealth Starter Master Catalogs
  for (const item of SEED_DIAGNOSES) {
    addConcept({
      text: item.name,
      preferredName: item.name,
      type: 'PROBLEM',
      code: item.code || `OH-DX-${item.id}`,
      system: 'ICD-10',
      packKey: 'onehealth-diagnoses',
    });
    for (const alias of item.aliases || []) {
      if (String(alias).trim().length < 3) continue;
      addConcept({
        text: alias,
        preferredName: item.name,
        type: 'PROBLEM',
        code: item.code || `OH-DX-${item.id}`,
        system: 'ICD-10',
        packKey: 'onehealth-diagnoses',
      });
    }
  }

  for (const item of SEED_PRESCRIPTIONS) {
    addConcept({
      text: item.name,
      preferredName: item.name,
      type: 'TREATMENT',
      code: item.code || `OH-RX-${item.id}`,
      system: 'OneHealth-Rx',
      packKey: 'onehealth-prescriptions',
    });
    for (const alias of item.aliases || []) {
      addConcept({
        text: alias,
        preferredName: item.name,
        type: 'TREATMENT',
        code: item.code || `OH-RX-${item.id}`,
        system: 'OneHealth-Rx',
        packKey: 'onehealth-prescriptions',
      });
    }
  }

  for (const item of SEED_INVESTIGATIONS) {
    addConcept({
      text: item.name,
      preferredName: item.name,
      type: 'TEST',
      code: item.code || `OH-INV-${item.id}`,
      system: 'OneHealth-Lab',
      packKey: 'onehealth-investigations',
    });
    for (const alias of item.aliases || []) {
      if (String(alias).trim().length < 3) continue;
      addConcept({
        text: alias,
        preferredName: item.name,
        type: 'TEST',
        code: item.code || `OH-INV-${item.id}`,
        system: 'OneHealth-Lab',
        packKey: 'onehealth-investigations',
      });
    }
  }

  for (const item of SEED_COMPLAINTS) {
    addConcept({
      text: item.name,
      preferredName: item.name,
      type: 'PROBLEM',
      code: `OH-CMP-${item.id}`,
      system: 'OneHealth-Complaint',
      packKey: 'onehealth-complaints',
    });
  }

  for (const item of SEED_ALLERGIES) {
    const isDrug = /\b(?:penicillin|sulfa|aspirin|nsaid|amoxicillin)\b/i.test(item.name);
    addConcept({
      text: item.name,
      preferredName: item.name,
      type: isDrug ? 'TREATMENT' : 'PROBLEM',
      code: `OH-ALG-${item.id}`,
      system: 'OneHealth-Allergy',
      packKey: 'onehealth-allergies',
    });
  }

  // 2. Specialty Packs (backend/data/packs/*.json or seedData fallback)
  const { source, packs } = loadPacksFromDiskOrSeed(packsDir);
  let packIdx = 0;
  for (const pack of packs) {
    if (!pack || pack.enabled === false || pack.enabled === 0) continue;
    const pk = String(pack.packKey || pack.pack_key || `pack-${packIdx}`);
    packIdx++;
    let seq = 1;

    for (const ct of pack.canonicalTerms || []) {
      const term = typeof ct === 'string' ? ct : ct?.term || ct?.to;
      if (!term) continue;
      const type = ct?.type || inferEntityType(term, pk);
      const code = ct?.code || `OOSAI-${pk.toUpperCase()}-${seq++}`;
      const system = ct?.codeSystem || ct?.system || `OOSAI-${pk}`;
      addConcept({ text: term, preferredName: term, type, code, system, packKey: pk });
    }

    for (const pt of pack.promptTerms || pack.prompt_terms || []) {
      const type = inferEntityType(pt, pk);
      const code = `OOSAI-${pk.toUpperCase()}-${seq++}`;
      addConcept({ text: pt, preferredName: pt, type, code, system: `OOSAI-${pk}`, packKey: pk });
    }

    for (const er of pack.exactRules || []) {
      const target = er?.to ?? er?.to_phrase;
      if (!target) continue;
      const type = er?.type || inferEntityType(target, pk);
      const code = er?.code || `OOSAI-${pk.toUpperCase()}-${seq++}`;
      const system = er?.codeSystem || er?.system || `OOSAI-${pk}`;
      addConcept({ text: target, preferredName: target, type, code, system, packKey: pk });
    }

    for (const rule of pack.rules || []) {
      if (!rule || rule.status === 'disabled') continue;
      const target = rule.to ?? rule.to_phrase ?? rule.term ?? rule.from ?? rule.from_phrase;
      if (!target) continue;
      const type = rule.type || inferEntityType(target, pk);
      const code = rule.code || `OOSAI-${pk.toUpperCase()}-${seq++}`;
      const system = rule.codeSystem || rule.system || `OOSAI-${pk}`;
      addConcept({ text: target, preferredName: target, type, code, system, packKey: pk });
    }
  }

  const finalConcepts = maxTerms > 0 ? concepts.slice(0, maxTerms) : concepts;
  return {
    packsSource: source,
    packCount: packs.length,
    concepts: finalConcepts,
  };
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function writeAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, data);
  fs.renameSync(tmpPath, filePath);
}

function updateManifestForCatalogVectors(modelsDir, indexBuf, vectorsBuf) {
  const manifestPath = path.join(modelsDir, 'manifest.json');
  let manifest = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    models: {},
  };

  if (fs.existsSync(manifestPath)) {
    try {
      const existing = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (existing && typeof existing === 'object' && existing.models && typeof existing.models === 'object') {
        manifest = existing;
      }
    } catch {
      // Rebuild fresh manifest structure if corrupted
    }
  }

  manifest.schemaVersion = 1;
  manifest.generatedAt = new Date().toISOString();
  manifest.models['catalog-vectors/v1'] = {
    license: 'Internal',
    files: {
      'index.json': {
        bytes: indexBuf.byteLength,
        sha256: sha256Buffer(indexBuf),
      },
      'vectors.bin': {
        bytes: vectorsBuf.byteLength,
        sha256: sha256Buffer(vectorsBuf),
      },
    },
  };

  writeAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return manifestPath;
}

function parseCliArgs(argv) {
  const opts = {
    modelsDir: DEFAULT_MODELS_DIR,
    packsDir: DEFAULT_PACKS_DIR,
    outDir: DEFAULT_OUT_DIR,
    batchSize: 32,
    maxTerms: 0,
    dryRun: false,
    updateManifest: true,
  };

  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === '--dry-run') {
      opts.dryRun = true;
    } else if (tok === '--no-manifest') {
      opts.updateManifest = false;
    } else if (tok === '--models-dir' && argv[i + 1]) {
      opts.modelsDir = path.resolve(argv[++i]);
      opts.outDir = path.join(opts.modelsDir, 'catalog-vectors', 'v1');
    } else if (tok.startsWith('--models-dir=')) {
      opts.modelsDir = path.resolve(tok.slice('--models-dir='.length));
      opts.outDir = path.join(opts.modelsDir, 'catalog-vectors', 'v1');
    } else if (tok === '--packs-dir' && argv[i + 1]) {
      opts.packsDir = path.resolve(argv[++i]);
    } else if (tok.startsWith('--packs-dir=')) {
      opts.packsDir = path.resolve(tok.slice('--packs-dir='.length));
    } else if (tok === '--out-dir' && argv[i + 1]) {
      opts.outDir = path.resolve(argv[++i]);
    } else if (tok.startsWith('--out-dir=')) {
      opts.outDir = path.resolve(tok.slice('--out-dir='.length));
    } else if (tok === '--batch-size' && argv[i + 1]) {
      opts.batchSize = Math.max(1, Math.min(128, Number(argv[++i]) || 32));
    } else if (tok.startsWith('--batch-size=')) {
      opts.batchSize = Math.max(1, Math.min(128, Number(tok.slice('--batch-size='.length)) || 32));
    } else if (tok === '--max-terms' && argv[i + 1]) {
      opts.maxTerms = Math.max(0, Number(argv[++i]) || 0);
    } else if (tok.startsWith('--max-terms=')) {
      opts.maxTerms = Math.max(0, Number(tok.slice('--max-terms='.length)) || 0);
    }
  }
  return opts;
}

export async function buildCatalogVectors(opts = {}) {
  const modelsDir = opts.modelsDir || DEFAULT_MODELS_DIR;
  const packsDir = opts.packsDir || DEFAULT_PACKS_DIR;
  const outDir = opts.outDir || path.join(modelsDir, 'catalog-vectors', 'v1');
  const batchSize = Math.max(1, Math.min(128, Number(opts.batchSize || 32)));
  const maxTerms = Math.max(0, Number(opts.maxTerms || 0));

  const { packsSource, packCount, concepts } = collectCatalogConcepts({ packsDir, maxTerms });
  const countsByType = {};
  for (const c of concepts) {
    countsByType[c.type] = (countsByType[c.type] || 0) + 1;
  }

  console.log(
    `[catalog-vectors] Collected ${concepts.length} unique concepts from ${packCount} packs (${packsSource}) + OneHealth seed catalogs.`
  );
  console.log(`[catalog-vectors] Breakdown by type: ${JSON.stringify(countsByType)}`);

  if (opts.dryRun) {
    return {
      dryRun: true,
      count: concepts.length,
      packsSource,
      countsByType,
    };
  }

  const sapbertDir = path.join(modelsDir, ...SAPBERT_MODEL_ID.split('/'));
  if (!fs.existsSync(path.join(sapbertDir, 'onnx', 'model_quantized.onnx'))) {
    throw new Error(
      `Local SapBERT ONNX model not found at ${sapbertDir}. Provision with --with-sapbert first.`
    );
  }

  env.allowRemoteModels = false;
  env.allowLocalModels = true;
  env.localModelPath = modelsDir.endsWith(path.sep) ? modelsDir : `${modelsDir}${path.sep}`;

  const t0 = Date.now();
  const tokenizer = await AutoTokenizer.from_pretrained(SAPBERT_MODEL_ID, { local_files_only: true });
  const model = await AutoModel.from_pretrained(SAPBERT_MODEL_ID, {
    dtype: 'q8',
    local_files_only: true,
  });

  let dim = 768;
  let packedInt8 = null;
  const scales = new Array(concepts.length);
  const items = new Array(concepts.length);

  for (let start = 0; start < concepts.length; start += batchSize) {
    const end = Math.min(concepts.length, start + batchSize);
    const batchTexts = concepts.slice(start, end).map((c) => c.text);
    const inputs = tokenizer(batchTexts, { padding: true, truncation: true, max_length: 64 });
    const outputs = await model(inputs);
    const lastHiddenState = outputs.last_hidden_state;
    // Strictly [CLS] token pooling (index 0) + L2 normalization
    const clsTensor = lastHiddenState.slice(null, 0).normalize(2, -1);

    dim = Number(clsTensor.dims?.[clsTensor.dims.length - 1] || 768);
    if (!packedInt8) {
      packedInt8 = new Int8Array(concepts.length * dim);
    }

    const data = clsTensor.data;
    for (let i = 0; i < batchTexts.length; i++) {
      const idx = start + i;
      const vec = data.subarray(i * dim, (i + 1) * dim);
      const { int8, scale } = quantizeFloat32ToInt8(vec);
      packedInt8.set(int8, idx * dim);
      scales[idx] = +scale.toPrecision(7);
      const c = concepts[idx];
      items[idx] = {
        code: c.code,
        system: c.system,
        preferredName: c.preferredName,
        term: c.text,
        type: c.type,
        packKey: c.packKey,
      };
    }

    try {
      clsTensor?.dispose?.();
      lastHiddenState?.dispose?.();
    } catch {}
  }

  await model?.dispose?.();

  const vectorsBuf = Buffer.from(packedInt8.buffer, packedInt8.byteOffset, packedInt8.byteLength);
  const indexObj = {
    schemaVersion: 1,
    modelId: SAPBERT_MODEL_ID,
    pooling: 'cls',
    quantization: 'int8',
    dim,
    count: concepts.length,
    generatedAt: new Date().toISOString(),
    scales,
    items,
  };
  const indexBuf = Buffer.from(`${JSON.stringify(indexObj)}\n`, 'utf8');

  const vectorsPath = path.join(outDir, 'vectors.bin');
  const indexPath = path.join(outDir, 'index.json');
  writeAtomic(vectorsPath, vectorsBuf);
  writeAtomic(indexPath, indexBuf);

  let manifestPath = null;
  if (opts.updateManifest !== false) {
    manifestPath = updateManifestForCatalogVectors(modelsDir, indexBuf, vectorsBuf);
  }

  const elapsedMs = Date.now() - t0;
  console.log(
    `[catalog-vectors] Wrote ${concepts.length} Int8 vectors (${(vectorsBuf.byteLength / 1024).toFixed(1)} KB vectors.bin, ${(indexBuf.byteLength / 1024).toFixed(1)} KB index.json) in ${elapsedMs} ms.`
  );
  if (manifestPath) {
    console.log(`[catalog-vectors] Updated ${manifestPath} for catalog-vectors/v1.`);
  }

  return {
    dryRun: false,
    count: concepts.length,
    dim,
    vectorsPath,
    indexPath,
    manifestPath,
    vectorsBytes: vectorsBuf.byteLength,
    indexBytes: indexBuf.byteLength,
    elapsedMs,
  };
}

if (process.argv[1] && process.argv[1].endsWith('build-catalog-vectors.mjs')) {
  const opts = parseCliArgs(process.argv.slice(2));
  buildCatalogVectors(opts).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
