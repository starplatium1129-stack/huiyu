//! Direct Rust runner for resident `sd-server.exe` CUDA/Vulkan inference (zero Python).

#[cfg(windows)]
mod ada;
#[cfg(windows)]
mod cuda_ext;
#[cfg(windows)]
mod anima_convrot;
mod anima_inpaint;
mod anima_rcas;
#[cfg(windows)]
use huiyu_sd_cpp::upscale as ffi_upscale;
mod leases;
mod media;
mod moss_memory;
mod payload;
mod prewarm;
mod server;
#[cfg(windows)]
pub mod worker;
#[cfg(test)]
mod tests;
pub mod upscale;

use super::{
    Completion, Engine, Execution, Inner, Job, Output, Plan, RunFiles, adapters, closed, observations, output,
    manga_screen_rs::RewriteImage, protocol_error, results, stage_text,
};
use crate::error::{ApiError, Result};
use image::DynamicImage;
use serde_json::{Value, json};
use std::{
    path::Path,
    sync::{Arc, atomic::{AtomicBool, Ordering}},
    time::{Duration, Instant},
};
use tokio_util::sync::CancellationToken;

pub use leases::{lora_path, parse_lora_prompt};
pub use moss_memory::{MossVramUsage, moss_runtime_snapshot, moss_runtime_snapshot_with_usage};
pub(super) use leases::{WeightIdentity, reject_reparse_chain};
use leases::{file_mtime_ns, identify_loras, resolve_resources};
pub(super) use media::{open_still_image, resolve_ffmpeg};
use media::encode_fast_png;
use payload::{
    ImagePassOutput, MOSS_CORRUPTED_OUTPUT_CODE, Png, execute_image, execute_image_pass, execute_video,
    graph_budget, h3_turbo_prompt, image_payload, run_moss_upscale, upscale_anima_result,
    wan_tile_pixels,
};
#[cfg(windows)]
pub(super) use prewarm::prepare_anima_weights;
pub(super) use prewarm::prewarm_sd_cpp;
use prewarm::{ConditioningCacheProbe, ConditioningLookup};
pub use server::{cuda_free_bytes, cuda_vram_bytes, primary_gpu_memory};
#[cfg(windows)]
pub fn cuda_capability() -> Option<(i32, i32)> {
    server::cuda_device("cuda0").and_then(|device| device.capability)
}
pub(super) use server::{ReusePolicy, SdCppServer, ServerIdentity};
pub(super) use moss_memory::wait_for_moss_pressure;
use moss_memory::{MossMemory, moss_activation_reserve};
use server::{
    WeightPlacement, anima_activation_reserve, anima_minimum_vram, fit_anima_budget,
    should_use_anima_int8, should_use_resident_vram, spawn_server, supports_gpu_memory,
};

pub(super) async fn release_upscaler() {
    #[cfg(windows)]
    let _ = tokio::task::spawn_blocking(ffi_upscale::evict_resident).await;
}

pub(super) fn upscaler_resident() -> bool {
    #[cfg(windows)]
    return ffi_upscale::active_or_resident();
    #[cfg(not(windows))]
    false
}

async fn set_stage(job: &Job, stage: &str) {
    if let Ok(text) = stage_text(&json!({"stage": stage})) {
        {
            let mut state = job.state.lock().await;
            if state.status == "running" {
                state.current_node = Some(stage.to_owned());
                state.progress_text = text;
            }
        }
        job.bump_events();
        if let Some(hooks) = &job.hooks {
            hooks.progress_changed();
        }
    }
}

async fn set_progress(job: &Arc<Job>, step: u64, total: u64, preview: Option<crate::generation::SamplerPreview>) {
    if total == 0 {
        return;
    }
    {
        let mut state = job.state.lock().await;
        if state.status == "running" {
            if let Some(url) = preview {
                state.preview = Some(url);
            }
            state.progress = Some((step.min(total) as f64) / (total as f64));
            state.progress_text = format!("独立推理 {}/{}", step.min(total), total);
        }
    }
    job.bump_events();
    if let Some(hooks) = &job.hooks {
        hooks.progress_changed();
    }
}

pub(super) async fn begin_job(job: &Job, first_attempt: bool) -> Result<()> {
    {
        let mut state = job.state.lock().await;
        if state.status == "cancelling" {
            return Err(ApiError::new(499, "ABORT_ERR", "独立推理已取消"));
        }
        state.status = "running".into();
        state.upstream_id = job.id.clone();
        state.progress_text = "独立推理准备生成".into();
    }
    if first_attempt && let Some(hooks) = &job.hooks {
        hooks.observed(job.id.clone(), json!({"gatewayJobId": job.id, "provider": "native"})).await?;
    }
    Ok(())
}

pub(super) async fn manga_rewrite(
    inner: &Arc<Inner>,
    job: &Arc<Job>,
    plan: &Plan,
    request: &Value,
    files: &Arc<RunFiles>,
    output: &Path,
    cancel: &CancellationToken,
) -> Result<(RewriteImage, Value)> {
    let start = Instant::now();
    set_stage(job, "manga_rewrite").await;
    inner.native.release_idle().await;
    let rewrite = request["input"]["rewrite"].clone();
    let id = "qwen-image-2.1-manga-int8";
    if rewrite["modelId"] != id { return Err(protocol_error()); }
    let spec = adapters::model(id).ok_or_else(protocol_error)?;
    let path = super::manga_screen_rs::request_path(request, "inputImagePath")?;
    let root = plan.settings.models_root.clone();
    let directory = plan.model_dir.clone();
    let keep = files.clone();
    let execution_cancel = cancel.clone();
    let (runner, variant, components, weights, rgb) = tokio::task::spawn_blocking(move || -> Result<_> {
        let rgb = super::manga_screen_rs::rewrite_input(keep.open_input(&path)?, &rewrite)?;
        crate::onnx_runtime::stopped(&execution_cancel)?;
        let (runner, variant, components) = resolve_resources(&root, &directory, id, None)?;
        let weights = components.values().map(|(path, sha)| Ok(WeightIdentity {
            path: path.clone(), sha256: sha.clone(), mtime_ns: file_mtime_ns(path)?,
        })).collect::<Result<_>>()?;
        Ok((runner, variant, components, weights, rgb))
    }).await.map_err(|_| protocol_error())??;
    crate::onnx_runtime::stopped(cancel)?;
    let mut data = request["input"]["rewrite"].clone();
    data["steps"] = spec["steps"].clone();
    data["cfg"] = spec["cfg"].clone();
    let identity = ServerIdentity {
        runner: runner.clone(), backend: variant.backend.clone(), model_id: id.into(),
        weights, budget_gib: spec["vramBudgetGiB"].as_u64().ok_or_else(protocol_error)?,
        placement: WeightPlacement::Disk,
        int8_fused: false,
        has_loras: false,
        anima_loras: Vec::new(),
        text_encoder_cpu: false,
    };
    let control = inner.control();
    let (reused, mut server) = match inner.native.take_sd_cpp(&identity, ReusePolicy::Exact, control.as_ref(), cancel).await? {
        Some(server) => {
            *server.current_temp.lock().unwrap_or_else(|error| error.into_inner()) = Some(files.clone());
            (true, server)
        }
        None => (false, spawn_server(&inner.native, Some(job), runner, &variant, &components, identity,
            false, false, Some(files.clone()), cancel, spec["modelArgs"].as_str(), &plan.settings.loras_root,
            &[], &inner.config.cache_root(), &inner.config.sdcpp_tmp_root()).await?),
    };
    if let Some(hooks) = &job.hooks
        && let Err(error) = hooks.native_worker(job.id.clone(), server.pid).await
    {
        server.stop().await?;
        return Err(error);
    }
    let used_worker = server.uses_worker();
    let result = if used_worker {
        #[cfg(windows)]
        {
            let payload = image_payload(&json!({"input": data}), spec, Vec::new(), &[], false)?;
            worker::execute_single_ref(&mut server, job, &payload, &[rgb], cancel)
                .await
                .map(RewriteImage::Pixels)
        }
        #[cfg(not(windows))]
        unreachable!()
    } else {
        let encoded = tokio::task::spawn_blocking(move || encode_fast_png(&DynamicImage::ImageRgb8(rgb)))
            .await
            .map_err(|_| protocol_error())??;
        let mut payload = image_payload(&json!({"input": data}), spec, vec![encoded], &[], false)?;
        execute_image_pass(&mut server, job, &mut payload, Some(output), ImagePassOutput::Original, cancel)
            .await
            .map(|_| RewriteImage::File(output.to_owned()))
    };
    let mut observation = json!({
        "adapter": id, "runner": "sd-cpp", "device": if variant.backend == "cuda0" { "cuda+cpu" } else { "vulkan+cpu" },
        "modelSha256": components["diffusion-model"].1, "modelReused":reused, "resultReused":false,
        "elapsedSeconds":start.elapsed().as_secs_f64(),
    });
    if used_worker {
        observation["imageTransport"] = json!("sd-cpp-shm-v1");
    }
    if result.is_ok() && !cancel.is_cancelled() && plan.input["autoLines"] != true {
        server.model_loaded = true;
        server.current_temp.lock().unwrap_or_else(|error| error.into_inner()).take();
        Engine::retain_sd_cpp(inner.clone(), server, Duration::from_secs(600)).await;
    } else {
        server.stop().await?;
        inner.native.queue.resident(None);
    }
    result.map(|image| (image, observation))
}

async fn validate_generated_png(
    bytes: &Arc<Vec<u8>>, from_rgb: bool, cancel: &CancellationToken,
) -> Result<()> {
    // Only the in-process encoder consumed validated RGB. Every other
    // transport (or unexpected signature) still requires a full decode.
    if from_rgb && crate::image_decode::sniff(bytes).is_some_and(|(mime, _)| mime == "image/png") {
        return Ok(());
    }
    crate::image_decode::validate_png_bytes(bytes.clone(), None, cancel).await
}

pub(super) async fn run_attempt(
    inner: &Arc<Inner>,
    job: &Arc<Job>,
    token: &CancellationToken,
    request: &Value,
    files: &Arc<RunFiles>,
    output: &Path,
    first_attempt: bool,
) -> Result<Completion> {
    let Execution::Native(plan) = &job.execution else {
        unreachable!()
    };
    let prepare_started = Instant::now();
    inner.native.manga_line.release();
    if request["maskModelDir"].is_null() {
        inner.native.clipseg.release();
    }
    if token.is_cancelled() {
        return Err(closed());
    }
    let model_id = request["input"]["modelId"]
        .as_str()
        .ok_or_else(protocol_error)?;
    let spec = adapters::model(model_id).ok_or_else(protocol_error)?;
    let loras = request["loras"].as_array().map_or(&[][..], Vec::as_slice);
    let is_wan = spec["runner"].as_str() == Some("wan-a14b-sd");
    let is_h3 = model_id == adapters::H3_VIDEO;
    let h3_steps = if is_h3 { Some(request["input"]["steps"].as_u64().ok_or_else(protocol_error)?) } else { None };
    if let Some(steps) = h3_steps {
        h3_turbo_prompt(request["input"]["prompt"].as_str().ok_or_else(protocol_error)?, steps)?;
    }
    if is_wan || is_h3 {
        // Fail fast before launching sd-server or spending GPU time if FFmpeg is missing.
        resolve_ffmpeg()?;
    }
    let video = plan.input["mediaKind"] == "video";
    let tier = request["input"]["wanMemoryTier"]
        .as_str()
        .unwrap_or("balanced")
        .to_owned();

    // Single cooperative deadline token covers fingerprinting, server startup,
    // inference, FFmpeg encoding, and validation without abruptly dropping cleanup.
    let attempt_cancel = token.child_token();
    let timed_out = Arc::new(AtomicBool::new(false));
    let timeout_task = {
        let cancel_clone = attempt_cancel.clone();
        let timed_out_clone = timed_out.clone();
        tokio::spawn(async move {
            tokio::select! {
                _ = cancel_clone.cancelled() => {}
                _ = tokio::time::sleep(Duration::from_secs(1800)) => {
                    timed_out_clone.store(true, Ordering::SeqCst);
                    cancel_clone.cancel();
                }
            }
        })
    };

    if request["input"]["mossUpscaleScale"].is_number() {
        let result = async {
            begin_job(job, first_attempt).await?;
            inner.native.retire_worker().await?;
            run_moss_upscale(inner, job, request, output, &attempt_cancel).await
        }.await;
        timeout_task.abort();
        return match result {
            Err(err) if timed_out.load(Ordering::SeqCst) && err.code == "ABORT_ERR" =>
                Err(ApiError::new(504, "NATIVE_TIMEOUT", "独立推理超时")),
            result => result.map(Completion::Ready),
        };
    }

    let standalone_upscale = if request["input"]["hiresOnly"] == true {
        let pixel_only = matches!(request["input"]["hiresUpscaler"].as_str(), Some("Remacri" | "4xNomos2_hq_mosr"));
        let prepared = async {
            begin_job(job, first_attempt).await?;
            upscale_anima_result(inner, job, request, spec, output, &attempt_cancel).await
        }.await;
        if pixel_only || prepared.is_err() {
            let result = async {
                let (mut observation, _) = prepared?;
                set_stage(job, "saving").await;
                output::validate(output, false, &attempt_cancel).await?;
                let length = tokio::fs::metadata(output).await?.len();
                observation["runner"] = json!("sd-cpp");
                observation["adapter"] = json!(model_id);
                observation["operation"] = json!("anima-pixel-upscale");
                let mut state = job.state.lock().await;
                if state.status == "running" {
                    let metadata = Arc::make_mut(&mut state.metadata);
                    metadata["width"] = observation["hiresWidth"].clone();
                    metadata["height"] = observation["hiresHeight"].clone();
                    metadata["nativeRuntime"] = observations::capture(&observation);
                }
                drop(state);
                results::publish(inner, job, output, length, &attempt_cancel).await
            }.await;
            timeout_task.abort();
            return match result {
                Err(err) if timed_out.load(Ordering::SeqCst) && err.code == "ABORT_ERR" =>
                    Err(ApiError::new(504, "NATIVE_TIMEOUT", "独立推理超时")),
                result => result.map(Completion::Ready),
            };
        }
        let (observation, pixels) = prepared?;
        Some((observation["upscale"].clone(), pixels.ok_or_else(protocol_error)?))
    } else {
        None
    };

    let model_dir = plan.model_dir.clone();
    let models_root = plan.settings.models_root.clone();
    let resolved_id = model_id.to_owned();
    let memory_policy = plan.settings.memory_policy.clone();
    let adapter_policy = match request["input"]["mossMemoryMode"].as_str() {
        Some("max") => "resident".to_owned(),
        Some("eco") => "offload".to_owned(),
        _ => plan.settings.adapter_memory_policy.clone(),
    };
    let has_loras = !loras.is_empty();
    let anima_loras = if cfg!(windows) && has_loras && !video && spec["family"] == "anima" && !crate::fast_trust::strict() {
        loras.to_vec()
    } else {
        Vec::new()
    };
    let loras_root = plan.settings.loras_root.clone();
    let resolve_cancel = attempt_cancel.clone();
    let resolve_task = tokio::task::spawn_blocking(move || -> Result<_> {
        let lora_started = Instant::now();
        let anima_loras = identify_loras(&loras_root, &anima_loras, &resolve_cancel)?;
        let lora_verify_us = lora_started.elapsed().as_micros() as u64;
        let (runner, installed_variant, components) = resolve_resources(&models_root, &model_dir, &resolved_id, h3_steps)?;
        let mut weights = Vec::with_capacity(components.len());
        for (path, sha) in components.values() {
            weights.push(WeightIdentity {
                path: path.clone(),
                sha256: sha.clone(),
                mtime_ns: file_mtime_ns(path)?,
            });
        }
        let diffusion_bytes = components.get("diffusion-model")
            .and_then(|(path, _)| std::fs::metadata(path).ok())
            .map(|metadata| metadata.len());
        let backend = &installed_variant.backend;
        let int8_fused = !video && should_use_anima_int8(spec, backend, has_loras);
        let mut vram_bytes = None;
        let placement = if !video && spec["family"] == "moss-image" {
            vram_bytes = cuda_vram_bytes(backend);
            WeightPlacement::moss(backend, &adapter_policy, diffusion_bytes, vram_bytes)
        } else if !video && should_use_resident_vram(
            spec, &resolved_id, diffusion_bytes, backend, &memory_policy, int8_fused,
            || cuda_vram_bytes(backend),
        ) {
            WeightPlacement::AnimaResident
        } else {
            WeightPlacement::Disk
        };
        Ok((runner, installed_variant, components, weights, placement, int8_fused, vram_bytes, anima_loras, lora_verify_us))
    });
    let (runner, installed_variant, components, weights, placement, int8_fused, vram_bytes, anima_loras, lora_verify_us) = tokio::select! {
        biased;
        _ = attempt_cancel.cancelled() => {
            timeout_task.abort();
            return Err(if timed_out.load(Ordering::SeqCst) {
                ApiError::new(504, "NATIVE_TIMEOUT", "独立推理超时")
            } else {
                ApiError::new(499, "ABORT_ERR", "独立推理已取消")
            });
        }
        res = resolve_task => match res {
            Ok(Ok(val)) => val,
            Ok(Err(err)) => {
                timeout_task.abort();
                return Err(err);
            }
            Err(_) => {
                timeout_task.abort();
                return Err(ApiError::new(503, "MODEL_INCOMPLETE", "原生模型文件解析未完成"));
            }
        }
    };

    // Determine the shot's own VAE tile size before raising budget for live context reuse.
    let shot_budget = if is_wan {
        graph_budget(&request["input"], spec, &tier)
    } else if is_h3 {
        spec["sdCpp"]["vramBudgetGiB"].as_u64().ok_or_else(protocol_error)?
    } else if model_id == "minimax-h3-image-q4" {
        5
    } else {
        spec["vramBudgetGiB"].as_u64().unwrap_or(8)
    };
    let tile = if is_wan {
        wan_tile_pixels(&tier, shot_budget, spec)
    } else {
        256
    };
    let mut context_budget = shot_budget;
    if is_wan && tier == "balanced" {
        if let Some(existing) = inner
            .native
            .peek_sd_cpp_wan_budget(&runner, &installed_variant.backend, model_id, &weights)
            .await
        {
            context_budget = context_budget.max(existing);
        }
    }

    let mut identity = ServerIdentity {
        runner: runner.clone(),
        backend: installed_variant.backend.clone(),
        model_id: model_id.to_owned(),
        weights,
        budget_gib: context_budget,
        placement,
        int8_fused,
        has_loras,
        anima_loras,
        text_encoder_cpu: false,
    };

    if standalone_upscale.is_none() && let Err(err) = begin_job(job, first_attempt).await {
        timeout_task.abort();
        return Err(err);
    }

    let adaptive_anima = (spec["family"] == "anima" && plan.settings.memory_policy == "auto" && supports_gpu_memory(&identity.backend))
        .then(|| anima_activation_reserve(&request["input"]));
    let moss_reserve = (spec["family"] == "moss-image" && supports_gpu_memory(&identity.backend))
        .then(|| moss_activation_reserve(&request["input"]));
    let reuse = if let Some(reserve) = moss_reserve {
        ReusePolicy::Moss { reserve, total: vram_bytes }
    } else {
        adaptive_anima.map_or(ReusePolicy::Exact, ReusePolicy::Anima)
    };
    let control = inner.control();
    let (reused, mut server) = match inner.native.take_sd_cpp(&identity, reuse, control.as_ref(), &attempt_cancel).await {
        Ok(Some(server)) => {
            *server.current_temp.lock().unwrap_or_else(|error| error.into_inner()) = Some(files.clone());
            (true, server)
        }
        Ok(None) => {
            if let Some(reserve) = adaptive_anima {
                let weights = components.get("diffusion-model").and_then(|(path, _)| path.metadata().ok()).map_or(0, |meta| meta.len());
                let minimum = anima_minimum_vram(model_id, weights, int8_fused);
                let needed = minimum.saturating_add(reserve);
                if cuda_free_bytes(&identity.backend).is_some_and(|free| free < needed) {
                    if upscaler_resident() { release_upscaler().await; }
                    if cuda_free_bytes(&identity.backend).is_some_and(|free| free < needed)
                        && let Some(control) = control.as_ref()
                    {
                        let _ = control.reclaim_vram_for_drawing(needed, true).await;
                    }
                }
                if let Some(available) = cuda_free_bytes(&identity.backend) {
                    fit_anima_budget(&mut identity, available, minimum, reserve);
                }
            }
            if spec["family"] == "moss-image" {
                // take_sd_cpp retires standby workers on MOSS transitions. Reclaim
                // the previous upscaler too, before measuring the new model's budget.
                if upscaler_resident() { release_upscaler().await; }
                // Read free memory after any previous worker has exited.
                let reserve_bytes = moss_reserve.unwrap_or(0);
                let mut available = moss_reserve.and_then(|_| cuda_free_bytes(&identity.backend));
                let mut fitted = MossMemory::fit(
                    placement, shot_budget, vram_bytes, available, reserve_bytes,
                );
                if fitted.placement == WeightPlacement::Disk
                    && placement != WeightPlacement::Disk
                    && let Some(control) = control.as_ref()
                {
                    let needed = shot_budget.saturating_mul(server::GIB).saturating_add(reserve_bytes);
                    if control.reclaim_vram_for_drawing(needed, true).await.unwrap_or(false) {
                        available = moss_reserve.and_then(|_| cuda_free_bytes(&identity.backend));
                        fitted = MossMemory::fit(
                            placement, shot_budget, vram_bytes, available, reserve_bytes,
                        );
                    }
                }
                identity.placement = fitted.placement;
                identity.budget_gib = fitted.budget_gib;
            }
            // Placement-aware CUDA Graphs policy in spawn_server disables Disk/Compact/dual-expert
            // streaming paths (including minimax-h3-image-q4 in Disk mode) and allows resident/staged paths.
            let disable_graphs = false;
            match spawn_server(
                &inner.native,
                Some(job),
                runner,
                &installed_variant,
                &components,
                identity,
                is_wan,
                disable_graphs,
                Some(files.clone()),
                &attempt_cancel,
                spec["modelArgs"].as_str(),
                &plan.settings.loras_root,
                loras,
                &inner.config.cache_root(),
                &inner.config.sdcpp_tmp_root(),
            )
            .await
            {
                Ok(spawned) => (false, spawned),
                Err(err) => {
                    timeout_task.abort();
                    if timed_out.load(Ordering::SeqCst) && err.code == "ABORT_ERR" {
                        return Err(ApiError::new(504, "NATIVE_TIMEOUT", "独立推理超时"));
                    }
                    return Err(err);
                }
            }
        }
        Err(err) => {
            timeout_task.abort();
            return Err(err);
        }
    };

    let conditioning_lookup = (!video && !is_h3).then(|| {
        let cfg = request["input"]["cfg"]
            .as_f64()
            .unwrap_or_else(|| spec["defaults"]["cfg"].as_f64().unwrap_or(1.0));
        ConditioningLookup::from_request(model_id, spec, &request["input"], cfg, loras)
    });
    let cache_probe = if reused {
        conditioning_lookup
            .as_ref()
            .map(|lookup| server.probe_conditioning(lookup))
            .unwrap_or_default()
    } else {
        ConditioningCacheProbe::default()
    };
    let recipe_warm_hit = cache_probe.exact_hit;
    let prepare_ms = prepare_started.elapsed().as_millis() as u64;

    // A previous cancellation allowed reuse once. Only this job's own
    // acknowledgement may authorize keeping the worker on another abort.
    #[cfg(windows)]
    if let Some(worker) = server.worker.as_mut() {
        worker.clean_cancel = false;
    }
    let mut host_failure = false;
    let mut completed_inference = false;
    let mut server_retired = false;
    let value = async {
        if !is_wan && !is_h3 && let Some(hooks) = &job.hooks {
            hooks.native_worker(job.id.clone(), server.pid).await?;
        }
        let (raw_runtime, png) = if is_wan || is_h3 {
            (execute_video(
                &inner.native,
                &mut server,
                job,
                request,
                spec,
                &components,
                output,
                reused,
                context_budget,
                tile,
                &tier,
                &attempt_cancel,
            )
            .await?, None)
        } else {
            match execute_image(
                inner,
                &mut server,
                job,
                request,
                spec,
                &components,
                output,
                reused,
                standalone_upscale,
                &attempt_cancel,
            )
            .await
            {
                Ok(runtime) => runtime,
                Err(err)
                    if err.code == MOSS_CORRUPTED_OUTPUT_CODE
                        && spec["family"] == "moss-image"
                        && !server.identity.text_encoder_cpu
                        && server.identity.backend.starts_with("cuda") =>
                {
                    let mut fallback_identity = server.identity.clone();
                    fallback_identity.text_encoder_cpu = true;
                    let fallback_runner = fallback_identity.runner.clone();
                    server.stop().await?;
                    server_retired = true;
                    inner.native.queue.resident(None);
                    {
                        let mut state = job.state.lock().await;
                        state.progress = None;
                        state.preview = None;
                    }
                    let disable_graphs = false;
                    server = spawn_server(
                        &inner.native,
                        Some(job),
                        fallback_runner,
                        &installed_variant,
                        &components,
                        fallback_identity,
                        is_wan,
                        disable_graphs,
                        Some(files.clone()),
                        &attempt_cancel,
                        spec["modelArgs"].as_str(),
                        &plan.settings.loras_root,
                        loras,
                        &inner.config.cache_root(),
                        &inner.config.sdcpp_tmp_root(),
                    )
                    .await?;
                    server_retired = false;
                    if let Some(hooks) = &job.hooks {
                        hooks.native_worker(job.id.clone(), server.pid).await?;
                    }
                    execute_image(
                        inner,
                        &mut server,
                        job,
                        request,
                        spec,
                        &components,
                        output,
                        false,
                        None,
                        &attempt_cancel,
                    )
                    .await?
                }
                Err(err) => return Err(err),
            }
        };
        server.model_loaded = true;
        if let Some(lookup) = conditioning_lookup.as_ref() {
            server.record_conditioning(lookup);
        }
        completed_inference = true;
        let first_step_ms = {
            let mut state = job.state.lock().await;
            let meta = Arc::make_mut(&mut state.metadata);
            meta["postStepTiming"]["prepareMs"] = json!(prepare_ms);
            if !server.identity.anima_loras.is_empty() {
                meta["postStepTiming"]["loraIdentifyUs"] = json!(lora_verify_us);
            }
            meta["postStepTiming"]["workerLoadCount"] = json!(server.loads);
            meta["postStepTiming"]["recipeWarmHit"] = json!(recipe_warm_hit);
            meta["postStepTiming"]["positiveCacheHit"] = json!(cache_probe.positive_hit);
            meta["postStepTiming"]["negativeCacheHit"] = json!(cache_probe.negative_hit);
            meta["postStepTiming"]["characterRecipeHit"] = json!(cache_probe.character_recipe_hit);
            meta["postStepTiming"]["sharedSegmentRatio"] = json!(cache_probe.shared_segment_ratio);
            meta["postStepTiming"]["modelReused"] = json!(reused);
            meta["postStepTiming"]["firstStepMs"].as_u64()
        };
        if conditioning_lookup.is_some()
            && matches!(spec["family"].as_str(), Some("anima" | "moss-image"))
            && let Some(spec_coord) = inner.speculative_coordinator()
        {
            spec_coord.record_recipe_prep(prepare_ms, first_step_ms, reused, recipe_warm_hit);
        }
        let mut runtime_observation = observations::capture(&raw_runtime);
        if png.is_some() {
            runtime_observation["imageTransport"] = raw_runtime["imageTransport"].clone();
        }

        let disk_length = if png.is_none() {
            let metadata = tokio::fs::symlink_metadata(output).await?;
            let limit = if video { 256 * 1024 * 1024 } else { output::MAX_PNG_BYTES as u64 };
            if !metadata.is_file() || metadata.file_type().is_symlink() || metadata.len() > limit {
                return Err(protocol_error());
            }
            metadata.len()
        } else {
            0
        };
        let from_rgb = raw_runtime["imageTransport"] == "sd-cpp-shm-v1";
        let validation = match &png {
            Some(Png::Ready(bytes)) => validate_generated_png(bytes, from_rgb, &attempt_cancel).await,
            None => output::validate(output, video, &attempt_cancel).await,
            #[cfg(windows)]
            Some(Png::Saving(_)) => Ok(()), // validated when the encoder returns below
        };
        if let Err(error) = validation {
            host_failure = error.code == "IMAGE_STORAGE_BUSY";
            return Err(error);
        }
        {
            let mut state = job.state.lock().await;
            if state.status == "running" {
                let meta = Arc::make_mut(&mut state.metadata);
                if runtime_observation["hiresFix"] == true {
                    meta["width"] = runtime_observation["hiresWidth"].clone();
                    meta["height"] = runtime_observation["hiresHeight"].clone();
                } else if !first_attempt {
                    meta["width"] = request["input"]["width"].clone();
                    meta["height"] = request["input"]["height"].clone();
                }
                meta["nativeRuntime"] = runtime_observation;
            }
        }
        if (plan.input["modelId"] == crate::studio_workflows::MODEL
            || plan.input["modelId"] == crate::studio_workflows::DIALOGUE
            || plan.input["family"] == "keyframe")
            && let Some(hooks) = &job.hooks
        {
            let snapshot = job.state.lock().await.metadata.clone();
            hooks
                .execution_metadata(json!({
                    "nativeRuntime": snapshot["nativeRuntime"],
                    "width": request["input"]["width"],
                    "height": request["input"]["height"],
                }))
                .await?;
        }
        if let Some(png) = png {
            return Ok(match png {
                Png::Ready(bytes) => Completion::Ready(Output::Bytes { bytes, mime: "image/png".into() }),
                #[cfg(windows)]
                Png::Saving(save) => {
                    let cancel = attempt_cancel.clone();
                    Completion::Saving(Box::pin(async move {
                        let bytes = Arc::new(save.await?);
                        validate_generated_png(&bytes, from_rgb, &cancel).await?;
                        Ok(Output::Bytes { bytes, mime: "image/png".into() })
                    }))
                }
            });
        }
        let publication = results::publish(inner, job, output, disk_length, &attempt_cancel).await;
        host_failure = publication
            .as_ref()
            .err()
            .is_some_and(|error| error.code == "STORAGE_UNAVAILABLE");
        publication.map(Completion::Ready)
    }
    .await;

    #[cfg(windows)]
    if let Ok(Completion::Saving(save)) = value {
        server.current_temp.lock().unwrap_or_else(|error| error.into_inner()).take();
        Engine::retain_sd_cpp(inner.clone(), server, Duration::from_secs(600)).await;
        return Ok(Completion::Saving(Box::pin(async move {
            let result = save.await;
            timeout_task.abort();
            match result {
                Err(err) if timed_out.load(Ordering::SeqCst) && err.code == "ABORT_ERR" =>
                    Err(ApiError::new(504, "NATIVE_TIMEOUT", "独立推理超时")),
                other => other,
            }
        })));
    }
    timeout_task.abort();
    let value = match value {
        Err(err) if timed_out.load(Ordering::SeqCst) && err.code == "ABORT_ERR" => {
            Err(ApiError::new(504, "NATIVE_TIMEOUT", "独立推理超时"))
        }
        other => other,
    };

    // A cancelled LoRA change is not evidence that the graph finished merging.
    #[cfg(windows)]
    let confirmed_stop = !server.has_registered_loras() && server.worker.as_ref().is_some_and(|w| w.clean_cancel)
        && value.as_ref().is_err_and(|error| error.code == "ABORT_ERR") && !timed_out.load(Ordering::SeqCst);
    #[cfg(not(windows))]
    let confirmed_stop = false;
    let retain = (!has_loras || !server.identity.anima_loras.is_empty())
        && !server.identity.text_encoder_cpu
        && (value.is_ok() || confirmed_stop || (completed_inference && host_failure));
    if retain {
        server.current_temp.lock().unwrap_or_else(|error| error.into_inner()).take();
        Engine::retain_sd_cpp(inner.clone(), server, Duration::from_secs(600)).await;
        return value;
    }

    if !server_retired {
        server.stop().await?;
    }
    inner.native.queue.resident(None);
    value
}
