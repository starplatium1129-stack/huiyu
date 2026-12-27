// Native Windows GPU/VRAM (nvcuda.dll + nvml.dll, zero CUDA context creation),
// Host memory (GlobalMemoryStatusEx), linear VramLease accounting, and
// interruptible native worker thread with atomic cancel + Win32 Event wakeup.

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>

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

typedef int32_t (*nvmlInit_v2_fn)(void);
typedef int32_t (*nvmlDeviceGetHandleByPciBusId_v2_fn)(const char *, void **);
typedef int32_t (*nvmlDeviceGetMemoryInfo_fn)(void *, NvmlMemory *);
typedef int32_t (*nvmlDeviceGetName_fn)(void *, char *, uint32_t);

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
    HMODULE cuda_lib;
    HMODULE nvml_lib;
    int32_t cuda_ready;
    int32_t nvml_ready;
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
    SRWLOCK slot_lock;
    CachedDeviceSlot slots[MAX_CACHED_DEVICES];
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
        if (g_driver.nvmlInit_v2 != NULL && g_driver.nvmlInit_v2() == 0) {
            g_driver.nvml_ready = 1;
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

#endif
