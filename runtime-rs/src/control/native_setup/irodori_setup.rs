//! Review and install Irodori without activating it or touching saved voices.
use super::*;
use huiyu_runtime_distribution::irodori::{self, Preparation};

const ENGINE: &str = "irodori-tts";
const KIND: &str = "prepare-irodori";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct PrepareRequest {
    operation_id: Option<String>,
    workspace_path: PathBuf,
    plan_id: String,
    reviewed: bool,
}

pub(super) async fn get_plan(
    Extension(service): Extension<Arc<ControlService>>,
) -> Result<Json<Value>> {
    Ok(Json(
        setup_plan(&service.config.ai_workspace_root, &service.config.app_root).await?,
    ))
}

pub(super) async fn prepare(
    Extension(service): Extension<Arc<ControlService>>,
    Json(body): Json<PrepareRequest>,
) -> Result<Json<Value>> {
    let workspace = &service.config.ai_workspace_root;
    if !body.reviewed || &body.workspace_path != workspace {
        return Err(ApiError::new(
            409,
            "WORKSPACE_CHANGED",
            "请先核对当前 AI 工作区、来源与许可，再确认安装 Irodori",
        ));
    }
    let permit = service.setup_permit()?;
    let plan = setup_plan(workspace, &service.config.app_root).await?;
    if plan["planId"] != body.plan_id {
        return Err(plan_changed());
    }
    if plan["supported"] != true {
        return Err(ApiError::new(
            409,
            "IRODORI_UNAVAILABLE",
            plan["unsupportedReason"]
                .as_str()
                .unwrap_or("Irodori 无法在当前系统准备"),
        ));
    }
    flow::require_space(
        plan["freeBytes"].as_u64(),
        plan["requiredBytes"].as_u64().unwrap_or(0),
    )?;
    let mut operation = service.begin_with_id(
        KIND,
        &[
            "检查运行组件和工作区",
            "准备固定的语音模型与运行包",
            "实际启动 CPU 工作器验收",
            "发布已校验的安装记录",
        ],
        body.operation_id.as_deref(),
    )?;
    operation["workspacePath"] = json!(body.workspace_path);
    operation["planId"] = json!(body.plan_id);
    operation["voiceEngine"] = json!(ENGINE);
    operation["stage"] = json!("checking");
    operation["cancelAllowed"] = json!(true);
    operation["downloadedBytes"] = json!(0);
    operation["totalBytes"] = plan["downloadBytes"].clone();
    service.publish_operation(operation.clone())?;
    let cancel = service.shutdown.child_token();
    *service.environment_cancel.lock().unwrap() = Some(cancel.clone());
    let returned = operation.clone();
    let tasks = service.tasks.clone();
    tasks.spawn(async move {
        let _keep_permit = permit;
        let result = run_bounded_setup(
            &cancel,
            Duration::from_secs(6 * 3600),
            "IRODORI_SETUP_TIMEOUT",
            "Irodori 安装已超时停止，可从已下载的字节继续，原有语音不受影响",
            install(&service, &plan, &operation, &cancel),
        )
        .await;
        service.environment_cancel.lock().unwrap().take();
        service.finish(&operation, result);
    });
    Ok(Json(json!({"ok":true,"operation":returned})))
}

fn plan_changed() -> ApiError {
    ApiError::new(
        409,
        "IRODORI_PLAN_CHANGED",
        "Irodori 的安装方案或已有文件已变化，请先刷新并重新确认",
    )
}

fn interrupted() -> ApiError {
    ApiError::new(
        503,
        "IRODORI_SETUP_INTERRUPTED",
        "Irodori 准备中断，原有语音保持不变",
    )
}

async fn setup_plan(workspace: &Path, app: &Path) -> Result<Value> {
    let (workspace, app) = (workspace.to_owned(), app.to_owned());
    tokio::task::spawn_blocking(move || -> Result<Value> {
        let manifest = irodori::manifest()?;
        let platform = irodori::platform();
        let free = workspace_space(&workspace, &app);
        let reason = platform.as_ref().err().or_else(|| free.as_ref().err()).map_or("", |e| e.message.as_str());
        let p = platform.as_ref().ok().copied();
        let view = p.map(|p| irodori::availability(&workspace, p)).transpose()?;
        let need_runtime = view.as_ref().is_some_and(|v| v.runtime_download);
        let need_model = view.as_ref().is_some_and(|v| v.model_download);
        let mut hash = Sha256::new();
        hash.update(b"huiyu-irodori-consent-v1\0");
        hash.update(irodori::manifest_sha256().as_bytes());
        hash.update(workspace.as_os_str().as_encoded_bytes());
        hash.update(p.map_or("unsupported", |p| p.id.as_str()).as_bytes());
        let installed = view.as_ref().is_some_and(|v| v.installed);
        hash.update([u8::from(need_runtime), u8::from(need_model), u8::from(installed)]);
        let model = &manifest.model;
        Ok(json!({
            "ok":true,"engine":ENGINE,"planId":hex::encode(hash.finalize()),"workspacePath":workspace,
            "supported":reason.is_empty(),"unsupportedReason":reason,
            "installed":installed,
            "runtimeVersion":manifest.version,"modelFile":model.file.path,"freeBytes":free.as_ref().ok(),
            "downloadBytes":view.as_ref().map_or(0, |v| v.download_bytes),
            "requiredBytes":view.as_ref().map_or(0, |v| v.required_bytes),
            "needsRuntimeDownload":need_runtime,"needsModelDownload":need_model,
            "sources":{
                "runtime":{"url":manifest.source_url,"license":manifest.license,"bytes":p.map_or(0, |p| p.archive.bytes),
                    "revision":manifest.revision,"device":p.map_or("", |p| p.device.as_str()), "sha256":p.map(|p| &p.archive.sha256)},
                "model":{"url":model.source_url,"license":model.license,"codecLicense":model.codec_license,
                    "bytes":model.file.bytes,"revision":model.revision,"sha256":model.file.sha256},
            },
        }))
    }).await.map_err(|_| interrupted())?
}

// GET is passive: even a fresh default workspace isn't created until a reviewed POST.
fn workspace_space(workspace: &Path, app: &Path) -> Result<u64> {
    if !workspace.is_absolute()
        || workspace
            .components()
            .any(|part| part == std::path::Component::ParentDir)
    {
        return Err(ApiError::invalid("请选择本机绝对路径作为 AI 工作区"));
    }
    plan::safe_directory(workspace)?;
    let existing = if workspace.is_dir() {
        workspace
    } else {
        workspace
            .parent()
            .filter(|parent| parent.is_dir())
            .ok_or_else(|| ApiError::invalid("请选择已有的本机 AI 工作区目录"))?
    };
    if existing.canonicalize()?.starts_with(app.canonicalize()?) {
        return Err(ApiError::new(
            409,
            "PROTECTED_ROOT",
            "请选择程序安装目录以外的 AI 工作区",
        ));
    }
    crate::resources::available_space(existing)
        .map_err(|e| ApiError::new(409, &e.code, "无法检查磁盘空间，请选择本机可写磁盘"))
}

async fn install(
    service: &ControlService,
    plan: &Value,
    operation: &Value,
    cancel: &CancellationToken,
) -> Result<()> {
    let config = service.config.clone();
    let token = cancel.clone();
    let mut preparation = tokio::task::spawn_blocking(move || {
        stopped(&token)?;
        plan::safe_workspace(&config.ai_workspace_root, &config.app_root)?;
        Preparation::begin(&config.ai_workspace_root, &token)
    })
    .await
    .map_err(|_| interrupted())??;
    if preparation.runner_download.is_some() && plan["needsRuntimeDownload"] != true
        || preparation.model_download.is_some() && plan["needsModelDownload"] != true
    {
        return Err(plan_changed());
    }
    service.stage(operation, 1);
    let total_bytes = [
        preparation.runner_download.as_ref(),
        preparation.model_download.as_ref(),
    ]
    .into_iter()
    .flatten()
    .map(|download| download.artifact.bytes)
    .sum::<u64>();
    service.native_progress(operation, json!({"totalBytes":total_bytes}));
    let mut completed = 0;
    for download in [
        preparation.runner_download.take(),
        preparation.model_download.take(),
    ]
    .into_iter()
    .flatten()
    {
        let token = cancel.clone();
        let download = tokio::task::spawn_blocking(move || {
            download.retain_conflict(&token)?;
            Ok::<_, ApiError>(download)
        })
        .await
        .map_err(|_| interrupted())??;
        let mut step = operation.clone();
        step["reusedBytes"] = json!(completed);
        service.native_progress(operation, json!({"stage":"downloading","phase":"downloading","currentFile":download.artifact.path}));
        let bytes = download.artifact.bytes;
        // No optional mirrors or credentials: this operation displays its exact
        // official sources. Transfer still uses the existing resumable verifier.
        service
            .download_native_files_authorized(
                &download.directory,
                &[download.artifact],
                &step,
                cancel,
                None,
                false,
            )
            .await?;
        completed += bytes;
    }
    service.stage(operation, 2);
    service.native_progress(operation, json!({"stage":"verifying","phase":"verifying","currentFile":"","message":"正在校验 Irodori 文件并验证 CPU 工作器能实际加载"}));
    let token = cancel.clone();
    let staged = tokio::task::spawn_blocking(move || preparation.stage(&token))
        .await
        .map_err(|_| interrupted())??;
    stopped(cancel)?;
    crate::voice::irodori::probe_install(&staged.paths.executable, &staged.paths.model, cancel)
        .await?;
    stopped(cancel)?;
    service.stage(operation, 3);
    service.native_progress(operation, json!({"stage":"publishing","phase":"publishing","cancelAllowed":false,"message":"正在发布已验证的 Irodori 安装记录，不更改当前语音引擎"}));
    let token = cancel.clone();
    tokio::task::spawn_blocking(move || staged.publish(&token))
        .await
        .map_err(|_| interrupted())??;
    let m = irodori::manifest()?;
    service.native_progress(operation, json!({"stage":"prepared","phase":"prepared","message":"Irodori 已准备，并通过 CPU 工作器加载验收",
        "result":{"engine":ENGINE,"runtimeVersion":m.version,"modelRevision":m.model.revision,"workerVerified":true}}));
    Ok(())
}
