#pragma once

#include "convrot_kernel.h"

#if defined(SD_CUDA_VENDOR_CUDA)
namespace sd_cuda::sd_convrot {
    enum class Input { Plain, Gelu, LayerNorm, RmsNorm };

    // Each half-warp owns one H256 group. Load four adjacent values per
    // transaction. Stages 1 and 64 stay local, stages 4 and 16 use shuffles.
    // Only one maximum per warp crosses shared memory.
    template<int K, Input Mode>
    static __global__ void h256_register(const float* __restrict__ src, int8_t* __restrict__ dst, float* scales,
            const float* modulation = nullptr, const float* shift = nullptr, float eps = 0.f, const float* weight = nullptr) {
        constexpr int threads = K / 16;
        static_assert(K % 512 == 0 && threads <= 1024);
        __shared__ float maxima[threads / 32];
        const int tid = threadIdx.x;
        const int lane = tid & 15;
        const size_t base = size_t(blockIdx.x) * K + (tid >> 4) * 256 + lane * 4;
        float mean = 0.f, inv_std = 1.f;
        if constexpr (Mode == Input::LayerNorm) {
            if constexpr (K == 2048) {
                // The original kernel reduces 1024 logical lanes. Replay each
                // logical warp in the same order to keep FP32 sums identical.
                __shared__ float2 sums[32];
#pragma unroll
                for (int i = tid; i < 1024; i += threads) {
                    const float a = src[size_t(blockIdx.x) * K + i];
                    const float b = src[size_t(blockIdx.x) * K + i + 1024];
                    float2 pair = warp_reduce_sum(make_float2(a + b, __fmaf_rn(b, b, __fmul_rn(a, a))));
                    if ((tid & 31) == 0)
                        sums[i >> 5] = pair;
                }
                __syncthreads();
                const float2 total = warp_reduce_sum(sums[tid & 31]);
                mean = total.x / K;
                const float variance = total.y / K - mean * mean;
                inv_std = rsqrtf(variance + eps);
            } else {
                __shared__ float2 sums[threads / 32];
                float sx = 0.f, sx2 = 0.f;
                const float4* row4 = reinterpret_cast<const float4*>(src + size_t(blockIdx.x) * K);
#pragma unroll
                for (int i = tid; i < K / 4; i += threads) {
                    const float4 a = row4[i];
                    sx += (a.x + a.y) + (a.z + a.w);
                    sx2 += __fmaf_rn(a.x, a.x, __fmaf_rn(a.y, a.y, __fmaf_rn(a.z, a.z, __fmul_rn(a.w, a.w))));
                }
                float2 warp_sum = warp_reduce_sum(make_float2(sx, sx2));
                if ((tid & 31) == 0)
                    sums[tid >> 5] = warp_sum;
                __syncthreads();
                const int w = tid & 31;
                const float2 total = warp_reduce_sum(w < threads / 32 ? sums[w] : make_float2(0.f, 0.f));
                mean = total.x / K;
                const float variance = total.y / K - mean * mean;
                inv_std = rsqrtf(variance + eps);
            }
        }
        if constexpr (Mode == Input::RmsNorm) {
            // MOSS reduces three elements per logical lane, in this order.
            static_assert(K == 3072);
            __shared__ float sums[32];
            for (int i = tid; i < 1024; i += threads) {
                const float* p = src + size_t(blockIdx.x) * K + i;
                float v = __fmul_rn(p[0], p[0]);
                v = __fmaf_rn(p[1024], p[1024], v);
                v = __fmaf_rn(p[2048], p[2048], v);
                v = warp_reduce_sum(v);
                if ((tid & 31) == 0)
                    sums[i >> 5] = v;
            }
            __syncthreads();
            inv_std = rsqrtf(warp_reduce_sum(sums[tid & 31]) / K + eps);
        }
        float v[4][4];
#pragma unroll
        for (int q = 0; q < 4; ++q) {
            const float4 a = *reinterpret_cast<const float4*>(src + base + q * 64);
            float x[4] = {a.x, a.y, a.z, a.w};
#pragma unroll
            for (int i = 0; i < 4; ++i) {
                if constexpr (Mode == Input::Gelu) {
                    const float t = x[i];
                    x[i] = 0.5f * t * (1.0f + tanhf(0.7978845608028654f * t * (1.0f + 0.044715f * t * t)));
                }
                if constexpr (Mode == Input::LayerNorm || Mode == Input::RmsNorm) {
                    const int index = (tid >> 4) * 256 + lane * 4 + q * 64 + i;
                    float norm;
                    if constexpr (Mode == Input::RmsNorm)
                        norm = __fmul_rn(__fmul_rn(x[i], inv_std), weight[index]);
                    else
                        norm = __fmul_rn(__fsub_rn(x[i], mean), inv_std);
                    x[i] = __fadd_rn(norm, __fmul_rn(norm, modulation[index]));
                    if (shift)
                        x[i] = __fadd_rn(x[i], shift[index]);
                }
                x[i] *= 1.0f / 16.0f;
            }
#pragma unroll
            for (int i = 0; i < 4; ++i) {
                float y = convrot_h4_cuda(x[0], x[1], x[2], x[3], i);
#pragma unroll
                for (int step = 1; step <= 4; step *= 4) {
                    const int first = lane & ~(3 * step);
                    const float a0 = cuda_shuffle(y, first, 16);
                    const float a1 = cuda_shuffle(y, first + step, 16);
                    const float a2 = cuda_shuffle(y, first + 2 * step, 16);
                    const float a3 = cuda_shuffle(y, first + 3 * step, 16);
                    y = convrot_h4_cuda(a0, a1, a2, a3, (lane / step) & 3);
                }
                v[q][i] = y;
            }
        }
        float peak = 0.f;
#pragma unroll
        for (int i = 0; i < 4; ++i) {
            const float a = v[0][i], b = v[1][i], c = v[2][i], d = v[3][i];
#pragma unroll
            for (int q = 0; q < 4; ++q) {
                v[q][i] = convrot_h4_cuda(a, b, c, d, q);
                peak = fmaxf(peak, fabsf(v[q][i]));
            }
        }
        peak = warp_reduce_max<32>(peak);
        if ((tid & 31) == 0)
            maxima[tid >> 5] = peak;
        __syncthreads();
        const int idx = tid & 31;
        const float scale = warp_reduce_max<32>(idx < threads / 32 ? maxima[idx] : 0.f) / 127.f;
        if (tid == 0)
            scales[blockIdx.x] = scale;
        const float inv = scale == 0.f ? 0.f : 1.f / scale;
#pragma unroll
        for (int q = 0; q < 4; ++q) {
            signed char out[4];
#pragma unroll
            for (int i = 0; i < 4; ++i) {
                const int value = scale == 0.f ? 0 : __float2int_rn(v[q][i] * inv);
                out[i] = static_cast<signed char>(max(-127, min(127, value)));
            }
            *reinterpret_cast<char4*>(dst + base + q * 64) = make_char4(out[0], out[1], out[2], out[3]);
        }
    }

    static bool h256_aligned(const void* src, const void* dst, int64_t rows) {
        return rows >= 512 && !(reinterpret_cast<uintptr_t>(src) & 15) && !(reinterpret_cast<uintptr_t>(dst) & 3);
    }
}
#endif
