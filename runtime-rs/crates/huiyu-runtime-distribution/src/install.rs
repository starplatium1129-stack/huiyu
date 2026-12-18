//! Shared path and cancellation checks for managed installation transactions.
use huiyu_core::error::{ApiError, Result};
use std::path::{Path, PathBuf};
use tokio_util::sync::CancellationToken;

pub fn safe_directory(path: &Path) -> Result<()> {
    let mut current = PathBuf::new();
    for part in path.components() {
        current.push(part);
        // A Windows prefix alone (for example \\?\D:) is not a filesystem
        // entry. Inspect it only after RootDir forms the complete volume root.
        if matches!(part, std::path::Component::Prefix(_)) {
            continue;
        }
        let meta = match std::fs::symlink_metadata(&current) {
            Ok(meta) => meta,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => {
                eprintln!("native setup directory {}: {e}", current.display());
                return Err(ApiError::new(
                    409,
                    "AI_DIRECTORY_UNAVAILABLE",
                    format!(
                        "无法检查 AI 资源目录 {}：{e}；请核对目录和访问权限后重试",
                        current.display()
                    ),
                ));
            }
        };
        let mut linked = meta.file_type().is_symlink();
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            linked |= meta.file_attributes() & 0x400 != 0;
        }
        if linked || !meta.is_dir() {
            return Err(ApiError::new(
                409,
                "UNSAFE_PATH",
                "AI 资源目录包含链接或非目录项，请选择本机普通目录",
            ));
        }
    }
    Ok(())
}
pub fn stopped(cancel: &CancellationToken) -> Result<()> {
    if cancel.is_cancelled() {
        Err(ApiError::new(
            499,
            "CANCELLED",
            "操作已取消；已校验文件与可续传下载保留，可重新确认后继续",
        ))
    } else {
        Ok(())
    }
}
