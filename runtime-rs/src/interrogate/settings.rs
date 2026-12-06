use super::{pixai::Settings, pixai_onnx};
use crate::config::Config;
use crate::onnx_runtime;
use serde::Deserialize;
use std::{env, fs, io::Read, path::PathBuf};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Receipt {
    schema_version: u32,
    python: PathBuf,
    model_dir: PathBuf,
    deps_dir: PathBuf,
    torch_site_packages: PathBuf,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OnnxReceipt {
    schema_version: u32,
    engine: String,
    runtime: String,
    model_dir: PathBuf,
    ort_runtime_root: PathBuf,
    model_revision: String,
}

fn receipt(config: &Config) -> Option<serde_json::Value> {
    // Startup configuration alone selects executable/model paths. An explicit
    // invalid receipt stays closed rather than searching a different library.
    let paths = if let Some(path) = env::var_os("AICS_PIXAI_CONFIG") {
        vec![PathBuf::from(path)]
    } else {
        vec![
            config.runtime_root.join("pixai/runtime-config.json"),
            config.ai_workspace_root.join("PixAI/runtime-config.json"),
        ]
    };
    for path in paths {
        if !path.is_file() {
            continue;
        }
        let mut contents = Vec::new();
        fs::File::open(path).ok()?.take(65537).read_to_end(&mut contents).ok()?;
        return (contents.len() <= 65536).then(|| serde_json::from_slice(&contents).ok()).flatten();
    }
    None
}

pub(super) fn load(config: &Config) -> Settings {
    let root = config.runtime_root.join("pixai");
    let document = receipt(config);
    let value = document.as_ref().and_then(|doc| Receipt::deserialize(doc).ok()).filter(|value| {
        value.schema_version == 1 && [
            &value.python, &value.model_dir, &value.deps_dir, &value.torch_site_packages,
        ].iter().all(|path| path.is_absolute())
    });
    let models_root = config.ai_workspace_root.join("inference/models");
    let model_dir = config.ai_workspace_root.join("PixAI/onnx");
    let configured_onnx = document.as_ref().and_then(|doc| OnnxReceipt::deserialize(doc).ok())
        .is_some_and(|receipt| {
            receipt.schema_version == 1 && receipt.engine == "pixai" && receipt.runtime == "onnx"
                && receipt.model_revision == pixai_onnx::manifest().revision
                && receipt.model_dir == model_dir
                && receipt.ort_runtime_root == onnx_runtime::runtime_dir(&models_root)
        });
    let legacy_python_model_present = value
        .as_ref()
        .is_some_and(|v| v.model_dir.join("model.safetensors").is_file());
    let configured_python = env::var_os("AICS_PIXAI_PYTHON").is_some()
        || (value.is_some() && legacy_python_model_present);
    let auto_onnx = env::var_os("AICS_PIXAI_CONFIG").is_none()
        && onnx_runtime::is_installed(&models_root) && pixai_onnx::model_present(&model_dir);
    let selected = |name: &str, saved: Option<&PathBuf>, fallback: &str| {
        env::var_os(name)
            .map(PathBuf::from)
            .or_else(|| saved.cloned())
            .unwrap_or_else(|| root.join(fallback))
    };
    Settings {
        onnx: (!configured_python && (configured_onnx || auto_onnx))
            .then_some(pixai_onnx::Settings { models_root, model_dir }),
        python: selected(
            "AICS_PIXAI_PYTHON",
            value.as_ref().map(|v| &v.python),
            "unconfigured/python.exe",
        ),
        model_dir: selected(
            "AICS_PIXAI_MODEL_DIR",
            value.as_ref().map(|v| &v.model_dir),
            "model",
        ),
        deps_dir: selected(
            "AICS_PIXAI_DEPS_DIR",
            value.as_ref().map(|v| &v.deps_dir),
            "deps",
        ),
        torch_site_packages: selected(
            "AICS_PIXAI_TORCH_SITE_PACKAGES",
            value.as_ref().map(|v| &v.torch_site_packages),
            "torch",
        ),
        script: config.app_root.join("tools/interrogate/pixai_worker.py"),
        temp_root: config.runtime_root.join("pixai/inputs"),
    }
}
