//! Pinned voice assets and cancellable installation into private staging directories.
//! Profile selection, conflict resolution and engine activation belong to the caller.

use crate::{
    artifact::Artifact,
    fast_trust::Fingerprint,
    install::{safe_directory, stopped},
    verified_file::FileLease,
};
use huiyu_core::{
    error::{ApiError, Result},
    zip64::{self, ZipLimits},
};
use serde::Deserialize;
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File},
    io::{BufWriter, Write},
    path::{Component, Path, PathBuf},
    sync::LazyLock,
};
use tokio_util::sync::CancellationToken;

pub const VOICE_ASSETS_JSON: &str =
    include_str!("../../../../tools/voice/managed-voice-assets.json");
const MAX_PACK_FILES: usize = 512;
const MAX_PACK_CD_BYTES: u64 = 4 * 1024 * 1024;
const MAX_PACK_EXTRACTED_BYTES: u64 = 4 * 1024 * 1024 * 1024;
const ALLOWED_PACK_EXTENSIONS: &[&str] = &[
    "onnx",
    "safetensors",
    "wav",
    "mp3",
    "flac",
    "json",
    "txt",
    "md",
    "yaml",
    "yml",
    "ckpt",
    "pth",
];

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceAssetFile {
    pub path: String,
    #[serde(default)]
    release_name: String,
    pub url: String,
    pub bytes: u64,
    pub sha256: String,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoicePackSpec {
    pub id: String,
    pub label: String,
    pub file_name: String,
    pub url: String,
    pub bytes: u64,
    pub sha256: String,
    pub extract_dir: String,
    pub characters: Vec<String>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceEngineAssets {
    pub label: String,
    pub base_dir: String,
    pub base_files: Vec<VoiceAssetFile>,
    pub pack: VoicePackSpec,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedVoiceAssets {
    schema_version: u32,
    pub engines: HashMap<String, VoiceEngineAssets>,
}

fn is_safe_rel_path(rel: &str) -> bool {
    if rel.is_empty() || rel.contains(['\\', ':']) || rel.starts_with('/') {
        return false;
    }
    let path = Path::new(rel);
    if path.is_absolute() {
        return false;
    }
    let mut has_normal = false;
    for comp in path.components() {
        match comp {
            Component::Normal(part) => {
                let Some(s) = part.to_str() else {
                    return false;
                };
                if s.is_empty() || s == "." || s == ".." || s.ends_with('.') {
                    return false;
                }
                has_normal = true;
            }
            _ => return false,
        }
    }
    has_normal
}

fn valid_sha256_hex(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn parse_voice_assets(raw: &str) -> Result<ManagedVoiceAssets> {
    let parsed: ManagedVoiceAssets =
        serde_json::from_str(raw).map_err(|_| ApiError::invalid("随包语音资产清单格式无效"))?;
    if parsed.schema_version != 1 {
        return Err(ApiError::invalid("不支持的语音资产清单版本"));
    }
    for (key, spec) in &parsed.engines {
        if !matches!(key.as_str(), "voxcpm2" | "gpt-sovits-native")
            || !is_safe_rel_path(&spec.base_dir)
            || spec.base_files.is_empty()
            || !is_safe_rel_path(&spec.pack.extract_dir)
            || !is_safe_rel_path(&spec.pack.file_name)
            || !spec.pack.url.starts_with("https://")
            || spec.pack.bytes == 0
            || !valid_sha256_hex(&spec.pack.sha256)
        {
            return Err(ApiError::invalid("随包语音资产清单校验未通过"));
        }
        for file in &spec.base_files {
            if !is_safe_rel_path(&file.path)
                || (!file.release_name.is_empty() && !is_safe_rel_path(&file.release_name))
                || !file.url.starts_with("https://")
                || file.bytes == 0
                || !valid_sha256_hex(&file.sha256)
            {
                return Err(ApiError::invalid("随包语音基座文件清单校验未通过"));
            }
        }
    }
    Ok(parsed)
}

pub fn voice_assets_manifest() -> Result<&'static ManagedVoiceAssets> {
    static MANIFEST: LazyLock<Result<ManagedVoiceAssets>> =
        LazyLock::new(|| parse_voice_assets(VOICE_ASSETS_JSON));
    MANIFEST
        .as_ref()
        .map_err(|e| ApiError::new(e.status.as_u16(), &e.code, &e.message))
}

fn is_allowed_pack_entry(name: &str) -> bool {
    if name.ends_with('/') {
        let trimmed = name.trim_end_matches('/');
        return trimmed.is_empty() || is_safe_rel_path(trimmed);
    }
    if !is_safe_rel_path(name) {
        return false;
    }
    let Some(ext) = Path::new(name).extension().and_then(|e| e.to_str()) else {
        return false;
    };
    let lower = ext.to_ascii_lowercase();
    ALLOWED_PACK_EXTENSIONS.contains(&lower.as_str())
}

fn safe_extract_voice_pack(
    file: &mut File,
    dest_root: &Path,
    cancel: &CancellationToken,
) -> Result<Vec<PathBuf>> {
    let (entries, data_limit) = zip64::read_entries(
        file,
        ZipLimits {
            max_files: MAX_PACK_FILES,
            max_cd_bytes: MAX_PACK_CD_BYTES,
        },
    )
    .map_err(|e| e.into_api_error("语音包解压已取消"))?;

    let mut total_uncompressed = 0u64;
    for entry in &entries {
        if entry.is_unix_symlink() {
            return Err(ApiError::new(
                502,
                "ARCHIVE_INVALID",
                "语音包包含不安全的符号链接",
            ));
        }
        if !is_allowed_pack_entry(&entry.name) {
            return Err(ApiError::new(
                502,
                "ARCHIVE_INVALID",
                format!("语音包包含不允许的路径或文件类型：{}", entry.name),
            ));
        }
        total_uncompressed = total_uncompressed.saturating_add(entry.uncompressed_size);
        if total_uncompressed > MAX_PACK_EXTRACTED_BYTES {
            return Err(ApiError::new(
                502,
                "ARCHIVE_INVALID",
                "语音包解压体积超出安全上限",
            ));
        }
    }

    fs::create_dir_all(dest_root)?;
    let table = zip64::crc32_table();
    let mut buf = vec![0u8; 256 * 1024];
    let mut extracted_profiles = Vec::new();
    let mut created_dirs = HashSet::<PathBuf>::new();
    created_dirs.insert(dest_root.to_path_buf());

    for entry in &entries {
        stopped(cancel)?;
        if entry.name.ends_with('/') {
            let trimmed = entry.name.trim_end_matches('/');
            if !trimmed.is_empty() {
                let dir = dest_root.join(trimmed);
                if !created_dirs.contains(&dir) {
                    fs::create_dir_all(&dir)?;
                    created_dirs.insert(dir);
                }
            }
            continue;
        }
        let target = dest_root.join(&entry.name);
        if let Some(parent) = target.parent()
            && !created_dirs.contains(parent)
        {
            fs::create_dir_all(parent)?;
            created_dirs.insert(parent.to_path_buf());
        }
        zip64::seek_entry_data(file, entry, data_limit, true)
            .map_err(|e| e.into_api_error("语音包解压已取消"))?;
        let parent_dir = target.parent().unwrap_or(dest_root);
        let mut staging = tempfile::NamedTempFile::new_in(parent_dir)?;
        let cap = (entry.uncompressed_size as usize).clamp(8 * 1024, 512 * 1024);
        let (written, crc) = {
            let mut writer = BufWriter::with_capacity(cap, staging.as_file_mut());
            let res = zip64::stream_entry(
                file,
                entry,
                entry.uncompressed_size,
                &table,
                &mut buf,
                cancel,
                |chunk| writer.write_all(chunk),
            )
            .map_err(|e| e.into_api_error("语音包解压已取消"))?;
            writer.flush()?;
            res
        };
        if written != entry.uncompressed_size || crc != entry.crc32 {
            return Err(ApiError::new(
                502,
                "ARCHIVE_INVALID",
                format!("语音包文件 CRC 校验失败：{}", entry.name),
            ));
        }
        staging.as_file_mut().sync_all()?;
        // Never overwrite an existing user file if it is a symlink; replace normal files atomically.
        if let Ok(meta) = fs::symlink_metadata(&target)
            && meta.file_type().is_symlink()
        {
            return Err(ApiError::new(
                502,
                "ARCHIVE_INVALID",
                "目标路径为符号链接，已拒绝写入",
            ));
        }
        staging
            .persist(&target)
            .map_err(|e| ApiError::from(e.error))?;
        if target
            .file_name()
            .and_then(|s| s.to_str())
            .is_some_and(|n| n.eq_ignore_ascii_case("profiles.json"))
        {
            extracted_profiles.push(target);
        }
    }
    Ok(extracted_profiles)
}

/// A download's digest receipt is bound to both this path and the opened file's
/// identity/version. Strict mode or any change falls back to a complete SHA-256 read.
fn verified_source(
    path: &Path,
    bytes: u64,
    sha: &str,
    cancel: &CancellationToken,
) -> Result<Option<(FileLease, Fingerprint)>> {
    if !fs::metadata(path).is_ok_and(|meta| meta.is_file() && meta.len() == bytes) {
        return Ok(None);
    }
    let mut lease = FileLease::open(path)?;
    if lease.file.metadata()?.len() != bytes {
        return Ok(None);
    }
    let before = Fingerprint::of(&lease.file)?;
    match crate::fast_trust::verify_or_trust(path, &mut lease.file, Some(sha), cancel) {
        Ok(_) if Fingerprint::of(&lease.file)? == before => Ok(Some((lease, before))),
        Ok(_) => Ok(None),
        Err(error) => {
            stopped(cancel)?;
            if error.code == "NATIVE_INTEGRITY_FAILED" {
                Ok(None)
            } else {
                Err(error)
            }
        }
    }
}

/// Install the already-downloaded base artifacts, preserving cross-volume publication.
pub fn install_base_files(
    cache_dir: &Path,
    base_dir: &Path,
    files_to_install: &[Artifact],
    cancel: &CancellationToken,
) -> Result<()> {
    for art in files_to_install {
        stopped(cancel)?;
        let src = cache_dir.join(&art.path);
        let dst = base_dir.join(&art.path);
        if verified_source(&src, art.bytes, &art.sha256, cancel)?.is_none() {
            return Err(ApiError::new(
                502,
                "VOICE_INTEGRITY_FAILED",
                format!("语音基础文件校验失败：{}", art.path),
            ));
        }
        if let Some(parent) = dst.parent() {
            fs::create_dir_all(parent)?;
        }
        if fs::rename(&src, &dst).is_err() {
            let mut tmp = tempfile::NamedTempFile::new_in(dst.parent().unwrap_or(base_dir))?;
            let mut reader = File::open(&src)?;
            std::io::copy(&mut reader, &mut tmp)?;
            tmp.as_file_mut().sync_all()?;
            tmp.persist(&dst).map_err(|e| ApiError::from(e.error))?;
            let _ = fs::remove_file(&src);
        }
    }
    Ok(())
}

/// Keep the verified archive open through extraction; an intervening path replacement
/// cannot substitute a different file. Only return the staged tree after a stable read.
pub fn stage_voice_pack(
    zip_path: &Path,
    extract_root: &Path,
    bytes: u64,
    sha: &str,
    cancel: &CancellationToken,
) -> Result<(tempfile::TempDir, Vec<PathBuf>)> {
    let invalid = || {
        ApiError::new(
            502,
            "VOICE_INTEGRITY_FAILED",
            "角色声线压缩包 SHA-256 校验未通过",
        )
    };
    let (mut lease, before) = verified_source(zip_path, bytes, sha, cancel)?.ok_or_else(invalid)?;
    safe_directory(extract_root)?;
    fs::create_dir_all(extract_root)?;
    let staged = tempfile::Builder::new()
        .prefix("voice-")
        .tempdir_in(extract_root)?;
    let files = safe_extract_voice_pack(&mut lease.file, staged.path(), cancel)?;
    if Fingerprint::of(&lease.file)? != before {
        return Err(invalid());
    }
    Ok((staged, files))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn embedded_voice_assets_manifest_validates() {
        let m = voice_assets_manifest().expect("embedded managed-voice-assets.json must be valid");
        assert!(m.engines.contains_key("voxcpm2"));
        assert!(m.engines.contains_key("gpt-sovits-native"));

        // Reject traversal and non-https URLs in manifest
        let bad = VOICE_ASSETS_JSON.replace("https://", "http://");
        assert!(parse_voice_assets(&bad).is_err());
        let bad_path = VOICE_ASSETS_JSON.replace("\"cnhubert.onnx\"", "\"../cnhubert.onnx\"");
        assert!(parse_voice_assets(&bad_path).is_err());
    }
}
