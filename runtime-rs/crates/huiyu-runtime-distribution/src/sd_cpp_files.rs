//! Checked sd.cpp artifacts. Windows holds the opened file and its ancestors;
//! other platforms rehash the file during execution instead of promising a lock.
use huiyu_core::error::{ApiError, Result};
use std::{fs::File, path::{Path, PathBuf}};
#[cfg(not(windows))]
use std::io::Read;
use tokio_util::sync::CancellationToken;

pub struct FileLease {
    path: PathBuf,
    #[cfg(not(windows))]
    sha256: String,
    identity: Option<crate::file_identity::Identity>,
    _handle: Option<File>,
    _ancestors: Vec<File>,
    locked: bool,
}

impl FileLease {
    pub fn path(&self) -> &Path {
        &self.path
    }

    #[cfg(windows)]
    pub fn handle(&self) -> Option<&File> {
        self._handle.as_ref()
    }

    #[cfg(all(windows, any(test, feature = "test-support")))]
    pub fn identity(&self) -> Option<&crate::file_identity::Identity> {
        self.identity.as_ref()
    }

    pub fn valid(&self) -> bool {
        if !self.locked || self._handle.is_none() {
            return false;
        }
        let Some(expected) = &self.identity else {
            return false;
        };
        // Re-verify the path still resolves to the exact same opened file ID (no reparse/path swap).
        if std::fs::symlink_metadata(&self.path)
            .ok()
            .is_none_or(|meta| !meta.is_file() || meta.file_type().is_symlink())
        {
            return false;
        }
        let Ok(current) = File::open(&self.path) else {
            return false;
        };
        crate::file_identity::opened(&current)
            .ok()
            .is_some_and(|id| id == *expected)
    }
}

pub fn reject_reparse_chain(root: &Path, path: &Path) -> Result<()> {
    path.strip_prefix(root).map_err(|_| {
        ApiError::new(503, "MODEL_INCOMPLETE", "原生文件路径超出模型根目录。")
    })?;
    for current in path.ancestors().filter(|path| path.parent().is_some()) {
        let meta = std::fs::symlink_metadata(current)?;
        let mut linked = meta.file_type().is_symlink();
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            linked |= (meta.file_attributes() & 0x0400) != 0;
        }
        if linked {
            return Err(ApiError::new(
                503,
                "MODEL_INVALID",
                format!("原生路径包含链接或重解析点：{}", current.display()),
            ));
        }
    }
    Ok(())
}

#[cfg(not(windows))]
fn hash_reader_cancellable(mut reader: impl Read, cancel: &CancellationToken) -> Result<String> {
    // aws-lc-rs uses hardware SHA-NI/AVX2 assembly even in unoptimized dev builds.
    let mut hasher = aws_lc_rs::digest::Context::new(&aws_lc_rs::digest::SHA256);
    let mut buf = vec![0u8; 4 * 1024 * 1024];
    loop {
        if cancel.is_cancelled() {
            return Err(ApiError::new(499, "ABORT_ERR", "独立推理已取消"));
        }
        let n = reader.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finish().as_ref()))
}

#[cfg(windows)]
fn pin_ancestors(path: &Path) -> Option<Vec<File>> {
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
    // Pin every ancestor directory with FILE_SHARE_READ | FILE_SHARE_WRITE (denying DELETE)
    // and FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT so ancestors cannot be
    // deleted, renamed, or reparse-swapped while sd-server loads assets by path.
    let mut handles = Vec::new();
    let mut cur = path.parent();
    while let Some(dir) = cur {
        if dir.parent().is_none() {
            break;
        }
        let meta = std::fs::symlink_metadata(dir).ok()?;
        if !meta.is_dir() || (meta.file_attributes() & 0x0400) != 0 {
            return None;
        }
        let handle = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(1 | 2)
            .custom_flags(0x0200_0000 | 0x0020_0000)
            .open(dir)
            .ok()?;
        let info = handle.metadata().ok()?;
        if !info.is_dir() || info.file_attributes() & 0x0400 != 0 {
            return None;
        }
        handles.push(handle);
        cur = dir.parent();
    }
    Some(handles)
}

#[cfg(not(windows))]
fn pin_ancestors(_path: &Path) -> Option<Vec<File>> {
    None
}

pub fn open_pinned_file(path: &Path) -> Result<(File, Vec<File>)> {
    let meta = std::fs::symlink_metadata(path)?;
    let mut linked = meta.file_type().is_symlink();
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        linked |= (meta.file_attributes() & 0x0400) != 0;
    }
    if linked || !meta.is_file() {
        return Err(ApiError::new(
            503,
            "MODEL_INVALID",
            format!("原生文件不可为符号链接：{}", path.display()),
        ));
    }

    #[cfg(windows)]
    {
        use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
        let anc = pin_ancestors(path).ok_or_else(|| {
            ApiError::new(
                503,
                "MODEL_INVALID",
                format!("无法锁定原生文件所在目录链：{}", path.display()),
            )
        })?;
        let f = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(1)
            .custom_flags(0x0020_0000)
            .open(path)
            .map_err(|_| {
                ApiError::new(
                    503,
                    "MODEL_INVALID",
                    format!(
                        "无法以只读独占共享模式锁定原生文件（可能正被外部写入）：{}",
                        path.file_name().unwrap_or_default().to_string_lossy()
                    ),
                )
            })?;
        let meta = f.metadata()?;
        if !meta.is_file() || meta.file_attributes() & 0x0400 != 0 {
            return Err(ApiError::new(503, "MODEL_INVALID", "原生文件不可为符号链接。"));
        }
        Ok((f, anc))
    }
    #[cfg(not(windows))]
    Ok((crate::verified_file::FileLease::open(path)?.file, Vec::new()))
}

pub fn acquire_file_lease(path: &Path, expected_sha: &str, cancel: &CancellationToken) -> Result<FileLease> {
    acquire_hashed_lease(path, Some(expected_sha), None, cancel).map(|(lease, _)| lease)
}

#[cfg(windows)]
pub fn acquire_trusted_graph_lease(path: &Path, source_sha: &str) -> Option<FileLease> {
    let (file, ancestors) = open_pinned_file(path).ok()?;
    if !crate::fast_trust::trusted_graph(path, &file, source_sha) {
        return None;
    }
    Some(FileLease {
        path: path.to_owned(),
        identity: Some(crate::file_identity::opened(&file).ok()?),
        _handle: Some(file),
        _ancestors: ancestors,
        locked: true,
    })
}

pub fn acquire_hashed_lease(
    path: &Path,
    expected_sha: Option<&str>,
    max_bytes: Option<u64>,
    cancel: &CancellationToken,
) -> Result<(FileLease, String)> {
    let (mut file, ancestors) = open_pinned_file(path)?;
    let locked = cfg!(windows);
    let identity = crate::file_identity::opened(&file).ok();
    #[cfg(windows)]
    if identity.is_none() {
        return Err(ApiError::new(
            503,
            "MODEL_INVALID",
            format!("无法读取原生文件标识：{}", path.display()),
        ));
    }
    if let Some(max) = max_bytes && !(1..=max).contains(&file.metadata()?.len()) {
        return Err(ApiError::new(503, "MODEL_INVALID", "放大模型权重文件大小无效"));
    }
    let actual = crate::fast_trust::verify_or_trust(path, &mut file, expected_sha, cancel)
        .map_err(|error| if error.code == "NATIVE_INTEGRITY_FAILED" {
            ApiError::new(503, "MODEL_INVALID", error.message)
        } else { error })?;
    let effective_lock = locked && identity.is_some();
    let lease = FileLease {
        path: path.to_path_buf(),
        #[cfg(not(windows))]
        sha256: actual.clone(),
        identity,
        _handle: effective_lock.then_some(file),
        _ancestors: if effective_lock { ancestors } else { Vec::new() },
        locked: effective_lock,
    };
    Ok((lease, actual))
}

#[cfg(windows)]
pub async fn verify_unlocked_leases(leases: &[FileLease], _cancel: &CancellationToken) -> Result<()> {
    if leases.iter().all(FileLease::valid) {
        Ok(())
    } else {
        Err(ApiError::new(503, "MODEL_CHANGED", "原生文件锁定失效"))
    }
}

#[cfg(not(windows))]
pub async fn verify_unlocked_leases(leases: &[FileLease], cancel: &CancellationToken) -> Result<()> {
    let pending: Vec<(PathBuf, String)> = leases
        .iter()
        .filter(|l| !l.valid())
        .map(|l| (l.path.clone(), l.sha256.clone()))
        .collect();
    if pending.is_empty() {
        return Ok(());
    }
    let cancel_bg = cancel.clone();
    let handle = tokio::task::spawn_blocking(move || -> Result<()> {
        for (path, expected) in pending {
            let file = File::open(&path)?;
            let actual = hash_reader_cancellable(file, &cancel_bg)?;
            if actual != expected {
                return Err(ApiError::new(
                    503,
                    "MODEL_CHANGED",
                    format!(
                        "原生权重在推理期间变化：{}",
                        path.file_name().unwrap_or_default().to_string_lossy()
                    ),
                ));
            }
        }
        Ok(())
    });
    tokio::select! {
        biased;
        _ = cancel.cancelled() => Err(ApiError::new(499, "ABORT_ERR", "独立推理已取消")),
        res = handle => res.map_err(|_| ApiError::new(503, "MODEL_CHANGED", "原生权重复核未完成"))?,
    }
}
