#!/usr/bin/env node
/**
 * OOSAI-Lite Air-Gapped Hospital Model Bundle Exporter
 * Packages verified offline ONNX/tokenizer weights + scoped SHA-256 `manifest.json`
 * into a single portable `.tar.gz` archive for air-gapped server transfer (e.g. `ihmsserv2`).
 *
 * Strictly sets `COPYFILE_DISABLE=1` when creating tarballs so macOS AppleDouble `._*`
 * resource fork files NEVER pollute Linux hospital server archives.
 *
 * Usage:
 *   node scripts/export-models-bundle.mjs --profile=v2-standard --out=./oosai-models-v2-standard.tar.gz
 *   node scripts/export-models-bundle.mjs --profile=v2-pro --out=./oosai-models-v2-pro.tar.gz [--models-dir=...] [--with-sapbert] [--dry-run]
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getModelSpec } from '../shared/modelCatalog.js';
import { hashFileStream, resolveTargetsForArgs } from './download-whisper-model.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DEFAULT_MODELS_DIR = path.join(ROOT, 'backend', 'data', 'models');

export function parseExportArgs(argv = []) {
  const opts = {
    profile: 'v2-standard',
    out: '',
    modelsDir: DEFAULT_MODELS_DIR,
    withSapbert: false,
    dryRun: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === '--help' || tok === '-h') {
      opts.help = true;
    } else if (tok === '--with-sapbert') {
      opts.withSapbert = true;
    } else if (tok === '--dry-run') {
      opts.dryRun = true;
    } else if (tok === '--profile' && argv[i + 1]) {
      opts.profile = argv[++i];
    } else if (tok.startsWith('--profile=')) {
      opts.profile = tok.slice('--profile='.length);
    } else if (tok === '--out' && argv[i + 1]) {
      opts.out = path.resolve(argv[++i]);
    } else if (tok.startsWith('--out=')) {
      opts.out = path.resolve(tok.slice('--out='.length));
    } else if (tok === '--models-dir' && argv[i + 1]) {
      opts.modelsDir = path.resolve(argv[++i]);
    } else if (tok.startsWith('--models-dir=')) {
      opts.modelsDir = path.resolve(tok.slice('--models-dir='.length));
    }
  }

  if (!opts.out) {
    const safeProf = String(opts.profile || 'v2-standard').replace(/[^a-z0-9._-]+/gi, '-');
    opts.out = path.resolve(process.cwd(), `oosai-models-${safeProf}.tar.gz`);
  }

  return opts;
}

/**
 * Validates all required model files on disk for a provisioning profile and builds
 * a scoped SHA-256 `manifest.json` structure containing strictly the exported files.
 */
export async function planExportBundle({
  profile = 'v2-standard',
  modelsDir = DEFAULT_MODELS_DIR,
  withSapbert = false,
} = {}) {
  const targets = resolveTargetsForArgs({ profile, withSapbert });
  const missing = [];
  const entries = [];
  const manifestModels = {};
  let totalBytes = 0;

  for (const target of targets) {
    const spec = getModelSpec(target.modelId);
    const modelFiles = {};
    for (const rel of target.files) {
      const fullPath = path.join(modelsDir, ...target.modelId.split('/'), rel);
      if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile() || fs.statSync(fullPath).size <= 0) {
        missing.push(`${target.modelId}/${rel}`);
        continue;
      }
      const { bytes, sha256 } = await hashFileStream(fullPath);
      modelFiles[rel] = { bytes, sha256 };
      totalBytes += bytes;
      entries.push({
        modelId: target.modelId,
        relPath: rel,
        archivePath: `${target.modelId}/${rel}`,
        fullPath,
        bytes,
        sha256,
      });
    }
    manifestModels[target.modelId] = {
      license: spec?.license || 'Unknown',
      files: modelFiles,
    };
  }

  if (missing.length > 0) {
    const err = new Error(
      `Cannot export profile "${profile}": missing ${missing.length} required model file(s) in ${modelsDir} (e.g. ${missing[0]}). Run "npm run setup:models -- --profile ${profile}" first.`
    );
    err.code = 'MISSING_MODEL_FILES';
    err.missingFiles = missing;
    throw err;
  }

  const manifest = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    exportedProfile: profile,
    models: manifestModels,
  };

  return {
    profile,
    modelsDir,
    targets,
    entries,
    totalBytes,
    manifest,
  };
}

/**
 * Creates a clean air-gapped `.tar.gz` archive containing strictly the verified model weights
 * and scoped `manifest.json`, with `COPYFILE_DISABLE=1` enforced to strip macOS resource forks.
 */
export async function exportModelsBundle({
  profile = 'v2-standard',
  out,
  modelsDir = DEFAULT_MODELS_DIR,
  withSapbert = false,
  dryRun = false,
} = {}) {
  const plan = await planExportBundle({ profile, modelsDir, withSapbert });
  const outPath = path.resolve(
    out || path.join(process.cwd(), `oosai-models-${String(profile).replace(/[^a-z0-9._-]+/gi, '-')}.tar.gz`)
  );

  if (dryRun) {
    return {
      ...plan,
      outPath,
      dryRun: true,
      archiveBytes: 0,
      archiveSha256: '',
    };
  }

  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oosai-bundle-stage-'));
  try {
    // Stage lightweight symlinks + scoped manifest.json so tar -czhf streams weights once without duplicating GBs on disk
    const archiveRelList = ['manifest.json'];
    fs.writeFileSync(
      path.join(stageDir, 'manifest.json'),
      JSON.stringify(plan.manifest, null, 2) + '\n',
      'utf8'
    );

    for (const entry of plan.entries) {
      const linkDest = path.join(stageDir, ...entry.archivePath.split('/'));
      fs.mkdirSync(path.dirname(linkDest), { recursive: true });
      fs.symlinkSync(entry.fullPath, linkDest);
      archiveRelList.push(entry.archivePath);
    }

    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    const tmpArchive = `${outPath}.tmp.${process.pid}.${Date.now()}`;
    try {
      execFileSync(
        'tar',
        ['-czhf', tmpArchive, '-C', stageDir, ...archiveRelList],
        {
          env: {
            ...process.env,
            COPYFILE_DISABLE: '1',
            COPY_EXTENDED_ATTRIBUTES_DISABLE: '1',
          },
          stdio: 'pipe',
        }
      );
      fs.renameSync(tmpArchive, outPath);
    } catch (err) {
      try {
        if (fs.existsSync(tmpArchive)) fs.unlinkSync(tmpArchive);
      } catch {}
      throw err;
    }

    const { bytes: archiveBytes, sha256: archiveSha256 } = await hashFileStream(outPath);
    return {
      ...plan,
      outPath,
      dryRun: false,
      archiveBytes,
      archiveSha256,
    };
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}

async function main() {
  const opts = parseExportArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      'Usage: node scripts/export-models-bundle.mjs --profile=v2-en-in|v2-en-in-cpu|v2-en-in-webgpu|v2-standard|v2-pro --out=<path.tar.gz> [--models-dir=<path>] [--with-sapbert] [--dry-run]'
    );
    return;
  }

  const res = await exportModelsBundle(opts);
  if (res.dryRun) {
    console.log(
      `[export-bundle] DRY RUN OK: profile=${res.profile}, files=${res.entries.length}, rawSize=${(res.totalBytes / 1024 / 1024).toFixed(1)} MB -> ${res.outPath}`
    );
    return;
  }

  console.log(
    `[export-bundle] DONE: ${res.outPath} (${(res.archiveBytes / 1024 / 1024).toFixed(1)} MB, sha256=${res.archiveSha256})`
  );
  console.log(
    `[export-bundle] Air-gap deploy on target server: tar -xzf ${path.basename(res.outPath)} -C /var/lib/oosai-lite/models && node scripts/download-whisper-model.mjs --models-dir /var/lib/oosai-lite/models --profile ${res.profile} --verify-only`
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`[export-bundle] ERROR: ${err?.message || err}`);
    process.exit(1);
  });
}
