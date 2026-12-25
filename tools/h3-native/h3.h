#pragma once
#include <chrono>
#include <cstdint>
#include <cstdio>
#include <memory>
#include <filesystem>
#include <stdexcept>
#include <string>
#include <vector>

namespace h3 {
namespace fs = std::filesystem;
using std::string;
using Clock = std::chrono::steady_clock;
inline double seconds(Clock::time_point start) {
    return std::chrono::duration<double>(Clock::now() - start).count();
}
inline void require(bool ok, const string &reason) {
    if (!ok) throw std::runtime_error(reason);
}
inline void require(bool ok, const char *reason) {
    if (!ok) throw std::runtime_error(reason);
}

inline FILE *metrics = stdout;
void checkpoint();
void stage(const char *name, int step = 0);

struct Reader {
    virtual void read(void *dst, size_t offset, size_t bytes) const = 0;
    virtual ~Reader() = default;
};
struct Blob {
    const void *data;
    size_t bytes;
    const Reader *reader = nullptr;
    size_t offset = 0;
};
struct Source {
    virtual Blob tensor(const string &key, const string &dtype, std::vector<int> shape) const = 0;
    virtual bool hasDtype(const string &key, const string &dtype) const {
        (void)key; (void)dtype; return false;
    }
    virtual ~Source() = default;
};

// Packed, single-document Ref2VA input. Rows within each modality stay in
// checkpoint order. The index arrays describe a permutation of the document.
struct Input {
    int videoRows, audioRows, textRows, referenceRows;
    std::vector<float> video, audio, positions;
    std::vector<uint16_t> text;
    std::vector<int> videoIds, audioIds, textIds, tags;
};
struct Reference {
    int w, h, start;
    std::vector<uint8_t> rgb;
};
struct Request {
    std::vector<Reference> refs;
    std::vector<int> ids, tags;
    std::vector<int> keyframeSlots; // 0 = first frame, 1 = last frame (FL2VA only)
    int w,h,frames;
    uint64_t seed;
    bool fl2va = false;
    bool useSlaLora = false;
    bool useSolAttn = false;
    float solTau = 0.0f;
    string attentionMode = "sdpa";
};
struct Options;
void conditionText(const Source &src, const Request &job, Input &x, const Options &opt);
using ReferenceCache = std::vector<std::vector<float>>;
void encodeReferences(const Source &src, const Request &job, Input &x, ReferenceCache &clean);
struct Resident;
void prefetch(const std::vector<Blob> &ranges);
struct Options {
    std::shared_ptr<Resident> *cache = nullptr;
    int budgetMiB = 8192;
    int repeat = 1;
    bool trace = false;
    size_t viewBudget = 0;
    bool useSolAttn = false;
    float solTau = 0.0f;
    int sinkTokens = 0;
    fs::path output;
};
void infer(const Source &base, const Source &turbo, Input &input, const Options &options);
void trace(const Options &options, const string &name, const void *host, size_t bytes);
struct Sink {
    virtual void append(const void *bytes, size_t size) = 0;
    virtual ~Sink() = default;
};
enum class VideoCodec {
    Auto,
    CudaNvenc,
    PipeNvenc,
    Cpu,
};
struct EncodeStats {
    string backend;
    double encodeSeconds = 0;
    size_t videoBytes = 0;
};
struct VideoPipeCallbacks {
    virtual bool open(const char *mode, int width, int height, int frames) = 0;
    virtual void write(const void *bytes, size_t size) = 0;
    virtual void finish() = 0;
    virtual ~VideoPipeCallbacks() = default;
};
void lightvae(const Source &weights, const std::vector<float> &video, int width, int height,
              int frames, Sink &pixels);
EncodeStats lightvaeToVideo(const Source &weights, const std::vector<float> &video,
                            int width, int height, int frames,
                            VideoCodec mode, VideoPipeCallbacks &pipe);
void audioVae(const Source &weights, const std::vector<float> &audio, Sink &pcm);
}
