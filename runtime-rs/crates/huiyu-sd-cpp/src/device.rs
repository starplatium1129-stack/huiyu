//! CUDA and NVML observations only. Probing free memory must not create a model context.
#[cfg(windows)]
use std::sync::LazyLock;

pub const GIB: u64 = 1 << 30;

pub fn supports_gpu_memory(backend: &str) -> bool {
    backend.starts_with("cuda") || backend.starts_with("vulkan")
}

#[cfg(windows)]
pub struct CudaDevice {
    vram_bytes: u64,
    pub capability: Option<(i32, i32)>,
}

#[cfg(windows)]
pub(crate) fn cuda_driver() -> Option<&'static libloading::os::windows::Library> {
    use libloading::os::windows::{LOAD_LIBRARY_SEARCH_SYSTEM32, Library};

    // Keep the initialized driver loaded for warm jobs. CUDA's device ordinals
    // match the server's CUDA visibility and ordering, unlike nvidia-smi's indices.
    static DRIVER: LazyLock<Option<Library>> = LazyLock::new(|| {
        // SAFETY: load the system CUDA driver and use its documented ABI.
        unsafe {
            let driver = Library::load_with_flags("nvcuda.dll", LOAD_LIBRARY_SEARCH_SYSTEM32).ok()?;
            let init = driver.get::<unsafe extern "system" fn(u32) -> i32>(b"cuInit\0").ok()?;
            (init(0) == 0).then_some(driver)
        }
    });

    DRIVER.as_ref()
}

#[cfg(windows)]
pub fn cuda_device(backend: &str) -> Option<CudaDevice> {
    let ordinal = backend.strip_prefix("cuda")?.parse::<i32>().ok()?;
    let driver = cuda_driver()?;
    let mut device = 0;
    let mut bytes = 0usize;
    // SAFETY: these are the driver's ABI signatures and both output pointers are valid.
    unsafe {
        let get_device = driver.get::<unsafe extern "system" fn(*mut i32, i32) -> i32>(b"cuDeviceGet\0").ok()?;
        let total_mem = driver.get::<unsafe extern "system" fn(*mut usize, i32) -> i32>(b"cuDeviceTotalMem_v2\0").ok()?;
        if get_device(&mut device, ordinal) != 0 || total_mem(&mut bytes, device) != 0 {
            return None;
        }
        let capability = driver
            .get::<unsafe extern "system" fn(*mut i32, *mut i32, i32) -> i32>(b"cuDeviceComputeCapability\0")
            .ok()
            .and_then(|get| {
                let (mut major, mut minor) = (0, 0);
                (get(&mut major, &mut minor, device) == 0).then_some((major, minor))
            });
        Some(CudaDevice { vram_bytes: bytes as u64, capability })
    }
}

#[cfg(windows)]
pub fn primary_gpu_memory() -> (&'static str, Option<u64>, Option<u64>) {
    if let Some(total) = cuda_vram_bytes("cuda0") {
        return ("cuda0", Some(total), cuda_free_bytes("cuda0"));
    }
    match crate::dxgi::vulkan_memory("vulkan0") {
        Some(memory) => ("vulkan0", Some(memory.total), Some(memory.free)),
        None => ("vulkan0", None, None),
    }
}

#[cfg(not(windows))]
pub fn primary_gpu_memory() -> (&'static str, Option<u64>, Option<u64>) {
    ("cuda0", None, None)
}

#[cfg(windows)]
pub fn cuda_vram_bytes(backend: &str) -> Option<u64> {
    if backend.starts_with("vulkan") {
        return crate::dxgi::vulkan_memory(backend).map(|memory| memory.total);
    }
    cuda_device(backend).map(|device| device.vram_bytes)
}

#[cfg(not(windows))]
pub fn cuda_vram_bytes(_backend: &str) -> Option<u64> {
    None
}

#[cfg(windows)]
pub fn cuda_free_bytes(backend: &str) -> Option<u64> {
    if backend.starts_with("vulkan") {
        return crate::dxgi::vulkan_memory(backend).map(|memory| memory.free);
    }
    use libloading::os::windows::{LOAD_LIBRARY_SEARCH_SYSTEM32, Library};
    use std::ffi::{c_char, c_void};

    #[repr(C)]
    #[derive(Default)]
    struct Memory { total: u64, free: u64, used: u64 }

    // NVML observes memory without creating a CUDA context in the gateway.
    static NVML: LazyLock<Option<Library>> = LazyLock::new(|| unsafe {
        let lib = Library::load_with_flags("nvml.dll", LOAD_LIBRARY_SEARCH_SYSTEM32).ok()?;
        let init = lib.get::<unsafe extern "C" fn() -> i32>(b"nvmlInit_v2\0").ok()?;
        (init() == 0).then_some(lib)
    });
    let ordinal = backend.strip_prefix("cuda")?.parse::<i32>().ok()?;
    let cuda = cuda_driver()?;
    let nvml = NVML.as_ref()?;
    let mut device = 0;
    let mut pci = [0 as c_char; 32];
    let mut handle = std::ptr::null_mut::<c_void>();
    let mut memory = Memory::default();
    // Match the CUDA device by PCI address, since NVML indices can differ from CUDA ordinals.
    unsafe {
        let get_device = cuda.get::<unsafe extern "system" fn(*mut i32, i32) -> i32>(b"cuDeviceGet\0").ok()?;
        let get_bus = cuda.get::<unsafe extern "system" fn(*mut c_char, i32, i32) -> i32>(b"cuDeviceGetPCIBusId\0").ok()?;
        let get_handle = nvml.get::<unsafe extern "C" fn(*const c_char, *mut *mut c_void) -> i32>(b"nvmlDeviceGetHandleByPciBusId_v2\0").ok()?;
        let get_memory = nvml.get::<unsafe extern "C" fn(*mut c_void, *mut Memory) -> i32>(b"nvmlDeviceGetMemoryInfo\0").ok()?;
        if get_device(&mut device, ordinal) != 0 || get_bus(pci.as_mut_ptr(), pci.len() as i32, device) != 0
            || get_handle(pci.as_ptr(), &mut handle) != 0 || handle.is_null() || get_memory(handle, &mut memory) != 0
            || memory.total == 0 || memory.free > memory.total
        {
            return None;
        }
    }
    Some(memory.free)
}

#[cfg(not(windows))]
pub fn cuda_free_bytes(_backend: &str) -> Option<u64> { None }

#[cfg(windows)]
pub fn compressed_driver_supported() -> bool {
    use libloading::os::windows::{LOAD_LIBRARY_SEARCH_SYSTEM32, Library};
    static SUPPORTED: std::sync::LazyLock<bool> = std::sync::LazyLock::new(|| unsafe {
        let Ok(driver) = Library::load_with_flags("nvcuda.dll", LOAD_LIBRARY_SEARCH_SYSTEM32) else { return false; };
        let Ok(version) = driver.get::<unsafe extern "system" fn(*mut i32) -> i32>(b"cuDriverGetVersion") else { return false; };
        let mut value = 0;
        version(&mut value) == 0 && value >= 12080
    });
    *SUPPORTED
}

#[cfg(windows)]
fn query_memory_status() -> Option<(u64, u64, u64)> {
    #[repr(C)]
    struct MemoryStatus {
        length: u32,
        load: u32,
        total: u64,
        available: u64,
        page_total: u64,
        page_available: u64,
        virtual_total: u64,
        virtual_available: u64,
        extended: u64,
    }
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GlobalMemoryStatusEx(status: *mut MemoryStatus) -> i32;
    }
    let mut status = MemoryStatus {
        length: std::mem::size_of::<MemoryStatus>() as u32,
        load: 0,
        total: 0,
        available: 0,
        page_total: 0,
        page_available: 0,
        virtual_total: 0,
        virtual_available: 0,
        extended: 0,
    };
    (unsafe { GlobalMemoryStatusEx(&mut status) } != 0)
        .then_some((status.total, status.available, status.page_available))
}

#[cfg(windows)]
pub(crate) fn host_memory_total() -> Option<u64> {
    query_memory_status().map(|(total, _, _)| total)
}

#[cfg(windows)]
pub(crate) fn host_memory_available() -> Option<u64> {
    query_memory_status().map(|(_, phys, commit)| phys.min(commit))
}

#[cfg(windows)]
pub fn available_commit() -> Option<u64> {
    query_memory_status().map(|(_, _, commit)| commit)
}

#[cfg(not(windows))]
pub fn available_commit() -> Option<u64> {
    None
}
