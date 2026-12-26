//! Installed sd.cpp variants and the exact binary set that must remain pinned while in use.
use crate::sd_cpp_files::{FileLease, acquire_file_lease, reject_reparse_chain};
use huiyu_core::error::{ApiError, Result};
use serde_json::Value;
use std::{path::{Path, PathBuf}, sync::LazyLock};
use tokio_util::sync::CancellationToken;

static SD_CPP_RUNTIME_MANIFEST: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!(
        "../../../../tools/inference/managed-sdcpp-runtime.windows-x64.json"
    ))
    .expect("bundled sd-cpp runtime manifest")
});

#[derive(Clone, Debug)]
pub struct SdCppInstalledVariant {
    pub variant: String,
    pub runtime_id: String,
    pub backend: String,
    pub directory: String,
    pub server_files: serde_json::Map<String, Value>,
}

pub fn sd_cpp_runtime_manifest() -> &'static Value {
    &SD_CPP_RUNTIME_MANIFEST
}
pub fn detect_sd_cpp_runtime(models_root: &Path) -> Option<SdCppInstalledVariant> {
    let manifest = sd_cpp_runtime_manifest();
    let dir = manifest["directory"].as_str().unwrap_or("_runners/sd-cpp");
    let variants = manifest["variants"].as_array()?;
    let runner_dir = models_root.join(dir);
    if reject_reparse_chain(models_root, &runner_dir).is_err() || !runner_dir.is_dir() {
        return None;
    }
    // Collect every executable/DLL in the runner directory so mixed backends or
    // unexpected side-loaded DLLs are always rejected.
    let mut disk_binaries: std::collections::HashSet<String> = std::collections::HashSet::new();
    let Ok(read_dir) = std::fs::read_dir(&runner_dir) else {
        return None;
    };
    for entry in read_dir {
        let Ok(entry) = entry else { return None };
        let name = entry.file_name().to_string_lossy().into_owned();
        let lower = name.to_ascii_lowercase();
        if lower.ends_with(".dll") || lower.ends_with(".exe") {
            let path = entry.path();
            if !disk_binaries.insert(lower)
                || reject_reparse_chain(&runner_dir, &path).is_err()
                || !path.is_file()
            {
                return None;
            }
        }
    }
    let matches_variant = |entry: &Value| -> Option<SdCppInstalledVariant> {
        let server_files = entry["serverFiles"].as_object()?;
        if server_files.is_empty() {
            return None;
        }
        let expected_binaries: std::collections::HashSet<String> = server_files
            .keys()
            .map(|name| name.to_ascii_lowercase())
            .collect();
        if disk_binaries != expected_binaries {
            return None;
        }
        let present = server_files.keys().all(|name| {
            let relative = format!("{dir}/{name}");
            huiyu_core::file_paths::file(models_root, &relative, true).is_some()
        });
        present.then(|| SdCppInstalledVariant {
            variant: entry["variant"].as_str().unwrap_or("cuda12").to_owned(),
            runtime_id: entry["runtimeId"].as_str().unwrap_or("").to_owned(),
            backend: entry["backend"].as_str().unwrap_or("cuda0").to_owned(),
            directory: dir.to_owned(),
            server_files: server_files.clone(),
        })
    };
    let receipt_rel = format!("{dir}/huiyu-sdcpp-runtime.json");
    if let Some(receipt_path) = huiyu_core::file_paths::file(models_root, &receipt_rel, true) {
        if !receipt_path.metadata().is_ok_and(|meta| meta.len() <= 65536) {
            return None;
        }
        let bytes = std::fs::read(&receipt_path).ok()?;
        let receipt: Value = serde_json::from_slice(&bytes).ok()?;
        let declared_variant = receipt["variant"].as_str()?;
        let declared_runtime_id = receipt["runtimeId"].as_str()?;
        let declared_backend = receipt["backend"].as_str()?;
        let entry = variants.iter().find(|v| {
            v["variant"].as_str() == Some(declared_variant)
                && v["runtimeId"].as_str() == Some(declared_runtime_id)
                && v["backend"].as_str() == Some(declared_backend)
        })?;
        return matches_variant(entry);
    }
    variants.iter().find_map(matches_variant)
}

pub fn sd_cpp_runtime_ready(models_root: &Path) -> bool {
    detect_sd_cpp_runtime(models_root).is_some()
}

pub fn verify_runtime_dir(
    runner_dir: &Path,
    installed_variant: &SdCppInstalledVariant,
    executable: &str,
    cancel: &CancellationToken,
) -> Result<(PathBuf, Vec<FileLease>)> {
    reject_reparse_chain(runner_dir, runner_dir)?;
    let expected_binaries: std::collections::HashSet<String> = installed_variant
        .server_files
        .keys()
        .map(|name| name.to_ascii_lowercase())
        .collect();
    for entry in std::fs::read_dir(runner_dir)? {
        let entry = entry?;
        if crate::verified_file::reparse(&std::fs::symlink_metadata(entry.path())?) {
            return Err(ApiError::new(503, "MODEL_INVALID", "原生执行器目录包含链接"));
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        let lower = name.to_ascii_lowercase();
        if (lower.ends_with(".dll") || lower.ends_with(".exe"))
            && !expected_binaries.contains(&lower)
        {
            return Err(ApiError::new(
                503,
                "MODEL_INVALID",
                format!("原生执行器目录包含未登记的二进制组件：{name}"),
            ));
        }
    }
    let mut entries = Vec::with_capacity(installed_variant.server_files.len());
    let mut verified_executable: Option<PathBuf> = None;
    for (name, sha) in &installed_variant.server_files {
        let path = runner_dir.join(name);
        reject_reparse_chain(runner_dir, &path)?;
        let expected = sha
            .as_str()
            .ok_or_else(|| ApiError::new(503, "MODEL_INCOMPLETE", "执行器哈希配置无效。"))?;
        if name == executable {
            verified_executable = Some(path.canonicalize()?);
        }
        entries.push((path, expected));
    }
    let verified_runner = verified_executable.ok_or_else(|| {
        ApiError::new(503, "MODEL_INCOMPLETE", format!("执行器清单缺少 {executable} 校验项。"))
    })?;
    use rayon::prelude::*;
    let leases: Vec<FileLease> = entries
        .par_iter()
        .map(|(path, expected)| acquire_file_lease(path, expected, cancel))
        .collect::<Result<Vec<_>>>()?;
    Ok((verified_runner, leases))
}
