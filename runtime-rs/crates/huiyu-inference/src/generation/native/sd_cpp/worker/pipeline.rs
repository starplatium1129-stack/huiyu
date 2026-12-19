//! Keep inpaint, sharpening and two-pass refinement in RGB until publication.
use super::super::{
    Inner, Job, MOSS_CORRUPTED_OUTPUT_CODE,
    anima_inpaint::Composite,
    anima_rcas,
    media::encode_parallel_png,
    payload::{Png, anima_hires, configure_anima_refinement, moss_rgb_corrupted_slice},
    server::{CommitTracker, FailureContext, SdCppServer, WeightPlacement, build_failure},
    set_stage, upscale,
};
use super::{Output, ShmOutput, closed, protocol_error};
use crate::{
    error::{ApiError, Result},
    generation::native::timeline::{Phase, mark},
};
use image::RgbImage;
use serde_json::Value;
use std::{path::Path, sync::Arc, time::Instant};
use tokio_util::sync::CancellationToken;

async fn pass_shm(
    server: &mut SdCppServer,
    job: &Arc<Job>,
    payload: &Value,
    source: Option<&RgbImage>,
    refs: &[RgbImage],
    composite: Option<&Composite>,
    cancel: &CancellationToken,
) -> Result<ShmOutput> {
    set_stage(job, "sampling").await;
    {
        let mut state = job.state.lock().await;
        state.progress = None;
        state.preview = None;
    }
    let log_path = server.log_path();
    let log_offset = std::fs::metadata(&log_path).map_or(0, |m| m.len());
    let mut commit = CommitTracker::new();
    commit.observe();
    let worker = server.worker.as_mut().ok_or_else(protocol_error)?;
    mark(&job.id, Phase::PassSubmitted);
    let response = worker
        .generate_shm(
            |update| super::observe(job, update),
            payload,
            source,
            refs,
            composite.map(|c| &c.mask),
            cancel,
        )
        .await;
    let output = match response {
        Ok(output) => output,
        Err(err) if err.code == "NATIVE_WORKER_FAILED" => {
            commit.observe();
            return Err(build_failure(
                server,
                &err.message,
                &FailureContext {
                    log_path: &log_path,
                    log_offset,
                    stage: "sampling",
                    commit: &commit,
                    diagnostic_file: None,
                    video: false,
                },
            )
            .await);
        }
        Err(err) => return Err(err),
    };
    let lease_started = Instant::now();
    server.verify_leases(cancel).await?;
    let verify_leases_ms = lease_started.elapsed().as_millis() as u64;
    server.completed += 1;
    server.last_image_at = Some(Instant::now());
    {
        let mut state = job.state.lock().await;
        let meta = Arc::make_mut(&mut state.metadata);
        meta["postStepTiming"]["verifyLeasesMs"] = serde_json::json!(verify_leases_ms);
    }
    Ok(output)
}

async fn pass(
    server: &mut SdCppServer,
    job: &Arc<Job>,
    payload: &Value,
    source: Option<&RgbImage>,
    refs: &[RgbImage],
    composite: Option<&Composite>,
    cancel: &CancellationToken,
) -> Result<Output> {
    set_stage(job, "sampling").await;
    {
        let mut state = job.state.lock().await;
        state.progress = None;
        state.preview = None;
    }
    let log_path = server.log_path();
    let log_offset = std::fs::metadata(&log_path).map_or(0, |m| m.len());
    let mut commit = CommitTracker::new();
    commit.observe();
    let worker = server.worker.as_mut().ok_or_else(protocol_error)?;
    let response = worker
        .generate(
            |update| super::observe(job, update),
            payload,
            source,
            refs,
            composite.map(|c| &c.mask),
            cancel,
        )
        .await;
    let output = match response {
        Ok(output) => output,
        Err(err) if err.code == "NATIVE_WORKER_FAILED" => {
            commit.observe();
            return Err(build_failure(
                server,
                &err.message,
                &FailureContext {
                    log_path: &log_path,
                    log_offset,
                    stage: "sampling",
                    commit: &commit,
                    diagnostic_file: None,
                    video: false,
                },
            )
            .await);
        }
        Err(err) => return Err(err),
    };
    let lease_started = Instant::now();
    server.verify_leases(cancel).await?;
    let verify_leases_ms = lease_started.elapsed().as_millis() as u64;
    server.completed += 1;
    server.last_image_at = Some(Instant::now());
    {
        let mut state = job.state.lock().await;
        let meta = Arc::make_mut(&mut state.metadata);
        meta["postStepTiming"]["verifyLeasesMs"] = serde_json::json!(verify_leases_ms);
    }
    Ok(output)
}

enum FinalFrame {
    Owned(Output),
    Shm(ShmOutput),
}

impl FinalFrame {
    fn dimensions(&self) -> (u32, u32) {
        match self {
            Self::Owned(out) => out.image.dimensions(),
            Self::Shm(out) => out.dimensions(),
        }
    }

    fn pixels(&self) -> Result<&[u8]> {
        match self {
            Self::Owned(out) => Ok(out.image.as_raw().as_slice()),
            Self::Shm(out) => out.pixels().map_err(|_| protocol_error()),
        }
    }

    fn recipe(&self) -> &str {
        match self {
            Self::Owned(out) => &out.recipe,
            Self::Shm(out) => &out.recipe,
        }
    }
}

fn finish(
    mut output: Output,
    composite: Option<&Composite>,
    sharpening: f32,
    cancel: &CancellationToken,
) -> Result<Output> {
    let (w, h) = output.image.dimensions();
    if let Some(composite) = composite {
        let bytes = composite.paste_pixels(output.image.into_raw(), 3, cancel)?;
        output.image = RgbImage::from_raw(w, h, bytes).ok_or_else(protocol_error)?;
    } else if sharpening > 0.0 {
        let bytes = anima_rcas::sharpen(
            output.image.as_raw(),
            w as usize,
            h as usize,
            3,
            sharpening,
            cancel,
        )?;
        output.image = RgbImage::from_raw(w, h, bytes).ok_or_else(protocol_error)?;
    }
    Ok(output)
}

/// Fits comfortably inside the 2 MiB WebView2 SHM preview slot (450k px * 4 B ~= 1.72 MiB).
const MAX_FINAL_PREVIEW_PIXELS: u64 = 450_000;

fn build_final_preview_rgba(rgb: &[u8], w: u32, h: u32) -> Option<(u32, u32, Vec<u8>)> {
    if w == 0 || h == 0 {
        return None;
    }
    let expected = (w as usize).checked_mul(h as usize)?.checked_mul(3)?;
    if rgb.len() != expected {
        return None;
    }
    let total_px = u64::from(w).checked_mul(u64::from(h))?;
    if total_px <= MAX_FINAL_PREVIEW_PIXELS {
        let mut rgba = Vec::with_capacity((total_px as usize) * 4);
        for px in rgb.chunks_exact(3) {
            rgba.extend_from_slice(&[px[0], px[1], px[2], 255]);
        }
        return Some((w, h, rgba));
    }
    let scale = (MAX_FINAL_PREVIEW_PIXELS as f64 / total_px as f64).sqrt();
    let dst_w = ((f64::from(w) * scale).floor() as u32).clamp(1, w);
    let dst_h = ((f64::from(h) * scale).floor() as u32).clamp(1, h);
    let dst_px = (dst_w as usize).checked_mul(dst_h as usize)?;
    if u64::try_from(dst_px).ok()? > MAX_FINAL_PREVIEW_PIXELS {
        return None;
    }
    let x_ratio = w as f32 / dst_w as f32;
    let y_ratio = h as f32 / dst_h as f32;
    let span = |index: u32, ratio: f32, limit: u32| {
        let edge = index as f32 * ratio;
        let first = (edge.ceil() as u32).min(limit - 1);
        let last = ((edge + ratio).ceil() as u32).clamp(first + 1, limit);
        (first as usize, last as usize)
    };
    let cols: Vec<(usize, usize)> = (0..dst_w).map(|x| span(x, x_ratio, w)).collect();
    let stride = w as usize * 3;
    let mut rgba = vec![255u8; dst_px * 4];
    for (y, row) in rgba.chunks_exact_mut(dst_w as usize * 4).enumerate() {
        let (start, end) = span(y as u32, y_ratio, h);
        let rows = &rgb[start * stride..end * stride];
        for ((left, right), pixel) in cols.iter().copied().zip(row.chunks_exact_mut(4)) {
            let mut sum = [0u32; 3];
            for source in rows.chunks_exact(stride) {
                for p in source[left * 3..right * 3].chunks_exact(3) {
                    sum[0] += u32::from(p[0]);
                    sum[1] += u32::from(p[1]);
                    sum[2] += u32::from(p[2]);
                }
            }
            let count = ((right - left) * (end - start)) as u32;
            pixel[0] = ((sum[0] + count / 2) / count) as u8;
            pixel[1] = ((sum[1] + count / 2) / count) as u8;
            pixel[2] = ((sum[2] + count / 2) / count) as u8;
            pixel[3] = 255;
        }
    }
    Some((dst_w, dst_h, rgba))
}

fn publish_final_preview_sync(job: &Arc<Job>, rgb: &[u8], w: u32, h: u32) -> u64 {
    let started = Instant::now();
    let Some((pw, ph, rgba)) = build_final_preview_rgba(rgb, w, h) else {
        return 0;
    };
    let Ok(handle) = tokio::runtime::Handle::try_current() else {
        return 0;
    };
    let version = uuid::Uuid::new_v4().simple().to_string();
    let preview = crate::generation::SamplerPreview::Rgba {
        version,
        width: pw,
        height: ph,
        bytes: rgba.into(),
        final_frame: true,
    };
    handle.block_on(async {
        {
            let mut state = job.state.lock().await;
            if state.status == "running" {
                state.preview = Some(preview);
                state.progress = Some(1.0);
            } else {
                return;
            }
        }
        job.bump_events();
        if let Some(hooks) = &job.hooks {
            hooks.progress_changed();
        }
    });
    started.elapsed().as_millis() as u64
}

fn finish_frame(
    frame: FinalFrame,
    composite: Option<&Composite>,
    sharpening: f32,
    check_moss: bool,
    cancel: &CancellationToken,
) -> Result<(FinalFrame, u64)> {
    let post_started = Instant::now();
    let (w, h) = frame.dimensions();
    let pixels = frame.pixels()?;
    if check_moss && moss_rgb_corrupted_slice(pixels, w, h) {
        return Err(ApiError::new(
            502,
            MOSS_CORRUPTED_OUTPUT_CODE,
            "MOSS 图像输出异常，正在切换安全模式重试。",
        ));
    }
    let processed = if let Some(composite) = composite {
        Some(composite.paste_pixels_from_slice(pixels, 3, cancel)?)
    } else if sharpening > 0.0 {
        Some(anima_rcas::sharpen(
            pixels,
            w as usize,
            h as usize,
            3,
            sharpening,
            cancel,
        )?)
    } else {
        None
    };
    let postprocess_ms = post_started.elapsed().as_millis() as u64;
    let frame = if let Some(bytes) = processed {
        FinalFrame::Owned(Output {
            image: RgbImage::from_raw(w, h, bytes).ok_or_else(protocol_error)?,
            recipe: frame.recipe().to_owned(),
        })
    } else {
        frame
    };
    Ok((frame, postprocess_ms))
}

fn encode_frame(
    job: &Arc<Job>, frame: FinalFrame, cancel: &CancellationToken,
) -> Result<(Vec<u8>, u64, u64)> {
    if cancel.is_cancelled() { return Err(closed()); }
    let (w, h) = frame.dimensions();
    let encode_slice = frame.pixels()?;
    // Push the sharp post-VAE RGBA frame into the live preview channel BEFORE
    // lossless PNG encoding begins so the desktop canvas settles immediately.
    let final_preview_ms = publish_final_preview_sync(job, encode_slice, w, h);
    if cancel.is_cancelled() { return Err(closed()); }
    mark(&job.id, Phase::EncodeBegin);
    let encode_started = Instant::now();
    let bytes = encode_parallel_png(
        encode_slice,
        w,
        h,
        png::ColorType::Rgb,
        Some(frame.recipe()),
    )?;
    let png_encode_ms = encode_started.elapsed().as_millis() as u64;
    mark(&job.id, Phase::Encoded);
    Ok((bytes, final_preview_ms, png_encode_ms))
}

type PassResult = (Option<Value>, f32, Option<(Png, &'static str)>);

pub(in super::super) async fn execute_single_ref(
    server: &mut SdCppServer,
    job: &Arc<Job>,
    payload: &Value,
    refs: &[RgbImage],
    cancel: &CancellationToken,
) -> Result<RgbImage> {
    let result = pass(server, job, payload, None, refs, None, cancel).await?;
    if cancel.is_cancelled() {
        return Err(closed());
    }
    // MangaScreen consumes these owned pixels in the same process. Only
    // the final rendered image is published; its PNG has its own metadata.
    Ok(result.image)
}

pub(in super::super) async fn execute(
    inner: &Inner,
    server: &mut SdCppServer,
    job: &Arc<Job>,
    request: &Value,
    spec: &Value,
    output: &Path,
    payload: &mut Value,
    mut source: Option<RgbImage>,
    refs: Vec<RgbImage>,
    mut composite: Option<Arc<Composite>>,
    standalone: Option<(Value, RgbImage)>,
    sharpen: bool,
    cancel: &CancellationToken,
) -> Result<PassResult> {
    let data = &request["input"];
    if server.has_registered_loras() && payload.get("lora").is_none() {
        payload["lora"] = serde_json::json!([]);
    }
    let hires = spec["family"] == "anima" && data["hiresFix"] == true;
    let mut observation = None;
    let mut pixels_only = false;
    if hires {
        let (target, mut details) = anima_hires(spec, data)?;
        pixels_only = data["hiresUpscaler"] == "Remacri";
        let resized = if let Some((upscale, pixels)) = standalone {
            details["upscale"] = upscale;
            pixels
        } else {
            let input = source
                .as_ref()
                .or_else(|| composite.as_ref().map(|c| &c.reference));
            let base = pass(server, job, payload, input, &[], composite.as_deref(), cancel).await?;
            let mask = composite.clone();
            let token = cancel.clone();
            let image = tokio::task::spawn_blocking(move || {
                finish(base, mask.as_deref(), 0.0, &token).map(|o| o.image)
            })
            .await
            .map_err(|_| protocol_error())??;
            if let Some(model) = request["upscaleModelPath"].as_str() {
                let (report, result) = upscale::run_esrgan(
                    inner,
                    job,
                    upscale::UpscaleRequest {
                        model: Path::new(model),
                        source: output,
                        output,
                        target,
                        moss_scale: None,
                        source_dimensions: None,
                    },
                    Some(image),
                    true,
                    cancel,
                )
                .await?;
                details["upscale"] = report;
                result.ok_or_else(protocol_error)?
            } else {
                let token = cancel.clone();
                tokio::task::spawn_blocking(move || upscale::lanczos::resize(&image, target, &token))
                    .await
                    .map_err(|_| protocol_error())??
            }
        };
        if let Some(mask) = composite.take()
            && !pixels_only
        {
            let token = cancel.clone();
            composite = Some(
                tokio::task::spawn_blocking(move || mask.resized(target, &token).map(Arc::new))
                    .await
                    .map_err(|_| protocol_error())??,
            );
        }
        source = Some(resized);
        configure_anima_refinement(
            payload,
            data,
            target,
            server.identity.placement == WeightPlacement::AnimaResident,
        );
        observation = Some(details);
    }
    let sharpening = if composite.is_none() && hires && data["hiresUpscaler"] == "4x-UltraSharp" {
        anima_rcas::HIRES_STRENGTH
    } else if sharpen {
        anima_rcas::STRENGTH
    } else {
        0.0
    };
    let check_moss = spec["family"] == "moss-image"
        && !server.identity.text_encoder_cpu
        && server.identity.backend.starts_with("cuda");
    let result = if pixels_only {
        FinalFrame::Owned(Output {
            image: source.ok_or_else(protocol_error)?,
            recipe: String::new(),
        })
    } else {
        let input = source
            .as_ref()
            .or_else(|| composite.as_ref().map(|c| &c.reference));
        let prepare = sharpen && !hires && server.identity.backend == "cuda0"
            && server.identity.placement == WeightPlacement::AnimaResident
            && server.split_kernels && server.identity.model_id == "anima-miaomiao-8step-v1.0-sdcpp"
            && !cancel.is_cancelled();
        let pass = pass_shm(server, job, payload, input, &refs, composite.as_deref(), cancel);
        // Both branches must finish before the slot can be handed off, even on cancel.
        let (result, ()) = tokio::join!(pass, async {
            if prepare {
                crate::generation::native::postprocess::prepare_sharpening().await;
            }
        });
        FinalFrame::Shm(result?)
    };
    set_stage(job, "saving").await;
    // DX12 sharpening is still GPU work. Wait for its readback and drop
    // the SHM view before the client can touch its reusable mapping again.
    let token = cancel.clone();
    let (frame, postprocess_ms) = tokio::task::spawn_blocking(move || {
        if token.is_cancelled() { return Err(closed()); }
        finish_frame(result, composite.as_deref(), sharpening, check_moss, &token)
    }).await.map_err(|_| protocol_error())??;
    let overlap = sharpen && !hires && spec["family"] == "anima"
        && !server.identity.text_encoder_cpu
        && server.identity.placement == WeightPlacement::AnimaResident
        && server.identity.backend == "cuda0"
        && inner.native.queue.has_waiting()
        && std::env::var_os("HUIYU_ANIMA_SAVE_OVERLAP").as_deref() == Some(std::ffi::OsStr::new("1"))
        && huiyu_core::host_memory::host_memory_snapshot()
            .is_some_and(|m| m.avail_phys.min(m.avail_commit) >= 2 << 30);
    let png = match frame {
        FinalFrame::Owned(output) if overlap && output.image.len() <= 12 << 20 => {
            let job = job.clone();
            let token = cancel.clone();
            Png::Saving(Box::pin(async move {
                save_png(&job, FinalFrame::Owned(output), postprocess_ms, &token).await
            }))
        }
        frame => Png::Ready(Arc::new(save_png(job, frame, postprocess_ms, cancel).await?)),
    };
    Ok((observation, sharpening, Some((png, "sd-cpp-shm-v1"))))
}

async fn save_png(
    job: &Arc<Job>, frame: FinalFrame, postprocess_ms: u64, cancel: &CancellationToken,
) -> Result<Vec<u8>> {
    let token = cancel.clone();
    let preview_job = Arc::clone(job);
    let (bytes, final_preview_ms, png_encode_ms) = tokio::task::spawn_blocking(move || {
        encode_frame(&preview_job, frame, &token)
    }).await.map_err(|_| protocol_error())??;
    if cancel.is_cancelled() {
        return Err(closed());
    }
    {
        let mut state = job.state.lock().await;
        let meta = Arc::make_mut(&mut state.metadata);
        meta["postStepTiming"]["postprocessMs"] = serde_json::json!(postprocess_ms);
        meta["postStepTiming"]["finalPreviewMs"] = serde_json::json!(final_preview_ms);
        meta["postStepTiming"]["pngEncodeMs"] = serde_json::json!(png_encode_ms);
        meta["postStepTiming"]["pngBytes"] = serde_json::json!(bytes.len());
    }
    Ok(bytes)
}
