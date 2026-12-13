//! DXGI accounts memory per process. Query from the model worker, never the gateway.
use super::server::{GIB, cuda_driver};
use serde::{Deserialize, Serialize};
use std::ffi::c_char;
use windows::Win32::{
    Foundation::LUID,
    Graphics::Dxgi::{
        CreateDXGIFactory1, DXGI_MEMORY_SEGMENT_GROUP_LOCAL, DXGI_QUERY_VIDEO_MEMORY_INFO,
        IDXGIAdapter3, IDXGIFactory4,
    },
};

#[derive(Clone, Copy, Serialize, Deserialize)]
pub(super) struct Budget {
    pub budget: u64,
    pub usage: u64,
}

impl Budget {
    pub fn tight(self) -> bool {
        self.budget.saturating_sub(self.usage) < 2 * GIB
    }
}

pub(super) struct Monitor {
    adapter: IDXGIAdapter3,
    node: u32,
}

impl Monitor {
    pub fn open(backend: &str) -> Option<Self> {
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
            })
        }
    }

    pub fn sample(&self) -> Option<Budget> {
        let mut info = DXGI_QUERY_VIDEO_MEMORY_INFO::default();
        // SAFETY: the adapter is held for this call and info is writable.
        unsafe {
            self.adapter
                .QueryVideoMemoryInfo(self.node, DXGI_MEMORY_SEGMENT_GROUP_LOCAL, &mut info)
                .ok()?;
        }
        (info.Budget != 0).then_some(Budget {
            budget: info.Budget,
            usage: info.CurrentUsage,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore = "requires a CUDA device on a Windows WDDM driver"]
    fn cuda_luid_resolves_to_local_process_budget() {
        let monitor = Monitor::open("cuda0").expect("CUDA adapter LUID");
        assert!(monitor.sample().expect("DXGI local budget").budget > 0);
        assert!(Monitor::open("cuda2147483647").is_none());
    }
}
