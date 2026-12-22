/**
 * Unified Client-Side Clinical AI Model Registry & <= 1 GB Budget Catalog
 * Pure ESM with zero external dependencies (shared by backend, workers, extension UI, CLI & tests).
 */

export const CLIENT_CACHE_DEFAULT_BUDGET_MB = 1000;
export const CLIENT_CACHE_HARD_CEILING_MB = 1024;
export const CLIENT_CACHE_BYTES_PER_MB = 1024 * 1024;
export const DEFAULT_MODEL_ID = 'Xenova/whisper-base.en';

const WHISPER_ROOT_FILES_11 = Object.freeze([
  'added_tokens.json',
  'config.json',
  'generation_config.json',
  'merges.txt',
  'normalizer.json',
  'preprocessor_config.json',
  'quantize_config.json',
  'special_tokens_map.json',
  'tokenizer.json',
  'tokenizer_config.json',
  'vocab.json',
]);

const WHISPER_ROOT_FILES_10 = Object.freeze([
  'added_tokens.json',
  'config.json',
  'generation_config.json',
  'merges.txt',
  'normalizer.json',
  'preprocessor_config.json',
  'special_tokens_map.json',
  'tokenizer.json',
  'tokenizer_config.json',
  'vocab.json',
]);

const MOONSHINE_ROOT_FILES = Object.freeze([
  'config.json',
  'generation_config.json',
  'preprocessor_config.json',
  'special_tokens_map.json',
  'tokenizer.json',
  'tokenizer_config.json',
]);

const MEDICAL_NER_ROOT_FILES = Object.freeze([
  'config.json',
  'quantize_config.json',
  'special_tokens_map.json',
  'tokenizer.json',
  'tokenizer_config.json',
]);

const BIOMEDICAL_NER_ROOT_FILES = Object.freeze([
  'config.json',
  'quantize_config.json',
  'special_tokens_map.json',
  'tokenizer.json',
  'tokenizer_config.json',
  'vocab.txt',
]);

const SAPBERT_ROOT_FILES = Object.freeze([
  'config.json',
  'special_tokens_map.json',
  'tokenizer.json',
  'tokenizer_config.json',
  'vocab.txt',
]);

export const MODEL_COMPONENTS = Object.freeze({
  'silero-vad': Object.freeze({
    id: 'onnx-community/silero-vad',
    hfRepo: 'onnx-community/silero-vad',
    role: 'vad',
    license: 'MIT',
    variants: Object.freeze({
      fp32: Object.freeze({
        device: 'wasm',
        dtype: 'fp32',
        approxBytes: 2_244_156,
        files: Object.freeze(['LICENSE', 'README.md', 'onnx/model.onnx']),
      }),
    }),
  }),

  'whisper-large-v3-turbo': Object.freeze({
    id: 'onnx-community/whisper-large-v3-turbo',
    hfRepo: 'onnx-community/whisper-large-v3-turbo',
    role: 'stt',
    license: 'MIT',
    supportsPromptBias: true,
    multilingual: true,
    maxTargetPositions: 448,
    variants: Object.freeze({
      'webgpu-fp16': Object.freeze({
        device: 'webgpu',
        dtype: Object.freeze({ encoder_model: 'q4f16', decoder_model_merged: 'fp16' }),
        approxBytes: 718_590_658,
        files: Object.freeze([
          ...WHISPER_ROOT_FILES_11,
          'onnx/encoder_model_q4f16.onnx',
          'onnx/decoder_model_merged_fp16.onnx',
        ]),
      }),
      'webgpu-fp16-compact': Object.freeze({
        device: 'webgpu',
        dtype: Object.freeze({ encoder_model: 'q4f16', decoder_model_merged: 'q4f16' }),
        approxBytes: 567_868_336,
        files: Object.freeze([
          ...WHISPER_ROOT_FILES_11,
          'onnx/encoder_model_q4f16.onnx',
          'onnx/decoder_model_merged_q4f16.onnx',
        ]),
      }),
      'webgpu-fp32': Object.freeze({
        device: 'webgpu',
        dtype: Object.freeze({ encoder_model: 'q4', decoder_model_merged: 'q4' }),
        approxBytes: 763_479_238,
        files: Object.freeze([
          ...WHISPER_ROOT_FILES_11,
          'onnx/encoder_model_q4.onnx',
          'onnx/decoder_model_merged_q4.onnx',
        ]),
      }),
    }),
  }),

  'distil-medium.en': Object.freeze({
    id: 'distil-whisper/distil-medium.en',
    hfRepo: 'distil-whisper/distil-medium.en',
    role: 'stt',
    license: 'MIT',
    supportsPromptBias: false,
    multilingual: false,
    maxTargetPositions: 448,
    variants: Object.freeze({
      'cpu-q8': Object.freeze({
        device: 'wasm',
        dtype: 'q8',
        approxBytes: 406_664_133,
        files: Object.freeze([
          ...WHISPER_ROOT_FILES_10,
          'onnx/encoder_model_quantized.onnx',
          'onnx/decoder_model_merged_quantized.onnx',
        ]),
      }),
    }),
  }),

  'whisper-small': Object.freeze({
    id: 'onnx-community/whisper-small',
    hfRepo: 'onnx-community/whisper-small',
    role: 'stt',
    license: 'MIT',
    supportsPromptBias: true,
    multilingual: true,
    maxTargetPositions: 448,
    variants: Object.freeze({
      'cpu-q8': Object.freeze({
        device: 'wasm',
        dtype: 'q8',
        approxBytes: 253_476_656,
        files: Object.freeze([
          ...WHISPER_ROOT_FILES_11,
          'onnx/encoder_model_quantized.onnx',
          'onnx/decoder_model_merged_quantized.onnx',
        ]),
      }),
    }),
  }),

  'distil-small.en': Object.freeze({
    id: 'onnx-community/distil-small.en',
    hfRepo: 'onnx-community/distil-small.en',
    role: 'stt',
    license: 'MIT',
    supportsPromptBias: false,
    multilingual: false,
    maxTargetPositions: 448,
    variants: Object.freeze({
      'cpu-q8': Object.freeze({
        device: 'wasm',
        dtype: 'q8',
        approxBytes: 176_315_586,
        files: Object.freeze([
          ...WHISPER_ROOT_FILES_11,
          'onnx/encoder_model_quantized.onnx',
          'onnx/decoder_model_merged_quantized.onnx',
        ]),
      }),
    }),
  }),

  'moonshine-base': Object.freeze({
    id: 'onnx-community/moonshine-base-ONNX',
    hfRepo: 'onnx-community/moonshine-base-ONNX',
    role: 'stt',
    license: 'MIT',
    supportsPromptBias: false,
    multilingual: false,
    maxTargetPositions: 194,
    variants: Object.freeze({
      'cpu-q8': Object.freeze({
        device: 'wasm',
        dtype: 'q8',
        approxBytes: 66_910_622,
        files: Object.freeze([
          ...MOONSHINE_ROOT_FILES,
          'onnx/encoder_model_quantized.onnx',
          'onnx/decoder_model_merged_quantized.onnx',
        ]),
      }),
    }),
  }),

  'whisper-base.en': Object.freeze({
    id: 'Xenova/whisper-base.en',
    hfRepo: 'Xenova/whisper-base.en',
    role: 'stt',
    license: 'MIT',
    supportsPromptBias: true,
    multilingual: false,
    maxTargetPositions: 448,
    variants: Object.freeze({
      'cpu-q8': Object.freeze({
        device: 'wasm',
        dtype: 'q8',
        approxBytes: 80_553_222,
        files: Object.freeze([
          ...WHISPER_ROOT_FILES_10,
          'onnx/encoder_model_quantized.onnx',
          'onnx/decoder_model_merged_quantized.onnx',
        ]),
      }),
    }),
  }),

  'whisper-tiny.en': Object.freeze({
    id: 'Xenova/whisper-tiny.en',
    hfRepo: 'Xenova/whisper-tiny.en',
    role: 'stt',
    license: 'MIT',
    supportsPromptBias: true,
    multilingual: false,
    maxTargetPositions: 448,
    variants: Object.freeze({
      'cpu-q8': Object.freeze({
        device: 'wasm',
        dtype: 'q8',
        approxBytes: 44_497_724,
        files: Object.freeze([
          ...WHISPER_ROOT_FILES_10,
          'onnx/encoder_model_quantized.onnx',
          'onnx/decoder_model_merged_quantized.onnx',
        ]),
      }),
    }),
  }),

  'medical-ner': Object.freeze({
    id: 'onnx-community/Medical-NER-ONNX',
    hfRepo: 'onnx-community/Medical-NER-ONNX',
    role: 'ner',
    license: 'MIT',
    variants: Object.freeze({
      'cpu-q8': Object.freeze({
        device: 'wasm',
        dtype: 'q8',
        approxBytes: 231_464_997,
        files: Object.freeze([...MEDICAL_NER_ROOT_FILES, 'onnx/model_quantized.onnx']),
      }),
    }),
  }),

  'biomedical-ner-all': Object.freeze({
    id: 'onnx-community/biomedical-ner-all-ONNX',
    hfRepo: 'onnx-community/biomedical-ner-all-ONNX',
    role: 'ner',
    license: 'Apache-2.0',
    variants: Object.freeze({
      'cpu-q8': Object.freeze({
        device: 'wasm',
        dtype: 'q8',
        approxBytes: 67_953_375,
        files: Object.freeze([...BIOMEDICAL_NER_ROOT_FILES, 'onnx/model_quantized.onnx']),
      }),
    }),
  }),

  sapbert: Object.freeze({
    id: 'MaunikG/SapBERT-from-PubMedBERT-fulltext-ONNX',
    hfRepo: 'MaunikG/SapBERT-from-PubMedBERT-fulltext-ONNX',
    role: 'embed',
    license: 'Apache-2.0',
    variants: Object.freeze({
      'cpu-q8': Object.freeze({
        device: 'wasm',
        dtype: 'q8',
        approxBytes: 110_551_346,
        files: Object.freeze([...SAPBERT_ROOT_FILES, 'onnx/model_quantized.onnx']),
      }),
    }),
  }),

  'catalog-vectors': Object.freeze({
    id: 'catalog-vectors/v1',
    hfRepo: 'catalog-vectors/v1',
    role: 'vectors',
    license: 'Internal',
    variants: Object.freeze({
      int8: Object.freeze({
        device: 'wasm',
        dtype: 'int8',
        approxBytes: 15 * CLIENT_CACHE_BYTES_PER_MB,
        files: Object.freeze(['index.json', 'vectors.bin']),
      }),
    }),
  }),
});

export const LEGACY_MODEL_ALIASES = Object.freeze({
  'Xenova/whisper-base.en': 'whisper-base.en',
  'Xenova/whisper-tiny.en': 'whisper-tiny.en',
  'onnx-community/silero-vad': 'silero-vad',
  'onnx-community/whisper-large-v3-turbo': 'whisper-large-v3-turbo',
  'distil-whisper/distil-medium.en': 'distil-medium.en',
  'onnx-community/whisper-small': 'whisper-small',
  'onnx-community/distil-small.en': 'distil-small.en',
  'onnx-community/moonshine-base-ONNX': 'moonshine-base',
  'onnx-community/Medical-NER-ONNX': 'medical-ner',
  'onnx-community/biomedical-ner-all-ONNX': 'biomedical-ner-all',
  'MaunikG/SapBERT-from-PubMedBERT-fulltext-ONNX': 'sapbert',
  'catalog-vectors/v1': 'catalog-vectors',
  'catalog-vectors': 'catalog-vectors',
});

const VAD_BYTES = MODEL_COMPONENTS['silero-vad'].variants.fp32.approxBytes;
const BIO_NER_BYTES = MODEL_COMPONENTS['biomedical-ner-all'].variants['cpu-q8'].approxBytes;
const SAPBERT_BYTES = MODEL_COMPONENTS.sapbert.variants['cpu-q8'].approxBytes;
const VECTORS_BYTES = MODEL_COMPONENTS['catalog-vectors'].variants.int8.approxBytes;

export const MODEL_PROFILES = Object.freeze({
  'pro-webgpu-fp16': Object.freeze({
    id: 'pro-webgpu-fp16',
    displayName: 'Pro WebGPU (FP16)',
    sttModel: 'onnx-community/whisper-large-v3-turbo',
    sttVariant: 'webgpu-fp16',
    vadModel: 'onnx-community/silero-vad',
    defaultNerModel: 'onnx-community/biomedical-ner-all-ONNX',
    optionalEmbedModel: 'MaunikG/SapBERT-from-PubMedBERT-fulltext-ONNX',
    optionalVectorsModel: 'catalog-vectors/v1',
    approxTotalBytesCore:
      MODEL_COMPONENTS['whisper-large-v3-turbo'].variants['webgpu-fp16'].approxBytes +
      VAD_BYTES +
      BIO_NER_BYTES,
    approxTotalBytesWithEmbed:
      MODEL_COMPONENTS['whisper-large-v3-turbo'].variants['webgpu-fp16'].approxBytes +
      VAD_BYTES +
      BIO_NER_BYTES +
      SAPBERT_BYTES +
      VECTORS_BYTES,
  }),

  'pro-webgpu-fp32': Object.freeze({
    id: 'pro-webgpu-fp32',
    displayName: 'Pro WebGPU (FP32 / Q4)',
    sttModel: 'onnx-community/whisper-large-v3-turbo',
    sttVariant: 'webgpu-fp32',
    vadModel: 'onnx-community/silero-vad',
    defaultNerModel: 'onnx-community/biomedical-ner-all-ONNX',
    optionalEmbedModel: 'MaunikG/SapBERT-from-PubMedBERT-fulltext-ONNX',
    optionalVectorsModel: 'catalog-vectors/v1',
    approxTotalBytesCore:
      MODEL_COMPONENTS['whisper-large-v3-turbo'].variants['webgpu-fp32'].approxBytes +
      VAD_BYTES +
      BIO_NER_BYTES,
    approxTotalBytesWithEmbed:
      MODEL_COMPONENTS['whisper-large-v3-turbo'].variants['webgpu-fp32'].approxBytes +
      VAD_BYTES +
      BIO_NER_BYTES +
      SAPBERT_BYTES +
      VECTORS_BYTES,
  }),

  'standard-cpu': Object.freeze({
    id: 'standard-cpu',
    displayName: 'Standard CPU (4-Thread WASM)',
    sttModel: 'onnx-community/whisper-small',
    sttVariant: 'cpu-q8',
    vadModel: 'onnx-community/silero-vad',
    defaultNerModel: 'onnx-community/biomedical-ner-all-ONNX',
    optionalHighRamNerModel: 'onnx-community/Medical-NER-ONNX',
    optionalEmbedModel: 'MaunikG/SapBERT-from-PubMedBERT-fulltext-ONNX',
    optionalVectorsModel: 'catalog-vectors/v1',
    approxTotalBytesCore:
      MODEL_COMPONENTS['whisper-small'].variants['cpu-q8'].approxBytes + VAD_BYTES + BIO_NER_BYTES,
    approxTotalBytesWithEmbed:
      MODEL_COMPONENTS['whisper-small'].variants['cpu-q8'].approxBytes +
      VAD_BYTES +
      BIO_NER_BYTES +
      SAPBERT_BYTES +
      VECTORS_BYTES,
  }),

  'accent-cpu': Object.freeze({
    id: 'accent-cpu',
    displayName: 'Accent-Resilient CPU (Whisper Small)',
    sttModel: 'onnx-community/whisper-small',
    sttVariant: 'cpu-q8',
    vadModel: 'onnx-community/silero-vad',
    defaultNerModel: 'onnx-community/biomedical-ner-all-ONNX',
    optionalEmbedModel: 'MaunikG/SapBERT-from-PubMedBERT-fulltext-ONNX',
    optionalVectorsModel: 'catalog-vectors/v1',
    approxTotalBytesCore:
      MODEL_COMPONENTS['whisper-small'].variants['cpu-q8'].approxBytes + VAD_BYTES + BIO_NER_BYTES,
    approxTotalBytesWithEmbed:
      MODEL_COMPONENTS['whisper-small'].variants['cpu-q8'].approxBytes +
      VAD_BYTES +
      BIO_NER_BYTES +
      SAPBERT_BYTES +
      VECTORS_BYTES,
  }),

  lite: Object.freeze({
    id: 'lite',
    displayName: 'Lite CPU (Whisper Base EN)',
    sttModel: 'Xenova/whisper-base.en',
    sttVariant: 'cpu-q8',
    vadModel: 'onnx-community/silero-vad',
    defaultNerModel: 'onnx-community/biomedical-ner-all-ONNX',
    optionalEmbedModel: 'MaunikG/SapBERT-from-PubMedBERT-fulltext-ONNX',
    optionalVectorsModel: 'catalog-vectors/v1',
    approxTotalBytesCore:
      MODEL_COMPONENTS['whisper-base.en'].variants['cpu-q8'].approxBytes + VAD_BYTES + BIO_NER_BYTES,
    approxTotalBytesWithEmbed:
      MODEL_COMPONENTS['whisper-base.en'].variants['cpu-q8'].approxBytes +
      VAD_BYTES +
      BIO_NER_BYTES +
      SAPBERT_BYTES +
      VECTORS_BYTES,
  }),

  auto: Object.freeze({
    id: 'auto',
    displayName: 'Auto (Hardware-Selected)',
    isAuto: true,
    sttModel: 'onnx-community/whisper-small',
    sttVariant: 'cpu-q8',
    vadModel: 'onnx-community/silero-vad',
    defaultNerModel: 'onnx-community/biomedical-ner-all-ONNX',
    optionalEmbedModel: 'MaunikG/SapBERT-from-PubMedBERT-fulltext-ONNX',
    optionalVectorsModel: 'catalog-vectors/v1',
    approxTotalBytesCore:
      MODEL_COMPONENTS['whisper-small'].variants['cpu-q8'].approxBytes + VAD_BYTES + BIO_NER_BYTES,
    approxTotalBytesWithEmbed:
      MODEL_COMPONENTS['whisper-small'].variants['cpu-q8'].approxBytes +
      VAD_BYTES +
      BIO_NER_BYTES +
      SAPBERT_BYTES +
      VECTORS_BYTES,
  }),
});

export function getModelSpec(id) {
  const key = String(id || '').trim();
  if (!key) return null;
  if (Object.prototype.hasOwnProperty.call(MODEL_COMPONENTS, key)) {
    return MODEL_COMPONENTS[key];
  }
  const aliasKey = LEGACY_MODEL_ALIASES[key];
  if (aliasKey && Object.prototype.hasOwnProperty.call(MODEL_COMPONENTS, aliasKey)) {
    return MODEL_COMPONENTS[aliasKey];
  }
  for (const spec of Object.values(MODEL_COMPONENTS)) {
    if (spec.id === key || spec.hfRepo === key) return spec;
  }
  return null;
}

export function getProfileSpec(profileId) {
  const key = String(profileId || '').trim();
  if (!key) return null;
  if (Object.prototype.hasOwnProperty.call(MODEL_PROFILES, key)) {
    return MODEL_PROFILES[key];
  }
  return null;
}

export function getFilesForVariant(modelId, variantKey = null) {
  const spec = getModelSpec(modelId);
  if (!spec) return null;
  const variantNames = Object.keys(spec.variants);
  if (variantNames.length === 0) return null;
  const resolvedKey = variantKey && Object.prototype.hasOwnProperty.call(spec.variants, variantKey)
    ? variantKey
    : !variantKey
      ? variantNames[0]
      : null;
  if (!resolvedKey) return null;
  const variant = spec.variants[resolvedKey];
  return {
    modelId: spec.id,
    logicalId: Object.keys(MODEL_COMPONENTS).find((k) => MODEL_COMPONENTS[k] === spec) || spec.id,
    variantKey: resolvedKey,
    variant,
    files: [...variant.files],
    approxBytes: variant.approxBytes,
  };
}

export function isQuantizedWebGpuOnlyDtype(dtype) {
  if (!dtype) return false;
  if (typeof dtype === 'string') {
    const norm = dtype.trim().toLowerCase();
    return norm === 'q4' || norm === 'q4f16';
  }
  if (typeof dtype === 'object') {
    return Object.values(dtype).some((val) => {
      const norm = String(val || '').trim().toLowerCase();
      return norm === 'q4' || norm === 'q4f16';
    });
  }
  return false;
}

export function assertCpuSafeDtype(device, dtype) {
  const normalizedDevice = String(device || '').trim().toLowerCase();
  if (normalizedDevice === 'wasm' && isQuantizedWebGpuOnlyDtype(dtype)) {
    throw new Error(
      `CPU WASM runtime strictly forbids q4/q4f16 quantized dtypes (received ${JSON.stringify(dtype)}); use q8 or fp32 instead.`
    );
  }
}

export function selectProfileForHardware(probe = {}, policy = {}) {
  const rawBudget = Number(policy?.maxClientModelBudgetMB ?? CLIENT_CACHE_DEFAULT_BUDGET_MB);
  const budgetMB = Number.isFinite(rawBudget)
    ? Math.min(CLIENT_CACHE_HARD_CEILING_MB, Math.max(256, Math.floor(rawBudget)))
    : CLIENT_CACHE_DEFAULT_BUDGET_MB;
  const budgetBytes = budgetMB * CLIENT_CACHE_BYTES_PER_MB;

  const webgpuAvailable = Boolean(probe?.webgpuAvailable);
  const shaderF16 = Boolean(probe?.shaderF16);
  const deviceMemoryGB =
    probe?.deviceMemoryGB === null || probe?.deviceMemoryGB === undefined
      ? null
      : Number(probe.deviceMemoryGB);
  const maxBufferSize =
    probe?.maxBufferSize === null || probe?.maxBufferSize === undefined
      ? null
      : Number(probe.maxBufferSize);
  const optimalWasmThreads = Number(
    probe?.optimalWasmThreads ??
      (probe?.crossOriginIsolated && probe?.sharedArrayBuffer
        ? Math.min(4, Math.max(1, Math.floor(Number(probe?.hardwareConcurrency || 1))))
        : 1)
  );

  const storageQuotaMB =
    probe?.storageQuotaMB === null || probe?.storageQuotaMB === undefined
      ? null
      : Number(probe.storageQuotaMB);
  const storageUsageMB =
    probe?.storageUsageMB === null || probe?.storageUsageMB === undefined
      ? 0
      : Number(probe.storageUsageMB);
  const freeStorageMB =
    storageQuotaMB !== null && Number.isFinite(storageQuotaMB)
      ? Math.max(0, storageQuotaMB - (Number.isFinite(storageUsageMB) ? storageUsageMB : 0))
      : probe?.freeStorageMB !== null &&
          probe?.freeStorageMB !== undefined &&
          Number.isFinite(Number(probe.freeStorageMB))
        ? Math.max(0, Number(probe.freeStorageMB))
        : null;

  const webgpuStorageOk = freeStorageMB === null || freeStorageMB >= 1536;
  const standardStorageOk = freeStorageMB === null || freeStorageMB >= 512;

  // Chromium caps navigator.deviceMemory at 8 GB per the W3C Device Memory privacy cap.
  const webgpuMemOk =
    (deviceMemoryGB === null || !Number.isFinite(deviceMemoryGB) || deviceMemoryGB >= 8) &&
    (maxBufferSize === null || !Number.isFinite(maxBufferSize) || maxBufferSize >= 512 * 1024 * 1024) &&
    webgpuStorageOk;

  let autoProfileId = 'lite';
  if (
    webgpuAvailable &&
    shaderF16 &&
    webgpuMemOk &&
    MODEL_PROFILES['pro-webgpu-fp16'].approxTotalBytesCore <= budgetBytes
  ) {
    autoProfileId = 'pro-webgpu-fp16';
  } else if (
    webgpuAvailable &&
    !shaderF16 &&
    webgpuMemOk &&
    MODEL_PROFILES['pro-webgpu-fp32'].approxTotalBytesCore <= budgetBytes
  ) {
    autoProfileId = 'pro-webgpu-fp32';
  } else if (
    optimalWasmThreads >= 4 &&
    standardStorageOk &&
    (deviceMemoryGB === null || !Number.isFinite(deviceMemoryGB) || deviceMemoryGB >= 8) &&
    MODEL_PROFILES['standard-cpu'].approxTotalBytesCore <= budgetBytes
  ) {
    autoProfileId = 'standard-cpu';
  }

  let selectedId = autoProfileId;
  const requestedProfile = String(policy?.modelProfile || '').trim();
  if (requestedProfile && requestedProfile !== 'auto') {
    const reqSpec = getProfileSpec(requestedProfile);
    if (reqSpec && !reqSpec.isAuto && reqSpec.approxTotalBytesCore <= budgetBytes) {
      const isWebGpuReq = requestedProfile.startsWith('pro-webgpu-');
      if (!isWebGpuReq || probe?.webgpuAvailable !== false) {
        selectedId = reqSpec.id;
      }
    }
  }

  const profile = MODEL_PROFILES[selectedId] || MODEL_PROFILES['standard-cpu'];
  let nerModel = profile.defaultNerModel;
  const requestedNer = String(policy?.nerModel || '').trim();
  if (requestedNer && requestedNer !== 'auto') {
    const nerSpec = getModelSpec(requestedNer);
    if (nerSpec && nerSpec.role === 'ner') {
      const nerBytes = getFilesForVariant(nerSpec.id)?.approxBytes || 0;
      const sttBytes = getFilesForVariant(profile.sttModel, profile.sttVariant)?.approxBytes || 0;
      if (sttBytes + VAD_BYTES + nerBytes <= budgetBytes) {
        nerModel = nerSpec.id;
      }
    }
  }

  const includeEmbed = Boolean(policy?.enableSemanticLinking);
  const sttBytes = getFilesForVariant(profile.sttModel, profile.sttVariant)?.approxBytes || 0;
  const nerBytes = getFilesForVariant(nerModel)?.approxBytes || BIO_NER_BYTES;
  const coreBytes = sttBytes + VAD_BYTES + nerBytes;
  const embedBytes = SAPBERT_BYTES + VECTORS_BYTES;
  const fitsEmbed = includeEmbed && coreBytes + embedBytes <= budgetBytes;

  return {
    profileId: profile.id,
    profile,
    sttModel: profile.sttModel,
    sttVariant: profile.sttVariant,
    vadModel: profile.vadModel,
    nerModel,
    embedModel: fitsEmbed ? profile.optionalEmbedModel : null,
    vectorsModel: fitsEmbed ? profile.optionalVectorsModel : null,
    includeEmbed: fitsEmbed,
    budgetMB,
    approxTotalBytes: fitsEmbed ? coreBytes + embedBytes : coreBytes,
  };
}
