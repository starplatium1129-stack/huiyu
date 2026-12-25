#pragma once
namespace h3 {
__device__ inline float bf(float x) { return float(B(x)); }
template<bool maximum = false>
__device__ float reduce(float value) {
    __shared__ float sums[32];
    for (int step = 16; step; step /= 2) {
        float other = __shfl_xor_sync(0xffffffff,value,step);
        value = maximum ? fmaxf(value,other) : value+other;
    }
    if (threadIdx.x % 32 == 0) sums[threadIdx.x / 32] = value;
    __syncthreads();
    int lane = threadIdx.x%32;
    value = lane < blockDim.x/32 ? sums[lane] : 0;
    for (int step = 16; step; step /= 2) {
        float other = __shfl_xor_sync(0xffffffff,value,step);
        value = maximum ? fmaxf(value,other) : value+other;
    }
    return value;
}

// Four radix-4 butterflies implement ConvRot's normalized 256-wide basis.
// Inputs and intermediates stay in registers/shared memory until the row max.
__global__ void rotate(const B *x, B *rotated) {
    __shared__ float tmp[256];
    int t = threadIdx.x, i = blockIdx.x*256+t;
    float v = float(x[i]);
    #pragma unroll
    for (int step = 1; step <= 64; step *= 4) {
        tmp[t] = v;
        __syncthreads();
        v = (v+tmp[t^step]) + (tmp[t^(2*step)]-tmp[t^(3*step)]);
        __syncthreads();
    }
    rotated[i] = B(v*(1.f/16));
}

__global__ void quantize(const B *rot, int8_t *out, float *scales, int width) {
    int first = blockIdx.x*width;
    float peak = 0;
    for (int i = threadIdx.x; i < width; i += blockDim.x)
        peak = fmaxf(peak,fabsf(float(rot[first+i])));
    float s = fmaxf(reduce<true>(peak)/127.f,1.e-30f);
    if (!threadIdx.x) scales[blockIdx.x] = s;
    for (int i = threadIdx.x; i < width; i += blockDim.x) {
        int v = __float2int_rn(bf(float(rot[first+i])/bf(s)));
        out[first+i] = int8_t(min(127,max(-128,v)));
    }
}
__global__ void dequant(const int *acc, const float *sx, const float *sw, B *out, int width) {
    int i = blockIdx.x*256+threadIdx.x;
    out[i] = B(float(acc[i])*(sx[i/width]*sw[i%width]));
}
__global__ void addTurbo(B *dst, const B *delta, float loraScale) {
    int i = blockIdx.x*256+threadIdx.x;
    dst[i] = B(float(dst[i])+float(delta[i])*loraScale);
}
// Fused bit-exact ConvRot (256-wide butterfly) + row-absmax + INT8 quantization.
// Keeps rotated BF16 values in per-thread registers (0 B SMEM vs 28.7 KB sRot)
// and uses warp shuffles for intra-warp butterfly steps (halving __syncthreads).
__global__ void rotateQuantize(const B *x, int8_t *out, float *scales, int width) {
    __shared__ float tmp[256];
    B rReg[F / 256];
    int t = threadIdx.x;
    int first = blockIdx.x * width;
    float peak = 0;
    int chunk = 0;
    for (int base = 0; base < width; base += 256, ++chunk) {
        float v = float(x[first + base + t]);
        // Steps 1 and 4 stay strictly within a 32-thread warp: use shuffles, zero barriers.
        {
            float v1 = __shfl_xor_sync(0xffffffffu, v, 1);
            float v2 = __shfl_xor_sync(0xffffffffu, v, 2);
            float v3 = __shfl_xor_sync(0xffffffffu, v, 3);
            v = (v + v1) + (v2 - v3);
        }
        {
            float v1 = __shfl_xor_sync(0xffffffffu, v, 4);
            float v2 = __shfl_xor_sync(0xffffffffu, v, 8);
            float v3 = __shfl_xor_sync(0xffffffffu, v, 12);
            v = (v + v1) + (v2 - v3);
        }
        #pragma unroll
        for (int step = 16; step <= 64; step *= 4) {
            tmp[t] = v;
            __syncthreads();
            v = (v + tmp[t ^ step]) + (tmp[t ^ (2 * step)] - tmp[t ^ (3 * step)]);
            __syncthreads();
        }
        B r = B(v * (1.f / 16));
        rReg[chunk] = r;
        peak = fmaxf(peak, fabsf(float(r)));
    }
    float s = fmaxf(reduce<true>(peak) / 127.f, 1.e-30f);
    if (!t) scales[blockIdx.x] = s;
    float sBf = bf(s);
    for (int c = 0, base = 0; base < width; base += 256, ++c) {
        int v = __float2int_rn(bf(float(rReg[c]) / sBf));
        out[first + base + t] = int8_t(min(127, max(-128, v)));
    }
}
// Fused bit-exact INT32 dequant + Turbo LoRA delta addition (eliminates extra BF16 global round-trip).
__global__ void dequantAddTurbo(const int *acc, const float *sx, const float *sw,
                                const B *delta, B *out, int width, float loraScale) {
    int i = blockIdx.x * 256 + threadIdx.x;
    B baseVal = B(float(acc[i]) * (sx[i / width] * sw[i % width]));
    out[i] = B(float(baseVal) + float(delta[i]) * loraScale);
}
__global__ void swiglu(const B *both, B *out) {
    int i = blockIdx.x*256+threadIdx.x, base = i+i/F*F;
    float g = float(both[base]);
    out[i] = B(bf(g/(1.f+expf(-g)))*float(both[base+F]));
}
__global__ void residual(B *x, const B *delta, const B *table, const int *indices) {
    int i = blockIdx.x*256+threadIdx.x;
    float v = float(delta[i]);
    if (table) v = bf(v*float(table[indices[i/H]*6*H+i%H]));
    x[i] = B(float(x[i])+v);
}

__global__ void rms(const B *x, const B *weights, B *out, const B *table, const int *indices) {
    int row = blockIdx.x*H;
    float ss = 0;
    for (int d = threadIdx.x; d < H; d += blockDim.x) {
        float v = float(x[row+d]);
        ss += v*v;
    }
    float inv = rsqrtf(reduce(ss)/H+1.e-5f);
    for (int d = threadIdx.x; d < H; d += blockDim.x) {
        float v = bf(float(x[row+d])*inv*float(weights[d]));
        if (table) {
            int idx = indices[blockIdx.x]*6*H+d;
            v = bf(v*bf(1.f+float(table[idx+H])))+float(table[idx]);
        }
        out[row+d] = B(v);
    }
}
__global__ void ropeTable(const float *pos, const float *freq, B *out) {
    int i = blockIdx.x*48+threadIdx.x;
    float phase = pos[i/16]*freq[i%16];
    out[2*i] = B(cosf(phase));
    out[2*i+1] = B(sinf(phase));
}
__global__ void normalizeHeads(B *qkv, const B *q, const B *k, const B *rope) {
    __shared__ float row[D];
    int token = blockIdx.x/(Heads*2), h = blockIdx.x%(Heads*2);
    int d = threadIdx.x, i = token*3*A + h*D+d;
    float v = float(qkv[i]);
    float norm = rsqrtf(reduce(v*v)/D+1.e-5f);
    v = bf(v*norm*float(h < Heads ? q[d] : k[d]));
    row[d] = v;
    __syncthreads();
    if (rope && d < 96) {
        int j = 2*(token*48+d%48);
        float other = d < 48 ? -row[d+48] : row[d-48];
        v = bf(v*float(rope[j])) + bf(other*float(rope[j+1]));
    }
    qkv[i] = B(v);
}

__global__ void modulation(const __half *w, const __half *bias, const float *curve, B *out) {
    int i = blockIdx.x*256+threadIdx.x, col = i%(18*H);
    float v = 0;
    #pragma unroll
    for (int j = 0; j < 8; ++j) v += float(w[col*8+j])*curve[i/(18*H)*8+j];
    out[i] = B(v+float(bias[col]));
}
__global__ void textBias(const float *values, B *out, const B *bias) {
    int i = blockIdx.x*256+threadIdx.x;
    out[i] = B(values[i]+float(bias[i%H]));
}
__global__ void scatter(const float *in, const float *bias, const int *idx, B *x) {
    int i = blockIdx.x*256+threadIdx.x;
    x[idx[i/H]*H+i%H] = B(in[i]+bias[i%H]);
}
__global__ void scatterText(const B *in, const int *idx, B *x) {
    int i = blockIdx.x*256+threadIdx.x;
    x[idx[i/H]*H+i%H] = in[i];
}
__global__ void gatherHead(const B *norm, const int *idx, const __half *w, const __half *bias,
                           const float *curve, float *out) {
    int i = blockIdx.x*256+threadIdx.x, d = i%H;
    float add = 0, scale = 0;
    #pragma unroll
    for (int j = 0; j < 8; ++j) {
        add += float(w[d*8+j])*curve[j];
        scale += float(w[(d+H)*8+j])*curve[j];
    }
    out[i] = float(norm[idx[i/H]*H+d])*(1.f+(scale+float(bias[d+H])))+(add+float(bias[d]));
}
__global__ void euler(float *x, const float *velocity, const float *bias, int width, int count,
                      float sigma, float ratio) {
    int i = blockIdx.x*256+threadIdx.x;
    if (i >= count) return;
    float v = velocity[i]+bias[i%width];
    float clean = __fadd_rn(x[i],__fmul_rn(1.f-(1.f-sigma),v));
    x[i] = __fadd_rn(__fmul_rn(ratio,x[i]),__fmul_rn(1.f-ratio,clean));
}
} // namespace h3
