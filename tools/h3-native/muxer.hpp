#pragma once
#include <atomic>
#include <cstring>
#include <sstream>
#include <thread>

namespace h3 {

inline VideoCodec parseVideoCodec(const string &name) {
    if (name.empty() || name == "auto") return VideoCodec::Auto;
    if (name == "cuda" || name == "cuda-nvenc") return VideoCodec::CudaNvenc;
    if (name == "nvenc" || name == "pipe-nvenc") return VideoCodec::PipeNvenc;
    if (name == "cpu" || name == "libx264") return VideoCodec::Cpu;
    throw std::runtime_error("unsupported video encoder mode: " + name);
}

inline VideoCodec envVideoCodec() {
    wchar_t buf[64]{};
    DWORD n = GetEnvironmentVariableW(L"HUIYU_H3_VIDEO_ENCODER", buf, DWORD(std::size(buf)));
    if (!n || n >= std::size(buf)) return VideoCodec::Auto;
    string mode;
    for (DWORD i = 0; i < n; ++i) {
        require(buf[i] < 128, "invalid HUIYU_H3_VIDEO_ENCODER value");
        mode.push_back(char(buf[i]));
    }
    return parseVideoCodec(mode);
}

// Overlapped Windows named pipe feeder for in-memory stereo PCM audio.
// Keeps audio completely off disk and avoids deadlocks on cancellation or early FFmpeg exit.
class AudioPipe {
    std::wstring pipeName;
    Handle pipe{nullptr, CloseHandle};
    Handle stopEvent{nullptr, CloseHandle};
    Handle ioEvent{nullptr, CloseHandle};
    std::thread writer;
    const uint8_t *pcmData = nullptr;
    size_t pcmBytes = 0;
    std::atomic<size_t> writtenBytes{0};
    std::atomic<DWORD> ioError{0};
    bool started = false;

    bool waitOverlapped(OVERLAPPED &ov, DWORD &transferred) {
        HANDLE handles[2] = {ioEvent.get(), stopEvent.get()};
        DWORD wait = WaitForMultipleObjects(2, handles, FALSE, INFINITE);
        if (wait == WAIT_OBJECT_0) {
            return GetOverlappedResult(pipe.get(), &ov, &transferred, FALSE) != FALSE;
        }
        CancelIoEx(pipe.get(), &ov);
        DWORD ignored = 0;
        GetOverlappedResult(pipe.get(), &ov, &ignored, TRUE);
        return false;
    }

    void run() {
        OVERLAPPED ov{};
        ov.hEvent = ioEvent.get();
        ResetEvent(ioEvent.get());
        if (!ConnectNamedPipe(pipe.get(), &ov)) {
            DWORD err = GetLastError();
            if (err == ERROR_IO_PENDING) {
                DWORD dummy = 0;
                if (!waitOverlapped(ov, dummy)) {
                    if (WaitForSingleObject(stopEvent.get(), 0) != WAIT_OBJECT_0)
                        ioError.store(GetLastError(), std::memory_order_relaxed);
                    pipe.reset();
                    return;
                }
            } else if (err != ERROR_PIPE_CONNECTED) {
                ioError.store(err, std::memory_order_relaxed);
                pipe.reset();
                return;
            }
        }

        constexpr size_t chunk = 65536;
        size_t offset = 0;
        while (offset < pcmBytes) {
            if (WaitForSingleObject(stopEvent.get(), 0) == WAIT_OBJECT_0) {
                pipe.reset();
                return;
            }
            DWORD todo = DWORD(std::min(chunk, pcmBytes - offset));
            DWORD done = 0;
            OVERLAPPED wov{};
            wov.hEvent = ioEvent.get();
            ResetEvent(ioEvent.get());
            if (!WriteFile(pipe.get(), pcmData + offset, todo, &done, &wov)) {
                DWORD err = GetLastError();
                if (err == ERROR_IO_PENDING) {
                    if (!waitOverlapped(wov, done)) {
                        if (WaitForSingleObject(stopEvent.get(), 0) != WAIT_OBJECT_0)
                            ioError.store(GetLastError(), std::memory_order_relaxed);
                        pipe.reset();
                        return;
                    }
                } else {
                    ioError.store(err, std::memory_order_relaxed);
                    pipe.reset();
                    return;
                }
            }
            offset += done;
            writtenBytes.store(offset, std::memory_order_relaxed);
        }

        // Flush and close without DisconnectNamedPipe so FFmpeg observes clean EOF.
        FlushFileBuffers(pipe.get());
        pipe.reset();
    }

public:
    AudioPipe() = default;
    AudioPipe(const AudioPipe &) = delete;
    AudioPipe &operator=(const AudioPipe &) = delete;
    ~AudioPipe() { cancel(); }

    const std::wstring &name() const { return pipeName; }
    size_t bytesWritten() const { return writtenBytes.load(std::memory_order_relaxed); }

    void start(const void *data, size_t bytes) {
        cancel();
        static std::atomic<uint64_t> counter{0};
        uint64_t seq = ++counter;
        pipeName = L"\\\\.\\pipe\\huiyu-h3-audio-" + std::to_wstring(GetCurrentProcessId())
                   + L"-" + std::to_wstring(seq);
        HANDLE h = CreateNamedPipeW(
            pipeName.c_str(),
            PIPE_ACCESS_OUTBOUND | FILE_FLAG_OVERLAPPED | FILE_FLAG_FIRST_PIPE_INSTANCE,
            PIPE_TYPE_BYTE | PIPE_REJECT_REMOTE_CLIENTS,
            1, 65536, 65536, 0, nullptr);
        require(h != INVALID_HANDLE_VALUE, "cannot create audio named pipe");
        pipe.reset(h);
        stopEvent.reset(CreateEventW(nullptr, TRUE, FALSE, nullptr));
        ioEvent.reset(CreateEventW(nullptr, TRUE, FALSE, nullptr));
        require(bool(stopEvent) && bool(ioEvent), "cannot create audio pipe events");
        pcmData = static_cast<const uint8_t *>(data);
        pcmBytes = bytes;
        writtenBytes.store(0, std::memory_order_relaxed);
        ioError.store(0, std::memory_order_relaxed);
        started = true;
        writer = std::thread([this] { run(); });
    }

    void join() {
        if (writer.joinable()) writer.join();
        pipe.reset();
        stopEvent.reset();
        ioEvent.reset();
        started = false;
    }

    void cancel() noexcept {
        if (stopEvent) SetEvent(stopEvent.get());
        if (pipe) CancelIoEx(pipe.get(), nullptr);
        if (writer.joinable()) writer.join();
        pipe.reset();
        stopEvent.reset();
        ioEvent.reset();
        started = false;
    }

    DWORD error() const { return ioError.load(std::memory_order_relaxed); }
};

// Streams video (direct NVENC Annex-B H.264 or raw NV12) over stdin pipe:0 and
// PCM audio over a local named pipe directly into FFmpeg MP4 muxer.
// Uses only fixed filenames and engine-produced integers on the command line.
class Mp4Pipe final : public VideoPipeCallbacks {
    fs::path ffmpegExe;
    fs::path workDir;
    const void *audioData;
    size_t audioBytes;

    AudioPipe audio;
    Handle videoWrite{nullptr, CloseHandle};
    Handle process{nullptr, CloseHandle};
    Handle stderrRead{nullptr, CloseHandle};
    std::thread stderrDrainer;
    string stderrLog;
    bool finished = false;

    static bool probeFfmpegNvenc(const fs::path &exe, const fs::path &dir) {
        std::wstring args = L"ffmpeg.exe -nostdin -hide_banner -loglevel error "
                            L"-f lavfi -i color=c=black:s=256x128:r=24:d=0.042 "
                            L"-frames:v 1 -c:v h264_nvenc -pix_fmt nv12 -f null -";
        STARTUPINFOW si{};
        si.cb = sizeof si;
        PROCESS_INFORMATION pi{};
        if (!CreateProcessW(exe.c_str(), args.data(), nullptr, nullptr, FALSE, CREATE_NO_WINDOW,
                            nullptr, dir.c_str(), &si, &pi)) {
            return false;
        }
        Handle proc(pi.hProcess, CloseHandle), thr(pi.hThread, CloseHandle);
        DWORD wait = WaitForSingleObject(proc.get(), 10000);
        if (wait != WAIT_OBJECT_0) {
            TerminateProcess(proc.get(), 1);
            WaitForSingleObject(proc.get(), 2000);
            return false;
        }
        DWORD code = 1;
        return GetExitCodeProcess(proc.get(), &code) && code == 0;
    }

    void abortProcess() noexcept {
        videoWrite.reset();
        audio.cancel();
        if (process) {
            if (WaitForSingleObject(process.get(), 0) == WAIT_TIMEOUT) {
                TerminateProcess(process.get(), 1);
                WaitForSingleObject(process.get(), 5000);
            }
            process.reset();
        }
        if (stderrDrainer.joinable()) stderrDrainer.join();
        stderrRead.reset();
    }

public:
    Mp4Pipe(const fs::path &ffmpeg, const fs::path &dir, const void *pcm, size_t pcmBytes)
        : ffmpegExe(ffmpeg), workDir(dir), audioData(pcm), audioBytes(pcmBytes) {
        require(ffmpegExe.is_absolute() && fs::is_regular_file(ffmpegExe), "missing FFmpeg");
    }

    ~Mp4Pipe() override {
        if (!finished) abortProcess();
    }

    size_t audioBytesWritten() const { return audio.bytesWritten(); }

    bool open(const char *mode, int width, int height, int frames) override {
        abortProcess();
        finished = false;
        stderrLog.clear();

        if (std::strcmp(mode, "nv12-nvenc") == 0) {
            if (!probeFfmpegNvenc(ffmpegExe, workDir)) return false;
        }

        audio.start(audioData, audioBytes);

        SECURITY_ATTRIBUTES inheritable{sizeof(SECURITY_ATTRIBUTES), nullptr, TRUE};
        HANDLE vReadRaw = nullptr, vWriteRaw = nullptr;
        if (!CreatePipe(&vReadRaw, &vWriteRaw, &inheritable, 1 << 20)) {
            audio.cancel();
            return false;
        }
        Handle videoRead(vReadRaw, CloseHandle);
        videoWrite.reset(vWriteRaw);
        SetHandleInformation(videoWrite.get(), HANDLE_FLAG_INHERIT, 0);

        HANDLE eReadRaw = nullptr, eWriteRaw = nullptr;
        if (!CreatePipe(&eReadRaw, &eWriteRaw, &inheritable, 16384)) {
            abortProcess();
            return false;
        }
        stderrRead.reset(eReadRaw);
        Handle stderrWrite(eWriteRaw, CloseHandle);
        SetHandleInformation(stderrRead.get(), HANDLE_FLAG_INHERIT, 0);

        HANDLE nulRaw = CreateFileW(L"NUL", GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE,
                                    &inheritable, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
        if (nulRaw == INVALID_HANDLE_VALUE) {
            abortProcess();
            return false;
        }
        Handle nulOut(nulRaw, CloseHandle);

        auto videoDim = std::to_wstring(width) + L"x" + std::to_wstring(height);
        auto length = std::to_wstring(double(frames) / 24.0);
        std::wstring args = L"ffmpeg.exe -nostdin -hide_banner -loglevel error -xerror -n ";
        if (std::strcmp(mode, "h264") == 0) {
            args += L"-f h264 -r 24 -i pipe:0 ";
        } else {
            args += L"-f rawvideo -pix_fmt nv12 -s:v " + videoDim + L" -r 24 -i pipe:0 ";
        }
        args += L"-f s16le -ar 32000 -ac 2 -i " + audio.name() + L" ";
        args += L"-map 0:v:0 -map 1:a:0 -c:a aac -b:a 192k ";
        if (std::strcmp(mode, "h264") == 0) {
            args += L"-c:v copy ";
        } else if (std::strcmp(mode, "nv12-nvenc") == 0) {
            args += L"-c:v h264_nvenc -pix_fmt nv12 -rc vbr -cq 23 -b:v 0 ";
        } else if (std::strcmp(mode, "nv12-cpu") == 0) {
            args += L"-c:v libx264 -preset medium -crf 23 -pix_fmt yuv420p ";
        } else {
            abortProcess();
            return false;
        }
        args += L"-t " + length + L" -movflags +faststart video.mp4";

        // Restrict inherited handles strictly to FFmpeg's stdin, stdout(NUL), and stderr.
        HANDLE inheritList[3] = {videoRead.get(), nulOut.get(), stderrWrite.get()};
        SIZE_T attrSize = 0;
        InitializeProcThreadAttributeList(nullptr, 1, 0, &attrSize);
        std::vector<uint8_t> attrBuf(attrSize);
        auto *attrList = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(attrBuf.data());
        if (!InitializeProcThreadAttributeList(attrList, 1, 0, &attrSize)) {
            abortProcess();
            return false;
        }
        struct AttrGuard {
            LPPROC_THREAD_ATTRIBUTE_LIST list;
            ~AttrGuard() { DeleteProcThreadAttributeList(list); }
        } attrGuard{attrList};

        if (!UpdateProcThreadAttribute(attrList, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                                       inheritList, sizeof(inheritList), nullptr, nullptr)) {
            abortProcess();
            return false;
        }

        STARTUPINFOEXW si{};
        si.StartupInfo.cb = sizeof(si);
        si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        si.StartupInfo.hStdInput = videoRead.get();
        si.StartupInfo.hStdOutput = nulOut.get();
        si.StartupInfo.hStdError = stderrWrite.get();
        si.lpAttributeList = attrList;

        PROCESS_INFORMATION pi{};
        BOOL ok = CreateProcessW(ffmpegExe.c_str(), args.data(), nullptr, nullptr, TRUE,
                                 CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT,
                                 nullptr, workDir.c_str(), &si.StartupInfo, &pi);
        if (!ok) {
            abortProcess();
            return false;
        }
        process.reset(pi.hProcess);
        CloseHandle(pi.hThread);
        // Close parent's copies of child pipe ends so EOF propagates cleanly.
        videoRead.reset();
        stderrWrite.reset();
        nulOut.reset();

        stderrDrainer = std::thread([this] {
            char buf[512];
            DWORD got = 0;
            while (ReadFile(stderrRead.get(), buf, sizeof(buf), &got, nullptr) && got > 0) {
                if (stderrLog.size() < 4096) {
                    stderrLog.append(buf, std::min<size_t>(got, 4096 - stderrLog.size()));
                }
            }
        });
        return true;
    }

    void write(const void *bytes, size_t size) override {
        const auto *p = static_cast<const uint8_t *>(bytes);
        size_t left = size;
        while (left > 0) {
            DWORD todo = DWORD(std::min<size_t>(left, 1 << 20));
            DWORD done = 0;
            if (!WriteFile(videoWrite.get(), p, todo, &done, nullptr) || done == 0) {
                abortProcess();
                string detail = stderrLog.empty() ? "FFmpeg video pipe write failed"
                                                  : "FFmpeg video pipe write failed: " + stderrLog;
                throw std::runtime_error(detail);
            }
            p += done;
            left -= done;
        }
    }

    void finish() override {
        stage("saving");
        videoWrite.reset(); // Signal EOF on video pipe:0
        DWORD wait = WAIT_TIMEOUT;
        while (wait == WAIT_TIMEOUT) {
            checkpoint();
            wait = WaitForSingleObject(process.get(), 100);
        }
        DWORD exitCode = 1;
        bool exitedOk = (wait == WAIT_OBJECT_0) && GetExitCodeProcess(process.get(), &exitCode) && exitCode == 0;
        if (!exitedOk) audio.cancel();
        else audio.join();
        if (stderrDrainer.joinable()) stderrDrainer.join();
        stderrRead.reset();
        process.reset();
        finished = true;

        if (!exitedOk) {
            string detail = stderrLog.empty() ? "video encoding failed"
                                              : "video encoding failed: " + stderrLog;
            throw std::runtime_error(detail);
        }
        require(audio.bytesWritten() == audioBytes || audio.error() == 0, "audio pipe write failed");
        require(fs::is_regular_file(workDir / "video.mp4") && fs::file_size(workDir / "video.mp4") > 0,
                "missing encoded MP4");
    }
};

} // namespace h3
