use axum::{
    body::{Body, Bytes},
    http::{HeaderValue, StatusCode},
    response::{IntoResponse, Response},
};
use huiyu_core::image_resize::{self, Filter, Workers};
use image::{
    ImageDecoder, ImageReader,
    codecs::{jpeg::JpegEncoder, webp::WebPEncoder},
};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs::{self, File, Metadata},
    io::{Cursor, Read, Write},
    num::NonZeroUsize,
    path::{Path, PathBuf},
    sync::{Arc, LazyLock, Mutex, Weak},
};
use tokio::sync::{Mutex as AsyncMutex, OwnedMutexGuard, Semaphore};
use tokio_util::sync::CancellationToken;

const CACHE_BYTES: usize = 24 * 1024 * 1024;
const CACHE_ENTRIES: usize = 256;
const MAX_SOURCE_BYTES: usize = 32 * 1024 * 1024;
const DISK_MAGIC: &[u8; 4] = b"HPRV";

static CACHE: LazyLock<Mutex<Cache>> = LazyLock::new(|| {
    Mutex::new(Cache {
        entries: lru::LruCache::new(NonZeroUsize::new(CACHE_ENTRIES).unwrap()),
        bytes: 0,
    })
});
static FLIGHTS: LazyLock<Mutex<HashMap<String, Weak<AsyncMutex<()>>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static DECODERS: Semaphore = Semaphore::const_new(4);

#[derive(Clone)]
pub(crate) struct Preview {
    pub(crate) bytes: Bytes,
    pub(crate) mime: &'static str,
    width: u32,
}

struct Cache {
    entries: lru::LruCache<String, Preview>,
    bytes: usize,
}

fn get(key: &str) -> Option<Preview> {
    CACHE
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .entries
        .get(key)
        .cloned()
}

fn insert(key: String, preview: Preview) {
    if preview.bytes.len() > CACHE_BYTES {
        return;
    }
    let mut cache = CACHE
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if let Some(old) = cache.entries.pop(&key) {
        cache.bytes -= old.bytes.len();
    }
    while cache.entries.len() >= CACHE_ENTRIES || cache.bytes + preview.bytes.len() > CACHE_BYTES {
        let Some((_, old)) = cache.entries.pop_lru() else {
            break;
        };
        cache.bytes -= old.bytes.len();
    }
    cache.bytes += preview.bytes.len();
    cache.entries.put(key, preview);
}

pub(crate) fn cached(key: String, make: impl FnOnce() -> Option<Preview>) -> Option<Preview> {
    if let Some(preview) = get(&key) {
        return Some(preview);
    }
    let preview = make()?;
    insert(key, preview.clone());
    Some(preview)
}

async fn flight(key: &str) -> OwnedMutexGuard<()> {
    let lock = {
        let mut flights = FLIGHTS
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        flights.retain(|_, lock| lock.strong_count() > 0);
        if let Some(lock) = flights.get(key).and_then(Weak::upgrade) {
            lock
        } else {
            let lock = Arc::new(AsyncMutex::new(()));
            flights.insert(key.into(), Arc::downgrade(&lock));
            lock
        }
    };
    lock.lock_owned().await
}

fn read_disk_cache(dir: &Path, tag: &str) -> Option<Preview> {
    let path = dir.join(format!("{tag}.bin"));
    let meta = fs::metadata(&path).ok()?;
    if !meta.is_file() || meta.len() <= 8 || meta.len() > CACHE_BYTES as u64 {
        return None;
    }
    let raw = fs::read(&path).ok()?;
    if raw.len() <= 8 || &raw[..4] != DISK_MAGIC {
        return None;
    }
    let mime = match raw[4] {
        0 => "image/jpeg",
        1 => "image/webp",
        _ => return None,
    };
    let width = u32::from(u16::from_le_bytes([raw[6], raw[7]]));
    if width == 0 {
        return None;
    }
    Some(Preview {
        bytes: Bytes::copy_from_slice(&raw[8..]),
        mime,
        width,
    })
}

fn write_disk_cache(dir: &Path, tag: &str, preview: &Preview) {
    if preview.bytes.is_empty()
        || preview.bytes.len() > CACHE_BYTES
        || preview.width == 0
        || preview.width > u32::from(u16::MAX)
    {
        return;
    }
    let kind: u8 = match preview.mime {
        "image/jpeg" => 0,
        "image/webp" => 1,
        _ => return,
    };
    if fs::create_dir_all(dir).is_err() {
        return;
    }
    let target = dir.join(format!("{tag}.bin"));
    if let Ok(mut temp) = tempfile::NamedTempFile::new_in(dir) {
        let mut header = [0u8; 8];
        header[..4].copy_from_slice(DISK_MAGIC);
        header[4] = kind;
        header[6..8].copy_from_slice(&(preview.width as u16).to_le_bytes());
        if temp.write_all(&header).is_ok() && temp.write_all(&preview.bytes).is_ok() {
            let _ = temp.persist(&target);
        }
    }
}

pub(crate) fn resize(bytes: &[u8], max_width: u32, webp: bool) -> Option<Preview> {
    let reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .ok()?;
    let mut decoder = reader.into_decoder().ok()?;
    let (width, height) = decoder.dimensions();
    if width == 0
        || height == 0
        || width > 8192
        || height > 8192
        || u64::from(width) * u64::from(height) > 32 * 1024 * 1024
    {
        return None;
    }
    if decoder.icc_profile().ok()?.is_some() {
        return None;
    }
    let orientation = decoder.orientation().ok()?;
    let mut image = image::DynamicImage::from_decoder(decoder).ok()?;
    image.apply_orientation(orientation);
    let target = (image.width() > max_width).then(|| {
        let h = ((u64::from(image.height()) * u64::from(max_width)
            + u64::from(image.width()) / 2)
            / u64::from(image.width()))
        .max(1) as u32;
        (max_width, h)
    });
    let alpha = image.color().has_alpha()
        && image
            .as_rgba8()
            .is_none_or(|rgba| rgba.pixels().any(|pixel| pixel[3] != u8::MAX));
    let cancel = CancellationToken::new();
    let mut encoded = Vec::new();
    let (width, mime) = if webp || alpha {
        let rgba = image.into_rgba8();
        let resized = match target {
            Some(size) => image_resize::resize::<4, _>(
                &rgba,
                size,
                Filter::Triangle,
                Workers::Parallel,
                &cancel,
            )?,
            None => rgba,
        };
        let (w, h) = (resized.width(), resized.height());
        WebPEncoder::new_lossless(&mut encoded)
            .encode(&resized, w, h, image::ExtendedColorType::Rgba8)
            .ok()?;
        (w, "image/webp")
    } else {
        let rgb = image.into_rgb8();
        let resized = match target {
            Some(size) => image_resize::resize::<3, _>(
                &rgb,
                size,
                Filter::Triangle,
                Workers::Parallel,
                &cancel,
            )?,
            None => rgb,
        };
        let w = resized.width();
        JpegEncoder::new_with_quality(&mut encoded, 82)
            .encode_image(&resized)
            .ok()?;
        (w, "image/jpeg")
    };
    Some(Preview {
        bytes: encoded.into(),
        mime,
        width,
    })
}

pub(super) async fn serve(
    file: PathBuf,
    metadata: Metadata,
    width: u32,
    head: bool,
    condition: Option<HeaderValue>,
    immutable: bool,
    cache_dir: Option<PathBuf>,
) -> Response {
    let cache = if immutable {
        "private, max-age=31536000, immutable"
    } else {
        "private, no-cache"
    };
    let length = metadata.len();
    let modified = metadata.modified().ok();
    let created = metadata.created().ok();
    let key = format!("showcase-v2/{file:?}/{length}/{modified:?}/{created:?}/{width}");
    let tag = hex::encode(Sha256::digest(key.as_bytes()));
    let etag = super::validator(&tag, "identity");
    if super::matches_condition(condition.as_ref(), &etag, false) {
        return super::conditional(
            (
                StatusCode::OK,
                [
                    ("cache-control", cache),
                    (
                        "access-control-expose-headers",
                        "ETag, X-Huiyu-Preview-Width",
                    ),
                ],
            )
                .into_response(),
            &tag,
            condition.as_ref(),
        );
    }

    let image = if let Some(image) = get(&key) {
        Some(image)
    } else {
        // Coalesce by source version and width before consuming a decoder.
        let flight = flight(&key).await;
        if let Some(image) = get(&key) {
            Some(image)
        } else {
            let disk_hit = if let Some(dir) = cache_dir.clone() {
                let disk_tag = tag.clone();
                let disk_key = key.clone();
                tokio::task::spawn_blocking(move || {
                    let preview = read_disk_cache(&dir, &disk_tag)?;
                    insert(disk_key, preview.clone());
                    Some(preview)
                })
                .await
                .ok()
                .flatten()
            } else {
                None
            };
            if let Some(image) = disk_hit {
                Some(image)
            } else {
                if length > MAX_SOURCE_BYTES as u64 {
                    return StatusCode::NOT_FOUND.into_response();
                }
                let Ok(permit) = DECODERS.acquire().await else {
                    return StatusCode::SERVICE_UNAVAILABLE.into_response();
                };
                let disk_tag = tag.clone();
                tokio::task::spawn_blocking(move || {
                    let (_permit, _flight) = (permit, flight);
                    cached(key, || {
                        let mut input = File::open(&file).ok()?;
                        let stat = input.metadata().ok()?;
                        if stat.len() != length
                            || stat.modified().ok() != modified
                            || stat.created().ok() != created
                        {
                            return None;
                        }
                        let version = crate::file_identity::Version::of(&input).ok()?;
                        let mut bytes = Vec::with_capacity(length as usize);
                        (&mut input)
                            .take(MAX_SOURCE_BYTES as u64 + 1)
                            .read_to_end(&mut bytes)
                            .ok()?;
                        let current = File::open(file).ok()?;
                        if bytes.len() as u64 != length
                            || crate::file_identity::Version::of(&current).ok()? != version
                        {
                            return None;
                        }
                        let preview = resize(&bytes, width, false)?;
                        if let Some(dir) = cache_dir.as_deref() {
                            write_disk_cache(dir, &disk_tag, &preview);
                        }
                        Some(preview)
                    })
                })
                .await
                .ok()
                .flatten()
            }
        }
    };
    let Some(image) = image else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let length = image.bytes.len();
    let mut response = (
        [
            ("content-type", image.mime),
            ("cache-control", cache),
            (
                "access-control-expose-headers",
                "ETag, X-Huiyu-Preview-Width",
            ),
        ],
        image.bytes,
    )
        .into_response();
    response
        .headers_mut()
        .insert("x-huiyu-preview-width", image.width.into());
    if head {
        *response.body_mut() = Body::empty();
        response
            .headers_mut()
            .insert("content-length", length.into());
    }
    super::conditional(response, &tag, condition.as_ref())
}
