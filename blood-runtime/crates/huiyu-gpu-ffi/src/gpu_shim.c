// Native Windows GPU/VRAM (nvcuda.dll + nvml.dll, zero CUDA context creation),
// Host memory (GlobalMemoryStatusEx), linear VramLease accounting, and
// interruptible native worker thread with atomic cancel + Win32 Event wakeup.

#ifndef _CRT_SECURE_NO_WARNINGS
#define _CRT_SECURE_NO_WARNINGS
#endif
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifdef _WIN32
#ifndef COBJMACROS
#define COBJMACROS
#endif
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <dxgi1_6.h>

#ifndef LOAD_LIBRARY_SEARCH_SYSTEM32
#define LOAD_LIBRARY_SEARCH_SYSTEM32 0x00000800
#endif

typedef int32_t (WINAPI *cuInit_fn)(uint32_t);
typedef int32_t (WINAPI *cuDriverGetVersion_fn)(int32_t *);
typedef int32_t (WINAPI *cuDeviceGet_fn)(int32_t *, int32_t);
typedef int32_t (WINAPI *cuDeviceTotalMem_v2_fn)(size_t *, int32_t);
typedef int32_t (WINAPI *cuDeviceComputeCapability_fn)(int32_t *, int32_t *, int32_t);
typedef int32_t (WINAPI *cuDeviceGetPCIBusId_fn)(char *, int32_t, int32_t);
typedef int32_t (WINAPI *cuDeviceGetName_fn)(char *, int32_t, int32_t);

typedef struct {
    uint64_t total;
    uint64_t free;
    uint64_t used;
} NvmlMemory;

typedef struct {
    uint32_t pid;
    uint64_t used_gpu_memory;
} NvmlProcessInfoV1;

typedef struct {
    uint32_t pid;
    uint64_t used_gpu_memory;
    uint32_t gpu_instance_id;
    uint32_t compute_instance_id;
} NvmlProcessInfoV2;

typedef int32_t (*nvmlInit_v2_fn)(void);
typedef int32_t (*nvmlDeviceGetHandleByPciBusId_v2_fn)(const char *, void **);
typedef int32_t (*nvmlDeviceGetMemoryInfo_fn)(void *, NvmlMemory *);
typedef int32_t (*nvmlDeviceGetName_fn)(void *, char *, uint32_t);
typedef int32_t (*nvmlDeviceGetProcesses_v2_fn)(void *, uint32_t *, NvmlProcessInfoV2 *);
typedef int32_t (*nvmlDeviceGetProcesses_v1_fn)(void *, uint32_t *, NvmlProcessInfoV1 *);
typedef HRESULT (WINAPI *CreateDXGIFactory1_fn)(REFIID, void **);

static const GUID HUIYU_IID_IDXGIFactory1 = {
    0x770aae78u, 0xf26fu, 0x4dbau, { 0xa8u, 0x29u, 0x25u, 0x3cu, 0x83u, 0xd1u, 0xb3u, 0x87u }
};
static const GUID HUIYU_IID_IDXGIFactory6 = {
    0xc1b6694fu, 0xff09u, 0x44a9u, { 0xb0u, 0x3cu, 0x77u, 0x90u, 0x0au, 0x0au, 0x1du, 0x17u }
};
static const GUID HUIYU_IID_IDXGIAdapter1 = {
    0x29038f61u, 0x3839u, 0x4626u, { 0x91u, 0xfdu, 0x08u, 0x68u, 0x79u, 0x01u, 0x1au, 0x05u }
};
static const GUID HUIYU_IID_IDXGIAdapter3 = {
    0x645967a4u, 0x1392u, 0x4310u, { 0xa7u, 0x98u, 0x80u, 0x53u, 0xceu, 0x3eu, 0x93u, 0xfdu }
};

#define HUIYU_GIB_BYTES (1024ULL * 1024ULL * 1024ULL)
#define HUIYU_IGPU_DEDICATED_THRESHOLD (6ULL * HUIYU_GIB_BYTES)
#define HUIYU_IGPU_HOST_HEADROOM (2ULL * HUIYU_GIB_BYTES)

#define MAX_CACHED_DEVICES 8
#define DEVICE_NAME_CAP 96
#define DEVICE_PCI_CAP 32

typedef struct {
    int32_t initialized;
    int32_t cuda_ok;
    int32_t nvml_ok;
    int32_t cc_major;
    int32_t cc_minor;
    uint64_t total_vram;
    void *nvml_handle;
    char pci_bus_id[DEVICE_PCI_CAP];
    char name[DEVICE_NAME_CAP];
} CachedDeviceSlot;

typedef struct {
    int32_t initialized;
    int32_t dxgi_ok;
    int32_t is_igpu;
    uint32_t vendor_id;
    uint64_t dedicated;
    uint64_t shared;
    IDXGIAdapter3 *adapter3;
    char name[DEVICE_NAME_CAP];
    char luid_id[DEVICE_PCI_CAP];
} CachedDxgiSlot;

typedef struct {
    HMODULE cuda_lib;
    HMODULE nvml_lib;
    HMODULE dxgi_lib;
    int32_t cuda_ready;
    int32_t nvml_ready;
    int32_t dxgi_ready;
    int32_t driver_version;
    cuInit_fn cuInit;
    cuDriverGetVersion_fn cuDriverGetVersion;
    cuDeviceGet_fn cuDeviceGet;
    cuDeviceTotalMem_v2_fn cuDeviceTotalMem_v2;
    cuDeviceComputeCapability_fn cuDeviceComputeCapability;
    cuDeviceGetPCIBusId_fn cuDeviceGetPCIBusId;
    cuDeviceGetName_fn cuDeviceGetName;
    nvmlInit_v2_fn nvmlInit_v2;
    nvmlDeviceGetHandleByPciBusId_v2_fn nvmlDeviceGetHandleByPciBusId_v2;
    nvmlDeviceGetMemoryInfo_fn nvmlDeviceGetMemoryInfo;
    nvmlDeviceGetName_fn nvmlDeviceGetName;
    nvmlDeviceGetProcesses_v2_fn nvmlGetComputeProcsV2;
    nvmlDeviceGetProcesses_v1_fn nvmlGetComputeProcsV1;
    nvmlDeviceGetProcesses_v2_fn nvmlGetGraphicsProcsV2;
    nvmlDeviceGetProcesses_v1_fn nvmlGetGraphicsProcsV1;
    CreateDXGIFactory1_fn CreateDXGIFactory1;
    SRWLOCK slot_lock;
    CachedDeviceSlot slots[MAX_CACHED_DEVICES];
    CachedDxgiSlot dxgi_slots[MAX_CACHED_DEVICES];
} GpuDriverState;

static INIT_ONCE g_driver_once = INIT_ONCE_STATIC_INIT;
static GpuDriverState g_driver;

static BOOL CALLBACK init_gpu_drivers(PINIT_ONCE once, PVOID param, PVOID *ctx) {
    (void)once;
    (void)param;
    (void)ctx;
    memset(&g_driver, 0, sizeof(g_driver));
    InitializeSRWLock(&g_driver.slot_lock);

    HMODULE cuda = LoadLibraryExA("nvcuda.dll", NULL, LOAD_LIBRARY_SEARCH_SYSTEM32);
    if (cuda != NULL) {
        g_driver.cuda_lib = cuda;
        g_driver.cuInit = (cuInit_fn)(void *)GetProcAddress(cuda, "cuInit");
        g_driver.cuDriverGetVersion = (cuDriverGetVersion_fn)(void *)GetProcAddress(cuda, "cuDriverGetVersion");
        g_driver.cuDeviceGet = (cuDeviceGet_fn)(void *)GetProcAddress(cuda, "cuDeviceGet");
        g_driver.cuDeviceTotalMem_v2 = (cuDeviceTotalMem_v2_fn)(void *)GetProcAddress(cuda, "cuDeviceTotalMem_v2");
        g_driver.cuDeviceComputeCapability = (cuDeviceComputeCapability_fn)(void *)GetProcAddress(cuda, "cuDeviceComputeCapability");
        g_driver.cuDeviceGetPCIBusId = (cuDeviceGetPCIBusId_fn)(void *)GetProcAddress(cuda, "cuDeviceGetPCIBusId");
        g_driver.cuDeviceGetName = (cuDeviceGetName_fn)(void *)GetProcAddress(cuda, "cuDeviceGetName");
        if (g_driver.cuInit != NULL && g_driver.cuInit(0) == 0) {
            g_driver.cuda_ready = 1;
            int32_t ver = 0;
            if (g_driver.cuDriverGetVersion != NULL && g_driver.cuDriverGetVersion(&ver) == 0) {
                g_driver.driver_version = ver;
            }
        }
    }

    HMODULE nvml = LoadLibraryExA("nvml.dll", NULL, LOAD_LIBRARY_SEARCH_SYSTEM32);
    if (nvml != NULL) {
        g_driver.nvml_lib = nvml;
        g_driver.nvmlInit_v2 = (nvmlInit_v2_fn)(void *)GetProcAddress(nvml, "nvmlInit_v2");
        g_driver.nvmlDeviceGetHandleByPciBusId_v2 =
            (nvmlDeviceGetHandleByPciBusId_v2_fn)(void *)GetProcAddress(nvml, "nvmlDeviceGetHandleByPciBusId_v2");
        g_driver.nvmlDeviceGetMemoryInfo =
            (nvmlDeviceGetMemoryInfo_fn)(void *)GetProcAddress(nvml, "nvmlDeviceGetMemoryInfo");
        g_driver.nvmlDeviceGetName =
            (nvmlDeviceGetName_fn)(void *)GetProcAddress(nvml, "nvmlDeviceGetName");
        g_driver.nvmlGetComputeProcsV2 =
            (nvmlDeviceGetProcesses_v2_fn)(void *)GetProcAddress(nvml, "nvmlDeviceGetComputeRunningProcesses_v3");
        if (g_driver.nvmlGetComputeProcsV2 == NULL) {
            g_driver.nvmlGetComputeProcsV2 =
                (nvmlDeviceGetProcesses_v2_fn)(void *)GetProcAddress(nvml, "nvmlDeviceGetComputeRunningProcesses_v2");
        }
        g_driver.nvmlGetComputeProcsV1 =
            (nvmlDeviceGetProcesses_v1_fn)(void *)GetProcAddress(nvml, "nvmlDeviceGetComputeRunningProcesses");
        g_driver.nvmlGetGraphicsProcsV2 =
            (nvmlDeviceGetProcesses_v2_fn)(void *)GetProcAddress(nvml, "nvmlDeviceGetGraphicsRunningProcesses_v3");
        if (g_driver.nvmlGetGraphicsProcsV2 == NULL) {
            g_driver.nvmlGetGraphicsProcsV2 =
                (nvmlDeviceGetProcesses_v2_fn)(void *)GetProcAddress(nvml, "nvmlDeviceGetGraphicsRunningProcesses_v2");
        }
        g_driver.nvmlGetGraphicsProcsV1 =
            (nvmlDeviceGetProcesses_v1_fn)(void *)GetProcAddress(nvml, "nvmlDeviceGetGraphicsRunningProcesses");
        if (g_driver.nvmlInit_v2 != NULL && g_driver.nvmlInit_v2() == 0) {
            g_driver.nvml_ready = 1;
        }
    }

    HMODULE dxgi = LoadLibraryExW(L"dxgi.dll", NULL, LOAD_LIBRARY_SEARCH_SYSTEM32);
    if (dxgi != NULL) {
        g_driver.dxgi_lib = dxgi;
        g_driver.CreateDXGIFactory1 =
            (CreateDXGIFactory1_fn)(void *)GetProcAddress(dxgi, "CreateDXGIFactory1");
        if (g_driver.CreateDXGIFactory1 != NULL) {
            g_driver.dxgi_ready = 1;
        }
    }

    return TRUE;
}

static void ensure_drivers_loaded(void) {
    InitOnceExecuteOnce(&g_driver_once, init_gpu_drivers, NULL, NULL);
}

static int32_t populate_device_slot(int32_t ordinal, CachedDeviceSlot *slot) {
    memset(slot, 0, sizeof(*slot));
    slot->initialized = 1;
    if (!g_driver.cuda_ready || g_driver.cuDeviceGet == NULL || g_driver.cuDeviceTotalMem_v2 == NULL) {
        return 0;
    }

    int32_t dev = 0;
    size_t total_bytes = 0;
    if (g_driver.cuDeviceGet(&dev, ordinal) != 0 || g_driver.cuDeviceTotalMem_v2(&total_bytes, dev) != 0) {
        return 0;
    }

    slot->cuda_ok = 1;
    slot->total_vram = (uint64_t)total_bytes;

    if (g_driver.cuDeviceComputeCapability != NULL) {
        int32_t maj = 0;
        int32_t min = 0;
        if (g_driver.cuDeviceComputeCapability(&maj, &min, dev) == 0) {
            slot->cc_major = maj;
            slot->cc_minor = min;
        }
    }

    if (g_driver.cuDeviceGetName != NULL) {
        g_driver.cuDeviceGetName(slot->name, DEVICE_NAME_CAP - 1, dev);
        slot->name[DEVICE_NAME_CAP - 1] = '\0';
    }

    if (g_driver.cuDeviceGetPCIBusId != NULL &&
        g_driver.cuDeviceGetPCIBusId(slot->pci_bus_id, DEVICE_PCI_CAP - 1, dev) == 0) {
        slot->pci_bus_id[DEVICE_PCI_CAP - 1] = '\0';
        if (g_driver.nvml_ready &&
            g_driver.nvmlDeviceGetHandleByPciBusId_v2 != NULL &&
            g_driver.nvmlDeviceGetMemoryInfo != NULL) {
            void *handle = NULL;
            if (g_driver.nvmlDeviceGetHandleByPciBusId_v2(slot->pci_bus_id, &handle) == 0 && handle != NULL) {
                slot->nvml_handle = handle;
                slot->nvml_ok = 1;
                if (slot->name[0] == '\0' && g_driver.nvmlDeviceGetName != NULL) {
                    g_driver.nvmlDeviceGetName(handle, slot->name, DEVICE_NAME_CAP - 1);
                    slot->name[DEVICE_NAME_CAP - 1] = '\0';
                }
            }
        }
    }
    return 1;
}

static int32_t copy_cstr_bounded(const char *src, uint8_t *dst, int32_t cap) {
    if (dst == NULL || cap <= 0 || src == NULL) {
        return 0;
    }
    size_t n = strlen(src);
    if (n > (size_t)cap) {
        n = (size_t)cap;
    }
    if (n > 0) {
        memcpy(dst, src, n);
    }
    return (int32_t)n;
}

int32_t huiyu_gpu_host_memory(uint64_t *out3) {
    if (out3 == NULL) {
        return -1;
    }
    MEMORYSTATUSEX st;
    memset(&st, 0, sizeof(st));
    st.dwLength = (DWORD)sizeof(st);
    if (!GlobalMemoryStatusEx(&st)) {
        out3[0] = 0;
        out3[1] = 0;
        out3[2] = 0;
        return -1;
    }
    out3[0] = (uint64_t)st.ullTotalPhys;
    out3[1] = (uint64_t)st.ullAvailPhys;
    out3[2] = (uint64_t)st.ullAvailPageFile;
    return 0;
}

static int32_t read_live_nvml_memory(int32_t ordinal, CachedDeviceSlot *out_slot, NvmlMemory *out_mem) {
    ensure_drivers_loaded();
    memset(out_mem, 0, sizeof(*out_mem));
    if (ordinal < 0) {
        memset(out_slot, 0, sizeof(*out_slot));
        return -1;
    }

    CachedDeviceSlot local;
    memset(&local, 0, sizeof(local));

    if (ordinal < MAX_CACHED_DEVICES) {
        AcquireSRWLockShared(&g_driver.slot_lock);
        if (g_driver.slots[ordinal].initialized) {
            local = g_driver.slots[ordinal];
        }
        ReleaseSRWLockShared(&g_driver.slot_lock);

        if (!local.initialized) {
            AcquireSRWLockExclusive(&g_driver.slot_lock);
            if (!g_driver.slots[ordinal].initialized) {
                populate_device_slot(ordinal, &g_driver.slots[ordinal]);
            }
            local = g_driver.slots[ordinal];
            ReleaseSRWLockExclusive(&g_driver.slot_lock);
        }
    } else {
        populate_device_slot(ordinal, &local);
    }

    if (!local.cuda_ok) {
        *out_slot = local;
        return -1;
    }

    if (local.nvml_ok && local.nvml_handle != NULL && g_driver.nvmlDeviceGetMemoryInfo != NULL) {
        NvmlMemory mem;
        memset(&mem, 0, sizeof(mem));
        int32_t rc = g_driver.nvmlDeviceGetMemoryInfo(local.nvml_handle, &mem);
        if (rc != 0 && ordinal < MAX_CACHED_DEVICES) {
            // Re-resolve once in case of TDR/driver reset.
            AcquireSRWLockExclusive(&g_driver.slot_lock);
            populate_device_slot(ordinal, &g_driver.slots[ordinal]);
            local = g_driver.slots[ordinal];
            ReleaseSRWLockExclusive(&g_driver.slot_lock);
            if (local.nvml_ok && local.nvml_handle != NULL) {
                rc = g_driver.nvmlDeviceGetMemoryInfo(local.nvml_handle, &mem);
            }
        }
        if (rc == 0 && mem.total > 0 && mem.free <= mem.total) {
            *out_mem = mem;
        } else {
            local.nvml_ok = 0;
        }
    }

    *out_slot = local;
    return 0;
}

// Writes:
//   out_u64_4: [total_vram, free_vram, used_vram, flags]
//     flags bit 0 = cuda_ok, bit 1 = nvml_ok (free/used valid), bit 2 = compressed_driver (>= 12080)
//   out_i32_5: [driver_version, cc_major, cc_minor, name_len, pci_len]
int32_t huiyu_gpu_cuda_probe(
    int32_t ordinal,
    uint64_t *out_u64_4,
    int32_t *out_i32_5,
    uint8_t *name_buf,
    int32_t name_cap,
    uint8_t *pci_buf,
    int32_t pci_cap
) {
    if (out_u64_4 == NULL || out_i32_5 == NULL) {
        return -1;
    }
    memset(out_u64_4, 0, sizeof(uint64_t) * 4);
    memset(out_i32_5, 0, sizeof(int32_t) * 5);

    CachedDeviceSlot slot;
    NvmlMemory mem;
    if (read_live_nvml_memory(ordinal, &slot, &mem) != 0) {
        return -1;
    }

    uint64_t flags = 0;
    if (slot.cuda_ok) {
        flags |= 1ULL;
    }
    if (slot.nvml_ok && mem.total > 0) {
        flags |= 2ULL;
    }
    if (g_driver.driver_version >= 12080) {
        flags |= 4ULL;
    }

    out_u64_4[0] = slot.total_vram;
    out_u64_4[1] = (flags & 2ULL) ? mem.free : 0ULL;
    out_u64_4[2] = (flags & 2ULL) ? mem.used : 0ULL;
    out_u64_4[3] = flags;

    out_i32_5[0] = g_driver.driver_version;
    out_i32_5[1] = slot.cc_major;
    out_i32_5[2] = slot.cc_minor;
    out_i32_5[3] = copy_cstr_bounded(slot.name, name_buf, name_cap);
    out_i32_5[4] = copy_cstr_bounded(slot.pci_bus_id, pci_buf, pci_cap);
    return 0;
}

// Fast-path live free VRAM sample matching `runtime-rs` `cuda_free_bytes`.
// Returns 0 on success (out2 = [total_vram, free_vram]), -1 if unavailable.
int32_t huiyu_gpu_cuda_free_vram(int32_t ordinal, uint64_t *out2) {
    if (out2 == NULL) {
        return -1;
    }
    out2[0] = 0;
    out2[1] = 0;
    CachedDeviceSlot slot;
    NvmlMemory mem;
    if (read_live_nvml_memory(ordinal, &slot, &mem) != 0 || !slot.nvml_ok || mem.total == 0) {
        return -1;
    }
    out2[0] = slot.total_vram;
    out2[1] = mem.free;
    return 0;
}

static uint64_t scan_nvml_process_vram(
    void *handle,
    uint32_t target_pid,
    uint64_t total_vram,
    nvmlDeviceGetProcesses_v2_fn fn_v2,
    nvmlDeviceGetProcesses_v1_fn fn_v1
) {
    uint64_t best = 0ULL;
    if (fn_v2 != NULL) {
        NvmlProcessInfoV2 infos[128];
        uint32_t count = 128;
        int32_t rc = fn_v2(handle, &count, infos);
        if (rc == 0 || rc == 7) {
            uint32_t n = count < 128 ? count : 128;
            for (uint32_t i = 0; i < n; ++i) {
                uint64_t u = infos[i].used_gpu_memory;
                if (infos[i].pid == target_pid && u > 0ULL && u != ~0ULL && u <= total_vram && u > best) {
                    best = u;
                }
            }
        }
        return best;
    }
    if (fn_v1 != NULL) {
        NvmlProcessInfoV1 infos[128];
        uint32_t count = 128;
        int32_t rc = fn_v1(handle, &count, infos);
        if (rc == 0 || rc == 7) {
            uint32_t n = count < 128 ? count : 128;
            for (uint32_t i = 0; i < n; ++i) {
                uint64_t u = infos[i].used_gpu_memory;
                if (infos[i].pid == target_pid && u > 0ULL && u != ~0ULL && u <= total_vram && u > best) {
                    best = u;
                }
            }
        }
    }
    return best;
}

// Queries live NVML GPU memory used by a specific process PID (e.g. resident `--sd-worker`).
// Returns 0 with exact bytes on success, -1 if unavailable or NVML reports NOT_AVAILABLE.
int32_t huiyu_gpu_cuda_process_vram(int32_t ordinal, uint32_t pid, uint64_t *out_bytes) {
    if (out_bytes == NULL || pid == 0) {
        return -1;
    }
    *out_bytes = 0ULL;
    CachedDeviceSlot slot;
    NvmlMemory mem;
    if (read_live_nvml_memory(ordinal, &slot, &mem) != 0 || !slot.nvml_ok || slot.nvml_handle == NULL || mem.total == 0) {
        return -1;
    }
    uint64_t c_bytes = scan_nvml_process_vram(
        slot.nvml_handle, pid, mem.total, g_driver.nvmlGetComputeProcsV2, g_driver.nvmlGetComputeProcsV1
    );
    uint64_t g_bytes = scan_nvml_process_vram(
        slot.nvml_handle, pid, mem.total, g_driver.nvmlGetGraphicsProcsV2, g_driver.nvmlGetGraphicsProcsV1
    );
    uint64_t best = c_bytes > g_bytes ? c_bytes : g_bytes;
    if (best == 0ULL) {
        return -1;
    }
    *out_bytes = best;
    return 0;
}

typedef struct {
    uint64_t total_vram;
    uint64_t free_vram;
    uint64_t used_vram;
    int32_t budget_ok;
    int32_t is_igpu;
    uint32_t vendor_id;
    char name[DEVICE_NAME_CAP];
    char luid_id[DEVICE_PCI_CAP];
} DxgiProbeResult;

static void release_dxgi_slot_locked(CachedDxgiSlot *slot) {
    if (slot->adapter3 != NULL) {
        IDXGIAdapter3_Release(slot->adapter3);
        slot->adapter3 = NULL;
    }
    memset(slot, 0, sizeof(*slot));
}

static int32_t populate_dxgi_slot_locked(int32_t ordinal, CachedDxgiSlot *slot) {
    release_dxgi_slot_locked(slot);
    slot->initialized = 1;
    if (!g_driver.dxgi_ready || g_driver.CreateDXGIFactory1 == NULL) {
        return 0;
    }

    IDXGIFactory1 *factory1 = NULL;
    if (FAILED(g_driver.CreateDXGIFactory1(&HUIYU_IID_IDXGIFactory1, (void **)&factory1)) || factory1 == NULL) {
        return 0;
    }

    IDXGIFactory6 *factory6 = NULL;
    if (FAILED(IDXGIFactory1_QueryInterface(factory1, &HUIYU_IID_IDXGIFactory6, (void **)&factory6))) {
        factory6 = NULL;
    }

    IDXGIAdapter1 *matched = NULL;
    DXGI_ADAPTER_DESC1 matched_desc;
    memset(&matched_desc, 0, sizeof(matched_desc));

    uint32_t hw_idx = 0;
    for (UINT idx = 0; ; ++idx) {
        IDXGIAdapter1 *cand = NULL;
        HRESULT hr;
        if (factory6 != NULL) {
            hr = IDXGIFactory6_EnumAdapterByGpuPreference(
                factory6,
                idx,
                DXGI_GPU_PREFERENCE_HIGH_PERFORMANCE,
                &HUIYU_IID_IDXGIAdapter1,
                (void **)&cand
            );
        } else {
            hr = IDXGIFactory1_EnumAdapters1(factory1, idx, &cand);
        }
        if (FAILED(hr) || cand == NULL) {
            break;
        }

        DXGI_ADAPTER_DESC1 desc;
        memset(&desc, 0, sizeof(desc));
        if (SUCCEEDED(IDXGIAdapter1_GetDesc1(cand, &desc))) {
            int is_sw = (desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE) != 0;
            int has_mem = (desc.DedicatedVideoMemory > 0 || desc.SharedSystemMemory > 0);
            if (!is_sw && has_mem) {
                if (hw_idx == (uint32_t)ordinal) {
                    matched = cand;
                    matched_desc = desc;
                    break;
                }
                hw_idx++;
            }
        }
        IDXGIAdapter1_Release(cand);
    }

    if (matched == NULL) {
        if (factory6 != NULL) IDXGIFactory6_Release(factory6);
        IDXGIFactory1_Release(factory1);
        return 0;
    }

    int wlen = WideCharToMultiByte(
        CP_UTF8, 0, matched_desc.Description, -1,
        slot->name, DEVICE_NAME_CAP - 1, NULL, NULL
    );
    if (wlen <= 0) {
        slot->name[0] = '\0';
    } else {
        slot->name[DEVICE_NAME_CAP - 1] = '\0';
    }

    slot->vendor_id = (uint32_t)matched_desc.VendorId;
    snprintf(
        slot->luid_id, DEVICE_PCI_CAP, "luid:%08lx-%08lx:%04x",
        (unsigned long)(uint32_t)matched_desc.AdapterLuid.HighPart,
        (unsigned long)(uint32_t)matched_desc.AdapterLuid.LowPart,
        (unsigned int)(matched_desc.VendorId & 0xFFFFu)
    );
    slot->luid_id[DEVICE_PCI_CAP - 1] = '\0';

    slot->dedicated = (uint64_t)matched_desc.DedicatedVideoMemory;
    slot->shared = (uint64_t)matched_desc.SharedSystemMemory;
    slot->is_igpu = (slot->dedicated < HUIYU_IGPU_DEDICATED_THRESHOLD && slot->shared > slot->dedicated) ? 1 : 0;

    IDXGIAdapter3 *adapter3 = NULL;
    if (SUCCEEDED(IDXGIAdapter1_QueryInterface(matched, &HUIYU_IID_IDXGIAdapter3, (void **)&adapter3)) && adapter3 != NULL) {
        slot->adapter3 = adapter3;
    }
    slot->dxgi_ok = 1;

    IDXGIAdapter1_Release(matched);
    if (factory6 != NULL) IDXGIFactory6_Release(factory6);
    IDXGIFactory1_Release(factory1);
    return 1;
}

static int32_t probe_dxgi_hardware_adapter(int32_t ordinal, DxgiProbeResult *out) {
    ensure_drivers_loaded();
    if (out == NULL || ordinal < 0) {
        return -1;
    }
    memset(out, 0, sizeof(*out));
    if (!g_driver.dxgi_ready || g_driver.CreateDXGIFactory1 == NULL) {
        return -1;
    }

    CachedDxgiSlot local;
    memset(&local, 0, sizeof(local));
    int own_adapter_ref = 0;

    if (ordinal < MAX_CACHED_DEVICES) {
        AcquireSRWLockShared(&g_driver.slot_lock);
        if (g_driver.dxgi_slots[ordinal].initialized) {
            local = g_driver.dxgi_slots[ordinal];
            if (local.adapter3 != NULL) {
                IDXGIAdapter3_AddRef(local.adapter3);
                own_adapter_ref = 1;
            }
        }
        ReleaseSRWLockShared(&g_driver.slot_lock);

        if (!local.initialized) {
            AcquireSRWLockExclusive(&g_driver.slot_lock);
            if (!g_driver.dxgi_slots[ordinal].initialized) {
                populate_dxgi_slot_locked(ordinal, &g_driver.dxgi_slots[ordinal]);
            }
            local = g_driver.dxgi_slots[ordinal];
            if (local.adapter3 != NULL) {
                IDXGIAdapter3_AddRef(local.adapter3);
                own_adapter_ref = 1;
            }
            ReleaseSRWLockExclusive(&g_driver.slot_lock);
        }
    } else {
        populate_dxgi_slot_locked(ordinal, &local);
        own_adapter_ref = (local.adapter3 != NULL);
    }

    if (!local.dxgi_ok) {
        if (own_adapter_ref && local.adapter3 != NULL) IDXGIAdapter3_Release(local.adapter3);
        return -1;
    }

    memcpy(out->name, local.name, DEVICE_NAME_CAP);
    memcpy(out->luid_id, local.luid_id, DEVICE_PCI_CAP);
    out->vendor_id = local.vendor_id;
    out->is_igpu = local.is_igpu;

    int32_t local_ok = 0;
    int32_t nonlocal_ok = 0;
    DXGI_QUERY_VIDEO_MEMORY_INFO local_info;
    DXGI_QUERY_VIDEO_MEMORY_INFO nonlocal_info;
    memset(&local_info, 0, sizeof(local_info));
    memset(&nonlocal_info, 0, sizeof(nonlocal_info));

    if (local.adapter3 != NULL) {
        HRESULT hr = IDXGIAdapter3_QueryVideoMemoryInfo(local.adapter3, 0, DXGI_MEMORY_SEGMENT_GROUP_LOCAL, &local_info);
        if (FAILED(hr) && ordinal < MAX_CACHED_DEVICES) {
            // Re-resolve once in case of TDR / driver reset / display topology change.
            if (own_adapter_ref) {
                IDXGIAdapter3_Release(local.adapter3);
                local.adapter3 = NULL;
                own_adapter_ref = 0;
            }
            AcquireSRWLockExclusive(&g_driver.slot_lock);
            populate_dxgi_slot_locked(ordinal, &g_driver.dxgi_slots[ordinal]);
            local = g_driver.dxgi_slots[ordinal];
            if (local.adapter3 != NULL) {
                IDXGIAdapter3_AddRef(local.adapter3);
                own_adapter_ref = 1;
            }
            ReleaseSRWLockExclusive(&g_driver.slot_lock);
            if (local.dxgi_ok) {
                memcpy(out->name, local.name, DEVICE_NAME_CAP);
                memcpy(out->luid_id, local.luid_id, DEVICE_PCI_CAP);
                out->vendor_id = local.vendor_id;
                out->is_igpu = local.is_igpu;
                if (local.adapter3 != NULL) {
                    hr = IDXGIAdapter3_QueryVideoMemoryInfo(local.adapter3, 0, DXGI_MEMORY_SEGMENT_GROUP_LOCAL, &local_info);
                }
            }
        }
        if (SUCCEEDED(hr)) {
            local_ok = 1;
        }
        if (local.is_igpu && local.adapter3 != NULL &&
            SUCCEEDED(IDXGIAdapter3_QueryVideoMemoryInfo(local.adapter3, 0, DXGI_MEMORY_SEGMENT_GROUP_NON_LOCAL, &nonlocal_info))) {
            nonlocal_ok = 1;
        }
    }

    if (own_adapter_ref && local.adapter3 != NULL) {
        IDXGIAdapter3_Release(local.adapter3);
    }

    uint64_t dedicated = local.dedicated;
    uint64_t shared = local.shared;
    int32_t is_igpu = local.is_igpu;

    if (is_igpu) {
        uint64_t local_budget = (local_ok && local_info.Budget > 0) ? (uint64_t)local_info.Budget : dedicated;
        uint64_t local_usage = local_ok ? (uint64_t)local_info.CurrentUsage : 0ULL;
        uint64_t nonlocal_budget = (nonlocal_ok && nonlocal_info.Budget > 0) ? (uint64_t)nonlocal_info.Budget : shared;
        uint64_t nonlocal_usage = nonlocal_ok ? (uint64_t)nonlocal_info.CurrentUsage : 0ULL;

        uint64_t total_budget = local_budget + nonlocal_budget;
        uint64_t total_usage = local_usage + nonlocal_usage;
        uint64_t raw_free = (total_budget > total_usage) ? (total_budget - total_usage) : 0ULL;

        // Cap unified-memory iGPU total and free budgets against live host RAM/commit
        // minus 2 GiB headroom so Windows and desktop apps are never starved.
        MEMORYSTATUSEX mst;
        memset(&mst, 0, sizeof(mst));
        mst.dwLength = (DWORD)sizeof(mst);
        int32_t host_ok = GlobalMemoryStatusEx(&mst) ? 1 : 0;
        if (host_ok) {
            uint64_t host_total = (uint64_t)mst.ullTotalPhys;
            uint64_t host_total_cap = (host_total > HUIYU_IGPU_HOST_HEADROOM)
                ? (host_total - HUIYU_IGPU_HOST_HEADROOM)
                : 0ULL;
            if (host_total_cap > 0 && total_budget > host_total_cap) {
                total_budget = host_total_cap;
            }
            uint64_t avail_phys = (uint64_t)mst.ullAvailPhys;
            uint64_t avail_page = (uint64_t)mst.ullAvailPageFile;
            uint64_t host_avail = (avail_phys < avail_page) ? avail_phys : avail_page;
            uint64_t host_free_cap = (host_avail > HUIYU_IGPU_HOST_HEADROOM)
                ? (host_avail - HUIYU_IGPU_HOST_HEADROOM)
                : 0ULL;
            if (raw_free > host_free_cap) {
                raw_free = host_free_cap;
            }
        }
        if (raw_free > total_budget) {
            raw_free = total_budget;
        }
        out->total_vram = total_budget;
        if (local_ok || nonlocal_ok || host_ok) {
            out->budget_ok = 1;
            out->free_vram = raw_free;
            out->used_vram = (total_budget > raw_free) ? (total_budget - raw_free) : 0ULL;
        }
    } else {
        uint64_t total = dedicated;
        if (local_ok && (uint64_t)local_info.Budget > total) {
            total = (uint64_t)local_info.Budget;
        }
        out->total_vram = total;
        if (local_ok && local_info.Budget > 0) {
            uint64_t b = (uint64_t)local_info.Budget;
            uint64_t u = (uint64_t)local_info.CurrentUsage;
            uint64_t f = (b > u) ? (b - u) : 0ULL;
            if (f > total) {
                f = total;
            }
            out->budget_ok = 1;
            out->free_vram = f;
            out->used_vram = (total > f) ? (total - f) : 0ULL;
        }
    }

    return (out->total_vram > 0) ? 0 : -1;
}

// Writes (symmetric with huiyu_gpu_cuda_probe):
//   out_u64_4: [total_vram, free_vram, used_vram, flags]
//     flags bit 1 = live free/used budget valid, bit 3 = vulkan/dxgi ok, bit 4 = unified iGPU
//   out_i32_5: [vendor_id, is_igpu, 0, name_len, luid_len]
int32_t huiyu_gpu_vulkan_probe(
    int32_t ordinal,
    uint64_t *out_u64_4,
    int32_t *out_i32_5,
    uint8_t *name_buf,
    int32_t name_cap,
    uint8_t *pci_buf,
    int32_t pci_cap
) {
    if (out_u64_4 == NULL || out_i32_5 == NULL) {
        return -1;
    }
    memset(out_u64_4, 0, sizeof(uint64_t) * 4);
    memset(out_i32_5, 0, sizeof(int32_t) * 5);

    DxgiProbeResult res;
    if (probe_dxgi_hardware_adapter(ordinal, &res) != 0) {
        return -1;
    }

    uint64_t flags = 8ULL; // FLAG_VULKAN_OK
    if (res.budget_ok) {
        flags |= 2ULL; // FLAG_NVML_OK (live free/used valid)
    }
    if (res.is_igpu) {
        flags |= 16ULL; // FLAG_IGPU_UNIFIED
    }

    out_u64_4[0] = res.total_vram;
    out_u64_4[1] = res.budget_ok ? res.free_vram : 0ULL;
    out_u64_4[2] = res.budget_ok ? res.used_vram : 0ULL;
    out_u64_4[3] = flags;

    out_i32_5[0] = (int32_t)res.vendor_id;
    out_i32_5[1] = res.is_igpu;
    out_i32_5[2] = 0;
    out_i32_5[3] = copy_cstr_bounded(res.name, name_buf, name_cap);
    out_i32_5[4] = copy_cstr_bounded(res.luid_id, pci_buf, pci_cap);
    return 0;
}

// Fast-path live DXGI/Vulkan free memory sample.
// Returns 0 on success (out2 = [total_vram, free_vram]), -1 if unavailable.
int32_t huiyu_gpu_vulkan_free_vram(int32_t ordinal, uint64_t *out2) {
    if (out2 == NULL) {
        return -1;
    }
    out2[0] = 0;
    out2[1] = 0;
    DxgiProbeResult res;
    if (probe_dxgi_hardware_adapter(ordinal, &res) != 0 || !res.budget_ok || res.total_vram == 0) {
        return -1;
    }
    out2[0] = res.total_vram;
    out2[1] = res.free_vram;
    return 0;
}

// --- Linear VramLease native accounting (zero leak proof) ---

static volatile LONG64 g_lease_next_id = 0;
static volatile LONG64 g_lease_active = 0;
static volatile LONG64 g_lease_reserved_bytes = 0;
static volatile LONG64 g_lease_acquired_total = 0;
static volatile LONG64 g_lease_released_total = 0;

int32_t huiyu_gpu_lease_acquire(uint64_t reserved_bytes, uint32_t consumer_tag, uint64_t *out_id) {
    (void)consumer_tag;
    if (out_id == NULL) {
        return -1;
    }
    LONG64 id = InterlockedIncrement64(&g_lease_next_id);
    InterlockedIncrement64(&g_lease_active);
    InterlockedAdd64(&g_lease_reserved_bytes, (LONG64)reserved_bytes);
    InterlockedIncrement64(&g_lease_acquired_total);
    *out_id = (uint64_t)id;
    return 0;
}

int32_t huiyu_gpu_lease_release(uint64_t lease_id, uint64_t reserved_bytes) {
    if (lease_id == 0) {
        return -1;
    }
    InterlockedDecrement64(&g_lease_active);
    InterlockedAdd64(&g_lease_reserved_bytes, -(LONG64)reserved_bytes);
    InterlockedIncrement64(&g_lease_released_total);
    return 0;
}

int32_t huiyu_gpu_lease_stats(uint64_t *out4) {
    if (out4 == NULL) {
        return -1;
    }
    LONG64 active = InterlockedCompareExchange64(&g_lease_active, 0, 0);
    LONG64 reserved = InterlockedCompareExchange64(&g_lease_reserved_bytes, 0, 0);
    LONG64 acquired = InterlockedCompareExchange64(&g_lease_acquired_total, 0, 0);
    LONG64 released = InterlockedCompareExchange64(&g_lease_released_total, 0, 0);
    out4[0] = active > 0 ? (uint64_t)active : 0ULL;
    out4[1] = reserved > 0 ? (uint64_t)reserved : 0ULL;
    out4[2] = acquired > 0 ? (uint64_t)acquired : 0ULL;
    out4[3] = released > 0 ? (uint64_t)released : 0ULL;
    return 0;
}

// --- Native interruptible worker thread + atomic cancel (no C->Blood callback) ---

#define JOB_STATE_RUNNING 0
#define JOB_STATE_COMPLETED 1
#define JOB_STATE_CANCELLED 2

typedef struct {
    volatile LONG state;
    volatile LONG cancel_requested;
    volatile LONG current_step;
    uint32_t total_steps;
    uint32_t step_ms;
    int32_t cuda_ordinal;
    LARGE_INTEGER qpc_freq;
    LARGE_INTEGER start_qpc;
    volatile LONG64 finish_qpc;
    volatile LONG64 cancel_req_qpc;
    volatile LONG64 cancel_ack_qpc;
    volatile LONG64 vram_free_start;
    volatile LONG64 vram_free_last;
    HANDLE wake_event;
    HANDLE thread_handle;
} HuiyuGpuJob;

static uint64_t sample_free_vram_u64(int32_t ordinal) {
    uint64_t pair[2] = {0, 0};
    if (huiyu_gpu_cuda_free_vram(ordinal, pair) == 0) {
        return pair[1];
    }
    if (huiyu_gpu_vulkan_free_vram(ordinal, pair) == 0) {
        return pair[1];
    }
    return 0;
}

static DWORD WINAPI gpu_job_worker_proc(LPVOID arg) {
    HuiyuGpuJob *job = (HuiyuGpuJob *)arg;
    uint64_t initial_free = sample_free_vram_u64(job->cuda_ordinal);
    InterlockedExchange64(&job->vram_free_start, (LONG64)initial_free);
    InterlockedExchange64(&job->vram_free_last, (LONG64)initial_free);

    for (uint32_t step = 0; step < job->total_steps; ++step) {
        if (InterlockedCompareExchange(&job->cancel_requested, 0, 0) != 0) {
            LARGE_INTEGER now;
            QueryPerformanceCounter(&now);
            InterlockedCompareExchange64(&job->cancel_ack_qpc, now.QuadPart, 0);
            uint64_t end_free = sample_free_vram_u64(job->cuda_ordinal);
            InterlockedExchange64(&job->vram_free_last, (LONG64)end_free);
            InterlockedExchange64(&job->finish_qpc, now.QuadPart);
            InterlockedExchange(&job->state, JOB_STATE_CANCELLED);
            return 0;
        }

        if (job->step_ms > 0) {
            DWORD wait_rc = WaitForSingleObject(job->wake_event, (DWORD)job->step_ms);
            if (wait_rc == WAIT_OBJECT_0 || InterlockedCompareExchange(&job->cancel_requested, 0, 0) != 0) {
                LARGE_INTEGER now;
                QueryPerformanceCounter(&now);
                InterlockedCompareExchange64(&job->cancel_ack_qpc, now.QuadPart, 0);
                uint64_t end_free = sample_free_vram_u64(job->cuda_ordinal);
                InterlockedExchange64(&job->vram_free_last, (LONG64)end_free);
                InterlockedExchange64(&job->finish_qpc, now.QuadPart);
                InterlockedExchange(&job->state, JOB_STATE_CANCELLED);
                return 0;
            }
        }

        InterlockedExchange(&job->current_step, (LONG)(step + 1));
        if (job->step_ms >= 5) {
            uint64_t cur_free = sample_free_vram_u64(job->cuda_ordinal);
            InterlockedExchange64(&job->vram_free_last, (LONG64)cur_free);
        }
    }

    uint64_t end_free = sample_free_vram_u64(job->cuda_ordinal);
    InterlockedExchange64(&job->vram_free_last, (LONG64)end_free);
    LARGE_INTEGER done_qpc;
    QueryPerformanceCounter(&done_qpc);
    InterlockedExchange64(&job->finish_qpc, done_qpc.QuadPart);
    InterlockedExchange(&job->state, JOB_STATE_COMPLETED);
    return 0;
}

int32_t huiyu_gpu_job_start(uint32_t total_steps, uint32_t step_ms, int32_t cuda_ordinal, uint64_t *out_handle) {
    if (out_handle == NULL || total_steps == 0) {
        return -1;
    }
    *out_handle = 0;

    HuiyuGpuJob *job = (HuiyuGpuJob *)calloc(1, sizeof(HuiyuGpuJob));
    if (job == NULL) {
        return -2;
    }
    job->state = JOB_STATE_RUNNING;
    job->total_steps = total_steps;
    job->step_ms = step_ms;
    job->cuda_ordinal = cuda_ordinal;
    QueryPerformanceFrequency(&job->qpc_freq);
    QueryPerformanceCounter(&job->start_qpc);

    job->wake_event = CreateEventA(NULL, TRUE, FALSE, NULL);
    if (job->wake_event == NULL) {
        free(job);
        return -3;
    }

    job->thread_handle = CreateThread(NULL, 0, gpu_job_worker_proc, job, 0, NULL);
    if (job->thread_handle == NULL) {
        CloseHandle(job->wake_event);
        free(job);
        return -4;
    }

    *out_handle = (uint64_t)(uintptr_t)job;
    return 0;
}

int32_t huiyu_gpu_job_cancel(uint64_t handle) {
    if (handle == 0) {
        return -1;
    }
    HuiyuGpuJob *job = (HuiyuGpuJob *)(uintptr_t)handle;
    LARGE_INTEGER now;
    QueryPerformanceCounter(&now);
    InterlockedCompareExchange64(&job->cancel_req_qpc, now.QuadPart, 0);
    InterlockedExchange(&job->cancel_requested, 1);
    SetEvent(job->wake_event);
    return 0;
}

// Writes out8:
//   [0] state (0=Running, 1=Completed, 2=Cancelled)
//   [1] current_step
//   [2] total_steps
//   [3] cancel_requested (0/1)
//   [4] elapsed_us
//   [5] cancel_latency_us (0 if not yet acknowledged)
//   [6] vram_free_start
//   [7] vram_free_last
int32_t huiyu_gpu_job_poll(uint64_t handle, uint64_t *out8) {
    if (handle == 0 || out8 == NULL) {
        return -1;
    }
    HuiyuGpuJob *job = (HuiyuGpuJob *)(uintptr_t)handle;
    LONG state = InterlockedCompareExchange(&job->state, 0, 0);
    LONG step = InterlockedCompareExchange(&job->current_step, 0, 0);
    LONG cancel_req = InterlockedCompareExchange(&job->cancel_requested, 0, 0);
    LONG64 fin = InterlockedCompareExchange64(&job->finish_qpc, 0, 0);
    LONG64 req_qpc = InterlockedCompareExchange64(&job->cancel_req_qpc, 0, 0);
    LONG64 ack_qpc = InterlockedCompareExchange64(&job->cancel_ack_qpc, 0, 0);
    LONG64 free_start = InterlockedCompareExchange64(&job->vram_free_start, 0, 0);
    LONG64 free_last = InterlockedCompareExchange64(&job->vram_free_last, 0, 0);

    LARGE_INTEGER end_qpc;
    if (fin > 0) {
        end_qpc.QuadPart = fin;
    } else {
        QueryPerformanceCounter(&end_qpc);
    }

    uint64_t freq = job->qpc_freq.QuadPart > 0 ? (uint64_t)job->qpc_freq.QuadPart : 1ULL;
    uint64_t elapsed_us = 0;
    if (end_qpc.QuadPart >= job->start_qpc.QuadPart) {
        elapsed_us = ((uint64_t)(end_qpc.QuadPart - job->start_qpc.QuadPart) * 1000000ULL) / freq;
    }

    uint64_t cancel_latency_us = 0;
    if (req_qpc > 0 && ack_qpc >= req_qpc) {
        cancel_latency_us = ((uint64_t)(ack_qpc - req_qpc) * 1000000ULL) / freq;
    }

    out8[0] = (uint64_t)(state >= 0 ? state : 0);
    out8[1] = (uint64_t)(step >= 0 ? step : 0);
    out8[2] = (uint64_t)job->total_steps;
    out8[3] = (uint64_t)(cancel_req != 0 ? 1 : 0);
    out8[4] = elapsed_us;
    out8[5] = cancel_latency_us;
    out8[6] = free_start > 0 ? (uint64_t)free_start : 0ULL;
    out8[7] = free_last > 0 ? (uint64_t)free_last : 0ULL;
    return 0;
}

int32_t huiyu_gpu_job_wait(uint64_t handle, uint32_t timeout_ms) {
    if (handle == 0) {
        return -1;
    }
    HuiyuGpuJob *job = (HuiyuGpuJob *)(uintptr_t)handle;
    if (job->thread_handle == NULL) {
        return 0;
    }
    DWORD rc = WaitForSingleObject(job->thread_handle, (DWORD)timeout_ms);
    if (rc == WAIT_OBJECT_0) {
        return 0;
    }
    if (rc == WAIT_TIMEOUT) {
        return 1;
    }
    return -1;
}

int32_t huiyu_gpu_job_close(uint64_t handle) {
    if (handle == 0) {
        return 0;
    }
    HuiyuGpuJob *job = (HuiyuGpuJob *)(uintptr_t)handle;
    InterlockedExchange(&job->cancel_requested, 1);
    if (job->wake_event != NULL) {
        SetEvent(job->wake_event);
    }
    if (job->thread_handle != NULL) {
        WaitForSingleObject(job->thread_handle, INFINITE);
        CloseHandle(job->thread_handle);
        job->thread_handle = NULL;
    }
    if (job->wake_event != NULL) {
        CloseHandle(job->wake_event);
        job->wake_event = NULL;
    }
    free(job);
    return 0;
}

// --- Native Win32 GDI Screen Sources & Frame Capture (dynamic user32/gdi32, zero extra libs) ---

typedef BOOL (WINAPI *PFN_EnumDisplayMonitors)(HDC, LPCRECT, MONITORENUMPROC, LPARAM);
typedef BOOL (WINAPI *PFN_GetMonitorInfoW)(HMONITOR, LPMONITORINFO);
typedef BOOL (WINAPI *PFN_EnumWindows)(WNDENUMPROC, LPARAM);
typedef BOOL (WINAPI *PFN_IsWindowVisible)(HWND);
typedef BOOL (WINAPI *PFN_IsIconic)(HWND);
typedef LONG (WINAPI *PFN_GetWindowLongW)(HWND, int);
typedef int  (WINAPI *PFN_GetWindowTextW)(HWND, LPWSTR, int);
typedef BOOL (WINAPI *PFN_GetWindowRect)(HWND, LPRECT);
typedef DWORD (WINAPI *PFN_GetWindowThreadProcessId)(HWND, LPDWORD);
typedef HWND (WINAPI *PFN_GetForegroundWindow)(void);
typedef HDC  (WINAPI *PFN_GetDC)(HWND);
typedef int  (WINAPI *PFN_ReleaseDC)(HWND, HDC);
typedef BOOL (WINAPI *PFN_PrintWindow)(HWND, HDC, UINT);
typedef HDC  (WINAPI *PFN_CreateCompatibleDC)(HDC);
typedef BOOL (WINAPI *PFN_DeleteDC)(HDC);
typedef HBITMAP (WINAPI *PFN_CreateCompatibleBitmap)(HDC, int, int);
typedef HGDIOBJ (WINAPI *PFN_SelectObject)(HDC, HGDIOBJ);
typedef BOOL (WINAPI *PFN_DeleteObject)(HGDIOBJ);
typedef BOOL (WINAPI *PFN_BitBlt)(HDC, int, int, int, int, HDC, int, int, DWORD);
typedef int  (WINAPI *PFN_GetDIBits)(HDC, HBITMAP, UINT, UINT, LPVOID, LPBITMAPINFO, UINT);

typedef struct {
    int ready;
    PFN_EnumDisplayMonitors pEnumDisplayMonitors;
    PFN_GetMonitorInfoW pGetMonitorInfoW;
    PFN_EnumWindows pEnumWindows;
    PFN_IsWindowVisible pIsWindowVisible;
    PFN_IsIconic pIsIconic;
    PFN_GetWindowLongW pGetWindowLongW;
    PFN_GetWindowTextW pGetWindowTextW;
    PFN_GetWindowRect pGetWindowRect;
    PFN_GetWindowThreadProcessId pGetWindowThreadProcessId;
    PFN_GetForegroundWindow pGetForegroundWindow;
    PFN_GetDC pGetDC;
    PFN_ReleaseDC pReleaseDC;
    PFN_PrintWindow pPrintWindow;
    PFN_CreateCompatibleDC pCreateCompatibleDC;
    PFN_DeleteDC pDeleteDC;
    PFN_CreateCompatibleBitmap pCreateCompatibleBitmap;
    PFN_SelectObject pSelectObject;
    PFN_DeleteObject pDeleteObject;
    PFN_BitBlt pBitBlt;
    PFN_GetDIBits pGetDIBits;
} ScreenApi;

static ScreenApi g_screen_api = {0};

static int ensure_screen_api(void) {
    if (g_screen_api.ready) {
        return 1;
    }
    HMODULE u32 = LoadLibraryA("user32.dll");
    HMODULE g32 = LoadLibraryA("gdi32.dll");
    if (!u32 || !g32) {
        return 0;
    }
    g_screen_api.pEnumDisplayMonitors = (PFN_EnumDisplayMonitors)(void *)GetProcAddress(u32, "EnumDisplayMonitors");
    g_screen_api.pGetMonitorInfoW = (PFN_GetMonitorInfoW)(void *)GetProcAddress(u32, "GetMonitorInfoW");
    g_screen_api.pEnumWindows = (PFN_EnumWindows)(void *)GetProcAddress(u32, "EnumWindows");
    g_screen_api.pIsWindowVisible = (PFN_IsWindowVisible)(void *)GetProcAddress(u32, "IsWindowVisible");
    g_screen_api.pIsIconic = (PFN_IsIconic)(void *)GetProcAddress(u32, "IsIconic");
    g_screen_api.pGetWindowLongW = (PFN_GetWindowLongW)(void *)GetProcAddress(u32, "GetWindowLongW");
    g_screen_api.pGetWindowTextW = (PFN_GetWindowTextW)(void *)GetProcAddress(u32, "GetWindowTextW");
    g_screen_api.pGetWindowRect = (PFN_GetWindowRect)(void *)GetProcAddress(u32, "GetWindowRect");
    g_screen_api.pGetWindowThreadProcessId = (PFN_GetWindowThreadProcessId)(void *)GetProcAddress(u32, "GetWindowThreadProcessId");
    g_screen_api.pGetForegroundWindow = (PFN_GetForegroundWindow)(void *)GetProcAddress(u32, "GetForegroundWindow");
    g_screen_api.pGetDC = (PFN_GetDC)(void *)GetProcAddress(u32, "GetDC");
    g_screen_api.pReleaseDC = (PFN_ReleaseDC)(void *)GetProcAddress(u32, "ReleaseDC");
    g_screen_api.pPrintWindow = (PFN_PrintWindow)(void *)GetProcAddress(u32, "PrintWindow");
    g_screen_api.pCreateCompatibleDC = (PFN_CreateCompatibleDC)(void *)GetProcAddress(g32, "CreateCompatibleDC");
    g_screen_api.pDeleteDC = (PFN_DeleteDC)(void *)GetProcAddress(g32, "DeleteDC");
    g_screen_api.pCreateCompatibleBitmap = (PFN_CreateCompatibleBitmap)(void *)GetProcAddress(g32, "CreateCompatibleBitmap");
    g_screen_api.pSelectObject = (PFN_SelectObject)(void *)GetProcAddress(g32, "SelectObject");
    g_screen_api.pDeleteObject = (PFN_DeleteObject)(void *)GetProcAddress(g32, "DeleteObject");
    g_screen_api.pBitBlt = (PFN_BitBlt)(void *)GetProcAddress(g32, "BitBlt");
    g_screen_api.pGetDIBits = (PFN_GetDIBits)(void *)GetProcAddress(g32, "GetDIBits");
    if (!g_screen_api.pEnumDisplayMonitors || !g_screen_api.pGetMonitorInfoW || !g_screen_api.pGetDC || !g_screen_api.pBitBlt || !g_screen_api.pGetDIBits) {
        return 0;
    }
    g_screen_api.ready = 1;
    return 1;
}

typedef struct {
    char *buf;
    int cap;
    int len;
    int count;
    int mon_idx;
    int win_cnt;
    DWORD self_pid;
} JsonBufCtx;

static void jbuf_append_raw(JsonBufCtx *c, const char *s) {
    while (*s && c->len + 1 < c->cap) {
        c->buf[c->len++] = *s++;
    }
    if (c->len < c->cap) c->buf[c->len] = '\0';
}

static void jbuf_append_escaped(JsonBufCtx *c, const char *s) {
    jbuf_append_raw(c, "\"");
    for (; *s && c->len + 6 < c->cap; ++s) {
        unsigned char ch = (unsigned char)*s;
        if (ch == '"' || ch == '\\') {
            c->buf[c->len++] = '\\';
            c->buf[c->len++] = (char)ch;
        } else if (ch == '\n') {
            jbuf_append_raw(c, "\\n");
        } else if (ch == '\r') {
            jbuf_append_raw(c, "\\r");
        } else if (ch == '\t') {
            jbuf_append_raw(c, "\\t");
        } else if (ch >= 0x20) {
            c->buf[c->len++] = (char)ch;
        }
    }
    jbuf_append_raw(c, "\"");
}

static BOOL CALLBACK enum_monitors_json_cb(HMONITOR hmon, HDC hdc, LPRECT lprc, LPARAM data) {
    (void)hdc;
    (void)lprc;
    JsonBufCtx *c = (JsonBufCtx *)data;
    MONITORINFO mi;
    mi.cbSize = sizeof(mi);
    if (!g_screen_api.pGetMonitorInfoW(hmon, &mi)) {
        return TRUE;
    }
    int w = mi.rcMonitor.right - mi.rcMonitor.left;
    int h = mi.rcMonitor.bottom - mi.rcMonitor.top;
    int primary = (mi.dwFlags & MONITORINFOF_PRIMARY) ? 1 : 0;
    if (w <= 0 || h <= 0) return TRUE;
    if (c->count > 0) jbuf_append_raw(c, ",");
    char tmp[256];
    snprintf(tmp, sizeof(tmp), "{\"id\":\"monitor:%d\",\"kind\":\"monitor\",\"title\":\"Display %d%s (%dx%d)\",\"width\":%d,\"height\":%d,\"primary\":%s}",
        c->mon_idx, c->mon_idx + 1, primary ? " (Primary)" : "", w, h, w, h, primary ? "true" : "false");
    jbuf_append_raw(c, tmp);
    c->mon_idx++;
    c->count++;
    return TRUE;
}

static BOOL CALLBACK enum_windows_json_cb(HWND hwnd, LPARAM data) {
    JsonBufCtx *c = (JsonBufCtx *)data;
    if (c->win_cnt >= 20) return FALSE;
    if (!g_screen_api.pIsWindowVisible(hwnd) || g_screen_api.pIsIconic(hwnd)) return TRUE;
    LONG ex = g_screen_api.pGetWindowLongW(hwnd, GWL_EXSTYLE);
    if (ex & WS_EX_TOOLWINDOW) return TRUE;
    DWORD pid = 0;
    g_screen_api.pGetWindowThreadProcessId(hwnd, &pid);
    if (pid == c->self_pid) return TRUE;
    WCHAR wtitle[256];
    int tlen = g_screen_api.pGetWindowTextW(hwnd, wtitle, 255);
    if (tlen <= 0) return TRUE;
    wtitle[tlen] = 0;
    RECT rc;
    if (!g_screen_api.pGetWindowRect(hwnd, &rc)) return TRUE;
    int w = rc.right - rc.left;
    int h = rc.bottom - rc.top;
    if (w < 120 || h < 80) return TRUE;
    char utf8[512];
    int ulen = WideCharToMultiByte(CP_UTF8, 0, wtitle, tlen, utf8, (int)sizeof(utf8) - 1, NULL, NULL);
    if (ulen <= 0) return TRUE;
    utf8[ulen] = '\0';
    if (c->count > 0) jbuf_append_raw(c, ",");
    char hdr[128];
    snprintf(hdr, sizeof(hdr), "{\"id\":\"window:%llu\",\"kind\":\"window\",\"title\":", (unsigned long long)(uintptr_t)hwnd);
    jbuf_append_raw(c, hdr);
    jbuf_append_escaped(c, utf8);
    char tail[96];
    snprintf(tail, sizeof(tail), ",\"width\":%d,\"height\":%d,\"primary\":false}", w, h);
    jbuf_append_raw(c, tail);
    c->win_cnt++;
    c->count++;
    return TRUE;
}

int32_t huiyu_screen_list_sources(uint8_t *out_json, int32_t cap) {
    if (!out_json || cap < 4 || !ensure_screen_api()) {
        return -1;
    }
    JsonBufCtx ctx;
    memset(&ctx, 0, sizeof(ctx));
    ctx.buf = (char *)out_json;
    ctx.cap = cap;
    ctx.self_pid = GetCurrentProcessId();
    jbuf_append_raw(&ctx, "[");
    g_screen_api.pEnumDisplayMonitors(NULL, NULL, enum_monitors_json_cb, (LPARAM)&ctx);
    if (g_screen_api.pEnumWindows) {
        g_screen_api.pEnumWindows(enum_windows_json_cb, (LPARAM)&ctx);
    }
    jbuf_append_raw(&ctx, "]");
    return ctx.len;
}

typedef struct {
    int target_idx;
    int cur_idx;
    int found;
    RECT rect;
    int primary;
} FindMonCtx;

static BOOL CALLBACK find_monitor_cb(HMONITOR hmon, HDC hdc, LPRECT lprc, LPARAM data) {
    (void)hdc;
    (void)lprc;
    FindMonCtx *c = (FindMonCtx *)data;
    MONITORINFO mi;
    mi.cbSize = sizeof(mi);
    if (!g_screen_api.pGetMonitorInfoW(hmon, &mi)) return TRUE;
    int is_prim = (mi.dwFlags & MONITORINFOF_PRIMARY) ? 1 : 0;
    if ((c->target_idx < 0 && is_prim) || (c->target_idx == c->cur_idx)) {
        c->rect = mi.rcMonitor;
        c->primary = is_prim;
        c->found = 1;
        return FALSE;
    }
    c->cur_idx++;
    return TRUE;
}

int32_t huiyu_screen_capture_rgb(
    const uint8_t *source_id,
    int32_t source_len,
    int32_t max_dim,
    uint8_t *out_rgb,
    int32_t rgb_cap,
    int32_t *out_dims_3,
    uint8_t *out_luma_1296,
    uint8_t *out_title,
    int32_t title_cap
) {
    if (!out_rgb || !out_dims_3 || !out_luma_1296 || !ensure_screen_api()) {
        return -1;
    }
    if (max_dim < 320) max_dim = 320;
    if (max_dim > 1920) max_dim = 1920;

    char sid[128];
    int slen = (source_id && source_len > 0) ? (source_len < 127 ? source_len : 127) : 0;
    if (slen > 0) memcpy(sid, source_id, (size_t)slen);
    sid[slen] = '\0';

    int src_x = 0, src_y = 0, src_w = 0, src_h = 0;
    HWND target_hwnd = NULL;
    char title_utf8[256] = "Primary Display";

    if (strncmp(sid, "window:", 7) == 0) {
        unsigned long long raw_hwnd = strtoull(sid + 7, NULL, 10);
        target_hwnd = (HWND)(uintptr_t)raw_hwnd;
        RECT rc;
        if (!target_hwnd || !g_screen_api.pGetWindowRect(target_hwnd, &rc)) {
            return -2;
        }
        src_x = rc.left;
        src_y = rc.top;
        src_w = rc.right - rc.left;
        src_h = rc.bottom - rc.top;
        WCHAR wt[128];
        int tl = g_screen_api.pGetWindowTextW(target_hwnd, wt, 127);
        if (tl > 0) {
            wt[tl] = 0;
            int ulen = WideCharToMultiByte(CP_UTF8, 0, wt, tl, title_utf8, (int)sizeof(title_utf8) - 1, NULL, NULL);
            if (ulen > 0) title_utf8[ulen] = '\0';
        }
    } else {
        FindMonCtx mc;
        memset(&mc, 0, sizeof(mc));
        mc.target_idx = (strncmp(sid, "monitor:", 8) == 0) ? atoi(sid + 8) : -1;
        g_screen_api.pEnumDisplayMonitors(NULL, NULL, find_monitor_cb, (LPARAM)&mc);
        if (!mc.found) {
            mc.target_idx = 0;
            mc.cur_idx = 0;
            g_screen_api.pEnumDisplayMonitors(NULL, NULL, find_monitor_cb, (LPARAM)&mc);
        }
        if (!mc.found) return -3;
        src_x = mc.rect.left;
        src_y = mc.rect.top;
        src_w = mc.rect.right - mc.rect.left;
        src_h = mc.rect.bottom - mc.rect.top;
        snprintf(title_utf8, sizeof(title_utf8), "Display %d%s (%dx%d)",
            (mc.target_idx >= 0 ? mc.target_idx : mc.cur_idx) + 1,
            mc.primary ? " (Primary)" : "", src_w, src_h);
    }

    if (src_w <= 0 || src_h <= 0 || src_w > 8192 || src_h > 8192) {
        return -4;
    }

    HDC screen_dc = g_screen_api.pGetDC(NULL);
    if (!screen_dc) return -5;
    HDC mem_dc = g_screen_api.pCreateCompatibleDC(screen_dc);
    if (!mem_dc) {
        g_screen_api.pReleaseDC(NULL, screen_dc);
        return -6;
    }
    HBITMAP bmp = g_screen_api.pCreateCompatibleBitmap(screen_dc, src_w, src_h);
    if (!bmp) {
        g_screen_api.pDeleteDC(mem_dc);
        g_screen_api.pReleaseDC(NULL, screen_dc);
        return -7;
    }
    HGDIOBJ old = g_screen_api.pSelectObject(mem_dc, bmp);

    BOOL blt_ok = FALSE;
    if (target_hwnd && g_screen_api.pPrintWindow) {
        blt_ok = g_screen_api.pPrintWindow(target_hwnd, mem_dc, 2u /* PW_RENDERFULLCONTENT */);
    }
    if (!blt_ok) {
        blt_ok = g_screen_api.pBitBlt(mem_dc, 0, 0, src_w, src_h, screen_dc, src_x, src_y, SRCCOPY | CAPTUREBLT);
    }

    size_t bgra_bytes = (size_t)src_w * (size_t)src_h * 4u;
    uint8_t *bgra = (uint8_t *)malloc(bgra_bytes);
    if (!blt_ok || !bgra) {
        if (bgra) free(bgra);
        g_screen_api.pSelectObject(mem_dc, old);
        g_screen_api.pDeleteObject(bmp);
        g_screen_api.pDeleteDC(mem_dc);
        g_screen_api.pReleaseDC(NULL, screen_dc);
        return -8;
    }

    BITMAPINFO bmi;
    memset(&bmi, 0, sizeof(bmi));
    bmi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
    bmi.bmiHeader.biWidth = src_w;
    bmi.bmiHeader.biHeight = -src_h; // top-down
    bmi.bmiHeader.biPlanes = 1;
    bmi.bmiHeader.biBitCount = 32;
    bmi.bmiHeader.biCompression = BI_RGB;

    int got = g_screen_api.pGetDIBits(mem_dc, bmp, 0, (UINT)src_h, bgra, &bmi, DIB_RGB_COLORS);
    g_screen_api.pSelectObject(mem_dc, old);
    g_screen_api.pDeleteObject(bmp);
    g_screen_api.pDeleteDC(mem_dc);
    g_screen_api.pReleaseDC(NULL, screen_dc);

    if (got <= 0) {
        free(bgra);
        return -9;
    }

    // 1. Compute 48x27 luma fingerprint matching `runtime-rs/src/desktop_tools/screen.rs`
    for (int gy = 0; gy < 27; ++gy) {
        int sy = (gy * src_h + src_h / 2) / 27;
        if (sy >= src_h) sy = src_h - 1;
        for (int gx = 0; gx < 48; ++gx) {
            int sx = (gx * src_w + src_w / 2) / 48;
            if (sx >= src_w) sx = src_w - 1;
            size_t off = ((size_t)sy * (size_t)src_w + (size_t)sx) * 4u;
            uint32_t b = bgra[off];
            uint32_t g = bgra[off + 1];
            uint32_t r = bgra[off + 2];
            out_luma_1296[gy * 48 + gx] = (uint8_t)((r * 54u + g * 183u + b * 19u) >> 8);
        }
    }

    // 2. Downscale to fit max_dim & output packed RGB8
    int dst_w = src_w;
    int dst_h = src_h;
    if (dst_w > max_dim || dst_h > max_dim) {
        if (dst_w >= dst_h) {
            dst_h = (int)(((int64_t)src_h * max_dim) / src_w);
            dst_w = max_dim;
        } else {
            dst_w = (int)(((int64_t)src_w * max_dim) / src_h);
            dst_h = max_dim;
        }
        if (dst_w < 1) dst_w = 1;
        if (dst_h < 1) dst_h = 1;
    }
    int64_t needed = (int64_t)dst_w * (int64_t)dst_h * 3;
    if (needed > rgb_cap) {
        free(bgra);
        return -10;
    }
    for (int y = 0; y < dst_h; ++y) {
        int sy = (int)(((int64_t)y * src_h) / dst_h);
        if (sy >= src_h) sy = src_h - 1;
        for (int x = 0; x < dst_w; ++x) {
            int sx = (int)(((int64_t)x * src_w) / dst_w);
            if (sx >= src_w) sx = src_w - 1;
            size_t soff = ((size_t)sy * (size_t)src_w + (size_t)sx) * 4u;
            size_t doff = ((size_t)y * (size_t)dst_w + (size_t)x) * 3u;
            out_rgb[doff] = bgra[soff + 2];
            out_rgb[doff + 1] = bgra[soff + 1];
            out_rgb[doff + 2] = bgra[soff];
        }
    }
    free(bgra);

    int tlen_out = copy_cstr_bounded(title_utf8, out_title, title_cap);
    out_dims_3[0] = dst_w;
    out_dims_3[1] = dst_h;
    out_dims_3[2] = tlen_out;
    return 0;
}

// --- Non-blocking Native H3 Video Subprocess Runner (Kill-On-Close Job + JSONL progress) ---

#define H3_STATE_RUNNING   0
#define H3_STATE_SUCCEEDED 1
#define H3_STATE_FAILED    2
#define H3_STATE_CANCELLED 3

typedef struct {
    volatile LONG state;
    volatile LONG step;
    volatile LONG total_steps;
    volatile LONG exit_code;
    volatile LONG cancel_requested;
    LARGE_INTEGER qpc_freq;
    LARGE_INTEGER start_qpc;
    volatile LONG64 finish_qpc;
    CRITICAL_SECTION cs;
    char msg[512];
    HANDLE job_handle;
    HANDLE proc_handle;
    HANDLE stdin_wr;
    HANDLE stdout_rd;
    HANDLE thread_handle;
    char *req_jsonl;
    size_t req_len;
} HuiyuH3Runner;

static void h3_set_msg(HuiyuH3Runner *r, const char *s) {
    EnterCriticalSection(&r->cs);
    strncpy(r->msg, s ? s : "", sizeof(r->msg) - 1);
    r->msg[sizeof(r->msg) - 1] = '\0';
    LeaveCriticalSection(&r->cs);
}

static int parse_int_after(const char *hay, const char *needle, int fallback) {
    const char *p = strstr(hay, needle);
    if (!p) return fallback;
    p += strlen(needle);
    while (*p == ' ' || *p == ':' || *p == '"') ++p;
    if (*p >= '0' && *p <= '9') return atoi(p);
    return fallback;
}

static void h3_parse_jsonl_line(HuiyuH3Runner *r, const char *line) {
    if (!line || !*line) return;
    if (strstr(line, "\"event\":\"progress\"") || strstr(line, "\"event\": \"progress\"")) {
        int step = parse_int_after(line, "\"step\"", -1);
        int total = parse_int_after(line, "\"total\"", -1);
        if (total > 0) InterlockedExchange(&r->total_steps, total);
        if (step >= 0) InterlockedExchange(&r->step, step);
        h3_set_msg(r, "sampling");
    } else if (strstr(line, "\"event\":\"stage\"") || strstr(line, "\"event\": \"stage\"")) {
        const char *sp = strstr(line, "\"stage\"");
        if (sp) {
            sp = strchr(sp + 7, '"');
            if (sp) {
                ++sp;
                const char *ep = strchr(sp, '"');
                if (ep && ep > sp) {
                    char tmp[128];
                    size_t n = (size_t)(ep - sp);
                    if (n >= sizeof(tmp)) n = sizeof(tmp) - 1;
                    memcpy(tmp, sp, n);
                    tmp[n] = '\0';
                    h3_set_msg(r, tmp);
                }
            }
        }
    } else if (strstr(line, "\"event\":\"result\"") || strstr(line, "\"event\":\"done\"")) {
        InterlockedExchange(&r->state, H3_STATE_SUCCEEDED);
        h3_set_msg(r, "completed");
    } else if (strstr(line, "\"event\":\"error\"")) {
        InterlockedExchange(&r->state, H3_STATE_FAILED);
        h3_set_msg(r, line);
    }
}

static DWORD WINAPI h3_runner_thread(LPVOID arg) {
    HuiyuH3Runner *r = (HuiyuH3Runner *)arg;
    if (r->stdin_wr && r->req_jsonl && r->req_len > 0) {
        DWORD written = 0;
        WriteFile(r->stdin_wr, r->req_jsonl, (DWORD)r->req_len, &written, NULL);
        const char nl = '\n';
        WriteFile(r->stdin_wr, &nl, 1, &written, NULL);
        FlushFileBuffers(r->stdin_wr);
    }
    char line_buf[2048];
    size_t line_len = 0;
    char chunk[512];
    DWORD got = 0;
    while (r->stdout_rd && ReadFile(r->stdout_rd, chunk, sizeof(chunk), &got, NULL) && got > 0) {
        for (DWORD i = 0; i < got; ++i) {
            char ch = chunk[i];
            if (ch == '\n' || ch == '\r') {
                if (line_len > 0) {
                    line_buf[line_len] = '\0';
                    h3_parse_jsonl_line(r, line_buf);
                    line_len = 0;
                }
            } else if (line_len + 1 < sizeof(line_buf)) {
                line_buf[line_len++] = ch;
            }
        }
        if (InterlockedCompareExchange(&r->state, 0, 0) == H3_STATE_SUCCEEDED) {
            break;
        }
    }
    if (line_len > 0) {
        line_buf[line_len] = '\0';
        h3_parse_jsonl_line(r, line_buf);
    }
    if (r->stdin_wr) {
        CloseHandle(r->stdin_wr);
        r->stdin_wr = NULL;
    }
    DWORD ec = 0;
    if (r->proc_handle) {
        WaitForSingleObject(r->proc_handle, 5000);
        GetExitCodeProcess(r->proc_handle, &ec);
        InterlockedExchange(&r->exit_code, (LONG)ec);
    }
    LONG cur = InterlockedCompareExchange(&r->state, 0, 0);
    if (InterlockedCompareExchange(&r->cancel_requested, 0, 0) != 0) {
        InterlockedExchange(&r->state, H3_STATE_CANCELLED);
        h3_set_msg(r, "cancelled");
    } else if (cur == H3_STATE_RUNNING) {
        if (ec == 0) {
            InterlockedExchange(&r->state, H3_STATE_SUCCEEDED);
            h3_set_msg(r, "completed");
        } else {
            InterlockedExchange(&r->state, H3_STATE_FAILED);
            if (r->msg[0] == '\0') {
                char ebuf[64];
                snprintf(ebuf, sizeof(ebuf), "huiyu-h3 exited with code %lu", (unsigned long)ec);
                h3_set_msg(r, ebuf);
            }
        }
    }
    LARGE_INTEGER fin;
    QueryPerformanceCounter(&fin);
    InterlockedExchange64(&r->finish_qpc, fin.QuadPart);
    return 0;
}

static WCHAR *utf8_to_wide_alloc(const uint8_t *s, int32_t len) {
    if (!s || len <= 0) return NULL;
    int wlen = MultiByteToWideChar(CP_UTF8, 0, (const char *)s, len, NULL, 0);
    if (wlen <= 0) return NULL;
    WCHAR *w = (WCHAR *)calloc((size_t)wlen + 1u, sizeof(WCHAR));
    if (!w) return NULL;
    MultiByteToWideChar(CP_UTF8, 0, (const char *)s, len, w, wlen);
    w[wlen] = 0;
    return w;
}

int32_t huiyu_h3_start(
    const uint8_t *cmd_utf8,
    int32_t cmd_len,
    const uint8_t *work_dir_utf8,
    int32_t wd_len,
    const uint8_t *cuda_dir_utf8,
    int32_t cuda_len,
    const uint8_t *req_jsonl,
    int32_t req_len,
    uint64_t *out_handle
) {
    if (!cmd_utf8 || cmd_len <= 0 || !out_handle) return -1;
    *out_handle = 0;

    if (cuda_dir_utf8 && cuda_len > 0) {
        WCHAR *wcuda = utf8_to_wide_alloc(cuda_dir_utf8, cuda_len);
        if (wcuda) {
            DWORD cur_len = GetEnvironmentVariableW(L"PATH", NULL, 0);
            size_t total = (size_t)wcslen(wcuda) + 2u + (size_t)cur_len + 1u;
            WCHAR *new_path = (WCHAR *)calloc(total, sizeof(WCHAR));
            if (new_path) {
                wcscpy(new_path, wcuda);
                wcscat(new_path, L";");
                if (cur_len > 0) {
                    GetEnvironmentVariableW(L"PATH", new_path + wcslen(new_path), cur_len);
                }
                SetEnvironmentVariableW(L"PATH", new_path);
                free(new_path);
            }
            free(wcuda);
        }
    }

    WCHAR *wcmd = utf8_to_wide_alloc(cmd_utf8, cmd_len);
    WCHAR *wwd = (work_dir_utf8 && wd_len > 0) ? utf8_to_wide_alloc(work_dir_utf8, wd_len) : NULL;
    if (!wcmd) {
        if (wwd) free(wwd);
        return -2;
    }

    SECURITY_ATTRIBUTES sa;
    memset(&sa, 0, sizeof(sa));
    sa.nLength = sizeof(sa);
    sa.bInheritHandle = TRUE;

    HANDLE stdin_rd = NULL, stdin_wr = NULL, stdout_rd = NULL, stdout_wr = NULL;
    if (!CreatePipe(&stdin_rd, &stdin_wr, &sa, 0) || !CreatePipe(&stdout_rd, &stdout_wr, &sa, 0)) {
        if (stdin_rd) CloseHandle(stdin_rd);
        if (stdin_wr) CloseHandle(stdin_wr);
        if (stdout_rd) CloseHandle(stdout_rd);
        if (stdout_wr) CloseHandle(stdout_wr);
        free(wcmd);
        if (wwd) free(wwd);
        return -3;
    }
    SetHandleInformation(stdin_wr, HANDLE_FLAG_INHERIT, 0);
    SetHandleInformation(stdout_rd, HANDLE_FLAG_INHERIT, 0);

    STARTUPINFOW si;
    memset(&si, 0, sizeof(si));
    si.cb = sizeof(si);
    si.dwFlags = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW;
    si.wShowWindow = SW_HIDE;
    si.hStdInput = stdin_rd;
    si.hStdOutput = stdout_wr;
    si.hStdError = stdout_wr;

    PROCESS_INFORMATION pi;
    memset(&pi, 0, sizeof(pi));
    BOOL ok = CreateProcessW(NULL, wcmd, NULL, NULL, TRUE, CREATE_NO_WINDOW, NULL, wwd, &si, &pi);
    CloseHandle(stdin_rd);
    CloseHandle(stdout_wr);
    free(wcmd);
    if (wwd) free(wwd);
    if (!ok) {
        CloseHandle(stdin_wr);
        CloseHandle(stdout_rd);
        return -4;
    }

    HANDLE job = CreateJobObjectW(NULL, NULL);
    if (job) {
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION jeli;
        memset(&jeli, 0, sizeof(jeli));
        jeli.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        SetInformationJobObject(job, JobObjectExtendedLimitInformation, &jeli, sizeof(jeli));
        AssignProcessToJobObject(job, pi.hProcess);
    }
    CloseHandle(pi.hThread);

    HuiyuH3Runner *r = (HuiyuH3Runner *)calloc(1, sizeof(HuiyuH3Runner));
    if (!r) {
        if (job) { TerminateJobObject(job, 1); CloseHandle(job); }
        else { TerminateProcess(pi.hProcess, 1); }
        CloseHandle(pi.hProcess);
        CloseHandle(stdin_wr);
        CloseHandle(stdout_rd);
        return -5;
    }
    InitializeCriticalSection(&r->cs);
    QueryPerformanceFrequency(&r->qpc_freq);
    QueryPerformanceCounter(&r->start_qpc);
    r->state = H3_STATE_RUNNING;
    r->total_steps = 4;
    r->job_handle = job;
    r->proc_handle = pi.hProcess;
    r->stdin_wr = stdin_wr;
    r->stdout_rd = stdout_rd;
    if (req_jsonl && req_len > 0) {
        r->req_jsonl = (char *)malloc((size_t)req_len + 1u);
        if (r->req_jsonl) {
            memcpy(r->req_jsonl, req_jsonl, (size_t)req_len);
            r->req_jsonl[req_len] = '\0';
            r->req_len = (size_t)req_len;
        }
    }
    h3_set_msg(r, "starting");
    r->thread_handle = CreateThread(NULL, 0, h3_runner_thread, r, 0, NULL);
    if (!r->thread_handle) {
        if (r->job_handle) { TerminateJobObject(r->job_handle, 1); CloseHandle(r->job_handle); }
        CloseHandle(r->proc_handle);
        CloseHandle(r->stdin_wr);
        CloseHandle(r->stdout_rd);
        if (r->req_jsonl) free(r->req_jsonl);
        DeleteCriticalSection(&r->cs);
        free(r);
        return -6;
    }
    *out_handle = (uint64_t)(uintptr_t)r;
    return 0;
}

int32_t huiyu_h3_poll(uint64_t handle, uint64_t *out_u64_5, uint8_t *out_msg, int32_t msg_cap) {
    if (handle == 0 || !out_u64_5) return -1;
    HuiyuH3Runner *r = (HuiyuH3Runner *)(uintptr_t)handle;
    LONG st = InterlockedCompareExchange(&r->state, 0, 0);
    LONG step = InterlockedCompareExchange(&r->step, 0, 0);
    LONG total = InterlockedCompareExchange(&r->total_steps, 0, 0);
    LONG ec = InterlockedCompareExchange(&r->exit_code, 0, 0);
    LONG64 fin = InterlockedCompareExchange64(&r->finish_qpc, 0, 0);
    LARGE_INTEGER end_qpc;
    if (fin > 0) end_qpc.QuadPart = fin;
    else QueryPerformanceCounter(&end_qpc);
    uint64_t freq = r->qpc_freq.QuadPart > 0 ? (uint64_t)r->qpc_freq.QuadPart : 1ULL;
    uint64_t elapsed_ms = (end_qpc.QuadPart >= r->start_qpc.QuadPart)
        ? ((uint64_t)(end_qpc.QuadPart - r->start_qpc.QuadPart) * 1000ULL) / freq
        : 0ULL;
    out_u64_5[0] = (uint64_t)(st >= 0 ? st : 0);
    out_u64_5[1] = (uint64_t)(step >= 0 ? step : 0);
    out_u64_5[2] = (uint64_t)(total > 0 ? total : 4);
    out_u64_5[3] = elapsed_ms;
    out_u64_5[4] = (uint64_t)(uint32_t)ec;
    int32_t mlen = 0;
    EnterCriticalSection(&r->cs);
    mlen = copy_cstr_bounded(r->msg, out_msg, msg_cap);
    LeaveCriticalSection(&r->cs);
    return mlen;
}

int32_t huiyu_h3_cancel(uint64_t handle) {
    if (handle == 0) return -1;
    HuiyuH3Runner *r = (HuiyuH3Runner *)(uintptr_t)handle;
    InterlockedExchange(&r->cancel_requested, 1);
    if (r->job_handle) {
        TerminateJobObject(r->job_handle, 1);
    } else if (r->proc_handle) {
        TerminateProcess(r->proc_handle, 1);
    }
    return 0;
}

int32_t huiyu_h3_close(uint64_t handle) {
    if (handle == 0) return 0;
    HuiyuH3Runner *r = (HuiyuH3Runner *)(uintptr_t)handle;
    huiyu_h3_cancel(handle);
    if (r->thread_handle) {
        WaitForSingleObject(r->thread_handle, 3000);
        CloseHandle(r->thread_handle);
    }
    if (r->stdin_wr) CloseHandle(r->stdin_wr);
    if (r->stdout_rd) CloseHandle(r->stdout_rd);
    if (r->proc_handle) CloseHandle(r->proc_handle);
    if (r->job_handle) CloseHandle(r->job_handle);
    if (r->req_jsonl) free(r->req_jsonl);
    DeleteCriticalSection(&r->cs);
    free(r);
    return 0;
}

#else

int32_t huiyu_gpu_host_memory(uint64_t *out3) {
    if (out3 != NULL) {
        out3[0] = 0;
        out3[1] = 0;
        out3[2] = 0;
    }
    return -1;
}

int32_t huiyu_gpu_cuda_probe(
    int32_t ordinal,
    uint64_t *out_u64_4,
    int32_t *out_i32_5,
    uint8_t *name_buf,
    int32_t name_cap,
    uint8_t *pci_buf,
    int32_t pci_cap
) {
    (void)ordinal;
    (void)name_buf;
    (void)name_cap;
    (void)pci_buf;
    (void)pci_cap;
    if (out_u64_4 != NULL) {
        memset(out_u64_4, 0, sizeof(uint64_t) * 4);
    }
    if (out_i32_5 != NULL) {
        memset(out_i32_5, 0, sizeof(int32_t) * 5);
    }
    return -1;
}

int32_t huiyu_gpu_cuda_free_vram(int32_t ordinal, uint64_t *out2) {
    (void)ordinal;
    if (out2 != NULL) {
        out2[0] = 0;
        out2[1] = 0;
    }
    return -1;
}

int32_t huiyu_gpu_cuda_process_vram(int32_t ordinal, uint32_t pid, uint64_t *out_bytes) {
    (void)ordinal;
    (void)pid;
    if (out_bytes != NULL) {
        *out_bytes = 0;
    }
    return -1;
}

int32_t huiyu_gpu_vulkan_probe(
    int32_t ordinal,
    uint64_t *out_u64_4,
    int32_t *out_i32_5,
    uint8_t *name_buf,
    int32_t name_cap,
    uint8_t *pci_buf,
    int32_t pci_cap
) {
    (void)ordinal;
    (void)name_buf;
    (void)name_cap;
    (void)pci_buf;
    (void)pci_cap;
    if (out_u64_4 != NULL) {
        memset(out_u64_4, 0, sizeof(uint64_t) * 4);
    }
    if (out_i32_5 != NULL) {
        memset(out_i32_5, 0, sizeof(int32_t) * 5);
    }
    return -1;
}

int32_t huiyu_gpu_vulkan_free_vram(int32_t ordinal, uint64_t *out2) {
    (void)ordinal;
    if (out2 != NULL) {
        out2[0] = 0;
        out2[1] = 0;
    }
    return -1;
}

int32_t huiyu_gpu_lease_acquire(uint64_t reserved_bytes, uint32_t consumer_tag, uint64_t *out_id) {
    (void)reserved_bytes;
    (void)consumer_tag;
    if (out_id != NULL) {
        *out_id = 0;
    }
    return -1;
}

int32_t huiyu_gpu_lease_release(uint64_t lease_id, uint64_t reserved_bytes) {
    (void)lease_id;
    (void)reserved_bytes;
    return -1;
}

int32_t huiyu_gpu_lease_stats(uint64_t *out4) {
    if (out4 != NULL) {
        memset(out4, 0, sizeof(uint64_t) * 4);
    }
    return -1;
}

int32_t huiyu_gpu_job_start(uint32_t total_steps, uint32_t step_ms, int32_t cuda_ordinal, uint64_t *out_handle) {
    (void)total_steps;
    (void)step_ms;
    (void)cuda_ordinal;
    if (out_handle != NULL) {
        *out_handle = 0;
    }
    return -1;
}

int32_t huiyu_gpu_job_cancel(uint64_t handle) {
    (void)handle;
    return -1;
}

int32_t huiyu_gpu_job_poll(uint64_t handle, uint64_t *out8) {
    (void)handle;
    if (out8 != NULL) {
        memset(out8, 0, sizeof(uint64_t) * 8);
    }
    return -1;
}

int32_t huiyu_gpu_job_wait(uint64_t handle, uint32_t timeout_ms) {
    (void)handle;
    (void)timeout_ms;
    return -1;
}

int32_t huiyu_gpu_job_close(uint64_t handle) {
    (void)handle;
    return 0;
}

int32_t huiyu_screen_list_sources(uint8_t *out_json, int32_t cap) {
    (void)out_json; (void)cap; return -1;
}

int32_t huiyu_screen_capture_rgb(const uint8_t *a, int32_t b, int32_t c, uint8_t *d, int32_t e, int32_t *f, uint8_t *g, uint8_t *h, int32_t i) {
    (void)a; (void)b; (void)c; (void)d; (void)e; (void)f; (void)g; (void)h; (void)i; return -1;
}

int32_t huiyu_h3_start(const uint8_t *a, int32_t b, const uint8_t *c, int32_t d, const uint8_t *e, int32_t f, const uint8_t *g, int32_t h, uint64_t *i) {
    (void)a; (void)b; (void)c; (void)d; (void)e; (void)f; (void)g; (void)h; if (i) *i = 0; return -1;
}

int32_t huiyu_h3_poll(uint64_t a, uint64_t *b, uint8_t *c, int32_t d) {
    (void)a; (void)b; (void)c; (void)d; return -1;
}

int32_t huiyu_h3_cancel(uint64_t a) { (void)a; return -1; }
int32_t huiyu_h3_close(uint64_t a) { (void)a; return 0; }

#endif
