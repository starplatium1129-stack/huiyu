"""Explicit, pinned Cosmos execution modes; LoRA fusion is separately opt-in."""
import importlib.util
from contextlib import nullcontext
from functools import lru_cache
import os
from huiyu_worker_lifecycle import load_sibling

MODE = os.environ.get("HUIYU_INFERENCE_ACCELERATION", "auto")
VALID_MODES = ("auto", "native", "compiled-fused", "sage", "compiled-sage", "compiled-fused-sage")
PINS = {"sageattention": "2.2.0+cu128torch2.8.0.post3", "triton-windows": "3.4.0.post21"}


def _has_triton():
    return importlib.util.find_spec("triton") is not None


def _has_pinned_sage():
    if os.name != "nt":
        return False
    import importlib.metadata
    for name, expected in PINS.items():
        try:
            if importlib.metadata.version(name) != expected:
                return False
        except importlib.metadata.PackageNotFoundError:
            return False
    return importlib.util.find_spec("sageattention") is not None


def capabilities(device=None):
    """Inspect local GPU + installed kernels without throwing on missing extras."""
    import torch

    is_cuda = (device.backend == "cuda") if device is not None else (
        torch.cuda.is_available() and not getattr(torch.version, "hip", None)
    )
    cap = None
    if is_cuda:
        try:
            target = device.device if device is not None else torch.device("cuda:0")
            cap = tuple(torch.cuda.get_device_capability(target))
        except RuntimeError:
            cap = None
    has_triton = _has_triton()
    compiled_fused = bool(is_cuda and cap is not None and cap >= (8, 0) and has_triton)
    sage = bool(compiled_fused and cap == (8, 9) and _has_pinned_sage())
    available = ["auto", "native"]
    if compiled_fused:
        available.append("compiled-fused")
    if sage:
        available.extend(("sage", "compiled-sage", "compiled-fused-sage"))
    recommended = "compiled-fused-sage" if sage else ("compiled-fused" if compiled_fused else "native")
    return {
        "recommended": recommended,
        "available": available,
        "compiledFused": compiled_fused,
        "sage": sage,
        "triton": has_triton,
        "computeCapability": list(cap) if cap is not None else None,
    }


def may_fuse_loras():
    # Cold identity checks run before Torch import. Every fused backend needs Triton.
    return MODE in ("compiled-fused", "compiled-fused-sage") or (MODE == "auto" and _has_triton())


def resolve(device=None):
    mode = validate()
    if mode == "auto":
        return capabilities(device)["recommended"]
    return mode


def native_qk_scope(transformer, device, tools, *, reference):
    if os.name != "nt" or reference or resolve(device) != "native":
        return nullcontext()
    import torch
    if device.dtype == torch.bfloat16:
        if device.backend == "cuda" and torch.cuda.get_device_capability(device.device) == (8, 9):
            return tools("anima_cuda_rope").use_kernel(transformer, device.device, _CosmosProcessor, _rotate_pair)
        if (device.backend == "rocm" and device.arch == "gfx1150" and "880M" in device.name.upper()
                and str(torch.version.hip).startswith("7.")):
            return tools("anima_rocm_fused").use_kernel(transformer, device.device, _CosmosProcessor)
    return nullcontext()


def validate():
    if os.environ.get("DIFFUSERS_ATTN_BACKEND") not in (None, "native"):
        raise ValueError("Use HUIYU_INFERENCE_ACCELERATION instead of overriding DIFFUSERS_ATTN_BACKEND")
    if MODE not in VALID_MODES:
        raise ValueError("HUIYU_INFERENCE_ACCELERATION must be auto, native, compiled-fused, sage, compiled-sage or compiled-fused-sage")
    if MODE in ("sage", "compiled-sage", "compiled-fused-sage"):
        if os.name != "nt":
            raise ValueError("This Sage candidate is validated only with the pinned Windows runtime")
        for name, expected in PINS.items():
            if importlib.metadata.version(name) != expected:
                raise ValueError(f"{name}=={expected} is required by this acceleration candidate")
        from sageattention import sageattn
    elif MODE == "compiled-fused" and not _has_triton():
        raise ValueError("triton is required for compiled-fused acceleration")
    return MODE


def configure(transformer, execution, tools, device):
    mode = resolve(device)
    if mode != "native" and device.backend != "cuda":
        raise ValueError("Select auto or native acceleration for AMD ROCm or Intel XPU")
    from diffusers.models.transformers.transformer_cosmos import CosmosAttnProcessor2_0
    use_sage = mode in ("sage", "compiled-sage", "compiled-fused-sage")
    use_compile = mode in ("compiled-fused", "compiled-sage", "compiled-fused-sage")
    use_fusion = mode in ("compiled-fused", "compiled-fused-sage")
    # Accelerated CUDA modes use Triton kernels; native mode stays dependency-free.
    fused = tools("worker_lifecycle").load_sibling("anima_fused") if mode != "native" else None
    attention = _rocm_attention if device.backend == "rocm" else None
    execution.use_sage = use_sage
    execution.effective_acceleration = mode
    execution.cache_cross_attention = (
        device.backend == "rocm" and device.shared and not transformer.config.use_crossattn_projection
    )
    execution.kernel_backend = "triton-cosmos-v1" if fused is not None else "rocm-bounded-sdpa" if attention else "pytorch"
    for block in transformer.transformer_blocks:
        for attn in (block.attn1, block.attn2):
            if type(attn.processor) is CosmosAttnProcessor2_0:
                cache = execution if execution.cache_cross_attention and attn is block.attn2 else None
                attn.set_processor(_CosmosProcessor(fused, attention, cache))
        if fused is not None:
            for norm in (block.norm1, block.norm2, block.norm3):
                fused.bind_adaln(norm)
    if fused is not None:
        fused.bind_adaln(transformer.norm_out)
    if mode == "native":
        return
    import torch
    cap = torch.cuda.get_device_capability(device.device)
    if use_sage:
        from diffusers.models.attention_dispatch import attention_backend
        if cap != (8, 9):
            raise ValueError("This Sage candidate requires the validated Ada SM89 device family")
        original = transformer.forward

        def forward(*args, **kwargs):
            # Ada's Sage INT8 kernel can produce nonfinite activations with character
            # LoRAs (including fused weights) and calibrated profiles lock native-sdpa-v1.
            backend = "native" if getattr(transformer, "peft_config", None) else "sage"
            with attention_backend(backend):
                return original(*args, **kwargs)

        transformer.forward = forward
    elif cap < (8, 0):
        raise ValueError("compiled-fused acceleration requires Ampere (SM80) or newer NVIDIA CUDA GPU")
    if use_fusion:
        # -I workers load only a bundled sibling. The resident applies fusion
        # after LoRA loading and restores it before changing adapters/scales.
        transformer._huiyu_lora_fusion = load_sibling("anima_lora_fusion").LoraFusionState()
    if use_compile:
        for block in transformer.transformer_blocks:
            # TeaCache later wraps this callable, not a compiled Tea decision.
            # The PEFT modules remain in place; Dynamo guards the fused branch
            # or the original active adapters/scales before reusing its graph.
            block.forward = execution.compile_block(block.forward)


@lru_cache(maxsize=8)
def _rocm_flash_available(device, dtype, head_dim):
    import torch
    from torch.nn.attention import SDPBackend, sdpa_kernel

    if dtype not in (torch.float16, torch.bfloat16) or not torch.backends.cuda.is_flash_attention_available():
        return False
    # Check the wheel's actual kernel before allowing it on the full canvas.
    try:
        sample = torch.ones((1, 1, 16, head_dim), device=device, dtype=dtype)
        args = torch.backends.cuda.SDPAParams(sample, sample, sample, None, 0., False, False)
        if not torch.backends.cuda.can_use_flash_attention(args):
            return False
        with sdpa_kernel(SDPBackend.FLASH_ATTENTION):
            result = torch.nn.functional.scaled_dot_product_attention(sample, sample, sample)
        return torch.isfinite(result).all().item()
    except (RuntimeError, NotImplementedError):
        return False


def _rocm_attention(query, key, value, mask):
    import torch
    from torch.nn.attention import SDPBackend, sdpa_kernel

    attention = torch.nn.functional.scaled_dot_product_attention
    if mask is None and _rocm_flash_available(query.device, query.dtype, query.shape[-1]):
        args = torch.backends.cuda.SDPAParams(query, key, value, None, 0., False, False)
        if torch.backends.cuda.can_use_flash_attention(args):
            with sdpa_kernel(SDPBackend.FLASH_ATTENTION):
                return attention(query, key, value)
    # Bound the FP32 score matrix on wheels without a compatible fused kernel.
    # Each query still attends to the complete key sequence.
    rows = max(1, (32 * 1024 ** 2) // (4 * query.shape[0] * query.shape[1] * key.shape[-2]))
    with sdpa_kernel(SDPBackend.MATH):
        if rows >= query.shape[-2]:
            return attention(query, key, value, attn_mask=mask)
        result = query.new_empty((*query.shape[:-1], value.shape[-1]))
        key, value = key.float(), value.float()
        for start in range(0, query.shape[-2], rows):
            end = start + rows
            tile_mask = mask[..., start:end, :] if mask is not None and mask.ndim > 1 and mask.shape[-2] > 1 else mask
            if tile_mask is not None and tile_mask.dtype != torch.bool:
                tile_mask = tile_mask.float()
            result[..., start:end, :] = attention(query[..., start:end, :].float(), key, value, attn_mask=tile_mask)
        return result


def _project_kv(attn, encoder):
    key = attn.to_k(encoder).unflatten(2, (attn.heads, -1)).transpose(1, 2)
    value = attn.to_v(encoder).unflatten(2, (attn.heads, -1)).transpose(1, 2)
    return key, value


def _rotate_pair(query, key, rope):
    from diffusers.models.embeddings import apply_rotary_emb
    return (apply_rotary_emb(query, rope, use_real=True, use_real_unbind_dim=-2),
            apply_rotary_emb(key, rope, use_real=True, use_real_unbind_dim=-2))


class _CosmosProcessor:
    """Pinned Cosmos math without copying K/V when their repeat factor is one.

    Adapted from Diffusers 0.41.0 transformer_cosmos.py (Apache-2.0).
    Copyright 2025 The NVIDIA Team and The HuggingFace Team. All rights reserved.
    License: ANIMA_CONVERSION_LICENSE.txt (Apache-2.0); distributed AS IS.
    https://github.com/huggingface/diffusers/blob/v0.41.0/src/diffusers/models/transformers/transformer_cosmos.py
    """
    def __init__(self, fused, attention=None, cache=None):
        self.fused, self.attention, self.cache = fused, attention, cache
        self.rotate_pair = _rotate_pair
        self.qkv_weight = None
        self.compiled_lora_attention = False

    def bind_packed_qkv(self, attn):
        import torch

        layers = (attn.to_q, attn.to_k, attn.to_v)
        if any(type(layer) is not torch.nn.Linear or layer.bias is not None
               or layer._forward_hooks or layer._forward_pre_hooks for layer in layers):
            return
        q, k, v = (layer.weight for layer in layers)
        if any(not getattr(weight, "_huiyu_packed_storage", False) or not weight.is_contiguous()
               or weight.shape != q.shape or weight.device != q.device or weight.dtype != q.dtype
               for weight in (q, k, v)):
            return
        # The packed uploader puts ordinary Q, K and V rows back-to-back.
        # Only span the weights after verifying their shared allocation and offsets.
        storage = q.untyped_storage().data_ptr()
        if (k.untyped_storage().data_ptr() == v.untyped_storage().data_ptr() == storage
                and k.storage_offset() == q.storage_offset() + q.numel()
                and v.storage_offset() == k.storage_offset() + k.numel()):
            self.qkv_weight = q.detach().as_strided((3 * q.shape[0], q.shape[1]), q.stride())

    def __call__(self, attn, hidden_states, encoder_hidden_states=None,
                 attention_mask=None, image_rotary_emb=None):
        import torch
        from diffusers.models.attention_dispatch import dispatch_attention_fn
        encoder = hidden_states if encoder_hidden_states is None else encoder_hidden_states
        if self.qkv_weight is not None and encoder_hidden_states is None:
            from torch.nn.functional import linear
            q, k, v = linear(hidden_states, self.qkv_weight).chunk(3, dim=2)
            query = q.unflatten(2, (attn.heads, -1)).transpose(1, 2)
            key = k.unflatten(2, (attn.heads, -1)).transpose(1, 2)
            value = v.unflatten(2, (attn.heads, -1)).transpose(1, 2)
        else:
            query = attn.to_q(hidden_states).unflatten(2, (attn.heads, -1)).transpose(1, 2)
            if self.cache is not None and encoder_hidden_states is not None and image_rotary_emb is None:
                key, value = self.cache.cross_attention_kv(attn, encoder, _project_kv)
            else:
                key, value = _project_kv(attn, encoder)
        fused = (self.fused.rms_rope(query, key, attn.norm_q, attn.norm_k, image_rotary_emb)
                 if self.fused is not None and image_rotary_emb is not None else None)
        if fused is not None:
            query, key = fused
        else:
            query, key = attn.norm_q(query), attn.norm_k(key)
            if image_rotary_emb is not None:
                query, key = self.rotate_pair(query, key, image_rotary_emb)
        key_repeats, value_repeats = query.size(3) // key.size(3), query.size(3) // value.size(3)
        if key_repeats != 1:
            key = key.repeat_interleave(key_repeats, dim=3)
        if value_repeats != 1:
            value = value.repeat_interleave(value_repeats, dim=3)
        if self.attention is not None:
            result = self.attention(query, key, value, attention_mask).transpose(1, 2)
        else:
            # PyTorch's fused BF16 self-attention avoids quantizing character LoRAs.
            # FlexAttention is efficient inside a compiled block; an eager fallback uses SDPA.
            use_flex = (self.compiled_lora_attention and torch.compiler.is_compiling()
                        and encoder_hidden_states is None and attention_mask is None
                        and query.dtype == torch.bfloat16 and query.shape[-1] in (64, 128))
            result = dispatch_attention_fn(query.transpose(1, 2), key.transpose(1, 2), value.transpose(1, 2),
                                           attn_mask=attention_mask, dropout_p=0.0, is_causal=False,
                                           backend="flex" if use_flex else None)
        result = result.flatten(2, 3).type_as(query)
        return attn.to_out[1](attn.to_out[0](result))
