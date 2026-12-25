#!/usr/bin/env node
/**
 * Intranet Clinical AI Model Provisioner & Verifier
 * Provisions offline ONNX/tokenizer weights into backend/data/models/ and writes
 * backend/data/models/manifest.json atomically via manifest.json.tmp -> rename.
 *
 * Flags:
 *   --profile v2-standard|v2-pro|v2-accent|v2-lite|pro|standard|accent|lite|streaming-hybrid|streaming-cpu|all  Model tier (default: standard)
 *   --with-sapbert                           Include MaunikG/SapBERT-from-PubMedBERT-fulltext-ONNX
 *   --from-dir <path>                        Air-gapped copy from local/USB directory (zero internet)
 *   --models-dir <path>                      Target models directory (default: backend/data/models)
 *   --manifest-only                          Generate/update manifest.json from already-present files
 *   --verify-only                            Verify files on disk against manifest.json & profile specs
 *   --base-only                              Legacy: provision only Xenova/whisper-base.en
 *   --tiny-only                              Legacy: provision only Xenova/whisper-tiny.en
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { MODEL_COMPONENTS, getModelSpec } from '../shared/modelCatalog.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DEFAULT_MODELS_DIR = path.join(ROOT, 'backend', 'data', 'models');

export const DEFAULT_MODEL_ID = 'Xenova/whisper-base.en';
export const FALLBACK_MODEL_ID = 'Xenova/whisper-tiny.en';
export const SUPPORTED_MODEL_IDS = [DEFAULT_MODEL_ID, FALLBACK_MODEL_ID];

export const MODEL_FILES = [
  'config.json',
  'generation_config.json',
  'preprocessor_config.json',
  'tokenizer.json',
  'tokenizer_config.json',
  'vocab.json',
  'merges.txt',
  'normalizer.json',
  'special_tokens_map.json',
  'added_tokens.json',
  'onnx/encoder_model_quantized.onnx',
  'onnx/decoder_model_merged_quantized.onnx',
];

function collectFilesForSpec(spec, variantKeys = null) {
  const keys = variantKeys && variantKeys.length > 0 ? variantKeys : Object.keys(spec.variants);
  const set = new Set();
  for (const k of keys) {
    const v = spec.variants[k];
    if (!v) continue;
    for (const f of v.files) set.add(f);
  }
  return [...set];
}

export function resolveTargetsForArgs(opts = {}) {
  const targets = new Map(); // modelId -> Set<relPath>
  const addSpec = (idOrKey, variantKeys = null) => {
    const spec = getModelSpec(idOrKey);
    if (!spec) throw new Error(`Unknown model in catalog: ${idOrKey}`);
    let set = targets.get(spec.id);
    if (!set) {
      set = new Set();
      targets.set(spec.id, set);
    }
    for (const f of collectFilesForSpec(spec, variantKeys)) {
      set.add(f);
    }
  };

  if (opts.baseOnly) {
    addSpec('whisper-base.en');
  } else if (opts.tinyOnly) {
    addSpec('whisper-tiny.en');
  } else {
    const profile = String(opts.profile || 'standard').trim().toLowerCase();
    if (profile === 'pro' || profile === 'pro-webgpu-fp16' || profile === 'pro-webgpu-fp32') {
      addSpec('silero-vad');
      addSpec('sherpa-zipformer-en');
      addSpec('whisper-large-v3-turbo');
      addSpec('whisper-small');
      addSpec('biomedical-ner-all');
    } else if (profile === 'standard' || profile === 'standard-cpu') {
      addSpec('silero-vad');
      addSpec('sherpa-zipformer-en');
      addSpec('whisper-small');
      addSpec('biomedical-ner-all');
    } else if (profile === 'accent' || profile === 'accent-cpu') {
      addSpec('silero-vad');
      addSpec('sherpa-zipformer-en');
      addSpec('whisper-small');
      addSpec('biomedical-ner-all');
    } else if (profile === 'lite') {
      addSpec('silero-vad');
      addSpec('sherpa-zipformer-en');
      addSpec('whisper-base.en');
      addSpec('biomedical-ner-all');
    } else if (profile === 'streaming' || profile === 'streaming-hybrid') {
      addSpec('silero-vad');
      addSpec('sherpa-zipformer-en');
      addSpec('whisper-base.en');
      addSpec('biomedical-ner-all');
    } else if (profile === 'streaming-cpu') {
      addSpec('silero-vad');
      addSpec('sherpa-zipformer-en');
      addSpec('biomedical-ner-all');
    } else if (profile === 'v2-en-in-cpu') {
      addSpec('silero-vad');
      addSpec('moonshine-base');
      addSpec('parakeet-tdt-0.6b-v2');
      addSpec('biomedical-ner-all');
    } else if (profile === 'v2-en-in-webgpu') {
      addSpec('silero-vad');
      addSpec('moonshine-base');
      addSpec('whisper-large-v3-turbo', ['webgpu-fp16-compact']);
      addSpec('parakeet-tdt-0.6b-v2');
      addSpec('biomedical-ner-all');
    } else if (profile === 'v2-en-in') {
      addSpec('silero-vad');
      addSpec('moonshine-base');
      addSpec('moonshine-streaming-small');
      addSpec('parakeet-tdt-0.6b-v2');
      addSpec('whisper-large-v3-turbo', ['webgpu-fp16-compact']);
      addSpec('whisper-small');
      addSpec('biomedical-ner-all');
    } else if (profile === 'v2-standard' || profile === 'v2-standard-cpu') {
      addSpec('silero-vad');
      addSpec('moonshine-streaming-small');
      addSpec('whisper-small');
      addSpec('biomedical-ner-all');
    } else if (profile === 'v2-lite' || profile === 'v2-lite-cpu') {
      addSpec('silero-vad');
      addSpec('moonshine-base');
      addSpec('whisper-small');
      addSpec('biomedical-ner-all');
    } else if (profile === 'v2-accent' || profile === 'v2-accent-webgpu') {
      addSpec('silero-vad');
      addSpec('moonshine-streaming-small');
      addSpec('whisper-large-v3-turbo', ['webgpu-fp16-compact']);
      addSpec('whisper-small');
      addSpec('qwen2.5-0.5b-instruct');
      addSpec('biomedical-ner-all');
    } else if (profile === 'v2-pro' || profile === 'v2-pro-webgpu') {
      addSpec('silero-vad');
      addSpec('moonshine-streaming-small');
      addSpec('parakeet-tdt-0.6b-v2');
      addSpec('whisper-large-v3-turbo', ['webgpu-fp16-compact']);
      addSpec('whisper-small');
      addSpec('qwen2.5-0.5b-instruct');
      addSpec('biomedical-ner-all');
    } else if (profile === 'all') {
      for (const [key, spec] of Object.entries(MODEL_COMPONENTS)) {
        if (spec.role === 'vectors') continue;
        addSpec(key);
      }
    } else {
      throw new Error(
        `Unknown --profile "${opts.profile}". Expected v2-en-in|v2-en-in-cpu|v2-en-in-webgpu|v2-standard|v2-pro|v2-accent|v2-lite|pro|standard|accent|lite|streaming|streaming-hybrid|streaming-cpu|all.`
      );
    }
  }

  if (opts.withSapbert) {
    addSpec('sapbert');
  }

  return [...targets.entries()].map(([modelId, filesSet]) => ({
    modelId,
    files: [...filesSet],
  }));
}

export async function hashFileStream(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    let bytes = 0;
    const rs = fs.createReadStream(filePath);
    rs.on('data', (chunk) => {
      bytes += chunk.length;
      hash.update(chunk);
    });
    rs.on('end', () => resolve({ bytes, sha256: hash.digest('hex') }));
    rs.on('error', reject);
  });
}

async function streamToTmpAndRename(readableStream, outPath) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const tmpPath = `${outPath}.tmp.${process.pid}.${Date.now()}`;
  const hash = crypto.createHash('sha256');
  let bytes = 0;

  try {
    await new Promise((resolve, reject) => {
      const ws = fs.createWriteStream(tmpPath);
      ws.on('error', reject);
      readableStream.on('error', reject);
      readableStream.on('data', (chunk) => {
        bytes += chunk.length;
        hash.update(chunk);
      });
      readableStream.pipe(ws);
      ws.on('finish', resolve);
    });
    if (bytes <= 0) {
      throw new Error(`Downloaded/copied file is empty: ${outPath}`);
    }
    fs.renameSync(tmpPath, outPath);
    return { bytes, sha256: hash.digest('hex') };
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

async function provisionModelFile(modelsDir, modelId, relPath, fromDir = null) {
  const destDir = path.join(modelsDir, ...modelId.split('/'));
  const outPath = path.join(destDir, relPath);
  if (fs.existsSync(outPath) && fs.statSync(outPath).isFile() && fs.statSync(outPath).size > 0) {
    const { bytes, sha256 } = await hashFileStream(outPath);
    console.log(`[skip] ${modelId}/${relPath} (${(bytes / 1024).toFixed(1)} KB)`);
    return { bytes, sha256 };
  }

  if (fromDir) {
    const candidateA = path.join(fromDir, ...modelId.split('/'), relPath);
    const candidateB = path.join(fromDir, relPath);
    const srcPath = fs.existsSync(candidateA) ? candidateA : fs.existsSync(candidateB) ? candidateB : null;
    if (!srcPath) {
      throw new Error(`Missing air-gapped source file for ${modelId}/${relPath} in ${fromDir}`);
    }
    console.log(`[copy] ${srcPath} -> ${modelId}/${relPath}`);
    const rs = fs.createReadStream(srcPath);
    const info = await streamToTmpAndRename(rs, outPath);
    console.log(`[done] ${modelId}/${relPath} (${(info.bytes / 1024).toFixed(1)} KB)`);
    return info;
  }

  const url = `https://huggingface.co/${modelId}/resolve/main/${relPath}`;
  console.log(`[fetch] ${modelId}/${relPath} ...`);
  const res = await fetch(url);
  if (!res.ok || !res.body) {
    throw new Error(`Failed to fetch ${url}: HTTP ${res.status}`);
  }
  const nodeStream = Readable.fromWeb(res.body);
  const info = await streamToTmpAndRename(nodeStream, outPath);
  console.log(`[done]  ${modelId}/${relPath} (${(info.bytes / 1024).toFixed(1)} KB)`);
  return info;
}

function listFilesRecursive(dir, baseDir = dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.endsWith('.tmp') || entry.name.includes('.tmp.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      listFilesRecursive(full, baseDir, out);
    } else if (entry.isFile()) {
      out.push(path.relative(baseDir, full).split(path.sep).join('/'));
    }
  }
  return out;
}

export async function generateManifest(modelsDir = DEFAULT_MODELS_DIR) {
  const models = {};
  for (const spec of Object.values(MODEL_COMPONENTS)) {
    const modelDir = path.join(modelsDir, ...spec.id.split('/'));
    if (!fs.existsSync(modelDir)) continue;
    const relFiles = listFilesRecursive(modelDir);
    if (relFiles.length === 0) continue;

    const files = {};
    for (const rel of relFiles) {
      const fullPath = path.join(modelDir, rel);
      const { bytes, sha256 } = await hashFileStream(fullPath);
      files[rel] = { bytes, sha256 };
    }
    models[spec.id] = {
      license: spec.license,
      files,
    };
  }

  const manifest = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    models,
  };

  fs.mkdirSync(modelsDir, { recursive: true });
  const manifestPath = path.join(modelsDir, 'manifest.json');
  const tmpPath = `${manifestPath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpPath, manifestPath);
  return { manifestPath, manifest };
}

export async function verifyModelsDir(modelsDir = DEFAULT_MODELS_DIR, targets = null) {
  const manifestPath = path.join(modelsDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`manifest.json not found in ${modelsDir}. Run provisioning or --manifest-only first.`);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (!manifest || manifest.schemaVersion !== 1 || !manifest.models || typeof manifest.models !== 'object') {
    throw new Error(`Invalid manifest.json schema in ${manifestPath}`);
  }

  let verifiedFiles = 0;
  for (const [modelId, entry] of Object.entries(manifest.models)) {
    const files = entry?.files || {};
    for (const [relPath, meta] of Object.entries(files)) {
      const fullPath = path.join(modelsDir, ...modelId.split('/'), relPath);
      if (!fs.existsSync(fullPath)) {
        throw new Error(`Missing file declared in manifest.json: ${modelId}/${relPath}`);
      }
      const stat = fs.statSync(fullPath);
      if (!stat.isFile() || stat.size !== meta.bytes) {
        throw new Error(
          `Size mismatch for ${modelId}/${relPath}: expected ${meta.bytes} B, got ${stat.size} B`
        );
      }
      const { sha256 } = await hashFileStream(fullPath);
      if (sha256 !== meta.sha256) {
        throw new Error(
          `SHA-256 mismatch for ${modelId}/${relPath}: expected ${meta.sha256}, got ${sha256}`
        );
      }
      verifiedFiles++;
    }
  }

  if (Array.isArray(targets)) {
    for (const target of targets) {
      const manifestModelFiles = manifest.models?.[target.modelId]?.files || null;
      for (const relPath of target.files) {
        const fullPath = path.join(modelsDir, ...target.modelId.split('/'), relPath);
        if (!fs.existsSync(fullPath) || fs.statSync(fullPath).size <= 0) {
          throw new Error(`Required profile file missing or empty: ${target.modelId}/${relPath}`);
        }
        const manifestMeta = manifestModelFiles?.[relPath];
        if (!manifestMeta || typeof manifestMeta.sha256 !== 'string' || !manifestMeta.sha256) {
          throw new Error(
            `Required profile file is not indexed/SHA-256 verified in manifest.json: ${target.modelId}/${relPath}`
          );
        }
      }
    }
  }

  return { verifiedFiles, modelCount: Object.keys(manifest.models).length, manifestPath };
}

function parseCliArgs(argv) {
  const opts = {
    profile: 'standard',
    profileExplicit: false,
    withSapbert: false,
    fromDir: null,
    modelsDir: DEFAULT_MODELS_DIR,
    verifyOnly: false,
    manifestOnly: false,
    baseOnly: false,
    tinyOnly: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === '--base-only') {
      opts.baseOnly = true;
    } else if (tok === '--tiny-only') {
      opts.tinyOnly = true;
    } else if (tok === '--with-sapbert') {
      opts.withSapbert = true;
    } else if (tok === '--verify-only') {
      opts.verifyOnly = true;
    } else if (tok === '--manifest-only') {
      opts.manifestOnly = true;
    } else if (tok === '--profile' && argv[i + 1]) {
      opts.profile = argv[++i];
      opts.profileExplicit = true;
    } else if (tok.startsWith('--profile=')) {
      opts.profile = tok.slice('--profile='.length);
      opts.profileExplicit = true;
    } else if (tok === '--from-dir' && argv[i + 1]) {
      opts.fromDir = path.resolve(argv[++i]);
    } else if (tok.startsWith('--from-dir=')) {
      opts.fromDir = path.resolve(tok.slice('--from-dir='.length));
    } else if (tok === '--models-dir' && argv[i + 1]) {
      opts.modelsDir = path.resolve(argv[++i]);
    } else if (tok.startsWith('--models-dir=')) {
      opts.modelsDir = path.resolve(tok.slice('--models-dir='.length));
    }
  }
  return opts;
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const targets = opts.profileExplicit || opts.baseOnly || opts.tinyOnly ? resolveTargetsForArgs(opts) : null;

  if (opts.verifyOnly) {
    const res = await verifyModelsDir(opts.modelsDir, targets);
    console.log(
      `[verify] PASSED: ${res.verifiedFiles} file(s) across ${res.modelCount} model(s) verified against ${res.manifestPath}.`
    );
    return;
  }

  if (!opts.manifestOnly) {
    const provisionTargets = targets || resolveTargetsForArgs(opts);
    for (const target of provisionTargets) {
      const destDir = path.join(opts.modelsDir, ...target.modelId.split('/'));
      console.log(`Provisioning offline intranet model ${target.modelId} -> ${destDir}`);
      for (const f of target.files) {
        await provisionModelFile(opts.modelsDir, target.modelId, f, opts.fromDir);
      }
    }
  }

  const { manifestPath, manifest } = await generateManifest(opts.modelsDir);
  const modelIds = Object.keys(manifest.models);
  console.log(
    `[manifest] Atomically wrote ${manifestPath} (${modelIds.length} model(s): ${modelIds.join(', ')}).`
  );
}

if (process.argv[1] && process.argv[1].endsWith('download-whisper-model.mjs')) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
