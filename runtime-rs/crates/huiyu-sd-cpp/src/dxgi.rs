//! DXGI adapter and memory budget queries.
//! Worker monitors query per-process usage; gateway queries combine DXGI budgets with host headroom.
use crate::{
    device::{GIB, cuda_driver, host_memory_available, host_memory_total},
    wire::Budget,
};
use std::{
    ffi::{c_char, c_void},
    sync::LazyLock,
};
use windows::{
    Win32::{
        Foundation::LUID,
        Graphics::Dxgi::{
            CreateDXGIFactory1, DXGI_ADAPTER_FLAG_SOFTWARE,
            DXGI_GPU_PREFERENCE_HIGH_PERFORMANCE, DXGI_MEMORY_SEGMENT_GROUP_LOCAL,
            DXGI_MEMORY_SEGMENT_GROUP_NON_LOCAL, DXGI_QUERY_VIDEO_MEMORY_INFO, IDXGIAdapter1,
            IDXGIAdapter3, IDXGIFactory1, IDXGIFactory4, IDXGIFactory6,
        },
    },
    core::Interface,
};

// Conservative fallback threshold when vulkan-1.dll metadata is unavailable:
// stay strictly below 3 GiB so 4 GiB discrete GPUs (GTX 1650 / RTX 3050 4G / RX 6500 XT)
// are never misclassified as unified-memory iGPUs. When Vulkan is present we use exact
// `VK_PHYSICAL_DEVICE_TYPE_INTEGRATED_GPU` + `deviceLUID` matching instead.
const FALLBACK_DISCRETE_VRAM_THRESHOLD: u64 = 3 * GIB;
const IGPU_HOST_HEADROOM: u64 = 2 * GIB;

pub(crate) struct VideoMemory {
    pub total: u64,
    pub free: u64,
}

#[derive(Clone, Copy)]
struct VulkanDeviceInfo {
    luid: Option<LUID>,
    is_integrated: bool,
}

fn enumerate_vulkan_devices() -> Option<Vec<VulkanDeviceInfo>> {
    use libloading::os::windows::{LOAD_LIBRARY_SEARCH_SYSTEM32, Library};

    const VK_SUCCESS: i32 = 0;
    const VK_API_VERSION_1_1: u32 = (1 << 22) | (1 << 12);
    const VK_STRUCTURE_TYPE_APPLICATION_INFO: u32 = 0;
    const VK_STRUCTURE_TYPE_INSTANCE_CREATE_INFO: u32 = 1;
    const VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_PROPERTIES_2: u32 = 1_000_059_001;
    const VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_ID_PROPERTIES: u32 = 1_000_071_004;
    const VK_PHYSICAL_DEVICE_TYPE_INTEGRATED_GPU: u32 = 1;
    const VK_PHYSICAL_DEVICE_TYPE_CPU: u32 = 4;

    #[repr(C)]
    struct VkApplicationInfo {
        s_type: u32,
        p_next: *const c_void,
        p_application_name: *const c_char,
        application_version: u32,
        p_engine_name: *const c_char,
        engine_version: u32,
        api_version: u32,
    }

    #[repr(C)]
    struct VkInstanceCreateInfo {
        s_type: u32,
        p_next: *const c_void,
        flags: u32,
        p_application_info: *const VkApplicationInfo,
        enabled_layer_count: u32,
        pp_enabled_layer_names: *const *const c_char,
        enabled_extension_count: u32,
        pp_enabled_extension_names: *const *const c_char,
    }

    #[repr(C)]
    struct VkPhysicalDeviceIDProperties {
        s_type: u32,
        p_next: *mut c_void,
        device_uuid: [u8; 16],
        driver_uuid: [u8; 16],
        device_luid: [u8; 8],
        device_node_mask: u32,
        device_luid_valid: u32,
    }

    // `VkPhysicalDeviceProperties` is 824 bytes on x64 (`VkPhysicalDeviceProperties2` = 840 bytes);
    // keep a generously sized aligned tail buffer so the driver never writes past the struct.
    #[repr(C, align(8))]
    struct VkPhysicalDeviceProperties2Buf {
        s_type: u32,
        p_next: *mut c_void,
        api_version: u32,
        driver_version: u32,
        vendor_id: u32,
        device_id: u32,
        device_type: u32,
        _tail: [u64; 160],
    }

    type VkCreateInstanceFn = unsafe extern "system" fn(
        *const VkInstanceCreateInfo,
        *const c_void,
        *mut *mut c_void,
    ) -> i32;
    type VkDestroyInstanceFn = unsafe extern "system" fn(*mut c_void, *const c_void);
    type VkEnumeratePhysicalDevicesFn =
        unsafe extern "system" fn(*mut c_void, *mut u32, *mut *mut c_void) -> i32;
    type VkGetPhysicalDeviceProperties2Fn =
        unsafe extern "system" fn(*mut c_void, *mut VkPhysicalDeviceProperties2Buf);

    // SAFETY: load the system Vulkan loader and invoke standard Vulkan 1.1 instance/physical
    // device query entry points with valid stack-allocated POD structs; always destroy instance.
    unsafe {
        let lib = Library::load_with_flags("vulkan-1.dll", LOAD_LIBRARY_SEARCH_SYSTEM32).ok()?;
        let create_instance = lib.get::<VkCreateInstanceFn>(b"vkCreateInstance\0").ok()?;
        let destroy_instance = lib.get::<VkDestroyInstanceFn>(b"vkDestroyInstance\0").ok()?;
        let enumerate_devices = lib
            .get::<VkEnumeratePhysicalDevicesFn>(b"vkEnumeratePhysicalDevices\0")
            .ok()?;
        let get_props2 = lib
            .get::<VkGetPhysicalDeviceProperties2Fn>(b"vkGetPhysicalDeviceProperties2\0")
            .ok()?;

        let app_info = VkApplicationInfo {
            s_type: VK_STRUCTURE_TYPE_APPLICATION_INFO,
            p_next: std::ptr::null(),
            p_application_name: std::ptr::null(),
            application_version: 0,
            p_engine_name: std::ptr::null(),
            engine_version: 0,
            api_version: VK_API_VERSION_1_1,
        };
        let create_info = VkInstanceCreateInfo {
            s_type: VK_STRUCTURE_TYPE_INSTANCE_CREATE_INFO,
            p_next: std::ptr::null(),
            flags: 0,
            p_application_info: &app_info,
            enabled_layer_count: 0,
            pp_enabled_layer_names: std::ptr::null(),
            enabled_extension_count: 0,
            pp_enabled_extension_names: std::ptr::null(),
        };
        let mut instance = std::ptr::null_mut();
        if create_instance(&create_info, std::ptr::null(), &mut instance) != VK_SUCCESS
            || instance.is_null()
        {
            return None;
        }
        struct InstanceGuard {
            instance: *mut c_void,
            destroy: VkDestroyInstanceFn,
        }
        impl Drop for InstanceGuard {
            fn drop(&mut self) {
                unsafe { (self.destroy)(self.instance, std::ptr::null()) };
            }
        }
        let _guard = InstanceGuard {
            instance,
            destroy: *destroy_instance,
        };

        let mut count = 0u32;
        if enumerate_devices(instance, &mut count, std::ptr::null_mut()) != VK_SUCCESS || count == 0
        {
            return None;
        }
        let mut physical_devices = vec![std::ptr::null_mut(); count.min(32) as usize];
        let mut fetched = physical_devices.len() as u32;
        if enumerate_devices(instance, &mut fetched, physical_devices.as_mut_ptr()) != VK_SUCCESS {
            return None;
        }
        physical_devices.truncate(fetched as usize);

        let mut out = Vec::with_capacity(physical_devices.len());
        for dev in physical_devices {
            if dev.is_null() {
                continue;
            }
            let mut id_props = VkPhysicalDeviceIDProperties {
                s_type: VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_ID_PROPERTIES,
                p_next: std::ptr::null_mut(),
                device_uuid: [0; 16],
                driver_uuid: [0; 16],
                device_luid: [0; 8],
                device_node_mask: 0,
                device_luid_valid: 0,
            };
            let mut props2 = VkPhysicalDeviceProperties2Buf {
                s_type: VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_PROPERTIES_2,
                p_next: (&raw mut id_props).cast(),
                api_version: 0,
                driver_version: 0,
                vendor_id: 0,
                device_id: 0,
                device_type: 0,
                _tail: [0; 160],
            };
            get_props2(dev, &mut props2);
            if props2.device_type == VK_PHYSICAL_DEVICE_TYPE_CPU {
                continue;
            }
            let luid = (id_props.device_luid_valid != 0).then(|| LUID {
                LowPart: u32::from_le_bytes(id_props.device_luid[0..4].try_into().unwrap()),
                HighPart: i32::from_le_bytes(id_props.device_luid[4..8].try_into().unwrap()),
            });
            out.push(VulkanDeviceInfo {
                luid,
                is_integrated: props2.device_type == VK_PHYSICAL_DEVICE_TYPE_INTEGRATED_GPU,
            });
        }
        (!out.is_empty()).then_some(out)
    }
}

fn vulkan_devices() -> Option<&'static [VulkanDeviceInfo]> {
    static DEVICES: LazyLock<Option<Vec<VulkanDeviceInfo>>> =
        LazyLock::new(enumerate_vulkan_devices);
    DEVICES.as_deref()
}

fn is_unified_memory_fallback(dedicated: u64, shared: u64) -> bool {
    dedicated < FALLBACK_DISCRETE_VRAM_THRESHOLD && shared > dedicated
}

fn open_vulkan_adapter_dxgi(ordinal: u32) -> Option<(IDXGIAdapter3, bool)> {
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
                let Ok(desc) = adapter1.GetDesc1() else {
                    continue;
                };
                if (desc.Flags & software_flag) != 0 {
                    continue;
                }
                if hw_index == ordinal {
                    let adapter: IDXGIAdapter3 = adapter1.cast().ok()?;
                    let unified = is_unified_memory_fallback(
                        desc.DedicatedVideoMemory as u64,
                        desc.SharedSystemMemory as u64,
                    );
                    return Some((adapter, unified));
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
            let Ok(desc) = adapter1.GetDesc1() else {
                continue;
            };
            if (desc.Flags & software_flag) != 0 {
                continue;
            }
            if hw_index == ordinal {
                let adapter: IDXGIAdapter3 = adapter1.cast().ok()?;
                let unified = is_unified_memory_fallback(
                    desc.DedicatedVideoMemory as u64,
                    desc.SharedSystemMemory as u64,
                );
                return Some((adapter, unified));
            }
            hw_index += 1;
        }
        None
    }
}

fn open_vulkan_adapter(ordinal: u32) -> Option<(IDXGIAdapter3, bool)> {
    if let Some(devices) = vulkan_devices() {
        let info = devices.get(ordinal as usize)?;
        if let Some(luid) = info.luid {
            // SAFETY: match the exact physical device reported by Vulkan via its DXGI LUID.
            let adapter = unsafe {
                let factory: IDXGIFactory4 = CreateDXGIFactory1().ok()?;
                factory.EnumAdapterByLuid::<IDXGIAdapter3>(luid).ok()?
            };
            return Some((adapter, info.is_integrated));
        }
        let (adapter, _) = open_vulkan_adapter_dxgi(ordinal)?;
        return Some((adapter, info.is_integrated));
    }
    open_vulkan_adapter_dxgi(ordinal)
}

fn clamp_unified_video_memory(
    sampled: Budget,
    host_total: Option<u64>,
    host_avail: Option<u64>,
) -> VideoMemory {
    let mut total = sampled.budget;
    if let Some(host_total) = host_total {
        total = total.min(host_total.saturating_sub(IGPU_HOST_HEADROOM));
    }
    let mut free = sampled.budget.saturating_sub(sampled.usage).min(total);
    if let Some(host_avail) = host_avail {
        free = free.min(host_avail.saturating_sub(IGPU_HOST_HEADROOM));
    }
    VideoMemory { total, free }
}

fn clamp_unified_budget(sampled: Budget, host_avail: Option<u64>) -> Budget {
    let Some(host_avail) = host_avail else {
        return sampled;
    };
    let host_cap = sampled
        .usage
        .saturating_add(host_avail.saturating_sub(IGPU_HOST_HEADROOM));
    Budget {
        budget: sampled.budget.min(host_cap),
        usage: sampled.usage,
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
    let (adapter, unified) = open_vulkan_adapter(ordinal)?;
    let sampled = query_budget(&adapter, 0, unified)?;
    if unified {
        // On unified-memory iGPUs, DXGI budgets reflect the OS GPU share while other
        // processes consume system RAM. Cap both total and live free memory against host RAM
        // minus desktop safety headroom so resident weights never thrash the pagefile.
        return Some(clamp_unified_video_memory(
            sampled,
            host_memory_total(),
            host_memory_available(),
        ));
    }
    Some(VideoMemory {
        total: sampled.budget,
        free: sampled.budget.saturating_sub(sampled.usage),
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
            let (adapter, unified) = open_vulkan_adapter(ordinal)?;
            return Some(Self {
                adapter,
                node: 0,
                unified,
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
        let sampled = query_budget(&self.adapter, self.node, self.unified)?;
        if self.unified {
            return Some(clamp_unified_budget(sampled, host_memory_available()));
        }
        Some(sampled)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fallback_does_not_misclassify_4gib_discrete_gpu() {
        assert!(!is_unified_memory_fallback(4 * GIB, 16 * GIB));
        assert!(!is_unified_memory_fallback(6 * GIB, 16 * GIB));
        assert!(is_unified_memory_fallback(512 << 20, 16 * GIB));
        assert!(is_unified_memory_fallback(2 * GIB, 16 * GIB));
    }

    #[test]
    fn unified_memory_clamps_total_and_free_by_host_headroom() {
        let sampled = Budget {
            budget: 18 * GIB,
            usage: 2 * GIB,
        };
        let mem = clamp_unified_video_memory(sampled, Some(16 * GIB), Some(8 * GIB));
        assert_eq!(mem.total, 14 * GIB);
        assert_eq!(mem.free, 6 * GIB);

        let monitor_budget = clamp_unified_budget(sampled, Some(3 * GIB));
        assert_eq!(monitor_budget.budget, 3 * GIB);
        assert_eq!(monitor_budget.usage, 2 * GIB);
        assert!(monitor_budget.tight());
    }
}
