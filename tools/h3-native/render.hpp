#pragma once
#include <future>
#include <array>
namespace h3 {
struct FrameSink final : Sink {
    Output output;
    size_t count = 0;
    explicit FrameSink(const fs::path &path) : output(path) {}
    void append(const void *data, size_t bytes) override {
        require(bytes%6 == 0,"unexpected RGB tile");
        const auto *pixels = static_cast<const uint16_t *>(data);
        std::vector<uint8_t> buf(bytes/2);
        float mean[] = {.485f,.456f,.406f}, scale[] = {.229f,.224f,.225f};
        for (size_t i = 0; i < buf.size(); ++i) {
            float value = half[pixels[i]]*scale[i%3]+mean[i%3];
            buf[i] = uint8_t(std::nearbyint(255.f*std::clamp(value,0.f,1.f)));
        }
        output.append(buf.data(),buf.size());
        count += buf.size();
    }
    // Lookup avoids a dependency on a particular host CPU's FP16 ISA.
    std::array<float,65536> half = [] {
        std::array<float,65536> table{};
        for (int i = 0; i < 65536; ++i) {
            int exp = i/1024%32, fraction = i%1024;
            table[i] = (i&32768 ? -1.f : 1.f)*std::ldexp(float(fraction+(exp ? 1024 : 0)),std::max(exp,1)-25);
        }
        return table;
    }();
};

struct Stereo final : Sink {
    std::vector<int16_t> pcm;
    int channel = 0;
    explicit Stereo(int frames) : pcm(size_t(frames)*32000/24*2) {}
    void append(const void *data, size_t bytes) override {
        auto samples = static_cast<const float *>(data);
        require(bytes >= pcm.size()*2 && channel<2,"short audio channel");
        for (size_t i = 0; i < pcm.size()/2; ++i)
            pcm[2*i+channel] = int16_t(std::nearbyint(samples[i]*32767.f));
        ++channel;
    }
};

void savePacket(const fs::path &path, const Input &x) {
    Json header;
    std::vector<Blob> payload;
    size_t position = 0;
    auto push = [&](string key, string dtype, const auto &v, std::vector<int> shape) {
        size_t size = v.size()*sizeof(v[0]);
        header[key] = {{"dtype",dtype},{"shape",shape},{"data_offsets",{position,position+size}}};
        payload.push_back({v.data(),size});
        position += size;
    };
    int n = int(x.tags.size());
    std::vector<int> prefix{x.referenceRows,0};
    push("prefix","I32",prefix,{2});
    push("video","F32",x.video,{x.videoRows,96});
    push("audio","F32",x.audio,{x.audioRows,32});
    push("text","BF16",x.text,{x.textRows,5120});
    push("token_tags","I32",x.tags,{n});
    push("position_ids","F32",x.positions,{n,3});
    push("text_indices","I32",x.textIds,{x.textRows});
    push("video_indices","I32",x.videoIds,{x.videoRows});
    push("audio_indices","I32",x.audioIds,{x.audioRows});
    string bytes = header.dump();
    bytes.resize((bytes.size()+7)/8*8,' ');
    uint64_t size = bytes.size();
    Output file(path);
    file.append(&size,8);
    file.append(bytes.data(),size);
    for (auto &item : payload) file.append(item.data,item.bytes);
}

struct EncodeTarget {
    fs::path ffmpeg;
    VideoCodec codec = VideoCodec::Auto;
};

struct EmptySource final : Source {
    Blob tensor(const string &key, const string &, std::vector<int>) const override {
        throw std::runtime_error("unexpected tensor lookup without image inputs: " + key);
    }
};

// A session is local to one model revision. No pathname/mtime cache:
// mappings and deny-write handles for verified bytes outlive every use.
class Session {
    fs::path root;
    int budget;
    bool capture, batch;
    std::shared_ptr<Resident> resident;
    std::unique_ptr<Tensors> dit, lora, text, vae, decoder, sound;
    string ditSha, loraSha, vaeSha;
    Request last;
    std::vector<uint16_t> embedding;
    ReferenceCache samples;

    const Tensors &acquire(std::unique_ptr<Tensors> &slot, Revision revision, string *loadedSha = nullptr,
                           const TrustedMap *trusted = nullptr) {
        if (!slot || (loadedSha && *loadedSha != revision.sha256)) {
            if (loadedSha && (*loadedSha != revision.sha256) && (&slot == &dit || &slot == &lora)) {
                resident.reset();
            }
            slot = std::make_unique<Tensors>(root,revision,trusted);
            if (loadedSha) *loadedSha = revision.sha256;
        }
        if (!slot->file.address) slot->file.map();
        return *slot;
    }
public:
    Session(fs::path root, int budget, bool capture, bool batch=false)
        : root(root),budget(budget),capture(capture),batch(batch) {
        require(budget == 0 || (budget >= 2048 && budget <= 32768),"invalid budget");
    }
    void trimCaches() {
        resident.reset();
        embedding.clear();
        embedding.shrink_to_fit();
        samples.clear();
        samples.shrink_to_fit();
        last = {};
    }
    Json render(const Json &data, const fs::path &folder, const EncodeTarget *encode = nullptr);
};

Json Session::render(const Json &data, const fs::path &folder, const EncodeTarget *encode) {
    auto start = Clock::now();
    require(fs::is_directory(folder) && fs::is_empty(folder),"supply an empty output directory");
    stage("preparing_image");
    auto job = request(root,data);
    bool sameImages = job.fl2va == last.fl2va && job.keyframeSlots == last.keyframeSlots
        && std::equal(job.refs.begin(),job.refs.end(),last.refs.begin(),last.refs.end(),
        [](const Reference &a,const Reference &b) {
            return a.w==b.w && a.h==b.h && a.start==b.start && a.rgb==b.rgb;
        });
    bool sameText = job.fl2va == last.fl2va && (job.fl2va || sameImages)
        && job.ids == last.ids && job.tags == last.tags;
    if (!sameImages) samples.clear();
    fprintf(metrics,"request_s=%.4f model=%s attn=%s width=%d height=%d frames=%d refs=%zu text_hit=%d image_hit=%d\n",
           seconds(start),job.fl2va ? "minimax-h3" : "minimax-h3-ref2va",
           job.attentionMode.c_str(),job.w,job.h,job.frames,job.refs.size(),sameText,sameImages);
    const Revision ditRev = job.fl2va ? fl2vaTransformer : transformer;
    const Revision loraRev = job.fl2va ? (job.useSlaLora ? fl2vaSla4 : fl2vaTurbo4) : turbo;
    const Revision vaeRev = job.fl2va ? fl2vaImageEncoder : imageEncoder;
    TrustedMap trusted;
    if (data.contains("verifiedFiles") && data.at("verifiedFiles").is_object()) {
        for (const auto &[sha, entry] : data.at("verifiedFiles").items()) {
            if (!entry.is_object()) continue;
            TrustedStamp stamp;
            stamp.bytes = entry.value("bytes", uint64_t(0));
            stamp.mtimeNs = entry.value("mtimeNs", int64_t(0));
            stamp.changed100ns = entry.value("changed100ns", int64_t(0));
            stamp.volume = entry.value("volume", uint64_t(0));
            stamp.indexLo = entry.value("indexLo", uint64_t(0));
            stamp.indexHi = entry.value("indexHi", uint64_t(0));
            stamp.links = entry.value("links", uint32_t(0));
            if (stamp.links == 1 && stamp.bytes > 0) trusted.emplace(sha, stamp);
        }
    }
    const TrustedMap *trustedPtr = trusted.empty() ? nullptr : &trusted;
    stage("fingerprint");
    auto modelReady = std::async(std::launch::async,[&] {
        acquire(dit,ditRev,&ditSha,trustedPtr);
        acquire(lora,loraRev,&loraSha,trustedPtr);
    });
    Options opt;
    opt.budgetMiB = budget;
    opt.useSolAttn = job.useSolAttn;
    opt.solTau = job.solTau;
    if (batch) opt.cache = &resident;
    Input x{};
    auto tick = Clock::now();
    if (sameText) {
        x.text = embedding;
        x.textRows = int(job.ids.size());
    } else {
        auto &encoder = acquire(text,textEncoder,nullptr,trustedPtr);
        double qwenVerify = seconds(tick);
        stage("encoding");
        conditionText(encoder,job,x,opt);
        text->file.address.reset();
        embedding = x.text;
        fprintf(metrics,"qwen_verify_s=%.4f\n",qwenVerify);
    }
    fprintf(metrics,"qwen_s=%.4f\n",seconds(tick));
    tick = Clock::now();
    if (job.refs.empty()) {
        EmptySource empty;
        encodeReferences(empty,job,x,samples);
    } else {
        encodeReferences(acquire(vae,vaeRev,&vaeSha,trustedPtr),job,x,samples);
        vae->file.address.reset();
    }
    opt.sinkTokens = x.textRows + x.referenceRows + x.audioRows;
    fprintf(metrics,"reference_s=%.4f\n",seconds(tick));
    if (capture) savePacket(folder/"input.safetensors",x);
    auto decoderReady = std::async(std::launch::async,[&] {
        acquire(decoder,videoDecoder,nullptr,trustedPtr);
        acquire(sound,audioDecoder,nullptr,trustedPtr);
    });
    {
        modelReady.get();
        fprintf(metrics,"before_loop_s=%.4f\n",seconds(start));
        stage("sampling");
        infer(*dit,*lora,x,opt);
        dit->file.address.reset();
        lora->file.address.reset();
    }
    stage("decoding");
    if (capture) save(folder/"output.safetensors",x);
    double audioSeconds = 0;
    string videoEncoder = "raw-rgb";
    if (encode) {
        decoderReady.get();
        // Decode audio first (small PCM stays in RAM, ~389 KB for 73 frames) so
        // LightVAE streams video straight into NVENC/FFmpeg with zero raw disk files.
        tick = Clock::now();
        Stereo stereo(job.frames);
        audioVae(*sound,x.audio,stereo);
        sound->file.address.reset();
        require(stereo.channel == 2,"audio channel missing");
        audioSeconds = seconds(tick);

        tick = Clock::now();
        if (x.referenceRows > 0) x.video.erase(x.video.begin(),x.video.begin()+x.referenceRows*96);
        Mp4Pipe pipe(encode->ffmpeg,folder,stereo.pcm.data(),stereo.pcm.size()*2);
        auto enc = lightvaeToVideo(*decoder,x.video,job.w,job.h,job.frames,encode->codec,pipe);
        decoder->file.address.reset();
        videoEncoder = enc.backend;
        double videoTotal = seconds(tick);
        fprintf(metrics,"video_decode_s=%.4f video_encode_s=%.4f video_encoder=%s video_pipe_bytes=%zu audio_pipe_bytes=%zu\n",
                videoTotal,enc.encodeSeconds,enc.backend.c_str(),enc.videoBytes,pipe.audioBytesWritten());
    } else {
        tick = Clock::now();
        {
            decoderReady.get();
            FrameSink rgb(folder/"frames.rgb");
            if (x.referenceRows > 0) x.video.erase(x.video.begin(),x.video.begin()+x.referenceRows*96);
            lightvae(*decoder,x.video,job.w,job.h,job.frames,rgb);
            decoder->file.address.reset();
            require(rgb.count == size_t(job.frames)*job.w*job.h*3,"short video");
        }
        fprintf(metrics,"video_decode_s=%.4f\n",seconds(tick));
        tick = Clock::now();
        Stereo stereo(job.frames);
        audioVae(*sound,x.audio,stereo);
        sound->file.address.reset();
        require(stereo.channel == 2,"audio channel missing");
        writeNew(folder/"audio.pcm",{{stereo.pcm.data(),stereo.pcm.size()*2}});
        audioSeconds = seconds(tick);
    }
    std::vector<string> verifiedDigests;
    if (dit) verifiedDigests.push_back(ditRev.sha256);
    if (lora) verifiedDigests.push_back(loraRev.sha256);
    if (text) verifiedDigests.push_back(textEncoder.sha256);
    if (vae) verifiedDigests.push_back(vaeRev.sha256);
    if (decoder) verifiedDigests.push_back(videoDecoder.sha256);
    if (sound) verifiedDigests.push_back(audioDecoder.sha256);
    auto metadata = Json{{"width",job.w},{"height",job.h},{"frames",job.frames},{"fps",24},
                        {"audioHz",32000},{"engine",job.fl2va ? "huiyu-h3" : "huiyu-h3-ref2va"},
                        {"modelId",job.fl2va ? "minimax-h3" : "minimax-h3-ref2va"},
                        {"modelSha256",ditRev.sha256},
                        {"verifiedDigests",verifiedDigests},
                        {"attentionMode",job.attentionMode},
                        {"videoEncoder",videoEncoder},
                        {"textHit",sameText},{"imageHit",sameImages}};
    auto summary = metadata.dump();
    writeNew(folder/"complete.json",{{summary.data(),summary.size()}});
    last = std::move(job);
    PROCESS_MEMORY_COUNTERS_EX mem{};
    GetProcessMemoryInfo(GetCurrentProcess(),reinterpret_cast<PROCESS_MEMORY_COUNTERS *>(&mem),sizeof mem);
    fprintf(metrics,"audio_decode_s=%.4f native_s=%.4f peak_working_set_mib=%zu peak_commit_mib=%zu\n",
           audioSeconds,seconds(start),mem.PeakWorkingSetSize>>20,mem.PeakPagefileUsage>>20);
    return metadata;
}
} // namespace h3
