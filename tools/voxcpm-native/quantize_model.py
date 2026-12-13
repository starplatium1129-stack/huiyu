#!/usr/bin/env python3
"""
Offline weight quantizer for native VoxCPM2 C++ CUDA engine.

Preserves original BF16 `model.safetensors` untouched as the reference baseline,
and writes a verifiable quantized artifact `model.q4.safetensors` plus
`model.q4.safetensors.manifest.json` (with source & output SHA-256).

Default profile (`q4_int8`):
  - `base_lm.layers.*` (28L) and `residual_lm.layers.*` (8L) 2D linear weights:
      Asymmetric 4-bit group quantization (`Q4_A32`, group_size=32):
        - `<key>.q4`: U8 [N, K/2] (low nibble = even col, high nibble = odd col, values 0..15)
        - `<key>.meta`: BF16 [N, K/32, 2] storing (scale, zero_min) per group
      Memory: 0.625 bytes/param (3.2x smaller than BF16, ~0.078 rel-L2 error).
  - `feat_encoder.encoder.layers.*` (12L) and `feat_decoder.estimator.decoder.layers.*` (12L)
    2D linear weights:
      Per-row symmetric INT8 (`I8_ROW`):
        - `<key>.i8`: I8 [N, K]
        - `<key>.scale`: F32 [N]
      Memory: ~1.00 bytes/param (2.0x smaller than BF16, <0.01 rel-L2 error for DiT/LocEnc).
  - `base_lm.embed_tokens.weight`:
      Kept as BF16 in the file, looked up on host CPU during prefill (0 MiB GPU VRAM).
  - All norms, biases, and small bottleneck projections (FSQ, stop_head, lm/res/enc/dit proj):
      Kept in exact BF16 (~41 MiB total) to preserve fidelity.

Total steady-state GPU VRAM with AudioVAE + KV cache + LoRA + CUDA Graphs: ~2.1-2.3 GiB (< 2.5 GiB).
"""

import argparse
import hashlib
import json
import os
import sys
import time
from pathlib import Path

import torch
from safetensors.torch import load_file, save_file


FORMAT_VERSION = "voxcpm2-quant-v1"
Q4_GROUP_SIZE = 32


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        while True:
            chunk = f.read(8 * 1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def quantize_q4_a32(weight_bf16: torch.Tensor):
    """Asymmetric 4-bit group-32 quantization.

    Returns:
      packed: uint8 [N, K/2] where byte = (q_odd << 4) | q_even
      meta:   bfloat16 [N, K/32, 2] where [..., 0] = scale, [..., 1] = min_val
      rel_l2: float relative L2 reconstruction error
    """
    f = weight_bf16.float()
    N, K = f.shape
    if K % Q4_GROUP_SIZE != 0:
        raise ValueError(f"K={K} not divisible by {Q4_GROUP_SIZE}")
    G = K // Q4_GROUP_SIZE
    g = f.view(N, G, Q4_GROUP_SIZE)

    mn = g.amin(dim=-1, keepdim=True).to(torch.bfloat16)
    mn_f = mn.float()
    mx_f = g.amax(dim=-1, keepdim=True)
    scale = ((mx_f - mn_f) / 15.0).clamp(min=1e-8).to(torch.bfloat16)
    scale_f = scale.float()

    q = torch.clamp(torch.round((g - mn_f) / scale_f), 0, 15).to(torch.uint8)
    # Reconstruct for accuracy measurement
    dq = (q.float() * scale_f + mn_f).view(N, K)
    rel_l2 = float((f - dq).norm().item() / max(f.norm().item(), 1e-12))

    # Pack pairs along K: even -> low nibble, odd -> high nibble
    q2 = q.view(N, K // 2, 2)
    packed = (q2[:, :, 0] | (q2[:, :, 1] << 4)).contiguous()
    meta = torch.cat([scale, mn], dim=-1).contiguous()  # [N, G, 2] BF16
    return packed, meta, rel_l2


def quantize_i8_row(weight_bf16: torch.Tensor):
    """Per-row symmetric INT8 quantization.

    Returns:
      q:     int8 [N, K]
      scale: float32 [N]
      rel_l2: float relative L2 reconstruction error
    """
    f = weight_bf16.float()
    N, K = f.shape
    amax = f.abs().amax(dim=-1)
    scale = (amax / 127.0).clamp(min=1e-8).to(torch.float32)
    q = torch.clamp(torch.round(f / scale.unsqueeze(-1)), -127, 127).to(torch.int8).contiguous()
    dq = q.float() * scale.unsqueeze(-1)
    rel_l2 = float((f - dq).norm().item() / max(f.norm().item(), 1e-12))
    return q, scale.contiguous(), rel_l2


def classify_tensor(key: str, tensor: torch.Tensor, mode: str) -> str:
    if tensor.ndim != 2 or not key.endswith(".weight"):
        return "bf16"
    N, K = tensor.shape
    if mode == "q4_int8":
        if (key.startswith("base_lm.layers.") or key.startswith("residual_lm.layers.")) and K % Q4_GROUP_SIZE == 0:
            return "q4_a32"
        if (
            key.startswith("feat_encoder.encoder.layers.")
            or key.startswith("feat_decoder.estimator.decoder.layers.")
        ) and K % 16 == 0:
            return "i8_row"
        return "bf16"
    elif mode == "q4_all":
        if (
            key.startswith("base_lm.layers.")
            or key.startswith("residual_lm.layers.")
            or key.startswith("feat_encoder.encoder.layers.")
            or key.startswith("feat_decoder.estimator.decoder.layers.")
        ) and K % Q4_GROUP_SIZE == 0:
            return "q4_a32"
        return "bf16"
    elif mode == "int8_all":
        if (
            key.startswith("base_lm.layers.")
            or key.startswith("residual_lm.layers.")
            or key.startswith("feat_encoder.encoder.layers.")
            or key.startswith("feat_decoder.estimator.decoder.layers.")
        ) and K % 16 == 0:
            return "i8_row"
        return "bf16"
    else:
        raise ValueError(f"Unsupported mode: {mode}")


def main():
    parser = argparse.ArgumentParser(description="Offline quantizer for VoxCPM2 native engine")
    parser.add_argument("--model-dir", required=True, help="Directory containing model.safetensors")
    parser.add_argument(
        "--mode",
        default="q4_int8",
        choices=["q4_int8", "q4_all", "int8_all"],
        help="Quantization profile (default: q4_int8)",
    )
    parser.add_argument(
        "--output",
        default="",
        help="Output safetensors path (default: <model-dir>/model.q4.safetensors)",
    )
    parser.add_argument("--force", action="store_true", help="Overwrite existing output")
    args = parser.parse_args()

    model_dir = Path(args.model_dir).resolve()
    src_path = model_dir / "model.safetensors"
    if not src_path.is_file():
        print(f"ERROR: missing source file: {src_path}", file=sys.stderr)
        sys.exit(1)

    out_path = Path(args.output).resolve() if args.output else (model_dir / "model.q4.safetensors")
    manifest_path = Path(str(out_path) + ".manifest.json")

    if out_path.exists() and not args.force:
        print(f"Output already exists (pass --force to overwrite): {out_path}", file=sys.stderr)
        sys.exit(1)

    t0 = time.perf_counter()
    print(f"[quantize] Hashing source: {src_path}")
    src_sha256 = sha256_file(src_path)
    src_bytes = src_path.stat().st_size

    print(f"[quantize] Loading {src_path} ({src_bytes / 1048576:.1f} MiB)...")
    sd = load_file(str(src_path), device="cpu")

    out_tensors = {}
    stats = {
        "q4_a32": {"count": 0, "src_bytes": 0, "dst_bytes": 0, "max_rel_l2": 0.0, "sum_rel_l2": 0.0},
        "i8_row": {"count": 0, "src_bytes": 0, "dst_bytes": 0, "max_rel_l2": 0.0, "sum_rel_l2": 0.0},
        "bf16": {"count": 0, "src_bytes": 0, "dst_bytes": 0},
    }

    for key in sorted(sd.keys()):
        tensor = sd[key]
        kind = classify_tensor(key, tensor, args.mode)
        t_bytes = tensor.numel() * tensor.element_size()
        if kind == "q4_a32":
            packed, meta, rel = quantize_q4_a32(tensor)
            out_tensors[key + ".q4"] = packed
            out_tensors[key + ".meta"] = meta
            d_bytes = packed.numel() * packed.element_size() + meta.numel() * meta.element_size()
            s = stats["q4_a32"]
            s["count"] += 1
            s["src_bytes"] += t_bytes
            s["dst_bytes"] += d_bytes
            s["max_rel_l2"] = max(s["max_rel_l2"], rel)
            s["sum_rel_l2"] += rel
        elif kind == "i8_row":
            q, scale, rel = quantize_i8_row(tensor)
            out_tensors[key + ".i8"] = q
            out_tensors[key + ".scale"] = scale
            d_bytes = q.numel() * q.element_size() + scale.numel() * scale.element_size()
            s = stats["i8_row"]
            s["count"] += 1
            s["src_bytes"] += t_bytes
            s["dst_bytes"] += d_bytes
            s["max_rel_l2"] = max(s["max_rel_l2"], rel)
            s["sum_rel_l2"] += rel
        else:
            out_tensors[key] = tensor.contiguous()
            s = stats["bf16"]
            s["count"] += 1
            s["src_bytes"] += t_bytes
            s["dst_bytes"] += t_bytes

    metadata = {
        "format": FORMAT_VERSION,
        "mode": args.mode,
        "q4_group_size": str(Q4_GROUP_SIZE),
        "source_file": src_path.name,
        "source_sha256": src_sha256,
    }

    tmp_path = Path(str(out_path) + ".tmp")
    print(f"[quantize] Writing {len(out_tensors)} tensors to {out_path}...")
    save_file(out_tensors, str(tmp_path), metadata=metadata)
    os.replace(tmp_path, out_path)

    out_bytes = out_path.stat().st_size
    out_sha256 = sha256_file(out_path)

    q4_avg = stats["q4_a32"]["sum_rel_l2"] / max(stats["q4_a32"]["count"], 1)
    i8_avg = stats["i8_row"]["sum_rel_l2"] / max(stats["i8_row"]["count"], 1)

    manifest = {
        "format": FORMAT_VERSION,
        "mode": args.mode,
        "q4_group_size": Q4_GROUP_SIZE,
        "source_file": src_path.name,
        "source_bytes": src_bytes,
        "source_sha256": src_sha256,
        "output_file": out_path.name,
        "output_bytes": out_bytes,
        "output_sha256": out_sha256,
        "tensor_count": len(out_tensors),
        "summary": {
            "q4_a32_tensors": stats["q4_a32"]["count"],
            "q4_a32_mib": round(stats["q4_a32"]["dst_bytes"] / 1048576.0, 2),
            "q4_a32_avg_rel_l2": round(q4_avg, 5),
            "q4_a32_max_rel_l2": round(stats["q4_a32"]["max_rel_l2"], 5),
            "i8_row_tensors": stats["i8_row"]["count"],
            "i8_row_mib": round(stats["i8_row"]["dst_bytes"] / 1048576.0, 2),
            "i8_row_avg_rel_l2": round(i8_avg, 5),
            "i8_row_max_rel_l2": round(stats["i8_row"]["max_rel_l2"], 5),
            "bf16_tensors": stats["bf16"]["count"],
            "bf16_mib": round(stats["bf16"]["dst_bytes"] / 1048576.0, 2),
        },
    }

    tmp_manifest = Path(str(manifest_path) + ".tmp")
    tmp_manifest.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp_manifest, manifest_path)

    elapsed = time.perf_counter() - t0
    print(f"[quantize] Done in {elapsed:.2f}s:")
    print(f"  Source BF16 : {src_bytes / 1048576:.1f} MiB (sha256={src_sha256[:16]}...)")
    print(f"  Quantized   : {out_bytes / 1048576:.1f} MiB (sha256={out_sha256[:16]}...)")
    print(f"  Q4_A32      : {stats['q4_a32']['count']} mats -> {stats['q4_a32']['dst_bytes']/1048576:.1f} MiB "
          f"(avg relL2={q4_avg:.4f}, max={stats['q4_a32']['max_rel_l2']:.4f})")
    print(f"  I8_ROW      : {stats['i8_row']['count']} mats -> {stats['i8_row']['dst_bytes']/1048576:.1f} MiB "
          f"(avg relL2={i8_avg:.4f}, max={stats['i8_row']['max_rel_l2']:.4f})")
    print(f"  BF16 kept   : {stats['bf16']['count']} tensors -> {stats['bf16']['dst_bytes']/1048576:.1f} MiB "
          f"(includes 286.9 MiB host-only embed_tokens)")
    print(f"  Manifest    : {manifest_path}")


if __name__ == "__main__":
    main()
