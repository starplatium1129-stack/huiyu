#pragma once
#define NOMINMAX
#include <windows.h>
#include <bcrypt.h>
#include <json.hpp>
#include <algorithm>
#include <chrono>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <functional>
#include <memory>
#include <stdexcept>
#include <string>
#include <unordered_map>
#include <vector>

namespace voxcpm {

namespace fs = std::filesystem;
using Json = nlohmann::json;
using std::string;
using Clock = std::chrono::steady_clock;

inline double secondsSince(Clock::time_point start) {
    return std::chrono::duration<double>(Clock::now() - start).count();
}

inline double msSince(Clock::time_point start) {
    return std::chrono::duration<double, std::milli>(Clock::now() - start).count();
}

inline void require(bool ok, const string &reason) {
    if (!ok) throw std::runtime_error(reason);
}

inline void require(bool ok, const char *reason) {
    if (!ok) throw std::runtime_error(reason);
}

using Handle = std::unique_ptr<void, decltype(&CloseHandle)>;

inline string sha256File(const fs::path &path) {
    HANDLE fd = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr,
                            OPEN_EXISTING, FILE_FLAG_SEQUENTIAL_SCAN, nullptr);
    require(fd != INVALID_HANDLE_VALUE, "Cannot open file for SHA-256: " + path.u8string());
    Handle guard(fd, CloseHandle);

    BCRYPT_HASH_HANDLE hash{};
    require(BCryptCreateHash(BCRYPT_SHA256_ALG_HANDLE, &hash, nullptr, 0, nullptr, 0, 0) >= 0,
            "BCryptCreateHash failed");
    std::unique_ptr<void, decltype(&BCryptDestroyHash)> hguard(hash, BCryptDestroyHash);

    std::vector<UCHAR> buf(8 << 20);
    for (;;) {
        DWORD readBytes = 0;
        require(ReadFile(fd, buf.data(), DWORD(buf.size()), &readBytes, nullptr),
                "ReadFile failed during SHA-256");
        if (readBytes == 0) break;
        require(BCryptHashData(hash, buf.data(), readBytes, 0) >= 0, "BCryptHashData failed");
    }
    UCHAR digest[32];
    require(BCryptFinishHash(hash, digest, sizeof(digest), 0) >= 0, "BCryptFinishHash failed");
    char hex[65];
    for (int i = 0; i < 32; ++i) std::snprintf(hex + 2 * i, 3, "%02x", digest[i]);
    return string(hex, 64);
}

struct MappedFile {
    Handle file{nullptr, CloseHandle};
    Handle mapping{nullptr, CloseHandle};
    std::unique_ptr<const void, decltype(&UnmapViewOfFile)> view{nullptr, UnmapViewOfFile};
    size_t length = 0;

    explicit MappedFile(const fs::path &path) {
        HANDLE fd = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr,
                                OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
        require(fd != INVALID_HANDLE_VALUE, "Cannot open file: " + path.u8string());
        file.reset(fd);
        BY_HANDLE_FILE_INFORMATION info{};
        require(GetFileInformationByHandle(fd, &info) &&
                    !(info.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY)),
                "Expected regular file: " + path.u8string());
        length = (size_t(info.nFileSizeHigh) << 32) | info.nFileSizeLow;
        require(length >= 10, "File too small: " + path.u8string());
        mapping.reset(CreateFileMappingW(fd, nullptr, PAGE_READONLY, 0, 0, nullptr));
        require(bool(mapping), "CreateFileMappingW failed: " + path.u8string());
        view.reset(MapViewOfFile(mapping.get(), FILE_MAP_READ, 0, 0, 0));
        require(bool(view), "MapViewOfFile failed: " + path.u8string());
    }

    const char *data() const { return static_cast<const char *>(view.get()); }
};

struct TensorView {
    const void *data = nullptr;
    size_t bytes = 0;
    string dtype;
    std::vector<int64_t> shape;
};

struct SafetensorsFile {
    MappedFile file;
    Json header;
    size_t dataStart = 0;

    explicit SafetensorsFile(const fs::path &path) : file(path) {
        uint64_t headerLen = 0;
        std::memcpy(&headerLen, file.data(), 8);
        require(headerLen >= 2 && headerLen <= (64ull << 20) && headerLen <= file.length - 8,
                "Invalid safetensors header length");
        dataStart = 8 + size_t(headerLen);
        header = Json::parse(file.data() + 8, file.data() + dataStart);
        require(header.is_object(), "Invalid safetensors header JSON");
    }

    bool has(const string &key) const {
        return header.contains(key) && key != "__metadata__";
    }

    size_t tensorCount() const {
        size_t n = header.size();
        if (header.contains("__metadata__")) --n;
        return n;
    }

    TensorView get(const string &key, const string &expectedDtype = "",
                   const std::vector<int64_t> &expectedShape = {}) const {
        require(header.contains(key), "Missing tensor: " + key);
        const auto &entry = header.at(key);
        string dtype = entry.at("dtype").get<string>();
        if (!expectedDtype.empty()) {
            require(dtype == expectedDtype,
                    "Dtype mismatch for " + key + ": got " + dtype + ", expected " + expectedDtype);
        }
        std::vector<int64_t> shape = entry.at("shape").get<std::vector<int64_t>>();
        if (!expectedShape.empty()) {
            require(shape == expectedShape, "Shape mismatch for " + key);
        }
        size_t elemSize = 0;
        if (dtype == "F32" || dtype == "I32" || dtype == "U32") elemSize = 4;
        else if (dtype == "BF16" || dtype == "F16" || dtype == "I16") elemSize = 2;
        else if (dtype == "F64" || dtype == "I64") elemSize = 8;
        else if (dtype == "I8" || dtype == "U8" || dtype == "BOOL") elemSize = 1;
        else require(false, "Unsupported dtype " + dtype + " for " + key);

        size_t bytes = elemSize;
        for (int64_t d : shape) {
            require(d > 0 && bytes <= (file.length - dataStart) / size_t(d),
                    "Invalid tensor dimensions for " + key);
            bytes *= size_t(d);
        }
        const auto &offsets = entry.at("data_offsets");
        require(offsets.is_array() && offsets.size() == 2, "Invalid data_offsets for " + key);
        size_t begin = offsets[0].get<size_t>();
        size_t end = offsets[1].get<size_t>();
        require(begin <= end && end <= file.length - dataStart && end - begin == bytes,
                "Invalid tensor byte range for " + key);
        return {file.data() + dataStart + begin, bytes, dtype, std::move(shape)};
    }
};

struct LmConfig {
    int hidden_size = 2048;
    int intermediate_size = 6144;
    int max_position_embeddings = 32768;
    int num_attention_heads = 16;
    int num_hidden_layers = 28;
    int num_key_value_heads = 2;
    int kv_channels = 128;
    float rms_norm_eps = 1e-5f;
    float rope_theta = 10000.0f;
    int vocab_size = 73448;
    bool use_mup = false;
    float scale_emb = 12.0f;
    float scale_depth = 1.4f;
    int original_max_position_embeddings = 32768;
    std::vector<float> short_factor;
    std::vector<float> long_factor;
};

struct SubTransformerConfig {
    int hidden_dim = 1024;
    int ffn_dim = 4096;
    int num_heads = 16;
    int num_layers = 12;
    int kv_channels = 128;
    bool mean_mode = false;
};

struct AudioVaeConfig {
    int encoder_dim = 128;
    std::vector<int> encoder_rates = {2, 5, 8, 8};
    int latent_dim = 64;
    int decoder_dim = 2048;
    std::vector<int> decoder_rates = {8, 6, 5, 2, 2, 2};
    std::vector<int> sr_bin_boundaries = {20000, 30000, 40000};
    int sample_rate = 16000;
    int out_sample_rate = 48000;
    int chunk_size = 640;
    int decode_chunk_size = 1920;
};

struct ModelConfig {
    LmConfig lm;
    int patch_size = 4;
    int feat_dim = 64;
    int residual_lm_num_layers = 8;
    bool residual_lm_no_rope = true;
    int fsq_latent_dim = 512;
    int fsq_scale = 9;
    SubTransformerConfig encoder;
    SubTransformerConfig dit;
    AudioVaeConfig vae;
    int max_length = 4096;

    static ModelConfig load(const fs::path &configPath) {
        std::ifstream f(configPath, std::ios::binary);
        require(f.is_open(), "Cannot open config.json: " + configPath.u8string());
        Json j = Json::parse(f);
        ModelConfig c;
        const auto &lm = j.at("lm_config");
        c.lm.hidden_size = lm.at("hidden_size").get<int>();
        c.lm.intermediate_size = lm.at("intermediate_size").get<int>();
        c.lm.max_position_embeddings = lm.at("max_position_embeddings").get<int>();
        c.lm.num_attention_heads = lm.at("num_attention_heads").get<int>();
        c.lm.num_hidden_layers = lm.at("num_hidden_layers").get<int>();
        c.lm.num_key_value_heads = lm.at("num_key_value_heads").get<int>();
        c.lm.kv_channels = lm.value("kv_channels", c.lm.hidden_size / c.lm.num_attention_heads);
        c.lm.rms_norm_eps = lm.value("rms_norm_eps", 1e-5f);
        c.lm.rope_theta = lm.value("rope_theta", 10000.0f);
        c.lm.vocab_size = lm.at("vocab_size").get<int>();
        c.lm.use_mup = lm.value("use_mup", false);
        c.lm.scale_emb = lm.value("scale_emb", 12.0f);
        c.lm.scale_depth = lm.value("scale_depth", 1.4f);
        if (lm.contains("rope_scaling") && lm["rope_scaling"].is_object()) {
            const auto &rs = lm["rope_scaling"];
            c.lm.original_max_position_embeddings = rs.value("original_max_position_embeddings", 32768);
            c.lm.short_factor = rs.at("short_factor").get<std::vector<float>>();
            c.lm.long_factor = rs.at("long_factor").get<std::vector<float>>();
        }
        c.patch_size = j.value("patch_size", 4);
        c.feat_dim = j.value("feat_dim", 64);
        c.residual_lm_num_layers = j.value("residual_lm_num_layers", 8);
        c.residual_lm_no_rope = j.value("residual_lm_no_rope", true);
        c.fsq_latent_dim = j.value("scalar_quantization_latent_dim", 512);
        c.fsq_scale = j.value("scalar_quantization_scale", 9);

        const auto &enc = j.at("encoder_config");
        c.encoder.hidden_dim = enc.at("hidden_dim").get<int>();
        c.encoder.ffn_dim = enc.at("ffn_dim").get<int>();
        c.encoder.num_heads = enc.at("num_heads").get<int>();
        c.encoder.num_layers = enc.at("num_layers").get<int>();
        c.encoder.kv_channels = enc.value("kv_channels", c.encoder.hidden_dim / c.encoder.num_heads);

        const auto &dit = j.at("dit_config");
        c.dit.hidden_dim = dit.at("hidden_dim").get<int>();
        c.dit.ffn_dim = dit.at("ffn_dim").get<int>();
        c.dit.num_heads = dit.at("num_heads").get<int>();
        c.dit.num_layers = dit.at("num_layers").get<int>();
        c.dit.kv_channels = dit.value("kv_channels", c.dit.hidden_dim / c.dit.num_heads);
        c.dit.mean_mode = dit.value("mean_mode", dit.value("dit_mean_mode", false));

        if (j.contains("audio_vae_config") && j["audio_vae_config"].is_object()) {
            const auto &v = j["audio_vae_config"];
            c.vae.encoder_dim = v.value("encoder_dim", 128);
            c.vae.encoder_rates = v.value("encoder_rates", std::vector<int>{2, 5, 8, 8});
            c.vae.latent_dim = v.value("latent_dim", 64);
            c.vae.decoder_dim = v.value("decoder_dim", 2048);
            c.vae.decoder_rates = v.value("decoder_rates", std::vector<int>{8, 6, 5, 2, 2, 2});
            c.vae.sr_bin_boundaries = v.value("sr_bin_boundaries", std::vector<int>{20000, 30000, 40000});
            c.vae.sample_rate = v.value("sample_rate", 16000);
            c.vae.out_sample_rate = v.value("out_sample_rate", 48000);
        }
        c.vae.chunk_size = 1;
        for (int r : c.vae.encoder_rates) c.vae.chunk_size *= r;
        c.vae.decode_chunk_size = 1;
        for (int r : c.vae.decoder_rates) c.vae.decode_chunk_size *= r;
        c.max_length = std::min(j.value("max_length", 8192), 4096);
        return c;
    }
};

struct SynthesisRequest {
    string voice;
    string text;
    string ref_audio_path;
    string prompt_text;
    string lora_weights_path;
    float speed_factor = 1.0f;
    float cfg_value = 2.0f;
    int inference_timesteps = 10;
    int min_len = 2;
    int max_len = 2000;
    uint64_t seed = 1234;
    bool streaming = true;
};

struct SynthesisStats {
    double prefill_ms = 0.0;
    double first_chunk_ms = 0.0;
    double total_ms = 0.0;
    int patches = 0;
    size_t total_pcm_bytes = 0;
    bool cuda_graph_used = false;
    string quant_mode;
};

using PcmChunkCallback = std::function<bool(const int16_t *samples, size_t count)>;
using CancelCheck = std::function<bool()>;

class VoxCPM2Engine {
public:
    explicit VoxCPM2Engine(const fs::path &modelDir, bool enableCudaGraph = true,
                           const string &quantPreference = "auto");
    ~VoxCPM2Engine();

    void ensureLoaded();
    void loadLora(const fs::path &loraPath);
    void preparePrompt(const string &loraPath, const string &refAudioPath, const string &promptText);
    SynthesisStats synthesize(const SynthesisRequest &req, const PcmChunkCallback &onChunk,
                              const CancelCheck &isCancelled = nullptr);
    void reclaim();

    bool isLoaded() const;
    bool cudaGraphEnabled() const;
    const string &activeLora() const;
    const string &activeQuantMode() const;
    size_t vramAllocatedBytes() const;
    std::vector<int> tokenize(const string &text) const;

    // Diagnostics / verification helpers
    void testAudioVaeEncode(const fs::path &wavPath, const string &paddingMode,
                            std::vector<float> &outFeat, int &outPatches);
    void testAudioVaeDecode(const std::vector<float> &latentBdt, int totalFrames, bool streaming,
                            std::vector<float> &outAudio);

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

} // namespace voxcpm
