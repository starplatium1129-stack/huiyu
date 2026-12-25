#include "voxcpm.h"
#include "tokenizer.hpp"
#include "wav_io.hpp"
#include "ops.cuh"
#include "audiovae.cuh"

#include <cmath>
#include <list>
#include <random>
#include <unordered_map>

namespace voxcpm {

namespace {

constexpr int kAudioStartToken = 101;
constexpr int kRefAudioStartToken = 103;
constexpr int kRefAudioEndToken = 104;
constexpr int kMaxPromptCache = 16;

enum class WeightKind {
    BF16,
    Q4_A32,
    I8_ROW,
};

struct LinearWeights {
    WeightKind kind = WeightKind::BF16;
    BF16 *w = nullptr;            // [N, K] BF16 (when kind == BF16)
    uint8_t *q4 = nullptr;        // [N, K/2] U8 (when kind == Q4_A32)
    __nv_bfloat162 *q4Meta = nullptr; // [N, K/32] BF16x2 (scale, zero_min)
    int8_t *i8 = nullptr;         // [N, K] I8 (when kind == I8_ROW)
    float *i8Scale = nullptr;     // [N] F32
    BF16 *bias = nullptr;         // [N] or nullptr
    BF16 *loraA = nullptr;        // [r, K] or nullptr
    BF16 *loraB = nullptr;        // [N, r] or nullptr
    int inDim = 0;
    int outDim = 0;
    int loraRank = 0;
    int loraCapRank = 0;
    float loraScale = 0.0f;
};

struct TransformerLayerWeights {
    BF16 *inputNorm = nullptr;
    BF16 *postNorm = nullptr;
    LinearWeights qProj;
    LinearWeights kProj;
    LinearWeights vProj;
    LinearWeights oProj;
    LinearWeights gateProj;
    LinearWeights upProj;
    LinearWeights downProj;
};

struct TransformerWeights {
    int numLayers = 0;
    int hiddenSize = 0;
    int ffnSize = 0;
    int numHeads = 0;
    int numKvHeads = 0;
    int headDim = 128;
    float rmsEps = 1e-5f;
    bool useRope = true;
    bool useMup = false;
    float scaleDepth = 1.4f;

    std::vector<TransformerLayerWeights> layers;
    BF16 *finalNorm = nullptr;
};

struct KvCache {
    int numLayers = 0;
    int numKvHeads = 2;
    int maxLen = 4096;
    int headDim = 128;
    std::vector<BF16 *> kLayers; // each [numKvHeads, maxLen, headDim]
    std::vector<BF16 *> vLayers;
};

struct PromptCacheEntry {
    string key;
    string promptText;
    std::vector<float> refAudioFeat;    // [refPatches, 4, 64]
    int refPatches = 0;
    std::vector<float> promptAudioFeat; // [promptPatches, 4, 64]
    int promptPatches = 0;
};

// Convert FP32 host array -> BF16 host vector
std::vector<uint16_t> fp32ToBf16Host(const float *src, size_t n) {
    std::vector<uint16_t> out(n);
    for (size_t i = 0; i < n; ++i) {
        __nv_bfloat16 b = __float2bfloat16(src[i]);
        std::memcpy(&out[i], &b, 2);
    }
    return out;
}

float roundToBf16Float(float x) {
    return __bfloat162float(__float2bfloat16(x));
}

} // namespace

struct VoxCPM2Engine::Impl {
    fs::path modelDir;
    bool enableCudaGraph = true;
    string quantPreference = "auto";
    string activeQuant = "unloaded";
    bool loaded = false;
    ModelConfig cfg;
    Tokenizer tokenizer;

    cudaStream_t stream = nullptr;
    cublasHandle_t blas = nullptr;
    void *dCublasWs = nullptr;

    std::vector<void *> modelAllocs;
    std::vector<void *> loraAllocs;
    size_t modelAllocBytes = 0;
    size_t loraAllocBytes = 0;

    // Host-mapped safetensors kept open when embed_tokens is looked up on CPU (0 MiB GPU VRAM)
    std::unique_ptr<SafetensorsFile> hostModelFile;
    const uint16_t *hostEmbedTokens = nullptr; // [vocab_size, 2048] BF16 in mmap
    BF16 *dGraphDequant = nullptr;             // 8 MiB scratch for DiT/LocEnc I8_ROW -> cuBLAS BF16 Tensor Core
    size_t graphDequantElems = 0;
    BF16 *dPrefillDequant = nullptr;           // temporary [maxN*maxK] BF16 only during prefill
    void *dPrefillArena = nullptr;             // reusable contiguous prefill scratch arena
    size_t prefillArenaBytes = 0;
    uint16_t *hTextEmbPinned = nullptr;        // reusable pinned host staging for hostEmbedTokens
    size_t hTextEmbPinnedElems = 0;

    // Base model weights (BF16 on GPU when not using host lookup)
    BF16 *embedTokens = nullptr; // [vocab_size, 2048]
    TransformerWeights baseLm;
    TransformerWeights residualLm;
    TransformerWeights featEncoder;
    TransformerWeights ditDecoder;

    // Local encoder extra weights
    BF16 *encSpecialToken = nullptr; // [1024]
    LinearWeights encInProj;         // 64 -> 1024

    // DiT extra weights
    LinearWeights ditInProj;          // 64 -> 1024
    LinearWeights ditCondProj;        // 64 -> 1024
    LinearWeights ditOutProj;         // 1024 -> 64
    LinearWeights ditTimeMlp1;        // 1024 -> 1024
    LinearWeights ditTimeMlp2;        // 1024 -> 1024
    LinearWeights ditDeltaTimeMlp1;   // 1024 -> 1024
    LinearWeights ditDeltaTimeMlp2;   // 1024 -> 1024

    // Projections, FSQ, Stop head
    LinearWeights fsqInProj;          // 2048 -> 512
    LinearWeights fsqOutProj;         // 512 -> 2048
    LinearWeights encToLmProj;        // 1024 -> 2048
    LinearWeights lmToDitProj;        // 2048 -> 1024
    LinearWeights resToDitProj;       // 2048 -> 1024
    LinearWeights fusionConcatProj;   // 4096 -> 2048
    LinearWeights stopProj;           // 2048 -> 2048
    LinearWeights stopHead;           // 2048 -> 2 (no bias)

    // Precomputed RoPE tables [max_length, 128] FP32
    float *dRopeCos = nullptr;
    float *dRopeSin = nullptr;

    // Precomputed DiT time embeddings for default n_timesteps=10 (9 active steps)
    int cachedTimesteps = 0;
    BF16 *dDitTimeEmbs = nullptr; // [maxSteps, 1024]
    std::vector<float> ditDtSteps;

    // AudioVAEV2
    AudioVAEV2 vae;

    // KV caches
    KvCache baseKv;
    KvCache resKv;

    // Fixed single-step / CUDA Graph buffers
    BF16 *dLmHidden = nullptr;     // [1, 2048]
    BF16 *dResHidden = nullptr;    // [1, 2048]
    BF16 *dPrefixCond = nullptr;   // [4, 64]
    BF16 *dDitX = nullptr;         // [4, 64]
    BF16 *dDitMu = nullptr;        // [2, 1024]
    BF16 *dDitCondProj = nullptr;  // [4, 1024]
    BF16 *dDitXProj = nullptr;     // [4, 1024]
    BF16 *dDitSeq = nullptr;       // [22, 1024]
    BF16 *dDitTail = nullptr;      // [8, 1024]
    BF16 *dDitEstOut = nullptr;    // [8, 64]
    BF16 *dEncIn = nullptr;        // [4, 1024]
    BF16 *dEncSeq = nullptr;       // [5, 1024]
    BF16 *dEncCls = nullptr;       // [1, 1024]
    BF16 *dCurrEmbed = nullptr;    // [1, 2048]
    BF16 *dFsqMid = nullptr;       // [1, 512]
    BF16 *dResConcat = nullptr;    // [1, 4096]
    BF16 *dResInput = nullptr;     // [1, 2048]
    BF16 *dStopMid = nullptr;      // [1, 2048]
    BF16 *dStopLogits = nullptr;   // [1, 2]
    float *dVaePatchIn = nullptr;  // [64, 4] FP32

    // Transformer step scratch buffers (reused across baseLm, resLm, featEnc, dit)
    // Max M in graphs is 22 (DiT), max hidden 2048, max FFN 6144, max Q 2048
    BF16 *dStepNorm = nullptr;     // [22, 2048]
    BF16 *dStepQ = nullptr;        // [22, 2048]
    BF16 *dStepK = nullptr;        // [22, 256]
    BF16 *dStepV = nullptr;        // [22, 256]
    BF16 *dStepAttnOut = nullptr;  // [22, 2048]
    BF16 *dStepProj = nullptr;     // [22, 2048]
    BF16 *dStepGate = nullptr;     // [22, 6144]
    BF16 *dStepUp = nullptr;       // [22, 6144]
    BF16 *dLoraTmp = nullptr;      // [22, 256] (supports LoRA rank up to 256)

    int *dPos = nullptr;
    int *dStopFlag = nullptr;
    float *dCfgValue = nullptr;

    // Pinned host buffers for zero-overhead H2D/D2H inside decode loop
    BF16 *hNoisePinned = nullptr;
    int *hStopPinned = nullptr;
    int16_t *hPcmPinned = nullptr;
    int *hNanPinned = nullptr;

    // CUDA Graphs
    bool graphsCaptured = false;
    int capturedTimesteps = 0;
    cudaGraph_t graphPatch = nullptr;
    cudaGraphExec_t graphPatchExec = nullptr;
    cudaGraph_t graphLmStep = nullptr;
    cudaGraphExec_t graphLmStepExec = nullptr;
    cudaGraph_t graphVaeChunk = nullptr;
    cudaGraphExec_t graphVaeChunkExec = nullptr;

    // Active LoRA state
    string activeLoraPath;
    int activeLoraRank = 0;

    // Prompt cache (LRU)
    std::list<PromptCacheEntry> promptLru;
    std::unordered_map<string, std::list<PromptCacheEntry>::iterator> promptMap;

    Impl(const fs::path &dir, bool graph, const string &quantPref)
        : modelDir(dir), enableCudaGraph(graph), quantPreference(quantPref.empty() ? "auto" : quantPref) {
        cfg = ModelConfig::load(modelDir / "config.json");
        tokenizer.load(modelDir / "tokenizer.json");
    }

    ~Impl() {
        reclaim();
    }

    void destroyGraphs() {
        if (graphPatchExec) { cudaGraphExecDestroy(graphPatchExec); graphPatchExec = nullptr; }
        if (graphPatch) { cudaGraphDestroy(graphPatch); graphPatch = nullptr; }
        if (graphLmStepExec) { cudaGraphExecDestroy(graphLmStepExec); graphLmStepExec = nullptr; }
        if (graphLmStep) { cudaGraphDestroy(graphLmStep); graphLmStep = nullptr; }
        if (graphVaeChunkExec) { cudaGraphExecDestroy(graphVaeChunkExec); graphVaeChunkExec = nullptr; }
        if (graphVaeChunk) { cudaGraphDestroy(graphVaeChunk); graphVaeChunk = nullptr; }
        graphsCaptured = false;
        capturedTimesteps = 0;
    }

    void clearLoraAllocs() {
        for (void *p : loraAllocs) cudaFree(p);
        loraAllocs.clear();
        loraAllocBytes = 0;
        auto resetL = [](TransformerWeights &tw) {
            for (auto &l : tw.layers) {
                for (auto *p : {&l.qProj, &l.kProj, &l.vProj, &l.oProj}) {
                    p->loraA = nullptr;
                    p->loraB = nullptr;
                    p->loraRank = 0;
                    p->loraCapRank = 0;
                    p->loraScale = 0.0f;
                }
            }
        };
        resetL(baseLm);
        resetL(residualLm);
        resetL(ditDecoder);
        for (auto *p : {&encToLmProj, &lmToDitProj, &resToDitProj, &fusionConcatProj}) {
            p->loraA = nullptr;
            p->loraB = nullptr;
            p->loraRank = 0;
            p->loraCapRank = 0;
            p->loraScale = 0.0f;
        }
        activeLoraPath.clear();
        activeLoraRank = 0;
    }

    void reclaim() {
        if (stream) cudaStreamSynchronize(stream);
        destroyGraphs();
        clearLoraAllocs();
        vae.release();
        for (void *p : modelAllocs) cudaFree(p);
        modelAllocs.clear();
        modelAllocBytes = 0;
        hostEmbedTokens = nullptr;
        hostModelFile.reset();
        dGraphDequant = nullptr;
        graphDequantElems = 0;
        dPrefillDequant = nullptr;
        if (dPrefillArena) { cudaFree(dPrefillArena); dPrefillArena = nullptr; }
        prefillArenaBytes = 0;
        if (hTextEmbPinned) { cudaFreeHost(hTextEmbPinned); hTextEmbPinned = nullptr; }
        hTextEmbPinnedElems = 0;
        if (hNoisePinned) { cudaFreeHost(hNoisePinned); hNoisePinned = nullptr; }
        if (hStopPinned) { cudaFreeHost(hStopPinned); hStopPinned = nullptr; }
        if (hPcmPinned) { cudaFreeHost(hPcmPinned); hPcmPinned = nullptr; }
        if (hNanPinned) { cudaFreeHost(hNanPinned); hNanPinned = nullptr; }
        if (dCublasWs) { cudaFree(dCublasWs); dCublasWs = nullptr; }
        if (blas) { cublasDestroy(blas); blas = nullptr; }
        if (stream) { cudaStreamDestroy(stream); stream = nullptr; }
        baseKv = KvCache{};
        resKv = KvCache{};
        baseLm = TransformerWeights{};
        residualLm = TransformerWeights{};
        featEncoder = TransformerWeights{};
        ditDecoder = TransformerWeights{};
        embedTokens = nullptr;
        cachedTimesteps = 0;
        activeQuant = "unloaded";
        loaded = false;
    }

    template <typename T>
    T *allocModel(size_t count) {
        T *p = nullptr;
        size_t bytes = count * sizeof(T);
        CUDA_CHECK(cudaMalloc(&p, bytes));
        modelAllocs.push_back(p);
        modelAllocBytes += bytes;
        return p;
    }

    template <typename T>
    T *uploadRawTensor(const SafetensorsFile &sf, const string &key, const string &expectedDtype,
                       const std::vector<int64_t> &expectedShape = {}) {
        auto tv = sf.get(key, expectedDtype, expectedShape);
        T *d = allocModel<T>(tv.bytes / sizeof(T));
        CUDA_CHECK(cudaMemcpy(d, tv.data, tv.bytes, cudaMemcpyHostToDevice));
        return d;
    }

    BF16 *uploadBf16Tensor(const SafetensorsFile &sf, const string &key,
                           const std::vector<int64_t> &expectedShape = {}) {
        return uploadRawTensor<BF16>(sf, key, "BF16", expectedShape);
    }

    LinearWeights loadLinear(const SafetensorsFile &sf, const string &prefix,
                             int inDim, int outDim, bool hasBias) {
        LinearWeights lw;
        lw.inDim = inDim;
        lw.outDim = outDim;
        string wKey = prefix + ".weight";
        if (sf.has(wKey + ".q4") && sf.has(wKey + ".meta")) {
            require((inDim & 31) == 0, "Q4_A32 requires inDim % 32 == 0 for " + wKey);
            lw.kind = WeightKind::Q4_A32;
            lw.q4 = uploadRawTensor<uint8_t>(sf, wKey + ".q4", "U8", {outDim, inDim / 2});
            lw.q4Meta = uploadRawTensor<__nv_bfloat162>(sf, wKey + ".meta", "BF16", {outDim, inDim / 32, 2});
        } else if (sf.has(wKey + ".i8") && sf.has(wKey + ".scale")) {
            lw.kind = WeightKind::I8_ROW;
            lw.i8 = uploadRawTensor<int8_t>(sf, wKey + ".i8", "I8", {outDim, inDim});
            lw.i8Scale = uploadRawTensor<float>(sf, wKey + ".scale", "F32", {outDim});
        } else {
            lw.kind = WeightKind::BF16;
            lw.w = uploadBf16Tensor(sf, wKey, {outDim, inDim});
        }
        if (hasBias) {
            lw.bias = uploadBf16Tensor(sf, prefix + ".bias", {outDim});
        }
        return lw;
    }

    TransformerWeights loadTransformer(const SafetensorsFile &sf, const string &prefix,
                                       int numLayers, int hidden, int ffn, int heads, int kvHeads,
                                       int headDim, bool useRope) {
        TransformerWeights tw;
        tw.numLayers = numLayers;
        tw.hiddenSize = hidden;
        tw.ffnSize = ffn;
        tw.numHeads = heads;
        tw.numKvHeads = kvHeads;
        tw.headDim = headDim;
        tw.rmsEps = cfg.lm.rms_norm_eps;
        tw.useRope = useRope;
        tw.useMup = cfg.lm.use_mup;
        tw.scaleDepth = cfg.lm.scale_depth;
        tw.layers.resize(size_t(numLayers));

        int qDim = heads * headDim;
        int kvDim = kvHeads * headDim;
        for (int i = 0; i < numLayers; ++i) {
            string pfx = prefix + ".layers." + std::to_string(i);
            auto &L = tw.layers[size_t(i)];
            L.inputNorm = uploadBf16Tensor(sf, pfx + ".input_layernorm.weight", {hidden});
            L.postNorm = uploadBf16Tensor(sf, pfx + ".post_attention_layernorm.weight", {hidden});
            L.qProj = loadLinear(sf, pfx + ".self_attn.q_proj", hidden, qDim, false);
            L.kProj = loadLinear(sf, pfx + ".self_attn.k_proj", hidden, kvDim, false);
            L.vProj = loadLinear(sf, pfx + ".self_attn.v_proj", hidden, kvDim, false);
            L.oProj = loadLinear(sf, pfx + ".self_attn.o_proj", qDim, hidden, false);
            L.gateProj = loadLinear(sf, pfx + ".mlp.gate_proj", hidden, ffn, false);
            L.upProj = loadLinear(sf, pfx + ".mlp.up_proj", hidden, ffn, false);
            L.downProj = loadLinear(sf, pfx + ".mlp.down_proj", ffn, hidden, false);
        }
        tw.finalNorm = uploadBf16Tensor(sf, prefix + ".norm.weight", {hidden});
        return tw;
    }

    void buildRopeTable() {
        int dim = cfg.lm.kv_channels;
        int half = dim / 2;
        int maxLen = cfg.max_length;
        double scale = double(cfg.lm.max_position_embeddings) / double(cfg.lm.original_max_position_embeddings);
        double scalingFactor = std::sqrt(1.0 + std::log(scale) / std::log(double(cfg.lm.original_max_position_embeddings)));
        const auto &factors = (cfg.lm.max_position_embeddings > cfg.lm.original_max_position_embeddings)
                                  ? cfg.lm.long_factor
                                  : cfg.lm.short_factor;

        std::vector<double> invFreq(half);
        for (int j = 0; j < half; ++j) {
            double ext = (j < int(factors.size())) ? double(factors[j]) : 1.0;
            invFreq[j] = (1.0 / std::pow(double(cfg.lm.rope_theta), double(2 * j) / double(dim))) / ext;
        }

        std::vector<float> cosTbl(size_t(maxLen) * dim);
        std::vector<float> sinTbl(size_t(maxLen) * dim);
        for (int t = 0; t < maxLen; ++t) {
            for (int j = 0; j < half; ++j) {
                double angle = double(t) * invFreq[j];
                float c = float(std::cos(angle) * scalingFactor);
                float s = float(std::sin(angle) * scalingFactor);
                cosTbl[size_t(t) * dim + j] = c;
                cosTbl[size_t(t) * dim + j + half] = c;
                sinTbl[size_t(t) * dim + j] = s;
                sinTbl[size_t(t) * dim + j + half] = s;
            }
        }
        dRopeCos = allocModel<float>(cosTbl.size());
        dRopeSin = allocModel<float>(sinTbl.size());
        CUDA_CHECK(cudaMemcpy(dRopeCos, cosTbl.data(), cosTbl.size() * 4, cudaMemcpyHostToDevice));
        CUDA_CHECK(cudaMemcpy(dRopeSin, sinTbl.data(), sinTbl.size() * 4, cudaMemcpyHostToDevice));
    }

    void precomputeDitTimeEmbs(int nTimesteps) {
        if (cachedTimesteps == nTimesteps && dDitTimeEmbs != nullptr) return;
        require(nTimesteps >= 2 && nTimesteps <= 64, "inference_timesteps must be in [2, 64]");

        // Match UnifiedCFM.forward t_span in BF16 with sway_sampling_coef = 1.0
        constexpr double kPi = 3.14159265358979323846;
        std::vector<float> tSpan(size_t(nTimesteps) + 1);
        for (int i = 0; i <= nTimesteps; ++i) {
            float lin = roundToBf16Float(1.0f - float(i) / float(nTimesteps));
            float sway = roundToBf16Float(float(std::cos(kPi * 0.5 * double(lin))) - 1.0f + lin);
            tSpan[i] = roundToBf16Float(lin + sway);
        }

        int zeroInitSteps = std::max(1, int(double(tSpan.size()) * 0.04));
        int activeSteps = nTimesteps - zeroInitSteps;
        require(activeSteps > 0 && activeSteps <= 64, "Invalid active CFM steps");

        ditDtSteps.resize(size_t(activeSteps));
        int H = cfg.dit.hidden_dim;
        int half = H / 2;
        double logFactor = std::log(10000.0) / double(half - 1);

        // Compute sinusoidal embeddings for each active step's t and for dt=0
        std::vector<uint16_t> sinT(size_t(activeSteps) * H);
        std::vector<uint16_t> sinDt(H);
        for (int j = 0; j < half; ++j) {
            // dt = 0 -> sin(0) = 0, cos(0) = 1
            __nv_bfloat16 s0 = __float2bfloat16(0.0f);
            __nv_bfloat16 c0 = __float2bfloat16(1.0f);
            std::memcpy(&sinDt[j], &s0, 2);
            std::memcpy(&sinDt[j + half], &c0, 2);
        }

        float tCur = tSpan[0];
        float dtCur = roundToBf16Float(tSpan[0] - tSpan[1]);
        int activeIdx = 0;
        for (int step = 1; step <= nTimesteps; ++step) {
            if (step > zeroInitSteps) {
                ditDtSteps[activeIdx] = dtCur;
                for (int j = 0; j < half; ++j) {
                    double freq = std::exp(double(j) * -logFactor);
                    double val = 1000.0 * double(tCur) * freq;
                    __nv_bfloat16 sv = __float2bfloat16(float(std::sin(val)));
                    __nv_bfloat16 cv = __float2bfloat16(float(std::cos(val)));
                    std::memcpy(&sinT[size_t(activeIdx) * H + j], &sv, 2);
                    std::memcpy(&sinT[size_t(activeIdx) * H + j + half], &cv, 2);
                }
                ++activeIdx;
            }
            tCur = roundToBf16Float(tCur - dtCur);
            if (step < nTimesteps) {
                dtCur = roundToBf16Float(tCur - tSpan[step + 1]);
            }
        }

        // Run time_mlp(sinT) + delta_time_mlp(sinDt) on GPU into dDitTimeEmbs
        BF16 *dIn = nullptr, *dMid = nullptr, *dDtIn = nullptr, *dDtOut = nullptr;
        CUDA_CHECK(cudaMalloc(&dIn, size_t(activeSteps) * H * 2));
        CUDA_CHECK(cudaMalloc(&dMid, size_t(activeSteps) * H * 2));
        CUDA_CHECK(cudaMalloc(&dDtIn, size_t(H) * 2));
        CUDA_CHECK(cudaMalloc(&dDtOut, size_t(H) * 2));
        struct Fg { BF16 *a, *b, *c, *d; ~Fg() { cudaFree(a); cudaFree(b); cudaFree(c); cudaFree(d); } } fg{dIn, dMid, dDtIn, dDtOut};

        CUDA_CHECK(cudaMemcpyAsync(dIn, sinT.data(), sinT.size() * 2, cudaMemcpyHostToDevice, stream));
        CUDA_CHECK(cudaMemcpyAsync(dDtIn, sinDt.data(), sinDt.size() * 2, cudaMemcpyHostToDevice, stream));

        // t_mlp(sinT)
        bf16Linear(blas, stream, dIn, ditTimeMlp1.w, ditTimeMlp1.bias, dMid, activeSteps, H, H);
        kSiLUInplace<<<(activeSteps * H + 255) / 256, 256, 0, stream>>>(dMid, activeSteps * H);
        bf16Linear(blas, stream, dMid, ditTimeMlp2.w, ditTimeMlp2.bias, dDitTimeEmbs, activeSteps, H, H);

        // delta_time_mlp(sinDt)
        bf16Linear(blas, stream, dDtIn, ditDeltaTimeMlp1.w, ditDeltaTimeMlp1.bias, dMid, 1, H, H);
        kSiLUInplace<<<(H + 255) / 256, 256, 0, stream>>>(dMid, H);
        bf16Linear(blas, stream, dMid, ditDeltaTimeMlp2.w, ditDeltaTimeMlp2.bias, dDtOut, 1, H, H);

        // Add dDtOut to every row of dDitTimeEmbs
        kAddBias<<<(activeSteps * H + 255) / 256, 256, 0, stream>>>(dDitTimeEmbs, dDtOut, activeSteps, H);
        CUDA_CHECK(cudaStreamSynchronize(stream));
        cachedTimesteps = nTimesteps;
    }

    void ensureLoaded() {
        if (loaded) return;

        CUDA_CHECK(cudaStreamCreateWithFlags(&stream, cudaStreamNonBlocking));
        CUBLAS_CHECK(cublasCreate(&blas));
        CUBLAS_CHECK(cublasSetStream(blas, stream));
        // Pre-allocate cuBLAS workspace for CUDA Graph capture compatibility!
        constexpr size_t kCublasWsBytes = 16ull << 20;
        CUDA_CHECK(cudaMalloc(&dCublasWs, kCublasWsBytes));
        CUBLAS_CHECK(cublasSetWorkspace(blas, dCublasWs, kCublasWsBytes));

        // 1. Select and verify model safetensors (quantized Q4/INT8 vs BF16 baseline)
        fs::path bf16Path = modelDir / "model.safetensors";
        fs::path q4Path = modelDir / "model.q4.safetensors";
        fs::path q4ManifestPath = modelDir / "model.q4.safetensors.manifest.json";

        bool wantQuant = (quantPreference != "bf16");
        bool useQuant = false;
        string quantModeLabel = "bf16";
        if (wantQuant && fs::is_regular_file(q4Path) && fs::is_regular_file(q4ManifestPath)) {
            std::ifstream mf(q4ManifestPath, std::ios::binary);
            require(mf.is_open(), "Cannot open quantized model manifest: " + q4ManifestPath.u8string());
            Json mj = Json::parse(mf);
            require(mj.value("format", string()) == "voxcpm2-quant-v1", "Unsupported quantized model manifest format");
            size_t expectedBytes = mj.at("output_bytes").get<size_t>();
            string expectedSha = mj.at("output_sha256").get<string>();
            size_t actualBytes = size_t(fs::file_size(q4Path));
            require(actualBytes == expectedBytes, "Quantized model size mismatch vs manifest");
            string actualSha = sha256File(q4Path);
            require(actualSha == expectedSha, "Quantized model SHA-256 mismatch vs manifest");
            if (fs::is_regular_file(bf16Path) && mj.contains("source_bytes")) {
                require(size_t(fs::file_size(bf16Path)) == mj.at("source_bytes").get<size_t>(),
                        "Quantized model manifest does not match source model.safetensors size");
            }
            useQuant = true;
            quantModeLabel = mj.value("mode", string("q4_int8"));
        } else if (quantPreference == "q4" || quantPreference == "q4_int8") {
            require(false, "Requested quantized mode but model.q4.safetensors or manifest is missing");
        }

        fs::path chosenPath = useQuant ? q4Path : bf16Path;
        auto sfPtr = std::make_unique<SafetensorsFile>(chosenPath);
        const SafetensorsFile &sf = *sfPtr;
        int H = cfg.lm.hidden_size;
        int F = cfg.lm.intermediate_size;
        int encH = cfg.encoder.hidden_dim;
        int ditH = cfg.dit.hidden_dim;

        if (useQuant) {
            // Keep embed_tokens on host mmap (saves 286.9 MiB GPU VRAM with 0 quality loss)
            auto embView = sf.get("base_lm.embed_tokens.weight", "BF16", {cfg.lm.vocab_size, H});
            hostEmbedTokens = static_cast<const uint16_t *>(embView.data);
            hostModelFile = std::move(sfPtr);
            embedTokens = nullptr;
        } else {
            embedTokens = uploadBf16Tensor(sf, "base_lm.embed_tokens.weight", {cfg.lm.vocab_size, H});
        }
        activeQuant = quantModeLabel;
        baseLm = loadTransformer(sf, "base_lm", cfg.lm.num_hidden_layers, H, F,
                                 cfg.lm.num_attention_heads, cfg.lm.num_key_value_heads,
                                 cfg.lm.kv_channels, true);
        residualLm = loadTransformer(sf, "residual_lm", cfg.residual_lm_num_layers, H, F,
                                     cfg.lm.num_attention_heads, cfg.lm.num_key_value_heads,
                                     cfg.lm.kv_channels, !cfg.residual_lm_no_rope);

        encSpecialToken = uploadBf16Tensor(sf, "feat_encoder.special_token", {1, 1, 1, encH});
        encInProj = loadLinear(sf, "feat_encoder.in_proj", cfg.feat_dim, encH, true);
        featEncoder = loadTransformer(sf, "feat_encoder.encoder", cfg.encoder.num_layers, encH,
                                      cfg.encoder.ffn_dim, cfg.encoder.num_heads,
                                      cfg.lm.num_key_value_heads, cfg.encoder.kv_channels, true);

        ditInProj = loadLinear(sf, "feat_decoder.estimator.in_proj", cfg.feat_dim, ditH, true);
        ditCondProj = loadLinear(sf, "feat_decoder.estimator.cond_proj", cfg.feat_dim, ditH, true);
        ditOutProj = loadLinear(sf, "feat_decoder.estimator.out_proj", ditH, cfg.feat_dim, true);
        ditTimeMlp1 = loadLinear(sf, "feat_decoder.estimator.time_mlp.linear_1", ditH, ditH, true);
        ditTimeMlp2 = loadLinear(sf, "feat_decoder.estimator.time_mlp.linear_2", ditH, ditH, true);
        ditDeltaTimeMlp1 = loadLinear(sf, "feat_decoder.estimator.delta_time_mlp.linear_1", ditH, ditH, true);
        ditDeltaTimeMlp2 = loadLinear(sf, "feat_decoder.estimator.delta_time_mlp.linear_2", ditH, ditH, true);
        ditDecoder = loadTransformer(sf, "feat_decoder.estimator.decoder", cfg.dit.num_layers, ditH,
                                     cfg.dit.ffn_dim, cfg.dit.num_heads,
                                     cfg.lm.num_key_value_heads, cfg.dit.kv_channels, true);

        fsqInProj = loadLinear(sf, "fsq_layer.in_proj", H, cfg.fsq_latent_dim, true);
        fsqOutProj = loadLinear(sf, "fsq_layer.out_proj", cfg.fsq_latent_dim, H, true);
        encToLmProj = loadLinear(sf, "enc_to_lm_proj", encH, H, true);
        lmToDitProj = loadLinear(sf, "lm_to_dit_proj", H, ditH, true);
        resToDitProj = loadLinear(sf, "res_to_dit_proj", H, ditH, true);
        fusionConcatProj = loadLinear(sf, "fusion_concat_proj", H * 2, H, true);
        stopProj = loadLinear(sf, "stop_proj", H, H, true);
        stopHead = loadLinear(sf, "stop_head", H, 2, false);

        // 2. Build RoPE tables & allocate KV caches
        buildRopeTable();
        auto allocKv = [&](KvCache &kv, int numLayers) {
            kv.numLayers = numLayers;
            kv.numKvHeads = cfg.lm.num_key_value_heads;
            kv.maxLen = cfg.max_length;
            kv.headDim = cfg.lm.kv_channels;
            kv.kLayers.resize(size_t(numLayers));
            kv.vLayers.resize(size_t(numLayers));
            size_t perLayer = size_t(kv.numKvHeads) * kv.maxLen * kv.headDim;
            for (int i = 0; i < numLayers; ++i) {
                kv.kLayers[i] = allocModel<BF16>(perLayer);
                kv.vLayers[i] = allocModel<BF16>(perLayer);
            }
        };
        allocKv(baseKv, cfg.lm.num_hidden_layers);
        allocKv(resKv, cfg.residual_lm_num_layers);

        // 3. Allocate fixed single-step / CUDA Graph buffers
        dDitTimeEmbs = allocModel<BF16>(64 * ditH);
        dLmHidden = allocModel<BF16>(H);
        dResHidden = allocModel<BF16>(H);
        dPrefixCond = allocModel<BF16>(cfg.patch_size * cfg.feat_dim);
        dDitX = allocModel<BF16>(cfg.patch_size * cfg.feat_dim);
        dDitMu = allocModel<BF16>(2 * ditH);
        dDitCondProj = allocModel<BF16>(cfg.patch_size * ditH);
        dDitXProj = allocModel<BF16>(cfg.patch_size * ditH);
        dDitSeq = allocModel<BF16>(22 * ditH);
        dDitTail = allocModel<BF16>(8 * ditH);
        dDitEstOut = allocModel<BF16>(8 * cfg.feat_dim);
        dEncIn = allocModel<BF16>(cfg.patch_size * encH);
        dEncSeq = allocModel<BF16>((cfg.patch_size + 1) * encH);
        dEncCls = allocModel<BF16>(encH);
        dCurrEmbed = allocModel<BF16>(H);
        dFsqMid = allocModel<BF16>(cfg.fsq_latent_dim);
        dResConcat = allocModel<BF16>(2 * H);
        dResInput = allocModel<BF16>(H);
        dStopMid = allocModel<BF16>(H);
        dStopLogits = allocModel<BF16>(2);
        dVaePatchIn = allocModel<float>(cfg.feat_dim * cfg.patch_size);

        dStepNorm = allocModel<BF16>(22 * H);
        dStepQ = allocModel<BF16>(22 * H);
        dStepK = allocModel<BF16>(22 * 256);
        dStepV = allocModel<BF16>(22 * 256);
        dStepAttnOut = allocModel<BF16>(22 * H);
        dStepProj = allocModel<BF16>(22 * H);
        dStepGate = allocModel<BF16>(22 * F);
        dStepUp = allocModel<BF16>(22 * F);
        dLoraTmp = allocModel<BF16>(22 * 256);

        if (useQuant) {
            // 8 MiB reusable dequant scratch for DiT/LocEnc (max 4096x1024) -> cuBLAS BF16 Tensor Core
            graphDequantElems = size_t(std::max(cfg.dit.ffn_dim, cfg.encoder.ffn_dim)) *
                                size_t(std::max(cfg.dit.hidden_dim, cfg.encoder.hidden_dim));
            dGraphDequant = allocModel<BF16>(graphDequantElems);
        }

        dPos = allocModel<int>(1);
        dStopFlag = allocModel<int>(1);
        dCfgValue = allocModel<float>(1);

        CUDA_CHECK(cudaMallocHost(&hNoisePinned, size_t(cfg.patch_size * cfg.feat_dim) * sizeof(BF16)));
        CUDA_CHECK(cudaMallocHost(&hStopPinned, sizeof(int)));
        CUDA_CHECK(cudaMallocHost(&hPcmPinned, size_t(cfg.patch_size * cfg.vae.decode_chunk_size) * sizeof(int16_t)));
        CUDA_CHECK(cudaMallocHost(&hNanPinned, sizeof(int)));

        // 4. Load verifiable AudioVAEV2 safetensors
        vae.load(modelDir, cfg.vae);

        // 5. Precompute default 10-step DiT time embeddings
        precomputeDitTimeEmbs(10);

        loaded = true;
    }

    void runLinear(const LinearWeights &lw, const BF16 *x, BF16 *y, int M, BF16 *loraTmp) {
        if (lw.kind == WeightKind::Q4_A32) {
            if (M == 1) {
                int blocks = (lw.outDim + 3) / 4;
                kQ4A32Gemv<<<blocks, 128, 0, stream>>>(x, lw.q4, lw.q4Meta, lw.bias, y, lw.outDim, lw.inDim);
            } else {
                require(dPrefillDequant != nullptr, "Q4_A32 batched linear requires prefill scratch buffer");
                size_t totalBytes = size_t(lw.outDim) * size_t(lw.inDim >> 1);
                kDequantQ4A32ToBf16<<<int((totalBytes + 255) / 256), 256, 0, stream>>>(
                    lw.q4, lw.q4Meta, dPrefillDequant, lw.outDim, lw.inDim);
                bf16Linear(blas, stream, x, dPrefillDequant, lw.bias, y, M, lw.inDim, lw.outDim);
            }
        } else if (lw.kind == WeightKind::I8_ROW) {
            if (M == 1 && (lw.inDim & 15) == 0) {
                int blocks = (lw.outDim + 3) / 4;
                kI8RowGemv<<<blocks, 128, 0, stream>>>(
                    x, lw.i8, lw.i8Scale, lw.bias, y, lw.outDim, lw.inDim);
            } else {
                size_t elems = size_t(lw.outDim) * size_t(lw.inDim);
                BF16 *dqBuf = (dGraphDequant && elems <= graphDequantElems) ? dGraphDequant : dPrefillDequant;
                require(dqBuf != nullptr, "I8_ROW batched linear requires dequant scratch buffer");
                if ((lw.inDim & 3) == 0) {
                    size_t total4 = elems >> 2;
                    kDequantI8RowToBf16Vec4<<<int((total4 + 255) / 256), 256, 0, stream>>>(
                        lw.i8, lw.i8Scale, dqBuf, lw.outDim, lw.inDim);
                } else {
                    kDequantI8RowToBf16<<<int((elems + 255) / 256), 256, 0, stream>>>(
                        lw.i8, lw.i8Scale, dqBuf, lw.outDim, lw.inDim);
                }
                bf16Linear(blas, stream, x, dqBuf, lw.bias, y, M, lw.inDim, lw.outDim);
            }
        } else {
            bf16Linear(blas, stream, x, lw.w, lw.bias, y, M, lw.inDim, lw.outDim);
        }
        if (lw.loraRank > 0 && lw.loraA && lw.loraB) {
            bf16Linear(blas, stream, x, lw.loraA, nullptr, loraTmp, M, lw.inDim, lw.loraRank);
            bf16Linear(blas, stream, loraTmp, lw.loraB, nullptr, y, M, lw.loraRank, lw.outDim,
                       lw.loraScale, true);
        }
    }

    void loadLora(const fs::path &loraPath) {
        ensureLoaded();
        fs::path weightsFile = fs::is_directory(loraPath) ? (loraPath / "lora_weights.safetensors") : loraPath;
        fs::path configDir = fs::is_directory(loraPath) ? loraPath : loraPath.parent_path();
        fs::path cfgFile = configDir / "lora_config.json";
        string keyStr = weightsFile.u8string();
        if (activeLoraPath == keyStr) return;

        require(fs::is_regular_file(weightsFile), "LoRA weights file not found: " + keyStr);
        require(fs::is_regular_file(cfgFile), "lora_config.json not found: " + cfgFile.u8string());

        std::ifstream cf(cfgFile, std::ios::binary);
        Json cj = Json::parse(cf);
        const auto &lc = cj.contains("lora_config") ? cj.at("lora_config") : cj;
        int r = lc.at("r").get<int>();
        float alpha = lc.at("alpha").get<float>();
        float scaling = (r > 0) ? (alpha / float(r)) : 0.0f;
        require(r > 0 && r <= 256, "Unsupported LoRA rank");

        SafetensorsFile sf(weightsFile);

        // If rank changed or buffers not allocated yet, reallocate LoRA GPU buffers and invalidate graphs
        bool needAlloc = (activeLoraRank != r);
        if (needAlloc) {
            destroyGraphs();
            clearLoraAllocs();
        }

        auto allocLora = [&](size_t count) -> BF16 * {
            BF16 *p = nullptr;
            size_t bytes = count * sizeof(BF16);
            CUDA_CHECK(cudaMalloc(&p, bytes));
            loraAllocs.push_back(p);
            loraAllocBytes += bytes;
            return p;
        };

        auto uploadLoraPair = [&](LinearWeights &lw, const string &keyPrefix) {
            string keyA = keyPrefix + ".lora_A";
            string keyB = keyPrefix + ".lora_B";
            if (!sf.has(keyA) || !sf.has(keyB)) {
                lw.loraRank = 0;
                lw.loraScale = 0.0f;
                return;
            }
            auto tvA = sf.get(keyA, "", {r, lw.inDim});
            auto tvB = sf.get(keyB, "", {lw.outDim, r});
            if (!lw.loraA) lw.loraA = allocLora(size_t(r) * lw.inDim);
            if (!lw.loraB) lw.loraB = allocLora(size_t(lw.outDim) * r);

            auto copyTensor = [&](BF16 *dst, const TensorView &tv) {
                if (tv.dtype == "BF16") {
                    CUDA_CHECK(cudaMemcpyAsync(dst, tv.data, tv.bytes, cudaMemcpyHostToDevice, stream));
                } else if (tv.dtype == "F32") {
                    auto bf = fp32ToBf16Host(static_cast<const float *>(tv.data), tv.bytes / 4);
                    CUDA_CHECK(cudaMemcpyAsync(dst, bf.data(), bf.size() * 2, cudaMemcpyHostToDevice, stream));
                } else {
                    require(false, "Unsupported LoRA tensor dtype: " + tv.dtype);
                }
            };
            copyTensor(lw.loraA, tvA);
            copyTensor(lw.loraB, tvB);
            lw.loraRank = r;
            lw.loraCapRank = r;
            lw.loraScale = scaling;
        };

        auto loadTwLora = [&](TransformerWeights &tw, const string &prefix) {
            for (int i = 0; i < tw.numLayers; ++i) {
                string pfx = prefix + ".layers." + std::to_string(i) + ".self_attn";
                auto &L = tw.layers[size_t(i)];
                uploadLoraPair(L.qProj, pfx + ".q_proj");
                uploadLoraPair(L.kProj, pfx + ".k_proj");
                uploadLoraPair(L.vProj, pfx + ".v_proj");
                uploadLoraPair(L.oProj, pfx + ".o_proj");
            }
        };

        if (lc.value("enable_lm", false)) {
            loadTwLora(baseLm, "base_lm");
            loadTwLora(residualLm, "residual_lm");
        }
        if (lc.value("enable_dit", false)) {
            loadTwLora(ditDecoder, "feat_decoder.estimator.decoder");
        }
        if (lc.value("enable_proj", false)) {
            uploadLoraPair(encToLmProj, "enc_to_lm_proj");
            uploadLoraPair(lmToDitProj, "lm_to_dit_proj");
            uploadLoraPair(resToDitProj, "res_to_dit_proj");
            uploadLoraPair(fusionConcatProj, "fusion_concat_proj");
        }

        CUDA_CHECK(cudaStreamSynchronize(stream));
        activeLoraPath = keyStr;
        activeLoraRank = r;
    }

    // Batched transformer forward (used for prefill, feat_encoder, and DiT)
    // xInOut: [B * S, hidden] modified in-place
    void runTransformerBatched(const TransformerWeights &tw, BF16 *x, int B, int S,
                               bool isCausal, KvCache *kvOut,
                               BF16 *sNorm, BF16 *sQ, BF16 *sK, BF16 *sV,
                               BF16 *sAttnOut, BF16 *sProj, BF16 *sGate, BF16 *sUp,
                               BF16 *sLoraTmp) {
        int M = B * S;
        int H = tw.hiddenSize;
        int F = tw.ffnSize;
        float resScale = tw.useMup ? (tw.scaleDepth / std::sqrt(float(tw.numLayers))) : 1.0f;

        for (int i = 0; i < tw.numLayers; ++i) {
            const auto &L = tw.layers[size_t(i)];
            kRmsNorm<<<M, 256, 0, stream>>>(x, L.inputNorm, sNorm, M, H, tw.rmsEps);
            runLinear(L.qProj, sNorm, sQ, M, sLoraTmp);
            runLinear(L.kProj, sNorm, sK, M, sLoraTmp);
            runLinear(L.vProj, sNorm, sV, M, sLoraTmp);

            if (tw.useRope) {
                int totalPairs = B * S * (tw.numHeads + tw.numKvHeads) * (tw.headDim / 2);
                kApplyRopePrefill<<<(totalPairs + 255) / 256, 256, 0, stream>>>(
                    sQ, sK, dRopeCos, dRopeSin, B, S, tw.numHeads, tw.numKvHeads, tw.headDim);
            }
            if (kvOut != nullptr) {
                require(B == 1, "KV cache fill requires B == 1");
                int totalKv = S * tw.numKvHeads * tw.headDim;
                kStoreKvPrefill<<<(totalKv + 255) / 256, 256, 0, stream>>>(
                    sK, sV, kvOut->kLayers[i], kvOut->vLayers[i], S, kvOut->maxLen,
                    tw.numKvHeads, tw.headDim);
            }

            dim3 attnGrid(M, tw.numHeads);
            kGqaAttentionPrefill<<<attnGrid, tw.headDim, 0, stream>>>(
                sQ, sK, sV, sAttnOut, S, tw.numHeads, tw.numKvHeads, tw.headDim, isCausal);

            runLinear(L.oProj, sAttnOut, sProj, M, sLoraTmp);
            kAddResidual<<<(M * H + 255) / 256, 256, 0, stream>>>(x, sProj, M * H, resScale);

            // MLP
            kRmsNorm<<<M, 256, 0, stream>>>(x, L.postNorm, sNorm, M, H, tw.rmsEps);
            runLinear(L.gateProj, sNorm, sGate, M, sLoraTmp);
            runLinear(L.upProj, sNorm, sUp, M, sLoraTmp);
            kSwiGLU<<<(M * F + 255) / 256, 256, 0, stream>>>(sGate, sUp, sGate, M * F);
            runLinear(L.downProj, sGate, sProj, M, sLoraTmp);
            kAddResidual<<<(M * H + 255) / 256, 256, 0, stream>>>(x, sProj, M * H, resScale);
        }
        kRmsNorm<<<M, 256, 0, stream>>>(x, tw.finalNorm, x, M, H, tw.rmsEps);
    }

    // Single-step decode transformer forward (M = 1, CUDA Graph compatible!)
    void runTransformerStep(const TransformerWeights &tw, KvCache &kv, BF16 *x, const int *posDev) {
        int H = tw.hiddenSize;
        int F = tw.ffnSize;
        float resScale = tw.useMup ? (tw.scaleDepth / std::sqrt(float(tw.numLayers))) : 1.0f;
        int ropePairs = (tw.numHeads + tw.numKvHeads) * (tw.headDim / 2);

        for (int i = 0; i < tw.numLayers; ++i) {
            const auto &L = tw.layers[size_t(i)];
            kRmsNorm<<<1, 256, 0, stream>>>(x, L.inputNorm, dStepNorm, 1, H, tw.rmsEps);
            runLinear(L.qProj, dStepNorm, dStepQ, 1, dLoraTmp);
            runLinear(L.kProj, dStepNorm, dStepK, 1, dLoraTmp);
            runLinear(L.vProj, dStepNorm, dStepV, 1, dLoraTmp);

            kRopeAndStoreKvStep<<<(ropePairs + 255) / 256, 256, 0, stream>>>(
                dStepQ, dStepK, dStepV, kv.kLayers[i], kv.vLayers[i],
                dRopeCos, dRopeSin, posDev, kv.maxLen,
                tw.numHeads, tw.numKvHeads, tw.headDim, tw.useRope);

            kGqaAttentionStep<<<tw.numHeads, 128, 0, stream>>>(
                dStepQ, kv.kLayers[i], kv.vLayers[i], dStepAttnOut,
                posDev, kv.maxLen, tw.numHeads, tw.numKvHeads);

            runLinear(L.oProj, dStepAttnOut, dStepProj, 1, dLoraTmp);
            kAddResidual<<<(H + 255) / 256, 256, 0, stream>>>(x, dStepProj, H, resScale);

            kRmsNorm<<<1, 256, 0, stream>>>(x, L.postNorm, dStepNorm, 1, H, tw.rmsEps);
            runLinear(L.gateProj, dStepNorm, dStepGate, 1, dLoraTmp);
            runLinear(L.upProj, dStepNorm, dStepUp, 1, dLoraTmp);
            kSwiGLU<<<(F + 255) / 256, 256, 0, stream>>>(dStepGate, dStepUp, dStepGate, F);
            runLinear(L.downProj, dStepGate, dStepProj, 1, dLoraTmp);
            kAddResidual<<<(H + 255) / 256, 256, 0, stream>>>(x, dStepProj, H, resScale);
        }
        kRmsNorm<<<1, 256, 0, stream>>>(x, tw.finalNorm, x, 1, H, tw.rmsEps);
    }

    // Body of Graph 1: patch diffusion (9-step CFM DiT) + feat_encoder + stop_head
    void emitPatchStepOps() {
        int ditH = cfg.dit.hidden_dim;
        int encH = cfg.encoder.hidden_dim;
        int H = cfg.lm.hidden_size;
        int P = cfg.patch_size;
        int D = cfg.feat_dim;

        // 1. Project lm_hidden & residual_hidden -> dit_hidden [2, 1024]
        runLinear(lmToDitProj, dLmHidden, dDitMu, 1, dLoraTmp);
        runLinear(resToDitProj, dResHidden, dDitMu + ditH, 1, dLoraTmp);

        // 2. Project prefix_feat_cond [4, 64] -> [4, 1024] (invariant across Euler steps)
        runLinear(ditCondProj, dPrefixCond, dDitCondProj, P, dLoraTmp);

        // 3. Active Euler steps (steps 2..n_timesteps)
        int activeSteps = int(ditDtSteps.size());
        for (int s = 0; s < activeSteps; ++s) {
            runLinear(ditInProj, dDitX, dDitXProj, P, dLoraTmp);
            int totalAsm = 2 * 11 * ditH;
            kAssembleDitInput<<<(totalAsm + 255) / 256, 256, 0, stream>>>(
                dDitMu, dDitTimeEmbs + size_t(s) * ditH, dDitCondProj, dDitXProj, dDitSeq, ditH);

            runTransformerBatched(ditDecoder, dDitSeq, 2, 11, false, nullptr,
                                  dStepNorm, dStepQ, dStepK, dStepV, dStepAttnOut,
                                  dStepProj, dStepGate, dStepUp, dLoraTmp);

            kExtractDitTail<<<(8 * ditH + 255) / 256, 256, 0, stream>>>(dDitSeq, dDitTail, ditH);
            runLinear(ditOutProj, dDitTail, dDitEstOut, 8, dLoraTmp);
            kCfgZeroStarEuler<<<1, 256, 0, stream>>>(dDitX, dDitEstOut, dCfgValue, ditDtSteps[s], P * D);
        }

        // 4. Update prefix_feat_cond = pred_feat (dDitX) and prepare FP32 [64, 4] for AudioVAE
        CUDA_CHECK(cudaMemcpyAsync(dPrefixCond, dDitX, size_t(P * D) * 2, cudaMemcpyDeviceToDevice, stream));
        kPatchBf16PdToFp32Dp<<<(P * D + 255) / 256, 256, 0, stream>>>(dDitX, dVaePatchIn, P, D);

        // 5. feat_encoder(pred_feat) -> enc_to_lm_proj -> dCurrEmbed
        runLinear(encInProj, dDitX, dEncIn, P, dLoraTmp);
        int encTotal = (P + 1) * encH;
        kPrependSpecialToken<<<(encTotal + 255) / 256, 256, 0, stream>>>(
            encSpecialToken, dEncIn, dEncSeq, 1, P, encH);
        runTransformerBatched(featEncoder, dEncSeq, 1, P + 1, false, nullptr,
                              dStepNorm, dStepQ, dStepK, dStepV, dStepAttnOut,
                              dStepProj, dStepGate, dStepUp, dLoraTmp);
        kExtractCls<<<(encH + 255) / 256, 256, 0, stream>>>(dEncSeq, dEncCls, 1, P, encH);
        runLinear(encToLmProj, dEncCls, dCurrEmbed, 1, dLoraTmp);

        // 6. stop_head(silu(stop_proj(lm_hidden))) -> dStopFlag
        runLinear(stopProj, dLmHidden, dStopMid, 1, dLoraTmp);
        kSiLUInplace<<<(H + 255) / 256, 256, 0, stream>>>(dStopMid, H);
        runLinear(stopHead, dStopMid, dStopLogits, 1, dLoraTmp);
        kStopArgmax<<<1, 1, 0, stream>>>(dStopLogits, dStopFlag);
    }

    // Body of Graph 2: base_lm.forward_step + fsq + fusion_concat_proj + residual_lm.forward_step + inc(pos)
    void emitLmStepOps() {
        int H = cfg.lm.hidden_size;
        // base_lm step starts from dCurrEmbed
        CUDA_CHECK(cudaMemcpyAsync(dLmHidden, dCurrEmbed, size_t(H) * 2, cudaMemcpyDeviceToDevice, stream));
        runTransformerStep(baseLm, baseKv, dLmHidden, dPos);

        // fsq_layer(dLmHidden)
        runLinear(fsqInProj, dLmHidden, dFsqMid, 1, dLoraTmp);
        kFsqTanhRound<<<(cfg.fsq_latent_dim + 255) / 256, 256, 0, stream>>>(
            dFsqMid, cfg.fsq_latent_dim, float(cfg.fsq_scale));
        runLinear(fsqOutProj, dFsqMid, dLmHidden, 1, dLoraTmp);

        // fusion_concat_proj(cat(lm_hidden, curr_embed)) -> residual_lm step
        kConcat2<<<(2 * H + 255) / 256, 256, 0, stream>>>(dLmHidden, dCurrEmbed, dResConcat, H, H);
        runLinear(fusionConcatProj, dResConcat, dResHidden, 1, dLoraTmp);
        runTransformerStep(residualLm, resKv, dResHidden, dPos);

        kIncPos<<<1, 1, 0, stream>>>(dPos);
    }

    // Body of Graph 3: streaming AudioVAE decode of 1 patch
    void emitVaeChunkOps() {
        vae.decodePatchStreaming(blas, stream, dVaePatchIn);
    }

    void ensureGraphsCaptured(int nTimesteps) {
        if (!enableCudaGraph) return;
        if (graphsCaptured && capturedTimesteps == nTimesteps) return;

        destroyGraphs();
        precomputeDitTimeEmbs(nTimesteps);

        // Initialize safe dummy device state before capture
        int zeroPos = 0;
        float defaultCfg = 2.0f;
        CUDA_CHECK(cudaMemcpyAsync(dPos, &zeroPos, sizeof(int), cudaMemcpyHostToDevice, stream));
        CUDA_CHECK(cudaMemcpyAsync(dCfgValue, &defaultCfg, sizeof(float), cudaMemcpyHostToDevice, stream));
        CUDA_CHECK(cudaMemsetAsync(dLmHidden, 0, size_t(cfg.lm.hidden_size) * 2, stream));
        CUDA_CHECK(cudaMemsetAsync(dResHidden, 0, size_t(cfg.lm.hidden_size) * 2, stream));
        CUDA_CHECK(cudaMemsetAsync(dPrefixCond, 0, size_t(cfg.patch_size * cfg.feat_dim) * 2, stream));
        CUDA_CHECK(cudaMemsetAsync(dDitX, 0, size_t(cfg.patch_size * cfg.feat_dim) * 2, stream));
        vae.resetStreamingState(stream);
        CUDA_CHECK(cudaStreamSynchronize(stream));

        // Capture Graph 1: Patch DiT + LocEnc + StopHead
        CUDA_CHECK(cudaStreamBeginCapture(stream, cudaStreamCaptureModeThreadLocal));
        emitPatchStepOps();
        CUDA_CHECK(cudaStreamEndCapture(stream, &graphPatch));
        CUDA_CHECK(cudaGraphInstantiate(&graphPatchExec, graphPatch, nullptr, nullptr, 0));

        // Capture Graph 2: BaseLM + FSQ + ResidualLM single step
        CUDA_CHECK(cudaStreamBeginCapture(stream, cudaStreamCaptureModeThreadLocal));
        emitLmStepOps();
        CUDA_CHECK(cudaStreamEndCapture(stream, &graphLmStep));
        CUDA_CHECK(cudaGraphInstantiate(&graphLmStepExec, graphLmStep, nullptr, nullptr, 0));

        // Capture Graph 3: Streaming AudioVAE single-patch decode
        CUDA_CHECK(cudaStreamBeginCapture(stream, cudaStreamCaptureModeThreadLocal));
        emitVaeChunkOps();
        CUDA_CHECK(cudaStreamEndCapture(stream, &graphVaeChunk));
        CUDA_CHECK(cudaGraphInstantiate(&graphVaeChunkExec, graphVaeChunk, nullptr, nullptr, 0));

        graphsCaptured = true;
        capturedTimesteps = nTimesteps;
    }

    const PromptCacheEntry &getOrBuildPromptCache(const string &loraPath, const string &refAudioPath,
                                                  const string &promptText) {
        string key = loraPath + "\n" + refAudioPath + "\n" + promptText;
        auto it = promptMap.find(key);
        if (it != promptMap.end()) {
            promptLru.splice(promptLru.begin(), promptLru, it->second);
            return *it->second;
        }

        // Load & resample reference audio to 16 kHz mono
        WavData wav = loadWavMono(fs::u8path(refAudioPath));
        std::vector<float> audio16k = resampleMono(wav.samples, wav.sampleRate, cfg.vae.sample_rate);
        int patchLen = cfg.patch_size * cfg.vae.chunk_size; // 4 * 640 = 2560
        int rem = int(audio16k.size()) % patchLen;
        int pad = (rem == 0) ? 0 : (patchLen - rem);

        // Right-padded for ref_audio_feat
        std::vector<float> rightPadded = audio16k;
        if (pad > 0) rightPadded.resize(audio16k.size() + pad, 0.0f);

        // Left-padded for prompt audio_feat
        std::vector<float> leftPadded;
        leftPadded.reserve(audio16k.size() + pad);
        if (pad > 0) leftPadded.assign(size_t(pad), 0.0f);
        leftPadded.insert(leftPadded.end(), audio16k.begin(), audio16k.end());

        PromptCacheEntry entry;
        entry.key = key;
        entry.promptText = promptText;
        vae.encode(blas, stream, rightPadded, entry.refAudioFeat, entry.refPatches);
        vae.encode(blas, stream, leftPadded, entry.promptAudioFeat, entry.promptPatches);

        if (promptLru.size() >= kMaxPromptCache) {
            promptMap.erase(promptLru.back().key);
            promptLru.pop_back();
        }
        promptLru.push_front(std::move(entry));
        promptMap[key] = promptLru.begin();
        return promptLru.front();
    }

    SynthesisStats synthesize(const SynthesisRequest &req, const PcmChunkCallback &onChunk,
                              const CancelCheck &isCancelled) {
        auto tStart = Clock::now();
        ensureLoaded();
        loadLora(fs::u8path(req.lora_weights_path));
        precomputeDitTimeEmbs(req.inference_timesteps);
        ensureGraphsCaptured(req.inference_timesteps);

        const auto &prompt = getOrBuildPromptCache(req.lora_weights_path, req.ref_audio_path, req.prompt_text);

        // Build ref_continuation sequence (exact match to VoxCPM2Model._generate_with_prompt_cache)
        string fullText = prompt.promptText + req.text;
        std::vector<int> textIds = tokenizer.encode(fullText);
        textIds.push_back(kAudioStartToken);
        int textLen = int(textIds.size());
        int targetTextLen = std::max(1, int(tokenizer.encode(req.text).size()));

        int refPatches = prompt.refPatches;
        int promptPatches = prompt.promptPatches;
        int totalSeq = (1 + refPatches + 1) + textLen + promptPatches;
        require(totalSeq + 16 < cfg.max_length, "Prompt + text exceeds max_length");

        int P = cfg.patch_size;
        int D = cfg.feat_dim;
        int H = cfg.lm.hidden_size;
        int F = cfg.lm.intermediate_size;
        int encH = cfg.encoder.hidden_dim;

        std::vector<int> hTokens(size_t(totalSeq), 0);
        std::vector<int> hTextMask(size_t(totalSeq), 0);
        std::vector<int> hAudioMask(size_t(totalSeq), 0);
        std::vector<uint16_t> hFeat(size_t(totalSeq) * P * D, 0);

        int cursor = 0;
        // 1. [ref_start, ref_audio, ref_end]
        hTokens[cursor] = kRefAudioStartToken;
        hTextMask[cursor] = 1;
        ++cursor;

        auto refBf = fp32ToBf16Host(prompt.refAudioFeat.data(), prompt.refAudioFeat.size());
        std::memcpy(hFeat.data() + size_t(cursor) * P * D, refBf.data(), refBf.size() * 2);
        for (int i = 0; i < refPatches; ++i) hAudioMask[cursor + i] = 1;
        cursor += refPatches;

        hTokens[cursor] = kRefAudioEndToken;
        hTextMask[cursor] = 1;
        ++cursor;

        // 2. [prompt_text + target_text + audio_start]
        for (int i = 0; i < textLen; ++i) {
            hTokens[cursor + i] = textIds[i];
            hTextMask[cursor + i] = 1;
        }
        cursor += textLen;

        // 3. [prompt_audio_feat]
        auto promptBf = fp32ToBf16Host(prompt.promptAudioFeat.data(), prompt.promptAudioFeat.size());
        std::memcpy(hFeat.data() + size_t(cursor) * P * D, promptBf.data(), promptBf.size() * 2);
        for (int i = 0; i < promptPatches; ++i) hAudioMask[cursor + i] = 1;
        cursor += promptPatches;

        // Slice all temporary prefill buffers from a single reusable 256B-aligned GPU arena
        // to eliminate 48 synchronous WDDM cudaMalloc/cudaFree calls per utterance.
        int maxEncM = totalSeq * (P + 1);
        int maxM = std::max(totalSeq, maxEncM);
        size_t maxWeightElems = size_t(std::max(F, H * 2)) * size_t(std::max(H, cfg.dit.ffn_dim));
        auto align256 = [](size_t n) -> size_t { return (n + 255u) & ~size_t(255u); };
        size_t arenaBytes = 0;
        auto reserve = [&](size_t bytes) -> size_t {
            size_t off = arenaBytes;
            arenaBytes += align256(bytes);
            return off;
        };
        const bool needDequant = activeQuant != "bf16";
        size_t offDequant = needDequant ? reserve(maxWeightElems * sizeof(BF16)) : 0;
        size_t offTokens = reserve(size_t(totalSeq) * sizeof(int));
        size_t offTextMask = reserve(size_t(totalSeq) * sizeof(int));
        size_t offAudioMask = reserve(size_t(totalSeq) * sizeof(int));
        size_t offFeat = reserve(size_t(totalSeq) * P * D * 2);
        size_t offEncProj = reserve(size_t(totalSeq) * P * encH * 2);
        size_t offEncSeqPre = reserve(size_t(maxEncM) * encH * 2);
        size_t offEncClsPre = reserve(size_t(totalSeq) * encH * 2);
        size_t offFeatEmb = reserve(size_t(totalSeq) * H * 2);
        size_t offTextEmb = reserve(size_t(totalSeq) * H * 2);
        size_t offCombined = reserve(size_t(totalSeq) * H * 2);
        size_t offFsqIn = reserve(size_t(totalSeq) * cfg.fsq_latent_dim * 2);
        size_t offFsqOut = reserve(size_t(totalSeq) * H * 2);
        size_t offResIn2H = reserve(size_t(totalSeq) * 2 * H * 2);
        size_t offResIn = reserve(size_t(totalSeq) * H * 2);
        size_t offPNorm = reserve(size_t(maxM) * H * 2);
        size_t offPQ = reserve(size_t(maxM) * H * 2);
        size_t offPK = reserve(size_t(maxM) * 256 * 2);
        size_t offPV = reserve(size_t(maxM) * 256 * 2);
        size_t offPAttn = reserve(size_t(maxM) * H * 2);
        size_t offPProj = reserve(size_t(maxM) * H * 2);
        size_t offPGate = reserve(size_t(maxM) * F * 2);
        size_t offPUp = reserve(size_t(maxM) * F * 2);
        size_t offPLora = reserve(size_t(maxM) * 256 * 2);

        if (arenaBytes > prefillArenaBytes) {
            if (dPrefillArena) {
                CUDA_CHECK(cudaStreamSynchronize(stream));
                cudaFree(dPrefillArena);
                dPrefillArena = nullptr;
                prefillArenaBytes = 0;
            }
            CUDA_CHECK(cudaMalloc(&dPrefillArena, arenaBytes));
            prefillArenaBytes = arenaBytes;
        }
        auto *arenaBase = static_cast<uint8_t *>(dPrefillArena);
        auto slice = [&](size_t off) -> void * { return arenaBase + off; };
        BF16 *pDequant = needDequant ? static_cast<BF16 *>(slice(offDequant)) : nullptr;
        int *dTokens = static_cast<int *>(slice(offTokens));
        int *dTextMask = static_cast<int *>(slice(offTextMask));
        int *dAudioMask = static_cast<int *>(slice(offAudioMask));
        BF16 *dFeat = static_cast<BF16 *>(slice(offFeat));
        BF16 *dEncProj = static_cast<BF16 *>(slice(offEncProj));
        BF16 *dEncSeqPre = static_cast<BF16 *>(slice(offEncSeqPre));
        BF16 *dEncClsPre = static_cast<BF16 *>(slice(offEncClsPre));
        BF16 *dFeatEmb = static_cast<BF16 *>(slice(offFeatEmb));
        BF16 *dTextEmb = static_cast<BF16 *>(slice(offTextEmb));
        BF16 *dCombined = static_cast<BF16 *>(slice(offCombined));
        BF16 *dFsqIn = static_cast<BF16 *>(slice(offFsqIn));
        BF16 *dFsqOut = static_cast<BF16 *>(slice(offFsqOut));
        BF16 *dResIn2H = static_cast<BF16 *>(slice(offResIn2H));
        BF16 *dResIn = static_cast<BF16 *>(slice(offResIn));
        BF16 *pNorm = static_cast<BF16 *>(slice(offPNorm));
        BF16 *pQ = static_cast<BF16 *>(slice(offPQ));
        BF16 *pK = static_cast<BF16 *>(slice(offPK));
        BF16 *pV = static_cast<BF16 *>(slice(offPV));
        BF16 *pAttn = static_cast<BF16 *>(slice(offPAttn));
        BF16 *pProj = static_cast<BF16 *>(slice(offPProj));
        BF16 *pGate = static_cast<BF16 *>(slice(offPGate));
        BF16 *pUp = static_cast<BF16 *>(slice(offPUp));
        BF16 *pLora = static_cast<BF16 *>(slice(offPLora));

        dPrefillDequant = pDequant;
        struct PrefillGuard {
            BF16 **dqRef;
            ~PrefillGuard() {
                if (dqRef) *dqRef = nullptr;
            }
        } pguard{&dPrefillDequant};

        CUDA_CHECK(cudaMemcpyAsync(dTokens, hTokens.data(), size_t(totalSeq) * sizeof(int), cudaMemcpyHostToDevice, stream));
        CUDA_CHECK(cudaMemcpyAsync(dTextMask, hTextMask.data(), size_t(totalSeq) * sizeof(int), cudaMemcpyHostToDevice, stream));
        CUDA_CHECK(cudaMemcpyAsync(dAudioMask, hAudioMask.data(), size_t(totalSeq) * sizeof(int), cudaMemcpyHostToDevice, stream));
        CUDA_CHECK(cudaMemcpyAsync(dFeat, hFeat.data(), hFeat.size() * 2, cudaMemcpyHostToDevice, stream));

        // Prefill 1: feat_encoder(dFeat) -> enc_to_lm_proj -> dFeatEmb
        runLinear(encInProj, dFeat, dEncProj, totalSeq * P, pLora);
        kPrependSpecialToken<<<(maxEncM * encH + 255) / 256, 256, 0, stream>>>(
            encSpecialToken, dEncProj, dEncSeqPre, totalSeq, P, encH);
        runTransformerBatched(featEncoder, dEncSeqPre, totalSeq, P + 1, false, nullptr,
                              pNorm, pQ, pK, pV, pAttn, pProj, pGate, pUp, pLora);
        kExtractCls<<<(totalSeq * encH + 255) / 256, 256, 0, stream>>>(dEncSeqPre, dEncClsPre, totalSeq, P, encH);
        runLinear(encToLmProj, dEncClsPre, dFeatEmb, totalSeq, pLora);

        // Prefill 2: text embed + mask combine -> base_lm prefill (fills baseKv)
        float scaleEmb = cfg.lm.use_mup ? cfg.lm.scale_emb : 1.0f;
        if (hostEmbedTokens != nullptr) {
            size_t embElems = size_t(totalSeq) * H;
            if (embElems > hTextEmbPinnedElems) {
                if (hTextEmbPinned) {
                    CUDA_CHECK(cudaStreamSynchronize(stream));
                    cudaFreeHost(hTextEmbPinned);
                    hTextEmbPinned = nullptr;
                    hTextEmbPinnedElems = 0;
                }
                CUDA_CHECK(cudaMallocHost(&hTextEmbPinned, embElems * sizeof(uint16_t)));
                hTextEmbPinnedElems = embElems;
            }
            for (int t = 0; t < totalSeq; ++t) {
                int tok = hTokens[size_t(t)];
                require(tok >= 0 && tok < cfg.lm.vocab_size, "Token ID out of range");
                const uint16_t *srcRow = hostEmbedTokens + size_t(tok) * H;
                uint16_t *dstRow = hTextEmbPinned + size_t(t) * H;
                if (scaleEmb == 1.0f) {
                    std::memcpy(dstRow, srcRow, size_t(H) * sizeof(uint16_t));
                } else {
                    for (int d = 0; d < H; ++d) {
                        __nv_bfloat16 b;
                        std::memcpy(&b, &srcRow[d], 2);
                        __nv_bfloat16 s = __float2bfloat16(__bfloat162float(b) * scaleEmb);
                        std::memcpy(&dstRow[d], &s, 2);
                    }
                }
            }
            // Pinned host staging stays alive across stream execution: no mid-prefill sync needed.
            CUDA_CHECK(cudaMemcpyAsync(dTextEmb, hTextEmbPinned, embElems * sizeof(uint16_t),
                                       cudaMemcpyHostToDevice, stream));
        } else {
            kEmbedLookup<<<(totalSeq * H + 255) / 256, 256, 0, stream>>>(
                dTokens, embedTokens, dTextEmb, totalSeq, H, scaleEmb);
        }
        kCombineMasks<<<(totalSeq * H + 255) / 256, 256, 0, stream>>>(
            dTextEmb, dFeatEmb, dTextMask, dAudioMask, dCombined, totalSeq, H);

        runTransformerBatched(baseLm, dCombined, 1, totalSeq, true, &baseKv,
                              pNorm, pQ, pK, pV, pAttn, pProj, pGate, pUp, pLora);

        // FSQ on audio positions only
        runLinear(fsqInProj, dCombined, dFsqIn, totalSeq, pLora);
        kFsqTanhRound<<<(totalSeq * cfg.fsq_latent_dim + 255) / 256, 256, 0, stream>>>(
            dFsqIn, totalSeq * cfg.fsq_latent_dim, float(cfg.fsq_scale));
        runLinear(fsqOutProj, dFsqIn, dFsqOut, totalSeq, pLora);
        kApplyMaskSelect<<<(totalSeq * H + 255) / 256, 256, 0, stream>>>(
            dFsqOut, dCombined, dTextMask, dAudioMask, dCombined, totalSeq, H);

        // Copy last base_lm hidden -> dLmHidden
        CUDA_CHECK(cudaMemcpyAsync(dLmHidden, dCombined + size_t(totalSeq - 1) * H, size_t(H) * 2,
                                   cudaMemcpyDeviceToDevice, stream));

        // Prefill 3: fusion_concat_proj -> residual_lm prefill (fills resKv)
        kBuildResidualInputPrefill<<<(totalSeq * 2 * H + 255) / 256, 256, 0, stream>>>(
            dCombined, dFeatEmb, dAudioMask, dResIn2H, totalSeq, H);
        runLinear(fusionConcatProj, dResIn2H, dResIn, totalSeq, pLora);
        runTransformerBatched(residualLm, dResIn, 1, totalSeq, true, &resKv,
                              pNorm, pQ, pK, pV, pAttn, pProj, pGate, pUp, pLora);

        // Copy last residual_lm hidden -> dResHidden, last feat -> dPrefixCond
        CUDA_CHECK(cudaMemcpyAsync(dResHidden, dResIn + size_t(totalSeq - 1) * H, size_t(H) * 2,
                                   cudaMemcpyDeviceToDevice, stream));
        CUDA_CHECK(cudaMemcpyAsync(dPrefixCond, dFeat + size_t(totalSeq - 1) * P * D, size_t(P * D) * 2,
                                   cudaMemcpyDeviceToDevice, stream));

        // Set initial AR decode position & cfg value & reset streaming AudioVAE state
        CUDA_CHECK(cudaMemcpyAsync(dPos, &totalSeq, sizeof(int), cudaMemcpyHostToDevice, stream));
        CUDA_CHECK(cudaMemcpyAsync(dCfgValue, &req.cfg_value, sizeof(float), cudaMemcpyHostToDevice, stream));
        vae.resetStreamingState(stream);
        CUDA_CHECK(cudaStreamSynchronize(stream));

        SynthesisStats stats;
        stats.prefill_ms = msSince(tStart);
        stats.cuda_graph_used = enableCudaGraph && graphsCaptured;
        stats.quant_mode = activeQuant;

        // Release unusually large prefill arenas (>64 MiB) to keep peak VRAM bounded;
        // normal utterances reuse dPrefillArena with zero cudaMalloc/cudaFree calls.
        dPrefillDequant = nullptr;
        if (prefillArenaBytes > (64ull << 20) && dPrefillArena) {
            cudaFree(dPrefillArena);
            dPrefillArena = nullptr;
            prefillArenaBytes = 0;
        }
        pguard.ptrs.clear();

        // Autoregressive decode loop (CUDA Graph accelerated!)
        int effMaxLen = std::min(int(double(targetTextLen) * 6.0 + 10.0), req.max_len);
        effMaxLen = std::min(effMaxLen, cfg.max_length - totalSeq - 2);
        effMaxLen = std::max(effMaxLen, req.min_len + 1);

        std::mt19937_64 rng(req.seed);
        std::normal_distribution<float> normDist(0.0f, 1.0f);
        const int patchSamples = P * cfg.vae.decode_chunk_size; // 7680
        const bool needSpeedStretch = std::abs(req.speed_factor - 1.0f) > 1e-4f;
        std::vector<float> fullSamplesFloat;
        if (needSpeedStretch) fullSamplesFloat.reserve(size_t(effMaxLen) * patchSamples);

        for (int i = 0; i < effMaxLen; ++i) {
            if (isCancelled && isCancelled()) break;

            // Fill deterministic Gaussian noise patch [P, D]
            for (int k = 0; k < P * D; ++k) {
                hNoisePinned[k] = __float2bfloat16(normDist(rng));
            }
            CUDA_CHECK(cudaMemcpyAsync(dDitX, hNoisePinned, size_t(P * D) * sizeof(BF16),
                                       cudaMemcpyHostToDevice, stream));

            if (stats.cuda_graph_used) {
                CUDA_CHECK(cudaGraphLaunch(graphPatchExec, stream));
                CUDA_CHECK(cudaGraphLaunch(graphVaeChunkExec, stream));
            } else {
                emitPatchStepOps();
                emitVaeChunkOps();
            }

            CUDA_CHECK(cudaMemcpyAsync(hStopPinned, dStopFlag, sizeof(int), cudaMemcpyDeviceToHost, stream));
            CUDA_CHECK(cudaMemcpyAsync(hPcmPinned, vae.streamState.dPcm,
                                       size_t(patchSamples) * sizeof(int16_t), cudaMemcpyDeviceToHost, stream));
            CUDA_CHECK(cudaMemcpyAsync(hNanPinned, vae.streamState.dNanFlag, sizeof(int),
                                       cudaMemcpyDeviceToHost, stream));
            CUDA_CHECK(cudaStreamSynchronize(stream));

            require(*hNanPinned == 0, "Model returned non-finite audio samples");
            ++stats.patches;
            if (stats.patches == 1) {
                stats.first_chunk_ms = msSince(tStart);
            }

            bool stopNow = (i > req.min_len && *hStopPinned == 1);

            // Launch next LM step asynchronously BEFORE delivering PCM chunk to caller!
            if (!stopNow && i + 1 < effMaxLen) {
                if (stats.cuda_graph_used) {
                    CUDA_CHECK(cudaGraphLaunch(graphLmStepExec, stream));
                } else {
                    emitLmStepOps();
                }
            }

            if (needSpeedStretch) {
                size_t oldSz = fullSamplesFloat.size();
                fullSamplesFloat.resize(oldSz + size_t(patchSamples));
                for (int s = 0; s < patchSamples; ++s) {
                    fullSamplesFloat[oldSz + s] = float(hPcmPinned[s]) / 32767.0f;
                }
            } else {
                stats.total_pcm_bytes += size_t(patchSamples) * sizeof(int16_t);
                if (!onChunk(hPcmPinned, size_t(patchSamples))) {
                    CUDA_CHECK(cudaStreamSynchronize(stream));
                    break;
                }
            }

            if (stopNow) break;
        }

        CUDA_CHECK(cudaStreamSynchronize(stream));

        if (needSpeedStretch && !fullSamplesFloat.empty() && (!isCancelled || !isCancelled())) {
            auto stretched = timeStretchWsola(fullSamplesFloat, req.speed_factor, cfg.vae.out_sample_rate);
            std::vector<int16_t> pcm(stretched.size());
            for (size_t s = 0; s < stretched.size(); ++s) {
                float v = std::clamp(stretched[s], -1.0f, 1.0f);
                pcm[s] = int16_t(v * 32767.0f);
            }
            stats.total_pcm_bytes = pcm.size() * sizeof(int16_t);
            onChunk(pcm.data(), pcm.size());
        }

        stats.total_ms = msSince(tStart);
        return stats;
    }
};

// Public VoxCPM2Engine forwarding methods
VoxCPM2Engine::VoxCPM2Engine(const fs::path &modelDir, bool enableCudaGraph, const string &quantPreference)
    : impl_(std::make_unique<Impl>(modelDir, enableCudaGraph, quantPreference)) {}

VoxCPM2Engine::~VoxCPM2Engine() = default;

void VoxCPM2Engine::ensureLoaded() { impl_->ensureLoaded(); }
void VoxCPM2Engine::loadLora(const fs::path &loraPath) { impl_->loadLora(loraPath); }

void VoxCPM2Engine::preparePrompt(const string &loraPath, const string &refAudioPath, const string &promptText) {
    impl_->ensureLoaded();
    impl_->loadLora(fs::u8path(loraPath));
    impl_->ensureGraphsCaptured(10);
    impl_->getOrBuildPromptCache(loraPath, refAudioPath, promptText);
}

SynthesisStats VoxCPM2Engine::synthesize(const SynthesisRequest &req, const PcmChunkCallback &onChunk,
                                         const CancelCheck &isCancelled) {
    return impl_->synthesize(req, onChunk, isCancelled);
}

void VoxCPM2Engine::reclaim() { impl_->reclaim(); }
bool VoxCPM2Engine::isLoaded() const { return impl_->loaded; }
bool VoxCPM2Engine::cudaGraphEnabled() const { return impl_->enableCudaGraph; }
const string &VoxCPM2Engine::activeLora() const { return impl_->activeLoraPath; }
const string &VoxCPM2Engine::activeQuantMode() const { return impl_->activeQuant; }
size_t VoxCPM2Engine::vramAllocatedBytes() const {
    return impl_->modelAllocBytes + impl_->loraAllocBytes + (impl_->loaded ? (16ull << 20) : 0);
}
std::vector<int> VoxCPM2Engine::tokenize(const string &text) const { return impl_->tokenizer.encode(text); }

void VoxCPM2Engine::testAudioVaeEncode(const fs::path &wavPath, const string &paddingMode,
                                       std::vector<float> &outFeat, int &outPatches) {
    impl_->ensureLoaded();
    WavData wav = loadWavMono(wavPath);
    std::vector<float> audio16k = resampleMono(wav.samples, wav.sampleRate, impl_->cfg.vae.sample_rate);
    int patchLen = impl_->cfg.patch_size * impl_->cfg.vae.chunk_size;
    int rem = int(audio16k.size()) % patchLen;
    int pad = (rem == 0) ? 0 : (patchLen - rem);
    std::vector<float> padded;
    if (paddingMode == "left") {
        padded.assign(size_t(pad), 0.0f);
        padded.insert(padded.end(), audio16k.begin(), audio16k.end());
    } else {
        padded = std::move(audio16k);
        if (pad > 0) padded.resize(padded.size() + pad, 0.0f);
    }
    impl_->vae.encode(impl_->blas, impl_->stream, padded, outFeat, outPatches);
}

void VoxCPM2Engine::testAudioVaeDecode(const std::vector<float> &latentBdt, int totalFrames, bool streaming,
                                       std::vector<float> &outAudio) {
    impl_->ensureLoaded();
    (void)streaming;
    impl_->vae.decodeFull(impl_->blas, impl_->stream, latentBdt, totalFrames, outAudio);
}

} // namespace voxcpm
