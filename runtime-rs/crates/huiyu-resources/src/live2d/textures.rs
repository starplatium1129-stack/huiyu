use super::{Live2dService, catalog, manifest};
use crate::error::{ApiError, Result};
use axum::body::Bytes;
use huiyu_core::image_resize::{self, Filter, Workers};
use image::{
    DynamicImage, ExtendedColorType, ImageDecoder, ImageReader, RgbaImage,
    codecs::webp::WebPEncoder,
};
use rayon::prelude::*;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, VecDeque},
    fs::{self, File},
    io::{BufReader, Write},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::{Duration, UNIX_EPOCH},
};
use tokio::sync::{Notify, Semaphore};
use tokio_util::sync::CancellationToken;

const MAX_ATLAS_PIXELS: u64 = 268_402_689;

fn encode_atlas_rust(
    path: &Path,
    scale: i32,
    cancel: &CancellationToken,
) -> std::result::Result<Bytes, String> {
    if ![2, 4].contains(&scale) {
        return Err("Invalid texture scale".into());
    }
    if cancel.is_cancelled() {
        return Err("Texture request cancelled".into());
    }
    let file = File::open(path).map_err(|error| format!("Cannot open Live2D texture: {error}"))?;
    let reader = ImageReader::new(BufReader::new(file))
        .with_guessed_format()
        .map_err(|error| format!("Cannot detect Live2D texture format: {error}"))?;
    let decoder = reader
        .into_decoder()
        .map_err(|error| format!("Cannot decode Live2D texture: {error}"))?;
    let (width, height) = decoder.dimensions();
    if width < 1 || height < 1 || u64::from(width) * u64::from(height) > MAX_ATLAS_PIXELS {
        return Err("Invalid atlas dimensions".into());
    }
    let decoded = DynamicImage::from_decoder(decoder)
        .map_err(|error| format!("Cannot decode Live2D texture pixels: {error}"))?;
    if cancel.is_cancelled() {
        return Err("Texture request cancelled".into());
    }
    let target_w = (width / scale as u32).max(1);
    let target_h = (height / scale as u32).max(1);
    let has_alpha = decoded.color().has_alpha();
    let mut output = Vec::new();
    if has_alpha {
        let mut rgba = decoded.into_rgba8();
        let resized = if (target_w, target_h) == (width, height) {
            rgba
        } else {
            // Premultiply alpha before filtering to avoid dark/light fringes around Live2D edges.
            rgba.as_mut()
                .par_chunks_exact_mut(4)
                .for_each(|pixel| {
                    let a = u16::from(pixel[3]);
                    if a == 0 {
                        pixel[0] = 0;
                        pixel[1] = 0;
                        pixel[2] = 0;
                    } else if a < 255 {
                        for channel in &mut pixel[..3] {
                            *channel = ((u16::from(*channel) * a + 127) / 255) as u8;
                        }
                    }
                });
            let mut down = image_resize::resize::<4, _>(
                &rgba,
                (target_w, target_h),
                Filter::Triangle,
                Workers::Parallel,
                cancel,
            )
            .ok_or_else(|| "Texture request cancelled".to_owned())?;
            down.as_mut()
                .par_chunks_exact_mut(4)
                .for_each(|pixel| {
                    let a = u16::from(pixel[3]);
                    if a > 0 && a < 255 {
                        for channel in &mut pixel[..3] {
                            *channel = (((u16::from(*channel) * 255) + a / 2) / a).min(255) as u8;
                        }
                    }
                });
            down
        };
        if cancel.is_cancelled() {
            return Err("Texture request cancelled".into());
        }
        encode_webp_rgba(&resized, &mut output)?;
    } else {
        let rgb = decoded.into_rgb8();
        let resized = if (target_w, target_h) == (width, height) {
            rgb
        } else {
            image_resize::resize::<3, _>(
                &rgb,
                (target_w, target_h),
                Filter::Triangle,
                Workers::Parallel,
                cancel,
            )
            .ok_or_else(|| "Texture request cancelled".to_owned())?
        };
        if cancel.is_cancelled() {
            return Err("Texture request cancelled".into());
        }
        WebPEncoder::new_lossless(&mut output)
            .encode(
                resized.as_raw(),
                resized.width(),
                resized.height(),
                ExtendedColorType::Rgb8,
            )
            .map_err(|error| format!("Cannot encode Live2D WebP texture: {error}"))?;
    }
    Ok(Bytes::from(output))
}

fn encode_webp_rgba(image: &RgbaImage, output: &mut Vec<u8>) -> std::result::Result<(), String> {
    WebPEncoder::new_lossless(output)
        .encode(
            image.as_raw(),
            image.width(),
            image.height(),
            ExtendedColorType::Rgba8,
        )
        .map_err(|error| format!("Cannot encode Live2D WebP texture: {error}"))
}

#[derive(Clone)]
pub(super) struct Entry {
    pub bytes: Bytes,
    pub etag: String,
}
#[derive(Clone, Hash, PartialEq, Eq)]
struct Key {
    path: PathBuf,
    size: u64,
    modified: Option<std::time::SystemTime>,
    scale: i32,
}
struct Flight {
    done: Notify,
    result: Mutex<Option<std::result::Result<Entry, String>>>,
    listeners: AtomicUsize,
    cancel: CancellationToken,
}
struct Listener(Arc<Flight>);
impl Drop for Listener {
    fn drop(&mut self) {
        if self.0.listeners.fetch_sub(1, Ordering::AcqRel) == 1 {
            self.0.cancel.cancel();
        }
    }
}
#[derive(Default)]
struct Cache {
    entries: VecDeque<(Key, Entry)>,
    bytes: usize,
    pending: HashMap<Key, Arc<Flight>>,
}
fn disk_cache_path(root: &Path, key: &Key) -> PathBuf {
    let mut hasher = Sha256::new();
    hasher.update(b"live2d-atlas-v1\0");
    hasher.update(key.path.as_os_str().as_encoded_bytes());
    hasher.update(b"\0");
    hasher.update(key.size.to_le_bytes());
    let modified_ns = key
        .modified
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0u128, |d| d.as_nanos());
    hasher.update(modified_ns.to_le_bytes());
    hasher.update(key.scale.to_le_bytes());
    let digest = hex::encode(hasher.finalize());
    root.join(format!("{digest}.webp"))
}

fn read_disk_cache(path: &Path) -> Option<Bytes> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > 32 * 1024 * 1024 {
        return None;
    }
    fs::read(path).ok().map(Bytes::from)
}

fn write_disk_cache(root: &Path, target: &Path, bytes: &[u8]) {
    if bytes.is_empty() || bytes.len() > 32 * 1024 * 1024 {
        return;
    }
    if fs::create_dir_all(root).is_err() {
        return;
    }
    if let Ok(mut temp) = tempfile::NamedTempFile::new_in(root)
        && temp.write_all(bytes).is_ok()
    {
        let _ = temp.persist(target);
    }
}

pub(super) struct Textures {
    cache: Mutex<Cache>,
    decode: Arc<Semaphore>,
    disk_cache_dir: Option<PathBuf>,
}
impl Textures {
    pub(super) fn new(disk_cache_dir: Option<PathBuf>) -> Self {
        let permits = std::thread::available_parallelism().map_or(2, |n| n.get().clamp(2, 4));
        Self {
            cache: Mutex::new(Cache::default()),
            decode: Arc::new(Semaphore::new(permits)),
            disk_cache_dir,
        }
    }
}
impl Default for Textures {
    fn default() -> Self {
        Self::new(None)
    }
}
fn scale(quality: &str) -> Result<i32> {
    match quality {
        "standard" => Ok(2),
        "compact" => Ok(4),
        _ => Err(manifest::invalid("Invalid Live2D quality")),
    }
}
fn selected<'a>(
    snapshot: &'a catalog::Snapshot,
    character: &str,
) -> Result<(&'a catalog::Model, Value)> {
    let model = snapshot
        .models
        .iter()
        .find(|model| model.id == character)
        .ok_or_else(|| manifest::invalid("Unknown Live2D model"))?;
    let name = model
        .receipt
        .as_ref()
        .and_then(|receipt| receipt["manifest"].as_str())
        .map(str::to_owned)
        .unwrap_or_else(|| format!("{character}.model3.json"));
    let document = manifest::read_json(&manifest::model_file(&model.directory, &name)?)?;
    Ok((model, document))
}
pub(super) fn projected(
    snapshot: &catalog::Snapshot,
    character: &str,
    quality: &str,
) -> Result<Value> {
    scale(quality)?;
    let (model, mut document) = selected(snapshot, character)?;
    let modern = manifest::format(&document)? == "cubism3";
    let textures = if modern {
        &document["FileReferences"]["Textures"]
    } else {
        &document["textures"]
    };
    let texture_count = textures.as_array().map(Vec::len);
    let base = if model.receipt.is_some() {
        "/api/live2d-local/"
    } else {
        "/assets/live2d-current/"
    };
    manifest::map_references(&mut document, |reference| {
        manifest::model_file(&model.directory, reference)?;
        let mut url = url::Url::parse(&format!("http://localhost{base}{character}/")).unwrap();
        {
            let mut path = url.path_segments_mut().unwrap();
            path.pop_if_empty();
            for part in reference.replace('\\', "/").split('/') {
                path.push(part);
            }
        }
        Ok(url.path().into())
    })?;
    let urls = Value::Array(
        (0..texture_count.ok_or_else(|| manifest::invalid("Invalid textures"))?)
            .map(|index| {
                Value::String(format!(
                    "/api/live2d-texture/{character}/{quality}/{index}.webp"
                ))
            })
            .collect(),
    );
    if modern {
        document["FileReferences"]["Textures"] = urls;
    } else {
        document["textures"] = urls;
    }
    Ok(document)
}
impl Textures {
    pub async fn get(
        self: &Arc<Self>,
        service: &Live2dService,
        character: String,
        quality: String,
        index: usize,
    ) -> Result<Entry> {
        let scale = scale(&quality)?;
        let snapshot = service.snapshot().await?;
        let key = service
            .run(move |_service, _cancel| {
                let (model, document) = selected(&snapshot, &character)?;
                let textures = if manifest::format(&document)? == "cubism3" {
                    &document["FileReferences"]["Textures"]
                } else {
                    &document["textures"]
                };
                let reference = textures[index]
                    .as_str()
                    .ok_or_else(|| manifest::invalid("Invalid texture index"))?;
                let path = manifest::model_file(&model.directory, reference)?;
                let meta = std::fs::metadata(&path)?;
                Ok(Key {
                    path,
                    size: meta.len(),
                    modified: meta.modified().ok(),
                    scale,
                })
            })
            .await?;
        let (flight, start) = {
            let mut cache = self.cache.lock().unwrap();
            if let Some(index) = cache
                .entries
                .iter()
                .position(|(candidate, _)| candidate == &key)
            {
                let entry = cache.entries.remove(index).unwrap();
                let result = entry.1.clone();
                cache.entries.push_back(entry);
                return Ok(result);
            }
            if let Some(flight) = cache.pending.get(&key).filter(|flight| {
                !flight.cancel.is_cancelled()
                    && flight
                        .listeners
                        .fetch_update(Ordering::AcqRel, Ordering::Acquire, |count| {
                            if count > 0 {
                                count.checked_add(1)
                            } else {
                                None
                            }
                        })
                        .is_ok()
            }) {
                (flight.clone(), false)
            } else {
                let flight = Arc::new(Flight {
                    done: Notify::new(),
                    result: Mutex::new(None),
                    listeners: AtomicUsize::new(1),
                    cancel: service.shutdown.child_token(),
                });
                cache.pending.insert(key.clone(), flight.clone());
                (flight, true)
            }
        };
        let _listener = Listener(flight.clone());
        if start {
            let owned = self.clone();
            let work = flight.clone();
            let library = service.native_library.clone();
            let disk_dir = self.disk_cache_dir.clone();
            let key_for_work = key.clone();
            tokio::spawn(async move {
                let result=async{
                    if let Some(root) = disk_dir.as_ref() {
                        let cache_path = disk_cache_path(root, &key_for_work);
                        let disk_hit = tokio::task::spawn_blocking(move || {
                            read_disk_cache(&cache_path).map(|bytes| Entry {
                                etag: format!("\"{:x}\"", Sha256::digest(&bytes)),
                                bytes,
                            })
                        })
                        .await
                        .ok()
                        .flatten();
                        if let Some(entry) = disk_hit {
                            return Ok(entry);
                        }
                    }
                    let permit=tokio::select!{permit=owned.decode.clone().acquire_owned()=>permit.map_err(|_|"Texture decoder closed")?,_=work.cancel.cancelled()=>return Err("Texture request cancelled".into())};
                    let path=key_for_work.path.clone();let cancel=work.cancel.clone();let scale=key_for_work.scale;
                    tokio::task::spawn_blocking(move || {
                        let _permit = permit;
                        let bytes = if library.is_file() {
                            crate::native_images::atlas(&path, &library, scale, &cancel)
                        } else {
                            encode_atlas_rust(&path, scale, &cancel)
                        };
                        bytes.map(|bytes| {
                            if let Some(root) = disk_dir.as_ref() {
                                let cache_path = disk_cache_path(root, &key_for_work);
                                write_disk_cache(root, &cache_path, &bytes);
                            }
                            Entry {
                                etag: format!("\"{:x}\"", Sha256::digest(&bytes)),
                                bytes,
                            }
                        })
                    })
                    .await
                    .map_err(|_| "Texture decoder failed".to_owned())?
                }.await;
                let mut cache = owned.cache.lock().unwrap();
                if let Ok(entry) = &result
                    && entry.bytes.len() <= 32 * 1024 * 1024
                    && !work.cancel.is_cancelled()
                {
                    cache.bytes += entry.bytes.len();
                    cache.entries.push_back((key.clone(), entry.clone()));
                    while cache.bytes > 32 * 1024 * 1024 {
                        let (_, evicted) = cache.entries.pop_front().unwrap();
                        cache.bytes -= evicted.bytes.len();
                    }
                }
                if cache
                    .pending
                    .get(&key)
                    .is_some_and(|entry| Arc::ptr_eq(entry, &work))
                {
                    cache.pending.remove(&key);
                }
                *work.result.lock().unwrap() = Some(result);
                work.done.notify_waiters();
            });
        }
        let waiting = async {
            loop {
                let notified = flight.done.notified();
                if let Some(result) = flight.result.lock().unwrap().as_ref() {
                    return result
                        .clone()
                        .map_err(|error| ApiError::new(422, "LIVE2D_TEXTURE_FAILED", error));
                }
                notified.await;
            }
        };
        tokio::select! {
            result=tokio::time::timeout(Duration::from_secs(60),waiting)=>result.map_err(|_|ApiError::new(504,"LIVE2D_TIMEOUT","Texture preparation timed out"))?,
            _=service.shutdown.cancelled()=>Err(ApiError::new(503,"LIVE2D_CLOSED","Live2D service closed")),
        }
    }
}
