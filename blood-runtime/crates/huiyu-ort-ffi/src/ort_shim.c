// huiyu-ort-ffi C shim for Windows native ONNX Runtime (DirectML / WebGPU D3D12 / CPU).
// Dynamically loads pinned `onnxruntime.dll` (preloading `DirectML.dll` + `dxcompiler.dll`
// from the same directory with LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32).
// Zero static .lib dependency; ABI slot indices verified 1:1 against ORT C API v17 (`ort-sys 2.0.0-rc.15`).

#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#include <math.h>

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

    for (size_t y = 0; y < pad_h; y++) {
        float *dst = in_buf + y * pad_w;
        if (y < h) {
            const uint8_t *src = rgb + y * w * 3u;
            for (size_t x = 0; x < w; x++) {
                float r = (float)src[x * 3u + 0u];
                float g = (float)src[x * 3u + 1u];
                float b = (float)src[x * 3u + 2u];
                dst[x] = 0.299f * r + 0.587f * g + 0.114f * b;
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
        for (size_t x = 0; x < w; x++) {
            float v = src[x];
            if (v < 0.0f) v = 0.0f;
            if (v > 255.0f) v = 255.0f;
            dst[x] = (uint8_t)((int)v);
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

static void resize_rgb_triangle(
    const uint8_t *src, uint32_t sw, uint32_t sh,
    uint8_t *dst, uint32_t dw, uint32_t dh
) {
    if (sw == dw && sh == dh) {
        memcpy(dst, src, (size_t)sw * (size_t)sh * 3u);
        return;
    }
    // Separable horizontal -> intermediate float RGB -> vertical -> u8 RGB
    float *tmp = (float *)malloc((size_t)sh * (size_t)dw * 3u * sizeof(float));
    if (!tmp) return;

    double sx_ratio = (double)sw / (double)dw;
    double x_filter_scale = sx_ratio > 1.0 ? sx_ratio : 1.0;
    double x_support = 1.0 * x_filter_scale;

    for (uint32_t dx = 0; dx < dw; dx++) {
        double center = ((double)dx + 0.5) * sx_ratio - 0.5;
        int left = (int)floor(center - x_support);
        int right = (int)ceil(center + x_support);
        if (left < 0) left = 0;
        if (right >= (int)sw) right = (int)sw - 1;
        double wsum = 0.0;
        for (int ix = left; ix <= right; ix++) {
            double d = fabs(((double)ix - center) / x_filter_scale);
            double w = d < 1.0 ? (1.0 - d) : 0.0;
            wsum += w;
        }
        double inv_w = wsum > 0.0 ? (1.0 / wsum) : 1.0;
        for (uint32_t y = 0; y < sh; y++) {
            const uint8_t *srow = src + (size_t)y * sw * 3u;
            double r = 0.0, g = 0.0, b = 0.0;
            for (int ix = left; ix <= right; ix++) {
                double d = fabs(((double)ix - center) / x_filter_scale);
                double w = (d < 1.0 ? (1.0 - d) : 0.0) * inv_w;
                r += srow[(size_t)ix * 3u + 0u] * w;
                g += srow[(size_t)ix * 3u + 1u] * w;
                b += srow[(size_t)ix * 3u + 2u] * w;
            }
            float *dpx = tmp + ((size_t)y * dw + dx) * 3u;
            dpx[0] = (float)r;
            dpx[1] = (float)g;
            dpx[2] = (float)b;
        }
    }

    double sy_ratio = (double)sh / (double)dh;
    double y_filter_scale = sy_ratio > 1.0 ? sy_ratio : 1.0;
    double y_support = 1.0 * y_filter_scale;

    for (uint32_t dy = 0; dy < dh; dy++) {
        double center = ((double)dy + 0.5) * sy_ratio - 0.5;
        int top = (int)floor(center - y_support);
        int bottom = (int)ceil(center + y_support);
        if (top < 0) top = 0;
        if (bottom >= (int)sh) bottom = (int)sh - 1;
        double wsum = 0.0;
        for (int iy = top; iy <= bottom; iy++) {
            double d = fabs(((double)iy - center) / y_filter_scale);
            double w = d < 1.0 ? (1.0 - d) : 0.0;
            wsum += w;
        }
        double inv_w = wsum > 0.0 ? (1.0 / wsum) : 1.0;
        uint8_t *drow = dst + (size_t)dy * dw * 3u;
        for (uint32_t x = 0; x < dw; x++) {
            double r = 0.0, g = 0.0, b = 0.0;
            for (int iy = top; iy <= bottom; iy++) {
                double d = fabs(((double)iy - center) / y_filter_scale);
                double w = (d < 1.0 ? (1.0 - d) : 0.0) * inv_w;
                const float *spx = tmp + ((size_t)iy * dw + x) * 3u;
                r += spx[0] * w;
                g += spx[1] * w;
                b += spx[2] * w;
            }
            int ri = (int)llround(r); if (ri < 0) ri = 0; if (ri > 255) ri = 255;
            int gi = (int)llround(g); if (gi < 0) gi = 0; if (gi > 255) gi = 255;
            int bi = (int)llround(b); if (bi < 0) bi = 0; if (bi > 255) bi = 255;
            drow[(size_t)x * 3u + 0u] = (uint8_t)ri;
            drow[(size_t)x * 3u + 1u] = (uint8_t)gi;
            drow[(size_t)x * 3u + 2u] = (uint8_t)bi;
        }
    }
    free(tmp);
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
    const uint32_t SIDE = 352u;
    const size_t PLANE = (size_t)SIDE * (size_t)SIDE;

    uint8_t *resized = (uint8_t *)malloc(PLANE * 3u);
    float *pixel_values = (float *)malloc((size_t)n_phrases * 3u * PLANE * sizeof(float));
    if (!resized || !pixel_values) {
        free(resized); free(pixel_values);
        set_last_err("out of memory in clipseg_infer");
        return -2;
    }
    resize_rgb_triangle(rgb, width, height, resized, SIDE, SIDE);

    // CLIP standard normalization mean=(0.48145466, 0.4578275, 0.40821073), std=(0.26862954, 0.26130258, 0.27577711)
    const float mean[3] = { 0.48145466f, 0.4578275f, 0.40821073f };
    const float inv_std[3] = { 1.0f / 0.26862954f, 1.0f / 0.26130258f, 1.0f / 0.27577711f };
    for (size_t i = 0; i < PLANE; ++i) {
        pixel_values[i] = ((float)resized[i * 3u + 0u] / 255.0f - mean[0]) * inv_std[0];
        pixel_values[PLANE + i] = ((float)resized[i * 3u + 1u] / 255.0f - mean[1]) * inv_std[1];
        pixel_values[2u * PLANE + i] = ((float)resized[i * 3u + 2u] / 255.0f - mean[2]) * inv_std[2];
    }
    free(resized);
    for (uint32_t b = 1u; b < n_phrases; ++b) {
        memcpy(pixel_values + (size_t)b * 3u * PLANE, pixel_values, 3u * PLANE * sizeof(float));
    }

    int64_t ids_shape[2] = { (int64_t)n_phrases, 77 };
    int64_t px_shape[4] = { (int64_t)n_phrases, 3, (int64_t)SIDE, (int64_t)SIDE };
    OrtValue *t_ids = NULL, *t_mask = NULL, *t_px = NULL;
    OrtStatusPtr st = NULL;

    st = ORT_FN(g_ort_api, ORT_SLOT_CreateTensorWithDataAsOrtValue, FnCreateTensorWithData)(
        g_cpu_mem, (void *)input_ids, (size_t)n_phrases * 77u * sizeof(int64_t),
        ids_shape, 2, ONNX_TENSOR_ELEMENT_DATA_TYPE_INT64, &t_ids
    );
    if (check_ort_status(st, "CreateTensor(input_ids)") != 0) { free(pixel_values); return -3; }

    st = ORT_FN(g_ort_api, ORT_SLOT_CreateTensorWithDataAsOrtValue, FnCreateTensorWithData)(
        g_cpu_mem, (void *)attention_mask, (size_t)n_phrases * 77u * sizeof(int64_t),
        ids_shape, 2, ONNX_TENSOR_ELEMENT_DATA_TYPE_INT64, &t_mask
    );
    if (check_ort_status(st, "CreateTensor(attention_mask)") != 0) {
        ORT_FN(g_ort_api, ORT_SLOT_ReleaseValue, FnReleasePtr)(t_ids);
        free(pixel_values); return -4;
    }

    st = ORT_FN(g_ort_api, ORT_SLOT_CreateTensorWithDataAsOrtValue, FnCreateTensorWithData)(
        g_cpu_mem, (void *)pixel_values, (size_t)n_phrases * 3u * PLANE * sizeof(float),
        px_shape, 4, ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT, &t_px
    );
    if (check_ort_status(st, "CreateTensor(pixel_values)") != 0) {
        ORT_FN(g_ort_api, ORT_SLOT_ReleaseValue, FnReleasePtr)(t_ids);
        ORT_FN(g_ort_api, ORT_SLOT_ReleaseValue, FnReleasePtr)(t_mask);
        free(pixel_values); return -5;
    }

    const char *in_names[3] = { "input_ids", "pixel_values", "attention_mask" };
    const OrtValue *inputs[3] = { t_ids, t_px, t_mask };
    const char *out_names[1] = { "logits" };
    OrtValue *outputs[1] = { NULL };

    st = ORT_FN(g_ort_api, ORT_SLOT_Run, FnRun)(
        wrap->session, wrap->run_opts, in_names, inputs, 3, out_names, 1, outputs
    );
    ORT_FN(g_ort_api, ORT_SLOT_ReleaseValue, FnReleasePtr)(t_ids);
    ORT_FN(g_ort_api, ORT_SLOT_ReleaseValue, FnReleasePtr)(t_mask);
    ORT_FN(g_ort_api, ORT_SLOT_ReleaseValue, FnReleasePtr)(t_px);
    free(pixel_values);
    if (check_ort_status(st, "Run(clipseg)") != 0) {
        return -6;
    }

    float *raw_out = NULL;
    st = ORT_FN(g_ort_api, ORT_SLOT_GetTensorMutableData, FnGetTensorMutableData)(outputs[0], (void **)&raw_out);
    if (check_ort_status(st, "GetTensorMutableData(clipseg)") != 0 || !raw_out) {
        ORT_FN(g_ort_api, ORT_SLOT_ReleaseValue, FnReleasePtr)(outputs[0]);
        return -7;
    }

    // Average logits across all phrases
    float inv_n = 1.0f / (float)n_phrases;
    for (size_t i = 0; i < PLANE; ++i) {
        float acc = 0.0f;
        for (uint32_t b = 0u; b < n_phrases; ++b) {
            acc += raw_out[(size_t)b * PLANE + i];
        }
        out_logits_352x352[i] = acc * inv_n;
    }
    ORT_FN(g_ort_api, ORT_SLOT_ReleaseValue, FnReleasePtr)(outputs[0]);
    return (int32_t)PLANE;
}
