//! Optional SM89-only sd.cpp build. Keep the installed runtime and its
//! manifest untouched. Only one DLL may differ in the second directory.
use super::{FileLease, WeightPlacement, adapters, cuda_device, verify_runtime_dir};
use std::path::{Path, PathBuf};
use tokio_util::sync::CancellationToken;

const RUNTIME: &str = "sdcpp-master-1199-6f3aac6-cuda12";
const DIRECTORY: &str = "sd-cpp-sm89-v1";
const LIBRARY: &str = "stable-diffusion.dll";
const DIGEST: &str =
    include_str!("../../../../../tools/inference/sdcpp-ada/stable-diffusion.sha256");

fn eligible(placement: WeightPlacement, prepacked: bool, capability: Option<(i32, i32)>) -> bool {
    capability == Some((8, 9))
        && match placement {
            WeightPlacement::AnimaResident => prepacked,
            WeightPlacement::MossStaged | WeightPlacement::MossResident => true,
            WeightPlacement::Disk => false,
        }
}

fn variant(stock: &adapters::SdCppInstalledVariant) -> Option<adapters::SdCppInstalledVariant> {
    if stock.runtime_id != RUNTIME || stock.variant != "cuda12" {
        return None;
    }
    let mut candidate = stock.clone();
    *candidate.server_files.get_mut(LIBRARY)? = DIGEST.trim().into();
    Some(candidate)
}

pub(super) fn verified_runner(
    cache: &Path,
    stock: &adapters::SdCppInstalledVariant,
    placement: WeightPlacement,
    prepacked: bool,
    cancel: &CancellationToken,
) -> Option<(PathBuf, Vec<FileLease>)> {
    let dir = cache.join(DIRECTORY);
    if !dir.is_dir()
        || cancel.is_cancelled()
        || std::env::var_os("AICS_SDCPP_ADA").as_deref() == Some(std::ffi::OsStr::new("0"))
        || !eligible(
            placement,
            prepacked,
            cuda_device(&stock.backend)?.capability,
        )
    {
        return None;
    }
    // The server loads private DLLs next to the executable. Verify and pin
    // the entire set for its lifetime, including the stock CUDA backend.
    verify_runtime_dir(&dir, &variant(stock)?, "sd-server.exe", cancel).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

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
            assert!(eligible(mode, true, Some((8, 9))));
            for other in [None, Some((8, 6)), Some((9, 0)), Some((12, 0))] {
                assert!(!eligible(mode, true, other));
            }
        }
        assert!(eligible(MossStaged, false, Some((8, 9))));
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
    #[ignore = "requires an SM89 GPU and the staged, pinned CUDA build under AICS_RUNTIME_ROOT"]
    fn verify_staged_ada_runner() {
        let cache = PathBuf::from(std::env::var_os("AICS_RUNTIME_ROOT").unwrap()).join("cache");
        let base = stock();
        let (runner, leases) = verified_runner(
            &cache,
            &base,
            WeightPlacement::AnimaResident,
            true,
            &CancellationToken::new(),
        )
        .unwrap();
        assert_eq!(
            runner,
            cache
                .join(DIRECTORY)
                .join("sd-server.exe")
                .canonicalize()
                .unwrap()
        );
        assert_eq!(leases.len(), base.server_files.len());
        assert!(leases.iter().all(FileLease::valid));
    }
}
