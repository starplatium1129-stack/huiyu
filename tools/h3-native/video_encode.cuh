#pragma once
#ifndef NOMINMAX
#define NOMINMAX
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include "thirdparty/nvEncodeAPI.h"
#include <cstring>

namespace h3::venc {

// Convert one ImageNet-normalized FP16 RGB frame [H, W, 3] in VRAM directly to
// BT.601 studio-range NV12 (matching FFmpeg swscale default rgb24->nv12).
// Also checks every pixel for NaN/Inf via a single device error flag.
__device__ inline float unnormByte(__half h, float scale, float mean, int *nonFinite) {
    float v = __half2float(h);
    if (!isfinite(v)) {
        atomicOr(nonFinite, 1);
        return 0.f;
    }
    v = fminf(fmaxf(v * scale + mean, 0.f), 1.f);
    return rintf(255.f * v);
}

__device__ inline uint8_t clampByte(float v) {
    return static_cast<uint8_t>(fminf(fmaxf(rintf(v), 0.f), 255.f));
}

__global__ void fp16RgbToNv12(const __half *rgb, uint8_t *yPlane, uint8_t *uvPlane,
                              int width, int height, size_t pitch, int *nonFinite) {
    int bx = blockIdx.x * blockDim.x + threadIdx.x;
    int by = blockIdx.y * blockDim.y + threadIdx.y;
    if (bx >= width / 2 || by >= height / 2) return;

    int x0 = bx * 2;
    int y0 = by * 2;
    float sumR = 0.f, sumG = 0.f, sumB = 0.f;

    #pragma unroll
    for (int dy = 0; dy < 2; ++dy) {
        int y = y0 + dy;
        size_t rowSrc = size_t(y) * width * 3;
        uint8_t *rowY = yPlane + size_t(y) * pitch;
        #pragma unroll
        for (int dx = 0; dx < 2; ++dx) {
            int x = x0 + dx;
            const __half *p = rgb + rowSrc + size_t(x) * 3;
            float r = unnormByte(p[0], 0.229f, 0.485f, nonFinite);
            float g = unnormByte(p[1], 0.224f, 0.456f, nonFinite);
            float b = unnormByte(p[2], 0.225f, 0.406f, nonFinite);
            float luma = 16.f + (65.738f * r + 129.057f * g + 25.064f * b) * (1.f / 256.f);
            rowY[x] = clampByte(luma);
            sumR += r;
            sumG += g;
            sumB += b;
        }
    }

    float ar = 0.25f * sumR;
    float ag = 0.25f * sumG;
    float ab = 0.25f * sumB;
    float u = 128.f + (-37.945f * ar - 74.494f * ag + 112.439f * ab) * (1.f / 256.f);
    float v = 128.f + (112.439f * ar - 94.154f * ag - 18.285f * ab) * (1.f / 256.f);
    uint8_t *rowUV = uvPlane + size_t(by) * pitch;
    rowUV[bx * 2 + 0] = clampByte(u);
    rowUV[bx * 2 + 1] = clampByte(v);
}

class CudaNvenc {
    using CuCtxGetCurrentFn = int (WINAPI *)(void **);
    using NvEncMaxVersionFn = NVENCSTATUS (NVENCAPI *)(uint32_t *);
    using NvEncCreateInstanceFn = NVENCSTATUS (NVENCAPI *)(NV_ENCODE_API_FUNCTION_LIST *);

    HMODULE cudaDll = nullptr;
    HMODULE nvencDll = nullptr;
    NV_ENCODE_API_FUNCTION_LIST fn{};
    void *encoder = nullptr;
    void *nv12Dev = nullptr;
    size_t nv12Pitch = 0;
    NV_ENC_REGISTERED_PTR registered = nullptr;
    NV_ENC_OUTPUT_PTR bitstream = nullptr;
    int width = 0;
    int height = 0;
    bool initialized = false;

    void release() noexcept {
        if (encoder) {
            if (registered && fn.nvEncUnregisterResource)
                fn.nvEncUnregisterResource(encoder, registered);
            registered = nullptr;
            if (bitstream && fn.nvEncDestroyBitstreamBuffer)
                fn.nvEncDestroyBitstreamBuffer(encoder, bitstream);
            bitstream = nullptr;
            if (fn.nvEncDestroyEncoder)
                fn.nvEncDestroyEncoder(encoder);
            encoder = nullptr;
        }
        if (nv12Dev) {
            cudaFree(nv12Dev);
            nv12Dev = nullptr;
        }
        if (nvencDll) {
            FreeLibrary(nvencDll);
            nvencDll = nullptr;
        }
        if (cudaDll) {
            FreeLibrary(cudaDll);
            cudaDll = nullptr;
        }
        initialized = false;
    }

    string statusMessage(const char *op, NVENCSTATUS st) const {
        const char *detail = (encoder && fn.nvEncGetLastErrorString) ? fn.nvEncGetLastErrorString(encoder) : nullptr;
        string msg = string("NVENC ") + op + " failed (status=" + std::to_string(int(st)) + ")";
        if (detail && *detail) msg += string(": ") + detail;
        return msg;
    }

public:
    CudaNvenc() = default;
    CudaNvenc(const CudaNvenc &) = delete;
    CudaNvenc &operator=(const CudaNvenc &) = delete;
    ~CudaNvenc() { release(); }

    void close() noexcept { release(); }
    uint8_t *yPlane() const { return static_cast<uint8_t *>(nv12Dev); }
    uint8_t *uvPlane() const { return static_cast<uint8_t *>(nv12Dev) + size_t(height) * nv12Pitch; }
    size_t pitch() const { return nv12Pitch; }

    bool tryOpen(int w, int h, int fps, string &reason) {
        release();
        width = w;
        height = h;
        // Ensure CUDA primary context is active on the current thread.
        if (cudaFree(nullptr) != cudaSuccess) {
            reason = "CUDA context unavailable";
            return false;
        }
        cudaDll = LoadLibraryW(L"nvcuda.dll");
        if (!cudaDll) {
            reason = "nvcuda.dll not found";
            return false;
        }
        auto getCtx = reinterpret_cast<CuCtxGetCurrentFn>(GetProcAddress(cudaDll, "cuCtxGetCurrent"));
        void *cuCtx = nullptr;
        if (!getCtx || getCtx(&cuCtx) != 0 || !cuCtx) {
            reason = "cuCtxGetCurrent failed";
            release();
            return false;
        }

        nvencDll = LoadLibraryW(L"nvEncodeAPI64.dll");
        if (!nvencDll) {
            reason = "nvEncodeAPI64.dll not found";
            release();
            return false;
        }
        auto getMaxVer = reinterpret_cast<NvEncMaxVersionFn>(GetProcAddress(nvencDll, "NvEncodeAPIGetMaxSupportedVersion"));
        auto createInst = reinterpret_cast<NvEncCreateInstanceFn>(GetProcAddress(nvencDll, "NvEncodeAPICreateInstance"));
        if (!getMaxVer || !createInst) {
            reason = "nvEncodeAPI64.dll missing entry points";
            release();
            return false;
        }
        uint32_t maxVer = 0;
        NVENCSTATUS st = getMaxVer(&maxVer);
        uint32_t maxMajor = maxVer >> 4, maxMinor = maxVer & 0xfu;
        constexpr uint32_t minVer = (NVENCAPI_MAJOR_VERSION << 4) | NVENCAPI_MINOR_VERSION;
        if (st != NV_ENC_SUCCESS || maxVer < minVer) {
            reason = "driver NVENC API version too old (" + std::to_string(maxMajor) + "." + std::to_string(maxMinor) + ")";
            release();
            return false;
        }

        std::memset(&fn, 0, sizeof fn);
        fn.version = NV_ENCODE_API_FUNCTION_LIST_VER;
        st = createInst(&fn);
        if (st != NV_ENC_SUCCESS || !fn.nvEncOpenEncodeSessionEx) {
            reason = "NvEncodeAPICreateInstance failed (" + std::to_string(int(st)) + ")";
            release();
            return false;
        }

        NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS openParams{};
        openParams.version = NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS_VER;
        openParams.deviceType = NV_ENC_DEVICE_TYPE_CUDA;
        openParams.device = cuCtx;
        openParams.apiVersion = NVENCAPI_VERSION;
        st = fn.nvEncOpenEncodeSessionEx(&openParams, &encoder);
        if (st != NV_ENC_SUCCESS || !encoder) {
            reason = "NvEncOpenEncodeSessionEx failed (" + std::to_string(int(st)) + ")";
            release();
            return false;
        }

        NV_ENC_PRESET_CONFIG presetCfg{};
        presetCfg.version = NV_ENC_PRESET_CONFIG_VER;
        presetCfg.presetCfg.version = NV_ENC_CONFIG_VER;
        st = fn.nvEncGetEncodePresetConfigEx(encoder, NV_ENC_CODEC_H264_GUID,
                                             NV_ENC_PRESET_P4_GUID,
                                             NV_ENC_TUNING_INFO_HIGH_QUALITY, &presetCfg);
        if (st != NV_ENC_SUCCESS) {
            reason = statusMessage("GetEncodePresetConfigEx", st);
            release();
            return false;
        }

        NV_ENC_CONFIG config = presetCfg.presetCfg;
        config.version = NV_ENC_CONFIG_VER;
        config.profileGUID = NV_ENC_H264_PROFILE_MAIN_GUID;
        config.gopLength = 250;
        config.frameIntervalP = 1; // IPPP: zero reorder delay, exact Annex-B frame timing
        config.frameFieldMode = NV_ENC_PARAMS_FRAME_FIELD_MODE_FRAME;
        config.rcParams.version = NV_ENC_RC_PARAMS_VER;
        config.rcParams.rateControlMode = NV_ENC_PARAMS_RC_VBR;
        config.rcParams.averageBitRate = 0;
        config.rcParams.maxBitRate = 0;
        config.rcParams.targetQuality = 23;
        config.rcParams.targetQualityLSB = 0;
        config.rcParams.enableLookahead = 0;
        config.rcParams.lookaheadDepth = 0;
        config.rcParams.zeroReorderDelay = 1;

        auto &h264 = config.encodeCodecConfig.h264Config;
        h264.idrPeriod = 250;
        h264.repeatSPSPPS = 1;
        h264.disableSPSPPS = 0;
        h264.chromaFormatIDC = 1;
        h264.level = NV_ENC_LEVEL_AUTOSELECT;
        h264.hierarchicalBFrames = 0;
        h264.useBFramesAsRef = NV_ENC_BFRAME_REF_MODE_DISABLED;

        NV_ENC_INITIALIZE_PARAMS initParams{};
        initParams.version = NV_ENC_INITIALIZE_PARAMS_VER;
        initParams.encodeGUID = NV_ENC_CODEC_H264_GUID;
        initParams.presetGUID = NV_ENC_PRESET_P4_GUID;
        initParams.tuningInfo = NV_ENC_TUNING_INFO_HIGH_QUALITY;
        initParams.encodeWidth = uint32_t(w);
        initParams.encodeHeight = uint32_t(h);
        initParams.darWidth = uint32_t(w);
        initParams.darHeight = uint32_t(h);
        initParams.frameRateNum = uint32_t(fps);
        initParams.frameRateDen = 1;
        initParams.enableEncodeAsync = 0;
        initParams.enablePTD = 1;
        initParams.enableWeightedPrediction = 0;
        initParams.encodeConfig = &config;
        initParams.maxEncodeWidth = uint32_t(w);
        initParams.maxEncodeHeight = uint32_t(h);

        st = fn.nvEncInitializeEncoder(encoder, &initParams);
        if (st != NV_ENC_SUCCESS) {
            reason = statusMessage("InitializeEncoder", st);
            release();
            return false;
        }

        cudaError_t cerr = cudaMallocPitch(&nv12Dev, &nv12Pitch, size_t(w), size_t(h) * 3 / 2);
        if (cerr != cudaSuccess) {
            reason = string("cudaMallocPitch NV12 failed: ") + cudaGetErrorString(cerr);
            release();
            return false;
        }

        NV_ENC_REGISTER_RESOURCE reg{};
        reg.version = NV_ENC_REGISTER_RESOURCE_VER;
        reg.resourceType = NV_ENC_INPUT_RESOURCE_TYPE_CUDADEVICEPTR;
        reg.width = uint32_t(w);
        reg.height = uint32_t(h);
        reg.pitch = uint32_t(nv12Pitch);
        reg.resourceToRegister = nv12Dev;
        reg.bufferFormat = NV_ENC_BUFFER_FORMAT_NV12;
        reg.bufferUsage = NV_ENC_INPUT_IMAGE;
        st = fn.nvEncRegisterResource(encoder, &reg);
        if (st != NV_ENC_SUCCESS) {
            reason = statusMessage("RegisterResource", st);
            release();
            return false;
        }
        registered = reg.registeredResource;

        NV_ENC_CREATE_BITSTREAM_BUFFER bs{};
        bs.version = NV_ENC_CREATE_BITSTREAM_BUFFER_VER;
        st = fn.nvEncCreateBitstreamBuffer(encoder, &bs);
        if (st != NV_ENC_SUCCESS) {
            reason = statusMessage("CreateBitstreamBuffer", st);
            release();
            return false;
        }
        bitstream = bs.bitstreamBuffer;
        initialized = true;
        return true;
    }

    size_t encodeFrame(uint32_t frameIdx, VideoPipeCallbacks &pipe) {
        require(initialized, "NVENC session not open");
        check(cudaStreamSynchronize(nullptr));

        NV_ENC_MAP_INPUT_RESOURCE map{};
        map.version = NV_ENC_MAP_INPUT_RESOURCE_VER;
        map.registeredResource = registered;
        NVENCSTATUS st = fn.nvEncMapInputResource(encoder, &map);
        require(st == NV_ENC_SUCCESS, statusMessage("MapInputResource", st));

        struct UnmapGuard {
            const NV_ENCODE_API_FUNCTION_LIST &fn;
            void *encoder;
            NV_ENC_INPUT_PTR ptr;
            ~UnmapGuard() {
                if (ptr) fn.nvEncUnmapInputResource(encoder, ptr);
            }
        } unmap{fn, encoder, map.mappedResource};

        NV_ENC_PIC_PARAMS pic{};
        pic.version = NV_ENC_PIC_PARAMS_VER;
        pic.inputWidth = uint32_t(width);
        pic.inputHeight = uint32_t(height);
        pic.inputPitch = uint32_t(nv12Pitch);
        pic.frameIdx = frameIdx;
        pic.inputTimeStamp = frameIdx;
        pic.inputDuration = 1;
        pic.inputBuffer = map.mappedResource;
        pic.outputBitstream = bitstream;
        pic.bufferFmt = map.mappedBufferFmt;
        pic.pictureStruct = NV_ENC_PIC_STRUCT_FRAME;
        if (frameIdx == 0) pic.encodePicFlags = NV_ENC_PIC_FLAG_FORCEIDR | NV_ENC_PIC_FLAG_OUTPUT_SPSPPS;

        st = fn.nvEncEncodePicture(encoder, &pic);
        if (st == NV_ENC_ERR_NEED_MORE_INPUT) return 0;
        require(st == NV_ENC_SUCCESS, statusMessage("EncodePicture", st));

        NV_ENC_LOCK_BITSTREAM lock{};
        lock.version = NV_ENC_LOCK_BITSTREAM_VER;
        lock.outputBitstream = bitstream;
        st = fn.nvEncLockBitstream(encoder, &lock);
        require(st == NV_ENC_SUCCESS, statusMessage("LockBitstream", st));

        size_t written = lock.bitstreamSizeInBytes;
        try {
            if (written > 0) pipe.write(lock.bitstreamBufferPtr, written);
        } catch (...) {
            fn.nvEncUnlockBitstream(encoder, bitstream);
            throw;
        }
        st = fn.nvEncUnlockBitstream(encoder, bitstream);
        require(st == NV_ENC_SUCCESS, statusMessage("UnlockBitstream", st));
        return written;
    }

    void flush() {
        if (!initialized) return;
        NV_ENC_PIC_PARAMS eos{};
        eos.version = NV_ENC_PIC_PARAMS_VER;
        eos.encodePicFlags = NV_ENC_PIC_FLAG_EOS;
        NVENCSTATUS st = fn.nvEncEncodePicture(encoder, &eos);
        require(st == NV_ENC_SUCCESS, statusMessage("EncodePicture(EOS)", st));
    }
};

} // namespace h3::venc

namespace h3 {
EncodeStats lightvaeToVideo(const Source &weights, const std::vector<float> &video,
                            int width, int height, int frames,
                            VideoCodec mode, VideoPipeCallbacks &pipe) {
    using namespace lite;
    using namespace venc;

    EncodeStats stats{};
    CudaNvenc nvenc;
    bool directNvenc = false;
    string nvencFallbackReason;

    auto initStart = Clock::now();
    if (mode == VideoCodec::Auto || mode == VideoCodec::CudaNvenc) {
        if (nvenc.tryOpen(width, height, 24, nvencFallbackReason)) {
            if (pipe.open("h264", width, height, frames)) {
                directNvenc = true;
                stats.backend = "cuda-nvenc";
            } else {
                nvenc.close();
                nvencFallbackReason = "FFmpeg H.264 remux startup failed";
            }
        }
        if (!directNvenc && mode == VideoCodec::CudaNvenc) {
            throw std::runtime_error("CUDA NVENC unavailable: " + nvencFallbackReason);
        }
    }

    Device scratch;
    int *devNonFinite = scratch.get<int>(1);
    check(cudaMemset(devNonFinite, 0, sizeof(int)));

    uint8_t *pipeNv12Dev = nullptr;
    size_t nv12FrameBytes = size_t(width) * size_t(height) * 3 / 2;
    std::vector<uint8_t> hostNv12;

    if (!directNvenc) {
        if (!nvencFallbackReason.empty()) {
            fprintf(metrics, "nvenc_fallback=%s\n", nvencFallbackReason.c_str());
        }
        pipeNv12Dev = scratch.get<uint8_t>(nv12FrameBytes);
        hostNv12.resize(nv12FrameBytes);

        bool opened = false;
        if (mode == VideoCodec::Auto || mode == VideoCodec::PipeNvenc) {
            if (pipe.open("nv12-nvenc", width, height, frames)) {
                stats.backend = "pipe-nvenc";
                opened = true;
            } else if (mode == VideoCodec::PipeNvenc) {
                throw std::runtime_error("FFmpeg h264_nvenc pipe unavailable");
            }
        }
        if (!opened) {
            require(pipe.open("nv12-cpu", width, height, frames), "CPU libx264 pipe encoder failed to start");
            stats.backend = "cpu-libx264";
        }
    }
    stats.encodeSeconds += seconds(initStart);

    const size_t frameElems = size_t(height) * size_t(width) * 3;
    const dim3 block(16, 16);
    const dim3 grid(unsigned((width / 2 + 15) / 16), unsigned((height / 2 + 15) / 16));
    uint32_t frameIdx = 0;

    runDecoder(weights, video, width, height, frames, [&](const Half *merged, int windowFrames) {
        check(cudaStreamSynchronize(nullptr));
        auto encTick = Clock::now();
        for (int f = 0; f < windowFrames; ++f) {
            checkpoint();
            const Half *srcFrame = merged + size_t(f) * frameElems;
            if (directNvenc) {
                fp16RgbToNv12<<<grid, block>>>(srcFrame, nvenc.yPlane(), nvenc.uvPlane(),
                                               width, height, nvenc.pitch(), devNonFinite);
                check(cudaGetLastError());
                stats.videoBytes += nvenc.encodeFrame(frameIdx++, pipe);
            } else {
                uint8_t *yPlane = pipeNv12Dev;
                uint8_t *uvPlane = pipeNv12Dev + size_t(width) * size_t(height);
                fp16RgbToNv12<<<grid, block>>>(srcFrame, yPlane, uvPlane,
                                               width, height, size_t(width), devNonFinite);
                check(cudaGetLastError());
                check(cudaMemcpy(hostNv12.data(), pipeNv12Dev, nv12FrameBytes, cudaMemcpyDeviceToHost));
                pipe.write(hostNv12.data(), nv12FrameBytes);
                stats.videoBytes += nv12FrameBytes;
                ++frameIdx;
            }
        }
        int bad = 0;
        check(cudaMemcpy(&bad, devNonFinite, sizeof(int), cudaMemcpyDeviceToHost));
        require(bad == 0, "non-finite LightVAE pixel");
        stats.encodeSeconds += seconds(encTick);
    });

    require(int(frameIdx) == frames, "short video");
    auto flushTick = Clock::now();
    if (directNvenc) nvenc.flush();
    pipe.finish();
    stats.encodeSeconds += seconds(flushTick);
    return stats;
}
} // namespace h3
