use super::*;
use std::process::Stdio;

impl ControlService {
    pub(super) async fn start_native_setup(
        self: &Arc<Self>,
        body: Request,
        model_download: bool,
    ) -> Result<Value> {
        check_request(self, &body)?;
        let permit = self.setup_permit()?;
        let plan = self.native_setup_plan(body.model_id.as_deref()).await?;
        if !model_download && body.model_id.as_deref().is_some_and(crate::generation::native::adapters::dedicated_runtime) {
            return Err(ApiError::invalid("LongCat 的专用运行环境需单独准备"));
        }
        // Video downloads only verify and publish complete Diffusers files.
        // CUDA/driver checks belong to the managed Python installer.
        let video_files =
            model_download && body.model_id.as_deref().is_some_and(image_models::is_video);
        if plan["supported"] != true && !(video_files && plan["freeBytes"].is_u64()) {
            return Err(ApiError::new(
                409,
                "NATIVE_DEVICE_UNSUPPORTED",
                plan["reasons"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join("；"),
            ));
        }
        let (_, models) = bundles()?;
        let selected = plan["selectedModelId"].as_str().expect("setup plan model ID");
        let sd_cpp_selected = sd_cpp_runtime::is_sd_cpp_model(selected);
        let sd_cpp_variant = if sd_cpp_selected {
            Some(sd_cpp_runtime::select_variant(&plan["hardware"])?)
        } else {
            None
        };
        let runtime = if let Some(variant) = sd_cpp_variant.as_ref() {
            sd_cpp_runtime::runtime_bundle(variant)
        } else {
            image_models::runtime_for(self, Some(selected))?
        };
        let model = if model_download {
            Some(
                models
                    .into_iter()
                    .find(|m| Some(&m.id) == body.model_id.as_ref())
                    .ok_or_else(|| ApiError::invalid("请选择已登记的完整原生模型包"))?,
            )
        } else {
            None
        };
        let model_view = model.as_ref().map(|model| {
            plan["models"]
                .as_array()
                .unwrap()
                .iter()
                .find(|value| value["id"] == model.id)
                .unwrap()
        });
        let local_import = model_view.map(|view| local_adapters::selected(view, body.local_video_import)).transpose()?.flatten();
        let required = if let Some(view) = model_view {
            view[if body.checkpoint_path.is_some() {
                "requiredBytesWithCheckpoint"
            } else {
                "requiredBytes"
            }]
            .as_u64()
            .unwrap()
        } else {
            plan["runtime"]["requiredBytes"].as_u64().unwrap()
        };
        if plan["freeBytes"]
            .as_u64()
            .is_none_or(|free| free < required)
        {
            return Err(ApiError::new(
                409,
                "ENOSPC",
                format!(
                    "当前工作区剩余空间不足，此阶段至少需要 {required} 字节；请释放空间或另选磁盘后重试"
                ),
            ));
        }
        if model_download
            && !sd_cpp_selected
            && (!video_files || local_import.is_some())
            && plan["runtime"]["installed"] != true
        {
            return Err(ApiError::new(
                409,
                "NATIVE_RUNTIME_UNAVAILABLE",
                "请先完成运行库准备，再下载并校验模型",
            ));
        }
        if !model_download && plan["runtime"]["installed"] == true && plan["runtime"]["id"] == "local-cuda-python" {
            return Err(ApiError::new(409, "NATIVE_RUNTIME_ALREADY_INSTALLED", "已采用本机 CUDA Python，无需下载运行库"));
        }
        let kind = if model_download {
            "download-native-model"
        } else {
            "install-native-runtime"
        };
        let mut operation = self.begin_with_id(
            kind,
            &[
                "检查设备和目标目录",
                "下载并核对固定文件",
                "安装或校验组件",
                "发布可用版本",
            ],
            body.operation_id.as_deref(),
        )?;
        operation["workspacePath"] = json!(body.workspace_path);
        operation["planId"] = json!(body.plan_id);
        operation["modelId"] = json!(body.model_id);
        operation["downloadedBytes"] = json!(0);
        operation["totalBytes"] = json!(
            model_view
                .and_then(|view| view["downloadBytes"].as_u64())
                .unwrap_or_else(|| if sd_cpp_selected {
                    plan["sdCppCore"]["downloadBytes"].as_u64().unwrap_or(runtime.download_bytes)
                } else {
                    runtime.download_bytes
                })
        );
        if !model_download && !sd_cpp_selected && !image_models::is_adapter_runtime(&runtime) {
            operation["preparedPaths"] = runtime_paths(self, &runtime);
        }
        self.publish_operation(operation.clone())?;
        let cancel = self.shutdown.child_token();
        *self.environment_cancel.lock().unwrap() = Some(cancel.clone());
        let service = self.clone();
        let returned = operation.clone();
        self.tasks.spawn(async move {
            let result = async {
                let work = async {
                    if let Some(model) = model {
                        let target = service
                            .config
                            .ai_workspace_root
                            .join("inference/models")
                            .join(&model.id);
                        let imported = if receipt_matches(&target, &model) {
                            None
                        } else {
                            checkpoint_models::stage_checkpoint(
                                &service,
                                &model,
                                body.checkpoint_path.as_deref(),
                                &operation,
                                &cancel,
                            )
                            .await?
                        };
                        service
                            .install_native_model(
                                &model,
                                &operation,
                                &cancel,
                                &permit,
                                body.hf_token.as_deref(),
                                imported.as_ref(),
                                None,
                                local_import,
                            )
                            .await
                    } else if let Some(variant) = sd_cpp_variant.as_ref() {
                        if plan["sdCppCore"]["installed"] == true {
                            Ok(())
                        } else {
                            service.install_sd_cpp_runtime(variant, &operation, &cancel).await
                        }
                    } else {
                        service
                            .install_native_runtime(&runtime, &operation, &cancel, &permit, None)
                            .await
                    }
                };
                tokio::pin!(work);
                match tokio::time::timeout(Duration::from_secs(4 * 3600), &mut work).await {
                    Ok(result) => result,
                    Err(_) => {
                        cancel.cancel();
                        // Drain owned download writes and terminate/reap any installer
                        // before unlocking another preparation operation.
                        match work.await {
                            Err(error) if error.code == "TERMINATION_UNCONFIRMED" => Err(error),
                            _ => Err(ApiError::new(
                                504,
                                "NATIVE_SETUP_TIMEOUT",
                                "准备超过四小时，已停止；请检查网络或磁盘后继续",
                            )),
                        }
                    }
                }
            }
            .await;
            service.environment_cancel.lock().unwrap().take();
            service.finish(&operation, result);
        });
        Ok(json!({"ok":true,"operation":returned}))
    }

    pub(super) async fn install_native_runtime(
        &self,
        runtime: &RuntimeBundle,
        operation: &Value,
        cancel: &CancellationToken,
        permit: &Arc<OwnedSemaphorePermit>,
        keep_alive: Option<Arc<dyn Send + Sync>>,
    ) -> Result<()> {
        let workspace = &self.config.ai_workspace_root;
        let cache = workspace
            .join("inference/.downloads")
            .join(&runtime.runtime_id);
        plan::safe_directory(&cache)?;
        self.native_stage(operation, 1);
        let resuming = image_models::runtime_receipt(self, runtime).is_some()
            || plan::candidate_ready(&workspace.join("inference"), runtime);
        let files: Vec<_> = runtime
            .files
            .iter()
            .filter(|file| !resuming || file.kind == "vc-redist")
            .cloned()
            .collect();
        let mut download_operation = operation.clone();
        download_operation["reusedBytes"] = json!(
            runtime
                .download_bytes
                .saturating_sub(files.iter().map(|file| file.bytes).sum::<u64>())
        );
        self.download_native_files(&cache, &files, &download_operation, cancel)
            .await?;
        stopped(cancel)?;
        let held = self.hold_native_files(&cache, &files, cancel).await?;
        self.native_stage(operation, 2);
        let mut command = tokio::process::Command::new("powershell.exe");
        command
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
            ])
            .arg(crate::file_paths::absolute(
                &self
                    .config
                    .app_root
                    .join("scripts/lib/prepare-native-runtime.ps1"),
            )?)
            .arg("-Workspace")
            .arg(crate::file_paths::absolute(workspace)?)
            .arg("-RuntimeId")
            .arg(&runtime.runtime_id)
            .arg("-CacheDir")
            .arg(crate::file_paths::absolute(&cache)?)
            .arg("-ManagedProtocol")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let value = self
            .run_native_installer(
                &mut command,
                cancel,
                operation,
                permit.clone(),
                Some(Arc::new((held, keep_alive))),
            )
            .await?;
        let paths = runtime_paths(self, runtime);
        if value["engine"] != "native"
            || value["schemaVersion"] != 1
            || !["python", "worker"].iter().all(|key| {
                value[key]
                    .as_str()
                    .zip(paths[key].as_str())
                    .is_some_and(|(actual, expected)| {
                        Path::new(actual)
                            .canonicalize()
                            .ok()
                            .zip(Path::new(expected).canonicalize().ok())
                            .is_some_and(|(a, b)| a == b)
                    })
            })
            || value["environment"]["cudaAvailable"] != true
        {
            return Err(ApiError::new(
                502,
                "NATIVE_SETUP_PROTOCOL",
                "运行库未通过发布校验，请查看准备日志后重试",
            ));
        }
        stopped(cancel)?;
        self.native_stage(operation, 3);
        let mut progress = json!({"result":value});
        if !image_models::is_adapter_runtime(runtime) {
            progress["preparedPaths"] = paths;
        }
        self.native_progress(operation, progress);
        Ok(())
    }

    pub(super) async fn install_native_model(
        &self,
        model: &ModelBundle,
        operation: &Value,
        cancel: &CancellationToken,
        permit: &Arc<OwnedSemaphorePermit>,
        hf_token: Option<&str>,
        imported: Option<&checkpoint_models::LocalCheckpoint>,
        resolved: Option<Vec<Artifact>>,
        local_import: Option<&local_adapters::VideoImport>,
    ) -> Result<()> {
        let workspace = &self.config.ai_workspace_root;
        let target = workspace.join("inference/models").join(&model.id);
        if receipt_matches(&target, model) {
            return Ok(());
        }
        if let Some(import) = local_import {
            return self.import_local_adapter(local_adapters::LocalSource::Video(import), model, &target, operation, cancel, permit).await;
        }
        if krea_int8(model) {
            let input = imported.ok_or_else(|| ApiError::invalid("请指定本机 Krea 2 ConvRot 作者权重文件。"))?;
            return self.import_local_adapter(local_adapters::LocalSource::Krea(&input.path), model, &target, operation, cancel, permit).await;
        }
        let workspace_check = workspace.clone();
        let app = self.config.app_root.clone();
        let model_copy = model.clone();
        let checkpoint_taken = imported.is_some();
        tokio::task::spawn_blocking(move || -> Result<()> {
            let free = plan::safe_workspace(&workspace_check, &app)?;
            let (required, with_checkpoint) =
                plan::model_space(&workspace_check.join("inference"), &model_copy);
            flow::require_space(
                Some(free),
                if checkpoint_taken {
                    with_checkpoint
                } else {
                    required
                },
            )
        })
        .await
        .map_err(|_| ApiError::new(503, "WORKSPACE_CHECK_FAILED", "工作区检查未完成"))??;
        if model.conversion_profile.is_some() {
            return self
                .install_anima_checkpoint(model, &target, imported, operation, cancel, permit)
                .await;
        }
        if sd_cpp_runtime::uses_shared_layout(&model.id) {
            let models_root = workspace.join("inference/models");
            plan::safe_directory(&models_root)?;
            self.native_stage(operation, 1);
            let _held = self.download_sd_cpp_model(&models_root, model, operation, cancel).await?;
            self.native_stage(operation, 2);
            stopped(cancel)?;
            self.native_stage(operation, 3);
            let document = json!({
                "schemaVersion": 1,
                "modelId": model.id,
                "revision": model.revision,
                "scope": "downloaded-files-sha256",
                "zeroPython": true,
                "readyForGeneration": true
            });
            let models_root_copy = models_root.clone();
            let target_copy = target.clone();
            let model_copy = model.clone();
            let token = cancel.clone();
            tokio::task::spawn_blocking(move || -> Result<()> {
                use std::io::Write;
                stopped(&token)?;
                if !sd_cpp_runtime::sd_cpp_model_files_present(&models_root_copy, &model_copy) {
                    return Err(ApiError::new(
                        409,
                        "MODEL_INCOMPLETE",
                        "原生权重未通过完整长度核对，请重试下载",
                    ));
                }
                plan::safe_directory(&target_copy)?;
                std::fs::create_dir_all(&target_copy)?;
                let mut temp = tempfile::NamedTempFile::new_in(&target_copy)?;
                temp.write_all(&serde_json::to_vec_pretty(&document)?)?;
                temp.as_file().sync_all()?;
                temp.persist(target_copy.join("huiyu-model.json"))
                    .map_err(|e| ApiError::from(e.error))?;
                Ok(())
            })
            .await
            .map_err(|_| ApiError::new(503, "MODEL_PUBLISH_FAILED", "模型发布未完成，请重试"))??;
            self.native_progress(
                operation,
                json!({"result":{"modelId":model.id,"path":target,"verified":true}}),
            );
            return Ok(());
        }
        let staged = workspace
            .join("inference/.staging")
            .join(format!("{}-{}", model.id, model.revision));
        let existed = target.exists();
        let root = if existed { &target } else { &staged };
        plan::safe_directory(root)?;
        self.native_stage(operation, 1);
        // Reuses matching files and downloads only missing components; a corrupt
        // user-owned file is a conflict, never silently replaced.
        let files = match resolved {
            Some(files) => files,
            None => image_models::resolve_files(self, model, root, hf_token, cancel).await?,
        };
        let mut pending: Vec<_> = files
            .into_iter()
            .filter(|file| imported.is_none_or(|local| local.artifact != file.path))
            .collect();
        let mut download_operation = operation.clone();
        let moss = moss_models::is_moss(model);
        if moss {
            // Resolve the author download first so login or source failures do not
            // start the multi-gigabyte encoder download.
            if let Some(index) = pending
                .iter()
                .position(|file| file.url.starts_with("https://civitai.com/"))
            {
                let checkpoint = pending.remove(index);
                self.download_native_files(
                    root,
                    std::slice::from_ref(&checkpoint),
                    operation,
                    cancel,
                )
                .await?;
            }
            let remaining: u64 = pending.iter().map(|file| file.bytes).sum();
            download_operation["reusedBytes"] = json!(
                model
                    .files
                    .iter()
                    .map(|file| file.bytes)
                    .sum::<u64>()
                    .saturating_sub(remaining)
            );
        }
        self.download_native_files_authorized(
            root,
            &pending,
            &download_operation,
            cancel,
            hf_token,
            !model.requires_access,
        )
        .await?;
        self.native_stage(operation, 2);
        if moss {
            self.convert_moss_checkpoint(root, model, operation, cancel, permit)
                .await?;
            self.native_progress(operation, json!({"phase":"validating","stage":"validating","message":"正在登记原生 MOSS 模型"}));
        }
        stopped(cancel)?;
        self.native_stage(operation, 3);
        let mut document = json!({"schemaVersion":1,"modelId":model.id,"revision":model.revision,
            "scope":"downloaded-files-sha256","readyForGeneration":false});
        if sd_cpp_runtime::is_sd_cpp_model(&model.id) {
            document["zeroPython"] = json!(true);
            document["readyForGeneration"] = json!(true);
        }
        if moss_models::text_is_int8(model) {
            document["mossTextPrecision"] = json!("int8");
        }
        let mut records = moss_models::receipts(model);
        records.push(("huiyu-model.json", document));
        let root = root.clone();
        let target_copy = target.clone();
        let token = cancel.clone();
        let video_id = image_models::is_video(&model.id).then(|| model.id.clone());
        tokio::task::spawn_blocking(move || -> Result<()> {
            use std::io::Write;
            plan::safe_directory(&root)?;
            stopped(&token)?;
            if let Some(id) = video_id
                && let Some(issue) = image_models::model_issue(&root, &id)
            {
                return Err(ApiError::new(409, "MODEL_INCOMPLETE", issue));
            }
            for (name, document) in records {
                let mut temp = tempfile::NamedTempFile::new_in(&root)?;
                temp.write_all(&serde_json::to_vec_pretty(&document)?)?;
                temp.as_file().sync_all()?;
                temp.persist(root.join(name))
                    .map_err(|e| ApiError::from(e.error))?;
            }
            if !existed {
                plan::safe_directory(target_copy.parent().unwrap())?;
                std::fs::create_dir_all(target_copy.parent().unwrap())?;
                if std::fs::symlink_metadata(&target_copy).is_ok() {
                    return Err(ApiError::new(
                        409,
                        "MODEL_CONFLICT",
                        "目标目录已出现，未覆盖；请检查后重试",
                    ));
                }
                stopped(&token)?;
                std::fs::rename(root, target_copy)?;
            }
            Ok(())
        })
        .await
        .map_err(|_| ApiError::new(503, "MODEL_PUBLISH_FAILED", "模型发布未完成，请重试"))??;
        self.native_progress(
            operation,
            json!({"result":{"modelId":model.id,"path":target,"verified":true}}),
        );
        Ok(())
    }

    pub(super) fn native_stage(&self, operation: &Value, index: usize) {
        if operation["kind"] != "prepare-native-engine" {
            self.stage(operation, index);
            return;
        }
        let (global, stage) = match operation["flowStep"].as_str() {
            Some("runtime") => (
                index,
                if index == 1 {
                    "downloading"
                } else {
                    "installing"
                },
            ),
            Some("model") => (
                index + 3,
                if index == 1 {
                    "downloading"
                } else {
                    "validating"
                },
            ),
            _ => (7, "activating"),
        };
        self.stage(operation, global);
        self.native_progress(operation, json!({"stage":stage,"phase":stage}));
    }

    pub(super) fn native_progress(&self, operation: &Value, mut update: Value) {
        if matches!(
            operation["kind"].as_str(),
            Some("prepare-native-engine" | "prepare-pixai")
        ) {
            if update.get("flowStep").is_none() {
                update["flowStep"] = operation["flowStep"].clone();
            }
            if let Some(bytes) = update["downloadedBytes"].as_u64() {
                update["downloadedBytes"] =
                    json!(bytes.saturating_add(operation["downloadOffset"].as_u64().unwrap_or(0)));
            }
        }
        let mut state = self.state.lock().unwrap();
        if let Some(value) = state
            .operation
            .as_mut()
            .filter(|value| value["id"] == operation["id"])
        {
            value
                .as_object_mut()
                .unwrap()
                .extend(update.as_object().unwrap().clone());
        }
        self.checkpoint_operation(
            &mut state,
            update.get("stage").is_some() || update.get("cancelAllowed").is_some(),
        );
    }
}
