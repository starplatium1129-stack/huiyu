use super::super::*;
use super::{DigestEntry, MuseVideo};
use crate::{
    AppState,
    file_identity::{self, Version},
    http_media::{Source, result},
};
use axum::{
    http::{HeaderMap, Method, header},
    response::Response,
};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs::File,
    io::{Read as _, Seek as _},
    path::Path,
};

fn cancelled() -> ApiError {
    error(499, "CANCELLED", "视频校验已取消")
}

fn changed() -> ApiError {
    error(409, "RESULT_CHANGED", "视频结果在校验期间发生变化")
}

struct OpenedVideo {
    file: File,
    identity: Option<file_identity::Identity>,
    version: Version,
}

async fn inspect(root: &Path, path: &Path, bytes: u64) -> Result<(PathBuf, OpenedVideo)> {
    let (root, path) = (root.to_owned(), path.to_owned());
    tokio::task::spawn_blocking(move || {
        let missing = || error(404, "RESULT_NOT_FOUND", "视频结果不存在");
        let root = std::fs::canonicalize(root).map_err(|_| missing())?;
        let canonical = std::fs::canonicalize(path).map_err(|_| missing())?;
        if !canonical.starts_with(root) {
            return Err(missing());
        }
        let file = File::open(&canonical).map_err(|_| missing())?;
        let meta = file.metadata()?;
        if !meta.is_file() {
            return Err(missing());
        }
        if meta.len() != bytes {
            return Err(error(409, "RESULT_CHANGED", "视频结果在读取前发生变化"));
        }
        let version = Version::of(&file)?;
        let identity = file_identity::opened(&file).ok();
        Ok((
            canonical,
            OpenedVideo {
                file,
                identity,
                version,
            },
        ))
    })
    .await
    .map_err(|_| error(503, "RESULT_UNAVAILABLE", "视频结果读取未完成"))?
}

pub(super) async fn open_verified_video(
    muse: &MuseVideo,
    config: &Config,
    path: PathBuf,
    expected_bytes: u64,
    cancel: &CancellationToken,
) -> Result<(tokio::fs::File, String)> {
    let root = config.runtime_root.join("outputs/video");
    let (canonical, mut source) = inspect(&root, &path, expected_bytes).await?;
    let slot = muse.digest_slot(&canonical);
    let mut proof = match slot.clone().try_lock_owned() {
        Ok(guard) => guard,
        Err(_) => {
            // Wait without holding a file open. A scan can outlast the
            // original file, so recheck the path and open a fresh handle.
            drop(source);
            let guard = tokio::select! {
                biased;
                _ = cancel.cancelled() => return Err(cancelled()),
                guard = slot.lock_owned() => guard,
            };
            let (current, reopened) = inspect(&root, &path, expected_bytes).await?;
            if current != canonical {
                return Err(changed());
            }
            source = reopened;
            guard
        }
    };
    if cancel.is_cancelled() {
        return Err(cancelled());
    }
    if let Some(entry) = proof.as_ref()
        && entry.version == source.version
        && Some(&entry.identity) == source.identity.as_ref()
    {
        return Ok((tokio::fs::File::from_std(source.file), entry.sha256.clone()));
    }

    let scope = cancel.child_token();
    let _guard = scope.clone().drop_guard();
    let (file, sha256) = tokio::task::spawn_blocking(move || {
        // A disconnected waiter cancels its scan. Keep the slot until the
        // worker exits, never while streaming the response.
        verify(&path, &canonical, source, expected_bytes, &scope, &mut proof)
    })
    .await
    .map_err(|_| error(503, "RESULT_UNAVAILABLE", "视频校验未完成"))??;
    Ok((tokio::fs::File::from_std(file), sha256))
}

fn verify(
    path: &Path,
    canonical: &Path,
    source: OpenedVideo,
    expected_bytes: u64,
    cancel: &CancellationToken,
    proof: &mut Option<DigestEntry>,
) -> Result<(File, String)> {
    let OpenedVideo {
        mut file,
        identity,
        version,
    } = source;

    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; 256 * 1024];
    let mut read_total = 0u64;
    loop {
        if cancel.is_cancelled() {
            return Err(cancelled());
        }
        let count = file.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        read_total += count as u64;
        if read_total > expected_bytes {
            return Err(changed());
        }
        hasher.update(&buffer[..count]);
    }
    if cancel.is_cancelled() {
        return Err(cancelled());
    }
    if read_total != expected_bytes
        || std::fs::canonicalize(path).ok().as_deref() != Some(canonical)
        || Version::of(&file)? != version
        || file_identity::opened(&file).ok() != identity
    {
        return Err(changed());
    }
    let current = File::open(canonical).map_err(|_| changed())?;
    if Version::of(&current)? != version || file_identity::opened(&current).ok() != identity {
        return Err(changed());
    }
    file.rewind()?;
    let sha256 = hex::encode(hasher.finalize());
    // If native identity is unavailable the next request must hash again.
    *proof = identity.map(|identity| DigestEntry {
        identity,
        version,
        sha256: sha256.clone(),
    });
    Ok((file, sha256))
}

pub(super) async fn serve_video_output(
    state: &AppState,
    muse: &MuseVideo,
    service: &Service,
    output: Output,
    query: &HashMap<String, String>,
    headers: &HeaderMap,
    method: &Method,
) -> Result<Response> {
    let Output::File { path, mime, bytes } = output else {
        return Err(error(404, "RESULT_NOT_FOUND", "视频结果不存在"));
    };
    if bytes == 0 {
        return Err(error(404, "RESULT_NOT_FOUND", "视频结果为空"));
    }
    let (mut file, digest) =
        open_verified_video(muse, &service.config, path, bytes, &state.shutdown).await?;
    let receipt = result::Receipt {
        bytes,
        mime: &mime,
        sha256: &digest,
    };
    if let Some(part) = query.get("part") {
        if headers.contains_key(header::RANGE) {
            return Err(ApiError::invalid(
                "分片请求无需 Range；请单独使用 part 或 Range",
            ));
        }
        let (offset, size) = result::part_bounds(
            bytes,
            part,
            query.get("count"),
            "分片从 0 开始，编号超出视频范围",
            "每次可取 1 至 16 片视频分片",
        )?;
        let part_bytes = tokio::select! {
            biased;
            _ = state.shutdown.cancelled() => return Err(error(499, "CANCELLED", "视频分片读取已取消")),
            bytes = result::read_part(&mut file, offset, size) => bytes?,
        };
        return Ok(receipt.part(method, part_bytes, offset));
    }
    receipt
        .stream(
            method,
            headers,
            Source::Opened(file, service.shutdown.clone()),
            state.shutdown.clone(),
        )
        .await
}

#[tokio::test]
async fn same_size_replacement_cannot_publish_the_previous_file_digest() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("result.mp4");
    std::fs::write(&path, b"first").unwrap();
    let (canonical, opened) = inspect(dir.path(), &path, 5).await.unwrap();
    // The open handle still contains the expected number of bytes.
    std::fs::rename(&path, dir.path().join("old.mp4")).unwrap();
    std::fs::write(&path, b"other").unwrap();

    let cancel = CancellationToken::new();
    let mut proof = None;
    let result = verify(&path, &canonical, opened, 5, &cancel, &mut proof);
    assert_eq!(result.unwrap_err().code, "RESULT_CHANGED");
    assert!(proof.is_none());

    let (canonical, reopened) = inspect(dir.path(), &path, 5).await.unwrap();
    let (_, digest) = verify(&path, &canonical, reopened, 5, &cancel, &mut proof).unwrap();
    assert_eq!(digest, hex::encode(Sha256::digest(b"other")));
}
