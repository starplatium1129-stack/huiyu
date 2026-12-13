#!/usr/bin/env python3
"""Offline converter: VoxCPM2 audiovae.pth -> verifiable audiovae.safetensors + manifest.

Preserves exact state_dict keys so both the native C++ CUDA engine and upstream
VoxCPM2Model.from_local() can load the resulting safetensors file directly.
"""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import sys
import tempfile

import torch
from safetensors import safe_open
from safetensors.torch import save_file


FORMAT_VERSION = "voxcpm2-audiovae-v1"


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        while True:
            chunk = f.read(16 * 1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def load_pth_state_dict(path: Path) -> dict[str, torch.Tensor]:
    ckpt = torch.load(path, map_location="cpu", weights_only=True)
    raw = ckpt.get("state_dict", ckpt) if isinstance(ckpt, dict) else ckpt
    if not isinstance(raw, dict):
        raise ValueError(f"Expected state_dict mapping in {path}")
    tensors: dict[str, torch.Tensor] = {}
    for key in sorted(raw.keys()):
        val = raw[key]
        if not isinstance(val, torch.Tensor):
            raise ValueError(f"Non-tensor entry in state_dict: {key!r}")
        t = val.detach().cpu().contiguous()
        if t.is_floating_point() and t.dtype != torch.float32:
            t = t.to(torch.float32)
        tensors[key] = t
    return tensors


def verify_conversion(
    pth_path: Path,
    safetensors_path: Path,
    manifest_path: Path,
    expected_state: dict[str, torch.Tensor] | None = None,
) -> dict:
    if not safetensors_path.is_file():
        raise FileNotFoundError(f"Missing safetensors file: {safetensors_path}")
    if not manifest_path.is_file():
        raise FileNotFoundError(f"Missing manifest file: {manifest_path}")

    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    if manifest.get("format") != FORMAT_VERSION:
        raise ValueError(f"Unexpected manifest format: {manifest.get('format')!r}")

    actual_bytes = safetensors_path.stat().st_size
    if actual_bytes != manifest.get("bytes"):
        raise ValueError(
            f"Size mismatch: actual {actual_bytes} != manifest {manifest.get('bytes')}"
        )

    actual_sha = sha256_file(safetensors_path)
    if actual_sha != manifest.get("sha256"):
        raise ValueError(
            f"SHA-256 mismatch: actual {actual_sha} != manifest {manifest.get('sha256')}"
        )

    if expected_state is None and pth_path.is_file():
        source_sha = sha256_file(pth_path)
        if source_sha != manifest.get("sourceSha256"):
            raise ValueError(
                f"Source SHA-256 mismatch: {source_sha} != {manifest.get('sourceSha256')}"
            )
        expected_state = load_pth_state_dict(pth_path)

    with safe_open(str(safetensors_path), framework="pt", device="cpu") as f:
        meta = f.metadata() or {}
        if meta.get("format") != FORMAT_VERSION:
            raise ValueError(f"Unexpected safetensors metadata format: {meta.get('format')!r}")
        keys = sorted(f.keys())
        if len(keys) != manifest.get("tensorCount"):
            raise ValueError(
                f"Tensor count mismatch: {len(keys)} != {manifest.get('tensorCount')}"
            )
        if expected_state is not None:
            expected_keys = sorted(expected_state.keys())
            if keys != expected_keys:
                raise ValueError(
                    f"Key mismatch between pth ({len(expected_keys)}) and safetensors ({len(keys)})"
                )
            for k in keys:
                got = f.get_tensor(k)
                ref = expected_state[k]
                if got.dtype != ref.dtype or got.shape != ref.shape or not torch.equal(got, ref):
                    raise ValueError(
                        f"Tensor mismatch at {k}: got {got.dtype}{tuple(got.shape)} vs {ref.dtype}{tuple(ref.shape)}"
                    )
    return manifest


def convert(pth_path: Path, out_path: Path, manifest_path: Path) -> dict:
    if not pth_path.is_file():
        raise FileNotFoundError(f"Input checkpoint not found: {pth_path}")

    source_sha = sha256_file(pth_path)
    source_bytes = pth_path.stat().st_size
    tensors = load_pth_state_dict(pth_path)

    metadata = {
        "format": FORMAT_VERSION,
        "source_file": pth_path.name,
        "source_bytes": str(source_bytes),
        "source_sha256": source_sha,
        "tensor_count": str(len(tensors)),
    }

    out_path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(
        dir=out_path.parent, prefix=".audiovae-", suffix=".tmp", delete=False
    ) as tmp:
        tmp_path = Path(tmp.name)
    try:
        save_file(tensors, str(tmp_path), metadata=metadata)
        tmp_path.replace(out_path)
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise

    out_bytes = out_path.stat().st_size
    out_sha = sha256_file(out_path)

    manifest = {
        "format": FORMAT_VERSION,
        "file": out_path.name,
        "bytes": out_bytes,
        "sha256": out_sha,
        "sourceFile": pth_path.name,
        "sourceBytes": source_bytes,
        "sourceSha256": source_sha,
        "tensorCount": len(tensors),
    }

    with tempfile.NamedTemporaryFile(
        dir=manifest_path.parent, prefix=".manifest-", suffix=".tmp", delete=False
    ) as tmp:
        tmp_manifest = Path(tmp.name)
    try:
        tmp_manifest.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
        tmp_manifest.replace(manifest_path)
    except Exception:
        tmp_manifest.unlink(missing_ok=True)
        raise

    verify_conversion(pth_path, out_path, manifest_path, expected_state=tensors)
    return manifest


def main() -> int:
    parser = argparse.ArgumentParser(description="Convert VoxCPM2 audiovae.pth to verifiable safetensors.")
    parser.add_argument(
        "--model-dir",
        type=Path,
        required=True,
        help="Path to VoxCPM2 pretrained model directory containing audiovae.pth",
    )
    parser.add_argument("--verify-only", action="store_true", help="Only verify existing safetensors and manifest")
    args = parser.parse_args()

    model_dir: Path = args.model_dir.resolve()
    pth_path = model_dir / "audiovae.pth"
    out_path = model_dir / "audiovae.safetensors"
    manifest_path = model_dir / "audiovae.safetensors.manifest.json"

    if args.verify_only:
        manifest = verify_conversion(pth_path, out_path, manifest_path)
        print(json.dumps({"ok": True, "verified": manifest}, indent=2))
        return 0

    manifest = convert(pth_path, out_path, manifest_path)
    print(json.dumps({"ok": True, "converted": manifest}, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
