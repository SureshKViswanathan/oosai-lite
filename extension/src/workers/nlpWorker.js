/**
 * Ephemeral Dedicated Web Worker — 4-Layer Clinical NLP Stack
 *  - Layer 1: Clinical Gazetteer (`buildClinicalGazetteer`, `scanClinicalGazetteer`)
 *  - Layer 2: Direct-Tokenizer Neural NER (`initNerEngine`, `extractNeuralNerSpans`)
 *  - Layer 3: NegEx/ConText + Allergy Guard + Attribute Binding + Structured Regex (`extractClinicalEntities`)
 *  - Layer 4 (Opt-In): SapBERT `[CLS]` Embeddings + Int8 Vector Index (`embedEngine` + `semanticTermLinker`)
 *
 * Strictly isolated: ZERO browserApi.js / extApi.runtime / extApi.storage imports.
 * Resolves ONNX Runtime Web WASM binaries from same-origin ${location.origin}/vendor/ort/.
 */

import { probeClientHardware } from '../common/hardwareProbe.js';
import {
  ensureModelCached,
  getBudgetStatus,
  clearInactiveModels,
  readCachedModelBuffer,
} from '../common/modelCacheManager.js';
import {
  CLIENT_CACHE_DEFAULT_BUDGET_MB,
  getModelSpec,
} from '../../../shared/modelCatalog.js';
import {
  buildClinicalGazetteer,
  scanClinicalGazetteer,
} from '../../../shared/clinicalGazetteer.js';
import { extractClinicalEntities } from '../../../shared/clinicalExtractor.js';
import { linkLowConfidenceEntities } from '../../../shared/semanticTermLinker.js';
import {
  DEFAULT_NER_MODEL_ID,
  initNerEngine,
  extractNeuralNerSpans,
  isNerReady,
  getNerRuntimeInfo,
  disposeNerEngine,
} from '../wasm/nerEngine.js';
import {
  DEFAULT_EMBED_MODEL_ID,
  initEmbedEngine,
  embedClinicalTexts,
  isEmbedReady,
  getEmbedRuntimeInfo,
  disposeEmbedEngine,
} from '../wasm/embedEngine.js';

const DEFAULT_VECTORS_MODEL_ID = 'catalog-vectors/v1';

let initialized = false;
let activeDownloadAbort = null;

const workerConfig = {
  backendUrl: '',
  nerModel: DEFAULT_NER_MODEL_ID,
  embedModel: null,
  vectorsModel: null,
  enableSemanticLinking: false,
  budgetMB: CLIENT_CACHE_DEFAULT_BUDGET_MB,
};

let lexiconState = {
  masterBundle: null,
  terminologyBundle: null,
  syncedAt: 0,
};

let cachedGazetteer = null;
let cachedVectorIndex = null;
let cachedVectorModelId = '';

function resolveOrtDir() {
  if (typeof location !== 'undefined' && location.origin && location.origin !== 'null') {
    return `${location.origin}/vendor/ort/`;
  }
  return './vendor/ort/';
}

function getOrBuildGazetteer() {
  if (!cachedGazetteer) {
    cachedGazetteer = buildClinicalGazetteer({
      masterBundle: lexiconState.masterBundle,
      terminologyBundle: lexiconState.terminologyBundle,
    });
  }
  return cachedGazetteer;
}

function resolveLogicalModelId(rawId, fallbackId) {
  const clean = String(rawId || '').trim();
  if (!clean || clean === 'auto') return fallbackId;
  const spec = getModelSpec(clean);
  return spec ? spec.id : clean;
}

function postProgress(requestId, progress) {
  if (typeof self !== 'undefined' && typeof self.postMessage === 'function') {
    self.postMessage({
      type: 'PROGRESS',
      id: requestId,
      ...progress,
    });
  }
}

async function isModelCompleteInCache(modelId, budgetMB) {
  if (!modelId) return false;
  try {
    const status = await getBudgetStatus({ budgetMB });
    const found = (status?.models || []).find((m) => m.modelId === modelId);
    return Boolean(found?.complete);
  } catch {
    return false;
  }
}

async function loadVectorIndexFromCache(vectorsModelId = DEFAULT_VECTORS_MODEL_ID, budgetMB = workerConfig.budgetMB) {
  const resolvedId = resolveLogicalModelId(vectorsModelId, DEFAULT_VECTORS_MODEL_ID);
  if (cachedVectorIndex && cachedVectorModelId === resolvedId) {
    return cachedVectorIndex;
  }

  try {
    const [indexBuf, vectorsBuf] = await Promise.all([
      readCachedModelBuffer(`${resolvedId}/index.json`, { budgetMB }),
      readCachedModelBuffer(`${resolvedId}/vectors.bin`, { budgetMB }),
    ]);
    if (!indexBuf || !vectorsBuf) {
      return null;
    }

    const meta = JSON.parse(new TextDecoder().decode(new Uint8Array(indexBuf)));
    const vectors = new Int8Array(vectorsBuf);
    const dim = Number(meta?.dim || 768);
    if (!Array.isArray(meta?.items) || !Array.isArray(meta?.scales) || dim <= 0 || vectors.length < dim) {
      return null;
    }

    cachedVectorIndex = {
      ...meta,
      dim,
      vectors,
    };
    cachedVectorModelId = resolvedId;
    return cachedVectorIndex;
  } catch {
    return null;
  }
}

function isAbortError(err) {
  return err?.name === 'AbortError' || err?.code === 'ABORT_ERR';
}

async function resolveDefaultPinnedModels(payload = {}, budgetMB = workerConfig.budgetMB) {
  if (Array.isArray(payload.pinnedModelIds)) {
    return payload.pinnedModelIds;
  }
  const pinned = new Set(['onnx-community/silero-vad']);
  if (payload.sttModel) {
    pinned.add(resolveLogicalModelId(payload.sttModel, payload.sttModel));
  }
  try {
    const status = await getBudgetStatus({ budgetMB });
    for (const m of status?.models || []) {
      if (!m?.complete || !m?.modelId) continue;
      const spec = getModelSpec(m.modelId);
      if (spec && (spec.role === 'stt' || spec.role === 'vad')) {
        pinned.add(spec.id);
      }
    }
  } catch {
    // Non-fatal
  }
  return [...pinned];
}

async function handleInit(requestId, payload = {}) {
  const backendUrl = String(payload.backendUrl || '').replace(/\/+$/, '');
  const nerModel = resolveLogicalModelId(payload.nerModel || workerConfig.nerModel, DEFAULT_NER_MODEL_ID);
  const enableSemanticLinking = Boolean(payload.enableSemanticLinking);
  const embedModel = payload.embedModel
    ? resolveLogicalModelId(payload.embedModel, DEFAULT_EMBED_MODEL_ID)
    : enableSemanticLinking
      ? DEFAULT_EMBED_MODEL_ID
      : null;
  const vectorsModel = payload.vectorsModel
    ? resolveLogicalModelId(payload.vectorsModel, DEFAULT_VECTORS_MODEL_ID)
    : enableSemanticLinking
      ? DEFAULT_VECTORS_MODEL_ID
      : null;
  const budgetMB = payload.budgetMB ?? CLIENT_CACHE_DEFAULT_BUDGET_MB;

  workerConfig.backendUrl = backendUrl;
  workerConfig.nerModel = nerModel;
  workerConfig.embedModel = embedModel;
  workerConfig.vectorsModel = vectorsModel;
  workerConfig.enableSemanticLinking = enableSemanticLinking;
  workerConfig.budgetMB = budgetMB;

  // Ensure Layer 1 gazetteer is always compiled and ready
  getOrBuildGazetteer();

  let nerInitError = null;
  let embedInitError = null;
  const shouldEnsureCache = payload.ensureCache !== false && Boolean(backendUrl);
  let resolvedPinnedModelIds = Array.isArray(payload.pinnedModelIds) ? [...payload.pinnedModelIds] : null;

  if (shouldEnsureCache) {
    if (activeDownloadAbort) {
      try { activeDownloadAbort.abort(); } catch {}
    }
    activeDownloadAbort = new AbortController();
    const { signal } = activeDownloadAbort;
    const pinnedModelIds = await resolveDefaultPinnedModels(payload, budgetMB);
    resolvedPinnedModelIds = pinnedModelIds;
    const onProgress = (info) => postProgress(requestId, info);

    try {
      try {
        await ensureModelCached(backendUrl, nerModel, null, {
          budgetMB,
          pinnedModelIds,
          signal,
          onProgress,
        });
      } catch (err) {
        if (isAbortError(err) || payload.strictInit) throw err;
        nerInitError = err?.message || String(err);
      }

      if (enableSemanticLinking && embedModel) {
        try {
          await ensureModelCached(backendUrl, embedModel, null, {
            budgetMB,
            pinnedModelIds: [...pinnedModelIds, nerModel],
            signal,
            onProgress,
          });
        } catch (err) {
          if (isAbortError(err) || payload.strictInit) throw err;
          embedInitError = err?.message || String(err);
        }
      }

      if (enableSemanticLinking && vectorsModel) {
        try {
          await ensureModelCached(backendUrl, vectorsModel, null, {
            budgetMB,
            pinnedModelIds: [...pinnedModelIds, nerModel, ...(embedModel ? [embedModel] : [])],
            signal,
            onProgress,
          });
        } catch (err) {
          if (isAbortError(err) || payload.strictInit) throw err;
          if (!embedInitError) embedInitError = err?.message || String(err);
        }
      }
    } finally {
      if (activeDownloadAbort?.signal === signal) {
        activeDownloadAbort = null;
      }
    }
  }

  // Layer 2: Initialize Neural NER only when cached in OPFS/CacheStorage (or forced for tests);
  // otherwise degrade gracefully to Layer 1 + Layer 3 (neuralSpans = []).
  if (payload.skipNerInit !== true) {
    const nerCached = payload.forceNerInit || (await isModelCompleteInCache(nerModel, budgetMB));
    if (nerCached) {
      try {
        await initNerEngine(backendUrl || 'http://127.0.0.1:8787', nerModel, {
          ortDir: resolveOrtDir(),
          numThreads: payload.numThreads,
          localModelPath: payload.localModelPath,
          cacheOptions: {
            budgetMB,
            ...(Array.isArray(resolvedPinnedModelIds)
              ? { pinnedModelIds: Array.from(new Set([...resolvedPinnedModelIds, nerModel])) }
              : {}),
          },
          onProgress: (info) => postProgress(requestId, info),
        });
      } catch (err) {
        nerInitError = err?.message || String(err);
      }
    }
  }

  // Layer 4 (Strictly Opt-In): Initialize SapBERT + Int8 vector index ONLY when enableSemanticLinking === true
  if (enableSemanticLinking) {
    const targetEmbed = embedModel || DEFAULT_EMBED_MODEL_ID;
    const targetVectors = vectorsModel || DEFAULT_VECTORS_MODEL_ID;
    const embedCached = payload.forceEmbedInit || (await isModelCompleteInCache(targetEmbed, budgetMB));
    if (embedCached) {
      try {
        await initEmbedEngine(backendUrl || 'http://127.0.0.1:8787', {
          modelId: targetEmbed,
          ortDir: resolveOrtDir(),
          numThreads: payload.numThreads,
          localModelPath: payload.localModelPath,
          cacheOptions: {
            budgetMB,
            ...(Array.isArray(resolvedPinnedModelIds)
              ? { pinnedModelIds: Array.from(new Set([...resolvedPinnedModelIds, nerModel, targetEmbed])) }
              : {}),
          },
          onProgress: (info) => postProgress(requestId, info),
        });
      } catch (err) {
        embedInitError = err?.message || String(err);
      }
    }
    await loadVectorIndexFromCache(targetVectors, budgetMB);
  } else {
    if (isEmbedReady()) {
      await disposeEmbedEngine().catch(() => {});
    }
    cachedVectorIndex = null;
    cachedVectorModelId = '';
  }

  initialized = true;
  return {
    initialized,
    nerModel: workerConfig.nerModel,
    nerReady: isNerReady(),
    nerDegraded: !isNerReady(),
    ...(nerInitError ? { nerInitError } : {}),
    embedModel: workerConfig.embedModel,
    embedReady: isEmbedReady(),
    ...(embedInitError ? { embedInitError } : {}),
    vectorsModel: workerConfig.vectorsModel,
    vectorsReady: Boolean(cachedVectorIndex),
    enableSemanticLinking: workerConfig.enableSemanticLinking,
    lexiconSynced: Boolean(lexiconState.masterBundle || lexiconState.terminologyBundle),
    gazetteerTermCount: cachedGazetteer?.termCount || 0,
    ortDir: resolveOrtDir(),
  };
}

function handleSyncLexicon(payload = {}) {
  lexiconState = {
    masterBundle: payload.masterBundle ?? null,
    terminologyBundle: payload.terminologyBundle ?? null,
    syncedAt: Date.now(),
  };
  cachedGazetteer = buildClinicalGazetteer({
    masterBundle: lexiconState.masterBundle,
    terminologyBundle: lexiconState.terminologyBundle,
    extraTerms: Array.isArray(payload.extraTerms) ? payload.extraTerms : [],
  });
  return {
    synced: true,
    syncedAt: lexiconState.syncedAt,
    termCount: cachedGazetteer.termCount,
    hasMasterBundle: Boolean(lexiconState.masterBundle),
    hasTerminologyBundle: Boolean(lexiconState.terminologyBundle),
  };
}

async function ensureSemanticRuntimeReady(payload = {}) {
  const targetEmbed = resolveLogicalModelId(
    payload.embedModel || workerConfig.embedModel,
    DEFAULT_EMBED_MODEL_ID
  );
  const targetVectors = resolveLogicalModelId(
    payload.vectorsModel || workerConfig.vectorsModel,
    DEFAULT_VECTORS_MODEL_ID
  );
  const budgetMB = payload.budgetMB ?? workerConfig.budgetMB;
  const backendUrl = String(payload.backendUrl || workerConfig.backendUrl || '').replace(/\/+$/, '');

  if (payload.ensureCache !== false && backendUrl) {
    const pinnedModelIds = await resolveDefaultPinnedModels(payload, budgetMB);
    if (!isEmbedReady() && !(await isModelCompleteInCache(targetEmbed, budgetMB))) {
      await ensureModelCached(backendUrl, targetEmbed, null, {
        budgetMB,
        pinnedModelIds: [...pinnedModelIds, workerConfig.nerModel].filter(Boolean),
      }).catch((err) => {
        if (isAbortError(err)) throw err;
      });
    }
    if (!cachedVectorIndex && !(await isModelCompleteInCache(targetVectors, budgetMB))) {
      await ensureModelCached(backendUrl, targetVectors, null, {
        budgetMB,
        pinnedModelIds: [...pinnedModelIds, workerConfig.nerModel, targetEmbed].filter(Boolean),
      }).catch((err) => {
        if (isAbortError(err)) throw err;
      });
    }
  }

  if (!isEmbedReady()) {
    const embedCached = payload.forceEmbedInit || (await isModelCompleteInCache(targetEmbed, budgetMB));
    if (embedCached) {
      await initEmbedEngine(backendUrl || 'http://127.0.0.1:8787', {
        modelId: targetEmbed,
        ortDir: resolveOrtDir(),
        localModelPath: payload.localModelPath,
      }).catch(() => {});
    }
  }

  const vectorIndex =
    payload.vectorIndex || (await loadVectorIndexFromCache(targetVectors, budgetMB));

  return {
    ready: isEmbedReady() && Boolean(vectorIndex),
    vectorIndex,
  };
}

async function handleExtract(requestId, payload = {}) {
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const text = String(payload.text || '');

  const requestedSemantic =
    payload.enableSemanticLinking !== undefined
      ? Boolean(payload.enableSemanticLinking)
      : workerConfig.enableSemanticLinking;

  const requestedNerModel = payload.nerModel
    ? resolveLogicalModelId(payload.nerModel, DEFAULT_NER_MODEL_ID)
    : workerConfig.nerModel;

  const cleanBackendUrl = payload.backendUrl
    ? String(payload.backendUrl).replace(/\/+$/, '')
    : workerConfig.backendUrl;

  if (
    !initialized ||
    requestedNerModel !== workerConfig.nerModel ||
    requestedSemantic !== workerConfig.enableSemanticLinking ||
    (cleanBackendUrl && cleanBackendUrl !== workerConfig.backendUrl)
  ) {
    await handleInit(requestId, {
      backendUrl: cleanBackendUrl,
      nerModel: requestedNerModel,
      embedModel: payload.embedModel || workerConfig.embedModel,
      vectorsModel: payload.vectorsModel || workerConfig.vectorsModel,
      enableSemanticLinking: requestedSemantic,
      budgetMB: payload.budgetMB ?? workerConfig.budgetMB,
      ensureCache: payload.options?.gazetteerOnly ? false : payload.ensureCache !== false,
      pinnedModelIds: payload.pinnedModelIds,
      sttModel: payload.sttModel,
      strictInit: payload.strictInit,
      localModelPath: payload.localModelPath,
      forceNerInit: payload.forceNerInit,
      forceEmbedInit: payload.forceEmbedInit,
    });
  }

  const gazetteer = getOrBuildGazetteer();

  if (!text.trim()) {
    return {
      entities: [],
      vitals: {},
      findings: [],
      latencyMs: 0,
      nerEngine: isNerReady() ? getNerRuntimeInfo().modelId : 'gazetteer+negex',
      semanticLinkingUsed: false,
      textLength: 0,
      lexiconSynced: Boolean(lexiconState.masterBundle || lexiconState.terminologyBundle),
    };
  }

  // Layer 1 fast-path check if caller explicitly requested gazetteer-only scan
  if (payload.options?.gazetteerOnly) {
    const gazHits = scanClinicalGazetteer(text, gazetteer);
    const latencyMs = +((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0).toFixed(2);
    return {
      entities: gazHits,
      vitals: {},
      findings: [],
      latencyMs,
      nerEngine: 'gazetteer-only',
      semanticLinkingUsed: false,
      textLength: text.length,
      lexiconSynced: Boolean(lexiconState.masterBundle || lexiconState.terminologyBundle),
    };
  }

  // Layer 2: Neural NER spans (degrades gracefully to [] if NER weights not cached)
  let neuralSpans = Array.isArray(payload.neuralSpans) ? payload.neuralSpans : [];
  let nerEngineLabel = 'gazetteer+negex';
  if (neuralSpans.length > 0) {
    nerEngineLabel = 'external-ner-spans';
  } else if (isNerReady() && payload.options?.useNeuralNer !== false) {
    try {
      neuralSpans = await extractNeuralNerSpans(text, payload.options || {});
      nerEngineLabel = getNerRuntimeInfo().modelId || workerConfig.nerModel;
    } catch {
      neuralSpans = [];
    }
  }

  // Layer 1 + Layer 3: Gazetteer + Neural fusion + NegEx/ConText + Attribute Linking + Structured Regex
  const extracted = extractClinicalEntities(text, {
    gazetteer,
    neuralSpans,
  });

  // Layer 4 (Strictly Opt-In, Read-Only): SapBERT + Int8 vector index linking for low-confidence spans
  let semanticLinkingUsed = false;
  if (requestedSemantic) {
    const sem = await ensureSemanticRuntimeReady(payload);
    if (sem.ready && sem.vectorIndex) {
      await linkLowConfidenceEntities(
        extracted.entities,
        async (queryText) => {
          const vecs = await embedClinicalTexts([queryText]);
          return vecs[0] || null;
        },
        sem.vectorIndex,
        payload.options?.semanticOptions || {}
      );
      semanticLinkingUsed = true;
    }
  }

  const latencyMs = +((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0).toFixed(2);
  return {
    entities: extracted.entities,
    vitals: extracted.vitals,
    findings: extracted.findings,
    latencyMs,
    nerEngine: nerEngineLabel,
    nerReady: isNerReady(),
    semanticLinkingUsed,
    textLength: text.length,
    lexiconSynced: Boolean(lexiconState.masterBundle || lexiconState.terminologyBundle),
  };
}

async function handleLink(payload = {}) {
  const entities = Array.isArray(payload.entities)
    ? payload.entities.map((e) => (e && typeof e === 'object' ? { ...e } : e))
    : [];
  if (entities.length === 0) {
    return {
      entities: [],
      linkedCount: 0,
      semanticLinkingUsed: false,
      engine: 'sapbert-unavailable',
    };
  }

  const sem = await ensureSemanticRuntimeReady(payload);
  const embedFn = typeof payload.embedFn === 'function'
    ? payload.embedFn
    : isEmbedReady()
      ? async (queryText) => {
          const vecs = await embedClinicalTexts([queryText]);
          return vecs[0] || null;
        }
      : null;

  if (!embedFn || !sem.vectorIndex) {
    return {
      entities,
      linkedCount: 0,
      semanticLinkingUsed: false,
      engine: 'sapbert-unavailable',
    };
  }

  await linkLowConfidenceEntities(
    entities,
    embedFn,
    sem.vectorIndex,
    payload.options || {}
  );
  const linkedCount = entities.filter((e) => Boolean(e?.linkedCode)).length;
  return {
    entities,
    linkedCount,
    semanticLinkingUsed: true,
    engine: getEmbedRuntimeInfo().modelId || DEFAULT_EMBED_MODEL_ID,
  };
}

async function handleMessage(msg) {
  const { id, op, payload = {} } = msg || {};
  if (!op) {
    throw new Error('Worker message missing op');
  }

  switch (op) {
    case 'PROBE':
      return {
        hardware: await probeClientHardware(payload.policy || {}),
        ortDir: resolveOrtDir(),
      };

    case 'INIT':
      return handleInit(id, payload);

    case 'SYNC_LEXICON':
      return handleSyncLexicon(payload);

    case 'EXTRACT':
      return handleExtract(id, payload);

    case 'LINK':
      return handleLink(payload);

    case 'CANCEL_DOWNLOAD':
      if (activeDownloadAbort) {
        activeDownloadAbort.abort();
        activeDownloadAbort = null;
        return { cancelled: true };
      }
      return { cancelled: false };

    case 'CACHE_STATUS':
      return getBudgetStatus({ budgetMB: payload.budgetMB ?? workerConfig.budgetMB });

    case 'CLEAR_INACTIVE':
      return clearInactiveModels(payload.activeModelIds || [], {
        budgetMB: payload.budgetMB ?? workerConfig.budgetMB,
      });

    case 'STATUS': {
      const cache = await getBudgetStatus({ budgetMB: workerConfig.budgetMB }).catch(() => null);
      return {
        initialized,
        nerModel: workerConfig.nerModel,
        nerReady: isNerReady(),
        nerRuntime: getNerRuntimeInfo(),
        embedModel: workerConfig.embedModel,
        embedReady: isEmbedReady(),
        embedRuntime: getEmbedRuntimeInfo(),
        vectorsModel: workerConfig.vectorsModel,
        vectorsReady: Boolean(cachedVectorIndex),
        enableSemanticLinking: workerConfig.enableSemanticLinking,
        lexiconSynced: Boolean(lexiconState.masterBundle || lexiconState.terminologyBundle),
        syncedAt: lexiconState.syncedAt,
        gazetteerTermCount: cachedGazetteer?.termCount || 0,
        downloading: Boolean(activeDownloadAbort),
        ortDir: resolveOrtDir(),
        cache,
      };
    }

    case 'DISPOSE':
      if (activeDownloadAbort) {
        try { activeDownloadAbort.abort(); } catch {}
        activeDownloadAbort = null;
      }
      await Promise.allSettled([disposeNerEngine(), disposeEmbedEngine()]);
      cachedVectorIndex = null;
      cachedVectorModelId = '';
      cachedGazetteer = null;
      lexiconState = { masterBundle: null, terminologyBundle: null, syncedAt: 0 };
      initialized = false;
      return { disposed: true };

    default:
      throw new Error(`Unsupported nlpWorker op: ${op}`);
  }
}

if (typeof self !== 'undefined' && typeof self.addEventListener === 'function') {
  self.addEventListener('message', async (event) => {
    const msg = event?.data;
    if (!msg || typeof msg !== 'object' || !msg.op) return;
    const { id } = msg;
    try {
      const result = await handleMessage(msg);
      self.postMessage({ id, ok: true, result });
    } catch (err) {
      self.postMessage({
        id,
        ok: false,
        error: err?.message || String(err),
        code: err?.code || err?.name || 'WORKER_ERROR',
      });
    }
  });
}

export { handleMessage, resolveOrtDir };
