//! Local file identity shared by discovery, status and task admission.
//! Call from a blocking filesystem job; readiness does not prove GPU compatibility.
use std::path::{Path, PathBuf};

pub const MOSR_FILE: &str = "4xNomos2_hq_mosr.safetensors";
pub const REMACRI_FILE: &str = "4x_foolhardy_Remacri.safetensors";
pub const ULTRASHARP_FILE: &str = "4x-UltraSharp.pth";

pub use huiyu_core::file_paths::{file, within};

pub fn mosr(root: &Path) -> Option<PathBuf> {
    file(root, &format!("upscale_models/{MOSR_FILE}"), true)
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
