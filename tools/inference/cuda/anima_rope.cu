// From tools/inference: nvcc --cubin -arch=sm_89 --fmad=false cuda/anima_rope.cu -o anima_rope_sm89.cubin
// Normalized Q/K use dense BHSD or BSHD storage, with FP32 angles [tokens, 128].
// Keep the FP32 products and sum separately rounded, as in Diffusers' split-half RoPE.
using bf16_bits = unsigned short;

__device__ __forceinline__ float unpack(bf16_bits x) {
    return __uint_as_float(static_cast<unsigned>(x) << 16);
}

__device__ __forceinline__ bf16_bits pack(float x) {
    bf16_bits result;
    asm("cvt.rn.bf16.f32 %0, %1;" : "=h"(result) : "f"(x));
    return result;
}

__device__ __forceinline__ void rotate(const bf16_bits* input, bf16_bits* output,
                                        float cos_lo, float cos_hi, float sin_lo, float sin_hi) {
    float lo = unpack(input[0]);
    float hi = unpack(input[64]);
    output[0] = pack(__fadd_rn(__fmul_rn(lo, cos_lo), __fmul_rn(-hi, sin_lo)));
    output[64] = pack(__fadd_rn(__fmul_rn(hi, cos_hi), __fmul_rn(lo, sin_hi)));
}

extern "C" __global__ void huiyu_anima_rope_bf16_v1(
        const bf16_bits* q, const bf16_bits* k, const float* cosine, const float* sine,
        bf16_bits* out_q, bf16_bits* out_k, int heads, long long head_stride, long long token_stride) {
    const int head = blockIdx.y * 4 + threadIdx.x / 64;
    if (head >= heads) return;
    const int col = threadIdx.x % 64;
    const long long token = blockIdx.x;
    const long long batch_offset = static_cast<long long>(blockIdx.z) * gridDim.x * heads * 128;
    const long long offset = batch_offset + head * head_stride + token * token_stride + col;
    const long long angle = token * 128 + col;
    const float cos_lo = cosine[angle], cos_hi = cosine[angle + 64];
    const float sin_lo = sine[angle], sin_hi = sine[angle + 64];
    rotate(q + offset, out_q + offset, cos_lo, cos_hi, sin_lo, sin_hi);
    rotate(k + offset, out_k + offset, cos_lo, cos_hi, sin_lo, sin_hi);
}

// PyTorch 2.8 CUDA mean over 128 contiguous FP32 values uses one warp:
// four values per lane, then adjacent pairs, groups of four, and so on.
__device__ __forceinline__ void rms_rotate(const bf16_bits* input, const bf16_bits* weight,
        const float* cosine, const float* sine, bf16_bits* output, float eps) {
    const int lane = threadIdx.x % 32;
    float x[4], sum = 0.f;
    #pragma unroll
    for (int i = 0; i < 4; ++i) {
        x[i] = unpack(input[lane + 32 * i]);
        sum = __fadd_rn(sum, __fmul_rn(x[i], x[i]));
    }
    #pragma unroll
    for (int step = 1; step < 32; step *= 2) {
        sum = __fadd_rn(sum, __shfl_down_sync(0xffffffff, sum, step));
    }
    const float mean = __fmul_rn(__shfl_sync(0xffffffff, sum, 0), 1.f / 128.f);
    const float inv = rsqrtf(__fadd_rn(mean, eps));
    #pragma unroll
    for (int i = 0; i < 4; ++i) {
        const int col = lane + 32 * i;
        const float normalized = unpack(pack(__fmul_rn(x[i], inv)));
        x[i] = unpack(pack(__fmul_rn(normalized, unpack(weight[col]))));
    }
    #pragma unroll
    for (int i = 0; i < 4; ++i) {
        const int col = lane + 32 * i;
        const float other = i < 2 ? -x[i + 2] : x[i - 2];
        output[col] = pack(__fadd_rn(__fmul_rn(x[i], cosine[col]), __fmul_rn(other, sine[col])));
    }
}

extern "C" __global__ void huiyu_anima_rms_rope_bf16_v1(
        const bf16_bits* q, const bf16_bits* k, const float* cosine, const float* sine,
        bf16_bits* out_q, bf16_bits* out_k, int heads, long long head_stride, long long token_stride,
        const bf16_bits* wq, const bf16_bits* wk, float eps_q, float eps_k) {
    const int head = blockIdx.y * 8 + threadIdx.x / 32;
    if (head >= heads) return;
    const long long token = blockIdx.x;
    const long long batch_offset = static_cast<long long>(blockIdx.z) * gridDim.x * heads * 128;
    const long long offset = batch_offset + head * head_stride + token * token_stride;
    rms_rotate(q + offset, wq, cosine + token * 128, sine + token * 128, out_q + offset, eps_q);
    rms_rotate(k + offset, wk, cosine + token * 128, sine + token * 128, out_k + offset, eps_k);
}
