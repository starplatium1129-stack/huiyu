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
    let directory = target.file_name()?.to_str()?;
    std::fs::create_dir_all(cache).ok()?;
    reject_reparse_chain(cache, cache).ok()?;

    // Fast path: if the cached directory already exists and is a regular
    // directory, refresh only overlay DLLs when upgrading releases.
    if target.is_dir() && reject_reparse_chain(cache, target).is_ok() {
        let mut refreshed = true;
        for &(name, src) in overlays {
            let tmp_dll = target.join(format!(".{name}.tmp-{}", uuid::Uuid::new_v4().simple()));
            if std::fs::copy(src, &tmp_dll).is_ok() {
                let dest_dll = target.join(name);
                let _ = std::fs::remove_file(&dest_dll);
                if std::fs::rename(&tmp_dll, &dest_dll).is_err() {
                    let _ = std::fs::remove_file(&tmp_dll);
                    refreshed = false;
                    break;
                }
            } else {
                let _ = std::fs::remove_file(&tmp_dll);
                refreshed = false;
                break;
            }
        }
        if refreshed
            && let Ok(verified) = verify_runtime_dir(target, candidate, "sd-server.exe", cancel)
        {
            return Some(verified);
        }
    }

    // Full clean staging: copy the verified stock files + overlay DLLs into
    // a temporary directory under cache, verify every pinned file, then swap in.
    let staging = cache.join(format!(".{directory}.stage-{}", uuid::Uuid::new_v4().simple()));
    std::fs::create_dir_all(&staging).ok()?;
    let copy_all = (|| -> std::io::Result<()> {
        for name in candidate.server_files.keys() {
            if cancel.is_cancelled() {
                return Err(std::io::Error::new(std::io::ErrorKind::Interrupted, "cancelled"));
            }
            let src = overlays
                .iter()
                .find_map(|&(overlay_name, path)| (overlay_name == name).then(|| path.to_path_buf()))
                .unwrap_or_else(|| stock_dir.join(name));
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
}
