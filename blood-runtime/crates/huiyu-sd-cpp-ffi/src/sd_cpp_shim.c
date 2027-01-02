// Windows isolated sd.cpp worker transport (Named Pipe + Pagefile SHM + Win32 Job Object)
// and pinned stable-diffusion.dll C ABI bridge (zero C->Blood callbacks).

#pragma STDC FP_CONTRACT OFF

#include <math.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifdef _WIN32
#define COBJMACROS
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <objbase.h>
#include <wincodec.h>
#ifdef small
#undef small
#endif
#if defined(_M_X64) || defined(__x86_64__)
#include <immintrin.h>
#include <intrin.h>
#if defined(__clang__) || defined(__GNUC__)
#define HUIYU_TARGET_AVX2 __attribute__((target("avx2")))
#define HUIYU_TARGET_AVX2_BMI __attribute__((target("avx2,bmi,popcnt")))
#define HUIYU_TARGET_AVX2_BMI2 __attribute__((target("avx2,fma,bmi,bmi2,popcnt")))
#define HUIYU_TARGET_SSSE3 __attribute__((target("ssse3")))
#define HUIYU_TARGET_SSE41 __attribute__((target("sse4.1")))
#define HUIYU_TARGET_PCLMUL __attribute__((target("pclmul,sse4.1")))
#else
#define HUIYU_TARGET_AVX2
#define HUIYU_TARGET_AVX2_BMI
#define HUIYU_TARGET_AVX2_BMI2
#define HUIYU_TARGET_SSSE3
#define HUIYU_TARGET_SSE41
#define HUIYU_TARGET_PCLMUL
#endif

static int huiyu_cpu_has_avx2(void) {
    static int cached = -1;
    if (cached >= 0) return cached;
    int regs[4] = { 0, 0, 0, 0 };
    __cpuid(regs, 0);
    if (regs[0] < 7) { cached = 0; return 0; }
    __cpuid(regs, 1);
    int osxsave = (regs[2] & (1 << 27)) != 0;
    int avx = (regs[2] & (1 << 28)) != 0;
    if (!osxsave || !avx) { cached = 0; return 0; }
    unsigned long long xcr0 = _xgetbv(0);
    if ((xcr0 & 6ULL) != 6ULL) { cached = 0; return 0; }
    __cpuidex(regs, 7, 0);
    cached = ((regs[1] & (1 << 5)) != 0) ? 1 : 0;
    return cached;
}

static int huiyu_cpu_has_avx2_bmi2_fma(void) {
    static int cached = -1;
    if (cached >= 0) return cached;
    if (!huiyu_cpu_has_avx2()) { cached = 0; return 0; }
    int regs[4] = { 0, 0, 0, 0 };
    __cpuid(regs, 1);
    int has_fma = (regs[2] & (1 << 12)) != 0;
    int has_popcnt = (regs[2] & (1 << 23)) != 0;
    __cpuidex(regs, 7, 0);
    int has_bmi1 = (regs[1] & (1 << 3)) != 0;
    int has_bmi2 = (regs[1] & (1 << 8)) != 0;
    cached = (has_fma && has_popcnt && has_bmi1 && has_bmi2) ? 1 : 0;
    return cached;
}

static int huiyu_cpu_has_ssse3(void) {
    static int cached = -1;
    if (cached >= 0) return cached;
    int regs[4] = { 0, 0, 0, 0 };
    __cpuid(regs, 1);
    cached = ((regs[2] & (1 << 9)) != 0) ? 1 : 0;
    return cached;
}

static int huiyu_cpu_has_sse41(void) {
    static int cached = -1;
    if (cached >= 0) return cached;
    int regs[4] = { 0, 0, 0, 0 };
    __cpuid(regs, 1);
    cached = ((regs[2] & (1 << 19)) != 0) ? 1 : 0;
    return cached;
}

static int huiyu_cpu_has_pclmul(void) {
    static int cached = -1;
    if (cached >= 0) return cached;
    int regs[4] = { 0, 0, 0, 0 };
    __cpuid(regs, 1);
    // ECX bit 1 = PCLMULQDQ, bit 19 = SSE4.1
    cached = (((regs[2] & (1 << 1)) != 0) && ((regs[2] & (1 << 19)) != 0)) ? 1 : 0;
    return cached;
}
#else
#define HUIYU_TARGET_AVX2
#define HUIYU_TARGET_AVX2_BMI
#define HUIYU_TARGET_AVX2_BMI2
#define HUIYU_TARGET_SSSE3
#define HUIYU_TARGET_SSE41
#define HUIYU_TARGET_PCLMUL
static int huiyu_cpu_has_avx2(void) { return 0; }
static int huiyu_cpu_has_avx2_bmi2_fma(void) { return 0; }
static int huiyu_cpu_has_ssse3(void) { return 0; }
static int huiyu_cpu_has_sse41(void) { return 0; }
static int huiyu_cpu_has_pclmul(void) { return 0; }
#endif

// --- Persistent C CPU Thread Pool (eliminates per-call CreateThread/Wait/Close overhead) ---
// Used by RCAS, Lanczos3 (RGB8/Gray8), Inpaint Dilate, Inpaint Composite, Kandinsky Lowpass,
// and Parallel SIMD PNG Encoder. Uses acquire-only spin loads (no LOCK CMPXCHG RFO storms)
// and cacheline-padded generation/remaining counters.

#define HUIYU_CPU_POOL_MAX_WORKERS 15u
#define HUIYU_CPU_POOL_SPIN_ITERS 4000u

typedef void (*huiyu_pool_fn_t)(uint32_t worker_idx, void *ctx);

static inline LONG huiyu_atomic_load_long_acquire(const volatile LONG *p) {
#if defined(__clang__) || defined(__GNUC__)
    return __atomic_load_n(p, __ATOMIC_ACQUIRE);
#elif defined(_M_X64) || defined(_M_IX86)
    LONG v = *p;
    _ReadBarrier();
    return v;
#else
    return InterlockedCompareExchange((volatile LONG *)p, 0, 0);
#endif
}

static inline void huiyu_atomic_store_long_release(volatile LONG *p, LONG v) {
#if defined(__clang__) || defined(__GNUC__)
    __atomic_store_n(p, v, __ATOMIC_RELEASE);
#elif defined(_M_X64) || defined(_M_IX86)
    _WriteBarrier();
    *p = v;
#else
    InterlockedExchange(p, v);
#endif
}

typedef struct {
    SRWLOCK dispatch_lock;
    SRWLOCK state_lock;
    CONDITION_VARIABLE wake_cv;
    CONDITION_VARIABLE done_cv;
    HANDLE threads[HUIYU_CPU_POOL_MAX_WORKERS];
    DWORD thread_ids[HUIYU_CPU_POOL_MAX_WORKERS];
    uint32_t worker_count; // background workers (1..15); total parallelism = worker_count + 1
    uint32_t active_workers;
    huiyu_pool_fn_t fn;
    void *ctx;
    char _pad_gen[64];
    volatile LONG generation;
    char _pad_rem[64];
    volatile LONG remaining;
} HuiyuCpuPool;

static INIT_ONCE g_cpu_pool_once = INIT_ONCE_STATIC_INIT;
static HuiyuCpuPool g_cpu_pool;

typedef struct {
    uint32_t idx; // 1..worker_count
} HuiyuPoolWorkerArg;

static HuiyuPoolWorkerArg g_cpu_pool_args[HUIYU_CPU_POOL_MAX_WORKERS];

static inline void huiyu_cpu_pause(void) {
#if defined(_M_X64) || defined(__x86_64__)
    _mm_pause();
#else
    YieldProcessor();
#endif
}

static DWORD WINAPI huiyu_cpu_pool_worker_proc(LPVOID arg) {
    uint32_t my_idx = ((HuiyuPoolWorkerArg *)arg)->idx;
    LONG my_gen = 0;
    for (;;) {
        LONG cur_gen = huiyu_atomic_load_long_acquire(&g_cpu_pool.generation);
        if (cur_gen == my_gen) {
            for (uint32_t s = 0u; s < HUIYU_CPU_POOL_SPIN_ITERS; ++s) {
                huiyu_cpu_pause();
                cur_gen = huiyu_atomic_load_long_acquire(&g_cpu_pool.generation);
                if (cur_gen != my_gen) break;
            }
        }
        if (cur_gen == my_gen) {
            AcquireSRWLockExclusive(&g_cpu_pool.state_lock);
            while ((cur_gen = huiyu_atomic_load_long_acquire(&g_cpu_pool.generation)) == my_gen) {
                SleepConditionVariableSRW(&g_cpu_pool.wake_cv, &g_cpu_pool.state_lock, INFINITE, 0);
            }
            ReleaseSRWLockExclusive(&g_cpu_pool.state_lock);
        }
        my_gen = cur_gen;
        if (my_idx < g_cpu_pool.active_workers) {
            huiyu_pool_fn_t fn = g_cpu_pool.fn;
            void *ctx = g_cpu_pool.ctx;
            if (fn != NULL) {
                fn(my_idx, ctx);
            }
            if (InterlockedDecrement(&g_cpu_pool.remaining) == 0) {
                AcquireSRWLockExclusive(&g_cpu_pool.state_lock);
                WakeConditionVariable(&g_cpu_pool.done_cv);
                ReleaseSRWLockExclusive(&g_cpu_pool.state_lock);
            }
        }
    }
    return 0;
}

static BOOL CALLBACK huiyu_cpu_pool_init_cb(PINIT_ONCE once, PVOID param, PVOID *ctx) {
    (void)once;
    (void)param;
    (void)ctx;
    memset(&g_cpu_pool, 0, sizeof(g_cpu_pool));
    InitializeSRWLock(&g_cpu_pool.dispatch_lock);
    InitializeSRWLock(&g_cpu_pool.state_lock);
    InitializeConditionVariable(&g_cpu_pool.wake_cv);
    InitializeConditionVariable(&g_cpu_pool.done_cv);
    SYSTEM_INFO si;
    GetSystemInfo(&si);
    uint32_t cores = si.dwNumberOfProcessors;
    uint32_t bg = (cores > 1u) ? (cores - 1u) : 0u;
    if (bg > HUIYU_CPU_POOL_MAX_WORKERS) bg = HUIYU_CPU_POOL_MAX_WORKERS;
    uint32_t created = 0u;
    for (uint32_t i = 0u; i < bg; ++i) {
        g_cpu_pool_args[created].idx = created + 1u;
        DWORD tid = 0;
        HANDLE h = CreateThread(NULL, 0, huiyu_cpu_pool_worker_proc, &g_cpu_pool_args[created], 0, &tid);
        if (h != NULL) {
            g_cpu_pool.threads[created] = h;
            g_cpu_pool.thread_ids[created] = tid;
            created += 1u;
        }
    }
    g_cpu_pool.worker_count = created;
    return TRUE;
}

static uint32_t huiyu_cpu_pool_max_parallelism(void) {
    InitOnceExecuteOnce(&g_cpu_pool_once, huiyu_cpu_pool_init_cb, NULL, NULL);
    return g_cpu_pool.worker_count + 1u;
}

static void huiyu_cpu_pool_run(huiyu_pool_fn_t fn, void *ctx, uint32_t total_workers) {
    if (fn == NULL || total_workers == 0u) return;
    InitOnceExecuteOnce(&g_cpu_pool_once, huiyu_cpu_pool_init_cb, NULL, NULL);
    uint32_t max_w = g_cpu_pool.worker_count + 1u;
    if (total_workers > max_w) total_workers = max_w;
    if (total_workers <= 1u) {
        fn(0u, ctx);
        return;
    }
    // Re-entrancy guard: if called from a pool worker thread, execute inline to prevent deadlock.
    DWORD me = GetCurrentThreadId();
    for (uint32_t i = 0u; i < g_cpu_pool.worker_count; ++i) {
        if (g_cpu_pool.thread_ids[i] == me) {
            for (uint32_t w = 0u; w < total_workers; ++w) {
                fn(w, ctx);
            }
            return;
        }
    }
    AcquireSRWLockExclusive(&g_cpu_pool.dispatch_lock);
    g_cpu_pool.fn = fn;
    g_cpu_pool.ctx = ctx;
    g_cpu_pool.active_workers = total_workers;
    huiyu_atomic_store_long_release(&g_cpu_pool.remaining, (LONG)(total_workers - 1u));
    AcquireSRWLockExclusive(&g_cpu_pool.state_lock);
    InterlockedIncrement(&g_cpu_pool.generation);
    WakeAllConditionVariable(&g_cpu_pool.wake_cv);
    ReleaseSRWLockExclusive(&g_cpu_pool.state_lock);

    fn(0u, ctx);

    if (huiyu_atomic_load_long_acquire(&g_cpu_pool.remaining) > 0) {
        for (uint32_t s = 0u; s < HUIYU_CPU_POOL_SPIN_ITERS; ++s) {
            huiyu_cpu_pause();
            if (huiyu_atomic_load_long_acquire(&g_cpu_pool.remaining) == 0) break;
        }
    }
    if (huiyu_atomic_load_long_acquire(&g_cpu_pool.remaining) > 0) {
        AcquireSRWLockExclusive(&g_cpu_pool.state_lock);
        while (huiyu_atomic_load_long_acquire(&g_cpu_pool.remaining) > 0) {
            SleepConditionVariableSRW(&g_cpu_pool.done_cv, &g_cpu_pool.state_lock, INFINITE, 0);
        }
        ReleaseSRWLockExclusive(&g_cpu_pool.state_lock);
    }
    ReleaseSRWLockExclusive(&g_cpu_pool.dispatch_lock);
}

#ifndef LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR
#define LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR 0x00000100
#endif
#ifndef LOAD_LIBRARY_SEARCH_USER_DIRS
#define LOAD_LIBRARY_SEARCH_USER_DIRS 0x00000400
#endif
#ifndef LOAD_LIBRARY_SEARCH_SYSTEM32
#define LOAD_LIBRARY_SEARCH_SYSTEM32 0x00000800
#endif
#ifndef PIPE_REJECT_REMOTE_CLIENTS
#define PIPE_REJECT_REMOTE_CLIENTS 0x00000008
#endif

#define MAX_CONTROL_FRAME (4u * 1024u * 1024u)
#define SHM_HEADER_BYTES 16u
#define SHM_PREVIEW_CAP (512u * 1024u)
#define MAX_REGISTERED_LORAS 8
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
    uint64_t total = pixel_bytes + (uint64_t)SHM_HEADER_BYTES + (uint64_t)SHM_PREVIEW_CAP;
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
    uint64_t total = pixel_bytes + (uint64_t)SHM_HEADER_BYTES + (uint64_t)SHM_PREVIEW_CAP;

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

static int32_t shm_write_preview(HuiyuShmSlot *slot, const uint8_t *src, uint64_t len) {
    if (slot == NULL || src == NULL || len == 0 || len > (uint64_t)SHM_PREVIEW_CAP) {
        return -1;
    }
    uint8_t *dst = ((uint8_t *)slot->view) + SHM_HEADER_BYTES + slot->pixel_capacity;
    memcpy(dst, src, (size_t)len);
    return 0;
}

static int32_t shm_read_preview(HuiyuShmSlot *slot, uint8_t *dst, uint64_t len) {
    if (slot == NULL || dst == NULL || len == 0 || len > (uint64_t)SHM_PREVIEW_CAP) {
        return -1;
    }
    const uint8_t *src = ((const uint8_t *)slot->view) + SHM_HEADER_BYTES + slot->pixel_capacity;
    memcpy(dst, src, (size_t)len);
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

static int sd_utf8_to_wide_buf(const char *utf8, wchar_t *out, int out_cap) {
    if (utf8 == NULL || out == NULL || out_cap <= 0) return -1;
    int n = MultiByteToWideChar(CP_UTF8, 0, utf8, -1, out, out_cap);
    if (n <= 0 || n > out_cap) return -1;
    return n - 1;
}

static BOOL sd_delete_file_utf8(const char *path_utf8) {
    wchar_t wpath[MAX_PATH * 2];
    if (sd_utf8_to_wide_buf(path_utf8, wpath, (int)(sizeof(wpath) / sizeof(wpath[0]))) < 0) {
        return FALSE;
    }
    return DeleteFileW(wpath);
}

static BOOL sd_move_file_replace_utf8(const char *src_utf8, const char *dst_utf8) {
    wchar_t wsrc[MAX_PATH * 2];
    wchar_t wdst[MAX_PATH * 2];
    if (sd_utf8_to_wide_buf(src_utf8, wsrc, (int)(sizeof(wsrc) / sizeof(wsrc[0]))) < 0) return FALSE;
    if (sd_utf8_to_wide_buf(dst_utf8, wdst, (int)(sizeof(wdst) / sizeof(wdst[0]))) < 0) return FALSE;
    return MoveFileExW(wsrc, wdst, MOVEFILE_REPLACE_EXISTING);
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

    wchar_t wexe_path[MAX_PATH * 2];
    DWORD n = GetModuleFileNameW(NULL, wexe_path, (DWORD)(sizeof(wexe_path) / sizeof(wexe_path[0])));
    if (n == 0 || n >= (DWORD)(sizeof(wexe_path) / sizeof(wexe_path[0]))) {
        return -2;
    }

    wchar_t warg1[512];
    wchar_t warg2[512];
    if (sd_utf8_to_wide_buf(arg1, warg1, (int)(sizeof(warg1) / sizeof(warg1[0]))) < 0 ||
        sd_utf8_to_wide_buf(arg2, warg2, (int)(sizeof(warg2) / sizeof(warg2[0]))) < 0) {
        return -3;
    }

    wchar_t wcmdline[2048];
    int written = _snwprintf(wcmdline, sizeof(wcmdline) / sizeof(wcmdline[0]), L"\"%ls\" %ls %ls", wexe_path, warg1, warg2);
    if (written <= 0 || (size_t)written >= sizeof(wcmdline) / sizeof(wcmdline[0])) {
        return -3;
    }
    wcmdline[(sizeof(wcmdline) / sizeof(wcmdline[0])) - 1] = L'\0';

    // Clear GGML_BACKEND_PATH before creating child so ggml only loads pinned backends.
    SetEnvironmentVariableW(L"GGML_BACKEND_PATH", NULL);

    HANDLE job = CreateJobObjectW(NULL, NULL);
    if (job != NULL) {
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION jeli;
        memset(&jeli, 0, sizeof(jeli));
        jeli.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        SetInformationJobObject(job, JobObjectExtendedLimitInformation, &jeli, sizeof(jeli));
    }

    STARTUPINFOW si;
    PROCESS_INFORMATION pi;
    memset(&si, 0, sizeof(si));
    memset(&pi, 0, sizeof(pi));
    si.cb = sizeof(si);

    BOOL ok = CreateProcessW(
        wexe_path,
        wcmdline,
        NULL,
        NULL,
        FALSE,
        CREATE_NO_WINDOW | CREATE_SUSPENDED,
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
    int32_t count;
    const void *const *frames;
} SdFrames;

typedef struct {
    int32_t pass;
    float seconds;
    SdFrames denoised;
    SdFrames noisy;
} SdSampling;

typedef struct {
    bool high_noise;
    float multiplier;
    const char *path;
} SdLora;

typedef struct {
    bool console;
    SdPreview preview;
} SdProgressOptions;

typedef void (*sd_progress_cb_fn)(const SdProgress *, void *);
typedef bool (*sd_file_access_cb_fn)(const char *, int32_t, void *);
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
    int32_t (*sd_opt_set_loras)(void *, const char *, const SdLora *, size_t);
    int32_t (*sd_opt_set_tensor)(void *, const char *, const void *);
    int32_t (*sd_opt_set_tensors)(void *, const char *, const void *const *, size_t);
    void *(*sd_tensor_create)(int32_t, size_t, const int64_t *, const void *, size_t);
    void (*sd_tensor_free)(void *);
    int32_t (*sd_ctx_create)(const void *, void **);
    int32_t (*sd_ctx_set_file_access_callback)(void *, sd_file_access_cb_fn, void *);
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
    void *(*sd_upscaler_opt_create)(void);
    void *(*sd_upscale_opt_create)(void);
    int32_t (*sd_upscaler_create)(const void *, void **);
    void (*sd_upscaler_free)(void *);
    int32_t (*sd_upscale)(void *, const void *, void **);
    int32_t (*sd_upscaler_get_scale)(const void *);
    void *(*sd_dgl_ctx_create_once)(void);
    void (*sd_dgl_ctx_free)(void *);
    bool (*sd_dgl_ctx_set)(void *, const char *, const char *);
    int32_t (*sd_dgl_ctx_set_file_access_callback)(void *, sd_file_access_cb_fn, void *);
    int32_t (*sd_dgl_check)(const char *, bool);
    int32_t (*sd_dgl_run)(void *, const char *, const void *, size_t, void **);
    int32_t (*sd_dgl_ctx_cancel)(void *);
    const char *(*sd_dgl_error)(void);
    void (*sd_dgl_result_free)(void *);
} SdApi;

#define MAX_ALLOWED_MODEL_PATHS 8

typedef struct {
    HMODULE ggml_dll;
    HMODULE cpu_dll;
    HMODULE accel_dll;
    HMODULE sd_dll;
    SdApi api;
    void *ctx;
    SRWLOCK allow_lock;
    char allowed_paths[MAX_ALLOWED_MODEL_PATHS][MAX_PATH];
    char allowed_loras[MAX_REGISTERED_LORAS][MAX_PATH];
    int32_t allowed_lora_count;
} HuiyuSdCtx;

static void normalize_allow_path(const char *src, char *dst, size_t cap) {
    if (src == NULL || dst == NULL || cap == 0) {
        return;
    }
    if (strncmp(src, "\\\\?\\", 4) == 0) {
        src += 4;
    }
    size_t i = 0;
    while (src[i] != '\0' && i + 1 < cap) {
        char c = src[i];
        if (c == '/') {
            c = '\\';
        } else if (c >= 'A' && c <= 'Z') {
            c = (char)(c - 'A' + 'a');
        }
        dst[i] = c;
        ++i;
    }
    dst[i] = '\0';
}

static const char *path_basename_ptr(const char *norm_path) {
    const char *slash = strrchr(norm_path, '\\');
    return slash != NULL ? slash + 1 : norm_path;
}

static int register_lora_allowlist(HuiyuSdCtx *wrap, const char *raw_path) {
    char norm[MAX_PATH];
    normalize_allow_path(raw_path, norm, sizeof(norm));
    if (norm[0] == '\0') {
        return -1;
    }
    const char *base = path_basename_ptr(norm);
    AcquireSRWLockExclusive(&wrap->allow_lock);
    for (int i = 0; i < wrap->allowed_lora_count; ++i) {
        if (strcmp(wrap->allowed_loras[i], norm) == 0) {
            ReleaseSRWLockExclusive(&wrap->allow_lock);
            return 0;
        }
        if (strcmp(path_basename_ptr(wrap->allowed_loras[i]), base) == 0) {
            // Forbid rebinding an existing LoRA filename to a different directory (matches runtime-rs).
            ReleaseSRWLockExclusive(&wrap->allow_lock);
            return -2;
        }
    }
    if (wrap->allowed_lora_count >= MAX_REGISTERED_LORAS) {
        ReleaseSRWLockExclusive(&wrap->allow_lock);
        return -3;
    }
    snprintf(wrap->allowed_loras[wrap->allowed_lora_count], MAX_PATH, "%s", norm);
    wrap->allowed_lora_count += 1;
    ReleaseSRWLockExclusive(&wrap->allow_lock);
    return 0;
}

static bool c_allow_file_access(const char *path, int32_t action, void *user_data) {
    if (path == NULL || user_data == NULL || (action != 0 && action != 1)) {
        return false;
    }
    HuiyuSdCtx *wrap = (HuiyuSdCtx *)user_data;
    char cand[MAX_PATH];
    normalize_allow_path(path, cand, sizeof(cand));
    for (int k = 0; k < MAX_ALLOWED_MODEL_PATHS; ++k) {
        if (wrap->allowed_paths[k][0] != '\0' && strcmp(cand, wrap->allowed_paths[k]) == 0) {
            return true;
        }
    }
    AcquireSRWLockShared(&wrap->allow_lock);
    bool allowed = false;
    for (int i = 0; i < wrap->allowed_lora_count; ++i) {
        if (strcmp(cand, wrap->allowed_loras[i]) == 0) {
            allowed = true;
            break;
        }
    }
    ReleaseSRWLockShared(&wrap->allow_lock);
    return allowed;
}

static HMODULE load_pinned_dll(const char *path) {
    char norm[MAX_PATH];
    snprintf(norm, sizeof(norm), "%s", path);
    normalize_slashes(norm);
    return LoadLibraryExA(norm, NULL, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32);
}

static HMODULE load_sd_dll_with_base(const char *sd_dll_path, const char *base_runtime_dir) {
    char norm_sd[MAX_PATH];
    snprintf(norm_sd, sizeof(norm_sd), "%s", sd_dll_path);
    normalize_slashes(norm_sd);
    if (base_runtime_dir != NULL && base_runtime_dir[0] != '\0') {
        char norm_base[MAX_PATH];
        snprintf(norm_base, sizeof(norm_base), "%s", base_runtime_dir);
        normalize_slashes(norm_base);
        wchar_t wbase[MAX_PATH];
        int wn = MultiByteToWideChar(CP_UTF8, 0, norm_base, -1, wbase, MAX_PATH);
        if (wn > 0) {
            AddDllDirectory(wbase);
        }
        HMODULE h = LoadLibraryExA(
            norm_sd,
            NULL,
            LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_USER_DIRS | LOAD_LIBRARY_SEARCH_SYSTEM32
        );
        if (h != NULL) {
            return h;
        }
    }
    return load_pinned_dll(norm_sd);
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
    LOAD_SYM(api->sd_opt_set_loras, lib, "sd_opt_set_loras");
    LOAD_SYM(api->sd_opt_set_tensor, lib, "sd_opt_set_tensor");
    LOAD_SYM(api->sd_tensor_create, lib, "sd_tensor_create");
    LOAD_SYM(api->sd_tensor_free, lib, "sd_tensor_free");
    LOAD_SYM(api->sd_ctx_create, lib, "sd_ctx_create");
    LOAD_SYM(api->sd_ctx_set_file_access_callback, lib, "sd_ctx_set_file_access_callback");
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
    api->sd_upscaler_opt_create = (void *(*)(void))(void *)GetProcAddress(lib, "sd_upscaler_opt_create");
    api->sd_upscale_opt_create = (void *(*)(void))(void *)GetProcAddress(lib, "sd_upscale_opt_create");
    api->sd_upscaler_create = (int32_t (*)(const void *, void **))(void *)GetProcAddress(lib, "sd_upscaler_create");
    api->sd_upscaler_free = (void (*)(void *))(void *)GetProcAddress(lib, "sd_upscaler_free");
    api->sd_upscale = (int32_t (*)(void *, const void *, void **))(void *)GetProcAddress(lib, "sd_upscale");
    api->sd_upscaler_get_scale = (int32_t (*)(const void *))(void *)GetProcAddress(lib, "sd_upscaler_get_scale");
    api->sd_opt_set_tensors = (int32_t (*)(void *, const char *, const void *const *, size_t))(void *)GetProcAddress(lib, "sd_opt_set_tensors");
    api->sd_dgl_ctx_create_once = (void *(*)(void))(void *)GetProcAddress(lib, "sd_dgl_ctx_create_once");
    api->sd_dgl_ctx_free = (void (*)(void *))(void *)GetProcAddress(lib, "sd_dgl_ctx_free");
    api->sd_dgl_ctx_set = (bool (*)(void *, const char *, const char *))(void *)GetProcAddress(lib, "sd_dgl_ctx_set");
    api->sd_dgl_ctx_set_file_access_callback = (int32_t (*)(void *, sd_file_access_cb_fn, void *))(void *)GetProcAddress(lib, "sd_dgl_ctx_set_file_access_callback");
    api->sd_dgl_check = (int32_t (*)(const char *, bool))(void *)GetProcAddress(lib, "sd_dgl_check");
    api->sd_dgl_run = (int32_t (*)(void *, const char *, const void *, size_t, void **))(void *)GetProcAddress(lib, "sd_dgl_run");
    api->sd_dgl_ctx_cancel = (int32_t (*)(void *))(void *)GetProcAddress(lib, "sd_dgl_ctx_cancel");
    api->sd_dgl_error = (const char *(*)(void))(void *)GetProcAddress(lib, "sd_dgl_error");
    api->sd_dgl_result_free = (void (*)(void *))(void *)GetProcAddress(lib, "sd_dgl_result_free");
    return 0;
}

int32_t huiyu_sd_ctx_open(
    const char *runtime_dir,
    const char *sd_dll_dir,
    const char *backend,
    const char *rng_type,
    const char *diffusion_path,
    const char *llm_path,
    const char *vae_path,
    const char *tokenizer_path,
    const char *llm_vision_path,
    const char *clip_l_path,
    const char *t5xxl_path,
    const char *linear_type,
    const char *wtype,
    const char *max_vram,
    const char *params_backend,
    int32_t disable_prefetch,
    int32_t eager_load,
    int32_t cond_cache_size,
    int32_t sage_attn,
    const char *model_args,
    uint64_t *out_ctx,
    uint8_t *err_buf,
    int32_t err_cap
) {
    if (runtime_dir == NULL || backend == NULL || diffusion_path == NULL ||
        vae_path == NULL || out_ctx == NULL) {
        copy_err("null argument to huiyu_sd_ctx_open", err_buf, err_cap);
        return -1;
    }
    *out_ctx = 0;

    int is_moss_diff = (strstr(diffusion_path, "moss") != NULL || strstr(diffusion_path, "MOSS") != NULL);
    if (strncmp(backend, "cuda", 4) == 0 && eager_load != 0 && !is_moss_diff && (linear_type == NULL || linear_type[0] == '\0')) {
        SetEnvironmentVariableA("GGML_CUDA_CUBLAS_COMPUTE_TYPE", "bf16");
    }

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
    if (!file_exists_a(path_cpu)) {
        snprintf(path_cpu, sizeof(path_cpu), "%s\\ggml-cpu.dll", runtime_dir);
        normalize_slashes(path_cpu);
    }
    const char *accel_name = strncmp(backend, "vulkan", 6) == 0 ? "ggml-vulkan.dll" : "ggml-cuda.dll";
    snprintf(path_accel, sizeof(path_accel), "%s\\%s", runtime_dir, accel_name);
    normalize_slashes(path_accel);

    int use_overlay_sd = 0;
    if (sd_dll_dir != NULL && sd_dll_dir[0] != '\0') {
        snprintf(path_sd, sizeof(path_sd), "%s\\stable-diffusion.dll", sd_dll_dir);
        normalize_slashes(path_sd);
        if (file_exists_a(path_sd)) {
            use_overlay_sd = 1;
        }
    }
    if (!use_overlay_sd) {
        snprintf(path_sd, sizeof(path_sd), "%s\\stable-diffusion.dll", runtime_dir);
        normalize_slashes(path_sd);
    }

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

    HMODULE sd_lib = use_overlay_sd
        ? load_sd_dll_with_base(path_sd, runtime_dir)
        : load_pinned_dll(path_sd);
    if (sd_lib == NULL && use_overlay_sd) {
        DWORD ov_err = GetLastError();
        fprintf(stderr, "[huiyu-sd] overlay load failed (err=%lu) path=%s; falling back to stock\n", (unsigned long)ov_err, path_sd);
        snprintf(path_sd, sizeof(path_sd), "%s\\stable-diffusion.dll", runtime_dir);
        normalize_slashes(path_sd);
        sd_lib = load_pinned_dll(path_sd);
    }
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

    if (params_backend != NULL && strcmp(params_backend, "disk") == 0) {
        if (GetEnvironmentVariableA("GGML_CUDA_DISABLE_GRAPHS", NULL, 0) == 0) {
            SetEnvironmentVariableA("GGML_CUDA_DISABLE_GRAPHS", "1");
        }
    }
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

    const char *eff_rng = (rng_type != NULL && rng_type[0] != '\0') ? rng_type : "cpu";
    int32_t eff_cache = cond_cache_size > 0 ? cond_cache_size : 32;
    int32_t st = 0;
    if (st == 0) st = wrap->api.sd_opt_set_string(opt, "backend", backend);
    if (st == 0) st = wrap->api.sd_opt_set_string(opt, "rng_type", eff_rng);
    if (st == 0) st = wrap->api.sd_opt_set_string(opt, "flash_attn_mode", "on");
    if (st == 0) st = wrap->api.sd_opt_set_bool(opt, "enable_mmap", true);
    if (st == 0 && eager_load != 0) st = wrap->api.sd_opt_set_bool(opt, "eager_load", true);
    if (st == 0 && max_vram != NULL && max_vram[0] != '\0') {
        st = wrap->api.sd_opt_set_string(opt, "max_vram", max_vram);
    }
    if (st == 0 && params_backend != NULL && params_backend[0] != '\0') {
        st = wrap->api.sd_opt_set_string(opt, "params_backend", params_backend);
    }
    if (st == 0 && disable_prefetch != 0) {
        st = wrap->api.sd_opt_set_bool(opt, "disable_prefetch", true);
    }
    if (st == 0) st = wrap->api.sd_opt_set_int(opt, "conditioning_cache_size", (int64_t)eff_cache);
    if (st == 0 && wtype != NULL && wtype[0] != '\0') {
        st = wrap->api.sd_opt_set_string(opt, "wtype", wtype);
    }
    if (st == 0 && linear_type != NULL && linear_type[0] != '\0') {
        st = wrap->api.sd_opt_set_string(opt, "linear_type", linear_type);
    }
    if (st == 0 && sage_attn != 0) {
        st = wrap->api.sd_opt_set_bool(opt, "sage_attn", true);
    }
    if (st == 0 && model_args != NULL && model_args[0] != '\0') {
        st = wrap->api.sd_opt_set_string(opt, "model_args", model_args);
    }
    if (st == 0) st = wrap->api.sd_opt_set_string(opt, "diffusion_model_path", diffusion_path);
    if (st == 0 && llm_path != NULL && llm_path[0] != '\0') {
        st = wrap->api.sd_opt_set_string(opt, "llm_path", llm_path);
    }
    if (st == 0) st = wrap->api.sd_opt_set_string(opt, "vae_path", vae_path);
    if (st == 0 && tokenizer_path != NULL && tokenizer_path[0] != '\0') {
        st = wrap->api.sd_opt_set_string(opt, "tokenizer", tokenizer_path);
    }
    if (st == 0 && llm_vision_path != NULL && llm_vision_path[0] != '\0') {
        st = wrap->api.sd_opt_set_string(opt, "llm_vision_path", llm_vision_path);
    }
    if (st == 0 && clip_l_path != NULL && clip_l_path[0] != '\0') {
        st = wrap->api.sd_opt_set_string(opt, "clip_l_path", clip_l_path);
    }
    if (st == 0 && t5xxl_path != NULL && t5xxl_path[0] != '\0') {
        st = wrap->api.sd_opt_set_string(opt, "t5xxl_path", t5xxl_path);
    }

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
    InitializeSRWLock(&wrap->allow_lock);
    int slot = 0;
    const char *model_paths[7] = {
        diffusion_path, llm_path, vae_path, tokenizer_path, llm_vision_path, clip_l_path, t5xxl_path
    };
    for (int i = 0; i < 7 && slot < MAX_ALLOWED_MODEL_PATHS; ++i) {
        if (model_paths[i] != NULL && model_paths[i][0] != '\0') {
            normalize_allow_path(model_paths[i], wrap->allowed_paths[slot++], MAX_PATH);
        }
    }
    st = wrap->api.sd_ctx_set_file_access_callback(ctx, c_allow_file_access, wrap);
    if (st != 0) {
        const char *msg = wrap->api.sd_get_last_error();
        copy_err(msg != NULL ? msg : "sd_ctx_set_file_access_callback failed", err_buf, err_cap);
        wrap->api.sd_ctx_free(ctx);
        free(wrap);
        return st;
    }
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
    HuiyuSdCtx *wrap;
    HuiyuShmSlot *shm;
    uint64_t pipe_handle;
    int32_t enable_preview;
    uint64_t preview_seq;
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

        uint32_t pw = 0;
        uint32_t ph = 0;
        uint64_t pseq = 0;
        if (em->enable_preview && em->wrap != NULL && em->shm != NULL && p->data != NULL && p->completed > 0) {
            const SdSampling *samp = (const SdSampling *)p->data;
            if (samp->denoised.count >= 1 && samp->denoised.frames != NULL) {
                const void *t = samp->denoised.frames[0];
                if (t != NULL &&
                    em->wrap->api.sd_tensor_type(t) == 1 &&
                    em->wrap->api.sd_tensor_rank(t) == 3 &&
                    em->wrap->api.sd_tensor_dim(t, 0) == 3) {
                    int64_t tw = em->wrap->api.sd_tensor_dim(t, 1);
                    int64_t th = em->wrap->api.sd_tensor_dim(t, 2);
                    uint64_t tb = (uint64_t)em->wrap->api.sd_tensor_byte_size(t);
                    const void *td = em->wrap->api.sd_tensor_data(t);
                    if (td != NULL && tw > 0 && th > 0 && tb == (uint64_t)tw * (uint64_t)th * 3ULL && tb <= (uint64_t)SHM_PREVIEW_CAP) {
                        if (shm_write_preview(em->shm, (const uint8_t *)td, tb) == 0) {
                            em->preview_seq += 1ULL;
                            pw = (uint32_t)tw;
                            ph = (uint32_t)th;
                            pseq = em->preview_seq;
                        }
                    }
                }
            }
        }

        if (em->pipe_handle != 0) {
            char json[256];
            int n = snprintf(
                json,
                sizeof(json),
                "{\"event\":\"progress\",\"step\":%lld,\"total\":%lld,\"preview_w\":%u,\"preview_h\":%u,\"preview_seq\":%llu}",
                (long long)p->completed,
                (long long)p->total,
                pw,
                ph,
                (unsigned long long)pseq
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
    double distilled_guidance,
    int32_t use_flow_shift,
    double flow_shift,
    double strength,
    int64_t seed,
    const char *prompt,
    const char *neg_prompt,
    const char *sampler,
    const char *scheduler,
    const float *sigmas,
    int32_t sigmas_len,
    int32_t has_init_image,
    int32_t has_mask,
    int32_t enable_preview,
    int32_t vae_tiling_enabled,
    int32_t vae_tile_w,
    int32_t vae_tile_h,
    double vae_tile_overlap,
    const char *cache_mode,
    double tea_cache_thresh,
    int32_t spectrum_warmup,
    int32_t spectrum_window,
    double spectrum_flex,
    double spectrum_stop,
    const char *loras_spec,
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

    const char *eff_sched = (scheduler != NULL && scheduler[0] != '\0') ? scheduler : "discrete";
    if (strcmp(eff_sched, "normal") == 0) {
        eff_sched = "discrete";
    }

    int32_t st = 0;
    if (st == 0) st = wrap->api.sd_opt_set_int(opt, "width", (int64_t)width);
    if (st == 0) st = wrap->api.sd_opt_set_int(opt, "height", (int64_t)height);
    if (st == 0) st = wrap->api.sd_opt_set_string(opt, "prompt", prompt != NULL ? prompt : "");
    if (st == 0) st = wrap->api.sd_opt_set_string(opt, "negative_prompt", neg_prompt != NULL ? neg_prompt : "");
    if (st == 0) st = wrap->api.sd_opt_set_int(opt, "seed", seed);
    if (st == 0) st = wrap->api.sd_opt_set_int(opt, "batch_count", 1);
    if (st == 0) st = wrap->api.sd_opt_set_int(opt, "sample.steps", (int64_t)steps);
    if (st == 0) st = wrap->api.sd_opt_set_string(opt, "sample.method", sampler != NULL && sampler[0] != '\0' ? sampler : "euler");
    if (st == 0) st = wrap->api.sd_opt_set_string(opt, "sample.scheduler", eff_sched);
    if (st == 0 && use_flow_shift != 0) {
        st = wrap->api.sd_opt_set_float(opt, "sample.flow_shift", flow_shift);
    }
    if (st == 0) st = wrap->api.sd_opt_set_float(opt, "sample.guidance.txt_cfg", cfg);
    if (st == 0 && distilled_guidance > 0.0) {
        st = wrap->api.sd_opt_set_float(opt, "sample.guidance.distilled_guidance", distilled_guidance);
    }

    // Dynamic VAE tiling matching Rust payload.rs::set_image_vae_tiling & MOSS 512x512@0.25
    if (st == 0) st = wrap->api.sd_opt_set_bool(opt, "vae_tiling.enabled", vae_tiling_enabled != 0);
    if (st == 0 && vae_tiling_enabled != 0) {
        int32_t tw = vae_tile_w > 0 ? vae_tile_w : 512;
        int32_t th = vae_tile_h > 0 ? vae_tile_h : 512;
        double ov = (vae_tile_overlap >= 0.05 && vae_tile_overlap <= 0.75) ? vae_tile_overlap : 0.25;
        st = wrap->api.sd_opt_set_int(opt, "vae_tiling.tile_size_w", (int64_t)tw);
        if (st == 0) st = wrap->api.sd_opt_set_int(opt, "vae_tiling.tile_size_h", (int64_t)th);
        if (st == 0) st = wrap->api.sd_opt_set_float(opt, "vae_tiling.target_overlap", ov);
    }

    // Cache acceleration: EasyCache (Anima) or Spectrum (MOSS) matching Rust ffi.rs:795-849
    if (st == 0 && cache_mode != NULL && strcmp(cache_mode, "easycache") == 0) {
        double thresh = tea_cache_thresh;
        if (!(thresh >= 0.0 && thresh <= 1.0)) {
            thresh = 0.10;
        }
        double start_pct = (thresh >= 0.18) ? 0.10 : 0.12;
        double end_pct = 0.95;
        st = wrap->api.sd_opt_set_string(opt, "cache.mode", "easycache");
        if (st == 0) st = wrap->api.sd_opt_set_float(opt, "cache.reuse_threshold", thresh);
        if (st == 0) st = wrap->api.sd_opt_set_float(opt, "cache.start_percent", start_pct);
        if (st == 0) st = wrap->api.sd_opt_set_float(opt, "cache.end_percent", end_pct);
    } else if (st == 0 && cache_mode != NULL && strcmp(cache_mode, "spectrum") == 0) {
        int32_t wu = spectrum_warmup > 0 ? spectrum_warmup : (steps >= 26 ? 8 : 4);
        int32_t win = spectrum_window > 0 ? spectrum_window : 2;
        double flex = (spectrum_flex >= 0.0 && spectrum_flex <= 2.0) ? spectrum_flex : 0.0;
        double stop = (spectrum_stop > 0.0 && spectrum_stop <= 1.0) ? spectrum_stop : 0.80;
        st = wrap->api.sd_opt_set_string(opt, "cache.mode", "spectrum");
        if (st == 0) st = wrap->api.sd_opt_set_int(opt, "cache.spectrum_warmup_steps", (int64_t)wu);
        if (st == 0) st = wrap->api.sd_opt_set_int(opt, "cache.spectrum_window_size", (int64_t)win);
        if (st == 0) st = wrap->api.sd_opt_set_float(opt, "cache.spectrum_flex_window", flex);
        if (st == 0) st = wrap->api.sd_opt_set_float(opt, "cache.spectrum_stop_percent", stop);
    }

    // Apply custom sigmas when explicitly provided by model-family schedule (Anima/MOSS/H3/Qwen).
    if (st == 0 && sigmas != NULL && sigmas_len > 1) {
        st = wrap->api.sd_opt_set_floats(opt, "sample.sigmas", sigmas, (size_t)sigmas_len);
    }

    // Parse and whitelist LoRAs ("path1|0.8;path2|0.5")
    char lora_paths_buf[MAX_REGISTERED_LORAS][MAX_PATH];
    SdLora lora_items[MAX_REGISTERED_LORAS];
    size_t lora_count = 0;
    if (st == 0 && loras_spec != NULL && loras_spec[0] != '\0') {
        const char *cursor = loras_spec;
        while (*cursor != '\0') {
            if (lora_count >= (size_t)MAX_REGISTERED_LORAS) {
                copy_err("too many LoRAs (max 8)", info_buf, info_cap);
                st = -20;
                break;
            }
            const char *semi = strchr(cursor, ';');
            size_t seg_len = semi != NULL ? (size_t)(semi - cursor) : strlen(cursor);
            if (seg_len > 0) {
                const char *bar = (const char *)memchr(cursor, '|', seg_len);
                if (bar == NULL || bar == cursor) {
                    copy_err("invalid lora spec entry", info_buf, info_cap);
                    st = -21;
                    break;
                }
                size_t plen = (size_t)(bar - cursor);
                if (plen >= MAX_PATH) {
                    copy_err("lora path too long", info_buf, info_cap);
                    st = -22;
                    break;
                }
                memcpy(lora_paths_buf[lora_count], cursor, plen);
                lora_paths_buf[lora_count][plen] = '\0';
                normalize_slashes(lora_paths_buf[lora_count]);
                double mult = strtod(bar + 1, NULL);
                if (register_lora_allowlist(wrap, lora_paths_buf[lora_count]) != 0) {
                    copy_err("lora allowlist registration rejected", info_buf, info_cap);
                    st = -23;
                    break;
                }
                lora_items[lora_count].high_noise = false;
                lora_items[lora_count].multiplier = (float)mult;
                lora_items[lora_count].path = lora_paths_buf[lora_count];
                lora_count += 1;
            }
            if (semi == NULL) {
                break;
            }
            cursor = semi + 1;
        }
        if (st == 0 && lora_count > 0) {
            st = wrap->api.sd_opt_set_loras(opt, "loras", lora_items, lora_count);
        }
    } else if (st == 0 && wrap->allowed_lora_count > 0) {
        // Explicitly clear previously attached LoRAs on a warm resident worker (matches Rust pipeline.rs:418).
        st = wrap->api.sd_opt_set_loras(opt, "loras", lora_items, 0);
    }

    // Optional SHM img2img / inpaint input tensors
    if (st == 0 && has_init_image != 0) {
        uint64_t px_count = (uint64_t)width * (uint64_t)height;
        uint64_t rgb_bytes = px_count * 3ULL;
        uint64_t needed = has_mask != 0 ? (rgb_bytes + px_count) : rgb_bytes;
        if (needed > shm->pixel_capacity) {
            copy_err("img2img/mask input exceeds SHM capacity", info_buf, info_cap);
            st = -24;
        } else {
            st = wrap->api.sd_opt_set_float(opt, "strength", strength);
            if (st == 0) {
                int64_t shape_rgb[3] = { 3, (int64_t)width, (int64_t)height };
                const uint8_t *init_ptr = ((const uint8_t *)shm->view) + SHM_HEADER_BYTES;
                void *t_init = wrap->api.sd_tensor_create(1, 3, shape_rgb, init_ptr, (size_t)rgb_bytes);
                if (t_init == NULL) {
                    copy_err("sd_tensor_create(init_image) failed", info_buf, info_cap);
                    st = -25;
                } else {
                    st = wrap->api.sd_opt_set_tensor(opt, "init_image", t_init);
                    wrap->api.sd_tensor_free(t_init);
                }
            }
            if (st == 0 && has_mask != 0) {
                int64_t shape_mask[3] = { 1, (int64_t)width, (int64_t)height };
                const uint8_t *mask_ptr = ((const uint8_t *)shm->view) + SHM_HEADER_BYTES + rgb_bytes;
                void *t_mask = wrap->api.sd_tensor_create(1, 3, shape_mask, mask_ptr, (size_t)px_count);
                if (t_mask == NULL) {
                    copy_err("sd_tensor_create(mask_image) failed", info_buf, info_cap);
                    st = -26;
                } else {
                    st = wrap->api.sd_opt_set_tensor(opt, "mask_image", t_mask);
                    wrap->api.sd_tensor_free(t_mask);
                }
            }
        }
    }

    if (st != 0) {
        const char *msg = wrap->api.sd_get_last_error();
        if (info_buf != NULL && info_cap > 0 && info_buf[0] == '\0') {
            copy_err(msg != NULL ? msg : "sd_img_gen_opt_set failed", info_buf, info_cap);
        }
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
    emitter.wrap = wrap;
    emitter.shm = shm;
    emitter.pipe_handle = pipe_handle;
    emitter.enable_preview = enable_preview;

    SdProgressOptions prog_opts;
    memset(&prog_opts, 0, sizeof(prog_opts));
    prog_opts.console = false;
    prog_opts.preview.mode = enable_preview ? "proj" : NULL;
    prog_opts.preview.interval = enable_preview ? 2 : 0;
    prog_opts.preview.denoised = enable_preview ? true : false;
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
        char oom_buf[512];
        if (gen_status == 6) {
            snprintf(oom_buf, sizeof(oom_buf), "out of memory (6): %s", msg != NULL ? msg : "CUDA/VRAM allocation failed");
            copy_err(oom_buf, info_buf, info_cap);
        } else {
            copy_err(msg != NULL ? msg : "sd_generate_image failed", info_buf, info_cap);
        }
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

// --- Non-blocking Async Resident Worker Session (keeps HTTP WSAPoll 100% non-blocking) ---

#define ASYNC_IDLE 0
#define ASYNC_QUEUED 1
#define ASYNC_LOADING 2
#define ASYNC_RUNNING 3
#define ASYNC_DECODING 4
#define ASYNC_COMPLETED 5
#define ASYNC_CANCELLED 6
#define ASYNC_FAILED 7

typedef struct {
    char *launch_base_json;
    uint64_t shm_bytes;

    uint64_t shm_handle;
    uint64_t pipe_handle;
    uint64_t child_handle;
    uint32_t worker_pid;
    int32_t worker_ready;

    CRITICAL_SECTION lock;
    HANDLE wake_event;
    HANDLE job_done_event;
    HANDLE thread_handle;
    volatile LONG shutdown_flag;

    volatile LONG job_state;
    volatile LONG64 active_seq;
    volatile LONG current_step;
    volatile LONG total_steps;
    volatile LONG cancel_requested;
    uint32_t out_width;
    uint32_t out_height;
    uint64_t sampling_ms;
    uint64_t vae_decode_ms;
    uint64_t cancel_ack_us;
    uint64_t load_ms;
    uint32_t preview_width;
    uint32_t preview_height;
    uint64_t preview_seq;
    char msg_buf[512];

    // Pending/active request parameters (JSON-encoded cleanly in Blood)
    int32_t req_has_init;
    int32_t req_has_mask;
    int32_t req_is_prewarm;
    char *req_cmd_json;
    uint8_t *req_init_buf;
    uint64_t req_init_len;
    uint8_t *req_mask_buf;
    uint64_t req_mask_len;
} HuiyuSdAsyncSession;

static size_t json_escape_into(const char *src, char *dst, size_t cap) {
    size_t out = 0;
    if (src == NULL) {
        return 0;
    }
    for (size_t i = 0; src[i] != '\0' && out + 6 < cap; ++i) {
        unsigned char c = (unsigned char)src[i];
        if (c == '"' || c == '\\') {
            dst[out++] = '\\';
            dst[out++] = (char)c;
        } else if (c == '\n') {
            dst[out++] = '\\';
            dst[out++] = 'n';
        } else if (c == '\r') {
            dst[out++] = '\\';
            dst[out++] = 'r';
        } else if (c == '\t') {
            dst[out++] = '\\';
            dst[out++] = 't';
        } else if (c >= 0x20) {
            dst[out++] = (char)c;
        }
    }
    if (out < cap) {
        dst[out] = '\0';
    }
    return out;
}

static uint64_t json_find_u64(const char *json, const char *key) {
    const char *p = strstr(json, key);
    if (p == NULL) {
        return 0ULL;
    }
    p += strlen(key);
    while (*p == ' ' || *p == '\t') {
        ++p;
    }
    uint64_t val = 0;
    while (*p >= '0' && *p <= '9') {
        val = val * 10ULL + (uint64_t)(*p - '0');
        ++p;
    }
    return val;
}

static int json_find_str(const char *json, const char *key, char *dst, size_t cap) {
    if (dst != NULL && cap > 0) {
        dst[0] = '\0';
    }
    const char *p = strstr(json, key);
    if (p == NULL || dst == NULL || cap == 0) {
        return 0;
    }
    p += strlen(key);
    size_t i = 0;
    while (*p != '\0' && *p != '"' && i + 1 < cap) {
        if (*p == '\\' && p[1] != '\0') {
            ++p;
        }
        dst[i++] = *p++;
    }
    dst[i] = '\0';
    return 1;
}

static void async_teardown_worker(HuiyuSdAsyncSession *s) {
    uint64_t pipe = 0;
    uint64_t child = 0;
    uint64_t shm = 0;
    EnterCriticalSection(&s->lock);
    pipe = s->pipe_handle;
    child = s->child_handle;
    shm = s->shm_handle;
    s->pipe_handle = 0;
    s->child_handle = 0;
    s->shm_handle = 0;
    s->worker_pid = 0;
    s->worker_ready = 0;
    LeaveCriticalSection(&s->lock);

    if (pipe != 0) {
        const char *shut = "{\"kind\":\"shutdown\"}";
        huiyu_sd_pipe_send_frame(pipe, (const uint8_t *)shut, (uint32_t)strlen(shut));
        huiyu_sd_pipe_close(pipe);
    }
    if (child != 0) {
        huiyu_sd_child_close(child, 3000);
    }
    if (shm != 0) {
        huiyu_sd_shm_close(shm);
    }
}

static int async_ensure_worker(HuiyuSdAsyncSession *s, char *err_out, size_t err_cap) {
    if (s->worker_ready && s->pipe_handle != 0 && s->shm_handle != 0) {
        return 0;
    }
    async_teardown_worker(s);

    LARGE_INTEGER qpc;
    QueryPerformanceCounter(&qpc);
    char session_id[64];
    char shm_name[128];
    char ev_name[128];
    char pipe_name[128];
    snprintf(session_id, sizeof(session_id), "http-%llu-%lu", (unsigned long long)qpc.QuadPart, (unsigned long)GetCurrentProcessId());
    snprintf(shm_name, sizeof(shm_name), "Local\\huiyu-blood-sd-%s", session_id);
    snprintf(ev_name, sizeof(ev_name), "Local\\huiyu-blood-sd-ev-%s", session_id);
    snprintf(pipe_name, sizeof(pipe_name), "\\\\.\\pipe\\huiyu-blood-sd-%s", session_id);

    uint64_t shm = 0;
    uint64_t pipe = 0;
    uint64_t child = 0;
    uint32_t pid = 0;

    if (huiyu_sd_shm_create(shm_name, ev_name, s->shm_bytes, &shm) != 0) {
        snprintf(err_out, err_cap, "failed to create SHM slot");
        return -1;
    }
    if (huiyu_sd_pipe_server_create(pipe_name, &pipe) != 0) {
        huiyu_sd_shm_close(shm);
        snprintf(err_out, err_cap, "failed to create named pipe server");
        return -2;
    }
    if (huiyu_sd_spawn_self_worker("--sd-worker", session_id, &child, &pid) != 0) {
        huiyu_sd_pipe_close(pipe);
        huiyu_sd_shm_close(shm);
        snprintf(err_out, err_cap, "failed to spawn --sd-worker child");
        return -3;
    }
    if (huiyu_sd_pipe_server_accept(pipe, pid) != 0) {
        huiyu_sd_pipe_close(pipe);
        huiyu_sd_child_close(child, 1000);
        huiyu_sd_shm_close(shm);
        snprintf(err_out, err_cap, "worker pipe accept/PID check failed");
        return -4;
    }

    char esc_shm[256];
    char esc_ev[256];
    json_escape_into(shm_name, esc_shm, sizeof(esc_shm));
    json_escape_into(ev_name, esc_ev, sizeof(esc_ev));

    size_t base_len = s->launch_base_json != NULL ? strlen(s->launch_base_json) : 0;
    if (base_len < 2 || s->launch_base_json[0] != '{' || s->launch_base_json[base_len - 1] != '}') {
        huiyu_sd_pipe_close(pipe);
        huiyu_sd_child_close(child, 1000);
        huiyu_sd_shm_close(shm);
        snprintf(err_out, err_cap, "invalid launch_base_json");
        return -5;
    }
    size_t launch_cap = base_len + 768;
    char *launch_json = (char *)malloc(launch_cap);
    if (launch_json == NULL) {
        huiyu_sd_pipe_close(pipe);
        huiyu_sd_child_close(child, 1000);
        huiyu_sd_shm_close(shm);
        snprintf(err_out, err_cap, "oom allocating launch json");
        return -5;
    }
    memcpy(launch_json, s->launch_base_json, base_len - 1);
    int tail_n = snprintf(
        launch_json + (base_len - 1),
        launch_cap - (base_len - 1),
        ",\"shm_name\":\"%s\",\"shm_event_name\":\"%s\",\"shm_bytes\":%llu}",
        esc_shm, esc_ev, (unsigned long long)s->shm_bytes
    );
    int total_n = (tail_n > 0) ? (int)(base_len - 1) + tail_n : -1;
    int lsend_rc = (total_n <= 0 || (size_t)total_n >= launch_cap)
        ? -1
        : huiyu_sd_pipe_send_frame(pipe, (const uint8_t *)launch_json, (uint32_t)total_n);
    free(launch_json);
    if (lsend_rc != 0) {
        huiyu_sd_pipe_close(pipe);
        huiyu_sd_child_close(child, 1000);
        huiyu_sd_shm_close(shm);
        snprintf(err_out, err_cap, "failed to send launch config");
        return -5;
    }

    char resp[4096];
    uint32_t rlen = 0;
    if (huiyu_sd_pipe_recv_frame(pipe, (uint8_t *)resp, (uint32_t)(sizeof(resp) - 1), &rlen) != 0) {
        huiyu_sd_pipe_close(pipe);
        huiyu_sd_child_close(child, 1000);
        huiyu_sd_shm_close(shm);
        snprintf(err_out, err_cap, "failed to receive worker ready event");
        return -6;
    }
    resp[rlen] = '\0';

    char ev_kind[64];
    json_find_str(resp, "\"event\":\"", ev_kind, sizeof(ev_kind));
    if (strcmp(ev_kind, "ready") != 0) {
        char msg[256];
        json_find_str(resp, "\"message\":\"", msg, sizeof(msg));
        huiyu_sd_pipe_close(pipe);
        huiyu_sd_child_close(child, 1000);
        huiyu_sd_shm_close(shm);
        snprintf(err_out, err_cap, "worker init error: %s", msg[0] ? msg : "unknown");
        return -7;
    }

    uint64_t load_ms = json_find_u64(resp, "\"load_ms\":");
    EnterCriticalSection(&s->lock);
    s->shm_handle = shm;
    s->pipe_handle = pipe;
    s->child_handle = child;
    s->worker_pid = pid;
    s->worker_ready = 1;
    s->load_ms = load_ms;
    LeaveCriticalSection(&s->lock);
    return 0;
}

static DWORD WINAPI sd_async_thread_proc(LPVOID arg) {
    HuiyuSdAsyncSession *s = (HuiyuSdAsyncSession *)arg;
    char *frame_buf = (char *)malloc(65536);
    if (frame_buf == NULL) {
        return 1;
    }

    while (InterlockedCompareExchange(&s->shutdown_flag, 0, 0) == 0) {
        EnterCriticalSection(&s->lock);
        LONG st = s->job_state;
        if (st != ASYNC_QUEUED) {
            LeaveCriticalSection(&s->lock);
            if (InterlockedCompareExchange(&s->shutdown_flag, 0, 0) != 0) {
                break;
            }
            WaitForSingleObject(s->wake_event, INFINITE);
            continue;
        }
        int32_t has_init = s->req_has_init;
        int32_t has_mask = s->req_has_mask;
        int32_t is_prewarm = s->req_is_prewarm;
        char *cmd_json = NULL;
        if (s->req_cmd_json != NULL) {
            size_t clen = strlen(s->req_cmd_json);
            cmd_json = (char *)malloc(clen + 1);
            if (cmd_json != NULL) {
                memcpy(cmd_json, s->req_cmd_json, clen + 1);
            }
        }
        int32_t was_cancelled_early = (s->cancel_requested != 0);
        s->job_state = s->worker_ready ? ASYNC_RUNNING : ASYNC_LOADING;
        LeaveCriticalSection(&s->lock);

        if (!is_prewarm && cmd_json == NULL) {
            EnterCriticalSection(&s->lock);
            snprintf(s->msg_buf, sizeof(s->msg_buf), "missing or oom allocating command buffer");
            s->job_state = ASYNC_FAILED;
            SetEvent(s->job_done_event);
            LeaveCriticalSection(&s->lock);
            continue;
        }

        if (was_cancelled_early) {
            if (cmd_json) free(cmd_json);
            EnterCriticalSection(&s->lock);
            s->job_state = ASYNC_CANCELLED;
            s->cancel_ack_us = 0;
            SetEvent(s->job_done_event);
            LeaveCriticalSection(&s->lock);
            continue;
        }

        char err_buf[256] = {0};
        if (async_ensure_worker(s, err_buf, sizeof(err_buf)) != 0) {
            if (cmd_json) free(cmd_json);
            EnterCriticalSection(&s->lock);
            snprintf(s->msg_buf, sizeof(s->msg_buf), "%s", err_buf);
            s->job_state = ASYNC_FAILED;
            SetEvent(s->job_done_event);
            LeaveCriticalSection(&s->lock);
            continue;
        }

        if (is_prewarm && (cmd_json == NULL || cmd_json[0] == '\0')) {
            if (cmd_json) free(cmd_json);
            EnterCriticalSection(&s->lock);
            s->msg_buf[0] = '\0';
            s->job_state = ASYNC_COMPLETED;
            SetEvent(s->job_done_event);
            LeaveCriticalSection(&s->lock);
            continue;
        }

        EnterCriticalSection(&s->lock);
        uint64_t shm = s->shm_handle;
        uint64_t pipe = s->pipe_handle;
        int32_t cancelled_after_load = (s->cancel_requested != 0);
        int32_t shm_write_err = 0;
        if (!cancelled_after_load) {
            huiyu_sd_shm_reset_cancel(shm);
            if (has_init && s->req_init_buf != NULL && s->req_init_len > 0) {
                if (huiyu_sd_shm_write_pixels(shm, 0, s->req_init_buf, s->req_init_len) != 0) {
                    shm_write_err = 1;
                }
                if (!shm_write_err && has_mask && s->req_mask_buf != NULL && s->req_mask_len > 0) {
                    if (huiyu_sd_shm_write_pixels(shm, s->req_init_len, s->req_mask_buf, s->req_mask_len) != 0) {
                        shm_write_err = 1;
                    }
                }
            }
            if (!shm_write_err) {
                s->job_state = ASYNC_RUNNING;
            }
        }
        LeaveCriticalSection(&s->lock);

        if (cancelled_after_load) {
            free(cmd_json);
            EnterCriticalSection(&s->lock);
            s->job_state = ASYNC_CANCELLED;
            s->cancel_ack_us = 0;
            SetEvent(s->job_done_event);
            LeaveCriticalSection(&s->lock);
            continue;
        }
        if (shm_write_err) {
            free(cmd_json);
            EnterCriticalSection(&s->lock);
            snprintf(s->msg_buf, sizeof(s->msg_buf), "failed to stage img2img/mask pixels into SHM");
            s->job_state = ASYNC_FAILED;
            SetEvent(s->job_done_event);
            LeaveCriticalSection(&s->lock);
            continue;
        }

        size_t cmd_len = strlen(cmd_json);
        int send_rc = (cmd_len == 0 || cmd_len > (size_t)MAX_CONTROL_FRAME)
            ? -1
            : huiyu_sd_pipe_send_frame(pipe, (const uint8_t *)cmd_json, (uint32_t)cmd_len);
        free(cmd_json);
        if (send_rc != 0) {
            async_teardown_worker(s);
            EnterCriticalSection(&s->lock);
            snprintf(s->msg_buf, sizeof(s->msg_buf), "failed to send generate command to worker");
            s->job_state = ASYNC_FAILED;
            SetEvent(s->job_done_event);
            LeaveCriticalSection(&s->lock);
            continue;
        }

        for (;;) {
            uint32_t flen = 0;
            if (huiyu_sd_pipe_recv_frame(pipe, (uint8_t *)frame_buf, 65535u, &flen) != 0) {
                DWORD exit_code = 0;
                int has_exit_code = 0;
                int32_t was_cancelling = 0;
                EnterCriticalSection(&s->lock);
                was_cancelling = (s->cancel_requested != 0);
                uint64_t ch = s->child_handle;
                if (ch != 0) {
                    HuiyuChildProc *cp = (HuiyuChildProc *)(uintptr_t)ch;
                    if (cp->process != NULL) {
                        WaitForSingleObject(cp->process, 500);
                        if (GetExitCodeProcess(cp->process, &exit_code)) {
                            has_exit_code = 1;
                        }
                    }
                }
                LeaveCriticalSection(&s->lock);

                async_teardown_worker(s);
                EnterCriticalSection(&s->lock);
                if (was_cancelling) {
                    s->msg_buf[0] = '\0';
                    s->job_state = ASYNC_CANCELLED;
                } else {
                    if (has_exit_code) {
                        snprintf(
                            s->msg_buf,
                            sizeof(s->msg_buf),
                            "worker pipe disconnected mid-render (exit_code=0x%08lX)",
                            (unsigned long)exit_code
                        );
                    } else {
                        snprintf(s->msg_buf, sizeof(s->msg_buf), "worker pipe disconnected mid-render");
                    }
                    s->job_state = ASYNC_FAILED;
                }
                SetEvent(s->job_done_event);
                LeaveCriticalSection(&s->lock);
                break;
            }
            frame_buf[flen] = '\0';
            char ev[64];
            json_find_str(frame_buf, "\"event\":\"", ev, sizeof(ev));

            if (strcmp(ev, "progress") == 0) {
                uint64_t step = json_find_u64(frame_buf, "\"step\":");
                uint64_t tot = json_find_u64(frame_buf, "\"total\":");
                uint32_t pw = (uint32_t)json_find_u64(frame_buf, "\"preview_w\":");
                uint32_t ph = (uint32_t)json_find_u64(frame_buf, "\"preview_h\":");
                uint64_t pseq = json_find_u64(frame_buf, "\"preview_seq\":");
                EnterCriticalSection(&s->lock);
                s->current_step = (LONG)step;
                if (tot > 0) {
                    s->total_steps = (LONG)tot;
                }
                if (pseq > 0 && pw > 0 && ph > 0) {
                    s->preview_width = pw;
                    s->preview_height = ph;
                    s->preview_seq = pseq;
                }
                LeaveCriticalSection(&s->lock);
            } else if (strcmp(ev, "decoding") == 0) {
                InterlockedExchange(&s->job_state, ASYNC_DECODING);
            } else if (strcmp(ev, "complete") == 0) {
                uint32_t ow = (uint32_t)json_find_u64(frame_buf, "\"width\":");
                uint32_t oh = (uint32_t)json_find_u64(frame_buf, "\"height\":");
                uint64_t sms = json_find_u64(frame_buf, "\"sampling_ms\":");
                uint64_t vms = json_find_u64(frame_buf, "\"vae_decode_ms\":");
                EnterCriticalSection(&s->lock);
                s->out_width = ow;
                s->out_height = oh;
                s->sampling_ms = sms;
                s->vae_decode_ms = vms;
                s->msg_buf[0] = '\0';
                s->job_state = ASYNC_COMPLETED;
                SetEvent(s->job_done_event);
                LeaveCriticalSection(&s->lock);
                break;
            } else if (strcmp(ev, "cancelled") == 0) {
                uint64_t ack_us = json_find_u64(frame_buf, "\"cancel_ack_us\":");
                EnterCriticalSection(&s->lock);
                s->cancel_ack_us = ack_us;
                s->job_state = ASYNC_CANCELLED;
                SetEvent(s->job_done_event);
                LeaveCriticalSection(&s->lock);
                break;
            } else {
                char msg[384];
                json_find_str(frame_buf, "\"message\":\"", msg, sizeof(msg));
                EnterCriticalSection(&s->lock);
                snprintf(s->msg_buf, sizeof(s->msg_buf), "%s", msg[0] ? msg : "worker error");
                s->job_state = ASYNC_FAILED;
                SetEvent(s->job_done_event);
                LeaveCriticalSection(&s->lock);
                break;
            }
        }
    }

    async_teardown_worker(s);
    free(frame_buf);
    return 0;
}

int32_t huiyu_sd_async_create(
    const char *launch_base_json,
    uint64_t shm_bytes,
    uint64_t *out_handle
) {
    if (launch_base_json == NULL || launch_base_json[0] != '{' || out_handle == NULL || shm_bytes == 0) {
        return -1;
    }
    *out_handle = 0;
    HuiyuSdAsyncSession *s = (HuiyuSdAsyncSession *)calloc(1, sizeof(HuiyuSdAsyncSession));
    if (s == NULL) {
        return -2;
    }
    size_t blen = strlen(launch_base_json);
    s->launch_base_json = (char *)malloc(blen + 1);
    if (s->launch_base_json == NULL) {
        free(s);
        return -2;
    }
    memcpy(s->launch_base_json, launch_base_json, blen + 1);
    s->shm_bytes = shm_bytes;
    InitializeCriticalSection(&s->lock);
    s->wake_event = CreateEventA(NULL, FALSE, FALSE, NULL);
    s->job_done_event = CreateEventA(NULL, TRUE, TRUE, NULL);
    if (s->wake_event == NULL || s->job_done_event == NULL) {
        if (s->wake_event) CloseHandle(s->wake_event);
        if (s->job_done_event) CloseHandle(s->job_done_event);
        DeleteCriticalSection(&s->lock);
        free(s->launch_base_json);
        free(s);
        return -3;
    }
    s->thread_handle = CreateThread(NULL, 0, sd_async_thread_proc, s, 0, NULL);
    if (s->thread_handle == NULL) {
        CloseHandle(s->wake_event);
        CloseHandle(s->job_done_event);
        DeleteCriticalSection(&s->lock);
        free(s->launch_base_json);
        free(s);
        return -4;
    }
    *out_handle = (uint64_t)(uintptr_t)s;
    return 0;
}

int32_t huiyu_sd_async_submit(
    uint64_t handle,
    int32_t width,
    int32_t height,
    int32_t steps,
    int32_t is_prewarm,
    const char *cmd_json,
    const uint8_t *init_rgb,
    uint64_t init_rgb_len,
    const uint8_t *mask_gray,
    uint64_t mask_gray_len,
    uint64_t *out_seq
) {
    if (handle == 0 || out_seq == NULL || (!is_prewarm && cmd_json == NULL)) {
        return -1;
    }
    *out_seq = 0;
    HuiyuSdAsyncSession *s = (HuiyuSdAsyncSession *)(uintptr_t)handle;
    EnterCriticalSection(&s->lock);
    LONG st = s->job_state;
    if (st == ASYNC_QUEUED || st == ASYNC_LOADING || st == ASYNC_RUNNING || st == ASYNC_DECODING) {
        LeaveCriticalSection(&s->lock);
        return -10;
    }
    if (!is_prewarm) {
        uint64_t px_count = (uint64_t)width * (uint64_t)height;
        uint64_t pixel_bytes = px_count * 3ULL;
        uint64_t needed = (mask_gray_len > 0) ? (pixel_bytes + px_count) : pixel_bytes;
        if (width < 64 || height < 64 || needed > s->shm_bytes) {
            LeaveCriticalSection(&s->lock);
            return -11;
        }
        if (init_rgb_len > 0 && (init_rgb == NULL || init_rgb_len != pixel_bytes)) {
            LeaveCriticalSection(&s->lock);
            return -12;
        }
        if (mask_gray_len > 0 && (mask_gray == NULL || init_rgb_len == 0 || mask_gray_len != px_count)) {
            LeaveCriticalSection(&s->lock);
            return -13;
        }
    }

    if (s->req_init_buf != NULL) {
        free(s->req_init_buf);
        s->req_init_buf = NULL;
        s->req_init_len = 0;
    }
    if (s->req_mask_buf != NULL) {
        free(s->req_mask_buf);
        s->req_mask_buf = NULL;
        s->req_mask_len = 0;
    }
    if (s->req_cmd_json != NULL) {
        free(s->req_cmd_json);
        s->req_cmd_json = NULL;
    }
    if (cmd_json != NULL && cmd_json[0] != '\0') {
        size_t clen = strlen(cmd_json);
        s->req_cmd_json = (char *)malloc(clen + 1);
        if (s->req_cmd_json == NULL) {
            LeaveCriticalSection(&s->lock);
            return -14;
        }
        memcpy(s->req_cmd_json, cmd_json, clen + 1);
    }
    if (!is_prewarm && init_rgb_len > 0) {
        s->req_init_buf = (uint8_t *)malloc((size_t)init_rgb_len);
        if (s->req_init_buf == NULL) {
            LeaveCriticalSection(&s->lock);
            return -14;
        }
        memcpy(s->req_init_buf, init_rgb, (size_t)init_rgb_len);
        s->req_init_len = init_rgb_len;
    }
    if (!is_prewarm && mask_gray_len > 0) {
        s->req_mask_buf = (uint8_t *)malloc((size_t)mask_gray_len);
        if (s->req_mask_buf == NULL) {
            free(s->req_init_buf);
            s->req_init_buf = NULL;
            s->req_init_len = 0;
            LeaveCriticalSection(&s->lock);
            return -14;
        }
        memcpy(s->req_mask_buf, mask_gray, (size_t)mask_gray_len);
        s->req_mask_len = mask_gray_len;
    }

    LONG64 seq = s->active_seq + 1;
    s->active_seq = seq;
    s->job_state = ASYNC_QUEUED;
    s->current_step = 0;
    s->total_steps = steps;
    s->cancel_requested = 0;
    s->out_width = 0;
    s->out_height = 0;
    s->sampling_ms = 0;
    s->vae_decode_ms = 0;
    s->cancel_ack_us = 0;
    s->preview_width = 0;
    s->preview_height = 0;
    s->preview_seq = 0;
    s->msg_buf[0] = '\0';
    s->req_has_init = (!is_prewarm && init_rgb_len > 0) ? 1 : 0;
    s->req_has_mask = (!is_prewarm && mask_gray_len > 0) ? 1 : 0;
    s->req_is_prewarm = is_prewarm != 0 ? 1 : 0;
    ResetEvent(s->job_done_event);
    SetEvent(s->wake_event);
    LeaveCriticalSection(&s->lock);
    *out_seq = (uint64_t)seq;
    return 0;
}

int32_t huiyu_sd_async_cancel(uint64_t handle, uint64_t expected_seq) {
    if (handle == 0) {
        return -1;
    }
    HuiyuSdAsyncSession *s = (HuiyuSdAsyncSession *)(uintptr_t)handle;
    EnterCriticalSection(&s->lock);
    if ((uint64_t)s->active_seq != expected_seq) {
        LeaveCriticalSection(&s->lock);
        return -2;
    }
    LONG st = s->job_state;
    if (st != ASYNC_QUEUED && st != ASYNC_LOADING && st != ASYNC_RUNNING && st != ASYNC_DECODING) {
        LeaveCriticalSection(&s->lock);
        return 1;
    }
    s->cancel_requested = 1;
    uint64_t shm = s->shm_handle;
    if (shm != 0) {
        huiyu_sd_shm_signal_cancel(shm);
    }
    LeaveCriticalSection(&s->lock);
    return 0;
}

// Writes out13:
//  [0] state, [1] current_step, [2] total_steps, [3] out_width, [4] out_height,
//  [5] sampling_ms, [6] vae_decode_ms, [7] cancel_ack_us, [8] load_ms, [9] cancel_requested,
//  [10] preview_width, [11] preview_height, [12] preview_seq
int32_t huiyu_sd_async_poll(
    uint64_t handle,
    uint64_t expected_seq,
    uint64_t *out13,
    uint8_t *msg_buf,
    int32_t msg_cap,
    int32_t *out_msg_len
) {
    if (handle == 0 || out13 == NULL || out_msg_len == NULL) {
        return -1;
    }
    memset(out13, 0, sizeof(uint64_t) * 13);
    *out_msg_len = 0;
    HuiyuSdAsyncSession *s = (HuiyuSdAsyncSession *)(uintptr_t)handle;
    EnterCriticalSection(&s->lock);
    if ((uint64_t)s->active_seq != expected_seq) {
        LeaveCriticalSection(&s->lock);
        return -2;
    }
    out13[0] = (uint64_t)s->job_state;
    out13[1] = (uint64_t)(s->current_step > 0 ? s->current_step : 0);
    out13[2] = (uint64_t)(s->total_steps > 0 ? s->total_steps : 0);
    out13[3] = (uint64_t)s->out_width;
    out13[4] = (uint64_t)s->out_height;
    out13[5] = s->sampling_ms;
    out13[6] = s->vae_decode_ms;
    out13[7] = s->cancel_ack_us;
    out13[8] = s->load_ms;
    out13[9] = (uint64_t)(s->cancel_requested != 0 ? 1 : 0);
    out13[10] = (uint64_t)s->preview_width;
    out13[11] = (uint64_t)s->preview_height;
    out13[12] = s->preview_seq;
    if (s->msg_buf[0] != '\0' && msg_buf != NULL && msg_cap > 0) {
        size_t n = strlen(s->msg_buf);
        if (n > (size_t)msg_cap) {
            n = (size_t)msg_cap;
        }
        memcpy(msg_buf, s->msg_buf, n);
        *out_msg_len = (int32_t)n;
    }
    LeaveCriticalSection(&s->lock);
    return 0;
}

int32_t huiyu_sd_async_read_preview(uint64_t handle, uint64_t expected_seq, uint8_t *dst, uint64_t len) {
    if (handle == 0 || dst == NULL || len == 0) {
        return -1;
    }
    HuiyuSdAsyncSession *s = (HuiyuSdAsyncSession *)(uintptr_t)handle;
    EnterCriticalSection(&s->lock);
    if ((uint64_t)s->active_seq != expected_seq || s->shm_handle == 0) {
        LeaveCriticalSection(&s->lock);
        return -2;
    }
    HuiyuShmSlot *slot = (HuiyuShmSlot *)(uintptr_t)s->shm_handle;
    int32_t rc = shm_read_preview(slot, dst, len);
    LeaveCriticalSection(&s->lock);
    return rc;
}

int32_t huiyu_sd_async_read_pixels(uint64_t handle, uint64_t expected_seq, uint8_t *dst, uint64_t len) {
    if (handle == 0 || dst == NULL) {
        return -1;
    }
    HuiyuSdAsyncSession *s = (HuiyuSdAsyncSession *)(uintptr_t)handle;
    EnterCriticalSection(&s->lock);
    if ((uint64_t)s->active_seq != expected_seq || s->job_state != ASYNC_COMPLETED || s->shm_handle == 0) {
        LeaveCriticalSection(&s->lock);
        return -2;
    }
    int32_t rc = huiyu_sd_shm_read_pixels(s->shm_handle, 0, dst, len);
    LeaveCriticalSection(&s->lock);
    return rc;
}

int32_t huiyu_sd_async_wait_done(uint64_t handle, uint32_t timeout_ms) {
    if (handle == 0) {
        return -1;
    }
    HuiyuSdAsyncSession *s = (HuiyuSdAsyncSession *)(uintptr_t)handle;
    DWORD rc = WaitForSingleObject(s->job_done_event, (DWORD)timeout_ms);
    if (rc == WAIT_OBJECT_0) {
        return 0;
    }
    if (rc == WAIT_TIMEOUT) {
        return 1;
    }
    return -1;
}

uint32_t huiyu_sd_async_worker_pid(uint64_t handle) {
    if (handle == 0) {
        return 0;
    }
    HuiyuSdAsyncSession *s = (HuiyuSdAsyncSession *)(uintptr_t)handle;
    EnterCriticalSection(&s->lock);
    uint32_t pid = s->worker_ready ? s->worker_pid : 0;
    LeaveCriticalSection(&s->lock);
    return pid;
}

int32_t huiyu_sd_async_close(uint64_t handle) {
    if (handle == 0) {
        return 0;
    }
    HuiyuSdAsyncSession *s = (HuiyuSdAsyncSession *)(uintptr_t)handle;
    InterlockedExchange(&s->shutdown_flag, 1);
    EnterCriticalSection(&s->lock);
    s->cancel_requested = 1;
    if (s->shm_handle != 0) {
        huiyu_sd_shm_signal_cancel(s->shm_handle);
    }
    LeaveCriticalSection(&s->lock);
    if (s->wake_event != NULL) {
        SetEvent(s->wake_event);
    }
    if (s->thread_handle != NULL) {
        WaitForSingleObject(s->thread_handle, 8000);
        CloseHandle(s->thread_handle);
    }
    if (s->wake_event != NULL) {
        CloseHandle(s->wake_event);
    }
    if (s->job_done_event != NULL) {
        CloseHandle(s->job_done_event);
    }
    if (s->req_init_buf != NULL) {
        free(s->req_init_buf);
    }
    if (s->req_mask_buf != NULL) {
        free(s->req_mask_buf);
    }
    if (s->req_cmd_json != NULL) {
        free(s->req_cmd_json);
    }
    if (s->launch_base_json != NULL) {
        free(s->launch_base_json);
    }
    DeleteCriticalSection(&s->lock);
    free(s);
    return 0;
}

// --- Bit-exact AMD 5-point RCAS (matches Rust `anima_rcas.rs`, non-FMA FP32) ---

static void rcas_sharpen_band(
    const uint8_t *src,
    uint8_t *dst,
    uint32_t width,
    uint32_t height,
    uint32_t channels,
    float strength,
    uint32_t y_start,
    uint32_t y_end,
    const float rgb_unit[256]
) {
    size_t stride = (size_t)width * (size_t)channels;
    for (uint32_t y = y_start; y < y_end; ++y) {
        uint32_t north = (y == 0u) ? (height > 1u ? 1u : 0u) : (y - 1u);
        uint32_t south = (y + 1u == height) ? (height > 1u ? y - 1u : 0u) : (y + 1u);
        const uint8_t *center_row = src + (size_t)y * stride;
        const uint8_t *north_row = src + (size_t)north * stride;
        const uint8_t *south_row = src + (size_t)south * stride;
        uint8_t *out_row = dst + (size_t)y * stride;
        for (uint32_t x = 0u; x < width; ++x) {
            uint32_t west = (x == 0u) ? (width > 1u ? 1u : 0u) : (x - 1u);
            uint32_t east = (x + 1u == width) ? (width > 1u ? x - 1u : 0u) : (x + 1u);
            size_t o = (size_t)x * (size_t)channels;
            size_t wo = (size_t)west * (size_t)channels;
            size_t eo = (size_t)east * (size_t)channels;
            float lobe = 0.0f;
            for (size_t i = 0; i < 3; ++i) {
                uint8_t c = center_row[o + i];
                uint8_t n = north_row[o + i];
                uint8_t s = south_row[o + i];
                uint8_t e = center_row[eo + i];
                uint8_t w = center_row[wo + i];
                uint8_t lo_u = c;
                if (n < lo_u) lo_u = n;
                if (s < lo_u) lo_u = s;
                if (e < lo_u) lo_u = e;
                if (w < lo_u) lo_u = w;
                uint8_t hi_u = c;
                if (n > hi_u) hi_u = n;
                if (s > hi_u) hi_u = s;
                if (e > hi_u) hi_u = e;
                if (w > hi_u) hi_u = w;
                float low = rgb_unit[lo_u];
                float high = rgb_unit[hi_u];
                float four_hi = 4.0f * high;
                float dark = (-low) / (four_hi + 1e-6f);
                float one_m_hi = 1.0f - high;
                float one_m_lo = 1.0f - low;
                float four_oml = 4.0f * one_m_lo;
                float light = (-one_m_hi) / (four_oml + 1e-6f);
                float ch_lobe = (dark > light) ? dark : light;
                if (ch_lobe < lobe) lobe = ch_lobe;
            }
            float scaled_lobe = lobe * strength;
            if (scaled_lobe < -0.1875f) scaled_lobe = -0.1875f;
            if (scaled_lobe > 0.0f) scaled_lobe = 0.0f;
            float four_lobe = 4.0f * scaled_lobe;
            float normalize = 1.0f / (1.0f + four_lobe);
            for (size_t i = 0; i < 3; ++i) {
                float ns = rgb_unit[north_row[o + i]] + rgb_unit[south_row[o + i]];
                float nse = ns + rgb_unit[center_row[eo + i]];
                float neighbors = nse + rgb_unit[center_row[wo + i]];
                float weighted = neighbors * scaled_lobe;
                float sum = rgb_unit[center_row[o + i]] + weighted;
                float value = sum * normalize;
                if (value < 0.0f) value = 0.0f;
                if (value > 1.0f) value = 1.0f;
                float scaled = value * 255.0f;
                uint8_t truncated = (uint8_t)scaled;
                uint8_t carry = ((scaled - (float)truncated) >= 0.5f) ? 1u : 0u;
                out_row[o + i] = (uint8_t)(truncated + carry);
            }
            if (channels == 4u) {
                out_row[o + 3] = center_row[o + 3];
            }
        }
    }
}

typedef struct {
    const uint8_t *src;
    uint8_t *dst;
    uint32_t width;
    uint32_t height;
    uint32_t channels;
    float strength;
    uint32_t y_start;
    uint32_t y_end;
    const float *rgb_unit;
} RcasThreadJob;

#if defined(_M_X64) || defined(__x86_64__)
HUIYU_TARGET_AVX2
static inline void rcas_deinterleave_row_rgb24(
    const uint8_t *src,
    uint8_t *r_dst,
    uint8_t *g_dst,
    uint8_t *b_dst,
    uint32_t width
) {
    // 16 RGB24 pixels (48 bytes) -> 16 R, 16 G, 16 B bytes per iteration
    const __m128i sr0 = _mm_setr_epi8(0, 3, 6, 9, 12, 15, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1);
    const __m128i sr1 = _mm_setr_epi8(-1, -1, -1, -1, -1, -1, 2, 5, 8, 11, 14, -1, -1, -1, -1, -1);
    const __m128i sr2 = _mm_setr_epi8(-1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, 1, 4, 7, 10, 13);
    const __m128i sg0 = _mm_setr_epi8(1, 4, 7, 10, 13, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1);
    const __m128i sg1 = _mm_setr_epi8(-1, -1, -1, -1, -1, 0, 3, 6, 9, 12, 15, -1, -1, -1, -1, -1);
    const __m128i sg2 = _mm_setr_epi8(-1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, 2, 5, 8, 11, 14);
    const __m128i sb0 = _mm_setr_epi8(2, 5, 8, 11, 14, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1);
    const __m128i sb1 = _mm_setr_epi8(-1, -1, -1, -1, -1, 1, 4, 7, 10, 13, -1, -1, -1, -1, -1, -1);
    const __m128i sb2 = _mm_setr_epi8(-1, -1, -1, -1, -1, -1, -1, -1, -1, -1, 0, 3, 6, 9, 12, 15);
    uint32_t x = 0u;
    for (; x + 16u <= width; x += 16u) {
        const uint8_t *p = src + (size_t)x * 3u;
        __m128i v0 = _mm_loadu_si128((const __m128i *)(p + 0u));
        __m128i v1 = _mm_loadu_si128((const __m128i *)(p + 16u));
        __m128i v2 = _mm_loadu_si128((const __m128i *)(p + 32u));
        __m128i r = _mm_or_si128(_mm_or_si128(_mm_shuffle_epi8(v0, sr0), _mm_shuffle_epi8(v1, sr1)), _mm_shuffle_epi8(v2, sr2));
        __m128i g = _mm_or_si128(_mm_or_si128(_mm_shuffle_epi8(v0, sg0), _mm_shuffle_epi8(v1, sg1)), _mm_shuffle_epi8(v2, sg2));
        __m128i b = _mm_or_si128(_mm_or_si128(_mm_shuffle_epi8(v0, sb0), _mm_shuffle_epi8(v1, sb1)), _mm_shuffle_epi8(v2, sb2));
        _mm_storeu_si128((__m128i *)(r_dst + x), r);
        _mm_storeu_si128((__m128i *)(g_dst + x), g);
        _mm_storeu_si128((__m128i *)(b_dst + x), b);
    }
    for (; x < width; ++x) {
        r_dst[x] = src[(size_t)x * 3u + 0u];
        g_dst[x] = src[(size_t)x * 3u + 1u];
        b_dst[x] = src[(size_t)x * 3u + 2u];
    }
    // Mirror 1-pixel horizontal borders into left/right sentinel slots
    uint32_t wl = (width > 1u) ? 1u : 0u;
    uint32_t er = (width > 1u) ? (width - 2u) : 0u;
    r_dst[-1] = r_dst[wl]; g_dst[-1] = g_dst[wl]; b_dst[-1] = b_dst[wl];
    r_dst[width] = r_dst[er]; g_dst[width] = g_dst[er]; b_dst[width] = b_dst[er];
}

HUIYU_TARGET_AVX2
static inline void rcas_deinterleave_row_rgba32(
    const uint8_t *src,
    uint8_t *r_dst,
    uint8_t *g_dst,
    uint8_t *b_dst,
    uint32_t width
) {
    const __m128i sr0 = _mm_setr_epi8(0, 4, 8, 12, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1);
    const __m128i sg0 = _mm_setr_epi8(1, 5, 9, 13, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1);
    const __m128i sb0 = _mm_setr_epi8(2, 6, 10, 14, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1);
    uint32_t x = 0u;
    for (; x + 8u <= width; x += 8u) {
        const uint8_t *p = src + (size_t)x * 4u;
        __m128i v0 = _mm_loadu_si128((const __m128i *)(p + 0u));
        __m128i v1 = _mm_loadu_si128((const __m128i *)(p + 16u));
        __m128i r = _mm_or_si128(_mm_shuffle_epi8(v0, sr0), _mm_slli_si128(_mm_shuffle_epi8(v1, sr0), 4));
        __m128i g = _mm_or_si128(_mm_shuffle_epi8(v0, sg0), _mm_slli_si128(_mm_shuffle_epi8(v1, sg0), 4));
        __m128i b = _mm_or_si128(_mm_shuffle_epi8(v0, sb0), _mm_slli_si128(_mm_shuffle_epi8(v1, sb0), 4));
        _mm_storel_epi64((__m128i *)(r_dst + x), r);
        _mm_storel_epi64((__m128i *)(g_dst + x), g);
        _mm_storel_epi64((__m128i *)(b_dst + x), b);
    }
    for (; x < width; ++x) {
        r_dst[x] = src[(size_t)x * 4u + 0u];
        g_dst[x] = src[(size_t)x * 4u + 1u];
        b_dst[x] = src[(size_t)x * 4u + 2u];
    }
    uint32_t wl = (width > 1u) ? 1u : 0u;
    uint32_t er = (width > 1u) ? (width - 2u) : 0u;
    r_dst[-1] = r_dst[wl]; g_dst[-1] = g_dst[wl]; b_dst[-1] = b_dst[wl];
    r_dst[width] = r_dst[er]; g_dst[width] = g_dst[er]; b_dst[width] = b_dst[er];
}

HUIYU_TARGET_AVX2
static inline void rcas_reinterleave8_rgb24(
    uint8_t *dst,
    __m128i r8,
    __m128i g8,
    __m128i b8
) {
    const __m128i ir0 = _mm_setr_epi8(0, -1, -1, 1, -1, -1, 2, -1, -1, 3, -1, -1, 4, -1, -1, 5);
    const __m128i ig0 = _mm_setr_epi8(-1, 0, -1, -1, 1, -1, -1, 2, -1, -1, 3, -1, -1, 4, -1, -1);
    const __m128i ib0 = _mm_setr_epi8(-1, -1, 0, -1, -1, 1, -1, -1, 2, -1, -1, 3, -1, -1, 4, -1);
    const __m128i ir1 = _mm_setr_epi8(-1, -1, 6, -1, -1, 7, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1);
    const __m128i ig1 = _mm_setr_epi8(5, -1, -1, 6, -1, -1, 7, -1, -1, -1, -1, -1, -1, -1, -1, -1);
    const __m128i ib1 = _mm_setr_epi8(-1, 5, -1, -1, 6, -1, -1, 7, -1, -1, -1, -1, -1, -1, -1, -1);
    __m128i lo = _mm_or_si128(_mm_or_si128(_mm_shuffle_epi8(r8, ir0), _mm_shuffle_epi8(g8, ig0)), _mm_shuffle_epi8(b8, ib0));
    __m128i hi = _mm_or_si128(_mm_or_si128(_mm_shuffle_epi8(r8, ir1), _mm_shuffle_epi8(g8, ig1)), _mm_shuffle_epi8(b8, ib1));
    _mm_storeu_si128((__m128i *)dst, lo);
    _mm_storel_epi64((__m128i *)(dst + 16), hi);
}

HUIYU_TARGET_AVX2
static inline __m256 rcas_rcp_nr_ps(__m256 d, __m256 v_two) {
    __m256 r = _mm256_rcp_ps(d);
    return _mm256_mul_ps(r, _mm256_sub_ps(v_two, _mm256_mul_ps(d, r)));
}

HUIYU_TARGET_AVX2
static inline __m128i rcas_pack_255_to_u8(__m256 val, __m256 v_zero, __m256 v_255, __m256 v_half) {
    val = _mm256_min_ps(v_255, _mm256_max_ps(v_zero, val));
    __m256i res = _mm256_cvttps_epi32(_mm256_add_ps(val, v_half));
    __m128i lo = _mm256_castsi256_si128(res);
    __m128i hi = _mm256_extracti128_si256(res, 1);
    __m128i p16 = _mm_packus_epi32(lo, hi);
    return _mm_packus_epi16(p16, p16);
}

HUIYU_TARGET_AVX2
static void rcas_sharpen_band_avx2(
    const uint8_t *src,
    uint8_t *dst,
    uint32_t width,
    uint32_t height,
    uint32_t channels,
    float strength,
    uint32_t y_start,
    uint32_t y_end,
    const float rgb_unit[256]
) {
    if (y_start >= y_end) return;
    size_t stride = (size_t)width * (size_t)channels;
    // L1-resident 3-row planar ring buffer (16B left pad + width + 32B right pad per plane).
    // Deinterleaves every source row once instead of 3x and eliminates cross-lane shifts.
    size_t plane_pitch = ((size_t)width + 48u + 31u) & ~(size_t)31u;
    uint8_t *ring_mem = (uint8_t *)malloc(9u * plane_pitch);
    if (ring_mem == NULL) {
        rcas_sharpen_band(src, dst, width, height, channels, strength, y_start, y_end, rgb_unit);
        return;
    }
    uint8_t *planes[3][3];
    for (int r = 0; r < 3; ++r) {
        for (int c = 0; c < 3; ++c) {
            planes[r][c] = ring_mem + (size_t)(r * 3 + c) * plane_pitch + 16u;
        }
    }

    const __m256 v_zero = _mm256_setzero_ps();
    const __m256 v_two = _mm256_set1_ps(2.0f);
    const __m256 v_four = _mm256_set1_ps(4.0f);
    const __m256 v_255 = _mm256_set1_ps(255.0f);
    const __m256 v_eps255 = _mm256_set1_ps(255.0f * 1e-6f);
    const __m256 v_str = _mm256_set1_ps(strength);
    const __m256 v_max_lobe = _mm256_set1_ps(0.1875f);
    const __m256 v_half = _mm256_set1_ps(0.5f);
    const __m128i v_ff = _mm_set1_epi8((char)-1);
    const __m128i v_one8 = _mm_set1_epi8(1);
    const __m128i sa0 = _mm_setr_epi8(3, 7, 11, 15, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1);

    // Prime north, center, south for y = y_start
    uint32_t y_n0 = (y_start == 0u) ? (height > 1u ? 1u : 0u) : (y_start - 1u);
    uint32_t y_c0 = y_start;
    uint32_t y_s0 = (y_start + 1u == height) ? (height > 1u ? y_start - 1u : 0u) : (y_start + 1u);
    if (channels == 3u) {
        rcas_deinterleave_row_rgb24(src + (size_t)y_n0 * stride, planes[0][0], planes[0][1], planes[0][2], width);
        rcas_deinterleave_row_rgb24(src + (size_t)y_c0 * stride, planes[1][0], planes[1][1], planes[1][2], width);
        rcas_deinterleave_row_rgb24(src + (size_t)y_s0 * stride, planes[2][0], planes[2][1], planes[2][2], width);
    } else {
        rcas_deinterleave_row_rgba32(src + (size_t)y_n0 * stride, planes[0][0], planes[0][1], planes[0][2], width);
        rcas_deinterleave_row_rgba32(src + (size_t)y_c0 * stride, planes[1][0], planes[1][1], planes[1][2], width);
        rcas_deinterleave_row_rgba32(src + (size_t)y_s0 * stride, planes[2][0], planes[2][1], planes[2][2], width);
    }
    int idx_n = 0, idx_c = 1, idx_s = 2;

    for (uint32_t y = y_start; y < y_end; ++y) {
        if (y > y_start) {
            uint32_t south = (y + 1u == height) ? (height > 1u ? y - 1u : 0u) : (y + 1u);
            int old_n = idx_n;
            idx_n = idx_c;
            idx_c = idx_s;
            idx_s = old_n;
            if (south == y - 1u) {
                idx_s = idx_n;
            } else if (channels == 3u) {
                rcas_deinterleave_row_rgb24(src + (size_t)south * stride, planes[idx_s][0], planes[idx_s][1], planes[idx_s][2], width);
            } else {
                rcas_deinterleave_row_rgba32(src + (size_t)south * stride, planes[idx_s][0], planes[idx_s][1], planes[idx_s][2], width);
            }
        }

        const uint8_t *center_row = src + (size_t)y * stride;
        uint8_t *out_row = dst + (size_t)y * stride;

        uint32_t x = 0u;
        // Full 8-pixel AVX2 loop:
        // 1) Exact integer reduction: num = min(lo, 255-hi) <= 127, den = min(hi, 255-lo) <= 255
        // 2) Exact 16-bit integer cross-multiply finds max_i(num_i / den_i) with 0 FP ops (num*den <= 32385 < 32767)
        // 3) Single fused reciprocal inv_D = rcp_nr(d4 - 4*sn) computes both norm & sl*norm (16 vdivps -> 1 rcp_nr!)
        for (; x + 8u <= width; x += 8u) {
            __m128i c8_arr[3], nb16_arr[3];
            __m128i best_num16 = _mm_setzero_si128();
            __m128i best_den16 = _mm_set1_epi16(1);
            for (int i = 0; i < 3; ++i) {
                const uint8_t *cp = planes[idx_c][i] + x;
                const uint8_t *np = planes[idx_n][i] + x;
                const uint8_t *sp = planes[idx_s][i] + x;
                __m128i c8 = _mm_loadl_epi64((const __m128i *)cp);
                __m128i n8 = _mm_loadl_epi64((const __m128i *)np);
                __m128i s8 = _mm_loadl_epi64((const __m128i *)sp);
                __m128i w8 = _mm_loadl_epi64((const __m128i *)(cp - 1));
                __m128i e8 = _mm_loadl_epi64((const __m128i *)(cp + 1));

                __m128i lo8 = _mm_min_epu8(_mm_min_epu8(c8, _mm_min_epu8(n8, s8)), _mm_min_epu8(w8, e8));
                __m128i hi8 = _mm_max_epu8(_mm_max_epu8(c8, _mm_max_epu8(n8, s8)), _mm_max_epu8(w8, e8));

                c8_arr[i] = c8;
                __m128i ns16 = _mm_add_epi16(_mm_cvtepu8_epi16(n8), _mm_cvtepu8_epi16(s8));
                __m128i ew16 = _mm_add_epi16(_mm_cvtepu8_epi16(e8), _mm_cvtepu8_epi16(w8));
                nb16_arr[i] = _mm_add_epi16(ns16, ew16);

                __m128i num8 = _mm_min_epu8(lo8, _mm_sub_epi8(v_ff, hi8));
                // When den8 == 0, num8 == 0 always, so clamping den8 to >= 1 preserves 0/1 == 0 exactly.
                __m128i den8 = _mm_max_epu8(_mm_min_epu8(hi8, _mm_sub_epi8(v_ff, lo8)), v_one8);
                __m128i num16 = _mm_cvtepu8_epi16(num8);
                __m128i den16 = _mm_cvtepu8_epi16(den8);
                if (i == 0) {
                    best_num16 = num16;
                    best_den16 = den16;
                } else {
                    __m128i lhs = _mm_mullo_epi16(num16, best_den16);
                    __m128i rhs = _mm_mullo_epi16(best_num16, den16);
                    __m128i take = _mm_cmpgt_epi16(lhs, rhs);
                    best_num16 = _mm_blendv_epi8(best_num16, num16, take);
                    best_den16 = _mm_blendv_epi8(best_den16, den16, take);
                }
            }

            __m256 num_f = _mm256_cvtepi32_ps(_mm256_cvtepu16_epi32(best_num16));
            __m256 d4 = _mm256_add_ps(_mm256_mul_ps(v_four, _mm256_cvtepi32_ps(_mm256_cvtepu16_epi32(best_den16))), v_eps255);
            __m256 sn = _mm256_min_ps(_mm256_mul_ps(num_f, v_str), _mm256_mul_ps(v_max_lobe, d4));
            __m256 inv_D = rcas_rcp_nr_ps(_mm256_sub_ps(d4, _mm256_mul_ps(v_four, sn)), v_two);
            __m256 w_c = _mm256_mul_ps(d4, inv_D);
            __m256 w_nb = _mm256_mul_ps(_mm256_sub_ps(v_zero, sn), inv_D);

            __m128i out8[3];
            for (int i = 0; i < 3; ++i) {
                __m256 vc = _mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(c8_arr[i]));
                __m256 vnb = _mm256_cvtepi32_ps(_mm256_cvtepu16_epi32(nb16_arr[i]));
                __m256 val255 = _mm256_add_ps(_mm256_mul_ps(vc, w_c), _mm256_mul_ps(vnb, w_nb));
                out8[i] = rcas_pack_255_to_u8(val255, v_zero, v_255, v_half);
            }
            size_t base = (size_t)x * (size_t)channels;
            if (channels == 3u) {
                rcas_reinterleave8_rgb24(out_row + base, out8[0], out8[1], out8[2]);
            } else {
                __m128i v0 = _mm_loadu_si128((const __m128i *)(center_row + base));
                __m128i v1 = _mm_loadu_si128((const __m128i *)(center_row + base + 16));
                __m128i ca8 = _mm_or_si128(_mm_shuffle_epi8(v0, sa0), _mm_slli_si128(_mm_shuffle_epi8(v1, sa0), 4));
                __m128i rg = _mm_unpacklo_epi8(out8[0], out8[1]);
                __m128i ba = _mm_unpacklo_epi8(out8[2], ca8);
                _mm_storeu_si128((__m128i *)(out_row + base), _mm_unpacklo_epi16(rg, ba));
                _mm_storeu_si128((__m128i *)(out_row + base + 16), _mm_unpackhi_epi16(rg, ba));
            }
        }

        // Right tail pixels (< 8 pixels)
        for (; x < width; ++x) {
            size_t o = (size_t)x * (size_t)channels;
            float lobe = 0.0f;
            for (int i = 0; i < 3; ++i) {
                const uint8_t *cp = planes[idx_c][i];
                uint8_t c = cp[x], n = planes[idx_n][i][x], s = planes[idx_s][i][x], w = cp[(ptrdiff_t)x - 1], e = cp[x + 1u];
                uint8_t lo_u = c; if (n < lo_u) lo_u = n; if (s < lo_u) lo_u = s; if (e < lo_u) lo_u = e; if (w < lo_u) lo_u = w;
                uint8_t hi_u = c; if (n > hi_u) hi_u = n; if (s > hi_u) hi_u = s; if (e > hi_u) hi_u = e; if (w > hi_u) hi_u = w;
                float low = rgb_unit[lo_u], high = rgb_unit[hi_u];
                float dark = (-low) / (4.0f * high + 1e-6f);
                float light = (-(1.0f - high)) / (4.0f * (1.0f - low) + 1e-6f);
                float ch_lobe = (dark > light) ? dark : light;
                if (ch_lobe < lobe) lobe = ch_lobe;
            }
            float sl = lobe * strength; if (sl < -0.1875f) sl = -0.1875f; if (sl > 0.0f) sl = 0.0f;
            float norm = 1.0f / (1.0f + 4.0f * sl);
            for (int i = 0; i < 3; ++i) {
                const uint8_t *cp = planes[idx_c][i];
                float nb = ((rgb_unit[planes[idx_n][i][x]] + rgb_unit[planes[idx_s][i][x]]) + rgb_unit[cp[x + 1u]]) + rgb_unit[cp[(ptrdiff_t)x - 1]];
                float val = (rgb_unit[cp[x]] + nb * sl) * norm;
                if (val < 0.0f) val = 0.0f;
                if (val > 1.0f) val = 1.0f;
                float sc = val * 255.0f; uint8_t tr = (uint8_t)sc;
                out_row[o + (size_t)i] = (uint8_t)(tr + (((sc - (float)tr) >= 0.5f) ? 1u : 0u));
            }
            if (channels == 4u) out_row[o + 3] = center_row[o + 3];
        }
    }
    free(ring_mem);
}
#endif

static void rcas_worker_exec(RcasThreadJob *j) {
#if defined(_M_X64) || defined(__x86_64__)
    if (huiyu_cpu_has_avx2() && j->width >= 16u) {
        rcas_sharpen_band_avx2(j->src, j->dst, j->width, j->height, j->channels, j->strength, j->y_start, j->y_end, j->rgb_unit);
        return;
    }
#endif
    rcas_sharpen_band(j->src, j->dst, j->width, j->height, j->channels, j->strength, j->y_start, j->y_end, j->rgb_unit);
}

static void rcas_pool_task(uint32_t worker_idx, void *ctx) {
    RcasThreadJob *jobs = (RcasThreadJob *)ctx;
    rcas_worker_exec(&jobs[worker_idx]);
}

int32_t huiyu_sd_rcas_rgb8(
    const uint8_t *src,
    uint8_t *dst,
    uint32_t width,
    uint32_t height,
    uint32_t channels,
    float strength
) {
    if (src == NULL || dst == NULL || width == 0u || height == 0u || (channels != 3u && channels != 4u)) {
        return -1;
    }
    if (!(strength > 0.0f)) {
        memcpy(dst, src, (size_t)width * (size_t)height * (size_t)channels);
        return 0;
    }
    float rgb_unit[256];
    for (int i = 0; i < 256; ++i) {
        rgb_unit[i] = (float)i / 255.0f;
    }
    uint32_t workers = 1u;
    if (height >= 256u) {
        workers = height / 128u;
        uint32_t max_w = huiyu_cpu_pool_max_parallelism();
        if (workers > max_w) workers = max_w;
        if (workers > 16u) workers = 16u;
        if (workers < 1u) workers = 1u;
    }
    if (workers <= 1u) {
        RcasThreadJob j = { src, dst, width, height, channels, strength, 0u, height, rgb_unit };
        rcas_worker_exec(&j);
        return 0;
    }
    RcasThreadJob jobs[16];
    for (uint32_t t = 0u; t < workers; ++t) {
        uint32_t y0 = (uint32_t)(((uint64_t)height * (uint64_t)t) / (uint64_t)workers);
        uint32_t y1 = (uint32_t)(((uint64_t)height * (uint64_t)(t + 1u)) / (uint64_t)workers);
        jobs[t].src = src;
        jobs[t].dst = dst;
        jobs[t].width = width;
        jobs[t].height = height;
        jobs[t].channels = channels;
        jobs[t].strength = strength;
        jobs[t].y_start = y0;
        jobs[t].y_end = y1;
        jobs[t].rgb_unit = rgb_unit;
    }
    huiyu_cpu_pool_run(rcas_pool_task, jobs, workers);
    return 0;
}

// --- Separable Lanczos3 RGB8 Resizer (matches Rust `huiyu-core/src/image_resize.rs`) ---

typedef struct {
    uint32_t *starts;
    uint32_t *offsets;
    float *weights;
    uint32_t dst_len;
} LanczosSpans;

static float lanczos_sinc(float x) {
    if (x == 0.0f) return 1.0f;
    float angle = 3.14159265358979323846f * x;
    return sinf(angle) / angle;
}

static int build_lanczos3_spans(uint32_t src_len, uint32_t dst_len, LanczosSpans *out) {
    memset(out, 0, sizeof(*out));
    float ratio = (float)src_len / (float)dst_len;
    float scale = ratio > 1.0f ? ratio : 1.0f;
    float radius = 3.0f;
    float support = radius * scale;
    size_t max_taps = (size_t)ceilf(support * 2.0f) + 4u;
    out->starts = (uint32_t *)malloc((size_t)dst_len * sizeof(uint32_t));
    out->offsets = (uint32_t *)malloc(((size_t)dst_len + 1u) * sizeof(uint32_t));
    out->weights = (float *)malloc((size_t)dst_len * max_taps * sizeof(float));
    if (out->starts == NULL || out->offsets == NULL || out->weights == NULL) {
        free(out->starts);
        free(out->offsets);
        free(out->weights);
        memset(out, 0, sizeof(*out));
        return -1;
    }
    out->dst_len = dst_len;
    uint32_t wpos = 0u;
    out->offsets[0] = 0u;
    for (uint32_t index = 0u; index < dst_len; ++index) {
        float center = ((float)index + 0.5f) * ratio;
        float s_f = floorf(center - support);
        uint32_t start = (s_f <= 0.0f) ? 0u : (uint32_t)s_f;
        if (start >= src_len) start = src_len - 1u;
        float e_f = ceilf(center + support);
        uint32_t end = (e_f <= (float)(start + 1u)) ? (start + 1u) : (uint32_t)e_f;
        if (end > src_len) end = src_len;
        uint32_t w_start = wpos;
        float sum = 0.0f;
        for (uint32_t i = start; i < end; ++i) {
            float x = ((float)i - (center - 0.5f)) / scale;
            float ax = fabsf(x);
            float w = (ax >= radius) ? 0.0f : (lanczos_sinc(x) * lanczos_sinc(x / 3.0f));
            out->weights[wpos++] = w;
            sum += w;
        }
        if (sum != 0.0f) {
            for (uint32_t k = w_start; k < wpos; ++k) {
                out->weights[k] /= sum;
            }
        }
        out->starts[index] = start;
        out->offsets[index + 1u] = wpos;
    }
    return 0;
}

static void free_lanczos3_spans(LanczosSpans *sp) {
    free(sp->starts);
    free(sp->offsets);
    free(sp->weights);
    memset(sp, 0, sizeof(*sp));
}

static inline uint8_t lanczos_round_clamp_u8(float c) {
    union { uint32_t u; float f; } nb;
    nb.u = 0x3effFFFFu;
    if (c < 0.0f) c = 0.0f;
    if (c > 255.0f) c = 255.0f;
    return (uint8_t)(c + nb.f);
}

#if defined(_M_X64) || defined(__x86_64__)
HUIYU_TARGET_AVX2
static void lanczos3_resize_band_avx2(
    const uint8_t *src,
    uint32_t src_w,
    uint8_t *dst,
    size_t dst_stride_bytes,
    uint32_t dst_w,
    const LanczosSpans *rows,
    const LanczosSpans *cols,
    uint32_t y_start,
    uint32_t y_end
) {
    size_t src_stride = (size_t)src_w * 3u;
    float stack_scratch[4096];
    float *heap_scratch = NULL;
    float *scratch = stack_scratch;
    if (src_stride + 16u > 4096u) {
        heap_scratch = (float *)malloc((src_stride + 16u) * sizeof(float));
        if (heap_scratch == NULL) return;
        scratch = heap_scratch;
    }
    union { uint32_t u; float f; } nb;
    nb.u = 0x3effFFFFu;
    const __m128 v_zero = _mm_setzero_ps();
    const __m128 v_255 = _mm_set1_ps(255.0f);
    const __m128 v_nb = _mm_set1_ps(nb.f);
    const __m128i pack_rgb4 = _mm_setr_epi8(0, 1, 2, 4, 5, 6, 8, 9, 10, 12, 13, 14, -1, -1, -1, -1);

    for (uint32_t y = y_start; y < y_end; ++y) {
        uint32_t rstart = rows->starts[y];
        uint32_t rw0 = rows->offsets[y];
        uint32_t rw1 = rows->offsets[y + 1u];
        if (rw0 < rw1) {
            uint32_t taps = rw1 - rw0;
            const uint8_t *base_row = src + (size_t)rstart * src_stride;
            const float *rw = rows->weights + rw0;
            size_t i = 0u;
            // 32-byte (4 independent AVX2 accumulators) vertical pass hides FP add latency
            for (; i + 32u <= src_stride; i += 32u) {
                __m256 vw0 = _mm256_set1_ps(rw[0]);
                __m128i b0 = _mm_loadu_si128((const __m128i *)(base_row + i));
                __m128i b1 = _mm_loadu_si128((const __m128i *)(base_row + i + 16u));
                __m256 acc0 = _mm256_mul_ps(_mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(b0)), vw0);
                __m256 acc1 = _mm256_mul_ps(_mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(_mm_srli_si128(b0, 8))), vw0);
                __m256 acc2 = _mm256_mul_ps(_mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(b1)), vw0);
                __m256 acc3 = _mm256_mul_ps(_mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(_mm_srli_si128(b1, 8))), vw0);
                const uint8_t *rp = base_row + src_stride + i;
                for (uint32_t k = 1u; k < taps; ++k, rp += src_stride) {
                    __m256 vwk = _mm256_set1_ps(rw[k]);
                    __m128i bk0 = _mm_loadu_si128((const __m128i *)rp);
                    __m128i bk1 = _mm_loadu_si128((const __m128i *)(rp + 16u));
                    acc0 = _mm256_add_ps(acc0, _mm256_mul_ps(_mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(bk0)), vwk));
                    acc1 = _mm256_add_ps(acc1, _mm256_mul_ps(_mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(_mm_srli_si128(bk0, 8))), vwk));
                    acc2 = _mm256_add_ps(acc2, _mm256_mul_ps(_mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(bk1)), vwk));
                    acc3 = _mm256_add_ps(acc3, _mm256_mul_ps(_mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(_mm_srli_si128(bk1, 8))), vwk));
                }
                _mm256_storeu_ps(scratch + i, acc0);
                _mm256_storeu_ps(scratch + i + 8u, acc1);
                _mm256_storeu_ps(scratch + i + 16u, acc2);
                _mm256_storeu_ps(scratch + i + 24u, acc3);
            }
            for (; i + 16u <= src_stride; i += 16u) {
                __m256 vw0 = _mm256_set1_ps(rw[0]);
                __m128i b0 = _mm_loadu_si128((const __m128i *)(base_row + i));
                __m256 acc0 = _mm256_mul_ps(_mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(b0)), vw0);
                __m256 acc1 = _mm256_mul_ps(_mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(_mm_srli_si128(b0, 8))), vw0);
                for (uint32_t k = 1u; k < taps; ++k) {
                    __m256 vwk = _mm256_set1_ps(rw[k]);
                    __m128i bk = _mm_loadu_si128((const __m128i *)(base_row + (size_t)k * src_stride + i));
                    acc0 = _mm256_add_ps(acc0, _mm256_mul_ps(_mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(bk)), vwk));
                    acc1 = _mm256_add_ps(acc1, _mm256_mul_ps(_mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(_mm_srli_si128(bk, 8))), vwk));
                }
                _mm256_storeu_ps(scratch + i, acc0);
                _mm256_storeu_ps(scratch + i + 8u, acc1);
            }
            for (; i < src_stride; ++i) {
                float acc = (float)base_row[i] * rw[0];
                for (uint32_t k = 1u; k < taps; ++k) {
                    acc = acc + (float)base_row[(size_t)k * src_stride + i] * rw[k];
                }
                scratch[i] = acc;
            }
        } else {
            memset(scratch, 0, src_stride * sizeof(float));
        }

        uint8_t *out_row = dst + (size_t)y * dst_stride_bytes;
        uint32_t x = 0u;
        // 4-pixel-parallel horizontal pass breaks 4-cycle FP add latency chain & eliminates stack round-trips
        for (; x + 4u <= dst_w; x += 4u) {
            uint32_t o0 = cols->offsets[x + 0u], t0 = cols->offsets[x + 1u] - o0;
            uint32_t o1 = cols->offsets[x + 1u], t1 = cols->offsets[x + 2u] - o1;
            uint32_t o2 = cols->offsets[x + 2u], t2 = cols->offsets[x + 3u] - o2;
            uint32_t o3 = cols->offsets[x + 3u], t3 = cols->offsets[x + 4u] - o3;
            uint32_t mt = t0;
            if (t1 < mt) mt = t1;
            if (t2 < mt) mt = t2;
            if (t3 < mt) mt = t3;
            const float *sp0 = scratch + (size_t)cols->starts[x + 0u] * 3u;
            const float *sp1 = scratch + (size_t)cols->starts[x + 1u] * 3u;
            const float *sp2 = scratch + (size_t)cols->starts[x + 2u] * 3u;
            const float *sp3 = scratch + (size_t)cols->starts[x + 3u] * 3u;
            const float *w0 = cols->weights + o0;
            const float *w1 = cols->weights + o1;
            const float *w2 = cols->weights + o2;
            const float *w3 = cols->weights + o3;
            __m128 acc0 = v_zero, acc1 = v_zero, acc2 = v_zero, acc3 = v_zero;
            for (uint32_t k = 0u; k < mt; ++k) {
                acc0 = _mm_add_ps(acc0, _mm_mul_ps(_mm_loadu_ps(sp0), _mm_set1_ps(w0[k]))); sp0 += 3;
                acc1 = _mm_add_ps(acc1, _mm_mul_ps(_mm_loadu_ps(sp1), _mm_set1_ps(w1[k]))); sp1 += 3;
                acc2 = _mm_add_ps(acc2, _mm_mul_ps(_mm_loadu_ps(sp2), _mm_set1_ps(w2[k]))); sp2 += 3;
                acc3 = _mm_add_ps(acc3, _mm_mul_ps(_mm_loadu_ps(sp3), _mm_set1_ps(w3[k]))); sp3 += 3;
            }
            for (uint32_t k = mt; k < t0; ++k) { acc0 = _mm_add_ps(acc0, _mm_mul_ps(_mm_loadu_ps(sp0), _mm_set1_ps(w0[k]))); sp0 += 3; }
            for (uint32_t k = mt; k < t1; ++k) { acc1 = _mm_add_ps(acc1, _mm_mul_ps(_mm_loadu_ps(sp1), _mm_set1_ps(w1[k]))); sp1 += 3; }
            for (uint32_t k = mt; k < t2; ++k) { acc2 = _mm_add_ps(acc2, _mm_mul_ps(_mm_loadu_ps(sp2), _mm_set1_ps(w2[k]))); sp2 += 3; }
            for (uint32_t k = mt; k < t3; ++k) { acc3 = _mm_add_ps(acc3, _mm_mul_ps(_mm_loadu_ps(sp3), _mm_set1_ps(w3[k]))); sp3 += 3; }
            __m128i q0 = _mm_cvttps_epi32(_mm_add_ps(_mm_min_ps(v_255, _mm_max_ps(v_zero, acc0)), v_nb));
            __m128i q1 = _mm_cvttps_epi32(_mm_add_ps(_mm_min_ps(v_255, _mm_max_ps(v_zero, acc1)), v_nb));
            __m128i q2 = _mm_cvttps_epi32(_mm_add_ps(_mm_min_ps(v_255, _mm_max_ps(v_zero, acc2)), v_nb));
            __m128i q3 = _mm_cvttps_epi32(_mm_add_ps(_mm_min_ps(v_255, _mm_max_ps(v_zero, acc3)), v_nb));
            __m128i p01 = _mm_packus_epi32(q0, q1);
            __m128i p23 = _mm_packus_epi32(q2, q3);
            __m128i b16 = _mm_shuffle_epi8(_mm_packus_epi16(p01, p23), pack_rgb4);
            uint8_t *op = out_row + (size_t)x * 3u;
            _mm_storel_epi64((__m128i *)op, b16);
            uint32_t hi4 = (uint32_t)_mm_extract_epi32(b16, 2);
            memcpy(op + 8u, &hi4, 4u);
        }
        for (; x < dst_w; ++x) {
            uint32_t cstart = cols->starts[x];
            uint32_t cw0 = cols->offsets[x];
            uint32_t cw1 = cols->offsets[x + 1u];
            const float *sp = scratch + (size_t)cstart * 3u;
            __m128 acc = v_zero;
            for (uint32_t k = cw0; k < cw1; ++k) {
                __m128 wk = _mm_set1_ps(cols->weights[k]);
                __m128 px = _mm_loadu_ps(sp);
                acc = _mm_add_ps(acc, _mm_mul_ps(px, wk));
                sp += 3;
            }
            acc = _mm_min_ps(v_255, _mm_max_ps(v_zero, acc));
            __m128i qi = _mm_cvttps_epi32(_mm_add_ps(acc, v_nb));
            int32_t tmp[4];
            _mm_storeu_si128((__m128i *)tmp, qi);
            out_row[(size_t)x * 3u + 0u] = (uint8_t)tmp[0];
            out_row[(size_t)x * 3u + 1u] = (uint8_t)tmp[1];
            out_row[(size_t)x * 3u + 2u] = (uint8_t)tmp[2];
        }
    }
    if (heap_scratch) free(heap_scratch);
}

HUIYU_TARGET_AVX2_BMI2
static void lanczos3_resize_band_avx2_fma(
    const uint8_t *src,
    uint32_t src_w,
    uint8_t *dst,
    size_t dst_stride_bytes,
    uint32_t dst_w,
    const LanczosSpans *rows,
    const LanczosSpans *cols,
    uint32_t y_start,
    uint32_t y_end
) {
    size_t src_stride = (size_t)src_w * 3u;
    float stack_scratch[4096];
    float *heap_scratch = NULL;
    float *scratch = stack_scratch;
    if (src_stride + 16u > 4096u) {
        heap_scratch = (float *)malloc((src_stride + 16u) * sizeof(float));
        if (heap_scratch == NULL) return;
        scratch = heap_scratch;
    }
    union { uint32_t u; float f; } nb;
    nb.u = 0x3effFFFFu;
    const __m128 v_zero = _mm_setzero_ps();
    const __m128 v_255 = _mm_set1_ps(255.0f);
    const __m128 v_nb = _mm_set1_ps(nb.f);
    const __m128i pack_rgb4 = _mm_setr_epi8(0, 1, 2, 4, 5, 6, 8, 9, 10, 12, 13, 14, -1, -1, -1, -1);

    for (uint32_t y = y_start; y < y_end; ++y) {
        uint32_t rstart = rows->starts[y];
        uint32_t rw0 = rows->offsets[y];
        uint32_t rw1 = rows->offsets[y + 1u];
        if (rw0 < rw1) {
            uint32_t taps = rw1 - rw0;
            const uint8_t *base_row = src + (size_t)rstart * src_stride;
            const float *rw = rows->weights + rw0;
            size_t i = 0u;
            for (; i + 32u <= src_stride; i += 32u) {
                __m256 vw0 = _mm256_set1_ps(rw[0]);
                __m128i b0 = _mm_loadu_si128((const __m128i *)(base_row + i));
                __m128i b1 = _mm_loadu_si128((const __m128i *)(base_row + i + 16u));
                __m256 acc0 = _mm256_mul_ps(_mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(b0)), vw0);
                __m256 acc1 = _mm256_mul_ps(_mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(_mm_srli_si128(b0, 8))), vw0);
                __m256 acc2 = _mm256_mul_ps(_mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(b1)), vw0);
                __m256 acc3 = _mm256_mul_ps(_mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(_mm_srli_si128(b1, 8))), vw0);
                const uint8_t *rp = base_row + src_stride + i;
                for (uint32_t k = 1u; k < taps; ++k, rp += src_stride) {
                    __m256 vwk = _mm256_set1_ps(rw[k]);
                    __m128i bk0 = _mm_loadu_si128((const __m128i *)rp);
                    __m128i bk1 = _mm_loadu_si128((const __m128i *)(rp + 16u));
                    acc0 = _mm256_fmadd_ps(_mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(bk0)), vwk, acc0);
                    acc1 = _mm256_fmadd_ps(_mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(_mm_srli_si128(bk0, 8))), vwk, acc1);
                    acc2 = _mm256_fmadd_ps(_mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(bk1)), vwk, acc2);
                    acc3 = _mm256_fmadd_ps(_mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(_mm_srli_si128(bk1, 8))), vwk, acc3);
                }
                _mm256_storeu_ps(scratch + i, acc0);
                _mm256_storeu_ps(scratch + i + 8u, acc1);
                _mm256_storeu_ps(scratch + i + 16u, acc2);
                _mm256_storeu_ps(scratch + i + 24u, acc3);
            }
            for (; i + 16u <= src_stride; i += 16u) {
                __m256 vw0 = _mm256_set1_ps(rw[0]);
                __m128i b0 = _mm_loadu_si128((const __m128i *)(base_row + i));
                __m256 acc0 = _mm256_mul_ps(_mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(b0)), vw0);
                __m256 acc1 = _mm256_mul_ps(_mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(_mm_srli_si128(b0, 8))), vw0);
                for (uint32_t k = 1u; k < taps; ++k) {
                    __m256 vwk = _mm256_set1_ps(rw[k]);
                    __m128i bk = _mm_loadu_si128((const __m128i *)(base_row + (size_t)k * src_stride + i));
                    acc0 = _mm256_fmadd_ps(_mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(bk)), vwk, acc0);
                    acc1 = _mm256_fmadd_ps(_mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(_mm_srli_si128(bk, 8))), vwk, acc1);
                }
                _mm256_storeu_ps(scratch + i, acc0);
                _mm256_storeu_ps(scratch + i + 8u, acc1);
            }
            for (; i < src_stride; ++i) {
                float acc = (float)base_row[i] * rw[0];
                for (uint32_t k = 1u; k < taps; ++k) acc += (float)base_row[(size_t)k * src_stride + i] * rw[k];
                scratch[i] = acc;
            }
        } else {
            memset(scratch, 0, src_stride * sizeof(float));
        }

        uint8_t *out_row = dst + (size_t)y * dst_stride_bytes;
        uint32_t x = 0u;
        for (; x + 4u <= dst_w; x += 4u) {
            uint32_t o0 = cols->offsets[x + 0u], t0 = cols->offsets[x + 1u] - o0;
            uint32_t o1 = cols->offsets[x + 1u], t1 = cols->offsets[x + 2u] - o1;
            uint32_t o2 = cols->offsets[x + 2u], t2 = cols->offsets[x + 3u] - o2;
            uint32_t o3 = cols->offsets[x + 3u], t3 = cols->offsets[x + 4u] - o3;
            uint32_t mt = t0;
            if (t1 < mt) mt = t1;
            if (t2 < mt) mt = t2;
            if (t3 < mt) mt = t3;
            const float *sp0 = scratch + (size_t)cols->starts[x + 0u] * 3u;
            const float *sp1 = scratch + (size_t)cols->starts[x + 1u] * 3u;
            const float *sp2 = scratch + (size_t)cols->starts[x + 2u] * 3u;
            const float *sp3 = scratch + (size_t)cols->starts[x + 3u] * 3u;
            const float *w0 = cols->weights + o0;
            const float *w1 = cols->weights + o1;
            const float *w2 = cols->weights + o2;
            const float *w3 = cols->weights + o3;
            __m128 acc0 = v_zero, acc1 = v_zero, acc2 = v_zero, acc3 = v_zero;
            for (uint32_t k = 0u; k < mt; ++k) {
                acc0 = _mm_fmadd_ps(_mm_loadu_ps(sp0), _mm_set1_ps(w0[k]), acc0); sp0 += 3;
                acc1 = _mm_fmadd_ps(_mm_loadu_ps(sp1), _mm_set1_ps(w1[k]), acc1); sp1 += 3;
                acc2 = _mm_fmadd_ps(_mm_loadu_ps(sp2), _mm_set1_ps(w2[k]), acc2); sp2 += 3;
                acc3 = _mm_fmadd_ps(_mm_loadu_ps(sp3), _mm_set1_ps(w3[k]), acc3); sp3 += 3;
            }
            for (uint32_t k = mt; k < t0; ++k) { acc0 = _mm_fmadd_ps(_mm_loadu_ps(sp0), _mm_set1_ps(w0[k]), acc0); sp0 += 3; }
            for (uint32_t k = mt; k < t1; ++k) { acc1 = _mm_fmadd_ps(_mm_loadu_ps(sp1), _mm_set1_ps(w1[k]), acc1); sp1 += 3; }
            for (uint32_t k = mt; k < t2; ++k) { acc2 = _mm_fmadd_ps(_mm_loadu_ps(sp2), _mm_set1_ps(w2[k]), acc2); sp2 += 3; }
            for (uint32_t k = mt; k < t3; ++k) { acc3 = _mm_fmadd_ps(_mm_loadu_ps(sp3), _mm_set1_ps(w3[k]), acc3); sp3 += 3; }
            __m128i q0 = _mm_cvttps_epi32(_mm_add_ps(_mm_min_ps(v_255, _mm_max_ps(v_zero, acc0)), v_nb));
            __m128i q1 = _mm_cvttps_epi32(_mm_add_ps(_mm_min_ps(v_255, _mm_max_ps(v_zero, acc1)), v_nb));
            __m128i q2 = _mm_cvttps_epi32(_mm_add_ps(_mm_min_ps(v_255, _mm_max_ps(v_zero, acc2)), v_nb));
            __m128i q3 = _mm_cvttps_epi32(_mm_add_ps(_mm_min_ps(v_255, _mm_max_ps(v_zero, acc3)), v_nb));
            __m128i p01 = _mm_packus_epi32(q0, q1);
            __m128i p23 = _mm_packus_epi32(q2, q3);
            __m128i b16 = _mm_shuffle_epi8(_mm_packus_epi16(p01, p23), pack_rgb4);
            uint8_t *op = out_row + (size_t)x * 3u;
            _mm_storel_epi64((__m128i *)op, b16);
            uint32_t hi4 = (uint32_t)_mm_extract_epi32(b16, 2);
            memcpy(op + 8u, &hi4, 4u);
        }
        for (; x < dst_w; ++x) {
            uint32_t cstart = cols->starts[x];
            uint32_t cw0 = cols->offsets[x];
            uint32_t cw1 = cols->offsets[x + 1u];
            const float *sp = scratch + (size_t)cstart * 3u;
            __m128 acc = v_zero;
            for (uint32_t k = cw0; k < cw1; ++k) {
                acc = _mm_fmadd_ps(_mm_loadu_ps(sp), _mm_set1_ps(cols->weights[k]), acc);
                sp += 3;
            }
            acc = _mm_min_ps(v_255, _mm_max_ps(v_zero, acc));
            __m128i qi = _mm_cvttps_epi32(_mm_add_ps(acc, v_nb));
            int32_t tmp[4];
            _mm_storeu_si128((__m128i *)tmp, qi);
            out_row[(size_t)x * 3u + 0u] = (uint8_t)tmp[0];
            out_row[(size_t)x * 3u + 1u] = (uint8_t)tmp[1];
            out_row[(size_t)x * 3u + 2u] = (uint8_t)tmp[2];
        }
    }
    if (heap_scratch) free(heap_scratch);
}
#endif

static void lanczos3_resize_band(
    const uint8_t *src,
    uint32_t src_w,
    uint8_t *dst,
    size_t dst_stride_bytes,
    uint32_t dst_w,
    const LanczosSpans *rows,
    const LanczosSpans *cols,
    uint32_t y_start,
    uint32_t y_end
) {
    size_t src_stride = (size_t)src_w * 3u;
    float *scratch = (float *)malloc(src_stride * sizeof(float));
    if (scratch == NULL) return;
    for (uint32_t y = y_start; y < y_end; ++y) {
        uint32_t rstart = rows->starts[y];
        uint32_t rw0 = rows->offsets[y];
        uint32_t rw1 = rows->offsets[y + 1u];
        if (rw0 < rw1) {
            float w0 = rows->weights[rw0];
            const uint8_t *first = src + (size_t)rstart * src_stride;
            for (size_t i = 0; i < src_stride; ++i) {
                scratch[i] = (float)first[i] * w0;
            }
            for (uint32_t k = rw0 + 1u; k < rw1; ++k) {
                float wk = rows->weights[k];
                const uint8_t *line = src + (size_t)(rstart + (k - rw0)) * src_stride;
                for (size_t i = 0; i < src_stride; ++i) {
                    float prod = (float)line[i] * wk;
                    scratch[i] = scratch[i] + prod;
                }
            }
        } else {
            memset(scratch, 0, src_stride * sizeof(float));
        }
        uint8_t *out_row = dst + (size_t)y * dst_stride_bytes;
        for (uint32_t x = 0u; x < dst_w; ++x) {
            uint32_t cstart = cols->starts[x];
            uint32_t cw0 = cols->offsets[x];
            uint32_t cw1 = cols->offsets[x + 1u];
            float c0 = 0.0f, c1 = 0.0f, c2 = 0.0f;
            for (uint32_t k = cw0; k < cw1; ++k) {
                float wk = cols->weights[k];
                const float *sp = scratch + (size_t)(cstart + (k - cw0)) * 3u;
                float p0 = sp[0] * wk;
                float p1 = sp[1] * wk;
                float p2 = sp[2] * wk;
                c0 = c0 + p0;
                c1 = c1 + p1;
                c2 = c2 + p2;
            }
            out_row[(size_t)x * 3u + 0u] = lanczos_round_clamp_u8(c0);
            out_row[(size_t)x * 3u + 1u] = lanczos_round_clamp_u8(c1);
            out_row[(size_t)x * 3u + 2u] = lanczos_round_clamp_u8(c2);
        }
    }
    free(scratch);
}

typedef struct {
    const uint8_t *src;
    uint32_t src_w;
    uint8_t *dst;
    size_t dst_stride_bytes;
    uint32_t dst_w;
    const LanczosSpans *rows;
    const LanczosSpans *cols;
    uint32_t y_start;
    uint32_t y_end;
    int use_avx2;
} LanczosThreadJob;

static void lanczos_pool_task(uint32_t worker_idx, void *ctx) {
    LanczosThreadJob *jobs = (LanczosThreadJob *)ctx;
    LanczosThreadJob *j = &jobs[worker_idx];
#if defined(_M_X64) || defined(__x86_64__)
    if (j->use_avx2 >= 2) {
        lanczos3_resize_band_avx2_fma(j->src, j->src_w, j->dst, j->dst_stride_bytes, j->dst_w, j->rows, j->cols, j->y_start, j->y_end);
        return;
    }
    if (j->use_avx2) {
        lanczos3_resize_band_avx2(j->src, j->src_w, j->dst, j->dst_stride_bytes, j->dst_w, j->rows, j->cols, j->y_start, j->y_end);
        return;
    }
#endif
    lanczos3_resize_band(j->src, j->src_w, j->dst, j->dst_stride_bytes, j->dst_w, j->rows, j->cols, j->y_start, j->y_end);
}

typedef struct {
    uint32_t row_src;
    uint32_t row_dst;
    uint32_t col_src;
    uint32_t col_dst;
    LanczosSpans rows;
    LanczosSpans cols;
} HuiyuLanczosCache;

static int32_t huiyu_sd_resize_lanczos3_rgb8_strided_cached(
    const uint8_t *src,
    uint32_t src_w,
    uint32_t src_h,
    uint8_t *dst,
    size_t dst_stride_bytes,
    uint32_t dst_w,
    uint32_t dst_h,
    int allow_pool,
    HuiyuLanczosCache *cache
) {
    if (src == NULL || dst == NULL || src_w == 0u || src_h == 0u || dst_w == 0u || dst_h == 0u) {
        return -1;
    }
    if (src_w == dst_w && src_h == dst_h) {
        size_t row_b = (size_t)src_w * 3u;
        if (dst_stride_bytes == row_b) {
            memcpy(dst, src, row_b * (size_t)src_h);
        } else {
            for (uint32_t y = 0u; y < src_h; ++y) {
                memcpy(dst + (size_t)y * dst_stride_bytes, src + (size_t)y * row_b, row_b);
            }
        }
        return 0;
    }
    LanczosSpans local_rows, local_cols;
    LanczosSpans *prows = &local_rows;
    LanczosSpans *pcols = &local_cols;
    if (cache) {
        if (cache->row_src != src_h || cache->row_dst != dst_h || !cache->rows.weights) {
            free_lanczos3_spans(&cache->rows);
            cache->row_src = 0u; cache->row_dst = 0u;
            if (build_lanczos3_spans(src_h, dst_h, &cache->rows) != 0) return -2;
            cache->row_src = src_h; cache->row_dst = dst_h;
        }
        if (cache->col_src != src_w || cache->col_dst != dst_w || !cache->cols.weights) {
            free_lanczos3_spans(&cache->cols);
            cache->col_src = 0u; cache->col_dst = 0u;
            if (build_lanczos3_spans(src_w, dst_w, &cache->cols) != 0) return -2;
            cache->col_src = src_w; cache->col_dst = dst_w;
        }
        prows = &cache->rows;
        pcols = &cache->cols;
    } else {
        if (build_lanczos3_spans(src_h, dst_h, &local_rows) != 0) {
            return -2;
        }
        if (build_lanczos3_spans(src_w, dst_w, &local_cols) != 0) {
            free_lanczos3_spans(&local_rows);
            return -2;
        }
    }
    int use_avx2 = huiyu_cpu_has_avx2_bmi2_fma() ? 2 : huiyu_cpu_has_avx2();
    uint32_t workers = 1u;
    if (allow_pool && dst_h >= 256u && (uint64_t)src_w * (uint64_t)src_h >= 500000ULL) {
        workers = dst_h / 128u;
        uint32_t max_w = huiyu_cpu_pool_max_parallelism();
        if (workers > max_w) workers = max_w;
        if (workers > 16u) workers = 16u;
        if (workers < 1u) workers = 1u;
    }
    if (workers <= 1u) {
        LanczosThreadJob j = { src, src_w, dst, dst_stride_bytes, dst_w, prows, pcols, 0u, dst_h, use_avx2 };
        lanczos_pool_task(0u, &j);
    } else {
        LanczosThreadJob jobs[16];
        for (uint32_t t = 0u; t < workers; ++t) {
            uint32_t y0 = (uint32_t)(((uint64_t)dst_h * (uint64_t)t) / (uint64_t)workers);
            uint32_t y1 = (uint32_t)(((uint64_t)dst_h * (uint64_t)(t + 1u)) / (uint64_t)workers);
            jobs[t].src = src;
            jobs[t].src_w = src_w;
            jobs[t].dst = dst;
            jobs[t].dst_stride_bytes = dst_stride_bytes;
            jobs[t].dst_w = dst_w;
            jobs[t].rows = prows;
            jobs[t].cols = pcols;
            jobs[t].y_start = y0;
            jobs[t].y_end = y1;
            jobs[t].use_avx2 = use_avx2;
        }
        huiyu_cpu_pool_run(lanczos_pool_task, jobs, workers);
    }
    if (!cache) {
        free_lanczos3_spans(&local_cols);
        free_lanczos3_spans(&local_rows);
    }
    return 0;
}

static int32_t huiyu_sd_resize_lanczos3_rgb8_strided_ex(
    const uint8_t *src,
    uint32_t src_w,
    uint32_t src_h,
    uint8_t *dst,
    size_t dst_stride_bytes,
    uint32_t dst_w,
    uint32_t dst_h,
    int allow_pool
) {
    return huiyu_sd_resize_lanczos3_rgb8_strided_cached(
        src, src_w, src_h, dst, dst_stride_bytes, dst_w, dst_h, allow_pool, NULL
    );
}

static int32_t huiyu_sd_resize_lanczos3_rgb8_strided(
    const uint8_t *src,
    uint32_t src_w,
    uint32_t src_h,
    uint8_t *dst,
    size_t dst_stride_bytes,
    uint32_t dst_w,
    uint32_t dst_h
) {
    return huiyu_sd_resize_lanczos3_rgb8_strided_ex(src, src_w, src_h, dst, dst_stride_bytes, dst_w, dst_h, 1);
}

int32_t huiyu_sd_resize_lanczos3_rgb8(
    const uint8_t *src,
    uint32_t src_w,
    uint32_t src_h,
    uint8_t *dst,
    uint32_t dst_w,
    uint32_t dst_h
) {
    return huiyu_sd_resize_lanczos3_rgb8_strided(src, src_w, src_h, dst, (size_t)dst_w * 3u, dst_w, dst_h);
}

// --- Multi-threaded L1/L2-Fused AVX2 Kandinsky ImageSR 2.0 Flash color-preservation lowpass ---
// Exact 1:1 match to DGL `fold([1, 2, 4, 8, 16], ref - cropped, process = lowpass)` where
// `ref = clamp(bicubic(src), 0, 1)` and `lowpass(r)` is separable [0.25, 0.5, 0.25] clamp-to-edge.
// Because horizontal and vertical clamp-to-edge [0.25, 0.5, 0.25] operators strictly commute,
// Stage 1 fuses `ref_delta + H1..H16` in L1-resident row buffers (eliminating buf_b & 5 DRAM passes),
// and Stage 2 fuses `V1..V16 + apply` in L2-resident 64-float vertical strips (eliminating 5 more DRAM passes).

static inline float kandinsky_catmull_rom(float x) {
    float ax = fabsf(x);
    if (ax < 1.0f) {
        return (1.5f * ax - 2.5f) * ax * ax + 1.0f;
    }
    if (ax < 2.0f) {
        return ((-0.5f * ax + 2.5f) * ax - 4.0f) * ax + 2.0f;
    }
    return 0.0f;
}

#if defined(_M_X64) || defined(__x86_64__)
HUIYU_TARGET_AVX2
static void kandinsky_blur_h_row_avx2(const float *src, float *dst, int32_t w, int32_t r) {
    const __m256 v_half = _mm256_set1_ps(0.5f);
    const __m256 v_qtr = _mm256_set1_ps(0.25f);
    int32_t left_end = (r < w) ? r : w;
    int32_t right_start = (w - r > left_end) ? (w - r) : left_end;
    for (int32_t x = 0; x < left_end; ++x) {
        int32_t xr = (x + r < w) ? (x + r) : (w - 1);
        const float *pl = src;
        const float *pc = src + (size_t)x * 3u;
        const float *pr = src + (size_t)xr * 3u;
        float *po = dst + (size_t)x * 3u;
        po[0] = 0.5f * pc[0] + 0.25f * (pl[0] + pr[0]);
        po[1] = 0.5f * pc[1] + 0.25f * (pl[1] + pr[1]);
        po[2] = 0.5f * pc[2] + 0.25f * (pl[2] + pr[2]);
    }
    size_t r3 = (size_t)r * 3u;
    size_t i = (size_t)left_end * 3u;
    size_t mid1 = (size_t)right_start * 3u;
    for (; i + 8u <= mid1; i += 8u) {
        __m256 pc = _mm256_loadu_ps(src + i);
        __m256 pl = _mm256_loadu_ps(src + i - r3);
        __m256 pr = _mm256_loadu_ps(src + i + r3);
        __m256 res = _mm256_add_ps(_mm256_mul_ps(v_half, pc), _mm256_mul_ps(v_qtr, _mm256_add_ps(pl, pr)));
        _mm256_storeu_ps(dst + i, res);
    }
    for (; i < mid1; ++i) {
        dst[i] = 0.5f * src[i] + 0.25f * (src[i - r3] + src[i + r3]);
    }
    for (int32_t x = right_start; x < w; ++x) {
        int32_t xl = (x - r >= 0) ? (x - r) : 0;
        const float *pl = src + (size_t)xl * 3u;
        const float *pc = src + (size_t)x * 3u;
        const float *pr = src + (size_t)(w - 1) * 3u;
        float *po = dst + (size_t)x * 3u;
        po[0] = 0.5f * pc[0] + 0.25f * (pl[0] + pr[0]);
        po[1] = 0.5f * pc[1] + 0.25f * (pl[1] + pr[1]);
        po[2] = 0.5f * pc[2] + 0.25f * (pl[2] + pr[2]);
    }
}
#endif

static void kandinsky_blur_h_row_scalar(const float *src, float *dst, int32_t w, int32_t r) {
    int32_t left_end = (r < w) ? r : w;
    int32_t right_start = (w - r > left_end) ? (w - r) : left_end;
    for (int32_t x = 0; x < left_end; ++x) {
        int32_t xr = (x + r < w) ? (x + r) : (w - 1);
        const float *pl = src;
        const float *pc = src + (size_t)x * 3u;
        const float *pr = src + (size_t)xr * 3u;
        float *po = dst + (size_t)x * 3u;
        po[0] = 0.5f * pc[0] + 0.25f * (pl[0] + pr[0]);
        po[1] = 0.5f * pc[1] + 0.25f * (pl[1] + pr[1]);
        po[2] = 0.5f * pc[2] + 0.25f * (pl[2] + pr[2]);
    }
    size_t r3 = (size_t)r * 3u;
    size_t mid0 = (size_t)left_end * 3u;
    size_t mid1 = (size_t)right_start * 3u;
    for (size_t i = mid0; i < mid1; ++i) {
        dst[i] = 0.5f * src[i] + 0.25f * (src[i - r3] + src[i + r3]);
    }
    for (int32_t x = right_start; x < w; ++x) {
        int32_t xl = (x - r >= 0) ? (x - r) : 0;
        const float *pl = src + (size_t)xl * 3u;
        const float *pc = src + (size_t)x * 3u;
        const float *pr = src + (size_t)(w - 1) * 3u;
        float *po = dst + (size_t)x * 3u;
        po[0] = 0.5f * pc[0] + 0.25f * (pl[0] + pr[0]);
        po[1] = 0.5f * pc[1] + 0.25f * (pl[1] + pr[1]);
        po[2] = 0.5f * pc[2] + 0.25f * (pl[2] + pr[2]);
    }
}

typedef struct {
    const uint8_t *src;
    const uint8_t *cropped;
    uint8_t *dst_rgb;
    uint32_t src_w;
    uint32_t src_h;
    uint32_t dst_w;
    uint32_t dst_h;
    const int32_t *cx;
    const float *wx;
    const int32_t *cy;
    const float *wy;
    uint32_t y_start;
    uint32_t y_end;
    int use_avx2;
} KandinskyFusedJob;

#if defined(_M_X64) || defined(__x86_64__)
HUIYU_TARGET_AVX2
static inline void kandinsky_v_row_avx2(
    const float *pt,
    const float *pc,
    const float *pb,
    float *po,
    size_t row_floats
) {
    const __m256 v_half = _mm256_set1_ps(0.5f);
    const __m256 v_qtr = _mm256_set1_ps(0.25f);
    size_t c = 0u;
    for (; c + 16u <= row_floats; c += 16u) {
        __m256 c0 = _mm256_loadu_ps(pc + c);
        __m256 c1 = _mm256_loadu_ps(pc + c + 8u);
        __m256 s0 = _mm256_add_ps(_mm256_loadu_ps(pt + c), _mm256_loadu_ps(pb + c));
        __m256 s1 = _mm256_add_ps(_mm256_loadu_ps(pt + c + 8u), _mm256_loadu_ps(pb + c + 8u));
        _mm256_storeu_ps(po + c, _mm256_add_ps(_mm256_mul_ps(v_half, c0), _mm256_mul_ps(v_qtr, s0)));
        _mm256_storeu_ps(po + c + 8u, _mm256_add_ps(_mm256_mul_ps(v_half, c1), _mm256_mul_ps(v_qtr, s1)));
    }
    for (; c + 8u <= row_floats; c += 8u) {
        __m256 s = _mm256_add_ps(_mm256_loadu_ps(pt + c), _mm256_loadu_ps(pb + c));
        _mm256_storeu_ps(po + c, _mm256_add_ps(_mm256_mul_ps(v_half, _mm256_loadu_ps(pc + c)), _mm256_mul_ps(v_qtr, s)));
    }
    for (; c < row_floats; ++c) {
        po[c] = 0.5f * pc[c] + 0.25f * (pt[c] + pb[c]);
    }
}

HUIYU_TARGET_AVX2
static inline void kandinsky_v16_apply_row_avx2(
    const float *pt,
    const float *pc,
    const float *pb,
    const uint8_t *cp,
    uint8_t *out,
    size_t row_floats
) {
    const __m256 v_half = _mm256_set1_ps(0.5f);
    const __m256 v_qtr = _mm256_set1_ps(0.25f);
    const __m256 v_zero = _mm256_setzero_ps();
    const __m256 v_255 = _mm256_set1_ps(255.0f);
    size_t c = 0u;
    for (; c + 16u <= row_floats; c += 16u) {
        __m256 corr0 = _mm256_add_ps(
            _mm256_mul_ps(v_half, _mm256_loadu_ps(pc + c)),
            _mm256_mul_ps(v_qtr, _mm256_add_ps(_mm256_loadu_ps(pt + c), _mm256_loadu_ps(pb + c)))
        );
        __m256 corr1 = _mm256_add_ps(
            _mm256_mul_ps(v_half, _mm256_loadu_ps(pc + c + 8u)),
            _mm256_mul_ps(v_qtr, _mm256_add_ps(_mm256_loadu_ps(pt + c + 8u), _mm256_loadu_ps(pb + c + 8u)))
        );
        __m128i cp16 = _mm_loadu_si128((const __m128i *)(cp + c));
        __m256 v0 = _mm256_add_ps(_mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(cp16)), corr0);
        __m256 v1 = _mm256_add_ps(_mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(_mm_srli_si128(cp16, 8))), corr1);
        v0 = _mm256_min_ps(v_255, _mm256_max_ps(v_zero, v0));
        v1 = _mm256_min_ps(v_255, _mm256_max_ps(v_zero, v1));
        __m256i i0 = _mm256_cvttps_epi32(_mm256_add_ps(v0, v_half));
        __m256i i1 = _mm256_cvttps_epi32(_mm256_add_ps(v1, v_half));
        __m256i p16 = _mm256_packus_epi32(i0, i1);
        p16 = _mm256_permute4x64_epi64(p16, _MM_SHUFFLE(3, 1, 2, 0));
        __m128i p8 = _mm_packus_epi16(_mm256_castsi256_si128(p16), _mm256_extracti128_si256(p16, 1));
        _mm_storeu_si128((__m128i *)(out + c), p8);
    }
    for (; c < row_floats; ++c) {
        float corr = 0.5f * pc[c] + 0.25f * (pt[c] + pb[c]);
        float v = (float)cp[c] + corr;
        if (v <= 0.0f) out[c] = 0u;
        else if (v >= 255.0f) out[c] = 255u;
        else out[c] = (uint8_t)(v + 0.5f);
    }
}

// Exact algebraic reduction of 5 atrous [0.25, 0.5, 0.25] passes (r=1,2,4,8,16):
//   prod_{k=0..4} (0.25 z^-2^k + 0.5 + 0.25 z^2^k) == (sum_{j=0..31} z^j)^2 / (1024 z^31),
// whose 2nd difference is f[i+31] - 2*f[i-1] + f[i-33].
// Fixed-point Q7 (1.0 == 128, range [-255,255] -> [-32640,32640] in int16_t) fits 1024*32640 in int32_t
// with zero overflow, zero FP drift, 1-cycle integer SIMD, and half ring memory.
// Left/right/top/bottom 31-px borders run the exact 5-pass clamped atrous.

HUIYU_TARGET_AVX2
static void kandinsky_h_tent_q7_borders_avx2(
    const int16_t *row_a,
    int16_t *out,
    int32_t dw,
    float *tmp_a,
    float *tmp_b
) {
    const int32_t bw = 62;
    const size_t bw3 = (size_t)bw * 3u;
    const __m256 v_inv128 = _mm256_set1_ps(1.0f / 128.0f);
    // Left border [0, 31)
    {
        size_t i = 0u;
        for (; i + 8u <= bw3; i += 8u) {
            __m256 f = _mm256_mul_ps(_mm256_cvtepi32_ps(_mm256_cvtepi16_epi32(_mm_loadu_si128((const __m128i *)(row_a + i)))), v_inv128);
            _mm256_storeu_ps(tmp_a + i, f);
        }
        for (; i < bw3; ++i) tmp_a[i] = (float)row_a[i] * (1.0f / 128.0f);
        kandinsky_blur_h_row_avx2(tmp_a, tmp_b, bw, 1);
        kandinsky_blur_h_row_avx2(tmp_b, tmp_a, bw, 2);
        kandinsky_blur_h_row_avx2(tmp_a, tmp_b, bw, 4);
        kandinsky_blur_h_row_avx2(tmp_b, tmp_a, bw, 8);
        for (int32_t x = 0; x < 31; ++x) {
            int32_t xl = (x > 16) ? (x - 16) : 0, xr = x + 16;
            const float *pl = tmp_a + (size_t)xl * 3u, *pc = tmp_a + (size_t)x * 3u, *pr = tmp_a + (size_t)xr * 3u;
            int16_t *po = out + (size_t)x * 3u;
            po[0] = (int16_t)lrintf((0.5f * pc[0] + 0.25f * (pl[0] + pr[0])) * 128.0f);
            po[1] = (int16_t)lrintf((0.5f * pc[1] + 0.25f * (pl[1] + pr[1])) * 128.0f);
            po[2] = (int16_t)lrintf((0.5f * pc[2] + 0.25f * (pl[2] + pr[2])) * 128.0f);
        }
    }
    // Right border [dw - 31, dw)
    {
        const int16_t *rin = row_a + (size_t)(dw - bw) * 3u;
        size_t i = 0u;
        for (; i + 8u <= bw3; i += 8u) {
            __m256 f = _mm256_mul_ps(_mm256_cvtepi32_ps(_mm256_cvtepi16_epi32(_mm_loadu_si128((const __m128i *)(rin + i)))), v_inv128);
            _mm256_storeu_ps(tmp_a + i, f);
        }
        for (; i < bw3; ++i) tmp_a[i] = (float)rin[i] * (1.0f / 128.0f);
        kandinsky_blur_h_row_avx2(tmp_a, tmp_b, bw, 1);
        kandinsky_blur_h_row_avx2(tmp_b, tmp_a, bw, 2);
        kandinsky_blur_h_row_avx2(tmp_a, tmp_b, bw, 4);
        kandinsky_blur_h_row_avx2(tmp_b, tmp_a, bw, 8);
        for (int32_t lx = 31; lx < bw; ++lx) {
            int32_t xl = lx - 16, xr = (lx + 16 < bw) ? (lx + 16) : (bw - 1);
            const float *pl = tmp_a + (size_t)xl * 3u, *pc = tmp_a + (size_t)lx * 3u, *pr = tmp_a + (size_t)xr * 3u;
            int16_t *po = out + (size_t)(dw - bw + lx) * 3u;
            po[0] = (int16_t)lrintf((0.5f * pc[0] + 0.25f * (pl[0] + pr[0])) * 128.0f);
            po[1] = (int16_t)lrintf((0.5f * pc[1] + 0.25f * (pl[1] + pr[1])) * 128.0f);
            po[2] = (int16_t)lrintf((0.5f * pc[2] + 0.25f * (pl[2] + pr[2])) * 128.0f);
        }
    }
}

HUIYU_TARGET_AVX2
static void kandinsky_h_tent_q7_1row_avx2(
    const int16_t *row_a,
    int16_t *out,
    int32_t dw,
    float *tmp_a,
    float *tmp_b
) {
    if (dw <= 0) return;
    if (dw < 96) {
        size_t n = (size_t)dw * 3u;
        float *fa = (float *)malloc(n * sizeof(float));
        float *fb = (float *)malloc(n * sizeof(float));
        if (fa == NULL || fb == NULL) {
            free(fa); free(fb);
            return;
        }
        for (size_t i = 0u; i < n; ++i) fa[i] = (float)row_a[i] * (1.0f / 128.0f);
        kandinsky_blur_h_row_avx2(fa, fb, dw, 1);
        kandinsky_blur_h_row_avx2(fb, fa, dw, 2);
        kandinsky_blur_h_row_avx2(fa, fb, dw, 4);
        kandinsky_blur_h_row_avx2(fb, fa, dw, 8);
        kandinsky_blur_h_row_avx2(fa, fb, dw, 16);
        for (size_t i = 0u; i < n; ++i) out[i] = (int16_t)lrintf(fb[i] * 128.0f);
        free(fa); free(fb);
        return;
    }
    // Interior [31, dw - 31) via 1-cycle integer 2nd-difference sliding tent (run before borders!)
    __m128i vT = _mm_setzero_si128(), vL = _mm_setzero_si128(), vR = _mm_setzero_si128();
    for (int32_t m = 0; m < 32; ++m) {
        __m128i vm = _mm_cvtepi16_epi32(_mm_loadl_epi64((const __m128i *)(row_a + (size_t)m * 3u)));
        vL = _mm_add_epi32(vL, vm);
        vT = _mm_add_epi32(vT, _mm_mullo_epi32(vm, _mm_set1_epi32(m + 1)));
    }
    for (int32_t m = 32; m < 63; ++m) {
        __m128i vm = _mm_cvtepi16_epi32(_mm_loadl_epi64((const __m128i *)(row_a + (size_t)m * 3u)));
        vR = _mm_add_epi32(vR, vm);
        vT = _mm_add_epi32(vT, _mm_mullo_epi32(vm, _mm_set1_epi32(63 - m)));
    }
    const __m128i v_rnd = _mm_set1_epi32(512);
    {
        __m128i q = _mm_srai_epi32(_mm_add_epi32(vT, v_rnd), 10);
        _mm_storel_epi64((__m128i *)(out + 31u * 3u), _mm_packs_epi32(q, q));
    }
    vR = _mm_add_epi32(vR, _mm_cvtepi16_epi32(_mm_loadl_epi64((const __m128i *)(row_a + 63u * 3u))));
    __m128i vdT = _mm_sub_epi32(vR, vL);
    vT = _mm_add_epi32(vT, vdT);
    _mm_storel_epi64((__m128i *)(out + 32u * 3u), _mm_packs_epi32(_mm_srai_epi32(_mm_add_epi32(vT, v_rnd), 10), _mm_setzero_si128()));

    const int32_t x_end = dw - 31;
    const int16_t *p_add = row_a + (size_t)(33 + 31) * 3u;
    const int16_t *p_mid = row_a + (size_t)(33 - 1) * 3u;
    const int16_t *p_sub = row_a + (size_t)(33 - 33) * 3u;
    int16_t *p_out = out + 33u * 3u;
    for (int32_t x = 33; x < x_end; ++x) {
        __m128i va = _mm_cvtepi16_epi32(_mm_loadl_epi64((const __m128i *)p_add));
        __m128i vm = _mm_cvtepi16_epi32(_mm_loadl_epi64((const __m128i *)p_mid));
        __m128i vs = _mm_cvtepi16_epi32(_mm_loadl_epi64((const __m128i *)p_sub));
        __m128i d2 = _mm_sub_epi32(_mm_add_epi32(va, vs), _mm_slli_epi32(vm, 1));
        vdT = _mm_add_epi32(vdT, d2);
        vT = _mm_add_epi32(vT, vdT);
        __m128i q = _mm_srai_epi32(_mm_add_epi32(vT, v_rnd), 10);
        _mm_storel_epi64((__m128i *)p_out, _mm_packs_epi32(q, q));
        p_add += 3u; p_mid += 3u; p_sub += 3u; p_out += 3u;
    }
    kandinsky_h_tent_q7_borders_avx2(row_a, out, dw, tmp_a, tmp_b);
}

HUIYU_TARGET_AVX2
static void kandinsky_h_tent_q7_2rows_avx2(
    const int16_t *ra0, const int16_t *ra1,
    int16_t *out0, int16_t *out1,
    int32_t dw, float *tmp_a, float *tmp_b
) {
    if (dw < 96) {
        kandinsky_h_tent_q7_1row_avx2(ra0, out0, dw, tmp_a, tmp_b);
        kandinsky_h_tent_q7_1row_avx2(ra1, out1, dw, tmp_a, tmp_b);
        return;
    }
    // Interior [31, dw - 31) simultaneously on 2 rows in one __m256i (run BEFORE borders so final 8B store at x_end-1 never clobbers right border!)
    __m256i vT = _mm256_setzero_si256(), vL = _mm256_setzero_si256(), vR = _mm256_setzero_si256();
    for (int32_t m = 0; m < 32; ++m) {
        __m128i m0 = _mm_loadl_epi64((const __m128i *)(ra0 + (size_t)m * 3u));
        __m128i m1 = _mm_loadl_epi64((const __m128i *)(ra1 + (size_t)m * 3u));
        __m256i vm = _mm256_cvtepi16_epi32(_mm_unpacklo_epi64(m0, m1));
        vL = _mm256_add_epi32(vL, vm);
        vT = _mm256_add_epi32(vT, _mm256_mullo_epi32(vm, _mm256_set1_epi32(m + 1)));
    }
    for (int32_t m = 32; m < 63; ++m) {
        __m128i m0 = _mm_loadl_epi64((const __m128i *)(ra0 + (size_t)m * 3u));
        __m128i m1 = _mm_loadl_epi64((const __m128i *)(ra1 + (size_t)m * 3u));
        __m256i vm = _mm256_cvtepi16_epi32(_mm_unpacklo_epi64(m0, m1));
        vR = _mm256_add_epi32(vR, vm);
        vT = _mm256_add_epi32(vT, _mm256_mullo_epi32(vm, _mm256_set1_epi32(63 - m)));
    }
    const __m256i v_rnd = _mm256_set1_epi32(512);
    {
        __m256i q = _mm256_srai_epi32(_mm256_add_epi32(vT, v_rnd), 10);
        __m256i p16 = _mm256_packs_epi32(q, q);
        _mm_storel_epi64((__m128i *)(out0 + 31u * 3u), _mm256_castsi256_si128(p16));
        _mm_storel_epi64((__m128i *)(out1 + 31u * 3u), _mm256_extracti128_si256(p16, 1));
    }
    {
        __m128i m0 = _mm_loadl_epi64((const __m128i *)(ra0 + 63u * 3u));
        __m128i m1 = _mm_loadl_epi64((const __m128i *)(ra1 + 63u * 3u));
        vR = _mm256_add_epi32(vR, _mm256_cvtepi16_epi32(_mm_unpacklo_epi64(m0, m1)));
    }
    __m256i vdT = _mm256_sub_epi32(vR, vL);
    vT = _mm256_add_epi32(vT, vdT);
    {
        __m256i q = _mm256_srai_epi32(_mm256_add_epi32(vT, v_rnd), 10);
        __m256i p16 = _mm256_packs_epi32(q, q);
        _mm_storel_epi64((__m128i *)(out0 + 32u * 3u), _mm256_castsi256_si128(p16));
        _mm_storel_epi64((__m128i *)(out1 + 32u * 3u), _mm256_extracti128_si256(p16, 1));
    }

    const int32_t x_end = dw - 31;
    const int16_t *a0 = ra0 + (size_t)(33 + 31) * 3u, *a1 = ra1 + (size_t)(33 + 31) * 3u;
    const int16_t *m0 = ra0 + (size_t)(33 - 1) * 3u,  *m1 = ra1 + (size_t)(33 - 1) * 3u;
    const int16_t *s0 = ra0 + (size_t)(33 - 33) * 3u, *s1 = ra1 + (size_t)(33 - 33) * 3u;
    int16_t *o0 = out0 + 33u * 3u, *o1 = out1 + 33u * 3u;
    for (int32_t x = 33; x < x_end; ++x) {
        __m256i va = _mm256_cvtepi16_epi32(_mm_unpacklo_epi64(_mm_loadl_epi64((const __m128i *)a0), _mm_loadl_epi64((const __m128i *)a1)));
        __m256i vm = _mm256_cvtepi16_epi32(_mm_unpacklo_epi64(_mm_loadl_epi64((const __m128i *)m0), _mm_loadl_epi64((const __m128i *)m1)));
        __m256i vs = _mm256_cvtepi16_epi32(_mm_unpacklo_epi64(_mm_loadl_epi64((const __m128i *)s0), _mm_loadl_epi64((const __m128i *)s1)));
        __m256i d2 = _mm256_sub_epi32(_mm256_add_epi32(va, vs), _mm256_slli_epi32(vm, 1));
        vdT = _mm256_add_epi32(vdT, d2);
        vT = _mm256_add_epi32(vT, vdT);
        __m256i q = _mm256_srai_epi32(_mm256_add_epi32(vT, v_rnd), 10);
        __m256i p16 = _mm256_packs_epi32(q, q);
        _mm_storel_epi64((__m128i *)o0, _mm256_castsi256_si128(p16));
        _mm_storel_epi64((__m128i *)o1, _mm256_extracti128_si256(p16, 1));
        a0 += 3u; a1 += 3u; m0 += 3u; m1 += 3u; s0 += 3u; s1 += 3u; o0 += 3u; o1 += 3u;
    }
    kandinsky_h_tent_q7_borders_avx2(ra0, out0, dw, tmp_a, tmp_b);
    kandinsky_h_tent_q7_borders_avx2(ra1, out1, dw, tmp_a, tmp_b);
}

HUIYU_TARGET_AVX2
static void kandinsky_compute_delta_q7_avx2(
    const KandinskyFusedJob *j,
    int32_t y,
    int16_t *row_q7,
    float *tmp_row
) {
    const int32_t dw = (int32_t)j->dst_w;
    const size_t row_floats = (size_t)dw * 3u;
    const size_t out_base = (size_t)y * row_floats;
    const uint8_t *cp = j->cropped + out_base;

    if (tmp_row == NULL) {
        const uint8_t *sp = j->src + out_base;
        size_t i = 0u;
        for (; i + 16u <= row_floats; i += 16u) {
            __m256i vs = _mm256_cvtepu8_epi16(_mm_loadu_si128((const __m128i *)(sp + i)));
            __m256i vc = _mm256_cvtepu8_epi16(_mm_loadu_si128((const __m128i *)(cp + i)));
            _mm256_storeu_si256((__m256i *)(row_q7 + i), _mm256_slli_epi16(_mm256_sub_epi16(vs, vc), 7));
        }
        for (; i < row_floats; ++i) row_q7[i] = (int16_t)(((int)sp[i] - (int)cp[i]) << 7);
        return;
    }

    const uint32_t sw = j->src_w;
    const int32_t ry0 = j->cy[(size_t)y * 4u + 0u];
    const int32_t ry1 = j->cy[(size_t)y * 4u + 1u];
    const int32_t ry2 = j->cy[(size_t)y * 4u + 2u];
    const int32_t ry3 = j->cy[(size_t)y * 4u + 3u];
    const float *rwy = j->wy + (size_t)y * 4u;
    const size_t sw3 = (size_t)sw * 3u;
    const uint8_t *r0 = j->src + (size_t)ry0 * sw3;
    const uint8_t *r1 = j->src + (size_t)ry1 * sw3;
    const uint8_t *r2 = j->src + (size_t)ry2 * sw3;
    const uint8_t *r3 = j->src + (size_t)ry3 * sw3;
    const __m256 vw0 = _mm256_set1_ps(rwy[0]);
    const __m256 vw1 = _mm256_set1_ps(rwy[1]);
    const __m256 vw2 = _mm256_set1_ps(rwy[2]);
    const __m256 vw3 = _mm256_set1_ps(rwy[3]);
    size_t i = 0u;
    for (; i + 8u <= sw3; i += 8u) {
        __m256 a0 = _mm256_mul_ps(_mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(_mm_loadl_epi64((const __m128i *)(r0 + i)))), vw0);
        __m256 a1 = _mm256_mul_ps(_mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(_mm_loadl_epi64((const __m128i *)(r1 + i)))), vw1);
        __m256 a2 = _mm256_mul_ps(_mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(_mm_loadl_epi64((const __m128i *)(r2 + i)))), vw2);
        __m256 a3 = _mm256_mul_ps(_mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(_mm_loadl_epi64((const __m128i *)(r3 + i)))), vw3);
        _mm256_storeu_ps(tmp_row + i, _mm256_add_ps(_mm256_add_ps(a0, a1), _mm256_add_ps(a2, a3)));
    }
    for (; i < sw3; ++i) {
        tmp_row[i] = (float)r0[i] * rwy[0] + (float)r1[i] * rwy[1] + (float)r2[i] * rwy[2] + (float)r3[i] * rwy[3];
    }

    const __m128 v_zero = _mm_setzero_ps();
    const __m128 v_255 = _mm_set1_ps(255.0f);
    const __m128 v_128 = _mm_set1_ps(128.0f);
    int32_t x = 0;
    if (j->dst_w == j->src_w * 2u && sw >= 6u) {
        // Exact 2x Catmull-Rom: x=2s uses {s-2,s-1,s,s+1}, x=2s+1 uses {s-1,s,s+1,s+2}.
        // Sliding register window loads only 1 new source pixel per dst pair!
        const int32_t fast_x0 = 4;
        const int32_t fast_x1 = dw - 4;
        for (; x < fast_x0; ++x) {
            const int32_t *rx = j->cx + (size_t)x * 4u;
            const float *rwx = j->wx + (size_t)x * 4u;
            __m128 v = _mm_add_ps(
                _mm_add_ps(_mm_mul_ps(_mm_loadu_ps(tmp_row + (size_t)rx[0] * 3u), _mm_set1_ps(rwx[0])),
                           _mm_mul_ps(_mm_loadu_ps(tmp_row + (size_t)rx[1] * 3u), _mm_set1_ps(rwx[1]))),
                _mm_add_ps(_mm_mul_ps(_mm_loadu_ps(tmp_row + (size_t)rx[2] * 3u), _mm_set1_ps(rwx[2])),
                           _mm_mul_ps(_mm_loadu_ps(tmp_row + (size_t)rx[3] * 3u), _mm_set1_ps(rwx[3])))
            );
            v = _mm_min_ps(v_255, _mm_max_ps(v_zero, v));
            uint32_t c4; memcpy(&c4, cp + (size_t)x * 3u, 4u);
            __m128 vc = _mm_cvtepi32_ps(_mm_cvtepu8_epi32(_mm_cvtsi32_si128((int)c4)));
            __m128i iq = _mm_cvtps_epi32(_mm_mul_ps(_mm_sub_ps(v, vc), v_128));
            _mm_storel_epi64((__m128i *)(row_q7 + (size_t)x * 3u), _mm_packs_epi32(iq, iq));
        }
        const __m256 w0 = _mm256_insertf128_ps(_mm256_castps128_ps256(_mm_set1_ps(j->wx[4u * 4u + 0u])), _mm_set1_ps(j->wx[5u * 4u + 0u]), 1);
        const __m256 w1 = _mm256_insertf128_ps(_mm256_castps128_ps256(_mm_set1_ps(j->wx[4u * 4u + 1u])), _mm_set1_ps(j->wx[5u * 4u + 1u]), 1);
        const __m256 w2 = _mm256_insertf128_ps(_mm256_castps128_ps256(_mm_set1_ps(j->wx[4u * 4u + 2u])), _mm_set1_ps(j->wx[5u * 4u + 2u]), 1);
        const __m256 w3 = _mm256_insertf128_ps(_mm256_castps128_ps256(_mm_set1_ps(j->wx[4u * 4u + 3u])), _mm_set1_ps(j->wx[5u * 4u + 3u]), 1);
        const __m256 v256_zero = _mm256_setzero_ps();
        const __m256 v256_255 = _mm256_set1_ps(255.0f);
        const __m256 v256_128 = _mm256_set1_ps(128.0f);
        const float *tp = tmp_row;
        __m128 p0 = _mm_loadu_ps(tp + 0u);
        __m128 p1 = _mm_loadu_ps(tp + 3u);
        __m128 p2 = _mm_loadu_ps(tp + 6u);
        __m128 p3 = _mm_loadu_ps(tp + 9u);
        tp += 12u;
        for (; x < fast_x1; x += 2) {
            __m128 p4 = _mm_loadu_ps(tp);
            tp += 3u;
            __m256 t0 = _mm256_insertf128_ps(_mm256_castps128_ps256(p0), p1, 1);
            __m256 t1 = _mm256_insertf128_ps(_mm256_castps128_ps256(p1), p2, 1);
            __m256 t2 = _mm256_insertf128_ps(_mm256_castps128_ps256(p2), p3, 1);
            __m256 t3 = _mm256_insertf128_ps(_mm256_castps128_ps256(p3), p4, 1);
            __m256 v = _mm256_add_ps(
                _mm256_add_ps(_mm256_mul_ps(t0, w0), _mm256_mul_ps(t1, w1)),
                _mm256_add_ps(_mm256_mul_ps(t2, w2), _mm256_mul_ps(t3, w3))
            );
            v = _mm256_min_ps(v256_255, _mm256_max_ps(v256_zero, v));
            const uint8_t *cpx = cp + (size_t)x * 3u;
            uint32_t ce4, co4;
            memcpy(&ce4, cpx, 4u);
            memcpy(&co4, cpx + 3u, 4u);
            __m128i c8 = _mm_unpacklo_epi32(_mm_cvtsi32_si128((int)ce4), _mm_cvtsi32_si128((int)co4));
            __m256 vc = _mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(c8));
            __m256i iq = _mm256_cvtps_epi32(_mm256_mul_ps(_mm256_sub_ps(v, vc), v256_128));
            __m256i p16 = _mm256_packs_epi32(iq, iq);
            int16_t *ra = row_q7 + (size_t)x * 3u;
            _mm_storel_epi64((__m128i *)(ra + 0u), _mm256_castsi256_si128(p16));
            _mm_storel_epi64((__m128i *)(ra + 3u), _mm256_extracti128_si256(p16, 1));
            p0 = p1; p1 = p2; p2 = p3; p3 = p4;
        }
    }
    for (; x < dw; ++x) {
        const int32_t *rx = j->cx + (size_t)x * 4u;
        const float *rwx = j->wx + (size_t)x * 4u;
        __m128 v = _mm_add_ps(
            _mm_add_ps(_mm_mul_ps(_mm_loadu_ps(tmp_row + (size_t)rx[0] * 3u), _mm_set1_ps(rwx[0])),
                       _mm_mul_ps(_mm_loadu_ps(tmp_row + (size_t)rx[1] * 3u), _mm_set1_ps(rwx[1]))),
            _mm_add_ps(_mm_mul_ps(_mm_loadu_ps(tmp_row + (size_t)rx[2] * 3u), _mm_set1_ps(rwx[2])),
                       _mm_mul_ps(_mm_loadu_ps(tmp_row + (size_t)rx[3] * 3u), _mm_set1_ps(rwx[3])))
        );
        v = _mm_min_ps(v_255, _mm_max_ps(v_zero, v));
        const uint8_t *cpx = cp + (size_t)x * 3u;
        uint32_t c4;
        if (x + 1 < dw) memcpy(&c4, cpx, 4u);
        else c4 = (uint32_t)cpx[0] | ((uint32_t)cpx[1] << 8) | ((uint32_t)cpx[2] << 16);
        __m128 vc = _mm_cvtepi32_ps(_mm_cvtepu8_epi32(_mm_cvtsi32_si128((int)c4)));
        __m128i iq = _mm_cvtps_epi32(_mm_mul_ps(_mm_sub_ps(v, vc), v_128));
        int16_t tmp4[4];
        _mm_storel_epi64((__m128i *)tmp4, _mm_packs_epi32(iq, iq));
        row_q7[(size_t)x * 3u + 0u] = tmp4[0];
        row_q7[(size_t)x * 3u + 1u] = tmp4[1];
        row_q7[(size_t)x * 3u + 2u] = tmp4[2];
    }
}

HUIYU_TARGET_AVX2
static void kandinsky_tent_v_step_q7_avx2(
    const int16_t *p_add, const int16_t *p_mid, const int16_t *p_sub,
    int32_t *dT, int32_t *T,
    const uint8_t *cp, uint8_t *out, size_t n
) {
    const __m256i v_rnd = _mm256_set1_epi32(1 << 16);
    size_t c = 0u;
    for (; c + 16u <= n; c += 16u) {
        __m256i add16 = _mm256_loadu_si256((const __m256i *)(p_add + c));
        __m256i mid16 = _mm256_loadu_si256((const __m256i *)(p_mid + c));
        __m256i sub16 = _mm256_loadu_si256((const __m256i *)(p_sub + c));
        __m128i cp16 = _mm_loadu_si128((const __m128i *)(cp + c));

        __m256i dt0 = _mm256_add_epi32(_mm256_loadu_si256((const __m256i *)(dT + c)),
                                       _mm256_sub_epi32(_mm256_add_epi32(_mm256_cvtepi16_epi32(_mm256_castsi256_si128(add16)),
                                                                         _mm256_cvtepi16_epi32(_mm256_castsi256_si128(sub16))),
                                                        _mm256_slli_epi32(_mm256_cvtepi16_epi32(_mm256_castsi256_si128(mid16)), 1)));
        __m256i t0 = _mm256_add_epi32(_mm256_loadu_si256((const __m256i *)(T + c)), dt0);
        _mm256_storeu_si256((__m256i *)(dT + c), dt0);
        _mm256_storeu_si256((__m256i *)(T + c), t0);
        __m256i v0 = _mm256_add_epi32(_mm256_cvtepu8_epi32(cp16), _mm256_srai_epi32(_mm256_add_epi32(t0, v_rnd), 17));

        __m256i dt1 = _mm256_add_epi32(_mm256_loadu_si256((const __m256i *)(dT + c + 8u)),
                                       _mm256_sub_epi32(_mm256_add_epi32(_mm256_cvtepi16_epi32(_mm256_extracti128_si256(add16, 1)),
                                                                         _mm256_cvtepi16_epi32(_mm256_extracti128_si256(sub16, 1))),
                                                        _mm256_slli_epi32(_mm256_cvtepi16_epi32(_mm256_extracti128_si256(mid16, 1)), 1)));
        __m256i t1 = _mm256_add_epi32(_mm256_loadu_si256((const __m256i *)(T + c + 8u)), dt1);
        _mm256_storeu_si256((__m256i *)(dT + c + 8u), dt1);
        _mm256_storeu_si256((__m256i *)(T + c + 8u), t1);
        __m256i v1 = _mm256_add_epi32(_mm256_cvtepu8_epi32(_mm_srli_si128(cp16, 8)), _mm256_srai_epi32(_mm256_add_epi32(t1, v_rnd), 17));

        __m256i p16 = _mm256_permute4x64_epi64(_mm256_packus_epi32(v0, v1), _MM_SHUFFLE(3, 1, 2, 0));
        _mm_storeu_si128((__m128i *)(out + c), _mm_packus_epi16(_mm256_castsi256_si128(p16), _mm256_extracti128_si256(p16, 1)));
    }
    for (; c < n; ++c) {
        int32_t dt = dT[c] + ((int32_t)p_add[c] + (int32_t)p_sub[c] - 2 * (int32_t)p_mid[c]);
        int32_t t = T[c] + dt;
        dT[c] = dt; T[c] = t;
        int32_t v = (int32_t)cp[c] + ((t + (1 << 16)) >> 17);
        out[c] = (uint8_t)(v < 0 ? 0 : (v > 255 ? 255 : v));
    }
}

HUIYU_TARGET_AVX2
static void kandinsky_tent_v_step2_q7_avx2(
    const int16_t *pa0, const int16_t *pm0, const int16_t *ps0,
    const int16_t *pa1, const int16_t *pm1, const int16_t *ps1,
    int32_t *dT, int32_t *T,
    const uint8_t *cp0, uint8_t *out0,
    const uint8_t *cp1, uint8_t *out1,
    size_t n
) {
    const __m256i v_rnd = _mm256_set1_epi32(1 << 16);
    size_t c = 0u;
    for (; c + 16u <= n; c += 16u) {
        __m256i dt_lo = _mm256_loadu_si256((const __m256i *)(dT + c));
        __m256i t_lo  = _mm256_loadu_si256((const __m256i *)(T + c));
        __m256i dt_hi = _mm256_loadu_si256((const __m256i *)(dT + c + 8u));
        __m256i t_hi  = _mm256_loadu_si256((const __m256i *)(T + c + 8u));
        {
            __m256i a16 = _mm256_loadu_si256((const __m256i *)(pa0 + c));
            __m256i m16 = _mm256_loadu_si256((const __m256i *)(pm0 + c));
            __m256i s16 = _mm256_loadu_si256((const __m256i *)(ps0 + c));
            __m128i cp = _mm_loadu_si128((const __m128i *)(cp0 + c));
            dt_lo = _mm256_add_epi32(dt_lo, _mm256_sub_epi32(_mm256_add_epi32(_mm256_cvtepi16_epi32(_mm256_castsi256_si128(a16)), _mm256_cvtepi16_epi32(_mm256_castsi256_si128(s16))), _mm256_slli_epi32(_mm256_cvtepi16_epi32(_mm256_castsi256_si128(m16)), 1)));
            t_lo  = _mm256_add_epi32(t_lo, dt_lo);
            __m256i v0 = _mm256_add_epi32(_mm256_cvtepu8_epi32(cp), _mm256_srai_epi32(_mm256_add_epi32(t_lo, v_rnd), 17));
            dt_hi = _mm256_add_epi32(dt_hi, _mm256_sub_epi32(_mm256_add_epi32(_mm256_cvtepi16_epi32(_mm256_extracti128_si256(a16, 1)), _mm256_cvtepi16_epi32(_mm256_extracti128_si256(s16, 1))), _mm256_slli_epi32(_mm256_cvtepi16_epi32(_mm256_extracti128_si256(m16, 1)), 1)));
            t_hi  = _mm256_add_epi32(t_hi, dt_hi);
            __m256i v1 = _mm256_add_epi32(_mm256_cvtepu8_epi32(_mm_srli_si128(cp, 8)), _mm256_srai_epi32(_mm256_add_epi32(t_hi, v_rnd), 17));
            __m256i p16 = _mm256_permute4x64_epi64(_mm256_packus_epi32(v0, v1), _MM_SHUFFLE(3, 1, 2, 0));
            _mm_storeu_si128((__m128i *)(out0 + c), _mm_packus_epi16(_mm256_castsi256_si128(p16), _mm256_extracti128_si256(p16, 1)));
        }
        {
            __m256i a16 = _mm256_loadu_si256((const __m256i *)(pa1 + c));
            __m256i m16 = _mm256_loadu_si256((const __m256i *)(pm1 + c));
            __m256i s16 = _mm256_loadu_si256((const __m256i *)(ps1 + c));
            __m128i cp = _mm_loadu_si128((const __m128i *)(cp1 + c));
            dt_lo = _mm256_add_epi32(dt_lo, _mm256_sub_epi32(_mm256_add_epi32(_mm256_cvtepi16_epi32(_mm256_castsi256_si128(a16)), _mm256_cvtepi16_epi32(_mm256_castsi256_si128(s16))), _mm256_slli_epi32(_mm256_cvtepi16_epi32(_mm256_castsi256_si128(m16)), 1)));
            t_lo  = _mm256_add_epi32(t_lo, dt_lo);
            __m256i v0 = _mm256_add_epi32(_mm256_cvtepu8_epi32(cp), _mm256_srai_epi32(_mm256_add_epi32(t_lo, v_rnd), 17));
            dt_hi = _mm256_add_epi32(dt_hi, _mm256_sub_epi32(_mm256_add_epi32(_mm256_cvtepi16_epi32(_mm256_extracti128_si256(a16, 1)), _mm256_cvtepi16_epi32(_mm256_extracti128_si256(s16, 1))), _mm256_slli_epi32(_mm256_cvtepi16_epi32(_mm256_extracti128_si256(m16, 1)), 1)));
            t_hi  = _mm256_add_epi32(t_hi, dt_hi);
            __m256i v1 = _mm256_add_epi32(_mm256_cvtepu8_epi32(_mm_srli_si128(cp, 8)), _mm256_srai_epi32(_mm256_add_epi32(t_hi, v_rnd), 17));
            __m256i p16 = _mm256_permute4x64_epi64(_mm256_packus_epi32(v0, v1), _MM_SHUFFLE(3, 1, 2, 0));
            _mm_storeu_si128((__m128i *)(out1 + c), _mm_packus_epi16(_mm256_castsi256_si128(p16), _mm256_extracti128_si256(p16, 1)));
        }
        _mm256_storeu_si256((__m256i *)(dT + c), dt_lo);
        _mm256_storeu_si256((__m256i *)(T + c), t_lo);
        _mm256_storeu_si256((__m256i *)(dT + c + 8u), dt_hi);
        _mm256_storeu_si256((__m256i *)(T + c + 8u), t_hi);
    }
    for (; c < n; ++c) {
        int32_t dt = dT[c] + ((int32_t)pa0[c] + (int32_t)ps0[c] - 2 * (int32_t)pm0[c]);
        int32_t t = T[c] + dt;
        int32_t v = (int32_t)cp0[c] + ((t + (1 << 16)) >> 17);
        out0[c] = (uint8_t)(v < 0 ? 0 : (v > 255 ? 255 : v));
        dt += ((int32_t)pa1[c] + (int32_t)ps1[c] - 2 * (int32_t)pm1[c]);
        t += dt;
        v = (int32_t)cp1[c] + ((t + (1 << 16)) >> 17);
        out1[c] = (uint8_t)(v < 0 ? 0 : (v > 255 ? 255 : v));
        dT[c] = dt; T[c] = t;
    }
}

HUIYU_TARGET_AVX2
static void kandinsky_tent_apply_q7_avx2(const int32_t *T, const uint8_t *cp, uint8_t *out, size_t n) {
    const __m256i v_rnd = _mm256_set1_epi32(1 << 16);
    size_t c = 0u;
    for (; c + 16u <= n; c += 16u) {
        __m128i cp16 = _mm_loadu_si128((const __m128i *)(cp + c));
        __m256i c0 = _mm256_srai_epi32(_mm256_add_epi32(_mm256_loadu_si256((const __m256i *)(T + c)), v_rnd), 17);
        __m256i c1 = _mm256_srai_epi32(_mm256_add_epi32(_mm256_loadu_si256((const __m256i *)(T + c + 8u)), v_rnd), 17);
        __m256i v0 = _mm256_add_epi32(_mm256_cvtepu8_epi32(cp16), c0);
        __m256i v1 = _mm256_add_epi32(_mm256_cvtepu8_epi32(_mm_srli_si128(cp16, 8)), c1);
        __m256i p16 = _mm256_permute4x64_epi64(_mm256_packus_epi32(v0, v1), _MM_SHUFFLE(3, 1, 2, 0));
        _mm_storeu_si128((__m128i *)(out + c), _mm_packus_epi16(_mm256_castsi256_si128(p16), _mm256_extracti128_si256(p16, 1)));
    }
    for (; c < n; ++c) {
        int32_t v = (int32_t)cp[c] + ((T[c] + (1 << 16)) >> 17);
        out[c] = (uint8_t)(v < 0 ? 0 : (v > 255 ? 255 : v));
    }
}

HUIYU_TARGET_AVX2
static void kandinsky_tent_border_v_q7_avx2(
    const KandinskyFusedJob *j,
    int32_t y_lo, int32_t y_hi,
    int16_t *row_q7, float *tmp_a, float *tmp_b, float *tmp_row
) {
    const int32_t h = (int32_t)j->dst_h;
    const size_t row_floats = (size_t)j->dst_w * 3u;
    const size_t row_stride = row_floats + 8u;
    float *slab = (float *)malloc(67u * row_stride * sizeof(float));
    int16_t *h_out = (int16_t *)malloc((row_floats + 16u) * sizeof(int16_t));
    if (slab == NULL || h_out == NULL) {
        free(slab); free(h_out);
        return;
    }
    float *r0 = slab + 0u * row_stride, *r1 = slab + 3u * row_stride, *r2 = slab + 8u * row_stride;
    float *r4 = slab + 17u * row_stride, *r8 = slab + 34u * row_stride;
    int32_t next_v0 = (y_lo > 31) ? (y_lo - 31) : 0, end_v0 = (y_hi + 31 < h) ? (y_hi + 31) : h;
    int32_t next_v1 = (y_lo > 30) ? (y_lo - 30) : 0, end_v1 = (y_hi + 30 < h) ? (y_hi + 30) : h;
    int32_t next_v2 = (y_lo > 28) ? (y_lo - 28) : 0, end_v2 = (y_hi + 28 < h) ? (y_hi + 28) : h;
    int32_t next_v4 = (y_lo > 24) ? (y_lo - 24) : 0, end_v4 = (y_hi + 24 < h) ? (y_hi + 24) : h;
    int32_t next_v8 = (y_lo > 16) ? (y_lo - 16) : 0, end_v8 = (y_hi + 16 < h) ? (y_hi + 16) : h;
    int32_t next_out = y_lo;
    while (next_out < y_hi) {
        if (((next_out + 16 < h) ? (next_out + 16) : (h - 1)) < next_v8) {
            int32_t y = next_out++;
            int32_t yt = (y > 16) ? (y - 16) : 0, yb = (y + 16 < h) ? (y + 16) : (h - 1);
            kandinsky_v16_apply_row_avx2(r8 + (size_t)(yt % 33) * row_stride, r8 + (size_t)(y % 33) * row_stride, r8 + (size_t)(yb % 33) * row_stride,
                                         j->cropped + (size_t)y * row_floats, j->dst_rgb + (size_t)y * row_floats, row_floats);
        }
        if (next_v8 < end_v8 && ((next_v8 + 8 < h) ? (next_v8 + 8) : (h - 1)) < next_v4) {
            int32_t y = next_v8++;
            int32_t yt = (y > 8) ? (y - 8) : 0, yb = (y + 8 < h) ? (y + 8) : (h - 1);
            kandinsky_v_row_avx2(r4 + (size_t)(yt % 17) * row_stride, r4 + (size_t)(y % 17) * row_stride, r4 + (size_t)(yb % 17) * row_stride, r8 + (size_t)(y % 33) * row_stride, row_floats);
        }
        if (next_v4 < end_v4 && ((next_v4 + 4 < h) ? (next_v4 + 4) : (h - 1)) < next_v2) {
            int32_t y = next_v4++;
            int32_t yt = (y > 4) ? (y - 4) : 0, yb = (y + 4 < h) ? (y + 4) : (h - 1);
            kandinsky_v_row_avx2(r2 + (size_t)(yt % 9) * row_stride, r2 + (size_t)(y % 9) * row_stride, r2 + (size_t)(yb % 9) * row_stride, r4 + (size_t)(y % 17) * row_stride, row_floats);
        }
        if (next_v2 < end_v2 && ((next_v2 + 2 < h) ? (next_v2 + 2) : (h - 1)) < next_v1) {
            int32_t y = next_v2++;
            int32_t yt = (y > 2) ? (y - 2) : 0, yb = (y + 2 < h) ? (y + 2) : (h - 1);
            kandinsky_v_row_avx2(r1 + (size_t)(yt % 5) * row_stride, r1 + (size_t)(y % 5) * row_stride, r1 + (size_t)(yb % 5) * row_stride, r2 + (size_t)(y % 9) * row_stride, row_floats);
        }
        if (next_v1 < end_v1 && ((next_v1 + 1 < h) ? (next_v1 + 1) : (h - 1)) < next_v0) {
            int32_t y = next_v1++;
            int32_t yt = (y > 1) ? (y - 1) : 0, yb = (y + 1 < h) ? (y + 1) : (h - 1);
            kandinsky_v_row_avx2(r0 + (size_t)(yt % 3) * row_stride, r0 + (size_t)(y % 3) * row_stride, r0 + (size_t)(yb % 3) * row_stride, r1 + (size_t)(y % 5) * row_stride, row_floats);
        }
        if (next_v0 < end_v0) {
            int32_t y = next_v0++;
            kandinsky_compute_delta_q7_avx2(j, y, row_q7, tmp_row);
            kandinsky_h_tent_q7_1row_avx2(row_q7, h_out, (int32_t)j->dst_w, tmp_a, tmp_b);
            float *dst_f = r0 + (size_t)(y % 3) * row_stride;
            for (size_t c = 0u; c < row_floats; ++c) dst_f[c] = (float)h_out[c] * (1.0f / 128.0f);
        }
    }
    free(h_out);
    free(slab);
}

HUIYU_TARGET_AVX2
static void kandinsky_fused_avx2(const KandinskyFusedJob *j) {
    const int32_t dw = (int32_t)j->dst_w;
    const int32_t h = (int32_t)j->dst_h;
    const int32_t y0 = (int32_t)j->y_start;
    const int32_t y1 = (int32_t)j->y_end;
    const size_t row_floats = (size_t)dw * 3u;
    const size_t row_stride = (row_floats + 15u) & ~15u;

    int16_t *rq0 = (int16_t *)malloc(row_stride * sizeof(int16_t));
    int16_t *rq1 = (int16_t *)malloc(row_stride * sizeof(int16_t));
    float *tmp_a = (float *)malloc((64u * 3u + 8u) * sizeof(float));
    float *tmp_b = (float *)malloc((64u * 3u + 8u) * sizeof(float));
    float *tmp_row = (j->src_w != j->dst_w || j->src_h != j->dst_h) ? (float *)malloc(((size_t)j->src_w * 3u + 8u) * sizeof(float)) : NULL;
    if (rq0 == NULL || rq1 == NULL || tmp_a == NULL || tmp_b == NULL ||
        ((j->src_w != j->dst_w || j->src_h != j->dst_h) && tmp_row == NULL)) {
        free(tmp_row); free(tmp_b); free(tmp_a); free(rq1); free(rq0);
        return;
    }

    if (h < 96) {
        kandinsky_tent_border_v_q7_avx2(j, y0, y1, rq0, tmp_a, tmp_b, tmp_row);
        free(tmp_row); free(tmp_b); free(tmp_a); free(rq1); free(rq0);
        return;
    }

    int32_t mid_y0 = (y0 > 31) ? y0 : 31;
    int32_t mid_y1 = (y1 < h - 31) ? y1 : (h - 31);
    if (y0 < mid_y0 && y0 < y1) {
        int32_t top_end = (y1 < 31) ? y1 : 31;
        kandinsky_tent_border_v_q7_avx2(j, y0, top_end, rq0, tmp_a, tmp_b, tmp_row);
    }
    if (mid_y0 < mid_y1) {
        const int32_t RING_N = 66;
        int16_t *ring = (int16_t *)malloc((size_t)RING_N * row_stride * sizeof(int16_t));
        int32_t *T = (int32_t *)calloc(row_stride, sizeof(int32_t));
        int32_t *dT = (int32_t *)calloc(row_stride, sizeof(int32_t));
        if (ring != NULL && T != NULL && dT != NULL) {
            int32_t k = -31;
            for (; k + 1 <= 31; k += 2) {
                int32_t ry0 = mid_y0 + k, ry1 = mid_y0 + k + 1;
                int16_t *s0 = ring + (size_t)(ry0 % RING_N) * row_stride;
                int16_t *s1 = ring + (size_t)(ry1 % RING_N) * row_stride;
                kandinsky_compute_delta_q7_avx2(j, ry0, rq0, tmp_row);
                kandinsky_compute_delta_q7_avx2(j, ry1, rq1, tmp_row);
                kandinsky_h_tent_q7_2rows_avx2(rq0, rq1, s0, s1, dw, tmp_a, tmp_b);
                int32_t wt0 = 32 - (k < 0 ? -k : k), wd0 = (k <= 0) ? -1 : 1;
                int32_t wt1 = 32 - ((k + 1) < 0 ? -(k + 1) : (k + 1)), wd1 = (k + 1 <= 0) ? -1 : 1;
                for (size_t c = 0u; c < row_floats; ++c) {
                    int32_t v0 = s0[c], v1 = s1[c];
                    T[c] += v0 * wt0 + v1 * wt1;
                    dT[c] += v0 * wd0 + v1 * wd1;
                }
            }
            if (k == 31) {
                int32_t ry = mid_y0 + 31;
                int16_t *s0 = ring + (size_t)(ry % RING_N) * row_stride;
                kandinsky_compute_delta_q7_avx2(j, ry, rq0, tmp_row);
                kandinsky_h_tent_q7_1row_avx2(rq0, s0, dw, tmp_a, tmp_b);
                for (size_t c = 0u; c < row_floats; ++c) { T[c] += (int32_t)s0[c]; dT[c] += (int32_t)s0[c]; }
            }
            kandinsky_tent_apply_q7_avx2(T, j->cropped + (size_t)mid_y0 * row_floats, j->dst_rgb + (size_t)mid_y0 * row_floats, row_floats);

            if (mid_y0 + 1 < mid_y1) {
                int32_t ry = mid_y0 + 32;
                int16_t *s0 = ring + (size_t)(ry % RING_N) * row_stride;
                kandinsky_compute_delta_q7_avx2(j, ry, rq0, tmp_row);
                kandinsky_h_tent_q7_1row_avx2(rq0, s0, dw, tmp_a, tmp_b);
                for (size_t c = 0u; c < row_floats; ++c) { dT[c] += (int32_t)s0[c]; T[c] += dT[c]; }
                kandinsky_tent_apply_q7_avx2(T, j->cropped + (size_t)(mid_y0 + 1) * row_floats, j->dst_rgb + (size_t)(mid_y0 + 1) * row_floats, row_floats);
            }

            int32_t y = mid_y0 + 2;
            for (; y + 1 < mid_y1; y += 2) {
                int32_t rya0 = y + 31, rya1 = y + 32;
                int16_t *pa0 = ring + (size_t)(rya0 % RING_N) * row_stride;
                int16_t *pa1 = ring + (size_t)(rya1 % RING_N) * row_stride;
                kandinsky_compute_delta_q7_avx2(j, rya0, rq0, tmp_row);
                kandinsky_compute_delta_q7_avx2(j, rya1, rq1, tmp_row);
                kandinsky_h_tent_q7_2rows_avx2(rq0, rq1, pa0, pa1, dw, tmp_a, tmp_b);
                kandinsky_tent_v_step2_q7_avx2(
                    pa0, ring + (size_t)((y - 1) % RING_N) * row_stride, ring + (size_t)((y - 33) % RING_N) * row_stride,
                    pa1, ring + (size_t)(y % RING_N) * row_stride, ring + (size_t)((y - 32) % RING_N) * row_stride,
                    dT, T,
                    j->cropped + (size_t)y * row_floats, j->dst_rgb + (size_t)y * row_floats,
                    j->cropped + (size_t)(y + 1) * row_floats, j->dst_rgb + (size_t)(y + 1) * row_floats,
                    row_floats
                );
            }
            if (y < mid_y1) {
                int32_t rya0 = y + 31;
                int16_t *pa0 = ring + (size_t)(rya0 % RING_N) * row_stride;
                kandinsky_compute_delta_q7_avx2(j, rya0, rq0, tmp_row);
                kandinsky_h_tent_q7_1row_avx2(rq0, pa0, dw, tmp_a, tmp_b);
                kandinsky_tent_v_step_q7_avx2(
                    pa0, ring + (size_t)((y - 1) % RING_N) * row_stride, ring + (size_t)((y - 33) % RING_N) * row_stride,
                    dT, T, j->cropped + (size_t)y * row_floats, j->dst_rgb + (size_t)y * row_floats, row_floats
                );
            }
        }
        free(dT); free(T); free(ring);
    }
    if (y1 > mid_y1 && y0 < y1) {
        int32_t bot_start = (y0 > h - 31) ? y0 : (h - 31);
        kandinsky_tent_border_v_q7_avx2(j, bot_start, y1, rq0, tmp_a, tmp_b, tmp_row);
    }
    free(tmp_row); free(tmp_b); free(tmp_a); free(rq1); free(rq0);
}
#endif

static void kandinsky_v_row_scalar(
    const float *pt,
    const float *pc,
    const float *pb,
    float *po,
    size_t row_floats
) {
    for (size_t c = 0u; c < row_floats; ++c) {
        po[c] = 0.5f * pc[c] + 0.25f * (pt[c] + pb[c]);
    }
}

static void kandinsky_compute_h_row_scalar(
    const KandinskyFusedJob *j,
    int32_t y,
    float *row_a,
    float *row_b,
    float *tmp_row,
    float *out_row
) {
    const uint32_t sw = j->src_w;
    const uint32_t dw = j->dst_w;
    const size_t row_floats = (size_t)dw * 3u;
    const size_t out_base = (size_t)y * row_floats;
    const uint8_t *cp = j->cropped + out_base;
    if (tmp_row == NULL) {
        const uint8_t *sp = j->src + out_base;
        for (size_t i = 0u; i < row_floats; ++i) row_a[i] = (float)sp[i] - (float)cp[i];
    } else {
        const int32_t *ry = j->cy + (size_t)y * 4u;
        const float *rwy = j->wy + (size_t)y * 4u;
        const uint8_t *r0 = j->src + (size_t)ry[0] * (size_t)sw * 3u;
        const uint8_t *r1 = j->src + (size_t)ry[1] * (size_t)sw * 3u;
        const uint8_t *r2 = j->src + (size_t)ry[2] * (size_t)sw * 3u;
        const uint8_t *r3 = j->src + (size_t)ry[3] * (size_t)sw * 3u;
        uint32_t sw3 = sw * 3u;
        for (uint32_t i = 0u; i < sw3; ++i) {
            tmp_row[i] = (float)r0[i] * rwy[0] + (float)r1[i] * rwy[1] + (float)r2[i] * rwy[2] + (float)r3[i] * rwy[3];
        }
        for (uint32_t x = 0u; x < dw; ++x) {
            const int32_t *rx = j->cx + (size_t)x * 4u;
            const float *rwx = j->wx + (size_t)x * 4u;
            const float *p0 = tmp_row + (size_t)rx[0] * 3u;
            const float *p1 = tmp_row + (size_t)rx[1] * 3u;
            const float *p2 = tmp_row + (size_t)rx[2] * 3u;
            const float *p3 = tmp_row + (size_t)rx[3] * 3u;
            for (uint32_t c = 0u; c < 3u; ++c) {
                float v = p0[c] * rwx[0] + p1[c] * rwx[1] + p2[c] * rwx[2] + p3[c] * rwx[3];
                if (v < 0.0f) v = 0.0f;
                else if (v > 255.0f) v = 255.0f;
                row_a[(size_t)x * 3u + c] = v - (float)cp[(size_t)x * 3u + c];
            }
        }
    }
    kandinsky_blur_h_row_scalar(row_a, row_b, (int32_t)dw, 1);
    kandinsky_blur_h_row_scalar(row_b, row_a, (int32_t)dw, 2);
    kandinsky_blur_h_row_scalar(row_a, row_b, (int32_t)dw, 4);
    kandinsky_blur_h_row_scalar(row_b, row_a, (int32_t)dw, 8);
    kandinsky_blur_h_row_scalar(row_a, out_row, (int32_t)dw, 16);
}

static void kandinsky_fused_pool_task(uint32_t worker_idx, void *ctx) {
    KandinskyFusedJob *j = &((KandinskyFusedJob *)ctx)[worker_idx];
#if defined(_M_X64) || defined(__x86_64__)
    if (j->use_avx2) {
        kandinsky_fused_avx2(j);
        return;
    }
#endif
    const uint32_t sw = j->src_w;
    const uint32_t dw = j->dst_w;
    const int32_t h = (int32_t)j->dst_h;
    const int32_t y0 = (int32_t)j->y_start;
    const int32_t y1 = (int32_t)j->y_end;
    const size_t row_floats = (size_t)dw * 3u;
    const size_t row_stride = row_floats + 8u;

    float *slab = (float *)malloc(69u * row_stride * sizeof(float));
    float *tmp_row = (sw != dw || j->src_h != j->dst_h) ? (float *)malloc(((size_t)sw * 3u + 8u) * sizeof(float)) : NULL;
    if (slab == NULL || ((sw != dw || j->src_h != j->dst_h) && tmp_row == NULL)) {
        free(slab); free(tmp_row);
        return;
    }
    float *r0 = slab + 0u * row_stride;
    float *r1 = slab + 3u * row_stride;
    float *r2 = slab + 8u * row_stride;
    float *r4 = slab + 17u * row_stride;
    float *r8 = slab + 34u * row_stride;
    float *row_a = slab + 67u * row_stride;
    float *row_b = slab + 68u * row_stride;

    int32_t next_v0 = (y0 > 31) ? (y0 - 31) : 0;
    int32_t end_v0  = (y1 + 31 < h) ? (y1 + 31) : h;
    int32_t next_v1 = (y0 > 30) ? (y0 - 30) : 0;
    int32_t end_v1  = (y1 + 30 < h) ? (y1 + 30) : h;
    int32_t next_v2 = (y0 > 28) ? (y0 - 28) : 0;
    int32_t end_v2  = (y1 + 28 < h) ? (y1 + 28) : h;
    int32_t next_v4 = (y0 > 24) ? (y0 - 24) : 0;
    int32_t end_v4  = (y1 + 24 < h) ? (y1 + 24) : h;
    int32_t next_v8 = (y0 > 16) ? (y0 - 16) : 0;
    int32_t end_v8  = (y1 + 16 < h) ? (y1 + 16) : h;
    int32_t next_out = y0;

    while (next_out < y1) {
        if (((next_out + 16 < h) ? (next_out + 16) : (h - 1)) < next_v8) {
            int32_t y = next_out++;
            int32_t yt = (y > 16) ? (y - 16) : 0;
            int32_t yb = (y + 16 < h) ? (y + 16) : (h - 1);
            const float *pt = r8 + (size_t)(yt % 33) * row_stride;
            const float *pc = r8 + (size_t)(y % 33) * row_stride;
            const float *pb = r8 + (size_t)(yb % 33) * row_stride;
            const uint8_t *cp = j->cropped + (size_t)y * row_floats;
            uint8_t *out = j->dst_rgb + (size_t)y * row_floats;
            for (size_t c = 0u; c < row_floats; ++c) {
                float corr = 0.5f * pc[c] + 0.25f * (pt[c] + pb[c]);
                float v = (float)cp[c] + corr;
                if (v <= 0.0f) out[c] = 0u;
                else if (v >= 255.0f) out[c] = 255u;
                else out[c] = (uint8_t)(v + 0.5f);
            }
        }
        if (next_v8 < end_v8 && ((next_v8 + 8 < h) ? (next_v8 + 8) : (h - 1)) < next_v4) {
            int32_t y = next_v8++;
            int32_t yt = (y > 8) ? (y - 8) : 0;
            int32_t yb = (y + 8 < h) ? (y + 8) : (h - 1);
            kandinsky_v_row_scalar(r4 + (size_t)(yt % 17) * row_stride, r4 + (size_t)(y % 17) * row_stride, r4 + (size_t)(yb % 17) * row_stride, r8 + (size_t)(y % 33) * row_stride, row_floats);
        }
        if (next_v4 < end_v4 && ((next_v4 + 4 < h) ? (next_v4 + 4) : (h - 1)) < next_v2) {
            int32_t y = next_v4++;
            int32_t yt = (y > 4) ? (y - 4) : 0;
            int32_t yb = (y + 4 < h) ? (y + 4) : (h - 1);
            kandinsky_v_row_scalar(r2 + (size_t)(yt % 9) * row_stride, r2 + (size_t)(y % 9) * row_stride, r2 + (size_t)(yb % 9) * row_stride, r4 + (size_t)(y % 17) * row_stride, row_floats);
        }
        if (next_v2 < end_v2 && ((next_v2 + 2 < h) ? (next_v2 + 2) : (h - 1)) < next_v1) {
            int32_t y = next_v2++;
            int32_t yt = (y > 2) ? (y - 2) : 0;
            int32_t yb = (y + 2 < h) ? (y + 2) : (h - 1);
            kandinsky_v_row_scalar(r1 + (size_t)(yt % 5) * row_stride, r1 + (size_t)(y % 5) * row_stride, r1 + (size_t)(yb % 5) * row_stride, r2 + (size_t)(y % 9) * row_stride, row_floats);
        }
        if (next_v1 < end_v1 && ((next_v1 + 1 < h) ? (next_v1 + 1) : (h - 1)) < next_v0) {
            int32_t y = next_v1++;
            int32_t yt = (y > 1) ? (y - 1) : 0;
            int32_t yb = (y + 1 < h) ? (y + 1) : (h - 1);
            kandinsky_v_row_scalar(r0 + (size_t)(yt % 3) * row_stride, r0 + (size_t)(y % 3) * row_stride, r0 + (size_t)(yb % 3) * row_stride, r1 + (size_t)(y % 5) * row_stride, row_floats);
        }
        if (next_v0 < end_v0) {
            int32_t y = next_v0++;
            kandinsky_compute_h_row_scalar(j, y, row_a, row_b, tmp_row, r0 + (size_t)(y % 3) * row_stride);
        }
    }
    free(tmp_row);
    free(slab);
}

int32_t huiyu_sd_kandinsky_color_fix_rgb8(
    const uint8_t *cropped_rgb,
    const uint8_t *src_rgb,
    uint32_t src_w,
    uint32_t src_h,
    uint8_t *dst_rgb,
    uint32_t dst_w,
    uint32_t dst_h
) {
    if (cropped_rgb == NULL || src_rgb == NULL || dst_rgb == NULL
        || src_w == 0u || src_h == 0u || dst_w == 0u || dst_h == 0u) {
        return -1;
    }

    int32_t *cx = NULL;
    float *wx = NULL;
    int32_t *cy = NULL;
    float *wy = NULL;
    if (src_w != dst_w || src_h != dst_h) {
        cx = (int32_t *)malloc((size_t)dst_w * 4u * sizeof(int32_t));
        wx = (float *)malloc((size_t)dst_w * 4u * sizeof(float));
        cy = (int32_t *)malloc((size_t)dst_h * 4u * sizeof(int32_t));
        wy = (float *)malloc((size_t)dst_h * 4u * sizeof(float));
        if (cx == NULL || wx == NULL || cy == NULL || wy == NULL) {
            free(cx); free(wx); free(cy); free(wy);
            return -2;
        }
        double scale_x = (double)src_w / (double)dst_w;
        for (uint32_t x = 0u; x < dst_w; ++x) {
            double coord = ((double)x + 0.5) * scale_x - 0.5;
            int32_t base = (int32_t)floor(coord);
            float frac = (float)(coord - (double)base);
            float sum = 0.0f;
            for (int32_t k = 0; k < 4; ++k) {
                int32_t p = base + k - 1;
                if (p < 0) p = 0;
                else if (p >= (int32_t)src_w) p = (int32_t)src_w - 1;
                cx[(size_t)x * 4u + (size_t)k] = p;
                float wv = kandinsky_catmull_rom((float)(k - 1) - frac);
                wx[(size_t)x * 4u + (size_t)k] = wv;
                sum += wv;
            }
            if (sum != 0.0f) {
                float inv = 1.0f / sum;
                for (int32_t k = 0; k < 4; ++k) wx[(size_t)x * 4u + (size_t)k] *= inv;
            }
        }
        double scale_y = (double)src_h / (double)dst_h;
        for (uint32_t y = 0u; y < dst_h; ++y) {
            double coord = ((double)y + 0.5) * scale_y - 0.5;
            int32_t base = (int32_t)floor(coord);
            float frac = (float)(coord - (double)base);
            float sum = 0.0f;
            for (int32_t k = 0; k < 4; ++k) {
                int32_t p = base + k - 1;
                if (p < 0) p = 0;
                else if (p >= (int32_t)src_h) p = (int32_t)src_h - 1;
                cy[(size_t)y * 4u + (size_t)k] = p;
                float wv = kandinsky_catmull_rom((float)(k - 1) - frac);
                wy[(size_t)y * 4u + (size_t)k] = wv;
                sum += wv;
            }
            if (sum != 0.0f) {
                float inv = 1.0f / sum;
                for (int32_t k = 0; k < 4; ++k) wy[(size_t)y * 4u + (size_t)k] *= inv;
            }
        }
    }

    int use_avx2 = huiyu_cpu_has_avx2_bmi2_fma() ? 2 : huiyu_cpu_has_avx2();
    uint32_t workers = 1u;
    if (dst_h >= 256u) {
        workers = dst_h / 128u;
        uint32_t max_w = huiyu_cpu_pool_max_parallelism();
        if (workers > max_w) workers = max_w;
        if (workers > 16u) workers = 16u;
        if (workers < 1u) workers = 1u;
    }

    KandinskyFusedJob jobs[16];
    for (uint32_t t = 0u; t < workers; ++t) {
        jobs[t].src = src_rgb;
        jobs[t].cropped = cropped_rgb;
        jobs[t].dst_rgb = dst_rgb;
        jobs[t].src_w = src_w;
        jobs[t].src_h = src_h;
        jobs[t].dst_w = dst_w;
        jobs[t].dst_h = dst_h;
        jobs[t].cx = cx;
        jobs[t].wx = wx;
        jobs[t].cy = cy;
        jobs[t].wy = wy;
        jobs[t].y_start = (uint32_t)(((uint64_t)dst_h * (uint64_t)t) / (uint64_t)workers);
        jobs[t].y_end = (uint32_t)(((uint64_t)dst_h * (uint64_t)(t + 1u)) / (uint64_t)workers);
        jobs[t].use_avx2 = use_avx2;
    }
    huiyu_cpu_pool_run(kandinsky_fused_pool_task, jobs, workers);

    free(cx); free(wx); free(cy); free(wy);
    return 0;
}

// --- Fast SIMD PNG scanline unfilter (None/Sub/Up/Average/Paeth + RGBA->RGB strip) ---
// 100% bit-exact with PNG spec; AVX2 Up + branchless SSSE3 Paeth/Sub/Avg/RGBA-strip.
static inline uint8_t huiyu_paeth_pred(uint8_t a, uint8_t b, uint8_t c) {
    int p = (int)a + (int)b - (int)c;
    int pa = p - (int)a; if (pa < 0) pa = -pa;
    int pb = p - (int)b; if (pb < 0) pb = -pb;
    int pc = p - (int)c; if (pc < 0) pc = -pc;
    if (pa <= pb && pa <= pc) return a;
    if (pb <= pc) return b;
    return c;
}

#if defined(_M_X64) || defined(__x86_64__)
HUIYU_TARGET_AVX2
static void huiyu_unfilter_up_avx2(const uint8_t *raw, const uint8_t *prev, uint8_t *cur, size_t stride) {
    size_t x = 0u;
    for (; x + 32u <= stride; x += 32u) {
        __m256i vr = _mm256_loadu_si256((const __m256i *)(raw + x));
        __m256i vp = _mm256_loadu_si256((const __m256i *)(prev + x));
        _mm256_storeu_si256((__m256i *)(cur + x), _mm256_add_epi8(vr, vp));
    }
    for (; x < stride; ++x) cur[x] = (uint8_t)(raw[x] + prev[x]);
}

HUIYU_TARGET_SSSE3
static inline __m128i huiyu_load_px4(const uint8_t *p) {
    uint32_t v;
    memcpy(&v, p, 4u);
    return _mm_cvtsi32_si128((int)v);
}

HUIYU_TARGET_SSSE3
static inline void huiyu_store_px4(uint8_t *p, __m128i v) {
    uint32_t u = (uint32_t)_mm_cvtsi128_si32(v);
    memcpy(p, &u, 4u);
}

// Tile-capable Sub unfilter: handles arbitrary [x0, x1) slice where x0 is a multiple of bpp.
// For bpp==3, processes 4 RGB pixels (12 bytes) per iteration via prefix-sum shifts!
HUIYU_TARGET_SSSE3
static void huiyu_unfilter_sub_tile_ssse3(const uint8_t *raw, uint8_t *cur, size_t x0, size_t x1, uint32_t bpp) {
    if (bpp == 4u) {
        __m128i acc = (x0 >= 4u) ? _mm_shuffle_epi32(huiyu_load_px4(cur + x0 - 4u), 0x00) : _mm_setzero_si128();
        size_t x = x0;
        for (; x + 16u <= x1; x += 16u) {
            __m128i d = _mm_loadu_si128((const __m128i *)(raw + x));
            d = _mm_add_epi8(d, _mm_slli_si128(d, 4));
            d = _mm_add_epi8(d, _mm_slli_si128(d, 8));
            d = _mm_add_epi8(d, acc);
            _mm_storeu_si128((__m128i *)(cur + x), d);
            acc = _mm_shuffle_epi32(d, 0xFF);
        }
        for (; x < x1; ++x) cur[x] = (x < 4u) ? raw[x] : (uint8_t)(raw[x] + cur[x - 4u]);
        return;
    }
    const __m128i bcast_p0 = _mm_setr_epi8(0, 1, 2, 0, 1, 2, 0, 1, 2, 0, 1, 2, -1, -1, -1, -1);
    const __m128i bcast_p3 = _mm_setr_epi8(9, 10, 11, 9, 10, 11, 9, 10, 11, 9, 10, 11, -1, -1, -1, -1);
    __m128i acc = (x0 >= 3u) ? _mm_shuffle_epi8(huiyu_load_px4(cur + x0 - 3u), bcast_p0) : _mm_setzero_si128();
    size_t x = x0;
    for (; x + 16u <= x1; x += 12u) {
        __m128i d = _mm_loadu_si128((const __m128i *)(raw + x));
        d = _mm_add_epi8(d, _mm_slli_si128(d, 3));
        d = _mm_add_epi8(d, _mm_slli_si128(d, 6));
        d = _mm_add_epi8(d, acc);
        _mm_storeu_si128((__m128i *)(cur + x), d);
        acc = _mm_shuffle_epi8(d, bcast_p3);
    }
    for (; x < x1; ++x) cur[x] = (x < 3u) ? raw[x] : (uint8_t)(raw[x] + cur[x - 3u]);
}

// Tile-capable Avg unfilter using exact 8-bit complement identity:
//   floor_avg(a, b) = ~pavgb(~a, ~b)  =>  ~a_new = (pavgb(~a, ~b) - r) mod 256.
// Reduces loop-carried critical path to 2 single-cycle instructions (pavgb + psubb) per pixel!
HUIYU_TARGET_SSSE3
static void huiyu_unfilter_avg_tile_ssse3(const uint8_t *raw, const uint8_t *prev, uint8_t *cur, size_t x0, size_t x1, uint32_t bpp) {
    const __m128i ff = _mm_set1_epi8((char)-1);
    __m128i not_a = (x0 >= (size_t)bpp)
        ? _mm_xor_si128(huiyu_load_px4(cur + x0 - bpp), ff)
        : ff;
    size_t x = x0;
    if (bpp == 3u) {
        // Process 4 pixels (12 bytes) per batch with single 16B loads of raw & prev
        for (; x + 16u <= x1; x += 12u) {
            __m128i rv = _mm_loadu_si128((const __m128i *)(raw + x));
            __m128i nbv = _mm_xor_si128(_mm_loadu_si128((const __m128i *)(prev + x)), ff);
            not_a = _mm_sub_epi8(_mm_avg_epu8(not_a, nbv), rv);
            __m128i o0 = _mm_xor_si128(not_a, ff);
            not_a = _mm_sub_epi8(_mm_avg_epu8(not_a, _mm_srli_si128(nbv, 3)), _mm_srli_si128(rv, 3));
            __m128i o1 = _mm_xor_si128(not_a, ff);
            not_a = _mm_sub_epi8(_mm_avg_epu8(not_a, _mm_srli_si128(nbv, 6)), _mm_srli_si128(rv, 6));
            __m128i o2 = _mm_xor_si128(not_a, ff);
            not_a = _mm_sub_epi8(_mm_avg_epu8(not_a, _mm_srli_si128(nbv, 9)), _mm_srli_si128(rv, 9));
            __m128i o3 = _mm_xor_si128(not_a, ff);
            huiyu_store_px4(cur + x + 0u, o0);
            huiyu_store_px4(cur + x + 3u, o1);
            huiyu_store_px4(cur + x + 6u, o2);
            huiyu_store_px4(cur + x + 9u, o3);
        }
        for (; x < x1; ++x) {
            unsigned int a = (x >= 3u) ? cur[x - 3u] : 0u;
            cur[x] = (uint8_t)(raw[x] + ((a + (unsigned int)prev[x]) >> 1u));
        }
        return;
    }
    for (; x + 16u <= x1; x += 16u) {
        __m128i rv = _mm_loadu_si128((const __m128i *)(raw + x));
        __m128i nbv = _mm_xor_si128(_mm_loadu_si128((const __m128i *)(prev + x)), ff);
        not_a = _mm_sub_epi8(_mm_avg_epu8(not_a, nbv), rv);
        __m128i o0 = _mm_xor_si128(not_a, ff);
        not_a = _mm_sub_epi8(_mm_avg_epu8(not_a, _mm_srli_si128(nbv, 4)), _mm_srli_si128(rv, 4));
        __m128i o1 = _mm_xor_si128(not_a, ff);
        not_a = _mm_sub_epi8(_mm_avg_epu8(not_a, _mm_srli_si128(nbv, 8)), _mm_srli_si128(rv, 8));
        __m128i o2 = _mm_xor_si128(not_a, ff);
        not_a = _mm_sub_epi8(_mm_avg_epu8(not_a, _mm_srli_si128(nbv, 12)), _mm_srli_si128(rv, 12));
        __m128i o3 = _mm_xor_si128(not_a, ff);
        __m128i lo = _mm_unpacklo_epi32(o0, o1);
        __m128i hi = _mm_unpacklo_epi32(o2, o3);
        _mm_storeu_si128((__m128i *)(cur + x), _mm_unpacklo_epi64(lo, hi));
    }
    for (; x < x1; ++x) {
        unsigned int a = (x >= 4u) ? cur[x - 4u] : 0u;
        cur[x] = (uint8_t)(raw[x] + ((a + (unsigned int)prev[x]) >> 1u));
    }
}

// Tile-capable Paeth unfilter using exact SSE4.1 key-packed _mm_min_epi32 selector:
//   key = (dist << 10) | (priority << 8) | val, with priority a=0, b=1, c=2.
// Bit-exact for all 16,777,216 (a,b,c) triples; shorter critical path than cmpgt+blend.
HUIYU_TARGET_SSE41
static void huiyu_unfilter_paeth_tile_sse41(const uint8_t *raw, const uint8_t *prev, uint8_t *cur, size_t x0, size_t x1, uint32_t bpp) {
    const __m128i mask_ff = _mm_set1_epi32(0xFF);
    const __m128i prio_b = _mm_set1_epi32(0x100);
    const __m128i prio_c = _mm_set1_epi32(0x200);
    const __m128i pack4 = _mm_setr_epi8(0, 4, 8, 12, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1);
    __m128i a32 = (x0 >= (size_t)bpp) ? _mm_cvtepu8_epi32(huiyu_load_px4(cur + x0 - bpp)) : _mm_setzero_si128();
    __m128i c32 = (x0 >= (size_t)bpp) ? _mm_cvtepu8_epi32(huiyu_load_px4(prev + x0 - bpp)) : _mm_setzero_si128();
    size_t x = x0;
    for (; x + 4u <= x1; x += bpp) {
        __m128i r32 = _mm_cvtepu8_epi32(huiyu_load_px4(raw + x));
        __m128i b32 = _mm_cvtepu8_epi32(huiyu_load_px4(prev + x));
        __m128i bc = _mm_sub_epi32(b32, c32);
        __m128i pa_sh = _mm_slli_epi32(_mm_abs_epi32(bc), 10);
        __m128i b_tag = _mm_or_si128(b32, prio_b);
        __m128i c_tag = _mm_or_si128(c32, prio_c);
        __m128i ac = _mm_sub_epi32(a32, c32);
        __m128i pb = _mm_abs_epi32(ac);
        __m128i pc = _mm_abs_epi32(_mm_add_epi32(ac, bc));
        __m128i ka = _mm_or_si128(pa_sh, a32);
        __m128i kb = _mm_or_si128(_mm_slli_epi32(pb, 10), b_tag);
        __m128i kc = _mm_or_si128(_mm_slli_epi32(pc, 10), c_tag);
        __m128i m = _mm_min_epi32(_mm_min_epi32(ka, kb), kc);
        a32 = _mm_and_si128(_mm_add_epi32(r32, m), mask_ff);
        c32 = b32;
        huiyu_store_px4(cur + x, _mm_shuffle_epi8(a32, pack4));
    }
    for (; x < x1; ++x) {
        uint8_t a = (x >= (size_t)bpp) ? cur[x - bpp] : 0u;
        uint8_t c = (x >= (size_t)bpp) ? prev[x - bpp] : 0u;
        cur[x] = (uint8_t)(raw[x] + huiyu_paeth_pred(a, prev[x], c));
    }
}

HUIYU_TARGET_SSSE3
static void huiyu_unfilter_paeth_tile_ssse3(const uint8_t *raw, const uint8_t *prev, uint8_t *cur, size_t x0, size_t x1, uint32_t bpp) {
    const __m128i zero = _mm_setzero_si128();
    const __m128i mask_ff = _mm_set1_epi16(0xFF);
    __m128i a16 = (x0 >= (size_t)bpp) ? _mm_unpacklo_epi8(huiyu_load_px4(cur + x0 - bpp), zero) : zero;
    __m128i c16 = (x0 >= (size_t)bpp) ? _mm_unpacklo_epi8(huiyu_load_px4(prev + x0 - bpp), zero) : zero;
    size_t x = x0;
    for (; x + 4u <= x1; x += bpp) {
        __m128i r16 = _mm_unpacklo_epi8(huiyu_load_px4(raw + x), zero);
        __m128i b16 = _mm_unpacklo_epi8(huiyu_load_px4(prev + x), zero);
        __m128i bc = _mm_sub_epi16(b16, c16);
        __m128i ac = _mm_sub_epi16(a16, c16);
        __m128i pa = _mm_abs_epi16(bc);
        __m128i pb = _mm_abs_epi16(ac);
        __m128i pc = _mm_abs_epi16(_mm_add_epi16(ac, bc));
        __m128i not_a = _mm_or_si128(_mm_cmpgt_epi16(pa, pb), _mm_cmpgt_epi16(pa, pc));
        __m128i pick_c = _mm_cmpgt_epi16(pb, pc);
        __m128i b_or_c = _mm_or_si128(_mm_andnot_si128(pick_c, b16), _mm_and_si128(pick_c, c16));
        __m128i pred = _mm_or_si128(_mm_andnot_si128(not_a, a16), _mm_and_si128(not_a, b_or_c));
        a16 = _mm_and_si128(_mm_add_epi16(r16, pred), mask_ff);
        c16 = b16;
        huiyu_store_px4(cur + x, _mm_packus_epi16(a16, zero));
    }
    for (; x < x1; ++x) {
        uint8_t a = (x >= (size_t)bpp) ? cur[x - bpp] : 0u;
        uint8_t c = (x >= (size_t)bpp) ? prev[x - bpp] : 0u;
        cur[x] = (uint8_t)(raw[x] + huiyu_paeth_pred(a, prev[x], c));
    }
}

HUIYU_TARGET_SSSE3
static void huiyu_strip_rgba_to_rgb_ssse3(const uint8_t *src, uint8_t *dst, uint32_t width) {
    const __m128i shuf = _mm_setr_epi8(0, 1, 2, 4, 5, 6, 8, 9, 10, 12, 13, 14, -1, -1, -1, -1);
    uint32_t x = 0u;
    for (; x + 5u <= width; x += 4u) {
        __m128i v = _mm_loadu_si128((const __m128i *)(src + (size_t)x * 4u));
        _mm_storeu_si128((__m128i *)(dst + (size_t)x * 3u), _mm_shuffle_epi8(v, shuf));
    }
    for (; x < width; ++x) {
        dst[(size_t)x * 3u + 0u] = src[(size_t)x * 4u + 0u];
        dst[(size_t)x * 3u + 1u] = src[(size_t)x * 4u + 1u];
        dst[(size_t)x * 3u + 2u] = src[(size_t)x * 4u + 2u];
    }
}
#endif

static int32_t huiyu_unfilter_tile(
    uint8_t ftype,
    const uint8_t *raw,
    const uint8_t *prev,
    uint8_t *cur,
    size_t x0,
    size_t x1,
    uint32_t bpp,
    int use_avx2,
    int use_ssse3,
    int use_sse41
) {
    size_t len = x1 - x0;
    if (ftype == 0u) {
        memcpy(cur + x0, raw + x0, len);
    } else if (ftype == 1u) {
#if defined(_M_X64) || defined(__x86_64__)
        if (use_ssse3) {
            huiyu_unfilter_sub_tile_ssse3(raw, cur, x0, x1, bpp);
            return 0;
        }
#endif
        for (size_t x = x0; x < x1; ++x) cur[x] = (x < (size_t)bpp) ? raw[x] : (uint8_t)(raw[x] + cur[x - bpp]);
    } else if (ftype == 2u) {
        if (prev != NULL) {
#if defined(_M_X64) || defined(__x86_64__)
            if (use_avx2) {
                huiyu_unfilter_up_avx2(raw + x0, prev + x0, cur + x0, len);
                return 0;
            }
#endif
            for (size_t x = x0; x < x1; ++x) cur[x] = (uint8_t)(raw[x] + prev[x]);
        } else {
            memcpy(cur + x0, raw + x0, len);
        }
    } else if (ftype == 3u) {
        if (prev != NULL) {
#if defined(_M_X64) || defined(__x86_64__)
            if (use_ssse3) {
                huiyu_unfilter_avg_tile_ssse3(raw, prev, cur, x0, x1, bpp);
                return 0;
            }
#endif
            for (size_t x = x0; x < x1; ++x) {
                unsigned int a = (x >= (size_t)bpp) ? cur[x - bpp] : 0u;
                cur[x] = (uint8_t)(raw[x] + ((a + (unsigned int)prev[x]) >> 1));
            }
        } else {
            for (size_t x = x0; x < x1; ++x) {
                unsigned int a = (x >= (size_t)bpp) ? cur[x - bpp] : 0u;
                cur[x] = (uint8_t)(raw[x] + (a >> 1));
            }
        }
    } else if (ftype == 4u) {
        if (prev != NULL) {
#if defined(_M_X64) || defined(__x86_64__)
            if (use_sse41) {
                huiyu_unfilter_paeth_tile_sse41(raw, prev, cur, x0, x1, bpp);
                return 0;
            }
            if (use_ssse3) {
                huiyu_unfilter_paeth_tile_ssse3(raw, prev, cur, x0, x1, bpp);
                return 0;
            }
#endif
            for (size_t x = x0; x < x1; ++x) {
                uint8_t a = (x >= (size_t)bpp) ? cur[x - bpp] : 0u;
                uint8_t c = (x >= (size_t)bpp) ? prev[x - bpp] : 0u;
                cur[x] = (uint8_t)(raw[x] + huiyu_paeth_pred(a, prev[x], c));
            }
        } else {
#if defined(_M_X64) || defined(__x86_64__)
            if (use_ssse3) {
                huiyu_unfilter_sub_tile_ssse3(raw, cur, x0, x1, bpp);
                return 0;
            }
#endif
            for (size_t x = x0; x < x1; ++x) cur[x] = (x < (size_t)bpp) ? raw[x] : (uint8_t)(raw[x] + cur[x - bpp]);
        }
    } else {
        return -20;
    }
    return 0;
}

typedef struct {
    const uint8_t *inflated;
    uint8_t *out_rgb;
    size_t stride;
    size_t src_stride;
    uint32_t height;
    uint32_t workers;
    uint32_t ntiles;
    size_t tile_bytes;
    int use_avx2;
    int use_ssse3;
    int use_sse41;
    // Cacheline-padded per-worker monotonic progress counter (row * ntiles + tile + 1)
    volatile uint32_t progress[16][16];
} PngUnfilterPoolCtx;

static inline uint32_t png_atomic_load_u32_acq(const volatile uint32_t *p) {
#if defined(__clang__) || defined(__GNUC__)
    return __atomic_load_n(p, __ATOMIC_ACQUIRE);
#elif defined(_M_X64) || defined(_M_IX86)
    uint32_t v = *p;
    _ReadBarrier();
    return v;
#else
    return (uint32_t)InterlockedCompareExchange((volatile LONG *)p, 0, 0);
#endif
}

static inline void png_atomic_store_u32_rel(volatile uint32_t *p, uint32_t v) {
#if defined(__clang__) || defined(__GNUC__)
    __atomic_store_n(p, v, __ATOMIC_RELEASE);
#elif defined(_M_X64) || defined(_M_IX86)
    _WriteBarrier();
    *p = v;
#else
    InterlockedExchange((volatile LONG *)p, (LONG)v);
#endif
}

// Parallel column-band Up/None unfilter: zero inter-thread synchronization!
static void png_unfilter_up_col_pool_task(uint32_t worker_idx, void *ctx) {
    PngUnfilterPoolCtx *c = (PngUnfilterPoolCtx *)ctx;
    size_t x0 = ((c->stride * (size_t)worker_idx) / (size_t)c->workers) & ~(size_t)31u;
    size_t x1 = (worker_idx + 1u == c->workers) ? c->stride : (((c->stride * (size_t)(worker_idx + 1u)) / (size_t)c->workers) & ~(size_t)31u);
    if (x0 >= x1) return;
    size_t len = x1 - x0;
    for (uint32_t y = 0u; y < c->height; ++y) {
        const uint8_t *src = c->inflated + (size_t)y * c->src_stride;
        uint8_t *cur = c->out_rgb + (size_t)y * c->stride;
        const uint8_t *prev = (y > 0u) ? (c->out_rgb + (size_t)(y - 1u) * c->stride) : NULL;
        if (src[0] == 2u && prev != NULL) {
#if defined(_M_X64) || defined(__x86_64__)
            if (c->use_avx2) {
                huiyu_unfilter_up_avx2(src + 1u + x0, prev + x0, cur + x0, len);
                continue;
            }
#endif
            for (size_t x = x0; x < x1; ++x) cur[x] = (uint8_t)(src[1u + x] + prev[x]);
        } else {
            memcpy(cur + x0, src + 1u + x0, len);
        }
    }
}

// Parallel row-band None/Sub unfilter: zero vertical dependency!
static void png_unfilter_sub_row_pool_task(uint32_t worker_idx, void *ctx) {
    PngUnfilterPoolCtx *c = (PngUnfilterPoolCtx *)ctx;
    uint32_t y0 = (uint32_t)(((uint64_t)c->height * (uint64_t)worker_idx) / (uint64_t)c->workers);
    uint32_t y1 = (uint32_t)(((uint64_t)c->height * (uint64_t)(worker_idx + 1u)) / (uint64_t)c->workers);
    for (uint32_t y = y0; y < y1; ++y) {
        const uint8_t *src = c->inflated + (size_t)y * c->src_stride;
        uint8_t *cur = c->out_rgb + (size_t)y * c->stride;
        huiyu_unfilter_tile(src[0], src + 1u, NULL, cur, 0u, c->stride, 3u, c->use_avx2, c->use_ssse3, c->use_sse41);
    }
}

// Lock-free cyclic-row wavefront unfilter for arbitrary mixed/Paeth/Avg PNG filters (bpp == 3).
static void png_unfilter_wavefront_pool_task(uint32_t worker_idx, void *ctx) {
    PngUnfilterPoolCtx *c = (PngUnfilterPoolCtx *)ctx;
    uint32_t W = c->workers;
    uint32_t ntiles = c->ntiles;
    size_t tbytes = c->tile_bytes;
    uint32_t prev_worker = (worker_idx == 0u) ? (W - 1u) : (worker_idx - 1u);
    for (uint32_t y = worker_idx; y < c->height; y += W) {
        const uint8_t *src = c->inflated + (size_t)y * c->src_stride;
        uint8_t ftype = src[0];
        const uint8_t *raw = src + 1u;
        uint8_t *cur = c->out_rgb + (size_t)y * c->stride;
        const uint8_t *prev = (y > 0u) ? (c->out_rgb + (size_t)(y - 1u) * c->stride) : NULL;
        for (uint32_t tx = 0u; tx < ntiles; ++tx) {
            if (y > 0u && ftype >= 2u) {
                uint32_t need = (y - 1u) * ntiles + tx + 1u;
                while (png_atomic_load_u32_acq(&c->progress[prev_worker][0]) < need) {
#if defined(_M_X64) || defined(__x86_64__)
                    _mm_pause();
#endif
                }
            }
            size_t x0 = (size_t)tx * tbytes;
            size_t x1 = x0 + tbytes;
            if (x1 > c->stride) x1 = c->stride;
            huiyu_unfilter_tile(ftype, raw, prev, cur, x0, x1, 3u, c->use_avx2, c->use_ssse3, c->use_sse41);
            png_atomic_store_u32_rel(&c->progress[worker_idx][0], y * ntiles + tx + 1u);
        }
    }
}

int32_t huiyu_sd_png_unfilter_rgb8(
    const uint8_t *inflated,
    uint32_t width,
    uint32_t height,
    uint32_t bpp,
    uint8_t *out_rgb
) {
    if (inflated == NULL || out_rgb == NULL || width == 0u || height == 0u || (bpp != 3u && bpp != 4u)) {
        return -1;
    }
    int use_avx2 = huiyu_cpu_has_avx2_bmi2_fma() ? 2 : huiyu_cpu_has_avx2();
    int use_ssse3 = huiyu_cpu_has_ssse3();
    int use_sse41 = huiyu_cpu_has_sse41();
    size_t stride = (size_t)width * (size_t)bpp;
    size_t src_stride = stride + 1u;
    if (bpp == 3u) {
        // Validate all row filter bytes upfront and classify dependency pattern (~1 us for 3k rows)
        int has_vert = 0;
        int has_horiz = 0;
        for (uint32_t y = 0u; y < height; ++y) {
            uint8_t ft = inflated[(size_t)y * src_stride];
            if (ft > 4u) return -20;
            if (ft >= 2u) has_vert = 1;
            if (ft == 1u || ft == 3u || ft == 4u) has_horiz = 1;
        }
        uint32_t workers = huiyu_cpu_pool_max_parallelism();
        if (workers > 16u) workers = 16u;
        if (workers > 1u && stride * (size_t)height >= 512u * 1024u && height >= workers * 4u) {
            PngUnfilterPoolCtx pctx;
            memset(&pctx, 0, sizeof(pctx));
            pctx.inflated = inflated;
            pctx.out_rgb = out_rgb;
            pctx.stride = stride;
            pctx.src_stride = src_stride;
            pctx.height = height;
            pctx.workers = workers;
            pctx.use_avx2 = use_avx2;
            pctx.use_ssse3 = use_ssse3;
            pctx.use_sse41 = use_sse41;
            if (!has_vert) {
                // Pure None/Sub: independent rows
                huiyu_cpu_pool_run(png_unfilter_sub_row_pool_task, &pctx, workers);
                return 0;
            }
            if (!has_horiz && stride >= (size_t)workers * 64u) {
                // Pure Up/None: independent columns
                huiyu_cpu_pool_run(png_unfilter_up_col_pool_task, &pctx, workers);
                return 0;
            }
            // Mixed / Avg / Paeth: lock-free wavefront tiling (768B = 256 RGB pixels per tile)
            size_t tbytes = 768u;
            uint32_t ntiles = (uint32_t)((stride + tbytes - 1u) / tbytes);
            if (ntiles >= workers && (uint64_t)height * (uint64_t)ntiles < 0x70000000ULL) {
                pctx.tile_bytes = tbytes;
                pctx.ntiles = ntiles;
                huiyu_cpu_pool_run(png_unfilter_wavefront_pool_task, &pctx, workers);
                return 0;
            }
        }
        for (uint32_t y = 0u; y < height; ++y) {
            const uint8_t *src = inflated + (size_t)y * src_stride;
            uint8_t *cur = out_rgb + (size_t)y * stride;
            const uint8_t *prev = (y > 0u) ? (out_rgb + (size_t)(y - 1u) * stride) : NULL;
            int32_t rc = huiyu_unfilter_tile(src[0], src + 1u, prev, cur, 0u, stride, 3u, use_avx2, use_ssse3, use_sse41);
            if (rc != 0) return rc;
        }
        return 0;
    }
    uint8_t *row_a = (uint8_t *)malloc(stride + 16u);
    uint8_t *row_b = (uint8_t *)malloc(stride + 16u);
    if (row_a == NULL || row_b == NULL) {
        free(row_a); free(row_b);
        return -2;
    }
    size_t dst_stride = (size_t)width * 3u;
    for (uint32_t y = 0u; y < height; ++y) {
        const uint8_t *src = inflated + (size_t)y * src_stride;
        uint8_t *cur = ((y & 1u) == 0u) ? row_a : row_b;
        const uint8_t *prev = (y > 0u) ? (((y & 1u) == 0u) ? row_b : row_a) : NULL;
        int32_t rc = huiyu_unfilter_tile(src[0], src + 1u, prev, cur, 0u, stride, 4u, use_avx2, use_ssse3, use_sse41);
        if (rc != 0) {
            free(row_a); free(row_b);
            return rc;
        }
        uint8_t *dst = out_rgb + (size_t)y * dst_stride;
#if defined(_M_X64) || defined(__x86_64__)
        if (use_ssse3) {
            huiyu_strip_rgba_to_rgb_ssse3(cur, dst, width);
            continue;
        }
#endif
        for (uint32_t x = 0u; x < width; ++x) {
            dst[(size_t)x * 3u + 0u] = cur[(size_t)x * 4u + 0u];
            dst[(size_t)x * 3u + 1u] = cur[(size_t)x * 4u + 1u];
            dst[(size_t)x * 3u + 2u] = cur[(size_t)x * 4u + 2u];
        }
    }
    free(row_a);
    free(row_b);
    return 0;
}

// --- Native Anima Inpaint Kernels (1:1 bit-exact with runtime-rs anima_inpaint.rs) ---

#if defined(_M_X64) || defined(__x86_64__)
HUIYU_TARGET_AVX2
static void lanczos3_resize_gray8_band_avx2(
    const uint8_t *src,
    uint32_t src_w,
    uint8_t *dst,
    uint32_t dst_w,
    const LanczosSpans *rows,
    const LanczosSpans *cols,
    uint32_t y_start,
    uint32_t y_end
) {
    // Pad each column's weights to a multiple of 8 floats for contiguous AVX2 dot-products
    // (avoids microcoded Haswell vgatherdps; 1-2 vmulps per output pixel for typical scales).
    uint32_t max_col_taps = 0u;
    for (uint32_t x = 0u; x < dst_w; ++x) {
        uint32_t t = cols->offsets[x + 1u] - cols->offsets[x];
        if (t > max_col_taps) max_col_taps = t;
    }
    uint32_t stride_w = (max_col_taps + 7u) & ~7u;
    if (stride_w < 8u) stride_w = 8u;
    float *pad_w = (float *)calloc((size_t)dst_w * (size_t)stride_w, sizeof(float));
    float *scratch = (float *)calloc((size_t)src_w + (size_t)stride_w + 16u, sizeof(float));
    if (scratch == NULL || pad_w == NULL) {
        free(scratch);
        free(pad_w);
        return;
    }
    for (uint32_t x = 0u; x < dst_w; ++x) {
        uint32_t cw0 = cols->offsets[x];
        uint32_t t = cols->offsets[x + 1u] - cw0;
        memcpy(pad_w + (size_t)x * (size_t)stride_w, cols->weights + cw0, (size_t)t * sizeof(float));
    }
    union { uint32_t u; float f; } nb;
    nb.u = 0x3effFFFFu;
    const __m128 v_zero = _mm_setzero_ps();
    const __m128 v_255 = _mm_set1_ps(255.0f);
    const __m128 v_nb = _mm_set1_ps(nb.f);

    for (uint32_t y = y_start; y < y_end; ++y) {
        uint32_t rstart = rows->starts[y];
        uint32_t rw0 = rows->offsets[y];
        uint32_t rw1 = rows->offsets[y + 1u];
        if (rw0 < rw1) {
            uint32_t taps = rw1 - rw0;
            const uint8_t *base_row = src + (size_t)rstart * (size_t)src_w;
            const float *rw = rows->weights + rw0;
            uint32_t i = 0u;
            for (; i + 32u <= src_w; i += 32u) {
                __m256 vw0 = _mm256_set1_ps(rw[0]);
                __m128i b0 = _mm_loadu_si128((const __m128i *)(base_row + i));
                __m128i b1 = _mm_loadu_si128((const __m128i *)(base_row + i + 16u));
                __m256 acc0 = _mm256_mul_ps(_mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(b0)), vw0);
                __m256 acc1 = _mm256_mul_ps(_mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(_mm_srli_si128(b0, 8))), vw0);
                __m256 acc2 = _mm256_mul_ps(_mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(b1)), vw0);
                __m256 acc3 = _mm256_mul_ps(_mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(_mm_srli_si128(b1, 8))), vw0);
                const uint8_t *rp = base_row + (size_t)src_w + i;
                for (uint32_t k = 1u; k < taps; ++k, rp += (size_t)src_w) {
                    __m256 vwk = _mm256_set1_ps(rw[k]);
                    __m128i bk0 = _mm_loadu_si128((const __m128i *)rp);
                    __m128i bk1 = _mm_loadu_si128((const __m128i *)(rp + 16u));
                    acc0 = _mm256_add_ps(acc0, _mm256_mul_ps(_mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(bk0)), vwk));
                    acc1 = _mm256_add_ps(acc1, _mm256_mul_ps(_mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(_mm_srli_si128(bk0, 8))), vwk));
                    acc2 = _mm256_add_ps(acc2, _mm256_mul_ps(_mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(bk1)), vwk));
                    acc3 = _mm256_add_ps(acc3, _mm256_mul_ps(_mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(_mm_srli_si128(bk1, 8))), vwk));
                }
                _mm256_storeu_ps(scratch + i, acc0);
                _mm256_storeu_ps(scratch + i + 8u, acc1);
                _mm256_storeu_ps(scratch + i + 16u, acc2);
                _mm256_storeu_ps(scratch + i + 24u, acc3);
            }
            for (; i + 16u <= src_w; i += 16u) {
                __m256 vw0 = _mm256_set1_ps(rw[0]);
                __m128i b0 = _mm_loadu_si128((const __m128i *)(base_row + i));
                __m256 acc0 = _mm256_mul_ps(_mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(b0)), vw0);
                __m256 acc1 = _mm256_mul_ps(_mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(_mm_srli_si128(b0, 8))), vw0);
                for (uint32_t k = 1u; k < taps; ++k) {
                    __m256 vwk = _mm256_set1_ps(rw[k]);
                    __m128i bk = _mm_loadu_si128((const __m128i *)(base_row + (size_t)k * (size_t)src_w + i));
                    acc0 = _mm256_add_ps(acc0, _mm256_mul_ps(_mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(bk)), vwk));
                    acc1 = _mm256_add_ps(acc1, _mm256_mul_ps(_mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(_mm_srli_si128(bk, 8))), vwk));
                }
                _mm256_storeu_ps(scratch + i, acc0);
                _mm256_storeu_ps(scratch + i + 8u, acc1);
            }
            for (; i < src_w; ++i) {
                float acc = (float)base_row[i] * rw[0];
                for (uint32_t k = 1u; k < taps; ++k) {
                    acc = acc + (float)base_row[(size_t)k * (size_t)src_w + i] * rw[k];
                }
                scratch[i] = acc;
            }
        } else {
            memset(scratch, 0, (size_t)src_w * sizeof(float));
        }
        uint8_t *out_row = dst + (size_t)y * (size_t)dst_w;
        uint32_t x = 0u;
        for (; x + 4u <= dst_w; x += 4u) {
            const float *sp0 = scratch + cols->starts[x + 0u];
            const float *sp1 = scratch + cols->starts[x + 1u];
            const float *sp2 = scratch + cols->starts[x + 2u];
            const float *sp3 = scratch + cols->starts[x + 3u];
            const float *w0 = pad_w + (size_t)(x + 0u) * (size_t)stride_w;
            const float *w1 = pad_w + (size_t)(x + 1u) * (size_t)stride_w;
            const float *w2 = pad_w + (size_t)(x + 2u) * (size_t)stride_w;
            const float *w3 = pad_w + (size_t)(x + 3u) * (size_t)stride_w;
            __m256 a0 = _mm256_mul_ps(_mm256_loadu_ps(sp0), _mm256_loadu_ps(w0));
            __m256 a1 = _mm256_mul_ps(_mm256_loadu_ps(sp1), _mm256_loadu_ps(w1));
            __m256 a2 = _mm256_mul_ps(_mm256_loadu_ps(sp2), _mm256_loadu_ps(w2));
            __m256 a3 = _mm256_mul_ps(_mm256_loadu_ps(sp3), _mm256_loadu_ps(w3));
            for (uint32_t k = 8u; k < stride_w; k += 8u) {
                a0 = _mm256_add_ps(a0, _mm256_mul_ps(_mm256_loadu_ps(sp0 + k), _mm256_loadu_ps(w0 + k)));
                a1 = _mm256_add_ps(a1, _mm256_mul_ps(_mm256_loadu_ps(sp1 + k), _mm256_loadu_ps(w1 + k)));
                a2 = _mm256_add_ps(a2, _mm256_mul_ps(_mm256_loadu_ps(sp2 + k), _mm256_loadu_ps(w2 + k)));
                a3 = _mm256_add_ps(a3, _mm256_mul_ps(_mm256_loadu_ps(sp3 + k), _mm256_loadu_ps(w3 + k)));
            }
            // 4-way horizontal reduction: (a0, a1, a2, a3) -> __m128 [sum0, sum1, sum2, sum3]
            __m256 h01 = _mm256_hadd_ps(a0, a1);
            __m256 h23 = _mm256_hadd_ps(a2, a3);
            __m256 h0123 = _mm256_hadd_ps(h01, h23);
            __m128 sums = _mm_add_ps(_mm256_castps256_ps128(h0123), _mm256_extractf128_ps(h0123, 1));
            __m128i qi = _mm_cvttps_epi32(_mm_add_ps(_mm_min_ps(v_255, _mm_max_ps(v_zero, sums)), v_nb));
            __m128i p16 = _mm_packus_epi32(qi, qi);
            uint32_t packed = (uint32_t)_mm_cvtsi128_si32(_mm_packus_epi16(p16, p16));
            memcpy(out_row + x, &packed, 4u);
        }
        for (; x < dst_w; ++x) {
            uint32_t cstart = cols->starts[x];
            uint32_t cw0 = cols->offsets[x];
            uint32_t cw1 = cols->offsets[x + 1u];
            float acc = 0.0f;
            for (uint32_t k = cw0; k < cw1; ++k) {
                acc = acc + scratch[cstart + (k - cw0)] * cols->weights[k];
            }
            out_row[x] = lanczos_round_clamp_u8(acc);
        }
    }
    free(scratch);
    free(pad_w);
}
#endif

static void lanczos3_resize_gray8_band(
    const uint8_t *src,
    uint32_t src_w,
    uint8_t *dst,
    uint32_t dst_w,
    const LanczosSpans *rows,
    const LanczosSpans *cols,
    uint32_t y_start,
    uint32_t y_end
) {
    float *scratch = (float *)malloc((size_t)src_w * sizeof(float));
    if (scratch == NULL) return;
    for (uint32_t y = y_start; y < y_end; ++y) {
        uint32_t rstart = rows->starts[y];
        uint32_t rw0 = rows->offsets[y];
        uint32_t rw1 = rows->offsets[y + 1u];
        if (rw0 < rw1) {
            float w0 = rows->weights[rw0];
            const uint8_t *first = src + (size_t)rstart * (size_t)src_w;
            for (uint32_t i = 0u; i < src_w; ++i) {
                scratch[i] = (float)first[i] * w0;
            }
            for (uint32_t k = rw0 + 1u; k < rw1; ++k) {
                float wk = rows->weights[k];
                const uint8_t *line = src + (size_t)(rstart + (k - rw0)) * (size_t)src_w;
                for (uint32_t i = 0u; i < src_w; ++i) {
                    float prod = (float)line[i] * wk;
                    scratch[i] = scratch[i] + prod;
                }
            }
        } else {
            memset(scratch, 0, (size_t)src_w * sizeof(float));
        }
        uint8_t *out_row = dst + (size_t)y * (size_t)dst_w;
        for (uint32_t x = 0u; x < dst_w; ++x) {
            uint32_t cstart = cols->starts[x];
            uint32_t cw0 = cols->offsets[x];
            uint32_t cw1 = cols->offsets[x + 1u];
            float acc = 0.0f;
            for (uint32_t k = cw0; k < cw1; ++k) {
                float prod = scratch[cstart + (k - cw0)] * cols->weights[k];
                acc = acc + prod;
            }
            out_row[x] = lanczos_round_clamp_u8(acc);
        }
    }
    free(scratch);
}

static void lanczos_gray8_pool_task(uint32_t worker_idx, void *ctx) {
    LanczosThreadJob *jobs = (LanczosThreadJob *)ctx;
    LanczosThreadJob *j = &jobs[worker_idx];
#if defined(_M_X64) || defined(__x86_64__)
    if (j->use_avx2) {
        lanczos3_resize_gray8_band_avx2(j->src, j->src_w, j->dst, j->dst_w, j->rows, j->cols, j->y_start, j->y_end);
        return;
    }
#endif
    lanczos3_resize_gray8_band(j->src, j->src_w, j->dst, j->dst_w, j->rows, j->cols, j->y_start, j->y_end);
}

int32_t huiyu_sd_resize_lanczos3_gray8(
    const uint8_t *src,
    uint32_t src_w,
    uint32_t src_h,
    uint8_t *dst,
    uint32_t dst_w,
    uint32_t dst_h
) {
    if (src == NULL || dst == NULL || src_w == 0u || src_h == 0u || dst_w == 0u || dst_h == 0u) {
        return -1;
    }
    if (src_w == dst_w && src_h == dst_h) {
        memcpy(dst, src, (size_t)src_w * (size_t)src_h);
        return 0;
    }
    LanczosSpans rows, cols;
    if (build_lanczos3_spans(src_h, dst_h, &rows) != 0) return -2;
    if (build_lanczos3_spans(src_w, dst_w, &cols) != 0) {
        free_lanczos3_spans(&rows);
        return -2;
    }
    int use_avx2 = huiyu_cpu_has_avx2_bmi2_fma() ? 2 : huiyu_cpu_has_avx2();
    uint32_t workers = 1u;
    if (dst_h >= 256u) {
        workers = dst_h / 128u;
        uint32_t max_w = huiyu_cpu_pool_max_parallelism();
        if (workers > max_w) workers = max_w;
        if (workers > 16u) workers = 16u;
        if (workers < 1u) workers = 1u;
    }
    if (workers <= 1u) {
        LanczosThreadJob j = { src, src_w, dst, (size_t)dst_w, dst_w, &rows, &cols, 0u, dst_h, use_avx2 };
        lanczos_gray8_pool_task(0u, &j);
    } else {
        LanczosThreadJob jobs[16];
        for (uint32_t t = 0u; t < workers; ++t) {
            uint32_t y0 = (uint32_t)(((uint64_t)dst_h * (uint64_t)t) / (uint64_t)workers);
            uint32_t y1 = (uint32_t)(((uint64_t)dst_h * (uint64_t)(t + 1u)) / (uint64_t)workers);
            jobs[t].src = src;
            jobs[t].src_w = src_w;
            jobs[t].dst = dst;
            jobs[t].dst_stride_bytes = (size_t)dst_w;
            jobs[t].dst_w = dst_w;
            jobs[t].rows = &rows;
            jobs[t].cols = &cols;
            jobs[t].y_start = y0;
            jobs[t].y_end = y1;
            jobs[t].use_avx2 = use_avx2;
        }
        huiyu_cpu_pool_run(lanczos_gray8_pool_task, jobs, workers);
    }
    free_lanczos3_spans(&cols);
    free_lanczos3_spans(&rows);
    return 0;
}

int32_t huiyu_sd_resize_nearest_gray8(
    const uint8_t *src,
    uint32_t src_w,
    uint32_t src_h,
    uint8_t *dst,
    uint32_t dst_w,
    uint32_t dst_h
) {
    if (src == NULL || dst == NULL || src_w == 0u || src_h == 0u || dst_w == 0u || dst_h == 0u) {
        return -1;
    }
    if (src_w == dst_w && src_h == dst_h) {
        memcpy(dst, src, (size_t)src_w * (size_t)src_h);
        return 0;
    }
    uint32_t *sx_lut = (uint32_t *)malloc((size_t)dst_w * sizeof(uint32_t));
    if (sx_lut == NULL) return -2;
    for (uint32_t x = 0u; x < dst_w; ++x) {
        sx_lut[x] = (uint32_t)(((uint64_t)x * (uint64_t)src_w) / (uint64_t)dst_w);
    }
    uint32_t prev_sy = UINT32_MAX;
    const uint8_t *prev_drow = NULL;
    for (uint32_t y = 0u; y < dst_h; ++y) {
        uint32_t sy = (uint32_t)(((uint64_t)y * (uint64_t)src_h) / (uint64_t)dst_h);
        uint8_t *drow = dst + (size_t)y * (size_t)dst_w;
        if (sy == prev_sy && prev_drow != NULL) {
            memcpy(drow, prev_drow, (size_t)dst_w);
            continue;
        }
        const uint8_t *srow = src + (size_t)sy * (size_t)src_w;
        uint32_t x = 0u;
        for (; x + 4u <= dst_w; x += 4u) {
            drow[x + 0u] = srow[sx_lut[x + 0u]];
            drow[x + 1u] = srow[sx_lut[x + 1u]];
            drow[x + 2u] = srow[sx_lut[x + 2u]];
            drow[x + 3u] = srow[sx_lut[x + 3u]];
        }
        for (; x < dst_w; ++x) {
            drow[x] = srow[sx_lut[x]];
        }
        prev_sy = sy;
        prev_drow = drow;
    }
    free(sx_lut);
    return 0;
}

static void compute_fit_dims(uint32_t src_w, uint32_t src_h, uint32_t dst_w, uint32_t dst_h, uint32_t *out_fw, uint32_t *out_fh) {
    double sx = (double)dst_w / (double)src_w;
    double sy = (double)dst_h / (double)src_h;
    double scale = sx < sy ? sx : sy;
    double fw = round((double)src_w * scale);
    double fh = round((double)src_h * scale);
    if (fw < 1.0) fw = 1.0;
    if (fw > (double)dst_w) fw = (double)dst_w;
    if (fh < 1.0) fh = 1.0;
    if (fh > (double)dst_h) fh = (double)dst_h;
    *out_fw = (uint32_t)fw;
    *out_fh = (uint32_t)fh;
}

int32_t huiyu_sd_fit_canvas_rgb8(
    const uint8_t *src,
    uint32_t src_w,
    uint32_t src_h,
    uint8_t *dst,
    uint32_t dst_w,
    uint32_t dst_h
) {
    if (src == NULL || dst == NULL || src_w == 0u || src_h == 0u || dst_w == 0u || dst_h == 0u) {
        return -1;
    }
    if (src_w == dst_w && src_h == dst_h) {
        memcpy(dst, src, (size_t)src_w * (size_t)src_h * 3u);
        return 0;
    }
    uint32_t fw = 0u, fh = 0u;
    compute_fit_dims(src_w, src_h, dst_w, dst_h, &fw, &fh);
    if (fw == dst_w && fh == dst_h) {
        return huiyu_sd_resize_lanczos3_rgb8(src, src_w, src_h, dst, dst_w, dst_h);
    }
    size_t dst_stride = (size_t)dst_w * 3u;
    uint32_t left = (dst_w - fw) / 2u;
    uint32_t top = (dst_h - fh) / 2u;
    uint32_t right_x = left + fw;
    uint32_t bot_y = top + fh;
    // Clear only letterbox borders, then resize directly into centered ROI (zero temp alloc/copy).
    if (top > 0u) memset(dst, 0, (size_t)top * dst_stride);
    if (bot_y < dst_h) memset(dst + (size_t)bot_y * dst_stride, 0, (size_t)(dst_h - bot_y) * dst_stride);
    if (left > 0u || right_x < dst_w) {
        size_t lb = (size_t)left * 3u;
        size_t rb = (size_t)(dst_w - right_x) * 3u;
        for (uint32_t y = top; y < bot_y; ++y) {
            uint8_t *row = dst + (size_t)y * dst_stride;
            if (lb > 0u) memset(row, 0, lb);
            if (rb > 0u) memset(row + (size_t)right_x * 3u, 0, rb);
        }
    }
    return huiyu_sd_resize_lanczos3_rgb8_strided(
        src, src_w, src_h,
        dst + ((size_t)top * (size_t)dst_w + (size_t)left) * 3u,
        dst_stride, fw, fh
    );
}

#if defined(_M_X64) || defined(__x86_64__)
HUIYU_TARGET_AVX2
static void dilate_band_avx2(
    const uint8_t *cur, uint8_t *nxt,
    uint32_t width, uint32_t height,
    uint32_t min_x, uint32_t max_x,
    uint32_t y_start, uint32_t y_end
) {
    for (uint32_t y = y_start; y <= y_end; ++y) {
        const uint8_t *row = cur + (size_t)y * (size_t)width;
        const uint8_t *up = y > 0u ? (cur + (size_t)(y - 1u) * (size_t)width) : row;
        const uint8_t *dn = (y + 1u < height) ? (cur + (size_t)(y + 1u) * (size_t)width) : row;
        uint8_t *out = nxt + (size_t)y * (size_t)width;
        uint32_t x = min_x;
        if (x == 0u) {
            uint8_t v = row[0];
            if (width > 1u && row[1] > v) v = row[1];
            if (up[0] > v) v = up[0];
            if (dn[0] > v) v = dn[0];
            out[0] = v;
            x = 1u;
        }
        uint32_t vec_limit = (max_x + 1u < width) ? (max_x + 1u) : (width > 0u ? width - 1u : 0u);
        while (x + 32u <= vec_limit) {
            __m256i vc = _mm256_loadu_si256((const __m256i *)(row + x));
            __m256i vl = _mm256_loadu_si256((const __m256i *)(row + x - 1u));
            __m256i vr = _mm256_loadu_si256((const __m256i *)(row + x + 1u));
            __m256i vu = _mm256_loadu_si256((const __m256i *)(up + x));
            __m256i vd = _mm256_loadu_si256((const __m256i *)(dn + x));
            __m256i m = _mm256_max_epu8(_mm256_max_epu8(vc, _mm256_max_epu8(vl, vr)), _mm256_max_epu8(vu, vd));
            _mm256_storeu_si256((__m256i *)(out + x), m);
            x += 32u;
        }
        for (; x <= max_x; ++x) {
            uint8_t v = row[x];
            if (x > 0u && row[x - 1u] > v) v = row[x - 1u];
            if (x + 1u < width && row[x + 1u] > v) v = row[x + 1u];
            if (up[x] > v) v = up[x];
            if (dn[x] > v) v = dn[x];
            out[x] = v;
        }
    }
}

static inline uint32_t ctz32_u(uint32_t x) {
#if defined(_MSC_VER) && !defined(__clang__)
    unsigned long idx = 0;
    _BitScanForward(&idx, x);
    return (uint32_t)idx;
#else
    return (uint32_t)__builtin_ctz(x);
#endif
}

static inline uint32_t clz32_u(uint32_t x) {
#if defined(_MSC_VER) && !defined(__clang__)
    unsigned long idx = 0;
    _BitScanReverse(&idx, x);
    return 31u - (uint32_t)idx;
#else
    return (uint32_t)__builtin_clz(x);
#endif
}

HUIYU_TARGET_AVX2
static void dilate_scan_bbox_avx2(
    const uint8_t *src, uint32_t width, uint32_t height,
    uint32_t *out_min_x, uint32_t *out_max_x, uint32_t *out_min_y, uint32_t *out_max_y,
    int *out_is_binary
) {
    uint32_t min_x = width, max_x = 0u, min_y = height, max_y = 0u;
    int is_bin = 1;
    const __m256i v_zero = _mm256_setzero_si256();
    const __m256i v_ff = _mm256_set1_epi8((char)-1);
    for (uint32_t y = 0u; y < height; ++y) {
        const uint8_t *row = src + (size_t)y * (size_t)width;
        uint32_t x = 0u;
        uint32_t row_first = width, row_last = 0u;
        for (; x + 32u <= width; x += 32u) {
            __m256i v = _mm256_loadu_si256((const __m256i *)(row + x));
            uint32_t nz = ~(uint32_t)_mm256_movemask_epi8(_mm256_cmpeq_epi8(v, v_zero));
            if (nz != 0u) {
                uint32_t lo = x + ctz32_u(nz);
                uint32_t hi = x + 31u - clz32_u(nz);
                if (lo < row_first) row_first = lo;
                if (hi > row_last) row_last = hi;
                if (is_bin) {
                    __m256i ok = _mm256_or_si256(_mm256_cmpeq_epi8(v, v_zero), _mm256_cmpeq_epi8(v, v_ff));
                    if ((uint32_t)_mm256_movemask_epi8(ok) != 0xFFFFFFFFu) is_bin = 0;
                }
            }
        }
        for (; x < width; ++x) {
            uint8_t b = row[x];
            if (b != 0u) {
                if (x < row_first) row_first = x;
                if (x > row_last) row_last = x;
                if (b != 255u) is_bin = 0;
            }
        }
        if (row_first < width) {
            if (row_first < min_x) min_x = row_first;
            if (row_last > max_x) max_x = row_last;
            if (y < min_y) min_y = y;
            max_y = y;
        }
    }
    *out_min_x = min_x; *out_max_x = max_x; *out_min_y = min_y; *out_max_y = max_y;
    *out_is_binary = is_bin;
}
#endif

static void dilate_band_scalar(
    const uint8_t *cur, uint8_t *nxt,
    uint32_t width, uint32_t height,
    uint32_t min_x, uint32_t max_x,
    uint32_t y_start, uint32_t y_end
) {
    for (uint32_t y = y_start; y <= y_end; ++y) {
        const uint8_t *row = cur + (size_t)y * (size_t)width;
        const uint8_t *up = y > 0u ? (cur + (size_t)(y - 1u) * (size_t)width) : row;
        const uint8_t *dn = (y + 1u < height) ? (cur + (size_t)(y + 1u) * (size_t)width) : row;
        uint8_t *out = nxt + (size_t)y * (size_t)width;
        for (uint32_t x = min_x; x <= max_x; ++x) {
            uint8_t v = row[x];
            if (x > 0u && row[x - 1u] > v) v = row[x - 1u];
            if (x + 1u < width && row[x + 1u] > v) v = row[x + 1u];
            if (up[x] > v) v = up[x];
            if (dn[x] > v) v = dn[x];
            out[x] = v;
        }
    }
}

typedef struct {
    const uint8_t *cur;
    uint8_t *nxt;
    uint32_t width, height, min_x, max_x, y_start, y_end;
    int use_avx2;
} DilateBandJob;

static void dilate_band_exec(DilateBandJob *j) {
#if defined(_M_X64) || defined(__x86_64__)
    if (j->use_avx2) {
        dilate_band_avx2(j->cur, j->nxt, j->width, j->height, j->min_x, j->max_x, j->y_start, j->y_end);
        return;
    }
#endif
    dilate_band_scalar(j->cur, j->nxt, j->width, j->height, j->min_x, j->max_x, j->y_start, j->y_end);
}

static void dilate_band_pool_task(uint32_t worker_idx, void *ctx) {
    DilateBandJob *jobs = (DilateBandJob *)ctx;
    dilate_band_exec(&jobs[worker_idx]);
}

// 1D exact van Herk / Gil-Werman max filter of radius P (window L = 2P + 1), O(N) independent of P.
// AVX2 in-register 32-byte prefix/suffix scan + division-free 3-segment AVX2 output pass.
#if defined(_M_X64) || defined(__x86_64__)
HUIYU_TARGET_AVX2
static inline __m256i avx2_prefix_max_epu8(__m256i v) {
    v = _mm256_max_epu8(v, _mm256_slli_si256(v, 1));
    v = _mm256_max_epu8(v, _mm256_slli_si256(v, 2));
    v = _mm256_max_epu8(v, _mm256_slli_si256(v, 4));
    v = _mm256_max_epu8(v, _mm256_slli_si256(v, 8));
    __m128i lo = _mm256_castsi256_si128(v);
    __m128i lo_last = _mm_shuffle_epi8(lo, _mm_set1_epi8(15));
    __m256i cross = _mm256_inserti128_si256(_mm256_setzero_si256(), lo_last, 1);
    return _mm256_max_epu8(v, cross);
}

HUIYU_TARGET_AVX2
static inline __m256i avx2_suffix_max_epu8(__m256i v) {
    v = _mm256_max_epu8(v, _mm256_srli_si256(v, 1));
    v = _mm256_max_epu8(v, _mm256_srli_si256(v, 2));
    v = _mm256_max_epu8(v, _mm256_srli_si256(v, 4));
    v = _mm256_max_epu8(v, _mm256_srli_si256(v, 8));
    __m128i hi = _mm256_extracti128_si256(v, 1);
    __m128i hi_first = _mm_shuffle_epi8(hi, _mm_setzero_si128());
    __m256i cross = _mm256_zextsi128_si256(hi_first);
    return _mm256_max_epu8(v, cross);
}

HUIYU_TARGET_AVX2
static void van_herk_1d_u8_avx2(const uint8_t *in, uint8_t *out, uint8_t *pref, uint8_t *suff, uint32_t n, uint32_t p) {
    uint32_t L = 2u * p + 1u;
    for (uint32_t b0 = 0u; b0 < n; b0 += L) {
        uint32_t b1 = (b0 + L < n) ? (b0 + L) : n;
        uint8_t cur_max = 0u;
        uint32_t i = b0;
        for (; i + 32u <= b1; i += 32u) {
            __m256i v = _mm256_loadu_si256((const __m256i *)(in + i));
            __m256i pm = _mm256_max_epu8(avx2_prefix_max_epu8(v), _mm256_set1_epi8((char)cur_max));
            _mm256_storeu_si256((__m256i *)(pref + i), pm);
            cur_max = pref[i + 31u];
        }
        if (i < b1) {
            uint8_t m = (i == b0) ? in[b0] : cur_max;
            if (i == b0) { pref[b0] = m; i++; }
            for (; i < b1; ++i) {
                uint8_t v = in[i];
                m = (v > m) ? v : m;
                pref[i] = m;
            }
        }
        cur_max = 0u;
        uint32_t j = b1;
        while (j >= b0 + 32u) {
            j -= 32u;
            __m256i v = _mm256_loadu_si256((const __m256i *)(in + j));
            __m256i sm = _mm256_max_epu8(avx2_suffix_max_epu8(v), _mm256_set1_epi8((char)cur_max));
            _mm256_storeu_si256((__m256i *)(suff + j), sm);
            cur_max = suff[j];
        }
        if (j > b0) {
            uint8_t m = (j == b1) ? in[b1 - 1u] : cur_max;
            if (j == b1) { suff[b1 - 1u] = m; j--; }
            while (j > b0) {
                j--;
                uint8_t v = in[j];
                m = (v > m) ? v : m;
                suff[j] = m;
            }
        }
    }
    if (n <= L) {
        uint32_t left_lim = (p < n) ? p : n;
        for (uint32_t i = 0u; i < left_lim; ++i) {
            uint32_t hi = (i + p < n) ? (i + p) : (n - 1u);
            out[i] = pref[hi];
        }
        for (uint32_t i = left_lim; i < n; ++i) {
            uint32_t lo = (i > p) ? (i - p) : 0u;
            out[i] = (lo == 0u) ? pref[n - 1u] : suff[lo];
        }
        return;
    }
    memcpy(out, pref + p, p);
    uint32_t mid_end = n - p;
    uint32_t i = p;
    for (; i + 32u <= mid_end; i += 32u) {
        __m256i va = _mm256_loadu_si256((const __m256i *)(suff + i - p));
        __m256i vb = _mm256_loadu_si256((const __m256i *)(pref + i + p));
        _mm256_storeu_si256((__m256i *)(out + i), _mm256_max_epu8(va, vb));
    }
    for (; i < mid_end; ++i) {
        uint8_t a = suff[i - p], b = pref[i + p];
        out[i] = (a > b) ? a : b;
    }
    uint32_t last_blk = ((n - 1u) / L) * L;
    uint8_t last_pref = pref[n - 1u];
    for (uint32_t r = mid_end; r < n; ++r) {
        uint32_t lo = r - p;
        if (lo >= last_blk) {
            out[r] = suff[lo];
        } else {
            uint8_t a = suff[lo];
            out[r] = (a > last_pref) ? a : last_pref;
        }
    }
}
#endif

static void van_herk_1d_u8(const uint8_t *in, uint8_t *out, uint8_t *pref, uint8_t *suff, uint32_t n, uint32_t p) {
    uint32_t L = 2u * p + 1u;
    for (uint32_t b0 = 0u; b0 < n; b0 += L) {
        uint32_t b1 = (b0 + L < n) ? (b0 + L) : n;
        uint8_t m = in[b0];
        pref[b0] = m;
        for (uint32_t i = b0 + 1u; i < b1; ++i) {
            uint8_t v = in[i];
            m = (v > m) ? v : m;
            pref[i] = m;
        }
        m = in[b1 - 1u];
        suff[b1 - 1u] = m;
        for (uint32_t i = b1 - 1u; i > b0; --i) {
            uint8_t v = in[i - 1u];
            m = (v > m) ? v : m;
            suff[i - 1u] = m;
        }
    }
    if (n <= L) {
        uint32_t left_lim = (p < n) ? p : n;
        for (uint32_t i = 0u; i < left_lim; ++i) {
            uint32_t hi = (i + p < n) ? (i + p) : (n - 1u);
            out[i] = pref[hi];
        }
        for (uint32_t i = left_lim; i < n; ++i) {
            uint32_t lo = (i > p) ? (i - p) : 0u;
            out[i] = (lo == 0u) ? pref[n - 1u] : suff[lo];
        }
        return;
    }
    memcpy(out, pref + p, p);
    uint32_t mid_end = n - p;
    for (uint32_t i = p; i < mid_end; ++i) {
        uint8_t a = suff[i - p], b = pref[i + p];
        out[i] = (a > b) ? a : b;
    }
    uint32_t last_blk = ((n - 1u) / L) * L;
    uint8_t last_pref = pref[n - 1u];
    for (uint32_t r = mid_end; r < n; ++r) {
        uint32_t lo = r - p;
        if (lo >= last_blk) {
            out[r] = suff[lo];
        } else {
            uint8_t a = suff[lo];
            out[r] = (a > last_pref) ? a : last_pref;
        }
    }
}

typedef struct {
    const uint8_t *src;
    uint8_t *out_grid;
    uint32_t width, ox0, oy0, bh, lx_min, lx_max, ly_min, ly_max;
    uint32_t U, V, P;
    uint32_t u_start, u_end;
    int use_avx2;
} VanHerkRowJob;

static void van_herk_row_pool_task(uint32_t worker_idx, void *ctx) {
    VanHerkRowJob *j = &((VanHerkRowJob *)ctx)[worker_idx];
    uint32_t V = j->V, P = j->P, bh1 = j->bh - 1u;
    uint8_t *row_in = (uint8_t *)malloc((size_t)V);
    uint8_t *pref = (uint8_t *)malloc((size_t)V);
    uint8_t *suff = (uint8_t *)malloc((size_t)V);
    if (row_in == NULL || pref == NULL || suff == NULL) {
        free(suff); free(pref); free(row_in);
        return;
    }
    const ptrdiff_t diag_step = -(ptrdiff_t)j->width + 1;
    for (uint32_t u = j->u_start; u < j->u_end; ++u) {
        uint32_t lx0 = (u > j->ly_max) ? (u - j->ly_max) : 0u;
        if (lx0 < j->lx_min) lx0 = j->lx_min;
        if (u < j->ly_min || lx0 > j->lx_max) {
            memset(j->out_grid + (size_t)u * (size_t)V, 0, V);
            continue;
        }
        uint32_t lx1 = u - j->ly_min;
        if (lx1 > j->lx_max) lx1 = j->lx_max;
        if (lx0 > lx1) {
            memset(j->out_grid + (size_t)u * (size_t)V, 0, V);
            continue;
        }
        memset(row_in, 0, V);
        uint32_t ly0 = u - lx0;
        const uint8_t *sp = j->src + (size_t)(j->oy0 + ly0) * (size_t)j->width + (size_t)(j->ox0 + lx0);
        uint32_t v = 2u * lx0 + bh1 - u;
        uint32_t cnt = lx1 - lx0 + 1u;
        uint8_t any = 0u;
        for (uint32_t k = 0u; k < cnt; ++k) {
            uint8_t val = *sp;
            row_in[v] = val;
            any |= val;
            sp += diag_step;
            v += 2u;
        }
        if (any == 0u) {
            memset(j->out_grid + (size_t)u * (size_t)V, 0, V);
        } else {
#if defined(_M_X64) || defined(__x86_64__)
            if (j->use_avx2) {
                van_herk_1d_u8_avx2(row_in, j->out_grid + (size_t)u * (size_t)V, pref, suff, V, P);
            } else
#endif
            {
                van_herk_1d_u8(row_in, j->out_grid + (size_t)u * (size_t)V, pref, suff, V, P);
            }
        }
    }
    free(suff);
    free(pref);
    free(row_in);
}

typedef struct {
    const uint8_t *in_grid;
    uint8_t *out_grid;
    uint32_t U, V, P;
    uint32_t col_start, col_end;
    int use_avx2;
} VanHerkColJob;

#if defined(_M_X64) || defined(__x86_64__)
HUIYU_TARGET_AVX2
static void van_herk_col_strip_avx2(
    const uint8_t *in_grid, uint8_t *out_grid,
    uint32_t U, uint32_t V, uint32_t P,
    uint32_t col0, uint32_t cols,
    uint8_t *pref, uint8_t *suff
) {
    const size_t STRIP = 64u;
    uint32_t L = 2u * P + 1u;
    for (uint32_t b0 = 0u; b0 < U; b0 += L) {
        uint32_t b1 = (b0 + L < U) ? (b0 + L) : U;
        memcpy(pref + (size_t)b0 * STRIP, in_grid + (size_t)b0 * (size_t)V + col0, cols);
        for (uint32_t u = b0 + 1u; u < b1; ++u) {
            const uint8_t *prev = pref + (size_t)(u - 1u) * STRIP;
            const uint8_t *cur = in_grid + (size_t)u * (size_t)V + col0;
            uint8_t *dst = pref + (size_t)u * STRIP;
            uint32_t c = 0u;
            for (; c + 32u <= cols; c += 32u) {
                _mm256_storeu_si256((__m256i *)(dst + c), _mm256_max_epu8(
                    _mm256_loadu_si256((const __m256i *)(prev + c)),
                    _mm256_loadu_si256((const __m256i *)(cur + c))
                ));
            }
            for (; c < cols; ++c) dst[c] = (prev[c] > cur[c]) ? prev[c] : cur[c];
        }
        memcpy(suff + (size_t)(b1 - 1u) * STRIP, in_grid + (size_t)(b1 - 1u) * (size_t)V + col0, cols);
        for (uint32_t u = b1 - 1u; u > b0; --u) {
            const uint8_t *nxt = suff + (size_t)u * STRIP;
            const uint8_t *cur = in_grid + (size_t)(u - 1u) * (size_t)V + col0;
            uint8_t *dst = suff + (size_t)(u - 1u) * STRIP;
            uint32_t c = 0u;
            for (; c + 32u <= cols; c += 32u) {
                _mm256_storeu_si256((__m256i *)(dst + c), _mm256_max_epu8(
                    _mm256_loadu_si256((const __m256i *)(nxt + c)),
                    _mm256_loadu_si256((const __m256i *)(cur + c))
                ));
            }
            for (; c < cols; ++c) dst[c] = (nxt[c] > cur[c]) ? nxt[c] : cur[c];
        }
    }
    if (U <= L) {
        uint32_t left_lim = (P < U) ? P : U;
        for (uint32_t u = 0u; u < left_lim; ++u) {
            uint32_t hi = (u + P < U) ? (u + P) : (U - 1u);
            memcpy(out_grid + (size_t)u * (size_t)V + col0, pref + (size_t)hi * STRIP, cols);
        }
        for (uint32_t u = left_lim; u < U; ++u) {
            uint32_t lo = (u > P) ? (u - P) : 0u;
            const uint8_t *src_r = (lo == 0u) ? (pref + (size_t)(U - 1u) * STRIP) : (suff + (size_t)lo * STRIP);
            memcpy(out_grid + (size_t)u * (size_t)V + col0, src_r, cols);
        }
        return;
    }
    for (uint32_t u = 0u; u < P; ++u) {
        memcpy(out_grid + (size_t)u * (size_t)V + col0, pref + (size_t)(u + P) * STRIP, cols);
    }
    uint32_t mid_end = U - P;
    for (uint32_t u = P; u < mid_end; ++u) {
        uint8_t *dst = out_grid + (size_t)u * (size_t)V + col0;
        const uint8_t *sa = suff + (size_t)(u - P) * STRIP;
        const uint8_t *sb = pref + (size_t)(u + P) * STRIP;
        uint32_t c = 0u;
        for (; c + 32u <= cols; c += 32u) {
            _mm256_storeu_si256((__m256i *)(dst + c), _mm256_max_epu8(
                _mm256_loadu_si256((const __m256i *)(sa + c)),
                _mm256_loadu_si256((const __m256i *)(sb + c))
            ));
        }
        for (; c < cols; ++c) dst[c] = (sa[c] > sb[c]) ? sa[c] : sb[c];
    }
    uint32_t last_blk = ((U - 1u) / L) * L;
    const uint8_t *sb_last = pref + (size_t)(U - 1u) * STRIP;
    for (uint32_t u = mid_end; u < U; ++u) {
        uint32_t lo = u - P;
        uint8_t *dst = out_grid + (size_t)u * (size_t)V + col0;
        if (lo >= last_blk) {
            memcpy(dst, suff + (size_t)lo * STRIP, cols);
        } else {
            const uint8_t *sa = suff + (size_t)lo * STRIP;
            uint32_t c = 0u;
            for (; c + 32u <= cols; c += 32u) {
                _mm256_storeu_si256((__m256i *)(dst + c), _mm256_max_epu8(
                    _mm256_loadu_si256((const __m256i *)(sa + c)),
                    _mm256_loadu_si256((const __m256i *)(sb_last + c))
                ));
            }
            for (; c < cols; ++c) dst[c] = (sa[c] > sb_last[c]) ? sa[c] : sb_last[c];
        }
    }
}
#endif

static void van_herk_col_pool_task(uint32_t worker_idx, void *ctx) {
    VanHerkColJob *j = &((VanHerkColJob *)ctx)[worker_idx];
    const size_t STRIP = 64u;
    uint32_t U = j->U, V = j->V, P = j->P;
    uint8_t *pref = (uint8_t *)malloc((size_t)U * STRIP);
    uint8_t *suff = (uint8_t *)malloc((size_t)U * STRIP);
    if (pref == NULL || suff == NULL) {
        free(pref); free(suff);
        return;
    }
    uint32_t L = 2u * P + 1u;
    for (uint32_t col0 = j->col_start; col0 < j->col_end; col0 += (uint32_t)STRIP) {
        uint32_t cols = (j->col_end - col0 < (uint32_t)STRIP) ? (j->col_end - col0) : (uint32_t)STRIP;
#if defined(_M_X64) || defined(__x86_64__)
        if (j->use_avx2) {
            van_herk_col_strip_avx2(j->in_grid, j->out_grid, U, V, P, col0, cols, pref, suff);
            continue;
        }
#endif
        for (uint32_t b0 = 0u; b0 < U; b0 += L) {
            uint32_t b1 = (b0 + L < U) ? (b0 + L) : U;
            memcpy(pref + (size_t)b0 * STRIP, j->in_grid + (size_t)b0 * (size_t)V + col0, cols);
            for (uint32_t u = b0 + 1u; u < b1; ++u) {
                const uint8_t *prev = pref + (size_t)(u - 1u) * STRIP;
                const uint8_t *cur = j->in_grid + (size_t)u * (size_t)V + col0;
                uint8_t *dst = pref + (size_t)u * STRIP;
                for (uint32_t c = 0u; c < cols; ++c) dst[c] = (prev[c] > cur[c]) ? prev[c] : cur[c];
            }
            memcpy(suff + (size_t)(b1 - 1u) * STRIP, j->in_grid + (size_t)(b1 - 1u) * (size_t)V + col0, cols);
            for (uint32_t u = b1 - 1u; u > b0; --u) {
                const uint8_t *nxt = suff + (size_t)u * STRIP;
                const uint8_t *cur = j->in_grid + (size_t)(u - 1u) * (size_t)V + col0;
                uint8_t *dst = suff + (size_t)(u - 1u) * STRIP;
                for (uint32_t c = 0u; c < cols; ++c) dst[c] = (nxt[c] > cur[c]) ? nxt[c] : cur[c];
            }
        }
        for (uint32_t u = 0u; u < U; ++u) {
            uint32_t lo = (u > P) ? (u - P) : 0u;
            uint32_t hi = (u + P < U) ? (u + P) : (U - 1u);
            uint8_t *dst = j->out_grid + (size_t)u * (size_t)V + col0;
            if (lo / L == hi / L) {
                memcpy(dst, (lo == 0u) ? (pref + (size_t)hi * STRIP) : (suff + (size_t)lo * STRIP), cols);
            } else {
                const uint8_t *sa = suff + (size_t)lo * STRIP;
                const uint8_t *sb = pref + (size_t)hi * STRIP;
                for (uint32_t c = 0u; c < cols; ++c) dst[c] = (sa[c] > sb[c]) ? sa[c] : sb[c];
            }
        }
    }
    free(suff);
    free(pref);
}

typedef struct {
    const uint8_t *grid;
    uint8_t *dst;
    uint32_t width, V, ox0, ox1, oy0, bw, bh;
    uint32_t ly_start, ly_end;
} VanHerkGatherJob;

static void van_herk_gather_pool_task(uint32_t worker_idx, void *ctx) {
    VanHerkGatherJob *j = &((VanHerkGatherJob *)ctx)[worker_idx];
    const size_t stride = (size_t)j->V + 1u;
    for (uint32_t ly = j->ly_start; ly < j->ly_end; ++ly) {
        uint8_t *out_full = j->dst + (size_t)(j->oy0 + ly) * (size_t)j->width;
        if (j->ox0 > 0u) memset(out_full, 0, j->ox0);
        if (j->ox1 + 1u < j->width) memset(out_full + j->ox1 + 1u, 0, (size_t)(j->width - j->ox1 - 1u));
        uint8_t *orow = out_full + j->ox0;
        const uint8_t *gptr = j->grid + (size_t)ly * (size_t)j->V + (size_t)((j->bh - 1u) - ly);
        for (uint32_t lx = 0u; lx < j->bw; ++lx) {
            orow[lx] = gptr[(size_t)lx * stride];
        }
    }
}

typedef struct {
    const uint8_t *src;
    uint8_t *dgrid;
    uint8_t *dst;
    uint32_t width, height, ox0, ox1, oy0, bw, bh, passes;
    uint32_t start, end;
    int use_avx2;
} BinL1DtJob;

#if defined(_M_X64) || defined(__x86_64__)
HUIYU_TARGET_AVX2
static void bin_l1_dt_h_row_avx2(const uint8_t *srow, uint8_t *drow, uint32_t bw, uint8_t inf_d) {
    const __m256i v_zero = _mm256_setzero_si256();
    const __m256i v_inf = _mm256_set1_epi8((char)inf_d);
    uint8_t d = inf_d;
    uint32_t x = 0u;
    while (x < bw) {
        if (x + 32u <= bw) {
            __m256i sv = _mm256_loadu_si256((const __m256i *)(srow + x));
            uint32_t zmask = (uint32_t)_mm256_movemask_epi8(_mm256_cmpeq_epi8(sv, v_zero));
            if (zmask == 0xFFFFFFFFu && d == inf_d) {
                _mm256_storeu_si256((__m256i *)(drow + x), v_inf);
                x += 32u;
                continue;
            }
            if (zmask == 0u) {
                _mm256_storeu_si256((__m256i *)(drow + x), v_zero);
                d = 0u;
                x += 32u;
                continue;
            }
        }
        uint32_t end = (x + 32u <= bw) ? (x + 32u) : bw;
        for (; x < end; ++x) {
            if (srow[x] != 0u) d = 0u;
            else if (d < inf_d) d = (uint8_t)(d + 1u);
            drow[x] = d;
        }
    }
    d = inf_d;
    uint32_t rx = bw;
    while (rx > 0u) {
        if (rx >= 32u && d == inf_d) {
            __m256i dv = _mm256_loadu_si256((const __m256i *)(drow + rx - 32u));
            uint32_t imask = (uint32_t)_mm256_movemask_epi8(_mm256_cmpeq_epi8(dv, v_inf));
            if (imask == 0xFFFFFFFFu) {
                rx -= 32u;
                continue;
            }
        }
        uint32_t lim = (rx >= 32u) ? (rx - 32u) : 0u;
        while (rx > lim) {
            --rx;
            uint8_t cand = (d < inf_d) ? (uint8_t)(d + 1u) : inf_d;
            uint8_t cur = drow[rx];
            if (cand < cur) cur = cand;
            drow[rx] = cur;
            d = cur;
        }
    }
}

HUIYU_TARGET_AVX2
static void bin_l1_dt_v_strip_avx2(
    uint8_t *dgrid, uint8_t *dst,
    uint32_t width, uint32_t ox0, uint32_t oy0,
    uint32_t bw, uint32_t bh, uint8_t passes,
    uint32_t col_start, uint32_t col_end
) {
    const __m256i v_inf = _mm256_set1_epi8((char)(passes + 1u));
    const __m256i v_one = _mm256_set1_epi8(1);
    const __m256i v_pass = _mm256_set1_epi8((char)passes);
    uint32_t cx = col_start;
    for (; cx + 64u <= col_end; cx += 64u) {
        __m256i c0 = v_inf, c1 = v_inf;
        uint8_t *dp = dgrid + cx;
        for (uint32_t ly = 0u; ly < bh; ++ly, dp += bw) {
            c0 = _mm256_min_epu8(_mm256_loadu_si256((const __m256i *)dp), _mm256_adds_epu8(c0, v_one));
            c1 = _mm256_min_epu8(_mm256_loadu_si256((const __m256i *)(dp + 32u)), _mm256_adds_epu8(c1, v_one));
            _mm256_storeu_si256((__m256i *)dp, c0);
            _mm256_storeu_si256((__m256i *)(dp + 32u), c1);
        }
        c0 = v_inf; c1 = v_inf;
        dp = dgrid + (size_t)(bh - 1u) * (size_t)bw + cx;
        uint8_t *op = dst + (size_t)(oy0 + bh - 1u) * (size_t)width + ox0 + cx;
        for (uint32_t ly = bh; ly > 0u; --ly, dp -= bw, op -= width) {
            c0 = _mm256_min_epu8(_mm256_loadu_si256((const __m256i *)dp), _mm256_adds_epu8(c0, v_one));
            c1 = _mm256_min_epu8(_mm256_loadu_si256((const __m256i *)(dp + 32u)), _mm256_adds_epu8(c1, v_one));
            __m256i m0 = _mm256_cmpeq_epi8(_mm256_max_epu8(c0, v_pass), v_pass);
            __m256i m1 = _mm256_cmpeq_epi8(_mm256_max_epu8(c1, v_pass), v_pass);
            _mm256_storeu_si256((__m256i *)op, m0);
            _mm256_storeu_si256((__m256i *)(op + 32u), m1);
        }
    }
    for (; cx + 32u <= col_end; cx += 32u) {
        __m256i c0 = v_inf;
        uint8_t *dp = dgrid + cx;
        for (uint32_t ly = 0u; ly < bh; ++ly, dp += bw) {
            c0 = _mm256_min_epu8(_mm256_loadu_si256((const __m256i *)dp), _mm256_adds_epu8(c0, v_one));
            _mm256_storeu_si256((__m256i *)dp, c0);
        }
        c0 = v_inf;
        dp = dgrid + (size_t)(bh - 1u) * (size_t)bw + cx;
        uint8_t *op = dst + (size_t)(oy0 + bh - 1u) * (size_t)width + ox0 + cx;
        for (uint32_t ly = bh; ly > 0u; --ly, dp -= bw, op -= width) {
            c0 = _mm256_min_epu8(_mm256_loadu_si256((const __m256i *)dp), _mm256_adds_epu8(c0, v_one));
            __m256i m0 = _mm256_cmpeq_epi8(_mm256_max_epu8(c0, v_pass), v_pass);
            _mm256_storeu_si256((__m256i *)op, m0);
        }
    }
    uint8_t inf_d = (uint8_t)(passes + 1u);
    for (; cx < col_end; ++cx) {
        uint8_t c = inf_d;
        for (uint32_t ly = 0u; ly < bh; ++ly) {
            uint8_t cand = (c < inf_d) ? (uint8_t)(c + 1u) : inf_d;
            uint8_t v = dgrid[(size_t)ly * (size_t)bw + cx];
            if (cand < v) v = cand;
            dgrid[(size_t)ly * (size_t)bw + cx] = v;
            c = v;
        }
        c = inf_d;
        for (uint32_t ly = bh; ly > 0u; --ly) {
            uint32_t ry = ly - 1u;
            uint8_t cand = (c < inf_d) ? (uint8_t)(c + 1u) : inf_d;
            uint8_t v = dgrid[(size_t)ry * (size_t)bw + cx];
            if (cand < v) v = cand;
            c = v;
            dst[(size_t)(oy0 + ry) * (size_t)width + ox0 + cx] = (v <= passes) ? 255u : 0u;
        }
    }
}
#endif

static void bin_l1_dt_h_pool_task(uint32_t worker_idx, void *ctx) {
    BinL1DtJob *j = &((BinL1DtJob *)ctx)[worker_idx];
    uint8_t inf_d = (uint8_t)(j->passes + 1u);
    for (uint32_t ly = j->start; ly < j->end; ++ly) {
        const uint8_t *srow = j->src + (size_t)(j->oy0 + ly) * (size_t)j->width + j->ox0;
        uint8_t *drow = j->dgrid + (size_t)ly * (size_t)j->bw;
        uint8_t *out_full = j->dst + (size_t)(j->oy0 + ly) * (size_t)j->width;
        if (j->ox0 > 0u) memset(out_full, 0, j->ox0);
        if (j->ox1 + 1u < j->width) memset(out_full + j->ox1 + 1u, 0, (size_t)(j->width - j->ox1 - 1u));
#if defined(_M_X64) || defined(__x86_64__)
        if (j->use_avx2) {
            bin_l1_dt_h_row_avx2(srow, drow, j->bw, inf_d);
            continue;
        }
#endif
        uint8_t d = inf_d;
        for (uint32_t lx = 0u; lx < j->bw; ++lx) {
            if (srow[lx] != 0u) d = 0u;
            else if (d < inf_d) d = (uint8_t)(d + 1u);
            drow[lx] = d;
        }
        d = inf_d;
        for (uint32_t lx = j->bw; lx > 0u; --lx) {
            uint32_t rx = lx - 1u;
            uint8_t cand = (d < inf_d) ? (uint8_t)(d + 1u) : inf_d;
            if (cand < drow[rx]) drow[rx] = cand;
            d = drow[rx];
        }
    }
}

static void bin_l1_dt_v_pool_task(uint32_t worker_idx, void *ctx) {
    BinL1DtJob *j = &((BinL1DtJob *)ctx)[worker_idx];
#if defined(_M_X64) || defined(__x86_64__)
    if (j->use_avx2) {
        bin_l1_dt_v_strip_avx2(j->dgrid, j->dst, j->width, j->ox0, j->oy0, j->bw, j->bh, (uint8_t)j->passes, j->start, j->end);
        return;
    }
#endif
    uint8_t inf_d = (uint8_t)(j->passes + 1u);
    uint8_t p8 = (uint8_t)j->passes;
    for (uint32_t cx = j->start; cx < j->end; ++cx) {
        uint8_t c = inf_d;
        for (uint32_t ly = 0u; ly < j->bh; ++ly) {
            uint8_t cand = (c < inf_d) ? (uint8_t)(c + 1u) : inf_d;
            uint8_t v = j->dgrid[(size_t)ly * (size_t)j->bw + cx];
            if (cand < v) v = cand;
            j->dgrid[(size_t)ly * (size_t)j->bw + cx] = v;
            c = v;
        }
        c = inf_d;
        for (uint32_t ly = j->bh; ly > 0u; --ly) {
            uint32_t ry = ly - 1u;
            uint8_t cand = (c < inf_d) ? (uint8_t)(c + 1u) : inf_d;
            uint8_t v = j->dgrid[(size_t)ry * (size_t)j->bw + cx];
            if (cand < v) v = cand;
            c = v;
            j->dst[(size_t)(j->oy0 + ry) * (size_t)j->width + j->ox0 + cx] = (v <= p8) ? 255u : 0u;
        }
    }
}

typedef struct {
    const uint8_t *src;
    uint8_t *dst;
    uint32_t width, height, ox0, ox1, oy0, oy1, passes;
    uint32_t y_start, y_end;
    int use_avx2;
} DilateTiledJob;

// L2-resident temporal wavefront grayscale dilation: fuses all `passes` (< 24) inside a
// 64-row+halo L2 tile in one pool dispatch (1 DRAM pass instead of `passes` DRAM round-trips).
static void dilate_tiled_pool_task(uint32_t worker_idx, void *ctx) {
    DilateTiledJob *j = &((DilateTiledJob *)ctx)[worker_idx];
    uint32_t width = j->width, height = j->height, passes = j->passes;
    uint32_t ox0 = j->ox0, ox1 = j->ox1;
    // Horizontal tile span needs +passes halo on left/right clamped to [0, width-1]
    uint32_t hx0 = (ox0 > passes) ? (ox0 - passes) : 0u;
    uint32_t hx1 = (ox1 + passes < width) ? (ox1 + passes) : (width - 1u);
    uint32_t tw = hx1 - hx0 + 1u;
    const uint32_t TILE_H = 64u;
    uint32_t max_th = TILE_H + 2u * passes;
    uint8_t *buf_a = (uint8_t *)malloc((size_t)max_th * (size_t)tw);
    uint8_t *buf_b = (uint8_t *)malloc((size_t)max_th * (size_t)tw);
    if (buf_a == NULL || buf_b == NULL) {
        free(buf_a); free(buf_b);
        return;
    }

    for (uint32_t ty0 = j->y_start; ty0 < j->y_end; ty0 += TILE_H) {
        uint32_t ty1 = (ty0 + TILE_H < j->y_end) ? (ty0 + TILE_H) : j->y_end; // exclusive
        uint32_t hy0 = (ty0 > passes) ? (ty0 - passes) : 0u;
        uint32_t hy1 = (ty1 - 1u + passes < height) ? (ty1 - 1u + passes) : (height - 1u); // inclusive
        uint32_t th = hy1 - hy0 + 1u;

        for (uint32_t r = 0u; r < th; ++r) {
            memcpy(buf_a + (size_t)r * (size_t)tw, j->src + (size_t)(hy0 + r) * (size_t)width + hx0, (size_t)tw);
        }

        uint8_t *cur = buf_a;
        uint8_t *nxt = buf_b;
        for (uint32_t p = 0u; p < passes; ++p) {
            uint32_t rem = passes - 1u - p;
            uint32_t ay0 = (ty0 - hy0 > rem) ? (ty0 - hy0 - rem) : 0u;
            uint32_t ay1 = (ty1 - 1u - hy0 + rem < th) ? (ty1 - 1u - hy0 + rem) : (th - 1u);
            uint32_t ax0 = (ox0 - hx0 > rem) ? (ox0 - hx0 - rem) : 0u;
            uint32_t ax1 = (ox1 - hx0 + rem < tw) ? (ox1 - hx0 + rem) : (tw - 1u);
            DilateBandJob bj = { cur, nxt, tw, th, ax0, ax1, ay0, ay1, j->use_avx2 };
            dilate_band_exec(&bj);
            uint8_t *t = cur; cur = nxt; nxt = t;
        }

        uint32_t out_off_x = ox0 - hx0;
        uint32_t out_bw = ox1 - ox0 + 1u;
        for (uint32_t y = ty0; y < ty1; ++y) {
            uint8_t *out_full = j->dst + (size_t)y * (size_t)width;
            if (ox0 > 0u) memset(out_full, 0, ox0);
            if (ox1 + 1u < width) memset(out_full + ox1 + 1u, 0, (size_t)(width - ox1 - 1u));
            memcpy(out_full + ox0, cur + (size_t)(y - hy0) * (size_t)tw + out_off_x, (size_t)out_bw);
        }
    }
    free(buf_a);
    free(buf_b);
}

int32_t huiyu_sd_dilate_mask_gray8(
    const uint8_t *src,
    uint8_t *dst,
    uint32_t width,
    uint32_t height,
    uint32_t passes
) {
    if (src == NULL || dst == NULL || width == 0u || height == 0u) return -1;
    size_t n = (size_t)width * (size_t)height;
    if (passes == 0u) {
        if (dst != src) memcpy(dst, src, n);
        return 0;
    }
    int use_avx2 = huiyu_cpu_has_avx2_bmi2_fma() ? 2 : huiyu_cpu_has_avx2();
    uint32_t min_x = width, max_x = 0u, min_y = height, max_y = 0u;
    int is_binary = 1;
#if defined(_M_X64) || defined(__x86_64__)
    if (use_avx2) {
        dilate_scan_bbox_avx2(src, width, height, &min_x, &max_x, &min_y, &max_y, &is_binary);
    } else
#endif
    {
        for (uint32_t y = 0u; y < height; ++y) {
            const uint8_t *row = src + (size_t)y * (size_t)width;
            for (uint32_t x = 0u; x < width; ++x) {
                uint8_t b = row[x];
                if (b != 0u) {
                    if (x < min_x) min_x = x;
                    if (x > max_x) max_x = x;
                    if (y < min_y) min_y = y;
                    if (y > max_y) max_y = y;
                    if (b != 255u) is_binary = 0;
                }
            }
        }
    }
    if (min_x > max_x) {
        memset(dst, 0, n);
        return 0;
    }

    uint32_t ox0 = (min_x > passes) ? (min_x - passes) : 0u;
    uint32_t oy0 = (min_y > passes) ? (min_y - passes) : 0u;
    uint32_t ox1 = (max_x + passes < width) ? (max_x + passes) : (width - 1u);
    uint32_t oy1 = (max_y + passes < height) ? (max_y + passes) : (height - 1u);
    uint32_t bw = ox1 - ox0 + 1u;
    uint32_t bh = oy1 - oy0 + 1u;

    // Parallel AVX2 separable 2-pass Manhattan L1 distance transform for binary {0,255} masks.
    // Uses 1-byte u8 grid (32 lanes/AVX2 op) when passes <= 253, u16 fallback up to 64999.
    if (is_binary && passes >= 4u && passes <= 253u) {
        uint8_t *dgrid = (uint8_t *)malloc((size_t)bw * (size_t)bh);
        if (dgrid != NULL) {
            if (oy0 > 0u) memset(dst, 0, (size_t)oy0 * (size_t)width);
            if (oy1 + 1u < height) memset(dst + (size_t)(oy1 + 1u) * (size_t)width, 0, (size_t)(height - oy1 - 1u) * (size_t)width);
            uint32_t workers = huiyu_cpu_pool_max_parallelism();
            if (workers > 16u) workers = 16u;
            if ((size_t)bw * (size_t)bh < 131072u || bh < 64u || bw < 128u) workers = 1u;
            if (workers <= 1u) {
                BinL1DtJob hj = { src, dgrid, dst, width, height, ox0, ox1, oy0, bw, bh, passes, 0u, bh, use_avx2 };
                bin_l1_dt_h_pool_task(0u, &hj);
                BinL1DtJob vj = { src, dgrid, dst, width, height, ox0, ox1, oy0, bw, bh, passes, 0u, bw, use_avx2 };
                bin_l1_dt_v_pool_task(0u, &vj);
            } else {
                BinL1DtJob hjobs[16], vjobs[16];
                uint32_t cblocks = (bw + 31u) / 32u;
                for (uint32_t t = 0u; t < workers; ++t) {
                    uint32_t y0 = (uint32_t)(((uint64_t)bh * t) / workers);
                    uint32_t y1 = (uint32_t)(((uint64_t)bh * (t + 1u)) / workers);
                    hjobs[t] = (BinL1DtJob){ src, dgrid, dst, width, height, ox0, ox1, oy0, bw, bh, passes, y0, y1, use_avx2 };
                    uint32_t c0 = ((uint32_t)(((uint64_t)cblocks * t) / workers)) * 32u;
                    uint32_t c1 = (t + 1u == workers) ? bw : (((uint32_t)(((uint64_t)cblocks * (t + 1u)) / workers)) * 32u);
                    if (c0 > bw) c0 = bw;
                    if (c1 > bw) c1 = bw;
                    vjobs[t] = (BinL1DtJob){ src, dgrid, dst, width, height, ox0, ox1, oy0, bw, bh, passes, c0, c1, use_avx2 };
                }
                huiyu_cpu_pool_run(bin_l1_dt_h_pool_task, hjobs, workers);
                huiyu_cpu_pool_run(bin_l1_dt_v_pool_task, vjobs, workers);
            }
            free(dgrid);
            return 0;
        }
    }
    if (is_binary && passes > 253u && passes < 65000u) {
        uint16_t inf_d = (uint16_t)(passes + 1u);
        uint16_t *dist = (uint16_t *)malloc((size_t)bw * (size_t)bh * sizeof(uint16_t));
        if (dist != NULL) {
            for (uint32_t ly = 0u; ly < bh; ++ly) {
                const uint8_t *srow = src + (size_t)(oy0 + ly) * (size_t)width + ox0;
                uint16_t *drow = dist + (size_t)ly * (size_t)bw;
                const uint16_t *urow = (ly > 0u) ? (dist + (size_t)(ly - 1u) * (size_t)bw) : NULL;
                uint16_t left_d = inf_d;
                for (uint32_t lx = 0u; lx < bw; ++lx) {
                    if (srow[lx] != 0u) {
                        left_d = 0u;
                    } else {
                        uint16_t cand = (left_d < inf_d) ? (uint16_t)(left_d + 1u) : inf_d;
                        if (urow != NULL) {
                            uint16_t up = (uint16_t)(urow[lx] + 1u);
                            if (up < cand) cand = up;
                        }
                        left_d = cand;
                    }
                    drow[lx] = left_d;
                }
            }
            if (oy0 > 0u) memset(dst, 0, (size_t)oy0 * (size_t)width);
            if (oy1 + 1u < height) memset(dst + (size_t)(oy1 + 1u) * (size_t)width, 0, (size_t)(height - oy1 - 1u) * (size_t)width);
            for (uint32_t ly = bh; ly > 0u; --ly) {
                uint32_t ry = ly - 1u;
                uint16_t *drow = dist + (size_t)ry * (size_t)bw;
                const uint16_t *nrow = (ry + 1u < bh) ? (dist + (size_t)(ry + 1u) * (size_t)bw) : NULL;
                uint8_t *out_full = dst + (size_t)(oy0 + ry) * (size_t)width;
                if (ox0 > 0u) memset(out_full, 0, ox0);
                if (ox1 + 1u < width) memset(out_full + ox1 + 1u, 0, (size_t)(width - ox1 - 1u));
                uint8_t *orow = out_full + ox0;
                uint16_t right_d = inf_d;
                for (uint32_t lx = bw; lx > 0u; --lx) {
                    uint32_t rx = lx - 1u;
                    uint16_t d = drow[rx];
                    uint16_t rc = (right_d < inf_d) ? (uint16_t)(right_d + 1u) : inf_d;
                    if (rc < d) d = rc;
                    if (nrow != NULL) {
                        uint16_t dn = (uint16_t)(nrow[rx] + 1u);
                        if (dn < d) d = dn;
                    }
                    drow[rx] = d;
                    right_d = d;
                    orow[rx] = (d <= (uint16_t)passes) ? 255u : 0u;
                }
            }
            free(dist);
            return 0;
        }
    }

    // O(W*H) exact 45-degree rotated 2-pass van Herk / Gil-Werman max filter for arbitrary grayscale masks when passes >= 24.
    // Exact identity: |x'-x| + |y'-y| <= P  <=>  max(|u'-u|, |v'-v|) <= P where u=x+y, v=x-y+(bh-1).
    if (passes >= 24u && (uint64_t)(bw + bh) * (uint64_t)(bw + bh) <= (uint64_t)n * 4ULL) {
        uint32_t U = bw + bh - 1u;
        uint32_t V = U;
        size_t gbytes = (size_t)U * (size_t)V;
        uint8_t *grid_a = (uint8_t *)malloc(gbytes);
        uint8_t *grid_b = (uint8_t *)malloc(gbytes);
        if (grid_a != NULL && grid_b != NULL) {
            uint32_t workers = huiyu_cpu_pool_max_parallelism();
            if (workers > 16u) workers = 16u;
            if (U < 256u) workers = 1u;

            if (oy0 > 0u) memset(dst, 0, (size_t)oy0 * (size_t)width);
            if (oy1 + 1u < height) memset(dst + (size_t)(oy1 + 1u) * (size_t)width, 0, (size_t)(height - oy1 - 1u) * (size_t)width);

            uint32_t lx_min = min_x - ox0, lx_max = max_x - ox0;
            uint32_t ly_min = min_y - oy0, ly_max = max_y - oy0;
            if (workers <= 1u) {
                VanHerkRowJob rj = { src, grid_b, width, ox0, oy0, bh, lx_min, lx_max, ly_min, ly_max, U, V, passes, 0u, U, use_avx2 };
                van_herk_row_pool_task(0u, &rj);
                VanHerkColJob cj = { grid_b, grid_a, U, V, passes, 0u, V, use_avx2 };
                van_herk_col_pool_task(0u, &cj);
                VanHerkGatherJob gj = { grid_a, dst, width, V, ox0, ox1, oy0, bw, bh, 0u, bh };
                van_herk_gather_pool_task(0u, &gj);
            } else {
                VanHerkRowJob rjobs[16];
                VanHerkColJob cjobs[16];
                VanHerkGatherJob gjobs[16];
                for (uint32_t t = 0u; t < workers; ++t) {
                    rjobs[t].src = src; rjobs[t].out_grid = grid_b;
                    rjobs[t].width = width; rjobs[t].ox0 = ox0; rjobs[t].oy0 = oy0; rjobs[t].bh = bh;
                    rjobs[t].lx_min = lx_min; rjobs[t].lx_max = lx_max; rjobs[t].ly_min = ly_min; rjobs[t].ly_max = ly_max;
                    rjobs[t].U = U; rjobs[t].V = V; rjobs[t].P = passes;
                    rjobs[t].u_start = (uint32_t)(((uint64_t)U * t) / workers);
                    rjobs[t].u_end = (uint32_t)(((uint64_t)U * (t + 1u)) / workers);
                    rjobs[t].use_avx2 = use_avx2;
                    cjobs[t].in_grid = grid_b; cjobs[t].out_grid = grid_a;
                    cjobs[t].U = U; cjobs[t].V = V; cjobs[t].P = passes;
                    cjobs[t].col_start = (uint32_t)(((uint64_t)V * t) / workers);
                    cjobs[t].col_end = (uint32_t)(((uint64_t)V * (t + 1u)) / workers);
                    cjobs[t].use_avx2 = use_avx2;
                    gjobs[t].grid = grid_a; gjobs[t].dst = dst;
                    gjobs[t].width = width; gjobs[t].V = V;
                    gjobs[t].ox0 = ox0; gjobs[t].ox1 = ox1; gjobs[t].oy0 = oy0;
                    gjobs[t].bw = bw; gjobs[t].bh = bh;
                    gjobs[t].ly_start = (uint32_t)(((uint64_t)bh * t) / workers);
                    gjobs[t].ly_end = (uint32_t)(((uint64_t)bh * (t + 1u)) / workers);
                }
                huiyu_cpu_pool_run(van_herk_row_pool_task, rjobs, workers);
                huiyu_cpu_pool_run(van_herk_col_pool_task, cjobs, workers);
                huiyu_cpu_pool_run(van_herk_gather_pool_task, gjobs, workers);
            }
            free(grid_b);
            free(grid_a);
            return 0;
        }
        free(grid_a);
        free(grid_b);
    }

    // L2-tiled temporal wavefront dilation for small/medium grayscale passes (2..23):
    // single pool dispatch, 1 DRAM pass instead of `passes` DRAM round-trips & barriers.
    if (passes >= 2u && passes < 24u && dst != src && bh >= 64u) {
        if (oy0 > 0u) memset(dst, 0, (size_t)oy0 * (size_t)width);
        if (oy1 + 1u < height) memset(dst + (size_t)(oy1 + 1u) * (size_t)width, 0, (size_t)(height - oy1 - 1u) * (size_t)width);
        uint32_t workers = huiyu_cpu_pool_max_parallelism();
        if (workers > 16u) workers = 16u;
        if ((size_t)bw * (size_t)bh < 65536u || bh < workers * 32u) workers = 1u;
        if (workers <= 1u) {
            DilateTiledJob tj = { src, dst, width, height, ox0, ox1, oy0, oy1, passes, oy0, oy1 + 1u, use_avx2 };
            dilate_tiled_pool_task(0u, &tj);
        } else {
            DilateTiledJob tjobs[16];
            for (uint32_t t = 0u; t < workers; ++t) {
                uint32_t y0 = oy0 + (uint32_t)(((uint64_t)bh * t) / workers);
                uint32_t y1 = oy0 + (uint32_t)(((uint64_t)bh * (t + 1u)) / workers);
                tjobs[t] = (DilateTiledJob){ src, dst, width, height, ox0, ox1, oy0, oy1, passes, y0, y1, use_avx2 };
            }
            huiyu_cpu_pool_run(dilate_tiled_pool_task, tjobs, workers);
        }
        return 0;
    }

    // Fallback iterative AVX2 dilation (passes == 1, in-place src==dst, or tiny images)
    uint8_t *cur = (uint8_t *)malloc(n);
    uint8_t *nxt = (uint8_t *)malloc(n);
    if (cur == NULL || nxt == NULL) {
        free(cur);
        free(nxt);
        return -2;
    }
    memcpy(cur, src, n);
    memset(nxt, 0, n);
    uint32_t max_w = huiyu_cpu_pool_max_parallelism();
    if (max_w > 16u) max_w = 16u;
    for (uint32_t p = 0u; p < passes; ++p) {
        if (min_x > 0u) min_x -= 1u;
        if (min_y > 0u) min_y -= 1u;
        if (max_x + 1u < width) max_x += 1u;
        if (max_y + 1u < height) max_y += 1u;
        uint32_t span_h = max_y - min_y + 1u;
        uint32_t span_w = max_x - min_x + 1u;
        uint32_t workers = ((uint64_t)span_h * (uint64_t)span_w >= 262144ULL && span_h >= 128u) ? max_w : 1u;
        if (workers <= 1u) {
            DilateBandJob j = { cur, nxt, width, height, min_x, max_x, min_y, max_y, use_avx2 };
            dilate_band_exec(&j);
        } else {
            DilateBandJob jobs[16];
            for (uint32_t t = 0u; t < workers; ++t) {
                uint32_t y0 = min_y + (uint32_t)(((uint64_t)span_h * t) / workers);
                uint32_t y1 = min_y + (uint32_t)(((uint64_t)span_h * (t + 1u)) / workers) - 1u;
                jobs[t] = (DilateBandJob){ cur, nxt, width, height, min_x, max_x, y0, y1, use_avx2 };
            }
            huiyu_cpu_pool_run(dilate_band_pool_task, jobs, workers);
        }
        uint8_t *tmp = cur;
        cur = nxt;
        nxt = tmp;
    }
    memcpy(dst, cur, n);
    free(cur);
    free(nxt);
    return 0;
}

int32_t huiyu_sd_prepare_manual_mask_gray8(
    const uint8_t *mask_rgb,
    uint32_t mask_w,
    uint32_t mask_h,
    uint32_t target_w,
    uint32_t target_h,
    uint32_t grow,
    uint8_t *dst_mask
) {
    if (mask_rgb == NULL || dst_mask == NULL || mask_w == 0u || mask_h == 0u || target_w == 0u || target_h == 0u) {
        return -1;
    }
    size_t src_n = (size_t)mask_w * (size_t)mask_h;
    uint8_t *red = (uint8_t *)malloc(src_n);
    if (red == NULL) return -2;
    for (size_t i = 0; i < src_n; ++i) {
        red[i] = mask_rgb[i * 3u];
    }
    size_t dst_n = (size_t)target_w * (size_t)target_h;
    uint8_t *fitted_canvas = (uint8_t *)malloc(dst_n);
    if (fitted_canvas == NULL) {
        free(red);
        return -2;
    }
    if (mask_w == target_w && mask_h == target_h) {
        memcpy(fitted_canvas, red, dst_n);
    } else {
        uint32_t fw = 0u, fh = 0u;
        compute_fit_dims(mask_w, mask_h, target_w, target_h, &fw, &fh);
        if (fw == target_w && fh == target_h) {
            int32_t rc = huiyu_sd_resize_lanczos3_gray8(red, mask_w, mask_h, fitted_canvas, target_w, target_h);
            if (rc != 0) {
                free(red);
                free(fitted_canvas);
                return rc;
            }
        } else {
            uint8_t *small = (uint8_t *)malloc((size_t)fw * (size_t)fh);
            if (small == NULL) {
                free(red);
                free(fitted_canvas);
                return -2;
            }
            int32_t rc = huiyu_sd_resize_lanczos3_gray8(red, mask_w, mask_h, small, fw, fh);
            if (rc != 0) {
                free(small);
                free(red);
                free(fitted_canvas);
                return rc;
            }
            memset(fitted_canvas, 0, dst_n);
            uint32_t left = (target_w - fw) / 2u;
            uint32_t top = (target_h - fh) / 2u;
            for (uint32_t y = 0u; y < fh; ++y) {
                memcpy(
                    fitted_canvas + (size_t)(top + y) * (size_t)target_w + (size_t)left,
                    small + (size_t)y * (size_t)fw,
                    (size_t)fw
                );
            }
            free(small);
        }
    }
    free(red);
    int32_t rc = huiyu_sd_dilate_mask_gray8(fitted_canvas, dst_mask, target_w, target_h, grow);
    free(fitted_canvas);
    return rc;
}

typedef struct {
    const uint8_t *gen;
    const uint8_t *ref;
    const uint8_t *mask;
    uint8_t *dst;
    uint32_t width, y_start, y_end;
    int use_avx2;
} CompositeBandJob;

#if defined(_M_X64) || defined(__x86_64__)
HUIYU_TARGET_AVX2
static void composite_inpaint_avx2(const CompositeBandJob *j) {
    size_t row_bytes = (size_t)j->width * 3u;
    const __m256i v_zero = _mm256_setzero_si256();
    const __m256i v_ff = _mm256_set1_epi8((char)-1);
    const __m256i v_255_16 = _mm256_set1_epi16(255);
    const __m256i v_127_16 = _mm256_set1_epi16(127);
    const __m256i v_1_16 = _mm256_set1_epi16(1);
    // Replicate 5 mask bytes (each x3 = 15 bytes, plus 1 dummy byte = 16 bytes -> 16 uint16 lanes in AVX2!)
    const __m128i rep5 = _mm_setr_epi8(0, 0, 0, 1, 1, 1, 2, 2, 2, 3, 3, 3, 4, 4, 4, 5);

    for (uint32_t y = j->y_start; y < j->y_end; ++y) {
        const uint8_t *mrow = j->mask + (size_t)y * (size_t)j->width;
        const uint8_t *grow_p = j->gen + (size_t)y * row_bytes;
        const uint8_t *rrow = j->ref + (size_t)y * row_bytes;
        uint8_t *drow = j->dst + (size_t)y * row_bytes;
        uint32_t x = 0u;
        int all_zero = 1, all_full = 1;
        for (; x + 32u <= j->width; x += 32u) {
            __m256i vm = _mm256_loadu_si256((const __m256i *)(mrow + x));
            if (all_zero && (uint32_t)_mm256_movemask_epi8(_mm256_cmpeq_epi8(vm, v_zero)) != 0xFFFFFFFFu) all_zero = 0;
            if (all_full && (uint32_t)_mm256_movemask_epi8(_mm256_cmpeq_epi8(vm, v_ff)) != 0xFFFFFFFFu) all_full = 0;
            if (!all_zero && !all_full) break;
        }
        if (all_zero || all_full) {
            for (; x < j->width; ++x) {
                uint8_t a = mrow[x];
                if (a != 0u) all_zero = 0;
                if (a != 255u) all_full = 0;
                if (!all_zero && !all_full) break;
            }
        }
        if (all_zero) {
            if (drow != rrow) memcpy(drow, rrow, row_bytes);
            continue;
        }
        if (all_full) {
            if (drow != grow_p) memcpy(drow, grow_p, row_bytes);
            continue;
        }
        uint32_t px = 0u;
        // Process 5 RGB pixels (15 bytes) per AVX2 branchless exact /255 step (safe whenever px+6 <= width).
        for (; px + 6u <= j->width; px += 5u) {
            __m128i m8 = _mm_loadl_epi64((const __m128i *)(mrow + px));
            uint64_t m64 = (uint64_t)_mm_cvtsi128_si64(m8) & 0xFFFFFFFFFFULL;
            size_t off = (size_t)px * 3u;
            if (m64 == 0ULL) {
                memcpy(drow + off, rrow + off, 15u);
                continue;
            }
            if (m64 == 0xFFFFFFFFFFULL) {
                memcpy(drow + off, grow_p + off, 15u);
                continue;
            }
            __m256i a16 = _mm256_cvtepu8_epi16(_mm_shuffle_epi8(m8, rep5));
            __m256i inv16 = _mm256_sub_epi16(v_255_16, a16);
            __m256i g16 = _mm256_cvtepu8_epi16(_mm_loadu_si128((const __m128i *)(grow_p + off)));
            __m256i r16 = _mm256_cvtepu8_epi16(_mm_loadu_si128((const __m128i *)(rrow + off)));
            __m256i t = _mm256_add_epi16(_mm256_add_epi16(_mm256_mullo_epi16(g16, a16), _mm256_mullo_epi16(r16, inv16)), v_127_16);
            __m256i res16 = _mm256_srli_epi16(_mm256_add_epi16(_mm256_add_epi16(t, v_1_16), _mm256_srli_epi16(t, 8)), 8);
            __m128i lo = _mm256_castsi256_si128(res16);
            __m128i hi = _mm256_extracti128_si256(res16, 1);
            __m128i packed = _mm_packus_epi16(lo, hi);
            uint8_t tmp16[16];
            _mm_storeu_si128((__m128i *)tmp16, packed);
            memcpy(drow + off, tmp16, 15u);
        }
        for (; px < j->width; ++px) {
            uint32_t a = (uint32_t)mrow[px];
            size_t off = (size_t)px * 3u;
            if (a == 0u) {
                drow[off + 0u] = rrow[off + 0u];
                drow[off + 1u] = rrow[off + 1u];
                drow[off + 2u] = rrow[off + 2u];
            } else if (a == 255u) {
                drow[off + 0u] = grow_p[off + 0u];
                drow[off + 1u] = grow_p[off + 1u];
                drow[off + 2u] = grow_p[off + 2u];
            } else {
                uint32_t inv = 255u - a;
                uint32_t t0 = (uint32_t)grow_p[off + 0u] * a + (uint32_t)rrow[off + 0u] * inv + 127u;
                uint32_t t1 = (uint32_t)grow_p[off + 1u] * a + (uint32_t)rrow[off + 1u] * inv + 127u;
                uint32_t t2 = (uint32_t)grow_p[off + 2u] * a + (uint32_t)rrow[off + 2u] * inv + 127u;
                drow[off + 0u] = (uint8_t)((t0 + 1u + (t0 >> 8u)) >> 8u);
                drow[off + 1u] = (uint8_t)((t1 + 1u + (t1 >> 8u)) >> 8u);
                drow[off + 2u] = (uint8_t)((t2 + 1u + (t2 >> 8u)) >> 8u);
            }
        }
    }
}
#endif

static void composite_inpaint_exec(const CompositeBandJob *j) {
#if defined(_M_X64) || defined(__x86_64__)
    if (j->use_avx2) {
        composite_inpaint_avx2(j);
        return;
    }
#endif
    size_t row_bytes = (size_t)j->width * 3u;
    for (uint32_t y = j->y_start; y < j->y_end; ++y) {
        const uint8_t *mrow = j->mask + (size_t)y * (size_t)j->width;
        const uint8_t *grow_p = j->gen + (size_t)y * row_bytes;
        const uint8_t *rrow = j->ref + (size_t)y * row_bytes;
        uint8_t *drow = j->dst + (size_t)y * row_bytes;
        int all_zero = 1;
        int all_full = 1;
        for (uint32_t x = 0u; x < j->width; ++x) {
            uint8_t a = mrow[x];
            if (a != 0u) all_zero = 0;
            if (a != 255u) all_full = 0;
            if (!all_zero && !all_full) break;
        }
        if (all_zero) {
            if (drow != rrow) memcpy(drow, rrow, row_bytes);
            continue;
        }
        if (all_full) {
            if (drow != grow_p) memcpy(drow, grow_p, row_bytes);
            continue;
        }
        for (uint32_t x = 0u; x < j->width; ++x) {
            uint32_t a = (uint32_t)mrow[x];
            size_t off = (size_t)x * 3u;
            if (a == 0u) {
                drow[off + 0u] = rrow[off + 0u];
                drow[off + 1u] = rrow[off + 1u];
                drow[off + 2u] = rrow[off + 2u];
            } else if (a == 255u) {
                drow[off + 0u] = grow_p[off + 0u];
                drow[off + 1u] = grow_p[off + 1u];
                drow[off + 2u] = grow_p[off + 2u];
            } else {
                uint32_t inv = 255u - a;
                uint32_t t0 = (uint32_t)grow_p[off + 0u] * a + (uint32_t)rrow[off + 0u] * inv + 127u;
                uint32_t t1 = (uint32_t)grow_p[off + 1u] * a + (uint32_t)rrow[off + 1u] * inv + 127u;
                uint32_t t2 = (uint32_t)grow_p[off + 2u] * a + (uint32_t)rrow[off + 2u] * inv + 127u;
                drow[off + 0u] = (uint8_t)((t0 + 1u + (t0 >> 8u)) >> 8u);
                drow[off + 1u] = (uint8_t)((t1 + 1u + (t1 >> 8u)) >> 8u);
                drow[off + 2u] = (uint8_t)((t2 + 1u + (t2 >> 8u)) >> 8u);
            }
        }
    }
}

static void composite_inpaint_pool_task(uint32_t worker_idx, void *ctx) {
    CompositeBandJob *jobs = (CompositeBandJob *)ctx;
    composite_inpaint_exec(&jobs[worker_idx]);
}

int32_t huiyu_sd_composite_inpaint_rgb8(
    const uint8_t *generated_rgb,
    const uint8_t *reference_rgb,
    const uint8_t *mask_gray,
    uint32_t width,
    uint32_t height,
    uint8_t *dst_rgb
) {
    if (generated_rgb == NULL || reference_rgb == NULL || mask_gray == NULL || dst_rgb == NULL || width == 0u || height == 0u) {
        return -1;
    }
    int use_avx2 = huiyu_cpu_has_avx2_bmi2_fma() ? 2 : huiyu_cpu_has_avx2();
    uint32_t workers = (height >= 256u && (uint64_t)width * (uint64_t)height >= 262144ULL) ? huiyu_cpu_pool_max_parallelism() : 1u;
    if (workers > 16u) workers = 16u;
    if (workers <= 1u) {
        CompositeBandJob j = { generated_rgb, reference_rgb, mask_gray, dst_rgb, width, 0u, height, use_avx2 };
        composite_inpaint_exec(&j);
        return 0;
    }
    CompositeBandJob jobs[16];
    for (uint32_t t = 0u; t < workers; ++t) {
        uint32_t y0 = (uint32_t)(((uint64_t)height * t) / workers);
        uint32_t y1 = (uint32_t)(((uint64_t)height * (t + 1u)) / workers);
        jobs[t] = (CompositeBandJob){ generated_rgb, reference_rgb, mask_gray, dst_rgb, width, y0, y1, use_avx2 };
    }
    huiyu_cpu_pool_run(composite_inpaint_pool_task, jobs, workers);
    return 0;
}

// --- Parallel SIMD Lossless RGB8 PNG Encoder (1:1 port of Rust huiyu-core/src/image_png.rs) ---
// Uses persistent HuiyuCpuPool + Up row filtering + AVX2 Adler-32 + canonical DeltaDeflateTable
// raw deflate strips joined into a single standard RFC 1950 zlib stream + slice-by-8 IEEE CRC-32.

#define HUIYU_ADLER_BASE 65521u
#define HUIYU_PARALLEL_PNG_MIN_BYTES (128u * 1024u)
#define HUIYU_PARALLEL_PNG_MIN_ROWS 16u

static void adler32_update_scalar(uint32_t *ps1, uint32_t *ps2, const uint8_t *data, size_t len) {
    uint32_t s1 = *ps1;
    uint32_t s2 = *ps2;
    size_t pos = 0u;
    while (pos < len) {
        size_t chunk = len - pos;
        if (chunk > 5552u) chunk = 5552u;
        for (size_t i = 0u; i < chunk; ++i) {
            s1 += (uint32_t)data[pos + i];
            s2 += s1;
        }
        s1 %= HUIYU_ADLER_BASE;
        s2 %= HUIYU_ADLER_BASE;
        pos += chunk;
    }
    *ps1 = s1;
    *ps2 = s2;
}

#if defined(_M_X64) || defined(__x86_64__)
HUIYU_TARGET_AVX2
static void adler32_update_avx2(uint32_t *ps1, uint32_t *ps2, const uint8_t *data, size_t len) {
    uint32_t s1 = *ps1;
    uint32_t s2 = *ps2;
    const __m256i zero = _mm256_setzero_si256();
    const __m256i ones = _mm256_set1_epi16(1);
    const __m256i weights = _mm256_setr_epi8(
        32, 31, 30, 29, 28, 27, 26, 25, 24, 23, 22, 21, 20, 19, 18, 17,
        16, 15, 14, 13, 12, 11, 10,  9,  8,  7,  6,  5,  4,  3,  2,  1
    );
    size_t pos = 0u;
    while (pos < len) {
        size_t block = len - pos;
        if (block > 5536u) block = 5536u;
        size_t n = block / 32u;
        const uint8_t *p = data + pos;
        if (n > 0u) {
            __m256i vs1 = _mm256_setzero_si256();
            __m256i vs2 = _mm256_setzero_si256();
            __m256i vs1_prev = _mm256_setzero_si256();
            for (size_t i = 0u; i < n; ++i) {
                __m256i bytes = _mm256_loadu_si256((const __m256i *)(p + i * 32u));
                vs1_prev = _mm256_add_epi32(vs1_prev, vs1);
                __m256i sad = _mm256_sad_epu8(bytes, zero);
                vs1 = _mm256_add_epi32(vs1, sad);
                __m256i mad16 = _mm256_maddubs_epi16(bytes, weights);
                __m256i mad32 = _mm256_madd_epi16(mad16, ones);
                vs2 = _mm256_add_epi32(vs2, mad32);
            }
            s2 += s1 * (uint32_t)(n * 32u);
            __m256i total_s2_vec = _mm256_add_epi32(vs2, _mm256_slli_epi32(vs1_prev, 5));
            uint32_t tmp1[8];
            uint32_t tmp2[8];
            _mm256_storeu_si256((__m256i *)tmp1, vs1);
            _mm256_storeu_si256((__m256i *)tmp2, total_s2_vec);
            s1 += tmp1[0] + tmp1[2] + tmp1[4] + tmp1[6];
            s2 += tmp2[0] + tmp2[1] + tmp2[2] + tmp2[3] + tmp2[4] + tmp2[5] + tmp2[6] + tmp2[7];
        }
        for (size_t i = n * 32u; i < block; ++i) {
            s1 += (uint32_t)p[i];
            s2 += s1;
        }
        s1 %= HUIYU_ADLER_BASE;
        s2 %= HUIYU_ADLER_BASE;
        pos += block;
    }
    *ps1 = s1;
    *ps2 = s2;
}
#endif

static void adler32_update_fast(uint32_t *ps1, uint32_t *ps2, const uint8_t *data, size_t len, int use_avx2) {
#if defined(_M_X64) || defined(__x86_64__)
    if (use_avx2) {
        adler32_update_avx2(ps1, ps2, data, len);
        return;
    }
#else
    (void)use_avx2;
#endif
    adler32_update_scalar(ps1, ps2, data, len);
}

static uint32_t adler32_combine(uint32_t adler1, uint32_t adler2, size_t len2) {
    uint32_t rem = (uint32_t)(len2 % (size_t)HUIYU_ADLER_BASE);
    uint32_t sum1 = adler1 & 0xffffu;
    uint32_t sum2 = (uint32_t)(((uint64_t)rem * (uint64_t)sum1) % (uint64_t)HUIYU_ADLER_BASE);
    sum1 += (adler2 & 0xffffu) + HUIYU_ADLER_BASE - 1u;
    sum2 += ((adler1 >> 16u) & 0xffffu) + ((adler2 >> 16u) & 0xffffu) + HUIYU_ADLER_BASE - rem;
    if (sum1 >= HUIYU_ADLER_BASE) sum1 -= HUIYU_ADLER_BASE;
    if (sum1 >= HUIYU_ADLER_BASE) sum1 -= HUIYU_ADLER_BASE;
    if (sum2 >= (HUIYU_ADLER_BASE << 1u)) sum2 -= (HUIYU_ADLER_BASE << 1u);
    if (sum2 >= HUIYU_ADLER_BASE) sum2 -= HUIYU_ADLER_BASE;
    return sum1 | (sum2 << 16u);
}

// Slice-by-8 IEEE 802.3 CRC-32
static INIT_ONCE g_png_tables_once = INIT_ONCE_STATIC_INIT;
static uint32_t g_crc32_tab[8][256];

typedef struct {
    uint8_t *data;
    size_t len;
    size_t cap;
    uint64_t buf;
    uint32_t nbits;
    int oom;
} PngBitWriter;

static void pbw_init(PngBitWriter *bw, size_t cap) {
    bw->data = (uint8_t *)malloc(cap);
    bw->len = 0u;
    bw->cap = (bw->data != NULL) ? cap : 0u;
    bw->buf = 0ULL;
    bw->nbits = 0u;
    bw->oom = (bw->data == NULL) ? 1 : 0;
}

static inline int pbw_reserve(PngBitWriter *bw, size_t extra) {
    if (bw->oom) return 0;
    if (bw->len + extra <= bw->cap) return 1;
    size_t next_cap = (bw->cap > 0u) ? (bw->cap * 2u) : 256u;
    while (next_cap < bw->len + extra) next_cap *= 2u;
    uint8_t *p = (uint8_t *)realloc(bw->data, next_cap);
    if (p == NULL) {
        bw->oom = 1;
        return 0;
    }
    bw->data = p;
    bw->cap = next_cap;
    return 1;
}

static inline void pbw_write_bits(PngBitWriter *bw, uint64_t bits, uint32_t n) {
    bw->buf |= (bits << bw->nbits);
    bw->nbits += n;
    if (bw->nbits >= 64u) {
        if (pbw_reserve(bw, 8u)) {
            uint64_t v = bw->buf;
            memcpy(bw->data + bw->len, &v, 8u);
            bw->len += 8u;
        }
        bw->nbits -= 64u;
        uint32_t shift = n - bw->nbits;
        bw->buf = (shift < 64u) ? (bits >> shift) : 0ULL;
    }
}

static inline void pbw_flush_to_byte(PngBitWriter *bw) {
    if (bw->nbits > 0u) {
        size_t bytes = (size_t)((bw->nbits + 7u) / 8u);
        if (pbw_reserve(bw, bytes)) {
            uint64_t v = bw->buf;
            memcpy(bw->data + bw->len, &v, bytes);
            bw->len += bytes;
        }
        bw->buf = 0ULL;
        bw->nbits = 0u;
    }
}

typedef struct {
    uint16_t codes[286];
    uint8_t lens[286];
    uint32_t packed_lit[256]; // (code << 8) | len for single-load inner loop
    uint8_t header_mid[256];
    size_t header_mid_len;
    uint64_t header_mid_buf;
    uint32_t header_mid_nbits;
    uint8_t header_last[256];
    size_t header_last_len;
    uint64_t header_last_buf;
    uint32_t header_last_nbits;
} HuiyuDeltaDeflateTable;

static HuiyuDeltaDeflateTable g_delta_deflate;

static uint16_t reverse_bits16(uint16_t v) {
    uint16_t r = 0u;
    for (int i = 0; i < 16; ++i) {
        r = (uint16_t)((r << 1u) | (v & 1u));
        v >>= 1u;
    }
    return r;
}

static uint64_t reverse_bits4(uint8_t v) {
    uint8_t r = 0u;
    for (int i = 0; i < 4; ++i) {
        r = (uint8_t)((r << 1u) | (v & 1u));
        v >>= 1u;
    }
    return (uint64_t)r;
}

static BOOL CALLBACK huiyu_png_tables_init_cb(PINIT_ONCE once, PVOID param, PVOID *ctx) {
    (void)once;
    (void)param;
    (void)ctx;
    // 1. Slice-by-8 IEEE CRC-32 tables
    for (uint32_t i = 0u; i < 256u; ++i) {
        uint32_t c = i;
        for (int b = 0; b < 8; ++b) {
            c = (c & 1u) ? (0xEDB88320u ^ (c >> 1u)) : (c >> 1u);
        }
        g_crc32_tab[0][i] = c;
    }
    for (int t = 1; t < 8; ++t) {
        for (uint32_t i = 0u; i < 256u; ++i) {
            uint32_t c = g_crc32_tab[t - 1][i];
            g_crc32_tab[t][i] = g_crc32_tab[0][c & 0xFFu] ^ (c >> 8u);
        }
    }

    // 2. Canonical Huffman DeltaDeflateTable tuned for Up-filtered image residuals
    uint8_t *lens = g_delta_deflate.lens;
    memset(lens, 0, 286u);
    lens[0] = 2u;
    for (uint32_t d = 1u; d <= 127u; ++d) {
        uint8_t l;
        if (d == 1u) l = 4u;
        else if (d <= 3u) l = 5u;
        else if (d <= 7u) l = 6u;
        else if (d <= 15u) l = 7u;
        else if (d <= 31u) l = 9u;
        else if (d <= 63u) l = 10u;
        else l = 11u;
        lens[d] = l;
        lens[(uint8_t)(0u - d)] = l;
    }
    lens[128] = 10u;
    lens[256] = 10u;
    for (uint32_t s = 257u; s <= 264u; ++s) lens[s] = 8u;
    for (uint32_t s = 265u; s <= 272u; ++s) lens[s] = 10u;
    for (uint32_t s = 273u; s <= 284u; ++s) lens[s] = 11u;
    lens[285] = 6u;

    uint32_t bl_count[16];
    memset(bl_count, 0, sizeof(bl_count));
    for (uint32_t s = 0u; s < 286u; ++s) {
        bl_count[lens[s]] += 1u;
    }
    uint16_t next_code[16];
    memset(next_code, 0, sizeof(next_code));
    uint16_t code = 0u;
    for (uint32_t bits = 1u; bits <= 15u; ++bits) {
        code = (uint16_t)((code + (uint16_t)bl_count[bits - 1u]) << 1u);
        next_code[bits] = code;
    }
    for (uint32_t s = 0u; s < 286u; ++s) {
        uint8_t l = lens[s];
        uint16_t c = next_code[l]++;
        uint16_t rev = (uint16_t)(reverse_bits16(c) >> (16u - l));
        g_delta_deflate.codes[s] = rev;
        if (s < 256u) {
            g_delta_deflate.packed_lit[s] = ((uint32_t)rev << 8u) | (uint32_t)l;
        }
    }

    static const uint32_t CL_ORDER[19] = {
        16u, 17u, 18u, 0u, 8u, 7u, 9u, 6u, 10u, 5u, 11u, 4u, 12u, 3u, 13u, 2u, 14u, 1u, 15u
    };
    for (int last = 0; last < 2; ++last) {
        PngBitWriter bw;
        pbw_init(&bw, 256u);
        pbw_write_bits(&bw, (uint64_t)last, 1u);
        pbw_write_bits(&bw, 2ULL, 2u);
        pbw_write_bits(&bw, (uint64_t)(286u - 257u), 5u);
        pbw_write_bits(&bw, 0ULL, 5u);
        pbw_write_bits(&bw, (uint64_t)(19u - 4u), 4u);
        for (int i = 0; i < 19; ++i) {
            pbw_write_bits(&bw, CL_ORDER[i] < 16u ? 4ULL : 0ULL, 3u);
        }
        for (uint32_t s = 0u; s < 286u; ++s) {
            pbw_write_bits(&bw, reverse_bits4(lens[s]), 4u);
        }
        pbw_write_bits(&bw, reverse_bits4(1u), 4u);
        if (last == 0) {
            memcpy(g_delta_deflate.header_mid, bw.data, bw.len);
            g_delta_deflate.header_mid_len = bw.len;
            g_delta_deflate.header_mid_buf = bw.buf;
            g_delta_deflate.header_mid_nbits = bw.nbits;
        } else {
            memcpy(g_delta_deflate.header_last, bw.data, bw.len);
            g_delta_deflate.header_last_len = bw.len;
            g_delta_deflate.header_last_buf = bw.buf;
            g_delta_deflate.header_last_nbits = bw.nbits;
        }
        free(bw.data);
    }
    return TRUE;
}

static uint32_t crc32_update_fast(uint32_t crc, const uint8_t *buf, size_t len) {
    uint32_t c = ~crc;
    while (len >= 8u) {
        uint32_t lo, hi;
        memcpy(&lo, buf, 4u);
        memcpy(&hi, buf + 4u, 4u);
        lo ^= c;
        c = g_crc32_tab[7][lo & 0xFFu]
          ^ g_crc32_tab[6][(lo >> 8u) & 0xFFu]
          ^ g_crc32_tab[5][(lo >> 16u) & 0xFFu]
          ^ g_crc32_tab[4][(lo >> 24u) & 0xFFu]
          ^ g_crc32_tab[3][hi & 0xFFu]
          ^ g_crc32_tab[2][(hi >> 8u) & 0xFFu]
          ^ g_crc32_tab[1][(hi >> 16u) & 0xFFu]
          ^ g_crc32_tab[0][(hi >> 24u) & 0xFFu];
        buf += 8u;
        len -= 8u;
    }
    while (len > 0u) {
        c = g_crc32_tab[0][(c ^ *buf++) & 0xFFu] ^ (c >> 8u);
        len -= 1u;
    }
    return ~c;
}

#if defined(_M_X64) || defined(__x86_64__)
HUIYU_TARGET_PCLMUL
static uint32_t crc32_update_pclmul(uint32_t crc, const uint8_t *buf, size_t len) {
    if (len < 64u) {
        return crc32_update_fast(crc, buf, len);
    }
    const __m128i k1k2 = _mm_set_epi64x((long long)0x1c6e41596ULL, (long long)0x154442bd4ULL);
    const __m128i k3k4 = _mm_set_epi64x((long long)0x0ccaa009eULL, (long long)0x1751997d0ULL);
    const __m128i k5k0 = _mm_set_epi64x(0LL, (long long)0x163cd6124ULL);
    const __m128i barrett = _mm_set_epi64x((long long)0x1db710641ULL, (long long)0x1f7011641ULL);
    const __m128i mask32 = _mm_set_epi32(0, 0, 0, (int)0xFFFFFFFFu);

    __m128i x0 = _mm_xor_si128(_mm_loadu_si128((const __m128i *)(buf + 0u)), _mm_cvtsi32_si128((int)(~crc)));
    __m128i x1 = _mm_loadu_si128((const __m128i *)(buf + 16u));
    __m128i x2 = _mm_loadu_si128((const __m128i *)(buf + 32u));
    __m128i x3 = _mm_loadu_si128((const __m128i *)(buf + 48u));
    buf += 64u;
    len -= 64u;

    while (len >= 64u) {
        __m128i t0 = _mm_clmulepi64_si128(x0, k1k2, 0x00);
        __m128i t1 = _mm_clmulepi64_si128(x1, k1k2, 0x00);
        __m128i t2 = _mm_clmulepi64_si128(x2, k1k2, 0x00);
        __m128i t3 = _mm_clmulepi64_si128(x3, k1k2, 0x00);
        x0 = _mm_xor_si128(_mm_xor_si128(_mm_clmulepi64_si128(x0, k1k2, 0x11), t0), _mm_loadu_si128((const __m128i *)(buf + 0u)));
        x1 = _mm_xor_si128(_mm_xor_si128(_mm_clmulepi64_si128(x1, k1k2, 0x11), t1), _mm_loadu_si128((const __m128i *)(buf + 16u)));
        x2 = _mm_xor_si128(_mm_xor_si128(_mm_clmulepi64_si128(x2, k1k2, 0x11), t2), _mm_loadu_si128((const __m128i *)(buf + 32u)));
        x3 = _mm_xor_si128(_mm_xor_si128(_mm_clmulepi64_si128(x3, k1k2, 0x11), t3), _mm_loadu_si128((const __m128i *)(buf + 48u)));
        buf += 64u;
        len -= 64u;
    }

    // Fold 512 bits -> 128 bits
    x1 = _mm_xor_si128(x1, _mm_xor_si128(_mm_clmulepi64_si128(x0, k3k4, 0x00), _mm_clmulepi64_si128(x0, k3k4, 0x11)));
    x2 = _mm_xor_si128(x2, _mm_xor_si128(_mm_clmulepi64_si128(x1, k3k4, 0x00), _mm_clmulepi64_si128(x1, k3k4, 0x11)));
    x3 = _mm_xor_si128(x3, _mm_xor_si128(_mm_clmulepi64_si128(x2, k3k4, 0x00), _mm_clmulepi64_si128(x2, k3k4, 0x11)));

    while (len >= 16u) {
        x3 = _mm_xor_si128(
            _mm_xor_si128(_mm_clmulepi64_si128(x3, k3k4, 0x00), _mm_clmulepi64_si128(x3, k3k4, 0x11)),
            _mm_loadu_si128((const __m128i *)buf)
        );
        buf += 16u;
        len -= 16u;
    }

    // Fold 128 bits -> 64 bits -> 32 bits (Barrett reduction)
    __m128i r = _mm_xor_si128(_mm_clmulepi64_si128(x3, k3k4, 0x10), _mm_srli_si128(x3, 8));
    r = _mm_xor_si128(_mm_clmulepi64_si128(_mm_and_si128(r, mask32), k5k0, 0x00), _mm_srli_si128(r, 4));
    __m128i q = _mm_clmulepi64_si128(_mm_and_si128(r, mask32), barrett, 0x00);
    q = _mm_clmulepi64_si128(_mm_and_si128(q, mask32), barrett, 0x10);
    uint32_t res = ~(uint32_t)_mm_extract_epi32(_mm_xor_si128(r, q), 1);
    return (len > 0u) ? crc32_update_fast(res, buf, len) : res;
}
#endif

static uint32_t crc32_update_hw(uint32_t crc, const uint8_t *buf, size_t len, int use_pclmul) {
#if defined(_M_X64) || defined(__x86_64__)
    if (use_pclmul && len >= 64u) {
        return crc32_update_pclmul(crc, buf, len);
    }
#else
    (void)use_pclmul;
#endif
    return crc32_update_fast(crc, buf, len);
}

static uint32_t crc32_gf2_matrix_times(const uint32_t *mat, uint32_t vec) {
    uint32_t sum = 0u;
    while (vec != 0u) {
        if (vec & 1u) sum ^= *mat;
        vec >>= 1u;
        mat++;
    }
    return sum;
}

static void crc32_gf2_matrix_square(uint32_t *square, const uint32_t *mat) {
    for (int n = 0; n < 32; ++n) {
        square[n] = crc32_gf2_matrix_times(mat, mat[n]);
    }
}

static uint32_t crc32_combine(uint32_t crc1, uint32_t crc2, size_t len2) {
    if (len2 == 0u) return crc1;
    uint32_t odd[32], even[32];
    odd[0] = 0xEDB88320u;
    uint32_t row = 1u;
    for (int n = 1; n < 32; ++n) {
        odd[n] = row;
        row <<= 1u;
    }
    crc32_gf2_matrix_square(even, odd);
    crc32_gf2_matrix_square(odd, even);
    do {
        crc32_gf2_matrix_square(even, odd);
        if (len2 & 1u) crc1 = crc32_gf2_matrix_times(even, crc1);
        len2 >>= 1u;
        if (len2 == 0u) break;
        crc32_gf2_matrix_square(odd, even);
        if (len2 & 1u) crc1 = crc32_gf2_matrix_times(odd, crc1);
        len2 >>= 1u;
    } while (len2 != 0u);
    return crc1 ^ crc2;
}

static inline void deflate_len_code_c(uint32_t len, uint32_t *out_sym, uint32_t *out_en, uint64_t *out_ev) {
    if (len <= 10u) { *out_sym = 254u + len; *out_en = 0u; *out_ev = 0ULL; }
    else if (len <= 18u) { uint32_t o = len - 11u; *out_sym = 265u + (o >> 1u); *out_en = 1u; *out_ev = (uint64_t)(o & 1u); }
    else if (len <= 34u) { uint32_t o = len - 19u; *out_sym = 269u + (o >> 2u); *out_en = 2u; *out_ev = (uint64_t)(o & 3u); }
    else if (len <= 66u) { uint32_t o = len - 35u; *out_sym = 273u + (o >> 3u); *out_en = 3u; *out_ev = (uint64_t)(o & 7u); }
    else if (len <= 130u) { uint32_t o = len - 67u; *out_sym = 277u + (o >> 4u); *out_en = 4u; *out_ev = (uint64_t)(o & 15u); }
    else if (len <= 257u) { uint32_t o = len - 131u; *out_sym = 281u + (o >> 5u); *out_en = 5u; *out_ev = (uint64_t)(o & 31u); }
    else { *out_sym = 285u; *out_en = 0u; *out_ev = 0ULL; }
}

static inline uint32_t ctz64_u(uint64_t x) {
#if defined(_MSC_VER) && !defined(__clang__)
    unsigned long idx = 0;
    _BitScanForward64(&idx, x);
    return (uint32_t)idx;
#else
    return (uint32_t)__builtin_ctzll(x);
#endif
}

static inline uint32_t clz64_u(uint64_t x) {
#if defined(_MSC_VER) && !defined(__clang__)
    unsigned long idx = 0;
    _BitScanReverse64(&idx, x);
    return 63u - (uint32_t)idx;
#else
    return (uint32_t)__builtin_clzll(x);
#endif
}

static inline void emit_zero_run_c(PngBitWriter *bw, const uint16_t *codes, const uint8_t *lens, uint32_t run) {
    pbw_write_bits(bw, (uint64_t)codes[0], (uint32_t)lens[0]);
    run -= 1u;
    while (run >= 258u) {
        pbw_write_bits(bw, (uint64_t)codes[285], (uint32_t)lens[285] + 1u);
        run -= 258u;
    }
    if (run >= 4u) {
        uint32_t sym, en;
        uint64_t ev;
        deflate_len_code_c(run, &sym, &en, &ev);
        pbw_write_bits(bw, (uint64_t)codes[sym], (uint32_t)lens[sym]);
        pbw_write_bits(bw, ev, en + 1u);
    } else {
        uint64_t c0 = (uint64_t)codes[0];
        uint32_t l0 = (uint32_t)lens[0];
        for (uint32_t i = 0u; i < run; ++i) {
            pbw_write_bits(bw, c0, l0);
        }
    }
}

#if defined(_M_X64) || defined(__x86_64__)
HUIYU_TARGET_AVX2
static void png_filter_up_avx2(const uint8_t *curr, const uint8_t *prev, uint8_t *dst, size_t stride) {
    size_t x = 0u;
    for (; x + 32u <= stride; x += 32u) {
        __m256i vc = _mm256_loadu_si256((const __m256i *)(curr + x));
        __m256i vp = _mm256_loadu_si256((const __m256i *)(prev + x));
        _mm256_storeu_si256((__m256i *)(dst + x), _mm256_sub_epi8(vc, vp));
    }
    for (; x < stride; ++x) dst[x] = (uint8_t)(curr[x] - prev[x]);
}
#endif

typedef struct {
    const uint8_t *raw;
    size_t stride;
    uint32_t y_start;
    uint32_t y_end;
    int is_last;
    int use_avx2;
    int use_pclmul;
    uint8_t *deflate_out;
    size_t deflate_len;
    uint32_t adler;
    uint32_t crc;
    size_t raw_filtered_len;
    uint8_t *copy_dst;
    int failed;
} PngStripJob;

static void png_copy_strip_pool_task(uint32_t worker_idx, void *ctx) {
    PngStripJob *j = &((PngStripJob *)ctx)[worker_idx];
    if (j->copy_dst && j->deflate_out && j->deflate_len > 0u) {
        memcpy(j->copy_dst, j->deflate_out, j->deflate_len);
    }
}

#define HUIYU_PNG_PUT_FAST(out_p, bbuf_v, nbits_v, bits_expr, n_expr) do { \
    (bbuf_v) |= ((uint64_t)(bits_expr)) << (nbits_v); \
    (nbits_v) += (uint32_t)(n_expr); \
    memcpy((out_p), &(bbuf_v), 8u); \
    uint32_t _adv = (nbits_v) >> 3u; \
    (out_p) += _adv; \
    (bbuf_v) >>= (_adv << 3u); \
    (nbits_v) &= 7u; \
} while (0)

static inline void emit_zero_run_fast(
    uint8_t **pout,
    uint64_t *pbuf,
    uint32_t *pnbits,
    const uint16_t *codes,
    const uint8_t *lens,
    uint32_t run
) {
    uint8_t *out = *pout;
    uint64_t bbuf = *pbuf;
    uint32_t nbits = *pnbits;
    HUIYU_PNG_PUT_FAST(out, bbuf, nbits, codes[0], lens[0]);
    run -= 1u;
    uint64_t c285 = (uint64_t)codes[285];
    uint32_t l285 = (uint32_t)lens[285] + 1u;
    while (run >= 258u) {
        HUIYU_PNG_PUT_FAST(out, bbuf, nbits, c285, l285);
        run -= 258u;
    }
    if (run >= 4u) {
        uint32_t sym, en;
        uint64_t ev;
        deflate_len_code_c(run, &sym, &en, &ev);
        uint32_t lsym = (uint32_t)lens[sym];
        HUIYU_PNG_PUT_FAST(out, bbuf, nbits, (uint64_t)codes[sym] | (ev << lsym), lsym + en + 1u);
    } else if (run > 0u) {
        uint64_t c0 = (uint64_t)codes[0];
        uint32_t l0 = (uint32_t)lens[0];
        for (uint32_t i = 0u; i < run; ++i) {
            HUIYU_PNG_PUT_FAST(out, bbuf, nbits, c0, l0);
        }
    }
    *pout = out;
    *pbuf = bbuf;
    *pnbits = nbits;
}

static void png_strip_pool_task(uint32_t worker_idx, void *ctx) {
    PngStripJob *jobs = (PngStripJob *)ctx;
    PngStripJob *j = &jobs[worker_idx];
    size_t stride = j->stride;
    size_t frow = stride + 1u;
    size_t row_count = (size_t)(j->y_end - j->y_start);
    size_t flen = row_count * frow;

    // L1-resident single-row buffer: fuses AVX2 Up-filter + Adler-32 + branchless register Huffman per row.
    uint8_t *row_buf = (uint8_t *)malloc(frow + 8u);
    if (row_buf == NULL) {
        j->failed = 1;
        return;
    }

    const uint16_t *codes = g_delta_deflate.codes;
    const uint8_t *lens = g_delta_deflate.lens;
    const uint32_t *plit = g_delta_deflate.packed_lit;
    PngBitWriter bw;
    size_t hdr_len = j->is_last ? g_delta_deflate.header_last_len : g_delta_deflate.header_mid_len;
    pbw_init(&bw, flen + hdr_len + frow * 2u + 256u);
    if (bw.oom) {
        free(row_buf);
        j->failed = 1;
        return;
    }
    if (j->is_last) {
        memcpy(bw.data, g_delta_deflate.header_last, hdr_len);
        bw.len = hdr_len;
        bw.buf = g_delta_deflate.header_last_buf;
        bw.nbits = g_delta_deflate.header_last_nbits;
    } else {
        memcpy(bw.data, g_delta_deflate.header_mid, hdr_len);
        bw.len = hdr_len;
        bw.buf = g_delta_deflate.header_mid_buf;
        bw.nbits = g_delta_deflate.header_mid_nbits;
    }
    // Normalize header bit-buffer so nbits <= 7 before entering branchless fast path
    uint64_t bbuf = bw.buf;
    uint32_t nbits = bw.nbits;
    if (nbits >= 8u) {
        uint32_t adv = nbits >> 3u;
        memcpy(bw.data + bw.len, &bbuf, 8u);
        bw.len += adv;
        bbuf >>= (adv << 3u);
        nbits &= 7u;
    }

    uint32_t s1 = 1u;
    uint32_t s2 = 0u;
    uint32_t run = 0u;
    size_t n8 = frow / 8u;
    // Worst-case bytes emitted by one row (11 bits/byte < 1.5 B/byte, + 64B slack for 8B branchless stores)
    size_t row_worst = frow * 2u + 64u;

    for (size_t ly = 0u; ly < row_count; ++ly) {
        if (!pbw_reserve(&bw, row_worst)) {
            free(row_buf);
            free(bw.data);
            j->failed = 1;
            return;
        }
        size_t ry = (size_t)j->y_start + ly;
        const uint8_t *curr = j->raw + ry * stride;
        if (ry == 0u) {
            row_buf[0] = 0u;
            memcpy(row_buf + 1u, curr, stride);
        } else {
            const uint8_t *prev = j->raw + (ry - 1u) * stride;
            row_buf[0] = 2u;
#if defined(_M_X64) || defined(__x86_64__)
            if (j->use_avx2) {
                png_filter_up_avx2(curr, prev, row_buf + 1u, stride);
            } else
#endif
            {
                uint8_t *d = row_buf + 1u;
                for (size_t x = 0u; x < stride; ++x) d[x] = (uint8_t)(curr[x] - prev[x]);
            }
        }

        adler32_update_fast(&s1, &s2, row_buf, frow, j->use_avx2);

        uint8_t *out = bw.data + bw.len;
        const uint8_t *p = row_buf;
        for (size_t ci = 0u; ci < n8; ++ci) {
            const uint8_t *chunk = p + ci * 8u;
            uint64_t word;
            memcpy(&word, chunk, 8u);
            if (word == 0ULL) {
                run += 8u;
                continue;
            }
            if (run > 0u) {
                uint32_t lead_zeros = ctz64_u(word) >> 3u;
                emit_zero_run_fast(&out, &bbuf, &nbits, codes, lens, run + lead_zeros);
                run = 0u;
                if (lead_zeros > 0u) {
                    uint32_t trail_zeros = ((word >> 56u) == 0ULL) ? (clz64_u(word) >> 3u) : 0u;
                    for (uint32_t k = lead_zeros; k < 8u - trail_zeros; ++k) {
                        uint32_t e = plit[chunk[k]];
                        HUIYU_PNG_PUT_FAST(out, bbuf, nbits, e >> 8u, e & 0xFFu);
                    }
                    run = trail_zeros;
                    continue;
                }
            }
            if ((word >> 56u) == 0ULL) {
                uint32_t trail_zeros = clz64_u(word) >> 3u;
                for (uint32_t k = 0u; k < 8u - trail_zeros; ++k) {
                    uint32_t e = plit[chunk[k]];
                    HUIYU_PNG_PUT_FAST(out, bbuf, nbits, e >> 8u, e & 0xFFu);
                }
                run = trail_zeros;
                continue;
            }
            uint32_t e0 = plit[chunk[0]], e1 = plit[chunk[1]], e2 = plit[chunk[2]], e3 = plit[chunk[3]];
            uint32_t l0 = e0 & 0xFFu, l1 = e1 & 0xFFu, l2 = e2 & 0xFFu, l3 = e3 & 0xFFu;
            uint32_t l01 = l0 + l1;
            uint64_t pk1 = (uint64_t)(e0 >> 8u)
                | ((uint64_t)(e1 >> 8u) << l0)
                | ((uint64_t)(e2 >> 8u) << l01)
                | ((uint64_t)(e3 >> 8u) << (l01 + l2));
            HUIYU_PNG_PUT_FAST(out, bbuf, nbits, pk1, l01 + l2 + l3);

            uint32_t e4 = plit[chunk[4]], e5 = plit[chunk[5]], e6 = plit[chunk[6]], e7 = plit[chunk[7]];
            uint32_t l4 = e4 & 0xFFu, l5 = e5 & 0xFFu, l6 = e6 & 0xFFu, l7 = e7 & 0xFFu;
            uint32_t l45 = l4 + l5;
            uint64_t pk2 = (uint64_t)(e4 >> 8u)
                | ((uint64_t)(e5 >> 8u) << l4)
                | ((uint64_t)(e6 >> 8u) << l45)
                | ((uint64_t)(e7 >> 8u) << (l45 + l6));
            HUIYU_PNG_PUT_FAST(out, bbuf, nbits, pk2, l45 + l6 + l7);
        }
        for (size_t i = n8 * 8u; i < frow; ++i) {
            uint8_t b = row_buf[i];
            if (b == 0u) {
                run += 1u;
            } else {
                if (run > 0u) {
                    emit_zero_run_fast(&out, &bbuf, &nbits, codes, lens, run);
                    run = 0u;
                }
                uint32_t e = plit[b];
                HUIYU_PNG_PUT_FAST(out, bbuf, nbits, e >> 8u, e & 0xFFu);
            }
        }
        bw.len = (size_t)(out - bw.data);
    }
    bw.buf = bbuf;
    bw.nbits = nbits;
    if (run > 0u) {
        emit_zero_run_c(&bw, codes, lens, run);
    }
    pbw_write_bits(&bw, (uint64_t)codes[256], (uint32_t)lens[256]);
    if (!j->is_last) {
        pbw_write_bits(&bw, 0ULL, 3u);
        pbw_flush_to_byte(&bw);
        if (pbw_reserve(&bw, 4u)) {
            bw.data[bw.len++] = 0x00u;
            bw.data[bw.len++] = 0x00u;
            bw.data[bw.len++] = 0xFFu;
            bw.data[bw.len++] = 0xFFu;
        }
    } else {
        pbw_flush_to_byte(&bw);
    }
    free(row_buf);
    if (bw.oom) {
        free(bw.data);
        j->failed = 1;
        return;
    }
    j->adler = (s2 << 16u) | s1;
    j->raw_filtered_len = flen;
    j->deflate_out = bw.data;
    j->deflate_len = bw.len;
    // Compute strip CRC-32 in parallel inside the worker while bw.data is hot in L2 cache!
    j->crc = crc32_update_hw(0u, bw.data, bw.len, j->use_pclmul);
}
#undef HUIYU_PNG_PUT_FAST

static inline void put_be32(uint8_t *dst, uint32_t v) {
    dst[0] = (uint8_t)((v >> 24u) & 0xFFu);
    dst[1] = (uint8_t)((v >> 16u) & 0xFFu);
    dst[2] = (uint8_t)((v >> 8u) & 0xFFu);
    dst[3] = (uint8_t)(v & 0xFFu);
}

// Returns 0 on success (*out_len written), -2 if image below parallel threshold (caller uses scalar fallback),
// -3 if out_cap too small (*out_len set to required size), or negative on error.
int32_t huiyu_sd_encode_png_rgb8(
    const uint8_t *rgb,
    uint32_t width,
    uint32_t height,
    uint8_t *out_buf,
    uint64_t out_cap,
    uint64_t *out_len
) {
    if (rgb == NULL || out_buf == NULL || out_len == NULL || width == 0u || height == 0u) {
        return -1;
    }
    *out_len = 0ULL;
    size_t stride = (size_t)width * 3u;
    size_t expected = stride * (size_t)height;
    if (expected < HUIYU_PARALLEL_PNG_MIN_BYTES || height < HUIYU_PARALLEL_PNG_MIN_ROWS) {
        return -2;
    }
    InitOnceExecuteOnce(&g_png_tables_once, huiyu_png_tables_init_cb, NULL, NULL);
    uint32_t strips = huiyu_cpu_pool_max_parallelism();
    if (strips < 2u) strips = 2u;
    if (strips > 16u) strips = 16u;
    uint32_t max_by_rows = height / 8u;
    if (max_by_rows < 1u) max_by_rows = 1u;
    if (strips > max_by_rows) strips = max_by_rows;

    PngStripJob jobs[16];
    memset(jobs, 0, sizeof(jobs));
    int use_avx2 = huiyu_cpu_has_avx2_bmi2_fma() ? 2 : huiyu_cpu_has_avx2();
    int use_pclmul = huiyu_cpu_has_pclmul();
    uint32_t base_rows = height / strips;
    uint32_t extra_rows = height % strips;
    uint32_t y = 0u;
    for (uint32_t i = 0u; i < strips; ++i) {
        uint32_t cnt = base_rows + (i < extra_rows ? 1u : 0u);
        jobs[i].raw = rgb;
        jobs[i].stride = stride;
        jobs[i].y_start = y;
        jobs[i].y_end = y + cnt;
        jobs[i].is_last = (i + 1u == strips) ? 1 : 0;
        jobs[i].use_avx2 = use_avx2;
        jobs[i].use_pclmul = use_pclmul;
        y += cnt;
    }
    huiyu_cpu_pool_run(png_strip_pool_task, jobs, strips);

    int any_fail = 0;
    size_t total_deflate = 0u;
    uint32_t combined_adler = 1u;
    for (uint32_t i = 0u; i < strips; ++i) {
        if (jobs[i].failed) {
            any_fail = 1;
            break;
        }
        total_deflate += jobs[i].deflate_len;
        if (i == 0u) {
            combined_adler = jobs[i].adler;
        } else {
            combined_adler = adler32_combine(combined_adler, jobs[i].adler, jobs[i].raw_filtered_len);
        }
    }
    size_t zlib_len = 2u + total_deflate + 4u;
    size_t total_png = 8u + (12u + 13u) + (12u + zlib_len) + 12u;
    if (any_fail || (uint64_t)total_png > out_cap) {
        for (uint32_t i = 0u; i < strips; ++i) free(jobs[i].deflate_out);
        *out_len = (uint64_t)total_png;
        return any_fail ? -4 : -3;
    }

    uint8_t *w = out_buf;
    static const uint8_t PNG_SIG[8] = { 137u, 80u, 78u, 71u, 13u, 10u, 26u, 10u };
    memcpy(w, PNG_SIG, 8u);
    w += 8u;

    uint8_t ihdr[13];
    put_be32(ihdr, width);
    put_be32(ihdr + 4u, height);
    ihdr[8] = 8u;
    ihdr[9] = 2u;
    ihdr[10] = 0u;
    ihdr[11] = 0u;
    ihdr[12] = 0u;
    put_be32(w, 13u);
    w += 4u;
    memcpy(w, "IHDR", 4u);
    memcpy(w + 4u, ihdr, 13u);
    uint32_t ihdr_crc = crc32_update_fast(0u, w, 17u);
    w += 17u;
    put_be32(w, ihdr_crc);
    w += 4u;

    put_be32(w, (uint32_t)zlib_len);
    w += 4u;
    uint8_t *idat_start = w;
    memcpy(w, "IDAT", 4u);
    w += 4u;
    w[0] = 0x78u;
    w[1] = 0x01u;
    w += 2u;
    uint32_t idat_crc = crc32_update_fast(0u, idat_start, 6u);
    for (uint32_t i = 0u; i < strips; ++i) {
        jobs[i].copy_dst = w;
        idat_crc = crc32_combine(idat_crc, jobs[i].crc, jobs[i].deflate_len);
        w += jobs[i].deflate_len;
    }
    if (strips > 1u && total_deflate >= 512u * 1024u) {
        huiyu_cpu_pool_run(png_copy_strip_pool_task, jobs, strips);
    } else {
        for (uint32_t i = 0u; i < strips; ++i) png_copy_strip_pool_task(i, jobs);
    }
    for (uint32_t i = 0u; i < strips; ++i) {
        free(jobs[i].deflate_out);
        jobs[i].deflate_out = NULL;
    }
    uint8_t adler_be[4];
    put_be32(adler_be, combined_adler);
    memcpy(w, adler_be, 4u);
    idat_crc = crc32_update_fast(idat_crc, adler_be, 4u);
    w += 4u;
    put_be32(w, idat_crc);
    w += 4u;

    static const uint8_t IEND_CHUNK[12] = { 0u, 0u, 0u, 0u, 'I', 'E', 'N', 'D', 0xAEu, 0x42u, 0x60u, 0x82u };
    memcpy(w, IEND_CHUNK, 12u);
    w += 12u;

    *out_len = (uint64_t)(w - out_buf);
    return 0;
}

// Exact-size parallel SIMD PNG encoder returning an opaque C heap buffer handle
// so Blood only allocates the exact compressed PNG size (zero 1.5x over-allocation zero-fill).
int32_t huiyu_sd_encode_png_rgb8_alloc(
    const uint8_t *rgb,
    uint32_t width,
    uint32_t height,
    uint64_t *out_handle,
    uint64_t *out_len
) {
    if (rgb == NULL || out_handle == NULL || out_len == NULL || width == 0u || height == 0u) {
        return -1;
    }
    *out_handle = 0ULL;
    *out_len = 0ULL;
    size_t stride = (size_t)width * 3u;
    size_t expected = stride * (size_t)height;
    if (expected < HUIYU_PARALLEL_PNG_MIN_BYTES || height < HUIYU_PARALLEL_PNG_MIN_ROWS) {
        return -2;
    }
    InitOnceExecuteOnce(&g_png_tables_once, huiyu_png_tables_init_cb, NULL, NULL);
    uint32_t strips = huiyu_cpu_pool_max_parallelism();
    if (strips < 2u) strips = 2u;
    if (strips > 16u) strips = 16u;
    uint32_t max_by_rows = height / 8u;
    if (max_by_rows < 1u) max_by_rows = 1u;
    if (strips > max_by_rows) strips = max_by_rows;

    PngStripJob jobs[16];
    memset(jobs, 0, sizeof(jobs));
    int use_avx2 = huiyu_cpu_has_avx2_bmi2_fma() ? 2 : huiyu_cpu_has_avx2();
    int use_pclmul = huiyu_cpu_has_pclmul();
    uint32_t base_rows = height / strips;
    uint32_t extra_rows = height % strips;
    uint32_t y = 0u;
    for (uint32_t i = 0u; i < strips; ++i) {
        uint32_t cnt = base_rows + (i < extra_rows ? 1u : 0u);
        jobs[i].raw = rgb;
        jobs[i].stride = stride;
        jobs[i].y_start = y;
        jobs[i].y_end = y + cnt;
        jobs[i].is_last = (i + 1u == strips) ? 1 : 0;
        jobs[i].use_avx2 = use_avx2;
        jobs[i].use_pclmul = use_pclmul;
        y += cnt;
    }
    huiyu_cpu_pool_run(png_strip_pool_task, jobs, strips);

    int any_fail = 0;
    size_t total_deflate = 0u;
    uint32_t combined_adler = 1u;
    for (uint32_t i = 0u; i < strips; ++i) {
        if (jobs[i].failed) {
            any_fail = 1;
            break;
        }
        total_deflate += jobs[i].deflate_len;
        if (i == 0u) {
            combined_adler = jobs[i].adler;
        } else {
            combined_adler = adler32_combine(combined_adler, jobs[i].adler, jobs[i].raw_filtered_len);
        }
    }
    size_t zlib_len = 2u + total_deflate + 4u;
    size_t total_png = 8u + (12u + 13u) + (12u + zlib_len) + 12u;
    uint8_t *out_buf = any_fail ? NULL : (uint8_t *)malloc(total_png);
    if (out_buf == NULL) {
        for (uint32_t i = 0u; i < strips; ++i) free(jobs[i].deflate_out);
        return -4;
    }

    uint8_t *w = out_buf;
    static const uint8_t PNG_SIG[8] = { 137u, 80u, 78u, 71u, 13u, 10u, 26u, 10u };
    memcpy(w, PNG_SIG, 8u);
    w += 8u;

    uint8_t ihdr[13];
    put_be32(ihdr, width);
    put_be32(ihdr + 4u, height);
    ihdr[8] = 8u;
    ihdr[9] = 2u;
    ihdr[10] = 0u;
    ihdr[11] = 0u;
    ihdr[12] = 0u;
    put_be32(w, 13u);
    w += 4u;
    memcpy(w, "IHDR", 4u);
    memcpy(w + 4u, ihdr, 13u);
    uint32_t ihdr_crc = crc32_update_fast(0u, w, 17u);
    w += 17u;
    put_be32(w, ihdr_crc);
    w += 4u;

    put_be32(w, (uint32_t)zlib_len);
    w += 4u;
    uint8_t *idat_start = w;
    memcpy(w, "IDAT", 4u);
    w += 4u;
    w[0] = 0x78u;
    w[1] = 0x01u;
    w += 2u;
    uint32_t idat_crc = crc32_update_fast(0u, idat_start, 6u);
    for (uint32_t i = 0u; i < strips; ++i) {
        jobs[i].copy_dst = w;
        idat_crc = crc32_combine(idat_crc, jobs[i].crc, jobs[i].deflate_len);
        w += jobs[i].deflate_len;
    }
    if (strips > 1u && total_deflate >= 512u * 1024u) {
        huiyu_cpu_pool_run(png_copy_strip_pool_task, jobs, strips);
    } else {
        for (uint32_t i = 0u; i < strips; ++i) png_copy_strip_pool_task(i, jobs);
    }
    for (uint32_t i = 0u; i < strips; ++i) {
        free(jobs[i].deflate_out);
        jobs[i].deflate_out = NULL;
    }
    uint8_t adler_be[4];
    put_be32(adler_be, combined_adler);
    memcpy(w, adler_be, 4u);
    idat_crc = crc32_update_fast(idat_crc, adler_be, 4u);
    w += 4u;
    put_be32(w, idat_crc);
    w += 4u;

    static const uint8_t IEND_CHUNK[12] = { 0u, 0u, 0u, 0u, 'I', 'E', 'N', 'D', 0xAEu, 0x42u, 0x60u, 0x82u };
    memcpy(w, IEND_CHUNK, 12u);
    w += 12u;

    *out_handle = (uint64_t)(uintptr_t)out_buf;
    *out_len = (uint64_t)(w - out_buf);
    return 0;
}

int32_t huiyu_sd_buf_copy_free(uint64_t handle, uint8_t *dst, uint64_t len) {
    if (handle == 0ULL) return -1;
    uint8_t *src = (uint8_t *)(uintptr_t)handle;
    if (dst != NULL && len > 0ULL) {
        memcpy(dst, src, (size_t)len);
    }
    free(src);
    return 0;
}

// --- Native GPU/CPU Pixel Upscaler (MoSR 2x/4x & ESRGAN 4x via sd_upscaler_create) ---

typedef struct {
    SdApi api;
    void *upscaler;
    int32_t scale;
} HuiyuSdUpscaler;

static INIT_ONCE g_upscaler_dll_once = INIT_ONCE_STATIC_INIT;
static HMODULE g_upscaler_sd_dll = NULL;
static SdApi g_upscaler_api;
static int g_upscaler_loaded_backends = 0;
static char g_upscaler_loaded_dir[MAX_PATH] = "";

static int ensure_upscaler_dll(const char *runtime_dir, const char *backend, uint8_t *err_buf, int32_t err_cap) {
    if (g_upscaler_sd_dll == NULL) {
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
        if (!file_exists_a(path_cpu)) {
            snprintf(path_cpu, sizeof(path_cpu), "%s\\ggml-cpu.dll", runtime_dir);
            normalize_slashes(path_cpu);
        }
        const char *accel_name = (strncmp(backend, "vulkan", 6) == 0) ? "ggml-vulkan.dll" : "ggml-cuda.dll";
        snprintf(path_accel, sizeof(path_accel), "%s\\%s", runtime_dir, accel_name);
        normalize_slashes(path_accel);
        snprintf(path_sd, sizeof(path_sd), "%s\\stable-diffusion.dll", runtime_dir);
        normalize_slashes(path_sd);

        HMODULE ggml = load_pinned_dll(path_ggml);
        if (ggml == NULL) { copy_err("failed to load ggml.dll for upscaler", err_buf, err_cap); return -2; }
        typedef void *(*ggml_backend_load_fn)(const char *);
        ggml_backend_load_fn backend_load = (ggml_backend_load_fn)(void *)GetProcAddress(ggml, "ggml_backend_load");
        if (backend_load != NULL && !g_upscaler_loaded_backends) {
            if (file_exists_a(path_cpu)) { load_pinned_dll(path_cpu); backend_load(path_cpu); }
            if (file_exists_a(path_accel)) { load_pinned_dll(path_accel); backend_load(path_accel); }
            g_upscaler_loaded_backends = 1;
        }
        HMODULE sd = load_pinned_dll(path_sd);
        if (sd == NULL) { copy_err("failed to load stable-diffusion.dll for upscaler", err_buf, err_cap); return -3; }
        memset(&g_upscaler_api, 0, sizeof(g_upscaler_api));
        if (load_sd_api(sd, &g_upscaler_api, err_buf, err_cap) != 0) {
            return -4;
        }
        g_upscaler_sd_dll = sd;
        snprintf(g_upscaler_loaded_dir, sizeof(g_upscaler_loaded_dir), "%s", runtime_dir);
    }
    if (g_upscaler_api.sd_upscaler_create == NULL || g_upscaler_api.sd_upscale == NULL ||
        g_upscaler_api.sd_upscaler_opt_create == NULL || g_upscaler_api.sd_upscale_opt_create == NULL ||
        g_upscaler_api.sd_upscaler_get_scale == NULL || g_upscaler_api.sd_upscaler_free == NULL) {
        copy_err("stable-diffusion.dll missing sd_upscaler_* C ABI symbols", err_buf, err_cap);
        return -5;
    }
    return 0;
}

/* =========================================================================
 * Pure-C MoSR GPS ("upsampler.in_to_k") -> PixelShuffle ("upsampler.0")
 * exact linear folding for upstream PyTorch .pth archives (e.g.
 * 2x-AnimeSharpV2_MoSR_Sharp.pth).
 *
 * In MoSR GPS, `upsampler.in_to_k` is a linear Conv2d producing 8*C channels,
 * immediately reshaped to [N, 8, C, H, W] and averaged over the 8 groups
 * before DepthToSpace(scale). Because mean over linear conv outputs is
 * strictly linear, averaging the 8 channel groups of weight & bias produces
 * a standard MoSR PS upsampler (`upsampler.0`) mathematically equivalent to
 * FP32 precision and directly supported by stable-diffusion.dll.
 * ========================================================================= */
typedef struct {
    char name[128];
    uint32_t comp_method;
    uint32_t uncomp_size;
    uint32_t local_off;
} HuiyuZipEntry;

typedef struct {
    char name[96];
    char storage_id[32];
    int is_fp16;
    int ndims;
    int64_t shape[6];
} HuiyuPthTensor;

static inline uint16_t rd_u16_le(const uint8_t *p) {
    return (uint16_t)p[0] | ((uint16_t)p[1] << 8);
}

static inline uint32_t rd_u32_le(const uint8_t *p) {
    return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

static int pth_ends_with_ci(const char *s, const char *suf) {
    size_t ls = strlen(s), lf = strlen(suf);
    if (ls < lf) return 0;
    for (size_t i = 0; i < lf; i++) {
        char a = s[ls - lf + i], b = suf[i];
        if (a >= 'A' && a <= 'Z') a = (char)(a - 'A' + 'a');
        if (b >= 'A' && b <= 'Z') b = (char)(b - 'A' + 'a');
        if (a != b) return 0;
    }
    return 1;
}

static int pth_is_digits(const char *s, size_t n) {
    if (n == 0 || n >= 30) return 0;
    for (size_t i = 0; i < n; i++) {
        if (s[i] < '0' || s[i] > '9') return 0;
    }
    return 1;
}

static int pth_mem_contains(const uint8_t *hay, size_t hlen, const char *needle) {
    size_t nlen = strlen(needle);
    if (nlen == 0 || hlen < nlen) return 0;
    for (size_t i = 0; i + nlen <= hlen; i++) {
        if (hay[i] == (uint8_t)needle[0] && memcmp(hay + i, needle, nlen) == 0) return 1;
    }
    return 0;
}

static float fp16_to_fp32(uint16_t h) {
    uint32_t s = ((uint32_t)(h & 0x8000u)) << 16;
    uint32_t e = (h >> 10) & 0x1fu;
    uint32_t m = h & 0x03ffu;
    uint32_t f;
    if (e == 0) {
        if (m == 0) {
            f = s;
        } else {
            e = 1;
            while ((m & 0x0400u) == 0) { m <<= 1; e--; }
            m &= 0x03ffu;
            f = s | ((e + (127 - 15)) << 23) | (m << 13);
        }
    } else if (e == 31) {
        f = s | 0x7f800000u | (m << 13);
    } else {
        f = s | ((e + (127 - 15)) << 23) | (m << 13);
    }
    float out;
    memcpy(&out, &f, 4);
    return out;
}

static uint16_t fp32_to_fp16(float v) {
    uint32_t f;
    memcpy(&f, &v, 4);
    uint32_t s = (f >> 16) & 0x8000u;
    int32_t e = (int32_t)((f >> 23) & 0xffu) - 127 + 15;
    uint32_t m = f & 0x007fffffu;
    if (e <= 0) return (uint16_t)s;
    if (e >= 31) return (uint16_t)(s | 0x7c00u);
    return (uint16_t)(s | ((uint32_t)e << 10) | ((m + 0x00001000u) >> 13));
}

static int pth_parse_pickle_tensors(const uint8_t *pkl, size_t plen, HuiyuPthTensor *out, int max_out) {
    int count = 0;
    int in_tensor = 0;
    int after_persid = 0;
    int skipped_offset = 0;
    int reading_shape = 0;
    HuiyuPthTensor cur;
    memset(&cur, 0, sizeof(cur));

    size_t i = 0;
    while (i < plen) {
        uint8_t op = pkl[i++];
        const char *str_ptr = NULL;
        size_t str_len = 0;
        int has_int = 0;
        int64_t int_val = 0;

        if (op == 0x80) { if (i + 1 > plen) break; i += 1; continue; } /* PROTO */
        if (op == 0x95) { if (i + 8 > plen) break; i += 8; continue; } /* FRAME */
        if (op == 0x8c) { /* SHORT_BINUNICODE */
            if (i + 1 > plen) break;
            str_len = pkl[i++];
            if (i + str_len > plen) break;
            str_ptr = (const char *)(pkl + i);
            i += str_len;
        } else if (op == 0x58) { /* BINUNICODE */
            if (i + 4 > plen) break;
            str_len = rd_u32_le(pkl + i);
            i += 4;
            if (i + str_len > plen) break;
            str_ptr = (const char *)(pkl + i);
            i += str_len;
        } else if (op == 0x55) { /* SHORT_BINSTRING */
            if (i + 1 > plen) break;
            str_len = pkl[i++];
            if (i + str_len > plen) break;
            str_ptr = (const char *)(pkl + i);
            i += str_len;
        } else if (op == 0x54) { /* BINSTRING */
            if (i + 4 > plen) break;
            str_len = rd_u32_le(pkl + i);
            i += 4;
            if (i + str_len > plen) break;
            str_ptr = (const char *)(pkl + i);
            i += str_len;
        } else if (op == 0x4b) { /* BININT1 */
            if (i + 1 > plen) break;
            has_int = 1; int_val = (int64_t)pkl[i++];
        } else if (op == 0x4d) { /* BININT2 */
            if (i + 2 > plen) break;
            has_int = 1; int_val = (int64_t)rd_u16_le(pkl + i); i += 2;
        } else if (op == 0x4a) { /* BININT */
            if (i + 4 > plen) break;
            has_int = 1; int_val = (int64_t)(int32_t)rd_u32_le(pkl + i); i += 4;
        } else if (op == 0x71 || op == 0x68) { /* BINPUT / BINGET */
            if (i + 1 > plen) break; i += 1; continue;
        } else if (op == 0x72 || op == 0x6a) { /* LONG_BINPUT / LONG_BINGET */
            if (i + 4 > plen) break; i += 4; continue;
        } else if (op == 0x47) { /* BINFLOAT */
            if (i + 8 > plen) break; i += 8; continue;
        } else if (op == 0x8a) { /* LONG1 */
            if (i + 1 > plen) break;
            uint8_t n = pkl[i++];
            if (i + n > plen) break; i += n; continue;
        } else if (op == 0x8b) { /* LONG4 */
            if (i + 4 > plen) break;
            uint32_t n = rd_u32_le(pkl + i); i += 4;
            if (i + n > plen) break; i += n; continue;
        } else if (op == 0x42) { /* BINBYTES */
            if (i + 4 > plen) break;
            uint32_t n = rd_u32_le(pkl + i); i += 4;
            if (i + n > plen) break; i += n; continue;
        } else if (op == 0x43) { /* SHORT_BINBYTES */
            if (i + 1 > plen) break;
            uint8_t n = pkl[i++];
            if (i + n > plen) break; i += n; continue;
        } else if (op == 0x63) { /* GLOBAL (2 newline-terminated strings) */
            int nl = 0;
            while (i < plen && nl < 2) { if (pkl[i++] == '\n') nl++; }
            continue;
        } else if (op == 0x51) { /* BINPERSID */
            if (in_tensor) { after_persid = 1; skipped_offset = 0; reading_shape = 0; }
            continue;
        } else if (op == 0x28) { /* MARK */
            if (in_tensor && after_persid && skipped_offset && !reading_shape && cur.ndims == 0) {
                reading_shape = 1;
            }
            continue;
        } else if (op == 0x74 || op == 0x85 || op == 0x86 || op == 0x87) { /* TUPLE / TUPLE1..3 */
            if (in_tensor && reading_shape) {
                reading_shape = 0;
                after_persid = 0;
            }
            continue;
        } else if (op == 0x52) { /* REDUCE */
            if (in_tensor && cur.storage_id[0] != '\0' && cur.ndims > 0) {
                if (count < max_out) out[count++] = cur;
                in_tensor = 0;
                after_persid = 0;
                reading_shape = 0;
            }
            continue;
        } else if (op == 0x2e) { /* STOP */
            break;
        } else {
            continue;
        }

        if (str_ptr != NULL) {
            int is_tname =
                (str_len > 8 && memcmp(str_ptr, "gblocks.", 8) == 0) ||
                (str_len > 9 && memcmp(str_ptr, "shortcut.", 9) == 0) ||
                (str_len > 10 && memcmp(str_ptr, "upsampler.", 10) == 0);
            if (is_tname && str_len < sizeof(cur.name)) {
                memset(&cur, 0, sizeof(cur));
                memcpy(cur.name, str_ptr, str_len);
                cur.name[str_len] = '\0';
                in_tensor = 1;
                after_persid = 0;
                skipped_offset = 0;
                reading_shape = 0;
            } else if (in_tensor && !after_persid) {
                if (str_len == 11 && memcmp(str_ptr, "HalfStorage", 11) == 0) {
                    cur.is_fp16 = 1;
                } else if (cur.storage_id[0] == '\0' && pth_is_digits(str_ptr, str_len)) {
                    memcpy(cur.storage_id, str_ptr, str_len);
                    cur.storage_id[str_len] = '\0';
                }
            }
        } else if (has_int && in_tensor && after_persid) {
            if (!skipped_offset) {
                skipped_offset = 1;
            } else {
                reading_shape = 1;
                if (cur.ndims < 6) {
                    cur.shape[cur.ndims++] = int_val;
                }
            }
        }
    }
    return count;
}

static int maybe_fold_mosr_gps_pth(const char *src_path, char *out_path, size_t out_cap) {
    if (!pth_ends_with_ci(src_path, ".pth")) return 0;

    FILE *fp = fopen(src_path, "rb");
    if (!fp) return 0;
    uint8_t magic[4];
    if (fread(magic, 1, 4, fp) != 4 || memcmp(magic, "PK\x03\x04", 4) != 0) {
        fclose(fp);
        return 0;
    }
    if (fseek(fp, 0, SEEK_END) != 0) { fclose(fp); return 0; }
    long fsize_l = ftell(fp);
    if (fsize_l < 64 || fsize_l > 512L * 1024L * 1024L) { fclose(fp); return 0; }
    size_t fsize = (size_t)fsize_l;

    size_t tail_len = fsize < 65560 ? fsize : 65560;
    uint8_t *tail = (uint8_t *)malloc(tail_len);
    if (!tail) { fclose(fp); return 0; }
    fseek(fp, (long)(fsize - tail_len), SEEK_SET);
    if (fread(tail, 1, tail_len, fp) != tail_len) { free(tail); fclose(fp); return 0; }

    int eocd_idx = -1;
    for (int k = (int)tail_len - 22; k >= 0; k--) {
        if (rd_u32_le(tail + k) == 0x06054b50u) { eocd_idx = k; break; }
    }
    if (eocd_idx < 0) { free(tail); fclose(fp); return 0; }
    uint16_t num_entries = rd_u16_le(tail + eocd_idx + 10);
    uint32_t cd_size = rd_u32_le(tail + eocd_idx + 12);
    uint32_t cd_off = rd_u32_le(tail + eocd_idx + 16);
    free(tail);
    if (num_entries == 0 || num_entries > 4096 || (size_t)cd_off + cd_size > fsize) { fclose(fp); return 0; }

    uint8_t *cd = (uint8_t *)malloc(cd_size);
    HuiyuZipEntry *entries = (HuiyuZipEntry *)calloc(num_entries, sizeof(HuiyuZipEntry));
    if (!cd || !entries) { free(cd); free(entries); fclose(fp); return 0; }
    fseek(fp, (long)cd_off, SEEK_SET);
    if (fread(cd, 1, cd_size, fp) != cd_size) { free(cd); free(entries); fclose(fp); return 0; }

    int pkl_idx = -1;
    char prefix[96];
    prefix[0] = '\0';
    size_t pos = 0;
    int ecount = 0;
    for (uint16_t e = 0; e < num_entries && pos + 46 <= cd_size; e++) {
        if (rd_u32_le(cd + pos) != 0x02014b50u) break;
        uint16_t method = rd_u16_le(cd + pos + 10);
        uint32_t usize = rd_u32_le(cd + pos + 24);
        uint16_t nlen = rd_u16_le(cd + pos + 28);
        uint16_t elen = rd_u16_le(cd + pos + 30);
        uint16_t clen = rd_u16_le(cd + pos + 32);
        uint32_t loff = rd_u32_le(cd + pos + 42);
        if (pos + 46 + nlen + elen + clen > cd_size) break;
        HuiyuZipEntry *ze = &entries[ecount];
        size_t copy_n = nlen < sizeof(ze->name) - 1 ? nlen : sizeof(ze->name) - 1;
        memcpy(ze->name, cd + pos + 46, copy_n);
        ze->name[copy_n] = '\0';
        ze->comp_method = method;
        ze->uncomp_size = usize;
        ze->local_off = loff;
        if (pkl_idx < 0 && method == 0 && pth_ends_with_ci(ze->name, "/data.pkl")) {
            pkl_idx = ecount;
            size_t plen_dir = copy_n - 9;
            if (plen_dir < sizeof(prefix)) {
                memcpy(prefix, ze->name, plen_dir);
                prefix[plen_dir] = '\0';
            }
        }
        ecount++;
        pos += 46 + nlen + elen + clen;
    }
    free(cd);
    if (pkl_idx < 0 || entries[pkl_idx].uncomp_size == 0 || entries[pkl_idx].uncomp_size > 4u * 1024u * 1024u) {
        free(entries);
        fclose(fp);
        return 0;
    }

    uint8_t lhdr[30];
    fseek(fp, (long)entries[pkl_idx].local_off, SEEK_SET);
    if (fread(lhdr, 1, 30, fp) != 30 || rd_u32_le(lhdr) != 0x04034b50u) {
        free(entries); fclose(fp); return 0;
    }
    uint32_t pkl_data_off = entries[pkl_idx].local_off + 30u + rd_u16_le(lhdr + 26) + rd_u16_le(lhdr + 28);
    uint8_t *pkl = (uint8_t *)malloc(entries[pkl_idx].uncomp_size);
    if (!pkl) { free(entries); fclose(fp); return 0; }
    fseek(fp, (long)pkl_data_off, SEEK_SET);
    if (fread(pkl, 1, entries[pkl_idx].uncomp_size, fp) != entries[pkl_idx].uncomp_size) {
        free(pkl); free(entries); fclose(fp); return 0;
    }
    if (!pth_mem_contains(pkl, entries[pkl_idx].uncomp_size, "upsampler.in_to_k.weight")) {
        free(pkl); free(entries); fclose(fp); return 0;
    }

    char cache_path[MAX_PATH];
    if (snprintf(cache_path, sizeof(cache_path), "%s.ps.safetensors", src_path) >= (int)sizeof(cache_path) - 5) {
        free(pkl); free(entries); fclose(fp); return 0;
    }
    WIN32_FILE_ATTRIBUTE_DATA src_attr, dst_attr;
    if (GetFileAttributesExA(src_path, GetFileExInfoStandard, &src_attr) &&
        GetFileAttributesExA(cache_path, GetFileExInfoStandard, &dst_attr) &&
        dst_attr.nFileSizeLow > 1024 &&
        CompareFileTime(&dst_attr.ftLastWriteTime, &src_attr.ftLastWriteTime) >= 0) {
        free(pkl); free(entries); fclose(fp);
        snprintf(out_path, out_cap, "%s", cache_path);
        return 1;
    }

    HuiyuPthTensor *tensors = (HuiyuPthTensor *)calloc(1024, sizeof(HuiyuPthTensor));
    if (!tensors) { free(pkl); free(entries); fclose(fp); return 0; }
    int tcount = pth_parse_pickle_tensors(pkl, entries[pkl_idx].uncomp_size, tensors, 1024);
    free(pkl);
    if (tcount < 10) { free(tensors); free(entries); fclose(fp); return 0; }

    /* Build folded safetensors header & payload buffers */
    uint8_t **blobs = (uint8_t **)calloc((size_t)tcount, sizeof(uint8_t *));
    size_t *blens = (size_t *)calloc((size_t)tcount, sizeof(size_t));
    size_t hdr_cap = (size_t)tcount * 160u + 256u;
    char *hdr = (char *)malloc(hdr_cap);
    if (!blobs || !blens || !hdr) {
        free(blobs); free(blens); free(hdr); free(tensors); free(entries); fclose(fp);
        return 0;
    }

    size_t hdr_len = 0;
    hdr[hdr_len++] = '{';
    uint64_t data_off = 0;
    int ok = 1;

    for (int t = 0; t < tcount && ok; t++) {
        char entry_name[144];
        snprintf(entry_name, sizeof(entry_name), "%s/data/%s", prefix, tensors[t].storage_id);
        int zidx = -1;
        for (int e = 0; e < ecount; e++) {
            if (strcmp(entries[e].name, entry_name) == 0 && entries[e].comp_method == 0) {
                zidx = e;
                break;
            }
        }
        if (zidx < 0 || entries[zidx].uncomp_size == 0) { ok = 0; break; }
        fseek(fp, (long)entries[zidx].local_off, SEEK_SET);
        if (fread(lhdr, 1, 30, fp) != 30 || rd_u32_le(lhdr) != 0x04034b50u) { ok = 0; break; }
        uint32_t doff = entries[zidx].local_off + 30u + rd_u16_le(lhdr + 26) + rd_u16_le(lhdr + 28);
        size_t raw_len = entries[zidx].uncomp_size;
        uint8_t *raw = (uint8_t *)malloc(raw_len);
        if (!raw) { ok = 0; break; }
        fseek(fp, (long)doff, SEEK_SET);
        if (fread(raw, 1, raw_len, fp) != raw_len) { free(raw); ok = 0; break; }

        const char *out_name = tensors[t].name;
        int64_t out_shape[6];
        for (int d = 0; d < tensors[t].ndims; d++) out_shape[d] = tensors[t].shape[d];
        int is_gps_w = strcmp(tensors[t].name, "upsampler.in_to_k.weight") == 0;
        int is_gps_b = strcmp(tensors[t].name, "upsampler.in_to_k.bias") == 0;

        if ((is_gps_w && tensors[t].ndims == 4 && out_shape[0] > 0 && (out_shape[0] % 8) == 0) ||
            (is_gps_b && tensors[t].ndims == 1 && out_shape[0] > 0 && (out_shape[0] % 8) == 0)) {
            int64_t out_ch = out_shape[0] / 8;
            int64_t inner = is_gps_w ? (out_shape[1] * out_shape[2] * out_shape[3]) : 1;
            size_t elem_sz = tensors[t].is_fp16 ? 2u : 4u;
            size_t expect_in = (size_t)(out_shape[0] * inner) * elem_sz;
            size_t fold_len = (size_t)(out_ch * inner) * elem_sz;
            if (raw_len < expect_in) { free(raw); ok = 0; break; }
            uint8_t *folded = (uint8_t *)malloc(fold_len);
            if (!folded) { free(raw); ok = 0; break; }
            for (int64_t c = 0; c < out_ch; c++) {
                for (int64_t p = 0; p < inner; p++) {
                    double acc = 0.0;
                    for (int64_t g = 0; g < 8; g++) {
                        size_t src_idx = (size_t)((g * out_ch + c) * inner + p);
                        if (tensors[t].is_fp16) {
                            uint16_t hv = rd_u16_le(raw + src_idx * 2u);
                            acc += (double)fp16_to_fp32(hv);
                        } else {
                            float fv;
                            memcpy(&fv, raw + src_idx * 4u, 4);
                            acc += (double)fv;
                        }
                    }
                    float mean_v = (float)(acc / 8.0);
                    size_t dst_idx = (size_t)(c * inner + p);
                    if (tensors[t].is_fp16) {
                        uint16_t hv = fp32_to_fp16(mean_v);
                        folded[dst_idx * 2u] = (uint8_t)(hv & 0xffu);
                        folded[dst_idx * 2u + 1u] = (uint8_t)(hv >> 8);
                    } else {
                        memcpy(folded + dst_idx * 4u, &mean_v, 4);
                    }
                }
            }
            free(raw);
            raw = folded;
            raw_len = fold_len;
            out_shape[0] = out_ch;
            out_name = is_gps_w ? "upsampler.0.weight" : "upsampler.0.bias";
        }

        blobs[t] = raw;
        blens[t] = raw_len;
        if (t > 0 && hdr_len + 2 < hdr_cap) hdr[hdr_len++] = ',';
        int n = snprintf(hdr + hdr_len, hdr_cap - hdr_len, "\"%s\":{\"dtype\":\"%s\",\"shape\":[",
                         out_name, tensors[t].is_fp16 ? "F16" : "F32");
        if (n < 0 || hdr_len + (size_t)n >= hdr_cap - 64) { ok = 0; break; }
        hdr_len += (size_t)n;
        for (int d = 0; d < tensors[t].ndims; d++) {
            n = snprintf(hdr + hdr_len, hdr_cap - hdr_len, "%s%lld", d > 0 ? "," : "", (long long)out_shape[d]);
            if (n < 0 || hdr_len + (size_t)n >= hdr_cap - 64) { ok = 0; break; }
            hdr_len += (size_t)n;
        }
        n = snprintf(hdr + hdr_len, hdr_cap - hdr_len, "],\"data_offsets\":[%llu,%llu]}",
                     (unsigned long long)data_off, (unsigned long long)(data_off + (uint64_t)raw_len));
        if (n < 0 || hdr_len + (size_t)n >= hdr_cap - 4) { ok = 0; break; }
        hdr_len += (size_t)n;
        data_off += (uint64_t)raw_len;
    }
    fclose(fp);
    free(entries);
    free(tensors);

    if (ok) {
        hdr[hdr_len++] = '}';
        char tmp_path[MAX_PATH];
        snprintf(tmp_path, sizeof(tmp_path), "%s.tmp", cache_path);
        FILE *ofp = fopen(tmp_path, "wb");
        if (ofp) {
            uint64_t hlen_u64 = (uint64_t)hdr_len;
            if (fwrite(&hlen_u64, 1, 8, ofp) != 8 || fwrite(hdr, 1, hdr_len, ofp) != hdr_len) ok = 0;
            for (int t = 0; t < tcount && ok; t++) {
                if (fwrite(blobs[t], 1, blens[t], ofp) != blens[t]) ok = 0;
            }
            fclose(ofp);
            if (ok && sd_move_file_replace_utf8(tmp_path, cache_path)) {
                snprintf(out_path, out_cap, "%s", cache_path);
            } else {
                sd_delete_file_utf8(tmp_path);
                ok = 0;
            }
        } else {
            ok = 0;
        }
    }

    for (int t = 0; t < tcount; t++) free(blobs[t]);
    free(blobs);
    free(blens);
    free(hdr);
    return ok ? 1 : 0;
}

int32_t huiyu_sd_upscaler_open(
    const char *runtime_dir,
    const char *backend,
    const char *model_path,
    int32_t tile_size,
    int32_t conv_direct,
    uint64_t *out_handle,
    int32_t *out_scale,
    uint8_t *err_buf,
    int32_t err_cap
) {
    if (runtime_dir == NULL || backend == NULL || model_path == NULL || out_handle == NULL || out_scale == NULL) {
        copy_err("null argument to huiyu_sd_upscaler_open", err_buf, err_cap);
        return -1;
    }
    *out_handle = 0;
    *out_scale = 0;
    int rc = ensure_upscaler_dll(runtime_dir, backend, err_buf, err_cap);
    if (rc != 0) return rc;

    void *opt = g_upscaler_api.sd_upscaler_opt_create();
    if (opt == NULL) { copy_err("sd_upscaler_opt_create failed", err_buf, err_cap); return -6; }
    char norm_model[MAX_PATH];
    snprintf(norm_model, sizeof(norm_model), "%s", model_path);
    normalize_slashes(norm_model);
    char folded_model[MAX_PATH];
    if (maybe_fold_mosr_gps_pth(norm_model, folded_model, sizeof(folded_model))) {
        snprintf(norm_model, sizeof(norm_model), "%s", folded_model);
        normalize_slashes(norm_model);
    }

    int32_t st = g_upscaler_api.sd_opt_set_string(opt, "model_path", norm_model);
    if (st == SD_STATUS_OK) st = g_upscaler_api.sd_opt_set_string(opt, "backend", backend);
    if (st == SD_STATUS_OK && tile_size > 0) st = g_upscaler_api.sd_opt_set_int(opt, "tile_size", (int64_t)tile_size);
    if (st == SD_STATUS_OK && conv_direct != 0) st = g_upscaler_api.sd_opt_set_bool(opt, "conv_direct", true);
    if (st != SD_STATUS_OK) {
        const char *m = g_upscaler_api.sd_get_last_error();
        copy_err(m ? m : "sd_upscaler opt setup failed", err_buf, err_cap);
        g_upscaler_api.sd_opt_free(opt);
        return -7;
    }
    void *up = NULL;
    st = g_upscaler_api.sd_upscaler_create(opt, &up);
    g_upscaler_api.sd_opt_free(opt);
    if (st != SD_STATUS_OK || up == NULL) {
        const char *m = g_upscaler_api.sd_get_last_error();
        copy_err(m ? m : "sd_upscaler_create failed", err_buf, err_cap);
        return -8;
    }
    int32_t scale = g_upscaler_api.sd_upscaler_get_scale(up);
    if (scale != 2 && scale != 4) {
        g_upscaler_api.sd_upscaler_free(up);
        copy_err("unsupported upscaler scale (expected 2x or 4x)", err_buf, err_cap);
        return -9;
    }
    HuiyuSdUpscaler *wrap = (HuiyuSdUpscaler *)calloc(1, sizeof(HuiyuSdUpscaler));
    if (wrap == NULL) {
        g_upscaler_api.sd_upscaler_free(up);
        copy_err("oom allocating upscaler wrapper", err_buf, err_cap);
        return -10;
    }
    wrap->api = g_upscaler_api;
    wrap->upscaler = up;
    wrap->scale = scale;
    *out_handle = (uint64_t)(uintptr_t)wrap;
    *out_scale = scale;
    return 0;
}

int32_t huiyu_sd_upscaler_run(
    uint64_t handle,
    const uint8_t *rgb_in,
    uint32_t width,
    uint32_t height,
    uint8_t *out_rgb,
    uint64_t out_cap,
    uint32_t *out_w,
    uint32_t *out_h,
    uint64_t *out_ms,
    uint8_t *err_buf,
    int32_t err_cap
) {
    if (handle == 0 || rgb_in == NULL || out_rgb == NULL || out_w == NULL || out_h == NULL || width == 0 || height == 0) {
        copy_err("invalid argument to huiyu_sd_upscaler_run", err_buf, err_cap);
        return -1;
    }
    HuiyuSdUpscaler *wrap = (HuiyuSdUpscaler *)(uintptr_t)handle;
    LARGE_INTEGER freq, t0, t1;
    QueryPerformanceFrequency(&freq);
    QueryPerformanceCounter(&t0);

    int64_t shape[3] = { 3, (int64_t)width, (int64_t)height };
    size_t in_bytes = (size_t)width * (size_t)height * 3u;
    void *tensor = wrap->api.sd_tensor_create(1, 3, shape, rgb_in, in_bytes);
    if (tensor == NULL) { copy_err("sd_tensor_create failed", err_buf, err_cap); return -2; }

    void *opt = wrap->api.sd_upscale_opt_create();
    if (opt == NULL) { wrap->api.sd_tensor_free(tensor); copy_err("sd_upscale_opt_create failed", err_buf, err_cap); return -3; }

    int32_t st = wrap->api.sd_opt_set_tensor(opt, "image", tensor);
    wrap->api.sd_tensor_free(tensor);
    if (st != SD_STATUS_OK) {
        wrap->api.sd_opt_free(opt);
        copy_err("sd_opt_set_tensor(image) failed", err_buf, err_cap);
        return -4;
    }
    void *result = NULL;
    st = wrap->api.sd_upscale(wrap->upscaler, opt, &result);
    wrap->api.sd_opt_free(opt);
    if (st != SD_STATUS_OK || result == NULL) {
        const char *m = wrap->api.sd_get_last_error();
        copy_err(m ? m : "sd_upscale failed", err_buf, err_cap);
        if (result != NULL) wrap->api.sd_result_free(result);
        return -5;
    }
    if (wrap->api.sd_result_get_image_count(result) < 1) {
        wrap->api.sd_result_free(result);
        copy_err("sd_upscale returned 0 images", err_buf, err_cap);
        return -6;
    }
    const void *img = wrap->api.sd_result_get_image(result, 0);
    if (img == NULL || wrap->api.sd_tensor_rank(img) != 3) {
        wrap->api.sd_result_free(result);
        copy_err("sd_upscale returned invalid tensor rank", err_buf, err_cap);
        return -7;
    }
    uint32_t rw = (uint32_t)wrap->api.sd_tensor_dim(img, 1);
    uint32_t rh = (uint32_t)wrap->api.sd_tensor_dim(img, 2);
    size_t rbytes = wrap->api.sd_tensor_byte_size(img);
    const void *rdata = wrap->api.sd_tensor_data(img);
    if (rdata == NULL || rbytes != (size_t)rw * (size_t)rh * 3u || (uint64_t)rbytes > out_cap) {
        wrap->api.sd_result_free(result);
        copy_err("sd_upscale output buffer mismatch", err_buf, err_cap);
        return -8;
    }
    memcpy(out_rgb, rdata, rbytes);
    wrap->api.sd_result_free(result);

    QueryPerformanceCounter(&t1);
    *out_w = rw;
    *out_h = rh;
    if (out_ms != NULL && freq.QuadPart > 0) {
        *out_ms = (uint64_t)(((t1.QuadPart - t0.QuadPart) * 1000LL) / freq.QuadPart);
    }
    return 0;
}

int32_t huiyu_sd_upscaler_close(uint64_t handle) {
    if (handle == 0) return 0;
    HuiyuSdUpscaler *wrap = (HuiyuSdUpscaler *)(uintptr_t)handle;
    if (wrap->upscaler != NULL && wrap->api.sd_upscaler_free != NULL) {
        wrap->api.sd_upscaler_free(wrap->upscaler);
    }
    free(wrap);
    return 0;
}

/* =========================================================================
 * Non-blocking async CUDA pixel upscaler worker (resident cache + optional
 * C Lanczos3 resize + parallel SIMD PNG encode, off WSAPoll HTTP thread)
 * ========================================================================= */
static SRWLOCK g_async_up_lock = SRWLOCK_INIT;
static uint64_t g_async_up_handle = 0;
static int32_t g_async_up_scale = 0;
static char g_async_up_key[MAX_PATH * 3];

int32_t huiyu_sd_upscaler_async_evict(void) {
    AcquireSRWLockExclusive(&g_async_up_lock);
    uint64_t old = g_async_up_handle;
    g_async_up_handle = 0;
    g_async_up_scale = 0;
    g_async_up_key[0] = '\0';
    ReleaseSRWLockExclusive(&g_async_up_lock);
    if (old != 0) {
        huiyu_sd_upscaler_close(old);
        return 1;
    }
    return 0;
}

typedef struct HuiyuAsyncUpscaleJob {
    volatile LONG state; /* 0=running, 1=completed, 2=failed */
    char runtime_dir[MAX_PATH];
    char backend[64];
    char model_path[MAX_PATH];
    int32_t tile_size;
    int32_t conv_direct;
    uint8_t *in_rgb;
    uint32_t in_w;
    uint32_t in_h;
    uint32_t target_w;
    uint32_t target_h;
    uint32_t out_w;
    uint32_t out_h;
    int32_t scale;
    uint64_t upscale_ms;
    uint64_t png_ms;
    uint64_t png_handle;
    uint64_t png_len;
    uint8_t *fallback_rgb;
    uint64_t fallback_rgb_len;
    char err_msg[512];
    HANDLE thread;
} HuiyuAsyncUpscaleJob;

static DWORD WINAPI huiyu_async_upscale_thread(LPVOID param) {
    HuiyuAsyncUpscaleJob *j = (HuiyuAsyncUpscaleJob *)param;
    SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL);

    char key[MAX_PATH * 3];
    snprintf(key, sizeof(key), "%s|%s|%s|%d|%d",
             j->runtime_dir, j->backend, j->model_path, j->tile_size, j->conv_direct);

    uint8_t err_buf[512];
    memset(err_buf, 0, sizeof(err_buf));
    uint8_t *raw_out = NULL;
    uint32_t rw = 0, rh = 0;
    uint64_t up_ms = 0;
    int32_t scale = 0;

    AcquireSRWLockExclusive(&g_async_up_lock);
    if (g_async_up_handle == 0 || strcmp(g_async_up_key, key) != 0) {
        if (g_async_up_handle != 0) {
            huiyu_sd_upscaler_close(g_async_up_handle);
            g_async_up_handle = 0;
            g_async_up_scale = 0;
            g_async_up_key[0] = '\0';
        }
        uint64_t h_new = 0;
        int32_t sc_new = 0;
        int32_t orc = huiyu_sd_upscaler_open(
            j->runtime_dir, j->backend, j->model_path, j->tile_size, j->conv_direct,
            &h_new, &sc_new, err_buf, (int32_t)sizeof(err_buf)
        );
        if (orc != 0 || h_new == 0) {
            ReleaseSRWLockExclusive(&g_async_up_lock);
            snprintf(j->err_msg, sizeof(j->err_msg), "%s",
                     err_buf[0] ? (const char *)err_buf : "huiyu_sd_upscaler_open failed");
            InterlockedExchange(&j->state, 2);
            return 0;
        }
        g_async_up_handle = h_new;
        g_async_up_scale = (sc_new > 0) ? sc_new : 4;
        snprintf(g_async_up_key, sizeof(g_async_up_key), "%s", key);
    }
    scale = g_async_up_scale;
    uint64_t out_cap = (uint64_t)j->in_w * (uint64_t)scale * (uint64_t)j->in_h * (uint64_t)scale * 3ULL;
    if (out_cap == 0 || out_cap > 536870912ULL) {
        ReleaseSRWLockExclusive(&g_async_up_lock);
        snprintf(j->err_msg, sizeof(j->err_msg), "upscaler output buffer too large");
        InterlockedExchange(&j->state, 2);
        return 0;
    }
    raw_out = (uint8_t *)malloc((size_t)out_cap);
    if (!raw_out) {
        ReleaseSRWLockExclusive(&g_async_up_lock);
        snprintf(j->err_msg, sizeof(j->err_msg), "oom allocating upscaler output buffer");
        InterlockedExchange(&j->state, 2);
        return 0;
    }
    int32_t rrc = huiyu_sd_upscaler_run(
        g_async_up_handle, j->in_rgb, j->in_w, j->in_h,
        raw_out, out_cap, &rw, &rh, &up_ms, err_buf, (int32_t)sizeof(err_buf)
    );
    if (rrc != 0 || rw == 0 || rh == 0) {
        /* Evict failed upscaler context so a transient CUDA OOM never poisons retries */
        if (g_async_up_handle != 0) {
            huiyu_sd_upscaler_close(g_async_up_handle);
            g_async_up_handle = 0;
            g_async_up_scale = 0;
            g_async_up_key[0] = '\0';
        }
    }
    ReleaseSRWLockExclusive(&g_async_up_lock);

    free(j->in_rgb);
    j->in_rgb = NULL;

    if (rrc != 0 || rw == 0 || rh == 0) {
        free(raw_out);
        snprintf(j->err_msg, sizeof(j->err_msg), "%s",
                 err_buf[0] ? (const char *)err_buf : "huiyu_sd_upscaler_run failed");
        InterlockedExchange(&j->state, 2);
        return 0;
    }

    uint8_t *final_rgb = raw_out;
    uint32_t fw = rw, fh = rh;
    if (j->target_w > 0 && j->target_h > 0 && (rw != j->target_w || rh != j->target_h)) {
        size_t fbytes = (size_t)j->target_w * (size_t)j->target_h * 3u;
        uint8_t *resized = (uint8_t *)malloc(fbytes);
        if (!resized) {
            free(raw_out);
            snprintf(j->err_msg, sizeof(j->err_msg), "oom allocating resize buffer");
            InterlockedExchange(&j->state, 2);
            return 0;
        }
        int32_t zrc = huiyu_sd_resize_lanczos3_rgb8(raw_out, rw, rh, resized, j->target_w, j->target_h);
        free(raw_out);
        if (zrc != 0) {
            free(resized);
            snprintf(j->err_msg, sizeof(j->err_msg), "lanczos3 resize failed (rc=%d)", zrc);
            InterlockedExchange(&j->state, 2);
            return 0;
        }
        final_rgb = resized;
        fw = j->target_w;
        fh = j->target_h;
    }

    LARGE_INTEGER freq, tp0, tp1;
    QueryPerformanceFrequency(&freq);
    QueryPerformanceCounter(&tp0);
    uint64_t png_h = 0, png_l = 0;
    int32_t prc = huiyu_sd_encode_png_rgb8_alloc(final_rgb, fw, fh, &png_h, &png_l);
    QueryPerformanceCounter(&tp1);
    uint64_t png_ms = (freq.QuadPart > 0) ? (uint64_t)(((tp1.QuadPart - tp0.QuadPart) * 1000LL) / freq.QuadPart) : 0ULL;

    j->out_w = fw;
    j->out_h = fh;
    j->scale = scale;
    j->upscale_ms = up_ms;
    j->png_ms = png_ms;

    if (prc == 0 && png_h != 0 && png_l > 0) {
        free(final_rgb);
        j->png_handle = png_h;
        j->png_len = png_l;
    } else {
        j->fallback_rgb = final_rgb;
        j->fallback_rgb_len = (uint64_t)fw * (uint64_t)fh * 3ULL;
        j->png_handle = 0;
        j->png_len = 0;
    }
    InterlockedExchange(&j->state, 1);
    return 0;
}

int32_t huiyu_sd_upscaler_async_start(
    const char *runtime_dir,
    const char *backend,
    const char *model_path,
    int32_t tile_size,
    int32_t conv_direct,
    const uint8_t *rgb_in,
    uint32_t in_w,
    uint32_t in_h,
    uint32_t target_w,
    uint32_t target_h,
    uint64_t *out_handle,
    uint8_t *err_buf,
    int32_t err_cap
) {
    if (!runtime_dir || !backend || !model_path || !rgb_in || !out_handle || in_w == 0 || in_h == 0) {
        copy_err("invalid argument to huiyu_sd_upscaler_async_start", err_buf, err_cap);
        return -1;
    }
    *out_handle = 0;
    size_t in_bytes = (size_t)in_w * (size_t)in_h * 3u;
    HuiyuAsyncUpscaleJob *j = (HuiyuAsyncUpscaleJob *)calloc(1, sizeof(HuiyuAsyncUpscaleJob));
    if (!j) {
        copy_err("oom allocating HuiyuAsyncUpscaleJob", err_buf, err_cap);
        return -2;
    }
    j->in_rgb = (uint8_t *)malloc(in_bytes);
    if (!j->in_rgb) {
        free(j);
        copy_err("oom copying input RGB for async upscaler", err_buf, err_cap);
        return -2;
    }
    memcpy(j->in_rgb, rgb_in, in_bytes);
    snprintf(j->runtime_dir, sizeof(j->runtime_dir), "%s", runtime_dir);
    snprintf(j->backend, sizeof(j->backend), "%s", backend);
    snprintf(j->model_path, sizeof(j->model_path), "%s", model_path);
    j->tile_size = (tile_size >= 64) ? tile_size : 256;
    j->conv_direct = conv_direct;
    j->in_w = in_w;
    j->in_h = in_h;
    j->target_w = target_w;
    j->target_h = target_h;
    j->state = 0;

    j->thread = CreateThread(NULL, 0, huiyu_async_upscale_thread, j, 0, NULL);
    if (!j->thread) {
        free(j->in_rgb);
        free(j);
        copy_err("CreateThread failed for async upscaler", err_buf, err_cap);
        return -3;
    }
    *out_handle = (uint64_t)(uintptr_t)j;
    return 0;
}

int32_t huiyu_sd_upscaler_async_poll(
    uint64_t handle,
    uint64_t *out_u64_7,
    uint8_t *err_buf,
    int32_t err_cap
) {
    if (!handle || !out_u64_7) return -1;
    HuiyuAsyncUpscaleJob *j = (HuiyuAsyncUpscaleJob *)(uintptr_t)handle;
    LONG st = InterlockedCompareExchange(&j->state, 0, 0);
    out_u64_7[0] = (uint64_t)st;
    if (st == 0) {
        out_u64_7[1] = 0; out_u64_7[2] = 0; out_u64_7[3] = 0;
        out_u64_7[4] = 0; out_u64_7[5] = 0; out_u64_7[6] = 0;
        return 0;
    }
    out_u64_7[1] = (uint64_t)j->out_w;
    out_u64_7[2] = (uint64_t)j->out_h;
    out_u64_7[3] = (uint64_t)(j->scale > 0 ? j->scale : 0);
    out_u64_7[4] = j->upscale_ms;
    out_u64_7[5] = j->png_ms;
    out_u64_7[6] = j->png_len;
    if (st == 2 && err_buf && err_cap > 0) {
        copy_err(j->err_msg[0] ? j->err_msg : "async upscaler failed", err_buf, err_cap);
    }
    return 0;
}

int32_t huiyu_sd_upscaler_async_take_png(
    uint64_t handle,
    uint8_t *out_buf,
    uint64_t out_cap,
    uint64_t *out_len
) {
    if (!handle || !out_buf || !out_len) return -1;
    *out_len = 0;
    HuiyuAsyncUpscaleJob *j = (HuiyuAsyncUpscaleJob *)(uintptr_t)handle;
    if (j->png_handle == 0 || j->png_len == 0 || j->png_len > out_cap) return -2;
    uint64_t h = j->png_handle;
    uint64_t n = j->png_len;
    j->png_handle = 0;
    j->png_len = 0;
    int32_t rc = huiyu_sd_buf_copy_free(h, out_buf, n);
    if (rc != 0) return rc;
    *out_len = n;
    return 0;
}

int32_t huiyu_sd_upscaler_async_take_rgb(
    uint64_t handle,
    uint8_t *out_buf,
    uint64_t out_cap,
    uint64_t *out_len
) {
    if (!handle || !out_buf || !out_len) return -1;
    *out_len = 0;
    HuiyuAsyncUpscaleJob *j = (HuiyuAsyncUpscaleJob *)(uintptr_t)handle;
    if (!j->fallback_rgb || j->fallback_rgb_len == 0 || j->fallback_rgb_len > out_cap) return -2;
    memcpy(out_buf, j->fallback_rgb, (size_t)j->fallback_rgb_len);
    *out_len = j->fallback_rgb_len;
    free(j->fallback_rgb);
    j->fallback_rgb = NULL;
    j->fallback_rgb_len = 0;
    return 0;
}

void huiyu_sd_upscaler_async_close(uint64_t handle) {
    if (!handle) return;
    HuiyuAsyncUpscaleJob *j = (HuiyuAsyncUpscaleJob *)(uintptr_t)handle;
    if (j->thread) {
        WaitForSingleObject(j->thread, 30000);
        CloseHandle(j->thread);
        j->thread = NULL;
    }
    if (j->in_rgb) { free(j->in_rgb); j->in_rgb = NULL; }
    if (j->fallback_rgb) { free(j->fallback_rgb); j->fallback_rgb = NULL; }
    if (j->png_handle) {
        uint8_t dummy = 0;
        huiyu_sd_buf_copy_free(j->png_handle, &dummy, 0);
        j->png_handle = 0;
    }
    free(j);
}

int32_t huiyu_sd_probe_capabilities(const char *runtime_dir, uint32_t *out_flags) {
    if (runtime_dir == NULL || out_flags == NULL) return -1;
    uint32_t flags = 0u;
    char buf[MAX_PATH];
    snprintf(buf, sizeof(buf), "%s\\ggml-cuda.dll", runtime_dir);
    normalize_slashes(buf);
    if (file_exists_a(buf)) flags |= 0x01u;

    snprintf(buf, sizeof(buf), "%s\\ggml-vulkan.dll", runtime_dir);
    normalize_slashes(buf);
    if (file_exists_a(buf)) flags |= 0x02u;

    snprintf(buf, sizeof(buf), "%s\\stable-diffusion.dll", runtime_dir);
    normalize_slashes(buf);
    if (file_exists_a(buf)) {
        flags |= 0x04u;
        HMODULE lib = LoadLibraryExA(buf, NULL, DONT_RESOLVE_DLL_REFERENCES);
        if (lib != NULL) {
            if (GetProcAddress(lib, "sd_upscaler_create") != NULL) flags |= 0x08u;
            if (GetProcAddress(lib, "sd_opt_set_tensors") != NULL) flags |= 0x10u;
            if (GetProcAddress(lib, "sd_generate_video") != NULL) flags |= 0x20u;
            if (GetProcAddress(lib, "sd_dgl_run") != NULL) flags |= 0x40u;
            if (GetProcAddress(lib, "sd_dgl_check") != NULL) flags |= 0x80u;
            FreeLibrary(lib);
        }
    }
    *out_flags = flags;
    return 0;
}

// --- SeedVR2 7B INT8 Native DGL Image & Video Super-Resolution (zero Python) ---

typedef struct {
    char paths[4][MAX_PATH];
} SeedVr2AllowCtx;

static bool c_seedvr2_allow_file(const char *path, int32_t action, void *user_data) {
    if (path == NULL || user_data == NULL || (action != 0 && action != 1 && action != 2)) {
        return false;
    }
    SeedVr2AllowCtx *ctx = (SeedVr2AllowCtx *)user_data;
    char cand[MAX_PATH];
    normalize_allow_path(path, cand, sizeof(cand));
    for (int i = 0; i < 4; ++i) {
        if (ctx->paths[i][0] != '\0' && strcmp(cand, ctx->paths[i]) == 0) {
            return true;
        }
    }
    return false;
}

static volatile LONG g_seedvr2_dgl_cancel = 0;
static INIT_ONCE g_seedvr2_cancel_ev_once = INIT_ONCE_STATIC_INIT;
static HANDLE g_seedvr2_cancel_event = NULL;

static BOOL CALLBACK init_seedvr2_cancel_event(PINIT_ONCE once, PVOID param, PVOID *ctx) {
    (void)once; (void)param; (void)ctx;
    g_seedvr2_cancel_event = CreateEventW(NULL, TRUE, FALSE, NULL);
    return TRUE;
}

static HANDLE get_seedvr2_cancel_event(void) {
    InitOnceExecuteOnce(&g_seedvr2_cancel_ev_once, init_seedvr2_cancel_event, NULL, NULL);
    return g_seedvr2_cancel_event;
}

void huiyu_sd_seedvr2_dgl_cancel(void) {
    InterlockedExchange(&g_seedvr2_dgl_cancel, 1);
    HANDLE ev = get_seedvr2_cancel_event();
    if (ev != NULL) SetEvent(ev);
}

static void dgl_append_log_tail(char *log_tail, size_t tail_cap, size_t *log_len, const char *buf, size_t got) {
    if (got == 0 || tail_cap < 2) return;
    size_t max_len = tail_cap - 1;
    if (*log_len + got <= max_len) {
        memcpy(log_tail + *log_len, buf, got);
        *log_len += got;
        log_tail[*log_len] = '\0';
        return;
    }
    if (got >= max_len) {
        memcpy(log_tail, buf + (got - max_len), max_len);
        *log_len = max_len;
        log_tail[max_len] = '\0';
        return;
    }
    size_t keep = max_len - got;
    if (keep > *log_len) keep = *log_len;
    if (keep > 0) {
        memmove(log_tail, log_tail + (*log_len - keep), keep);
    }
    memcpy(log_tail + keep, buf, got);
    *log_len = keep + got;
    log_tail[*log_len] = '\0';
}

typedef struct {
    HANDLE pipe_r;
    char log_tail[1024];
    size_t log_len;
} DglPipeDrainCtx;

static DWORD WINAPI dgl_pipe_drain_thread(LPVOID param) {
    DglPipeDrainCtx *ctx = (DglPipeDrainCtx *)param;
    char rbuf[4096];
    DWORD got = 0;
    while (ReadFile(ctx->pipe_r, rbuf, (DWORD)sizeof(rbuf), &got, NULL) && got > 0) {
        dgl_append_log_tail(ctx->log_tail, sizeof(ctx->log_tail), &ctx->log_len, rbuf, (size_t)got);
    }
    return 0;
}

static void dgl_escape_str(const char *src, char *dst, size_t cap) {
    size_t out = 0;
    if (src == NULL || dst == NULL || cap == 0) return;
    for (size_t i = 0; src[i] != '\0' && out + 3 < cap; ++i) {
        char c = src[i];
        if (c == '\\') {
            dst[out++] = '/';
        } else if (c == '"') {
            dst[out++] = '\\';
            dst[out++] = '"';
        } else if ((unsigned char)c >= 0x20) {
            dst[out++] = c;
        }
    }
    dst[out] = '\0';
}

int32_t huiyu_sd_seedvr2_dgl(
    const char *runtime_dir,
    const char *backend,
    const char *dit_path,
    const char *vae_path,
    const char *input_path,
    const char *output_path,
    int32_t is_video,
    int32_t scale_factor,
    int32_t window_size,
    int32_t fps,
    int64_t seed,
    int32_t check_only,
    uint64_t *out_ms,
    uint8_t *err_buf,
    int32_t err_cap
) {
    if (out_ms) *out_ms = 0;
    if (runtime_dir == NULL || backend == NULL || dit_path == NULL || vae_path == NULL ||
        input_path == NULL || output_path == NULL) {
        copy_err("null argument to huiyu_sd_seedvr2_dgl", err_buf, err_cap);
        return -1;
    }
    char cli_exe[MAX_PATH];
    snprintf(cli_exe, sizeof(cli_exe), "%s\\sd-cli.exe", runtime_dir);
    normalize_slashes(cli_exe);
    if (!file_exists_a(cli_exe)) {
        copy_err("sd-cli.exe not found in SeedVR2 runner directory (rebuild via scripts/build-sd-cpp-blood.ps1)", err_buf, err_cap);
        return -20;
    }

    int factor = (scale_factor == 4) ? 4 : 2;
    int win = (window_size >= 1 && window_size <= 33) ? window_size : (is_video ? 1 : 5);
    int vid_fps = (fps >= 1 && fps <= 120) ? fps : 24;
    const char *rng_kind = (strncmp(backend, "vulkan", 6) == 0) ? "std_default" : "cuda";

    char e_dit[MAX_PATH * 2], e_vae[MAX_PATH * 2], e_in[MAX_PATH * 2], e_out[MAX_PATH * 2];
    dgl_escape_str(dit_path, e_dit, sizeof(e_dit));
    dgl_escape_str(vae_path, e_vae, sizeof(e_vae));
    dgl_escape_str(input_path, e_in, sizeof(e_in));
    dgl_escape_str(output_path, e_out, sizeof(e_out));

    char dgl[8192];
    int n = 0;
    if (is_video) {
        n = snprintf(
            dgl, sizeof(dgl),
            "# version: 0.0.0\n"
            "var {\n"
            "    dit_path = \"%s\"\n"
            "    vae_path = \"%s\"\n"
            "    input_path = \"%s\"\n"
            "    output_path = \"%s\"\n"
            "    seed = %lld\n"
            "    fps = %d\n"
            "    window_size = %d\n"
            "    factor = %d\n"
            "}\n"
            "fn prepare_seedvr2_frames(frames, width, height, count) {\n"
            "    aligned_width = math::ceil_div(width, 16) * 16\n"
            "    aligned_height = math::ceil_div(height, 16) * 16\n"
            "    padded_count = math::ceil_div(count - 1, 4) * 4 + 1\n"
            "    planar = tensor::permute(tensor::cast(frames, \"f32\"), axes = [1, 2, 3, 0])\n"
            "    pixels = tensor::div(planar, 255.0)\n"
            "    scaled = tensor::clamp(tensor::interpolate(pixels, [width, height], mode = \"bicubic\"), min = 0, max = 1)\n"
            "    padded = tensor::pad(scaled, [0, aligned_width - width, 0, aligned_height - height])\n"
            "    tail = tensor::full([padded_count - count], count - 1, dtype = \"i64\")\n"
            "    indices = tensor::concat([tensor::arange(0, count), tail], axis = 0)\n"
            "    extended = tensor::index_select(padded, axis = 2, indices = indices)\n"
            "    return tensor::reshape(extended, [aligned_width, aligned_height, padded_count, 3, 1])\n"
            "}\n"
            "fn upscale_window(frames, dit, vae, embedding, factor, rng) {\n"
            "    shape = tensor::shape(frames)\n"
            "    width = shape[1] * factor\n"
            "    height = shape[2] * factor\n"
            "    count = shape[3]\n"
            "    pixels = prepare_seedvr2_frames(frames, width, height, count)\n"
            "    encoded = vae_encode(vae, pixels, rng = rng, posterior = \"mode\")\n"
            "    condition_latent = vae_to_dit_latents(vae, encoded)\n"
            "    encoded_shape = tensor::shape(encoded)\n"
            "    mask_shape = [encoded_shape[0], encoded_shape[1], encoded_shape[2], 1, encoded_shape[4]]\n"
            "    mask = tensor::full(mask_shape, 1)\n"
            "    condition = { crossattn = embedding, concat = tensor::concat([condition_latent, mask], axis = 3) }\n"
            "    noise = tensor::randn_like(condition_latent, rng = rng)\n"
            "    sigmas = tensor::vector([1.0, 0.0])\n"
            "    sampling_predictor = predictor(dit, condition)\n"
            "    latent = sample(noise, sigmas, predict = sampling_predictor, method = \"euler\", rng = rng)\n"
            "    decoded = vae_decode(vae, dit_to_vae_latents(vae, latent), dtype = \"f32\")\n"
            "    cropped = tensor::crop(decoded, axes = [0, 1, 2], start = [0, 0, 0], size = [width, height, count])\n"
            "    planar = tensor::reshape(cropped, [width, height, count, 3])\n"
            "    output = tensor::cast(tensor::mul(tensor::permute(planar, axes = [3, 0, 1, 2]), 255.0), \"u8\")\n"
            "    return output\n"
            "}\n"
            "fn main() {\n"
            "    dit = load_dit(dit_path, attn_type = \"flash\")\n"
            "    vae = load_vae(vae_path)\n"
            "    clip = video::load(input_path, fps_num = fps)\n"
            "    rng = make_rng(\"%s\", seed = seed)\n"
            "    embedding = seedvr2::positive_embedding(dit)\n"
            "    windows = video::split_windows(clip.video.frames, size = window_size)\n"
            "    upscaled = map(windows, process = upscale_window, dit = dit, vae = vae, embedding = embedding, factor = factor, rng = rng)\n"
            "    output = video::join_windows(upscaled)\n"
            "    video::save(output_path, {frames = output, fps_num = clip.video.fps_num, fps_den = clip.video.fps_den}, audio = clip.audio)\n"
            "    return {output_path = output_path}\n"
            "}\n",
            e_dit, e_vae, e_in, e_out, (long long)seed, vid_fps, win, factor, rng_kind
        );
    } else {
        n = snprintf(
            dgl, sizeof(dgl),
            "# version: 0.0.0\n"
            "var {\n"
            "    dit_path = \"%s\"\n"
            "    vae_path = \"%s\"\n"
            "    input_path = \"%s\"\n"
            "    output_path = \"%s\"\n"
            "    seed = %lld\n"
            "    window_size = %d\n"
            "    factor = %d\n"
            "}\n"
            "fn prepare_seedvr2_frames(frames, width, height, count) {\n"
            "    aligned_width = math::ceil_div(width, 16) * 16\n"
            "    aligned_height = math::ceil_div(height, 16) * 16\n"
            "    padded_count = math::ceil_div(count - 1, 4) * 4 + 1\n"
            "    planar = tensor::permute(tensor::cast(frames, \"f32\"), axes = [1, 2, 3, 0])\n"
            "    pixels = tensor::div(planar, 255.0)\n"
            "    scaled = tensor::clamp(tensor::interpolate(pixels, [width, height], mode = \"bicubic\"), min = 0, max = 1)\n"
            "    padded = tensor::pad(scaled, [0, aligned_width - width, 0, aligned_height - height])\n"
            "    tail = tensor::full([padded_count - count], count - 1, dtype = \"i64\")\n"
            "    indices = tensor::concat([tensor::arange(0, count), tail], axis = 0)\n"
            "    extended = tensor::index_select(padded, axis = 2, indices = indices)\n"
            "    return tensor::reshape(extended, [aligned_width, aligned_height, padded_count, 3, 1])\n"
            "}\n"
            "fn upscale_window(frames, dit, vae, embedding, factor, rng) {\n"
            "    shape = tensor::shape(frames)\n"
            "    width = shape[1] * factor\n"
            "    height = shape[2] * factor\n"
            "    count = shape[3]\n"
            "    pixels = prepare_seedvr2_frames(frames, width, height, count)\n"
            "    encoded = vae_encode(vae, pixels, rng = rng, posterior = \"mode\")\n"
            "    condition_latent = vae_to_dit_latents(vae, encoded)\n"
            "    encoded_shape = tensor::shape(encoded)\n"
            "    mask_shape = [encoded_shape[0], encoded_shape[1], encoded_shape[2], 1, encoded_shape[4]]\n"
            "    mask = tensor::full(mask_shape, 1)\n"
            "    condition = { crossattn = embedding, concat = tensor::concat([condition_latent, mask], axis = 3) }\n"
            "    noise = tensor::randn_like(condition_latent, rng = rng)\n"
            "    sigmas = tensor::vector([1.0, 0.0])\n"
            "    sampling_predictor = predictor(dit, condition)\n"
            "    latent = sample(noise, sigmas, predict = sampling_predictor, method = \"euler\", rng = rng)\n"
            "    decoded = vae_decode(vae, dit_to_vae_latents(vae, latent), dtype = \"f32\")\n"
            "    cropped = tensor::crop(decoded, axes = [0, 1, 2], start = [0, 0, 0], size = [width, height, count])\n"
            "    planar = tensor::reshape(cropped, [width, height, count, 3])\n"
            "    output = tensor::cast(tensor::mul(tensor::permute(planar, axes = [3, 0, 1, 2]), 255.0), \"u8\")\n"
            "    return output\n"
            "}\n"
            "fn main() {\n"
            "    dit = load_dit(dit_path, attn_type = \"flash\")\n"
            "    vae = load_vae(vae_path)\n"
            "    image = image::load(input_path, channels = 3)\n"
            "    source_frames = tensor::unsqueeze(image, axis = 3)\n"
            "    rng = make_rng(\"%s\", seed = seed)\n"
            "    embedding = seedvr2::positive_embedding(dit)\n"
            "    windows = video::split_windows(source_frames, size = window_size)\n"
            "    upscaled = map(windows, process = upscale_window, dit = dit, vae = vae, embedding = embedding, factor = factor, rng = rng)\n"
            "    output = video::join_windows(upscaled)\n"
            "    image::save(output_path, output[:, :, :, 0])\n"
            "    return {output_path = output_path}\n"
            "}\n",
            e_dit, e_vae, e_in, e_out, (long long)seed, win, factor, rng_kind
        );
    }
    if (n <= 0 || n >= (int)sizeof(dgl)) {
        copy_err("seedvr2 dgl program overflow", err_buf, err_cap);
        return -21;
    }

    LARGE_INTEGER freq, t0, t1;
    QueryPerformanceFrequency(&freq);
    QueryPerformanceCounter(&t0);

    /* Write DGL program to a unique temp file and invoke isolated sd-cli.exe -M dgl.
     * Running in a child process avoids Windows ggml.dll/stable-diffusion.dll basename
     * collisions with _runners/sd-cpp and guarantees 100% CUDA VRAM reclamation on exit. */
    InterlockedExchange(&g_seedvr2_dgl_cancel, 0);
    HANDLE cancel_ev = get_seedvr2_cancel_event();
    if (cancel_ev != NULL) ResetEvent(cancel_ev);

    wchar_t wtmp_dir[MAX_PATH * 2];
    DWORD td_len = GetTempPathW((DWORD)(sizeof(wtmp_dir) / sizeof(wtmp_dir[0])), wtmp_dir);
    if (td_len == 0 || td_len >= (DWORD)(sizeof(wtmp_dir) / sizeof(wtmp_dir[0])) - 64) {
        copy_err("GetTempPathW failed for SeedVR2 DGL script", err_buf, err_cap);
        return -21;
    }
    wchar_t wscript_path[MAX_PATH * 2];
    int sw = _snwprintf(
        wscript_path, sizeof(wscript_path) / sizeof(wscript_path[0]),
        L"%lshuiyu-seedvr2-%lu-%llu.dgl",
        wtmp_dir, (unsigned long)GetCurrentProcessId(), (unsigned long long)t0.QuadPart
    );
    if (sw <= 0 || (size_t)sw >= sizeof(wscript_path) / sizeof(wscript_path[0])) {
        copy_err("SeedVR2 DGL temp script path overflow", err_buf, err_cap);
        return -21;
    }
    wscript_path[(sizeof(wscript_path) / sizeof(wscript_path[0])) - 1] = L'\0';

    FILE *sfp = _wfopen(wscript_path, L"wb");
    if (!sfp) {
        copy_err("failed to write temporary SeedVR2 DGL script", err_buf, err_cap);
        return -21;
    }
    size_t written = fwrite(dgl, 1, (size_t)n, sfp);
    fclose(sfp);
    if (written != (size_t)n) {
        DeleteFileW(wscript_path);
        copy_err("short write on temporary SeedVR2 DGL script", err_buf, err_cap);
        return -21;
    }

    char work_dir[MAX_PATH];
    snprintf(work_dir, sizeof(work_dir), "%s", runtime_dir);
    normalize_slashes(work_dir);

    wchar_t wcli_exe[MAX_PATH * 2];
    wchar_t wwork_dir[MAX_PATH * 2];
    wchar_t wbackend[128];
    if (sd_utf8_to_wide_buf(cli_exe, wcli_exe, (int)(sizeof(wcli_exe) / sizeof(wcli_exe[0]))) < 0 ||
        sd_utf8_to_wide_buf(work_dir, wwork_dir, (int)(sizeof(wwork_dir) / sizeof(wwork_dir[0]))) < 0 ||
        sd_utf8_to_wide_buf(backend, wbackend, (int)(sizeof(wbackend) / sizeof(wbackend[0]))) < 0) {
        DeleteFileW(wscript_path);
        copy_err("UTF-8 to UTF-16 conversion failed for SeedVR2 DGL subprocess", err_buf, err_cap);
        return -21;
    }

    wchar_t wcmdline[MAX_PATH * 6];
    int cw = 0;
    if (check_only != 0) {
        cw = _snwprintf(wcmdline, sizeof(wcmdline) / sizeof(wcmdline[0]),
            L"\"%ls\" -M dgl --script \"%ls\" --check", wcli_exe, wscript_path);
    } else {
        cw = _snwprintf(wcmdline, sizeof(wcmdline) / sizeof(wcmdline[0]),
            L"\"%ls\" -M dgl --script \"%ls\" --mmap --vae-tiling --vae-tile-size 512 --backend %ls",
            wcli_exe, wscript_path, wbackend);
    }
    if (cw <= 0 || (size_t)cw >= sizeof(wcmdline) / sizeof(wcmdline[0])) {
        DeleteFileW(wscript_path);
        copy_err("SeedVR2 DGL command line overflow", err_buf, err_cap);
        return -21;
    }
    wcmdline[(sizeof(wcmdline) / sizeof(wcmdline[0])) - 1] = L'\0';

    SECURITY_ATTRIBUTES sa;
    memset(&sa, 0, sizeof(sa));
    sa.nLength = sizeof(sa);
    sa.bInheritHandle = TRUE;
    HANDLE pipe_r = NULL, pipe_w = NULL;
    if (!CreatePipe(&pipe_r, &pipe_w, &sa, 0)) {
        DeleteFileW(wscript_path);
        copy_err("CreatePipe failed for SeedVR2 DGL subprocess", err_buf, err_cap);
        return -22;
    }
    SetHandleInformation(pipe_r, HANDLE_FLAG_INHERIT, 0);

    HANDLE job = CreateJobObjectW(NULL, NULL);
    if (job != NULL) {
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION jeli;
        memset(&jeli, 0, sizeof(jeli));
        jeli.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        SetInformationJobObject(job, JobObjectExtendedLimitInformation, &jeli, sizeof(jeli));
    }

    STARTUPINFOW si;
    PROCESS_INFORMATION pi;
    memset(&si, 0, sizeof(si));
    memset(&pi, 0, sizeof(pi));
    si.cb = sizeof(si);
    si.dwFlags = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW;
    si.wShowWindow = SW_HIDE;
    si.hStdOutput = pipe_w;
    si.hStdError = pipe_w;
    si.hStdInput = GetStdHandle(STD_INPUT_HANDLE);

    BOOL ok_proc = CreateProcessW(
        NULL, wcmdline, NULL, NULL, TRUE,
        CREATE_NO_WINDOW | BELOW_NORMAL_PRIORITY_CLASS | CREATE_SUSPENDED,
        NULL, wwork_dir, &si, &pi
    );
    CloseHandle(pipe_w);
    if (!ok_proc) {
        CloseHandle(pipe_r);
        if (job != NULL) CloseHandle(job);
        DeleteFileW(wscript_path);
        copy_err("failed to launch sd-cli.exe for SeedVR2 DGL", err_buf, err_cap);
        return -23;
    }

    if (job != NULL) {
        AssignProcessToJobObject(job, pi.hProcess);
    }
    ResumeThread(pi.hThread);

    DglPipeDrainCtx drain_ctx;
    memset(&drain_ctx, 0, sizeof(drain_ctx));
    drain_ctx.pipe_r = pipe_r;
    HANDLE drain_th = CreateThread(NULL, 0, dgl_pipe_drain_thread, &drain_ctx, 0, NULL);

    DWORD timeout_ms = (check_only != 0) ? 60000U : 900000U;
    int cancelled = 0;
    int timed_out = 0;

    if (InterlockedCompareExchange(&g_seedvr2_dgl_cancel, 0, 0) != 0) {
        cancelled = 1;
    } else if (cancel_ev != NULL) {
        HANDLE wait_handles[2] = { pi.hProcess, cancel_ev };
        DWORD w = WaitForMultipleObjects(2, wait_handles, FALSE, timeout_ms);
        if (w == WAIT_OBJECT_0 + 1) {
            cancelled = 1;
        } else if (w == WAIT_TIMEOUT) {
            timed_out = 1;
        }
    } else {
        DWORD w = WaitForSingleObject(pi.hProcess, timeout_ms);
        if (w == WAIT_TIMEOUT) timed_out = 1;
    }

    if (cancelled || timed_out) {
        if (job != NULL) TerminateJobObject(job, 1);
        else TerminateProcess(pi.hProcess, 1);
        WaitForSingleObject(pi.hProcess, 3000);
    }

    if (drain_th != NULL) {
        if (WaitForSingleObject(drain_th, 3000) == WAIT_TIMEOUT) {
            CancelIoEx(pipe_r, NULL);
            WaitForSingleObject(drain_th, 1000);
        }
        CloseHandle(drain_th);
    } else {
        char rbuf[4096];
        DWORD got = 0;
        while (ReadFile(pipe_r, rbuf, (DWORD)sizeof(rbuf), &got, NULL) && got > 0) {
            dgl_append_log_tail(drain_ctx.log_tail, sizeof(drain_ctx.log_tail), &drain_ctx.log_len, rbuf, (size_t)got);
        }
    }

    CloseHandle(pipe_r);
    DWORD exit_code = 1;
    GetExitCodeProcess(pi.hProcess, &exit_code);
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    if (job != NULL) CloseHandle(job);
    DeleteFileW(wscript_path);

    if (cancelled) {
        copy_err("sd-cli SeedVR2 DGL cancelled", err_buf, err_cap);
        return -25;
    }
    if (timed_out) {
        copy_err("sd-cli SeedVR2 DGL timed out and was terminated", err_buf, err_cap);
        return -26;
    }
    if (exit_code != 0) {
        copy_err(drain_ctx.log_len > 0 ? drain_ctx.log_tail : "sd-cli SeedVR2 DGL exited with non-zero status", err_buf, err_cap);
        return check_only != 0 ? -22 : -24;
    }
    QueryPerformanceCounter(&t1);
    if (out_ms && freq.QuadPart > 0) {
        *out_ms = (uint64_t)(((t1.QuadPart - t0.QuadPart) * 1000LL) / freq.QuadPart);
    }
    return 0;
}

// --- Anima SnapRef v3 Native C ABI Bridge (Anima v3 only, verified option probe + render) ---

int32_t huiyu_sd_snapref_run(
    const char *runtime_dir,
    const char *backend,
    const char *diffusion_path,
    const char *llm_path,
    const char *vae_path,
    const char *snapref_path,
    const char *snapref_mode,
    double snapref_strength,
    double snapref_mp,
    const char *prompt,
    const char *neg_prompt,
    int32_t width,
    int32_t height,
    int32_t steps,
    double cfg,
    double flow_shift,
    int64_t seed,
    const uint8_t *ref1_rgb,
    uint32_t ref1_w,
    uint32_t ref1_h,
    const uint8_t *ref2_rgb,
    uint32_t ref2_w,
    uint32_t ref2_h,
    int32_t check_only,
    uint8_t *out_rgb,
    uint64_t out_cap,
    uint32_t *out_w,
    uint32_t *out_h,
    uint64_t *out_ms,
    uint8_t *err_buf,
    int32_t err_cap
) {
    if (out_w) *out_w = 0;
    if (out_h) *out_h = 0;
    if (out_ms) *out_ms = 0;
    if (runtime_dir == NULL || backend == NULL || snapref_path == NULL) {
        copy_err("null argument to huiyu_sd_snapref_run", err_buf, err_cap);
        return -1;
    }
    int rc = ensure_upscaler_dll(runtime_dir, backend, err_buf, err_cap);
    if (rc != 0) return rc;
    if (g_upscaler_api.sd_opt_set_tensors == NULL) {
        copy_err("stable-diffusion.dll lacks sd_opt_set_tensors ABI", err_buf, err_cap);
        return -30;
    }

    LARGE_INTEGER freq, t0, t1;
    QueryPerformanceFrequency(&freq);
    QueryPerformanceCounter(&t0);

    void *opt = g_upscaler_api.sd_img_gen_opt_create();
    if (opt == NULL) {
        copy_err("sd_img_gen_opt_create failed", err_buf, err_cap);
        return -31;
    }
    const char *mode_val = (snapref_mode != NULL && snapref_mode[0] != '\0') ? snapref_mode : "cs";
    double strength_val = (snapref_strength >= 0.05 && snapref_strength <= 2.0) ? snapref_strength : 1.0;
    double mp_val = (snapref_mp >= 0.05 && snapref_mp <= 4.0) ? snapref_mp : 0.25;

    int32_t st = SD_STATUS_OK;
    if (st == SD_STATUS_OK) st = g_upscaler_api.sd_opt_set_string(opt, "snapref_path", snapref_path);
    if (st == SD_STATUS_OK) st = g_upscaler_api.sd_opt_set_string(opt, "snapref_mode", mode_val);
    if (st == SD_STATUS_OK) st = g_upscaler_api.sd_opt_set_string(opt, "snapref_lora_type", "q8_0");
    if (st == SD_STATUS_OK) st = g_upscaler_api.sd_opt_set_float(opt, "snapref_strength", strength_val);
    if (st == SD_STATUS_OK) st = g_upscaler_api.sd_opt_set_float(opt, "snapref_megapixels", mp_val);

    void *t1_ref = NULL;
    void *t2_ref = NULL;
    const void *refs[2] = { NULL, NULL };
    size_t ref_count = 0;

    if (st == SD_STATUS_OK && ref1_rgb != NULL && ref1_w > 0 && ref1_h > 0) {
        int64_t sh1[3] = { 3, (int64_t)ref1_w, (int64_t)ref1_h };
        t1_ref = g_upscaler_api.sd_tensor_create(1, 3, sh1, ref1_rgb, (size_t)ref1_w * (size_t)ref1_h * 3u);
        if (t1_ref == NULL) st = -32;
        else refs[ref_count++] = t1_ref;
    }
    if (st == SD_STATUS_OK && ref2_rgb != NULL && ref2_w > 0 && ref2_h > 0) {
        int64_t sh2[3] = { 3, (int64_t)ref2_w, (int64_t)ref2_h };
        t2_ref = g_upscaler_api.sd_tensor_create(1, 3, sh2, ref2_rgb, (size_t)ref2_w * (size_t)ref2_h * 3u);
        if (t2_ref == NULL) st = -33;
        else refs[ref_count++] = t2_ref;
    }
    if (st == SD_STATUS_OK && ref_count > 0) {
        st = g_upscaler_api.sd_opt_set_tensors(opt, "ref_images", refs, ref_count);
    }
    if (t1_ref != NULL) g_upscaler_api.sd_tensor_free(t1_ref);
    if (t2_ref != NULL) g_upscaler_api.sd_tensor_free(t2_ref);

    if (st != SD_STATUS_OK) {
        const char *m = g_upscaler_api.sd_get_last_error();
        copy_err(m ? m : "SnapRef v3 option binding failed (upgrade stable-diffusion.dll)", err_buf, err_cap);
        g_upscaler_api.sd_opt_free(opt);
        return st != 0 ? st : -34;
    }

    if (check_only != 0) {
        g_upscaler_api.sd_opt_free(opt);
        QueryPerformanceCounter(&t1);
        if (out_ms && freq.QuadPart > 0) {
            *out_ms = (uint64_t)(((t1.QuadPart - t0.QuadPart) * 1000LL) / freq.QuadPart);
        }
        return 0;
    }

    if (diffusion_path == NULL || llm_path == NULL || vae_path == NULL || out_rgb == NULL || ref_count == 0) {
        g_upscaler_api.sd_opt_free(opt);
        copy_err("missing model paths, ref image, or output buffer for SnapRef render", err_buf, err_cap);
        return -35;
    }

    if (st == SD_STATUS_OK) st = g_upscaler_api.sd_opt_set_int(opt, "width", (int64_t)width);
    if (st == SD_STATUS_OK) st = g_upscaler_api.sd_opt_set_int(opt, "height", (int64_t)height);
    if (st == SD_STATUS_OK) st = g_upscaler_api.sd_opt_set_string(opt, "prompt", prompt ? prompt : "");
    if (st == SD_STATUS_OK) st = g_upscaler_api.sd_opt_set_string(opt, "negative_prompt", neg_prompt ? neg_prompt : "");
    if (st == SD_STATUS_OK) st = g_upscaler_api.sd_opt_set_int(opt, "seed", seed);
    if (st == SD_STATUS_OK) st = g_upscaler_api.sd_opt_set_int(opt, "batch_count", 1);
    if (st == SD_STATUS_OK) st = g_upscaler_api.sd_opt_set_int(opt, "sample.steps", (int64_t)steps);
    if (st == SD_STATUS_OK) st = g_upscaler_api.sd_opt_set_string(opt, "sample.method", "euler");
    if (st == SD_STATUS_OK) st = g_upscaler_api.sd_opt_set_string(opt, "sample.scheduler", "discrete");
    if (st == SD_STATUS_OK) st = g_upscaler_api.sd_opt_set_float(opt, "sample.flow_shift", flow_shift);
    if (st == SD_STATUS_OK) st = g_upscaler_api.sd_opt_set_float(opt, "sample.guidance.txt_cfg", cfg);

    void *copt = g_upscaler_api.sd_ctx_opt_create();
    if (st != SD_STATUS_OK || copt == NULL) {
        if (copt) g_upscaler_api.sd_opt_free(copt);
        g_upscaler_api.sd_opt_free(opt);
        copy_err("sd_ctx_opt_create failed for SnapRef", err_buf, err_cap);
        return -36;
    }
    g_upscaler_api.sd_opt_set_string(copt, "backend", backend);
    g_upscaler_api.sd_opt_set_string(copt, "rng_type", "cpu");
    g_upscaler_api.sd_opt_set_string(copt, "flash_attn_mode", "on");
    g_upscaler_api.sd_opt_set_bool(copt, "enable_mmap", true);
    g_upscaler_api.sd_opt_set_bool(copt, "run_once", true);
    g_upscaler_api.sd_opt_set_string(copt, "diffusion_model_path", diffusion_path);
    g_upscaler_api.sd_opt_set_string(copt, "llm_path", llm_path);
    g_upscaler_api.sd_opt_set_string(copt, "vae_path", vae_path);

    void *sd_ctx = NULL;
    st = g_upscaler_api.sd_ctx_create(copt, &sd_ctx);
    g_upscaler_api.sd_opt_free(copt);
    if (st != SD_STATUS_OK || sd_ctx == NULL) {
        const char *m = g_upscaler_api.sd_get_last_error();
        copy_err(m ? m : "sd_ctx_create failed for SnapRef", err_buf, err_cap);
        g_upscaler_api.sd_opt_free(opt);
        return st != 0 ? st : -37;
    }

    SeedVr2AllowCtx allow;
    memset(&allow, 0, sizeof(allow));
    normalize_allow_path(diffusion_path, allow.paths[0], MAX_PATH);
    normalize_allow_path(llm_path, allow.paths[1], MAX_PATH);
    normalize_allow_path(vae_path, allow.paths[2], MAX_PATH);
    normalize_allow_path(snapref_path, allow.paths[3], MAX_PATH);
    g_upscaler_api.sd_ctx_set_file_access_callback(sd_ctx, c_seedvr2_allow_file, &allow);

    void *result = NULL;
    st = g_upscaler_api.sd_generate_image(sd_ctx, opt, &result);
    g_upscaler_api.sd_opt_free(opt);
    g_upscaler_api.sd_ctx_free(sd_ctx);

    if (st != SD_STATUS_OK || result == NULL) {
        if (result) g_upscaler_api.sd_result_free(result);
        const char *m = g_upscaler_api.sd_get_last_error();
        copy_err(m ? m : "sd_generate_image SnapRef failed", err_buf, err_cap);
        return st != 0 ? st : -38;
    }
    if (g_upscaler_api.sd_result_get_image_count(result) < 1) {
        g_upscaler_api.sd_result_free(result);
        copy_err("SnapRef returned 0 images", err_buf, err_cap);
        return -39;
    }
    const void *img = g_upscaler_api.sd_result_get_image(result, 0);
    uint32_t rw = (uint32_t)g_upscaler_api.sd_tensor_dim(img, 1);
    uint32_t rh = (uint32_t)g_upscaler_api.sd_tensor_dim(img, 2);
    size_t rbytes = g_upscaler_api.sd_tensor_byte_size(img);
    const void *rdata = g_upscaler_api.sd_tensor_data(img);
    if (rdata == NULL || rbytes != (size_t)rw * (size_t)rh * 3u || (uint64_t)rbytes > out_cap) {
        g_upscaler_api.sd_result_free(result);
        copy_err("SnapRef output buffer mismatch", err_buf, err_cap);
        return -40;
    }
    memcpy(out_rgb, rdata, rbytes);
    g_upscaler_api.sd_result_free(result);

    QueryPerformanceCounter(&t1);
    if (out_w) *out_w = rw;
    if (out_h) *out_h = rh;
    if (out_ms && freq.QuadPart > 0) {
        *out_ms = (uint64_t)(((t1.QuadPart - t0.QuadPart) * 1000LL) / freq.QuadPart);
    }
    return 0;
}

#else

int32_t huiyu_sd_probe_capabilities(const char *a, uint32_t *b) { (void)a; if (b) *b = 0; return 0; }
int32_t huiyu_sd_seedvr2_dgl(const char *a, const char *b, const char *c, const char *d, const char *e, const char *f, int32_t g, int32_t h, int32_t i, int32_t j, int64_t k, int32_t l, uint64_t *m, uint8_t *n, int32_t o) { (void)a;(void)b;(void)c;(void)d;(void)e;(void)f;(void)g;(void)h;(void)i;(void)j;(void)k;(void)l;(void)n;(void)o; if(m)*m=0; return -1; }
int32_t huiyu_sd_snapref_run(const char *a, const char *b, const char *c, const char *d, const char *e, const char *f, const char *g, double h, double i, const char *j, const char *k, int32_t l, int32_t m, int32_t n, double o, double p, int64_t q, const uint8_t *r, uint32_t s, uint32_t t, const uint8_t *u, uint32_t v, uint32_t w, int32_t x, uint8_t *y, uint64_t z, uint32_t *aa, uint32_t *ab, uint64_t *ac, uint8_t *ad, int32_t ae) { (void)a;(void)b;(void)c;(void)d;(void)e;(void)f;(void)g;(void)h;(void)i;(void)j;(void)k;(void)l;(void)m;(void)n;(void)o;(void)p;(void)q;(void)r;(void)s;(void)t;(void)u;(void)v;(void)w;(void)x;(void)y;(void)z;(void)ad;(void)ae; if(aa)*aa=0; if(ab)*ab=0; if(ac)*ac=0; return -1; }

int32_t huiyu_sd_upscaler_open(const char *a, const char *b, const char *c, int32_t d, int32_t e, uint64_t *f, int32_t *g, uint8_t *h, int32_t i) { (void)a;(void)b;(void)c;(void)d;(void)e;(void)h;(void)i; if(f)*f=0; if(g)*g=0; return -1; }
int32_t huiyu_sd_upscaler_run(uint64_t a, const uint8_t *b, uint32_t c, uint32_t d, uint8_t *e, uint64_t f, uint32_t *g, uint32_t *h, uint64_t *i, uint8_t *j, int32_t k) { (void)a;(void)b;(void)c;(void)d;(void)e;(void)f;(void)j;(void)k; if(g)*g=0; if(h)*h=0; if(i)*i=0; return -1; }
int32_t huiyu_sd_upscaler_close(uint64_t a) { (void)a; return 0; }
int32_t huiyu_sd_upscaler_async_evict(void) { return 0; }
int32_t huiyu_sd_upscaler_async_start(const char *a, const char *b, const char *c, int32_t d, int32_t e, const uint8_t *f, uint32_t g, uint32_t h, uint32_t i, uint32_t j, uint64_t *k, uint8_t *l, int32_t m) { (void)a;(void)b;(void)c;(void)d;(void)e;(void)f;(void)g;(void)h;(void)i;(void)j;(void)l;(void)m; if(k)*k=0; return -1; }
int32_t huiyu_sd_upscaler_async_poll(uint64_t a, uint64_t *b, uint8_t *c, int32_t d) { (void)a;(void)b;(void)c;(void)d; return -1; }
int32_t huiyu_sd_upscaler_async_take_png(uint64_t a, uint8_t *b, uint64_t c, uint64_t *d) { (void)a;(void)b;(void)c; if(d)*d=0; return -1; }
int32_t huiyu_sd_upscaler_async_take_rgb(uint64_t a, uint8_t *b, uint64_t c, uint64_t *d) { (void)a;(void)b;(void)c; if(d)*d=0; return -1; }
void huiyu_sd_upscaler_async_close(uint64_t a) { (void)a; }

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
int32_t huiyu_sd_ctx_open(const char *a, const char *b, const char *c, const char *d, const char *e, const char *f, const char *g, const char *h, const char *i, const char *j, const char *k, const char *l, const char *m, const char *n, const char *o, int32_t p, int32_t q, int32_t r, int32_t s, const char *t, uint64_t *u, uint8_t *v, int32_t w) { (void)a;(void)b;(void)c;(void)d;(void)e;(void)f;(void)g;(void)h;(void)i;(void)j;(void)k;(void)l;(void)m;(void)n;(void)o;(void)p;(void)q;(void)r;(void)s;(void)t;(void)v;(void)w; if(u)*u=0; return -1; }
int32_t huiyu_sd_ctx_close(uint64_t a) { (void)a; return 0; }
int32_t huiyu_sd_generate_to_shm(uint64_t a, uint64_t b, uint64_t c, int32_t d, int32_t e, int32_t f, double g, double g2, int32_t h0, double h, double h2, int64_t i, const char *j, const char *k, const char *l, const char *m, const float *n, int32_t o, int32_t o1, int32_t o2, int32_t o3, int32_t v0, int32_t v1, int32_t v2, double v3, const char *c0, double c1, int32_t c2, int32_t c3, double c4, double c5, const char *o4, uint64_t *p, uint8_t *q, int32_t r, int32_t *s) { (void)a;(void)b;(void)c;(void)d;(void)e;(void)f;(void)g;(void)g2;(void)h0;(void)h;(void)h2;(void)i;(void)j;(void)k;(void)l;(void)m;(void)n;(void)o;(void)o1;(void)o2;(void)o3;(void)v0;(void)v1;(void)v2;(void)v3;(void)c0;(void)c1;(void)c2;(void)c3;(void)c4;(void)c5;(void)o4;(void)q;(void)r; if(p)memset(p,0,48); if(s)*s=0; return -1; }
int32_t huiyu_sd_async_create(const char *a, uint64_t b, uint64_t *c) { (void)a;(void)b; if(c)*c=0; return -1; }
int32_t huiyu_sd_async_submit(uint64_t a, int32_t b, int32_t c, int32_t d, int32_t e, const char *f, const uint8_t *g, uint64_t h, const uint8_t *i, uint64_t j, uint64_t *k) { (void)a;(void)b;(void)c;(void)d;(void)e;(void)f;(void)g;(void)h;(void)i;(void)j; if(k)*k=0; return -1; }
int32_t huiyu_sd_async_cancel(uint64_t a, uint64_t b) { (void)a;(void)b; return -1; }
int32_t huiyu_sd_async_poll(uint64_t a, uint64_t b, uint64_t *c, uint8_t *d, int32_t e, int32_t *f) { (void)a;(void)b;(void)d;(void)e; if(c)memset(c,0,104); if(f)*f=0; return -1; }
int32_t huiyu_sd_async_read_pixels(uint64_t a, uint64_t b, uint8_t *c, uint64_t d) { (void)a;(void)b;(void)c;(void)d; return -1; }
int32_t huiyu_sd_async_read_preview(uint64_t a, uint64_t b, uint8_t *c, uint64_t d) { (void)a;(void)b;(void)c;(void)d; return -1; }
int32_t huiyu_sd_async_wait_done(uint64_t a, uint32_t b) { (void)a;(void)b; return -1; }
uint32_t huiyu_sd_async_worker_pid(uint64_t a) { (void)a; return 0; }
int32_t huiyu_sd_async_close(uint64_t a) { (void)a; return 0; }
int32_t huiyu_sd_rcas_rgb8(const uint8_t *a, uint8_t *b, uint32_t c, uint32_t d, uint32_t e, float f) { (void)a;(void)b;(void)c;(void)d;(void)e;(void)f; return -1; }
int32_t huiyu_sd_resize_lanczos3_rgb8(const uint8_t *a, uint32_t b, uint32_t c, uint8_t *d, uint32_t e, uint32_t f) { (void)a;(void)b;(void)c;(void)d;(void)e;(void)f; return -1; }
int32_t huiyu_sd_kandinsky_color_fix_rgb8(const uint8_t *a, const uint8_t *b, uint32_t c, uint32_t d, uint8_t *e, uint32_t f, uint32_t g) { (void)a;(void)b;(void)c;(void)d;(void)e;(void)f;(void)g; return -1; }
int32_t huiyu_sd_png_unfilter_rgb8(const uint8_t *a, uint32_t b, uint32_t c, uint32_t d, uint8_t *e) { (void)a;(void)b;(void)c;(void)d;(void)e; return -1; }
int32_t huiyu_sd_resize_lanczos3_gray8(const uint8_t *a, uint32_t b, uint32_t c, uint8_t *d, uint32_t e, uint32_t f) { (void)a;(void)b;(void)c;(void)d;(void)e;(void)f; return -1; }
int32_t huiyu_sd_resize_nearest_gray8(const uint8_t *a, uint32_t b, uint32_t c, uint8_t *d, uint32_t e, uint32_t f) { (void)a;(void)b;(void)c;(void)d;(void)e;(void)f; return -1; }
int32_t huiyu_sd_fit_canvas_rgb8(const uint8_t *a, uint32_t b, uint32_t c, uint8_t *d, uint32_t e, uint32_t f) { (void)a;(void)b;(void)c;(void)d;(void)e;(void)f; return -1; }
int32_t huiyu_sd_dilate_mask_gray8(const uint8_t *a, uint8_t *b, uint32_t c, uint32_t d, uint32_t e) { (void)a;(void)b;(void)c;(void)d;(void)e; return -1; }
int32_t huiyu_sd_prepare_manual_mask_gray8(const uint8_t *a, uint32_t b, uint32_t c, uint32_t d, uint32_t e, uint32_t f, uint8_t *g) { (void)a;(void)b;(void)c;(void)d;(void)e;(void)f;(void)g; return -1; }
int32_t huiyu_sd_composite_inpaint_rgb8(const uint8_t *a, const uint8_t *b, const uint8_t *c, uint32_t d, uint32_t e, uint8_t *f) { (void)a;(void)b;(void)c;(void)d;(void)e;(void)f; return -1; }

#endif

/* =========================================================================
 * Self-contained Baseline JPEG (SOF0, 4:4:4 YCbCr, Annex K Huffman) encoder
 * using fast AAN 2D DCT (AVX2 single-transpose + scalar fallback), folded
 * inverse quantization, clz bit-length, and 64-bit SWAR bit writer.
 * ========================================================================= */
#if defined(_WIN32) && (defined(_M_X64) || defined(__x86_64__))
#define HUIYU_JPG_HAS_AVX2 1
#elif !defined(_WIN32) && defined(__x86_64__) && (defined(__clang__) || defined(__GNUC__))
#include <immintrin.h>
#define HUIYU_JPG_HAS_AVX2 1
#ifndef HUIYU_TARGET_AVX2
#define HUIYU_TARGET_AVX2 __attribute__((target("avx2")))
static int huiyu_cpu_has_avx2(void) { return __builtin_cpu_supports("avx2") ? 1 : 0; }
#endif
#else
#define HUIYU_JPG_HAS_AVX2 0
#endif

typedef struct {
    uint8_t *buf;
    uint64_t cap;
    uint64_t len;
    int overflow;
    uint64_t bit_buf;
    int bit_cnt;
} huiyu_jpg_writer;

static inline void jpg_put_byte(huiyu_jpg_writer *w, uint8_t b) {
    if (w->len < w->cap) w->buf[w->len++] = b;
    else w->overflow = 1;
}

static inline void jpg_put_u16(huiyu_jpg_writer *w, uint16_t v) {
    jpg_put_byte(w, (uint8_t)(v >> 8));
    jpg_put_byte(w, (uint8_t)(v & 0xFF));
}

static inline void jpg_flush_word32(huiyu_jpg_writer *w, uint32_t word) {
    uint32_t inv = ~word;
    if (((inv - 0x01010101u) & ~inv & 0x80808080u) == 0u && w->len + 4u <= w->cap) {
        uint8_t *p = w->buf + w->len;
        p[0] = (uint8_t)(word >> 24);
        p[1] = (uint8_t)(word >> 16);
        p[2] = (uint8_t)(word >> 8);
        p[3] = (uint8_t)(word);
        w->len += 4u;
    } else {
        for (int shift = 24; shift >= 0; shift -= 8) {
            uint8_t b = (uint8_t)((word >> shift) & 0xFFu);
            jpg_put_byte(w, b);
            if (b == 0xFFu) jpg_put_byte(w, 0x00u);
        }
    }
}

static inline void jpg_put_bits(huiyu_jpg_writer *w, uint64_t bits, int count) {
    w->bit_buf = (w->bit_buf << count) | (bits & ((1ULL << count) - 1ULL));
    w->bit_cnt += count;
    if (w->bit_cnt >= 32) {
        w->bit_cnt -= 32;
        uint32_t word = (uint32_t)(w->bit_buf >> w->bit_cnt);
        jpg_flush_word32(w, word);
    }
}

static void jpg_flush_bits(huiyu_jpg_writer *w) {
    while (w->bit_cnt >= 8) {
        w->bit_cnt -= 8;
        uint8_t byte = (uint8_t)((w->bit_buf >> w->bit_cnt) & 0xFFu);
        jpg_put_byte(w, byte);
        if (byte == 0xFFu) jpg_put_byte(w, 0x00u);
    }
    if (w->bit_cnt > 0) {
        int pad = 8 - w->bit_cnt;
        uint8_t byte = (uint8_t)(((w->bit_buf << pad) | ((1ULL << pad) - 1ULL)) & 0xFFu);
        w->bit_cnt = 0;
        jpg_put_byte(w, byte);
        if (byte == 0xFFu) jpg_put_byte(w, 0x00u);
    }
}

static inline int jpg_bit_len(uint32_t v) {
    if (v == 0u) return 0;
#if defined(_MSC_VER) && !defined(__clang__)
    unsigned long idx = 0;
    _BitScanReverse(&idx, v);
    return (int)idx + 1;
#else
    return 32 - __builtin_clz(v);
#endif
}

static inline uint32_t jpg_ctz64(uint64_t x) {
#if defined(_MSC_VER) && !defined(__clang__)
    unsigned long idx = 0;
    _BitScanForward64(&idx, x);
    return (uint32_t)idx;
#else
    return (uint32_t)__builtin_ctzll(x);
#endif
}

static inline uint64_t jpg_bswap64(uint64_t x) {
#if defined(_MSC_VER) && !defined(__clang__)
    return _byteswap_uint64(x);
#else
    return __builtin_bswap64(x);
#endif
}

// Transposed zigzag indices: JPG_ZIGZAG_T[i] = (zigzag[i] & 7) * 8 + (zigzag[i] >> 3)
static const uint8_t JPG_ZIGZAG_T[64] = {
     0,  8,  1,  2,  9, 16, 24, 17,
    10,  3,  4, 11, 18, 25, 32, 40,
    33, 26, 19, 12,  5,  6, 13, 20,
    27, 34, 41, 48, 56, 49, 42, 35,
    28, 21, 14,  7, 15, 22, 29, 36,
    43, 50, 57, 58, 51, 44, 37, 30,
    23, 31, 38, 45, 52, 59, 60, 53,
    46, 39, 47, 54, 61, 62, 55, 63
};

static const uint8_t JPG_DC_LUM_BITS[16] = {0,1,5,1,1,1,1,1,1,0,0,0,0,0,0,0};
static const uint8_t JPG_DC_LUM_VALS[12] = {0,1,2,3,4,5,6,7,8,9,10,11};
static const uint8_t JPG_DC_CHR_BITS[16] = {0,3,1,1,1,1,1,1,1,1,1,0,0,0,0,0};
static const uint8_t JPG_DC_CHR_VALS[12] = {0,1,2,3,4,5,6,7,8,9,10,11};
static const uint8_t JPG_AC_LUM_BITS[16] = {0,2,1,3,3,2,4,3,5,5,4,4,0,0,1,125};
static const uint8_t JPG_AC_LUM_VALS[162] = {
    0x01,0x02,0x03,0x00,0x04,0x11,0x05,0x12,0x21,0x31,0x41,0x06,0x13,0x51,0x61,0x07,
    0x22,0x71,0x14,0x32,0x81,0x91,0xa1,0x08,0x23,0x42,0xb1,0xc1,0x15,0x52,0xd1,0xf0,
    0x24,0x33,0x62,0x72,0x82,0x09,0x0a,0x16,0x17,0x18,0x19,0x1a,0x25,0x26,0x27,0x28,
    0x29,0x2a,0x34,0x35,0x36,0x37,0x38,0x39,0x3a,0x43,0x44,0x45,0x46,0x47,0x48,0x49,
    0x4a,0x53,0x54,0x55,0x56,0x57,0x58,0x59,0x5a,0x63,0x64,0x65,0x66,0x67,0x68,0x69,
    0x6a,0x73,0x74,0x75,0x76,0x77,0x78,0x79,0x7a,0x83,0x84,0x85,0x86,0x87,0x88,0x89,
    0x8a,0x92,0x93,0x94,0x95,0x96,0x97,0x98,0x99,0x9a,0xa2,0xa3,0xa4,0xa5,0xa6,0xa7,
    0xa8,0xa9,0xaa,0xb2,0xb3,0xb4,0xb5,0xb6,0xb7,0xb8,0xb9,0xba,0xc2,0xc3,0xc4,0xc5,
    0xc6,0xc7,0xc8,0xc9,0xca,0xd2,0xd3,0xd4,0xd5,0xd6,0xd7,0xd8,0xd9,0xda,0xe1,0xe2,
    0xe3,0xe4,0xe5,0xe6,0xe7,0xe8,0xe9,0xea,0xf1,0xf2,0xf3,0xf4,0xf5,0xf6,0xf7,0xf8,
    0xf9,0xfa
};
static const uint8_t JPG_AC_CHR_BITS[16] = {0,2,1,2,4,4,3,4,7,5,4,4,0,1,2,119};
static const uint8_t JPG_AC_CHR_VALS[162] = {
    0x00,0x01,0x02,0x03,0x11,0x04,0x05,0x21,0x31,0x06,0x12,0x41,0x51,0x07,0x61,0x71,
    0x13,0x22,0x32,0x81,0x08,0x14,0x42,0x91,0xa1,0xb1,0xc1,0x09,0x23,0x33,0x52,0xf0,
    0x15,0x62,0x72,0xd1,0x0a,0x16,0x24,0x34,0xe1,0x25,0xf1,0x17,0x18,0x19,0x1a,0x26,
    0x27,0x28,0x29,0x2a,0x35,0x36,0x37,0x38,0x39,0x3a,0x43,0x44,0x45,0x46,0x47,0x48,
    0x49,0x4a,0x53,0x54,0x55,0x56,0x57,0x58,0x59,0x5a,0x63,0x64,0x65,0x66,0x67,0x68,
    0x69,0x6a,0x73,0x74,0x75,0x76,0x77,0x78,0x79,0x7a,0x82,0x83,0x84,0x85,0x86,0x87,
    0x88,0x89,0x8a,0x92,0x93,0x94,0x95,0x96,0x97,0x98,0x99,0x9a,0xa2,0xa3,0xa4,0xa5,
    0xa6,0xa7,0xa8,0xa9,0xaa,0xb2,0xb3,0xb4,0xb5,0xb6,0xb7,0xb8,0xb9,0xba,0xc2,0xc3,
    0xc4,0xc5,0xc6,0xc7,0xc8,0xc9,0xca,0xd2,0xd3,0xd4,0xd5,0xd6,0xd7,0xd8,0xd9,0xda,
    0xe2,0xe3,0xe4,0xe5,0xe6,0xe7,0xe8,0xe9,0xea,0xf2,0xf3,0xf4,0xf5,0xf6,0xf7,0xf8,
    0xf9,0xfa
};

// Packed Huffman tables: entry = (code << 8) | len
static uint32_t g_jpg_dc_lum[256];
static uint32_t g_jpg_ac_lum[256];
static uint32_t g_jpg_dc_chr[256];
static uint32_t g_jpg_ac_chr[256];
// Packed value LUT for v in [-2047..2047] (idx = v + 2048): (val_bits << 8) | cat
static uint32_t g_jpg_val_lut[4096];
// AVX2 vpshufb permutation masks from transposed u*8+v nonzero bytes to zigzag order
#if defined(_MSC_VER)
__declspec(align(32)) static int8_t g_jpg_zz_shuf[8][32];
#else
static int8_t g_jpg_zz_shuf[8][32] __attribute__((aligned(32)));
#endif

static void jpg_build_huff_packed(const uint8_t bits[16], const uint8_t *vals, uint32_t table[256]) {
    memset(table, 0, sizeof(uint32_t) * 256);
    uint32_t code = 0;
    int idx = 0;
    for (int len = 1; len <= 16; len++) {
        for (int i = 0; i < bits[len - 1]; i++) {
            uint8_t sym = vals[idx++];
            table[sym] = (code << 8u) | (uint32_t)len;
            code++;
        }
        code <<= 1;
    }
}

static void jpg_init_tables_impl(void) {
    jpg_build_huff_packed(JPG_DC_LUM_BITS, JPG_DC_LUM_VALS, g_jpg_dc_lum);
    jpg_build_huff_packed(JPG_AC_LUM_BITS, JPG_AC_LUM_VALS, g_jpg_ac_lum);
    jpg_build_huff_packed(JPG_DC_CHR_BITS, JPG_DC_CHR_VALS, g_jpg_dc_chr);
    jpg_build_huff_packed(JPG_AC_CHR_BITS, JPG_AC_CHR_VALS, g_jpg_ac_chr);
    memset(g_jpg_val_lut, 0, sizeof(g_jpg_val_lut));
    for (int v = -2047; v <= 2047; ++v) {
        if (v == 0) {
            g_jpg_val_lut[v + 2048] = 0u;
        } else {
            uint32_t av = (uint32_t)(v < 0 ? -v : v);
            uint32_t cat = (uint32_t)jpg_bit_len(av);
            uint32_t val = (uint32_t)(v < 0 ? (v + ((1 << cat) - 1)) : v);
            g_jpg_val_lut[v + 2048] = (val << 8u) | cat;
        }
    }
    for (int i = 0; i < 64; ++i) {
        int idx = (int)JPG_ZIGZAG_T[i];
        int half = i >> 5;
        int pos = i & 31;
        int src_blk = idx >> 4;
        int src_off = idx & 15;
        for (int b = 0; b < 4; ++b) {
            g_jpg_zz_shuf[half * 4 + b][pos] = (b == src_blk) ? (int8_t)src_off : (int8_t)-1;
        }
    }
}

#ifdef _WIN32
static INIT_ONCE g_jpg_tables_once = INIT_ONCE_STATIC_INIT;
static BOOL CALLBACK jpg_tables_init_cb(PINIT_ONCE once, PVOID param, PVOID *ctx) {
    (void)once; (void)param; (void)ctx;
    jpg_init_tables_impl();
    return TRUE;
}
static inline void jpg_ensure_tables(void) {
    InitOnceExecuteOnce(&g_jpg_tables_once, jpg_tables_init_cb, NULL, NULL);
}
#else
static volatile int g_jpg_tables_state = 0;
static inline void jpg_ensure_tables(void) {
    if (__atomic_load_n(&g_jpg_tables_state, __ATOMIC_ACQUIRE) == 2) return;
    int expected = 0;
    if (__atomic_compare_exchange_n(&g_jpg_tables_state, &expected, 1, 0, __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE)) {
        jpg_init_tables_impl();
        __atomic_store_n(&g_jpg_tables_state, 2, __ATOMIC_RELEASE);
    } else {
        while (__atomic_load_n(&g_jpg_tables_state, __ATOMIC_ACQUIRE) != 2) {}
    }
}
#endif

static void jpg_write_dht(huiyu_jpg_writer *w, uint8_t tc_th, const uint8_t bits[16], const uint8_t *vals, int nvals) {
    jpg_put_byte(w, 0xFF); jpg_put_byte(w, 0xC4);
    jpg_put_u16(w, (uint16_t)(2 + 1 + 16 + nvals));
    jpg_put_byte(w, tc_th);
    for (int i = 0; i < 16; i++) jpg_put_byte(w, bits[i]);
    for (int i = 0; i < nvals; i++) jpg_put_byte(w, vals[i]);
}

static inline void jpg_aan_1d_scalar(
    float d0, float d1, float d2, float d3,
    float d4, float d5, float d6, float d7,
    float *o0, float *o1, float *o2, float *o3,
    float *o4, float *o5, float *o6, float *o7
) {
    float tmp0 = d0 + d7, tmp7 = d0 - d7;
    float tmp1 = d1 + d6, tmp6 = d1 - d6;
    float tmp2 = d2 + d5, tmp5 = d2 - d5;
    float tmp3 = d3 + d4, tmp4 = d3 - d4;

    float tmp10 = tmp0 + tmp3, tmp13 = tmp0 - tmp3;
    float tmp11 = tmp1 + tmp2, tmp12 = tmp1 - tmp2;
    *o0 = tmp10 + tmp11;
    *o4 = tmp10 - tmp11;
    float z1 = (tmp12 + tmp13) * 0.707106781f;
    *o2 = tmp13 + z1;
    *o6 = tmp13 - z1;

    float a10 = tmp4 + tmp5;
    float a11 = tmp5 + tmp6;
    float a12 = tmp6 + tmp7;
    float z5 = (a10 - a12) * 0.382683433f;
    float z2 = 0.541196100f * a10 + z5;
    float z4 = 1.306562965f * a12 + z5;
    float z3 = a11 * 0.707106781f;
    float z11 = tmp7 + z3;
    float z13 = tmp7 - z3;
    *o5 = z13 + z2;
    *o3 = z13 - z2;
    *o1 = z11 + z4;
    *o7 = z11 - z4;
}

static uint64_t jpg_aan_dct_quant_scalar(const float block[64], const float inv_q_t[64], int16_t qt[64]) {
    float tmp[64];
    for (int y = 0; y < 8; y++) {
        const float *r = block + y * 8;
        float *o = tmp + y * 8;
        jpg_aan_1d_scalar(r[0], r[1], r[2], r[3], r[4], r[5], r[6], r[7],
                          &o[0], &o[1], &o[2], &o[3], &o[4], &o[5], &o[6], &o[7]);
    }
    for (int u = 0; u < 8; u++) {
        float c0, c1, c2, c3, c4, c5, c6, c7;
        jpg_aan_1d_scalar(tmp[0 * 8 + u], tmp[1 * 8 + u], tmp[2 * 8 + u], tmp[3 * 8 + u],
                          tmp[4 * 8 + u], tmp[5 * 8 + u], tmp[6 * 8 + u], tmp[7 * 8 + u],
                          &c0, &c1, &c2, &c3, &c4, &c5, &c6, &c7);
        const float *iq = inv_q_t + u * 8;
        int16_t *oz = qt + u * 8;
        oz[0] = (int16_t)lrintf(c0 * iq[0]);
        oz[1] = (int16_t)lrintf(c1 * iq[1]);
        oz[2] = (int16_t)lrintf(c2 * iq[2]);
        oz[3] = (int16_t)lrintf(c3 * iq[3]);
        oz[4] = (int16_t)lrintf(c4 * iq[4]);
        oz[5] = (int16_t)lrintf(c5 * iq[5]);
        oz[6] = (int16_t)lrintf(c6 * iq[6]);
        oz[7] = (int16_t)lrintf(c7 * iq[7]);
    }
    uint64_t nz_zz = 0ULL;
    for (int i = 1; i < 64; ++i) {
        if (qt[JPG_ZIGZAG_T[i]] != 0) nz_zz |= (1ULL << i);
    }
    return nz_zz;
}

#if HUIYU_JPG_HAS_AVX2
#define HUIYU_JPG_AAN8_AVX2(r0, r1, r2, r3, r4, r5, r6, r7) do { \
    __m256 _tmp0 = _mm256_add_ps((r0), (r7)); \
    __m256 _tmp7 = _mm256_sub_ps((r0), (r7)); \
    __m256 _tmp1 = _mm256_add_ps((r1), (r6)); \
    __m256 _tmp6 = _mm256_sub_ps((r1), (r6)); \
    __m256 _tmp2 = _mm256_add_ps((r2), (r5)); \
    __m256 _tmp5 = _mm256_sub_ps((r2), (r5)); \
    __m256 _tmp3 = _mm256_add_ps((r3), (r4)); \
    __m256 _tmp4 = _mm256_sub_ps((r3), (r4)); \
    __m256 _tmp10 = _mm256_add_ps(_tmp0, _tmp3); \
    __m256 _tmp13 = _mm256_sub_ps(_tmp0, _tmp3); \
    __m256 _tmp11 = _mm256_add_ps(_tmp1, _tmp2); \
    __m256 _tmp12 = _mm256_sub_ps(_tmp1, _tmp2); \
    (r0) = _mm256_add_ps(_tmp10, _tmp11); \
    (r4) = _mm256_sub_ps(_tmp10, _tmp11); \
    __m256 _z1 = _mm256_mul_ps(_mm256_add_ps(_tmp12, _tmp13), c_707); \
    (r2) = _mm256_add_ps(_tmp13, _z1); \
    (r6) = _mm256_sub_ps(_tmp13, _z1); \
    __m256 _a10 = _mm256_add_ps(_tmp4, _tmp5); \
    __m256 _a11 = _mm256_add_ps(_tmp5, _tmp6); \
    __m256 _a12 = _mm256_add_ps(_tmp6, _tmp7); \
    __m256 _z5 = _mm256_mul_ps(_mm256_sub_ps(_a10, _a12), c_382); \
    __m256 _z2 = _mm256_add_ps(_mm256_mul_ps(_a10, c_541), _z5); \
    __m256 _z4 = _mm256_add_ps(_mm256_mul_ps(_a12, c_1306), _z5); \
    __m256 _z3 = _mm256_mul_ps(_a11, c_707); \
    __m256 _z11 = _mm256_add_ps(_tmp7, _z3); \
    __m256 _z13 = _mm256_sub_ps(_tmp7, _z3); \
    (r5) = _mm256_add_ps(_z13, _z2); \
    (r3) = _mm256_sub_ps(_z13, _z2); \
    (r1) = _mm256_add_ps(_z11, _z4); \
    (r7) = _mm256_sub_ps(_z11, _z4); \
} while (0)

static HUIYU_TARGET_AVX2 uint64_t jpg_aan_dct_quant_avx2(
    const float block[64],
    const float inv_q_t[64],
    int16_t qt[64]
) {
    const __m256 c_707 = _mm256_set1_ps(0.707106781f);
    const __m256 c_382 = _mm256_set1_ps(0.382683433f);
    const __m256 c_541 = _mm256_set1_ps(0.541196100f);
    const __m256 c_1306 = _mm256_set1_ps(1.306562965f);

    __m256 r0 = _mm256_loadu_ps(block + 0);
    __m256 r1 = _mm256_loadu_ps(block + 8);
    __m256 r2 = _mm256_loadu_ps(block + 16);
    __m256 r3 = _mm256_loadu_ps(block + 24);
    __m256 r4 = _mm256_loadu_ps(block + 32);
    __m256 r5 = _mm256_loadu_ps(block + 40);
    __m256 r6 = _mm256_loadu_ps(block + 48);
    __m256 r7 = _mm256_loadu_ps(block + 56);

    // 1. Vertical 1D AAN across all 8 columns simultaneously
    HUIYU_JPG_AAN8_AVX2(r0, r1, r2, r3, r4, r5, r6, r7);

    // 2. Single 8x8 in-register transpose
    __m256 t0 = _mm256_unpacklo_ps(r0, r1);
    __m256 t1 = _mm256_unpackhi_ps(r0, r1);
    __m256 t2 = _mm256_unpacklo_ps(r2, r3);
    __m256 t3 = _mm256_unpackhi_ps(r2, r3);
    __m256 t4 = _mm256_unpacklo_ps(r4, r5);
    __m256 t5 = _mm256_unpackhi_ps(r4, r5);
    __m256 t6 = _mm256_unpacklo_ps(r6, r7);
    __m256 t7 = _mm256_unpackhi_ps(r6, r7);

    __m256 s0 = _mm256_shuffle_ps(t0, t2, _MM_SHUFFLE(1, 0, 1, 0));
    __m256 s1 = _mm256_shuffle_ps(t0, t2, _MM_SHUFFLE(3, 2, 3, 2));
    __m256 s2 = _mm256_shuffle_ps(t1, t3, _MM_SHUFFLE(1, 0, 1, 0));
    __m256 s3 = _mm256_shuffle_ps(t1, t3, _MM_SHUFFLE(3, 2, 3, 2));
    __m256 s4 = _mm256_shuffle_ps(t4, t6, _MM_SHUFFLE(1, 0, 1, 0));
    __m256 s5 = _mm256_shuffle_ps(t4, t6, _MM_SHUFFLE(3, 2, 3, 2));
    __m256 s6 = _mm256_shuffle_ps(t5, t7, _MM_SHUFFLE(1, 0, 1, 0));
    __m256 s7 = _mm256_shuffle_ps(t5, t7, _MM_SHUFFLE(3, 2, 3, 2));

    r0 = _mm256_permute2f128_ps(s0, s4, 0x20);
    r1 = _mm256_permute2f128_ps(s1, s5, 0x20);
    r2 = _mm256_permute2f128_ps(s2, s6, 0x20);
    r3 = _mm256_permute2f128_ps(s3, s7, 0x20);
    r4 = _mm256_permute2f128_ps(s0, s4, 0x31);
    r5 = _mm256_permute2f128_ps(s1, s5, 0x31);
    r6 = _mm256_permute2f128_ps(s2, s6, 0x31);
    r7 = _mm256_permute2f128_ps(s3, s7, 0x31);

    // 3. Horizontal 1D AAN across all 8 rows simultaneously (output is transposed: u*8 + v)
    HUIYU_JPG_AAN8_AVX2(r0, r1, r2, r3, r4, r5, r6, r7);

    // 4. Quantize -> int32 -> contiguous int16 qt[64] + exact zigzag nonzero bitmask
    __m256i q0 = _mm256_cvtps_epi32(_mm256_mul_ps(r0, _mm256_loadu_ps(inv_q_t + 0)));
    __m256i q1 = _mm256_cvtps_epi32(_mm256_mul_ps(r1, _mm256_loadu_ps(inv_q_t + 8)));
    __m256i q2 = _mm256_cvtps_epi32(_mm256_mul_ps(r2, _mm256_loadu_ps(inv_q_t + 16)));
    __m256i q3 = _mm256_cvtps_epi32(_mm256_mul_ps(r3, _mm256_loadu_ps(inv_q_t + 24)));
    __m256i q4 = _mm256_cvtps_epi32(_mm256_mul_ps(r4, _mm256_loadu_ps(inv_q_t + 32)));
    __m256i q5 = _mm256_cvtps_epi32(_mm256_mul_ps(r5, _mm256_loadu_ps(inv_q_t + 40)));
    __m256i q6 = _mm256_cvtps_epi32(_mm256_mul_ps(r6, _mm256_loadu_ps(inv_q_t + 48)));
    __m256i q7 = _mm256_cvtps_epi32(_mm256_mul_ps(r7, _mm256_loadu_ps(inv_q_t + 56)));

    __m256i p0 = _mm256_permute4x64_epi64(_mm256_packs_epi32(q0, q1), 0xD8);
    __m256i p1 = _mm256_permute4x64_epi64(_mm256_packs_epi32(q2, q3), 0xD8);
    __m256i p2 = _mm256_permute4x64_epi64(_mm256_packs_epi32(q4, q5), 0xD8);
    __m256i p3 = _mm256_permute4x64_epi64(_mm256_packs_epi32(q6, q7), 0xD8);
    _mm256_storeu_si256((__m256i *)(qt + 0),  p0);
    _mm256_storeu_si256((__m256i *)(qt + 16), p1);
    _mm256_storeu_si256((__m256i *)(qt + 32), p2);
    _mm256_storeu_si256((__m256i *)(qt + 48), p3);

    __m256i z = _mm256_setzero_si256();
    __m256i z01 = _mm256_permute4x64_epi64(
        _mm256_packs_epi16(_mm256_cmpeq_epi16(p0, z), _mm256_cmpeq_epi16(p1, z)), 0xD8);
    __m256i z23 = _mm256_permute4x64_epi64(
        _mm256_packs_epi16(_mm256_cmpeq_epi16(p2, z), _mm256_cmpeq_epi16(p3, z)), 0xD8);

    uint32_t m01 = (uint32_t)~_mm256_movemask_epi8(z01);
    uint32_t m23 = (uint32_t)~_mm256_movemask_epi8(z23);
    if (((m01 & ~1u) | m23) == 0u) return 0ULL;

    __m256i ones = _mm256_cmpeq_epi8(z, z);
    __m256i nz01 = _mm256_xor_si256(z01, ones);
    __m256i nz23 = _mm256_xor_si256(z23, ones);
    __m256i b0 = _mm256_permute2x128_si256(nz01, nz01, 0x00);
    __m256i b1 = _mm256_permute2x128_si256(nz01, nz01, 0x11);
    __m256i b2 = _mm256_permute2x128_si256(nz23, nz23, 0x00);
    __m256i b3 = _mm256_permute2x128_si256(nz23, nz23, 0x11);

    __m256i out_lo = _mm256_or_si256(
        _mm256_or_si256(
            _mm256_shuffle_epi8(b0, _mm256_load_si256((const __m256i *)g_jpg_zz_shuf[0])),
            _mm256_shuffle_epi8(b1, _mm256_load_si256((const __m256i *)g_jpg_zz_shuf[1]))),
        _mm256_or_si256(
            _mm256_shuffle_epi8(b2, _mm256_load_si256((const __m256i *)g_jpg_zz_shuf[2])),
            _mm256_shuffle_epi8(b3, _mm256_load_si256((const __m256i *)g_jpg_zz_shuf[3]))));
    __m256i out_hi = _mm256_or_si256(
        _mm256_or_si256(
            _mm256_shuffle_epi8(b0, _mm256_load_si256((const __m256i *)g_jpg_zz_shuf[4])),
            _mm256_shuffle_epi8(b1, _mm256_load_si256((const __m256i *)g_jpg_zz_shuf[5]))),
        _mm256_or_si256(
            _mm256_shuffle_epi8(b2, _mm256_load_si256((const __m256i *)g_jpg_zz_shuf[6])),
            _mm256_shuffle_epi8(b3, _mm256_load_si256((const __m256i *)g_jpg_zz_shuf[7]))));

    uint64_t nz_zz = (uint64_t)(uint32_t)_mm256_movemask_epi8(out_lo)
        | ((uint64_t)(uint32_t)_mm256_movemask_epi8(out_hi) << 32u);
    return nz_zz & ~1ULL;
}
#undef HUIYU_JPG_AAN8_AVX2
#endif

// Branchless MSB-aligned 64-bit raw bit emitter (0 <= bcnt <= 7, 1 <= n <= 27)
#define HUIYU_JPG_PUT_RAW(out_p, bbuf_v, bcnt_v, bits_expr, n_expr) do { \
    uint32_t _n = (uint32_t)(n_expr); \
    (bbuf_v) |= ((uint64_t)(bits_expr)) << (64u - (bcnt_v) - _n); \
    (bcnt_v) += _n; \
    uint64_t _be = jpg_bswap64((bbuf_v)); \
    memcpy((out_p), &_be, 8u); \
    uint32_t _adv = (bcnt_v) >> 3u; \
    (out_p) += _adv; \
    (bbuf_v) <<= (_adv << 3u); \
    (bcnt_v) &= 7u; \
} while (0)

static inline void jpg_encode_block_raw(
    uint8_t **pout,
    uint64_t *pbbuf,
    uint32_t *pbcnt,
    const int16_t qt[64],
    uint64_t nz_zz,
    const uint32_t dc_huff[256],
    const uint32_t ac_huff[256],
    int *prev_dc
) {
    uint8_t *out = *pout;
    uint64_t bbuf = *pbbuf;
    uint32_t bcnt = *pbcnt;

    int dc = (int)qt[0];
    int diff = dc - *prev_dc;
    *prev_dc = dc;
    if (diff == 0) {
        uint32_t he = dc_huff[0];
        HUIYU_JPG_PUT_RAW(out, bbuf, bcnt, he >> 8u, he & 0xFFu);
    } else if ((unsigned)(diff + 2047) <= 4094u) {
        uint32_t ve = g_jpg_val_lut[diff + 2048];
        uint32_t cat = ve & 0xFFu;
        uint32_t he = dc_huff[cat];
        uint64_t combined = ((uint64_t)(he >> 8u) << cat) | (uint64_t)(ve >> 8u);
        HUIYU_JPG_PUT_RAW(out, bbuf, bcnt, combined, (he & 0xFFu) + cat);
    } else {
        uint32_t abs_d = (uint32_t)(diff < 0 ? -diff : diff);
        uint32_t cat = (uint32_t)jpg_bit_len(abs_d);
        uint32_t val = (uint32_t)(diff < 0 ? (diff + ((1 << cat) - 1)) : diff);
        uint32_t he = dc_huff[cat];
        uint64_t combined = ((uint64_t)(he >> 8u) << cat) | (uint64_t)val;
        HUIYU_JPG_PUT_RAW(out, bbuf, bcnt, combined, (he & 0xFFu) + cat);
    }

    uint64_t mask = nz_zz & ~1ULL;
    if (mask == 0ULL) {
        uint32_t eob = ac_huff[0x00];
        HUIYU_JPG_PUT_RAW(out, bbuf, bcnt, eob >> 8u, eob & 0xFFu);
        *pout = out;
        *pbbuf = bbuf;
        *pbcnt = bcnt;
        return;
    }

    uint32_t zrl_e = ac_huff[0xF0];
    uint32_t zrl_code = zrl_e >> 8u;
    uint32_t zrl_len = zrl_e & 0xFFu;
    int prev_pos = 0;
    while (mask) {
        int pos = (int)jpg_ctz64(mask);
        mask &= mask - 1ULL;
        int zero_run = pos - prev_pos - 1;
        prev_pos = pos;
        while (zero_run >= 16) {
            HUIYU_JPG_PUT_RAW(out, bbuf, bcnt, zrl_code, zrl_len);
            zero_run -= 16;
        }
        int c = (int)qt[JPG_ZIGZAG_T[pos]];
        uint32_t ve = g_jpg_val_lut[(c + 2048) & 4095];
        uint32_t acat = ve & 0xFFu;
        uint32_t he = ac_huff[((uint32_t)zero_run << 4u) | acat];
        uint64_t combined = ((uint64_t)(he >> 8u) << acat) | (uint64_t)(ve >> 8u);
        HUIYU_JPG_PUT_RAW(out, bbuf, bcnt, combined, (he & 0xFFu) + acat);
    }
    if (prev_pos < 63) {
        uint32_t eob = ac_huff[0x00];
        HUIYU_JPG_PUT_RAW(out, bbuf, bcnt, eob >> 8u, eob & 0xFFu);
    }

    *pout = out;
    *pbbuf = bbuf;
    *pbcnt = bcnt;
}
#undef HUIYU_JPG_PUT_RAW

#if HUIYU_JPG_HAS_AVX2
static HUIYU_TARGET_AVX2 void jpg_rgb8_to_ycbcr_8x8_avx2(
    const uint8_t *row_p,
    size_t row_stride,
    float by[64],
    float bcb[64],
    float bcr[64]
) {
    const __m128i shuf_r0 = _mm_setr_epi8(0, 3, 6, 9, 12, 15, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1);
    const __m128i shuf_r1 = _mm_setr_epi8(-1, -1, -1, -1, -1, -1, 2, 5, -1, -1, -1, -1, -1, -1, -1, -1);
    const __m128i shuf_g0 = _mm_setr_epi8(1, 4, 7, 10, 13, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1);
    const __m128i shuf_g1 = _mm_setr_epi8(-1, -1, -1, -1, -1, 0, 3, 6, -1, -1, -1, -1, -1, -1, -1, -1);
    const __m128i shuf_b0 = _mm_setr_epi8(2, 5, 8, 11, 14, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1);
    const __m128i shuf_b1 = _mm_setr_epi8(-1, -1, -1, -1, -1, 1, 4, 7, -1, -1, -1, -1, -1, -1, -1, -1);
    const __m256 cy_r  = _mm256_set1_ps(0.29900f);
    const __m256 cy_g  = _mm256_set1_ps(0.58700f);
    const __m256 cy_b  = _mm256_set1_ps(0.11400f);
    const __m256 c_128 = _mm256_set1_ps(128.0f);
    const __m256 ccb_r = _mm256_set1_ps(-0.16874f);
    const __m256 ccb_g = _mm256_set1_ps(-0.33126f);
    const __m256 c_05  = _mm256_set1_ps(0.50000f);
    const __m256 ccr_g = _mm256_set1_ps(-0.41869f);
    const __m256 ccr_b = _mm256_set1_ps(-0.08131f);

    for (uint32_t dy = 0; dy < 8; dy++) {
        __m128i v0 = _mm_loadu_si128((const __m128i *)row_p);
        __m128i v1 = _mm_loadl_epi64((const __m128i *)(row_p + 16));
        __m128i r8 = _mm_or_si128(_mm_shuffle_epi8(v0, shuf_r0), _mm_shuffle_epi8(v1, shuf_r1));
        __m128i g8 = _mm_or_si128(_mm_shuffle_epi8(v0, shuf_g0), _mm_shuffle_epi8(v1, shuf_g1));
        __m128i b8 = _mm_or_si128(_mm_shuffle_epi8(v0, shuf_b0), _mm_shuffle_epi8(v1, shuf_b1));
        __m256 r = _mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(r8));
        __m256 g = _mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(g8));
        __m256 b = _mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(b8));
        __m256 y  = _mm256_sub_ps(_mm256_add_ps(_mm256_add_ps(_mm256_mul_ps(cy_r, r), _mm256_mul_ps(cy_g, g)), _mm256_mul_ps(cy_b, b)), c_128);
        __m256 cb = _mm256_add_ps(_mm256_add_ps(_mm256_mul_ps(ccb_r, r), _mm256_mul_ps(ccb_g, g)), _mm256_mul_ps(c_05, b));
        __m256 cr = _mm256_add_ps(_mm256_add_ps(_mm256_mul_ps(c_05, r), _mm256_mul_ps(ccr_g, g)), _mm256_mul_ps(ccr_b, b));
        _mm256_storeu_ps(by + dy * 8, y);
        _mm256_storeu_ps(bcb + dy * 8, cb);
        _mm256_storeu_ps(bcr + dy * 8, cr);
        row_p += row_stride;
    }
}
#endif

static inline void jpg_load_mcu_ycbcr(
    const uint8_t *rgb,
    uint32_t width,
    uint32_t height,
    size_t row_stride,
    uint32_t mx,
    uint32_t my,
    int use_avx2,
    float by[64],
    float bcb[64],
    float bcr[64]
) {
    if (my + 8u <= height && mx + 8u <= width) {
        const uint8_t *row_p = rgb + (size_t)my * row_stride + (size_t)mx * 3u;
#if HUIYU_JPG_HAS_AVX2
        if (use_avx2) {
            jpg_rgb8_to_ycbcr_8x8_avx2(row_p, row_stride, by, bcb, bcr);
            return;
        }
#else
        (void)use_avx2;
#endif
        for (uint32_t dy = 0; dy < 8; dy++) {
            const uint8_t *p = row_p;
            float *oy = by + dy * 8;
            float *ocb = bcb + dy * 8;
            float *ocr = bcr + dy * 8;
            for (uint32_t dx = 0; dx < 8; dx++) {
                float r = (float)p[0], g = (float)p[1], b = (float)p[2];
                oy[dx]  =  0.29900f * r + 0.58700f * g + 0.11400f * b - 128.0f;
                ocb[dx] = -0.16874f * r - 0.33126f * g + 0.50000f * b;
                ocr[dx] =  0.50000f * r - 0.41869f * g - 0.08131f * b;
                p += 3;
            }
            row_p += row_stride;
        }
    } else {
        for (uint32_t dy = 0; dy < 8; dy++) {
            uint32_t sy = (my + dy < height) ? (my + dy) : (height - 1u);
            const uint8_t *srow = rgb + (size_t)sy * row_stride;
            for (uint32_t dx = 0; dx < 8; dx++) {
                uint32_t sx = (mx + dx < width) ? (mx + dx) : (width - 1u);
                const uint8_t *p = srow + (size_t)sx * 3u;
                float r = (float)p[0], g = (float)p[1], b = (float)p[2];
                int k = (int)(dy * 8u + dx);
                by[k]  =  0.29900f * r + 0.58700f * g + 0.11400f * b - 128.0f;
                bcb[k] = -0.16874f * r - 0.33126f * g + 0.50000f * b;
                bcr[k] =  0.50000f * r - 0.41869f * g - 0.08131f * b;
            }
        }
    }
}

typedef struct {
    const uint8_t *rgb;
    uint32_t width;
    uint32_t height;
    size_t row_stride;
    uint32_t my_start;
    uint32_t my_end;
    const float *inv_qlum_t;
    const float *inv_qchr_t;
    int use_avx2;
    uint8_t *raw_buf;
    size_t raw_cap;
    int raw_borrowed;
    size_t n_full_bytes;
    uint32_t tail_bits;
    int failed;
} JpgStripJob;

static void jpg_strip_pool_task(uint32_t worker_idx, void *ctx) {
    JpgStripJob *j = &((JpgStripJob *)ctx)[worker_idx];
    uint32_t width = j->width;
    uint32_t height = j->height;
    size_t row_stride = j->row_stride;
    uint32_t mcu_cols = (width + 7u) >> 3u;
    uint32_t mcu_rows = ((j->my_end - j->my_start) + 7u) >> 3u;
    size_t need_cap = (size_t)mcu_cols * (size_t)mcu_rows * 48u + 4096u;
    size_t cap = j->raw_cap;
    uint8_t *buf = j->raw_buf;
    if (!buf || cap < need_cap) {
        uint8_t *nb = (uint8_t *)realloc(buf, need_cap);
        if (!nb) {
            j->failed = 1;
            return;
        }
        buf = nb;
        cap = need_cap;
    }

    float by[64], bcb[64], bcr[64];
    int16_t qt[64];
    int prev_y = 0, prev_cb = 0, prev_cr = 0;

    // Exact boundary DC predictor from the last MCU of the preceding MCU row (100% bit-exact)
    if (j->my_start > 0u) {
        uint32_t last_mx = (width - 1u) & ~7u;
        uint32_t prev_my = j->my_start - 8u;
        jpg_load_mcu_ycbcr(j->rgb, width, height, row_stride, last_mx, prev_my, j->use_avx2, by, bcb, bcr);
#if HUIYU_JPG_HAS_AVX2
        if (j->use_avx2) {
            (void)jpg_aan_dct_quant_avx2(by, j->inv_qlum_t, qt); prev_y = (int)qt[0];
            (void)jpg_aan_dct_quant_avx2(bcb, j->inv_qchr_t, qt); prev_cb = (int)qt[0];
            (void)jpg_aan_dct_quant_avx2(bcr, j->inv_qchr_t, qt); prev_cr = (int)qt[0];
        } else
#endif
        {
            (void)jpg_aan_dct_quant_scalar(by, j->inv_qlum_t, qt); prev_y = (int)qt[0];
            (void)jpg_aan_dct_quant_scalar(bcb, j->inv_qchr_t, qt); prev_cb = (int)qt[0];
            (void)jpg_aan_dct_quant_scalar(bcr, j->inv_qchr_t, qt); prev_cr = (int)qt[0];
        }
    }

    uint8_t *out = buf;
    uint8_t *cap_guard = buf + cap - 768u;
    uint64_t bbuf = 0ULL;
    uint32_t bcnt = 0u;

    for (uint32_t my = j->my_start; my < j->my_end; my += 8u) {
        for (uint32_t mx = 0u; mx < width; mx += 8u) {
            if (out >= cap_guard) {
                size_t used = (size_t)(out - buf);
                size_t ncap = cap * 2u;
                if (ncap < used + 4096u) ncap = used + 4096u;
                uint8_t *nb = (uint8_t *)realloc(buf, ncap);
                if (!nb) {
                    free(buf);
                    j->failed = 1;
                    return;
                }
                buf = nb;
                cap = ncap;
                out = buf + used;
                cap_guard = buf + cap - 768u;
            }
            jpg_load_mcu_ycbcr(j->rgb, width, height, row_stride, mx, my, j->use_avx2, by, bcb, bcr);
#if HUIYU_JPG_HAS_AVX2
            if (j->use_avx2) {
                uint64_t nzy = jpg_aan_dct_quant_avx2(by, j->inv_qlum_t, qt);
                jpg_encode_block_raw(&out, &bbuf, &bcnt, qt, nzy, g_jpg_dc_lum, g_jpg_ac_lum, &prev_y);
                uint64_t nzcb = jpg_aan_dct_quant_avx2(bcb, j->inv_qchr_t, qt);
                jpg_encode_block_raw(&out, &bbuf, &bcnt, qt, nzcb, g_jpg_dc_chr, g_jpg_ac_chr, &prev_cb);
                uint64_t nzcr = jpg_aan_dct_quant_avx2(bcr, j->inv_qchr_t, qt);
                jpg_encode_block_raw(&out, &bbuf, &bcnt, qt, nzcr, g_jpg_dc_chr, g_jpg_ac_chr, &prev_cr);
            } else
#endif
            {
                uint64_t nzy = jpg_aan_dct_quant_scalar(by, j->inv_qlum_t, qt);
                jpg_encode_block_raw(&out, &bbuf, &bcnt, qt, nzy, g_jpg_dc_lum, g_jpg_ac_lum, &prev_y);
                uint64_t nzcb = jpg_aan_dct_quant_scalar(bcb, j->inv_qchr_t, qt);
                jpg_encode_block_raw(&out, &bbuf, &bcnt, qt, nzcb, g_jpg_dc_chr, g_jpg_ac_chr, &prev_cb);
                uint64_t nzcr = jpg_aan_dct_quant_scalar(bcr, j->inv_qchr_t, qt);
                jpg_encode_block_raw(&out, &bbuf, &bcnt, qt, nzcr, g_jpg_dc_chr, g_jpg_ac_chr, &prev_cr);
            }
        }
    }

    uint64_t tail_be = jpg_bswap64(bbuf);
    memcpy(out, &tail_be, 8u);
    j->raw_buf = buf;
    j->raw_cap = cap;
    j->n_full_bytes = (size_t)(out - buf);
    j->tail_bits = bcnt;
}

static void jpg_stitch_raw_strip(
    huiyu_jpg_writer *w,
    const uint8_t *src,
    size_t n_full_bytes,
    uint32_t tail_bits
) {
    if (w->overflow) return;
    size_t i = 0u;
    if (w->bit_cnt == 0) {
        uint8_t *dst = w->buf + w->len;
        uint8_t *dst_safe = (w->cap >= 16u) ? (w->buf + w->cap - 16u) : w->buf;
        while (i + 8u <= n_full_bytes && dst <= dst_safe) {
            uint64_t v;
            memcpy(&v, src + i, 8u);
            uint64_t inv = ~v;
            if (((inv - 0x0101010101010101ULL) & ~inv & 0x8080808080808080ULL) == 0ULL) {
                memcpy(dst, &v, 8u);
                dst += 8u;
            } else {
                for (int k = 0; k < 8; ++k) {
                    uint8_t b = src[i + (size_t)k];
                    *dst++ = b;
                    if (b == 0xFFu) *dst++ = 0x00u;
                }
            }
            i += 8u;
        }
        w->len = (uint64_t)(dst - w->buf);
        for (; i < n_full_bytes; ++i) {
            uint8_t b = src[i];
            jpg_put_byte(w, b);
            if (b == 0xFFu) jpg_put_byte(w, 0x00u);
        }
        if (tail_bits > 0u) {
            w->bit_buf = (uint64_t)(src[n_full_bytes] >> (8u - tail_bits));
            w->bit_cnt = (int)tail_bits;
        }
        return;
    }

    uint32_t shift = (uint32_t)w->bit_cnt; // 1..7
    uint64_t carry_mask = (1ULL << shift) - 1ULL;
    uint64_t carry = w->bit_buf & carry_mask;
    uint8_t *dst = w->buf + w->len;
    uint8_t *dst_safe = (w->cap >= 16u) ? (w->buf + w->cap - 16u) : w->buf;
    while (i + 8u <= n_full_bytes && dst <= dst_safe) {
        uint64_t v_le;
        memcpy(&v_le, src + i, 8u);
        uint64_t v_be = jpg_bswap64(v_le);
        uint64_t out_be = (carry << (64u - shift)) | (v_be >> shift);
        carry = v_be & carry_mask;
        uint64_t out_le = jpg_bswap64(out_be);
        uint64_t inv = ~out_le;
        if (((inv - 0x0101010101010101ULL) & ~inv & 0x8080808080808080ULL) == 0ULL) {
            memcpy(dst, &out_le, 8u);
            dst += 8u;
        } else {
            for (int sh = 56; sh >= 0; sh -= 8) {
                uint8_t b = (uint8_t)((out_be >> sh) & 0xFFu);
                *dst++ = b;
                if (b == 0xFFu) *dst++ = 0x00u;
            }
        }
        i += 8u;
    }
    w->len = (uint64_t)(dst - w->buf);
    w->bit_buf = carry;
    w->bit_cnt = (int)shift;
    for (; i < n_full_bytes; ++i) {
        jpg_put_bits(w, src[i], 8);
    }
    if (tail_bits > 0u) {
        jpg_put_bits(w, (uint64_t)(src[n_full_bytes] >> (8u - tail_bits)), (int)tail_bits);
    }
}

static int32_t huiyu_sd_encode_rgb8_jpeg_ex(
    const uint8_t *rgb,
    uint32_t width,
    uint32_t height,
    int32_t quality,
    uint8_t *out_buf,
    uint64_t out_cap,
    uint64_t *out_len,
    int allow_pool,
    uint8_t **tls_raw_buf,
    size_t *tls_raw_cap
) {
    if (!rgb || !out_buf || !out_len || width == 0 || height == 0 || out_cap < 1024) return -1;
    if (quality < 10) quality = 10;
    if (quality > 95) quality = 95;

    static const uint8_t std_lum_q[64] = {
        16,11,10,16,24,40,51,61, 12,12,14,19,26,58,60,55,
        14,13,16,24,40,57,69,56, 14,17,22,29,51,87,80,62,
        18,22,37,56,68,109,103,77, 24,35,55,64,81,104,113,92,
        49,64,78,87,103,121,120,101, 72,92,95,98,112,100,103,99
    };
    static const uint8_t std_chr_q[64] = {
        17,18,24,47,99,99,99,99, 18,21,26,66,99,99,99,99,
        24,26,56,99,99,99,99,99, 47,66,99,99,99,99,99,99,
        99,99,99,99,99,99,99,99, 99,99,99,99,99,99,99,99,
        99,99,99,99,99,99,99,99, 99,99,99,99,99,99,99,99
    };
    static const uint8_t zigzag[64] = {
         0,  1,  8, 16,  9,  2,  3, 10,
        17, 24, 32, 25, 18, 11,  4,  5,
        12, 19, 26, 33, 40, 48, 41, 34,
        27, 20, 13,  6,  7, 14, 21, 28,
        35, 42, 49, 56, 57, 50, 43, 36,
        29, 22, 15, 23, 30, 37, 44, 51,
        58, 59, 52, 45, 38, 31, 39, 46,
        53, 60, 61, 54, 47, 55, 62, 63
    };
    static const float aan_scale[8] = {
        1.0f, 1.387039845f, 1.306562965f, 1.175875602f,
        1.0f, 0.785694958f, 0.541196100f, 0.275899379f
    };

    int scale = (quality < 50) ? (5000 / quality) : (200 - quality * 2);
    int qlum[64], qchr[64];
    float inv_qlum_t[64], inv_qchr_t[64];
    for (int v = 0; v < 8; v++) {
        for (int u = 0; u < 8; u++) {
            int i = v * 8 + u;
            int lv = (std_lum_q[i] * scale + 50) / 100;
            int cv = (std_chr_q[i] * scale + 50) / 100;
            qlum[i] = lv < 1 ? 1 : (lv > 255 ? 255 : lv);
            qchr[i] = cv < 1 ? 1 : (cv > 255 ? 255 : cv);
            float denom = 8.0f * aan_scale[v] * aan_scale[u];
            inv_qlum_t[u * 8 + v] = 1.0f / (denom * (float)qlum[i]);
            inv_qchr_t[u * 8 + v] = 1.0f / (denom * (float)qchr[i]);
        }
    }

    jpg_ensure_tables();

    huiyu_jpg_writer w = { out_buf, out_cap, 0, 0, 0, 0 };
    // SOI + APP0 (JFIF 1.1)
    jpg_put_byte(&w, 0xFF); jpg_put_byte(&w, 0xD8);
    jpg_put_byte(&w, 0xFF); jpg_put_byte(&w, 0xE0);
    jpg_put_u16(&w, 16);
    jpg_put_byte(&w, 'J'); jpg_put_byte(&w, 'F'); jpg_put_byte(&w, 'I'); jpg_put_byte(&w, 'F'); jpg_put_byte(&w, 0);
    jpg_put_byte(&w, 1); jpg_put_byte(&w, 1); jpg_put_byte(&w, 0);
    jpg_put_u16(&w, 1); jpg_put_u16(&w, 1); jpg_put_byte(&w, 0); jpg_put_byte(&w, 0);

    // DQT 0 (Lum) & DQT 1 (Chrom) in zigzag order
    jpg_put_byte(&w, 0xFF); jpg_put_byte(&w, 0xDB);
    jpg_put_u16(&w, 67); jpg_put_byte(&w, 0);
    for (int i = 0; i < 64; i++) jpg_put_byte(&w, (uint8_t)qlum[zigzag[i]]);
    jpg_put_byte(&w, 0xFF); jpg_put_byte(&w, 0xDB);
    jpg_put_u16(&w, 67); jpg_put_byte(&w, 1);
    for (int i = 0; i < 64; i++) jpg_put_byte(&w, (uint8_t)qchr[zigzag[i]]);

    // SOF0 (Baseline DCT, 8-bit, 3 components 4:4:4)
    jpg_put_byte(&w, 0xFF); jpg_put_byte(&w, 0xC0);
    jpg_put_u16(&w, 17);
    jpg_put_byte(&w, 8);
    jpg_put_u16(&w, (uint16_t)height);
    jpg_put_u16(&w, (uint16_t)width);
    jpg_put_byte(&w, 3);
    jpg_put_byte(&w, 1); jpg_put_byte(&w, 0x11); jpg_put_byte(&w, 0);
    jpg_put_byte(&w, 2); jpg_put_byte(&w, 0x11); jpg_put_byte(&w, 1);
    jpg_put_byte(&w, 3); jpg_put_byte(&w, 0x11); jpg_put_byte(&w, 1);

    // DHT (DC0, AC0, DC1, AC1)
    jpg_write_dht(&w, 0x00, JPG_DC_LUM_BITS, JPG_DC_LUM_VALS, 12);
    jpg_write_dht(&w, 0x10, JPG_AC_LUM_BITS, JPG_AC_LUM_VALS, 162);
    jpg_write_dht(&w, 0x01, JPG_DC_CHR_BITS, JPG_DC_CHR_VALS, 12);
    jpg_write_dht(&w, 0x11, JPG_AC_CHR_BITS, JPG_AC_CHR_VALS, 162);

    // SOS
    jpg_put_byte(&w, 0xFF); jpg_put_byte(&w, 0xDA);
    jpg_put_u16(&w, 12);
    jpg_put_byte(&w, 3);
    jpg_put_byte(&w, 1); jpg_put_byte(&w, 0x00);
    jpg_put_byte(&w, 2); jpg_put_byte(&w, 0x11);
    jpg_put_byte(&w, 3); jpg_put_byte(&w, 0x11);
    jpg_put_byte(&w, 0); jpg_put_byte(&w, 63); jpg_put_byte(&w, 0);

    int use_avx2 = 0;
#if HUIYU_JPG_HAS_AVX2
    use_avx2 = huiyu_cpu_has_avx2_bmi2_fma() ? 2 : huiyu_cpu_has_avx2();
#endif
    const size_t row_stride = (size_t)width * 3u;
    uint32_t mcu_rows = (height + 7u) >> 3u;
    uint32_t mcu_cols = (width + 7u) >> 3u;
    uint32_t strips = 1u;
#if defined(_WIN32) || defined(HUIYU_HAS_CPU_POOL)
    if (allow_pool && (uint64_t)mcu_rows * (uint64_t)mcu_cols >= 512ULL && mcu_rows >= 4u) {
        strips = huiyu_cpu_pool_max_parallelism();
        if (strips > 16u) strips = 16u;
        if (strips > mcu_rows / 2u) strips = mcu_rows / 2u;
        if (strips < 1u) strips = 1u;
    }
#endif

    JpgStripJob jobs[16];
    memset(jobs, 0, sizeof(jobs));
    uint32_t base_mr = mcu_rows / strips;
    uint32_t extra_mr = mcu_rows % strips;
    uint32_t cur_mr = 0u;
    for (uint32_t i = 0u; i < strips; ++i) {
        uint32_t cnt = base_mr + (i < extra_mr ? 1u : 0u);
        uint32_t my0 = cur_mr * 8u;
        uint32_t my1 = (cur_mr + cnt) * 8u;
        if (my1 > height) my1 = height;
        jobs[i].rgb = rgb;
        jobs[i].width = width;
        jobs[i].height = height;
        jobs[i].row_stride = row_stride;
        jobs[i].my_start = my0;
        jobs[i].my_end = my1;
        jobs[i].inv_qlum_t = inv_qlum_t;
        jobs[i].inv_qchr_t = inv_qchr_t;
        jobs[i].use_avx2 = use_avx2;
        if (strips == 1u && tls_raw_buf && tls_raw_cap) {
            jobs[0].raw_buf = *tls_raw_buf;
            jobs[0].raw_cap = *tls_raw_cap;
            jobs[0].raw_borrowed = 1;
        }
        cur_mr += cnt;
    }

#if defined(_WIN32) || defined(HUIYU_HAS_CPU_POOL)
    if (strips > 1u) {
        huiyu_cpu_pool_run(jpg_strip_pool_task, jobs, strips);
    } else
#endif
    {
        jpg_strip_pool_task(0u, jobs);
    }

    if (strips == 1u && jobs[0].raw_borrowed && tls_raw_buf && tls_raw_cap) {
        *tls_raw_buf = jobs[0].raw_buf;
        *tls_raw_cap = jobs[0].raw_cap;
    }

    int any_fail = 0;
    for (uint32_t i = 0u; i < strips; ++i) {
        if (jobs[i].failed) any_fail = 1;
    }
    if (any_fail) {
        for (uint32_t i = 0u; i < strips; ++i) {
            if (!jobs[i].raw_borrowed) free(jobs[i].raw_buf);
        }
        return -3;
    }
    for (uint32_t i = 0u; i < strips; ++i) {
        jpg_stitch_raw_strip(&w, jobs[i].raw_buf, jobs[i].n_full_bytes, jobs[i].tail_bits);
        if (!jobs[i].raw_borrowed) {
            free(jobs[i].raw_buf);
            jobs[i].raw_buf = NULL;
        }
    }
    if (w.overflow) return -2;

    jpg_flush_bits(&w);
    jpg_put_byte(&w, 0xFF); jpg_put_byte(&w, 0xD9);
    if (w.overflow) return -2;
    *out_len = w.len;
    return 0;
}

int32_t huiyu_sd_encode_rgb8_jpeg(
    const uint8_t *rgb,
    uint32_t width,
    uint32_t height,
    int32_t quality,
    uint8_t *out_buf,
    uint64_t out_cap,
    uint64_t *out_len
) {
    return huiyu_sd_encode_rgb8_jpeg_ex(rgb, width, height, quality, out_buf, out_cap, out_len, 1, NULL, NULL);
}

/* =========================================================================
 * Self-contained Baseline (SOF0/SOF1) + Progressive (SOF2) JPEG Decoder
 * with SWAR 4-byte 0xFF-free bit refill, 10-bit Huffman LUT, nz_mask AC
 * refinement, parallel 4-stream progressive scan decode, AVX2 LLM 2D IDCT,
 * and persistent 4-thread off-reactor showcase preview worker pool.
 * ========================================================================= */

#define HUIYU_JDEC_FAST_BITS 10
#define HUIYU_JDEC_MAX_DIM 8192u
#define HUIYU_JDEC_MAX_PIXELS (32ULL * 1024ULL * 1024ULL)

typedef struct {
    int valid;
    uint16_t fast[1 << HUIYU_JDEC_FAST_BITS];
    uint32_t maxcode[18];
    int32_t valoffset[18];
    uint8_t vals[256];
} HuiyuJdecHuff;

typedef struct {
    const uint8_t *ptr;
    const uint8_t *end;
    uint64_t bit_buf;
    int bit_cnt;
    uint8_t marker;
} HuiyuJdecBits;

typedef struct {
    int id;
    int h;
    int v;
    int tq;
    uint32_t bx;
    uint32_t by;
    uint32_t blk_stride;
    int16_t *coefs;
    uint64_t *nz_masks;
} HuiyuJdecComp;

typedef struct {
    int ns;
    int order[3];
    int td[3];
    int ta[3];
    int ss;
    int se;
    int ah;
    int al;
    int restart_interval;
    const uint8_t *scan_ptr;
    const uint8_t *scan_end;
    uint8_t *unstuff_dst;
    HuiyuJdecHuff dc_snap[4];
    HuiyuJdecHuff ac_snap[4];
} HuiyuJdecScan;

static const uint8_t HUIYU_JDEC_UNZIG[64] = {
     0,  1,  8, 16,  9,  2,  3, 10,
    17, 24, 32, 25, 18, 11,  4,  5,
    12, 19, 26, 33, 40, 48, 41, 34,
    27, 20, 13,  6,  7, 14, 21, 28,
    35, 42, 49, 56, 57, 50, 43, 36,
    29, 22, 15, 23, 30, 37, 44, 51,
    58, 59, 52, 45, 38, 31, 39, 46,
    53, 60, 61, 54, 47, 55, 62, 63
};

static inline uint32_t jdec_bswap32(uint32_t x) {
#if defined(__clang__) || defined(__GNUC__)
    return __builtin_bswap32(x);
#else
    return _byteswap_ulong(x);
#endif
}

static inline uint64_t jdec_bswap64(uint64_t x) {
#if defined(__clang__) || defined(__GNUC__)
    return __builtin_bswap64(x);
#else
    return _byteswap_uint64(x);
#endif
}

static inline int jdec_ctz64(uint64_t x) {
#if defined(__clang__) || defined(__GNUC__)
    return __builtin_ctzll(x);
#else
    unsigned long idx = 0;
    _BitScanForward64(&idx, x);
    return (int)idx;
#endif
}

static inline int jdec_popcnt64(uint64_t x) {
#if defined(__clang__) || defined(__GNUC__)
    return __builtin_popcountll(x);
#else
    x = x - ((x >> 1) & 0x5555555555555555ULL);
    x = (x & 0x3333333333333333ULL) + ((x >> 2) & 0x3333333333333333ULL);
    return (int)((((x + (x >> 4)) & 0x0F0F0F0F0F0F0F0FULL) * 0x0101010101010101ULL) >> 56);
#endif
}

/* Zigzag bitmask for top-left 4x4 DCT coefficients (u < 4 && v < 4). */
static const uint64_t HUIYU_JDEC_MASK_4X4 =
    (1ULL<<0)|(1ULL<<1)|(1ULL<<2)|(1ULL<<3)|(1ULL<<4)|(1ULL<<5)|
    (1ULL<<6)|(1ULL<<7)|(1ULL<<8)|(1ULL<<9)|(1ULL<<11)|(1ULL<<12)|
    (1ULL<<13)|(1ULL<<17)|(1ULL<<18)|(1ULL<<24);

/* Row-major 4x4 index for zigzag position k (used for qt_4x4 setup). */
static const uint8_t HUIYU_JDEC_ZZ_TO_4X4_RM[25] = {
     0,  1,  4,  8,  5,  2,  3,  6,
     9, 12,255, 13, 10,  7,255,255,
   255, 11, 14,255,255,255,255,255, 15
};

/* Packed zigzag-4x4 slot 0..15 in exact bit order of HUIYU_JDEC_MASK_4X4 (matches BMI2 PEXT). */
static const uint8_t HUIYU_JDEC_ZZ_TO_4X4[25] = {
     0,  1,  2,  3,  4,  5,  6,  7,
     8,  9,255, 10, 11, 12,255,255,
   255, 13, 14,255,255,255,255,255, 15
};

static const uint8_t HUIYU_JDEC_RM_TO_P4X4[16] = {
     0,  1,  5,  6,
     2,  4,  7, 12,
     3,  8, 11, 13,
     9, 10, 14, 15
};

static const uint8_t HUIYU_JDEC_REV8[256] = {
    0x00,0x80,0x40,0xC0,0x20,0xA0,0x60,0xE0,0x10,0x90,0x50,0xD0,0x30,0xB0,0x70,0xF0,
    0x08,0x88,0x48,0xC8,0x28,0xA8,0x68,0xE8,0x18,0x98,0x58,0xD8,0x38,0xB8,0x78,0xF8,
    0x04,0x84,0x44,0xC4,0x24,0xA4,0x64,0xE4,0x14,0x94,0x54,0xD4,0x34,0xB4,0x74,0xF4,
    0x0C,0x8C,0x4C,0xCC,0x2C,0xAC,0x6C,0xEC,0x1C,0x9C,0x5C,0xDC,0x3C,0xBC,0x7C,0xFC,
    0x02,0x82,0x42,0xC2,0x22,0xA2,0x62,0xE2,0x12,0x92,0x52,0xD2,0x32,0xB2,0x72,0xF2,
    0x0A,0x8A,0x4A,0xCA,0x2A,0xAA,0x6A,0xEA,0x1A,0x9A,0x5A,0xDA,0x3A,0xBA,0x7A,0xFA,
    0x06,0x86,0x46,0xC6,0x26,0xA6,0x66,0xE6,0x16,0x96,0x56,0xD6,0x36,0xB6,0x76,0xF6,
    0x0E,0x8E,0x4E,0xCE,0x2E,0xAE,0x6E,0xEE,0x1E,0x9E,0x5E,0xDE,0x3E,0xBE,0x7E,0xFE,
    0x01,0x81,0x41,0xC1,0x21,0xA1,0x61,0xE1,0x11,0x91,0x51,0xD1,0x31,0xB1,0x71,0xF1,
    0x09,0x89,0x49,0xC9,0x29,0xA9,0x69,0xE9,0x19,0x99,0x59,0xD9,0x39,0xB9,0x79,0xF9,
    0x05,0x85,0x45,0xC5,0x25,0xA5,0x65,0xE5,0x15,0x95,0x55,0xD5,0x35,0xB5,0x75,0xF5,
    0x0D,0x8D,0x4D,0xCD,0x2D,0xAD,0x6D,0xED,0x1D,0x9D,0x5D,0xDD,0x3D,0xBD,0x7D,0xFD,
    0x03,0x83,0x43,0xC3,0x23,0xA3,0x63,0xE3,0x13,0x93,0x53,0xD3,0x33,0xB3,0x73,0xF3,
    0x0B,0x8B,0x4B,0xCB,0x2B,0xAB,0x6B,0xEB,0x1B,0x9B,0x5B,0xDB,0x3B,0xBB,0x7B,0xFB,
    0x07,0x87,0x47,0xC7,0x27,0xA7,0x67,0xE7,0x17,0x97,0x57,0xD7,0x37,0xB7,0x77,0xF7,
    0x0F,0x8F,0x4F,0xCF,0x2F,0xAF,0x6F,0xEF,0x1F,0x9F,0x5F,0xDF,0x3F,0xBF,0x7F,0xFF
};

static inline uint8_t jdec_clamp8(int v) {
    return (uint8_t)(v < 0 ? 0 : (v > 255 ? 255 : v));
}

static int jdec_build_huff(HuiyuJdecHuff *h, const uint8_t bits[17], const uint8_t *vals, int total) {
    memset(h, 0, sizeof(*h));
    if (total < 0 || total > 256) return -1;
    if (total > 0) memcpy(h->vals, vals, (size_t)total);
    uint32_t code = 0;
    int idx = 0;
    for (int len = 1; len <= 16; ++len) {
        int count = bits[len];
        if (count > 0) {
            h->valoffset[len] = idx - (int)code;
            for (int j = 0; j < count; ++j) {
                if (idx >= total) return -1;
                if (len <= HUIYU_JDEC_FAST_BITS) {
                    uint32_t shift = (uint32_t)(HUIYU_JDEC_FAST_BITS - len);
                    uint32_t base = code << shift;
                    uint32_t fill = 1u << shift;
                    if (base + fill <= (1u << HUIYU_JDEC_FAST_BITS)) {
                        uint16_t entry = (uint16_t)((len << 8) | vals[idx]);
                        for (uint32_t k = 0; k < fill; ++k) h->fast[base + k] = entry;
                    }
                }
                code++;
                idx++;
            }
        }
        h->maxcode[len] = (len == 16) ? code : (code << (16 - len));
        code <<= 1;
    }
    h->maxcode[17] = 0xFFFFFFFFu;
    h->valid = 1;
    return 0;
}

static void jdec_refill_slow(HuiyuJdecBits *b) {
    while (b->bit_cnt <= 56) {
        if (b->marker || b->ptr >= b->end) {
            b->bit_cnt += 8;
            continue;
        }
        uint8_t c = *b->ptr++;
        if (c == 0xFF) {
            while (b->ptr < b->end && *b->ptr == 0xFF) b->ptr++;
            if (b->ptr >= b->end) {
                b->marker = 0xD9;
                b->bit_cnt += 8;
                continue;
            }
            uint8_t m = *b->ptr++;
            if (m != 0x00) {
                b->marker = m;
                b->bit_cnt += 8;
                continue;
            }
        }
        b->bit_buf |= (uint64_t)c << (56 - b->bit_cnt);
        b->bit_cnt += 8;
    }
}

static int jdec_huff_slow(const HuiyuJdecHuff *h, uint64_t *pbb, int *pbc) {
    uint32_t code16 = (uint32_t)(*pbb >> 48);
    int k = HUIYU_JDEC_FAST_BITS + 1;
    while (k <= 16 && code16 >= h->maxcode[k]) k++;
    if (k > 16) return -1;
    uint32_t code = (uint32_t)(*pbb >> (64 - k));
    *pbb <<= k;
    *pbc -= k;
    int idx = (int)code + h->valoffset[k];
    if (idx < 0 || idx >= 256) return -1;
    return h->vals[idx];
}

#define HUIYU_JREG_LOAD(bs) \
    uint64_t _bb = (bs).bit_buf; int _bc = (bs).bit_cnt; \
    const uint8_t *_bp = (bs).ptr; const uint8_t *_be = (bs).end; uint8_t _bm = (bs).marker;

#define HUIYU_JREG_STORE(bs) do { \
    (bs).bit_buf = _bb; (bs).bit_cnt = _bc; (bs).ptr = _bp; (bs).marker = _bm; \
} while (0)

#define HUIYU_JREG_REFILL() do { \
    if (_bc < 16) { \
        if (!_bm && _bp + 8 <= _be) { \
            uint64_t _v64; memcpy(&_v64, _bp, 8); \
            uint64_t _m64 = (~_v64) | 0xFFFF000000000000ULL; \
            if (!(((_m64 - 0x0101010101010101ULL) & ~_m64) & 0x8080808080808080ULL)) { \
                _bp += 6; \
                _bb |= (jdec_bswap64(_v64) & 0xFFFFFFFFFFFF0000ULL) >> _bc; \
                _bc += 48; \
                break; \
            } \
        } \
    } \
    if (_bc <= 32) { \
        if (!_bm && _bp + 4 <= _be) { \
            uint32_t _w; memcpy(&_w, _bp, 4); \
            uint32_t _inv = ~_w; \
            if (!(((_inv - 0x01010101u) & ~_inv) & 0x80808080u)) { \
                _bp += 4; \
                _bb |= (uint64_t)jdec_bswap32(_w) << (32 - _bc); \
                _bc += 32; \
                break; \
            } \
        } \
        HuiyuJdecBits _tb = { _bp, _be, _bb, _bc, _bm }; \
        jdec_refill_slow(&_tb); \
        _bp = _tb.ptr; _bb = _tb.bit_buf; _bc = _tb.bit_cnt; _bm = _tb.marker; \
    } \
} while (0)

#define HUIYU_JREG_HUFF(dst, h) do { \
    if (_bc < 16) { HUIYU_JREG_REFILL(); } \
    uint16_t _e = (h)->fast[(uint32_t)(_bb >> (64 - HUIYU_JDEC_FAST_BITS))]; \
    if (_e != 0) { \
        int _l = _e >> 8; _bb <<= _l; _bc -= _l; (dst) = _e & 0xFF; \
    } else { \
        (dst) = jdec_huff_slow((h), &_bb, &_bc); \
    } \
} while (0)

#define HUIYU_JREG_EXTEND(dst, nbits) do { \
    int _nb = (nbits); \
    if (_nb == 0) { (dst) = 0; } \
    else if (_nb > 15) { (dst) = 0; } \
    else { \
        if (_bc < _nb) { HUIYU_JREG_REFILL(); } \
        int32_t _s = (int32_t)(_bb >> 63) - 1; \
        int32_t _v = (int32_t)(_bb >> (64 - _nb)); \
        _bb <<= _nb; _bc -= _nb; \
        (dst) = _v + (_s & ((-1 << _nb) + 1)); \
    } \
} while (0)

#define HUIYU_JREG_BIT(dst) do { \
    if (_bc < 1) { HUIYU_JREG_REFILL(); } \
    (dst) = (int)(_bb >> 63); \
    _bb <<= 1; _bc -= 1; \
} while (0)

static int jdec_decode_baseline_scan(
    HuiyuJdecComp *comp,
    const HuiyuJdecScan *sc,
    uint32_t width,
    uint32_t height,
    uint32_t mcu_w,
    uint32_t mcu_h,
    int hmax,
    int vmax,
    int half_scale
) {
    int ns = sc->ns;
    int dc_pred[3] = { 0, 0, 0 };
    int restart_interval = sc->restart_interval;
    int rst_todo = restart_interval;
    HuiyuJdecBits bs = { sc->scan_ptr, sc->scan_end, 0, 0, 0 };
    HUIYU_JREG_LOAD(bs);

    if (ns == 1) {
        int ci = sc->order[0];
        HuiyuJdecComp *cp = &comp[ci];
        const HuiyuJdecHuff *dh = &sc->dc_snap[sc->td[0]];
        const HuiyuJdecHuff *ah = &sc->ac_snap[sc->ta[0]];
        if (!dh->valid || !ah->valid) return -10;
        uint32_t img_bx = (width * (uint32_t)cp->h + (uint32_t)(hmax * 8 - 1)) / (uint32_t)(hmax * 8);
        uint32_t img_by = (height * (uint32_t)cp->v + (uint32_t)(vmax * 8 - 1)) / (uint32_t)(vmax * 8);
        size_t stride = (size_t)cp->blk_stride;
        for (uint32_t by = 0; by < img_by; ++by) {
            for (uint32_t bx = 0; bx < img_bx; ++bx) {
                size_t bi = (size_t)by * cp->bx + bx;
                int16_t *blk = cp->coefs + bi * stride;
                int s, diff;
                HUIYU_JREG_HUFF(s, dh);
                if (s < 0 || s > 15) return -10;
                HUIYU_JREG_EXTEND(diff, s);
                dc_pred[ci] += diff;
                blk[0] = (int16_t)dc_pred[ci];
                uint64_t nz = (blk[0] != 0) ? 1ULL : 0ULL;
                int k = 1;
                while (k <= 63) {
                    int rs;
                    HUIYU_JREG_HUFF(rs, ah);
                    if (rs < 0) return -10;
                    int r = rs >> 4, sz = rs & 15;
                    if (sz == 0) {
                        if (r == 15) { k += 16; continue; }
                        break;
                    }
                    k += r;
                    if (k > 63) break;
                    int v;
                    HUIYU_JREG_EXTEND(v, sz);
                    if (v != 0) {
                        uint64_t bitk = 1ULL << k;
                        nz |= bitk;
                        if (!half_scale) blk[k] = (int16_t)v;
                        else if (bitk & HUIYU_JDEC_MASK_4X4) blk[HUIYU_JDEC_ZZ_TO_4X4[k]] = (int16_t)v;
                    }
                    k++;
                }
                cp->nz_masks[bi] = nz;
                if (restart_interval && --rst_todo == 0) {
                    rst_todo = restart_interval;
                    _bb = 0; _bc = 0; _bm = 0;
                    dc_pred[ci] = 0;
                }
            }
        }
        HUIYU_JREG_STORE(bs);
        return 0;
    }

    for (int i = 0; i < ns; ++i) {
        if (!sc->dc_snap[sc->td[i]].valid || !sc->ac_snap[sc->ta[i]].valid) return -10;
    }
    for (uint32_t my = 0; my < mcu_h; ++my) {
        for (uint32_t mx = 0; mx < mcu_w; ++mx) {
            for (int i = 0; i < ns; ++i) {
                int ci = sc->order[i];
                HuiyuJdecComp *cp = &comp[ci];
                const HuiyuJdecHuff *dh = &sc->dc_snap[sc->td[i]];
                const HuiyuJdecHuff *ah = &sc->ac_snap[sc->ta[i]];
                size_t stride = (size_t)cp->blk_stride;
                for (int bv = 0; bv < cp->v; ++bv) {
                    for (int bh = 0; bh < cp->h; ++bh) {
                        uint32_t bx = mx * (uint32_t)cp->h + (uint32_t)bh;
                        uint32_t by = my * (uint32_t)cp->v + (uint32_t)bv;
                        size_t bi = (size_t)by * cp->bx + bx;
                        int16_t *blk = cp->coefs + bi * stride;
                        int s, diff;
                        HUIYU_JREG_HUFF(s, dh);
                        if (s < 0 || s > 15) return -10;
                        HUIYU_JREG_EXTEND(diff, s);
                        dc_pred[ci] += diff;
                        blk[0] = (int16_t)dc_pred[ci];
                        uint64_t nz = (blk[0] != 0) ? 1ULL : 0ULL;
                        int k = 1;
                        while (k <= 63) {
                            int rs;
                            HUIYU_JREG_HUFF(rs, ah);
                            if (rs < 0) return -10;
                            int r = rs >> 4, sz = rs & 15;
                            if (sz == 0) {
                                if (r == 15) { k += 16; continue; }
                                break;
                            }
                            k += r;
                            if (k > 63) break;
                            int v;
                            HUIYU_JREG_EXTEND(v, sz);
                            if (v != 0) {
                                uint64_t bitk = 1ULL << k;
                                nz |= bitk;
                                if (!half_scale) blk[k] = (int16_t)v;
                                else if (bitk & HUIYU_JDEC_MASK_4X4) blk[HUIYU_JDEC_ZZ_TO_4X4[k]] = (int16_t)v;
                            }
                            k++;
                        }
                        cp->nz_masks[bi] = nz;
                    }
                }
            }
            if (restart_interval && --rst_todo == 0) {
                rst_todo = restart_interval;
                _bb = 0; _bc = 0; _bm = 0;
                dc_pred[0] = dc_pred[1] = dc_pred[2] = 0;
            }
        }
    }
    HUIYU_JREG_STORE(bs);
    return 0;
}

static int jdec_decode_prog_dc_scan(
    HuiyuJdecComp *comp,
    const HuiyuJdecScan *sc,
    uint32_t width,
    uint32_t height,
    uint32_t mcu_w,
    uint32_t mcu_h,
    int hmax,
    int vmax
) {
    int ns = sc->ns, ah = sc->ah, al = sc->al;
    if (al > 13) return -11;
    int restart_interval = sc->restart_interval, rst_todo = restart_interval;
    int dc_pred[3] = { 0, 0, 0 };
    HuiyuJdecBits bs = { sc->scan_ptr, sc->scan_end, 0, 0, 0 };
    HUIYU_JREG_LOAD(bs);

    if (ns > 1) {
        if (ah == 0) {
            for (int i = 0; i < ns; ++i) {
                if (!sc->dc_snap[sc->td[i]].valid) return -11;
            }
            if (hmax == 1 && vmax == 1 && restart_interval == 0 && ns == 3) {
                int ci0 = sc->order[0], ci1 = sc->order[1], ci2 = sc->order[2];
                const HuiyuJdecHuff *dh0 = &sc->dc_snap[sc->td[0]];
                const HuiyuJdecHuff *dh1 = &sc->dc_snap[sc->td[1]];
                const HuiyuJdecHuff *dh2 = &sc->dc_snap[sc->td[2]];
                int16_t *p0 = comp[ci0].coefs, *p1 = comp[ci1].coefs, *p2 = comp[ci2].coefs;
                size_t st0 = (size_t)comp[ci0].blk_stride, st1 = (size_t)comp[ci1].blk_stride, st2 = (size_t)comp[ci2].blk_stride;
                int pr0 = 0, pr1 = 0, pr2 = 0;
                size_t total = (size_t)mcu_w * (size_t)mcu_h;
                for (size_t bi = 0; bi < total; ++bi) {
                    int s, diff;
                    HUIYU_JREG_HUFF(s, dh0); if (s < 0 || s > 15) return -11; HUIYU_JREG_EXTEND(diff, s); pr0 += diff; p0[bi * st0] = (int16_t)(pr0 << al);
                    HUIYU_JREG_HUFF(s, dh1); if (s < 0 || s > 15) return -11; HUIYU_JREG_EXTEND(diff, s); pr1 += diff; p1[bi * st1] = (int16_t)(pr1 << al);
                    HUIYU_JREG_HUFF(s, dh2); if (s < 0 || s > 15) return -11; HUIYU_JREG_EXTEND(diff, s); pr2 += diff; p2[bi * st2] = (int16_t)(pr2 << al);
                }
                HUIYU_JREG_STORE(bs);
                return 0;
            }
            for (uint32_t my = 0; my < mcu_h; ++my) {
                for (uint32_t mx = 0; mx < mcu_w; ++mx) {
                    for (int i = 0; i < ns; ++i) {
                        int ci = sc->order[i];
                        HuiyuJdecComp *cp = &comp[ci];
                        const HuiyuJdecHuff *dh = &sc->dc_snap[sc->td[i]];
                        size_t stride = (size_t)cp->blk_stride;
                        for (int bv = 0; bv < cp->v; ++bv) {
                            for (int bh = 0; bh < cp->h; ++bh) {
                                uint32_t bx = mx * (uint32_t)cp->h + (uint32_t)bh;
                                uint32_t by = my * (uint32_t)cp->v + (uint32_t)bv;
                                int16_t *blk = cp->coefs + ((size_t)by * cp->bx + bx) * stride;
                                int s, diff;
                                HUIYU_JREG_HUFF(s, dh);
                                if (s < 0 || s > 15) return -11;
                                HUIYU_JREG_EXTEND(diff, s);
                                dc_pred[ci] += diff;
                                blk[0] = (int16_t)(dc_pred[ci] << al);
                            }
                        }
                    }
                    if (restart_interval && --rst_todo == 0) {
                        rst_todo = restart_interval;
                        _bb = 0; _bc = 0; _bm = 0;
                        dc_pred[0] = dc_pred[1] = dc_pred[2] = 0;
                    }
                }
            }
        } else {
            if (hmax == 1 && vmax == 1 && restart_interval == 0 && ns == 3) {
                int ci0 = sc->order[0], ci1 = sc->order[1], ci2 = sc->order[2];
                int16_t *p0 = comp[ci0].coefs, *p1 = comp[ci1].coefs, *p2 = comp[ci2].coefs;
                size_t st0 = (size_t)comp[ci0].blk_stride, st1 = (size_t)comp[ci1].blk_stride, st2 = (size_t)comp[ci2].blk_stride;
                int16_t bit_al = (int16_t)(1 << al);
                size_t total = (size_t)mcu_w * (size_t)mcu_h;
                for (size_t bi = 0; bi < total; ++bi) {
                    if (_bc < 3) { HUIYU_JREG_REFILL(); }
                    int16_t b0 = (int16_t)(-(int)(_bb >> 63)) & bit_al; _bb <<= 1;
                    int16_t b1 = (int16_t)(-(int)(_bb >> 63)) & bit_al; _bb <<= 1;
                    int16_t b2 = (int16_t)(-(int)(_bb >> 63)) & bit_al; _bb <<= 1;
                    _bc -= 3;
                    p0[bi * st0] |= b0;
                    p1[bi * st1] |= b1;
                    p2[bi * st2] |= b2;
                }
                HUIYU_JREG_STORE(bs);
                return 0;
            }
            for (uint32_t my = 0; my < mcu_h; ++my) {
                for (uint32_t mx = 0; mx < mcu_w; ++mx) {
                    for (int i = 0; i < ns; ++i) {
                        int ci = sc->order[i];
                        HuiyuJdecComp *cp = &comp[ci];
                        size_t stride = (size_t)cp->blk_stride;
                        for (int bv = 0; bv < cp->v; ++bv) {
                            for (int bh = 0; bh < cp->h; ++bh) {
                                uint32_t bx = mx * (uint32_t)cp->h + (uint32_t)bh;
                                uint32_t by = my * (uint32_t)cp->v + (uint32_t)bv;
                                int16_t *blk = cp->coefs + ((size_t)by * cp->bx + bx) * stride;
                                int bit;
                                HUIYU_JREG_BIT(bit);
                                if (bit) blk[0] = (int16_t)(blk[0] | (1 << al));
                            }
                        }
                    }
                    if (restart_interval && --rst_todo == 0) {
                        rst_todo = restart_interval;
                        _bb = 0; _bc = 0; _bm = 0;
                        dc_pred[0] = dc_pred[1] = dc_pred[2] = 0;
                    }
                }
            }
        }
    } else {
        int ci = sc->order[0];
        HuiyuJdecComp *cp = &comp[ci];
        const HuiyuJdecHuff *dh = &sc->dc_snap[sc->td[0]];
        if (ah == 0 && !dh->valid) return -11;
        uint32_t img_bx = (width * (uint32_t)cp->h + (uint32_t)(hmax * 8 - 1)) / (uint32_t)(hmax * 8);
        uint32_t img_by = (height * (uint32_t)cp->v + (uint32_t)(vmax * 8 - 1)) / (uint32_t)(vmax * 8);
        for (uint32_t by = 0; by < img_by; ++by) {
            for (uint32_t bx = 0; bx < img_bx; ++bx) {
                int16_t *blk = cp->coefs + ((size_t)by * cp->bx + bx) * (size_t)cp->blk_stride;
                if (ah == 0) {
                    int s, diff;
                    HUIYU_JREG_HUFF(s, dh);
                    if (s < 0 || s > 15) return -11;
                    HUIYU_JREG_EXTEND(diff, s);
                    dc_pred[ci] += diff;
                    blk[0] = (int16_t)(dc_pred[ci] << al);
                } else {
                    int bit;
                    HUIYU_JREG_BIT(bit);
                    if (bit) blk[0] = (int16_t)(blk[0] | (1 << al));
                }
                if (restart_interval && --rst_todo == 0) {
                    rst_todo = restart_interval;
                    _bb = 0; _bc = 0; _bm = 0;
                    dc_pred[ci] = 0;
                }
            }
        }
    }
    HUIYU_JREG_STORE(bs);
    return 0;
}

static inline int jdec_decode_prog_ac_scan_impl(
    HuiyuJdecComp *cp,
    const HuiyuJdecScan *sc,
    uint32_t width,
    uint32_t height,
    int hmax,
    int vmax,
    int half_scale
) {
    const HuiyuJdecHuff *ahf = &sc->ac_snap[sc->ta[0]];
    if (!ahf->valid || sc->ss < 1 || sc->se > 63 || sc->ss > sc->se || sc->al > 13) return -12;
    uint32_t img_bx = (width * (uint32_t)cp->h + (uint32_t)(hmax * 8 - 1)) / (uint32_t)(hmax * 8);
    uint32_t img_by = (height * (uint32_t)cp->v + (uint32_t)(vmax * 8 - 1)) / (uint32_t)(vmax * 8);
    int ss = sc->ss, se = sc->se, ah = sc->ah, al = sc->al;
    int16_t p1 = (int16_t)(1 << al);
    int16_t m1 = (int16_t)(-1 << al);
    int restart_interval = sc->restart_interval;
    int rst_todo = restart_interval;
    int eobrun = 0;
    size_t stride = (size_t)cp->blk_stride;

    HuiyuJdecBits bs = { sc->scan_ptr, sc->scan_end, 0, 0, 0 };
    HUIYU_JREG_LOAD(bs);

    if (ah == 0) {
        for (uint32_t by = 0; by < img_by; ++by) {
            int16_t *row_blk = cp->coefs + (size_t)by * cp->bx * stride;
            uint64_t *row_nz = cp->nz_masks + (size_t)by * cp->bx;
            for (uint32_t bx = 0; bx < img_bx; ++bx) {
                int16_t *blk = row_blk + (size_t)bx * stride;
                if (eobrun > 0) {
                    eobrun--;
                } else {
                    uint64_t nz = row_nz[bx];
                    int k = ss;
                    while (k <= se) {
                        int rs;
                        HUIYU_JREG_HUFF(rs, ahf);
                        if (rs < 0) return -12;
                        int r = rs >> 4, sz = rs & 15;
                        if (sz == 0) {
                            if (r == 15) { k += 16; continue; }
                            eobrun = (1 << r) - 1;
                            if (r > 0) {
                                if (_bc < r) { HUIYU_JREG_REFILL(); }
                                eobrun += (int)(_bb >> (64 - r));
                                _bb <<= r; _bc -= r;
                            }
                            break;
                        }
                        k += r;
                        if (k > se) break;
                        int v;
                        HUIYU_JREG_EXTEND(v, sz);
                        int16_t sv = (int16_t)(v << al);
                        if (sv != 0) {
                            uint64_t bitk = 1ULL << k;
                            nz |= bitk;
                            if (!half_scale) blk[k] = sv;
                            else if (bitk & HUIYU_JDEC_MASK_4X4) blk[HUIYU_JDEC_ZZ_TO_4X4[k]] = sv;
                        }
                        k++;
                    }
                    row_nz[bx] = nz;
                }
                if (restart_interval && --rst_todo == 0) {
                    rst_todo = restart_interval;
                    _bb = 0; _bc = 0; _bm = 0; eobrun = 0;
                }
            }
        }
    } else {
        uint64_t band_mask = ((se == 63 ? ~0ULL : ((1ULL << (se + 1)) - 1ULL)) & ~((1ULL << ss) - 1ULL));
        for (uint32_t by = 0; by < img_by; ++by) {
            int16_t *row_blk = cp->coefs + (size_t)by * cp->bx * stride;
            uint64_t *row_nz = cp->nz_masks + (size_t)by * cp->bx;
            for (uint32_t bx = 0; bx < img_bx; ++bx) {
                int16_t *blk = row_blk + (size_t)bx * stride;
                uint64_t nz = row_nz[bx];
                int k = ss;
                if (eobrun == 0) {
                    while (k <= se) {
                        int rs;
                        HUIYU_JREG_HUFF(rs, ahf);
                        if (rs < 0) return -13;
                        int r = rs >> 4, sz = rs & 15;
                        int16_t val = 0;
                        if (sz != 0) {
                            if (sz != 1) return -13;
                            int bit;
                            HUIYU_JREG_BIT(bit);
                            val = bit ? p1 : m1;
                        } else if (r != 15) {
                            eobrun = 1 << r;
                            if (r > 0) {
                                if (_bc < r) { HUIYU_JREG_REFILL(); }
                                eobrun += (int)(_bb >> (64 - r));
                                _bb <<= r; _bc -= r;
                            }
                            break;
                        }
                        if ((nz >> k) == 0ULL) {
                            k += r;
                            if (k <= se) {
                                if (val) {
                                    uint64_t bitk = 1ULL << k;
                                    nz |= bitk;
                                    if (!half_scale) blk[k] = val;
                                    else if (bitk & HUIYU_JDEC_MASK_4X4) blk[HUIYU_JDEC_ZZ_TO_4X4[k]] = val;
                                }
                                k++;
                            }
                            continue;
                        }
                        while (k <= se) {
                            uint64_t bitk = 1ULL << k;
                            if (nz & bitk) {
                                int bit;
                                HUIYU_JREG_BIT(bit);
                                if (bit) {
                                    if (!half_scale) {
                                        int16_t cv = blk[k];
                                        if ((cv & p1) == 0) blk[k] = (int16_t)(cv + ((cv >= 0) ? p1 : m1));
                                    } else if (bitk & HUIYU_JDEC_MASK_4X4) {
                                        uint8_t idx4 = HUIYU_JDEC_ZZ_TO_4X4[k];
                                        int16_t cv = blk[idx4];
                                        if ((cv & p1) == 0) blk[idx4] = (int16_t)(cv + ((cv >= 0) ? p1 : m1));
                                    }
                                }
                            } else {
                                if (r == 0) {
                                    if (val) {
                                        nz |= bitk;
                                        if (!half_scale) blk[k] = val;
                                        else if (bitk & HUIYU_JDEC_MASK_4X4) blk[HUIYU_JDEC_ZZ_TO_4X4[k]] = val;
                                    }
                                    k++;
                                    break;
                                }
                                r--;
                            }
                            k++;
                        }
                    }
                    row_nz[bx] = nz;
                }
                if (eobrun > 0) {
                    if (k <= se) {
                        uint64_t rem = nz & band_mask & (~0ULL << k);
                        if (half_scale) {
                            uint64_t rem_lo = rem & 0x1FFFFFFULL;
                            uint64_t rem_hi = rem >> 25;
                            while (rem_lo) {
                                int idx = jdec_ctz64(rem_lo);
                                rem_lo &= rem_lo - 1ULL;
                                int bit;
                                HUIYU_JREG_BIT(bit);
                                if (bit && ((HUIYU_JDEC_MASK_4X4 >> idx) & 1ULL)) {
                                    uint8_t idx4 = HUIYU_JDEC_ZZ_TO_4X4[idx];
                                    int16_t cv = blk[idx4];
                                    if ((cv & p1) == 0) blk[idx4] = (int16_t)(cv + ((cv >= 0) ? p1 : m1));
                                }
                            }
                            if (rem_hi) {
                                int skip = jdec_popcnt64(rem_hi);
                                while (skip > 0) {
                                    if (_bc < 1) { HUIYU_JREG_REFILL(); if (_bc < 1) break; }
                                    int take = (skip < _bc) ? skip : _bc;
                                    _bb <<= take;
                                    _bc -= take;
                                    skip -= take;
                                }
                            }
                        } else {
                            while (rem) {
                                int idx = jdec_ctz64(rem);
                                rem &= rem - 1ULL;
                                int bit;
                                HUIYU_JREG_BIT(bit);
                                if (bit) {
                                    int16_t cv = blk[idx];
                                    if ((cv & p1) == 0) blk[idx] = (int16_t)(cv + ((cv >= 0) ? p1 : m1));
                                }
                            }
                        }
                    }
                    eobrun--;
                }
                if (restart_interval && --rst_todo == 0) {
                    rst_todo = restart_interval;
                    _bb = 0; _bc = 0; _bm = 0; eobrun = 0;
                }
            }
        }
    }
    HUIYU_JREG_STORE(bs);
    return 0;
}

#if HUIYU_JPG_HAS_AVX2
static HUIYU_TARGET_AVX2_BMI2 size_t jdec_unstuff_scan_avx2(const uint8_t *src, size_t len, uint8_t *dst) {
    const uint8_t *p = src, *end = src + len;
    uint8_t *out = dst;
    const __m256i vff = _mm256_set1_epi8((char)0xFF);
    while (p + 32 <= end) {
        __m256i v = _mm256_loadu_si256((const __m256i *)p);
        uint32_t m = (uint32_t)_mm256_movemask_epi8(_mm256_cmpeq_epi8(v, vff));
        if (!m) {
            _mm256_storeu_si256((__m256i *)out, v);
            p += 32; out += 32;
            continue;
        }
        int pos = jdec_ctz64((uint64_t)m);
        if (pos > 0) { memcpy(out, p, (size_t)pos); p += pos; out += pos; }
        *out++ = *p++;
        if (p < end && *p == 0x00u) p++;
    }
    while (p < end) {
        uint8_t b = *p++;
        *out++ = b;
        if (b == 0xFFu && p < end && *p == 0x00u) p++;
    }
    memset(out, 0, 32);
    return (size_t)(out - dst);
}

#define HUIYU_JDEC_UREFILL() do { \
    if (_bp < _be) { \
        uint64_t _uw; memcpy(&_uw, _bp, 8); \
        _bb |= jdec_bswap64(_uw) >> _bc; \
        int _uadv = (63 - _bc) >> 3; \
        _bp += _uadv; \
        _bc += _uadv << 3; \
    } \
} while (0)

#define HUIYU_JDEC_REFINE_4X4_AVX2(blk_ptr, lo_mask, nlo_cnt) do { \
    uint64_t _top24 = _bb >> 40; \
    uint64_t _rev = (uint64_t)HUIYU_JDEC_REV8[_top24 >> 16]; \
    if ((nlo_cnt) > 8) { \
        _rev |= ((uint64_t)HUIYU_JDEC_REV8[(_top24 >> 8) & 0xFFu] << 8) \
              | ((uint64_t)HUIYU_JDEC_REV8[_top24 & 0xFFu] << 16); \
    } \
    uint64_t _hit_zz = _pdep_u64(_rev, (lo_mask)); \
    uint32_t _m16 = (uint32_t)_pext_u64(_hit_zz, HUIYU_JDEC_MASK_4X4); \
    if (_m16) { \
        __m256i _vb = _mm256_loadu_si256((const __m256i *)(blk_ptr)); \
        __m256i _vm = _mm256_cmpeq_epi16(_mm256_and_si256(_mm256_set1_epi16((short)_m16), v_bitpos), v_bitpos); \
        __m256i _vneg = _mm256_srai_epi16(_vb, 15); \
        __m256i _vstep = _mm256_blendv_epi8(v_p1, v_m1, _vneg); \
        __m256i _vok = _mm256_cmpeq_epi16(_mm256_and_si256(_vb, v_p1), v_zero); \
        __m256i _vadd = _mm256_and_si256(_vstep, _mm256_and_si256(_vm, _vok)); \
        _mm256_storeu_si256((__m256i *)(blk_ptr), _mm256_add_epi16(_vb, _vadd)); \
    } \
} while (0)

/* Unstuffed, branchless 16-wide AVX2 + BMI2 PDEP/PEXT progressive AC half-scale decoder. */
static HUIYU_TARGET_AVX2_BMI2 int jdec_decode_prog_ac_scan_avx2_half_unstuffed(
    HuiyuJdecComp *cp,
    const HuiyuJdecScan *sc,
    uint32_t width,
    uint32_t height,
    int hmax,
    int vmax
) {
    const HuiyuJdecHuff *ahf = &sc->ac_snap[sc->ta[0]];
    if (!ahf->valid || sc->ss < 1 || sc->se > 63 || sc->ss > sc->se || sc->al > 13) return -12;
    size_t slen = (size_t)(sc->scan_end - sc->scan_ptr);
    size_t ulen = jdec_unstuff_scan_avx2(sc->scan_ptr, slen, sc->unstuff_dst);
    uint32_t img_bx = (width * (uint32_t)cp->h + (uint32_t)(hmax * 8 - 1)) / (uint32_t)(hmax * 8);
    uint32_t img_by = (height * (uint32_t)cp->v + (uint32_t)(vmax * 8 - 1)) / (uint32_t)(vmax * 8);
    int ss = sc->ss, se = sc->se, al = sc->al;
    int16_t p1 = (int16_t)(1 << al), m1 = (int16_t)(-1 << al);
    int eobrun = 0;
    size_t stride = (size_t)cp->blk_stride;
    uint64_t band_mask = ((se == 63 ? ~0ULL : ((1ULL << (se + 1)) - 1ULL)) & ~((1ULL << ss) - 1ULL));
    const uint8_t *_bp = sc->unstuff_dst;
    const uint8_t *_be = sc->unstuff_dst + ulen;
    uint64_t _bb = 0;
    int _bc = 0;
    HUIYU_JDEC_UREFILL();

    if (sc->ah == 0) {
        for (uint32_t by = 0; by < img_by; ++by) {
            int16_t *row_blk = cp->coefs + (size_t)by * cp->bx * stride;
            uint64_t *row_nz = cp->nz_masks + (size_t)by * cp->bx;
            for (uint32_t bx = 0; bx < img_bx; ++bx) {
                if (eobrun > 0) { eobrun--; continue; }
                int16_t *blk = row_blk + (size_t)bx * stride;
                uint64_t nz = row_nz[bx];
                int k = ss;
                while (k <= se) {
                    if (_bc < 32) { HUIYU_JDEC_UREFILL(); }
                    uint16_t _e = ahf->fast[(uint32_t)(_bb >> (64 - HUIYU_JDEC_FAST_BITS))];
                    int rs;
                    if (_e != 0) { int _l = _e >> 8; _bb <<= _l; _bc -= _l; rs = _e & 0xFF; }
                    else { rs = jdec_huff_slow(ahf, &_bb, &_bc); if (rs < 0) return -12; }
                    int r = rs >> 4, sz = rs & 15;
                    if (sz == 0) {
                        if (r == 15) { k += 16; continue; }
                        eobrun = (1 << r) - 1;
                        if (r > 0) { eobrun += (int)(_bb >> (64 - r)); _bb <<= r; _bc -= r; }
                        break;
                    }
                    k += r;
                    if (k > se) break;
                    int32_t _s = (int32_t)(_bb >> 63) - 1;
                    int32_t _v = (int32_t)(_bb >> (64 - sz));
                    _bb <<= sz; _bc -= sz;
                    int16_t sv = (int16_t)((_v + (_s & ((-1 << sz) + 1))) << al);
                    if (sv != 0) {
                        uint64_t bitk = 1ULL << k;
                        nz |= bitk;
                        if (bitk & HUIYU_JDEC_MASK_4X4) blk[HUIYU_JDEC_ZZ_TO_4X4[k]] = sv;
                    }
                    k++;
                }
                row_nz[bx] = nz;
            }
        }
        return 0;
    }

    const __m256i v_bitpos = _mm256_setr_epi16(
        1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 1024, 2048, 4096, 8192, 16384, (short)0x8000
    );
    const __m256i v_p1 = _mm256_set1_epi16(p1);
    const __m256i v_m1 = _mm256_set1_epi16(m1);
    const __m256i v_zero = _mm256_setzero_si256();
    int se_lo = se < 24 ? se : 24;

    for (uint32_t by = 0; by < img_by; ++by) {
        int16_t *row_blk = cp->coefs + (size_t)by * cp->bx * stride;
        uint64_t *row_nz = cp->nz_masks + (size_t)by * cp->bx;
        for (uint32_t bx = 0; bx < img_bx; ++bx) {
            int16_t *blk = row_blk + (size_t)bx * stride;
            uint64_t nz = row_nz[bx];
            int k = ss;
            if (eobrun == 0) {
                while (k <= se_lo) {
                    if (_bc < 32) { HUIYU_JDEC_UREFILL(); }
                    uint16_t _e = ahf->fast[(uint32_t)(_bb >> (64 - HUIYU_JDEC_FAST_BITS))];
                    int rs;
                    if (_e != 0) { int _l = _e >> 8; _bb <<= _l; _bc -= _l; rs = _e & 0xFF; }
                    else { rs = jdec_huff_slow(ahf, &_bb, &_bc); if (rs < 0) return -13; }
                    int r = rs >> 4, sz = rs & 15;
                    int16_t val = 0;
                    if (sz != 0) {
                        if (sz != 1) return -13;
                        int bit = (int)(_bb >> 63); _bb <<= 1; _bc -= 1;
                        val = bit ? p1 : m1;
                    } else if (r != 15) {
                        eobrun = 1 << r;
                        if (r > 0) { eobrun += (int)(_bb >> (64 - r)); _bb <<= r; _bc -= r; }
                        break;
                    }
                    uint64_t rem_mask = band_mask & (~0ULL << k);
                    uint64_t target_bit = _pdep_u64(1ULL << r, (~nz) & rem_mask);
                    uint64_t span_nz = nz & rem_mask & (target_bit ? (target_bit - 1ULL) : ~0ULL);
                    if (span_nz) {
                        int ntot = jdec_popcnt64(span_nz);
                        if (_bc < ntot) { HUIYU_JDEC_UREFILL(); }
                        if (span_nz & HUIYU_JDEC_MASK_4X4) {
                            uint64_t lo = span_nz & 0x1FFFFFFULL;
                            int nlo = jdec_popcnt64(lo);
                            HUIYU_JDEC_REFINE_4X4_AVX2(blk, lo, nlo);
                        }
                        _bb <<= ntot; _bc -= ntot;
                    }
                    if (target_bit == 0ULL) { k = se + 1; break; }
                    int jpos = jdec_ctz64(target_bit);
                    if (val) {
                        nz |= target_bit;
                        if (target_bit & HUIYU_JDEC_MASK_4X4) blk[HUIYU_JDEC_ZZ_TO_4X4[jpos]] = val;
                    }
                    k = jpos + 1;
                }
                if (eobrun == 0) {
                    while (k <= se) {
                        if (_bc < 32) { HUIYU_JDEC_UREFILL(); }
                        uint16_t _e = ahf->fast[(uint32_t)(_bb >> (64 - HUIYU_JDEC_FAST_BITS))];
                        int rs;
                        if (_e != 0) { int _l = _e >> 8; _bb <<= _l; _bc -= _l; rs = _e & 0xFF; }
                        else { rs = jdec_huff_slow(ahf, &_bb, &_bc); if (rs < 0) return -13; }
                        int r = rs >> 4, sz = rs & 15;
                        if (sz == 0 && r != 15) {
                            eobrun = 1 << r;
                            if (r > 0) { eobrun += (int)(_bb >> (64 - r)); _bb <<= r; _bc -= r; }
                            break;
                        }
                        if (sz != 0) {
                            if (sz != 1) return -13;
                            _bb <<= 1; _bc -= 1;
                        }
                        uint64_t rem_mask = band_mask & (~0ULL << k);
                        uint64_t target_bit = _pdep_u64(1ULL << r, (~nz) & rem_mask);
                        uint64_t span_nz = nz & rem_mask & (target_bit ? (target_bit - 1ULL) : ~0ULL);
                        int ntot = jdec_popcnt64(span_nz);
                        if (_bc < ntot) { HUIYU_JDEC_UREFILL(); }
                        _bb <<= ntot; _bc -= ntot;
                        if (target_bit == 0ULL) { k = se + 1; break; }
                        if (sz != 0) nz |= target_bit;
                        k = jdec_ctz64(target_bit) + 1;
                    }
                }
                row_nz[bx] = nz;
            }
            if (eobrun > 0) {
                if (k <= se) {
                    uint64_t rem = nz & band_mask & (~0ULL << k);
                    if (rem) {
                        int nrem = jdec_popcnt64(rem);
                        if (_bc < nrem) { HUIYU_JDEC_UREFILL(); }
                        if (rem & HUIYU_JDEC_MASK_4X4) {
                            uint64_t rem_lo = rem & 0x1FFFFFFULL;
                            int nlo = jdec_popcnt64(rem_lo);
                            HUIYU_JDEC_REFINE_4X4_AVX2(blk, rem_lo, nlo);
                        }
                        _bb <<= nrem; _bc -= nrem;
                    }
                }
                eobrun--;
            }
        }
    }
    return 0;
}
#undef HUIYU_JDEC_UREFILL
#undef HUIYU_JDEC_REFINE_4X4_AVX2

static HUIYU_TARGET_AVX2_BMI2 int jdec_decode_prog_ac_scan_bmi2_impl(
    HuiyuJdecComp *cp,
    const HuiyuJdecScan *sc,
    uint32_t width,
    uint32_t height,
    int hmax,
    int vmax,
    int half_scale
) {
    const HuiyuJdecHuff *ahf = &sc->ac_snap[sc->ta[0]];
    if (!ahf->valid || sc->ss < 1 || sc->se > 63 || sc->ss > sc->se || sc->al > 13) return -12;
    if (sc->ah == 0) {
        return jdec_decode_prog_ac_scan_impl(cp, sc, width, height, hmax, vmax, half_scale);
    }
    uint32_t img_bx = (width * (uint32_t)cp->h + (uint32_t)(hmax * 8 - 1)) / (uint32_t)(hmax * 8);
    uint32_t img_by = (height * (uint32_t)cp->v + (uint32_t)(vmax * 8 - 1)) / (uint32_t)(vmax * 8);
    int ss = sc->ss, se = sc->se, al = sc->al;
    int16_t p1 = (int16_t)(1 << al);
    int16_t m1 = (int16_t)(-1 << al);
    int restart_interval = sc->restart_interval;
    int rst_todo = restart_interval;
    int eobrun = 0;
    size_t stride = (size_t)cp->blk_stride;
    uint64_t band_mask = ((se == 63 ? ~0ULL : ((1ULL << (se + 1)) - 1ULL)) & ~((1ULL << ss) - 1ULL));

    HuiyuJdecBits bs = { sc->scan_ptr, sc->scan_end, 0, 0, 0 };
    HUIYU_JREG_LOAD(bs);

    for (uint32_t by = 0; by < img_by; ++by) {
        int16_t *row_blk = cp->coefs + (size_t)by * cp->bx * stride;
        uint64_t *row_nz = cp->nz_masks + (size_t)by * cp->bx;
        for (uint32_t bx = 0; bx < img_bx; ++bx) {
            int16_t *blk = row_blk + (size_t)bx * stride;
            uint64_t nz = row_nz[bx];
            int k = ss;
            if (eobrun == 0) {
                while (k <= se) {
                    int rs;
                    HUIYU_JREG_HUFF(rs, ahf);
                    if (rs < 0) return -13;
                    int r = rs >> 4, sz = rs & 15;
                    int16_t val = 0;
                    if (sz != 0) {
                        if (sz != 1) return -13;
                        int bit;
                        HUIYU_JREG_BIT(bit);
                        val = bit ? p1 : m1;
                    } else if (r != 15) {
                        eobrun = 1 << r;
                        if (r > 0) {
                            if (_bc < r) { HUIYU_JREG_REFILL(); }
                            eobrun += (int)(_bb >> (64 - r));
                            _bb <<= r; _bc -= r;
                        }
                        break;
                    }
                    uint64_t rem_mask = band_mask & (~0ULL << k);
                    uint64_t zeros = (~nz) & rem_mask;
                    uint64_t target_bit = _pdep_u64(1ULL << r, zeros);
                    uint64_t span_nz = nz & rem_mask & (target_bit ? (target_bit - 1ULL) : ~0ULL);
                    if (span_nz) {
                        if (half_scale) {
                            if ((span_nz & HUIYU_JDEC_MASK_4X4) == 0ULL) {
                                int skip = jdec_popcnt64(span_nz);
                                if (_bc >= skip) { _bb <<= skip; _bc -= skip; }
                                else {
                                    while (skip > 0) {
                                        if (_bc < 1) { HUIYU_JREG_REFILL(); if (_bc < 1) break; }
                                        int take = (skip < _bc) ? skip : _bc;
                                        _bb <<= take; _bc -= take; skip -= take;
                                    }
                                }
                            } else {
                                uint64_t lo = span_nz & 0x1FFFFFFULL;
                                uint64_t hi = span_nz >> 25;
                                if (lo) {
                                    int nlo = jdec_popcnt64(lo);
                                    if (_bc < nlo) { HUIYU_JREG_REFILL(); }
                                    if (_bc >= nlo) {
                                        while (lo) {
                                            int idx = jdec_ctz64(lo);
                                            lo &= lo - 1ULL;
                                            int bit = (int)(_bb >> 63);
                                            _bb <<= 1; _bc -= 1;
                                            if ((HUIYU_JDEC_MASK_4X4 >> idx) & 1ULL) {
                                                uint8_t idx4 = HUIYU_JDEC_ZZ_TO_4X4[idx];
                                                int16_t cv = blk[idx4];
                                                int16_t step = (cv < 0) ? m1 : p1;
                                                int msk = (-bit) & -((cv & p1) == 0);
                                                blk[idx4] = (int16_t)(cv + (int16_t)(msk & (int)step));
                                            }
                                        }
                                    } else {
                                        while (lo) {
                                            int idx = jdec_ctz64(lo);
                                            lo &= lo - 1ULL;
                                            int bit;
                                            HUIYU_JREG_BIT(bit);
                                            if (bit && ((HUIYU_JDEC_MASK_4X4 >> idx) & 1ULL)) {
                                                uint8_t idx4 = HUIYU_JDEC_ZZ_TO_4X4[idx];
                                                int16_t cv = blk[idx4];
                                                if ((cv & p1) == 0) blk[idx4] = (int16_t)(cv + ((cv >= 0) ? p1 : m1));
                                            }
                                        }
                                    }
                                }
                                if (hi) {
                                    int skip = jdec_popcnt64(hi);
                                    if (_bc >= skip) { _bb <<= skip; _bc -= skip; }
                                    else {
                                        while (skip > 0) {
                                            if (_bc < 1) { HUIYU_JREG_REFILL(); if (_bc < 1) break; }
                                            int take = (skip < _bc) ? skip : _bc;
                                            _bb <<= take; _bc -= take; skip -= take;
                                        }
                                    }
                                }
                            }
                        } else {
                            int nsp = jdec_popcnt64(span_nz);
                            if (_bc < nsp) { HUIYU_JREG_REFILL(); }
                            if (_bc >= nsp) {
                                while (span_nz) {
                                    int idx = jdec_ctz64(span_nz);
                                    span_nz &= span_nz - 1ULL;
                                    int bit = (int)(_bb >> 63);
                                    _bb <<= 1; _bc -= 1;
                                    int16_t cv = blk[idx];
                                    int16_t step = (cv < 0) ? m1 : p1;
                                    int msk = (-bit) & -((cv & p1) == 0);
                                    blk[idx] = (int16_t)(cv + (int16_t)(msk & (int)step));
                                }
                            } else {
                                while (span_nz) {
                                    int idx = jdec_ctz64(span_nz);
                                    span_nz &= span_nz - 1ULL;
                                    int bit;
                                    HUIYU_JREG_BIT(bit);
                                    if (bit) {
                                        int16_t cv = blk[idx];
                                        if ((cv & p1) == 0) blk[idx] = (int16_t)(cv + ((cv >= 0) ? p1 : m1));
                                    }
                                }
                            }
                        }
                    }
                    if (target_bit == 0ULL) {
                        k = se + 1;
                        break;
                    }
                    int jpos = jdec_ctz64(target_bit);
                    if (val) {
                        nz |= target_bit;
                        if (!half_scale) blk[jpos] = val;
                        else if (target_bit & HUIYU_JDEC_MASK_4X4) blk[HUIYU_JDEC_ZZ_TO_4X4[jpos]] = val;
                    }
                    k = jpos + 1;
                }
                row_nz[bx] = nz;
            }
            if (eobrun > 0) {
                if (k <= se) {
                    uint64_t rem = nz & band_mask & (~0ULL << k);
                    if (rem) {
                        if (half_scale) {
                            if ((rem & HUIYU_JDEC_MASK_4X4) == 0ULL) {
                                int skip = jdec_popcnt64(rem);
                                if (_bc >= skip) { _bb <<= skip; _bc -= skip; }
                                else {
                                    while (skip > 0) {
                                        if (_bc < 1) { HUIYU_JREG_REFILL(); if (_bc < 1) break; }
                                        int take = (skip < _bc) ? skip : _bc;
                                        _bb <<= take; _bc -= take; skip -= take;
                                    }
                                }
                            } else {
                                uint64_t rem_lo = rem & 0x1FFFFFFULL;
                                uint64_t rem_hi = rem >> 25;
                                if (rem_lo) {
                                    int nlo = jdec_popcnt64(rem_lo);
                                    if (_bc < nlo) { HUIYU_JREG_REFILL(); }
                                    if (_bc >= nlo) {
                                        while (rem_lo) {
                                            int idx = jdec_ctz64(rem_lo);
                                            rem_lo &= rem_lo - 1ULL;
                                            int bit = (int)(_bb >> 63);
                                            _bb <<= 1; _bc -= 1;
                                            if ((HUIYU_JDEC_MASK_4X4 >> idx) & 1ULL) {
                                                uint8_t idx4 = HUIYU_JDEC_ZZ_TO_4X4[idx];
                                                int16_t cv = blk[idx4];
                                                int16_t step = (cv < 0) ? m1 : p1;
                                                int msk = (-bit) & -((cv & p1) == 0);
                                                blk[idx4] = (int16_t)(cv + (int16_t)(msk & (int)step));
                                            }
                                        }
                                    } else {
                                        while (rem_lo) {
                                            int idx = jdec_ctz64(rem_lo);
                                            rem_lo &= rem_lo - 1ULL;
                                            int bit;
                                            HUIYU_JREG_BIT(bit);
                                            if (bit && ((HUIYU_JDEC_MASK_4X4 >> idx) & 1ULL)) {
                                                uint8_t idx4 = HUIYU_JDEC_ZZ_TO_4X4[idx];
                                                int16_t cv = blk[idx4];
                                                if ((cv & p1) == 0) blk[idx4] = (int16_t)(cv + ((cv >= 0) ? p1 : m1));
                                            }
                                        }
                                    }
                                }
                                if (rem_hi) {
                                    int skip = jdec_popcnt64(rem_hi);
                                    if (_bc >= skip) { _bb <<= skip; _bc -= skip; }
                                    else {
                                        while (skip > 0) {
                                            if (_bc < 1) { HUIYU_JREG_REFILL(); if (_bc < 1) break; }
                                            int take = (skip < _bc) ? skip : _bc;
                                            _bb <<= take; _bc -= take; skip -= take;
                                        }
                                    }
                                }
                            }
                        } else {
                            int nrem = jdec_popcnt64(rem);
                            if (_bc < nrem) { HUIYU_JREG_REFILL(); }
                            if (_bc >= nrem) {
                                while (rem) {
                                    int idx = jdec_ctz64(rem);
                                    rem &= rem - 1ULL;
                                    int bit = (int)(_bb >> 63);
                                    _bb <<= 1; _bc -= 1;
                                    int16_t cv = blk[idx];
                                    int16_t step = (cv < 0) ? m1 : p1;
                                    int msk = (-bit) & -((cv & p1) == 0);
                                    blk[idx] = (int16_t)(cv + (int16_t)(msk & (int)step));
                                }
                            } else {
                                while (rem) {
                                    int idx = jdec_ctz64(rem);
                                    rem &= rem - 1ULL;
                                    int bit;
                                    HUIYU_JREG_BIT(bit);
                                    if (bit) {
                                        int16_t cv = blk[idx];
                                        if ((cv & p1) == 0) blk[idx] = (int16_t)(cv + ((cv >= 0) ? p1 : m1));
                                    }
                                }
                            }
                        }
                    }
                }
                eobrun--;
            }
            if (restart_interval && --rst_todo == 0) {
                rst_todo = restart_interval;
                _bb = 0; _bc = 0; _bm = 0; eobrun = 0;
            }
        }
    }
    HUIYU_JREG_STORE(bs);
    return 0;
}

static HUIYU_TARGET_AVX2_BMI2 int jdec_decode_prog_ac_scan_bmi2(
    HuiyuJdecComp *cp, const HuiyuJdecScan *sc, uint32_t width, uint32_t height, int hmax, int vmax, int half_scale
) {
    return half_scale
        ? jdec_decode_prog_ac_scan_bmi2_impl(cp, sc, width, height, hmax, vmax, 1)
        : jdec_decode_prog_ac_scan_bmi2_impl(cp, sc, width, height, hmax, vmax, 0);
}

static HUIYU_TARGET_AVX2_BMI int jdec_decode_prog_ac_scan_bmi(
    HuiyuJdecComp *cp, const HuiyuJdecScan *sc, uint32_t width, uint32_t height, int hmax, int vmax, int half_scale
) {
    return half_scale
        ? jdec_decode_prog_ac_scan_impl(cp, sc, width, height, hmax, vmax, 1)
        : jdec_decode_prog_ac_scan_impl(cp, sc, width, height, hmax, vmax, 0);
}
#endif

static int jdec_decode_prog_ac_scan(
    HuiyuJdecComp *cp,
    const HuiyuJdecScan *sc,
    uint32_t width,
    uint32_t height,
    int hmax,
    int vmax,
    int half_scale,
    int use_avx2
) {
#if HUIYU_JPG_HAS_AVX2
    if (use_avx2 >= 2 && half_scale && sc->restart_interval == 0 && sc->unstuff_dst != NULL) {
        return jdec_decode_prog_ac_scan_avx2_half_unstuffed(cp, sc, width, height, hmax, vmax);
    }
    if (use_avx2 >= 2) return jdec_decode_prog_ac_scan_bmi2(cp, sc, width, height, hmax, vmax, half_scale);
    if (use_avx2) return jdec_decode_prog_ac_scan_bmi(cp, sc, width, height, hmax, vmax, half_scale);
#else
    (void)use_avx2;
#endif
    return jdec_decode_prog_ac_scan_impl(cp, sc, width, height, hmax, vmax, half_scale);
}

#define HUIYU_F2F(x) ((int32_t)((x) * 4096.0 + 0.5))

static void jdec_idct_block_scalar(uint8_t out[64], const int16_t zz[64], const uint16_t qt_zz[64], uint64_t nz) {
    if ((nz & ~1ULL) == 0) {
        int32_t v = (((int32_t)zz[0] * (int32_t)qt_zz[0]) + 4) >> 3;
        memset(out, jdec_clamp8(v + 128), 64);
        return;
    }
    int32_t dq[64];
    memset(dq, 0, sizeof(dq));
    dq[0] = (int32_t)zz[0] * (int32_t)qt_zz[0];
    uint64_t m = nz & ~1ULL;
    while (m) {
        int k = jdec_ctz64(m);
        m &= m - 1ULL;
        dq[HUIYU_JDEC_UNZIG[k]] = (int32_t)zz[k] * (int32_t)qt_zz[k];
    }
    int32_t tmp[64];
    for (int i = 0; i < 8; ++i) {
        int32_t s0 = dq[i], s1 = dq[i + 8], s2 = dq[i + 16], s3 = dq[i + 24];
        int32_t s4 = dq[i + 32], s5 = dq[i + 40], s6 = dq[i + 48], s7 = dq[i + 56];
        if ((s1 | s2 | s3 | s4 | s5 | s6 | s7) == 0) {
            int32_t dc = s0 << 2;
            tmp[i] = tmp[i+8] = tmp[i+16] = tmp[i+24] = tmp[i+32] = tmp[i+40] = tmp[i+48] = tmp[i+56] = dc;
            continue;
        }
        int32_t p1 = (s2 + s6) * HUIYU_F2F(0.5411961);
        int32_t t2 = p1 + s6 * HUIYU_F2F(-1.847759065);
        int32_t t3 = p1 + s2 * HUIYU_F2F(0.765366865);
        int32_t t0 = (s0 + s4) * 4096;
        int32_t t1 = (s0 - s4) * 4096;
        int32_t x0 = t0 + t3 + 512, x3 = t0 - t3 + 512;
        int32_t x1 = t1 + t2 + 512, x2 = t1 - t2 + 512;
        int32_t p3 = s7 + s3, p4 = s5 + s1, q1 = s7 + s1, q2 = s5 + s3;
        int32_t p5 = (p3 + p4) * HUIYU_F2F(1.175875602);
        int32_t u0 = s7 * HUIYU_F2F(0.298631336);
        int32_t u1 = s5 * HUIYU_F2F(2.053119869);
        int32_t u2 = s3 * HUIYU_F2F(3.072711026);
        int32_t u3 = s1 * HUIYU_F2F(1.501321110);
        q1 = p5 + q1 * HUIYU_F2F(-0.899976223);
        q2 = p5 + q2 * HUIYU_F2F(-2.562915447);
        p3 = p3 * HUIYU_F2F(-1.961570560);
        p4 = p4 * HUIYU_F2F(-0.390180644);
        u3 += q1 + p4; u2 += q2 + p3; u1 += q2 + p4; u0 += q1 + p3;
        tmp[i +  0] = (x0 + u3) >> 10; tmp[i + 56] = (x0 - u3) >> 10;
        tmp[i +  8] = (x1 + u2) >> 10; tmp[i + 48] = (x1 - u2) >> 10;
        tmp[i + 16] = (x2 + u1) >> 10; tmp[i + 40] = (x2 - u1) >> 10;
        tmp[i + 24] = (x3 + u0) >> 10; tmp[i + 32] = (x3 - u0) >> 10;
    }
    for (int i = 0; i < 8; ++i) {
        const int32_t *r = tmp + i * 8;
        int32_t p1 = (r[2] + r[6]) * HUIYU_F2F(0.5411961);
        int32_t t2 = p1 + r[6] * HUIYU_F2F(-1.847759065);
        int32_t t3 = p1 + r[2] * HUIYU_F2F(0.765366865);
        int32_t t0 = (r[0] + r[4]) * 4096;
        int32_t t1 = (r[0] - r[4]) * 4096;
        int32_t bias = 65536 + (128 << 17);
        int32_t x0 = t0 + t3 + bias, x3 = t0 - t3 + bias;
        int32_t x1 = t1 + t2 + bias, x2 = t1 - t2 + bias;
        int32_t p3 = r[7] + r[3], p4 = r[5] + r[1], q1 = r[7] + r[1], q2 = r[5] + r[3];
        int32_t p5 = (p3 + p4) * HUIYU_F2F(1.175875602);
        int32_t u0 = r[7] * HUIYU_F2F(0.298631336);
        int32_t u1 = r[5] * HUIYU_F2F(2.053119869);
        int32_t u2 = r[3] * HUIYU_F2F(3.072711026);
        int32_t u3 = r[1] * HUIYU_F2F(1.501321110);
        q1 = p5 + q1 * HUIYU_F2F(-0.899976223);
        q2 = p5 + q2 * HUIYU_F2F(-2.562915447);
        p3 = p3 * HUIYU_F2F(-1.961570560);
        p4 = p4 * HUIYU_F2F(-0.390180644);
        u3 += q1 + p4; u2 += q2 + p3; u1 += q2 + p4; u0 += q1 + p3;
        uint8_t *o = out + i * 8;
        o[0] = jdec_clamp8((x0 + u3) >> 17); o[7] = jdec_clamp8((x0 - u3) >> 17);
        o[1] = jdec_clamp8((x1 + u2) >> 17); o[6] = jdec_clamp8((x1 - u2) >> 17);
        o[2] = jdec_clamp8((x2 + u1) >> 17); o[5] = jdec_clamp8((x2 - u1) >> 17);
        o[3] = jdec_clamp8((x3 + u0) >> 17); o[4] = jdec_clamp8((x3 - u0) >> 17);
    }
}

#if HUIYU_JPG_HAS_AVX2
static HUIYU_TARGET_AVX2 void jdec_idct_1d_avx2(
    __m256i s0, __m256i s1, __m256i s2, __m256i s3,
    __m256i s4, __m256i s5, __m256i s6, __m256i s7,
    __m256i *o0, __m256i *o1, __m256i *o2, __m256i *o3,
    __m256i *o4, __m256i *o5, __m256i *o6, __m256i *o7,
    int bias, int shift
) {
    __m256i p1 = _mm256_mullo_epi32(_mm256_add_epi32(s2, s6), _mm256_set1_epi32(HUIYU_F2F(0.5411961)));
    __m256i t2 = _mm256_add_epi32(p1, _mm256_mullo_epi32(s6, _mm256_set1_epi32(HUIYU_F2F(-1.847759065))));
    __m256i t3 = _mm256_add_epi32(p1, _mm256_mullo_epi32(s2, _mm256_set1_epi32(HUIYU_F2F(0.765366865))));
    __m256i t0 = _mm256_slli_epi32(_mm256_add_epi32(s0, s4), 12);
    __m256i t1 = _mm256_slli_epi32(_mm256_sub_epi32(s0, s4), 12);
    __m256i vb = _mm256_set1_epi32(bias);
    __m256i x0 = _mm256_add_epi32(_mm256_add_epi32(t0, t3), vb);
    __m256i x3 = _mm256_add_epi32(_mm256_sub_epi32(t0, t3), vb);
    __m256i x1 = _mm256_add_epi32(_mm256_add_epi32(t1, t2), vb);
    __m256i x2 = _mm256_add_epi32(_mm256_sub_epi32(t1, t2), vb);

    __m256i p3 = _mm256_add_epi32(s7, s3);
    __m256i p4 = _mm256_add_epi32(s5, s1);
    __m256i q1 = _mm256_add_epi32(s7, s1);
    __m256i q2 = _mm256_add_epi32(s5, s3);
    __m256i p5 = _mm256_mullo_epi32(_mm256_add_epi32(p3, p4), _mm256_set1_epi32(HUIYU_F2F(1.175875602)));
    __m256i u0 = _mm256_mullo_epi32(s7, _mm256_set1_epi32(HUIYU_F2F(0.298631336)));
    __m256i u1 = _mm256_mullo_epi32(s5, _mm256_set1_epi32(HUIYU_F2F(2.053119869)));
    __m256i u2 = _mm256_mullo_epi32(s3, _mm256_set1_epi32(HUIYU_F2F(3.072711026)));
    __m256i u3 = _mm256_mullo_epi32(s1, _mm256_set1_epi32(HUIYU_F2F(1.501321110)));
    q1 = _mm256_add_epi32(p5, _mm256_mullo_epi32(q1, _mm256_set1_epi32(HUIYU_F2F(-0.899976223))));
    q2 = _mm256_add_epi32(p5, _mm256_mullo_epi32(q2, _mm256_set1_epi32(HUIYU_F2F(-2.562915447))));
    p3 = _mm256_mullo_epi32(p3, _mm256_set1_epi32(HUIYU_F2F(-1.961570560)));
    p4 = _mm256_mullo_epi32(p4, _mm256_set1_epi32(HUIYU_F2F(-0.390180644)));
    u3 = _mm256_add_epi32(u3, _mm256_add_epi32(q1, p4));
    u2 = _mm256_add_epi32(u2, _mm256_add_epi32(q2, p3));
    u1 = _mm256_add_epi32(u1, _mm256_add_epi32(q2, p4));
    u0 = _mm256_add_epi32(u0, _mm256_add_epi32(q1, p3));

    *o0 = _mm256_srai_epi32(_mm256_add_epi32(x0, u3), shift);
    *o7 = _mm256_srai_epi32(_mm256_sub_epi32(x0, u3), shift);
    *o1 = _mm256_srai_epi32(_mm256_add_epi32(x1, u2), shift);
    *o6 = _mm256_srai_epi32(_mm256_sub_epi32(x1, u2), shift);
    *o2 = _mm256_srai_epi32(_mm256_add_epi32(x2, u1), shift);
    *o5 = _mm256_srai_epi32(_mm256_sub_epi32(x2, u1), shift);
    *o3 = _mm256_srai_epi32(_mm256_add_epi32(x3, u0), shift);
    *o4 = _mm256_srai_epi32(_mm256_sub_epi32(x3, u0), shift);
}

static HUIYU_TARGET_AVX2 void jdec_transpose_8x8_epi32(
    __m256i *r0, __m256i *r1, __m256i *r2, __m256i *r3,
    __m256i *r4, __m256i *r5, __m256i *r6, __m256i *r7
) {
    __m256i t0 = _mm256_unpacklo_epi32(*r0, *r1), t1 = _mm256_unpackhi_epi32(*r0, *r1);
    __m256i t2 = _mm256_unpacklo_epi32(*r2, *r3), t3 = _mm256_unpackhi_epi32(*r2, *r3);
    __m256i t4 = _mm256_unpacklo_epi32(*r4, *r5), t5 = _mm256_unpackhi_epi32(*r4, *r5);
    __m256i t6 = _mm256_unpacklo_epi32(*r6, *r7), t7 = _mm256_unpackhi_epi32(*r6, *r7);
    __m256i s0 = _mm256_unpacklo_epi64(t0, t2), s1 = _mm256_unpackhi_epi64(t0, t2);
    __m256i s2 = _mm256_unpacklo_epi64(t1, t3), s3 = _mm256_unpackhi_epi64(t1, t3);
    __m256i s4 = _mm256_unpacklo_epi64(t4, t6), s5 = _mm256_unpackhi_epi64(t4, t6);
    __m256i s6 = _mm256_unpacklo_epi64(t5, t7), s7 = _mm256_unpackhi_epi64(t5, t7);
    *r0 = _mm256_permute2x128_si256(s0, s4, 0x20);
    *r1 = _mm256_permute2x128_si256(s1, s5, 0x20);
    *r2 = _mm256_permute2x128_si256(s2, s6, 0x20);
    *r3 = _mm256_permute2x128_si256(s3, s7, 0x20);
    *r4 = _mm256_permute2x128_si256(s0, s4, 0x31);
    *r5 = _mm256_permute2x128_si256(s1, s5, 0x31);
    *r6 = _mm256_permute2x128_si256(s2, s6, 0x31);
    *r7 = _mm256_permute2x128_si256(s3, s7, 0x31);
}

static HUIYU_TARGET_AVX2 void jdec_idct_block_avx2(uint8_t out[64], const int16_t zz[64], const uint16_t qt_zz[64], uint64_t nz) {
    if ((nz & ~1ULL) == 0) {
        int32_t v = (((int32_t)zz[0] * (int32_t)qt_zz[0]) + 4) >> 3;
        memset(out, jdec_clamp8(v + 128), 64);
        return;
    }
    int32_t dq[64];
    memset(dq, 0, sizeof(dq));
    dq[0] = (int32_t)zz[0] * (int32_t)qt_zz[0];
    uint64_t m = nz & ~1ULL;
    while (m) {
        int k = jdec_ctz64(m);
        m &= m - 1ULL;
        dq[HUIYU_JDEC_UNZIG[k]] = (int32_t)zz[k] * (int32_t)qt_zz[k];
    }
    __m256i r0 = _mm256_loadu_si256((const __m256i *)(dq + 0));
    __m256i r1 = _mm256_loadu_si256((const __m256i *)(dq + 8));
    __m256i r2 = _mm256_loadu_si256((const __m256i *)(dq + 16));
    __m256i r3 = _mm256_loadu_si256((const __m256i *)(dq + 24));
    __m256i r4 = _mm256_loadu_si256((const __m256i *)(dq + 32));
    __m256i r5 = _mm256_loadu_si256((const __m256i *)(dq + 40));
    __m256i r6 = _mm256_loadu_si256((const __m256i *)(dq + 48));
    __m256i r7 = _mm256_loadu_si256((const __m256i *)(dq + 56));
    __m256i c0, c1, c2, c3, c4, c5, c6, c7;
    jdec_idct_1d_avx2(r0, r1, r2, r3, r4, r5, r6, r7, &c0, &c1, &c2, &c3, &c4, &c5, &c6, &c7, 512, 10);
    jdec_transpose_8x8_epi32(&c0, &c1, &c2, &c3, &c4, &c5, &c6, &c7);
    jdec_idct_1d_avx2(c0, c1, c2, c3, c4, c5, c6, c7, &r0, &r1, &r2, &r3, &r4, &r5, &r6, &r7, 65536 + (128 << 17), 17);
    jdec_transpose_8x8_epi32(&r0, &r1, &r2, &r3, &r4, &r5, &r6, &r7);
    __m128i lo0 = _mm256_castsi256_si128(r0), hi0 = _mm256_extracti128_si256(r0, 1);
    __m128i lo1 = _mm256_castsi256_si128(r1), hi1 = _mm256_extracti128_si256(r1, 1);
    __m128i lo2 = _mm256_castsi256_si128(r2), hi2 = _mm256_extracti128_si256(r2, 1);
    __m128i lo3 = _mm256_castsi256_si128(r3), hi3 = _mm256_extracti128_si256(r3, 1);
    __m128i lo4 = _mm256_castsi256_si128(r4), hi4 = _mm256_extracti128_si256(r4, 1);
    __m128i lo5 = _mm256_castsi256_si128(r5), hi5 = _mm256_extracti128_si256(r5, 1);
    __m128i lo6 = _mm256_castsi256_si128(r6), hi6 = _mm256_extracti128_si256(r6, 1);
    __m128i lo7 = _mm256_castsi256_si128(r7), hi7 = _mm256_extracti128_si256(r7, 1);
    _mm_storeu_si128((__m128i *)(out +  0), _mm_packus_epi16(_mm_packs_epi32(lo0, hi0), _mm_packs_epi32(lo1, hi1)));
    _mm_storeu_si128((__m128i *)(out + 16), _mm_packus_epi16(_mm_packs_epi32(lo2, hi2), _mm_packs_epi32(lo3, hi3)));
    _mm_storeu_si128((__m128i *)(out + 32), _mm_packus_epi16(_mm_packs_epi32(lo4, hi4), _mm_packs_epi32(lo5, hi5)));
    _mm_storeu_si128((__m128i *)(out + 48), _mm_packus_epi16(_mm_packs_epi32(lo6, hi6), _mm_packs_epi32(lo7, hi7)));
}

static void jdec_idct_4x4_block_scalar(uint8_t out[16], const int16_t coef4x4[16], const uint16_t qt4x4[16], uint64_t nz_mask) {
    uint64_t m = nz_mask & HUIYU_JDEC_MASK_4X4;
    if ((m & ~1ULL) == 0ULL) {
        int v = (((int32_t)coef4x4[0] * (int32_t)qt4x4[0] + 4) >> 3) + 128;
        memset(out, jdec_clamp8(v), 16);
        return;
    }
    int32_t b[16];
    for (int i = 0; i < 16; ++i) b[i] = (int32_t)coef4x4[HUIYU_JDEC_RM_TO_P4X4[i]] * (int32_t)qt4x4[i];
    int32_t t[16];
    for (int r = 0; r < 4; ++r) {
        int32_t s0 = b[r * 4 + 0], s1 = b[r * 4 + 1], s2 = b[r * 4 + 2], s3 = b[r * 4 + 3];
        int32_t p0 = (s0 << 12) + 3784 * s2;
        int32_t p1 = (s0 << 12) - 3784 * s2;
        int32_t q0 = 5249 * s1 + 1843 * s3;
        int32_t q1 = 2174 * s1 - 4451 * s3;
        t[r * 4 + 0] = (p0 + q0 + 512) >> 10;
        t[r * 4 + 1] = (p1 + q1 + 512) >> 10;
        t[r * 4 + 2] = (p1 - q1 + 512) >> 10;
        t[r * 4 + 3] = (p0 - q0 + 512) >> 10;
    }
    for (int c = 0; c < 4; ++c) {
        int32_t s0 = t[0 * 4 + c], s1 = t[1 * 4 + c], s2 = t[2 * 4 + c], s3 = t[3 * 4 + c];
        int32_t p0 = (s0 << 12) + 3784 * s2;
        int32_t p1 = (s0 << 12) - 3784 * s2;
        int32_t q0 = 5249 * s1 + 1843 * s3;
        int32_t q1 = 2174 * s1 - 4451 * s3;
        out[0 * 4 + c] = jdec_clamp8(((p0 + q0 + 65536) >> 17) + 128);
        out[1 * 4 + c] = jdec_clamp8(((p1 + q1 + 65536) >> 17) + 128);
        out[2 * 4 + c] = jdec_clamp8(((p1 - q1 + 65536) >> 17) + 128);
        out[3 * 4 + c] = jdec_clamp8(((p0 - q0 + 65536) >> 17) + 128);
    }
}

#if HUIYU_JPG_HAS_AVX2
static HUIYU_TARGET_AVX2 inline void jdec_p4x4_to_rm_rows(
    __m128i c_lo, __m128i c_hi, __m128i *o0, __m128i *o1, __m128i *o2, __m128i *o3
) {
    const __m128i sh0 = _mm_setr_epi8(0,1, 2,3, 10,11, 12,13, -1,-1,-1,-1,-1,-1,-1,-1);
    const __m128i sh1_lo = _mm_setr_epi8(4,5, 8,9, 14,15, -1,-1, -1,-1,-1,-1,-1,-1,-1,-1);
    const __m128i sh1_hi = _mm_setr_epi8(-1,-1, -1,-1, -1,-1, 8,9, -1,-1,-1,-1,-1,-1,-1,-1);
    const __m128i sh2_lo = _mm_setr_epi8(6,7, -1,-1, -1,-1, -1,-1, -1,-1,-1,-1,-1,-1,-1,-1);
    const __m128i sh2_hi = _mm_setr_epi8(-1,-1, 0,1, 6,7, 10,11, -1,-1,-1,-1,-1,-1,-1,-1);
    const __m128i sh3 = _mm_setr_epi8(2,3, 4,5, 12,13, 14,15, -1,-1,-1,-1,-1,-1,-1,-1);
    *o0 = _mm_shuffle_epi8(c_lo, sh0);
    *o1 = _mm_or_si128(_mm_shuffle_epi8(c_lo, sh1_lo), _mm_shuffle_epi8(c_hi, sh1_hi));
    *o2 = _mm_or_si128(_mm_shuffle_epi8(c_lo, sh2_lo), _mm_shuffle_epi8(c_hi, sh2_hi));
    *o3 = _mm_shuffle_epi8(c_hi, sh3);
}

static HUIYU_TARGET_AVX2 void jdec_idct_4x4_block_avx2(uint8_t out[16], const int16_t coef4x4[16], const uint16_t qt4x4[16], uint64_t nz_mask) {
    uint64_t m = nz_mask & HUIYU_JDEC_MASK_4X4;
    if ((m & ~1ULL) == 0ULL) {
        int v = (((int32_t)coef4x4[0] * (int32_t)qt4x4[0] + 4) >> 3) + 128;
        _mm_storeu_si128((__m128i *)out, _mm_set1_epi8((char)jdec_clamp8(v)));
        return;
    }
    __m128i c_lo = _mm_loadu_si128((const __m128i *)(coef4x4 + 0));
    __m128i c_hi = _mm_loadu_si128((const __m128i *)(coef4x4 + 8));
    __m128i rm0, rm1, rm2, rm3;
    jdec_p4x4_to_rm_rows(c_lo, c_hi, &rm0, &rm1, &rm2, &rm3);
    __m128i q_lo = _mm_loadu_si128((const __m128i *)(qt4x4 + 0));
    __m128i q_hi = _mm_loadu_si128((const __m128i *)(qt4x4 + 8));
    __m128i r0 = _mm_mullo_epi32(_mm_cvtepi16_epi32(rm0), _mm_cvtepu16_epi32(q_lo));
    __m128i r1 = _mm_mullo_epi32(_mm_cvtepi16_epi32(rm1), _mm_cvtepu16_epi32(_mm_srli_si128(q_lo, 8)));
    __m128i r2 = _mm_mullo_epi32(_mm_cvtepi16_epi32(rm2), _mm_cvtepu16_epi32(q_hi));
    __m128i r3 = _mm_mullo_epi32(_mm_cvtepi16_epi32(rm3), _mm_cvtepu16_epi32(_mm_srli_si128(q_hi, 8)));
    const __m128i c2 = _mm_set1_epi32(3784);
    const __m128i a1 = _mm_set1_epi32(5249);
    const __m128i b1 = _mm_set1_epi32(2174);
    const __m128i a3 = _mm_set1_epi32(1843);
    const __m128i b3 = _mm_set1_epi32(-4451);
    const __m128i rnd1 = _mm_set1_epi32(512);
    const __m128i rnd2 = _mm_set1_epi32(65536 + (128 << 17));

    __m128i s0 = _mm_slli_epi32(r0, 12);
    __m128i t2 = _mm_mullo_epi32(r2, c2);
    __m128i p0 = _mm_add_epi32(s0, t2);
    __m128i p1 = _mm_sub_epi32(s0, t2);
    __m128i q0 = _mm_add_epi32(_mm_mullo_epi32(r1, a1), _mm_mullo_epi32(r3, a3));
    __m128i q1 = _mm_add_epi32(_mm_mullo_epi32(r1, b1), _mm_mullo_epi32(r3, b3));
    r0 = _mm_srai_epi32(_mm_add_epi32(_mm_add_epi32(p0, q0), rnd1), 10);
    r1 = _mm_srai_epi32(_mm_add_epi32(_mm_add_epi32(p1, q1), rnd1), 10);
    r2 = _mm_srai_epi32(_mm_add_epi32(_mm_sub_epi32(p1, q1), rnd1), 10);
    r3 = _mm_srai_epi32(_mm_add_epi32(_mm_sub_epi32(p0, q0), rnd1), 10);

    __m128i u0 = _mm_unpacklo_epi32(r0, r1);
    __m128i u1 = _mm_unpackhi_epi32(r0, r1);
    __m128i u2 = _mm_unpacklo_epi32(r2, r3);
    __m128i u3 = _mm_unpackhi_epi32(r2, r3);
    r0 = _mm_unpacklo_epi64(u0, u2);
    r1 = _mm_unpackhi_epi64(u0, u2);
    r2 = _mm_unpacklo_epi64(u1, u3);
    r3 = _mm_unpackhi_epi64(u1, u3);

    s0 = _mm_slli_epi32(r0, 12);
    t2 = _mm_mullo_epi32(r2, c2);
    p0 = _mm_add_epi32(s0, t2);
    p1 = _mm_sub_epi32(s0, t2);
    q0 = _mm_add_epi32(_mm_mullo_epi32(r1, a1), _mm_mullo_epi32(r3, a3));
    q1 = _mm_add_epi32(_mm_mullo_epi32(r1, b1), _mm_mullo_epi32(r3, b3));
    r0 = _mm_srai_epi32(_mm_add_epi32(_mm_add_epi32(p0, q0), rnd2), 17);
    r1 = _mm_srai_epi32(_mm_add_epi32(_mm_add_epi32(p1, q1), rnd2), 17);
    r2 = _mm_srai_epi32(_mm_add_epi32(_mm_sub_epi32(p1, q1), rnd2), 17);
    r3 = _mm_srai_epi32(_mm_add_epi32(_mm_sub_epi32(p0, q0), rnd2), 17);

    u0 = _mm_unpacklo_epi32(r0, r1);
    u1 = _mm_unpackhi_epi32(r0, r1);
    u2 = _mm_unpacklo_epi32(r2, r3);
    u3 = _mm_unpackhi_epi32(r2, r3);
    r0 = _mm_unpacklo_epi64(u0, u2);
    r1 = _mm_unpackhi_epi64(u0, u2);
    r2 = _mm_unpacklo_epi64(u1, u3);
    r3 = _mm_unpackhi_epi64(u1, u3);

    __m128i p01 = _mm_packs_epi32(r0, r1);
    __m128i p23 = _mm_packs_epi32(r2, r3);
    _mm_storeu_si128((__m128i *)out, _mm_packus_epi16(p01, p23));
}

/* Dual 4x4 IDCT in one 256-bit AVX2 pass (e.g. Cb in low lane, Cr in high lane). */
static HUIYU_TARGET_AVX2 void jdec_idct_4x4_pair_avx2(
    uint8_t out_a[16], const int16_t coef_a[16], const uint16_t qt_a[16], uint64_t nz_a,
    uint8_t out_b[16], const int16_t coef_b[16], const uint16_t qt_b[16], uint64_t nz_b
) {
    uint64_t ma = nz_a & HUIYU_JDEC_MASK_4X4;
    uint64_t mb = nz_b & HUIYU_JDEC_MASK_4X4;
    if ((ma & ~1ULL) == 0ULL && (mb & ~1ULL) == 0ULL) {
        int va = (((int32_t)coef_a[0] * (int32_t)qt_a[0] + 4) >> 3) + 128;
        int vb = (((int32_t)coef_b[0] * (int32_t)qt_b[0] + 4) >> 3) + 128;
        _mm_storeu_si128((__m128i *)out_a, _mm_set1_epi8((char)jdec_clamp8(va)));
        _mm_storeu_si128((__m128i *)out_b, _mm_set1_epi8((char)jdec_clamp8(vb)));
        return;
    }
    __m128i ca0 = _mm_loadu_si128((const __m128i *)(coef_a + 0));
    __m128i ca1 = _mm_loadu_si128((const __m128i *)(coef_a + 8));
    __m128i qa0 = _mm_loadu_si128((const __m128i *)(qt_a + 0));
    __m128i qa1 = _mm_loadu_si128((const __m128i *)(qt_a + 8));
    __m128i cb0 = _mm_loadu_si128((const __m128i *)(coef_b + 0));
    __m128i cb1 = _mm_loadu_si128((const __m128i *)(coef_b + 8));
    __m128i qb0 = _mm_loadu_si128((const __m128i *)(qt_b + 0));
    __m128i qb1 = _mm_loadu_si128((const __m128i *)(qt_b + 8));
    __m128i ra0, ra1, ra2, ra3, rb0, rb1, rb2, rb3;
    jdec_p4x4_to_rm_rows(ca0, ca1, &ra0, &ra1, &ra2, &ra3);
    jdec_p4x4_to_rm_rows(cb0, cb1, &rb0, &rb1, &rb2, &rb3);

    __m256i r0 = _mm256_mullo_epi32(
        _mm256_set_m128i(_mm_cvtepi16_epi32(rb0), _mm_cvtepi16_epi32(ra0)),
        _mm256_set_m128i(_mm_cvtepu16_epi32(qb0), _mm_cvtepu16_epi32(qa0)));
    __m256i r1 = _mm256_mullo_epi32(
        _mm256_set_m128i(_mm_cvtepi16_epi32(rb1), _mm_cvtepi16_epi32(ra1)),
        _mm256_set_m128i(_mm_cvtepu16_epi32(_mm_srli_si128(qb0, 8)), _mm_cvtepu16_epi32(_mm_srli_si128(qa0, 8))));
    __m256i r2 = _mm256_mullo_epi32(
        _mm256_set_m128i(_mm_cvtepi16_epi32(rb2), _mm_cvtepi16_epi32(ra2)),
        _mm256_set_m128i(_mm_cvtepu16_epi32(qb1), _mm_cvtepu16_epi32(qa1)));
    __m256i r3 = _mm256_mullo_epi32(
        _mm256_set_m128i(_mm_cvtepi16_epi32(rb3), _mm_cvtepi16_epi32(ra3)),
        _mm256_set_m128i(_mm_cvtepu16_epi32(_mm_srli_si128(qb1, 8)), _mm_cvtepu16_epi32(_mm_srli_si128(qa1, 8))));

    const __m256i c2 = _mm256_set1_epi32(3784);
    const __m256i a1 = _mm256_set1_epi32(5249);
    const __m256i b1 = _mm256_set1_epi32(2174);
    const __m256i a3 = _mm256_set1_epi32(1843);
    const __m256i b3 = _mm256_set1_epi32(-4451);
    const __m256i rnd1 = _mm256_set1_epi32(512);
    const __m256i rnd2 = _mm256_set1_epi32(65536 + (128 << 17));

    __m256i s0 = _mm256_slli_epi32(r0, 12);
    __m256i t2 = _mm256_mullo_epi32(r2, c2);
    __m256i p0 = _mm256_add_epi32(s0, t2);
    __m256i p1 = _mm256_sub_epi32(s0, t2);
    __m256i q0 = _mm256_add_epi32(_mm256_mullo_epi32(r1, a1), _mm256_mullo_epi32(r3, a3));
    __m256i q1 = _mm256_add_epi32(_mm256_mullo_epi32(r1, b1), _mm256_mullo_epi32(r3, b3));
    r0 = _mm256_srai_epi32(_mm256_add_epi32(_mm256_add_epi32(p0, q0), rnd1), 10);
    r1 = _mm256_srai_epi32(_mm256_add_epi32(_mm256_add_epi32(p1, q1), rnd1), 10);
    r2 = _mm256_srai_epi32(_mm256_add_epi32(_mm256_sub_epi32(p1, q1), rnd1), 10);
    r3 = _mm256_srai_epi32(_mm256_add_epi32(_mm256_sub_epi32(p0, q0), rnd1), 10);

    __m256i u0 = _mm256_unpacklo_epi32(r0, r1);
    __m256i u1 = _mm256_unpackhi_epi32(r0, r1);
    __m256i u2 = _mm256_unpacklo_epi32(r2, r3);
    __m256i u3 = _mm256_unpackhi_epi32(r2, r3);
    r0 = _mm256_unpacklo_epi64(u0, u2);
    r1 = _mm256_unpackhi_epi64(u0, u2);
    r2 = _mm256_unpacklo_epi64(u1, u3);
    r3 = _mm256_unpackhi_epi64(u1, u3);

    s0 = _mm256_slli_epi32(r0, 12);
    t2 = _mm256_mullo_epi32(r2, c2);
    p0 = _mm256_add_epi32(s0, t2);
    p1 = _mm256_sub_epi32(s0, t2);
    q0 = _mm256_add_epi32(_mm256_mullo_epi32(r1, a1), _mm256_mullo_epi32(r3, a3));
    q1 = _mm256_add_epi32(_mm256_mullo_epi32(r1, b1), _mm256_mullo_epi32(r3, b3));
    r0 = _mm256_srai_epi32(_mm256_add_epi32(_mm256_add_epi32(p0, q0), rnd2), 17);
    r1 = _mm256_srai_epi32(_mm256_add_epi32(_mm256_add_epi32(p1, q1), rnd2), 17);
    r2 = _mm256_srai_epi32(_mm256_add_epi32(_mm256_sub_epi32(p1, q1), rnd2), 17);
    r3 = _mm256_srai_epi32(_mm256_add_epi32(_mm256_sub_epi32(p0, q0), rnd2), 17);

    u0 = _mm256_unpacklo_epi32(r0, r1);
    u1 = _mm256_unpackhi_epi32(r0, r1);
    u2 = _mm256_unpacklo_epi32(r2, r3);
    u3 = _mm256_unpackhi_epi32(r2, r3);
    r0 = _mm256_unpacklo_epi64(u0, u2);
    r1 = _mm256_unpackhi_epi64(u0, u2);
    r2 = _mm256_unpacklo_epi64(u1, u3);
    r3 = _mm256_unpackhi_epi64(u1, u3);

    __m256i p01 = _mm256_packs_epi32(r0, r1);
    __m256i p23 = _mm256_packs_epi32(r2, r3);
    __m256i packed = _mm256_packus_epi16(p01, p23);
    _mm_storeu_si128((__m128i *)out_a, _mm256_castsi256_si128(packed));
    _mm_storeu_si128((__m128i *)out_b, _mm256_extracti128_si256(packed, 1));
}

static HUIYU_TARGET_AVX2 inline void jdec_ycbcr4x4_store_rgb24_avx2(
    uint8_t *rgb_base, size_t row_stride,
    const uint8_t y16[16], const uint8_t cb16[16], const uint8_t cr16[16]
) {
    const __m128i shuf_rgb = _mm_setr_epi8(0, 4, 8, 1, 5, 9, 2, 6, 10, 3, 7, 11, -1, -1, -1, -1);
    const __m256i vrnd = _mm256_set1_epi32(32768);
    const __m256i v128 = _mm256_set1_epi32(128);
    for (int half = 0; half < 2; ++half) {
        int off = half * 8;
        __m256i vY  = _mm256_cvtepu8_epi32(_mm_loadl_epi64((const __m128i *)(y16 + off)));
        __m256i vCb = _mm256_sub_epi32(_mm256_cvtepu8_epi32(_mm_loadl_epi64((const __m128i *)(cb16 + off))), v128);
        __m256i vCr = _mm256_sub_epi32(_mm256_cvtepu8_epi32(_mm_loadl_epi64((const __m128i *)(cr16 + off))), v128);
        __m256i vR = _mm256_add_epi32(vY, _mm256_srai_epi32(_mm256_add_epi32(_mm256_mullo_epi32(vCr, _mm256_set1_epi32(91881)), vrnd), 16));
        __m256i vG = _mm256_sub_epi32(vY, _mm256_srai_epi32(_mm256_add_epi32(
            _mm256_add_epi32(_mm256_mullo_epi32(vCb, _mm256_set1_epi32(22554)), _mm256_mullo_epi32(vCr, _mm256_set1_epi32(46802))), vrnd), 16));
        __m256i vB = _mm256_add_epi32(vY, _mm256_srai_epi32(_mm256_add_epi32(_mm256_mullo_epi32(vCb, _mm256_set1_epi32(116130)), vrnd), 16));

        __m128i r8 = _mm_packus_epi16(_mm_packs_epi32(_mm256_castsi256_si128(vR), _mm256_extracti128_si256(vR, 1)), _mm_setzero_si128());
        __m128i g8 = _mm_packus_epi16(_mm_packs_epi32(_mm256_castsi256_si128(vG), _mm256_extracti128_si256(vG, 1)), _mm_setzero_si128());
        __m128i b8 = _mm_packus_epi16(_mm_packs_epi32(_mm256_castsi256_si128(vB), _mm256_extracti128_si256(vB, 1)), _mm_setzero_si128());

        __m128i rg0 = _mm_unpacklo_epi32(r8, g8);
        __m128i rgb0 = _mm_shuffle_epi8(_mm_unpacklo_epi64(rg0, b8), shuf_rgb);
        uint8_t *d0 = rgb_base + (size_t)(half * 2 + 0) * row_stride;
        _mm_storel_epi64((__m128i *)d0, rgb0);
        uint32_t hi0 = (uint32_t)_mm_extract_epi32(rgb0, 2);
        memcpy(d0 + 8u, &hi0, 4u);

        __m128i r4 = _mm_srli_si128(r8, 4), g4 = _mm_srli_si128(g8, 4), b4 = _mm_srli_si128(b8, 4);
        __m128i rg1 = _mm_unpacklo_epi32(r4, g4);
        __m128i rgb1 = _mm_shuffle_epi8(_mm_unpacklo_epi64(rg1, b4), shuf_rgb);
        uint8_t *d1 = rgb_base + (size_t)(half * 2 + 1) * row_stride;
        _mm_storel_epi64((__m128i *)d1, rgb1);
        uint32_t hi1 = (uint32_t)_mm_extract_epi32(rgb1, 2);
        memcpy(d1 + 8u, &hi1, 4u);
    }
}

static HUIYU_TARGET_AVX2 inline void jdec_ycbcr8_to_rgb_planar_avx2(
    const uint8_t *y8, const uint8_t *cb8, const uint8_t *cr8,
    uint8_t r_out[8], uint8_t g_out[8], uint8_t b_out[8]
) {
    __m256i vY  = _mm256_cvtepu8_epi32(_mm_loadl_epi64((const __m128i *)y8));
    __m256i vCb = _mm256_sub_epi32(_mm256_cvtepu8_epi32(_mm_loadl_epi64((const __m128i *)cb8)), _mm256_set1_epi32(128));
    __m256i vCr = _mm256_sub_epi32(_mm256_cvtepu8_epi32(_mm_loadl_epi64((const __m128i *)cr8)), _mm256_set1_epi32(128));
    const __m256i vrnd = _mm256_set1_epi32(32768);
    __m256i vR = _mm256_add_epi32(vY, _mm256_srai_epi32(_mm256_add_epi32(_mm256_mullo_epi32(vCr, _mm256_set1_epi32(91881)), vrnd), 16));
    __m256i vG = _mm256_sub_epi32(vY, _mm256_srai_epi32(_mm256_add_epi32(
        _mm256_add_epi32(_mm256_mullo_epi32(vCb, _mm256_set1_epi32(22554)), _mm256_mullo_epi32(vCr, _mm256_set1_epi32(46802))), vrnd), 16));
    __m256i vB = _mm256_add_epi32(vY, _mm256_srai_epi32(_mm256_add_epi32(_mm256_mullo_epi32(vCb, _mm256_set1_epi32(116130)), vrnd), 16));

    __m128i r16 = _mm_packs_epi32(_mm256_castsi256_si128(vR), _mm256_extracti128_si256(vR, 1));
    __m128i g16 = _mm_packs_epi32(_mm256_castsi256_si128(vG), _mm256_extracti128_si256(vG, 1));
    __m128i b16 = _mm_packs_epi32(_mm256_castsi256_si128(vB), _mm256_extracti128_si256(vB, 1));
    _mm_storel_epi64((__m128i *)r_out, _mm_packus_epi16(r16, r16));
    _mm_storel_epi64((__m128i *)g_out, _mm_packus_epi16(g16, g16));
    _mm_storel_epi64((__m128i *)b_out, _mm_packus_epi16(b16, b16));
}

static HUIYU_TARGET_AVX2 inline void jdec_ycbcr8_to_rgb24_avx2(
    uint8_t *dst, const uint8_t *y8, const uint8_t *cb8, const uint8_t *cr8
) {
    uint8_t rr[8], gg[8], bb[8];
    jdec_ycbcr8_to_rgb_planar_avx2(y8, cb8, cr8, rr, gg, bb);
    for (int i = 0; i < 8; ++i) {
        dst[i * 3 + 0] = rr[i];
        dst[i * 3 + 1] = gg[i];
        dst[i * 3 + 2] = bb[i];
    }
}
#endif

static HUIYU_TARGET_AVX2 const uint8_t *jdec_find_scan_end_avx2(const uint8_t *p, const uint8_t *end) {
    const __m256i vff = _mm256_set1_epi8((char)0xFF);
    while (p + 33 <= end) {
        uint32_t mask = (uint32_t)_mm256_movemask_epi8(
            _mm256_cmpeq_epi8(_mm256_loadu_si256((const __m256i *)p), vff)
        );
        if (!mask) { p += 32; continue; }
        while (mask) {
            int bit = jdec_ctz64((uint64_t)mask);
            mask &= mask - 1u;
            uint8_t next = p[bit + 1];
            if (next != 0x00 && next != 0xFF && !(next >= 0xD0 && next <= 0xD7)) {
                return p + bit;
            }
        }
        p += 32;
    }
    while (p + 1 < end) {
        if (p[0] == 0xFF && p[1] != 0x00 && p[1] != 0xFF && !(p[1] >= 0xD0 && p[1] <= 0xD7)) return p;
        p++;
    }
    return end;
}
#endif

static const uint8_t *jdec_find_scan_end(const uint8_t *p, const uint8_t *end, int use_avx2) {
#if HUIYU_JPG_HAS_AVX2
    if (use_avx2) return jdec_find_scan_end_avx2(p, end);
#else
    (void)use_avx2;
#endif
    while (p + 1 < end) {
        if (p[0] == 0xFF && p[1] != 0x00 && p[1] != 0xFF && !(p[1] >= 0xD0 && p[1] <= 0xD7)) return p;
        p++;
    }
    return end;
}

typedef struct {
    HuiyuJdecComp *comp;
    const HuiyuJdecScan *scans;
    int nscans;
    uint32_t width, height, mcu_w, mcu_h;
    int hmax, vmax;
    int half_scale;
    int use_avx2;
    volatile int32_t rc[4];
} HuiyuJdecProgPoolCtx;

static void jdec_prog_pool_task(uint32_t worker_idx, void *arg) {
    HuiyuJdecProgPoolCtx *ctx = (HuiyuJdecProgPoolCtx *)arg;
    int kind = (int)worker_idx;
    int rc = 0;
    for (int i = 0; i < ctx->nscans; ++i) {
        const HuiyuJdecScan *sc = &ctx->scans[i];
        if (kind == 0) {
            if (sc->ss == 0) {
                rc = jdec_decode_prog_dc_scan(ctx->comp, sc, ctx->width, ctx->height, ctx->mcu_w, ctx->mcu_h, ctx->hmax, ctx->vmax);
                if (rc != 0) break;
            }
        } else {
            int target_c = kind - 1;
            if (sc->ss > 0 && sc->ns == 1 && sc->order[0] == target_c) {
                rc = jdec_decode_prog_ac_scan(&ctx->comp[target_c], sc, ctx->width, ctx->height, ctx->hmax, ctx->vmax, ctx->half_scale, ctx->use_avx2);
                if (rc != 0) break;
            }
        }
    }
    ctx->rc[kind] = rc;
}

typedef struct {
    HuiyuJdecComp *comp;
    uint16_t (*qt_zz)[64];
    uint16_t (*qt_4x4)[16];
    uint8_t *rgb;
    uint32_t width, height, mcu_w, mcu_h;
    int ncomp, hmax, vmax, is_rgb, use_avx2, half_scale;
    uint32_t workers;
} HuiyuJdecIdctPoolCtx;

static void jdec_idct_pool_task(uint32_t worker_idx, void *arg) {
    HuiyuJdecIdctPoolCtx *j = (HuiyuJdecIdctPoolCtx *)arg;
    uint32_t my0 = (j->mcu_h * worker_idx) / j->workers;
    uint32_t my1 = (j->mcu_h * (worker_idx + 1u)) / j->workers;
    uint32_t mcu_px_w = (uint32_t)(j->hmax * 8);
    uint32_t mcu_px_h = (uint32_t)(j->vmax * 8);

    if (j->half_scale && j->ncomp == 3 && j->hmax == 1 && j->vmax == 1) {
        const uint16_t *qt0 = j->qt_4x4[j->comp[0].tq];
        const uint16_t *qt1 = j->qt_4x4[j->comp[1].tq];
        const uint16_t *qt2 = j->qt_4x4[j->comp[2].tq];
        uint32_t hw = (j->width + 1u) / 2u;
        uint32_t hh = (j->height + 1u) / 2u;
        for (uint32_t by = my0; by < my1; ++by) {
            uint32_t y0 = by * 4u;
            uint32_t y_lim = (y0 + 4u <= hh) ? 4u : (hh - y0);
            for (uint32_t bx = 0; bx < j->mcu_w; ++bx) {
                uint8_t yb[16], cbb[16], crb[16];
                size_t bi = (size_t)by * j->mcu_w + bx;
#if HUIYU_JPG_HAS_AVX2
                if (j->use_avx2) {
                    jdec_idct_4x4_block_avx2(yb, j->comp[0].coefs + bi * 16u, qt0, j->comp[0].nz_masks[bi]);
                    jdec_idct_4x4_pair_avx2(
                        cbb, j->comp[1].coefs + bi * 16u, qt1, j->comp[1].nz_masks[bi],
                        crb, j->comp[2].coefs + bi * 16u, qt2, j->comp[2].nz_masks[bi]
                    );
                } else
#endif
                {
                    jdec_idct_4x4_block_scalar(yb,  j->comp[0].coefs + bi * 16u, qt0, j->comp[0].nz_masks[bi]);
                    jdec_idct_4x4_block_scalar(cbb, j->comp[1].coefs + bi * 16u, qt1, j->comp[1].nz_masks[bi]);
                    jdec_idct_4x4_block_scalar(crb, j->comp[2].coefs + bi * 16u, qt2, j->comp[2].nz_masks[bi]);
                }
                uint32_t x0 = bx * 4u;
                uint32_t x_lim = (x0 + 4u <= hw) ? 4u : (hw - x0);
#if HUIYU_JPG_HAS_AVX2
                if (j->use_avx2 && !j->is_rgb && x_lim == 4u && y_lim == 4u) {
                    jdec_ycbcr4x4_store_rgb24_avx2(
                        j->rgb + ((size_t)y0 * hw + x0) * 3u, (size_t)hw * 3u, yb, cbb, crb
                    );
                    continue;
                }
#endif
                for (uint32_t py = 0; py < y_lim; ++py) {
                    uint8_t *dst = j->rgb + ((size_t)(y0 + py) * hw + x0) * 3u;
                    if (j->is_rgb) {
                        for (uint32_t px = 0; px < x_lim; ++px) {
                            dst[px * 3 + 0] = yb[py * 4 + px];
                            dst[px * 3 + 1] = cbb[py * 4 + px];
                            dst[px * 3 + 2] = crb[py * 4 + px];
                        }
                    } else {
                        for (uint32_t px = 0; px < x_lim; ++px) {
                            int Y = yb[py * 4 + px];
                            int Cb = cbb[py * 4 + px] - 128;
                            int Cr = crb[py * 4 + px] - 128;
                            dst[px * 3 + 0] = jdec_clamp8(Y + ((91881 * Cr + 32768) >> 16));
                            dst[px * 3 + 1] = jdec_clamp8(Y - ((22554 * Cb + 46802 * Cr + 32768) >> 16));
                            dst[px * 3 + 2] = jdec_clamp8(Y + ((116130 * Cb + 32768) >> 16));
                        }
                    }
                }
            }
        }
        return;
    }

    if (j->ncomp == 3 && j->hmax == 1 && j->vmax == 1) {
        const uint16_t *qt0 = j->qt_zz[j->comp[0].tq];
        const uint16_t *qt1 = j->qt_zz[j->comp[1].tq];
        const uint16_t *qt2 = j->qt_zz[j->comp[2].tq];
        for (uint32_t by = my0; by < my1; ++by) {
            uint32_t y0 = by * 8u;
            uint32_t y_lim = (y0 + 8u <= j->height) ? 8u : (j->height - y0);
            for (uint32_t bx = 0; bx < j->mcu_w; ++bx) {
                uint8_t yb[64], cbb[64], crb[64];
                size_t bi = (size_t)by * j->mcu_w + bx;
#if HUIYU_JPG_HAS_AVX2
                if (j->use_avx2) {
                    jdec_idct_block_avx2(yb,  j->comp[0].coefs + bi * 64u, qt0, j->comp[0].nz_masks[bi]);
                    jdec_idct_block_avx2(cbb, j->comp[1].coefs + bi * 64u, qt1, j->comp[1].nz_masks[bi]);
                    jdec_idct_block_avx2(crb, j->comp[2].coefs + bi * 64u, qt2, j->comp[2].nz_masks[bi]);
                } else
#endif
                {
                    jdec_idct_block_scalar(yb,  j->comp[0].coefs + bi * 64u, qt0, j->comp[0].nz_masks[bi]);
                    jdec_idct_block_scalar(cbb, j->comp[1].coefs + bi * 64u, qt1, j->comp[1].nz_masks[bi]);
                    jdec_idct_block_scalar(crb, j->comp[2].coefs + bi * 64u, qt2, j->comp[2].nz_masks[bi]);
                }
                uint32_t x0 = bx * 8u;
                uint32_t x_lim = (x0 + 8u <= j->width) ? 8u : (j->width - x0);
                for (uint32_t py = 0; py < y_lim; ++py) {
                    uint8_t *dst = j->rgb + ((size_t)(y0 + py) * j->width + x0) * 3u;
                    if (j->is_rgb) {
                        for (uint32_t px = 0; px < x_lim; ++px) {
                            dst[px * 3 + 0] = yb[py * 8 + px];
                            dst[px * 3 + 1] = cbb[py * 8 + px];
                            dst[px * 3 + 2] = crb[py * 8 + px];
                        }
                    }
#if HUIYU_JPG_HAS_AVX2
                    else if (j->use_avx2 && x_lim == 8u) {
                        jdec_ycbcr8_to_rgb24_avx2(dst, yb + py * 8, cbb + py * 8, crb + py * 8);
                    }
#endif
                    else {
                        for (uint32_t px = 0; px < x_lim; ++px) {
                            int Y = yb[py * 8 + px];
                            int Cb = cbb[py * 8 + px] - 128;
                            int Cr = crb[py * 8 + px] - 128;
                            dst[px * 3 + 0] = jdec_clamp8(Y + ((91881 * Cr + 32768) >> 16));
                            dst[px * 3 + 1] = jdec_clamp8(Y - ((22554 * Cb + 46802 * Cr + 32768) >> 16));
                            dst[px * 3 + 2] = jdec_clamp8(Y + ((116130 * Cb + 32768) >> 16));
                        }
                    }
                }
            }
        }
        return;
    }

    /* General path: 4:2:0, 4:2:2, 4:4:0, or 1-component grayscale */
    for (uint32_t my = my0; my < my1; ++my) {
        uint32_t y0 = my * mcu_px_h;
        uint32_t y_lim = (y0 + mcu_px_h <= j->height) ? mcu_px_h : (j->height - y0);
        for (uint32_t mx = 0; mx < j->mcu_w; ++mx) {
            uint8_t plane[3][256]; /* up to 16x16 per component */
            for (int c = 0; c < j->ncomp; ++c) {
                HuiyuJdecComp *cp = &j->comp[c];
                const uint16_t *qt = j->qt_zz[cp->tq];
                int cw = cp->h * 8;
                for (int bv = 0; bv < cp->v; ++bv) {
                    for (int bh = 0; bh < cp->h; ++bh) {
                        uint8_t blk[64];
                        uint32_t bx = mx * (uint32_t)cp->h + (uint32_t)bh;
                        uint32_t by = my * (uint32_t)cp->v + (uint32_t)bv;
                        size_t bi = (size_t)by * cp->bx + bx;
#if HUIYU_JPG_HAS_AVX2
                        if (j->use_avx2) jdec_idct_block_avx2(blk, cp->coefs + bi * 64u, qt, cp->nz_masks[bi]);
                        else
#endif
                        jdec_idct_block_scalar(blk, cp->coefs + bi * 64u, qt, cp->nz_masks[bi]);
                        for (int r = 0; r < 8; ++r) {
                            memcpy(&plane[c][(bv * 8 + r) * cw + bh * 8], blk + r * 8, 8);
                        }
                    }
                }
            }
            uint32_t x0 = mx * mcu_px_w;
            uint32_t x_lim = (x0 + mcu_px_w <= j->width) ? mcu_px_w : (j->width - x0);
            for (uint32_t py = 0; py < y_lim; ++py) {
                uint8_t *dst = j->rgb + ((size_t)(y0 + py) * j->width + x0) * 3u;
                if (j->ncomp == 1) {
                    int cw0 = j->comp[0].h * 8;
                    uint32_t sy = (py * (uint32_t)j->comp[0].v) / (uint32_t)j->vmax;
                    for (uint32_t px = 0; px < x_lim; ++px) {
                        uint32_t sx = (px * (uint32_t)j->comp[0].h) / (uint32_t)j->hmax;
                        uint8_t g = plane[0][sy * (uint32_t)cw0 + sx];
                        dst[px * 3 + 0] = g; dst[px * 3 + 1] = g; dst[px * 3 + 2] = g;
                    }
                } else {
                    int cw0 = j->comp[0].h * 8, cw1 = j->comp[1].h * 8, cw2 = j->comp[2].h * 8;
                    uint32_t sy0 = (py * (uint32_t)j->comp[0].v) / (uint32_t)j->vmax;
                    uint32_t sy1 = (py * (uint32_t)j->comp[1].v) / (uint32_t)j->vmax;
                    uint32_t sy2 = (py * (uint32_t)j->comp[2].v) / (uint32_t)j->vmax;
                    for (uint32_t px = 0; px < x_lim; ++px) {
                        uint32_t sx0 = (px * (uint32_t)j->comp[0].h) / (uint32_t)j->hmax;
                        uint32_t sx1 = (px * (uint32_t)j->comp[1].h) / (uint32_t)j->hmax;
                        uint32_t sx2 = (px * (uint32_t)j->comp[2].h) / (uint32_t)j->hmax;
                        uint8_t v0 = plane[0][sy0 * (uint32_t)cw0 + sx0];
                        uint8_t v1 = plane[1][sy1 * (uint32_t)cw1 + sx1];
                        uint8_t v2 = plane[2][sy2 * (uint32_t)cw2 + sx2];
                        if (j->is_rgb) {
                            dst[px * 3 + 0] = v0; dst[px * 3 + 1] = v1; dst[px * 3 + 2] = v2;
                        } else {
                            int Y = v0, Cb = (int)v1 - 128, Cr = (int)v2 - 128;
                            dst[px * 3 + 0] = jdec_clamp8(Y + ((91881 * Cr + 32768) >> 16));
                            dst[px * 3 + 1] = jdec_clamp8(Y - ((22554 * Cb + 46802 * Cr + 32768) >> 16));
                            dst[px * 3 + 2] = jdec_clamp8(Y + ((116130 * Cb + 32768) >> 16));
                        }
                    }
                }
            }
        }
    }
}

typedef struct {
    int16_t *coef_buf;
    size_t coef_cap;
    uint64_t *nz_buf;
    size_t nz_cap;
    HuiyuJdecScan *scans_buf;
    uint8_t *file_buf;
    size_t file_cap;
    uint8_t *rgb_buf;
    size_t rgb_cap;
    uint8_t *resized_buf;
    size_t resized_cap;
    uint8_t *enc_buf;
    size_t enc_cap;
    uint8_t *jpg_raw_buf;
    size_t jpg_raw_cap;
    uint8_t *unstuff_buf;
    size_t unstuff_cap;
    HuiyuLanczosCache lanczos_cache;
} HuiyuJdecScratch;

static int32_t huiyu_sd_decode_jpeg_rgb8_core(
    const uint8_t *data,
    uint64_t len,
    uint8_t **out_rgb_alloc,
    uint8_t *out_rgb_fixed,
    uint64_t out_rgb_cap,
    uint32_t *out_w,
    uint32_t *out_h,
    int allow_pool,
    uint32_t target_max_w,
    int reuse_rgb_scratch,
    HuiyuJdecScan *scans,
    HuiyuJdecScratch *scratch
) {
    if (!data || len < 4u || data[0] != 0xFFu || data[1] != 0xD8u || !out_w || !out_h) return -1;
    uint16_t qt_zz[4][64];
    int qvalid[4] = { 0, 0, 0, 0 };
    HuiyuJdecHuff dc_huff[4], ac_huff[4];
    memset(dc_huff, 0, sizeof(dc_huff));
    memset(ac_huff, 0, sizeof(ac_huff));
    HuiyuJdecComp comp[3];
    memset(comp, 0, sizeof(comp));
    int nscans = 0;
    int ncomp = 0, progressive = 0, restart_interval = 0, adobe_transform = -1;
    uint32_t width = 0, height = 0, mcu_w = 0, mcu_h = 0;
    int hmax = 1, vmax = 1;
    int use_avx2 = 0;
#if HUIYU_JPG_HAS_AVX2
    use_avx2 = huiyu_cpu_has_avx2_bmi2_fma() ? 2 : huiyu_cpu_has_avx2();
#endif

    const uint8_t *p = data + 2;
    const uint8_t *end = data + len;
    while (p < end) {
        while (p < end && *p != 0xFFu) p++;
        while (p < end && *p == 0xFFu) p++;
        if (p >= end) break;
        uint8_t m = *p++;
        if (m == 0xD9u) break;
        if (m == 0x00u || (m >= 0xD0u && m <= 0xD7u) || m == 0x01u) continue;
        if (p + 2 > end) return -2;
        uint16_t seg_len = (uint16_t)((p[0] << 8) | p[1]);
        if (seg_len < 2 || p + seg_len > end) return -3;
        const uint8_t *seg = p + 2;
        const uint8_t *seg_end = p + seg_len;
        p = seg_end;

        if (m == 0xDBu) {
            while (seg < seg_end) {
                uint8_t pq_tq = *seg++;
                int pq = pq_tq >> 4, tq = pq_tq & 15;
                if (tq > 3) return -4;
                if (pq == 0) {
                    if (seg + 64 > seg_end) return -4;
                    for (int i = 0; i < 64; ++i) qt_zz[tq][i] = seg[i];
                    seg += 64;
                } else {
                    if (seg + 128 > seg_end) return -4;
                    for (int i = 0; i < 64; ++i) qt_zz[tq][i] = (uint16_t)((seg[2 * i] << 8) | seg[2 * i + 1]);
                    seg += 128;
                }
                qvalid[tq] = 1;
            }
        } else if (m == 0xC4u) {
            while (seg < seg_end) {
                if (seg + 17 > seg_end) return -5;
                uint8_t tc_th = *seg++;
                int tc = tc_th >> 4, th = tc_th & 15;
                if (th > 3 || tc > 1) return -5;
                uint8_t bits[17];
                bits[0] = 0;
                int total = 0;
                for (int i = 1; i <= 16; ++i) { bits[i] = *seg++; total += bits[i]; }
                if (seg + total > seg_end) return -5;
                if (jdec_build_huff(tc ? &ac_huff[th] : &dc_huff[th], bits, seg, total) != 0) return -5;
                seg += total;
            }
        } else if (m == 0xDDu) {
            if (seg + 2 > seg_end) return -6;
            restart_interval = (seg[0] << 8) | seg[1];
        } else if (m == 0xEEu && seg_end - seg >= 12) {
            if (memcmp(seg, "Adobe", 5) == 0) adobe_transform = seg[11];
        } else if (m == 0xC0u || m == 0xC1u || m == 0xC2u) {
            if (width != 0) return -7;
            progressive = (m == 0xC2u);
            if (seg + 6 > seg_end || seg[0] != 8) return -7;
            height = (uint32_t)((seg[1] << 8) | seg[2]);
            width = (uint32_t)((seg[3] << 8) | seg[4]);
            ncomp = seg[5];
            if (width == 0 || height == 0 || width > HUIYU_JDEC_MAX_DIM || height > HUIYU_JDEC_MAX_DIM) return -7;
            if ((uint64_t)width * (uint64_t)height > HUIYU_JDEC_MAX_PIXELS) return -7;
            if (ncomp != 1 && ncomp != 3) return -7;
            seg += 6;
            if (seg + ncomp * 3 > seg_end) return -7;
            for (int c = 0; c < ncomp; ++c) {
                comp[c].id = seg[0];
                comp[c].h = seg[1] >> 4;
                comp[c].v = seg[1] & 15;
                comp[c].tq = seg[2];
                if (comp[c].h < 1 || comp[c].h > 2 || comp[c].v < 1 || comp[c].v > 2 || comp[c].tq > 3) return -7;
                if (comp[c].h > hmax) hmax = comp[c].h;
                if (comp[c].v > vmax) vmax = comp[c].v;
                seg += 3;
            }
            mcu_w = (width + (uint32_t)(hmax * 8 - 1)) / (uint32_t)(hmax * 8);
            mcu_h = (height + (uint32_t)(vmax * 8 - 1)) / (uint32_t)(vmax * 8);
        } else if (m == 0xDAu) {
            if (width == 0 || nscans >= 32 || seg + 1 > seg_end) return -9;
            HuiyuJdecScan *sc = &scans[nscans++];
            sc->ns = *seg++;
            if (sc->ns < 1 || sc->ns > ncomp || seg + sc->ns * 2 + 3 > seg_end) return -9;
            for (int i = 0; i < sc->ns; ++i) {
                int cid = seg[0];
                int found = -1;
                for (int c = 0; c < ncomp; ++c) if (comp[c].id == cid) { found = c; break; }
                int td = seg[1] >> 4, ta = seg[1] & 15;
                if (found < 0 || td > 3 || ta > 3) return -9;
                sc->order[i] = found;
                sc->td[i] = td;
                sc->ta[i] = ta;
                seg += 2;
            }
            sc->ss = seg[0]; sc->se = seg[1]; sc->ah = seg[2] >> 4; sc->al = seg[2] & 15;
            sc->restart_interval = restart_interval;
            sc->scan_ptr = p;
            memcpy(sc->dc_snap, dc_huff, sizeof(dc_huff));
            memcpy(sc->ac_snap, ac_huff, sizeof(ac_huff));
            p = jdec_find_scan_end(p, end, use_avx2);
            sc->scan_end = p;
        }
    }

    if (width == 0 || nscans == 0) return -9;
    for (int c = 0; c < ncomp; ++c) {
        if (!qvalid[comp[c].tq]) return -4;
    }

    int half_scale = (target_max_w >= 16u && (width + 1u) / 2u >= target_max_w && ncomp == 3 && hmax == 1 && vmax == 1) ? 1 : 0;
    uint32_t eff_w = half_scale ? ((width + 1u) / 2u) : width;
    uint32_t eff_h = half_scale ? ((height + 1u) / 2u) : height;
    uint64_t rgb_bytes = (uint64_t)eff_w * (uint64_t)eff_h * 3ULL;
    if (out_rgb_fixed && rgb_bytes > out_rgb_cap) {
        *out_w = eff_w;
        *out_h = eff_h;
        return -20;
    }

    size_t total_blocks = 0;
    uint32_t blk_stride = half_scale ? 16u : 64u;
    for (int c = 0; c < ncomp; ++c) {
        comp[c].bx = mcu_w * (uint32_t)comp[c].h;
        comp[c].by = mcu_h * (uint32_t)comp[c].v;
        comp[c].blk_stride = blk_stride;
        total_blocks += (size_t)comp[c].bx * (size_t)comp[c].by;
    }
    size_t need_coefs = total_blocks * (size_t)blk_stride;
    int16_t *coef_mem = NULL;
    uint64_t *nz_mem = NULL;
    int own_mem = 0;
    if (scratch) {
        if (scratch->coef_cap < need_coefs) {
            int16_t *nc = (int16_t *)realloc(scratch->coef_buf, need_coefs * sizeof(int16_t));
            if (!nc) return -8;
            scratch->coef_buf = nc;
            scratch->coef_cap = need_coefs;
        }
        if (scratch->nz_cap < total_blocks) {
            uint64_t *nn = (uint64_t *)realloc(scratch->nz_buf, total_blocks * sizeof(uint64_t));
            if (!nn) return -8;
            scratch->nz_buf = nn;
            scratch->nz_cap = total_blocks;
        }
        coef_mem = scratch->coef_buf;
        nz_mem = scratch->nz_buf;
        memset(coef_mem, 0, need_coefs * sizeof(int16_t));
        memset(nz_mem, 0, total_blocks * sizeof(uint64_t));
    } else {
        coef_mem = (int16_t *)calloc(need_coefs, sizeof(int16_t));
        nz_mem = (uint64_t *)calloc(total_blocks, sizeof(uint64_t));
        own_mem = 1;
        if (!coef_mem || !nz_mem) {
            free(coef_mem); free(nz_mem);
            return -8;
        }
    }
    size_t off_blk = 0;
    for (int c = 0; c < ncomp; ++c) {
        size_t nb = (size_t)comp[c].bx * (size_t)comp[c].by;
        comp[c].coefs = coef_mem + off_blk * (size_t)blk_stride;
        comp[c].nz_masks = nz_mem + off_blk;
        off_blk += nb;
    }

    int rc = 0;
    if (!progressive) {
        for (int i = 0; i < nscans; ++i) {
            rc = jdec_decode_baseline_scan(comp, &scans[i], width, height, mcu_w, mcu_h, hmax, vmax, half_scale);
            if (rc != 0) break;
        }
    } else {
        uint8_t *unstuff_mem = NULL;
        int own_unstuff = 0;
        if (half_scale && use_avx2 >= 2) {
            size_t need_u = 64u;
            for (int i = 0; i < nscans; ++i) {
                if (scans[i].ss > 0 && scans[i].restart_interval == 0) {
                    need_u += (size_t)(scans[i].scan_end - scans[i].scan_ptr) + 64u;
                }
            }
            if (scratch) {
                if (scratch->unstuff_cap < need_u) {
                    uint8_t *nu = (uint8_t *)realloc(scratch->unstuff_buf, need_u);
                    if (nu) { scratch->unstuff_buf = nu; scratch->unstuff_cap = need_u; }
                }
                if (scratch->unstuff_buf && scratch->unstuff_cap >= need_u) unstuff_mem = scratch->unstuff_buf;
            } else {
                unstuff_mem = (uint8_t *)malloc(need_u);
                if (unstuff_mem) own_unstuff = 1;
            }
            if (unstuff_mem) {
                size_t uoff = 0u;
                for (int i = 0; i < nscans; ++i) {
                    if (scans[i].ss > 0 && scans[i].restart_interval == 0) {
                        scans[i].unstuff_dst = unstuff_mem + uoff;
                        uoff += (size_t)(scans[i].scan_end - scans[i].scan_ptr) + 64u;
                    } else {
                        scans[i].unstuff_dst = NULL;
                    }
                }
            }
        }
        HuiyuJdecProgPoolCtx pctx;
        memset(&pctx, 0, sizeof(pctx));
        pctx.comp = comp;
        pctx.scans = scans;
        pctx.nscans = nscans;
        pctx.width = width; pctx.height = height;
        pctx.mcu_w = mcu_w; pctx.mcu_h = mcu_h;
        pctx.hmax = hmax; pctx.vmax = vmax;
        pctx.half_scale = half_scale;
        pctx.use_avx2 = use_avx2;
        uint32_t lanes = (uint32_t)(ncomp + 1);
#if defined(_WIN32) || defined(HUIYU_HAS_CPU_POOL)
        if (allow_pool && lanes > 1u && total_blocks >= 1024u) {
            huiyu_cpu_pool_run(jdec_prog_pool_task, &pctx, lanes);
        } else
#endif
        {
            for (uint32_t k = 0; k < lanes; ++k) jdec_prog_pool_task(k, &pctx);
        }
        for (uint32_t k = 0; k < lanes; ++k) {
            if (pctx.rc[k] != 0) { rc = pctx.rc[k]; break; }
        }
        if (own_unstuff) free(unstuff_mem);
    }

    if (rc != 0) {
        if (own_mem) { free(coef_mem); free(nz_mem); }
        return rc;
    }

    uint8_t *rgb = out_rgb_fixed;
    if (!rgb) {
        if (reuse_rgb_scratch && scratch) {
            if (scratch->rgb_cap < (size_t)rgb_bytes) {
                uint8_t *nr = (uint8_t *)realloc(scratch->rgb_buf, (size_t)rgb_bytes);
                if (!nr) {
                    if (own_mem) { free(coef_mem); free(nz_mem); }
                    return -14;
                }
                scratch->rgb_buf = nr;
                scratch->rgb_cap = (size_t)rgb_bytes;
            }
            rgb = scratch->rgb_buf;
        } else {
            rgb = (uint8_t *)malloc((size_t)rgb_bytes);
            if (!rgb) {
                if (own_mem) { free(coef_mem); free(nz_mem); }
                return -14;
            }
        }
    }

    int is_rgb = 0;
    if (ncomp == 3) {
        if (adobe_transform == 0) is_rgb = 1;
        else if (adobe_transform < 0 && comp[0].id == 'R' && comp[1].id == 'G' && comp[2].id == 'B') is_rgb = 1;
    }

    uint16_t qt_4x4[4][16];
    if (half_scale) {
        for (int t = 0; t < 4; ++t) {
            if (!qvalid[t]) continue;
            for (int k = 0; k < 25; ++k) {
                uint8_t idx4 = HUIYU_JDEC_ZZ_TO_4X4_RM[k];
                if (idx4 < 16u) qt_4x4[t][idx4] = qt_zz[t][k];
            }
        }
    }

    HuiyuJdecIdctPoolCtx ictx;
    ictx.comp = comp;
    ictx.qt_zz = qt_zz;
    ictx.qt_4x4 = qt_4x4;
    ictx.rgb = rgb;
    ictx.width = width; ictx.height = height;
    ictx.mcu_w = mcu_w; ictx.mcu_h = mcu_h;
    ictx.ncomp = ncomp; ictx.hmax = hmax; ictx.vmax = vmax;
    ictx.is_rgb = is_rgb; ictx.use_avx2 = use_avx2;
    ictx.half_scale = half_scale;
    ictx.workers = 1u;
#if defined(_WIN32) || defined(HUIYU_HAS_CPU_POOL)
    if (allow_pool && mcu_h >= 8u && total_blocks >= 512u) {
        uint32_t nw = huiyu_cpu_pool_max_parallelism();
        if (nw > 12u) nw = 12u;
        if (nw > mcu_h / 2u) nw = mcu_h / 2u;
        if (nw < 1u) nw = 1u;
        ictx.workers = nw;
    }
    if (ictx.workers > 1u) {
        huiyu_cpu_pool_run(jdec_idct_pool_task, &ictx, ictx.workers);
    } else
#endif
    {
        jdec_idct_pool_task(0u, &ictx);
    }

    if (own_mem) { free(coef_mem); free(nz_mem); }
    *out_w = eff_w;
    *out_h = eff_h;
    if (out_rgb_alloc) *out_rgb_alloc = rgb;
    return 0;
}

static int32_t huiyu_sd_decode_jpeg_rgb8_ex(
    const uint8_t *data,
    uint64_t len,
    uint8_t **out_rgb_alloc,
    uint8_t *out_rgb_fixed,
    uint64_t out_rgb_cap,
    uint32_t *out_w,
    uint32_t *out_h,
    int allow_pool,
    uint32_t target_max_w,
    int reuse_rgb_scratch,
    HuiyuJdecScratch *scratch
) {
    HuiyuJdecScan *scans = NULL;
    int own_scans = 0;
    if (scratch) {
        if (!scratch->scans_buf) {
            scratch->scans_buf = (HuiyuJdecScan *)malloc(32u * sizeof(HuiyuJdecScan));
            if (!scratch->scans_buf) return -8;
        }
        scans = scratch->scans_buf;
    } else {
        scans = (HuiyuJdecScan *)malloc(32u * sizeof(HuiyuJdecScan));
        if (!scans) return -8;
        own_scans = 1;
    }
    int32_t rc = huiyu_sd_decode_jpeg_rgb8_core(
        data, len, out_rgb_alloc, out_rgb_fixed, out_rgb_cap,
        out_w, out_h, allow_pool, target_max_w, reuse_rgb_scratch, scans, scratch
    );
    if (own_scans) free(scans);
    return rc;
}

int32_t huiyu_sd_decode_jpeg_rgb8(
    const uint8_t *jpg,
    uint64_t jpg_len,
    uint8_t *out_rgb,
    uint64_t out_cap,
    uint32_t *out_w,
    uint32_t *out_h
) {
    return huiyu_sd_decode_jpeg_rgb8_ex(jpg, jpg_len, NULL, out_rgb, out_cap, out_w, out_h, 1, 0u, 0, NULL);
}

#ifdef _WIN32
/* =========================================================================
 * Thread-Local Zero-Alloc Showcase Preview Resize Kernel (Windows)
 * - Concurrency owned by Blood `std.tasks.PoolTasks` + linear `std.sync.Channel`
 * - Zero polling delay: Blood workers wake `http.OffloadWake` immediately on return
 * - Per-thread reusable JPEG decode/resize/encode arenas (0 heap allocs steady-state)
 * - Fast path: custom AVX2 Baseline/Progressive 4x4/8x8 JPEG decoder + AVX2 YCbCr
 * - Universal fallback: dynamic ole32 + WIC with EXIF orientation support
 * - Sharp downscale: AVX2 huiyu_sd_resize_lanczos3_rgb8 + AVX2 4:4:4 JPEG
 * ========================================================================= */

#define HUIYU_PREV_MAX_FILE_BYTES (32ULL * 1024ULL * 1024ULL)

/* Inline standard Windows WIC GUIDs (zero extra .lib dependency) */
static const GUID HUIYU_CLSID_WICImagingFactory = {
    0xcacaf262u, 0x9370u, 0x4615u, { 0xa1u, 0x3bu, 0x9fu, 0x55u, 0x39u, 0xdau, 0x4cu, 0x0au }
};
static const GUID HUIYU_IID_IWICImagingFactory = {
    0xec5ec8a9u, 0xc395u, 0x4314u, { 0x9cu, 0x77u, 0x54u, 0xd7u, 0xa9u, 0x35u, 0xffu, 0x70u }
};
static const GUID HUIYU_GUID_WICPixelFormat24bppRGB = {
    0x6fddc324u, 0x4e03u, 0x4bfbu, { 0xb1u, 0x85u, 0x3du, 0x77u, 0x76u, 0x8du, 0xc9u, 0x0du }
};

typedef HRESULT (WINAPI *PFN_HuiyuCoInitializeEx)(LPVOID, DWORD);
typedef HRESULT (WINAPI *PFN_HuiyuCoCreateInstance)(REFCLSID, LPUNKNOWN, DWORD, REFIID, LPVOID *);

static int prev_read_exif_orientation(const uint8_t *buf, size_t len) {
    if (len < 16 || buf[0] != 0xFFu || buf[1] != 0xD8u) return 1;
    size_t i = 2;
    while (i + 4 < len) {
        if (buf[i] != 0xFFu) break;
        while (i < len && buf[i] == 0xFFu) i++;
        if (i >= len) break;
        uint8_t m = buf[i++];
        if (m == 0xDAu || m == 0xD9u) break;
        if (m == 0x00u || (m >= 0xD0u && m <= 0xD7u) || m == 0x01u) continue;
        if (i + 2 > len) break;
        uint16_t slen = (uint16_t)((buf[i] << 8) | buf[i + 1]);
        if (slen < 2 || i + slen > len) break;
        if (m == 0xE1u && slen >= 16 && memcmp(buf + i + 2, "Exif\0\0", 6) == 0) {
            const uint8_t *tiff = buf + i + 8;
            size_t tlen = (size_t)slen - 8;
            if (tlen < 8) break;
            int le = (tiff[0] == 'I' && tiff[1] == 'I');
            int be = (tiff[0] == 'M' && tiff[1] == 'M');
            if (!le && !be) break;
            uint32_t ifd_off = le
                ? ((uint32_t)tiff[4] | ((uint32_t)tiff[5] << 8) | ((uint32_t)tiff[6] << 16) | ((uint32_t)tiff[7] << 24))
                : (((uint32_t)tiff[4] << 24) | ((uint32_t)tiff[5] << 16) | ((uint32_t)tiff[6] << 8) | (uint32_t)tiff[7]);
            if (ifd_off + 2 > tlen) break;
            uint16_t cnt = le
                ? (uint16_t)(tiff[ifd_off] | (tiff[ifd_off + 1] << 8))
                : (uint16_t)((tiff[ifd_off] << 8) | tiff[ifd_off + 1]);
            for (uint16_t k = 0; k < cnt; ++k) {
                size_t eoff = (size_t)ifd_off + 2u + (size_t)k * 12u;
                if (eoff + 12u > tlen) break;
                uint16_t tag = le
                    ? (uint16_t)(tiff[eoff] | (tiff[eoff + 1] << 8))
                    : (uint16_t)((tiff[eoff] << 8) | tiff[eoff + 1]);
                if (tag == 0x0112u) {
                    uint16_t val = le
                        ? (uint16_t)(tiff[eoff + 8] | (tiff[eoff + 9] << 8))
                        : (uint16_t)((tiff[eoff + 8] << 8) | tiff[eoff + 9]);
                    if (val >= 1 && val <= 8) return (int)val;
                    return 1;
                }
            }
            return 1;
        }
        i += slen;
    }
    return 1;
}

static int prev_wic_decode_rgb8(
    IWICImagingFactory **pfactory,
    const uint8_t *buf,
    size_t len,
    int orient,
    uint8_t **out_rgb,
    uint32_t *out_w,
    uint32_t *out_h
) {
    if (!*pfactory) {
        HMODULE hOle = LoadLibraryExA("ole32.dll", NULL, LOAD_LIBRARY_SEARCH_SYSTEM32);
        if (!hOle) return -1;
        PFN_HuiyuCoInitializeEx pCoInit = (PFN_HuiyuCoInitializeEx)(void *)GetProcAddress(hOle, "CoInitializeEx");
        PFN_HuiyuCoCreateInstance pCoCreate = (PFN_HuiyuCoCreateInstance)(void *)GetProcAddress(hOle, "CoCreateInstance");
        if (!pCoInit || !pCoCreate) return -1;
        pCoInit(NULL, COINIT_MULTITHREADED);
        HRESULT hr = pCoCreate(
            &HUIYU_CLSID_WICImagingFactory, NULL, CLSCTX_INPROC_SERVER,
            &HUIYU_IID_IWICImagingFactory, (void **)pfactory
        );
        if (FAILED(hr) || !*pfactory) return -1;
    }
    IWICImagingFactory *factory = *pfactory;
    IWICStream *stream = NULL;
    IWICBitmapDecoder *dec = NULL;
    IWICBitmapFrameDecode *frame = NULL;
    IWICBitmapFlipRotator *rot = NULL;
    IWICFormatConverter *conv = NULL;
    int rc = -1;
    if (SUCCEEDED(IWICImagingFactory_CreateStream(factory, &stream)) &&
        SUCCEEDED(IWICStream_InitializeFromMemory(stream, (WICInProcPointer)buf, (DWORD)len)) &&
        SUCCEEDED(IWICImagingFactory_CreateDecoderFromStream(factory, (IStream *)stream, NULL, WICDecodeMetadataCacheOnDemand, &dec)) &&
        SUCCEEDED(IWICBitmapDecoder_GetFrame(dec, 0, &frame))) {
        IWICBitmapSource *src = (IWICBitmapSource *)frame;
        if (orient >= 2 && orient <= 8) {
            WICBitmapTransformOptions opt = WICBitmapTransformRotate0;
            switch (orient) {
                case 2: opt = WICBitmapTransformFlipHorizontal; break;
                case 3: opt = WICBitmapTransformRotate180; break;
                case 4: opt = WICBitmapTransformFlipVertical; break;
                case 5: opt = (WICBitmapTransformOptions)(WICBitmapTransformRotate90 | WICBitmapTransformFlipHorizontal); break;
                case 6: opt = WICBitmapTransformRotate90; break;
                case 7: opt = (WICBitmapTransformOptions)(WICBitmapTransformRotate270 | WICBitmapTransformFlipHorizontal); break;
                case 8: opt = WICBitmapTransformRotate270; break;
                default: break;
            }
            if (SUCCEEDED(IWICImagingFactory_CreateBitmapFlipRotator(factory, &rot)) &&
                SUCCEEDED(IWICBitmapFlipRotator_Initialize(rot, src, opt))) {
                src = (IWICBitmapSource *)rot;
            }
        }
        UINT w = 0, h = 0;
        if (SUCCEEDED(IWICBitmapSource_GetSize(src, &w, &h)) &&
            w > 0 && h > 0 && w <= HUIYU_JDEC_MAX_DIM && h <= HUIYU_JDEC_MAX_DIM &&
            (uint64_t)w * (uint64_t)h <= HUIYU_JDEC_MAX_PIXELS &&
            SUCCEEDED(IWICImagingFactory_CreateFormatConverter(factory, &conv)) &&
            SUCCEEDED(IWICFormatConverter_Initialize(
                conv, src, &HUIYU_GUID_WICPixelFormat24bppRGB,
                WICBitmapDitherTypeNone, NULL, 0.0, WICBitmapPaletteTypeCustom
            ))) {
            uint64_t nbytes = (uint64_t)w * (uint64_t)h * 3ULL;
            uint8_t *rgb = (uint8_t *)malloc((size_t)nbytes);
            if (rgb && SUCCEEDED(IWICFormatConverter_CopyPixels(conv, NULL, w * 3u, (UINT)nbytes, rgb))) {
                *out_rgb = rgb;
                *out_w = (uint32_t)w;
                *out_h = (uint32_t)h;
                rc = 0;
            } else {
                free(rgb);
            }
        }
    }
    if (conv) IWICFormatConverter_Release(conv);
    if (rot) IWICBitmapFlipRotator_Release(rot);
    if (frame) IWICBitmapFrameDecode_Release(frame);
    if (dec) IWICBitmapDecoder_Release(dec);
    if (stream) IWICStream_Release(stream);
    return rc;
}

static uint8_t *prev_read_file_utf8_into(const char *path_utf8, uint8_t **buf_ptr, size_t *buf_cap, size_t *out_len) {
    *out_len = 0;
    int wlen = MultiByteToWideChar(CP_UTF8, 0, path_utf8, -1, NULL, 0);
    if (wlen <= 0 || wlen > 4096) return NULL;
    wchar_t wpath[4096];
    if (MultiByteToWideChar(CP_UTF8, 0, path_utf8, -1, wpath, wlen) <= 0) return NULL;
    HANDLE hf = CreateFileW(wpath, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                            NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL | FILE_FLAG_SEQUENTIAL_SCAN, NULL);
    if (hf == INVALID_HANDLE_VALUE) return NULL;
    LARGE_INTEGER fsz;
    if (!GetFileSizeEx(hf, &fsz) || fsz.QuadPart <= 0 || (uint64_t)fsz.QuadPart > HUIYU_PREV_MAX_FILE_BYTES) {
        CloseHandle(hf);
        return NULL;
    }
    size_t sz = (size_t)fsz.QuadPart;
    if (sz > *buf_cap) {
        uint8_t *nb = (uint8_t *)realloc(*buf_ptr, sz);
        if (!nb) { CloseHandle(hf); return NULL; }
        *buf_ptr = nb;
        *buf_cap = sz;
    }
    uint8_t *buf = *buf_ptr;
    size_t got = 0;
    while (got < sz) {
        DWORD chunk = (DWORD)((sz - got) > 0x40000000u ? 0x40000000u : (sz - got));
        DWORD rd = 0;
        if (!ReadFile(hf, buf + got, chunk, &rd, NULL) || rd == 0) {
            CloseHandle(hf);
            return NULL;
        }
        got += rd;
    }
    CloseHandle(hf);
    *out_len = sz;
    return buf;
}

/* Synchronous thread-safe TLS preview kernel invoked directly by Blood PoolTasks
 * workers so completion signals http.OffloadWake immediately with 0 ms polling delay. */
static volatile LONG g_prev_sync_active = 0;
static __declspec(thread) HuiyuJdecScratch t_prev_scratch;
static __declspec(thread) IWICImagingFactory *t_prev_wic = NULL;
static __declspec(thread) uint64_t t_prev_last_len = 0;

static void prev_probe_jpeg_meta(const uint8_t *buf, size_t len, uint32_t *out_w, int *out_orient, int *out_has_icc) {
    *out_w = 0u; *out_orient = 1; *out_has_icc = 0;
    if (len < 16 || buf[0] != 0xFFu || buf[1] != 0xD8u) return;
    size_t i = 2;
    while (i + 4 < len) {
        if (buf[i] != 0xFFu) break;
        while (i < len && buf[i] == 0xFFu) i++;
        if (i >= len) break;
        uint8_t m = buf[i++];
        if (m == 0xDAu || m == 0xD9u) break;
        if (m == 0x00u || (m >= 0xD0u && m <= 0xD7u) || m == 0x01u) continue;
        if (i + 2 > len) break;
        uint16_t slen = (uint16_t)((buf[i] << 8) | buf[i + 1]);
        if (slen < 2 || i + slen > len) break;
        if ((m == 0xC0u || m == 0xC1u || m == 0xC2u || m == 0xC3u) && slen >= 7) {
            *out_w = ((uint32_t)buf[i + 5] << 8) | (uint32_t)buf[i + 6];
        } else if (m == 0xE2u && slen >= 16 && memcmp(buf + i + 2, "ICC_PROFILE\0", 12) == 0) {
            *out_has_icc = 1;
        } else if (m == 0xE1u && slen >= 16 && memcmp(buf + i + 2, "Exif\0\0", 6) == 0) {
            *out_orient = prev_read_exif_orientation(buf, len);
        }
        i += slen;
    }
}

int32_t huiyu_sd_preview_render_sync(
    const char *file_path,
    uint32_t max_width,
    int32_t quality,
    uint8_t *out_buf,
    uint64_t out_cap,
    uint64_t *out_meta_2
) {
    if (!file_path || !file_path[0] || !out_meta_2 || max_width < 16u || max_width > HUIYU_JDEC_MAX_DIM) return -1;
    out_meta_2[0] = 0ULL;
    out_meta_2[1] = 0ULL;
    t_prev_last_len = 0ULL;
    if (quality < 50 || quality > 95) quality = 88;

    LONG concurrent = InterlockedIncrement(&g_prev_sync_active);
    int allow_pool = (concurrent <= 1) ? 1 : 0;

    int32_t rc = -2;
    size_t flen = 0;
    uint8_t *fbytes = prev_read_file_utf8_into(file_path, &t_prev_scratch.file_buf, &t_prev_scratch.file_cap, &flen);
    if (fbytes && flen >= 4u) {
        uint8_t *rgb = NULL;
        uint32_t sw = 0, sh = 0;
        int is_jpeg = (fbytes[0] == 0xFFu && fbytes[1] == 0xD8u);
        uint32_t jpg_w = 0u;
        int orient = 1, has_icc = 0;
        if (is_jpeg) {
            prev_probe_jpeg_meta(fbytes, flen, &jpg_w, &orient, &has_icc);
            if (jpg_w > 0u && jpg_w <= max_width && orient == 1 && !has_icc) {
                out_meta_2[0] = (uint64_t)jpg_w;
                out_meta_2[1] = (uint64_t)flen;
                if (out_buf && (uint64_t)flen <= out_cap) {
                    memcpy(out_buf, fbytes, flen);
                    rc = 0;
                } else {
                    if (t_prev_scratch.enc_cap < flen) {
                        uint8_t *ne = (uint8_t *)realloc(t_prev_scratch.enc_buf, flen);
                        if (ne) { t_prev_scratch.enc_buf = ne; t_prev_scratch.enc_cap = flen; }
                    }
                    if (t_prev_scratch.enc_buf && t_prev_scratch.enc_cap >= flen) {
                        memcpy(t_prev_scratch.enc_buf, fbytes, flen);
                        t_prev_last_len = (uint64_t)flen;
                        rc = -20;
                    }
                }
                InterlockedDecrement(&g_prev_sync_active);
                return rc;
            }
        }
        int dec_rc = -1;
        if (is_jpeg && orient == 1) {
            dec_rc = huiyu_sd_decode_jpeg_rgb8_ex(
                fbytes, (uint64_t)flen, &rgb, NULL, 0, &sw, &sh, allow_pool, max_width, 1, &t_prev_scratch
            );
        }
        if (dec_rc != 0) {
            rgb = NULL;
            dec_rc = prev_wic_decode_rgb8(&t_prev_wic, fbytes, flen, orient, &rgb, &sw, &sh);
        }
        if (dec_rc == 0 && rgb && sw > 0 && sh > 0) {
            uint8_t *work_rgb = rgb;
            uint32_t dw = sw, dh = sh;
            if (sw > max_width) {
                dw = max_width;
                uint64_t h64 = ((uint64_t)sh * (uint64_t)dw + (uint64_t)(sw / 2u)) / (uint64_t)sw;
                dh = (h64 < 1ULL) ? 1u : (uint32_t)h64;
                size_t need_res = (size_t)dw * (size_t)dh * 3u;
                if (t_prev_scratch.resized_cap < need_res) {
                    uint8_t *nr = (uint8_t *)realloc(t_prev_scratch.resized_buf, need_res);
                    if (nr) { t_prev_scratch.resized_buf = nr; t_prev_scratch.resized_cap = need_res; }
                }
                if (t_prev_scratch.resized_buf && t_prev_scratch.resized_cap >= need_res &&
                    huiyu_sd_resize_lanczos3_rgb8_strided_cached(
                        rgb, sw, sh, t_prev_scratch.resized_buf, (size_t)dw * 3u, dw, dh, allow_pool, &t_prev_scratch.lanczos_cache
                    ) == 0) {
                    work_rgb = t_prev_scratch.resized_buf;
                } else {
                    work_rgb = NULL;
                }
            }
            if (work_rgb) {
                uint64_t enc_len = 0ULL;
                int32_t enc_rc = -2;
                if (out_buf && out_cap >= 1024ULL) {
                    enc_rc = huiyu_sd_encode_rgb8_jpeg_ex(
                        work_rgb, dw, dh, quality, out_buf, out_cap, &enc_len,
                        allow_pool, &t_prev_scratch.jpg_raw_buf, &t_prev_scratch.jpg_raw_cap
                    );
                }
                if (enc_rc == 0 && enc_len > 0ULL) {
                    out_meta_2[0] = (uint64_t)dw;
                    out_meta_2[1] = enc_len;
                    rc = 0;
                } else if (enc_rc == -2) {
                    uint64_t need_enc = (uint64_t)dw * (uint64_t)dh * 3ULL + 65536ULL;
                    if (need_enc < 524288ULL) need_enc = 524288ULL;
                    if (t_prev_scratch.enc_cap < (size_t)need_enc) {
                        uint8_t *ne = (uint8_t *)realloc(t_prev_scratch.enc_buf, (size_t)need_enc);
                        if (ne) { t_prev_scratch.enc_buf = ne; t_prev_scratch.enc_cap = (size_t)need_enc; }
                    }
                    if (t_prev_scratch.enc_buf && t_prev_scratch.enc_cap >= (size_t)need_enc &&
                        huiyu_sd_encode_rgb8_jpeg_ex(
                            work_rgb, dw, dh, quality, t_prev_scratch.enc_buf, (uint64_t)t_prev_scratch.enc_cap, &enc_len,
                            allow_pool, &t_prev_scratch.jpg_raw_buf, &t_prev_scratch.jpg_raw_cap
                        ) == 0 && enc_len > 0ULL) {
                        out_meta_2[0] = (uint64_t)dw;
                        out_meta_2[1] = enc_len;
                        t_prev_last_len = enc_len;
                        rc = -20;
                    }
                }
            }
        }
        if (rgb && rgb != t_prev_scratch.rgb_buf) free(rgb);
    }

    InterlockedDecrement(&g_prev_sync_active);
    return rc;
}

int32_t huiyu_sd_preview_take_tls(uint8_t *out_buf, uint64_t out_cap, uint64_t *out_len) {
    if (!out_buf || !out_len) return -1;
    *out_len = 0ULL;
    if (!t_prev_scratch.enc_buf || t_prev_last_len == 0ULL || t_prev_last_len > out_cap) return -2;
    memcpy(out_buf, t_prev_scratch.enc_buf, (size_t)t_prev_last_len);
    *out_len = t_prev_last_len;
    t_prev_last_len = 0ULL;
    return 0;
}
#else
int32_t huiyu_sd_preview_render_sync(const char *a, uint32_t b, int32_t c, uint8_t *d, uint64_t e, uint64_t *f) { (void)a;(void)b;(void)c;(void)d;(void)e; if (f) { f[0]=0; f[1]=0; } return -1; }
int32_t huiyu_sd_preview_take_tls(uint8_t *a, uint64_t b, uint64_t *c) { (void)a;(void)b; if (c) *c = 0; return -1; }
#endif
