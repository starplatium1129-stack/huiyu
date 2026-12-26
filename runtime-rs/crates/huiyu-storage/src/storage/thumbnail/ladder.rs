use super::{DECODERS, decode_reader, queue, resize_8bit, webp, worker_failed};
use crate::error::Result;
use crate::storage::{Storage, invalid, media, schema, unavailable, verified_media::Stamp};
use image::DynamicImage;
use rusqlite::{Connection, OpenFlags};
use std::{
    fs::{self, File},
    io::{BufReader, Seek, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};
use tokio_util::sync::CancellationToken;

pub(super) const CACHE_DIR: &str = "cache/artwork-ladder-v1";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ThumbnailTier {
    Small,
    Large,
}

impl ThumbnailTier {
    pub fn parse(value: &str) -> Result<Self> {
        match value {
            "256" => Ok(Self::Small),
            "560" => Ok(Self::Large),
            _ => Err(invalid("Thumbnail tier must be 256 or 560")),
        }
    }

    fn pixels(self) -> u32 {
        match self {
            Self::Small => 256,
            Self::Large => 560,
        }
    }
}

const TIERS: [ThumbnailTier; 2] = [ThumbnailTier::Small, ThumbnailTier::Large];

// Scoped to a single verified file. Cold prewarm tiers sample the same oriented
// original, never the other tier. A cache hit does not decode the file.
struct Original {
    file: File,
    decoded: Option<DynamicImage>,
}

impl Original {
    fn new(file: File) -> Self {
        Self {
            file,
            decoded: None,
        }
    }

    fn encode(&mut self, tier: ThumbnailTier, cancel: &CancellationToken) -> Result<Option<Vec<u8>>> {
        if self.decoded.is_none() {
            self.file.rewind()?;
            self.decoded = decode_reader(BufReader::new(&mut self.file))?;
        }
        let Some(image) = &self.decoded else {
            return Ok(None);
        };
        if cancel.is_cancelled() {
            return Ok(None);
        }
        let basis = image.width().max(image.height());
        if basis <= tier.pixels() {
            return match image.as_rgba8() {
                Some(rgba) => webp(rgba),
                None => webp(&image.to_rgba8()),
            }
            .map(Some);
        }
        // The shorter side can round back to its original size even though
        // the longer side still needs to shrink (e.g. 256 × 561 → 256 × 560).
        let scale = f64::from(tier.pixels()) / f64::from(basis);
        let target = (
            ((f64::from(image.width()) * scale).round() as u32).max(1),
            ((f64::from(image.height()) * scale).round() as u32).max(1),
        );
        let Some(resized) = resize_8bit(image, target, cancel) else {
            return Ok(None);
        };
        if cancel.is_cancelled() {
            return Ok(None);
        }
        webp(&resized.into_rgba8()).map(Some)
    }
}

pub struct ThumbnailFile {
    pub file: tokio::fs::File,
    pub bytes: u64,
    pub closed: CancellationToken,
}

pub struct ThumbnailResponse {
    pub etag: String,
    pub immutable: bool,
    /// Only absent after the caller's If-None-Match validator matched.
    pub file: Option<ThumbnailFile>,
}

#[derive(Default)]
pub(in crate::storage) struct Ladder {
    // Only cover publication, cache eviction and shutdown. Decoding and the
    // potentially slow write to a temporary file happen outside of this lock.
    publication: Mutex<()>,
    closed: CancellationToken,
}

fn path(root: &Path, hash: &str, tier: ThumbnailTier) -> Result<PathBuf> {
    if !media::valid_hash(hash) {
        return Err(invalid("Invalid thumbnail media identity"));
    }
    schema::safe_below_verified_root(root, format!("{CACHE_DIR}/{hash}-{}.webp", tier.pixels()))
}

fn open_cached(root: &Path, hash: &str, tier: ThumbnailTier) -> Result<Option<(File, u64)>> {
    match File::open(path(root, hash, tier)?) {
        Ok(file) => {
            let meta = file.metadata()?;
            if !meta.is_file() || meta.len() == 0 {
                return Ok(None);
            }
            Ok(Some((file, meta.len())))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

enum WarmProbe {
    SourceMissing,
    NotModified,
    Cached(File, u64),
    CacheMiss,
}

fn probe_warm(
    root: &Path,
    source_rel: &Path,
    source_path: &Path,
    expected_bytes: u64,
    hash: &str,
    tier: ThumbnailTier,
    not_modified: bool,
) -> Result<WarmProbe> {
    schema::safe_below_verified_root(root, source_rel)?;
    match fs::metadata(source_path) {
        Ok(meta) if meta.is_file() => {
            if meta.len() != expected_bytes {
                return Ok(WarmProbe::SourceMissing);
            }
        }
        Ok(_) => return Ok(WarmProbe::SourceMissing),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Err(crate::error::ApiError::new(
                404,
                "MEDIA_NOT_FOUND",
                "Media file missing",
            ));
        }
        Err(err) => return Err(err.into()),
    }
    let cache_path = path(root, hash, tier)?;
    if not_modified {
        return match fs::metadata(&cache_path) {
            Ok(meta) if meta.is_file() && meta.len() > 0 => Ok(WarmProbe::NotModified),
            Ok(_) => Ok(WarmProbe::CacheMiss),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(WarmProbe::CacheMiss),
            Err(err) => Err(err.into()),
        };
    }
    match File::open(&cache_path) {
        Ok(file) => {
            let meta = file.metadata()?;
            if !meta.is_file() || meta.len() == 0 {
                return Ok(WarmProbe::CacheMiss);
            }
            Ok(WarmProbe::Cached(file, meta.len()))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(WarmProbe::CacheMiss),
        Err(error) => Err(error.into()),
    }
}

fn live(root: &Path, hash: &str) -> Result<bool> {
    let file = schema::safe(root, "huiyu.sqlite3")?;
    for suffix in ["-wal", "-shm"] {
        schema::safe(root, format!("huiyu.sqlite3{suffix}"))?;
    }
    let db = Connection::open_with_flags(
        file,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    media::has_live_artwork(&db, hash)
}

impl Ladder {
    pub(in crate::storage) fn close(&self) {
        let _lock = self
            .publication
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        self.closed.cancel();
    }

    pub(in crate::storage) fn remove(&self, root: &Path, hash: &str) -> Result<()> {
        let _lock = self
            .publication
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        for tier in TIERS {
            match fs::remove_file(path(root, hash, tier)?) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(error.into()),
            }
        }
        Ok(())
    }

    fn generate(
        &self,
        root: &Path,
        hash: &str,
        tier: ThumbnailTier,
        source: &mut Original,
        cancelled: &CancellationToken,
        check_source: impl FnOnce() -> Result<()>,
    ) -> Result<Option<(File, u64)>> {
        if self.closed.is_cancelled() || cancelled.is_cancelled() {
            return Err(unavailable());
        }
        if let Some(cached) = open_cached(root, hash, tier)? {
            return Ok(Some(cached));
        }
        let Some(encoded) = source.encode(tier, cancelled)? else {
            return Ok(None);
        };
        let folder = schema::safe(root, CACHE_DIR)?;
        fs::create_dir_all(&folder)?;
        let mut temporary = tempfile::NamedTempFile::new_in(&folder)?;
        temporary.write_all(&encoded)?;
        let _lock = self
            .publication
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if self.closed.is_cancelled() || cancelled.is_cancelled() {
            return Err(unavailable());
        }
        // May have been deleted or replaced while encoding. Do not recreate a
        // deleted work's thumbnail, even if trash still retains the original.
        if !live(root, hash)? {
            return Ok(None);
        }
        check_source()?;
        let target = path(root, hash, tier)?;
        match temporary.persist_noclobber(&target) {
            Ok(_) => {}
            Err(error) if error.error.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error.error.into()),
        }
        open_cached(root, hash, tier)
    }
}

fn supports(mime: &str) -> bool {
    matches!(mime, "image/png" | "image/jpeg" | "image/webp")
}

// One best-effort worker across workspaces: admission never waits and never
// leaves an unbounded backlog. A missed prewarm is recovered by a normal read.
pub(in crate::storage) fn prewarm(
    cache: Arc<super::Cache>,
    root: PathBuf,
    hash: String,
    stamp: Stamp,
    mime: &str,
) {
    if !supports(mime) || cache.1.closed.is_cancelled() {
        return;
    }
    // Count scheduled jobs, not only jobs already running.
    static ADMITTED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    use std::sync::atomic::Ordering;
    if ADMITTED.swap(true, Ordering::AcqRel) {
        return;
    }
    struct Admission;
    impl Drop for Admission {
        fn drop(&mut self) {
            ADMITTED.store(false, Ordering::Release);
        }
    }
    let permit = Admission;
    let _ = std::thread::Builder::new()
        .name("artwork-thumbnail-prewarm".into())
        .spawn(move || {
            let _permit = permit;
            if cache.1.closed.is_cancelled() {
                return;
            }
            let Ok(file) = stamp.open_verified(&root) else {
                return;
            };
            let mut source = Original::new(file);
            for tier in TIERS {
                let outcome =
                    cache
                        .1
                        .generate(&root, &hash, tier, &mut source, &cache.1.closed, || {
                            stamp.check(&root)
                        });
                if !matches!(outcome, Ok(Some(_))) {
                    break;
                }
            }
        });
}

pub(in crate::storage) async fn read(
    storage: &Storage,
    alias: &str,
    tier: ThumbnailTier,
    version_hash: Option<&str>,
    matches_tag: impl FnOnce(&str) -> bool,
) -> Result<Option<ThumbnailResponse>> {
    let (active, cancelled) = storage.thumbnails.begin()?;
    let _cancel = cancelled.clone().drop_guard();
    let media = storage.lookup_media(alias).await?;
    if !supports(&media.mime) || version_hash.is_some_and(|v| media.sha256 != v) {
        return Ok(None);
    }
    let etag = format!("W/\"artwork-ladder-v1-{}-{}\"", media.sha256, tier.pixels());
    let immutable = version_hash.is_some();
    let not_modified = matches_tag(&etag);
    let root = storage.root.clone();
    let Ok(source_rel) = media.path.strip_prefix(root.as_path()).map(Path::to_path_buf) else {
        return Err(invalid("Media path escapes workspace"));
    };
    let (probe_root, probe_source, probe_hash, expected_bytes) = (
        root.clone(),
        media.path.clone(),
        media.sha256.clone(),
        media.total_bytes,
    );
    let probe = tokio::task::spawn_blocking(move || {
        probe_warm(
            &probe_root,
            &source_rel,
            &probe_source,
            expected_bytes,
            &probe_hash,
            tier,
            not_modified,
        )
    })
    .await
    .map_err(|_| worker_failed())??;
    let opened = match probe {
        WarmProbe::SourceMissing => return Ok(None),
        WarmProbe::NotModified => {
            return Ok(Some(ThumbnailResponse {
                etag,
                immutable,
                file: None,
            }));
        }
        WarmProbe::Cached(file, bytes) => Some((file, bytes)),
        WarmProbe::CacheMiss => {
            // Recheck under the same per-file singleflight as other cold reads.
            let queue = DECODERS.get_or_init(queue::Queue::new);
            let target = path(&root, &media.sha256, tier)?;
            let guard = tokio::select! { biased;
                _ = cancelled.cancelled() => return Err(unavailable()),
                guard = queue.image(target) => guard,
            };
            let permit = tokio::select! { biased;
                _ = cancelled.cancelled() => return Err(unavailable()),
                permit = queue.decoder() => permit?,
            };
            let verified = storage.open_media(alias).await?;
            let (rechecked, source_closed) = (verified.media.sha256, verified.closed);
            if rechecked != media.sha256 {
                return Ok(None);
            }
            let file = verified.file.into_std().await;
            let native = crate::file_identity::opened(&file)?;
            let version = media::FileIdentity::of(&file)?;
            let cache = storage.derivatives.clone();
            let cancel = cancelled.clone();
            tokio::task::spawn_blocking(move || {
                let (_permit, _guard, _active, _owner) = (permit, guard, active, source_closed);
                let mut original = Original::new(file);
                cache
                    .1
                    .generate(&root, &media.sha256, tier, &mut original, &cancel, || {
                        let source = schema::safe_below_verified_root(
                            &root,
                            media
                                .path
                                .strip_prefix(root.as_path())
                                .map_err(|_| invalid("Media path escapes workspace"))?,
                        )?;
                        let current = File::open(source)?;
                        if crate::file_identity::opened(&current)? != native
                            || media::FileIdentity::of(&current)? != version
                        {
                            return Err(invalid("Media changed while generating thumbnail"));
                        }
                        Ok(())
                    })
            })
            .await
            .map_err(|_| worker_failed())??
        }
    };
    Ok(opened.map(|(file, bytes)| {
        let file = (!not_modified).then(|| ThumbnailFile {
            file: tokio::fs::File::from_std(file),
            bytes,
            closed: storage.derivatives.1.closed.clone(),
        });
        ThumbnailResponse {
            etag,
            immutable,
            file,
        }
    }))
}
