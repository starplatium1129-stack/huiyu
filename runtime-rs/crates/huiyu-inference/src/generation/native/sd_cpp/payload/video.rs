//! Wan and H3 video payloads, sampling progress, and final clip assembly.

use super::super::{
    leases::{LORA_TAG, invalid_lora, parse_lora_prompt},
    media::{encode_fast_png, encode_video_clip, fit_image_rgb, open_still_image},
    server::{
        CommitTracker, FailureContext, PreviewCursor, SdCppServer, accepted_job_path, build_failure,
        cancel_server_job, encode_worker_json, job_error_message, job_poll_path, parse_wan_log_metrics,
        read_job_preview, read_log_tail, wan_diagnostic_path,
    },
    set_progress, set_stage,
};
use super::super::super::{Engine, Job, adapters, closed, protocol_error};
use crate::error::{ApiError, Result};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};
use tokio_util::sync::CancellationToken;

pub(in super::super) fn graph_budget(input: &Value, spec: &Value, tier: &str) -> u64 {
    let width = input["width"].as_u64().unwrap_or(832);
    let height = input["height"].as_u64().unwrap_or(480);
    let frames = input["frames"].as_u64().unwrap_or(81);
    let tokens = (width / 16) * (height / 16) * ((frames + 3) / 4);
    let budgets = &spec["graphBudgetGiB"];
    if tier == "conservative" && tokens <= 16_384 {
        return budgets["conservative480"].as_u64().unwrap_or(5);
    }
    if tokens <= 35_000 {
        if width * height >= 960 * 960 || tokens > 16_384 {
            return budgets["highTokenCount"].as_u64().unwrap_or(8);
        }
        return budgets["balanced480"].as_u64().unwrap_or(7);
    }
    budgets["highTokenCount720"].as_u64().unwrap_or(11)
}

pub(in super::super) fn wan_tile_pixels(tier: &str, shot_budget: u64, spec: &Value) -> u64 {
    let high_token_budget = spec["graphBudgetGiB"]["highTokenCount"]
        .as_u64()
        .unwrap_or(8);
    if tier == "conservative" {
        128
    } else if shot_budget > high_token_budget {
        384
    } else {
        256
    }
}

pub(in super::super) fn lightx2v_sigmas(total: u64) -> Vec<f64> {
    (0..=total)
        .rev()
        .map(|i| {
            let t = i as f64 / total as f64;
            5.0 * t / (1.0 + 4.0 * t)
        })
        .collect()
}

pub(in super::super) fn h3_turbo_prompt(prompt: &str, steps: u64) -> Result<String> {
    if !matches!(steps, 4 | 8) || LORA_TAG.is_match(prompt) {
        return Err(invalid_lora());
    }
    Ok(format!("{prompt} <lora:turbo-{steps}:1.0>"))
}

pub(in super::super) fn h3_video_payload(input: &Value) -> Result<Value> {
    let tagged = h3_turbo_prompt(input["prompt"].as_str().ok_or_else(protocol_error)?,
        input["steps"].as_u64().ok_or_else(protocol_error)?)?;
    // The CLI accepts prompt tags. The pinned async server takes the same
    // binding in its structured LoRA array.
    let (prompt, loras) = parse_lora_prompt(&tagged)?;
    let (name, multiplier) = loras[0];
    Ok(json!({
        "prompt": prompt,
        "lora": [{"path": format!("{name}.safetensors"), "multiplier": multiplier, "is_high_noise": false}],
        "sample_params": {
            "sample_steps": input["steps"],
            "guidance": {"txt_cfg": 1.0}
        }
    }))
}

pub(in super::super) async fn execute_video(
    engine: &Engine,
    server: &mut SdCppServer,
    job: &Arc<Job>,
    request: &Value,
    spec: &Value,
    components: &BTreeMap<String, (PathBuf, String)>,
    output: &Path,
    reused: bool,
    context_budget: u64,
    tile: u64,
    tier: &str,
    cancel: &CancellationToken,
) -> Result<Value> {
    let data = &request["input"];
    let model_id = data["modelId"].as_str().ok_or_else(protocol_error)?;
    let h3 = model_id == adapters::H3_VIDEO;
    let width = data["width"].as_u64().ok_or_else(protocol_error)? as u32;
    let height = data["height"].as_u64().ok_or_else(protocol_error)? as u32;
    let total = data["steps"].as_u64().ok_or_else(protocol_error)?;
    let frames = data["frames"].as_u64().ok_or_else(protocol_error)?;
    let fps = data["fps"].as_u64().ok_or_else(protocol_error)?;
    let half = total / 2;

    let diagnostic = if h3 { None } else { wan_diagnostic_path(&job.id, output, tier) };
    let mut commit = CommitTracker::new();
    set_stage(job, "preparing_image").await;

    let init_path = request["inputImagePath"].as_str().map(PathBuf::from);
    let last_path = request["lastFramePath"].as_str().map(PathBuf::from);
    if init_path.is_none() && (!h3 || last_path.is_some()) {
        return Err(ApiError::new(400, "MODEL_INPUT_MODE", "所选视频模式需要首帧。"));
    }
    let has_last = last_path.is_some();

    let mut params = if h3 { h3_video_payload(data)? } else { json!({
        "prompt": data["prompt"],
        "moe_boundary": spec["boundaryRatio"],
        "sample_params": {
            "scheduler": "discrete",
            "sample_method": "euler",
            "sample_steps": half,
            "flow_shift": 5.0,
            "custom_sigmas": lightx2v_sigmas(total),
            "guidance": {"txt_cfg": 1.0},
        },
        "high_noise_sample_params": {
            "sample_method": "euler",
            "sample_steps": half,
            "guidance": {"txt_cfg": 1.0},
        },
        "vae_tiling_params": {
            "enabled": true,
            "temporal_tiling": true,
            "tile_size_w": tile,
            "tile_size_h": tile,
            "target_overlap": 0.25,
        },
        "preview": "proj",
        "preview_interval": 1,
    }) };
    params["width"] = json!(width);
    params["height"] = json!(height);
    params["seed"] = data["seed"].clone();
    params["video_frames"] = json!(frames);
    params["fps"] = json!(fps);
    params["output_format"] = json!("avi");
    params["output_compression"] = json!(100);
    let cancel_img = cancel.clone();
    let body = tokio::task::spawn_blocking(move || -> Result<_> {
        for (field, path) in [("init_image", init_path), ("end_image", last_path)] {
            if let Some(path) = path {
                if cancel_img.is_cancelled() {
                    return Err(closed());
                }
                let image = fit_image_rgb(open_still_image(&path)?, width, height, &cancel_img)?;
                params[field] = Value::String(encode_fast_png(&image)?);
            }
        }
        if cancel_img.is_cancelled() {
            return Err(closed());
        }
        // The JSON can contain two base64 frame strings. Transfer ownership
        // directly and serialize on this blocking preparation worker.
        encode_worker_json(&params).map_err(|_| protocol_error())
    })
    .await
    .map_err(|_| ApiError::new(500, "INVALID_IMAGE", "视频首尾帧预处理失败"))??;

    if cancel.is_cancelled() {
        return Err(ApiError::new(499, "ABORT_ERR", "独立推理已取消"));
    }

    let log_offset = std::fs::metadata(server.log_path())
        .map(|m| m.len())
        .unwrap_or(0);
    let mut job_stage = String::from("submitting");
    commit.observe();

    let submitted = match tokio::select! {
        biased;
        _ = cancel.cancelled() => return Err(closed()),
        result = server.request(reqwest::Method::POST, "/sdcpp/v1/vid_gen", Some(body), Duration::from_secs(30)) => result.and_then(|response| response.into_json()),
    } {
        Ok(val) => val,
        Err(err) => {
            return Err(build_failure(
                server,
                &err.description(),
                &FailureContext {
                    log_path: &server.log_path(),
                    log_offset,
                    stage: &job_stage,
                    commit: &commit,
                    diagnostic_file: diagnostic.as_deref(),
                    video: true,
                },
            )
            .await);
        }
    };
    let job_path = accepted_job_path(&submitted)?;

    let mut step = 0u64;
    let mut last_preview = None;
    let mut stage_name: Option<String> = None;
    let deadline = Instant::now() + Duration::from_secs(2 * 60 * 60);
    let mut last_contact = Instant::now();
    let mut fetch_result = false;

    let observe = async {
        loop {
            if Instant::now() >= deadline {
                return Err(build_failure(
                    server,
                    "原生视频单镜头超过两小时。",
                    &FailureContext {
                        log_path: &server.log_path(),
                        log_offset,
                        stage: &job_stage,
                        commit: &commit,
                        diagnostic_file: diagnostic.as_deref(),
                        video: true,
                    },
                )
                .await);
            }
            commit.observe();
            if let Some(status) = server.exit_status()? {
                let code_str = status
                    .code()
                    .map(|c| c.to_string())
                    .unwrap_or_else(|| "unknown".into());
                return Err(build_failure(
                    server,
                    &format!("原生视频执行器退出（{code_str}）。"),
                    &FailureContext {
                        log_path: &server.log_path(),
                        log_offset,
                        stage: &job_stage,
                        commit: &commit,
                        diagnostic_file: diagnostic.as_deref(),
                        video: true,
                    },
                )
                .await);
            }
            let path = if fetch_result {
                job_path.clone()
            } else {
                job_poll_path(&job_path, "result=status&preview=1", last_preview)
            };
            let status = match server
                .request_json(
                    reqwest::Method::GET,
                    &path,
                    None,
                    Duration::from_secs(15),
                )
                .await
            {
                Ok(val) => {
                    last_contact = Instant::now();
                    val
                }
                Err(err) => {
                    // Read-only poll may retry transient transport hiccups within 45s.
                    if err.is_transport()
                        && server.exit_status()?.is_none()
                        && last_contact.elapsed() < Duration::from_secs(45)
                    {
                        tokio::time::sleep(Duration::from_millis(400)).await;
                        continue;
                    }
                    return Err(build_failure(
                        server,
                        &format!("原生视频执行器连接中断：{}", err.description()),
                        &FailureContext {
                            log_path: &server.log_path(),
                            log_offset,
                            stage: &job_stage,
                            commit: &commit,
                            diagnostic_file: diagnostic.as_deref(),
                            video: true,
                        },
                    )
                    .await);
                }
            };

            let progress = &status["progress"];
            if let Some(st) = progress["stage"].as_str()
                && stage_name.as_deref() != Some(st)
            {
                stage_name = Some(st.to_owned());
                job_stage = st.chars().take(32).collect();
                let mapped = match st {
                    "sampling" => "sampling",
                    "conditioning" => "encoding",
                    "vae_decode" => "decoding",
                    "encoding" => "saving",
                    _ => "preparing_image",
                };
                set_stage(job, mapped).await;
            }

            let preview_obj = &status["preview"];
            let preview_url = read_job_preview(preview_obj, &mut last_preview);

            let mut new_step = step;
            if progress["unit"].as_str() == Some("steps")
                && let Some(completed) = progress["completed"].as_u64()
            {
                let base = if !h3 && progress["detail"].as_str() == Some("low_noise") {
                    half
                } else {
                    0
                };
                new_step = total.min(new_step.max(base + completed));
            }
            if !h3 && let Some(PreviewCursor { step: pstep, pass: Some(pass @ (1 | 2)) }) = PreviewCursor::from_json(preview_obj)
                && pstep > 0
                && pstep <= half
            {
                new_step = new_step.max((pass - 1) * half + pstep);
            }
            if (step > 0 && matches!(stage_name.as_deref(), Some("vae_decode" | "encoding")))
                || status["status"].as_str() == Some("completed")
            {
                new_step = total;
            }
            if new_step > step || preview_url.is_some() {
                step = new_step;
                set_progress(job, step, total, preview_url.map(crate::generation::SamplerPreview::Inline)).await;
            }

            match status["status"].as_str() {
                Some("completed") if status["result"].is_object() => return Ok(status),
                Some("completed") if !fetch_result => {
                    // The overlay omits the result in a status-only poll. Stock
                    // servers may already have sent it in the same response.
                    fetch_result = true;
                    continue;
                }
                Some("completed") => return Err(protocol_error()),
                Some("failed" | "cancelled") => {
                    let err_detail = job_error_message(&status);
                    return Err(build_failure(
                        server,
                        &format!("原生视频推理失败。{err_detail}"),
                        &FailureContext {
                            log_path: &server.log_path(),
                            log_offset,
                            stage: &job_stage,
                            commit: &commit,
                            diagnostic_file: diagnostic.as_deref(),
                            video: true,
                        },
                    )
                    .await);
                }
                _ => {}
            }
            tokio::time::sleep(Duration::from_millis(400)).await;
        }
    };
    let mut final_status = tokio::select! {
        biased;
        _ = cancel.cancelled() => {
            cancel_server_job(server, &job_path).await;
            return Err(closed());
        }
        result = observe => result?,
    };

    server.verify_leases(cancel).await?;
    set_stage(job, "saving").await;
    let result = final_status["result"].take();
    drop(final_status);
    encode_video_clip(engine, result, output, frames, fps, h3, cancel).await?;

    server.completed += 1;

    let diff_sha = components
        .get("diffusion-model")
        .map(|(_, sha)| sha.as_str())
        .unwrap_or("");
    let component_hashes: serde_json::Map<String, Value> = components
        .iter()
        .map(|(k, (_, sha))| (k.clone(), json!(sha)))
        .collect();
    let release = adapters::manifest()["keyframeRuntime"]["release"].clone();

    let mut observation = json!({
        "adapter": model_id,
        "modelSha256": diff_sha,
        "modelIdentityScope": "full-byte-chunk-sha256",
        "weightReuse": reused,
        "modelReused": reused,
        "memoryPolicy": "offload",
        "contextId": server.context_id,
        "workerPid": server.pid,
        "loadCount": server.loads,
        "contextJobs": server.completed,
        "firstLastFrame": has_last,
        "attentionPolicy": if server.identity.backend.starts_with("cuda") { "cuda-sage-requested" } else { "flash-requested" },
        "parameterBackend": "disk-mmap",
        "vramBudgetGiB": context_budget,
        "minCommitBytes": commit.min_commit,
        "componentSha256": Value::Object(component_hashes),
        "nativeRelease": release,
        "runner": if h3 { "sd-cpp" } else { "wan-a14b-sd" },
    });
    if h3 {
        observation["distillation"] = json!(format!("turbo-{total}"));
        observation["turboSteps"] = json!(total);
    } else {
        let log_text = read_log_tail(&server.log_path(), log_offset, 2 * 1024 * 1024);
        let metrics = parse_wan_log_metrics(&log_text);
        observation["wanMemoryTier"] = json!(tier);
        observation["tiledVae"] = json!(true);
        observation["vaeTilePixels"] = json!(tile);
        observation["attentionPolicy"] = json!("cuda-flash-requested");
        observation["distillation"] = json!("lightx2v-260412-dual-checkpoint");
        observation["expertPassSeconds"] = json!(metrics.expert_times);
        observation["vaeSeconds"] = json!(metrics.vae_times);
        observation["tensorLoadEvents"] = json!(metrics.tensor_loads);
        observation["highNoiseSteps"] = json!(half);
        observation["lowNoiseSteps"] = json!(half);
    }
    Ok(observation)
}
