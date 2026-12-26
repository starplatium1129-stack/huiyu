use crate::error::{ApiError, Result};
use image::{ImageDecoder, ImageReader};
use std::{
    io::{BufRead, Cursor, Seek, SeekFrom},
    sync::Arc,
};
use tokio_util::sync::CancellationToken;
static DECODERS: std::sync::LazyLock<Arc<tokio::sync::Semaphore>> =
    std::sync::LazyLock::new(|| Arc::new(tokio::sync::Semaphore::new(2)));
pub fn sniff(bytes: &[u8]) -> Option<(&'static str, &'static str)> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some(("image/png", "png"))
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        Some(("image/jpeg", "jpg"))
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        Some(("image/webp", "webp"))
    } else {
        None
    }
}
fn invalid() -> ApiError {
    ApiError::new(
        400,
        "INVALID_IMAGE",
        "图片损坏、动画或超出解码预算（8192 边长、32M 像素、单帧）",
    )
}
fn cancelled() -> ApiError {
    ApiError::new(499, "CANCELLED", "图像操作已取消")
}
pub async fn validate<B: AsRef<[u8]> + Send + Sync + 'static>(
    bytes: Arc<B>,
    cancel: &CancellationToken,
) -> Result<()> {
    run(cancel, move |cancel| {
        decode(Cursor::new(bytes.as_ref().as_ref()), false, cancel)
    })
    .await
}

pub async fn validate_png_file(
    path: std::path::PathBuf,
    cancel: &CancellationToken,
) -> Result<()> {
    run(cancel, move |cancel| {
        let file = std::fs::File::open(path)?;
        decode(std::io::BufReader::with_capacity(256 * 1024, file), true, cancel)
    })
    .await
}

pub async fn validate_png_bytes(
    bytes: Arc<Vec<u8>>,
    digest: Option<[u8; 32]>,
    cancel: &CancellationToken,
) -> Result<()> {
    use sha2::{Digest, Sha256};
    run(cancel, move |cancel| {
        if let Some(digest) = digest {
            let mut hash = Sha256::new();
            for chunk in bytes.chunks(1024 * 1024) {
                if cancel.is_cancelled() {
                    return Err(cancelled());
                }
                hash.update(chunk);
            }
            if <[u8; 32]>::from(hash.finalize()) != digest {
                return Err(ApiError::new(
                    502,
                    "REMOTE_RESULT_MISMATCH",
                    "下载的原图与远端任务的 SHA-256 不符",
                ));
            }
        }
        decode(Cursor::new(bytes.as_slice()), true, cancel)
    })
    .await
}

async fn run(
    work: &CancellationToken,
    decode: impl FnOnce(&CancellationToken) -> Result<()> + Send + 'static,
) -> Result<()> {
    let cancel = work.child_token();
    let _cancel = cancel.clone().drop_guard();
    let permit = DECODERS
        .clone()
        .try_acquire_owned()
        .map_err(|_| ApiError::new(503, "IMAGE_STORAGE_BUSY", "图像解码资源繁忙"))?;
    let worker_cancel = cancel.clone();
    let work = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        if worker_cancel.is_cancelled() {
            return Err(cancelled());
        }
        decode(&worker_cancel)
    });
    tokio::select! {result=tokio::time::timeout(std::time::Duration::from_secs(5),work)=>result.map_err(|_|invalid())?.map_err(|_|invalid())?,_=cancel.cancelled()=>Err(cancelled())}
}

fn decode(
    mut source: impl BufRead + Seek,
    png_only: bool,
    worker_cancel: &CancellationToken,
) -> Result<()> {
    let length = source.seek(SeekFrom::End(0))?;
    source.rewind()?;
    let mut header = [0; 12];
    source.read_exact(&mut header).map_err(|_| invalid())?;
    let format = sniff(&header).ok_or_else(invalid)?.1;
    if png_only && format != "png" {
        return Err(invalid());
    }
    if format == "png" {
        // Walk PNG chunks using `seek_relative` so `BufReader` retains its
        // buffered window instead of flushing & re-reading on every chunk.
        source.seek(SeekFrom::Start(8))?;
        let mut at = 8u64;
        while at + 12 <= length {
            if worker_cancel.is_cancelled() {
                return Err(cancelled());
            }
            let mut chunk = [0; 8];
            source.read_exact(&mut chunk).map_err(|_| invalid())?;
            let size = u32::from_be_bytes(chunk[..4].try_into().unwrap()) as u64;
            if size.checked_add(at + 12).is_none_or(|end| end > length) || &chunk[4..] == b"acTL" {
                return Err(invalid());
            }
            let skip = i64::try_from(size + 4).map_err(|_| invalid())?;
            source.seek_relative(skip).map_err(|_| invalid())?;
            at += 12 + size;
        }
        source.rewind()?;
        // Stream-decode row-by-row with `png::Decoder` to verify all compressed
        // IDAT blocks, CRCs, and Adler-32 without allocating a 24-64 MiB frame buffer.
        let mut decoder = png::Decoder::new(source);
        decoder.set_limits(png::Limits {
            bytes: 256 * 1024 * 1024,
        });
        let mut reader = decoder.read_info().map_err(|_| invalid())?;
        let info = reader.info();
        let (w, h) = (info.width, info.height);
        if w == 0 || h == 0 || w > 8192 || h > 8192 || u64::from(w) * u64::from(h) > 32 * 1024 * 1024
        {
            return Err(invalid());
        }
        let mut row_idx = 0u32;
        while reader.next_row().map_err(|_| invalid())?.is_some() {
            row_idx = row_idx.wrapping_add(1);
            if row_idx & 63 == 0 && worker_cancel.is_cancelled() {
                return Err(cancelled());
            }
        }
        reader.finish().map_err(|_| invalid())?;
        if worker_cancel.is_cancelled() {
            return Err(cancelled());
        }
        return Ok(());
    }
    source.rewind()?;
    if format == "webp"
        && image::codecs::webp::WebPDecoder::new(&mut source)
            .map_err(|_| invalid())?
            .has_animation()
    {
        return Err(invalid());
    }
    source.rewind()?;
    let mut reader = ImageReader::new(source)
        .with_guessed_format()
        .map_err(|_| invalid())?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(8192);
    limits.max_image_height = Some(8192);
    limits.max_alloc = Some(256 * 1024 * 1024);
    reader.limits(limits);
    let decoder = reader.into_decoder().map_err(|_| invalid())?;
    let (w, h) = decoder.dimensions();
    if w == 0 || h == 0 || u64::from(w) * u64::from(h) > 32 * 1024 * 1024 {
        return Err(invalid());
    }
    // Full compressed-data decode, bounded by dimensions and allocation limits.
    // The request deadline can abandon this bounded CPU work, never publish it.
    image::DynamicImage::from_decoder(decoder).map_err(|_| invalid())?;
    if worker_cancel.is_cancelled() {
        return Err(cancelled());
    }
    Ok(())
}
