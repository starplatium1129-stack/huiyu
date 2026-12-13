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
} // namespace h3
