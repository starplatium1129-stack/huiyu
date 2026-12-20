#pragma once
#include "voxcpm.h"
#include "wav_io.hpp"
#include <fcntl.h>
#include <io.h>

namespace voxcpm {

// Resident binary-safe stdin/stdout JSONL + raw PCM worker.
// Protocol (identical framing contract to runtime-rs/src/voice/native.rs):
//   stdin:  one UTF-8 JSON line per request:
//     {"id":"...", "op":"ping"}
//     {"id":"...", "op":"prepare", "voice":"...", "lora_weights_path":"...", "ref_audio_path":"...", "prompt_text":"..."}
//     {"id":"...", "op":"synthesize_stream", "voice":"...", "text":"...", "lora_weights_path":"...", "ref_audio_path":"...", "prompt_text":"...", "seed":1234, "speed_factor":1.0, "cfg_value":2.0, "inference_timesteps":10}
//     {"id":"...", "op":"synthesize", ...}
//     {"id":"...", "op":"reclaim"}
//     {"id":"...", "op":"cancel"}
//   stdout: UTF-8 JSON header line ('\n' terminated) optionally followed immediately by exact `bytes` raw payload:
//     {"id":"...", "event":"ready", "engine":"voxcpm2-native", "cudaGraph":true, "vramLoaded":true}
//     {"id":"...", "event":"chunk", "rate":48000, "bytes":15360}\n<15360 raw pcm_s16le bytes>
//     {"id":"...", "event":"done", "rate":48000, "totalBytes":..., "patches":..., "prefillMs":..., "firstChunkMs":..., "totalMs":..., "cudaGraph":true}
//     {"id":"...", "event":"result", "rate":48000, "bytes":<N>}\n<N WAV or 0 bytes>
//     {"id":"...", "event":"reclaimed", "vramLoaded":false}
//     {"id":"...", "event":"cancelled"}
//     {"id":"...", "event":"error", "code":"TTS_OUT_OF_MEMORY"|"TTS_FAILED", "message":"..."}
class ResidentWorker {
public:
    ResidentWorker(const fs::path &modelDir, bool enableCudaGraph,
                   const string &quantPreference = "auto")
        : engine_(modelDir, enableCudaGraph, quantPreference) {}

    int run() {
        _setmode(_fileno(stdin), _O_BINARY);
        _setmode(_fileno(stdout), _O_BINARY);
        setvbuf(stdout, nullptr, _IONBF, 0);

        stdinHandle_ = GetStdHandle(STD_INPUT_HANDLE);
        stdoutHandle_ = GetStdHandle(STD_OUTPUT_HANDLE);
        isPipe_ = (GetFileType(stdinHandle_) == FILE_TYPE_PIPE);

        for (;;) {
            Json req;
            try {
                if (!readLineJson(req)) return 0; // clean EOF
            } catch (const std::exception &e) {
                fprintf(stderr, "[voxcpm-native] invalid stdin JSON: %s\n", e.what());
                fflush(stderr);
                sendError("", e.what());
                continue;
            }

            try {
                string id = req.value("id", string());
                string op = req.value("op", string());

                if (op == "cancel") {
                    // Late cancel after previous request finished
                    continue;
                }
                if (op == "ping") {
                    sendJson({
                        {"id", id},
                        {"event", "ready"},
                        {"engine", "voxcpm2-native"},
                        {"cudaGraph", engine_.cudaGraphEnabled()},
                        {"vramLoaded", engine_.isLoaded()},
                        {"quant", engine_.activeQuantMode()},
                        {"vramAllocatedMib", double(engine_.vramAllocatedBytes()) / (1024.0 * 1024.0)},
                        {"activeLora", engine_.activeLora()},
                    });
                    continue;
                }
                if (op == "reclaim" || op == "unload") {
                    try {
                        engine_.reclaim();
                        sendJson({
                            {"id", id},
                            {"event", "reclaimed"},
                            {"vramLoaded", false},
                        });
                    } catch (const std::exception &e) {
                        sendError(id, e.what());
                    }
                    continue;
                }

                if (op == "prepare") {
                    string lora = req.at("lora_weights_path").get<string>();
                    string refAudio = req.at("ref_audio_path").get<string>();
                    string promptText = req.at("prompt_text").get<string>();
                    string voice = req.value("voice", string());
                    auto t0 = Clock::now();
                    engine_.preparePrompt(lora, refAudio, promptText);
                    sendJson({
                        {"id", id},
                        {"event", "result"},
                        {"bytes", 0},
                        {"voice", voice},
                        {"prepareMs", msSince(t0)},
                        {"cudaGraph", engine_.cudaGraphEnabled()},
                        {"quant", engine_.activeQuantMode()},
                        {"vramAllocatedMib", double(engine_.vramAllocatedBytes()) / (1024.0 * 1024.0)},
                    });
                } else if (op == "synthesize_stream") {
                    SynthesisRequest sreq = parseSynthRequest(req, true);
                    bool cancelled = false;
                    auto cancelCheck = [&]() -> bool {
                        if (pollCancelRequest()) {
                            cancelled = true;
                            return true;
                        }
                        return false;
                    };
                    auto onChunk = [&](const int16_t *samples, size_t count) -> bool {
                        if (cancelled) return false;
                        size_t byteCount = count * sizeof(int16_t);
                        sendJson({
                            {"id", id},
                            {"event", "chunk"},
                            {"rate", 48000},
                            {"bytes", byteCount},
                        });
                        writeExact(samples, byteCount);
                        return !cancelCheck();
                    };
                    SynthesisStats stats = engine_.synthesize(sreq, onChunk, cancelCheck);
                    if (cancelled) {
                        drainCancelMessage();
                        sendJson({{"id", id}, {"event", "cancelled"}});
                    } else if (stats.total_pcm_bytes == 0) {
                        sendJson({
                            {"id", id},
                            {"event", "error"},
                            {"code", "TTS_EMPTY_AUDIO"},
                            {"message", "原生 VoxCPM2 返回了空音频"},
                        });
                    } else {
                        sendJson({
                            {"id", id},
                            {"event", "done"},
                            {"rate", 48000},
                            {"totalBytes", stats.total_pcm_bytes},
                            {"patches", stats.patches},
                            {"prefillMs", stats.prefill_ms},
                            {"firstChunkMs", stats.first_chunk_ms},
                            {"totalMs", stats.total_ms},
                            {"cudaGraph", stats.cuda_graph_used},
                            {"quant", stats.quant_mode},
                        });
                    }
                } else if (op == "synthesize") {
                    SynthesisRequest sreq = parseSynthRequest(req, false);
                    std::vector<int16_t> allPcm;
                    bool cancelled = false;
                    auto cancelCheck = [&]() -> bool {
                        if (pollCancelRequest()) {
                            cancelled = true;
                            return true;
                        }
                        return false;
                    };
                    auto onChunk = [&](const int16_t *samples, size_t count) -> bool {
                        if (cancelled) return false;
                        allPcm.insert(allPcm.end(), samples, samples + count);
                        return !cancelCheck();
                    };
                    SynthesisStats stats = engine_.synthesize(sreq, onChunk, cancelCheck);
                    if (cancelled) {
                        drainCancelMessage();
                        sendJson({{"id", id}, {"event", "cancelled"}});
                    } else if (allPcm.empty()) {
                        sendJson({
                            {"id", id},
                            {"event", "error"},
                            {"code", "TTS_EMPTY_AUDIO"},
                            {"message", "原生 VoxCPM2 返回了空音频"},
                        });
                    } else {
                        auto wav = buildWavBytes(allPcm, 48000);
                        sendJson({
                            {"id", id},
                            {"event", "result"},
                            {"rate", 48000},
                            {"bytes", wav.size()},
                            {"patches", stats.patches},
                            {"prefillMs", stats.prefill_ms},
                            {"firstChunkMs", stats.first_chunk_ms},
                            {"totalMs", stats.total_ms},
                            {"cudaGraph", stats.cuda_graph_used},
                            {"quant", stats.quant_mode},
                        });
                        writeExact(wav.data(), wav.size());
                    }
                } else {
                    sendJson({
                        {"id", id},
                        {"event", "error"},
                        {"code", "TTS_INVALID_OP"},
                        {"message", "Unsupported op: " + op},
                    });
                }
            } catch (const std::exception &e) {
                string id;
                try {
                    if (req.is_object()) id = req.value("id", string());
                } catch (...) {
                }
                fprintf(stderr, "[voxcpm-native] error: %s\n", e.what());
                fflush(stderr);
                sendError(id, e.what());
            }
        }
    }

private:
    static constexpr size_t kMaxLineBytes = 1u << 20;
    static constexpr DWORD kReadChunkBytes = 4096;

    static SynthesisRequest parseSynthRequest(const Json &req, bool streaming) {
        SynthesisRequest s;
        const Json &p = req.contains("payload") && req["payload"].is_object() ? req["payload"] : req;
        s.voice = p.value("voice", req.value("voice", string()));
        s.text = p.at("text").get<string>();
        s.ref_audio_path = p.at("ref_audio_path").get<string>();
        s.prompt_text = p.at("prompt_text").get<string>();
        s.lora_weights_path = p.value("lora_weights_path", req.value("lora_weights_path", string()));
        s.speed_factor = p.value("speed_factor", 1.0f);
        s.cfg_value = p.value("cfg_value", 2.0f);
        s.inference_timesteps = p.value("inference_timesteps", 10);
        s.min_len = p.value("min_len", 2);
        s.max_len = p.value("max_len", 2000);
        int64_t seedVal = p.value("seed", int64_t(1234));
        s.seed = uint64_t(seedVal < 0 ? 1234 : seedVal);
        s.streaming = streaming;
        return s;
    }

    static bool isCancelRequest(const Json &msg) {
        return msg.is_object() && msg.contains("op") && msg["op"].is_string()
            && msg["op"].get<string>() == "cancel";
    }

    void compactStdinBuffer() {
        if (stdinPos_ == 0) return;
        if (stdinPos_ >= stdinBuf_.size()) {
            stdinBuf_.clear();
            stdinPos_ = 0;
            return;
        }
        if (stdinPos_ >= kReadChunkBytes) {
            stdinBuf_.erase(0, stdinPos_);
            stdinPos_ = 0;
        }
    }

    bool fillStdin(bool blocking) {
        if (stdinEof_) return false;
        compactStdinBuffer();

        DWORD toRead = kReadChunkBytes;
        if (!blocking) {
            if (!isPipe_) return false;
            DWORD avail = 0;
            if (!PeekNamedPipe(stdinHandle_, nullptr, 0, nullptr, &avail, nullptr)) {
                stdinEof_ = true;
                stdinBroken_ = true;
                return false;
            }
            if (avail == 0) return false;
            if (avail < toRead) toRead = avail;
        }

        char chunk[kReadChunkBytes];
        DWORD got = 0;
        if (!ReadFile(stdinHandle_, chunk, toRead, &got, nullptr) || got == 0) {
            stdinEof_ = true;
            return false;
        }
        stdinBuf_.append(chunk, chunk + got);
        return true;
    }

    bool peekCompleteLine(size_t from, string &line, size_t &nextPos) const {
        const size_t nl = stdinBuf_.find('\n', from);
        if (nl == string::npos) return false;
        line.assign(stdinBuf_, from, nl - from);
        if (!line.empty() && line.back() == '\r') line.pop_back();
        nextPos = nl + 1;
        return true;
    }

    bool takeCompleteLine(string &line) {
        size_t nextPos = 0;
        if (!peekCompleteLine(stdinPos_, line, nextPos)) return false;
        stdinPos_ = nextPos;
        return true;
    }

    void discardUntilNewlineOrEof() {
        for (;;) {
            const size_t nl = stdinBuf_.find('\n', stdinPos_);
            if (nl != string::npos) {
                stdinPos_ = nl + 1;
                return;
            }
            stdinBuf_.clear();
            stdinPos_ = 0;
            if (!fillStdin(true)) return;
        }
    }

    bool pollCancelRequest() {
        if (!isPipe_) return false;
        if (stdinBroken_) return true;

        while (fillStdin(false)) {
        }
        if (stdinBroken_) return true;

        size_t scan = stdinPos_;
        for (;;) {
            string line;
            size_t nextPos = 0;
            if (!peekCompleteLine(scan, line, nextPos)) return false;
            scan = nextPos;
            if (line.empty()) continue;
            try {
                Json msg = Json::parse(line);
                if (isCancelRequest(msg)) return true;
            } catch (const std::exception &) {
                // Leave malformed input for the main loop; it is not a cancel.
            }
        }
    }

    void drainCancelMessage() {
        if (!isPipe_ || stdinBroken_) return;
        while (fillStdin(false)) {
        }

        for (;;) {
            string line;
            size_t nextPos = 0;
            if (!peekCompleteLine(stdinPos_, line, nextPos)) return; // incomplete: do not block
            if (line.empty()) {
                stdinPos_ = nextPos;
                continue;
            }
            Json msg;
            try {
                msg = Json::parse(line);
            } catch (const std::exception &) {
                return; // keep malformed line for the main loop
            }
            stdinPos_ = nextPos;
            if (isCancelRequest(msg)) return;
            queuedRequests_.push_back(std::move(msg));
        }
    }

    bool readLineJson(Json &out) {
        if (queuedPos_ < queuedRequests_.size()) {
            out = std::move(queuedRequests_[queuedPos_++]);
            if (queuedPos_ >= queuedRequests_.size()) {
                queuedRequests_.clear();
                queuedPos_ = 0;
            }
            return true;
        }

        for (;;) {
            string line;
            while (!takeCompleteLine(line)) {
                if (stdinBuf_.size() - stdinPos_ >= kMaxLineBytes) {
                    discardUntilNewlineOrEof();
                    throw std::runtime_error("Oversized stdin JSON line");
                }
                if (!fillStdin(true)) return false;
            }
            if (line.size() >= kMaxLineBytes) {
                throw std::runtime_error("Oversized stdin JSON line");
            }
            if (line.empty()) continue;
            out = Json::parse(line);
            return true;
        }
    }

    void writeExact(const void *data, size_t bytes) {
        const char *p = static_cast<const char *>(data);
        size_t sent = 0;
        while (sent < bytes) {
            DWORD chunk = DWORD(std::min<size_t>(bytes - sent, 1u << 20));
            DWORD written = 0;
            require(WriteFile(stdoutHandle_, p + sent, chunk, &written, nullptr) && written > 0,
                    "Failed to write to stdout pipe");
            sent += written;
        }
    }

    void sendJson(const Json &j) {
        string s = j.dump(-1, ' ', false);
        s.push_back('\n');
        writeExact(s.data(), s.size());
    }

    void sendError(const string &id, const char *msg) {
        bool oom = (std::strncmp(msg, "OOM:", 4) == 0);
        sendJson({
            {"id", id},
            {"event", "error"},
            {"code", oom ? "TTS_OUT_OF_MEMORY" : "TTS_FAILED"},
            {"message", msg},
        });
    }

    VoxCPM2Engine engine_;
    HANDLE stdinHandle_ = nullptr;
    HANDLE stdoutHandle_ = nullptr;
    bool isPipe_ = false;
    bool stdinEof_ = false;
    bool stdinBroken_ = false;
    string stdinBuf_;
    size_t stdinPos_ = 0;
    std::vector<Json> queuedRequests_;
    size_t queuedPos_ = 0;
};

} // namespace voxcpm
