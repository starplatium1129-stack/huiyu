use super::*;

pub(super) fn safe_workspace(workspace: &Path, app: &Path) -> Result<u64> {
    if !workspace.is_absolute() {
        return Err(ApiError::new(
            409,
            "WORKSPACE_REQUIRED",
            "请先选择已存在的 AI 工作区目录",
        ));
    }
    let mut created = false;
    if !workspace.exists() {
        let Some(parent) = workspace.parent().filter(|p| p.is_dir()) else {
            return Err(ApiError::new(
                409,
                "WORKSPACE_REQUIRED",
                "请先选择已存在的 AI 工作区目录",
            ));
        };
        safe_directory(parent)?;
        let parent_real = parent.canonicalize()?;
        if app
            .canonicalize()
            .is_ok_and(|root| parent_real.starts_with(root))
        {
            return Err(ApiError::new(
                409,
                "PROTECTED_ROOT",
                "请选择程序安装目录以外的 AI 工作区",
            ));
        }
        std::fs::create_dir(workspace).map_err(|e| {
            ApiError::new(
                409,
                "AI_DIRECTORY_UNAVAILABLE",
                format!("无法创建默认 AI 工作区目录：{e}"),
            )
        })?;
        created = true;
    } else if !workspace.is_dir() {
        return Err(ApiError::new(
            409,
            "WORKSPACE_REQUIRED",
            "请先选择已存在的 AI 工作区目录",
        ));
    }
    let real = workspace.canonicalize()?;
    if app.canonicalize().is_ok_and(|root| real.starts_with(root)) {
        if created {
            let _ = std::fs::remove_dir(workspace);
        }
        return Err(ApiError::new(
            409,
            "PROTECTED_ROOT",
            "请选择程序安装目录以外的 AI 工作区",
        ));
    }
    if let Err(err) = safe_directory(workspace) {
        if created {
            let _ = std::fs::remove_dir(workspace);
        }
        return Err(err);
    }
    crate::resources::available_space(workspace).map_err(|e| {
        if created {
            let _ = std::fs::remove_dir(workspace);
        }
        ApiError::new(409, &e.code, "无法检查磁盘空间，请选择本机可写磁盘")
    })
}
pub(super) fn safe_directory(path: &Path) -> Result<()> {
    let mut current = PathBuf::new();
    for part in path.components() {
        current.push(part);
        // A Windows prefix alone (for example \\?\D:) is not a filesystem
        // entry. Inspect it only after RootDir forms the complete volume root.
        if matches!(part, std::path::Component::Prefix(_)) {
            continue;
        }
        let meta = match std::fs::symlink_metadata(&current) {
            Ok(meta) => meta,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => {
                eprintln!("native setup directory {}: {e}", current.display());
                return Err(ApiError::new(
                    409,
                    "AI_DIRECTORY_UNAVAILABLE",
                    format!(
                        "无法检查 AI 资源目录 {}：{e}；请核对目录和访问权限后重试",
                        current.display()
                    ),
                ));
            }
        };
        let mut linked = meta.file_type().is_symlink();
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            linked |= meta.file_attributes() & 0x400 != 0;
        }
        if linked || !meta.is_dir() {
            return Err(ApiError::new(
                409,
                "UNSAFE_PATH",
                "AI 资源目录包含链接或非目录项，请选择本机普通目录",
            ));
        }
    }
    Ok(())
}
pub(super) fn support(hardware: &Value, runtime: &RuntimeBundle) -> Vec<String> {
    // Managed image setup uses budgeted block/leaf offload. Capacity is a
    // workload recommendation, not proof that a CUDA device cannot run it.
    runtime_support(hardware, runtime, 0, "")
}
fn capacity_warnings(hardware: &Value) -> Vec<String> {
    let mut warnings = vec!["默认按空闲显存分层加载。内存不足时，可先使用较小画幅。".into()];
    if hardware["ramBytes"]
        .as_u64()
        .is_none_or(|bytes| bytes < 32 * 1024 * 1024 * 1024)
    {
        warnings.push(
            "建议 32 GiB 系统内存；较小内存可继续准备，加载、转换或生成可能更慢或内存不足。".into(),
        );
    }
    warnings
}
pub(super) fn runtime_support(
    hardware: &Value,
    runtime: &RuntimeBundle,
    vram_gib: u64,
    vram_label: &str,
) -> Vec<String> {
    let mut reasons = Vec::new();
    if !cfg!(all(windows, target_arch = "x86_64")) {
        reasons.push("应用管理运行库目前支持 Windows x64；ARM、Linux、macOS 未提供此运行包".into());
    }
    if hardware["windowsBuild"]
        .as_u64()
        .is_none_or(|build| build < runtime.minimum_windows_build)
    {
        reasons.push(
            "此运行库需要 Windows 10 22H2（19045）或 Windows 11；请更新 Windows 后再准备".into(),
        );
    }
    let devices = hardware["devices"].as_array().cloned().unwrap_or_default();
    if devices.len() > 1
        || ["CUDA_VISIBLE_DEVICES", "CUDA_DEVICE_ORDER"]
            .iter()
            .any(|key| std::env::var(key).is_ok_and(|value| !value.is_empty()))
    {
        reasons.push("此首次准备流程目前要求单张 NVIDIA 显卡且没有 CUDA 设备覆盖；多卡或自定义 CUDA 映射请使用高级运行库配置".into());
    }
    if let Some(device) = devices.first() {
        let driver = device["driverVersion"]
            .as_str()
            .unwrap_or("")
            .split('.')
            .filter_map(|s| s.parse::<u32>().ok())
            .collect::<Vec<_>>();
        let minimum = runtime
            .minimum_nvidia_driver
            .split('.')
            .filter_map(|s| s.parse::<u32>().ok())
            .collect::<Vec<_>>();
        let driver_ok = driver.len() >= 2 && driver[..2] >= minimum[..2];
        let capability = device["computeCapability"]
            .as_str()
            .and_then(|s| s.parse::<f64>().ok());
        if !driver_ok {
            reasons.push(format!(
                "检测到 NVIDIA 驱动 {}，此运行包需要 {} 或更新，请更新驱动",
                device["driverVersion"].as_str().unwrap_or("未知"),
                runtime.minimum_nvidia_driver
            ));
        }
        if !capability.is_some_and(|n| (8.0..=12.0).contains(&n)) {
            reasons.push(format!("检测到 CUDA 计算能力 {}，此运行包支持 Ampere 至 Blackwell（8.0–12.0）；无法读取时请检查 NVIDIA 驱动", device["computeCapability"].as_str().unwrap_or("未知")));
        }
        if vram_gib > 0
            && !device["vramBytes"]
                .as_u64()
                .is_some_and(|bytes| bytes >= vram_gib * 1024 * 1024 * 1024 - 256 * 1024 * 1024)
        {
            reasons.push(format!("此功能需要{vram_label}；请核对检测到的显存容量"));
        }
    }
    let other_names = hardware["otherDevices"]
        .as_array()
        .map(|devices| {
            devices
                .iter()
                .filter_map(|device| device["name"].as_str())
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    if devices.is_empty()
        && !other_names.is_empty()
        && !other_names
            .iter()
            .any(|name| name.to_ascii_lowercase().contains("nvidia"))
    {
        reasons.push(format!("已检测到 {}。此一键安装包面向 NVIDIA CUDA。AMD ROCm 和 Intel XPU 可在高级设置中选择已配置的 Anima Python 环境",other_names.join("、")));
    } else if devices.is_empty() {
        reasons.push("未能通过 nvidia-smi 读取 NVIDIA 设备；请检查驱动和 nvidia-smi 是否可用，再刷新。此状态不代表显卡性能不足".into());
    }
    reasons
}
fn sd_cpp_core_status(
    workspace: &Path,
    hardware: &Value,
    variant: &sd_cpp_runtime::SdCppVariant,
) -> Result<Value> {
    let installed = sd_cpp_runtime::installed_for_variant(workspace, variant);
    let outdated = !installed && sd_cpp_runtime::runtime_dir(workspace).ok().is_some_and(|dir|
        dir.join("sd-server.exe").is_file() || dir.join("sd-cli.exe").is_file());
    let reasons = sd_cpp_runtime::support_reasons(hardware, variant);
    let shared_cuda_reusable = !installed
        && variant.variant == "cuda12"
        && crate::native_runners::resolve_shared_cuda(
            &workspace.join("inference/models"),
            &CancellationToken::new(),
        )
        .is_some_and(|cuda| !cuda.legacy_sdcpp);
    let cuda_archive_bytes = if shared_cuda_reusable {
        crate::native_runners::cuda_runtime_manifest()
            .ok()
            .map_or(0, |m| m.download_bytes)
    } else {
        0
    };
    let effective_download = if installed {
        0
    } else {
        variant.download_bytes.saturating_sub(cuda_archive_bytes)
    };
    let required = if installed {
        0
    } else {
        let cache = workspace.join("inference/.downloads").join(&variant.runtime_id);
        variant
            .required_free_bytes
            .saturating_sub(cuda_archive_bytes)
            .saturating_sub(retained(&cache, &variant.files))
    };
    let mut status = json!({
        "installed":installed,"outdated":outdated,"supported":reasons.is_empty(),
        "release":sd_cpp_runtime::release()?,"label":variant.label,
        "backend":if variant.backend.starts_with("cuda") { "cuda" } else { "vulkan" },
        "downloadBytes":effective_download,
        "requiredBytes":required,"sources":variant.sources,
    });
    if !reasons.is_empty() {
        status["reason"] = json!(reasons.join("；"));
    }
    Ok(status)
}

impl ControlService {
    pub(super) async fn native_setup_plan(
        self: &Arc<Self>,
        selected: Option<&str>,
    ) -> Result<Value> {
        let (_, models) = bundles()?;
        let selected = selected.unwrap_or(&models[0].id).to_owned();
        if !models.iter().any(|model| model.id == selected) {
            return Err(ApiError::invalid("请选择已登记的原生模型"));
        }
        let sd_cpp_selected = sd_cpp_runtime::is_sd_cpp_model(&selected);
        let hardware = hardware::local_hardware().await;
        let recommended_variant = sd_cpp_runtime::select_variant(&hardware)?;
        let service = self.clone();
        // Keep local metadata reads off the async request worker.
        // Tracking also keeps shutdown waiting if the requesting page disconnects.
        self.tasks.spawn_blocking(move || {
            use crate::generation::native::adapters;
            let mut sd_cpp_core = sd_cpp_core_status(&service.config.ai_workspace_root, &hardware, &recommended_variant)?;
            if sd_cpp_core["supported"] == true
                && let Some(extra) = sd_cpp_runtime::accelerator(&service.config.app_root, &hardware, &recommended_variant)
            {
                let dir = sd_cpp_runtime::runtime_dir(&service.config.ai_workspace_root)?;
                let installed = dir.parent().is_some_and(|runners|
                    extra.installed(runners, &CancellationToken::new()));
                let download = if installed { 0 } else { extra.archive_bytes };
                sd_cpp_core["acceleration"] = json!({
                    "architecture":extra.architecture,"installed":installed,"downloadBytes":download,
                });
                sd_cpp_core["downloadBytes"] = json!(sd_cpp_core["downloadBytes"].as_u64().unwrap_or_default() + download);
                let required = if installed { 0 } else { extra.bytes + download };
                sd_cpp_core["requiredBytes"] = json!(sd_cpp_core["requiredBytes"].as_u64().unwrap_or_default() + required);
            }
            let sd_cpp_variant = sd_cpp_selected.then_some(&recommended_variant);
            let dedicated = adapters::dedicated_runtime(&selected);
            let extension = crate::python_extension::inspect(
                &service.config.app_root, &service.config.ai_workspace_root,
            );
            let python_extension = &extension.view;
            let runtime = if sd_cpp_selected {
                None
            } else {
                Some(image_models::runtime_for_workspace(
                    &service.config.ai_workspace_root, &extension.worker, Some(&selected),
                )?)
            };
            let extension_missing = !sd_cpp_selected
                && python_extension.as_ref().is_some_and(|extension| extension["state"] != "ready");
            let mut reasons = if let Some(variant) = sd_cpp_variant {
                sd_cpp_runtime::support_reasons(&hardware, variant)
            } else if dedicated {
                Vec::new()
            } else {
                support(&hardware, runtime.as_ref().expect("python runtime"))
            };
            if extension_missing {
                reasons.insert(0, crate::python_extension::GUIDANCE.into());
            }
            let space = safe_workspace(&service.config.ai_workspace_root, &service.config.app_root);
            let free = match space {
                Ok(bytes) => Some(bytes),
                Err(e) => {
                    reasons.push(e.message);
                    None
                }
            };
            let root = service.config.ai_workspace_root.join("inference");
            let configured = service.configured_inference_with(Some(&extension))?;
            let local_python = if sd_cpp_selected || dedicated { None } else {
                image_models::configured_python(&configured, &selected)
            };
            let receipt = runtime
                .as_ref()
                .and_then(|rt| image_models::runtime_receipt_at(&root, &extension.worker, rt));
            let using_local_python = local_python.as_deref().is_some_and(|path|
                receipt.as_ref().and_then(|(_, value)| value["python"].as_str()).map(Path::new) != Some(path));
            let runtime_python = if sd_cpp_selected {
                PathBuf::new()
            } else if dedicated {
                adapters::longcat_python(&root.join("models"))
            } else {
                let rt = runtime.as_ref().expect("python runtime");
                local_python.clone().or_else(|| receipt.as_ref().and_then(|(_, value)| value["python"].as_str()).map(PathBuf::from))
                    .unwrap_or_else(|| root.join(&rt.runtime_id).join(crate::generation::native::python_relative()))
            };
            let runtime_root = if sd_cpp_selected {
                sd_cpp_runtime::runtime_dir(&service.config.ai_workspace_root)?
            } else if dedicated {
                adapters::longcat_environment_root(&runtime_python).to_path_buf()
            } else {
                let rt = runtime.as_ref().expect("python runtime");
                local_python.as_deref().and_then(Path::parent).map(Path::to_path_buf)
                    .or_else(|| receipt.as_ref().and_then(|(path, _)| path.parent()).map(Path::to_path_buf))
                    .unwrap_or_else(|| root.join(&rt.runtime_id))
            };
            let active = service.active_inference()?;
            let video = image_models::is_video(&selected);
            let active_engine = if video { active.video_engine() } else { &active.engine };
            let configured_engine = if video { configured.video_engine() } else { &configured.engine };
            let selected_python = if adapters::model(&selected).is_some() {
                configured.adapter_python.clone()
            } else {
                Some(configured.python.clone())
            };
            let workspace_matches = (sd_cpp_selected || dedicated || selected_python.as_ref() == Some(&runtime_python)) && configured.models_root == root.join("models")
                && service.saved.read().unwrap()["inferenceWorkspacePath"]
                    .as_str()
                    .is_none_or(|path| Path::new(path) == service.config.ai_workspace_root);
            let runtime_ready = if extension_missing {
                false
            } else if sd_cpp_selected {
                sd_cpp_core["installed"] == true
            } else if dedicated {
                match adapters::longcat_environment(&runtime_python) {
                    Ok(()) => true,
                    Err(e) => { reasons.push(e.message); false }
                }
            } else { receipt.is_some() || local_python.is_some() };
            let recovery_ready = !sd_cpp_selected && !dedicated && !runtime_ready && !extension_missing
                && runtime.as_ref().is_some_and(|rt| candidate_ready(&root, rt));
            let required = if runtime_ready || dedicated || extension_missing { 0 } else if sd_cpp_selected {
                sd_cpp_core["requiredBytes"].as_u64().unwrap_or(0)
            } else if recovery_ready {
                64 * 1024 * 1024
            } else {
                let rt = runtime.as_ref().expect("python runtime");
                rt.required_free_bytes
                    .saturating_sub(retained(
                        &root.join(".downloads").join(&rt.runtime_id),
                        &rt.files,
                    ))
            };
            let model_views: Vec<_> = models.iter().map(|model| {
                let model_root = root.join("models").join(&model.id);
                let is_sd_cpp = sd_cpp_runtime::is_sd_cpp_model(&model.id);
                let source = installation_source(&model_root, model);
                let installed = source.is_some();
                let local_import = if !installed && !is_sd_cpp && (reasons.is_empty() || runtime_ready) {
                    local_adapters::available(&service.config.ai_workspace_root, &model.id)
                } else { None };
                let local_checkpoint = !installed && checkpoint_models::workspace_checkpoint(&service.config.ai_workspace_root, model).is_some();
                let (required, required_with_checkpoint) = if installed { (0, 0) } else if let Some(import) = local_import {
                    (import.required_bytes, import.required_bytes)
                } else { model_space(&root, model) };
                let download_bytes = if installed || krea_int8(model) { 0 } else if is_sd_cpp {
                    let models_dir = root.join("models");
                    let local = sd_cpp_runtime::local_checkpoint(model).filter(|_| model.requires_local_checkpoint);
                    model.files.iter()
                        .filter(|file| local.is_none_or(|checkpoint| checkpoint.path != file.path))
                        .filter(|file| sd_cpp_runtime::installed_asset(&models_dir, model, file).is_none())
                        .map(|file| file.bytes)
                        .sum::<u64>()
                } else {
                    local_import.map_or_else(|| model.files.iter().map(|file| file.bytes).sum::<u64>(), |import| import.download_bytes(model))
                };
                let label = if source == Some("local") || local_import.is_some() {
                    adapters::model(&model.id).and_then(|spec| spec["localPack"]["label"].as_str()).unwrap_or(&model.label)
                } else { &model.label };
                json!({"id":model.id,"label":label,"revision":model.revision,"license":model.license,
                    "preparation":if is_sd_cpp{"sd-cpp-native"}else if model.conversion_profile.is_some(){"checkpoint-conversion"}else if moss_models::is_moss(model){"moss-checkpoint"}else{"complete-model"},
                    "zeroPython":is_sd_cpp,
                    "licenseUrl":model.license_url,"sourceUrl":model.source_url,
                    "checkpointFilename":model.checkpoint_filename,"checkpointOptional":
                        (model.checkpoint_filename.is_some() && !model.requires_local_checkpoint)
                        || local_checkpoint
                        || (model.conversion_profile.is_some() && anima_models::input_root(&model_root, model).join("checkpoint.safetensors").is_file()),
                    "requiresAccess":model.requires_access,"family":if image_models::is_video(&model.id) { "video" } else { crate::generation::native::adapters::model(&model.id).and_then(|spec| spec["family"].as_str()).unwrap_or("anima") },
                    "localVideoImport":local_import.is_some(),"downloadBytes":download_bytes,"requiredBytes":if local_checkpoint { required_with_checkpoint } else { required },
                    "requiredBytesWithCheckpoint":required_with_checkpoint,
                    "installed":installed,"localWeights":source == Some("local"),"reusesExistingWeights":local_checkpoint,"path":model_root})
            }).collect();
            let model_ready = model_views.iter().any(|value| value["id"] == selected && value["installed"] == true);
            let runtime_view = if let Some(variant) = sd_cpp_variant {
                json!({
                    "id": variant.runtime_id,
                    "label": variant.label,
                    "variant": variant.variant,
                    "backend": if variant.backend.starts_with("cuda") { "cuda" } else { "vulkan" },
                    "zeroPython": true,
                    "downloadBytes": if runtime_ready {0} else {sd_cpp_core["downloadBytes"].as_u64().unwrap_or(variant.download_bytes)},
                    "requiredBytes": required,
                    "recoveryReady": false,
                    "sources": variant.sources,
                    "installed": runtime_ready,
                    "python": null
                })
            } else {
                let rt = runtime.as_ref().expect("python runtime");
                json!({
                    "id": if dedicated {"longcat-avatar"} else if using_local_python {"local-cuda-python"} else {&rt.runtime_id},
                    "label": if dedicated {"LongCat · PyTorch 2.6 · CUDA 12.4 · FlashAttention 2"} else if using_local_python {"复用本机 CUDA Python（可选 Python 扩展）"} else if image_models::is_adapter_runtime(rt){"图像与视频 · Python 3.11 · PyTorch 2.9 · CUDA 12.8（可选 Python 扩展）"}else{"Anima · Python 3.11 · CUDA 12.8（可选 Python 扩展）"},
                    "backend": "python",
                    "zeroPython": false,
                    "downloadBytes": if runtime_ready || dedicated || extension_missing {0} else {rt.download_bytes},
                    "requiredBytes": required,
                    "recoveryReady": recovery_ready,
                    "sources": if dedicated || using_local_python {json!([])} else {json!(rt.sources)},
                    "installed": runtime_ready,
                    "python": runtime_python
                })
            };
            let native_runners = crate::native_runners::inspect_status(
                &service.config.ai_workspace_root,
                &service.config.app_root,
                &hardware,
                &sd_cpp_core,
            )?;
            Ok(
                json!({"ok":true,"selectedModelId":selected,"planId":plan_id(&service.config.ai_workspace_root, &service.config.app_root),"workspacePath":service.config.ai_workspace_root,
                "paths":{"runtimeRoot":runtime_root,"modelsRoot":root.join("models"),
                    "lorasRoot":root.join("loras"),"cacheRoot":root.join(".downloads"),"tempRoot":root.join(".staging")},
                "warnings":capacity_warnings(&hardware),"hardware":hardware,"supported":reasons.is_empty(),"reasons":reasons,"freeBytes":free,
                "runtime":runtime_view,"sdCppCore":sd_cpp_core,"nativeRunners":native_runners,"models":model_views,"pythonExtension":python_extension,
                "resources":image_resources::views(&root, &configured, &service.config.app_root)?,
                "activeEngine":active_engine,"configuredEngine":configured_engine,"restartRequired":!active.equivalent(&configured),
                "workspaceMatches":workspace_matches,
                "steps":{"runtime":if runtime_ready{"installed"}else{"not-downloaded"},
                    "model":if model_ready{"verified"}else{"not-downloaded-or-incomplete"},
                    "engine":if reasons.is_empty() && active.equivalent(&configured) && active_engine == "native" && workspace_matches && model_ready && runtime_ready{"enabled"}else{"not-enabled"}},
                "validation":"读取组件与安装记录；文件在下载或导入时校验一次，启用不扫描整库"}),
            )
        })
        .await
        .map_err(|_| ApiError::new(503, "WORKSPACE_CHECK_FAILED", "工作区检查未完成"))?
    }
}
pub(super) fn candidate_ready(root: &Path, runtime: &RuntimeBundle) -> bool {
    let candidate = root.join(".staging").join(&runtime.runtime_id);
    let Ok(target) = crate::file_paths::key(&root.join(&runtime.runtime_id)) else {
        return false;
    };
    let target_matches = |value: &Value| {
        value.as_str().is_some_and(|path| {
            crate::file_paths::key(Path::new(path)).is_ok_and(|actual| actual == target)
        })
    };
    let manifest = image_models::manifest_hash(runtime);
    let read_record = |name| {
        use std::io::Read;
        let mut bytes = Vec::new();
        std::fs::File::open(candidate.join(name))
            .ok()?
            .take(65537)
            .read_to_end(&mut bytes)
            .ok()?;
        (bytes.len() <= 65536)
            .then(|| {
                serde_json::from_slice::<Value>(
                    bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes),
                )
                .ok()
            })
            .flatten()
    };
    let owner_matches = read_record(".huiyu-candidate.json").is_some_and(|owner| {
        owner["schemaVersion"] == 1
            && owner["runtimeId"] == runtime.runtime_id
            && owner["manifestSha256"] == manifest
            && target_matches(&owner["targetRoot"])
    });
    if !owner_matches {
        return false;
    }
    let requirements: &[u8] = if image_models::is_adapter_runtime(runtime) {
        include_bytes!("../../../../tools/inference/requirements-adapters.txt")
    } else {
        include_bytes!("../../../../tools/inference/requirements.txt")
    };
    let value = read_record("runtime-config.json");
    value.is_some_and(|value| {
        value["schemaVersion"] == 1
            && value["engine"] == "native"
            && value["managedRuntimeId"] == runtime.runtime_id
            && value["manifestSha256"] == manifest
            && value["requirementsSha256"] == hex::encode(Sha256::digest(requirements))
            && value["environment"]["cudaAvailable"] == true
            && target_matches(&value["root"])
            && candidate.join("venv/Scripts/python.exe").is_file()
    })
}
pub(super) fn retained(root: &Path, files: &[Artifact]) -> u64 {
    files
        .iter()
        .map(|file| {
            let path = root.join(&file.path);
            let complete = std::fs::symlink_metadata(&path)
                .ok()
                .filter(|meta| meta.is_file() && meta.len() == file.bytes)
                .map(|meta| meta.len());
            complete.unwrap_or_else(|| retained_partial(&path, file))
        })
        .sum()
}

fn retained_partial(path: &Path, file: &Artifact) -> u64 {
    std::fs::symlink_metadata(path.with_file_name(format!(".huiyu-{}.part", file.sha256)))
        .ok()
        .filter(|meta| meta.is_file())
        .map(|meta| meta.len().min(file.bytes))
        .unwrap_or(0)
}

pub(super) fn model_space(root: &Path, model: &ModelBundle) -> (u64, u64) {
    if sd_cpp_runtime::uses_shared_layout(&model.id) {
        let models_dir = root.join("models");
        let mut missing = model.files.iter().filter(|file| {
            sd_cpp_runtime::installed_asset(&models_dir, model, file).is_none()
        }).peekable();
        if missing.peek().is_none() {
            return (0, 0);
        }
        let required = missing.map(|file| {
            let kept = if file.alternates.is_empty() {
                retained(&models_dir, std::slice::from_ref(file))
            } else {
                retained_partial(&models_dir.join(&file.path), file)
            };
            file.bytes.saturating_sub(kept)
        }).sum::<u64>().saturating_add(64 * 1024 * 1024);
        return (required, required);
    }
    if krea_int8(model) {
        let staging = 64 * 1024 * 1024;
        return (model.required_bytes + staging, staging);
    }
    let target = root.join("models").join(&model.id);
    if let Some(checkpoint) = checkpoint_models::conversion_checkpoint(model) {
        let inputs = anima_models::input_root(&target, model);
        let required = model
            .required_bytes
            .saturating_sub(retained(&inputs, &model.files));
        let extra_checkpoint =
            checkpoint.bytes - retained(&inputs, std::slice::from_ref(checkpoint));
        return (
            required.saturating_add(64 * 1024 * 1024),
            required
                .saturating_sub(extra_checkpoint)
                .saturating_add(64 * 1024 * 1024),
        );
    }
    let stage = root
        .join(".staging")
        .join(format!("{}-{}", model.id, model.revision));
    let required = model
        .required_bytes
        .saturating_sub(retained(
            if target.exists() { &target } else { &stage },
            &image_models::cached_artifacts(root, model),
        ))
        .saturating_add(64 * 1024 * 1024);
    (required, required)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sd_cpp_core_moves_from_outdated_to_pinned_files() {
        let workspace = tempfile::tempdir().unwrap();
        let hardware = json!({"windowsBuild":19045,"devices":[],"otherDevices":[]});
        let mut variant = sd_cpp_runtime::select_variant(&hardware).unwrap();
        let runner = sd_cpp_runtime::runtime_dir(workspace.path()).unwrap();
        std::fs::create_dir_all(&runner).unwrap();
        std::fs::write(runner.join("sd-server.exe"), b"older sd.cpp").unwrap();

        let status = || sd_cpp_core_status(workspace.path(), &hardware, &variant).unwrap();
        assert_eq!(status()["outdated"], true);
        assert_eq!(status()["installed"], false);
        assert_eq!(status()["release"], "master-1199-6f3aac6");

        // Keep the manifest's variant and file layout, with small pinned fixtures.
        for name in variant.server_files.keys() {
            std::fs::write(runner.join(name), name.as_bytes()).unwrap();
        }
        assert_eq!(status()["outdated"], true);
        for (name, digest) in &mut variant.server_files {
            *digest = hex::encode(Sha256::digest(name.as_bytes()));
        }
        let installed = sd_cpp_core_status(workspace.path(), &hardware, &variant).unwrap();
        assert_eq!(installed["installed"], true);
        assert_eq!(installed["outdated"], false);
        assert_eq!(installed["downloadBytes"], 0);
        assert_eq!(installed["requiredBytes"], 0);
    }
}
