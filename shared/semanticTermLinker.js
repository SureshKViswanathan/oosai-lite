/**
 * OOSAI-Lite Layer 4 Semantic Concept Linker (Pure ESM, Zero Browser/ORT Deps)
 *
 * Quantized Int8 SapBERT cosine similarity search for linking low-confidence clinical entities
 * to UMLS / ICD-10 / RadLex / LOINC / RxNorm concepts as strictly read-only suggestions.
 * Never mutates dictated text or overrides LASA / negation guards.
 */

import { isLasaProtected } from './terminologyEngine.js';

/**
 * Quantizes a Float32 vector into symmetric Int8 representation with per-vector scale.
 * @param {Float32Array|number[]} vec
 * @returns {{ int8: Int8Array, scale: number, dim: number }}
 */
export function quantizeFloat32ToInt8(vec) {
  if (!vec || typeof vec.length !== 'number' || vec.length === 0) {
    return { int8: new Int8Array(0), scale: 1, dim: 0 };
  }
  const dim = vec.length;
  let maxAbs = 0;
  for (let i = 0; i < dim; i++) {
    const a = Math.abs(vec[i]);
    if (a > maxAbs) maxAbs = a;
  }
  const scale = maxAbs > 0 ? maxAbs / 127 : 1;
  const invScale = maxAbs > 0 ? 127 / maxAbs : 0;
  const int8 = new Int8Array(dim);
  for (let i = 0; i < dim; i++) {
    const q = Math.round(vec[i] * invScale);
    int8[i] = q > 127 ? 127 : q < -127 ? -127 : q;
  }
  return { int8, scale, dim };
}

/**
 * Computes exact cosine similarity between a Float32 query vector and an Int8-quantized vector slice.
 * Handles both L2-normalized and unnormalized inputs cleanly.
 *
 * @param {Float32Array|number[]} queryF32
 * @param {Int8Array|ArrayBuffer} int8Buf
 * @param {number} offset Element offset into int8Buf
 * @param {number} scale Quantization scale factor
 * @param {number} dim Vector dimensionality
 * @returns {number} Cosine similarity in [-1, 1]
 */
export function cosineSimInt8(queryF32, int8Buf, offset, scale, dim) {
  if (!queryF32 || !int8Buf || !dim || dim <= 0 || !scale) return 0;
  const buf = int8Buf instanceof Int8Array ? int8Buf : new Int8Array(int8Buf);
  if (offset < 0 || offset + dim > buf.length || queryF32.length < dim) return 0;

  let dot = 0;
  let qSq = 0;
  let vSq = 0;
  for (let k = 0; k < dim; k++) {
    const qv = queryF32[k];
    const vv = buf[offset + k];
    dot += qv * vv;
    qSq += qv * qv;
    vSq += vv * vv;
  }

  if (qSq === 0 || vSq === 0) return 0;
  const sign = scale < 0 ? -1 : 1;
  const denom = Math.sqrt(qSq) * Math.sqrt(vSq);
  if (denom === 0) return 0;
  const sim = (dot * sign) / denom;
  return sim > 1 ? 1 : sim < -1 ? -1 : sim;
}

function normalizeQueryVector(raw) {
  if (!raw) return null;
  if (raw instanceof Float32Array) return raw;
  if (raw.data instanceof Float32Array) return raw.data;
  if (Array.isArray(raw) || ArrayBuffer.isView(raw)) return Float32Array.from(raw);
  return null;
}

function isEntityTypeCompatible(entityType, candidateType) {
  if (!entityType || !candidateType) return true;
  const et = String(entityType).toUpperCase();
  const ct = String(candidateType).toUpperCase();
  if (et === ct) return true;
  // Allow PROBLEM <-> ANATOMY or PROBLEM <-> FINDING cross-links only if compatible
  if ((et === 'PROBLEM' && ct === 'FINDING') || (et === 'FINDING' && ct === 'PROBLEM')) return true;
  return false;
}

function searchPackedVectorIndex(queryVec, vectorIndex, entity) {
  const vectors = vectorIndex.vectors || vectorIndex.int8Buf || vectorIndex.int8;
  const scales = vectorIndex.scales;
  const items = vectorIndex.items || vectorIndex.entries || vectorIndex.meta || vectorIndex.concepts;
  const dim = Number(vectorIndex.dim || queryVec.length);
  if (!vectors || !scales || !Array.isArray(items) || items.length === 0 || dim <= 0) {
    return null;
  }

  const int8View = vectors instanceof Int8Array ? vectors : new Int8Array(vectors);
  const count = Math.min(items.length, scales.length, Math.floor(int8View.length / dim));

  let best = null;
  let bestSim = -1;

  for (let i = 0; i < count; i++) {
    const item = items[i];
    if (!item) continue;
    if (!isEntityTypeCompatible(entity.type, item.type)) continue;

    const candidateName = item.preferredName || item.name || item.term || '';
    // Never override LASA guards!
    if (candidateName && isLasaProtected(entity.text, candidateName)) continue;

    const sim = cosineSimInt8(queryVec, int8View, i * dim, scales[i], dim);
    if (sim > bestSim) {
      bestSim = sim;
      best = item;
    }
  }

  return best ? { item: best, similarity: bestSim } : null;
}

function searchObjectListVectorIndex(queryVec, list, entity) {
  let best = null;
  let bestSim = -1;

  for (const item of list) {
    if (!item) continue;
    if (!isEntityTypeCompatible(entity.type, item.type)) continue;
    const candidateName = item.preferredName || item.name || item.term || '';
    if (candidateName && isLasaProtected(entity.text, candidateName)) continue;

    let int8 = item.int8;
    let scale = item.scale ?? 1;
    let dim = item.dim ?? queryVec.length;

    if (!int8 && item.vector) {
      const q = quantizeFloat32ToInt8(item.vector);
      int8 = q.int8;
      scale = q.scale;
      dim = q.dim;
    }
    if (!int8) continue;

    const sim = cosineSimInt8(queryVec, int8, 0, scale, dim);
    if (sim > bestSim) {
      bestSim = sim;
      best = item;
    }
  }

  return best ? { item: best, similarity: bestSim } : null;
}

/**
 * Links low-confidence clinical entities (`confidence < minLexicalThreshold`) using SapBERT embeddings
 * and an Int8-quantized vector index. Sets strictly read-only `linkedCode` metadata without ever
 * mutating dictated entity text, assertion, subject, or overriding LASA/negation guards.
 */
export async function linkLowConfidenceEntities(
  entities = [],
  embedFn = null,
  vectorIndex = null,
  { minLexicalThreshold = 0.85, minCosineSim = 0.78 } = {}
) {
  if (!Array.isArray(entities) || entities.length === 0 || typeof embedFn !== 'function' || !vectorIndex) {
    return entities;
  }

  const isArrayIndex = Array.isArray(vectorIndex);
  const queryCache = new Map();

  for (const ent of entities) {
    if (!ent || typeof ent !== 'object') continue;
    const conf = typeof ent.confidence === 'number' ? ent.confidence : 0;
    if (conf >= minLexicalThreshold && ent.code) continue;
    if (conf >= minLexicalThreshold && ent.linkedCode) continue;
    // Skip linking if confidence already meets lexical threshold unless no code exists?
    // Spec: link entities with confidence < minLexicalThreshold
    if (conf >= minLexicalThreshold) continue;

    const queryText = String(ent.canonical || ent.text || '').trim();
    if (!queryText) continue;

    let queryVec = queryCache.get(queryText);
    if (queryVec === undefined) {
      try {
        const rawVec = await embedFn(queryText);
        queryVec = normalizeQueryVector(rawVec);
      } catch {
        queryVec = null;
      }
      queryCache.set(queryText, queryVec);
    }
    if (!queryVec || queryVec.length === 0) continue;

    const hit = isArrayIndex
      ? searchObjectListVectorIndex(queryVec, vectorIndex, ent)
      : searchPackedVectorIndex(queryVec, vectorIndex, ent);

    if (hit && hit.similarity >= minCosineSim && hit.item?.code) {
      ent.linkedCode = {
        code: String(hit.item.code),
        system: String(hit.item.system || hit.item.codeSystem || 'UMLS'),
        preferredName: String(hit.item.preferredName || hit.item.name || hit.item.term || ''),
        similarity: +hit.similarity.toFixed(4),
        readOnly: true,
      };
    }
  }

  return entities;
}
