#pragma once
#include "voxcpm.h"
#include "ops.cuh"
#include <cmath>
#include <vector>

namespace voxcpm {

// ============================================================================
// AudioVAEV2 CUDA Kernels (FP32, channel-first [C, T] layout)
// ============================================================================
__global__ void kSnake1d(const float *x, const float *alpha, float *out, int C, int T) {
    int idx = blockIdx.x * blockDim.x + threadIdx.x;
    if (idx < C * T) {
        int c = idx / T;
        float v = x[idx];
        float a = alpha[c];
        float s = sinf(a * v);
        out[idx] = v + (s * s) / (a + 1e-9f);
    }
}

__global__ void kSrScaleBias(float *x, const float *scale, const float *bias, int C, int T) {
    int idx = blockIdx.x * blockDim.x + threadIdx.x;
    if (idx < C * T) {
        int c = idx / T;
        x[idx] = x[idx] * scale[c] + bias[c];
    }
}

__global__ void kAddChannelBias(float *x, const float *bias, int C, int T) {
    int idx = blockIdx.x * blockDim.x + threadIdx.x;
    if (idx < C * T) {
        x[idx] += bias[idx / T];
    }
}

__global__ void kFp32AddInplace(float *dst, const float *src, int n) {
    int idx = blockIdx.x * blockDim.x + threadIdx.x;
    if (idx < n) dst[idx] += src[idx];
}

__global__ void kTanhInplace(float *x, int n) {
    int idx = blockIdx.x * blockDim.x + threadIdx.x;
    if (idx < n) x[idx] = tanhf(x[idx]);
}

__global__ void kAudioFp32ToPcm16(const float *src, int16_t *dst, int n, int *nanFlag) {
    int idx = blockIdx.x * blockDim.x + threadIdx.x;
    if (idx < n) {
        float v = src[idx];
        if (!isfinite(v)) {
            atomicExch(nanFlag, 1);
            v = 0.0f;
        }
        v = fminf(1.0f, fmaxf(-1.0f, v));
        dst[idx] = int16_t(v * 32767.0f);
    }
}

// Depthwise CausalConv1d: groups == C, k == 7, dilation == d, leftPad == 6 * d
// If hist != nullptr (streaming), uses hist[C, leftPad] for negative indices!
__global__ void kDepthwiseCausalConv1d(const float *x, const float *hist,
                                       const float *w, const float *bias,
                                       float *y, int C, int T, int k, int dilation, int leftPad) {
    int idx = blockIdx.x * blockDim.x + threadIdx.x;
    if (idx >= C * T) return;
    int c = idx / T;
    int t = idx % T;
    const float *xc = x + size_t(c) * T;
    const float *wc = w + size_t(c) * k;
    const float *hc = hist ? (hist + size_t(c) * leftPad) : nullptr;
    float sum = bias ? bias[c] : 0.0f;
    for (int j = 0; j < k; ++j) {
        int src = t - leftPad + j * dilation;
        float xv = 0.0f;
        if (src >= 0) {
            xv = xc[src];
        } else if (hc != nullptr) {
            int hIdx = leftPad + src;
            if (hIdx >= 0 && hIdx < leftPad) xv = hc[hIdx];
        }
        sum += xv * wc[j];
    }
    y[idx] = sum;
}

__global__ void kUpdateCausalHistCopy(const float *oldHist, const float *x, float *newHist,
                                      int C, int T, int P) {
    int idx = blockIdx.x * blockDim.x + threadIdx.x;
    if (idx >= C * P) return;
    int c = idx / P;
    int p = idx % P;
    const float *oh = oldHist + size_t(c) * P;
    const float *xc = x + size_t(c) * T;
    float *nh = newHist + size_t(c) * P;
    if (T >= P) {
        nh[p] = xc[T - P + p];
    } else {
        int src = p + T;
        nh[p] = (src < P) ? oh[src] : xc[src - P];
    }
}

// General CausalConv1d im2col: [C_in, T] -> col[C_in * k, T_out]
__global__ void kCausalIm2Col(const float *x, const float *hist, float *col,
                              int Cin, int T, int Tout, int k, int stride, int leftPad) {
    int idx = blockIdx.x * blockDim.x + threadIdx.x;
    int total = Cin * k * Tout;
    if (idx >= total) return;
    int to = idx % Tout;
    int rem = idx / Tout;
    int j = rem % k;
    int ci = rem / k;
    int src = to * stride - leftPad + j;
    float v = 0.0f;
    if (src >= 0 && src < T) {
        v = x[size_t(ci) * T + src];
    } else if (src < 0 && hist != nullptr) {
        int hIdx = leftPad + src;
        if (hIdx >= 0 && hIdx < leftPad) v = hist[size_t(ci) * leftPad + hIdx];
    }
    col[idx] = v;
}

// Build X_prev[Cin, T] from prevFrame[Cin] and x[Cin, T]:
// X_prev[ci, 0] = prevFrame ? prevFrame[ci] : 0; X_prev[ci, t] = x[ci, t-1] for t >= 1
__global__ void kBuildPrevSeq(const float *x, const float *prevFrame, float *xPrev, int Cin, int T) {
    int idx = blockIdx.x * blockDim.x + threadIdx.x;
    if (idx >= Cin * T) return;
    int ci = idx / T;
    int t = idx % T;
    if (t == 0) {
        xPrev[idx] = prevFrame ? prevFrame[ci] : 0.0f;
    } else {
        xPrev[idx] = x[size_t(ci) * T + (t - 1)];
    }
}

__global__ void kSaveLastFrame(const float *x, float *prevFrame, int Cin, int T) {
    int ci = blockIdx.x * blockDim.x + threadIdx.x;
    if (ci < Cin) {
        prevFrame[ci] = x[size_t(ci) * T + (T - 1)];
    }
}

// Reorder Y_tmp[Cout * stride, T] -> Y[Cout, T * stride] + bias[Cout]
__global__ void kTransposeConvReorder(const float *yTmp, const float *bias, float *yOut,
                                      int Cout, int T, int stride) {
    int idx = blockIdx.x * blockDim.x + threadIdx.x;
    int total = Cout * T * stride;
    if (idx >= total) return;
    int r = idx % stride;
    int rem = idx / stride;
    int p = rem % T;
    int co = rem / T;
    float v = yTmp[size_t(co * stride + r) * T + p];
    if (bias) v += bias[co];
    yOut[idx] = v;
}

// ============================================================================
// AudioVAEV2 Host/Device Module
// ============================================================================
class AudioVAEV2 {
public:
    AudioVaeConfig cfg;

    struct Conv1dWeights {
        float *w = nullptr;    // [Cout, Cin/groups, k]
        float *bias = nullptr; // [Cout]
        int cin = 0, cout = 0, k = 0, stride = 1, dilation = 1, groups = 1, leftPad = 0;
    };

    struct TransposeConvWeights {
        float *wCurr = nullptr; // [Cout * stride, Cin]
        float *wPrev = nullptr; // [Cout * stride, Cin]
        float *bias = nullptr;  // [Cout]
        int cin = 0, cout = 0, stride = 1;
    };

    struct ResUnitWeights {
        float *alpha0 = nullptr;
        Conv1dWeights dwConv;
        float *alpha1 = nullptr;
        Conv1dWeights pwConv;
    };

    struct EncBlockWeights {
        ResUnitWeights res[3];
        float *alphaPost = nullptr;
        Conv1dWeights downConv;
    };

    struct DecBlockWeights {
        float *srScale = nullptr; // [Cin] for out_sample_rate bucket
        float *srBias = nullptr;  // [Cin]
        float *alphaPre = nullptr;
        TransposeConvWeights upConv;
        ResUnitWeights res[3];
    };

    // Encoder weights
    Conv1dWeights encIn;
    EncBlockWeights encBlocks[4];
    Conv1dWeights encFcMu;

    // Decoder weights
    Conv1dWeights decInDw;
    Conv1dWeights decInPw;
    DecBlockWeights decBlocks[6];
    float *decOutAlpha = nullptr;
    Conv1dWeights decOutConv;

    // Streaming decoder causal state buffers (fixed GPU pointers -> CUDA Graph compatible!)
    struct StreamState {
        float *inDwHist = nullptr;       // [64, 6]
        float *upPrev[6]{};              // [Cin_i]
        float *resHist[6][3]{};          // [Cout_i, 6 * d]
        float *outConvHist = nullptr;    // [32, 6]
        float *histScratch = nullptr;    // temp buffer for updating hist safely
        size_t histScratchElems = 0;

        // Streaming single-patch decode buffers (L = 4 -> 7680 samples)
        float *dBufA = nullptr;
        float *dBufB = nullptr;
        float *dBufC = nullptr;
        float *dCol = nullptr;
        float *dPrevSeq = nullptr;
        int16_t *dPcm = nullptr;
        int *dNanFlag = nullptr;
    } streamState;

    std::vector<void *> ownedAllocs;

    ~AudioVAEV2() { release(); }

    void release() {
        for (void *p : ownedAllocs) cudaFree(p);
        ownedAllocs.clear();
        std::memset(&streamState, 0, sizeof(streamState));
    }

    float *allocFloat(size_t n) {
        float *p = nullptr;
        CUDA_CHECK(cudaMalloc(&p, n * sizeof(float)));
        ownedAllocs.push_back(p);
        return p;
    }

    float *uploadFloat(const std::vector<float> &v) {
        float *p = allocFloat(v.size());
        CUDA_CHECK(cudaMemcpy(p, v.data(), v.size() * sizeof(float), cudaMemcpyHostToDevice));
        return p;
    }

    // Fuse weight_norm: W[i, ...] = g[i] * v[i, ...] / ||v[i, ...]||_2
    static std::vector<float> fuseWeightNorm(const SafetensorsFile &sf, const string &prefix,
                                             int dim0, int innerCount) {
        auto wg = sf.get(prefix + ".weight_g", "F32");
        auto wv = sf.get(prefix + ".weight_v", "F32");
        require(wg.bytes == size_t(dim0) * 4, "weight_g size mismatch: " + prefix);
        require(wv.bytes == size_t(dim0) * size_t(innerCount) * 4, "weight_v size mismatch: " + prefix);
        const float *g = static_cast<const float *>(wg.data);
        const float *v = static_cast<const float *>(wv.data);
        std::vector<float> w(size_t(dim0) * size_t(innerCount));
        for (int i = 0; i < dim0; ++i) {
            double ss = 0.0;
            const float *vi = v + size_t(i) * innerCount;
            for (int j = 0; j < innerCount; ++j) ss += double(vi[j]) * double(vi[j]);
            double invNorm = (ss > 0.0) ? (double(g[i]) / std::sqrt(ss)) : 0.0;
            float *wi = w.data() + size_t(i) * innerCount;
            for (int j = 0; j < innerCount; ++j) wi[j] = float(double(vi[j]) * invNorm);
        }
        return w;
    }

    Conv1dWeights loadConv1d(const SafetensorsFile &sf, const string &prefix,
                             int cin, int cout, int k, int stride, int dilation, int groups, int leftPad) {
        Conv1dWeights cw;
        cw.cin = cin;
        cw.cout = cout;
        cw.k = k;
        cw.stride = stride;
        cw.dilation = dilation;
        cw.groups = groups;
        cw.leftPad = leftPad;
        int inner = (cin / groups) * k;
        auto w = fuseWeightNorm(sf, prefix, cout, inner);
        cw.w = uploadFloat(w);
        auto b = sf.get(prefix + ".bias", "F32", {cout});
        std::vector<float> bv(cout);
        std::memcpy(bv.data(), b.data, size_t(cout) * 4);
        cw.bias = uploadFloat(bv);
        return cw;
    }

    TransposeConvWeights loadTransposeConv1d(const SafetensorsFile &sf, const string &prefix,
                                             int cin, int cout, int stride) {
        TransposeConvWeights tw;
        tw.cin = cin;
        tw.cout = cout;
        tw.stride = stride;
        int k = 2 * stride;
        // Weight shape in PyTorch ConvTranspose1d is [Cin, Cout, k]
        auto w = fuseWeightNorm(sf, prefix, cin, cout * k);
        std::vector<float> wCurr(size_t(cout) * stride * cin);
        std::vector<float> wPrev(size_t(cout) * stride * cin);
        for (int ci = 0; ci < cin; ++ci) {
            for (int co = 0; co < cout; ++co) {
                for (int r = 0; r < stride; ++r) {
                    wCurr[size_t(co * stride + r) * cin + ci] = w[(size_t(ci) * cout + co) * k + r];
                    wPrev[size_t(co * stride + r) * cin + ci] = w[(size_t(ci) * cout + co) * k + (stride + r)];
                }
            }
        }
        tw.wCurr = uploadFloat(wCurr);
        tw.wPrev = uploadFloat(wPrev);
        auto b = sf.get(prefix + ".bias", "F32", {cout});
        std::vector<float> bv(cout);
        std::memcpy(bv.data(), b.data, size_t(cout) * 4);
        tw.bias = uploadFloat(bv);
        return tw;
    }

    float *loadAlpha(const SafetensorsFile &sf, const string &prefix, int C) {
        auto a = sf.get(prefix + ".alpha", "F32", {1, C, 1});
        std::vector<float> av(C);
        std::memcpy(av.data(), a.data, size_t(C) * 4);
        return uploadFloat(av);
    }

    ResUnitWeights loadResUnit(const SafetensorsFile &sf, const string &prefix, int dim, int dilation) {
        ResUnitWeights ru;
        ru.alpha0 = loadAlpha(sf, prefix + ".block.0", dim);
        ru.dwConv = loadConv1d(sf, prefix + ".block.1", dim, dim, 7, 1, dilation, dim, 6 * dilation);
        ru.alpha1 = loadAlpha(sf, prefix + ".block.2", dim);
        ru.pwConv = loadConv1d(sf, prefix + ".block.3", dim, dim, 1, 1, 1, 1, 0);
        return ru;
    }

    void load(const fs::path &modelDir, const AudioVaeConfig &config) {
        release();
        cfg = config;

        fs::path stPath = modelDir / "audiovae.safetensors";
        fs::path manifestPath = modelDir / "audiovae.safetensors.manifest.json";
        require(fs::is_regular_file(stPath), "Missing audiovae.safetensors: " + stPath.u8string());
        require(fs::is_regular_file(manifestPath),
                "Missing audiovae.safetensors.manifest.json: " + manifestPath.u8string());

        // Verify SHA-256 and byte size against manifest
        {
            std::ifstream mf(manifestPath, std::ios::binary);
            require(mf.is_open(), "Cannot open audiovae manifest");
            Json m = Json::parse(mf);
            require(m.at("format").get<string>() == "voxcpm2-audiovae-v1", "Invalid audiovae manifest format");
            size_t expectedBytes = m.at("bytes").get<size_t>();
            string expectedSha = m.at("sha256").get<string>();
            size_t expectedCount = m.at("tensorCount").get<size_t>();
            size_t actualBytes = size_t(fs::file_size(stPath));
            require(actualBytes == expectedBytes, "audiovae.safetensors size mismatch");
            string actualSha = sha256File(stPath);
            require(actualSha == expectedSha, "audiovae.safetensors SHA-256 verification failed");
            SafetensorsFile checkSf(stPath);
            require(checkSf.tensorCount() == expectedCount, "audiovae.safetensors tensor count mismatch");
        }

        SafetensorsFile sf(stPath);

        // 1. Encoder
        encIn = loadConv1d(sf, "encoder.block.0", 1, cfg.encoder_dim, 7, 1, 1, 1, 6);
        int ch = cfg.encoder_dim;
        const int dilations[3] = {1, 3, 9};
        for (int i = 0; i < 4; ++i) {
            int stride = cfg.encoder_rates[i];
            int outCh = ch * 2;
            string pfx = "encoder.block." + std::to_string(i + 1);
            for (int j = 0; j < 3; ++j) {
                encBlocks[i].res[j] = loadResUnit(sf, pfx + ".block." + std::to_string(j), ch, dilations[j]);
            }
            encBlocks[i].alphaPost = loadAlpha(sf, pfx + ".block.3", ch);
            encBlocks[i].downConv = loadConv1d(sf, pfx + ".block.4", ch, outCh, 2 * stride, stride, 1, 1, stride);
            ch = outCh;
        }
        encFcMu = loadConv1d(sf, "encoder.fc_mu", ch, cfg.latent_dim, 3, 1, 1, 1, 2);

        // 2. Decoder (compute sr_idx = bucketize(out_sample_rate, sr_bin_boundaries))
        int srIdx = 0;
        for (int b : cfg.sr_bin_boundaries) {
            if (cfg.out_sample_rate > b) ++srIdx;
        }
        int numBuckets = int(cfg.sr_bin_boundaries.size()) + 1;

        decInDw = loadConv1d(sf, "decoder.model.0", cfg.latent_dim, cfg.latent_dim, 7, 1, 1, cfg.latent_dim, 6);
        decInPw = loadConv1d(sf, "decoder.model.1", cfg.latent_dim, cfg.decoder_dim, 1, 1, 1, 1, 0);

        int dCh = cfg.decoder_dim;
        for (int i = 0; i < 6; ++i) {
            int stride = cfg.decoder_rates[i];
            int outCh = dCh / 2;
            string sPfx = "decoder.sr_cond_model." + std::to_string(i + 2);
            auto sc = sf.get(sPfx + ".scale_embed.weight", "F32", {numBuckets, dCh});
            auto bs = sf.get(sPfx + ".bias_embed.weight", "F32", {numBuckets, dCh});
            std::vector<float> scRow(dCh), bsRow(dCh);
            std::memcpy(scRow.data(), static_cast<const float *>(sc.data) + size_t(srIdx) * dCh, size_t(dCh) * 4);
            std::memcpy(bsRow.data(), static_cast<const float *>(bs.data) + size_t(srIdx) * dCh, size_t(dCh) * 4);
            decBlocks[i].srScale = uploadFloat(scRow);
            decBlocks[i].srBias = uploadFloat(bsRow);

            string dPfx = "decoder.model." + std::to_string(i + 2);
            decBlocks[i].alphaPre = loadAlpha(sf, dPfx + ".block.0", dCh);
            decBlocks[i].upConv = loadTransposeConv1d(sf, dPfx + ".block.1", dCh, outCh, stride);
            for (int j = 0; j < 3; ++j) {
                decBlocks[i].res[j] = loadResUnit(sf, dPfx + ".block." + std::to_string(j + 2), outCh, dilations[j]);
            }
            dCh = outCh;
        }
        decOutAlpha = loadAlpha(sf, "decoder.model.8", dCh);
        decOutConv = loadConv1d(sf, "decoder.model.9", dCh, 1, 7, 1, 1, 1, 6);

        // 3. Allocate fixed streaming state & single-patch scratch buffers
        initStreamingBuffers();
    }

    void initStreamingBuffers() {
        streamState.inDwHist = allocFloat(size_t(cfg.latent_dim) * 6);
        size_t maxHist = size_t(cfg.latent_dim) * 6;
        int dCh = cfg.decoder_dim;
        const int dilations[3] = {1, 3, 9};
        for (int i = 0; i < 6; ++i) {
            int outCh = dCh / 2;
            streamState.upPrev[i] = allocFloat(dCh);
            for (int j = 0; j < 3; ++j) {
                size_t elems = size_t(outCh) * size_t(6 * dilations[j]);
                streamState.resHist[i][j] = allocFloat(elems);
                if (elems > maxHist) maxHist = elems;
            }
            dCh = outCh;
        }
        streamState.outConvHist = allocFloat(size_t(dCh) * 6);
        streamState.histScratchElems = maxHist;
        streamState.histScratch = allocFloat(maxHist);

        // Max activation size for 1 patch (L=4):
        // Stage 0 (L=4, C=2048): 8192
        // Stage 1 (L=32, C=1024): 32768
        // Stage 2 (L=192, C=512): 98304
        // Stage 3 (L=960, C=256): 245760
        // Stage 4 (L=1920, C=128): 245760
        // Stage 5 (L=3840, C=64): 245760
        // Stage 6 (L=7680, C=32): 245760
        // Max col for model.9 (32*7 * 7680) = 1,720,320 floats (~6.8 MB)
        constexpr size_t kPatchMaxAct = 512 * 1024;
        constexpr size_t kPatchMaxCol = 2 * 1024 * 1024;
        streamState.dBufA = allocFloat(kPatchMaxAct);
        streamState.dBufB = allocFloat(kPatchMaxAct);
        streamState.dBufC = allocFloat(kPatchMaxAct);
        streamState.dCol = allocFloat(kPatchMaxCol);
        streamState.dPrevSeq = allocFloat(kPatchMaxAct);
        CUDA_CHECK(cudaMalloc(&streamState.dPcm, size_t(4 * cfg.decode_chunk_size) * sizeof(int16_t)));
        ownedAllocs.push_back(streamState.dPcm);
        CUDA_CHECK(cudaMalloc(&streamState.dNanFlag, sizeof(int)));
        ownedAllocs.push_back(streamState.dNanFlag);
    }

    void resetStreamingState(cudaStream_t stream) {
        CUDA_CHECK(cudaMemsetAsync(streamState.inDwHist, 0, size_t(cfg.latent_dim) * 6 * 4, stream));
        int dCh = cfg.decoder_dim;
        const int dilations[3] = {1, 3, 9};
        for (int i = 0; i < 6; ++i) {
            int outCh = dCh / 2;
            CUDA_CHECK(cudaMemsetAsync(streamState.upPrev[i], 0, size_t(dCh) * 4, stream));
            for (int j = 0; j < 3; ++j) {
                CUDA_CHECK(cudaMemsetAsync(streamState.resHist[i][j], 0,
                                           size_t(outCh) * size_t(6 * dilations[j]) * 4, stream));
            }
            dCh = outCh;
        }
        CUDA_CHECK(cudaMemsetAsync(streamState.outConvHist, 0, size_t(dCh) * 6 * 4, stream));
        CUDA_CHECK(cudaMemsetAsync(streamState.dNanFlag, 0, sizeof(int), stream));
    }

    // Run a Conv1d layer (general, pointwise, or depthwise)
    void runConv1d(cublasHandle_t blas, cudaStream_t stream,
                   const Conv1dWeights &cw, const float *x, float *y,
                   int T, float *colScratch, float *hist, float *histScratch) const {
        int Tout = T / cw.stride;
        if (cw.groups == cw.cin && cw.cin == cw.cout) {
            int total = cw.cout * T;
            kDepthwiseCausalConv1d<<<(total + 255) / 256, 256, 0, stream>>>(
                x, hist, cw.w, cw.bias, y, cw.cin, T, cw.k, cw.dilation, cw.leftPad);
            if (hist && cw.leftPad > 0) {
                int hTotal = cw.cin * cw.leftPad;
                kUpdateCausalHistCopy<<<(hTotal + 255) / 256, 256, 0, stream>>>(
                    hist, x, histScratch, cw.cin, T, cw.leftPad);
                CUDA_CHECK(cudaMemcpyAsync(hist, histScratch, size_t(hTotal) * 4,
                                           cudaMemcpyDeviceToDevice, stream));
            }
            return;
        }
        const float *inMat = x;
        int Kdim = cw.cin;
        if (cw.k > 1 || cw.stride > 1) {
            int total = cw.cin * cw.k * Tout;
            kCausalIm2Col<<<(total + 255) / 256, 256, 0, stream>>>(
                x, hist, colScratch, cw.cin, T, Tout, cw.k, cw.stride, cw.leftPad);
            if (hist && cw.leftPad > 0) {
                int hTotal = cw.cin * cw.leftPad;
                kUpdateCausalHistCopy<<<(hTotal + 255) / 256, 256, 0, stream>>>(
                    hist, x, histScratch, cw.cin, T, cw.leftPad);
                CUDA_CHECK(cudaMemcpyAsync(hist, histScratch, size_t(hTotal) * 4,
                                           cudaMemcpyDeviceToDevice, stream));
            }
            inMat = colScratch;
            Kdim = cw.cin * cw.k;
        }
        float alpha = 1.0f, beta = 0.0f;
        // Row-major Y[Cout, Tout] = W[Cout, Kdim] @ inMat[Kdim, Tout]
        // Col-major Y^T[Tout, Cout] = inMat^T[Tout, Kdim] @ W^T[Kdim, Cout]
        CUBLAS_CHECK(cublasSgemm(
            blas, CUBLAS_OP_N, CUBLAS_OP_N,
            Tout, cw.cout, Kdim,
            &alpha,
            inMat, Tout,
            cw.w, Kdim,
            &beta,
            y, Tout));
        int total = cw.cout * Tout;
        kAddChannelBias<<<(total + 255) / 256, 256, 0, stream>>>(y, cw.bias, cw.cout, Tout);
    }

    void runResUnit(cublasHandle_t blas, cudaStream_t stream,
                    const ResUnitWeights &ru, float *x, float *tmpA, float *tmpB,
                    int C, int T, float *dwHist, float *histScratch) const {
        int n = C * T;
        kSnake1d<<<(n + 255) / 256, 256, 0, stream>>>(x, ru.alpha0, tmpA, C, T);
        runConv1d(blas, stream, ru.dwConv, tmpA, tmpB, T, nullptr, dwHist, histScratch);
        kSnake1d<<<(n + 255) / 256, 256, 0, stream>>>(tmpB, ru.alpha1, tmpA, C, T);
        runConv1d(blas, stream, ru.pwConv, tmpA, tmpB, T, nullptr, nullptr, nullptr);
        kFp32AddInplace<<<(n + 255) / 256, 256, 0, stream>>>(x, tmpB, n);
    }

    void runTransposeConv(cublasHandle_t blas, cudaStream_t stream,
                          const TransposeConvWeights &tw, const float *x, float *y,
                          int T, float *prevFrame, float *prevSeqScratch, float *colScratch) const {
        int nIn = tw.cin * T;
        kBuildPrevSeq<<<(nIn + 255) / 256, 256, 0, stream>>>(x, prevFrame, prevSeqScratch, tw.cin, T);
        if (prevFrame) {
            kSaveLastFrame<<<(tw.cin + 255) / 256, 256, 0, stream>>>(x, prevFrame, tw.cin, T);
        }
        int M = tw.cout * tw.stride;
        float alpha = 1.0f, beta0 = 0.0f, beta1 = 1.0f;
        // colScratch[Cout * stride, T] = wPrev[Cout * stride, Cin] @ prevSeq[Cin, T]
        CUBLAS_CHECK(cublasSgemm(
            blas, CUBLAS_OP_N, CUBLAS_OP_N,
            T, M, tw.cin,
            &alpha,
            prevSeqScratch, T,
            tw.wPrev, tw.cin,
            &beta0,
            colScratch, T));
        // colScratch += wCurr[Cout * stride, Cin] @ x[Cin, T]
        CUBLAS_CHECK(cublasSgemm(
            blas, CUBLAS_OP_N, CUBLAS_OP_N,
            T, M, tw.cin,
            &alpha,
            x, T,
            tw.wCurr, tw.cin,
            &beta1,
            colScratch, T));
        int total = tw.cout * T * tw.stride;
        kTransposeConvReorder<<<(total + 255) / 256, 256, 0, stream>>>(
            colScratch, tw.bias, y, tw.cout, T, tw.stride);
    }

    // Encode 16 kHz mono audio (already padded to multiple of 4*640=2560) -> [numPatches, 4, 64] FP32 on host
    void encode(cublasHandle_t blas, cudaStream_t stream,
                const std::vector<float> &paddedAudio,
                std::vector<float> &outPatches, int &outNumPatches) const {
        int L = int(paddedAudio.size());
        require(L > 0 && (L % (4 * cfg.chunk_size)) == 0, "Audio length must be a multiple of patch_len");
        int latentFrames = L / cfg.chunk_size;
        outNumPatches = latentFrames / 4;

        // Peak encoder buffer size: after block.0: [128, L], im2col for block.1 downConv: [128*4, L/2] = 256*L
        size_t maxAct = size_t(cfg.encoder_dim) * size_t(L);
        size_t maxCol = size_t(cfg.encoder_dim) * 4 * size_t(L); // plenty for all stages
        float *bufA = nullptr, *bufB = nullptr, *bufC = nullptr, *col = nullptr;
        CUDA_CHECK(cudaMalloc(&bufA, maxAct * sizeof(float)));
        CUDA_CHECK(cudaMalloc(&bufB, maxAct * sizeof(float)));
        CUDA_CHECK(cudaMalloc(&bufC, maxAct * sizeof(float)));
        CUDA_CHECK(cudaMalloc(&col, maxCol * sizeof(float)));
        struct FreeGuard {
            float *a, *b, *c, *d;
            ~FreeGuard() { cudaFree(a); cudaFree(b); cudaFree(c); cudaFree(d); }
        } guard{bufA, bufB, bufC, col};

        CUDA_CHECK(cudaMemcpyAsync(bufA, paddedAudio.data(), size_t(L) * 4, cudaMemcpyHostToDevice, stream));
        // encoder.block.0: [1, L] -> [128, L]
        runConv1d(blas, stream, encIn, bufA, bufB, L, col, nullptr, nullptr);
        std::swap(bufA, bufB);

        int T = L;
        int C = cfg.encoder_dim;
        for (int i = 0; i < 4; ++i) {
            for (int j = 0; j < 3; ++j) {
                runResUnit(blas, stream, encBlocks[i].res[j], bufA, bufB, bufC, C, T, nullptr, nullptr);
            }
            int n = C * T;
            kSnake1d<<<(n + 255) / 256, 256, 0, stream>>>(bufA, encBlocks[i].alphaPost, bufB, C, T);
            runConv1d(blas, stream, encBlocks[i].downConv, bufB, bufA, T, col, nullptr, nullptr);
            T /= cfg.encoder_rates[i];
            C *= 2;
        }
        // encoder.fc_mu: [2048, T] -> [64, T]
        runConv1d(blas, stream, encFcMu, bufA, bufB, T, col, nullptr, nullptr);

        // Copy [64, latentFrames] to host and permute to [numPatches, 4, 64]
        std::vector<float> zDT(size_t(cfg.latent_dim) * latentFrames);
        CUDA_CHECK(cudaMemcpyAsync(zDT.data(), bufB, zDT.size() * 4, cudaMemcpyDeviceToHost, stream));
        CUDA_CHECK(cudaStreamSynchronize(stream));

        outPatches.resize(size_t(outNumPatches) * 4 * cfg.latent_dim);
        for (int p = 0; p < outNumPatches; ++p) {
            for (int f = 0; f < 4; ++f) {
                int frame = p * 4 + f;
                for (int d = 0; d < cfg.latent_dim; ++d) {
                    outPatches[(size_t(p) * 4 + f) * cfg.latent_dim + d] = zDT[size_t(d) * latentFrames + frame];
                }
            }
        }
    }

    // Streaming single-patch decode (CUDA Graph compatible!):
    // Input: dLatentDP [64, 4] FP32 on device
    // Output: streamState.dPcm [7680] int16_t PCM on device (and streamState.dBufA [7680] FP32)
    void decodePatchStreaming(cublasHandle_t blas, cudaStream_t stream, const float *dLatentDP) {
        int T = 4; // patch_size
        float *x = streamState.dBufA;
        float *tmpA = streamState.dBufB;
        float *tmpB = streamState.dBufC;

        runConv1d(blas, stream, decInDw, dLatentDP, tmpA, T, nullptr,
                  streamState.inDwHist, streamState.histScratch);
        runConv1d(blas, stream, decInPw, tmpA, x, T, nullptr, nullptr, nullptr);

        int C = cfg.decoder_dim;
        for (int i = 0; i < 6; ++i) {
            int n = C * T;
            kSrScaleBias<<<(n + 255) / 256, 256, 0, stream>>>(
                x, decBlocks[i].srScale, decBlocks[i].srBias, C, T);
            kSnake1d<<<(n + 255) / 256, 256, 0, stream>>>(x, decBlocks[i].alphaPre, tmpA, C, T);
            runTransposeConv(blas, stream, decBlocks[i].upConv, tmpA, x, T,
                             streamState.upPrev[i], streamState.dPrevSeq, streamState.dCol);
            T *= cfg.decoder_rates[i];
            C /= 2;
            for (int j = 0; j < 3; ++j) {
                runResUnit(blas, stream, decBlocks[i].res[j], x, tmpA, tmpB, C, T,
                           streamState.resHist[i][j], streamState.histScratch);
            }
        }
        int n = C * T;
        kSnake1d<<<(n + 255) / 256, 256, 0, stream>>>(x, decOutAlpha, tmpA, C, T);
        runConv1d(blas, stream, decOutConv, tmpA, x, T, streamState.dCol,
                  streamState.outConvHist, streamState.histScratch);
        kTanhInplace<<<(T + 255) / 256, 256, 0, stream>>>(x, T);
        kAudioFp32ToPcm16<<<(T + 255) / 256, 256, 0, stream>>>(x, streamState.dPcm, T, streamState.dNanFlag);
    }

    // Full decode (non-streaming, arbitrary length T frames): zDT is [64, T] on host -> [T * 1920] FP32
    void decodeFull(cublasHandle_t blas, cudaStream_t stream,
                    const std::vector<float> &zDT, int totalFrames,
                    std::vector<float> &outAudio) {
        // Because causal streaming decode is mathematically identical to full causal decode,
        // decode in 4-frame patches using streaming state for O(1) VRAM!
        require(totalFrames > 0 && (totalFrames % 4) == 0, "decodeFull expects multiple of 4 frames");
        resetStreamingState(stream);
        float *dPatch = nullptr;
        CUDA_CHECK(cudaMalloc(&dPatch, size_t(cfg.latent_dim) * 4 * 4));
        struct Fg { float *p; ~Fg() { cudaFree(p); } } fg{dPatch};

        int numPatches = totalFrames / 4;
        int samplesPerPatch = 4 * cfg.decode_chunk_size;
        outAudio.resize(size_t(numPatches) * samplesPerPatch);
        std::vector<float> hostPatch(size_t(cfg.latent_dim) * 4);

        for (int p = 0; p < numPatches; ++p) {
            for (int d = 0; d < cfg.latent_dim; ++d) {
                for (int f = 0; f < 4; ++f) {
                    hostPatch[size_t(d) * 4 + f] = zDT[size_t(d) * totalFrames + p * 4 + f];
                }
            }
            CUDA_CHECK(cudaMemcpyAsync(dPatch, hostPatch.data(), hostPatch.size() * 4,
                                       cudaMemcpyHostToDevice, stream));
            decodePatchStreaming(blas, stream, dPatch);
            CUDA_CHECK(cudaMemcpyAsync(outAudio.data() + size_t(p) * samplesPerPatch,
                                       streamState.dBufA, size_t(samplesPerPatch) * 4,
                                       cudaMemcpyDeviceToHost, stream));
        }
        CUDA_CHECK(cudaStreamSynchronize(stream));
    }
};

} // namespace voxcpm
