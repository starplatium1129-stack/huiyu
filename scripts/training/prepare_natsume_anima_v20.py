#!/usr/bin/env python3
"""Build a leakage-safe Natsume Anima v20 unified dataset and OneTrainer config.

Mirrors the Nene v20 unified protocol (2026-08-13 decision: train without
R18 quality-prior isolation) while keeping the Natsume source-manifest
derivation (official-event/source stems + byte/perceptual hashes) from the
v19 run.

Anima caption policy (researched against kohya-ss/sd-scripts
anima_train_network.py dataset guide, civitai.com/articles/31972 and
lilting.ch Anima LoRA experiments):

- `shiki_natsume` alone owns identity. Static identity tags (very long black
  hair, golden yellow eyes, mole under eye, red hairclips, ...) are EXCLUDED
  from captions; Anima trigger-only training keeps the face more faithful
  than tag-assisted captions.
- Lighting/style tags are spelled explicitly near the front so background
  lighting separates from identity instead of being absorbed by the trigger.
- R18 samples keep the `natsume_r18` rating token (exact-token contract) but
  are NOT partitioned into isolated quality silos: all samples share the
  unified high-quality rendering prior (2026-08-13 design decision).
- OneTrainer must run tag shuffling + per-tag dropout (keep_tags_count=4,
  RANDOM 0.1) so the trigger never locks to a fixed tag sequence.
"""

from __future__ import annotations

import argparse
import json
import shutil
from collections import Counter
from pathlib import Path
from typing import Any

if __package__:
    from .anima_training import (
        IMAGE_SUFFIXES, KEEP_TAGS_COUNT, TAG_DROPOUT_PROBABILITY, build_v20_config,
        check_dataset_files, check_v20_captions, concept_from, load_manifest, sha256,
    )
    from .natsume_sources import (
        group_visual_variants, hamming, index_source_images, perceptual_hash, resolve_source_image,
        source_event_key, validate_split, write_contact_sheets,
    )
else:
    # File-based launches (including python -I) may lack the script directory on sys.path.
    import sys
    _script_dir = str(Path(__file__).resolve().parent)
    _add_script_dir = _script_dir not in sys.path
    if _add_script_dir:
        sys.path.append(_script_dir)
    try:
        from anima_training import (
            IMAGE_SUFFIXES, KEEP_TAGS_COUNT, TAG_DROPOUT_PROBABILITY, build_v20_config,
            check_dataset_files, check_v20_captions, concept_from, load_manifest, sha256,
        )
        from natsume_sources import (
            group_visual_variants, hamming, index_source_images, perceptual_hash, resolve_source_image,
            source_event_key, validate_split, write_contact_sheets,
        )
    finally:
        if _add_script_dir:
            sys.path.remove(_script_dir)


DEFAULT_HOLDOUT_GROUPS = (
    "official_5013",
    "stand_v12_02",
    "official_5014",
    "cg_v12_04",
    "official_5018",
)

SAFETY_TAGS = {"safe", "sensitive", "nsfw", "explicit"}
SUBJECT_TAGS = {
    "1girl", "1boy", "1other", "2girls", "2boys", "multiple_girls",
    "multiple_boys", "solo", "hetero", "pov", "pov_hands", "solo_focus",
}
SENSITIVE_TAGS = {
    "breasts", "breasts_out", "cleavage", "underwear", "panties", "bra",
    "lingerie", "nipples", "nude", "completely_nude", "topless", "sideboob",
    "thighhighs", "garter_belt", "garter_straps", "clothes_lift", "skirt_lift",
    "open_clothes", "open_shirt", "bare_shoulders", "sexually_suggestive",
}
EXPLICIT_TAGS = {
    "penis", "pussy", "sex", "imminent_penetration", "girl_on_top", "doggystyle",
    "vibrator", "sex_toy", "handjob", "female_masturbation", "breast_grab",
    "ass_grab", "torso_grab", "implied_sex",
}

# Identity belongs to the trigger word alone on Anima: static traits must NOT
# appear in captions (both spellings covered, since WD14 emits underscores).
# Only true constants live here; variant hairstyles like side_ponytail stay as
# separable variables in the caption.
IDENTITY_TAGS = {
    "black_hair", "black hair",
    "long_hair", "long hair",
    "very_long_hair", "very long hair",
    "yellow_eyes", "yellow eyes",
    "golden_yellow_eyes", "golden yellow eyes",
    "mole_under_eye", "mole under eye",
    "mole",
    "hairclip", "hairclip",
    "two_red_hairclips", "two red hairclips",
    "hair_ornament",
    "bangs",
    "straight_hair",
    "sidelocks",
    "no_hair_ribbon", "no hair ribbon",
}

# Lighting/style variables spelled out so they separate from identity and can
# be shuffled/dropped during training (danbooru/WD14 spelling).
LIGHTING_TAGS = {
    "soft_lighting", "warm_lighting", "cold_lighting", "dramatic_lighting",
    "dim_lighting", "natural_lighting", "moody_lighting", "candlelight",
    "lamp_light", "moonlight", "sunlight", "light_rays", "backlighting",
    "rim_light", "window_light", "neon_lighting", "streetlight",
    "morning", "noon", "evening", "night", "sunset", "dawn",
    "rain", "snow", "cloudy_sky", "starry_sky", "full_moon", "stars",
    "glowing", "firefly",
}

def tags(caption: str) -> list[str]:
    return [value.strip().lower() for value in caption.split(",") if value.strip()]


def normalize_tag(tag: str) -> str:
    if tag == "shiki_natsume" or tag == "natsume_r18" or tag.startswith("natsume_"):
        return tag
    return tag.replace("_", " ")


def safety_tag(entry: dict[str, Any], original: list[str]) -> str:
    if entry.get("r18"):
        return "explicit" if EXPLICIT_TAGS.intersection(original) else "nsfw"
    return "sensitive" if SENSITIVE_TAGS.intersection(original) else "safe"


def anima_caption(entry: dict[str, Any]) -> str:
    original = tags(str(entry.get("original_caption", entry.get("caption", ""))))
    controls = [str(value).lower() for value in entry.get("controls", []) if str(value).startswith("natsume_")]
    subject = [tag for tag in original if tag in SUBJECT_TAGS]
    lighting = [tag for tag in original if tag in LIGHTING_TAGS]

    prefix = [safety_tag(entry, original)]
    # 评级词：R18 样张保留 natsume_r18（exact-token 合同），但不再按 r18
    # 分区隔离训练（2026-08-13 决策：统一训练，不隔离质量先验）。
    if entry.get("r18"):
        prefix.append("natsume_r18")
    prefix.append("shiki_natsume")
    prefix.extend(controls)
    prefix.extend(lighting)
    prefix.extend(subject)

    reserved = (
        SAFETY_TAGS
        | SUBJECT_TAGS
        | {"shiki_natsume", "natsume_r18"}
        | set(controls)
        | set(lighting)
        | IDENTITY_TAGS
    )
    general = [tag for tag in original if tag not in reserved]

    ordered = prefix + general

    normalized: list[str] = []
    seen: set[str] = set()
    for tag in ordered:
        value = normalize_tag(tag)
        if value and value not in seen:
            normalized.append(value)
            seen.add(value)
    return ", ".join(normalized)


def derive_entries(source_manifest: Path) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    source = load_manifest(source_manifest)
    source_root = source_manifest.parent
    hash_index = index_source_images(source_root)
    entries: list[dict[str, Any]] = []
    for raw in source["entries"]:
        image = source_root / str(raw["file"])
        expected_hash = str(raw.get("export_sha256", raw.get("sha256", "")))
        declared_source = Path(str(raw.get("source", "")))
        image, actual_hash = resolve_source_image(image, declared_source, expected_hash, hash_index)
        source_key = source_event_key(str(raw.get("source", raw["file"])))
        entries.append({
            "id": raw["id"],
            "source_file": str(image),
            "manifest_file": str(raw["file"]),
            "source": raw.get("source", ""),
            "file": str(raw["file"]),
            "category": raw.get("category", ""),
            "r18": bool(raw.get("r18", False)),
            "controls": list(raw.get("controls", [])),
            "original_caption": raw.get("original_caption", raw.get("caption", "")),
            "sha256": actual_hash,
            "perceptual_hash": f"{perceptual_hash(image):016x}",
            "visual_group": source_key,
        })

    group_map = group_visual_variants(entries)
    return entries, {
        "source_manifest_sha256": sha256(source_manifest),
        "group_map": group_map,
    }


def output_partition(entry: dict[str, Any], holdout: set[str]) -> str:
    validation = entry["visual_group"] in holdout
    return "validation" if validation else "train"


def build_dataset(source_manifest: Path, output: Path, evidence_root: Path, holdout: set[str]) -> dict[str, Any]:
    entries, derivation = derive_entries(source_manifest)
    validate_split(entries, holdout)
    if output.exists():
        shutil.rmtree(output)
    for name in ("train", "validation"):
        (output / name).mkdir(parents=True, exist_ok=True)

    emitted: list[dict[str, Any]] = []
    counts: Counter[str] = Counter()
    safety_counts: Counter[str] = Counter()
    group_partitions: dict[str, str] = {}
    for index, entry in enumerate(entries, start=1):
        target_partition = output_partition(entry, holdout)
        source_image = Path(entry["source_file"])
        target_image = output / target_partition / f"{index:03d}_{entry['id']}{source_image.suffix.lower()}"
        target_caption = target_image.with_suffix(".txt")
        shutil.copy2(source_image, target_image)
        caption = anima_caption(entry)
        target_caption.write_text(caption + "\n", encoding="utf-8", newline="\n")
        if sha256(target_image) != entry["sha256"]:
            raise RuntimeError(f"copy changed image bytes: {target_image}")
        group = entry["visual_group"]
        group_partitions[group] = target_partition
        emitted_entry = {
            **entry,
            "dedupe_group": group,
            "partition": target_partition,
            "file": str(target_image.relative_to(output)).replace("\\", "/"),
            "caption": caption,
        }
        emitted.append(emitted_entry)
        counts[target_partition] += 1
        safety_counts[caption.split(",", 1)[0]] += 1

    manifest = {
        "schema": "ai-cg-studio.natsume-anima-v20-unified-experiment/v1",
        "base_model": "circlestone-labs/Anima Base v1.0",
        "source_manifest": str(source_manifest),
        "source_manifest_sha256": derivation["source_manifest_sha256"],
        "split_policy": {
            "unit": "derived visual group from official event/source stem, byte SHA-256 and perceptual hash",
            "seed": None,
            "holdout_groups": sorted(holdout),
            "group_partitions": group_partitions,
            "rule": "No visual group or near-duplicate variant may cross train and validation; no random image split.",
        },
        "caption_policy": {
            "reference": "https://huggingface.co/circlestone-labs/Anima",
            "ordinary_tag_spelling": "lowercase spaces; comma followed by one space",
            "preserved_lora_tokens": ["shiki_natsume", "natsume_r18", "natsume_*"],
            "identity_ownership": (
                "shiki_natsume alone owns identity; static identity tags are "
                "excluded from captions (Anima trigger-only finding)."
            ),
            "lighting_style_tags": (
                "lighting/atmosphere tags are spelled explicitly near the "
                "front so background lighting separates from identity."
            ),
            "safety": {
                "safe": "safe",
                "non_explicit_suggestive": "sensitive",
                "adult_nudity_or_exposure": "nsfw + natsume_r18",
                "explicit_act_or_genital": "explicit + natsume_r18",
            },
            "random_tag_shuffle": True,
            "keep_tags_count": KEEP_TAGS_COUNT,
            "tag_dropout": TAG_DROPOUT_PROBABILITY,
            "tag_dropout_mode": "RANDOM",
        },
        "summary": {
            "entries": len(emitted),
            "independent_visual_groups": len(group_partitions),
            "train_visual_groups": sum(value == "train" for value in group_partitions.values()),
            "validation_visual_groups": sum(value == "validation" for value in group_partitions.values()),
            "safety_labels": dict(sorted(safety_counts.items())),
            **dict(sorted(counts.items())),
        },
        "entries": emitted,
    }
    output.mkdir(parents=True, exist_ok=True)
    (output / "experiment-manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
        newline="\n",
    )
    write_contact_sheets(entries, evidence_root)
    return manifest


def build_config(base_config: Path, dataset: Path, destination: Path) -> dict[str, Any]:
    positive_prefix = "masterpiece, best quality, score_7"
    sample_prompts = (
        f"{positive_prefix}, safe, 1girl, shiki_natsume, very_long_black_hair, golden_yellow_eyes, two_red_hairclips, mole_under_eye, no_hair_ribbon, portrait, upper body, looking at viewer, simple background",
        f"{positive_prefix}, safe, 1girl, shiki_natsume, natsume_cafe_uniform, very_long_black_hair, golden_yellow_eyes, full body, standing, cafe",
        f"{positive_prefix}, safe, 1girl, shiki_natsume, natsume_official_qipao, very_long_black_hair, golden_yellow_eyes, full body, standing, lantern light",
        f"{positive_prefix}, nsfw, natsume_r18, 1girl, shiki_natsume, very_long_black_hair, golden_yellow_eyes, solo, full body, simple background",
    )
    return build_v20_config(
        base_config, dataset, destination,
        run_name="shiki_natsume_v20_anima_scientific_unified",
        concept_prefix="natsume_v20",
        train_seed=2026081401,
        validation_seed=2026081402,
        sample_prompts=sample_prompts,
        production_guard="Do not overwrite L_NAT_V20_ANIMA (shiki_natsume_v20_anima_scientific_e12) before the new candidate passes all gates.",
    )


def check(dataset: Path, config_path: Path) -> dict[str, Any]:
    manifest_path = dataset / "experiment-manifest.json"
    manifest = load_manifest(manifest_path)
    config = json.loads(config_path.read_text(encoding="utf-8"))
    errors = check_dataset_files(dataset, manifest["entries"], partition_prefix_only=False)

    if config.get("learning_rate") != 0.0001 or config.get("lora_rank") != 32 or config.get("lora_alpha") != 32:
        errors.append("config does not use the community rank32 / 1e-4 starting point")
    if config.get("text_encoder", {}).get("train") is not False:
        errors.append("text encoder must remain frozen")
    if config.get("output_model_destination", "").endswith("shiki_natsume_v20_anima_scientific_e12.safetensors"):
        errors.append("config would overwrite the production v20 LoRA")

    errors.extend(check_v20_captions(config, manifest["entries"], IDENTITY_TAGS))

    return {
        "ok": not errors,
        "dataset_manifest": str(manifest_path),
        "dataset_manifest_sha256": sha256(manifest_path),
        "config": str(config_path),
        "config_sha256": sha256(config_path),
        "summary": manifest["summary"],
        "errors": errors,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source-manifest", required=True, type=Path)
    parser.add_argument("--output-dataset", required=True, type=Path)
    parser.add_argument("--base-config", required=True, type=Path)
    parser.add_argument("--output-config", required=True, type=Path)
    parser.add_argument("--evidence-root", required=True, type=Path)
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()

    source_manifest = args.source_manifest.resolve()
    output_dataset = args.output_dataset.resolve()
    base_config = args.base_config.resolve()
    output_config = args.output_config.resolve()

    if not args.check:
        manifest = build_dataset(source_manifest, output_dataset, args.evidence_root.resolve(), set(DEFAULT_HOLDOUT_GROUPS))
        build_config(base_config, output_dataset, output_config)
        print(json.dumps({"built": True, "entries": manifest["summary"]}, ensure_ascii=False, indent=2))
    report = check(output_dataset, output_config)
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0 if report["ok"] else 2


if __name__ == "__main__":
    raise SystemExit(main())
