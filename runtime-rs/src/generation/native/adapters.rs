//! Local native adapter contracts. File readiness never proves model execution.
use super::resources::{self, within};
use super::*;
use std::{path::Path, sync::LazyLock};
const FILES: &[&str] = &[
    "adapter_worker.py",
    "adapter_identity.py",
    "adapter_loading.py",
    "adapter_contract.py",
    "adapter_media.py",
    "adapter_video.py",
    "video_acceleration.py",
    "video_memory.py",
    "wan_motion.py",
    "wan_pipeline.py",
    "wan22-import.json",
    "h3_packed.py",
    "h3_dwd.py",
    "h3_piflow.py",
    "h3_sparse.py",
    "h3_modulation.py",
    "h3_rotary.py",
    "import_h3.py",
    "h3_vae.py",
    "h3_text.py",
    "adapter-models.json",
    "managed-adapter-models.json",
    "worker_lifecycle.py",
    "native_memory.py",
    "wddm_budget.py",
    "native_attention.py",
    "mapped_weights.py",
    "mapped_residency.py",
    "resident_adapters.py",
    "qwen_prefix_cache.py",
    "qwen_manga_int8.py",
    "qwen_manga_encoder.py",
    "qwen_manga_euler.py",
    "qwen_manga_vae.py",
    "locked_identity.py",
    "krea_style.py",
    "krea_adapter.py",
    "krea_transport.py",
    "krea_int8.py",
    "import_krea_int8.py",
    "krea_fp8.py",
    "anima_vae.py",
    "moss_adapter.py",
    "moss_pipeline.py",
    "moss_transformer.py",
    "moss_fused.py",
    "moss_spectrum.py",
    "moss_execution.py",
    "moss_preview.py",
    "moss_int8.py",
    "moss_text.py",
    "qwen_tokenizer.py",
    "moss_upscale.py",
    "anima_upscale.py",
    "anima_refinement.py",
    "anima_tiling.py",
    "native_upload.py",
    "native_hash.py",
];
static MANIFEST: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!(
        "../../../../tools/inference/adapter-models.json"
    ))
    .expect("bundled native adapter manifest")
});
static SD_CPP_RUNTIME_MANIFEST: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!(
        "../../../../tools/inference/managed-sdcpp-runtime.windows-x64.json"
    ))
    .expect("bundled sd-cpp runtime manifest")
});

#[derive(Clone, Debug)]
pub(crate) struct SdCppInstalledVariant {
    pub(crate) variant: String,
    pub(crate) runtime_id: String,
    pub(crate) backend: String,
    pub(crate) directory: String,
    pub(crate) server_files: serde_json::Map<String, Value>,
}

pub(crate) fn manifest() -> &'static Value {
    &MANIFEST
}
pub(crate) fn sd_cpp_runtime_manifest() -> &'static Value {
    &SD_CPP_RUNTIME_MANIFEST
}
pub(crate) fn model(id: &str) -> Option<&'static Value> {
    MANIFEST["models"].get(id)
}

pub(crate) fn is_sd_cpp(model: &Value) -> bool {
    matches!(model["runner"].as_str(), Some("sd-cpp" | "wan-a14b-sd"))
}

pub(crate) fn is_sd_cpp_id(id: &str) -> bool {
    model(id).is_some_and(is_sd_cpp)
}

pub(crate) fn prefers_sd_cpp(id: &str) -> bool {
    model(id).is_some_and(|spec| spec["preferSdCpp"] == true)
}

fn use_sd_cpp(id: &str, installed: bool) -> bool {
    is_sd_cpp_id(id) || prefers_sd_cpp(id) && installed
}

#[derive(Clone, serde::Deserialize)]
pub(crate) struct PinnedDigest<S> {
    pub(crate) bytes: u64,
    pub(crate) sha256: S,
}

impl<S: AsRef<str>> PinnedDigest<S> {
    pub(crate) fn expected_sha256<'a>(
        bytes: u64,
        sha256: &'a S,
        alternates: &'a [Self],
        len: u64,
    ) -> Option<&'a str> {
        if len == bytes {
            return Some(sha256.as_ref());
        }
        alternates.iter().find(|pin| pin.bytes == len).map(|pin| pin.sha256.as_ref())
    }
}

pub(super) struct SdCppAsset {
    pub(super) flag: &'static str,
    pub(super) path: String,
    pub(super) sha256: &'static str,
    pub(super) bytes: u64,
    alternates: Vec<PinnedDigest<&'static str>>,
}

impl SdCppAsset {
    pub(super) fn resolve(&self, root: &Path, id: &str) -> Option<(PathBuf, &str)> {
        let (path, _, sha256) = sd_cpp_asset_match(root, id, &self.path, |len| {
            PinnedDigest::expected_sha256(self.bytes, &self.sha256, &self.alternates, len)
        })?;
        Some((path, sha256))
    }
}

pub(crate) const H3_VIDEO: &str = "minimax-h3";
pub(crate) const H3_SD_FORMAT: &str = "h3-sd-cpp-v1";

pub(super) fn h3_sd_assets(steps: u64) -> Option<Vec<SdCppAsset>> {
    let spec = model(H3_VIDEO)?;
    if !spec["sdCpp"]["turboSteps"].as_array()?.contains(&json!(steps)) {
        return None;
    }
    let files = spec["localPack"]["files"].as_array()?;
    let packed = |flag, name: &str| {
        let asset = files.iter().find(|asset| asset["path"] == name)?;
        Some(SdCppAsset { flag, path: format!("{H3_VIDEO}/{name}"),
            sha256: asset["sha256"].as_str()?, bytes: asset["bytes"].as_u64()?, alternates: vec![] })
    };
    let mut assets: Vec<_> = spec["sdCpp"]["components"].as_object()?.iter()
        .map(|(flag, name)| packed(flag, name.as_str()?)).collect::<Option<_>>()?;
    let llm = &manifest()["keyframeAssets"][spec["sdCpp"]["sharedTextEncoder"].as_str()?];
    assets.push(SdCppAsset { flag: "llm", path: llm["path"].as_str()?.into(),
        sha256: llm["sha256"].as_str()?, bytes: llm["bytes"].as_u64()?, alternates: vec![] });
    assets.push(packed("turbo-lora", &format!("loras/turbo-{steps}.safetensors"))?);
    Some(assets)
}

/// Resolve a component and its exact length-based pin, including the matching MOSS Python layout.
/// Callers still verify the pinned digest before using a weight.
pub(crate) fn sd_cpp_asset_match<'a>(
    root: &Path,
    id: &str,
    relative: &str,
    expected_sha256: impl Fn(u64) -> Option<&'a str>,
) -> Option<(PathBuf, u64, &'a str)> {
    let find = |relative: &str| {
        super::sd_cpp::reject_reparse_chain(root, &root.join(relative)).ok()?;
        let path = resources::file(root, relative, true)?;
        let len = path.metadata().ok()?.len();
        Some((path, len, expected_sha256(len)?))
    };
    match std::fs::symlink_metadata(root.join(relative)) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        _ => return find(relative),
    }
    let base = id.strip_suffix("-sdcpp")?;
    let legacy = model(base)?.get("mossInt8")?;
    let pinned = &manifest()["keyframeAssets"];
    let fallback = if relative == pinned[id]["path"] {
        let bytes = legacy["bytes"].as_u64()?;
        if pinned[id]["bytes"] != bytes || pinned[id]["sha256"] != legacy["sha256"]
            || expected_sha256(bytes)? != legacy["sha256"].as_str()?
        {
            return None;
        }
        legacy["path"].as_str()?
    } else if relative == pinned["moss-qwen35-tokenizer"]["path"] {
        "tokenizer/tokenizer.json"
    } else {
        return None;
    };
    find(&format!("{base}/{fallback}"))
}

fn sd_cpp_model_dir(root: &Path, id: &str) -> Option<PathBuf> {
    let path = root.join(id);
    if let Err(error) = path.symlink_metadata()
        && error.kind() == std::io::ErrorKind::NotFound
    {
        let asset = sd_cpp_assets(id)?.into_iter().find(|asset| asset.flag == "diffusion-model")?;
        let (reused, _) = asset.resolve(root, id)?;
        return reused.parent()?.parent().map(Path::to_owned);
    }
    super::sd_cpp::reject_reparse_chain(root, &path).ok()?;
    within(root, &path)
}

pub(crate) fn h3_sd_steps(root: &Path) -> Vec<u64> {
    h3_sd_steps_for_runtime(root, sd_cpp_runtime_ready(root))
}

fn h3_sd_steps_for_runtime(root: &Path, ready: bool) -> Vec<u64> {
    if !ready { return vec![]; }
    [4, 8].into_iter().filter(|&steps| h3_sd_assets(steps)
        .is_some_and(|assets| assets.iter().all(|asset| {
            asset.resolve(root, H3_VIDEO).is_some()
        }))).collect()
}

pub(crate) fn h3_requested_steps(input: &Value) -> Option<u64> {
    input.get("steps").or_else(|| input.get("turboSteps")).and_then(Value::as_u64)
}

pub(crate) fn h3_sd_compatible(input: &Value) -> bool {
    input.get("h3Decoder").is_none_or(|decoder| decoder == "original")
        && input.get("videoAttention").is_none_or(|attention| matches!(attention.as_str(), Some("auto" | "sage")))
        && !matches!(input["steps"].as_u64(), Some(2))
        && !matches!(input["turboSteps"].as_u64(), Some(2))
}

pub(crate) fn sd_cpp_model_ready(models_root: &Path, id: &str) -> bool {
    detect_sd_cpp_runtime(models_root).is_some()
        && sd_cpp_assets(id).is_some_and(|assets| assets.iter().all(|asset| asset.resolve(models_root, id).is_some()))
}

pub(super) fn sd_cpp_assets(id: &str) -> Option<Vec<SdCppAsset>> {
    let spec = model(id)?;
    spec["components"].as_object()?.iter().map(|(flag, key)| {
        let key = key.as_str()?;
        let (asset, path) = if prefers_sd_cpp(id) {
            let asset = super::model_layout::managed_bundle(id)?["files"]
                .as_array()?.iter().find(|file| file["path"] == key)?;
            (asset, format!("{id}/{key}"))
        } else {
            let asset = manifest()["keyframeAssets"].get(key)?;
            (asset, asset["path"].as_str()?.to_owned())
        };
        let alternates = match asset.get("alternates") {
            Some(pins) => serde::Deserialize::deserialize(pins).ok()?,
            None => vec![],
        };
        Some(SdCppAsset { flag, path, sha256: asset["sha256"].as_str()?, bytes: asset["bytes"].as_u64()?, alternates })
    }).collect()
}

pub(crate) fn detect_sd_cpp_runtime(models_root: &Path) -> Option<SdCppInstalledVariant> {
    let manifest = sd_cpp_runtime_manifest();
    let dir = manifest["directory"].as_str().unwrap_or("_runners/sd-cpp");
    let variants = manifest["variants"].as_array()?;
    let runner_dir = models_root.join(dir);
    if super::sd_cpp::reject_reparse_chain(models_root, &runner_dir).is_err() || !runner_dir.is_dir() {
        return None;
    }
    // Collect every executable/DLL in the runner directory so mixed backends or
    // unexpected side-loaded DLLs are always rejected.
    let mut disk_binaries: std::collections::HashSet<String> = std::collections::HashSet::new();
    let Ok(read_dir) = std::fs::read_dir(&runner_dir) else {
        return None;
    };
    for entry in read_dir {
        let Ok(entry) = entry else { return None };
        let name = entry.file_name().to_string_lossy().into_owned();
        let lower = name.to_ascii_lowercase();
        if lower.ends_with(".dll") || lower.ends_with(".exe") {
            let path = entry.path();
            if !disk_binaries.insert(lower)
                || super::sd_cpp::reject_reparse_chain(&runner_dir, &path).is_err()
                || !path.is_file()
            {
                return None;
            }
        }
    }
    let matches_variant = |entry: &Value| -> Option<SdCppInstalledVariant> {
        let server_files = entry["serverFiles"].as_object()?;
        if server_files.is_empty() {
            return None;
        }
        let expected_binaries: std::collections::HashSet<String> = server_files
            .keys()
            .map(|name| name.to_ascii_lowercase())
            .collect();
        if disk_binaries != expected_binaries {
            return None;
        }
        let present = server_files.keys().all(|name| {
            let relative = format!("{dir}/{name}");
            resources::file(models_root, &relative, true).is_some()
        });
        present.then(|| SdCppInstalledVariant {
            variant: entry["variant"].as_str().unwrap_or("cuda12").to_owned(),
            runtime_id: entry["runtimeId"].as_str().unwrap_or("").to_owned(),
            backend: entry["backend"].as_str().unwrap_or("cuda0").to_owned(),
            directory: dir.to_owned(),
            server_files: server_files.clone(),
        })
    };
    let receipt_rel = format!("{dir}/huiyu-sdcpp-runtime.json");
    if let Some(receipt_path) = resources::file(models_root, &receipt_rel, true) {
        if !receipt_path.metadata().is_ok_and(|meta| meta.len() <= 65536) {
            return None;
        }
        let bytes = std::fs::read(&receipt_path).ok()?;
        let receipt: Value = serde_json::from_slice(&bytes).ok()?;
        let declared_variant = receipt["variant"].as_str()?;
        let declared_runtime_id = receipt["runtimeId"].as_str()?;
        let declared_backend = receipt["backend"].as_str()?;
        let entry = variants.iter().find(|v| {
            v["variant"].as_str() == Some(declared_variant)
                && v["runtimeId"].as_str() == Some(declared_runtime_id)
                && v["backend"].as_str() == Some(declared_backend)
        })?;
        return matches_variant(entry);
    }
    variants.iter().find_map(matches_variant)
}

pub(crate) fn sd_cpp_runtime_ready(models_root: &Path) -> bool {
    detect_sd_cpp_runtime(models_root).is_some()
}

pub(crate) fn anima_hires_dimensions(spec: &Value, width: u32, height: u32, scale: f64) -> (u32, u32) {
    let max_side = spec["maxSize"].as_u64().unwrap_or(3072).min(3072) as u32;
    let round = |side| ((f64::from(side) * scale / 16.).round() as u32).min(max_side / 16) * 16;
    (round(width), round(height))
}

fn sd_cpp_upscaler(root: &Path, name: &str) -> Option<PathBuf> {
    let (file, resource) = match name {
        "Remacri" => (resources::REMACRI_FILE, resources::remacri(root)),
        "4x-UltraSharp" => return super::sd_cpp::upscale::verified_ultrasharp(root),
        _ => return None,
    };
    let path = root.join("upscale_models").join(file);
    super::sd_cpp::reject_reparse_chain(root, &path).ok()?;
    resource
}

pub(crate) fn hires_upscalers(root: &Path, sd_cpp: bool) -> Vec<&'static str> {
    let mut upscalers = vec!["Auto", "Latent"];
    let has_remacri = if sd_cpp { sd_cpp_upscaler(root, "Remacri").is_some() } else { resources::remacri(root).is_some() };
    let has_ultra = if sd_cpp { sd_cpp_upscaler(root, "4x-UltraSharp").is_some() } else { resources::ultrasharp(root).is_some() };
    if has_remacri {
        upscalers.push("Remacri");
    }
    if has_ultra {
        upscalers.push("4x-UltraSharp");
    }
    upscalers
}

fn sd_cpp(model: &Value) -> bool {
    is_sd_cpp(model)
}

pub(crate) fn h3_packed_steps(root: &Path, id: &str) -> Option<Vec<u64>> {
    let spec = model(id)?;
    let pack = &spec["localPack"];
    let marker = resources::file(root, "huiyu-model.json", true)?;
    let meta = marker.metadata().ok()?;
    if meta.len() > 1024 * 1024 {
        return None;
    }
    let prepared_at = meta.modified().ok()?;
    let receipt: Value = serde_json::from_slice(&std::fs::read(marker).ok()?).ok()?;
    let converted = receipt["scope"] == "converted-local-weights-sha256"
        && receipt["representation"] == pack["format"] && receipt["sourceRevision"] == pack["revision"];
    let managed = spec["workflow"] == "ref2va" && receipt["scope"] == "downloaded-files-sha256";
    if receipt["schemaVersion"] != 1 || receipt["modelId"] != id
        || receipt["revision"] != spec["revision"] || !(converted || managed) {
        return None;
    }
    let files = receipt["files"].as_array();
    let mut steps = vec![pack["standardSteps"].as_u64().unwrap_or(4)];
    for asset in pack["files"].as_array()? {
        let name = asset["path"].as_str()?;
        let file = files.and_then(|rows| rows.iter().find(|row| row["path"] == name));
        if asset["optional"] == true && file.is_none() && !root.join(name).exists() {
            continue;
        }
        let meta = resources::file(root, name, true)?.metadata().ok()?;
        if converted && file.is_none_or(|file| file["sha256"] != asset["sha256"] || file["bytes"] != asset["bytes"])
            || meta.len() != asset["bytes"].as_u64()? || meta.modified().ok()? > prepared_at {
            return None;
        }
        if name == "loras/turbo-8.safetensors" {
            steps.push(8);
        }
    }
    Some(steps)
}

pub(crate) fn h3_accelerator(root: &Path, id: &str, name: &str) -> bool {
    let verify = || -> Option<bool> {
        let files = model(id)?["localPack"]["accelerators"][name].as_array()?;
        let marker = resources::file(root, &format!("accelerators/{name}.receipt"), true)?;
        let meta = marker.metadata().ok()?;
        if meta.len() > 16 * 1024 { return None; }
        let stamp = meta.modified().ok()?;
        let receipt: Value = serde_json::from_slice(&std::fs::read(marker).ok()?).ok()?;
        if receipt["schemaVersion"] != 1 || receipt["modelId"] != id || receipt["accelerator"] != name
            || receipt["files"].as_array()? != files { return None; }
        for row in files {
            let meta = resources::file(root, row["path"].as_str()?, true)?.metadata().ok()?;
            if meta.len() != row["bytes"].as_u64()? || meta.modified().ok()? > stamp { return None; }
        }
        Some(true)
    };
    verify().unwrap_or(false)
}

pub(crate) fn model_issue(root: &Path, id: &str) -> Option<String> {
    model(id)
        .ok_or_else(|| "该模型尚无原生适配".to_owned())
        .and_then(|model| {
            if sd_cpp(model) {
                return sd_cpp_files(root.parent().ok_or("缺少原生模型根目录")?, id);
            }
            if model["runner"] == "musetalk-native" {
                return pinned_files(root.parent().ok_or("缺少原生模型根目录")?, model);
            }
            if model["runner"] == "longcat-avatar" {
                return super::model_layout::inspect_managed_bundle(root, id, false);
            }
            super::model_layout::inspect_adapter(root, model)?;
            if let Some(asset) = model.get("kreaInt8") {
                let marker = root.join("huiyu-model.json");
                let receipt = std::fs::symlink_metadata(&marker).ok().filter(|m| m.is_file() && m.len() <= 65536)
                    .and_then(|_| std::fs::read(marker).ok())
                    .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok());
                let ready = receipt.is_some_and(|r| r["schemaVersion"] == 1 && r["modelId"] == id
                    && r["scope"] == "local-krea-int8-convrot" && r["revision"] == model["revision"]
                    && r["checkpoint"] == *asset && r["componentsSha256"].as_str().is_some_and(|s|
                        s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())));
                if !ready || !std::fs::symlink_metadata(root.join("transformer/diffusion_pytorch_model.safetensors"))
                    .is_ok_and(|m| m.is_file() && Some(m.len()) == asset["bytes"].as_u64()) {
                    return Err("Krea INT8 导入凭据或权重不完整，请重新核对作者原始文件。".into());
                }
            }
            if model["packedManga"] == true {
                super::model_layout::inspect_managed_bundle(root, id, true)?;
            }
            if (model["workflow"] == "ref2va" || id == "minimax-h3" && root.join("transformer/comfy.safetensors").is_file())
                && h3_packed_steps(root, id).is_none() {
                return Err("H3 本地权重与导入凭据不匹配，请在控制室重新准备。".into());
            }
            if model["family"] == "moss-image" {
                if !root
                    .join("transformer/diffusion_pytorch_model.safetensors")
                    .is_file()
                    && !moss_int8_ready(root, &model["mossInt8"], "huiyu-moss-int8.json")
                {
                    return Err("请在控制室继续准备 MOSS 主模型".to_owned());
                }
                if !moss_bf16_ready(root)
                    && !moss_int8_ready(root, &model["mossTextInt8"], "huiyu-moss-text-int8.json")
                {
                    return Err("请在控制室继续准备 MOSS 文本编码器".to_owned());
                }
            }
            Ok(())
        })
        .err()
}

fn sd_cpp_files(root: &Path, id: &str) -> std::result::Result<(), String> {
    checked_sd_cpp_model_dir(root, id).map(|_| ())
}

pub(crate) fn checked_sd_cpp_model_dir(root: &Path, id: &str) -> std::result::Result<PathBuf, String> {
    if detect_sd_cpp_runtime(root).is_none() {
        return Err("缺少原生 sd.cpp 执行器组件，请在控制室一键准备原生核心".into());
    }
    let directory = sd_cpp_model_dir(root, id)
        .ok_or_else(|| format!("模型根目录内缺少 {id} 的模型文件夹"))?;
    for asset in sd_cpp_assets(id).ok_or("缺少原生权重清单")? {
        if asset.resolve(root, id).is_none() {
            return Err(format!("原生权重缺失或长度不符，请准备 {}", asset.path));
        }
    }
    Ok(directory)
}

fn pinned_files(base: &Path, model: &Value) -> std::result::Result<(), String> {
    for id in model["components"].as_object().unwrap().values() {
        let asset = &manifest()["keyframeAssets"][id.as_str().unwrap()];
        let path = asset["path"].as_str().unwrap();
        let size = resources::file(base, path, true)
            .and_then(|file| file.metadata().ok())
            .map(|metadata| metadata.len());
        if size != asset["bytes"].as_u64() {
            return Err(format!("原生权重缺失或长度不符，请准备 {path}"));
        }
    }
    Ok(())
}

fn moss_int8_ready(root: &Path, spec: &Value, marker: &str) -> bool {
    spec["path"].as_str().is_some_and(|file| {
        root.join(marker).is_file()
            && std::fs::metadata(root.join(file))
                .is_ok_and(|info| info.is_file() && spec["bytes"].as_u64() == Some(info.len()))
    })
}

fn moss_bf16_ready(root: &Path) -> bool {
    root.join("text_encoder/model.safetensors.index.json")
        .is_file()
        || root.join("text_encoder/model.safetensors").is_file()
}
pub(crate) fn settings(settings: &Settings) -> Result<Settings> {
    let mut adapter = settings.clone();
    adapter.worker = settings.worker.with_file_name("adapter_worker.py");
    if !adapter.worker.is_file() {
        return Err(crate::python_extension::unavailable());
    }
    adapter.python = settings.adapter_python.clone().ok_or_else(|| {
        ApiError::new(
            503,
            "NATIVE_ADAPTER_RUNTIME_MISSING",
            "请在控制室选择所需图像模型并准备原生运行库，或在高级设置中复用已有独立 Python",
        )
    })?;
    // Anima's Cosmos backend and residency do not configure other model families.
    adapter.acceleration = "native".into();
    adapter.memory_policy = settings.adapter_memory_policy.clone();
    Ok(adapter)
}
pub(crate) fn dedicated_runtime(id: &str) -> bool {
    model(id).is_some_and(|spec| spec["runner"] == "longcat-avatar")
}

pub(crate) fn longcat_python(models_root: &Path) -> PathBuf {
    let fallback = models_root.parent().unwrap_or(models_root)
        .join("environments/longcat-avatar")
        .join(if cfg!(windows) { "Scripts/python.exe" } else { "bin/python" });
    std::env::var_os("HUIYU_LONGCAT_PYTHON").map(PathBuf::from).unwrap_or(fallback)
}

pub(crate) fn longcat_environment_root(python: &Path) -> &Path {
    let bin = python.parent().unwrap_or(python);
    if bin.ends_with("Scripts") || bin.ends_with("bin") { bin.parent().unwrap_or(bin) } else { bin }
}

pub(crate) fn longcat_environment(python: &Path) -> Result<()> {
    if !python.is_absolute() || !python.is_file() {
        return Err(ApiError::new(503, "NATIVE_ADAPTER_RUNTIME_MISSING",
            format!("请准备 LongCat 专用 Python：{}，或设置 HUIYU_LONGCAT_PYTHON", python.display())));
    }
    let source = std::env::var_os("HUIYU_LONGCAT_SOURCE").map(PathBuf::from)
        .unwrap_or_else(|| longcat_environment_root(python).join("upstream/LongCat-Video"));
    if !source.join("longcat_video/pipeline_longcat_video_avatar.py").is_file() {
        return Err(ApiError::new(503, "NATIVE_ADAPTER_RUNTIME_MISSING",
            format!("请准备固定版本的 LongCat-Video 源码：{}，或设置 HUIYU_LONGCAT_SOURCE", source.display())));
    }
    Ok(())
}

fn model_settings(settings: &Settings, id: &str) -> Result<Settings> {
    if model(id).is_some_and(|spec| spec["runner"] == "musetalk-native") {
        let mut local = settings.clone();
        local.adapter_python = super::config::sd_cpp_python(settings);
        let adapter = self::settings(&local)?;
        if let Some(issue) =
            resources::worker_bundle_issue(&adapter.worker, &["musetalk_native.py", "musetalk_ink.py"])
        {
            return Err(ApiError::new(503, "NATIVE_ADAPTER_RUNTIME_MISSING", issue));
        }
        return Ok(adapter);
    }
    if !dedicated_runtime(id) { return self::settings(settings); }
    let python = longcat_python(&settings.models_root);
    longcat_environment(&python)?;
    let mut dedicated = settings.clone();
    dedicated.adapter_python = Some(python);
    let adapter = self::settings(&dedicated)?;
    if let Some(issue) = resources::worker_bundle_issue(&adapter.worker, &["longcat_avatar.py"]) {
        return Err(ApiError::new(503, "NATIVE_ADAPTER_RUNTIME_MISSING", issue));
    }
    Ok(adapter)
}
pub(super) fn validate_runtime(settings: &Settings) -> Result<()> {
    settings.validate_files_sync()?;
    if let Some(issue) = resources::worker_bundle_issue(&settings.worker, FILES) {
        return Err(ApiError::new(503, "NATIVE_ADAPTER_RUNTIME_MISSING", issue));
    }
    Ok(())
}

#[cfg(test)]
pub(crate) mod sd_cpp_test_files {
    use super::*;

    pub(crate) fn runtime(root: &Path) -> PathBuf {
        let directory = root.join("_runners/sd-cpp");
        std::fs::create_dir_all(&directory).unwrap();
        for binary in sd_cpp_runtime_manifest()["variants"][0]["serverFiles"].as_object().unwrap().keys() {
            std::fs::write(directory.join(binary), b"test fixture").unwrap();
        }
        directory
    }

    pub(crate) fn sized_file(path: &Path, data: &[u8], bytes: u64) {
        use std::io::Write;
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let mut file = std::fs::File::create(path).unwrap();
        if bytes > 1024 * 1024 {
            #[cfg(windows)]
            {
                use std::{ffi::c_void, os::windows::io::AsRawHandle};
                #[link(name = "kernel32")]
                unsafe extern "system" {
                    fn DeviceIoControl(
                        handle: *mut c_void, code: u32, input: *mut c_void, input_len: u32,
                        output: *mut c_void, output_len: u32, returned: *mut u32,
                        overlapped: *mut c_void,
                    ) -> i32;
                }
                let null = std::ptr::null_mut();
                let mut returned = 0;
                // FSCTL_SET_SPARSE keeps pinned multi-GiB fixtures cheap on NTFS.
                let success = unsafe { DeviceIoControl(file.as_raw_handle(), 0x900c4, null, 0, null, 0, &mut returned, null) };
                assert_ne!(success, 0, "{}", std::io::Error::last_os_error());
            }
        }
        file.write_all(data).unwrap();
        file.set_len(bytes).unwrap();
    }

    pub(crate) fn model_assets(root: &Path, id: &str) {
        for asset in sd_cpp_assets(id).unwrap() {
            sized_file(&root.join(asset.path), b"weights fixture", asset.bytes);
        }
    }

    #[tokio::test]
    async fn moss_upscale_uses_only_sd_cpp_and_remacri() {
        let temp = tempfile::tempdir().unwrap();
        let mut settings = Settings::discovered(temp.path()).0;
        settings.adapter_python = None;
        let runner = runtime(&settings.models_root);
        let remacri = settings.models_root.join("upscale_models").join(resources::REMACRI_FILE);
        std::fs::create_dir_all(remacri.parent().unwrap()).unwrap();
        std::fs::write(&remacri, b"upscaler fixture").unwrap();
        let id = "moss-miaomiao-base-v1.1";
        let input = json!({"modelId":id,"family":"moss-image","operation":"upscale",
            "mossUpscaleScale":1.5,"width":768,"height":768});
        let native = plan(&settings, input.clone(), None).await.unwrap();
        assert!(native.sd_cpp);
        assert!(native.settings.adapter_python.is_none());
        assert_eq!(native.upscale_model_path, Some(remacri.canonicalize().unwrap()));
        let status = Status::new(&settings).model(id);
        assert_eq!(status["mossRemacri"], true);
        assert_eq!(status["available"], false);
        std::fs::remove_file(runner.join("sd-cli.exe")).unwrap();
        let python = temp.path().join("python.exe");
        std::fs::write(&python, b"python fixture").unwrap();
        settings.adapter_python = Some(python.clone());
        let fallback = plan(&settings, input, None).await.unwrap();
        assert!(!fallback.sd_cpp);
        assert_eq!(fallback.settings.python, python);
    }

    #[tokio::test]
    async fn h3_turbo_is_available_without_python_and_dwd_uses_python() {
        let temp = tempfile::tempdir().unwrap();
        let mut settings = Settings::discovered(temp.path()).0;
        settings.adapter_python = None;
        let root = settings.models_root.clone();
        runtime(&root);
        for steps in [4, 8] {
            for asset in h3_sd_assets(steps).unwrap() {
                let path = root.join(asset.path);
                if !path.exists() { sized_file(&path, b"H3 fixture", asset.bytes); }
            }
        }
        let status = Status::new(&settings).model(H3_VIDEO);
        assert_eq!(status["available"], true);
        assert_eq!(status["engine"], "sd-cpp");
        assert_eq!(status["turboSteps"], json!([4, 8]));
        for steps in [4, 8] {
            let input = json!({"modelId":H3_VIDEO, "steps":steps, "nativeModelFormat":H3_SD_FORMAT});
            assert!(plan(&settings, input, None).await.unwrap().sd_cpp);
        }
        std::fs::remove_file(root.join("minimax-h3/loras/turbo-4.safetensors")).unwrap();
        assert_eq!(Status::new(&settings).model(H3_VIDEO)["turboSteps"], json!([8]));
        let dwd = |key: &str| json!({"modelId":H3_VIDEO, key:2, "h3Decoder":"dwd"});
        for key in ["steps", "turboSteps"] {
            assert_eq!(plan(&settings, dwd(key), None).await.err().unwrap().code,
                "NATIVE_ADAPTER_RUNTIME_MISSING");
        }

        let spec = model(H3_VIDEO).unwrap();
        let pack = &spec["localPack"];
        let model_root = root.join(H3_VIDEO);
        let write = |name: &str, value: Value| {
            let path = model_root.join(name);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, value.to_string()).unwrap();
        };
        let mut index = manifest()["layouts"]["MiniMaxH3ModularPipeline"].clone();
        index["_class_name"] = spec["pipeline"].clone();
        index["_blocks_class_name"] = spec["blocks"].clone();
        write("modular_model_index.json", index.clone());
        for name in ["transformer", "text_encoder", "vae", "audio_vae"] {
            write(&format!("{name}/config.json"), json!({}));
        }
        for name in ["scheduler", "audio_scheduler"] {
            write(&format!("{name}/scheduler_config.json"), json!({"_class_name": index[name][1]}));
        }
        for name in ["processor", "tokenizer"] {
            write(&format!("{name}/tokenizer_config.json"), json!({}));
            write(&format!("{name}/tokenizer.json"), json!({}));
        }
        write("processor/preprocessor_config.json", json!({}));
        write("processor/chat_template.json", json!({"chat_template":"fixture"}));
        for row in pack["files"].as_array().unwrap() {
            let path = model_root.join(row["path"].as_str().unwrap());
            if !path.exists() { sized_file(&path, b"H3 fixture", row["bytes"].as_u64().unwrap()); }
        }
        write("huiyu-model.json", json!({"schemaVersion":1,"modelId":H3_VIDEO,
            "revision":spec["revision"],"scope":"converted-local-weights-sha256",
            "representation":pack["format"],"sourceRevision":pack["revision"],"files":pack["files"]}));
        let dwd_files = &pack["accelerators"]["dwd"];
        for row in dwd_files.as_array().unwrap() {
            sized_file(&model_root.join(row["path"].as_str().unwrap()), b"DWD fixture", row["bytes"].as_u64().unwrap());
        }
        write("accelerators/dwd.receipt", json!({"schemaVersion":1,"modelId":H3_VIDEO,"accelerator":"dwd","files":dwd_files}));
        assert!(h3_accelerator(&model_root, H3_VIDEO, "dwd"));
        settings.worker = temp.path().join("worker.py");
        let python = temp.path().join("python.exe");
        std::fs::write(&python, b"test interpreter").unwrap();
        for name in FILES { std::fs::write(settings.worker.with_file_name(name), b"test worker").unwrap(); }
        settings.adapter_python = Some(python.clone());
        for key in ["steps", "turboSteps"] {
            let python_plan = plan(&settings, dwd(key), None).await.unwrap();
            assert!(!python_plan.sd_cpp);
            assert_eq!(python_plan.input["steps"], 2);
            assert_eq!(python_plan.settings.python, python);
        }
    }

    #[tokio::test]
    async fn qwen_routes_to_sd_cpp_then_falls_back_to_legacy_python() {
        let id = "qwen-image-2.1-manga-int8";
        let temp = tempfile::tempdir().unwrap();
        let mut settings = Settings::discovered(temp.path()).0;
        settings.adapter_python = None;
        let models = &settings.models_root;
        let qwen_dir = models.join(id);
        let runner = runtime(models);
        model_assets(models, id);
        let spec = model(id).unwrap();
        let input = json!({"modelId": id, "family": "qwen-image"});
        let status = Status::new(&settings);
        assert_eq!(status.model(id)["available"], true);
        assert_eq!(status.model(id)["zeroPython"], true);
        assert!(checked_sd_cpp_model_dir(models, id).is_ok());
        assert!(plan(&settings, input.clone(), None).await.unwrap().sd_cpp);

        // An unlisted executable must make the runtime unavailable.
        std::fs::write(runner.join("extra.dll"), b"unexpected").unwrap();
        assert_eq!(Status::new(&settings).model(id)["zeroPython"], false);
        assert_eq!(plan(&settings, input.clone(), None).await.err().unwrap().code, "NATIVE_ADAPTER_RUNTIME_MISSING");

        let worker = temp.path().join("worker.py");
        settings.worker = worker.clone();
        let python = temp.path().join("python.exe");
        std::fs::write(&python, b"test interpreter").unwrap();
        for name in FILES {
            std::fs::write(worker.with_file_name(name), b"test worker").unwrap();
        }
        settings.adapter_python = Some(python.clone());
        let mut index = manifest()["layouts"]["QwenImage21Pipeline"].clone();
        index["_class_name"] = spec["pipeline"].clone();
        index["sample_sigmas"] = spec["sampleSigmas"].clone();
        for entry in index.as_object_mut().unwrap().values_mut().filter(|v| v.is_array() && v[0].is_string()) {
            entry.as_array_mut().unwrap().truncate(2);
        }
        let bundle = super::super::model_layout::managed_bundle(id).unwrap();
        for file in bundle["files"].as_array().unwrap() {
            let path = file["path"].as_str().unwrap();
            if path.ends_with(".safetensors") { continue; }
            let data = match path {
                "model_index.json" => index.to_string(),
                "scheduler/scheduler_config.json" => json!({"_class_name": index["scheduler"][1]}).to_string(),
                "processor/processor_config.json" => json!({"image_processor": {}}).to_string(),
                _ => "{}".to_owned(),
            };
            let bytes = file["bytes"].as_u64().unwrap();
            assert!(data.len() as u64 <= bytes);
            let data = if path.ends_with(".json") {
                let mut data = data.into_bytes();
                data.resize(bytes as usize, b' ');
                data
            } else {
                data.into_bytes()
            };
            sized_file(&qwen_dir.join(path), &data, bytes);
        }
        std::fs::write(qwen_dir.join("huiyu-model.json"),
            json!({"schemaVersion":1,"modelId":id,"revision":bundle["revision"],"scope":"downloaded-files-sha256"}).to_string()).unwrap();

        let status = Status::new(&settings);
        assert_eq!(status.model(id)["available"], true, "{}", status.model(id));
        assert_eq!(status.model(id)["zeroPython"], false);
        let python_plan = plan(&settings, input.clone(), None).await.unwrap();
        assert!(!python_plan.sd_cpp);
        assert_eq!(python_plan.settings.python, python);
        std::fs::remove_file(runner.join("extra.dll")).unwrap();
        assert!(checked_sd_cpp_model_dir(&settings.models_root, id).is_ok());
    }
}

/// One filesystem inspection per status request. Each submission checks again.
pub(crate) struct Status<'a> {
    settings: &'a Settings,
    pub(crate) runtime_error: Option<ApiError>,
    pub(crate) sd_cpp_ready: bool,
    pub(crate) ref2va_native_ready: bool,
}

impl<'a> Status<'a> {
    pub(crate) fn new(settings: &'a Settings) -> Self {
        let runtime_error = self::settings(settings)
            .and_then(|adapter| validate_runtime(&adapter))
            .err();
        Self {
            settings,
            runtime_error,
            sd_cpp_ready: sd_cpp_runtime_ready(&settings.models_root),
            ref2va_native_ready: super::ref2va_native::runtime_ready(settings),
        }
    }

    fn issue(&self, id: &str, path: &Path, zero_python: bool) -> Option<String> {
        if zero_python {
            return sd_cpp_files(&self.settings.models_root, id).err();
        }
        if dedicated_runtime(id) || model(id).is_some_and(|spec| spec["runner"] == "musetalk-native") {
            if let Err(error) = model_settings(self.settings, id).and_then(|adapter| validate_runtime(&adapter)) {
                return Some(error.message);
            }
        } else if let Some(error) = &self.runtime_error {
            return Some(error.message.clone());
        }
        if within(&self.settings.models_root, path).is_none() {
            Some(format!("模型根目录内缺少 {id} 的模型文件夹"))
        } else {
            model_issue(path, id)
        }
    }

    pub(crate) fn image_count(&self) -> usize {
        manifest()["models"]
            .as_object()
            .unwrap()
            .iter()
            .filter(|(id, spec)| {
                spec["media"] == "image"
                    && self
                        .issue(id, &self.settings.models_root.join(id), use_sd_cpp(id, self.sd_cpp_ready))
                        .is_none()
            })
            .count()
    }

    pub(crate) fn h3_python_ready(&self, id: &str) -> bool {
        self.issue(id, &self.settings.models_root.join(id), false).is_none()
    }

    pub(crate) fn model(&self, id: &str) -> Value {
        let settings = self.settings;
        let Some(model) = model(id) else {
            return json!({"id":id,"available":false,"readiness":"unavailable", "validation":"待主力机验证",
            "unavailableReason":manifest()["pendingVideo"][id].as_str().unwrap_or("尚无原生适配")});
        };
        let path = settings.models_root.join(id);
        let h3_sd_steps = if id == H3_VIDEO {
            h3_sd_steps_for_runtime(&settings.models_root, self.sd_cpp_ready)
        } else { vec![] };
        let ref2va_native = id == "minimax-h3-ref2va" && self.ref2va_native_ready;
        let zero_python = !h3_sd_steps.is_empty() || use_sd_cpp(id, self.sd_cpp_ready)
            || (ref2va_native && self.runtime_error.is_some());
        let issue = if !h3_sd_steps.is_empty() {
            None
        } else if ref2va_native {
            if within(&settings.models_root, &path).is_none() {
                Some(format!("模型根目录内缺少 {id} 的模型文件夹"))
            } else {
                model_issue(&path, id)
            }
        } else {
            self.issue(id, &path, zero_python)
        };
        let keyframe = model["family"] == "keyframe";
        let lora = model["lora"] == true;
        let mut capabilities = json!({"txt2img":model["media"]=="image" && !keyframe,"img2img":model["edit"],"negative":model["negative"],
        "lora":lora,"noLora":true,"characterIdentity":model["family"] == "anima" && lora,"mask":false,"hires":false,"rcas":false,"teaCache":false,"weightSyntax":false,"fixedSampling":model["distilled"]==true,"experimental":true,
        "maxReferenceImages":model["maxReferenceImages"].as_u64().unwrap_or(if model["family"]=="qwen-image"{4}else{0})});
        if keyframe || model["family"] == "anima" {
            for field in ["minSize", "maxSize", "alignment"] {
                capabilities[field] = model[field].clone();
            }
        }
        let native_anima = model["family"] == "anima" && zero_python && self.sd_cpp_ready;
        if native_anima {
            capabilities["teaCache"] = json!(true);
            capabilities["hires"] = json!(true);
            capabilities["hiresUpscalers"] = json!(hires_upscalers(&settings.models_root, true));
            capabilities["hiresOnly"] = json!(true);
            capabilities["rcas"] = json!(true);
            capabilities["weightSyntax"] = json!(true);
            capabilities["mask"] = json!(true);
            capabilities["manualMask"] = json!(true);
            capabilities["automaticMask"] = json!(super::clipseg_onnx::available(&settings.models_root));
        }
        let moss_remacri = model["family"] == "moss-image" && if self.sd_cpp_ready {
            sd_cpp_upscaler(&settings.models_root, "Remacri").is_some()
        } else {
            resources::remacri(&settings.models_root).is_some()
        };
        if model["runner"] == "wan-a14b-sd" {
            capabilities["firstLastFrame"] = json!(true);
            capabilities["tiledVae"] = json!(true);
            capabilities["resolutions"] = json!([480, 720]);
            capabilities["stepOptions"] = model["stepOptions"].clone();
            capabilities["graphBudgetGiB"] = model["graphBudgetGiB"].clone();
        }
        if model["runner"] == "musetalk-native" {
            capabilities["audioDriven"] = json!(true);
            capabilities["maxAudioFrames"] = model["maxFrames"].clone();
            capabilities["fps"] = model["fps"].clone();
        }
        let mut status = json!({"id":id,"label":model["label"],"family":model["family"],"available":issue.is_none(),
        "profileId":model["profileId"],"sizes":model["sizes"],"zeroPython":zero_python,
        "readiness":if issue.is_none(){"files-ready"}else{"unavailable"},"unavailableReason":issue,
        "validation":"待主力机验证","generationVerified":false,"performanceVerified":false,
        "repository":model["repository"],"sourceRevision":model["revision"],"license":model["license"],"licenseUrl":model["licenseUrl"],
        "defaults":{"steps":model["steps"],"cfg":model["cfg"],"sampler":model["sampler"].as_str().unwrap_or("euler"),"scheduler":model["scheduler"].as_str().unwrap_or("model-config"),"teaCache":false},
        "mossAcceleration":model["mossAcceleration"],
        "mossAdaptiveSpectrum":model["mossAdaptiveSpectrum"],
        "mossErSde":model["mossPreview"]["sampler"] == "er-sde",
        "mossSpectrumFlexWindow":model["mossSpectrumFlexWindow"],
        "mossRemacri":moss_remacri,
        "mossTextPrecision":model["mossTextPrecision"],
        "mossTextBf16Ready":model["family"] == "moss-image" && moss_bf16_ready(&path),
        "mossCompile":model["mossCompile"],
        "mossFp16Ready":model["family"] == "moss-image" && path.join("transformer/diffusion_pytorch_model.safetensors").is_file(),
        "mossInt8Ready":moss_int8_ready(&path, &model["mossInt8"], "huiyu-moss-int8.json"),
        "mossTextInt8Ready":moss_int8_ready(&path, &model["mossTextInt8"], "huiyu-moss-text-int8.json"),
        "durationFrames":model["durationFrames"],"canvases":model["canvases"],"fps":model["fps"],"audio":model["audio"],
        "capabilities":capabilities,
        "modes":if model["media"]=="video" || keyframe {model["modes"].clone()}else if model["edit"]==true{json!(["text","image"])}else{json!(["text"])}});
        if native_anima {
            let enable_cache = model["steps"].as_u64().unwrap_or(30) > 12;
            status["defaults"]["teaCache"] = json!(enable_cache);
            status["defaults"]["teaCacheThresh"] = json!(0.10);
            status["teaCacheProfile"] = json!({"support":"sd-cpp-easycache","readiness":"builtin",
                "policy":"sd-cpp-easycache","validation":"on-load","performanceVerified":false,"qualityVerified":false});
        }
        if let Some(first) = h3_sd_steps.first() {
            let sd = &model["sdCpp"];
            status["engine"] = json!("sd-cpp");
            status["label"] = json!("MiniMax H3 · sd.cpp Turbo");
            status["defaults"]["steps"] = json!(first);
            status["attentionModes"] = sd["attentionModes"].clone();
            status["durationFrames"] = sd["durationFrames"].clone();
            status["fps"] = sd["fps"].clone();
        }
        if id == H3_VIDEO {
            let python_steps = self.h3_python_ready(id).then(|| h3_packed_steps(&path, id)).flatten();
            let dwd = python_steps.is_some() && h3_accelerator(&path, id, "dwd");
            status["h3Dwd"] = json!(dwd);
            status["turboSteps"] = json!([2, 4, 8].into_iter().filter(|&n| {
                if n == 2 { dwd } else {
                    h3_sd_steps.contains(&n) || python_steps.as_ref().is_some_and(|steps| steps.contains(&n))
                }
            }).collect::<Vec<_>>());
        }
        if let Some(strength) = model.get("defaultLoraStrength") {
            status["defaults"]["loraStrength"] = strength.clone();
        }
        if zero_python && model["family"] == "moss-image" {
            status["mossInt8Ready"] = json!(issue.is_none());
        }
        if ref2va_native {
            status["ref2vaNativeReady"] = json!(true);
        }
        status
    }
}
pub(crate) async fn plan(
    settings: &Settings,
    mut input: Value,
    image: Option<super::InputFile>,
) -> Result<Plan> {
    let id = input["modelId"]
        .as_str()
        .ok_or_else(|| ApiError::invalid("缺少模型 ID"))?;
    let upscale = input["mossUpscaleScale"].is_number();
    let anima_pixel_only = input["family"] == "anima" && input["hiresOnly"] == true
        && input["hiresUpscaler"] == "Remacri";
    if !upscale && is_sd_cpp_id(id) && input["family"] == "moss-image" {
        if input["mossCompile"] == true {
            return Err(ApiError::invalid("免 Python MOSS 不需要 torch.compile（请保持 mossCompile=false）"));
        }
        if !input["mossAcceleration"].is_null()
            && !matches!(input["mossAcceleration"].as_str(), Some("off" | "spectrum"))
        {
            return Err(ApiError::invalid("免 Python MOSS 仅支持 off 或 spectrum 缓存加速模式"));
        }
    }
    let installed = (upscale || prefers_sd_cpp(id)) && sd_cpp_runtime_ready(&settings.models_root);
    let h3_steps = if id == H3_VIDEO && h3_sd_compatible(&input)
        && (input["nativeAdapterVersion"].is_null() || input["nativeModelFormat"] == H3_SD_FORMAT)
    {
        h3_requested_steps(&input).filter(|steps| h3_sd_steps(&settings.models_root).contains(steps))
    } else { None };
    if input["nativeModelFormat"] == H3_SD_FORMAT && h3_steps.is_none() {
        return Err(ApiError::new(503, "NATIVE_MODEL_UNAVAILABLE", "所选 MiniMax H3 原生 Turbo 权重或执行器未就绪"));
    }
    let zero_python = (upscale && installed) || h3_steps.is_some() || use_sd_cpp(id, installed);
    let ref2va_native = !zero_python && super::ref2va_native::selected(&input, settings);
    let adapter = if zero_python || ref2va_native {
        settings.clone()
    } else {
        model_settings(settings, id)?
    };
    let inspected = adapter.clone();
    let root = adapter.models_root.clone();
    let model_id = id.to_owned();
    if model_id == H3_VIDEO && let Some(steps) = h3_requested_steps(&input) {
        input["steps"] = json!(steps);
    }
    let hires = zero_python && input["hiresFix"] == true
        && model(&model_id).is_some_and(|spec| spec["family"] == "anima");
    let requested_upscaler = input["requestedHiresUpscaler"].as_str()
        .or_else(|| input["hiresUpscaler"].as_str()).unwrap_or("Auto").to_owned();
    if hires {
        input["requestedHiresUpscaler"] = json!(requested_upscaler);
    }
    let text_auto = !zero_python && input["mossTextPrecision"] == "auto";
    let (path, upscale_model_path, text_precision) = tokio::task::spawn_blocking(move || {
        if !zero_python && !ref2va_native {
            validate_runtime(&inspected)?;
        }
        if upscale {
            let remacri = if zero_python { sd_cpp_upscaler(&root, "Remacri") } else { resources::remacri(&root) };
            let remacri = remacri.ok_or_else(|| {
                ApiError::new(
                    503,
                    "NATIVE_UPSCALER_UNAVAILABLE",
                    "模型根目录 upscale_models 内缺少 Remacri safetensors 文件",
                )
            })?;
            return Ok((root, Some(remacri), None));
        }
        let path = if anima_pixel_only && zero_python {
            Some(root.clone())
        } else if zero_python && h3_steps.is_none() {
            sd_cpp_model_dir(&root, &model_id)
        } else {
            within(&root, &root.join(&model_id))
        }.ok_or_else(|| {
            ApiError::new(
                503,
                "NATIVE_MODEL_UNAVAILABLE",
                format!("模型根目录内缺少 {model_id} 的模型文件夹"),
            )
        })?;
        let issue = if h3_steps.is_some() || (anima_pixel_only && zero_python) { None }
            else if zero_python { sd_cpp_files(&root, &model_id).err() }
            else { model_issue(&path, &model_id) };
        if let Some(issue) = issue {
            return Err(ApiError::new(503, "NATIVE_MODEL_UNAVAILABLE", issue));
        }
        let text_precision = text_auto.then(|| {
            if model(&model_id).is_some_and(|spec| {
                moss_int8_ready(&path, &spec["mossTextInt8"], "huiyu-moss-text-int8.json")
            }) {
                "int8"
            } else {
                "bf16"
            }
        });
        let upscaler = if hires {
            let name = if requested_upscaler == "Auto" { "Remacri" } else { &requested_upscaler };
            let path = sd_cpp_upscaler(&root, name);
            if path.is_none() && matches!(requested_upscaler.as_str(), "Remacri" | "4x-UltraSharp") {
                return Err(ApiError::new(503, "NATIVE_UPSCALER_UNAVAILABLE", format!("模型根目录 upscale_models 内缺少 {name} 权重文件")));
            }
            path
        } else {
            None
        };
        Ok((path, upscaler, text_precision))
    })
    .await
    .map_err(|_| ApiError::new(503, "NATIVE_MODEL_UNAVAILABLE", "模型目录核验未完成"))??;
    if let Some(precision) = text_precision {
        input["mossTextPrecision"] = json!(precision);
    }
    if hires {
        let selected = match upscale_model_path.as_deref().and_then(Path::file_name).and_then(|name| name.to_str()) {
            Some(resources::ULTRASHARP_FILE) => "4x-UltraSharp",
            Some(resources::REMACRI_FILE) => "Remacri",
            _ => "Latent",
        };
        input["hiresUpscaler"] = json!(selected);
        input["superResModel"] = json!(upscale_model_path.as_deref().and_then(Path::file_name).and_then(|name| name.to_str()));
        if selected == "4x-UltraSharp" {
            input["hiresSampler"] = json!("euler");
            input["hiresScheduler"] = json!("normal");
        }
    }
    let mask_model_dir = if zero_python && input["family"] == "anima" && input["maskPrompt"].is_string() {
        if !super::clipseg_onnx::available(&adapter.models_root) {
            return Err(ApiError::new(503, "NATIVE_MASK_MODEL_UNAVAILABLE",
                "自动遮罩需要 CLIPSeg ONNX 与 ONNX Runtime，请在模型资源中准备"));
        }
        Some(super::clipseg_onnx::model_dir(&adapter.models_root))
    } else {
        None
    };
    Ok(Plan {
        sd_cpp: zero_python,
        input: input.into(),
        settings: adapter,
        model_dir: path,
        mask_model_dir,
        upscale_model_path,
        init_image: std::sync::Mutex::new(image),
        last_frame: std::sync::Mutex::new(None),
        driving_media: std::sync::Mutex::new(None),
        reference_images: std::sync::Mutex::new(vec![]),
        mask_image: std::sync::Mutex::new(None),
        pen_lines: std::sync::Mutex::new(None),
        sketch_image: std::sync::Mutex::new(None),
        sketch_model_path: None,
        loras: vec![],
    })
}
