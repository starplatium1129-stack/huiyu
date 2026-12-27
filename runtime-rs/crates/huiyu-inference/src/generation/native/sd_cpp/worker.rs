//! Bridge application job state and model policy to the independent sd.cpp worker.
mod pipeline;

use super::{Job, server::ServerIdentity, set_progress, set_stage};
use super::super::protocol_error;
use crate::error::Result;
use huiyu_sd_cpp::worker::{Launch, Update};
pub use huiyu_sd_cpp::worker::child;
pub(super) use huiyu_sd_cpp::worker::{Client, Output, ShmOutput};
pub(super) use pipeline::{execute, execute_single_ref};
use serde_json::json;
use std::{collections::BTreeMap, path::{Path, PathBuf}, sync::Arc};

fn closed() -> crate::error::ApiError {
    crate::error::ApiError::new(499, "ABORT_ERR", "独立推理已取消")
}

pub(super) fn launch(
    identity: &ServerIdentity,
    dir: &Path,
    components: &BTreeMap<String, (PathBuf, String)>,
    packed: bool,
    model_args: Option<&str>,
    lora_dir: Option<&Path>,
) -> Result<Launch> {
    let backend_arg = if identity.text_encoder_cpu {
        format!("{},te=cpu", identity.backend)
    } else {
        identity.backend.clone()
    };
    let mut context = json!({
        "backend": backend_arg, "rng_type":"cpu", "flash_attn_mode":"on", "enable_mmap":true,
    });
    for (flag, key) in [
        ("diffusion-model", "diffusion_model_path"),
        ("llm", "llm_path"),
        ("vae", "vae_path"),
    ] {
        let path = &components.get(flag).ok_or_else(protocol_error)?.0;
        context[key] = json!(crate::file_paths::absolute(path)?);
    }
    for (flag, key) in [
        ("tokenizer", "tokenizer"),
        ("llm-vision", "llm_vision_path"),
        ("llm_vision", "llm_vision_path"),
    ] {
        if let Some((path, _)) = components.get(flag) {
            context[key] = json!(crate::file_paths::absolute(path)?);
        }
    }
    if identity.placement.resident() {
        context["eager_load"] = json!(true);
    } else if identity.placement.moss_ttl_secs().is_some() {
        // Reclaim the text encoder when the DiT needs its memory while keeping
        // mmap streaming without forced disk-only offload.
        context["max_vram"] = json!(format!("{}={}", identity.backend, identity.budget_gib));
    } else {
        context["params_backend"] = json!("disk");
        context["disable_prefetch"] = json!(true);
        context["max_vram"] = json!(format!("{}={}", identity.backend, identity.budget_gib));
    }
    if identity.int8_fused {
        if !packed && lora_dir.is_none() {
            context["wtype"] = json!("q8_0");
        }
        context["linear_type"] = json!("dit=i8");
    } else if lora_dir.is_none()
        && super::server::should_use_vulkan_anima_q8(
            &identity.model_id,
            &identity.backend,
            identity.has_loras,
        )
    {
        context["wtype"] = json!("q8_0");
    }
    context["conditioning_cache_size"] = json!(super::server::CONDITIONING_CACHE_SIZE);
    if identity.backend.starts_with("cuda")
        && super::server::should_use_sage_attn(&identity.model_id)
    {
        context["sage_attn"] = json!(true);
    }
    if let Some(args) = model_args {
        context["model_args"] = json!(args);
    }
    let mut loras = BTreeMap::new();
    for entry in &identity.anima_loras {
        let name = entry
            .path
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or_else(protocol_error)?;
        let resolved = match lora_dir {
            Some(dir) => dir.join(name),
            None => entry.path.clone(),
        };
        loras.insert(name.to_owned(), crate::file_paths::absolute(&resolved)?);
    }
    Ok(Launch {
        dir: crate::file_paths::absolute(dir)?,
        backend: identity.backend.clone(),
        context,
        loras,
        weight_residency_ttl_secs: identity.placement.moss_ttl_secs(),
        normal_idle_secs: identity.placement.normal_idle_secs(),
    })
}

async fn observe(job: &Arc<Job>, update: Update) {
    use crate::generation::native::timeline::{Phase, mark};
    match update {
        Update::Progress { step, total, width, height, bytes } => {
            if step == 1 {
                mark(&job.id, Phase::StepOne);
            }
            let frame = (!bytes.is_empty()).then(|| {
                let version = uuid::Uuid::new_v4().simple().to_string();
                let rgba_len = (width as usize).checked_mul(height as usize).and_then(|px| px.checked_mul(4));
                if width > 0 && height > 0 && rgba_len == Some(bytes.len()) {
                    crate::generation::SamplerPreview::rgba(version, width, height, bytes.into(), false)
                } else {
                    crate::generation::SamplerPreview::jpeg(version, bytes.into())
                }
            });
            set_progress(job, step, total, frame).await;
        }
        Update::Decoding => set_stage(job, "decoding").await,
        Update::Timing { sampling_ms, first_step_ms, vae_decode_ms, preview_frames_sent } => {
            mark(&job.id, Phase::WorkerPassComplete);
            let mut state = job.state.lock().await;
            let meta = Arc::make_mut(&mut state.metadata);
            meta["postStepTiming"]["samplingMs"] = json!(sampling_ms);
            if let Some(ms) = first_step_ms {
                meta["postStepTiming"]["firstStepMs"] = json!(ms);
            }
            meta["postStepTiming"]["vaeDecodeMs"] = json!(vae_decode_ms);
            meta["postStepTiming"]["previewFramesSent"] = json!(preview_frames_sent);
        }
    }
}
