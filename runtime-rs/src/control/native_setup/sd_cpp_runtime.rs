//! Control-room orchestration. Distribution owns release selection, verification and publication.
use super::*;
use crate::generation::native::adapters;
use crate::sd_cpp_distribution;
use std::fs::{self, File};
pub(super) use huiyu_runtime_distribution::sd_cpp_install::{
    SdCppVariant, accelerator, installed_for_variant, release,
    runtime_dir, select_variant, support_reasons,
};
use huiyu_runtime_distribution::sd_cpp_install::SdCppArchives;

pub(super) fn is_sd_cpp_model(model_id: &str) -> bool {
    adapters::is_sd_cpp_id(model_id) || adapters::prefers_sd_cpp(model_id)
}

pub(super) fn uses_shared_layout(model_id: &str) -> bool {
    adapters::is_sd_cpp_id(model_id)
}

pub(super) fn runtime_bundle(variant: &SdCppVariant) -> Arc<RuntimeBundle> {
    Arc::new(RuntimeBundle {
        runtime_id: variant.runtime_id.clone(),
        download_bytes: variant.download_bytes,
        required_free_bytes: variant.required_free_bytes,
        minimum_nvidia_driver: variant.minimum_nvidia_driver.clone(),
        minimum_windows_build: variant.minimum_windows_build,
        sources: variant.sources.clone(),
        files: variant.files.clone(),
    })
}

/// Construct managed `ModelBundle` entries for zero-Python `sd-cpp` / `wan-a14b-sd` models
/// directly from `adapter-models.json` so component hashes stay single-sourced.
pub(super) fn sd_cpp_model_bundles() -> Result<Vec<ModelBundle>> {
    let manifest = adapters::manifest();
    let models = manifest["models"]
        .as_object()
        .ok_or_else(|| ApiError::invalid("缺少原生适配模型清单"))?;
    let assets = manifest["keyframeAssets"]
        .as_object()
        .ok_or_else(|| ApiError::invalid("缺少原生权重资产清单"))?;
    let mut result = Vec::new();
    for (id, spec) in models {
        if !adapters::is_sd_cpp(spec) {
            continue;
        }
        let components = spec["components"]
            .as_object()
            .ok_or_else(|| ApiError::invalid(format!("原生模型 {id} 缺少组件声明")))?;
        let mut files = Vec::new();
        let mut required_bytes = 0u64;
        for asset_id in components.values() {
            let key = asset_id
                .as_str()
                .ok_or_else(|| ApiError::invalid(format!("原生模型 {id} 组件引用无效")))?;
            let asset = assets
                .get(key)
                .ok_or_else(|| ApiError::invalid(format!("缺少原生权重资产 {key}")))?;
            let file = Artifact::deserialize(asset)?;
            required_bytes = required_bytes.saturating_add(file.bytes);
            files.push(file);
        }
        validate_artifacts(&files)?;
        let bundle = ModelBundle {
            id: id.clone(),
            label: spec["label"]
                .as_str()
                .unwrap_or(id.as_str())
                .to_owned(),
            revision: spec["revision"]
                .as_str()
                .unwrap_or("pinned")
                .to_owned(),
            license: spec["license"].as_str().unwrap_or("Apache-2.0").to_owned(),
            license_url: spec["licenseUrl"]
                .as_str()
                .unwrap_or("https://github.com/leejet/stable-diffusion.cpp/blob/master/LICENSE")
                .to_owned(),
            source_url: spec["source"]
                .as_str()
                .unwrap_or("https://github.com/leejet/stable-diffusion.cpp")
                .to_owned(),
            required_bytes,
            files,
            requires_access: false,
            conversion_profile: None,
            checkpoint_filename: spec["checkpointFilename"].as_str().map(str::to_owned),
            requires_local_checkpoint: spec["requiresLocalCheckpoint"] == true,
        };
        if bundle.requires_local_checkpoint && local_checkpoint(&bundle).is_none() {
            return Err(ApiError::invalid(format!("原生模型 {id} 缺少有效的本机权重声明")));
        }
        result.push(bundle);
    }
    Ok(result)
}

pub(super) fn local_checkpoint(model: &ModelBundle) -> Option<&Artifact> {
    let filename = model.checkpoint_filename.as_deref()?;
    if !uses_shared_layout(&model.id) || Path::new(filename).file_name()?.to_str()? != filename {
        return None;
    }
    let path = format!("{}/{filename}", model.id);
    model.files.iter().find(|file| file.path == path)
}

fn asset_match<'a>(
    models_root: &Path,
    model: &ModelBundle,
    file: &'a Artifact,
) -> Option<(PathBuf, u64, &'a str)> {
    let root = model_asset_root(models_root, &model.id);
    adapters::sd_cpp_asset_match(&root, &model.id, &file.path, |len| file.expected_sha256(len))
}

pub(super) fn installed_asset(models_root: &Path, model: &ModelBundle, file: &Artifact) -> Option<PathBuf> {
    let (path, bytes, sha256) = asset_match(models_root, model, file)?;
    if !file.alternates.is_empty() {
        let mut lease = crate::onnx_runtime::FileLease::open(&path).ok()?;
        if lease.file.metadata().ok()?.len() != bytes {
            return None;
        }
        crate::fast_trust::verify_or_trust(&path, &mut lease.file, Some(sha256), &CancellationToken::new()).ok()?;
    }
    Some(path)
}

/// Check the component layout and verify the selected pin for assets with alternate releases.
pub(super) fn sd_cpp_model_files_present(models_root: &Path, model: &ModelBundle) -> bool {
    model.files.iter().all(|file| installed_asset(models_root, model, file).is_some())
}

/// Passive status requires the same immutable file identities checked by the installer.
/// A legacy model-level receipt alone cannot detect a same-size replaced component.
pub(super) fn first_run_proven(root: &Path, model: &ModelBundle) -> bool {
    !model.files.is_empty() && model.files.iter().all(|file| asset_match(root, model, file)
        .is_some_and(|(path, _, sha)| crate::fast_trust::has_file_receipt(&path, sha)))
}

pub(super) fn confirm_first_run_files(root: &Path, model: &ModelBundle, cancel: &CancellationToken) -> Result<()> {
    for file in &model.files {
        stopped(cancel)?;
        let (path, bytes, sha) = asset_match(root, model, file)
            .ok_or_else(|| ApiError::new(409,"MODEL_INCOMPLETE","模型组件不完整，未启用极速首启"))?;
        let mut lease = crate::onnx_runtime::FileLease::open(&path)?;
        if lease.file.metadata()?.len()!=bytes {
            return Err(ApiError::new(409,"MODEL_CHANGED","模型文件已变化，旧文件已保留"));
        }
        crate::fast_trust::verify_or_trust(&path,&mut lease.file,Some(sha),cancel)?;
    }
    Ok(())
}

pub(super) fn model_asset_root(models_root: &Path, id: &str) -> PathBuf {
    if uses_shared_layout(id) { models_root.to_owned() } else { models_root.join(id) }
}

/// Pure-Rust ZIP extraction + `serverFiles` SHA-256 verification + atomic swap install.
impl ControlService {
    pub(super) async fn prepare_sd_cpp_core(
        self: &Arc<Self>,
        variant: &SdCppVariant,
        plan: &Value,
        operation: &Value,
        cancel: &CancellationToken,
    ) -> Result<()> {
        let core = &plan["sdCppCore"];
        let base_installed = core["installed"] == true;
        if !base_installed {
            self.install_sd_cpp_runtime(variant, operation, cancel).await?;
        }
        if core["acceleration"]["installed"] == true {
            return Ok(());
        }
        let Some(extra) = accelerator(&self.config.app_root, &plan["hardware"], variant) else {
            return Ok(());
        };
        if core["acceleration"]["architecture"].as_str() != Some(&extra.architecture) {
            return Ok(());
        }
        stopped(cancel)?;
        let dir = runtime_dir(&self.config.ai_workspace_root)?;
        let runners = dir.parent().ok_or_else(|| ApiError::invalid("原生核心目录无效"))?;
        let target = extra.path(runners);
        plan::safe_directory(&target)?;
        let mut specs = vec![Artifact::plain(
            sd_cpp_distribution::ARCHIVE.into(),
            extra.url(),
            extra.archive_bytes,
            extra.archive_sha256.clone(),
        )];
        for dll in &extra.dlls {
            specs.push(Artifact::plain(
                format!("{}.br", dll.name),
                extra.companion_url(&dll.name),
                dll.archive_bytes,
                dll.archive_sha256.clone(),
            ));
        }
        let mut transfer = operation.clone();
        transfer["downloadOffset"] = json!(if base_installed { 0 } else { variant.download_bytes });
        self.native_progress(&transfer, json!({
            "stage":"downloading","phase":"downloading",
            "message":format!("正在准备 {} 单架构加速包", extra.architecture),
        }));
        self.download_native_files(&target, &specs, &transfer, cancel).await?;
        let artifact = extra.clone();
        let root = runners.to_owned();
        let installation_cancel = cancel.clone();
        tokio::task::spawn_blocking(move || artifact.install(&root, &installation_cancel))
            .await.map_err(|_| ApiError::new(503, "NATIVE_INSTALL_FAILED", "单架构加速包解压中断"))??;
        self.native_stage(operation, 3);
        self.native_progress(&transfer, json!({"message":format!("{} 加速包已就绪", extra.architecture)}));
        Ok(())
    }

    pub(super) async fn download_sd_cpp_model(
        &self,
        root: &Path,
        model: &ModelBundle,
        operation: &Value,
        cancel: &CancellationToken,
    ) -> Result<Vec<File>> {
        let mut pending = Vec::new();
        let mut reused = Vec::new();
        let local = local_checkpoint(model).filter(|_| model.requires_local_checkpoint);
        fs::create_dir_all(root)?;
        let real_root = root.canonicalize()?;
        for file in &model.files {
            let matched = asset_match(root, model, file);
            let required_locally = local.is_some_and(|checkpoint| checkpoint.path == file.path);
            // Existing alternate-capable assets use the local verifier. The
            // download URL and its primary pin stay paired for all downloads.
            if required_locally || matched.as_ref().is_some_and(|(path, _, _)| {
                !file.alternates.is_empty() || path != &real_root.join(&file.path)
            }) {
                let (path, bytes, sha256) = matched.ok_or_else(|| {
                    ApiError::invalid(format!("请导入完整的本机权重文件 {}", file.path))
                })?;
                let mut artifact = file.clone();
                artifact.path = path.strip_prefix(&real_root)
                    .map_err(|_| ApiError::invalid("本机模型组件超出模型根目录"))?
                    .to_string_lossy().replace('\\', "/");
                artifact.bytes = bytes;
                artifact.sha256 = sha256.to_owned();
                reused.push(artifact);
            } else {
                pending.push(file.clone());
            }
        }
        #[cfg(windows)]
        let held = self.hold_native_files(&real_root, &reused, cancel).await?;
        #[cfg(not(windows))]
        let held = {
            use crate::control::setup_verify::{self, ModelFile};
            let root = real_root.clone();
            let files = reused.clone();
            let cancel = cancel.clone();
            tokio::task::spawn_blocking(move || -> Result<Vec<File>> {
                let (send, _receive) = tokio::sync::mpsc::unbounded_channel();
                for file in files {
                    let spec = ModelFile { path: file.path, bytes: file.bytes, sha256: file.sha256 };
                    let verified = setup_verify::inspect(&root, &spec, "local-sd-cpp", &send, &cancel);
                    stopped(&cancel)?;
                    if verified["state"] != "sha256-match" {
                        return Err(ApiError::invalid(format!("本机权重 SHA-256 不符：{}", spec.path)));
                    }
                }
                Ok(Vec::new())
            }).await.map_err(|_| ApiError::invalid("本机权重校验未完成"))??
        };
        let mut operation = operation.clone();
        operation["reusedBytes"] = json!(reused.iter().map(|file| file.bytes).sum::<u64>());
        self.download_native_files(root, &pending, &operation, cancel).await?;
        Ok(held)
    }

    pub(super) async fn install_sd_cpp_runtime(
        self: &Arc<Self>,
        variant: &SdCppVariant,
        operation: &Value,
        cancel: &CancellationToken,
    ) -> Result<()> {
        let workspace = &self.config.ai_workspace_root;
        let models_root = workspace.join("inference/models");
        let cache = workspace
            .join("inference/.downloads")
            .join(&variant.runtime_id);
        plan::safe_directory(&cache)?;

        let archives = SdCppArchives::plan(variant, &models_root, cancel).await;
        let download_files = &archives.files;
        self.native_stage(operation, 1);
        self.download_native_files(&cache, download_files, operation, cancel)
            .await?;
        stopped(cancel)?;

        #[cfg(windows)]
        let held = self.hold_native_files(&cache, download_files, cancel).await?;
        #[cfg(not(windows))]
        let held: Vec<File> = download_files
            .iter()
            .map(|f| File::open(cache.join(&f.path)).map_err(ApiError::from))
            .collect::<Result<Vec<_>>>()?;

        self.native_stage(operation, 2);
        self.native_progress(
            operation,
            json!({"stage":"installing","phase":"installing","message":"正在解压并校验零 Python 原生核心…"}),
        );

        let target_dir = runtime_dir(workspace)?;
        let variant_owned = variant.clone();
        let cancel_extract = cancel.clone();
        let op_clone = operation.clone();
        let op_commit = operation.clone();
        let service = self.clone();
        let service_commit = self.clone();
        let extract_result = tokio::task::spawn_blocking(move || {
            archives.publish(held, &target_dir, &models_root, &variant_owned, &cancel_extract,
                |msg| {
                    service.native_progress(
                        &op_clone,
                        json!({"stage":"validating","message":msg}),
                    );
                },
                || {
                    // Close app cancellation right at the atomic swap commit boundary.
                    service_commit.native_progress(&op_commit, json!({"cancelAllowed":false}));
                },
            )
        })
        .await
        .map_err(|_| ApiError::new(503, "NATIVE_INSTALL_FAILED", "原生核心解压任务意外中断"))?;
        self.native_progress(operation, json!({"cancelAllowed":true}));
        extract_result?;

        // Do not reject cancellation after the runtime directory has already been committed.
        self.native_stage(operation, 3);
        self.native_progress(
            operation,
            json!({
                "result": {
                    "engine": "native",
                    "zeroPython": true,
                    "variant": variant.variant,
                    "backend": variant.backend,
                    "runtimeId": variant.runtime_id,
                    "directory": runtime_dir(workspace)?,
                }
            }),
        );
        Ok(())
    }
}
