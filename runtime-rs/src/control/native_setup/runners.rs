//! Unified install, upgrade, and rollback endpoints for shared CUDA runtime
//! and native inference runners (`sd-cpp`, `huiyu-h3`, `voxcpm2`).

use super::*;
use crate::native_runners::{self, RunnerEngine};
use axum::{Extension, Json};
use serde::Deserialize;

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct RunnerRequest {
    operation_id: Option<String>,
    workspace_path: PathBuf,
    plan_id: String,
    reviewed: bool,
    runner_id: String,
}

fn check_runner_request(service: &ControlService, request: &RunnerRequest) -> Result<()> {
    if !request.reviewed
        || request.workspace_path != service.config.ai_workspace_root
        || request.plan_id
            != plan_id(&service.config.ai_workspace_root, &service.config.app_root)
    {
        return Err(ApiError::new(
            409,
            "WORKSPACE_CHANGED",
            "工作区或运行库清单已改变，请重新检查并确认",
        ));
    }
    if !matches!(
        request.runner_id.as_str(),
        "cuda-runtime" | "onnx-runtime" | "sd-cpp" | "huiyu-h3" | "voxcpm2" | "gsv-native"
    ) {
        return Err(ApiError::invalid("未知的原生推理器或运行库标识"));
    }
    Ok(())
}

pub(super) async fn install_runner(
    Extension(service): Extension<Arc<ControlService>>,
    Json(body): Json<RunnerRequest>,
) -> Result<Json<Value>> {
    Ok(Json(service.start_runner_install(body).await?))
}

pub(super) async fn rollback_runner(
    Extension(service): Extension<Arc<ControlService>>,
    Json(body): Json<RunnerRequest>,
) -> Result<Json<Value>> {
    check_runner_request(&service, &body)?;
    let _permit = service.setup_permit()?;
    let hardware = hardware::local_hardware().await;
    let runner_id = body.runner_id.clone();
    let workspace = service.config.ai_workspace_root.clone();
    let app_root = service.config.app_root.clone();
    let cancel = service.shutdown.child_token();

    let rolled_back = tokio::task::spawn_blocking(move || -> Result<Option<PathBuf>> {
        let models_root = workspace.join("inference/models");
        if runner_id == "cuda-runtime" {
            return native_runners::rollback_shared_cuda(&models_root, &cancel);
        }
        let Some(engine) = RunnerEngine::from_id(&runner_id) else {
            return Err(ApiError::new(
                409,
                "NATIVE_RUNNER_ROLLBACK_UNSUPPORTED",
                "当前核心不支持单独版本回滚",
            ));
        };
        let arch = if engine == RunnerEngine::GsvNative {
            "x64"
        } else {
            native_runners::architecture_from_hardware(&hardware).ok_or_else(|| {
                ApiError::new(
                    409,
                    "NATIVE_DEVICE_UNSUPPORTED",
                    "未检测到受支持的 NVIDIA CUDA 架构，无法回滚原生引擎",
                )
            })?
        };
        let engine_root = native_runners::engine_runners_root(&models_root, engine);
        native_runners::rollback_runner(&engine_root, engine.executable(), arch, &cancel)
    })
    .await
    .map_err(|_| ApiError::new(503, "NATIVE_ROLLBACK_FAILED", "回滚任务意外中断"))??;

    let Some(restored_path) = rolled_back else {
        return Err(ApiError::new(
            409,
            "NATIVE_RUNNER_ROLLBACK_UNAVAILABLE",
            "没有已通过校验的上一版本可供回滚",
        ));
    };

    let plan = service.native_setup_plan(None).await?;
    Ok(Json(json!({
        "ok": true,
        "runnerId": body.runner_id,
        "restoredPath": restored_path,
        "nativeRunners": plan["nativeRunners"],
        "planId": plan_id(&service.config.ai_workspace_root, &app_root),
    })))
}

impl ControlService {
    async fn start_runner_install(self: &Arc<Self>, body: RunnerRequest) -> Result<Value> {
        check_runner_request(self, &body)?;
        let permit = self.setup_permit()?;
        let plan = self.native_setup_plan(None).await?;
        let runners_view = &plan["nativeRunners"];
        let item_view = if body.runner_id == "cuda-runtime" {
            runners_view["cudaRuntime"].clone()
        } else if body.runner_id == "onnx-runtime" {
            runners_view["onnxRuntime"].clone()
        } else {
            runners_view["runners"]
                .as_array()
                .and_then(|list| list.iter().find(|entry| entry["id"] == body.runner_id))
                .cloned()
                .ok_or_else(|| ApiError::invalid("缺少目标原生推理器清单"))?
        };
        if item_view["supported"] != true {
            return Err(ApiError::new(
                409,
                "NATIVE_DEVICE_UNSUPPORTED",
                "当前设备暂不支持此原生组件",
            ));
        }
        if body.runner_id != "cuda-runtime"
            && body.runner_id != "onnx-runtime"
            && body.runner_id != "sd-cpp"
            && item_view["manifestAvailable"] != true
        {
            return Err(ApiError::new(
                409,
                "NATIVE_RUNNER_MANIFEST_MISSING",
                "当前桌面版本尚未附带适配本机架构的发行分发清单，请升级客户端或使用本地构建",
            ));
        }
        let required = item_view["requiredBytes"].as_u64().unwrap_or(0);
        flow::require_space(plan["freeBytes"].as_u64(), required)?;

        let mut operation = self.begin_with_id(
            "install-native-runner",
            &[
                "检查设备与共享 CUDA",
                "下载并校验分发包",
                "解压与完整性核对",
                "原子切换激活版本",
            ],
            body.operation_id.as_deref(),
        )?;
        operation["workspacePath"] = json!(body.workspace_path);
        operation["planId"] = json!(body.plan_id);
        operation["runnerId"] = json!(body.runner_id);
        operation["downloadedBytes"] = json!(0);
        operation["totalBytes"] = json!(item_view["downloadBytes"].as_u64().unwrap_or(0));
        self.publish_operation(operation.clone())?;

        let cancel = self.shutdown.child_token();
        *self.environment_cancel.lock().unwrap() = Some(cancel.clone());
        let service = self.clone();
        let returned = operation.clone();
        self.tasks.spawn(async move {
            let _keep_permit = permit;
            let result = run_bounded_setup(
                &cancel,
                Duration::from_secs(2 * 3600),
                "NATIVE_RUNNER_INSTALL_TIMEOUT",
                "原生推理器安装超时，已中止；旧版本保持不变",
                service.execute_runner_install(body, plan, &operation, &cancel),
            )
            .await;
            service.environment_cancel.lock().unwrap().take();
            service.finish(&operation, result);
        });
        Ok(json!({ "ok": true, "operation": returned }))
    }

    pub(super) async fn ensure_shared_cuda_installed(
        self: &Arc<Self>,
        operation: &Value,
        cancel: &CancellationToken,
    ) -> Result<()> {
        let workspace = &self.config.ai_workspace_root;
        let models_root = workspace.join("inference/models");
        let manifest = native_runners::cuda_runtime_manifest()?;
        let target_sha = manifest.bundle_sha256();

        let models_check = models_root.clone();
        let cancel_check = cancel.clone();
        let existing = tokio::task::spawn_blocking(move || {
            native_runners::resolve_shared_cuda(&models_check, &cancel_check)
        })
        .await
        .map_err(|_| ApiError::new(503, "NATIVE_INSTALL_FAILED", "共享 CUDA 状态检查中断"))?;

        if let Some(resolved) = &existing {
            if !resolved.legacy_sdcpp && resolved.sha256 == target_sha {
                return Ok(());
            }
            if resolved.legacy_sdcpp {
                // Zero-download promotion from verified legacy `_runners/sd-cpp/` DLLs.
                self.native_progress(
                    operation,
                    json!({"stage":"installing","phase":"installing","message":"正在复用本地已校验 CUDA 12.8 DLL 到共享运行库…"}),
                );
                let models_adopt = models_root.clone();
                let source_dir = resolved.directory.clone();
                let cancel_adopt = cancel.clone();
                tokio::task::spawn_blocking(move || {
                    native_runners::adopt_shared_cuda_from_dir(
                        &models_adopt,
                        &source_dir,
                        &cancel_adopt,
                    )
                })
                .await
                .map_err(|_| ApiError::new(503, "NATIVE_INSTALL_FAILED", "共享 CUDA 复用中断"))??;
                return Ok(());
            }
        }

        let cache = workspace
            .join("inference/.downloads")
            .join(&manifest.runtime_id);
        plan::safe_directory(&cache)?;
        let artifacts: Vec<Artifact> = manifest
            .files
            .iter()
            .map(|f| Artifact::plain(f.path.clone(), f.url.clone(), f.bytes, f.sha256.clone()))
            .collect();
        self.native_stage(operation, 1);
        self.native_progress(
            operation,
            json!({"stage":"downloading","phase":"downloading","message":"正在下载共享 CUDA 12.8 运行库…"}),
        );
        self.download_native_files(&cache, &artifacts, operation, cancel)
            .await?;
        stopped(cancel)?;

        #[cfg(windows)]
        let mut held = self.hold_native_files(&cache, &artifacts, cancel).await?;
        #[cfg(not(windows))]
        let mut held: Vec<std::fs::File> = artifacts
            .iter()
            .map(|f| std::fs::File::open(cache.join(&f.path)).map_err(ApiError::from))
            .collect::<Result<Vec<_>>>()?;
        let zip_file = held
            .pop()
            .ok_or_else(|| ApiError::invalid("缺少共享 CUDA 压缩包句柄"))?;

        self.native_stage(operation, 2);
        let op_clone = operation.clone();
        let service = self.clone();
        let cancel_extract = cancel.clone();
        tokio::task::spawn_blocking(move || {
            native_runners::install_shared_cuda_from_zip(
                &models_root,
                zip_file,
                &cancel_extract,
                |msg| {
                    service.native_progress(&op_clone, json!({"stage":"validating","message":msg}));
                },
            )
        })
        .await
        .map_err(|_| ApiError::new(503, "NATIVE_INSTALL_FAILED", "共享 CUDA 运行库解压中断"))??;
        Ok(())
    }

    async fn execute_runner_install(
        self: &Arc<Self>,
        body: RunnerRequest,
        plan: Value,
        operation: &Value,
        cancel: &CancellationToken,
    ) -> Result<()> {
        stopped(cancel)?;
        if body.runner_id == "cuda-runtime" {
            self.ensure_shared_cuda_installed(operation, cancel).await?;
            self.native_stage(operation, 3);
            self.native_progress(
                operation,
                json!({"stage":"prepared","phase":"prepared","message":"共享 CUDA 12.8 运行库已就绪"}),
            );
            return Ok(());
        }

        if body.runner_id == "onnx-runtime" {
            let models_root = self.config.ai_workspace_root.join("inference/models");
            self.native_stage(operation, 1);
            self.install_ort_runtime(&models_root, operation, cancel, false)
                .await?;
            self.native_stage(operation, 3);
            self.native_progress(
                operation,
                json!({"stage":"prepared","phase":"prepared","message":"共享 ONNX Runtime 运行库已就绪"}),
            );
            return Ok(());
        }

        if body.runner_id == "sd-cpp" {
            let variant = sd_cpp_runtime::select_variant(&plan["hardware"])?;
            if variant.variant == "cuda12" {
                self.ensure_shared_cuda_installed(operation, cancel).await?;
            }
            self.prepare_sd_cpp_core(&variant, &plan, operation, cancel)
                .await?;
            return Ok(());
        }

        let engine = RunnerEngine::from_id(&body.runner_id)
            .ok_or_else(|| ApiError::invalid("不支持的原生推理器"))?;
        if body.plan_id != plan_id(&self.config.ai_workspace_root, &self.config.app_root) {
            return Err(ApiError::new(409, "WORKSPACE_CHANGED", "运行库清单已变化，请重新检查"));
        }
        let (arch, version, exe_path) = self
            .install_managed_runner(engine, &plan, operation, cancel)
            .await?;

        self.native_stage(operation, 3);
        self.native_progress(
            operation,
            json!({
                "stage":"prepared",
                "phase":"prepared",
                "message":format!("{}（{arch} · v{version}）已就绪", engine.label()),
                "result": {
                    "runnerId": engine.id(),
                    "architecture": arch,
                    "version": version,
                    "executable": exe_path,
                }
            }),
        );
        Ok(())
    }

    pub(super) async fn install_managed_runner(
        self: &Arc<Self>,
        engine: RunnerEngine,
        plan: &Value,
        operation: &Value,
        cancel: &CancellationToken,
    ) -> Result<(&'static str, String, PathBuf)> {
        let arch = if engine == RunnerEngine::GsvNative {
            "x64"
        } else {
            native_runners::architecture_from_hardware(&plan["hardware"]).ok_or_else(|| {
                ApiError::new(409, "NATIVE_DEVICE_UNSUPPORTED", "当前 GPU 架构不在支持列表中")
            })?
        };
        let unified = native_runners::load_unified_manifest(&self.config.app_root)
            .ok_or_else(|| ApiError::new(409, "NATIVE_RUNNER_MANIFEST_MISSING", "缺少统一原生分发清单"))?;
        let variant = unified
            .variant(engine, arch)
            .cloned()
            .ok_or_else(|| {
                ApiError::new(
                    409,
                    "NATIVE_RUNNER_MANIFEST_MISSING",
                    format!("当前分发清单未包含 {arch} 架构的 {} 构建", engine.label()),
                )
            })?;
        let version = unified.version;

        if engine.requires_shared_cuda() {
            // Shared CUDA runtime must be ready before activating the engine.
            self.ensure_shared_cuda_installed(operation, cancel).await?;
        } else {
            let models_root = self.config.ai_workspace_root.join("inference/models");
            self.install_ort_runtime(&models_root, operation, cancel, false)
                .await?;
        }
        stopped(cancel)?;

        let bundled = matches!(engine, RunnerEngine::VoxCpm2 | RunnerEngine::GsvNative)
            .then(|| native_runners::bundled_runner_archive(&self.config.app_root, engine, &version, &variant))
            .flatten();
        if operation["kind"] == "install-native-runner" {
            self.native_stage(operation, 1);
        }
        let archive_path = if let Some(path) = bundled {
            self.native_progress(operation, json!({
                "stage":"validating","phase":"validating","message":format!("正在核验随包 {}…", engine.label())
            }));
            path
        } else {
            let archive_name = engine.archive_filename(arch, &version);
            let cache = self.config.ai_workspace_root.join("inference/.downloads")
                .join(format!("{}-{arch}", engine.id()));
            plan::safe_directory(&cache)?;
            let spec = Artifact::plain(
                archive_name.clone(),
                engine.download_url(arch, &version),
                variant.archive_bytes,
                variant.archive_sha256.clone(),
            );
            self.native_progress(operation, json!({
                "stage":"downloading","phase":"downloading",
                "message":format!("正在下载 {}（{arch} · v{version}）…", engine.label()),
            }));
            self.download_native_files(&cache, &[spec], operation, cancel).await?;
            cache.join(archive_name)
        };
        stopped(cancel)?;

        if operation["kind"] == "install-native-runner" {
            self.native_stage(operation, 2);
        }
        self.native_progress(
            operation,
            json!({
                "stage":"validating",
                "phase":"validating",
                "message":format!("正在校验并原子切换 {}…", engine.label()),
            }),
        );
        let engine_root = native_runners::engine_runners_root(
            &self.config.ai_workspace_root.join("inference/models"),
            engine,
        );
        plan::safe_directory(&native_runners::variant_dir(&engine_root, arch, &variant.sha256))?;
        let cancel_install = cancel.clone();
        let version_owned = version.clone();
        let exe_path = tokio::task::spawn_blocking(move || {
            native_runners::install_runner_brotli(
                &engine_root,
                engine.executable(),
                &version_owned,
                &variant,
                &archive_path,
                &cancel_install,
            )
        })
        .await
        .map_err(|_| ApiError::new(503, "NATIVE_INSTALL_FAILED", "原生推理器安装任务中断"))??;
        Ok((arch, version, exe_path))
    }
}
