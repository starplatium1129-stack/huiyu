//! Optional Linux tmpfs handoff. Only the private worker knows this slot, and
//! stdout publishes a result after the writer releases its mapping.
use super::{output, protocol_error};
use crate::error::Result;
use crate::frame_operator::{CpuFrameOperator, FrameOperator, RgbFrame};
use serde_json::Value;
use std::{fs::File, sync::Arc};

const CAPACITY: usize = 32 * 1024 * 1024;

pub(super) struct Slot {
    directory: tempfile::TempDir,
    file: File,
}

impl Slot {
    pub(super) fn open() -> std::io::Result<Self> {
        #[cfg(target_os = "linux")]
        {
            Self::open_in(std::path::Path::new("/dev/shm"))
        }
        #[cfg(not(target_os = "linux"))]
        {
            Err(std::io::Error::new(
                std::io::ErrorKind::Unsupported,
                "shared frame slot requires Linux tmpfs",
            ))
        }
    }

    #[cfg(target_os = "linux")]
    fn open_in(root: &std::path::Path) -> std::io::Result<Self> {
        use std::os::{
            fd::AsRawFd,
            unix::fs::{OpenOptionsExt, PermissionsExt},
        };
        let directory = tempfile::Builder::new()
            .prefix("huiyu-private-frames-")
            .permissions(std::fs::Permissions::from_mode(0o700))
            .tempdir_in(root)?;
        let file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(directory.path().join("output.rgba"))?;
        // Reserve backing pages before mmap. A sparse mapping on a small
        // tmpfs can SIGBUS even when set_len succeeds.
        // SAFETY: this live regular fd and constant size are owned here.
        let status = unsafe { libc::posix_fallocate(file.as_raw_fd(), 0, CAPACITY as libc::off_t) };
        if status != 0 {
            return Err(std::io::Error::from_raw_os_error(status));
        }
        Ok(Self { directory, file })
    }
    pub(super) fn path(&self) -> std::path::PathBuf {
        self.directory.path().join("output.rgba")
    }
    pub(super) fn encode(&self, spec: Shape) -> Result<Arc<Vec<u8>>> {
        // SAFETY: current protocol has exactly one child writer. It drops its
        // map before sending the JSON result and cannot receive a new generate
        // until this encode completes and Rust observes ready. This owner
        // keeps the preallocated file open for the map's entire lifetime.
        let map = unsafe {
            memmap2::MmapOptions::new()
                .len(spec.bytes)
                .map(&self.file)?
        };
        CpuFrameOperator
            .png(
                RgbFrame {
                    width: spec.width,
                    height: spec.height,
                    channels: spec.channels as u8,
                    pixels: &map,
                },
                output::MAX_PNG_BYTES,
            )
            .map(Arc::new)
    }
}

#[derive(Clone, Copy)]
pub(super) struct Shape {
    width: u32,
    height: u32,
    channels: u32,
    bytes: usize,
}
impl Shape {
    pub(super) fn parse(value: &Value) -> Result<Self> {
        let dim = |name| {
            value[name]
                .as_u64()
                .filter(|v| (1..=4096).contains(v))
                .map(|v| v as u32)
                .ok_or_else(protocol_error)
        };
        if value["version"] != 1 {
            return Err(protocol_error());
        }
        let width = dim("width")?;
        let height = dim("height")?;
        let channels = dim("channels")?;
        if !matches!(channels, 3 | 4) {
            return Err(protocol_error());
        }
        let bytes = width as usize * height as usize * channels as usize;
        if bytes > CAPACITY || value["bytes"].as_u64() != Some(bytes as u64) {
            return Err(protocol_error());
        }
        Ok(Self {
            width,
            height,
            channels,
            bytes,
        })
    }
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;
    #[test]
    fn python_mmap_round_trip_preserves_pixels_and_bounds() {
        let area = tempfile::tempdir().unwrap();
        let slot = Slot::open_in(area.path()).unwrap();
        let status = std::process::Command::new("python3").args(["-c",
            "import mmap,sys\nwith open(sys.argv[1],'r+b') as f, mmap.mmap(f.fileno(),6) as m: m[:] = bytes([1,2,3,199,12,8])"
        ]).arg(slot.path()).status().unwrap();
        assert!(status.success());
        let shape = Shape::parse(
            &serde_json::json!({"version":1,"width":2,"height":1,"channels":3,"bytes":6}),
        )
        .unwrap();
        let bytes = slot.encode(shape).unwrap();
        let picture = image::load_from_memory(&bytes).unwrap().into_rgb8();
        assert_eq!(picture.as_raw(), &[1, 2, 3, 199, 12, 8]);
        assert!(
            Shape::parse(
                &serde_json::json!({"version":1,"width":4096,"height":4096,"channels":4,"bytes":2})
            )
            .is_err()
        );
    }
}
