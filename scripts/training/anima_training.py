"""Manifest I/O and the shared OneTrainer settings for Anima v20 runs."""

from __future__ import annotations

import hashlib
import json
from collections import defaultdict
from pathlib import Path
from typing import Any


IMAGE_SUFFIXES = {".png", ".jpg", ".jpeg", ".webp"}
KEEP_TAGS_COUNT = 4
TAG_DROPOUT_PROBABILITY = 0.1


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def load_manifest(path: Path) -> dict[str, Any]:
    payload = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(payload, dict) or not isinstance(payload.get("entries"), list):
        raise RuntimeError(f"invalid source manifest: {path}")
    return payload


def check_dataset_files(
    dataset: Path, entries: list[dict[str, Any]], *, partition_prefix_only: bool
) -> list[str]:
    errors: list[str] = []

    partitions: dict[str, set[str]] = defaultdict(set)
    for entry in entries:
        image = dataset / entry["file"]
        caption = image.with_suffix(".txt")
        if not image.is_file() or sha256(image) != entry["sha256"]:
            errors.append(f"invalid image: {image}")
        if not caption.is_file() or caption.read_text(encoding="utf-8").strip() != entry["caption"]:
            errors.append(f"invalid caption: {caption}")
        group = partitions[entry["dedupe_group"]]
        partition = entry["partition"]
        group.add(partition.split("_", 1)[0] if partition_prefix_only else partition)
    for group, values in partitions.items():
        if len(values) != 1:
            errors.append(f"group leakage: {group} -> {sorted(values)}")
    return errors


def check_v20_captions(
    config: dict[str, Any], entries: list[dict[str, Any]], identity_tags: set[str]
) -> list[str]:
    errors: list[str] = []
    for concept in config.get("concepts", []):
        text = concept.get("text", {})
        if text.get("enable_tag_shuffling") is not True:
            errors.append(f"concept {concept.get('name')}: tag shuffling must be enabled")
        if text.get("tag_dropout_enable") is not True:
            errors.append(f"concept {concept.get('name')}: tag dropout must be enabled")
        if text.get("keep_tags_count", 0) < KEEP_TAGS_COUNT:
            errors.append(
                f"concept {concept.get('name')}: keep_tags_count must be >= {KEEP_TAGS_COUNT}"
            )

    for entry in entries:
        caption_tags = {tag.strip() for tag in str(entry["caption"]).lower().split(",")}
        leaked = sorted(tag for tag in identity_tags if tag in caption_tags)
        if leaked:
            errors.append(f"identity tags leaked into caption of {entry['id']}: {leaked}")
    return errors


def concept_from(
    template: dict[str, Any], name: str, path: Path, concept_type: str, seed: int
) -> dict[str, Any]:
    concept = json.loads(json.dumps(template))
    concept["name"] = name
    concept["path"] = str(path)
    concept["seed"] = seed
    concept["enabled"] = True
    concept["type"] = concept_type
    concept["include_subdirectories"] = False
    concept["image_variations"] = 1
    concept["text_variations"] = 1
    concept["balancing"] = 1
    concept["loss_weight"] = 1
    image = concept["image"]
    for key in (
        "enable_crop_jitter",
        "enable_random_flip",
        "enable_fixed_flip",
        "enable_random_rotate",
        "enable_fixed_rotate",
        "enable_random_brightness",
        "enable_fixed_brightness",
        "enable_random_contrast",
        "enable_fixed_contrast",
        "enable_random_saturation",
        "enable_fixed_saturation",
        "enable_random_hue",
        "enable_fixed_hue",
    ):
        image[key] = False
    text = concept["text"]
    text["enable_tag_shuffling"] = True
    text["tag_delimiter"] = ","
    text["keep_tags_count"] = KEEP_TAGS_COUNT
    text["tag_dropout_enable"] = True
    text["tag_dropout_mode"] = "RANDOM"
    text["tag_dropout_probability"] = TAG_DROPOUT_PROBABILITY
    text["tag_dropout_special_tags_mode"] = "NONE"
    text["tag_dropout_special_tags"] = ""
    return concept


def build_v20_config(
    base_config: Path,
    dataset: Path,
    destination: Path,
    *,
    run_name: str,
    concept_prefix: str,
    train_seed: int,
    validation_seed: int,
    sample_prompts: tuple[str, ...],
    production_guard: str,
) -> dict[str, Any]:
    config = json.loads(base_config.read_text(encoding="utf-8-sig"))
    template = config["concepts"][0]
    ai_root = base_config.parents[2]
    one_trainer = base_config.parents[1]

    config["workspace_dir"] = str(one_trainer / "workspace" / run_name)
    config["cache_dir"] = str(one_trainer / "workspace-cache" / run_name)
    config["output_model_destination"] = str(one_trainer / "output" / f"{run_name}.safetensors")
    config["include_train_config"] = "ALL"
    config["validation"] = True
    config["validate_after"] = 2
    config["validate_after_unit"] = "EPOCH"
    config["base_model_name"] = str(one_trainer / "models" / "anima-base-v1.0-diffusers")
    config["output_dtype"] = "BFLOAT_16"
    config["clear_cache_before_training"] = True
    config["learning_rate_scheduler"] = "CONSTANT"
    config["learning_rate"] = 0.0001
    config["learning_rate_warmup_steps"] = 100
    config["epochs"] = 24
    config["batch_size"] = 1
    config["gradient_accumulation_steps"] = 1
    config["resolution"] = "1024"
    config["train_dtype"] = "BFLOAT_16"
    config["fallback_train_dtype"] = "BFLOAT_16"
    config["timestep_distribution"] = "LOGIT_NORMAL"
    config["loss_weight_fn"] = "CONSTANT"
    config["timestep_shift"] = 1
    config["dynamic_timestep_shifting"] = False
    config["layer_filter"] = "attn1,attn2,ff"
    config["layer_filter_preset"] = "attn-mlp"
    config["dropout_probability"] = 0
    config["lora_rank"] = 32
    config["lora_alpha"] = 32
    config["lora_weight_dtype"] = "FLOAT_32"
    config["transformer"]["train"] = True
    config["transformer"]["learning_rate"] = 0.0001
    config["text_encoder"]["train"] = False
    config["text_encoder"]["learning_rate"] = 0
    config["vae"]["train"] = False
    config["optimizer"]["optimizer"] = "ADAMW"
    config["optimizer"]["beta1"] = 0.9
    config["optimizer"]["beta2"] = 0.99
    config["optimizer"]["eps"] = 1e-8
    config["optimizer"]["weight_decay"] = 0.01
    config["optimizer"]["stochastic_rounding"] = True
    config["concepts"] = [
        concept_from(template, f"{concept_prefix}_train", dataset / "train", "STANDARD", train_seed),
        concept_from(
            template,
            f"{concept_prefix}_validation",
            dataset / "validation",
            "VALIDATION",
            validation_seed,
        ),
    ]

    negative = "worst quality, low quality, score_1, score_2, score_3, artist name, blurry, jpeg artifacts, chromatic aberration"
    for sample, prompt in zip(config["samples"], sample_prompts):
        sample["prompt"] = prompt
        sample["negative_prompt"] = negative
        sample["height"] = 1024
        sample["width"] = 1024
        sample["diffusion_steps"] = 30
        sample["cfg_scale"] = 3
    config["sample_after"] = 4
    config["sample_after_unit"] = "EPOCH"
    config["backup_after"] = 8
    config["backup_after_unit"] = "EPOCH"
    config["save_every"] = 4
    config["save_every_unit"] = "EPOCH"
    config["save_filename_prefix"] = run_name

    config["scientific_protocol"] = {
        "base_model": "circlestone-labs/Anima Base v1.0",
        "community_starting_point": {
            "rank": 32,
            "learning_rate": 0.0001,
            "epochs": 24,
            "train_llm_adapter": False,
            "rationale": (
                "Anima character LoRA: ~1000-1500 steps at 1e-4 (civitai "
                "31972; HF Anima #106/#119). 2e-5 was too low: only "
                "background lighting was learned, identity underfit."
            ),
        },
        "dataset_manifest": str(dataset / "experiment-manifest.json"),
        "dataset_manifest_sha256": sha256(dataset / "experiment-manifest.json"),
        "trainer": "OneTrainer Anima LoRA; text encoder and Anima text conditioner frozen by AnimaLoRASetup",
        "selection": "Choose a checkpoint from held-out validation plus the preregistered image matrix; never select final epoch by default.",
        "production_guard": production_guard,
        "ai_root": str(ai_root),
    }
    destination.parent.mkdir(parents=True, exist_ok=True)
    destination.write_text(json.dumps(config, ensure_ascii=False, indent=2) + "\n", encoding="utf-8", newline="\n")
    return config
