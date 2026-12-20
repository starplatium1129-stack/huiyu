use super::*;

impl ControlService {
    pub(super) async fn start_native_preparation(self: &Arc<Self>, body: Request) -> Result<Value> {
        check_request(self, &body)?;
        let permit = self.setup_permit()?;
        let plan = self.native_setup_plan(body.model_id.as_deref()).await?;
        require_supported(&plan)?;
        let active = self.active_inference()?;
        if !body.model_id.as_deref().is_some_and(image_models::is_video)
            && active.engine != "native"
            && active
                .environment_overrides
                .iter()
                .any(|key| key == "engine")
        {
            return Err(ApiError::new(
                409,
                "CONFIG_ENV_OVERRIDE",
                "当前引擎由启动环境指定，请移除覆盖并重启绘遇后再准备原生引擎",
            ));
        }
        let (_, models) = bundles()?;
        let model = models
            .into_iter()
            .find(|model| Some(&model.id) == body.model_id.as_ref())
            .ok_or_else(|| ApiError::invalid("请选择已登记的完整原生模型包"))?;
        let sd_cpp_variant = if sd_cpp_runtime::is_sd_cpp_model(&model.id) {
            Some(sd_cpp_runtime::select_variant(&plan["hardware"])?)
        } else {
            None
        };
        let runtime = if let Some(variant) = sd_cpp_variant.as_ref() {
            sd_cpp_runtime::runtime_bundle(variant)
        } else {
            image_models::runtime_for(self, body.model_id.as_deref())?
        };
        let model_view = plan["models"]
            .as_array()
            .unwrap()
            .iter()
            .find(|value| value["id"] == model.id)
            .unwrap();
        let local_import = local_adapters::selected(model_view, body.local_video_import)?;
        let required = if plan["runtime"]["installed"] == true {
            0
        } else {
            plan["runtime"]["requiredBytes"].as_u64().unwrap()
        }
        .saturating_add(
            model_view[if body.checkpoint_path.is_some() {
                "requiredBytesWithCheckpoint"
            } else {
                "requiredBytes"
            }]
            .as_u64()
            .unwrap(),
        );
        require_space(plan["freeBytes"].as_u64(), required)?;
        let mut operation = self.begin_with_id(
            "prepare-native-engine",
            &[
                "检查设备与工作区",
                "下载运行库",
                "安装运行库",
                "运行库就绪",
                "准备模型文件",
                "登记模型组件",
                "模型就绪",
                "启用原生引擎",
                "准备完成",
            ],
            body.operation_id.as_deref(),
        )?;
        operation["workspacePath"] = json!(body.workspace_path);
        operation["planId"] = json!(body.plan_id);
        operation["modelId"] = json!(model.id);
        operation["flowStep"] = json!("runtime");
        operation["stage"] = json!("checking");
        operation["cancelAllowed"] = json!(true);
        operation["downloadedBytes"] = json!(0);
        let runtime_bytes = if plan["runtime"]["installed"] == true { 0 } else { plan["runtime"]["downloadBytes"].as_u64().unwrap_or(0) };
        let model_bytes = if model_view["installed"] == true { 0 } else { model_view["downloadBytes"].as_u64().unwrap_or(0) };
        operation["totalBytes"] = json!(runtime_bytes.saturating_add(model_bytes));
        self.publish_operation(operation.clone())?;
        let cancel = self.shutdown.child_token();
        *self.environment_cancel.lock().unwrap() = Some(cancel.clone());
        let service = self.clone();
        let returned = operation.clone();
        self.tasks.spawn(async move {
            let result = run_bounded_setup(
                &cancel,
                Duration::from_secs(8 * 3600),
                "NATIVE_SETUP_TIMEOUT",
                "准备超时，已停止；已完成文件保留，请检查后重试",
                service.prepare_native_chain(
                    body,
                    runtime,
                    sd_cpp_variant,
                    model,
                    plan,
                    local_import,
                    &operation,
                    &cancel,
                    &permit,
                ),
            )
            .await;
            let completed = result.is_ok();
            service.environment_cancel.lock().unwrap().take();
            service.finish(&operation, result);
            if completed {
                let restart_required = service
                    .inference_view()
                    .ok()
                    .and_then(|view| view["restartRequired"].as_bool())
                    .unwrap_or(true);
                let message = if restart_required {
                    "原生配置已保存，请按重启提示继续"
                } else {
                    "原生引擎已准备并启用，可直接进入画室创作"
                };
                service.native_progress(
                    &operation,
                    json!({"flowStep":"activate","message":message}),
                );
            }
        });
        Ok(json!({"ok":true,"operation":returned}))
    }

    async fn prepare_native_chain(
        self: &Arc<Self>,
        body: Request,
        runtime: Arc<RuntimeBundle>,
        sd_cpp_variant: Option<sd_cpp_runtime::SdCppVariant>,
        model: Arc<ModelBundle>,
        current: Value,
        local_import: Option<&local_adapters::VideoImport>,
        operation: &Value,
        cancel: &CancellationToken,
        permit: &Arc<OwnedSemaphorePermit>,
    ) -> Result<()> {
        stopped(cancel)?;
        let target = self
            .config
            .ai_workspace_root
            .join("inference/models")
            .join(&model.id);
        let installed = receipt_matches(&target, &model);
        let imported = if installed {
            None
        } else {
            checkpoint_models::stage_checkpoint(
                self,
                &model,
                body.checkpoint_path.as_deref(),
                operation,
                cancel,
            )
            .await?
        };
        let resolved = if model.requires_access && !installed {
            Some(
                image_models::resolve_files(
                    self,
                    &model,
                    &target,
                    body.hf_token.as_deref(),
                    cancel,
                )
                .await?,
            )
        } else {
            None
        };
        let runtime_bytes = if current["runtime"]["installed"] == true { 0 } else { current["runtime"]["downloadBytes"].as_u64().unwrap_or(0) };
        let mut runtime_operation = operation.clone();
        runtime_operation["flowStep"] = json!("runtime");
        runtime_operation["downloadOffset"] = json!(0);
        if current["runtime"]["installed"] != true {
            require_space(
                current["freeBytes"].as_u64(),
                current["runtime"]["requiredBytes"].as_u64().unwrap(),
            )?;
            if let Some(variant) = sd_cpp_variant.as_ref() {
                self.prepare_sd_cpp_core(variant, &current, &runtime_operation, cancel)
                    .await?;
            } else {
                self.install_native_runtime(&runtime, &runtime_operation, cancel, permit, None)
                    .await?;
            }
        }
        self.stage(operation, 3);
        self.native_progress(
            &runtime_operation,
            json!({"downloadedBytes":runtime_bytes,"message":"运行库已就绪"}),
        );
        stopped(cancel)?;
        let mut model_operation = operation.clone();
        model_operation["flowStep"] = json!("model");
        model_operation["downloadOffset"] = json!(runtime_bytes);
        self.native_progress(&model_operation, json!({"stage":"checking","phase":"checking","currentFile":"","message":"准备完整模型"}));
        if !installed {
            self.install_native_model(
                &model,
                &model_operation,
                cancel,
                permit,
                body.hf_token.as_deref(),
                imported.as_ref(),
                resolved,
                local_import,
            )
            .await?;
        }
        self.stage(operation, 6);
        let mut progress = json!({"message":"模型组件已就绪"});
        if !installed && local_import.is_none() {
            progress["downloadedBytes"] = json!(model.files.iter().map(|file| file.bytes).sum::<u64>());
        }
        self.native_progress(&model_operation, progress);
        stopped(cancel)?;
        let mut activation = operation.clone();
        activation["flowStep"] = json!("activate");
        self.native_stage(&activation, 0);
        if model.id == first_run::minimal_image_id() {
            let proof_model=model.clone();
            let models_root=self.config.ai_workspace_root.join("inference/models");
            let proof_cancel=cancel.clone();
            self.tasks.spawn_blocking(move ||
                sd_cpp_runtime::confirm_first_run_files(&models_root,&proof_model,&proof_cancel)
            ).await.map_err(|_|ApiError::new(503,"MODEL_CHECK_INTERRUPTED","首启底模组件校验中断"))??;
        }
        let saved = self
            .activate_native_settings(body, &activation, cancel, permit)
            .await?;
        let engine_key = if image_models::is_video(&model.id) {
            "videoEngine"
        } else {
            "engine"
        };
        if saved["configured"][engine_key] != "native" {
            return Err(ApiError::new(
                502,
                "NATIVE_ACTIVATION_INCOMPLETE",
                "原生引擎配置未确认，请重新检查",
            ));
        }
        self.stage(operation, 8);
        let paths = json!({"python":saved["configured"]["python"],"worker":saved["configured"]["worker"],
            "modelsRoot":saved["configured"]["modelsRoot"],"lorasRoot":saved["configured"]["lorasRoot"]});
        let mut progress = json!({"stage":"prepared","phase":"prepared", "currentFile":"",
            "result":{"engine":"native","modelId":model.id,
                "restartRequired":saved["restartRequired"],
                "active":{"engine":saved["active"]["engine"],"videoEngine":saved["active"]["videoEngine"]},
                "configured":{"engine":saved["configured"]["engine"],"videoEngine":saved["configured"]["videoEngine"]},
                "generationVerified":false}});
        if sd_cpp_variant.is_none() && crate::generation::native::adapters::model(&model.id).is_none() {
            progress["preparedPaths"] = paths;
        }
        self.native_progress(&activation, progress);
        Ok(())
    }
}

fn require_supported(plan: &Value) -> Result<()> {
    if plan["supported"] != true {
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
    Ok(())
}
pub(super) fn require_space(free: Option<u64>, required: u64) -> Result<()> {
    if free.is_none_or(|free| free < required) {
        return Err(ApiError::new(
            409,
            "ENOSPC",
            format!("当前工作区空间不足，至少需要 {required} 字节；请释放空间或另选磁盘后继续"),
        ));
    }
    Ok(())
}

pub(super) mod downloads {
    use super::super::super::setup_verify::ModelFile;
    use super::super::*;
    use futures_util::{StreamExt, stream::FuturesUnordered};

    const DOWNLOAD_CONCURRENCY: usize = 4;

    impl ControlService {
        pub(in super::super) async fn hold_native_files(
            &self,
            root: &Path,
            files: &[Artifact],
            cancel: &CancellationToken,
        ) -> Result<Vec<std::fs::File>> {
            #[cfg(windows)]
            {
                let checks = self.setup_archives.clone();
                let root = root.to_owned();
                let files = files.to_vec();
                let cancel = cancel.clone();
                tokio::task::spawn_blocking(move || {
                    let (send, _receive) = tokio::sync::mpsc::unbounded_channel();
                    files
                        .iter()
                        .map(|file| {
                            stopped(&cancel)?;
                            let path = root.join(&file.path);
                            let (mut handle, checked) = checks
                                .hold(&path, &root, &file.sha256)
                                .map_err(|_| native_file_changed())?;
                            if handle.metadata()?.len() != file.bytes {
                                return Err(native_file_changed());
                            }
                            if !file.alternates.is_empty() {
                                let verified = crate::fast_trust::verify_or_trust(&path, &mut handle, Some(&file.sha256), &cancel);
                                stopped(&cancel)?;
                                verified.map_err(|_| native_file_changed())?;
                            } else if !checked {
                                let spec = ModelFile {
                                    path: file.path.clone(),
                                    bytes: file.bytes,
                                    sha256: file.sha256.clone(),
                                };
                                let verified =
                                    setup_verify::inspect(&root, &spec, "native-setup", &send, &cancel);
                                stopped(&cancel)?;
                                if verified["state"] != "sha256-match" {
                                    return Err(native_file_changed());
                                }
                                let identity = crate::file_identity::opened(&handle)?;
                                checks.record(path, file.sha256.clone(), identity, &handle);
                            }
                            Ok(handle)
                        })
                        .collect()
                })
                .await
                .map_err(|_| native_file_changed())?
            }
            #[cfg(not(windows))]
            {
                let _ = (root, files, cancel);
                Ok(Vec::new())
            }
        }

        pub(in super::super) async fn download_native_files(
            &self,
            root: &Path,
            files: &[Artifact],
            operation: &Value,
            cancel: &CancellationToken,
        ) -> Result<()> {
            self.download_native_files_authorized(root, files, operation, cancel, None, true)
                .await
        }

        pub(in super::super) async fn download_native_files_authorized(
            &self,
            root: &Path,
            files: &[Artifact],
            operation: &Value,
            cancel: &CancellationToken,
            token: Option<&str>,
            allow_mirror: bool,
        ) -> Result<()> {
            stopped(cancel)?;
            plan::safe_directory(root)?;
            if files.is_empty() {
                return Ok(());
            }
            if token.is_some()
                && files
                    .iter()
                    .any(|file| !file.url.starts_with("https://huggingface.co/"))
            {
                return Err(ApiError::invalid("凭据只能用于固定 Hugging Face 模型来源"));
            }
            let client = crate::http_client::tune_proxy(reqwest::Client::builder())
                .https_only(true)
                .connect_timeout(Duration::from_secs(15))
                .default_headers(image_models::token_header(token)?)
                .build()
                .map_err(|_| {
                    ApiError::new(502, "DOWNLOAD_FAILED", "无法连接下载源，请检查网络后重试")
                })?;
            let batch_cancel = cancel.child_token();
            let (events, mut progress) = tokio::sync::mpsc::channel(64);
            let mut remaining = files.iter().cloned().enumerate();
            let mut work = FuturesUnordered::new();
            let start = |(index, file)| {
                download_file(
                    self.config.ai_workspace_root.clone(),
                    root.to_owned(),
                    index,
                    file,
                    client.clone(),
                    events.clone(),
                    batch_cancel.clone(),
                    allow_mirror && token.is_none(),
                    #[cfg(windows)]
                    self.setup_archives.clone(),
                )
            };
            for entry in remaining.by_ref().take(DOWNLOAD_CONCURRENCY) {
                work.push(start(entry));
            }
            let mut rows = vec![(0u64, false); files.len()];
            let reused = operation["reusedBytes"].as_u64().unwrap_or(0);
            loop {
                tokio::select! {
                    result = work.next() => match result {
                        None => return Ok(()),
                        Some(Ok(index)) => {
                            rows[index] = (files[index].bytes, true);
                            self.native_progress(operation, json!({"downloadedBytes": reused + rows.iter().map(|row| row.0).sum::<u64>()}));
                            if let Some(entry) = remaining.next() { work.push(start(entry)); }
                        }
                        Some(Err(error)) => {
                            // Drain every active writer before returning: cooperative cancellation
                            // flushes and retains resumable bytes and releases file ownership.
                            batch_cancel.cancel();
                            while work.next().await.is_some() {}
                            return Err(error);
                        }
                    },
                    Some((index, value)) = progress.recv() => {
                        if rows[index].1 { continue; }
                        let phase = value["phase"].as_str().unwrap_or_default();
                        if matches!(phase, "connecting" | "downloading" | "retrying") {
                            rows[index].0 = value["bytesRead"].as_u64().unwrap_or(0).min(files[index].bytes);
                        }
                        let label = match phase {
                            "connecting" => "连接下载源",
                            "downloading" => "下载中",
                            "retrying" => "重试下载",
                            _ => "校验中",
                        };
                        self.native_progress(operation, json!({
                            "phase":value["phase"],"currentFile":files[index].path,
                            "downloadedBytes":reused + rows.iter().map(|row| row.0).sum::<u64>(),
                            "message":value["message"].as_str().map(str::to_owned).unwrap_or_else(|| format!("{label}：{}", files[index].path))
                        }));
                    }
                }
            }
        }
    }

    #[cfg(windows)]
    fn native_file_changed() -> ApiError {
        ApiError::new(
            409,
            "NATIVE_INPUT_CHANGED",
            "准备文件在校验后发生变化或正被占用，请关闭占用程序后继续",
        )
    }

    async fn download_file(
        workspace: PathBuf,
        root: PathBuf,
        index: usize,
        file: Artifact,
        client: reqwest::Client,
        events: tokio::sync::mpsc::Sender<(usize, Value)>,
        cancel: CancellationToken,
        allow_mirror: bool,
        #[cfg(windows)] archive_checks: Arc<setup_download::VerifiedArchives>,
    ) -> Result<usize> {
        stopped(&cancel)?;
        let (send, mut receive) = tokio::sync::mpsc::channel(16);
        let download = setup_download::managed_file(
            workspace,
            root,
            ModelFile {
                path: file.path,
                bytes: file.bytes,
                sha256: file.sha256,
            },
            file.url,
            &client,
            &send,
            &cancel,
            allow_mirror,
            setup_download::check_space,
            #[cfg(windows)]
            archive_checks,
        );
        tokio::pin!(download);
        loop {
            tokio::select! {
                result = &mut download => return result.map(|_| index),
                Some(value) = receive.recv() => { let _ = events.try_send((index, value)); }
            }
        }
    }
}
