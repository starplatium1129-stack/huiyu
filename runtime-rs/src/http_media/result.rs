//! Byte ranges and checksummed parts for an already authorized result.
use super::Source;
use crate::error::{ApiError, Result};
use axum::{
    body::Bytes,
    http::{HeaderMap, HeaderValue, Method, header},
    response::{IntoResponse, Response},
};
use sha2::{Digest, Sha256};
use std::io::SeekFrom;
use tokio::{
    fs::File,
    io::{AsyncReadExt, AsyncSeekExt},
};
use tokio_util::sync::CancellationToken;

pub(crate) const PART_BYTES: u64 = 128 * 1024;
pub(crate) const MAX_PART_COUNT: u64 = 16;
const CACHE_CONTROL: HeaderValue = HeaderValue::from_static("private, no-store, no-transform");

pub(crate) fn part_bounds(
    total: u64,
    index: &str,
    count: Option<&String>,
    invalid_index: &'static str,
    invalid_count: &'static str,
) -> Result<(u64, usize)> {
    let offset = index
        .parse::<u64>()
        .ok()
        .and_then(|i| i.checked_mul(PART_BYTES))
        .filter(|&offset| offset < total)
        .ok_or_else(|| ApiError::new(416, "RESULT_PART_INVALID", invalid_index))?;
    let count = count
        .map_or(Some(1), |value| value.parse::<u64>().ok())
        .filter(|n| (1..=MAX_PART_COUNT).contains(n))
        .ok_or_else(|| ApiError::invalid(invalid_count))?;
    Ok((offset, (total - offset).min(PART_BYTES * count) as usize))
}

pub(crate) async fn read_part(file: &mut File, offset: u64, size: usize) -> std::io::Result<Bytes> {
    let mut bytes = vec![0; size];
    file.seek(SeekFrom::Start(offset)).await?;
    file.read_exact(&mut bytes).await?;
    Ok(Bytes::from(bytes))
}

fn identify(headers: &mut HeaderMap, total: u64, digest: &str) {
    headers.insert("x-result-bytes", total.into());
    headers.insert("x-result-sha256", HeaderValue::from_str(digest).unwrap());
}

pub(crate) fn part_response(
    method: &Method,
    bytes: Bytes,
    offset: u64,
    total: u64,
    digest: &str,
) -> Response {
    let size = bytes.len();
    let hash = hex::encode(Sha256::digest(&bytes));
    let body = if *method == Method::HEAD {
        Bytes::new()
    } else {
        bytes
    };
    let mut response = body.into_response();
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/octet-stream"),
    );
    headers.insert(header::CONTENT_LENGTH, size.into());
    headers.insert(header::CACHE_CONTROL, CACHE_CONTROL);
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert("x-result-offset", offset.into());
    headers.insert("x-part-sha256", HeaderValue::from_str(&hash).unwrap());
    identify(headers, total, digest);
    response
}

pub(crate) async fn stream(
    method: &Method,
    headers: &HeaderMap,
    total: u64,
    mime: &str,
    etag: Option<&str>,
    source: Source,
    shutdown: CancellationToken,
) -> Result<Response> {
    let range_header = headers
        .get(header::RANGE)
        .filter(|_| {
            *method == Method::GET
                && headers
                    .get(header::IF_RANGE)
                    .is_none_or(|value| etag.is_some_and(|tag| value.as_bytes() == tag.as_bytes()))
        })
        .map(|value| value.to_str().unwrap_or(""));
    let mut response = match super::range(range_header, total) {
        Ok(range) => super::stream(method, range, source, shutdown).await?,
        Err(response) => response,
    };
    let headers = response.headers_mut();
    headers.insert(header::CACHE_CONTROL, CACHE_CONTROL);
    headers.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    if let Ok(value) = HeaderValue::from_str(mime) {
        headers.insert(header::CONTENT_TYPE, value);
    }
    if let Some(value) = etag.and_then(|tag| HeaderValue::from_str(tag).ok()) {
        headers.insert(header::ETAG, value);
    }
    Ok(response)
}

/// Muse gallery and video downloads also identify the complete file on every response.
pub(crate) struct Receipt<'a> {
    pub bytes: u64,
    pub mime: &'a str,
    pub sha256: &'a str,
}

impl Receipt<'_> {
    pub(crate) fn part(&self, method: &Method, bytes: Bytes, offset: u64) -> Response {
        let mut response = part_response(method, bytes, offset, self.bytes, self.sha256);
        let headers = response.headers_mut();
        if let Ok(value) = HeaderValue::from_str(self.mime) {
            headers.insert("x-result-mime", value);
        }
        headers.insert("x-part-bytes", PART_BYTES.into());
        response
    }

    pub(crate) async fn stream(
        &self,
        method: &Method,
        headers: &HeaderMap,
        source: Source,
        shutdown: CancellationToken,
    ) -> Result<Response> {
        let etag = format!("\"{}\"", self.sha256);
        let mut response = stream(
            method,
            headers,
            self.bytes,
            self.mime,
            Some(&etag),
            source,
            shutdown,
        )
        .await?;
        identify(response.headers_mut(), self.bytes, self.sha256);
        Ok(response)
    }
}
