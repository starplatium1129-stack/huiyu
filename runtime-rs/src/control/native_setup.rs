mod anima_models;
use anima_models::checkpoint_models;
mod flow;
mod image_models;
use image_models::image_resources;
mod jobs;
mod local_adapters;
mod ort_runtime;
mod pixai;
mod plan;
mod runners;
mod sd_cpp_runtime;

use super::*;
use crate::generation::native::adapters::PinnedDigest;
use axum::{
    Extension, Json, Router,
    extract::Query,
    routing::{get, post},
};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    path::{Path, PathBuf},
    sync::LazyLock,
};
use tokio::sync::OwnedSemaphorePermit;

#[derive(Clone, Deserialize)]
struct Artifact {
    #[serde(default)]
    kind: String,
    #[serde(alias = "filename")]
    path: String,
    url: String,
    bytes: u64,
    sha256: String,
    #[serde(default)]
    alternates: Vec<PinnedDigest<String>>,
    #[serde(default, rename = "gitBlobId")]
    git_blob_id: String,
    #[serde(default)]
    lfs: bool,
}
impl Artifact {
    fn plain(path: String, url: String, bytes: u64, sha256: String) -> Self {
        Self {
            kind: String::new(),
            path,
            url,
            bytes,
            sha256,
            alternates: vec![],
            git_blob_id: String::new(),
            lfs: false,
        }
    }

    fn expected_sha256(&self, len: u64) -> Option<&str> {
        PinnedDigest::expected_sha256(self.bytes, &self.sha256, &self.alternates, len)
    }
}

async fn run_bounded_setup<T, F>(
    cancel: &CancellationToken,
    timeout: Duration,
    timeout_code: &'static str,
    timeout_message: &'static str,
    work: F,
) -> Result<T>
where
    F: std::future::Future<Output = Result<T>>,
{
    tokio::pin!(work);
    match tokio::time::timeout(timeout, &mut work).await {
        Ok(result) => result,
        Err(_) => {
            cancel.cancel();
            // Drain owned writes and installer handoffs before releasing admission.
            match work.await {
                Err(error) if error.code == "TERMINATION_UNCONFIRMED" => Err(error),
                _ => Err(ApiError::new(504, timeout_code, timeout_message)),
            }
        }
    }
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeBundle {
    runtime_id: String,
    download_bytes: u64,
    required_free_bytes: u64,
    minimum_nvidia_driver: String,
    minimum_windows_build: u64,
    sources: Value,
    files: Vec<Artifact>,
}
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ModelBundle {
    id: String,
    label: String,
    revision: String,
    license: String,
    license_url: String,
    source_url: String,
    required_bytes: u64,
    files: Vec<Artifact>,
    #[serde(default)]
    requires_access: bool,
    #[serde(default)]
    conversion_profile: Option<String>,
    #[serde(default)]
    checkpoint_filename: Option<String>,
    #[serde(default)]
    requires_local_checkpoint: bool,
}
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    operation_id: Option<String>,
    workspace_path: PathBuf,
    plan_id: String,
    reviewed: bool,
    model_id: Option<String>,
    // Request-local credential: never put it in operation snapshots or config.
    hf_token: Option<String>,
    checkpoint_path: Option<PathBuf>,
    resource_root: Option<PathBuf>,
    #[serde(default)]
    local_video_import: bool,
}
pub(super) fn routes() -> Router<crate::AppState> {
    Router::new()
        .route("/api/inference/setup/plan", get(get_plan))
        .route("/api/inference/setup/identify-checkpoint", post(identify_checkpoint))
        .route("/api/inference/setup/prepare", post(prepare))
        .route("/api/inference/runtime/install", post(install))
        .route("/api/inference/setup/runtime", post(install))
        .route("/api/inference/runners/install", post(runners::install_runner))
        .route("/api/inference/runners/rollback", post(runners::rollback_runner))
        .route("/api/inference/models/download", post(download))
        .route(
            "/api/inference/resources/download",
            post(image_resources::download),
        )
        .route("/api/inference/setup/activate", post(activate))
        .merge(pixai::routes())
}
fn bundles() -> Result<(Arc<RuntimeBundle>, Vec<Arc<ModelBundle>>)> {
    let runtime = runtime_bundle()?;
    static MODELS: LazyLock<Result<Vec<Arc<ModelBundle>>>> = LazyLock::new(|| {
        let models: Value =
            serde_json::from_str(include_str!("../../../tools/inference/managed-models.json"))?;
        let complete = Vec::<ModelBundle>::deserialize(&models["models"])?;
        let base = complete
            .iter()
            .find(|model| model.id == "anima-base-v1.0")
            .ok_or_else(|| ApiError::invalid("缺少 Anima 基础组件清单"))?;
        let mut models = Vec::new();
        let sources = setup_verify::model_manifest()?;
        for source in sources["files"]
            .as_array()
            .ok_or_else(|| ApiError::invalid("缺少模型来源清单"))?
        {
            if let Some(profile) = source.get("nativeConversionProfile") {
                let profile = profile
                    .as_str()
                    .ok_or_else(|| ApiError::invalid("原生转换规格无效"))?;
                models.push(anima_models::bundle(base, source, profile)?);
            }
        }
        models.sort_by_key(|model| model.id != setup::RECOMMENDED_MODEL);
        models.extend(complete);
        let adapters: Value = serde_json::from_str(include_str!(
            "../../../tools/inference/managed-adapter-models.json"
        ))?;
        let mut sd_cpp_models = sd_cpp_runtime::sd_cpp_model_bundles()?;
        // Place zero-Python Wan 2.2 GGUF ahead of Python video models for instant onboarding.
        sd_cpp_models.sort_by_key(|model| model.id != "wan2.2-i2v-a14b-gguf");
        models.extend(sd_cpp_models);
        models.extend(Vec::<ModelBundle>::deserialize(&adapters["models"])?);
        models.sort_by_key(|model| model.id != "anima-base-v1.0-sdcpp");
        let mut ids = std::collections::HashSet::new();
        for model in &mut models {
            if !ids.insert(model.id.clone()) {
                return Err(ApiError::invalid(format!("原生模型 ID 重复：{}", model.id)));
            }
            moss_models::prepare_bundle(model)?;
            validate_artifacts(&model.files)?;
        }
        Ok(models.into_iter().map(Arc::new).collect())
    });
    let models = MODELS
        .as_ref()
        .cloned()
        .map_err(|e| ApiError::new(e.status.as_u16(), &e.code, &e.message))?;
    Ok((runtime, models))
}
fn runtime_bundle() -> Result<Arc<RuntimeBundle>> {
    static RUNTIME: LazyLock<Result<Arc<RuntimeBundle>>> = LazyLock::new(|| {
        let runtime: RuntimeBundle = serde_json::from_str(include_str!(
            "../../../tools/inference/managed-runtime.windows-x64.json"
        ))?;
        validate_artifacts(&runtime.files)?;
        Ok(Arc::new(runtime))
    });
    RUNTIME
        .as_ref()
        .cloned()
        .map_err(|e| ApiError::new(e.status.as_u16(), &e.code, &e.message))
}
fn runtime_manifest_sha256() -> &'static str {
    static HASH: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| {
        hex::encode(Sha256::digest(include_bytes!(
            "../../../tools/inference/managed-runtime.windows-x64.json"
        )))
    });
    HASH.as_str()
}
fn validate_artifacts(files: &[Artifact]) -> Result<()> {
    let valid_sha256 = |sha: &str| sha.len() == 64 && sha.bytes().all(|byte| byte.is_ascii_hexdigit());
    for file in files {
        let path = Path::new(&file.path);
        if path.is_absolute()
            || path
                .components()
                .any(|part| !matches!(part, std::path::Component::Normal(_)))
            || file.path.contains(['\\', ':'])
            || file.bytes == 0
            || !(valid_sha256(&file.sha256)
                || file.sha256.is_empty()
                    && file.git_blob_id.len() == 40
                    && file
                        .git_blob_id
                        .bytes()
                        .all(|byte| byte.is_ascii_hexdigit()))
            || !file.url.starts_with("https://")
        {
            return Err(ApiError::invalid("随包下载清单无效，请修复绘遇安装"));
        }
        let mut lengths = std::collections::HashSet::new();
        for pin in &file.alternates {
            if !valid_sha256(&file.sha256) || !valid_sha256(&pin.sha256)
                || pin.bytes == 0 || pin.bytes == file.bytes || !lengths.insert(pin.bytes)
            {
                return Err(ApiError::invalid("随包下载清单无效，请修复绘遇安装"));
            }
        }
    }
    Ok(())
}
fn plan_id(workspace: &Path, app: &Path) -> String {
    let mut hash = Sha256::new();
    hash.update(workspace.to_string_lossy().as_bytes());
    if let Some(bytes) = crate::sd_cpp_distribution::manifest_bytes(app) {
        hash.update(bytes);
    }
    for bytes in crate::native_runners::manifest_bytes_for_plan(app) {
        hash.update(bytes);
    }
    hash.update(crate::native_runners::CUDA_MANIFEST_JSON.as_bytes());
    hash.update(include_bytes!(
        "../../../tools/inference/managed-runtime.windows-x64.json"
    ));
    hash.update(include_bytes!(
        "../../../tools/inference/managed-models.json"
    ));
    hash.update(include_bytes!(
        "../../../tools/inference/managed-adapter-runtime.windows-x64.json"
    ));
    hash.update(include_bytes!(
        "../../../tools/inference/managed-sdcpp-runtime.windows-x64.json"
    ));
    hash.update(crate::onnx_runtime::MANIFEST_JSON);
    hash.update(include_bytes!(
        "../../../tools/inference/managed-adapter-models.json"
    ));
    hash.update(include_bytes!(
        "../../../tools/inference/managed-image-resources.json"
    ));
    hash.update(include_bytes!(
        "../../../tools/inference/managed-auxiliary-models.json"
    ));
    hash.update(include_bytes!("setup-models.json"));
    hash.update(include_bytes!(
        "../../../tools/inference/adapter-models.json"
    ));
    hash.update(include_bytes!("../../../tools/inference/wan22-import.json"));
    hex::encode(hash.finalize())
}
fn check_request(service: &ControlService, request: &Request) -> Result<()> {
    if !request.reviewed
        || request.workspace_path != service.config.ai_workspace_root
        || request.plan_id != plan_id(&service.config.ai_workspace_root, &service.config.app_root)
    {
        return Err(ApiError::new(
            409,
            "WORKSPACE_CHANGED",
            "工作区或下载清单已改变，请重新检查并确认",
        ));
    }
    image_models::token_header(request.hf_token.as_deref())?;
    Ok(())
}
fn stopped(cancel: &CancellationToken) -> Result<()> {
    if cancel.is_cancelled() {
        Err(ApiError::new(
            499,
            "CANCELLED",
            "操作已取消；已校验文件与可续传下载保留，可重新确认后继续",
        ))
    } else {
        Ok(())
    }
}
fn receipt_matches(root: &Path, model: &ModelBundle) -> bool {
    installation_source(root, model).is_some()
}

fn krea_int8(model: &ModelBundle) -> bool {
    crate::generation::native::adapters::model(&model.id).is_some_and(|spec| spec.get("kreaInt8").is_some())
}

fn installation_source(root: &Path, model: &ModelBundle) -> Option<&'static str> {
    if sd_cpp_runtime::is_sd_cpp_model(&model.id) {
        let models_root = root.parent()?;
        if !sd_cpp_runtime::sd_cpp_model_files_present(models_root, model) {
            return None;
        }
        let path = root.join("huiyu-model.json");
        let receipt: Value = std::fs::symlink_metadata(&path)
            .ok()
            .filter(|meta| meta.is_file() && meta.len() < 65536)
            .and_then(|_| std::fs::read(&path).ok())
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())?;
        if receipt["schemaVersion"] != 1
            || receipt["modelId"] != model.id
            || receipt["revision"] != model.revision
            || receipt["scope"] != "downloaded-files-sha256"
        {
            return None;
        }
        return Some("managed");
    }
    let path = root.join("huiyu-model.json");
    let mut receipt = std::fs::symlink_metadata(&path).ok()
        .filter(|meta| meta.is_file() && meta.len() < 65536)
        .and_then(|_| std::fs::read(&path).ok())
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())?;
    if receipt["modelId"] != model.id || image_models::model_issue(root, &model.id).is_some() {
        return None;
    }
    if model.id == "krea2-turbo" && receipt["scope"] == "local-fp8-dequantized-bf16" {
        return local_adapters::krea_receipt(root, &receipt).then_some("local");
    }
    if receipt["revision"] != model.revision { return None; }
    if krea_int8(model) {
        return (receipt["scope"] == "local-krea-int8-convrot").then_some("local");
    }
    if receipt["scope"] == "converted-local-weights-sha256" {
        return local_adapters::video_receipt(root, &model.id, &mut receipt).then_some("local");
    }
    let ready = if model.conversion_profile.is_some() {
        anima_models::parse_outputs(receipt["outputs"].take()).is_ok_and(|files| {
            files.iter().all(|file| {
                std::fs::symlink_metadata(root.join(&file.path))
                    .is_ok_and(|meta| meta.is_file() && meta.len() == file.bytes)
            })
        })
    } else if moss_models::is_moss(model) {
        moss_models::ready(root, model, &receipt)
    } else {
        model.files.iter().all(|file| {
            std::fs::symlink_metadata(root.join(&file.path))
                .is_ok_and(|meta| meta.is_file() && meta.len() == file.bytes)
        })
    };
    ready.then_some("managed")
}
fn runtime_paths(service: &ControlService, runtime: &RuntimeBundle) -> Value {
    let root = service.config.ai_workspace_root.join("inference");
    json!({"python":root.join(&runtime.runtime_id).join("venv/Scripts/python.exe"),
        "worker":service.python_extension_root().join(if image_models::is_adapter_runtime(runtime) { "tools/inference/adapter_worker.py" } else { crate::python_extension::WORKER }),
        "modelsRoot":root.join("models"),"lorasRoot":root.join("loras")})
}
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PlanQuery {
    model_id: Option<String>,
}
async fn get_plan(
    Extension(s): Extension<Arc<ControlService>>,
    Query(query): Query<PlanQuery>,
) -> Result<Json<Value>> {
    Ok(Json(s.native_setup_plan(query.model_id.as_deref()).await?))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct IdentifyCheckpointRequest {
    checkpoint_path: PathBuf,
    prefer_zero_python: Option<bool>,
}
async fn identify_checkpoint(
    Json(body): Json<IdentifyCheckpointRequest>,
) -> Result<Json<Value>> {
    let (_, models) = bundles()?;
    let source = body.checkpoint_path;
    let prefer = body.prefer_zero_python;
    let matched = tokio::task::spawn_blocking(move || {
        checkpoint_models::identify_checkpoint(&source, prefer, &models)
    })
    .await
    .map_err(|_| ApiError::new(503, "MODEL_IDENTIFY_FAILED", "本机权重识别未完成"))?;
    Ok(Json(match matched {
        Some((model_id, label, verified_by)) => json!({
            "ok": true,
            "matched": true,
            "modelId": model_id,
            "label": label,
            "verifiedBy": verified_by,
        }),
        None => json!({ "ok": true, "matched": false }),
    }))
}
async fn prepare(
    Extension(s): Extension<Arc<ControlService>>,
    Json(body): Json<Request>,
) -> Result<Json<Value>> {
    Ok(Json(s.start_native_preparation(body).await?))
}
async fn install(
    Extension(s): Extension<Arc<ControlService>>,
    Json(body): Json<Request>,
) -> Result<Json<Value>> {
    Ok(Json(s.start_native_setup(body, false).await?))
}
async fn download(
    Extension(s): Extension<Arc<ControlService>>,
    Json(body): Json<Request>,
) -> Result<Json<Value>> {
    Ok(Json(s.start_native_setup(body, true).await?))
}
async fn activate(
    Extension(s): Extension<Arc<ControlService>>,
    Json(body): Json<Request>,
) -> Result<Json<Value>> {
    check_request(&s, &body)?;
    let permit = s.setup_permit()?;
    let mut operation = s.begin(
        "activate-native-engine",
        &["检查当前设备与依赖", "校验完整模型", "保存原生引擎配置"],
    )?;
    operation["workspacePath"] = json!(body.workspace_path);
    s.publish_operation(operation.clone())?;
    let cancel = s.shutdown.child_token();
    *s.environment_cancel.lock().unwrap() = Some(cancel.clone());
    let (send, receive) = tokio::sync::oneshot::channel();
    // Admission, file inspection and saving survive a lost HTTP response. A
    // detached client cannot unlock a second concurrent installer/activation.
    s.clone().tasks.spawn(async move {
        let work = s.activate_native_settings(body, &operation, &cancel, &permit);
        tokio::pin!(work);
        let result = match tokio::time::timeout(Duration::from_secs(180), &mut work).await {
            Ok(result) => result,
            Err(_) => {
                cancel.cancel();
                match work.await {
                    Err(error) if error.code == "TERMINATION_UNCONFIRMED" => Err(error),
                    _ => Err(ApiError::new(
                        504,
                        "NATIVE_ACTIVATION_TIMEOUT",
                        "启用配置保存超时，请重新读取配置确认结果",
                    )),
                }
            }
        };
        s.environment_cancel.lock().unwrap().take();
        s.finish(
            &operation,
            result
                .as_ref()
                .map(|_| ())
                .map_err(|error| ApiError::new(error.status.as_u16(), &error.code, &error.message)),
        );
        let _ = send.send(result);
    });
    Ok(Json(receive.await.map_err(|_| {
        ApiError::new(
            503,
            "NATIVE_ACTIVATION_INTERRUPTED",
            "启用状态未确认，请重新检查",
        )
    })??))
}

mod activation {
    use super::*;
    impl ControlService {
        pub(super) async fn activate_native_settings(
            &self,
            body: Request,
            operation: &Value,
            cancel: &CancellationToken,
            _permit: &Arc<OwnedSemaphorePermit>,
        ) -> Result<Value> {
            let (_, models) = bundles()?;
            let model = models
                .into_iter()
                .find(|m| Some(&m.id) == body.model_id.as_ref())
                .ok_or_else(|| ApiError::invalid("请选择已登记的完整原生模型包"))?;
            let sd_cpp = sd_cpp_runtime::is_sd_cpp_model(&model.id);
            let sd_cpp_variant = if sd_cpp {
                let hardware = hardware::local_hardware().await;
                Some(sd_cpp_runtime::select_variant(&hardware)?)
            } else {
                None
            };
            let runtime = if sd_cpp {
                None
            } else {
                Some(image_models::runtime_for(self, body.model_id.as_deref())?)
            };
            let models_root = self.config.ai_workspace_root.join("inference/models");
            let root = models_root.join(&model.id);
            let sd_cpp_ready = sd_cpp_variant.as_ref().is_none_or(|variant| {
                sd_cpp_runtime::installed_for_variant(&self.config.ai_workspace_root, variant)
            });
            if !receipt_matches(&root, &model) || !sd_cpp_ready {
                return Err(ApiError::new(
                    409,
                    "NATIVE_SETUP_INCOMPLETE",
                    "运行库或模型尚未完成校验，请先完成准备或重试下载",
                ));
            }
            // Activation saves an installed selection. Download/import already owns
            // file verification; runtime preparation owns dependency initialization.
            self.native_stage(operation, 1);
            let configured = self.configured_inference()?;
            let video_engine = configured.video_engine().to_owned();
            let remote = (configured.remote_url.clone(), configured.remote_key.clone(), configured.remote_serve, configured.remote_port);
            let mut target_settings = if sd_cpp {
                let mut value = configured;
                value.models_root = models_root;
                value
            } else if crate::generation::native::adapters::dedicated_runtime(&model.id) {
                let mut value = configured;
                value.models_root = models_root;
                let python = crate::generation::native::adapters::longcat_python(&value.models_root);
                crate::generation::native::adapters::longcat_environment(&python)?;
                value
            } else if crate::generation::native::adapters::model(&model.id).is_some() {
                // Keep Anima's interpreter; adapters must resolve beside the bundled worker.
                let settings = image_models::settings(self, runtime.as_ref().expect("adapter runtime"), &model.id)?;
                let mut value = configured;
                value.adapter_python = Some(settings.python.clone());
                value.worker = settings.worker.with_file_name("worker.py");
                value.models_root = models_root;
                value
            } else {
                let runtime = runtime.as_ref().expect("non-sd-cpp runtime");
                let mut value = image_models::settings(self, runtime, &model.id)?;
                value.acceleration = configured.acceleration;
                value.memory_policy = configured.memory_policy;
                value.adapter_memory_policy = configured.adapter_memory_policy;
                value.adapter_python = configured.adapter_python.or(value.adapter_python);
                value
            };
            if image_models::is_video(&model.id) {
                target_settings.video_engine = Some("native".into());
            } else {
                target_settings.engine = "native".into();
                target_settings.video_engine = Some(video_engine);
            }
            (target_settings.remote_url, target_settings.remote_key, target_settings.remote_serve, target_settings.remote_port) = remote;
            let target = serde_json::to_value(&target_settings)?;
            let active = self.active_inference()?;
            let current = serde_json::to_value(&active)?;
            for key in &active.environment_overrides {
                if target[key] != current[key] {
                    return Err(ApiError::new(
                        409,
                        "CONFIG_ENV_OVERRIDE",
                        format!("{key} 由启动环境覆盖，请移除覆盖后重启绘遇"),
                    ));
                }
            }
            stopped(cancel)?;
            self.native_stage(operation, 2);
            self.patch(
                json!({"inference":target,"inferenceWorkspacePath":self.config.ai_workspace_root}),
            )
            .await?;
            self.inference_view()
        }
    }
}

mod installer {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

    impl ControlService {
        pub(super) async fn run_native_installer(
            &self,
            command: &mut tokio::process::Command,
            cancel: &CancellationToken,
            operation: &Value,
            permit: Arc<OwnedSemaphorePermit>,
            keep_alive: Option<Arc<dyn Send + Sync>>,
        ) -> Result<Value> {
            stopped(cancel)?;
            let process = self
                .processes
                .spawn_with_permit(command, permit, keep_alive)?;
            let mut input = process
                .take_input()
                .ok_or_else(|| ApiError::invalid("安装器输入通道不可用"))?;
            let (stdout, stderr) = process.take_output();
            let protected = AtomicBool::new(false);
            let work = async {
                let output = async {
                    let mut bytes = Vec::new();
                    stdout
                        .ok_or_else(|| ApiError::invalid("安装器输出通道不可用"))?
                        .take(131073)
                        .read_to_end(&mut bytes)
                        .await?;
                    if bytes.len() > 131072 {
                        return Err(ApiError::invalid("安装器返回过大的结果"));
                    }
                    Ok::<_, ApiError>(bytes)
                };
                let progress = async {
                    let mut reader = BufReader::new(
                        stderr.ok_or_else(|| ApiError::invalid("安装器进度通道不可用"))?,
                    );
                    let mut error = String::new();
                    let mut bytes = Vec::new();
                    let mut total = 0;
                    loop {
                        bytes.clear();
                        let count = (&mut reader)
                            .take(8193)
                            .read_until(b'\n', &mut bytes)
                            .await?;
                        if count == 0 {
                            break;
                        }
                        total += count;
                        if bytes.len() > 8192 || total > 65536 {
                            return Err(ApiError::invalid("安装器进度超过限制"));
                        }
                        let line = String::from_utf8_lossy(&bytes).trim().to_owned();
                        if line == "HUIYU:VC_BEGIN" {
                            // The acknowledgement closes the cancel/UAC race: the
                            // Windows installer cannot launch before the state lock
                            // disables app cancellation and checks any earlier intent.
                            {
                                let mut state = self.state.lock().unwrap();
                                stopped(cancel)?;
                                let current = state
                                    .operation
                                    .as_mut()
                                    .filter(|value| value["id"] == operation["id"])
                                    .ok_or_else(|| {
                                        ApiError::new(409, "OPERATION_CHANGED", "准备操作已改变")
                                    })?;
                                current["cancelAllowed"] = json!(false);
                                current["message"] =
                                    json!("Windows 正在安装 VC++ 共享组件；请在安装器中取消或等待结束");
                                protected.store(true, Ordering::Release);
                            }
                            input.write_all(b"continue\n").await?;
                            input.flush().await?;
                        } else if line == "HUIYU:VC_END" {
                            protected.store(false, Ordering::Release);
                            self.native_progress(operation, json!({"cancelAllowed":true}));
                            stopped(cancel)?;
                        } else if !line.is_empty() {
                            error.push_str(&line);
                            error.push('\n');
                            let phase = if line.contains("校验") {
                                "validating"
                            } else {
                                "installing"
                            };
                            self.native_progress(
                                operation,
                                json!({"stage":phase,"message":self.redact(&line)}),
                            );
                        }
                    }
                    Ok::<_, ApiError>(error)
                };
                let (out, error) = tokio::try_join!(output, progress)?;
                let success = loop {
                    if let Some(success) = process.exited()? {
                        break success;
                    }
                    tokio::time::sleep(Duration::from_millis(20)).await;
                };
                if !success {
                    return Err(ApiError::new(
                        503,
                        "NATIVE_INSTALL_FAILED",
                        self.redact(&error)
                            .chars()
                            .rev()
                            .take(2000)
                            .collect::<String>()
                            .chars()
                            .rev()
                            .collect::<String>(),
                    ));
                }
                let value: Value = serde_json::from_slice(&out)?;
                if value["engine"] != "native" || value["environment"]["cudaAvailable"] != true {
                    return Err(ApiError::new(
                        502,
                        "NATIVE_SETUP_PROTOCOL",
                        "安装器未返回可用环境记录",
                    ));
                }
                Ok(value)
            };
            tokio::pin!(work);
            let result = tokio::select! {
                result = &mut work => result,
                _ = cancel.cancelled() => {
                    if protected.load(Ordering::Acquire) { let _ = (&mut work).await; }
                    Err(ApiError::new(499,"CANCELLED","准备已取消，已安装的系统共享 VC++ 组件保留，未完成运行库不标记可用"))
                }
                _ = tokio::time::sleep(Duration::from_secs(3600)) => {
                    if protected.load(Ordering::Acquire) { let _ = (&mut work).await; }
                    Err(ApiError::new(504,"NATIVE_INSTALL_TIMEOUT","运行库安装超时，请检查 Windows 安装器或磁盘后重试"))
                }
            };
            process.stop().await?;
            self.native_progress(operation, json!({"cancelAllowed":true}));
            result
        }
    }
}

mod moss_models {
    use super::*;
    use std::process::Stdio;

    pub(super) fn is_moss(model: &ModelBundle) -> bool {
        crate::generation::native::adapters::model(&model.id)
            .is_some_and(|spec| spec["family"] == "moss-image")
    }

    pub(super) fn text_is_int8(model: &ModelBundle) -> bool {
        crate::generation::native::adapters::model(&model.id)
            .is_some_and(|spec| spec["managedPrecision"]["text_encoder"] == "int8")
    }

    pub(super) fn prepare_bundle(model: &mut ModelBundle) -> Result<()> {
        if !text_is_int8(model) {
            return Ok(());
        }
        let spec = &crate::generation::native::adapters::model(&model.id).unwrap()["mossTextInt8"];
        model
            .files
            .retain(|file| !file.path.starts_with("text_encoder/model"));
        model.files.push(Artifact::plain(
            spec["path"]
                .as_str()
                .ok_or_else(|| ApiError::invalid("缺少 MOSS INT8 文件路径"))?
                .into(),
            spec["sourceUrl"]
                .as_str()
                .ok_or_else(|| ApiError::invalid("缺少 MOSS INT8 下载地址"))?
                .into(),
            spec["bytes"]
                .as_u64()
                .ok_or_else(|| ApiError::invalid("缺少 MOSS INT8 文件大小"))?,
            spec["sha256"]
                .as_str()
                .ok_or_else(|| ApiError::invalid("缺少 MOSS INT8 校验值"))?
                .into(),
        ));
        model.required_bytes = model.files.iter().map(|file| file.bytes).sum();
        Ok(())
    }

    fn component_record(model: &ModelBundle, key: &str) -> Option<Value> {
        let spec = &crate::generation::native::adapters::model(&model.id)?[key];
        let path = spec["path"].as_str()?;
        model
            .files
            .iter()
            .any(|file| file.path == path && spec["sha256"] == file.sha256)
            .then(|| {
                json!({"schemaVersion":1,"modelId":model.id,"scope":"imported-files-sha256",
                "path":path,"bytes":spec["bytes"],"sha256":spec["sha256"]})
            })
    }

    pub(super) fn receipts(model: &ModelBundle) -> Vec<(&'static str, Value)> {
        [
            ("huiyu-moss-int8.json", "mossInt8"),
            ("huiyu-moss-text-int8.json", "mossTextInt8"),
        ]
        .into_iter()
        .filter_map(|(name, key)| component_record(model, key).map(|value| (name, value)))
        .collect()
    }

    pub(super) fn ready(root: &Path, model: &ModelBundle, receipt: &Value) -> bool {
        let legacy_text = text_is_int8(model)
            && receipt["mossTextPrecision"].is_null()
            && root
                .join("text_encoder/model.safetensors.index.json")
                .is_file();
        for (name, expected) in receipts(model) {
            if legacy_text && name == "huiyu-moss-text-int8.json" {
                continue;
            }
            let actual = std::fs::read(root.join(name))
                .ok()
                .filter(|bytes| bytes.len() < 4096)
                .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok());
            if actual.as_ref() != Some(&expected) {
                return false;
            }
        }
        model
            .files
            .iter()
            .filter(|file| !legacy_text || !file.path.starts_with("text_encoder/qwen35_9b_int8"))
            .all(|file| {
                std::fs::symlink_metadata(root.join(&file.path))
                    .is_ok_and(|meta| meta.is_file() && meta.len() == file.bytes)
            })
    }

    impl ControlService {
        pub(super) async fn convert_moss_checkpoint(
            &self,
            root: &Path,
            model: &ModelBundle,
            operation: &Value,
            cancel: &CancellationToken,
            permit: &Arc<OwnedSemaphorePermit>,
        ) -> Result<()> {
            self.native_progress(
                operation,
                json!({"phase":"converting","stage":"converting","currentFile":"",
                "message":"正在将作者权重适配为原生 MOSS 组件"}),
            );
            let held = self.hold_native_files(root, &model.files, cancel).await?;
            let runtime = image_models::runtime_for(self, Some(&model.id))?;
            let settings = image_models::settings(self, &runtime, &model.id)?;
            let mut command = crate::native_python::command(&settings.python, &settings.worker);
            command
                .arg("--prepare-moss")
                .arg(root)
                .arg("--model-id")
                .arg(&model.id)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            let report = self
                .run_setup_helper(
                    &mut command,
                    cancel,
                    600,
                    permit.clone(),
                    Some(Arc::new(held)),
                    Some(operation),
                )
                .await?;
            if report["preparedModel"] != model.id || report["weightsMapped"] != true {
                return Err(ApiError::new(
                    502,
                    "NATIVE_CONVERSION_INCOMPLETE",
                    "MOSS 原生格式转换未完成",
                ));
            }
            Ok(())
        }
    }
}
