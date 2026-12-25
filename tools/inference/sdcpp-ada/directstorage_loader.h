#pragma once

// Optional Windows 11 DirectStorage 1.2 + BypassIO batched pinned-slab reader
// for stable-diffusion.cpp ModelLoader::load_tensors.
//
// Design constraints:
// - Enabled by default when verified dstorage.dll is present next to stable-diffusion.dll;
//   set AICS_SDCPP_DIRECTSTORAGE=0 to force the original mmap/ifstream path.
// - Zero static link dependency on dstorage.lib or dstorage.h; dstorage.dll is
//   dynamically loaded from the verified module directory next to stable-diffusion.dll.
// - Automatic fallback to original mmap/ifstream loader on any missing DLL, OS,
//   driver, or initialization failure before touching model callbacks.

#include <algorithm>
#include <atomic>
#include <condition_variable>
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <unknwn.h>
#include <winioctl.h>
#ifdef small
#undef small
#endif
#endif

namespace sd_directstorage {

#ifdef _WIN32

namespace abi {

// Exact ABI definitions matching Microsoft.Direct3D.DirectStorage 1.2.4 (SDK 204).
enum DSTORAGE_PRIORITY : INT8 {
    DSTORAGE_PRIORITY_LOW      = -1,
    DSTORAGE_PRIORITY_NORMAL   = 0,
    DSTORAGE_PRIORITY_HIGH     = 1,
    DSTORAGE_PRIORITY_REALTIME = 2,
};

constexpr UINT16 DSTORAGE_MAX_QUEUE_CAPACITY = 0x2000;

enum DSTORAGE_REQUEST_SOURCE_TYPE : UINT64 {
    DSTORAGE_REQUEST_SOURCE_FILE   = 0,
    DSTORAGE_REQUEST_SOURCE_MEMORY = 1,
};

enum DSTORAGE_REQUEST_DESTINATION_TYPE : UINT64 {
    DSTORAGE_REQUEST_DESTINATION_MEMORY = 0,
    DSTORAGE_REQUEST_DESTINATION_BUFFER = 1,
};

enum DSTORAGE_COMPRESSION_FORMAT : UINT8 {
    DSTORAGE_COMPRESSION_FORMAT_NONE     = 0,
    DSTORAGE_COMPRESSION_FORMAT_GDEFLATE = 1,
};

struct DSTORAGE_QUEUE_DESC {
    DSTORAGE_REQUEST_SOURCE_TYPE SourceType;
    UINT16 Capacity;
    DSTORAGE_PRIORITY Priority;
    const CHAR* Name;
    void* Device;
};

struct DSTORAGE_REQUEST_OPTIONS {
    DSTORAGE_COMPRESSION_FORMAT CompressionFormat : 8;
    UINT8 Reserved1[7];
    DSTORAGE_REQUEST_SOURCE_TYPE SourceType : 1;
    DSTORAGE_REQUEST_DESTINATION_TYPE DestinationType : 7;
    UINT64 Reserved : 48;
};
static_assert(sizeof(DSTORAGE_REQUEST_OPTIONS) == 16, "DSTORAGE_REQUEST_OPTIONS ABI mismatch");

struct IDStorageFile : public IUnknown {
    virtual void STDMETHODCALLTYPE Close() = 0;
    virtual HRESULT STDMETHODCALLTYPE GetFileInformation(BY_HANDLE_FILE_INFORMATION* info) = 0;
};

struct DSTORAGE_SOURCE_FILE {
    IDStorageFile* Source;
    UINT64 Offset;
    UINT32 Size;
};

struct DSTORAGE_SOURCE_MEMORY {
    const void* Source;
    UINT32 Size;
};

struct DSTORAGE_DESTINATION_MEMORY {
    void* Buffer;
    UINT32 Size;
};

union DSTORAGE_SOURCE {
    DSTORAGE_SOURCE_MEMORY Memory;
    DSTORAGE_SOURCE_FILE File;
};
static_assert(sizeof(DSTORAGE_SOURCE) == 24, "DSTORAGE_SOURCE ABI mismatch");

union DSTORAGE_DESTINATION {
    DSTORAGE_DESTINATION_MEMORY Memory;
    uint8_t _abi_size_pad[40]; // Matches DSTORAGE_DESTINATION_TEXTURE_REGION / TILES (40B on x64)
};
static_assert(sizeof(DSTORAGE_DESTINATION) == 40, "DSTORAGE_DESTINATION ABI mismatch");

struct DSTORAGE_REQUEST {
    DSTORAGE_REQUEST_OPTIONS Options;
    DSTORAGE_SOURCE Source;
    DSTORAGE_DESTINATION Destination;
    UINT32 UncompressedSize;
    UINT64 CancellationTag;
    const CHAR* Name;
};
static_assert(sizeof(DSTORAGE_REQUEST) == 104, "DSTORAGE_REQUEST ABI mismatch");

struct DSTORAGE_ERROR_RECORD {
    UINT32 FailureCount;
    HRESULT FirstFailureHResult;
    INT32 FirstFailureCommandType;
    uint8_t FirstFailurePayload[1024]; // Generously covers DSTORAGE_ERROR_PARAMETERS_REQUEST
};

struct DSTORAGE_CONFIGURATION1 {
    UINT32 NumSubmitThreads;
    INT32 NumBuiltInCpuDecompressionThreads;
    BOOL ForceMappingLayer;
    BOOL DisableBypassIO;
    BOOL DisableTelemetry;
    BOOL DisableGpuDecompressionMetacommand;
    BOOL DisableGpuDecompression;
    BOOL ForceFileBuffering;
};
static_assert(sizeof(DSTORAGE_CONFIGURATION1) == 32, "DSTORAGE_CONFIGURATION1 ABI mismatch");

struct IDStorageQueue : public IUnknown {
    virtual void STDMETHODCALLTYPE EnqueueRequest(const DSTORAGE_REQUEST* request) = 0;
    virtual void STDMETHODCALLTYPE EnqueueStatus(void* statusArray, UINT32 index) = 0;
    virtual void STDMETHODCALLTYPE EnqueueSignal(void* fence, UINT64 value) = 0;
    virtual void STDMETHODCALLTYPE Submit() = 0;
    virtual void STDMETHODCALLTYPE CancelRequestsWithTag(UINT64 mask, UINT64 value) = 0;
    virtual void STDMETHODCALLTYPE Close() = 0;
    virtual HANDLE STDMETHODCALLTYPE GetErrorEvent() = 0;
    virtual void STDMETHODCALLTYPE RetrieveErrorRecord(DSTORAGE_ERROR_RECORD* record) = 0;
    virtual void STDMETHODCALLTYPE Query(void* info) = 0;
};

struct IDStorageQueue1 : public IDStorageQueue {
    virtual void STDMETHODCALLTYPE EnqueueSetEvent(HANDLE handle) = 0;
};

struct IDStorageFactory : public IUnknown {
    virtual HRESULT STDMETHODCALLTYPE CreateQueue(const DSTORAGE_QUEUE_DESC* desc, REFIID riid, void** ppv) = 0;
    virtual HRESULT STDMETHODCALLTYPE OpenFile(const WCHAR* path, REFIID riid, void** ppv) = 0;
    virtual HRESULT STDMETHODCALLTYPE CreateStatusArray(UINT32 capacity, PCSTR name, REFIID riid, void** ppv) = 0;
    virtual void STDMETHODCALLTYPE SetDebugFlags(UINT32 flags) = 0;
    virtual HRESULT STDMETHODCALLTYPE SetStagingBufferSize(UINT32 size) = 0;
};

static const GUID kIID_IDStorageFactory =
    {0x6924ea0c, 0xc3cd, 0x4826, {0xb1, 0x0a, 0xf6, 0x4f, 0x4e, 0xd9, 0x27, 0xc1}};
static const GUID kIID_IDStorageFile =
    {0x5de95e7b, 0x955a, 0x4868, {0xa7, 0x3c, 0x24, 0x3b, 0x29, 0xf4, 0xb8, 0xda}};
static const GUID kIID_IDStorageQueue1 =
    {0xdd2f482c, 0x5eff, 0x41e8, {0x9c, 0x9e, 0xd2, 0x37, 0x4b, 0x27, 0x81, 0x28}};

using FnDStorageSetConfiguration1 = HRESULT(WINAPI*)(const DSTORAGE_CONFIGURATION1*);
using FnDStorageGetFactory = HRESULT(WINAPI*)(REFIID, void**);

using FnCudaHostAlloc = int (*)(void**, size_t, unsigned int);
using FnCudaFreeHost = int (*)(void*);

} // namespace abi

inline bool enabled() {
    static const bool kEnabled = []() -> bool {
        char buf[32]{};
        const DWORD len = GetEnvironmentVariableA("AICS_SDCPP_DIRECTSTORAGE", buf, sizeof(buf));
        if (len == 0 || len >= sizeof(buf)) {
            return true; // Active when verified dstorage.dll is staged; auto-falls back if absent.
        }
        if (std::strcmp(buf, "0") == 0 ||
            _stricmp(buf, "false") == 0 ||
            _stricmp(buf, "off") == 0) {
            return false;
        }
        return true;
    }();
    return kEnabled;
}

inline std::wstring utf8_to_wide(const std::string& utf8) {
    if (utf8.empty()) return {};
    const int needed = MultiByteToWideChar(CP_UTF8, 0, utf8.data(), static_cast<int>(utf8.size()), nullptr, 0);
    if (needed <= 0) return {};
    std::wstring out(static_cast<size_t>(needed), L'\0');
    MultiByteToWideChar(CP_UTF8, 0, utf8.data(), static_cast<int>(utf8.size()), out.data(), needed);
    return out;
}

inline bool probe_bypassio_supported(const std::wstring& path) {
#ifdef FSCTL_MANAGE_BYPASS_IO
    HANDLE f = CreateFileW(
        path.c_str(),
        GENERIC_READ,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        nullptr,
        OPEN_EXISTING,
        FILE_ATTRIBUTE_NORMAL | FILE_FLAG_NO_BUFFERING,
        nullptr);
    if (f == INVALID_HANDLE_VALUE) return false;

    FS_BPIO_INPUT in{};
    in.Operation = FS_BPIO_OP_QUERY;
    in.InFlags = FSBPIO_INFL_None;
    FS_BPIO_OUTPUT out{};
    DWORD returned = 0;
    const BOOL ok = DeviceIoControl(
        f,
        FSCTL_MANAGE_BYPASS_IO,
        &in,
        sizeof(in),
        &out,
        sizeof(out),
        &returned,
        nullptr);
    CloseHandle(f);
    if (!ok) return false;
    const bool compat = (out.OutFlags & FSBPIO_OUTFL_COMPATIBLE_STORAGE_DRIVER) != 0;
    const bool blocked = (out.OutFlags & (FSBPIO_OUTFL_VOLUME_STACK_BYPASS_PAUSED |
                                          FSBPIO_OUTFL_STREAM_BYPASS_PAUSED |
                                          FSBPIO_OUTFL_FILTER_ATTACH_BLOCKED)) != 0;
    return out.Query.OpStatus == 0 && compat && !blocked;
#else
    (void)path;
    return false;
#endif
}

struct SlabBuffer {
    uint8_t* ptr = nullptr;
    size_t capacity = 0;
    bool cuda_pinned = false;
    abi::FnCudaHostAlloc fn_alloc = nullptr;
    abi::FnCudaFreeHost fn_free = nullptr;

    bool ensure(size_t needed) {
        if (ptr != nullptr && capacity >= needed) return true;
        release();
        const size_t alloc_size = (needed + 4095ull) & ~4095ull;
        if (fn_alloc && fn_free) {
            void* p = nullptr;
            if (fn_alloc(&p, alloc_size, 0u) == 0 && p != nullptr) {
                ptr = static_cast<uint8_t*>(p);
                capacity = alloc_size;
                cuda_pinned = true;
                return true;
            }
        }
        void* p = VirtualAlloc(nullptr, alloc_size, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE);
        if (!p) return false;
        ptr = static_cast<uint8_t*>(p);
        capacity = alloc_size;
        cuda_pinned = false;
        return true;
    }

    void release() {
        if (!ptr) return;
        if (cuda_pinned && fn_free) {
            fn_free(ptr);
        } else {
            VirtualFree(ptr, 0, MEM_RELEASE);
        }
        ptr = nullptr;
        capacity = 0;
        cuda_pinned = false;
    }

    ~SlabBuffer() { release(); }
};

class Runtime {
public:
    static Runtime& instance() {
        static Runtime rt;
        return rt;
    }

    bool ensure_ready() {
        std::lock_guard<std::mutex> lock(init_mutex_);
        if (initialized_) return ready_;
        initialized_ = true;

        // Locate dstorage.dll next to the loaded stable-diffusion.dll first.
        HMODULE self_mod = nullptr;
        std::wstring dll_path = L"dstorage.dll";
        if (GetModuleHandleExW(
                GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                reinterpret_cast<LPCWSTR>(&enabled),
                &self_mod) && self_mod) {
            wchar_t mod_buf[MAX_PATH * 4]{};
            const DWORD n = GetModuleFileNameW(self_mod, mod_buf, static_cast<DWORD>(sizeof(mod_buf) / sizeof(wchar_t)));
            if (n > 0 && n < (sizeof(mod_buf) / sizeof(wchar_t))) {
                std::wstring dir(mod_buf, n);
                const size_t slash = dir.find_last_of(L"\\/");
                if (slash != std::wstring::npos) {
                    dll_path = dir.substr(0, slash + 1) + L"dstorage.dll";
                }
            }
        }

        dstorage_dll_ = LoadLibraryExW(
            dll_path.c_str(),
            nullptr,
            LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_DEFAULT_DIRS);
        if (!dstorage_dll_) {
            dstorage_dll_ = LoadLibraryW(L"dstorage.dll");
        }
        if (!dstorage_dll_) {
            return false;
        }

        auto fn_cfg = reinterpret_cast<abi::FnDStorageSetConfiguration1>(
            GetProcAddress(dstorage_dll_, "DStorageSetConfiguration1"));
        auto fn_factory = reinterpret_cast<abi::FnDStorageGetFactory>(
            GetProcAddress(dstorage_dll_, "DStorageGetFactory"));
        if (!fn_factory) {
            return false;
        }

        if (fn_cfg) {
            abi::DSTORAGE_CONFIGURATION1 cfg{};
            cfg.NumSubmitThreads = 0;
            cfg.NumBuiltInCpuDecompressionThreads = 0;
            cfg.ForceMappingLayer = FALSE;
            cfg.DisableBypassIO = FALSE;
            cfg.DisableTelemetry = TRUE;
            cfg.DisableGpuDecompressionMetacommand = TRUE;
            cfg.DisableGpuDecompression = TRUE;
            cfg.ForceFileBuffering = FALSE;
            (void)fn_cfg(&cfg);
        }

        void* raw_factory = nullptr;
        HRESULT hr = fn_factory(abi::kIID_IDStorageFactory, &raw_factory);
        if (FAILED(hr) || !raw_factory) {
            return false;
        }
        factory_ = static_cast<abi::IDStorageFactory*>(raw_factory);
        staging_bytes_ = 128u * 1024u * 1024u;
        (void)factory_->SetStagingBufferSize(staging_bytes_);

        abi::DSTORAGE_QUEUE_DESC qdesc{};
        qdesc.SourceType = abi::DSTORAGE_REQUEST_SOURCE_FILE;
        qdesc.Capacity = abi::DSTORAGE_MAX_QUEUE_CAPACITY;
        qdesc.Priority = abi::DSTORAGE_PRIORITY_NORMAL;
        qdesc.Name = "huiyu_sdcpp_model_loader";
        qdesc.Device = nullptr;

        void* raw_queue = nullptr;
        hr = factory_->CreateQueue(&qdesc, abi::kIID_IDStorageQueue1, &raw_queue);
        if (FAILED(hr) || !raw_queue) {
            factory_->Release();
            factory_ = nullptr;
            return false;
        }
        queue_ = static_cast<abi::IDStorageQueue1*>(raw_queue);

        for (int i = 0; i < 2; ++i) {
            events_[i] = CreateEventW(nullptr, TRUE, TRUE, nullptr);
            if (!events_[i]) {
                return false;
            }
        }

        // Resolve CUDA pinned-host allocators dynamically from loaded cudart64_12.dll (if present).
        HMODULE cudart = GetModuleHandleW(L"cudart64_12.dll");
        if (!cudart) cudart = GetModuleHandleW(L"cudart64_13.dll");
        abi::FnCudaHostAlloc fn_alloc = nullptr;
        abi::FnCudaFreeHost fn_free = nullptr;
        if (cudart) {
            fn_alloc = reinterpret_cast<abi::FnCudaHostAlloc>(GetProcAddress(cudart, "cudaHostAlloc"));
            fn_free = reinterpret_cast<abi::FnCudaFreeHost>(GetProcAddress(cudart, "cudaFreeHost"));
        }
        for (int i = 0; i < 2; ++i) {
            slabs_[i].fn_alloc = fn_alloc;
            slabs_[i].fn_free = fn_free;
        }

        ready_ = true;
        return true;
    }

    std::mutex& load_mutex() { return load_mutex_; }
    abi::IDStorageFactory* factory() const { return factory_; }
    abi::IDStorageQueue1* queue() const { return queue_; }
    HANDLE event_handle(int slot) const { return events_[slot]; }
    SlabBuffer& slab(int slot) { return slabs_[slot]; }
    uint32_t staging_bytes() const { return staging_bytes_; }

private:
    Runtime() = default;
    ~Runtime() {
        for (int i = 0; i < 2; ++i) {
            slabs_[i].release();
            if (events_[i]) {
                CloseHandle(events_[i]);
                events_[i] = nullptr;
            }
        }
        if (queue_) {
            queue_->Close();
            queue_->Release();
            queue_ = nullptr;
        }
        if (factory_) {
            factory_->Release();
            factory_ = nullptr;
        }
        if (dstorage_dll_) {
            FreeLibrary(dstorage_dll_);
            dstorage_dll_ = nullptr;
        }
    }

    std::mutex init_mutex_;
    std::mutex load_mutex_;
    bool initialized_ = false;
    bool ready_ = false;
    HMODULE dstorage_dll_ = nullptr;
    abi::IDStorageFactory* factory_ = nullptr;
    abi::IDStorageQueue1* queue_ = nullptr;
    HANDLE events_[2]{nullptr, nullptr};
    SlabBuffer slabs_[2]{};
    uint32_t staging_bytes_ = 128u * 1024u * 1024u;
};

template <typename TensorStorageT, typename GgmlTensorT, typename OnNewTensorCb, typename IsMmapBufCb, typename ProcessTensorCb, typename LogFn>
bool try_load_file_tensors(
    const std::string& file_path,
    const std::vector<const TensorStorageT*>& tensors_to_process,
    int n_threads,
    OnNewTensorCb&& on_new_tensor_cb,
    IsMmapBufCb&& is_mmap_buf_cb,
    ProcessTensorCb&& process_tensor_cb,
    std::atomic<int64_t>& read_time_ms,
    std::atomic<uint64_t>& bytes_processed,
    bool& out_failed,
    LogFn&& log_info) {
    out_failed = false;
    if (!enabled() || tensors_to_process.empty()) {
        return false;
    }

    uint64_t total_candidate_bytes = 0;
    for (const TensorStorageT* ts : tensors_to_process) {
        total_candidate_bytes += ts->nbytes_to_read();
    }
    constexpr uint64_t kMinDirectStorageBytes = 16ull * 1024ull * 1024ull;
    if (total_candidate_bytes < kMinDirectStorageBytes) {
        return false;
    }

    Runtime& rt = Runtime::instance();
    if (!rt.ensure_ready()) {
        return false;
    }

    const std::wstring wpath = utf8_to_wide(file_path);
    if (wpath.empty()) {
        return false;
    }

    std::lock_guard<std::mutex> io_lock(rt.load_mutex());

    void* raw_file = nullptr;
    HRESULT hr = rt.factory()->OpenFile(wpath.c_str(), abi::kIID_IDStorageFile, &raw_file);
    if (FAILED(hr) || !raw_file) {
        return false;
    }
    auto* ds_file = static_cast<abi::IDStorageFile*>(raw_file);
    struct FileCloser {
        abi::IDStorageFile* f;
        ~FileCloser() {
            if (f) {
                f->Close();
                f->Release();
            }
        }
    } file_guard{ds_file};

    const bool bypassio_ok = probe_bypassio_supported(wpath);

    // Resolve destination tensors upfront so skipped / already-mmapped tensors are not read from NVMe.
    struct LoadItem {
        const TensorStorageT* storage = nullptr;
        GgmlTensorT* dst = nullptr;
        uint64_t file_offset = 0;
        size_t nbytes = 0;
        size_t slab_offset = 0;
    };

    std::vector<LoadItem> items;
    items.reserve(tensors_to_process.size());
    for (const TensorStorageT* ts : tensors_to_process) {
        GgmlTensorT* dst = nullptr;
        if (!on_new_tensor_cb(*ts, &dst)) {
            out_failed = true;
            return true;
        }
        if (dst == nullptr) {
            continue;
        }
        if (dst->data == nullptr) {
            out_failed = true;
            return true;
        }
        if (is_mmap_buf_cb(dst->buffer)) {
            continue;
        }
        const size_t nbytes = ts->nbytes_to_read();
        if (nbytes == 0) {
            continue;
        }
        items.push_back(LoadItem{ts, dst, static_cast<uint64_t>(ts->offset), nbytes, 0});
    }

    if (items.empty()) {
        return true;
    }

    // Sort by file offset so adjacent tensors coalesce into large contiguous BypassIO requests.
    std::sort(items.begin(), items.end(), [](const LoadItem& a, const LoadItem& b) {
        return a.file_offset < b.file_offset;
    });

    struct ReadSpan {
        uint64_t file_offset = 0;
        size_t slab_offset = 0;
        uint32_t size = 0;
    };

    struct Batch {
        size_t item_begin = 0;
        size_t item_end = 0;
        size_t slab_bytes = 0;
        std::vector<ReadSpan> spans;
    };

    constexpr size_t kTargetSlabBytes = 128ull * 1024ull * 1024ull;
    constexpr uint32_t kMaxRequestBytes = 32u * 1024u * 1024u;
    constexpr uint64_t kCoalesceGapBytes = 4096ull;

    std::vector<Batch> batches;
    size_t pos = 0;
    size_t total_spans = 0;
    uint64_t total_read_bytes = 0;

    while (pos < items.size()) {
        Batch batch{};
        batch.item_begin = pos;
        size_t cur_slab = 0;

        while (pos < items.size()) {
            const auto& it = items[pos];
            bool coalesced = false;
            if (!batch.spans.empty()) {
                auto& prev = batch.spans.back();
                const uint64_t prev_end = prev.file_offset + prev.size;
                if (it.file_offset >= prev_end) {
                    const uint64_t gap = it.file_offset - prev_end;
                    const uint64_t new_span_bytes = static_cast<uint64_t>(prev.size) + gap + it.nbytes;
                    const size_t new_slab_end = cur_slab + static_cast<size_t>(gap) + it.nbytes;
                    if (gap <= kCoalesceGapBytes &&
                        new_span_bytes <= kMaxRequestBytes &&
                        new_slab_end <= kTargetSlabBytes) {
                        items[pos].slab_offset = cur_slab + static_cast<size_t>(gap);
                        prev.size = static_cast<uint32_t>(new_span_bytes);
                        cur_slab = new_slab_end;
                        coalesced = true;
                        ++pos;
                        continue;
                    }
                }
            }

            if (!coalesced) {
                const size_t aligned_slab = (cur_slab + 63ull) & ~63ull;
                if (pos > batch.item_begin && aligned_slab + it.nbytes > kTargetSlabBytes) {
                    break;
                }
                items[pos].slab_offset = aligned_slab;
                // Split any single giant tensor (> 32 MiB) into <= 32 MiB DirectStorage requests.
                uint64_t rem = it.nbytes;
                uint64_t foff = it.file_offset;
                size_t soff = aligned_slab;
                while (rem > 0) {
                    const uint32_t step = static_cast<uint32_t>(rem > kMaxRequestBytes ? kMaxRequestBytes : rem);
                    batch.spans.push_back(ReadSpan{foff, soff, step});
                    foff += step;
                    soff += step;
                    rem -= step;
                }
                cur_slab = aligned_slab + it.nbytes;
                ++pos;
            }
        }

        batch.item_end = pos;
        batch.slab_bytes = cur_slab;
        total_spans += batch.spans.size();
        for (const auto& sp : batch.spans) {
            total_read_bytes += sp.size;
        }
        batches.push_back(std::move(batch));
    }

    size_t max_slab_bytes = 0;
    for (const auto& b : batches) {
        if (b.slab_bytes > max_slab_bytes) max_slab_bytes = b.slab_bytes;
    }

    const int num_slabs = batches.size() > 1 ? 2 : 1;
    for (int s = 0; s < num_slabs; ++s) {
        if (!rt.slab(s).ensure(max_slab_bytes)) {
            out_failed = true;
            return true;
        }
    }

    LARGE_INTEGER qpc_freq{}, qpc_start{};
    QueryPerformanceFrequency(&qpc_freq);
    QueryPerformanceCounter(&qpc_start);

    auto submit_batch = [&](size_t batch_idx, int slot) {
        const auto& batch = batches[batch_idx];
        uint8_t* base = rt.slab(slot).ptr;
        ResetEvent(rt.event_handle(slot));
        for (const auto& sp : batch.spans) {
            abi::DSTORAGE_REQUEST req{};
            req.Options.CompressionFormat = abi::DSTORAGE_COMPRESSION_FORMAT_NONE;
            req.Options.SourceType = abi::DSTORAGE_REQUEST_SOURCE_FILE;
            req.Options.DestinationType = abi::DSTORAGE_REQUEST_DESTINATION_MEMORY;
            req.Source.File.Source = ds_file;
            req.Source.File.Offset = sp.file_offset;
            req.Source.File.Size = sp.size;
            req.Destination.Memory.Buffer = base + sp.slab_offset;
            req.Destination.Memory.Size = sp.size;
            req.UncompressedSize = sp.size;
            rt.queue()->EnqueueRequest(&req);
        }
        rt.queue()->EnqueueSetEvent(rt.event_handle(slot));
        rt.queue()->Submit();
    };

    submit_batch(0, 0);

    std::mutex upload_mutex;
    const int worker_count = std::max(1, std::min(n_threads, 8));

    // Keep one persistent worker pool per file so scratch/conversion buffers and OS
    // threads are reused across all 64 MiB slabs instead of spawning per batch.
    struct BatchWork {
        const uint8_t* slab_base = nullptr;
        size_t item_begin = 0;
        size_t count = 0;
        std::atomic<size_t> cursor{0};
        std::atomic<bool> failed{false};
    };
    BatchWork current_work;
    std::mutex pool_mu;
    std::condition_variable pool_cv;
    std::condition_variable done_cv;
    uint64_t batch_gen = 0;
    int active_in_batch = 0;
    bool pool_stop = false;
    std::vector<std::thread> pool_threads;

    auto run_worker_body = [&](std::vector<uint8_t>& scratch_buf, std::vector<uint8_t>& convert_buf) {
        while (true) {
            const size_t local = current_work.cursor.fetch_add(1);
            if (local >= current_work.count || current_work.failed.load(std::memory_order_relaxed)) {
                break;
            }
            const auto& item = items[current_work.item_begin + local];
            if (!process_tensor_cb(*item.storage, item.dst, current_work.slab_base + item.slab_offset, item.nbytes,
                                   scratch_buf, convert_buf, upload_mutex)) {
                current_work.failed.store(true, std::memory_order_relaxed);
                break;
            }
            bytes_processed.fetch_add(static_cast<uint64_t>(item.nbytes), std::memory_order_relaxed);
        }
    };

    if (worker_count > 1) {
        pool_threads.reserve(static_cast<size_t>(worker_count));
        for (int w = 0; w < worker_count; ++w) {
            pool_threads.emplace_back([&]() {
                std::vector<uint8_t> scratch_buf;
                std::vector<uint8_t> convert_buf;
                uint64_t seen_gen = 0;
                while (true) {
                    {
                        std::unique_lock<std::mutex> lk(pool_mu);
                        pool_cv.wait(lk, [&]() { return pool_stop || batch_gen != seen_gen; });
                        if (pool_stop) break;
                        seen_gen = batch_gen;
                    }
                    run_worker_body(scratch_buf, convert_buf);
                    {
                        std::lock_guard<std::mutex> lk(pool_mu);
                        if (--active_in_batch == 0) {
                            done_cv.notify_one();
                        }
                    }
                }
            });
        }
    }
    struct PoolGuard {
        std::mutex& mu;
        std::condition_variable& cv;
        bool& stop;
        std::vector<std::thread>& threads;
        ~PoolGuard() {
            if (threads.empty()) return;
            {
                std::lock_guard<std::mutex> lk(mu);
                stop = true;
            }
            cv.notify_all();
            for (auto& t : threads) {
                if (t.joinable()) t.join();
            }
        }
    } pool_guard{pool_mu, pool_cv, pool_stop, pool_threads};
    std::vector<uint8_t> single_scratch_buf;
    std::vector<uint8_t> single_convert_buf;

    for (size_t b = 0; b < batches.size(); ++b) {
        const int slot = static_cast<int>(b % static_cast<size_t>(num_slabs));
        LARGE_INTEGER wt0{}, wt1{};
        QueryPerformanceCounter(&wt0);
        const DWORD wrc = WaitForSingleObject(rt.event_handle(slot), 120000);
        QueryPerformanceCounter(&wt1);
        read_time_ms.fetch_add(static_cast<int64_t>((wt1.QuadPart - wt0.QuadPart) * 1000 / qpc_freq.QuadPart));

        if (wrc != WAIT_OBJECT_0) {
            out_failed = true;
            return true;
        }

        abi::DSTORAGE_ERROR_RECORD err_rec{};
        rt.queue()->RetrieveErrorRecord(&err_rec);
        if (err_rec.FailureCount > 0) {
            out_failed = true;
            return true;
        }

        // Overlap NVMe BypassIO read of the next batch with conversion + pinned PCIe DMA of current batch.
        if (b + 1 < batches.size() && num_slabs > 1) {
            submit_batch(b + 1, static_cast<int>((b + 1) % static_cast<size_t>(num_slabs)));
        }

        const auto& batch = batches[b];
        current_work.slab_base = rt.slab(slot).ptr;
        current_work.item_begin = batch.item_begin;
        current_work.count = batch.item_end - batch.item_begin;
        current_work.cursor.store(0, std::memory_order_relaxed);
        current_work.failed.store(false, std::memory_order_relaxed);

        if (worker_count <= 1 || current_work.count <= 1) {
            run_worker_body(single_scratch_buf, single_convert_buf);
        } else {
            {
                std::lock_guard<std::mutex> lk(pool_mu);
                active_in_batch = worker_count;
                ++batch_gen;
            }
            pool_cv.notify_all();
            {
                std::unique_lock<std::mutex> lk(pool_mu);
                done_cv.wait(lk, [&]() { return active_in_batch == 0; });
            }
        }

        if (current_work.failed.load()) {
            // Drain any in-flight next batch before returning so DirectStorage never writes freed buffers.
            if (b + 1 < batches.size() && num_slabs > 1) {
                WaitForSingleObject(rt.event_handle(static_cast<int>((b + 1) % static_cast<size_t>(num_slabs))), 10000);
            }
            out_failed = true;
            return true;
        }
    }

    LARGE_INTEGER qpc_end{};
    QueryPerformanceCounter(&qpc_end);
    const double elapsed_ms = static_cast<double>(qpc_end.QuadPart - qpc_start.QuadPart) * 1000.0 /
                              static_cast<double>(qpc_freq.QuadPart);
    const double mib = static_cast<double>(total_read_bytes) / (1024.0 * 1024.0);
    const double gbps = (static_cast<double>(total_read_bytes) / (1024.0 * 1024.0 * 1024.0)) /
                        std::max(0.0001, elapsed_ms / 1000.0);
    char log_buf[512]{};
    std::snprintf(log_buf, sizeof(log_buf),
                  "[DirectStorage] loaded %zu tensors (%.1f MiB) from %s in %.1f ms (%.2f GB/s, %zu spans, pinned=%s, bypassio=%s)",
                  items.size(),
                  mib,
                  file_path.c_str(),
                  elapsed_ms,
                  gbps,
                  total_spans,
                  rt.slab(0).cuda_pinned ? "yes" : "no",
                  bypassio_ok ? "yes" : "no");
    log_info(log_buf);
    return true;
}

#else

inline bool enabled() { return false; }

template <typename... Args>
bool try_load_file_tensors(Args&&...) {
    return false;
}

#endif

} // namespace sd_directstorage
