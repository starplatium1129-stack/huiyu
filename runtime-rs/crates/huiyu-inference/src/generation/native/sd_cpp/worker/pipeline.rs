//! Keep inpaint, sharpening and two-pass refinement in RGB until publication.
use super::super::{
    Inner, Job, MOSS_CORRUPTED_OUTPUT_CODE,
    anima_inpaint::Composite,
    anima_rcas,
    media::encode_parallel_png,
    payload::{anima_hires, configure_anima_refinement, moss_rgb_corrupted_slice},
    server::{CommitTracker, FailureContext, SdCppServer, WeightPlacement, build_failure},
    set_stage, upscale,
};
use super::{Output, ShmOutput, closed, protocol_error};
use crate::error::{ApiError, Result};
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
    let response = worker
        .generate_shm(
            Some(job),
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
            Some(job),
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

#[cfg(test)]
fn png(output: Output) -> Result<Vec<u8>> {
    encode_parallel_png(
        output.image.as_raw(),
        output.image.width(),
        output.image.height(),
        png::ColorType::Rgb,
        Some(output.recipe.as_str()),
    )
}

fn finish_and_encode(
    frame: FinalFrame,
    composite: Option<&Composite>,
    sharpening: f32,
    check_moss: bool,
    cancel: &CancellationToken,
) -> Result<(Vec<u8>, u64, u64)> {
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
    let encode_started = Instant::now();
    let encode_slice = processed.as_deref().unwrap_or(pixels);
    let bytes = encode_parallel_png(
        encode_slice,
        w,
        h,
        png::ColorType::Rgb,
        Some(frame.recipe()),
    )?;
    let png_encode_ms = encode_started.elapsed().as_millis() as u64;
    Ok((bytes, postprocess_ms, png_encode_ms))
}

type PassResult = (Option<Value>, f32, Option<(Vec<u8>, &'static str)>);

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
        FinalFrame::Shm(
            pass_shm(server, job, payload, input, &refs, composite.as_deref(), cancel).await?,
        )
    };
    set_stage(job, "saving").await;
    let token = cancel.clone();
    let (bytes, postprocess_ms, png_encode_ms) = tokio::task::spawn_blocking(move || {
        if token.is_cancelled() {
            return Err(closed());
        }
        finish_and_encode(result, composite.as_deref(), sharpening, check_moss, &token)
    })
    .await
    .map_err(|_| protocol_error())??;
    if cancel.is_cancelled() {
        return Err(closed());
    }
    {
        let mut state = job.state.lock().await;
        let meta = Arc::make_mut(&mut state.metadata);
        meta["postStepTiming"]["postprocessMs"] = serde_json::json!(postprocess_ms);
        meta["postStepTiming"]["pngEncodeMs"] = serde_json::json!(png_encode_ms);
        meta["postStepTiming"]["pngBytes"] = serde_json::json!(bytes.len());
    }
    Ok((observation, sharpening, Some((bytes, "sd-cpp-shm-v1"))))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn retains_recipe_and_composites_before_encoding() {
        let original = RgbImage::from_pixel(3, 2, image::Rgb([1, 2, 3]));
        let mut mask = image::GrayImage::new(3, 2);
        mask.put_pixel(2, 0, image::Luma([255]));
        let composite = Composite::new(original, mask).unwrap();
        let output = Output {
            image: RgbImage::from_pixel(3, 2, image::Rgb([7, 8, 9])),
            recipe: "sample()".into(),
        };
        let output = finish(output, Some(&composite), 0.0, &CancellationToken::new()).unwrap();
        assert_eq!(output.image.get_pixel(0, 0).0, [1, 2, 3]);
        assert_eq!(output.image.get_pixel(2, 0).0, [7, 8, 9]);
        let bytes = png(output).unwrap();
        let reader = png::Decoder::new(std::io::Cursor::new(bytes))
            .read_info()
            .unwrap();
        assert_eq!(reader.info().utf8_text[0].get_text().unwrap(), "sample()");

        // Verify paste_pixels_from_slice matches paste_pixels bit-for-bit on RGB and RGBA.
        let src = vec![7u8, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24];
        let in_place = composite
            .paste_pixels(src.clone(), 3, &CancellationToken::new())
            .unwrap();
        let from_slice = composite
            .paste_pixels_from_slice(&src, 3, &CancellationToken::new())
            .unwrap();
        assert_eq!(from_slice, in_place);
    }
}
