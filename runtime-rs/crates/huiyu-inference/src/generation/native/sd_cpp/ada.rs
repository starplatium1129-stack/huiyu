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

fn eligible(
    placement: WeightPlacement,
    prepacked: bool,
    h3_video: bool,
    capability: Option<(i32, i32)>,
) -> bool {
    matches!(capability, Some((major, _)) if major >= 8)
        && match placement {
            WeightPlacement::AnimaResident => prepacked,
            WeightPlacement::MossStaged
            | WeightPlacement::MossResident
            | WeightPlacement::MossCompact => true,
            WeightPlacement::Disk => h3_video || prepacked,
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
    stage_overlay(&cache.join(DIRECTORY), stock_dir, &[(LIBRARY, bundled)], candidate, cancel)
}

fn stage_overlay(
    target: &Path,
    stock_dir: &Path,
    overlays: &[(&str, &Path)],
    candidate: &adapters::SdCppInstalledVariant,
    cancel: &CancellationToken,
) -> Option<(PathBuf, Vec<FileLease>)> {
    if cancel.is_cancelled() {
        return None;
    }
    let cache = target.parent()?;
    std::fs::create_dir_all(cache).ok()?;
    reject_reparse_chain(cache, cache).ok()?;

    // Fast path FIRST: if `target` already exists and passes `verify_runtime_dir`
    // (`fast_trust` hit in <2 ms), return immediately without copying anything.
    if target.is_dir()
        && reject_reparse_chain(cache, target).is_ok()
        && let Ok(verified) = verify_runtime_dir(target, candidate, "sd-server.exe", cancel)
    {
        return Some(verified);
    }

    // In-place incremental refresh directly inside `target`: never hard-link
    // stock files (which would mutate `links` and break `stock_lease.valid()`),
    // and never double-hash via a throwaway `.stage-<uuid>` directory.
    match std::fs::symlink_metadata(target) {
        Ok(meta) => {
            if !meta.is_dir() || reject_reparse_chain(cache, target).is_err() {
                return None;
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            std::fs::create_dir(target).ok()?;
            reject_reparse_chain(cache, target).ok()?;
        }
        Err(_) => return None,
    }

    let expected_binaries: std::collections::HashSet<String> = candidate
        .server_files
        .keys()
        .map(|name| name.to_ascii_lowercase())
        .collect();
    for entry in std::fs::read_dir(target).ok()? {
        if cancel.is_cancelled() {
            return None;
        }
        let entry = entry.ok()?;
        let path = entry.path();
        let meta = std::fs::symlink_metadata(&path).ok()?;
        if meta.file_type().is_symlink() || crate::onnx_runtime::reparse(&meta) {
            return None;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        let lower = name.to_ascii_lowercase();
        if (lower.ends_with(".dll") || lower.ends_with(".exe"))
            && !expected_binaries.contains(&lower)
        {
            std::fs::remove_file(&path).ok()?;
        } else if name.starts_with('.') && name.contains(".tmp-") && meta.is_file() {
            let _ = std::fs::remove_file(&path);
        }
    }

    let entries: Vec<(&str, PathBuf, &str)> = candidate
        .server_files
        .iter()
        .map(|(name, sha)| {
            let src = overlays
                .iter()
                .find_map(|&(overlay_name, path)| {
                    (overlay_name == name).then(|| path.to_path_buf())
                })
                .unwrap_or_else(|| stock_dir.join(name));
            Some((name.as_str(), src, sha.as_str()?))
        })
        .collect::<Option<Vec<_>>>()?;

    use rayon::prelude::*;
    let missing_or_mismatched: Vec<(&str, PathBuf)> = entries
        .par_iter()
        .filter_map(|(name, src, expected_sha)| {
            if cancel.is_cancelled() {
                return Some((*name, src.clone()));
            }
            let dest = target.join(name);
            let src_len = std::fs::symlink_metadata(src).ok().map(|meta| meta.len());
            let matches = std::fs::symlink_metadata(&dest).ok().is_some_and(|meta| {
                meta.is_file()
                    && !meta.file_type().is_symlink()
                    && !crate::onnx_runtime::reparse(&meta)
                    && src_len.is_some_and(|len| len == meta.len())
                    && reject_reparse_chain(target, &dest).is_ok()
                    && acquire_file_lease(&dest, expected_sha, cancel).is_ok()
            });
            (!matches).then(|| (*name, src.clone()))
        })
        .collect();

    if cancel.is_cancelled() {
        return None;
    }

    let copy_result: std::io::Result<()> = missing_or_mismatched
        .par_iter()
        .try_for_each(|(name, src)| {
            if cancel.is_cancelled() {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::Interrupted,
                    "cancelled",
                ));
            }
            let tmp = target.join(format!(".{name}.tmp-{}", uuid::Uuid::new_v4().simple()));
            if let Err(error) = std::fs::copy(src, &tmp) {
                let _ = std::fs::remove_file(&tmp);
                return Err(error);
            }
            let dest = target.join(name);
            if let Err(first_error) = std::fs::rename(&tmp, &dest) {
                let _ = std::fs::remove_file(&dest);
                if let Err(error) = std::fs::rename(&tmp, &dest) {
                    let _ = std::fs::remove_file(&tmp);
                    return Err(if error.kind() == std::io::ErrorKind::NotFound {
                        first_error
                    } else {
                        error
                    });
                }
            }
            Ok(())
        });
    if copy_result.is_err() || cancel.is_cancelled() {
        return None;
    }

    // Verify ONCE at the final canonical path so `fast_trust` caches the
    // permanent `(canonical_path, Fingerprint)` for all subsequent launches.
    verify_runtime_dir(target, candidate, "sd-server.exe", cancel).ok()
}

use huiyu_sd_cpp::device::compressed_driver_supported;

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
    let mut candidate = variant_with_pin(stock, &accelerator.sha256)?;
    let runners = stock_dir.parent()?;
    let supplied_dir = accelerator.path(runners);
    let primary_lease = acquire_file_lease(&supplied_dir.join(LIBRARY), &accelerator.sha256, cancel).ok()?;
    let mut companion_leases = Vec::with_capacity(accelerator.dlls.len());
    for dll in &accelerator.dlls {
        candidate
            .server_files
            .insert(dll.name.clone(), dll.sha256.clone().into());
        let lease = acquire_file_lease(&supplied_dir.join(&dll.name), &dll.sha256, cancel).ok()?;
        companion_leases.push((dll.name.as_str(), lease));
    }
    let dir = runners.join(format!("sd-cpp-{}-{}", accelerator.architecture, &accelerator.sha256[..24]));
    if let Ok(verified) = verify_runtime_dir(&dir, &candidate, "sd-server.exe", cancel) {
        return Some(verified);
    }
    let mut overlays: Vec<(&str, &Path)> = Vec::with_capacity(1 + companion_leases.len());
    overlays.push((LIBRARY, primary_lease.path()));
    for (name, lease) in &companion_leases {
        overlays.push((*name, lease.path()));
    }
    stage_overlay(&dir, stock_dir, &overlays, &candidate, cancel)
}

pub(super) fn verified_runner(
    cache: &Path,
    stock_dir: &Path,
    stock: &adapters::SdCppInstalledVariant,
    placement: WeightPlacement,
    prepacked: bool,
    h3_video: bool,
    cancel: &CancellationToken,
) -> Option<(PathBuf, Vec<FileLease>)> {
    let capability = cuda_device(&stock.backend)?.capability;
    if cancel.is_cancelled()
        || std::env::var_os("AICS_SDCPP_ADA").as_deref() == Some(std::ffi::OsStr::new("0"))
        || !eligible(
            placement,
            prepacked,
            h3_video,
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
    stage_from_bundled(cache, stock_dir, bundled.path(), &candidate, cancel)
}

/// Verified SM80+ CUDA runtime for ESRGAN upscaling, unlocking `sd.conv2d_f16.cuda.v1`
/// (fused 5-conv ResidualDenseBlock Tensor Core kernels) in `sd-cpp-cuda-ext-v1`.
pub(super) fn verified_upscale_runner(
    cache: &Path,
    stock_dir: &Path,
    stock: &adapters::SdCppInstalledVariant,
    cancel: &CancellationToken,
) -> Option<(PathBuf, Vec<FileLease>)> {
    let capability = cuda_device(&stock.backend)?.capability?;
    if cancel.is_cancelled()
        || capability.0 < 8
        || std::env::var_os("AICS_SDCPP_ADA").as_deref() == Some(std::ffi::OsStr::new("0"))
    {
        return None;
    }
    if let Some((runner, leases)) = super::cuda_ext::verified(cache, stock, capability, cancel) {
        let dir = runner.parent()?;
        let cli = dir.join("sd-cli.exe");
        if leases.iter().any(|lease| lease.path() == cli) {
            return Some((cli, leases));
        }
        return Some((runner, leases));
    }
    if let Some((runner, leases)) = downloaded_runner(stock_dir, stock, capability, cancel) {
        let dir = runner.parent()?;
        let cli = dir.join("sd-cli.exe");
        if leases.iter().any(|lease| lease.path() == cli) {
            return Some((cli, leases));
        }
        return Some((runner, leases));
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn disk_placement_keeps_sm89_for_prepacked_anima_and_h3() {
        assert!(eligible(WeightPlacement::Disk, true, false, Some((8, 9))));
        assert!(eligible(WeightPlacement::Disk, false, true, Some((8, 9))));
        assert!(!eligible(WeightPlacement::Disk, false, false, Some((8, 9))));
        assert!(eligible(WeightPlacement::MossCompact, false, false, Some((8, 9))));
        assert!(!eligible(WeightPlacement::AnimaResident, true, false, Some((7, 5))));
    }

    #[test]
    fn stage_overlay_reuses_valid_target_and_refreshes_incrementally() {
        use sha2::{Digest, Sha256};

        let temp = tempfile::tempdir().unwrap();
        let stock_dir = temp.path().join("stock");
        let overlay_dir = temp.path().join("overlay");
        let target_dir = temp.path().join("cache").join("sd-cpp-sm89-v1");
        std::fs::create_dir_all(&stock_dir).unwrap();
        std::fs::create_dir_all(&overlay_dir).unwrap();

        let server_bytes = b"fake-sd-server-binary-v1";
        let cuda_bytes = b"fake-cudart-dll-v1";
        let overlay_v1 = b"fake-ada-sd-dll-v1";
        let overlay_v2 = b"fake-ada-sd-dll-v2-upgraded";

        let sha = |bytes: &[u8]| hex::encode(Sha256::digest(bytes));
        std::fs::write(stock_dir.join("sd-server.exe"), server_bytes).unwrap();
        std::fs::write(stock_dir.join("cudart64_12.dll"), cuda_bytes).unwrap();
        std::fs::write(stock_dir.join(LIBRARY), b"stock-sd-dll").unwrap();
        let overlay_path = overlay_dir.join(LIBRARY);
        std::fs::write(&overlay_path, overlay_v1).unwrap();

        let cancel = CancellationToken::new();
        let stock_lease =
            acquire_file_lease(&stock_dir.join("cudart64_12.dll"), &sha(cuda_bytes), &cancel)
                .unwrap();

        let make_variant = |dll_bytes: &[u8]| {
            let mut server_files = serde_json::Map::new();
            server_files.insert("sd-server.exe".into(), sha(server_bytes).into());
            server_files.insert("cudart64_12.dll".into(), sha(cuda_bytes).into());
            server_files.insert(LIBRARY.into(), sha(dll_bytes).into());
            adapters::SdCppInstalledVariant {
                variant: "cuda12".into(),
                runtime_id: RUNTIME.into(),
                backend: "cuda0".into(),
                directory: "_runners/sd-cpp".into(),
                server_files,
            }
        };

        // 1. Cold stage copies all files without hard-linking stock files.
        let v1 = make_variant(overlay_v1);
        let (runner, leases) = stage_overlay(
            &target_dir,
            &stock_dir,
            &[(LIBRARY, overlay_path.as_path())],
            &v1,
            &cancel,
        )
        .expect("cold stage_overlay should succeed");
        assert_eq!(runner, target_dir.join("sd-server.exe").canonicalize().unwrap());
        assert_eq!(leases.len(), 3);
        #[cfg(windows)]
        assert!(stock_lease.valid(), "stock lease must remain valid (no hard-link)");
        drop(leases);

        let cuda_file_before = std::fs::File::open(target_dir.join("cudart64_12.dll")).unwrap();
        let cuda_id_before = huiyu_core::file_identity::file(&cuda_file_before).unwrap();
        let cuda_ver_before = huiyu_core::file_identity::Version::of(&cuda_file_before).unwrap();
        let dll_file_before = std::fs::File::open(target_dir.join(LIBRARY)).unwrap();
        let dll_id_before = huiyu_core::file_identity::file(&dll_file_before).unwrap();
        drop((cuda_file_before, dll_file_before));

        // 2. Warm re-call returns immediately via verify_runtime_dir fast path without rewriting.
        let (_runner2, leases2) = stage_overlay(
            &target_dir,
            &stock_dir,
            &[(LIBRARY, overlay_path.as_path())],
            &v1,
            &cancel,
        )
        .expect("warm stage_overlay should reuse target");
        assert_eq!(leases2.len(), 3);
        drop(leases2);

        let dll_file_warm = std::fs::File::open(target_dir.join(LIBRARY)).unwrap();
        assert_eq!(
            huiyu_core::file_identity::file(&dll_file_warm).unwrap(),
            dll_id_before,
            "warm path must not rewrite valid overlay DLL"
        );
        drop(dll_file_warm);

        // 3. Incremental refresh removes unlisted DLLs and replaces only the upgraded overlay DLL.
        std::fs::write(target_dir.join("unlisted_rogue.dll"), b"rogue").unwrap();
        std::fs::write(&overlay_path, overlay_v2).unwrap();
        let v2 = make_variant(overlay_v2);
        let (_runner3, leases3) = stage_overlay(
            &target_dir,
            &stock_dir,
            &[(LIBRARY, overlay_path.as_path())],
            &v2,
            &cancel,
        )
        .expect("incremental stage_overlay should succeed");
        assert_eq!(leases3.len(), 3);
        assert!(!target_dir.join("unlisted_rogue.dll").exists());
        assert_eq!(std::fs::read(target_dir.join(LIBRARY)).unwrap(), overlay_v2);
        drop(leases3);

        let cuda_file_after = std::fs::File::open(target_dir.join("cudart64_12.dll")).unwrap();
        assert_eq!(
            huiyu_core::file_identity::file(&cuda_file_after).unwrap(),
            cuda_id_before,
            "untouched stock DLL must not be recopied"
        );
        assert!(
            huiyu_core::file_identity::Version::of(&cuda_file_after).unwrap() == cuda_ver_before,
            "untouched stock DLL version must remain unchanged"
        );
        #[cfg(windows)]
        assert!(stock_lease.valid());
    }
}
