//! Checked local files and leases shared by the runtime distributors.
use huiyu_core::error::{ApiError, Result};
use serde::Deserialize;
use std::{
    fs::{self, File, Metadata, OpenOptions},
    io,
    path::{Component, Path},
};
use tokio_util::sync::CancellationToken;

#[derive(Clone, Deserialize)]
pub struct PinnedFile {
    pub path: String,
    pub bytes: u64,
    pub sha256: String,
}

impl PinnedFile {
    pub(crate) fn valid(&self) -> bool {
        self.bytes > 0
            && self.sha256.len() == 64
            && self.sha256.bytes().all(|byte| byte.is_ascii_hexdigit())
    }

    pub fn present(&self, root: &Path) -> bool {
        checked_file(&root.join(&self.path)).is_ok_and(|meta| meta.len() == self.bytes)
    }

    pub fn verify(&self, root: &Path, cancel: &CancellationToken) -> Result<FileLease> {
        self.verify_file(root, cancel, false)
    }

    pub fn verify_full(&self, root: &Path, cancel: &CancellationToken) -> Result<FileLease> {
        self.verify_file(root, cancel, true)
    }

    fn verify_file(
        &self,
        root: &Path,
        cancel: &CancellationToken,
        full: bool,
    ) -> Result<FileLease> {
        let path = root.join(&self.path);
        let mut lease = FileLease::open(&path)?;
        if lease.file.metadata()?.len() != self.bytes {
            return Err(integrity(&self.path));
        }
        if full {
            let before = crate::fast_trust::Fingerprint::of(&lease.file)?;
            if crate::fast_trust::full_sha256(&mut lease.file, cancel)? != self.sha256
                || crate::fast_trust::Fingerprint::of(&lease.file)? != before
            {
                return Err(integrity(&self.path));
            }
        } else {
            crate::fast_trust::verify_or_trust(&path, &mut lease.file, Some(&self.sha256), cancel)
                .map_err(|error| {
                    if error.code == "NATIVE_INTEGRITY_FAILED" {
                        integrity(&self.path)
                    } else {
                        error
                    }
                })?;
        }
        Ok(lease)
    }
}

pub(crate) fn integrity(path: &str) -> ApiError {
    ApiError::new(
        409,
        "ONNX_INTEGRITY_FAILED",
        format!("ONNX 文件尺寸或 SHA-256 不符：{path}"),
    )
}

pub fn stopped(cancel: &CancellationToken) -> Result<()> {
    if cancel.is_cancelled() {
        return Err(ApiError::new(499, "ABORT_ERR", "ONNX 推理已取消"));
    }
    Ok(())
}

pub fn reparse(meta: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    meta.file_type().is_symlink()
}

fn unsafe_path() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidInput,
        "ONNX path contains a link or an unexpected entry",
    )
}

pub fn checked_file(path: &Path) -> io::Result<Metadata> {
    check_parents(path)?;
    let meta = fs::symlink_metadata(path)?;
    if reparse(&meta) || !meta.is_file() {
        return Err(unsafe_path());
    }
    Ok(meta)
}

pub fn check_parents(path: &Path) -> io::Result<()> {
    if !path.is_absolute() || path.components().any(|part| part == Component::ParentDir) {
        return Err(unsafe_path());
    }
    for parent in path
        .ancestors()
        .skip(1)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
    {
        let meta = fs::symlink_metadata(parent)?;
        if reparse(&meta) || !meta.is_dir() {
            return Err(unsafe_path());
        }
    }
    Ok(())
}

pub struct FileLease {
    pub file: File,
    #[cfg(windows)]
    _directories: Vec<File>,
}

#[cfg(windows)]
pub fn pin_parents(path: &Path) -> io::Result<Vec<File>> {
    use std::os::windows::fs::OpenOptionsExt;
    check_parents(path)?;
    let mut pins = Vec::new();
    for parent in path
        .ancestors()
        .skip(1)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
    {
        let dir = OpenOptions::new()
            .read(true)
            .share_mode(1 | 2)
            .custom_flags(0x0200_0000 | 0x0020_0000) // Backup semantics and open reparse point.
            .open(parent)?;
        let meta = dir.metadata()?;
        if reparse(&meta) || !meta.is_dir() {
            return Err(unsafe_path());
        }
        pins.push(dir);
    }
    Ok(pins)
}

impl FileLease {
    pub fn open(path: &Path) -> Result<Self> {
        #[cfg(not(windows))]
        checked_file(path)?;
        let mut options = OpenOptions::new();
        options.read(true);
        #[cfg(windows)]
        let directories = {
            use std::os::windows::fs::OpenOptionsExt;
            const OPEN_REPARSE: u32 = 0x0020_0000;
            options.share_mode(1).custom_flags(OPEN_REPARSE);
            pin_parents(path)?
        };
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
        }
        let file = options.open(path)?;
        let meta = file.metadata()?;
        if reparse(&meta) || !meta.is_file() {
            return Err(unsafe_path().into());
        }
        Ok(Self {
            file,
            #[cfg(windows)]
            _directories: directories,
        })
    }
}
