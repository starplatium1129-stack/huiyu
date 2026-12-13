//! Local file identity shared by discovery, status and task admission.
//! Call from a blocking filesystem job; readiness does not prove GPU compatibility.
use std::path::{Path, PathBuf};

pub const REMACRI_FILE: &str = "4x_foolhardy_Remacri.safetensors";
pub const ULTRASHARP_FILE: &str = "4x-UltraSharp.pth";

pub fn within(root: &Path, path: &Path) -> Option<PathBuf> {
    let root = root.canonicalize().ok()?;
    let path = path.canonicalize().ok()?;
    (path.starts_with(&root) && path != root).then_some(path)
}

pub fn file(root: &Path, name: &str, nonempty: bool) -> Option<PathBuf> {
    let path = within(root, &root.join(name))?;
    std::fs::metadata(&path)
        .ok()
        .filter(|meta| meta.is_file() && (!nonempty || meta.len() > 0))
        .map(|_| path)
}

pub fn remacri(root: &Path) -> Option<PathBuf> {
    file(root, &format!("upscale_models/{REMACRI_FILE}"), true)
}

pub fn ultrasharp(root: &Path) -> Option<PathBuf> {
    file(root, &format!("upscale_models/{ULTRASHARP_FILE}"), true)
}

/// The configured entry and its required siblings, never weights or Python dependencies.
pub fn worker_bundle_issue(worker: &Path, files: &[&str]) -> Option<String> {
    std::iter::once(worker.to_path_buf())
        .chain(files.iter().map(|name| worker.with_file_name(name)))
        .find(|path| !std::fs::metadata(path).is_ok_and(|meta| meta.is_file() && meta.len() > 0))
        .map(|path| {
            format!(
                "缺少或为空的随包推理文件：{}",
                path.file_name().unwrap_or_default().to_string_lossy()
            )
        })
}
