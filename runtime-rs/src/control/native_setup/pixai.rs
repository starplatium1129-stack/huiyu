use super::*;
use crate::{
    interrogate::{self, pixai_onnx},
    onnx_runtime,
};
use axum::extract::State;

const MODEL_LABEL: &str = "PixAI Tagger v1.0 (ONNX FP16)";
const PIXAI_MANIFEST: &str = include_str!("../../../../tools/interrogate/pixai-manifest.json");

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Prepare {
    workspace_path: PathBuf,
    plan_id: String,
    reviewed: bool,
    #[serde(default, rename = "upgradeToOnnx")]
    _upgrade_to_onnx: bool,
}

pub(super) fn routes() -> Router<crate::AppState> {
    Router::new()
        .route("/api/interrogate/setup/plan", get(get_plan))
        .route("/api/interrogate/setup/prepare", post(prepare))
}

fn artifacts() -> Result<Vec<Artifact>> {
    let manifest = pixai_onnx::manifest();
    let files: Vec<_> = manifest
        .files
        .iter()
        .map(|file| {
            Artifact::plain(
                file.path.clone(),
                format!(
                    "https://huggingface.co/{}/resolve/{}/{}",
                    manifest.repo, manifest.revision, file.path
                ),
                file.bytes,
                file.sha256.clone(),
            )
        })
        .collect();
    validate_artifacts(&files)?;
    Ok(files)
}

fn fingerprint(service: &ControlService) -> String {
    let mut hash = Sha256::new();
    hash.update(
        service
            .config
            .ai_workspace_root
            .to_string_lossy()
            .as_bytes(),
    );
    hash.update(service.config.runtime_root.to_string_lossy().as_bytes());
    hash.update(onnx_runtime::MANIFEST_JSON);
    hash.update(PIXAI_MANIFEST);
    hash.update(b"pixai-onnx-only-v1");
    hex::encode(hash.finalize())
}

fn required_space(reasons: &mut Vec<String>, free: Result<u64>, required: u64) -> Option<u64> {
    match free {
        Ok(free) => {
            if free < required {
                reasons.push("AI 工作区剩余空间不足，请释放空间或另选磁盘后重试".into());
            }
            Some(free)
        }
        Err(error) => {
            reasons.push(error.message);
            None
        }
    }
}

async fn get_plan(Extension(service): Extension<Arc<ControlService>>) -> Result<Json<Value>> {
    Ok(Json(service.pixai_setup_plan().await?))
}

async fn prepare(
    State(app): State<crate::AppState>,
    Extension(service): Extension<Arc<ControlService>>,
    Json(body): Json<Prepare>,
) -> Result<Json<Value>> {
    let admission = app.host.admit_owned()?;
    let interrogate = app
        .interrogate
        .ok_or_else(|| ApiError::new(503, "INTERROGATE_UNAVAILABLE", "反推服务未启用"))?;
    Ok(Json(
        service
            .start_pixai_preparation(body, interrogate, admission)
            .await?,
    ))
}

impl ControlService {
    async fn pixai_setup_plan(&self) -> Result<Value> {
        let config = self.config.clone();
        let plan_id = fingerprint(self);
        tokio::task::spawn_blocking(move || {
            build_plan(
                &config,
                &plan_id,
                cfg!(all(windows, target_arch = "x86_64")),
                ort_runtime::windows_build(),
            )
        })
        .await
        .map_err(|_| ApiError::new(503, "PIXAI_PLAN_FAILED", "反推准备检查未完成"))?
    }

    async fn start_pixai_preparation(
        self: &Arc<Self>,
        body: Prepare,
        interrogate: Arc<interrogate::InterrogateService>,
        admission: crate::host::OwnedWriteGuard,
    ) -> Result<Value> {
        if !body.reviewed
            || body.workspace_path != self.config.ai_workspace_root
            || body.plan_id != fingerprint(self)
        {
            return Err(ApiError::new(
                409,
                "WORKSPACE_CHANGED",
                "工作区或反推下载清单已改变，请重新检查后准备",
            ));
        }
        let permit = self.setup_permit()?;
        let plan = self.pixai_setup_plan().await?;
        if plan["supported"] != true {
            return Err(ApiError::new(
                409,
                "PIXAI_SETUP_UNAVAILABLE",
                plan["reasons"]
                    .as_array()
                    .map(|reasons| {
                        reasons
                            .iter()
                            .filter_map(Value::as_str)
                            .collect::<Vec<_>>()
                            .join("；")
                    })
                    .unwrap_or_else(|| "当前设备无法准备本地反推，请重新检查".into()),
            ));
        }
        let mut operation = self.begin(
            "prepare-pixai",
            &[
                "检查设备与 AI 工作区",
                "下载 ONNX Runtime",
                "安装 ONNX Runtime",
                "运行库就绪",
                "下载 PixAI ONNX 模型",
                "核验模型文件",
                "启用图片反推",
                "反推准备完成",
            ],
        )?;
        operation["workspacePath"] = json!(body.workspace_path);
        operation["planId"] = json!(body.plan_id);
        operation["downloadedBytes"] = json!(0);
        operation["totalBytes"] = plan["downloadBytes"].clone();
        operation["cancelAllowed"] = json!(true);
        self.publish_operation(operation.clone())?;
        let cancel = self.shutdown.child_token();
        *self.environment_cancel.lock().unwrap() = Some(cancel.clone());
        let service = self.clone();
        let returned = operation.clone();
        self.tasks.spawn(async move {
            let (_permit, _admission) = (permit, admission);
            let result = run_bounded_setup(
                &cancel,
                Duration::from_secs(8 * 3600),
                "PIXAI_SETUP_TIMEOUT",
                "反推准备超过八小时，已停止；已校验文件与续传下载保留",
                service.prepare_pixai(&operation, &cancel, &interrogate),
            )
            .await;
            service.environment_cancel.lock().unwrap().take();
            service.finish(&operation, result);
        });
        Ok(json!({"ok":true,"operation":returned}))
    }

    async fn prepare_pixai(
        &self,
        operation: &Value,
        cancel: &CancellationToken,
        interrogate: &interrogate::InterrogateService,
    ) -> Result<()> {
        stopped(cancel)?;
        let runtime = onnx_runtime::manifest()?;
        let manifest = pixai_onnx::manifest();
        let workspace = &self.config.ai_workspace_root;
        let models_root = workspace.join("inference/models");
        let runtime_root = onnx_runtime::runtime_dir(&models_root);
        let model_dir = workspace.join("PixAI/onnx");
        let mut model_operation = operation.clone();
        let installed_runtime = onnx_runtime::installed_runtime_dir(&runtime_root).ok();
        if installed_runtime.is_none() {
            self.stage(operation, 1);
            self.install_ort_runtime(&models_root, operation, cancel, false)
                .await?;
            model_operation["downloadOffset"] = json!(runtime.download_bytes);
        }
        self.stage(operation, 3);
        self.stage(operation, 4);
        self.download_native_files(&model_dir, &artifacts()?, &model_operation, cancel)
            .await?;
        self.stage(operation, 5);
        self.native_progress(
            operation,
            json!({"phase":"validating","currentFile":"","message":"核验 ONNX Runtime 与模型文件"}),
        );
        let runtime_check = runtime_root.clone();
        let model_check = model_dir.clone();
        let cancel_check = cancel.clone();
        let installed = tokio::task::spawn_blocking(move || {
            let installed = onnx_runtime::verify_runtime_files(&runtime_check, &cancel_check)?;
            if !pixai_onnx::model_present(&model_check) {
                return Err(ApiError::invalid("PixAI ONNX 文件不完整"));
            }
            Ok(installed)
        })
        .await
        .map_err(|_| ApiError::new(503, "PIXAI_VERIFY_FAILED", "ONNX Runtime 核验未完成"))??;

        stopped(cancel)?;
        self.stage(operation, 6);
        {
            let mut state = self.state.lock().unwrap();
            stopped(cancel)?;
            let current = state
                .operation
                .as_mut()
                .filter(|value| value["id"] == operation["id"])
                .ok_or_else(|| ApiError::new(409, "OPERATION_CHANGED", "准备操作已改变"))?;
            current["cancelAllowed"] = json!(false);
            current["phase"] = json!("activating");
            current["message"] = json!("保存反推配置并刷新服务");
        }
        let receipt = self.config.runtime_root.join("pixai/runtime-config.json");
        let document = json!({
            "schemaVersion":1,"engine":"pixai","runtime":"onnx","modelDir":model_dir,
            "ortRuntimeRoot":runtime_root,"modelRevision":manifest.revision,
            "environment":{
                "device":if installed == onnx_runtime::RuntimeKind::WebGpu { "auto" } else { "cpu" },
                "runtimeId":installed.id(),
            },
        });
        let bytes = serde_json::to_vec_pretty(&document)?;
        tokio::task::spawn_blocking(move || save_receipt(&receipt, &bytes))
            .await
            .map_err(|_| {
                ApiError::new(503, "PIXAI_SAVE_FAILED", "反推配置保存未确认，请重新检查")
            })??;
        let status = interrogate.reload(&self.config).await?;
        if status["available"] != true
            || !matches!(status["device"].as_str(), Some("webgpu" | "cpu"))
        {
            return Err(ApiError::new(
                503,
                "PIXAI_ACTIVATION_FAILED",
                "反推配置已保存，服务启用未确认；请重启绘遇后重新检查",
            ));
        }
        self.stage(operation, 7);
        self.native_progress(
            operation,
            json!({"phase":"completed","cancelAllowed":true,
            "downloadedBytes":operation["totalBytes"],"result":document,
            "message":"图片反推已准备；首次使用时加载模型并选择运行设备"}),
        );
        Ok(())
    }
}

fn build_plan(
    config: &crate::config::Config,
    plan_id: &str,
    windows_x64: bool,
    build: Option<u64>,
) -> Result<Value> {
    let hardware = json!({"windowsBuild":build,"devices":[],"otherDevices":[]});
    let runtime = onnx_runtime::manifest()?;
    let manifest = pixai_onnx::manifest();
    let workspace = &config.ai_workspace_root;
    let models_root = workspace.join("inference/models");
    let runtime_root = onnx_runtime::runtime_dir(&models_root);
    let model_root = workspace.join("PixAI/onnx");
    let cache_root = models_root
        .join("_runners/.downloads")
        .join(&runtime.runtime_id);
    let installed = onnx_runtime::installed_runtime_dir(&runtime_root).ok();
    let runtime_installed = installed.is_some();
    let model_installed = pixai_onnx::model_present(&model_root);
    let ready = runtime_installed && model_installed;
    let files = artifacts()?;
    let runtime_bytes = if runtime_installed {
        0
    } else {
        runtime.download_bytes
    };
    let model_bytes = files.iter().map(|file| file.bytes).sum::<u64>();
    let model_download = if model_installed { 0 } else { model_bytes };
    let runtime_required = if runtime_installed {
        0
    } else {
        runtime.required_free_bytes
    };
    let required = if ready {
        0
    } else {
        runtime_required
            .saturating_add(model_bytes.saturating_sub(plan::retained(&model_root, &files)))
            .saturating_add(128 * 1024 * 1024)
    };
    let mut reasons =
        ort_runtime::support_reason(windows_x64, build, runtime.minimum_windows_build)
            .into_iter()
            .collect::<Vec<_>>();
    let free = plan::safe_workspace(workspace, &config.app_root).and_then(|free| {
        for directory in [
            &runtime_root,
            &model_root,
            &cache_root,
            &config.runtime_root.join("pixai"),
        ] {
            plan::safe_directory(directory)?;
        }
        Ok(free)
    });
    let free = required_space(&mut reasons, free, required);
    let (runtime_id, runtime_label, mut sources) =
        if installed == Some(onnx_runtime::RuntimeKind::LegacyDirectMl) {
            (
                onnx_runtime::RuntimeKind::LegacyDirectMl.id(),
                "Microsoft ONNX Runtime 1.24.4（CPU 免 Python）",
                vec![json!({
                    "label":"Microsoft ONNX Runtime DirectML 1.24.4",
                    "url":"https://www.nuget.org/packages/Microsoft.ML.OnnxRuntime.DirectML/1.24.4",
                    "licenseUrl":"https://github.com/microsoft/onnxruntime/blob/main/LICENSE",
                })],
            )
        } else {
            (
                runtime.runtime_id.as_str(),
                ort_runtime::LABEL,
                runtime.sources.as_array().cloned().unwrap_or_default(),
            )
        };
    sources.push(json!({"label":MODEL_LABEL,"url":format!("https://huggingface.co/{}/tree/{}",manifest.repo,manifest.revision)}));
    Ok(json!({
        "ok":true,"planId":plan_id,"workspacePath":workspace,"hardware":hardware,
        "ready":ready,"supported":reasons.is_empty(),"reasons":reasons,
        "freeBytes":free,"requiredBytes":required,"downloadBytes":runtime_bytes + model_download,
        "paths":{"runtimeRoot":runtime_root,"modelRoot":model_root,"depsRoot":runtime_root,"cacheRoot":cache_root},
        "runtime":{"id":runtime_id,"label":runtime_label,"installed":runtime_installed,
            "downloadBytes":runtime_bytes,"requiredBytes":runtime_required},
        "model":{"id":"pixai-tagger-v1.0","label":MODEL_LABEL,"revision":manifest.revision,
            "installed":model_installed,"downloadBytes":model_download},
        "sources":sources,"validation":"校验 ONNX Runtime 与模型文件，在本机运行图片反推",
    }))
}

fn save_receipt(receipt: &Path, bytes: &[u8]) -> Result<()> {
    use std::io::Write;
    let parent = receipt.parent().unwrap();
    plan::safe_directory(parent)?;
    std::fs::create_dir_all(parent)?;
    if std::fs::symlink_metadata(receipt).is_ok() {
        let _lease = onnx_runtime::FileLease::open(receipt)?;
        let identity = crate::file_identity::opened(&_lease.file)?;
        if identity.links != 1 {
            return Err(ApiError::invalid("反推配置不能是链接文件"));
        }
    }
    let mut temp = tempfile::NamedTempFile::new_in(parent)?;
    temp.write_all(bytes)?;
    temp.as_file().sync_all()?;
    temp.persist(receipt)
        .map_err(|error| ApiError::from(error.error))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config(temp: &Path) -> crate::config::Config {
        let app_root = temp.join("app");
        std::fs::create_dir_all(&app_root).unwrap();
        crate::config::Config {
            app_root,
            runtime_root: temp.join("runtime"),
            ai_workspace_root: temp.join("workspace"),
            sd_host: "http://127.0.0.1:7860".into(),
            comfy_host: "http://127.0.0.1:8188".into(),
            bind: "127.0.0.1:3000".parse().unwrap(),
            token: String::new(),
            desktop_secret: None,
            source_profile_id: None,
            workspace_pointer: None,
            workspace_candidate: None,
            config_root: None,
            gateway_origin: "http://127.0.0.1:3000".into(),
            workspace_root: None,
            workspace_id: None,
            create_workspace: false,
        }
    }

    #[test]
    fn cpu_setup_plan_has_no_python_or_gpu_requirement() {
        let temp = tempfile::tempdir().unwrap();
        let config = config(temp.path());
        let supports_cpu = build_plan(&config, "test", true, Some(19045)).unwrap();
        assert_eq!(supports_cpu["supported"], true, "{supports_cpu}");
        assert_eq!(supports_cpu["ready"], false);
        assert_eq!(supports_cpu["runtime"]["id"], "ort-1.31.1-win-x64-webgpu");
        assert_eq!(supports_cpu["hardware"]["devices"], json!([]));
        assert_eq!(
            supports_cpu["paths"]["modelRoot"],
            json!(config.ai_workspace_root.join("PixAI/onnx"))
        );
        assert!(supports_cpu["downloadBytes"].as_u64().unwrap() > 980_020_396);
        let old_windows = build_plan(&config, "test", true, Some(19044)).unwrap();
        assert_eq!(old_windows["supported"], false);
    }

    #[test]
    fn legacy_python_receipt_cannot_mark_native_pixai_ready() {
        let temp = tempfile::tempdir().unwrap();
        let config = config(temp.path());
        let legacy = config.ai_workspace_root.join("PixAI");
        std::fs::create_dir_all(legacy.join("model")).unwrap();
        std::fs::write(legacy.join("model/model.safetensors"), b"fixture").unwrap();
        std::fs::write(legacy.join("runtime-config.json"), json!({
            "schemaVersion":1,"python":legacy.join("python.exe"),"modelDir":legacy.join("model"),
            "depsDir":legacy.join("deps"),"torchSitePackages":legacy.join("torch"),
        }).to_string()).unwrap();

        let plan = build_plan(&config, "test", true, Some(19045)).unwrap();
        assert_eq!(plan["ready"], false);
        assert_eq!(plan["supported"], true);
        assert_eq!(plan["paths"]["modelRoot"], json!(config.ai_workspace_root.join("PixAI/onnx")));
        assert_eq!(plan["runtime"]["id"], "ort-1.31.1-win-x64-webgpu");
        assert_eq!(
            plan["downloadBytes"].as_u64().unwrap(),
            plan["runtime"]["downloadBytes"].as_u64().unwrap()
                + plan["model"]["downloadBytes"].as_u64().unwrap()
        );
    }

    #[test]
    fn prepare_remains_compatible_with_old_onnx_upgrade_requests() {
        let mut body = json!({"workspacePath":"workspace","planId":"test","reviewed":true});
        assert!(
            !serde_json::from_value::<Prepare>(body.clone())
                .unwrap()
                ._upgrade_to_onnx
        );
        body["upgradeToOnnx"] = json!(true);
        assert!(
            serde_json::from_value::<Prepare>(body)
                .unwrap()
                ._upgrade_to_onnx
        );
    }
}
