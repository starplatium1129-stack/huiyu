//! Optional split build, explicitly staged by the developer. The ordinary
//! distribution can still ship its original self-contained accelerator.
use super::super::adapters::SdCppInstalledVariant;
use super::leases::{FileLease, verify_runtime_dir};
use serde::Deserialize;
use std::path::{Path, PathBuf};
use tokio_util::sync::CancellationToken;

const PINS: &str = include_str!("../../../../../../../tools/inference/sdcpp-ada/cuda-ext/pins.json");
pub(super) const DIRECTORY: &str = "sd-cpp-cuda-ext-v1";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Pins {
    architectures: Vec<String>,
    files: Files,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Files {
    #[serde(rename = "stable-diffusion.dll")]
    host: String,
    #[serde(rename = "huiyu-cuda-ext.dll")]
    kernels: String,
}

fn candidate(
    stock: &SdCppInstalledVariant,
    cc: (i32, i32),
    pins: &str,
) -> Option<SdCppInstalledVariant> {
    if stock.runtime_id != crate::sd_cpp_distribution::STOCK_RUNTIME || stock.variant != "cuda12" {
        return None;
    }
    let pins: Pins = serde_json::from_str(pins).ok()?;
    let sm = format!("{}{}", cc.0, cc.1);
    if !pins
        .architectures
        .iter()
        .any(|arch| arch.strip_suffix("-real").unwrap_or(arch) == sm)
    {
        return None;
    }
    for digest in [&pins.files.host, &pins.files.kernels] {
        if digest.len() != 64 || !digest.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
    }
    let mut result = stock.clone();
    *result.server_files.get_mut("stable-diffusion.dll")? = pins.files.host.into();
    result
        .server_files
        .insert("huiyu-cuda-ext.dll".into(), pins.files.kernels.into());
    Some(result)
}

pub(super) fn verified(
    cache: &Path,
    stock: &SdCppInstalledVariant,
    cc: (i32, i32),
    cancel: &CancellationToken,
) -> Option<(PathBuf, Vec<FileLease>)> {
    let dir = cache.join(DIRECTORY);
    if !dir.is_dir()
        || std::env::var_os("AICS_SDCPP_CUDA_EXT").as_deref() == Some(std::ffi::OsStr::new("0"))
    {
        return None;
    }
    verify_runtime_dir(&dir, &candidate(stock, cc, PINS)?, "sd-server.exe", cancel).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn extension_requires_a_matched_host_and_architecture() {
        let stock = SdCppInstalledVariant {
            variant: "cuda12".into(),
            runtime_id: crate::sd_cpp_distribution::STOCK_RUNTIME.into(),
            backend: "cuda0".into(),
            directory: "_runners/sd-cpp".into(),
            server_files:
                serde_json::json!({"stable-diffusion.dll":"stock","ggml-base.dll":"base"})
                    .as_object()
                    .unwrap()
                    .clone(),
        };
        let pins: Pins = serde_json::from_str(PINS).unwrap();
        let arch = pins.architectures[0]
            .split('-')
            .next()
            .unwrap()
            .parse::<i32>()
            .unwrap();
        let cc = (arch / 10, arch % 10);
        let matched = candidate(&stock, cc, PINS).unwrap();
        assert_eq!(matched.server_files["ggml-base.dll"], "base");
        assert_eq!(
            matched.server_files["huiyu-cuda-ext.dll"],
            pins.files.kernels
        );
        assert_eq!(
            matched.server_files["stable-diffusion.dll"],
            pins.files.host
        );
        assert!(candidate(&stock, (0, 0), PINS).is_none());
        assert!(candidate(&stock, cc, &PINS.replace(&pins.files.kernels, "")).is_none());
    }
}
