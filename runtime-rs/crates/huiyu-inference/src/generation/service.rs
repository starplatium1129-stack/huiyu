use super::*;

pub(super) async fn submit(
    inner: Arc<Inner>,
    prepared: Prepared,
    owner: String,
    hooks: Option<Arc<dyn ExecutionHooks>>,
) -> Result<Value> {
    if inner.closed.load(Ordering::Relaxed) || inner.cancel.is_cancelled() {
        return Err(closed());
    }
    if owner.is_empty() {
        return Err(ApiError::new(401, "UNAUTHORIZED", "生成任务需要有效所有者"));
    }
    // Image/video services have already protected the admitted originals.
    // Dependency waits own neither a GPU slot nor a provider submission intent.
    let priority = if prepared.provider() == "native" && let Some(hooks) = &hooks {
        hooks.ready_to_queue().await?
    } else {
        Default::default()
    };
    snapshots::initialize(inner.clone()).await?;
    let job = jobs::create(prepared, owner, hooks);
    inner
        .state
        .lock()
        .await
        .jobs
        .insert(job.id.clone(), job.clone());
    if let Err(error) = snapshots::save(&inner, &job).await {
        eprintln!("generation snapshot: {}", error.code);
    }
    if let Some(hooks) = &job.hooks
        && let Err(error) = hooks
            .checkpoint(
                json!({"gatewayJobId":job.id,"provider":job.provider,"effectiveInput":job.input.as_ref()}),
            )
            .await
    {
        jobs::remove(&inner, &job).await;
        return Err(error);
    }
    if inner.closed.load(Ordering::Relaxed) {
        jobs::remove(&inner, &job).await;
        return Err(closed());
    }
    if let Some(archive) = inner.archive_for(&job)
        && let Err(error) = archive.register(&job).await
    {
        jobs::fail(&job, error, false).await;
        return jobs::public(&job).await;
    }
    if job.provider == "native" {
        native::submit(inner.clone(), job.clone(), priority).await;
    } else {
        comfy::submit(inner.clone(), job.clone()).await?;
    }
    jobs::public(&job).await
}

pub(super) async fn status(inner: Arc<Inner>) -> Result<Value> {
    let comfy_online = probe::comfy_status(&inner, &inner.cancel).await;
    let root = inner.config.ai_workspace_root.join("ComfyUI/models");
    let local = tokio::task::spawn_blocking(move || resources::local_status(root, comfy_online))
        .await
        .map_err(|_| ApiError::new(503, "SD_STATUS_UNAVAILABLE", "生成资源状态暂不可用"))?;
    let comfy = local.comfy;
    let mut hires = Vec::new();
    if comfy {
        hires.push("Auto");
        hires.extend(local.upscalers);
        hires.extend(["Latent", "Latent (nearest-exact)"]);
    }
    let jobs = inner
        .state
        .lock()
        .await
        .jobs
        .values()
        .cloned()
        .collect::<Vec<_>>();
    let mut comfy_pending = 0;
    for job in jobs {
        if job.state.lock().await.permit.is_some() {
            comfy_pending += 1;
        }
    }
    Ok(json!({
        "online": comfy, "provider": comfy.then_some("comfy"),
        "webuiOnline": false, "comfyFallbackOnline": comfy,
        "checkpoint": if comfy { constants::CHECKPOINT } else { "" },
        "samplers": [], "schedulers": [], "models": [], "loras": local.loras,
        "capabilities": {
            "basic": comfy, "hires": comfy, "hiresUpscalers": hires,
            "faceDetailer": false, "superResModel": local.super_res
        },
        "pending": constants::MAX_PENDING - inner.admission.available_permits(),
        "maxPending": constants::MAX_PENDING, "webuiPending": 0, "comfyPending": comfy_pending
    }))
}

pub(super) async fn close(inner: Arc<Inner>) {
    if inner.closed.swap(true, Ordering::Relaxed) {
        inner.tasks.wait().await;
        inner.decoder.close().await;
        inner.native.close().await;
        return;
    }
    inner.admission.close();
    inner.cancel.cancel();
    inner.tasks.close();
    inner.tasks.wait().await;
    inner.decoder.close().await;
    inner.native.close().await;
    let monitor = inner
        .initialized
        .get()
        .and_then(|initialized| initialized.progress.lock().unwrap().take());
    if let Some(monitor) = monitor {
        monitor.close().await;
    }
    let jobs = std::mem::take(&mut inner.state.lock().await.jobs);
    for job in jobs.values() {
        let preserve = job.provider == "native" && job.state.lock().await.collection_pending;
        if !preserve {
            jobs::discard_output(job).await;
        }
        job.state.lock().await.release_capacity();
        if !preserve {
            snapshots::remove(&inner, &job.id).await;
        }
    }
}
