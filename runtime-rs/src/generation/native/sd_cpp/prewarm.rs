use super::*;

pub(in super::super) async fn prewarm_sd_cpp(inner: &Arc<Inner>, plan: &Plan, cancel: &CancellationToken) -> Result<Value> {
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
        let (placement, budget_gib) = if moss {
            let total = cuda_vram_bytes(&installed.backend);
            let placement = WeightPlacement::moss(&installed.backend, &settings.adapter_memory_policy, Some(diffusion_bytes), total);
            let budget = spec["vramBudgetGiB"].as_u64().unwrap_or(8);
            let preferred = MossMemory::fit(placement, budget, total, None, reserve);
            let fitted = MossMemory::fit(placement, budget, total, Some(available), reserve);
            // An explicit draw can use a lower budget. Speculative warming yields
            // when there is not enough headroom for the preferred placement.
            if fitted != preferred || fitted.placement == WeightPlacement::Disk {
                return Ok(None);
            }
            (fitted.placement, fitted.budget_gib)
        } else {
            if available < anima_minimum_vram(&model, diffusion_bytes, int8_fused).saturating_add(reserve) {
                return Ok(None);
            }
            (WeightPlacement::AnimaResident, spec["vramBudgetGiB"].as_u64().unwrap_or(8))
        };
        let weights = components.values().map(|(path, sha)| Ok(WeightIdentity {
            path: path.clone(), sha256: sha.clone(), mtime_ns: file_mtime_ns(path)?,
        })).collect::<Result<Vec<_>>>()?;
        let identity = ServerIdentity {
            runner: runner.clone(), backend: installed.backend.clone(), model_id: model, weights,
            budget_gib, placement,
            int8_fused, has_loras: !loras.is_empty(), anima_loras: identify_loras(&settings.loras_root, &loras, &token)?,
            text_encoder_cpu: false,
        };
        Ok(Some((runner, installed, components, identity)))
    });
    let resolved = tokio::select! {
        biased;
        _ = cancel.cancelled() => return Ok(json!({"state":"skipped"})),
        result = resolve => result.map_err(|_| ApiError::new(503, "PREWARM_UNAVAILABLE", "预热模型准备未完成"))??,
    };
    let Some((runner, installed, components, identity)) = resolved else { return Ok(json!({"state":"skipped"})); };
    // The pinned server initializes its inference graph on the first request.
    // A single small in-memory pass loads the same model and adapters, with no job or result published by Huiyu.
    let side = if moss { 512 } else { 256 };
    let idle_seconds = if identity.placement == WeightPlacement::MossStaged { MOSS_STAGED_TTL_SECS } else { 45 };
    let mut payload = image_payload(&json!({"input":{
        "prompt":"simple shapes", "negativePrompt":"", "seed":1,
        "width":side,"height":side,"steps":1,"cfg":1.0,"sampler":"euler","scheduler":"simple"
    }}), spec, Vec::new(), &plan.loras, identity.placement == WeightPlacement::AnimaResident)?;
    payload.as_object_mut().expect("image payload").remove("preview");
    payload.as_object_mut().expect("image payload").remove("preview_interval");

    let mut server = spawn_server(&inner.native, None, runner, &installed, &components, identity,
        false, false, None, cancel, spec["modelArgs"].as_str(), &plan.settings.loras_root, &plan.loras,
        &inner.config.runtime_root).await?;
    let primed = prime(&server, &payload, cancel).await;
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

async fn prime(server: &SdCppServer, payload: &Value, cancel: &CancellationToken) -> bool {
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

pub(super) fn valid_job_id(id: &str) -> bool {
    id.starts_with("job_") && id.len() <= 64
        && id.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn anima_prewarm_follows_the_pinned_servers_job_id_format() {
        assert!(valid_job_id("job_19b244648e5_00000001"));
        assert!(!valid_job_id("job_1234/../../models"));
    }
}
