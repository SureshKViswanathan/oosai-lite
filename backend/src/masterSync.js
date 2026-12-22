/**
 * Internal Master Catalog Sync & Proxy (Prescriptions, Investigations/Services, Diagnoses, Complaints)
 * - Caches serialized bundle + precomputed strong ETag + pre-compressed gzip/brotli buffers per catalog version
 * - Escapes SQL LIKE wildcards (%, _, \) in master search
 * - Optionally syncs/proxies live OneHealth Pharmacy & HIS APIs when ONEHEALTH_EMR_URL is set
 */

import crypto from 'node:crypto';
import zlib from 'node:zlib';

const bundleCacheByDb = new WeakMap();

export function getCatalogVersion(db) {
  const row = db.prepare("SELECT value FROM catalog_meta WHERE key = 'version'").get();
  return Number(row?.value || 1);
}

export function escapeSqlLike(str) {
  return String(str || '').replace(/[\\%_]/g, '\\$&');
}

export function invalidateMasterBundleCache(db) {
  bundleCacheByDb.delete(db);
}

/**
 * Returns a cached per-catalog-version serialized bundle with strong ETag and pre-compressed gzip & brotli payloads.
 * Avoids re-reading SQLite rows and JSON.parsing/JSON.stringifying on every client sync request.
 */
export function getMasterBundleCached(db) {
  const version = getCatalogVersion(db);
  const lastSyncRow = db.prepare("SELECT value FROM catalog_meta WHERE key = 'lastSyncAt'").get();
  const lastSyncAt = lastSyncRow?.value || '';
  const rowCount = db.prepare('SELECT COUNT(*) AS c FROM master_catalog').get().c;

  const cached = bundleCacheByDb.get(db);
  if (cached && cached.version === version && cached.rowCount === rowCount && cached.lastSyncAt === lastSyncAt) {
    return cached;
  }

  const rows = db.prepare('SELECT catalog_type, payload_json FROM master_catalog ORDER BY catalog_type, name').all();

  const bundle = {
    version,
    etag: '',
    lastSyncAt: lastSyncAt || new Date().toISOString(),
    prescriptions: [],
    investigations: [],
    diagnoses: [],
    complaints: [],
    allergies: [],
  };

  for (const r of rows) {
    const item = JSON.parse(r.payload_json);
    if (r.catalog_type === 'prescription') bundle.prescriptions.push(item);
    else if (r.catalog_type === 'investigation') bundle.investigations.push(item);
    else if (r.catalog_type === 'diagnosis') bundle.diagnoses.push(item);
    else if (r.catalog_type === 'complaint') bundle.complaints.push(item);
    else if (r.catalog_type === 'allergy') bundle.allergies.push(item);
  }

  // Compute deterministic content-derived strong ETag before final serialization
  const rawPayloadForHash = JSON.stringify(bundle);
  const hashHex = crypto.createHash('sha256').update(rawPayloadForHash).digest('hex').slice(0, 16);
  bundle.etag = `"oosai-masters-v${version}-${hashHex}"`;

  const jsonBuf = Buffer.from(JSON.stringify(bundle), 'utf8');
  const gzipBuf = zlib.gzipSync(jsonBuf, { level: 6 });
  const brBuf = zlib.brotliCompressSync(jsonBuf, {
    params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 },
  });

  const entry = {
    version,
    rowCount,
    lastSyncAt,
    etag: bundle.etag,
    counts: {
      prescriptions: bundle.prescriptions.length,
      investigations: bundle.investigations.length,
      diagnoses: bundle.diagnoses.length,
      complaints: bundle.complaints.length,
      allergies: bundle.allergies.length,
    },
    bundle,
    jsonBuf,
    gzipBuf,
    brBuf,
  };

  bundleCacheByDb.set(db, entry);
  return entry;
}

export function getMasterBundle(db) {
  return getMasterBundleCached(db).bundle;
}

export function selectContentEncoding(acceptEncodingHeader) {
  const raw = String(acceptEncodingHeader || '').toLowerCase();
  if (!raw) return 'identity';

  let brQ = 0;
  let gzipQ = 0;
  for (const part of raw.split(',')) {
    const [encRaw, ...params] = part.trim().split(';');
    const enc = encRaw.trim();
    let q = 1;
    for (const p of params) {
      const m = /^q\s*=\s*([0-9.]+)$/.exec(p.trim());
      if (m) q = Number(m[1]);
    }
    if (!Number.isFinite(q) || q <= 0) continue;
    if (enc === 'br') brQ = Math.max(brQ, q);
    else if (enc === 'gzip') gzipQ = Math.max(gzipQ, q);
  }

  if (brQ > 0 && brQ >= gzipQ) return 'br';
  if (gzipQ > 0) return 'gzip';
  return 'identity';
}

export function matchesIfNoneMatch(ifNoneMatchHeader, etag) {
  if (!ifNoneMatchHeader || !etag) return false;
  const raw = String(ifNoneMatchHeader).trim();
  if (raw === '*') return true;
  const stripWeak = (t) => t.trim().replace(/^W\//i, '');
  const target = stripWeak(etag);
  return raw.split(',').some((candidate) => stripWeak(candidate) === target);
}

export async function searchMasterCatalog(db, config, type, query) {
  const q = String(query || '').trim();
  const catalogType =
    type === 'prescriptions' ? 'prescription' : type === 'investigations' ? 'investigation' : 'diagnosis';

  // Optional live proxy to OneHealth internal EMR API when configured
  if (config.oneHealthEmrUrl && q.length >= 2) {
    try {
      const upstream = await queryUpstreamOneHealth(config.oneHealthEmrUrl, catalogType, q);
      if (upstream && upstream.length > 0) {
        return { source: 'onehealth-live', items: upstream };
      }
    } catch {
      // Graceful fallback to local synced SQLite master catalog
    }
  }

  const escaped = `%${escapeSqlLike(q.toLowerCase())}%`;
  const rows = q
    ? db
        .prepare(
          "SELECT payload_json FROM master_catalog WHERE catalog_type = ? AND (LOWER(name) LIKE ? ESCAPE '\\' OR LOWER(payload_json) LIKE ? ESCAPE '\\') LIMIT 25"
        )
        .all(catalogType, escaped, escaped)
    : db.prepare('SELECT payload_json FROM master_catalog WHERE catalog_type = ? LIMIT 50').all(catalogType);

  return {
    source: 'intranet-cache',
    items: rows.map((r) => JSON.parse(r.payload_json)),
  };
}

async function queryUpstreamOneHealth(baseUrl, catalogType, query) {
  const base = baseUrl.replace(/\/+$/, '');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2000);
  try {
    if (catalogType === 'prescription') {
      const res = await fetch(
        `${base}/api/medicationList?productName=${encodeURIComponent(query)}&page=0&size=15`,
        { signal: controller.signal }
      );
      if (!res.ok) return null;
      const json = await res.json();
      return json?.data?.content || [];
    }
    if (catalogType === 'investigation') {
      const res = await fetch(`${base}/api/get-investigation-data?searchText=${encodeURIComponent(query)}`, {
        signal: controller.signal,
      });
      if (!res.ok) return null;
      const json = await res.json();
      return json?.data || [];
    }
    if (catalogType === 'diagnosis') {
      const res = await fetch(`${base}/api/diagnosis-master-get?name=${encodeURIComponent(query)}`, {
        signal: controller.signal,
      });
      if (!res.ok) return null;
      const json = await res.json();
      return json?.data || [];
    }
    return null;
  } finally {
    clearTimeout(timer);
  }
}
