use super::*;
use crate::{config::Config, file_identity, maintenance::fs};
use lru::LruCache;
use serde_json::json;
use std::{
    io::{Read, Write},
    num::NonZeroUsize,
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
};

#[derive(Clone, PartialEq, Eq)]
struct FileStamp {
    identity: file_identity::Identity,
    version: file_identity::Version,
}

static MANIFEST_CACHE: LazyLock<Mutex<Option<(PathBuf, Option<FileStamp>, Arc<Value>)>>> =
    LazyLock::new(|| Mutex::new(None));
static VERIFIED_ASSETS: LazyLock<Mutex<LruCache<PathBuf, (FileStamp, String)>>> =
    LazyLock::new(|| Mutex::new(LruCache::new(NonZeroUsize::new(512).unwrap())));

fn stamp_of(path: &Path) -> Result<Option<FileStamp>> {
    let meta = match std::fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(corrupt()),
    };
    if !meta.is_file() || meta.file_type().is_symlink() {
        return Err(corrupt());
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return Err(corrupt());
        }
    }
    // Bind identity and version to one handle, including changes that restore mtime.
    let file = std::fs::File::open(path).map_err(|_| corrupt())?;
    Ok(Some(FileStamp {
        identity: file_identity::opened(&file).map_err(|_| corrupt())?,
        version: file_identity::Version::of(&file).map_err(|_| corrupt())?,
    }))
}

fn etag_matches(condition: Option<&str>, etag: &str) -> bool {
    condition.is_some_and(|value| {
        value.split(',').any(|part| {
            let part = part.trim();
            part == "*" || part.trim_start_matches("W/") == etag.trim_start_matches("W/")
        })
    })
}
fn disk<T>(value: crate::maintenance::Result<T>) -> Result<T> {
    value.map_err(|_| corrupt())
}
fn id_ok(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 96
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_-".contains(&c))
}
fn revision_ok(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
}
pub(super) fn read(root: &Path) -> Result<Arc<Value>> {
    let file = root.join("manifest.json");
    let current_stamp = stamp_of(&file)?;
    {
        let cache = MANIFEST_CACHE
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some((cached_path, cached_stamp, cached_value)) = cache.as_ref()
            && cached_path == &file
            && cached_stamp == &current_stamp
        {
            return Ok(Arc::clone(cached_value));
        }
    }
    let Some(bytes) = disk(fs::read_limited(&file, true, Some(1024 * 1024)))? else {
        let empty = Arc::new(json!({"ok":true,"version":"0","entries":{}}));
        *MANIFEST_CACHE
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) =
            Some((file, None, Arc::clone(&empty)));
        return Ok(empty);
    };
    let value: Value = serde_json::from_slice(&bytes).map_err(|_| corrupt())?;
    if value["ok"] != true || value["version"].as_str().is_none_or(|v| !revision_ok(v)) {
        return Err(corrupt());
    }
    let entries = value["entries"].as_object().ok_or_else(corrupt)?;
    for (id, entry) in entries {
        if !id_ok(id)
            || entry["revision"].as_str().is_none_or(|v| !revision_ok(v))
            || entry["sourceSha256"] != entry["revision"]
        {
            return Err(corrupt());
        }
        let prefix = format!(
            "/api/character-art/{id}/{}",
            entry["revision"].as_str().unwrap()
        );
        if entry["width"].as_u64().is_none_or(|v| v == 0 || v > 8192)
            || entry["height"].as_u64().is_none_or(|v| v == 0 || v > 8192)
            || !entry["hasTransparency"].is_boolean()
        {
            return Err(corrupt());
        }
        for (key, name) in [
            ("portraitUrl", "portrait.png"),
            ("thumbnailUrl", "thumbnail.png"),
            ("particleUrl", "particles.json"),
        ] {
            if entry[key] != format!("{prefix}/{name}") {
                return Err(corrupt());
            }
        }
        for name in ["portrait.png", "thumbnail.png", "particles.json"] {
            if entry["hashes"][name]
                .as_str()
                .is_none_or(|v| !revision_ok(v))
            {
                return Err(corrupt());
            }
        }
    }
    let value = Arc::new(value);
    // A save can atomically replace the manifest while the previous snapshot
    // is being validated. Never publish old entries under the new file stamp.
    if current_stamp.is_some() && stamp_of(&file)? == current_stamp {
        *MANIFEST_CACHE
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) =
            Some((file, current_stamp, Arc::clone(&value)));
    }
    Ok(value)
}
fn busy() -> ApiError {
    ApiError::new(
        409,
        "CHARACTER_ART_BUSY",
        "另一项头像保存正在执行，请稍后重试",
    )
}
pub(super) fn lock(root: &Path) -> Result<std::fs::File> {
    let path = root.join("write.lock");
    // Never unlink this inode: the OS-held lock is released on process exit.
    // An exclusively opened Windows lock may also block identity inspection.
    fs::safe(&path, false, true).map_err(|_| busy())?;
    crate::file_lock::try_lock(&path).map_err(|error| {
        if error.kind() == std::io::ErrorKind::WouldBlock {
            busy()
        } else {
            corrupt()
        }
    })
}
pub(super) fn save(config: &Config, mut body: Value, cancel: &CancellationToken) -> Result<Value> {
    let started = Instant::now();
    let id = body["id"]
        .as_str()
        .filter(|id| id_ok(id))
        .ok_or_else(|| invalid("角色 ID 无效"))?
        .to_owned();
    if !crate::catalog::Catalog::open(crate::catalog::Options::from_config(config))?
        .character_profile_exists(&id)?
    {
        return Err(invalid("未知角色"));
    }
    let root = config.runtime_root.join("character-art");
    disk(fs::ensure(&root))?;
    let _lock = lock(&root)?;
    let manifest = read(&root)?;
    if body["baseVersion"].as_str().is_none() || body["baseVersion"] != manifest["version"] {
        return Err(ApiError::new(
            409,
            "CHARACTER_ART_CONFLICT",
            "头像已更新，请刷新后重试",
        ));
    }
    let mut manifest = Arc::unwrap_or_clone(manifest);
    if body["reset"] == true {
        if !body["image"].is_null() {
            return Err(invalid("重置不能同时上传图片"));
        }
        drop(body);
        manifest["entries"]
            .as_object_mut()
            .unwrap()
            .remove(id.as_str());
    } else {
        let Some(Value::String(image)) = body.get_mut("image").map(Value::take) else {
            return Err(invalid("缺少图片"));
        };
        drop(body);
        let art = derive::build(&id, image, cancel, started)?;
        let character = root.join(&id);
        disk(fs::ensure(&character))?;
        let directory = character.join(&art.revision);
        let existing = disk(fs::safe(&directory, true, true))?.is_some();
        let staged = if existing {
            None
        } else {
            Some(
                tempfile::Builder::new()
                    .prefix(".staging-")
                    .tempdir_in(&character)?,
            )
        };
        let mut hashes = json!({});
        for (name, bytes) in [
            ("portrait.png", art.portrait),
            ("thumbnail.png", art.thumbnail),
            ("particles.json", art.particles),
        ] {
            if let Some(staged) = &staged {
                let mut out = std::fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(staged.path().join(name))?;
                out.write_all(&bytes)?;
                out.sync_all()?;
            } else {
                let target = directory.join(name);
                let matches = disk(fs::with_file(&target, false, |file, _| {
                    let mut remaining = bytes.as_ref();
                    let mut matches = true;
                    let mut buffer = [0_u8; 64 * 1024];
                    // Finish reading so I/O and identity errors precede mismatch.
                    loop {
                        let count = match file.read(&mut buffer) {
                            Ok(0) => break,
                            Ok(count) => count,
                            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                            Err(error) => return Err(error.into()),
                        };
                        matches &= remaining.starts_with(&buffer[..count]);
                        remaining = remaining.get(count..).unwrap_or(&[]);
                    }
                    Ok(matches && remaining.is_empty())
                }))?
                .unwrap_or(false);
                if !matches {
                    if name == "particles.json"
                        && disk(fs::read_limited(&target, false, Some(16 * 1024 * 1024)))?
                            .is_some_and(|old| derive::particles_need_upgrade(&old))
                    {
                        atomic_replace_file(&target, &bytes)?;
                    } else {
                        return Err(corrupt());
                    }
                }
            }
            hashes[name] = derive::hash(&bytes).into();
            check(cancel, started)?;
        }
        if let Some(staged) = staged {
            disk(fs::safe(&directory, true, true))?;
            std::fs::rename(staged.path(), &directory)?;
            disk(fs::sync(&character))?;
        }
        let prefix = format!("/api/character-art/{id}/{}", art.revision);
        manifest["entries"][id.as_str()] = json!({"revision":art.revision,"sourceSha256":art.revision,"portraitUrl":format!("{prefix}/portrait.png"),"thumbnailUrl":format!("{prefix}/thumbnail.png"),"particleUrl":format!("{prefix}/particles.json"),"width":art.width,"height":art.height,"hasTransparency":art.transparent,"hashes":hashes});
    }
    check(cancel, started)?;
    // A fresh revision token prevents ABA after reset/re-upload of the same image.
    manifest["version"] = derive::hash(uuid::Uuid::new_v4().as_bytes()).into();
    disk(fs::write_json(&root.join("manifest.json"), &manifest))?;
    Ok(manifest)
}
fn atomic_replace_file(path: &Path, bytes: &[u8]) -> Result<()> {
    let parent = path.parent().ok_or_else(corrupt)?;
    let mut temp = tempfile::Builder::new()
        .prefix(".particles-")
        .tempfile_in(parent)?;
    temp.write_all(bytes)?;
    temp.as_file().sync_all()?;
    temp.persist(path).map_err(|_| corrupt())?;
    disk(fs::sync(parent))?;
    Ok(())
}

/// Lazily upgrade pre-v2 custom particle clouds (4-bit bins, no feathering) from the stored
/// portrait.png so existing custom portraits immediately match built-in k-means + feathered quality.
fn upgrade_particles_in_place(root: &Path, id: &str, revision: &str) -> Result<Option<(Vec<u8>, String)>> {
    let Ok(_lock) = lock(root) else {
        return Ok(None);
    };
    let manifest = read(root)?;
    let Some(entry) = manifest["entries"].get(id) else {
        return Ok(None);
    };
    if entry["revision"] != revision {
        return Ok(None);
    }
    let directory = root.join(id).join(revision);
    let particles_path = directory.join("particles.json");
    let current_particles =
        disk(fs::read_limited(&particles_path, false, Some(16 * 1024 * 1024)))?
            .ok_or_else(corrupt)?;
    let expected_particles_hash = entry["hashes"]["particles.json"]
        .as_str()
        .ok_or_else(corrupt)?;
    if derive::hash(&current_particles) != expected_particles_hash {
        return Err(corrupt());
    }
    if !derive::particles_need_upgrade(&current_particles) {
        return Ok(Some((
            current_particles,
            format!("W/\"{expected_particles_hash}\""),
        )));
    }
    let portrait_path = directory.join("portrait.png");
    let portrait_bytes =
        disk(fs::read_limited(&portrait_path, false, Some(140 * 1024 * 1024)))?
            .ok_or_else(corrupt)?;
    let expected_portrait_hash = entry["hashes"]["portrait.png"]
        .as_str()
        .ok_or_else(corrupt)?;
    if derive::hash(&portrait_bytes) != expected_portrait_hash {
        return Err(corrupt());
    }
    let image = image::load_from_memory_with_format(&portrait_bytes, image::ImageFormat::Png)
        .map_err(|_| corrupt())?;
    let upgraded = derive::build_particles(id, revision, &image, None, None)?;
    let new_hash = derive::hash(&upgraded);
    atomic_replace_file(&particles_path, &upgraded)?;
    let mut manifest = Arc::unwrap_or_clone(manifest);
    manifest["entries"][id]["hashes"]["particles.json"] = new_hash.clone().into();
    manifest["version"] = derive::hash(uuid::Uuid::new_v4().as_bytes()).into();
    disk(fs::write_json(&root.join("manifest.json"), &manifest))?;
    if let Some(post_stamp) = stamp_of(&particles_path)? {
        VERIFIED_ASSETS
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .put(particles_path, (post_stamp, new_hash.clone()));
    }
    Ok(Some((upgraded.to_vec(), format!("W/\"{new_hash}\""))))
}

pub(super) enum AssetResponse {
    NotModified { etag: String },
    Body { bytes: Vec<u8>, mime: &'static str, etag: String },
}

pub(super) fn asset_conditional(
    root: &Path,
    id: &str,
    revision: &str,
    file: &str,
    if_none_match: Option<&str>,
) -> Result<AssetResponse> {
    let shelf = file == "shelf.webp";
    let file = if shelf { "thumbnail.png" } else { file };
    if !id_ok(id)
        || !revision_ok(revision)
        || !["portrait.png", "thumbnail.png", "particles.json"].contains(&file)
    {
        return Err(ApiError::new(404, "NOT_FOUND", "头像资源不存在"));
    }
    let manifest = read(root)?;
    let entry = &manifest["entries"][id];
    if entry["revision"] != revision {
        return Err(ApiError::new(404, "NOT_FOUND", "头像资源已更新"));
    }
    let expected_hash = entry["hashes"][file].as_str().ok_or_else(corrupt)?;
    let etag = format!("W/\"{expected_hash}\"");
    let path = root.join(id).join(revision).join(file);
    let current_stamp = stamp_of(&path)?.ok_or_else(corrupt)?;
    let verified_hit = {
        let mut cache = VERIFIED_ASSETS
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        cache
            .get(&path)
            .is_some_and(|(stamp, hash)| stamp == &current_stamp && hash == expected_hash)
    };
    if verified_hit {
        if etag_matches(if_none_match, &etag) {
            return Ok(AssetResponse::NotModified { etag });
        }
        if shelf {
            let key = format!("character-shelf/{expected_hash}");
            if let Some(image) = crate::static_files::preview::cached(key, || None) {
                return Ok(AssetResponse::Body {
                    bytes: image.bytes.to_vec(),
                    mime: image.mime,
                    etag,
                });
            }
        }
    }
    let bytes =
        disk(fs::read_limited(&path, false, Some(140 * 1024 * 1024)))?.ok_or_else(corrupt)?;
    if expected_hash != derive::hash(&bytes) {
        return Err(corrupt());
    }
    if file == "particles.json" && derive::particles_need_upgrade(&bytes) {
        if let Some((upgraded_bytes, upgraded_etag)) = upgrade_particles_in_place(root, id, revision)? {
            if etag_matches(if_none_match, &upgraded_etag) {
                return Ok(AssetResponse::NotModified { etag: upgraded_etag });
            }
            return Ok(AssetResponse::Body {
                bytes: upgraded_bytes,
                mime: "application/json",
                etag: upgraded_etag,
            });
        }
    } else if let Some(post_stamp) = stamp_of(&path)?
        && post_stamp == current_stamp
    {
        VERIFIED_ASSETS
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .put(path, (post_stamp, expected_hash.to_owned()));
    }
    if etag_matches(if_none_match, &etag) {
        return Ok(AssetResponse::NotModified { etag });
    }
    if shelf {
        let key = format!("character-shelf/{expected_hash}");
        let image = crate::static_files::preview::cached(key, || {
            crate::static_files::preview::resize(&bytes, 288, true)
        });
        if let Some(image) = image {
            return Ok(AssetResponse::Body {
                bytes: image.bytes.to_vec(),
                mime: image.mime,
                etag,
            });
        }
    }
    Ok(AssetResponse::Body {
        bytes,
        mime: if file == "particles.json" {
            "application/json"
        } else {
            "image/png"
        },
        etag,
    })
}
