//! Keep inpaint, sharpening and two-pass refinement in RGB until publication.
use super::super::{
    Inner, Job, MOSS_CORRUPTED_OUTPUT_CODE,
    anima_inpaint::Composite,
    anima_rcas,
    payload::{anima_hires, configure_anima_refinement, moss_rgb_corrupted},
    server::{CommitTracker, FailureContext, SdCppServer, WeightPlacement, build_failure},
    set_stage, upscale,
};
use super::{Output, closed, protocol_error};
use crate::error::{ApiError, Result};
use image::RgbImage;
use serde_json::Value;
use std::{path::Path, sync::Arc, time::Instant};
use tokio_util::sync::CancellationToken;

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
        state.preview_data_url = None;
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

fn png(output: Output) -> Result<Vec<u8>> {
    let err = |_| ApiError::new(500, "INVALID_MODEL_OUTPUT", "原生图像输出编码失败");
    let estimated = (output.image.as_raw().len() / 2).max(64 * 1024);
    let mut bytes = Vec::with_capacity(estimated);
    let mut encoder = png::Encoder::new(&mut bytes, output.image.width(), output.image.height());
    encoder.set_color(png::ColorType::Rgb);
    encoder.set_compression(png::Compression::Fastest);
    encoder.set_filter(png::Filter::Up);
    if !output.recipe.is_empty() {
        encoder
            .add_itxt_chunk("dgl".into(), output.recipe)
            .map_err(err)?;
    }
    let mut writer = encoder.write_header().map_err(err)?;
    writer
        .write_image_data(output.image.as_raw())
        .map_err(err)?;
    writer.finish().map_err(err)?;
    Ok(bytes)
}

type PassResult = (Option<Value>, f32, Option<(Vec<u8>, &'static str)>);

pub(in super::super) async fn execute_single_ref(
    server: &mut SdCppServer,
    job: &Arc<Job>,
    payload: &Value,
    refs: &[RgbImage],
    output: &Path,
    cancel: &CancellationToken,
) -> Result<()> {
    let result = pass(server, job, payload, None, refs, None, cancel).await?;
    set_stage(job, "saving").await;
    let token = cancel.clone();
    let bytes = tokio::task::spawn_blocking(move || {
        if token.is_cancelled() {
            return Err(closed());
        }
        png(result)
    })
    .await
    .map_err(|_| protocol_error())??;
    if cancel.is_cancelled() {
        return Err(closed());
    }
    let temp = output.with_extension("png.tmp");
    tokio::fs::write(&temp, &bytes).await?;
    tokio::fs::rename(&temp, output).await?;
    Ok(())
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
            composite = Some(
                tokio::task::spawn_blocking(move || Arc::new(mask.resized(target)))
                    .await
                    .map_err(|_| protocol_error())?,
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
        Output {
            image: source.ok_or_else(protocol_error)?,
            recipe: String::new(),
        }
    } else {
        let input = source
            .as_ref()
            .or_else(|| composite.as_ref().map(|c| &c.reference));
        pass(server, job, payload, input, &refs, composite.as_deref(), cancel).await?
    };
    set_stage(job, "saving").await;
    let token = cancel.clone();
    let (bytes, postprocess_ms, png_encode_ms) = tokio::task::spawn_blocking(move || {
        if token.is_cancelled() {
            return Err(closed());
        }
        let post_started = Instant::now();
        if check_moss && moss_rgb_corrupted(&result.image) {
            return Err(ApiError::new(
                502,
                MOSS_CORRUPTED_OUTPUT_CODE,
                "MOSS 图像输出异常，正在切换安全模式重试。",
            ));
        }
        let finished = finish(result, composite.as_deref(), sharpening, &token)?;
        let postprocess_ms = post_started.elapsed().as_millis() as u64;
        let encode_started = Instant::now();
        let bytes = png(finished)?;
        let png_encode_ms = encode_started.elapsed().as_millis() as u64;
        Ok((bytes, postprocess_ms, png_encode_ms))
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
    }
}
