//! DXGI adapter and memory budget queries.
//! Worker monitors query per-process usage; gateway queries combine DXGI budgets with host headroom.
use crate::{
    device::{GIB, cuda_driver, host_memory_available},
    wire::Budget,
};
use std::ffi::c_char;
use windows::{
    Win32::{
        Foundation::LUID,
        Graphics::Dxgi::{
            CreateDXGIFactory1, DXGI_ADAPTER_DESC1, DXGI_ADAPTER_FLAG_SOFTWARE,
            DXGI_GPU_PREFERENCE_HIGH_PERFORMANCE, DXGI_MEMORY_SEGMENT_GROUP_LOCAL,
            DXGI_MEMORY_SEGMENT_GROUP_NON_LOCAL, DXGI_QUERY_VIDEO_MEMORY_INFO, IDXGIAdapter1,
            IDXGIAdapter3, IDXGIFactory1, IDXGIFactory4, IDXGIFactory6,
        },
    },
    core::Interface,
};

// Discrete GPUs with >= 6 GiB dedicated VRAM stay on LOCAL only so system RAM is
// never misreported as discrete VRAM (which would trigger PCIe thrashing).
// Unified-memory iGPUs/APUs (e.g. AMD Radeon 780M/880M with 512 MiB-4 GiB UMA +
// 16-32 GiB shared) combine LOCAL + NON_LOCAL budgets, clamped by host headroom.
const DISCRETE_VRAM_THRESHOLD: u64 = 6 * GIB;
const IGPU_HOST_HEADROOM: u64 = 2 * GIB;

pub(crate) struct VideoMemory {
    pub total: u64,
    pub free: u64,
}

fn is_unified_memory(desc: &DXGI_ADAPTER_DESC1) -> bool {
    let dedicated = desc.DedicatedVideoMemory as u64;
    let shared = desc.SharedSystemMemory as u64;
    dedicated < DISCRETE_VRAM_THRESHOLD && shared > dedicated
}

fn open_vulkan_adapter(ordinal: u32) -> Option<(IDXGIAdapter3, DXGI_ADAPTER_DESC1)> {
    let software_flag = DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32;
    // SAFETY: DXGI factory and adapter enumeration follow the documented COM ABI;
    // windows-rs smart pointers release all acquired COM interfaces on drop.
    unsafe {
        let mut hw_index = 0u32;
        if let Ok(factory6) = CreateDXGIFactory1::<IDXGIFactory6>() {
            for i in 0..32u32 {
                let Ok(adapter1) = factory6.EnumAdapterByGpuPreference::<IDXGIAdapter1>(
                    i,
                    DXGI_GPU_PREFERENCE_HIGH_PERFORMANCE,
                ) else {
                    break;
                };
                let desc = adapter1.GetDesc1().ok()?;
                if (desc.Flags & software_flag) != 0 {
                    continue;
                }
                if hw_index == ordinal {
                    let adapter: IDXGIAdapter3 = adapter1.cast().ok()?;
                    return Some((adapter, desc));
                }
                hw_index += 1;
            }
            return None;
        }
        let factory1: IDXGIFactory1 = CreateDXGIFactory1().ok()?;
        for i in 0..32u32 {
            let Ok(adapter1) = factory1.EnumAdapters1(i) else {
                break;
            };
            let desc = adapter1.GetDesc1().ok()?;
            if (desc.Flags & software_flag) != 0 {
                continue;
            }
            if hw_index == ordinal {
                let adapter: IDXGIAdapter3 = adapter1.cast().ok()?;
                return Some((adapter, desc));
            }
            hw_index += 1;
        }
        None
    }
}

fn query_budget(adapter: &IDXGIAdapter3, node: u32, unified: bool) -> Option<Budget> {
    let mut local = DXGI_QUERY_VIDEO_MEMORY_INFO::default();
    // SAFETY: the adapter is held for this call and `local` is writable.
    unsafe {
        adapter
            .QueryVideoMemoryInfo(node, DXGI_MEMORY_SEGMENT_GROUP_LOCAL, &mut local)
            .ok()?;
    }
    if !unified {
        return (local.Budget != 0).then_some(Budget {
            budget: local.Budget,
            usage: local.CurrentUsage,
        });
    }
    let mut non_local = DXGI_QUERY_VIDEO_MEMORY_INFO::default();
    // SAFETY: the adapter is held for this call and `non_local` is writable.
    let has_non_local = unsafe {
        adapter
            .QueryVideoMemoryInfo(node, DXGI_MEMORY_SEGMENT_GROUP_NON_LOCAL, &mut non_local)
            .is_ok()
    };
    let budget = if has_non_local {
        local.Budget.saturating_add(non_local.Budget)
    } else {
        local.Budget
    };
    let usage = if has_non_local {
        local.CurrentUsage.saturating_add(non_local.CurrentUsage)
    } else {
        local.CurrentUsage
    };
    (budget != 0).then_some(Budget { budget, usage })
}

pub(crate) fn vulkan_memory(backend: &str) -> Option<VideoMemory> {
    let ordinal = backend.strip_prefix("vulkan")?.parse::<u32>().ok()?;
    let (adapter, desc) = open_vulkan_adapter(ordinal)?;
    let unified = is_unified_memory(&desc);
    let sampled = query_budget(&adapter, 0, unified)?;
    let mut free = sampled.budget.saturating_sub(sampled.usage);
    if unified {
        // On unified-memory iGPUs, DXGI budgets reflect the OS GPU share while other
        // processes consume system RAM. Cap live free memory by available host RAM/commit
        // minus a desktop safety headroom so resident weights never thrash the pagefile.
        if let Some(host_avail) = host_memory_available() {
            free = free.min(host_avail.saturating_sub(IGPU_HOST_HEADROOM));
        }
    }
    Some(VideoMemory {
        total: sampled.budget,
        free,
    })
}

pub(super) struct Monitor {
    adapter: IDXGIAdapter3,
    node: u32,
    unified: bool,
}

impl Monitor {
    pub fn open(backend: &str) -> Option<Self> {
        if let Some(ordinal) = backend
            .strip_prefix("vulkan")
            .and_then(|s| s.parse::<u32>().ok())
        {
            let (adapter, desc) = open_vulkan_adapter(ordinal)?;
            return Some(Self {
                adapter,
                node: 0,
                unified: is_unified_memory(&desc),
            });
        }
        let ordinal = backend.strip_prefix("cuda")?.parse::<i32>().ok()?;
        let driver = cuda_driver()?;
        let mut device = 0;
        let mut luid = LUID::default();
        let mut mask = 0u32;
        const _: () = assert!(size_of::<LUID>() == 8);
        // SAFETY: the CUDA driver writes an eight-byte Windows LUID and one
        // unsigned node mask into separate aligned, live stack objects.
        unsafe {
            let get = driver
                .get::<unsafe extern "system" fn(*mut i32, i32) -> i32>(b"cuDeviceGet\0")
                .ok()?;
            let identify = driver
                .get::<unsafe extern "system" fn(*mut c_char, *mut u32, i32) -> i32>(
                    b"cuDeviceGetLuid\0",
                )
                .ok()?;
            if get(&mut device, ordinal) != 0
                || identify((&raw mut luid).cast(), &mut mask, device) != 0
                || !mask.is_power_of_two()
            {
                return None;
            }
            // Match the CUDA device even when the desktop is on an integrated GPU.
            let factory: IDXGIFactory4 = CreateDXGIFactory1().ok()?;
            let adapter = factory.EnumAdapterByLuid::<IDXGIAdapter3>(luid).ok()?;
            Some(Self {
                adapter,
                node: mask.trailing_zeros(),
                unified: false,
            })
        }
    }

    pub fn sample(&self) -> Option<Budget> {
        query_budget(&self.adapter, self.node, self.unified)
    }
}
