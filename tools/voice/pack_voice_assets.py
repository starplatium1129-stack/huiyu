#!/usr/bin/env python3
"""Package zero-Python native voice base files & character packs for GitHub Release
(`huiyu-assets`) and generate `tools/voice/managed-voice-assets.json` with exact
byte counts and SHA-256 digests.

All generated upload artifacts stay in `runtime/tmp/voice-release-assets/` (gitignored).
Nothing is uploaded or pushed by this script.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import zipfile
from pathlib import Path

RELEASE_BASE = "https://github.com/starplatium1129-stack/huiyu/releases/download/huiyu-assets"


def sha256_file(path: Path) -> tuple[int, str]:
    h = hashlib.sha256()
    total = 0
    with path.open("rb") as f:
        while True:
            chunk = f.read(4 * 1024 * 1024)
            if not chunk:
                break
            total += len(chunk)
            h.update(chunk)
    return total, h.hexdigest()


def link_or_copy(src: Path, dst: Path) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    if dst.exists():
        dst.unlink()
    try:
        os.link(src, dst)
    except OSError:
        shutil.copy2(src, dst)


def build_gsv_onnx_pack(ai_root: Path, out_zip: Path) -> tuple[int, str]:
    voice_root = ai_root / "Voice"
    profiles_src = voice_root / "config" / "profiles.json"
    saved_profiles = json.loads(profiles_src.read_text(encoding="utf-8"))

    rel_profiles: dict[str, dict] = {}
    pack_files: list[tuple[Path, str]] = []

    char_specs = [
        ("nene", "models/nene/v2ProPlus/onnx"),
        ("natsume", "models/natsume/v2Pro/onnx"),
    ]
    for cid, onnx_rel in char_specs:
        src_profile = saved_profiles[cid]
        onnx_dir = voice_root / onnx_rel
        manifest_path = onnx_dir / "voice.manifest.json"
        if not manifest_path.is_file():
            raise FileNotFoundError(f"Missing converted ONNX manifest: {manifest_path}")
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        pack_files.append((manifest_path, f"{onnx_rel}/voice.manifest.json"))
        for fname in sorted(manifest["files"].keys()):
            fpath = onnx_dir / fname
            if not fpath.is_file():
                raise FileNotFoundError(f"Missing ONNX file: {fpath}")
            pack_files.append((fpath, f"{onnx_rel}/{fname}"))

        def copy_ref(abs_raw: str) -> str:
            p = Path(abs_raw)
            if not p.is_file():
                raise FileNotFoundError(f"Missing reference audio: {p}")
            rel = f"references/{cid}/{p.name}"
            pack_files.append((p, rel))
            return rel

        main_ref_rel = copy_ref(src_profile["refAudioPath"])
        refs_out = {}
        for emo, item in (src_profile.get("references") or {}).items():
            refs_out[emo] = {
                "refAudioPath": copy_ref(item["refAudioPath"]),
                "promptText": item.get("promptText", ""),
                "promptLang": item.get("promptLang", "ja"),
            }
        rel_profiles[cid] = {
            "displayName": src_profile.get("displayName", cid),
            "refAudioPath": main_ref_rel,
            "promptText": src_profile.get("promptText", ""),
            "promptLang": src_profile.get("promptLang", "ja"),
            "textLang": "ja",
            "gptWeightsPath": onnx_rel,
            "sovitsWeightsPath": onnx_rel,
            "source": src_profile.get("source", ""),
            "mode": "Zero-Python Japanese GPT-SoVITS Static-KV FP16 ONNX",
            "references": refs_out,
        }

    # Deduplicate archive entries while preserving deterministic order
    seen: set[str] = set()
    unique_files: list[tuple[Path, str]] = []
    for src, arc in pack_files:
        if arc not in seen:
            seen.add(arc)
            unique_files.append((src, arc))

    out_zip.parent.mkdir(parents=True, exist_ok=True)
    tmp_zip = out_zip.with_suffix(".zip.tmp")
    with zipfile.ZipFile(tmp_zip, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=1) as zf:
        zf.writestr(
            "profiles.json",
            json.dumps(rel_profiles, ensure_ascii=False, indent=2) + "\n",
        )
        for src, arc in unique_files:
            # ONNX weights are already dense float tensors; store uncompressed or fast deflate
            comp = zipfile.ZIP_STORED if src.suffix in (".onnx", ".wav") else zipfile.ZIP_DEFLATED
            zf.write(src, arcname=arc, compress_type=comp)
    os.replace(tmp_zip, out_zip)
    return sha256_file(out_zip)


def main() -> None:
    parser = argparse.ArgumentParser(description="Stage native voice release assets and update managed-voice-assets.json")
    parser.add_argument("--ai-root", type=Path, default=Path(r"E:\code\2\lora\AI"))
    parser.add_argument("--repo-root", type=Path, default=Path(__file__).resolve().parents[2])
    args = parser.parse_args()

    ai_root = args.ai_root.resolve()
    repo_root = args.repo_root.resolve()
    out_dir = repo_root / "runtime" / "tmp" / "voice-release-assets"
    out_dir.mkdir(parents=True, exist_ok=True)

    # 1. Stage VoxCPM2 Q4 base files
    vox_dir = ai_root / "Voice" / "models" / "pretrained" / "VoxCPM2"
    vox_base_map = [
        ("model.q4.safetensors", "huiyu-voxcpm2-q4-model.safetensors"),
        ("model.q4.safetensors.manifest.json", "huiyu-voxcpm2-q4-model.manifest.json"),
        ("audiovae.safetensors", "huiyu-voxcpm2-audiovae.safetensors"),
        ("audiovae.safetensors.manifest.json", "huiyu-voxcpm2-audiovae.manifest.json"),
        ("config.json", "huiyu-voxcpm2-config.json"),
        ("tokenizer.json", "huiyu-voxcpm2-tokenizer.json"),
    ]
    vox_base_files = []
    for target_name, release_name in vox_base_map:
        src = vox_dir / target_name
        if not src.is_file():
            raise FileNotFoundError(f"Missing VoxCPM2 base file: {src}")
        staged = out_dir / release_name
        link_or_copy(src, staged)
        size, digest = sha256_file(staged)
        vox_base_files.append({
            "path": target_name,
            "releaseName": release_name,
            "url": f"{RELEASE_BASE}/{release_name}",
            "bytes": size,
            "sha256": digest,
        })
        print(f"[voxcpm2-base] {release_name}: {size} bytes sha256={digest[:16]}...")

    # Reuse existing published VoxCPM2 v17 pack pin from managed-voice-packs.json
    packs_doc = json.loads((repo_root / "tools" / "voice" / "managed-voice-packs.json").read_text(encoding="utf-8"))
    vox_pack_entry = next(p for p in packs_doc["packs"] if p["id"] == "nene-natsume-voxcpm2-v17")

    # 2. Stage GPT-SoVITS zero-Python shared base files
    gsv_base_dir = ai_root / "Voice" / "models" / "pretrained" / "gsv-native"
    gsv_base_map = [
        ("cnhubert.onnx", "huiyu-gsv-cnhubert.onnx"),
        ("sv_eres2net.onnx", "huiyu-gsv-sv-eres2net.onnx"),
        ("base.manifest.json", "huiyu-gsv-base.manifest.json"),
    ]
    gsv_base_files = []
    for target_name, release_name in gsv_base_map:
        src = gsv_base_dir / target_name
        if not src.is_file():
            raise FileNotFoundError(f"Missing GSV base file: {src}")
        staged = out_dir / release_name
        link_or_copy(src, staged)
        size, digest = sha256_file(staged)
        gsv_base_files.append({
            "path": target_name,
            "releaseName": release_name,
            "url": f"{RELEASE_BASE}/{release_name}",
            "bytes": size,
            "sha256": digest,
        })
        print(f"[gsv-base] {release_name}: {size} bytes sha256={digest[:16]}...")

    # 3. Package GPT-SoVITS zero-Python ONNX character pack (nene + natsume)
    gsv_pack_name = "huiyu-voice-nene-natsume-gsv-onnx-v16.zip"
    gsv_pack_zip = out_dir / gsv_pack_name
    gsv_pack_bytes, gsv_pack_sha = build_gsv_onnx_pack(ai_root, gsv_pack_zip)
    print(f"[gsv-pack] {gsv_pack_name}: {gsv_pack_bytes} bytes sha256={gsv_pack_sha[:16]}...")

    manifest = {
        "schemaVersion": 1,
        "engines": {
            "voxcpm2": {
                "label": "VoxCPM2 原生 Q4（48 kHz 中日双语）",
                "baseDir": "Voice/models/pretrained/VoxCPM2",
                "baseFiles": vox_base_files,
                "pack": {
                    "id": vox_pack_entry["id"],
                    "label": vox_pack_entry["name"],
                    "fileName": vox_pack_entry["fileName"],
                    "url": vox_pack_entry["url"],
                    "bytes": vox_pack_entry["bytes"],
                    "sha256": vox_pack_entry["sha256"],
                    "extractDir": "Voice",
                    "characters": vox_pack_entry["characters"],
                },
            },
            "gpt-sovits-native": {
                "label": "GPT-SoVITS 零 Python 日语原生（32 kHz）",
                "baseDir": "Voice/models/pretrained/gsv-native",
                "baseFiles": gsv_base_files,
                "pack": {
                    "id": "nene-natsume-gsv-onnx-v16",
                    "label": "绫地宁宁 & 四季夏目 · GPT-SoVITS 零 Python 日语包",
                    "fileName": gsv_pack_name,
                    "url": f"{RELEASE_BASE}/{gsv_pack_name}",
                    "bytes": gsv_pack_bytes,
                    "sha256": gsv_pack_sha,
                    "extractDir": "Voice",
                    "characters": ["nene", "natsume"],
                },
            },
        },
    }

    manifest_out = repo_root / "tools" / "voice" / "managed-voice-assets.json"
    manifest_out.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"\nWrote {manifest_out}")
    print(f"Release upload directory: {out_dir}")


if __name__ == "__main__":
    main()
