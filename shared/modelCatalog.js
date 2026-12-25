/**
 * Unified Client-Side Clinical AI Model Registry & Hardware-Adaptive Budget Catalog (v2.0)
 * Pure ESM with zero external dependencies (shared by backend, workers, extension UI, CLI & tests).
 */

export const CLIENT_CACHE_DEFAULT_BUDGET_MB = 1000;
export const CLIENT_CACHE_CPU_CEILING_MB = 1024;
export const CLIENT_CACHE_HARD_CEILING_MB = 1536;
export const CLIENT_CACHE_BYTES_PER_MB = 1024 * 1024;
export const DEFAULT_MODEL_ID = 'Xenova/whisper-base.en';
export const DEFAULT_STREAMING_MODEL_ID = 'csukuangfj/sherpa-onnx-streaming-zipformer-en-2023-06-26';
export const PARAKEET_MODEL_ID = 'istupakov/parakeet-tdt-0.6b-v2-onnx';
export const MOONSHINE_STREAM_SMALL_ID = 'Workmind/moonshine-streaming-small-ONNX';
export const MOONSHINE_STREAM_MEDIUM_ID = 'Immortalizer/moonshine-streaming-medium-onnx';
export const QWEN_CLINICAL_LLM_ID = 'onnx-community/Qwen2.5-0.5B-Instruct';
export const GEMMA_CLINICAL_LLM_ID = 'onnx-community/gemma-3-1b-it-ONNX';

const F = Object.freeze;
const VAD_ID = 'onnx-community/silero-vad';
const BIO_NER_ID = 'onnx-community/biomedical-ner-all-ONNX';
const MED_NER_ID = 'onnx-community/Medical-NER-ONNX';
const SAPBERT_ID = 'MaunikG/SapBERT-from-PubMedBERT-fulltext-ONNX';
const VECTORS_ID = 'catalog-vectors/v1';
const Q8_ENC = 'onnx/encoder_model_quantized.onnx';
const Q8_DEC = 'onnx/decoder_model_merged_quantized.onnx';

const WHISPER_ROOT_FILES_10 = F([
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

const WHISPER_ROOT_FILES_11 = F([...WHISPER_ROOT_FILES_10, 'quantize_config.json']);

const MOONSHINE_ROOT_FILES = F([
  'config.json',
  'generation_config.json',
  'preprocessor_config.json',
  'special_tokens_map.json',
  'tokenizer.json',
  'tokenizer_config.json',
]);

const MEDICAL_NER_ROOT_FILES = F([
  'config.json',
  'quantize_config.json',
  'special_tokens_map.json',
  'tokenizer.json',
  'tokenizer_config.json',
]);

const BIOMEDICAL_NER_ROOT_FILES = F([...MEDICAL_NER_ROOT_FILES, 'vocab.txt']);

const PARAKEET_FILES = F([
  'config.json',
  'vocab.txt',
  'nemo128.onnx',
  'encoder-model.int8.onnx',
  'decoder_joint-model.int8.onnx',
]);

const QWEN_LLM_ROOT_FILES = F([
  'config.json',
  'generation_config.json',
  'tokenizer.json',
  'tokenizer_config.json',
  'vocab.json',
  'merges.txt',
]);

const GEMMA_LLM_ROOT_FILES = F([
  'config.json',
  'generation_config.json',
  'tokenizer.json',
  'tokenizer_config.json',
]);

const SAPBERT_ROOT_FILES = F([
  'config.json',
  'special_tokens_map.json',
  'tokenizer.json',
  'tokenizer_config.json',
  'vocab.txt',
]);

export const MODEL_COMPONENTS = F({
  'silero-vad': F({
    id: VAD_ID,
    hfRepo: VAD_ID,
    role: 'vad',
    license: 'MIT',
    variants: F({
      fp32: F({
        device: 'wasm',
        dtype: 'fp32',
        approxBytes: 2_244_156,
        files: F(['LICENSE', 'README.md', 'onnx/model.onnx']),
      }),
    }),
  }),

  'sherpa-zipformer-en': F({
    id: DEFAULT_STREAMING_MODEL_ID,
    hfRepo: DEFAULT_STREAMING_MODEL_ID,
    role: 'stt-stream',
    license: 'Apache-2.0',
    streaming: true,
    supportsHotwordBias: true,
    supportsPromptBias: false,
    multilingual: false,
    variants: F({
      'cpu-int8': F({
        device: 'wasm',
        dtype: 'q8',
        approxBytes: 73_440_167,
        files: F([
          'tokens.txt',
          'encoder-epoch-99-avg-1-chunk-16-left-128.int8.onnx',
          'decoder-epoch-99-avg-1-chunk-16-left-128.onnx',
          'joiner-epoch-99-avg-1-chunk-16-left-128.int8.onnx',
        ]),
      }),
    }),
  }),

  'whisper-large-v3-turbo': F({
    id: 'onnx-community/whisper-large-v3-turbo',
    hfRepo: 'onnx-community/whisper-large-v3-turbo',
    role: 'stt',
    license: 'MIT',
    supportsPromptBias: true,
    multilingual: true,
    maxTargetPositions: 448,
    variants: F({
      'webgpu-fp16': F({
        device: 'webgpu',
        dtype: F({ encoder_model: 'q4f16', decoder_model_merged: 'fp16' }),
        approxBytes: 718_590_658,
        files: F([
          ...WHISPER_ROOT_FILES_11,
          'onnx/encoder_model_q4f16.onnx',
          'onnx/decoder_model_merged_fp16.onnx',
        ]),
      }),
      'webgpu-fp16-compact': F({
        device: 'webgpu',
        dtype: F({ encoder_model: 'q4f16', decoder_model_merged: 'q4f16' }),
        approxBytes: 567_868_336,
        files: F([
          ...WHISPER_ROOT_FILES_11,
          'onnx/encoder_model_q4f16.onnx',
          'onnx/decoder_model_merged_q4f16.onnx',
        ]),
      }),
      'webgpu-fp32': F({
        device: 'webgpu',
        dtype: F({ encoder_model: 'q4', decoder_model_merged: 'q4' }),
        approxBytes: 763_479_238,
        files: F([
          ...WHISPER_ROOT_FILES_11,
          'onnx/encoder_model_q4.onnx',
          'onnx/decoder_model_merged_q4.onnx',
        ]),
      }),
    }),
  }),

  'distil-medium.en': F({
    id: 'distil-whisper/distil-medium.en',
    hfRepo: 'distil-whisper/distil-medium.en',
    role: 'stt',
    license: 'MIT',
    supportsPromptBias: false,
    multilingual: false,
    maxTargetPositions: 448,
    variants: F({
      'cpu-q8': F({
        device: 'wasm',
        dtype: 'q8',
        approxBytes: 406_664_133,
        files: F([...WHISPER_ROOT_FILES_10, Q8_ENC, Q8_DEC]),
      }),
    }),
  }),

  'whisper-small': F({
    id: 'onnx-community/whisper-small',
    hfRepo: 'onnx-community/whisper-small',
    role: 'stt',
    license: 'MIT',
    supportsPromptBias: true,
    multilingual: true,
    maxTargetPositions: 448,
    variants: F({
      'cpu-q8': F({
        device: 'wasm',
        dtype: 'q8',
        approxBytes: 253_476_656,
        files: F([...WHISPER_ROOT_FILES_11, Q8_ENC, Q8_DEC]),
      }),
    }),
  }),

  'distil-small.en': F({
    id: 'onnx-community/distil-small.en',
    hfRepo: 'onnx-community/distil-small.en',
    role: 'stt',
    license: 'MIT',
    supportsPromptBias: false,
    multilingual: false,
    maxTargetPositions: 448,
    variants: F({
      'cpu-q8': F({
        device: 'wasm',
        dtype: 'q8',
        approxBytes: 176_315_586,
        files: F([...WHISPER_ROOT_FILES_11, Q8_ENC, Q8_DEC]),
      }),
    }),
  }),

  'moonshine-base': F({
    id: 'onnx-community/moonshine-base-ONNX',
    hfRepo: 'onnx-community/moonshine-base-ONNX',
    role: 'stt',
    license: 'MIT',
    supportsPromptBias: false,
    multilingual: false,
    maxTargetPositions: 194,
    variants: F({
      'cpu-q8': F({
        device: 'wasm',
        dtype: 'q8',
        approxBytes: 66_910_622,
        files: F([...MOONSHINE_ROOT_FILES, Q8_ENC, Q8_DEC]),
      }),
    }),
  }),

  'whisper-base.en': F({
    id: DEFAULT_MODEL_ID,
    hfRepo: DEFAULT_MODEL_ID,
    role: 'stt',
    license: 'MIT',
    supportsPromptBias: true,
    multilingual: false,
    maxTargetPositions: 448,
    variants: F({
      'cpu-q8': F({
        device: 'wasm',
        dtype: 'q8',
        approxBytes: 80_553_222,
        files: F([...WHISPER_ROOT_FILES_10, Q8_ENC, Q8_DEC]),
      }),
    }),
  }),

  'whisper-tiny.en': F({
    id: 'Xenova/whisper-tiny.en',
    hfRepo: 'Xenova/whisper-tiny.en',
    role: 'stt',
    license: 'MIT',
    supportsPromptBias: true,
    multilingual: false,
    maxTargetPositions: 448,
    variants: F({
      'cpu-q8': F({
        device: 'wasm',
        dtype: 'q8',
        approxBytes: 44_497_724,
        files: F([...WHISPER_ROOT_FILES_10, Q8_ENC, Q8_DEC]),
      }),
    }),
  }),

  'medical-ner': F({
    id: MED_NER_ID,
    hfRepo: MED_NER_ID,
    role: 'ner',
    license: 'MIT',
    variants: F({
      'cpu-q8': F({
        device: 'wasm',
        dtype: 'q8',
        approxBytes: 231_464_997,
        files: F([...MEDICAL_NER_ROOT_FILES, 'onnx/model_quantized.onnx']),
      }),
    }),
  }),

  'biomedical-ner-all': F({
    id: BIO_NER_ID,
    hfRepo: BIO_NER_ID,
    role: 'ner',
    license: 'Apache-2.0',
    variants: F({
      'cpu-q8': F({
        device: 'wasm',
        dtype: 'q8',
        approxBytes: 67_953_375,
        files: F([...BIOMEDICAL_NER_ROOT_FILES, 'onnx/model_quantized.onnx']),
      }),
    }),
  }),

  sapbert: F({
    id: SAPBERT_ID,
    hfRepo: SAPBERT_ID,
    role: 'embed',
    license: 'Apache-2.0',
    variants: F({
      'cpu-q8': F({
        device: 'wasm',
        dtype: 'q8',
        approxBytes: 110_551_346,
        files: F([...SAPBERT_ROOT_FILES, 'onnx/model_quantized.onnx']),
      }),
    }),
  }),

  'catalog-vectors': F({
    id: VECTORS_ID,
    hfRepo: VECTORS_ID,
    role: 'vectors',
    license: 'Internal',
    variants: F({
      int8: F({
        device: 'wasm',
        dtype: 'int8',
        approxBytes: 15 * CLIENT_CACHE_BYTES_PER_MB,
        files: F(['index.json', 'vectors.bin']),
      }),
    }),
  }),

  'parakeet-tdt-0.6b-v2': F({
    id: PARAKEET_MODEL_ID,
    hfRepo: PARAKEET_MODEL_ID,
    role: 'stt',
    license: 'CC-BY-4.0',
    supportsPromptBias: false,
    supportsWordConfidence: true,
    nativePunctuation: true,
    multilingual: false,
    variants: F({
      'webgpu-int8': F({
        device: 'webgpu',
        dtype: 'q8',
        approxBytes: 646_251_576,
        files: PARAKEET_FILES,
      }),
      'cpu-int8': F({
        device: 'wasm',
        dtype: 'q8',
        approxBytes: 646_251_576,
        files: PARAKEET_FILES,
      }),
    }),
  }),

  'moonshine-streaming-small': F({
    id: MOONSHINE_STREAM_SMALL_ID,
    hfRepo: MOONSHINE_STREAM_SMALL_ID,
    role: 'stt-stream',
    license: 'MIT',
    streaming: true,
    supportsPromptBias: false,
    multilingual: false,
    maxTargetPositions: 194,
    variants: F({
      'cpu-q8': F({
        device: 'wasm',
        dtype: 'q8',
        approxBytes: 169_517_948,
        files: F([...MOONSHINE_ROOT_FILES, Q8_ENC, Q8_DEC]),
      }),
    }),
  }),

  'moonshine-streaming-medium': F({
    id: MOONSHINE_STREAM_MEDIUM_ID,
    hfRepo: MOONSHINE_STREAM_MEDIUM_ID,
    role: 'stt-stream',
    license: 'MIT',
    streaming: true,
    supportsPromptBias: false,
    multilingual: false,
    maxTargetPositions: 194,
    variants: F({
      'cpu-q8': F({
        device: 'wasm',
        dtype: 'q8',
        approxBytes: 365_000_000,
        files: F([...MOONSHINE_ROOT_FILES, Q8_ENC, Q8_DEC]),
      }),
    }),
  }),

  'qwen2.5-0.5b-instruct': F({
    id: QWEN_CLINICAL_LLM_ID,
    hfRepo: QWEN_CLINICAL_LLM_ID,
    role: 'llm',
    license: 'Apache-2.0',
    variants: F({
      'webgpu-q4f16': F({
        device: 'webgpu',
        dtype: 'q4f16',
        approxBytes: 395_000_000,
        files: F([...QWEN_LLM_ROOT_FILES, 'onnx/model_q4f16.onnx']),
      }),
    }),
  }),

  'gemma-3-1b-it': F({
    id: GEMMA_CLINICAL_LLM_ID,
    hfRepo: GEMMA_CLINICAL_LLM_ID,
    role: 'llm',
    license: 'Gemma',
    variants: F({
      'webgpu-q4f16': F({
        device: 'webgpu',
        dtype: 'q4f16',
        approxBytes: 680_000_000,
        files: F([...GEMMA_LLM_ROOT_FILES, 'onnx/model_q4f16.onnx']),
      }),
    }),
  }),
});

export const LEGACY_MODEL_ALIASES = F({
  [DEFAULT_MODEL_ID]: 'whisper-base.en',
  'Xenova/whisper-tiny.en': 'whisper-tiny.en',
  [VAD_ID]: 'silero-vad',
  [DEFAULT_STREAMING_MODEL_ID]: 'sherpa-zipformer-en',
  'sherpa-onnx-streaming-zipformer-en': 'sherpa-zipformer-en',
  'onnx-community/whisper-large-v3-turbo': 'whisper-large-v3-turbo',
  'distil-whisper/distil-medium.en': 'distil-medium.en',
  'onnx-community/whisper-small': 'whisper-small',
  'onnx-community/distil-small.en': 'distil-small.en',
  'onnx-community/moonshine-base-ONNX': 'moonshine-base',
  [MED_NER_ID]: 'medical-ner',
  [BIO_NER_ID]: 'biomedical-ner-all',
  [SAPBERT_ID]: 'sapbert',
  [VECTORS_ID]: 'catalog-vectors',
  'catalog-vectors': 'catalog-vectors',
  [PARAKEET_MODEL_ID]: 'parakeet-tdt-0.6b-v2',
  [MOONSHINE_STREAM_SMALL_ID]: 'moonshine-streaming-small',
  [MOONSHINE_STREAM_MEDIUM_ID]: 'moonshine-streaming-medium',
  [QWEN_CLINICAL_LLM_ID]: 'qwen2.5-0.5b-instruct',
  [GEMMA_CLINICAL_LLM_ID]: 'gemma-3-1b-it',
});

const VAD_BYTES = MODEL_COMPONENTS['silero-vad'].variants.fp32.approxBytes;
const STREAM_ZIPFORMER_BYTES = MODEL_COMPONENTS['sherpa-zipformer-en'].variants['cpu-int8'].approxBytes;
const BIO_NER_BYTES = MODEL_COMPONENTS['biomedical-ner-all'].variants['cpu-q8'].approxBytes;
const SAPBERT_BYTES = MODEL_COMPONENTS.sapbert.variants['cpu-q8'].approxBytes;
const VECTORS_BYTES = MODEL_COMPONENTS['catalog-vectors'].variants.int8.approxBytes;
const TURBO_FP16_BYTES = MODEL_COMPONENTS['whisper-large-v3-turbo'].variants['webgpu-fp16'].approxBytes;
const TURBO_FP16_COMPACT_BYTES =
  MODEL_COMPONENTS['whisper-large-v3-turbo'].variants['webgpu-fp16-compact'].approxBytes;
const TURBO_FP32_BYTES = MODEL_COMPONENTS['whisper-large-v3-turbo'].variants['webgpu-fp32'].approxBytes;
const SMALL_BYTES = MODEL_COMPONENTS['whisper-small'].variants['cpu-q8'].approxBytes;
const BASE_BYTES = MODEL_COMPONENTS['whisper-base.en'].variants['cpu-q8'].approxBytes;
const PARAKEET_BYTES = MODEL_COMPONENTS['parakeet-tdt-0.6b-v2'].variants['webgpu-int8'].approxBytes;
const MOONSHINE_STREAM_SMALL_BYTES =
  MODEL_COMPONENTS['moonshine-streaming-small'].variants['cpu-q8'].approxBytes;
const MOONSHINE_BASE_BYTES = MODEL_COMPONENTS['moonshine-base'].variants['cpu-q8'].approxBytes;
const QWEN_LLM_BYTES = MODEL_COMPONENTS['qwen2.5-0.5b-instruct'].variants['webgpu-q4f16'].approxBytes;

function mkProfile(id, displayName, sttModel, sttVariant, sttBytes, extra = {}) {
  const coreBase = extra.streamingOnly ? STREAM_ZIPFORMER_BYTES : sttBytes + (extra.streamBytes || 0);
  const coreTotal = coreBase + VAD_BYTES + BIO_NER_BYTES;
  const withEmbedTotal = coreTotal + SAPBERT_BYTES + VECTORS_BYTES;
  const llmBytes = Number(extra.llmBytes || 0);
  return F({
    id,
    displayName,
    sttModel,
    sttVariant,
    vadModel: VAD_ID,
    defaultNerModel: BIO_NER_ID,
    optionalEmbedModel: SAPBERT_ID,
    optionalVectorsModel: VECTORS_ID,
    ...extra.fields,
    approxTotalBytesCore: coreTotal,
    approxTotalBytesWithEmbed: withEmbedTotal,
    ...(llmBytes > 0
      ? {
          approxTotalBytesWithLlm: coreTotal + llmBytes,
          approxTotalBytesWithEmbedAndLlm: withEmbedTotal + llmBytes,
        }
      : {}),
  });
}

export const MODEL_PROFILES = F({
  'pro-webgpu-fp16': mkProfile(
    'pro-webgpu-fp16',
    'Pro WebGPU (FP16)',
    'onnx-community/whisper-large-v3-turbo',
    'webgpu-fp16',
    TURBO_FP16_BYTES
  ),
  'pro-webgpu-fp32': mkProfile(
    'pro-webgpu-fp32',
    'Pro WebGPU (FP32 / Q4)',
    'onnx-community/whisper-large-v3-turbo',
    'webgpu-fp32',
    TURBO_FP32_BYTES
  ),
  'standard-cpu': mkProfile(
    'standard-cpu',
    'Standard CPU (4-Thread WASM)',
    'onnx-community/whisper-small',
    'cpu-q8',
    SMALL_BYTES,
    { fields: { optionalHighRamNerModel: MED_NER_ID } }
  ),
  'accent-cpu': mkProfile(
    'accent-cpu',
    'Accent-Resilient CPU (Whisper Small)',
    'onnx-community/whisper-small',
    'cpu-q8',
    SMALL_BYTES
  ),
  lite: mkProfile('lite', 'Lite CPU (Whisper Base EN)', DEFAULT_MODEL_ID, 'cpu-q8', BASE_BYTES),
  'streaming-hybrid': mkProfile(
    'streaming-hybrid',
    'Instant Streaming + Whisper Polish (Recommended)',
    DEFAULT_MODEL_ID,
    'cpu-q8',
    BASE_BYTES,
    {
      streamBytes: STREAM_ZIPFORMER_BYTES,
      fields: {
        streamModel: DEFAULT_STREAMING_MODEL_ID,
        streamVariant: 'cpu-int8',
        polishOnPauseDefault: true,
      },
    }
  ),
  'streaming-cpu': mkProfile(
    'streaming-cpu',
    'Instant Streaming Only (Zero-Delay ~70 MB)',
    'Xenova/whisper-tiny.en',
    'cpu-q8',
    0,
    {
      streamingOnly: true,
      fields: {
        streamModel: DEFAULT_STREAMING_MODEL_ID,
        streamVariant: 'cpu-int8',
        streamingOnly: true,
        polishOnPauseDefault: false,
      },
    }
  ),
  auto: mkProfile(
    'auto',
    'Auto (Hardware-Selected)',
    'onnx-community/whisper-small',
    'cpu-q8',
    SMALL_BYTES,
    { fields: { isAuto: true } }
  ),
  'v2-en-in-webgpu': mkProfile(
    'v2-en-in-webgpu',
    'en-IN Clinical Max WebGPU (Whisper Large-v3-Turbo + Moonshine Base)',
    'onnx-community/whisper-large-v3-turbo',
    'webgpu-fp16-compact',
    TURBO_FP16_COMPACT_BYTES,
    {
      streamBytes: MOONSHINE_BASE_BYTES,
      llmBytes: QWEN_LLM_BYTES,
      fields: {
        isV2: true,
        streamModel: 'onnx-community/moonshine-base-ONNX',
        streamVariant: 'cpu-q8',
        optionalLlmModel: QWEN_CLINICAL_LLM_ID,
        optionalLlmVariant: 'webgpu-q4f16',
        polishOnPauseDefault: true,
      },
    }
  ),
  'v2-en-in-cpu': mkProfile(
    'v2-en-in-cpu',
    'en-IN Real-Time CPU (Parakeet-TDT-0.6B + Moonshine Base)',
    PARAKEET_MODEL_ID,
    'cpu-int8',
    PARAKEET_BYTES,
    {
      streamBytes: MOONSHINE_BASE_BYTES,
      fields: {
        isV2: true,
        streamModel: 'onnx-community/moonshine-base-ONNX',
        streamVariant: 'cpu-q8',
        polishOnPauseDefault: true,
      },
    }
  ),
  'v2-pro-webgpu': mkProfile(
    'v2-pro-webgpu',
    'v2 Pro WebGPU (Parakeet-TDT-0.6B + Moonshine Stream)',
    PARAKEET_MODEL_ID,
    'webgpu-int8',
    PARAKEET_BYTES,
    {
      streamBytes: MOONSHINE_STREAM_SMALL_BYTES,
      llmBytes: QWEN_LLM_BYTES,
      fields: {
        isV2: true,
        streamModel: MOONSHINE_STREAM_SMALL_ID,
        streamVariant: 'cpu-q8',
        optionalLlmModel: QWEN_CLINICAL_LLM_ID,
        optionalLlmVariant: 'webgpu-q4f16',
        polishOnPauseDefault: true,
      },
    }
  ),
  'v2-accent-webgpu': mkProfile(
    'v2-accent-webgpu',
    'v2 Accent WebGPU (Whisper Large-v3-Turbo + Moonshine Stream)',
    'onnx-community/whisper-large-v3-turbo',
    'webgpu-fp16-compact',
    TURBO_FP16_COMPACT_BYTES,
    {
      streamBytes: MOONSHINE_STREAM_SMALL_BYTES,
      llmBytes: QWEN_LLM_BYTES,
      fields: {
        isV2: true,
        streamModel: MOONSHINE_STREAM_SMALL_ID,
        streamVariant: 'cpu-q8',
        optionalLlmModel: QWEN_CLINICAL_LLM_ID,
        optionalLlmVariant: 'webgpu-q4f16',
        polishOnPauseDefault: true,
      },
    }
  ),
  'v2-standard-cpu': mkProfile(
    'v2-standard-cpu',
    'v2 Standard CPU (Whisper Small + Moonshine Stream)',
    'onnx-community/whisper-small',
    'cpu-q8',
    SMALL_BYTES,
    {
      streamBytes: MOONSHINE_STREAM_SMALL_BYTES,
      fields: {
        isV2: true,
        streamModel: MOONSHINE_STREAM_SMALL_ID,
        streamVariant: 'cpu-q8',
        polishOnPauseDefault: true,
      },
    }
  ),
  'v2-lite-cpu': mkProfile(
    'v2-lite-cpu',
    'v2 Lite CPU (Whisper Small + Moonshine Base, RAM-Safe)',
    'onnx-community/whisper-small',
    'cpu-q8',
    SMALL_BYTES,
    {
      streamBytes: MOONSHINE_BASE_BYTES,
      fields: {
        isV2: true,
        streamModel: 'onnx-community/moonshine-base-ONNX',
        streamVariant: 'cpu-q8',
        polishOnPauseDefault: true,
        ramSafeSingleModel: true,
      },
    }
  ),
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

  // Hardware-adaptive budget ceiling: WebGPU workstations (>= 8 GB W3C cap / >= 16 GB RAM)
  // allow up to 1536 MB, while CPU-only PCs strictly enforce the <= 1024 MB cap.
  const webgpuEligibleForHighCeiling =
    webgpuAvailable &&
    (deviceMemoryGB === null || !Number.isFinite(deviceMemoryGB) || deviceMemoryGB >= 8);
  const effectiveCeilingMB = webgpuEligibleForHighCeiling
    ? CLIENT_CACHE_HARD_CEILING_MB
    : CLIENT_CACHE_CPU_CEILING_MB;

  const defaultBudgetForPolicy =
    policy?.maxClientModelBudgetMB === undefined &&
    policy?.clinicalLlmEnabled &&
    webgpuEligibleForHighCeiling
      ? CLIENT_CACHE_HARD_CEILING_MB
      : CLIENT_CACHE_DEFAULT_BUDGET_MB;

  const rawBudget = Number(policy?.maxClientModelBudgetMB ?? defaultBudgetForPolicy);
  const budgetMB = Number.isFinite(rawBudget)
    ? Math.min(effectiveCeilingMB, Math.max(256, Math.floor(rawBudget)))
    : Math.min(effectiveCeilingMB, CLIENT_CACHE_DEFAULT_BUDGET_MB);
  const budgetBytes = budgetMB * CLIENT_CACHE_BYTES_PER_MB;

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
    if (reqSpec && !reqSpec.isAuto) {
      const isWebGpuReq =
        requestedProfile.startsWith('pro-webgpu-') || requestedProfile.endsWith('-webgpu');
      if (reqSpec.approxTotalBytesCore <= budgetBytes && (!isWebGpuReq || probe?.webgpuAvailable !== false)) {
        selectedId = reqSpec.id;
      } else if (reqSpec.isV2 && isWebGpuReq && probe?.webgpuAvailable === false) {
        if (requestedProfile === 'v2-en-in-webgpu' && MODEL_PROFILES['v2-en-in-cpu'].approxTotalBytesCore <= budgetBytes) {
          selectedId = 'v2-en-in-cpu';
        } else if (MODEL_PROFILES['v2-standard-cpu'].approxTotalBytesCore <= budgetBytes) {
          selectedId = 'v2-standard-cpu';
        } else if (MODEL_PROFILES['v2-lite-cpu'].approxTotalBytesCore <= budgetBytes) {
          selectedId = 'v2-lite-cpu';
        }
      }
    }
  }

  const profile = MODEL_PROFILES[selectedId] || MODEL_PROFILES['standard-cpu'];
  const profileStreamModel = profile.streamModel || DEFAULT_STREAMING_MODEL_ID;
  const profileStreamVariant = profile.streamVariant || 'cpu-int8';
  const profileStreamBytes =
    getFilesForVariant(profileStreamModel, profileStreamVariant)?.approxBytes ||
    STREAM_ZIPFORMER_BYTES;

  let nerModel = profile.defaultNerModel;
  const requestedNer = String(policy?.nerModel || '').trim();
  if (requestedNer && requestedNer !== 'auto') {
    const nerSpec = getModelSpec(requestedNer);
    if (nerSpec && nerSpec.role === 'ner') {
      const nerBytes = getFilesForVariant(nerSpec.id)?.approxBytes || 0;
      const baseSttBytes = profile.streamingOnly
        ? profileStreamBytes
        : (getFilesForVariant(profile.sttModel, profile.sttVariant)?.approxBytes || 0) +
          (profile.streamModel ? profileStreamBytes : 0);
      if (baseSttBytes + VAD_BYTES + nerBytes <= budgetBytes) {
        nerModel = nerSpec.id;
      }
    }
  }

  const includeEmbed = Boolean(policy?.enableSemanticLinking);
  const sttBytes = profile.streamingOnly
    ? 0
    : getFilesForVariant(profile.sttModel, profile.sttVariant)?.approxBytes || 0;
  const nerBytes = getFilesForVariant(nerModel)?.approxBytes || BIO_NER_BYTES;
  const wantLiveStreaming =
    profile.id === 'streaming-cpu' || profile.id === 'streaming-hybrid' || Boolean(profile.streamModel)
      ? policy?.enableLiveStreaming !== false
      : policy?.enableLiveStreaming !== false;
  const forceLiveStreaming = profile.id === 'streaming-cpu' || profile.id === 'streaming-hybrid';
  const effectiveWantLiveStreaming = forceLiveStreaming ? true : wantLiveStreaming;
  const coreBaseBytes = sttBytes + VAD_BYTES + nerBytes;
  const fitsStream =
    effectiveWantLiveStreaming &&
    (profile.streamingOnly
      ? profileStreamBytes + VAD_BYTES + nerBytes <= budgetBytes
      : coreBaseBytes + profileStreamBytes <= budgetBytes);
  const streamBytes = fitsStream ? profileStreamBytes : 0;
  const coreBytes = coreBaseBytes + streamBytes;
  const embedBytes = SAPBERT_BYTES + VECTORS_BYTES;
  const fitsEmbed = includeEmbed && coreBytes + embedBytes <= budgetBytes;

  const requestedLlm = Boolean(policy?.clinicalLlmEnabled);
  const llmCandidateModel =
    (typeof policy?.clinicalLlmModelId === 'string' && getModelSpec(policy.clinicalLlmModelId)?.role === 'llm'
      ? getModelSpec(policy.clinicalLlmModelId).id
      : null) || profile.optionalLlmModel || null;
  const llmCandidateVariant =
    (llmCandidateModel ? getFilesForVariant(llmCandidateModel, profile.optionalLlmVariant || null)?.variantKey : null) ||
    profile.optionalLlmVariant ||
    null;
  const llmCandidateBytes = llmCandidateModel
    ? getFilesForVariant(llmCandidateModel, llmCandidateVariant)?.approxBytes || 0
    : 0;
  const basePlusEmbedBytes = fitsEmbed ? coreBytes + embedBytes : coreBytes;
  const fitsLlm =
    requestedLlm &&
    webgpuAvailable &&
    Boolean(llmCandidateModel) &&
    llmCandidateBytes > 0 &&
    basePlusEmbedBytes + llmCandidateBytes <= budgetBytes;

  const enableWhisperPolishOnPause =
    profile.streamingOnly
      ? false
      : policy?.enableWhisperPolishOnPause !== undefined
        ? Boolean(policy.enableWhisperPolishOnPause)
        : true;

  return {
    profileId: profile.id,
    profile,
    sttModel: profile.sttModel,
    sttVariant: profile.sttVariant,
    streamModel: fitsStream ? profileStreamModel : null,
    streamVariant: fitsStream ? profileStreamVariant : null,
    enableLiveStreaming: fitsStream,
    enableWhisperPolishOnPause: fitsStream ? enableWhisperPolishOnPause : false,
    streamingOnly: Boolean(profile.streamingOnly),
    vadModel: profile.vadModel,
    nerModel,
    embedModel: fitsEmbed ? profile.optionalEmbedModel : null,
    vectorsModel: fitsEmbed ? profile.optionalVectorsModel : null,
    includeEmbed: fitsEmbed,
    llmModel: fitsLlm ? llmCandidateModel : null,
    llmVariant: fitsLlm ? llmCandidateVariant : null,
    includeLlm: fitsLlm,
    effectiveCeilingMB,
    budgetMB,
    approxTotalBytes: basePlusEmbedBytes + (fitsLlm ? llmCandidateBytes : 0),
  };
}
