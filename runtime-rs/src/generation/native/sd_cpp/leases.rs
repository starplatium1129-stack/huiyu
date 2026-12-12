//! sd.cpp resource selection, file identity checks, and verified LoRA staging.

use super::super::{adapters, closed, resources};
use crate::error::{ApiError, Result};
use regex::Regex;
use serde_json::Value;
use std::{
    collections::BTreeMap,
    fs::File,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::LazyLock,
    time::UNIX_EPOCH,
};
use tokio_util::sync::CancellationToken;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(in super::super) struct WeightIdentity {
    pub(super) path: PathBuf,
    pub(super) sha256: String,
    pub(super) mtime_ns: u128,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct LoraIdentity {
    pub(super) path: PathBuf,
    pub(super) sha256: String,
    strength_bits: u64,
}

pub(super) struct FileLease {
    pub(super) path: PathBuf,
    #[cfg(not(windows))]
    sha256: String,
    identity: Option<crate::file_identity::Identity>,
    _handle: Option<File>,
    _ancestors: Vec<File>,
    locked: bool,
}

impl FileLease {
    #[cfg(windows)]
    pub(super) fn handle(&self) -> Option<&File> {
        self._handle.as_ref()
    }

    #[cfg(all(windows, test))]
    pub(super) fn identity(&self) -> Option<&crate::file_identity::Identity> {
        self.identity.as_ref()
    }

    pub(super) fn valid(&self) -> bool {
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

pub(in super::super) fn reject_reparse_chain(root: &Path, path: &Path) -> Result<()> {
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

const MAX_LORAS: usize = 4;
pub(super) static LORA_TAG: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)<\s*lora\b").unwrap());
static LORA_FORMAT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^<lora:([a-zA-Z0-9_-]{1,100}):(-?[0-9]+(?:\.[0-9]+)?)>").unwrap());

pub(super) fn invalid_lora() -> ApiError {
    ApiError::invalid("LoRA 需使用 <lora:文件名:权重>，文件名只能包含英文字母、数字、下划线和连字符，权重须在 -2 至 2 之间")
}

fn lora_stem(stem: &str) -> Result<&str> {
    let reserved = stem.to_ascii_uppercase();
    if stem.is_empty() || stem.len() > 100
        || !stem.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        || matches!(reserved.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || reserved.len() == 4 && (reserved.starts_with("COM") || reserved.starts_with("LPT"))
            && reserved.as_bytes()[3].is_ascii_digit()
    {
        return Err(invalid_lora());
    }
    Ok(stem)
}

pub(crate) fn lora_path(root: &Path, stem: &str) -> Result<PathBuf> {
    let file = root.join(format!("{}.safetensors", lora_stem(stem)?));
    if !root.is_absolute()
        || reject_reparse_chain(root, &file).is_err()
        || !std::fs::symlink_metadata(&file).is_ok_and(|meta| meta.is_file() && meta.len() > 0)
    {
        return Err(ApiError::new(503, "NATIVE_LORA_UNAVAILABLE", "LoRA 权重文件不可用"));
    }
    Ok(file)
}

/// Translate CLI-style tags into the async server API's explicit LoRA entries.
pub(crate) fn parse_lora_prompt(prompt: &str) -> Result<(String, Vec<(&str, f64)>)> {
    let mut bindings = Vec::new();
    let mut text = String::with_capacity(prompt.len());
    let mut rest = prompt;
    while let Some(tag) = LORA_TAG.find(rest) {
        text.push_str(&rest[..tag.start()]);
        let fields = LORA_FORMAT.captures(&rest[tag.start()..]).ok_or_else(invalid_lora)?;
        let stem = lora_stem(fields.get(1).unwrap().as_str())?;
        let weight = fields[2].parse::<f64>().map_err(|_| invalid_lora())?;
        if !(-2.0..=2.0).contains(&weight) || bindings.len() == MAX_LORAS
            || bindings.iter().any(|(name, _): &(&str, f64)| name.eq_ignore_ascii_case(stem))
        {
            return Err(invalid_lora());
        }
        bindings.push((stem, weight));
        rest = &rest[tag.start() + fields.get(0).unwrap().end()..];
    }
    text.push_str(rest);
    Ok((text.trim().to_owned(), bindings))
}

fn validated_lora_path<'a>(root: &Path, entry: &'a Value) -> Result<(&'a Path, &'a str)> {
    let path = Path::new(entry["path"].as_str().ok_or_else(invalid_lora)?);
    let stem = path.file_stem().and_then(|stem| stem.to_str()).ok_or_else(invalid_lora)?;
    if lora_path(root, stem)? != path {
        return Err(invalid_lora());
    }
    Ok((path, stem))
}

pub(super) fn identify_loras(root: &Path, entries: &[Value], cancel: &CancellationToken) -> Result<Vec<LoraIdentity>> {
    entries.iter().map(|entry| {
        let (path, _) = validated_lora_path(root, entry)?;
        let strength = entry["strength"].as_f64().ok_or_else(invalid_lora)?;
        let (_, sha256) = acquire_hashed_lease(path, None, None, cancel)?;
        Ok(LoraIdentity { path: path.to_owned(), sha256, strength_bits: strength.to_bits() })
    }).collect()
}

fn lora_bundle_key(entries: &[Value], identified: &[LoraIdentity], root: &Path) -> Result<String> {
    let mut hasher = aws_lc_rs::digest::Context::new(&aws_lc_rs::digest::SHA256);
    for (index, entry) in entries.iter().enumerate() {
        let (path, stem) = validated_lora_path(root, entry)?;
        let expected = identified.get(index).ok_or_else(invalid_lora)?;
        if expected.path != path {
            return Err(ApiError::new(503, "MODEL_CHANGED", "LoRA 文件在加载期间发生变化，请重试。"));
        }
        hasher.update(stem.as_bytes());
        hasher.update(b"\0");
        hasher.update(expected.sha256.as_bytes());
        hasher.update(b"\n");
    }
    Ok(hex::encode(&hasher.finish().as_ref()[..12]))
}

pub(super) fn stage_loras(
    root: &Path,
    cache_root: &Path,
    entries: &[Value],
    identified: &[LoraIdentity],
    cancel: &CancellationToken,
) -> Result<(PathBuf, Vec<FileLease>)> {
    let bundle_key = lora_bundle_key(entries, identified, root)?;
    // Prefer a same-volume staging folder under `loras_root/.lora-stage/<key>` so
    // NTFS hard links avoid 92+ MB cross-drive copies; fall back to `cache_root`.
    let preferred = root.join(".lora-stage").join(&bundle_key);
    let target = if std::fs::create_dir_all(&preferred).is_ok() {
        preferred
    } else {
        let fallback = cache_root.join("lora-stage").join(&bundle_key);
        std::fs::create_dir_all(&fallback)?;
        fallback
    };

    let mut buf = Vec::new();
    let mut leases = Vec::with_capacity(entries.len());
    for (index, entry) in entries.iter().enumerate() {
        if cancel.is_cancelled() {
            return Err(closed());
        }
        let (path, stem) = validated_lora_path(root, entry)?;
        let expected = identified.get(index).ok_or_else(invalid_lora)?;
        // Verify source hasn't changed since `identify_loras` (fast-trust hit in <0.05ms).
        let _src_check = acquire_file_lease(path, &expected.sha256, cancel).map_err(|_| {
            ApiError::new(503, "MODEL_CHANGED", "LoRA 文件在加载期间发生变化，请重试。")
        })?;
        let snapshot = target.join(format!("{stem}.safetensors"));

        // Fast path: already staged under this content-addressed key; verify via lease/fast-trust.
        if snapshot.is_file()
            && let Ok(lease) = acquire_file_lease(&snapshot, &expected.sha256, cancel)
        {
            leases.push(lease);
            continue;
        }
        let _ = std::fs::remove_file(&snapshot);

        // Zero-copy path: same-volume NTFS hard link, then lock + verify via fast-trust lease.
        if std::fs::hard_link(path, &snapshot).is_ok()
            && let Ok(lease) = acquire_file_lease(&snapshot, &expected.sha256, cancel)
        {
            leases.push(lease);
            continue;
        }
        let _ = std::fs::remove_file(&snapshot);

        // Fallback: copy once atomically into the content-addressed staging slot.
        if buf.is_empty() {
            buf.resize(1024 * 1024, 0);
        }
        let (mut source, _ancestors) = open_pinned_file(path)?;
        let tmp = target.join(format!("{stem}.{}.tmp", uuid::Uuid::new_v4().simple()));
        let mut file = std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&tmp)?;
        let mut digest = aws_lc_rs::digest::Context::new(&aws_lc_rs::digest::SHA256);
        loop {
            if cancel.is_cancelled() {
                drop(file);
                let _ = std::fs::remove_file(&tmp);
                return Err(closed());
            }
            let bytes = source.read(&mut buf)?;
            if bytes == 0 {
                break;
            }
            file.write_all(&buf[..bytes])?;
            digest.update(&buf[..bytes]);
        }
        drop(file);
        let sha256 = hex::encode(digest.finish().as_ref());
        if expected.path != path || expected.sha256 != sha256 {
            let _ = std::fs::remove_file(&tmp);
            return Err(ApiError::new(503, "MODEL_CHANGED", "LoRA 文件在加载期间发生变化，请重试。"));
        }
        if std::fs::rename(&tmp, &snapshot).is_err() {
            let _ = std::fs::remove_file(&tmp);
        }
        leases.push(acquire_file_lease(&snapshot, &sha256, cancel)?);
    }
    Ok((target, leases))
}

pub(super) fn resolve_resources(
    models_root: &Path,
    model_dir: &Path,
    model_id: &str,
    h3_steps: Option<u64>,
) -> Result<(
    PathBuf,
    adapters::SdCppInstalledVariant,
    BTreeMap<String, (PathBuf, String)>,
)> {
    if !model_dir.is_absolute() || !model_dir.is_dir() {
        return Err(ApiError::new(503, "MODEL_INCOMPLETE", "缺少本地原生模型目录。"));
    }
    reject_reparse_chain(models_root, models_root)?;
    let resolved_dir = model_dir.canonicalize()?;
    let canonical_root = models_root.canonicalize()?;
    let base = canonical_root.as_path();
    reject_reparse_chain(base, &resolved_dir)?;
    let installed_variant = adapters::detect_sd_cpp_runtime(base).ok_or_else(|| {
        ApiError::new(
            503,
            "MODEL_INCOMPLETE",
            "缺少原生 sd.cpp 执行器组件，请在控制室一键准备原生核心。",
        )
    })?;
    let runtime_dir = &installed_variant.directory;
    // Always resolve and execute the exact pinned `sd-server.exe` that is hashed in `serverFiles`.
    let runner_rel = format!("{runtime_dir}/sd-server.exe");
    let raw_runner = base.join(&runner_rel);
    reject_reparse_chain(base, &raw_runner)?;
    let runner = resources::file(base, &runner_rel, true).ok_or_else(|| {
        ApiError::new(
            503,
            "MODEL_INCOMPLETE",
            format!("缺少原生执行器：{runner_rel}"),
        )
    })?;
    let mut components = BTreeMap::new();
    let assets = if let Some(steps) = h3_steps { adapters::h3_sd_assets(steps) }
        else { adapters::sd_cpp_assets(model_id) }
        .ok_or_else(|| ApiError::new(503, "MODEL_INCOMPLETE", "缺少原生组件声明。"))?;
    for asset in assets {
        let rel = &asset.path;
        let (path, sha256) = asset.resolve(base, model_id).ok_or_else(|| {
            ApiError::new(503, "MODEL_INCOMPLETE", format!("原生权重缺失或长度不符：{rel}"))
        })?;
        // Only the manifest-matched legacy MOSS component can resolve to a different file.
        if asset.flag == "diffusion-model" && path == base.join(rel) && !path.starts_with(&resolved_dir) {
            return Err(ApiError::new(
                503,
                "MODEL_INCOMPLETE",
                format!(
                    "原生权重的目录不符：{}",
                    path.file_name().unwrap_or_default().to_string_lossy()
                ),
            ));
        }
        components.insert(asset.flag.to_owned(), (path, sha256.to_owned()));
    }
    Ok((runner, installed_variant, components))
}

pub(super) fn file_mtime_ns(path: &Path) -> Result<u128> {
    let modified = std::fs::metadata(path)?.modified()?;
    Ok(modified
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos())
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

pub(super) fn open_pinned_file(path: &Path) -> Result<(File, Vec<File>)> {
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
    Ok((crate::onnx_runtime::FileLease::open(path)?.file, Vec::new()))
}

pub(super) fn acquire_file_lease(path: &Path, expected_sha: &str, cancel: &CancellationToken) -> Result<FileLease> {
    acquire_hashed_lease(path, Some(expected_sha), None, cancel).map(|(lease, _)| lease)
}

#[cfg(windows)]
pub(super) fn acquire_trusted_graph_lease(path: &Path, source_sha: &str) -> Option<FileLease> {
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

pub(super) fn acquire_hashed_lease(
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
pub(super) async fn verify_unlocked_leases(leases: &[FileLease], _cancel: &CancellationToken) -> Result<()> {
    if leases.iter().all(FileLease::valid) {
        Ok(())
    } else {
        Err(ApiError::new(503, "MODEL_CHANGED", "原生文件锁定失效"))
    }
}

#[cfg(not(windows))]
pub(super) async fn verify_unlocked_leases(leases: &[FileLease], cancel: &CancellationToken) -> Result<()> {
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

/// Verify each complete locked file independently, preserving manifest order
/// and deterministic error priority even when the largest file finishes last.
pub(super) fn verify_components(
    components: &BTreeMap<String, (PathBuf, String)>,
    cancel: &CancellationToken,
) -> Result<Vec<FileLease>> {
    use rayon::prelude::*;

    if components.is_empty() {
        return Err(ApiError::new(503, "MODEL_INCOMPLETE", "缺少原生组件声明。"));
    }
    let files: Vec<_> = components.values().collect();
    files.into_par_iter()
        .map(|(path, expected)| acquire_file_lease(path, expected, cancel))
        .collect::<Vec<_>>()
        .into_iter()
        .collect()
}

pub(super) fn verify_runtime_dir(
    runner_dir: &Path,
    installed_variant: &adapters::SdCppInstalledVariant,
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
        if crate::onnx_runtime::reparse(&std::fs::symlink_metadata(entry.path())?) {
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
    let mut leases = Vec::with_capacity(installed_variant.server_files.len());
    let mut verified_executable: Option<PathBuf> = None;
    for (name, sha) in &installed_variant.server_files {
        let path = runner_dir.join(name);
        reject_reparse_chain(runner_dir, &path)?;
        let expected = sha
            .as_str()
            .ok_or_else(|| ApiError::new(503, "MODEL_INCOMPLETE", "执行器哈希配置无效。"))?;
        leases.push(acquire_file_lease(&path, expected, cancel)?);
        if name == executable {
            verified_executable = Some(path.canonicalize()?);
        }
    }
    let verified_runner = verified_executable.ok_or_else(|| {
        ApiError::new(503, "MODEL_INCOMPLETE", format!("执行器清单缺少 {executable} 校验项。"))
    })?;
    Ok((verified_runner, leases))
}

#[cfg(test)]
mod stage_lora_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn stage_loras_reuses_hardlinked_content_addressed_dir() {
        let dir = tempfile::tempdir().unwrap();
        let loras_root = dir.path().join("loras");
        let cache_root = dir.path().join("cache");
        std::fs::create_dir_all(&loras_root).unwrap();
        let lora_file = loras_root.join("style_test.safetensors");
        // 8 MiB synthetic LoRA to verify zero-copy hardlink & fast reuse
        let payload = vec![0xA5u8; 8 * 1024 * 1024];
        std::fs::write(&lora_file, &payload).unwrap();

        let entries = vec![json!({
            "path": lora_file.to_string_lossy(),
            "strength": 0.8
        })];
        let cancel = CancellationToken::new();
        let identified = identify_loras(&loras_root, &entries, &cancel).unwrap();

        let t0 = std::time::Instant::now();
        let (dir1, leases1) =
            stage_loras(&loras_root, &cache_root, &entries, &identified, &cancel).unwrap();
        let ms_first = t0.elapsed().as_secs_f64() * 1000.0;
        assert_eq!(leases1.len(), 1);
        assert!(dir1.join("style_test.safetensors").is_file());
        drop(leases1);

        let t1 = std::time::Instant::now();
        let (dir2, leases2) =
            stage_loras(&loras_root, &cache_root, &entries, &identified, &cancel).unwrap();
        let ms_reuse = t1.elapsed().as_secs_f64() * 1000.0;
        assert_eq!(dir1, dir2);
        assert_eq!(leases2.len(), 1);
        eprintln!(
            "[EMPIRICAL] stage_loras 8MiB: first_hardlink={ms_first:.2}ms, second_reuse={ms_reuse:.2}ms"
        );
    }
}
