#!/usr/bin/env python3
"""
Export and quantize HuggingFace Whisper en-IN checkpoints to Transformers.js / ONNX Runtime Web format:
  - CPU WASM `q8`: `onnx/encoder_model_quantized.onnx` (QUInt8) + `onnx/decoder_model_merged_quantized.onnx` (QInt8)
  - WebGPU `q4f16` + `fp16`: `onnx/encoder_model_q4f16.onnx` + `onnx/decoder_model_merged_q4f16.onnx` + `onnx/decoder_model_merged_fp16.onnx`

Ensures:
  - Shared-weight deduplication when merging decoder + decoder_with_past (no 2x bloat)
  - FP16 conversion happens BEFORE merging `If` subgraphs so ORT never sees outer-scope subgraph outputs
  - Full Whisper tokenizer (`tokenizer.json`) and `generation_config.json` (`<|startofprev|>`, `lang_to_id`,
    `task_to_id`, `no_timestamps_token_id`) compatibility with `@huggingface/transformers@3.8.1`.
  - Validates every exported ONNX file by loading it with `onnxruntime.InferenceSession`.
"""

import argparse
import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

import onnx
import onnxruntime as ort
from onnxruntime.quantization import QuantType, quantize_dynamic
from onnxruntime.quantization.matmul_nbits_quantizer import MatMulNBitsQuantizer
from onnxconverter_common import float16 as occ_float16
from onnxruntime.transformers import float16 as ort_float16
from optimum.onnx import merge_decoders
from transformers import AutoTokenizer, WhisperFeatureExtractor


ROOT = Path(__file__).resolve().parent.parent
STOCK_SMALL_GEN_CFG = ROOT / "backend/data/models/onnx-community/whisper-small/generation_config.json"
STOCK_TURBO_GEN_CFG = ROOT / "backend/data/models/onnx-community/whisper-large-v3-turbo/generation_config.json"


def backfill_generation_config(out_dir: Path, vocab_size: int):
    gen_path = out_dir / "generation_config.json"
    stock_path = STOCK_TURBO_GEN_CFG if vocab_size >= 51866 else STOCK_SMALL_GEN_CFG
    gen = json.loads(gen_path.read_text(encoding="utf-8")) if gen_path.exists() else {}
    stock = json.loads(stock_path.read_text(encoding="utf-8")) if stock_path.exists() else {}

    for key in [
        "is_multilingual",
        "decoder_start_token_id",
        "bos_token_id",
        "eos_token_id",
        "pad_token_id",
        "no_timestamps_token_id",
        "prev_sot_token_id",
        "lang_to_id",
        "task_to_id",
        "begin_suppress_tokens",
        "suppress_tokens",
        "max_length",
    ]:
        if key not in gen or gen[key] is None:
            if key in stock:
                gen[key] = stock[key]

    gen["forced_decoder_ids"] = None
    gen_path.write_text(json.dumps(gen, indent=2) + "\n", encoding="utf-8")


def copy_or_build_metadata(repo_id: str, raw_export_dir: Path, out_dir: Path):
    out_dir.mkdir(parents=True, exist_ok=True)
    for fname in [
        "added_tokens.json",
        "config.json",
        "generation_config.json",
        "merges.txt",
        "normalizer.json",
        "preprocessor_config.json",
        "special_tokens_map.json",
        "tokenizer.json",
        "tokenizer_config.json",
        "vocab.json",
    ]:
        src = raw_export_dir / fname
        if src.exists():
            shutil.copy2(src, out_dir / fname)

    if not (out_dir / "tokenizer.json").exists():
        print(f"[meta] Generating fast tokenizer.json for {repo_id} ...", flush=True)
        tok = AutoTokenizer.from_pretrained(repo_id, use_fast=True)
        tok.save_pretrained(str(out_dir))

    if not (out_dir / "preprocessor_config.json").exists():
        fe = WhisperFeatureExtractor.from_pretrained(repo_id)
        fe.save_pretrained(str(out_dir))

    cfg = json.loads((out_dir / "config.json").read_text(encoding="utf-8"))
    vocab_size = int(cfg.get("vocab_size", 51865))
    backfill_generation_config(out_dir, vocab_size)

    if not (out_dir / "added_tokens.json").exists():
        (out_dir / "added_tokens.json").write_text("{}\n", encoding="utf-8")
    if not (out_dir / "normalizer.json").exists():
        stock_norm = ROOT / "backend/data/models/onnx-community/whisper-small/normalizer.json"
        if stock_norm.exists():
            shutil.copy2(stock_norm, out_dir / "normalizer.json")


def verify_onnx_loadable(path: Path):
    sess = ort.InferenceSession(str(path), providers=["CPUExecutionProvider"])
    ins = [i.name for i in sess.get_inputs()[:4]]
    outs = [o.name for o in sess.get_outputs()[:4]]
    print(f"[verify] OK {path.name} ({path.stat().st_size / 1048576:.1f} MB) in={ins} out={outs}", flush=True)


def export_raw_onnx(repo_id: str, raw_dir: Path, opset: int = 14):
    optimum_cli = Path(sys.executable).parent / "optimum-cli"
    cmd = [
        str(optimum_cli),
        "export",
        "onnx",
        "--model",
        repo_id,
        "--task",
        "automatic-speech-recognition-with-past",
        "--opset",
        str(opset),
        str(raw_dir),
    ]
    print("[export] Running:", " ".join(cmd), flush=True)
    subprocess.run(cmd, check=True)


def quantize_q8(raw_dir: Path, out_onnx_dir: Path):
    out_onnx_dir.mkdir(parents=True, exist_ok=True)
    enc_src = raw_dir / "encoder_model.onnx"
    dec_src = raw_dir / "decoder_model_merged.onnx"
    if not dec_src.exists():
        merge_decoders(
            raw_dir / "decoder_model.onnx",
            raw_dir / "decoder_with_past_model.onnx",
            save_path=dec_src,
            strict=False,
        )
    enc_dst = out_onnx_dir / "encoder_model_quantized.onnx"
    dec_dst = out_onnx_dir / "decoder_model_merged_quantized.onnx"

    print(f"[q8] Quantizing encoder -> {enc_dst} ...", flush=True)
    quantize_dynamic(
        model_input=str(enc_src),
        model_output=str(enc_dst),
        weight_type=QuantType.QUInt8,
        per_channel=False,
        reduce_range=False,
    )
    print(f"[q8] Quantizing decoder_model_merged -> {dec_dst} ...", flush=True)
    quantize_dynamic(
        model_input=str(dec_src),
        model_output=str(dec_dst),
        weight_type=QuantType.QInt8,
        per_channel=False,
        reduce_range=False,
    )
    verify_onnx_loadable(enc_dst)
    verify_onnx_loadable(dec_dst)


def wrap_outer_fp16_io_with_fp32_casts(model: onnx.ModelProto) -> onnx.ModelProto:
    """Wrap float16 graph inputs/outputs with outer float32 Cast nodes (matching onnx-community)."""
    from onnx import TensorProto, helper

    g = model.graph
    input_casts = []
    input_rename = {}
    for inp in g.input:
        if inp.type.tensor_type.elem_type == TensorProto.FLOAT16:
            orig_name = inp.name
            fp16_name = f"{orig_name}_fp16_in"
            inp.type.tensor_type.elem_type = TensorProto.FLOAT
            input_casts.append(
                helper.make_node("Cast", [orig_name], [fp16_name], name=f"cast_in_{orig_name}", to=TensorProto.FLOAT16)
            )
            input_rename[orig_name] = fp16_name

    # Rewrite references to renamed inputs inside outer nodes AND If subgraphs
    def rewrite_inputs(graph_proto):
        for node in graph_proto.node:
            for idx, name in enumerate(node.input):
                if name in input_rename:
                    node.input[idx] = input_rename[name]
            for attr in node.attribute:
                if attr.type == onnx.AttributeProto.GRAPH:
                    rewrite_inputs(attr.g)

    rewrite_inputs(g)

    output_casts = []
    output_rename = {}
    for out in g.output:
        if out.type.tensor_type.elem_type == TensorProto.FLOAT16:
            orig_name = out.name
            fp16_name = f"{orig_name}_fp16"
            out.type.tensor_type.elem_type = TensorProto.FLOAT
            output_rename[orig_name] = fp16_name
            output_casts.append(
                helper.make_node("Cast", [fp16_name], [orig_name], name=f"cast_out_{orig_name}", to=TensorProto.FLOAT)
            )

    for node in g.node:
        for idx, name in enumerate(node.output):
            if name in output_rename:
                node.output[idx] = output_rename[name]
        for idx, name in enumerate(node.input):
            if name in output_rename:
                node.input[idx] = output_rename[name]

    new_nodes = input_casts + list(g.node) + output_casts
    del g.node[:]
    g.node.extend(new_nodes)
    return model


def quantize_webgpu_q4f16(raw_dir: Path, out_onnx_dir: Path, work_dir: Path, save_fp16_decoder: bool = True):
    out_onnx_dir.mkdir(parents=True, exist_ok=True)

    # 1. Encoder -> FP16 -> Q4F16
    print("[q4f16] Converting encoder_model.onnx -> fp16 -> q4f16 ...", flush=True)
    enc_fp32 = onnx.load(str(raw_dir / "encoder_model.onnx"), load_external_data=True)
    enc_fp16 = ort_float16.convert_float_to_float16(enc_fp32, keep_io_types=True, disable_shape_infer=True)
    del enc_fp32
    enc_quant = MatMulNBitsQuantizer(
        model=enc_fp16, bits=4, block_size=32, is_symmetric=True, accuracy_level=4
    )
    enc_quant.process()
    enc_dst = out_onnx_dir / "encoder_model_q4f16.onnx"
    enc_quant.model.save_model_to_file(str(enc_dst), use_external_data_format=False)
    del enc_fp16, enc_quant
    verify_onnx_loadable(enc_dst)

    # 2. Merged decoder -> pure FP16 + outer FP32 IO casts (valid If subgraphs & deduplicated weights!)
    merged_fp32_path = raw_dir / "decoder_model_merged.onnx"
    if not merged_fp32_path.exists():
        merge_decoders(
            raw_dir / "decoder_model.onnx",
            raw_dir / "decoder_with_past_model.onnx",
            save_path=merged_fp32_path,
            strict=False,
        )
    print("[fp16] Converting decoder_model_merged.onnx -> fp16 + outer FP32 IO casts ...", flush=True)
    dec_fp32 = onnx.load(str(merged_fp32_path), load_external_data=True)
    dec_fp16 = ort_float16.convert_float_to_float16(
        dec_fp32,
        keep_io_types=False,
        disable_shape_infer=True,
    )
    del dec_fp32
    dec_fp16 = wrap_outer_fp16_io_with_fp32_casts(dec_fp16)

    merged_fp16_path = (
        (out_onnx_dir / "decoder_model_merged_fp16.onnx")
        if save_fp16_decoder
        else (work_dir / "decoder_model_merged_fp16.onnx")
    )
    onnx.save_model(dec_fp16, str(merged_fp16_path), save_as_external_data=False)
    verify_onnx_loadable(merged_fp16_path)

    # 3. Quantize merged FP16 decoder -> q4f16
    print("[q4f16] Quantizing merged FP16 decoder -> q4f16 ...", flush=True)
    dec_q4_dst = out_onnx_dir / "decoder_model_merged_q4f16.onnx"
    dec_quant = MatMulNBitsQuantizer(
        model=dec_fp16, bits=4, block_size=32, is_symmetric=True, accuracy_level=4
    )
    dec_quant.process()
    dec_quant.model.save_model_to_file(str(dec_q4_dst), use_external_data_format=False)
    del dec_fp16, dec_quant
    verify_onnx_loadable(dec_q4_dst)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--repo", required=True, help="HuggingFace model repo ID")
    parser.add_argument("--out", required=True, help="Output directory for ONNX model")
    parser.add_argument("--mode", choices=["q8", "q4f16", "both"], default="q8")
    parser.add_argument("--opset", type=int, default=14)
    args = parser.parse_args()

    out_dir = Path(args.out)
    out_onnx_dir = out_dir / "onnx"

    with tempfile.TemporaryDirectory(prefix="oosai-whisper-export-") as tmp:
        tmp_path = Path(tmp)
        raw_dir = tmp_path / "raw"
        work_dir = tmp_path / "work"
        work_dir.mkdir(parents=True, exist_ok=True)
        export_raw_onnx(args.repo, raw_dir, opset=args.opset)
        copy_or_build_metadata(args.repo, raw_dir, out_dir)
        if args.mode in ("q8", "both"):
            quantize_q8(raw_dir, out_onnx_dir)
        if args.mode in ("q4f16", "both"):
            quantize_webgpu_q4f16(raw_dir, out_onnx_dir, work_dir, save_fp16_decoder=True)

    qcfg = {
        "modes": ["q8"] if args.mode == "q8" else ["fp16", "q4f16"] if args.mode == "q4f16" else ["q8", "fp16", "q4f16"],
        "per_channel": False,
        "reduce_range": False,
        "block_size": 32,
        "is_symmetric": True,
    }
    (out_dir / "quantize_config.json").write_text(json.dumps(qcfg, indent=2) + "\n", encoding="utf-8")
    print(f"[SUCCESS] Exported {args.repo} ({args.mode}) -> {out_dir}", flush=True)


if __name__ == "__main__":
    main()
