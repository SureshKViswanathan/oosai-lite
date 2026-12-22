/**
 * Intranet Static Model Mirror (Read-Only, Resumable HTTP Range + Async ETag)
 * Serves pre-provisioned Whisper / Silero / NER / SapBERT weights from backend/data/models/
 * so browsers download once over hospital LAN into OPFS and run 100% locally.
 * - Async ETag via manifest.json + fs.promises.stat + fs.createReadStream fallback (zero readSync)
 * - Strong content-hashed ETag + If-None-Match 304 support
 * - Rejects .tmp staging paths with HTTP 404
 * - manifest.json served with Cache-Control: no-cache; immutable weights with 1y cache
 * - HTTP Range (206 Partial Content / 416 Range Not Satisfiable) & If-Range validation
 * - Optional Nginx X-Accel-Redirect zero-copy sendfile mode (OOSAI_NGINX_ACCEL_PREFIX)
 * - Cross-Origin-Resource-Policy: cross-origin (compatible with Chrome COEP require-corp)
 * - Zero server-side inference!
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { matchesIfNoneMatch } from './masterSync.js';

const MIME = {
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.onnx': 'application/octet-stream',
  '.onnx_data': 'application/octet-stream',
  '.bin': 'application/octet-stream',
  '.safetensors': 'application/octet-stream',
  '.wasm': 'application/wasm',
};

const MAX_ETAG_CACHE = 512;
const etagCache = new Map();
const manifestCache = new Map(); // resolvedModelsDir -> { sig, files: Map<relPath, { bytes, sha256 }> }

const MODEL_SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'cross-origin',
};

function normalizeAccelPrefix(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const withLeading = s.startsWith('/') ? s : `/${s}`;
  return withLeading.replace(/\/+$/, '');
}

async function getManifestIndex(resolvedBase) {
  const manifestPath = path.join(resolvedBase, 'manifest.json');
  let st;
  try {
    st = await fs.promises.stat(manifestPath);
  } catch {
    manifestCache.delete(resolvedBase);
    return null;
  }
  if (!st.isFile()) return null;

  const sig = `${st.size}:${st.mtimeMs}`;
  const cached = manifestCache.get(resolvedBase);
  if (cached && cached.sig === sig) {
    return cached.files;
  }

  try {
    const raw = await fs.promises.readFile(manifestPath, 'utf8');
    const parsed = JSON.parse(raw);
    const filesMap = new Map();
    if (parsed && typeof parsed.models === 'object' && parsed.models !== null) {
      for (const [modelId, entry] of Object.entries(parsed.models)) {
        const cleanModelId = String(modelId || '').replace(/^\/+|\/+$/g, '');
        const files = entry?.files;
        if (!cleanModelId || !files || typeof files !== 'object') continue;
        for (const [rel, meta] of Object.entries(files)) {
          const cleanFileRel = String(rel || '').replace(/^\/+/, '');
          if (
            cleanFileRel &&
            Number.isFinite(meta?.bytes) &&
            typeof meta?.sha256 === 'string' &&
            /^[a-f0-9]{64}$/i.test(meta.sha256)
          ) {
            filesMap.set(`${cleanModelId}/${cleanFileRel}`, {
              bytes: meta.bytes,
              sha256: meta.sha256.toLowerCase(),
            });
          }
        }
      }
    }
    if (manifestCache.size >= 32) {
      const first = manifestCache.keys().next().value;
      if (first !== undefined) manifestCache.delete(first);
    }
    manifestCache.set(resolvedBase, { sig, files: filesMap });
    return filesMap;
  } catch {
    return null;
  }
}

async function computeFileSha256Async(fullPath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(fullPath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

async function computeStrongFileEtagAsync(resolvedBase, cleanRel, fullPath, stat) {
  const cacheKey = `${fullPath}:${stat.size}:${stat.mtimeMs}`;
  const cached = etagCache.get(cacheKey);
  if (cached) return cached;

  let etag = null;
  if (cleanRel.toLowerCase() !== 'manifest.json') {
    const manifestFiles = await getManifestIndex(resolvedBase);
    const entry = manifestFiles?.get(cleanRel);
    if (entry && entry.bytes === stat.size) {
      etag = `"sha256-${entry.sha256.slice(0, 32)}"`;
    }
  }

  if (!etag) {
    const hex = await computeFileSha256Async(fullPath);
    etag = `"sha256-${hex.slice(0, 32)}"`;
  }

  if (etagCache.size >= MAX_ETAG_CACHE) {
    const firstKey = etagCache.keys().next().value;
    if (firstKey !== undefined) etagCache.delete(firstKey);
  }
  etagCache.set(cacheKey, etag);
  return etag;
}

function matchesIfRange(ifRangeHeader, etag, stat) {
  if (!ifRangeHeader) return true;
  const raw = String(ifRangeHeader).trim();
  if (!raw) return true;
  if (raw.startsWith('W/') || raw.startsWith('w/')) {
    return false;
  }
  if (raw.startsWith('"')) {
    return raw === etag;
  }
  const parsedMs = Date.parse(raw);
  if (!Number.isFinite(parsedMs)) return false;
  const fileSecMs = Math.floor(stat.mtimeMs / 1000) * 1000;
  return fileSecMs <= parsedMs;
}

function parseByteRange(rangeHeader, totalSize) {
  const trimmed = String(rangeHeader || '').trim();
  if (!/^bytes=/i.test(trimmed)) {
    return { kind: 'ignore' };
  }
  if (totalSize <= 0) {
    return { kind: 'unsatisfiable' };
  }
  const spec = trimmed.slice(6).trim();
  if (!spec || spec.includes(',')) {
    return { kind: 'unsatisfiable' };
  }
  const match = /^(\d*)-(\d*)$/.exec(spec);
  if (!match) {
    return { kind: 'unsatisfiable' };
  }
  const [, startStr, endStr] = match;
  if (!startStr && !endStr) {
    return { kind: 'unsatisfiable' };
  }

  if (!startStr) {
    const suffixLen = Number(endStr);
    if (!Number.isSafeInteger(suffixLen) || suffixLen <= 0) {
      return { kind: 'unsatisfiable' };
    }
    const start = Math.max(0, totalSize - suffixLen);
    const end = totalSize - 1;
    return { kind: 'range', start, end };
  }

  const start = Number(startStr);
  if (!Number.isSafeInteger(start) || start < 0 || start >= totalSize) {
    return { kind: 'unsatisfiable' };
  }
  const end = endStr === '' ? totalSize - 1 : Math.min(totalSize - 1, Number(endStr));
  if (!Number.isSafeInteger(end) || end < start) {
    return { kind: 'unsatisfiable' };
  }
  return { kind: 'range', start, end };
}

function pipeFileStream(fullPath, res, streamOpts = undefined) {
  const stream = fs.createReadStream(fullPath, streamOpts);
  stream.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(404, { 'Content-Type': 'application/json', ...MODEL_SECURITY_HEADERS });
      res.end(JSON.stringify({ error: 'Model asset unavailable' }));
    } else {
      try {
        res.destroy();
      } catch {}
    }
  });
  stream.pipe(res);
}

export async function serveModelAsset(modelsDir, relPath, req, res, corsHeaders = {}, options = {}) {
  // Support legacy 4-arg call signature safely if invoked directly without req
  if (req && typeof req.writeHead === 'function') {
    options = corsHeaders || {};
    corsHeaders = res || {};
    res = req;
    req = { method: 'GET', headers: {} };
  }

  let decoded;
  try {
    decoded = decodeURIComponent(relPath);
  } catch {
    res.writeHead(400, { 'Content-Type': 'application/json', ...MODEL_SECURITY_HEADERS, ...corsHeaders });
    res.end(JSON.stringify({ error: 'Malformed model asset path encoding' }));
    return;
  }

  if (decoded.includes('\0')) {
    res.writeHead(403, { 'Content-Type': 'application/json', ...MODEL_SECURITY_HEADERS, ...corsHeaders });
    res.end(JSON.stringify({ error: 'Forbidden model path' }));
    return;
  }

  const cleanRel = decoded.replace(/^\/+/, '').replace(/\\/g, '/');
  const resolvedBase = path.resolve(modelsDir);
  const fullPath = path.resolve(resolvedBase, cleanRel);

  // Prevent path traversal (including sibling-prefix bypass like ../models-secret/!)
  if (fullPath === resolvedBase || !fullPath.startsWith(resolvedBase + path.sep)) {
    res.writeHead(403, { 'Content-Type': 'application/json', ...MODEL_SECURITY_HEADERS, ...corsHeaders });
    res.end(JSON.stringify({ error: 'Forbidden model path' }));
    return;
  }

  // Reject in-progress staging files (.tmp / .tmp.*) case-insensitively with 404
  const relSegments = cleanRel.split('/');
  if (/\.tmp(?:\.|$)/i.test(cleanRel) || relSegments.some((seg) => /\.tmp(?:\.|$)/i.test(seg))) {
    res.writeHead(404, { 'Content-Type': 'application/json', ...MODEL_SECURITY_HEADERS, ...corsHeaders });
    res.end(JSON.stringify({ error: 'Model asset not found', path: cleanRel }));
    return;
  }

  let stat;
  try {
    stat = await fs.promises.stat(fullPath);
  } catch {
    stat = null;
  }
  if (!stat || !stat.isFile()) {
    res.writeHead(404, { 'Content-Type': 'application/json', ...MODEL_SECURITY_HEADERS, ...corsHeaders });
    res.end(
      JSON.stringify({
        error: 'Model asset not provisioned on intranet mirror. Run `npm run setup:models`.',
        path: cleanRel,
      })
    );
    return;
  }

  const etag = await computeStrongFileEtagAsync(resolvedBase, cleanRel, fullPath, stat);
  const isManifest = cleanRel.toLowerCase() === 'manifest.json';
  const cacheControl = isManifest ? 'no-cache' : 'public, max-age=31536000, immutable';
  const ext = path.extname(fullPath).toLowerCase();
  const contentType = MIME[ext] || 'application/octet-stream';

  if (matchesIfNoneMatch(req?.headers?.['if-none-match'], etag)) {
    res.writeHead(304, {
      ETag: etag,
      'Cache-Control': cacheControl,
      'Accept-Ranges': 'bytes',
      ...MODEL_SECURITY_HEADERS,
      ...corsHeaders,
    });
    res.end();
    return;
  }

  const accelPrefix = normalizeAccelPrefix(options?.nginxAccelPrefix ?? process.env.OOSAI_NGINX_ACCEL_PREFIX);
  if (accelPrefix) {
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': 0,
      'X-Accel-Redirect': `${accelPrefix}/${cleanRel}`,
      'Accept-Ranges': 'bytes',
      ETag: etag,
      'Cache-Control': cacheControl,
      ...MODEL_SECURITY_HEADERS,
      ...corsHeaders,
    });
    res.end();
    return;
  }

  const isHead = String(req?.method || 'GET').toUpperCase() === 'HEAD';
  const rangeHeader = req?.headers?.range;
  const ifRangeHeader = req?.headers?.['if-range'];

  if (rangeHeader && matchesIfRange(ifRangeHeader, etag, stat)) {
    const parsedRange = parseByteRange(rangeHeader, stat.size);
    if (parsedRange.kind === 'unsatisfiable') {
      res.writeHead(416, {
        'Content-Range': `bytes */${stat.size}`,
        'Accept-Ranges': 'bytes',
        ETag: etag,
        'Cache-Control': cacheControl,
        ...MODEL_SECURITY_HEADERS,
        ...corsHeaders,
      });
      res.end();
      return;
    }
    if (parsedRange.kind === 'range') {
      const { start, end } = parsedRange;
      res.writeHead(206, {
        'Content-Type': contentType,
        'Content-Length': end - start + 1,
        'Content-Range': `bytes ${start}-${end}/${stat.size}`,
        'Accept-Ranges': 'bytes',
        ETag: etag,
        'Cache-Control': cacheControl,
        ...MODEL_SECURITY_HEADERS,
        ...corsHeaders,
      });
      if (isHead) {
        res.end();
        return;
      }
      pipeFileStream(fullPath, res, { start, end });
      return;
    }
  }

  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': stat.size,
    'Accept-Ranges': 'bytes',
    ETag: etag,
    'Cache-Control': cacheControl,
    ...MODEL_SECURITY_HEADERS,
    ...corsHeaders,
  });

  if (isHead) {
    res.end();
    return;
  }
  pipeFileStream(fullPath, res);
}
