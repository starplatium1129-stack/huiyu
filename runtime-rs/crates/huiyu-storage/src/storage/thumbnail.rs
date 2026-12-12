pub(super) mod ladder;
mod queue;

use super::{Storage, schema, string};
use crate::error::{ApiError, Result};
use axum::body::Bytes;
use base64::{Engine, engine::general_purpose::STANDARD};
use huiyu_core::image_resize::{self, Filter, Workers};
use image::{
    DynamicImage, ImageDecoder, ImageReader, Rgb, RgbImage,
    codecs::{jpeg::JpegEncoder, webp::WebPEncoder},
    imageops::FilterType,
};
use serde_json::Value;
use tokio_util::sync::CancellationToken;
use std::{
    fs,
    io::Write,
    num::NonZeroUsize,
    path::Path,
    sync::{Mutex, OnceLock},
};

static DECODERS: OnceLock<queue::Queue> = OnceLock::new();

#[derive(Clone)]
pub struct Derivative {
    pub bytes: Bytes,
    pub mime: &'static str,
}

pub struct DerivativeResponse {
    pub etag: String,
    pub immutable: bool,
    pub image: Option<Derivative>,
}

pub(super) struct Cache(Mutex<CacheInner>, pub(super) ladder::Ladder);

struct CacheInner {
    entries: lru::LruCache<String, Derivative>,
    bytes: usize,
}

impl Default for Cache {
    fn default() -> Self {
        Self(Mutex::new(CacheInner {
            entries: lru::LruCache::new(NonZeroUsize::new(Self::MAX_ENTRIES).unwrap()),
            bytes: 0,
        }), ladder::Ladder::default())
    }
}

impl Cache {
    const MAX_BYTES: usize = 48 * 1024 * 1024;
    const MAX_ENTRIES: usize = 512;

    fn get(&self, key: &str) -> Option<Derivative> {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .entries
            .get(key)
            .cloned()
    }

    fn put(&self, key: String, value: Derivative) {
        if value.bytes.len() > Self::MAX_BYTES {
            return;
        }
        let mut inner = self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(old) = inner.entries.pop(&key) {
            inner.bytes = inner.bytes.saturating_sub(old.bytes.len());
        }
        while inner.entries.len() >= Self::MAX_ENTRIES
            || inner.bytes + value.bytes.len() > Self::MAX_BYTES
        {
            let Some((_, old)) = inner.entries.pop_lru() else {
                break;
            };
            inner.bytes = inner.bytes.saturating_sub(old.bytes.len());
        }
        inner.bytes += value.bytes.len();
        inner.entries.put(key, value);
    }

    pub(super) fn forget(&self, source_hash: &str) {
        let mut inner = self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let keys: Vec<String> = inner
            .entries
            .iter()
            .filter_map(|(key, _)| {
                key.rsplit_once('/')
                    .is_some_and(|(_, file)| file.starts_with(source_hash))
                    .then(|| key.clone())
            })
            .collect();
        for key in keys {
            if let Some(old) = inner.entries.pop(&key) {
                inner.bytes = inner.bytes.saturating_sub(old.bytes.len());
            }
        }
    }
}

pub(super) async fn read(storage: &Storage, command: &Value) -> Result<Value> {
    let requested = command
        .get("width")
        .map(|value| value.as_u64().ok_or_else(invalid_width))
        .transpose()?;
    Ok(read_binary(storage, string(command, "alias")?, requested, None, |_| false).await?
        .and_then(|result| result.image)
        .map_or(Value::Null, |image| thumbnail_value(&image.bytes, image.mime)))
}

fn invalid_width() -> ApiError {
    ApiError::new(400, "INVALID_WIDTH", "Preview width must be 1–8192")
}

pub(super) async fn read_binary(
    storage: &Storage,
    alias: &str,
    requested: Option<u64>,
    version_hash: Option<&str>,
    matches_tag: impl FnOnce(&str) -> bool,
) -> Result<Option<DerivativeResponse>> {
    let preview = requested.is_some();
    let requested = requested.unwrap_or(560);
    if !(1..=8192).contains(&requested) { return Err(invalid_width()); }
    let width = [560, 1120, 1680, 2240, 3360, 4480, 8192]
        .into_iter()
        .find(|width| u64::from(*width) >= requested)
        .unwrap_or(8192);
    let (reader, cancelled) = storage.thumbnails.begin()?;
    let _cancel = cancelled.clone().drop_guard();
    let source = match tokio::select! { biased;
        _ = cancelled.cancelled() => return Err(super::unavailable()),
        source = storage.lookup_media(alias) => source,
    } {
        Ok(source) => source,
        Err(error) if error.status.as_u16() == 404 => return Ok(None),
        Err(error) => return Err(error),
    };
    if version_hash.is_some_and(|hash| hash != source.sha256) || !source.mime.starts_with("image/") {
        return Ok(None);
    }
    // Unsupported preview codecs must leave the browser's original fallback in
    // charge instead of publishing a derivative with different image semantics.
    if preview
        && !matches!(
            source.mime.as_str(),
            "image/png" | "image/jpeg" | "image/webp"
        )
    {
        return Ok(None);
    }
    // Different encoders/resampling must never share sharp's thumbnails-v1 cache.
    let native = storage.native_images.clone();
    let (version, extension) = match (native.is_some(), preview) {
        (true, true) => ("previews-rust-vips-v1", "webp"),
        (false, true) => ("previews-rust-v2", "img"),
        (true, false) => ("thumbnails-rust-vips-v1", "jpg"),
        (false, false) => ("thumbnails-rust-v2", "jpg"),
    };
    let etag = format!("W/\"{version}-{}-{width}\"", source.sha256);
    let immutable = version_hash.is_some();
    if matches_tag(&etag) {
        return Ok(Some(DerivativeResponse { etag, immutable, image: None }));
    }
    let root = storage.root.clone();
    let suffix = if width == 560 {
        String::new()
    } else {
        format!("-{width}")
    };
    let relative = format!("cache/{version}/{}{suffix}.{extension}", source.sha256);
    let memory = storage.derivatives.clone();
    if let Some(value) = memory.get(&relative) {
        match tokio::select! { biased;
            _ = cancelled.cancelled() => return Err(super::unavailable()),
            present = storage.verification.check_source_present(root.clone(), &source) => present,
        } {
            Ok(true) => {
                return Ok(Some(DerivativeResponse {
                    etag,
                    immutable,
                    image: Some(value),
                }));
            }
            Ok(false) => {}
            Err(error) if error.status.as_u16() == 404 => {
                memory.forget(&source.sha256);
                return Ok(None);
            }
            Err(error) => return Err(error),
        }
    }
    let owner = storage.sender.clone();
    let (cache_root, cache_relative, read_cancel) =
        (root.clone(), relative.clone(), cancelled.clone());
    let source_path = source.path.clone();
    let source_bytes = source.total_bytes;
    let source_relative = source_path
        .strip_prefix(root.as_path())
        .map_err(|_| super::invalid("Media path escapes workspace"))?
        .to_path_buf();
    let (cache, cached, source_ok, source_missing, reader, owner) = tokio::task::spawn_blocking(move || {
        // Warm reads validate ancestors + source presence before falling back to full SHA-256.
        if read_cancel.is_cancelled() {
            return Err(super::unavailable());
        }
        schema::safe(&cache_root, &source_relative)?;
        let (source_ok, source_missing) = match fs::metadata(&source_path) {
            Ok(meta) if meta.is_file() => (meta.len() == source_bytes, false),
            Ok(_) => (false, false),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => (false, true),
            Err(err) => return Err(err.into()),
        };
        if source_missing || !source_ok {
            let cache = schema::safe(&cache_root, Path::new(&cache_relative))?;
            return Ok::<_, ApiError>((cache, None, source_ok, source_missing, reader, owner));
        }
        let cache = schema::safe(&cache_root, Path::new(&cache_relative))?;
        let cached = read_cached(&cache)?;
        if read_cancel.is_cancelled() {
            return Err(super::unavailable());
        }
        Ok::<_, ApiError>((cache, cached, true, false, reader, owner))
    })
    .await
    .map_err(|_| worker_failed())??;
    if source_missing {
        memory.forget(&source.sha256);
        return Ok(None);
    }
    let response = move |image| DerivativeResponse { etag, immutable, image: Some(image) };
    if source_ok && let Some(value) = cached {
        memory.put(relative, value.clone());
        return Ok(Some(response(value)));
    }
    let source = match tokio::select! { biased;
        _ = cancelled.cancelled() => return Err(super::unavailable()),
        verified = storage.verification.verify(root.clone(), source, owner.clone()) => verified,
    } {
        Ok(verified) => verified.media,
        Err(error) if error.status.as_u16() == 404 => return Ok(None),
        Err(error) => return Err(error),
    };
    let queue = DECODERS.get_or_init(queue::Queue::new);
    // Coalesce the same workspace/hash/cache-version before taking a decoder
    // slot. Otherwise two windows can both miss the cache and decode it twice.
    let image_guard = tokio::select! { biased;
        _ = cancelled.cancelled() => return Err(super::unavailable()),
        guard = queue.image(cache.clone()) => guard,
    };
    if let Some(value) = memory.get(&relative) { return Ok(Some(response(value))); }
    let (cache_path, read_cancel) = (cache.clone(), cancelled.clone());
    let (cached, image_guard, reader, owner) = tokio::task::spawn_blocking(move || {
        if read_cancel.is_cancelled() {
            return Err(super::unavailable());
        }
        let cached = read_cached(&cache_path)?;
        if read_cancel.is_cancelled() {
            return Err(super::unavailable());
        }
        Ok::<_, ApiError>((cached, image_guard, reader, owner))
    })
    .await
    .map_err(|_| worker_failed())??;
    if let Some(value) = cached {
        memory.put(relative, value.clone());
        return Ok(Some(response(value)));
    }
    let permit = tokio::select! { biased;
        _ = cancelled.cancelled() => return Err(super::unavailable()),
        permit = queue.decoder() => permit?,
    };

    tokio::task::spawn_blocking(move || {
        let (_permit, _reader, _owner) = (permit, reader, owner);
        // Cancellation drops the awaiting future, not a running blocking
        // decoder. Keep the image lock until that worker really finishes.
        let _image_guard = image_guard;

        if cancelled.is_cancelled() {
            return Ok(None);
        }
        let encoded = if let Some(library) = native {
            crate::native_images::thumbnail(&source.path, &library, width, preview, &cancelled)
                .map_err(|error| ApiError::new(422, "THUMBNAIL_FAILED", error))?
        } else {
            encode(&source.path, width, preview, &cancelled)?.map(Bytes::from)
        };
        let Some(bytes) = encoded else {
            return Ok(None);
        };
        if cancelled.is_cancelled() {
            return Ok(None);
        }
        let Some(value) = derivative(bytes) else { return Err(worker_failed()); };
        let parent = cache.parent().expect("cache has a parent");
        fs::create_dir_all(parent)?;
        schema::safe(&root, Path::new(&relative))?;
        let mut temporary = tempfile::NamedTempFile::new_in(parent)?;
        temporary.write_all(&value.bytes)?;
        // Temp ownership also reclaims a partially written thumbnail on error.
        if let Err(error) = temporary.persist(&cache)
            && !cache.is_file()
        {
            return Err(error.error.into());
        }
        memory.put(relative, value.clone());
        Ok(Some(value))
    })
    .await
    .map_err(|_| worker_failed())?
    .map(|image| image.map(response))
}

fn derivative(bytes: Bytes) -> Option<Derivative> {
    let mime = super::media::detected_mime(&bytes)?;
    matches!(mime, "image/jpeg" | "image/webp").then_some(Derivative { bytes, mime })
}

fn read_cached(cache: &Path) -> Result<Option<Derivative>> {
    match fs::read(cache) {
        Ok(bytes) => Ok(derivative(bytes.into())),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

fn thumbnail_value(bytes: &[u8], mime: &str) -> Value {
    let prefix = format!("data:{mime};base64,");
    let mut uri = String::with_capacity(
        prefix.len() + base64::encoded_len(bytes.len(), true).expect("thumbnail is too large"),
    );
    uri.push_str(&prefix);
    STANDARD.encode_string(bytes, &mut uri);
    Value::String(uri)
}

fn worker_failed() -> ApiError {
    ApiError::new(503, "THUMBNAIL_FAILED", "Thumbnail worker failed")
}

fn resize_8bit(
    decoded: DynamicImage,
    target: (u32, u32),
    cancel: &CancellationToken,
) -> Option<DynamicImage> {
    // Two derivative workers are admitted by the queue. Keep each software
    // resize on its own worker rather than occupying the shared Rayon pool.
    let filter = Filter::Triangle;
    let workers = Workers::Serial;
    let color = decoded.color_space();
    let mut resized = match decoded {
        DynamicImage::ImageLuma8(source) => {
            image_resize::resize::<1, _>(&source, target, filter, workers, cancel)
                .map(DynamicImage::ImageLuma8)
        }
        DynamicImage::ImageLumaA8(source) => {
            image_resize::resize::<2, _>(&source, target, filter, workers, cancel)
                .map(DynamicImage::ImageLumaA8)
        }
        DynamicImage::ImageRgb8(source) => {
            image_resize::resize::<3, _>(&source, target, filter, workers, cancel)
                .map(DynamicImage::ImageRgb8)
        }
        DynamicImage::ImageRgba8(source) => {
            image_resize::resize::<4, _>(&source, target, filter, workers, cancel)
                .map(DynamicImage::ImageRgba8)
        }
        other => return Some(other.resize_exact(target.0, target.1, FilterType::Triangle)),
    }?;
    resized
        .set_color_space(color)
        .expect("existing RGB-compatible buffer color space");
    Some(resized)
}

fn encode(
    path: &Path,
    max_width: u32,
    preserve_alpha: bool,
    cancel: &CancellationToken,
) -> Result<Option<Vec<u8>>> {
    encode_reader(std::io::BufReader::new(fs::File::open(path)?), max_width, preserve_alpha, false, cancel)
}

fn encode_reader(
    stream: impl std::io::BufRead + std::io::Seek,
    maximum: u32,
    preserve_alpha: bool,
    ladder: bool,
    cancel: &CancellationToken,
) -> Result<Option<Vec<u8>>> {
    let reader = ImageReader::new(stream).with_guessed_format()?;
    let mut decoder = match reader.into_decoder() {
        Ok(decoder) => decoder,
        Err(image::ImageError::Unsupported(_)) => return Ok(None),
        Err(error) => return Err(decode_error(error)),
    };
    let (width, height) = decoder.dimensions();
    if width == 0
        || height == 0
        || width > 8192
        || height > 8192
        || u64::from(width) * u64::from(height) > 32 * 1024 * 1024
    {
        return Ok(None);
    }
    // Full ICC/AVIF equivalence belongs to the media migration. Preserve the
    // original fallback instead of publishing a thumbnail with incorrect colors.
    if decoder.icc_profile().map_err(decode_error)?.is_some() {
        return Ok(None);
    }
    let orientation = decoder.orientation().map_err(decode_error)?;
    let mut decoded = DynamicImage::from_decoder(decoder).map_err(decode_error)?;
    decoded.apply_orientation(orientation);
    let (width, height) = if ladder {
        let basis = decoded.width().max(decoded.height());
        let scale = f64::from(basis.min(maximum)) / f64::from(basis);
        (
            ((f64::from(decoded.width()) * scale).round() as u32).max(1),
            ((f64::from(decoded.height()) * scale).round() as u32).max(1),
        )
    } else {
        let width = decoded.width().min(maximum);
        let height = ((f64::from(decoded.height()) * f64::from(width) / f64::from(decoded.width())).round() as u32).max(1);
        (width, height)
    };
    if cancel.is_cancelled() {
        return Ok(None);
    }
    let resized = if width == decoded.width() {
        decoded
    } else {
        let Some(resized) = resize_8bit(decoded, (width, height), cancel) else {
            return Ok(None);
        };
        resized
    };
    if cancel.is_cancelled() {
        return Ok(None);
    }
    let mut bytes = Vec::new();
    if ladder {
        // EXIF orientation has been applied; WebP stores the resized pixels,
        // preserving translucency and never modifying the published original.
        let rgba = resized.into_rgba8();
        WebPEncoder::new_lossless(&mut bytes)
            .encode(&rgba, width, height, image::ExtendedColorType::Rgba8)
            .map_err(decode_error)?;
        return Ok(Some(bytes));
    }
    let rgb = if resized.color().has_alpha() {
        let rgba = resized.into_rgba8();
        if preserve_alpha && rgba.pixels().any(|pixel| pixel[3] != u8::MAX) {
            WebPEncoder::new_lossless(&mut bytes)
                .encode(&rgba, width, height, image::ExtendedColorType::Rgba8)
                .map_err(decode_error)?;
            return Ok(Some(bytes));
        }
        RgbImage::from_fn(width, height, |x, y| {
            let pixel = rgba.get_pixel(x, y);
            let alpha = u16::from(pixel[3]);
            Rgb([pixel[0], pixel[1], pixel[2]]
                .map(|value| ((u16::from(value) * alpha + 127) / 255) as u8))
        })
    } else {
        resized.into_rgb8()
    };
    JpegEncoder::new_with_quality(&mut bytes, 82)
        .encode_image(&rgb)
        .map_err(decode_error)?;
    Ok(Some(bytes))
}

fn decode_error(_: image::ImageError) -> ApiError {
    ApiError::new(422, "MEDIA_INVALID", "Image cannot be decoded")
}
