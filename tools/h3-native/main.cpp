#define NOMINMAX
#include "h3.h"
#include <windows.h>
#include <bcrypt.h>
#include <psapi.h>
#include <json.hpp>
#include <algorithm>
#include <atomic>
#include <cmath>
#include <condition_variable>
#include <cstring>
#include <exception>
#include <fstream>
#include <memory>
#include <mutex>
#include <numeric>
#include <thread>
#include <unordered_map>

namespace h3 {
using Json = nlohmann::json;
using Handle = std::unique_ptr<void, decltype(&CloseHandle)>;

struct TrustedStamp {
    uint64_t bytes = 0;
    int64_t mtimeNs = 0;
    int64_t changed100ns = 0;
    uint64_t volume = 0;
    uint64_t indexLo = 0;
    uint64_t indexHi = 0;
    uint32_t links = 0;
};
using TrustedMap = std::unordered_map<string, TrustedStamp>;

struct Mapping final : Reader {
    Handle file{nullptr, CloseHandle}, section{nullptr, CloseHandle};
    std::unique_ptr<const void, decltype(&UnmapViewOfFile)> address{nullptr, UnmapViewOfFile};
    size_t length;

    Mapping(const fs::path &path, size_t exact) {
        HANDLE fd = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr,
                                OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
        require(fd != INVALID_HANDLE_VALUE, "cannot open locked local tensor file");
        file.reset(fd);
        BY_HANDLE_FILE_INFORMATION info{};
        require(GetFileInformationByHandle(fd, &info) &&
                !(info.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY)),
                "expected a regular file");
        length = (size_t(info.nFileSizeHigh) << 32) | info.nFileSizeLow;
        require(length >= 10 && (exact ? length == exact : length <= (256ull << 20)), "file size mismatch");
        section.reset(CreateFileMappingW(fd, nullptr, PAGE_READONLY, 0, 0, nullptr));
        require(bool(section), "file mapping failed");
        map();
    }

    void map() {
        address.reset(MapViewOfFile(section.get(), FILE_MAP_READ, 0, 0, 0));
        require(bool(address), "read-only view failed");
    }

    const char *data() const { return static_cast<const char *>(address.get()); }

    // Synchronous handle with an explicit position. Read directly into the
    // DMA page, leaving the Windows file cache reclaimable under pressure.
    void read(void *dst, size_t offset, size_t bytes) const override {
        require(offset <= length && bytes <= length-offset && bytes <= MAXDWORD, "read range");
        OVERLAPPED at{};
        at.Offset = DWORD(offset);
        at.OffsetHigh = DWORD(offset >> 32);
        DWORD done = 0;
        require(ReadFile(file.get(),dst,DWORD(bytes),&done,&at) && done == bytes, "short weight read");
    }

    // Verify that the already-opened deny-write handle matches a gateway-verified
    // fast-trust NTFS receipt (volume, 128-bit FileId, link count, size, write & change times).
    bool matchesTrusted(const TrustedStamp &stamp) const {
        if (stamp.links != 1 || stamp.bytes != length) return false;
        BY_HANDLE_FILE_INFORMATION info{};
        if (!GetFileInformationByHandle(file.get(), &info)) return false;
        if (info.nNumberOfLinks != 1) return false;
        uint64_t writeTicks = (uint64_t(info.ftLastWriteTime.dwHighDateTime) << 32) | info.ftLastWriteTime.dwLowDateTime;
        constexpr int64_t EPOCH_DIFF = 116444736000000000LL;
        int64_t mtimeNs = (int64_t(writeTicks) - EPOCH_DIFF) * 100LL;
        if (mtimeNs != stamp.mtimeNs) return false;
        FILE_BASIC_INFO basic{};
        if (!GetFileInformationByHandleEx(file.get(), FileBasicInfo, &basic, sizeof(basic))) return false;
        if (basic.ChangeTime.QuadPart != stamp.changed100ns) return false;
        FILE_ID_INFO idInfo{};
        if (!GetFileInformationByHandleEx(file.get(), FileIdInfo, &idInfo, sizeof(idInfo))) return false;
        uint64_t idxLo = 0, idxHi = 0;
        std::memcpy(&idxLo, idInfo.FileId.Identifier, 8);
        std::memcpy(&idxHi, idInfo.FileId.Identifier + 8, 8);
        return uint64_t(idInfo.VolumeSerialNumber) == stamp.volume
            && idxLo == stamp.indexLo
            && idxHi == stamp.indexHi;
    }

    void checkHash(const string &expected) const {
        BCRYPT_HASH_HANDLE hash{};
        require(BCryptCreateHash(BCRYPT_SHA256_ALG_HANDLE, &hash, nullptr, 0, nullptr, 0, 0) >= 0,
                "SHA-256 initialization failed");
        std::unique_ptr<void, decltype(&BCryptDestroyHash)> guard(hash, BCryptDestroyHash);
        constexpr size_t chunk = 16 << 20;
        std::vector<UCHAR> buffers[2] = {std::vector<UCHAR>(chunk), std::vector<UCHAR>(chunk)};
        size_t readyBytes[2] = {0, 0};
        bool ready[2] = {false, false};
        bool eof = false;
        std::atomic<bool> stop{false};
        std::exception_ptr ioError;
        std::mutex mu;
        std::condition_variable cv;
        std::thread reader([&] {
            try {
                int slot = 0;
                for (size_t offset = 0; offset < length && !stop.load(std::memory_order_relaxed); offset += chunk) {
                    {
                        std::unique_lock<std::mutex> lock(mu);
                        cv.wait(lock, [&] { return !ready[slot] || stop.load(std::memory_order_relaxed); });
                        if (stop.load(std::memory_order_relaxed)) break;
                    }
                    size_t count = std::min(chunk, length - offset);
                    read(buffers[slot].data(), offset, count);
                    {
                        std::lock_guard<std::mutex> lock(mu);
                        readyBytes[slot] = count;
                        ready[slot] = true;
                    }
                    cv.notify_one();
                    slot ^= 1;
                }
            } catch (...) {
                std::lock_guard<std::mutex> lock(mu);
                ioError = std::current_exception();
            }
            {
                std::lock_guard<std::mutex> lock(mu);
                eof = true;
            }
            cv.notify_one();
        });
        struct Join {
            std::thread &t;
            std::atomic<bool> &stop;
            std::mutex &mu;
            std::condition_variable &cv;
            ~Join() {
                stop.store(true, std::memory_order_relaxed);
                { std::lock_guard<std::mutex> lock(mu); }
                cv.notify_all();
                if (t.joinable()) t.join();
            }
        } join{reader, stop, mu, cv};
        int slot = 0;
        for (;;) {
            size_t count = 0;
            {
                std::unique_lock<std::mutex> lock(mu);
                cv.wait(lock, [&] { return ready[slot] || eof; });
                if (!ready[slot]) {
                    if (ioError) std::rethrow_exception(ioError);
                    break;
                }
                count = readyBytes[slot];
            }
            checkpoint();
            require(BCryptHashData(hash, buffers[slot].data(), ULONG(count), 0) >= 0,
                    "SHA-256 read failed");
            {
                std::lock_guard<std::mutex> lock(mu);
                ready[slot] = false;
            }
            cv.notify_one();
            slot ^= 1;
        }
        if (ioError) std::rethrow_exception(ioError);
        UCHAR bytes[32];
        require(BCryptFinishHash(hash, bytes, sizeof bytes, 0) >= 0, "SHA-256 failed");
        char hex[65];
        for (int i = 0; i < 32; ++i) std::snprintf(hex + 2*i, 3, "%02x", bytes[i]);
        require(expected == hex, "wrong Ref2VA model or Turbo revision (SHA-256 mismatch)");
    }
};

// A best-effort hint. The actual copy reads from the same locked view,
// including on machines which reject the hint or reclaim a page.
void prefetch(const std::vector<Blob> &ranges) {
    std::vector<WIN32_MEMORY_RANGE_ENTRY> pages;
    for (auto &b : ranges) {
        if (b.bytes >= (1<<20)) pages.push_back({const_cast<void *>(b.data),b.bytes});
    }
    if (!pages.empty()) PrefetchVirtualMemory(GetCurrentProcess(),pages.size(),pages.data(),0);
}

struct Revision {
    const char *path;
    size_t bytes;
    const char *sha256;
};
constexpr Revision videoDecoder{"accelerators/lightvae-lite-h3-decoder-fp16.safetensors",
    1624394096ull,"effb1286095dbbd8b9c62300d99ace8d113ad43a53c35fc290d73d219d3e0bde"};
constexpr Revision audioDecoder{"audio_vae/comfy.safetensors",
    605254808ull,"8e505d95dd1561d47abd43d4238fd40d9bb1ae9e147ed0a4cba778d76ae4db48"};
constexpr Revision imageEncoder{"vae/comfy.safetensors",
    2811065184ull,"52a2c8c73583c86e4f41cdcce3a6ad0ea562987bc0bf3d60a0cef5f5c8e60c0e"};
constexpr Revision fl2vaImageEncoder{"vae/comfy.safetensors",
    5207808496ull,"7c1f131492e7eddacaac9069a61b81bdd39de5cc96561e677c5eab1cdce5e522"};
constexpr Revision textEncoder{"text_encoder/comfy.safetensors",
    15687142551ull,"35a88d51044231fe332301d7a62aa81e3f2cba62febeb446e2c1e3e0ef76f2c6"};
constexpr Revision transformer{"transformer_ref/comfy.safetensors",
    20970379616ull,"9255f52b6677845ad238f20dfaafa94727053694127ab7f255c048f0f9365779"};
constexpr Revision turbo{"accelerators/minimax_h3_ref2v_turbo_4step_v0.1_comfyui_bf16.safetensors",
    1956193000ull,"5b9ab5ade15d0775676d01a907268a69a1468dc6033b3b0d3ded5502f3ebb84c"};
constexpr Revision fl2vaTransformer{"transformer/comfy.safetensors",
    20970379616ull,"e889202c41dafb67b10d67b97f0d8541508036a6090af23425a5c2615d03c47a"};
constexpr Revision fl2vaTurbo4{"loras/turbo-4.safetensors",
    1956192992ull,"c396a9a06f58399e9df9754b18299818d84a2ddd371724ba48fe4a41221437dc"};
constexpr Revision fl2vaSla4{"accelerators/minimax_h3_fl2v_turbo_4step_v0.1_768p_sla_comfyui_bf16.safetensors",
    1956192992ull,"5cae6df40a06ea825f85fc8876c9ea1c9692c833a9af07bb8b3bac9ce2a71bac"};

struct Tensors final : Source {
    Mapping file;
    Json index;
    size_t start;

    Tensors(const fs::path &root, Revision model, const TrustedMap *trusted = nullptr)
        : Tensors(root/model.path, model.bytes, model.sha256, trusted) {}
    Tensors(const fs::path &path, size_t exact = 0, const string &digest = "", const TrustedMap *trusted = nullptr)
        : file(path, exact) {
        if (exact) {
            bool fastHit = false;
            if (trusted && !digest.empty()) {
                auto it = trusted->find(digest);
                if (it != trusted->end() && file.matchesTrusted(it->second)) {
                    fastHit = true;
                }
            }
            if (!fastHit) file.checkHash(digest);
        }
        uint64_t length;
        std::memcpy(&length, file.data(), 8);
        require(length >= 2 && length <= (2 << 20) && length <= file.length - 8, "invalid safetensors header");
        start = 8 + length;
        index = Json::parse(file.data() + 8, file.data() + start);
        require(index.is_object(), "invalid tensor index");
    }

    bool hasDtype(const string &key, const string &dtype) const override {
        auto it = index.find(key);
        return it != index.end() && it->at("dtype") == dtype;
    }

    Blob tensor(const string &key, const string &dtype, std::vector<int> shape) const override {
        const auto &entry = index.at(key);
        require(entry.at("dtype") == dtype && entry.at("shape") == Json(shape), "tensor mismatch: " + key);
        size_t size = dtype == "I8" || dtype == "U8" || dtype == "F8_E4M3" ? 1 :
                      (dtype == "F32" || dtype == "I32" ? 4 : 2);
        for (int dim : shape) {
            require(dim > 0 && size <= file.length / dim, "bad tensor dimensions");
            size *= dim;
        }
        const auto &span = entry.at("data_offsets");
        require(span.is_array() && span.size() == 2 && span[0].is_number_unsigned() &&
                span[1].is_number_unsigned(), "invalid offsets");
        size_t begin = span[0].get<size_t>(), end = span[1].get<size_t>();
        require(begin <= end && end <= file.length - start && end - begin == size, "bad tensor range: " + key);
        return {file.data() + start + begin, size, &file, start+begin};
    }

    template<typename T>
    std::vector<T> read(const string &key, const string &dtype, std::vector<int> shape) const {
        Blob data = tensor(key, dtype, shape);
        std::vector<T> out(data.bytes / sizeof(T));
        std::memcpy(out.data(), data.data, data.bytes);
        return out;
    }
};

Input load(const Tensors &pack) {
    Input x{};
    auto rows = [&](const char *key) {
        const auto &n = pack.index.at(key).at("shape").at(0);
        require(n.is_number_unsigned() && n >= 1 && n <= 65536, "input row limit");
        return n.get<int>();
    };
    int v = x.videoRows = rows("video"), a = x.audioRows = rows("audio"), t = x.textRows = rows("text");
    int n = a + v + t;
    require(n <= 65536 && t <= 8192, "sequence too large for this engine");
    auto prefix = pack.read<int>("prefix", "I32", {2});
    x.referenceRows = prefix[0];
    require(prefix[0] >= 0 && prefix[0] < v && prefix[1] == 0, "expected valid video conditioning");
    x.video = pack.read<float>("video", "F32", {v,96});
    x.audio = pack.read<float>("audio", "F32", {a,32});
    x.text = pack.read<uint16_t>("text", "BF16", {t,5120});
    x.positions = pack.read<float>("position_ids", "F32", {n,3});
    x.tags = pack.read<int>("token_tags", "I32", {n});
    x.videoIds = pack.read<int>("video_indices", "I32", {v});
    x.audioIds = pack.read<int>("audio_indices", "I32", {a});
    x.textIds = pack.read<int>("text_indices", "I32", {t});
    std::vector<bool> taken(n);
    for (const auto *list : {&x.videoIds, &x.audioIds, &x.textIds}) {
        for (int i : *list) {
            require(i >= 0 && i < n && !taken[i] && x.tags[i] >= 0 && x.tags[i] < 3, "invalid packed row");
            taken[i] = true;
        }
    }
    for (const auto *list : {&x.video, &x.audio, &x.positions})
        for (float f : *list) require(std::isfinite(f), "non-finite input");
    for (auto b : x.text) require((b & 0x7f80) != 0x7f80, "non-finite text");
    return x;
}

struct Output final : Sink {
    Handle file{nullptr, CloseHandle};
    explicit Output(const fs::path &path) {
        auto fd = CreateFileW(path.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, nullptr);
        require(fd != INVALID_HANDLE_VALUE, "output exists or cannot be created");
        file.reset(fd);
    }
    void append(const void *p, size_t bytes) override {
        DWORD done = 0;
        require(bytes <= MAXDWORD && WriteFile(file.get(), p, DWORD(bytes), &done, nullptr) &&
                done == bytes, "output write failed");
    }
};
void writeNew(const fs::path &path, const std::vector<Blob> &pieces) {
    Output file(path);
    for (auto &piece : pieces) file.append(piece.data,piece.bytes);
}
void decode(wchar_t **argv) {
    auto start = Clock::now();
    int w = std::stoi(argv[5]), h = std::stoi(argv[6]), frames = std::stoi(argv[7]);
    require(w >= 320 && w <= 1344 && h >= 320 && h <= 1344 && !(w%32 || h%32)
            && (frames == 73 || frames == 124 || frames == 243), "invalid video dimensions");
    Tensors input(argv[3]);
    int rows = input.index.at("video").at("shape").at(0).get<int>();
    int targets = ((frames-5)/17*5+2)*(w/32)*(h/32);
    require(rows >= targets && rows <= 65536, "expected video latents");
    auto video = input.read<float>("video","F32",{rows,96});
    if (rows > targets) video.erase(video.begin(),video.end()-targets*96);
    for (float f : video) require(std::isfinite(f), "non-finite video");
    Tensors model(argv[2],videoDecoder);
    Output output(argv[4]);
    lightvae(model,video,w,h,frames,output);
    printf("lightvae_s=%.4f\n",seconds(start));
}
void soundtrack(wchar_t **argv) {
    auto start = Clock::now();
    Tensors input(argv[3]);
    int rows = input.index.at("audio").at("shape").at(0).get<int>();
    require(rows >= 2 && !(rows%2) && rows <= 1024, "invalid stereo latent count");
    auto audio = input.read<float>("audio","F32",{rows,32});
    for (float f : audio) require(std::isfinite(f), "non-finite audio");
    Tensors model(argv[2],audioDecoder);
    Output output(argv[4]);
    audioVae(model,audio,output);
    printf("audio_s=%.4f\n",seconds(start));
}
void trace(const Options &options, const string &name, const void *host, size_t bytes) {
    auto path = options.output;
    path += "." + name;
    writeNew(path, {{host, bytes}});
}
void save(const fs::path &path, const Input &x) {
    for (const auto *list : {&x.video, &x.audio})
        for (float f : *list) require(std::isfinite(f), "non-finite prediction");
    size_t v = x.video.size()*4, a = x.audio.size()*4;
    Json header;
    header["video"] = {{"dtype","F32"},{"shape",{x.videoRows,96}},{"data_offsets",{0,v}}};
    header["audio"] = {{"dtype","F32"},{"shape",{x.audioRows,32}},{"data_offsets",{v,v+a}}};
    string bytes = header.dump();
    bytes.resize((bytes.size()+7)/8*8, ' ');
    uint64_t len = bytes.size();
    writeNew(path, {{&len,8},{bytes.data(),len},{x.video.data(),v},{x.audio.data(),a}});
}
} // namespace h3

#include "preprocess.hpp"
#include "muxer.hpp"
#include "render.hpp"
#include "worker.hpp"

namespace h3 {
void encodeCapture(int argc, wchar_t **argv) {
    auto start = Clock::now();
    int w = std::stoi(argv[5]), h = std::stoi(argv[6]), frames = std::stoi(argv[7]);
    require(w >= 320 && w <= 1344 && h >= 320 && h <= 1344 && !(w%32 || h%32)
            && (frames == 73 || frames == 124 || frames == 243), "invalid video dimensions");
    fs::path root = argv[2], outDir = argv[4], ffmpeg = argv[8];
    require(fs::is_directory(outDir) && fs::is_empty(outDir), "supply an empty output directory");
    VideoCodec codec = argc >= 10 ? parseVideoCodec(utf8(argv[9])) : VideoCodec::Auto;
    Tensors input(argv[3]);
    int vRows = input.index.at("video").at("shape").at(0).get<int>();
    int targets = ((frames-5)/17*5+2)*(w/32)*(h/32);
    require(vRows >= targets && vRows <= 65536, "expected video latents");
    auto video = input.read<float>("video","F32",{vRows,96});
    if (vRows > targets) video.erase(video.begin(),video.end()-targets*96);
    for (float f : video) require(std::isfinite(f), "non-finite video");
    int aRows = input.index.at("audio").at("shape").at(0).get<int>();
    require(aRows >= 2 && !(aRows%2) && aRows <= 1024, "invalid stereo latent count");
    auto audio = input.read<float>("audio","F32",{aRows,32});
    for (float f : audio) require(std::isfinite(f), "non-finite audio");

    auto tick = Clock::now();
    Tensors soundModel(root, audioDecoder);
    Tensors vaeModel(root, videoDecoder);
    double loadSec = seconds(tick);

    tick = Clock::now();
    Stereo stereo(frames);
    audioVae(soundModel, audio, stereo);
    soundModel.file.address.reset();
    require(stereo.channel == 2, "audio channel missing");
    double audioSec = seconds(tick);

    tick = Clock::now();
    Mp4Pipe pipe(ffmpeg, outDir, stereo.pcm.data(), stereo.pcm.size()*2);
    auto enc = lightvaeToVideo(vaeModel, video, w, h, frames, codec, pipe);
    vaeModel.file.address.reset();
    double videoSec = seconds(tick);

    PROCESS_MEMORY_COUNTERS_EX mem{};
    GetProcessMemoryInfo(GetCurrentProcess(), reinterpret_cast<PROCESS_MEMORY_COUNTERS *>(&mem), sizeof mem);
    printf("load_s=%.4f audio_decode_s=%.4f video_decode_s=%.4f video_encode_s=%.4f video_encoder=%s "
           "video_pipe_bytes=%zu audio_pipe_bytes=%zu total_s=%.4f peak_working_set_mib=%zu peak_commit_mib=%zu\n",
           loadSec, audioSec, videoSec, enc.encodeSeconds, enc.backend.c_str(),
           enc.videoBytes, pipe.audioBytesWritten(), seconds(start),
           mem.PeakWorkingSetSize >> 20, mem.PeakPagefileUsage >> 20);
}
} // namespace h3

int wmain(int argc, wchar_t **argv) try {
    using namespace h3;
    std::setvbuf(stdout, nullptr, _IONBF, 0);
    if (argc == 4 && std::wstring(argv[3]) == L"--serve") {
        return serve(argv[1],std::stoi(argv[2]));
    }
    if ((argc == 7 || argc == 8 || argc == 9) && std::wstring(argv[1]) == L"--render-mp4") {
        bool cap = false;
        if (argc >= 8) {
            std::wstring mode = argv[7];
            require(mode == L"raw" || mode == L"capture","expected raw or capture");
            cap = mode == L"capture";
        }
        EncodeTarget target{argv[6], argc >= 9 ? parseVideoCodec(utf8(argv[8])) : envVideoCodec()};
        Session(argv[2],std::stoi(argv[5]),cap).render(readJob(argv[3]),argv[4],&target);
        return 0;
    }
    if ((argc == 9 || argc == 10) && std::wstring(argv[1]) == L"--encode") {
        encodeCapture(argc, argv);
        return 0;
    }
    if ((argc == 6 || argc == 7) && std::wstring(argv[1]) == L"--render") {
        require(argc == 6 || std::wstring(argv[6]) == L"capture","unexpected render option");
        Session(argv[2],std::stoi(argv[5]),argc == 7).render(readJob(argv[3]),argv[4]);
        return 0;
    }
    if (argc >= 7 && std::wstring(argv[1]) == L"--batch") {
        require(argc%2 == 1 && argc <= 37,"expected up to 16 job and directory pairs");
        std::wstring mode = argv[4];
        require(mode == L"raw" || mode == L"capture","expected raw or capture");
        Session session(argv[2],std::stoi(argv[3]),mode == L"capture",true);
        for (int i = 5; i < argc; i+=2) session.render(readJob(argv[i]),argv[i+1]);
        return 0;
    }
    if (argc == 5 && std::wstring(argv[1]) == L"--reference") {
        auto start = Clock::now();
        fs::path root = argv[2];
        Request job = request(root,readJob(argv[3]));
        Input input{};
        input.textRows = int(job.ids.size());
        Tensors model(root,job.fl2va ? fl2vaImageEncoder : imageEncoder);
        ReferenceCache samples;
        encodeReferences(model,job,input,samples);
        save(argv[4],input);
        printf("reference_s=%.4f\n",seconds(start));
        return 0;
    }
    if (argc == 5 && std::wstring(argv[1]) == L"--condition") {
        auto start = Clock::now();
        fs::path root = argv[2];
        Request job = request(root,readJob(argv[3]));
        Input input{};
        Options opt;
        opt.output = argv[4];
        opt.trace = true;
        if (!job.refs.empty()) trace(opt,"rgb",job.refs[0].rgb.data(),job.refs[0].rgb.size());
        trace(opt,"ids",job.ids.data(),job.ids.size()*4);
        Tensors model(root,textEncoder);
        conditionText(model,job,input,opt);
        writeNew(argv[4],{{input.text.data(),input.text.size()*2}});
        printf("conditioning_s=%.4f\n",seconds(start));
        return 0;
    }
    if (argc == 5 && std::wstring(argv[1]) == L"--audio") {
        soundtrack(argv);
        return 0;
    }
    if (argc == 8 && std::wstring(argv[1]) == L"--lightvae") {
        decode(argv);
        return 0;
    }
    require(argc >= 4 && argc <= 7, "huiyu-h3 MODEL INPUT OUTPUT [MiB] [repetitions] [trace|stream]");
    auto start = Clock::now();
    fs::path root = argv[1];
    Options options;
    options.output = argv[3];
    if (argc >= 5) options.budgetMiB = std::stoi(argv[4]);
    if (argc >= 6) options.repeat = std::stoi(argv[5]);
    if (argc >= 7) options.trace = std::wstring(argv[6]) == L"trace";
    require(options.budgetMiB >= 2048 && options.budgetMiB <= 32768 &&
            options.repeat >= 1 && options.repeat <= 10, "invalid memory budget or repeats");
    require(!fs::exists(options.output), "refusing to replace existing output");
    bool deferred = argc == 7 && std::wstring(argv[6]) == L"wait";
    Input input{};
    if (!deferred) input = load(Tensors(argv[2]));
    Tensors model(root,transformer);
    Tensors lora(root,turbo);
    printf("verified_s=%.4f\n", seconds(start));
    if (deferred) {
        require(std::getchar() == '1', "job cancelled before conditioning");
        input = load(Tensors(argv[2]));
    }
    infer(model, lora, input, options);
    save(options.output, input);
    PROCESS_MEMORY_COUNTERS_EX mem{};
    GetProcessMemoryInfo(GetCurrentProcess(), reinterpret_cast<PROCESS_MEMORY_COUNTERS *>(&mem), sizeof mem);
    printf("total_s=%.4f peak_working_set_mib=%zu peak_commit_mib=%zu\n", seconds(start),
           mem.PeakWorkingSetSize >> 20, mem.PeakPagefileUsage >> 20);
    return 0;
} catch (const std::exception &e) {
    fprintf(stderr, "H3: %s\n", e.what());
    return 1;
}
