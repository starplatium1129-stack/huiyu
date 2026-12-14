#!/usr/bin/env python3
"""Offline exporter for zero-Python Japanese GPT-SoVITS v2Pro / v2ProPlus.

Exports:
  Shared base directory (--base-out):
    - cnhubert.onnx       : wav16k [1, N] -> ssl_content [1, 768, T_ssl]
    - sv_eres2net.onnx    : fbank [1, T, 80] -> sv_emb [1, 20480]
    - base.manifest.json  : SHA-256 and byte-size integrity manifest

  Per-character voice directory (--voice-out):
    - sovits_latent.onnx  : ssl_content [1, 768, T_ssl] -> prompt_semantic [1, T_sem]
    - sovits_ref_ge.onnx  : refer_spec [1, 1025, T_spec], sv_emb [1, 20480] -> ge [1, 1024, 1]
    - t2s_text_embed.onnx : phoneme_ids [1, P] -> x_pos [1, P, 512] (Japanese zero-BERT baked)
    - t2s_audio_embed.onnx: y_tokens [1, L], start_pos [1] -> y_pos [1, L, 512]
    - t2s_transformer.onnx: hidden [1, T_q, 512], attn_mask [1, 1, T_q, T_past+T_q],
                            k_cache [24, 1, 16, T_past, 32], v_cache [24, 1, 16, T_past, 32]
                            -> logits [1, 1025], k_cache_out, v_cache_out
    - sovits_decode.onnx  : codes [1, 1, T_sem], text [1, P_text], ge [1, 1024, 1],
                            noise [1, 192, T_out], out_len [1] -> audio [N_samples]
    - voice.manifest.json : SHA-256, version, sampling rate, and source fingerprints
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import sys
import time

import numpy as np
import torch
from torch import nn
import torch.nn.functional as F
from torch.onnx._internal import onnx_proto_utils as _opu


# Allow legacy TorchScript ONNX export in PyTorch 2.7 without installing the `onnx` pip package
# whenever there are no custom onnxscript function opsets.
_ORIG_ADD_ONNXSCRIPT_FN = _opu._add_onnxscript_fn


def _passthrough_add_onnxscript_fn(model_bytes: bytes, custom_opsets):
    if not custom_opsets:
        return model_bytes
    return _ORIG_ADD_ONNXSCRIPT_FN(model_bytes, custom_opsets)


_opu._add_onnxscript_fn = _passthrough_add_onnxscript_fn


def sha256_file(path: Path) -> tuple[int, str]:
    h = hashlib.sha256()
    total = 0
    with path.open("rb") as f:
        while True:
            chunk = f.read(1024 * 1024)
            if not chunk:
                break
            total += len(chunk)
            h.update(chunk)
    return total, h.hexdigest()


def export_onnx(
    module: nn.Module,
    args: tuple,
    out_path: Path,
    input_names: list[str],
    output_names: list[str],
    dynamic_axes: dict[str, dict[int, str]],
    opset: int = 17,
) -> None:
    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = out_path.with_suffix(out_path.suffix + ".tmp")
    with torch.no_grad():
        torch.onnx.export(
            module,
            args,
            str(tmp_path),
            input_names=input_names,
            output_names=output_names,
            dynamic_axes=dynamic_axes,
            opset_version=opset,
            do_constant_folding=True,
            dynamo=False,
        )
    os.replace(tmp_path, out_path)


def verify_ort(
    out_path: Path,
    feeds: dict[str, np.ndarray],
    expected: list[np.ndarray],
    atol: float = 1e-3,
    label: str = "",
) -> None:
    import onnxruntime as ort

    sess = ort.InferenceSession(str(out_path), providers=["CPUExecutionProvider"])
    actual = sess.run(None, feeds)
    assert len(actual) == len(expected), f"{label}: output count mismatch"
    for i, (a, e) in enumerate(zip(actual, expected)):
        assert a.shape == e.shape, f"{label}[{i}]: shape {a.shape} != {e.shape}"
        if np.issubdtype(e.dtype, np.integer):
            diff = int(np.max(np.abs(a.astype(np.int64) - e.astype(np.int64))))
            print(f"  [verify] {label}[{i}] shape={a.shape} max_int_diff={diff}")
            if diff != 0:
                raise RuntimeError(f"{label}[{i}] integer mismatch: {diff}")
        else:
            diff = float(np.max(np.abs(a.astype(np.float32) - e.astype(np.float32))))
            mean_diff = float(np.mean(np.abs(a.astype(np.float32) - e.astype(np.float32))))
            print(f"  [verify] {label}[{i}] shape={a.shape} max_diff={diff:.6g} mean_diff={mean_diff:.6g}")
            if diff > atol:
                raise RuntimeError(f"{label}[{i}] exceeded atol={atol}: max_diff={diff}")


class CNHubertWrapper(nn.Module):
    def __init__(self, hubert_model: nn.Module):
        super().__init__()
        self.model = hubert_model

    def forward(self, wav16k: torch.Tensor) -> torch.Tensor:
        return self.model(wav16k)["last_hidden_state"].transpose(1, 2)


class ERes2NetV2Wrapper(nn.Module):
    def __init__(self, model: nn.Module):
        super().__init__()
        self.model = model

    def forward(self, fbank: torch.Tensor) -> torch.Tensor:
        return self.model.forward3(fbank)


class SoVitsLatentWrapper(nn.Module):
    def __init__(self, vq_model: nn.Module):
        super().__init__()
        self.ssl_proj = vq_model.ssl_proj
        self.quantizer = vq_model.quantizer

    def forward(self, ssl_content: torch.Tensor) -> torch.Tensor:
        ssl = self.ssl_proj(ssl_content)
        _, codes, _, _ = self.quantizer(ssl)
        # codes.transpose(0, 1) has shape [1, 1, T_sem]; return [1, T_sem]
        return codes.transpose(0, 1)[0, 0].unsqueeze(0)


class SoVitsRefGeWrapper(nn.Module):
    def __init__(self, vq_model: nn.Module):
        super().__init__()
        self.ref_enc = vq_model.ref_enc
        self.is_v2pro = bool(getattr(vq_model, "is_v2pro", False))
        self.sv_emb = getattr(vq_model, "sv_emb", None)
        self.prelu = getattr(vq_model, "prelu", None)

    def forward(self, refer_spec: torch.Tensor, sv_emb: torch.Tensor) -> torch.Tensor:
        refer_mask = torch.ones((refer_spec.shape[0], 1, refer_spec.shape[2]), dtype=refer_spec.dtype)
        ge = self.ref_enc(refer_spec[:, :704, :] * refer_mask, refer_mask)
        if self.is_v2pro:
            sv = self.sv_emb(sv_emb)
            ge = ge + sv.unsqueeze(-1)
            ge = self.prelu(ge)
        return ge


class SoVitsDecodeWrapper(nn.Module):
    def __init__(self, vq_model: nn.Module):
        super().__init__()
        self.quantizer = vq_model.quantizer
        self.enc_p = vq_model.enc_p
        self.flow = vq_model.flow
        self.dec = vq_model.dec
        self.is_v2pro = bool(getattr(vq_model, "is_v2pro", False))
        self.ge_to512 = getattr(vq_model, "ge_to512", None)
        self.semantic_frame_rate = getattr(vq_model, "semantic_frame_rate", "25hz")

    def forward(
        self,
        codes: torch.Tensor,
        text: torch.Tensor,
        ge: torch.Tensor,
        noise: torch.Tensor,
        out_len: torch.Tensor,
    ) -> torch.Tensor:
        quantized = self.quantizer.decode(codes)
        if self.semantic_frame_rate == "25hz":
            quantized = F.interpolate(quantized, scale_factor=2.0, mode="nearest")

        y_len = quantized.shape[2]
        y_mask = torch.ones((1, 1, y_len), dtype=quantized.dtype)
        text_mask = torch.ones((1, 1, text.shape[1]), dtype=quantized.dtype)

        ge_enc = self.ge_to512(ge.transpose(2, 1)).transpose(2, 1) if self.is_v2pro else ge

        y = self.enc_p.ssl_proj(quantized * y_mask) * y_mask
        y = self.enc_p.encoder_ssl(y * y_mask, y_mask)
        t = self.enc_p.text_embedding(text).transpose(1, 2)
        t = self.enc_p.encoder_text(t * text_mask, text_mask)
        y = self.enc_p.mrte(y, y_mask, t, text_mask, ge_enc)
        y = self.enc_p.encoder2(y * y_mask, y_mask)

        # Support dynamic speed via out_len ([1] int64). When out_len == y.shape[2],
        # align_corners=False linear interpolation is an exact identity.
        target_t = out_len[0]
        y = F.interpolate(y, size=(target_t,), mode="linear", align_corners=False)
        y_mask_out = torch.ones((1, 1, target_t), dtype=y.dtype)

        stats = self.enc_p.proj(y) * y_mask_out
        m_p, logs_p = torch.split(stats, self.enc_p.out_channels, dim=1)
        z_p = m_p + noise * torch.exp(logs_p)
        z = self.flow(z_p, y_mask_out, g=ge, reverse=True)
        o = self.dec(z * y_mask_out, g=ge)
        return o[0, 0]


class T2STextEmbedWrapper(nn.Module):
    """Japanese zero-BERT text embedding: ar_text_embedding(x) + bert_proj.bias + ar_text_position."""

    def __init__(self, t2s_model: nn.Module, max_len: int = 2048):
        super().__init__()
        self.word_embeddings = t2s_model.ar_text_embedding.word_embeddings
        self.register_buffer("bert_bias", t2s_model.bert_proj.bias.detach().clone())
        self.x_scale = float(t2s_model.ar_text_position.x_scale)
        self.register_buffer("alpha", t2s_model.ar_text_position.alpha.detach().clone())
        # Precompute sinusoidal PE up to max_len
        t2s_model.ar_text_position.extend_pe(torch.zeros(1, max_len, t2s_model.embedding_dim))
        self.register_buffer("pe", t2s_model.ar_text_position.pe[:, :max_len].detach().clone())

    def forward(self, phoneme_ids: torch.Tensor) -> torch.Tensor:
        x = self.word_embeddings(phoneme_ids) + self.bert_bias
        seq_len = phoneme_ids.shape[1]
        return x * self.x_scale + self.alpha * self.pe[:, :seq_len]


class T2SAudioEmbedWrapper(nn.Module):
    """Audio semantic token embedding with start_pos offset for both prefill and decode steps."""

    def __init__(self, t2s_model: nn.Module, max_len: int = 4096):
        super().__init__()
        self.word_embeddings = t2s_model.ar_audio_embedding.word_embeddings
        self.x_scale = float(t2s_model.ar_audio_position.x_scale)
        self.register_buffer("alpha", t2s_model.ar_audio_position.alpha.detach().clone())
        t2s_model.ar_audio_position.extend_pe(torch.zeros(1, max_len, t2s_model.embedding_dim))
        self.register_buffer("pe", t2s_model.ar_audio_position.pe[:, :max_len].detach().clone())

    def forward(self, y_tokens: torch.Tensor, start_pos: torch.Tensor) -> torch.Tensor:
        y = self.word_embeddings(y_tokens)
        seq_len = y_tokens.shape[1]
        positions = start_pos[0] + torch.arange(seq_len, dtype=torch.long)
        pe_slice = self.pe[0].index_select(0, positions).unsqueeze(0)
        return y * self.x_scale + self.alpha * pe_slice


MAX_T2S_SEQ = 1024
PREFILL_BUCKET = 512


def _extract_t2s_layers(t2s_model: nn.Module, dtype: torch.dtype) -> nn.ModuleList:
    layers = nn.ModuleList()
    for i in range(int(t2s_model.num_layers)):
        src = t2s_model.h.layers[i]
        layer = nn.Module()
        layer.qkv_w = nn.Parameter(src.self_attn.in_proj_weight.detach().to(dtype).clone(), requires_grad=False)
        layer.qkv_b = nn.Parameter(src.self_attn.in_proj_bias.detach().to(dtype).clone(), requires_grad=False)
        layer.out_w = nn.Parameter(src.self_attn.out_proj.weight.detach().to(dtype).clone(), requires_grad=False)
        layer.out_b = nn.Parameter(src.self_attn.out_proj.bias.detach().to(dtype).clone(), requires_grad=False)
        layer.norm1_w = nn.Parameter(src.norm1.weight.detach().float().clone(), requires_grad=False)
        layer.norm1_b = nn.Parameter(src.norm1.bias.detach().float().clone(), requires_grad=False)
        layer.norm1_eps = float(src.norm1.eps)
        layer.w1 = nn.Parameter(src.linear1.weight.detach().to(dtype).clone(), requires_grad=False)
        layer.b1 = nn.Parameter(src.linear1.bias.detach().to(dtype).clone(), requires_grad=False)
        layer.w2 = nn.Parameter(src.linear2.weight.detach().to(dtype).clone(), requires_grad=False)
        layer.b2 = nn.Parameter(src.linear2.bias.detach().to(dtype).clone(), requires_grad=False)
        layer.norm2_w = nn.Parameter(src.norm2.weight.detach().float().clone(), requires_grad=False)
        layer.norm2_b = nn.Parameter(src.norm2.bias.detach().float().clone(), requires_grad=False)
        layer.norm2_eps = float(src.norm2.eps)
        layers.append(layer)
    return layers


class T2SPrefillStatic(nn.Module):
    """Static-shape FP16 T2S prefill (seq=PREFILL_BUCKET) outputting static MAX_T2S_SEQ FP16 KV caches."""

    def __init__(self, t2s_model: nn.Module, prefill_len: int = PREFILL_BUCKET, max_seq: int = MAX_T2S_SEQ):
        super().__init__()
        self.num_layers = int(t2s_model.num_layers)
        self.num_heads = int(t2s_model.num_head)
        self.hidden_dim = int(t2s_model.model_dim)
        self.head_dim = self.hidden_dim // self.num_heads
        self.prefill_len = prefill_len
        self.max_seq = max_seq
        self.scale = 1.0 / math.sqrt(float(self.head_dim))
        self.layers = _extract_t2s_layers(t2s_model, torch.float16)
        self.predict_w = nn.Parameter(t2s_model.ar_predict_layer.weight.detach().float().clone(), requires_grad=False)
        self.predict_b = nn.Parameter(t2s_model.ar_predict_layer.bias.detach().float().clone(), requires_grad=False) if t2s_model.ar_predict_layer.bias is not None else None

    def forward(
        self,
        hidden: torch.Tensor,
        attn_mask: torch.Tensor,
        last_pos: torch.Tensor,
    ) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor]:
        # hidden: [1, PREFILL_BUCKET, 512] float32
        # attn_mask: [1, 1, PREFILL_BUCKET, PREFILL_BUCKET] float32 (0.0 valid, -1e9 masked)
        # last_pos: [1] int64 (index of last valid token, i.e., src_len - 1)
        x = hidden.to(torch.float16)
        k_outs = []
        v_outs = []
        pad_tail = self.max_seq - self.prefill_len
        for layer in self.layers:
            qkv = F.linear(x, layer.qkv_w, layer.qkv_b)
            q, k, v = torch.split(qkv, self.hidden_dim, dim=-1)
            q = q.view(1, self.prefill_len, self.num_heads, self.head_dim).transpose(1, 2)
            k = k.view(1, self.prefill_len, self.num_heads, self.head_dim).transpose(1, 2)
            v = v.view(1, self.prefill_len, self.num_heads, self.head_dim).transpose(1, 2)

            k_pad = F.pad(k[0], (0, 0, 0, pad_tail))
            v_pad = F.pad(v[0], (0, 0, 0, pad_tail))
            k_outs.append(k_pad)
            v_outs.append(v_pad)

            scores = torch.matmul(q, k.transpose(-2, -1)).float() * self.scale + attn_mask
            probs = torch.softmax(scores, dim=-1).to(torch.float16)
            attn = torch.matmul(probs, v)
            attn = attn.transpose(1, 2).reshape(1, self.prefill_len, self.hidden_dim)
            attn = F.linear(attn, layer.out_w, layer.out_b)

            x_f = F.layer_norm(
                (x + attn).float(),
                [self.hidden_dim],
                layer.norm1_w,
                layer.norm1_b,
                layer.norm1_eps,
            )
            x_h = x_f.to(torch.float16)
            mlp = F.linear(F.relu(F.linear(x_h, layer.w1, layer.b1)), layer.w2, layer.b2)
            x = F.layer_norm(
                x_f + mlp.float(),
                [self.hidden_dim],
                layer.norm2_w,
                layer.norm2_b,
                layer.norm2_eps,
            ).to(torch.float16)

        last_hidden = x[0].index_select(0, last_pos).float()
        logits = F.linear(last_hidden, self.predict_w, self.predict_b)
        k_out = torch.stack(k_outs, dim=0)
        v_out = torch.stack(v_outs, dim=0)
        return logits, k_out, v_out


class T2SStepStatic(nn.Module):
    """100% static-shape FP16 single-token decode step with MAX_T2S_SEQ static KV cache."""

    def __init__(self, t2s_model: nn.Module, max_seq: int = MAX_T2S_SEQ):
        super().__init__()
        self.num_layers = int(t2s_model.num_layers)
        self.num_heads = int(t2s_model.num_head)
        self.hidden_dim = int(t2s_model.model_dim)
        self.head_dim = self.hidden_dim // self.num_heads
        self.max_seq = max_seq
        self.scale = 1.0 / math.sqrt(float(self.head_dim))
        self.layers = _extract_t2s_layers(t2s_model, torch.float16)
        self.predict_w = nn.Parameter(t2s_model.ar_predict_layer.weight.detach().float().clone(), requires_grad=False)
        self.predict_b = nn.Parameter(t2s_model.ar_predict_layer.bias.detach().float().clone(), requires_grad=False) if t2s_model.ar_predict_layer.bias is not None else None
        self.register_buffer("seq_range", torch.arange(max_seq, dtype=torch.long))

    def forward(
        self,
        hidden: torch.Tensor,
        cache_pos: torch.Tensor,
        k_cache: torch.Tensor,
        v_cache: torch.Tensor,
    ) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor]:
        # hidden: [1, 1, 512] float32
        # cache_pos: [1] int64
        # k_cache, v_cache: [24, 16, MAX_T2S_SEQ, 32] float16
        x = hidden.to(torch.float16)
        pos = cache_pos[0]
        write_mask = (self.seq_range == pos).view(1, self.max_seq, 1)
        attn_bias = torch.where(
            self.seq_range <= pos,
            torch.zeros(self.max_seq, dtype=torch.float32),
            torch.full((self.max_seq,), -1e9, dtype=torch.float32),
        ).view(1, 1, self.max_seq)

        k_outs = []
        v_outs = []
        for i, layer in enumerate(self.layers):
            qkv = F.linear(x, layer.qkv_w, layer.qkv_b)
            q, k, v = torch.split(qkv, self.hidden_dim, dim=-1)
            q = q.view(self.num_heads, 1, self.head_dim)
            k = k.view(self.num_heads, 1, self.head_dim)
            v = v.view(self.num_heads, 1, self.head_dim)

            k_i = torch.where(write_mask, k, k_cache[i])
            v_i = torch.where(write_mask, v, v_cache[i])
            k_outs.append(k_i)
            v_outs.append(v_i)

            scores = torch.matmul(q, k_i.transpose(-2, -1)).float() * self.scale + attn_bias
            probs = torch.softmax(scores, dim=-1).to(torch.float16)
            attn = torch.matmul(probs, v_i).reshape(1, 1, self.hidden_dim)
            attn = F.linear(attn, layer.out_w, layer.out_b)

            x_f = F.layer_norm(
                (x + attn).float(),
                [self.hidden_dim],
                layer.norm1_w,
                layer.norm1_b,
                layer.norm1_eps,
            )
            x_h = x_f.to(torch.float16)
            mlp = F.linear(F.relu(F.linear(x_h, layer.w1, layer.b1)), layer.w2, layer.b2)
            x = F.layer_norm(
                x_f + mlp.float(),
                [self.hidden_dim],
                layer.norm2_w,
                layer.norm2_b,
                layer.norm2_eps,
            ).to(torch.float16)

        logits = F.linear(x[:, 0, :].float(), self.predict_w, self.predict_b)
        k_out = torch.stack(k_outs, dim=0)
        v_out = torch.stack(v_outs, dim=0)
        return logits, k_out, v_out


class T2STransformerUnified(nn.Module):
    """Unified 24-layer T2S Transformer for both prefill (T_past=0) and decode (T_q=1)."""

    def __init__(self, t2s_model: nn.Module):
        super().__init__()
        self.num_layers = int(t2s_model.num_layers)
        self.num_heads = int(t2s_model.num_head)
        self.hidden_dim = int(t2s_model.model_dim)
        self.head_dim = self.hidden_dim // self.num_heads
        self.scale = 1.0 / math.sqrt(float(self.head_dim))
        self.layers = nn.ModuleList()
        for i in range(self.num_layers):
            src = t2s_model.h.layers[i]
            layer = nn.Module()
            layer.qkv_w = nn.Parameter(src.self_attn.in_proj_weight.detach().clone(), requires_grad=False)
            layer.qkv_b = nn.Parameter(src.self_attn.in_proj_bias.detach().clone(), requires_grad=False)
            layer.out_w = nn.Parameter(src.self_attn.out_proj.weight.detach().clone(), requires_grad=False)
            layer.out_b = nn.Parameter(src.self_attn.out_proj.bias.detach().clone(), requires_grad=False)
            layer.norm1_w = nn.Parameter(src.norm1.weight.detach().clone(), requires_grad=False)
            layer.norm1_b = nn.Parameter(src.norm1.bias.detach().clone(), requires_grad=False)
            layer.norm1_eps = float(src.norm1.eps)
            layer.w1 = nn.Parameter(src.linear1.weight.detach().clone(), requires_grad=False)
            layer.b1 = nn.Parameter(src.linear1.bias.detach().clone(), requires_grad=False)
            layer.w2 = nn.Parameter(src.linear2.weight.detach().clone(), requires_grad=False)
            layer.b2 = nn.Parameter(src.linear2.bias.detach().clone(), requires_grad=False)
            layer.norm2_w = nn.Parameter(src.norm2.weight.detach().clone(), requires_grad=False)
            layer.norm2_b = nn.Parameter(src.norm2.bias.detach().clone(), requires_grad=False)
            layer.norm2_eps = float(src.norm2.eps)
            self.layers.append(layer)
        self.ar_predict_layer = t2s_model.ar_predict_layer

    def forward(
        self,
        hidden: torch.Tensor,
        attn_mask: torch.Tensor,
        k_cache: torch.Tensor,
        v_cache: torch.Tensor,
    ) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor]:
        # hidden: [1, T_q, 512]
        # attn_mask: [1, 1, T_q, T_past + T_q] (0.0 for valid, -1e9 for masked)
        # k_cache, v_cache: [24, 1, 16, T_past, 32]
        x = hidden
        q_len = x.shape[1]
        k_outs = []
        v_outs = []
        for i, layer in enumerate(self.layers):
            qkv = F.linear(x, layer.qkv_w, layer.qkv_b)
            q, k, v = torch.split(qkv, self.hidden_dim, dim=-1)
            q = q.view(1, q_len, self.num_heads, self.head_dim).transpose(1, 2)
            k = k.view(1, q_len, self.num_heads, self.head_dim).transpose(1, 2)
            v = v.view(1, q_len, self.num_heads, self.head_dim).transpose(1, 2)

            k_cat = torch.cat([k_cache[i], k], dim=2)
            v_cat = torch.cat([v_cache[i], v], dim=2)
            k_outs.append(k_cat)
            v_outs.append(v_cat)

            scores = torch.matmul(q, k_cat.transpose(-2, -1)) * self.scale + attn_mask
            probs = torch.softmax(scores, dim=-1)
            attn = torch.matmul(probs, v_cat)
            attn = attn.transpose(1, 2).reshape(1, q_len, self.hidden_dim)
            attn = F.linear(attn, layer.out_w, layer.out_b)

            x = F.layer_norm(x + attn, [self.hidden_dim], layer.norm1_w, layer.norm1_b, layer.norm1_eps)
            mlp = F.linear(F.relu(F.linear(x, layer.w1, layer.b1)), layer.w2, layer.b2)
            x = F.layer_norm(x + mlp, [self.hidden_dim], layer.norm2_w, layer.norm2_b, layer.norm2_eps)

        logits = self.ar_predict_layer(x[:, -1, :])
        k_out = torch.stack(k_outs, dim=0)
        v_out = torch.stack(v_outs, dim=0)
        return logits, k_out, v_out


def export_base_models(gsv_source: Path, base_out: Path) -> None:
    print(f"[base] Exporting shared base models into {base_out}")
    os.chdir(gsv_source)
    sys.path.insert(0, str(gsv_source))
    sys.path.insert(0, str(gsv_source / "GPT_SoVITS"))
    sys.path.insert(0, str(gsv_source / "GPT_SoVITS" / "eres2net"))

    from feature_extractor import cnhubert
    from ERes2NetV2 import ERes2NetV2

    hubert_dir = gsv_source / "GPT_SoVITS" / "pretrained_models" / "chinese-hubert-base"
    sv_ckpt = gsv_source / "GPT_SoVITS" / "pretrained_models" / "sv" / "pretrained_eres2netv2w24s4ep4.ckpt"

    cnhubert.cnhubert_base_path = str(hubert_dir)
    ssl_model = cnhubert.get_model().eval().float()
    hubert_wrap = CNHubertWrapper(ssl_model.model).eval()

    dummy_wav = torch.randn(1, 48000, dtype=torch.float32)
    hubert_path = base_out / "cnhubert.onnx"
    t0 = time.perf_counter()
    export_onnx(
        hubert_wrap,
        (dummy_wav,),
        hubert_path,
        input_names=["wav16k"],
        output_names=["ssl_content"],
        dynamic_axes={"wav16k": {1: "wav_len"}, "ssl_content": {2: "ssl_len"}},
    )
    print(f"[base] Exported cnhubert.onnx in {time.perf_counter() - t0:.2f}s")
    with torch.no_grad():
        ref_ssl = hubert_wrap(dummy_wav).numpy()
    verify_ort(hubert_path, {"wav16k": dummy_wav.numpy()}, [ref_ssl], atol=2e-3, label="cnhubert")

    sv_state = torch.load(str(sv_ckpt), map_location="cpu", weights_only=False)
    sv_model = ERes2NetV2(baseWidth=24, scale=4, expansion=4)
    sv_model.load_state_dict(sv_state)
    sv_model.eval().float()
    sv_wrap = ERes2NetV2Wrapper(sv_model).eval()

    dummy_fbank = torch.randn(1, 300, 80, dtype=torch.float32)
    sv_path = base_out / "sv_eres2net.onnx"
    t0 = time.perf_counter()
    export_onnx(
        sv_wrap,
        (dummy_fbank,),
        sv_path,
        input_names=["fbank"],
        output_names=["sv_emb"],
        dynamic_axes={"fbank": {1: "frames"}},
    )
    print(f"[base] Exported sv_eres2net.onnx in {time.perf_counter() - t0:.2f}s")
    with torch.no_grad():
        ref_sv = sv_wrap(dummy_fbank).numpy()
    verify_ort(sv_path, {"fbank": dummy_fbank.numpy()}, [ref_sv], atol=1e-3, label="sv_eres2net")

    files = {}
    for name in ("cnhubert.onnx", "sv_eres2net.onnx"):
        size, digest = sha256_file(base_out / name)
        files[name] = {"bytes": size, "sha256": digest}

    manifest = {
        "schemaVersion": 1,
        "kind": "gsv-native-base",
        "files": files,
    }
    (base_out / "base.manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    print(f"[base] Wrote {base_out / 'base.manifest.json'}")


def export_voice_models(
    gsv_source: Path,
    gpt_path: Path,
    sovits_path: Path,
    voice_out: Path,
    t2s_only: bool = False,
) -> None:
    print(f"[voice] Exporting GPT={gpt_path.name} SoVITS={sovits_path.name} -> {voice_out} (t2s_only={t2s_only})")
    os.chdir(gsv_source)
    sys.path.insert(0, str(gsv_source))
    sys.path.insert(0, str(gsv_source / "GPT_SoVITS"))

    from process_ckpt import load_sovits_new
    from AR.models.t2s_lightning_module import Text2SemanticLightningModule
    from module.models import SynthesizerTrn

    # 1. Load SoVITS v2Pro / v2ProPlus metadata (and weights if not t2s_only)
    dict_s2 = load_sovits_new(str(sovits_path))
    hps = dict_s2["config"]
    model_cfg = hps["model"]
    version = str(model_cfg["version"] if "version" in model_cfg else getattr(model_cfg, "version", "v2"))
    if version not in ("v2Pro", "v2ProPlus"):
        raise ValueError(f"Expected v2Pro or v2ProPlus SoVITS checkpoint, got version={version}")

    # 2. Load T2S
    dict_s1 = torch.load(str(gpt_path), map_location="cpu", weights_only=False)
    t2s_cfg = dict_s1["config"]
    t2s_lit = Text2SemanticLightningModule(t2s_cfg, "****", is_train=False)
    t2s_lit.load_state_dict(dict_s1["weight"])
    t2s_lit.eval().float()
    t2s = t2s_lit.model

    if not t2s_only:
        vq_model = SynthesizerTrn(
            hps["data"]["filter_length"] // 2 + 1,
            hps["train"]["segment_size"] // hps["data"]["hop_length"],
            n_speakers=hps["data"]["n_speakers"],
            **hps["model"],
        )
        vq_model.eval().float()
        if hasattr(vq_model, "enc_q"):
            del vq_model.enc_q
        missing, unexpected = vq_model.load_state_dict(dict_s2["weight"], strict=False)
        print(f"[voice] SoVITS loaded version={version} missing={len(missing)} unexpected={len(unexpected)}")

        # Export sovits_latent.onnx
        latent_wrap = SoVitsLatentWrapper(vq_model).eval()
        dummy_ssl = torch.randn(1, 768, 150, dtype=torch.float32)
        latent_path = voice_out / "sovits_latent.onnx"
        export_onnx(
            latent_wrap,
            (dummy_ssl,),
            latent_path,
            input_names=["ssl_content"],
            output_names=["prompt_semantic"],
            dynamic_axes={"ssl_content": {2: "ssl_len"}, "prompt_semantic": {1: "sem_len"}},
        )
        with torch.no_grad():
            ref_prompt = latent_wrap(dummy_ssl).numpy()
        verify_ort(latent_path, {"ssl_content": dummy_ssl.numpy()}, [ref_prompt], label="sovits_latent")

        # Export sovits_ref_ge.onnx
        ref_ge_wrap = SoVitsRefGeWrapper(vq_model).eval()
        dummy_spec = torch.randn(1, 1025, 220, dtype=torch.float32).abs()
        dummy_sv = torch.randn(1, 20480, dtype=torch.float32)
        ref_ge_path = voice_out / "sovits_ref_ge.onnx"
        export_onnx(
            ref_ge_wrap,
            (dummy_spec, dummy_sv),
            ref_ge_path,
            input_names=["refer_spec", "sv_emb"],
            output_names=["ge"],
            dynamic_axes={"refer_spec": {2: "spec_len"}},
        )
        with torch.no_grad():
            ref_ge = ref_ge_wrap(dummy_spec, dummy_sv).numpy()
        verify_ort(
            ref_ge_path,
            {"refer_spec": dummy_spec.numpy(), "sv_emb": dummy_sv.numpy()},
            [ref_ge],
            atol=1e-3,
            label="sovits_ref_ge",
        )

        # Export sovits_decode.onnx
        decode_wrap = SoVitsDecodeWrapper(vq_model).eval()
        dummy_codes = torch.randint(0, 1024, (1, 1, 40), dtype=torch.long)
        dummy_text = torch.randint(1, 300, (1, 28), dtype=torch.long)
        dummy_ge = torch.from_numpy(ref_ge)
        dummy_noise = torch.randn(1, 192, 80, dtype=torch.float32) * 0.5
        dummy_out_len = torch.tensor([80], dtype=torch.long)
        decode_path = voice_out / "sovits_decode.onnx"
        t0 = time.perf_counter()
        export_onnx(
            decode_wrap,
            (dummy_codes, dummy_text, dummy_ge, dummy_noise, dummy_out_len),
            decode_path,
            input_names=["codes", "text", "ge", "noise", "out_len"],
            output_names=["audio"],
            dynamic_axes={
                "codes": {2: "sem_len"},
                "text": {1: "text_len"},
                "noise": {2: "out_frames"},
                "audio": {0: "audio_len"},
            },
        )
        print(f"[voice] Exported sovits_decode.onnx in {time.perf_counter() - t0:.2f}s")
        with torch.no_grad():
            ref_audio = decode_wrap(dummy_codes, dummy_text, dummy_ge, dummy_noise, dummy_out_len).numpy()
        verify_ort(
            decode_path,
            {
                "codes": dummy_codes.numpy(),
                "text": dummy_text.numpy(),
                "ge": dummy_ge.numpy(),
                "noise": dummy_noise.numpy(),
                "out_len": dummy_out_len.numpy(),
            },
            [ref_audio],
            atol=2e-3,
            label="sovits_decode",
        )

        # Export t2s_text_embed.onnx
        text_emb_wrap = T2STextEmbedWrapper(t2s).eval()
        dummy_ph = torch.randint(1, 300, (1, 45), dtype=torch.long)
        text_emb_path = voice_out / "t2s_text_embed.onnx"
        export_onnx(
            text_emb_wrap,
            (dummy_ph,),
            text_emb_path,
            input_names=["phoneme_ids"],
            output_names=["x_pos"],
            dynamic_axes={"phoneme_ids": {1: "ph_len"}, "x_pos": {1: "ph_len"}},
        )
        with torch.no_grad():
            ref_x_pos = text_emb_wrap(dummy_ph).numpy()
            orig_x = t2s.ar_text_embedding(dummy_ph) + t2s.bert_proj(torch.zeros(1, 45, 1024))
            orig_x = t2s.ar_text_position(orig_x).numpy()
            assert float(np.max(np.abs(ref_x_pos - orig_x))) < 1e-5, "T2S text_embed mismatch vs zero-BERT!"
        verify_ort(text_emb_path, {"phoneme_ids": dummy_ph.numpy()}, [ref_x_pos], atol=1e-4, label="t2s_text_embed")

        # Export t2s_audio_embed.onnx
        audio_emb_wrap = T2SAudioEmbedWrapper(t2s).eval()
        dummy_y = torch.randint(0, 1024, (1, 12), dtype=torch.long)
        dummy_start = torch.tensor([5], dtype=torch.long)
        audio_emb_path = voice_out / "t2s_audio_embed.onnx"
        export_onnx(
            audio_emb_wrap,
            (dummy_y, dummy_start),
            audio_emb_path,
            input_names=["y_tokens", "start_pos"],
            output_names=["y_pos"],
            dynamic_axes={"y_tokens": {1: "y_len"}, "y_pos": {1: "y_len"}},
        )
        with torch.no_grad():
            ref_y_pos = audio_emb_wrap(dummy_y, dummy_start).numpy()
        verify_ort(
            audio_emb_path,
            {"y_tokens": dummy_y.numpy(), "start_pos": dummy_start.numpy()},
            [ref_y_pos],
            atol=1e-4,
            label="t2s_audio_embed",
        )

    # Export static FP16 t2s_prefill.onnx & t2s_step.onnx (100% static shapes for DirectML GPU)
    n_layers = int(t2s.num_layers)
    n_heads = int(t2s.num_head)
    head_dim = int(t2s.model_dim) // n_heads

    pf_wrap = T2SPrefillStatic(t2s, PREFILL_BUCKET, MAX_T2S_SEQ).eval()
    dummy_pf_h = torch.zeros(1, PREFILL_BUCKET, 512, dtype=torch.float32)
    dummy_pf_h[:, :12, :] = torch.randn(1, 12, 512, dtype=torch.float32)
    dummy_pf_mask = torch.full((1, 1, PREFILL_BUCKET, PREFILL_BUCKET), -1e9, dtype=torch.float32)
    dummy_pf_mask[:, :, :12, :12] = 0.0
    for pad_r in range(12, PREFILL_BUCKET):
        dummy_pf_mask[0, 0, pad_r, 0] = 0.0
    dummy_last_pos = torch.tensor([11], dtype=torch.long)

    pf_path = voice_out / "t2s_prefill.onnx"
    t0 = time.perf_counter()
    export_onnx(
        pf_wrap,
        (dummy_pf_h, dummy_pf_mask, dummy_last_pos),
        pf_path,
        input_names=["hidden", "attn_mask", "last_pos"],
        output_names=["logits", "k_cache_out", "v_cache_out"],
        dynamic_axes={},
    )
    print(f"[voice] Exported t2s_prefill.onnx in {time.perf_counter() - t0:.2f}s")

    st_wrap = T2SStepStatic(t2s, MAX_T2S_SEQ).eval()
    dummy_st_h = torch.randn(1, 1, 512, dtype=torch.float32)
    dummy_st_pos = torch.tensor([12], dtype=torch.long)
    dummy_kv = torch.zeros(n_layers, n_heads, MAX_T2S_SEQ, head_dim, dtype=torch.float16)
    st_path = voice_out / "t2s_step.onnx"
    t0 = time.perf_counter()
    export_onnx(
        st_wrap,
        (dummy_st_h, dummy_st_pos, dummy_kv, dummy_kv),
        st_path,
        input_names=["hidden", "cache_pos", "k_cache", "v_cache"],
        output_names=["logits", "k_cache_out", "v_cache_out"],
        dynamic_axes={},
    )
    print(f"[voice] Exported t2s_step.onnx in {time.perf_counter() - t0:.2f}s")

    # Numerical verification against FP32 reference & original process_prompt
    with torch.no_grad():
        ref_pf_f16 = [t.numpy() for t in pf_wrap(dummy_pf_h, dummy_pf_mask, dummy_last_pos)]
        verify_ort(
            pf_path,
            {
                "hidden": dummy_pf_h.numpy(),
                "attn_mask": dummy_pf_mask.numpy(),
                "last_pos": dummy_last_pos.numpy(),
            },
            ref_pf_f16,
            atol=5e-2,
            label="t2s_prefill_static",
        )
        bool_mask = torch.zeros(1, n_heads, 12, 12, dtype=torch.bool)
        orig_dec, _, _ = t2s.t2s_transformer.process_prompt(dummy_pf_h[:, :12, :], bool_mask, None)
        orig_logits = t2s.ar_predict_layer(orig_dec[:, -1]).numpy()
        diff_pf_orig = float(np.max(np.abs(orig_logits - ref_pf_f16[0])))
        mean_pf_orig = float(np.mean(np.abs(orig_logits - ref_pf_f16[0])))
        print(f"  [verify] t2s_prefill FP16 vs original FP32 max_diff={diff_pf_orig:.6g} mean_diff={mean_pf_orig:.6g}")
        if diff_pf_orig > 0.15:
            raise RuntimeError(f"T2S prefill FP16 drift too large vs FP32: {diff_pf_orig}")

        # Verify step vs FP32 unified transformer
        tx_fp32 = T2STransformerUnified(t2s).eval()
        empty_k = torch.zeros(n_layers, 1, n_heads, 0, head_dim, dtype=torch.float32)
        empty_v = torch.zeros(n_layers, 1, n_heads, 0, head_dim, dtype=torch.float32)
        _, fp32_k, fp32_v = tx_fp32(
            dummy_pf_h[:, :12, :],
            torch.zeros(1, 1, 12, 12, dtype=torch.float32),
            empty_k,
            empty_v,
        )
        fp32_step_logits, _, _ = tx_fp32(
            dummy_st_h,
            torch.zeros(1, 1, 1, 13, dtype=torch.float32),
            fp32_k,
            fp32_v,
        )
        ref_st_f16 = [
            t.numpy()
            for t in st_wrap(
                dummy_st_h,
                dummy_st_pos,
                torch.from_numpy(ref_pf_f16[1]),
                torch.from_numpy(ref_pf_f16[2]),
            )
        ]
        verify_ort(
            st_path,
            {
                "hidden": dummy_st_h.numpy(),
                "cache_pos": dummy_st_pos.numpy(),
                "k_cache": ref_pf_f16[1],
                "v_cache": ref_pf_f16[2],
            },
            ref_st_f16,
            atol=5e-2,
            label="t2s_step_static",
        )
        diff_st_fp32 = float(np.max(np.abs(fp32_step_logits.numpy() - ref_st_f16[0])))
        mean_st_fp32 = float(np.mean(np.abs(fp32_step_logits.numpy() - ref_st_f16[0])))
        print(f"  [verify] t2s_step FP16 vs FP32 max_diff={diff_st_fp32:.6g} mean_diff={mean_st_fp32:.6g}")
        if diff_st_fp32 > 0.15:
            raise RuntimeError(f"T2S step FP16 drift too large vs FP32: {diff_st_fp32}")

    # Remove superseded dynamic FP32 t2s_transformer.onnx if present to save 290 MB disk.
    legacy_tx = voice_out / "t2s_transformer.onnx"
    if legacy_tx.is_file():
        legacy_tx.unlink()

    files = {}
    for name in (
        "sovits_latent.onnx",
        "sovits_ref_ge.onnx",
        "sovits_decode.onnx",
        "t2s_text_embed.onnx",
        "t2s_audio_embed.onnx",
        "t2s_prefill.onnx",
        "t2s_step.onnx",
    ):
        size, digest = sha256_file(voice_out / name)
        files[name] = {"bytes": size, "sha256": digest}

    gpt_size, gpt_sha = sha256_file(gpt_path)
    s2_size, s2_sha = sha256_file(sovits_path)

    manifest = {
        "schemaVersion": 2,
        "kind": "gsv-native-voice",
        "version": version,
        "samplingRate": int(hps["data"]["sampling_rate"]),
        "hz": 50,
        "maxSec": int(t2s_cfg["data"]["max_sec"]),
        "eosToken": int(t2s_cfg["model"]["EOS"]),
        "numLayers": n_layers,
        "numHeads": n_heads,
        "headDim": head_dim,
        "hiddenDim": int(t2s.model_dim),
        "prefillLen": PREFILL_BUCKET,
        "maxSeq": MAX_T2S_SEQ,
        "kvDtype": "fp16",
        "sources": {
            "gpt": {"fileName": gpt_path.name, "bytes": gpt_size, "sha256": gpt_sha},
            "sovits": {"fileName": sovits_path.name, "bytes": s2_size, "sha256": s2_sha},
        },
        "files": files,
    }
    (voice_out / "voice.manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    print(f"[voice] Wrote {voice_out / 'voice.manifest.json'}")


def main() -> None:
    parser = argparse.ArgumentParser(description="Export GPT-SoVITS v2Pro/v2ProPlus models to ONNX for zero-Python Japanese inference.")
    parser.add_argument("--source", type=Path, required=True, help="Path to GPT-SoVITS repo root")
    parser.add_argument("--base-out", type=Path, help="Output directory for shared base ONNX models (cnhubert + sv_eres2net)")
    parser.add_argument("--gpt", type=Path, help="Path to character T2S .ckpt")
    parser.add_argument("--sovits", type=Path, help="Path to character SoVITS v2Pro/v2ProPlus .pth")
    parser.add_argument("--voice-out", type=Path, help="Output directory for character ONNX models")
    parser.add_argument("--t2s-only", action="store_true", help="Re-export only static FP16 T2S prefill/step graphs")
    args = parser.parse_args()

    if args.base_out:
        export_base_models(args.source.resolve(), args.base_out.resolve())
    if args.gpt or args.sovits or args.voice_out:
        if not (args.gpt and args.sovits and args.voice_out):
            parser.error("--gpt, --sovits, and --voice-out must be provided together")
        export_voice_models(
            args.source.resolve(),
            args.gpt.resolve(),
            args.sovits.resolve(),
            args.voice_out.resolve(),
            t2s_only=args.t2s_only,
        )
    if not args.base_out and not args.voice_out:
        parser.error("Provide --base-out and/or --gpt + --sovits + --voice-out")


if __name__ == "__main__":
    main()
