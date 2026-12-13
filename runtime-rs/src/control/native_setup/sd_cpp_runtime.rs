//! Zero-Python native `sd-cpp` runtime manifest, hardware selection, and pure-Rust ZIP installer.
use super::*;
use crate::generation::native::adapters;
use crate::sd_cpp_distribution;
use flate2::read::DeflateDecoder;
use serde::Deserialize;
use std::{
    collections::{BTreeMap, HashSet},
    fs::{self, File},
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::LazyLock,
};

const EOCD_SIG: u32 = 0x0605_4b50;
const ZIP64_LOCATOR_SIG: u32 = 0x0706_4b50;
const ZIP64_EOCD_SIG: u32 = 0x0606_4b50;
const CD_SIG: u32 = 0x0201_4b50;
const LFH_SIG: u32 = 0x0403_4b50;
const MAX_ARCHIVE_FILES: usize = 256;
const MAX_FILE_BYTES: u64 = 1024 * 1024 * 1024;
const MAX_TOTAL_BYTES: u64 = 3 * 1024 * 1024 * 1024;

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SdCppVariant {
    pub(super) variant: String,
    pub(super) runtime_id: String,
    pub(super) backend: String,
    pub(super) label: String,
    #[serde(default)]
    pub(super) minimum_nvidia_driver: String,
    #[serde(default)]
    pub(super) minimum_compute_capability: f64,
    pub(super) minimum_windows_build: u64,
    pub(super) download_bytes: u64,
    pub(super) required_free_bytes: u64,
    pub(super) sources: Value,
    pub(super) files: Vec<Artifact>,
    pub(super) server_files: BTreeMap<String, String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SdCppManifest {
    release: String,
    directory: String,
    executable: String,
    variants: Vec<SdCppVariant>,
}

pub(super) fn release() -> Result<&'static str> {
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

pub(super) fn manifest_sha256() -> &'static str {
    static HASH: LazyLock<String> = LazyLock::new(|| {
        hex::encode(Sha256::digest(include_bytes!(
            "../../../../tools/inference/managed-sdcpp-runtime.windows-x64.json"
        )))
    });
    HASH.as_str()
}

pub(super) fn is_sd_cpp_model(model_id: &str) -> bool {
    adapters::is_sd_cpp_id(model_id) || adapters::prefers_sd_cpp(model_id)
}

pub(super) fn uses_shared_layout(model_id: &str) -> bool {
    adapters::is_sd_cpp_id(model_id)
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

pub(super) fn select_variant(hardware: &Value) -> Result<SdCppVariant> {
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

pub(super) fn support_reasons(hardware: &Value, variant: &SdCppVariant) -> Vec<String> {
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

pub(super) fn installed_for_variant(workspace: &Path, variant: &SdCppVariant) -> bool {
    let models_root = workspace.join("inference/models");
    let matches = adapters::detect_sd_cpp_runtime(&models_root).is_some_and(|installed| {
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

pub(super) fn runtime_bundle(variant: &SdCppVariant) -> Arc<RuntimeBundle> {
    Arc::new(RuntimeBundle {
        runtime_id: variant.runtime_id.clone(),
        download_bytes: variant.download_bytes,
        required_free_bytes: variant.required_free_bytes,
        minimum_nvidia_driver: variant.minimum_nvidia_driver.clone(),
        minimum_windows_build: variant.minimum_windows_build,
        sources: variant.sources.clone(),
        files: variant.files.clone(),
    })
}

pub(super) fn runtime_dir(workspace: &Path) -> Result<PathBuf> {
    Ok(workspace.join("inference/models").join(&manifest()?.directory))
}

pub(super) fn accelerator(
    app: &Path,
    hardware: &Value,
    variant: &SdCppVariant,
) -> Option<sd_cpp_distribution::Accelerator> {
    (variant.runtime_id == sd_cpp_distribution::STOCK_RUNTIME)
        .then(|| sd_cpp_distribution::recommended(app, hardware))
        .flatten()
}

/// Construct managed `ModelBundle` entries for zero-Python `sd-cpp` / `wan-a14b-sd` models
/// directly from `adapter-models.json` so component hashes stay single-sourced.
pub(super) fn sd_cpp_model_bundles() -> Result<Vec<ModelBundle>> {
    let manifest = adapters::manifest();
    let models = manifest["models"]
        .as_object()
        .ok_or_else(|| ApiError::invalid("缺少原生适配模型清单"))?;
    let assets = manifest["keyframeAssets"]
        .as_object()
        .ok_or_else(|| ApiError::invalid("缺少原生权重资产清单"))?;
    let mut result = Vec::new();
    for (id, spec) in models {
        if !adapters::is_sd_cpp(spec) {
            continue;
        }
        let components = spec["components"]
            .as_object()
            .ok_or_else(|| ApiError::invalid(format!("原生模型 {id} 缺少组件声明")))?;
        let mut files = Vec::new();
        let mut required_bytes = 0u64;
        for asset_id in components.values() {
            let key = asset_id
                .as_str()
                .ok_or_else(|| ApiError::invalid(format!("原生模型 {id} 组件引用无效")))?;
            let asset = assets
                .get(key)
                .ok_or_else(|| ApiError::invalid(format!("缺少原生权重资产 {key}")))?;
            let file = Artifact::deserialize(asset)?;
            required_bytes = required_bytes.saturating_add(file.bytes);
            files.push(file);
        }
        validate_artifacts(&files)?;
        let bundle = ModelBundle {
            id: id.clone(),
            label: spec["label"]
                .as_str()
                .unwrap_or(id.as_str())
                .to_owned(),
            revision: spec["revision"]
                .as_str()
                .unwrap_or("pinned")
                .to_owned(),
            license: spec["license"].as_str().unwrap_or("Apache-2.0").to_owned(),
            license_url: spec["licenseUrl"]
                .as_str()
                .unwrap_or("https://github.com/leejet/stable-diffusion.cpp/blob/master/LICENSE")
                .to_owned(),
            source_url: spec["source"]
                .as_str()
                .unwrap_or("https://github.com/leejet/stable-diffusion.cpp")
                .to_owned(),
            required_bytes,
            files,
            requires_access: false,
            conversion_profile: None,
            checkpoint_filename: spec["checkpointFilename"].as_str().map(str::to_owned),
            requires_local_checkpoint: spec["requiresLocalCheckpoint"] == true,
        };
        if bundle.requires_local_checkpoint && local_checkpoint(&bundle).is_none() {
            return Err(ApiError::invalid(format!("原生模型 {id} 缺少有效的本机权重声明")));
        }
        result.push(bundle);
    }
    Ok(result)
}

pub(super) fn local_checkpoint(model: &ModelBundle) -> Option<&Artifact> {
    let filename = model.checkpoint_filename.as_deref()?;
    if !uses_shared_layout(&model.id) || Path::new(filename).file_name()?.to_str()? != filename {
        return None;
    }
    let path = format!("{}/{filename}", model.id);
    model.files.iter().find(|file| file.path == path)
}

fn asset_match<'a>(
    models_root: &Path,
    model: &ModelBundle,
    file: &'a Artifact,
) -> Option<(PathBuf, u64, &'a str)> {
    let root = model_asset_root(models_root, &model.id);
    adapters::sd_cpp_asset_match(&root, &model.id, &file.path, |len| file.expected_sha256(len))
}

pub(super) fn installed_asset(models_root: &Path, model: &ModelBundle, file: &Artifact) -> Option<PathBuf> {
    let (path, bytes, sha256) = asset_match(models_root, model, file)?;
    if !file.alternates.is_empty() {
        let mut lease = crate::onnx_runtime::FileLease::open(&path).ok()?;
        if lease.file.metadata().ok()?.len() != bytes {
            return None;
        }
        crate::fast_trust::verify_or_trust(&path, &mut lease.file, Some(sha256), &CancellationToken::new()).ok()?;
    }
    Some(path)
}

/// Check the component layout and verify the selected pin for assets with alternate releases.
pub(super) fn sd_cpp_model_files_present(models_root: &Path, model: &ModelBundle) -> bool {
    model.files.iter().all(|file| installed_asset(models_root, model, file).is_some())
}

pub(super) fn model_asset_root(models_root: &Path, id: &str) -> PathBuf {
    if uses_shared_layout(id) { models_root.to_owned() } else { models_root.join(id) }
}

/// Pure-Rust ZIP extraction + `serverFiles` SHA-256 verification + atomic swap install.
impl ControlService {
    pub(super) async fn prepare_sd_cpp_core(
        self: &Arc<Self>,
        variant: &SdCppVariant,
        plan: &Value,
        operation: &Value,
        cancel: &CancellationToken,
    ) -> Result<()> {
        let core = &plan["sdCppCore"];
        let base_installed = core["installed"] == true;
        if !base_installed {
            self.install_sd_cpp_runtime(variant, operation, cancel).await?;
        }
        if core["acceleration"]["installed"] == true {
            return Ok(());
        }
        let Some(extra) = accelerator(&self.config.app_root, &plan["hardware"], variant) else {
            return Ok(());
        };
        if core["acceleration"]["architecture"].as_str() != Some(&extra.architecture) {
            return Ok(());
        }
        stopped(cancel)?;
        let dir = runtime_dir(&self.config.ai_workspace_root)?;
        let runners = dir.parent().ok_or_else(|| ApiError::invalid("原生核心目录无效"))?;
        let target = extra.path(runners);
        plan::safe_directory(&target)?;
        let spec = Artifact::plain(sd_cpp_distribution::ARCHIVE.into(), extra.url(), extra.archive_bytes, extra.archive_sha256.clone());
        let mut transfer = operation.clone();
        transfer["downloadOffset"] = json!(if base_installed { 0 } else { variant.download_bytes });
        self.native_progress(&transfer, json!({
            "stage":"downloading","phase":"downloading",
            "message":format!("正在准备 {} 单架构加速包", extra.architecture),
        }));
        self.download_native_files(&target, &[spec], &transfer, cancel).await?;
        let artifact = extra.clone();
        let root = runners.to_owned();
        let installation_cancel = cancel.clone();
        tokio::task::spawn_blocking(move || artifact.install(&root, &installation_cancel))
            .await.map_err(|_| ApiError::new(503, "NATIVE_INSTALL_FAILED", "单架构加速包解压中断"))??;
        self.native_stage(operation, 3);
        self.native_progress(&transfer, json!({"message":format!("{} 加速包已就绪", extra.architecture)}));
        Ok(())
    }

    pub(super) async fn download_sd_cpp_model(
        &self,
        root: &Path,
        model: &ModelBundle,
        operation: &Value,
        cancel: &CancellationToken,
    ) -> Result<Vec<File>> {
        let mut pending = Vec::new();
        let mut reused = Vec::new();
        let local = local_checkpoint(model).filter(|_| model.requires_local_checkpoint);
        fs::create_dir_all(root)?;
        let real_root = root.canonicalize()?;
        for file in &model.files {
            let matched = asset_match(root, model, file);
            let required_locally = local.is_some_and(|checkpoint| checkpoint.path == file.path);
            // Existing alternate-capable assets use the local verifier. The
            // download URL and its primary pin stay paired for all downloads.
            if required_locally || matched.as_ref().is_some_and(|(path, _, _)| {
                !file.alternates.is_empty() || path != &real_root.join(&file.path)
            }) {
                let (path, bytes, sha256) = matched.ok_or_else(|| {
                    ApiError::invalid(format!("请导入完整的本机权重文件 {}", file.path))
                })?;
                let mut artifact = file.clone();
                artifact.path = path.strip_prefix(&real_root)
                    .map_err(|_| ApiError::invalid("本机模型组件超出模型根目录"))?
                    .to_string_lossy().replace('\\', "/");
                artifact.bytes = bytes;
                artifact.sha256 = sha256.to_owned();
                reused.push(artifact);
            } else {
                pending.push(file.clone());
            }
        }
        #[cfg(windows)]
        let held = self.hold_native_files(&real_root, &reused, cancel).await?;
        #[cfg(not(windows))]
        let held = {
            use crate::control::setup_verify::{self, ModelFile};
            let root = real_root.clone();
            let files = reused.clone();
            let cancel = cancel.clone();
            tokio::task::spawn_blocking(move || -> Result<Vec<File>> {
                let (send, _receive) = tokio::sync::mpsc::unbounded_channel();
                for file in files {
                    let spec = ModelFile { path: file.path, bytes: file.bytes, sha256: file.sha256 };
                    let verified = setup_verify::inspect(&root, &spec, "local-sd-cpp", &send, &cancel);
                    stopped(&cancel)?;
                    if verified["state"] != "sha256-match" {
                        return Err(ApiError::invalid(format!("本机权重 SHA-256 不符：{}", spec.path)));
                    }
                }
                Ok(Vec::new())
            }).await.map_err(|_| ApiError::invalid("本机权重校验未完成"))??
        };
        let mut operation = operation.clone();
        operation["reusedBytes"] = json!(reused.iter().map(|file| file.bytes).sum::<u64>());
        self.download_native_files(root, &pending, &operation, cancel).await?;
        Ok(held)
    }

    pub(super) async fn install_sd_cpp_runtime(
        self: &Arc<Self>,
        variant: &SdCppVariant,
        operation: &Value,
        cancel: &CancellationToken,
    ) -> Result<()> {
        let workspace = &self.config.ai_workspace_root;
        let models_root = workspace.join("inference/models");
        let cache = workspace
            .join("inference/.downloads")
            .join(&variant.runtime_id);
        plan::safe_directory(&cache)?;

        // Reuse verified shared CUDA 12.8 runtime DLLs when already installed so
        // sd.cpp does not re-download the 563 MB cudart/cuBLAS archive.
        let shared_cuda = if variant.variant == "cuda12" {
            let models_copy = models_root.clone();
            let cancel_copy = cancel.clone();
            tokio::task::spawn_blocking(move || {
                crate::native_runners::resolve_shared_cuda(&models_copy, &cancel_copy)
                    .filter(|cuda| !cuda.legacy_sdcpp)
            })
            .await
            .ok()
            .flatten()
        } else {
            None
        };
        let cuda_archive_name = crate::native_runners::cuda_runtime_manifest()
            .ok()
            .and_then(|m| m.files.first().map(|f| f.path.as_str()));
        let download_files: Vec<Artifact> = if shared_cuda.is_some()
            && let Some(archive_name) = cuda_archive_name
        {
            variant
                .files
                .iter()
                .filter(|f| f.path != archive_name)
                .cloned()
                .collect()
        } else {
            variant.files.clone()
        };

        self.native_stage(operation, 1);
        self.download_native_files(&cache, &download_files, operation, cancel)
            .await?;
        stopped(cancel)?;

        #[cfg(windows)]
        let held = self.hold_native_files(&cache, &download_files, cancel).await?;
        #[cfg(not(windows))]
        let held: Vec<File> = download_files
            .iter()
            .map(|f| File::open(cache.join(&f.path)).map_err(ApiError::from))
            .collect::<Result<Vec<_>>>()?;

        self.native_stage(operation, 2);
        self.native_progress(
            operation,
            json!({"stage":"installing","phase":"installing","message":"正在解压并校验零 Python 原生核心…"}),
        );

        let target_dir = runtime_dir(workspace)?;
        let variant_owned = variant.clone();
        let cancel_extract = cancel.clone();
        let expected_manifest_hash = manifest_sha256().to_owned();
        let op_clone = operation.clone();
        let op_commit = operation.clone();
        let service = self.clone();
        let service_commit = self.clone();
        let shared_cuda_dir = shared_cuda.as_ref().map(|c| c.directory.clone());
        let shared_cuda_leases = shared_cuda.map(|c| c.leases);
        let models_for_adopt = models_root.clone();
        let target_for_adopt = target_dir.clone();
        let should_adopt_cuda = variant.variant == "cuda12" && shared_cuda_dir.is_none();

        let extract_result = tokio::task::spawn_blocking(move || -> Result<()> {
            let _keep_cuda_leases = shared_cuda_leases;
            extract_and_publish_sd_cpp(
                held,
                &target_dir,
                &variant_owned,
                &expected_manifest_hash,
                shared_cuda_dir.as_deref(),
                &cancel_extract,
                |msg| {
                    service.native_progress(
                        &op_clone,
                        json!({"stage":"validating","message":msg}),
                    );
                },
                || {
                    // Close app cancellation right at the atomic swap commit boundary.
                    service_commit.native_progress(&op_commit, json!({"cancelAllowed":false}));
                },
            )?;
            if should_adopt_cuda {
                // Populate `_runners/cuda-runtime/` from the freshly verified sd-cpp DLLs
                // so huiyu-h3 and voxcpm2 share them without a second 563 MB download.
                let _ = crate::native_runners::adopt_shared_cuda_from_dir(
                    &models_for_adopt,
                    &target_for_adopt,
                    &cancel_extract,
                );
            }
            Ok(())
        })
        .await
        .map_err(|_| ApiError::new(503, "NATIVE_INSTALL_FAILED", "原生核心解压任务意外中断"))?;
        self.native_progress(operation, json!({"cancelAllowed":true}));
        extract_result?;

        // Do not reject cancellation after the runtime directory has already been committed.
        self.native_stage(operation, 3);
        self.native_progress(
            operation,
            json!({
                "result": {
                    "engine": "native",
                    "zeroPython": true,
                    "variant": variant.variant,
                    "backend": variant.backend,
                    "runtimeId": variant.runtime_id,
                    "directory": runtime_dir(workspace)?,
                }
            }),
        );
        Ok(())
    }
}

pub(super) struct ZipEntry {
    pub(super) name: String,
    pub(super) flags: u16,
    pub(super) method: u16,
    pub(super) crc32: u32,
    pub(super) compressed_size: u64,
    pub(super) uncompressed_size: u64,
    pub(super) local_header_offset: u64,
    pub(super) external_attrs: u32,
}

pub(super) fn read_u16(b: &[u8], off: usize) -> u16 {
    u16::from_le_bytes([b[off], b[off + 1]])
}
pub(super) fn read_u32(b: &[u8], off: usize) -> u32 {
    u32::from_le_bytes([b[off], b[off + 1], b[off + 2], b[off + 3]])
}
fn read_u64(b: &[u8], off: usize) -> u64 {
    u64::from_le_bytes([
        b[off],
        b[off + 1],
        b[off + 2],
        b[off + 3],
        b[off + 4],
        b[off + 5],
        b[off + 6],
        b[off + 7],
    ])
}

pub(super) fn crc32_table() -> [u32; 256] {
    let mut table = [0u32; 256];
    for (i, slot) in table.iter_mut().enumerate() {
        let mut c = i as u32;
        for _ in 0..8 {
            c = if (c & 1) != 0 {
                0xedb8_8320 ^ (c >> 1)
            } else {
                c >> 1
            };
        }
        *slot = c;
    }
    table
}

pub(super) fn crc32_update(table: &[u32; 256], mut crc: u32, bytes: &[u8]) -> u32 {
    for &b in bytes {
        crc = table[((crc ^ u32::from(b)) & 0xff) as usize] ^ (crc >> 8);
    }
    crc
}

fn is_safe_flat_filename(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
}

pub(super) fn read_zip_entries(file: &mut File) -> Result<(Vec<ZipEntry>, u64)> {
    let len = file.seek(SeekFrom::End(0))?;
    if len < 22 {
        return Err(ApiError::new(
            502,
            "ARCHIVE_INVALID",
            "原生核心压缩包不完整（小于最小 ZIP 头）",
        ));
    }
    let tail_len = len.min(65535 + 22) as usize;
    let tail_start = len - tail_len as u64;
    file.seek(SeekFrom::Start(tail_start))?;
    let mut tail = vec![0u8; tail_len];
    file.read_exact(&mut tail)?;

    let mut eocd_pos = None;
    for pos in (0..=tail_len - 22).rev() {
        if read_u32(&tail, pos) == EOCD_SIG {
            let comment_len = read_u16(&tail, pos + 20) as usize;
            if pos + 22 + comment_len == tail_len {
                eocd_pos = Some(pos);
                break;
            }
        }
    }
    let eocd_pos = eocd_pos.ok_or_else(|| {
        ApiError::new(502, "ARCHIVE_INVALID", "无法识别原生核心 ZIP 目录结构")
    })?;
    let eocd_file_offset = tail_start + eocd_pos as u64;
    let disk_number = read_u16(&tail, eocd_pos + 4);
    let cd_start_disk = read_u16(&tail, eocd_pos + 6);
    let entries_on_disk = read_u16(&tail, eocd_pos + 8);
    let mut entry_count = u64::from(read_u16(&tail, eocd_pos + 10));
    let mut cd_size = u64::from(read_u32(&tail, eocd_pos + 12));
    let mut cd_offset = u64::from(read_u32(&tail, eocd_pos + 16));

    let needs_zip64 = entry_count == 0xffff
        || entries_on_disk == 0xffff
        || cd_size == 0xffff_ffff
        || cd_offset == 0xffff_ffff
        || disk_number == 0xffff
        || cd_start_disk == 0xffff;
    if needs_zip64 {
        if eocd_file_offset < 20 {
            return Err(ApiError::new(502, "ARCHIVE_INVALID", "ZIP64 定位器越界"));
        }
        let mut loc = [0u8; 20];
        file.seek(SeekFrom::Start(eocd_file_offset - 20))?;
        file.read_exact(&mut loc)?;
        if read_u32(&loc, 0) != ZIP64_LOCATOR_SIG {
            return Err(ApiError::new(502, "ARCHIVE_INVALID", "缺少有效的 ZIP64 定位器"));
        }
        let z64_disk = read_u32(&loc, 4);
        let z64_offset = read_u64(&loc, 8);
        let total_disks = read_u32(&loc, 16);
        if z64_disk != 0 || total_disks > 1 || z64_offset.saturating_add(56) > eocd_file_offset - 20
        {
            return Err(ApiError::new(502, "ARCHIVE_INVALID", "不支持多卷或越界 ZIP64 压缩包"));
        }
        let mut z64 = [0u8; 56];
        file.seek(SeekFrom::Start(z64_offset))?;
        file.read_exact(&mut z64)?;
        if read_u32(&z64, 0) != ZIP64_EOCD_SIG {
            return Err(ApiError::new(502, "ARCHIVE_INVALID", "ZIP64 目录头签名无效"));
        }
        let z64_disk_num = read_u32(&z64, 16);
        let z64_cd_disk = read_u32(&z64, 20);
        let z64_disk_entries = read_u64(&z64, 24);
        entry_count = read_u64(&z64, 32);
        cd_size = read_u64(&z64, 40);
        cd_offset = read_u64(&z64, 48);
        if z64_disk_num != 0 || z64_cd_disk != 0 || z64_disk_entries != entry_count {
            return Err(ApiError::new(502, "ARCHIVE_INVALID", "不支持多卷 ZIP64 压缩包"));
        }
    } else if disk_number != 0 || cd_start_disk != 0 || u64::from(entries_on_disk) != entry_count {
        return Err(ApiError::new(502, "ARCHIVE_INVALID", "不支持多卷 ZIP 压缩包"));
    }

    if entry_count > MAX_ARCHIVE_FILES as u64
        || cd_size > 16 * 1024 * 1024
        || cd_offset.saturating_add(cd_size) > eocd_file_offset
    {
        return Err(ApiError::new(
            502,
            "ARCHIVE_INVALID",
            "原生核心压缩包目录超出安全限制或已损坏",
        ));
    }
    file.seek(SeekFrom::Start(cd_offset))?;
    let mut cd = vec![0u8; cd_size as usize];
    file.read_exact(&mut cd)?;

    let mut entries = Vec::with_capacity(entry_count as usize);
    let mut cursor = 0usize;
    for _ in 0..entry_count {
        if cursor + 46 > cd.len() || read_u32(&cd, cursor) != CD_SIG {
            return Err(ApiError::new(502, "ARCHIVE_INVALID", "ZIP 中央目录记录已损坏"));
        }
        let flags = read_u16(&cd, cursor + 8);
        if flags & 0x0001 != 0 {
            return Err(ApiError::new(502, "ARCHIVE_INVALID", "不支持加密的 ZIP 条目"));
        }
        let method = read_u16(&cd, cursor + 10);
        let crc32 = read_u32(&cd, cursor + 16);
        let mut compressed_size = u64::from(read_u32(&cd, cursor + 20));
        let mut uncompressed_size = u64::from(read_u32(&cd, cursor + 24));
        let name_len = read_u16(&cd, cursor + 28) as usize;
        let extra_len = read_u16(&cd, cursor + 30) as usize;
        let comment_len = read_u16(&cd, cursor + 32) as usize;
        let entry_disk = read_u16(&cd, cursor + 34);
        if entry_disk != 0 && entry_disk != 0xffff {
            return Err(ApiError::new(502, "ARCHIVE_INVALID", "不支持多卷 ZIP 条目"));
        }
        let external_attrs = read_u32(&cd, cursor + 38);
        let mut local_header_offset = u64::from(read_u32(&cd, cursor + 42));

        let name_start = cursor + 46;
        let extra_start = name_start + name_len;
        let next = extra_start + extra_len + comment_len;
        if next > cd.len() {
            return Err(ApiError::new(502, "ARCHIVE_INVALID", "ZIP 条目长度越界"));
        }
        let name = std::str::from_utf8(&cd[name_start..extra_start])
            .map_err(|_| ApiError::new(502, "ARCHIVE_INVALID", "ZIP 文件名编码无效"))?
            .to_owned();

        let mut ex = extra_start;
        let ex_end = extra_start + extra_len;
        while ex + 4 <= ex_end {
            let id = read_u16(&cd, ex);
            let sz = read_u16(&cd, ex + 2) as usize;
            let body = ex + 4;
            if body + sz > ex_end {
                break;
            }
            if id == 0x0001 {
                let mut pos = body;
                if uncompressed_size == 0xffff_ffff && pos + 8 <= body + sz {
                    uncompressed_size = read_u64(&cd, pos);
                    pos += 8;
                }
                if compressed_size == 0xffff_ffff && pos + 8 <= body + sz {
                    compressed_size = read_u64(&cd, pos);
                    pos += 8;
                }
                if local_header_offset == 0xffff_ffff && pos + 8 <= body + sz {
                    local_header_offset = read_u64(&cd, pos);
                }
                break;
            }
            ex = body + sz;
        }
        entries.push(ZipEntry {
            name,
            flags,
            method,
            crc32,
            compressed_size,
            uncompressed_size,
            local_header_offset,
            external_attrs,
        });
        cursor = next;
    }
    Ok((entries, cd_offset))
}

#[cfg(windows)]
pub(super) fn pin_directory_no_delete(dir: &Path) -> Result<(File, crate::file_identity::Identity)> {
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

pub(super) fn rename_with_retry(from: &Path, to: &Path) -> std::io::Result<()> {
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

#[allow(clippy::too_many_arguments)]
fn extract_and_publish_sd_cpp<F, C>(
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
    plan::safe_directory(runners_parent)?;
    fs::create_dir_all(runners_parent)?;
    plan::safe_directory(runners_parent)?;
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
        let table = crc32_table();
        let mut seen_names: HashSet<String> = HashSet::new();
        let mut verified_server_files: BTreeMap<String, String> = BTreeMap::new();
        let mut fingerprints = BTreeMap::new();
        let mut total_extracted: u64 = 0;
        let mut total_files: usize = 0;
        let mut buf = vec![0u8; 256 * 1024];

        for archive in &mut archives {
            stopped(cancel)?;
            let (entries, cd_offset) = read_zip_entries(archive)?;
            for entry in entries {
                stopped(cancel)?;
                if entry.name.ends_with('/') {
                    continue;
                }
                let unix_mode = (entry.external_attrs >> 16) & 0o170000;
                if unix_mode == 0o120000 {
                    return Err(ApiError::new(
                        502,
                        "ARCHIVE_INVALID",
                        format!("原生核心压缩包包含符号链接：{}", entry.name),
                    ));
                }
                if !is_safe_flat_filename(&entry.name) {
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

                // Seek to local file header and verify signature, flags, method and bounds before streaming.
                if entry.local_header_offset.saturating_add(30) > cd_offset {
                    return Err(ApiError::new(502, "ARCHIVE_INVALID", "ZIP 本地文件头越界"));
                }
                archive.seek(SeekFrom::Start(entry.local_header_offset))?;
                let mut lfh = [0u8; 30];
                archive.read_exact(&mut lfh)?;
                if read_u32(&lfh, 0) != LFH_SIG {
                    return Err(ApiError::new(502, "ARCHIVE_INVALID", "ZIP 本地文件头签名无效"));
                }
                let lfh_flags = read_u16(&lfh, 6);
                let lfh_method = read_u16(&lfh, 8);
                if (lfh_flags & 0x0001) != 0 || lfh_method != entry.method {
                    return Err(ApiError::new(502, "ARCHIVE_INVALID", "ZIP 本地文件头与中央目录不一致"));
                }
                if (lfh_flags & 0x0008) == 0 && (entry.flags & 0x0008) == 0 {
                    let lfh_crc = read_u32(&lfh, 14);
                    let lfh_comp = u64::from(read_u32(&lfh, 18));
                    let lfh_uncomp = u64::from(read_u32(&lfh, 22));
                    if lfh_crc != entry.crc32
                        || (lfh_comp != 0xffff_ffff && lfh_comp != entry.compressed_size)
                        || (lfh_uncomp != 0xffff_ffff && lfh_uncomp != entry.uncompressed_size)
                    {
                        return Err(ApiError::new(
                            502,
                            "ARCHIVE_INVALID",
                            format!("ZIP 本地文件头元数据不匹配：{}", entry.name),
                        ));
                    }
                }
                let lfh_name_len = u64::from(read_u16(&lfh, 26));
                let lfh_extra_len = u64::from(read_u16(&lfh, 28));
                let data_start = entry
                    .local_header_offset
                    .saturating_add(30)
                    .saturating_add(lfh_name_len)
                    .saturating_add(lfh_extra_len);
                if data_start.saturating_add(entry.compressed_size) > cd_offset {
                    return Err(ApiError::new(502, "ARCHIVE_INVALID", "ZIP 文件数据区越界进入中央目录"));
                }
                archive.seek(SeekFrom::Start(data_start))?;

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
                let mut out_file = options.open(&out_path)?;

                let need_sha = variant.server_files.contains_key(&entry.name);
                let mut sha_ctx = need_sha
                    .then(|| aws_lc_rs::digest::Context::new(&aws_lc_rs::digest::SHA256));
                let mut crc = !0u32;
                let mut written = 0u64;

                let compressed = archive.take(entry.compressed_size);
                match entry.method {
                    0 => {
                        let mut reader = compressed;
                        loop {
                            stopped(cancel)?;
                            let n = reader.read(&mut buf)?;
                            if n == 0 {
                                break;
                            }
                            written = written.saturating_add(n as u64);
                            if written > entry.uncompressed_size {
                                return Err(ApiError::new(
                                    502,
                                    "ARCHIVE_INVALID",
                                    format!("解压文件大小超出声明：{}", entry.name),
                                ));
                            }
                            out_file.write_all(&buf[..n])?;
                            crc = crc32_update(&table, crc, &buf[..n]);
                            if let Some(ctx) = &mut sha_ctx {
                                ctx.update(&buf[..n]);
                            }
                        }
                    }
                    8 => {
                        let mut decoder = DeflateDecoder::new(compressed);
                        loop {
                            stopped(cancel)?;
                            let n = decoder.read(&mut buf)?;
                            if n == 0 {
                                break;
                            }
                            written = written.saturating_add(n as u64);
                            if written > entry.uncompressed_size {
                                return Err(ApiError::new(
                                    502,
                                    "ARCHIVE_INVALID",
                                    format!("解压文件大小超出声明：{}", entry.name),
                                ));
                            }
                            out_file.write_all(&buf[..n])?;
                            crc = crc32_update(&table, crc, &buf[..n]);
                            if let Some(ctx) = &mut sha_ctx {
                                ctx.update(&buf[..n]);
                            }
                        }
                    }
                    other => {
                        return Err(ApiError::new(
                            502,
                            "ARCHIVE_INVALID",
                            format!("不支持的 ZIP 压缩算法 {other}：{}", entry.name),
                        ));
                    }
                }
                out_file.sync_all()?;
                if need_sha && let Ok(fingerprint) = crate::fast_trust::Fingerprint::of(&out_file) {
                    fingerprints.insert(entry.name.clone(), fingerprint);
                }
                drop(out_file);

                if written != entry.uncompressed_size || (!crc) != entry.crc32 {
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

        for (name, fingerprint) in fingerprints {
            crate::fast_trust::record_verified(
                &target_dir.join(&name), &verified_server_files[&name], &fingerprint,
            );
        }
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
pub(super) mod tests {
    use super::*;
    use flate2::{Compression, write::DeflateEncoder};

    pub(in super::super) fn build_zip(entries: &[(&str, &[u8], u16, u32)]) -> Vec<u8> {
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
    fn selects_cuda12_for_nvidia_and_vulkan_for_amd() {
        let nvidia = json!({
            "windowsBuild": 22631,
            "devices": [{"name": "RTX 4070 Ti SUPER", "driverVersion": "572.61", "computeCapability": "8.9"}],
            "otherDevices": []
        });
        let v_nv = select_variant(&nvidia).unwrap();
        assert_eq!(v_nv.variant, "cuda12");
        assert_eq!(v_nv.backend, "cuda0");
        assert!(support_reasons_for(&nvidia, &v_nv, true, || panic!("CUDA should not probe Vulkan")).is_empty());
        assert_eq!(support_reasons_for(&nvidia, &v_nv, false, || true).len(), 1);
        if !cfg!(all(windows, target_arch = "x86_64")) {
            assert!(!support_reasons(&nvidia, &v_nv).is_empty());
        }

        let amd = json!({
            "windowsBuild": 22631,
            "devices": [],
            "otherDevices": [{"name": "AMD Radeon RX 7900 XTX", "driverVersion": "31.0"}]
        });
        let v_amd = select_variant(&amd).unwrap();
        assert_eq!(v_amd.variant, "vulkan");
        assert_eq!(v_amd.backend, "vulkan0");
        assert!(support_reasons_for(&amd, &v_amd, true, || true).is_empty());
        assert_eq!(support_reasons_for(&amd, &v_amd, true, || false).len(), 1);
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
    fn builds_sd_cpp_model_bundles_from_adapter_manifest() {
        let bundles = sd_cpp_model_bundles().unwrap();
        let ids: Vec<&str> = bundles.iter().map(|b| b.id.as_str()).collect();
        assert!(ids.contains(&"wan2.2-i2v-a14b-gguf"));
        assert!(ids.contains(&"flux-kontext-dev"));
        assert!(ids.contains(&"minimax-h3-image-q4"));
    }

    #[test]
    fn miaomiao_checkpoint_import_and_installation_require_the_selected_pin() {
        let id = "anima-miaomiao-2.9b-beta1.1-sdcpp";
        let mut model = sd_cpp_model_bundles().unwrap().into_iter()
            .find(|model| model.id == id).unwrap();
        let checkpoint = local_checkpoint(&model).unwrap();
        let temp = tempfile::tempdir().unwrap();
        let inference = temp.path().join("inference");
        let models = inference.join("models");
        let destination = models.join(&checkpoint.path);

        // Check the real manifest pins without needing both multi-GiB releases.
        for (bytes, sha256) in [
            (5_843_203_272, "0fb5286099cb6059c5be09c1eb50d222ac6eae9626d761166b7514f8e38ded12"),
            (5_843_202_344, "1ebb6820fa4095b2ea391850b06f7e2091eb603212229b36285a6e09d3a609d3"),
        ] {
            adapters::sd_cpp_test_files::sized_file(&destination, b"fixture", bytes);
            let (_, matched_bytes, expected) = asset_match(&models, &model, checkpoint).unwrap();
            assert_eq!((matched_bytes, expected), (bytes, sha256));
        }
        assert!(checkpoint.expected_sha256(5_843_202_345).is_none());
        fs::remove_file(&destination).unwrap();

        // Use small correctly pinned contents to exercise copying and full verification.
        let primary = b"BF16 fixture";
        let alternate = b"FP16 weight";
        let shared = b"shared fixture";
        let digest = |data: &[u8]| hex::encode(Sha256::digest(data));
        let checkpoint_index = model.files.iter().position(|file| file.path == checkpoint.path).unwrap();
        for (index, file) in model.files.iter_mut().enumerate() {
            if index == checkpoint_index {
                file.bytes = primary.len() as u64;
                file.sha256 = digest(primary);
                file.alternates = vec![PinnedDigest { bytes: alternate.len() as u64, sha256: digest(alternate) }];
            } else {
                let path = models.join(&file.path);
                fs::create_dir_all(path.parent().unwrap()).unwrap();
                fs::write(path, shared).unwrap();
                file.bytes = shared.len() as u64;
                file.sha256 = digest(shared);
            }
        }
        model.required_bytes = model.files.iter().map(|file| file.bytes).sum();
        let checkpoint = local_checkpoint(&model).unwrap();
        let filename = model.checkpoint_filename.as_deref().unwrap();
        let source = temp.path().join("downloaded.safetensors");
        let cancel = CancellationToken::new();
        let copy = || checkpoint_models::copy_checkpoint(&source, destination.clone(), checkpoint, filename, &cancel);
        fs::write(models.join(id).join("huiyu-model.json"), json!({
            "schemaVersion": 1,
            "modelId": id,
            "revision": model.revision,
            "scope": "downloaded-files-sha256"
        }).to_string()).unwrap();
        for data in [primary.as_slice(), alternate.as_slice()] {
            fs::write(&source, data).unwrap();
            assert_eq!(copy().unwrap().path, destination);
            assert_eq!(fs::read(&destination).unwrap(), data);
            assert_eq!(installed_asset(&models, &model, checkpoint), Some(destination.canonicalize().unwrap()));
            assert!(sd_cpp_model_files_present(&models, &model));
            assert_eq!(installation_source(&models.join(id), &model), Some("managed"));
            assert_eq!(plan::model_space(&inference, &model), (0, 0));
            fs::remove_file(&destination).unwrap();
        }
        for (data, message) in [
            (b"wrong".as_slice(), "文件大小不符"),
            (b"wrong hash!".as_slice(), "本机权重与作者 SHA-256 不符"),
        ] {
            fs::write(&source, data).unwrap();
            assert!(copy().err().unwrap().message.contains(message));
            assert!(!destination.exists());
            fs::write(&destination, data).unwrap();
            assert!(installed_asset(&models, &model, checkpoint).is_none());
            assert!(!sd_cpp_model_files_present(&models, &model));
            assert_eq!(installation_source(&models.join(id), &model), None);
            assert!(plan::model_space(&inference, &model).0 > 0);
            fs::remove_file(&destination).unwrap();
        }
    }

    #[test]
    fn wave_d_bundles_preserve_pinned_sources_and_local_checkpoint_policy() {
        let (_, bundles) = bundles().unwrap();
        let setup: Value = serde_json::from_str(include_str!("../setup-models.json")).unwrap();
        let catalog = &huiyu_catalog::image_catalog::CATALOG["MODELS"];
        for (base, lora) in [
            ("anima-miaomiao-v1.6", true),
            ("anima-miaomiao-v1.2", true),
            ("anima-yume-v1.0", true),
            ("anima-miaomiao-2.9b-beta1.1", false),
            ("anima-miaomiao-realskin-2.9b-v1.0", false),
        ] {
            let id = format!("{base}-sdcpp");
            let bundle = bundles.iter().find(|model| model.id == id).unwrap();
            let spec = adapters::model(&id).unwrap();
            assert_eq!(spec["family"], "anima");
            assert_eq!(spec["lora"], lora);
            assert!(bundle.requires_local_checkpoint);
            assert!(bundle.conversion_profile.is_none());
            assert_eq!(bundle.files.len(), 3);
            validate_artifacts(&bundle.files).unwrap();
            let checkpoint = local_checkpoint(bundle).unwrap();
            let source = setup["files"].as_array().unwrap().iter()
                .find(|source| source["id"] == base).unwrap();
            assert_eq!(checkpoint.sha256, source["sha256"]);
            assert_eq!(checkpoint.bytes, source["bytes"].as_u64().unwrap());
            assert_eq!(checkpoint.url, source["sourceUrl"]);
            assert_eq!(bundle.checkpoint_filename.as_deref(), catalog[base]["file"].as_str());
            for field in ["steps", "cfg", "sampler", "scheduler", "sizes", "noLora"] {
                assert_eq!(spec[field], catalog[base][field], "{id} {field}");
            }
            for path in ["_shared/qwen_3_06b_base.safetensors", "_shared/qwen_image_vae.safetensors"] {
                assert!(bundle.files.iter().any(|file| file.path == path && file.url.starts_with("https://huggingface.co/")));
            }
        }
        for (id, local) in [
            ("moss-image-base-sdcpp", false),
            ("moss-miaomiao-base-v1.1-sdcpp", true),
            ("moss-miaomiao-base-v1.0-sdcpp", true),
        ] {
            let bundle = bundles.iter().find(|model| model.id == id).unwrap();
            let spec = adapters::model(id).unwrap();
            assert_eq!(spec["family"], "moss-image");
            assert_eq!(spec["mossAcceleration"], json!(["off", "spectrum"]));
            assert_eq!(spec["mossSpectrumFlexWindow"], true);
            assert_eq!(spec["mossCompile"], false);
            assert_ne!(spec["mossAdaptiveSpectrum"], true);
            assert_eq!(bundle.requires_local_checkpoint, local);
            assert!(bundle.conversion_profile.is_none());
            assert_eq!(bundle.files.len(), 4);
            validate_artifacts(&bundle.files).unwrap();
            if local {
                let checkpoint = local_checkpoint(bundle).unwrap();
                let legacy = &adapters::model(id.strip_suffix("-sdcpp").unwrap()).unwrap()["mossInt8"];
                assert_eq!(checkpoint.sha256, legacy["sha256"]);
                assert_eq!(checkpoint.bytes, legacy["bytes"].as_u64().unwrap());
                assert_eq!(checkpoint.url, legacy["sourceUrl"]);
            } else {
                assert!(bundle.checkpoint_filename.is_none());
                assert!(bundle.files.iter().all(|file| file.url.starts_with("https://huggingface.co/")));
            }
        }
    }

    #[test]
    fn wave_d_setup_recognizes_legacy_moss_without_reserving_duplicate_space() {
        use adapters::sd_cpp_test_files::sized_file;

        let temp = tempfile::tempdir().unwrap();
        let inference = temp.path().join("inference");
        let models = inference.join("models");
        let model = sd_cpp_model_bundles().unwrap().into_iter()
            .find(|model| model.id == "moss-miaomiao-base-v1.1-sdcpp").unwrap();
        let checkpoint = local_checkpoint(&model).unwrap();
        let expected = models.join("moss-miaomiao-base-v1.1/transformer")
            .join(model.checkpoint_filename.as_deref().unwrap());
        sized_file(&expected, b"weights fixture", checkpoint.bytes);
        assert_eq!(
            checkpoint_models::workspace_checkpoint(temp.path(), &model),
            Some(expected.canonicalize().unwrap())
        );
        let (required, with_checkpoint) = plan::model_space(&inference, &model);
        assert_eq!(required, model.required_bytes - checkpoint.bytes + 64 * 1024 * 1024);
        assert_eq!(required, with_checkpoint);
        assert!(!models.join(&model.id).exists());
    }

    #[test]
    fn wave_one_models_reuse_the_existing_pinned_weights() {
        let (_, bundles) = bundles().unwrap();
        let setup: Value = serde_json::from_str(include_str!("../setup-models.json")).unwrap();
        for id in ["anima-base-v1.0", "anima-aesthetic-v1.1"] {
            let native_id = format!("{id}-sdcpp");
            let model = bundles.iter().find(|model| model.id == native_id).unwrap();
            assert!(is_sd_cpp_model(&model.id));
            assert_eq!(adapters::model(&native_id).unwrap()["family"], "anima");
            assert!(model.conversion_profile.is_none());
            assert_eq!(model.files.len(), 3);
            for (source_id, dir) in [(id, native_id.as_str()), ("qwen-encoder", "_shared"), ("qwen-vae", "_shared")] {
                let pinned = setup["files"].as_array().unwrap().iter().find(|file| file["id"] == source_id).unwrap();
                let name = Path::new(pinned["path"].as_str().unwrap()).file_name().unwrap().to_str().unwrap();
                let file = model.files.iter().find(|file| file.path == format!("{dir}/{name}")).unwrap();
                let url = pinned["sourceUrl"].as_str().map(str::to_owned).unwrap_or_else(|| format!(
                    "https://huggingface.co/{}/resolve/{}/{}", pinned["repo"].as_str().unwrap(),
                    pinned["revision"].as_str().unwrap(), pinned["remotePath"].as_str().unwrap(),
                ));
                assert_eq!(file.url, url);
                assert_eq!(file.bytes, pinned["bytes"].as_u64().unwrap());
                assert_eq!(file.sha256.as_str(), pinned["sha256"].as_str().unwrap());
            }
        }
        let qwen = "qwen-image-2.1-manga-int8";
        assert!(is_sd_cpp_model(qwen));
        assert_eq!(bundles.iter().filter(|model| model.id == qwen).count(), 1);
        let qwen = bundles.iter().find(|model| model.id == qwen).unwrap();
        assert_eq!(qwen.required_bytes, 18923592753);
        assert_eq!(qwen.files.iter().filter(|file| file.path.ends_with(".safetensors")).count(), 3);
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
