#include "h3.h"
#include <cuda_bf16.h>
#include <cuda_fp16.h>
#include <cuda_runtime.h>
#include <math_constants.h>
#include <cmath>
#include <cstdlib>
#include <cstring>
#include <future>
#include <cublas_v2.h>
#include <cublasLt.h>

namespace h3 {
using B = __nv_bfloat16;
constexpr int H = 5376, Heads = 56, D = 128, A = Heads*D, F = 14336;
constexpr size_t MiB = 1ull<<20;

enum class LowBitPolicy { Off, Auto, Fp8, Fp8Fast };
inline LowBitPolicy lowBitPolicy() {
    const char *env = std::getenv("HUIYU_H3_LOWBIT");
    if (!env || !*env || std::strcmp(env, "auto") == 0) return LowBitPolicy::Auto;
    if (std::strcmp(env, "off") == 0 || std::strcmp(env, "0") == 0) return LowBitPolicy::Off;
    if (std::strcmp(env, "fp8-fast") == 0) return LowBitPolicy::Fp8Fast;
    if (std::strcmp(env, "fp8") == 0 || std::strcmp(env, "1") == 0) return LowBitPolicy::Fp8;
    return LowBitPolicy::Auto;
}
inline bool supportsNativeFp8(const cudaDeviceProp &prop) {
    return prop.major > 8 || (prop.major == 8 && prop.minor >= 9);
}
void check(cudaError_t err) {
    if (err == cudaErrorMemoryAllocation)
        throw std::runtime_error(string("OOM: ") + cudaGetErrorString(err));
    if (err != cudaSuccess) throw std::runtime_error(cudaGetErrorString(err));
}
void check(cublasStatus_t err) {
    if (err != CUBLAS_STATUS_SUCCESS) throw std::runtime_error(cublasGetStatusString(err));
}
} // namespace h3


#include "ops.cuh"
#include "attention.cuh"
#include "weights.cuh"

namespace h3 {
struct Blas {
    cublasHandle_t handle{};
    Blas() { check(cublasCreate(&handle)); }
    ~Blas() { cublasDestroy(handle); }

    // All files store [out,in]. Interpreting them as transposed views
    // avoids repacking the matrices or keeping a second weight cache.
    template<class T, class U>
    void linear(const T *x, const T *w, U *y, int n, int in, int out) {
        constexpr bool byte = sizeof(T) == 1;
        constexpr auto type = byte ? CUDA_R_8I : sizeof(T) == 2 ? CUDA_R_16BF : CUDA_R_32F;
        static_assert(sizeof(T)==sizeof(U) || sizeof(U)==4);
        constexpr auto dest = byte ? CUDA_R_32I : sizeof(U)==4 ? CUDA_R_32F : type;
        float one = 1, zero = 0;
        int unit = 1, none = 0;
        check(cublasGemmEx(handle,CUBLAS_OP_T,CUBLAS_OP_N,out,n,in,
            byte ? static_cast<void *>(&unit) : &one,w,type,in,x,type,in,
            byte ? static_cast<void *>(&none) : &zero,y,dest,out,
            byte ? CUBLAS_COMPUTE_32I : CUBLAS_COMPUTE_32F,CUBLAS_GEMM_DEFAULT));
    }
    void linearBatched(const B *x, const B *w, B *y, int m, int in, int out, int batches) {
        float one = 1, zero = 0;
        check(cublasGemmStridedBatchedEx(handle,CUBLAS_OP_T,CUBLAS_OP_N,out,m,in,&one,
            w,CUDA_R_16BF,in,size_t(out)*in,
            x,CUDA_R_16BF,in*batches,in,
            &zero,y,CUDA_R_16BF,out*batches,out,
            batches,CUBLAS_COMPUTE_32F,CUBLAS_GEMM_DEFAULT));
    }
};

struct Pass {
    static constexpr int chunk = 512;
    Device gpu;
    Blas blas;
    const Options &options;
    int n, tile;
    B *hidden, *qkv, *attended, *normalized, *projected, *expanded, *gated;
    B *rot, *low, *delta, *table, *rope, *context;
    B *solKc = nullptr, *solVc = nullptr;
    int *acc, *indices;
    int8_t *quant;
    float *scale, *curve, *fp, *velocity;
    float *solQm = nullptr, *solStatsBuf = nullptr, *solThresh = nullptr;
    int solBlocks = 0;
    int solSinkBlocks = 0;
    bool useSolAttn = false;
    float solTau = 0.0f;
    bool fuseLowBit = true;
    bool debug = false;

    Pass(const Options &opt, int rows, int textRows) : options(opt), n(rows), tile(std::min(n,chunk)) {
        fuseLowBit = (lowBitPolicy() != LowBitPolicy::Off);
        useSolAttn = opt.useSolAttn && rows > 512;
        solTau = opt.solTau;
        if (const char *tauEnv = std::getenv("HUIYU_H3_SOL_TAU"); tauEnv && *tauEnv) {
            useSolAttn = rows > 512;
            solTau = std::strtof(tauEnv, nullptr);
            if (solTau < -50.f) useSolAttn = false;
        }
        solBlocks = (rows + SOL_BLOCK - 1) / SOL_BLOCK;
        solSinkBlocks = (opt.sinkTokens + SOL_BLOCK - 1) / SOL_BLOCK;
        hidden = gpu.get<B>(n*H);
        qkv = gpu.get<B>(n*3*A);
        attended = gpu.get<B>(n*A);
        normalized = gpu.get<B>(n*H);
        projected = gpu.get<B>(n*H);
        context = gpu.get<B>(textRows*H);
        expanded = gpu.get<B>(tile*2*F);
        gated = gpu.get<B>(tile*F);
        rot = fuseLowBit ? nullptr : gpu.get<B>(tile*F);
        low = gpu.get<B>(tile*384);
        delta = gpu.get<B>(tile*2*F);
        table = gpu.get<B>(3*18*H);
        rope = gpu.get<B>(n*96);
        acc = gpu.get<int>(tile*2*F);
        indices = gpu.get<int>(n);
        quant = gpu.get<int8_t>(tile*F);
        scale = gpu.get<float>(tile);
        curve = gpu.get<float>(3*8);
        fp = gpu.get<float>(tile*H);
        velocity = gpu.get<float>(tile*96);
        if (useSolAttn) {
            solKc = gpu.get<B>(size_t(Heads) * solBlocks * D);
            solVc = gpu.get<B>(size_t(Heads) * solBlocks * D);
            solQm = gpu.get<float>(size_t(Heads) * solBlocks * D);
            solStatsBuf = gpu.get<float>(size_t(Heads) * 2 * D);
            solThresh = gpu.get<float>(size_t(Heads) * solBlocks);
        }
    }

    template<class T> void dump(const string &name, const T *src, size_t count) {
        if (!debug) return;
        std::vector<T> vals(count);
        check(cudaMemcpy(vals.data(),src,count*sizeof(T),cudaMemcpyDeviceToHost));
        trace(options,name,vals.data(),count*sizeof(T));
    }

    void project(const Slot &slot, const Projection &p, const B *x, B *y, int rows) {
        for (int start = 0; start < rows; start += tile) {
            int m = std::min(tile,rows-start);
            auto input = x+start*p.in;
            auto out = y+start*p.out;
            if (slot.tag->main) {
                if (fuseLowBit) {
                    rotateQuantize<<<m,256>>>(input,quant,scale,p.in);
                    blas.linear(quant,slot.at<int8_t>(p.matrix),acc,m,p.in,p.out);
                    blas.linear(input,slot.at<B>(p.down),low,m,p.in,p.rank);
                    if (p.compact) blas.linearBatched(low,slot.at<B>(p.up),delta,m,p.rank/3,p.out/3,3);
                    else blas.linear(low,slot.at<B>(p.up),delta,m,p.rank,p.out);
                    dequantAddTurbo<<<m*p.out/256,256>>>(acc,scale,slot.at<float>(p.scales),delta,out,p.out,p.scale);
                    continue;
                }
                rotate<<<m*p.in/256,256>>>(input,rot);
                quantize<<<m,256>>>(rot,quant,scale,p.in);
                blas.linear(quant,slot.at<int8_t>(p.matrix),acc,m,p.in,p.out);
                dequant<<<m*p.out/256,256>>>(acc,scale,slot.at<float>(p.scales),out,p.out);
            } else {
                blas.linear(input,slot.at<B>(p.matrix),out,m,p.in,p.out);
            }
            blas.linear(input,slot.at<B>(p.down),low,m,p.in,p.rank);
            if (p.compact) blas.linearBatched(low,slot.at<B>(p.up),delta,m,p.rank/3,p.out/3,3);
            else blas.linear(low,slot.at<B>(p.up),delta,m,p.rank,p.out);
            addTurbo<<<m*p.out/256,256>>>(out,delta,p.scale);
        }
    }

    void block(Slot &slot, int rows, int layer) {
        const Layer &w = *slot.tag;
        B *mod = w.main ? table : nullptr;
        if (mod) modulation<<<3*18*H/256,256>>>(slot.at<__half>(w.mod),slot.at<__half>(w.bias),curve,mod);
        rms<<<rows,256>>>(hidden,slot.at<B>(w.normA),normalized,mod,indices);
        project(slot,w.qkv,normalized,qkv,rows);
        if (debug && layer == 0) {
            dump("block0in",hidden,std::min(32,rows)*H);
            dump("qkvin",normalized,std::min(32,rows)*H);
            dump("qkv",qkv,std::min(32,rows)*3*A);
        }
        normalizeHeads<<<rows*Heads*2,D>>>(qkv,slot.at<B>(w.q),slot.at<B>(w.k),w.main ? rope : nullptr);
        if (w.main && useSolAttn) {
            constexpr float scaleLog2 = 0.08838834764831844f * 1.4426950408889634f;
            solSummaries<B,D,Heads><<<dim3(solBlocks,Heads),D>>>(qkv,solKc,solVc,solQm,rows,solBlocks);
            solStats<B,D><<<Heads,D>>>(solKc,solStatsBuf,solBlocks);
            solThresholds<D><<<dim3(solBlocks,Heads),D>>>(solQm,solStatsBuf,solThresh,solBlocks,scaleLog2,solTau);
            solForward<B,D,Heads><<<dim3(solBlocks,Heads),128>>>(qkv,solKc,solVc,solThresh,attended,rows,solBlocks,solSinkBlocks);
        } else {
            attention<B,D,Heads><<<dim3((rows+63)/64,Heads),128>>>(qkv,attended,rows);
        }
        project(slot,w.attn,attended,projected,rows);
        residual<<<rows*H/256,256>>>(hidden,projected,mod ? mod+2*H : nullptr,indices);
        rms<<<rows,256>>>(hidden,slot.at<B>(w.normF),normalized,mod ? mod+3*H : nullptr,indices);
        for (int start = 0; start < rows; start += tile) {
            int m = std::min(tile,rows-start);
            project(slot,w.expand,normalized+start*H,expanded,m);
            swiglu<<<m*F/256,256>>>(expanded,gated);
            project(slot,w.contract,gated,projected+start*H,m);
        }
        residual<<<rows*H/256,256>>>(hidden,projected,mod ? mod+5*H : nullptr,indices);
        slot.consumed.record(nullptr);
        check(cudaGetLastError());
        if (debug && (layer == 0 || layer == 1 || layer == 10 || layer == 49))
            dump("block"+std::to_string(layer),hidden,std::min(32,rows)*H);
    }
};

struct Track {
    int rows, width, prefix, *ids;
    float *samples, *embed, *bias, *head, *offset;
    float shift;
    Track(Device &g, const Source &base, const std::vector<int> &order, bool video, int ref)
            : rows(int(order.size())), width(video ? 96 : 32), prefix(ref), shift(video ? 12.f : 3.f) {
        string name = video ? "video" : "audio";
        ids = g.copy(order);
        samples = g.get<float>(rows*width);
        embed = g.weight<float>(base.tensor(name+"_patch_proj.weight","F32",{H,width}));
        bias = g.weight<float>(base.tensor(name+"_patch_proj.bias","F32",{H}));
        head = g.weight<float>(base.tensor("final_layer."+name+"_out.weight","F32",{width,H}));
        offset = g.weight<float>(base.tensor("final_layer."+name+"_out.bias","F32",{width}));
    }
    float sigma(int step) const {
        float t = 1.f-0.25f*step;
        return shift*t/(1.f+(shift-1.f)*t);
    }
    void pack(Pass &p) const {
        for (int start = 0; start < rows; start += p.tile) {
            int count = std::min(p.tile,rows-start);
            p.blas.linear(samples+start*width,embed,p.fp,count,width,H);
            scatter<<<count*H/256,256>>>(p.fp,bias,ids+start,p.hidden);
        }
    }
    void step(Pass &p, int step, const float *time, const __half *w, const __half *b) const {
        float s = sigma(step), ratio = sigma(step+1)/s;
        for (int start = prefix; start < rows; start += p.tile) {
            int count = std::min(p.tile,rows-start);
            gatherHead<<<count*H/256,256>>>(p.normalized,ids+start,w,b,time,p.fp);
            p.blas.linear(p.fp,head,p.velocity,count,H,width);
            euler<<<(count*width+255)/256,256>>>(samples+start*width,p.velocity,offset,width,count*width,s,ratio);
        }
    }
};

// Only a bounded offline batch keeps device weights across jobs. The
// session owns one immutable revision. No activations or RNG state survive.
struct Resident {
    Device gpu;
    std::vector<char *> blocks;
    size_t stride = 0;
};

void infer(const Source &base, const Source &turbo, Input &x, const Options &opt) {
    cudaDeviceProp prop{};
    check(cudaGetDeviceProperties(&prop,0));
    require(prop.major >= 8, "requires Ampere or newer");
    size_t freeBytes,total;
    check(cudaMemGetInfo(&freeBytes,&total));
    size_t requested = opt.budgetMiB ? size_t(opt.budgetMiB)*MiB
        : std::clamp(freeBytes > 2560*MiB ? freeBytes-2560*MiB : 2048*MiB, 2048*MiB, 11264*MiB);
    if (opt.cache && *opt.cache) {
        size_t retained = (*opt.cache)->gpu.used;
        if (freeBytes < 4608*MiB || retained+1536*MiB >= requested)
            opt.cache->reset();
        freeBytes += retained;
    }
    require(freeBytes > 1536*MiB, "OOM: not enough free GPU memory");
    size_t budget = std::min(requested,freeBytes-1536*MiB);
    int n = x.videoRows+x.audioRows+x.textRows;
    require(size_t(n)*(4*H+4*A)*2+1350*MiB < budget, "OOM: sequence exceeds GPU budget");
    Pass p(opt,n,x.textRows);
    Device &g = p.gpu;
    Track video(g,base,x.videoIds,true,x.referenceRows), audio(g,base,x.audioIds,false,0);
    auto positions = g.copy(x.positions);
    auto freq = g.weight<float>(base.tensor("rope.inv_freq","F32",{16}));
    ropeTable<<<n,48>>>(positions,freq,p.rope);
    auto text = reinterpret_cast<B *>(g.copy(x.text));
    auto textIds = g.copy(x.textIds);
    auto cond = g.weight<B>(base.tensor("condition_proj.weight","BF16",{H,5120}));
    auto bias = g.weight<B>(base.tensor("condition_proj.bias","BF16",{H}));
    auto textNorm = g.weight<B>(base.tensor("token_refiner.final_norm.weight","BF16",{H}));
    auto norm = g.weight<B>(base.tensor("final_layer.norm.weight","BF16",{H}));
    auto outW = g.weight<__half>(base.tensor("final_layer.adaln_proj.linear.weight","F16",{2*H,8}));
    auto outB = g.weight<__half>(base.tensor("final_layer.adaln_proj.linear.bias","F16",{2*H}));
    std::vector<int> rows = x.tags;
    for (int i : x.audioIds) rows[i] += 3;
    for (int i = 0; i < x.referenceRows; ++i) rows[x.videoIds[i]] += 6;
    check(cudaMemcpy(p.indices,rows.data(),n*sizeof(int),cudaMemcpyHostToDevice));
    float table[1025*8];
    std::memcpy(table,base.tensor("adaln_t_table","F32",{1025,8}).data,sizeof table);
    std::vector<Layer> layers;
    for (int i = -2; i < 50; ++i) layers.emplace_back(base,turbo,i>=0,i<0?i+2:i);
    // The refiner runs once. Reuse its large slot as one half of the
    // streaming pair, then fill spare budget with persistent full blocks.
    const size_t large = layers[0].size, small = layers[2].size;
    for (auto &l : layers) require(l.size == (l.main ? small : large),"block size mismatch");
    require(g.used+large+small <= budget, "OOM: insufficient weight staging space");
    int keep = std::min<int>(48,int((budget-g.used-large-small)/small));
    auto slots = std::make_unique<Slot[]>(keep+2);
    slots[0].data = g.get<char>(large);
    slots[1].data = g.get<char>(small);
    std::shared_ptr<Resident> local;
    auto &cache = opt.cache ? *opt.cache : local;
    if (!cache || cache->stride != small || cache->blocks.size() > size_t(keep)) {
        cache.reset();
        cache = std::make_shared<Resident>();
        cache->stride = small;
    }
    int hits = int(cache->blocks.size());
    for (int i = 0; i < keep; ++i) {
        if (i < hits) slots[i+2].tag = &layers[i+2];
        else cache->blocks.push_back(cache->gpu.get<char>(small));
        slots[i+2].data = cache->blocks[i];
    }
    Upload upload;
    int view = std::min(50-keep,int(opt.viewBudget/small));
    fprintf(metrics,"gpu=%s rows=%d held=%d reused=%d buffers_mib=%zu mapped=%d sol=%d tau=%.2f sink_blocks=%d\n",prop.name,n,keep,hits,
           (g.used+cache->gpu.used)/MiB,view,p.useSolAttn ? 1 : 0,p.solTau,p.solSinkBlocks);
    auto reads = std::async(std::launch::async,[&] {
        for (int i = 50-view; i < 50; ++i) {
            checkpoint();
            std::vector<Blob> ranges;
            for (auto &part : layers[i+2].parts) ranges.push_back(part.blob);
            prefetch(ranges);
        }
    });
    std::vector<float> initialVideo = x.video, initialAudio = x.audio;
    for (int run = 0; run < opt.repeat; ++run) {
        auto start = Clock::now();
        size_t before = upload.bytes;
        p.debug = opt.trace && run == 0;
        check(cudaMemcpy(video.samples,initialVideo.data(),initialVideo.size()*4,cudaMemcpyHostToDevice));
        check(cudaMemcpy(audio.samples,initialAudio.data(),initialAudio.size()*4,cudaMemcpyHostToDevice));
        if (!run) {
            // Preserve the FP32 accumulator up to the bias epilogue. An
            // intermediate BF16 rounding here affects every denoising step.
            for (int i = 0; i < x.textRows; i += p.tile) {
                int count = std::min(p.tile,x.textRows-i);
                p.blas.linear(text+i*5120,cond,p.fp,count,5120,H);
                textBias<<<count*H/256,256>>>(p.fp,p.hidden+i*H,bias);
            }
            p.dump("context",p.hidden,std::min(x.textRows,32)*H);
            for (int i = 0; i < 2; ++i) {
                upload.stage(slots[0],layers[i]);
                p.block(slots[0],x.textRows,i-2);
            }
            rms<<<x.textRows,256>>>(p.hidden,textNorm,p.context,nullptr,nullptr);
            p.dump("refine",p.context,std::min(x.textRows,32)*H);
        }
        for (int step = 0; step < 4; ++step) {
            auto tick = Clock::now();
            float curve[24];
            float times[] = {1.f-video.sigma(step),1.f-audio.sigma(step),0.999f};
            for (int i = 0; i < 3; ++i) {
                float pos = 1024*times[i];
                int lo = int(pos);
                for (int j = 0; j < 8; ++j) {
                    int k = lo*8+j;
                    curve[i*8+j] = table[k]+(pos-lo)*(table[k+8]-table[k]);
                }
            }
            check(cudaMemcpy(p.curve,curve,sizeof curve,cudaMemcpyHostToDevice));
            video.pack(p);
            audio.pack(p);
            scatterText<<<x.textRows*H/256,256>>>(p.context,textIds,p.hidden);
            for (int i = 0; i < 50; ++i) {
                checkpoint();
                Slot &slot = slots[i < keep ? 2+i : (i-keep)%2];
                upload.stage(slot,layers[2+i],i>=50-view);
                p.block(slot,n,i);
            }
            p.debug = false;
            rms<<<n,256>>>(p.hidden,norm,p.normalized,nullptr,nullptr);
            video.step(p,step,p.curve,outW,outB);
            audio.step(p,step,p.curve+8,outW,outB);
            check(cudaDeviceSynchronize());
            stage("progress",step+1);
            fprintf(metrics,"run=%d step=%d step_s=%.4f\n",run+1,step+1,seconds(tick));
        }
        check(cudaMemcpy(x.video.data(),video.samples,x.video.size()*4,cudaMemcpyDeviceToHost));
        check(cudaMemcpy(x.audio.data(),audio.samples,x.audio.size()*4,cudaMemcpyDeviceToHost));
        fprintf(metrics,"run=%d loop_s=%.4f block_upload_mib=%.1f\n",run+1,seconds(start),(upload.bytes-before)/double(MiB));
    }
    reads.get();
    // Leave enough memory for the separate decoder phase on smaller cards.
    if (freeBytes < cache->gpu.used+4608*MiB) cache.reset();
}
} // namespace h3

#include "lightvae.cuh"
#include "audio.cuh"
#include "qwen.cuh"
#include "encoder.cuh"
#include "video_encode.cuh"
