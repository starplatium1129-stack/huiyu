#pragma once
// The desktop owns job paths, process lifetime and result publication. It
// sends one job at a time. Only cancellation may arrive before ready.
namespace h3 {
struct Cancelled {};
inline HANDLE pipeInput = nullptr;
inline string taskId;
void checkpoint() {
    if (!pipeInput) return;
    DWORD available = 0;
    if (!PeekNamedPipe(pipeInput,nullptr,0,nullptr,&available,nullptr) || available)
        throw Cancelled{};
}
void event(Json data) {
    data["id"] = taskId;
    auto line = data.dump(-1,' ',true);
    require(printf("%s\n",line.c_str())>0,"failed to send event");
}
void stage(const char *name, int step) {
    if (!pipeInput) return;
    checkpoint();
    if (step) event({{"event","progress"},{"step",step},{"total",4}});
    else event({{"event","stage"},{"stage",name}});
}
Json receive() {
    string line;
    while (line.size() < (1<<20)) {
        char c;
        DWORD count = 0;
        if (!ReadFile(pipeInput,&c,1,&count,nullptr) || !count) return nullptr;
        if (c == '\n') return Json::parse(line);
        line += c;
    }
    throw std::runtime_error("oversized desktop request");
}

struct Scratch {
    fs::path path;
    explicit Scratch(const fs::path &target) : path(target) {
        path += L".ref2va";
        require(CreateDirectoryW(path.c_str(),nullptr),"cannot reserve output scratch directory");
    }
    ~Scratch() {
        for (auto name : {"frames.rgb","audio.pcm","complete.json","video.mp4"})
            DeleteFileW((path/name).c_str());
        RemoveDirectoryW(path.c_str());
    }
};
fs::path localPath(const string &name) {
    auto path = fs::u8path(name);
    require(name.find('\0')==string::npos && path.is_absolute() &&
            path.root_name().native().size()==2,"expected absolute drive path");
    return path;
}
int serve(const fs::path &ffmpeg, int budget) {
    metrics = stderr;
    pipeInput = GetStdHandle(STD_INPUT_HANDLE);
    require(GetFileType(pipeInput)==FILE_TYPE_PIPE,"desktop pipe required");
    std::unique_ptr<Session> active;
    fs::path root;
    const VideoCodec codec = envVideoCodec();
    for (;;) {
        auto job = receive();
        if (job.is_null()) return 0;
        taskId = job.at("id").get<string>();
        if (job.at("op") == "cancel") continue; // ready crossed cancel
        if (job.at("op") == "reclaim" || job.at("op") == "unload") {
            active.reset();
            event({{"event","ready"}});
            continue;
        }
        try {
            auto model = localPath(job.at("modelDir").get<string>());
            auto target = localPath(job.at("outputPath").get<string>());
            require(target.extension()==L".mp4" && !fs::exists(target),"select a new MP4 file");
            bool reused = active && root==model;
            if (!reused) {
                root = model;
                // Retain resident DiT blocks across consecutive desktop jobs;
                // reclaim/unload, model switches, low-RAM trim, and small-VRAM
                // guards in Session/infer release them automatically.
                active = std::make_unique<Session>(root,budget,false,true);
            }
            Json metadata;
            {
                Scratch scratch(target);
                EncodeTarget encode{ffmpeg, codec};
                metadata = active->render(job,scratch.path,&encode);
                checkpoint();
                require(MoveFileW((scratch.path/"video.mp4").c_str(),target.c_str()),"cannot publish MP4");
            }
            MEMORYSTATUSEX memory{sizeof memory};
            if (active && GlobalMemoryStatusEx(&memory) && memory.ullAvailPhys < (3ull<<30)) {
                active->trimCaches();
            }
            bool textHit = metadata.value("textHit",false), imageHit = metadata.value("imageHit",false);
            string modelId = metadata.value("modelId","minimax-h3-ref2va");
            bool isFl2va = modelId == "minimax-h3";
            size_t refCount = 0;
            if (isFl2va) {
                if (job.contains("inputImagePath") && job.at("inputImagePath").is_string() && !job.at("inputImagePath").get<string>().empty()) ++refCount;
                if (job.contains("lastFramePath") && job.at("lastFramePath").is_string() && !job.at("lastFramePath").get<string>().empty()) ++refCount;
            } else if (job.contains("referenceImagePaths") && job.at("referenceImagePaths").is_array()) {
                refCount = job.at("referenceImagePaths").size();
            }
            string reqAttn = job.at("input").value("videoAttention","auto");
            string selAttn = metadata.value("attentionMode","sdpa");
            string encBackend = metadata.value("videoEncoder","cuda-nvenc");
            string encName = (encBackend == "cuda-nvenc" || encBackend == "pipe-nvenc") ? "h264_nvenc" : "libx264";
            Json conditioning = {{"textHits",textHit?1:0},{"textMisses",textHit?0:1},
                                 {"referenceHits",imageHit?refCount:0},{"referenceMisses",imageHit?0:refCount}};
            Json info = {{"adapter",modelId},{"runner","huiyu-h3-cuda"},
                         {"modelSha256",metadata.value("modelSha256",string(transformer.sha256))},
                         {"memoryPolicy","offload"},{"weightReuse",reused},
                         {"nativeModelFormat",isFl2va ? "h3-comfy-packed-v1" : "h3-ref2va-comfy-packed-v1"},
                         {"h3Decoder","lightvae-lite-fp16"},
                         {"h3Steps",4},{"turboSteps",4},{"h3VideoShift",12},{"h3AudioShift",3},
                         {"videoAcceleration",{{"device","cuda"},{"requested",reqAttn},{"selected",selAttn},{"encoder",encName}}},
                         {"verifiedDigests",metadata.value("verifiedDigests",Json::array())},
                         {"h3ReferenceImages",refCount},{"h3Conditioning",conditioning}};
            event({{"event","result"},{"outputPath",job.at("outputPath")},{"nativeRuntime",info}});
        } catch (const Cancelled &) {
            active.reset();
            auto command = receive();
            if (command.is_null()) return 0;
            require(command.at("op")=="cancel" && command.at("id")==taskId,"unexpected desktop message");
            event({{"event","cancelled"}});
        } catch (const std::exception &e) {
            fprintf(stderr,"Ref2VA: %s\n",e.what());
            bool oom = std::strncmp(e.what(),"OOM:",4) == 0;
            active.reset();
            event({{"event","error"},{"code",oom?"OUT_OF_MEMORY":"H3_NATIVE_FAILED"},
                   {"message",oom ? "显存不足，原生参考图视频引擎未能分配所需显存缓冲。"
                                  : "原生参考图视频引擎未能完成任务。请检查本地权重、显存和视频编码器。"}});
            return 1;
        }
        event({{"event","ready"}});
    }
}
} // namespace h3
