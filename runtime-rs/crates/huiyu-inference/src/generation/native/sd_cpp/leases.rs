//! sd.cpp resource selection, file identity checks, and verified LoRA staging.

use super::super::{adapters, closed, resources};
use crate::error::{ApiError, Result};
use regex::Regex;
use serde_json::Value;
use std::{
    collections::BTreeMap,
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

#[cfg(test)]
impl LoraIdentity {
    pub(super) fn for_test(path: PathBuf, sha256: String, strength: f64) -> Self {
        Self {
            path,
            sha256,
            strength_bits: strength.to_bits(),
        }
    }
}

pub(in super::super) use huiyu_runtime_distribution::sd_cpp_files::reject_reparse_chain;
pub(super) use huiyu_runtime_distribution::{
    sd_cpp_files::{FileLease, acquire_file_lease, acquire_hashed_lease, open_pinned_file, verify_unlocked_leases},
    sd_cpp_runtime::verify_runtime_dir,
};
#[cfg(windows)]
pub(super) use huiyu_runtime_distribution::sd_cpp_files::acquire_trusted_graph_lease;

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

pub fn lora_path(root: &Path, stem: &str) -> Result<PathBuf> {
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
pub fn parse_lora_prompt(prompt: &str) -> Result<(String, Vec<(&str, f64)>)> {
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
