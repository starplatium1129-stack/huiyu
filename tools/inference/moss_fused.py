"""Optional eager inference kernels for MOSS SiTU and rotary embeddings."""
import subprocess

import torch
import triton
import triton.language as tl
from triton.errors import TritonError
from triton.language.extra import libdevice


def _missing_kernel(error):
    return isinstance(error, (TritonError, FileNotFoundError, subprocess.CalledProcessError)) or any(
        s in str(error).lower() for s in ("c compiler", "failed to compile", "cannot find ptxas"))


@triton.jit
def _rope_kernel(Q, K, ROPE, OQ, OK, HEADS: tl.constexpr, DIM: tl.constexpr, RSTRIDE: tl.constexpr):
    token = tl.program_id(0)
    head = tl.program_id(1)
    col = tl.arange(0, DIM)
    base = (token * HEADS + head) * DIM
    partner = base + (col ^ (DIM // 2))
    sin = tl.load(ROPE + token * RSTRIDE + col).to(tl.float32)
    cos = tl.load(ROPE + token * RSTRIDE + DIM + col).to(tl.float32)
    signed_sin = tl.where(col < DIM // 2, -sin, sin)
    dtype: tl.constexpr = OQ.dtype.element_ty
    q0 = (tl.load(Q + base + col).to(tl.float32) * cos).to(dtype).to(tl.float32)
    q1 = (tl.load(Q + partner).to(tl.float32) * signed_sin).to(dtype).to(tl.float32)
    k0 = (tl.load(K + base + col).to(tl.float32) * cos).to(dtype).to(tl.float32)
    k1 = (tl.load(K + partner).to(tl.float32) * signed_sin).to(dtype).to(tl.float32)
    tl.store(OQ + base + col, q0 + q1)
    tl.store(OK + base + col, k0 + k1)


class FusedRoPE:
    def __init__(self, eager):
        self.eager = eager
        self.enabled = True
        self.calls = 0

    def __call__(self, q, k, rope):
        if (not torch.compiler.is_compiling() and self.enabled and torch.is_inference_mode_enabled()
                and q.is_cuda and q.dtype == k.dtype == rope.dtype == torch.bfloat16
                and q.is_contiguous() and k.is_contiguous() and q.shape == k.shape and q.shape[0] == 1
                and q.shape[-1] == 128 and rope.shape == (1, q.shape[1], 1, 256) and rope.stride(-1) == 1):
            _, tokens, heads, dim = q.shape
            oq, ok = torch.empty_like(q), torch.empty_like(k)
            try:
                _rope_kernel[(tokens, heads)](q, k, rope, oq, ok, heads, dim, rope.stride(1),
                                               enable_fp_fusion=False)
            except (TritonError, FileNotFoundError, subprocess.CalledProcessError, RuntimeError) as error:
                if not _missing_kernel(error):
                    raise
                self.enabled = False
                del oq, ok
            else:
                self.calls += 1
                return oq, ok
        return self.eager(q, rope), self.eager(k, rope)


@triton.jit
def _situ_kernel(HIDDEN, GATE, OUT, WIDTH: tl.constexpr, STRIDE: tl.constexpr, BLOCK: tl.constexpr):
    row = tl.program_id(0)
    col = tl.program_id(1) * BLOCK + tl.arange(0, BLOCK)
    offset = row * STRIDE + col
    hidden = tl.load(HIDDEN + offset, mask=col < WIDTH, other=0).to(tl.float32)
    gate = tl.load(GATE + offset, mask=col < WIDTH, other=0).to(tl.float32)
    dtype: tl.constexpr = OUT.dtype.element_ty
    # Round at the same points as the separate BF16 PyTorch operations.
    g = (gate / 4.0).to(dtype).to(tl.float32)
    g = libdevice.tanh(g).to(dtype).to(tl.float32)
    g = (4.0 * g).to(dtype).to(tl.float32)
    sigmoid = tl.div_rn(1.0, 1.0 + libdevice.exp(-gate)).to(dtype).to(tl.float32)
    g = (g * sigmoid).to(dtype).to(tl.float32)
    h = (hidden / 25.0).to(dtype).to(tl.float32)
    h = libdevice.tanh(h).to(dtype).to(tl.float32)
    h = (25.0 * h).to(dtype).to(tl.float32)
    tl.store(OUT + row * WIDTH + col, g * h, mask=col < WIDTH)


@triton.jit
def _rms_modulate_kernel(X, W, FACTOR, SHIFT, OUT, STRIDE_X, STRIDE_O,
                         D: tl.constexpr, BLOCK: tl.constexpr):
    row = tl.program_id(0)
    col = tl.arange(0, BLOCK)
    mask = col < D
    x = tl.load(X + row * STRIDE_X + col, mask=mask, other=0.0).to(tl.float32)
    inv_rms = tl.rsqrt(tl.sum(x * x, axis=0) / D + 1e-6)
    w = tl.load(W + col, mask=mask, other=0.0).to(tl.float32)
    dtype: tl.constexpr = OUT.dtype.element_ty
    normed = (x * inv_rms * w).to(dtype).to(tl.float32)
    factor = tl.load(FACTOR + col, mask=mask, other=0.0).to(tl.float32)
    shift = tl.load(SHIFT + col, mask=mask, other=0.0).to(tl.float32)
    prod = (normed * factor).to(dtype).to(tl.float32)
    tl.store(OUT + row * STRIDE_O + col, (prod + shift).to(dtype), mask=mask)


@triton.jit
def _res_gate_rms_modulate_kernel(X, ADD, GATE, W, FACTOR, SHIFT, X_OUT, Y_OUT,
                                  STRIDE_X, STRIDE_A, D: tl.constexpr, BLOCK: tl.constexpr):
    row = tl.program_id(0)
    col = tl.arange(0, BLOCK)
    mask = col < D
    x = tl.load(X + row * STRIDE_X + col, mask=mask, other=0.0).to(tl.float32)
    add = tl.load(ADD + row * STRIDE_A + col, mask=mask, other=0.0).to(tl.float32)
    gate = tl.load(GATE + col, mask=mask, other=0.0).to(tl.float32)
    dtype: tl.constexpr = X_OUT.dtype.element_ty
    x_new = (x + (add * gate).to(dtype).to(tl.float32)).to(dtype)
    tl.store(X_OUT + row * STRIDE_X + col, x_new, mask=mask)
    xf = x_new.to(tl.float32)
    inv_rms = tl.rsqrt(tl.sum(xf * xf, axis=0) / D + 1e-6)
    w = tl.load(W + col, mask=mask, other=0.0).to(tl.float32)
    normed = (xf * inv_rms * w).to(dtype).to(tl.float32)
    factor = tl.load(FACTOR + col, mask=mask, other=0.0).to(tl.float32)
    shift = tl.load(SHIFT + col, mask=mask, other=0.0).to(tl.float32)
    prod = (normed * factor).to(dtype).to(tl.float32)
    tl.store(Y_OUT + row * STRIDE_X + col, (prod + shift).to(dtype), mask=mask)


@triton.jit
def _res_gate_kernel(X, ADD, GATE, X_OUT, STRIDE_X, STRIDE_A, D: tl.constexpr, BLOCK: tl.constexpr):
    row = tl.program_id(0)
    col = tl.arange(0, BLOCK)
    mask = col < D
    x = tl.load(X + row * STRIDE_X + col, mask=mask, other=0.0).to(tl.float32)
    add = tl.load(ADD + row * STRIDE_A + col, mask=mask, other=0.0).to(tl.float32)
    gate = tl.load(GATE + col, mask=mask, other=0.0).to(tl.float32)
    dtype: tl.constexpr = X_OUT.dtype.element_ty
    tl.store(X_OUT + row * STRIDE_X + col, (x + (add * gate).to(dtype).to(tl.float32)).to(dtype), mask=mask)


@triton.jit
def _qkv_qk_norm_rope_nhd_kernel(QKV, QW, KW, ROPE, OQ, OK,
                                 STRIDE_QKV, STRIDE_R,
                                 HEADS: tl.constexpr, DIM: tl.constexpr):
    token = tl.program_id(0)
    head = tl.program_id(1)
    col = tl.arange(0, DIM)
    D_MODEL: tl.constexpr = HEADS * DIM
    row_base = token * STRIDE_QKV + head * DIM
    out_base = (token * HEADS + head) * DIM
    dtype: tl.constexpr = OQ.dtype.element_ty

    q = tl.load(QKV + row_base + col).to(tl.float32)
    k = tl.load(QKV + row_base + D_MODEL + col).to(tl.float32)
    qw = tl.load(QW + col).to(tl.float32)
    kw = tl.load(KW + col).to(tl.float32)
    q_norm = (q * tl.rsqrt(tl.sum(q * q, axis=0) / DIM + 1e-6) * qw).to(dtype).to(tl.float32)
    k_norm = (k * tl.rsqrt(tl.sum(k * k, axis=0) / DIM + 1e-6) * kw).to(dtype).to(tl.float32)

    sin = tl.load(ROPE + token * STRIDE_R + col).to(tl.float32)
    cos = tl.load(ROPE + token * STRIDE_R + DIM + col).to(tl.float32)
    signed_sin = tl.where(col < DIM // 2, -sin, sin)
    partner_idx = col ^ (DIM // 2)
    q_partner = tl.gather(q_norm, partner_idx, 0)
    k_partner = tl.gather(k_norm, partner_idx, 0)

    oq = (q_norm * cos).to(dtype).to(tl.float32) + (q_partner * signed_sin).to(dtype).to(tl.float32)
    ok = (k_norm * cos).to(dtype).to(tl.float32) + (k_partner * signed_sin).to(dtype).to(tl.float32)
    tl.store(OQ + out_base + col, oq.to(dtype))
    tl.store(OK + out_base + col, ok.to(dtype))


@triton.jit
def _situ_packed_kernel(UP_GATE, OUT, WIDTH: tl.constexpr, STRIDE: tl.constexpr, BLOCK: tl.constexpr):
    row = tl.program_id(0)
    col = tl.program_id(1) * BLOCK + tl.arange(0, BLOCK)
    mask = col < WIDTH
    base = row * STRIDE
    h = tl.load(UP_GATE + base + col, mask=mask, other=0.0).to(tl.float32)
    g = tl.load(UP_GATE + base + WIDTH + col, mask=mask, other=0.0).to(tl.float32)
    dtype: tl.constexpr = OUT.dtype.element_ty
    g_val = (4.0 * libdevice.tanh((g / 4.0).to(dtype).to(tl.float32)).to(dtype).to(tl.float32)).to(dtype).to(tl.float32)
    sigmoid = tl.div_rn(1.0, 1.0 + libdevice.exp(-g)).to(dtype).to(tl.float32)
    g_val = (g_val * sigmoid).to(dtype).to(tl.float32)
    h_val = (25.0 * libdevice.tanh((h / 25.0).to(dtype).to(tl.float32)).to(dtype).to(tl.float32)).to(dtype).to(tl.float32)
    tl.store(OUT + row * WIDTH + col, (g_val * h_val).to(dtype), mask=mask)


class FusedBlockOps:
    """Task-independent fused Triton helpers for eager single-image BF16 MOSS blocks."""
    def __init__(self):
        self.enabled = True
        self.rope_calls = 0
        self.situ_calls = 0

    def can_fuse(self, x, rope, modulation, heads, proj_dtype):
        if (not self.enabled or torch.compiler.is_compiling() or not torch.is_inference_mode_enabled()
                or not x.is_cuda or x.dtype != torch.bfloat16 or proj_dtype != torch.bfloat16
                or x.ndim != 3 or x.shape[0] != 1 or not x.is_contiguous()
                or x.shape[2] > 4096 or x.shape[2] != heads * 128
                or rope.dtype != torch.bfloat16 or rope.shape != (1, x.shape[1], 1, 256)
                or rope.stride(-1) != 1):
            return False
        return all(m.is_cuda and m.dtype == torch.bfloat16 and m.numel() == x.shape[2] for m in modulation)

    def rms_modulate(self, x, weight, factor, shift, out=None):
        _, seq, dim = x.shape
        if out is None:
            out = torch.empty_like(x)
        block = triton.next_power_of_2(dim)
        try:
            _rms_modulate_kernel[(seq,)](x, weight, factor, shift, out, x.stride(1), out.stride(1),
                                         dim, block, num_warps=8, enable_fp_fusion=False)
        except (TritonError, FileNotFoundError, subprocess.CalledProcessError, RuntimeError) as exc:
            if not _missing_kernel(exc):
                raise
            self.enabled = False
            return None
        return out

    def qkv_qk_norm_rope_nhd(self, qkv, q_weight, k_weight, rope, heads, oq=None, ok=None):
        _, seq, _ = qkv.shape
        dim = 128
        if oq is None:
            oq = torch.empty((1, seq, heads, dim), device=qkv.device, dtype=qkv.dtype)
        if ok is None:
            ok = torch.empty((1, seq, heads, dim), device=qkv.device, dtype=qkv.dtype)
        try:
            _qkv_qk_norm_rope_nhd_kernel[(seq, heads)](
                qkv, q_weight, k_weight, rope, oq, ok,
                qkv.stride(1), rope.stride(1), heads, dim, num_warps=4, enable_fp_fusion=False)
        except (TritonError, FileNotFoundError, subprocess.CalledProcessError, RuntimeError) as exc:
            if not _missing_kernel(exc):
                raise
            self.enabled = False
            return None
        self.rope_calls += 1
        d_model = heads * dim
        ov = qkv[:, :, 2 * d_model:].view(1, seq, heads, dim)
        return oq, ok, ov

    def residual_gate_rms_modulate(self, x, add, gate, weight, factor, shift, x_out=None, y_out=None):
        _, seq, dim = x.shape
        if x_out is None:
            x_out = torch.empty_like(x)
        if y_out is None:
            y_out = torch.empty_like(x)
        block = triton.next_power_of_2(dim)
        try:
            _res_gate_rms_modulate_kernel[(seq,)](
                x, add, gate, weight, factor, shift, x_out, y_out,
                x.stride(1), add.stride(1), dim, block, num_warps=8, enable_fp_fusion=False)
        except (TritonError, FileNotFoundError, subprocess.CalledProcessError, RuntimeError) as exc:
            if not _missing_kernel(exc):
                raise
            self.enabled = False
            return None
        return x_out, y_out

    def residual_gate(self, x, add, gate, x_out=None):
        _, seq, dim = x.shape
        if x_out is None:
            x_out = torch.empty_like(x)
        block = triton.next_power_of_2(dim)
        try:
            _res_gate_kernel[(seq,)](x, add, gate, x_out, x.stride(1), add.stride(1),
                                     dim, block, num_warps=8, enable_fp_fusion=False)
        except (TritonError, FileNotFoundError, subprocess.CalledProcessError, RuntimeError) as exc:
            if not _missing_kernel(exc):
                raise
            self.enabled = False
            return None
        return x_out

    def situ_packed(self, up_gate, out=None):
        _, seq, total = up_gate.shape
        width = total // 2
        if out is None:
            out = torch.empty((1, seq, width), device=up_gate.device, dtype=up_gate.dtype)
        try:
            _situ_packed_kernel[(seq, triton.cdiv(width, 1024))](
                up_gate, out, width, up_gate.stride(1), 1024, num_warps=8, enable_fp_fusion=False)
        except (TritonError, FileNotFoundError, subprocess.CalledProcessError, RuntimeError) as exc:
            if not _missing_kernel(exc):
                raise
            self.enabled = False
            return None
        self.situ_calls += 1
        return out


class FusedSiTU:
    def __init__(self, eager):
        self.eager = eager
        self.enabled = True
        self.calls = 0

    def __call__(self, hidden, gate):
        # The compiled-block mode already fuses pointwise operations. Only the
        # eager, single-image BF16 path uses this kernel; no autograd mutation.
        if (torch.compiler.is_compiling() or not self.enabled or not torch.is_inference_mode_enabled()
                or not hidden.is_cuda or hidden.dtype != torch.bfloat16 or hidden.ndim != 3
                or hidden.shape[0] != 1 or hidden.stride(-1) != 1 or gate.stride() != hidden.stride()):
            return self.eager(hidden, gate)
        rows, width = hidden.shape[1:]
        output = torch.empty(hidden.shape, dtype=hidden.dtype, device=hidden.device)
        try:
            _situ_kernel[(rows, triton.cdiv(width, 512))](hidden, gate, output, width, hidden.stride(1), 512,
                                                          enable_fp_fusion=False)
        except (TritonError, FileNotFoundError, subprocess.CalledProcessError, RuntimeError) as exc:
            if not _missing_kernel(exc):
                raise
            self.enabled = False
        else:
            self.calls += 1
            return output
        del output
        return self.eager(hidden, gate)
