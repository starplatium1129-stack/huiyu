use super::{
    gallery::{lookup_artwork, require_storage},
    sanitize::safe_alias,
};
use crate::{
    AppState,
    error::ApiError,
    http_media::{Source, result},
};
use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, Method, header},
    response::{IntoResponse, Response},
};
use std::{collections::HashMap, time::Duration};

pub(super) async fn gallery_file(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
    method: Method,
) -> Response {
    match async {
        state.host.check_running()?;
        let storage = require_storage(&state)?;
        let id_type = query.get("idType").map(String::as_str);
        let record = lookup_artwork(&storage, &id, id_type).await?;
        let alias = safe_alias(&record["body"]).ok_or_else(|| {
            ApiError::new(
                404,
                "GALLERY_MEDIA_NOT_FOUND",
                "该作品没有可读取的媒体文件",
            )
        })?;
        let mut source = tokio::time::timeout(Duration::from_secs(30), storage.open_media(alias))
            .await
            .map_err(|_| ApiError::new(504, "WORKSPACE_TIMEOUT", "读取作品媒体超时"))??;
        let total = source.media.total_bytes;
        if total == 0 {
            return Err(ApiError::new(404, "GALLERY_MEDIA_NOT_FOUND", "作品媒体为空"));
        }
        let receipt = result::Receipt {
            bytes: total,
            mime: &source.media.mime,
            sha256: &source.media.sha256,
        };
        if let Some(part) = query.get("part") {
            if headers.contains_key(header::RANGE) {
                return Err(ApiError::invalid(
                    "分片请求无需 Range；请单独使用 part 或 Range",
                ));
            }
            let (offset, size) = result::part_bounds(
                total, part, query.get("count"),
                "分片从 0 开始，编号超出作品文件范围", "每次可取 1 至 16 片作品分片",
            )?;
            let bytes = tokio::select! {
                biased;
                _ = source.closed.cancelled() => return Err(ApiError::new(503, "MEDIA_CLOSED", "作品媒体已关闭")),
                _ = state.shutdown.cancelled() => return Err(ApiError::new(499, "CANCELLED", "作品下载已取消")),
                bytes = result::read_part(&mut source.file, offset, size) => bytes?,
            };
            return Ok(receipt.part(&method, bytes, offset));
        }
        receipt.stream(&method, &headers, Source::Opened(source.file, source.closed), state.shutdown.clone()).await
    }
    .await
    {
        Ok(response) => response,
        Err(err) => err.into_response(),
    }
}
