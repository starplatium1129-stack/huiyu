//! Fixed author checkpoints use the existing, strict local Anima converter.
use super::super::{
    setup::RECOMMENDED_MODEL,
    setup_verify::{self, ModelFile},
};
use super::*;
use std::process::Stdio;

fn field<'a>(record: &'a Value, name: &str) -> Result<&'a str> {
    record[name]
        .as_str()
        .filter(|value| !value.is_empty())
        .ok_or_else(|| ApiError::invalid(format!("Anima 模型来源缺少 {name}")))
}

pub(super) fn bundle(base: &ModelBundle, source: &Value, profile: &str) -> Result<ModelBundle> {
    let model_id = field(source, "id")?;
    let manifest = setup_verify::model_manifest()?;
    let mut files = Vec::<Artifact>::new();
    for (id, path) in [
        (model_id, "checkpoint.safetensors"),
        ("qwen-encoder", "text_encoder.safetensors"),
        ("qwen-vae", "vae.safetensors"),
    ] {
        let value = setup_verify::model_source(id)?;
        let url = match value["sourceUrl"].as_str() {
            Some(url) => url.to_owned(),
            None => format!(
                "https://huggingface.co/{}/resolve/{}/{}",
                field(value, "repo")?,
                field(value, "revision")?,
                field(value, "remotePath")?
            ),
        };
        files.push(Artifact::plain(
            path.into(),
            url,
            value["bytes"]
                .as_u64()
                .ok_or_else(|| ApiError::invalid("Anima 模型来源缺少 bytes"))?,
            field(value, "sha256")?.into(),
        ));
    }
    files.extend(
        base.files
            .iter()
            .filter(|file| {
                file.path == "LICENSE.md"
                    || file.path == "transformer/config.json"
                    || file.path.starts_with("tokenizer/")
                    || file.path.starts_with("t5_tokenizer/")
            })
            .cloned(),
    );
    let download_bytes = files.iter().map(|file| file.bytes).sum::<u64>();
    Ok(ModelBundle {
        id: model_id.into(),
        label: format!(
            "{}{}",
            field(source, "label")?,
            if model_id == RECOMMENDED_MODEL {
                " · 推荐"
            } else {
                ""
            }
        ),
        revision: format!(
            "{}-{}-convert-v1",
            field(source, "revision")?,
            base.revision
        ),
        license: base.license.clone(),
        license_url: source["licenseUrl"]
            .as_str()
            .or(manifest["licenseUrl"].as_str())
            .ok_or_else(|| ApiError::invalid("缺少模型许可地址"))?
            .into(),
        source_url: source["modelCardUrl"]
            .as_str()
            .or(manifest["modelCardUrl"].as_str())
            .ok_or_else(|| ApiError::invalid("缺少模型来源地址"))?
            .into(),
        required_bytes: download_bytes.saturating_mul(2),
        files,
        requires_access: false,
        requires_local_checkpoint: source["requiresLocalCheckpoint"] == true,
        conversion_profile: Some(profile.into()),
        checkpoint_filename: Some(
            Path::new(field(source, "path")?)
                .file_name()
                .ok_or_else(|| ApiError::invalid("作者权重文件名无效"))?
                .to_string_lossy()
                .into_owned(),
        ),
    })
}

pub(super) fn input_root(target: &Path, model: &ModelBundle) -> PathBuf {
    if model.conversion_profile.is_none() {
        return target.to_owned();
    }
    target
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .join(".downloads/models")
        .join(format!("{}-{}", model.id, model.revision))
}

pub(super) fn parse_outputs(value: Value) -> Result<Vec<ModelFile>> {
    let files: Vec<ModelFile> = serde_json::from_value(value)?;
    if files.is_empty()
        || files.len() > 256
        || files.iter().any(|file| {
            file.path.is_empty()
                || Path::new(&file.path).is_absolute()
                || file.path.contains(['\\', ':'])
                || Path::new(&file.path)
                    .components()
                    .any(|part| !matches!(part, std::path::Component::Normal(_)))
                || file.bytes == 0
                || file.sha256.len() != 64
                || !file.sha256.bytes().all(|byte| byte.is_ascii_hexdigit())
        })
    {
        return Err(ApiError::invalid("转换模型的文件清单无效，请重新准备"));
    }
    Ok(files)
}

impl ControlService {
    pub(super) async fn install_anima_checkpoint(
        &self,
        model: &ModelBundle,
        target: &Path,
        imported_checkpoint: Option<&checkpoint_models::LocalCheckpoint>,
        operation: &Value,
        cancel: &CancellationToken,
        permit: &Arc<OwnedSemaphorePermit>,
    ) -> Result<()> {
        if std::fs::symlink_metadata(target).is_ok() {
            if !receipt_matches(target, model) {
                return Err(ApiError::new(
                    409,
                    "MODEL_CONFLICT",
                    "此模型目录已有文件，准备不会覆盖；已有完整原生模型可在高级设置中采用",
                ));
            }
            return Ok(());
        }
        let inputs = input_root(target, model);
        plan::safe_directory(&inputs)?;
        self.native_stage(operation, 1);
        let pending: Vec<_> = model
            .files
            .iter()
            .filter(|file| imported_checkpoint.is_none_or(|local| local.artifact != file.path))
            .cloned()
            .collect();
        let mut download_operation = operation.clone();
        if let Some(checkpoint) = checkpoint_models::conversion_checkpoint(model)
            .filter(|_| imported_checkpoint.is_some())
        {
            download_operation["reusedBytes"] = json!(checkpoint.bytes);
        }
        self.download_native_files(&inputs, &pending, &download_operation, cancel)
            .await?;
        // managed_file has already verified every downloaded or reused input.
        stopped(cancel)?;
        let held = self.hold_native_files(&inputs, &pending, cancel).await?;
        self.native_stage(operation, 2);
        self.native_progress(operation, json!({"phase":"converting","stage":"converting","currentFile":"",
            "message":format!("正在将 {} 转换为原生模型；仅使用 CPU，完成前不会启用", model.label)}));
        let staging = self.config.ai_workspace_root.join("inference/.staging");
        plan::safe_directory(&staging)?;
        std::fs::create_dir_all(&staging)?;
        // The process owner retains this directory if child termination is unconfirmed.
        let temporary = Arc::new(
            tempfile::Builder::new()
                .prefix("miaomiao-convert-")
                .tempdir_in(staging)?,
        );
        let output = temporary.path().join("model");
        // Keep the fixed, hashed 28-layer base config as an input. The explicit
        // 40-layer conversion profile validates every other field unchanged.
        let transformer_config = if model.conversion_profile.as_deref()
            == Some("anima-cosmos29b-v041")
        {
            let mut config: Value =
                serde_json::from_slice(&std::fs::read(inputs.join("transformer/config.json"))?)?;
            config["num_layers"] = json!(40);
            let path = temporary.path().join("transformer-config.json");
            std::fs::write(&path, serde_json::to_vec_pretty(&config)?)?;
            path
        } else {
            inputs.join("transformer/config.json")
        };
        let runtime = image_models::runtime_for(self, Some(&model.id))?;
        let settings = image_models::settings(self, &runtime, &model.id)?;
        let script = self
            .config
            .app_root
            .join("scripts/maintenance/convert-anima-checkpoint.py");
        let mut command = crate::native_python::command(&settings.python, &script);
        let checkpoint = imported_checkpoint
            .map(|local| local.path.clone())
            .unwrap_or_else(|| inputs.join("checkpoint.safetensors"));
        command
            .arg("--profile")
            .arg(model.conversion_profile.as_deref().unwrap())
            .arg("--checkpoint")
            .arg(checkpoint)
            .arg("--transformer-config")
            .arg(transformer_config)
            .arg("--text-encoder")
            .arg(inputs.join("text_encoder.safetensors"))
            .arg("--vae")
            .arg(inputs.join("vae.safetensors"))
            .arg("--qwen-tokenizer")
            .arg(inputs.join("tokenizer"))
            .arg("--t5-tokenizer")
            .arg(inputs.join("t5_tokenizer"))
            .arg("--output-dir")
            .arg(&output)
            .arg("--apply")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let value = self
            .run_setup_helper(
                &mut command,
                cancel,
                3600,
                permit.clone(),
                Some(Arc::new((
                    temporary.clone(),
                    held,
                    imported_checkpoint.and_then(|local| local.guard.clone()),
                ))),
                Some(operation),
            )
            .await?;
        if value["mode"] != "converted"
            || value["architectureVerified"] != true
            || value["weightsStrictlyMapped"] != true
            || value["profile"].as_str() != model.conversion_profile.as_deref()
            || !value["outputDir"].as_str().is_some_and(|path| {
                Path::new(path).canonicalize().is_ok_and(|actual| {
                    output
                        .canonicalize()
                        .is_ok_and(|expected| actual == expected)
                })
            })
        {
            return Err(ApiError::new(
                502,
                "NATIVE_CONVERSION_INCOMPLETE",
                "原生模型转换未完成，请查看准备日志",
            ));
        }
        parse_outputs(value["outputs"].clone())?;
        self.native_progress(
            operation,
            json!({"stage":"validating","phase":"verifying",
            "message":"模型转换已完成，正在保存模型记录"}),
        );
        stopped(cancel)?;
        std::fs::copy(inputs.join("LICENSE.md"), output.join("LICENSE.md")).map_err(|error| {
            ApiError::new(
                503,
                "NATIVE_MODEL_PUBLISH_FAILED",
                format!("转换已完成，但复制模型许可失败：{error}"),
            )
        })?;
        let receipt = json!({"schemaVersion":1,"modelId":model.id,"revision":model.revision,
            "scope":"verified-downloads-and-checkpoint-conversion","readyForGeneration":false,
            "sourceUrl":model.source_url,"conversionProfile":model.conversion_profile,"outputs":value["outputs"]});
        let bytes = serde_json::to_vec_pretty(&receipt)?;
        let target = target.to_owned();
        let published = target.clone();
        let token = cancel.clone();
        tokio::task::spawn_blocking(move || -> Result<()> {
            use std::io::Write;
            let _temporary = temporary;
            let mut file = std::fs::File::create(output.join("huiyu-model.json"))?;
            file.write_all(&bytes)?;
            file.sync_all()?;
            plan::safe_directory(target.parent().unwrap())?;
            std::fs::create_dir_all(target.parent().unwrap())?;
            if std::fs::symlink_metadata(&target).is_ok() {
                return Err(ApiError::new(
                    409,
                    "MODEL_CONFLICT",
                    "目标模型目录已出现，未覆盖；请重新检查",
                ));
            }
            stopped(&token)?;
            drop(file);
            std::fs::rename(output, target).map_err(|error| {
                ApiError::new(
                    503,
                    "NATIVE_MODEL_PUBLISH_FAILED",
                    format!("转换已完成，但发布模型目录失败：{error}；请检查磁盘和目录访问权限"),
                )
            })?;
            Ok(())
        })
        .await
        .map_err(|_| ApiError::new(503, "MODEL_PUBLISH_FAILED", "模型发布未完成，请重试"))??;
        self.native_stage(operation, 3);
        self.native_progress(
            operation,
            json!({"result":{"modelId":model.id,"path":published,"verified":true}}),
        );
        Ok(())
    }
}

pub(super) mod checkpoint_models {
    //! Reuse verified local checkpoints before downloading public components.
    use super::super::*;
    use crate::control::setup_verify::{self, ModelFile};

    pub(in super::super) struct LocalCheckpoint {
        pub(in super::super) artifact: String,
        pub(in super::super) path: PathBuf,
        pub(in super::super) guard: Option<Arc<std::fs::File>>,
    }

    pub(in super::super) fn conversion_checkpoint(model: &ModelBundle) -> Option<&Artifact> {
        model.conversion_profile.as_ref()?;
        model
            .files
            .iter()
            .find(|file| file.path == "checkpoint.safetensors")
    }

    pub(in super::super) fn workspace_checkpoint(workspace: &Path, model: &ModelBundle) -> Option<PathBuf> {
        if let Some(artifact) = sd_cpp_runtime::local_checkpoint(model) {
            return sd_cpp_runtime::installed_asset(&workspace.join("inference/models"), model, artifact);
        }
        if krea_int8(model) {
            let name = model.checkpoint_filename.as_deref()?;
            let artifact = model.files.first()?;
            return ["inference/.downloads", "ComfyUI/models/diffusion_models"].iter()
                .map(|folder| workspace.join(folder).join(name))
                .find(|p| std::fs::symlink_metadata(p).is_ok_and(|m| m.is_file() && m.len() == artifact.bytes));
        }
        let artifact = conversion_checkpoint(model)?;
        let spec = setup_verify::model_file(&model.id).ok()?;
        if spec.bytes != artifact.bytes || spec.sha256 != artifact.sha256 {
            return None;
        }
        let path = setup_verify::model_root(workspace, &model.id)
            .ok()?
            .join(&spec.path);
        std::fs::metadata(&path)
            .ok()
            .filter(|meta| meta.is_file() && meta.len() == spec.bytes)?;
        Some(path)
    }

    pub(in super::super) async fn stage_checkpoint(
        service: &ControlService,
        model: &ModelBundle,
        source: Option<&Path>,
        operation: &Value,
        cancel: &CancellationToken,
    ) -> Result<Option<LocalCheckpoint>> {
        let Some(filename) = model.checkpoint_filename.as_ref() else {
            return Ok(None);
        };
        if krea_int8(model) {
            let path = source.map(Path::to_owned).or_else(|| workspace_checkpoint(&service.config.ai_workspace_root, model))
                .ok_or_else(|| ApiError::invalid(&format!("请在作者发布页下载 {filename}，并选择本机文件。")))?;
            let artifact = model.files.first().ok_or_else(|| ApiError::invalid("缺少 Krea 权重规格"))?;
            stopped(cancel)?;
            if !path.is_absolute() || !std::fs::symlink_metadata(&path).is_ok_and(|m| m.is_file() && m.len() == artifact.bytes) {
                return Err(ApiError::invalid(&format!("请选择完整的本机作者文件 {filename}。")));
            }
            // The importer hashes the staged link and all shared components before
            // publishing them. Hashing the input here would reread the whole DiT.
            return Ok(Some(LocalCheckpoint { artifact: artifact.path.clone(), path, guard: None }));
        }
        let workspace = service.config.ai_workspace_root.join("inference");
        let target = workspace.join("models").join(&model.id);
        let native_checkpoint = sd_cpp_runtime::local_checkpoint(model);
        let root = if native_checkpoint.is_some() {
            if workspace_checkpoint(&service.config.ai_workspace_root, model).is_some() {
                return Ok(None);
            }
            workspace.join("models")
        } else if model.conversion_profile.is_some() {
            anima_models::input_root(&target, model)
        } else if target.exists() {
            target
        } else {
            workspace
                .join(".staging")
                .join(format!("{}-{}", model.id, model.revision))
        };
        let artifact = native_checkpoint.or_else(|| conversion_checkpoint(model))
            .or_else(|| {
                model.files.iter().find(|file| {
                    file.url
                        .starts_with("https://civitai.com/api/download/models/")
                })
            })
            .ok_or_else(|| ApiError::invalid("作者权重清单缺失"))?
            .clone();
        let destination = root.join(&artifact.path);
        if model.conversion_profile.is_some() {
            let reuse = source.map(Path::to_owned).or_else(|| {
                (!destination.exists())
                    .then(|| workspace_checkpoint(&service.config.ai_workspace_root, model))
                    .flatten()
            });
            if let Some(path) = reuse {
                service.native_progress(
                    operation,
                    json!({"message":"正在核对本机作者权重，校验通过后直接用于转换"}),
                );
                let checked = verify_conversion_input(service, path, &artifact, cancel).await;
                match checked {
                    Ok(value) => {
                        service.native_progress(operation, json!({"message":"已采用本机作者权重"}));
                        return Ok(Some(value));
                    }
                    Err(error) if source.is_some() || cancel.is_cancelled() => return Err(error),
                    Err(_) => {}
                }
            }
        }
        if destination.exists() {
            // Existing inputs are verified once by the normal model downloader.
            return Ok(None);
        }
        if source.is_none() && !model.requires_local_checkpoint {
            return Ok(None);
        }
        let source = source
            .filter(|path| path.is_absolute())
            .ok_or_else(|| {
                ApiError::invalid(&format!(
                    "请先登录作者发布页下载 {filename}，再填写本机文件路径；尚未下载其他模型组件"
                ))
            })?
            .to_owned();
        let filename = filename.clone();
        let cancel = cancel.clone();
        tokio::task::spawn_blocking(move || {
            copy_checkpoint(&source, destination, &artifact, &filename, &cancel).map(Some)
        })
        .await
        .map_err(|_| ApiError::new(503, "MODEL_IMPORT_FAILED", "本机作者权重读取未完成"))?
    }

    pub(in super::super) fn identify_checkpoint(
        source: &Path,
        prefer_zero_python: Option<bool>,
        models: &[Arc<ModelBundle>],
    ) -> Option<(String, String, &'static str)> {
        use std::io::Read;
        if !source.is_absolute() {
            return None;
        }
        let metadata = std::fs::metadata(source).ok()?;
        if !metadata.is_file() {
            return None;
        }
        let len = metadata.len();
        let mut candidates: Vec<(&ModelBundle, bool, String)> = Vec::new();
        for model in models {
            let Some(artifact) = sd_cpp_runtime::local_checkpoint(model)
                .or_else(|| conversion_checkpoint(model))
                .or_else(|| {
                    model
                        .files
                        .iter()
                        .find(|file| file.url.starts_with("https://civitai.com/api/download/models/"))
                })
            else {
                continue;
            };
            let Some(expected_sha) = artifact.expected_sha256(len) else {
                continue;
            };
            let zero_python = sd_cpp_runtime::is_sd_cpp_model(&model.id);
            candidates.push((model.as_ref(), zero_python, expected_sha.to_owned()));
        }
        if candidates.is_empty() {
            return None;
        }
        if let Some(prefer) = prefer_zero_python {
            let preferred: Vec<_> = candidates
                .iter()
                .filter(|(_, zero_python, _)| *zero_python == prefer)
                .cloned()
                .collect();
            if !preferred.is_empty() {
                candidates = preferred;
            }
        }
        if candidates.len() == 1 {
            let (model, _, _) = &candidates[0];
            return Some((model.id.clone(), model.label.clone(), "size"));
        }
        // Multiple registered models share this byte size; hash once to pick the exact model.
        let mut input = std::fs::File::open(source).ok()?;
        let mut digest = Sha256::new();
        let mut buffer = vec![0u8; 8 * 1024 * 1024];
        loop {
            let count = input.read(&mut buffer).ok()?;
            if count == 0 {
                break;
            }
            digest.update(&buffer[..count]);
        }
        let actual_sha = hex::encode(digest.finalize());
        candidates
            .into_iter()
            .find(|(_, _, expected_sha)| expected_sha.eq_ignore_ascii_case(&actual_sha))
            .map(|(model, _, _)| (model.id.clone(), model.label.clone(), "sha256"))
    }

    fn hint_matching_model(bytes: u64, sha256: Option<&str>) -> Option<String> {
        let manifest = crate::generation::native::adapters::manifest();
        let assets = manifest["keyframeAssets"].as_object()?;
        let models = manifest["models"].as_object()?;
        let mut matched: Vec<String> = Vec::new();
        for (asset_id, spec) in assets {
            let size_hit = spec["bytes"].as_u64() == Some(bytes)
                || spec["alternates"]
                    .as_array()
                    .is_some_and(|alts| alts.iter().any(|alt| alt["bytes"].as_u64() == Some(bytes)));
            if !size_hit {
                continue;
            }
            if let Some(actual_sha) = sha256 {
                let sha_hit = spec["sha256"].as_str().is_some_and(|s| s.eq_ignore_ascii_case(actual_sha))
                    || spec["alternates"].as_array().is_some_and(|alts| {
                        alts.iter().any(|alt| {
                            alt["sha256"].as_str().is_some_and(|s| s.eq_ignore_ascii_case(actual_sha))
                        })
                    });
                if !sha_hit {
                    continue;
                }
            }
            if let Some(label) = models.get(asset_id).and_then(|m| m["label"].as_str()) {
                matched.push(label.to_owned());
            }
        }
        if matched.len() == 1 {
            matched.pop()
        } else {
            None
        }
    }

    pub(in super::super) fn copy_checkpoint(
        source: &Path,
        destination: PathBuf,
        artifact: &Artifact,
        filename: &str,
        cancel: &CancellationToken,
    ) -> Result<LocalCheckpoint> {
        use std::io::{Read, Write};
        stopped(cancel)?;
        let mut input = std::fs::File::open(source)?;
        let metadata = input.metadata()?;
        let expected_bytes = metadata.len();
        let expected_sha256 = artifact
            .expected_sha256(expected_bytes)
            .filter(|_| metadata.is_file())
            .ok_or_else(|| {
                if metadata.is_file() {
                    if let Some(other_label) = hint_matching_model(expected_bytes, None) {
                        return ApiError::invalid(format!(
                            "文件大小不符：该文件匹配「{other_label}」，请先在右上角切换到该模型后再导入"
                        ));
                    }
                }
                ApiError::invalid(&format!(
                    "请选择作者原始完整文件 {filename}；文件大小不符，不支持量化或未下载完成的文件"
                ))
            })?;
        let parent = destination.parent().unwrap();
        plan::safe_directory(parent)?;
        std::fs::create_dir_all(parent)?;
        let mut temporary = tempfile::NamedTempFile::new_in(parent)?;
        let mut digest = Sha256::new();
        let mut buffer = vec![0u8; 8 * 1024 * 1024];
        let mut bytes = 0u64;
        loop {
            stopped(cancel)?;
            let count = input.read(&mut buffer)?;
            if count == 0 {
                break;
            }
            bytes += count as u64;
            if bytes > expected_bytes {
                return Err(ApiError::invalid("本机作者权重在读取时发生变化"));
            }
            digest.update(&buffer[..count]);
            temporary.write_all(&buffer[..count])?;
        }
        let actual_sha = hex::encode(digest.finalize());
        if bytes != expected_bytes || actual_sha != expected_sha256 {
            if let Some(other_label) = hint_matching_model(bytes, Some(&actual_sha)) {
                return Err(ApiError::invalid(format!(
                    "本机权重与当前所选模型不符：该文件实际匹配「{other_label}」，请先在右上角切换到该模型后再导入"
                )));
            }
            return Err(ApiError::invalid(
                "本机权重与作者 SHA-256 不符；原文件保留，未下载其他组件",
            ));
        }
        temporary.as_file().sync_all()?;
        stopped(cancel)?;
        temporary
            .persist_noclobber(&destination)
            .map_err(|error| ApiError::from(error.error))?;
        Ok(LocalCheckpoint {
            artifact: artifact.path.clone(),
            path: destination,
            guard: None,
        })
    }

    async fn verify_conversion_input(
        service: &ControlService,
        path: PathBuf,
        artifact: &Artifact,
        cancel: &CancellationToken,
    ) -> Result<LocalCheckpoint> {
        if !path.is_absolute() {
            return Err(ApiError::invalid("请选择本机作者原始权重的绝对路径"));
        }
        let artifact = artifact.clone();
        let cancel = cancel.clone();
        #[cfg(windows)]
        let checks = service.setup_archives.clone();
        #[cfg(not(windows))]
        let _ = service;
        tokio::task::spawn_blocking(move || {
            stopped(&cancel)?;
            let path = path.canonicalize()?;
            let root = path
                .parent()
                .ok_or_else(|| ApiError::invalid("无效的权重路径"))?;
            #[cfg(windows)]
            let (file, checked) = checks.hold(&path, root, &artifact.sha256)?;
            #[cfg(not(windows))]
            let (file, checked) = (std::fs::File::open(&path)?, false);
            let spec = ModelFile {
                path: path.file_name().unwrap().to_string_lossy().into_owned(),
                bytes: artifact.bytes,
                sha256: artifact.sha256.clone(),
            };
            let (send, _receive) = tokio::sync::mpsc::unbounded_channel();
            let meta = file.metadata()?;
            let valid = meta.is_file()
                && meta.len() == spec.bytes
                && (checked
                    || setup_verify::inspect(root, &spec, "local-checkpoint", &send, &cancel)["state"]
                        == "sha256-match");
            stopped(&cancel)?;
            if !valid {
                return Err(ApiError::invalid(
                    "本机权重与登记的大小或 SHA-256 不符，请选择作者提供的原始完整文件",
                ));
            }
            #[cfg(windows)]
            if !checked && let Ok(identity) = crate::file_identity::opened(&file) {
                checks.record(path.clone(), artifact.sha256, identity, &file);
            }
            Ok(LocalCheckpoint {
                artifact: artifact.path,
                path,
                guard: Some(Arc::new(file)),
            })
        })
        .await
        .map_err(|_| ApiError::new(503, "MODEL_IMPORT_FAILED", "本机作者权重读取未完成"))?
    }
}
