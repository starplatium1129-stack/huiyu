"""Pinned imports: generation loads core classes, explicit diagnostics check all.

Optional mask/adapter libraries retain their version checks and import at their
actual use boundary. A cold plain drawing job need not preload CLIPSeg classes.
"""
import importlib.metadata
import json

LEGACY_TORCH_PAIRS = {("2.8.0", "0.23.0"), ("2.9.1", "0.24.1")}
UNIFIED_TORCH_PAIR = ("2.9.0", "0.24.0")
UNIFIED_DIFFUSERS_COMMIT = "b800f828f3951c4d206e154411bcbfa693cd322e"
PINS = {"diffusers": "0.41.0", "transformers": "5.10.1",
        "accelerate": "1.12.0", "safetensors": "0.8.0", "Pillow": "11.3.0",
        "peft": "0.19.0", "sentencepiece": "0.2.1", "protobuf": "6.33.5",
        "huggingface-hub": "1.32.0"}


def check(tools, error, *, full):
    for name in ("masked_anima", "clipseg_mask", "teacache_anima", "anima_cache", "worker_lifecycle",
                 "anima_local_cache", "teacache_profile", "resident_anima", "anima_text_cache",
                 "inference_metrics", "anima_execution", "anima_lora", "anima_lora_fusion", "anima_sampling",
                 "anima_refinement", "anima_vae", "anima_tiling", "anima_postprocess", "anima_prompt_weights",
                 "anima_upscale", "native_hash", "mapped_weights", "native_upload", "anima_loader", "qwen_tokenizer",
                 "anima_device", "locked_identity"):
        tools(name)
    tools("anima_memory").validate()
    # Auto picks its backend on the selected device in configure(). A layout
    # validation can run without a GPU or an optional compiler installed.
    if tools("anima_acceleration").validate() not in ("auto", "native"):
        tools("worker_lifecycle").load_sibling("anima_fused")
    versions = {}
    for name in ("torch", "torchvision", *PINS):
        try:
            version = importlib.metadata.version(name)
        except importlib.metadata.PackageNotFoundError as exc:
            raise error("DEPENDENCY_MISSING", f"Missing {name}; prepare the dedicated environment with requirements.txt") from exc
        versions[name] = version
    pair = tuple(versions[name].split("+", 1)[0] for name in ("torch", "torchvision"))
    if pair == UNIFIED_TORCH_PAIR:
        pins = dict(PINS, diffusers="0.41.0.dev0", transformers="5.17.0")
        distribution = importlib.metadata.distribution("diffusers")
        try:
            origin = json.loads(distribution.read_text("direct_url.json") or "{}")
        except ValueError as exc:
            raise error("DEPENDENCY_VERSION", "Invalid Diffusers source record") from exc
        if origin.get("vcs_info", {}).get("commit_id") != UNIFIED_DIFFUSERS_COMMIT:
            raise error("DEPENDENCY_VERSION", "Use the reviewed Diffusers source in requirements-adapters.txt")
    elif pair in LEGACY_TORCH_PAIRS:
        pins = PINS
    else:
        raise error("DEPENDENCY_VERSION", "Use a supported torch/torchvision pair from the managed Python recipes")
    for name, expected in pins.items():
        if versions[name].split("+", 1)[0] != expected:
            raise error("DEPENDENCY_VERSION", f"{name}=={expected} required; found {versions[name]}")
    try:
        import torch
        from diffusers import AnimaModularPipeline, AnimaTextConditioner, AutoencoderKLQwenImage, CosmosTransformer3DModel, FlowMatchEulerDiscreteScheduler, ClassifierFreeGuidance
        if pair == UNIFIED_TORCH_PAIR:
            from diffusers.modular_pipelines.anima.modular_blocks_anima import AnimaAutoBlocks
        from transformers import Qwen3Model, Qwen2Tokenizer, T5Tokenizer, T5TokenizerFast
        from PIL import Image, ImageOps
        from safetensors import safe_open
        if full:
            from torchvision.transforms.functional import resize
            from transformers import CLIPSegForImageSegmentation, CLIPTokenizer, ViTImageProcessorPil
            from peft import LoraConfig, get_peft_model_state_dict
    except Exception as exc:
        raise error("DEPENDENCY_IMPORT", f"Inference dependency import failed: {exc}") from exc
    return versions
