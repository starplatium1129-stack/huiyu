#pragma once
#include <cuda_bf16.h>
#include <cuda_runtime.h>
#include <cublas_v2.h>
#include <cmath>
#include <cstdint>
#include <stdexcept>
#include <string>

namespace voxcpm {

using BF16 = __nv_bfloat16;

inline void cudaCheck(cudaError_t err, const char *where) {
    if (err != cudaSuccess) {
        if (err == cudaErrorMemoryAllocation) {
            throw std::runtime_error(std::string("OOM: CUDA memory allocation failed at ") + where);
        }
        throw std::runtime_error(std::string("CUDA error at ") + where + ": " + cudaGetErrorString(err));
    }
}

inline void cublasCheck(cublasStatus_t st, const char *where) {
    if (st != CUBLAS_STATUS_SUCCESS) {
        throw std::runtime_error(std::string("cuBLAS error at ") + where + ": status=" + std::to_string(int(st)));
    }
}

#define CUDA_CHECK(expr) ::voxcpm::cudaCheck((expr), #expr)
#define CUBLAS_CHECK(expr) ::voxcpm::cublasCheck((expr), #expr)

// ============================================================================
// Device reductions
// ============================================================================
template <bool MaxOp = false>
__device__ __forceinline__ float blockReduce(float val) {
    __shared__ float shared[32];
    int lane = threadIdx.x & 31;
    int wid = threadIdx.x >> 5;
    for (int offset = 16; offset > 0; offset >>= 1) {
        float other = __shfl_xor_sync(0xffffffff, val, offset);
        val = MaxOp ? fmaxf(val, other) : (val + other);
    }
    if (lane == 0) shared[wid] = val;
    __syncthreads();
    int numWarps = (blockDim.x + 31) >> 5;
    val = (threadIdx.x < numWarps) ? shared[lane] : (MaxOp ? -1e38f : 0.0f);
    if (wid == 0) {
        for (int offset = 16; offset > 0; offset >>= 1) {
            float other = __shfl_xor_sync(0xffffffff, val, offset);
            val = MaxOp ? fmaxf(val, other) : (val + other);
        }
    }
    if (threadIdx.x == 0) shared[0] = val;
    __syncthreads();
    return shared[0];
}

// ============================================================================
// Basic BF16 / FP32 elementwise kernels
// ============================================================================
__global__ void kRmsNorm(const BF16 *x, const BF16 *w, BF16 *out, int rows, int dim, float eps) {
    int r = blockIdx.x;
    if (r >= rows) return;
    const BF16 *xr = x + size_t(r) * dim;
    BF16 *yr = out + size_t(r) * dim;
    float ss = 0.0f;
    for (int i = threadIdx.x; i < dim; i += blockDim.x) {
        float v = __bfloat162float(xr[i]);
        ss += v * v;
    }
    float inv = rsqrtf(blockReduce<false>(ss) / float(dim) + eps);
    for (int i = threadIdx.x; i < dim; i += blockDim.x) {
        // Match PyTorch MiniCPMRMSNorm: (hidden * rsqrt(var + eps)).to(bf16) * weight
        BF16 normed = __float2bfloat16(__bfloat162float(xr[i]) * inv);
        yr[i] = __float2bfloat16(__bfloat162float(normed) * __bfloat162float(w[i]));
    }
}

__global__ void kAddBias(BF16 *y, const BF16 *bias, int rows, int dim) {
    int idx = blockIdx.x * blockDim.x + threadIdx.x;
    int total = rows * dim;
    if (idx < total) {
        y[idx] = __float2bfloat16(__bfloat162float(y[idx]) + __bfloat162float(bias[idx % dim]));
    }
}

__global__ void kAddScaled(BF16 *dst, const BF16 *src, int n, float scale) {
    int idx = blockIdx.x * blockDim.x + threadIdx.x;
    if (idx < n) {
        dst[idx] = __float2bfloat16(__bfloat162float(dst[idx]) + __bfloat162float(src[idx]) * scale);
    }
}

__global__ void kAddResidual(BF16 *x, const BF16 *delta, int n, float scale) {
    int idx = blockIdx.x * blockDim.x + threadIdx.x;
    if (idx < n) {
        x[idx] = __float2bfloat16(__bfloat162float(x[idx]) + __bfloat162float(delta[idx]) * scale);
    }
}

__global__ void kSwiGLU(const BF16 *gate, const BF16 *up, BF16 *out, int n) {
    int idx = blockIdx.x * blockDim.x + threadIdx.x;
    if (idx < n) {
        float g = __bfloat162float(gate[idx]);
        float sig = 1.0f / (1.0f + expf(-g));
        // SiLU in BF16 * up in BF16
        float silu = __bfloat162float(__float2bfloat16(g * sig));
        out[idx] = __float2bfloat16(silu * __bfloat162float(up[idx]));
    }
}

__global__ void kSiLUInplace(BF16 *x, int n) {
    int idx = blockIdx.x * blockDim.x + threadIdx.x;
    if (idx < n) {
        float g = __bfloat162float(x[idx]);
        x[idx] = __float2bfloat16(g / (1.0f + expf(-g)));
    }
}

__global__ void kFsqTanhRound(BF16 *x, int n, float scale) {
    int idx = blockIdx.x * blockDim.x + threadIdx.x;
    if (idx < n) {
        float v = tanhf(__bfloat162float(x[idx]));
        float q = rintf(v * scale) / scale;
        x[idx] = __float2bfloat16(q);
    }
}

__global__ void kEmbedLookup(const int *tokenIds, const BF16 *embedTable, BF16 *out,
                             int seqLen, int hidden, float scaleEmb) {
    int idx = blockIdx.x * blockDim.x + threadIdx.x;
    if (idx < seqLen * hidden) {
        int t = idx / hidden;
        int d = idx % hidden;
        int tok = tokenIds[t];
        float v = __bfloat162float(embedTable[size_t(tok) * hidden + d]) * scaleEmb;
        out[idx] = __float2bfloat16(v);
    }
}

__global__ void kCombineMasks(const BF16 *textEmb, const BF16 *featEmb,
                              const int *textMask, const int *audioMask,
                              BF16 *out, int seqLen, int hidden) {
    int idx = blockIdx.x * blockDim.x + threadIdx.x;
    if (idx < seqLen * hidden) {
        int t = idx / hidden;
        float v = float(textMask[t]) * __bfloat162float(textEmb[idx]) +
                  float(audioMask[t]) * __bfloat162float(featEmb[idx]);
        out[idx] = __float2bfloat16(v);
    }
}

__global__ void kBuildResidualInputPrefill(const BF16 *encOut, const BF16 *featEmb,
                                           const int *audioMask, BF16 *out2H,
                                           int seqLen, int hidden) {
    int idx = blockIdx.x * blockDim.x + threadIdx.x;
    int total = seqLen * hidden * 2;
    if (idx < total) {
        int t = idx / (hidden * 2);
        int c = idx % (hidden * 2);
        if (c < hidden) {
            out2H[idx] = encOut[t * hidden + c];
        } else {
            float m = float(audioMask[t]);
            out2H[idx] = __float2bfloat16(m * __bfloat162float(featEmb[t * hidden + (c - hidden)]));
        }
    }
}

__global__ void kApplyMaskSelect(const BF16 *fsqOut, const BF16 *encOut,
                                 const int *textMask, const int *audioMask,
                                 BF16 *out, int seqLen, int hidden) {
    int idx = blockIdx.x * blockDim.x + threadIdx.x;
    if (idx < seqLen * hidden) {
        int t = idx / hidden;
        float v = float(audioMask[t]) * __bfloat162float(fsqOut[idx]) +
                  float(textMask[t]) * __bfloat162float(encOut[idx]);
        out[idx] = __float2bfloat16(v);
    }
}

__global__ void kConcat2(const BF16 *a, const BF16 *b, BF16 *out, int nA, int nB) {
    int idx = blockIdx.x * blockDim.x + threadIdx.x;
    if (idx < nA + nB) {
        out[idx] = (idx < nA) ? a[idx] : b[idx - nA];
    }
}

__global__ void kPrependSpecialToken(const BF16 *special, const BF16 *projFeat, BF16 *out,
                                     int T, int patchSize, int hidden) {
    int seqPerPatch = patchSize + 1;
    int idx = blockIdx.x * blockDim.x + threadIdx.x;
    int total = T * seqPerPatch * hidden;
    if (idx < total) {
        int rem = idx / hidden;
        int d = idx % hidden;
        int t = rem / seqPerPatch;
        int p = rem % seqPerPatch;
        if (p == 0) {
            out[idx] = special[d];
        } else {
            out[idx] = projFeat[(t * patchSize + (p - 1)) * hidden + d];
        }
    }
}

__global__ void kExtractCls(const BF16 *encOut, BF16 *clsOut, int T, int patchSize, int hidden) {
    int idx = blockIdx.x * blockDim.x + threadIdx.x;
    if (idx < T * hidden) {
        int t = idx / hidden;
        int d = idx % hidden;
        clsOut[idx] = encOut[t * (patchSize + 1) * hidden + d];
    }
}

__global__ void kBf16ToFp32(const BF16 *src, float *dst, int n) {
    int idx = blockIdx.x * blockDim.x + threadIdx.x;
    if (idx < n) dst[idx] = __bfloat162float(src[idx]);
}

__global__ void kFp32ToBf16(const float *src, BF16 *dst, int n) {
    int idx = blockIdx.x * blockDim.x + threadIdx.x;
    if (idx < n) dst[idx] = __float2bfloat16(src[idx]);
}

// Convert [P, D] BF16 -> [D, P] FP32 (for streaming AudioVAE decode of 1 patch)
__global__ void kPatchBf16PdToFp32Dp(const BF16 *srcPD, float *dstDP, int P, int D) {
    int idx = blockIdx.x * blockDim.x + threadIdx.x;
    if (idx < P * D) {
        int p = idx / D;
        int d = idx % D;
        dstDP[d * P + p] = __bfloat162float(srcPD[p * D + d]);
    }
}

// Assemble DiT input [2, 11, 1024]:
// batch 0: [mu(2x1024), t_emb(1x1024), cond_proj(4x1024), x_proj(4x1024)]
// batch 1: [0(2x1024),  t_emb(1x1024), cond_proj(4x1024), x_proj(4x1024)]
__global__ void kAssembleDitInput(const BF16 *mu2xH, const BF16 *tEmb1xH,
                                  const BF16 *cond4xH, const BF16 *x4xH,
                                  BF16 *out2x11xH, int H) {
    int idx = blockIdx.x * blockDim.x + threadIdx.x;
    int total = 2 * 11 * H;
    if (idx >= total) return;
    int b = idx / (11 * H);
    int rem = idx % (11 * H);
    int tok = rem / H;
    int d = rem % H;
    if (tok < 2) {
        out2x11xH[idx] = (b == 0) ? mu2xH[tok * H + d] : __float2bfloat16(0.0f);
    } else if (tok == 2) {
        out2x11xH[idx] = tEmb1xH[d];
    } else if (tok < 7) {
        out2x11xH[idx] = cond4xH[(tok - 3) * H + d];
    } else {
        out2x11xH[idx] = x4xH[(tok - 7) * H + d];
    }
}

// Extract last 4 tokens from DiT output [2, 11, 1024] -> [8, 1024]
__global__ void kExtractDitTail(const BF16 *dit2x11xH, BF16 *tail8xH, int H) {
    int idx = blockIdx.x * blockDim.x + threadIdx.x;
    if (idx < 8 * H) {
        int b = idx / (4 * H);
        int rem = idx % (4 * H);
        int p = rem / H;
        int d = rem % H;
        tail8xH[idx] = dit2x11xH[(b * 11 + 7 + p) * H + d];
    }
}

// CFG-zero* + Euler update on x[4, 64] (256 BF16 elements, single block!)
// estOut is [2, 4, 64] BF16 (row 0..3 = pos, row 4..7 = neg)
__global__ void kCfgZeroStarEuler(BF16 *x, const BF16 *estOut, const float *dCfgValue, float dt, int n) {
    // n = 256 (patch_size * feat_dim)
    int i = threadIdx.x;
    float pos = (i < n) ? __bfloat162float(estOut[i]) : 0.0f;
    float neg = (i < n) ? __bfloat162float(estOut[n + i]) : 0.0f;
    float dot = blockReduce<false>(pos * neg);
    float normSq = blockReduce<false>(neg * neg);
    float stStar = dot / (normSq + 1e-8f);
    if (i < n) {
        float cfg = *dCfgValue;
        float negScaled = neg * stStar;
        float dphi = negScaled + cfg * (pos - negScaled);
        float xNew = __bfloat162float(x[i]) - dt * dphi;
        x[i] = __float2bfloat16(xNew);
    }
}

__global__ void kStopArgmax(const BF16 *logits2, int *outStopFlag) {
    if (threadIdx.x == 0 && blockIdx.x == 0) {
        float l0 = __bfloat162float(logits2[0]);
        float l1 = __bfloat162float(logits2[1]);
        *outStopFlag = (l1 > l0) ? 1 : 0;
    }
}

__global__ void kIncPos(int *dPos) {
    if (threadIdx.x == 0 && blockIdx.x == 0) {
        *dPos = *dPos + 1;
    }
}

// ============================================================================
// RoPE kernels (FP32 compute matching apply_rotary_pos_emb in minicpm4/model.py)
// ============================================================================
// Prefill RoPE: q [B*S, nHeads * headDim], k [B*S, nKvHeads * headDim], positions 0..S-1
__global__ void kApplyRopePrefill(BF16 *q, BF16 *k, const float *cosTable, const float *sinTable,
                                  int batchSize, int seqLen, int nHeads, int nKvHeads, int headDim) {
    int half = headDim / 2;
    int totalPairs = batchSize * seqLen * (nHeads + nKvHeads) * half;
    int idx = blockIdx.x * blockDim.x + threadIdx.x;
    if (idx >= totalPairs) return;

    int d = idx % half;
    int rem = idx / half;
    int h = rem % (nHeads + nKvHeads);
    rem /= (nHeads + nKvHeads);
    int s = rem % seqLen;
    int b = rem / seqLen;
    int row = b * seqLen + s;

    float c0 = cosTable[s * headDim + d];
    float s0 = sinTable[s * headDim + d];
    float c1 = cosTable[s * headDim + d + half];
    float s1 = sinTable[s * headDim + d + half];

    BF16 *ptr = (h < nHeads)
                    ? (q + size_t(row) * nHeads * headDim + h * headDim)
                    : (k + size_t(row) * nKvHeads * headDim + (h - nHeads) * headDim);
    float x1 = __bfloat162float(ptr[d]);
    float x2 = __bfloat162float(ptr[d + half]);
    ptr[d] = __float2bfloat16(x1 * c0 - x2 * s0);
    ptr[d + half] = __float2bfloat16(x2 * c1 + x1 * s1);
}

// Single-step RoPE + KV cache write (CUDA Graph compatible: reads *dPos!)
// q: [nHeads, headDim], k: [nKvHeads, headDim], v: [nKvHeads, headDim]
// kCache/vCache: [nKvHeads, maxLen, headDim]
__global__ void kRopeAndStoreKvStep(BF16 *q, const BF16 *kIn, const BF16 *vIn,
                                    BF16 *kCache, BF16 *vCache,
                                    const float *cosTable, const float *sinTable,
                                    const int *dPos, int maxLen,
                                    int nHeads, int nKvHeads, int headDim, bool useRope) {
    int pos = *dPos;
    int half = headDim / 2;
    int idx = blockIdx.x * blockDim.x + threadIdx.x;
    int total = (nHeads + nKvHeads) * half;
    if (idx >= total) return;

    int d = idx % half;
    int h = idx / half;

    float c0 = 1.0f, s0 = 0.0f, c1 = 1.0f, s1 = 0.0f;
    if (useRope) {
        c0 = cosTable[pos * headDim + d];
        s0 = sinTable[pos * headDim + d];
        c1 = cosTable[pos * headDim + d + half];
        s1 = sinTable[pos * headDim + d + half];
    }

    if (h < nHeads) {
        if (useRope) {
            BF16 *qp = q + h * headDim;
            float x1 = __bfloat162float(qp[d]);
            float x2 = __bfloat162float(qp[d + half]);
            qp[d] = __float2bfloat16(x1 * c0 - x2 * s0);
            qp[d + half] = __float2bfloat16(x2 * c1 + x1 * s1);
        }
    } else {
        int kh = h - nHeads;
        const BF16 *kp = kIn + kh * headDim;
        const BF16 *vp = vIn + kh * headDim;
        BF16 *kc = kCache + (size_t(kh) * maxLen + pos) * headDim;
        BF16 *vc = vCache + (size_t(kh) * maxLen + pos) * headDim;
        float k1 = __bfloat162float(kp[d]);
        float k2 = __bfloat162float(kp[d + half]);
        if (useRope) {
            kc[d] = __float2bfloat16(k1 * c0 - k2 * s0);
            kc[d + half] = __float2bfloat16(k2 * c1 + k1 * s1);
        } else {
            kc[d] = kp[d];
            kc[d + half] = kp[d + half];
        }
        vc[d] = vp[d];
        vc[d + half] = vp[d + half];
    }
}

// Store prefill K/V [seqLen, nKvHeads, headDim] -> KV cache [nKvHeads, maxLen, headDim]
__global__ void kStoreKvPrefill(const BF16 *kIn, const BF16 *vIn,
                                BF16 *kCache, BF16 *vCache,
                                int seqLen, int maxLen, int nKvHeads, int headDim) {
    int idx = blockIdx.x * blockDim.x + threadIdx.x;
    int total = seqLen * nKvHeads * headDim;
    if (idx >= total) return;
    int d = idx % headDim;
    int rem = idx / headDim;
    int kh = rem % nKvHeads;
    int s = rem / nKvHeads;
    size_t dst = (size_t(kh) * maxLen + s) * headDim + d;
    kCache[dst] = kIn[idx];
    vCache[dst] = vIn[idx];
}

// ============================================================================
// GQA Attention kernels (16 Q heads, 2 KV heads, headDim = 128)
// ============================================================================
// Prefill / bidirectional / causal batched GQA attention:
// q: [B, S, nHeads, D], k/v: [B, S, nKvHeads, D], out: [B, S, nHeads, D]
// Launch: grid(B * S, nHeads), block(128) (1 thread per head dim, online softmax!)
__global__ void kGqaAttentionPrefill(const BF16 *q, const BF16 *k, const BF16 *v, BF16 *out,
                                     int seqLen, int nHeads, int nKvHeads, int headDim, bool isCausal) {
    int row = blockIdx.x;
    int h = blockIdx.y;
    int d = threadIdx.x; // 0..127
    int b = row / seqLen;
    int s = row % seqLen;
    int kvGroup = nHeads / nKvHeads;
    int kh = h / kvGroup;

    const BF16 *qVec = q + (size_t(row) * nHeads + h) * headDim;
    float qVal = __bfloat162float(qVec[d]);
    float scale = rsqrtf(float(headDim));

    int limit = isCausal ? (s + 1) : seqLen;
    float maxScore = -1e38f;
    float denom = 0.0f;
    float acc = 0.0f;

    __shared__ float sDot[4];
    int lane = d & 31;
    int wid = d >> 5;

    for (int t = 0; t < limit; ++t) {
        const BF16 *kVec = k + (size_t(b * seqLen + t) * nKvHeads + kh) * headDim;
        const BF16 *vVec = v + (size_t(b * seqLen + t) * nKvHeads + kh) * headDim;
        float prod = qVal * __bfloat162float(kVec[d]);
        // Warp reduce
        for (int off = 16; off > 0; off >>= 1) prod += __shfl_xor_sync(0xffffffff, prod, off);
        if (lane == 0) sDot[wid] = prod;
        __syncthreads();
        float dot = sDot[0] + sDot[1] + sDot[2] + sDot[3];
        __syncthreads();

        float score = dot * scale;
        float newMax = fmaxf(maxScore, score);
        float alpha = expf(maxScore - newMax);
        float p = expf(score - newMax);
        denom = denom * alpha + p;
        acc = acc * alpha + p * __bfloat162float(vVec[d]);
        maxScore = newMax;
    }

    BF16 *oVec = out + (size_t(row) * nHeads + h) * headDim;
    oVec[d] = __float2bfloat16(acc / denom);
}

// Single-step GQA Decode Attention (CUDA Graph compatible: reads *dPos!)
// q: [nHeads, 128], kCache/vCache: [nKvHeads, maxLen, 128], out: [nHeads, 128]
// Launch: grid(nHeads), block(128) (4 warps per head, parallel across time tiles!)
// Each warp computes a strided subset of timesteps t = wid, wid+4, ..., <= pos, then merges online softmax!
__global__ void kGqaAttentionStep(const BF16 *q, const BF16 *kCache, const BF16 *vCache, BF16 *out,
                                  const int *dPos, int maxLen, int nHeads, int nKvHeads) {
    constexpr int D = 128;
    int h = blockIdx.x;
    int tid = threadIdx.x; // 0..127
    int wid = tid >> 5;    // 0..3 (4 warps)
    int lane = tid & 31;   // 0..31 (each lane handles 4 dims: lane, lane+32, lane+64, lane+96)
    int kvGroup = nHeads / nKvHeads;
    int kh = h / kvGroup;
    int limit = (*dPos) + 1;

    const BF16 *qVec = q + h * D;
    float q0 = __bfloat162float(qVec[lane]);
    float q1 = __bfloat162float(qVec[lane + 32]);
    float q2 = __bfloat162float(qVec[lane + 64]);
    float q3 = __bfloat162float(qVec[lane + 96]);
    constexpr float scale = 0.08838834764831844f; // 1 / sqrt(128)

    const BF16 *kBase = kCache + size_t(kh) * maxLen * D;
    const BF16 *vBase = vCache + size_t(kh) * maxLen * D;

    float m = -1e38f;
    float l = 0.0f;
    float a0 = 0.0f, a1 = 0.0f, a2 = 0.0f, a3 = 0.0f;

    for (int t = wid; t < limit; t += 4) {
        const BF16 *kp = kBase + size_t(t) * D;
        const BF16 *vp = vBase + size_t(t) * D;
        float dot = q0 * __bfloat162float(kp[lane]) +
                    q1 * __bfloat162float(kp[lane + 32]) +
                    q2 * __bfloat162float(kp[lane + 64]) +
                    q3 * __bfloat162float(kp[lane + 96]);
        for (int off = 16; off > 0; off >>= 1) dot += __shfl_xor_sync(0xffffffff, dot, off);
        float score = dot * scale;
        float newM = fmaxf(m, score);
        float alpha = expf(m - newM);
        float p = expf(score - newM);
        l = l * alpha + p;
        a0 = a0 * alpha + p * __bfloat162float(vp[lane]);
        a1 = a1 * alpha + p * __bfloat162float(vp[lane + 32]);
        a2 = a2 * alpha + p * __bfloat162float(vp[lane + 64]);
        a3 = a3 * alpha + p * __bfloat162float(vp[lane + 96]);
        m = newM;
    }

    // Merge 4 warps in shared memory
    __shared__ float sm[4];
    __shared__ float sl[4];
    __shared__ float sa[4][D];
    if (lane == 0) {
        sm[wid] = m;
        sl[wid] = l;
    }
    sa[wid][lane] = a0;
    sa[wid][lane + 32] = a1;
    sa[wid][lane + 64] = a2;
    sa[wid][lane + 96] = a3;
    __syncthreads();

    // Thread tid outputs dim tid
    float gm = fmaxf(fmaxf(sm[0], sm[1]), fmaxf(sm[2], sm[3]));
    float gl = 0.0f;
    float ga = 0.0f;
    #pragma unroll
    for (int w = 0; w < 4; ++w) {
        if (sl[w] > 0.0f) {
            float fac = expf(sm[w] - gm);
            gl += sl[w] * fac;
            ga += sa[w][tid] * fac;
        }
    }
    out[h * D + tid] = __float2bfloat16(ga / gl);
}

// ============================================================================
// High-bandwidth BF16 GEMV kernel for M=1 decode steps (beats cuBLAS for M=1!)
// y[N] = x[K] @ W[N, K]^T (+ bias[N])
// Launch: grid((N + 3) / 4), block(128) -> 4 warps, 1 warp per output row!
// ============================================================================
__global__ void kBf16Gemv(const BF16 *x, const BF16 *w, const BF16 *bias, BF16 *y,
                          int N, int K, float beta, bool addToOut) {
    int row = blockIdx.x * 4 + (threadIdx.x >> 5);
    if (row >= N) return;
    int lane = threadIdx.x & 31;
    const BF16 *wRow = w + size_t(row) * K;

    float sum = 0.0f;
    // Vectorized uint4 (8 BF16 elements = 16 bytes) loads when K % 8 == 0
    int k8 = K >> 3;
    const uint4 *x4 = reinterpret_cast<const uint4 *>(x);
    const uint4 *w4 = reinterpret_cast<const uint4 *>(wRow);
    for (int i = lane; i < k8; i += 32) {
        uint4 xv = x4[i];
        uint4 wv = w4[i];
        const __nv_bfloat162 *xp = reinterpret_cast<const __nv_bfloat162 *>(&xv);
        const __nv_bfloat162 *wp = reinterpret_cast<const __nv_bfloat162 *>(&wv);
        #pragma unroll
        for (int j = 0; j < 4; ++j) {
            float2 xf = __bfloat1622float2(xp[j]);
            float2 wf = __bfloat1622float2(wp[j]);
            sum += xf.x * wf.x + xf.y * wf.y;
        }
    }
    for (int off = 16; off > 0; off >>= 1) sum += __shfl_xor_sync(0xffffffff, sum, off);
    if (lane == 0) {
        if (bias) sum += __bfloat162float(bias[row]);
        if (addToOut) sum = __bfloat162float(y[row]) + sum * beta;
        y[row] = __float2bfloat16(sum);
    }
}

// General BF16 linear via cuBLAS (or fast kBf16Gemv when M == 1 and K % 8 == 0):
// Y[M, N] = X[M, K] @ W[N, K]^T (+ bias[N])
inline void bf16Linear(cublasHandle_t blas, cudaStream_t stream,
                       const BF16 *x, const BF16 *w, const BF16 *bias, BF16 *y,
                       int M, int K, int N, float scale = 1.0f, bool accumulate = false) {
    if (M == 1 && (K & 7) == 0 && (!accumulate || !bias)) {
        int blocks = (N + 3) / 4;
        kBf16Gemv<<<blocks, 128, 0, stream>>>(x, w, bias, y, N, K, scale, accumulate);
        return;
    }
    float alpha = scale;
    float beta = accumulate ? 1.0f : 0.0f;
    // Row-major: Y[M, N] = X[M, K] * W[N, K]^T
    // Col-major: Y^T[N, M] = W^T[K, N]^T * X^T[K, M] = op(W)[N, K] * op(X)[K, M]
    // W stored as [N, K] row-major = [K, N] col-major -> OP_T gives [N, K]
    // X stored as [M, K] row-major = [K, M] col-major -> OP_N gives [K, M]
    // Y stored as [M, N] row-major = [N, M] col-major
    CUBLAS_CHECK(cublasGemmEx(
        blas,
        CUBLAS_OP_T, CUBLAS_OP_N,
        N, M, K,
        &alpha,
        w, CUDA_R_16BF, K,
        x, CUDA_R_16BF, K,
        &beta,
        y, CUDA_R_16BF, N,
        CUBLAS_COMPUTE_32F, CUBLAS_GEMM_DEFAULT));
    if (bias) {
        int total = M * N;
        kAddBias<<<(total + 255) / 256, 256, 0, stream>>>(y, bias, M, N);
    }
}

// ============================================================================
// Fused Low-Bit Dequantization Kernels (Q4_A32 and I8_ROW)
// ============================================================================

// Fused Q4_A32 GEMV for M=1 autoregressive decode (1 warp per output row, 4 warps/block).
// Layout: q4[N, K/2] U8 (low nibble = even col, high nibble = odd col, values 0..15)
//         meta[N, K/32] __nv_bfloat162 (.x = scale, .y = zero_min)
// Each lane processes 1 full group of 32 weights (16 bytes uint4 + 4 bytes bfloat162)!
// Requires K % 32 == 0.
__global__ void kQ4A32Gemv(const BF16 *__restrict__ x,
                           const uint8_t *__restrict__ q4,
                           const __nv_bfloat162 *__restrict__ meta,
                           const BF16 *__restrict__ bias,
                           BF16 *__restrict__ y,
                           int N, int K) {
    int row = blockIdx.x * 4 + (threadIdx.x >> 5);
    if (row >= N) return;
    int lane = threadIdx.x & 31;
    int numGroups = K >> 5;

    const uint4 *qRow = reinterpret_cast<const uint4 *>(q4 + size_t(row) * (K >> 1));
    const __nv_bfloat162 *mRow = meta + size_t(row) * numGroups;

    float sum = 0.0f;
    for (int g = lane; g < numGroups; g += 32) {
        uint4 qv = qRow[g];
        float2 mf = __bfloat1622float2(mRow[g]);
        float sc = mf.x;
        float mn = mf.y;

        const uint4 *x4 = reinterpret_cast<const uint4 *>(x + (g << 5));
        uint32_t words[4] = {qv.x, qv.y, qv.z, qv.w};

        float accQ = 0.0f;
        float accX = 0.0f;
        #pragma unroll
        for (int w = 0; w < 4; ++w) {
            uint4 xv = x4[w];
            const __nv_bfloat162 *xp = reinterpret_cast<const __nv_bfloat162 *>(&xv);
            uint32_t packed = words[w];
            #pragma unroll
            for (int b = 0; b < 4; ++b) {
                float2 xf = __bfloat1622float2(xp[b]);
                uint32_t byteVal = (packed >> (b * 8)) & 0xFFu;
                float q0 = float(byteVal & 0x0Fu);
                float q1 = float(byteVal >> 4);
                accQ = fmaf(xf.x, q0, accQ);
                accQ = fmaf(xf.y, q1, accQ);
                accX += xf.x + xf.y;
            }
        }
        sum = fmaf(accQ, sc, sum);
        sum = fmaf(accX, mn, sum);
    }

    for (int off = 16; off > 0; off >>= 1) sum += __shfl_xor_sync(0xffffffff, sum, off);
    if (lane == 0) {
        if (bias) sum += __bfloat162float(bias[row]);
        y[row] = __float2bfloat16(sum);
    }
}

// Dequantize Q4_A32 [N, K] -> BF16 [N, K] into temporary prefill scratch for cuBLAS BF16 GEMM.
// 1 thread unpacks 2 elements (1 byte).
__global__ void kDequantQ4A32ToBf16(const uint8_t *__restrict__ q4,
                                    const __nv_bfloat162 *__restrict__ meta,
                                    BF16 *__restrict__ out,
                                    int N, int K) {
    size_t idx = size_t(blockIdx.x) * blockDim.x + threadIdx.x;
    size_t halfK = size_t(K >> 1);
    size_t totalBytes = size_t(N) * halfK;
    if (idx >= totalBytes) return;

    size_t row = idx / halfK;
    size_t byteCol = idx % halfK;
    size_t col = byteCol << 1;
    size_t g = col >> 5;
    size_t numGroups = size_t(K >> 5);

    float2 mf = __bfloat1622float2(meta[row * numGroups + g]);
    uint8_t bv = q4[idx];
    float w0 = float(bv & 0x0Fu) * mf.x + mf.y;
    float w1 = float(bv >> 4) * mf.x + mf.y;
    out[row * K + col] = __float2bfloat16(w0);
    out[row * K + col + 1] = __float2bfloat16(w1);
}

// Fused I8_ROW GEMM for small M (1 <= M <= 24, e.g. DiT M=22, LocEnc M=5) with ZERO scratch VRAM!
// Layout: w[N, K] int8_t, scale[N] float32. Requires K % 128 == 0.
// Launch: grid((N + 3) / 4), block(128) -> 4 warps, 1 warp per output row.
// Loads each int8 weight once from DRAM and reuses it across all M rows staged in shared memory.
__global__ void kI8RowGemmSmallM(const BF16 *__restrict__ x,
                                 const int8_t *__restrict__ w,
                                 const float *__restrict__ rowScale,
                                 const BF16 *__restrict__ bias,
                                 BF16 *__restrict__ y,
                                 int M, int N, int K) {
    constexpr int MAX_M = 24;
    constexpr int KT = 128;
    // Pad stride by 8 BF16 (16 bytes) to keep every row 16-byte aligned for uint4 while avoiding bank conflicts
    __shared__ BF16 sX[MAX_M][KT + 8];

    int wid = threadIdx.x >> 5;
    int lane = threadIdx.x & 31;
    int row = blockIdx.x * 4 + wid;
    const int32_t *wRow4 = (row < N) ? reinterpret_cast<const int32_t *>(w + size_t(row) * K) : nullptr;

    float acc[MAX_M];
    #pragma unroll
    for (int m = 0; m < MAX_M; ++m) acc[m] = 0.0f;

    // Cooperative load uses 128 threads: 16 threads per row (each loads uint4 = 8 BF16) -> 8 rows/iter
    int loadRowOff = threadIdx.x >> 4;    // 0..7
    int loadColVec = threadIdx.x & 15;    // 0..15 (each * 8 = 0..120)

    for (int k0 = 0; k0 < K; k0 += KT) {
        for (int mBase = 0; mBase < M; mBase += 8) {
            int m = mBase + loadRowOff;
            if (m < M) {
                uint4 v = *reinterpret_cast<const uint4 *>(x + size_t(m) * K + k0 + (loadColVec << 3));
                *reinterpret_cast<uint4 *>(&sX[m][loadColVec << 3]) = v;
            }
        }
        __syncthreads();

        if (wRow4) {
            int32_t packed = wRow4[(k0 >> 2) + lane];
            float wf0 = float(static_cast<int8_t>(packed & 0xFF));
            float wf1 = float(static_cast<int8_t>((packed >> 8) & 0xFF));
            float wf2 = float(static_cast<int8_t>((packed >> 16) & 0xFF));
            float wf3 = float(static_cast<int8_t>((packed >> 24) & 0xFF));
            int col = lane << 2;
            for (int m = 0; m < M; ++m) {
                uint2 xv = *reinterpret_cast<const uint2 *>(&sX[m][col]);
                const __nv_bfloat162 *xp = reinterpret_cast<const __nv_bfloat162 *>(&xv);
                float2 x01 = __bfloat1622float2(xp[0]);
                float2 x23 = __bfloat1622float2(xp[1]);
                float dot = wf0 * x01.x + wf1 * x01.y + wf2 * x23.x + wf3 * x23.y;
                acc[m] += dot;
            }
        }
        __syncthreads();
    }

    if (row < N) {
        float sc = rowScale[row];
        float bVal = bias ? __bfloat162float(bias[row]) : 0.0f;
        for (int m = 0; m < M; ++m) {
            float v = acc[m];
            for (int off = 16; off > 0; off >>= 1) v += __shfl_xor_sync(0xffffffff, v, off);
            if (lane == 0) {
                y[size_t(m) * N + row] = __float2bfloat16(v * sc + bVal);
            }
        }
    }
}

// Vectorized I8_ROW [N, K] -> BF16 [N, K] dequantization (4 elements per thread via int32 -> uint2).
// Requires K % 4 == 0. Runs at ~600 GB/s (~15 us for a 4096x1024 DiT matrix) before cuBLAS Tensor Core GEMM!
__global__ void kDequantI8RowToBf16Vec4(const int8_t *__restrict__ w,
                                        const float *__restrict__ rowScale,
                                        BF16 *__restrict__ out,
                                        int N, int K) {
    size_t idx4 = size_t(blockIdx.x) * blockDim.x + threadIdx.x;
    size_t k4 = size_t(K >> 2);
    size_t total4 = size_t(N) * k4;
    if (idx4 >= total4) return;
    size_t row = idx4 / k4;
    float sc = rowScale[row];
    int32_t packed = reinterpret_cast<const int32_t *>(w)[idx4];
    float f0 = float(static_cast<int8_t>(packed & 0xFF)) * sc;
    float f1 = float(static_cast<int8_t>((packed >> 8) & 0xFF)) * sc;
    float f2 = float(static_cast<int8_t>((packed >> 16) & 0xFF)) * sc;
    float f3 = float(static_cast<int8_t>((packed >> 24) & 0xFF)) * sc;
    __nv_bfloat162 b01 = __floats2bfloat162_rn(f0, f1);
    __nv_bfloat162 b23 = __floats2bfloat162_rn(f2, f3);
    uint2 u;
    std::memcpy(&u.x, &b01, 4);
    std::memcpy(&u.y, &b23, 4);
    reinterpret_cast<uint2 *>(out)[idx4] = u;
}

// Fast fused I8_ROW GEMV for M=1 (1 warp per output row, uint4 = 16 int8 weights/load).
__global__ void kI8RowGemv(const BF16 *__restrict__ x,
                           const int8_t *__restrict__ w,
                           const float *__restrict__ rowScale,
                           const BF16 *__restrict__ bias,
                           BF16 *__restrict__ y,
                           int N, int K) {
    int row = blockIdx.x * 4 + (threadIdx.x >> 5);
    if (row >= N) return;
    int lane = threadIdx.x & 31;
    int k16 = K >> 4;
    const uint4 *w16 = reinterpret_cast<const uint4 *>(w + size_t(row) * K);
    const uint4 *x8 = reinterpret_cast<const uint4 *>(x);
    float sum = 0.0f;
    for (int i = lane; i < k16; i += 32) {
        uint4 wv = w16[i];
        uint32_t words[4] = {wv.x, wv.y, wv.z, wv.w};
        uint4 xv0 = x8[i * 2];
        uint4 xv1 = x8[i * 2 + 1];
        const __nv_bfloat162 *xp0 = reinterpret_cast<const __nv_bfloat162 *>(&xv0);
        const __nv_bfloat162 *xp1 = reinterpret_cast<const __nv_bfloat162 *>(&xv1);
        #pragma unroll
        for (int wIdx = 0; wIdx < 4; ++wIdx) {
            uint32_t p = words[wIdx];
            const __nv_bfloat162 *xp = (wIdx < 2) ? (xp0 + wIdx * 2) : (xp1 + (wIdx - 2) * 2);
            float2 a = __bfloat1622float2(xp[0]);
            float2 b = __bfloat1622float2(xp[1]);
            sum = fmaf(a.x, float(static_cast<int8_t>(p & 0xFF)), sum);
            sum = fmaf(a.y, float(static_cast<int8_t>((p >> 8) & 0xFF)), sum);
            sum = fmaf(b.x, float(static_cast<int8_t>((p >> 16) & 0xFF)), sum);
            sum = fmaf(b.y, float(static_cast<int8_t>((p >> 24) & 0xFF)), sum);
        }
    }
    for (int off = 16; off > 0; off >>= 1) sum += __shfl_xor_sync(0xffffffff, sum, off);
    if (lane == 0) {
        sum *= rowScale[row];
        if (bias) sum += __bfloat162float(bias[row]);
        y[row] = __float2bfloat16(sum);
    }
}

// Dequantize I8_ROW [N, K] -> BF16 [N, K] into temporary prefill scratch for cuBLAS BF16 GEMM.
__global__ void kDequantI8RowToBf16(const int8_t *__restrict__ w,
                                    const float *__restrict__ rowScale,
                                    BF16 *__restrict__ out,
                                    int N, int K) {
    size_t idx = size_t(blockIdx.x) * blockDim.x + threadIdx.x;
    size_t total = size_t(N) * size_t(K);
    if (idx >= total) return;
    size_t row = idx / size_t(K);
    out[idx] = __float2bfloat16(float(w[idx]) * rowScale[row]);
}

} // namespace voxcpm
