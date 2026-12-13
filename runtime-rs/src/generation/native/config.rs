
use super::resources::{self, within};
use super::*;
use crate::python_extension;
pub(crate) use installation::installed_runtime_for;
use installation::{installed_adapter_runtime, installed_runtime};
pub(super) use installation::{sd_cpp_python, usable_python};
pub(crate) use installation::{managed_adapter_receipt, managed_adapter_runtime_id};
use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Settings {
    pub engine: String,
    // Preserve a saved video provider independently from the drawing provider.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub video_engine: Option<String>,
    #[serde(default = "default_acceleration")]
    pub acceleration: String,
    #[serde(default = "default_memory_policy")]
    pub memory_policy: String,
    #[serde(default = "default_adapter_memory_policy")]
    pub adapter_memory_policy: String,
    pub python: PathBuf,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub adapter_python: Option<PathBuf>,
    pub worker: PathBuf,
    pub models_root: PathBuf,
    pub loras_root: PathBuf,
    #[serde(default)]
    pub remote_url: String,
    #[serde(default)]
    pub remote_key: String,
    #[serde(default)]
    pub remote_serve: bool,
    #[serde(default = "default_remote_port")]
    pub remote_port: u16,
    #[serde(skip)]
    pub environment_overrides: Vec<String>,
}
fn default_acceleration() -> String {
    "auto".into()
}
fn default_remote_port() -> u16 {
    3211
}
fn default_memory_policy() -> String {
    "auto".into()
}
fn default_adapter_memory_policy() -> String {
    "offload".into()
}
impl Settings {
    pub(crate) fn standalone_python(&self) -> Option<PathBuf> {
        sd_cpp_python(self)
    }

    pub(crate) fn inspect_extension(workspace: &Path) -> python_extension::Inspection {
        python_extension::inspect(&worker_app_root(), workspace)
    }

    pub(crate) fn fill_managed_python(
        &mut self,
        workspace: &Path,
        extension: Option<&python_extension::Inspection>,
    ) {
        let root = workspace.join("inference");
        let app = worker_app_root();
        let worker = bundled_worker(&app, workspace, extension);
        if managed_entry(&app, workspace, &self.worker) {
            self.worker = worker.clone();
        }
        if [root.join(python_relative()), root.join(managed_anima_runtime_id()).join(python_relative()),
            root.join(managed_adapter_runtime_id()).join(python_relative())].contains(&self.python)
            && !usable_python(&self.python)
            && let Some((_, receipt)) = installed_runtime(&root, &worker)
            && let Some(python) = receipt["python"].as_str()
        {
            self.python = PathBuf::from(python);
        }
        if self.adapter_python.is_none() {
            self.adapter_python = installed_adapter_runtime(&root, &worker)
                .and_then(|(_, receipt)| receipt["python"].as_str().map(PathBuf::from));
        }
    }
    /// Installation receipts are hints only. Discover bounded local resources,
    /// without executing Python or changing a user's selected engine/settings.
    pub(crate) fn discovered(workspace: &Path) -> (Self, Option<PathBuf>) {
        Self::discovered_with_extension(workspace, None)
    }

    pub(crate) fn discovered_with_extension(
        workspace: &Path,
        extension: Option<&python_extension::Inspection>,
    ) -> (Self, Option<PathBuf>) {
        let root = workspace.join("inference");
        let worker = bundled_worker(&worker_app_root(), workspace, extension);
        let receipt = installed_runtime(&root, &worker);
        let mut models_root = root.join("models");
        if let Some((_, document)) = &receipt
            && let Some(path) = document["modelRoot"].as_str().map(PathBuf::from)
            && !path_eq(&models_root, &path)
            && within(&root, &path).is_some()
            && installed_anima_models(&models_root).next().is_none()
            && installed_anima_models(&path).next().is_some()
        {
            models_root = path;
        }
        let native_loras = root.join("loras");
        let loras_root = native_loras;
        let fallback_python = {
            let legacy = root.join(python_relative());
            if usable_python(&legacy) {
                legacy
            } else {
                root.join(managed_anima_runtime_id()).join(python_relative())
            }
        };
        let python = receipt
            .as_ref()
            .and_then(|(_, value)| value["python"].as_str())
            .map(PathBuf::from)
            .unwrap_or(fallback_python);
        let receipt_path = receipt.map(|(path, _)| path);
        (
            Self {
                engine: "native".into(),
                video_engine: Some("native".into()),
                acceleration: default_acceleration(),
                memory_policy: default_memory_policy(),
                adapter_memory_policy: default_adapter_memory_policy(),
                python,
                adapter_python: installed_adapter_runtime(&root, &worker)
                    .and_then(|(_, value)| value["python"].as_str().map(PathBuf::from)),
                worker,
                models_root,
                loras_root,
                remote_url: String::new(),
                remote_key: String::new(),
                remote_serve: false,
                remote_port: default_remote_port(),
                environment_overrides: Vec::new(),
            },
            receipt_path,
        )
    }

    pub(crate) fn validate(&self) -> Result<()> {
        if !matches!(self.engine.as_str(), "comfy" | "native" | "remote") {
            return Err(ApiError::invalid("推理引擎无效"));
        }
        if self.remote_serve && self.engine != "native" {
            return Err(ApiError::invalid("开放远程绘图时须选择本机原生引擎"));
        }
        if (self.remote_serve || self.engine == "remote")
            && (self.remote_key.len() != 64
                || !self.remote_key.bytes().all(|b| b.is_ascii_hexdigit()))
        {
            return Err(ApiError::invalid("远程连接密钥须为 64 位十六进制字符"));
        }
        if self.remote_serve && self.remote_port == 0 {
            return Err(ApiError::invalid("远程绘图端口无效"));
        }
        if self.engine == "remote" {
            let url = url::Url::parse(&self.remote_url)
                .map_err(|_| ApiError::invalid("远程绘图地址无效"))?;
            if !matches!(url.scheme(), "http" | "https")
                || url.host_str().is_none()
                || !url.username().is_empty()
                || url.password().is_some()
                || url.path() != "/"
                || url.query().is_some()
                || url.fragment().is_some()
            {
                return Err(ApiError::invalid(
                    "远程绘图地址须为不含路径或凭据的 HTTP(S) 地址",
                ));
            }
        }
        if !matches!(self.video_engine(), "comfy" | "native") {
            return Err(ApiError::invalid("视频推理引擎仅支持 comfy 或 native"));
        }
        if !matches!(
            self.acceleration.as_str(),
            "auto" | "native" | "compiled-fused" | "sage" | "compiled-sage" | "compiled-fused-sage"
        ) {
            return Err(ApiError::invalid("独立推理加速模式无效"));
        }
        if !matches!(self.memory_policy.as_str(), "auto" | "resident" | "offload")
            || !matches!(self.adapter_memory_policy.as_str(), "resident" | "offload")
        {
            return Err(ApiError::invalid("独立推理显存策略无效"));
        }
        for path in [
            &self.python,
            &self.worker,
            &self.models_root,
            &self.loras_root,
        ] {
            if !path.is_absolute() || path.to_str().is_none_or(|p| p.contains('\0')) {
                return Err(ApiError::invalid("推理路径必须是有效的绝对路径"));
            }
        }
        if self
            .adapter_python
            .as_ref()
            .is_some_and(|p| !p.is_absolute() || p.to_str().is_none_or(|s| s.contains('\0')))
        {
            return Err(ApiError::invalid("新增模型 Python 必须是有效的绝对路径"));
        }
        Ok(())
    }
    pub(crate) fn video_engine(&self) -> &str {
        self.video_engine
            .as_deref()
            .unwrap_or(if self.engine == "remote" {
                "comfy"
            } else {
                &self.engine
            })
    }
    /// Anima's shipped helpers, without importing Python or checking weights/devices.
    /// Python image and video adapters keep their own bundle declaration.
    pub(crate) async fn validate_anima_files(&self) -> Result<()> {
        let settings = self.clone();
        tokio::task::spawn_blocking(move || {
            settings.validate_files_sync()?;
            if let Some(issue) =
                resources::worker_bundle_issue(&settings.worker, resources::ANIMA_WORKER_FILES)
            {
                return Err(ApiError::new(503, "NATIVE_RUNTIME_UNAVAILABLE", issue));
            }
            Ok(())
        })
        .await
        .map_err(|_| {
            ApiError::new(
                503,
                "NATIVE_RUNTIME_UNAVAILABLE",
                "独立推理运行文件读取未完成",
            )
        })?
    }
    /// Drawing mode accepts either independent image runtime; each submission
    /// still checks the exact selected family, model and helper bundle.
    pub(crate) async fn validate_image_files(&self) -> Result<()> {
        if self.validate_anima_files().await.is_ok() {
            return Ok(());
        }
        let settings = self.clone();
        tokio::task::spawn_blocking(move || {
            if super::adapters::sd_cpp_runtime_ready(&settings.models_root) {
                return Ok(());
            }
            super::adapters::settings(&settings)
                .and_then(|adapter| super::adapters::validate_runtime(&adapter))
        })
        .await
        .map_err(|_| {
            ApiError::new(
                503,
                "NATIVE_RUNTIME_UNAVAILABLE",
                "原生图像运行文件读取未完成",
            )
        })?
    }
    pub(crate) fn validate_files_sync(&self) -> Result<()> {
        self.validate()?;
        python_extension::check_worker(&worker_app_root(), &self.worker)?;
        if !self.worker.is_file() {
            return Err(python_extension::unavailable());
        }
        if !self.python.is_file() {
            return Err(ApiError::new(
                503,
                "NATIVE_RUNTIME_UNAVAILABLE",
                "可选 Python 运行库未准备，请在控制室准备运行库或采用已有环境",
            ));
        }
        Ok(())
    }
    /// Keep diagnostics and all model workers on the same isolated offline policy.
    /// Installed worker sources are read-only: never write Python bytecode beside them.
    /// The caller owns arguments, I/O, process registration and execution limits.
    pub(crate) fn worker_command(&self) -> tokio::process::Command {
        let mut command = crate::native_python::command(&self.python, &self.worker);
        command
            .env("HUIYU_INFERENCE_ACCELERATION", &self.acceleration)
            .env("HUIYU_INFERENCE_MEMORY", &self.memory_policy);
        command
    }
}
/// Snapshot configuration once at service construction. Request paths must use
/// that snapshot, never reread a configuration saved pending application restart.
pub(crate) fn load(config: &Config) -> Result<Settings> {
    let saved = read_optional(&config.runtime_root.join("config.json"))?;
    let mut value = if let Some(inference) = saved.get("inference") {
        let settings =
            <Settings as serde::Deserialize>::deserialize(inference).map_err(|_| config_error())?;
        // Managed setup records its workspace independently of user-selected
        // external paths. A changed workspace must not retain old readiness.
        // Legacy explicit settings have no marker and remain user-owned.
        let moved = saved["inferenceWorkspacePath"]
            .as_str()
            .is_some_and(|workspace| {
                let path = Path::new(workspace);
                path != config.ai_workspace_root.as_path()
                    && path
                        .canonicalize()
                        .ok()
                        .zip(config.ai_workspace_root.canonicalize().ok())
                        .is_none_or(|(saved, current)| saved != current)
            });
        if moved {
            let mut value =
                serde_json::to_value(Settings::discovered(&config.ai_workspace_root).0)?;
            value["videoEngine"] = json!(settings.video_engine());
            value["engine"] = json!(settings.engine);
            value["remoteUrl"] = json!(settings.remote_url);
            value["remoteKey"] = json!(settings.remote_key);
            value["remoteServe"] = json!(settings.remote_serve);
            value["remotePort"] = json!(settings.remote_port);
            value
        } else {
            let mut settings = settings;
            settings.fill_managed_python(&config.ai_workspace_root, None);
            serde_json::to_value(settings)?
        }
    } else {
        serde_json::to_value(Settings::discovered(&config.ai_workspace_root).0)?
    };
    let mut overrides = Vec::new();
    for (key, env) in [
        ("engine", "HUIYU_IMAGE_ENGINE"),
        ("videoEngine", "HUIYU_VIDEO_ENGINE"),
        ("acceleration", "HUIYU_INFERENCE_ACCELERATION"),
        ("memoryPolicy", "HUIYU_INFERENCE_MEMORY"),
        ("adapterMemoryPolicy", "HUIYU_NATIVE_ADAPTER_MEMORY"),
        ("python", "HUIYU_INFERENCE_PYTHON"),
        ("adapterPython", "HUIYU_NATIVE_ADAPTER_PYTHON"),
        ("worker", "HUIYU_INFERENCE_WORKER"),
        ("modelsRoot", "HUIYU_INFERENCE_MODELS_ROOT"),
        ("lorasRoot", "HUIYU_INFERENCE_LORAS_ROOT"),
    ] {
        if let Some(raw) = std::env::var_os(env) {
            value[key] = json!(raw.to_str().ok_or_else(config_error)?);
            overrides.push(key.to_owned());
        }
    }
    let mut settings: Settings = serde_json::from_value(value).map_err(|_| config_error())?;
    settings.validate().map_err(|_| config_error())?;
    settings.environment_overrides = overrides;
    Ok(settings)
}

// Before the split into Engine/Resources/Extensions, setup persisted the
// installer's gateway script. Only migrate that exact path for this install.
fn managed_entry(app: &Path, workspace: &Path, worker: &Path) -> bool {
    path_eq(worker, &app.join(python_extension::WORKER))
        || python_extension::managed_worker(worker, workspace)
        || (huiyu_core::config::extension_root(app) != app
            && app.parent().is_some_and(|install|
                path_eq(worker, &install.join("gateway").join(python_extension::WORKER))))
}

impl Settings {
    pub(crate) fn refresh_missing_worker(&mut self, workspace: &Path) {
        if self.environment_overrides.iter().any(|key| key == "worker") {
            return;
        }
        let app = worker_app_root();
        if !managed_entry(&app, workspace, &self.worker) {
            return;
        }
        if self.worker.is_file() {
            let pending = path_eq(&self.worker, &app.join(python_extension::WORKER))
                && huiyu_core::config::extension_root(&app) != app;
            let replacement = self.worker.ancestors().nth(3).is_some_and(|dir|
                dir.extension().is_none() && dir.with_extension("repaired").is_dir());
            if !pending && !replacement {
                return;
            }
        }
        let snapshot = Self::inspect_extension(workspace);
        if snapshot.view.as_ref().is_some_and(|view| view["state"] == "ready") {
            let overrides = &self.environment_overrides;
            let mut repaired = self.clone();
            repaired.fill_managed_python(workspace, Some(&snapshot));
            self.worker = repaired.worker;
            if !overrides.iter().any(|key| key == "python") {
                self.python = repaired.python;
            }
            if !overrides.iter().any(|key| key == "adapterPython") {
                self.adapter_python = repaired.adapter_python;
            }
        }
    }
}

#[cfg(test)]
#[test]
fn extension_migrates_only_this_installations_gateway() {
    let temp = tempfile::tempdir().unwrap();
    let app = temp.path().join("Resources");
    let workspace = temp.path().join("AI");
    let old = temp.path().join("gateway").join(python_extension::WORKER);
    assert!(!managed_entry(&app, &workspace, &old));
    std::fs::create_dir(temp.path().join("Engine")).unwrap();
    std::fs::write(temp.path().join("Engine/huiyu-runtime.exe"), []).unwrap();
    assert!(managed_entry(&app, &workspace, &old));
    assert!(!managed_entry(&app, &workspace, &workspace.join("gateway").join(python_extension::WORKER)));
}

pub(super) fn app_root() -> PathBuf {
    worker_app_root()
}

fn worker_app_root() -> PathBuf {
    if let Some(root) = std::env::var_os("AICS_APP_ROOT").map(PathBuf::from).filter(|root| root.is_absolute()) {
        return root;
    }
    let installed = std::env::current_exe().ok()
        .and_then(|path| path.parent().map(Path::to_owned));
    if std::env::var("AICS_DESKTOP_PACKAGED").as_deref() == Ok("1") {
        return installed.unwrap_or_default();
    }
    installed.filter(|path| path.join(python_extension::WORKER).is_file()).unwrap_or_else(|| {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .to_owned()
    })
}

fn bundled_worker(
    app: &Path,
    workspace: &Path,
    extension: Option<&python_extension::Inspection>,
) -> PathBuf {
    extension.and_then(|snapshot| snapshot.worker_for(app, workspace))
        .unwrap_or_else(|| python_extension::root(app, workspace).join(python_extension::WORKER))
}
pub(crate) fn python_relative() -> &'static str {
    if cfg!(windows) {
        "venv\\Scripts\\python.exe"
    } else {
        "venv/bin/python"
    }
}
pub(crate) fn managed_anima_runtime_id() -> &'static str {
    static ID: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| {
        serde_json::from_str::<serde_json::Value>(include_str!(
            "../../../../tools/inference/managed-runtime.windows-x64.json"
        ))
        .ok()
        .and_then(|value| value["runtimeId"].as_str().map(str::to_owned))
        .unwrap_or_else(|| "cpython3119-torch280-cu128-v1".into())
    });
    ID.as_str()
}
fn path_eq(a: &Path, b: &Path) -> bool {
    a == b
        || crate::file_paths::key(a)
            .ok()
            .zip(crate::file_paths::key(b).ok())
            .is_some_and(|(x, y)| x == y)
}
fn opt_path_eq(a: Option<&PathBuf>, b: Option<&PathBuf>) -> bool {
    match (a, b) {
        (Some(x), Some(y)) => path_eq(x, y),
        (None, None) => true,
        _ => false,
    }
}
impl Settings {
    pub(crate) fn equivalent(&self, other: &Self) -> bool {
        self.engine == other.engine
            && self.video_engine() == other.video_engine()
            && self.acceleration == other.acceleration
            && self.memory_policy == other.memory_policy
            && self.adapter_memory_policy == other.adapter_memory_policy
            && path_eq(&self.python, &other.python)
            && opt_path_eq(self.adapter_python.as_ref(), other.adapter_python.as_ref())
            && path_eq(&self.worker, &other.worker)
            && path_eq(&self.models_root, &other.models_root)
            && path_eq(&self.loras_root, &other.loras_root)
            && self.remote_url == other.remote_url
            && self.remote_key == other.remote_key
            && self.remote_serve == other.remote_serve
            && self.remote_port == other.remote_port
    }
    pub(crate) fn anima_model_count(&self) -> usize {
        installed_anima_models(&self.models_root).count()
    }
    pub(crate) fn lora_count(&self) -> usize {
        lora_count(&self.loras_root)
    }
}
fn installed_anima_models(root: &Path) -> impl Iterator<Item = &str> {
    crate::images::catalog()["MODELS"]
        .as_object()
        .unwrap()
        .iter()
        .filter_map(move |(id, model)| {
            (model["family"] == "anima"
                && within(root, &root.join(id))
                    .is_some_and(|path| super::model_layout::model_issue(&path).is_none()))
                .then_some(id.as_str())
        })
}
fn lora_count(root: &Path) -> usize {
    crate::images::catalog()["LORAS"]
        .as_object()
        .unwrap()
        .values()
        .filter_map(|lora| lora["file"].as_str())
        .filter(|name| resources::file(root, name, false).is_some())
        .count()
        + crate::images::krea_styles::available_count(root)
}

fn read_optional(path: &std::path::Path) -> Result<Value> {
    match std::fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|_| config_error()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(json!({})),
        Err(_) => Err(config_error()),
    }
}
fn config_error() -> ApiError {
    ApiError::new(
        503,
        "NATIVE_CONFIG_INVALID",
        "独立推理配置无效，请检查引擎及绝对路径",
    )
}

mod installation {
    use super::super::resources::within;
    use super::{Settings, path_eq, python_relative};
    use serde_json::Value;
    use sha2::{Digest, Sha256};
    use std::{
        io::Read,
        path::{Path, PathBuf},
    };

    pub(super) fn installed_runtime(root: &Path, worker: &Path) -> Option<(PathBuf, Value)> {
        installed_runtime_for(root, worker, "requirements.txt")
            .or_else(|| managed_adapter_receipt(root, worker))
    }

    pub(crate) const fn managed_adapter_runtime_id() -> &'static str {
        "cpython3119-torch290-cu128-images-v2"
    }

    pub(crate) fn managed_adapter_receipt(root: &Path, worker: &Path) -> Option<(PathBuf, Value)> {
        let id = managed_adapter_runtime_id();
        let receipt = installed_adapter_runtime(&root.join(id), worker)?;
        static HASH: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| format!("{:x}",
            Sha256::digest(include_bytes!("../../../../tools/inference/managed-adapter-runtime.windows-x64.json"))));
        (receipt.1["managedRuntimeId"] == id && receipt.1["manifestSha256"] == HASH.as_str())
            .then_some(receipt)
    }
    pub(crate) fn installed_adapter_runtime(root: &Path, worker: &Path) -> Option<(PathBuf, Value)> {
        installed_runtime_for(root, worker, "requirements-adapters.txt")
    }

    pub(in crate::generation::native) fn usable_python(python: &Path) -> bool {
        if !python.is_file() {
            return false;
        }
        let Some(bin) = python.parent() else {
            return false;
        };
        if !cfg!(windows)
            || !bin
                .file_name()
                .is_some_and(|n| n.eq_ignore_ascii_case("Scripts"))
        {
            return true;
        }
        if bin
            .parent()
            .is_some_and(|venv| venv.join("pyvenv.cfg").is_file())
        {
            return true;
        }
        // Managed Windows packages can contain the embeddable interpreter directly under Scripts.
        std::fs::read_dir(bin).is_ok_and(|files| {
            files.flatten().any(|entry| {
                let path = entry.path();
                path.extension().is_some_and(|ext| ext == "_pth")
                    && path
                        .file_stem()
                        .and_then(|stem| stem.to_str())
                        .and_then(|s| s.strip_prefix("python"))
                        .is_some_and(|version| {
                            !version.is_empty() && version.bytes().all(|b| b.is_ascii_digit())
                        })
                    && path.is_file()
                    && path.with_extension("dll").is_file()
                    && path.with_extension("zip").is_file()
            })
        })
    }

    /// The sd.cpp worker only imports Pillow. An existing managed image environment
    /// can service it even when the current Diffusers requirements have changed.
    pub(in crate::generation::native) fn sd_cpp_python(settings: &Settings) -> Option<PathBuf> {
        let root = settings.models_root.parent();
        let legacy = root
            .and_then(Path::parent)
            .map(|workspace| workspace.join("ComfyUI"));
        let standalone = |python: &Path| {
            usable_python(python)
                && !legacy
                    .as_ref()
                    .is_some_and(|old| within(old, python).is_some())
                && !python.ancestors().any(|p| {
                    p.file_name()
                        .is_some_and(|n| n.eq_ignore_ascii_case("ComfyUI"))
                })
        };
        if let Some(python) = settings
            .adapter_python
            .as_deref()
            .filter(|path| standalone(path))
        {
            return Some(python.to_owned());
        }
        static MANAGED: std::sync::LazyLock<Value> = std::sync::LazyLock::new(|| {
            serde_json::from_str(include_str!(
                "../../../../tools/inference/managed-adapter-runtime.windows-x64.json"
            ))
            .expect("bundled native image runtime")
        });
        let managed = || {
            let root = root?;
            let id = MANAGED["runtimeId"].as_str()?;
            let folder = within(root, &root.join(id))?;
            let receipt = read_receipt(&within(&folder, &folder.join("runtime-config.json"))?)?;
            let python = within(&folder, &folder.join(python_relative()))?;
            (receipt["schemaVersion"] == 1
                && receipt["engine"] == "native"
                && receipt["managedRuntimeId"] == id
                && receipt["root"]
                    .as_str()
                    .is_some_and(|path| path_eq(Path::new(path), &folder))
                && receipt["python"]
                    .as_str()
                    .is_some_and(|path| path_eq(Path::new(path), &python))
                && usable_python(&python))
            .then_some(python)
        };
        managed().or_else(|| standalone(&settings.python).then(|| settings.python.clone()))
    }

    pub(crate) fn installed_runtime_for(
        root: &Path,
        worker: &Path,
        requirements_name: &str,
    ) -> Option<(PathBuf, Value)> {
        if std::fs::symlink_metadata(root)
            .ok()?
            .file_type()
            .is_symlink()
        {
            return None;
        }
        let requirements = std::fs::read(worker.parent()?.join(requirements_name)).ok()?;
        let expected_hash = format!("{:x}", Sha256::digest(requirements));
        let mut candidates = vec![root.to_owned()];
        // Never recurse into virtual environments, model trees or arbitrary disks.
        // An oversized directory falls back to its own receipt, not an arbitrary subset.
        if let Ok(entries) = std::fs::read_dir(root) {
            let entries: Vec<_> = entries.take(129).collect();
            if entries.len() <= 128 {
                let mut folders: Vec<_> = entries
                    .into_iter()
                    .flatten()
                    .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
                    .map(|entry| entry.path())
                    .collect();
                folders.sort();
                candidates.extend(folders);
            }
        }
        for folder in candidates {
            let path = folder.join("runtime-config.json");
            if within(root, &path).is_none() {
                continue;
            }
            let Some(document) = read_receipt(&path) else {
                continue;
            };
            let Some(python) = document["python"].as_str().map(PathBuf::from) else {
                continue;
            };
            if document["schemaVersion"] != 1
                || document["engine"] != "native"
                || document["requirementsSha256"] != expected_hash
                || document["environment"]["cudaAvailable"] != true
                || !python.is_absolute()
                || !usable_python(&python)
                || within(&folder, &python).is_none()
                || python.canonicalize().ok() != folder.join(python_relative()).canonicalize().ok()
                || document["root"]
                    .as_str()
                    .and_then(|root| Path::new(root).canonicalize().ok())
                    != folder.canonicalize().ok()
            {
                continue;
            }
            return Some((path, document));
        }
        None
    }
    fn read_receipt(path: &Path) -> Option<Value> {
        let mut bytes = Vec::new();
        std::fs::File::open(path)
            .ok()?
            .take(65537)
            .read_to_end(&mut bytes)
            .ok()?;
        if bytes.len() > 65536 {
            return None;
        }
        serde_json::from_slice(&bytes).ok()
    }
}
