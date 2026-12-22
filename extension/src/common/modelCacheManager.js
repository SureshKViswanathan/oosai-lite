/**
 * OPFS <= 1 GB Clinical AI Model Cache Manager (with CacheStorage Fallback)
 * - Strictly zero extApi.runtime / extApi.storage / browserApi imports so it runs identically
 *   inside Dedicated Workers, Offscreen/Capture-Tab contexts, and Node unit tests.
 * - Cross-context serialization via navigator.locks.request('oosai-opfs-models', ...)
 *   (falling back to an in-process Promise-chain mutex when navigator.locks is unavailable).
 * - Dedicated Workers prefer FileSystemSyncAccessHandle (.truncate, .write({ at }), .flush, .close);
 *   window/tab contexts use FileSystemFileHandle.createWritable({ keepExistingData }).
 * - Resumable 8-16 MB Range downloads with If-Range ETag validation, AbortSignal cancellation,
 *   incremental pure-JS SHA-256 verification (peak RAM <= 16 MB), and LRU orphan eviction.
 */

import {
  CLIENT_CACHE_DEFAULT_BUDGET_MB,
  CLIENT_CACHE_HARD_CEILING_MB,
  CLIENT_CACHE_BYTES_PER_MB,
  MODEL_COMPONENTS,
  getModelSpec,
  getFilesForVariant,
} from '../../../shared/modelCatalog.js';

export const OPFS_MODELS_DIR = 'oosai-models';
export const OPFS_LOCK_NAME = 'oosai-opfs-models';
export const DEFAULT_FALLBACK_CACHE_NAME = 'oosai-models-v1';
export const DEFAULT_RANGE_CHUNK_BYTES = 8 * 1024 * 1024; // 8 MB
export const MAX_RANGE_CHUNK_BYTES = 16 * 1024 * 1024; // 16 MB
export const MIN_RANGE_CHUNK_BYTES = 64 * 1024; // 64 KB (useful for unit tests)
const PROGRESS_THROTTLE_MS = 150;
const CACHE_STORAGE_INDEX_KEY = '/_oosai_cache_index.json';
const CACHE_STORAGE_FILE_PREFIX = '/_oosai_models/';

const MIME_MAP = {
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.onnx': 'application/octet-stream',
  '.onnx_data': 'application/octet-stream',
  '.bin': 'application/octet-stream',
  '.safetensors': 'application/octet-stream',
  '.wasm': 'application/wasm',
};

function guessContentType(relPath) {
  const clean = String(relPath || '').toLowerCase();
  for (const [ext, mime] of Object.entries(MIME_MAP)) {
    if (clean.endsWith(ext)) return mime;
  }
  return 'application/octet-stream';
}

function createAbortError(message = 'Model download aborted') {
  if (typeof DOMException !== 'undefined') {
    return new DOMException(message, 'AbortError');
  }
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function createBudgetExceededError(neededMB, budgetMB, detail = '') {
  const msg = `MODEL_BUDGET_EXCEEDED: Required ${neededMB.toFixed(1)} MB exceeds client budget ${budgetMB} MB${detail ? ` (${detail})` : ''}`;
  const err = new Error(msg);
  err.code = 'MODEL_BUDGET_EXCEEDED';
  return err;
}

function yieldMacrotask() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function isDedicatedWorkerContext() {
  try {
    return (
      typeof WorkerGlobalScope !== 'undefined' &&
      typeof self !== 'undefined' &&
      self instanceof WorkerGlobalScope
    );
  } catch {
    return false;
  }
}

// ---------------- Pure-JS Incremental SHA-256 (FIPS 180-4) ----------------
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export class IncrementalSha256 {
  constructor() {
    this._h = new Uint32Array([
      0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
      0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ]);
    this._w = new Uint32Array(64);
    this._block = new Uint8Array(64);
    this._blockLen = 0;
    this._bytesTotal = 0;
  }

  _compress(buf, offset) {
    const w = this._w;
    for (let i = 0; i < 16; i++) {
      const j = offset + i * 4;
      w[i] =
        ((buf[j] << 24) | (buf[j + 1] << 16) | (buf[j + 2] << 8) | buf[j + 3]) >>> 0;
    }
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    const h = this._h;
    let a = h[0];
    let b = h[1];
    let c = h[2];
    let d = h[3];
    let e = h[4];
    let f = h[5];
    let g = h[6];
    let hh = h[7];

    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (hh + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      hh = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h[0] = (h[0] + a) >>> 0;
    h[1] = (h[1] + b) >>> 0;
    h[2] = (h[2] + c) >>> 0;
    h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0;
    h[5] = (h[5] + f) >>> 0;
    h[6] = (h[6] + g) >>> 0;
    h[7] = (h[7] + hh) >>> 0;
  }

  update(input) {
    const data = input instanceof Uint8Array ? input : new Uint8Array(input);
    const len = data.byteLength;
    if (len === 0) return this;
    this._bytesTotal += len;

    let pos = 0;
    if (this._blockLen > 0) {
      const needed = 64 - this._blockLen;
      if (len < needed) {
        this._block.set(data, this._blockLen);
        this._blockLen += len;
        return this;
      }
      this._block.set(data.subarray(0, needed), this._blockLen);
      this._compress(this._block, 0);
      this._blockLen = 0;
      pos = needed;
    }

    while (pos + 64 <= len) {
      this._compress(data, pos);
      pos += 64;
    }

    if (pos < len) {
      const rem = len - pos;
      this._block.set(data.subarray(pos), 0);
      this._blockLen = rem;
    }
    return this;
  }

  digestHex() {
    const block = new Uint8Array(64);
    block.set(this._block.subarray(0, this._blockLen));
    let len = this._blockLen;
    block[len++] = 0x80;

    if (len > 56) {
      block.fill(0, len, 64);
      this._compress(block, 0);
      block.fill(0, 0, 56);
    } else {
      block.fill(0, len, 56);
    }

    const totalBits = this._bytesTotal * 8;
    const hi = Math.floor(totalBits / 0x100000000) >>> 0;
    const lo = totalBits >>> 0;
    block[56] = (hi >>> 24) & 0xff;
    block[57] = (hi >>> 16) & 0xff;
    block[58] = (hi >>> 8) & 0xff;
    block[59] = hi & 0xff;
    block[60] = (lo >>> 24) & 0xff;
    block[61] = (lo >>> 16) & 0xff;
    block[62] = (lo >>> 8) & 0xff;
    block[63] = lo & 0xff;
    this._compress(block, 0);

    let hex = '';
    for (let i = 0; i < 8; i++) {
      hex += this._h[i].toString(16).padStart(8, '0');
    }
    return hex;
  }
}

// ---------------- Cross-Context Mutex ----------------
let inProcessMutex = Promise.resolve();

async function withCacheLock(fn, options = {}) {
  const lockName = options.lockName || OPFS_LOCK_NAME;
  const locksApi = options.locksApi ?? globalThis.navigator?.locks;
  if (locksApi && typeof locksApi.request === 'function') {
    return locksApi.request(lockName, { mode: 'exclusive' }, async () => fn());
  }
  const next = inProcessMutex.then(fn, fn);
  inProcessMutex = next.catch(() => {});
  return next;
}

// ---------------- Path & Index Helpers ----------------
function normalizeRelPath(relPath) {
  return String(relPath || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/{2,}/g, '/')
    .trim();
}

function normalizeModelId(modelId) {
  const clean = String(modelId || '').replace(/^\/+|\/+$/g, '').trim();
  if (!clean) return '';
  const spec = getModelSpec(clean);
  return spec ? spec.id : clean;
}

function resolveModelIdFromRelPath(relPath) {
  const clean = normalizeRelPath(relPath);
  if (!clean) return '';
  let bestMatch = '';
  for (const spec of Object.values(MODEL_COMPONENTS)) {
    if ((clean === spec.id || clean.startsWith(`${spec.id}/`)) && spec.id.length > bestMatch.length) {
      bestMatch = spec.id;
    }
  }
  if (bestMatch) return bestMatch;
  const parts = clean.split('/').filter(Boolean);
  if (parts.length >= 2) return `${parts[0]}/${parts[1]}`;
  return parts[0] || '';
}

function makeCompleteModelKey(modelId, variantKey = 'default') {
  const cleanId = normalizeModelId(modelId);
  const cleanVar = String(variantKey || 'default').trim() || 'default';
  return cleanId ? `${cleanId}::${cleanVar}` : '';
}

function parseCompleteModelKey(rawKey, entry = null) {
  const str = String(rawKey || '').trim();
  if (!str) return { modelId: '', variantKey: 'default' };
  const sepIdx = str.indexOf('::');
  if (sepIdx !== -1) {
    const modelId = normalizeModelId(str.slice(0, sepIdx));
    const variantKey = str.slice(sepIdx + 2).trim() || String(entry?.variantKey || 'default');
    return { modelId, variantKey };
  }
  const modelId = normalizeModelId(str);
  const variantKey = String(entry?.variantKey || 'default').trim() || 'default';
  return { modelId, variantKey };
}

function hasCompleteModel(completeModels, modelId, variantKey = null) {
  if (!completeModels || typeof completeModels !== 'object') return false;
  const cleanId = normalizeModelId(modelId);
  if (!cleanId) return false;
  if (variantKey) {
    const exactKey = makeCompleteModelKey(cleanId, variantKey);
    if (completeModels[exactKey]) return true;
    const legacy = completeModels[cleanId];
    if (legacy && (!legacy.variantKey || legacy.variantKey === variantKey)) return true;
    return false;
  }
  if (completeModels[cleanId]) return true;
  const prefix = `${cleanId}::`;
  return Object.keys(completeModels).some((k) => k.startsWith(prefix));
}

function deleteCompleteModelsForModel(completeModels, modelId, variantKey = null) {
  if (!completeModels || typeof completeModels !== 'object') return;
  const cleanId = normalizeModelId(modelId);
  if (!cleanId) return;
  if (variantKey) {
    delete completeModels[makeCompleteModelKey(cleanId, variantKey)];
    const legacy = completeModels[cleanId];
    if (legacy && (!legacy.variantKey || legacy.variantKey === variantKey)) {
      delete completeModels[cleanId];
    }
    return;
  }
  delete completeModels[cleanId];
  const prefix = `${cleanId}::`;
  for (const k of Object.keys(completeModels)) {
    if (k.startsWith(prefix)) delete completeModels[k];
  }
}

function createEmptyIndex(budgetMB = CLIENT_CACHE_DEFAULT_BUDGET_MB) {
  return {
    schemaVersion: 1,
    budgetMB: Math.min(CLIENT_CACHE_HARD_CEILING_MB, Math.max(1, Number(budgetMB) || CLIENT_CACHE_DEFAULT_BUDGET_MB)),
    entries: {},
    partial: {},
    completeModels: {},
  };
}

function normalizeIndex(raw, fallbackBudgetMB = CLIENT_CACHE_DEFAULT_BUDGET_MB) {
  const base = createEmptyIndex(fallbackBudgetMB);
  if (!raw || typeof raw !== 'object') return base;
  if (Number.isFinite(Number(raw.budgetMB))) {
    base.budgetMB = Math.min(CLIENT_CACHE_HARD_CEILING_MB, Math.max(1, Number(raw.budgetMB)));
  }
  if (raw.entries && typeof raw.entries === 'object') {
    for (const [k, v] of Object.entries(raw.entries)) {
      const cleanKey = normalizeRelPath(k);
      if (!cleanKey || !v || typeof v !== 'object') continue;
      base.entries[cleanKey] = {
        modelId: normalizeModelId(v.modelId || resolveModelIdFromRelPath(cleanKey)),
        bytes: Math.max(0, Number(v.bytes) || 0),
        sha256: typeof v.sha256 === 'string' ? v.sha256.toLowerCase() : '',
        lastUsedAt: Number(v.lastUsedAt) || Date.now(),
        pinned: Boolean(v.pinned),
      };
    }
  }
  if (raw.partial && typeof raw.partial === 'object') {
    for (const [k, v] of Object.entries(raw.partial)) {
      const cleanKey = normalizeRelPath(k);
      if (!cleanKey || !v || typeof v !== 'object') continue;
      base.partial[cleanKey] = {
        modelId: normalizeModelId(v.modelId || resolveModelIdFromRelPath(cleanKey)),
        bytesDownloaded: Math.max(0, Number(v.bytesDownloaded) || 0),
        totalBytes: v.totalBytes === null || v.totalBytes === undefined ? null : Math.max(0, Number(v.totalBytes) || 0),
        etag: typeof v.etag === 'string' ? v.etag : '',
        sha256Expected: typeof v.sha256Expected === 'string' ? v.sha256Expected.toLowerCase() : '',
        lastUsedAt: Number(v.lastUsedAt) || Date.now(),
      };
    }
  }
  if (raw.completeModels && typeof raw.completeModels === 'object') {
    for (const [k, v] of Object.entries(raw.completeModels)) {
      if (!v) continue;
      const parsed = parseCompleteModelKey(k, typeof v === 'object' ? v : null);
      if (!parsed.modelId) continue;
      const compositeKey = makeCompleteModelKey(parsed.modelId, parsed.variantKey);
      if (v === true) {
        base.completeModels[compositeKey] = {
          modelId: parsed.modelId,
          completedAt: Date.now(),
          variantKey: parsed.variantKey,
          bytes: 0,
        };
      } else if (typeof v === 'object') {
        base.completeModels[compositeKey] = {
          modelId: parsed.modelId,
          completedAt: Number(v.completedAt) || Date.now(),
          variantKey: parsed.variantKey,
          bytes: Math.max(0, Number(v.bytes) || 0),
        };
      }
    }
  }
  return base;
}

function clampBudgetMB(budgetMB) {
  const num = Number(budgetMB ?? CLIENT_CACHE_DEFAULT_BUDGET_MB);
  if (!Number.isFinite(num) || num <= 0) return CLIENT_CACHE_DEFAULT_BUDGET_MB;
  return Math.min(CLIENT_CACHE_HARD_CEILING_MB, Math.floor(num));
}

function clampChunkBytes(chunkBytes) {
  const num = Number(chunkBytes ?? DEFAULT_RANGE_CHUNK_BYTES);
  if (!Number.isFinite(num) || num <= 0) return DEFAULT_RANGE_CHUNK_BYTES;
  return Math.min(MAX_RANGE_CHUNK_BYTES, Math.max(MIN_RANGE_CHUNK_BYTES, Math.floor(num)));
}

// ---------------- OPFS Low-Level Helpers ----------------
async function resolveOpfsModelsDir(options = {}) {
  if (options.rootDirHandle) {
    return options.rootDirHandle;
  }
  if (options.useCacheStorageOnly) return null;
  const storage = options.storageApi ?? globalThis.navigator?.storage;
  if (!storage || typeof storage.getDirectory !== 'function') {
    return null;
  }
  try {
    const root = await storage.getDirectory();
    if (!root || typeof root.getDirectoryHandle !== 'function') return null;
    return await root.getDirectoryHandle(OPFS_MODELS_DIR, { create: true });
  } catch {
    return null;
  }
}

async function getOpfsDirForRelPath(rootDir, relPath, create = false) {
  const clean = normalizeRelPath(relPath);
  const parts = clean.split('/').filter(Boolean);
  if (parts.length === 0) throw new Error(`Invalid relative path: "${relPath}"`);
  const leafName = parts.pop();
  let dir = rootDir;
  for (const seg of parts) {
    dir = await dir.getDirectoryHandle(seg, { create });
  }
  return { dir, leafName, parts };
}

async function getOpfsFileHandle(rootDir, relPath, create = false) {
  const { dir, leafName } = await getOpfsDirForRelPath(rootDir, relPath, create);
  return dir.getFileHandle(leafName, { create });
}

async function removeOpfsFileIfExists(rootDir, relPath) {
  try {
    const { dir, leafName } = await getOpfsDirForRelPath(rootDir, relPath, false);
    await dir.removeEntry(leafName);
  } catch {
    // Ignore NotFoundError
  }
}

async function removeOpfsModelSubtree(rootDir, modelId) {
  const parts = normalizeModelId(modelId).split('/').filter(Boolean);
  if (parts.length === 0) return;
  try {
    let parent = rootDir;
    for (let i = 0; i < parts.length - 1; i++) {
      parent = await parent.getDirectoryHandle(parts[i], { create: false });
    }
    await parent.removeEntry(parts[parts.length - 1], { recursive: true });
  } catch {
    // Ignore if already absent
  }
}

async function readOpfsFileAsUint8Array(fileHandle) {
  const file = await fileHandle.getFile();
  const ab = await file.arrayBuffer();
  return new Uint8Array(ab);
}

async function writeOpfsBytesFull(fileHandle, bytes, preferSync = false) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if ((preferSync || isDedicatedWorkerContext()) && typeof fileHandle.createSyncAccessHandle === 'function') {
    const access = await fileHandle.createSyncAccessHandle();
    try {
      access.truncate(0);
      if (data.byteLength > 0) {
        access.write(data, { at: 0 });
      }
      if (typeof access.flush === 'function') access.flush();
    } finally {
      if (typeof access.close === 'function') access.close();
    }
    return;
  }
  const writable = await fileHandle.createWritable({ keepExistingData: false });
  try {
    if (data.byteLength > 0) {
      await writable.write(data);
    }
  } finally {
    await writable.close();
  }
}

async function openOpfsPartWriter(fileHandle, startOffset = 0, truncateFirst = false, preferSync = false) {
  if ((preferSync || isDedicatedWorkerContext()) && typeof fileHandle.createSyncAccessHandle === 'function') {
    const access = await fileHandle.createSyncAccessHandle();
    let pos = truncateFirst ? 0 : startOffset;
    if (truncateFirst) {
      access.truncate(0);
    }
    let closed = false;
    return {
      async write(chunk) {
        const data = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
        if (data.byteLength === 0) return;
        access.write(data, { at: pos });
        pos += data.byteLength;
      },
      async close() {
        if (closed) return;
        closed = true;
        try {
          if (typeof access.flush === 'function') access.flush();
        } finally {
          if (typeof access.close === 'function') access.close();
        }
      },
    };
  }

  const keepExistingData = !truncateFirst && startOffset > 0;
  const writable = await fileHandle.createWritable({ keepExistingData });
  let pos = truncateFirst ? 0 : startOffset;
  let seeked = false;
  if (truncateFirst && typeof writable.truncate === 'function') {
    await writable.truncate(0);
  }
  if (!truncateFirst && startOffset > 0 && typeof writable.seek === 'function') {
    await writable.seek(startOffset);
    seeked = true;
  }
  let closed = false;
  return {
    async write(chunk) {
      const data = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
      if (data.byteLength === 0) return;
      if (pos > 0 && !seeked && typeof writable.seek !== 'function') {
        await writable.write({ type: 'write', position: pos, data });
      } else {
        await writable.write(data);
      }
      pos += data.byteLength;
    },
    async close() {
      if (closed) return;
      closed = true;
      await writable.close();
    },
  };
}

async function writeOpfsChunk(fileHandle, chunk, offset, truncateFirst = false, preferSync = false) {
  const data = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
  if ((preferSync || isDedicatedWorkerContext()) && typeof fileHandle.createSyncAccessHandle === 'function') {
    const access = await fileHandle.createSyncAccessHandle();
    try {
      if (truncateFirst) {
        access.truncate(0);
      }
      if (data.byteLength > 0) {
        access.write(data, { at: offset });
      }
      if (typeof access.flush === 'function') access.flush();
    } finally {
      if (typeof access.close === 'function') access.close();
    }
    return;
  }

  const keepExistingData = !truncateFirst && offset > 0;
  const writable = await fileHandle.createWritable({ keepExistingData });
  try {
    if (truncateFirst && typeof writable.truncate === 'function') {
      await writable.truncate(0);
    }
    if (data.byteLength > 0) {
      if (offset > 0) {
        if (typeof writable.seek === 'function') {
          await writable.seek(offset);
          await writable.write(data);
        } else {
          await writable.write({ type: 'write', position: offset, data });
        }
      } else {
        await writable.write(data);
      }
    }
  } finally {
    await writable.close();
  }
}

async function hashOpfsFileIncremental(fileHandle, chunkBytes, signal, onChunkProgress, preferSync = false) {
  const hasher = new IncrementalSha256();
  let totalBytes = 0;

  if ((preferSync || isDedicatedWorkerContext()) && typeof fileHandle.createSyncAccessHandle === 'function') {
    const access = await fileHandle.createSyncAccessHandle();
    try {
      totalBytes = access.getSize();
      let pos = 0;
      while (pos < totalBytes) {
        if (signal?.aborted) throw createAbortError();
        const len = Math.min(chunkBytes, totalBytes - pos);
        const buf = new Uint8Array(len);
        access.read(buf, { at: pos });
        hasher.update(buf);
        pos += len;
        if (typeof onChunkProgress === 'function') {
          onChunkProgress(pos, totalBytes);
        }
        if (pos < totalBytes) await yieldMacrotask();
      }
    } finally {
      if (typeof access.close === 'function') access.close();
    }
    return { sha256: hasher.digestHex(), bytes: totalBytes };
  }

  const file = await fileHandle.getFile();
  totalBytes = Number(file.size) || 0;
  let pos = 0;
  while (pos < totalBytes) {
    if (signal?.aborted) throw createAbortError();
    const end = Math.min(totalBytes, pos + chunkBytes);
    const slice = file.slice(pos, end);
    const ab = await slice.arrayBuffer();
    if (signal?.aborted) throw createAbortError();
    hasher.update(new Uint8Array(ab));
    pos = end;
    if (typeof onChunkProgress === 'function') {
      onChunkProgress(pos, totalBytes);
    }
    if (pos < totalBytes) await yieldMacrotask();
  }
  return { sha256: hasher.digestHex(), bytes: totalBytes };
}

async function promotePartFileOpfs(rootDir, partRelPath, finalRelPath, chunkBytes, preferSync = false) {
  const { dir: partDir, leafName: partName } = await getOpfsDirForRelPath(rootDir, partRelPath, false);
  const { dir: finalDir, leafName: finalName } = await getOpfsDirForRelPath(rootDir, finalRelPath, true);
  const partHandle = await partDir.getFileHandle(partName, { create: false });

  if (typeof partHandle.move === 'function') {
    try {
      await partHandle.move(finalDir, finalName);
      return;
    } catch {
      // Fall back to streaming copy + delete if .move() is unsupported across browsers
    }
  }

  const finalHandle = await finalDir.getFileHandle(finalName, { create: true });
  const file = await partHandle.getFile();
  const totalBytes = Number(file.size) || 0;
  let pos = 0;
  let first = true;
  if (totalBytes === 0) {
    await writeOpfsChunk(finalHandle, new Uint8Array(0), 0, true, preferSync);
  } else {
    while (pos < totalBytes) {
      const end = Math.min(totalBytes, pos + chunkBytes);
      const ab = await file.slice(pos, end).arrayBuffer();
      await writeOpfsChunk(finalHandle, new Uint8Array(ab), pos, first, preferSync);
      first = false;
      pos = end;
      if (pos < totalBytes) await yieldMacrotask();
    }
  }
  await partDir.removeEntry(partName);
}

// ---------------- Storage Backend Adapter (OPFS or CacheStorage) ----------------
async function createStorageAdapter(options = {}) {
  const opfsDir = await resolveOpfsModelsDir(options);
  if (opfsDir) {
    return {
      kind: 'opfs',
      rootDir: opfsDir,
      preferSync: Boolean(options.preferSyncAccessHandle),
      async readIndex(fallbackBudgetMB) {
        try {
          const fh = await opfsDir.getFileHandle('_index.json', { create: false });
          const bytes = await readOpfsFileAsUint8Array(fh);
          const text = new TextDecoder().decode(bytes);
          return normalizeIndex(JSON.parse(text), fallbackBudgetMB);
        } catch {
          return createEmptyIndex(fallbackBudgetMB);
        }
      },
      async writeIndex(index) {
        const fh = await opfsDir.getFileHandle('_index.json', { create: true });
        const encoded = new TextEncoder().encode(JSON.stringify(index, null, 2));
        await writeOpfsBytesFull(fh, encoded, this.preferSync);
      },
      async hasFile(relPath) {
        try {
          const fh = await getOpfsFileHandle(opfsDir, relPath, false);
          const file = await fh.getFile();
          return { exists: true, size: Number(file.size) || 0, fileHandle: fh, file };
        } catch {
          return { exists: false, size: 0, fileHandle: null, file: null };
        }
      },
      async getFileResponse(relPath) {
        try {
          const fh = await getOpfsFileHandle(opfsDir, relPath, false);
          const file = await fh.getFile();
          const size = Number(file.size) || 0;
          const headers = {
            'Content-Type': guessContentType(relPath),
            'Content-Length': String(size),
          };
          if (typeof Blob !== 'undefined' && file instanceof Blob) {
            return new Response(file, { status: 200, headers });
          }
          const ab = await file.arrayBuffer();
          return new Response(ab, { status: 200, headers });
        } catch {
          return null;
        }
      },
      async readFileBuffer(relPath) {
        try {
          const fh = await getOpfsFileHandle(opfsDir, relPath, false);
          const file = await fh.getFile();
          const ab = await file.arrayBuffer();
          return ab.slice(0);
        } catch {
          return null;
        }
      },
      async writeCompleteFile(relPath, bytes) {
        const fh = await getOpfsFileHandle(opfsDir, relPath, true);
        await writeOpfsBytesFull(fh, bytes, this.preferSync);
      },
      async deleteFile(relPath) {
        await removeOpfsFileIfExists(opfsDir, relPath);
      },
      async deleteModelDir(modelId) {
        await removeOpfsModelSubtree(opfsDir, modelId);
      },
    };
  }

  const cacheStorage = options.cacheStorage ?? globalThis.caches;
  const fallbackCacheName = options.fallbackCacheName || DEFAULT_FALLBACK_CACHE_NAME;
  if (!cacheStorage || typeof cacheStorage.open !== 'function') {
    const err = new Error('MODEL_CACHE_UNAVAILABLE: Neither OPFS nor CacheStorage is available');
    err.code = 'MODEL_CACHE_UNAVAILABLE';
    throw err;
  }
  const cache = await cacheStorage.open(fallbackCacheName);

  return {
    kind: 'cache-storage',
    cache,
    cacheName: fallbackCacheName,
    async readIndex(fallbackBudgetMB) {
      try {
        const res = await cache.match(CACHE_STORAGE_INDEX_KEY);
        if (!res) return createEmptyIndex(fallbackBudgetMB);
        const parsed = await res.json();
        return normalizeIndex(parsed, fallbackBudgetMB);
      } catch {
        return createEmptyIndex(fallbackBudgetMB);
      }
    },
    async writeIndex(index) {
      const json = JSON.stringify(index, null, 2);
      await cache.put(
        CACHE_STORAGE_INDEX_KEY,
        new Response(json, {
          status: 200,
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
        })
      );
    },
    async hasFile(relPath) {
      const key = `${CACHE_STORAGE_FILE_PREFIX}${normalizeRelPath(relPath)}`;
      const res = await cache.match(key);
      if (!res) return { exists: false, size: 0 };
      const lenHeader = Number(res.headers?.get?.('content-length'));
      if (Number.isFinite(lenHeader) && lenHeader >= 0) {
        return { exists: true, size: lenHeader };
      }
      const ab = await res.clone().arrayBuffer();
      return { exists: true, size: ab.byteLength };
    },
    async getFileResponse(relPath) {
      const key = `${CACHE_STORAGE_FILE_PREFIX}${normalizeRelPath(relPath)}`;
      const res = await cache.match(key);
      return res || null;
    },
    async readFileBuffer(relPath) {
      const key = `${CACHE_STORAGE_FILE_PREFIX}${normalizeRelPath(relPath)}`;
      const res = await cache.match(key);
      if (!res) return null;
      return await res.arrayBuffer();
    },
    async writeCompleteFile(relPath, bytes) {
      const clean = normalizeRelPath(relPath);
      const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
      const key = `${CACHE_STORAGE_FILE_PREFIX}${clean}`;
      await cache.put(
        key,
        new Response(data, {
          status: 200,
          headers: {
            'Content-Type': guessContentType(clean),
            'Content-Length': String(data.byteLength),
          },
        })
      );
    },
    async deleteFile(relPath) {
      const key = `${CACHE_STORAGE_FILE_PREFIX}${normalizeRelPath(relPath)}`;
      await cache.delete(key);
    },
    async deleteModelDir() {
      // Flat key space in CacheStorage; individual files already deleted via deleteFile
    },
  };
}

// ---------------- Budget Calculation & LRU Eviction ----------------
function summarizeCachedModels(index) {
  const models = new Map(); // modelId -> { modelId, bytes, lastUsedAt, entryKeys, partialKeys, pinned, complete }

  const ensureModelBucket = (modelId) => {
    const id = normalizeModelId(modelId);
    let bucket = models.get(id);
    if (!bucket) {
      bucket = {
        modelId: id,
        bytes: 0,
        lastUsedAt: Infinity,
        entryKeys: [],
        partialKeys: [],
        pinned: false,
        complete: hasCompleteModel(index.completeModels, id),
      };
      models.set(id, bucket);
    }
    return bucket;
  };

  for (const [relPath, entry] of Object.entries(index.entries || {})) {
    const id = normalizeModelId(entry.modelId || resolveModelIdFromRelPath(relPath));
    if (!id) continue;
    const bucket = ensureModelBucket(id);
    bucket.bytes += Math.max(0, Number(entry.bytes) || 0);
    bucket.lastUsedAt = Math.min(bucket.lastUsedAt, Number(entry.lastUsedAt) || 0);
    if (entry.pinned) bucket.pinned = true;
    bucket.entryKeys.push(relPath);
  }

  for (const [relPath, partial] of Object.entries(index.partial || {})) {
    const id = normalizeModelId(partial.modelId || resolveModelIdFromRelPath(relPath));
    if (!id) continue;
    const bucket = ensureModelBucket(id);
    bucket.bytes += Math.max(0, Number(partial.bytesDownloaded) || 0);
    bucket.lastUsedAt = Math.min(bucket.lastUsedAt, Number(partial.lastUsedAt) || 0);
    bucket.partialKeys.push(relPath);
  }

  for (const bucket of models.values()) {
    if (!Number.isFinite(bucket.lastUsedAt)) bucket.lastUsedAt = 0;
  }

  return models;
}

async function evictModelFromAdapter(adapter, index, modelBucket) {
  let freedBytes = 0;
  for (const relPath of modelBucket.entryKeys) {
    freedBytes += Math.max(0, Number(index.entries[relPath]?.bytes) || 0);
    await adapter.deleteFile(relPath);
    delete index.entries[relPath];
  }
  for (const relPath of modelBucket.partialKeys) {
    freedBytes += Math.max(0, Number(index.partial[relPath]?.bytesDownloaded) || 0);
    await adapter.deleteFile(`${relPath}.part`);
    delete index.partial[relPath];
  }
  deleteCompleteModelsForModel(index.completeModels, modelBucket.modelId);
  await adapter.deleteModelDir(modelBucket.modelId);
  return freedBytes;
}

function parseContentRangeHeader(headerValue) {
  if (!headerValue) return null;
  const m = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(String(headerValue).trim());
  if (!m) return null;
  const start = Number(m[1]);
  const end = Number(m[2]);
  const total = m[3] === '*' ? null : Number(m[3]);
  return { start, end, total };
}

async function streamResponseIntoChunks(res, onChunk, signal) {
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    try {
      while (true) {
        if (signal?.aborted) {
          try { await reader.cancel(); } catch {}
          throw createAbortError();
        }
        const { done, value } = await reader.read();
        if (done) break;
        if (signal?.aborted) {
          try { await reader.cancel(); } catch {}
          throw createAbortError();
        }
        if (value && value.byteLength > 0) {
          await onChunk(value instanceof Uint8Array ? value : new Uint8Array(value));
        }
      }
    } finally {
      try { reader.releaseLock(); } catch {}
    }
    return;
  }

  const ab = await res.arrayBuffer();
  if (signal?.aborted) throw createAbortError();
  const full = new Uint8Array(ab);
  await onChunk(full);
}

// ---------------- Progress Throttle Helper ----------------
function createProgressEmitter(onProgress) {
  let lastEmitMs = 0;
  return (payload, force = false) => {
    if (typeof onProgress !== 'function') return;
    const now = Date.now();
    if (!force && now - lastEmitMs < PROGRESS_THROTTLE_MS) return;
    lastEmitMs = now;
    try {
      onProgress(payload);
    } catch {
      // Never let UI listener errors abort cache operations
    }
  };
}

// ---------------- Download & Verify File (OPFS) ----------------
async function downloadAndVerifyOpfsFile({
  adapter,
  index,
  cleanBackend,
  modelId,
  relPath,
  expectedBytes,
  expectedSha256,
  chunkBytes,
  fetchImpl,
  signal,
  pinned,
  onFileProgress,
}) {
  const partRelPath = `${relPath}.part`;
  const existingPart = await adapter.hasFile(partRelPath);
  const partialMeta = index.partial[relPath];

  let offset = 0;
  let savedEtag = '';
  if (
    existingPart.exists &&
    existingPart.size > 0 &&
    partialMeta &&
    (!expectedSha256 || !partialMeta.sha256Expected || partialMeta.sha256Expected === expectedSha256) &&
    (expectedBytes === null || existingPart.size <= expectedBytes)
  ) {
    offset = existingPart.size;
    savedEtag = partialMeta.etag || '';
  }

  const partHandle = await getOpfsFileHandle(adapter.rootDir, partRelPath, true);
  let knownTotalBytes = expectedBytes;
  const fileUrl = `${cleanBackend}/api/v1/models/${relPath}`;

  if (offset === 0 && knownTotalBytes === 0) {
    await writeOpfsChunk(partHandle, new Uint8Array(0), 0, true, adapter.preferSync);
  }

  let attemptsWithoutRange = 0;
  while (knownTotalBytes === null || offset < knownTotalBytes) {
    if (signal?.aborted) throw createAbortError();

    const isZeroByteTarget = knownTotalBytes === 0;
    const headers = {};
    if (!isZeroByteTarget) {
      const end =
        knownTotalBytes !== null
          ? Math.min(knownTotalBytes - 1, offset + chunkBytes - 1)
          : offset + chunkBytes - 1;
      headers.Range = `bytes=${offset}-${end}`;
      if (offset > 0 && savedEtag) {
        headers['If-Range'] = savedEtag;
      }
    }

    const res = await fetchImpl(fileUrl, {
      method: 'GET',
      headers,
      cache: 'no-store',
      signal,
    });

    if (signal?.aborted) throw createAbortError();

    if (res.status === 416 && attemptsWithoutRange === 0) {
      attemptsWithoutRange += 1;
      offset = 0;
      savedEtag = '';
      await writeOpfsChunk(partHandle, new Uint8Array(0), 0, true, adapter.preferSync);
      continue;
    }

    if (!res.ok && res.status !== 206) {
      throw new Error(`Failed to fetch model file ${relPath}: HTTP ${res.status}`);
    }

    const respEtag = res.headers?.get?.('etag') || res.headers?.get?.('ETag') || savedEtag || '';
    savedEtag = respEtag;

    const persistPartialCheckpoint = async () => {
      index.partial[relPath] = {
        modelId,
        bytesDownloaded: offset,
        totalBytes: knownTotalBytes,
        etag: savedEtag,
        sha256Expected: expectedSha256 || '',
        lastUsedAt: Date.now(),
      };
      await adapter.writeIndex(index);
    };

    if (res.status === 200) {
      // Server returned full body (e.g., If-Range ETag changed or Range ignored) -> truncate .part to 0!
      offset = 0;
      const cl = Number(res.headers?.get?.('content-length'));
      if (Number.isFinite(cl) && cl >= 0) {
        knownTotalBytes = cl;
      }

      // Keep one OPFS write handle open per chunkBytes (8-16 MB) part and checkpoint _index.json once per part
      let partWriter = null;
      let isFirstPart = true;
      let bytesInCurrentPart = 0;
      try {
        await streamResponseIntoChunks(
          res,
          async (chunk) => {
            let pos = 0;
            while (pos < chunk.byteLength) {
              if (signal?.aborted) throw createAbortError();
              if (!partWriter) {
                partWriter = await openOpfsPartWriter(partHandle, offset, isFirstPart, adapter.preferSync);
                isFirstPart = false;
              }
              const spaceLeft = Math.max(1, chunkBytes - bytesInCurrentPart);
              const take = Math.min(chunk.byteLength - pos, spaceLeft);
              const sub = chunk.subarray(pos, pos + take);
              await partWriter.write(sub);
              offset += sub.byteLength;
              bytesInCurrentPart += sub.byteLength;
              pos += take;
              onFileProgress(offset, knownTotalBytes ?? offset, 'downloading', false);

              if (bytesInCurrentPart >= chunkBytes) {
                await partWriter.close();
                partWriter = null;
                await persistPartialCheckpoint();
                bytesInCurrentPart = 0;
                await yieldMacrotask();
              }
            }
          },
          signal
        );
        if (isFirstPart && offset === 0) {
          // Empty 0-byte 200 OK file: ensure .part is truncated cleanly
          await writeOpfsChunk(partHandle, new Uint8Array(0), 0, true, adapter.preferSync);
        }
      } finally {
        if (partWriter) {
          await partWriter.close();
          partWriter = null;
        }
        if (bytesInCurrentPart > 0) {
          await persistPartialCheckpoint();
        }
      }

      if (knownTotalBytes === null) {
        knownTotalBytes = offset;
      }
      break;
    }

    // HTTP 206 Partial Content
    const cr = parseContentRangeHeader(res.headers?.get?.('content-range'));
    let truncateForPart = offset === 0;
    if (cr) {
      if (cr.total !== null) knownTotalBytes = cr.total;
      if (cr.start === 0 && offset > 0) {
        offset = 0;
        truncateForPart = true;
      } else if (cr.start !== offset) {
        throw new Error(`Unexpected Content-Range start ${cr.start} (expected ${offset}) for ${relPath}`);
      }
    }

    // Keep ONE OPFS write handle open for this entire Range part (8-16 MB) and write _index.json once at part completion
    let bytesInThisChunk = 0;
    const partWriter = await openOpfsPartWriter(partHandle, offset, truncateForPart, adapter.preferSync);
    try {
      await streamResponseIntoChunks(
        res,
        async (chunk) => {
          if (signal?.aborted) throw createAbortError();
          await partWriter.write(chunk);
          offset += chunk.byteLength;
          bytesInThisChunk += chunk.byteLength;
          onFileProgress(offset, knownTotalBytes ?? offset, 'downloading', false);
        },
        signal
      );
    } finally {
      await partWriter.close();
      if (bytesInThisChunk > 0 || truncateForPart) {
        await persistPartialCheckpoint();
      }
    }

    await yieldMacrotask();
    if (bytesInThisChunk === 0) break;
    if (knownTotalBytes !== null && offset >= knownTotalBytes) break;
  }

  // Verify full-file SHA-256 incrementally over streamed chunks
  onFileProgress(0, knownTotalBytes ?? offset, 'verifying', true);
  const { sha256: actualSha256, bytes: actualBytes } = await hashOpfsFileIncremental(
    partHandle,
    chunkBytes,
    signal,
    (verifiedPos, total) => onFileProgress(verifiedPos, total, 'verifying', false),
    adapter.preferSync
  );

  if (expectedBytes !== null && actualBytes !== expectedBytes) {
    await adapter.deleteFile(partRelPath);
    delete index.partial[relPath];
    await adapter.writeIndex(index);
    const err = new Error(
      `MODEL_SIZE_MISMATCH: ${relPath} size ${actualBytes} !== expected ${expectedBytes}`
    );
    err.code = 'MODEL_CHECKSUM_MISMATCH';
    throw err;
  }

  if (expectedSha256 && actualSha256 !== expectedSha256) {
    await adapter.deleteFile(partRelPath);
    delete index.partial[relPath];
    await adapter.writeIndex(index);
    const err = new Error(
      `MODEL_CHECKSUM_MISMATCH: ${relPath} sha256 ${actualSha256} !== expected ${expectedSha256}`
    );
    err.code = 'MODEL_CHECKSUM_MISMATCH';
    throw err;
  }

  // Promote .part -> final file and update _index.json
  await promotePartFileOpfs(adapter.rootDir, partRelPath, relPath, chunkBytes, adapter.preferSync);
  delete index.partial[relPath];
  index.entries[relPath] = {
    modelId,
    bytes: actualBytes,
    sha256: actualSha256,
    lastUsedAt: Date.now(),
    pinned: Boolean(pinned),
  };
  await adapter.writeIndex(index);
  return { bytes: actualBytes, sha256: actualSha256 };
}

// ---------------- Download & Verify File (CacheStorage Fallback) ----------------
async function downloadAndVerifyCacheStorageFile({
  adapter,
  index,
  cleanBackend,
  modelId,
  relPath,
  expectedBytes,
  expectedSha256,
  chunkBytes,
  fetchImpl,
  signal,
  pinned,
  onFileProgress,
}) {
  const fileUrl = `${cleanBackend}/api/v1/models/${relPath}`;
  let offset = 0;
  let savedEtag = '';
  let knownTotalBytes = expectedBytes;
  const chunks = [];
  const hasher = new IncrementalSha256();
  let attemptsWithoutRange = 0;

  while (knownTotalBytes === null || offset < knownTotalBytes) {
    if (signal?.aborted) throw createAbortError();

    const isZeroByteTarget = knownTotalBytes === 0;
    const headers = {};
    if (!isZeroByteTarget) {
      const end =
        knownTotalBytes !== null
          ? Math.min(knownTotalBytes - 1, offset + chunkBytes - 1)
          : offset + chunkBytes - 1;
      headers.Range = `bytes=${offset}-${end}`;
      if (offset > 0 && savedEtag) {
        headers['If-Range'] = savedEtag;
      }
    }

    const res = await fetchImpl(fileUrl, {
      method: 'GET',
      headers,
      cache: 'no-store',
      signal,
    });
    if (signal?.aborted) throw createAbortError();

    if (res.status === 416 && attemptsWithoutRange === 0) {
      attemptsWithoutRange += 1;
      offset = 0;
      savedEtag = '';
      chunks.length = 0;
      continue;
    }
    if (!res.ok && res.status !== 206) {
      throw new Error(`Failed to fetch model file ${relPath}: HTTP ${res.status}`);
    }

    savedEtag = res.headers?.get?.('etag') || res.headers?.get?.('ETag') || savedEtag || '';

    if (res.status === 200) {
      offset = 0;
      chunks.length = 0;
      const cl = Number(res.headers?.get?.('content-length'));
      if (Number.isFinite(cl) && cl >= 0) knownTotalBytes = cl;
      await streamResponseIntoChunks(
        res,
        async (chunk) => {
          if (signal?.aborted) throw createAbortError();
          chunks.push(chunk);
          offset += chunk.byteLength;
          onFileProgress(offset, knownTotalBytes ?? offset, 'downloading', false);
          await yieldMacrotask();
        },
        signal
      );
      if (knownTotalBytes === null) knownTotalBytes = offset;
      break;
    }

    const cr = parseContentRangeHeader(res.headers?.get?.('content-range'));
    if (cr) {
      if (cr.total !== null) knownTotalBytes = cr.total;
      if (cr.start === 0 && offset > 0) {
        offset = 0;
        chunks.length = 0;
      } else if (cr.start !== offset) {
        throw new Error(`Unexpected Content-Range start ${cr.start} (expected ${offset}) for ${relPath}`);
      }
    }

    let bytesInThisChunk = 0;
    await streamResponseIntoChunks(
      res,
      async (chunk) => {
        if (signal?.aborted) throw createAbortError();
        chunks.push(chunk);
        offset += chunk.byteLength;
        bytesInThisChunk += chunk.byteLength;
        onFileProgress(offset, knownTotalBytes ?? offset, 'downloading', false);
      },
      signal
    );

    await yieldMacrotask();
    if (bytesInThisChunk === 0) break;
    if (knownTotalBytes !== null && offset >= knownTotalBytes) break;
  }

  onFileProgress(0, offset, 'verifying', true);
  const full = new Uint8Array(offset);
  let writePos = 0;
  for (const c of chunks) {
    if (signal?.aborted) throw createAbortError();
    full.set(c, writePos);
    hasher.update(c);
    writePos += c.byteLength;
    onFileProgress(writePos, offset, 'verifying', false);
    if (writePos < offset) await yieldMacrotask();
  }
  const actualSha256 = hasher.digestHex();
  const actualBytes = full.byteLength;

  if (expectedBytes !== null && actualBytes !== expectedBytes) {
    const err = new Error(`MODEL_SIZE_MISMATCH: ${relPath} size ${actualBytes} !== expected ${expectedBytes}`);
    err.code = 'MODEL_CHECKSUM_MISMATCH';
    throw err;
  }
  if (expectedSha256 && actualSha256 !== expectedSha256) {
    const err = new Error(`MODEL_CHECKSUM_MISMATCH: ${relPath} sha256 ${actualSha256} !== expected ${expectedSha256}`);
    err.code = 'MODEL_CHECKSUM_MISMATCH';
    throw err;
  }

  await adapter.writeCompleteFile(relPath, full);
  delete index.partial[relPath];
  index.entries[relPath] = {
    modelId,
    bytes: actualBytes,
    sha256: actualSha256,
    lastUsedAt: Date.now(),
    pinned: Boolean(pinned),
  };
  await adapter.writeIndex(index);
  return { bytes: actualBytes, sha256: actualSha256 };
}

// ---------------- Public API ----------------
export async function getBudgetStatus(options = {}) {
  return withCacheLock(async () => {
    const adapter = await createStorageAdapter(options);
    const index = await adapter.readIndex(options.budgetMB);
    const modelMap = summarizeCachedModels(index);

    let usedBytes = 0;
    const models = [];
    for (const bucket of modelMap.values()) {
      usedBytes += bucket.bytes;
      models.push({
        modelId: bucket.modelId,
        bytes: bucket.bytes,
        lastUsedAt: bucket.lastUsedAt,
        complete: hasCompleteModel(index.completeModels, bucket.modelId),
      });
    }
    models.sort((a, b) => b.lastUsedAt - a.lastUsedAt);

    const budgetMB = clampBudgetMB(options.budgetMB ?? index.budgetMB);
    return {
      budgetMB,
      ceilingMB: CLIENT_CACHE_HARD_CEILING_MB,
      usedBytes,
      usedMB: Math.round((usedBytes / CLIENT_CACHE_BYTES_PER_MB) * 100) / 100,
      backend: adapter.kind,
      models,
    };
  }, options);
}

export async function ensureModelCached(backendUrl, modelId, variantKey = null, options = {}) {
  const {
    budgetMB = CLIENT_CACHE_DEFAULT_BUDGET_MB,
    pinnedModelIds = [],
    signal = null,
    onProgress = null,
    chunkBytes: rawChunkBytes,
  } = options;

  if (signal?.aborted) throw createAbortError();

  const cleanBackend = String(backendUrl || '').replace(/\/+$/, '');
  if (!cleanBackend) {
    throw new Error('backendUrl is required for ensureModelCached()');
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new Error('fetch is unavailable for ensureModelCached()');
  }

  const effectiveBudgetMB = clampBudgetMB(budgetMB);
  const effectiveBudgetBytes = effectiveBudgetMB * CLIENT_CACHE_BYTES_PER_MB;
  const chunkBytes = clampChunkBytes(rawChunkBytes);
  const emitProgress = createProgressEmitter(onProgress);

  return withCacheLock(async () => {
    if (signal?.aborted) throw createAbortError();

    const adapter = await createStorageAdapter(options);
    const index = await adapter.readIndex(effectiveBudgetMB);
    index.budgetMB = effectiveBudgetMB;

    // 1. Fetch manifest.json (cache: 'no-cache')
    const manifestRes = await fetchImpl(`${cleanBackend}/api/v1/models/manifest.json`, {
      method: 'GET',
      cache: 'no-cache',
      signal,
    });
    if (!manifestRes.ok) {
      throw new Error(`Failed to fetch models manifest.json: HTTP ${manifestRes.status}`);
    }
    const manifest = await manifestRes.json();
    if (signal?.aborted) throw createAbortError();

    // 2. Resolve modelId, variant, and file list
    const variantInfo = getFilesForVariant(modelId, variantKey);
    const resolvedModelId = variantInfo ? variantInfo.modelId : normalizeModelId(modelId);
    const manifestModelEntry = manifest?.models?.[resolvedModelId] || manifest?.models?.[modelId] || null;

    let filesList;
    if (variantInfo) {
      filesList = variantInfo.files;
    } else if (manifestModelEntry?.files && typeof manifestModelEntry.files === 'object') {
      filesList = Object.keys(manifestModelEntry.files);
    } else {
      throw new Error(`Unknown model "${modelId}" (not in catalog or manifest.json)`);
    }

    const fileSpecs = filesList.map((file) => {
      const relPath = normalizeRelPath(`${resolvedModelId}/${file}`);
      const meta = manifestModelEntry?.files?.[file] || null;
      const hasValidBytes =
        meta &&
        meta.bytes !== null &&
        meta.bytes !== undefined &&
        meta.bytes !== '' &&
        Number.isFinite(Number(meta.bytes)) &&
        Number(meta.bytes) >= 0;
      return {
        file,
        relPath,
        expectedBytes: hasValidBytes ? Number(meta.bytes) : null,
        expectedSha256: meta && typeof meta.sha256 === 'string' ? meta.sha256.toLowerCase() : null,
      };
    });

    const hasAllExactSizes = fileSpecs.every((f) => f.expectedBytes !== null);
    const requiredModelBytes = hasAllExactSizes
      ? fileSpecs.reduce((sum, f) => sum + f.expectedBytes, 0)
      : variantInfo?.approxBytes || 0;

    // Prune stale entries/partials for resolvedModelId not in the requested variant's file list
    const requiredRelPaths = new Set(fileSpecs.map((f) => f.relPath));
    let prunedStaleForModel = false;
    for (const [relPath, entry] of Object.entries(index.entries || {})) {
      const entryModelId = normalizeModelId(entry.modelId || resolveModelIdFromRelPath(relPath));
      if (entryModelId === resolvedModelId && !requiredRelPaths.has(relPath)) {
        await adapter.deleteFile(relPath);
        delete index.entries[relPath];
        prunedStaleForModel = true;
      }
    }
    for (const [relPath, partial] of Object.entries(index.partial || {})) {
      const partialModelId = normalizeModelId(partial.modelId || resolveModelIdFromRelPath(relPath));
      if (partialModelId === resolvedModelId && !requiredRelPaths.has(relPath)) {
        await adapter.deleteFile(`${relPath}.part`);
        delete index.partial[relPath];
        prunedStaleForModel = true;
      }
    }
    if (prunedStaleForModel) {
      deleteCompleteModelsForModel(index.completeModels, resolvedModelId);
      await adapter.writeIndex(index);
    }

    // 3. Enforce <= 1024 MB budget with pinned protection & LRU orphan eviction
    const hasExplicitPins = Array.isArray(options.pinnedModelIds);
    const explicitPinnedSet = new Set(pinnedModelIds.map(normalizeModelId).filter(Boolean));
    const pinnedSet = new Set(explicitPinnedSet);
    pinnedSet.add(resolvedModelId);

    // Synchronize persisted entry.pinned flags when caller supplies explicit pinnedModelIds
    // so stale previously-pinned models (e.g. a failed WebGPU turbo fallback) can be evicted cleanly.
    if (hasExplicitPins) {
      let pinChanged = false;
      for (const [relPath, entry] of Object.entries(index.entries || {})) {
        const entryModelId = normalizeModelId(entry.modelId || resolveModelIdFromRelPath(relPath));
        const nextPinned = explicitPinnedSet.has(entryModelId);
        if (Boolean(entry.pinned) !== nextPinned) {
          entry.pinned = nextPinned;
          pinChanged = true;
        }
      }
      if (pinChanged) {
        await adapter.writeIndex(index);
      }
    }

    const modelBuckets = summarizeCachedModels(index);
    const otherBuckets = [...modelBuckets.values()].filter((b) => b.modelId !== resolvedModelId);

    const pinnedOtherBytes = otherBuckets
      .filter((b) => pinnedSet.has(b.modelId))
      .reduce((sum, b) => sum + b.bytes, 0);

    if (pinnedOtherBytes + requiredModelBytes > effectiveBudgetBytes) {
      throw createBudgetExceededError(
        (pinnedOtherBytes + requiredModelBytes) / CLIENT_CACHE_BYTES_PER_MB,
        effectiveBudgetMB,
        `pinned models + ${resolvedModelId}`
      );
    }

    let projectedTotalBytes =
      otherBuckets.reduce((sum, b) => sum + b.bytes, 0) + requiredModelBytes;

    if (projectedTotalBytes > effectiveBudgetBytes) {
      const evictCandidates = otherBuckets
        .filter((b) => !pinnedSet.has(b.modelId))
        .sort((a, b) => a.lastUsedAt - b.lastUsedAt);

      for (const candidate of evictCandidates) {
        if (projectedTotalBytes <= effectiveBudgetBytes) break;
        const freed = await evictModelFromAdapter(adapter, index, candidate);
        projectedTotalBytes -= freed;
      }
      await adapter.writeIndex(index);
    }

    if (projectedTotalBytes > effectiveBudgetBytes) {
      throw createBudgetExceededError(
        projectedTotalBytes / CLIENT_CACHE_BYTES_PER_MB,
        effectiveBudgetMB,
        resolvedModelId
      );
    }

    // 4. Download missing/stale files & verify SHA-256
    const aggregateTotalBytes = requiredModelBytes;
    let completedFilesBytes = 0;
    let actualModelBytes = 0;
    const now = Date.now();

    for (const spec of fileSpecs) {
      if (signal?.aborted) throw createAbortError();

      const existingEntry = index.entries[spec.relPath];
      const existingFile = await adapter.hasFile(spec.relPath);
      const hashMatches =
        !spec.expectedSha256 || (existingEntry?.sha256 && existingEntry.sha256 === spec.expectedSha256);
      const sizeMatches =
        spec.expectedBytes === null || existingFile.size === spec.expectedBytes;

      if (existingFile.exists && existingEntry && hashMatches && sizeMatches) {
        existingEntry.lastUsedAt = now;
        existingEntry.pinned = hasExplicitPins
          ? explicitPinnedSet.has(resolvedModelId)
          : Boolean(existingEntry.pinned);
        completedFilesBytes += existingFile.size;
        actualModelBytes += existingFile.size;
        emitProgress(
          {
            modelId: resolvedModelId,
            file: spec.file,
            loadedBytes: completedFilesBytes,
            totalBytes: aggregateTotalBytes || completedFilesBytes,
            pct:
              aggregateTotalBytes > 0
                ? Math.min(99, Math.round((completedFilesBytes / aggregateTotalBytes) * 100))
                : 99,
            phase: 'downloading',
          },
          false
        );
        continue;
      }

      const onFileProgress = (fileLoaded, fileTotal, phase, force = false) => {
        const overallLoaded = completedFilesBytes + fileLoaded;
        const overallTotal = aggregateTotalBytes || completedFilesBytes + (fileTotal || fileLoaded);
        const pct =
          overallTotal > 0 ? Math.min(100, Math.round((overallLoaded / overallTotal) * 100)) : 0;
        emitProgress(
          {
            modelId: resolvedModelId,
            file: spec.file,
            loadedBytes: overallLoaded,
            totalBytes: overallTotal,
            pct,
            phase,
          },
          force
        );
      };

      emitProgress(
        {
          modelId: resolvedModelId,
          file: spec.file,
          loadedBytes: completedFilesBytes,
          totalBytes: aggregateTotalBytes,
          pct: aggregateTotalBytes > 0 ? Math.round((completedFilesBytes / aggregateTotalBytes) * 100) : 0,
          phase: 'downloading',
        },
        true
      );

      const runner =
        adapter.kind === 'opfs' ? downloadAndVerifyOpfsFile : downloadAndVerifyCacheStorageFile;

      const fileRes = await runner({
        adapter,
        index,
        cleanBackend,
        modelId: resolvedModelId,
        relPath: spec.relPath,
        expectedBytes: spec.expectedBytes,
        expectedSha256: spec.expectedSha256,
        chunkBytes,
        fetchImpl,
        signal,
        pinned: hasExplicitPins ? explicitPinnedSet.has(resolvedModelId) : false,
        onFileProgress,
      });

      completedFilesBytes += fileRes.bytes;
      actualModelBytes += fileRes.bytes;
    }

    // Post-download budget check (handles missing or understated manifest sizes)
    const updatedBuckets = summarizeCachedModels(index);
    let finalUsedBytes = 0;
    for (const b of updatedBuckets.values()) finalUsedBytes += b.bytes;
    if (finalUsedBytes > effectiveBudgetBytes) {
      const evictCandidates = [...updatedBuckets.values()]
        .filter((b) => b.modelId !== resolvedModelId && !pinnedSet.has(b.modelId))
        .sort((a, b) => a.lastUsedAt - b.lastUsedAt);
      for (const candidate of evictCandidates) {
        if (finalUsedBytes <= effectiveBudgetBytes) break;
        finalUsedBytes -= await evictModelFromAdapter(adapter, index, candidate);
      }
      if (finalUsedBytes > effectiveBudgetBytes) {
        const currentBucket = summarizeCachedModels(index).get(resolvedModelId);
        if (currentBucket) {
          await evictModelFromAdapter(adapter, index, currentBucket);
        }
        await adapter.writeIndex(index);
        throw createBudgetExceededError(
          finalUsedBytes / CLIENT_CACHE_BYTES_PER_MB,
          effectiveBudgetMB,
          resolvedModelId
        );
      }
    }

    const resolvedVariantKey = variantInfo?.variantKey || variantKey || 'default';
    deleteCompleteModelsForModel(index.completeModels, resolvedModelId);
    index.completeModels[makeCompleteModelKey(resolvedModelId, resolvedVariantKey)] = {
      modelId: resolvedModelId,
      completedAt: Date.now(),
      variantKey: resolvedVariantKey,
      bytes: actualModelBytes,
    };
    await adapter.writeIndex(index);

    emitProgress(
      {
        modelId: resolvedModelId,
        file: null,
        loadedBytes: actualModelBytes,
        totalBytes: actualModelBytes,
        pct: 100,
        phase: 'ready',
      },
      true
    );

    return {
      modelId: resolvedModelId,
      variantKey: variantInfo?.variantKey || variantKey || 'default',
      backend: adapter.kind,
      bytes: actualModelBytes,
      filesCount: fileSpecs.length,
      complete: true,
    };
  }, options);
}

export async function readCachedModelBuffer(relPath, options = {}) {
  const cleanRel = normalizeRelPath(relPath);
  if (!cleanRel) return null;
  return withCacheLock(async () => {
    const adapter = await createStorageAdapter(options);
    const buf = await adapter.readFileBuffer(cleanRel);
    if (!buf) return null;
    const index = await adapter.readIndex(options.budgetMB);
    if (index.entries[cleanRel]) {
      index.entries[cleanRel].lastUsedAt = Date.now();
      await adapter.writeIndex(index);
    }
    return buf;
  }, options);
}

export async function clearInactiveModels(activeModelIds = [], options = {}) {
  const activeSet = new Set((activeModelIds || []).map(normalizeModelId).filter(Boolean));
  return withCacheLock(async () => {
    const adapter = await createStorageAdapter(options);
    const index = await adapter.readIndex(options.budgetMB);
    const buckets = summarizeCachedModels(index);

    let freedBytes = 0;
    const removedModels = [];
    for (const bucket of buckets.values()) {
      if (activeSet.has(bucket.modelId)) continue;
      const freed = await evictModelFromAdapter(adapter, index, bucket);
      freedBytes += freed;
      removedModels.push(bucket.modelId);
    }
    await adapter.writeIndex(index);
    return { freedBytes, removedModels };
  }, options);
}

export async function evictAllModels(options = {}) {
  return withCacheLock(async () => {
    const adapter = await createStorageAdapter(options);
    const index = await adapter.readIndex(options.budgetMB);
    const buckets = summarizeCachedModels(index);

    let freedBytes = 0;
    for (const bucket of buckets.values()) {
      freedBytes += await evictModelFromAdapter(adapter, index, bucket);
    }
    index.entries = {};
    index.partial = {};
    index.completeModels = {};
    await adapter.writeIndex(index);
    return { freedBytes };
  }, options);
}

// ---------------- @huggingface/transformers env.customCache Adapter ----------------
export function extractModelRelPathFromCacheKey(requestOrKey, backendUrl = '') {
  const raw =
    typeof requestOrKey === 'string'
      ? requestOrKey
      : requestOrKey && typeof requestOrKey.url === 'string'
        ? requestOrKey.url
        : String(requestOrKey || '');
  const cleanUrl = raw.split('?')[0].split('#')[0].trim();
  if (!cleanUrl) return '';

  const cleanBackend = String(backendUrl || '').replace(/\/+$/, '');
  if (cleanBackend) {
    const localPrefix = `${cleanBackend}/api/v1/models/`;
    if (cleanUrl.startsWith(localPrefix)) {
      return normalizeRelPath(cleanUrl.slice(localPrefix.length));
    }
  }

  const apiIdx = cleanUrl.indexOf('/api/v1/models/');
  if (apiIdx !== -1) {
    return normalizeRelPath(cleanUrl.slice(apiIdx + '/api/v1/models/'.length));
  }

  const hfMatch = /^https?:\/\/huggingface\.co\/([^/]+\/[^/]+)\/resolve\/[^/]+\/(.+)$/i.exec(cleanUrl);
  if (hfMatch) {
    return normalizeRelPath(`${hfMatch[1]}/${hfMatch[2]}`);
  }

  const hfShortMatch = /^https?:\/\/huggingface\.co\/([^/]+)\/resolve\/[^/]+\/(.+)$/i.exec(cleanUrl);
  if (hfShortMatch) {
    return normalizeRelPath(`${hfShortMatch[1]}/${hfShortMatch[2]}`);
  }

  return normalizeRelPath(cleanUrl.replace(/^https?:\/\/[^/]+\//i, ''));
}

export function createTransformersCustomCache(backendUrl = '', options = {}) {
  const cleanBackend = String(backendUrl || '').replace(/\/+$/, '');
  const resolveExplicitPinnedSet = () => {
    const rawList =
      typeof options.getPinnedModelIds === 'function'
        ? options.getPinnedModelIds()
        : Array.isArray(options.pinnedModelIds)
          ? options.pinnedModelIds
          : null;
    if (!Array.isArray(rawList)) return null;
    return new Set(rawList.map(normalizeModelId).filter(Boolean));
  };
  return {
    async match(requestOrKey) {
      const relPath = extractModelRelPathFromCacheKey(requestOrKey, cleanBackend);
      if (!relPath) return undefined;

      return withCacheLock(async () => {
        const adapter = await createStorageAdapter(options);
        const res = await adapter.getFileResponse(relPath);
        if (res) {
          return res;
        }
        // Always return undefined on cache miss (NEVER synthetic HTTP 404 — transformers.js v3
        // treats any non-undefined Response as valid bytes and crashes ORT / JSON.parse!)
        return undefined;
      }, options);
    },

    async put(requestOrKey, response) {
      if (!response || response.status !== 200) return;
      const relPath = extractModelRelPathFromCacheKey(requestOrKey, cleanBackend);
      if (!relPath) return;

      const buf = new Uint8Array(await response.clone().arrayBuffer());
      return withCacheLock(async () => {
        const adapter = await createStorageAdapter(options);
        const index = await adapter.readIndex(options.budgetMB);
        const budgetMB = clampBudgetMB(options.budgetMB ?? index.budgetMB);
        const budgetBytes = budgetMB * CLIENT_CACHE_BYTES_PER_MB;
        const modelId = resolveModelIdFromRelPath(relPath);
        const explicitPinnedSet = resolveExplicitPinnedSet();

        const buckets = summarizeCachedModels(index);
        const existingRelBytes = Math.max(0, Number(index.entries[relPath]?.bytes) || 0);
        let projectedBytes = buf.byteLength - existingRelBytes;
        for (const b of buckets.values()) projectedBytes += b.bytes;

        const isBucketPinned = (b) =>
          explicitPinnedSet ? explicitPinnedSet.has(b.modelId) : Boolean(b.pinned);

        if (projectedBytes > budgetBytes) {
          const evictCandidates = [...buckets.values()]
            .filter((b) => b.modelId !== modelId && !isBucketPinned(b))
            .sort((a, b) => a.lastUsedAt - b.lastUsedAt);
          for (const candidate of evictCandidates) {
            if (projectedBytes <= budgetBytes) break;
            projectedBytes -= await evictModelFromAdapter(adapter, index, candidate);
          }
        }
        if (projectedBytes > budgetBytes) {
          throw createBudgetExceededError(projectedBytes / CLIENT_CACHE_BYTES_PER_MB, budgetMB, relPath);
        }

        await adapter.writeCompleteFile(relPath, buf);
        const hasher = new IncrementalSha256();
        hasher.update(buf);
        index.entries[relPath] = {
          modelId,
          bytes: buf.byteLength,
          sha256: hasher.digestHex(),
          lastUsedAt: Date.now(),
          pinned: explicitPinnedSet
            ? explicitPinnedSet.has(modelId)
            : Boolean(index.entries[relPath]?.pinned),
        };
        await adapter.writeIndex(index);
      }, options);
    },
  };
}
