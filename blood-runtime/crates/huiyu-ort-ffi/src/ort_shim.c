// huiyu-ort-ffi C shim for Windows native ONNX Runtime (DirectML / WebGPU D3D12 / CPU).
// Dynamically loads pinned `onnxruntime.dll` (preloading `DirectML.dll` + `dxcompiler.dll`
// from the same directory with LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32).
// Zero static .lib dependency; ABI slot indices verified 1:1 against ORT C API v17 (`ort-sys 2.0.0-rc.15`).

#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#include <math.h>

#if defined(_M_X64) || defined(__x86_64__)
#include <immintrin.h>
#ifdef _WIN32
#include <intrin.h>
#endif
#if defined(__clang__) || defined(__GNUC__)
#define ORT_TARGET_AVX2 __attribute__((target("avx2")))
#else
#define ORT_TARGET_AVX2
#endif

static int ort_cpu_has_avx2(void) {
    static int cached = -1;
    if (cached >= 0) return cached;
#ifdef _WIN32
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
#elif defined(__clang__) || defined(__GNUC__)
    cached = __builtin_cpu_supports("avx2") ? 1 : 0;
#else
    cached = 0;
#endif
    return cached;
}
#else
#define ORT_TARGET_AVX2
static int ort_cpu_has_avx2(void) { return 0; }
#endif

// Persistent CPU thread pool for ORT image pre/post-processing (Triangle resize, CLIPSeg blur).
#ifndef ORT_EXTERNAL_CPU_POOL
#define ORT_CPU_POOL_MAX_WORKERS 15u
#define ORT_CPU_POOL_SPIN_ITERS 2000u

typedef void (*ort_pool_fn_t)(uint32_t worker_idx, void *ctx);

#ifdef _WIN32
static inline LONG ort_atomic_load_long_acquire(const volatile LONG *p) {
#if defined(__clang__) || defined(__GNUC__)
    return __atomic_load_n(p, __ATOMIC_ACQUIRE);
#else
    return InterlockedCompareExchange((volatile LONG *)p, 0, 0);
#endif
}

static inline void ort_atomic_store_long_release(volatile LONG *p, LONG v) {
#if defined(__clang__) || defined(__GNUC__)
    __atomic_store_n(p, v, __ATOMIC_RELEASE);
#else
    InterlockedExchange(p, v);
#endif
}

typedef struct {
    SRWLOCK dispatch_lock;
    SRWLOCK state_lock;
    CONDITION_VARIABLE wake_cv;
    CONDITION_VARIABLE done_cv;
    HANDLE threads[ORT_CPU_POOL_MAX_WORKERS];
    uint32_t worker_count;
    uint32_t active_workers;
    ort_pool_fn_t fn;
    void *ctx;
    char _pad_gen[64];
    volatile LONG generation;
    char _pad_rem[64];
    volatile LONG remaining;
} OrtCpuPool;

static INIT_ONCE g_ort_pool_once = INIT_ONCE_STATIC_INIT;
static OrtCpuPool g_ort_pool;

static DWORD WINAPI ort_cpu_pool_worker_proc(LPVOID arg) {
    uint32_t idx = (uint32_t)(uintptr_t)arg;
    LONG last_gen = 0;
    for (;;) {
        LONG cur_gen = ort_atomic_load_long_acquire(&g_ort_pool.generation);
        if (cur_gen == last_gen) {
            for (uint32_t s = 0u; s < ORT_CPU_POOL_SPIN_ITERS; ++s) {
                YieldProcessor();
                cur_gen = ort_atomic_load_long_acquire(&g_ort_pool.generation);
                if (cur_gen != last_gen) break;
            }
        }
        if (cur_gen == last_gen) {
            AcquireSRWLockExclusive(&g_ort_pool.state_lock);
            while ((cur_gen = ort_atomic_load_long_acquire(&g_ort_pool.generation)) == last_gen) {
                SleepConditionVariableSRW(&g_ort_pool.wake_cv, &g_ort_pool.state_lock, INFINITE, 0);
            }
            ReleaseSRWLockExclusive(&g_ort_pool.state_lock);
        }
        last_gen = cur_gen;
        if (idx < g_ort_pool.active_workers) {
            g_ort_pool.fn(idx, g_ort_pool.ctx);
            if (InterlockedDecrement(&g_ort_pool.remaining) == 0) {
                AcquireSRWLockExclusive(&g_ort_pool.state_lock);
                WakeConditionVariable(&g_ort_pool.done_cv);
                ReleaseSRWLockExclusive(&g_ort_pool.state_lock);
            }
        }
    }
    return 0;
}

static BOOL CALLBACK ort_cpu_pool_init_cb(PINIT_ONCE once, PVOID param, PVOID *ctx) {
    (void)once; (void)param; (void)ctx;
    memset(&g_ort_pool, 0, sizeof(g_ort_pool));
    InitializeSRWLock(&g_ort_pool.dispatch_lock);
    InitializeSRWLock(&g_ort_pool.state_lock);
    InitializeConditionVariable(&g_ort_pool.wake_cv);
    InitializeConditionVariable(&g_ort_pool.done_cv);
    SYSTEM_INFO si;
    GetSystemInfo(&si);
    uint32_t ncpu = si.dwNumberOfProcessors;
    if (ncpu < 1u) ncpu = 1u;
    if (ncpu > ORT_CPU_POOL_MAX_WORKERS + 1u) ncpu = ORT_CPU_POOL_MAX_WORKERS + 1u;
    uint32_t spawned = 0u;
    for (uint32_t i = 1u; i < ncpu; ++i) {
        HANDLE h = CreateThread(NULL, 0, ort_cpu_pool_worker_proc, (LPVOID)(uintptr_t)(spawned + 1u), 0, NULL);
        if (h != NULL) {
            g_ort_pool.threads[spawned++] = h;
        }
    }
    g_ort_pool.worker_count = spawned;
    return TRUE;
}

static uint32_t ort_cpu_pool_max_parallelism(void) {
    InitOnceExecuteOnce(&g_ort_pool_once, ort_cpu_pool_init_cb, NULL, NULL);
    return g_ort_pool.worker_count + 1u;
}

static void ort_cpu_pool_run(ort_pool_fn_t fn, void *ctx, uint32_t total_workers) {
    if (total_workers <= 1u) { fn(0u, ctx); return; }
    InitOnceExecuteOnce(&g_ort_pool_once, ort_cpu_pool_init_cb, NULL, NULL);
    uint32_t max_w = g_ort_pool.worker_count + 1u;
    if (total_workers > max_w) total_workers = max_w;
    if (total_workers <= 1u) { fn(0u, ctx); return; }

    AcquireSRWLockExclusive(&g_ort_pool.dispatch_lock);
    AcquireSRWLockExclusive(&g_ort_pool.state_lock);
    g_ort_pool.fn = fn;
    g_ort_pool.ctx = ctx;
    g_ort_pool.active_workers = total_workers;
    ort_atomic_store_long_release(&g_ort_pool.remaining, (LONG)(total_workers - 1u));
    LONG next_gen = ort_atomic_load_long_acquire(&g_ort_pool.generation) + 1;
    ort_atomic_store_long_release(&g_ort_pool.generation, next_gen);
    ReleaseSRWLockExclusive(&g_ort_pool.state_lock);
    WakeAllConditionVariable(&g_ort_pool.wake_cv);

    fn(0u, ctx);

    for (uint32_t s = 0u; s < ORT_CPU_POOL_SPIN_ITERS; ++s) {
        if (ort_atomic_load_long_acquire(&g_ort_pool.remaining) == 0) break;
        YieldProcessor();
    }
    if (ort_atomic_load_long_acquire(&g_ort_pool.remaining) > 0) {
        AcquireSRWLockExclusive(&g_ort_pool.state_lock);
        while (ort_atomic_load_long_acquire(&g_ort_pool.remaining) > 0) {
            SleepConditionVariableSRW(&g_ort_pool.done_cv, &g_ort_pool.state_lock, INFINITE, 0);
        }
        ReleaseSRWLockExclusive(&g_ort_pool.state_lock);
    }
    ReleaseSRWLockExclusive(&g_ort_pool.dispatch_lock);
}
#else
static uint32_t ort_cpu_pool_max_parallelism(void) { return 1u; }
static void ort_cpu_pool_run(ort_pool_fn_t fn, void *ctx, uint32_t total_workers) {
    (void)total_workers;
    fn(0u, ctx);
}
#endif
#endif

// ---------------------------------------------------------------------------
// 1. Minimal Frozen ORT C API v17 Declarations (verified against ort-sys)
// ---------------------------------------------------------------------------

#define ORT_API_VERSION_17 17u

typedef struct OrtEnv OrtEnv;
typedef struct OrtStatus OrtStatus;
typedef struct OrtMemoryInfo OrtMemoryInfo;
typedef struct OrtSession OrtSession;
typedef struct OrtValue OrtValue;
typedef struct OrtRunOptions OrtRunOptions;
typedef struct OrtTensorTypeAndShapeInfo OrtTensorTypeAndShapeInfo;
typedef struct OrtSessionOptions OrtSessionOptions;
typedef struct OrtAllocator OrtAllocator;

typedef OrtStatus *OrtStatusPtr;

typedef enum {
    ORT_LOGGING_LEVEL_WARNING = 2,
    ORT_LOGGING_LEVEL_ERROR = 3
} OrtLoggingLevel;

typedef enum {
    ORT_SEQUENTIAL = 0,
    ORT_PARALLEL = 1
} OrtExecutionMode;

typedef enum {
    ORT_ENABLE_ALL = 99
} OrtGraphOptLevel;

typedef enum {
    ORT_DEVICE_ALLOCATOR = 0,
    ORT_ARENA_ALLOCATOR = 1
} OrtAllocatorType;

typedef enum {
    ORT_MEM_TYPE_DEFAULT = 0
} OrtMemType;

typedef enum {
    ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT = 1,
    ONNX_TENSOR_ELEMENT_DATA_TYPE_INT64 = 7
} OnnxElementType;

// Verified native Windows 0-based slot indices inside `struct OrtApi` (API v17, 276 slots).
#define ORT_SLOT_GetErrorCode 1
#define ORT_SLOT_GetErrorMessage 2
#define ORT_SLOT_CreateEnv 3
#define ORT_SLOT_CreateSession 7
#define ORT_SLOT_Run 9
#define ORT_SLOT_CreateSessionOptions 10
#define ORT_SLOT_SetOptimizedModelFilePath 11
#define ORT_SLOT_SetSessionExecutionMode 13
#define ORT_SLOT_DisableMemPattern 17
#define ORT_SLOT_SetSessionGraphOptimizationLevel 23
#define ORT_SLOT_SetIntraOpNumThreads 24
#define ORT_SLOT_SessionGetInputCount 30
#define ORT_SLOT_SessionGetOutputCount 31
#define ORT_SLOT_SessionGetInputName 36
#define ORT_SLOT_SessionGetOutputName 37
#define ORT_SLOT_CreateRunOptions 39
#define ORT_SLOT_RunOptionsSetTerminate 46
#define ORT_SLOT_RunOptionsUnsetTerminate 47
#define ORT_SLOT_CreateTensorWithDataAsOrtValue 49
#define ORT_SLOT_GetTensorMutableData 51
#define ORT_SLOT_GetDimensionsCount 61
#define ORT_SLOT_GetDimensions 62
#define ORT_SLOT_GetTensorShapeElementCount 64
#define ORT_SLOT_GetTensorTypeAndShape 65
#define ORT_SLOT_CreateCpuMemoryInfo 69
#define ORT_SLOT_AllocatorFree 76
#define ORT_SLOT_GetAllocatorWithDefaultOptions 78
#define ORT_SLOT_ReleaseEnv 92
#define ORT_SLOT_ReleaseStatus 93
#define ORT_SLOT_ReleaseMemoryInfo 94
#define ORT_SLOT_ReleaseSession 95
#define ORT_SLOT_ReleaseValue 96
#define ORT_SLOT_ReleaseRunOptions 97
#define ORT_SLOT_ReleaseTensorTypeAndShapeInfo 99
#define ORT_SLOT_ReleaseSessionOptions 100
#define ORT_SLOT_GetExecutionProviderApi 195
#define ORT_SLOT_SessionOptionsAppendExecutionProvider 216

typedef const void *(__stdcall *OrtGetApiFn)(uint32_t version);
typedef const char *(__stdcall *OrtGetVersionStringFn)(void);

typedef struct {
    OrtGetApiFn GetApi;
    OrtGetVersionStringFn GetVersionString;
} OrtApiBase;

typedef const OrtApiBase *(__stdcall *OrtGetApiBaseFn)(void);

typedef OrtStatusPtr (__stdcall *FnGetErrorMessage_Status)(const OrtStatus *);
typedef const char *(__stdcall *FnGetErrorMessage)(const OrtStatus *);
typedef OrtStatusPtr (__stdcall *FnCreateEnv)(int level, const char *logid, OrtEnv **out);
typedef OrtStatusPtr (__stdcall *FnCreateSession)(const OrtEnv *env, const wchar_t *model_path, const OrtSessionOptions *opts, OrtSession **out);
typedef OrtStatusPtr (__stdcall *FnRun)(
    OrtSession *session,
    const OrtRunOptions *run_opts,
    const char *const *in_names,
    const OrtValue *const *inputs,
    size_t in_len,
    const char *const *out_names,
    size_t out_len,
    OrtValue **outputs
);
typedef OrtStatusPtr (__stdcall *FnCreateSessionOptions)(OrtSessionOptions **out);
typedef OrtStatusPtr (__stdcall *FnSetOptimizedModelFilePath)(OrtSessionOptions *opts, const wchar_t *path);
typedef OrtStatusPtr (__stdcall *FnSetSessionExecutionMode)(OrtSessionOptions *opts, int mode);
typedef OrtStatusPtr (__stdcall *FnDisableMemPattern)(OrtSessionOptions *opts);
typedef OrtStatusPtr (__stdcall *FnSetSessionGraphOptLevel)(OrtSessionOptions *opts, int level);
typedef OrtStatusPtr (__stdcall *FnSetIntraOpNumThreads)(OrtSessionOptions *opts, int threads);
typedef OrtStatusPtr (__stdcall *FnSessionGetCount)(const OrtSession *session, size_t *out);
typedef OrtStatusPtr (__stdcall *FnSessionGetName)(const OrtSession *session, size_t index, OrtAllocator *alloc, char **out);
typedef OrtStatusPtr (__stdcall *FnCreateRunOptions)(OrtRunOptions **out);
typedef OrtStatusPtr (__stdcall *FnRunOptionsSetTerminate)(OrtRunOptions *opts);
typedef OrtStatusPtr (__stdcall *FnRunOptionsUnsetTerminate)(OrtRunOptions *opts);
typedef OrtStatusPtr (__stdcall *FnCreateTensorWithData)(
    const OrtMemoryInfo *info, void *data, size_t data_len,
    const int64_t *shape, size_t shape_len, int elem_type, OrtValue **out
);
typedef OrtStatusPtr (__stdcall *FnGetTensorMutableData)(OrtValue *val, void **out);
typedef OrtStatusPtr (__stdcall *FnGetDimensionsCount)(const OrtTensorTypeAndShapeInfo *info, size_t *out);
typedef OrtStatusPtr (__stdcall *FnGetDimensions)(const OrtTensorTypeAndShapeInfo *info, int64_t *dims, size_t len);
typedef OrtStatusPtr (__stdcall *FnGetTensorShapeElementCount)(const OrtTensorTypeAndShapeInfo *info, size_t *out);
typedef OrtStatusPtr (__stdcall *FnGetTensorTypeAndShape)(const OrtValue *val, OrtTensorTypeAndShapeInfo **out);
typedef OrtStatusPtr (__stdcall *FnCreateCpuMemoryInfo)(int alloc_type, int mem_type, OrtMemoryInfo **out);
typedef OrtStatusPtr (__stdcall *FnAllocatorFree)(OrtAllocator *alloc, void *p);
typedef OrtStatusPtr (__stdcall *FnGetAllocatorWithDefaultOptions)(OrtAllocator **out);
typedef void (__stdcall *FnReleasePtr)(void *p);
typedef OrtStatusPtr (__stdcall *FnGetExecutionProviderApi)(const char *provider_name, uint32_t version, const void **out);
typedef OrtStatusPtr (__stdcall *FnAppendExecutionProvider)(
    OrtSessionOptions *opts,
    const char *provider_name,
    const char *const *keys,
    const char *const *vals,
    size_t num_keys
);
typedef OrtStatusPtr (__stdcall *FnAppendDml)(OrtSessionOptions *opts, int device_id);

#define ORT_FN(api, slot, type) ((type)(((const void *const *)(api))[(slot)]))

// ---------------------------------------------------------------------------
// 2. Global Runtime Singleton (never FreeLibrary'd to avoid DirectML/Dawn teardown hangs)
// ---------------------------------------------------------------------------

static SRWLOCK g_ort_lock = SRWLOCK_INIT;
static int g_ort_initialized = 0;
static HMODULE g_h_dml = NULL;
static HMODULE g_h_dxc = NULL;
static HMODULE g_h_ort = NULL;
static const void *g_ort_api = NULL;
static OrtEnv *g_ort_env = NULL;
static OrtMemoryInfo *g_cpu_mem = NULL;
static OrtAllocator *g_default_alloc = NULL;
static char g_ort_version[64] = {0};
static char g_last_err[512] = {0};

static void set_last_err(const char *msg) {
    if (!msg) {
        g_last_err[0] = '\0';
        return;
    }
    size_t n = strlen(msg);
    if (n >= sizeof(g_last_err)) n = sizeof(g_last_err) - 1;
    memcpy(g_last_err, msg, n);
    g_last_err[n] = '\0';
}

static int check_ort_status(OrtStatusPtr st, const char *ctx) {
    if (!st) return 0;
    const char *msg = NULL;
    if (g_ort_api) {
        msg = ORT_FN(g_ort_api, ORT_SLOT_GetErrorMessage, FnGetErrorMessage)(st);
    }
    char buf[512];
    snprintf(buf, sizeof(buf), "%s: %s", ctx ? ctx : "ORT", msg ? msg : "unknown error");
    set_last_err(buf);
    if (g_ort_api) {
        ORT_FN(g_ort_api, ORT_SLOT_ReleaseStatus, FnReleasePtr)(st);
    }
    return -1;
}

static wchar_t *utf8_to_wide_alloc(const char *s, size_t len) {
    if (!s || len == 0) {
        wchar_t *empty = (wchar_t *)calloc(1, sizeof(wchar_t));
        return empty;
    }
    int need = MultiByteToWideChar(CP_UTF8, 0, s, (int)len, NULL, 0);
    if (need <= 0) return NULL;
    wchar_t *out = (wchar_t *)calloc((size_t)need + 1, sizeof(wchar_t));
    if (!out) return NULL;
    MultiByteToWideChar(CP_UTF8, 0, s, (int)len, out, need);
    return out;
}

static wchar_t *join_wide_path(const wchar_t *dir, const wchar_t *leaf) {
    size_t dl = wcslen(dir);
    size_t ll = wcslen(leaf);
    wchar_t *out = (wchar_t *)calloc(dl + ll + 3, sizeof(wchar_t));
    if (!out) return NULL;
    memcpy(out, dir, dl * sizeof(wchar_t));
    if (dl > 0 && dir[dl - 1] != L'\\' && dir[dl - 1] != L'/') {
        out[dl++] = L'\\';
    }
    memcpy(out + dl, leaf, ll * sizeof(wchar_t));
    return out;
}

int32_t huiyu_ort_last_error(uint8_t *dst, int32_t cap) {
    if (!dst || cap <= 0) return 0;
    size_t n = strlen(g_last_err);
    if (n > (size_t)cap) n = (size_t)cap;
    if (n > 0) memcpy(dst, g_last_err, n);
    return (int32_t)n;
}

int32_t huiyu_ort_runtime_version(uint8_t *dst, int32_t cap) {
    if (!dst || cap <= 0) return 0;
    size_t n = strlen(g_ort_version);
    if (n > (size_t)cap) n = (size_t)cap;
    if (n > 0) memcpy(dst, g_ort_version, n);
    return (int32_t)n;
}

// Initializes global ONNX Runtime DLL + OrtEnv from `runtime_dir` (e.g. `.../_runners/onnxruntime`).
// Preloads pinned DirectML.dll & dxcompiler.dll when present using safe DLL search flags.
int32_t huiyu_ort_init(const uint8_t *dir_ptr, int32_t dir_len) {
    if (!dir_ptr || dir_len <= 0) {
        set_last_err("runtime_dir is empty");
        return -1;
    }
    AcquireSRWLockExclusive(&g_ort_lock);
    if (g_ort_initialized) {
        ReleaseSRWLockExclusive(&g_ort_lock);
        return 0;
    }

    wchar_t *wdir = utf8_to_wide_alloc((const char *)dir_ptr, (size_t)dir_len);
    if (!wdir) {
        set_last_err("invalid UTF-8 runtime_dir");
        ReleaseSRWLockExclusive(&g_ort_lock);
        return -2;
    }

    DWORD flags = LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32;
    wchar_t *wdml = join_wide_path(wdir, L"DirectML.dll");
    wchar_t *wdxc = join_wide_path(wdir, L"dxcompiler.dll");
    wchar_t *wort = join_wide_path(wdir, L"onnxruntime.dll");

    if (wdml && GetFileAttributesW(wdml) != INVALID_FILE_ATTRIBUTES) {
        g_h_dml = LoadLibraryExW(wdml, NULL, flags);
    }
    if (wdxc && GetFileAttributesW(wdxc) != INVALID_FILE_ATTRIBUTES) {
        g_h_dxc = LoadLibraryExW(wdxc, NULL, flags);
    }
    if (!wort || GetFileAttributesW(wort) == INVALID_FILE_ATTRIBUTES) {
        set_last_err("onnxruntime.dll not found in runtime_dir");
        free(wdir); free(wdml); free(wdxc); free(wort);
        ReleaseSRWLockExclusive(&g_ort_lock);
        return -3;
    }
    g_h_ort = LoadLibraryExW(wort, NULL, flags);
    free(wdir); free(wdml); free(wdxc); free(wort);

    if (!g_h_ort) {
        char buf[160];
        snprintf(buf, sizeof(buf), "LoadLibraryExW(onnxruntime.dll) failed: win32=%lu", (unsigned long)GetLastError());
        set_last_err(buf);
        ReleaseSRWLockExclusive(&g_ort_lock);
        return -4;
    }

    OrtGetApiBaseFn get_base = (OrtGetApiBaseFn)GetProcAddress(g_h_ort, "OrtGetApiBase");
    if (!get_base) {
        set_last_err("OrtGetApiBase symbol missing in onnxruntime.dll");
        ReleaseSRWLockExclusive(&g_ort_lock);
        return -5;
    }
    const OrtApiBase *base = get_base();
    if (!base || !base->GetApi) {
        set_last_err("OrtGetApiBase returned NULL");
        ReleaseSRWLockExclusive(&g_ort_lock);
        return -6;
    }
    if (base->GetVersionString) {
        const char *ver = base->GetVersionString();
        if (ver) {
            strncpy(g_ort_version, ver, sizeof(g_ort_version) - 1);
            g_ort_version[sizeof(g_ort_version) - 1] = '\0';
        }
    }
    g_ort_api = base->GetApi(ORT_API_VERSION_17);
    if (!g_ort_api) {
        set_last_err("OrtApi v17 unavailable in onnxruntime.dll");
        ReleaseSRWLockExclusive(&g_ort_lock);
        return -7;
    }

    OrtStatusPtr st = ORT_FN(g_ort_api, ORT_SLOT_CreateEnv, FnCreateEnv)(
        ORT_LOGGING_LEVEL_ERROR, "huiyu_ort_ffi", &g_ort_env
    );
    if (check_ort_status(st, "CreateEnv") != 0) {
        ReleaseSRWLockExclusive(&g_ort_lock);
        return -8;
    }

    st = ORT_FN(g_ort_api, ORT_SLOT_CreateCpuMemoryInfo, FnCreateCpuMemoryInfo)(
        ORT_ARENA_ALLOCATOR, ORT_MEM_TYPE_DEFAULT, &g_cpu_mem
    );
    if (check_ort_status(st, "CreateCpuMemoryInfo") != 0) {
        ReleaseSRWLockExclusive(&g_ort_lock);
        return -9;
    }

    st = ORT_FN(g_ort_api, ORT_SLOT_GetAllocatorWithDefaultOptions, FnGetAllocatorWithDefaultOptions)(
        &g_default_alloc
    );
    if (check_ort_status(st, "GetAllocatorWithDefaultOptions") != 0) {
        ReleaseSRWLockExclusive(&g_ort_lock);
        return -10;
    }

    g_ort_initialized = 1;
    ReleaseSRWLockExclusive(&g_ort_lock);
    return 0;
}

// ---------------------------------------------------------------------------
// 3. Managed Session Wrapper (`HuiyuOrtSession`) with Atomic RunOptions Cancel
// ---------------------------------------------------------------------------
// EP codes: 0 = cpu, 1 = directml, 2 = webgpu

typedef struct {
    SRWLOCK lock;
    OrtSession *session;
    OrtRunOptions *run_opts;
    volatile LONG cancelled;
    int32_t ep_kind;
    char input_name[128];
    char output_name[128];
} HuiyuOrtSession;

static int try_create_session_with_ep(
    const wchar_t *wmodel,
    const wchar_t *wcache,
    int32_t ep_kind,
    OrtSession **out_session
) {
    OrtSessionOptions *opts = NULL;
    OrtStatusPtr st = ORT_FN(g_ort_api, ORT_SLOT_CreateSessionOptions, FnCreateSessionOptions)(&opts);
    if (check_ort_status(st, "CreateSessionOptions") != 0) return -1;

    ORT_FN(g_ort_api, ORT_SLOT_SetSessionGraphOptimizationLevel, FnSetSessionGraphOptLevel)(opts, ORT_ENABLE_ALL);

    if (ep_kind == 2) {
        // WebGPU (Dawn D3D12)
        ORT_FN(g_ort_api, ORT_SLOT_DisableMemPattern, FnDisableMemPattern)(opts);
        ORT_FN(g_ort_api, ORT_SLOT_SetSessionExecutionMode, FnSetSessionExecutionMode)(opts, ORT_SEQUENTIAL);
        const char *keys[1] = { "dawnBackendType" };
        const char *vals[1] = { "D3D12" };
        st = ORT_FN(g_ort_api, ORT_SLOT_SessionOptionsAppendExecutionProvider, FnAppendExecutionProvider)(
            opts, "WebGPU", keys, vals, 1
        );
        if (check_ort_status(st, "AppendExecutionProvider(WebGPU)") != 0) {
            ORT_FN(g_ort_api, ORT_SLOT_ReleaseSessionOptions, FnReleasePtr)(opts);
            return -2;
        }
    } else if (ep_kind == 1) {
        // DirectML (device 0)
        ORT_FN(g_ort_api, ORT_SLOT_DisableMemPattern, FnDisableMemPattern)(opts);
        ORT_FN(g_ort_api, ORT_SLOT_SetSessionExecutionMode, FnSetSessionExecutionMode)(opts, ORT_SEQUENTIAL);
        const void *dml_api = NULL;
        st = ORT_FN(g_ort_api, ORT_SLOT_GetExecutionProviderApi, FnGetExecutionProviderApi)(
            "DML", ORT_API_VERSION_17, &dml_api
        );
        if (check_ort_status(st, "GetExecutionProviderApi(DML)") != 0 || !dml_api) {
            ORT_FN(g_ort_api, ORT_SLOT_ReleaseSessionOptions, FnReleasePtr)(opts);
            return -3;
        }
        FnAppendDml append_dml = ((const FnAppendDml *)dml_api)[0];
        st = append_dml(opts, 0);
        if (check_ort_status(st, "SessionOptionsAppendExecutionProvider_DML") != 0) {
            ORT_FN(g_ort_api, ORT_SLOT_ReleaseSessionOptions, FnReleasePtr)(opts);
            return -4;
        }
    } else {
        // CPU
        SYSTEM_INFO si;
        GetSystemInfo(&si);
        int threads = (int)si.dwNumberOfProcessors;
        if (threads < 1) threads = 1;
        if (threads > 8) threads = 8;
        ORT_FN(g_ort_api, ORT_SLOT_SetIntraOpNumThreads, FnSetIntraOpNumThreads)(opts, threads);
    }

    const wchar_t *load_path = wmodel;
    if (wcache && wcslen(wcache) > 0) {
        if (GetFileAttributesW(wcache) != INVALID_FILE_ATTRIBUTES) {
            load_path = wcache;
        } else {
            ORT_FN(g_ort_api, ORT_SLOT_SetOptimizedModelFilePath, FnSetOptimizedModelFilePath)(opts, wcache);
        }
    }

    st = ORT_FN(g_ort_api, ORT_SLOT_CreateSession, FnCreateSession)(g_ort_env, load_path, opts, out_session);
    ORT_FN(g_ort_api, ORT_SLOT_ReleaseSessionOptions, FnReleasePtr)(opts);
    if (check_ort_status(st, "CreateSession") != 0) {
        return -5;
    }
    return 0;
}

// Opens an ONNX session with automatic EP fallback:
// `ep_pref`: 0=CpuOnly, 1=DirectMlThenCpu, 2=WebGpuThenCpu.
// Outputs: `out_handle[0]` = session pointer, `out_ep[0]` = actual EP (0=cpu, 1=directml, 2=webgpu).
int32_t huiyu_ort_session_open(
    const uint8_t *model_ptr, int32_t model_len,
    const uint8_t *cache_ptr, int32_t cache_len,
    int32_t ep_pref,
    uint64_t *out_handle,
    int32_t *out_ep
) {
    if (!g_ort_initialized || !g_ort_api || !g_ort_env) {
        set_last_err("ONNX Runtime not initialized");
        return -1;
    }
    if (!model_ptr || model_len <= 0 || !out_handle || !out_ep) {
        set_last_err("invalid arguments to session_open");
        return -2;
    }
    *out_handle = 0;
    *out_ep = 0;

    wchar_t *wmodel = utf8_to_wide_alloc((const char *)model_ptr, (size_t)model_len);
    wchar_t *wcache = (cache_ptr && cache_len > 0)
        ? utf8_to_wide_alloc((const char *)cache_ptr, (size_t)cache_len)
        : NULL;
    if (!wmodel || GetFileAttributesW(wmodel) == INVALID_FILE_ATTRIBUTES) {
        set_last_err("ONNX model file not found");
        free(wmodel); free(wcache);
        return -3;
    }

    OrtSession *sess = NULL;
    int32_t actual_ep = 0;
    int ok = -1;

    if (ep_pref == 2) {
        ok = try_create_session_with_ep(wmodel, wcache, 2, &sess);
        if (ok == 0) actual_ep = 2;
    } else if (ep_pref == 1) {
        ok = try_create_session_with_ep(wmodel, wcache, 1, &sess);
        if (ok == 0) actual_ep = 1;
    }

    if (ok != 0) {
        // Fallback to CPU (never reuse an EP-specific cache path across EPs)
        ok = try_create_session_with_ep(wmodel, (ep_pref == 0 ? wcache : NULL), 0, &sess);
        if (ok == 0) actual_ep = 0;
    }

    free(wmodel);
    free(wcache);
    if (ok != 0 || !sess) {
        return -4;
    }

    OrtRunOptions *run_opts = NULL;
    OrtStatusPtr st = ORT_FN(g_ort_api, ORT_SLOT_CreateRunOptions, FnCreateRunOptions)(&run_opts);
    if (check_ort_status(st, "CreateRunOptions") != 0) {
        ORT_FN(g_ort_api, ORT_SLOT_ReleaseSession, FnReleasePtr)(sess);
        return -5;
    }

    HuiyuOrtSession *wrap = (HuiyuOrtSession *)calloc(1, sizeof(HuiyuOrtSession));
    if (!wrap) {
        ORT_FN(g_ort_api, ORT_SLOT_ReleaseRunOptions, FnReleasePtr)(run_opts);
        ORT_FN(g_ort_api, ORT_SLOT_ReleaseSession, FnReleasePtr)(sess);
        set_last_err("out of memory allocating HuiyuOrtSession");
        return -6;
    }
    InitializeSRWLock(&wrap->lock);
    wrap->session = sess;
    wrap->run_opts = run_opts;
    wrap->ep_kind = actual_ep;

    // Cache primary input/output names (index 0)
    size_t in_cnt = 0, out_cnt = 0;
    ORT_FN(g_ort_api, ORT_SLOT_SessionGetInputCount, FnSessionGetCount)(sess, &in_cnt);
    ORT_FN(g_ort_api, ORT_SLOT_SessionGetOutputCount, FnSessionGetCount)(sess, &out_cnt);
    if (in_cnt > 0) {
        char *nm = NULL;
        OrtStatusPtr ns = ORT_FN(g_ort_api, ORT_SLOT_SessionGetInputName, FnSessionGetName)(sess, 0, g_default_alloc, &nm);
        if (!ns && nm) {
            strncpy(wrap->input_name, nm, sizeof(wrap->input_name) - 1);
            ORT_FN(g_ort_api, ORT_SLOT_AllocatorFree, FnAllocatorFree)(g_default_alloc, nm);
        } else if (ns) {
            ORT_FN(g_ort_api, ORT_SLOT_ReleaseStatus, FnReleasePtr)(ns);
        }
    }
    if (out_cnt > 0) {
        char *nm = NULL;
        OrtStatusPtr ns = ORT_FN(g_ort_api, ORT_SLOT_SessionGetOutputName, FnSessionGetName)(sess, 0, g_default_alloc, &nm);
        if (!ns && nm) {
            strncpy(wrap->output_name, nm, sizeof(wrap->output_name) - 1);
            ORT_FN(g_ort_api, ORT_SLOT_AllocatorFree, FnAllocatorFree)(g_default_alloc, nm);
        } else if (ns) {
            ORT_FN(g_ort_api, ORT_SLOT_ReleaseStatus, FnReleasePtr)(ns);
        }
    }

    *out_handle = (uint64_t)(uintptr_t)wrap;
    *out_ep = actual_ep;
    return 0;
}

int32_t huiyu_ort_session_cancel(uint64_t handle) {
    if (!handle || !g_ort_api) return 0;
    HuiyuOrtSession *wrap = (HuiyuOrtSession *)(uintptr_t)handle;
    InterlockedExchange(&wrap->cancelled, 1);
    AcquireSRWLockShared(&wrap->lock);
    if (wrap->run_opts) {
        OrtStatusPtr st = ORT_FN(g_ort_api, ORT_SLOT_RunOptionsSetTerminate, FnRunOptionsSetTerminate)(wrap->run_opts);
        if (st) ORT_FN(g_ort_api, ORT_SLOT_ReleaseStatus, FnReleasePtr)(st);
    }
    ReleaseSRWLockShared(&wrap->lock);
    return 1;
}

void huiyu_ort_session_close(uint64_t handle) {
    if (!handle || !g_ort_api) return;
    HuiyuOrtSession *wrap = (HuiyuOrtSession *)(uintptr_t)handle;
    AcquireSRWLockExclusive(&wrap->lock);
    if (wrap->run_opts) {
        ORT_FN(g_ort_api, ORT_SLOT_ReleaseRunOptions, FnReleasePtr)(wrap->run_opts);
        wrap->run_opts = NULL;
    }
    if (wrap->session) {
        ORT_FN(g_ort_api, ORT_SLOT_ReleaseSession, FnReleasePtr)(wrap->session);
        wrap->session = NULL;
    }
    ReleaseSRWLockExclusive(&wrap->lock);
    free(wrap);
}

// ---------------------------------------------------------------------------
// 4. Shared Tensor Run Helper
// ---------------------------------------------------------------------------

static int run_single_f32_tensor(
    HuiyuOrtSession *wrap,
    const char *in_name,
    const char *out_name,
    float *in_data,
    size_t in_count,
    const int64_t *in_shape,
    size_t in_rank,
    float **out_heap_copy,
    size_t *out_count,
    int64_t out_dims4[4]
) {
    if (!wrap || !wrap->session || !g_ort_api || !g_cpu_mem) return -1;
    InterlockedExchange(&wrap->cancelled, 0);
    OrtStatusPtr st = ORT_FN(g_ort_api, ORT_SLOT_RunOptionsUnsetTerminate, FnRunOptionsUnsetTerminate)(wrap->run_opts);
    if (st) ORT_FN(g_ort_api, ORT_SLOT_ReleaseStatus, FnReleasePtr)(st);

    const char *use_in = (in_name && in_name[0]) ? in_name : wrap->input_name;
    const char *use_out = (out_name && out_name[0]) ? out_name : wrap->output_name;

    OrtValue *in_val = NULL;
    st = ORT_FN(g_ort_api, ORT_SLOT_CreateTensorWithDataAsOrtValue, FnCreateTensorWithData)(
        g_cpu_mem, in_data, in_count * sizeof(float), in_shape, in_rank,
        ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT, &in_val
    );
    if (check_ort_status(st, "CreateTensorWithDataAsOrtValue") != 0) return -2;

    const char *in_names[1] = { use_in };
    const OrtValue *in_vals[1] = { in_val };
    const char *out_names[1] = { use_out };
    OrtValue *out_vals[1] = { NULL };

    st = ORT_FN(g_ort_api, ORT_SLOT_Run, FnRun)(
        wrap->session, wrap->run_opts, in_names, in_vals, 1, out_names, 1, out_vals
    );
    ORT_FN(g_ort_api, ORT_SLOT_ReleaseValue, FnReleasePtr)(in_val);
    if (check_ort_status(st, "Run") != 0) {
        if (InterlockedCompareExchange(&wrap->cancelled, 0, 0) != 0) return -499;
        return -3;
    }
    if (InterlockedCompareExchange(&wrap->cancelled, 0, 0) != 0) {
        if (out_vals[0]) ORT_FN(g_ort_api, ORT_SLOT_ReleaseValue, FnReleasePtr)(out_vals[0]);
        set_last_err("inference cancelled");
        return -499;
    }
    if (!out_vals[0]) {
        set_last_err("ORT Run returned NULL output tensor");
        return -4;
    }

    OrtTensorTypeAndShapeInfo *info = NULL;
    st = ORT_FN(g_ort_api, ORT_SLOT_GetTensorTypeAndShape, FnGetTensorTypeAndShape)(out_vals[0], &info);
    if (check_ort_status(st, "GetTensorTypeAndShape") != 0) {
        ORT_FN(g_ort_api, ORT_SLOT_ReleaseValue, FnReleasePtr)(out_vals[0]);
        return -5;
    }

    size_t elem_cnt = 0;
    size_t rank = 0;
    int64_t dims[8] = {0};
    ORT_FN(g_ort_api, ORT_SLOT_GetTensorShapeElementCount, FnGetTensorShapeElementCount)(info, &elem_cnt);
    ORT_FN(g_ort_api, ORT_SLOT_GetDimensionsCount, FnGetDimensionsCount)(info, &rank);
    if (rank > 8) rank = 8;
    if (rank > 0) {
        ORT_FN(g_ort_api, ORT_SLOT_GetDimensions, FnGetDimensions)(info, dims, rank);
    }
    ORT_FN(g_ort_api, ORT_SLOT_ReleaseTensorTypeAndShapeInfo, FnReleasePtr)(info);
    for (int i = 0; i < 4; i++) {
        out_dims4[i] = (i < (int)rank) ? dims[i] : 0;
    }

    void *raw_out = NULL;
    st = ORT_FN(g_ort_api, ORT_SLOT_GetTensorMutableData, FnGetTensorMutableData)(out_vals[0], &raw_out);
    if (check_ort_status(st, "GetTensorMutableData") != 0 || !raw_out) {
        ORT_FN(g_ort_api, ORT_SLOT_ReleaseValue, FnReleasePtr)(out_vals[0]);
        return -6;
    }

    float *copy = (float *)malloc(elem_cnt * sizeof(float));
    if (!copy) {
        ORT_FN(g_ort_api, ORT_SLOT_ReleaseValue, FnReleasePtr)(out_vals[0]);
        set_last_err("out of memory copying ORT output tensor");
        return -7;
    }
    memcpy(copy, raw_out, elem_cnt * sizeof(float));
    ORT_FN(g_ort_api, ORT_SLOT_ReleaseValue, FnReleasePtr)(out_vals[0]);

    *out_heap_copy = copy;
    *out_count = elem_cnt;
    return 0;
}

// ---------------------------------------------------------------------------
// 5. Production Pipeline A: MangaLine (`line-fp32.onnx`)
//    Matches `manga_line_onnx.rs` 1:1: BT.601 grayscale + 16-multiple white pad (255.0)
//    -> `[1, 1, H_pad, W_pad]` -> clamp [0, 255] + trunc -> output grayscale `u8` (W * H)
// ---------------------------------------------------------------------------

#if defined(_M_X64) || defined(__x86_64__)
static ORT_TARGET_AVX2 void manga_rgb_to_gray_row_avx2(const uint8_t *src, float *dst, size_t w) {
    const __m128i shuf_r0 = _mm_setr_epi8(0, 3, 6, 9, 12, 15, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1);
    const __m128i shuf_r1 = _mm_setr_epi8(-1, -1, -1, -1, -1, -1, 2, 5, -1, -1, -1, -1, -1, -1, -1, -1);
    const __m128i shuf_g0 = _mm_setr_epi8(1, 4, 7, 10, 13, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1);
    const __m128i shuf_g1 = _mm_setr_epi8(-1, -1, -1, -1, -1, 0, 3, 6, -1, -1, -1, -1, -1, -1, -1, -1);
    const __m128i shuf_b0 = _mm_setr_epi8(2, 5, 8, 11, 14, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1);
    const __m128i shuf_b1 = _mm_setr_epi8(-1, -1, -1, -1, -1, 1, 4, 7, -1, -1, -1, -1, -1, -1, -1, -1);
    const __m256 cr = _mm256_set1_ps(0.299f);
    const __m256 cg = _mm256_set1_ps(0.587f);
    const __m256 cb = _mm256_set1_ps(0.114f);
    size_t x = 0;
    for (; x + 8u <= w; x += 8u) {
        const uint8_t *p = src + x * 3u;
        __m128i v0 = _mm_loadu_si128((const __m128i *)p);
        __m128i v1 = _mm_loadl_epi64((const __m128i *)(p + 16));
        __m128i r8 = _mm_or_si128(_mm_shuffle_epi8(v0, shuf_r0), _mm_shuffle_epi8(v1, shuf_r1));
        __m128i g8 = _mm_or_si128(_mm_shuffle_epi8(v0, shuf_g0), _mm_shuffle_epi8(v1, shuf_g1));
        __m128i b8 = _mm_or_si128(_mm_shuffle_epi8(v0, shuf_b0), _mm_shuffle_epi8(v1, shuf_b1));
        __m256 r = _mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(r8));
        __m256 g = _mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(g8));
        __m256 b = _mm256_cvtepi32_ps(_mm256_cvtepu8_epi32(b8));
        __m256 gray = _mm256_add_ps(_mm256_add_ps(_mm256_mul_ps(cr, r), _mm256_mul_ps(cg, g)), _mm256_mul_ps(cb, b));
        _mm256_storeu_ps(dst + x, gray);
    }
    for (; x < w; x++) {
        float r = (float)src[x * 3u + 0u];
        float g = (float)src[x * 3u + 1u];
        float b = (float)src[x * 3u + 2u];
        dst[x] = 0.299f * r + 0.587f * g + 0.114f * b;
    }
}

static ORT_TARGET_AVX2 void manga_f32_to_u8_row_avx2(const float *src, uint8_t *dst, size_t w) {
    const __m256 v_zero = _mm256_setzero_ps();
    const __m256 v_255 = _mm256_set1_ps(255.0f);
    size_t x = 0;
    for (; x + 16u <= w; x += 16u) {
        __m256 f0 = _mm256_min_ps(_mm256_max_ps(_mm256_loadu_ps(src + x), v_zero), v_255);
        __m256 f1 = _mm256_min_ps(_mm256_max_ps(_mm256_loadu_ps(src + x + 8u), v_zero), v_255);
        __m256i i0 = _mm256_cvttps_epi32(f0);
        __m256i i1 = _mm256_cvttps_epi32(f1);
        __m256i p16 = _mm256_packs_epi32(i0, i1);
        __m128i plo = _mm256_castsi256_si128(p16);
        __m128i phi = _mm256_extracti128_si256(p16, 1);
        __m128i u8v = _mm_packus_epi16(_mm_unpacklo_epi64(plo, phi), _mm_unpackhi_epi64(plo, phi));
        _mm_storeu_si128((__m128i *)(dst + x), u8v);
    }
    for (; x < w; x++) {
        float v = src[x];
        if (v < 0.0f) v = 0.0f;
        if (v > 255.0f) v = 255.0f;
        dst[x] = (uint8_t)((int)v);
    }
}
#endif

int32_t huiyu_ort_manga_line_rgb(
    uint64_t handle,
    const uint8_t *rgb,
    uint32_t width,
    uint32_t height,
    uint8_t *out_gray
) {
    if (!handle || !rgb || !out_gray || width == 0 || height == 0) {
        set_last_err("invalid arguments to manga_line_rgb");
        return -1;
    }
    HuiyuOrtSession *wrap = (HuiyuOrtSession *)(uintptr_t)handle;

    size_t w = (size_t)width;
    size_t h = (size_t)height;
    size_t pad_w = ((w + 15u) / 16u) * 16u;
    size_t pad_h = ((h + 15u) / 16u) * 16u;
    size_t pad_area = pad_w * pad_h;

    float *in_buf = (float *)malloc(pad_area * sizeof(float));
    if (!in_buf) {
        set_last_err("out of memory allocating MangaLine input");
        return -2;
    }

    int use_avx2 = ort_cpu_has_avx2();
    for (size_t y = 0; y < pad_h; y++) {
        float *dst = in_buf + y * pad_w;
        if (y < h) {
            const uint8_t *src = rgb + y * w * 3u;
#if defined(_M_X64) || defined(__x86_64__)
            if (use_avx2) {
                manga_rgb_to_gray_row_avx2(src, dst, w);
            } else
#endif
            {
                for (size_t x = 0; x < w; x++) {
                    float r = (float)src[x * 3u + 0u];
                    float g = (float)src[x * 3u + 1u];
                    float b = (float)src[x * 3u + 2u];
                    dst[x] = 0.299f * r + 0.587f * g + 0.114f * b;
                }
            }
            for (size_t x = w; x < pad_w; x++) dst[x] = 255.0f;
        } else {
            for (size_t x = 0; x < pad_w; x++) dst[x] = 255.0f;
        }
    }

    int64_t in_shape[4] = { 1, 1, (int64_t)pad_h, (int64_t)pad_w };
    float *out_f32 = NULL;
    size_t out_cnt = 0;
    int64_t out_dims[4] = {0};

    int rc = run_single_f32_tensor(
        wrap, "image", "line", in_buf, pad_area, in_shape, 4, &out_f32, &out_cnt, out_dims
    );
    free(in_buf);
    if (rc != 0) return rc;

    if (out_dims[0] != 1 || out_dims[1] != 1
        || out_dims[2] != (int64_t)pad_h || out_dims[3] != (int64_t)pad_w
        || out_cnt != pad_area) {
        free(out_f32);
        set_last_err("MangaLine output shape mismatch");
        return -10;
    }

    for (size_t i = 0; i < pad_area; i++) {
        if (!isfinite(out_f32[i])) {
            free(out_f32);
            set_last_err("MangaLine output contains non-finite value");
            return -11;
        }
    }

    // Store truncated [0..255] line intensity (255 = white background, 0 = black ink),
    // matching Rust `1.0 - value.clamp(0.0, 255.0).trunc() / 255.0` inverted back to u8 gray.
    for (size_t y = 0; y < h; y++) {
        const float *src = out_f32 + y * pad_w;
        uint8_t *dst = out_gray + y * w;
#if defined(_M_X64) || defined(__x86_64__)
        if (use_avx2) {
            manga_f32_to_u8_row_avx2(src, dst, w);
        } else
#endif
        {
            for (size_t x = 0; x < w; x++) {
                float v = src[x];
                if (v < 0.0f) v = 0.0f;
                if (v > 255.0f) v = 255.0f;
                dst[x] = (uint8_t)((int)v);
            }
        }
    }
    free(out_f32);
    return 0;
}

// ---------------------------------------------------------------------------
// 6. Production Pipeline B: PixAI Tagger v1.0 (`model.onnx`, 30,877 classes)
//    Matches `pixai_onnx.rs` 1:1: separable Triangle filter resize into 1008x1008 letterbox,
//    normalized via `(v / 255.0 - 0.5) / 0.5` with -1.0 padding, NCHW `[1, 3, 1008, 1008]`
// ---------------------------------------------------------------------------

typedef struct {
    uint32_t start;
    uint32_t count;
    uint32_t offset;
} OrtTriSpan;

static int ort_build_tri_spans(
    uint32_t src_len,
    uint32_t dst_len,
    OrtTriSpan **out_spans,
    float **out_weights,
    uint32_t *out_max_count
) {
    double ratio = (double)src_len / (double)dst_len;
    double scale = ratio > 1.0 ? ratio : 1.0;
    double inv_scale = 1.0 / scale;
    uint32_t max_taps = (uint32_t)ceil(2.0 * scale) + 3u;
    OrtTriSpan *spans = (OrtTriSpan *)malloc((size_t)dst_len * sizeof(OrtTriSpan));
    float *weights = (float *)malloc((size_t)dst_len * (size_t)max_taps * sizeof(float));
    if (!spans || !weights) {
        free(spans);
        free(weights);
        return -1;
    }
    uint32_t cursor = 0;
    uint32_t max_cnt = 1u;
    for (uint32_t d = 0; d < dst_len; d++) {
        double center = ((double)d + 0.5) * ratio - 0.5;
        int left = (int)floor(center - scale);
        int right = (int)ceil(center + scale);
        if (left < 0) left = 0;
        if (right >= (int)src_len) right = (int)src_len - 1;
        while (left < right && fabs(((double)left - center) * inv_scale) >= 1.0) left++;
        while (right > left && fabs(((double)right - center) * inv_scale) >= 1.0) right--;
        double wsum = 0.0;
        uint32_t cnt = (uint32_t)(right - left + 1);
        for (uint32_t k = 0; k < cnt; k++) {
            double dist = fabs(((double)(left + (int)k) - center) * inv_scale);
            double w = dist < 1.0 ? (1.0 - dist) : 0.0;
            wsum += w;
        }
        double inv_w = wsum > 0.0 ? (1.0 / wsum) : 1.0;
        spans[d].start = (uint32_t)left;
        spans[d].count = cnt;
        spans[d].offset = cursor;
        for (uint32_t k = 0; k < cnt; k++) {
            double dist = fabs(((double)(left + (int)k) - center) * inv_scale);
            double w = (dist < 1.0 ? (1.0 - dist) : 0.0) * inv_w;
            weights[cursor++] = (float)w;
        }
        if (cnt > max_cnt) max_cnt = cnt;
    }
    *out_spans = spans;
    *out_weights = weights;
    if (out_max_count) *out_max_count = max_cnt;
    return 0;
}

#if defined(_M_X64) || defined(__x86_64__)
static ORT_TARGET_AVX2 void ort_tri_horiz_row_avx2(
    const uint8_t *srow,
    float *drow,
    uint32_t sw,
    uint32_t dw,
    const OrtTriSpan *x_spans,
    const float *x_weights
) {
    // Safe 4-byte loads for all pixels except the very last pixel of the source row
    const uint32_t safe_sw = (sw > 1u) ? (sw - 1u) : 0u;
    for (uint32_t dx = 0; dx < dw; dx++) {
        uint32_t start = x_spans[dx].start;
        uint32_t count = x_spans[dx].count;
        const float *w = x_weights + x_spans[dx].offset;
        const uint8_t *p = srow + (size_t)start * 3u;
        __m128 acc;
        if (start + count <= safe_sw) {
            if (count == 4u) {
                uint32_t px0, px1, px2, px3;
                memcpy(&px0, p + 0u, 4u);
                memcpy(&px1, p + 3u, 4u);
                memcpy(&px2, p + 6u, 4u);
                memcpy(&px3, p + 9u, 4u);
                __m128 f0 = _mm_cvtepi32_ps(_mm_cvtepu8_epi32(_mm_cvtsi32_si128((int)px0)));
                __m128 f1 = _mm_cvtepi32_ps(_mm_cvtepu8_epi32(_mm_cvtsi32_si128((int)px1)));
                __m128 f2 = _mm_cvtepi32_ps(_mm_cvtepu8_epi32(_mm_cvtsi32_si128((int)px2)));
                __m128 f3 = _mm_cvtepi32_ps(_mm_cvtepu8_epi32(_mm_cvtsi32_si128((int)px3)));
                __m128 a0 = _mm_add_ps(_mm_mul_ps(f0, _mm_set1_ps(w[0])), _mm_mul_ps(f1, _mm_set1_ps(w[1])));
                __m128 a1 = _mm_add_ps(_mm_mul_ps(f2, _mm_set1_ps(w[2])), _mm_mul_ps(f3, _mm_set1_ps(w[3])));
                acc = _mm_add_ps(a0, a1);
            } else if (count == 5u) {
                uint32_t px0, px1, px2, px3, px4;
                memcpy(&px0, p + 0u, 4u);
                memcpy(&px1, p + 3u, 4u);
                memcpy(&px2, p + 6u, 4u);
                memcpy(&px3, p + 9u, 4u);
                memcpy(&px4, p + 12u, 4u);
                __m128 f0 = _mm_cvtepi32_ps(_mm_cvtepu8_epi32(_mm_cvtsi32_si128((int)px0)));
                __m128 f1 = _mm_cvtepi32_ps(_mm_cvtepu8_epi32(_mm_cvtsi32_si128((int)px1)));
                __m128 f2 = _mm_cvtepi32_ps(_mm_cvtepu8_epi32(_mm_cvtsi32_si128((int)px2)));
                __m128 f3 = _mm_cvtepi32_ps(_mm_cvtepu8_epi32(_mm_cvtsi32_si128((int)px3)));
                __m128 f4 = _mm_cvtepi32_ps(_mm_cvtepu8_epi32(_mm_cvtsi32_si128((int)px4)));
                __m128 a0 = _mm_add_ps(_mm_mul_ps(f0, _mm_set1_ps(w[0])), _mm_mul_ps(f1, _mm_set1_ps(w[1])));
                __m128 a1 = _mm_add_ps(_mm_mul_ps(f2, _mm_set1_ps(w[2])), _mm_mul_ps(f3, _mm_set1_ps(w[3])));
                acc = _mm_add_ps(_mm_add_ps(a0, a1), _mm_mul_ps(f4, _mm_set1_ps(w[4])));
            } else {
                __m128 a0 = _mm_setzero_ps();
                __m128 a1 = _mm_setzero_ps();
                uint32_t k = 0;
                for (; k + 1u < count; k += 2u) {
                    uint32_t px0, px1;
                    memcpy(&px0, p, 4u);
                    memcpy(&px1, p + 3u, 4u);
                    __m128 f0 = _mm_cvtepi32_ps(_mm_cvtepu8_epi32(_mm_cvtsi32_si128((int)px0)));
                    __m128 f1 = _mm_cvtepi32_ps(_mm_cvtepu8_epi32(_mm_cvtsi32_si128((int)px1)));
                    a0 = _mm_add_ps(a0, _mm_mul_ps(f0, _mm_set1_ps(w[k])));
                    a1 = _mm_add_ps(a1, _mm_mul_ps(f1, _mm_set1_ps(w[k + 1u])));
                    p += 6u;
                }
                acc = _mm_add_ps(a0, a1);
                if (k < count) {
                    uint32_t px0;
                    memcpy(&px0, p, 4u);
                    __m128 f0 = _mm_cvtepi32_ps(_mm_cvtepu8_epi32(_mm_cvtsi32_si128((int)px0)));
                    acc = _mm_add_ps(acc, _mm_mul_ps(f0, _mm_set1_ps(w[k])));
                }
            }
        } else {
            acc = _mm_setzero_ps();
            for (uint32_t k = 0; k < count; k++) {
                __m128 f0 = _mm_set_ps(0.0f, (float)p[2], (float)p[1], (float)p[0]);
                acc = _mm_add_ps(acc, _mm_mul_ps(f0, _mm_set1_ps(w[k])));
                p += 3u;
            }
        }
        // Ring row has +4 float padding at end, so 16B store is always in-bounds;
        // the 4th float is overwritten by dx+1.
        _mm_storeu_ps(drow + (size_t)dx * 3u, acc);
    }
}
#endif

static void ort_tri_horiz_row(
    const uint8_t *srow,
    float *drow,
    uint32_t dw,
    const OrtTriSpan *x_spans,
    const float *x_weights
) {
    for (uint32_t dx = 0; dx < dw; dx++) {
        uint32_t start = x_spans[dx].start;
        uint32_t count = x_spans[dx].count;
        const float *w = x_weights + x_spans[dx].offset;
        const uint8_t *p = srow + (size_t)start * 3u;
        float r = 0.0f, g = 0.0f, b = 0.0f;
        for (uint32_t k = 0; k < count; k++) {
            float wk = w[k];
            r += (float)p[0] * wk;
            g += (float)p[1] * wk;
            b += (float)p[2] * wk;
            p += 3;
        }
        float *o = drow + (size_t)dx * 3u;
        o[0] = r;
        o[1] = g;
        o[2] = b;
    }
}

#if defined(_M_X64) || defined(__x86_64__)
static ORT_TARGET_AVX2 void ort_tri_vert_row_avx2(
    const float *const *rows,
    const float *weights,
    uint32_t count,
    size_t row_floats,
    uint8_t *drow
) {
    const __m256 v_zero = _mm256_setzero_ps();
    const __m256 v_255 = _mm256_set1_ps(255.0f);
    const __m256 v_half = _mm256_set1_ps(0.5f);
    size_t i = 0;
    for (; i + 16u <= row_floats; i += 16u) {
        __m256 w0 = _mm256_set1_ps(weights[0]);
        __m256 a0 = _mm256_mul_ps(_mm256_loadu_ps(rows[0] + i), w0);
        __m256 a1 = _mm256_mul_ps(_mm256_loadu_ps(rows[0] + i + 8u), w0);
        for (uint32_t k = 1; k < count; k++) {
            __m256 wk = _mm256_set1_ps(weights[k]);
            a0 = _mm256_add_ps(a0, _mm256_mul_ps(_mm256_loadu_ps(rows[k] + i), wk));
            a1 = _mm256_add_ps(a1, _mm256_mul_ps(_mm256_loadu_ps(rows[k] + i + 8u), wk));
        }
        a0 = _mm256_min_ps(_mm256_max_ps(a0, v_zero), v_255);
        a1 = _mm256_min_ps(_mm256_max_ps(a1, v_zero), v_255);
        __m256i i0 = _mm256_cvttps_epi32(_mm256_add_ps(a0, v_half));
        __m256i i1 = _mm256_cvttps_epi32(_mm256_add_ps(a1, v_half));
        __m256i p16 = _mm256_packus_epi32(i0, i1);
        p16 = _mm256_permute4x64_epi64(p16, _MM_SHUFFLE(3, 1, 2, 0));
        __m128i lo = _mm256_castsi256_si128(p16);
        __m128i hi = _mm256_extracti128_si256(p16, 1);
        __m128i p8 = _mm_packus_epi16(lo, hi);
        _mm_storeu_si128((__m128i *)(drow + i), p8);
    }
    for (; i < row_floats; i++) {
        float acc = rows[0][i] * weights[0];
        for (uint32_t k = 1; k < count; k++) acc += rows[k][i] * weights[k];
        int vi = (int)(acc + 0.5f);
        if (vi < 0) vi = 0;
        if (vi > 255) vi = 255;
        drow[i] = (uint8_t)vi;
    }
}
#endif

static void ort_tri_vert_row_scalar(
    const float *const *rows,
    const float *weights,
    uint32_t count,
    size_t row_floats,
    uint8_t *drow
) {
    for (size_t i = 0; i < row_floats; i++) {
        float acc = rows[0][i] * weights[0];
        for (uint32_t k = 1; k < count; k++) acc += rows[k][i] * weights[k];
        int vi = (int)(acc + 0.5f);
        if (vi < 0) vi = 0;
        if (vi > 255) vi = 255;
        drow[i] = (uint8_t)vi;
    }
}

typedef struct {
    const uint8_t *src;
    uint8_t *dst;
    uint32_t sw, dw, dy_start, dy_end;
    const OrtTriSpan *x_spans;
    const float *x_weights;
    const OrtTriSpan *y_spans;
    const float *y_weights;
    uint32_t max_y_count;
    int use_avx2;
} OrtTriBandJob;

static void ort_tri_band_pool_task(uint32_t worker_idx, void *ctx) {
    OrtTriBandJob *j = &((OrtTriBandJob *)ctx)[worker_idx];
    size_t row_floats = (size_t)j->dw * 3u;
    size_t ring_stride = row_floats + 4u;
    size_t ring_cap = (size_t)j->max_y_count;
    float *ring_buf = (float *)malloc(ring_cap * ring_stride * sizeof(float));
    int64_t *ring_row_id = (int64_t *)malloc(ring_cap * sizeof(int64_t));
    const float **row_ptrs = (const float **)malloc(ring_cap * sizeof(const float *));
    if (!ring_buf || !ring_row_id || !row_ptrs) {
        free(ring_buf); free(ring_row_id); free(row_ptrs);
        return;
    }
    for (size_t i = 0; i < ring_cap; i++) ring_row_id[i] = -1;
    for (uint32_t dy = j->dy_start; dy < j->dy_end; dy++) {
        uint32_t top = j->y_spans[dy].start;
        uint32_t count = j->y_spans[dy].count;
        const float *yw = j->y_weights + j->y_spans[dy].offset;
        for (uint32_t k = 0; k < count; k++) {
            uint32_t iy = top + k;
            size_t slot = (size_t)iy % ring_cap;
            float *slot_buf = ring_buf + slot * ring_stride;
            if (ring_row_id[slot] != (int64_t)iy) {
#if defined(_M_X64) || defined(__x86_64__)
                if (j->use_avx2) {
                    ort_tri_horiz_row_avx2(j->src + (size_t)iy * j->sw * 3u, slot_buf, j->sw, j->dw, j->x_spans, j->x_weights);
                } else
#endif
                {
                    ort_tri_horiz_row(j->src + (size_t)iy * j->sw * 3u, slot_buf, j->dw, j->x_spans, j->x_weights);
                }
                ring_row_id[slot] = (int64_t)iy;
            }
            row_ptrs[k] = slot_buf;
        }
        uint8_t *drow = j->dst + (size_t)dy * row_floats;
#if defined(_M_X64) || defined(__x86_64__)
        if (j->use_avx2) {
            ort_tri_vert_row_avx2(row_ptrs, yw, count, row_floats, drow);
        } else
#endif
        {
            ort_tri_vert_row_scalar(row_ptrs, yw, count, row_floats, drow);
        }
    }
    free(row_ptrs);
    free(ring_row_id);
    free(ring_buf);
}

static void resize_rgb_triangle(
    const uint8_t *src, uint32_t sw, uint32_t sh,
    uint8_t *dst, uint32_t dw, uint32_t dh
) {
    if (sw == dw && sh == dh) {
        memcpy(dst, src, (size_t)sw * (size_t)sh * 3u);
        return;
    }
    OrtTriSpan *x_spans = NULL, *y_spans = NULL;
    float *x_weights = NULL, *y_weights = NULL;
    uint32_t max_y_count = 1u;
    if (ort_build_tri_spans(sw, dw, &x_spans, &x_weights, NULL) != 0 ||
        ort_build_tri_spans(sh, dh, &y_spans, &y_weights, &max_y_count) != 0) {
        free(x_spans); free(x_weights); free(y_spans); free(y_weights);
        return;
    }
    int use_avx2 = ort_cpu_has_avx2();
    uint32_t workers = ort_cpu_pool_max_parallelism();
    if (workers > 16u) workers = 16u;
    if (dh < 128u || (uint64_t)sw * (uint64_t)sh < 262144ULL) workers = 1u;
    if (workers <= 1u) {
        OrtTriBandJob job = { src, dst, sw, dw, 0u, dh, x_spans, x_weights, y_spans, y_weights, max_y_count, use_avx2 };
        ort_tri_band_pool_task(0u, &job);
    } else {
        OrtTriBandJob jobs[16];
        for (uint32_t t = 0u; t < workers; ++t) {
            jobs[t].src = src; jobs[t].dst = dst;
            jobs[t].sw = sw; jobs[t].dw = dw;
            jobs[t].dy_start = (uint32_t)(((uint64_t)dh * t) / workers);
            jobs[t].dy_end = (uint32_t)(((uint64_t)dh * (t + 1u)) / workers);
            jobs[t].x_spans = x_spans; jobs[t].x_weights = x_weights;
            jobs[t].y_spans = y_spans; jobs[t].y_weights = y_weights;
            jobs[t].max_y_count = max_y_count;
            jobs[t].use_avx2 = use_avx2;
        }
        ort_cpu_pool_run(ort_tri_band_pool_task, jobs, workers);
    }
    free(y_weights);
    free(y_spans);
    free(x_weights);
    free(x_spans);
}

int32_t huiyu_ort_pixai_tagger_rgb(
    uint64_t handle,
    const uint8_t *rgb,
    uint32_t width,
    uint32_t height,
    float *out_logits,
    uint32_t out_cap
) {
    if (!handle || !rgb || !out_logits || width == 0 || height == 0 || out_cap < 30877u) {
        set_last_err("invalid arguments to pixai_tagger_rgb");
        return -1;
    }
    HuiyuOrtSession *wrap = (HuiyuOrtSession *)(uintptr_t)handle;

    const uint32_t SIDE = 1008u;
    uint32_t max_side = width > height ? width : height;
    double scale = (double)SIDE / (double)max_side;
    uint32_t rw = (uint32_t)llround(scale * (double)width);
    uint32_t rh = (uint32_t)llround(scale * (double)height);
    if (rw < 1u) rw = 1u; if (rw > SIDE) rw = SIDE;
    if (rh < 1u) rh = 1u; if (rh > SIDE) rh = SIDE;

    uint8_t *resized = (uint8_t *)malloc((size_t)rw * (size_t)rh * 3u);
    size_t plane = (size_t)SIDE * (size_t)SIDE;
    float *nchw = (float *)malloc(3u * plane * sizeof(float));
    if (!resized || !nchw) {
        free(resized); free(nchw);
        set_last_err("out of memory in pixai_tagger_rgb");
        return -2;
    }

    resize_rgb_triangle(rgb, width, height, resized, rw, rh);

    float lut[256];
    for (int v = 0; v < 256; v++) {
        lut[v] = ((float)v / 255.0f - 0.5f) / 0.5f;
    }
    for (size_t i = 0; i < 3u * plane; i++) {
        nchw[i] = -1.0f;
    }

    size_t left = (size_t)((SIDE - rw) / 2u);
    size_t top = (size_t)((SIDE - rh) / 2u);
    float *ch0 = nchw;
    float *ch1 = nchw + plane;
    float *ch2 = nchw + 2u * plane;

    for (size_t y = 0; y < (size_t)rh; y++) {
        size_t dst_off = (y + top) * (size_t)SIDE + left;
        const uint8_t *srow = resized + y * (size_t)rw * 3u;
        for (size_t x = 0; x < (size_t)rw; x++) {
            ch0[dst_off + x] = lut[srow[x * 3u + 0u]];
            ch1[dst_off + x] = lut[srow[x * 3u + 1u]];
            ch2[dst_off + x] = lut[srow[x * 3u + 2u]];
        }
    }
    free(resized);

    int64_t in_shape[4] = { 1, 3, (int64_t)SIDE, (int64_t)SIDE };
    float *out_f32 = NULL;
    size_t out_cnt = 0;
    int64_t out_dims[4] = {0};

    int rc = run_single_f32_tensor(
        wrap, NULL, NULL, nchw, 3u * plane, in_shape, 4, &out_f32, &out_cnt, out_dims
    );
    free(nchw);
    if (rc != 0) return rc;

    if (out_cnt != 30877u || out_dims[0] != 1 || out_dims[1] != 30877) {
        free(out_f32);
        set_last_err("PixAI output tensor shape mismatch (expected [1, 30877])");
        return -10;
    }
    for (size_t i = 0; i < out_cnt; i++) {
        if (!isfinite(out_f32[i])) {
            free(out_f32);
            set_last_err("PixAI output contains non-finite logit");
            return -11;
        }
    }
    memcpy(out_logits, out_f32, out_cnt * sizeof(float));
    free(out_f32);
    return (int32_t)out_cnt;
}

int32_t huiyu_ort_clipseg_infer(
    uint64_t handle,
    const uint8_t *rgb,
    uint32_t width,
    uint32_t height,
    const int64_t *input_ids,
    const int64_t *attention_mask,
    uint32_t n_phrases,
    float *out_logits_352x352
) {
    if (!handle || !rgb || !input_ids || !attention_mask || !out_logits_352x352
        || width == 0 || height == 0 || n_phrases == 0 || n_phrases > 32u) {
        set_last_err("invalid arguments to clipseg_infer");
        return -1;
    }
    HuiyuOrtSession *wrap = (HuiyuOrtSession *)(uintptr_t)handle;
    InterlockedExchange(&wrap->cancelled, 0);
    if (wrap->run_opts) {
        OrtStatusPtr rs = ORT_FN(g_ort_api, ORT_SLOT_RunOptionsUnsetTerminate, FnRunOptionsUnsetTerminate)(wrap->run_opts);
        if (rs) ORT_FN(g_ort_api, ORT_SLOT_ReleaseStatus, FnReleasePtr)(rs);
    }

    const uint32_t SIDE = 352u;
    const size_t PLANE = (size_t)SIDE * (size_t)SIDE;
    const int64_t CLIPSEG_EOS_ID = 49407LL;

    // Determine effective max token length across all phrases (matching Rust clipseg_onnx.rs)
    size_t max_len = 2u;
    for (uint32_t p = 0u; p < n_phrases; ++p) {
        size_t len = 0u;
        const int64_t *mrow = attention_mask + (size_t)p * 77u;
        for (size_t k = 0u; k < 77u; ++k) {
            if (mrow[k] != 0) len = k + 1u;
        }
        if (len > max_len) max_len = len;
    }
    if (max_len > 77u) max_len = 77u;

    uint8_t *resized = (uint8_t *)malloc(PLANE * 3u);
    float *base_pixels = (float *)malloc(3u * PLANE * sizeof(float));
    if (!resized || !base_pixels) {
        free(resized); free(base_pixels);
        set_last_err("out of memory in clipseg_infer");
        return -2;
    }
    resize_rgb_triangle(rgb, width, height, resized, SIDE, SIDE);

    // Exact ImageNet normalization matching HuggingFace CLIPSegImageProcessor & Rust clipseg_onnx.rs
    const float mean[3] = { 0.485f, 0.456f, 0.406f };
    const float inv_std[3] = { 1.0f / 0.229f, 1.0f / 0.224f, 1.0f / 0.225f };
    float lut[3][256];
    for (int c = 0; c < 3; ++c) {
        for (int v = 0; v < 256; ++v) {
            lut[c][v] = ((float)v / 255.0f - mean[c]) * inv_std[c];
        }
    }
    for (size_t i = 0; i < PLANE; ++i) {
        base_pixels[i] = lut[0][resized[i * 3u + 0u]];
        base_pixels[PLANE + i] = lut[1][resized[i * 3u + 1u]];
        base_pixels[2u * PLANE + i] = lut[2][resized[i * 3u + 2u]];
    }
    free(resized);

    // Pre-replicate up to 4 copies of pixel_values (batch chunk size = 4; singleton on DirectML duplicated to 2)
    uint32_t max_batch = 1u;
    for (uint32_t off = 0u; off < n_phrases; off += 4u) {
        uint32_t blen = (n_phrases - off < 4u) ? (n_phrases - off) : 4u;
        uint32_t cnt = (wrap->ep_kind == 1 && blen < 2u) ? 2u : blen;
        if (cnt > max_batch) max_batch = cnt;
    }
    float *pixel_batch = (float *)malloc((size_t)max_batch * 3u * PLANE * sizeof(float));
    int64_t *batch_ids = (int64_t *)malloc((size_t)max_batch * max_len * sizeof(int64_t));
    int64_t *batch_mask = (int64_t *)malloc((size_t)max_batch * max_len * sizeof(int64_t));
    if (!pixel_batch || !batch_ids || !batch_mask) {
        free(base_pixels); free(pixel_batch); free(batch_ids); free(batch_mask);
        set_last_err("out of memory allocating clipseg batch buffers");
        return -2;
    }
    for (uint32_t b = 0u; b < max_batch; ++b) {
        memcpy(pixel_batch + (size_t)b * 3u * PLANE, base_pixels, 3u * PLANE * sizeof(float));
    }
    free(base_pixels);

    memset(out_logits_352x352, 0, PLANE * sizeof(float));

    for (uint32_t off = 0u; off < n_phrases; off += 4u) {
        if (InterlockedCompareExchange(&wrap->cancelled, 0, 0) != 0) {
            free(pixel_batch); free(batch_ids); free(batch_mask);
            set_last_err("inference cancelled");
            return -499;
        }
        uint32_t blen = (n_phrases - off < 4u) ? (n_phrases - off) : 4u;
        // DirectML Squeeze without axes drops batch=1; duplicate row 0 & reduce only `blen` rows.
        uint32_t count = (wrap->ep_kind == 1 && blen < 2u) ? 2u : blen;
        for (uint32_t r = 0u; r < count; ++r) {
            uint32_t src_p = off + (r % blen);
            const int64_t *s_ids = input_ids + (size_t)src_p * 77u;
            const int64_t *s_msk = attention_mask + (size_t)src_p * 77u;
            int64_t *d_ids = batch_ids + (size_t)r * max_len;
            int64_t *d_msk = batch_mask + (size_t)r * max_len;
            for (size_t k = 0u; k < max_len; ++k) {
                if (s_msk[k] != 0) {
                    d_ids[k] = s_ids[k];
                    d_msk[k] = 1;
                } else {
                    d_ids[k] = CLIPSEG_EOS_ID;
                    d_msk[k] = 0;
                }
            }
        }

        int64_t ids_shape[2] = { (int64_t)count, (int64_t)max_len };
        int64_t px_shape[4] = { (int64_t)count, 3, (int64_t)SIDE, (int64_t)SIDE };
        OrtValue *t_ids = NULL, *t_mask = NULL, *t_px = NULL;
        OrtStatusPtr st = NULL;

        st = ORT_FN(g_ort_api, ORT_SLOT_CreateTensorWithDataAsOrtValue, FnCreateTensorWithData)(
            g_cpu_mem, (void *)batch_ids, (size_t)count * max_len * sizeof(int64_t),
            ids_shape, 2, ONNX_TENSOR_ELEMENT_DATA_TYPE_INT64, &t_ids
        );
        if (check_ort_status(st, "CreateTensor(input_ids)") != 0) {
            free(pixel_batch); free(batch_ids); free(batch_mask); return -3;
        }
        st = ORT_FN(g_ort_api, ORT_SLOT_CreateTensorWithDataAsOrtValue, FnCreateTensorWithData)(
            g_cpu_mem, (void *)batch_mask, (size_t)count * max_len * sizeof(int64_t),
            ids_shape, 2, ONNX_TENSOR_ELEMENT_DATA_TYPE_INT64, &t_mask
        );
        if (check_ort_status(st, "CreateTensor(attention_mask)") != 0) {
            ORT_FN(g_ort_api, ORT_SLOT_ReleaseValue, FnReleasePtr)(t_ids);
            free(pixel_batch); free(batch_ids); free(batch_mask); return -4;
        }
        st = ORT_FN(g_ort_api, ORT_SLOT_CreateTensorWithDataAsOrtValue, FnCreateTensorWithData)(
            g_cpu_mem, (void *)pixel_batch, (size_t)count * 3u * PLANE * sizeof(float),
            px_shape, 4, ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT, &t_px
        );
        if (check_ort_status(st, "CreateTensor(pixel_values)") != 0) {
            ORT_FN(g_ort_api, ORT_SLOT_ReleaseValue, FnReleasePtr)(t_ids);
            ORT_FN(g_ort_api, ORT_SLOT_ReleaseValue, FnReleasePtr)(t_mask);
            free(pixel_batch); free(batch_ids); free(batch_mask); return -5;
        }

        const char *in_names[3] = { "input_ids", "attention_mask", "pixel_values" };
        const OrtValue *inputs[3] = { t_ids, t_mask, t_px };
        const char *out_names[1] = { "logits" };
        OrtValue *outputs[1] = { NULL };

        st = ORT_FN(g_ort_api, ORT_SLOT_Run, FnRun)(
            wrap->session, wrap->run_opts, in_names, inputs, 3, out_names, 1, outputs
        );
        ORT_FN(g_ort_api, ORT_SLOT_ReleaseValue, FnReleasePtr)(t_ids);
        ORT_FN(g_ort_api, ORT_SLOT_ReleaseValue, FnReleasePtr)(t_mask);
        ORT_FN(g_ort_api, ORT_SLOT_ReleaseValue, FnReleasePtr)(t_px);
        if (check_ort_status(st, "Run(clipseg)") != 0) {
            free(pixel_batch); free(batch_ids); free(batch_mask);
            if (InterlockedCompareExchange(&wrap->cancelled, 0, 0) != 0) return -499;
            return -6;
        }
        if (InterlockedCompareExchange(&wrap->cancelled, 0, 0) != 0) {
            if (outputs[0]) ORT_FN(g_ort_api, ORT_SLOT_ReleaseValue, FnReleasePtr)(outputs[0]);
            free(pixel_batch); free(batch_ids); free(batch_mask);
            set_last_err("inference cancelled");
            return -499;
        }

        OrtTensorTypeAndShapeInfo *info = NULL;
        st = ORT_FN(g_ort_api, ORT_SLOT_GetTensorTypeAndShape, FnGetTensorTypeAndShape)(outputs[0], &info);
        if (check_ort_status(st, "GetTensorTypeAndShape(clipseg)") != 0) {
            ORT_FN(g_ort_api, ORT_SLOT_ReleaseValue, FnReleasePtr)(outputs[0]);
            free(pixel_batch); free(batch_ids); free(batch_mask);
            return -7;
        }
        size_t rank = 0u, elem_cnt = 0u;
        int64_t dims[8] = {0};
        ORT_FN(g_ort_api, ORT_SLOT_GetDimensionsCount, FnGetDimensionsCount)(info, &rank);
        ORT_FN(g_ort_api, ORT_SLOT_GetTensorShapeElementCount, FnGetTensorShapeElementCount)(info, &elem_cnt);
        if (rank > 8u) rank = 8u;
        if (rank > 0u) ORT_FN(g_ort_api, ORT_SLOT_GetDimensions, FnGetDimensions)(info, dims, rank);
        ORT_FN(g_ort_api, ORT_SLOT_ReleaseTensorTypeAndShapeInfo, FnReleasePtr)(info);

        int shape_ok = (rank == 3u && dims[0] == (int64_t)count && dims[1] == (int64_t)SIDE && dims[2] == (int64_t)SIDE)
            || (count == 1u && rank == 2u && dims[0] == (int64_t)SIDE && dims[1] == (int64_t)SIDE);
        float *raw_out = NULL;
        st = ORT_FN(g_ort_api, ORT_SLOT_GetTensorMutableData, FnGetTensorMutableData)(outputs[0], (void **)&raw_out);
        if (!shape_ok || check_ort_status(st, "GetTensorMutableData(clipseg)") != 0 || !raw_out || elem_cnt < (size_t)blen * PLANE) {
            ORT_FN(g_ort_api, ORT_SLOT_ReleaseValue, FnReleasePtr)(outputs[0]);
            free(pixel_batch); free(batch_ids); free(batch_mask);
            set_last_err("CLIPSeg output tensor shape invalid");
            return -8;
        }
        for (size_t i = 0; i < (size_t)count * PLANE; ++i) {
            if (!isfinite(raw_out[i])) {
                ORT_FN(g_ort_api, ORT_SLOT_ReleaseValue, FnReleasePtr)(outputs[0]);
                free(pixel_batch); free(batch_ids); free(batch_mask);
                set_last_err("CLIPSeg output contains non-finite logits");
                return -9;
            }
        }
        for (uint32_t b = 0u; b < blen; ++b) {
            const float *row = raw_out + (size_t)b * PLANE;
            for (size_t i = 0; i < PLANE; ++i) {
                out_logits_352x352[i] += row[i];
            }
        }
        ORT_FN(g_ort_api, ORT_SLOT_ReleaseValue, FnReleasePtr)(outputs[0]);
    }

    free(pixel_batch); free(batch_ids); free(batch_mask);
    float inv_n = 1.0f / (float)n_phrases;
    for (size_t i = 0; i < PLANE; ++i) {
        out_logits_352x352[i] *= inv_n;
    }
    return (int32_t)PLANE;
}

// ---------------------------------------------------------------------------
// 7. Exact CLIPSeg Logits -> Soft Feathered Mask (1:1 match with Rust clipseg_onnx.rs)
// ---------------------------------------------------------------------------

static size_t cs_reflect_index(ptrdiff_t idx, size_t len) {
    if (len <= 1u) return 0u;
    ptrdiff_t period = (ptrdiff_t)(2u * (len - 1u));
    ptrdiff_t pos = idx % period;
    if (pos < 0) pos += period;
    size_t u = (size_t)pos;
    size_t m = (size_t)period - u;
    return u < m ? u : m;
}

static void cs_blur_h_band_scalar(
    const float *src,
    float *dst,
    size_t w,
    size_t stride,
    size_t y_start,
    size_t y_end,
    size_t radius,
    const size_t *idx_map
) {
    const size_t win = 2u * radius + 1u;
    const double inv_window = 1.0 / (double)win;
    const int fast_interior = (w > win);
    for (size_t y = y_start; y < y_end; ++y) {
        const float *in_row = src + y * stride;
        float *out_row = dst + y * stride;
        double acc = 0.0;
        for (size_t k = 0; k < win; ++k) {
            acc += (double)in_row[idx_map[k]];
        }
        out_row[0] = (float)(acc * inv_window);
        if (fast_interior) {
            for (size_t x = 1; x <= radius; ++x) {
                acc += (double)in_row[x + radius] - (double)in_row[idx_map[x - 1u]];
                out_row[x] = (float)(acc * inv_window);
            }
            size_t mid_end = w - radius;
            for (size_t x = radius + 1u; x < mid_end; ++x) {
                acc += (double)in_row[x + radius] - (double)in_row[x - radius - 1u];
                out_row[x] = (float)(acc * inv_window);
            }
            for (size_t x = mid_end; x < w; ++x) {
                acc += (double)in_row[idx_map[x + 2u * radius]] - (double)in_row[x - radius - 1u];
                out_row[x] = (float)(acc * inv_window);
            }
        } else {
            for (size_t x = 1; x < w; ++x) {
                acc += (double)in_row[idx_map[x + 2u * radius]] - (double)in_row[idx_map[x - 1u]];
                out_row[x] = (float)(acc * inv_window);
            }
        }
    }
}

#if defined(_M_X64) || defined(__x86_64__)
static ORT_TARGET_AVX2 void cs_blur_h_band_avx2(
    const float *src,
    float *dst,
    size_t w,
    size_t stride,
    size_t y_start,
    size_t y_end,
    size_t radius,
    const size_t *idx_map
) {
    const size_t win = 2u * radius + 1u;
    if (w <= win + 8u) {
        cs_blur_h_band_scalar(src, dst, w, stride, y_start, y_end, radius, idx_map);
        return;
    }
    const double inv_window = 1.0 / (double)win;
    const __m256d v_inv = _mm256_set1_pd(inv_window);
    const size_t mid_end = w - radius;
    size_t y = y_start;
    for (; y + 4u <= y_end; y += 4u) {
        const float *r0 = src + (y + 0u) * stride;
        const float *r1 = src + (y + 1u) * stride;
        const float *r2 = src + (y + 2u) * stride;
        const float *r3 = src + (y + 3u) * stride;
        float *o0 = dst + (y + 0u) * stride;
        float *o1 = dst + (y + 1u) * stride;
        float *o2 = dst + (y + 2u) * stride;
        float *o3 = dst + (y + 3u) * stride;

        __m256d acc = _mm256_setzero_pd();
        for (size_t k = 0; k < win; ++k) {
            size_t ix = idx_map[k];
            __m128 vf = _mm_set_ps(r3[ix], r2[ix], r1[ix], r0[ix]);
            acc = _mm256_add_pd(acc, _mm256_cvtps_pd(vf));
        }
        {
            float tmp4[4];
            _mm_storeu_ps(tmp4, _mm256_cvtpd_ps(_mm256_mul_pd(acc, v_inv)));
            o0[0] = tmp4[0]; o1[0] = tmp4[1]; o2[0] = tmp4[2]; o3[0] = tmp4[3];
        }
        for (size_t x = 1u; x <= radius; ++x) {
            size_t ax = x + radius;
            size_t sx = idx_map[x - 1u];
            __m256d va = _mm256_cvtps_pd(_mm_set_ps(r3[ax], r2[ax], r1[ax], r0[ax]));
            __m256d vs = _mm256_cvtps_pd(_mm_set_ps(r3[sx], r2[sx], r1[sx], r0[sx]));
            acc = _mm256_add_pd(acc, _mm256_sub_pd(va, vs));
            float tmp4[4];
            _mm_storeu_ps(tmp4, _mm256_cvtpd_ps(_mm256_mul_pd(acc, v_inv)));
            o0[x] = tmp4[0]; o1[x] = tmp4[1]; o2[x] = tmp4[2]; o3[x] = tmp4[3];
        }
        size_t x = radius + 1u;
        for (; x + 4u <= mid_end; x += 4u) {
            size_t ax = x + radius;
            size_t sx = x - radius - 1u;
            __m128 a0 = _mm_loadu_ps(r0 + ax);
            __m128 a1 = _mm_loadu_ps(r1 + ax);
            __m128 a2 = _mm_loadu_ps(r2 + ax);
            __m128 a3 = _mm_loadu_ps(r3 + ax);
            _MM_TRANSPOSE4_PS(a0, a1, a2, a3);

            __m128 s0 = _mm_loadu_ps(r0 + sx);
            __m128 s1 = _mm_loadu_ps(r1 + sx);
            __m128 s2 = _mm_loadu_ps(r2 + sx);
            __m128 s3 = _mm_loadu_ps(r3 + sx);
            _MM_TRANSPOSE4_PS(s0, s1, s2, s3);

            acc = _mm256_add_pd(acc, _mm256_sub_pd(_mm256_cvtps_pd(a0), _mm256_cvtps_pd(s0)));
            __m128 res0 = _mm256_cvtpd_ps(_mm256_mul_pd(acc, v_inv));
            acc = _mm256_add_pd(acc, _mm256_sub_pd(_mm256_cvtps_pd(a1), _mm256_cvtps_pd(s1)));
            __m128 res1 = _mm256_cvtpd_ps(_mm256_mul_pd(acc, v_inv));
            acc = _mm256_add_pd(acc, _mm256_sub_pd(_mm256_cvtps_pd(a2), _mm256_cvtps_pd(s2)));
            __m128 res2 = _mm256_cvtpd_ps(_mm256_mul_pd(acc, v_inv));
            acc = _mm256_add_pd(acc, _mm256_sub_pd(_mm256_cvtps_pd(a3), _mm256_cvtps_pd(s3)));
            __m128 res3 = _mm256_cvtpd_ps(_mm256_mul_pd(acc, v_inv));

            _MM_TRANSPOSE4_PS(res0, res1, res2, res3);
            _mm_storeu_ps(o0 + x, res0);
            _mm_storeu_ps(o1 + x, res1);
            _mm_storeu_ps(o2 + x, res2);
            _mm_storeu_ps(o3 + x, res3);
        }
        for (; x < mid_end; ++x) {
            size_t ax = x + radius;
            size_t sx = x - radius - 1u;
            __m256d va = _mm256_cvtps_pd(_mm_set_ps(r3[ax], r2[ax], r1[ax], r0[ax]));
            __m256d vs = _mm256_cvtps_pd(_mm_set_ps(r3[sx], r2[sx], r1[sx], r0[sx]));
            acc = _mm256_add_pd(acc, _mm256_sub_pd(va, vs));
            float tmp4[4];
            _mm_storeu_ps(tmp4, _mm256_cvtpd_ps(_mm256_mul_pd(acc, v_inv)));
            o0[x] = tmp4[0]; o1[x] = tmp4[1]; o2[x] = tmp4[2]; o3[x] = tmp4[3];
        }
        for (size_t xr = mid_end; xr < w; ++xr) {
            size_t ax = idx_map[xr + 2u * radius];
            size_t sx = xr - radius - 1u;
            __m256d va = _mm256_cvtps_pd(_mm_set_ps(r3[ax], r2[ax], r1[ax], r0[ax]));
            __m256d vs = _mm256_cvtps_pd(_mm_set_ps(r3[sx], r2[sx], r1[sx], r0[sx]));
            acc = _mm256_add_pd(acc, _mm256_sub_pd(va, vs));
            float tmp4[4];
            _mm_storeu_ps(tmp4, _mm256_cvtpd_ps(_mm256_mul_pd(acc, v_inv)));
            o0[xr] = tmp4[0]; o1[xr] = tmp4[1]; o2[xr] = tmp4[2]; o3[xr] = tmp4[3];
        }
    }
    if (y < y_end) {
        cs_blur_h_band_scalar(src, dst, w, stride, y, y_end, radius, idx_map);
    }
}

static ORT_TARGET_AVX2 void cs_blur_v_band_avx2(
    const float *src,
    float *dst,
    size_t stride,
    size_t h,
    size_t x_start,
    size_t x_end,
    size_t radius,
    const size_t *y_map
) {
    const size_t win = 2u * radius + 1u;
    const double inv_window = 1.0 / (double)win;
    const __m256d v_inv = _mm256_set1_pd(inv_window);
    const int fast_interior = (h > win);
    const size_t y_mid_start = fast_interior ? (radius + 1u) : h;
    const size_t y_mid_end = fast_interior ? (h - radius) : h;
    size_t x0 = x_start;
    for (; x0 + 16u <= x_end; x0 += 16u) {
        __m256d a0 = _mm256_setzero_pd();
        __m256d a1 = _mm256_setzero_pd();
        __m256d a2 = _mm256_setzero_pd();
        __m256d a3 = _mm256_setzero_pd();
        for (size_t k = 0; k < win; ++k) {
            const float *r = src + y_map[k] * stride + x0;
            a0 = _mm256_add_pd(a0, _mm256_cvtps_pd(_mm_loadu_ps(r + 0)));
            a1 = _mm256_add_pd(a1, _mm256_cvtps_pd(_mm_loadu_ps(r + 4)));
            a2 = _mm256_add_pd(a2, _mm256_cvtps_pd(_mm_loadu_ps(r + 8)));
            a3 = _mm256_add_pd(a3, _mm256_cvtps_pd(_mm_loadu_ps(r + 12)));
        }
        float *out0 = dst + x0;
        _mm_storeu_ps(out0 + 0,  _mm256_cvtpd_ps(_mm256_mul_pd(a0, v_inv)));
        _mm_storeu_ps(out0 + 4,  _mm256_cvtpd_ps(_mm256_mul_pd(a1, v_inv)));
        _mm_storeu_ps(out0 + 8,  _mm256_cvtpd_ps(_mm256_mul_pd(a2, v_inv)));
        _mm_storeu_ps(out0 + 12, _mm256_cvtpd_ps(_mm256_mul_pd(a3, v_inv)));
        size_t y = 1u;
        for (; y < y_mid_start; ++y) {
            const float *add_r = src + y_map[y + 2u * radius] * stride + x0;
            const float *sub_r = src + y_map[y - 1u] * stride + x0;
            a0 = _mm256_add_pd(a0, _mm256_sub_pd(_mm256_cvtps_pd(_mm_loadu_ps(add_r + 0)),  _mm256_cvtps_pd(_mm_loadu_ps(sub_r + 0))));
            a1 = _mm256_add_pd(a1, _mm256_sub_pd(_mm256_cvtps_pd(_mm_loadu_ps(add_r + 4)),  _mm256_cvtps_pd(_mm_loadu_ps(sub_r + 4))));
            a2 = _mm256_add_pd(a2, _mm256_sub_pd(_mm256_cvtps_pd(_mm_loadu_ps(add_r + 8)),  _mm256_cvtps_pd(_mm_loadu_ps(sub_r + 8))));
            a3 = _mm256_add_pd(a3, _mm256_sub_pd(_mm256_cvtps_pd(_mm_loadu_ps(add_r + 12)), _mm256_cvtps_pd(_mm_loadu_ps(sub_r + 12))));
            float *out = dst + y * stride + x0;
            _mm_storeu_ps(out + 0,  _mm256_cvtpd_ps(_mm256_mul_pd(a0, v_inv)));
            _mm_storeu_ps(out + 4,  _mm256_cvtpd_ps(_mm256_mul_pd(a1, v_inv)));
            _mm_storeu_ps(out + 8,  _mm256_cvtpd_ps(_mm256_mul_pd(a2, v_inv)));
            _mm_storeu_ps(out + 12, _mm256_cvtpd_ps(_mm256_mul_pd(a3, v_inv)));
        }
        if (y < y_mid_end) {
            const float *add_r = src + (y + radius) * stride + x0;
            const float *sub_r = src + (y - radius - 1u) * stride + x0;
            float *out = dst + y * stride + x0;
            for (; y < y_mid_end; ++y) {
                a0 = _mm256_add_pd(a0, _mm256_sub_pd(_mm256_cvtps_pd(_mm_loadu_ps(add_r + 0)),  _mm256_cvtps_pd(_mm_loadu_ps(sub_r + 0))));
                a1 = _mm256_add_pd(a1, _mm256_sub_pd(_mm256_cvtps_pd(_mm_loadu_ps(add_r + 4)),  _mm256_cvtps_pd(_mm_loadu_ps(sub_r + 4))));
                a2 = _mm256_add_pd(a2, _mm256_sub_pd(_mm256_cvtps_pd(_mm_loadu_ps(add_r + 8)),  _mm256_cvtps_pd(_mm_loadu_ps(sub_r + 8))));
                a3 = _mm256_add_pd(a3, _mm256_sub_pd(_mm256_cvtps_pd(_mm_loadu_ps(add_r + 12)), _mm256_cvtps_pd(_mm_loadu_ps(sub_r + 12))));
                _mm_storeu_ps(out + 0,  _mm256_cvtpd_ps(_mm256_mul_pd(a0, v_inv)));
                _mm_storeu_ps(out + 4,  _mm256_cvtpd_ps(_mm256_mul_pd(a1, v_inv)));
                _mm_storeu_ps(out + 8,  _mm256_cvtpd_ps(_mm256_mul_pd(a2, v_inv)));
                _mm_storeu_ps(out + 12, _mm256_cvtpd_ps(_mm256_mul_pd(a3, v_inv)));
                add_r += stride;
                sub_r += stride;
                out += stride;
            }
        }
        for (; y < h; ++y) {
            const float *add_r = src + y_map[y + 2u * radius] * stride + x0;
            const float *sub_r = src + y_map[y - 1u] * stride + x0;
            a0 = _mm256_add_pd(a0, _mm256_sub_pd(_mm256_cvtps_pd(_mm_loadu_ps(add_r + 0)),  _mm256_cvtps_pd(_mm_loadu_ps(sub_r + 0))));
            a1 = _mm256_add_pd(a1, _mm256_sub_pd(_mm256_cvtps_pd(_mm_loadu_ps(add_r + 4)),  _mm256_cvtps_pd(_mm_loadu_ps(sub_r + 4))));
            a2 = _mm256_add_pd(a2, _mm256_sub_pd(_mm256_cvtps_pd(_mm_loadu_ps(add_r + 8)),  _mm256_cvtps_pd(_mm_loadu_ps(sub_r + 8))));
            a3 = _mm256_add_pd(a3, _mm256_sub_pd(_mm256_cvtps_pd(_mm_loadu_ps(add_r + 12)), _mm256_cvtps_pd(_mm_loadu_ps(sub_r + 12))));
            float *out = dst + y * stride + x0;
            _mm_storeu_ps(out + 0,  _mm256_cvtpd_ps(_mm256_mul_pd(a0, v_inv)));
            _mm_storeu_ps(out + 4,  _mm256_cvtpd_ps(_mm256_mul_pd(a1, v_inv)));
            _mm_storeu_ps(out + 8,  _mm256_cvtpd_ps(_mm256_mul_pd(a2, v_inv)));
            _mm_storeu_ps(out + 12, _mm256_cvtpd_ps(_mm256_mul_pd(a3, v_inv)));
        }
    }
    if (x0 < x_end) {
        size_t cols = x_end - x0;
        double acc[16];
        for (size_t c = 0; c < cols; ++c) acc[c] = 0.0;
        for (size_t k = 0; k < win; ++k) {
            const float *r = src + y_map[k] * stride + x0;
            for (size_t c = 0; c < cols; ++c) acc[c] += (double)r[c];
        }
        for (size_t c = 0; c < cols; ++c) dst[x0 + c] = (float)(acc[c] * inv_window);
        for (size_t y = 1; y < h; ++y) {
            const float *add_r = src + y_map[y + 2u * radius] * stride + x0;
            const float *sub_r = src + y_map[y - 1u] * stride + x0;
            float *out = dst + y * stride + x0;
            for (size_t c = 0; c < cols; ++c) {
                acc[c] += (double)add_r[c] - (double)sub_r[c];
                out[c] = (float)(acc[c] * inv_window);
            }
        }
    }
}

// Fused vertical blur pass + exact IEEE-754 lroundf(clamp(v, 0, 1) * 255.0f) -> uint8_t
#define ORT_CS_STORE16_U8(dst_p, a0_v, a1_v, a2_v, a3_v) do { \
    __m128 _f0 = _mm256_cvtpd_ps(_mm256_mul_pd((a0_v), v_inv)); \
    __m128 _f1 = _mm256_cvtpd_ps(_mm256_mul_pd((a1_v), v_inv)); \
    __m128 _f2 = _mm256_cvtpd_ps(_mm256_mul_pd((a2_v), v_inv)); \
    __m128 _f3 = _mm256_cvtpd_ps(_mm256_mul_pd((a3_v), v_inv)); \
    __m256 _v01 = _mm256_mul_ps(_mm256_min_ps(_mm256_max_ps(_mm256_insertf128_ps(_mm256_castps128_ps256(_f0), _f1, 1), v_zero), v_one), v_255); \
    __m256 _v23 = _mm256_mul_ps(_mm256_min_ps(_mm256_max_ps(_mm256_insertf128_ps(_mm256_castps128_ps256(_f2), _f3, 1), v_zero), v_one), v_255); \
    __m256 _fl01 = _mm256_floor_ps(_v01); \
    __m256 _fl23 = _mm256_floor_ps(_v23); \
    __m256i _i01 = _mm256_cvttps_epi32(_mm256_add_ps(_fl01, _mm256_and_ps(_mm256_cmp_ps(_mm256_sub_ps(_v01, _fl01), v_half, _CMP_GE_OQ), v_one))); \
    __m256i _i23 = _mm256_cvttps_epi32(_mm256_add_ps(_fl23, _mm256_and_ps(_mm256_cmp_ps(_mm256_sub_ps(_v23, _fl23), v_half, _CMP_GE_OQ), v_one))); \
    __m256i _p16 = _mm256_packs_epi32(_i01, _i23); \
    __m128i _plo = _mm256_castsi256_si128(_p16); \
    __m128i _phi = _mm256_extracti128_si256(_p16, 1); \
    __m128i _u8 = _mm_packus_epi16(_mm_unpacklo_epi64(_plo, _phi), _mm_unpackhi_epi64(_plo, _phi)); \
    _mm_storeu_si128((__m128i *)(dst_p), _u8); \
    any_v = _mm_or_si128(any_v, _u8); \
} while (0)

static ORT_TARGET_AVX2 int cs_blur_v_band_to_u8_avx2(
    const float *src,
    uint8_t *dst_u8,
    size_t w,
    size_t stride,
    size_t h,
    size_t x_start,
    size_t x_end,
    size_t radius,
    const size_t *y_map
) {
    const size_t win = 2u * radius + 1u;
    const double inv_window = 1.0 / (double)win;
    const __m256d v_inv = _mm256_set1_pd(inv_window);
    const __m256 v_zero = _mm256_setzero_ps();
    const __m256 v_one = _mm256_set1_ps(1.0f);
    const __m256 v_half = _mm256_set1_ps(0.5f);
    const __m256 v_255 = _mm256_set1_ps(255.0f);
    const int fast_interior = (h > win);
    const size_t y_mid_start = fast_interior ? (radius + 1u) : h;
    const size_t y_mid_end = fast_interior ? (h - radius) : h;
    __m128i any_v = _mm_setzero_si128();
    int any_scalar = 0;

    size_t x0 = x_start;
    for (; x0 + 16u <= x_end; x0 += 16u) {
        __m256d a0 = _mm256_setzero_pd();
        __m256d a1 = _mm256_setzero_pd();
        __m256d a2 = _mm256_setzero_pd();
        __m256d a3 = _mm256_setzero_pd();
        for (size_t k = 0; k < win; ++k) {
            const float *r = src + y_map[k] * stride + x0;
            a0 = _mm256_add_pd(a0, _mm256_cvtps_pd(_mm_loadu_ps(r + 0)));
            a1 = _mm256_add_pd(a1, _mm256_cvtps_pd(_mm_loadu_ps(r + 4)));
            a2 = _mm256_add_pd(a2, _mm256_cvtps_pd(_mm_loadu_ps(r + 8)));
            a3 = _mm256_add_pd(a3, _mm256_cvtps_pd(_mm_loadu_ps(r + 12)));
        }
        ORT_CS_STORE16_U8(dst_u8 + x0, a0, a1, a2, a3);
        size_t y = 1u;
        for (; y < y_mid_start; ++y) {
            const float *add_r = src + y_map[y + 2u * radius] * stride + x0;
            const float *sub_r = src + y_map[y - 1u] * stride + x0;
            a0 = _mm256_add_pd(a0, _mm256_sub_pd(_mm256_cvtps_pd(_mm_loadu_ps(add_r + 0)),  _mm256_cvtps_pd(_mm_loadu_ps(sub_r + 0))));
            a1 = _mm256_add_pd(a1, _mm256_sub_pd(_mm256_cvtps_pd(_mm_loadu_ps(add_r + 4)),  _mm256_cvtps_pd(_mm_loadu_ps(sub_r + 4))));
            a2 = _mm256_add_pd(a2, _mm256_sub_pd(_mm256_cvtps_pd(_mm_loadu_ps(add_r + 8)),  _mm256_cvtps_pd(_mm_loadu_ps(sub_r + 8))));
            a3 = _mm256_add_pd(a3, _mm256_sub_pd(_mm256_cvtps_pd(_mm_loadu_ps(add_r + 12)), _mm256_cvtps_pd(_mm_loadu_ps(sub_r + 12))));
            ORT_CS_STORE16_U8(dst_u8 + y * w + x0, a0, a1, a2, a3);
        }
        if (y < y_mid_end) {
            const float *add_r = src + (y + radius) * stride + x0;
            const float *sub_r = src + (y - radius - 1u) * stride + x0;
            uint8_t *out = dst_u8 + y * w + x0;
            for (; y < y_mid_end; ++y) {
                a0 = _mm256_add_pd(a0, _mm256_sub_pd(_mm256_cvtps_pd(_mm_loadu_ps(add_r + 0)),  _mm256_cvtps_pd(_mm_loadu_ps(sub_r + 0))));
                a1 = _mm256_add_pd(a1, _mm256_sub_pd(_mm256_cvtps_pd(_mm_loadu_ps(add_r + 4)),  _mm256_cvtps_pd(_mm_loadu_ps(sub_r + 4))));
                a2 = _mm256_add_pd(a2, _mm256_sub_pd(_mm256_cvtps_pd(_mm_loadu_ps(add_r + 8)),  _mm256_cvtps_pd(_mm_loadu_ps(sub_r + 8))));
                a3 = _mm256_add_pd(a3, _mm256_sub_pd(_mm256_cvtps_pd(_mm_loadu_ps(add_r + 12)), _mm256_cvtps_pd(_mm_loadu_ps(sub_r + 12))));
                ORT_CS_STORE16_U8(out, a0, a1, a2, a3);
                add_r += stride;
                sub_r += stride;
                out += w;
            }
        }
        for (; y < h; ++y) {
            const float *add_r = src + y_map[y + 2u * radius] * stride + x0;
            const float *sub_r = src + y_map[y - 1u] * stride + x0;
            a0 = _mm256_add_pd(a0, _mm256_sub_pd(_mm256_cvtps_pd(_mm_loadu_ps(add_r + 0)),  _mm256_cvtps_pd(_mm_loadu_ps(sub_r + 0))));
            a1 = _mm256_add_pd(a1, _mm256_sub_pd(_mm256_cvtps_pd(_mm_loadu_ps(add_r + 4)),  _mm256_cvtps_pd(_mm_loadu_ps(sub_r + 4))));
            a2 = _mm256_add_pd(a2, _mm256_sub_pd(_mm256_cvtps_pd(_mm_loadu_ps(add_r + 8)),  _mm256_cvtps_pd(_mm_loadu_ps(sub_r + 8))));
            a3 = _mm256_add_pd(a3, _mm256_sub_pd(_mm256_cvtps_pd(_mm_loadu_ps(add_r + 12)), _mm256_cvtps_pd(_mm_loadu_ps(sub_r + 12))));
            ORT_CS_STORE16_U8(dst_u8 + y * w + x0, a0, a1, a2, a3);
        }
    }
    if (x0 < x_end) {
        size_t cols = x_end - x0;
        double acc[16];
        for (size_t c = 0; c < cols; ++c) acc[c] = 0.0;
        for (size_t k = 0; k < win; ++k) {
            const float *r = src + y_map[k] * stride + x0;
            for (size_t c = 0; c < cols; ++c) acc[c] += (double)r[c];
        }
        for (size_t c = 0; c < cols; ++c) {
            float v = (float)(acc[c] * inv_window);
            if (v < 0.0f) v = 0.0f;
            if (v > 1.0f) v = 1.0f;
            uint8_t bv = (uint8_t)lroundf(v * 255.0f);
            dst_u8[x0 + c] = bv;
            if (bv != 0u) any_scalar = 1;
        }
        for (size_t y = 1; y < h; ++y) {
            const float *add_r = src + y_map[y + 2u * radius] * stride + x0;
            const float *sub_r = src + y_map[y - 1u] * stride + x0;
            uint8_t *out = dst_u8 + y * w + x0;
            for (size_t c = 0; c < cols; ++c) {
                acc[c] += (double)add_r[c] - (double)sub_r[c];
                float v = (float)(acc[c] * inv_window);
                if (v < 0.0f) v = 0.0f;
                if (v > 1.0f) v = 1.0f;
                uint8_t bv = (uint8_t)lroundf(v * 255.0f);
                out[c] = bv;
                if (bv != 0u) any_scalar = 1;
            }
        }
    }
    return any_scalar || (_mm_movemask_epi8(_mm_cmpeq_epi8(any_v, _mm_setzero_si128())) != 0xFFFF);
}
#undef ORT_CS_STORE16_U8
#endif

static void cs_blur_v_band_scalar(
    const float *src,
    float *dst,
    size_t stride,
    size_t h,
    size_t x_start,
    size_t x_end,
    size_t radius,
    const size_t *y_map
) {
    const size_t STRIP = 32u;
    const size_t win = 2u * radius + 1u;
    const double inv_window = 1.0 / (double)win;
    double acc[32];
    for (size_t x0 = x_start; x0 < x_end; x0 += STRIP) {
        size_t cols = (x_end - x0 < STRIP) ? (x_end - x0) : STRIP;
        for (size_t c = 0; c < cols; ++c) acc[c] = 0.0;
        for (size_t k = 0; k < win; ++k) {
            const float *r = src + y_map[k] * stride + x0;
            for (size_t c = 0; c < cols; ++c) acc[c] += (double)r[c];
        }
        for (size_t c = 0; c < cols; ++c) dst[x0 + c] = (float)(acc[c] * inv_window);
        for (size_t y = 1; y < h; ++y) {
            const float *add_r = src + y_map[y + 2u * radius] * stride + x0;
            const float *sub_r = src + y_map[y - 1u] * stride + x0;
            float *out = dst + y * stride + x0;
            for (size_t c = 0; c < cols; ++c) {
                acc[c] += (double)add_r[c] - (double)sub_r[c];
                out[c] = (float)(acc[c] * inv_window);
            }
        }
    }
}

static int cs_blur_v_band_to_u8_scalar(
    const float *src,
    uint8_t *dst_u8,
    size_t w,
    size_t stride,
    size_t h,
    size_t x_start,
    size_t x_end,
    size_t radius,
    const size_t *y_map
) {
    const size_t STRIP = 32u;
    const size_t win = 2u * radius + 1u;
    const double inv_window = 1.0 / (double)win;
    double acc[32];
    int any_byte = 0;
    for (size_t x0 = x_start; x0 < x_end; x0 += STRIP) {
        size_t cols = (x_end - x0 < STRIP) ? (x_end - x0) : STRIP;
        for (size_t c = 0; c < cols; ++c) acc[c] = 0.0;
        for (size_t k = 0; k < win; ++k) {
            const float *r = src + y_map[k] * stride + x0;
            for (size_t c = 0; c < cols; ++c) acc[c] += (double)r[c];
        }
        for (size_t c = 0; c < cols; ++c) {
            float v = (float)(acc[c] * inv_window);
            if (v < 0.0f) v = 0.0f;
            if (v > 1.0f) v = 1.0f;
            uint8_t bv = (uint8_t)lroundf(v * 255.0f);
            dst_u8[x0 + c] = bv;
            if (bv != 0u) any_byte = 1;
        }
        for (size_t y = 1; y < h; ++y) {
            const float *add_r = src + y_map[y + 2u * radius] * stride + x0;
            const float *sub_r = src + y_map[y - 1u] * stride + x0;
            uint8_t *out = dst_u8 + y * w + x0;
            for (size_t c = 0; c < cols; ++c) {
                acc[c] += (double)add_r[c] - (double)sub_r[c];
                float v = (float)(acc[c] * inv_window);
                if (v < 0.0f) v = 0.0f;
                if (v > 1.0f) v = 1.0f;
                uint8_t bv = (uint8_t)lroundf(v * 255.0f);
                out[c] = bv;
                if (bv != 0u) any_byte = 1;
            }
        }
    }
    return any_byte;
}

typedef struct {
    const float *src;
    float *dst;
    uint8_t *dst_u8;
    size_t w, stride, h, start, end, radius;
    const size_t *map;
    int use_avx2;
    int any_byte;
} CsBlurBandJob;

static void cs_blur_h_pool_task(uint32_t worker_idx, void *ctx) {
    CsBlurBandJob *j = &((CsBlurBandJob *)ctx)[worker_idx];
#if defined(_M_X64) || defined(__x86_64__)
    if (j->use_avx2) {
        cs_blur_h_band_avx2(j->src, j->dst, j->w, j->stride, j->start, j->end, j->radius, j->map);
        return;
    }
#endif
    cs_blur_h_band_scalar(j->src, j->dst, j->w, j->stride, j->start, j->end, j->radius, j->map);
}

static void cs_blur_v_pool_task(uint32_t worker_idx, void *ctx) {
    CsBlurBandJob *j = &((CsBlurBandJob *)ctx)[worker_idx];
#if defined(_M_X64) || defined(__x86_64__)
    if (j->use_avx2) {
        cs_blur_v_band_avx2(j->src, j->dst, j->stride, j->h, j->start, j->end, j->radius, j->map);
        return;
    }
#endif
    cs_blur_v_band_scalar(j->src, j->dst, j->stride, j->h, j->start, j->end, j->radius, j->map);
}

static void cs_blur_v_to_u8_pool_task(uint32_t worker_idx, void *ctx) {
    CsBlurBandJob *j = &((CsBlurBandJob *)ctx)[worker_idx];
#if defined(_M_X64) || defined(__x86_64__)
    if (j->use_avx2) {
        j->any_byte = cs_blur_v_band_to_u8_avx2(j->src, j->dst_u8, j->w, j->stride, j->h, j->start, j->end, j->radius, j->map);
        return;
    }
#endif
    j->any_byte = cs_blur_v_band_to_u8_scalar(j->src, j->dst_u8, j->w, j->stride, j->h, j->start, j->end, j->radius, j->map);
}

static int cs_blur_3pass_impl(float *mask, float *tmp, uint8_t *final_u8, int *out_any_byte, size_t w, size_t stride, size_t h, size_t radius) {
    if (w == 0 || h == 0 || radius == 0) return 0;
    size_t total_x = w + 2u * radius;
    size_t total_y = h + 2u * radius;
    size_t *idx_map = (size_t *)malloc(total_x * sizeof(size_t));
    size_t *y_map = (size_t *)malloc(total_y * sizeof(size_t));
    if (!idx_map || !y_map) {
        free(idx_map);
        free(y_map);
        return -1;
    }
    for (size_t i = 0; i < total_x; ++i) {
        idx_map[i] = cs_reflect_index((ptrdiff_t)i - (ptrdiff_t)radius, w);
    }
    for (size_t i = 0; i < total_y; ++i) {
        y_map[i] = cs_reflect_index((ptrdiff_t)i - (ptrdiff_t)radius, h);
    }
    int use_avx2 = ort_cpu_has_avx2();
    uint32_t workers = ort_cpu_pool_max_parallelism();
    if (workers > 16u) workers = 16u;
    if (w * h < 131072u || h < 32u || w < 64u) workers = 1u;

    int any_byte = 0;
    if (workers <= 1u) {
        CsBlurBandJob hj = { mask, tmp, NULL, w, stride, h, 0u, h, radius, idx_map, use_avx2, 0 };
        CsBlurBandJob vj = { tmp, mask, final_u8, w, stride, h, 0u, w, radius, y_map, use_avx2, 0 };
        for (int p = 0; p < 3; ++p) {
            cs_blur_h_pool_task(0u, &hj);
            if (p == 2 && final_u8 != NULL) {
                cs_blur_v_to_u8_pool_task(0u, &vj);
                any_byte = vj.any_byte;
            } else {
                cs_blur_v_pool_task(0u, &vj);
            }
        }
    } else {
        CsBlurBandJob hjobs[16], vjobs[16];
        size_t col_blocks = (w + 15u) / 16u;
        for (uint32_t t = 0u; t < workers; ++t) {
            size_t y0 = ((h * (size_t)t) / (size_t)workers) & ~(size_t)3u;
            size_t y1 = (t + 1u == workers) ? h : (((h * (size_t)(t + 1u)) / (size_t)workers) & ~(size_t)3u);
            hjobs[t].src = mask; hjobs[t].dst = tmp; hjobs[t].dst_u8 = NULL;
            hjobs[t].w = w; hjobs[t].stride = stride; hjobs[t].h = h;
            hjobs[t].start = y0; hjobs[t].end = y1;
            hjobs[t].radius = radius; hjobs[t].map = idx_map;
            hjobs[t].use_avx2 = use_avx2; hjobs[t].any_byte = 0;

            size_t cb0 = (col_blocks * (size_t)t) / (size_t)workers;
            size_t cb1 = (col_blocks * (size_t)(t + 1u)) / (size_t)workers;
            size_t x0 = cb0 * 16u;
            size_t x1 = cb1 * 16u;
            if (x0 > w) x0 = w;
            if (x1 > w || t + 1u == workers) x1 = w;
            vjobs[t].src = tmp; vjobs[t].dst = mask; vjobs[t].dst_u8 = final_u8;
            vjobs[t].w = w; vjobs[t].stride = stride; vjobs[t].h = h;
            vjobs[t].start = x0; vjobs[t].end = x1;
            vjobs[t].radius = radius; vjobs[t].map = y_map;
            vjobs[t].use_avx2 = use_avx2; vjobs[t].any_byte = 0;
        }
        for (int p = 0; p < 3; ++p) {
            ort_cpu_pool_run(cs_blur_h_pool_task, hjobs, workers);
            if (p == 2 && final_u8 != NULL) {
                ort_cpu_pool_run(cs_blur_v_to_u8_pool_task, vjobs, workers);
                for (uint32_t t = 0u; t < workers; ++t) any_byte |= vjobs[t].any_byte;
            } else {
                ort_cpu_pool_run(cs_blur_v_pool_task, vjobs, workers);
            }
        }
    }
    if (out_any_byte) *out_any_byte = any_byte;
    free(idx_map);
    free(y_map);
    return 0;
}

// Parallel row-cached bilinear upsample (352x352 -> WxH), 100% IEEE-754 bit-exact with scalar
typedef struct {
    const float *logits_352;
    float *mask;
    const uint32_t *x_lo;
    const uint32_t *x_hi;
    const float *x_fr;
    size_t w, stride, h, y0, y1;
    int use_avx2;
    int failed;
} CsUpsampleJob;

#if defined(_M_X64) || defined(__x86_64__)
static ORT_TARGET_AVX2 void cs_lerp_row_avx2(const float *top, const float *bot, float *dst, size_t w, float omf, float fy) {
    const __m256 v_omf = _mm256_set1_ps(omf);
    const __m256 v_fy = _mm256_set1_ps(fy);
    size_t x = 0u;
    for (; x + 8u <= w; x += 8u) {
        __m256 vt = _mm256_loadu_ps(top + x);
        __m256 vb = _mm256_loadu_ps(bot + x);
        _mm256_storeu_ps(dst + x, _mm256_add_ps(_mm256_mul_ps(vt, v_omf), _mm256_mul_ps(vb, v_fy)));
    }
    for (; x < w; ++x) {
        dst[x] = top[x] * omf + bot[x] * fy;
    }
}
#endif

static void cs_upsample_h_row(const float *src_row, float *dst_row, size_t w, const uint32_t *x_lo, const uint32_t *x_hi, const float *x_fr) {
    for (size_t x = 0u; x < w; ++x) {
        float b = x_fr[x];
        float omb = 1.0f - b;
        dst_row[x] = src_row[x_lo[x]] * omb + src_row[x_hi[x]] * b;
    }
}

static void cs_upsample_pool_task(uint32_t worker_idx, void *ctx) {
    CsUpsampleJob *j = &((CsUpsampleJob *)ctx)[worker_idx];
    const size_t SIDE = 352u;
    size_t w = j->w, stride = j->stride, h = j->h;
    float *buf_a = (float *)malloc(w * sizeof(float));
    float *buf_b = (float *)malloc(w * sizeof(float));
    if (!buf_a || !buf_b) {
        free(buf_a); free(buf_b);
        j->failed = 1;
        return;
    }
    size_t cached_a = (size_t)-1;
    size_t cached_b = (size_t)-1;
    for (size_t y = j->y0; y < j->y1; ++y) {
        float py = ((float)y + 0.5f) * (float)SIDE / (float)h - 0.5f;
        if (py < 0.0f) py = 0.0f;
        if (py > (float)(SIDE - 1u)) py = (float)(SIDE - 1u);
        size_t ylo = (size_t)floorf(py);
        size_t yhi = (ylo + 1u < SIDE) ? (ylo + 1u) : (SIDE - 1u);
        float fy = py - (float)ylo;
        float omf = 1.0f - fy;

        if (ylo != cached_a) {
            if (ylo == cached_b) {
                float *sw = buf_a; buf_a = buf_b; buf_b = sw;
                cached_a = cached_b;
                cached_b = (size_t)-1;
            } else {
                cs_upsample_h_row(j->logits_352 + ylo * SIDE, buf_a, w, j->x_lo, j->x_hi, j->x_fr);
                cached_a = ylo;
            }
        }
        const float *bot_ptr = buf_b;
        if (yhi == cached_a) {
            bot_ptr = buf_a;
        } else if (yhi != cached_b) {
            cs_upsample_h_row(j->logits_352 + yhi * SIDE, buf_b, w, j->x_lo, j->x_hi, j->x_fr);
            cached_b = yhi;
            bot_ptr = buf_b;
        }

        float *dst = j->mask + y * stride;
#if defined(_M_X64) || defined(__x86_64__)
        if (j->use_avx2) {
            cs_lerp_row_avx2(buf_a, bot_ptr, dst, w, omf, fy);
        } else
#endif
        {
            for (size_t x = 0u; x < w; ++x) dst[x] = buf_a[x] * omf + bot_ptr[x] * fy;
        }
    }
    free(buf_a);
    free(buf_b);
}

// Parallel fused threshold + horizontal grow (writes compact 1-byte u8 mask)
typedef struct {
    float *mask;
    uint8_t *bin_h;
    size_t w, stride, bin_stride, h, y0, y1, radius;
    float cutoff;
    int use_avx2;
    int any_active;
    int failed;
} CsThreshGrowHJob;

#if defined(_M_X64) || defined(__x86_64__)
static ORT_TARGET_AVX2 int cs_thresh_row_to_u8_avx2(const float *row, uint8_t *bin, size_t w, float cutoff) {
    const __m256 v_cut = _mm256_set1_ps(cutoff);
    const __m128i v_one8 = _mm_set1_epi8(1);
    __m128i any_v = _mm_setzero_si128();
    size_t x = 0u;
    for (; x + 16u <= w; x += 16u) {
        __m256i m0 = _mm256_castps_si256(_mm256_cmp_ps(_mm256_loadu_ps(row + x), v_cut, _CMP_GE_OQ));
        __m256i m1 = _mm256_castps_si256(_mm256_cmp_ps(_mm256_loadu_ps(row + x + 8u), v_cut, _CMP_GE_OQ));
        __m256i p16 = _mm256_packs_epi32(m0, m1);
        __m128i plo = _mm256_castsi256_si128(p16);
        __m128i phi = _mm256_extracti128_si256(p16, 1);
        __m128i p8 = _mm_packs_epi16(_mm_unpacklo_epi64(plo, phi), _mm_unpackhi_epi64(plo, phi));
        __m128i b16 = _mm_and_si128(p8, v_one8);
        _mm_storeu_si128((__m128i *)(bin + x), b16);
        any_v = _mm_or_si128(any_v, b16);
    }
    int any = (_mm_movemask_epi8(_mm_cmpeq_epi8(any_v, _mm_setzero_si128())) != 0xFFFF);
    for (; x < w; ++x) {
        uint8_t v = (row[x] >= cutoff) ? 1u : 0u;
        bin[x] = v;
        any |= (int)v;
    }
    return any;
}

static ORT_TARGET_AVX2 int cs_thresh_inplace_avx2(float *row, size_t n, float cutoff) {
    const __m256 v_cut = _mm256_set1_ps(cutoff);
    const __m256 v_one = _mm256_set1_ps(1.0f);
    __m256 any_v = _mm256_setzero_ps();
    size_t i = 0u;
    for (; i + 8u <= n; i += 8u) {
        __m256 m = _mm256_cmp_ps(_mm256_loadu_ps(row + i), v_cut, _CMP_GE_OQ);
        __m256 out = _mm256_and_ps(m, v_one);
        _mm256_storeu_ps(row + i, out);
        any_v = _mm256_or_ps(any_v, m);
    }
    int any = (_mm256_movemask_ps(any_v) != 0);
    for (; i < n; ++i) {
        if (row[i] >= cutoff) {
            row[i] = 1.0f;
            any = 1;
        } else {
            row[i] = 0.0f;
        }
    }
    return any;
}
#endif

static void cs_thresh_only_pool_task(uint32_t worker_idx, void *ctx) {
    CsThreshGrowHJob *j = &((CsThreshGrowHJob *)ctx)[worker_idx];
    int any = 0;
    float cut = j->cutoff;
    for (size_t y = j->y0; y < j->y1; ++y) {
        float *p = j->mask + y * j->stride;
#if defined(_M_X64) || defined(__x86_64__)
        if (j->use_avx2) {
            any |= cs_thresh_inplace_avx2(p, j->w, cut);
            continue;
        }
#endif
        for (size_t x = 0u; x < j->w; ++x) {
            if (p[x] >= cut) { p[x] = 1.0f; any = 1; }
            else { p[x] = 0.0f; }
        }
    }
    j->any_active = any;
}

static void cs_thresh_grow_h_pool_task(uint32_t worker_idx, void *ctx) {
    CsThreshGrowHJob *j = &((CsThreshGrowHJob *)ctx)[worker_idx];
    size_t w = j->w;
    size_t stride = j->stride;
    size_t bin_stride = j->bin_stride;
    size_t radius = j->radius;
    uint8_t *row_bin = (uint8_t *)malloc(w);
    if (!row_bin) {
        j->failed = 1;
        return;
    }
    int any = 0;
    float cut = j->cutoff;
    size_t init_end = (radius + 1u < w) ? (radius + 1u) : w;
    for (size_t y = j->y0; y < j->y1; ++y) {
        const float *row = j->mask + y * stride;
        uint8_t *out = j->bin_h + y * bin_stride;
        int row_any = 0;
#if defined(_M_X64) || defined(__x86_64__)
        if (j->use_avx2) {
            row_any = cs_thresh_row_to_u8_avx2(row, row_bin, w, cut);
        } else
#endif
        {
            for (size_t x = 0u; x < w; ++x) {
                uint8_t v = (row[x] >= cut) ? 1u : 0u;
                row_bin[x] = v;
                row_any |= (int)v;
            }
        }
        if (!row_any) {
            memset(out, 0, w);
            continue;
        }
        any = 1;
        uint32_t cnt = 0u;
        for (size_t k = 0u; k < init_end; ++k) cnt += row_bin[k];
        out[0] = (uint8_t)(cnt != 0u);
        size_t x = 1u;
        size_t mid_lo = (radius + 1u < w) ? (radius + 1u) : w;
        size_t mid_hi = (w > radius) ? (w - radius) : 0u;
        if (mid_lo < mid_hi) {
            for (; x < mid_lo; ++x) {
                cnt += row_bin[x + radius];
                out[x] = (uint8_t)(cnt != 0u);
            }
            for (; x < mid_hi; ++x) {
                cnt += (uint32_t)row_bin[x + radius] - (uint32_t)row_bin[x - radius - 1u];
                out[x] = (uint8_t)(cnt != 0u);
            }
        }
        for (; x < w; ++x) {
            if (x + radius < w) cnt += row_bin[x + radius];
            if (x > radius) cnt -= row_bin[x - radius - 1u];
            out[x] = (uint8_t)(cnt != 0u);
        }
    }
    free(row_bin);
    j->any_active = any;
}

// Parallel AVX2 vertical grow reading compact u8 bin_h -> writing float mask (radius <= 64 -> 2*r+1 <= 129 fits in uint8_t!)
typedef struct {
    const uint8_t *bin_h;
    float *dst;
    size_t bin_stride, stride, h, x0, x1, radius;
    int use_avx2;
} CsGrowVJob;

#if defined(_M_X64) || defined(__x86_64__)
#define ORT_CS_GROW_STORE32_F32(out_p, cnt_v) do { \
    __m256i _iz = _mm256_cmpeq_epi8((cnt_v), v_z8); \
    __m128i _lo = _mm256_castsi256_si128(_iz); \
    __m128i _hi = _mm256_extracti128_si256(_iz, 1); \
    _mm256_storeu_ps((out_p) + 0u,  _mm256_andnot_ps(_mm256_castsi256_ps(_mm256_cvtepi8_epi32(_lo)), v_one)); \
    _mm256_storeu_ps((out_p) + 8u,  _mm256_andnot_ps(_mm256_castsi256_ps(_mm256_cvtepi8_epi32(_mm_srli_si128(_lo, 8))), v_one)); \
    _mm256_storeu_ps((out_p) + 16u, _mm256_andnot_ps(_mm256_castsi256_ps(_mm256_cvtepi8_epi32(_hi)), v_one)); \
    _mm256_storeu_ps((out_p) + 24u, _mm256_andnot_ps(_mm256_castsi256_ps(_mm256_cvtepi8_epi32(_mm_srli_si128(_hi, 8))), v_one)); \
} while (0)

static ORT_TARGET_AVX2 void cs_grow_v_u8_to_f32_avx2(
    const uint8_t *src,
    float *dst,
    size_t bin_stride,
    size_t stride,
    size_t h,
    size_t x_start,
    size_t x_end,
    size_t radius
) {
    const __m256i v_z8 = _mm256_setzero_si256();
    const __m256 v_one = _mm256_set1_ps(1.0f);
    size_t init_end = (radius + 1u < h) ? (radius + 1u) : h;
    size_t mid_lo = (radius + 1u < h) ? (radius + 1u) : h;
    size_t mid_hi = (h > radius) ? (h - radius) : 0u;
    size_t x0 = x_start;
    for (; x0 + 32u <= x_end; x0 += 32u) {
        __m256i cnt = _mm256_setzero_si256();
        for (size_t sy = 0u; sy < init_end; ++sy) {
            cnt = _mm256_add_epi8(cnt, _mm256_loadu_si256((const __m256i *)(src + sy * bin_stride + x0)));
        }
        ORT_CS_GROW_STORE32_F32(dst + x0, cnt);
        size_t y = 1u;
        if (mid_lo < mid_hi) {
            for (; y < mid_lo; ++y) {
                cnt = _mm256_add_epi8(cnt, _mm256_loadu_si256((const __m256i *)(src + (y + radius) * bin_stride + x0)));
                ORT_CS_GROW_STORE32_F32(dst + y * stride + x0, cnt);
            }
            const uint8_t *add_p = src + (y + radius) * bin_stride + x0;
            const uint8_t *sub_p = src + (y - radius - 1u) * bin_stride + x0;
            float *out_p = dst + y * stride + x0;
            for (; y < mid_hi; ++y) {
                cnt = _mm256_add_epi8(cnt, _mm256_loadu_si256((const __m256i *)add_p));
                cnt = _mm256_sub_epi8(cnt, _mm256_loadu_si256((const __m256i *)sub_p));
                ORT_CS_GROW_STORE32_F32(out_p, cnt);
                add_p += bin_stride;
                sub_p += bin_stride;
                out_p += stride;
            }
        }
        for (; y < h; ++y) {
            if (y + radius < h) {
                cnt = _mm256_add_epi8(cnt, _mm256_loadu_si256((const __m256i *)(src + (y + radius) * bin_stride + x0)));
            }
            if (y > radius) {
                cnt = _mm256_sub_epi8(cnt, _mm256_loadu_si256((const __m256i *)(src + (y - radius - 1u) * bin_stride + x0)));
            }
            ORT_CS_GROW_STORE32_F32(dst + y * stride + x0, cnt);
        }
    }
    if (x0 < x_end) {
        size_t cols = x_end - x0;
        uint32_t counts[32];
        memset(counts, 0, sizeof(counts));
        for (size_t sy = 0u; sy < init_end; ++sy) {
            const uint8_t *srow = src + sy * bin_stride + x0;
            for (size_t c = 0u; c < cols; ++c) counts[c] += srow[c];
        }
        for (size_t c = 0u; c < cols; ++c) dst[x0 + c] = (counts[c] > 0u) ? 1.0f : 0.0f;
        for (size_t y = 1u; y < h; ++y) {
            if (y + radius < h) {
                const uint8_t *srow = src + (y + radius) * bin_stride + x0;
                for (size_t c = 0u; c < cols; ++c) counts[c] += srow[c];
            }
            if (y > radius) {
                const uint8_t *srow = src + (y - radius - 1u) * bin_stride + x0;
                for (size_t c = 0u; c < cols; ++c) counts[c] -= srow[c];
            }
            float *out = dst + y * stride + x0;
            for (size_t c = 0u; c < cols; ++c) out[c] = (counts[c] > 0u) ? 1.0f : 0.0f;
        }
    }
}
#undef ORT_CS_GROW_STORE32_F32
#endif

static void cs_grow_v_u8_to_f32_scalar(
    const uint8_t *src,
    float *dst,
    size_t bin_stride,
    size_t stride,
    size_t h,
    size_t x_start,
    size_t x_end,
    size_t radius
) {
    const size_t STRIP = 64u;
    size_t init_end = (radius + 1u < h) ? (radius + 1u) : h;
    for (size_t x0 = x_start; x0 < x_end; x0 += STRIP) {
        size_t cols = (x_end - x0 < STRIP) ? (x_end - x0) : STRIP;
        uint32_t counts[64];
        memset(counts, 0, sizeof(counts));
        for (size_t sy = 0u; sy < init_end; ++sy) {
            const uint8_t *srow = src + sy * bin_stride + x0;
            for (size_t c = 0u; c < cols; ++c) counts[c] += srow[c];
        }
        for (size_t c = 0u; c < cols; ++c) dst[x0 + c] = (counts[c] > 0u) ? 1.0f : 0.0f;
        for (size_t y = 1u; y < h; ++y) {
            if (y + radius < h) {
                const uint8_t *srow = src + (y + radius) * bin_stride + x0;
                for (size_t c = 0u; c < cols; ++c) counts[c] += srow[c];
            }
            if (y > radius) {
                const uint8_t *srow = src + (y - radius - 1u) * bin_stride + x0;
                for (size_t c = 0u; c < cols; ++c) counts[c] -= srow[c];
            }
            float *out = dst + y * stride + x0;
            for (size_t c = 0u; c < cols; ++c) out[c] = (counts[c] > 0u) ? 1.0f : 0.0f;
        }
    }
}

static void cs_grow_v_pool_task(uint32_t worker_idx, void *ctx) {
    CsGrowVJob *j = &((CsGrowVJob *)ctx)[worker_idx];
#if defined(_M_X64) || defined(__x86_64__)
    if (j->use_avx2) {
        cs_grow_v_u8_to_f32_avx2(j->bin_h, j->dst, j->bin_stride, j->stride, j->h, j->x0, j->x1, j->radius);
        return;
    }
#endif
    cs_grow_v_u8_to_f32_scalar(j->bin_h, j->dst, j->bin_stride, j->stride, j->h, j->x0, j->x1, j->radius);
}

static uint32_t cs_f32_to_ord(float f) {
    uint32_t b;
    memcpy(&b, &f, sizeof(b));
    return (b & 0x80000000u) ? ~b : (b ^ 0x80000000u);
}

static float cs_ord_to_f32(uint32_t o) {
    uint32_t b = (o & 0x80000000u) ? (o ^ 0x80000000u) : ~o;
    float f;
    memcpy(&f, &b, sizeof(f));
    return f;
}

static float cs_sigmoid_cutoff(double threshold) {
    uint32_t lo = cs_f32_to_ord(-INFINITY);
    uint32_t hi = cs_f32_to_ord(INFINITY);
    while (lo < hi) {
        uint32_t mid = lo + (hi - lo) / 2u;
        float v = cs_ord_to_f32(mid);
        double sig = (double)(1.0f / (1.0f + expf(-v)));
        if (sig >= threshold) hi = mid;
        else lo = mid + 1u;
    }
    return cs_ord_to_f32(lo);
}

// Returns 0 on success, -12 if mask has zero editable pixels, other negative on error.
int32_t huiyu_ort_clipseg_logits_to_mask(
    const float *logits_352,
    uint32_t out_w,
    uint32_t out_h,
    double threshold,
    uint32_t grow,
    uint8_t *out_mask
) {
    if (!logits_352 || !out_mask || out_w == 0u || out_h == 0u) {
        set_last_err("invalid arguments to clipseg_logits_to_mask");
        return -1;
    }
    if (threshold < 0.05 || threshold > 0.95 || grow > 64u) {
        set_last_err("自动遮罩阈值或扩张像素数超出范围");
        return -2;
    }
    const size_t SIDE = 352u;
    const size_t AREA = SIDE * SIDE;
    for (size_t i = 0; i < AREA; ++i) {
        if (!isfinite(logits_352[i])) {
            set_last_err("CLIPSeg logits contain non-finite value");
            return -3;
        }
    }
    size_t w = (size_t)out_w;
    size_t h = (size_t)out_h;
    size_t n = w * h;
    // Pad internal row stride away from 4096-byte (1024-float) multiples to avoid L1D/L2 8-way set thrashing on 1024/2048 widths
    size_t stride = (w + 15u) & ~(size_t)15u;
    if ((stride & 63u) == 0u) stride += 16u;
    size_t bin_stride = (w + 63u) & ~(size_t)63u;
    if ((bin_stride & 255u) == 0u) bin_stride += 64u;
    if (bin_stride > stride * 4u) bin_stride = stride * 4u;

    float *mask = (float *)malloc(stride * h * sizeof(float));
    float *tmp = (float *)malloc(stride * h * sizeof(float));
    uint32_t *x_lo = (uint32_t *)malloc(w * sizeof(uint32_t));
    uint32_t *x_hi = (uint32_t *)malloc(w * sizeof(uint32_t));
    float *x_fr = (float *)malloc(w * sizeof(float));
    if (!mask || !tmp || !x_lo || !x_hi || !x_fr) {
        free(mask); free(tmp); free(x_lo); free(x_hi); free(x_fr);
        set_last_err("out of memory in clipseg_logits_to_mask");
        return -4;
    }
    for (size_t x = 0; x < w; ++x) {
        float p = ((float)x + 0.5f) * (float)SIDE / (float)w - 0.5f;
        if (p < 0.0f) p = 0.0f;
        if (p > (float)(SIDE - 1u)) p = (float)(SIDE - 1u);
        uint32_t lo = (uint32_t)floorf(p);
        x_lo[x] = lo;
        x_hi[x] = (lo + 1u < (uint32_t)SIDE) ? (lo + 1u) : (uint32_t)(SIDE - 1u);
        x_fr[x] = p - (float)lo;
    }

    int use_avx2 = ort_cpu_has_avx2();
    uint32_t workers = ort_cpu_pool_max_parallelism();
    if (workers > 16u) workers = 16u;
    if (n < 131072u || h < 32u || w < 64u) workers = 1u;

    // Stage 1: Parallel row-cached bilinear upsample (352x352 -> WxH)
    CsUpsampleJob ujobs[16];
    for (uint32_t t = 0u; t < workers; ++t) {
        ujobs[t].logits_352 = logits_352;
        ujobs[t].mask = mask;
        ujobs[t].x_lo = x_lo;
        ujobs[t].x_hi = x_hi;
        ujobs[t].x_fr = x_fr;
        ujobs[t].w = w;
        ujobs[t].stride = stride;
        ujobs[t].h = h;
        ujobs[t].y0 = (h * (size_t)t) / (size_t)workers;
        ujobs[t].y1 = (h * (size_t)(t + 1u)) / (size_t)workers;
        ujobs[t].use_avx2 = use_avx2;
        ujobs[t].failed = 0;
    }
    if (workers > 1u) ort_cpu_pool_run(cs_upsample_pool_task, ujobs, workers);
    else cs_upsample_pool_task(0u, ujobs);
    free(x_lo); free(x_hi); free(x_fr);
    for (uint32_t t = 0u; t < workers; ++t) {
        if (ujobs[t].failed) {
            free(mask); free(tmp);
            set_last_err("out of memory in clipseg upsample");
            return -4;
        }
    }

    // Stage 2: Pre-blur (radius 2, 3-pass box blur)
    if (cs_blur_3pass_impl(mask, tmp, NULL, NULL, w, stride, h, 2u) != 0) {
        free(mask); free(tmp);
        set_last_err("out of memory in clipseg pre-blur");
        return -5;
    }

    // Stage 3 + 4: Parallel AVX2 threshold fused with compact u8 box grow
    float cutoff = cs_sigmoid_cutoff(threshold);
    int any_active = 0;
    CsThreshGrowHJob tjobs[16];
    uint8_t *bin_h = (uint8_t *)tmp; // reuse already-resident tmp pages (4x smaller!)
    for (uint32_t t = 0u; t < workers; ++t) {
        tjobs[t].mask = mask;
        tjobs[t].bin_h = bin_h;
        tjobs[t].w = w;
        tjobs[t].stride = stride;
        tjobs[t].bin_stride = bin_stride;
        tjobs[t].h = h;
        tjobs[t].y0 = (h * (size_t)t) / (size_t)workers;
        tjobs[t].y1 = (h * (size_t)(t + 1u)) / (size_t)workers;
        tjobs[t].radius = (size_t)grow;
        tjobs[t].cutoff = cutoff;
        tjobs[t].use_avx2 = use_avx2;
        tjobs[t].any_active = 0;
        tjobs[t].failed = 0;
    }
    if (grow > 0u) {
        if (workers > 1u) ort_cpu_pool_run(cs_thresh_grow_h_pool_task, tjobs, workers);
        else cs_thresh_grow_h_pool_task(0u, tjobs);
        for (uint32_t t = 0u; t < workers; ++t) {
            if (tjobs[t].failed) {
                free(mask); free(tmp);
                set_last_err("out of memory in clipseg grow");
                return -5;
            }
            any_active |= tjobs[t].any_active;
        }
        if (!any_active) {
            free(mask); free(tmp);
            set_last_err("自动遮罩未找到可编辑区域，请调整识别词或阈值");
            return -12;
        }
        CsGrowVJob vjobs[16];
        size_t col_blocks = (w + 31u) / 32u;
        for (uint32_t t = 0u; t < workers; ++t) {
            size_t x0 = ((col_blocks * (size_t)t) / (size_t)workers) * 32u;
            size_t x1 = ((col_blocks * (size_t)(t + 1u)) / (size_t)workers) * 32u;
            if (x0 > w) x0 = w;
            if (x1 > w || t + 1u == workers) x1 = w;
            vjobs[t].bin_h = bin_h;
            vjobs[t].dst = mask;
            vjobs[t].bin_stride = bin_stride;
            vjobs[t].stride = stride;
            vjobs[t].h = h;
            vjobs[t].x0 = x0;
            vjobs[t].x1 = x1;
            vjobs[t].radius = (size_t)grow;
            vjobs[t].use_avx2 = use_avx2;
        }
        if (workers > 1u) ort_cpu_pool_run(cs_grow_v_pool_task, vjobs, workers);
        else cs_grow_v_pool_task(0u, vjobs);
    } else {
        if (workers > 1u) ort_cpu_pool_run(cs_thresh_only_pool_task, tjobs, workers);
        else cs_thresh_only_pool_task(0u, tjobs);
        for (uint32_t t = 0u; t < workers; ++t) any_active |= tjobs[t].any_active;
        if (!any_active) {
            free(mask); free(tmp);
            set_last_err("自动遮罩未找到可编辑区域，请调整识别词或阈值");
            return -12;
        }
    }

    // Stage 5 + 6: Feather blur (radius 12) fused with exact lroundf(clamp(v,0,1)*255) -> out_mask
    int any_byte = 0;
    if (cs_blur_3pass_impl(mask, tmp, out_mask, &any_byte, w, stride, h, 12u) != 0) {
        free(mask); free(tmp);
        set_last_err("out of memory in clipseg feather blur");
        return -6;
    }
    free(mask); free(tmp);
    if (!any_byte) {
        set_last_err("自动遮罩未找到可编辑区域，请调整识别词或阈值");
        return -12;
    }
    return 0;
}

// ---------------------------------------------------------------------------
// 8. Dedicated Background Win32 ORT Worker Thread & FIFO Job Queue
//    Guarantees WSAPoll reactor NEVER blocks on cold session open or GPU ORT inference.
// ---------------------------------------------------------------------------

typedef enum {
    ORT_ASYNC_KIND_MANGA_LINE = 1,
    ORT_ASYNC_KIND_PIXAI = 2,
    ORT_ASYNC_KIND_CLIPSEG = 3,
    ORT_ASYNC_KIND_UNLOAD = 4
} OrtAsyncKind;

typedef enum {
    ORT_ASYNC_QUEUED = 0,
    ORT_ASYNC_RUNNING = 1,
    ORT_ASYNC_COMPLETED = 2,
    ORT_ASYNC_FAILED = 3,
    ORT_ASYNC_CANCELLED = 4
} OrtAsyncState;

typedef struct OrtAsyncJob {
    uint64_t id;
    int32_t kind;
    volatile LONG state;
    volatile LONG cancel_requested;
    char runtime_dir[512];
    char model_path[512];
    int32_t ep_pref;
    uint32_t width;
    uint32_t height;
    uint8_t *rgb_in;
    size_t rgb_len;
    int64_t *input_ids;
    int64_t *attention_mask;
    uint32_t n_phrases;
    double threshold;
    uint32_t grow;

    // Results
    int32_t actual_ep;
    uint64_t load_us;
    uint64_t infer_us;
    int32_t err_code;
    char err_msg[512];
    uint8_t *out_bytes;
    size_t out_bytes_len;
    float *out_f32;
    size_t out_f32_len;
    uint64_t unloaded_count;

    struct OrtAsyncJob *next_q;
    struct OrtAsyncJob *next_all;
} OrtAsyncJob;

static INIT_ONCE g_ort_worker_once = INIT_ONCE_STATIC_INIT;
static CRITICAL_SECTION g_ort_q_cs;
static CONDITION_VARIABLE g_ort_q_cv;
static CONDITION_VARIABLE g_ort_done_cv;
static HANDLE g_ort_worker_thread = NULL;
static OrtAsyncJob *g_q_head = NULL;
static OrtAsyncJob *g_q_tail = NULL;
static OrtAsyncJob *g_all_jobs = NULL;
static uint64_t g_next_job_id = 1ULL;
static HuiyuOrtSession *g_active_worker_sess = NULL;
static uint64_t g_active_job_id = 0ULL;

// Resident sessions owned exclusively by the dedicated background ORT worker thread
static HuiyuOrtSession *g_res_manga_sess = NULL;
static char g_res_manga_key[600] = {0};
static HuiyuOrtSession *g_res_pixai_sess = NULL;
static char g_res_pixai_key[600] = {0};
static HuiyuOrtSession *g_res_clipseg_sess = NULL;
static char g_res_clipseg_key[600] = {0};
static volatile LONG g_stat_manga_loaded = 0;
static volatile LONG g_stat_manga_ep = 0;
static volatile LONG g_stat_pixai_loaded = 0;
static volatile LONG g_stat_pixai_ep = 0;
static volatile LONG g_stat_clipseg_loaded = 0;
static volatile LONG g_stat_clipseg_ep = 0;

static void copy_str_trunc(char *dst, size_t cap, const uint8_t *src, int32_t len) {
    if (!dst || cap == 0) return;
    dst[0] = '\0';
    if (!src || len <= 0) return;
    size_t n = (size_t)len;
    if (n >= cap) n = cap - 1u;
    memcpy(dst, src, n);
    dst[n] = '\0';
}

static void ort_async_job_free_payload(OrtAsyncJob *j) {
    if (!j) return;
    free(j->rgb_in); j->rgb_in = NULL;
    free(j->input_ids); j->input_ids = NULL;
    free(j->attention_mask); j->attention_mask = NULL;
    free(j->out_bytes); j->out_bytes = NULL;
    free(j->out_f32); j->out_f32 = NULL;
}

static uint64_t qpc_elapsed_us(LARGE_INTEGER t0, LARGE_INTEGER t1, LARGE_INTEGER freq) {
    if (freq.QuadPart <= 0 || t1.QuadPart <= t0.QuadPart) return 0ULL;
    return (uint64_t)(((t1.QuadPart - t0.QuadPart) * 1000000LL) / freq.QuadPart);
}

static int worker_ensure_session(
    const char *runtime_dir,
    const char *model_path,
    int32_t ep_pref,
    HuiyuOrtSession **slot_sess,
    char *slot_key,
    size_t slot_key_cap,
    volatile LONG *stat_loaded,
    volatile LONG *stat_ep,
    uint64_t *out_load_us,
    char *err_buf,
    size_t err_cap
) {
    *out_load_us = 0ULL;
    if (huiyu_ort_init((const uint8_t *)runtime_dir, (int32_t)strlen(runtime_dir)) != 0) {
        strncpy(err_buf, g_last_err, err_cap - 1u);
        err_buf[err_cap - 1u] = '\0';
        return -1;
    }
    char want_key[600];
    snprintf(want_key, sizeof(want_key), "%s|%d", model_path, (int)ep_pref);
    if (*slot_sess != NULL && strcmp(slot_key, want_key) == 0) {
        return 0;
    }
    if (*slot_sess != NULL) {
        huiyu_ort_session_close((uint64_t)(uintptr_t)(*slot_sess));
        *slot_sess = NULL;
        slot_key[0] = '\0';
        InterlockedExchange(stat_loaded, 0);
        InterlockedExchange(stat_ep, 0);
    }
    LARGE_INTEGER freq, t0, t1;
    QueryPerformanceFrequency(&freq);
    QueryPerformanceCounter(&t0);
    uint64_t h = 0ULL;
    int32_t ep = 0;
    int rc = huiyu_ort_session_open(
        (const uint8_t *)model_path, (int32_t)strlen(model_path),
        NULL, 0, ep_pref, &h, &ep
    );
    QueryPerformanceCounter(&t1);
    *out_load_us = qpc_elapsed_us(t0, t1, freq);
    if (rc != 0 || h == 0ULL) {
        strncpy(err_buf, g_last_err, err_cap - 1u);
        err_buf[err_cap - 1u] = '\0';
        return rc != 0 ? rc : -2;
    }
    *slot_sess = (HuiyuOrtSession *)(uintptr_t)h;
    strncpy(slot_key, want_key, slot_key_cap - 1u);
    slot_key[slot_key_cap - 1u] = '\0';
    InterlockedExchange(stat_loaded, 1);
    InterlockedExchange(stat_ep, (LONG)ep);
    return 0;
}

static DWORD WINAPI ort_async_worker_proc(LPVOID unused) {
    (void)unused;
    LARGE_INTEGER freq;
    QueryPerformanceFrequency(&freq);

    for (;;) {
        OrtAsyncJob *job = NULL;
        EnterCriticalSection(&g_ort_q_cs);
        while (g_q_head == NULL) {
            SleepConditionVariableCS(&g_ort_q_cv, &g_ort_q_cs, INFINITE);
        }
        job = g_q_head;
        g_q_head = job->next_q;
        if (g_q_head == NULL) g_q_tail = NULL;
        job->next_q = NULL;
        if (InterlockedCompareExchange(&job->cancel_requested, 0, 0) != 0) {
            InterlockedExchange(&job->state, ORT_ASYNC_CANCELLED);
            job->err_code = -499;
            strncpy(job->err_msg, "ONNX 推理已取消", sizeof(job->err_msg) - 1u);
            LeaveCriticalSection(&g_ort_q_cs);
            continue;
        }
        InterlockedExchange(&job->state, ORT_ASYNC_RUNNING);
        g_active_job_id = job->id;
        LeaveCriticalSection(&g_ort_q_cs);

        if (job->kind == ORT_ASYNC_KIND_UNLOAD) {
            uint64_t cnt = 0ULL;
            if (g_res_manga_sess) {
                huiyu_ort_session_close((uint64_t)(uintptr_t)g_res_manga_sess);
                g_res_manga_sess = NULL; g_res_manga_key[0] = '\0';
                InterlockedExchange(&g_stat_manga_loaded, 0); InterlockedExchange(&g_stat_manga_ep, 0);
                cnt++;
            }
            if (g_res_pixai_sess) {
                huiyu_ort_session_close((uint64_t)(uintptr_t)g_res_pixai_sess);
                g_res_pixai_sess = NULL; g_res_pixai_key[0] = '\0';
                InterlockedExchange(&g_stat_pixai_loaded, 0); InterlockedExchange(&g_stat_pixai_ep, 0);
                cnt++;
            }
            if (g_res_clipseg_sess) {
                huiyu_ort_session_close((uint64_t)(uintptr_t)g_res_clipseg_sess);
                g_res_clipseg_sess = NULL; g_res_clipseg_key[0] = '\0';
                InterlockedExchange(&g_stat_clipseg_loaded, 0); InterlockedExchange(&g_stat_clipseg_ep, 0);
                cnt++;
            }
            job->unloaded_count = cnt;
            EnterCriticalSection(&g_ort_q_cs);
            g_active_worker_sess = NULL;
            g_active_job_id = 0ULL;
            InterlockedExchange(&job->state, ORT_ASYNC_COMPLETED);
            WakeAllConditionVariable(&g_ort_done_cv);
            LeaveCriticalSection(&g_ort_q_cs);
            continue;
        }

        HuiyuOrtSession **slot_s = NULL;
        char *slot_k = NULL;
        volatile LONG *st_loaded = NULL;
        volatile LONG *st_ep = NULL;
        if (job->kind == ORT_ASYNC_KIND_MANGA_LINE) {
            slot_s = &g_res_manga_sess; slot_k = g_res_manga_key;
            st_loaded = &g_stat_manga_loaded; st_ep = &g_stat_manga_ep;
        } else if (job->kind == ORT_ASYNC_KIND_PIXAI) {
            slot_s = &g_res_pixai_sess; slot_k = g_res_pixai_key;
            st_loaded = &g_stat_pixai_loaded; st_ep = &g_stat_pixai_ep;
        } else {
            slot_s = &g_res_clipseg_sess; slot_k = g_res_clipseg_key;
            st_loaded = &g_stat_clipseg_loaded; st_ep = &g_stat_clipseg_ep;
        }

        int rc = worker_ensure_session(
            job->runtime_dir, job->model_path, job->ep_pref,
            slot_s, slot_k, 600u, st_loaded, st_ep,
            &job->load_us, job->err_msg, sizeof(job->err_msg)
        );
        if (rc != 0 || *slot_s == NULL) {
            job->err_code = rc != 0 ? rc : -2;
            EnterCriticalSection(&g_ort_q_cs);
            g_active_worker_sess = NULL;
            g_active_job_id = 0ULL;
            InterlockedExchange(&job->state, ORT_ASYNC_FAILED);
            WakeAllConditionVariable(&g_ort_done_cv);
            LeaveCriticalSection(&g_ort_q_cs);
            continue;
        }

        HuiyuOrtSession *sess = *slot_s;
        job->actual_ep = sess->ep_kind;

        EnterCriticalSection(&g_ort_q_cs);
        g_active_worker_sess = sess;
        if (InterlockedCompareExchange(&job->cancel_requested, 0, 0) != 0) {
            g_active_worker_sess = NULL;
            g_active_job_id = 0ULL;
            job->err_code = -499;
            strncpy(job->err_msg, "ONNX 推理已取消", sizeof(job->err_msg) - 1u);
            InterlockedExchange(&job->state, ORT_ASYNC_CANCELLED);
            WakeAllConditionVariable(&g_ort_done_cv);
            LeaveCriticalSection(&g_ort_q_cs);
            continue;
        }
        LeaveCriticalSection(&g_ort_q_cs);

        LARGE_INTEGER t0, t1;
        QueryPerformanceCounter(&t0);
        int run_rc = 0;

        if (job->kind == ORT_ASYNC_KIND_MANGA_LINE) {
            size_t out_n = (size_t)job->width * (size_t)job->height;
            uint8_t *gray = (uint8_t *)malloc(out_n);
            if (!gray) {
                run_rc = -2;
                set_last_err("out of memory allocating manga line output");
            } else {
                run_rc = huiyu_ort_manga_line_rgb(
                    (uint64_t)(uintptr_t)sess, job->rgb_in, job->width, job->height, gray
                );
                if (run_rc == 0) {
                    job->out_bytes = gray;
                    job->out_bytes_len = out_n;
                } else {
                    free(gray);
                }
            }
        } else if (job->kind == ORT_ASYNC_KIND_PIXAI) {
            float *logits = (float *)malloc(30877u * sizeof(float));
            if (!logits) {
                run_rc = -2;
                set_last_err("out of memory allocating pixai logits");
            } else {
                int n_out = huiyu_ort_pixai_tagger_rgb(
                    (uint64_t)(uintptr_t)sess, job->rgb_in, job->width, job->height, logits, 30877u
                );
                if (n_out == 30877) {
                    run_rc = 0;
                    job->out_f32 = logits;
                    job->out_f32_len = 30877u;
                } else {
                    run_rc = n_out < 0 ? n_out : -10;
                    free(logits);
                }
            }
        } else if (job->kind == ORT_ASYNC_KIND_CLIPSEG) {
            const size_t AREA = 352u * 352u;
            float *logits = (float *)malloc(AREA * sizeof(float));
            size_t out_n = (size_t)job->width * (size_t)job->height;
            uint8_t *mask = (uint8_t *)malloc(out_n);
            if (!logits || !mask) {
                free(logits); free(mask);
                run_rc = -2;
                set_last_err("out of memory allocating clipseg buffers");
            } else {
                int n_out = huiyu_ort_clipseg_infer(
                    (uint64_t)(uintptr_t)sess, job->rgb_in, job->width, job->height,
                    job->input_ids, job->attention_mask, job->n_phrases, logits
                );
                if (n_out == (int)AREA) {
                    run_rc = huiyu_ort_clipseg_logits_to_mask(
                        logits, job->width, job->height, job->threshold, job->grow, mask
                    );
                    if (run_rc == 0) {
                        job->out_bytes = mask;
                        job->out_bytes_len = out_n;
                    } else {
                        free(mask);
                    }
                } else {
                    run_rc = n_out < 0 ? n_out : -10;
                    free(mask);
                }
                free(logits);
            }
        }

        QueryPerformanceCounter(&t1);
        job->infer_us = qpc_elapsed_us(t0, t1, freq);

        // Release input buffers immediately to minimize RAM footprint while waiting for take
        free(job->rgb_in); job->rgb_in = NULL;
        free(job->input_ids); job->input_ids = NULL;
        free(job->attention_mask); job->attention_mask = NULL;

        EnterCriticalSection(&g_ort_q_cs);
        g_active_worker_sess = NULL;
        g_active_job_id = 0ULL;
        if (run_rc == 0) {
            InterlockedExchange(&job->state, ORT_ASYNC_COMPLETED);
        } else if (run_rc == -499 || InterlockedCompareExchange(&job->cancel_requested, 0, 0) != 0) {
            job->err_code = -499;
            strncpy(job->err_msg, "ONNX 推理已取消", sizeof(job->err_msg) - 1u);
            InterlockedExchange(&job->state, ORT_ASYNC_CANCELLED);
        } else {
            job->err_code = run_rc;
            strncpy(job->err_msg, g_last_err, sizeof(job->err_msg) - 1u);
            job->err_msg[sizeof(job->err_msg) - 1u] = '\0';
            InterlockedExchange(&job->state, ORT_ASYNC_FAILED);
        }
        WakeAllConditionVariable(&g_ort_done_cv);
        LeaveCriticalSection(&g_ort_q_cs);
    }
    return 0;
}

static BOOL CALLBACK ort_worker_init_once(PINIT_ONCE once, PVOID param, PVOID *ctx) {
    (void)once; (void)param; (void)ctx;
    InitializeCriticalSection(&g_ort_q_cs);
    InitializeConditionVariable(&g_ort_q_cv);
    InitializeConditionVariable(&g_ort_done_cv);
    g_ort_worker_thread = CreateThread(NULL, 0, ort_async_worker_proc, NULL, 0, NULL);
    return g_ort_worker_thread != NULL ? TRUE : FALSE;
}

static int ensure_ort_worker(void) {
    return InitOnceExecuteOnce(&g_ort_worker_once, ort_worker_init_once, NULL, NULL) ? 0 : -1;
}

static int enqueue_ort_async_job(OrtAsyncJob *job, uint64_t *out_job_id) {
    if (ensure_ort_worker() != 0) {
        ort_async_job_free_payload(job);
        free(job);
        set_last_err("failed to start ORT background worker thread");
        return -1;
    }
    EnterCriticalSection(&g_ort_q_cs);
    uint64_t id = g_next_job_id++;
    job->id = id;
    job->state = ORT_ASYNC_QUEUED;
    job->next_all = g_all_jobs;
    g_all_jobs = job;
    job->next_q = NULL;
    if (g_q_tail) g_q_tail->next_q = job;
    else g_q_head = job;
    g_q_tail = job;
    WakeConditionVariable(&g_ort_q_cv);
    LeaveCriticalSection(&g_ort_q_cs);
    *out_job_id = id;
    return 0;
}

int32_t huiyu_ort_async_submit_manga_line(
    const uint8_t *runtime_dir, int32_t rlen,
    const uint8_t *model_path, int32_t mlen,
    int32_t ep_pref,
    const uint8_t *rgb, uint32_t width, uint32_t height,
    uint64_t *out_job_id
) {
    if (!runtime_dir || rlen <= 0 || !model_path || mlen <= 0 || !rgb || width == 0 || height == 0 || !out_job_id) {
        set_last_err("invalid arguments to async_submit_manga_line");
        return -1;
    }
    size_t rgb_len = (size_t)width * (size_t)height * 3u;
    OrtAsyncJob *job = (OrtAsyncJob *)calloc(1, sizeof(OrtAsyncJob));
    uint8_t *rgb_copy = (uint8_t *)malloc(rgb_len);
    if (!job || !rgb_copy) {
        free(job); free(rgb_copy);
        set_last_err("out of memory queuing manga line job");
        return -2;
    }
    memcpy(rgb_copy, rgb, rgb_len);
    job->kind = ORT_ASYNC_KIND_MANGA_LINE;
    copy_str_trunc(job->runtime_dir, sizeof(job->runtime_dir), runtime_dir, rlen);
    copy_str_trunc(job->model_path, sizeof(job->model_path), model_path, mlen);
    job->ep_pref = ep_pref;
    job->width = width;
    job->height = height;
    job->rgb_in = rgb_copy;
    job->rgb_len = rgb_len;
    return enqueue_ort_async_job(job, out_job_id);
}

int32_t huiyu_ort_async_submit_pixai(
    const uint8_t *runtime_dir, int32_t rlen,
    const uint8_t *model_path, int32_t mlen,
    int32_t ep_pref,
    const uint8_t *rgb, uint32_t width, uint32_t height,
    uint64_t *out_job_id
) {
    if (!runtime_dir || rlen <= 0 || !model_path || mlen <= 0 || !rgb || width == 0 || height == 0 || !out_job_id) {
        set_last_err("invalid arguments to async_submit_pixai");
        return -1;
    }
    size_t rgb_len = (size_t)width * (size_t)height * 3u;
    OrtAsyncJob *job = (OrtAsyncJob *)calloc(1, sizeof(OrtAsyncJob));
    uint8_t *rgb_copy = (uint8_t *)malloc(rgb_len);
    if (!job || !rgb_copy) {
        free(job); free(rgb_copy);
        set_last_err("out of memory queuing pixai job");
        return -2;
    }
    memcpy(rgb_copy, rgb, rgb_len);
    job->kind = ORT_ASYNC_KIND_PIXAI;
    copy_str_trunc(job->runtime_dir, sizeof(job->runtime_dir), runtime_dir, rlen);
    copy_str_trunc(job->model_path, sizeof(job->model_path), model_path, mlen);
    job->ep_pref = ep_pref;
    job->width = width;
    job->height = height;
    job->rgb_in = rgb_copy;
    job->rgb_len = rgb_len;
    return enqueue_ort_async_job(job, out_job_id);
}

int32_t huiyu_ort_async_submit_clipseg(
    const uint8_t *runtime_dir, int32_t rlen,
    const uint8_t *model_path, int32_t mlen,
    int32_t ep_pref,
    const uint8_t *rgb, uint32_t width, uint32_t height,
    const int64_t *input_ids, const int64_t *attention_mask, uint32_t n_phrases,
    double threshold, uint32_t grow,
    uint64_t *out_job_id
) {
    if (!runtime_dir || rlen <= 0 || !model_path || mlen <= 0 || !rgb || !input_ids || !attention_mask
        || width == 0 || height == 0 || n_phrases == 0 || n_phrases > 32u || !out_job_id) {
        set_last_err("invalid arguments to async_submit_clipseg");
        return -1;
    }
    size_t rgb_len = (size_t)width * (size_t)height * 3u;
    size_t tok_len = (size_t)n_phrases * 77u;
    OrtAsyncJob *job = (OrtAsyncJob *)calloc(1, sizeof(OrtAsyncJob));
    uint8_t *rgb_copy = (uint8_t *)malloc(rgb_len);
    int64_t *ids_copy = (int64_t *)malloc(tok_len * sizeof(int64_t));
    int64_t *msk_copy = (int64_t *)malloc(tok_len * sizeof(int64_t));
    if (!job || !rgb_copy || !ids_copy || !msk_copy) {
        free(job); free(rgb_copy); free(ids_copy); free(msk_copy);
        set_last_err("out of memory queuing clipseg job");
        return -2;
    }
    memcpy(rgb_copy, rgb, rgb_len);
    memcpy(ids_copy, input_ids, tok_len * sizeof(int64_t));
    memcpy(msk_copy, attention_mask, tok_len * sizeof(int64_t));
    job->kind = ORT_ASYNC_KIND_CLIPSEG;
    copy_str_trunc(job->runtime_dir, sizeof(job->runtime_dir), runtime_dir, rlen);
    copy_str_trunc(job->model_path, sizeof(job->model_path), model_path, mlen);
    job->ep_pref = ep_pref;
    job->width = width;
    job->height = height;
    job->rgb_in = rgb_copy;
    job->rgb_len = rgb_len;
    job->input_ids = ids_copy;
    job->attention_mask = msk_copy;
    job->n_phrases = n_phrases;
    job->threshold = threshold;
    job->grow = grow;
    return enqueue_ort_async_job(job, out_job_id);
}

int32_t huiyu_ort_async_submit_unload(uint64_t *out_job_id) {
    if (!out_job_id) return -1;
    OrtAsyncJob *job = (OrtAsyncJob *)calloc(1, sizeof(OrtAsyncJob));
    if (!job) return -2;
    job->kind = ORT_ASYNC_KIND_UNLOAD;
    return enqueue_ort_async_job(job, out_job_id);
}

static OrtAsyncJob *find_job_locked(uint64_t id) {
    for (OrtAsyncJob *cur = g_all_jobs; cur != NULL; cur = cur->next_all) {
        if (cur->id == id) return cur;
    }
    return NULL;
}

static OrtAsyncJob *detach_job_locked(uint64_t id) {
    OrtAsyncJob **pp = &g_all_jobs;
    while (*pp != NULL) {
        if ((*pp)->id == id) {
            OrtAsyncJob *found = *pp;
            *pp = found->next_all;
            found->next_all = NULL;
            return found;
        }
        pp = &((*pp)->next_all);
    }
    return NULL;
}

// out6: [state, actual_ep, load_us, infer_us, payload_len_or_unloaded, err_code_u64]
int32_t huiyu_ort_async_poll(
    uint64_t job_id,
    uint64_t *out6,
    uint8_t *err_buf,
    int32_t err_cap,
    int32_t *out_err_len
) {
    if (!out6 || !out_err_len) return -1;
    memset(out6, 0, sizeof(uint64_t) * 6u);
    *out_err_len = 0;
    if (ensure_ort_worker() != 0) {
        out6[0] = 5ULL;
        return 0;
    }
    EnterCriticalSection(&g_ort_q_cs);
    OrtAsyncJob *j = find_job_locked(job_id);
    if (!j) {
        LeaveCriticalSection(&g_ort_q_cs);
        out6[0] = 5ULL;
        return 0;
    }
    LONG st = InterlockedCompareExchange(&j->state, 0, 0);
    out6[0] = (uint64_t)st;
    out6[1] = (uint64_t)(j->actual_ep >= 0 ? j->actual_ep : 0);
    out6[2] = j->load_us;
    out6[3] = j->infer_us;
    if (j->kind == ORT_ASYNC_KIND_UNLOAD) {
        out6[4] = j->unloaded_count;
    } else if (j->kind == ORT_ASYNC_KIND_PIXAI) {
        out6[4] = (uint64_t)j->out_f32_len;
    } else {
        out6[4] = (uint64_t)j->out_bytes_len;
    }
    out6[5] = (uint64_t)(int64_t)j->err_code;
    if ((st == ORT_ASYNC_FAILED || st == ORT_ASYNC_CANCELLED) && err_buf && err_cap > 0) {
        size_t n = strlen(j->err_msg);
        if (n > (size_t)err_cap) n = (size_t)err_cap;
        if (n > 0) memcpy(err_buf, j->err_msg, n);
        *out_err_len = (int32_t)n;
    }
    LeaveCriticalSection(&g_ort_q_cs);
    return 0;
}

int32_t huiyu_ort_async_cancel(uint64_t job_id) {
    if (ensure_ort_worker() != 0) return 0;
    int cancelled = 0;
    EnterCriticalSection(&g_ort_q_cs);
    OrtAsyncJob *j = find_job_locked(job_id);
    if (j) {
        InterlockedExchange(&j->cancel_requested, 1);
        cancelled = 1;
        if (g_active_job_id == job_id && g_active_worker_sess != NULL) {
            huiyu_ort_session_cancel((uint64_t)(uintptr_t)g_active_worker_sess);
        }
    }
    LeaveCriticalSection(&g_ort_q_cs);
    return cancelled;
}

int32_t huiyu_ort_async_take_bytes(uint64_t job_id, uint8_t *dst, uint64_t cap) {
    if (!dst || ensure_ort_worker() != 0) return -1;
    EnterCriticalSection(&g_ort_q_cs);
    OrtAsyncJob *j = find_job_locked(job_id);
    if (!j || InterlockedCompareExchange(&j->state, 0, 0) != ORT_ASYNC_COMPLETED) {
        LeaveCriticalSection(&g_ort_q_cs);
        return -2;
    }
    if (!j->out_bytes || (uint64_t)j->out_bytes_len > cap) {
        LeaveCriticalSection(&g_ort_q_cs);
        return -3;
    }
    j = detach_job_locked(job_id);
    LeaveCriticalSection(&g_ort_q_cs);
    size_t n = j->out_bytes_len;
    memcpy(dst, j->out_bytes, n);
    ort_async_job_free_payload(j);
    free(j);
    return (int32_t)n;
}

int32_t huiyu_ort_async_take_f32(uint64_t job_id, float *dst, uint64_t cap) {
    if (!dst || ensure_ort_worker() != 0) return -1;
    EnterCriticalSection(&g_ort_q_cs);
    OrtAsyncJob *j = find_job_locked(job_id);
    if (!j || InterlockedCompareExchange(&j->state, 0, 0) != ORT_ASYNC_COMPLETED) {
        LeaveCriticalSection(&g_ort_q_cs);
        return -2;
    }
    if (!j->out_f32 || (uint64_t)j->out_f32_len > cap) {
        LeaveCriticalSection(&g_ort_q_cs);
        return -3;
    }
    j = detach_job_locked(job_id);
    LeaveCriticalSection(&g_ort_q_cs);
    size_t n = j->out_f32_len;
    memcpy(dst, j->out_f32, n * sizeof(float));
    ort_async_job_free_payload(j);
    free(j);
    return (int32_t)n;
}

int32_t huiyu_ort_async_discard(uint64_t job_id) {
    if (ensure_ort_worker() != 0) return 0;
    EnterCriticalSection(&g_ort_q_cs);
    OrtAsyncJob *j = find_job_locked(job_id);
    if (!j) {
        LeaveCriticalSection(&g_ort_q_cs);
        return 0;
    }
    LONG st = InterlockedCompareExchange(&j->state, 0, 0);
    if (st == ORT_ASYNC_QUEUED || st == ORT_ASYNC_RUNNING) {
        LeaveCriticalSection(&g_ort_q_cs);
        return -1;
    }
    j = detach_job_locked(job_id);
    LeaveCriticalSection(&g_ort_q_cs);
    ort_async_job_free_payload(j);
    free(j);
    return 1;
}

// out6: [manga_loaded, manga_ep, pixai_loaded, pixai_ep, clipseg_loaded, clipseg_ep]
int32_t huiyu_ort_async_status(int32_t *out6) {
    if (!out6) return -1;
    out6[0] = (int32_t)InterlockedCompareExchange(&g_stat_manga_loaded, 0, 0);
    out6[1] = (int32_t)InterlockedCompareExchange(&g_stat_manga_ep, 0, 0);
    out6[2] = (int32_t)InterlockedCompareExchange(&g_stat_pixai_loaded, 0, 0);
    out6[3] = (int32_t)InterlockedCompareExchange(&g_stat_pixai_ep, 0, 0);
    out6[4] = (int32_t)InterlockedCompareExchange(&g_stat_clipseg_loaded, 0, 0);
    out6[5] = (int32_t)InterlockedCompareExchange(&g_stat_clipseg_ep, 0, 0);
    return 0;
}

int32_t huiyu_ort_async_wait(uint64_t job_id, uint32_t timeout_ms) {
    if (ensure_ort_worker() != 0) return 0;
    ULONGLONG deadline = GetTickCount64() + (ULONGLONG)timeout_ms;
    EnterCriticalSection(&g_ort_q_cs);
    for (;;) {
        OrtAsyncJob *j = find_job_locked(job_id);
        if (!j) {
            LeaveCriticalSection(&g_ort_q_cs);
            return 1;
        }
        LONG st = InterlockedCompareExchange(&j->state, 0, 0);
        if (st != ORT_ASYNC_QUEUED && st != ORT_ASYNC_RUNNING) {
            LeaveCriticalSection(&g_ort_q_cs);
            return 1;
        }
        ULONGLONG now = GetTickCount64();
        if (now >= deadline) {
            LeaveCriticalSection(&g_ort_q_cs);
            return 0;
        }
        DWORD rem = (DWORD)(deadline - now);
        SleepConditionVariableCS(&g_ort_done_cv, &g_ort_q_cs, rem);
    }
}
