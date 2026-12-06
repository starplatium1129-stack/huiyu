use super::*;
use axum::{
    body::{Body, Bytes},
    response::{IntoResponse, Response},
};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    convert::Infallible,
    fs::File,
    io::Read,
    path::{Path, PathBuf},
};
use tokio::sync::mpsc::UnboundedSender;

#[derive(Clone, Deserialize)]
pub(super) struct ModelFile {
    pub path: String,
    pub bytes: u64,
    pub sha256: String,
}
// Metadata is checked before open, and Unix open stays nonblocking if a
// concurrent replacement turns this fixed model path into a FIFO or symlink.
fn open_regular(path: &Path) -> std::io::Result<File> {
    if !std::fs::symlink_metadata(path)?.is_file() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "Expected a regular model file",
        ));
    }
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW);
    }
    let file = options.open(path)?;
    if !file.metadata()?.is_file() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "Model path changed type",
        ));
    }
    Ok(file)
}

pub(super) fn same_file_at(path: &Path, identity: &crate::file_identity::Identity) -> bool {
    // Reuse the cross-platform identity authority, but reopen through the
    // nonblocking regular-file guard rather than allowing a replacement FIFO.
    open_regular(path)
        .and_then(|current| crate::file_identity::opened(&current))
        .is_ok_and(|current| current == *identity)
}

impl ControlService {
    pub(super) fn verify_setup_model(self: &Arc<Self>, id: String) -> Result<Response> {
        let spec = model_file(&id)?;
        let permit = self
            .setup_verify_lock
            .clone()
            .try_acquire_owned()
            .map_err(|_| {
                ApiError::new(
                    409,
                    "VERIFICATION_BUSY",
                    "已有模型校验在进行，请先完成或取消",
                )
            })?;
        let root = model_root(&self.config.ai_workspace_root, &id)?;
        let cancel = self.shutdown.child_token();
        let guard = cancel.clone().drop_guard();
        let (send, receive) = tokio::sync::mpsc::unbounded_channel();
        // One bounded-buffer worker for the whole runtime, including other
        // windows. Neither filesystem reads nor hashing run on an async worker.
        self.tasks.spawn_blocking(move || {
            let _permit = permit;
            let result = inspect(&root, &spec, &id, &send, &cancel);
            if !cancel.is_cancelled() && !send.is_closed() {
                let _ = send.send(result);
            }
        });
        let stream =
            futures_util::stream::unfold((receive, guard), |(mut receive, guard)| async move {
                let value = receive.recv().await?;
                let mut bytes = serde_json::to_vec(&value).unwrap();
                bytes.push(b'\n');
                Some((Ok::<_, Infallible>(Bytes::from(bytes)), (receive, guard)))
            });
        let mut response = Body::from_stream(stream).into_response();
        response.headers_mut().insert(
            "content-type",
            "application/x-ndjson; charset=utf-8".parse().unwrap(),
        );
        response
            .headers_mut()
            .insert("cache-control", "no-store".parse().unwrap());
        response
            .headers_mut()
            .insert("x-accel-buffering", "no".parse().unwrap());
        Ok(response)
    }
}

pub(super) fn model_file(id: &str) -> Result<ModelFile> {
    Ok(ModelFile::deserialize(model_source(id)?)?)
}

pub(super) fn model_manifest() -> Result<&'static Value> {
    static MANIFEST: std::sync::LazyLock<Result<Value>> =
        std::sync::LazyLock::new(|| Ok(serde_json::from_str(include_str!("setup-models.json"))?));
    MANIFEST
        .as_ref()
        .map_err(|error| ApiError::new(error.status.as_u16(), &error.code, &error.message))
}

pub(super) fn model_source(id: &str) -> Result<&'static Value> {
    model_manifest()?["files"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["id"] == id)
        .ok_or_else(|| ApiError::invalid("只可操作绘遇已登记的模型和运行包"))
}

pub(super) fn model_root(workspace: &Path, id: &str) -> Result<PathBuf> {
    let source = model_source(id)?;
    Ok(workspace.join(match source["kind"].as_str() {
        Some("chat") => "Chat/models",
        Some("runtime") => ".setup/packages",
        _ => "ComfyUI/models",
    }))
}

fn terminal(
    id: &str,
    path: &Path,
    state: &str,
    bytes: Option<u64>,
    hash: Option<String>,
    message: &str,
) -> Value {
    json!({"type":"result","modelId":id,"path":path,"state":state,"bytes":bytes,
        "sha256":hash,"checkedAt":now(),"message":message})
}

pub(super) fn inspect(
    root: &Path,
    spec: &ModelFile,
    id: &str,
    send: &UnboundedSender<Value>,
    cancel: &CancellationToken,
) -> Value {
    inspect_with_receipt(root, spec, id, send, cancel, true)
}

pub(super) fn inspect_with_receipt(
    root: &Path,
    spec: &ModelFile,
    id: &str,
    send: &UnboundedSender<Value>,
    cancel: &CancellationToken,
    seed_receipt: bool,
) -> Value {
    let path = root.join(&spec.path);
    let finish = |state, bytes, hash, message| terminal(id, &path, state, bytes, hash, message);
    if cancel.is_cancelled() || send.is_closed() {
        return finish("unknown", None, None, "校验已取消");
    }
    let real_path = match path.canonicalize() {
        Ok(value) => value,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return finish("missing", None, None, "未发现文件，请先放置后重新检查");
        }
        Err(_) => {
            return finish(
                "unknown",
                None,
                None,
                "无法读取模型路径，请检查文件访问权限",
            );
        }
    };
    // A shared models directory/junction is allowed, but an individual file
    // escaping that real model root is not a general-purpose file-hash API.
    let real_root = match root.canonicalize() {
        Ok(value) if real_path.starts_with(&value) => value,
        _ => {
            return finish(
                "unknown",
                None,
                None,
                "文件位于实际模型根目录之外，请核对目录映射",
            );
        }
    };
    let mut file = match open_regular(&real_path) {
        Ok(value) => value,
        Err(_) => return finish("unknown", None, None, "无法打开模型文件"),
    };
    let before = match file.metadata() {
        Ok(value) if value.is_file() => value,
        _ => return finish("unknown", None, None, "目标不是可读取的普通文件"),
    };
    let identity = match crate::file_identity::opened(&file) {
        Ok(value) => value,
        Err(_) => {
            return finish(
                "unknown",
                None,
                None,
                "无法确认文件身份，请检查文件系统支持",
            );
        }
    };
    if before.len() != spec.bytes {
        return finish(
            "size-mismatch",
            Some(before.len()),
            None,
            "文件大小不符，未读取完整权重",
        );
    }
    let progress = |count| json!({"type":"progress","modelId":id,"bytesRead":count,"expectedBytes":spec.bytes});
    if send.send(progress(0)).is_err() {
        return finish("unknown", None, None, "校验已取消");
    }
    let fingerprint = seed_receipt
        .then(|| crate::fast_trust::Fingerprint::of(&file).ok())
        .flatten();
    let mut digest = Sha256::new();
    let mut buffer = vec![0_u8; 1024 * 1024];
    let mut count = 0_u64;
    let mut next_progress = 64 * 1024 * 1024;
    let started = Instant::now();
    loop {
        if cancel.is_cancelled() || send.is_closed() {
            return finish("unknown", None, None, "校验已取消");
        }
        if started.elapsed() > Duration::from_secs(30 * 60) {
            return finish(
                "unknown",
                Some(count),
                None,
                "校验超过 30 分钟，已停止，请检查磁盘状态",
            );
        }
        let read = match file.read(&mut buffer) {
            Ok(value) => value,
            Err(_) => {
                return finish(
                    "unknown",
                    Some(count),
                    None,
                    "读取中断，请检查文件或磁盘后重试",
                );
            }
        };
        if read == 0 {
            break;
        }
        count += read as u64;
        if count > spec.bytes {
            return finish(
                "changed",
                Some(count),
                None,
                "校验期间文件改变，请等待下载或复制结束后重试",
            );
        }
        digest.update(&buffer[..read]);
        if count >= next_progress || count == spec.bytes {
            if send.send(progress(count)).is_err() {
                return finish("unknown", None, None, "校验已取消");
            }
            next_progress = count + 64 * 1024 * 1024;
        }
    }
    let unchanged = |meta: std::io::Result<std::fs::Metadata>| {
        meta.is_ok_and(|after| {
            after.is_file()
                && after.len() == before.len()
                && after.modified().ok() == before.modified().ok()
        })
    };
    let current_path = path.canonicalize().unwrap_or_else(|_| PathBuf::new());
    if count != spec.bytes
        || current_path != real_path
        || !current_path.starts_with(real_root)
        || !same_file_at(&current_path, &identity)
        || !unchanged(file.metadata())
        || !unchanged(std::fs::metadata(&path))
    {
        return finish(
            "changed",
            Some(count),
            None,
            "校验期间文件或路径改变，请重新检查",
        );
    }
    let hash = hex::encode(digest.finalize());
    let matches = hash == spec.sha256;
    if matches && let Some(fingerprint) = fingerprint {
        crate::fast_trust::record_verified(&path, &hash, &fingerprint);
    }
    finish(
        if matches {
            "sha256-match"
        } else {
            "hash-mismatch"
        },
        Some(count),
        Some(hash),
        if matches {
            "本次读取的字节与固定发布摘要一致；尚未验证模型加载或出图"
        } else {
            "摘要不符，请核对来源与完整性；不要继续把此文件当作已验证模型"
        },
    )
}
