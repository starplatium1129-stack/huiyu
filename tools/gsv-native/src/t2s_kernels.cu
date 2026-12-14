#include <cuda_fp16.h>
#include <stdint.h>

// Universal PTX kernels for zero-Python GPT-SoVITS T2S Transformer (FP16 weights,
// FP32 LayerNorm/softmax/logits, in-place KV cache, CUDA-Graph-friendly single-step decode).
// Supports hidden_dim=512, num_heads=16, head_dim=32, ffn_dim=2048 (and arbitrary multiples of 8).

__device__ __forceinline__ float warp_reduce_sum(float v) {
    v += __shfl_down_sync(0xffffffffu, v, 16);
    v += __shfl_down_sync(0xffffffffu, v, 8);
    v += __shfl_down_sync(0xffffffffu, v, 4);
    v += __shfl_down_sync(0xffffffffu, v, 2);
    v += __shfl_down_sync(0xffffffffu, v, 1);
    return v;
}

__device__ __forceinline__ float warp_allreduce_sum(float v) {
    v += __shfl_xor_sync(0xffffffffu, v, 16);
    v += __shfl_xor_sync(0xffffffffu, v, 8);
    v += __shfl_xor_sync(0xffffffffu, v, 4);
    v += __shfl_xor_sync(0xffffffffu, v, 2);
    v += __shfl_xor_sync(0xffffffffu, v, 1);
    return v;
}

extern "C" __global__ void f32_to_f16(const float* __restrict__ src, __half* __restrict__ dst, int n) {
    int i = blockIdx.x * blockDim.x + threadIdx.x;
    if (i < n) {
        dst[i] = __float2half(src[i]);
    }
}

// Single-step audio token embedding inside CUDA Graph.
// d_params: [token_id, y_pos, cache_pos]
extern "C" __global__ void audio_embed_step(
    const float* __restrict__ word_emb,
    const float* __restrict__ pe,
    float x_scale,
    float alpha,
    const int* __restrict__ d_params,
    __half* __restrict__ out_f16,
    int hidden_dim,
    int vocab_size,
    int max_pe_len
) {
    int d = blockIdx.x * blockDim.x + threadIdx.x;
    if (d >= hidden_dim) return;
    int tok = d_params[0];
    int y_pos = d_params[1];
    if (tok < 0) tok = 0;
    if (tok >= vocab_size) tok = vocab_size - 1;
    if (y_pos < 0) y_pos = 0;
    if (y_pos >= max_pe_len) y_pos = max_pe_len - 1;
    float v = word_emb[tok * hidden_dim + d] * x_scale + alpha * pe[y_pos * hidden_dim + d];
    out_f16[d] = __float2half(v);
}

// Vectorized FP16 GEMV for M=1: y[n] = dot(x[0..K], w[n, 0..K]) + bias[n] (optional ReLU).
// 2 rows per block (1 warp = 32 threads, 16 lanes per row) for high SM occupancy on N=512..2048.
// K must be a multiple of 512.
template <bool APPLY_RELU>
__device__ __forceinline__ void gemv_f16_impl(
    const __half* __restrict__ x,
    const __half* __restrict__ w,
    const __half* __restrict__ bias,
    __half* __restrict__ y,
    int N,
    int K
) {
    int sub_id = threadIdx.x >> 4; // 0..1 (2 rows per block)
    int lane = threadIdx.x & 15;   // 0..15
    int row = (blockIdx.x << 1) + sub_id;
    if (row >= N) return;

    int k_vec = K >> 3; // 8 halfs per uint4
    const uint4* x_vec = reinterpret_cast<const uint4*>(x);
    const uint4* w_vec = reinterpret_cast<const uint4*>(w + (size_t)row * K);

    float acc = 0.0f;
    // Unroll 4x (512 halfs per iteration: 1 iter for K=512, 4 iters for K=2048)
    for (int i = lane; i < k_vec; i += 64) {
        uint4 x0 = __ldg(&x_vec[i]);
        uint4 w0 = __ldg(&w_vec[i]);
        uint4 x1 = __ldg(&x_vec[i + 16]);
        uint4 w1 = __ldg(&w_vec[i + 16]);
        uint4 x2 = __ldg(&x_vec[i + 32]);
        uint4 w2 = __ldg(&w_vec[i + 32]);
        uint4 x3 = __ldg(&x_vec[i + 48]);
        uint4 w3 = __ldg(&w_vec[i + 48]);

        auto mac4 = [&](const uint4& xv, const uint4& wv) {
            const __half2* xh = reinterpret_cast<const __half2*>(&xv);
            const __half2* wh = reinterpret_cast<const __half2*>(&wv);
            #pragma unroll
            for (int j = 0; j < 4; ++j) {
                float2 xf = __half22float2(xh[j]);
                float2 wf = __half22float2(wh[j]);
                acc = fmaf(xf.x, wf.x, acc);
                acc = fmaf(xf.y, wf.y, acc);
            }
        };
        mac4(x0, w0);
        mac4(x1, w1);
        mac4(x2, w2);
        mac4(x3, w3);
    }

    // Half-warp (16-lane) reduction
    acc += __shfl_down_sync(0xffffffffu, acc, 8, 16);
    acc += __shfl_down_sync(0xffffffffu, acc, 4, 16);
    acc += __shfl_down_sync(0xffffffffu, acc, 2, 16);
    acc += __shfl_down_sync(0xffffffffu, acc, 1, 16);

    if (lane == 0) {
        if (bias != nullptr) {
            acc += __half2float(bias[row]);
        }
        if constexpr (APPLY_RELU) {
            if (acc < 0.0f) acc = 0.0f;
        }
        y[row] = __float2half(acc);
    }
}

// High-occupancy FP16 GEMV for large-K (K=2048, N=512): 1 row per block, 64 threads (2 warps).
// 512 blocks saturate all SMs; each thread loads 4 uint4s (32 halfs).
extern "C" __global__ void gemv_f16_bias_large_k(
    const __half* __restrict__ x,
    const __half* __restrict__ w,
    const __half* __restrict__ bias,
    __half* __restrict__ y,
    int N,
    int K
) {
    int row = blockIdx.x;
    if (row >= N) return;
    int tid = threadIdx.x;       // 0..63
    int warp_id = tid >> 5;      // 0..1
    int lane = tid & 31;

    int k_vec = K >> 3;          // 256 for K=2048
    const uint4* x_vec = reinterpret_cast<const uint4*>(x);
    const uint4* w_vec = reinterpret_cast<const uint4*>(w + (size_t)row * K);

    float acc = 0.0f;
    for (int i = tid; i < k_vec; i += 64) {
        uint4 xv = __ldg(&x_vec[i]);
        uint4 wv = __ldg(&w_vec[i]);
        const __half2* xh = reinterpret_cast<const __half2*>(&xv);
        const __half2* wh = reinterpret_cast<const __half2*>(&wv);
        #pragma unroll
        for (int j = 0; j < 4; ++j) {
            float2 xf = __half22float2(xh[j]);
            float2 wf = __half22float2(wh[j]);
            acc = fmaf(xf.x, wf.x, acc);
            acc = fmaf(xf.y, wf.y, acc);
        }
    }
    acc = warp_reduce_sum(acc);
    __shared__ float sm[2];
    if (lane == 0) sm[warp_id] = acc;
    __syncthreads();
    if (tid == 0) {
        float total = sm[0] + sm[1];
        if (bias != nullptr) total += __half2float(bias[row]);
        y[row] = __float2half(total);
    }
}

extern "C" __global__ void gemv_f16_bias(
    const __half* __restrict__ x,
    const __half* __restrict__ w,
    const __half* __restrict__ bias,
    __half* __restrict__ y,
    int N,
    int K
) {
    gemv_f16_impl<false>(x, w, bias, y, N, K);
}

extern "C" __global__ void gemv_f16_bias_relu(
    const __half* __restrict__ x,
    const __half* __restrict__ w,
    const __half* __restrict__ bias,
    __half* __restrict__ y,
    int N,
    int K
) {
    gemv_f16_impl<true>(x, w, bias, y, N, K);
}

// Final logits projection: x_f16 (cast to f32) @ predict_w_f32^T (+ optional bias_f32) -> logits_f32.
// 4 warps (128 threads) per block. K must be multiple of 4.
extern "C" __global__ void gemv_logits_f32(
    const __half* __restrict__ x,
    const float* __restrict__ w,
    const float* __restrict__ bias,
    float* __restrict__ logits,
    int N,
    int K
) {
    int warp_id = threadIdx.x >> 5;
    int lane = threadIdx.x & 31;
    int row = (blockIdx.x << 2) + warp_id;
    if (row >= N) return;

    int k_vec = K >> 2; // 4 floats per float4
    const float4* w_vec = reinterpret_cast<const float4*>(w + (size_t)row * K);
    const uint2* x_vec = reinterpret_cast<const uint2*>(x);

    float acc = 0.0f;
    for (int i = lane; i < k_vec; i += 32) {
        uint2 xv = x_vec[i];
        float4 wf = w_vec[i];
        const __half2* xh = reinterpret_cast<const __half2*>(&xv);
        float2 xf0 = __half22float2(xh[0]);
        float2 xf1 = __half22float2(xh[1]);
        acc = fmaf(xf0.x, wf.x, acc);
        acc = fmaf(xf0.y, wf.y, acc);
        acc = fmaf(xf1.x, wf.z, acc);
        acc = fmaf(xf1.y, wf.w, acc);
    }
    acc = warp_reduce_sum(acc);
    if (lane == 0) {
        if (bias != nullptr) acc += bias[row];
        logits[row] = acc;
    }
}

// Tiled shared-memory FP16 GEMM for prefill: C[M, N] = A[M, K] @ B[N, K]^T + bias[N] (optional ReLU).
// Block (16, 16) = 256 threads; each block computes a 32x32 output tile (2x2 per thread).
template <bool APPLY_RELU>
__device__ __forceinline__ void gemm_prefill_impl(
    const __half* __restrict__ A,
    const __half* __restrict__ B,
    const __half* __restrict__ bias,
    __half* __restrict__ C,
    int M,
    int N,
    int K
) {
    __shared__ __half As[32][33];
    __shared__ __half Bs[32][33];

    int tx = threadIdx.x; // 0..15
    int ty = threadIdx.y; // 0..15
    int row0 = blockIdx.y * 32 + ty * 2;
    int col0 = blockIdx.x * 32 + tx * 2;

    float c00 = 0.0f, c01 = 0.0f, c10 = 0.0f, c11 = 0.0f;
    int tid = ty * 16 + tx; // 0..255

    for (int k0 = 0; k0 < K; k0 += 32) {
        // Load 32x32 tile of A and B (256 threads x 4 elements = 1024 elements)
        #pragma unroll
        for (int s = 0; s < 4; ++s) {
            int idx = tid + s * 256;
            int r = idx >> 5;
            int c = idx & 31;
            int gm = blockIdx.y * 32 + r;
            int gn = blockIdx.x * 32 + r;
            int gk = k0 + c;
            As[r][c] = (gm < M && gk < K) ? A[(size_t)gm * K + gk] : __float2half(0.0f);
            Bs[r][c] = (gn < N && gk < K) ? B[(size_t)gn * K + gk] : __float2half(0.0f);
        }
        __syncthreads();

        #pragma unroll
        for (int k = 0; k < 32; ++k) {
            float a0 = __half2float(As[ty * 2][k]);
            float a1 = __half2float(As[ty * 2 + 1][k]);
            float b0 = __half2float(Bs[tx * 2][k]);
            float b1 = __half2float(Bs[tx * 2 + 1][k]);
            c00 = fmaf(a0, b0, c00);
            c01 = fmaf(a0, b1, c01);
            c10 = fmaf(a1, b0, c10);
            c11 = fmaf(a1, b1, c11);
        }
        __syncthreads();
    }

    auto store = [&](int r, int c, float val) {
        if (r < M && c < N) {
            if (bias != nullptr) val += __half2float(bias[c]);
            if constexpr (APPLY_RELU) {
                if (val < 0.0f) val = 0.0f;
            }
            C[(size_t)r * N + c] = __float2half(val);
        }
    };
    store(row0, col0, c00);
    store(row0, col0 + 1, c01);
    store(row0 + 1, col0, c10);
    store(row0 + 1, col0 + 1, c11);
}

extern "C" __global__ void gemm_f16_prefill_bias(
    const __half* __restrict__ A,
    const __half* __restrict__ B,
    const __half* __restrict__ bias,
    __half* __restrict__ C,
    int M,
    int N,
    int K
) {
    gemm_prefill_impl<false>(A, B, bias, C, M, N, K);
}

extern "C" __global__ void gemm_f16_prefill_bias_relu(
    const __half* __restrict__ A,
    const __half* __restrict__ B,
    const __half* __restrict__ bias,
    __half* __restrict__ C,
    int M,
    int N,
    int K
) {
    gemm_prefill_impl<true>(A, B, bias, C, M, N, K);
}

// Scatter prefill K and V from qkv [M, 3*H] into k_cache_layer / v_cache_layer [num_heads, max_seq, 32].
extern "C" __global__ void prefill_scatter_kv(
    const __half* __restrict__ qkv,
    __half* __restrict__ k_cache_layer,
    __half* __restrict__ v_cache_layer,
    int M,
    int num_heads,
    int max_seq
) {
    int hidden = num_heads * 32;
    int idx = blockIdx.x * blockDim.x + threadIdx.x;
    int total = M * hidden;
    if (idx >= total) return;
    int t = idx / hidden;
    int rem = idx % hidden;
    int h = rem >> 5;
    int d = rem & 31;
    const __half* row = qkv + (size_t)t * (3 * hidden);
    size_t dst = ((size_t)h * max_seq + t) * 32 + d;
    k_cache_layer[dst] = row[hidden + rem];
    v_cache_layer[dst] = row[2 * hidden + rem];
}

// Prefill exact attention: 1 warp (32 threads = head_dim) per (query_pos, head).
// Grid: (M, num_heads), Block: (32).
// Mask rule matching GPT-SoVITS T2S:
//   - For q < x_len (text prefix): bidirectional over 0..x_len
//   - For q >= x_len (audio prompt): causal over 0..=q
extern "C" __global__ void prefill_attn(
    const __half* __restrict__ qkv,
    const __half* __restrict__ k_cache_layer,
    const __half* __restrict__ v_cache_layer,
    __half* __restrict__ attn_out,
    int M,
    int x_len,
    int num_heads,
    int max_seq,
    float scale
) {
    int q_pos = blockIdx.x;
    int h = blockIdx.y;
    int d = threadIdx.x; // 0..31
    if (q_pos >= M || h >= num_heads) return;

    int hidden = num_heads * 32;
    float q_val = __half2float(qkv[(size_t)q_pos * (3 * hidden) + h * 32 + d]);
    const __half* k_head = k_cache_layer + (size_t)h * max_seq * 32;
    const __half* v_head = v_cache_layer + (size_t)h * max_seq * 32;

    int key_end = (q_pos < x_len) ? x_len : (q_pos + 1);
    float m = -1e30f;
    float l = 0.0f;
    float acc = 0.0f;

    for (int k_pos = 0; k_pos < key_end; ++k_pos) {
        float k_val = __half2float(k_head[(size_t)k_pos * 32 + d]);
        float score = warp_allreduce_sum(q_val * k_val) * scale;
        float m_new = fmaxf(m, score);
        float alpha = (m_new == m) ? 1.0f : __expf(m - m_new);
        float p = __expf(score - m_new);
        l = l * alpha + p;
        float v_val = __half2float(v_head[(size_t)k_pos * 32 + d]);
        acc = acc * alpha + p * v_val;
        m = m_new;
    }

    float out_v = (l > 0.0f) ? (acc / l) : 0.0f;
    attn_out[(size_t)q_pos * hidden + h * 32 + d] = __float2half(out_v);
}

// Single-token decode attention with in-place KV cache write (inside CUDA Graph).
// Grid: (num_heads), Block: (512) = 128 sub-groups of 4 lanes (each lane handles 8 dims via uint4!).
// Processes 128 keys per iteration with 16-byte coalesced uint4 loads and 2-step 4-lane shuffle.
// Supports max_seq up to 2048.
extern "C" __global__ void decode_step_attn(
    const __half* __restrict__ qkv,
    __half* __restrict__ k_cache_layer,
    __half* __restrict__ v_cache_layer,
    __half* __restrict__ attn_out,
    const int* __restrict__ d_params,
    int num_heads,
    int max_seq,
    float scale
) {
    int h = blockIdx.x;
    int tid = threadIdx.x;          // 0..511
    int warp_id = tid >> 5;         // 0..15
    int lane = tid & 31;            // 0..31
    int group_id = tid >> 2;        // 0..127 (128 keys processed in parallel!)
    int sub_lane = tid & 3;         // 0..3 (each sub_lane owns 8 dims = 1 uint4)
    int pos = d_params[2];
    int hidden = num_heads * 32;

    __half* k_head = k_cache_layer + (size_t)h * max_seq * 32;
    __half* v_head = v_cache_layer + (size_t)h * max_seq * 32;

    // Write new K, V in-place at `pos` (4 threads = 64 bytes)
    if (tid < 4 && pos >= 0 && pos < max_seq) {
        reinterpret_cast<uint4*>(k_head + (size_t)pos * 32)[tid] =
            reinterpret_cast<const uint4*>(qkv + hidden + h * 32)[tid];
        reinterpret_cast<uint4*>(v_head + (size_t)pos * 32)[tid] =
            reinterpret_cast<const uint4*>(qkv + 2 * hidden + h * 32)[tid];
    }
    __syncthreads();

    // Load 8 dims of Q * scale into registers
    uint4 qv = reinterpret_cast<const uint4*>(qkv + h * 32)[sub_lane];
    const __half2* qh = reinterpret_cast<const __half2*>(&qv);
    float qf[8];
    #pragma unroll
    for (int j = 0; j < 4; ++j) {
        float2 p = __half22float2(qh[j]);
        qf[j * 2] = p.x * scale;
        qf[j * 2 + 1] = p.y * scale;
    }

    int seq_len = pos + 1;
    if (seq_len > max_seq) seq_len = max_seq;
    if (seq_len > 2048) seq_len = 2048;

    const uint4* k_vec = reinterpret_cast<const uint4*>(k_head);
    const uint4* v_vec = reinterpret_cast<const uint4*>(v_head);

    __shared__ float sm_scores[2048];
    __shared__ float sm_reduce[16];
    __shared__ float sm_acc[16][33];

    // Pass 1: 128 keys in parallel via uint4 loads (loop_end rounded up to 128 so all 32 warp lanes stay convergent for shfl_sync!)
    float local_max = -1e30f;
    int loop_end = (seq_len + 127) & ~127;
    for (int k_pos = group_id; k_pos < loop_end; k_pos += 128) {
        float dot = 0.0f;
        if (k_pos < seq_len) {
            uint4 kv = __ldg(&k_vec[(size_t)k_pos * 4 + sub_lane]);
            const __half2* kh = reinterpret_cast<const __half2*>(&kv);
            #pragma unroll
            for (int j = 0; j < 4; ++j) {
                float2 kf = __half22float2(kh[j]);
                dot = fmaf(qf[j * 2], kf.x, dot);
                dot = fmaf(qf[j * 2 + 1], kf.y, dot);
            }
        }
        dot += __shfl_down_sync(0xffffffffu, dot, 2, 4);
        dot += __shfl_down_sync(0xffffffffu, dot, 1, 4);
        if (sub_lane == 0 && k_pos < seq_len) {
            sm_scores[k_pos] = dot;
            local_max = fmaxf(local_max, dot);
        }
    }
    // Warp-reduce local_max across all 8 sub-groups in each warp (sub_lane==0 holds valid max)
    local_max = fmaxf(local_max, __shfl_down_sync(0xffffffffu, local_max, 16));
    local_max = fmaxf(local_max, __shfl_down_sync(0xffffffffu, local_max, 8));
    local_max = fmaxf(local_max, __shfl_down_sync(0xffffffffu, local_max, 4));
    if (lane == 0) sm_reduce[warp_id] = local_max;
    __syncthreads();

    if (warp_id == 0) {
        float m = (lane < 16) ? sm_reduce[lane] : -1e30f;
        m = fmaxf(m, __shfl_down_sync(0xffffffffu, m, 8));
        m = fmaxf(m, __shfl_down_sync(0xffffffffu, m, 4));
        m = fmaxf(m, __shfl_down_sync(0xffffffffu, m, 2));
        m = fmaxf(m, __shfl_down_sync(0xffffffffu, m, 1));
        if (lane == 0) sm_reduce[0] = m;
    }
    __syncthreads();
    float g_max = sm_reduce[0];

    // Pass 2: All 512 threads compute exp(score - g_max) in parallel
    float local_sum = 0.0f;
    for (int i = tid; i < seq_len; i += 512) {
        float e = __expf(sm_scores[i] - g_max);
        sm_scores[i] = e;
        local_sum += e;
    }
    local_sum = warp_reduce_sum(local_sum);
    if (lane == 0) sm_reduce[warp_id] = local_sum;
    __syncthreads();

    if (warp_id == 0) {
        float s = (lane < 16) ? sm_reduce[lane] : 0.0f;
        s = warp_reduce_sum(s);
        if (lane == 0) sm_reduce[0] = (s > 0.0f) ? (1.0f / s) : 0.0f;
    }
    __syncthreads();
    float inv_sum = sm_reduce[0];

    // Pass 3: 128 keys in parallel accumulate 8 dims of V per thread via uint4!
    float acc[8] = {0.0f, 0.0f, 0.0f, 0.0f, 0.0f, 0.0f, 0.0f, 0.0f};
    for (int k_pos = group_id; k_pos < seq_len; k_pos += 128) {
        float p = sm_scores[k_pos];
        uint4 vv = __ldg(&v_vec[(size_t)k_pos * 4 + sub_lane]);
        const __half2* vh = reinterpret_cast<const __half2*>(&vv);
        #pragma unroll
        for (int j = 0; j < 4; ++j) {
            float2 vf = __half22float2(vh[j]);
            acc[j * 2] = fmaf(p, vf.x, acc[j * 2]);
            acc[j * 2 + 1] = fmaf(p, vf.y, acc[j * 2 + 1]);
        }
    }
    // Reduce across the 8 groups inside each warp (stride 4 in lane)
    #pragma unroll
    for (int d = 0; d < 8; ++d) {
        float v = acc[d];
        v += __shfl_down_sync(0xffffffffu, v, 16);
        v += __shfl_down_sync(0xffffffffu, v, 8);
        v += __shfl_down_sync(0xffffffffu, v, 4);
        if (lane < 4) {
            sm_acc[warp_id][lane * 8 + d] = v;
        }
    }
    __syncthreads();

    if (warp_id == 0) {
        float sum_v = 0.0f;
        #pragma unroll
        for (int w = 0; w < 16; ++w) {
            sum_v += sm_acc[w][lane];
        }
        attn_out[h * 32 + lane] = __float2half(sum_v * inv_sum);
    }
}

// Residual + LayerNorm #1: x_f = LN((x + attn).float()), x_h = half(x_f).
// Grid: (M), Block: (256), supports hidden_dim up to 1024 (512 = 2 elems/thread).
extern "C" __global__ void layernorm1_f16_res(
    const __half* __restrict__ x,
    const __half* __restrict__ attn,
    const float* __restrict__ gamma,
    const float* __restrict__ beta,
    float* __restrict__ out_f32,
    __half* __restrict__ out_f16,
    int hidden_dim,
    float eps
) {
    int row = blockIdx.x;
    int tid = threadIdx.x;
    int warp_id = tid >> 5;
    int lane = tid & 31;
    const __half* xr = x + (size_t)row * hidden_dim;
    const __half* ar = attn + (size_t)row * hidden_dim;
    float* of = out_f32 + (size_t)row * hidden_dim;
    __half* oh = out_f16 + (size_t)row * hidden_dim;

    float vals[4];
    int count = 0;
    float sum = 0.0f;
    for (int i = tid; i < hidden_dim; i += blockDim.x) {
        // Match PyTorch `(x + attn).float()` where x and attn are fp16
        float v = __half2float(__hadd(xr[i], ar[i]));
        vals[count++] = v;
        sum += v;
    }
    sum = warp_reduce_sum(sum);
    __shared__ float sm[8];
    if (lane == 0) sm[warp_id] = sum;
    __syncthreads();
    if (warp_id == 0) {
        float wv = (lane < 8) ? sm[lane] : 0.0f;
        wv = warp_reduce_sum(wv);
        if (lane == 0) sm[0] = wv / (float)hidden_dim;
    }
    __syncthreads();
    float mean = sm[0];

    float var = 0.0f;
    for (int c = 0; c < count; ++c) {
        float d = vals[c] - mean;
        var = fmaf(d, d, var);
    }
    var = warp_reduce_sum(var);
    if (lane == 0) sm[warp_id] = var;
    __syncthreads();
    if (warp_id == 0) {
        float wv = (lane < 8) ? sm[lane] : 0.0f;
        wv = warp_reduce_sum(wv);
        if (lane == 0) sm[0] = rsqrtf(wv / (float)hidden_dim + eps);
    }
    __syncthreads();
    float inv_std = sm[0];

    int c = 0;
    for (int i = tid; i < hidden_dim; i += blockDim.x) {
        float norm = (vals[c++] - mean) * inv_std * gamma[i] + beta[i];
        of[i] = norm;
        oh[i] = __float2half(norm);
    }
}

// Residual + LayerNorm #2: x_out = half(LN(x_f + mlp.float())).
// Grid: (M), Block: (256).
extern "C" __global__ void layernorm2_f32_f16(
    const float* __restrict__ x_f,
    const __half* __restrict__ mlp,
    const float* __restrict__ gamma,
    const float* __restrict__ beta,
    __half* __restrict__ out_f16,
    int hidden_dim,
    float eps
) {
    int row = blockIdx.x;
    int tid = threadIdx.x;
    int warp_id = tid >> 5;
    int lane = tid & 31;
    const float* xf = x_f + (size_t)row * hidden_dim;
    const __half* mr = mlp + (size_t)row * hidden_dim;
    __half* oh = out_f16 + (size_t)row * hidden_dim;

    float vals[4];
    int count = 0;
    float sum = 0.0f;
    for (int i = tid; i < hidden_dim; i += blockDim.x) {
        float v = xf[i] + __half2float(mr[i]);
        vals[count++] = v;
        sum += v;
    }
    sum = warp_reduce_sum(sum);
    __shared__ float sm[8];
    if (lane == 0) sm[warp_id] = sum;
    __syncthreads();
    if (warp_id == 0) {
        float wv = (lane < 8) ? sm[lane] : 0.0f;
        wv = warp_reduce_sum(wv);
        if (lane == 0) sm[0] = wv / (float)hidden_dim;
    }
    __syncthreads();
    float mean = sm[0];

    float var = 0.0f;
    for (int c = 0; c < count; ++c) {
        float d = vals[c] - mean;
        var = fmaf(d, d, var);
    }
    var = warp_reduce_sum(var);
    if (lane == 0) sm[warp_id] = var;
    __syncthreads();
    if (warp_id == 0) {
        float wv = (lane < 8) ? sm[lane] : 0.0f;
        wv = warp_reduce_sum(wv);
        if (lane == 0) sm[0] = rsqrtf(wv / (float)hidden_dim + eps);
    }
    __syncthreads();
    float inv_std = sm[0];

    int c = 0;
    for (int i = tid; i < hidden_dim; i += blockDim.x) {
        float norm = (vals[c++] - mean) * inv_std * gamma[i] + beta[i];
        oh[i] = __float2half(norm);
    }
}
