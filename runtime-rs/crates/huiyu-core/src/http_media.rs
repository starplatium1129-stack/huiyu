//! HTTP byte ranges and on-demand file delivery, after the caller authorizes its source.
pub mod result;

use axum::{
    body::{Body, Bytes},
    http::{Method, StatusCode},
    response::{IntoResponse, Response},
};
use futures_util::StreamExt;
use std::{io::SeekFrom, path::PathBuf};
use tokio::{
    fs::File,
    io::{AsyncReadExt, AsyncSeekExt},
};
use tokio_util::{io::ReaderStream, sync::CancellationToken};

pub enum Source {
    Opened(File, CancellationToken),
    Bytes(Bytes),
    // Provider results have no workspace lifetime. HEAD must not open their file.
    Path(PathBuf),
}

pub struct ByteRange {
    start: u64,
    length: u64,
    total: u64,
    partial: bool,
}

pub fn range(header: Option<&str>, total: u64) -> Result<ByteRange, Response> {
    parse_range(header, total).map_err(|()| {
        (
            StatusCode::RANGE_NOT_SATISFIABLE,
            [("content-range", format!("bytes */{total}"))],
        )
            .into_response()
    })
}

fn parse_range(header: Option<&str>, total: u64) -> Result<ByteRange, ()> {
    let Some(header) = header else {
        return Ok(ByteRange {
            start: 0,
            length: total,
            total,
            partial: false,
        });
    };
    let (first, last) = header
        .strip_prefix("bytes=")
        .ok_or(())?
        .split_once('-')
        .ok_or(())?;
    if total == 0
        || (first.is_empty() && last.is_empty())
        || !first
            .bytes()
            .chain(last.bytes())
            .all(|b| b.is_ascii_digit())
    {
        return Err(());
    }
    let (start, end) = if first.is_empty() {
        let suffix: u64 = last.parse().map_err(|_| ())?;
        if suffix == 0 {
            return Err(());
        }
        (total.saturating_sub(suffix), total - 1)
    } else {
        let start = first.parse::<u64>().map_err(|_| ())?;
        let end = if last.is_empty() {
            total - 1
        } else {
            last.parse::<u64>().map_err(|_| ())?.min(total - 1)
        };
        (start, end)
    };
    if start > end || start >= total {
        return Err(());
    }
    Ok(ByteRange {
        start,
        length: end - start + 1,
        total,
        partial: true,
    })
}

pub async fn stream(
    method: &Method,
    range: ByteRange,
    source: Source,
    shutdown: CancellationToken,
) -> std::io::Result<Response> {
    async fn file_body(
        mut file: File,
        closed: CancellationToken,
        shutdown: CancellationToken,
        range: &ByteRange,
    ) -> std::io::Result<Body> {
        file.seek(SeekFrom::Start(range.start)).await?;
        // Disconnect and either source/runtime shutdown drop the owned file;
        // no producer queue or background file reader outlives this body.
        Ok(Body::from_stream(
            ReaderStream::with_capacity(file.take(range.length), 64 * 1024)
                .take_until(closed.cancelled_owned())
                .take_until(shutdown.cancelled_owned()),
        ))
    }
    let body = if method == Method::HEAD {
        Body::empty()
    } else {
        match source {
            Source::Opened(file, closed) => file_body(file, closed, shutdown, &range).await?,
            Source::Path(path) => {
                file_body(File::open(path).await?, shutdown.clone(), shutdown, &range).await?
            }
            Source::Bytes(bytes) => {
                let start = range.start as usize;
                Body::from(bytes.slice(start..start + range.length as usize))
            }
        }
    };
    let mut response = body.into_response();
    let headers = response.headers_mut();
    headers.insert("content-length", range.length.to_string().parse().unwrap());
    headers.insert("accept-ranges", "bytes".parse().unwrap());
    if range.partial {
        headers.insert(
            "content-range",
            format!(
                "bytes {}-{}/{}",
                range.start,
                range.start + range.length - 1,
                range.total
            )
            .parse()
            .unwrap(),
        );
        *response.status_mut() = StatusCode::PARTIAL_CONTENT;
    }
    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::to_bytes;

    #[tokio::test]
    async fn opened_file_reads_only_requested_slice_and_head_keeps_headers() {
        let bytes: Vec<u8> = (0..=255).cycle().take(192 * 1024).collect();
        struct Fixture(PathBuf);
        impl Drop for Fixture {
            fn drop(&mut self) { let _ = std::fs::remove_file(&self.0); }
        }
        let fixture = Fixture(std::env::temp_dir().join(format!("huiyu-range-test-{}", uuid::Uuid::new_v4())));
        std::fs::write(&fixture.0, &bytes).unwrap();
        let request = "bytes=65533-131081";
        for method in [Method::GET, Method::HEAD] {
            let file = File::open(&fixture.0).await.unwrap();
            let response = stream(
                &method,
                range(Some(request), bytes.len() as u64).unwrap(),
                Source::Opened(file, CancellationToken::new()),
                CancellationToken::new(),
            )
            .await
            .unwrap();
            assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
            assert_eq!(response.headers()["content-range"], "bytes 65533-131081/196608");
            let content = to_bytes(response.into_body(), 128 * 1024).await.unwrap();
            if method == Method::HEAD {
                assert!(content.is_empty());
            } else {
                assert_eq!(content.as_ref(), &bytes[65533..=131081]);
            }
        }
    }

    #[tokio::test]
    async fn immutable_buffer_supports_suffix_and_rejects_invalid_ranges() {
        let bytes = Bytes::from_static(b"RIFF-example-WEBP");
        let total = bytes.len() as u64;
        let response = stream(
            &Method::GET,
            range(Some("bytes=-4"), total).unwrap(),
            Source::Bytes(bytes),
            CancellationToken::new(),
        )
        .await
        .unwrap();
        assert_eq!(response.headers()["accept-ranges"], "bytes");
        assert_eq!(to_bytes(response.into_body(), 4).await.unwrap(), "WEBP");
        let invalid = range(Some("bytes=100-"), total).err().unwrap();
        assert_eq!(invalid.status(), StatusCode::RANGE_NOT_SATISFIABLE);
    }
}
