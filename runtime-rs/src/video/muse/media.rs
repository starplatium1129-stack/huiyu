use super::super::*;
use super::MuseVideo;
use crate::{
    AppState,
    file_identity::Version,
    http_media::{Source, result},
};
use axum::{
    http::{HeaderMap, Method, header},
    response::Response,
};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    io::{Read as _, Seek as _, SeekFrom},
};

pub(super) async fn open_verified_video(
    muse: &MuseVideo,
    config: &Config,
    path: PathBuf,
    expected_bytes: u64,
    cancel: &CancellationToken,
) -> Result<(tokio::fs::File, String)> {
    let root = tokio::fs::canonicalize(config.runtime_root.join("outputs/video"))
        .await
        .map_err(|_| error(404, "RESULT_NOT_FOUND", "视频结果不存在"))?;
    let canonical = tokio::fs::canonicalize(path)
        .await
        .map_err(|_| error(404, "RESULT_NOT_FOUND", "视频结果不存在"))?;
    if !canonical.starts_with(&root) {
        return Err(error(404, "RESULT_NOT_FOUND", "视频结果不存在"));
    }
    let scope = cancel.child_token();
    let _guard = scope.clone().drop_guard();
    let check_path = canonical.clone();
    let (file, version) = tokio::task::spawn_blocking(move || -> Result<(std::fs::File, Version)> {
        let file = std::fs::File::open(&check_path)
            .map_err(|_| error(404, "RESULT_NOT_FOUND", "视频结果不存在"))?;
        let meta = file.metadata()?;
        if !meta.is_file() {
            return Err(error(404, "RESULT_NOT_FOUND", "视频结果不存在"));
        }
        if meta.len() != expected_bytes {
            return Err(error(409, "RESULT_CHANGED", "视频结果在读取前发生变化"));
        }
        let version = Version::of(&file)?;
        Ok((file, version))
    })
    .await
    .map_err(|_| error(503, "RESULT_UNAVAILABLE", "视频结果读取未完成"))??;

    if let Some(sha256) = muse.cached_digest(&canonical, &version) {
        return Ok((tokio::fs::File::from_std(file), sha256));
    }
    let hash_cancel = scope.clone();
    let (file, sha256) =
        tokio::task::spawn_blocking(move || -> Result<(std::fs::File, String)> {
            let mut file = file;
            let mut hasher = Sha256::new();
            let mut buffer = vec![0u8; 256 * 1024];
            let mut read_total = 0u64;
            loop {
                if hash_cancel.is_cancelled() {
                    return Err(error(499, "CANCELLED", "视频校验已取消"));
                }
                let count = file.read(&mut buffer)?;
                if count == 0 {
                    break;
                }
                hasher.update(&buffer[..count]);
                read_total += count as u64;
                if read_total > expected_bytes {
                    return Err(error(409, "RESULT_CHANGED", "视频结果在校验期间发生变化"));
                }
            }
            if read_total != expected_bytes {
                return Err(error(409, "RESULT_CHANGED", "视频结果在校验期间发生变化"));
            }
            file.seek(SeekFrom::Start(0))?;
            Ok((file, hex::encode(hasher.finalize())))
        })
        .await
        .map_err(|_| error(503, "RESULT_UNAVAILABLE", "视频校验未完成"))??;
    muse.remember_digest(canonical, version, sha256.clone());
    Ok((tokio::fs::File::from_std(file), sha256))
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
