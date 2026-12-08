//! A fresh pagefile-backed mapping per pass. The pipe is the ownership
//! barrier for pixels. Only the first, aligned cancellation word is shared
//! concurrently. The worker copies its result over the already consumed input.
use super::{Frame, invalid};
use std::{
    io,
    os::windows::io::{FromRawHandle, OwnedHandle},
    ptr,
    sync::atomic::{AtomicU32, Ordering},
};
use windows_sys::Win32::{
    Foundation::{CloseHandle, ERROR_ALREADY_EXISTS, GetLastError, INVALID_HANDLE_VALUE},
    System::Memory::{
        CreateFileMappingW, FILE_MAP_ALL_ACCESS, MEMORY_MAPPED_VIEW_ADDRESS, MapViewOfFile,
        OpenFileMappingW, PAGE_READWRITE, UnmapViewOfFile,
    },
};

const HEADER: usize = 4;

pub(super) struct Mapping {
    _handle: OwnedHandle,
    view: MEMORY_MAPPED_VIEW_ADDRESS,
    length: usize,
}

// SAFETY: The mapped view is process-wide. Moving the owner to a Tokio
// thread neither invalidates the view nor creates a second local owner.
unsafe impl Send for Mapping {}

impl Mapping {
    pub fn map(frame: &Frame, create: bool) -> io::Result<Self> {
        let length = frame.capacity()?;
        let size = length + HEADER;
        let name: Vec<_> = format!("Local\\huiyu-sd-{}", frame.id.simple())
            .encode_utf16()
            .chain([0])
            .collect();
        // SAFETY: The UTF-16 name is terminated. Keep the creator handle open
        // so the name survives until the peer has opened its own handle.
        unsafe {
            let handle = if create {
                let h = CreateFileMappingW(
                    INVALID_HANDLE_VALUE,
                    ptr::null(),
                    PAGE_READWRITE,
                    0,
                    size as u32,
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
            Ok(Self {
                _handle: handle,
                view,
                length,
            })
        }
    }

    pub fn cancel(&self) -> &AtomicU32 {
        // SAFETY: page-aligned, initially zero, reserved for atomic access.
        unsafe { &*self.view.Value.cast::<AtomicU32>() }
    }

    pub fn stop(&self) {
        self.cancel().store(1, Ordering::Release);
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
}
