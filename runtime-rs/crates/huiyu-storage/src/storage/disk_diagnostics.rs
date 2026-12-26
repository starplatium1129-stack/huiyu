//! Workspace-owned disk inspection. A preview never mutates disk and a user
//! selection consists of generated IDs, never frontend-supplied paths.
mod convert;
pub use convert::Conversion;
pub(super) use convert::Prepared as PreparedConversion;

use super::{Storage, media, schema};
use crate::{
    error::{ApiError, Result},
    file_identity,
};
use rayon::prelude::*;
use rusqlite::{Connection, OpenFlags};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs::{self, File, Metadata},
    io::{Read, Seek, SeekFrom},
    num::NonZeroUsize,
    path::{Component, Path, PathBuf},
    sync::{LazyLock, Mutex},
    time::{Duration, SystemTime},
};

const QUICK_SAMPLE_BYTES: usize = 64 * 1024;
const QUICK_SAMPLE_THRESHOLD: u64 = (QUICK_SAMPLE_BYTES as u64) * 4;
static DUPLICATE_DIGEST_CACHE: LazyLock<
    Mutex<lru::LruCache<(file_identity::FileId, file_identity::Version, u64), [u8; 32]>>,
> = LazyLock::new(|| Mutex::new(lru::LruCache::new(NonZeroUsize::new(4096).unwrap())));

const MAX_DEPTH: usize = 24;
const MAX_ENTRIES: usize = 250_000;
const THUMBNAILS: &[&str] = &[
    "artwork-ladder-v1",
    "thumbnails-v1",
    "thumbnails-rust-v1",
    "thumbnails-rust-v2",
    "thumbnails-rust-vips-v1",
    "previews-rust-v1",
    "previews-rust-v2",
    "previews-rust-vips-v1",
];

#[derive(Clone)]
struct Row {
    relative: PathBuf,
    bytes: u64,
    category: &'static str,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Category {
    bytes: u64,
    files: usize,
    largest: Vec<SizeRow>,
}

#[derive(Serialize)]
struct SizeRow {
    path: String,
    bytes: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiskOverview {
    categories: BTreeMap<&'static str, Category>,
    total_bytes: u64,
    total_files: usize,
    partial: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Candidate {
    pub id: String,
    pub path: String,
    pub bytes: u64,
    pub reason: &'static str,
}

#[derive(Clone)]
pub struct PinnedCandidate {
    pub public: Candidate,
    relative: PathBuf,
    identity: file_identity::FileId,
    version: file_identity::Version,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiskCleanupReceipt {
    pub removed: Vec<String>,
    pub converted: Vec<String>,
    pub skipped: Vec<String>,
    pub freed_bytes: u64,
}

fn unsafe_path() -> ApiError {
    ApiError::invalid("存储项目不在受管路径内或已被替换")
}

fn reparse(meta: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    meta.file_type().is_symlink()
}

fn managed_path(root: &Path, relative: &Path) -> Result<PathBuf> {
    if relative.as_os_str().is_empty()
        || !relative
            .components()
            .all(|p| matches!(p, Component::Normal(_)))
    {
        return Err(unsafe_path());
    }
    let path = schema::safe(root, relative)?;
    if fs::symlink_metadata(&path).is_ok_and(|meta| reparse(&meta)) {
        return Err(unsafe_path());
    }
    Ok(path)
}

fn db(root: &Path) -> Result<Connection> {
    for suffix in ["-wal", "-shm"] {
        managed_path(root, Path::new(&format!("huiyu.sqlite3{suffix}")))?;
    }
    let db = Connection::open_with_flags(
        managed_path(root, Path::new("huiyu.sqlite3"))?,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    db.busy_timeout(Duration::from_millis(200))?;
    Ok(db)
}

fn inspect(
    root: &Path,
    relative: &Path,
) -> Result<(Metadata, file_identity::FileId, file_identity::Version)> {
    let path = managed_path(root, relative)?;
    let file = File::open(&path)?;
    let meta = file.metadata()?;
    let identity = file_identity::file(&file)?;
    let current = managed_path(root, relative)?;
    if file_identity::path(&current, false)? != file_identity::opened(&file)? {
        return Err(unsafe_path());
    }
    Ok((meta, identity, file_identity::Version::of(&file)?))
}

fn kind(path: &Path, media_mimes: &HashMap<String, String>) -> Option<&'static str> {
    let name = path.file_name()?.to_str()?;
    if path.starts_with("inference/models") || path.starts_with("inference/loras") {
        Some("models")
    } else if path.starts_with("media/objects") {
        match media_mimes.get(name).map(String::as_str) {
            Some(mime) if mime.starts_with("image/") => Some("artwork"),
            Some(mime) if mime.starts_with("video/") => Some("video"),
            Some(_) | None => Some("otherMedia"),
        }
    } else if path.starts_with("cache")
        || path.starts_with("media/staging")
        || path.starts_with("temp")
    {
        Some("cache")
    } else if path.starts_with("logs") {
        Some("logs")
    } else if matches!(
        name,
        "huiyu.sqlite3"
            | "huiyu.sqlite3-wal"
            | "huiyu.sqlite3-shm"
            | "catalog.sqlite"
            | "catalog.sqlite-wal"
            | "catalog.sqlite-shm"
    ) {
        Some("database")
    } else {
        None
    }
}

fn collect(
    root: &Path,
    prefix: &Path,
    mimes: &HashMap<String, String>,
) -> Result<(Vec<Row>, bool)> {
    let mut folders = vec![(prefix.to_owned(), 0usize)];
    let mut rows = Vec::new();
    let mut visited = 0;
    let mut partial = false;
    while let Some((directory, depth)) = folders.pop() {
        if depth > MAX_DEPTH {
            partial = true;
            continue;
        }
        let resolved = managed_path(root, &directory)?;
        let entries = match fs::read_dir(resolved) {
            Ok(entries) => entries,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error.into()),
        };
        for entry in entries {
            let entry = entry?;
            visited += 1;
            if visited > MAX_ENTRIES {
                return Ok((rows, true));
            }
            let path = directory.join(entry.file_name());
            let metadata = fs::symlink_metadata(entry.path())?;
            if reparse(&metadata) {
                continue;
            }
            if metadata.is_dir() {
                folders.push((path, depth + 1));
            } else if metadata.is_file()
                && let Some(category) = kind(&path, mimes)
            {
                rows.push(Row {
                    relative: path,
                    bytes: metadata.len(),
                    category,
                });
            }
        }
    }
    Ok((rows, partial))
}

fn collect_trees(
    root: &Path,
    prefixes: &[&str],
    mimes: &HashMap<String, String>,
) -> Result<(Vec<Row>, bool)> {
    // Independent top-level trees are walked in parallel, but no untrusted
    // directory, symlink, junction, or sibling workspace is visited.
    let mut rows = Vec::new();
    let mut partial = false;
    for batch in prefixes.chunks(3) {
        std::thread::scope(|scope| -> Result<()> {
            let work: Vec<_> = batch
                .iter()
                .map(|&prefix| scope.spawn(move || collect(root, Path::new(prefix), mimes)))
                .collect();
            for task in work {
                let (group, capped) = task.join().map_err(|_| super::unavailable())??;
                rows.extend(group);
                partial |= capped;
            }
            Ok(())
        })?;
    }
    Ok((rows, partial))
}

fn inspect_all(root: &Path) -> Result<(Vec<Row>, bool)> {
    let db = db(root)?;
    let mimes: HashMap<String, String> = db
        .prepare("SELECT hash,mime FROM media_objects")?
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?;
    let prefixes = [
        "media",
        "inference/models",
        "inference/loras",
        "cache",
        "logs",
        "temp",
    ];
    let (mut rows, partial) = collect_trees(root, &prefixes, &mimes)?;
    for name in [
        "huiyu.sqlite3",
        "huiyu.sqlite3-wal",
        "huiyu.sqlite3-shm",
        "catalog.sqlite",
        "catalog.sqlite-wal",
        "catalog.sqlite-shm",
    ] {
        let relative = Path::new(name);
        if let Ok(metadata) = fs::symlink_metadata(managed_path(root, relative)?)
            && metadata.is_file()
            && !reparse(&metadata)
        {
            rows.push(Row {
                relative: relative.into(),
                bytes: metadata.len(),
                category: "database",
            });
        }
    }
    Ok((rows, partial))
}

// Stop at the first live owner. The statement is reused within a scan, never
// its result: each candidate and each confirmed removal must check current data.
const LIVE_HASH: &str = "SELECT 1 FROM media_objects WHERE hash=?1
    UNION ALL SELECT 1 FROM media_refs WHERE hash=?1
    UNION ALL SELECT 1 FROM leases WHERE hash=?1 LIMIT 1";

fn old_enough(meta: &Metadata, days: u64) -> bool {
    meta.modified()
        .ok()
        .and_then(|modified| SystemTime::now().duration_since(modified).ok())
        .is_some_and(|age| age >= Duration::from_secs(days * 86_400))
}

fn reason(
    live_hash: &mut rusqlite::Statement<'_>,
    path: &Path,
    is_old: impl Fn(u64) -> Result<bool>,
) -> Result<Option<&'static str>> {
    let components: Vec<_> = path.iter().filter_map(|s| s.to_str()).collect();
    let candidate = match components.as_slice() {
        ["cache", cache, name] if THUMBNAILS.contains(cache) => {
            let Some((stem, extension)) = name.rsplit_once('.') else {
                return Ok(None);
            };
            if !matches!(extension, "jpg" | "webp" | "img") {
                return Ok(None);
            }
            let (hash, tier) = stem.split_once('-').unwrap_or((stem, "560"));
            if media::valid_hash(hash)
                && matches!(
                    tier,
                    "256" | "560" | "1120" | "1680" | "2240" | "3360" | "4480" | "8192"
                )
                && !live_hash.exists([hash])?
            {
                Some("orphanThumbnail")
            } else {
                None
            }
        }
        ["temp", name]
            if name.starts_with("huiyu-") && name.ends_with(".tmp") && is_old(7)? =>
        {
            Some("expiredTemp")
        }
        ["logs", name]
            if ["gateway", "control", "tunnel"].iter().any(|kind| {
                name.strip_prefix(&format!("{kind}.log."))
                    .is_some_and(|suffix| {
                        !suffix.is_empty() && suffix.bytes().all(|b| b.is_ascii_digit())
                    })
            }) && is_old(30)? =>
        {
            Some("rotatedLog")
        }
        _ => None,
    };
    Ok(candidate)
}

fn preview(root: &Path) -> Result<(Vec<PinnedCandidate>, bool)> {
    let db = db(root)?;
    // Only these trees contain cleanup candidates. Check the media schema
    // without reading every original's MIME or walking the model directories.
    let mut live_hash = db.prepare(LIVE_HASH)?;
    let (rows, partial) = collect_trees(root, &["cache", "logs", "temp"], &HashMap::new())?;
    let mut pending = Vec::new();
    for Row { relative, .. } in rows {
        if pending.len() >= 200 {
            return Ok((pending, true));
        }
        // Live thumbnails can be ruled out by digest alone. Only age-based
        // rules need a fresh timestamp before we open and pin a candidate.
        let Some(reason) = reason(&mut live_hash, &relative, |days| {
            let path = managed_path(root, &relative)?;
            Ok(old_enough(&fs::symlink_metadata(path)?, days))
        })? else {
            continue;
        };
        let (meta, identity, version) = inspect(root, &relative)?;
        if identity.links != 1 {
            continue;
        }
        pending.push(PinnedCandidate {
            public: Candidate {
                id: uuid::Uuid::new_v4().to_string(),
                path: relative.to_string_lossy().into(),
                bytes: meta.len(),
                reason,
            },
            relative,
            identity,
            version,
        });
    }
    Ok((pending, partial))
}

fn same(root: &Path, db: &Connection, row: &PinnedCandidate) -> Result<bool> {
    let (meta, identity, version) = inspect(root, &row.relative)?;
    let mut live_hash = db.prepare_cached(LIVE_HASH)?;
    Ok(identity == row.identity
        && version == row.version
        && meta.len() == row.public.bytes
        && reason(&mut live_hash, &row.relative, |days| Ok(old_enough(&meta, days)))?
            == Some(row.public.reason))
}

fn apply(
    root: &Path,
    rows: Vec<PinnedCandidate>,
    selected: Vec<String>,
) -> Result<DiskCleanupReceipt> {
    if selected.is_empty() || selected.len() > 200 {
        return Err(ApiError::invalid("确认清理必须选择 1–200 项"));
    }
    let choices: HashSet<_> = selected.iter().map(String::as_str).collect();
    if choices.len() != selected.len()
        || !choices
            .iter()
            .all(|id| rows.iter().any(|r| r.public.id == *id))
    {
        return Err(ApiError::invalid("清理选择与预览不一致"));
    }
    let db = db(root)?;
    let mut receipt = DiskCleanupReceipt::default();
    for row in rows
        .into_iter()
        .filter(|r| choices.contains(r.public.id.as_str()))
    {
        if same(root, &db, &row).unwrap_or(false)
            && managed_path(root, &row.relative)
                .ok()
                .is_some_and(|p| fs::remove_file(p).is_ok())
        {
            receipt.freed_bytes += row.public.bytes;
            receipt.removed.push(row.public.id);
        } else {
            receipt.skipped.push(row.public.id);
        }
    }
    Ok(receipt)
}

#[derive(Serialize)]
pub struct Duplicate {
    files: Vec<String>,
    bytes: u64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateFileView {
    pub id: String,
    pub path: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateGroupView {
    pub id: String,
    pub bytes: u64,
    pub files: Vec<DuplicateFileView>,
}

#[derive(Clone)]
struct PinnedDuplicateFile {
    id: String,
    display: String,
    base: PathBuf,
    relative: PathBuf,
    identity: file_identity::FileId,
    version: file_identity::Version,
    bytes: u64,
}

#[derive(Clone)]
pub struct PinnedDuplicateGroup {
    pub public: DuplicateGroupView,
    files: Vec<PinnedDuplicateFile>,
}

#[derive(Default)]
pub struct DiskSources {
    pub models: Option<PathBuf>,
    pub runtime: Option<PathBuf>,
}

fn supplemental_models(
    root: &Path,
    external: Option<&Path>,
) -> Result<(Option<PathBuf>, Vec<Row>, bool)> {
    let Some(external) = external
        .and_then(|p| p.canonicalize().ok())
        .filter(|p| p != root)
    else {
        return Ok((None, Vec::new(), false));
    };
    let mut rows = Vec::new();
    let mut partial = false;
    for folder in ["inference/models", "inference/loras"] {
        let (batch, capped) = collect(&external, Path::new(folder), &HashMap::new())?;
        rows.extend(batch);
        partial |= capped;
    }
    Ok((Some(external), rows, partial))
}
fn display(row: &Row, scope: &str) -> String {
    format!("{scope}{}", row.relative.to_string_lossy())
}

fn duplicates(root: &Path, extra: Option<&Path>) -> Result<(Vec<Duplicate>, bool)> {
    let (groups, partial) = duplicate_groups(root, extra)?;
    let list = groups
        .into_iter()
        .map(|group| Duplicate {
            files: group.files.into_iter().map(|f| f.display).collect(),
            bytes: group.public.bytes,
        })
        .collect();
    Ok((list, partial))
}

/// Only standalone user model/LoRA files and non-runtime cache files are safe
/// duplicate-cleanup candidates. Installed model packages
/// (`inference/models/<package>/...`), native runners (`_runners/`), shared
/// assets (`_shared/`), active sd.cpp CUDA/Ada cache dirs (`cache/sd-cpp-*`),
/// trust receipts (`cache/fast-trust*`), thumbnails, staging, and temp files
/// are managed by their own subsystems and must never be broken by dedup.
fn is_duplicate_candidate_path(relative: &Path) -> bool {
    let components: Vec<_> = relative.iter().filter_map(|s| s.to_str()).collect();
    match components.as_slice() {
        ["inference", "models", name] if !name.starts_with('.') => true,
        ["inference", "loras", rest @ ..]
            if !rest.is_empty() && !rest.iter().any(|part| part.starts_with('.')) =>
        {
            true
        }
        ["cache", head, rest @ ..] => {
            !head.starts_with('.')
                && !head.starts_with("sd-cpp-")
                && !head.starts_with("fast-trust")
                && !THUMBNAILS.contains(head)
                && !rest.iter().any(|part| part.starts_with('.'))
        }
        _ => false,
    }
}

fn duplicate_keep_rank(relative: &Path) -> u8 {
    if relative.starts_with("inference/models") {
        0
    } else if relative.starts_with("inference/loras") {
        1
    } else if relative.starts_with("cache") {
        3
    } else {
        2
    }
}

fn quick_fingerprint(file: &mut File, bytes: u64) -> std::io::Result<[u8; 32]> {
    let mut hasher = blake3::Hasher::new();
    let mut buf = vec![0u8; QUICK_SAMPLE_BYTES];
    let offsets = [
        0u64,
        (bytes / 2).saturating_sub((QUICK_SAMPLE_BYTES / 2) as u64),
        bytes.saturating_sub(QUICK_SAMPLE_BYTES as u64),
    ];
    for offset in offsets {
        file.seek(SeekFrom::Start(offset))?;
        let mut remaining = QUICK_SAMPLE_BYTES;
        while remaining > 0 {
            let n = file.read(&mut buf[..remaining])?;
            if n == 0 {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::UnexpectedEof,
                    "File shrank during quick fingerprint",
                ));
            }
            hasher.update(&buf[..n]);
            remaining -= n;
        }
    }
    file.seek(SeekFrom::Start(0))?;
    Ok(*hasher.finalize().as_bytes())
}

fn full_blake3(
    base: &Path,
    relative: &Path,
    bytes: u64,
    expected_id: file_identity::FileId,
    expected_version: &file_identity::Version,
) -> Result<Option<[u8; 32]>> {
    if let Some(cached) = DUPLICATE_DIGEST_CACHE
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .get(&(expected_id, expected_version.clone(), bytes))
        .copied()
    {
        return Ok(Some(cached));
    }
    let path = managed_path(base, relative)?;
    let mut file = File::open(path)?;
    let id = file_identity::file(&file)?;
    let version = file_identity::Version::of(&file)?;
    if id != expected_id || version != *expected_version {
        return Ok(None);
    }
    let mut hasher = blake3::Hasher::new();
    let mut buffer = vec![0u8; 256 * 1024];
    let mut remaining_input = (&mut file).take(bytes.saturating_add(1));
    let mut count = 0u64;
    loop {
        let read = remaining_input.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
        count += read as u64;
    }
    if count != bytes
        || version != file_identity::Version::of(&file)?
        || inspect(base, relative)?.1 != id
    {
        return Ok(None);
    }
    let digest = *hasher.finalize().as_bytes();
    DUPLICATE_DIGEST_CACHE
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .put((id, version, bytes), digest);
    Ok(Some(digest))
}

fn duplicate_groups(
    root: &Path,
    extra: Option<&Path>,
) -> Result<(Vec<PinnedDuplicateGroup>, bool)> {
    let empty_mimes = HashMap::new();
    let (rows, mut partial) = collect_trees(
        root,
        &["inference/models", "inference/loras", "cache"],
        &empty_mimes,
    )?;
    let (external, additional, capped) = supplemental_models(root, extra)?;
    partial |= capped;
    let mut sizes = BTreeMap::<u64, Vec<(&Path, Row, &str)>>::new();
    for (base, group, prefix) in [
        (root, rows, ""),
        (
            external.as_deref().unwrap_or(root),
            additional,
            "<MODEL_DIR>/",
        ),
    ] {
        for row in group.into_iter().filter(|r| {
            matches!(r.category, "models" | "cache")
                && r.bytes != 0
                && is_duplicate_candidate_path(&r.relative)
        }) {
            sizes
                .entry(row.bytes)
                .or_default()
                .push((base, row, prefix));
        }
    }
    struct InspectedEntry<'a> {
        base: &'a Path,
        row: Row,
        prefix: &'a str,
        id: file_identity::FileId,
        version: file_identity::Version,
    }
    let mut remaining = 32u64 << 30;
    let mut groups = Vec::new();
    for (bytes, group) in sizes.into_iter().filter(|(_, group)| group.len() > 1) {
        // Stage 1: inspect FileId/Version once and skip pure-hardlink buckets without reading data.
        let mut by_id: HashMap<file_identity::FileId, Vec<InspectedEntry<'_>>> = HashMap::new();
        for (base, row, prefix) in group {
            let Ok((meta, id, version)) = inspect(base, &row.relative) else {
                partial = true;
                continue;
            };
            if meta.len() != bytes {
                partial = true;
                continue;
            }
            by_id.entry(id).or_default().push(InspectedEntry {
                base,
                row,
                prefix,
                id,
                version,
            });
        }
        if by_id.len() < 2 {
            continue;
        }
        // Stage 2: for large files (>256 KiB), pre-filter unique inodes by 3x64 KiB head/mid/tail BLAKE3
        // unless every unique inode in this size bucket already has a cached full-file digest.
        let unique_reps: Vec<(file_identity::FileId, &Path, &Path, &file_identity::Version)> = by_id
            .iter()
            .map(|(&id, list)| {
                let first = &list[0];
                (id, first.base, first.row.relative.as_path(), &first.version)
            })
            .collect();
        let all_cached = {
            let cache = DUPLICATE_DIGEST_CACHE
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            unique_reps
                .iter()
                .all(|&(id, _, _, version)| cache.peek(&(id, version.clone(), bytes)).is_some())
        };
        let candidate_ids: Vec<file_identity::FileId> = if bytes >= QUICK_SAMPLE_THRESHOLD && !all_cached {
            let sampled: Vec<_> = unique_reps
                .par_iter()
                .map(|&(id, base, relative, version)| -> (file_identity::FileId, Option<[u8; 32]>) {
                    let fp = managed_path(base, relative)
                        .ok()
                        .and_then(|path| File::open(path).ok())
                        .and_then(|mut file| {
                            if file_identity::file(&file).ok() != Some(id)
                                || file_identity::Version::of(&file).ok().as_ref() != Some(version)
                            {
                                return None;
                            }
                            quick_fingerprint(&mut file, bytes).ok()
                        });
                    (id, fp)
                })
                .collect();
            let mut fp_buckets: HashMap<[u8; 32], Vec<file_identity::FileId>> = HashMap::new();
            for (id, fp) in sampled {
                if let Some(fp) = fp {
                    fp_buckets.entry(fp).or_default().push(id);
                } else {
                    partial = true;
                }
            }
            fp_buckets
                .into_values()
                .filter(|ids| ids.len() > 1)
                .flatten()
                .collect()
        } else {
            unique_reps.iter().map(|&(id, ..)| id).collect()
        };
        if candidate_ids.len() < 2 {
            continue;
        }
        // Stage 3: enforce byte budget and compute cached/parallel full BLAKE3 once per unique inode.
        let mut to_hash = Vec::new();
        for id in candidate_ids {
            let entries = &by_id[&id];
            let entry_budget = bytes.saturating_mul(entries.len() as u64);
            if entry_budget > remaining {
                partial = true;
                continue;
            }
            remaining -= entry_budget;
            let first = &entries[0];
            to_hash.push((id, first.base, first.row.relative.as_path(), &first.version));
        }
        if to_hash.len() < 2 {
            continue;
        }
        let hashed_results: Vec<(file_identity::FileId, Result<Option<[u8; 32]>>)> = to_hash
            .par_iter()
            .map(|&(id, base, relative, version)| (id, full_blake3(base, relative, bytes, id, version)))
            .collect();
        let mut hashes: HashMap<[u8; 32], Vec<PinnedDuplicateFile>> = HashMap::new();
        for (id, outcome) in hashed_results {
            let Some(digest) = outcome? else {
                partial = true;
                continue;
            };
            if let Some(entries) = by_id.remove(&id) {
                let bucket = hashes.entry(digest).or_default();
                for entry in entries {
                    let display_path = display(&entry.row, entry.prefix);
                    bucket.push(PinnedDuplicateFile {
                        id: uuid::Uuid::new_v4().to_string(),
                        display: display_path,
                        base: entry.base.to_path_buf(),
                        relative: entry.row.relative,
                        identity: entry.id,
                        version: entry.version,
                        bytes,
                    });
                }
            }
        }
        for mut files in hashes.into_values() {
            files.sort_by(|a, b| {
                duplicate_keep_rank(&a.relative)
                    .cmp(&duplicate_keep_rank(&b.relative))
                    .then_with(|| a.display.cmp(&b.display))
            });
            if files.iter().skip(1).any(|f| f.identity != files[0].identity) {
                let public = DuplicateGroupView {
                    id: uuid::Uuid::new_v4().to_string(),
                    bytes,
                    files: files
                        .iter()
                        .map(|f| DuplicateFileView {
                            id: f.id.clone(),
                            path: f.display.clone(),
                        })
                        .collect(),
                };
                groups.push(PinnedDuplicateGroup { public, files });
            }
        }
    }
    groups.sort_by(|a, b| {
        b.public
            .bytes
            .cmp(&a.public.bytes)
            .then_with(|| a.files[0].display.cmp(&b.files[0].display))
    });
    partial |= groups.len() > 100;
    groups.truncate(100);
    Ok((groups, partial))
}

fn duplicate_matches(row: &PinnedDuplicateFile) -> bool {
    let Ok((meta, identity, version)) = inspect(&row.base, &row.relative) else {
        return false;
    };
    identity == row.identity && version == row.version && meta.len() == row.bytes
}

fn apply_duplicates(
    groups: Vec<PinnedDuplicateGroup>,
    selected: Vec<String>,
) -> Result<DiskCleanupReceipt> {
    if selected.is_empty() || selected.len() > 500 {
        return Err(ApiError::invalid("确认清理必须选择 1–500 项"));
    }
    let choices: HashSet<_> = selected.iter().map(String::as_str).collect();
    if choices.len() != selected.len() {
        return Err(ApiError::invalid("清理选择与预览不一致"));
    }
    let all_ids: HashSet<_> = groups
        .iter()
        .flat_map(|g| g.files.iter().map(|f| f.id.as_str()))
        .collect();
    if !choices.iter().all(|id| all_ids.contains(id)) {
        return Err(ApiError::invalid("清理选择与预览不一致"));
    }
    let mut receipt = DiskCleanupReceipt::default();
    for group in groups {
        let to_remove: Vec<&PinnedDuplicateFile> = group
            .files
            .iter()
            .filter(|f| choices.contains(f.id.as_str()))
            .collect();
        if to_remove.is_empty() {
            continue;
        }
        let keepers: Vec<&PinnedDuplicateFile> = group
            .files
            .iter()
            .filter(|f| !choices.contains(f.id.as_str()))
            .collect();
        if keepers.is_empty() {
            return Err(ApiError::invalid("每组重复文件至少需要保留 1 份"));
        }
        if to_remove
            .iter()
            .any(|row| !is_duplicate_candidate_path(&row.relative))
        {
            return Err(ApiError::invalid("受管模型包与运行库文件受保护，禁止重复清理删除"));
        }
        // Verify at least one unselected copy is still intact on disk before deleting anything.
        let keeper_intact = keepers.iter().any(|k| duplicate_matches(k));
        if !keeper_intact {
            for row in to_remove {
                receipt.skipped.push(row.id.clone());
            }
            continue;
        }
        let mut deleted_identities: Vec<file_identity::FileId> = Vec::new();
        for row in to_remove {
            // Never delete a path whose underlying inode is also one of the kept copies.
            if keepers.iter().any(|k| k.identity == row.identity) {
                receipt.skipped.push(row.id.clone());
                continue;
            }
            if duplicate_matches(row)
                && managed_path(&row.base, &row.relative)
                    .ok()
                    .is_some_and(|p| fs::remove_file(p).is_ok())
            {
                if !deleted_identities.contains(&row.identity) {
                    deleted_identities.push(row.identity);
                    receipt.freed_bytes += row.bytes;
                }
                receipt.removed.push(row.id.clone());
            } else {
                receipt.skipped.push(row.id.clone());
            }
        }
    }
    Ok(receipt)
}

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|_| super::unavailable())?
}

impl Storage {
    pub async fn disk_overview(&self) -> Result<DiskOverview> {
        self.disk_overview_for(DiskSources::default()).await
    }
    pub async fn disk_overview_for(&self, sources: DiskSources) -> Result<DiskOverview> {
        let root = self.root.clone();
        blocking(move || {
            let (rows, mut partial) = inspect_all(&root)?;
            let (_, models, capped) = supplemental_models(&root, sources.models.as_deref())?;
            partial |= capped;
            let mut logs = Vec::new();
            let mut database = Vec::new();
            if let Some(runtime) = sources.runtime.and_then(|p| p.canonicalize().ok()) {
                if runtime.as_path() != root.as_path() {
                    let (found, capped) = collect(&runtime, Path::new("logs"), &HashMap::new())?;
                    logs = found;
                    partial |= capped;
                }
                for file in [
                    "content/catalog.sqlite",
                    "content/catalog.sqlite-wal",
                    "content/catalog.sqlite-shm",
                ] {
                    let relative = Path::new(file);
                    if let Ok(meta) = fs::symlink_metadata(managed_path(&runtime, relative)?)
                        && meta.is_file()
                        && !reparse(&meta)
                    {
                        database.push(Row {
                            relative: relative.into(),
                            bytes: meta.len(),
                            category: "database",
                        });
                    }
                }
            }
            let groups = [
                (rows, ""),
                (models, "<MODEL_DIR>/"),
                (logs, "<RUNTIME_DIR>/"),
                (database, "<RUNTIME_DIR>/"),
            ];
            let mut categories = BTreeMap::<_, Category>::new();
            let mut totals = (0_u64, 0);
            for (rows, prefix) in groups {
                for row in rows {
                    let category = categories.entry(row.category).or_default();
                    category.bytes += row.bytes;
                    category.files += 1;
                    totals.0 += row.bytes;
                    totals.1 += 1;
                    category.largest.push(SizeRow {
                        path: display(&row, prefix),
                        bytes: row.bytes,
                    });
                    category
                        .largest
                        .sort_by(|a, b| b.bytes.cmp(&a.bytes).then_with(|| a.path.cmp(&b.path)));
                    category.largest.truncate(8);
                }
            }
            Ok(DiskOverview {
                categories,
                total_bytes: totals.0,
                total_files: totals.1,
                partial,
            })
        })
        .await
    }
    pub async fn disk_cleanup_preview(&self) -> Result<(Vec<PinnedCandidate>, bool)> {
        let root = self.root.clone();
        blocking(move || preview(&root)).await
    }
    pub async fn disk_cleanup_apply(
        &self,
        rows: Vec<PinnedCandidate>,
        selected: Vec<String>,
    ) -> Result<DiskCleanupReceipt> {
        let root = self.root.clone();
        blocking(move || apply(&root, rows, selected)).await
    }
    pub async fn disk_duplicates(&self) -> Result<(Vec<Duplicate>, bool)> {
        self.disk_duplicates_for(None).await
    }
    pub async fn disk_duplicates_for(
        &self,
        models: Option<PathBuf>,
    ) -> Result<(Vec<Duplicate>, bool)> {
        let root = self.root.clone();
        blocking(move || duplicates(&root, models.as_deref())).await
    }
    pub async fn disk_duplicates_preview_for(
        &self,
        models: Option<PathBuf>,
    ) -> Result<(Vec<PinnedDuplicateGroup>, bool)> {
        let root = self.root.clone();
        blocking(move || duplicate_groups(&root, models.as_deref())).await
    }
    pub async fn disk_duplicates_apply(
        &self,
        groups: Vec<PinnedDuplicateGroup>,
        selected: Vec<String>,
    ) -> Result<DiskCleanupReceipt> {
        blocking(move || apply_duplicates(groups, selected)).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn overview_and_dry_run_classify_without_deleting_and_pin_selected_candidates() {
        let root = tempfile::tempdir().unwrap();
        let storage = Storage::open(root.path().to_owned(), "disk-fixture".into(), true)
            .await
            .unwrap();
        let models = root.path().join("inference/models");
        let thumbs = root.path().join("cache/artwork-ladder-v1");
        fs::create_dir_all(&models).unwrap();
        fs::create_dir_all(&thumbs).unwrap();
        fs::write(models.join("test.safetensors"), b"fixture").unwrap();
        fs::write(models.join("duplicate.safetensors"), b"fixture").unwrap();
        let orphan = thumbs.join(format!("{}-256.webp", "c".repeat(64)));
        let raced = thumbs.join(format!("{}-560.webp", "d".repeat(64)));
        fs::write(&orphan, b"orphan").unwrap();
        fs::write(&raced, b"stale").unwrap();
        let result = serde_json::to_value(storage.disk_overview().await.unwrap()).unwrap();
        assert_eq!(result["categories"]["models"]["bytes"], 14);
        assert_eq!(result["categories"]["cache"]["bytes"], 11);
        let (duplicates, _) = storage.disk_duplicates().await.unwrap();
        assert_eq!(duplicates.len(), 1);
        assert_eq!(duplicates[0].files.len(), 2);

        let hash = "e".repeat(64);
        let leased = thumbs.join(format!("{hash}-256.webp"));
        fs::write(&leased, b"new lease").unwrap();
        let (plan, _) = storage.disk_cleanup_preview().await.unwrap();
        assert_eq!(plan.len(), 3);
        assert!(orphan.is_file() && raced.is_file(), "dry run changed files");
        fs::write(&raced, b"replacement").unwrap();
        let db = Connection::open(root.path().join("huiyu.sqlite3")).unwrap();
        db.execute(
            "INSERT INTO leases(id,kind,hash,created_at) VALUES('late','media',?1,0)",
            [hash],
        )
        .unwrap();
        let selected = plan.iter().map(|row| row.public.id.clone()).collect();
        let receipt = storage.disk_cleanup_apply(plan, selected).await.unwrap();
        assert_eq!(receipt.removed.len(), 1);
        assert_eq!(receipt.skipped.len(), 2);
        assert!(leased.is_file(), "an intervening lease must protect the file");
        assert_eq!(receipt.freed_bytes, 6);
        assert!(!orphan.exists() && raced.exists() && models.join("test.safetensors").exists());
        storage.close().await.unwrap();
    }

    #[tokio::test]
    async fn duplicate_cleanup_keeps_at_least_one_copy_and_removes_selected() {
        let root = tempfile::tempdir().unwrap();
        let storage = Storage::open(root.path().to_owned(), "dup-fixture".into(), true)
            .await
            .unwrap();
        let models = root.path().join("inference/models");
        fs::create_dir_all(&models).unwrap();
        let keep = models.join("a.safetensors");
        let extra = models.join("b.safetensors");
        fs::write(&keep, b"identical-bytes").unwrap();
        fs::write(&extra, b"identical-bytes").unwrap();

        let (groups, _) = storage.disk_duplicates_preview_for(None).await.unwrap();
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0].public.files.len(), 2);

        // Attempting to delete every copy in a group must be rejected.
        let both: Vec<String> = groups[0].public.files.iter().map(|f| f.id.clone()).collect();
        assert!(storage.disk_duplicates_apply(groups.clone(), both).await.is_err());
        assert!(keep.exists() && extra.exists());

        // Deleting one copy succeeds and leaves the other intact.
        let target = groups[0].public.files[1].id.clone();
        let receipt = storage
            .disk_duplicates_apply(groups, vec![target.clone()])
            .await
            .unwrap();
        assert_eq!(receipt.removed, vec![target]);
        assert_eq!(receipt.freed_bytes, 15);
        assert!(keep.exists() && !extra.exists());
        storage.close().await.unwrap();
    }

    #[tokio::test]
    async fn duplicate_cleanup_protects_managed_model_packages_runners_and_sdcpp_cache() {
        let root = tempfile::tempdir().unwrap();
        let storage = Storage::open(root.path().to_owned(), "dup-protect".into(), true)
            .await
            .unwrap();
        let files = [
            "inference/models/_runners/sd-cpp/cublas64_12.dll",
            "inference/models/_runners/cuda-runtime/v12/cublas64_12.dll",
            "cache/sd-cpp-cuda-ext-v1/cublas64_12.dll",
            "cache/sd-cpp-sm89-v1/cublas64_12.dll",
            "inference/models/minimax-h3/processor/vocab.json",
            "inference/models/minimax-h3-ref2va/processor/vocab.json",
            "inference/models/_shared/moss-qwen35-tokenizer.json",
            "inference/models/moss-miaomiao-base-v1.1/tokenizer/tokenizer.json",
            "cache/artwork-ladder-v1/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-256.webp",
            "cache/thumbnails-v1/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb-256.webp",
        ];
        for rel in files {
            let full = root.path().join(rel);
            fs::create_dir_all(full.parent().unwrap()).unwrap();
            fs::write(full, b"same-managed-payload").unwrap();
        }
        let (groups, _) = storage.disk_duplicates_preview_for(None).await.unwrap();
        assert!(
            groups.is_empty(),
            "managed model packages, runners, shared assets, sd-cpp caches, and thumbnails must never appear as duplicate cleanup candidates"
        );
        storage.close().await.unwrap();
    }

    #[tokio::test]
    async fn duplicate_cleanup_ranks_model_files_before_cache_copies() {
        let root = tempfile::tempdir().unwrap();
        let storage = Storage::open(root.path().to_owned(), "dup-rank".into(), true)
            .await
            .unwrap();
        let model = root.path().join("inference/models/real.safetensors");
        let cached = root.path().join("cache/downloads/copy.safetensors");
        fs::create_dir_all(model.parent().unwrap()).unwrap();
        fs::create_dir_all(cached.parent().unwrap()).unwrap();
        fs::write(&model, b"duplicate-weight-bytes").unwrap();
        fs::write(&cached, b"duplicate-weight-bytes").unwrap();

        let (groups, _) = storage.disk_duplicates_preview_for(None).await.unwrap();
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0].public.files.len(), 2);
        assert!(
            groups[0].public.files[0].path.contains("inference"),
            "model copy must always sort first as the default keeper, got: {}",
            groups[0].public.files[0].path
        );
        assert!(groups[0].public.files[1].path.starts_with("cache"));
        storage.close().await.unwrap();
    }

    #[test]
    fn traversal_and_path_replacement_are_not_managed_candidates() {
        let root = tempfile::tempdir().unwrap();
        assert!(managed_path(root.path(), Path::new("../outside")).is_err());
        #[cfg(unix)]
        {
            let outside = tempfile::tempdir().unwrap();
            std::os::unix::fs::symlink(outside.path(), root.path().join("cache")).unwrap();
            assert!(managed_path(root.path(), Path::new("cache/test.webp")).is_err());
            assert!(fs::read_dir(outside.path()).unwrap().next().is_none());
        }
    }
}
