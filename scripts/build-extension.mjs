#!/usr/bin/env node
/**
 * Cross-Browser MV3 Extension Builder (Chrome, Firefox, Safari)
 * - Reads build-time EMR match patterns from OOSAI_EMR_MATCHES env var or extension/emr-matches.json
 *   (defaulting strictly to loopback + intranet patterns; forbids broad http/https wildcard or <all_urls>)
 * - Restricts content_scripts, web_accessible_resources (with use_dynamic_url on Chrome), and host_permissions
 * - Bundles background, offscreen, popup, and content scripts via esbuild
 * - Copies genuine vad_dsp.wasm + onnxruntime-web WASM binaries locally (zero CDN!)
 * - Outputs ready-to-load packages in extension/dist/{chrome,firefox,safari}
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const EXT_SRC = path.join(ROOT, 'extension', 'src');
const DIST_BASE = path.join(ROOT, 'extension', 'dist');
const TARGETS = ['chrome', 'firefox', 'safari'];

const ORT_WASM_FILES = [
  'ort-wasm-simd-threaded.jsep.wasm',
  'ort-wasm-simd-threaded.jsep.mjs',
];

export const DEFAULT_EMR_MATCHES = [
  'http://127.0.0.1/*',
  'https://127.0.0.1/*',
  'http://localhost/*',
  'https://localhost/*',
  'http://*.local/*',
  'https://*.local/*',
  'http://*.intranet/*',
  'https://*.intranet/*',
  'http://*.lan/*',
  'https://*.lan/*',
  'http://*.internal/*',
  'https://*.internal/*',
];

const BROAD_WILDCARD_RE = /^(?:<all_urls>|\*:\/\/\*\/.*|https?:\/\/\*\/.*)$/i;
// MV3 match patterns forbid port numbers and IPv6 literals in host specs!
const PORT_IN_MATCH_RE = /^https?:\/\/[^/]+:\d+\//i;
const VALID_MATCH_PATTERN_RE =
  /^https?:\/\/(\*\.[a-z0-9-]+(?:\.[a-z0-9-]+)*|[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)\/.*$/i;
const ALLOWED_SINGLE_LABEL_WILDCARD_TLDS = new Set(['local', 'intranet', 'lan', 'internal']);

export function validateEmrMatchPattern(pattern) {
  const p = String(pattern || '').trim();
  if (!p) throw new Error('Empty EMR match pattern');
  if (BROAD_WILDCARD_RE.test(p)) {
    throw new Error(`Over-broad wildcard EMR match pattern "${p}" is forbidden`);
  }
  if (PORT_IN_MATCH_RE.test(p)) {
    throw new Error(
      `Invalid MV3 EMR match pattern "${p}": MV3 match patterns cannot include a port number (use e.g. "http://10.10.5.20/*" which matches all ports)`
    );
  }
  const m = VALID_MATCH_PATTERN_RE.exec(p);
  if (!m) {
    throw new Error(
      `Invalid MV3 EMR match pattern "${p}" (expected e.g. "http://10.10.5.20/*" or "https://emr.hospital.local/*")`
    );
  }
  const hostPattern = m[1].toLowerCase();
  if (hostPattern.startsWith('*.')) {
    const suffix = hostPattern.slice(2);
    // Reject broad single-label public TLD wildcards like "*.com", "*.org", "*.net"
    if (!suffix.includes('.') && !ALLOWED_SINGLE_LABEL_WILDCARD_TLDS.has(suffix)) {
      throw new Error(
        `Over-broad public TLD wildcard "${p}" is forbidden (use a hospital subdomain like "*.myhospital.${suffix}" or intranet TLD)`
      );
    }
  }
  return { pattern: p, hostPattern };
}

export function resolveEmrMatchesConfig(env = process.env, rootDir = ROOT) {
  let configured = [];
  let includeDefaults = env.OOSAI_EMR_REPLACE_DEFAULTS !== '1';

  const configPath = env.OOSAI_EMR_CONFIG || path.join(rootDir, 'extension', 'emr-matches.json');
  if (fs.existsSync(configPath)) {
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    if (Array.isArray(raw)) {
      configured.push(...raw);
    } else if (raw && typeof raw === 'object') {
      if (Array.isArray(raw.matches)) configured.push(...raw.matches);
      if (raw.includeDefaults === false) includeDefaults = false;
    }
  }

  if (env.OOSAI_EMR_MATCHES) {
    const envList = String(env.OOSAI_EMR_MATCHES)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    configured.push(...envList);
  }

  const combinedRaw = includeDefaults ? [...DEFAULT_EMR_MATCHES, ...configured] : [...configured];
  if (combinedRaw.length === 0) {
    throw new Error('At least one EMR match pattern is required');
  }

  const matches = [];
  const seenMatches = new Set();
  const hostPatterns = [];
  const seenHosts = new Set();

  for (const raw of combinedRaw) {
    const { pattern, hostPattern } = validateEmrMatchPattern(raw);
    if (!seenMatches.has(pattern)) {
      seenMatches.add(pattern);
      matches.push(pattern);
    }
    if (!seenHosts.has(hostPattern)) {
      seenHosts.add(hostPattern);
      hostPatterns.push(hostPattern);
    }
  }

  return { matches, hostPatterns };
}

function copyFileSync(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

export async function buildTarget(target, emrConfig, options = {}) {
  const esbuild = await import('esbuild');
  const outDir = options.outDir || path.join(DIST_BASE, target);
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  // 1. Build target manifest.json with configured EMR match patterns
  const manifestPath = path.join(ROOT, 'extension', 'manifests', `manifest.${target}.json`);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  manifest.host_permissions = [...emrConfig.matches];
  if (Array.isArray(manifest.content_scripts) && manifest.content_scripts[0]) {
    manifest.content_scripts[0].matches = [...emrConfig.matches];
  }
  if (Array.isArray(manifest.web_accessible_resources) && manifest.web_accessible_resources[0]) {
    manifest.web_accessible_resources[0].matches = [...emrConfig.matches];
    if (target === 'chrome') {
      manifest.web_accessible_resources[0].use_dynamic_url = true;
    }
  }

  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');

  if (target === 'chrome') {
    copyFileSync(
      path.join(ROOT, 'extension', 'manifests', 'managed_schema.json'),
      path.join(outDir, 'managed_schema.json')
    );
  }

  if (options.preconfiguredPolicy && typeof options.preconfiguredPolicy === 'object') {
    fs.writeFileSync(
      path.join(outDir, 'preconfigured-policy.json'),
      JSON.stringify(options.preconfiguredPolicy, null, 2) + '\n',
      'utf8'
    );
  }

  const allowedHostsDefine = JSON.stringify(emrConfig.hostPatterns);

  // Optional v2 shared modules plugin: resolves real `shared/formularyMatcher.js` and
  // `shared/voiceTemplates.js` when present on disk, or a harmless empty stub pre-merge.
  const optionalV2SharedPlugin = {
    name: 'optional-v2-shared',
    setup(build) {
      build.onResolve({ filter: /shared\/(formularyMatcher|voiceTemplates)\.js$/ }, (args) => {
        const modName = args.path.endsWith('formularyMatcher.js') ? 'formularyMatcher.js' : 'voiceTemplates.js';
        const resolved = path.join(ROOT, 'shared', modName);
        if (fs.existsSync(resolved)) {
          return { path: resolved };
        }
        return { path: `oosai-optional-${modName}`, namespace: 'oosai-optional-stub' };
      });
      build.onLoad({ filter: /.*/, namespace: 'oosai-optional-stub' }, () => ({
        contents: 'export const __OOSAI_OPTIONAL_STUB__ = true;',
        loader: 'js',
      }));
    },
  };

  // 2. Bundle content script (IIFE - safest for MV3 content_scripts & scripting.executeScript)
  await esbuild.build({
    entryPoints: [path.join(EXT_SRC, 'content', 'contentMain.js')],
    outfile: path.join(outDir, 'content', 'contentMain.js'),
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: ['chrome120', 'firefox121', 'safari17'],
    minify: false,
    plugins: [optionalV2SharedPlugin],
    define: {
      __OOSAI_ALLOWED_EMR_HOSTS__: allowedHostsDefine,
    },
  });

  // 3. Bundle popup, options, and mic-setup onboarding scripts (ESM)
  for (const [dir, entry] of [
    ['popup', 'popup.js'],
    ['options', 'options.js'],
    ['onboarding', 'mic-setup.js'],
  ]) {
    await esbuild.build({
      entryPoints: [path.join(EXT_SRC, dir, entry)],
      outfile: path.join(outDir, dir, entry),
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: ['chrome120', 'firefox121', 'safari17'],
      define: { 'process.env.NODE_ENV': '"production"' },
    });
  }

  // 4. Bundle offscreen script (Chrome MV3 USER_MEDIA mic + worker compute host)
  await esbuild.build({
    entryPoints: [path.join(EXT_SRC, 'offscreen', 'offscreen.js')],
    outfile: path.join(outDir, 'offscreen', 'offscreen.js'),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: ['chrome120', 'firefox121', 'safari17'],
    define: { 'process.env.NODE_ENV': '"production"' },
  });

  // 4b. Bundle Dedicated Web Workers (ESM) for STT, Live Streaming, Clinical NLP, and optional v2 Clinical Mini-LLM
  const workerEntries = ['sttWorker.js', 'streamWorker.js', 'nlpWorker.js'];
  if (fs.existsSync(path.join(EXT_SRC, 'workers', 'llmWorker.js'))) {
    workerEntries.push('llmWorker.js');
  }
  for (const workerEntry of workerEntries) {
    await esbuild.build({
      entryPoints: [path.join(EXT_SRC, 'workers', workerEntry)],
      outfile: path.join(outDir, 'workers', workerEntry),
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: ['chrome120', 'firefox121', 'safari17'],
      define: { 'process.env.NODE_ENV': '"production"' },
    });
  }

  // 5. Bundle background service worker / script (ESM)
  // WASM STT runs strictly in Dedicated Workers (offscreen on Chrome, capture-tab on Firefox/Safari) —
  // strip sttEngine.js from ALL targets' serviceWorker.js, and on Chrome also strip dead Firefox/Safari
  // captureTabBridge.js and unused modelCatalog `files` filename arrays so Chrome SW stays lean (<= 135 KB)!
  const swStripSttPlugins = [
    {
      name: 'sw-strip-stt',
      setup(build) {
        build.onResolve({ filter: /wasm\/sttEngine\.js$/ }, () => ({
          path: 'oosai-sw-stt-stub',
          namespace: 'oosai-stub',
        }));
        build.onLoad({ filter: /.*/, namespace: 'oosai-stub' }, () => ({
          contents: `
            export const DEFAULT_MODEL_ID = 'Xenova/whisper-base.en';
            export const FALLBACK_MODEL_ID = 'Xenova/whisper-tiny.en';
            export function isSttReady() { return false; }
            export function getSttRuntimeInfo() { return { sttReady: false, modelId: DEFAULT_MODEL_ID, engine: 'whisper-base.en-wasm', sttThreads: 1, crossOriginIsolated: false }; }
            export async function initWasmStt() { throw new Error('Service worker delegates WASM STT to offscreen/capture-tab worker'); }
            export async function transcribeAudioInBrowser() { throw new Error('Service worker delegates WASM STT to offscreen/capture-tab worker'); }
          `,
          loader: 'js',
        }));
        if (target === 'chrome') {
          build.onResolve({ filter: /captureTabBridge\.js$/ }, () => ({
            path: 'oosai-sw-capture-stub',
            namespace: 'oosai-capture-stub',
          }));
          build.onLoad({ filter: /.*/, namespace: 'oosai-capture-stub' }, () => ({
            contents:
              'export function getCaptureTabId(){return null;}export function clearCaptureTabIfMatches(){return false;}export async function ensureCaptureTab(){return null;}',
            loader: 'js',
          }));
          build.onLoad({ filter: /shared\/modelCatalog\.js$/ }, (args) => {
            const raw = fs.readFileSync(args.path, 'utf8');
            // SW only reads approxBytes/device/id/role/profiles — never downloads file lists, dtypes, or UI descriptions.
            const slimmed = raw
              .replace(/const\s+\w+_FILES(?:_\d+)?\s*=\s*F?\(\[[\s\S]*?\]\);/g, '')
              .replace(/const\s+Q8_(?:ENC|DEC)\s*=\s*'[^']*';/g, '')
              .replace(/files:\s*F\(\[[^\]]*\]\),?/g, 'files:[],')
              .replace(/files:\s*\[[^\]]*\],?/g, 'files:[],')
              .replace(/files:\s*[A-Z0-9_]+,?/g, 'files:[],')
              .replace(/^\s*(?:description|notes|license|hfRepo|displayName|shortLabel|summary|recommendedFor|dtype|supportsPromptBias|supportsHotwordBias|supportsWordConfidence|nativePunctuation|multilingual|maxTargetPositions|optionalHighRamNerModel|supportsStreaming|streaming|architecture|engine):\s*[^\n]+$/gm, '')
              .replace(/const F\s*=\s*Object\.freeze\s*;/, 'const F = (x) => x;')
              .replace(/\bF\(/g, '(');
            return { contents: slimmed, loader: 'js' };
          });
        }
      },
    },
  ];

  await esbuild.build({
    entryPoints: [path.join(EXT_SRC, 'background', 'serviceWorker.js')],
    outfile: path.join(outDir, 'background', 'serviceWorker.js'),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: target === 'chrome' ? ['chrome120'] : ['chrome120', 'firefox121', 'safari17'],
    minify: target === 'chrome',
    treeShaking: true,
    legalComments: target === 'chrome' ? 'none' : 'inline',
    plugins: swStripSttPlugins,
    define: {
      'process.env.NODE_ENV': '"production"',
      __OOSAI_USE_OFFSCREEN__: target === 'chrome' ? 'true' : 'false',
      __OOSAI_ALLOWED_EMR_HOSTS__: allowedHostsDefine,
    },
  });

  // 6. Copy static HTML, CSS, AudioWorklet processor, and vad_dsp.wasm
  copyFileSync(path.join(EXT_SRC, 'popup', 'popup.html'), path.join(outDir, 'popup', 'popup.html'));
  copyFileSync(path.join(EXT_SRC, 'popup', 'popup.css'), path.join(outDir, 'popup', 'popup.css'));
  copyFileSync(path.join(EXT_SRC, 'options', 'options.html'), path.join(outDir, 'options', 'options.html'));
  copyFileSync(path.join(EXT_SRC, 'options', 'options.css'), path.join(outDir, 'options', 'options.css'));
  copyFileSync(path.join(EXT_SRC, 'onboarding', 'mic-setup.html'), path.join(outDir, 'onboarding', 'mic-setup.html'));
  copyFileSync(path.join(EXT_SRC, 'onboarding', 'mic-setup.css'), path.join(outDir, 'onboarding', 'mic-setup.css'));
  copyFileSync(path.join(EXT_SRC, 'offscreen', 'offscreen.html'), path.join(outDir, 'offscreen', 'offscreen.html'));
  copyFileSync(path.join(EXT_SRC, 'content', 'pcmWorkletProcessor.js'), path.join(outDir, 'content', 'pcmWorkletProcessor.js'));
  copyFileSync(path.join(EXT_SRC, 'wasm', 'vad_dsp.wasm'), path.join(outDir, 'wasm', 'vad_dsp.wasm'));

  // 7. Copy local onnxruntime-web WASM binaries into vendor/ort/ (100% offline, zero CDN)
  const ortDist = path.join(ROOT, 'node_modules', 'onnxruntime-web', 'dist');
  const transDist = path.join(ROOT, 'node_modules', '@huggingface', 'transformers', 'dist');
  for (const f of ORT_WASM_FILES) {
    const src = fs.existsSync(path.join(transDist, f)) ? path.join(transDist, f) : path.join(ortDist, f);
    if (fs.existsSync(src)) {
      copyFileSync(src, path.join(outDir, 'vendor', 'ort', f));
    }
  }

  const swSizeKb = (fs.statSync(path.join(outDir, 'background', 'serviceWorker.js')).size / 1024).toFixed(1);
  if (!options.quiet) {
    console.log(
      `[build:ext] Built ${target} MV3 extension -> ${outDir} (matches=${emrConfig.matches.length}, sw=${swSizeKb}KB)`
    );
  }
  return { outDir, swSizeKb: Number(swSizeKb) };
}

/**
 * Writes `<zipsDir>/release-meta.json` containing version, build metadata, and exact
 * byte sizes + SHA-256 digests for Chrome, Firefox, and Safari extension zip artifacts.
 */
export function writeReleaseMeta({
  zipsDir = path.join(DIST_BASE, 'zips'),
  version = '',
  buildTag = process.env.BUILD_TAG || process.env.OOSAI_BUILD_TAG || 'local',
  publishedAt = process.env.BUILD_DATE && process.env.BUILD_DATE !== 'unknown'
    ? process.env.BUILD_DATE
    : new Date().toISOString(),
  releaseNotes = process.env.OOSAI_RELEASE_NOTES || process.env.RELEASE_NOTES || '',
  quiet = false,
} = {}) {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const resolvedVersion = String(version || process.env.APP_VERSION || pkg.version || '1.0.0').trim() || '1.0.0';
  const resolvedNotes =
    String(releaseNotes || '').trim() ||
    `OOSAI-Lite v${resolvedVersion} on-premises offline clinical dictation release.`;

  fs.mkdirSync(zipsDir, { recursive: true });
  const artifacts = {};
  for (const target of TARGETS) {
    const filename = `oosai-lite-${target}.zip`;
    const zipPath = path.join(zipsDir, filename);
    const url = `/api/v1/extension/download/${target}.zip`;
    if (fs.existsSync(zipPath) && fs.statSync(zipPath).isFile()) {
      const buf = fs.readFileSync(zipPath);
      const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
      artifacts[target] = {
        filename,
        url,
        bytes: buf.length,
        sha256,
      };
    } else {
      artifacts[target] = {
        filename,
        url,
        bytes: 0,
        sha256: '',
      };
    }
  }

  const meta = {
    version: resolvedVersion,
    buildTag: String(buildTag || 'local').trim() || 'local',
    publishedAt: String(publishedAt || new Date().toISOString()).trim(),
    releaseNotes: resolvedNotes,
    artifacts,
  };

  const outPath = path.join(zipsDir, 'release-meta.json');
  fs.writeFileSync(outPath, JSON.stringify(meta, null, 2) + '\n', 'utf8');
  if (!quiet) {
    console.log(`[build:ext] Wrote release metadata -> ${outPath} (v${meta.version}, build=${meta.buildTag})`);
  }
  return { outPath, meta };
}

async function main() {
  const args = process.argv.slice(2);
  const metaIdx = args.indexOf('--write-release-meta');
  if (metaIdx !== -1) {
    const zipsDir = args[metaIdx + 1] && !args[metaIdx + 1].startsWith('--')
      ? path.resolve(args[metaIdx + 1])
      : path.join(DIST_BASE, 'zips');
    writeReleaseMeta({ zipsDir });
    return;
  }

  const emrConfig = resolveEmrMatchesConfig();
  for (const t of TARGETS) {
    await buildTarget(t, emrConfig);
  }
  const defaultZipsDir = path.join(DIST_BASE, 'zips');
  fs.mkdirSync(defaultZipsDir, { recursive: true });
  try {
    for (const t of TARGETS) {
      const zipPath = path.join(defaultZipsDir, `oosai-lite-${t}.zip`);
      fs.rmSync(zipPath, { force: true });
      execFileSync('zip', ['-qr', zipPath, t], { cwd: DIST_BASE, stdio: 'pipe' });
    }
  } catch (err) {
    console.warn(`[build:ext] Skipping zip packaging (${err?.message || err}); release-meta will reflect available zips.`);
  }
  writeReleaseMeta({ zipsDir: defaultZipsDir });
}

if (process.argv[1] && process.argv[1].endsWith('build-extension.mjs')) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
