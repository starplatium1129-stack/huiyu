use crate::error::{ApiError, Result};
use rayon::prelude::*;
use std::{fs, path::Path};

/// Publish a complete seed with one directory rename. Existing user content is
/// authoritative across restarts and upgrades; missing/corrupt content is never
/// repaired by silently replacing it with bundled defaults.
pub(super) fn prepare(app: &Path, root: &Path, packaged: bool) -> Result<()> {
    if !packaged {
        return Ok(());
    }
    if root.exists() {
        if !root.is_dir()
            || !(root.join("data/scenes/manifest.json").is_file()
                || super::has_catalog_snapshot(&root.join("data/catalog"))
                || root.join("catalog.sqlite").is_file())
        {
            return Err(ApiError::new(
                503,
                "CONTENT_STORE_INVALID",
                "桌面场景内容目录不完整，请恢复备份",
            ));
        }
        return Ok(());
    }
    let parent = root
        .parent()
        .ok_or_else(|| ApiError::invalid("Invalid content root"))?;
    fs::create_dir_all(parent)?;
    let staged = parent.join(format!(".content-seed-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&staged)?;
    let result = (|| -> Result<()> {
        // Let a few independent file flushes overlap. The local pool joins all
        // in-flight copies before we can publish or discard this staging tree.
        let workers = std::thread::available_parallelism().map_or(1, |n| n.get().min(4));
        let pool = rayon::ThreadPoolBuilder::new()
            .num_threads(workers)
            .build()
            .map_err(std::io::Error::other)?;
        pool.install(|| copy_tree(&app.join("data"), &staged.join("data")))?;
        if !(staged.join("data/scenes/manifest.json").is_file()
            || super::has_catalog_snapshot(&staged.join("data/catalog")))
        {
            return Err(ApiError::new(
                503,
                "CONTENT_SEED_INVALID",
                "发布包缺少场景维护源数据",
            ));
        }
        fs::rename(&staged, root)?;
        Ok(())
    })();
    // Only this invocation's uncommitted staging directory is disposable.
    if staged.exists() {
        let _ = fs::remove_dir_all(&staged);
    }
    result
}
fn copy_tree(source: &Path, target: &Path) -> Result<()> {
    let metadata = fs::symlink_metadata(source)?;
    if metadata.file_type().is_symlink() {
        return Err(ApiError::invalid("Content seed must not contain links"));
    }
    if metadata.is_dir() {
        fs::create_dir(target)?;
        let entries: Vec<_> = fs::read_dir(source)?.collect::<std::io::Result<_>>()?;
        entries
            .into_par_iter()
            .try_for_each(|entry| copy_tree(&entry.path(), &target.join(entry.file_name())))?;
    } else if metadata.is_file() {
        fs::copy(source, target)?;
        // Bundled files may be marked read-only by the installer.
        let mut permissions = fs::metadata(target)?.permissions();
        #[cfg(windows)]
        #[allow(clippy::permissions_set_readonly_false)]
        // Windows only: clears the installer read-only attribute, not ACLs.
        permissions.set_readonly(false);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            permissions.set_mode(0o600);
        }
        fs::set_permissions(target, permissions)?;
        fs::OpenOptions::new()
            .write(true)
            .open(target)?
            .sync_all()?;
    } else {
        return Err(ApiError::invalid("Unsupported content seed entry"));
    }
    Ok(())
}
