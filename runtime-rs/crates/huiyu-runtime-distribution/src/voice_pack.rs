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
use rayon::prelude::*;
use serde::Deserialize;
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File, OpenOptions},
    io::{BufWriter, Write},
    path::{Component, Path, PathBuf},
    sync::{LazyLock, Mutex},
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
    let mut seen_files = HashSet::<String>::new();
    let mut seen_dirs = HashSet::<String>::new();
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
        let normalized = entry.name.trim_end_matches('/').to_ascii_lowercase();
        if entry.name.ends_with('/') {
            if !normalized.is_empty() {
                if seen_files.contains(&normalized) {
                    return Err(ApiError::new(
                        502,
                        "ARCHIVE_INVALID",
                        format!("语音包包含同名文件与目录冲突：{}", entry.name),
                    ));
                }
                seen_dirs.insert(normalized);
            }
        } else {
            if !seen_files.insert(normalized.clone()) || seen_dirs.contains(&normalized) {
                return Err(ApiError::new(
                    502,
                    "ARCHIVE_INVALID",
                    format!("语音包包含重复文件路径：{}", entry.name),
                ));
            }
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
    for file_path in &seen_files {
        let mut cursor = file_path.as_str();
        while let Some((parent, _)) = cursor.rsplit_once('/') {
            if seen_files.contains(parent) {
                return Err(ApiError::new(
                    502,
                    "ARCHIVE_INVALID",
                    "语音包包含文件路径与父目录冲突",
                ));
            }
            cursor = parent;
        }
    }

    // Pre-create all directories serially on the main thread before parallel file extraction.
    fs::create_dir_all(dest_root)?;
    let mut created_dirs = HashSet::<PathBuf>::new();
    created_dirs.insert(dest_root.to_path_buf());
    let mut file_entries = Vec::with_capacity(entries.len());
    for entry in &entries {
        stopped(cancel)?;
        if entry.name.ends_with('/') {
            let trimmed = entry.name.trim_end_matches('/');
            if !trimmed.is_empty() {
                let dir = dest_root.join(trimmed);
                if created_dirs.insert(dir.clone()) {
                    fs::create_dir_all(&dir)?;
                }
            }
            continue;
        }
        let target = dest_root.join(&entry.name);
        if let Some(parent) = target.parent()
            && created_dirs.insert(parent.to_path_buf())
        {
            fs::create_dir_all(parent)?;
        }
        file_entries.push(entry);
    }

    let extract_one = |entry: &zip64::ZipEntry,
                       file_ref: &File,
                       buf: &mut [u8],
                       abort: &CancellationToken|
     -> Result<Option<PathBuf>> {
        stopped(cancel)?;
        if abort.is_cancelled() {
            return Ok(None);
        }
        let data_start = zip64::locate_entry_data(file_ref, entry, data_limit, true)
            .map_err(|e| e.into_api_error("语音包解压已取消"))?;
        let target = dest_root.join(&entry.name);
        // Never follow a symlink; inside a fresh private staging dir, create_new guarantees atomic creation.
        if let Ok(meta) = fs::symlink_metadata(&target)
            && meta.file_type().is_symlink()
        {
            return Err(ApiError::new(
                502,
                "ARCHIVE_INVALID",
                "目标路径为符号链接，已拒绝写入",
            ));
        }
        let out = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&target)?;
        let cap = (entry.uncompressed_size as usize).clamp(8 * 1024, 512 * 1024);
        let (written, crc) = {
            let mut writer = BufWriter::with_capacity(cap, out);
            let res = zip64::stream_entry_at(
                file_ref,
                data_start,
                entry,
                entry.uncompressed_size,
                buf,
                abort,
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
        let is_profile = target
            .file_name()
            .and_then(|s| s.to_str())
            .is_some_and(|n| n.eq_ignore_ascii_case("profiles.json"));
        Ok(is_profile.then_some(target))
    };

    let file_ref: &File = file;
    let mut extracted_profiles = Vec::new();
    if file_entries.len() <= 1 {
        let mut buf = vec![0u8; 256 * 1024];
        for entry in file_entries {
            if let Some(profile) = extract_one(entry, file_ref, &mut buf, cancel)? {
                extracted_profiles.push(profile);
            }
        }
    } else {
        let threads = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(4)
            .clamp(2, 8)
            .min(file_entries.len());
        let pool = rayon::ThreadPoolBuilder::new()
            .num_threads(threads)
            .build()
            .map_err(|e| ApiError::new(500, "INTERNAL_ERROR", format!("无法创建解压线程池：{e}")))?;
        let abort = cancel.child_token();
        let first_error: Mutex<Option<ApiError>> = Mutex::new(None);
        let profiles: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());

        pool.install(|| {
            file_entries.par_iter().for_each_init(
                || vec![0u8; 256 * 1024],
                |buf, entry| {
                    if abort.is_cancelled() {
                        return;
                    }
                    match extract_one(entry, file_ref, buf, &abort) {
                        Ok(Some(profile)) => {
                            profiles.lock().unwrap_or_else(|e| e.into_inner()).push(profile);
                        }
                        Ok(None) => {}
                        Err(err) => {
                            // Preserve the first genuine error rather than a sibling-induced cancellation.
                            if !cancel.is_cancelled() || err.code != "ABORT_ERR" {
                                let mut slot = first_error.lock().unwrap_or_else(|e| e.into_inner());
                                if slot.is_none() {
                                    *slot = Some(err);
                                }
                            }
                            abort.cancel();
                        }
                    }
                },
            );
        });

        stopped(cancel)?;
        if let Some(err) = first_error.into_inner().unwrap_or_else(|e| e.into_inner()) {
            return Err(err);
        }
        extracted_profiles = profiles.into_inner().unwrap_or_else(|e| e.into_inner());
    }
    extracted_profiles.sort();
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

    fn build_test_zip(entries: &[(&str, &[u8], bool, Option<u32>)]) -> Vec<u8> {
        use flate2::{Compression, Crc, write::DeflateEncoder};
        let mut out = Vec::new();
        let mut cd = Vec::new();
        for &(name, payload, deflate, override_crc) in entries {
            let mut crc_hasher = Crc::new();
            crc_hasher.update(payload);
            let crc = override_crc.unwrap_or_else(|| crc_hasher.sum());
            let (method, body) = if deflate {
                let mut enc = DeflateEncoder::new(Vec::new(), Compression::fast());
                enc.write_all(payload).unwrap();
                (8u16, enc.finish().unwrap())
            } else {
                (0u16, payload.to_vec())
            };
            let local_offset = out.len() as u32;
            let name_bytes = name.as_bytes();

            // Local file header
            out.extend_from_slice(&zip64::LFH_SIG.to_le_bytes());
            out.extend_from_slice(&20u16.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&method.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&crc.to_le_bytes());
            out.extend_from_slice(&(body.len() as u32).to_le_bytes());
            out.extend_from_slice(&(payload.len() as u32).to_le_bytes());
            out.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(name_bytes);
            out.extend_from_slice(&body);

            // Central directory header
            cd.extend_from_slice(&zip64::CD_SIG.to_le_bytes());
            cd.extend_from_slice(&20u16.to_le_bytes());
            cd.extend_from_slice(&20u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&method.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&crc.to_le_bytes());
            cd.extend_from_slice(&(body.len() as u32).to_le_bytes());
            cd.extend_from_slice(&(payload.len() as u32).to_le_bytes());
            cd.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u32.to_le_bytes());
            cd.extend_from_slice(&local_offset.to_le_bytes());
            cd.extend_from_slice(name_bytes);
        }
        let cd_offset = out.len() as u32;
        let cd_size = cd.len() as u32;
        out.extend_from_slice(&cd);

        // End of central directory
        out.extend_from_slice(&zip64::EOCD_SIG.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
        out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
        out.extend_from_slice(&cd_size.to_le_bytes());
        out.extend_from_slice(&cd_offset.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out
    }

    #[test]
    fn safe_extract_voice_pack_rejects_case_insensitive_duplicate_paths() {
        let dir = tempfile::tempdir().unwrap();
        let zip_path = dir.path().join("dup.zip");
        let zip_bytes = build_test_zip(&[
            ("chars/Alpha/profiles.json", b"{\"a\":1}", false, None),
            ("chars/alpha/PROFILES.JSON", b"{\"a\":2}", false, None),
        ]);
        fs::write(&zip_path, zip_bytes).unwrap();
        let mut file = File::open(&zip_path).unwrap();
        let dest = dir.path().join("out");
        let err = safe_extract_voice_pack(&mut file, &dest, &CancellationToken::new())
            .expect_err("case-insensitive duplicate paths must fail");
        assert_eq!(err.code, "ARCHIVE_INVALID");
    }

    #[test]
    fn safe_extract_voice_pack_parallel_extracts_and_sorts_profiles() {
        let dir = tempfile::tempdir().unwrap();
        let zip_path = dir.path().join("pack.zip");
        let wav_data = vec![0x55u8; 32 * 1024];
        let zip_bytes = build_test_zip(&[
            ("z_char/profiles.json", b"{\"name\":\"z\"}", true, None),
            ("a_char/profiles.json", b"{\"name\":\"a\"}", false, None),
            ("a_char/ref.wav", &wav_data, true, None),
            ("m_char/notes.txt", b"hello voice pack", false, None),
        ]);
        fs::write(&zip_path, zip_bytes).unwrap();
        let mut file = File::open(&zip_path).unwrap();
        let dest = dir.path().join("out");
        let profiles = safe_extract_voice_pack(&mut file, &dest, &CancellationToken::new())
            .expect("valid voice pack should extract in parallel");
        assert_eq!(
            profiles,
            vec![
                dest.join("a_char/profiles.json"),
                dest.join("z_char/profiles.json")
            ]
        );
        assert_eq!(fs::read(dest.join("a_char/ref.wav")).unwrap(), wav_data);
        assert_eq!(fs::read(dest.join("m_char/notes.txt")).unwrap(), b"hello voice pack");
    }

    #[test]
    fn safe_extract_voice_pack_aborts_on_parallel_crc_failure() {
        let dir = tempfile::tempdir().unwrap();
        let zip_path = dir.path().join("bad_crc.zip");
        let good_payload = vec![0x11u8; 64 * 1024];
        let bad_payload = vec![0x22u8; 16 * 1024];
        let zip_bytes = build_test_zip(&[
            ("a/one.wav", &good_payload, true, None),
            ("b/corrupt.wav", &bad_payload, true, Some(0xDEAD_BEEF)),
            ("c/two.wav", &good_payload, false, None),
            ("d/profiles.json", b"{}", false, None),
        ]);
        fs::write(&zip_path, zip_bytes).unwrap();
        let mut file = File::open(&zip_path).unwrap();
        let dest = dir.path().join("out");
        let err = safe_extract_voice_pack(&mut file, &dest, &CancellationToken::new())
            .expect_err("CRC mismatch in parallel worker must fail");
        assert_eq!(err.code, "ARCHIVE_INVALID");
    }
}
