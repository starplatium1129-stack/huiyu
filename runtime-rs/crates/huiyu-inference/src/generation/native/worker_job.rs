use super::*;

pub(super) async fn run(inner: &Arc<Inner>, job: &Arc<Job>, token: &CancellationToken) -> Result<Completion> {
    let Execution::Native(plan) = &job.execution else {
        unreachable!()
    };
    let control = inner.control();
    let manga = plan.input["family"] == "manga-screen";
    let video = plan.input["mediaKind"] == "video";
    let mut voice_kept = false;
    if let Some(control) = control.as_ref().filter(|_| !manga || plan.sd_cpp || plan.input["autoLines"] == true) {
        let native_only = manga || plan.input["family"] == "keyframe" || plan.input["modelId"] == crate::studio_workflows::MODEL
            || plan.input["modelId"] == crate::studio_workflows::DIALOGUE;
        let moss_max_speed = plan.input["family"] == "moss-image"
            && plan.input["mossMemoryMode"] == "max";
        voice_kept = control
            .ensure_native_drawing(token, native_only, plan.sd_cpp && !video && !moss_max_speed)
            .await?;
    }
    if let Some(hooks) = &job.hooks {
        tokio::select! { biased; _=token.cancelled()=>return Err(closed()), result=hooks.submitting("native".into())=>result? }
    }
    if token.is_cancelled() || job.state.lock().await.status == "cancelling" {
        return Err(ApiError::new(499, "ABORT_ERR", "独立推理已取消"));
    }
    let output_dir = inner.config.outputs_root().join("native");
    tokio::fs::create_dir_all(&output_dir).await?;
    let temp = Arc::new(
        tempfile::Builder::new()
            .prefix("native-")
            .tempdir_in(&output_dir)?,
    );
    let output = temp
        .path()
        .join(if video { "result.mp4" } else { "result.png" });
    // Already accepted files are private snapshots, never mutable upload paths.
    let mut inputs = Vec::new();
    let mut accepted = |input: Option<InputFile>| -> Result<Option<PathBuf>> {
        input
            .map(|input| {
                input.check()?;
                let path = input.path().to_owned();
                inputs.push(input);
                Ok(path)
            })
            .transpose()
    };
    let mut accepted_file = |file: &std::sync::Mutex<Option<InputFile>>| {
        let input = file.lock().unwrap_or_else(|error| error.into_inner()).take();
        accepted(input)
    };
    let input_image_path = accepted_file(&plan.init_image)?;
    let last_frame_path = accepted_file(&plan.last_frame)?;
    let driver_path = accepted_file(&plan.driving_media)?;
    let mask_image_path = accepted_file(&plan.mask_image)?;
    let pen_lines_path = accepted_file(&plan.pen_lines)?;
    let sketch_image_path = accepted_file(&plan.sketch_image)?;
    let references = std::mem::take(
        &mut *plan
            .reference_images
            .lock()
            .unwrap_or_else(|error| error.into_inner()),
    );
    let mut reference_paths = Vec::new();
    for input in references {
        if token.is_cancelled() {
            return Err(ApiError::new(499, "ABORT_ERR", "参考图准备已取消"));
        }
        reference_paths.push(accepted(Some(input))?.unwrap());
    }
    let mut request = if plan.input["family"] == "manga-screen" {
        output::manga_request(plan, &output, input_image_path, pen_lines_path)
    } else if adapters::model(plan.input["modelId"].as_str().unwrap_or("")).is_some() {
        output::adapter_request(job, plan, &output, input_image_path, mask_image_path)
    } else {
        output::anima_request(
            job,
            plan,
            &output,
            input_image_path,
            mask_image_path,
            sketch_image_path,
        )
    };
    if !reference_paths.is_empty() {
        request["referenceImagePaths"] = json!(reference_paths);
    }
    if let Some(path) = last_frame_path {
        request["lastFramePath"] = json!(path);
    }
    if let Some(path) = driver_path {
        let key = if plan.input["drivingAudio"].is_string() { "drivingAudioPath" } else { "drivingVideoPath" };
        request[key] = json!(path);
    }
    let files = Arc::new(RunFiles {
        _output: temp.clone(),
        _inputs: inputs,
    });
    let first_result = attempt(inner, job, token, &request, &files, &output, true).await;
    let failure = match first_result {
        Err(error)
            if !token.is_cancelled()
                && error.code == "OUT_OF_MEMORY"
                && voice_kept
                && control.is_some() =>
        {
            if let Some(control) = control.as_ref() {
                control.retire_voice_for_drawing_oom().await?;
            }
            {
                let mut state = job.state.lock().await;
                if state.status == "cancelling" {
                    return Err(closed());
                }
                state.progress = None;
                state.preview = None;
                state.progress_text = "显存不足，已自动释放本地语音并重试绘图".into();
            }
            return attempt(inner, job, token, &request, &files, &output, false).await;
        }
        Err(error) if !token.is_cancelled() && error.code == "OUT_OF_MEMORY"
            && wan_attempt::conservative(&mut request["input"]).is_some() => error,
        result => return result,
    };
    let cause: String = failure.message.chars().filter(|c| !c.is_control()).take(1200).collect();
    let retry = json!({"attempt":2,"reason":"oom","cause":cause,"width":request["input"]["width"],
        "height":request["input"]["height"],"memoryTier":"conservative"});
    let next = temp.path().join("result-retry.mp4");
    request["outputPath"] = json!(next);
    {
        let mut state = job.state.lock().await;
        if state.status == "cancelling" {
            return Err(closed());
        }
        state.progress = None;
        state.preview = None;
        state.progress_text = "上一轮内存不足，正以节省显存的设置重试".into();
        Arc::make_mut(&mut state.metadata)["gpuRetry"] = retry.clone();
    }
    if let Some(hooks) = &job.hooks {
        hooks.execution_metadata(json!({"gpuRetry":retry})).await?;
    }
    attempt(inner, job, token, &request, &files, &next, false).await
}

// Wake both direct job streams and desktop task streams after releasing
// the state lock. A progress hint is not a settlement or a ledger write.
fn publish_progress(job: &Job) {
    job.bump_events();
    if let Some(hooks) = &job.hooks {
        hooks.progress_changed();
    }
}

async fn attempt(
    inner: &Arc<Inner>,
    job: &Arc<Job>,
    token: &CancellationToken,
    request: &Value,
    files: &Arc<RunFiles>,
    output: &std::path::Path,
    first_attempt: bool,
) -> Result<Completion> {
    let Execution::Native(plan) = &job.execution else { unreachable!() };
    if token.is_cancelled() {
        return Err(closed());
    }
    if plan.input["family"] == "manga-screen" {
        return run_rust_manga(inner, job, token, plan, request, files, output).await.map(Completion::Ready);
    }
    if plan.sd_cpp {
        return super::sd_cpp::run_attempt(inner, job, token, request, files, output, first_attempt)
            .await;
    }
    let video = plan.input["mediaKind"] == "video";
    let worker_id = request["id"].as_str().ok_or_else(protocol_error)?;
    let mut worker = inner.native.take_worker(&plan.settings, &plan.input).await?;
    if let Some(hooks) = &job.hooks
        && let Err(error) = hooks.native_worker(job.id.clone(), worker.process.pid().unwrap_or(0)).await
    {
        worker.stop().await?;
        return Err(error);
    }
    *worker.current_temp.lock().unwrap_or_else(|error| error.into_inner()) = Some(files.clone());
    // Attach HMAC-verified fast-trust NTFS handle stamps for H3 native weights
    // so cold-start / post-reclaim runs skip re-hashing 43.65 GB without weakening integrity.
    let h3_model_dir = if worker.ref2va.is_some() {
        request["modelDir"].as_str().map(std::path::PathBuf::from)
    } else {
        None
    };
    let h3_snapshots = h3_model_dir
        .as_deref()
        .map(super::ref2va_native::snapshot_weight_fingerprints)
        .unwrap_or_default();
    let mut request_with_trust;
    let wire_request = if let Some(dir) = h3_model_dir.as_deref() {
        let receipts = super::ref2va_native::trusted_weight_receipts(dir);
        if receipts.is_empty() {
            request
        } else {
            request_with_trust = request.clone();
            request_with_trust["verifiedFiles"] = Value::Object(receipts);
            &request_with_trust
        }
    } else {
        request
    };
    // Do not interrupt a partially written JSONL request with another command.
    // The stdin reader operates independently of loading and CUDA execution.
    let mut wire = serde_json::to_vec(wire_request)?;
    wire.push(b'\n');
    let sent = tokio::time::timeout(Duration::from_secs(10), async {
        worker.input.write_all(&wire).await?;
        worker.input.flush().await
    })
    .await;
    match sent {
        Ok(Ok(())) => {}
        value => {
            worker.stop().await?;
            return match value {
                Ok(Err(error)) => Err(error.into()),
                _ => Err(ApiError::new(504, "NATIVE_TIMEOUT", "独立推理请求发送超时")),
            };
        }
    }
    let mut produced = false;
    let mut ready = false;
    let mut host_failure = false;
    let result = async {
        let mut runtime_observation = Value::Null;
        let mut png = None;
        let events = async {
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
                hooks
                    .observed(
                        job.id.clone(),
                        json!({"gatewayJobId":job.id,"provider":"native"}),
                    )
                    .await?;
            }
            loop {
                let event = worker.event(worker_id).await?;
                match event["event"].as_str() {
                    Some("stage") if !produced => {
                        let text = stage_text(&event)?;
                        let mut state = job.state.lock().await;
                        state.current_node = event["stage"].as_str().map(str::to_owned);
                        state.progress_text = text;
                        drop(state);
                        publish_progress(job);
                    }
                    Some("progress") if !produced => {
                        let (step, total, sampling) = output::progress(&event)?;
                        let preview = wan_attempt::preview(&event);
                        let mut state = job.state.lock().await;
                        if preview.is_some() {
                            state.preview = preview.map(crate::generation::SamplerPreview::Inline);
                        }
                        state.progress = Some(step as f64 / total as f64);
                        state.progress_text = if let Some(sampling) = sampling {
                            sampling
                        } else if plan.input["mossUpscaleScale"].is_number() {
                            format!("Remacri 放大 {step}/{total}")
                        } else {
                            format!("独立推理 {step}/{total}")
                        };
                        drop(state);
                        publish_progress(job);
                    }
                    Some("result") if !produced => {
                        worker.begin_result(&event, output)?;
                        produced = true;
                        png = worker.read_png().await?;
                        if !h3_snapshots.is_empty()
                            && let Some(digests) = event["nativeRuntime"]["verifiedDigests"].as_array()
                        {
                            let verified: Vec<String> = digests
                                .iter()
                                .filter_map(|v| v.as_str().map(str::to_owned))
                                .collect();
                            super::ref2va_native::record_verified_weights(&h3_snapshots, &verified);
                        }
                        runtime_observation = observations::capture(&event["nativeRuntime"]);
                        if png.is_some() {
                            runtime_observation["imageTransport"] = json!(if event.get("rawFrame").is_some() { "python-shared-frame" } else { "python-png-pipe" });
                        }
                        if plan.input["h3Decoder"] == "dwd" && runtime_observation["h3Decoder"] != "dwd" {
                            return Err(ApiError::new(502, "H3_DWD_UNVERIFIED", "工作进程没有返回两步 DWD 采样及像素解码记录"));
                        }
                        if plan.input["modelId"] == "minimax-h3-ref2va" {
                            let decoder = if plan.input["h3Decoder"] == "lightvae" { "lightvae-lite-fp16" } else { "original" };
                            if runtime_observation["nativeModelFormat"] != plan.input["nativeModelFormat"]
                                || runtime_observation["h3Decoder"] != decoder
                                || runtime_observation["h3VideoShift"] != plan.input["h3VideoShift"]
                                || runtime_observation["h3Steps"] != plan.input["steps"]
                                || runtime_observation["h3ReferenceImages"] != json!(plan.input["references"].as_array().map_or(0, Vec::len)) {
                                return Err(ApiError::new(502, "H3_REF2VA_UNVERIFIED", "工作进程没有返回匹配的原生参考图采样与解码记录"));
                            }
                        }
                        // Single-shot CLI adapters report no resident context. Accept an
                        // affirmative runtime observation before advertising retained weights.
                        worker.model_loaded = event["modelReused"].is_boolean()
                            || event["nativeRuntime"]["contextId"].is_string()
                            || event["nativeRuntime"]["weightReuse"] == true;
                    }
                    Some("ready") if produced => {
                        ready = true;
                        return Ok(());
                    }
                    Some("error") => {
                        return Err(ApiError::new(
                            502,
                            event["code"].as_str().unwrap_or("NATIVE_EXECUTION_FAILED"),
                            event["message"].as_str().unwrap_or("独立推理失败"),
                        ));
                    }
                    _ => return Err(protocol_error()),
                }
            }
        };
        events.await?;
        // Output paths are chosen by this runtime, never accepted from worker input.
        let (length, validation) = if let Some(bytes) = &png {
            (bytes.len() as u64, crate::image_decode::validate_png_bytes(bytes.clone(), None, token).await)
        } else {
            let metadata = tokio::fs::symlink_metadata(output).await?;
            let limit = if video { 256 * 1024 * 1024 } else { output::MAX_PNG_BYTES as u64 };
            if !metadata.is_file() || metadata.file_type().is_symlink() || metadata.len() > limit {
                return Err(protocol_error());
            }
            (metadata.len(), output::validate(output, video, token).await)
        };
        if let Err(error) = validation {
            // Host decoder admission says nothing about worker integrity.
            host_failure = error.code == "IMAGE_STORAGE_BUSY";
            return Err(error);
        }
        {
            let mut state = job.state.lock().await;
            if state.status == "running" {
                let metadata = Arc::make_mut(&mut state.metadata);
                metadata["nativeRuntime"] = runtime_observation;
                if !first_attempt {
                    metadata["width"] = request["input"]["width"].clone();
                    metadata["height"] = request["input"]["height"].clone();
                }
            }
        }
        // Save effective output dimensions and verified worker observations before
        // the result collector settles the desktop task. The original input stays frozen.
        if (plan.input["modelId"] == crate::studio_workflows::MODEL || plan.input["modelId"] == crate::studio_workflows::DIALOGUE || plan.input["family"] == "keyframe"
            || plan.input["h3Decoder"] == "dwd")
            && let Some(hooks) = &job.hooks {
            let snapshot = job.state.lock().await.metadata.clone();
            hooks.execution_metadata(json!({"nativeRuntime":snapshot["nativeRuntime"],
                "width":request["input"]["width"],"height":request["input"]["height"]})).await?;
        }
        if let Some(bytes) = png {
            return Ok(Output::Bytes { bytes, mime: "image/png".into() });
        }
        let publication = results::publish(inner, job, output, length, token).await;
        // Only classify storage failures after the worker's PNG fully decoded.
        host_failure = publication
            .as_ref()
            .err()
            .is_some_and(|error| error.code == "STORAGE_UNAVAILABLE");
        publication
    };
    let cold_load = matches!(plan.input["family"].as_str(), Some("moss-image" | "keyframe"));
    let timeout = Duration::from_secs(if video || cold_load { 1800 } else { 600 });
    let value = tokio::select! { biased; _=token.cancelled()=>Err(ApiError::new(499,"ABORT_ERR","独立推理已取消")), value=tokio::time::timeout(timeout,result)=>value.unwrap_or_else(|_| Err(ApiError::new(504,"NATIVE_TIMEOUT","独立推理超时"))) };
    let cancelling = value.as_ref().err().is_some_and(|error| {
        token.is_cancelled() && matches!(error.code.as_str(), "ABORT_ERR" | "CANCELLED")
    });
    let retain = if value.is_ok() || (ready && (cancelling || host_failure)) {
        true
    } else if cancelling {
        match worker.cancel_and_wait(worker_id, produced, &output).await {
            Ok(()) => true,
            Err(error) => {
                eprintln!("native cooperative cancellation: {}", error.code);
                false
            }
        }
    } else {
        false
    };
    if retain {
        if cancelling {
            // Cooperative cleanup can evict the adapter context while keeping
            // its Python process alive. Only a new result can confirm residency.
            worker.model_loaded = false;
        }
        // Ready confirms worker-side cleanup; the request keeps its directory Arc.
        worker
            .current_temp
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .take();
        // Give a successful MOSS drawing session time for a prompt edit. A
        // chat/model handoff can still retire the worker immediately.
        let idle = Duration::from_secs(match plan.input["family"].as_str() {
            Some("moss-image") if value.is_ok() && plan.input["mossUpscaleScale"].is_null() => 300,
            Some("moss-image") => 90,
            Some("krea2") => 45,
            _ => 600,
        });
        Engine::retain_worker(inner.clone(), worker, idle).await;
        return value.map(Completion::Ready);
    }
    // Unacknowledged cancellation, faults and timeouts still retire the process
    // while its process entry retains the temporary inputs through reap.
    worker.stop().await?;
    inner.native.queue.resident(None);
    value.map(Completion::Ready)
}

async fn run_rust_manga(
    inner: &Arc<Inner>,
    job: &Arc<Job>,
    token: &CancellationToken,
    plan: &Plan,
    request: &Value,
    files: &Arc<RunFiles>,
    output: &std::path::Path,
) -> Result<Output> {
    super::sd_cpp::begin_job(job, true).await?;
    let auto_lines = plan.input["autoLines"] == true;
    let models_root = plan.settings.models_root.clone();
    let worker_cancel = token.child_token();
    let _cancel_on_drop = worker_cancel.clone().drop_guard();
    let execution_cancel = worker_cancel.clone();
    let keep = files.clone();
    let line_cache = inner.native.manga_line.clone();
    let rewritten = if plan.sd_cpp {
        let path = output.with_file_name("manga-rewrite.png");
        let work = super::sd_cpp::manga_rewrite(inner, job, plan, request, files, &path, &execution_cancel);
        tokio::pin!(work);
        Some(match tokio::time::timeout(Duration::from_secs(1800), &mut work).await {
            Ok(result) => result?,
            Err(_) => {
                worker_cancel.cancel();
                if let Err(error) = work.await && error.code == "TERMINATION_UNCONFIRMED" {
                    return Err(error);
                }
                return Err(ApiError::new(504, "NATIVE_TIMEOUT", "漫画重绘超时"));
            }
        })
    } else {
        None
    };
    if auto_lines {
        super::sd_cpp::release_upscaler().await;
        let mask_cache = inner.native.clipseg.clone();
        tokio::task::spawn_blocking(move || mask_cache.release()).await.map_err(|_| protocol_error())?;
        inner.native.retire_worker().await?;
    }
    {
        let mut state = job.state.lock().await;
        if state.status == "running" {
            state.current_node = Some(if auto_lines { "manga_line_extract" } else { "manga_levels" }.into());
            state.progress_text = if auto_lines { "正在提取漫画线稿" } else { "正在处理漫画" }.into();
        }
    }
    // Rewriting is complete. Announce actual local processing even when
    // the native worker passed owned pixels instead of saving an intermediate.
    publish_progress(job);
    let request = request.clone();
    let mut work = tokio::task::spawn_blocking(move || {
        super::manga_screen_rs::run_manga_job(&request, |path| keep.open_input(path), rewritten, &line_cache, &models_root, &execution_cancel)
    });
    let observation = match tokio::time::timeout(Duration::from_secs(600), &mut work).await {
        Ok(result) => result.map_err(|_| protocol_error())??,
        Err(_) => {
            worker_cancel.cancel();
            let _ = work.await;
            return Err(ApiError::new(504, "NATIVE_TIMEOUT", "漫画处理超时"));
        }
    };
    crate::onnx_runtime::stopped(token)?;
    output::validate(output, false, token).await?;
    manga::validate(job, output, token).await?;
    let (width, height) = output::png_dimensions(output).await?;
    {
        let mut state = job.state.lock().await;
        if state.status == "cancelling" {
            return Err(closed());
        }
        let metadata = Arc::make_mut(&mut state.metadata);
        metadata["device"] = observation["device"].clone();
        metadata["nativeRuntime"] = observation;
        metadata["width"] = json!(width);
        metadata["height"] = json!(height);
    }
    let length = tokio::fs::metadata(output).await?.len();
    results::publish(inner, job, output, length, token).await
}

mod wan_attempt {
    use super::super::*;

    pub(super) fn conservative(input: &mut Value) -> Option<()> {
        if input["modelId"] != "wan2.2-i2v-a14b-gguf" || input["wanMemoryTier"] == "conservative" {
            return None;
        }
        let (width, height) = (input["width"].as_u64()?, input["height"].as_u64()?);
        let short = width.min(height);
        if short == 0 {
            return None;
        }
        let (width, height) = if short > 480 {
            // Preserve orientation and the accepted aspect ratio, aligned to Wan's 16-pixel grid.
            let scale = |size: u64| ((size * 480 + 8 * short) / (16 * short)).max(1) * 16;
            (scale(width), scale(height))
        } else {
            (width, height)
        };
        input["wanMemoryTier"] = json!("conservative");
        input["width"] = json!(width);
        input["height"] = json!(height);
        Some(())
    }

    pub(super) fn preview(event: &Value) -> Option<String> {
        use base64::{Engine, engine::general_purpose::STANDARD};
        let url = event["previewDataUrl"].as_str()?;
        let encoded = url.strip_prefix("data:image/jpeg;base64,")?;
        if encoded.len() > 128 * 1024 {
            return None;
        }
        let data = STANDARD.decode(encoded).ok()?;
        let (width, height) =
            image::ImageReader::with_format(std::io::Cursor::new(data), image::ImageFormat::Jpeg)
                .into_dimensions()
                .ok()?;
        ((1..=384).contains(&width) && (1..=384).contains(&height)).then(|| url.into())
    }
}
