// Windows isolated sd.cpp worker transport (Named Pipe + Pagefile SHM + Win32 Job Object)
// and pinned stable-diffusion.dll C ABI bridge (zero C->Blood callbacks).

#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>

#ifndef LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR
#define LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR 0x00000100
#endif
#ifndef LOAD_LIBRARY_SEARCH_SYSTEM32
#define LOAD_LIBRARY_SEARCH_SYSTEM32 0x00000800
#endif
#ifndef PIPE_REJECT_REMOTE_CLIENTS
#define PIPE_REJECT_REMOTE_CLIENTS 0x00000008
#endif

#define MAX_CONTROL_FRAME (4u * 1024u * 1024u)
#define SHM_HEADER_BYTES 16u
#define SD_STATUS_OK 0
#define SD_STATUS_CANCELLED 10
#define SD_CANCEL_ALL 0
#define SD_CANCEL_RESET 2
#define ACTIVE_CANCEL_RETRY_MS 12u

static void copy_err(const char *msg, uint8_t *dst, int32_t cap) {
    if (dst == NULL || cap <= 0 || msg == NULL) {
        return;
    }
    size_t n = strlen(msg);
    if (n >= (size_t)cap) {
        n = (size_t)cap - 1;
    }
    memcpy(dst, msg, n);
    dst[n] = '\0';
}

static void normalize_slashes(char *buf) {
    for (char *p = buf; *p != '\0'; ++p) {
        if (*p == '/') {
            *p = '\\';
        }
    }
}

// --- Pagefile-backed Shared Memory + Atomic Cancel Word + Cross-Process QPC Header ---

typedef struct {
    volatile LONG cancel_flag;
    LONG _pad;
    volatile LONG64 cancel_req_qpc;
} ShmHeader;

typedef struct {
    HANDLE mapping;
    HANDLE cancel_event;
    void *view;
    uint64_t pixel_capacity;
    uint64_t total_size;
} HuiyuShmSlot;

int32_t huiyu_sd_shm_create(
    const char *map_name,
    const char *ev_name,
    uint64_t pixel_bytes,
    uint64_t *out_handle
) {
    if (map_name == NULL || ev_name == NULL || out_handle == NULL || pixel_bytes == 0) {
        return -1;
    }
    *out_handle = 0;
    uint64_t total = pixel_bytes + (uint64_t)SHM_HEADER_BYTES;
    DWORD hi = (DWORD)(total >> 32);
    DWORD lo = (DWORD)(total & 0xFFFFFFFFULL);

    HANDLE map = CreateFileMappingA(INVALID_HANDLE_VALUE, NULL, PAGE_READWRITE, hi, lo, map_name);
    if (map == NULL) {
        return -2;
    }
    if (GetLastError() == ERROR_ALREADY_EXISTS) {
        CloseHandle(map);
        return -3;
    }

    void *view = MapViewOfFile(map, FILE_MAP_ALL_ACCESS, 0, 0, (SIZE_T)total);
    if (view == NULL) {
        CloseHandle(map);
        return -4;
    }

    HANDLE ev = CreateEventA(NULL, TRUE, FALSE, ev_name);
    if (ev == NULL) {
        UnmapViewOfFile(view);
        CloseHandle(map);
        return -5;
    }
    if (GetLastError() == ERROR_ALREADY_EXISTS) {
        CloseHandle(ev);
        UnmapViewOfFile(view);
        CloseHandle(map);
        return -6;
    }

    ShmHeader *hdr = (ShmHeader *)view;
    hdr->cancel_flag = 0;
    hdr->_pad = 0;
    hdr->cancel_req_qpc = 0;

    HuiyuShmSlot *slot = (HuiyuShmSlot *)calloc(1, sizeof(HuiyuShmSlot));
    if (slot == NULL) {
        CloseHandle(ev);
        UnmapViewOfFile(view);
        CloseHandle(map);
        return -7;
    }
    slot->mapping = map;
    slot->cancel_event = ev;
    slot->view = view;
    slot->pixel_capacity = pixel_bytes;
    slot->total_size = total;
    *out_handle = (uint64_t)(uintptr_t)slot;
    return 0;
}

int32_t huiyu_sd_shm_open(
    const char *map_name,
    const char *ev_name,
    uint64_t pixel_bytes,
    uint64_t *out_handle
) {
    if (map_name == NULL || ev_name == NULL || out_handle == NULL || pixel_bytes == 0) {
        return -1;
    }
    *out_handle = 0;
    uint64_t total = pixel_bytes + (uint64_t)SHM_HEADER_BYTES;

    HANDLE map = OpenFileMappingA(FILE_MAP_ALL_ACCESS, FALSE, map_name);
    if (map == NULL) {
        return -2;
    }
    void *view = MapViewOfFile(map, FILE_MAP_ALL_ACCESS, 0, 0, (SIZE_T)total);
    if (view == NULL) {
        CloseHandle(map);
        return -3;
    }
    HANDLE ev = OpenEventA(EVENT_MODIFY_STATE | SYNCHRONIZE, FALSE, ev_name);
    if (ev == NULL) {
        UnmapViewOfFile(view);
        CloseHandle(map);
        return -4;
    }
    HuiyuShmSlot *slot = (HuiyuShmSlot *)calloc(1, sizeof(HuiyuShmSlot));
    if (slot == NULL) {
        CloseHandle(ev);
        UnmapViewOfFile(view);
        CloseHandle(map);
        return -5;
    }
    slot->mapping = map;
    slot->cancel_event = ev;
    slot->view = view;
    slot->pixel_capacity = pixel_bytes;
    slot->total_size = total;
    *out_handle = (uint64_t)(uintptr_t)slot;
    return 0;
}

int32_t huiyu_sd_shm_reset_cancel(uint64_t handle) {
    if (handle == 0) {
        return -1;
    }
    HuiyuShmSlot *slot = (HuiyuShmSlot *)(uintptr_t)handle;
    ShmHeader *hdr = (ShmHeader *)slot->view;
    InterlockedExchange(&hdr->cancel_flag, 0);
    InterlockedExchange64(&hdr->cancel_req_qpc, 0);
    ResetEvent(slot->cancel_event);
    return 0;
}

int32_t huiyu_sd_shm_signal_cancel(uint64_t handle) {
    if (handle == 0) {
        return -1;
    }
    HuiyuShmSlot *slot = (HuiyuShmSlot *)(uintptr_t)handle;
    ShmHeader *hdr = (ShmHeader *)slot->view;
    LARGE_INTEGER now;
    QueryPerformanceCounter(&now);
    InterlockedCompareExchange64(&hdr->cancel_req_qpc, now.QuadPart, 0);
    InterlockedExchange(&hdr->cancel_flag, 1);
    SetEvent(slot->cancel_event);
    return 0;
}

int32_t huiyu_sd_shm_is_cancelled(uint64_t handle) {
    if (handle == 0) {
        return 0;
    }
    HuiyuShmSlot *slot = (HuiyuShmSlot *)(uintptr_t)handle;
    ShmHeader *hdr = (ShmHeader *)slot->view;
    return InterlockedCompareExchange(&hdr->cancel_flag, 0, 0) != 0 ? 1 : 0;
}

int32_t huiyu_sd_shm_read_pixels(uint64_t handle, uint64_t offset, uint8_t *dst, uint64_t len) {
    if (handle == 0 || dst == NULL) {
        return -1;
    }
    HuiyuShmSlot *slot = (HuiyuShmSlot *)(uintptr_t)handle;
    if (offset > slot->pixel_capacity || len > slot->pixel_capacity - offset) {
        return -2;
    }
    if (len > 0) {
        const uint8_t *src = ((const uint8_t *)slot->view) + SHM_HEADER_BYTES + offset;
        memcpy(dst, src, (size_t)len);
    }
    return 0;
}

int32_t huiyu_sd_shm_write_pixels(uint64_t handle, uint64_t offset, const uint8_t *src, uint64_t len) {
    if (handle == 0 || src == NULL) {
        return -1;
    }
    HuiyuShmSlot *slot = (HuiyuShmSlot *)(uintptr_t)handle;
    if (offset > slot->pixel_capacity || len > slot->pixel_capacity - offset) {
        return -2;
    }
    if (len > 0) {
        uint8_t *dst = ((uint8_t *)slot->view) + SHM_HEADER_BYTES + offset;
        memcpy(dst, src, (size_t)len);
    }
    return 0;
}

int32_t huiyu_sd_shm_close(uint64_t handle) {
    if (handle == 0) {
        return 0;
    }
    HuiyuShmSlot *slot = (HuiyuShmSlot *)(uintptr_t)handle;
    if (slot->cancel_event != NULL) {
        CloseHandle(slot->cancel_event);
    }
    if (slot->view != NULL) {
        UnmapViewOfFile(slot->view);
    }
    if (slot->mapping != NULL) {
        CloseHandle(slot->mapping);
    }
    free(slot);
    return 0;
}

// --- Windows Named Pipe Transport (PID-verified) + Child Process with Kill-On-Close Job ---

typedef struct {
    HANDLE handle;
    CRITICAL_SECTION write_lock;
} HuiyuPipe;

static int write_exact(HANDLE h, const uint8_t *buf, uint32_t len) {
    uint32_t done = 0;
    while (done < len) {
        DWORD wrote = 0;
        if (!WriteFile(h, buf + done, (DWORD)(len - done), &wrote, NULL) || wrote == 0) {
            return -1;
        }
        done += (uint32_t)wrote;
    }
    return 0;
}

static int read_exact(HANDLE h, uint8_t *buf, uint32_t len) {
    uint32_t done = 0;
    while (done < len) {
        DWORD got = 0;
        if (!ReadFile(h, buf + done, (DWORD)(len - done), &got, NULL) || got == 0) {
            return -1;
        }
        done += (uint32_t)got;
    }
    return 0;
}

int32_t huiyu_sd_pipe_server_create(const char *pipe_name, uint64_t *out_pipe) {
    if (pipe_name == NULL || out_pipe == NULL) {
        return -1;
    }
    *out_pipe = 0;
    HANDLE h = CreateNamedPipeA(
        pipe_name,
        PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE,
        PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
        1,
        65536,
        65536,
        0,
        NULL
    );
    if (h == INVALID_HANDLE_VALUE) {
        return -2;
    }
    HuiyuPipe *p = (HuiyuPipe *)calloc(1, sizeof(HuiyuPipe));
    if (p == NULL) {
        CloseHandle(h);
        return -3;
    }
    p->handle = h;
    InitializeCriticalSection(&p->write_lock);
    *out_pipe = (uint64_t)(uintptr_t)p;
    return 0;
}

int32_t huiyu_sd_pipe_server_accept(uint64_t pipe_handle, uint32_t expected_pid) {
    if (pipe_handle == 0) {
        return -1;
    }
    HuiyuPipe *p = (HuiyuPipe *)(uintptr_t)pipe_handle;
    BOOL ok = ConnectNamedPipe(p->handle, NULL);
    if (!ok && GetLastError() != ERROR_PIPE_CONNECTED) {
        return -2;
    }
    if (expected_pid != 0) {
        ULONG client_pid = 0;
        if (!GetNamedPipeClientProcessId(p->handle, &client_pid) || client_pid != (ULONG)expected_pid) {
            DisconnectNamedPipe(p->handle);
            return -3;
        }
    }
    return 0;
}

int32_t huiyu_sd_pipe_client_connect(const char *pipe_name, uint64_t *out_pipe) {
    if (pipe_name == NULL || out_pipe == NULL) {
        return -1;
    }
    *out_pipe = 0;
    for (int attempt = 0; attempt < 60; ++attempt) {
        HANDLE h = CreateFileA(
            pipe_name,
            GENERIC_READ | GENERIC_WRITE,
            0,
            NULL,
            OPEN_EXISTING,
            0,
            NULL
        );
        if (h != INVALID_HANDLE_VALUE) {
            HuiyuPipe *p = (HuiyuPipe *)calloc(1, sizeof(HuiyuPipe));
            if (p == NULL) {
                CloseHandle(h);
                return -3;
            }
            p->handle = h;
            InitializeCriticalSection(&p->write_lock);
            *out_pipe = (uint64_t)(uintptr_t)p;
            return 0;
        }
        if (GetLastError() == ERROR_PIPE_BUSY) {
            WaitNamedPipeA(pipe_name, 50);
        } else {
            Sleep(25);
        }
    }
    return -2;
}

int32_t huiyu_sd_pipe_send_frame(uint64_t pipe_handle, const uint8_t *data, uint32_t len) {
    if (pipe_handle == 0 || len == 0 || len > MAX_CONTROL_FRAME || data == NULL) {
        return -1;
    }
    HuiyuPipe *p = (HuiyuPipe *)(uintptr_t)pipe_handle;
    uint8_t hdr[4];
    hdr[0] = (uint8_t)(len & 0xFFu);
    hdr[1] = (uint8_t)((len >> 8) & 0xFFu);
    hdr[2] = (uint8_t)((len >> 16) & 0xFFu);
    hdr[3] = (uint8_t)((len >> 24) & 0xFFu);

    EnterCriticalSection(&p->write_lock);
    int rc = write_exact(p->handle, hdr, 4);
    if (rc == 0) {
        rc = write_exact(p->handle, data, len);
    }
    LeaveCriticalSection(&p->write_lock);
    return rc == 0 ? 0 : -2;
}

int32_t huiyu_sd_pipe_recv_frame(uint64_t pipe_handle, uint8_t *dst, uint32_t cap, uint32_t *out_len) {
    if (pipe_handle == 0 || dst == NULL || out_len == NULL) {
        return -1;
    }
    *out_len = 0;
    HuiyuPipe *p = (HuiyuPipe *)(uintptr_t)pipe_handle;
    uint8_t hdr[4];
    if (read_exact(p->handle, hdr, 4) != 0) {
        return -2;
    }
    uint32_t len = (uint32_t)hdr[0]
        | ((uint32_t)hdr[1] << 8)
        | ((uint32_t)hdr[2] << 16)
        | ((uint32_t)hdr[3] << 24);
    if (len == 0 || len > MAX_CONTROL_FRAME || len > cap) {
        return -3;
    }
    if (read_exact(p->handle, dst, len) != 0) {
        return -4;
    }
    *out_len = len;
    return 0;
}

int32_t huiyu_sd_pipe_close(uint64_t pipe_handle) {
    if (pipe_handle == 0) {
        return 0;
    }
    HuiyuPipe *p = (HuiyuPipe *)(uintptr_t)pipe_handle;
    if (p->handle != NULL && p->handle != INVALID_HANDLE_VALUE) {
        CloseHandle(p->handle);
    }
    DeleteCriticalSection(&p->write_lock);
    free(p);
    return 0;
}

typedef struct {
    HANDLE process;
    HANDLE job;
    DWORD pid;
} HuiyuChildProc;

int32_t huiyu_sd_spawn_self_worker(
    const char *arg1,
    const char *arg2,
    uint64_t *out_proc,
    uint32_t *out_pid
) {
    if (arg1 == NULL || arg2 == NULL || out_proc == NULL || out_pid == NULL) {
        return -1;
    }
    *out_proc = 0;
    *out_pid = 0;

    char exe_path[MAX_PATH];
    DWORD n = GetModuleFileNameA(NULL, exe_path, MAX_PATH);
    if (n == 0 || n >= MAX_PATH) {
        return -2;
    }

    char cmdline[1024];
    int written = snprintf(cmdline, sizeof(cmdline), "\"%s\" %s %s", exe_path, arg1, arg2);
    if (written <= 0 || (size_t)written >= sizeof(cmdline)) {
        return -3;
    }

    // Clear GGML_BACKEND_PATH before creating child so ggml only loads pinned backends.
    SetEnvironmentVariableA("GGML_BACKEND_PATH", NULL);

    HANDLE job = CreateJobObjectA(NULL, NULL);
    if (job != NULL) {
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION jeli;
        memset(&jeli, 0, sizeof(jeli));
        jeli.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        SetInformationJobObject(job, JobObjectExtendedLimitInformation, &jeli, sizeof(jeli));
    }

    STARTUPINFOA si;
    PROCESS_INFORMATION pi;
    memset(&si, 0, sizeof(si));
    memset(&pi, 0, sizeof(pi));
    si.cb = sizeof(si);

    BOOL ok = CreateProcessA(
        exe_path,
        cmdline,
        NULL,
        NULL,
        FALSE,
        CREATE_SUSPENDED,
        NULL,
        NULL,
        &si,
        &pi
    );
    if (!ok) {
        if (job != NULL) {
            CloseHandle(job);
        }
        return -4;
    }

    if (job != NULL) {
        AssignProcessToJobObject(job, pi.hProcess);
    }
    ResumeThread(pi.hThread);
    CloseHandle(pi.hThread);

    HuiyuChildProc *cp = (HuiyuChildProc *)calloc(1, sizeof(HuiyuChildProc));
    if (cp == NULL) {
        TerminateProcess(pi.hProcess, 1);
        CloseHandle(pi.hProcess);
        if (job != NULL) {
            CloseHandle(job);
        }
        return -5;
    }
    cp->process = pi.hProcess;
    cp->job = job;
    cp->pid = pi.dwProcessId;
    *out_proc = (uint64_t)(uintptr_t)cp;
    *out_pid = (uint32_t)pi.dwProcessId;
    return 0;
}

int32_t huiyu_sd_child_close(uint64_t proc_handle, uint32_t graceful_wait_ms) {
    if (proc_handle == 0) {
        return 0;
    }
    HuiyuChildProc *cp = (HuiyuChildProc *)(uintptr_t)proc_handle;
    if (cp->process != NULL) {
        DWORD w = WaitForSingleObject(cp->process, (DWORD)graceful_wait_ms);
        if (w != WAIT_OBJECT_0) {
            TerminateProcess(cp->process, 0);
            WaitForSingleObject(cp->process, 3000);
        }
        CloseHandle(cp->process);
    }
    if (cp->job != NULL) {
        CloseHandle(cp->job);
    }
    free(cp);
    return 0;
}

// --- Pinned stable-diffusion.dll C ABI (loaded strictly inside isolated worker child) ---

typedef struct {
    const char *stage;
    const char *detail;
    const char *unit;
    int64_t completed;
    int64_t total;
    const void *data;
} SdProgress;

typedef struct {
    const char *mode;
    int32_t interval;
    bool denoised;
    bool noisy;
} SdPreview;

typedef struct {
    bool console;
    SdPreview preview;
} SdProgressOptions;

typedef void (*sd_progress_cb_fn)(const SdProgress *, void *);
typedef void *(*ggml_backend_load_fn)(const char *);

typedef struct {
    const char *(*sd_get_last_error)(void);
    void *(*sd_ctx_opt_create)(void);
    void *(*sd_img_gen_opt_create)(void);
    void (*sd_opt_free)(void *);
    int32_t (*sd_opt_set_string)(void *, const char *, const char *);
    int32_t (*sd_opt_set_bool)(void *, const char *, bool);
    int32_t (*sd_opt_set_int)(void *, const char *, int64_t);
    int32_t (*sd_opt_set_float)(void *, const char *, double);
    int32_t (*sd_opt_set_floats)(void *, const char *, const float *, size_t);
    int32_t (*sd_ctx_create)(const void *, void **);
    int32_t (*sd_ctx_set_progress_callback)(void *, sd_progress_cb_fn, void *, const SdProgressOptions *);
    void (*sd_ctx_free)(void *);
    int32_t (*sd_generate_image)(void *, const void *, void **);
    void (*sd_cancel_generation)(void *, int32_t);
    size_t (*sd_result_get_image_count)(const void *);
    const void *(*sd_result_get_image)(const void *, size_t);
    const char *(*sd_result_get_generation_info)(const void *, size_t);
    void (*sd_result_free)(void *);
    int32_t (*sd_tensor_type)(const void *);
    size_t (*sd_tensor_rank)(const void *);
    int64_t (*sd_tensor_dim)(const void *, size_t);
    size_t (*sd_tensor_byte_size)(const void *);
    const void *(*sd_tensor_data)(const void *);
} SdApi;

typedef struct {
    HMODULE ggml_dll;
    HMODULE cpu_dll;
    HMODULE accel_dll;
    HMODULE sd_dll;
    SdApi api;
    void *ctx;
} HuiyuSdCtx;

static HMODULE load_pinned_dll(const char *path) {
    char norm[MAX_PATH];
    snprintf(norm, sizeof(norm), "%s", path);
    normalize_slashes(norm);
    return LoadLibraryExA(norm, NULL, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32);
}

static int file_exists_a(const char *path) {
    DWORD attr = GetFileAttributesA(path);
    return attr != INVALID_FILE_ATTRIBUTES && (attr & FILE_ATTRIBUTE_DIRECTORY) == 0;
}

#define LOAD_SYM(dst, lib, name) \
    do { \
        *(void **)(&(dst)) = (void *)GetProcAddress((lib), (name)); \
        if ((dst) == NULL) { \
            copy_err("missing symbol: " name, err_buf, err_cap); \
            return -10; \
        } \
    } while (0)

static int load_sd_api(HMODULE lib, SdApi *api, uint8_t *err_buf, int32_t err_cap) {
    LOAD_SYM(api->sd_get_last_error, lib, "sd_get_last_error");
    LOAD_SYM(api->sd_ctx_opt_create, lib, "sd_ctx_opt_create");
    LOAD_SYM(api->sd_img_gen_opt_create, lib, "sd_img_gen_opt_create");
    LOAD_SYM(api->sd_opt_free, lib, "sd_opt_free");
    LOAD_SYM(api->sd_opt_set_string, lib, "sd_opt_set_string");
    LOAD_SYM(api->sd_opt_set_bool, lib, "sd_opt_set_bool");
    LOAD_SYM(api->sd_opt_set_int, lib, "sd_opt_set_int");
    LOAD_SYM(api->sd_opt_set_float, lib, "sd_opt_set_float");
    LOAD_SYM(api->sd_opt_set_floats, lib, "sd_opt_set_floats");
    LOAD_SYM(api->sd_ctx_create, lib, "sd_ctx_create");
    LOAD_SYM(api->sd_ctx_set_progress_callback, lib, "sd_ctx_set_progress_callback");
    LOAD_SYM(api->sd_ctx_free, lib, "sd_ctx_free");
    LOAD_SYM(api->sd_generate_image, lib, "sd_generate_image");
    LOAD_SYM(api->sd_cancel_generation, lib, "sd_cancel_generation");
    LOAD_SYM(api->sd_result_get_image_count, lib, "sd_result_get_image_count");
    LOAD_SYM(api->sd_result_get_image, lib, "sd_result_get_image");
    LOAD_SYM(api->sd_result_get_generation_info, lib, "sd_result_get_generation_info");
    LOAD_SYM(api->sd_result_free, lib, "sd_result_free");
    LOAD_SYM(api->sd_tensor_type, lib, "sd_tensor_type");
    LOAD_SYM(api->sd_tensor_rank, lib, "sd_tensor_rank");
    LOAD_SYM(api->sd_tensor_dim, lib, "sd_tensor_dim");
    LOAD_SYM(api->sd_tensor_byte_size, lib, "sd_tensor_byte_size");
    LOAD_SYM(api->sd_tensor_data, lib, "sd_tensor_data");
    return 0;
}

int32_t huiyu_sd_ctx_open(
    const char *runtime_dir,
    const char *backend,
    const char *diffusion_path,
    const char *llm_path,
    const char *vae_path,
    int32_t eager_load,
    int32_t cond_cache_size,
    uint64_t *out_ctx,
    uint8_t *err_buf,
    int32_t err_cap
) {
    if (runtime_dir == NULL || backend == NULL || diffusion_path == NULL ||
        llm_path == NULL || vae_path == NULL || out_ctx == NULL) {
        copy_err("null argument to huiyu_sd_ctx_open", err_buf, err_cap);
        return -1;
    }
    *out_ctx = 0;

    char path_ggml[MAX_PATH];
    char path_cpu[MAX_PATH];
    char path_accel[MAX_PATH];
    char path_sd[MAX_PATH];

    snprintf(path_ggml, sizeof(path_ggml), "%s\\ggml.dll", runtime_dir);
    normalize_slashes(path_ggml);
    snprintf(path_cpu, sizeof(path_cpu), "%s\\ggml-cpu-haswell.dll", runtime_dir);
    normalize_slashes(path_cpu);
    if (!file_exists_a(path_cpu)) {
        snprintf(path_cpu, sizeof(path_cpu), "%s\\ggml-cpu-x64.dll", runtime_dir);
        normalize_slashes(path_cpu);
    }
    const char *accel_name = strncmp(backend, "vulkan", 6) == 0 ? "ggml-vulkan.dll" : "ggml-cuda.dll";
    snprintf(path_accel, sizeof(path_accel), "%s\\%s", runtime_dir, accel_name);
    normalize_slashes(path_accel);
    snprintf(path_sd, sizeof(path_sd), "%s\\stable-diffusion.dll", runtime_dir);
    normalize_slashes(path_sd);

    HMODULE ggml = load_pinned_dll(path_ggml);
    if (ggml == NULL) {
        copy_err("failed to load ggml.dll", err_buf, err_cap);
        return -2;
    }
    ggml_backend_load_fn backend_load = (ggml_backend_load_fn)(void *)GetProcAddress(ggml, "ggml_backend_load");
    if (backend_load == NULL) {
        copy_err("missing ggml_backend_load", err_buf, err_cap);
        return -3;
    }

    HMODULE cpu_lib = load_pinned_dll(path_cpu);
    if (cpu_lib == NULL || backend_load(path_cpu) == NULL) {
        copy_err("failed to load/register ggml-cpu backend", err_buf, err_cap);
        return -4;
    }
    HMODULE accel_lib = load_pinned_dll(path_accel);
    if (accel_lib == NULL || backend_load(path_accel) == NULL) {
        copy_err("failed to load/register ggml-cuda backend", err_buf, err_cap);
        return -5;
    }

    HMODULE sd_lib = load_pinned_dll(path_sd);
    if (sd_lib == NULL) {
        copy_err("failed to load stable-diffusion.dll", err_buf, err_cap);
        return -6;
    }

    HuiyuSdCtx *wrap = (HuiyuSdCtx *)calloc(1, sizeof(HuiyuSdCtx));
    if (wrap == NULL) {
        return -7;
    }
    wrap->ggml_dll = ggml;
    wrap->cpu_dll = cpu_lib;
    wrap->accel_dll = accel_lib;
    wrap->sd_dll = sd_lib;

    if (load_sd_api(sd_lib, &wrap->api, err_buf, err_cap) != 0) {
        free(wrap);
        return -8;
    }

    void *opt = wrap->api.sd_ctx_opt_create();
    if (opt == NULL) {
        copy_err("sd_ctx_opt_create returned NULL", err_buf, err_cap);
        free(wrap);
        return -9;
    }

    int32_t st = 0;
    if (st == 0) st = wrap->api.sd_opt_set_string(opt, "backend", backend);
    if (st == 0) st = wrap->api.sd_opt_set_string(opt, "rng_type", "cpu");
    if (st == 0) st = wrap->api.sd_opt_set_string(opt, "flash_attn_mode", "on");
    if (st == 0) st = wrap->api.sd_opt_set_bool(opt, "enable_mmap", true);
    if (st == 0 && eager_load != 0) st = wrap->api.sd_opt_set_bool(opt, "eager_load", true);
    if (st == 0 && cond_cache_size > 0) {
        st = wrap->api.sd_opt_set_int(opt, "conditioning_cache_size", (int64_t)cond_cache_size);
    }
    if (st == 0) st = wrap->api.sd_opt_set_string(opt, "diffusion_model_path", diffusion_path);
    if (st == 0) st = wrap->api.sd_opt_set_string(opt, "llm_path", llm_path);
    if (st == 0) st = wrap->api.sd_opt_set_string(opt, "vae_path", vae_path);

    if (st != 0) {
        const char *msg = wrap->api.sd_get_last_error();
        copy_err(msg != NULL ? msg : "sd_opt_set failed", err_buf, err_cap);
        wrap->api.sd_opt_free(opt);
        free(wrap);
        return st;
    }

    void *ctx = NULL;
    st = wrap->api.sd_ctx_create(opt, &ctx);
    wrap->api.sd_opt_free(opt);
    if (st != 0 || ctx == NULL) {
        const char *msg = wrap->api.sd_get_last_error();
        copy_err(msg != NULL ? msg : "sd_ctx_create failed", err_buf, err_cap);
        free(wrap);
        return st != 0 ? st : -11;
    }

    wrap->ctx = ctx;
    *out_ctx = (uint64_t)(uintptr_t)wrap;
    return 0;
}

int32_t huiyu_sd_ctx_close(uint64_t ctx_handle) {
    if (ctx_handle == 0) {
        return 0;
    }
    HuiyuSdCtx *wrap = (HuiyuSdCtx *)(uintptr_t)ctx_handle;
    if (wrap->ctx != NULL && wrap->api.sd_ctx_free != NULL) {
        wrap->api.sd_ctx_free(wrap->ctx);
        wrap->ctx = NULL;
    }
    // Keep CUDA/ggml DLLs pinned until child process exit to avoid DllMain teardown deadlocks.
    free(wrap);
    return 0;
}

typedef struct {
    HuiyuSdCtx *wrap;
    HuiyuShmSlot *shm;
    HANDLE done_event;
} CancelWatcherCtx;

static DWORD WINAPI cancel_watcher_proc(LPVOID arg) {
    CancelWatcherCtx *w = (CancelWatcherCtx *)arg;
    HANDLE handles[2] = { w->shm->cancel_event, w->done_event };
    DWORD rc = WaitForMultipleObjects(2, handles, FALSE, INFINITE);
    if (rc == WAIT_OBJECT_0) {
        // Retry every 12 ms until done_event signals, matching runtime-rs deliver_cancel.
        while (WaitForSingleObject(w->done_event, 0) != WAIT_OBJECT_0) {
            w->wrap->api.sd_cancel_generation(w->wrap->ctx, SD_CANCEL_ALL);
            if (WaitForSingleObject(w->done_event, ACTIVE_CANCEL_RETRY_MS) == WAIT_OBJECT_0) {
                break;
            }
        }
    }
    return 0;
}

typedef struct {
    uint64_t pipe_handle;
    LARGE_INTEGER sampling_start_qpc;
    LARGE_INTEGER sampling_end_qpc;
    int32_t saw_sampling_start;
    int32_t sent_decoding;
} ProgressEmitter;

static void c_progress_callback(const SdProgress *p, void *user_data) {
    if (p == NULL || p->stage == NULL || user_data == NULL) {
        return;
    }
    ProgressEmitter *em = (ProgressEmitter *)user_data;
    if (strcmp(p->stage, "sampling") == 0 && p->total > 0 && p->completed >= 0) {
        LARGE_INTEGER now;
        QueryPerformanceCounter(&now);
        if (!em->saw_sampling_start) {
            em->sampling_start_qpc = now;
            em->saw_sampling_start = 1;
        }
        if (em->pipe_handle != 0) {
            char json[160];
            int n = snprintf(
                json,
                sizeof(json),
                "{\"event\":\"progress\",\"step\":%lld,\"total\":%lld}",
                (long long)p->completed,
                (long long)p->total
            );
            if (n > 0) {
                huiyu_sd_pipe_send_frame(em->pipe_handle, (const uint8_t *)json, (uint32_t)n);
            }
        }
        if (p->completed >= p->total && !em->sent_decoding) {
            em->sampling_end_qpc = now;
            em->sent_decoding = 1;
            if (em->pipe_handle != 0) {
                const char *dec = "{\"event\":\"decoding\"}";
                huiyu_sd_pipe_send_frame(em->pipe_handle, (const uint8_t *)dec, (uint32_t)strlen(dec));
            }
        }
    } else if (strcmp(p->stage, "decoding") == 0 && !em->sent_decoding) {
        QueryPerformanceCounter(&em->sampling_end_qpc);
        em->sent_decoding = 1;
        if (em->pipe_handle != 0) {
            const char *dec = "{\"event\":\"decoding\"}";
            huiyu_sd_pipe_send_frame(em->pipe_handle, (const uint8_t *)dec, (uint32_t)strlen(dec));
        }
    }
}

// Writes out_metrics_6:
//   [0] status (0=OK, 10=Cancelled, other=Error)
//   [1] width
//   [2] height
//   [3] sampling_ms
//   [4] vae_decode_ms
//   [5] cancel_ack_us (measured from parent's cross-process QPC cancel_req_qpc to worker return)
int32_t huiyu_sd_generate_to_shm(
    uint64_t ctx_handle,
    uint64_t shm_handle,
    uint64_t pipe_handle,
    int32_t width,
    int32_t height,
    int32_t steps,
    double cfg,
    double flow_shift,
    int64_t seed,
    const char *prompt,
    const char *neg_prompt,
    const char *sampler,
    const char *scheduler,
    const float *sigmas,
    int32_t sigmas_len,
    uint64_t *out_metrics_6,
    uint8_t *info_buf,
    int32_t info_cap,
    int32_t *out_info_len
) {
    if (ctx_handle == 0 || shm_handle == 0 || out_metrics_6 == NULL || out_info_len == NULL) {
        return -1;
    }
    memset(out_metrics_6, 0, sizeof(uint64_t) * 6);
    *out_info_len = 0;

    HuiyuSdCtx *wrap = (HuiyuSdCtx *)(uintptr_t)ctx_handle;
    HuiyuShmSlot *shm = (HuiyuShmSlot *)(uintptr_t)shm_handle;
    ShmHeader *hdr = (ShmHeader *)shm->view;

    LARGE_INTEGER freq;
    QueryPerformanceFrequency(&freq);
    uint64_t qpc_freq = freq.QuadPart > 0 ? (uint64_t)freq.QuadPart : 1ULL;

    wrap->api.sd_cancel_generation(wrap->ctx, SD_CANCEL_RESET);
    if (InterlockedCompareExchange(&hdr->cancel_flag, 0, 0) != 0) {
        out_metrics_6[0] = (uint64_t)SD_STATUS_CANCELLED;
        return SD_STATUS_CANCELLED;
    }

    void *opt = wrap->api.sd_img_gen_opt_create();
    if (opt == NULL) {
        copy_err("sd_img_gen_opt_create returned NULL", info_buf, info_cap);
        return -2;
    }

    int32_t st = 0;
    if (st == 0) st = wrap->api.sd_opt_set_int(opt, "width", (int64_t)width);
    if (st == 0) st = wrap->api.sd_opt_set_int(opt, "height", (int64_t)height);
    if (st == 0) st = wrap->api.sd_opt_set_string(opt, "prompt", prompt != NULL ? prompt : "");
    if (st == 0) st = wrap->api.sd_opt_set_string(opt, "negative_prompt", neg_prompt != NULL ? neg_prompt : "");
    if (st == 0) st = wrap->api.sd_opt_set_int(opt, "seed", seed);
    if (st == 0) st = wrap->api.sd_opt_set_int(opt, "batch_count", 1);
    if (st == 0) st = wrap->api.sd_opt_set_int(opt, "sample.steps", (int64_t)steps);
    if (st == 0) st = wrap->api.sd_opt_set_string(opt, "sample.method", sampler != NULL ? sampler : "euler");
    if (st == 0) st = wrap->api.sd_opt_set_string(opt, "sample.scheduler", scheduler != NULL ? scheduler : "discrete");
    if (st == 0) st = wrap->api.sd_opt_set_float(opt, "sample.flow_shift", flow_shift);
    if (st == 0) st = wrap->api.sd_opt_set_float(opt, "sample.guidance.txt_cfg", cfg);
    if (st == 0) st = wrap->api.sd_opt_set_bool(opt, "vae_tiling.enabled", false);
    if (st == 0 && sigmas != NULL && sigmas_len > 1) {
        st = wrap->api.sd_opt_set_floats(opt, "sample.sigmas", sigmas, (size_t)sigmas_len);
    }

    if (st != 0) {
        const char *msg = wrap->api.sd_get_last_error();
        copy_err(msg != NULL ? msg : "sd_img_gen_opt_set failed", info_buf, info_cap);
        wrap->api.sd_opt_free(opt);
        out_metrics_6[0] = (uint64_t)(st > 0 ? st : 1);
        return st;
    }

    HANDLE done_event = CreateEventA(NULL, TRUE, FALSE, NULL);
    CancelWatcherCtx wctx;
    wctx.wrap = wrap;
    wctx.shm = shm;
    wctx.done_event = done_event;
    HANDLE watcher = CreateThread(NULL, 0, cancel_watcher_proc, &wctx, 0, NULL);

    ProgressEmitter emitter;
    memset(&emitter, 0, sizeof(emitter));
    emitter.pipe_handle = pipe_handle;

    SdProgressOptions prog_opts;
    memset(&prog_opts, 0, sizeof(prog_opts));
    prog_opts.console = false;
    prog_opts.preview.mode = NULL;
    prog_opts.preview.interval = 0;
    prog_opts.preview.denoised = false;
    prog_opts.preview.noisy = false;

    wrap->api.sd_ctx_set_progress_callback(wrap->ctx, c_progress_callback, &emitter, &prog_opts);

    LARGE_INTEGER t_start;
    QueryPerformanceCounter(&t_start);

    void *result = NULL;
    int32_t gen_status = wrap->api.sd_generate_image(wrap->ctx, opt, &result);

    LARGE_INTEGER t_end;
    QueryPerformanceCounter(&t_end);

    wrap->api.sd_ctx_set_progress_callback(wrap->ctx, NULL, NULL, NULL);
    SetEvent(done_event);
    if (watcher != NULL) {
        WaitForSingleObject(watcher, INFINITE);
        CloseHandle(watcher);
    }
    CloseHandle(done_event);
    wrap->api.sd_opt_free(opt);

    int32_t was_cancelled = (gen_status == SD_STATUS_CANCELLED)
        || (InterlockedCompareExchange(&hdr->cancel_flag, 0, 0) != 0);

    if (was_cancelled) {
        if (result != NULL) {
            wrap->api.sd_result_free(result);
        }
        wrap->api.sd_cancel_generation(wrap->ctx, SD_CANCEL_RESET);
        LONG64 req_qpc = InterlockedCompareExchange64(&hdr->cancel_req_qpc, 0, 0);
        uint64_t cancel_us = 0;
        if (req_qpc > 0 && t_end.QuadPart >= req_qpc) {
            cancel_us = ((uint64_t)(t_end.QuadPart - req_qpc) * 1000000ULL) / qpc_freq;
        }
        out_metrics_6[0] = (uint64_t)SD_STATUS_CANCELLED;
        out_metrics_6[5] = cancel_us;
        return SD_STATUS_CANCELLED;
    }

    if (gen_status != SD_STATUS_OK || result == NULL) {
        if (result != NULL) {
            wrap->api.sd_result_free(result);
        }
        const char *msg = wrap->api.sd_get_last_error();
        copy_err(msg != NULL ? msg : "sd_generate_image failed", info_buf, info_cap);
        out_metrics_6[0] = (uint64_t)(gen_status > 0 ? gen_status : 1);
        return gen_status != 0 ? gen_status : -3;
    }

    if (wrap->api.sd_result_get_image_count(result) != 1) {
        wrap->api.sd_result_free(result);
        copy_err("unexpected image count", info_buf, info_cap);
        return -4;
    }

    const void *tensor = wrap->api.sd_result_get_image(result, 0);
    if (tensor == NULL ||
        wrap->api.sd_tensor_type(tensor) != 1 ||
        wrap->api.sd_tensor_rank(tensor) != 3 ||
        wrap->api.sd_tensor_dim(tensor, 0) != 3) {
        wrap->api.sd_result_free(result);
        copy_err("invalid output rgb tensor shape", info_buf, info_cap);
        return -5;
    }

    int64_t out_w = wrap->api.sd_tensor_dim(tensor, 1);
    int64_t out_h = wrap->api.sd_tensor_dim(tensor, 2);
    uint64_t byte_size = (uint64_t)wrap->api.sd_tensor_byte_size(tensor);
    const void *px = wrap->api.sd_tensor_data(tensor);
    if (px == NULL || out_w <= 0 || out_h <= 0 || byte_size != (uint64_t)out_w * (uint64_t)out_h * 3ULL ||
        byte_size > shm->pixel_capacity) {
        wrap->api.sd_result_free(result);
        copy_err("output tensor exceeds shm capacity or size mismatch", info_buf, info_cap);
        return -6;
    }

    // Zero-intermediate-copy straight into pagefile SHM.
    memcpy(((uint8_t *)shm->view) + SHM_HEADER_BYTES, px, (size_t)byte_size);

    const char *info = wrap->api.sd_result_get_generation_info(result, 0);
    if (info != NULL && info_buf != NULL && info_cap > 0) {
        size_t n = strlen(info);
        if (n > (size_t)info_cap) {
            n = (size_t)info_cap;
        }
        memcpy(info_buf, info, n);
        *out_info_len = (int32_t)n;
    }

    wrap->api.sd_result_free(result);

    uint64_t sampling_ms = 0;
    uint64_t vae_ms = 0;
    if (emitter.saw_sampling_start && emitter.sent_decoding) {
        if (emitter.sampling_end_qpc.QuadPart >= emitter.sampling_start_qpc.QuadPart) {
            sampling_ms = ((uint64_t)(emitter.sampling_end_qpc.QuadPart - emitter.sampling_start_qpc.QuadPart) * 1000ULL) / qpc_freq;
        }
        if (t_end.QuadPart >= emitter.sampling_end_qpc.QuadPart) {
            vae_ms = ((uint64_t)(t_end.QuadPart - emitter.sampling_end_qpc.QuadPart) * 1000ULL) / qpc_freq;
        }
    } else if (t_end.QuadPart >= t_start.QuadPart) {
        sampling_ms = ((uint64_t)(t_end.QuadPart - t_start.QuadPart) * 1000ULL) / qpc_freq;
    }

    out_metrics_6[0] = (uint64_t)SD_STATUS_OK;
    out_metrics_6[1] = (uint64_t)out_w;
    out_metrics_6[2] = (uint64_t)out_h;
    out_metrics_6[3] = sampling_ms;
    out_metrics_6[4] = vae_ms;
    out_metrics_6[5] = 0ULL;
    return SD_STATUS_OK;
}

#else

int32_t huiyu_sd_shm_create(const char *a, const char *b, uint64_t c, uint64_t *d) { (void)a;(void)b;(void)c; if(d)*d=0; return -1; }
int32_t huiyu_sd_shm_open(const char *a, const char *b, uint64_t c, uint64_t *d) { (void)a;(void)b;(void)c; if(d)*d=0; return -1; }
int32_t huiyu_sd_shm_reset_cancel(uint64_t a) { (void)a; return -1; }
int32_t huiyu_sd_shm_signal_cancel(uint64_t a) { (void)a; return -1; }
int32_t huiyu_sd_shm_is_cancelled(uint64_t a) { (void)a; return 0; }
int32_t huiyu_sd_shm_read_pixels(uint64_t a, uint64_t b, uint8_t *c, uint64_t d) { (void)a;(void)b;(void)c;(void)d; return -1; }
int32_t huiyu_sd_shm_write_pixels(uint64_t a, uint64_t b, const uint8_t *c, uint64_t d) { (void)a;(void)b;(void)c;(void)d; return -1; }
int32_t huiyu_sd_shm_close(uint64_t a) { (void)a; return 0; }
int32_t huiyu_sd_pipe_server_create(const char *a, uint64_t *b) { (void)a; if(b)*b=0; return -1; }
int32_t huiyu_sd_pipe_server_accept(uint64_t a, uint32_t b) { (void)a;(void)b; return -1; }
int32_t huiyu_sd_pipe_client_connect(const char *a, uint64_t *b) { (void)a; if(b)*b=0; return -1; }
int32_t huiyu_sd_pipe_send_frame(uint64_t a, const uint8_t *b, uint32_t c) { (void)a;(void)b;(void)c; return -1; }
int32_t huiyu_sd_pipe_recv_frame(uint64_t a, uint8_t *b, uint32_t c, uint32_t *d) { (void)a;(void)b;(void)c; if(d)*d=0; return -1; }
int32_t huiyu_sd_pipe_close(uint64_t a) { (void)a; return 0; }
int32_t huiyu_sd_spawn_self_worker(const char *a, const char *b, uint64_t *c, uint32_t *d) { (void)a;(void)b; if(c)*c=0; if(d)*d=0; return -1; }
int32_t huiyu_sd_child_close(uint64_t a, uint32_t b) { (void)a;(void)b; return 0; }
int32_t huiyu_sd_ctx_open(const char *a, const char *b, const char *c, const char *d, const char *e, int32_t f, int32_t g, uint64_t *h, uint8_t *i, int32_t j) { (void)a;(void)b;(void)c;(void)d;(void)e;(void)f;(void)g;(void)i;(void)j; if(h)*h=0; return -1; }
int32_t huiyu_sd_ctx_close(uint64_t a) { (void)a; return 0; }
int32_t huiyu_sd_generate_to_shm(uint64_t a, uint64_t b, uint64_t c, int32_t d, int32_t e, int32_t f, double g, double h, int64_t i, const char *j, const char *k, const char *l, const char *m, const float *n, int32_t o, uint64_t *p, uint8_t *q, int32_t r, int32_t *s) { (void)a;(void)b;(void)c;(void)d;(void)e;(void)f;(void)g;(void)h;(void)i;(void)j;(void)k;(void)l;(void)m;(void)n;(void)o;(void)q;(void)r; if(p)memset(p,0,48); if(s)*s=0; return -1; }

#endif
