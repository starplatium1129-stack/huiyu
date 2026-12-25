#pragma once
namespace h3 {
// One warp owns 16 queries. Four warps share a 64-key window. Maintain
// (max, denominator, numerator) across windows instead of storing N*N scores.
__device__ inline unsigned pair(B a, B b) {
    return unsigned(__bfloat16_as_ushort(a)) | unsigned(__bfloat16_as_ushort(b)) << 16;
}
__device__ inline unsigned pair(__half a, __half b) {
    return unsigned(__half_as_ushort(a)) | unsigned(__half_as_ushort(b)) << 16;
}
template<class T>
__device__ inline unsigned load2(const T *p) {
    return *reinterpret_cast<const unsigned *>(p);
}
template<class T>
__device__ inline void mma(float *c, unsigned a0, unsigned a1, unsigned a2, unsigned a3,
                           unsigned b0, unsigned b1) {
    if constexpr (std::is_same_v<T,B>) {
        asm volatile("mma.sync.aligned.m16n8k16.row.col.f32.bf16.bf16.f32 "
                 "{%0,%1,%2,%3}, {%4,%5,%6,%7}, {%8,%9}, {%0,%1,%2,%3};"
                 : "+f"(c[0]), "+f"(c[1]), "+f"(c[2]), "+f"(c[3])
                 : "r"(a0), "r"(a1), "r"(a2), "r"(a3), "r"(b0), "r"(b1));
    } else {
        asm volatile("mma.sync.aligned.m16n8k16.row.col.f32.f16.f16.f32 "
                 "{%0,%1,%2,%3}, {%4,%5,%6,%7}, {%8,%9}, {%0,%1,%2,%3};"
                 : "+f"(c[0]), "+f"(c[1]), "+f"(c[2]), "+f"(c[3])
                 : "r"(a0), "r"(a1), "r"(a2), "r"(a3), "r"(b0), "r"(b1));
    }
}

template<class T, int dim, int heads, int active = dim, bool causal = false>
__global__ void attention(const T *qkv, T *out, int n) {
    constexpr int pitch = dim+8, span = dim*heads, width = dim/8;
    __shared__ T kv[2][64][pitch];
    int warp = threadIdx.x / 32, row = threadIdx.x % 32 / 4, col = threadIdx.x % 4 * 2;
    int first = blockIdx.x * 64 + warp * 16 + row;
    int head = blockIdx.y * dim;
    unsigned q[dim/16][4];
    #pragma unroll
    for (int k = 0; k < dim/16; k++) {
        #pragma unroll
        for (int i = 0; i < 4; i++) {
            int r = first + 8*(i%2);
            q[k][i] = r < n ? load2(qkv + r*3*span + head + k*16 + col + (i/2)*8) : 0;
        }
    }
    float sum[2] = {}, high[2] = {-CUDART_INF_F,-CUDART_INF_F}, acc[width][4] = {};
    for (int pos = 0; pos < n; pos += 64) {
        __syncthreads();
        for (int i = threadIdx.x; i < 2*64*width; i += 128) {
            int v = i / (64*width), r = i/width % 64, d = (i%width)*8;
            int offset = (pos+r)*3*span + (v+1)*span + head + d;
            *reinterpret_cast<uint4 *>(&kv[v][r][d]) = pos+r < n
                ? *reinterpret_cast<const uint4 *>(qkv+offset) : make_uint4(0,0,0,0);
        }
        __syncthreads();
        float score[8][4] = {};
        #pragma unroll
        for (int k = 0; k < dim/16; ++k) {
            #pragma unroll
            for (int j = 0; j < 8; ++j) {
                const T *key = &kv[0][8*j+row][16*k+col];
                mma<T>(score[j],q[k][0],q[k][1],q[k][2],q[k][3],load2(key),load2(key+8));
            }
        }
        unsigned p[8][2];
        #pragma unroll
        for (int i = 0; i < 2; ++i) {
            float m = high[i];
            #pragma unroll
            for (int j = 0; j < 8; ++j) {
                #pragma unroll
                for (int l = 0; l < 2; ++l) {
                    float &s = score[j][2*i+l];
                    int key = pos+8*j+col+l;
                    constexpr float scale = active == 128 ? 0.08838834764831844f :
                                            active == 72 ? 0.117851130197758f : 0.125f;
                    s = key < n && (!causal || key <= first+i*8) ? s*scale : -CUDART_INF_F;
                    m = fmaxf(m,s);
                }
            }
            m = fmaxf(m,__shfl_xor_sync(0xffffffff,m,1));
            m = fmaxf(m,__shfl_xor_sync(0xffffffff,m,2));
            float back = __expf(high[i]-m), partial = 0;
            high[i] = m;
            #pragma unroll
            for (int j = 0; j < 8; ++j) {
                float a = __expf(score[j][i*2]-m), b = __expf(score[j][i*2+1]-m);
                partial += a+b;
                p[j][i] = pair(T(a),T(b));
            }
            partial += __shfl_xor_sync(0xffffffff,partial,1);
            partial += __shfl_xor_sync(0xffffffff,partial,2);
            sum[i] = sum[i]*back+partial;
            #pragma unroll
            for (int j = 0; j < width; ++j) {
                acc[j][i*2] *= back;
                acc[j][i*2+1] *= back;
            }
        }
        #pragma unroll
        for (int k = 0; k < 8; k += 2) {
            #pragma unroll
            for (int d = 0; d < width; ++d) {
                int c = d*8 + row, r = k*8 + col;
                unsigned b0 = pair(kv[1][r][c],kv[1][r+1][c]);
                unsigned b1 = pair(kv[1][r+8][c],kv[1][r+9][c]);
                mma<T>(acc[d],p[k][0],p[k][1],p[k+1][0],p[k+1][1],b0,b1);
            }
        }
    }
    #pragma unroll
    for (int d = 0; d < width; ++d) {
        #pragma unroll
        for (int i = 0; i < 4; ++i) {
            int r = first+(i/2)*8;
            if (r < n) out[r*span+head+d*8+col+i%2] = T(acc[d][i]/sum[i/2]);
        }
    }
}

// Native BF16 Sol-Attn (arXiv:2607.24027) on packed [n, 3, heads, dim] QKV with
// sink_conditioning block protection (text + reference/keyframe + audio tokens)
// and single-pass Approximate Tail Correction in log2 online-softmax.
constexpr int SOL_BLOCK = 64;

__device__ inline float solWarpReduceSum(float x) {
    #pragma unroll
    for (int offset = 16; offset > 0; offset >>= 1)
        x += __shfl_xor_sync(0xffffffff, x, offset);
    return x;
}

template<class T, int dim, int heads>
__global__ void solSummaries(const T *qkv, T *kc, T *vc, float *qm, int n, int blocks) {
    constexpr int span = dim * heads;
    const int d = threadIdx.x;
    const int b = blockIdx.x;
    const int h = blockIdx.y;
    const int start = b * SOL_BLOCK;
    const int count = min(SOL_BLOCK, max(0, n - start));
    float sq = 0.f, sk = 0.f, sv = 0.f;
    const int headOff = h * dim + d;
    for (int i = 0; i < count; ++i) {
        const size_t base = size_t(start + i) * 3 * span + headOff;
        sq += float(qkv[base]);
        sk += float(qkv[base + span]);
        sv += float(qkv[base + 2 * span]);
    }
    const size_t outIdx = (size_t(h) * blocks + b) * dim + d;
    const float inv = count ? (1.f / count) : 0.f;
    qm[outIdx] = sq * inv;
    kc[outIdx] = T(sk * inv);
    vc[outIdx] = T(sv);
}

template<class T, int dim>
__global__ void solStats(const T *kc, float *stats, int blocks) {
    const int d = threadIdx.x;
    const int h = blockIdx.x;
    float sum = 0.f, sumSq = 0.f;
    for (int b = 0; b < blocks; ++b) {
        float v = float(kc[(size_t(h) * blocks + b) * dim + d]);
        sum += v;
        sumSq += v * v;
    }
    const float mean = sum / blocks;
    const float var = fmaxf(sumSq / blocks - mean * mean, 0.f);
    stats[size_t(h) * 2 * dim + d] = mean;
    stats[size_t(h) * 2 * dim + dim + d] = var;
}

template<int dim>
__global__ void solThresholds(const float *qm, const float *stats, float *thresholds,
                              int blocks, float scaleLog2, float tau) {
    const int d = threadIdx.x;
    const int b = blockIdx.x;
    const int h = blockIdx.y;
    const float q = qm[(size_t(h) * blocks + b) * dim + d];
    float mean = solWarpReduceSum(q * stats[size_t(h) * 2 * dim + d]);
    float var  = solWarpReduceSum(q * q * stats[size_t(h) * 2 * dim + dim + d]);
    __shared__ float sMean[4], sVar[4];
    if ((d & 31) == 0) {
        sMean[d >> 5] = mean;
        sVar[d >> 5]  = var;
    }
    __syncthreads();
    if (d == 0) {
        const float m = sMean[0] + sMean[1] + sMean[2] + sMean[3];
        const float v = sVar[0] + sVar[1] + sVar[2] + sVar[3];
        thresholds[size_t(h) * blocks + b] =
            m * scaleLog2 + tau * sqrtf(fmaxf(v * scaleLog2 * scaleLog2, 0.f) + 1.e-6f);
    }
}

template<class T, int dim, int heads>
__global__ void solForward(const T *qkv, const T *kc, const T *vc, const float *thresholds,
                           T *out, int n, int blocks, int sinkBlocks) {
    constexpr int pitch = dim + 8, span = dim * heads, width = dim / 8;
    constexpr float scaleLog2 = 0.08838834764831844f * 1.4426950408889634f; // (1/sqrt(128)) * log2(e)
    __shared__ T kv[2][64][pitch];
    __shared__ float routes[4][64];
    __shared__ uint8_t exact[64];

    const int warp = threadIdx.x / 32;
    const int lane = threadIdx.x % 32;
    const int row = lane / 4;
    const int col = (lane % 4) * 2;
    const int qBlock = blockIdx.x;
    const int qStart = qBlock * 64;
    const int qLen = min(64, max(0, n - qStart));
    const int first = qStart + warp * 16 + row;
    const int h = blockIdx.y;
    const int head = h * dim;

    unsigned q[dim / 16][4];
    #pragma unroll
    for (int k = 0; k < dim / 16; ++k) {
        #pragma unroll
        for (int i = 0; i < 4; ++i) {
            int r = first + 8 * (i % 2);
            q[k][i] = r < n ? load2(qkv + size_t(r) * 3 * span + head + k * 16 + col + (i / 2) * 8) : 0;
        }
    }

    const float threshold = thresholds[size_t(h) * blocks + qBlock];
    const bool qIsSink = qBlock < sinkBlocks;
    float sum[2] = {}, high[2] = {-CUDART_INF_F, -CUDART_INF_F}, acc[width][4] = {};

    for (int group = 0; group < blocks; group += 64) {
        __syncthreads();
        for (int i = threadIdx.x; i < 2 * 64 * width; i += 128) {
            int v = i / (64 * width), r = (i / width) % 64, d = (i % width) * 8;
            int gb = group + r;
            const T *src = v ? vc : kc;
            *reinterpret_cast<uint4 *>(&kv[v][r][d]) = gb < blocks
                ? *reinterpret_cast<const uint4 *>(src + (size_t(h) * blocks + gb) * dim + d)
                : make_uint4(0, 0, 0, 0);
        }
        __syncthreads();

        // Proxy scores Q_warp x kc_group^T
        float score[8][4] = {};
        #pragma unroll
        for (int k = 0; k < dim / 16; ++k) {
            #pragma unroll
            for (int j = 0; j < 8; ++j) {
                const T *key = &kv[0][8 * j + row][16 * k + col];
                mma<T>(score[j], q[k][0], q[k][1], q[k][2], q[k][3], load2(key), load2(key + 8));
            }
        }
        // Reduce mean score per KV block across all 64 queries of this block
        #pragma unroll
        for (int j = 0; j < 8; ++j) {
            #pragma unroll
            for (int l = 0; l < 2; ++l) {
                float s0 = (first < n) ? score[j][l] * scaleLog2 : 0.f;
                float s1 = (first + 8 < n) ? score[j][2 + l] * scaleLog2 : 0.f;
                float s = s0 + s1;
                s += __shfl_xor_sync(0xffffffff, s, 4);
                s += __shfl_xor_sync(0xffffffff, s, 8);
                s += __shfl_xor_sync(0xffffffff, s, 16);
                if (lane < 4) {
                    routes[warp][8 * j + 2 * lane + l] = s;
                }
            }
        }
        __syncthreads();
        if (threadIdx.x < 64) {
            const int gb = group + threadIdx.x;
            const float meanScore = (routes[0][threadIdx.x] + routes[1][threadIdx.x]
                                   + routes[2][threadIdx.x] + routes[3][threadIdx.x]) / float(max(qLen, 1));
            exact[threadIdx.x] = (gb < blocks) && (qIsSink || gb < sinkBlocks ||
                                  abs(qBlock - gb) <= 1 || meanScore > threshold);
        }
        __syncthreads();

        // Approximate Tail Correction for skipped (!exact) blocks in this group
        bool anyProxy = false;
        #pragma unroll
        for (int b = 0; b < 64; ++b) {
            if (group + b < blocks && !exact[b]) { anyProxy = true; break; }
        }
        if (anyProxy) {
            unsigned p[8][2];
            #pragma unroll
            for (int i = 0; i < 2; ++i) {
                float m = high[i];
                #pragma unroll
                for (int j = 0; j < 8; ++j) {
                    #pragma unroll
                    for (int l = 0; l < 2; ++l) {
                        float &s = score[j][2 * i + l];
                        int blk = 8 * j + col + l;
                        int gb = group + blk;
                        bool valid = (gb < blocks) && !exact[blk];
                        s = valid ? s * scaleLog2 : -CUDART_INF_F;
                        m = fmaxf(m, s);
                    }
                }
                m = fmaxf(m, __shfl_xor_sync(0xffffffff, m, 1));
                m = fmaxf(m, __shfl_xor_sync(0xffffffff, m, 2));
                float back = (high[i] == -CUDART_INF_F || m == -CUDART_INF_F) ? 0.f : exp2f(high[i] - m);
                high[i] = m;
                float partial = 0.f;
                #pragma unroll
                for (int j = 0; j < 8; ++j) {
                    int b0 = 8 * j + col, b1 = b0 + 1;
                    float a = (score[j][i * 2] == -CUDART_INF_F) ? 0.f : exp2f(score[j][i * 2] - m);
                    float b = (score[j][i * 2 + 1] == -CUDART_INF_F) ? 0.f : exp2f(score[j][i * 2 + 1] - m);
                    int cnt0 = min(64, max(0, n - (group + b0) * 64));
                    int cnt1 = min(64, max(0, n - (group + b1) * 64));
                    partial += a * cnt0 + b * cnt1;
                    p[j][i] = pair(T(a), T(b));
                }
                partial += __shfl_xor_sync(0xffffffff, partial, 1);
                partial += __shfl_xor_sync(0xffffffff, partial, 2);
                sum[i] = sum[i] * back + partial;
                #pragma unroll
                for (int j = 0; j < width; ++j) {
                    acc[j][i * 2] *= back;
                    acc[j][i * 2 + 1] *= back;
                }
            }
            #pragma unroll
            for (int k = 0; k < 8; k += 2) {
                #pragma unroll
                for (int d = 0; d < width; ++d) {
                    int c = d * 8 + row, r = k * 8 + col;
                    unsigned b0 = pair(kv[1][r][c], kv[1][r + 1][c]);
                    unsigned b1 = pair(kv[1][r + 8][c], kv[1][r + 9][c]);
                    mma<T>(acc[d], p[k][0], p[k][1], p[k + 1][0], p[k + 1][1], b0, b1);
                }
            }
        }

        // Exact attention for selected (exact[blk] == 1) blocks
        for (int blk = 0; blk < 64 && group + blk < blocks; ++blk) {
            if (!exact[blk]) continue;
            const int pos = (group + blk) * 64;
            __syncthreads();
            for (int i = threadIdx.x; i < 2 * 64 * width; i += 128) {
                int v = i / (64 * width), r = (i / width) % 64, d = (i % width) * 8;
                size_t offset = size_t(pos + r) * 3 * span + (v + 1) * span + head + d;
                *reinterpret_cast<uint4 *>(&kv[v][r][d]) = (pos + r < n)
                    ? *reinterpret_cast<const uint4 *>(qkv + offset)
                    : make_uint4(0, 0, 0, 0);
            }
            __syncthreads();
            float eScore[8][4] = {};
            #pragma unroll
            for (int k = 0; k < dim / 16; ++k) {
                #pragma unroll
                for (int j = 0; j < 8; ++j) {
                    const T *key = &kv[0][8 * j + row][16 * k + col];
                    mma<T>(eScore[j], q[k][0], q[k][1], q[k][2], q[k][3], load2(key), load2(key + 8));
                }
            }
            unsigned p[8][2];
            #pragma unroll
            for (int i = 0; i < 2; ++i) {
                float m = high[i];
                #pragma unroll
                for (int j = 0; j < 8; ++j) {
                    #pragma unroll
                    for (int l = 0; l < 2; ++l) {
                        float &s = eScore[j][2 * i + l];
                        int key = pos + 8 * j + col + l;
                        s = (key < n) ? s * scaleLog2 : -CUDART_INF_F;
                        m = fmaxf(m, s);
                    }
                }
                m = fmaxf(m, __shfl_xor_sync(0xffffffff, m, 1));
                m = fmaxf(m, __shfl_xor_sync(0xffffffff, m, 2));
                float back = (high[i] == -CUDART_INF_F || m == -CUDART_INF_F) ? 0.f : exp2f(high[i] - m);
                high[i] = m;
                float partial = 0.f;
                #pragma unroll
                for (int j = 0; j < 8; ++j) {
                    float a = (eScore[j][i * 2] == -CUDART_INF_F) ? 0.f : exp2f(eScore[j][i * 2] - m);
                    float b = (eScore[j][i * 2 + 1] == -CUDART_INF_F) ? 0.f : exp2f(eScore[j][i * 2 + 1] - m);
                    partial += a + b;
                    p[j][i] = pair(T(a), T(b));
                }
                partial += __shfl_xor_sync(0xffffffff, partial, 1);
                partial += __shfl_xor_sync(0xffffffff, partial, 2);
                sum[i] = sum[i] * back + partial;
                #pragma unroll
                for (int j = 0; j < width; ++j) {
                    acc[j][i * 2] *= back;
                    acc[j][i * 2 + 1] *= back;
                }
            }
            #pragma unroll
            for (int k = 0; k < 8; k += 2) {
                #pragma unroll
                for (int d = 0; d < width; ++d) {
                    int c = d * 8 + row, r = k * 8 + col;
                    unsigned b0 = pair(kv[1][r][c], kv[1][r + 1][c]);
                    unsigned b1 = pair(kv[1][r + 8][c], kv[1][r + 9][c]);
                    mma<T>(acc[d], p[k][0], p[k][1], p[k + 1][0], p[k + 1][1], b0, b1);
                }
            }
        }
    }

    #pragma unroll
    for (int d = 0; d < width; ++d) {
        #pragma unroll
        for (int i = 0; i < 4; ++i) {
            int r = first + (i / 2) * 8;
            if (r < n) out[size_t(r) * span + head + d * 8 + col + (i % 2)] = T(acc[d][i] / sum[i / 2]);
        }
    }
}
} // namespace h3
