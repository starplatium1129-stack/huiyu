//! Unified native inference runner distribution & shared CUDA runtime base.
//! Consolidates architecture-specific Brotli packaging, SHA-256 verification,
//! Windows write-blocking file leases, shared CUDA DLL management (cuBLAS /
//! cuBLASLt / cudart), and atomic version switching with verified rollback
//! across sd.cpp, huiyu-h3, and native VoxCPM2.

use crate::error::{ApiError, Result};
use flate2::read::DeflateDecoder;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashSet},
    ffi::OsString,
    fs::{self, File, OpenOptions},
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::LazyLock,
};
#[cfg(windows)]
use std::os::windows::fs::OpenOptionsExt;
use tokio::process::Command;
use tokio_util::sync::CancellationToken;

pub(crate) const UNIFIED_MANIFEST: &str = "native-runners.json";
pub(crate) const LEGACY_H3_MANIFEST: &str = "h3-native-runtime.json";
pub(crate) const CUDA_RUNTIME_SUBDIR: &str = "cuda-runtime";
pub(crate) const CUDA_RECEIPT: &str = "huiyu-cuda-runtime.json";
pub(crate) const H3_SUBDIR: &str = "h3-native";
pub(crate) const VOXCPM_SUBDIR: &str = "voxcpm-native";
pub(crate) const H3_EXECUTABLE: &str = "huiyu-h3.exe";
pub(crate) const VOXCPM_EXECUTABLE: &str = if cfg!(windows) {
    "huiyu-voxcpm2.exe"
} else {
    "huiyu-voxcpm2"
};
pub(crate) const CUDA_MANIFEST_JSON: &str =
    include_str!("../../tools/inference/managed-cuda-runtime.windows-x64.json");

const RELEASE_BASE: &str = "https://github.com/starplatium1129-stack/huiyu/releases/download";
const MAX_EXE_BYTES: u64 = 64 * 1024 * 1024;
const MAX_DLL_BYTES: u64 = 1024 * 1024 * 1024;
const MAX_MANIFEST_BYTES: u64 = 128 * 1024;
const MAX_ZIP_FILES: usize = 128;
const MAX_ZIP_TOTAL_BYTES: u64 = 2 * 1024 * 1024 * 1024;

const EOCD_SIG: u32 = 0x0605_4b50;
const ZIP64_LOCATOR_SIG: u32 = 0x0706_4b50;
const ZIP64_EOCD_SIG: u32 = 0x0606_4b50;
const CD_SIG: u32 = 0x0201_4b50;
const LFH_SIG: u32 = 0x0403_4b50;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum RunnerEngine {
    HuiyuH3,
    VoxCpm2,
}

impl RunnerEngine {
    pub(crate) fn from_id(id: &str) -> Option<Self> {
        match id {
            "huiyu-h3" => Some(Self::HuiyuH3),
            "voxcpm2" => Some(Self::VoxCpm2),
            _ => None,
        }
    }

    pub(crate) fn id(self) -> &'static str {
        match self {
            Self::HuiyuH3 => "huiyu-h3",
            Self::VoxCpm2 => "voxcpm2",
        }
    }

    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::HuiyuH3 => "H3 原生参考图视频引擎",
            Self::VoxCpm2 => "VoxCPM2 原生语音引擎",
        }
    }

    pub(crate) fn subdir(self) -> &'static str {
        match self {
            Self::HuiyuH3 => H3_SUBDIR,
            Self::VoxCpm2 => VOXCPM_SUBDIR,
        }
    }

    pub(crate) fn executable(self) -> &'static str {
        match self {
            Self::HuiyuH3 => H3_EXECUTABLE,
            Self::VoxCpm2 => VOXCPM_EXECUTABLE,
        }
    }

    pub(crate) fn archive_filename(self, arch: &str, version: &str) -> String {
        match self {
            Self::HuiyuH3 => format!("HUIYU-h3-{arch}-{version}.exe.br"),
            Self::VoxCpm2 => format!("HUIYU-voxcpm2-{arch}-{version}.exe.br"),
        }
    }

    pub(crate) fn download_url(self, arch: &str, version: &str) -> String {
        format!(
            "{RELEASE_BASE}/v{version}/{}",
            self.archive_filename(arch, version)
        )
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PinnedBinary {
    pub name: String,
    pub bytes: u64,
    pub sha256: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RunnerVariant {
    pub architecture: String,
    pub bytes: u64,
    pub sha256: String,
    pub archive_bytes: u64,
    pub archive_sha256: String,
    #[serde(default)]
    pub dlls: Vec<PinnedBinary>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RevisionPointer {
    pub architecture: String,
    pub sha256: String,
    pub version: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CudaArchiveSpec {
    #[serde(alias = "filename")]
    pub path: String,
    pub url: String,
    pub bytes: u64,
    pub sha256: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CudaRuntimeManifest {
    pub schema_version: u32,
    pub runtime_id: String,
    pub version: String,
    pub directory: String,
    pub label: String,
    pub minimum_nvidia_driver: String,
    pub minimum_compute_capability: f64,
    pub minimum_windows_build: u64,
    pub download_bytes: u64,
    pub required_free_bytes: u64,
    pub sources: Value,
    pub files: Vec<CudaArchiveSpec>,
    pub dlls: Vec<PinnedBinary>,
}

impl CudaRuntimeManifest {
    pub(crate) fn bundle_sha256(&self) -> String {
        let mut sorted = self.dlls.clone();
        sorted.sort_by_key(|a| a.name.to_ascii_lowercase());
        let mut hash = Sha256::new();
        hash.update(b"huiyu-cuda-runtime-v1\0");
        hash.update(self.runtime_id.as_bytes());
        hash.update(b"\0");
        for dll in &sorted {
            hash.update(dll.name.to_ascii_lowercase().as_bytes());
            hash.update(b":");
            hash.update(dll.bytes.to_string().as_bytes());
            hash.update(b":");
            hash.update(dll.sha256.to_ascii_lowercase().as_bytes());
            hash.update(b"\n");
        }
        hex::encode(hash.finalize())
    }

    #[cfg(test)]
    pub(crate) fn dll_names_lower(&self) -> HashSet<String> {
        self.dlls
            .iter()
            .map(|d| d.name.to_ascii_lowercase())
            .collect()
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawSharedCudaDescriptor {
    runtime_id: String,
    version: String,
    directory: String,
    manifest_sha256: String,
    dlls: Vec<PinnedBinary>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawEngineSection {
    #[allow(dead_code)]
    directory: String,
    #[allow(dead_code)]
    artifact: String,
    #[serde(default)]
    #[allow(dead_code)]
    stock_runtime: Option<String>,
    #[serde(default = "default_true")]
    #[allow(dead_code)]
    requires_shared_cuda: bool,
    #[serde(default)]
    variants: Vec<RunnerVariant>,
}

fn default_true() -> bool {
    true
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawUnifiedEngines {
    #[serde(rename = "sd-cpp")]
    sd_cpp: RawEngineSection,
    #[serde(rename = "huiyu-h3")]
    huiyu_h3: RawEngineSection,
    voxcpm2: RawEngineSection,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawUnifiedManifest {
    schema_version: u32,
    version: String,
    shared_cuda_runtime: RawSharedCudaDescriptor,
    engines: RawUnifiedEngines,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct LegacySingleEngineManifest {
    pub schema_version: u32,
    pub version: String,
    pub variants: Vec<RunnerVariant>,
}

#[derive(Clone, Debug)]
pub(crate) struct UnifiedManifest {
    pub version: String,
    pub h3_variants: Vec<RunnerVariant>,
    pub voxcpm_variants: Vec<RunnerVariant>,
    pub sdcpp_variants: Vec<RunnerVariant>,
}

impl UnifiedManifest {
    pub(crate) fn variants(&self, engine: RunnerEngine) -> &[RunnerVariant] {
        match engine {
            RunnerEngine::HuiyuH3 => &self.h3_variants,
            RunnerEngine::VoxCpm2 => &self.voxcpm_variants,
        }
    }

    pub(crate) fn variant(&self, engine: RunnerEngine, arch: &str) -> Option<&RunnerVariant> {
        self.variants(engine)
            .iter()
            .find(|v| v.architecture == arch)
    }
}

pub(crate) struct ResolvedCudaRuntime {
    pub directory: PathBuf,
    pub version: String,
    pub sha256: String,
    pub legacy_sdcpp: bool,
    pub leases: Vec<File>,
}

pub(crate) struct ResolvedRunner {
    pub directory: PathBuf,
    pub executable: PathBuf,
    pub cuda_dir: Option<PathBuf>,
    pub leases: Vec<File>,
}

pub(crate) fn valid_sha256(hash: &str) -> bool {
    hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub(crate) fn valid_semver(version: &str) -> bool {
    let parts: Vec<_> = version.split('.').collect();
    parts.len() == 3
        && parts
            .iter()
            .all(|p| !p.is_empty() && p.len() <= 9 && p.bytes().all(|b| b.is_ascii_digit()))
}

pub(crate) fn valid_dll_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 128
        && !name.contains('/')
        && !name.contains('\\')
        && !name.contains("..")
        && name.to_ascii_lowercase().ends_with(".dll")
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

pub(crate) fn valid_arch(arch: &str) -> bool {
    matches!(arch, "sm80" | "sm86" | "sm89" | "sm90" | "sm120")
}

pub(crate) fn architecture_for_capability(capability: (i32, i32)) -> Option<&'static str> {
    match capability {
        (8, 0) => Some("sm80"),
        (8, 6) => Some("sm86"),
        (8, 9) => Some("sm89"),
        (9, 0) => Some("sm90"),
        (12, 0) => Some("sm120"),
        _ => None,
    }
}

pub(crate) fn architecture_from_hardware(hardware: &Value) -> Option<&'static str> {
    let device = hardware["devices"].as_array()?.first()?;
    let (major, minor) = device["computeCapability"].as_str()?.split_once('.')?;
    architecture_for_capability((major.parse().ok()?, minor.parse().ok()?))
}

fn validate_dlls(dlls: &[PinnedBinary]) -> bool {
    if dlls.len() > 16 {
        return false;
    }
    let mut seen = HashSet::new();
    for dll in dlls {
        if !valid_dll_name(&dll.name)
            || !seen.insert(dll.name.to_ascii_lowercase())
            || !(1..=MAX_DLL_BYTES).contains(&dll.bytes)
            || !valid_sha256(&dll.sha256)
        {
            return false;
        }
    }
    true
}

fn validate_variants(variants: &[RunnerVariant], max_bytes: u64) -> bool {
    if variants.len() > 8 {
        return false;
    }
    let mut seen_arch = HashSet::new();
    for variant in variants {
        if !valid_arch(&variant.architecture)
            || !seen_arch.insert(variant.architecture.clone())
            || !(1..=max_bytes).contains(&variant.bytes)
            || !(1..=max_bytes).contains(&variant.archive_bytes)
            || !valid_sha256(&variant.sha256)
            || !valid_sha256(&variant.archive_sha256)
            || !validate_dlls(&variant.dlls)
        {
            return false;
        }
    }
    true
}

pub(crate) fn cuda_runtime_manifest() -> Result<&'static CudaRuntimeManifest> {
    static PARSED: LazyLock<Result<CudaRuntimeManifest>> = LazyLock::new(|| {
        let parsed: CudaRuntimeManifest = serde_json::from_str(CUDA_MANIFEST_JSON)?;
        if parsed.schema_version != 1
            || parsed.runtime_id.is_empty()
            || !valid_semver(&parsed.version)
            || parsed.directory != "_runners/cuda-runtime"
            || parsed.dlls.is_empty()
            || !validate_dlls(&parsed.dlls)
            || parsed.files.is_empty()
            || parsed.files.iter().any(|f| {
                f.path.is_empty()
                    || f.path.contains(['/', '\\', ':'])
                    || !f.url.starts_with("https://")
                    || f.bytes == 0
                    || !valid_sha256(&f.sha256)
            })
        {
            return Err(ApiError::invalid("共享 CUDA 运行库清单无效"));
        }
        Ok(parsed)
    });
    PARSED
        .as_ref()
        .map_err(|e| ApiError::new(e.status.as_u16(), &e.code, &e.message))
}

pub(crate) fn parse_legacy_manifest(bytes: &[u8]) -> Option<LegacySingleEngineManifest> {
    let manifest: LegacySingleEngineManifest = serde_json::from_slice(bytes).ok()?;
    if manifest.schema_version != 1
        || !valid_semver(&manifest.version)
        || !validate_variants(&manifest.variants, MAX_EXE_BYTES)
    {
        return None;
    }
    Some(manifest)
}

pub(crate) fn parse_unified_manifest(bytes: &[u8]) -> Option<UnifiedManifest> {
    let raw: RawUnifiedManifest = serde_json::from_slice(bytes).ok()?;
    if raw.schema_version != 1
        || !valid_semver(&raw.version)
        || raw.shared_cuda_runtime.runtime_id.is_empty()
        || !valid_semver(&raw.shared_cuda_runtime.version)
        || raw.shared_cuda_runtime.directory != "_runners/cuda-runtime"
        || !valid_sha256(&raw.shared_cuda_runtime.manifest_sha256)
        || raw.shared_cuda_runtime.dlls.is_empty()
        || !validate_dlls(&raw.shared_cuda_runtime.dlls)
        || !validate_variants(&raw.engines.sd_cpp.variants, 256 * 1024 * 1024)
        || !validate_variants(&raw.engines.huiyu_h3.variants, MAX_EXE_BYTES)
        || !validate_variants(&raw.engines.voxcpm2.variants, MAX_EXE_BYTES)
    {
        return None;
    }
    Some(UnifiedManifest {
        version: raw.version,
        h3_variants: raw.engines.huiyu_h3.variants,
        voxcpm_variants: raw.engines.voxcpm2.variants,
        sdcpp_variants: raw.engines.sd_cpp.variants,
    })
}

fn read_extension_manifest_bytes(app: &Path, filename: &str) -> Option<Vec<u8>> {
    let path = huiyu_core::config::extension_root(app).join(filename);
    let meta = fs::symlink_metadata(&path).ok()?;
    if !meta.is_file() || meta.file_type().is_symlink() || meta.len() > MAX_MANIFEST_BYTES {
        return None;
    }
    let mut bytes = Vec::new();
    File::open(&path)
        .ok()?
        .take(MAX_MANIFEST_BYTES + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    (bytes.len() as u64 <= MAX_MANIFEST_BYTES).then_some(bytes)
}

pub(crate) fn manifest_bytes_for_plan(app: &Path) -> Vec<Vec<u8>> {
    [UNIFIED_MANIFEST, LEGACY_H3_MANIFEST]
        .into_iter()
        .filter_map(|name| read_extension_manifest_bytes(app, name))
        .collect()
}

pub(crate) fn load_unified_manifest(app: &Path) -> Option<UnifiedManifest> {
    if let Some(bytes) = read_extension_manifest_bytes(app, UNIFIED_MANIFEST)
        && let Some(parsed) = parse_unified_manifest(&bytes)
    {
        return Some(parsed);
    }
    // Backward compatibility: older desktop installations may only carry h3-native-runtime.json.
    if let Some(bytes) = read_extension_manifest_bytes(app, LEGACY_H3_MANIFEST)
        && let Some(legacy) = parse_legacy_manifest(&bytes)
    {
        return Some(UnifiedManifest {
            version: legacy.version,
            h3_variants: legacy.variants,
            voxcpm_variants: Vec::new(),
            sdcpp_variants: Vec::new(),
        });
    }
    None
}

pub(crate) fn invalid_error(message: &str) -> ApiError {
    ApiError::new(503, "NATIVE_RUNNER_INVALID", message)
}

fn is_reparse_or_symlink(meta: &fs::Metadata) -> bool {
    let mut linked = meta.file_type().is_symlink();
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        linked |= (meta.file_attributes() & 0x0400) != 0;
    }
    linked
}

pub(crate) fn open_locked(path: &Path) -> Result<File> {
    if !path.is_absolute() {
        return Err(invalid_error("原生组件路径必须为绝对路径"));
    }
    let meta = fs::symlink_metadata(path)
        .map_err(|_| invalid_error("原生组件文件不存在或无法读取"))?;
    if !meta.is_file() || is_reparse_or_symlink(&meta) {
        return Err(invalid_error("原生组件必须为普通文件，拒绝符号链接或重解析点"));
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    options.share_mode(1); // FILE_SHARE_READ only: blocks concurrent write and delete.
    options
        .open(path)
        .map_err(|_| invalid_error("无法以防写租约模式打开原生组件（可能正被外部修改）"))
}

pub(crate) fn pin_exact_full(
    path: &Path,
    expected_bytes: Option<u64>,
    expected_sha256: Option<&str>,
    max_bytes: u64,
    require_pe: bool,
    cancel: &CancellationToken,
) -> Result<File> {
    let mut file = open_locked(path)?;
    let len = file.metadata()?.len();
    if len == 0 || len > max_bytes || expected_bytes.is_some_and(|n| len != n) {
        return Err(invalid_error("原生组件文件大小超出限制或与清单不符"));
    }
    let mut buf = vec![0u8; 256 * 1024];
    let mut header = [0u8; 2];
    let mut header_len = 0usize;
    let mut hash = Sha256::new();
    loop {
        if cancel.is_cancelled() {
            return Err(ApiError::new(499, "ABORT_ERR", "原生组件校验已取消"));
        }
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        if header_len < 2 {
            let take = (2 - header_len).min(n);
            header[header_len..header_len + take].copy_from_slice(&buf[..take]);
            header_len += take;
        }
        if expected_sha256.is_some() {
            hash.update(&buf[..n]);
        } else if !require_pe || header_len == 2 {
            break;
        }
    }
    if require_pe && header != *b"MZ" {
        return Err(invalid_error("原生组件不是有效的 Windows PE 二进制文件"));
    }
    if let Some(expected) = expected_sha256 {
        let actual = hex::encode(hash.finalize());
        if !actual.eq_ignore_ascii_case(expected) {
            return Err(invalid_error("原生组件 SHA-256 校验未通过"));
        }
    }
    file.seek(SeekFrom::Start(0))?;
    Ok(file)
}

pub(crate) fn pin_exact_cached(
    path: &Path,
    expected_bytes: Option<u64>,
    expected_sha256: &str,
    max_bytes: u64,
    cancel: &CancellationToken,
) -> Result<File> {
    let mut file = open_locked(path)?;
    let len = file.metadata()?.len();
    if len == 0 || len > max_bytes || expected_bytes.is_some_and(|n| len != n) {
        return Err(invalid_error("原生组件文件大小超出限制或与清单不符"));
    }
    crate::fast_trust::verify_or_trust(path, &mut file, Some(expected_sha256), cancel).map_err(
        |err| {
            if err.code == "ABORT_ERR" || err.code == "CANCELLED" {
                err
            } else {
                invalid_error("原生组件 SHA-256 校验未通过")
            }
        },
    )?;
    Ok(file)
}

pub(crate) fn runners_root(models_root: &Path) -> PathBuf {
    models_root.join("_runners")
}

pub(crate) fn cuda_runtime_root(models_root: &Path) -> PathBuf {
    runners_root(models_root).join(CUDA_RUNTIME_SUBDIR)
}

pub(crate) fn engine_runners_root(models_root: &Path, engine: RunnerEngine) -> PathBuf {
    runners_root(models_root).join(engine.subdir())
}

pub(crate) fn variant_dir(engine_root: &Path, architecture: &str, sha256: &str) -> PathBuf {
    engine_root.join(architecture).join(sha256)
}

pub(crate) fn read_pointer(path: &Path) -> Option<RevisionPointer> {
    let meta = fs::symlink_metadata(path).ok()?;
    if !meta.is_file() || is_reparse_or_symlink(&meta) || meta.len() > 4096 {
        return None;
    }
    let ptr: RevisionPointer = serde_json::from_slice(&fs::read(path).ok()?).ok()?;
    ((valid_arch(&ptr.architecture) || ptr.architecture == "shared")
        && valid_sha256(&ptr.sha256)
        && valid_semver(&ptr.version))
    .then_some(ptr)
}

pub(crate) fn write_pointer(path: &Path, pointer: &RevisionPointer) -> Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| invalid_error("版本指针父目录无效"))?;
    fs::create_dir_all(parent)?;
    let mut staging = tempfile::NamedTempFile::new_in(parent)?;
    let payload = serde_json::to_vec(pointer)?;
    staging.write_all(&payload)?;
    staging.as_file_mut().sync_all()?;
    staging
        .persist(path)
        .map_err(|error| ApiError::from(error.error))?;
    Ok(())
}

/// Prepend a verified shared CUDA runtime directory to a child command's PATH
/// so Windows resolves cublas64_12.dll, cublasLt64_12.dll, and cudart64_12.dll
/// from the leased directory ahead of any system PATH entries.
pub(crate) fn apply_shared_cuda_env(command: &mut Command, cuda_dir: &Path) {
    let clean_dir = crate::file_paths::absolute(cuda_dir).unwrap_or_else(|_| cuda_dir.to_path_buf());
    let mut value = OsString::from(clean_dir.as_os_str());
    if let Some(existing) = std::env::var_os("PATH")
        && !existing.is_empty()
    {
        value.push(if cfg!(windows) { ";" } else { ":" });
        value.push(existing);
    }
    command.env("PATH", value);
}

fn verify_cuda_dir_pinned(
    dir: &Path,
    dlls: &[PinnedBinary],
    allow_extra_binaries: bool,
    full: bool,
    cancel: &CancellationToken,
) -> Result<Vec<File>> {
    let meta = fs::symlink_metadata(dir)
        .map_err(|_| invalid_error("共享 CUDA 运行库目录不可访问"))?;
    if !meta.is_dir() || is_reparse_or_symlink(&meta) {
        return Err(invalid_error("共享 CUDA 运行库目录不能是符号链接"));
    }
    if !allow_extra_binaries {
        let allowed: HashSet<String> = dlls.iter().map(|d| d.name.to_ascii_lowercase()).collect();
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            let emeta = fs::symlink_metadata(entry.path())?;
            if is_reparse_or_symlink(&emeta) {
                return Err(invalid_error("共享 CUDA 目录包含非法符号链接"));
            }
            let lower = entry.file_name().to_string_lossy().to_ascii_lowercase();
            if (lower.ends_with(".dll") || lower.ends_with(".exe")) && !allowed.contains(&lower) {
                return Err(invalid_error(&format!(
                    "共享 CUDA 目录包含未登记二进制文件：{}",
                    entry.file_name().to_string_lossy()
                )));
            }
        }
    }
    let mut leases = Vec::with_capacity(dlls.len());
    for dll in dlls {
        let path = dir.join(&dll.name);
        let handle = if full {
            pin_exact_full(
                &path,
                Some(dll.bytes),
                Some(&dll.sha256),
                MAX_DLL_BYTES,
                true,
                cancel,
            )?
        } else {
            pin_exact_cached(&path, Some(dll.bytes), &dll.sha256, MAX_DLL_BYTES, cancel)?
        };
        leases.push(handle);
    }
    Ok(leases)
}

fn read_cuda_receipt_dlls(dir: &Path) -> Option<(String, Vec<PinnedBinary>)> {
    let receipt_path = dir.join(CUDA_RECEIPT);
    let meta = fs::symlink_metadata(&receipt_path).ok()?;
    if !meta.is_file() || is_reparse_or_symlink(&meta) || meta.len() > 16_384 {
        return None;
    }
    let doc: Value = serde_json::from_slice(&fs::read(&receipt_path).ok()?).ok()?;
    if doc["schemaVersion"] != 1 {
        return None;
    }
    let version = doc["version"].as_str()?.to_owned();
    if !valid_semver(&version) {
        return None;
    }
    let dlls: Vec<PinnedBinary> = serde_json::from_value(doc["dlls"].clone()).ok()?;
    if dlls.is_empty() || !validate_dlls(&dlls) {
        return None;
    }
    Some((version, dlls))
}

/// Resolve the active verified shared CUDA runtime (cublas64_12.dll,
/// cublasLt64_12.dll, cudart64_12.dll) with write-blocking file leases.
/// Prefers `_runners/cuda-runtime/active.json`; falls back to verified legacy
/// `_runners/sd-cpp/` DLLs for seamless backward compatibility.
pub(crate) fn resolve_shared_cuda(
    models_root: &Path,
    cancel: &CancellationToken,
) -> Option<ResolvedCudaRuntime> {
    let manifest = cuda_runtime_manifest().ok()?;
    let root = cuda_runtime_root(models_root);
    if let Some(active) = read_pointer(&root.join("active.json")) {
        let rev_dir = root.join(&active.sha256);
        let expected_dlls = if active.sha256 == manifest.bundle_sha256() {
            manifest.dlls.clone()
        } else if let Some((_, receipt_dlls)) = read_cuda_receipt_dlls(&rev_dir) {
            // Rolled-back previous revision: verify exact DLL pins from its receipt.
            receipt_dlls
        } else {
            Vec::new()
        };
        if !expected_dlls.is_empty()
            && let Ok(leases) = verify_cuda_dir_pinned(&rev_dir, &expected_dlls, false, false, cancel)
        {
            return Some(ResolvedCudaRuntime {
                directory: rev_dir,
                version: active.version,
                sha256: active.sha256,
                legacy_sdcpp: false,
                leases,
            });
        }
    }
    // Backward compatibility: reuse verified CUDA 12.8 DLLs from existing legacy `_runners/sd-cpp/`.
    let legacy_dir = runners_root(models_root).join("sd-cpp");
    if legacy_dir.is_dir()
        && let Ok(leases) = verify_cuda_dir_pinned(&legacy_dir, &manifest.dlls, true, false, cancel)
    {
        return Some(ResolvedCudaRuntime {
            directory: legacy_dir,
            version: manifest.version.clone(),
            sha256: manifest.bundle_sha256(),
            legacy_sdcpp: true,
            leases,
        });
    }
    None
}

#[allow(clippy::too_many_arguments)]
fn publish_staged_cuda_dir(
    cuda_root: &Path,
    staging_dir: &Path,
    version: &str,
    bundle_sha256: &str,
    runtime_id: &str,
    dlls: &[PinnedBinary],
    fingerprints: Vec<(String, String, crate::fast_trust::Fingerprint)>,
    cancel: &CancellationToken,
) -> Result<PathBuf> {
    let receipt = json!({
        "schemaVersion": 1,
        "runtimeId": runtime_id,
        "version": version,
        "bundleSha256": bundle_sha256,
        "dlls": dlls,
    });
    let mut receipt_file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(staging_dir.join(CUDA_RECEIPT))?;
    receipt_file.write_all(&serde_json::to_vec_pretty(&receipt)?)?;
    receipt_file.sync_all()?;
    drop(receipt_file);

    if cancel.is_cancelled() {
        return Err(ApiError::new(499, "ABORT_ERR", "共享 CUDA 运行库安装已取消"));
    }

    let target_dir = cuda_root.join(bundle_sha256);
    if target_dir.exists() {
        // Content-addressed directory already exists; validate it instead of overwriting a leased dir.
        if verify_cuda_dir_pinned(&target_dir, dlls, false, true, cancel).is_err() {
            let retired = cuda_root.join(format!(".cuda-prev-{}", uuid::Uuid::new_v4().simple()));
            fs::rename(&target_dir, &retired)?;
            if let Err(err) = fs::rename(staging_dir, &target_dir) {
                let _ = fs::rename(&retired, &target_dir);
                return Err(ApiError::from(err));
            }
            let _ = fs::remove_dir_all(&retired);
        } else {
            let _ = fs::remove_dir_all(staging_dir);
        }
    } else {
        fs::rename(staging_dir, &target_dir)?;
    }

    for (name, sha, fp) in fingerprints {
        crate::fast_trust::record_verified(&target_dir.join(&name), &sha, &fp);
    }

    let active_path = cuda_root.join("active.json");
    let previous_path = cuda_root.join("previous.json");
    if let Some(current) = read_pointer(&active_path)
        && current.sha256 != bundle_sha256
    {
        write_pointer(&previous_path, &current)?;
    }
    write_pointer(
        &active_path,
        &RevisionPointer {
            architecture: "shared".into(),
            sha256: bundle_sha256.to_owned(),
            version: version.to_owned(),
        },
    )?;
    Ok(target_dir)
}

/// Promote already-verified CUDA DLLs from a legacy directory (such as
/// `_runners/sd-cpp/`) into the shared `_runners/cuda-runtime/` store without
/// re-downloading the 563 MB archive.
pub(crate) fn adopt_shared_cuda_from_dir(
    models_root: &Path,
    source_dir: &Path,
    cancel: &CancellationToken,
) -> Result<PathBuf> {
    let manifest = cuda_runtime_manifest()?;
    adopt_shared_cuda_with_spec(
        models_root,
        source_dir,
        &manifest.runtime_id,
        &manifest.version,
        &manifest.bundle_sha256(),
        &manifest.dlls,
        cancel,
    )
}

fn adopt_shared_cuda_with_spec(
    models_root: &Path,
    source_dir: &Path,
    runtime_id: &str,
    version: &str,
    bundle_sha256: &str,
    dlls: &[PinnedBinary],
    cancel: &CancellationToken,
) -> Result<PathBuf> {
    let cuda_root = cuda_runtime_root(models_root);
    fs::create_dir_all(&cuda_root)?;
    let staging = cuda_root.join(format!(".cuda-stage-{}", uuid::Uuid::new_v4().simple()));
    fs::create_dir(&staging)?;
    let work = (|| -> Result<PathBuf> {
        let mut buf = vec![0u8; 256 * 1024];
        let mut fingerprints = Vec::with_capacity(dlls.len());
        for dll in dlls {
            if cancel.is_cancelled() {
                return Err(ApiError::new(499, "ABORT_ERR", "共享 CUDA 运行库迁移已取消"));
            }
            let src_path = source_dir.join(&dll.name);
            let mut src = open_locked(&src_path)?;
            let src_len = src.metadata()?.len();
            if src_len != dll.bytes {
                return Err(invalid_error(&format!("共享 CUDA 组件大小不符：{}", dll.name)));
            }
            let dst_path = staging.join(&dll.name);
            let mut dst = OpenOptions::new()
                .create_new(true)
                .read(true)
                .write(true)
                .open(&dst_path)?;
            let mut hash = Sha256::new();
            let mut written = 0u64;
            let mut header = [0u8; 2];
            let mut header_len = 0usize;
            loop {
                if cancel.is_cancelled() {
                    return Err(ApiError::new(499, "ABORT_ERR", "共享 CUDA 运行库迁移已取消"));
                }
                let n = src.read(&mut buf)?;
                if n == 0 {
                    break;
                }
                if header_len < 2 {
                    let take = (2 - header_len).min(n);
                    header[header_len..header_len + take].copy_from_slice(&buf[..take]);
                    header_len += take;
                }
                written += n as u64;
                if written > dll.bytes {
                    return Err(invalid_error(&format!("共享 CUDA 组件超出声明大小：{}", dll.name)));
                }
                dst.write_all(&buf[..n])?;
                hash.update(&buf[..n]);
            }
            dst.sync_all()?;
            let actual = hex::encode(hash.finalize());
            if header != *b"MZ" || written != dll.bytes || !actual.eq_ignore_ascii_case(&dll.sha256) {
                return Err(invalid_error(&format!(
                    "共享 CUDA 组件 SHA-256 校验失败：{}",
                    dll.name
                )));
            }
            if let Ok(fp) = crate::fast_trust::Fingerprint::of(&dst) {
                fingerprints.push((dll.name.clone(), actual, fp));
            }
        }
        publish_staged_cuda_dir(
            &cuda_root,
            &staging,
            version,
            bundle_sha256,
            runtime_id,
            dlls,
            fingerprints,
            cancel,
        )
    })();
    if work.is_err() {
        let _ = fs::remove_dir_all(&staging);
    }
    work
}

/// Extract and SHA-256 verify the shared CUDA runtime ZIP archive into
/// `_runners/cuda-runtime/<bundle_sha256>/` and atomically switch `active.json`.
pub(crate) fn install_shared_cuda_from_zip<F>(
    models_root: &Path,
    zip_file: File,
    cancel: &CancellationToken,
    report: F,
) -> Result<PathBuf>
where
    F: FnMut(&str),
{
    let manifest = cuda_runtime_manifest()?;
    install_shared_cuda_from_zip_spec(
        models_root,
        zip_file,
        &manifest.runtime_id,
        &manifest.version,
        &manifest.bundle_sha256(),
        &manifest.dlls,
        cancel,
        report,
    )
}

#[allow(clippy::too_many_arguments)]
fn install_shared_cuda_from_zip_spec<F>(
    models_root: &Path,
    mut zip_file: File,
    runtime_id: &str,
    version: &str,
    bundle_sha256: &str,
    dlls: &[PinnedBinary],
    cancel: &CancellationToken,
    mut report: F,
) -> Result<PathBuf>
where
    F: FnMut(&str),
{
    let cuda_root = cuda_runtime_root(models_root);
    fs::create_dir_all(&cuda_root)?;
    let staging = cuda_root.join(format!(".cuda-stage-{}", uuid::Uuid::new_v4().simple()));
    fs::create_dir(&staging)?;

    let work = (|| -> Result<PathBuf> {
        let (entries, cd_offset) = read_zip_entries(&mut zip_file)?;
        let expected_map: BTreeMap<String, &PinnedBinary> = dlls
            .iter()
            .map(|d| (d.name.to_ascii_lowercase(), d))
            .collect();
        let table = crc32_table();
        let mut seen = HashSet::new();
        let mut verified = HashSet::new();
        let mut fingerprints = Vec::with_capacity(dlls.len());
        let mut total_extracted = 0u64;
        let mut buf = vec![0u8; 256 * 1024];

        for entry in entries {
            if cancel.is_cancelled() {
                return Err(ApiError::new(499, "ABORT_ERR", "共享 CUDA 运行库安装已取消"));
            }
            if entry.name.ends_with('/') {
                continue;
            }
            let unix_mode = (entry.external_attrs >> 16) & 0o170000;
            if unix_mode == 0o120000 {
                return Err(ApiError::new(
                    502,
                    "ARCHIVE_INVALID",
                    format!("共享 CUDA 压缩包包含符号链接：{}", entry.name),
                ));
            }
            if !is_safe_flat_filename(&entry.name) {
                return Err(ApiError::new(
                    502,
                    "ARCHIVE_INVALID",
                    format!("共享 CUDA 压缩包包含非法文件名：{}", entry.name),
                ));
            }
            let lower = entry.name.to_ascii_lowercase();
            if !seen.insert(lower.clone()) {
                return Err(ApiError::new(
                    502,
                    "ARCHIVE_INVALID",
                    format!("共享 CUDA 压缩包包含重复文件：{}", entry.name),
                ));
            }
            let is_binary = lower.ends_with(".dll") || lower.ends_with(".exe");
            let Some(pinned) = expected_map.get(&lower).copied() else {
                if is_binary {
                    return Err(ApiError::new(
                        502,
                        "ARCHIVE_INVALID",
                        format!("共享 CUDA 压缩包包含未登记的二进制文件：{}", entry.name),
                    ));
                }
                continue;
            };
            if entry.uncompressed_size != pinned.bytes {
                return Err(ApiError::new(
                    502,
                    "ARCHIVE_DIGEST_MISMATCH",
                    format!("共享 CUDA 组件大小与清单不符：{}", entry.name),
                ));
            }
            total_extracted = total_extracted.saturating_add(entry.uncompressed_size);
            if total_extracted > MAX_ZIP_TOTAL_BYTES {
                return Err(ApiError::new(502, "ARCHIVE_INVALID", "共享 CUDA 压缩包解压体积超限"));
            }

            if entry.local_header_offset.saturating_add(30) > cd_offset {
                return Err(ApiError::new(502, "ARCHIVE_INVALID", "ZIP 本地文件头越界"));
            }
            zip_file.seek(SeekFrom::Start(entry.local_header_offset))?;
            let mut lfh = [0u8; 30];
            zip_file.read_exact(&mut lfh)?;
            if read_u32(&lfh, 0) != LFH_SIG
                || (read_u16(&lfh, 6) & 0x0001) != 0
                || read_u16(&lfh, 8) != entry.method
            {
                return Err(ApiError::new(502, "ARCHIVE_INVALID", "ZIP 本地文件头校验失败"));
            }
            let data_start = entry
                .local_header_offset
                .saturating_add(30)
                .saturating_add(u64::from(read_u16(&lfh, 26)))
                .saturating_add(u64::from(read_u16(&lfh, 28)));
            if data_start.saturating_add(entry.compressed_size) > cd_offset {
                return Err(ApiError::new(502, "ARCHIVE_INVALID", "ZIP 数据区越界"));
            }
            zip_file.seek(SeekFrom::Start(data_start))?;

            let out_path = staging.join(&pinned.name);
            let mut out_opts = OpenOptions::new();
            out_opts.create_new(true).read(true).write(true);
            #[cfg(windows)]
            out_opts.share_mode(1);
            let mut out_file = out_opts.open(&out_path)?;

            let mut sha_ctx = aws_lc_rs::digest::Context::new(&aws_lc_rs::digest::SHA256);
            let mut crc = !0u32;
            let mut written = 0u64;
            let mut header = [0u8; 2];
            let mut header_len = 0usize;

            let compressed = (&mut zip_file).take(entry.compressed_size);
            match entry.method {
                0 => {
                    let mut reader = compressed;
                    loop {
                        if cancel.is_cancelled() {
                            return Err(ApiError::new(499, "ABORT_ERR", "共享 CUDA 运行库安装已取消"));
                        }
                        let n = reader.read(&mut buf)?;
                        if n == 0 {
                            break;
                        }
                        if header_len < 2 {
                            let take = (2 - header_len).min(n);
                            header[header_len..header_len + take].copy_from_slice(&buf[..take]);
                            header_len += take;
                        }
                        written += n as u64;
                        if written > pinned.bytes {
                            return Err(ApiError::new(502, "ARCHIVE_INVALID", "共享 CUDA 解压大小超限"));
                        }
                        out_file.write_all(&buf[..n])?;
                        crc = crc32_update(&table, crc, &buf[..n]);
                        sha_ctx.update(&buf[..n]);
                    }
                }
                8 => {
                    let mut decoder = DeflateDecoder::new(compressed);
                    loop {
                        if cancel.is_cancelled() {
                            return Err(ApiError::new(499, "ABORT_ERR", "共享 CUDA 运行库安装已取消"));
                        }
                        let n = decoder.read(&mut buf)?;
                        if n == 0 {
                            break;
                        }
                        if header_len < 2 {
                            let take = (2 - header_len).min(n);
                            header[header_len..header_len + take].copy_from_slice(&buf[..take]);
                            header_len += take;
                        }
                        written += n as u64;
                        if written > pinned.bytes {
                            return Err(ApiError::new(502, "ARCHIVE_INVALID", "共享 CUDA 解压大小超限"));
                        }
                        out_file.write_all(&buf[..n])?;
                        crc = crc32_update(&table, crc, &buf[..n]);
                        sha_ctx.update(&buf[..n]);
                    }
                }
                other => {
                    return Err(ApiError::new(
                        502,
                        "ARCHIVE_INVALID",
                        format!("不支持的 ZIP 压缩算法：{other}"),
                    ));
                }
            }
            out_file.sync_all()?;
            let actual = hex::encode(sha_ctx.finish().as_ref());
            if header != *b"MZ"
                || written != pinned.bytes
                || (!crc) != entry.crc32
                || !actual.eq_ignore_ascii_case(&pinned.sha256)
            {
                return Err(ApiError::new(
                    502,
                    "ARCHIVE_DIGEST_MISMATCH",
                    format!("共享 CUDA 运行库组件校验失败：{}", pinned.name),
                ));
            }
            if let Ok(fp) = crate::fast_trust::Fingerprint::of(&out_file) {
                fingerprints.push((pinned.name.clone(), actual, fp));
            }
            drop(out_file);
            verified.insert(lower);
            report(&format!("已校验共享 CUDA 组件：{}", pinned.name));
        }

        for dll in dlls {
            if !verified.contains(&dll.name.to_ascii_lowercase()) {
                return Err(ApiError::new(
                    502,
                    "ARCHIVE_INCOMPLETE",
                    format!("共享 CUDA 压缩包缺少组件：{}", dll.name),
                ));
            }
        }

        publish_staged_cuda_dir(
            &cuda_root,
            &staging,
            version,
            bundle_sha256,
            runtime_id,
            dlls,
            fingerprints,
            cancel,
        )
    })();

    if work.is_err() {
        let _ = fs::remove_dir_all(&staging);
    }
    work
}

/// Roll back `_runners/cuda-runtime/active.json` to `previous.json` only after
/// re-verifying every pinned DLL in the previous revision.
pub(crate) fn rollback_shared_cuda(
    models_root: &Path,
    cancel: &CancellationToken,
) -> Result<Option<PathBuf>> {
    let cuda_root = cuda_runtime_root(models_root);
    let previous_path = cuda_root.join("previous.json");
    let Some(previous) = read_pointer(&previous_path) else {
        return Ok(None);
    };
    if previous.architecture != "shared" {
        return Ok(None);
    }
    let rev_dir = cuda_root.join(&previous.sha256);
    let Some((_, dlls)) = read_cuda_receipt_dlls(&rev_dir) else {
        return Ok(None);
    };
    if verify_cuda_dir_pinned(&rev_dir, &dlls, false, true, cancel).is_err() {
        return Ok(None);
    }
    write_pointer(&cuda_root.join("active.json"), &previous)?;
    Ok(Some(rev_dir))
}

/// Atomically unpack, SHA-256 verify, and publish a Brotli-compressed native
/// executable (`huiyu-h3.exe` or `huiyu-voxcpm2.exe`), recording the previous
/// active revision for rollback.
pub(crate) fn install_runner_brotli(
    engine_root: &Path,
    executable: &str,
    version: &str,
    variant: &RunnerVariant,
    archive_path: &Path,
    cancel: &CancellationToken,
) -> Result<PathBuf> {
    if !valid_arch(&variant.architecture) || !valid_semver(version) {
        return Err(invalid_error("原生引擎版本或架构参数无效"));
    }
    let target_dir = variant_dir(engine_root, &variant.architecture, &variant.sha256);
    fs::create_dir_all(&target_dir)?;
    let source = pin_exact_full(
        archive_path,
        Some(variant.archive_bytes),
        Some(&variant.archive_sha256),
        MAX_EXE_BYTES,
        false,
        cancel,
    )?;
    let mut decoder = brotli::Decompressor::new(source, 128 * 1024);
    let mut staging = tempfile::NamedTempFile::new_in(&target_dir)?;
    let mut buf = vec![0u8; 256 * 1024];
    let mut digest = Sha256::new();
    let mut written = 0u64;
    let mut header = [0u8; 2];
    let mut header_len = 0usize;
    loop {
        if cancel.is_cancelled() {
            return Err(ApiError::new(499, "ABORT_ERR", "原生引擎安装已取消"));
        }
        let count = decoder
            .read(&mut buf)
            .map_err(|_| invalid_error("原生引擎压缩包解压失败"))?;
        if count == 0 {
            break;
        }
        if header_len < 2 {
            let take = (2 - header_len).min(count);
            header[header_len..header_len + take].copy_from_slice(&buf[..take]);
            header_len += take;
        }
        written += count as u64;
        if written > variant.bytes {
            return Err(invalid_error("原生引擎解压体积超出清单声明"));
        }
        digest.update(&buf[..count]);
        staging.write_all(&buf[..count])?;
    }
    let actual = hex::encode(digest.finalize());
    if header != *b"MZ"
        || written != variant.bytes
        || !actual.eq_ignore_ascii_case(&variant.sha256)
    {
        return Err(invalid_error("原生引擎二进制 PE 头或 SHA-256 校验未通过"));
    }
    staging.as_file_mut().sync_all()?;
    let fp = crate::fast_trust::Fingerprint::of(staging.as_file()).ok();
    let exe_path = target_dir.join(executable);
    if cancel.is_cancelled() {
        return Err(ApiError::new(499, "ABORT_ERR", "原生引擎安装已取消"));
    }
    staging
        .persist(&exe_path)
        .map_err(|error| ApiError::from(error.error))?;
    if let Some(fingerprint) = fp {
        crate::fast_trust::record_verified(&exe_path, &actual, &fingerprint);
    }

    let arch_root = engine_root.join(&variant.architecture);
    let active_path = arch_root.join("active.json");
    let previous_path = arch_root.join("previous.json");
    if let Some(current) = read_pointer(&active_path)
        && current.sha256 != variant.sha256
    {
        write_pointer(&previous_path, &current)?;
    }
    write_pointer(
        &active_path,
        &RevisionPointer {
            architecture: variant.architecture.clone(),
            sha256: variant.sha256.clone(),
            version: version.to_owned(),
        },
    )?;
    Ok(exe_path)
}

/// Restore the previously active verified revision for a native executable
/// runner if its on-disk PE binary still passes full SHA-256 verification.
pub(crate) fn rollback_runner(
    engine_root: &Path,
    executable: &str,
    arch: &str,
    cancel: &CancellationToken,
) -> Result<Option<PathBuf>> {
    if !valid_arch(arch) {
        return Ok(None);
    }
    let arch_root = engine_root.join(arch);
    let previous_path = arch_root.join("previous.json");
    let Some(previous) = read_pointer(&previous_path) else {
        return Ok(None);
    };
    if previous.architecture != arch {
        return Ok(None);
    }
    let exe = variant_dir(engine_root, arch, &previous.sha256).join(executable);
    if pin_exact_full(&exe, None, Some(&previous.sha256), MAX_EXE_BYTES, true, cancel).is_err() {
        return Ok(None);
    }
    write_pointer(&arch_root.join("active.json"), &previous)?;
    Ok(Some(exe))
}

/// Resolve a verified native executable (`huiyu-h3.exe` or `huiyu-voxcpm2.exe`)
/// along with write-blocking leases on the executable, any variant-specific DLLs,
/// and the shared CUDA runtime DLLs.
pub(crate) fn resolve_runner(
    models_root: &Path,
    app_root: &Path,
    engine: RunnerEngine,
    capability: (i32, i32),
    cancel: &CancellationToken,
) -> Option<ResolvedRunner> {
    let arch = architecture_for_capability(capability)?;
    let manifest = load_unified_manifest(app_root);
    let manifest_variant = manifest
        .as_ref()
        .and_then(|m| m.variant(engine, arch).map(|v| (m.version.as_str(), v)));

    let engine_root = engine_runners_root(models_root, engine);
    let arch_root = engine_root.join(arch);
    let active_ptr = read_pointer(&arch_root.join("active.json"));
    let previous_ptr = read_pointer(&arch_root.join("previous.json"));

    let (dir, sha256, expected_bytes, extra_dlls) = match (&active_ptr, manifest_variant) {
        (Some(ptr), Some((_, variant)))
            if ptr.architecture == arch && ptr.sha256 == variant.sha256 =>
        {
            (
                variant_dir(&engine_root, arch, &ptr.sha256),
                variant.sha256.clone(),
                Some(variant.bytes),
                variant.dlls.as_slice(),
            )
        }
        (Some(ptr), _)
            if ptr.architecture == arch
                && previous_ptr
                    .as_ref()
                    .is_some_and(|prev| prev.architecture == arch && prev.sha256 == ptr.sha256) =>
        {
            // Explicitly rolled-back revision pinned by previous.json.
            (
                variant_dir(&engine_root, arch, &ptr.sha256),
                ptr.sha256.clone(),
                None,
                &[][..],
            )
        }
        (_, Some((_, variant))) => (
            variant_dir(&engine_root, arch, &variant.sha256),
            variant.sha256.clone(),
            Some(variant.bytes),
            variant.dlls.as_slice(),
        ),
        _ => return None,
    };

    let executable = dir.join(engine.executable());
    let mut leases = Vec::with_capacity(4 + extra_dlls.len());
    let exe_lease = if expected_bytes.is_some() {
        pin_exact_cached(&executable, expected_bytes, &sha256, MAX_EXE_BYTES, cancel).ok()?
    } else {
        pin_exact_full(&executable, None, Some(&sha256), MAX_EXE_BYTES, true, cancel).ok()?
    };
    leases.push(exe_lease);

    for dll in extra_dlls {
        let dll_path = dir.join(&dll.name);
        leases.push(
            pin_exact_cached(&dll_path, Some(dll.bytes), &dll.sha256, MAX_DLL_BYTES, cancel)
                .ok()?,
        );
    }

    // Attach shared CUDA runtime leases (preferring _runners/cuda-runtime, falling back to legacy sd-cpp).
    let cuda = resolve_shared_cuda(models_root, cancel);
    let cuda_dir = if let Some(shared) = cuda {
        leases.extend(shared.leases);
        Some(shared.directory)
    } else {
        None
    };

    Some(ResolvedRunner {
        directory: dir,
        executable,
        cuda_dir,
        leases,
    })
}

fn can_rollback_engine(engine_root: &Path, executable: &str, arch: &str) -> Option<String> {
    let arch_root = engine_root.join(arch);
    let active = read_pointer(&arch_root.join("active.json"))?;
    let previous = read_pointer(&arch_root.join("previous.json"))?;
    if previous.architecture != arch || previous.sha256 == active.sha256 {
        return None;
    }
    let exe = variant_dir(engine_root, arch, &previous.sha256).join(executable);
    exe.is_file().then_some(previous.version)
}

fn can_rollback_cuda(models_root: &Path) -> Option<String> {
    let cuda_root = cuda_runtime_root(models_root);
    let active = read_pointer(&cuda_root.join("active.json"))?;
    let previous = read_pointer(&cuda_root.join("previous.json"))?;
    if previous.architecture != "shared" || previous.sha256 == active.sha256 {
        return None;
    }
    let rev_dir = cuda_root.join(&previous.sha256);
    read_cuda_receipt_dlls(&rev_dir)
        .filter(|(_, dlls)| dlls.iter().all(|d| rev_dir.join(&d.name).is_file()))
        .map(|_| previous.version)
}

/// Produce the unified desktop setup view for shared CUDA runtime + all native
/// inference runners (`sd-cpp`, `huiyu-h3`, `voxcpm2`).
pub(crate) fn inspect_status(
    workspace: &Path,
    app_root: &Path,
    hardware: &Value,
    sd_cpp_core: &Value,
) -> Result<Value> {
    let models_root = workspace.join("inference/models");
    let cancel = CancellationToken::new();
    let cuda_manifest = cuda_runtime_manifest()?;
    let target_cuda_sha = cuda_manifest.bundle_sha256();
    let arch = architecture_from_hardware(hardware);
    let cuda_resolved = resolve_shared_cuda(&models_root, &cancel);
    let cuda_active_ptr = read_pointer(&cuda_runtime_root(&models_root).join("active.json"));
    let cuda_installed = cuda_resolved.is_some();
    let cuda_legacy_adopted = cuda_resolved.as_ref().is_some_and(|c| c.legacy_sdcpp);
    let cuda_outdated = cuda_resolved
        .as_ref()
        .is_some_and(|c| !c.legacy_sdcpp && c.sha256 != target_cuda_sha);
    let cuda_prev = can_rollback_cuda(&models_root);
    let parse_pair = |raw: &str| -> Option<[u32; 2]> {
        let mut parts = raw.split('.').filter_map(|p| p.parse::<u32>().ok());
        Some([parts.next()?, parts.next()?])
    };
    let windows_ok = hardware["windowsBuild"]
        .as_u64()
        .is_none_or(|b| b >= cuda_manifest.minimum_windows_build);
    let cuda_supported = cfg!(all(windows, target_arch = "x86_64"))
        && windows_ok
        && hardware["devices"]
            .as_array()
            .and_then(|list| list.first())
            .is_some_and(|device| {
                let driver_ok = parse_pair(device["driverVersion"].as_str().unwrap_or(""))
                    .zip(parse_pair(&cuda_manifest.minimum_nvidia_driver))
                    .is_some_and(|(actual, minimum)| actual >= minimum);
                let cap_ok = device["computeCapability"]
                    .as_str()
                    .and_then(|s| s.parse::<f64>().ok())
                    .is_some_and(|cc| cc >= cuda_manifest.minimum_compute_capability);
                driver_ok && cap_ok
            });

    let cuda_download_bytes = if (cuda_installed && !cuda_outdated) || cuda_legacy_adopted {
        0
    } else {
        cuda_manifest.download_bytes
    };
    let cuda_required_bytes = if cuda_installed && !cuda_outdated {
        0
    } else if cuda_legacy_adopted {
        cuda_manifest.dlls.iter().map(|d| d.bytes).sum::<u64>()
    } else {
        cuda_manifest.required_free_bytes
    };

    let cuda_view = json!({
        "id": "cuda-runtime",
        "label": cuda_manifest.label,
        "installed": cuda_installed,
        "legacyAdopted": cuda_legacy_adopted,
        "outdated": cuda_outdated,
        "supported": cuda_supported,
        "activeVersion": cuda_resolved.as_ref().map(|c| c.version.as_str()).or_else(|| cuda_active_ptr.as_ref().map(|p| p.version.as_str())),
        "targetVersion": cuda_manifest.version,
        "canRollback": cuda_prev.is_some(),
        "previousVersion": cuda_prev,
        "downloadBytes": cuda_download_bytes,
        "requiredBytes": cuda_required_bytes,
        "directory": cuda_resolved.as_ref().map(|c| c.directory.clone()).unwrap_or_else(|| cuda_runtime_root(&models_root)),
        "dllCount": cuda_manifest.dlls.len(),
        "sources": cuda_manifest.sources,
    });

    let unified = load_unified_manifest(app_root);
    let build_engine_view = |engine: RunnerEngine| -> Value {
        let engine_root = engine_runners_root(&models_root, engine);
        let variant = arch.and_then(|a| {
            unified
                .as_ref()
                .and_then(|m| m.variant(engine, a).map(|v| (m.version.as_str(), v)))
        });
        let active_ptr = arch.and_then(|a| read_pointer(&engine_root.join(a).join("active.json")));
        let prev_ver = arch.and_then(|a| can_rollback_engine(&engine_root, engine.executable(), a));

        let (installed, active_version, legacy_bin) = if let Some(a) = arch
            && let Some(ptr) = &active_ptr
            && variant_dir(&engine_root, a, &ptr.sha256)
                .join(engine.executable())
                .is_file()
        {
            (true, Some(ptr.version.clone()), false)
        } else if engine == RunnerEngine::VoxCpm2
            && crate::voice::voxcpm_native::discover_legacy_binary(app_root, workspace).is_some()
        {
            (true, Some("legacy".to_owned()), true)
        } else {
            (false, None, false)
        };

        let outdated = match (&active_ptr, variant) {
            (Some(ptr), Some((_, v))) => ptr.sha256 != v.sha256,
            (None, Some(_)) => legacy_bin,
            _ => false,
        };
        let manifest_available = variant.is_some();
        let supported = cfg!(all(windows, target_arch = "x86_64")) && arch.is_some() && cuda_supported;
        let engine_download = match variant {
            Some((_, v)) if !installed || outdated => v.archive_bytes,
            _ => 0,
        };
        let total_download = if manifest_available && (!installed || outdated) {
            engine_download.saturating_add(if cuda_installed { 0 } else { cuda_download_bytes })
        } else {
            0
        };
        let total_required = match variant {
            Some((_, v)) if !installed || outdated => v
                .bytes
                .saturating_add(v.archive_bytes)
                .saturating_add(if cuda_installed { 0 } else { cuda_required_bytes }),
            _ => 0,
        };

        json!({
            "id": engine.id(),
            "label": engine.label(),
            "architecture": arch,
            "installed": installed,
            "legacyAdopted": legacy_bin,
            "outdated": outdated,
            "supported": supported,
            "manifestAvailable": manifest_available,
            "activeVersion": active_version,
            "targetVersion": variant.map(|(ver, _)| ver),
            "canRollback": prev_ver.is_some(),
            "previousVersion": prev_ver,
            "downloadBytes": total_download,
            "requiredBytes": total_required,
            "requiresSharedCuda": true,
            "directory": engine_root,
        })
    };

    let sd_cpp_view = json!({
        "id": "sd-cpp",
        "label": "sd.cpp 原生绘图与视频核心",
        "architecture": sd_cpp_core["acceleration"]["architecture"].as_str().or(arch),
        "installed": sd_cpp_core["installed"] == true,
        "legacyAdopted": false,
        "outdated": sd_cpp_core["outdated"] == true || sd_cpp_core["acceleration"]["installed"] == false,
        "supported": sd_cpp_core["supported"] == true,
        "manifestAvailable": true,
        "activeVersion": if sd_cpp_core["installed"] == true { sd_cpp_core["release"].as_str() } else { None },
        "targetVersion": sd_cpp_core["release"].as_str(),
        "canRollback": false,
        "previousVersion": Value::Null,
        "downloadBytes": sd_cpp_core["downloadBytes"].as_u64().unwrap_or(0),
        "requiredBytes": sd_cpp_core["requiredBytes"].as_u64().unwrap_or(0),
        "requiresSharedCuda": sd_cpp_core["backend"] == "cuda",
        "directory": runners_root(&models_root).join("sd-cpp"),
    });

    Ok(json!({
        "architecture": arch,
        "cudaRuntime": cuda_view,
        "runners": [
            sd_cpp_view,
            build_engine_view(RunnerEngine::HuiyuH3),
            build_engine_view(RunnerEngine::VoxCpm2),
        ],
    }))
}

// --- Pure-Rust bounded ZIP reader helpers (mirrors sd_cpp_runtime invariants) ---

struct ZipEntry {
    name: String,
    method: u16,
    crc32: u32,
    compressed_size: u64,
    uncompressed_size: u64,
    local_header_offset: u64,
    external_attrs: u32,
}

fn read_u16(b: &[u8], off: usize) -> u16 {
    u16::from_le_bytes([b[off], b[off + 1]])
}

fn read_u32(b: &[u8], off: usize) -> u32 {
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

fn crc32_table() -> [u32; 256] {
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

fn crc32_update(table: &[u32; 256], mut crc: u32, bytes: &[u8]) -> u32 {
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

fn read_zip_entries(file: &mut File) -> Result<(Vec<ZipEntry>, u64)> {
    let len = file.seek(SeekFrom::End(0))?;
    if len < 22 {
        return Err(ApiError::new(502, "ARCHIVE_INVALID", "压缩包不完整（小于最小 ZIP 头）"));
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
    let eocd_pos =
        eocd_pos.ok_or_else(|| ApiError::new(502, "ARCHIVE_INVALID", "无法识别 ZIP 目录结构"))?;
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
        let z64_offset = read_u64(&loc, 8);
        if read_u32(&loc, 4) != 0
            || read_u32(&loc, 16) > 1
            || z64_offset.saturating_add(56) > eocd_file_offset - 20
        {
            return Err(ApiError::new(502, "ARCHIVE_INVALID", "不支持多卷或越界 ZIP64"));
        }
        let mut z64 = [0u8; 56];
        file.seek(SeekFrom::Start(z64_offset))?;
        file.read_exact(&mut z64)?;
        if read_u32(&z64, 0) != ZIP64_EOCD_SIG {
            return Err(ApiError::new(502, "ARCHIVE_INVALID", "ZIP64 头签名无效"));
        }
        entry_count = read_u64(&z64, 32);
        cd_size = read_u64(&z64, 40);
        cd_offset = read_u64(&z64, 48);
    } else if disk_number != 0 || cd_start_disk != 0 || u64::from(entries_on_disk) != entry_count {
        return Err(ApiError::new(502, "ARCHIVE_INVALID", "不支持多卷 ZIP"));
    }

    if entry_count > MAX_ZIP_FILES as u64
        || cd_size > 8 * 1024 * 1024
        || cd_offset.saturating_add(cd_size) > eocd_file_offset
    {
        return Err(ApiError::new(502, "ARCHIVE_INVALID", "ZIP 中央目录超限或已损坏"));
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
        if read_u16(&cd, cursor + 8) & 0x0001 != 0 {
            return Err(ApiError::new(502, "ARCHIVE_INVALID", "不支持加密 ZIP 条目"));
        }
        let method = read_u16(&cd, cursor + 10);
        let crc32 = read_u32(&cd, cursor + 16);
        let mut compressed_size = u64::from(read_u32(&cd, cursor + 20));
        let mut uncompressed_size = u64::from(read_u32(&cd, cursor + 24));
        let name_len = read_u16(&cd, cursor + 28) as usize;
        let extra_len = read_u16(&cd, cursor + 30) as usize;
        let comment_len = read_u16(&cd, cursor + 32) as usize;
        let external_attrs = read_u32(&cd, cursor + 38);
        let mut local_header_offset = u64::from(read_u32(&cd, cursor + 42));

        let name_start = cursor + 46;
        let extra_start = name_start + name_len;
        let next = extra_start + extra_len + comment_len;
        if next > cd.len() {
            return Err(ApiError::new(502, "ARCHIVE_INVALID", "ZIP 条目越界"));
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

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::{Compression, write::DeflateEncoder};

    fn sha_hex(data: &[u8]) -> String {
        hex::encode(Sha256::digest(data))
    }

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

    fn pack_brotli(dir: &Path, name: &str, payload: &[u8]) -> (PathBuf, RunnerVariant) {
        let mut compressed = Vec::new();
        {
            let mut writer = brotli::CompressorWriter::new(&mut compressed, 4096, 5, 22);
            writer.write_all(payload).unwrap();
        }
        let archive = dir.join(name);
        fs::write(&archive, &compressed).unwrap();
        let variant = RunnerVariant {
            architecture: "sm89".into(),
            bytes: payload.len() as u64,
            sha256: sha_hex(payload),
            archive_bytes: compressed.len() as u64,
            archive_sha256: sha_hex(&compressed),
            dlls: vec![],
        };
        (archive, variant)
    }

    #[test]
    fn embedded_cuda_manifest_parses_and_pins_all_three_cuda12_dlls() {
        let manifest = cuda_runtime_manifest().unwrap();
        assert_eq!(manifest.runtime_id, "cuda-12.8-win-x64-shared");
        assert_eq!(manifest.directory, "_runners/cuda-runtime");
        let names = manifest.dll_names_lower();
        assert!(names.contains("cublas64_12.dll"));
        assert!(names.contains("cublaslt64_12.dll"));
        assert!(names.contains("cudart64_12.dll"));
        assert!(valid_sha256(&manifest.bundle_sha256()));
    }

    #[test]
    fn unified_manifest_parses_and_rejects_traversal_or_unknown_fields() {
        let h = "a".repeat(64);
        let doc = json!({
            "schemaVersion": 1,
            "version": "1.4.0",
            "sharedCudaRuntime": {
                "runtimeId": "cuda-12.8-win-x64-shared",
                "version": "12.8.4",
                "directory": "_runners/cuda-runtime",
                "manifestSha256": h,
                "dlls": [{"name": "cublas64_12.dll", "bytes": 100, "sha256": h}]
            },
            "engines": {
                "sd-cpp": { "directory": "_runners/sd-cpp-acceleration", "artifact": "stable-diffusion.dll", "stockRuntime": "sdcpp-master-1199-6f3aac6-cuda12", "requiresSharedCuda": true, "variants": [] },
                "huiyu-h3": { "directory": "_runners/h3-native", "artifact": "huiyu-h3.exe", "requiresSharedCuda": true, "variants": [{ "architecture": "sm89", "bytes": 512, "sha256": h, "archiveBytes": 256, "archiveSha256": h, "dlls": [] }] },
                "voxcpm2": { "directory": "_runners/voxcpm-native", "artifact": "huiyu-voxcpm2.exe", "requiresSharedCuda": true, "variants": [{ "architecture": "sm89", "bytes": 1024, "sha256": h, "archiveBytes": 512, "archiveSha256": h, "dlls": [] }] }
            }
        });
        let parsed = parse_unified_manifest(doc.to_string().as_bytes()).unwrap();
        assert_eq!(parsed.h3_variants.len(), 1);
        assert_eq!(parsed.voxcpm_variants.len(), 1);

        let bad_dll = doc.to_string().replace("cublas64_12.dll", "..\\evil.dll");
        assert!(parse_unified_manifest(bad_dll.as_bytes()).is_none());

        let mut extra_field = doc.clone();
        extra_field["unexpected"] = json!(true);
        assert!(parse_unified_manifest(extra_field.to_string().as_bytes()).is_none());
    }

    #[test]
    fn shared_cuda_install_interruption_verification_failure_and_rollback() {
        let temp = tempfile::tempdir().unwrap();
        let models = temp.path().join("models");
        let cancel = CancellationToken::new();

        let mk_dlls = |tag: &[u8]| {
            let b1 = [b"MZ-cublas-".as_slice(), tag].concat();
            let b2 = [b"MZ-cublasLt-".as_slice(), tag].concat();
            let b3 = [b"MZ-cudart-".as_slice(), tag].concat();
            let dlls = vec![
                PinnedBinary { name: "cublas64_12.dll".into(), bytes: b1.len() as u64, sha256: sha_hex(&b1) },
                PinnedBinary { name: "cublasLt64_12.dll".into(), bytes: b2.len() as u64, sha256: sha_hex(&b2) },
                PinnedBinary { name: "cudart64_12.dll".into(), bytes: b3.len() as u64, sha256: sha_hex(&b3) },
            ];
            let zip = build_zip(&[
                ("cublas64_12.dll", &b1, 8, 0),
                ("cublasLt64_12.dll", &b2, 0, 0),
                ("cudart64_12.dll", &b3, 8, 0),
            ]);
            let bundle = sha_hex(tag);
            (dlls, zip, bundle)
        };

        // 1. Install v1 cleanly.
        let (dlls_v1, zip_v1, bundle_v1) = mk_dlls(b"12.8.0");
        let zip_v1_path = temp.path().join("cuda_v1.zip");
        fs::write(&zip_v1_path, &zip_v1).unwrap();
        let dir_v1 = install_shared_cuda_from_zip_spec(
            &models,
            File::open(&zip_v1_path).unwrap(),
            "cuda-test",
            "12.8.0",
            &bundle_v1,
            &dlls_v1,
            &cancel,
            |_| {},
        )
        .unwrap();
        assert!(dir_v1.join("cublas64_12.dll").is_file());
        assert_eq!(
            read_pointer(&cuda_runtime_root(&models).join("active.json")).unwrap().sha256,
            bundle_v1
        );

        // 2. Interrupted install (cancelled token) leaves v1 active and cleans staging.
        let (dlls_v2, zip_v2, bundle_v2) = mk_dlls(b"12.8.4");
        let zip_v2_path = temp.path().join("cuda_v2.zip");
        fs::write(&zip_v2_path, &zip_v2).unwrap();
        let cancelled = CancellationToken::new();
        cancelled.cancel();
        let err = install_shared_cuda_from_zip_spec(
            &models,
            File::open(&zip_v2_path).unwrap(),
            "cuda-test",
            "12.8.4",
            &bundle_v2,
            &dlls_v2,
            &cancelled,
            |_| {},
        )
        .unwrap_err();
        assert_eq!(err.code, "ABORT_ERR");
        assert_eq!(
            read_pointer(&cuda_runtime_root(&models).join("active.json")).unwrap().sha256,
            bundle_v1
        );
        assert!(!cuda_runtime_root(&models).join(&bundle_v2).exists());

        // 3. Verification failure (tampered DLL digest or extra side-loaded DLL) leaves v1 untouched.
        let bad_zip_bytes = build_zip(&[
            ("cublas64_12.dll", b"MZ-cublas-TAMPER", 0, 0),
            ("cublasLt64_12.dll", b"MZ-cublasLt-12.8.4", 0, 0),
            ("cudart64_12.dll", b"MZ-cudart-12.8.4", 0, 0),
        ]);
        let bad_zip_path = temp.path().join("cuda_bad.zip");
        fs::write(&bad_zip_path, &bad_zip_bytes).unwrap();
        assert!(
            install_shared_cuda_from_zip_spec(
                &models,
                File::open(&bad_zip_path).unwrap(),
                "cuda-test",
                "12.8.4",
                &bundle_v2,
                &dlls_v2,
                &cancel,
                |_| {},
            )
            .is_err()
        );
        assert_eq!(
            read_pointer(&cuda_runtime_root(&models).join("active.json")).unwrap().sha256,
            bundle_v1
        );

        // 4. Successful upgrade to v2 records v1 as previous.json, then rollback restores v1.
        let dir_v2 = install_shared_cuda_from_zip_spec(
            &models,
            File::open(&zip_v2_path).unwrap(),
            "cuda-test",
            "12.8.4",
            &bundle_v2,
            &dlls_v2,
            &cancel,
            |_| {},
        )
        .unwrap();
        assert_eq!(
            read_pointer(&cuda_runtime_root(&models).join("active.json")).unwrap().sha256,
            bundle_v2
        );
        assert_eq!(
            read_pointer(&cuda_runtime_root(&models).join("previous.json")).unwrap().sha256,
            bundle_v1
        );
        assert_eq!(can_rollback_cuda(&models).as_deref(), Some("12.8.0"));

        let rolled = rollback_shared_cuda(&models, &cancel).unwrap().unwrap();
        assert_eq!(rolled, dir_v1);
        assert_eq!(
            read_pointer(&cuda_runtime_root(&models).join("active.json")).unwrap().sha256,
            bundle_v1
        );

        // 5. Tampering with previous revision refuses rollback cleanly.
        write_pointer(
            &cuda_runtime_root(&models).join("active.json"),
            &RevisionPointer { architecture: "shared".into(), sha256: bundle_v2.clone(), version: "12.8.4".into() },
        )
        .unwrap();
        fs::write(dir_v1.join("cublas64_12.dll"), b"MZ-corrupted-v1").unwrap();
        assert!(rollback_shared_cuda(&models, &cancel).unwrap().is_none());
        assert_eq!(
            read_pointer(&cuda_runtime_root(&models).join("active.json")).unwrap().sha256,
            bundle_v2
        );
        assert!(dir_v2.join("cublas64_12.dll").is_file());
    }

    #[test]
    fn runner_brotli_install_cancel_tamper_upgrade_and_rollback_boundaries() {
        let temp = tempfile::tempdir().unwrap();
        let engine_root = temp.path().join("voxcpm-native");
        let cancel = CancellationToken::new();

        // Install v1.
        let (a1, v1) = pack_brotli(temp.path(), "v1.br", b"MZ-voxcpm-v1-binary");
        let exe1 = install_runner_brotli(&engine_root, VOXCPM_EXECUTABLE, "1.4.0", &v1, &a1, &cancel).unwrap();
        assert!(exe1.is_file());

        // Interrupted upgrade (cancelled) must preserve v1 as active.
        let (a2, v2) = pack_brotli(temp.path(), "v2.br", b"MZ-voxcpm-v2-binary");
        let cancelled = CancellationToken::new();
        cancelled.cancel();
        let err = install_runner_brotli(&engine_root, VOXCPM_EXECUTABLE, "1.4.1", &v2, &a2, &cancelled).unwrap_err();
        assert_eq!(err.code, "ABORT_ERR");
        assert_eq!(read_pointer(&engine_root.join("sm89/active.json")).unwrap().sha256, v1.sha256);

        // Verification failure: archive digest mismatch must not replace v1.
        let mut bad_variant = v2.clone();
        bad_variant.archive_sha256 = "0".repeat(64);
        assert!(install_runner_brotli(&engine_root, VOXCPM_EXECUTABLE, "1.4.1", &bad_variant, &a2, &cancel).is_err());
        assert_eq!(read_pointer(&engine_root.join("sm89/active.json")).unwrap().sha256, v1.sha256);

        // Verification failure: non-PE payload rejected even with matching digest.
        let (bad_pe, bad_pe_var) = pack_brotli(temp.path(), "badpe.br", b"NOT-MZ-PAYLOAD");
        assert!(install_runner_brotli(&engine_root, VOXCPM_EXECUTABLE, "1.4.1", &bad_pe_var, &bad_pe, &cancel).is_err());

        // Upgrade to v2 and verify rollback restores v1.
        let exe2 = install_runner_brotli(&engine_root, VOXCPM_EXECUTABLE, "1.4.1", &v2, &a2, &cancel).unwrap();
        assert!(exe2.is_file());
        assert_eq!(read_pointer(&engine_root.join("sm89/active.json")).unwrap().sha256, v2.sha256);
        assert_eq!(read_pointer(&engine_root.join("sm89/previous.json")).unwrap().sha256, v1.sha256);

        let rolled = rollback_runner(&engine_root, VOXCPM_EXECUTABLE, "sm89", &cancel).unwrap().unwrap();
        assert_eq!(rolled, exe1);
        assert_eq!(read_pointer(&engine_root.join("sm89/active.json")).unwrap().sha256, v1.sha256);

        // Tampering with v1 after switching back to v2 makes rollback refuse safely.
        write_pointer(
            &engine_root.join("sm89/active.json"),
            &RevisionPointer { architecture: "sm89".into(), sha256: v2.sha256.clone(), version: "1.4.1".into() },
        )
        .unwrap();
        fs::write(&exe1, b"MZ-tampered-v1").unwrap();
        assert!(rollback_runner(&engine_root, VOXCPM_EXECUTABLE, "sm89", &cancel).unwrap().is_none());
        assert_eq!(read_pointer(&engine_root.join("sm89/active.json")).unwrap().sha256, v2.sha256);
    }

    #[test]
    fn shared_cuda_adoption_from_legacy_dir_and_write_lease() {
        let temp = tempfile::tempdir().unwrap();
        let models = temp.path().join("models");
        let legacy_sdcpp = runners_root(&models).join("sd-cpp");
        fs::create_dir_all(&legacy_sdcpp).unwrap();
        let b1 = b"MZ-legacy-cublas-dll";
        let b2 = b"MZ-legacy-cublasLt-dll";
        let b3 = b"MZ-legacy-cudart-dll";
        fs::write(legacy_sdcpp.join("cublas64_12.dll"), b1).unwrap();
        fs::write(legacy_sdcpp.join("cublasLt64_12.dll"), b2).unwrap();
        fs::write(legacy_sdcpp.join("cudart64_12.dll"), b3).unwrap();
        let dlls = vec![
            PinnedBinary { name: "cublas64_12.dll".into(), bytes: b1.len() as u64, sha256: sha_hex(b1) },
            PinnedBinary { name: "cublasLt64_12.dll".into(), bytes: b2.len() as u64, sha256: sha_hex(b2) },
            PinnedBinary { name: "cudart64_12.dll".into(), bytes: b3.len() as u64, sha256: sha_hex(b3) },
        ];
        let bundle = sha_hex(b"adopted-legacy");
        let cancel = CancellationToken::new();
        let adopted = adopt_shared_cuda_with_spec(
            &models,
            &legacy_sdcpp,
            "cuda-legacy-test",
            "12.8.4",
            &bundle,
            &dlls,
            &cancel,
        )
        .unwrap();
        let leases = verify_cuda_dir_pinned(&adopted, &dlls, false, true, &cancel).unwrap();
        assert_eq!(leases.len(), 3);
        #[cfg(windows)]
        assert!(fs::write(adopted.join("cublas64_12.dll"), b"MZ-overwrite-attempt").is_err());
        drop(leases);
        assert_eq!(fs::read(adopted.join("cublas64_12.dll")).unwrap(), b1);
    }

    #[test]
    fn resolve_runner_honors_rolled_back_revision_and_legacy_manifest_fallback() {
        let temp = tempfile::tempdir().unwrap();
        let app = temp.path().join("app");
        let models = temp.path().join("models");
        let ext = huiyu_core::config::extension_root(&app);
        fs::create_dir_all(&ext).unwrap();
        let cancel = CancellationToken::new();

        let (a1, v1) = pack_brotli(temp.path(), "h3-v1.br", b"MZ-h3-v1-engine");
        let (a2, v2) = pack_brotli(temp.path(), "h3-v2.br", b"MZ-h3-v2-engine");
        let h3_root = engine_runners_root(&models, RunnerEngine::HuiyuH3);
        let exe1 = install_runner_brotli(&h3_root, H3_EXECUTABLE, "1.4.0", &v1, &a1, &cancel).unwrap();
        let exe2 = install_runner_brotli(&h3_root, H3_EXECUTABLE, "1.4.1", &v2, &a2, &cancel).unwrap();

        // Write legacy h3-native-runtime.json pointing to v2 (no native-runners.json yet).
        let legacy_manifest = json!({
            "schemaVersion": 1,
            "version": "1.4.1",
            "variants": [v2],
        });
        fs::write(ext.join(LEGACY_H3_MANIFEST), legacy_manifest.to_string()).unwrap();

        // Active v2 resolves cleanly through legacy manifest fallback.
        let resolved_v2 = resolve_runner(&models, &app, RunnerEngine::HuiyuH3, (8, 9), &cancel).unwrap();
        assert_eq!(resolved_v2.executable, exe2);
        drop(resolved_v2);

        // Roll back to v1: resolve_runner must now resolve v1 even though manifest targets v2.
        let rolled = rollback_runner(&h3_root, H3_EXECUTABLE, "sm89", &cancel).unwrap().unwrap();
        assert_eq!(rolled, exe1);
        let resolved_v1 = resolve_runner(&models, &app, RunnerEngine::HuiyuH3, (8, 9), &cancel).unwrap();
        assert_eq!(resolved_v1.executable, exe1);
        #[cfg(windows)]
        assert!(fs::write(&exe1, b"MZ-overwrite-while-leased").is_err());
        drop(resolved_v1);
    }
}
