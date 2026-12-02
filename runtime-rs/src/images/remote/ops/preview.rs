use super::{
    OpsLimits,
    gallery::{lookup_artwork, numeric_artwork_id, require_storage},
    limited_read,
    sanitize::safe_alias,
};
use crate::{
    AppState,
    error::{ApiError, Result},
    execution::Output,
    generation::receipts::valid_request_key,
    images::remote::{muse, relay::PREVIEW_RELAY_HEADER},
};
use axum::{
    Extension,
    extract::{Path, Query, State},
    http::{HeaderMap, Uri},
    response::Response,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use image::{GenericImageView, ImageFormat, codecs::jpeg::JpegEncoder, imageops::FilterType};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{io::Cursor, sync::Arc, time::Duration};
use tokio::{fs::File, io::AsyncReadExt, sync::OwnedSemaphorePermit};

const MAX_BYTES: u64 = 32 * 1024 * 1024;
const READ_TIMEOUT: Duration = Duration::from_secs(15);
// Reserve room for escaped IDs and metadata in the relay's 2 MiB Base64 JSON envelope.
const MAX_RELAY_IMAGE_BYTES: usize = (2 * 1024 * 1024 - 4096) / 4 * 3;

#[derive(Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Format {
    #[default]
    Jpeg,
    Webp,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct PreviewQuery {
    id_type: Option<String>,
    item: Option<usize>,
    max_edge: Option<u32>,
    format: Option<Format>,
    quality: Option<u8>,
}

struct Encoding {
    edge: u32,
    format: Format,
    quality: u8,
}

impl PreviewQuery {
    fn encoding(&self, batch: bool) -> Result<Encoding> {
        if self
            .id_type
            .as_deref()
            .is_some_and(|t| batch || !matches!(t, "string" | "number"))
        {
            return Err(ApiError::invalid(
                "idType 仅用于作品册，取 string 或 number",
            ));
        }
        if self.item.is_some_and(|n| !batch || n == 0) {
            return Err(ApiError::invalid("item 仅用于批次，序号从 1 开始"));
        }
        let edge = self.max_edge.unwrap_or(512);
        let quality = self.quality.unwrap_or(78);
        if !(128..=768).contains(&edge) || !(40..=92).contains(&quality) {
            return Err(ApiError::invalid(
                "maxEdge 须为 128 至 768，quality 须为 40 至 92",
            ));
        }
        Ok(Encoding {
            edge,
            format: self.format.unwrap_or_default(),
            quality,
        })
    }
}

pub(in crate::images::remote) fn valid_query(uri: &Uri, gallery_id: Option<&str>) -> bool {
    Query::<PreviewQuery>::try_from_uri(uri).is_ok_and(|q| {
        q.encoding(gallery_id.is_none()).is_ok()
            && (q.id_type.as_deref() != Some("number")
                || gallery_id.and_then(numeric_artwork_id).is_some())
    })
}

fn check_size(size: u64) -> Result<()> {
    if size > MAX_BYTES {
        return Err(ApiError::new(
            413,
            "PREVIEW_SOURCE_TOO_LARGE",
            "预览原图最大 32 MiB",
        ));
    }
    Ok(())
}

fn changed() -> ApiError {
    ApiError::new(409, "RESULT_CHANGED", "原图与回执不符，请重新查询")
}

fn unavailable() -> ApiError {
    ApiError::new(409, "RESULT_UNAVAILABLE", "这一项尚无可读取的成图")
}

fn result_error(error: ApiError) -> ApiError {
    if matches!(error.status.as_u16(), 404 | 410) {
        unavailable()
    } else {
        error
    }
}

fn worker(limits: &OpsLimits) -> Result<OwnedSemaphorePermit> {
    limits
        .preview_workers
        .clone()
        .try_acquire_owned()
        .map_err(|_| ApiError::new(429, "RATE_LIMITED", "视觉预览正在处理其他图片，请稍后重试"))
}

async fn read_file(file: File, size: u64) -> Result<Arc<Vec<u8>>> {
    check_size(size)?;
    let mut bytes = Vec::with_capacity(size as usize + 1);
    file.take(size + 1).read_to_end(&mut bytes).await?;
    if bytes.len() as u64 != size {
        return Err(changed());
    }
    Ok(Arc::new(bytes))
}

async fn encode(
    original: Arc<Vec<u8>>,
    expected_hash: Option<String>,
    options: Encoding,
    permit: OwnedSemaphorePermit,
    relay: bool,
) -> Result<(Value, String)> {
    tokio::task::spawn_blocking(move || {
        // Limit live decoders even if a client disconnects while the codec is running.
        let _permit = permit;
        check_size(original.len() as u64)?;
        let digest = hex::encode(Sha256::digest(original.as_slice()));
        if expected_hash
            .as_ref()
            .is_some_and(|hash| !hash.eq_ignore_ascii_case(&digest))
        {
            return Err(changed());
        }
        let image = image::load_from_memory(&original)
            .map_err(|_| ApiError::new(422, "PREVIEW_DECODE_FAILED", "无法解码原图"))?;
        let (original_width, original_height) = image.dimensions();
        let preview = if original_width.max(original_height) > options.edge {
            image.resize(options.edge, options.edge, FilterType::Triangle)
        } else {
            image
        };
        let (width, height) = preview.dimensions();
        let mut bytes = Vec::new();
        let mime = if matches!(options.format, Format::Webp)
            && preview
                .write_to(&mut Cursor::new(&mut bytes), ImageFormat::WebP)
                .is_ok()
            && (!relay || bytes.len() <= MAX_RELAY_IMAGE_BYTES)
        {
            "image/webp"
        } else {
            bytes.clear();
            JpegEncoder::new_with_quality(&mut bytes, options.quality)
                .encode_image(&preview.to_rgb8())
                .map_err(|_| ApiError::new(422, "PREVIEW_ENCODE_FAILED", "缩略图编码失败"))?;
            "image/jpeg"
        };
        Ok((
            json!({
                "mimeType": mime, "width": width, "height": height,
                "originalWidth": original_width, "originalHeight": original_height,
                "bytes": bytes.len(), "data": STANDARD.encode(bytes)
            }),
            digest,
        ))
    })
    .await
    .map_err(|_| ApiError::new(503, "PREVIEW_UNAVAILABLE", "缩略图处理未完成"))?
}

pub(super) async fn gallery(
    State(state): State<AppState>,
    Extension(limits): Extension<Arc<OpsLimits>>,
    Path(id): Path<String>,
    Query(query): Query<PreviewQuery>,
    headers: HeaderMap,
) -> Response {
    limited_read(&state, &limits.preview, async {
        let options = query.encoding(false)?;
        let permit = worker(&limits)?;
        let (id, original, hash) = tokio::time::timeout(READ_TIMEOUT, async {
            let storage = require_storage(&state)?;
            let mut record = lookup_artwork(&storage, &id, query.id_type.as_deref()).await?;
            let alias = safe_alias(&record["body"]).ok_or_else(|| {
                ApiError::new(404, "GALLERY_MEDIA_NOT_FOUND", "该作品没有可读取的媒体文件")
            })?;
            let source = storage.open_media(alias).await?;
            if !source.media.mime.starts_with("image/") {
                return Err(ApiError::new(422, "PREVIEW_UNSUPPORTED_MEDIA", "仅图片作品支持生成视觉预览缩略图"));
            }
            let bytes = tokio::select! {
                _ = source.closed.cancelled() => return Err(ApiError::new(503, "MEDIA_CLOSED", "作品媒体已关闭")),
                result = read_file(source.file, source.media.total_bytes) => result?,
            };
            Ok((record["id"].take(), bytes, source.media.sha256))
        }).await.map_err(|_| ApiError::new(504, "WORKSPACE_TIMEOUT", "读取作品媒体超时"))??;
        let (mut preview, digest) = encode(original, Some(hash), options, permit, headers.contains_key(PREVIEW_RELAY_HEADER)).await?;
        preview["idType"] = if id.is_number() { "number" } else { "string" }.into();
        preview["id"] = id;
        preview["sha256"] = digest.into();
        Ok(preview)
    }).await
}

async fn batch_source(state: &AppState, key: &str, item: usize) -> Result<(Arc<Vec<u8>>, Value)> {
    let images = state.images.as_ref().ok_or_else(crate::images::closed)?;
    let store = images
        .backend
        .remote_store()
        .ok_or_else(crate::images::closed)?;
    let (id, family) = muse::batch_preview_job(images, key, item)
        .await?
        .ok_or_else(unavailable)?;
    let job = images
        .backend
        .image_job(&id, &store.owner, &family)
        .await
        .map_err(result_error)?;
    if job["status"] != "succeeded" || job["resultAvailable"] != true {
        return Err(unavailable());
    }
    let output = images
        .backend
        .image_result(&id, &store.owner, &family)
        .await
        .map_err(result_error)?;
    check_size(output.len())?;
    if job["resultBytes"].as_u64() != Some(output.len()) {
        return Err(changed());
    }
    let bytes = match output {
        Output::Bytes { bytes, .. } => bytes,
        Output::File { path, bytes, .. } => {
            let root =
                tokio::fs::canonicalize(state.config.runtime_root.join("outputs/anima")).await?;
            let path = tokio::fs::canonicalize(path)
                .await
                .map_err(|_| unavailable())?;
            if !path.starts_with(root) {
                return Err(unavailable());
            }
            let file = File::open(path).await.map_err(|_| unavailable())?;
            let stat = file.metadata().await?;
            if !stat.is_file() {
                return Err(unavailable());
            }
            if stat.len() != bytes {
                return Err(changed());
            }
            read_file(file, bytes).await?
        }
    };
    Ok((bytes, job))
}

pub(super) async fn batch(
    State(state): State<AppState>,
    Extension(limits): Extension<Arc<OpsLimits>>,
    Path(key): Path<String>,
    Query(query): Query<PreviewQuery>,
    headers: HeaderMap,
) -> Response {
    limited_read(&state, &limits.preview, async {
        if !valid_request_key(&key) {
            return Err(ApiError::invalid("批次编号无效"));
        }
        let options = query.encoding(true)?;
        let permit = worker(&limits)?;
        let item = query.item.unwrap_or(1);
        let (source, job) = tokio::time::timeout(READ_TIMEOUT, batch_source(&state, &key, item))
            .await
            .map_err(|_| ApiError::new(504, "RESULT_TIMEOUT", "读取成图超时"))??;
        let hash = job["resultSha256"].as_str().map(str::to_owned);
        let (mut preview, digest) = encode(
            source,
            hash,
            options,
            permit,
            headers.contains_key(PREVIEW_RELAY_HEADER),
        )
        .await?;
        preview["batchKey"] = key.into();
        preview["item"] = item.into();
        preview["status"] = job["status"].clone();
        preview["resultSha256"] = digest.into();
        Ok(preview)
    })
    .await
}
