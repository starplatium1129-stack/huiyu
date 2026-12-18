//! Physical and commit availability used for local voice worker retention.
const GIB: u64 = 1 << 30;

const VOICE_HEADROOM_MIN_PHYS_BYTES: u64 = 6 * GIB;
const VOICE_HEADROOM_MIN_COMMIT_BYTES: u64 = 6 * GIB;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct HostMemorySnapshot {
    pub total_phys: u64,
    pub avail_phys: u64,
    pub avail_commit: u64,
}

#[cfg(windows)]
pub fn host_memory_snapshot() -> Option<HostMemorySnapshot> {
    #[repr(C)]
    struct MemoryStatus {
        length: u32,
        load: u32,
        total_phys: u64,
        avail_phys: u64,
        total_page: u64,
        avail_page: u64,
        total_virtual: u64,
        avail_virtual: u64,
        extended: u64,
    }
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GlobalMemoryStatusEx(status: *mut MemoryStatus) -> i32;
    }
    let mut status = MemoryStatus {
        length: std::mem::size_of::<MemoryStatus>() as u32,
        load: 0,
        total_phys: 0,
        avail_phys: 0,
        total_page: 0,
        avail_page: 0,
        total_virtual: 0,
        avail_virtual: 0,
        extended: 0,
    };
    (unsafe { GlobalMemoryStatusEx(&mut status) } != 0).then_some(HostMemorySnapshot {
        total_phys: status.total_phys,
        avail_phys: status.avail_phys,
        avail_commit: status.avail_page,
    })
}

#[cfg(not(windows))]
pub fn host_memory_snapshot() -> Option<HostMemorySnapshot> {
    None
}

pub fn voice_host_headroom(host: Option<HostMemorySnapshot>) -> bool {
    host.is_some_and(|mem| {
        mem.total_phys >= 23 * GIB
            && mem.avail_phys >= VOICE_HEADROOM_MIN_PHYS_BYTES
            && mem.avail_commit >= VOICE_HEADROOM_MIN_COMMIT_BYTES
    })
}

pub fn voice_memory_headroom() -> bool {
    voice_host_headroom(host_memory_snapshot())
}
