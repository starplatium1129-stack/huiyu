use super::{Client, FAMILIES, Failure, Result, arguments::safe_integer};
use axum::{
    body::to_bytes,
    http::{HeaderMap, Method, StatusCode, header},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use huiyu_catalog::maintenance::fs as checked;
use huiyu_core::{file_identity, file_paths};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs::{File, OpenOptions},
    io::{self, Read, Seek, Write},
    path::{Path, PathBuf},
};
use tokio_util::sync::CancellationToken;

const PNG: &[u8; 8] = b"\x89PNG\r\n\x1a\n";
const MAX_IMAGE: i64 = 32 * 1024 * 1024;

pub async fn with_batch_preview(
    client: &Client<'_>,
    mut receipt: Value,
    key: &str,
    item: usize,
    edge: Option<u32>,
) -> Value {
    if let Some(edge) = edge {
        let preview = client
            .get(&format!(
                "/api/muse/preview/batch/{key}?item={item}&maxEdge={edge}"
            ))
            .await;
        super::receipt::attach_preview(&mut receipt, preview);
    }
    receipt
}

pub fn valid_hash(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
}
fn result_url(s: &str) -> bool {
    let parts: Vec<_> = s.split('/').collect();
    matches!(parts.as_slice(), ["", "api", family, "jobs", id, "result" | "lineart"]
        if FAMILIES.contains(family) && id.len() == 32 && id.bytes().all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f')))
}
fn metadata_matches(headers: &HeaderMap, bytes: usize, hash: &str) -> bool {
    headers
        .get("x-result-sha256")
        .is_none_or(|h| h.as_bytes() == hash.as_bytes())
        && length_matches(headers, "x-result-bytes", bytes)
}
fn length_matches(headers: &HeaderMap, field: &str, expected: usize) -> bool {
    headers
        .get(field)
        .is_none_or(|h| h.to_str().ok().and_then(|s| s.parse::<usize>().ok()) == Some(expected))
}
fn output_error(e: impl std::fmt::Display) -> Failure {
    Failure::new(
        "ATOMIC_SAVE_UNAVAILABLE",
        format!("无法原子保存到目标目录：{e}"),
    )
}
fn existing_error(path: &Path) -> Failure {
    Failure::new(
        "OUTPUT_EXISTS",
        format!("目标文件已存在且内容不同：{}", path.display()),
    )
}
pub fn image_mismatch() -> Failure {
    Failure::new(
        "RESULT_INTEGRITY_MISMATCH",
        "原图与回执不一致，请重新查询任务后取图。",
    )
}
fn voice_mismatch() -> Failure {
    Failure::new(
        "VOICE_INTEGRITY_MISMATCH",
        "解码后的语音字节数或 SHA-256 与回执不一致。",
    )
}

/// Retain the directory handle through publication. On Windows its sharing mode prevents renames.
pub struct Output {
    directory: File,
    pub path: PathBuf,
}

impl Output {
    fn open(root: &Path, filename: String) -> Result<Self> {
        Self::at(&root.join("agent-drawings").join(filename))
    }

    pub fn at(path: &Path) -> Result<Self> {
        let path = file_paths::absolute(path).map_err(output_error)?;
        let filename = path.file_name().ok_or("输出路径需要文件名")?;
        let dir = path.parent().ok_or("缺少输出目录")?.to_path_buf();
        // Windows TEMP may contain a DOS short name. Expand only existing
        // aliases after rejecting reparse points, then run the usual checks.
        #[cfg(windows)]
        let dir = if dir.to_string_lossy().contains('~') {
            use std::os::windows::fs::MetadataExt;
            let mut expanded = PathBuf::new();
            for part in dir.components() {
                expanded.push(part);
                if !matches!(part, std::path::Component::Normal(_)) {
                    continue;
                }
                match std::fs::symlink_metadata(&expanded) {
                    Ok(m) if m.file_attributes() & 0x400 != 0 => {
                        return Err(output_error("拒绝重解析点"));
                    }
                    Ok(_) if part.as_os_str().to_string_lossy().contains('~') => {
                        expanded =
                            file_paths::absolute(&expanded.canonicalize().map_err(output_error)?)
                                .map_err(output_error)?;
                    }
                    Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(output_error(e)),
                    _ => {}
                }
            }
            expanded
        } else {
            dir
        };
        checked::ensure(&dir).map_err(output_error)?;
        let mut options = OpenOptions::new();
        options.read(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            // FILE_SHARE_READ | FILE_SHARE_WRITE; BACKUP_SEMANTICS | OPEN_REPARSE_POINT.
            options.share_mode(3).custom_flags(0x02000000 | 0x00200000);
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW);
        }
        let directory = options.open(&dir).map_err(output_error)?;
        let output = Self {
            directory,
            path: dir.join(filename),
        };
        output.check_parent()?;
        Ok(output)
    }

    fn check_parent(&self) -> Result<()> {
        let parent = self.path.parent().unwrap();
        checked::safe(parent, true, false).map_err(output_error)?;
        let current = file_identity::path(parent, true).map_err(output_error)?;
        let opened = file_identity::opened(&self.directory).map_err(output_error)?;
        if (current.dev, current.ino) != (opened.dev, opened.ino) {
            return Err(output_error("归档目录已被替换"));
        }
        Ok(())
    }

    fn working_dir(&self) -> PathBuf {
        #[cfg(target_os = "linux")]
        {
            use std::os::fd::AsRawFd;
            PathBuf::from(format!("/proc/self/fd/{}", self.directory.as_raw_fd()))
        }
        #[cfg(not(target_os = "linux"))]
        self.path.parent().unwrap().into()
    }

    pub fn existing(&self, size: usize, digest: &str, png: bool) -> Result<bool> {
        self.check_parent()?;
        let matches = checked::with_file(&self.path, true, |file, meta| {
            if meta.len() != size as u64 || (png && size < 8) {
                return Ok(false);
            }
            let mut signature = vec![0; if png { 8 } else { 0 }];
            file.read_exact(&mut signature)?;
            if png && signature != PNG {
                return Ok(false);
            }
            let mut sha = Sha256::new();
            sha.update(&signature);
            let n = io::copy(
                &mut file.take(size as u64 - signature.len() as u64 + 1),
                &mut sha,
            )?;
            Ok(n == size as u64 - signature.len() as u64 && hex::encode(sha.finalize()) == digest)
        })
        .map_err(|_| existing_error(&self.path))?;
        match matches {
            Some(false) => Err(existing_error(&self.path)),
            found => Ok(found.is_some()),
        }
    }

    /// The no-clobber path uses tempfile's native MoveFileExW publication on Windows.
    pub fn publish(
        &self,
        bytes: &[u8],
        hash: &str,
        no_clobber: bool,
        cancel: &CancellationToken,
    ) -> Result<()> {
        let mut pending = self.pending()?;
        for chunk in bytes.chunks(256 * 1024) {
            if cancel.is_cancelled() {
                return Err(output_error("归档已取消"));
            }
            pending.write_all(chunk).map_err(output_error)?;
        }
        self.finish(
            pending,
            bytes.len(),
            hash,
            no_clobber,
            no_clobber && bytes.starts_with(PNG),
            cancel,
        )
    }
    pub fn pending(&self) -> Result<tempfile::NamedTempFile> {
        self.check_parent()?;
        let dir = self.working_dir();
        tempfile::Builder::new()
            .prefix(".huiyu-")
            .suffix(".tmp")
            .rand_bytes(16)
            .tempfile_in(&dir)
            .map_err(output_error)
    }
    pub fn finish(
        &self,
        mut pending: tempfile::NamedTempFile,
        size: usize,
        hash: &str,
        no_clobber: bool,
        png: bool,
        cancel: &CancellationToken,
    ) -> Result<()> {
        let dir = self.working_dir();
        pending.as_file().sync_all().map_err(output_error)?;
        pending.as_file_mut().rewind().map_err(output_error)?;
        let mut sha = Sha256::new();
        let written = io::copy(&mut pending.as_file_mut().take(size as u64 + 1), &mut sha)
            .map_err(output_error)?;
        if written != size as u64 || hex::encode(sha.finalize()) != hash {
            return Err(if no_clobber {
                image_mismatch()
            } else {
                voice_mismatch()
            });
        }
        self.check_parent()?;
        let id = file_identity::opened(pending.as_file()).map_err(output_error)?;
        let logical_tmp = self
            .path
            .with_file_name(pending.path().file_name().unwrap());
        checked::safe(&logical_tmp, false, false).map_err(output_error)?;
        if id.links != 1 || file_identity::path(&logical_tmp, false).map_err(output_error)? != id {
            return Err(output_error("临时文件已被替换"));
        }
        checked::safe(&self.path, false, true).map_err(|_| existing_error(&self.path))?;
        if cancel.is_cancelled() {
            return Err(output_error("归档已取消"));
        }
        let target = dir.join(self.path.file_name().unwrap());
        if no_clobber {
            match pending.persist_noclobber(target) {
                Ok(_) => {}
                Err(e)
                    if e.error.kind() == io::ErrorKind::AlreadyExists
                        && self.existing(size, hash, png)? => {}
                Err(e) => return Err(output_error(e.error)),
            }
        } else {
            pending.persist(target).map_err(|e| output_error(e.error))?;
        }
        Ok(())
    }
}

pub async fn save_image(
    client: &Client<'_>,
    root: &Path,
    key: &str,
    item: usize,
    row: &Value,
) -> Result<Value> {
    let (url, size, hash) = image_meta(row)?;
    let name = format!("huiyu-{key}-{item}.png");
    let root = root.to_path_buf();
    let digest = hash.to_owned();
    let (output, exists) = tokio::task::spawn_blocking(move || {
        let out = Output::open(&root, name)?;
        let found = out.existing(size, &digest, true)?;
        Ok::<_, Failure>((out, found))
    })
    .await
    .map_err(output_error)??;
    let receipt =
        json!({"path":output.path, "bytes":size, "sha256":hash, "batchKey":key, "item":item});
    if exists {
        return Ok(receipt);
    }
    let res = client.exchange(Method::GET, url, None).await?;
    let h = res.headers();
    let mime = h
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.split(';').next())
        .map(str::trim);
    let etag_digest = h
        .get(header::ETAG)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix('"')?.strip_suffix('"'))
        .filter(|s| valid_hash(s));
    if res.status() != StatusCode::OK
        || mime != Some("image/png")
        || etag_digest.is_some_and(|digest| digest != hash)
        || !metadata_matches(h, size, hash)
        || !length_matches(h, "content-length", size)
    {
        return Err(Failure::new(
            "RESULT_RESPONSE_INVALID",
            "媒体下载响应与回执不符。",
        ));
    }
    let bytes = to_bytes(res.into_body(), size)
        .await
        .map_err(|_| image_mismatch())?;
    if bytes.len() != size || !bytes.starts_with(PNG) {
        return Err(image_mismatch());
    }
    let digest = hash.to_owned();
    let cancel = CancellationToken::new();
    let _guard = cancel.clone().drop_guard();
    tokio::task::spawn_blocking(move || output.publish(&bytes, &digest, true, &cancel))
        .await
        .map_err(output_error)??;
    Ok(receipt)
}

pub async fn save_voice(
    root: &Path,
    key: &str,
    wav: bool,
    mut receipt: Value,
    headers: &HeaderMap,
) -> Result<Value> {
    let invalid = || {
        Failure::new(
            "VOICE_RECEIPT_INVALID",
            "语音回执缺少有效的音频数据、字节数或 SHA-256。",
        )
    };
    let size = safe_integer(&receipt["bytes"])
        .filter(|n| *n > 0)
        .ok_or_else(invalid)? as usize;
    let hash = receipt["sha256"]
        .as_str()
        .filter(|s| valid_hash(s))
        .ok_or_else(invalid)?
        .to_owned();
    let data = receipt
        .as_object_mut()
        .and_then(|r| r.remove("data"))
        .ok_or_else(invalid)?;
    let Value::String(data) = data else {
        return Err(invalid());
    };
    if data.is_empty() || data.len() % 4 != 0 {
        return Err(invalid());
    }
    if !metadata_matches(headers, size, &hash) {
        return Err(voice_mismatch());
    }
    let ext = if wav || receipt["mimeType"] == "audio/wav" {
        "wav"
    } else {
        "mp3"
    };
    let name = format!("huiyu-voice-{key}.{ext}");
    let root = root.to_path_buf();
    let cancel = CancellationToken::new();
    let _guard = cancel.clone().drop_guard();
    let path = tokio::task::spawn_blocking(move || {
        let bytes = STANDARD.decode(data).map_err(|_| invalid())?;
        if bytes.len() != size {
            return Err(voice_mismatch());
        }
        let output = Output::open(&root, name)?;
        output.publish(&bytes, &hash, false, &cancel)?;
        Ok(output.path)
    })
    .await
    .map_err(output_error)??;
    receipt["path"] = json!(path);
    receipt["verified"] = true.into();
    Ok(receipt)
}

pub fn image_meta(row: &Value) -> Result<(&str, usize, &str)> {
    if row["resultAvailable"] != true {
        let status = row["status"].as_str().unwrap_or("undefined");
        let mut e = Failure::new(
            row["code"]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or("RESULT_UNAVAILABLE"),
            row["error"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| format!("原图还不可用，任务状态为 {status}。")),
        );
        if let Some(v) = row.get("deliveryStatus") {
            e.fields.insert("deliveryStatus".into(), v.clone());
        }
        return Err(e);
    }
    let invalid = || {
        Failure::new(
            "RESULT_RECEIPT_INVALID",
            "原图回执的地址、大小或 SHA-256 无效。",
        )
    };
    let url = row["resultUrl"]
        .as_str()
        .filter(|s| result_url(s))
        .ok_or_else(invalid)?;
    let size = safe_integer(&row["resultBytes"])
        .filter(|s| (8..=MAX_IMAGE).contains(s))
        .ok_or_else(invalid)? as usize;
    let hash = row["resultSha256"]
        .as_str()
        .filter(|s| valid_hash(s))
        .ok_or_else(invalid)?;
    Ok((url, size, hash))
}
