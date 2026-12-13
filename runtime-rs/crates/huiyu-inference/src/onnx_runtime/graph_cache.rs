use super::{FileLease, RuntimeKind, check_parents, ort_error, reparse, stopped};
use crate::{
    error::Result,
    fast_trust::{self, Fingerprint},
};
use ort::session::{
    Session,
    builder::{GraphOptimizationLevel, SessionBuilder},
};
use std::{
    fs, io,
    path::{Path, PathBuf},
    sync::Mutex,
};
use tokio_util::sync::CancellationToken;

const MAX_MODEL_BYTES: u64 = 600 * 1024 * 1024;
const MIN_FREE_BYTES: u64 = 4 * 1024 * 1024 * 1024;
const MAX_GRAPHS: usize = 2;
static CACHE_WRITE: Mutex<()> = Mutex::new(());

pub(super) struct GraphCache {
    directory: PathBuf,
    runtime: &'static str,
    #[cfg(windows)]
    _pins: Vec<fs::File>,
}

impl GraphCache {
    pub(super) fn open(models_root: &Path, model_bytes: u64, runtime: RuntimeKind) -> Option<Self> {
        // The output embeds weights. Keep at most two graphs per model root,
        // with a size limit for both the input and the serialized graph.
        if model_bytes > MAX_MODEL_BYTES {
            return None;
        }
        let directory = models_root.join("_runners/.graph-cache");
        check_parents(&directory).ok()?;
        #[cfg(windows)]
        let _parents = super::pin_parents(&directory).ok()?;
        match fs::create_dir(&directory) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            Err(_) => return None,
        }
        check_parents(&directory.join("graph.ort")).ok()?;
        #[cfg(windows)]
        let pins = super::pin_parents(&directory.join("graph.ort")).ok()?;
        Some(Self {
            directory,
            runtime: runtime.id(),
            #[cfg(windows)]
            _pins: pins,
        })
    }

    fn path(&self, sha256: &str, ep: &str) -> Option<PathBuf> {
        if sha256.len() != 64
            || !sha256.bytes().all(|byte| byte.is_ascii_hexdigit())
            || !matches!(ep, "cpu" | "directml" | "webgpu")
        {
            return None;
        }
        Some(
            self.directory
                .join(format!("{}-{}-{ep}.ort", &sha256[..16], self.runtime)),
        )
    }

    fn stage(&self, target: &Path) -> Option<tempfile::NamedTempFile> {
        check_parents(target).ok()?;
        if fs::symlink_metadata(target).is_ok()
            || crate::resources::available_space(&self.directory).ok()? <= MIN_FREE_BYTES
        {
            return None;
        }
        let mut previous = Vec::new();
        for entry in fs::read_dir(&self.directory).ok()?.flatten() {
            let name = entry.file_name();
            let Some(name) = name.to_str() else { continue };
            if let Some((prefix, suffix)) = name.split_once('-')
                && prefix.len() == 16
                && prefix.bytes().all(|byte| byte.is_ascii_hexdigit())
                && suffix.starts_with("ort-")
                && ["-cpu.ort", "-directml.ort", "-webgpu.ort"]
                    .iter()
                    .any(|ending| suffix.ends_with(ending))
                && let Ok(meta) = fs::symlink_metadata(entry.path())
                && meta.is_file()
                && !reparse(&meta)
            {
                previous.push((meta.modified().ok(), entry.path()));
            }
        }
        previous.sort();
        let remove_count = (previous.len() + 1).saturating_sub(MAX_GRAPHS);
        for (_, path) in previous.into_iter().take(remove_count) {
            remove_regular(&path).ok()?;
        }
        tempfile::Builder::new()
            .prefix(".staged-")
            .suffix(".ort")
            .tempfile_in(&self.directory)
            .ok()
    }
}

fn remove_regular(path: &Path) -> io::Result<()> {
    check_parents(path)?;
    let metadata = fs::symlink_metadata(path)?;
    if !metadata.is_file() || reparse(&metadata) {
        return Err(io::Error::other("Unsafe graph cache entry"));
    }
    fs::remove_file(path)
}

fn publish(
    mut temp: tempfile::NamedTempFile,
    target: &Path,
    model_sha256: &str,
    cancel: &CancellationToken,
) -> Option<()> {
    let fingerprint = Fingerprint::of(temp.as_file()).ok()?;
    let bytes = temp.as_file().metadata().ok()?.len();
    if bytes == 0 || bytes > MAX_MODEL_BYTES {
        return None;
    }
    let sha256 = fast_trust::full_sha256(temp.as_file_mut(), cancel).ok()?;
    if Fingerprint::of(temp.as_file()).ok()? != fingerprint {
        return None;
    }
    check_parents(target).ok()?;
    let published = temp.persist_noclobber(target).ok()?;
    let final_stamp = Fingerprint::of(&published).ok()?;
    if fingerprint.same_after_rename(&final_stamp) {
        drop(published);
        fast_trust::record_graph(target, &sha256, &final_stamp, model_sha256);
    }
    Some(())
}

pub(super) fn load(
    cache: Option<&GraphCache>,
    model: &Path,
    sha256: &str,
    ep: &str,
    builder: impl Fn() -> Result<SessionBuilder>,
    cancel: &CancellationToken,
) -> Result<Session> {
    stopped(cancel)?;
    if let Some(cache) = cache
        && let Some(target) = cache.path(sha256, ep)
    {
        let _writer = CACHE_WRITE
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Ok(lease) = FileLease::open(&target) {
            if fast_trust::trusted_graph(&target, &lease.file, sha256) {
                let cached = builder().and_then(|builder| {
                    builder
                        .with_optimization_level(GraphOptimizationLevel::Disable)
                        .map_err(ort_error)?
                        .commit_from_file(&target)
                        .map_err(ort_error)
                });
                if let Ok(session) = cached {
                    return Ok(session);
                }
            }
            drop(lease);
            let _ = remove_regular(&target);
        }
        if let Some(temp) = cache.stage(&target) {
            let optimized = builder().and_then(|builder| {
                builder
                    .with_optimization_level(GraphOptimizationLevel::Level2)
                    .map_err(ort_error)?
                    .with_optimized_model_path(temp.path())
                    .map_err(ort_error)?
                    .commit_from_file(model)
                    .map_err(ort_error)
            });
            if let Ok(session) = optimized {
                let _ = publish(temp, &target, sha256, cancel);
                return Ok(session);
            }
        }
    }
    stopped(cancel)?;
    let mut session_builder = builder()?;
    if ep == "webgpu" {
        // On WebGPU (Dawn D3D12), CPU Level3 layout/MLAS passes add ~0.8s cold-start latency
        // with bit-identical output to Level1 on large ViT graphs such as PixAI FP16.
        session_builder = session_builder
            .with_optimization_level(GraphOptimizationLevel::Level1)
            .map_err(ort_error)?;
    }
    session_builder.commit_from_file(model).map_err(ort_error)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn graph_paths_are_bounded_to_the_cache_directory() {
        let dir = tempfile::tempdir().unwrap();
        let version = RuntimeKind::WebGpu;
        assert!(GraphCache::open(dir.path(), 1, version).is_none());
        fs::create_dir(dir.path().join("_runners")).unwrap();
        assert!(GraphCache::open(dir.path(), MAX_MODEL_BYTES + 1, version).is_none());
        let cache = GraphCache::open(dir.path(), 1, version).unwrap();
        let sha = "a".repeat(64);
        let cpu = cache.path(&sha, "cpu").unwrap();
        let directml = cache.path(&sha, "directml").unwrap();
        assert_ne!(cpu, directml);
        let webgpu = cache.path(&sha, "webgpu").unwrap();
        assert_ne!(webgpu, directml);
        assert_ne!(webgpu, cpu);
        let legacy = GraphCache::open(dir.path(), 1, RuntimeKind::LegacyDirectMl).unwrap();
        assert_ne!(legacy.path(&sha, "cpu").unwrap(), cpu);
        drop(legacy);
        assert_eq!(
            cpu.parent().unwrap(),
            dir.path().join("_runners/.graph-cache")
        );
        assert!(cache.path(&sha, "../cpu").is_none());
        assert!(
            cache
                .path(&format!("../{}", "a".repeat(61)), "cpu")
                .is_none()
        );
        let directory = cache.directory.clone();
        drop(cache);
        fs::remove_dir(&directory).unwrap();
        #[cfg(windows)]
        if let Err(error) = std::os::windows::fs::symlink_dir(dir.path(), &directory) {
            assert_eq!(error.raw_os_error(), Some(1314), "{error}");
            return;
        }
        #[cfg(unix)]
        std::os::unix::fs::symlink(dir.path(), directory).unwrap();
        assert!(GraphCache::open(dir.path(), 1, version).is_none());
    }

    #[test]
    fn publishes_a_receipt_bound_to_the_full_source_model_hash() {
        use std::io::Write;

        let dir = tempfile::tempdir().unwrap();
        let mut temp = tempfile::NamedTempFile::new_in(dir.path()).unwrap();
        temp.write_all(b"generated graph").unwrap();
        temp.as_file().sync_all().unwrap();
        let path = dir.path().join("graph.ort");
        let model = "a".repeat(64);
        publish(temp, &path, &model, &CancellationToken::new()).unwrap();
        let graph = FileLease::open(&path).unwrap();
        assert!(fast_trust::trusted_graph(&path, &graph.file, &model));
        assert!(!fast_trust::trusted_graph(
            &path,
            &graph.file,
            &format!("{}b", &model[..63])
        ));
        drop(graph);
        fs::write(&path, b"edited graph").unwrap();
        let graph = FileLease::open(&path).unwrap();
        assert!(!fast_trust::trusted_graph(&path, &graph.file, &model));
    }
}
