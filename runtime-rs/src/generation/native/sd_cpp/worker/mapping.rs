//! Pagefile-backed shared-memory slot reused across passes when capacity fits.
//! The pipe is the ownership barrier for pixels. Only the first, aligned
//! cancellation word is shared concurrently. The worker copies its result over
//! the already consumed input.
use super::{Frame, invalid};
use std::{
    io,
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    ptr,
    sync::atomic::{AtomicU32, Ordering},
};
use uuid::Uuid;
use windows_sys::Win32::{
    Foundation::{
        CloseHandle, ERROR_ALREADY_EXISTS, GetLastError, INVALID_HANDLE_VALUE, WAIT_OBJECT_0,
        WAIT_TIMEOUT,
    },
    System::{
        Memory::{
            CreateFileMappingW, FILE_MAP_ALL_ACCESS, MEMORY_MAPPED_VIEW_ADDRESS, MapViewOfFile,
            OpenFileMappingW, PAGE_READWRITE, UnmapViewOfFile,
        },
        Threading::{
            CreateEventW, EVENT_MODIFY_STATE, INFINITE, OpenEventW, ResetEvent, SetEvent,
            WaitForMultipleObjects, WaitForSingleObject,
        },
    },
};

const HEADER: usize = 4;
const SYNCHRONIZE: u32 = 0x0010_0000;

pub(super) struct Mapping {
    id: Uuid,
    _handle: OwnedHandle,
    cancel_event: OwnedHandle,
    view: MEMORY_MAPPED_VIEW_ADDRESS,
    length: usize,
}

// SAFETY: The mapped view is process-wide. Moving the owner to a Tokio
// thread neither invalidates the view nor creates a second local owner.
// Shared `&Mapping` methods only perform read-only slice borrows or atomic
// operations on the aligned cancellation header; mutation requires `&mut self`.
unsafe impl Send for Mapping {}
unsafe impl Sync for Mapping {}

pub(super) fn local_event() -> io::Result<OwnedHandle> {
    // SAFETY: unnamed manual-reset event, initially non-signaled.
    unsafe {
        let h = CreateEventW(ptr::null(), 1, 0, ptr::null());
        if h.is_null() {
            return Err(io::Error::last_os_error());
        }
        Ok(OwnedHandle::from_raw_handle(h))
    }
}

pub(super) fn signal_event(event: &OwnedHandle) {
    // SAFETY: valid event handle owned by caller.
    unsafe {
        SetEvent(event.as_raw_handle());
    }
}

pub(super) fn wait_event(event: &OwnedHandle, timeout_ms: u32) -> io::Result<bool> {
    // SAFETY: the caller holds the event for this whole wait.
    match unsafe { WaitForSingleObject(event.as_raw_handle(), timeout_ms) } {
        WAIT_OBJECT_0 => Ok(true),
        WAIT_TIMEOUT => Ok(false),
        _ => Err(io::Error::last_os_error()),
    }
}

impl Mapping {
    pub fn map(frame: &Frame, create: bool) -> io::Result<Self> {
        let length = frame.capacity()?;
        let size = length.checked_add(HEADER).ok_or_else(invalid)?;
        let size_u64 = u64::try_from(size).map_err(|_| invalid())?;
        let size_high = (size_u64 >> 32) as u32;
        let size_low = size_u64 as u32;
        let name: Vec<_> = format!("Local\\huiyu-sd-{}", frame.id.simple())
            .encode_utf16()
            .chain([0])
            .collect();
        let event_name: Vec<_> = format!("Local\\huiyu-sd-ev-{}", frame.id.simple())
            .encode_utf16()
            .chain([0])
            .collect();
        // SAFETY: The UTF-16 names are NUL-terminated. Keep the creator handles open
        // so the names survive until the peer has opened its own handles.
        unsafe {
            let handle = if create {
                let h = CreateFileMappingW(
                    INVALID_HANDLE_VALUE,
                    ptr::null(),
                    PAGE_READWRITE,
                    size_high,
                    size_low,
                    name.as_ptr(),
                );
                if !h.is_null() && GetLastError() == ERROR_ALREADY_EXISTS {
                    CloseHandle(h);
                    return Err(invalid());
                }
                h
            } else {
                OpenFileMappingW(FILE_MAP_ALL_ACCESS, 0, name.as_ptr())
            };
            if handle.is_null() {
                return Err(io::Error::last_os_error());
            }
            let view = MapViewOfFile(handle, FILE_MAP_ALL_ACCESS, 0, 0, size);
            let handle = OwnedHandle::from_raw_handle(handle);
            if view.Value.is_null() {
                return Err(io::Error::last_os_error());
            }
            let ev = if create {
                let h = CreateEventW(ptr::null(), 1, 0, event_name.as_ptr());
                if !h.is_null() && GetLastError() == ERROR_ALREADY_EXISTS {
                    CloseHandle(h);
                    UnmapViewOfFile(view);
                    return Err(invalid());
                }
                h
            } else {
                OpenEventW(EVENT_MODIFY_STATE | SYNCHRONIZE, 0, event_name.as_ptr())
            };
            if ev.is_null() {
                let err = io::Error::last_os_error();
                UnmapViewOfFile(view);
                return Err(err);
            }
            let cancel_event = OwnedHandle::from_raw_handle(ev);
            Ok(Self {
                id: frame.id,
                _handle: handle,
                cancel_event,
                view,
                length,
            })
        }
    }

    pub fn id(&self) -> Uuid {
        self.id
    }

    pub fn capacity(&self) -> usize {
        self.length
    }

    pub fn cancel(&self) -> &AtomicU32 {
        // SAFETY: page-aligned, initially zero, reserved for atomic access.
        unsafe { &*self.view.Value.cast::<AtomicU32>() }
    }

    pub fn reset_cancel(&self) {
        self.cancel().store(0, Ordering::Release);
        // SAFETY: valid manual-reset event handle owned by `self`.
        unsafe {
            ResetEvent(self.cancel_event.as_raw_handle());
        }
    }

    pub fn stop(&self) {
        self.cancel().store(1, Ordering::Release);
        // SAFETY: valid manual-reset event handle owned by `self`.
        unsafe {
            SetEvent(self.cancel_event.as_raw_handle());
        }
    }

    /// Blocks with zero polling until either `stop()` signals the kernel cancel
    /// event (returns `true`) or `done` is signaled (returns `false`).
    pub fn wait_cancel_or_done(&self, done: &OwnedHandle) -> io::Result<bool> {
        if self.cancel().load(Ordering::Acquire) != 0 {
            return Ok(true);
        }
        let handles = [self.cancel_event.as_raw_handle(), done.as_raw_handle()];
        // SAFETY: both handles remain live for the duration of this blocking wait.
        let status = unsafe { WaitForMultipleObjects(2, handles.as_ptr(), 0, INFINITE) };
        match status {
            WAIT_OBJECT_0 => Ok(true),
            status if status == WAIT_OBJECT_0 + 1 => Ok(false),
            _ => Err(io::Error::last_os_error()),
        }
    }

    pub fn write(&mut self, offset: usize, data: &[u8]) -> io::Result<()> {
        if offset
            .checked_add(data.len())
            .is_none_or(|end| end > self.length)
        {
            return Err(invalid());
        }
        // SAFETY: checked range, disjoint header, source never aliases this view.
        unsafe {
            ptr::copy_nonoverlapping(
                data.as_ptr(),
                self.view.Value.cast::<u8>().add(HEADER + offset),
                data.len(),
            );
        }
        Ok(())
    }

    pub fn read(&self, offset: usize, size: usize) -> io::Result<&[u8]> {
        if offset.checked_add(size).is_none_or(|end| end > self.length) {
            return Err(invalid());
        }
        // SAFETY: the mapping is live for this borrow. The producer has
        // handed off the pixels over the pipe and may no longer mutate them.
        Ok(unsafe {
            std::slice::from_raw_parts(self.view.Value.cast::<u8>().add(HEADER + offset), size)
        })
    }
}

impl Drop for Mapping {
    fn drop(&mut self) {
        // SAFETY: this is the unique owner of this process's view.
        unsafe {
            UnmapViewOfFile(self.view);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    #[test]
    fn views_share_only_the_declared_bytes_and_cancellation_word() {
        let frame = Frame {
            id: Uuid::new_v4(),
            output: [8, 4],
            input: Some([9, 4]),
            mask: false,
            ref_images: Vec::new(),
        };
        let mut parent = Mapping::map(&frame, true).unwrap();
        assert!(Mapping::map(&frame, true).is_err());
        let mut child = Mapping::map(&frame, false).unwrap();
        parent.write(0, &[12; 108]).unwrap();
        assert_eq!(child.read(0, 108).unwrap(), &[12; 108]);
        assert!(child.write(108, &[1]).is_err());
        assert!(parent.read(usize::MAX, 2).is_err());
        child.write(0, &[24; 96]).unwrap();
        assert_eq!(parent.read(0, 96).unwrap(), &[24; 96]);
        assert_eq!(child.cancel().load(Ordering::Acquire), 0);
        parent.stop();
        assert_eq!(child.cancel().load(Ordering::Acquire), 1);
        drop(child);
        drop(parent);
        assert!(Mapping::map(&frame, false).is_err());
    }

    #[test]
    fn kernel_event_wakes_cancel_watcher_in_microseconds() {
        use std::sync::{Arc, Barrier};
        use std::time::{Duration, Instant};

        let frame = Frame {
            id: Uuid::new_v4(),
            output: [8, 4],
            input: None,
            mask: false,
            ref_images: Vec::new(),
        };
        let parent = Mapping::map(&frame, true).unwrap();
        let child = Mapping::map(&frame, false).unwrap();

        // 1. Measure old park_timeout(2ms) polling wakeup latency (5 trials).
        let mut poll_us = Vec::new();
        for _ in 0..5 {
            parent.reset_cancel();
            let ready = Arc::new(Barrier::new(2));
            let r = ready.clone();
            let flag = Arc::new(std::sync::atomic::AtomicU32::new(0));
            let f = flag.clone();
            let t = std::thread::spawn(move || {
                r.wait();
                while f.load(Ordering::Acquire) == 0 {
                    std::thread::park_timeout(Duration::from_millis(2));
                }
                Instant::now()
            });
            ready.wait();
            std::thread::sleep(Duration::from_millis(3));
            let sent = Instant::now();
            flag.store(1, Ordering::Release);
            let woke = t.join().unwrap();
            poll_us.push(woke.saturating_duration_since(sent).as_micros());
        }

        // 2. Measure new Windows Event WaitForMultipleObjects wakeup latency (5 trials).
        let mut ev_us = Vec::new();
        for _ in 0..5 {
            parent.reset_cancel();
            let done = local_event().unwrap();
            let ready = Arc::new(Barrier::new(2));
            let r = ready.clone();
            let woke = std::thread::scope(|scope| {
                let handle = scope.spawn(|| {
                    r.wait();
                    let cancelled = child.wait_cancel_or_done(&done).unwrap();
                    (cancelled, Instant::now())
                });
                ready.wait();
                std::thread::sleep(Duration::from_millis(3));
                let sent = Instant::now();
                parent.stop();
                let (cancelled, woke_at) = handle.join().unwrap();
                assert!(cancelled);
                woke_at.saturating_duration_since(sent).as_micros()
            });
            ev_us.push(woke);
        }

        // 3. Verify done-event path returns false cleanly after reset_cancel.
        parent.reset_cancel();
        let done = local_event().unwrap();
        signal_event(&done);
        assert!(!child.wait_cancel_or_done(&done).unwrap());

        let avg_poll = poll_us.iter().sum::<u128>() / poll_us.len() as u128;
        let avg_ev = ev_us.iter().sum::<u128>() / ev_us.len() as u128;
        eprintln!(
            "[EMPIRICAL] SHM cancel wakeup: park_timeout(2ms) avg={avg_poll} us ({poll_us:?}) vs WinEvent avg={avg_ev} us ({ev_us:?}) ({:.1}x)",
            avg_poll as f64 / (avg_ev.max(1) as f64)
        );
        assert!(avg_ev < 2_000, "kernel event wakeup should be sub-2ms, got {avg_ev}us");
    }
}
