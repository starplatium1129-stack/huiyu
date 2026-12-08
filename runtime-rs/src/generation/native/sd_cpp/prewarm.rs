use super::super::{Engine, Inner, Plan, adapters, protocol_error};
use super::leases::{WeightIdentity, file_mtime_ns, identify_loras, resolve_resources};
use super::payload::image_payload;
use super::server::{
    MOSS_STAGED_TTL_SECS, MossMemory, ReusePolicy, SdCppServer, ServerIdentity, WeightPlacement,
    accepted_job_path, anima_activation_reserve, anima_minimum_vram, cancel_server_job,
    cuda_free_bytes, cuda_vram_bytes, job_poll_path, moss_activation_reserve,
    should_use_anima_int8, spawn_server,
};
use crate::error::{ApiError, Result};
use serde_json::{Value, json};
use std::{
    sync::{Arc, atomic::Ordering},
    time::{Duration, Instant},
};
use tokio_util::sync::CancellationToken;

// The old context still holds VRAM during selection. First reject budgets
// impossible on this device, then check the actual free bytes after handoff.
#[derive(Clone, Copy)]
enum WarmBudget {
    Anima(u64),
    Moss { preferred: MossMemory, total: Option<u64>, reserve: u64 },
}

impl WarmBudget {
    fn fits(self, free: u64) -> bool {
        match self {
            Self::Anima(required) => free >= required,
            Self::Moss { preferred, total, reserve } => {
                preferred.placement != WeightPlacement::Disk
                    && MossMemory::fit(preferred.placement, preferred.budget_gib, total, Some(free), reserve) == preferred
            }
        }
    }
}

pub(in super::super) async fn prewarm_sd_cpp(
    inner: &Arc<Inner>, plan: &Plan, has_idle_model: bool, cancel: &CancellationToken,
) -> Result<Value> {
    let model_id = plan.input["modelId"].as_str().ok_or_else(protocol_error)?;
    let spec = adapters::model(model_id)
        .filter(|spec| matches!(spec["family"].as_str(), Some("anima" | "moss-image")) && adapters::is_sd_cpp(spec))
        .ok_or_else(protocol_error)?;
    let moss = spec["family"] == "moss-image";
    if (!moss && plan.settings.memory_policy == "offload") || cancel.is_cancelled() {
        return Ok(json!({"state":"skipped"}));
    }
    let settings = plan.settings.clone();
    let model_dir = plan.model_dir.clone();
    let model = model_id.to_owned();
    let loras = plan.loras.clone();
    let reserve = if moss { moss_activation_reserve(&plan.input) } else { anima_activation_reserve(&plan.input) };
    let token = cancel.clone();
    let resolve = tokio::task::spawn_blocking(move || -> Result<_> {
        let (runner, installed, components) = resolve_resources(&settings.models_root, &model_dir, &model, None)?;
        let Some(available) = cuda_free_bytes(&installed.backend) else { return Ok(None); };
        let diffusion_bytes = components.get("diffusion-model")
            .and_then(|(path, _)| path.metadata().ok()).map_or(0, |meta| meta.len());
        let int8_fused = should_use_anima_int8(spec, &installed.backend, !loras.is_empty());
        let total = if moss || has_idle_model { cuda_vram_bytes(&installed.backend) } else { None };
        let budget = spec["vramBudgetGiB"].as_u64().unwrap_or(8);
        let (placement, budget_gib, warm_budget) = if moss {
            let placement = WeightPlacement::moss(&installed.backend, &settings.adapter_memory_policy, Some(diffusion_bytes), total);
            let preferred = MossMemory::fit(placement, budget, total, None, reserve);
            (preferred.placement, preferred.budget_gib, WarmBudget::Moss { preferred, total, reserve })
        } else {
            let required = anima_minimum_vram(&model, diffusion_bytes, int8_fused).saturating_add(reserve);
            (WeightPlacement::AnimaResident, budget, WarmBudget::Anima(required))
        };
        if !warm_budget.fits(if has_idle_model { total.unwrap_or(0) } else { available }) {
            return Ok(None);
        }
        let weights = components.values().map(|(path, sha)| Ok(WeightIdentity {
            path: path.clone(), sha256: sha.clone(), mtime_ns: file_mtime_ns(path)?,
        })).collect::<Result<Vec<_>>>()?;
        let identity = ServerIdentity {
            runner: runner.clone(), backend: installed.backend.clone(), model_id: model, weights,
            budget_gib, placement,
            int8_fused, has_loras: !loras.is_empty(), anima_loras: identify_loras(&settings.loras_root, &loras, &token)?,
            text_encoder_cpu: false,
        };
        Ok(Some((runner, installed, components, identity, warm_budget)))
    });
    let resolved = tokio::select! {
        biased;
        _ = cancel.cancelled() => return Ok(json!({"state":"skipped"})),
        result = resolve => result.map_err(|_| ApiError::new(503, "PREWARM_UNAVAILABLE", "预热模型准备未完成"))??,
    };
    let Some((runner, installed, components, identity, warm_budget)) = resolved else { return Ok(json!({"state":"skipped"})); };
    let idle_seconds = if identity.placement == WeightPlacement::MossStaged { MOSS_STAGED_TTL_SECS } else { 45 };
    if has_idle_model {
        if cancel.is_cancelled() { return Ok(json!({"state":"skipped"})); }
        let reuse = match warm_budget {
            WarmBudget::Anima(_) => ReusePolicy::Anima(reserve),
            WarmBudget::Moss { total, .. } => ReusePolicy::Moss { reserve, total },
        };
        if let Some(server) = inner.native.take_sd_cpp(&identity, reuse).await? {
            let ttl = if server.completed > 0 { 600 } else { idle_seconds };
            Engine::retain_sd_cpp(inner.clone(), server, Duration::from_secs(ttl)).await;
            return Ok(json!({"state":"ready"}));
        }
        // UltraSharp can share the previous Anima context. Release its idle
        // weights before measuring how much room the replacement has.
        if super::upscaler_resident() {
            super::release_upscaler().await;
        }
        inner.native.gpu_owned.store(false, Ordering::SeqCst);
        if cancel.is_cancelled() || cuda_free_bytes(&identity.backend).is_none_or(|free| !warm_budget.fits(free)) {
            return Ok(json!({"state":"skipped"}));
        }
    }
    // The pinned server initializes its inference graph on the first request.
    // A single small in-memory pass loads the same model and adapters, with no job or result published by Huiyu.
    let side = if moss { 512 } else { 256 };
    let mut payload = image_payload(&json!({"input":{
        "prompt":"simple shapes", "negativePrompt":"", "seed":1,
        "width":side,"height":side,"steps":1,"cfg":1.0,"sampler":"euler","scheduler":"simple"
    }}), spec, Vec::new(), &plan.loras, identity.placement == WeightPlacement::AnimaResident)?;
    payload.as_object_mut().expect("image payload").remove("preview");
    payload.as_object_mut().expect("image payload").remove("preview_interval");

    let mut server = spawn_server(&inner.native, None, runner, &installed, &components, identity,
        false, false, None, cancel, spec["modelArgs"].as_str(), &plan.settings.loras_root, &plan.loras,
        &inner.config.runtime_root).await?;
    let primed = prime(&mut server, &payload, cancel).await;
    if !primed || cancel.is_cancelled() {
        server.stop().await?;
        return Ok(json!({"state":"skipped"}));
    }
    server.last_image_at = Some(Instant::now());
    server.prewarmed = true;
    server.model_loaded = true;
    inner.native.gpu_owned.store(true, Ordering::SeqCst);
    Engine::retain_sd_cpp(inner.clone(), server, Duration::from_secs(idle_seconds)).await;
    Ok(json!({"state":"ready"}))
}

async fn prime(server: &mut SdCppServer, payload: &Value, cancel: &CancellationToken) -> bool {
    #[cfg(windows)]
    if let Some(worker) = server.worker.as_mut() {
        return worker.generate(None, payload, None, &[], None, cancel).await.is_ok();
    }
    let accepted = tokio::select! {
        biased;
        _ = cancel.cancelled() => return false,
        response = server.request_json(reqwest::Method::POST, "/sdcpp/v1/img_gen", Some(payload), Duration::from_secs(4)) => response,
    };
    let Ok(accepted) = accepted else { return false; };
    let Ok(path) = accepted_job_path(&accepted) else { return false; };
    let poll = job_poll_path(&path, "result=status", None);
    let observe = async {
        loop {
            let Ok(state) = server.request_json(reqwest::Method::GET, &poll, None, Duration::from_secs(4)).await else { return false; };
            match state["status"].as_str() {
                Some("completed") => return true,
                Some("failed" | "cancelled") => return false,
                _ => tokio::time::sleep(Duration::from_millis(150)).await,
            }
        }
    };
    tokio::select! {
        biased;
        _ = cancel.cancelled() => { cancel_server_job(server, &path).await; false },
        result = observe => result,
    }
}

#[cfg(test)]
mod tests {
    use super::super::server::GIB;
    use super::*;

    #[test]
    fn prewarm_preserves_the_preferred_placement_and_activation_headroom() {
        let moss = |placement, reserve| {
            let total = Some(16 * GIB);
            let preferred = MossMemory::fit(placement, 8, total, None, reserve);
            WarmBudget::Moss { preferred, total, reserve }
        };
        let staged = moss(WeightPlacement::MossStaged, GIB);
        assert!(staged.fits(13 * GIB));
        assert!(!staged.fits(13 * GIB - 1));
        assert!(!moss(WeightPlacement::MossStaged, 2 * GIB).fits(13 * GIB));
        assert!(!moss(WeightPlacement::MossResident, GIB).fits(14 * GIB));
        assert!(moss(WeightPlacement::MossResident, GIB).fits(15 * GIB));
        assert!(!moss(WeightPlacement::Disk, GIB).fits(16 * GIB));
        assert!(!WarmBudget::Anima(13 * GIB).fits(12 * GIB));
    }
}
