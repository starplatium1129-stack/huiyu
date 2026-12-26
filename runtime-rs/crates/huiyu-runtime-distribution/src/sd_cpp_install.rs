//! Select, verify, stage and atomically publish a managed sd.cpp release.
//! Progress callbacks do not own any archive, lease or rollback decision.
use crate::{artifact::{Artifact, validate_artifacts}, install::{safe_directory, stopped}, sd_cpp_distribution};
use huiyu_core::{error::{ApiError, Result}, zip64::{self, ZipLimits}};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashSet}, fs::{self, File}, io::{BufWriter, Read, Write},
    path::{Path, PathBuf}, sync::LazyLock,
};
use tokio_util::sync::CancellationToken;

const MAX_ARCHIVE_FILES: usize = 256;
const MAX_FILE_BYTES: u64 = 1024 * 1024 * 1024;
const MAX_TOTAL_BYTES: u64 = 3 * 1024 * 1024 * 1024;

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SdCppVariant {
    pub variant: String,
    pub runtime_id: String,
    pub backend: String,
    pub label: String,
    #[serde(default)]
    pub minimum_nvidia_driver: String,
    #[serde(default)]
    pub minimum_compute_capability: f64,
    pub minimum_windows_build: u64,
    pub download_bytes: u64,
    pub required_free_bytes: u64,
    pub sources: Value,
    pub files: Vec<Artifact>,
    pub server_files: BTreeMap<String, String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SdCppManifest {
    release: String,
    directory: String,
    executable: String,
    variants: Vec<SdCppVariant>,
}

pub fn release() -> Result<&'static str> {
    Ok(&manifest()?.release)
}

fn manifest() -> Result<&'static SdCppManifest> {
    static PARSED: LazyLock<Result<SdCppManifest>> = LazyLock::new(|| {
        let parsed: SdCppManifest = serde_json::from_str(include_str!(
            "../../../../tools/inference/managed-sdcpp-runtime.windows-x64.json"
        ))?;
        if parsed.variants.is_empty() || parsed.directory.is_empty() || parsed.executable.is_empty()
        {
            return Err(ApiError::invalid("零 Python 原生核心清单无效"));
        }
        for variant in &parsed.variants {
            validate_artifacts(&variant.files)?;
            if !variant.server_files.contains_key(&parsed.executable) {
                return Err(ApiError::invalid(format!(
                    "原生核心变体 {} 缺少 {} 校验项",
                    variant.variant, parsed.executable
                )));
            }
            for sha in variant.server_files.values() {
                if sha.len() != 64 || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
                    return Err(ApiError::invalid("原生核心二进制校验哈希无效"));
                }
            }
        }
        Ok(parsed)
    });
    PARSED
        .as_ref()
        .map_err(|e| ApiError::new(e.status.as_u16(), &e.code, &e.message))
}

pub fn manifest_sha256() -> &'static str {
    static HASH: LazyLock<String> = LazyLock::new(|| {
        hex::encode(Sha256::digest(include_bytes!(
            "../../../../tools/inference/managed-sdcpp-runtime.windows-x64.json"
        )))
    });
    HASH.as_str()
}

fn parse_version_pair(raw: &str) -> Option<[u32; 2]> {
    let mut parts = raw.split('.').filter_map(|part| part.parse::<u32>().ok());
    Some([parts.next()?, parts.next()?])
}

fn nvidia_cuda12_capable(hardware: &Value, cuda: &SdCppVariant) -> bool {
    let Some(device) = hardware["devices"].as_array().and_then(|list| list.first()) else {
        return false;
    };
    let driver_ok = parse_version_pair(device["driverVersion"].as_str().unwrap_or(""))
        .zip(parse_version_pair(&cuda.minimum_nvidia_driver))
        .is_some_and(|(actual, minimum)| actual >= minimum);
    let capability_ok = device["computeCapability"]
        .as_str()
        .and_then(|s| s.parse::<f64>().ok())
        .is_some_and(|cc| cc >= cuda.minimum_compute_capability);
    driver_ok && capability_ok
}

pub fn select_variant(hardware: &Value) -> Result<SdCppVariant> {
    let manifest = manifest()?;
    let cuda = manifest
        .variants
        .iter()
        .find(|v| v.variant == "cuda12")
        .ok_or_else(|| ApiError::invalid("缺少 CUDA 12 原生核心清单"))?;
    if nvidia_cuda12_capable(hardware, cuda) {
        return Ok(cuda.clone());
    }
    if let Some(vulkan) = manifest.variants.iter().find(|v| v.variant == "vulkan") {
        return Ok(vulkan.clone());
    }
    Ok(cuda.clone())
}

fn vulkan_loader_present() -> bool {
    #[cfg(windows)]
    {
        let root = std::env::var_os("SystemRoot")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
        root.join("System32").join("vulkan-1.dll").is_file()
    }
    #[cfg(not(windows))]
    {
        true
    }
}

pub fn support_reasons(hardware: &Value, variant: &SdCppVariant) -> Vec<String> {
    support_reasons_for(
        hardware,
        variant,
        cfg!(all(windows, target_arch = "x86_64")),
        vulkan_loader_present,
    )
}

fn support_reasons_for(
    hardware: &Value,
    variant: &SdCppVariant,
    is_windows_x64: bool,
    has_vulkan_loader: impl FnOnce() -> bool,
) -> Vec<String> {
    let mut reasons = Vec::new();
    if !is_windows_x64 {
        reasons.push("零 Python 原生核心目前提供 Windows x64 预编译包".into());
    }
    if hardware["windowsBuild"]
        .as_u64()
        .is_none_or(|build| build < variant.minimum_windows_build)
    {
        reasons.push(
            "此运行库需要 Windows 10 22H2（19045）或 Windows 11；请更新 Windows 后再准备".into(),
        );
    }
    let nvidia_devices = hardware["devices"].as_array().map(Vec::len).unwrap_or(0);
    let other_devices = hardware["otherDevices"]
        .as_array()
        .map(Vec::len)
        .unwrap_or(0);
    if variant.variant == "cuda12" {
        if !nvidia_cuda12_capable(hardware, variant) {
            reasons.push(format!(
                "CUDA 12 原生核心需要 NVIDIA 驱动 ≥ {} 且计算能力 ≥ {:.1}",
                variant.minimum_nvidia_driver, variant.minimum_compute_capability
            ));
        }
    } else if nvidia_devices == 0 && other_devices == 0 {
        reasons.push("未检测到可用显卡设备，请检查显卡驱动后点击重新检查".into());
    } else if !has_vulkan_loader() {
        reasons.push("未检测到系统 Vulkan 运行库（vulkan-1.dll），请更新显卡驱动后重新检查".into());
    }
    reasons
}

pub fn installed_for_variant(workspace: &Path, variant: &SdCppVariant) -> bool {
    let models_root = workspace.join("inference/models");
    let matches = super::sd_cpp_runtime::detect_sd_cpp_runtime(&models_root).is_some_and(|installed| {
        installed.variant == variant.variant && installed.runtime_id == variant.runtime_id
    });
    if !matches {
        return false;
    }
    let Ok(dir) = runtime_dir(workspace) else {
        return false;
    };
    let cancel = CancellationToken::new();
    variant.server_files.iter().all(|(name, sha)| {
        let path = dir.join(name);
        File::open(&path).is_ok_and(|mut file| {
            crate::fast_trust::verify_or_trust(&path, &mut file, Some(sha), &cancel).is_ok()
        })
    })
}

pub fn runtime_dir(workspace: &Path) -> Result<PathBuf> {
    Ok(workspace.join("inference/models").join(&manifest()?.directory))
}

pub fn accelerator(
    app: &Path,
    hardware: &Value,
    variant: &SdCppVariant,
) -> Option<sd_cpp_distribution::Accelerator> {
    (variant.runtime_id == sd_cpp_distribution::STOCK_RUNTIME)
        .then(|| sd_cpp_distribution::recommended(app, hardware))
        .flatten()
}

#[cfg(windows)]
pub fn pin_directory_no_delete(dir: &Path) -> Result<(File, crate::file_identity::Identity)> {
    use std::os::windows::fs::OpenOptionsExt;
    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    // FILE_SHARE_READ (1) | FILE_SHARE_WRITE (2) without FILE_SHARE_DELETE (4).
    let handle = fs::OpenOptions::new()
        .read(true)
        .share_mode(1 | 2)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(dir)?;
    let id = crate::file_identity::opened(&handle)?;
    Ok((handle, id))
}

pub fn rename_with_retry(from: &Path, to: &Path) -> std::io::Result<()> {
    let mut last_err = None;
    for attempt in 0..6 {
        match fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(err)
                if err.kind() == std::io::ErrorKind::PermissionDenied && attempt < 5 =>
            {
                last_err = Some(err);
                std::thread::sleep(std::time::Duration::from_millis(40 * (attempt + 1)));
            }
            Err(err) => return Err(err),
        }
    }
    Err(last_err.unwrap_or_else(|| std::io::Error::new(std::io::ErrorKind::PermissionDenied, "rename failed")))
}

/// One release's archive selection and any leases on an already installed shared CUDA.
/// Keep the leases with the plan until publication; do not let a progress/UI change drop them.
pub struct SdCppArchives {
    pub files: Vec<Artifact>,
    shared: Option<crate::native_runners::ResolvedCudaRuntime>,
}

impl SdCppArchives {
    pub async fn plan(variant: &SdCppVariant, models_root: &Path, cancel: &CancellationToken) -> Self {
        let shared = if variant.variant == "cuda12" {
            let root = models_root.to_owned();
            let token = cancel.clone();
            tokio::task::spawn_blocking(move || {
                crate::native_runners::resolve_shared_cuda(&root, &token).filter(|cuda| !cuda.legacy_sdcpp)
            }).await.ok().flatten()
        } else {
            None
        };
        let cuda_archive = shared.as_ref()
            .and_then(|_| crate::native_runners::cuda_runtime_manifest().ok())
            .and_then(|manifest| manifest.files.first()).map(|file| file.path.as_str());
        let files = variant.files.iter().filter(|file| Some(file.path.as_str()) != cuda_archive).cloned().collect();
        Self { files, shared }
    }

    pub fn publish(
        self, archives: Vec<File>, target: &Path, models_root: &Path, variant: &SdCppVariant,
        cancel: &CancellationToken, report: impl FnMut(&str), on_commit: impl FnMut(),
    ) -> Result<()> {
        let shared_dir = self.shared.as_ref().map(|cuda| cuda.directory.as_path());
        extract_and_publish_sd_cpp(archives, target, variant, manifest_sha256(), shared_dir, cancel, report, on_commit)?;
        if variant.variant == "cuda12" && shared_dir.is_none() {
            // H3 and VoxCPM2 can reuse the freshly verified runtime without downloading it again.
            let _ = crate::native_runners::adopt_shared_cuda_from_dir(models_root, target, cancel);
        }
        Ok(())
    }
}

#[allow(clippy::too_many_arguments)]
pub fn extract_and_publish_sd_cpp<F, C>(
    mut archives: Vec<File>,
    target_dir: &Path,
    variant: &SdCppVariant,
    expected_manifest_hash: &str,
    shared_cuda_dir: Option<&Path>,
    cancel: &CancellationToken,
    mut report: F,
    mut on_commit: C,
) -> Result<()>
where
    F: FnMut(&str),
    C: FnMut(),
{
    let runners_parent = target_dir
        .parent()
        .ok_or_else(|| ApiError::invalid("原生执行器目录路径无效"))?;
    safe_directory(runners_parent)?;
    fs::create_dir_all(runners_parent)?;
    safe_directory(runners_parent)?;
    #[cfg(windows)]
    let _parent_pin = pin_directory_no_delete(runners_parent)?;

    let staging_name = format!(".sd-cpp-staging-{}", uuid::Uuid::new_v4().simple());
    let staging_dir = runners_parent.join(&staging_name);
    fs::create_dir(&staging_dir)?;

    let cleanup_staging = |dir: &Path| {
        let _ = fs::remove_dir_all(dir);
    };

    let result = (|| -> Result<()> {
        #[cfg(windows)]
        let (staging_pin, staging_id) = pin_directory_no_delete(&staging_dir)?;
        let expected_binaries: HashSet<String> = variant
            .server_files
            .keys()
            .map(|name| name.to_ascii_lowercase())
            .collect();
        let table = zip64::crc32_table();
        let mut seen_names: HashSet<String> = HashSet::new();
        let mut verified_server_files: BTreeMap<String, String> = BTreeMap::new();
        let mut fingerprints = BTreeMap::new();
        let mut total_extracted: u64 = 0;
        let mut total_files: usize = 0;
        let mut buf = vec![0u8; 256 * 1024];

        for archive in &mut archives {
            stopped(cancel)?;
            let (entries, cd_offset) = zip64::read_entries(
                archive,
                ZipLimits {
                    max_files: MAX_ARCHIVE_FILES,
                    max_cd_bytes: 16 * 1024 * 1024,
                },
            )
            .map_err(|e| e.into_api_error("已取消"))?;
            for entry in entries {
                stopped(cancel)?;
                if entry.name.ends_with('/') {
                    continue;
                }
                if entry.is_unix_symlink() {
                    return Err(ApiError::new(
                        502,
                        "ARCHIVE_INVALID",
                        format!("原生核心压缩包包含符号链接：{}", entry.name),
                    ));
                }
                if !zip64::is_safe_flat_filename(&entry.name) {
                    return Err(ApiError::new(
                        502,
                        "ARCHIVE_INVALID",
                        format!("原生核心压缩包包含非法文件名：{}", entry.name),
                    ));
                }
                let lower = entry.name.to_ascii_lowercase();
                if (lower.ends_with(".dll") || lower.ends_with(".exe"))
                    && !expected_binaries.contains(&lower)
                {
                    return Err(ApiError::new(
                        502,
                        "ARCHIVE_INVALID",
                        format!("原生核心压缩包包含未登记的二进制组件：{}", entry.name),
                    ));
                }
                if !seen_names.insert(lower) {
                    return Err(ApiError::new(
                        502,
                        "ARCHIVE_INVALID",
                        format!("原生核心压缩包包含重复文件：{}", entry.name),
                    ));
                }
                total_files += 1;
                if total_files > MAX_ARCHIVE_FILES || entry.uncompressed_size > MAX_FILE_BYTES {
                    return Err(ApiError::new(
                        502,
                        "ARCHIVE_INVALID",
                        "原生核心压缩包文件数量或体积超出安全上限",
                    ));
                }
                total_extracted = total_extracted.saturating_add(entry.uncompressed_size);
                if total_extracted > MAX_TOTAL_BYTES {
                    return Err(ApiError::new(
                        502,
                        "ARCHIVE_INVALID",
                        "原生核心解压总大小超出安全上限",
                    ));
                }

                zip64::seek_entry_data(archive, &entry, cd_offset, true)
                    .map_err(|e| e.into_api_error("已取消"))?;

                #[cfg(windows)]
                {
                    let (_, current_id) = pin_directory_no_delete(&staging_dir)?;
                    if current_id != staging_id {
                        return Err(ApiError::new(
                            409,
                            "UNSAFE_PATH",
                            "暂存目录在解压期间发生变化，已中止安装",
                        ));
                    }
                }
                let out_path = staging_dir.join(&entry.name);
                let mut options = fs::OpenOptions::new();
                options.create_new(true).read(true).write(true);
                #[cfg(windows)]
                {
                    use std::os::windows::fs::OpenOptionsExt;
                    options.share_mode(1);
                }
                let out_file = options.open(&out_path)?;
                let cap = (entry.uncompressed_size as usize).clamp(8 * 1024, 512 * 1024);
                let mut writer = BufWriter::with_capacity(cap, out_file);

                let need_sha = variant.server_files.contains_key(&entry.name);
                let mut sha_ctx = need_sha
                    .then(|| aws_lc_rs::digest::Context::new(&aws_lc_rs::digest::SHA256));
                let (written, actual_crc) = zip64::stream_entry(
                    archive,
                    &entry,
                    entry.uncompressed_size,
                    &table,
                    &mut buf,
                    cancel,
                    |chunk| {
                        writer.write_all(chunk)?;
                        if let Some(ctx) = &mut sha_ctx {
                            ctx.update(chunk);
                        }
                        Ok(())
                    },
                )
                .map_err(|e| e.into_api_error("准备已取消"))?;
                let out_file = writer.into_inner().map_err(|e| e.into_error())?;
                out_file.sync_all()?;
                if need_sha && let Ok(fingerprint) = crate::fast_trust::Fingerprint::of(&out_file) {
                    fingerprints.insert(entry.name.clone(), fingerprint);
                }
                drop(out_file);

                if written != entry.uncompressed_size || actual_crc != entry.crc32 {
                    return Err(ApiError::new(
                        502,
                        "ARCHIVE_CORRUPTED",
                        format!("原生核心文件校验失败：{}", entry.name),
                    ));
                }
                if let Some(ctx) = sha_ctx {
                    let actual = hex::encode(ctx.finish().as_ref());
                    let expected = &variant.server_files[&entry.name];
                    if !actual.eq_ignore_ascii_case(expected) {
                        return Err(ApiError::new(
                            502,
                            "ARCHIVE_DIGEST_MISMATCH",
                            format!("原生核心二进制摘要不匹配：{}", entry.name),
                        ));
                    }
                    verified_server_files.insert(entry.name.clone(), actual);
                    report(&format!("已校验原生核心组件：{}", entry.name));
                }
            }
        }

        // Populate any remaining CUDA runtime DLLs directly from the verified shared CUDA store.
        if let Some(cuda_dir) = shared_cuda_dir
            && let Ok(cuda_manifest) = crate::native_runners::cuda_runtime_manifest()
        {
            for dll in &cuda_manifest.dlls {
                stopped(cancel)?;
                if verified_server_files.contains_key(&dll.name) {
                    continue;
                }
                let Some(expected) = variant.server_files.get(&dll.name) else {
                    continue;
                };
                if !expected.eq_ignore_ascii_case(&dll.sha256) {
                    continue;
                }
                let src_path = cuda_dir.join(&dll.name);
                let mut src = crate::native_runners::open_locked(&src_path)?;
                let out_path = staging_dir.join(&dll.name);
                let mut options = fs::OpenOptions::new();
                options.create_new(true).read(true).write(true);
                #[cfg(windows)]
                {
                    use std::os::windows::fs::OpenOptionsExt;
                    options.share_mode(1);
                }
                let mut out_file = options.open(&out_path)?;
                let mut sha_ctx = aws_lc_rs::digest::Context::new(&aws_lc_rs::digest::SHA256);
                let mut written = 0u64;
                loop {
                    stopped(cancel)?;
                    let n = src.read(&mut buf)?;
                    if n == 0 {
                        break;
                    }
                    written = written.saturating_add(n as u64);
                    if written > dll.bytes {
                        return Err(ApiError::new(
                            502,
                            "ARCHIVE_DIGEST_MISMATCH",
                            format!("共享 CUDA 组件大小超出声明：{}", dll.name),
                        ));
                    }
                    out_file.write_all(&buf[..n])?;
                    sha_ctx.update(&buf[..n]);
                }
                out_file.sync_all()?;
                let actual = hex::encode(sha_ctx.finish().as_ref());
                if written != dll.bytes || !actual.eq_ignore_ascii_case(expected) {
                    return Err(ApiError::new(
                        502,
                        "ARCHIVE_DIGEST_MISMATCH",
                        format!("共享 CUDA 组件校验失败：{}", dll.name),
                    ));
                }
                if let Ok(fingerprint) = crate::fast_trust::Fingerprint::of(&out_file) {
                    fingerprints.insert(dll.name.clone(), fingerprint);
                }
                drop(out_file);
                verified_server_files.insert(dll.name.clone(), actual);
                report(&format!("已复用共享 CUDA 运行库：{}", dll.name));
            }
        }

        // Ensure every required server binary/DLL is present and digest-verified.
        for required_name in variant.server_files.keys() {
            if !verified_server_files.contains_key(required_name) {
                return Err(ApiError::new(
                    502,
                    "ARCHIVE_INCOMPLETE",
                    format!("原生核心压缩包缺少必需组件：{required_name}"),
                ));
            }
        }

        let receipt = json!({
            "schemaVersion": 1,
            "runtimeId": variant.runtime_id,
            "variant": variant.variant,
            "backend": variant.backend,
            "manifestSha256": expected_manifest_hash,
            "serverFiles": verified_server_files,
        });
        let receipt_path = staging_dir.join("huiyu-sdcpp-runtime.json");
        let mut receipt_file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&receipt_path)?;
        receipt_file.write_all(&serde_json::to_vec_pretty(&receipt)?)?;
        receipt_file.sync_all()?;
        // Explicitly release all open handles inside staging_dir before directory rename on Windows.
        drop(receipt_file);
        #[cfg(windows)]
        drop(staging_pin);

        // Final cancellation check before entering the atomic commit boundary.
        stopped(cancel)?;
        on_commit();

        // Reject symlinked target before atomic swap.
        let mut backup_dir: Option<PathBuf> = None;
        if let Ok(meta) = fs::symlink_metadata(target_dir) {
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
                    "原生执行器目标位置包含链接或非目录项，已取消替换",
                ));
            }
            let backup = runners_parent.join(format!(".sd-cpp-prev-{}", uuid::Uuid::new_v4().simple()));
            rename_with_retry(target_dir, &backup).map_err(|e| {
                ApiError::new(
                    409,
                    "NATIVE_RUNTIME_BUSY",
                    format!("无法替换现有原生核心（可能正有推理任务占用）：{e}"),
                )
            })?;
            backup_dir = Some(backup);
        }

        if let Err(err) = rename_with_retry(&staging_dir, target_dir) {
            if let Some(backup) = backup_dir {
                if let Err(restore_err) = rename_with_retry(&backup, target_dir) {
                    return Err(ApiError::new(
                        500,
                        "NATIVE_RUNTIME_RECOVERY_NEEDED",
                        format!(
                            "发布原生核心失败（{err}），且恢复旧目录失败（{restore_err}）；旧版本保留于 {}",
                            backup.display()
                        ),
                    ));
                }
            }
            return Err(ApiError::new(
                500,
                "NATIVE_INSTALL_FAILED",
                format!("发布原生核心目录失败：{err}"),
            ));
        }

        let receipt_items: Vec<(PathBuf, &str, _)> = fingerprints
            .into_iter()
            .map(|(name, fingerprint)| {
                let sha = verified_server_files[&name].as_str();
                (target_dir.join(&name), sha, fingerprint)
            })
            .collect();
        crate::fast_trust::record_verified_batch(
            receipt_items
                .iter()
                .map(|(path, sha, fp)| (path.as_path(), *sha, fp)),
        );
        if let Some(backup) = backup_dir {
            let _ = fs::remove_dir_all(&backup);
        }
        Ok(())
    })();

    if result.is_err() {
        cleanup_staging(&staging_dir);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::{Compression, write::DeflateEncoder};
    use huiyu_core::zip64::{CD_SIG, EOCD_SIG, LFH_SIG, crc32_table, crc32_update};

    fn build_zip(entries: &[(&str, &[u8], u16, u32)]) -> Vec<u8> {
        let table = crc32_table();
        let mut data = Vec::new();
        let mut cd = Vec::new();
        for &(name, content, method, ext_attr) in entries {
            let crc = !crc32_update(&table, !0u32, content);
            let payload = if method == 8 {
                let mut enc = DeflateEncoder::new(Vec::new(), Compression::fast());
                enc.write_all(content).unwrap();
                enc.finish().unwrap()
            } else {
                content.to_vec()
            };
            let local_offset = data.len() as u32;
            data.extend_from_slice(&LFH_SIG.to_le_bytes());
            data.extend_from_slice(&20u16.to_le_bytes());
            data.extend_from_slice(&0u16.to_le_bytes());
            data.extend_from_slice(&method.to_le_bytes());
            data.extend_from_slice(&0u16.to_le_bytes());
            data.extend_from_slice(&0u16.to_le_bytes());
            data.extend_from_slice(&crc.to_le_bytes());
            data.extend_from_slice(&(payload.len() as u32).to_le_bytes());
            data.extend_from_slice(&(content.len() as u32).to_le_bytes());
            data.extend_from_slice(&(name.len() as u16).to_le_bytes());
            data.extend_from_slice(&0u16.to_le_bytes());
            data.extend_from_slice(name.as_bytes());
            data.extend_from_slice(&payload);

            cd.extend_from_slice(&CD_SIG.to_le_bytes());
            cd.extend_from_slice(&0x0314u16.to_le_bytes());
            cd.extend_from_slice(&20u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&method.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&crc.to_le_bytes());
            cd.extend_from_slice(&(payload.len() as u32).to_le_bytes());
            cd.extend_from_slice(&(content.len() as u32).to_le_bytes());
            cd.extend_from_slice(&(name.len() as u16).to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&ext_attr.to_le_bytes());
            cd.extend_from_slice(&local_offset.to_le_bytes());
            cd.extend_from_slice(name.as_bytes());
        }
        let cd_offset = data.len() as u32;
        data.extend_from_slice(&cd);
        data.extend_from_slice(&EOCD_SIG.to_le_bytes());
        data.extend_from_slice(&0u16.to_le_bytes());
        data.extend_from_slice(&0u16.to_le_bytes());
        data.extend_from_slice(&(entries.len() as u16).to_le_bytes());
        data.extend_from_slice(&(entries.len() as u16).to_le_bytes());
        data.extend_from_slice(&(cd.len() as u32).to_le_bytes());
        data.extend_from_slice(&cd_offset.to_le_bytes());
        data.extend_from_slice(&0u16.to_le_bytes());
        data
    }

    fn sha256_hex(bytes: &[u8]) -> String {
        hex::encode(aws_lc_rs::digest::digest(&aws_lc_rs::digest::SHA256, bytes).as_ref())
    }

    #[test]
    fn extracts_verifies_and_rejects_traversal_and_symlinks() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("_runners/sd-cpp");
        let exe_bytes = b"fake-sd-server-binary-content";
        let dll_bytes = b"fake-vulkan-dll-content-deflated-payload";
        let mut server_files = BTreeMap::new();
        server_files.insert("sd-server.exe".into(), sha256_hex(exe_bytes));
        server_files.insert("ggml-vulkan.dll".into(), sha256_hex(dll_bytes));
        let variant = SdCppVariant {
            variant: "vulkan".into(),
            runtime_id: "sdcpp-test-vulkan".into(),
            backend: "vulkan0".into(),
            label: "test".into(),
            minimum_nvidia_driver: String::new(),
            minimum_compute_capability: 0.0,
            minimum_windows_build: 19045,
            download_bytes: 100,
            required_free_bytes: 1000,
            sources: json!([]),
            files: vec![],
            server_files,
        };

        fs::create_dir_all(&target).unwrap();
        fs::write(target.join("sd-server.exe"), b"old server").unwrap();
        fs::write(target.join("sd-cli.exe"), b"old cli").unwrap();
        // 1. Valid STORE + DEFLATE extraction replaces the old directory.
        let good_zip = build_zip(&[
            ("sd-server.exe", exe_bytes, 0, 0),
            ("ggml-vulkan.dll", dll_bytes, 8, 0),
            ("README.txt", b"hello", 0, 0),
        ]);
        let zip_path = dir.path().join("good.zip");
        fs::write(&zip_path, &good_zip).unwrap();
        let cancel = CancellationToken::new();
        extract_and_publish_sd_cpp(
            vec![File::open(&zip_path).unwrap()],
            &target,
            &variant,
            "deadbeef",
            None,
            &cancel,
            |_| {},
            || {},
        )
        .unwrap();
        assert_eq!(fs::read(target.join("sd-server.exe")).unwrap(), exe_bytes);
        assert_eq!(fs::read(target.join("ggml-vulkan.dll")).unwrap(), dll_bytes);
        assert!(!target.join("sd-cli.exe").exists());
        for (name, sha256) in &variant.server_files {
            assert!(crate::fast_trust::has_file_receipt(&target.join(name), sha256));
        }
        let receipt: Value =
            serde_json::from_slice(&fs::read(target.join("huiyu-sdcpp-runtime.json")).unwrap())
                .unwrap();
        assert_eq!(receipt["variant"], "vulkan");
        assert_eq!(receipt["backend"], "vulkan0");

        // 2. Path traversal entry is rejected without clobbering published target.
        let bad_zip = build_zip(&[("../evil.dll", b"boom", 0, 0)]);
        let bad_path = dir.path().join("bad.zip");
        fs::write(&bad_path, &bad_zip).unwrap();
        let err = extract_and_publish_sd_cpp(
            vec![File::open(&bad_path).unwrap()],
            &target,
            &variant,
            "deadbeef",
            None,
            &cancel,
            |_| {},
            || {},
        )
        .unwrap_err();
        assert_eq!(err.code, "ARCHIVE_INVALID");
        assert!(target.join("sd-server.exe").is_file());

        // 3. Symlink entry is rejected.
        let sym_zip = build_zip(&[("sd-server.exe", exe_bytes, 0, 0o120777 << 16)]);
        let sym_path = dir.path().join("sym.zip");
        fs::write(&sym_path, &sym_zip).unwrap();
        let err = extract_and_publish_sd_cpp(
            vec![File::open(&sym_path).unwrap()],
            &target,
            &variant,
            "deadbeef",
            None,
            &cancel,
            |_| {},
            || {},
        )
        .unwrap_err();
        assert_eq!(err.code, "ARCHIVE_INVALID");

        // 4. Unexpected DLL outside serverFiles is rejected.
        let extra_zip = build_zip(&[
            ("sd-server.exe", exe_bytes, 0, 0),
            ("ggml-vulkan.dll", dll_bytes, 8, 0),
            ("evil-side-load.dll", b"hijack", 0, 0),
        ]);
        let extra_path = dir.path().join("extra.zip");
        fs::write(&extra_path, &extra_zip).unwrap();
        let err = extract_and_publish_sd_cpp(
            vec![File::open(&extra_path).unwrap()],
            &target,
            &variant,
            "deadbeef",
            None,
            &cancel,
            |_| {},
            || {},
        )
        .unwrap_err();
        assert_eq!(err.code, "ARCHIVE_INVALID");

        // 5. Digest mismatch on serverFiles is rejected.
        let tam_zip = build_zip(&[
            ("sd-server.exe", b"tampered", 0, 0),
            ("ggml-vulkan.dll", dll_bytes, 8, 0),
        ]);
        let tam_path = dir.path().join("tam.zip");
        fs::write(&tam_path, &tam_zip).unwrap();
        let err = extract_and_publish_sd_cpp(
            vec![File::open(&tam_path).unwrap()],
            &target,
            &variant,
            "deadbeef",
            None,
            &cancel,
            |_| {},
            || {},
        )
        .unwrap_err();
        assert_eq!(err.code, "ARCHIVE_DIGEST_MISMATCH");
    }

    #[test]
    fn extract_and_publish_rejects_cancelled_install_without_clobbering_existing_runner() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("_runners/sd-cpp");
        let exe_bytes = b"MZ-sd-server-new";
        let mut server_files = BTreeMap::new();
        server_files.insert("sd-server.exe".into(), sha256_hex(exe_bytes));
        let variant = SdCppVariant {
            variant: "vulkan".into(),
            runtime_id: "sdcpp-cancel-test".into(),
            backend: "vulkan0".into(),
            label: "test".into(),
            minimum_nvidia_driver: String::new(),
            minimum_compute_capability: 0.0,
            minimum_windows_build: 19045,
            download_bytes: 16,
            required_free_bytes: 64,
            sources: json!([]),
            files: vec![],
            server_files,
        };
        fs::create_dir_all(&target).unwrap();
        fs::write(target.join("sd-server.exe"), b"MZ-sd-server-existing").unwrap();

        let zip_path = dir.path().join("new.zip");
        fs::write(&zip_path, build_zip(&[("sd-server.exe", exe_bytes, 0, 0)])).unwrap();
        let cancelled = CancellationToken::new();
        cancelled.cancel();
        let err = extract_and_publish_sd_cpp(
            vec![File::open(&zip_path).unwrap()],
            &target,
            &variant,
            "deadbeef",
            None,
            &cancelled,
            |_| {},
            || {},
        )
        .unwrap_err();
        assert_eq!(err.code, "CANCELLED");
        assert_eq!(fs::read(target.join("sd-server.exe")).unwrap(), b"MZ-sd-server-existing");
    }
}
