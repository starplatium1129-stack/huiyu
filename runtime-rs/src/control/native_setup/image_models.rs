//! Managed adapter bundles; gated credentials never enter persisted state.
use super::*;
use crate::generation::native::{Settings, adapters, local_python, managed_adapter_receipt,
    managed_adapter_runtime_id, resources};
use reqwest::header::{AUTHORIZATION, HeaderMap, HeaderValue};

pub(super) fn is_adapter_runtime(runtime: &RuntimeBundle) -> bool {
    runtime.runtime_id == managed_adapter_runtime_id()
}
pub(super) fn is_video(id: &str) -> bool {
    adapters::model(id).is_some_and(|spec| spec["media"] == "video")
}
pub(super) fn runtime_for(service: &ControlService, model: Option<&str>) -> Result<Arc<RuntimeBundle>> {
    runtime_for_workspace(&service.config.ai_workspace_root,
        &service.python_extension_root().join(crate::python_extension::WORKER), model)
}

pub(super) fn runtime_for_workspace(workspace: &Path, worker: &Path, model: Option<&str>) -> Result<Arc<RuntimeBundle>> {
    if model.and_then(adapters::model).is_none() {
        let legacy = runtime_bundle()?;
        let root = workspace.join("inference");
        if runtime_receipt_at(&root, worker, &legacy).is_some() {
            return Ok(legacy);
        }
        if managed_adapter_receipt(&root, worker).is_none() && plan::candidate_ready(&root, &legacy) {
            return Ok(legacy);
        }
    }
    static RUNTIME: LazyLock<Result<Arc<RuntimeBundle>>> = LazyLock::new(|| {
        let value: RuntimeBundle = serde_json::from_str(include_str!(
            "../../../../tools/inference/managed-adapter-runtime.windows-x64.json"
        ))?;
        validate_artifacts(&value.files)?;
        Ok(Arc::new(value))
    });
    RUNTIME
        .as_ref()
        .cloned()
        .map_err(|e| ApiError::new(e.status.as_u16(), &e.code, &e.message))
}
pub(super) fn manifest_hash(runtime: &RuntimeBundle) -> String {
    if is_adapter_runtime(runtime) {
        hex::encode(Sha256::digest(include_bytes!(
            "../../../../tools/inference/managed-adapter-runtime.windows-x64.json"
        )))
    } else {
        runtime_manifest_sha256().to_owned()
    }
}
pub(super) fn runtime_receipt(
    service: &ControlService,
    runtime: &RuntimeBundle,
) -> Option<(PathBuf, Value)> {
    let root = service.config.ai_workspace_root.join("inference");
    let worker = service.python_extension_root().join(crate::python_extension::WORKER);
    runtime_receipt_at(&root, &worker, runtime)
}

pub(super) fn runtime_receipt_at(root: &Path, worker: &Path, runtime: &RuntimeBundle) -> Option<(PathBuf, Value)> {
    if is_adapter_runtime(runtime) { return managed_adapter_receipt(root, worker); }
    let receipt = crate::generation::native::installed_runtime_for(
        &root.join(&runtime.runtime_id), worker, "requirements.txt")?;
    (receipt.1["managedRuntimeId"] == runtime.runtime_id
        && receipt.1["manifestSha256"] == manifest_hash(runtime))
    .then_some(receipt)
}

#[cfg(test)]
mod runtime_tests {
    use super::*;

    #[test]
    fn anima_defaults_to_unified_and_reuses_both_receipt_versions() {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path();
        let (settings, _) = Settings::discovered(workspace);
        let worker = &settings.worker;
        let model = Some("anima-base-v1.0");
        let unified = runtime_for_workspace(workspace, worker, model).unwrap();
        assert!(is_adapter_runtime(&unified));
        let root = workspace.join("inference");
        let install = |runtime: &RuntimeBundle, requirements: &str| {
            let runtime_root = root.join(&runtime.runtime_id);
            let python = runtime_root.join(crate::generation::native::python_relative());
            std::fs::create_dir_all(python.parent().unwrap()).unwrap();
            std::fs::write(&python, b"test fixture").unwrap();
            std::fs::write(runtime_root.join("venv/pyvenv.cfg"), b"test fixture").unwrap();
            let bytes = std::fs::read(worker.with_file_name(requirements)).unwrap();
            let receipt = runtime_root.join("runtime-config.json");
            std::fs::write(&receipt, json!({"schemaVersion":1,"engine":"native","root":runtime_root,
                "managedRuntimeId": runtime.runtime_id,"manifestSha256":manifest_hash(runtime),
                "python":python,"requirementsSha256":hex::encode(Sha256::digest(bytes)),
                "environment":{"cudaAvailable":true}}).to_string()).unwrap();
            (python, receipt)
        };

        let (python, receipt) = install(&unified, "requirements-adapters.txt");
        let (discovered, receipt_path) = Settings::discovered(workspace);
        assert_eq!(discovered.python, python);
        assert_eq!(discovered.adapter_python.as_ref(), Some(&python));
        assert_eq!(receipt_path.as_ref(), Some(&receipt));
        let selected = runtime_for_workspace(workspace, worker, model).unwrap();
        assert_eq!(selected.runtime_id, unified.runtime_id);
        assert_eq!(runtime_receipt_at(&root, worker, &selected).unwrap().0, receipt);

        let legacy = runtime_bundle().unwrap();
        let (legacy_python, legacy_receipt) = install(&legacy, "requirements.txt");
        let (discovered, receipt_path) = Settings::discovered(workspace);
        assert_eq!(discovered.python, legacy_python);
        assert_eq!(discovered.adapter_python, Some(python));
        assert_eq!(receipt_path, Some(legacy_receipt.clone()));
        let selected = runtime_for_workspace(workspace, worker, model).unwrap();
        assert_eq!(selected.runtime_id, legacy.runtime_id);
        assert_eq!(runtime_receipt_at(&root, worker, &selected).unwrap().0, legacy_receipt);
    }
}
pub(super) fn configured_python(configured: &Settings, id: &str) -> Option<PathBuf> {
    let adapter = adapters::model(id).is_some();
    let python = if adapter { configured.adapter_python.as_ref()? } else { &configured.python };
    let candidate = local_python::inspect(python)?;
    (if adapter { candidate.adapters } else { candidate.anima }).then_some(candidate.python)
}

pub(super) fn settings(service: &ControlService, runtime: &RuntimeBundle, id: &str) -> Result<Settings> {
    let configured = service.configured_inference()?;
    let python = configured_python(&configured, id).or_else(||
        runtime_receipt(service, runtime).and_then(|(_, receipt)| receipt["python"].as_str().map(PathBuf::from)))
        .ok_or_else(|| {
        ApiError::new(
            409,
            "NATIVE_RUNTIME_UNAVAILABLE",
            "所选模型的独立运行库尚未准备完成",
        )
    })?;
    let (mut settings, _) = Settings::discovered(&service.config.ai_workspace_root);
    settings.python = python;
    if adapters::model(id).is_some() {
        settings.worker = settings.worker.with_file_name("adapter_worker.py");
        settings.memory_policy = settings.adapter_memory_policy.clone();
    }
    Ok(settings)
}
pub(super) fn model_issue(root: &Path, id: &str) -> Option<String> {
    if adapters::model(id).is_some() {
        adapters::model_issue(root, id)
    } else {
        crate::generation::native::model_issue(root)
    }
}
pub(super) fn token_header(token: Option<&str>) -> Result<HeaderMap> {
    let mut headers = HeaderMap::new();
    if let Some(token) = token.filter(|s| !s.is_empty()) {
        if token.len() > 512
            || !token.starts_with("hf_")
            || !token
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_')
        {
            return Err(ApiError::invalid("请输入有效的 Hugging Face 只读访问令牌"));
        }
        let mut value = HeaderValue::from_str(&format!("Bearer {token}"))
            .map_err(|_| ApiError::invalid("访问令牌格式无效"))?;
        value.set_sensitive(true);
        headers.insert(AUTHORIZATION, value);
    }
    Ok(headers)
}
fn git_blob(bytes: &[u8]) -> String {
    let mut hash = sha1::Sha1::new();
    hash.update(format!("blob {}\0", bytes.len()).as_bytes());
    hash.update(bytes);
    hex::encode(hash.finalize())
}
fn pointer(file: &Artifact, sha: &str) -> bool {
    sha.len() == 64
        && sha.bytes().all(|b| b.is_ascii_hexdigit())
        && git_blob(
            format!(
                "version https://git-lfs.github.com/spec/v1\noid sha256:{sha}\nsize {}\n",
                file.bytes
            )
            .as_bytes(),
        ) == file.git_blob_id
}
pub(super) fn cached_artifacts(root: &Path, model: &ModelBundle) -> Vec<Artifact> {
    let cache = root
        .join(".downloads/model-identities")
        .join(&model.revision);
    let mut files = model.files.clone();
    for file in &mut files {
        if !file.lfs || !file.sha256.is_empty() {
            continue;
        }
        let Some(path) = resources::file(&cache, &file.git_blob_id, true) else {
            continue;
        };
        if !std::fs::metadata(&path).is_ok_and(|m| m.len() <= 1024) {
            continue;
        }
        let Ok(text) = std::fs::read_to_string(path) else {
            continue;
        };
        let sha = text
            .lines()
            .find_map(|line| line.strip_prefix("oid sha256:"))
            .unwrap_or("");
        if pointer(file, sha) {
            file.sha256 = sha.into();
        }
    }
    files
}

// Public gated listings conceal LFS hashes. Resolve only fixed-revision raw
// blobs after user authorization; Git object IDs bind both pointers and configs.
// The small local pointer cache supports offline continuation and activation.
pub(super) async fn resolve_files(
    service: &ControlService,
    model: &ModelBundle,
    root: &Path,
    token: Option<&str>,
    cancel: &CancellationToken,
) -> Result<Vec<Artifact>> {
    use futures_util::{StreamExt, stream};
    static HF_RESOLVE_CLIENT: std::sync::OnceLock<crate::http_client::DynamicClient> =
        std::sync::OnceLock::new();
    let client = if let Some(cached) = HF_RESOLVE_CLIENT.get() {
        cached.current()
    } else {
        let built = crate::http_client::DynamicClient::try_new(|b| {
            b.https_only(true)
                .connect_timeout(Duration::from_secs(15))
                .timeout(Duration::from_secs(60))
                .build()
        })
        .map_err(|_| ApiError::new(502, "DOWNLOAD_FAILED", "无法建立模型连接"))?;
        HF_RESOLVE_CLIENT.get_or_init(|| built).current()
    };
    let auth_headers = token_header(token)?;
    let has_token = token.is_some_and(|s| !s.is_empty());
    let cache = service
        .config
        .ai_workspace_root
        .join("inference/.downloads/model-identities")
        .join(&model.revision);
    plan::safe_directory(&cache)?;
    let cache_dir = &cache;
    let client_ref = &client;
    let auth_ref = &auth_headers;
    let mut resolved = stream::iter(model.files.iter().cloned().map(|mut file| async move {
        stopped(cancel)?;
        if !file.sha256.is_empty() {
            return Ok(file);
        }
        let cached = cache_dir.join(&file.git_blob_id);
        let local = if file.lfs {
            None
        } else {
            resources::file(root, &file.path, true)
        }
        .or_else(|| resources::file(cache_dir, &file.git_blob_id, true));
        let limit = if file.lfs {
            1024
        } else {
            file.bytes.min(32 * 1024 * 1024)
        };
        let mut bytes = if let Some(path) = local {
            if std::fs::metadata(&path).is_ok_and(|m| m.len() <= limit) {
                tokio::fs::read(path).await.ok()
            } else {
                None
            }
        } else {
            None
        };
        if bytes
            .as_ref()
            .is_none_or(|b| git_blob(b) != file.git_blob_id)
        {
            if !file.url.starts_with("https://huggingface.co/") {
                return Err(ApiError::invalid("模型来源不在固定 Hugging Face 清单内"));
            }
            let url = file.url.replacen("/resolve/", "/raw/", 1);
            let mut candidates = vec![url.clone()];
            if !has_token {
                candidates.extend(crate::download_transport::public_mirrors(&url));
                candidates = crate::download_transport::order_candidates(&url, candidates);
            }
            let request = async {
                let mut access_error = None;
                let mut network_error = None;
                for candidate in candidates {
                    let mut req = client_ref.get(&candidate);
                    if !auth_ref.is_empty() {
                        req = req.headers(auth_ref.clone());
                    }
                    let mut response = match req.send().await {
                        Ok(response) => response,
                        Err(_) => {
                            network_error = Some(ApiError::new(
                                502,
                                "DOWNLOAD_FAILED",
                                "模型授权或来源暂不可连接",
                            ));
                            continue;
                        }
                    };
                    if !response.status().is_success() {
                        let status = response.status().as_u16();
                        let access = ApiError::new(
                            403,
                            "MODEL_ACCESS_REQUIRED",
                            "无法读取所选模型。请在模型来源页面接受许可并取得访问权，再填写该仓库的只读 Hugging Face 令牌后重试",
                        );
                        if matches!(status, 401 | 403) && candidate == url {
                            return Err(access);
                        }
                        if matches!(status, 401 | 403) {
                            access_error = Some(access);
                        } else {
                            network_error = Some(ApiError::new(
                                502,
                                "DOWNLOAD_FAILED",
                                "模型清单读取失败，请检查网络连接",
                            ));
                        }
                        continue;
                    }
                    let mut data = Vec::new();
                    let mut failed_chunk = false;
                    loop {
                        match response.chunk().await {
                            Ok(Some(chunk)) => {
                                if data.len() + chunk.len() > limit as usize {
                                    return Err(ApiError::invalid("模型配置超过固定大小"));
                                }
                                data.extend_from_slice(&chunk);
                            }
                            Ok(None) => break,
                            Err(_) => {
                                network_error = Some(ApiError::new(
                                    502,
                                    "DOWNLOAD_FAILED",
                                    "模型清单读取中断",
                                ));
                                failed_chunk = true;
                                break;
                            }
                        }
                    }
                    if !failed_chunk {
                        return Ok(data);
                    }
                }
                Err(access_error.or(network_error).unwrap_or_else(|| {
                    ApiError::new(502, "DOWNLOAD_FAILED", "模型授权或来源暂不可连接")
                }))
            };
            bytes = Some(
                tokio::select! { _ = cancel.cancelled() => { stopped(cancel)?; unreachable!() }, result = request => result? },
            );
        }
        let data = bytes.unwrap();
        if git_blob(&data) != file.git_blob_id {
            return Err(ApiError::new(
                409,
                "MODEL_SOURCE_CHANGED",
                "模型组件与已确认的固定版本不一致",
            ));
        }
        if file.lfs {
            let text =
                std::str::from_utf8(&data).map_err(|_| ApiError::invalid("模型权重指针无效"))?;
            let sha = text
                .lines()
                .find_map(|line| line.strip_prefix("oid sha256:"))
                .unwrap_or("");
            if !pointer(&file, sha) {
                return Err(ApiError::invalid("模型权重指针大小或摘要无效"));
            }
            file.sha256 = sha.into();
        } else {
            if data.len() as u64 != file.bytes {
                return Err(ApiError::invalid("模型配置大小与固定清单不一致"));
            }
            file.sha256 = hex::encode(Sha256::digest(&data));
        }
        // Cache only a bounded model blob, never the access token or model weights.
        plan::safe_directory(cache_dir)?;
        tokio::fs::create_dir_all(cache_dir).await?;
        if !cached.exists() {
            use std::io::Write;
            let mut temp = tempfile::NamedTempFile::new_in(cache_dir)?;
            temp.write_all(&data)?;
            match temp.persist_noclobber(&cached) {
                Ok(_) => {}
                Err(e) if e.error.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(e) => return Err(ApiError::from(e.error)),
            }
        }
        Ok(file)
    }))
    .buffered(4);
    let mut files = Vec::with_capacity(model.files.len());
    while let Some(item) = resolved.next().await {
        files.push(item?);
    }
    Ok(files)
}

pub(super) mod image_resources {
    //! Fixed auxiliary bundles and LoRAs share the owned, resumable preparation job.
    use super::super::*;
    use crate::generation::native::{resources::ULTRASHARP_FILE, sd_cpp::upscale};
    use crate::onnx_runtime;

    fn needs_ort(id: &str) -> bool {
        matches!(id, "manga-line-extraction-onnx" | "clipseg-rd64-refined-onnx")
    }

    #[derive(Clone, Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Resource {
        id: String,
        label: String,
        family: String,
        description: String,
        license_url: String,
        source_url: String,
        directory: String,
        path: String,
        files: Vec<Artifact>,
    }
    fn entries() -> Result<Vec<Resource>> {
        let mut loras: Vec<Value> = super::super::super::setup_verify::model_manifest()?["files"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|value| value["kind"] == "lora")
            .cloned()
            .collect();
        for entry in &mut loras {
            entry["family"] = json!("anima");
        }
        let styles: Value = serde_json::from_str(include_str!(
            "../../../../tools/inference/managed-image-resources.json"
        ))?;
        loras.extend(styles["files"].as_array().unwrap().iter().cloned());
        let mut auxiliary: Value = serde_json::from_str(include_str!(
            "../../../../tools/inference/managed-auxiliary-models.json"
        ))?;
        let mut entries: Vec<Resource> = serde_json::from_value(auxiliary["resources"].take())?;
        for entry in loras {
            let path = entry["path"]
                .as_str()
                .and_then(|path| path.strip_prefix("loras/"))
                .ok_or_else(|| ApiError::invalid("原生 LoRA 清单路径无效"))?
                .to_owned();
            entries.push(Resource {
                id: entry["id"].as_str().unwrap().into(),
                label: entry["label"].as_str().unwrap().into(),
                family: entry["family"].as_str().unwrap().into(),
                directory: "loras".into(),
                path: path.clone(),
                description: if entry["family"] == "krea2" {
                    "适用于 Krea 2 的风格 LoRA。"
                } else {
                    "适用于对应 Anima 模型的角色 LoRA。"
                }
                .into(),
                license_url: entry["licenseUrl"].as_str().unwrap().into(),
                source_url: entry["sourceUrl"].as_str().unwrap().into(),
                files: vec![Artifact {
                    path,
                    url: entry["sourceUrl"].as_str().unwrap().into(),
                    bytes: entry["bytes"].as_u64().unwrap(),
                    sha256: entry["sha256"].as_str().unwrap().into(),
                    alternates: vec![],
                    kind: String::new(),
                    git_blob_id: String::new(),
                    lfs: false,
                }],
            });
        }
        for entry in &entries {
            validate_artifacts(&entry.files)?;
            if entry.id == "ultrasharp-4x"
                && !matches!(entry.files.as_slice(), [file] if is_ultrasharp(file))
            {
                return Err(ApiError::invalid("UltraSharp 准备清单与原生执行器要求的权重不一致"));
            }
            if entry.files.is_empty()
                || !["models", "loras"].contains(&entry.directory.as_str())
                || entry.files.iter().any(|file| {
                    file.path != entry.path && !file.path.starts_with(&format!("{}/", entry.path))
                })
            {
                return Err(ApiError::invalid("原生图像资源清单无效"));
            }
        }
        Ok(entries)
    }
    fn destination(
        entry: &Resource,
        managed: &Path,
        configured: &crate::generation::native::Settings,
    ) -> PathBuf {
        if entry.directory == "models" {
            configured.models_root.clone()
        } else {
            managed.join("loras")
        }
    }
    fn is_ultrasharp(file: &Artifact) -> bool {
        file.path == format!("upscale_models/{ULTRASHARP_FILE}")
            && file.bytes == upscale::ULTRASHARP_BYTES
            && file.sha256 == upscale::ULTRASHARP_SHA256
    }
    fn missing_bytes(root: &Path, files: &[Artifact]) -> u64 {
        files
            .iter()
            .filter(|file| {
                if is_ultrasharp(file) {
                    return upscale::verified_ultrasharp(root).is_none();
                }
                !crate::generation::native::resources::file(root, &file.path, true).is_some_and(
                    |path| std::fs::metadata(path).is_ok_and(|meta| meta.len() == file.bytes),
                )
            })
            .map(|file| file.bytes)
            .sum()
    }
    fn available_space(root: &Path, app: &Path) -> Result<u64> {
        if !root.is_absolute()
            || root
                .components()
                .any(|part| matches!(part, std::path::Component::ParentDir))
        {
            return Err(ApiError::invalid("请先保存有效的本地模型目录"));
        }
        plan::safe_directory(root)?;
        let ancestor = root
            .ancestors()
            .find(|path| path.exists())
            .ok_or_else(|| ApiError::invalid("资源磁盘不可用"))?;
        plan::safe_workspace(ancestor, app)
    }
    pub(in super::super) fn views(
        managed: &Path,
        configured: &crate::generation::native::Settings,
        app: &Path,
    ) -> Result<Vec<Value>> {
        let mut spaces = std::collections::BTreeMap::new();
        Ok(entries()?.iter().map(|entry| {
            let root = destination(entry, managed, configured);
            let (free, error) = spaces.entry(root.clone()).or_insert_with(|| match available_space(&root, app) {
                Ok(bytes) => (Some(bytes), String::new()), Err(error) => (None, error.message),
            });
            let missing = missing_bytes(&root, &entry.files);
            let ort = needs_ort(&entry.id) && !onnx_runtime::is_installed(&root);
            let runtime = onnx_runtime::manifest().ok().filter(|_| ort);
            let support = runtime.and_then(|runtime| ort_runtime::support_reason(
                cfg!(all(windows, target_arch = "x86_64")), ort_runtime::windows_build(), runtime.minimum_windows_build,
            ));
            json!({"id":entry.id,"label":entry.label,"family":entry.family,"description":entry.description,
                "directory":entry.directory,"root":root,"licenseUrl":entry.license_url,"sourceUrl":entry.source_url,
                "downloadBytes":missing + runtime.map_or(0, |r| r.download_bytes),
                "present":missing == 0 && !ort,
                "verifiedFiles":missing == 0 && !ort && entry.files.iter().all(|f|
                    crate::fast_trust::has_file_receipt(&root.join(&f.path),&f.sha256)),
                "ortPending":ort,
                "fileCount":entry.files.len(),"requiredBytes":missing.saturating_mul(2).saturating_add(32 * 1024 * 1024)
                    .saturating_add(runtime.map_or(0, |r| r.required_free_bytes)),
                "freeBytes":free,"prepareError":support.as_ref().unwrap_or(error),
                "path":root.join(if entry.id == "ultrasharp-4x" { &entry.files[0].path } else { &entry.path })})
        }).collect())
    }
    pub(in super::super) async fn download(
        Extension(service): Extension<Arc<ControlService>>,
        Json(body): Json<Request>,
    ) -> Result<Json<Value>> {
        check_request(&service, &body)?;
        // Credentials are not accepted or stored by this public-source operation.
        if body.hf_token.is_some() {
            return Err(ApiError::invalid(
                "此资源下载不接收账户令牌；需要登录的来源请自行下载后放入所示目录",
            ));
        }
        let entry = entries()?
            .into_iter()
            .find(|entry| Some(entry.id.as_str()) == body.model_id.as_deref())
            .ok_or_else(|| ApiError::invalid("请选择已登记的辅助模型或 LoRA"))?;
        let permit = service.setup_permit()?;
        let root = destination(
            &entry,
            &service.config.ai_workspace_root.join("inference"),
            &service.configured_inference()?,
        );
        if body.resource_root.as_ref() != Some(&root) {
            return Err(ApiError::new(
                409,
                "RESOURCE_ROOT_CHANGED",
                "资源目录已改变，请重新读取清单并确认",
            ));
        }
        let app = service.config.app_root.clone();
        let files = entry.files.clone();
        let target = root.clone();
        let uses_ort = needs_ort(&entry.id);
        let runtime = if uses_ort && !onnx_runtime::is_installed(&root) {
            let runtime = onnx_runtime::manifest()?;
            if let Some(reason) = ort_runtime::support_reason(cfg!(all(windows, target_arch = "x86_64")),
                ort_runtime::windows_build(), runtime.minimum_windows_build) {
                return Err(ApiError::new(409, "ORT_UNAVAILABLE", reason));
            }
            Some(runtime)
        } else {
            None
        };
        service
            .tasks
            .spawn_blocking(move || {
                let free = available_space(&target, &app)?;
                let required = missing_bytes(&target, &files)
                    .saturating_mul(2)
                    .saturating_add(32 * 1024 * 1024)
                    .saturating_add(runtime.map_or(0, |r| r.required_free_bytes));
                if free < required {
                    return Err(ApiError::new(
                        409,
                        "INSUFFICIENT_SPACE",
                        "资源下载和校验空间不足，请释放空间后重试",
                    ));
                }
                Ok::<_, ApiError>(())
            })
            .await
            .map_err(|_| ApiError::new(503, "WORKSPACE_CHECK_FAILED", "资源目录检查未完成"))??;
        let mut operation = service.begin_with_id(
            "download-native-resource",
            &["下载并校验资源", "资源已准备"],
            body.operation_id.as_deref(),
        )?;
        operation["workspacePath"] = json!(body.workspace_path);
        operation["planId"] = json!(body.plan_id);
        operation["modelId"] = json!(entry.id);
        operation["resourceRoot"] = json!(root);
        operation["downloadedBytes"] = json!(0);
        let model_bytes = entry.files.iter().map(|file| file.bytes).sum::<u64>();
        operation["totalBytes"] = json!(model_bytes + runtime.map_or(0, |r| r.download_bytes));
        operation["cancelAllowed"] = json!(true);
        service.publish_operation(operation.clone())?;
        let cancel = service.shutdown.child_token();
        *service.environment_cancel.lock().unwrap() = Some(cancel.clone());
        let returned = operation.clone();
        let owned = service.clone();
        service.tasks.spawn(async move {
            let _permit = permit;
            let work = async {
                owned.download_native_files(&root, &entry.files, &operation, &cancel).await?;
                if uses_ort && !onnx_runtime::is_installed(&root) {
                    if runtime.is_none() {
                        let ort = onnx_runtime::manifest()?;
                        if let Some(reason) = ort_runtime::support_reason(
                            cfg!(all(windows, target_arch = "x86_64")), ort_runtime::windows_build(),
                            ort.minimum_windows_build,
                        ) {
                            return Err(ApiError::new(409, "ORT_UNAVAILABLE", reason));
                        }
                        if available_space(&root, &owned.config.app_root)? < ort.required_free_bytes {
                            return Err(ApiError::new(409, "INSUFFICIENT_SPACE", "ONNX Runtime 安装空间不足"));
                        }
                        owned.native_progress(&operation, json!({"totalBytes":model_bytes + ort.download_bytes}));
                    }
                    let mut ort_operation = operation.clone();
                    ort_operation["reusedBytes"] = json!(model_bytes);
                    owned.install_ort_runtime(&root, &ort_operation, &cancel, false).await?;
                }
                owned.stage(&operation, 1);
                Ok(())
            };
            tokio::pin!(work);
            let result = match tokio::time::timeout(Duration::from_secs(4 * 3600), &mut work).await {
                Ok(value) => value,
                Err(_) => {
                    cancel.cancel();
                    let _ = work.await;
                    Err(ApiError::new(
                        504,
                        "NATIVE_SETUP_TIMEOUT",
                        "资源下载超时；已完成文件及续传内容保留",
                    ))
                }
            };
            owned.environment_cancel.lock().unwrap().take();
            owned.finish(&operation, result);
        });
        Ok(Json(json!({"ok":true,"operation":returned})))
    }
    #[cfg(test)]
    #[test]
    fn ultrasharp_resource_uses_pinned_weights_and_rejects_same_size_corruption() {
        let resource = entries().unwrap().into_iter().find(|entry| entry.id == "ultrasharp-4x").unwrap();
        let artifact = &resource.files[0];
        assert!(is_ultrasharp(artifact));
        assert!(artifact.url.ends_with("/4x-UltraSharp.pth"));
        let root = tempfile::tempdir().unwrap();
        let file = root.path().join(&artifact.path);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::File::create(file).unwrap().set_len(artifact.bytes).unwrap();
        assert_eq!(missing_bytes(root.path(), &resource.files), artifact.bytes);
    }
}
