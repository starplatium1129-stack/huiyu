use crate::http_media::{Source, result};
use crate::images::{ApiError, Result, inputs};
use axum::{http::Method, response::Response};

pub(super) async fn serve(
    source: Source,
    total: u64,
    digest: &str,
    index: &str,
    count: Option<&String>,
    method: &Method,
) -> Result<Response> {
    let (start, size) = result::part_bounds(
        total,
        index,
        count,
        "分片从 0 开始，编号超出原图范围",
        "每次可取 1 至 16 片原图",
    )?;
    let bytes = match source {
        Source::Bytes(bytes) => bytes.slice(start as usize..start as usize + size),
        Source::Opened(mut file, cancel) => tokio::select! {
            _ = cancel.cancelled() => return Err(inputs::cancelled()),
            bytes = result::read_part(&mut file, start, size) => bytes?,
        },
        Source::Path(_) => return Err(ApiError::new(500, "RESULT_SOURCE_INVALID", "原图尚未打开")),
    };
    Ok(result::part_response(method, bytes, start, total, digest))
}
