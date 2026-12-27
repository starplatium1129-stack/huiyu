use super::*;
use crate::resources::manifest::{Entry, VerifiedFile};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs::OpenOptions,
    io::{Read, Write},
    path::Path,
    sync::atomic::{AtomicU64, Ordering},
    time::Instant,
};

pub(in crate::resources) struct ProgressThrottle {
    started: Instant,
    last_ms: AtomicU64,
    interval_ms: u64,
}

impl ProgressThrottle {
    pub(in crate::resources) fn new(interval_ms: u64) -> Self {
        Self {
            started: Instant::now(),
            last_ms: AtomicU64::new(0),
            interval_ms,
        }
    }

    pub(in crate::resources) fn should_emit(&self) -> bool {
        let now = self.started.elapsed().as_millis() as u64;
        loop {
            let prev = self.last_ms.load(Ordering::Relaxed);
            if prev != 0 && now.saturating_sub(prev) < self.interval_ms {
                return false;
            }
            let next = now.max(1);
            if self
                .last_ms
                .compare_exchange_weak(prev, next, Ordering::Relaxed, Ordering::Relaxed)
                .is_ok()
            {
                return true;
            }
        }
    }
}

pub(in crate::resources) fn pool(jobs: usize) -> Result<rayon::ThreadPool> {
    let threads = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
        .clamp(2, 8)
        .min(jobs.max(1));
    rayon::ThreadPoolBuilder::new()
        .num_threads(threads)
        .build()
        .map_err(|err| Error::new("RESOURCE_IO", format!("Failed to build copy pool: {err}")))
}

/// Pre-creates `parts` and every unique parent directory under `tree` once on the
/// caller thread so parallel copy workers never contend on `create_dir_all`.
pub(in crate::resources) fn prepare_dirs<'a>(
    tree: &Path,
    parts: &Path,
    relative_paths: impl IntoIterator<Item = &'a str>,
) -> Result<()> {
    fs::ensure(tree)?;
    fs::ensure(parts)?;
    let mut parents = HashSet::new();
    for rel in relative_paths {
        fs::relative(rel)?;
        if let Some((parent, _)) = rel.rsplit_once('/') {
            parents.insert(parent);
        }
    }
    let mut sorted: Vec<&str> = parents.into_iter().collect();
    sorted.sort_unstable();
    for parent in sorted {
        fs::ensure(&fs::child(tree, parent)?)?;
    }
    Ok(())
}

pub(in crate::resources) fn entry(
    op: &Operation,
    source_root: &Path,
    tree: &Path,
    parts: &Path,
    entry: &Entry,
    dirs_prepared: bool,
    throttle: Option<&ProgressThrottle>,
) -> Result<VerifiedFile> {
    cancelled(&op.cancel)?;
    let target = fs::child(tree, &entry.path)?;
    if let Some(verified) = fs::file_matches_verified_below_root(tree, entry, &op.cancel)? {
        if throttle.is_none_or(ProgressThrottle::should_emit) {
            op.event("copy-reused", json!({"path":entry.path}))?;
        }
        return Ok(verified);
    }
    fs::space(&op.ctx.store, entry.bytes.saturating_add(65536))?;
    let (source, stat) = fs::safe_below_root(source_root, &entry.path, false, false)?
        .ok_or_else(|| Error::new("CONTENT_INVALID", "Source file missing"))?;
    if !stat.is_file() || stat.len() != entry.bytes {
        return Err(Error::new(
            "CONTENT_INVALID",
            "Source size changed before copy",
        ));
    }
    let mut input =
        fs::open_checked_below_root(source_root, &entry.path, &source, entry.bytes, false, &stat)?;
    if !dirs_prepared {
        fs::ensure(target.parent().unwrap())?;
        fs::ensure(parts)?;
    }
    let partial = parts.join(format!("{}.part", crate::resources::digest(&entry.path)));
    fs::remove(&partial)?;
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // Block external writers while streaming and hashing into the staging partial file.
        options.share_mode(0x1 | 0x4);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut output = options.open(&partial)?;
    let partial_id = crate::file_identity::opened(&output)?;
    let mut hash = Sha256::new();
    let mut bytes = vec![0; entry.bytes.saturating_add(1).min(512 * 1024) as usize];
    let mut total = 0_u64;
    loop {
        cancelled(&op.cancel)?;
        let count = input.read(&mut bytes)?;
        if count == 0 {
            break;
        }
        total += count as u64;
        if total > entry.bytes {
            return Err(Error::new("CONTENT_INVALID", "Source grew during copy"));
        }
        hash.update(&bytes[..count]);
        output.write_all(&bytes[..count])?;
        if throttle.is_none_or(ProgressThrottle::should_emit) {
            op.event(
                "copy-progress",
                json!({"path":entry.path,"bytes":total,"total":entry.bytes}),
            )?;
        }
    }
    if total != entry.bytes || hex::encode(hash.finalize()) != entry.sha256 {
        return Err(Error::new(
            "CONTENT_INVALID",
            "Copied bytes differ from approved manifest",
        ));
    }
    output.flush()?;
    if crate::file_identity::opened(&output)? != partial_id
        || output.metadata()?.len() != entry.bytes
    {
        return Err(Error::new(
            "CONTENT_INVALID",
            "Copied output changed during write",
        ));
    }
    let verified = VerifiedFile::of(&output, entry.sha256.clone())?;
    drop(output);
    drop(input);
    fs::remove(&target)?;
    std::fs::rename(partial, &target)?;
    if throttle.is_none_or(ProgressThrottle::should_emit) {
        op.event("copied", json!({"path":entry.path}))?;
    }
    Ok(verified)
}

/// Copies a local file whose expected digest is not fixed ahead of time (such as
/// an editable local showcase image) in a single streaming read+hash+write pass,
/// returning both its manifest `Entry` and its `VerifiedFile` receipt.
#[allow(clippy::too_many_arguments)]
pub(in crate::resources) fn snapshot_entry(
    op: &Operation,
    source_root: &Path,
    tree: &Path,
    parts: &Path,
    relative_path: &str,
    max_bytes: u64,
    dirs_prepared: bool,
    throttle: Option<&ProgressThrottle>,
) -> Result<(Entry, VerifiedFile)> {
    cancelled(&op.cancel)?;
    fs::relative(relative_path)?;
    let (source, stat) = fs::safe_below_root(source_root, relative_path, false, false)?
        .ok_or_else(|| Error::new("CONTENT_INVALID", "Source file missing"))?;
    if !stat.is_file() || stat.len() > max_bytes {
        return Err(Error::new("METADATA_INVALID", "File exceeds limit"));
    }
    let expected_len = stat.len();
    fs::space(&op.ctx.store, expected_len.saturating_add(65536))?;
    let mut input = fs::open_checked_below_root(
        source_root,
        relative_path,
        &source,
        expected_len,
        false,
        &stat,
    )?;
    let target = fs::child(tree, relative_path)?;
    if !dirs_prepared {
        fs::ensure(target.parent().unwrap())?;
        fs::ensure(parts)?;
    }
    let partial = parts.join(format!("{}.part", crate::resources::digest(relative_path)));
    fs::remove(&partial)?;
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.share_mode(0x1 | 0x4);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut output = options.open(&partial)?;
    let partial_id = crate::file_identity::opened(&output)?;
    let mut hash = Sha256::new();
    let mut bytes = vec![0; expected_len.saturating_add(1).min(512 * 1024) as usize];
    let mut total = 0_u64;
    loop {
        cancelled(&op.cancel)?;
        let count = input.read(&mut bytes)?;
        if count == 0 {
            break;
        }
        total += count as u64;
        if total > expected_len || total > max_bytes {
            return Err(Error::new("CONTENT_INVALID", "Source grew during copy"));
        }
        hash.update(&bytes[..count]);
        output.write_all(&bytes[..count])?;
        if throttle.is_none_or(ProgressThrottle::should_emit) {
            op.event(
                "copy-progress",
                json!({"path":relative_path,"bytes":total,"total":expected_len}),
            )?;
        }
    }
    if total != expected_len {
        return Err(Error::new(
            "CONTENT_INVALID",
            "Source shrank during copy",
        ));
    }
    let sha256 = hex::encode(hash.finalize());
    output.flush()?;
    if crate::file_identity::opened(&output)? != partial_id || output.metadata()?.len() != total {
        return Err(Error::new(
            "CONTENT_INVALID",
            "Copied output changed during write",
        ));
    }
    let verified = VerifiedFile::of(&output, sha256.clone())?;
    drop(output);
    drop(input);
    fs::remove(&target)?;
    std::fs::rename(partial, &target)?;
    if throttle.is_none_or(ProgressThrottle::should_emit) {
        op.event("copied", json!({"path":relative_path}))?;
    }
    Ok((
        Entry {
            path: relative_path.into(),
            bytes: total,
            sha256,
        },
        verified,
    ))
}
