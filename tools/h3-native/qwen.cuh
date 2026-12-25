#pragma once
#include <cuda_fp8.h>

namespace h3::qwen {
constexpr int V = 1152, E = 5120, M = 25600, Q = 8192, K = 1024;
__global__ void patches(const uint8_t *pixels, B *out, int w) {
    int i = blockIdx.x, j = threadIdx.x;
    int r = (i/4)/(w/32)*32+i/2%2*16+j/16;
    int c = (i/4)%(w/32)*32+i%2*16+j%16;
    for (int k = 0; k < 3; ++k) {
        B v = B(float(pixels[(r*w+c)*3+k])*(2.f/255)-1.f);
        out[i*1536+k*512+j] = v;
        out[i*1536+k*512+256+j] = v;
    }
}
__global__ void position(B *x, const B *grid, int w, int h) {
    int i = blockIdx.x, y = i/4/(w/2)*2+i/2%2, col = i/4%(w/2)*2+i%2;
    float r = 47.f*y/(h-1), c = 47.f*col/(w-1);
    int y0 = int(r), y1 = min(47,y0+1), x0 = int(c), x1 = min(47,x0+1);
    float dy = r-y0, dx = c-x0;
    for (int j = threadIdx.x; j < V; j += blockDim.x) {
        float a = float(grid[(y0*48+x0)*V+j])*(1-dx)+float(grid[(y0*48+x1)*V+j])*dx;
        float b = float(grid[(y1*48+x0)*V+j])*(1-dx)+float(grid[(y1*48+x1)*V+j])*dx;
        x[i*V+j] = B(float(x[i*V+j])+bf(a*(1-dy)+b*dy));
    }
}
__global__ void norm(const B *x, B *out, const B *weight, const B *bias, int width) {
    int row = blockIdx.x*width;
    float avg = 0, ss = 0;
    if (bias) {
        for (int j = threadIdx.x; j < width; j += blockDim.x) avg += float(x[row+j]);
        avg = reduce(avg)/width;
        __syncthreads();
    }
    for (int j = threadIdx.x; j < width; j += blockDim.x) {
        float v = float(x[row+j])-avg;
        ss += v*v;
    }
    float inv = rsqrtf(reduce(ss)/width+1.e-6f);
    for (int j = threadIdx.x; j < width; j += blockDim.x) {
        float v = (float(x[row+j])-avg)*inv;
        out[row+j] = B(bias ? v*float(weight[j])+float(bias[j]) : bf(v)*float(weight[j]));
    }
}
__global__ void gelu(B *x, int count, bool approximate) {
    int i = blockIdx.x*256+threadIdx.x;
    if (i >= count) return;
    float v = float(x[i]);
    float a = approximate ? tanhf(0.7978845608f*(v+0.044715f*v*v*v)) : erff(v*0.7071067812f);
    x[i] = B(0.5f*v*(1+a));
}
__global__ void add(B *x, const B *y, int count) {
    int i = blockIdx.x*256+threadIdx.x;
    if (i < count) x[i] = B(float(x[i])+float(y[i]));
}
// Pad the 72-wide visual heads for 16-wide tensor core operations. The
// attention scale is based on 72 channels, never the padded dimension.
__global__ void visionHeads(const B *qkv, B *out, int w) {
    int i = blockIdx.x/48, head = blockIdx.x%48, d = threadIdx.x;
    float val = 0;
    if (d < 72) {
        int base = (i*48+head)*72;
        val = float(qkv[base+d]);
        if (head < 32) {
            int y = i/4/(w/2)*2+i/2%2, x = i/4%(w/2)*2+i%2;
            float phase = (d%36 < 18 ? y : x)*powf(10000.f,-(d%18)/18.f);
            float other = d < 36 ? -float(qkv[base+d+36]) : float(qkv[base+d-36]);
            val = val*cosf(phase)+other*sinf(phase);
        }
    }
    out[blockIdx.x*80+d] = B(val);
}
__global__ void compact(const B *in, B *out) {
    int i = blockIdx.x*128+threadIdx.x;
    out[i] = in[i/72*80+i%72];
}

inline int grid(int n) { return (n+255)/256; }

__global__ void apply(const float *x, B *out, const B *bias, int count, int width, bool convolution) {
    int i = blockIdx.x*256+threadIdx.x;
    // The patch projection is a strided 3D convolution. Its BF16 output
    // is materialized before bias, unlike the fused linear projections.
    if (i < count) out[i] = B((convolution ? bf(x[i]) : x[i])+float(bias[i%width]));
}
void dump(const Options &opt, const string &name, const B *values, size_t count) {
    std::vector<uint16_t> buffer(count);
    check(cudaMemcpy(buffer.data(),values,count*2,cudaMemcpyDeviceToHost));
    trace(opt,name,buffer.data(),count*2);
}

struct Visual {
    Device g;
    Blas blas;
    const Source &src;
    B *x,*a,*b,*c,*param;
    float *tmp;
    uint8_t *pinned[2] = {nullptr, nullptr};
    size_t pinnedCap[2] = {0, 0};
    Event copied[2];
    bool copiedActive[2] = {false, false};
    int copySlot = 0;
    Visual(const Source &src,int n) : src(src) {
        x = g.get<B>(n*V);
        a = g.get<B>(n*4608);
        b = g.get<B>(n*4608);
        c = g.get<B>(n*4608);
        tmp = g.get<float>(n*4608);
        param = g.get<B>(4608*5120+5120);
    }
    ~Visual() {
        for (int s = 0; s < 2; ++s) {
            if (copiedActive[s]) cudaEventSynchronize(copied[s].value);
            if (pinned[s]) cudaFreeHost(pinned[s]);
        }
    }
    void copy(B *p, const string &key, std::vector<int> dims) {
        Blob data = src.tensor("visual."+key,"BF16",dims);
        int s = copySlot;
        copySlot ^= 1;
        if (copiedActive[s]) check(cudaEventSynchronize(copied[s].value));
        if (data.bytes > pinnedCap[s]) {
            if (pinned[s]) cudaFreeHost(pinned[s]);
            pinned[s] = nullptr;
            pinnedCap[s] = 0;
            check(cudaMallocHost(&pinned[s], data.bytes));
            pinnedCap[s] = data.bytes;
        }
        std::memcpy(pinned[s], data.data, data.bytes);
        check(cudaMemcpyAsync(p, pinned[s], data.bytes, cudaMemcpyHostToDevice));
        copied[s].record(nullptr);
        copiedActive[s] = true;
    }
    void linear(const string &key, const B *in, B *out, int n, int from, int to) {
        if (from == 1536) copy(param,key+".weight",{1152,3,2,16,16});
        else copy(param,key+".weight",{to,from});
        auto bias = param+from*to;
        copy(bias,key+".bias",{to});
        float one=1, zero=0;
        check(cublasGemmEx(blas.handle,CUBLAS_OP_T,CUBLAS_OP_N,to,n,from,&one,
            param,CUDA_R_16BF,from,in,CUDA_R_16BF,from,&zero,tmp,CUDA_R_32F,to,CUBLAS_COMPUTE_32F,CUBLAS_GEMM_DEFAULT));
        apply<<<grid(n*to),256>>>(tmp,out,bias,n*to,to,from==1536);
    }
    void normalized(const string &path, int rows, int width) {
        copy(param,path+".weight",{width});
        copy(param+width,path+".bias",{width});
        norm<<<rows,256>>>(x,a,param,param+width,width);
    }
    void merge(B *target, int n, int index) {
        string path = index == 3 ? "merger." : "deepstack_merger_list."+std::to_string(index)+".";
        int width = index == 3 ? V : 4*V;
        normalized(path+"norm",n*V/width,width);
        linear(path+"linear_fc1",a,b,n/4,4608,4608);
        gelu<<<grid(n*V),256>>>(b,n*V,false);
        linear(path+"linear_fc2",b,target,n/4,4608,E);
    }
    void encode(const std::vector<Reference> &refs, B *text, B *deep, int tokens, const Options &opt) {
        std::vector<int> widths, heights, counts, offsets;
        int total = 0;
        for (const auto &ref : refs) {
            int w = ref.w/16, h = ref.h/16, n = w*h;
            widths.push_back(w);
            heights.push_back(h);
            counts.push_back(n);
            offsets.push_back(total);
            total += n;
        }
        auto traceOpt = [&](size_t i) {
            Options image = opt;
            if (opt.trace && i) image.output += ".image"+std::to_string(i+1);
            return image;
        };
        for (size_t i = 0; i < refs.size(); ++i) {
            check(cudaMemcpy(b,refs[i].rgb.data(),refs[i].rgb.size(),cudaMemcpyHostToDevice));
            patches<<<counts[i],256>>>(reinterpret_cast<uint8_t *>(b),a+size_t(offsets[i])*1536,refs[i].w);
            if (opt.trace) dump(traceOpt(i),"pixels",a+size_t(offsets[i])*1536,size_t(counts[i])*1536);
        }
        linear("patch_embed.proj",a,x,total,1536,V);
        copy(param,"pos_embed.weight",{2304,V});
        for (size_t i = 0; i < refs.size(); ++i)
            position<<<counts[i],256>>>(x+size_t(offsets[i])*V,param,widths[i],heights[i]);
        auto scatterMerged = [&](B *dst) {
            for (size_t i = 0; i < refs.size(); ++i) {
                check(cudaMemcpy(dst+size_t(refs[i].start)*E,c+size_t(offsets[i]/4)*E,
                                 size_t(counts[i]/4)*E*2,cudaMemcpyDeviceToDevice));
            }
        };
        for (int layer = 0; layer < 27; ++layer) {
            checkpoint();
            string key = "blocks."+std::to_string(layer)+".";
            normalized(key+"norm1",total,V);
            linear(key+"attn.qkv",a,b,total,V,V*3);
            for (size_t i = 0; i < refs.size(); ++i) {
                visionHeads<<<counts[i]*48,80>>>(b+size_t(offsets[i])*V*3,c+size_t(offsets[i])*3840,widths[i]);
                attention<B,80,16,72><<<dim3((counts[i]+63)/64,16),128>>>(
                    c+size_t(offsets[i])*3840,a+size_t(offsets[i])*1280,counts[i]);
            }
            compact<<<total*V/128,128>>>(a,b);
            linear(key+"attn.proj",b,a,total,V,V);
            add<<<grid(total*V),256>>>(x,a,total*V);
            normalized(key+"norm2",total,V);
            linear(key+"mlp.linear_fc1",a,b,total,V,4304);
            gelu<<<grid(total*4304),256>>>(b,total*4304,true);
            linear(key+"mlp.linear_fc2",b,c,total,4304,V);
            add<<<grid(total*V),256>>>(x,c,total*V);
            if (layer == 8 || layer == 16 || layer == 24) {
                int j = layer/8-1;
                merge(c,total,j);
                scatterMerged(deep+size_t(j)*tokens*E);
            }
        }
        merge(c,total,3);
        scatterMerged(text);
        if (opt.trace) {
            for (size_t i = 0; i < refs.size(); ++i) {
                Options image = traceOpt(i);
                dump(image,"pool",text+size_t(refs[i].start)*E,size_t(counts[i]/4)*E);
                dump(image,"deep",deep+size_t(refs[i].start)*E,size_t(counts[i]/4)*E);
            }
        }
    }
};

// E2M1 values are paired high-nibble first. The block scales use
// cuBLAS's 128x4 tiling, with an extra tensor scale in float32.
__global__ void unpack(const uint8_t *weights, const uint8_t *scales, float gain, B *out, int width) {
    int i = blockIdx.x*256+threadIdx.x;
    int row = i/(width/2), group = i%(width/2)/8;
    int tile = row/128*(width/64)+group/4;
    int s = tile*512+(row%32)*16+(row%128)/32*4+group%4;
    __nv_fp8_e4m3 scale;
    scale.__x = scales[s];
    float multiplier = bf(float(scale)*bf(gain));
    int byte = weights[i];
    #pragma unroll
    for (int j = 0; j < 2; ++j) {
        int code = j ? byte & 15 : byte >> 4;
        int e = (code >> 1)&3;
        float value = e ? (1.f+0.5f*(code&1))*float(1<<(e-1)) : 0.5f*(code&1);
        out[2*i+j] = B((code&8 ? -value : value)*multiplier);
    }
}
// Unpack NVFP4 (E2M1 + 128x4 tiled E4M3 block scales) directly into FP8 E4M3.
// Since |e2m1| <= 6 and |scale| <= 448, dividing by 6 keeps every element strictly
// inside [-448, +448] without a max-reduction pass; cuBLASLt A_SCALE = 6.0f * gain.
__global__ void unpackFp8(const uint8_t *weights, const uint8_t *scales, __nv_fp8_e4m3 *out, int width) {
    int i = blockIdx.x*256+threadIdx.x;
    int row = i/(width/2), group = i%(width/2)/8;
    int tile = row/128*(width/64)+group/4;
    int s = tile*512+(row%32)*16+(row%128)/32*4+group%4;
    __nv_fp8_e4m3 scale;
    scale.__x = scales[s];
    float multiplier = float(scale) * (1.f / 6.f);
    int byte = weights[i];
    #pragma unroll
    for (int j = 0; j < 2; ++j) {
        int code = j ? byte & 15 : byte >> 4;
        int e = (code >> 1)&3;
        float value = e ? (1.f+0.5f*(code&1))*float(1<<(e-1)) : 0.5f*(code&1);
        out[2*i+j] = __nv_fp8_e4m3((code&8 ? -value : value)*multiplier);
    }
}
__global__ void absMaxBf16(const B *x, int count, unsigned *maxBits) {
    float localMax = 0.f;
    for (int i = blockIdx.x * blockDim.x + threadIdx.x; i < count; i += gridDim.x * blockDim.x) {
        localMax = fmaxf(localMax, fabsf(float(x[i])));
    }
    float blockMax = reduce<true>(localMax);
    if (threadIdx.x == 0) {
        unsigned bits = __float_as_uint(blockMax);
        atomicMax(maxBits, bits);
    }
}
__global__ void finalizeActFp8Scale(const unsigned *maxBits, float *scaleOut, float *invScaleOut) {
    if (threadIdx.x == 0 && blockIdx.x == 0) {
        float amax = __uint_as_float(*maxBits);
        float s = fmaxf(amax / 448.f, 1.e-12f);
        *scaleOut = s;
        *invScaleOut = 1.f / s;
    }
}
__global__ void castBf16ToFp8Pad(const B *x, __nv_fp8_e4m3 *out, const float *invScale,
                                  int n, int nPad, int width) {
    int i = blockIdx.x * 256 + threadIdx.x;
    int total = nPad * width;
    if (i >= total) return;
    int valid = n * width;
    if (i < valid) {
        float v = float(x[i]) * (*invScale);
        v = fminf(fmaxf(v, -448.f), 448.f);
        out[i] = __nv_fp8_e4m3(v);
    } else {
        out[i] = __nv_fp8_e4m3(0.f);
    }
}
__global__ void embed(const int8_t *rows, const float *scales, B *out) {
    int i = blockIdx.x*256+threadIdx.x;
    out[i] = B(rows[i]*scales[i/E]);
}
__global__ void scaleInput(B *x, const B *factor, int width) {
    int i = blockIdx.x*256+threadIdx.x;
    x[i] = B(float(x[i])*float(factor[i%width]));
}
__global__ void glu(B *gate, const B *value) {
    int i = blockIdx.x*256+threadIdx.x;
    float v = float(gate[i]);
    gate[i] = B(bf(v/(1+expf(-v)))*float(value[i]));
}
__global__ void phases(const int *coords, B *table) {
    int row = blockIdx.x, i = threadIdx.x;
    int axis = i < 60 ? i%3 : 0;
    float a = coords[row*3+axis]*powf(5000000.f,-i/64.f);
    table[row*128+2*i] = B(cosf(a));
    table[row*128+2*i+1] = B(sinf(a));
}
__global__ void heads(const B *q, const B *k, const B *v, const B *table, B *packed) {
    int row = blockIdx.x/64, head = blockIdx.x%64, d = threadIdx.x;
    const B *phase = table+row*128+2*(d%64);
    int at = row*Q*3+head*128+d;
    for (int type = 0; type < 2; ++type) {
        const B *src = type ? k+row*K+head/8*128 : q+row*Q+head*128;
        float other = d < 64 ? -float(src[d+64]) : float(src[d-64]);
        packed[at+type*Q] = B(bf(float(src[d])*float(phase[0]))+bf(other*float(phase[1])));
    }
    packed[at+2*Q] = v[row*K+head/8*128+d];
}
struct Language {
    static constexpr size_t page = 16*MiB;
    static constexpr size_t layerTiny = E+128+128+Q+E+M;
    static constexpr size_t ltWsSize = 32*MiB;
    Device g;
    Blas blas;
    cublasLtHandle_t lt = nullptr;
    const Source &src;
    int n, nPad;
    bool useFp8 = false;
    int8_t fp8FastAccum = 0;
    B *tmp,*q,*k,*v,*packed,*table,*gate,*up,*tiny,*matrix;
    __nv_fp8_e4m3 *matrixFp8 = nullptr, *actFp8 = nullptr;
    void *ltWs = nullptr;
    unsigned *dMaxBits = nullptr;
    float *dScaleA = nullptr, *dScaleB = nullptr, *dInvScaleB = nullptr;
    uint8_t *quant[2],*scales[2];
    uint8_t *host = nullptr;
    cudaStream_t uploadStream{};
    Event copied[2], ready[2], consumed[2];
    int nextHost = 0;
    struct Fp8Plan {
        bool valid = false;
        cublasLtMatmulDesc_t opDesc = nullptr;
        cublasLtMatrixLayout_t aDesc = nullptr, bDesc = nullptr, cDesc = nullptr, dDesc = nullptr;
        cublasLtMatmulAlgo_t algo{};
        ~Fp8Plan() {
            if (aDesc) cublasLtMatrixLayoutDestroy(aDesc);
            if (bDesc) cublasLtMatrixLayoutDestroy(bDesc);
            if (cDesc) cublasLtMatrixLayoutDestroy(cDesc);
            if (dDesc) cublasLtMatrixLayoutDestroy(dDesc);
            if (opDesc) cublasLtMatmulDescDestroy(opDesc);
        }
    };
    std::map<std::pair<int,int>, std::unique_ptr<Fp8Plan>> fp8Plans;

    Language(const Source &src, int tokens) : src(src), n(tokens), nPad((tokens+15)&~15) {
        cudaDeviceProp prop{};
        check(cudaGetDeviceProperties(&prop,0));
        LowBitPolicy pol = lowBitPolicy();
        // Per-tensor FP8 activation scaling on Ada is sensitive to Qwen3-VL outlier rows (norm > 2e4)
        // and Qwen3-VL streaming is I/O-bound, so keep Ada FP8 opt-in via HUIYU_H3_LOWBIT=fp8|fp8-fast.
        useFp8 = (pol == LowBitPolicy::Fp8 || pol == LowBitPolicy::Fp8Fast) && supportsNativeFp8(prop);
        fp8FastAccum = (pol == LowBitPolicy::Fp8Fast) ? 1 : 0;

        tmp = g.get<B>(nPad*Q);
        q = g.get<B>(nPad*Q);
        k = g.get<B>(nPad*K);
        v = g.get<B>(nPad*K);
        packed = g.get<B>(n*Q*3);
        table = g.get<B>(n*128);
        gate = g.get<B>(nPad*M);
        up = g.get<B>(nPad*M);
        tiny = g.get<B>(50*layerTiny);
        if (useFp8) {
            matrix = nullptr;
            matrixFp8 = g.get<__nv_fp8_e4m3>(E*M);
            actFp8 = g.get<__nv_fp8_e4m3>(nPad*M);
            ltWs = g.get<char>(ltWsSize);
            dMaxBits = g.get<unsigned>(1);
            dScaleA = g.get<float>(1);
            dScaleB = g.get<float>(1);
            dInvScaleB = g.get<float>(1);
            check(cublasLtCreate(&lt));
        } else {
            matrix = g.get<B>(E*M);
        }
        for (int s = 0; s < 2; ++s) {
            quant[s] = g.get<uint8_t>(E*M/2);
            scales[s] = g.get<uint8_t>(E*M/16);
        }
        check(cudaStreamCreateWithFlags(&uploadStream,cudaStreamNonBlocking));
        check(cudaMallocHost(&host,2*page));
        std::vector<B> hostTiny(50*layerTiny);
        for (int l = 0; l < 50; ++l) {
            string path = "model.layers."+std::to_string(l)+".";
            B *dst = hostTiny.data()+size_t(l)*layerTiny;
            auto pull = [&](const string &key, int width) {
                Blob b = src.tensor(key,"BF16",{width});
                b.reader->read(dst,b.offset,b.bytes);
                dst += width;
            };
            pull(path+"input_layernorm.weight",E);
            pull(path+"self_attn.q_norm.weight",128);
            pull(path+"self_attn.k_norm.weight",128);
            pull(path+"self_attn.o_proj.pre_quant_scale",Q);
            pull(path+"post_attention_layernorm.weight",E);
            pull(path+"mlp.down_proj.pre_quant_scale",M);
        }
        check(cudaMemcpy(tiny,hostTiny.data(),hostTiny.size()*sizeof(B),cudaMemcpyHostToDevice));
    }
    ~Language() {
        cudaStreamSynchronize(uploadStream);
        cudaDeviceSynchronize();
        fp8Plans.clear();
        if (lt) cublasLtDestroy(lt);
        cudaFreeHost(host);
        cudaStreamDestroy(uploadStream);
    }
    Fp8Plan *getFp8Plan(int from, int to) {
        auto key = std::make_pair(from, to);
        auto it = fp8Plans.find(key);
        if (it != fp8Plans.end()) return it->second.get();
        auto plan = std::make_unique<Fp8Plan>();
        cublasOperation_t opT = CUBLAS_OP_T, opN = CUBLAS_OP_N;
        if (cublasLtMatmulDescCreate(&plan->opDesc, CUBLAS_COMPUTE_32F, CUDA_R_32F) == CUBLAS_STATUS_SUCCESS &&
            cublasLtMatmulDescSetAttribute(plan->opDesc, CUBLASLT_MATMUL_DESC_TRANSA, &opT, sizeof(opT)) == CUBLAS_STATUS_SUCCESS &&
            cublasLtMatmulDescSetAttribute(plan->opDesc, CUBLASLT_MATMUL_DESC_TRANSB, &opN, sizeof(opN)) == CUBLAS_STATUS_SUCCESS &&
            cublasLtMatmulDescSetAttribute(plan->opDesc, CUBLASLT_MATMUL_DESC_FAST_ACCUM, &fp8FastAccum, sizeof(fp8FastAccum)) == CUBLAS_STATUS_SUCCESS &&
            cublasLtMatmulDescSetAttribute(plan->opDesc, CUBLASLT_MATMUL_DESC_A_SCALE_POINTER, &dScaleA, sizeof(dScaleA)) == CUBLAS_STATUS_SUCCESS &&
            cublasLtMatmulDescSetAttribute(plan->opDesc, CUBLASLT_MATMUL_DESC_B_SCALE_POINTER, &dScaleB, sizeof(dScaleB)) == CUBLAS_STATUS_SUCCESS &&
            cublasLtMatrixLayoutCreate(&plan->aDesc, CUDA_R_8F_E4M3, from, to, from) == CUBLAS_STATUS_SUCCESS &&
            cublasLtMatrixLayoutCreate(&plan->bDesc, CUDA_R_8F_E4M3, from, nPad, from) == CUBLAS_STATUS_SUCCESS &&
            cublasLtMatrixLayoutCreate(&plan->cDesc, CUDA_R_16BF, to, nPad, to) == CUBLAS_STATUS_SUCCESS &&
            cublasLtMatrixLayoutCreate(&plan->dDesc, CUDA_R_16BF, to, nPad, to) == CUBLAS_STATUS_SUCCESS) {
            cublasLtMatmulPreference_t pref = nullptr;
            if (cublasLtMatmulPreferenceCreate(&pref) == CUBLAS_STATUS_SUCCESS) {
                size_t ws = ltWsSize;
                cublasLtMatmulPreferenceSetAttribute(pref, CUBLASLT_MATMUL_PREF_MAX_WORKSPACE_BYTES, &ws, sizeof(ws));
                cublasLtMatmulHeuristicResult_t heur{};
                int ret = 0;
                if (cublasLtMatmulAlgoGetHeuristic(lt, plan->opDesc, plan->aDesc, plan->bDesc,
                                                   plan->cDesc, plan->dDesc, pref, 1, &heur, &ret) == CUBLAS_STATUS_SUCCESS &&
                    ret > 0) {
                    plan->algo = heur.algo;
                    plan->valid = true;
                }
                cublasLtMatmulPreferenceDestroy(pref);
            }
        }
        Fp8Plan *raw = plan.get();
        fp8Plans.emplace(key, std::move(plan));
        return raw;
    }
    void streamBlob(void *dest, Blob blob) {
        for (size_t offset = 0; offset < blob.bytes; offset += page) {
            size_t size = std::min(page,blob.bytes-offset);
            uint8_t *buf = host+size_t(nextHost)*page;
            check(cudaEventSynchronize(copied[nextHost].value));
            blob.reader->read(buf,blob.offset+offset,size);
            check(cudaMemcpyAsync(static_cast<char *>(dest)+offset,buf,size,cudaMemcpyHostToDevice,uploadStream));
            copied[nextHost].record(uploadStream);
            nextHost ^= 1;
        }
    }
    struct Staged {
        int slot, from, to;
        float gain;
    };
    Staged stage(int slot, const string &key, int from, int to) {
        consumed[slot].wait(uploadStream);
        float gain;
        std::memcpy(&gain,src.tensor(key+".weight_scale_2","F32",{}).data,4);
        streamBlob(quant[slot],src.tensor(key+".weight","U8",{to,from/2}));
        streamBlob(scales[slot],src.tensor(key+".weight_scale","F8_E4M3",{to,from/16}));
        ready[slot].record(uploadStream);
        return {slot,from,to,gain};
    }
    void exec(const Staged &s, B *x, B *y, const B *scalePtr = nullptr) {
        if (scalePtr) scaleInput<<<n*s.from/256,256>>>(x,scalePtr,s.from);
        ready[s.slot].wait(nullptr);
        if (useFp8) {
            Fp8Plan *plan = getFp8Plan(s.from, s.to);
            if (plan && plan->valid) {
                unpackFp8<<<s.to*s.from/512,256>>>(quant[s.slot],scales[s.slot],matrixFp8,s.from);
                consumed[s.slot].record(nullptr);
                float wScale = 6.f * s.gain;
                check(cudaMemcpyAsync(dScaleA, &wScale, 4, cudaMemcpyHostToDevice));
                check(cudaMemsetAsync(dMaxBits, 0, 4));
                int xCount = n * s.from;
                int redBlocks = std::min(128, (xCount + 255) / 256);
                absMaxBf16<<<redBlocks, 256>>>(x, xCount, dMaxBits);
                finalizeActFp8Scale<<<1, 1>>>(dMaxBits, dScaleB, dInvScaleB);
                castBf16ToFp8Pad<<<(nPad * s.from + 255) / 256, 256>>>(x, actFp8, dInvScaleB, n, nPad, s.from);
                float alpha = 1.f, beta = 0.f;
                check(cublasLtMatmul(lt, plan->opDesc, &alpha, matrixFp8, plan->aDesc,
                                     actFp8, plan->bDesc, &beta, y, plan->cDesc, y, plan->dDesc,
                                     &plan->algo, ltWs, ltWsSize, nullptr));
                return;
            }
            if (!matrix) matrix = g.get<B>(E*M);
        }
        unpack<<<s.to*s.from/512,256>>>(quant[s.slot],scales[s.slot],s.gain,matrix,s.from);
        consumed[s.slot].record(nullptr);
        blas.linear(x,matrix,y,n,s.from,s.to);
    }
    void run(B *x, const B *deep, const Request &job, const Options &opt) {
        std::vector<int> coords;
        int position = 0, i = 0;
        if (!job.fl2va) {
            for (auto &ref : job.refs) {
                while (i < ref.start) {
                    coords.insert(coords.end(),3,position++);
                    ++i;
                }
                int h = ref.h/32, w = ref.w/32;
                for (int j = 0; j < h*w; ++j) {
                    coords.insert(coords.end(),{position,position+j/w,position+j%w});
                    ++i;
                }
                position += std::max(h,w);
            }
        }
        while (i++ < n) coords.insert(coords.end(),3,position++);
        phases<<<n,64>>>(g.copy(coords),table);
        int cur = 0;
        Staged next = stage(cur,"model.layers.0.self_attn.q_proj",E,Q);
        auto step = [&](B *in, B *out, const string &nextKey, int nextFrom, int nextTo, const B *scalePtr = nullptr) {
            Staged runNow = next;
            exec(runNow,in,out,scalePtr);
            cur ^= 1;
            if (!nextKey.empty()) next = stage(cur,nextKey,nextFrom,nextTo);
        };
        for (int l = 0; l < 50; ++l) {
            checkpoint();
            string path = "model.layers."+std::to_string(l)+".";
            string a = path+"self_attn.", mlp = path+"mlp.";
            string nextLayerQ = l+1 < 50 ? "model.layers."+std::to_string(l+1)+".self_attn.q_proj" : "";
            const B *inNorm = tiny+size_t(l)*layerTiny;
            const B *qNorm = inNorm+E;
            const B *kNorm = qNorm+128;
            const B *oScale = kNorm+128;
            const B *postNorm = oScale+Q;
            const B *downScale = postNorm+E;
            norm<<<n,256>>>(x,tmp,inNorm,nullptr,E);
            step(tmp,q,a+"k_proj",E,K);
            step(tmp,k,a+"v_proj",E,K);
            step(tmp,v,a+"o_proj",Q,E);
            norm<<<n*64,256>>>(q,q,qNorm,nullptr,128);
            norm<<<n*8,256>>>(k,k,kNorm,nullptr,128);
            heads<<<n*64,128>>>(q,k,v,table,packed);
            attention<B,128,64,128,true><<<dim3((n+63)/64,64),128>>>(packed,tmp,n);
            step(tmp,q,mlp+"gate_proj",E,M,oScale);
            add<<<n*E/256,256>>>(x,q,n*E);
            norm<<<n,256>>>(x,tmp,postNorm,nullptr,E);
            step(tmp,gate,mlp+"up_proj",E,M);
            step(tmp,up,mlp+"down_proj",M,E);
            glu<<<n*M/256,256>>>(gate,up);
            step(gate,tmp,nextLayerQ,E,Q,downScale);
            add<<<n*E/256,256>>>(x,tmp,n*E);
            if (!l && opt.trace) dump(opt,"first",x,n*E);
            if (l < 3) add<<<n*E/256,256>>>(x,deep+l*n*E,n*E);
        }
    }
};
} // namespace h3::qwen

namespace h3 {
void conditionText(const Source &src, const Request &job, Input &x, const Options &opt) {
    using namespace qwen;
    Device g;
    int n = int(job.ids.size());
    auto rows = src.tensor("model.embed_tokens.weight","I8",{151936,E});
    auto scales = src.tensor("model.embed_tokens.weight_scale","F32",{151936,1});
    std::vector<int8_t> words(n*E);
    std::vector<float> factors(n);
    for (int i = 0; i < n; ++i) {
        int token = job.ids[i];
        require(token >= 0 && token < 151936,"token out of bounds");
        std::memcpy(words.data()+i*E,static_cast<const int8_t *>(rows.data)+token*E,E);
        std::memcpy(factors.data()+i,static_cast<const char *>(scales.data)+token*4,4);
    }
    auto text = g.get<B>(n*E);
    auto deep = g.get<B>(n*E*3);
    check(cudaMemset(deep,0,n*E*6));
    embed<<<n*E/256,256>>>(g.copy(words),g.copy(factors),text);
    auto visTick = Clock::now();
    int totalPatches = 0;
    if (!job.fl2va) {
        for (const auto &ref : job.refs) totalPatches += (ref.w/16)*(ref.h/16);
    }
    if (totalPatches > 0) {
        Visual encoder(src,totalPatches);
        encoder.encode(job.refs,text,deep,n,opt);
    }
    double visSec = seconds(visTick);
    if (opt.trace) dump(opt,"embeddings",text,n*E);
    auto langTick = Clock::now();
    Language encoder(src,n);
    encoder.run(text,deep,job,opt);
    double langSec = seconds(langTick);
    x.textRows = n;
    x.text.resize(n*E);
    check(cudaMemcpy(x.text.data(),text,n*E*2,cudaMemcpyDeviceToHost));
    fprintf(metrics,"text_rows=%d language_buffers_mib=%zu qwen_fp8=%d visual_s=%.4f lang_s=%.4f\n",
            n,(g.used+encoder.g.used)/MiB,encoder.useFp8 ? 1 : 0,visSec,langSec);
}
} // namespace h3
