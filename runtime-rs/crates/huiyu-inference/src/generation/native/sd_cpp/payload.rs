//! Image-family request payloads and multi-pass image generation.

mod video;

use super::super::{
    Inner, Job, Output, adapters, clipseg_onnx, closed, observations, output, protocol_error,
    results, worker::Resident,
};
use super::{anima_inpaint, anima_rcas, set_progress, set_stage, upscale};
use super::leases::{invalid_lora, parse_lora_prompt};
use super::media::{encode_fast_mask, encode_fast_png, encode_hires_input_file, open_still_image, pad_image_gray};
use super::server::{
    CommitTracker, FailureContext, HttpFailure, SYNC_JSON_LIMIT, SdCppServer, WeightPlacement,
    WorkerResponse, accepted_job_path, build_failure, cancel_server_job, cuda_free_bytes, encode_worker_json, job_error_message,
    job_poll_path, read_job_preview,
};
use crate::error::{ApiError, Result};
use base64::{Engine as _, engine::general_purpose::STANDARD as B64};
use image::{DynamicImage, ImageFormat};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    io::{Cursor, Write},
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};
use tokio_util::sync::CancellationToken;

pub(super) use video::{execute_video, graph_budget, h3_turbo_prompt, wan_tile_pixels};

pub(super) const MOSS_CORRUPTED_OUTPUT_CODE: &str = "MOSS_CORRUPTED_OUTPUT";

const H3_PDD: [f64; 7] = [
    1.0,
    0.9675236940383911,
    0.8875485062599182,
    0.75,
    0.5327739119529724,
    0.23200887441635132,
    0.0,
];

fn moss_spectrum_warmup(steps: u64) -> u64 {
    if steps >= 26 {
        8
    } else {
        4
    }
}

fn spectrum_flex(data: &Value) -> f64 {
    data["mossSpectrumFlexWindow"]
        .as_f64()
        .filter(|v| v.is_finite())
        .unwrap_or(0.00)
        .clamp(0.0, 2.0)
}

fn moss_vae_tile_overlap() -> f64 {
    std::env::var("AICS_MOSS_VAE_OVERLAP")
        .ok()
        .and_then(|v| v.trim().parse::<f64>().ok())
        .filter(|v| v.is_finite())
        .map(|v| v.clamp(0.125, 0.50))
        .unwrap_or(0.25)
}

fn easycache_threshold(data: &Value) -> f64 {
    data["teaCacheThresh"]
        .as_f64()
        .filter(|v| v.is_finite())
        .unwrap_or(0.10)
        .clamp(0.0, 1.0)
}

pub(super) fn moss_official_sigmas(steps: u64, shift: f64) -> Vec<f64> {
    // OpenMOSS MOSSImageScheduler (V2 nearest-grid schedule, total=1000, training_shift=1.0).
    const TOTAL: usize = 1000;
    let count = steps.max(1) as usize;
    let grid = |n: usize, s: f64| -> Vec<f64> {
        let lower = s / (TOTAL as f64 + s - 1.0);
        (0..n)
            .map(|i| {
                let v = if n == 1 {
                    1.0
                } else {
                    1.0 + (lower - 1.0) * (i as f64) / ((n - 1) as f64)
                };
                s * v / (1.0 + (s - 1.0) * v)
            })
            .collect()
    };
    let raw = grid(count, shift);
    let mut training = grid(TOTAL, 1.0);
    training.reverse();
    let mut sigmas = Vec::with_capacity(count + 1);
    for x in raw {
        let upper = training.partition_point(|&t| t < x).min(TOTAL - 1);
        let lower = upper.saturating_sub(1);
        let pick = if (x - training[lower]).abs() <= (training[upper] - x).abs() {
            training[lower]
        } else {
            training[upper]
        };
        let rounded = (pick * 1_000_000.0).round() / 1_000_000.0;
        if sigmas.last().copied() != Some(rounded) {
            sigmas.push(rounded);
        }
    }
    sigmas.push(0.0);
    sigmas
}

// Match the Anima Python FlowMatch grid before and after applying its shift.
// sd.cpp's discrete and SGM grids end at the unshifted training minimum instead.
pub(super) fn anima_text_sigmas(scheduler: &str, steps: u64) -> Option<Vec<f32>> {
    let last = steps.checked_sub(1)?;
    let intervals = match scheduler {
        "normal" => last,
        "sgm_uniform" => steps,
        _ => return None,
    };
    let shift = |t: f32| 3.0 * t / (1.0 + 2.0 * t);
    let minimum = shift(1.0 / 1000.0);
    let step = (minimum - 1.0) / intervals.max(1) as f32;
    let sigmas = (0..steps).map(|index| {
        let t = if index <= intervals / 2 {
            1.0 + step * index as f32
        } else {
            minimum - step * (intervals - index) as f32
        };
        shift(t)
    });
    Some(sigmas.chain(std::iter::once(0.0)).collect())
}

pub(super) fn set_image_vae_tiling(payload: &mut Value, resident_vram: bool) {
    let width = payload["width"].as_u64().unwrap_or(0);
    let height = payload["height"].as_u64().unwrap_or(0);
    // Keep 1.5x portrait/landscape Anima hires frames within the 1536x1536 pixel budget
    // (e.g. 1248x1824 = 2.28M px <= 2.36M px) untiled in resident VRAM to avoid tile
    // drift and slowdowns. Above that budget (or non-resident), use 512x512 @ 0.25
    // overlap instead of sd.cpp's small 256x256 @ 0.50 default.
    let untiled = resident_vram
        && width > 0
        && height > 0
        && width <= 2048
        && height <= 2048
        && width.saturating_mul(height) <= 1536 * 1536;
    if untiled {
        payload["vae_tiling_params"] = json!({"enabled": false});
    } else {
        payload["vae_tiling_params"] = json!({
            "enabled": true,
            "tile_size_w": 512,
            "tile_size_h": 512,
            "target_overlap": 0.25,
        });
    }
}

pub(super) fn effective_conditioning_prompt(spec: &Value, raw_prompt: &str) -> Result<String> {
    if spec["lora"] == true {
        Ok(parse_lora_prompt(raw_prompt)?.0)
    } else if spec["family"] == "moss-image" {
        Ok(escape_moss_literal_prompt(raw_prompt))
    } else {
        Ok(raw_prompt.to_owned())
    }
}

pub(super) fn image_payload(
    request: &Value,
    spec: &Value,
    mut images: Vec<String>,
    loras: &[Value],
    resident_vram: bool,
) -> Result<Value> {
    let data = &request["input"];
    let keyframe = spec["family"] == "keyframe";
    if keyframe && images.is_empty() {
        return Err(ApiError::new(400, "INVALID_IMAGE", "关键帧任务缺少参考图。"));
    }
    let mut guidance = json!({"txt_cfg": data["cfg"]});
    if let Some(distilled) = spec.get("distilledGuidance") {
        guidance["distilled_guidance"] = distilled.clone();
    }
    let mut sampling = json!({
        "sample_method": data["sampler"].as_str().unwrap_or("euler"),
        "sample_steps": data["steps"],
        "guidance": guidance,
    });
    if let Some(scheduler) = data["scheduler"].as_str() {
        sampling["scheduler"] = json!(if scheduler == "normal" { "discrete" } else { scheduler });
        // The two workers apply strength to image-conditioned passes separately.
        // Align the single-pass text route without changing refinement semantics.
        if spec["family"] == "anima" && data["hiresFix"] != true && images.is_empty()
            && let Some(sigmas) = data["steps"].as_u64().and_then(|steps| anima_text_sigmas(scheduler, steps))
        {
            sampling["custom_sigmas"] = json!(sigmas);
        }
    }
    if spec["family"] == "moss-image" {
        let preview = data["mossSampler"] == "er-sde";
        let defaults = if preview { &spec["mossPreview"] } else { spec };
        sampling["sample_method"] = json!(if preview { "er_sde" } else { "euler" });
        sampling["scheduler"] = if preview {
            defaults["scheduler"].clone()
        } else {
            let configured = spec["scheduler"].as_str().unwrap_or("discrete");
            json!(if configured == "normal" { "discrete" } else { configured })
        };
        sampling["sample_steps"] = data.get("steps").unwrap_or(&defaults["steps"]).clone();
        sampling["guidance"]["txt_cfg"] = data.get("cfg").unwrap_or(&defaults["cfg"]).clone();
        sampling["flow_shift"] = spec["shift"].clone();
        if !preview {
            let steps = sampling["sample_steps"].as_u64().unwrap_or(50);
            let shift = spec["shift"].as_f64().unwrap_or(5.0);
            sampling["custom_sigmas"] = json!(moss_official_sigmas(steps, shift));
        }
        // The pinned image program skips layer 22 on the MOSS negative predictor.
        // The API's SLG fields control a separate operation.
    }
    if spec["sigmas"] == "minimax-h3-image" {
        sampling["custom_sigmas"] = json!(H3_PDD);
    } else if let Some(sigmas) = spec["sampleSigmas"].as_array() {
        let mut sigmas = sigmas.clone();
        sigmas.push(json!(0));
        sampling["custom_sigmas"] = json!(sigmas);
    }
    let prompt = data["prompt"].as_str().ok_or_else(protocol_error)?;
    let prompt = effective_conditioning_prompt(spec, prompt)?;
    let mut payload = json!({
        "prompt": prompt,
        "negative_prompt": data["negativePrompt"].as_str().unwrap_or(""),
        "seed": data["seed"],
        "width": data["width"],
        "height": data["height"],
        "batch_count": 1,
        "sample_params": sampling,
        "output_format": "png",
        "preview": "proj",
        "preview_interval": 1,
    });
    if spec["family"] == "moss-image" {
        // 512x512 tiling curbs the 256x256 local GroupNorm highlight glow while preserving
        // FLUX.2 shadow depth and VRAM headroom on 1536x1536 frames. 0.25 overlap cuts tile
        // count 25%-36% (e.g. 8->6 at 768x1280, 25->16 at 1536x1536) while preserving black depth.
        payload["vae_tiling_params"] = json!({
            "enabled": true,
            "tile_size_w": 512,
            "tile_size_h": 512,
            "target_overlap": moss_vae_tile_overlap(),
        });
    } else {
        set_image_vae_tiling(&mut payload, resident_vram);
    }
    if spec["family"] == "moss-image" && data["mossAcceleration"] == "spectrum" {
        let flex = spectrum_flex(data);
        let steps = payload["sample_params"]["sample_steps"].as_u64().unwrap_or(50);
        let warmup = moss_spectrum_warmup(steps);
        payload["cache_mode"] = json!("spectrum");
        payload["cache_option"] = json!(format!("warmup={warmup},window=2,flex={flex:.2},stop=0.80"));
    }
    if spec["family"] == "anima" {
        if data["teaCache"] == true {
            let threshold = easycache_threshold(data);
            let (start, end) = if threshold >= 0.18 {
                (0.10, 0.95)
            } else if threshold >= 0.14 {
                (0.12, 0.95)
            } else {
                (0.12, 0.95)
            };
            payload["cache_mode"] = json!("easycache");
            payload["cache_option"] = json!(format!("threshold={threshold:.3},start={start:.2},end={end:.2}"));
        }
        if let Some(image) = images.pop() {
            payload["init_image"] = Value::String(image);
            payload["strength"] = data["denoisingStrength"].clone();
        }
    } else if !images.is_empty() {
        payload["ref_images"] = Value::Array(images.into_iter().map(Value::String).collect());
    }
    if !loras.is_empty() {
        payload["lora"] = json!(loras.iter().map(|lora| -> Result<_> {
            let name = Path::new(lora["path"].as_str().ok_or_else(invalid_lora)?)
                .file_name().and_then(|name| name.to_str()).ok_or_else(invalid_lora)?;
            Ok(json!({"path": name, "multiplier": lora["strength"], "is_high_noise": false}))
        }).collect::<Result<Vec<_>>>()?);
    }
    Ok(payload)
}

pub(super) enum Png {
    Ready(Arc<Vec<u8>>),
    #[cfg(windows)]
    Saving(std::pin::Pin<Box<dyn Future<Output = Result<Vec<u8>>> + Send>>),
}

pub(super) async fn execute_image(
    inner: &Inner,
    server: &mut SdCppServer,
    job: &Arc<Job>,
    request: &Value,
    spec: &Value,
    components: &BTreeMap<String, (PathBuf, String)>,
    output: &Path,
    reused: bool,
    standalone_upscale: Option<(Value, image::RgbImage)>,
    cancel: &CancellationToken,
) -> Result<(Value, Option<Png>)> {
    let prewarm_handoff = server.pending_handoff.take().is_some();
    let weights_reused = reused && !prewarm_handoff && !server.staged_weights_expired();
    let data = &request["input"];
    let model_id = data["modelId"].as_str().unwrap_or("");
    let h3_image = model_id == "minimax-h3-image-q4";
    let is_anima = spec["family"] == "anima";
    let buffer_png = matches!(spec["family"].as_str(), Some("anima" | "moss-image" | "qwen-image"));
    set_stage(job, "preparing_image").await;

    let mut source_paths: Vec<PathBuf> = Vec::new();
    if standalone_upscale.is_none() && let Some(p) = request["inputImagePath"].as_str() {
        source_paths.push(PathBuf::from(p));
    }
    if let Some(arr) = request["referenceImagePaths"].as_array() {
        for item in arr {
            if let Some(p) = item.as_str() {
                source_paths.push(PathBuf::from(p));
            }
        }
    }
    let ref_count = source_paths.len();
    let manual = request["maskImagePath"].as_str().map(PathBuf::from);
    let semantic = data["maskPrompt"].as_str().filter(|prompt| !prompt.trim().is_empty()).map(str::to_owned);
    let mask_root = request["maskModelDir"].as_str().map(PathBuf::from);
    let threshold = data["maskThreshold"].as_f64().unwrap_or(0.45);
    let grow = data["growMaskBy"].as_u64().unwrap_or(8).min(64) as u32;
    let size = (data["width"].as_u64().ok_or_else(protocol_error)? as u32,
                data["height"].as_u64().ok_or_else(protocol_error)? as u32);
    let inpaint_mode = if manual.is_some() { Some("manual") }
        else if semantic.is_some() { Some("clipseg") } else { None };
    let cancel_img = cancel.clone();
    let clipseg = inner.native.clipseg.clone();
    let use_worker = server.uses_worker();
    let (refs, mut composite, raw_input, raw_refs, encoded_mask) = tokio::task::spawn_blocking(move || -> Result<_> {
        let mut encoded = Vec::with_capacity(source_paths.len());
        let mut raw_input = None;
        let mut raw_refs = Vec::new();
        let mut composite = None;
        let mut encoded_mask = None;
        for (index, source) in source_paths.into_iter().enumerate() {
            if cancel_img.is_cancelled() {
                return Err(ApiError::new(499, "ABORT_ERR", "独立推理已取消"));
            }
            let image = open_still_image(&source)?;
            if index == 0 && inpaint_mode.is_some() {
                let source_dimensions = (image.width(), image.height());
                let reference = DynamicImage::ImageRgb8(anima_inpaint::fit_reference(image, size, &cancel_img)?);
                let mask = if let Some(path) = manual.as_deref() {
                    anima_inpaint::manual_mask(open_still_image(path)?, source_dimensions, size, grow, &cancel_img)?
                } else {
                    let prompt = semantic.as_deref().ok_or_else(protocol_error)?;
                    let models_root = mask_root.as_deref().and_then(Path::parent).ok_or_else(protocol_error)?;
                    clipseg_onnx::generate_mask(
                        &clipseg, models_root, &reference, prompt, threshold, grow, &cancel_img,
                    )?
                };
                if !use_worker { encoded.push(encode_fast_png(&reference)?); }
                let prepared = anima_inpaint::Composite::new(reference.into_rgb8(), mask)?;
                if !use_worker {
                    encoded_mask = Some(encode_fast_mask(&prepared.mask)?);
                }
                composite = Some(Arc::new(prepared));
                continue;
            }
            let prepared = if h3_image {
                pad_image_gray(image, 1024, 1024, &cancel_img)?
            } else {
                image
            };
            if use_worker {
                if is_anima {
                    if index != 0 { return Err(protocol_error()); }
                    raw_input = Some(prepared.into_rgb8());
                } else {
                    raw_refs.push(prepared.into_rgb8());
                }
            } else {
                encoded.push(encode_fast_png(&prepared)?);
            }
        }
        Ok((encoded, composite, raw_input, raw_refs, encoded_mask))
    })
    .await
    .map_err(|_| ApiError::new(500, "INVALID_IMAGE", "关键帧参考图预处理失败"))??;

    let loras = request["loras"].as_array().map_or(&[][..], Vec::as_slice);
    // Keep MOSS tiled across placements. Untiled FLUX.2 decoding lifts shadows and
    // washes out chroma/contrast across the full frame (verified MAE=10.78 on identical latents).
    let untile_anima = server.identity.placement == WeightPlacement::AnimaResident;
    let mut payload = image_payload(request, spec, refs, loras, untile_anima)?;
    if use_worker && is_anima && (raw_input.is_some() || composite.is_some()) {
        // This is image-conditioned even though no encoded image is in the JSON.
        payload["sample_params"].as_object_mut().ok_or_else(protocol_error)?.remove("custom_sigmas");
        payload["strength"] = data["denoisingStrength"].clone();
    }
    let hires = spec["family"] == "anima" && data["hiresFix"] == true;
    let sharpen_anima = spec["family"] == "anima" && !hires && composite.is_none() && request["inputImagePath"].is_null();
    let (hires_observation, sharpening, png) = if use_worker {
        #[cfg(windows)]
        {
            super::worker::execute(inner, server, job, request, spec, output, &mut payload,
                raw_input, raw_refs, composite, standalone_upscale, sharpen_anima, cancel).await?
        }
        #[cfg(not(windows))]
        unreachable!()
    } else {
        if let Some(mask) = encoded_mask {
            payload["mask_image"] = Value::String(mask);
        }
        let mut pixel_only = false;
        let hires_observation = if hires {
            let upscaler = data["hiresUpscaler"].as_str().ok_or_else(protocol_error)?;
            let (target, mut observation) = anima_hires(spec, data)?;
            pixel_only = matches!(upscaler, "Remacri" | "4xNomos2_hq_mosr");
            let resized = if pixel_only { output.to_owned() } else { output.with_file_name("hires-init.png") };
            let init = if let Some((upscale, pixels)) = standalone_upscale {
                observation["upscale"] = upscale;
                Some(tokio::task::spawn_blocking(move || encode_fast_png(&DynamicImage::ImageRgb8(pixels)))
                    .await.map_err(|_| protocol_error())??)
            } else {
                let base = output.with_file_name("hires-base.png");
                let base_style = composite.clone().map_or(ImagePassOutput::Original, ImagePassOutput::CompositeAnima);
                execute_image_pass(server, job, &mut payload, Some(&base), base_style, cancel).await?;
                if let Some(model) = request["upscaleModelPath"].as_str() {
                    observation["upscale"] = upscale::run_esrgan_upscale(inner, job, upscale::UpscaleRequest {
                        model: Path::new(model), source: &base, output: &resized, target, moss_scale: None, source_dimensions: None,
                    }, cancel).await?;
                } else {
                    upscale::lanczos_png(base, resized.clone(), target, cancel).await?;
                }
                None
            };
            if !pixel_only {
                payload["init_image"] = Value::String(match init {
                    Some(encoded) => encoded,
                    None => encode_hires_input_file(resized, cancel).await?,
                });
                if let Some(base_composite) = composite.take() {
                    let token = cancel.clone();
                    let resized = tokio::task::spawn_blocking(move || -> Result<_> {
                        let next = base_composite.resized(target, &token)?;
                        let encoded = encode_fast_mask(&next.mask)?;
                        Ok((Arc::new(next), encoded))
                    }).await.map_err(|_| protocol_error())??;
                    composite = Some(resized.0);
                    payload["mask_image"] = Value::String(resized.1);
                }
                configure_anima_refinement(&mut payload, data, target, untile_anima);
            }
            Some(observation)
        } else {
            None
        };
        let sharpening = if composite.is_none() && hires && data["hiresUpscaler"] == "4x-UltraSharp" {
            anima_rcas::HIRES_STRENGTH
        } else if sharpen_anima {
            anima_rcas::STRENGTH
        } else {
            0.0
        };
        let output_style = if let Some(composite) = composite {
            ImagePassOutput::CompositeAnima(composite)
        } else if sharpening > 0.0 {
            ImagePassOutput::SharpenAnima(sharpening)
        } else if spec["family"] == "moss-image"
            && !server.identity.text_encoder_cpu
            && server.identity.backend.starts_with("cuda")
        {
            ImagePassOutput::CheckMoss
        } else {
            ImagePassOutput::Original
        };
        let png = if pixel_only {
            set_stage(job, "saving").await;
            None
        } else {
            execute_image_pass(server, job, &mut payload, (!buffer_png).then_some(output), output_style, cancel).await?
        };

        (hires_observation, sharpening, png.map(|(bytes, transport)| (Png::Ready(Arc::new(bytes)), transport)))
    };

    let diff_sha = components.get("diffusion-model").map(|(_, sha)| sha.as_str()).unwrap_or("");
    let mut observation = json!({
        "adapter": model_id,
        "modelSha256": diff_sha,
        "memoryPolicy": if server.identity.placement.resident() { "resident" } else { "offload" },
        "modelIdentityScope": "full-byte-chunk-sha256",
        "weightReuse": weights_reused,
        "modelReused": weights_reused,
        "contextId": server.context_id,
        "loadCount": server.loads,
        "workerPid": server.pid,
        "contextJobs": server.completed,
        "referenceCount": ref_count,
        "runner": "sd-cpp",
    });
    if buffer_png {
        if !server.identity.placement.resident() {
            observation["vramBudgetGiB"] = json!(server.identity.budget_gib);
        }
        observation["prewarmed"] = json!(reused && server.prewarmed);
    }
    if prewarm_handoff {
        observation["prewarmHandoff"] = json!(true);
    }
    server.prewarmed = false;
    if let Some(mode) = inpaint_mode {
        observation["inpaintMode"] = json!(mode);
    }
    if sharpening > 0.0 {
        observation["rcasStrength"] = json!(sharpening);
    }
    if sharpen_anima {
        if payload["sample_params"]["custom_sigmas"].is_array() {
            observation["samplingRevision"] = json!("anima-python-flowmatch-v1");
        }
    }
    if spec["family"] == "moss-image" {
        observation["mossWeightPlacement"] = json!(match server.identity.placement {
            WeightPlacement::MossResident => "resident",
            WeightPlacement::MossStaged => "staged",
            WeightPlacement::MossCompact => "compact",
            _ => "disk",
        });
        observation["mossAdaKernels"] = json!(server.ada_kernels);
        if let Some(ttl) = server.effective_idle_secs() {
            observation["mossWeightIdleSeconds"] = json!(ttl);
        }
        #[cfg(windows)]
        if let Some(sample) = server.worker.as_ref().and_then(|worker| worker.budget) {
            observation["dxgiBudgetMiB"] = json!(sample.budget >> 20);
            observation["dxgiUsageMiB"] = json!(sample.usage >> 20);
        }
        observation["mossAcceleration"] = if payload["cache_mode"] == "spectrum" {
            let steps = payload["sample_params"]["sample_steps"].as_u64().unwrap_or(50);
            let warmup = moss_spectrum_warmup(steps);
            json!({"algorithm":"sd-cpp-spectrum","requested":true,"effective":"spectrum",
                "warmupSteps":warmup,"windowSize":2,"flexWindow":spectrum_flex(data),"stopPercent":0.80})
        } else {
            json!({"algorithm":"off","requested":false})
        };
    } else if payload["cache_mode"] == "easycache" {
        observation["cacheMode"] = json!("easycache");
        observation["teaCacheThresh"] = json!(easycache_threshold(data));
    }
    if server.identity.int8_fused {
        observation["quantization"] = json!("w8a8-int8");
        observation["animaPrepacked"] = json!(server.anima_prepacked);
    }
    if server.identity.text_encoder_cpu {
        observation["textEncoderCpu"] = json!(true);
    }
    if server.ada_kernels {
        observation["cudaKernels"] = json!(if server.split_kernels { "ada-h256-ext-v1" } else { "ada-h256-v1" });
    }
    if let Some(Value::Object(hires)) = hires_observation {
        observation.as_object_mut().unwrap().extend(hires);
    }
    if let Some((_, transport)) = &png {
        observation["imageTransport"] = json!(transport);
    }
    Ok((observation, png.map(|(bytes, _)| bytes)))
}

pub(super) fn anima_hires(spec: &Value, data: &Value) -> Result<((u32, u32), Value)> {
    let width = data["width"].as_u64().ok_or_else(protocol_error)? as u32;
    let height = data["height"].as_u64().ok_or_else(protocol_error)? as u32;
    let scale = data["hiresScale"].as_f64().ok_or_else(protocol_error)?;
    let upscaler = data["hiresUpscaler"].as_str().ok_or_else(protocol_error)?;
    let pixel_only = matches!(upscaler, "Remacri" | "4xNomos2_hq_mosr");
    let target = adapters::anima_hires_dimensions_for(spec, width, height, scale, pixel_only);
    Ok((target, json!({"hiresFix":true, "hiresOnly":data["hiresOnly"] == true,
        "hiresUpscaler":upscaler,"hiresScale":scale,"hiresWidth":target.0,"hiresHeight":target.1})))
}

/// WebUI/Forge `Hires steps` specifies the actual denoising steps executed after
/// applying `strength`, whereas sd.cpp img2img runs `floor(sample_steps * strength)`.
/// Convert so e.g. `hiresSteps=10, strength=0.8` passes `sample_steps=13` (10 actual steps).
fn forge_hires_total_steps(hires_steps: u64, strength: f64) -> u64 {
    if !(0.0..1.0).contains(&strength) || !strength.is_finite() {
        return hires_steps;
    }
    let mut total = ((hires_steps as f64) / strength).ceil() as u64;
    if ((total as f64) * strength).floor() < hires_steps as f64 {
        total = total.saturating_add(1);
    }
    total.clamp(hires_steps, 100)
}

pub(super) fn configure_anima_refinement(payload: &mut Value, data: &Value, target: (u32, u32), resident_vram: bool) {
    payload["width"] = json!(target.0);
    payload["height"] = json!(target.1);
    set_image_vae_tiling(payload, resident_vram);
    payload["strength"] = data["hiresDenoise"].clone();
    // Do not leak first-pass EasyCache step-skipping or text-only custom sigmas
    // into the short-step refinement pass.
    if let Some(obj) = payload.as_object_mut() {
        obj.remove("cache_mode");
        obj.remove("cache_option");
    }
    let sample = &mut payload["sample_params"];
    if let Some(obj) = sample.as_object_mut() {
        obj.remove("custom_sigmas");
    }
    let denoise = data["hiresDenoise"].as_f64().unwrap_or(1.0);
    let is_ultrasharp = data["hiresUpscaler"] == "4x-UltraSharp";
    if let Some(steps) = data["hiresSteps"].as_u64().filter(|steps| *steps > 0) {
        let effective_steps = if is_ultrasharp {
            forge_hires_total_steps(steps, denoise)
        } else {
            steps
        };
        sample["sample_steps"] = json!(effective_steps);
    }
    if let Some(cfg) = data["hiresCfg"].as_f64().filter(|cfg| *cfg > 0.) {
        sample["guidance"]["txt_cfg"] = json!(cfg);
    }
    if is_ultrasharp {
        sample["sample_method"] = json!("euler");
        sample["scheduler"] = json!("discrete"); // sd.cpp name for Normal
        sample["flow_shift"] = json!(3.0);
    }
}


/// MOSS prompts are natural-language/tag descriptions (and optional layout JSON) without WebUI
/// emphasis syntax; escaping unescaped delimiters preserves literal characters such as
/// `(arknights)` and `[x1, y1, x2, y2]` and avoids sd.cpp attention-weight parsing artifacts.
pub(super) fn escape_moss_literal_prompt(prompt: &str) -> String {
    let mut out = String::with_capacity(prompt.len());
    let mut escaped = false;
    for ch in prompt.chars() {
        if escaped {
            out.push(ch);
            escaped = false;
            continue;
        }
        if ch == '\\' {
            out.push(ch);
            escaped = true;
            continue;
        }
        if matches!(ch, '(' | ')' | '[' | ']') {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

/// Detect catastrophic neon-green output; only candidates passing both color
/// gates need neighboring-pixel reads for the total-variation check.
pub(super) fn moss_rgb_corrupted_slice(pixels: &[u8], w: u32, h: u32) -> bool {
    if w < 16 || h < 16 || pixels.len() < (w as usize) * (h as usize) * 3 {
        return false;
    }
    let stride = 4usize;
    let row_bytes = w as usize * 3;
    let samples = u64::from((w - 1).div_ceil(stride as u32)) * u64::from((h - 1).div_ceil(stride as u32));
    let mut neon_green = 0u64;
    let mut clipped = 0u64;
    let pixel = |x: u32, y: u32| -> [u8; 3] {
        let off = y as usize * row_bytes + x as usize * 3;
        [pixels[off], pixels[off + 1], pixels[off + 2]]
    };
    for y in (0..h - 1).step_by(stride) {
        for x in (0..w - 1).step_by(stride) {
            let [r, g, b] = pixel(x, y);
            if g >= 180 && g >= r.saturating_add(60) && g >= b.saturating_add(60) {
                neon_green += 1;
            }
            if r >= 250 || g >= 250 || b >= 250 {
                clipped += 1;
            }
        }
    }
    if (neon_green as f64 / samples as f64) < 0.12 || (clipped as f64 / samples as f64) < 0.15 {
        return false;
    }
    let mut tv_sum = 0u64;
    for y in (0..h - 1).step_by(stride) {
        for x in (0..w - 1).step_by(stride) {
            let [r, g, b] = pixel(x, y);
            let [rx, gx, bx] = pixel(x + 1, y);
            let [ry, gy, by] = pixel(x, y + 1);
            tv_sum += (r.abs_diff(rx) as u64 + g.abs_diff(gx) as u64 + b.abs_diff(bx) as u64)
                + (r.abs_diff(ry) as u64 + g.abs_diff(gy) as u64 + b.abs_diff(by) as u64);
        }
    }
    tv_sum as f64 / (samples * 6) as f64 >= 12.0
}

pub(super) fn moss_rgb_corrupted(rgb: &image::RgbImage) -> bool {
    let (w, h) = rgb.dimensions();
    moss_rgb_corrupted_slice(rgb.as_raw(), w, h)
}

pub(super) fn moss_output_corrupted(image: &DynamicImage) -> bool {
    match image.as_rgb8() {
        Some(rgb) => moss_rgb_corrupted(rgb),
        None => moss_rgb_corrupted(&image.to_rgb8()),
    }
}

pub(super) enum ImagePassOutput {
    Original,
    CheckMoss,
    SharpenAnima(f32),
    CompositeAnima(Arc<anima_inpaint::Composite>),
}

async fn encode_image_http_body(payload: &mut Value) -> std::result::Result<Vec<u8>, HttpFailure> {
    let data_size = [
        payload["init_image"].as_str(),
        payload["mask_image"].as_str(),
    ].into_iter().flatten()
        .chain(payload["ref_images"].as_array().into_iter().flatten().filter_map(Value::as_str))
        .fold(0usize, |size, image| size.saturating_add(image.len()));
    if data_size <= SYNC_JSON_LIMIT {
        return encode_worker_json(payload);
    }
    // Move large reference data to the blocking worker, rather than cloning
    // it to leave the async thread available to stop or observe other jobs.
    // A dropped attempt discards its payload; a successful first pass can reuse it.
    let original = std::mem::take(payload);
    let (original, body) = tokio::task::spawn_blocking(move || {
        let body = encode_worker_json(&original);
        (original, body)
    }).await.map_err(|_| HttpFailure::Protocol("图片请求编码未完成".into()))?;
    *payload = original;
    body
}

async fn decode_completed_image(mut state: Value) -> Result<Vec<u8>> {
    let encoded = state.get_mut("result")
        .and_then(|result| result.get_mut("images"))
        .and_then(|images| images.get_mut(0))
        .and_then(|image| image.get_mut("b64_json"))
        .map(Value::take);
    let Some(Value::String(encoded)) = encoded else {
        return Err(protocol_error());
    };
    if encoded.len() > output::MAX_PNG_BYTES.div_ceil(3) * 4 {
        return Err(protocol_error());
    }
    drop(state);
    let large = encoded.len() > SYNC_JSON_LIMIT;
    let decode = move || B64.decode(encoded).map_err(|_| protocol_error());
    // Older HTTP runners return Base64 instead of a binary PNG. Move the
    // existing string, leaving the async executor free to process other jobs.
    if large {
        tokio::task::spawn_blocking(decode).await.map_err(|_| protocol_error())?
    } else {
        decode()
    }
}

pub(super) async fn execute_image_pass(
    server: &mut SdCppServer,
    job: &Arc<Job>,
    payload: &mut Value,
    output: Option<&Path>,
    output_style: ImagePassOutput,
    cancel: &CancellationToken,
) -> Result<Option<(Vec<u8>, &'static str)>> {
    let width = payload["width"].as_u64().ok_or_else(protocol_error)? as u32;
    let height = payload["height"].as_u64().ok_or_else(protocol_error)? as u32;
    let steps = payload["sample_params"]["sample_steps"].as_u64().ok_or_else(protocol_error)?;
    let log_offset = tokio::fs::metadata(server.log_path()).await.map(|m| m.len()).unwrap_or(0);
    let mut commit = CommitTracker::new();
    if cancel.is_cancelled() {
        return Err(ApiError::new(499, "ABORT_ERR", "独立推理已取消"));
    }

    set_stage(job, "sampling").await;
    {
        let mut state = job.state.lock().await;
        if state.status == "running" {
            state.progress = None;
            state.preview = None;
        }
    }
    commit.observe();
    let accepted = match tokio::select! {
        biased;
        _ = cancel.cancelled() => return Err(closed()),
        result = async {
            let body = encode_image_http_body(payload).await?;
            server.request(reqwest::Method::POST, "/sdcpp/v1/img_gen", Some(body), Duration::from_secs(40))
                .await?.into_json()
        } => result,
    } {
        Ok(val) => val,
        Err(failure) => {
            return Err(build_failure(
                server,
                &format!("原生图像任务提交失败。{}", failure.description()),
                &FailureContext {
                    log_path: &server.log_path(),
                    log_offset,
                    stage: "sampling",
                    commit: &commit,
                    diagnostic_file: None,
                    video: false,
                },
            )
            .await);
        }
    };
    let job_path = accepted_job_path(&accepted)?;
    let result_query = match &output_style {
        ImagePassOutput::SharpenAnima(strength) => format!("result=png&rcas={strength}"),
        _ => "result=png".into(),
    };

    let deadline = Instant::now() + Duration::from_secs(40 * 60);
    let mut last_step: Option<u64> = None;
    let mut last_preview = None;
    let mut decoding = false;
    let response = async {
        loop {
            if Instant::now() >= deadline {
                return Err(build_failure(
                    server,
                    "关键帧任务超过 40 分钟。",
                    &FailureContext {
                        log_path: &server.log_path(),
                        log_offset,
                        stage: "sampling",
                        commit: &commit,
                        diagnostic_file: None,
                        video: false,
                    },
                )
                .await);
            }
            commit.observe();
            if server.exit_status()?.is_some() {
                return Err(build_failure(
                    server,
                    "关键帧 CUDA 进程已退出。",
                    &FailureContext {
                        log_path: &server.log_path(),
                        log_offset,
                        stage: "sampling",
                        commit: &commit,
                        diagnostic_file: None,
                        video: false,
                    },
                )
                .await);
            }
            let path = job_poll_path(&job_path, &result_query, last_preview);
            let state = match server.request(reqwest::Method::GET, &path, None, Duration::from_secs(20)).await {
                Ok(WorkerResponse::Png { bytes, server_rcas }) => {
                    return Ok((bytes, "sd-cpp-png", server_rcas));
                }
                Ok(WorkerResponse::Json(value)) => value,
                Err(_) => {
                    return Err(build_failure(
                        server,
                        "关键帧 CUDA 进程在出图时中断。",
                        &FailureContext {
                            log_path: &server.log_path(),
                            log_offset,
                            stage: "sampling",
                            commit: &commit,
                            diagnostic_file: None,
                            video: false,
                        },
                    )
                    .await);
                }
            };
            if state["progress"]["stage"] == "vae_decode" && !decoding {
                set_stage(job, "decoding").await;
                decoding = true;
            }
            if let Some((step, total)) = image_sample_progress(&state["progress"], steps)
                && last_step.is_none_or(|prev| step > prev)
            {
                last_step = Some(step);
                let preview = read_job_preview(&state["preview"], &mut last_preview);
                set_progress(job, step, total, preview.map(crate::generation::SamplerPreview::Inline)).await;
            }
            match state["status"].as_str() {
                Some("completed") => {
                    return Ok((decode_completed_image(state).await?, "sd-cpp-base64", false));
                }
                Some("failed" | "cancelled") => {
                    let err_detail = job_error_message(&state);
                    return Err(build_failure(
                        server,
                        &format!("原生图像生成失败。{err_detail}"),
                        &FailureContext {
                            log_path: &server.log_path(),
                            log_offset,
                            stage: "sampling",
                            commit: &commit,
                            diagnostic_file: None,
                            video: false,
                        },
                    )
                    .await);
                }
                _ => {}
            }
            tokio::time::sleep(Duration::from_millis(80)).await;
        }
    };
    let (png_bytes, transport, server_rcas) = tokio::select! {
        biased;
        _ = cancel.cancelled() => {
            cancel_server_job(server, &job_path).await;
            return Err(closed());
        }
        result = response => result?,
    };

    set_stage(job, "saving").await;
    server.verify_leases(cancel).await?;

    if png_bytes.is_empty() || png_bytes.len() > output::MAX_PNG_BYTES {
        return Err(protocol_error());
    }
    let expected_dims = (width, height);
    let output_path = output.map(Path::to_owned);
    let cancel_save = cancel.clone();
    let result = tokio::task::spawn_blocking(move || -> Result<_> {
        if cancel_save.is_cancelled() {
            return Err(ApiError::new(499, "ABORT_ERR", "独立推理已取消"));
        }
        let png_bytes = match &output_style {
            ImagePassOutput::SharpenAnima(strength) => anima_rcas::finish(png_bytes, expected_dims, *strength, server_rcas, &cancel_save)?,
            ImagePassOutput::CompositeAnima(composite) => composite.paste_png(&png_bytes, &cancel_save)?,
            ImagePassOutput::Original | ImagePassOutput::CheckMoss => {
                let reader = image::ImageReader::with_format(Cursor::new(&png_bytes), ImageFormat::Png);
                let dims = reader
                    .into_dimensions()
                    .map_err(|_| ApiError::new(502, "INVALID_MODEL_OUTPUT", "关键帧 PNG 格式无效。"))?;
                if dims != expected_dims {
                    return Err(ApiError::new(
                        502,
                        "INVALID_MODEL_OUTPUT",
                        "关键帧画布或文件格式与任务不一致。",
                    ));
                }
                let decoded = image::load_from_memory_with_format(&png_bytes, ImageFormat::Png)
                    .map_err(|_| ApiError::new(502, "INVALID_MODEL_OUTPUT", "关键帧 PNG 解码失败。"))?;
                if matches!(output_style, ImagePassOutput::CheckMoss) && moss_output_corrupted(&decoded) {
                    return Err(ApiError::new(
                        502,
                        MOSS_CORRUPTED_OUTPUT_CODE,
                        "检测到 MOSS GPU 文本编码异常输出，准备切换到 CPU 文本编码重试。",
                    ));
                }
                png_bytes
            }
        };
        if cancel_save.is_cancelled() {
            return Err(ApiError::new(499, "ABORT_ERR", "独立推理已取消"));
        }
        if let Some(path) = output_path {
            let mut out = std::fs::OpenOptions::new().write(true).create_new(true).open(path)?;
            out.write_all(&png_bytes)?;
            Ok(None)
        } else {
            Ok(Some((png_bytes, transport)))
        }
    })
    .await
    .map_err(|_| ApiError::new(500, "INVALID_MODEL_OUTPUT", "关键帧保存未完成"))??;

    server.completed += 1;
    server.last_image_at = Some(Instant::now());
    Ok(result)
}

pub(super) fn image_sample_progress(progress: &Value, requested_steps: u64) -> Option<(u64, u64)> {
    if progress["unit"] != "steps" || progress["stage"].as_str().is_some_and(|stage| stage != "sampling") {
        return None;
    }
    let total = progress["total"].as_u64().unwrap_or(requested_steps);
    progress["completed"].as_u64().filter(|step| total > 0 && *step <= total).map(|step| (step, total))
}

pub(super) async fn run_moss_upscale(
    inner: &Arc<Inner>,
    job: &Job,
    request: &Value,
    output: &Path,
    cancel: &CancellationToken,
) -> Result<Output> {
    let data = &request["input"];
    let scale = data["mossUpscaleScale"].as_f64().ok_or_else(protocol_error)?;
    let side = |key: &str| data[key].as_u64().and_then(|side| u32::try_from(side).ok()).ok_or_else(protocol_error);
    let target = (side("width")?, side("height")?);
    let model = Path::new(request["upscaleModelPath"].as_str().ok_or_else(protocol_error)?);
    let source = Path::new(request["inputImagePath"].as_str().ok_or_else(protocol_error)?);

    // Pixel-only jobs own the GPU slot. Release any idle diffusion weights first.
    if let Some(mut resident) = inner.native.worker.lock().await.take() {
        resident.stop().await?;
        inner.native.queue.resident(None);
    }
    let mut observation = upscale::run_esrgan_upscale(inner, job, upscale::UpscaleRequest {
        model, source, output, target, moss_scale: Some(scale),
        source_dimensions: None,
    }, cancel).await?;
    observation["operation"] = json!("moss-upscale");
    observation["scale"] = json!(scale);
    let runtime_observation = observations::capture(&observation);
    let metadata = tokio::fs::symlink_metadata(output).await?;
    if !metadata.is_file() || metadata.file_type().is_symlink() || metadata.len() > 32 * 1024 * 1024 {
        return Err(protocol_error());
    }
    output::validate(output, false, cancel).await?;
    {
        let mut state = job.state.lock().await;
        if state.status == "running" {
            Arc::make_mut(&mut state.metadata)["nativeRuntime"] = runtime_observation;
        }
    }
    results::publish(inner, job, output, metadata.len(), cancel).await
}

pub(super) fn can_keep_anima_for_upscale(
    data: &Value,
    loaded_model: &str,
    placement: WeightPlacement,
    free: Option<u64>,
) -> bool {
    // The 256 px ESRGAN pass peaks around 2.5 GiB including its own CUDA context.
    // It finishes before VAE encoding and denoising start.
    data["hiresUpscaler"] == "4x-UltraSharp"
        && data["modelId"] == loaded_model
        && placement == WeightPlacement::AnimaResident
        && free.is_some_and(|bytes| bytes >= 3 * super::server::GIB)
}

pub(super) async fn upscale_anima_result(
    inner: &Inner,
    job: &Job,
    request: &Value,
    spec: &Value,
    output: &Path,
    cancel: &CancellationToken,
) -> Result<(Value, Option<image::RgbImage>)> {
    let data = &request["input"];
    let (target, mut observation) = anima_hires(spec, data)?;
    let source = Path::new(request["inputImagePath"].as_str().ok_or_else(protocol_error)?);
    let model = Path::new(request["upscaleModelPath"].as_str().ok_or_else(protocol_error)?);
    let dimensions = (
        data["width"].as_u64().ok_or_else(protocol_error)? as u32,
        data["height"].as_u64().ok_or_else(protocol_error)? as u32,
    );
    // The job owns the GPU slot. Leave a compatible worker in its idle slot until
    // take_sd_cpp checks the full identity, including ordered LoRAs and file leases.
    let keep = !crate::fast_trust::strict() && matches!(inner.native.worker.lock().await.as_ref(),
        Some(Resident::SdCpp(server)) if server.model_loaded && can_keep_anima_for_upscale(
            data, &server.model, server.identity.placement, cuda_free_bytes(&server.identity.backend)));
    if !keep {
        inner.native.retire_worker().await?;
    }
    let run = || upscale::run_esrgan(inner, job, upscale::UpscaleRequest {
        model, source, output, target, moss_scale: None,
        source_dimensions: Some(dimensions),
    }, None, !matches!(data["hiresUpscaler"].as_str(), Some("Remacri" | "4xNomos2_hq_mosr")), cancel);
    let (report, pixels) = match run().await {
        Err(error) if keep && error.code == "OUT_OF_MEMORY" && !cancel.is_cancelled() => {
            inner.native.retire_worker().await?;
            run().await?
        }
        result => result?,
    };
    observation["upscale"] = report;
    Ok((observation, pixels))
}

#[cfg(test)]
mod hires_refinement_tests {
    use super::*;

    #[test]
    fn vae_tiling_keeps_resident_hires_portrait_untiled_and_uses_512_tiles_when_needed() {
        let mut portrait_hires = json!({"width": 1248, "height": 1824});
        set_image_vae_tiling(&mut portrait_hires, true);
        assert_eq!(portrait_hires["vae_tiling_params"], json!({"enabled": false}));

        let mut large_hires = json!({"width": 1440, "height": 2304});
        set_image_vae_tiling(&mut large_hires, true);
        assert_eq!(
            large_hires["vae_tiling_params"],
            json!({"enabled": true, "tile_size_w": 512, "tile_size_h": 512, "target_overlap": 0.25})
        );

        let mut offload = json!({"width": 1024, "height": 1024});
        set_image_vae_tiling(&mut offload, false);
        assert_eq!(
            offload["vae_tiling_params"],
            json!({"enabled": true, "tile_size_w": 512, "tile_size_h": 512, "target_overlap": 0.25})
        );
    }

    #[test]
    fn ultrasharp_refinement_matches_forge_actual_steps_and_clears_first_pass_cache() {
        let mut payload = json!({
            "width": 832,
            "height": 1216,
            "cache_mode": "easycache",
            "cache_option": "threshold=0.120,start=0.12,end=0.95",
            "sample_params": {
                "sample_steps": 30,
                "sample_method": "res_multistep",
                "scheduler": "sgm_uniform",
                "custom_sigmas": [1.0, 0.5, 0.0],
                "guidance": {"txt_cfg": 4.5},
            },
        });
        let data = json!({
            "hiresUpscaler": "4x-UltraSharp",
            "hiresSteps": 10,
            "hiresDenoise": 0.8,
            "hiresCfg": 5.5,
        });
        configure_anima_refinement(&mut payload, &data, (1248, 1824), true);

        assert!(payload.get("cache_mode").is_none());
        assert!(payload.get("cache_option").is_none());
        assert!(payload["sample_params"].get("custom_sigmas").is_none());
        assert_eq!(payload["strength"], json!(0.8));
        // floor(13 * 0.8) = 10 actual denoising steps matching WebUI/Forge Hires steps = 10
        assert_eq!(payload["sample_params"]["sample_steps"], json!(13));
        assert_eq!(payload["sample_params"]["sample_method"], json!("euler"));
        assert_eq!(payload["sample_params"]["scheduler"], json!("discrete"));
        assert_eq!(payload["sample_params"]["flow_shift"], json!(3.0));
        assert_eq!(payload["sample_params"]["guidance"]["txt_cfg"], json!(5.5));
        assert_eq!(payload["vae_tiling_params"], json!({"enabled": false}));
    }
}
