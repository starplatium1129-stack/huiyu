//! One-click automatic voice engine setup (`voxcpm2` and zero-Python `gpt-sovits-native`).
//!
//! Chains shared runtime + native executable + verified base weights + safe ZIP64
//! character pack extraction + non-destructive `profiles.json` merge + engine activation,
//! using the same operation journal, cancellation, resume cache, and integrity guards
//! as native image/video setup.

use super::*;
use crate::native_runners::RunnerEngine;
use axum::{Extension, Json};
use huiyu_core::zip64::{self, ZipLimits};
use serde::Deserialize;
use std::{
    collections::HashMap,
    fs::{self, File},
    io::{Read, Seek, SeekFrom, Write},
    path::{Component, Path, PathBuf},
    sync::LazyLock,
};

const VOICE_ASSETS_JSON: &str =
    include_str!("../../../../tools/voice/managed-voice-assets.json");
const MAX_PACK_FILES: usize = 512;
const MAX_PACK_CD_BYTES: u64 = 4 * 1024 * 1024;
const MAX_PACK_EXTRACTED_BYTES: u64 = 4 * 1024 * 1024 * 1024;
const ALLOWED_PACK_EXTENSIONS: &[&str] = &[
    "onnx",
    "safetensors",
    "wav",
    "mp3",
    "flac",
    "json",
    "txt",
    "md",
    "yaml",
    "yml",
    "ckpt",
    "pth",
];

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct VoiceAssetFile {
    path: String,
    #[serde(default)]
    release_name: String,
    url: String,
    bytes: u64,
    sha256: String,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct VoicePackSpec {
    id: String,
    label: String,
    file_name: String,
    url: String,
    bytes: u64,
    sha256: String,
    extract_dir: String,
    characters: Vec<String>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct VoiceEngineAssets {
    label: String,
    base_dir: String,
    base_files: Vec<VoiceAssetFile>,
    pack: VoicePackSpec,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ManagedVoiceAssets {
    schema_version: u32,
    engines: HashMap<String, VoiceEngineAssets>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct VoicePrepareRequest {
    operation_id: Option<String>,
    workspace_path: PathBuf,
    plan_id: String,
    reviewed: bool,
    engine: String,
}

fn is_safe_rel_path(rel: &str) -> bool {
    if rel.is_empty() || rel.contains(['\\', ':']) || rel.starts_with('/') {
        return false;
    }
    let path = Path::new(rel);
    if path.is_absolute() {
        return false;
    }
    let mut has_normal = false;
    for comp in path.components() {
        match comp {
            Component::Normal(part) => {
                let Some(s) = part.to_str() else {
                    return false;
                };
                if s.is_empty() || s == "." || s == ".." || s.ends_with('.') {
                    return false;
                }
                has_normal = true;
            }
            _ => return false,
        }
    }
    has_normal
}

fn valid_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn parse_voice_assets(raw: &str) -> Result<ManagedVoiceAssets> {
    let parsed: ManagedVoiceAssets =
        serde_json::from_str(raw).map_err(|_| ApiError::invalid("随包语音资产清单格式无效"))?;
    if parsed.schema_version != 1 {
        return Err(ApiError::invalid("不支持的语音资产清单版本"));
    }
    for (key, spec) in &parsed.engines {
        if !matches!(key.as_str(), "voxcpm2" | "gpt-sovits-native")
            || !is_safe_rel_path(&spec.base_dir)
            || spec.base_files.is_empty()
            || !is_safe_rel_path(&spec.pack.extract_dir)
            || !is_safe_rel_path(&spec.pack.file_name)
            || !spec.pack.url.starts_with("https://")
            || spec.pack.bytes == 0
            || !valid_sha256_hex(&spec.pack.sha256)
        {
            return Err(ApiError::invalid("随包语音资产清单校验未通过"));
        }
        for file in &spec.base_files {
            if !is_safe_rel_path(&file.path)
                || (!file.release_name.is_empty() && !is_safe_rel_path(&file.release_name))
                || !file.url.starts_with("https://")
                || file.bytes == 0
                || !valid_sha256_hex(&file.sha256)
            {
                return Err(ApiError::invalid("随包语音基座文件清单校验未通过"));
            }
        }
    }
    Ok(parsed)
}

fn voice_assets_manifest() -> Result<&'static ManagedVoiceAssets> {
    static MANIFEST: LazyLock<Result<ManagedVoiceAssets>> =
        LazyLock::new(|| parse_voice_assets(VOICE_ASSETS_JSON));
    MANIFEST
        .as_ref()
        .map_err(|e| ApiError::new(e.status.as_u16(), &e.code, &e.message))
}

fn is_allowed_pack_entry(name: &str) -> bool {
    if name.ends_with('/') {
        let trimmed = name.trim_end_matches('/');
        return trimmed.is_empty() || is_safe_rel_path(trimmed);
    }
    if !is_safe_rel_path(name) {
        return false;
    }
    let Some(ext) = Path::new(name).extension().and_then(|e| e.to_str()) else {
        return false;
    };
    let lower = ext.to_ascii_lowercase();
    ALLOWED_PACK_EXTENSIONS.contains(&lower.as_str())
}

fn safe_extract_voice_pack(
    zip_path: &Path,
    dest_root: &Path,
    cancel: &CancellationToken,
) -> Result<Vec<PathBuf>> {
    let mut file = File::open(zip_path)?;
    let (entries, data_limit) = zip64::read_entries(
        &mut file,
        ZipLimits {
            max_files: MAX_PACK_FILES,
            max_cd_bytes: MAX_PACK_CD_BYTES,
        },
    )
    .map_err(|e| e.into_api_error("语音包解压已取消"))?;

    let mut total_uncompressed = 0u64;
    for entry in &entries {
        if entry.is_unix_symlink() {
            return Err(ApiError::new(502, "ARCHIVE_INVALID", "语音包包含不安全的符号链接"));
        }
        if !is_allowed_pack_entry(&entry.name) {
            return Err(ApiError::new(
                502,
                "ARCHIVE_INVALID",
                format!("语音包包含不允许的路径或文件类型：{}", entry.name),
            ));
        }
        total_uncompressed = total_uncompressed.saturating_add(entry.uncompressed_size);
        if total_uncompressed > MAX_PACK_EXTRACTED_BYTES {
            return Err(ApiError::new(502, "ARCHIVE_INVALID", "语音包解压体积超出安全上限"));
        }
    }

    fs::create_dir_all(dest_root)?;
    let table = zip64::crc32_table();
    let mut buf = vec![0u8; 256 * 1024];
    let mut extracted_profiles = Vec::new();

    for entry in &entries {
        stopped(cancel)?;
        if entry.name.ends_with('/') {
            let trimmed = entry.name.trim_end_matches('/');
            if !trimmed.is_empty() {
                fs::create_dir_all(dest_root.join(trimmed))?;
            }
            continue;
        }
        let target = dest_root.join(&entry.name);
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent)?;
        }
        zip64::seek_entry_data(&mut file, entry, data_limit, true)
            .map_err(|e| e.into_api_error("语音包解压已取消"))?;
        let parent_dir = target.parent().unwrap_or(dest_root);
        let mut staging = tempfile::NamedTempFile::new_in(parent_dir)?;
        let (written, crc) = zip64::stream_entry(
            &mut file,
            entry,
            entry.uncompressed_size,
            &table,
            &mut buf,
            cancel,
            |chunk| staging.write_all(chunk),
        )
        .map_err(|e| e.into_api_error("语音包解压已取消"))?;
        if written != entry.uncompressed_size || crc != entry.crc32 {
            return Err(ApiError::new(
                502,
                "ARCHIVE_INVALID",
                format!("语音包文件 CRC 校验失败：{}", entry.name),
            ));
        }
        staging.as_file_mut().sync_all()?;
        // Never overwrite an existing user file if it is a symlink; replace normal files atomically.
        if let Ok(meta) = fs::symlink_metadata(&target)
            && meta.file_type().is_symlink()
        {
            return Err(ApiError::new(502, "ARCHIVE_INVALID", "目标路径为符号链接，已拒绝写入"));
        }
        staging
            .persist(&target)
            .map_err(|e| ApiError::from(e.error))?;
        if target
            .file_name()
            .and_then(|s| s.to_str())
            .is_some_and(|n| n.eq_ignore_ascii_case("profiles.json"))
        {
            extracted_profiles.push(target);
        }
    }
    Ok(extracted_profiles)
}

fn resolve_entry_path(base: &Path, raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let path = Path::new(trimmed);
    let candidate = if path.is_absolute() {
        path.to_path_buf()
    } else {
        base.join(path)
    };
    crate::file_paths::absolute(&candidate)
        .unwrap_or(candidate)
        .to_string_lossy()
        .into_owned()
}

fn resolve_profile_paths(base: &Path, profile: &Value) -> Value {
    let mut map = profile.as_object().cloned().unwrap_or_default();
    for key in [
        "refAudioPath",
        "gptWeightsPath",
        "sovitsWeightsPath",
        "loraWeightsPath",
    ] {
        if let Some(raw) = map.get(key).and_then(Value::as_str)
            && !raw.trim().is_empty()
        {
            map.insert(key.into(), Value::String(resolve_entry_path(base, raw)));
        }
    }
    if let Some(refs) = map.get_mut("references").and_then(Value::as_object_mut) {
        for item in refs.values_mut() {
            if let Some(obj) = item.as_object_mut()
                && let Some(raw) = obj.get("refAudioPath").and_then(Value::as_str)
                && !raw.trim().is_empty()
            {
                obj.insert(
                    "refAudioPath".into(),
                    Value::String(resolve_entry_path(base, raw)),
                );
            }
        }
    }
    Value::Object(map)
}

fn voice_plan_id(
    workspace: &Path,
    app: &Path,
    voices: &Value,
    engine: &Value,
    reviewed_engines: &Value,
) -> String {
    // Consent to install a pack is tied to its actual manifest and to the
    // voice settings shown when the user reviewed it, not just the image plan.
    let mut hash = Sha256::new();
    hash.update(plan_id(workspace, app));
    hash.update(VOICE_ASSETS_JSON);
    hash.update(voices.to_string());
    hash.update(engine.to_string());
    // What the user reviewed includes the missing components and bytes,
    // but not fluctuating free space. During activation use the original view.
    hash.update(reviewed_engines.to_string());
    hex::encode(hash.finalize())
}

fn voice_setup_changed() -> ApiError {
    ApiError::new(
        409,
        "VOICE_SETUP_CHANGED",
        "语音方案或声线已变化，未改动现有设置，请刷新后重新确认",
    )
}

fn merge_voice_profiles(existing: &Value, imported: &Value) -> Value {
    let mut merged = existing.as_object().cloned().unwrap_or_default();
    if let Some(new_map) = imported.as_object() {
        for (id, profile) in new_map {
            if !crate::voice::is_valid_voice_id(id) || !profile.is_object() {
                continue;
            }
            if merged.get(id).is_some_and(|old| !old.is_object()) {
                // Preserve an unrecognized record; validation will prevent activation.
                continue;
            }
            let mut current = merged
                .get(id)
                .and_then(Value::as_object)
                .cloned()
                .unwrap_or_default();
            // Never pair a user's recording with the official transcript or
            // half a custom weight pair with a different model. An incomplete
            // custom group needs explicit repair, not a silent replacement.
            let populated = |value: &Value| {
                !value.is_null() && !value.as_str().is_some_and(|s| s.trim().is_empty())
            };
            let has = |field: &str| current.get(field).is_some_and(populated);
            let has_reference = has("refAudioPath") || has("promptText");
            let has_gpt = has("gptWeightsPath") || has("sovitsWeightsPath");
            if let Some(fields) = profile.as_object() {
                for (key, value) in fields {
                    let reserved = match key.as_str() {
                        "refAudioPath" | "promptText" | "promptLang" | "references" => {
                            has_reference
                        }
                        "gptWeightsPath" | "sovitsWeightsPath" => has_gpt,
                        _ => false,
                    };
                    if reserved || current.get(key).is_some_and(populated) {
                        continue;
                    }
                    current.insert(key.clone(), value.clone());
                }
            }
            merged.insert(id.clone(), Value::Object(current));
        }
    }
    Value::Object(merged)
}

fn pack_characters_ready(
    saved_voices: &Value,
    engine: &str,
    characters: &[String],
) -> Result<bool> {
    if !saved_voices.is_null() && !saved_voices.is_object() {
        return Err(ApiError::new(
            409,
            "VOICE_PROFILE_CONFLICT",
            "现有声线配置格式无效，无法自动补齐。请先核对原配置。",
        ));
    }
    let mut ready = !characters.is_empty();
    for id in characters {
        let Some(profile) = saved_voices.get(id) else {
            ready = false;
            continue;
        };
        let conflict = |detail: &str| {
            let label = match id.as_str() {
                "nene" => "绫地宁宁",
                "natsume" => "四季夏目",
                other => other,
            };
            ApiError::new(
                409,
                "VOICE_PROFILE_CONFLICT",
                format!(
                    "{label}的{detail}，不能自动覆盖。请在「本机语音包」补全或手动导入后重新检查。"
                ),
            )
        };
        let configured = crate::voice::profile_configured(profile)
            .ok_or_else(|| conflict("声线配置格式无效"))?;
        let field = |key: &str| profile[key].as_str().unwrap_or("").trim();
        // A saved language or emotion sample belongs to the same recording
        // group. Do not silently attach it to another pack's transcript.
        let has_reference = !field("refAudioPath").is_empty()
            || !field("promptText").is_empty()
            || !field("promptLang").is_empty()
            || profile["references"]
                .as_object()
                .is_some_and(|samples| !samples.is_empty());
        let reference_ready = configured && Path::new(field("refAudioPath")).is_file();
        if has_reference && !reference_ready {
            return Err(conflict("参考音频或台词不完整"));
        }
        let weights_ready = if engine == "voxcpm2" {
            let path = field("loraWeightsPath");
            if !path.is_empty()
                && crate::voice::voxcpm_native::lora_files_present(path) != (true, true)
            {
                return Err(conflict("LoRA 权重或配置不完整"));
            }
            !path.is_empty()
        } else {
            let sovits = field("sovitsWeightsPath");
            let gpt = field("gptWeightsPath");
            let present = crate::voice::native::resolve_voice_onnx_dir(sovits, gpt).is_some();
            if !present && (!sovits.is_empty() || !gpt.is_empty()) {
                return Err(conflict("已有权重不适用于原生 ONNX 声线"));
            }
            present
        };
        ready &= reference_ready && weights_ready;
    }
    Ok(ready)
}

fn verify_sha256_file(path: &Path, expected_bytes: u64, expected_sha: &str, cancel: &CancellationToken) -> Result<bool> {
    let Ok(meta) = fs::metadata(path) else {
        return Ok(false);
    };
    if !meta.is_file() || meta.len() != expected_bytes {
        return Ok(false);
    }
    let mut f = File::open(path)?;
    f.seek(SeekFrom::Start(0))?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 2 * 1024 * 1024];
    loop {
        stopped(cancel)?;
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()).eq_ignore_ascii_case(expected_sha))
}

pub(super) async fn get_voice_plan(
    Extension(service): Extension<Arc<ControlService>>,
) -> Result<Json<Value>> {
    Ok(Json(service.voice_setup_plan().await?))
}

pub(super) async fn prepare_voice(
    Extension(service): Extension<Arc<ControlService>>,
    Json(body): Json<VoicePrepareRequest>,
) -> Result<Json<Value>> {
    Ok(Json(service.start_voice_prepare(body).await?))
}

impl ControlService {
    pub(super) async fn voice_setup_plan(self: &Arc<Self>) -> Result<Value> {
        let native_plan = self.native_setup_plan(None).await?;
        self.voice_plan_for(&native_plan).await
    }

    async fn voice_plan_for(&self, native_plan: &Value) -> Result<Value> {
        let assets = voice_assets_manifest()?;
        let ai_root = self.config.ai_workspace_root.clone();
        let app_root = self.config.app_root.clone();
        let (saved_voices, selected) = {
            let saved = self.saved.read().unwrap();
            (saved["voices"].clone(), saved["ttsEngine"].clone())
        };
        let free_bytes = native_plan["freeBytes"].as_u64();
        let runners_view = native_plan["nativeRunners"].clone();

        let (engines, p_id) = tokio::task::spawn_blocking(move || {
            let mut out = serde_json::Map::new();
            for engine_key in ["voxcpm2", "gpt-sovits-native"] {
                let Some(spec) = assets.engines.get(engine_key) else {
                    continue;
                };
                let is_vox = engine_key == "voxcpm2";
                let runner_id = if is_vox { "voxcpm2" } else { "gsv-native" };
                let runner_view = runners_view["runners"]
                    .as_array()
                    .and_then(|arr| arr.iter().find(|r| r["id"] == runner_id));
                let runtime_view = if is_vox {
                    &runners_view["cudaRuntime"]
                } else {
                    &runners_view["onnxRuntime"]
                };

                let runtime_ready = if is_vox {
                    crate::native_runners::resolve_shared_cuda(
                        &ai_root.join("inference/models"),
                        &CancellationToken::new(),
                    )
                    .is_some()
                } else {
                    crate::voice::native::resolve_ort_dll(&ai_root).is_some()
                };
                let runner_ready = if is_vox {
                    crate::voice::voxcpm_native::discover_native_binary(&app_root, &ai_root).is_some()
                } else {
                    crate::voice::native::discover_gsv_native_binary(&app_root, &ai_root).is_some()
                };
                let base_dir = ai_root.join(&spec.base_dir);
                let base_ready = if is_vox {
                    crate::voice::voxcpm_native::native_model_files_present(&base_dir)
                } else {
                    crate::voice::native::gsv_base_models_present(&ai_root)
                };
                let (pack_ready, profile_conflict) = match pack_characters_ready(
                    &saved_voices,
                    engine_key,
                    &spec.pack.characters,
                ) {
                    Ok(ready) => (ready, String::new()),
                    Err(error) => (false, error.message),
                };

                let runtime_supported = runtime_view["supported"] == true || runtime_ready;
                let runner_supported = runner_ready
                    || runner_view.is_some_and(|r| r["supported"] == true && r["manifestAvailable"] == true);
                let supported = runtime_supported && runner_supported;
                let unsupported_reason = if !runtime_supported {
                    if is_vox {
                        "需要 Windows x64 与受支持的 NVIDIA 显卡及驱动"
                    } else {
                        "需要 Windows 10 22H2 或更新版本（x64）"
                    }
                } else if !runner_supported {
                    if is_vox {
                        "当前安装包未包含适配本机显卡架构的 VoxCPM2 执行器清单"
                    } else {
                        "当前安装包未包含 GPT-SoVITS 原生执行器清单，请更新桌面端"
                    }
                } else {
                    ""
                };

                let mut missing_steps: Vec<&str> = Vec::new();
                let mut download_bytes = 0u64;
                let mut required_bytes = 0u64;

                if !runtime_ready {
                    missing_steps.push(if is_vox {
                        "共享 CUDA 12.8 运行库"
                    } else {
                        "共享 ONNX Runtime 运行库"
                    });
                    download_bytes = download_bytes
                        .saturating_add(runtime_view["downloadBytes"].as_u64().unwrap_or(0));
                    required_bytes = required_bytes
                        .saturating_add(runtime_view["requiredBytes"].as_u64().unwrap_or(0));
                }
                if !runner_ready {
                    missing_steps.push(if is_vox {
                        "VoxCPM2 原生执行器"
                    } else {
                        "GPT-SoVITS 原生执行器"
                    });
                    if let Some(rv) = runner_view {
                        // Subtract dep download if already counted above to avoid double-counting.
                        let rv_dl = rv["downloadBytes"].as_u64().unwrap_or(0);
                        let dep_dl = if !runtime_ready {
                            runtime_view["downloadBytes"].as_u64().unwrap_or(0)
                        } else {
                            0
                        };
                        download_bytes = download_bytes.saturating_add(rv_dl.saturating_sub(dep_dl));
                        required_bytes = required_bytes
                            .saturating_add(rv["requiredBytes"].as_u64().unwrap_or(0).saturating_sub(
                                if !runtime_ready {
                                    runtime_view["requiredBytes"].as_u64().unwrap_or(0)
                                } else {
                                    0
                                },
                            ));
                    }
                }
                if !base_ready {
                    missing_steps.push(if is_vox {
                        "VoxCPM2 Q4 基础模型"
                    } else {
                        "日语基础声学模型"
                    });
                    let base_missing_bytes: u64 = spec
                        .base_files
                        .iter()
                        .filter(|f| {
                            !fs::metadata(base_dir.join(&f.path))
                                .is_ok_and(|m| m.is_file() && m.len() == f.bytes)
                        })
                        .map(|f| f.bytes)
                        .sum();
                    download_bytes = download_bytes.saturating_add(base_missing_bytes);
                    required_bytes = required_bytes.saturating_add(base_missing_bytes.saturating_add(128 * 1024 * 1024));
                }
                if !pack_ready {
                    missing_steps.push("绫地宁宁与四季夏目角色声线包");
                    download_bytes = download_bytes.saturating_add(spec.pack.bytes);
                    // Archive + extracted files headroom.
                    required_bytes = required_bytes
                        .saturating_add(spec.pack.bytes.saturating_mul(2).saturating_add(128 * 1024 * 1024));
                }

                let ready = runtime_ready && runner_ready && base_ready && pack_ready;
                out.insert(
                    engine_key.to_owned(),
                    json!({
                        "engine": engine_key,
                        "label": spec.label,
                        "ready": ready,
                        "supported": supported,
                        "unsupportedReason": unsupported_reason,
                        "runtimeReady": runtime_ready,
                        "runnerReady": runner_ready,
                        "baseReady": base_ready,
                        "packReady": pack_ready,
                        "profileConflict": profile_conflict,
                        "missingSteps": missing_steps,
                        "downloadBytes": download_bytes,
                        "requiredBytes": required_bytes,
                        "packLabel": spec.pack.label,
                        "characters": spec.pack.characters,
                    }),
                );
            }
            let engines = Value::Object(out);
            let id = voice_plan_id(&ai_root, &app_root, &saved_voices, &selected, &engines);
            (engines, id)
        })
        .await
        .map_err(|_| ApiError::new(503, "VOICE_PLAN_FAILED", "语音准备计划检查中断"))?;

        Ok(json!({
            "ok": true,
            "planId": p_id,
            "workspacePath": self.config.ai_workspace_root,
            "freeBytes": free_bytes,
            "engines": engines,
        }))
    }

    async fn start_voice_prepare(self: &Arc<Self>, body: VoicePrepareRequest) -> Result<Value> {
        if !body.reviewed || body.workspace_path != self.config.ai_workspace_root {
            return Err(ApiError::new(
                409,
                "WORKSPACE_CHANGED",
                "工作区或运行库清单已改变，请重新检查并确认",
            ));
        }
        if !matches!(body.engine.as_str(), "voxcpm2" | "gpt-sovits-native") {
            return Err(ApiError::invalid("仅支持自动准备 VoxCPM2 或零 Python GPT-SoVITS"));
        }
        let permit = self.setup_permit()?;
        let native_plan = self.native_setup_plan(None).await?;
        let voice_plan = self.voice_plan_for(&native_plan).await?;
        if voice_plan["planId"] != body.plan_id {
            return Err(voice_setup_changed());
        }
        let engine_view = &voice_plan["engines"][&body.engine];
        if engine_view["supported"] != true {
            return Err(ApiError::new(
                409,
                "VOICE_DEVICE_UNSUPPORTED",
                engine_view["unsupportedReason"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .unwrap_or("当前设备暂不支持此原生语音引擎"),
            ));
        }
        if let Some(message) = engine_view["profileConflict"]
            .as_str()
            .filter(|s| !s.is_empty())
        {
            return Err(ApiError::new(409, "VOICE_PROFILE_CONFLICT", message));
        }
        let required = engine_view["requiredBytes"].as_u64().unwrap_or(0);
        flow::require_space(voice_plan["freeBytes"].as_u64(), required)?;

        let mut operation = self.begin_with_id(
            "prepare-voice-engine",
            &[
                "检查设备与磁盘空间",
                "准备运行库与原生执行器",
                "下载并校验语音基础模型",
                "下载并导入官方角色声线包",
                "保存并启用语音引擎",
            ],
            body.operation_id.as_deref(),
        )?;
        operation["workspacePath"] = json!(body.workspace_path);
        operation["planId"] = json!(body.plan_id);
        operation["voiceEngine"] = json!(body.engine);
        operation["downloadedBytes"] = json!(0);
        operation["totalBytes"] = json!(engine_view["downloadBytes"].as_u64().unwrap_or(0));
        operation["cancelAllowed"] = json!(true);
        self.publish_operation(operation.clone())?;

        let cancel = self.shutdown.child_token();
        *self.environment_cancel.lock().unwrap() = Some(cancel.clone());
        let service = self.clone();
        let returned = operation.clone();
        self.tasks.spawn(async move {
            let _keep_permit = permit;
            let result = run_bounded_setup(
                &cancel,
                Duration::from_secs(6 * 3600),
                "VOICE_SETUP_TIMEOUT",
                "语音自动准备超时，已中止；已下载文件保留，可直接重试",
                service.execute_voice_prepare(body, voice_plan, native_plan, &operation, &cancel),
            )
            .await;
            service.environment_cancel.lock().unwrap().take();
            service.finish(&operation, result);
        });
        Ok(json!({ "ok": true, "operation": returned }))
    }

    async fn execute_voice_prepare(
        self: &Arc<Self>,
        body: VoicePrepareRequest,
        voice_plan: Value,
        native_plan: Value,
        operation: &Value,
        cancel: &CancellationToken,
    ) -> Result<()> {
        stopped(cancel)?;
        let assets = voice_assets_manifest()?;
        let spec = assets
            .engines
            .get(&body.engine)
            .ok_or_else(|| ApiError::invalid("缺少目标语音资产清单"))?
            .clone();
        let engine_view = &voice_plan["engines"][&body.engine];
        let is_vox = body.engine == "voxcpm2";
        let ai_root = self.config.ai_workspace_root.clone();
        let models_root = ai_root.join("inference/models");
        // The shared downloader reports each batch separately. Include bytes
        // actually completed by prior stages, including the optional runner.
        let download_step = || {
            let mut step = operation.clone();
            if let Some(current) = self
                .state
                .lock()
                .unwrap()
                .operation
                .as_ref()
                .filter(|current| current["id"] == operation["id"])
            {
                step["reusedBytes"] = current["downloadedBytes"].clone();
            }
            step
        };

        // Stage 1: Shared runtime + native runner executable
        self.stage(operation, 1);
        let step_op = download_step();
        if engine_view["runtimeReady"] != true {
            if is_vox {
                self.ensure_shared_cuda_installed(&step_op, cancel).await?;
            } else {
                self.install_ort_runtime(&models_root, &step_op, cancel, false)
                    .await?;
            }
        }
        stopped(cancel)?;
        if engine_view["runnerReady"] != true {
            let runner_engine = if is_vox {
                RunnerEngine::VoxCpm2
            } else {
                RunnerEngine::GsvNative
            };
            let step_op = download_step();
            self.install_managed_runner(runner_engine, &native_plan, &step_op, cancel)
                .await?;
        }
        stopped(cancel)?;

        // Stage 2: Base weights download + SHA-256 verification
        self.stage(operation, 2);
        if engine_view["baseReady"] != true {
            let base_dir = ai_root.join(&spec.base_dir);
            let cache_dir = ai_root
                .join("Voice/.downloads")
                .join(format!("{}-base", body.engine));
            plan::safe_directory(&base_dir)?;
            plan::safe_directory(&cache_dir)?;

            let mut pending_artifacts = Vec::new();
            for f in &spec.base_files {
                let target_path = base_dir.join(&f.path);
                let already_ok = fs::metadata(&target_path)
                    .is_ok_and(|m| m.is_file() && m.len() == f.bytes);
                if !already_ok {
                    pending_artifacts.push(Artifact::plain(
                        f.path.clone(),
                        f.url.clone(),
                        f.bytes,
                        f.sha256.clone(),
                    ));
                }
            }
            if !pending_artifacts.is_empty() {
                let step_op = download_step();
                self.native_progress(
                    &step_op,
                    json!({
                        "stage": "downloading",
                        "phase": "downloading",
                        "message": format!("正在下载 {}…", if is_vox { "VoxCPM2 Q4 基础模型" } else { "日语基础声学模型" }),
                    }),
                );
                self.download_native_files(&cache_dir, &pending_artifacts, &step_op, cancel)
                    .await?;
                stopped(cancel)?;

                self.native_progress(
                    &step_op,
                    json!({"stage": "validating", "phase": "validating", "message": "正在校验并安装语音基础模型…"}),
                );
                let base_dir_move = base_dir.clone();
                let cache_dir_move = cache_dir.clone();
                let files_to_install = pending_artifacts.clone();
                let cancel_move = cancel.clone();
                tokio::task::spawn_blocking(move || -> Result<()> {
                    for art in &files_to_install {
                        stopped(&cancel_move)?;
                        let src = cache_dir_move.join(&art.path);
                        let dst = base_dir_move.join(&art.path);
                        if !verify_sha256_file(&src, art.bytes, &art.sha256, &cancel_move)? {
                            return Err(ApiError::new(
                                502,
                                "VOICE_INTEGRITY_FAILED",
                                format!("语音基础文件校验失败：{}", art.path),
                            ));
                        }
                        if let Some(parent) = dst.parent() {
                            fs::create_dir_all(parent)?;
                        }
                        if fs::rename(&src, &dst).is_err() {
                            let mut tmp = tempfile::NamedTempFile::new_in(
                                dst.parent().unwrap_or(&base_dir_move),
                            )?;
                            let mut reader = File::open(&src)?;
                            std::io::copy(&mut reader, &mut tmp)?;
                            tmp.as_file_mut().sync_all()?;
                            tmp.persist(&dst).map_err(|e| ApiError::from(e.error))?;
                            let _ = fs::remove_file(&src);
                        }
                    }
                    Ok(())
                })
                .await
                .map_err(|_| ApiError::new(503, "VOICE_SETUP_FAILED", "语音基础模型安装中断"))??;
            }
        }
        stopped(cancel)?;

        // Stage 3: Official character pack download + safe ZIP64 extraction
        self.stage(operation, 3);
        let mut imported_pack = None;
        if engine_view["packReady"] != true {
            let cache_dir = ai_root.join("Voice/.downloads").join(&spec.pack.id);
            // Names in an official archive (e.g. references/nene/ref.wav)
            // may already belong to a custom pack in this workspace.
            let extract_root = ai_root.join(&spec.pack.extract_dir).join("managed-packs");
            plan::safe_directory(&cache_dir)?;
            plan::safe_directory(&extract_root)?;
            let pack_artifact = Artifact::plain(
                spec.pack.file_name.clone(),
                spec.pack.url.clone(),
                spec.pack.bytes,
                spec.pack.sha256.clone(),
            );
            let step_op = download_step();
            self.native_progress(
                &step_op,
                json!({
                    "stage": "downloading",
                    "phase": "downloading",
                    "message": format!("正在下载 {}…", spec.pack.label),
                }),
            );
            self.download_native_files(&cache_dir, &[pack_artifact], &step_op, cancel)
                .await?;
            stopped(cancel)?;

            self.native_progress(
                &step_op,
                json!({"stage": "installing", "phase": "installing", "message": "正在校验并安全解压角色声线包…"}),
            );
            let zip_path = cache_dir.join(&spec.pack.file_name);
            let pack_bytes = spec.pack.bytes;
            let pack_sha = spec.pack.sha256.clone();
            let cancel_ext = cancel.clone();
            let characters = spec.pack.characters.clone();
            let parsed_pack = tokio::task::spawn_blocking(move || -> Result<_> {
                if !verify_sha256_file(&zip_path, pack_bytes, &pack_sha, &cancel_ext)? {
                    return Err(ApiError::new(
                        502,
                        "VOICE_INTEGRITY_FAILED",
                        "角色声线压缩包 SHA-256 校验未通过",
                    ));
                }
                plan::safe_directory(&extract_root)?;
                fs::create_dir_all(&extract_root)?;
                let staged = tempfile::Builder::new()
                    .prefix("voice-")
                    .tempdir_in(&extract_root)?;
                let extract_dest = staged.path();
                let profile_files = safe_extract_voice_pack(&zip_path, extract_dest, &cancel_ext)?;
                let mut combined = serde_json::Map::new();
                for pf in profile_files {
                    let Ok(bytes) = fs::read(&pf) else {
                        continue;
                    };
                    if bytes.len() > 512 * 1024 {
                        continue;
                    }
                    let Ok(doc) = serde_json::from_slice::<Value>(&bytes) else {
                        continue;
                    };
                    let base = pf.parent().unwrap_or(extract_dest);
                    if let Some(entries) = doc.as_object() {
                        for (id, p) in entries {
                            if characters.contains(id)
                                && crate::voice::is_valid_voice_id(id)
                                && p.is_object()
                            {
                                combined.insert(id.clone(), resolve_profile_paths(base, p));
                            }
                        }
                    }
                }
                if combined.is_empty() {
                    return Err(ApiError::new(
                        502,
                        "VOICE_PACK_EMPTY",
                        "角色声线包解压成功，但未发现有效的 profiles.json 配置",
                    ));
                }
                Ok((staged, zip_path, combined))
            })
            .await
            .map_err(|_| ApiError::new(503, "VOICE_SETUP_FAILED", "角色声线包解压中断"))??;
            imported_pack = Some(parsed_pack);
        }
        stopped(cancel)?;

        // Stage 4: protect both the user's files and the configuration that
        // points at them. Reject stale plans under the actual writer lock.
        self.stage(operation, 4);
        self.native_progress(
            operation,
            json!({"stage": "activating", "phase": "activating", "cancelAllowed": false,
                "message": "正在写入声线配置并启用本机语音…"}),
        );
        stopped(cancel)?;
        let existing = self.saved.read().unwrap()["voices"].clone();
        if !existing.is_null() && !existing.is_object() {
            return Err(voice_setup_changed());
        }
        let mut patch = json!({"ttsEngine": body.engine});
        let voices = if let Some((_, _, entries)) = &mut imported_pack {
            entries.retain(|id, _| {
                !matches!(
                    pack_characters_ready(&existing, &body.engine, std::slice::from_ref(id)),
                    Ok(true)
                )
            });
            let merged = merge_voice_profiles(&existing, &Value::Object(std::mem::take(entries)));
            patch["voices"] = merged.clone();
            merged
        } else {
            existing
        };
        let app_root = self.config.app_root.clone();
        let characters = spec.pack.characters;
        let verify = move |saved: &Value| {
            let current = voice_plan_id(
                &ai_root,
                &app_root,
                &saved["voices"],
                &saved["ttsEngine"],
                &voice_plan["engines"],
            );
            if current != body.plan_id {
                return Err(voice_setup_changed());
            }
            if !pack_characters_ready(&voices, &body.engine, &characters)? {
                return Err(ApiError::new(
                    409,
                    "VOICE_PACK_INCOMPLETE",
                    "声线文件不完整或与已有配置冲突，未改动原声线。请在「本机语音包」核对权重、参考音频和台词后再导入",
                ));
            }
            Ok(())
        };
        // The writer owns the extraction until it publishes the matching
        // config, even if the async caller goes away during the disk write.
        self.patch_checked(patch, verify, move || {
            if let Some((directory, archive, _)) = imported_pack {
                let _ = directory.keep();
                let _ = fs::remove_file(archive);
            }
        })
        .await?;
        self.sync_voice_settings();
        self.native_progress(
            operation,
            json!({
                "stage": "prepared",
                "phase": "prepared",
                "message": format!("{} 已自动准备并启用，可直接进入聊天试听", spec.label),
            }),
        );
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use huiyu_core::zip64::{CD_SIG, EOCD_SIG, LFH_SIG, crc32_table, crc32_update};

    fn build_stored_zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let table = crc32_table();
        let mut out = Vec::new();
        let mut cd = Vec::new();
        for &(name, data) in entries {
            let offset = out.len() as u32;
            let crc = !crc32_update(&table, !0u32, data);
            let name_bytes = name.as_bytes();
            let len = data.len() as u32;
            out.extend_from_slice(&LFH_SIG.to_le_bytes());
            out.extend_from_slice(&20u16.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&crc.to_le_bytes());
            out.extend_from_slice(&len.to_le_bytes());
            out.extend_from_slice(&len.to_le_bytes());
            out.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(name_bytes);
            out.extend_from_slice(data);

            cd.extend_from_slice(&CD_SIG.to_le_bytes());
            cd.extend_from_slice(&20u16.to_le_bytes());
            cd.extend_from_slice(&20u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&crc.to_le_bytes());
            cd.extend_from_slice(&len.to_le_bytes());
            cd.extend_from_slice(&len.to_le_bytes());
            cd.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u16.to_le_bytes());
            cd.extend_from_slice(&0u32.to_le_bytes());
            cd.extend_from_slice(&offset.to_le_bytes());
            cd.extend_from_slice(name_bytes);
        }
        let cd_offset = out.len() as u32;
        let cd_size = cd.len() as u32;
        out.extend_from_slice(&cd);
        out.extend_from_slice(&EOCD_SIG.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
        out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
        out.extend_from_slice(&cd_size.to_le_bytes());
        out.extend_from_slice(&cd_offset.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out
    }

    #[test]
    fn embedded_voice_assets_manifest_validates() {
        let m = voice_assets_manifest().expect("embedded managed-voice-assets.json must be valid");
        assert!(m.engines.contains_key("voxcpm2"));
        assert!(m.engines.contains_key("gpt-sovits-native"));

        // Reject traversal and non-https URLs in manifest
        let bad = VOICE_ASSETS_JSON.replace("https://", "http://");
        assert!(parse_voice_assets(&bad).is_err());
        let bad_path = VOICE_ASSETS_JSON.replace("\"cnhubert.onnx\"", "\"../cnhubert.onnx\"");
        assert!(parse_voice_assets(&bad_path).is_err());
    }

    #[test]
    fn safe_extract_rejects_traversal_and_executables_and_accepts_valid_pack() {
        let tmp = tempfile::tempdir().unwrap();
        let cancel = CancellationToken::new();

        // 1. Path traversal must fail before writing anything.
        let bad_trav = tmp.path().join("trav.zip");
        fs::write(&bad_trav, build_stored_zip(&[("../escape.json", b"{}")])).unwrap();
        let dest = tmp.path().join("out-trav");
        assert!(safe_extract_voice_pack(&bad_trav, &dest, &cancel).is_err());
        assert!(!tmp.path().join("escape.json").exists());

        // 2. Disallowed executable/DLL extension must fail.
        let bad_exe = tmp.path().join("exe.zip");
        fs::write(&bad_exe, build_stored_zip(&[("evil.dll", b"MZ")])).unwrap();
        let dest_exe = tmp.path().join("out-exe");
        assert!(safe_extract_voice_pack(&bad_exe, &dest_exe, &cancel).is_err());
        assert!(!dest_exe.join("evil.dll").exists());

        // 3. Valid voice pack extracts cleanly and non-destructive merge preserves sibling weights.
        let good = tmp.path().join("good.zip");
        let profiles = br#"{"nene":{"displayName":"nene","refAudioPath":"references/nene/ref.wav","promptText":"hi","gptWeightsPath":"models/nene/onnx","sovitsWeightsPath":"models/nene/onnx"}}"#;
        fs::write(
            &good,
            build_stored_zip(&[
                ("profiles.json", profiles),
                ("references/nene/ref.wav", b"RIFF0000WAVE"),
                ("models/nene/onnx/voice.manifest.json", b"{}"),
            ]),
        )
        .unwrap();
        let dest_ok = tmp.path().join("out-ok");
        let found = safe_extract_voice_pack(&good, &dest_ok, &cancel).unwrap();
        assert_eq!(found.len(), 1);
        assert!(dest_ok.join("references/nene/ref.wav").is_file());

        let existing = json!({"nene":{"loraWeightsPath":"E:/old/lora.safetensors"},"custom":{"refAudioPath":"E:/c.wav"}});
        let imported = json!({"nene":{"gptWeightsPath":"E:/new/onnx","refAudioPath":"E:/new/ref.wav"}});
        let merged = merge_voice_profiles(&existing, &imported);
        assert_eq!(merged["nene"]["loraWeightsPath"], "E:/old/lora.safetensors");
        assert_eq!(merged["nene"]["gptWeightsPath"], "E:/new/onnx");
        assert_eq!(merged["custom"]["refAudioPath"], "E:/c.wav");
    }
}
