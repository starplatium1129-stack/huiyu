//! Local receipts for files that have already passed full verification.
use crate::{
    error::{ApiError, Result},
    file_identity,
    verified_file::{FileLease, check_parents, reparse},
};
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use std::{
    collections::HashMap,
    ffi::OsStr,
    fs::{self, File},
    io::{self, BufWriter, Read, Seek, Write},
    path::{Path, PathBuf},
    sync::{Arc, LazyLock, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};
use tokio_util::sync::CancellationToken;

const MAX_ENTRIES: usize = 512;
const MAX_JSON: usize = 100_000;
const CACHE_FILE: &str = "fast-trust-v1.json";
static CACHE: LazyLock<Mutex<Cache>> = LazyLock::new(|| Mutex::new(Cache::default()));

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Fingerprint {
    bytes: u64,
    mtime_ns: i128,
    changed_ns: i128,
    id: file_identity::FileId,
}

fn nanos(time: SystemTime) -> i128 {
    match time.duration_since(UNIX_EPOCH) {
        Ok(duration) => duration.as_nanos() as i128,
        Err(error) => -(error.duration().as_nanos() as i128),
    }
}

impl Fingerprint {
    pub fn of(file: &File) -> io::Result<Self> {
        let id = file_identity::file(file)?;
        let metadata = file.metadata()?;
        Ok(Self {
            bytes: metadata.len(),
            mtime_ns: nanos(metadata.modified()?),
            changed_ns: file_identity::change_time_ns(file)?,
            id,
        })
    }

    /// Moving the file itself can advance its change time on publication.
    pub fn same_after_rename(&self, other: &Self) -> bool {
        self.id == other.id && self.bytes == other.bytes && self.mtime_ns == other.mtime_ns
    }

    pub fn bytes(&self) -> u64 {
        self.bytes
    }

    pub fn mtime_ns(&self) -> i128 {
        self.mtime_ns
    }

    pub fn changed_ns(&self) -> i128 {
        self.changed_ns
    }

    pub fn file_id(&self) -> file_identity::FileId {
        self.id
    }
}

#[derive(Serialize, Deserialize)]
struct Receipt {
    canonical_path: String,
    fingerprint: Fingerprint,
    sha256: String,
    recorded_ns: i128,
    graph_model: Option<String>,
}

#[derive(Clone)]
struct Disk {
    path: PathBuf,
    key: [u8; 32],
    persist_lock: Arc<Mutex<u64>>,
}

#[derive(Default)]
struct Cache {
    entries: HashMap<String, Receipt>,
    disk: Option<Disk>,
    version: u64,
}

#[derive(Serialize, Deserialize)]
struct Document<T> {
    receipts: Vec<T>,
    mac: String,
}

impl Disk {
    fn authenticate_raw(&self, raw_receipts: &[u8]) -> Hmac<Sha256> {
        let mut mac = Hmac::<Sha256>::new_from_slice(&self.key).expect("fixed-size HMAC key");
        mac.update(b"huiyu-fast-trust-v1\0");
        mac.update(raw_receipts);
        mac
    }

    fn authenticate(&self, receipts: &[impl Serialize]) -> serde_json::Result<Hmac<Sha256>> {
        Ok(self.authenticate_raw(&serde_json::to_vec(receipts)?))
    }

    fn read(&self) -> Option<HashMap<String, Receipt>> {
        let lease = FileLease::open(&self.path).ok()?;
        let mut bytes = Vec::new();
        lease
            .file
            .take(MAX_JSON as u64 + 1)
            .read_to_end(&mut bytes)
            .ok()?;
        if bytes.len() > MAX_JSON {
            return None;
        }
        let doc: Document<Receipt> = serde_json::from_slice(&bytes).ok()?;
        if doc.receipts.len() > MAX_ENTRIES {
            return None;
        }
        self.authenticate(&doc.receipts)
            .ok()?
            .verify_slice(&hex::decode(doc.mac).ok()?)
            .ok()?;
        Some(
            doc.receipts
                .into_iter()
                .map(|receipt| (receipt.canonical_path.clone(), receipt))
                .collect(),
        )
    }

    fn persist_raw(&self, raw_receipts: &[u8]) -> io::Result<()> {
        check_parents(&self.path)?;
        #[cfg(windows)]
        let _pins = crate::verified_file::pin_parents(&self.path)?;
        match fs::symlink_metadata(&self.path) {
            Ok(meta) if meta.is_file() && !reparse(&meta) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Ok(_) => return Err(io::Error::other("Unsafe trust receipt destination")),
            Err(error) => return Err(error),
        }
        let mac = hex::encode(self.authenticate_raw(raw_receipts).finalize().into_bytes());
        let mut temp = tempfile::NamedTempFile::new_in(self.path.parent().expect("cache parent"))?;
        {
            let mut writer = BufWriter::new(&mut temp);
            writer.write_all(b"{\"receipts\":")?;
            writer.write_all(raw_receipts)?;
            writer.write_all(b",\"mac\":\"")?;
            writer.write_all(mac.as_bytes())?;
            writer.write_all(b"\"}")?;
            writer.flush()?;
        }
        temp.as_file().sync_all()?;
        temp.persist(&self.path).map_err(|error| error.error)?;
        Ok(())
    }

    #[cfg(test)]
    fn persist(&self, receipts: Vec<&Receipt>) -> io::Result<()> {
        let raw = serde_json::to_vec(&receipts).map_err(io::Error::other)?;
        self.persist_raw(&raw)
    }
}

impl Cache {
    fn stage_insert(&mut self, receipt: Receipt) -> Option<(Disk, u64, Vec<u8>)> {
        self.stage_insert_many(std::iter::once(receipt))
    }

    fn stage_insert_many(
        &mut self,
        receipts: impl IntoIterator<Item = Receipt>,
    ) -> Option<(Disk, u64, Vec<u8>)> {
        let mut added = false;
        for receipt in receipts {
            self.entries.insert(receipt.canonical_path.clone(), receipt);
            added = true;
        }
        if !added {
            return None;
        }
        let mut ordered: Vec<_> = self.entries.values().collect();
        ordered.sort_unstable_by_key(|receipt| std::cmp::Reverse(receipt.recorded_ns));
        let mut remaining = MAX_JSON - 128;
        let mut raw_receipts = Vec::with_capacity((ordered.len().min(MAX_ENTRIES) * 256).min(MAX_JSON));
        raw_receipts.push(b'[');
        let mut keep = 0usize;
        let mut item_buf = Vec::with_capacity(256);
        for receipt in ordered.iter().take(MAX_ENTRIES) {
            item_buf.clear();
            if serde_json::to_writer(&mut item_buf, receipt).is_err() {
                break;
            }
            let size = item_buf.len() + 1;
            if size > remaining {
                break;
            }
            remaining -= size;
            if keep > 0 {
                raw_receipts.push(b',');
            }
            raw_receipts.extend_from_slice(&item_buf);
            keep += 1;
        }
        raw_receipts.push(b']');
        let evicted: Vec<_> = ordered
            .drain(keep..)
            .map(|receipt| receipt.canonical_path.clone())
            .collect();
        for key in evicted {
            self.entries.remove(&key);
        }
        self.version = self.version.wrapping_add(1);
        self.disk
            .as_ref()
            .map(|disk| (disk.clone(), self.version, raw_receipts))
    }
}

fn persist_staged(staged: Option<(Disk, u64, Vec<u8>)>) {
    let Some((disk, version, raw_receipts)) = staged else {
        return;
    };
    let mut last_written = disk
        .persist_lock
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if version > *last_written && disk.persist_raw(&raw_receipts).is_ok() {
        *last_written = version;
    }
}

pub fn init(runtime_root: &Path, cache_root: &Path) {
    // Startup already owns the gateway lock for this runtime root.
    // Keep lightweight signing key in runtime_root/state while placing cache in cache_root.
    let path = cache_root.join(CACHE_FILE);
    let key_path = runtime_root.join("state/fast-trust-v1.key");
    let Some(key) = prepare_directory(&key_path)
        .ok()
        .and_then(|()| load_key(&key_path))
    else {
        return;
    };
    if prepare_directory(&path).is_err() {
        return;
    }
    let disk = Disk {
        path,
        key,
        persist_lock: Arc::new(Mutex::new(0)),
    };
    let entries = disk.read().unwrap_or_default();
    let mut cache = CACHE
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    *cache = Cache {
        entries,
        disk: Some(disk),
        version: 0,
    };
}

fn prepare_directory(file: &Path) -> io::Result<()> {
    let directory = file.parent().expect("cache directory");
    check_parents(directory)?;
    #[cfg(windows)]
    let _pins = crate::verified_file::pin_parents(directory)?;
    match fs::create_dir(directory) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
        Err(error) => return Err(error),
    }
    check_parents(file)
}

fn load_key(path: &Path) -> Option<[u8; 32]> {
    check_parents(path).ok()?;
    #[cfg(windows)]
    let _pins = crate::verified_file::pin_parents(path).ok()?;
    if fs::symlink_metadata(path).is_err_and(|error| error.kind() == io::ErrorKind::NotFound) {
        let mut temp = tempfile::NamedTempFile::new_in(path.parent()?).ok()?;
        temp.write_all(uuid::Uuid::new_v4().as_bytes()).ok()?;
        temp.write_all(uuid::Uuid::new_v4().as_bytes()).ok()?;
        temp.as_file().sync_all().ok()?;
        // Another process may already have created the key.
        let _ = temp.persist_noclobber(path);
    }
    let lease = FileLease::open(path).ok()?;
    if file_identity::file(&lease.file).ok()?.links != 1 || lease.file.metadata().ok()?.len() != 32
    {
        return None;
    }
    let mut key = [0; 32];
    (&lease.file).read_exact(&mut key).ok()?;
    Some(key)
}

fn canonical_path(path: &Path) -> io::Result<String> {
    check_parents(path)?;
    let meta = fs::symlink_metadata(path)?;
    if !meta.is_file() || reparse(&meta) {
        return Err(io::Error::other("Unsafe trust receipt source"));
    }
    let path = path.canonicalize()?;
    let path = path
        .to_str()
        .ok_or_else(|| io::Error::other("Path is not UTF-8"))?;
    Ok(if cfg!(windows) {
        path.to_lowercase()
    } else {
        path.to_owned()
    })
}

pub fn strict() -> bool {
    std::env::var_os("AICS_STRICT_HASH").as_deref() == Some(OsStr::new("1"))
}

pub fn verify_or_trust(
    path: &Path,
    file: &mut File,
    expected_sha: Option<&str>,
    cancel: &CancellationToken,
) -> Result<String> {
    verify(&CACHE, path, file, expected_sha, cancel, strict())
}

fn verify(
    cache: &Mutex<Cache>,
    path: &Path,
    file: &mut File,
    expected_sha: Option<&str>,
    cancel: &CancellationToken,
    strict: bool,
) -> Result<String> {
    stopped(cancel)?;
    let canonical = canonical_path(path)?;
    let fingerprint = Fingerprint::of(file)?;
    if !strict && let Some(sha) = lookup(cache, &canonical, &fingerprint, expected_sha, None) {
        return Ok(sha);
    }
    let actual = full_sha256(file, cancel)?;
    if Fingerprint::of(file)? != fingerprint
        || expected_sha.is_some_and(|expected| actual != expected)
    {
        return Err(ApiError::new(
            409,
            "NATIVE_INTEGRITY_FAILED",
            format!("原生文件已更改或 SHA-256 不符：{}", path.display()),
        ));
    }
    insert(cache, canonical, fingerprint, &actual, None);
    Ok(actual)
}

pub fn full_sha256(file: &mut File, cancel: &CancellationToken) -> Result<String> {
    let mut hash = aws_lc_rs::digest::Context::new(&aws_lc_rs::digest::SHA256);
    let mut buffer = vec![0; 1024 * 1024];
    file.rewind()?;
    loop {
        stopped(cancel)?;
        let count = file.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        hash.update(&buffer[..count]);
    }
    file.rewind()?;
    Ok(hex::encode(hash.finish().as_ref()))
}

fn stopped(cancel: &CancellationToken) -> Result<()> {
    if cancel.is_cancelled() {
        return Err(ApiError::new(499, "ABORT_ERR", "文件校验已取消"));
    }
    Ok(())
}

fn insert(
    cache: &Mutex<Cache>,
    canonical_path: String,
    fingerprint: Fingerprint,
    sha256: &str,
    graph_model: Option<&str>,
) {
    let staged = cache
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .stage_insert(Receipt {
            canonical_path,
            fingerprint,
            sha256: sha256.to_owned(),
            recorded_ns: nanos(SystemTime::now()),
            graph_model: graph_model.map(str::to_owned),
        });
    persist_staged(staged);
}

fn lookup(
    cache: &Mutex<Cache>,
    canonical: &str,
    fingerprint: &Fingerprint,
    expected: Option<&str>,
    graph_model: Option<&str>,
) -> Option<String> {
    let cache = cache
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let receipt = cache.entries.get(canonical)?;
    (receipt.graph_model.as_deref() == graph_model
        && receipt.fingerprint == *fingerprint
        && expected.is_none_or(|sha| sha == receipt.sha256))
    .then(|| receipt.sha256.clone())
}

/// Seed using the fingerprint of the same file that passed install verification.
pub fn record_verified(path: &Path, sha256: &str, fingerprint: &Fingerprint) {
    record(path, sha256, fingerprint, None);
}

/// Seed multiple verified files from a single install batch with one atomic persist.
pub fn record_verified_batch<'a>(
    items: impl IntoIterator<Item = (&'a Path, &'a str, &'a Fingerprint)>,
) {
    let now = nanos(SystemTime::now());
    let mut receipts = Vec::new();
    for (idx, (path, sha256, fingerprint)) in items.into_iter().enumerate() {
        if let Ok(lease) = FileLease::open(path)
            && Fingerprint::of(&lease.file).is_ok_and(|current| current == *fingerprint)
            && let Ok(canonical_path) = canonical_path(path)
        {
            receipts.push(Receipt {
                canonical_path,
                fingerprint: fingerprint.clone(),
                sha256: sha256.to_owned(),
                recorded_ns: now + idx as i128,
                graph_model: None,
            });
        }
    }
    if !receipts.is_empty() {
        let staged = CACHE
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .stage_insert_many(receipts);
        persist_staged(staged);
    }
}

/// Check whether an already-opened, read-locked file matches a persisted trust receipt.
pub fn trusted_open_file(path: &Path, file: &File, expected_sha: &str) -> bool {
    if strict() {
        return false;
    }
    let (Ok(canonical), Ok(fingerprint)) = (canonical_path(path), Fingerprint::of(file)) else {
        return false;
    };
    fingerprint.id.links == 1
        && lookup(&CACHE, &canonical, &fingerprint, Some(expected_sha), None).is_some()
}

pub fn record_graph(
    path: &Path,
    sha256: &str,
    fingerprint: &Fingerprint,
    model_sha256: &str,
) {
    record(path, sha256, fingerprint, Some(model_sha256));
}

fn record(path: &Path, sha256: &str, fingerprint: &Fingerprint, graph_model: Option<&str>) {
    if let Ok(lease) = FileLease::open(path)
        && Fingerprint::of(&lease.file).is_ok_and(|current| current == *fingerprint)
        && let Ok(path) = canonical_path(path)
    {
        insert(&CACHE, path, fingerprint.clone(), sha256, graph_model);
    }
}

pub fn trusted_graph(path: &Path, file: &File, model_sha256: &str) -> bool {
    let (Ok(path), Ok(fingerprint)) = (canonical_path(path), Fingerprint::of(file)) else {
        return false;
    };
    fingerprint.id.links == 1
        && lookup(&CACHE, &path, &fingerprint, None, Some(model_sha256)).is_some()
}

fn lookup_fingerprint(path: &Path, sha256: &str) -> Option<Fingerprint> {
    let lease = FileLease::open(path).ok()?;
    let canonical = canonical_path(path).ok()?;
    let fingerprint = Fingerprint::of(&lease.file).ok()?;
    lookup(&CACHE, &canonical, &fingerprint, Some(sha256), None).map(|_| fingerprint)
}

/// Metadata-bound receipt lookup for passive status; never reads file contents.
pub fn has_file_receipt(path: &Path, sha256: &str) -> bool {
    lookup_fingerprint(path, sha256).is_some()
}

/// Returns the live handle fingerprint when the file matches an HMAC-verified
/// local receipt and strict hashing is disabled; never reads file contents.
pub fn trusted_fingerprint(path: &Path, sha256: &str) -> Option<Fingerprint> {
    if strict() {
        return None;
    }
    lookup_fingerprint(path, sha256)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::SeekFrom;

    fn digest(bytes: &[u8]) -> String {
        hex::encode(aws_lc_rs::digest::digest(&aws_lc_rs::digest::SHA256, bytes).as_ref())
    }

    #[test]
    fn hashes_once_reuses_without_reading_and_forces_full_strict_verification() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("model.onnx");
        fs::write(&path, b"weights").unwrap();
        let cache = Mutex::new(Cache::default());
        let sha = digest(b"weights");
        let cancel = CancellationToken::new();
        let mut file = FileLease::open(&path).unwrap();
        assert_eq!(
            verify(&cache, &path, &mut file.file, Some(&sha), &cancel, false).unwrap(),
            sha
        );
        assert_eq!(cache.lock().unwrap().entries.len(), 1);
        file.file.seek(SeekFrom::Start(3)).unwrap();
        assert_eq!(
            verify(&cache, &path, &mut file.file, Some(&sha), &cancel, false).unwrap(),
            sha
        );
        assert_eq!(file.file.stream_position().unwrap(), 3);
        assert_eq!(
            verify(&cache, &path, &mut file.file, Some(&sha), &cancel, true).unwrap(),
            sha
        );
        assert_eq!(file.file.stream_position().unwrap(), 0);
        drop(file);
        let old = fs::metadata(&path).unwrap().modified().unwrap();
        let mut changed = fs::OpenOptions::new().write(true).open(&path).unwrap();
        changed.write_all(b"changed").unwrap();
        changed.set_modified(old).unwrap();
        drop(changed);
        let mut file = FileLease::open(&path).unwrap();
        let error = verify(&cache, &path, &mut file.file, Some(&sha), &cancel, false).unwrap_err();
        assert_eq!(error.code, "NATIVE_INTEGRITY_FAILED");
        assert_eq!(
            cache
                .lock()
                .unwrap()
                .entries
                .values()
                .next()
                .unwrap()
                .sha256,
            sha
        );
    }

    #[test]
    fn authenticates_persisted_receipts_and_recovers_from_corruption() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("model.onnx");
        fs::write(&path, b"weights").unwrap();
        let disk = Disk {
            path: dir.path().join(CACHE_FILE),
            key: [7; 32],
            persist_lock: Arc::new(Mutex::new(0)),
        };
        let cache = Mutex::new(Cache {
            entries: HashMap::new(),
            disk: Some(disk),
            version: 0,
        });
        let mut lease = FileLease::open(&path).unwrap();
        let sha = verify(
            &cache,
            &path,
            &mut lease.file,
            None,
            &CancellationToken::new(),
            false,
        )
        .unwrap();
        let slot = cache.lock().unwrap();
        let disk = slot.disk.as_ref().unwrap();
        let reloaded = disk.read().unwrap();
        assert_eq!(reloaded[&canonical_path(&path).unwrap()].sha256, sha);
        let changed = fs::read_to_string(&disk.path)
            .unwrap()
            .replace(&sha, &digest(b"forged"));
        fs::write(&disk.path, changed).unwrap();
        assert!(disk.read().is_none());
        fs::write(&disk.path, b"broken json").unwrap();
        assert!(disk.read().is_none());
    }

    #[test]
    fn rejects_symlinked_sources_and_receipt_files() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("source");
        let link = dir.path().join(CACHE_FILE);
        fs::write(&source, b"weights").unwrap();
        #[cfg(windows)]
        if let Err(error) = std::os::windows::fs::symlink_file(&source, &link) {
            assert_eq!(error.raw_os_error(), Some(1314), "{error}");
            return;
        }
        #[cfg(unix)]
        std::os::unix::fs::symlink(&source, &link).unwrap();
        let mut file = File::open(&source).unwrap();
        assert!(
            verify(
                &Mutex::default(),
                &link,
                &mut file,
                None,
                &CancellationToken::new(),
                false
            )
            .is_err()
        );
        let disk = Disk {
            path: link,
            key: [7; 32],
            persist_lock: Arc::new(Mutex::new(0)),
        };
        assert!(disk.read().is_none());
        assert!(disk.persist(Vec::new()).is_err());
        assert_eq!(fs::read(source).unwrap(), b"weights");
    }

    #[test]
    fn strict_hash_environment_disables_receipt_hits() {
        const CHILD: &str = "AICS_STRICT_HASH_TEST_CHILD";
        if std::env::var_os(CHILD).is_none() {
            let result = std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "fast_trust::tests::strict_hash_environment_disables_receipt_hits",
                ])
                .env(CHILD, "1")
                .env("AICS_STRICT_HASH", "1")
                .output()
                .unwrap();
            assert!(
                result.status.success(),
                "{}",
                String::from_utf8_lossy(&result.stdout)
            );
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("model.bin");
        fs::write(&path, b"weights").unwrap();
        let mut lease = FileLease::open(&path).unwrap();
        let cancel = CancellationToken::new();
        let sha = verify_or_trust(&path, &mut lease.file, None, &cancel).unwrap();
        assert!(has_file_receipt(&path, &sha));
        lease.file.seek(SeekFrom::Start(3)).unwrap();
        assert_eq!(
            verify_or_trust(&path, &mut lease.file, None, &cancel).unwrap(),
            sha
        );
        assert_eq!(lease.file.stream_position().unwrap(), 0);
    }
}
