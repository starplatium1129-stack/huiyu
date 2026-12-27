use super::{Result, check_cancel, io, unavailable};
use axum::body::Bytes;
use lru::LruCache;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    num::NonZeroUsize,
    path::Path,
    sync::Mutex,
    time::UNIX_EPOCH,
};
use tokio_util::sync::CancellationToken;

const PROFILE_CACHE_CAPACITY: usize = 128;

#[derive(Clone)]
pub(super) struct CachedPayload {
    pub(super) bytes: Bytes,
    pub(super) etag: String,
}

impl CachedPayload {
    pub(super) fn from_value(value: &Value) -> Result<Self> {
        let bytes = Bytes::from(serde_json::to_vec(value).map_err(|_| unavailable())?);
        let etag = format!("\"{}\"", &io::digest(&bytes)[..32]);
        Ok(Self { bytes, etag })
    }
}

struct CachedManifest {
    stamp: io::FileStamp,
    character_ids: HashSet<String>,
    view_order: Vec<String>,
}

#[derive(Clone, PartialEq, Eq)]
enum ViewFingerprint {
    FallbackFile(io::FileStamp),
    ShardDir {
        dir_hash: [u8; 32],
        manifest_stamp: io::FileStamp,
    },
    BundledSeed([u8; 32]),
}

struct ShardCacheInner {
    manifest: Option<CachedManifest>,
    profiles: LruCache<String, (io::FileStamp, CachedPayload)>,
    bundled_manifest: Option<((u64, u128), HashSet<String>)>,
    bundled_profiles: LruCache<String, ((u64, u128), CachedPayload)>,
    view: Option<(ViewFingerprint, CachedPayload)>,
}

pub(super) struct ShardCache(Mutex<ShardCacheInner>);

impl Default for ShardCache {
    fn default() -> Self {
        Self(Mutex::new(ShardCacheInner {
            manifest: None,
            profiles: LruCache::new(NonZeroUsize::new(PROFILE_CACHE_CAPACITY).unwrap()),
            bundled_manifest: None,
            bundled_profiles: LruCache::new(NonZeroUsize::new(PROFILE_CACHE_CAPACITY).unwrap()),
            view: None,
        }))
    }
}

fn dir_fingerprint(directory: &Path, cancel: &CancellationToken) -> Result<[u8; 32]> {
    check_cancel(cancel)?;
    let mut entries = Vec::new();
    for entry in std::fs::read_dir(directory).map_err(|_| unavailable())? {
        check_cancel(cancel)?;
        let entry = entry.map_err(|_| unavailable())?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        if !name.ends_with(".json") {
            continue;
        }
        let file_type = entry.file_type().map_err(|_| unavailable())?;
        if file_type.is_symlink() || !file_type.is_file() {
            return Err(unavailable());
        }
        let meta = entry.metadata().map_err(|_| unavailable())?;
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if meta.file_attributes() & 0x400 != 0 {
                return Err(unavailable());
            }
        }
        let modified = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| (d.as_secs(), d.subsec_nanos()))
            .unwrap_or((0, 0));
        entries.push((name.to_owned(), meta.len(), modified));
    }
    entries.sort_unstable_by(|a, b| a.0.cmp(&b.0));
    let mut hash = Sha256::new();
    for (name, len, (secs, nanos)) in entries {
        hash.update(name.as_bytes());
        hash.update([0]);
        hash.update(len.to_le_bytes());
        hash.update(secs.to_le_bytes());
        hash.update(nanos.to_le_bytes());
    }
    Ok(hash.finalize().into())
}

fn source_id(id: &str) -> bool {
    !id.is_empty()
        && id
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_')
        && !["con", "prn", "aux", "nul"].contains(&id)
        && !((id.starts_with("com") || id.starts_with("lpt"))
            && id.len() == 4
            && matches!(id.as_bytes()[3], b'1'..=b'9'))
}

struct Ids<'a> {
    ordered: Vec<&'a str>,
    members: HashSet<&'a str>,
}

fn ids(value: &Value) -> Result<Ids<'_>> {
    let array = value.as_array().ok_or_else(unavailable)?;
    let mut seen = HashSet::new();
    let ordered = array
        .iter()
        .map(|v| {
            let id = v.as_str().ok_or_else(unavailable)?;
            if !source_id(id) || !seen.insert(id) {
                return Err(unavailable());
            }
            Ok(id)
        })
        .collect::<Result<Vec<_>>>()?;
    Ok(Ids {
        ordered,
        members: seen,
    })
}

fn manifest_in_checked_dir(directory: &Path, cancel: &CancellationToken) -> Result<Value> {
    let value = io::json_in_checked_dir(&directory.join("manifest.json"), cancel)?;
    if value["version"] != 1
        || !value["standards"].is_object()
        || value["standards"].get("characters").is_some()
        || !value["standards"]["perspectives"].is_array()
    {
        return Err(unavailable());
    }
    let characters = ids(&value["characterIds"])?;
    let order = ids(&value["viewOrder"])?;
    if characters.ordered.len() != order.ordered.len()
        || order
            .members
            .iter()
            .any(|id| !characters.members.contains(id))
    {
        return Err(unavailable());
    }
    Ok(value)
}

fn shard_in_checked_dir(directory: &Path, id: &str, cancel: &CancellationToken) -> Result<Value> {
    let value = io::json_in_checked_dir(&directory.join(format!("{id}.json")), cancel)?;
    if value["standard"]["id"] != id
        || value["view"]["characterId"] != id
        || !value["standard"]["outfits"].is_array()
        || !value["view"]["outfits"].is_array()
    {
        return Err(unavailable());
    }
    Ok(value)
}

impl ShardCache {
    fn ensure_manifest(
        &self,
        directory: &Path,
        cancel: &CancellationToken,
    ) -> Result<(io::FileStamp, bool, Option<Vec<String>>)> {
        let manifest_path = directory.join("manifest.json");
        let stamp = io::file_stamp_in_checked_dir(&manifest_path)?;
        {
            let guard = self
                .0
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some(cached) = &guard.manifest
                && cached.stamp == stamp
            {
                return Ok((stamp, true, None));
            }
        }
        let value = manifest_in_checked_dir(directory, cancel)?;
        let character_ids: HashSet<String> = ids(&value["characterIds"])?
            .ordered
            .into_iter()
            .map(str::to_owned)
            .collect();
        let view_order: Vec<String> = ids(&value["viewOrder"])?
            .ordered
            .into_iter()
            .map(str::to_owned)
            .collect();
        let mut guard = self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        guard.manifest = Some(CachedManifest {
            stamp,
            character_ids,
            view_order: view_order.clone(),
        });
        Ok((stamp, false, Some(view_order)))
    }

    pub(super) fn profile(
        &self,
        root: &Path,
        id: &str,
        cancel: &CancellationToken,
    ) -> Result<Option<CachedPayload>> {
        check_cancel(cancel)?;
        let directory = root.join("data/references");
        if directory
            .join("manifest.json")
            .try_exists()
            .map_err(|_| unavailable())?
        {
            io::no_links(&directory)?;
            let _ = self.ensure_manifest(&directory, cancel)?;
            let present = {
                let guard = self
                    .0
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                guard
                    .manifest
                    .as_ref()
                    .is_some_and(|manifest| manifest.character_ids.contains(id))
            };
            if !present {
                return Ok(None);
            }
            let shard_path = directory.join(format!("{id}.json"));
            let stamp = io::file_stamp_in_checked_dir(&shard_path)?;
            {
                let mut guard = self
                    .0
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                if let Some((cached_stamp, payload)) = guard.profiles.get(id)
                    && *cached_stamp == stamp
                {
                    return Ok(Some(payload.clone()));
                }
            }
            // The authoritative per-character shard is read lazily; no aggregate is
            // written and unrelated character profiles are not parsed for this request.
            let view = shard_in_checked_dir(&directory, id, cancel)?["view"].take();
            let payload = CachedPayload::from_value(&view)?;
            self.0
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .profiles
                .put(id.to_owned(), (stamp, payload.clone()));
            return Ok(Some(payload));
        }
        if let Some((_, seed_stamp)) = crate::bundled_json::seed_file_stamp(root) {
            let cached_membership = {
                let guard = self
                    .0
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                guard
                    .bundled_manifest
                    .as_ref()
                    .filter(|(stamp, _)| *stamp == seed_stamp)
                    .map(|(_, members)| members.contains(id))
            };
            let present = match cached_membership {
                Some(present) => Some(present),
                None => match crate::bundled_json::read_raw(root, "data/references/manifest.json") {
                    Some(manifest_bytes) => {
                        let manifest: Value =
                            serde_json::from_slice(&manifest_bytes).map_err(|_| unavailable())?;
                        let members: HashSet<String> = ids(&manifest["characterIds"])?
                            .members
                            .into_iter()
                            .map(str::to_owned)
                            .collect();
                        let present = members.contains(id);
                        self.0
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner)
                            .bundled_manifest = Some((seed_stamp, members));
                        Some(present)
                    }
                    None => None,
                },
            };
            if let Some(present) = present {
                if !present {
                    return Ok(None);
                }
                {
                    let mut guard = self
                        .0
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    if let Some((cached_stamp, payload)) = guard.bundled_profiles.get(id)
                        && *cached_stamp == seed_stamp
                    {
                        return Ok(Some(payload.clone()));
                    }
                }
                let shard_key = format!("data/references/{id}.json");
                let shard_bytes =
                    crate::bundled_json::read_raw(root, &shard_key).ok_or_else(unavailable)?;
                let mut shard: Value =
                    serde_json::from_slice(&shard_bytes).map_err(|_| unavailable())?;
                if !shard["view"].is_object() {
                    return Err(unavailable());
                }
                let payload = CachedPayload::from_value(&shard["view"].take())?;
                self.0
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .bundled_profiles
                    .put(id.to_owned(), (seed_stamp, payload.clone()));
                return Ok(Some(payload));
            }
        }
        let mut view = io::json(&root.join("data/character-reference-view.json"), cancel)?;
        let Some(profile) = view
            .as_object_mut()
            .ok_or_else(unavailable)?
            .remove(id)
            .filter(|value| !value.is_null() && value != &Value::Bool(false))
        else {
            return Ok(None);
        };
        Ok(Some(CachedPayload::from_value(&profile)?))
    }

    pub(super) fn view(
        &self,
        root: &Path,
        cancel: &CancellationToken,
    ) -> Result<CachedPayload> {
        check_cancel(cancel)?;
        let directory = root.join("data/references");
        if !directory
            .join("manifest.json")
            .try_exists()
            .map_err(|_| unavailable())?
        {
            if let Some(entries) = crate::bundled_json::list_prefix(root, "data/references/") {
                let mut hash = Sha256::new();
                for (entry_path, sha) in &entries {
                    hash.update(entry_path.as_bytes());
                    hash.update([0]);
                    hash.update(sha.as_bytes());
                    hash.update([0]);
                }
                let fingerprint = ViewFingerprint::BundledSeed(hash.finalize().into());
                {
                    let guard = self
                        .0
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    if let Some((cached_fp, payload)) = &guard.view
                        && *cached_fp == fingerprint
                    {
                        return Ok(payload.clone());
                    }
                }
                let manifest_bytes =
                    crate::bundled_json::read_raw(root, "data/references/manifest.json")
                        .ok_or_else(unavailable)?;
                let manifest: Value =
                    serde_json::from_slice(&manifest_bytes).map_err(|_| unavailable())?;
                let view_order: Vec<String> = ids(&manifest["viewOrder"])?
                    .ordered
                    .into_iter()
                    .map(str::to_owned)
                    .collect();
                let mut profiles = Map::with_capacity(view_order.len());
                for id in &view_order {
                    check_cancel(cancel)?;
                    let shard_bytes = crate::bundled_json::read_raw(
                        root,
                        &format!("data/references/{id}.json"),
                    )
                    .ok_or_else(unavailable)?;
                    let mut shard: Value =
                        serde_json::from_slice(&shard_bytes).map_err(|_| unavailable())?;
                    if !shard["view"].is_object() {
                        return Err(unavailable());
                    }
                    profiles.insert(id.clone(), shard["view"].take());
                }
                let payload = CachedPayload::from_value(&Value::Object(profiles))?;
                self.0
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .view = Some((fingerprint, payload.clone()));
                return Ok(payload);
            }
            let path = root.join("data/character-reference-view.json");
            io::no_links(&path)?;
            let stamp = io::file_stamp_in_checked_dir(&path)?;
            let fingerprint = ViewFingerprint::FallbackFile(stamp);
            {
                let guard = self
                    .0
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                if let Some((cached_fp, payload)) = &guard.view
                    && *cached_fp == fingerprint
                {
                    return Ok(payload.clone());
                }
            }
            let raw = io::bytes_in_checked_dir(&path, cancel)?;
            let value: Value = serde_json::from_slice(&raw).map_err(|_| unavailable())?;
            if !value.is_object() {
                return Err(unavailable());
            }
            let bytes = Bytes::from(raw);
            let etag = format!("\"{}\"", &io::digest(&bytes)[..32]);
            let payload = CachedPayload { bytes, etag };
            self.0
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .view = Some((fingerprint, payload.clone()));
            return Ok(payload);
        }
        io::no_links(&directory)?;
        let (manifest_stamp, _, loaded_order) = self.ensure_manifest(&directory, cancel)?;
        let dir_hash = dir_fingerprint(&directory, cancel)?;
        let fingerprint = ViewFingerprint::ShardDir {
            dir_hash,
            manifest_stamp,
        };
        let view_order = {
            let guard = self
                .0
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some((cached_fp, payload)) = &guard.view
                && *cached_fp == fingerprint
            {
                return Ok(payload.clone());
            }
            match loaded_order {
                Some(order) => order,
                None => guard
                    .manifest
                    .as_ref()
                    .map(|m| m.view_order.clone())
                    .ok_or_else(unavailable)?,
            }
        };
        let mut profiles = Map::with_capacity(view_order.len());
        for id in &view_order {
            profiles.insert(
                id.clone(),
                shard_in_checked_dir(&directory, id, cancel)?["view"].take(),
            );
        }
        let payload = CachedPayload::from_value(&Value::Object(profiles))?;
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .view = Some((fingerprint, payload.clone()));
        Ok(payload)
    }
}

pub(super) fn check_products(
    root: &Path,
    standards: &[u8],
    view: &[u8],
    cancel: &CancellationToken,
) -> Result<()> {
    check_cancel(cancel)?;
    let directory = root.join("data/references");
    if !directory
        .join("manifest.json")
        .try_exists()
        .map_err(|_| unavailable())?
    {
        return Ok(());
    }
    let (expected, profiles) = source_products_with_cancel(root, cancel)?;
    let actual_standards: Value = serde_json::from_slice(standards).map_err(|_| unavailable())?;
    let actual_view: Value = serde_json::from_slice(view).map_err(|_| unavailable())?;
    if actual_standards != expected || actual_view != profiles {
        return Err(unavailable());
    }
    Ok(())
}
pub(crate) fn dir_fingerprint_checked(
    root: &Path,
    cancel: &CancellationToken,
) -> Option<String> {
    let directory = root.join("data/references");
    io::no_links(&directory).ok()?;
    if !directory.join("manifest.json").try_exists().ok()? {
        return None;
    }
    let digest = dir_fingerprint(&directory, cancel).ok()?;
    Some(hex::encode(digest))
}

pub(crate) fn source_products(root: &Path) -> Result<(Value, Value)> {
    source_products_with_cancel(root, &CancellationToken::new())
}
fn source_products_with_cancel(root: &Path, cancel: &CancellationToken) -> Result<(Value, Value)> {
    let directory = root.join("data/references");
    io::no_links(&directory)?;
    let mut manifest = manifest_in_checked_dir(&directory, cancel)?;
    let character_ids = ids(&manifest["characterIds"])?;
    let mut characters = Vec::with_capacity(character_ids.ordered.len());
    let mut profiles = Map::with_capacity(character_ids.ordered.len());
    for id in &character_ids.ordered {
        let mut item = shard_in_checked_dir(&directory, id, cancel)?;
        characters.push(item["standard"].take());
        profiles.insert((*id).into(), item["view"].take());
    }
    for entry in std::fs::read_dir(&directory).map_err(|_| unavailable())? {
        check_cancel(cancel)?;
        let entry = entry.map_err(|_| unavailable())?;
        let name = entry.file_name();
        let name = name.to_str().ok_or_else(unavailable)?;
        if let Some(id) = name.strip_suffix(".json")
            && id != "manifest"
            && !character_ids.members.contains(id)
        {
            return Err(unavailable());
        }
    }
    let mut expected = manifest["standards"].take();
    expected["characters"] = characters.into();
    let mut ordered = Map::new();
    for id in ids(&manifest["viewOrder"])?.ordered {
        check_cancel(cancel)?;
        ordered.insert(id.into(), profiles.remove(id).ok_or_else(unavailable)?);
    }
    check_cancel(cancel)?;
    Ok((expected, Value::Object(ordered)))
}
