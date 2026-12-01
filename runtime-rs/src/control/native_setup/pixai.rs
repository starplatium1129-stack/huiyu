
use super::*;
use axum::extract::State;
use std::io::Read;

#[derive(Deserialize)]
struct Manifest {
    repo: String,
    revision: String,
    files: Vec<ModelFile>,
    timm: Timm,
}
#[derive(Deserialize)]
struct ModelFile {
    path: String,
    bytes: u64,
    sha256: String,
}
#[derive(Deserialize)]
struct Timm {
    version: String,
    #[serde(flatten)]
    file: Artifact,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Prepare {
    workspace_path: PathBuf,
    plan_id: String,
    reviewed: bool,
}
pub(super) fn routes() -> Router<crate::AppState> {
    Router::new()
        .route("/api/interrogate/setup/plan", get(get_plan))
        .route("/api/interrogate/setup/prepare", post(prepare))
}
fn load_manifest() -> Result<Arc<Manifest>> {
    static MANIFEST: LazyLock<Result<Arc<Manifest>>> = LazyLock::new(|| {
        Ok(Arc::new(serde_json::from_str(include_str!(
            "../../../../tools/interrogate/pixai-manifest.json"
        ))?))
    });
    MANIFEST
        .as_ref()
        .cloned()
        .map_err(|e| ApiError::new(e.status.as_u16(), &e.code, &e.message))
}
fn artifacts() -> Result<Arc<Vec<Artifact>>> {
    static ARTIFACTS: LazyLock<Result<Arc<Vec<Artifact>>>> = LazyLock::new(|| {
        let manifest = load_manifest()?;
        let mut files: Vec<_> = manifest
            .files
            .iter()
            .map(|file| Artifact {
                path: format!("model/{}", file.path),
                url: format!(
                    "https://huggingface.co/{}/resolve/{}/{}",
                    manifest.repo, manifest.revision, file.path
                ),
                bytes: file.bytes,
                sha256: file.sha256.clone(),
                kind: String::new(),
                git_blob_id: String::new(),
                lfs: false,
            })
            .collect();
        let mut wheel = manifest.timm.file.clone();
        wheel.path = format!("wheels/{}", wheel.path);
        files.push(wheel);
        validate_artifacts(&files)?;
        Ok(Arc::new(files))
    });
    ARTIFACTS
        .as_ref()
        .cloned()
        .map_err(|e| ApiError::new(e.status.as_u16(), &e.code, &e.message))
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
    hash.update(include_bytes!(
        "../../../../tools/inference/managed-runtime.windows-x64.json"
    ));
    hash.update(include_bytes!(
        "../../../../tools/interrogate/pixai-manifest.json"
    ));
    hex::encode(hash.finalize())
}
fn overrides() -> Vec<&'static str> {
    [
        "AICS_PIXAI_CONFIG",
        "AICS_PIXAI_PYTHON",
        "AICS_PIXAI_MODEL_DIR",
        "AICS_PIXAI_DEPS_DIR",
        "AICS_PIXAI_TORCH_SITE_PACKAGES",
    ]
    .into_iter()
    .filter(|key| std::env::var_os(key).is_some())
    .collect()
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
fn same_path(value: &Value, path: &Path) -> bool {
    value.as_str().is_some_and(|value| {
        Path::new(value)
            .canonicalize()
            .ok()
            .zip(path.canonicalize().ok())
            .is_some_and(|(a, b)| a == b)
    })
}
fn runtime_ready(root: &Path, runtime: &RuntimeBundle) -> bool {
    read_receipt(&root.join("runtime-config.json")).is_some_and(|value| {
        value["schemaVersion"] == 1
            && value["engine"] == "native"
            && value["managedRuntimeId"] == runtime.runtime_id
            && value["manifestSha256"] == runtime_manifest_sha256()
            && value["environment"]["cudaAvailable"] == true
            && same_path(&value["root"], root)
            && same_path(&value["python"], &root.join("venv/Scripts/python.exe"))
            && root.join("venv/Scripts/python.exe").is_file()
    })
}
fn expected_paths(service: &ControlService, runtime: &RuntimeBundle, manifest: &Manifest) -> Value {
    expected_paths_from(&service.config, runtime, manifest)
}
async fn get_plan(Extension(s): Extension<Arc<ControlService>>) -> Result<Json<Value>> {
    Ok(Json(s.pixai_setup_plan().await?))
}
async fn prepare(
    State(app): State<crate::AppState>,
    Extension(s): Extension<Arc<ControlService>>,
    Json(body): Json<Prepare>,
) -> Result<Json<Value>> {
    let admission = app.host.admit_owned()?;
    let interrogate = app
        .interrogate
        .ok_or_else(|| ApiError::new(503, "INTERROGATE_UNAVAILABLE", "反推服务未启用"))?;
    Ok(Json(
        s.start_pixai_preparation(body, interrogate, admission)
            .await?,
    ))
}
impl ControlService {
    async fn pixai_setup_plan(&self) -> Result<Value> {
        let runtime = runtime_bundle()?;
        let manifest = load_manifest()?;
        let files = artifacts()?;
        let model_bytes: u64 = files.iter().map(|file| file.bytes).sum();
        let hardware = hardware::local_hardware().await;
        let mut reasons = plan::runtime_support(
            &hardware,
            &runtime,
            4,
            "至少 4 GiB 显存（反推时需要约 4 GiB 空闲显存）",
        );
        let env = overrides();
        if !env.is_empty() {
            reasons.push(format!("检测到自定义反推环境 {}；请移除这些覆盖并重启绘遇后使用一键准备，或继续使用高级配置", env.join("、")));
        }
        let config = self.config.clone();
        let runtime_copy = runtime.clone();
        let manifest_copy = manifest.clone();
        let (free, runtime_installed, required_runtime, retained_model, model_installed, ready) =
            tokio::task::spawn_blocking(move || {
                let workspace = &config.ai_workspace_root;
                let base = workspace.join("inference");
                let runtime_root = base.join(&runtime_copy.runtime_id);
                let pixai = workspace.join("PixAI");
                let free = plan::safe_workspace(workspace, &config.app_root).and_then(|free| {
                    plan::safe_directory(&runtime_root)?;
                    plan::safe_directory(&pixai)?;
                    Ok(free)
                });
                let installed = runtime_ready(&runtime_root, &runtime_copy);
                let required = if installed {
                    0
                } else if plan::candidate_ready(&base, &runtime_copy) {
                    64 * 1024 * 1024
                } else {
                    runtime_copy
                        .required_free_bytes
                        .saturating_sub(plan::retained(
                            &base.join(".downloads").join(&runtime_copy.runtime_id),
                            &runtime_copy.files,
                        ))
                };
                let retained = plan::retained(&pixai, &files);
                let model_installed = files
                    .iter()
                    .filter(|file| file.path.starts_with("model/"))
                    .all(|file| {
                        std::fs::symlink_metadata(pixai.join(&file.path))
                            .is_ok_and(|m| m.is_file() && m.len() == file.bytes)
                    });
                let document = read_receipt(&config.runtime_root.join("pixai/runtime-config.json"));
                let expected = expected_paths_from(&config, &runtime_copy, &manifest_copy);
                let ready = installed
                    && model_installed
                    && document.is_some_and(|value| {
                        value["schemaVersion"] == 1
                            && value["environment"]["cudaAvailable"] == true
                            && value["environment"]["bf16Supported"] == true
                            && ["python", "modelDir", "depsDir", "torchSitePackages"]
                                .iter()
                                .all(|key| value[key] == expected[key])
                            && Path::new(expected["depsDir"].as_str().unwrap())
                                .join("timm/__init__.py")
                                .is_file()
                    });
                (free, installed, required, retained, model_installed, ready)
            })
            .await
            .map_err(|_| ApiError::new(503, "PIXAI_PLAN_FAILED", "反推准备检查未完成"))?;
        let free = match free {
            Ok(bytes) => Some(bytes),
            Err(error) => {
                reasons.push(error.message);
                None
            }
        };
        let runtime_bytes = if runtime_installed {
            0
        } else {
            runtime.download_bytes
        };
        let required = required_runtime
            .saturating_add(model_bytes.saturating_sub(retained_model))
            .saturating_add(128 * 1024 * 1024);
        if free.is_some_and(|free| free < required) {
            reasons.push("AI 工作区剩余空间不足，请释放空间或另选磁盘后重试".into());
        }
        let root = self.config.ai_workspace_root.join("PixAI");
        let paths = expected_paths(self, &runtime, &manifest);
        let mut sources = runtime.sources.as_array().cloned().unwrap_or_default();
        sources.push(json!({"label":"PixAI Tagger v1.0", "url":format!("https://huggingface.co/{}",manifest.repo)}));
        sources.push(json!({"label":"timm 1.0.30", "url":manifest.timm.file.url}));
        sources.push(json!({"label":"公开模型镜像 · HF-Mirror", "url":"https://hf-mirror.com"}));
        sources.push(json!({"label":"Python 依赖镜像 · 清华 TUNA", "url":"https://mirrors.tuna.tsinghua.edu.cn/help/pypi/"}));
        sources.push(json!({"label":"PyTorch 镜像 · 南京大学", "url":"https://mirrors.nju.edu.cn/pytorch/whl/"}));
        Ok(
            json!({"ok":true,"planId":fingerprint(self),"workspacePath":self.config.ai_workspace_root,
            "supported":reasons.is_empty(),"reasons":reasons,"hardware":hardware,
            "freeBytes":free,"requiredBytes":required,"downloadBytes":runtime_bytes + model_bytes,"ready":ready && env.is_empty(),
            "paths":{"runtimeRoot":self.config.ai_workspace_root.join("inference").join(&runtime.runtime_id),
                "modelRoot":paths["modelDir"],"depsRoot":paths["depsDir"],"cacheRoot":root.join("wheels")},
            "runtime":{"id":runtime.runtime_id,"label":"独立 Python 3.11 · PyTorch CUDA 12.8","installed":runtime_installed,
                "downloadBytes":runtime_bytes,"requiredBytes":required_runtime},
            "model":{"id":"pixai-tagger-v1.0","label":"PixAI Tagger v1.0","revision":manifest.revision,
                "installed":model_installed,"downloadBytes":model_bytes},
            "sources":sources,
            "validation":"下载时校验一次文件，准备私有依赖后登记路径；采用已有运行库记录，不重复诊断"}),
        )
    }
}
fn expected_paths_from(
    config: &crate::config::Config,
    runtime: &RuntimeBundle,
    manifest: &Manifest,
) -> Value {
    let root = config.ai_workspace_root.join("PixAI");
    let runtime_root = config
        .ai_workspace_root
        .join("inference")
        .join(&runtime.runtime_id);
    json!({"python":runtime_root.join("venv/Scripts/python.exe"),"modelDir":root.join("model"),
        "depsDir":root.join("deps").join(format!("timm-{}-{}",manifest.timm.version,&manifest.timm.file.sha256[..16])),
        "torchSitePackages":runtime_root.join("venv/Lib/site-packages")})
}

mod flow {
    use super::*;
    use std::process::Stdio;

    impl ControlService {
        pub(super) async fn start_pixai_preparation(
            self: &Arc<Self>,
            body: Prepare,
            interrogate: Arc<crate::interrogate::InterrogateService>,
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
            let admission = Arc::new(admission);
            let plan = self.pixai_setup_plan().await?;
            if plan["supported"] != true {
                return Err(ApiError::new(
                    409,
                    "PIXAI_SETUP_UNAVAILABLE",
                    plan["reasons"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .filter_map(Value::as_str)
                        .collect::<Vec<_>>()
                        .join("；"),
                ));
            }
            let mut operation = self.begin(
                "prepare-pixai",
                &[
                    "检查设备与 AI 工作区",
                    "下载独立运行库",
                    "安装独立运行库",
                    "运行库就绪",
                    "下载 PixAI 模型与依赖",
                    "核验模型与依赖",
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
                let result = super::run_bounded_setup(
                    &cancel,
                    Duration::from_secs(8 * 3600),
                    "PIXAI_SETUP_TIMEOUT",
                    "反推准备超过八小时，已停止；已校验文件与续传下载保留",
                    service.prepare_pixai(&operation, &cancel, &interrogate, &permit, &admission),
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
            interrogate: &crate::interrogate::InterrogateService,
            permit: &Arc<OwnedSemaphorePermit>,
            admission: &Arc<crate::host::OwnedWriteGuard>,
        ) -> Result<()> {
            stopped(cancel)?;
            let runtime = runtime_bundle()?;
            let manifest = load_manifest()?;
            let files = artifacts()?;
            let root = self.config.ai_workspace_root.join("PixAI");
            let runtime_root = self
                .config
                .ai_workspace_root
                .join("inference")
                .join(&runtime.runtime_id);
            let installed = runtime_ready(&runtime_root, &runtime);
            if !installed {
                self.install_native_runtime(
                    &runtime,
                    operation,
                    cancel,
                    permit,
                    Some(admission.clone()),
                )
                .await?;
            } else {
                self.stage(operation, 3);
                self.native_progress(operation, json!({"message":"采用已安装的独立运行库"}));
            }
            stopped(cancel)?;
            self.stage(operation, 4);
            let mut model_operation = operation.clone();
            model_operation["downloadOffset"] =
                json!(if installed { 0 } else { runtime.download_bytes });
            self.download_native_files(&root, &files, &model_operation, cancel)
                .await?;
            stopped(cancel)?;
            self.stage(operation, 5);
            self.native_progress(
                operation,
                json!({"phase":"validating", "currentFile":"",
                "message":"准备反推私有依赖并登记模型路径"}),
            );
            let expected = expected_paths(self, &runtime, &manifest);
            let python = Path::new(expected["python"].as_str().unwrap());
            let script = self
                .config
                .app_root
                .join("scripts/lib/prepare-pixai-runtime.py");
            let mut command = crate::native_python::command(python, &script);
            command
                .arg("--root")
                .arg(&root)
                .arg("--runtime-root")
                .arg(&runtime_root)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            let value = self
                .run_setup_helper(
                    &mut command,
                    cancel,
                    600,
                    permit.clone(),
                    Some(admission.clone()),
                    None,
                )
                .await?;
            if value["schemaVersion"] != 1
                || value["engine"] != "pixai"
                || value["environment"]["cudaAvailable"] != true
                || value["environment"]["bf16Supported"] != true
                || value["environment"]["cpuOnly"] != false
                || value["environment"]["timmVersion"] != manifest.timm.version
                || !["python", "modelDir", "depsDir", "torchSitePackages"]
                    .iter()
                    .all(|key| {
                        value[key]
                            .as_str()
                            .zip(expected[key].as_str())
                            .is_some_and(|(a, b)| {
                                Path::new(a)
                                    .canonicalize()
                                    .ok()
                                    .zip(Path::new(b).canonicalize().ok())
                                    .is_some_and(|(a, b)| a == b)
                            })
                    })
            {
                return Err(ApiError::new(
                    502,
                    "PIXAI_SETUP_PROTOCOL",
                    "反推运行库未通过路径与依赖校验，未保存启用配置",
                ));
            }
            stopped(cancel)?;
            self.stage(operation, 6);
            // From this point a bounded atomic commit and live activation are one
            // operation. Cancelling earlier leaves the previous receipt untouched.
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
            let mut document = expected;
            document["schemaVersion"] = json!(1);
            document["engine"] = json!("pixai");
            document["environment"] = value["environment"].clone();
            document["modelRevision"] = json!(manifest.revision);
            let bytes = serde_json::to_vec_pretty(&document)?;
            tokio::task::spawn_blocking(move || -> Result<()> {
                use std::io::Write;
                let parent = receipt.parent().unwrap();
                plan::safe_directory(parent)?;
                std::fs::create_dir_all(parent)?;
                if std::fs::symlink_metadata(&receipt).is_ok() {
                    let identity = crate::file_identity::path(&receipt, false)?;
                    if identity.links != 1 {
                        return Err(ApiError::invalid("反推配置不能是链接文件"));
                    }
                }
                let mut temp = tempfile::NamedTempFile::new_in(parent)?;
                temp.write_all(&bytes)?;
                temp.as_file().sync_all()?;
                temp.persist(&receipt)
                    .map_err(|error| ApiError::from(error.error))?;
                Ok(())
            })
            .await
            .map_err(|_| ApiError::new(503, "PIXAI_SAVE_FAILED", "反推配置保存未确认，请重新检查"))??;
            let status = interrogate.reload(&self.config).await?;
            if status["available"] != true {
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
                "message":"图片反推已准备；首次使用时加载模型，需约 4 GiB 空闲显存"}),
            );
            Ok(())
        }
    }
}
