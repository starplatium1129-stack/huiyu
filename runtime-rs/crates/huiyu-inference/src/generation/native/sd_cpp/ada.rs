//! Optional CUDA accelerator with a verified stock runtime as its base.
//! Downloaded accelerators bind one architecture and one DLL digest.
use super::super::adapters;
use super::leases::{FileLease, acquire_file_lease, reject_reparse_chain, verify_runtime_dir};
use super::server::{WeightPlacement, cuda_device};
use crate::sd_cpp_distribution;
use std::path::{Path, PathBuf};
use tokio_util::sync::CancellationToken;

const RUNTIME: &str = sd_cpp_distribution::STOCK_RUNTIME;
const DIRECTORY: &str = "sd-cpp-sm89-v1";
const LIBRARY: &str = "stable-diffusion.dll";
const DIGEST: &str =
    include_str!("../../../../../../../tools/inference/sdcpp-ada/stable-diffusion.sha256");

fn eligible(placement: WeightPlacement, prepacked: bool, capability: Option<(i32, i32)>) -> bool {
    matches!(capability, Some((major, _)) if major >= 8)
        && match placement {
            WeightPlacement::AnimaResident => prepacked,
            WeightPlacement::MossStaged | WeightPlacement::MossResident => true,
            // Compact staging replaces disk streaming and keeps its original math.
            WeightPlacement::MossCompact | WeightPlacement::Disk => false,
        }
}

fn variant(stock: &adapters::SdCppInstalledVariant) -> Option<adapters::SdCppInstalledVariant> {
    variant_with_pin(stock, DIGEST.trim())
}

fn variant_with_pin(stock: &adapters::SdCppInstalledVariant, digest: &str) -> Option<adapters::SdCppInstalledVariant> {
    if stock.runtime_id != RUNTIME || stock.variant != "cuda12" {
        return None;
    }
    let mut candidate = stock.clone();
    *candidate.server_files.get_mut(LIBRARY)? = digest.into();
    Some(candidate)
}

fn bundled_candidates(name: &str) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let relative = Path::new("tools/inference/sdcpp-ada").join(name);
    if let Some(tools) = std::env::var_os("AICS_TOOLS_ROOT") {
        out.push(PathBuf::from(tools).join("inference/sdcpp-ada").join(name));
    }
    if let Ok(exe) = std::env::current_exe()
        && let Some(dir) = exe.parent()
    {
        out.push(dir.join(&relative));
    }
    if let Some(app) = std::env::var_os("AICS_APP_ROOT") {
        out.push(PathBuf::from(app).join(&relative));
    }
    if let Ok(cwd) = std::env::current_dir() {
        out.push(cwd.join(&relative));
    }
    out
}

pub(super) fn bundled_asset(name: &str, expected_digest: &str, cancel: &CancellationToken) -> Option<FileLease> {
    for path in bundled_candidates(name) {
        if cancel.is_cancelled() {
            return None;
        }
        let Ok(meta) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        if !meta.is_file() || crate::onnx_runtime::reparse(&meta) {
            continue;
        }
        if let Ok(lease) = acquire_file_lease(&path, expected_digest, cancel) {
            return Some(lease);
        }
    }
    None
}

fn stage_from_bundled(
    cache: &Path,
    stock_dir: &Path,
    bundled: &Path,
    candidate: &adapters::SdCppInstalledVariant,
    cancel: &CancellationToken,
) -> Option<(PathBuf, Vec<FileLease>)> {
    stage_overlay(&cache.join(DIRECTORY), stock_dir, bundled, candidate, cancel)
}

fn stage_overlay(
    target: &Path,
    stock_dir: &Path,
    bundled: &Path,
    candidate: &adapters::SdCppInstalledVariant,
    cancel: &CancellationToken,
) -> Option<(PathBuf, Vec<FileLease>)> {
    if cancel.is_cancelled() {
        return None;
    }
    let cache = target.parent()?;
    let directory = target.file_name()?.to_str()?;
    std::fs::create_dir_all(cache).ok()?;
    reject_reparse_chain(cache, cache).ok()?;

    // Fast path: if the cached directory already exists and is a regular
    // directory, refresh only stable-diffusion.dll when upgrading releases.
    if target.is_dir() && reject_reparse_chain(cache, target).is_ok() {
        let tmp_dll = target.join(format!(".{LIBRARY}.tmp-{}", uuid::Uuid::new_v4().simple()));
        if std::fs::copy(bundled, &tmp_dll).is_ok() {
            let dest_dll = target.join(LIBRARY);
            let _ = std::fs::remove_file(&dest_dll);
            if std::fs::rename(&tmp_dll, &dest_dll).is_ok()
                && let Ok(verified) = verify_runtime_dir(target, candidate, "sd-server.exe", cancel)
            {
                return Some(verified);
            }
            let _ = std::fs::remove_file(&tmp_dll);
        }
    }

    // Full clean staging: copy the 22 verified stock files + bundled DLL into
    // a temporary directory under cache, verify all 23 files, then swap in.
    let staging = cache.join(format!(".{directory}.stage-{}", uuid::Uuid::new_v4().simple()));
    std::fs::create_dir_all(&staging).ok()?;
    let copy_all = (|| -> std::io::Result<()> {
        for name in candidate.server_files.keys() {
            if cancel.is_cancelled() {
                return Err(std::io::Error::new(std::io::ErrorKind::Interrupted, "cancelled"));
            }
            let src = if name == LIBRARY {
                bundled.to_path_buf()
            } else {
                stock_dir.join(name)
            };
            // A hard link changes the identity of the already leased stock file.
            std::fs::copy(&src, staging.join(name))?;
        }
        Ok(())
    })();
    if copy_all.is_err() || verify_runtime_dir(&staging, candidate, "sd-server.exe", cancel).is_err() {
        let _ = std::fs::remove_dir_all(&staging);
        return None;
    }
    if target.exists() {
        let retired = cache.join(format!(".{directory}.old-{}", uuid::Uuid::new_v4().simple()));
        if std::fs::rename(target, &retired).is_ok() {
            let _ = std::fs::remove_dir_all(&retired);
        } else {
            let _ = std::fs::remove_dir_all(&staging);
            return None;
        }
    }
    if std::fs::rename(&staging, target).is_err() {
        let _ = std::fs::remove_dir_all(&staging);
        return None;
    }
    verify_runtime_dir(target, candidate, "sd-server.exe", cancel).ok()
}

fn compressed_driver_supported() -> bool {
    use libloading::os::windows::{LOAD_LIBRARY_SEARCH_SYSTEM32, Library};
    static SUPPORTED: std::sync::LazyLock<bool> = std::sync::LazyLock::new(|| unsafe {
        let Ok(driver) = Library::load_with_flags("nvcuda.dll", LOAD_LIBRARY_SEARCH_SYSTEM32) else { return false; };
        let Ok(version) = driver.get::<unsafe extern "system" fn(*mut i32) -> i32>(b"cuDriverGetVersion") else { return false; };
        let mut value = 0;
        version(&mut value) == 0 && value >= 12080
    });
    *SUPPORTED
}

fn downloaded_runner(
    stock_dir: &Path,
    stock: &adapters::SdCppInstalledVariant,
    capability: (i32, i32),
    cancel: &CancellationToken,
) -> Option<(PathBuf, Vec<FileLease>)> {
    let app = std::env::var_os("AICS_APP_ROOT").map(PathBuf::from)
        .or_else(|| std::env::current_exe().ok()?.parent().map(Path::to_owned))?;
    let accelerator = sd_cpp_distribution::for_device(&app, capability)?;
    if !compressed_driver_supported() { return None; }
    let candidate = variant_with_pin(stock, &accelerator.sha256)?;
    let runners = stock_dir.parent()?;
    let supplied = accelerator.path(runners).join(LIBRARY);
    let lease = acquire_file_lease(&supplied, &accelerator.sha256, cancel).ok()?;
    let dir = runners.join(format!("sd-cpp-{}-{}", accelerator.architecture, &accelerator.sha256[..24]));
    if let Ok(verified) = verify_runtime_dir(&dir, &candidate, "sd-server.exe", cancel) {
        return Some(verified);
    }
    stage_overlay(&dir, stock_dir, &lease.path, &candidate, cancel)
}

pub(super) fn verified_runner(
    cache: &Path,
    stock_dir: &Path,
    stock: &adapters::SdCppInstalledVariant,
    placement: WeightPlacement,
    prepacked: bool,
    cancel: &CancellationToken,
) -> Option<(PathBuf, Vec<FileLease>)> {
    let capability = cuda_device(&stock.backend)?.capability;
    if cancel.is_cancelled()
        || std::env::var_os("AICS_SDCPP_ADA").as_deref() == Some(std::ffi::OsStr::new("0"))
        || !eligible(
            placement,
            prepacked,
            capability,
        )
    {
        return None;
    }
    // A locally staged development pair is independent of the desktop's
    // single-DLL downloads. Both binaries and all stock dependencies must match.
    if let Some(runner) = capability.and_then(|cc| super::cuda_ext::verified(cache, stock, cc, cancel)) {
        return Some(runner);
    }
    if let Some(runner) = capability.and_then(|cc| downloaded_runner(stock_dir, stock, cc, cancel)) {
        return Some(runner);
    }
    let candidate = variant(stock)?;
    let dir = cache.join(DIRECTORY);
    if dir.is_dir() {
        let mut pinned = candidate.clone();
        if super::cuda_ext::attach_optional_directstorage_pins(&dir, &mut pinned)
            && let Ok(verified) = verify_runtime_dir(&dir, &pinned, "sd-server.exe", cancel)
        {
            return Some(verified);
        }
    }
    let bundled = bundled_asset(LIBRARY, DIGEST.trim(), cancel)?;
    stage_from_bundled(cache, stock_dir, &bundled.path, &candidate, cancel)
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};

    fn stock() -> adapters::SdCppInstalledVariant {
        let manifest = adapters::sd_cpp_runtime_manifest();
        let entry = manifest["variants"]
            .as_array()
            .unwrap()
            .iter()
            .find(|v| v["runtimeId"] == RUNTIME)
            .unwrap();
        adapters::SdCppInstalledVariant {
            variant: entry["variant"].as_str().unwrap().into(),
            runtime_id: RUNTIME.into(),
            backend: entry["backend"].as_str().unwrap().into(),
            directory: manifest["directory"].as_str().unwrap().into(),
            server_files: entry["serverFiles"].as_object().unwrap().clone(),
        }
    }

    #[test]
    fn requires_the_exact_gpu_and_validated_weight_paths() {
        use WeightPlacement::*;
        for mode in [AnimaResident, MossStaged, MossResident] {
            for supported in [Some((8, 0)), Some((8, 6)), Some((8, 9)), Some((9, 0)), Some((12, 0))] {
                assert!(eligible(mode, true, supported), "expected supported: {supported:?}");
            }
            for unsupported in [None, Some((7, 5)), Some((6, 1))] {
                assert!(!eligible(mode, true, unsupported), "expected unsupported: {unsupported:?}");
            }
        }
        assert!(eligible(MossStaged, false, Some((8, 6))));
        assert!(eligible(MossStaged, false, Some((8, 9))));
        assert!(eligible(MossStaged, false, Some((12, 0))));
        assert!(!eligible(AnimaResident, false, Some((8, 9))));
        assert!(!eligible(Disk, true, Some((8, 9))));
    }

    #[test]
    fn only_the_pinned_diffusion_library_may_differ() {
        let mut base = stock();
        let optimized = variant(&base).unwrap();
        let digest = DIGEST.trim();
        assert_eq!(digest.len(), 64);
        assert!(digest.bytes().all(|b| b.is_ascii_hexdigit()));
        assert_ne!(base.server_files[LIBRARY], digest);
        base.server_files[LIBRARY] = digest.into();
        assert_eq!(base.server_files, optimized.server_files);
        base.runtime_id.push_str("-other");
        assert!(variant(&base).is_none());
    }

    #[test]
    fn auto_stages_and_refreshes_bundled_library_from_stock_dir() {
        let temp = tempfile::tempdir().unwrap();
        let stock_dir = temp.path().join("stock");
        let cache_dir = temp.path().join("cache");
        let bundled_dir = temp.path().join("bundled");
        std::fs::create_dir_all(&stock_dir).unwrap();
        std::fs::create_dir_all(&bundled_dir).unwrap();

        let hash_of = |bytes: &[u8]| format!("{:x}", Sha256::digest(bytes));
        let mut files = serde_json::Map::new();
        for (name, body) in [
            ("sd-server.exe", b"server-bin".as_slice()),
            ("ggml-cuda.dll", b"cuda-bin".as_slice()),
            (LIBRARY, b"stock-dll".as_slice()),
        ] {
            std::fs::write(stock_dir.join(name), body).unwrap();
            files.insert(name.into(), serde_json::Value::String(hash_of(body)));
        }

        let v1_bytes = b"bundled-opt-dll-v1";
        let bundled_path = bundled_dir.join(LIBRARY);
        std::fs::write(&bundled_path, v1_bytes).unwrap();
        let mut candidate_v1 = adapters::SdCppInstalledVariant {
            variant: "cuda12".into(),
            runtime_id: RUNTIME.into(),
            backend: "cuda0".into(),
            directory: "_runners/sd-cpp".into(),
            server_files: files.clone(),
        };
        candidate_v1
            .server_files
            .insert(LIBRARY.into(), serde_json::Value::String(hash_of(v1_bytes)));

        let cancel = CancellationToken::new();
        let (runner, leases) =
            stage_from_bundled(&cache_dir, &stock_dir, &bundled_path, &candidate_v1, &cancel)
                .unwrap();
        assert_eq!(
            runner,
            cache_dir.join(DIRECTORY).join("sd-server.exe").canonicalize().unwrap()
        );
        assert_eq!(leases.len(), 3);
        assert_eq!(
            std::fs::read(cache_dir.join(DIRECTORY).join(LIBRARY)).unwrap(),
            v1_bytes
        );
        drop(leases);

        // Simulate upgrade: bundled DLL changes to v2; cached directory refreshes in place.
        let v2_bytes = b"bundled-opt-dll-v2-upgraded";
        std::fs::write(&bundled_path, v2_bytes).unwrap();
        let mut candidate_v2 = candidate_v1.clone();
        candidate_v2
            .server_files
            .insert(LIBRARY.into(), serde_json::Value::String(hash_of(v2_bytes)));
        let (_, leases_v2) =
            stage_from_bundled(&cache_dir, &stock_dir, &bundled_path, &candidate_v2, &cancel)
                .unwrap();
        assert_eq!(leases_v2.len(), 3);
        assert_eq!(
            std::fs::read(cache_dir.join(DIRECTORY).join(LIBRARY)).unwrap(),
            v2_bytes
        );
    }

    #[test]
    #[ignore = "requires an SM80+ GPU and the staged, pinned CUDA build under AICS_RUNTIME_ROOT"]
    fn verify_staged_ada_runner() {
        let cache = PathBuf::from(std::env::var_os("AICS_RUNTIME_ROOT").unwrap()).join("cache");
        let base = stock();
        let extension = super::super::cuda_ext::DIRECTORY;
        let split = cache.join(extension).is_dir()
            && std::env::var_os("AICS_SDCPP_CUDA_EXT").as_deref() != Some(std::ffi::OsStr::new("0"));
        let expected = if split { extension } else { DIRECTORY };
        let (runner, leases) = verified_runner(
            &cache,
            &cache.join(DIRECTORY),
            &base,
            WeightPlacement::AnimaResident,
            true,
            &CancellationToken::new(),
        )
        .unwrap();
        assert_eq!(
            runner,
            cache
                .join(expected)
                .join("sd-server.exe")
                .canonicalize()
                .unwrap()
        );
        let staged_dir = cache.join(expected);
        let ds_staged = staged_dir.join("dstorage.dll").exists()
            || staged_dir.join("dstoragecore.dll").exists();
        assert_eq!(
            leases.len(),
            base.server_files.len() + usize::from(split) + if ds_staged { 2 } else { 0 }
        );
        assert!(leases.iter().all(FileLease::valid));
    }
}
