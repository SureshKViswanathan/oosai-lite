#!/usr/bin/env node
/**
 * OOSAI-Lite Static Syntax, Manifest, Security & Performance Linter
 * 1. Runs `node --check` on every .js / .mjs file across backend, extension/src, shared, scripts, tests
 * 2. Validates Chrome, Firefox, and Safari MV3 manifests (including restricted EMR match patterns,
 *    Chrome use_dynamic_url & COOP/COEP cross-origin isolation)
 * 3. Statically asserts zero forbidden cloud SpeechRecognition APIs, zero hardcoded secrets in UI,
 *    zero wildcard CORS in backend, strict security headers & CSP (no inline /admin script),
 *    non-extractable WebCrypto private keys, SW sender validation, PHI-free audit emission,
 *    loopback-only test bridge gating, AudioWorkletNode usage, and zero setInterval polling in contentMain.js
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const errors = [];

function walkFiles(dir, exts, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, exts, out);
    } else if (exts.includes(path.extname(entry.name))) {
      out.push(full);
    }
  }
  return out;
}

// 1. Syntax check every .js / .mjs file via `node --check`
const jsFiles = [
  ...walkFiles(path.join(ROOT, 'backend', 'src'), ['.js', '.mjs']),
  ...walkFiles(path.join(ROOT, 'extension', 'src'), ['.js', '.mjs']),
  ...walkFiles(path.join(ROOT, 'shared'), ['.js', '.mjs']),
  ...walkFiles(path.join(ROOT, 'scripts'), ['.js', '.mjs']),
  ...walkFiles(path.join(ROOT, 'deploy'), ['.js', '.mjs']),
  ...walkFiles(path.join(ROOT, 'tests'), ['.js', '.mjs']),
];

for (const file of jsFiles) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  } catch (err) {
    errors.push(`Syntax error in ${path.relative(ROOT, file)}: ${err.stderr?.toString() || err.message}`);
  }
}

// Syntax check shell deployment scripts via `bash -n`
const shFiles = walkFiles(path.join(ROOT, 'deploy'), ['.sh']);
for (const file of shFiles) {
  try {
    execFileSync('bash', ['-n', file], { stdio: 'pipe' });
  } catch (err) {
    errors.push(`Shell syntax error in ${path.relative(ROOT, file)}: ${err.stderr?.toString() || err.message}`);
  }
}

// 2. Validate Chrome, Firefox, and Safari MV3 manifests
const FORBIDDEN_BROAD_MATCHES = new Set(['http://*/*', 'https://*/*', '*://*/*', '<all_urls>']);
const manifestTargets = ['chrome', 'firefox', 'safari'];
for (const target of manifestTargets) {
  const mPath = path.join(ROOT, 'extension', 'manifests', `manifest.${target}.json`);
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(mPath, 'utf8'));
  } catch (err) {
    errors.push(`Invalid JSON in manifest.${target}.json: ${err.message}`);
    continue;
  }

  if (manifest.manifest_version !== 3) {
    errors.push(`manifest.${target}.json: manifest_version must be 3`);
  }
  if (!manifest.name || !manifest.version) {
    errors.push(`manifest.${target}.json: missing name or version`);
  }
  for (const reqPerm of ['storage', 'unlimitedStorage', 'activeTab', 'scripting']) {
    if (!Array.isArray(manifest.permissions) || !manifest.permissions.includes(reqPerm)) {
      errors.push(`manifest.${target}.json: permissions must include "${reqPerm}"`);
    }
  }
  if (!manifest.commands?.['toggle-voice-typing'] || !manifest.commands?.['toggle-dictation-panel']) {
    errors.push(`manifest.${target}.json: commands must declare "toggle-voice-typing" and "toggle-dictation-panel"`);
  }
  if (manifest.options_ui?.page !== 'options/options.html') {
    errors.push(`manifest.${target}.json: options_ui.page must be "options/options.html"`);
  }

  // Reject over-broad wildcard match patterns anywhere in manifest
  const allMatchLists = [
    ['host_permissions', manifest.host_permissions || []],
    ['content_scripts[0].matches', manifest.content_scripts?.[0]?.matches || []],
    ['web_accessible_resources[0].matches', manifest.web_accessible_resources?.[0]?.matches || []],
  ];
  for (const [label, list] of allMatchLists) {
    if (!Array.isArray(list) || list.length === 0) {
      errors.push(`manifest.${target}.json: ${label} must be a non-empty restricted intranet match list`);
      continue;
    }
    for (const pat of list) {
      if (FORBIDDEN_BROAD_MATCHES.has(String(pat).trim())) {
        errors.push(`manifest.${target}.json: forbidden over-broad match pattern "${pat}" in ${label}`);
      }
    }
  }

  const warResources = (manifest.web_accessible_resources || []).flatMap((w) => w.resources || []);
  for (const reqRes of ['wasm/vad_dsp.wasm', 'content/pcmWorkletProcessor.js', 'vendor/ort/*']) {
    if (!warResources.includes(reqRes)) {
      errors.push(`manifest.${target}.json: web_accessible_resources missing "${reqRes}"`);
    }
  }

  if (target === 'chrome') {
    if (!manifest.background?.service_worker) {
      errors.push('manifest.chrome.json: missing background.service_worker');
    }
    if (!manifest.permissions.includes('offscreen')) {
      errors.push('manifest.chrome.json: permissions must include "offscreen"');
    }
    if (manifest.web_accessible_resources?.[0]?.use_dynamic_url !== true) {
      errors.push('manifest.chrome.json: web_accessible_resources[0].use_dynamic_url must be true');
    }
    if (manifest.cross_origin_embedder_policy?.value !== 'require-corp') {
      errors.push('manifest.chrome.json: cross_origin_embedder_policy.value must be "require-corp"');
    }
    if (manifest.cross_origin_opener_policy?.value !== 'same-origin') {
      errors.push('manifest.chrome.json: cross_origin_opener_policy.value must be "same-origin"');
    }
    if (manifest.storage?.managed_schema !== 'managed_schema.json') {
      errors.push('manifest.chrome.json: storage.managed_schema must be "managed_schema.json"');
    }
    try {
      const schema = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension', 'manifests', 'managed_schema.json'), 'utf8'));
      if (schema.type !== 'object' || !schema.properties?.serverUrl || !schema.properties?.enrollmentKey) {
        errors.push('extension/manifests/managed_schema.json missing required serverUrl/enrollmentKey properties');
      }
    } catch (err) {
      errors.push(`Invalid extension/manifests/managed_schema.json: ${err.message}`);
    }
  } else if (target === 'firefox') {
    if (!Array.isArray(manifest.background?.scripts) || manifest.background.scripts.length === 0) {
      errors.push('manifest.firefox.json: missing background.scripts');
    }
    if (!manifest.browser_specific_settings?.gecko?.id) {
      errors.push('manifest.firefox.json: missing browser_specific_settings.gecko.id');
    }
    if (manifest.permissions.includes('offscreen')) {
      errors.push('manifest.firefox.json: must not declare Chrome-only "offscreen" permission');
    }
    if (manifest.web_accessible_resources?.[0]?.use_dynamic_url) {
      errors.push('manifest.firefox.json: must not declare Chrome-only use_dynamic_url');
    }
  } else if (target === 'safari') {
    if (!manifest.background?.service_worker) {
      errors.push('manifest.safari.json: missing background.service_worker');
    }
    if ('persistent' in (manifest.background || {})) {
      errors.push('manifest.safari.json: invalid "persistent" property alongside "service_worker" in Safari MV3');
    }
    if (manifest.permissions.includes('offscreen')) {
      errors.push('manifest.safari.json: must not declare Chrome-only "offscreen" permission');
    }
    if (manifest.web_accessible_resources?.[0]?.use_dynamic_url) {
      errors.push('manifest.safari.json: must not declare Chrome-only use_dynamic_url');
    }
  }
}

// 3. Static security & zero-audio architecture checks
const extSourceFiles = walkFiles(path.join(ROOT, 'extension', 'src'), ['.js', '.mjs', '.html']);
for (const file of extSourceFiles) {
  const rel = path.relative(ROOT, file);
  const src = fs.readFileSync(file, 'utf8');

  if (/\b(?:webkit)?SpeechRecognition\b/.test(src)) {
    errors.push(`Forbidden cloud SpeechRecognition API referenced in ${rel}`);
  }
  if (/Password@123|Admin@123|ONEHEALTH-INTRANET-2026/.test(src)) {
    errors.push(`Hardcoded password or enrollment key found in ${rel}`);
  }
  if (/value\s*=\s*["'](?:dr\.sharma|admin)["']/i.test(src)) {
    errors.push(`Prefilled default username found in ${rel}`);
  }
}

// Check admin dashboard UI has no prefilled secrets, no inline <script>, and no extractable privateKey export
const adminDashPath = path.join(ROOT, 'backend', 'src', 'adminDashboard.js');
const adminDashSrc = fs.readFileSync(adminDashPath, 'utf8');
if (/Password@123|Admin@123|ONEHEALTH-INTRANET-2026/.test(adminDashSrc) || /value\s*=\s*["']admin["']/i.test(adminDashSrc)) {
  errors.push('Hardcoded credential or enrollment key found in backend/src/adminDashboard.js');
}
if (/<script(?:\s[^>]*)?>[\s\S]*?\S[\s\S]*?<\/script>/i.test(adminDashSrc)) {
  errors.push('backend/src/adminDashboard.js must not embed inline <script> code (strict CSP requires external /admin/admin.js)');
}
if (/exportKey\s*\(\s*['"]jwk['"]\s*,\s*\w+\.privateKey\b/.test(adminDashSrc)) {
  errors.push('backend/src/adminDashboard.js must not export extractable privateKey JWK');
}

// Check deviceIdentity.js uses non-extractable WebCrypto private key stored in IndexedDB
const devIdSrc = fs.readFileSync(path.join(ROOT, 'extension', 'src', 'common', 'deviceIdentity.js'), 'utf8');
if (/exportKey\s*\(\s*['"]jwk['"]\s*,\s*\w+\.privateKey\b/.test(devIdSrc)) {
  errors.push('extension/src/common/deviceIdentity.js must not export extractable privateKey JWK');
}
if (!devIdSrc.includes('indexedDB')) {
  errors.push('extension/src/common/deviceIdentity.js must persist non-extractable CryptoKey in IndexedDB');
}

// Check backend has zero wildcard Access-Control-Allow-Origin: '*' and enforces security headers + config guard
const backendFiles = walkFiles(path.join(ROOT, 'backend', 'src'), ['.js', '.mjs']);
for (const file of backendFiles) {
  const rel = path.relative(ROOT, file);
  const src = fs.readFileSync(file, 'utf8');
  if (/['"]Access-Control-Allow-Origin['"]\s*:\s*['"]\*['"]/.test(src)) {
    errors.push(`Wildcard Access-Control-Allow-Origin "*" found in ${rel}`);
  }
}

const serverSrc = fs.readFileSync(path.join(ROOT, 'backend', 'src', 'server.js'), 'utf8');
for (const requiredToken of [
  'validateServerConfig',
  'X-Content-Type-Options',
  'X-Frame-Options',
  'Referrer-Policy',
  'Content-Security-Policy',
  'no-store',
  'resolveClientIp',
]) {
  if (!serverSrc.includes(requiredToken)) {
    errors.push(`backend/src/server.js missing required security invariant "${requiredToken}"`);
  }
}

// Check offscreen/micEngine.js uses AudioWorkletNode in extension context (plain-HTTP intranet safe!)
// and verify host bundles (micEngine.js, offscreen.js, mic-setup.js) stay strictly isolated from ML runtime (sttEngine / @huggingface/transformers)
const micEngineSrc = fs.readFileSync(path.join(ROOT, 'extension', 'src', 'offscreen', 'micEngine.js'), 'utf8');
if (!micEngineSrc.includes('AudioWorkletNode')) {
  errors.push('extension/src/offscreen/micEngine.js must use AudioWorkletNode for extension-context microphone capture');
}
for (const hostRel of [
  'extension/src/offscreen/micEngine.js',
  'extension/src/offscreen/offscreen.js',
  'extension/src/onboarding/mic-setup.js',
]) {
  const hostSrc = fs.readFileSync(path.join(ROOT, hostRel), 'utf8');
  if (/wasm\/sttEngine\.js|wasm\/zipformerEngine\.js|@huggingface\/transformers/.test(hostSrc)) {
    errors.push(`${hostRel} must NOT import sttEngine.js, zipformerEngine.js, or @huggingface/transformers (delegate STT/streaming strictly to Dedicated Workers)`);
  }
}
for (const target of manifestTargets) {
  for (const distRel of [
    `extension/dist/${target}/offscreen/offscreen.js`,
    `extension/dist/${target}/onboarding/mic-setup.js`,
  ]) {
    const fullDist = path.join(ROOT, distRel);
    if (!fs.existsSync(fullDist)) continue;
    const distSrc = fs.readFileSync(fullDist, 'utf8');
    if (
      /AutomaticSpeechRecognitionPipeline|@huggingface\/transformers|AutoModelForTokenClassification|LogitsProcessorList/.test(
        distSrc
      )
    ) {
      errors.push(`${distRel} must NOT bundle @huggingface/transformers ML runtime (keep host bundles lean; STT/NLP belong strictly in workers)`);
    }
  }
}

// Check contentMain.js gates oosai:test-command behind isLoopbackHost,
// uses MutationObserver (no setInterval polling), SW MATCH_CLINICAL_DATA, and no PHI in audit
const contentMainSrc = fs.readFileSync(path.join(ROOT, 'extension', 'src', 'content', 'contentMain.js'), 'utf8');
if (!/if\s*\(\s*isLoopbackHost\s*\(\s*location\.hostname\s*\)\s*\)\s*\{[\s\S]*?registerLoopbackTestBridge|if\s*\(\s*isLoopbackHost\s*\(\s*location\.hostname\s*\)\s*\)\s*\{[\s\S]*?oosai:test-command/.test(contentMainSrc)) {
  errors.push('extension/src/content/contentMain.js must gate oosai:test-command strictly behind isLoopbackHost(location.hostname)');
}
if (/\bsetInterval\s*\(/.test(contentMainSrc)) {
  errors.push('extension/src/content/contentMain.js must not use setInterval polling (use debounced MutationObserver + hashchange/popstate)');
}
if (!contentMainSrc.includes('MutationObserver') || !contentMainSrc.includes('hashchange')) {
  errors.push('extension/src/content/contentMain.js must use MutationObserver + hashchange for SPA route detection');
}
if (contentMainSrc.includes("type: 'GET_CATALOGS'") || contentMainSrc.includes('type: "GET_CATALOGS"')) {
  errors.push('extension/src/content/contentMain.js must use MATCH_CLINICAL_DATA in SW instead of fetching full GET_CATALOGS');
}
if (/emitAudit\([\s\S]{0,260}metadata\s*:\s*\{[\s\S]{0,160}\bappliedRemovals\b/.test(contentMainSrc)) {
  errors.push('extension/src/content/contentMain.js must not send clinical appliedRemovals in audit metadata');
}

// Check apiClient.js enforces validateIntranetBackendUrl
const apiClientSrc = fs.readFileSync(path.join(ROOT, 'extension', 'src', 'common', 'apiClient.js'), 'utf8');
if (!apiClientSrc.includes('validateIntranetBackendUrl')) {
  errors.push('extension/src/common/apiClient.js must enforce validateIntranetBackendUrl');
}

// Check serviceWorker.js uses cross-browser sendRuntimeMessage helper, validates senders, and uses AuditOutbox
const swSrc = fs.readFileSync(path.join(ROOT, 'extension', 'src', 'background', 'serviceWorker.js'), 'utf8');
if (!swSrc.includes('sendRuntimeMessage') || /\bextApi\.runtime\.sendMessage\b/.test(swSrc)) {
  errors.push('extension/src/background/serviceWorker.js must use sendRuntimeMessage from browserApi.js');
}
if (!swSrc.includes('validateExtensionSender') || !swSrc.includes('getExtensionOrigin')) {
  errors.push('extension/src/background/serviceWorker.js must validate message & port senders via validateExtensionSender with getExtensionOrigin()');
}
if (!swSrc.includes('AuditOutbox')) {
  errors.push('extension/src/background/serviceWorker.js must use persistent batched AuditOutbox');
}
if (/wasm\/sttEngine\.js|localFallbackStreams|transcribeInBackgroundFallback/.test(swSrc)) {
  errors.push('extension/src/background/serviceWorker.js must delegate STT/NLP to offscreen/capture-tab without sttEngine fallback');
}

// Check verify-audit.mjs opens SQLite strictly read-only (never runs migrations / re-signs tampered rows)
const verifyAuditSrc = fs.readFileSync(path.join(ROOT, 'scripts', 'verify-audit.mjs'), 'utf8');
if (!verifyAuditSrc.includes('readOnly: true') || verifyAuditSrc.includes('openDatabase(')) {
  errors.push('scripts/verify-audit.mjs must open SQLite strictly read-only without openDatabase() migrations');
}

// 4. Medical Terminology Correction & Maturation Security Invariants
const configSrc = fs.readFileSync(path.join(ROOT, 'backend', 'src', 'config.js'), 'utf8');
for (const reqTok of ['OOSAI_TERM_MAX_MODE', 'OOSAI_TERM_ALLOW_PASSIVE_LEARNING', 'OOSAI_TERM_LLM_URL', 'validateLlmEndpointUrl']) {
  if (!configSrc.includes(reqTok)) {
    errors.push(`backend/src/config.js missing terminology ceiling invariant "${reqTok}"`);
  }
}

const preflightSrc = fs.readFileSync(path.join(ROOT, 'deploy', 'preflight.mjs'), 'utf8');
if (!preflightSrc.includes('OOSAI_TERM_MAX_MODE') || !preflightSrc.includes('terminology_ceilings')) {
  errors.push('deploy/preflight.mjs must validate OOSAI_TERM_MAX_MODE and terminology_ceilings');
}
if (/configSummary[\s\S]*llmApiKey/.test(preflightSrc)) {
  errors.push('deploy/preflight.mjs must NEVER expose llmApiKey in configSummary');
}

const termStoreSrc = fs.readFileSync(path.join(ROOT, 'backend', 'src', 'terminologyStore.js'), 'utf8');
for (const reqTok of ['TERM_MODE_CEILING_EXCEEDED', 'PASSIVE_LEARNING_CEILING_DISABLED', 'validateCandidatePair', 'isLasaProtected']) {
  if (!termStoreSrc.includes(reqTok)) {
    errors.push(`backend/src/terminologyStore.js missing required safety guard "${reqTok}"`);
  }
}
if (/\bllmApiKey\b|\bOOSAI_TERM_LLM_API_KEY\b/.test(termStoreSrc)) {
  errors.push('backend/src/terminologyStore.js must NEVER reference or return llmApiKey / OOSAI_TERM_LLM_API_KEY');
}
if (/\bllmApiKey\b|\bOOSAI_TERM_LLM_API_KEY\b/.test(adminDashSrc)) {
  errors.push('backend/src/adminDashboard.js must NEVER reference or render llmApiKey / OOSAI_TERM_LLM_API_KEY');
}
for (const file of extSourceFiles) {
  const src = fs.readFileSync(file, 'utf8');
  if (/\bOOSAI_TERM_LLM_API_KEY\b|\bllmApiKey\b/.test(src)) {
    errors.push(`Extension source ${path.relative(ROOT, file)} must NEVER reference OOSAI_TERM_LLM_API_KEY or llmApiKey`);
  }
}

const llmAdapterSrc = fs.readFileSync(path.join(ROOT, 'backend', 'src', 'terminologyLlmAdapter.js'), 'utf8');
for (const reqTok of ['maskPhiForLlm', 'unmaskPhiFromLlm', 'verifyLlmEdits', 'isLasaProtected', 'violatesNegationGuard', 'validateLlmEndpointUrl', "redirect: 'error'"]) {
  if (!llmAdapterSrc.includes(reqTok)) {
    errors.push(`backend/src/terminologyLlmAdapter.js missing required safety guard "${reqTok}"`);
  }
}
const netGuardSrc = fs.readFileSync(path.join(ROOT, 'shared', 'networkGuard.js'), 'utf8');
if (!netGuardSrc.includes('169.254.169.254')) {
  errors.push('shared/networkGuard.js must block cloud metadata IMDS 169.254.169.254 in validateLlmEndpointUrl');
}
if (/console\.(?:log|error|warn)\([\s\S]*llmApiKey/.test(llmAdapterSrc)) {
  errors.push('backend/src/terminologyLlmAdapter.js must NEVER log llmApiKey');
}

if (!apiClientSrc.includes('validateCandidatePair')) {
  errors.push('extension/src/common/apiClient.js must enforce client-side validateCandidatePair PHI firewall');
}

if (
  !serverSrc.includes('/api/v1/terminology/refine') ||
  !serverSrc.includes('MAX_REFINE_BODY') ||
  serverSrc.indexOf('checkRequestAudioPolicy') > serverSrc.indexOf('/api/v1/terminology/refine')
) {
  errors.push('backend/src/server.js must enforce global zero-audio check before /api/v1/terminology/refine and 64KB MAX_REFINE_BODY cap');
}

// 5. Phase 1 Model Registry, Offline-Only & <= 1 GB Client Budget Invariants
const sharedSourceFiles = walkFiles(path.join(ROOT, 'shared'), ['.js', '.mjs']);
for (const file of [...extSourceFiles, ...sharedSourceFiles]) {
  const rel = path.relative(ROOT, file);
  const src = fs.readFileSync(file, 'utf8');
  if (/\ballowRemoteModels\s*[:=]\s*true\b/.test(src)) {
    errors.push(`Forbidden allowRemoteModels = true found in ${rel} (must stay strictly false for offline/intranet)`);
  }
}

const sttEngineSrc = fs.readFileSync(path.join(ROOT, 'extension', 'src', 'wasm', 'sttEngine.js'), 'utf8');
if (!/env\.allowRemoteModels\s*=\s*false\b/.test(sttEngineSrc)) {
  errors.push('extension/src/wasm/sttEngine.js must explicitly enforce env.allowRemoteModels = false');
}
if (
  /device\s*:\s*['"]wasm['"][\s\S]{0,140}dtype\s*:\s*['"]q4(?:f16)?['"]|dtype\s*:\s*['"]q4(?:f16)?['"][\s\S]{0,140}device\s*:\s*['"]wasm['"]/.test(
    sttEngineSrc
  )
) {
  errors.push('extension/src/wasm/sttEngine.js must NEVER pair device: "wasm" with q4 or q4f16');
}
if (/['"]q4(?:f16)?['"]/.test(sttEngineSrc) && !sttEngineSrc.includes('assertCpuSafeDtype')) {
  errors.push('extension/src/wasm/sttEngine.js referencing q4/q4f16 must enforce assertCpuSafeDtype');
}

const modelCatalogPath = path.join(ROOT, 'shared', 'modelCatalog.js');
const modelCatalogSrc = fs.readFileSync(modelCatalogPath, 'utf8');
if (!/CLIENT_CACHE_CPU_CEILING_MB\s*=\s*1024\b/.test(modelCatalogSrc)) {
  errors.push('shared/modelCatalog.js must define CLIENT_CACHE_CPU_CEILING_MB = 1024');
}
if (!/CLIENT_CACHE_HARD_CEILING_MB\s*=\s*1536\b/.test(modelCatalogSrc)) {
  errors.push('shared/modelCatalog.js must define CLIENT_CACHE_HARD_CEILING_MB = 1536');
}
if (!modelCatalogSrc.includes('assertCpuSafeDtype')) {
  errors.push('shared/modelCatalog.js must export assertCpuSafeDtype');
}

try {
  const catalogMod = await import(modelCatalogPath);
  const cpuCeilingBytes = catalogMod.CLIENT_CACHE_CPU_CEILING_MB * catalogMod.CLIENT_CACHE_BYTES_PER_MB;
  const webgpuCeilingBytes = catalogMod.CLIENT_CACHE_HARD_CEILING_MB * catalogMod.CLIENT_CACHE_BYTES_PER_MB;
  if (catalogMod.CLIENT_CACHE_CPU_CEILING_MB !== 1024) {
    errors.push(`shared/modelCatalog.js CLIENT_CACHE_CPU_CEILING_MB must be 1024 (got ${catalogMod.CLIENT_CACHE_CPU_CEILING_MB})`);
  }
  if (catalogMod.CLIENT_CACHE_HARD_CEILING_MB !== 1536) {
    errors.push(`shared/modelCatalog.js CLIENT_CACHE_HARD_CEILING_MB must be 1536 (got ${catalogMod.CLIENT_CACHE_HARD_CEILING_MB})`);
  }
  for (const [compKey, comp] of Object.entries(catalogMod.MODEL_COMPONENTS || {})) {
    for (const [varKey, variant] of Object.entries(comp.variants || {})) {
      try {
        catalogMod.assertCpuSafeDtype(variant.device, variant.dtype);
      } catch (err) {
        errors.push(`MODEL_COMPONENTS[${compKey}].variants[${varKey}]: ${err.message}`);
      }
    }
  }
  for (const [profKey, prof] of Object.entries(catalogMod.MODEL_PROFILES || {})) {
    const sttVariant = catalogMod.getFilesForVariant(prof.sttModel, prof.sttVariant)?.variant;
    const isWebGpuProfile = sttVariant?.device === 'webgpu' || profKey.includes('webgpu');
    if (prof.approxTotalBytesCore > cpuCeilingBytes || prof.approxTotalBytesWithEmbed > cpuCeilingBytes) {
      errors.push(`MODEL_PROFILES[${profKey}] core/embed exceeds 1024 MB CPU ceiling`);
    }
    if (!isWebGpuProfile && (prof.approxTotalBytesWithLlm !== undefined || prof.approxTotalBytesWithEmbedAndLlm !== undefined)) {
      errors.push(`CPU-only MODEL_PROFILES[${profKey}] must not declare WebGPU LLM totals`);
    }
    if (
      (prof.approxTotalBytesWithLlm !== undefined && prof.approxTotalBytesWithLlm > webgpuCeilingBytes) ||
      (prof.approxTotalBytesWithEmbedAndLlm !== undefined && prof.approxTotalBytesWithEmbedAndLlm > webgpuCeilingBytes)
    ) {
      errors.push(`MODEL_PROFILES[${profKey}] exceeds 1536 MB WebGPU ceiling`);
    }
  }
  const cpuCapCheck = catalogMod.selectProfileForHardware(
    { webgpuAvailable: false, optimalWasmThreads: 4, deviceMemoryGB: 8 },
    { maxClientModelBudgetMB: 4096 }
  );
  if (cpuCapCheck.effectiveCeilingMB !== 1024 || cpuCapCheck.budgetMB > 1024) {
    errors.push(`selectProfileForHardware failed to clamp CPU-only budget to <= 1024 MB (got ceiling=${cpuCapCheck.effectiveCeilingMB}, budget=${cpuCapCheck.budgetMB})`);
  }
  const webgpuCapCheck = catalogMod.selectProfileForHardware(
    { webgpuAvailable: true, shaderF16: true, deviceMemoryGB: 8, maxBufferSize: 512 * 1024 * 1024 },
    { maxClientModelBudgetMB: 4096 }
  );
  if (webgpuCapCheck.effectiveCeilingMB !== 1536 || webgpuCapCheck.budgetMB > 1536) {
    errors.push(`selectProfileForHardware failed to clamp WebGPU budget to <= 1536 MB (got ceiling=${webgpuCapCheck.effectiveCeilingMB}, budget=${webgpuCapCheck.budgetMB})`);
  }
} catch (err) {
  errors.push(`Failed to validate shared/modelCatalog.js invariants: ${err.message}`);
}

const modelCacheMgrSrc = fs.readFileSync(
  path.join(ROOT, 'extension', 'src', 'common', 'modelCacheManager.js'),
  'utf8'
);
for (const reqTok of ['CLIENT_CACHE_HARD_CEILING_MB', 'MODEL_BUDGET_EXCEEDED']) {
  if (!modelCacheMgrSrc.includes(reqTok)) {
    errors.push(`extension/src/common/modelCacheManager.js missing "${reqTok}" budget enforcement`);
  }
}

// 6. Phase 4 / v2.0 Final Invariants: NER/SapBERT/LLM offline & CPU-safe dtypes, CPU <= 1024 MB / WebGPU <= 1536 MB ceiling, PHI-free audit allowlist
for (const wasmEngineRel of ['extension/src/wasm/nerEngine.js', 'extension/src/wasm/embedEngine.js']) {
  const engSrc = fs.readFileSync(path.join(ROOT, wasmEngineRel), 'utf8');
  if (!/env\.allowRemoteModels\s*=\s*false\b/.test(engSrc)) {
    errors.push(`${wasmEngineRel} must explicitly enforce env.allowRemoteModels = false`);
  }
  if (!engSrc.includes('assertCpuSafeDtype')) {
    errors.push(`${wasmEngineRel} must enforce assertCpuSafeDtype`);
  }
  if (/['"]q4(?:f16)?['"]/.test(engSrc)) {
    errors.push(`${wasmEngineRel} runs on CPU WASM and must NEVER use q4 or q4f16 quantized dtypes`);
  }
}

for (const v2RequiredRel of [
  'shared/clinicalLlmGuard.js',
  'shared/formularyMatcher.js',
  'shared/voiceTemplates.js',
  'extension/src/workers/llmWorker.js',
]) {
  if (!fs.existsSync(path.join(ROOT, v2RequiredRel))) {
    errors.push(`Missing required v2.0 module: ${v2RequiredRel}`);
  }
}
const llmWorkerPath = path.join(ROOT, 'extension', 'src', 'workers', 'llmWorker.js');
if (fs.existsSync(llmWorkerPath)) {
  const llmWorkerSrc = fs.readFileSync(llmWorkerPath, 'utf8');
  if (!/env\.allowRemoteModels\s*=\s*false\b/.test(llmWorkerSrc)) {
    errors.push('extension/src/workers/llmWorker.js must explicitly enforce env.allowRemoteModels = false');
  }
  if (!llmWorkerSrc.includes('assertCpuSafeDtype')) {
    errors.push('extension/src/workers/llmWorker.js must enforce assertCpuSafeDtype');
  }
  if (!llmWorkerSrc.includes('validateClinicalLlmRewrite')) {
    errors.push('extension/src/workers/llmWorker.js must gate every rewrite with validateClinicalLlmRewrite');
  }
}

try {
  const managedSchema = JSON.parse(
    fs.readFileSync(path.join(ROOT, 'extension', 'manifests', 'managed_schema.json'), 'utf8')
  );
  const budgetProp = managedSchema?.properties?.maxClientModelBudgetMB;
  if (!budgetProp || typeof budgetProp.maximum !== 'number' || budgetProp.maximum > 1536) {
    errors.push('extension/manifests/managed_schema.json maxClientModelBudgetMB.maximum must be <= 1536');
  }
  if (typeof budgetProp?.default !== 'number' || budgetProp.default > 1024) {
    errors.push('extension/manifests/managed_schema.json maxClientModelBudgetMB.default must be <= 1024');
  }
} catch (err) {
  errors.push(`Failed to validate managed_schema.json budget ceiling: ${err.message}`);
}

const policyConfigSrc = fs.readFileSync(
  path.join(ROOT, 'extension', 'src', 'common', 'policyConfig.js'),
  'utf8'
);
if (
  !policyConfigSrc.includes('MAX_CLIENT_MODEL_BUDGET_MB = CLIENT_CACHE_HARD_CEILING_MB') ||
  !policyConfigSrc.includes('Math.min(MAX_CLIENT_MODEL_BUDGET_MB')
) {
  errors.push('extension/src/common/policyConfig.js must clamp maxClientModelBudgetMB to <= 1536 (CLIENT_CACHE_HARD_CEILING_MB)');
}

const auditSrc = fs.readFileSync(path.join(ROOT, 'backend', 'src', 'audit.js'), 'utf8');
for (const reqForbidden of ['transcript', 'rawtranscript', 'clinicaltext', 'medications', 'diagnoses', 'appliedremovals']) {
  if (!auditSrc.includes(`'${reqForbidden}'`)) {
    errors.push(`backend/src/audit.js FORBIDDEN_CLINICAL_KEYS missing "${reqForbidden}"`);
  }
}
const allowlistCases = [...auditSrc.matchAll(/case\s+'([^']+)'\s*:/g)].map((m) => m[1]);
const FORBIDDEN_AUDIT_ALLOWLIST_KEYS = new Set([
  'entities',
  'extractedEntities',
  'entityText',
  'transcript',
  'rawTranscript',
  'clinicalText',
  'text',
  'notes',
  'medications',
  'diagnoses',
  'complaints',
  'allergies',
  'investigations',
  'appliedRemovals',
  'candidate',
]);
for (const k of allowlistCases) {
  if (FORBIDDEN_AUDIT_ALLOWLIST_KEYS.has(k)) {
    errors.push(`backend/src/audit.js allowlist must NEVER permit PHI/entity key "${k}"`);
  }
}

if (errors.length > 0) {
  console.error(`[lint] FAILED with ${errors.length} error(s):`);
  for (const e of errors) console.error(`  - ${e}`);
  process.exit(1);
}

console.log(
  `[lint] PASSED (${jsFiles.length} JS/MJS syntax checks, 3 MV3 manifests validated with restricted EMR matches & Chrome COOP/COEP/dynamic WAR, non-extractable keys, strict CSP/headers, SW sender validation, zero setInterval polling, PHI-free audit, zero cloud SpeechRecognition, terminology ceilings + LASA + PHI firewall + zero LLM key leaks, CPU <= 1024 MB / WebGPU <= 1536 MB OPFS budget & CPU-safe dtypes)`
);
