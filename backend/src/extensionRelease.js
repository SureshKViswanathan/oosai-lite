/**
 * Centralized Zero-Internet On-Premises Extension Release Distribution & Zero-Admin Windows Auto-Updater
 * - Pure Node 24 ESM (zero runtime npm dependencies)
 * - Serves pre-built Chrome, Firefox, and Safari MV3 extension zips from OOSAI_EXTENSIONS_DIR
 *   (default /app/extensions/zips, fallback <repo>/extension/dist/zips)
 * - Reads baked release-meta.json with automatic dynamic SHA-256 fallback outside Docker
 * - Generates a zero-Admin, zero-GPO, zero-internet Windows user-space Startup auto-updater
 *   targeting %LOCALAPPDATA%\OOSAI-Lite\chrome\ + %APPDATA%\...\Startup\OOSAI-Lite-Updater.vbs
 *   with strict SHA-256 verification and atomic in-place folder swap (preserves Extension ID!)
 * - Renders a strict-CSP, zero-external-asset intranet self-service /update page
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { matchesIfNoneMatch } from './masterSync.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const DEFAULT_DOCKER_EXTENSIONS_DIR = '/app/extensions/zips';
const FALLBACK_REPO_EXTENSIONS_DIR = path.join(REPO_ROOT, 'extension', 'dist', 'zips');
const PACKAGE_JSON_PATH = path.join(REPO_ROOT, 'package.json');

export const EXTENSION_BROWSERS = Object.freeze(['chrome', 'firefox', 'safari']);

// Strict host/origin validator preventing any Batch or PowerShell metacharacter injection!
const SAFE_SERVER_BASE_URL_RE = /^https?:\/\/[A-Za-z0-9._:\[\]-]{1,128}$/;

const hashCache = new Map(); // fullPath:size:mtimeMs -> sha256
const MAX_HASH_CACHE = 64;

const RELEASE_SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
};

export const UPDATE_PAGE_CSP =
  "default-src 'none'; style-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

export function compareSemver(aRaw, bRaw) {
  const parse = (raw) => {
    const clean = String(raw || '').trim().replace(/^v/i, '');
    const m = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:[-+].*)?$/.exec(clean);
    if (!m) return null;
    return [Number(m[1] || 0), Number(m[2] || 0), Number(m[3] || 0)];
  };
  const a = parse(aRaw);
  const b = parse(bRaw);
  if (!a && !b) return 0;
  if (!a) return -1;
  if (!b) return 1;
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1;
  }
  return 0;
}

export function resolveExtensionsDir(explicitDir = '') {
  const override = String(explicitDir || '').trim();
  if (override) return path.resolve(override);

  const envDir = String(process.env.OOSAI_EXTENSIONS_DIR || '').trim();
  if (envDir) return path.resolve(envDir);

  if (fs.existsSync(DEFAULT_DOCKER_EXTENSIONS_DIR)) {
    return DEFAULT_DOCKER_EXTENSIONS_DIR;
  }
  return FALLBACK_REPO_EXTENSIONS_DIR;
}

export function parseBrowserTarget(rawParam) {
  const s = String(rawParam || '').trim().toLowerCase();
  if (!s || s.includes('/') || s.includes('\\') || s.includes('..') || s.includes('\0')) {
    return null;
  }
  const stripped = s.endsWith('.zip') ? s.slice(0, -4) : s;
  return EXTENSION_BROWSERS.includes(stripped) ? stripped : null;
}

export function validateSafeServerBaseUrl(rawUrl) {
  const clean = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!clean || !SAFE_SERVER_BASE_URL_RE.test(clean)) {
    return null;
  }
  try {
    const parsed = new URL(clean);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
      return null;
    }
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return null;
  }
}

function readPackageVersion(pkgPath = PACKAGE_JSON_PATH) {
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    return String(pkg?.version || '1.0.0').trim() || '1.0.0';
  } catch {
    return '1.0.0';
  }
}

function computeFileSha256Sync(fullPath, stat) {
  const sig = `${fullPath}:${stat.size}:${stat.mtimeMs}`;
  const cached = hashCache.get(sig);
  if (cached) return cached;

  const buf = fs.readFileSync(fullPath);
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');

  if (hashCache.size >= MAX_HASH_CACHE) {
    const oldest = hashCache.keys().next().value;
    if (oldest !== undefined) hashCache.delete(oldest);
  }
  hashCache.set(sig, sha256);
  return sha256;
}

async function computeFileSha256Async(fullPath, stat) {
  const sig = `${fullPath}:${stat.size}:${stat.mtimeMs}`;
  const cached = hashCache.get(sig);
  if (cached) return cached;

  const sha256 = await new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(fullPath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });

  if (hashCache.size >= MAX_HASH_CACHE) {
    const oldest = hashCache.keys().next().value;
    if (oldest !== undefined) hashCache.delete(oldest);
  }
  hashCache.set(sig, sha256);
  return sha256;
}

/**
 * Loads extension release metadata from `<extensionsDir>/release-meta.json` with automatic
 * dynamic SHA-256 / byte-size computation fallback when running outside Docker.
 */
export function getExtensionReleaseInfo(options = {}) {
  const extensionsDir = resolveExtensionsDir(options.extensionsDir);
  const metaPath = path.join(extensionsDir, 'release-meta.json');
  let baked = null;

  try {
    if (fs.existsSync(metaPath) && fs.statSync(metaPath).isFile()) {
      baked = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    }
  } catch {
    baked = null;
  }

  const fallbackVersion = readPackageVersion(options.packageJsonPath);
  const version = String(baked?.version || process.env.OOSAI_APP_VERSION || fallbackVersion).trim() || fallbackVersion;
  const buildTag = String(baked?.buildTag || process.env.OOSAI_BUILD_TAG || 'local').trim() || 'local';
  const releaseNotes =
    typeof baked?.releaseNotes === 'string' && baked.releaseNotes.trim()
      ? baked.releaseNotes.trim()
      : 'On-premises offline-first clinical dictation extension release.';

  const artifacts = {};
  let latestZipMtimeMs = 0;
  for (const browser of EXTENSION_BROWSERS) {
    const filename = `oosai-lite-${browser}.zip`;
    const url = `/api/v1/extension/download/${browser}.zip`;
    const zipPath = path.join(extensionsDir, filename);
    const bakedArt = baked?.artifacts?.[browser] || null;

    let stat = null;
    try {
      const s = fs.statSync(zipPath);
      if (s.isFile()) stat = s;
    } catch {
      stat = null;
    }

    if (stat) {
      if (stat.mtimeMs > latestZipMtimeMs) latestZipMtimeMs = stat.mtimeMs;
      const bakedShaValid =
        bakedArt &&
        Number(bakedArt.bytes) === stat.size &&
        typeof bakedArt.sha256 === 'string' &&
        /^[a-f0-9]{64}$/i.test(bakedArt.sha256);
      const sha256 = bakedShaValid
        ? bakedArt.sha256.toLowerCase()
        : computeFileSha256Sync(zipPath, stat);
      artifacts[browser] = {
        filename,
        url,
        bytes: stat.size,
        sha256,
      };
    } else if (bakedArt && Number(bakedArt.bytes) > 0 && /^[a-f0-9]{64}$/i.test(String(bakedArt.sha256 || ''))) {
      artifacts[browser] = {
        filename: String(bakedArt.filename || filename),
        url,
        bytes: Number(bakedArt.bytes),
        sha256: String(bakedArt.sha256).toLowerCase(),
      };
    } else {
      artifacts[browser] = {
        filename,
        url,
        bytes: 0,
        sha256: '',
      };
    }
  }

  const publishedAt =
    String(baked?.publishedAt || '').trim() ||
    (() => {
      if (latestZipMtimeMs > 0) return new Date(latestZipMtimeMs).toISOString();
      try {
        if (fs.existsSync(metaPath)) return fs.statSync(metaPath).mtime.toISOString();
      } catch {}
      try {
        const pkgPath = options.packageJsonPath || PACKAGE_JSON_PATH;
        if (fs.existsSync(pkgPath)) return fs.statSync(pkgPath).mtime.toISOString();
      } catch {}
      return new Date(0).toISOString();
    })();

  const meta = {
    version,
    buildTag,
    publishedAt,
    releaseNotes,
    artifacts,
  };

  const hashHex = crypto.createHash('sha256').update(JSON.stringify(meta)).digest('hex').slice(0, 16);
  const etag = `"oosai-ext-v${version}-${hashHex}"`;

  return { meta, etag, extensionsDir };
}

/**
 * Generates and writes `<zipsDir>/release-meta.json` with exact byte sizes and SHA-256
 * digests for chrome, firefox, and safari zip artifacts.
 */
export function writeExtensionReleaseMeta({
  zipsDir = FALLBACK_REPO_EXTENSIONS_DIR,
  version = '',
  buildTag = process.env.BUILD_TAG || process.env.OOSAI_BUILD_TAG || 'local',
  publishedAt = process.env.BUILD_DATE && process.env.BUILD_DATE !== 'unknown'
    ? process.env.BUILD_DATE
    : new Date().toISOString(),
  releaseNotes = process.env.OOSAI_RELEASE_NOTES || process.env.RELEASE_NOTES || '',
  packageJsonPath = PACKAGE_JSON_PATH,
} = {}) {
  const fallbackVersion = readPackageVersion(packageJsonPath);
  const resolvedVersion = String(version || process.env.APP_VERSION || fallbackVersion).trim() || fallbackVersion;
  const resolvedNotes =
    String(releaseNotes || '').trim() ||
    `OOSAI-Lite v${resolvedVersion} on-premises offline clinical dictation release.`;

  fs.mkdirSync(zipsDir, { recursive: true });
  const artifacts = {};
  for (const browser of EXTENSION_BROWSERS) {
    const filename = `oosai-lite-${browser}.zip`;
    const zipPath = path.join(zipsDir, filename);
    const url = `/api/v1/extension/download/${browser}.zip`;
    if (fs.existsSync(zipPath) && fs.statSync(zipPath).isFile()) {
      const buf = fs.readFileSync(zipPath);
      const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
      artifacts[browser] = {
        filename,
        url,
        bytes: buf.length,
        sha256,
      };
    } else {
      artifacts[browser] = {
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
  return { outPath, meta };
}

/**
 * Streams a browser extension zip artifact with X-OOSAI-SHA256, Content-Disposition,
 * ETag / If-None-Match 304 support, and strict path containment.
 */
export async function serveExtensionDownload(extensionsDirRaw, browserParam, req, res, corsHeaders = {}) {
  const browser = parseBrowserTarget(browserParam);
  if (!browser) {
    const payload = JSON.stringify({
      error: 'Unknown extension browser target (expected chrome, firefox, or safari)',
      code: 'INVALID_BROWSER_TARGET',
    });
    res.writeHead(404, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(payload, 'utf8'),
      'Cache-Control': 'no-store',
      ...RELEASE_SECURITY_HEADERS,
      ...corsHeaders,
    });
    res.end(payload);
    return;
  }

  const resolvedBase = path.resolve(resolveExtensionsDir(extensionsDirRaw));
  const filename = `oosai-lite-${browser}.zip`;
  const zipPath = path.resolve(resolvedBase, filename);

  // Strict containment check
  if (!zipPath.startsWith(resolvedBase + path.sep)) {
    const payload = JSON.stringify({ error: 'Forbidden extension artifact path', code: 'FORBIDDEN_PATH' });
    res.writeHead(403, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(payload, 'utf8'),
      'Cache-Control': 'no-store',
      ...RELEASE_SECURITY_HEADERS,
      ...corsHeaders,
    });
    res.end(payload);
    return;
  }

  let stat = null;
  try {
    const s = await fs.promises.stat(zipPath);
    if (s.isFile()) stat = s;
  } catch {
    stat = null;
  }

  if (!stat) {
    const payload = JSON.stringify({
      error: `Extension package "${filename}" is not provisioned on this server`,
      code: 'ARTIFACT_NOT_FOUND',
      browser,
    });
    res.writeHead(404, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(payload, 'utf8'),
      'Cache-Control': 'no-store',
      ...RELEASE_SECURITY_HEADERS,
      ...corsHeaders,
    });
    res.end(payload);
    return;
  }

  const sha256 = await computeFileSha256Async(zipPath, stat);
  const etag = `"sha256-${sha256.slice(0, 32)}"`;

  if (matchesIfNoneMatch(req?.headers?.['if-none-match'], etag)) {
    res.writeHead(304, {
      ETag: etag,
      'X-OOSAI-SHA256': sha256,
      'Cache-Control': 'no-cache',
      ...RELEASE_SECURITY_HEADERS,
      ...corsHeaders,
    });
    res.end();
    return;
  }

  const isHead = String(req?.method || 'GET').toUpperCase() === 'HEAD';
  res.writeHead(200, {
    'Content-Type': 'application/zip',
    'Content-Length': stat.size,
    'Content-Disposition': `attachment; filename="${filename}"`,
    'X-OOSAI-SHA256': sha256,
    ETag: etag,
    'Cache-Control': 'no-cache',
    ...RELEASE_SECURITY_HEADERS,
    ...corsHeaders,
  });

  if (isHead) {
    res.end();
    return;
  }

  const stream = fs.createReadStream(zipPath);
  stream.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json', ...RELEASE_SECURITY_HEADERS });
      res.end(JSON.stringify({ error: 'Failed to stream extension zip artifact' }));
    } else {
      try { res.destroy(); } catch {}
    }
  });
  stream.pipe(res);
}

/**
 * Generates the user-space PowerShell updater script executed at Windows sign-in.
 * - Strictly zero Admin rights, zero GPO, zero internet
 * - Targets %LOCALAPPDATA%\OOSAI-Lite\chrome\ (preserves Chrome Extension ID & OPFS models)
 * - Verifies SHA-256 against /api/v1/extension/version before touching installed files
 */
export function generateWindowsUpdaterPs1(serverBaseUrl) {
  const safeBase = validateSafeServerBaseUrl(serverBaseUrl);
  if (!safeBase) {
    throw new Error('Invalid or unsafe server base URL for Windows updater generation');
  }

  const lines = [
    '# OOSAI-Lite Zero-Admin Intranet Extension Auto-Updater',
    '# Runs in user-space (%LOCALAPPDATA%\\OOSAI-Lite) with zero Admin rights, zero GPO, and zero internet.',
    "$ErrorActionPreference = 'Stop'",
    `$ServerUrl = '${safeBase}'`,
    "$BaseDir = Join-Path $env:LOCALAPPDATA 'OOSAI-Lite'",
    "$ExtDir = Join-Path $BaseDir 'chrome'",
    "$LogFile = Join-Path $BaseDir 'updater.log'",
    "$TmpDir = Join-Path $BaseDir 'tmp'",
    "$StageDir = Join-Path $BaseDir 'staging'",
    "$BackupDir = Join-Path $BaseDir 'chrome.bak'",
    '',
    'New-Item -ItemType Directory -Force -Path $BaseDir | Out-Null',
    '',
    'function Write-UpdateLog([string]$Msg) {',
    '  $ts = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")',
    '  Add-Content -Path $LogFile -Value "[$ts] $Msg" -Encoding UTF8',
    '}',
    '',
    'function Compare-Semver([string]$A, [string]$B) {',
    "  $pa = ($A -replace '^v','' -replace '[-+].*$','').Split('.')",
    "  $pb = ($B -replace '^v','' -replace '[-+].*$','').Split('.')",
    '  for ($i = 0; $i -lt 3; $i++) {',
    '    $va = if ($i -lt $pa.Length -and $pa[$i] -match "^\\d+$") { [int]$pa[$i] } else { 0 }',
    '    $vb = if ($i -lt $pb.Length -and $pb[$i] -match "^\\d+$") { [int]$pb[$i] } else { 0 }',
    '    if ($va -gt $vb) { return 1 }',
    '    if ($va -lt $vb) { return -1 }',
    '  }',
    '  return 0',
    '}',
    '',
    'try {',
    '  $versionUrl = "$ServerUrl/api/v1/extension/version"',
    '  $meta = Invoke-RestMethod -Uri $versionUrl -TimeoutSec 15 -UseBasicParsing',
    '  if (-not $meta -or -not $meta.version -or -not $meta.artifacts -or -not $meta.artifacts.chrome) {',
    "    Write-UpdateLog 'Server returned incomplete extension version metadata; skipping.'",
    '    exit 0',
    '  }',
    '',
    '  $serverVersion = [string]$meta.version',
    '  $expectedSha = ([string]$meta.artifacts.chrome.sha256).Trim().ToLowerInvariant()',
    '  if ($expectedSha -notmatch "^[a-f0-9]{64}$") {',
    "    Write-UpdateLog 'Server release artifact SHA-256 missing or invalid; aborting update.'",
    '    exit 1',
    '  }',
    '',
    "  $manifestPath = Join-Path $ExtDir 'manifest.json'",
    "  $localVersion = ''",
    '  if (Test-Path -LiteralPath $manifestPath) {',
    '    try {',
    '      $localManifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json',
    '      $localVersion = [string]$localManifest.version',
    '    } catch {',
    "      $localVersion = ''",
    '    }',
    '  }',
    '',
    '  if ($localVersion -and (Compare-Semver $localVersion $serverVersion) -ge 0) {',
    '    Write-UpdateLog "Up to date (local=$localVersion, server=$serverVersion)."',
    '    exit 0',
    '  }',
    '',
    '  Write-UpdateLog "Updating OOSAI-Lite extension ($localVersion -> $serverVersion) from $ServerUrl..."',
    '  if (Test-Path -LiteralPath $TmpDir) { Remove-Item -LiteralPath $TmpDir -Recurse -Force }',
    '  if (Test-Path -LiteralPath $StageDir) { Remove-Item -LiteralPath $StageDir -Recurse -Force }',
    '  New-Item -ItemType Directory -Force -Path $TmpDir | Out-Null',
    '  New-Item -ItemType Directory -Force -Path $StageDir | Out-Null',
    '',
    "  $zipPath = Join-Path $TmpDir 'oosai-lite-chrome.zip'",
    '  $downloadUrl = "$ServerUrl/api/v1/extension/download/chrome.zip"',
    '  Invoke-WebRequest -Uri $downloadUrl -OutFile $zipPath -TimeoutSec 60 -UseBasicParsing',
    '',
    '  $actualSha = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()',
    '  if ($actualSha -ne $expectedSha) {',
    '    Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue',
    '    Write-UpdateLog "SHA-256 verification FAILED (expected=$expectedSha, actual=$actualSha). Aborted."',
    '    exit 2',
    '  }',
    '',
    '  Expand-Archive -LiteralPath $zipPath -DestinationPath $StageDir -Force',
    "  $nestedChrome = Join-Path $StageDir 'chrome'",
    "  $payloadDir = if (Test-Path -LiteralPath (Join-Path $nestedChrome 'manifest.json')) { $nestedChrome } else { $StageDir }",
    "  if (-not (Test-Path -LiteralPath (Join-Path $payloadDir 'manifest.json'))) {",
    "    Write-UpdateLog 'Extracted zip is missing manifest.json; aborting update.'",
    '    exit 3',
    '  }',
    '',
    '  # Atomic folder swap preserving %LOCALAPPDATA%\\OOSAI-Lite\\chrome\\ path & Chrome Extension ID',
    '  if (Test-Path -LiteralPath $BackupDir) { Remove-Item -LiteralPath $BackupDir -Recurse -Force -ErrorAction SilentlyContinue }',
    '  $swapped = $false',
    '  try {',
    '    if (Test-Path -LiteralPath $ExtDir) {',
    '      Move-Item -LiteralPath $ExtDir -Destination $BackupDir -Force',
    '    }',
    '    Move-Item -LiteralPath $payloadDir -Destination $ExtDir -Force',
    '    $swapped = $true',
    '    if (Test-Path -LiteralPath $BackupDir) {',
    '      Remove-Item -LiteralPath $BackupDir -Recurse -Force -ErrorAction SilentlyContinue',
    '    }',
    '  } catch {',
    '    if (-not $swapped -and (Test-Path -LiteralPath $BackupDir) -and -not (Test-Path -LiteralPath $ExtDir)) {',
    '      Move-Item -LiteralPath $BackupDir -Destination $ExtDir -Force -ErrorAction SilentlyContinue',
    '    }',
    '    # If Chrome holds a lock on the existing directory, mirror in-place keeping the same folder path',
    '    New-Item -ItemType Directory -Force -Path $ExtDir | Out-Null',
    '    Get-ChildItem -LiteralPath $payloadDir -Force | Copy-Item -Destination $ExtDir -Recurse -Force',
    '  }',
    '',
    '  Write-UpdateLog "Successfully updated OOSAI-Lite extension to v$serverVersion (SHA-256 verified: $actualSha)."',
    '} catch {',
    '  Write-UpdateLog "Update check skipped or failed: $($_.Exception.Message)"',
    '  exit 0',
    '} finally {',
    '  if (Test-Path -LiteralPath $TmpDir) { Remove-Item -LiteralPath $TmpDir -Recurse -Force -ErrorAction SilentlyContinue }',
    '  if (Test-Path -LiteralPath $StageDir) { Remove-Item -LiteralPath $StageDir -Recurse -Force -ErrorAction SilentlyContinue }',
    '}',
  ];

  return lines.join('\r\n') + '\r\n';
}

/**
 * Generates the 1-Click Zero-Admin Windows Auto-Updater `.cmd` installer (`oosai-install-updater.cmd`).
 * - Strictly user-writable paths only (%LOCALAPPDATA% & %APPDATA%\...\Startup)
 * - Zero Admin rights, zero GPO, zero internet
 */
export function generateWindowsUpdaterCmd(serverBaseUrl) {
  const safeBase = validateSafeServerBaseUrl(serverBaseUrl);
  if (!safeBase) {
    throw new Error('Invalid or unsafe server base URL for Windows updater installer');
  }

  const ps1Content = generateWindowsUpdaterPs1(safeBase);
  const ps1B64 = Buffer.from(ps1Content, 'utf8').toString('base64');

  const vbsLines = [
    'Set WshShell = CreateObject("WScript.Shell")',
    'localApp = WshShell.ExpandEnvironmentStrings("%LOCALAPPDATA%")',
    'psScript = localApp & "\\OOSAI-Lite\\update-oosai.ps1"',
    'cmd = "powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & psScript & """"',
    'WshShell.Run cmd, 0, False',
  ];
  const vbsB64 = Buffer.from(vbsLines.join('\r\n') + '\r\n', 'utf8').toString('base64');

  const cmdLines = [
    '@echo off',
    'setlocal EnableExtensions',
    'echo ============================================================================',
    'echo  OOSAI-Lite Zero-Admin On-Premises Extension Auto-Updater Installer',
    `echo  Intranet Server: ${safeBase}`,
    'echo  Install Folder : %LOCALAPPDATA%\\OOSAI-Lite\\chrome',
    'echo  Startup Hook   : %APPDATA%\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\OOSAI-Lite-Updater.vbs',
    'echo  Requires Admin : NO (100%% user-space, zero GPO, zero internet)',
    'echo ============================================================================',
    'echo.',
    'set "OOSAI_DIR=%LOCALAPPDATA%\\OOSAI-Lite"',
    'set "OOSAI_PS1=%OOSAI_DIR%\\update-oosai.ps1"',
    'set "OOSAI_VBS=%APPDATA%\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\OOSAI-Lite-Updater.vbs"',
    'if not exist "%OOSAI_DIR%" mkdir "%OOSAI_DIR%"',
    '',
    'echo [1/3] Installing user-space PowerShell updater script...',
    `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "[IO.File]::WriteAllBytes($env:OOSAI_PS1, [Convert]::FromBase64String('${ps1B64}'))"`,
    'if errorlevel 1 (',
    '  echo ERROR: Failed to write %OOSAI_PS1%',
    '  pause',
    '  exit /b 1',
    ')',
    '',
    'echo [2/3] Installing hidden Windows sign-in Startup launcher...',
    `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "[IO.File]::WriteAllBytes($env:OOSAI_VBS, [Convert]::FromBase64String('${vbsB64}'))"`,
    'if errorlevel 1 (',
    '  echo ERROR: Failed to write %OOSAI_VBS%',
    '  pause',
    '  exit /b 1',
    ')',
    '',
    'echo [3/3] Downloading and verifying latest OOSAI-Lite Chrome extension...',
    'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%OOSAI_PS1%"',
    'if errorlevel 1 (',
    '  echo.',
    '  echo ERROR: Initial extension download failed. Recent log:',
    '  if exist "%OOSAI_DIR%\\updater.log" type "%OOSAI_DIR%\\updater.log"',
    '  pause',
    '  exit /b 1',
    ')',
    'if not exist "%OOSAI_DIR%\\chrome\\manifest.json" (',
    '  echo.',
    '  echo ERROR: %OOSAI_DIR%\\chrome\\manifest.json was not created. Recent log:',
    '  if exist "%OOSAI_DIR%\\updater.log" type "%OOSAI_DIR%\\updater.log"',
    '  pause',
    '  exit /b 1',
    ')',
    'echo.',
    'echo ============================================================================',
    'echo  Installation Complete!',
    'echo  1. Open Chrome/Edge and visit: chrome://extensions',
    'echo  2. Enable "Developer mode" (top right) and click "Load unpacked".',
    'echo  3. Select folder: %LOCALAPPDATA%\\OOSAI-Lite\\chrome',
    'echo.',
    'echo  Future updates from your hospital server will apply automatically at',
    'echo  Windows sign-in while preserving your Extension ID and local AI models.',
    'echo  Log file: %LOCALAPPDATA%\\OOSAI-Lite\\updater.log',
    'echo ============================================================================',
    'pause',
    'endlocal',
  ];

  return cmdLines.join('\r\n') + '\r\n';
}

function escHtml(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (!Number.isFinite(n) || n <= 0) return 'Not bundled';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

export function renderUpdatePageCss() {
  return `:root {
  --bg: #0f172a;
  --card: #1e293b;
  --muted: #94a3b8;
  --text: #f8fafc;
  --accent: #0284c7;
  --accent-light: #38bdf8;
  --ok: #22c55e;
  --border: #334155;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  background: var(--bg);
  color: var(--text);
  line-height: 1.5;
}
header {
  padding: 20px 28px;
  border-bottom: 1px solid var(--border);
  display: flex;
  justify-content: space-between;
  align-items: center;
  flex-wrap: wrap;
  gap: 12px;
}
h1 { margin: 0; font-size: 20px; }
.subhead { font-size: 12.5px; color: var(--muted); margin-top: 4px; }
.pill {
  font-size: 12px;
  padding: 4px 12px;
  border-radius: 999px;
  background: #0c4a6e;
  color: #7dd3fc;
  font-weight: 600;
}
.pill-ok {
  background: rgba(34, 197, 94, 0.18);
  color: #86efac;
}
main {
  max-width: 960px;
  margin: 0 auto;
  padding: 28px 24px 48px;
  display: flex;
  flex-direction: column;
  gap: 20px;
}
.card {
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 20px;
}
.card h2 { margin: 0 0 8px; font-size: 17px; }
.meta-row {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  font-size: 13px;
  color: var(--muted);
  margin-bottom: 12px;
}
.notes {
  background: #0f172a;
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 12px 14px;
  font-size: 13.5px;
  color: #e2e8f0;
  white-space: pre-wrap;
}
.cta-row {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  margin-top: 16px;
}
.btn {
  display: inline-block;
  text-decoration: none;
  background: var(--accent);
  color: #fff;
  padding: 10px 16px;
  border-radius: 8px;
  font-weight: 600;
  font-size: 13.5px;
}
.btn-secondary {
  background: #334155;
  color: #f8fafc;
}
.btn-disabled {
  opacity: 0.45;
  pointer-events: none;
}
.steps {
  margin: 12px 0 0;
  padding-left: 20px;
  font-size: 13.5px;
  color: #cbd5e1;
}
.steps li { margin-bottom: 6px; }
code {
  background: #0f172a;
  padding: 2px 6px;
  border-radius: 4px;
  font-size: 12px;
  color: #7dd3fc;
}
table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
  margin-top: 12px;
}
th, td {
  text-align: left;
  padding: 10px;
  border-bottom: 1px solid var(--border);
  vertical-align: middle;
}
th { color: var(--muted); font-weight: 600; }
.sha {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11.5px;
  color: #cbd5e1;
  word-break: break-all;
}
.footer-link {
  font-size: 12.5px;
  color: var(--accent-light);
  text-decoration: none;
}
`;
}

export function renderUpdatePageHtml(meta, serverBaseUrl = '') {
  const safeBase = validateSafeServerBaseUrl(serverBaseUrl) || '';
  const chromeArt = meta?.artifacts?.chrome || { filename: 'oosai-lite-chrome.zip', url: '/api/v1/extension/download/chrome.zip', bytes: 0, sha256: '' };

  const artifactRows = EXTENSION_BROWSERS.map((b) => {
    const art = meta?.artifacts?.[b] || { filename: `oosai-lite-${b}.zip`, url: `/api/v1/extension/download/${b}.zip`, bytes: 0, sha256: '' };
    const available = Number(art.bytes || 0) > 0 && Boolean(art.sha256);
    const label = b.charAt(0).toUpperCase() + b.slice(1);
    return `<tr>
      <td><strong>${escHtml(label)}</strong></td>
      <td><code>${escHtml(art.filename)}</code></td>
      <td>${escHtml(formatBytes(art.bytes))}</td>
      <td class="sha">${escHtml(art.sha256 || 'Not bundled on this host')}</td>
      <td><a class="btn btn-secondary${available ? '' : ' btn-disabled'}" href="${escHtml(art.url)}">Download Zip</a></td>
    </tr>`;
  }).join('');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>OOSAI-Lite Intranet Extension Updates (v${escHtml(meta?.version || '1.0.0')})</title>
<link rel="stylesheet" href="/update/update.css" />
</head>
<body>
<header>
  <div>
    <h1>OOSAI-Lite &mdash; On-Premises Extension Updates</h1>
    <div class="subhead">100% Intranet Self-Service &bull; Zero Internet Required &bull; Zero Windows Admin Rights</div>
  </div>
  <div>
    <span class="pill pill-ok">Version v${escHtml(meta?.version || '1.0.0')}</span>
    <span class="pill">Build: ${escHtml(meta?.buildTag || 'local')}</span>
  </div>
</header>
<main>
  <section class="card">
    <h2>Latest Hospital Server Release</h2>
    <div class="meta-row">
      <span><strong>Version:</strong> v${escHtml(meta?.version || '1.0.0')}</span>
      <span><strong>Published:</strong> ${escHtml(meta?.publishedAt || '')}</span>
      ${safeBase ? `<span><strong>Server:</strong> <code>${escHtml(safeBase)}</code></span>` : ''}
    </div>
    <div class="notes">${escHtml(meta?.releaseNotes || 'On-premises offline-first clinical dictation extension release.')}</div>
    <div class="cta-row">
      <a class="btn" href="/api/v1/extension/updater/windows.cmd">Download 1-Click Zero-Admin Windows Auto-Updater (.cmd)</a>
      <a class="btn btn-secondary${Number(chromeArt.bytes || 0) > 0 ? '' : ' btn-disabled'}" href="${escHtml(chromeArt.url)}">Download Latest Extension Zip (Chrome / Edge)</a>
    </div>
  </section>

  <section class="card">
    <h2>1-Click Zero-Admin Windows Auto-Updater (Recommended)</h2>
    <div class="subhead">Works on locked-down hospital PCs without Windows Administrator rights, GPO, or internet access.</div>
    <ol class="steps">
      <li>Download and double-click <code>oosai-install-updater.cmd</code> above. It installs strictly into your user folder <code>%LOCALAPPDATA%\\OOSAI-Lite\\chrome\\</code> and adds a silent login hook in <code>%APPDATA%\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\OOSAI-Lite-Updater.vbs</code>.</li>
      <li>One-time browser setup: open <code>chrome://extensions</code> (or <code>edge://extensions</code>), turn on <strong>Developer mode</strong>, click <strong>Load unpacked</strong>, and select <code>%LOCALAPPDATA%\\OOSAI-Lite\\chrome</code>.</li>
      <li>On every Windows sign-in, the updater checks this hospital server over LAN, verifies the <strong>SHA-256</strong> digest, and refreshes the extension folder atomically &mdash; keeping your exact Chrome Extension ID, downloaded AI models, and workstation enrollment intact.</li>
    </ol>
  </section>

  <section class="card">
    <h2>Direct Extension Zip Downloads &amp; SHA-256 Checksums</h2>
    <table>
      <thead>
        <tr><th>Browser</th><th>Package</th><th>Size</th><th>SHA-256 Digest</th><th>Download</th></tr>
      </thead>
      <tbody>${artifactRows}</tbody>
    </table>
  </section>

  <div>
    <a class="footer-link" href="/admin">&larr; Hospital IT Admin &amp; Audit Console (/admin)</a>
  </div>
</main>
</body>
</html>`;
}
