# Offline Hospital LoRA Fine-Tuning & ONNX Merge Guide

OOSAI-Lite supports **offline specialty and Indian-accent adaptation** of Whisper models (`whisper-small` for CPU WASM and `whisper-large-v3-turbo` for WebGPU) with **zero extra client MB** and **zero extra runtime latency**.

Because LoRA adapters (`A * B`) are merged mathematically back into the base linear projection weights (`W' = W + (alpha / r) * B * A`) **before** ONNX export and quantization, the hospital browser extension downloads and runs the exact same ONNX graph size and architecture as the upstream model—no runtime adapter loading, no external network access, and strict adherence to the `<= 1,000 MB` (`1,024 MB` hard ceiling) client OPFS cache budget.

---

## 1. Architecture & Target Tier Selection

| Hospital Workstation Tier | Base Model | Merged ONNX Precision | Approx. STT Size | Client Budget Fit (with Silero VAD + NER) |
|---|---|---|---|---|
| **Standard / Accent CPU** (`standard-cpu`, `accent-cpu`) | `openai/whisper-small` | `q8` (`encoder_model_quantized.onnx` + `decoder_model_merged_quantized.onnx`) | ~238 MiB | ~306 MiB (`<= 1,000 MiB`) |
| **Pro WebGPU** (`pro-webgpu-fp16`) | `openai/whisper-large-v3-turbo` | `q4f16` encoder + `fp16` (or `q4f16`) merged decoder | ~540–684 MiB | ~608–752 MiB (`<= 1,000 MiB`) |

> **Critical CPU WASM Invariant:** Never deploy `q4` or `q4f16` ONNX models to CPU WASM (`standard-cpu` / `accent-cpu`). `onnxruntime-web` CPU WASM has no QNBit GEMM kernel and dequantizes `MatMulNBits` into large `float32` scratch buffers, exceeding client RAM limits. CPU WASM profiles must strictly use `q8`.

---

## 2. Offline Environment Setup (Air-Gapped Training Workstation)

Run training and ONNX export on an isolated hospital GPU workstation (never on the production CPU intranet server or clinician browsers):

```bash
python3 -m venv .venv-lora
source .venv-lora/bin/activate
pip install --upgrade pip
pip install \
  torch transformers datasets accelerate peft soundfile librosa \
  "optimum[onnxruntime]" onnxruntime onnx
```

Verify `optimum-cli` is available:

```bash
optimum-cli export onnx --help
```

---

## 3. Preparing De-Identified Specialty / Accent Audio

1. Collect **de-identified** clinician dictation recordings (16 kHz mono PCM WAV) paired with verified reference transcripts covering target hospital vocabulary:
   - **Indian OP prescriptions & brands:** `Dolo 650`, `Pan 40`, `Augmentin 625`, `Azithral 500`, `Telma 40`, `Glycomet 500`, `Atorva 20`, `Ecosprin 75`, `Montair LC`, `Shelcal 500`, `Becosules`.
   - **Specialty terminology:** e.g. Radiology (`pleural effusion`, `hydropneumothorax`, `subcarinal lymphadenopathy`, `PI-RADS 4`, `BI-RADS 3`, `L4-L5 disc desiccation`), Cardiology, Oncology, or Orthopedics.
2. Scrub all patient identifiers (names, MRNs, dates of birth, phone numbers) from both audio and transcripts **before** creating the training manifest (`train.jsonl` / `eval.jsonl`):
   ```json
   {"audio": "/data/deid/clip_001.wav", "text": "Tab Augmentin 625 mg BD for 5 days after food."}
   {"audio": "/data/deid/clip_002.wav", "text": "No evidence of pleural effusion or pneumothorax."}
   ```

---

## 4. LoRA Fine-Tuning & Weight Merging (`merge_and_unload`)

Fine-tune only attention projection layers (`q_proj`, `k_proj`, `v_proj`, `out_proj`) using `peft`, then merge the adapter permanently into the base PyTorch weights:

```python
# train_and_merge_whisper_lora.py
import torch
from datasets import load_dataset, Audio
from transformers import (
    WhisperForConditionalGeneration,
    WhisperProcessor,
    Seq2SeqTrainingArguments,
    Seq2SeqTrainer,
)
from peft import LoraConfig, get_peft_model

BASE_MODEL = "openai/whisper-small"  # or "openai/whisper-large-v3-turbo"
ADAPTER_OUT = "./artifacts/whisper-lora-adapter"
MERGED_OUT = "./artifacts/whisper-merged-pt"

processor = WhisperProcessor.from_pretrained(BASE_MODEL, language="English", task="transcribe")
model = WhisperForConditionalGeneration.from_pretrained(BASE_MODEL)
model.generation_config.language = "english"
model.generation_config.task = "transcribe"
model.generation_config.forced_decoder_ids = None

lora_config = LoraConfig(
    r=16,
    lora_alpha=32,
    target_modules=["q_proj", "k_proj", "v_proj", "out_proj"],
    lora_dropout=0.05,
    bias="none",
)
peft_model = get_peft_model(model, lora_config)
peft_model.print_trainable_parameters()

# Load 16 kHz mono de-identified dataset
ds = load_dataset("json", data_files={"train": "train.jsonl", "eval": "eval.jsonl"})
ds = ds.cast_column("audio", Audio(sampling_rate=16000))

def prepare_batch(batch):
    audio = batch["audio"]
    batch["input_features"] = processor.feature_extractor(
        audio["array"], sampling_rate=16000
    ).input_features[0]
    batch["labels"] = processor.tokenizer(batch["text"]).input_ids
    return batch

ds = ds.map(prepare_batch, remove_columns=ds["train"].column_names)

# ... configure DataCollatorSpeechSeq2SeqWithPadding and Seq2SeqTrainer ...
# trainer.train()

# Merge LoRA weights into base model -> ZERO adapter overhead at runtime
peft_model.save_pretrained(ADAPTER_OUT)
merged_model = peft_model.merge_and_unload()
merged_model.save_pretrained(MERGED_OUT)
processor.save_pretrained(MERGED_OUT)
```

> **Important:** Always preserve `<|startofprev|>` prompt-conditioning capability by keeping standard Whisper special tokens (`tokenizer.json`, `added_tokens.json`, `generation_config.json`) intact and avoiding training on empty/corrupted audio segments.

---

## 5. ONNX Export & Quantization (`optimum-cli export onnx`)

Export the merged PyTorch checkpoint using `optimum-cli export onnx` with `--task automatic-speech-recognition-with-past` so the generated `encoder_model.onnx` and `decoder_model_merged.onnx` match `@huggingface/transformers@3.8.1` and `onnxruntime-web`:

```bash
optimum-cli export onnx \
  --model ./artifacts/whisper-merged-pt \
  --task automatic-speech-recognition-with-past \
  --opset 17 \
  ./artifacts/whisper-merged-onnx-fp32
```

### 5.1 Option A — Quantize to `q8` for CPU WASM (`whisper-small`)

```bash
mkdir -p ./export/onnx-community/whisper-small/onnx

# Copy all tokenizer/config metadata files expected by Transformers.js & modelCacheManager.js
cp ./artifacts/whisper-merged-onnx-fp32/*.json \
   ./artifacts/whisper-merged-onnx-fp32/*.txt \
   ./export/onnx-community/whisper-small/

python3 - <<'PY'
from onnxruntime.quantization import quantize_dynamic, QuantType

src = "./artifacts/whisper-merged-onnx-fp32"
dst = "./export/onnx-community/whisper-small/onnx"

quantize_dynamic(
    f"{src}/encoder_model.onnx",
    f"{dst}/encoder_model_quantized.onnx",
    weight_type=QuantType.QInt8,
)
quantize_dynamic(
    f"{src}/decoder_model_merged.onnx",
    f"{dst}/decoder_model_merged_quantized.onnx",
    weight_type=QuantType.QInt8,
)
PY
```

### 5.2 Option B — Quantize to `q4f16` / `fp16` for WebGPU (`whisper-large-v3-turbo`)

For `pro-webgpu-fp16`, convert the merged `whisper-large-v3-turbo` ONNX graphs to `fp16` and MatMul-4bit (`q4f16`) for the encoder (and optionally `fp16` or `q4f16` for `decoder_model_merged`), keeping total files compatible with `shared/modelCatalog.js`:

- `onnx/encoder_model_q4f16.onnx`
- `onnx/decoder_model_merged_fp16.onnx` (locked `pro-webgpu-fp16` default, ~684 MiB combined) or `onnx/decoder_model_merged_q4f16.onnx` (`webgpu-fp16-compact`, ~540 MiB combined)

Never ship unquantized `encoder_model.onnx_data` (> 2.5 GB) to the hospital intranet mirror.

---

## 6. Required File Layout Checklist

Ensure the exported model directory contains the exact files expected by `backend/src/modelMirror.js`, `extension/src/common/modelCacheManager.js`, and `shared/modelCatalog.js`:

```text
<usb-staging>/
└── onnx-community/
    └── whisper-small/                 # (or whisper-large-v3-turbo/)
        ├── added_tokens.json
        ├── config.json
        ├── generation_config.json
        ├── merges.txt
        ├── normalizer.json
        ├── preprocessor_config.json
        ├── quantize_config.json       # if generated
        ├── special_tokens_map.json
        ├── tokenizer.json
        ├── tokenizer_config.json
        ├── vocab.json
        └── onnx/
            ├── encoder_model_quantized.onnx         # (or encoder_model_q4f16.onnx)
            └── decoder_model_merged_quantized.onnx  # (or decoder_model_merged_fp16.onnx)
```

---

## 7. Air-Gapped Deployment via `download-whisper-model.mjs --from-dir`

1. Copy the staging folder onto encrypted offline media (e.g., `/mnt/usb/oosai-models`) and attach it to the hospital intranet server.
2. Provision into `backend/data/models/` without any internet access:

   ```bash
   # CPU WASM specialty/accent model
   node scripts/download-whisper-model.mjs \
     --from-dir /mnt/usb/oosai-models \
     --profile accent

   # Or WebGPU Pro model
   node scripts/download-whisper-model.mjs \
     --from-dir /mnt/usb/oosai-models \
     --profile pro
   ```

   `download-whisper-model.mjs` streams files via `.tmp` staging, computes SHA-256 digests, and atomically updates `backend/data/models/manifest.json`.

3. Verify integrity and preflight readiness on the intranet server:

   ```bash
   node scripts/download-whisper-model.mjs --verify-only
   npm run preflight
   ```

4. Clinician browsers automatically verify the new SHA-256 hashes in `manifest.json`, resume-download only the updated files via HTTP `206` / `If-Range`, and evict stale unpinned cache entries within the `<= 1,000 MB` OPFS budget.

---

## 8. Acceptance Verification Before Hospital Rollout

Before promoting a merged LoRA checkpoint to production, verify all four gates on the held-out clinical evaluation set:

1. **Medical Term WER (`MedTermWER`):** Confirm improvement over baseline (`whisper-small` `12.9%`, `whisper-large-v3-turbo` `7.4%`) with zero regression on general English dictation.
2. **`<|startofprev|>` Prompt Conditioning:** Confirm prompted specialty drug/anatomy terms remain unbiased and do not trigger repetition loops (`compressionRatio <= 2.4`).
3. **Byte Budget:** Confirm total client cache (`STT + Silero VAD + NER + optional SapBERT`) remains strictly `<= 1,000 MiB` (`1,048,576,000` bytes).
4. **Zero-Audio Privacy:** Confirm `npm run lint` and `npm run test:unit` pass with `env.allowRemoteModels = false`.
