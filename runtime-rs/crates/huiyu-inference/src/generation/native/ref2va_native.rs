//! Verified native CUDA Ref2VA engine discovery, pinned file leases,
//! runtime-isolated preflight, and atomic Brotli installation with rollback.
use super::{ApiError, Result, Settings, Value, adapters};
use crate::native_runners::{self, RunnerEngine, RunnerVariant};
use std::fs::File;
use std::path::{Path, PathBuf};
use tokio::process::Command;
use tokio_util::sync::CancellationToken;

pub const EXECUTABLE: &str = native_runners::H3_EXECUTABLE;
const MAX_EXE_BYTES: u64 = 64 * 1024 * 1024;
const MAX_DLL_BYTES: u64 = 512 * 1024 * 1024;
const LIGHTVAE_FP16: (&str, u64) = (
    "accelerators/lightvae-lite-h3-decoder-fp16.safetensors",
    1_624_394_096,
);
const FL2VA_BASE_FILES: &[(&str, u64)] = &[
    ("transformer/comfy.safetensors", 20_970_379_616),
    ("text_encoder/comfy.safetensors", 15_687_142_551),
    ("tokenizer/tokenizer.json", 7_032_403),
    ("audio_vae/comfy.safetensors", 605_254_808),
    ("vae/comfy.safetensors", 5_207_808_496),
    LIGHTVAE_FP16,
];
const FL2VA_TURBO4: (&str, u64) = ("loras/turbo-4.safetensors", 1_956_192_992);
const FL2VA_SLA4: (&str, u64) = (
    "accelerators/minimax_h3_fl2v_turbo_4step_v0.1_768p_sla_comfyui_bf16.safetensors",
    1_956_192_992,
);

#[cfg(all(windows, debug_assertions))]
const DEV_ENGINE: Option<&str> = option_env!("HUIYU_DEV_REF2VA_SHA256");
#[cfg(all(windows, debug_assertions))]
const DEV_FFMPEG: Option<&str> = option_env!("HUIYU_DEV_REF2VA_FFMPEG");
#[cfg(all(windows, debug_assertions))]
const DEV_FFMPEG_HASH: Option<&str> = option_env!("HUIYU_DEV_REF2VA_FFMPEG_SHA256");

pub type Variant = RunnerVariant;

#[cfg(test)]
fn parse_manifest(bytes: &[u8]) -> Option<native_runners::LegacySingleEngineManifest> {
    native_runners::parse_legacy_manifest(bytes)
}

fn disabled() -> bool {
    std::env::var_os("AICS_H3_NATIVE").as_deref() == Some(std::ffi::OsStr::new("0"))
}

/// Pure recipe eligibility check (independent of host binary installation).
pub fn compatible(input: &Value) -> bool {
    let valid_dim = |value: Option<u64>| {
        value.is_some_and(|n| (320..=1344).contains(&n) && n % 32 == 0)
    };
    input["modelId"] == "minimax-h3-ref2va"
        && input["nativeModelFormat"] == "h3-ref2va-comfy-packed-v1"
        && input["h3Decoder"] == "lightvae"
        && input["steps"] == 4
        && input["cfg"].as_f64() == Some(1.0)
        && input["h3VideoShift"].as_f64().unwrap_or(12.0) == 12.0
        && input["negativePrompt"].as_str().is_none_or(str::is_empty)
        && valid_dim(input["width"].as_u64())
        && valid_dim(input["height"].as_u64())
        && matches!(input["frames"].as_u64(), Some(73 | 124 | 243))
        && input["references"].as_array().is_some_and(|refs| {
            (1..=9).contains(&refs.len())
                && refs.iter().all(|item| {
                    item.as_str()
                        .is_some_and(|path| path.to_ascii_lowercase().ends_with(".png"))
                })
        })
        && matches!(input["videoAttention"].as_str(), None | Some("auto" | "sdpa" | "h3-sol"))
}

/// Pure FL2VA (minimax-h3) recipe eligibility check for native huiyu-h3.exe.
pub fn compatible_fl2va(input: &Value) -> bool {
    let valid_dim = |value: Option<u64>| {
        value.is_some_and(|n| (320..=1344).contains(&n) && n % 32 == 0)
    };
    let steps = input
        .get("steps")
        .or_else(|| input.get("turboSteps"))
        .and_then(Value::as_u64);
    input["modelId"] == "minimax-h3"
        && input["nativeModelFormat"]
            .as_str()
            .is_none_or(|fmt| matches!(fmt, "h3-comfy-packed-v1" | "h3-sd-cpp-v1" | "diffusers"))
        && matches!(input["h3Decoder"].as_str(), None | Some("auto" | "lightvae"))
        && steps == Some(4)
        && input["fps"].as_u64().unwrap_or(24) == 24
        && input["cfg"].as_f64().unwrap_or(1.0) == 1.0
        && input["h3VideoShift"].as_f64().unwrap_or(12.0) == 12.0
        && input["negativePrompt"]
            .as_str()
            .or_else(|| input["negative"].as_str())
            .is_none_or(str::is_empty)
        && valid_dim(input["width"].as_u64())
        && valid_dim(input["height"].as_u64())
        && matches!(input["frames"].as_u64(), Some(73 | 124 | 243))
        && matches!(
            input["videoAttention"].as_str(),
            None | Some("auto" | "sdpa" | "h3-sol" | "h3-sla")
        )
}

fn exact_regular_file(path: &Path, expected_len: u64) -> bool {
    std::fs::symlink_metadata(path)
        .is_ok_and(|meta| meta.is_file() && !meta.file_type().is_symlink() && meta.len() == expected_len)
}

fn model_pack_ready(models_root: &Path) -> bool {
    let root = models_root.join("minimax-h3-ref2va");
    adapters::h3_accelerator(&root, "minimax-h3-ref2va", "turbo-4")
        && exact_regular_file(&root.join(LIGHTVAE_FP16.0), LIGHTVAE_FP16.1)
}

fn fl2va_pack_ready(models_root: &Path, need_sla: bool) -> bool {
    let root = models_root.join("minimax-h3");
    let lora = if need_sla { FL2VA_SLA4 } else { FL2VA_TURBO4 };
    FL2VA_BASE_FILES
        .iter()
        .all(|(rel, len)| exact_regular_file(&root.join(rel), *len))
        && exact_regular_file(&root.join(lora.0), lora.1)
}

fn invalid() -> ApiError {
    ApiError::new(
        503,
        "H3_NATIVE_ENGINE_INVALID",
        "原生参考图视频引擎或视频编码器校验未通过",
    )
}

fn pin_exact(path: &Path, expected_bytes: Option<u64>, expected_sha256: Option<&str>, max_bytes: u64) -> Result<File> {
    native_runners::pin_exact_full(
        path,
        expected_bytes,
        expected_sha256,
        max_bytes,
        false,
        &CancellationToken::new(),
    )
    .map_err(|_| invalid())
}

/// Atomically unpack and verify a Brotli-compressed H3 native executable,
/// preserving the prior active revision for rollback.
#[allow(dead_code)]
pub fn install_variant(
    runners: &Path,
    version: &str,
    variant: &Variant,
    archive_path: &Path,
    cancel: &CancellationToken,
) -> Result<PathBuf> {
    native_runners::install_runner_brotli(runners, EXECUTABLE, version, variant, archive_path, cancel)
}

/// Restore the previously active verified revision if the current revision is unavailable.
#[allow(dead_code)]
pub fn rollback_variant(runners: &Path, arch: &str) -> Result<Option<PathBuf>> {
    native_runners::rollback_runner(runners, EXECUTABLE, arch, &CancellationToken::new())
}

struct ResolvedEngine {
    directory: PathBuf,
    engine: PathBuf,
    ffmpeg: PathBuf,
    cuda_dir: Option<PathBuf>,
    leases: Vec<File>,
}

fn resolve_formal(models_root: &Path, app: &Path) -> Option<ResolvedEngine> {
    #[cfg(windows)]
    let capability = super::sd_cpp::cuda_capability()?;
    #[cfg(not(windows))]
    let capability: (i32, i32) = return None;

    let cancel = CancellationToken::new();
    let mut resolved = native_runners::resolve_runner(
        models_root,
        app,
        RunnerEngine::HuiyuH3,
        capability,
        &cancel,
    )
    .or_else(|| {
        let mut local = native_runners::local_h3_runner(app, &cancel)?;
        if let Some(shared) = native_runners::resolve_shared_cuda(models_root, &cancel) {
            local.leases.extend(shared.leases);
            local.cuda_dir = Some(shared.directory);
        }
        Some(local)
    })?;
    let ffmpeg = super::sd_cpp::resolve_ffmpeg().ok()?;
    resolved
        .leases
        .push(pin_exact(&ffmpeg, None, None, MAX_DLL_BYTES).ok()?);
    Some(ResolvedEngine {
        directory: resolved.directory,
        engine: resolved.executable,
        ffmpeg,
        cuda_dir: resolved.cuda_dir,
        leases: resolved.leases,
    })
}

#[cfg(all(windows, debug_assertions))]
fn resolve_dev(models_root: &Path) -> Option<ResolvedEngine> {
    let expected = DEV_ENGINE?;
    let encoder = PathBuf::from(DEV_FFMPEG?);
    let directory = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../runtime/tmp/h3-native")
        .canonicalize()
        .ok()?;
    let engine = directory.join(EXECUTABLE);
    let mut leases = vec![
        pin_exact(&engine, None, Some(expected), MAX_EXE_BYTES).ok()?,
        pin_exact(&encoder, None, DEV_FFMPEG_HASH, MAX_DLL_BYTES).ok()?,
    ];
    let cuda_dir = if let Some(shared) = native_runners::resolve_shared_cuda(models_root, &CancellationToken::new()) {
        leases.extend(shared.leases);
        Some(shared.directory)
    } else {
        None
    };
    Some(ResolvedEngine {
        directory,
        engine,
        ffmpeg: encoder,
        cuda_dir,
        leases,
    })
}

fn resolve(settings: &Settings) -> Option<ResolvedEngine> {
    if disabled() {
        return None;
    }
    let app = super::config::app_root();
    if let Some(formal) = resolve_formal(&settings.models_root, &app) {
        return Some(formal);
    }
    #[cfg(all(windows, debug_assertions))]
    if let Some(dev) = resolve_dev(&settings.models_root) {
        return Some(dev);
    }
    None
}

/// True when a verified native CUDA H3 executable, FFmpeg, and packed Turbo-4 + LightVAE FP16 weights exist.
pub fn runtime_ready(settings: &Settings) -> bool {
    cfg!(windows) && model_pack_ready(&settings.models_root) && resolve(settings).is_some()
}

/// True when huiyu-h3.exe + FFmpeg + minimax-h3 packed FL2VA Turbo-4 + LightVAE FP16 weights exist.
pub fn fl2va_runtime_ready(settings: &Settings) -> bool {
    cfg!(windows) && fl2va_pack_ready(&settings.models_root, false) && resolve(settings).is_some()
}

/// True when minimax-h3 4-step SLA LoRA is also ready alongside the FL2VA native runtime.
pub fn fl2va_sla_ready(settings: &Settings) -> bool {
    cfg!(windows) && fl2va_pack_ready(&settings.models_root, true) && resolve(settings).is_some()
}

pub fn selected(input: &Value, settings: &Settings) -> bool {
    if compatible(input) && runtime_ready(settings) {
        return true;
    }
    if compatible_fl2va(input) {
        let need_sla = input["videoAttention"] == "h3-sla";
        return cfg!(windows)
            && fl2va_pack_ready(&settings.models_root, need_sla)
            && resolve(settings).is_some();
    }
    false
}

const H3_TRUSTED_WEIGHTS: &[(&str, &str)] = &[
    (
        "accelerators/lightvae-lite-h3-decoder-fp16.safetensors",
        "effb1286095dbbd8b9c62300d99ace8d113ad43a53c35fc290d73d219d3e0bde",
    ),
    (
        "audio_vae/comfy.safetensors",
        "8e505d95dd1561d47abd43d4238fd40d9bb1ae9e147ed0a4cba778d76ae4db48",
    ),
    (
        "vae/comfy.safetensors",
        "52a2c8c73583c86e4f41cdcce3a6ad0ea562987bc0bf3d60a0cef5f5c8e60c0e",
    ),
    (
        "vae/comfy.safetensors",
        "7c1f131492e7eddacaac9069a61b81bdd39de5cc96561e677c5eab1cdce5e522",
    ),
    (
        "text_encoder/comfy.safetensors",
        "35a88d51044231fe332301d7a62aa81e3f2cba62febeb446e2c1e3e0ef76f2c6",
    ),
    (
        "transformer_ref/comfy.safetensors",
        "9255f52b6677845ad238f20dfaafa94727053694127ab7f255c048f0f9365779",
    ),
    (
        "accelerators/minimax_h3_ref2v_turbo_4step_v0.1_comfyui_bf16.safetensors",
        "5b9ab5ade15d0775676d01a907268a69a1468dc6033b3b0d3ded5502f3ebb84c",
    ),
    (
        "transformer/comfy.safetensors",
        "e889202c41dafb67b10d67b97f0d8541508036a6090af23425a5c2615d03c47a",
    ),
    (
        "loras/turbo-4.safetensors",
        "c396a9a06f58399e9df9754b18299818d84a2ddd371724ba48fe4a41221437dc",
    ),
    (
        "accelerators/minimax_h3_fl2v_turbo_4step_v0.1_768p_sla_comfyui_bf16.safetensors",
        "5cae6df40a06ea825f85fc8876c9ea1c9692c833a9af07bb8b3bac9ce2a71bac",
    ),
];

pub(super) fn trusted_weight_receipts(model_dir: &Path) -> serde_json::Map<String, Value> {
    let mut receipts = serde_json::Map::new();
    if crate::fast_trust::strict() {
        return receipts;
    }
    for &(rel, sha) in H3_TRUSTED_WEIGHTS {
        let path = model_dir.join(rel);
        let Some(fp) = crate::fast_trust::trusted_fingerprint(&path, sha) else {
            continue;
        };
        let id = fp.file_id();
        let Ok(mtime_ns) = i64::try_from(fp.mtime_ns()) else {
            continue;
        };
        let Ok(changed_100ns) = i64::try_from(fp.changed_ns() / 100) else {
            continue;
        };
        receipts.insert(
            sha.to_owned(),
            serde_json::json!({
                "bytes": fp.bytes(),
                "mtimeNs": mtime_ns,
                "changed100ns": changed_100ns,
                "volume": id.volume,
                "indexLo": id.index as u64,
                "indexHi": (id.index >> 64) as u64,
                "links": id.links,
            }),
        );
    }
    receipts
}

pub(super) fn snapshot_weight_fingerprints(
    model_dir: &Path,
) -> Vec<(PathBuf, &'static str, crate::fast_trust::Fingerprint)> {
    let mut snapshots = Vec::new();
    if crate::fast_trust::strict() {
        return snapshots;
    }
    for &(rel, sha) in H3_TRUSTED_WEIGHTS {
        let path = model_dir.join(rel);
        let Ok(file) = File::open(&path) else {
            continue;
        };
        if let Ok(fp) = crate::fast_trust::Fingerprint::of(&file) {
            snapshots.push((path, sha, fp));
        }
    }
    snapshots
}

pub(super) fn record_verified_weights(
    snapshots: &[(PathBuf, &'static str, crate::fast_trust::Fingerprint)],
    verified_digests: &[String],
) {
    if crate::fast_trust::strict() || verified_digests.is_empty() {
        return;
    }
    for (path, sha, fp) in snapshots {
        if verified_digests.iter().any(|digest| digest == sha) {
            crate::fast_trust::record_verified(path, sha, fp);
        }
    }
}

pub(super) fn command(settings: &Settings) -> Result<(Command, Vec<File>)> {
    let resolved = resolve(settings).ok_or_else(invalid)?;
    let mut command = Command::new(&resolved.engine);
    if let Some(cuda_dir) = &resolved.cuda_dir {
        native_runners::apply_shared_cuda_env(&mut command, cuda_dir);
    }
    // Budget "0" lets huiyu-h3.exe compute a safe VRAM budget from live free memory.
    command
        .current_dir(&resolved.directory)
        .arg(&resolved.ffmpeg)
        .arg("0");
    Ok((command, resolved.leases))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use sha2::{Digest, Sha256};
    use std::io::Write;

    #[test]
    fn recipe_coverage_accepts_multi_ref_and_all_supported_canvases() {
        let base = json!({
            "modelId": "minimax-h3-ref2va",
            "nativeModelFormat": "h3-ref2va-comfy-packed-v1",
            "h3Decoder": "lightvae",
            "steps": 4,
            "cfg": 1.0,
            "h3VideoShift": 12.0,
            "width": 480,
            "height": 832,
            "frames": 124,
            "references": ["a.png", "b.PNG"],
            "videoAttention": "auto"
        });
        assert!(compatible(&base));

        let mut nine_refs = base.clone();
        nine_refs["references"] = json!((0..9).map(|i| format!("r{i}.png")).collect::<Vec<_>>());
        nine_refs["frames"] = json!(243);
        assert!(compatible(&nine_refs));

        let mut ten_refs = base.clone();
        ten_refs["references"] = json!((0..10).map(|i| format!("r{i}.png")).collect::<Vec<_>>());
        assert!(!compatible(&ten_refs));

        let mut jpg = base.clone();
        jpg["references"] = json!(["a.jpg"]);
        assert!(!compatible(&jpg));

        let mut hd_shift = base.clone();
        hd_shift["h3VideoShift"] = json!(6.0);
        assert!(!compatible(&hd_shift));

        let mut non_empty_neg = base.clone();
        non_empty_neg["negativePrompt"] = json!("blurry");
        assert!(!compatible(&non_empty_neg));
    }

    #[test]
    fn fl2va_recipe_eligibility_accepts_4step_and_rejects_fallback_cases() {
        let base = json!({
            "modelId": "minimax-h3",
            "nativeModelFormat": "h3-comfy-packed-v1",
            "h3Decoder": "lightvae",
            "steps": 4,
            "fps": 24,
            "cfg": 1.0,
            "h3VideoShift": 12.0,
            "width": 480,
            "height": 832,
            "frames": 73,
            "videoAttention": "auto"
        });
        assert!(compatible_fl2va(&base));

        for attn in ["sdpa", "h3-sol", "h3-sla"] {
            let mut m = base.clone();
            m["videoAttention"] = json!(attn);
            assert!(compatible_fl2va(&m), "expected {attn} to be eligible");
        }

        let mut sage = base.clone();
        sage["videoAttention"] = json!("sage");
        assert!(!compatible_fl2va(&sage));

        let mut steps8 = base.clone();
        steps8["steps"] = json!(8);
        assert!(!compatible_fl2va(&steps8));

        let mut original_vae = base.clone();
        original_vae["h3Decoder"] = json!("original");
        assert!(!compatible_fl2va(&original_vae));

        let mut neg = base.clone();
        neg["negative"] = json!("blurry");
        assert!(!compatible_fl2va(&neg));
    }

    #[test]
    fn manifest_rejects_traversal_and_bad_digests() {
        let good_hash = "a".repeat(64);
        let valid = json!({
            "schemaVersion": 1,
            "version": "1.4.0",
            "variants": [{
                "architecture": "sm89",
                "bytes": 1024,
                "sha256": good_hash,
                "archiveBytes": 512,
                "archiveSha256": good_hash,
                "dlls": [{"name": "cublas64_12.dll", "bytes": 2048, "sha256": good_hash}]
            }]
        });
        assert!(parse_manifest(valid.to_string().as_bytes()).is_some());

        let traversal = valid.to_string().replace("cublas64_12.dll", "..\\evil.dll");
        assert!(parse_manifest(traversal.as_bytes()).is_none());

        let bad_arch = valid.to_string().replace("sm89", "sm75");
        assert!(parse_manifest(bad_arch.as_bytes()).is_none());
    }

    #[test]
    fn executable_lease_rejects_wrong_hash_and_prevents_replacement() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("huiyu-h3.exe");
        std::fs::write(&path, b"MZfirst").unwrap();
        let digest = hex::encode(Sha256::digest(b"MZfirst"));
        assert!(pin_exact(&path, Some(7), Some("0".repeat(64).as_str()), MAX_EXE_BYTES).is_err());
        let guard = pin_exact(&path, Some(7), Some(&digest), MAX_EXE_BYTES).unwrap();
        #[cfg(windows)]
        assert!(std::fs::write(&path, b"MZsecond").is_err());
        drop(guard);
        std::fs::write(&path, b"MZsecond").unwrap();
        assert!(pin_exact(&path, Some(7), Some(&digest), MAX_EXE_BYTES).is_err());
    }

    #[test]
    fn install_and_rollback_verify_brotli_pe_header_and_sha256() {
        let temp = tempfile::tempdir().unwrap();
        let runners = temp.path().join("runners");
        let cancel = CancellationToken::new();

        let pack = |payload: &[u8], name: &str| {
            let mut compressed = Vec::new();
            {
                let mut writer = brotli::CompressorWriter::new(&mut compressed, 4096, 5, 22);
                writer.write_all(payload).unwrap();
            }
            let archive = temp.path().join(name);
            std::fs::write(&archive, &compressed).unwrap();
            let variant = Variant {
                architecture: "sm89".into(),
                bytes: payload.len() as u64,
                sha256: hex::encode(Sha256::digest(payload)),
                archive_bytes: compressed.len() as u64,
                archive_sha256: hex::encode(Sha256::digest(&compressed)),
                dlls: vec![],
            };
            (archive, variant)
        };

        let (a1, v1) = pack(b"MZ-h3-v1-payload", "v1.br");
        let exe1 = install_variant(&runners, "1.4.0", &v1, &a1, &cancel).unwrap();
        assert!(exe1.is_file());

        let (a2, v2) = pack(b"MZ-h3-v2-payload", "v2.br");
        let exe2 = install_variant(&runners, "1.4.1", &v2, &a2, &cancel).unwrap();
        assert!(exe2.is_file());
        assert_eq!(native_runners::read_pointer(&runners.join("sm89/active.json")).unwrap().sha256, v2.sha256);
        assert_eq!(native_runners::read_pointer(&runners.join("sm89/previous.json")).unwrap().sha256, v1.sha256);

        let rolled = rollback_variant(&runners, "sm89").unwrap().unwrap();
        assert_eq!(rolled, exe1);
        assert_eq!(native_runners::read_pointer(&runners.join("sm89/active.json")).unwrap().sha256, v1.sha256);

        // Non-PE payloads must be rejected even with matching SHA-256.
        let (bad_archive, bad_variant) = pack(b"NOT-A-PE-HEADER", "bad.br");
        assert!(install_variant(&runners, "1.4.2", &bad_variant, &bad_archive, &cancel).is_err());
    }
}
