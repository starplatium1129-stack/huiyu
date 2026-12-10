use super::{Media, invalid, media, schema, unavailable};
mod stage;
use crate::error::{ApiError, Result};
pub use stage::Staged;
pub(super) use stage::recover_staging;
use std::{
    collections::HashMap,
    fs::File,
    io::Seek,
    num::NonZeroUsize,
    path::PathBuf,
    sync::{Arc, Mutex, Weak},
};
use tokio::sync::{Mutex as AsyncMutex, Semaphore};
use tokio_util::sync::CancellationToken;

const WORKERS: u32 = 4;
const CHECKERS: u32 = 16;
const CACHE_CAPACITY: usize = 8192;
pub struct OpenedMedia {
    pub media: Media,
    pub file: tokio::fs::File,
    pub closed: CancellationToken,
    version: media::FileIdentity,
    native: crate::file_identity::Identity,
}
pub(super) struct ReadProof {
    pub(super) native: crate::file_identity::Identity,
    pub(super) version: media::FileIdentity,
    pub(super) bytes: u64,
    pub(super) hash: String,
    pub(super) mime: String,
}
pub(super) struct Verifier {
    workers: Arc<Semaphore>,
    checks: Arc<Semaphore>,
    paths: Mutex<HashMap<PathBuf, Weak<AsyncMutex<()>>>>,
    cache: Mutex<lru::LruCache<PathBuf, ReadProof>>,
    closed: CancellationToken,
}
impl Verifier {
    pub(super) fn remember(&self, path: PathBuf, proof: ReadProof) {
        self.cache.lock().unwrap().put(path, proof);
    }

    pub fn new() -> Self {
        Self {
            workers: Arc::new(Semaphore::new(WORKERS as usize)),
            checks: Arc::new(Semaphore::new(CHECKERS as usize)),
            paths: Mutex::new(HashMap::new()),
            cache: Mutex::new(lru::LruCache::new(
                NonZeroUsize::new(CACHE_CAPACITY).unwrap(),
            )),
            closed: CancellationToken::new(),
        }
    }
    pub(super) async fn check_source_present(
        self: &Arc<Self>,
        root: Arc<PathBuf>,
        source: &Media,
    ) -> Result<bool> {
        let Ok(relative) = source.path.strip_prefix(root.as_path()) else {
            return Err(invalid("Media path escapes workspace"));
        };
        let relative = relative.to_path_buf();
        let path = source.path.clone();
        let expected_bytes = source.total_bytes;
        let permit = tokio::select! { biased;
            _ = self.closed.cancelled() => return Err(unavailable()),
            permit = self.checks.clone().acquire_owned() => permit.map_err(|_| unavailable())?,
        };
        let cancelled = self.closed.child_token();
        let _cancel = cancelled.clone().drop_guard();
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            check(&cancelled)?;
            schema::safe(&root, &relative)?;
            match std::fs::metadata(&path) {
                Ok(meta) if meta.is_file() => Ok(meta.len() == expected_bytes),
                Ok(_) => Ok(false),
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                    Err(ApiError::new(404, "MEDIA_NOT_FOUND", "Media file missing"))
                }
                Err(err) => Err(err.into()),
            }
        })
        .await
        .map_err(|_| unavailable())?
    }
    pub async fn verify(
        self: &Arc<Self>,
        root: Arc<PathBuf>,
        source: Media,
        owner: tokio::sync::mpsc::Sender<super::Work>,
    ) -> Result<OpenedMedia> {
        let lock = {
            let mut paths = self.paths.lock().unwrap();
            paths.retain(|_, value| value.strong_count() > 0);
            match paths.get(&source.path).and_then(Weak::upgrade) {
                Some(lock) => lock,
                None => {
                    let lock = Arc::new(AsyncMutex::new(()));
                    paths.insert(source.path.clone(), Arc::downgrade(&lock));
                    lock
                }
            }
        };
        let guard = tokio::select! { biased;
            _ = self.closed.cancelled() => return Err(unavailable()),
            guard = lock.lock_owned() => guard,
        };
        let cancelled = self.closed.child_token();
        let _cancel = cancelled.clone().drop_guard();
        let known = self.cache.lock().unwrap().contains(&source.path);
        let (source, guard, owner, cached) = if known {
            let permit = tokio::select! { biased;
                _ = self.closed.cancelled() => return Err(unavailable()),
                permit = self.checks.clone().acquire_owned() => permit.map_err(|_| unavailable())?,
            };
            let (verifier, checking_cancel, root) = (self.clone(), cancelled.clone(), root.clone());
            tokio::task::spawn_blocking(move || {
                // Warm gallery and Range reads only need a bounded identity check;
                // they must not queue behind full hashes of unrelated cold media.
                let _permit = permit;
                check(&checking_cancel)?;
                schema::safe(
                    &root,
                    source
                        .path
                        .strip_prefix(root.as_path())
                        .map_err(|_| invalid("Media path escapes workspace"))?,
                )?;
                let file = File::open(&source.path)?;

                let before = media::FileIdentity::of(&file)?;
                let native = crate::file_identity::opened(&file)?;
                let cached = verifier
                    .cache
                    .lock()
                    .unwrap()
                    .get(&source.path)
                    .is_some_and(|proof| {
                        proof.version == before
                            && proof.native == native
                            && proof.bytes == source.total_bytes
                            && proof.hash == source.sha256
                            && proof.mime == source.mime
                    });
                check(&checking_cancel)?;
                // Do not retain an opened file while awaiting a hash slot when
                // identity changed; cold read handles remain bounded by WORKERS.
                let cached = cached.then_some((file, before, native));
                Ok::<_, ApiError>((source, guard, owner, cached))
            })
            .await
            .map_err(|_| unavailable())??
        } else {
            (source, guard, owner, None)
        };
        if let Some((file, version, native)) = cached {
            return Ok(OpenedMedia {
                media: source,
                file: tokio::fs::File::from_std(file),
                closed: self.closed.clone(),
                version,
                native,
            });
        }
        let permit = tokio::select! { biased;
            _ = self.closed.cancelled() => return Err(unavailable()),
            permit = self.workers.clone().acquire_owned() => permit.map_err(|_| unavailable())?,
        };
        let verifier = self.clone();
        tokio::task::spawn_blocking(move || {
            // Retain the path lock and workspace owner across both stages and
            // until a detached hash exits. Close drains both admission pools.
            let (_permit, _guard, _owner) = (permit, guard, owner);
            check(&cancelled)?;
            schema::safe(
                &root,
                source
                    .path
                    .strip_prefix(root.as_path())
                    .map_err(|_| invalid("Media path escapes workspace"))?,
            )?;
            let mut file = File::open(&source.path)?;
            let before = media::FileIdentity::of(&file)?;
            let native = crate::file_identity::opened(&file)?;

            let (bytes, hash, mime) = media::hash_opened(&mut file, || check(&cancelled))?;
            let current = File::open(&source.path)?;
            if bytes != source.total_bytes
                || hash != source.sha256
                || mime.as_deref() != Some(&source.mime)
                || media::FileIdentity::of(&file)? != before
                || media::FileIdentity::of(&current)? != before
                || crate::file_identity::opened(&file)? != native
                || crate::file_identity::opened(&current)? != native
            {
                return Err(ApiError::new(
                    409,
                    "MEDIA_INVALID",
                    "Media digest, type or file identity changed",
                ));
            }
            check(&cancelled)?;
            verifier.remember(
                source.path.clone(),
                ReadProof {
                    native: native.clone(),
                    version: before.clone(),
                    bytes,
                    hash,
                    mime: source.mime.clone(),
                },
            );
            file.rewind()?;
            Ok(OpenedMedia {
                media: source,
                file: tokio::fs::File::from_std(file),
                closed: verifier.closed.clone(),
                version: before,
                native,
            })
        })
        .await
        .map_err(|_| unavailable())?
    }
    pub async fn finish(
        &self,
        root: Arc<PathBuf>,
        source: OpenedMedia,
        current: Media,
        owner: tokio::sync::mpsc::Sender<super::Work>,
    ) -> Result<()> {
        let changed = || ApiError::new(409, "MEDIA_INVALID", "Media changed during download");
        if source.media.path != current.path
            || source.media.sha256 != current.sha256
            || source.media.total_bytes != current.total_bytes
            || source.media.mime != current.mime
        {
            return Err(changed());
        }
        let cancelled = self.closed.child_token();
        let _cancel = cancelled.clone().drop_guard();
        let permit = tokio::select! { biased;
            _ = self.closed.cancelled() => return Err(unavailable()),
            permit = self.checks.clone().acquire_owned() => permit.map_err(|_| unavailable())?,
        };
        let file = source.file.into_std().await;
        tokio::task::spawn_blocking(move || {
            // A slow consumer holds no checker slot. Only this final metadata
            // worker owns the permit, even if its HTTP waiter disconnects.
            let (_permit, _owner) = (permit, owner);
            check(&cancelled)?;
            schema::safe(
                &root,
                current
                    .path
                    .strip_prefix(root.as_path())
                    .map_err(|_| invalid("Media path escapes workspace"))?,
            )?;
            let current = File::open(&current.path)?;
            if media::FileIdentity::of(&file)? != source.version
                || media::FileIdentity::of(&current)? != source.version
                || crate::file_identity::opened(&file)? != source.native
                || crate::file_identity::opened(&current)? != source.native
            {
                return Err(changed());
            }
            check(&cancelled)
        })
        .await
        .map_err(|_| unavailable())?
    }
    pub async fn close(&self) {
        self.closed.cancel();
        // Pending async waiters observe cancellation; detached metadata checks
        // and hashes retain their respective permits until filesystem work ends.
        let _drained = tokio::join!(
            self.checks.acquire_many(CHECKERS),
            self.workers.acquire_many(WORKERS),
        );
    }
}

fn check(cancelled: &CancellationToken) -> Result<()> {
    if cancelled.is_cancelled() {
        Err(unavailable())
    } else {
        Ok(())
    }
}
