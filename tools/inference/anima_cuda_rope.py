"""Launch bundled Ada attention kernels on the Anima worker's current CUDA stream."""
import ctypes
from contextlib import contextmanager, ExitStack
from functools import cache
from pathlib import Path

import torch


@cache
def _driver():
    driver = ctypes.WinDLL("nvcuda.dll", winmode=0x800)
    ptr, ptrs = ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p)
    driver.cuModuleLoadData.argtypes = [ptrs, ctypes.c_char_p]
    driver.cuModuleGetFunction.argtypes = [ptrs, ptr, ctypes.c_char_p]
    driver.cuLaunchKernel.argtypes = [ptr] + [ctypes.c_uint] * 7 + [ptr, ptrs, ptrs]
    driver.cuModuleUnload.argtypes = [ptr]
    return driver


def _check(status, operation):
    if status == 2:
        raise torch.OutOfMemoryError(f"{operation}: CUDA out of memory")
    if status:
        raise RuntimeError(f"{operation} returned CUDA driver status {status}")


class _Rotation:
    def __init__(self, driver, function, rms_function, device, fallback):
        self.launch = driver.cuLaunchKernel
        self.function, self.device, self.fallback = function, device, fallback
        self.rms_function = rms_function
        self.stream = torch.cuda.current_stream(device)
        self.calls = self.rms_calls = 0

    def rotate(self, query, key, rope):
        result = self._pair(query, key, rope)
        return self.fallback(query, key, rope) if result is None else result

    def rms_rope(self, query, key, norm_q, norm_k, rope):
        weights = (norm_q.weight, norm_k.weight)
        if (query.numel() < 16 * 128 or query.numel() >= 2**29 or torch.is_autocast_enabled("cuda")
                or any(w.device != self.device or w.dtype != torch.bfloat16
                       or not w.is_contiguous() for w in weights)):
            return None
        return self._pair(query, key, rope, weights, (norm_q.eps, norm_k.eps))

    def _pair(self, query, key, rope, weights=(), eps=()):
        if (torch.is_grad_enabled() or query.ndim != 4 or query.shape[-1] != 128
                or query.device != self.device or key.device != self.device
                or query.dtype != torch.bfloat16 or key.dtype != query.dtype
                or key.shape != query.shape or key.stride() != query.stride()
                or not (query.is_contiguous() or query.transpose(1, 2).is_contiguous())):
            return None
        batch, heads, tokens, _ = query.shape
        cosine, sine = rope
        if (not 0 < batch <= 65535 or not 0 < heads <= 4 * 65535 or not 0 < tokens < 2**31
                or any(type(x) is not torch.Tensor or x.is_neg() for x in (query, key, cosine, sine))
                or any(x.device != self.device or x.dtype != torch.float32
                       or x.shape != (tokens, 128) or not x.is_contiguous() for x in (cosine, sine))
                or torch.cuda.current_stream(self.device).cuda_stream != self.stream.cuda_stream
                or torch.cuda.is_current_stream_capturing()):
            return None
        out_q, out_k = torch.empty_like(query), torch.empty_like(key)
        args = [ctypes.c_void_p(x.data_ptr()) for x in (query, key, cosine, sine, out_q, out_k)]
        args.extend((ctypes.c_int(heads), ctypes.c_int64(query.stride(1)), ctypes.c_int64(query.stride(2))))
        function, heads_per_block = self.function, 4
        if weights:
            function, heads_per_block = self.rms_function, 8
            args.extend(ctypes.c_void_p(w.data_ptr()) for w in weights)
            args.extend(ctypes.c_float(e) for e in eps)
        pointers = (ctypes.c_void_p * len(args))(*(ctypes.addressof(arg) for arg in args))
        groups = (heads + heads_per_block - 1) // heads_per_block
        _check(self.launch(function, tokens, groups, batch, 256, 1, 1, 0,
                           self.stream.cuda_stream, pointers, None), "cuLaunchKernel(anima_rope)")
        self.calls += 1
        self.rms_calls += bool(weights)
        for x in (query, key, cosine, sine, *weights):
            x.record_stream(self.stream)
        return out_q, out_k


def _plain_rms(norm):
    from diffusers.models.normalization import RMSNorm
    return (type(norm) is RMSNorm and not norm.training and norm.bias is None
            and type(norm.weight) is torch.nn.Parameter and norm.weight.shape == (128,) and not norm.weight.is_neg()
            and not norm._forward_hooks and not norm._forward_pre_hooks and "forward" not in vars(norm))


@contextmanager
def use_kernel(transformer, device, processor_type, fallback):
    layers = [b.attn1 for b in transformer.transformer_blocks if type(b.attn1.processor) is processor_type
              and b.attn1.processor.rotate_pair is fallback and b.attn1.processor.fused is None]
    if not layers:
        yield None
        return
    try:
        driver = _driver()
        image = Path(__file__).with_name("anima_rope_sm89.cubin").read_bytes()
    except (OSError, AttributeError):
        yield None
        return
    with torch.cuda.device(device), ExitStack() as resources:
        if torch.cuda.is_current_stream_capturing():
            yield None
            return
        module, function = ctypes.c_void_p(), ctypes.c_void_p()
        status = driver.cuModuleLoadData(ctypes.byref(module), image)
        if status in (200, 209):  # Invalid/unavailable binary on this driver.
            yield None
            return
        _check(status, "cuModuleLoadData(anima_rope)")
        resources.callback(lambda: _check(driver.cuModuleUnload(module), "cuModuleUnload(anima_rope)"))
        status = driver.cuModuleGetFunction(ctypes.byref(function), module, b"huiyu_anima_rope_bf16_v1")
        if status == 500:  # An older module with a different launch signature.
            resources.close()
            yield None
            return
        _check(status, "cuModuleGetFunction(anima_rope)")
        rms_function = ctypes.c_void_p()
        if torch.__version__.split("+")[0] == "2.8.0" and torch.version.cuda == "12.8":
            status = driver.cuModuleGetFunction(ctypes.byref(rms_function), module, b"huiyu_anima_rms_rope_bf16_v1")
            if status == 500:
                rms_function = None
            else:
                _check(status, "cuModuleGetFunction(anima_rms_rope)")
        hooks = torch.nn.modules.module
        use_rms = rms_function and not (hooks._global_forward_hooks or hooks._global_forward_pre_hooks)
        kernel = _Rotation(driver, function, rms_function, device, fallback)
        try:
            for attn in layers:
                attn.processor.rotate_pair = kernel.rotate
                if use_rms and _plain_rms(attn.norm_q) and _plain_rms(attn.norm_k):
                    attn.processor.fused = kernel
            yield kernel
        finally:
            for attn in layers:
                attn.processor.rotate_pair = fallback
                attn.processor.fused = None
            if kernel.calls:
                kernel.stream.synchronize()  # Cancellation can precede image readback.
