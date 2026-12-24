import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

import {
  CLIENT_CACHE_DEFAULT_BUDGET_MB,
  CLIENT_CACHE_CPU_CEILING_MB,
  CLIENT_CACHE_HARD_CEILING_MB,
  CLIENT_CACHE_BYTES_PER_MB,
  MODEL_COMPONENTS,
  MODEL_PROFILES,
  assertCpuSafeDtype,
  selectProfileForHardware,
} from '../../shared/modelCatalog.js';
import { createBackendServer } from '../../backend/src/server.js';
import {
  DEFAULT_RANGE_CHUNK_BYTES,
  MAX_RANGE_CHUNK_BYTES,
  MIN_RANGE_CHUNK_BYTES,
  ensureModelCached,
  getBudgetStatus,
  clearInactiveModels,
  readCachedModelBuffer,
  createTransformersCustomCache,
} from '../../extension/src/common/modelCacheManager.js';

function createMockOpfsRoot() {
  function makeDir(name = '') {
    const dirs = new Map();
    const files = new Map();

    const dirHandle = {
      kind: 'directory',
      name,
      async getDirectoryHandle(childName, { create = false } = {}) {
        if (dirs.has(childName)) return dirs.get(childName);
        if (!create) {
          const err = new Error(`Directory not found: ${childName}`);
          err.name = 'NotFoundError';
          throw err;
        }
        const sub = makeDir(childName);
        dirs.set(childName, sub);
        return sub;
      },
      async getFileHandle(fileName, { create = false } = {}) {
        if (files.has(fileName)) return files.get(fileName);
        if (!create) {
          const err = new Error(`File not found: ${fileName}`);
          err.name = 'NotFoundError';
          throw err;
        }
        let data = new Uint8Array(0);
        const fh = {
          kind: 'file',
          name: fileName,
          async getFile() {
            const snap = data.slice();
            return {
              size: snap.byteLength,
              arrayBuffer: async () => snap.buffer.slice(snap.byteOffset, snap.byteOffset + snap.byteLength),
              slice(start = 0, end = snap.byteLength) {
                const sub = snap.slice(start, end);
                return {
                  size: sub.byteLength,
                  arrayBuffer: async () => sub.buffer.slice(sub.byteOffset, sub.byteOffset + sub.byteLength),
                };
              },
            };
          },
          async createWritable({ keepExistingData = false } = {}) {
            let working = keepExistingData ? data.slice() : new Uint8Array(0);
            let cursor = 0;
            return {
              async truncate(size) {
                const next = new Uint8Array(size);
                next.set(working.subarray(0, Math.min(working.length, size)), 0);
                working = next;
                if (cursor > size) cursor = size;
              },
              async seek(pos) {
                cursor = pos;
              },
              async write(chunkOrCmd) {
                let bytes;
                let pos = cursor;
                if (chunkOrCmd && typeof chunkOrCmd === 'object' && chunkOrCmd.type === 'write') {
                  pos = Number(chunkOrCmd.position ?? cursor);
                  bytes = chunkOrCmd.data instanceof Uint8Array ? chunkOrCmd.data : new Uint8Array(chunkOrCmd.data);
                } else {
                  bytes = chunkOrCmd instanceof Uint8Array ? chunkOrCmd : new Uint8Array(chunkOrCmd);
                }
                const end = pos + bytes.byteLength;
                if (end > working.length) {
                  const grown = new Uint8Array(end);
                  grown.set(working, 0);
                  working = grown;
                }
                working.set(bytes, pos);
                cursor = end;
              },
              async close() {
                data = working.slice();
              },
            };
          },
        };
        files.set(fileName, fh);
        return fh;
      },
      async removeEntry(entryName, { recursive = false } = {}) {
        if (files.has(entryName)) {
          files.delete(entryName);
          return;
        }
        if (dirs.has(entryName)) {
          if (!recursive) {
            const sub = dirs.get(entryName);
            if (sub._hasEntries()) {
              throw new Error(`Directory not empty: ${entryName}`);
            }
          }
          dirs.delete(entryName);
          return;
        }
        const err = new Error(`Entry not found: ${entryName}`);
        err.name = 'NotFoundError';
        throw err;
      },
      _hasEntries() {
        return dirs.size > 0 || files.size > 0;
      },
    };
    return dirHandle;
  }

  return makeDir('oosai-models');
}

function sha256Hex(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function createMockRangeFetch(filesMap, { onRequest = null } = {}) {
  return async (url, init = {}) => {
    const cleanUrl = String(url);
    if (typeof onRequest === 'function') {
      onRequest(cleanUrl, init);
    }
    if (init.signal?.aborted) {
      const err = new Error('Aborted');
      err.name = 'AbortError';
      throw err;
    }

    const idx = cleanUrl.indexOf('/api/v1/models/');
    if (idx === -1) {
      return new Response('Not Found', { status: 404 });
    }
    const relPath = cleanUrl.slice(idx + '/api/v1/models/'.length);
    const entry = filesMap.get(relPath);
    if (!entry) {
      return new Response('Not Found', { status: 404 });
    }

    const bytes = entry.bytes;
    const etag = entry.etag || `"sha256-${sha256Hex(bytes).slice(0, 32)}"`;
    const headers = init.headers || {};
    const rangeHeader = headers.Range || headers.range;
    const ifRange = headers['If-Range'] || headers['if-range'];

    if (rangeHeader && (!ifRange || ifRange === etag)) {
      const m = /^bytes=(\d+)-(\d*)$/.exec(String(rangeHeader));
      if (m) {
        const start = Number(m[1]);
        const end = m[2] ? Math.min(bytes.byteLength - 1, Number(m[2])) : bytes.byteLength - 1;
        if (start >= bytes.byteLength || end < start) {
          return new Response(null, {
            status: 416,
            headers: {
              'Content-Range': `bytes */${bytes.byteLength}`,
              ETag: etag,
            },
          });
        }
        const slice = bytes.subarray(start, end + 1);
        return new Response(slice, {
          status: 206,
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(slice.byteLength),
            'Content-Range': `bytes ${start}-${end}/${bytes.byteLength}`,
            'Accept-Ranges': 'bytes',
            ETag: etag,
          },
        });
      }
    }

    return new Response(bytes, {
      status: 200,
      headers: {
        'Content-Type': relPath === 'manifest.json' ? 'application/json' : 'application/octet-stream',
        'Content-Length': String(bytes.byteLength),
        'Accept-Ranges': 'bytes',
        ETag: etag,
      },
    });
  };
}

describe('Model Budget Catalog, Resumable Mirror & OPFS Cache Manager', () => {
  it('verifies every MODEL_PROFILES bundle <= 1,000 MB core/embed (and <= 1,536 MB WebGPU+LLM), CPU <= 1,024 MB adaptive ceiling, CPU q4/q4f16 guardrails, and supportsPromptBias flags', () => {
    const budgetCapBytes = CLIENT_CACHE_DEFAULT_BUDGET_MB * CLIENT_CACHE_BYTES_PER_MB;
    const cpuCeilingBytes = CLIENT_CACHE_CPU_CEILING_MB * CLIENT_CACHE_BYTES_PER_MB;
    const webgpuCeilingBytes = CLIENT_CACHE_HARD_CEILING_MB * CLIENT_CACHE_BYTES_PER_MB;
    assert.equal(CLIENT_CACHE_DEFAULT_BUDGET_MB, 1000);
    assert.equal(CLIENT_CACHE_CPU_CEILING_MB, 1024);
    assert.equal(CLIENT_CACHE_HARD_CEILING_MB, 1536);

    for (const [id, profile] of Object.entries(MODEL_PROFILES)) {
      assert.ok(
        profile.approxTotalBytesCore <= budgetCapBytes,
        `Profile "${id}" core bundle (${profile.approxTotalBytesCore}) exceeds 1,000 MB`
      );
      assert.ok(
        profile.approxTotalBytesWithEmbed <= budgetCapBytes,
        `Profile "${id}" core+SapBERT+vectors (${profile.approxTotalBytesWithEmbed}) exceeds 1,000 MB`
      );
      if (profile.approxTotalBytesWithLlm !== undefined) {
        assert.ok(
          profile.approxTotalBytesWithLlm <= webgpuCeilingBytes,
          `Profile "${id}" core+LLM (${profile.approxTotalBytesWithLlm}) exceeds 1,536 MB WebGPU ceiling`
        );
      }
      if (profile.approxTotalBytesWithEmbedAndLlm !== undefined) {
        assert.ok(
          profile.approxTotalBytesWithEmbedAndLlm <= webgpuCeilingBytes,
          `Profile "${id}" core+embed+LLM (${profile.approxTotalBytesWithEmbedAndLlm}) exceeds 1,536 MB WebGPU ceiling`
        );
      }
    }

    // CPU WASM must reject q4 & q4f16 (string and object map), while allowing q8
    assert.throws(() => assertCpuSafeDtype('wasm', 'q4'), /q4\/q4f16/i);
    assert.throws(() => assertCpuSafeDtype('wasm', 'q4f16'), /q4\/q4f16/i);
    assert.throws(() => assertCpuSafeDtype('wasm', { encoder_model: 'q4f16' }), /q4\/q4f16/i);
    assert.doesNotThrow(() => assertCpuSafeDtype('wasm', 'q8'));
    assert.doesNotThrow(() => assertCpuSafeDtype('wasm', { encoder_model: 'q8', decoder_model_merged: 'q8' }));
    assert.doesNotThrow(() => assertCpuSafeDtype('webgpu', 'q4f16'));

    // Prompt-bias capability flags and model licenses (plan §3.1)
    assert.equal(MODEL_COMPONENTS['distil-medium.en'].supportsPromptBias, false);
    assert.equal(MODEL_COMPONENTS['distil-small.en'].supportsPromptBias, false);
    assert.equal(MODEL_COMPONENTS['moonshine-base'].supportsPromptBias, false);
    assert.equal(MODEL_COMPONENTS['whisper-small'].supportsPromptBias, true);
    assert.equal(MODEL_COMPONENTS['whisper-large-v3-turbo'].supportsPromptBias, true);
    assert.equal(MODEL_COMPONENTS['whisper-small'].license, 'MIT');
    assert.equal(MODEL_COMPONENTS.sapbert.license, 'Apache-2.0');
    assert.equal(MODEL_PROFILES.lite.sttModel, 'Xenova/whisper-base.en');

    // Hardware selection honors budget ceiling & Chromium W3C deviceMemory <= 8 GB cap
    const sel = selectProfileForHardware(
      {
        webgpuAvailable: true,
        shaderF16: true,
        deviceMemoryGB: 8,
        maxBufferSize: 512 * 1024 * 1024,
        storageQuotaMB: 4096,
        storageUsageMB: 512,
      },
      { maxClientModelBudgetMB: 4096, enableSemanticLinking: true }
    );
    assert.equal(sel.budgetMB, CLIENT_CACHE_HARD_CEILING_MB);
    assert.equal(sel.effectiveCeilingMB, 1536);
    assert.ok(sel.approxTotalBytes <= CLIENT_CACHE_HARD_CEILING_MB * CLIENT_CACHE_BYTES_PER_MB);
    assert.equal(sel.profileId, 'pro-webgpu-fp16');
    assert.equal(sel.includeEmbed, true);

    // CPU-only hardware strictly enforces <= 1024 MB ceiling even if higher budget is requested
    const selCpuCap = selectProfileForHardware(
      {
        webgpuAvailable: false,
        optimalWasmThreads: 4,
        deviceMemoryGB: 8,
        storageQuotaMB: 4096,
        storageUsageMB: 512,
      },
      { maxClientModelBudgetMB: 4096, enableSemanticLinking: true }
    );
    assert.equal(selCpuCap.budgetMB, CLIENT_CACHE_CPU_CEILING_MB);
    assert.equal(selCpuCap.effectiveCeilingMB, 1024);
    assert.ok(selCpuCap.approxTotalBytes <= cpuCeilingBytes);

    const selFp32 = selectProfileForHardware(
      {
        webgpuAvailable: true,
        shaderF16: false,
        deviceMemoryGB: 8,
        maxBufferSize: 512 * 1024 * 1024,
        storageQuotaMB: 4096,
        storageUsageMB: 512,
      },
      {}
    );
    assert.equal(selFp32.profileId, 'pro-webgpu-fp32');

    // Low free storage quota (< 1536 MB) downgrades WebGPU gracefully to standard-cpu; < 512 MB downgrades to lite
    const selLowQuotaCpu = selectProfileForHardware(
      {
        webgpuAvailable: true,
        shaderF16: true,
        deviceMemoryGB: 8,
        maxBufferSize: 512 * 1024 * 1024,
        optimalWasmThreads: 4,
        storageQuotaMB: 1600,
        storageUsageMB: 400, // 1200 MB free < 1536 MB
      },
      {}
    );
    assert.equal(selLowQuotaCpu.profileId, 'standard-cpu');

    const selTinyQuotaLite = selectProfileForHardware(
      {
        webgpuAvailable: true,
        shaderF16: true,
        deviceMemoryGB: 8,
        maxBufferSize: 512 * 1024 * 1024,
        optimalWasmThreads: 4,
        storageQuotaMB: 450,
        storageUsageMB: 100, // 350 MB free < 512 MB
      },
      {}
    );
    assert.equal(selTinyQuotaLite.profileId, 'lite');
  });

  it('serves HTTP 206 Range, 416, If-Range fallback, .onnx_data MIME, manifest no-cache 304, .tmp 404, X-Accel-Redirect, CORS & 415 AUDIO_FORBIDDEN', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oosai-mirror-test-'));
    const modelsDir = path.join(tmpDir, 'models');
    const weightsDir = path.join(modelsDir, 'onnx-community/test-model/onnx');
    fs.mkdirSync(weightsDir, { recursive: true });

    const payload = new Uint8Array(crypto.randomBytes(1024));
    const payloadSha = sha256Hex(payload);
    const onnxDataRel = 'onnx-community/test-model/onnx/model.onnx_data';
    fs.writeFileSync(path.join(modelsDir, onnxDataRel), payload);
    fs.writeFileSync(path.join(weightsDir, 'model.onnx.tmp'), Buffer.from('incomplete-staging'));
    fs.writeFileSync(path.join(weightsDir, 'weights.tmp.onnx'), Buffer.from('incomplete-staging-2'));

    const manifestObj = {
      models: {
        'onnx-community/test-model': {
          files: {
            'onnx/model.onnx_data': { bytes: payload.byteLength, sha256: payloadSha },
          },
        },
      },
    };
    fs.writeFileSync(path.join(modelsDir, 'manifest.json'), JSON.stringify(manifestObj));

    const app = createBackendServer({
      port: 0,
      dataDir: tmpDir,
      modelsDir,
      dbPath: path.join(tmpDir, 'mirror.sqlite'),
    });
    await app.start();
    const baseUrl = `http://127.0.0.1:${app.server.address().port}`;
    const extOrigin = 'chrome-extension://abcdefghijklmnop';

    try {
      // 1. manifest.json: Cache-Control: no-cache + strong ETag + 304 If-None-Match
      const manRes = await fetch(`${baseUrl}/api/v1/models/manifest.json`, {
        headers: { Origin: extOrigin },
      });
      assert.equal(manRes.status, 200);
      assert.equal(manRes.headers.get('cache-control'), 'no-cache');
      const manEtag = manRes.headers.get('etag');
      assert.ok(manEtag && manEtag.startsWith('"sha256-'));

      const man304 = await fetch(`${baseUrl}/api/v1/models/manifest.json`, {
        headers: { Origin: extOrigin, 'If-None-Match': manEtag },
      });
      assert.equal(man304.status, 304);

      // 2. .onnx_data MIME, immutable cache, Accept-Ranges, CORS Range/Content-Range headers
      const fullRes = await fetch(`${baseUrl}/api/v1/models/${onnxDataRel}`, {
        headers: { Origin: extOrigin },
      });
      assert.equal(fullRes.status, 200);
      assert.equal(fullRes.headers.get('content-type'), 'application/octet-stream');
      assert.equal(fullRes.headers.get('accept-ranges'), 'bytes');
      assert.equal(fullRes.headers.get('cache-control'), 'public, max-age=31536000, immutable');
      assert.equal(fullRes.headers.get('access-control-allow-origin'), extOrigin);
      assert.match(fullRes.headers.get('access-control-allow-headers') || '', /\bRange\b/i);
      assert.match(fullRes.headers.get('access-control-expose-headers') || '', /\bContent-Range\b/i);
      const fileEtag = fullRes.headers.get('etag');
      assert.equal(fileEtag, `"sha256-${payloadSha.slice(0, 32)}"`);
      assert.deepEqual(new Uint8Array(await fullRes.arrayBuffer()), payload);

      // 3. HTTP 206 Partial Content with matching If-Range
      const rangeRes = await fetch(`${baseUrl}/api/v1/models/${onnxDataRel}`, {
        headers: {
          Origin: extOrigin,
          Range: 'bytes=100-227',
          'If-Range': fileEtag,
        },
      });
      assert.equal(rangeRes.status, 206);
      assert.equal(rangeRes.headers.get('content-range'), 'bytes 100-227/1024');
      assert.equal(rangeRes.headers.get('content-length'), '128');
      assert.equal(rangeRes.headers.get('accept-ranges'), 'bytes');
      assert.deepEqual(new Uint8Array(await rangeRes.arrayBuffer()), payload.subarray(100, 228));

      // 4. HTTP 416 Range Not Satisfiable
      const r416 = await fetch(`${baseUrl}/api/v1/models/${onnxDataRel}`, {
        headers: { Range: 'bytes=5000-6000' },
      });
      assert.equal(r416.status, 416);
      assert.equal(r416.headers.get('content-range'), 'bytes */1024');

      // 5. If-Range mismatch -> 200 full body
      const ifRangeMismatch = await fetch(`${baseUrl}/api/v1/models/${onnxDataRel}`, {
        headers: {
          Range: 'bytes=0-63',
          'If-Range': '"sha256-00000000000000000000000000000000"',
        },
      });
      assert.equal(ifRangeMismatch.status, 200);
      assert.equal((await ifRangeMismatch.arrayBuffer()).byteLength, 1024);

      // 6. .tmp staging paths MUST return 404
      const tmpRes1 = await fetch(`${baseUrl}/api/v1/models/onnx-community/test-model/onnx/model.onnx.tmp`);
      assert.equal(tmpRes1.status, 404);
      const tmpRes2 = await fetch(`${baseUrl}/api/v1/models/onnx-community/test-model/onnx/weights.tmp.onnx`);
      assert.equal(tmpRes2.status, 404);

      // 7. Audio forbidden regression -> HTTP 415 AUDIO_FORBIDDEN
      const audioBlocked = await fetch(`${baseUrl}/api/v1/audit/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'audio/wav' },
        body: Buffer.from('RIFF....WAVE'),
      });
      assert.equal(audioBlocked.status, 415);
      assert.equal((await audioBlocked.json()).code, 'AUDIO_FORBIDDEN');

      // 8. Optional OOSAI_NGINX_ACCEL_PREFIX -> X-Accel-Redirect
      const accelApp = createBackendServer({
        port: 0,
        dataDir: tmpDir,
        modelsDir,
        dbPath: path.join(tmpDir, 'accel.sqlite'),
        nginxAccelPrefix: '/internal-models/',
      });
      await accelApp.start();
      try {
        const accelUrl = `http://127.0.0.1:${accelApp.server.address().port}`;
        const accelRes = await fetch(`${accelUrl}/api/v1/models/${onnxDataRel}`);
        assert.equal(accelRes.status, 200);
        assert.equal(accelRes.headers.get('x-accel-redirect'), `/internal-models/${onnxDataRel}`);
        assert.equal(accelRes.headers.get('content-length'), '0');
      } finally {
        await accelApp.close();
      }
    } finally {
      await app.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects mixed-case .TMP staging paths with 404 and never serves MANIFEST.JSON as immutable', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oosai-mirror-case-'));
    const modelsDir = path.join(tmpDir, 'models');
    fs.mkdirSync(modelsDir, { recursive: true });
    fs.writeFileSync(path.join(modelsDir, 'manifest.json'), JSON.stringify({ schemaVersion: 1, models: {} }));
    fs.writeFileSync(path.join(modelsDir, 'manifest.json.tmp'), '{"incomplete":true}');

    const app = createBackendServer({
      port: 0,
      dataDir: tmpDir,
      modelsDir,
      dbPath: path.join(tmpDir, 'case.sqlite'),
    });
    await app.start();
    const baseUrl = `http://127.0.0.1:${app.server.address().port}`;

    try {
      const upperTmp = await fetch(`${baseUrl}/api/v1/models/manifest.json.TMP`);
      assert.equal(upperTmp.status, 404, 'Mixed-case .TMP staging files must return 404 even on case-insensitive filesystems');

      const upperManifest = await fetch(`${baseUrl}/api/v1/models/MANIFEST.JSON`);
      if (upperManifest.status === 200) {
        assert.equal(
          upperManifest.headers.get('cache-control'),
          'no-cache',
          'Case-insensitive MANIFEST.JSON hit must still use Cache-Control: no-cache'
        );
      } else {
        assert.equal(upperManifest.status, 404);
      }
    } finally {
      await app.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('performs resumable chunked Range download -> SHA-256 verify -> corruption rejection -> AbortSignal cancel -> LRU eviction -> MODEL_BUDGET_EXCEEDED -> customCache 200/404', async () => {
    assert.equal(DEFAULT_RANGE_CHUNK_BYTES, 8 * 1024 * 1024);
    assert.equal(MAX_RANGE_CHUNK_BYTES, 16 * 1024 * 1024);
    assert.equal(MIN_RANGE_CHUNK_BYTES, 64 * 1024);

    const backendUrl = 'http://127.0.0.1:8787';
    const rootDirHandle = createMockOpfsRoot();

    // Build mock model 'onnx-community/silero-vad' with 160 KB weight file so 64 KB chunks exercise multi-part Range resume
    const licenseBytes = new TextEncoder().encode('MIT License\n');
    const readmeBytes = new TextEncoder().encode('# Silero VAD\n');
    const modelBytes = new Uint8Array(crypto.randomBytes(160 * 1024)); // 163,840 bytes -> 3 chunks at 64 KB

    const buildFilesMap = (overrideModelBytes = modelBytes, overrideSha = sha256Hex(modelBytes)) => {
      const manifest = {
        models: {
          'onnx-community/silero-vad': {
            files: {
              LICENSE: { bytes: licenseBytes.byteLength, sha256: sha256Hex(licenseBytes) },
              'README.md': { bytes: readmeBytes.byteLength, sha256: sha256Hex(readmeBytes) },
              'onnx/model.onnx': { bytes: overrideModelBytes.byteLength, sha256: overrideSha },
            },
          },
        },
      };
      const manBytes = new TextEncoder().encode(JSON.stringify(manifest));
      return new Map([
        ['manifest.json', { bytes: manBytes }],
        ['onnx-community/silero-vad/LICENSE', { bytes: licenseBytes }],
        ['onnx-community/silero-vad/README.md', { bytes: readmeBytes }],
        ['onnx-community/silero-vad/onnx/model.onnx', { bytes: overrideModelBytes }],
      ]);
    };

    // 1. AbortSignal immediate cancel during download (abort after first 64 KB chunk)
    const abortCtrl = new AbortController();
    const seenRangesBeforeAbort = [];
    const abortFetch = createMockRangeFetch(buildFilesMap(), {
      onRequest(url, init) {
        if (url.endsWith('onnx/model.onnx') && init.headers?.Range) {
          seenRangesBeforeAbort.push(init.headers.Range);
          if (seenRangesBeforeAbort.length === 2) {
            abortCtrl.abort();
          }
        }
      },
    });

    await assert.rejects(
      () =>
        ensureModelCached(backendUrl, 'silero-vad', 'fp32', {
          rootDirHandle,
          fetchImpl: abortFetch,
          chunkBytes: 64 * 1024,
          signal: abortCtrl.signal,
        }),
      (err) => err?.name === 'AbortError'
    );
    assert.ok(seenRangesBeforeAbort.includes('bytes=0-65535'));

    // Verify .part file exists at 65536 bytes and resume downloads ONLY remaining ranges (65536-...)
    const resumedRanges = [];
    const resumeFetch = createMockRangeFetch(buildFilesMap(), {
      onRequest(url, init) {
        if (url.endsWith('onnx/model.onnx') && init.headers?.Range) {
          resumedRanges.push(init.headers.Range);
        }
      },
    });

    const cachedRes = await ensureModelCached(backendUrl, 'silero-vad', 'fp32', {
      rootDirHandle,
      fetchImpl: resumeFetch,
      chunkBytes: 64 * 1024,
    });
    assert.equal(cachedRes.complete, true);
    assert.equal(cachedRes.backend, 'opfs');
    assert.equal(resumedRanges[0], 'bytes=65536-131071', 'Should resume from 64 KB .part offset');
    assert.equal(resumedRanges[1], 'bytes=131072-163839');

    const readBack = await readCachedModelBuffer('onnx-community/silero-vad/onnx/model.onnx', {
      rootDirHandle,
    });
    assert.deepEqual(new Uint8Array(readBack), modelBytes);

    // 2. SHA-256 corruption rejection
    const corruptRoot = createMockOpfsRoot();
    const corruptFetch = createMockRangeFetch(buildFilesMap(modelBytes, 'f'.repeat(64)));
    await assert.rejects(
      () =>
        ensureModelCached(backendUrl, 'silero-vad', 'fp32', {
          rootDirHandle: corruptRoot,
          fetchImpl: corruptFetch,
          chunkBytes: 64 * 1024,
        }),
      (err) => err?.code === 'MODEL_CHECKSUM_MISMATCH'
    );

    // 3. createTransformersCustomCache returns 200 for cached file and undefined on ANY cache miss (never synthetic 404!)
    const customCache = createTransformersCustomCache(backendUrl, { rootDirHandle });
    const hitRes = await customCache.match(`${backendUrl}/api/v1/models/onnx-community/silero-vad/onnx/model.onnx`);
    assert.equal(hitRes.status, 200);
    assert.equal((await hitRes.arrayBuffer()).byteLength, modelBytes.byteLength);

    const missingOptionalRes = await customCache.match(
      `${backendUrl}/api/v1/models/onnx-community/silero-vad/onnx/model_quantized.onnx`
    );
    assert.equal(missingOptionalRes, undefined, 'Cache miss MUST return undefined (never synthetic HTTP 404)');

    // Incomplete/unknown model returns undefined
    const unknownRes = await customCache.match(`${backendUrl}/api/v1/models/Xenova/whisper-tiny.en/config.json`);
    assert.equal(unknownRes, undefined);

    // 4. LRU orphan eviction keeping cache <= 1,000 MB & MODEL_BUDGET_EXCEEDED for pinned models
    const lruRoot = createMockOpfsRoot();
    const bigOldBytes = new Uint8Array(600 * 1024 * 1024); // synthetic metadata entry only via _index.json
    void bigOldBytes;
    const oldModelId = 'Xenova/whisper-tiny.en';
    const pinnedModelId = 'onnx-community/biomedical-ner-all-ONNX';
    const oldFileRel = `${oldModelId}/onnx/encoder_model_quantized.onnx`;
    const pinnedFileRel = `${pinnedModelId}/onnx/model_quantized.onnx`;

    // Write dummy OPFS files and seed _index.json showing 500 MB old + 450 MB pinned (950 MB used <= 1000 MB)
    const writeDummyFile = async (rel, content) => {
      const parts = rel.split('/');
      const name = parts.pop();
      let dir = lruRoot;
      for (const p of parts) dir = await dir.getDirectoryHandle(p, { create: true });
      const fh = await dir.getFileHandle(name, { create: true });
      const w = await fh.createWritable();
      await w.write(content);
      await w.close();
    };
    await writeDummyFile(oldFileRel, new Uint8Array([1, 2, 3]));
    await writeDummyFile(pinnedFileRel, new Uint8Array([4, 5, 6]));
    await writeDummyFile('_index.json', new TextEncoder().encode(JSON.stringify({
      schemaVersion: 1,
      budgetMB: 1000,
      entries: {
        [oldFileRel]: {
          modelId: oldModelId,
          bytes: 500 * CLIENT_CACHE_BYTES_PER_MB,
          sha256: 'a'.repeat(64),
          lastUsedAt: 1000,
          pinned: false,
        },
        [pinnedFileRel]: {
          modelId: pinnedModelId,
          bytes: 450 * CLIENT_CACHE_BYTES_PER_MB,
          sha256: 'b'.repeat(64),
          lastUsedAt: 2000,
          pinned: true,
        },
      },
      partial: {},
      completeModels: {
        [oldModelId]: { completedAt: 1000, variantKey: 'cpu-q8', bytes: 500 * CLIENT_CACHE_BYTES_PER_MB },
        [pinnedModelId]: { completedAt: 2000, variantKey: 'cpu-q8', bytes: 450 * CLIENT_CACHE_BYTES_PER_MB },
      },
    })));

    // Downloading a 100 MB new model (via manifest size) with pinnedModelIds=[pinnedModelId] must evict oldModelId!
    const customModelId = 'org/new-100mb-model';
    const customRel = `${customModelId}/weights.bin`;
    const smallPayload = new Uint8Array([9, 8, 7, 6]);
    const customManifest = {
      models: {
        [customModelId]: {
          files: {
            'weights.bin': { bytes: smallPayload.byteLength, sha256: sha256Hex(smallPayload) },
          },
        },
      },
    };
    // First test MODEL_BUDGET_EXCEEDED when BOTH old and pinned are pinned and a 200 MB model is requested
    const exceedManifest = {
      models: {
        'org/huge-model': {
          files: {
            'huge.bin': { bytes: 200 * CLIENT_CACHE_BYTES_PER_MB, sha256: 'c'.repeat(64) },
          },
        },
      },
    };
    const exceedFetch = createMockRangeFetch(
      new Map([['manifest.json', { bytes: new TextEncoder().encode(JSON.stringify(exceedManifest)) }]])
    );
    await assert.rejects(
      () =>
        ensureModelCached(backendUrl, 'org/huge-model', null, {
          rootDirHandle: lruRoot,
          fetchImpl: exceedFetch,
          budgetMB: 1000,
          pinnedModelIds: [oldModelId, pinnedModelId],
        }),
      (err) => err?.code === 'MODEL_BUDGET_EXCEEDED'
    );

    // Now request a model whose manifest size (600 MB) exceeds 1000 - 450 - 500 unless oldModelId (500 MB) is evicted?
    // Wait: 450 (pinned) + 600 (new) > 1000, so try 100 MB (450 + 500 + 100 = 1050 > 1000 -> evicts 500 MB old -> 550 <= 1000!)
    const evictManifest = {
      models: {
        'org/evict-trigger': {
          files: {
            'model.bin': { bytes: 100 * CLIENT_CACHE_BYTES_PER_MB, sha256: sha256Hex(smallPayload) },
          },
        },
      },
    };
    // Note: actual downloaded file size must match expectedBytes unless expectedBytes is 4 bytes or we use budgetMB=960
    const lruFetch = createMockRangeFetch(
      new Map([
        ['manifest.json', { bytes: new TextEncoder().encode(JSON.stringify(customManifest)) }],
        [customRel, { bytes: smallPayload }],
      ])
    );
    void evictManifest;

    // With budgetMB = 950 and 950 MB currently used, downloading 4 bytes pushes projected to 950 MB + 4 B > 950 MB -> evicts oldModelId!
    await ensureModelCached(backendUrl, customModelId, null, {
      rootDirHandle: lruRoot,
      fetchImpl: lruFetch,
      budgetMB: 950,
      pinnedModelIds: [pinnedModelId],
    });
    const statusAfterEvict = await getBudgetStatus({ rootDirHandle: lruRoot });
    assert.ok(statusAfterEvict.usedBytes <= 950 * CLIENT_CACHE_BYTES_PER_MB);
    const modelIdsAfter = statusAfterEvict.models.map((m) => m.modelId);
    assert.equal(modelIdsAfter.includes(oldModelId), false, 'LRU unpinned model should be evicted');
    assert.equal(modelIdsAfter.includes(pinnedModelId), true, 'Pinned model must be preserved');
    assert.equal(modelIdsAfter.includes(customModelId), true, 'Newly downloaded model must be present');
  });

  it('falls back to CacheStorage when OPFS navigator.storage.getDirectory is absent across ensureModelCached, getBudgetStatus, clearInactiveModels & createTransformersCustomCache', async () => {
    function createMockCacheStorage() {
      const store = new Map();
      const cacheObj = {
        async match(key) {
          const entry = store.get(String(key));
          if (!entry) return undefined;
          return new Response(entry.body.slice(), {
            status: entry.status,
            headers: entry.headers,
          });
        },
        async put(key, response) {
          const ab = await response.arrayBuffer();
          const headers = {};
          if (typeof response.headers?.forEach === 'function') {
            response.headers.forEach((v, k) => {
              headers[k] = v;
            });
          }
          store.set(String(key), {
            status: response.status || 200,
            headers,
            body: new Uint8Array(ab),
          });
        },
        async delete(key) {
          return store.delete(String(key));
        },
      };
      return {
        async open() {
          return cacheObj;
        },
      };
    }

    const backendUrl = 'http://127.0.0.1:8787';
    const cacheStorage = createMockCacheStorage();
    const vadBytes = new Uint8Array(crypto.randomBytes(70 * 1024));
    const modA = 'org/cache-model-a';
    const modB = 'org/cache-model-b';
    const bytesA = new Uint8Array(crypto.randomBytes(1024));
    const bytesB = new Uint8Array(crypto.randomBytes(2048));
    const manifest = {
      models: {
        [modA]: { files: { 'weights.bin': { bytes: bytesA.byteLength, sha256: sha256Hex(bytesA) } } },
        [modB]: { files: { 'weights.bin': { bytes: bytesB.byteLength, sha256: sha256Hex(bytesB) } } },
        'onnx-community/silero-vad': {
          files: { 'onnx/model.onnx': { bytes: vadBytes.byteLength, sha256: sha256Hex(vadBytes) } },
        },
      },
    };
    const mockFetch = createMockRangeFetch(
      new Map([
        ['manifest.json', { bytes: new TextEncoder().encode(JSON.stringify(manifest)) }],
        [`${modA}/weights.bin`, { bytes: bytesA }],
        [`${modB}/weights.bin`, { bytes: bytesB }],
        ['onnx-community/silero-vad/onnx/model.onnx', { bytes: vadBytes }],
      ])
    );

    const origNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: { storage: {} }, // getDirectory intentionally absent
    });
    try {
      const resA = await ensureModelCached(backendUrl, modA, null, {
        cacheStorage,
        fetchImpl: mockFetch,
        chunkBytes: 64 * 1024,
      });
      assert.equal(resA.complete, true);
      assert.equal(resA.backend, 'cache-storage');

      const resB = await ensureModelCached(backendUrl, modB, null, {
        cacheStorage,
        fetchImpl: mockFetch,
        chunkBytes: 64 * 1024,
      });
      assert.equal(resB.complete, true);
      assert.equal(resB.backend, 'cache-storage');

      const status = await getBudgetStatus({ cacheStorage });
      assert.equal(status.backend, 'cache-storage');
      assert.equal(status.usedBytes, bytesA.byteLength + bytesB.byteLength);
      assert.deepEqual(status.models.map((m) => m.modelId).sort(), [modA, modB]);

      const customCache = createTransformersCustomCache(backendUrl, { cacheStorage });
      const hitA = await customCache.match(`${backendUrl}/api/v1/models/${modA}/weights.bin`);
      assert.equal(hitA.status, 200);
      assert.deepEqual(new Uint8Array(await hitA.arrayBuffer()), bytesA);

      const missingOpt = await customCache.match(`${backendUrl}/api/v1/models/${modA}/optional.json`);
      assert.equal(missingOpt, undefined, 'CacheStorage miss MUST return undefined (never synthetic HTTP 404)');

      const cleared = await clearInactiveModels([modB], { cacheStorage });
      assert.deepEqual(cleared.removedModels, [modA]);
      assert.equal(cleared.freedBytes, bytesA.byteLength);

      const afterClear = await getBudgetStatus({ cacheStorage });
      assert.equal(afterClear.backend, 'cache-storage');
      assert.deepEqual(afterClear.models.map((m) => m.modelId), [modB]);
      assert.equal(await customCache.match(`${backendUrl}/api/v1/models/${modA}/weights.bin`), undefined);
    } finally {
      if (origNavDesc) Object.defineProperty(globalThis, 'navigator', origNavDesc);
      else delete globalThis.navigator;
    }
  });
});
