use super::*;
use native::timeline::{Phase, mark};

// One cursor per SSE connection. Never retain the image in a slow subscriber
// or share a cursor between jobs. Polls and the first snapshot stay complete.
#[derive(Default)]
pub struct PreviewStream(Option<blake3::Hash>);

impl PreviewStream {
    pub fn omit_repeat(&mut self, progress: &mut Value) -> bool {
        let Some(url) = progress.get("previewDataUrl").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
            self.0 = None;
            return false;
        };
        let digest = blake3::hash(url.as_bytes());
        if self.0.replace(digest) != Some(digest) {
            return false;
        }
        if let Some(object) = progress.as_object_mut() {
            object.remove("previewDataUrl");
        }
        true
    }
}

pub(super) fn wai_metadata(input: &Input) -> Value {
    let loras = input
        .loras
        .iter()
        .map(|l| json!({"id":l.id,"strength":l.strength}))
        .collect::<Vec<_>>();
    let mut metadata = json!({"engine":"sd","provider":"comfy","modelId":input.model_id,"profileId":input.profile,"loras":loras,"loraId":input.loras.first().map(|l|&l.id),"loraStrength":input.loras.first().map(|l|l.strength),"width":input.width,"height":input.height,"steps":input.steps,"cfg":input.cfg,"sampler":input.sampler,"scheduler":input.scheduler,"seed":input.seed,"hiresFix":input.hires_fix,"hiresUpscaler":if input.hires_fix{Some(&input.hires_upscaler)}else{None},"hiresScale":input.hires_fix.then_some(input.hires_scale)});
    if let Some(requested) = &input.requested_hires_upscaler {
        metadata["requestedHiresUpscaler"] = json!(requested);
    }
    if let Some(model) = &input.super_res_model {
        metadata["superResModel"] = json!(model);
    }
    metadata["prompt"] = json!(input.prompt);
    metadata["negative"] = json!(input.negative);
    metadata["character"] = input.character.clone();
    metadata["hiresSteps"] = json!(input.hires_steps);
    metadata["denoisingStrength"] = json!(input.denoising_strength);
    metadata["faceDetailer"] = json!(input.face_detailer);
    metadata
}
pub(super) fn create(
    mut prepared: Prepared,
    owner: String,
    hooks: Option<Arc<dyn ExecutionHooks>>,
) -> Arc<Job> {
    let id = uuid::Uuid::new_v4().simple().to_string();
    let created = now();
    let provider = prepared.provider();
    if provider == "native" {
        mark(&id, Phase::Created);
    }
    // Release the caller's ledger copy before rebuilding from private execution.
    drop(prepared.input);
    let input = prepared.execution.input();
    let mut metadata = match &mut prepared.execution {
        Execution::Comfy(plan) => std::mem::take(&mut plan.metadata),
        Execution::Native(plan) => {
            let mut metadata = plan.input.as_ref().clone();
            metadata["engine"] = if plan.input["mediaKind"] == "video" {
                json!("video")
            } else {
                plan.input["family"].clone()
            };
            metadata
        }
    };
    metadata["id"] = json!(id);
    if provider == "comfy" {
        metadata["createdAt"] = json!(created);
    }
    Arc::new(Job {
        id,
        owner,
        input,
        execution: prepared.execution,
        provider,
        created,
        started_at: AtomicI64::new(0),
        state: Mutex::new(JobState {
            status: "queued".into(),
            result: None,
            result_sha256: None,
            error: None,
            code: None,
            metadata: metadata.into(),
            upstream_id: String::new(),
            progress: None,
            preview: None,
            current_node: None,
            progress_text: if provider == "native" {
                "等待独立推理"
            } else {
                "等待提交到 ComfyUI…"
            }
            .into(),
            history_urgent: false,
            history_finishing: None,
            progress_live: false,
            execution_started: false,
            finished: None,
            settled: false,
            unknown: false,
            observed: false,
            collection_pending: false,
            interrupt_pending: false,
            cancel_acknowledged: false,
            cancel_deadline: None,
            cancel_checks: 0,
            permit: Some(prepared.permit),
            gpu: prepared.gpu,
        }),
        collection: Mutex::new(()),
        notify: Notify::new(),
        events: tokio::sync::watch::channel(0).0,
        hooks,
    })
}
pub(super) async fn find(
    inner: &Arc<Inner>,
    id: &str,
    owner: &str,
    result: bool,
) -> Result<Arc<Job>> {
    find_scoped(inner, id, owner, result, None).await
}
pub(super) async fn find_scoped(
    inner: &Arc<Inner>,
    id: &str,
    owner: &str,
    result: bool,
    family: Option<&str>,
) -> Result<Arc<Job>> {
    snapshots::initialize(inner.clone()).await?;
    let state = inner.state.lock().await;
    if let Some(job) = state.jobs.get(id).filter(|j| j.owner == owner) {
        if family.is_none_or(|family| job.input["family"] == family) {
            return Ok(job.clone());
        }
    } else if state.lost.get(id).is_some_and(|stored| {
        stored.owner == owner
            && family.is_none_or(|family| stored.family.as_deref() == Some(family))
    }) {
        return Err(ApiError::new(
            410,
            "JOB_LOST",
            "网关重启导致该生成任务中断；请重新提交",
        ));
    }
    Err(ApiError::new(
        404,
        if result {
            "RESULT_NOT_FOUND"
        } else {
            "JOB_NOT_FOUND"
        },
        if result {
            "结果不存在"
        } else if family.is_some() {
            "生成任务不存在"
        } else {
            "任务不存在"
        },
    ))
}
pub(super) async fn delivery(job: &Job) -> Value {
    let state = job.state.lock().await;
    let result = available_result(&state);
    json!({
        "status": state.status,
        "resultAvailable": result.is_some(),
        "resultUrl": result.map(|_| result_url(job)),
        "resultBytes": result.map(Output::len),
        "resultSha256": state.result_sha256.as_ref().filter(|_| result.is_some()),
        "progress": delivery_progress(&state),
        "progressText": state.progress_text,
        "finishedAt": state.finished,
        "generationMs": delivery_duration(job, &state),
        "error": state.error,
        "code": state.code,
    })
}
fn available_result(state: &JobState) -> Option<&Output> {
    state
        .result
        .as_ref()
        .filter(|r| state.status == "succeeded" && !r.is_empty())
}
fn result_url(job: &Job) -> String {
    format!("{}/jobs/{}/result", job.execution.route_base(), job.id)
}
fn delivery_progress(state: &JobState) -> Value {
    match state.status.as_str() {
        "succeeded" => json!(1),
        "queued" => json!(0),
        _ => json!(state.progress),
    }
}
fn delivery_duration(job: &Job, state: &JobState) -> Option<i64> {
    let started = job.started_at.load(Ordering::Relaxed);
    state
        .finished
        .filter(|_| started > 0)
        .map(|end| (end - started).max(0))
}
fn encode_rgba_preview_jpeg(width: u32, height: u32, rgba: &[u8]) -> Option<Vec<u8>> {
    use image::codecs::jpeg::JpegEncoder;
    if width == 0 || height == 0 {
        return None;
    }
    let expected = (width as usize).checked_mul(height as usize)?.checked_mul(4)?;
    if rgba.len() != expected {
        return None;
    }
    let (tw, th, resized_owned);
    let src_rgba: &[u8] = if width > 384 || height > 384 {
        let ratio = (384.0 / f64::from(width)).min(384.0 / f64::from(height));
        tw = ((f64::from(width) * ratio).round() as u32).max(1);
        th = ((f64::from(height) * ratio).round() as u32).max(1);
        resized_owned = huiyu_core::image_resize::resize_raw::<4>(
            rgba,
            (width, height),
            (tw, th),
            huiyu_core::image_resize::Filter::Triangle,
            huiyu_core::image_resize::Workers::Serial,
            &CancellationToken::new(),
        )?;
        &resized_owned
    } else {
        tw = width;
        th = height;
        rgba
    };
    let mut rgb = Vec::with_capacity((tw as usize) * (th as usize) * 3);
    for px in src_rgba.chunks_exact(4) {
        rgb.extend_from_slice(&px[..3]);
    }
    let mut out = Vec::new();
    JpegEncoder::new_with_quality(&mut out, 76)
        .encode(&rgb, tw, th, image::ExtendedColorType::Rgb8)
        .ok()?;
    (out.len() <= 512 * 1024).then_some(out)
}

fn project_preview(preview: Option<&SamplerPreview>, value: &mut Value, mode: PreviewMode<'_>) {
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    match (preview, mode) {
        (
            Some(SamplerPreview::Jpeg(cached)),
            PreviewMode::Frame {
                version: requested,
                out,
                ..
            },
        ) if cached.version == requested => {
            *out = Some(super::PreviewPayload {
                content_type: "image/jpeg",
                bytes: cached.bytes.clone(),
                width: 0,
                height: 0,
                final_frame: false,
            });
        }
        (
            Some(SamplerPreview::Rgba(cached)),
            PreviewMode::Frame {
                version: requested,
                prefer_rgba,
                out,
            },
        ) if cached.version == requested => {
            if prefer_rgba {
                *out = Some(super::PreviewPayload {
                    content_type: "application/vnd.huiyu.rgba8",
                    bytes: cached.bytes.clone(),
                    width: cached.width,
                    height: cached.height,
                    final_frame: cached.final_frame,
                });
            } else if let Some(jpeg) = cached.jpeg.get_or_init(|| {
                encode_rgba_preview_jpeg(cached.width, cached.height, &cached.bytes)
                    .map(axum::body::Bytes::from)
            }) {
                *out = Some(super::PreviewPayload {
                    content_type: "image/jpeg",
                    bytes: jpeg.clone(),
                    width: 0,
                    height: 0,
                    final_frame: cached.final_frame,
                });
            }
        }
        (Some(SamplerPreview::Jpeg(cached)), PreviewMode::Version | PreviewMode::ListVersion) => {
            value["previewVersion"] = json!(cached.version);
        }
        (Some(SamplerPreview::Rgba(cached)), PreviewMode::Version | PreviewMode::ListVersion) => {
            value["previewVersion"] = json!(cached.version);
            if cached.final_frame {
                value["previewFinal"] = json!(true);
            }
        }
        (Some(SamplerPreview::Jpeg(cached)), PreviewMode::Inline) => {
            let url = cached.data_url.get_or_init(|| {
                let mut url = String::from("data:image/jpeg;base64,");
                STANDARD.encode_string(&cached.bytes, &mut url);
                url
            });
            value["previewDataUrl"] = Value::String(url.clone());
        }
        (Some(SamplerPreview::Rgba(cached)), PreviewMode::Inline) => {
            if let Some(url) = cached.data_url.get_or_init(|| {
                let jpeg = cached.jpeg.get_or_init(|| {
                    encode_rgba_preview_jpeg(cached.width, cached.height, &cached.bytes)
                        .map(axum::body::Bytes::from)
                });
                jpeg.as_ref().map(|bytes| {
                    let mut url = String::from("data:image/jpeg;base64,");
                    STANDARD.encode_string(bytes, &mut url);
                    url
                })
            }) {
                value["previewDataUrl"] = Value::String(url.clone());
            }
        }
        (Some(SamplerPreview::Inline(url)), PreviewMode::Inline | PreviewMode::Version) => {
            value["previewDataUrl"] = json!(url);
        }
        _ => {}
    }
}

pub(super) async fn public(job: &Job) -> Result<Value> {
    snapshot(job, PreviewMode::Inline).await
}

pub(super) async fn snapshot(job: &Job, mode: PreviewMode<'_>) -> Result<Value> {
    let state = job.state.lock().await;
    let metadata = state.metadata.clone();
    let result = available_result(&state);
    let available = result.is_some();
    let result_url = result.map(|_| result_url(job));
    let seed = metadata["seed"]
        .as_u64()
        .filter(|s| *s <= 9_007_199_254_740_991)
        .unwrap_or(job.input["seed"].as_u64().unwrap_or(0));
    let mut public = json!({"id":job.id,"status":state.status,"provider":job.provider,"seed":seed,"resultAvailable":available,"resultUrl":result_url,"metadata":null,"error":state.error,"code":state.code});
    public["resultBytes"] = json!(result.map(Output::len));
    public["resultSha256"] = json!(state.result_sha256.as_ref().filter(|_| available));
    public["upstreamSettled"] = json!(state.settled && !state.collection_pending);
    public["unknown"] = json!(state.unknown);
    public["progress"] = delivery_progress(&state);
    public["elapsedSeconds"] =
        json!((state.finished.unwrap_or_else(now) - job.created).max(0) / 1000);
    public["finishedAt"] = json!(state.finished);
    public["generationMs"] = json!(delivery_duration(job, &state));
    public["currentNode"] = json!(state.current_node);
    public["progressText"] = json!(state.progress_text);
    let preview = (state.status == "running")
        .then(|| state.preview.clone())
        .flatten();
    drop(state);
    project_preview(preview.as_ref(), &mut public, mode);
    public["metadata"] = Arc::unwrap_or_clone(metadata);
    public["metadata"]["provider"] = json!(job.provider);
    public["modelId"] = job.input["modelId"].clone();
    if let Some(character) = job.input.get("character") {
        public["character"] = character.clone();
    }
    if let Some(lora) = job.input.get("loraId") {
        public["loraId"] = lora.clone();
    }
    public["createdAt"] = json!(job.created);
    public["metadata"]["resultUrl"] = json!(result_url);
    Ok(public)
}
/// Progress projection for internal observers, without cloning the result
/// metadata, prompt, or preview a second time to throw that snapshot away.
pub(super) async fn live_progress(job: &Job, video: bool, mode: PreviewMode<'_>) -> Option<Value> {
    let state = job.state.lock().await;
    if state.status != "running" || state.unknown {
        return None;
    }
    let elapsed = ((state.finished.unwrap_or_else(now) - job.created).max(0) / 1000) as u64;
    let value = if video && job.provider != "native" {
        let estimate = state.metadata["estimatedSeconds"].as_f64().unwrap_or(1.);
        Some(estimated_video_progress(elapsed as f64, estimate))
    } else {
        state.progress
    };
    let mut progress = json!({
        "value": value.filter(|value| value.is_finite()).map(|value| value.clamp(0., 1.)),
        "message": state.progress_text,
        "currentNode": state.current_node,
        "previewDataUrl": null,
        "elapsedSeconds": elapsed,
    });
    let preview = state.preview.clone();
    drop(state);
    project_preview(preview.as_ref(), &mut progress, mode);
    Some(progress)
}
pub(super) async fn observe(inner: &Arc<Inner>, id: &str, owner: &str) -> Result<Observation> {
    let job = find(inner, id, owner, false).await?;
    // A later reconciliation can finish an earlier failed durable collection.
    // The collection mutex also releases the claim if this query is dropped.
    if job.state.lock().await.collection_pending {
        try_collect(inner, &job).await;
    }
    let state = job.state.lock().await;
    let snapshot = state.metadata.clone();
    let native_error = if state.code.is_some() && matches!(&job.execution, Execution::Native(_)) {
        state.error.as_deref().map(|message| message.chars().filter(|c| !c.is_control()).take(1200).collect::<String>())
    } else { None };
    let manga = (job.input["family"] == "manga-screen")
        .then(|| (state.progress, state.progress_text.clone()));
    let finished = state.finished;
    let mut observation = Observation {
        status: if state.collection_pending && state.status == "succeeded" {
            "running".into()
        } else {
            state.status.clone()
        },
        settled: state.settled && !state.collection_pending,
        unknown: state.unknown,
        error_code: state.code.clone(),
        metadata: Value::Null,
        outputs: if state.status == "succeeded" {
            state.result.clone().into_iter().collect()
        } else {
            Vec::new()
        },
    };
    drop(state);
    let mut metadata = Arc::unwrap_or_clone(snapshot);
    if let Some(message) = native_error {
        metadata["errorMessage"] = json!(message);
    }
    metadata["gatewayJobId"] = json!(job.id);
    if let Some((progress, text)) = manga {
        metadata["progress"] = json!(progress);
        metadata["progressText"] = text.into();
    }
    if let Some(finished) = finished {
        // Durable task adapters also need the frozen engine duration. Do not
        // persist a ticking duration and rewrite SQLite on every live poll.
        metadata["elapsedSeconds"] = json!((finished - job.created).max(0) / 1000);
    }
    observation.metadata = metadata;
    Ok(observation)
}
pub(super) async fn result(
    inner: &Arc<Inner>,
    id: &str,
    owner: &str,
    family: Option<&str>,
) -> Result<Output> {
    let job = find_scoped(inner, id, owner, family.is_none(), family).await?;
    let state = job.state.lock().await;
    if state.status != "succeeded" {
        if family.is_some() {
            return Err(ApiError::new(
                if state.status == "failed" { 502 } else { 409 },
                state.code.as_deref().unwrap_or("RESULT_NOT_READY"),
                state.error.as_deref().unwrap_or("结果尚未就绪"),
            ));
        }
        return Err(ApiError::new(404, "RESULT_NOT_FOUND", "结果不存在"));
    }
    state
        .result
        .clone()
        .ok_or_else(|| ApiError::new(404, "RESULT_NOT_FOUND", "结果不存在"))
}
pub(super) async fn release(job: &Job) {
    job.state.lock().await.release_capacity();
}
pub(super) async fn discard_output(job: &Job) {
    let result = {
        let mut state = job.state.lock().await;
        state.collection_pending = false;
        state.result.take()
    };
    if let Some(Output::File { path, .. }) = result {
        native::manga::discard(job, &path).await;
        let _ = tokio::fs::remove_file(&path).await;
        if job.provider == "native" {
            native::recovery::forget(&path).await;
        }
    }
}
pub(super) async fn remove(inner: &Inner, job: &Job) {
    discard_output(job).await;
    release(job).await;
    inner.state.lock().await.jobs.remove(&job.id);
    snapshots::remove(inner, &job.id).await;
}
pub(super) async fn fail(job: &Job, error: ApiError, unknown: bool) {
    let mut state = job.state.lock().await;
    if state.status == "cancelled"
        || (state.status == "cancelling"
            && (!unknown || (job.provider == "comfy" && !state.upstream_id.is_empty())))
    {
        return;
    }
    state.status = "failed".into();
    state.finished = Some(now());
    state.error = Some(error.message);
    state.code = Some(error.code);
    state.unknown = unknown;
    state.settled = !unknown;
    if !unknown {
        state.release_capacity();
    }
    drop(state);
    job.notify.notify_waiters();
    job.bump_events();
    if !unknown {
        notify_settled(job);
    }
}
pub(super) fn notify_settled(job: &Job) {
    // Unknown may have stopped the runtime watcher. Call without provider locks.
    if let Some(hooks) = &job.hooks {
        hooks.observation_changed();
    }
}

async fn publish_remote_archive(inner: &Inner, job: &Job, output: &Output) -> Option<String> {
    let archive = inner.archive_for(job).filter(|_| !inner.cancel.is_cancelled())?;
    if job.state.lock().await.status != "running" {
        return None;
    }
    if job.provider == "native" {
        mark(&job.id, Phase::ArchiveBegin);
    }
    let published = archive.publish(job, output).await;
    if job.provider == "native" {
        let phase = if published.is_ok() { Phase::ArchiveOk } else { Phase::ArchiveFailed };
        mark(&job.id, phase);
    }
    match published {
        Ok(digest) => Some(digest),
        Err(error) => {
            // Preserve the live result if the archive drive is full.
            archive
                .finish(job, "succeeded", Some(&error.message), Some(&error.code))
                .await;
            None
        }
    }
}

/// Upstream completion and durable result collection are distinct facts. Keep
/// the successful result even if the workspace write fails, and retry only the
/// idempotent collection hook, never a generation request.
pub(super) async fn succeed(inner: &Arc<Inner>, job: &Arc<Job>, mut output: Output) {
    // A cancellation can win before publication; hold the same claim as native
    // cancel only while committing the durable copy and terminal transition.
    let archive = inner.archive_for(job);
    let buffered = job.provider == "native" && matches!(output, Output::Bytes { .. });
    let _publication = if buffered || archive.is_some() {
        Some(job.collection.lock().await)
    } else {
        None
    };
    // A remote buffered pass with no workspace hook always needs a live
    // recovery file. Archive from that same file so the durable store can
    // hard-link it instead of syncing the complete PNG a second time.
    let archive_after_buffered_file = buffered && archive.is_some() && job.hooks.is_none();
    let mut digest = if archive_after_buffered_file {
        None
    } else {
        publish_remote_archive(inner, job, &output).await
    };
    let mut collected = false;
    if buffered && job.state.lock().await.status == "running" {
        let workspace = job.hooks.as_ref().filter(|hooks| hooks.stores_result_media());
        if let Some(hooks) = workspace {
            // This small record lets a restart recover metadata if the workspace
            // has committed the image before the live provider settles.
            Arc::make_mut(&mut job.state.lock().await.metadata)["imageDelivery"] = json!("workspace-bytes");
            if native::stage_buffered_recovery(inner, job, output.len()).await.is_ok() {
                mark(&job.id, Phase::InlineCollectBegin);
                collected = tokio::time::timeout(
                    Duration::from_secs(3), hooks.collect(vec![output.clone()]),
                ).await.is_ok_and(|result| result.is_ok());
                let phase = if collected { Phase::InlineCollectOk } else { Phase::InlineCollectUnconfirmed };
                mark(&job.id, phase);
            }
        }
        if !collected && let Output::Bytes { bytes, mime } = output {
            // Retain the original fallback on the uncommon recovery-file
            // failure: its destination can fail independently of the archive.
            let archive_fallback = archive_after_buffered_file.then(|| Output::Bytes {
                bytes: bytes.clone(),
                mime: mime.clone(),
            });
            Arc::make_mut(&mut job.state.lock().await.metadata)["imageDelivery"] = json!("recovery-file");
            output = match native::publish_buffered(inner, job, bytes, mime).await {
                Ok(file) => file,
                Err(error) => {
                    if let Some(original) = archive_fallback {
                        publish_remote_archive(inner, job, &original).await;
                    }
                    fail(job, error, false).await;
                    return;
                }
            };
        }
    }
    if archive_after_buffered_file {
        digest = publish_remote_archive(inner, job, &output).await;
    }
    let mut live_receipt = false;
    if digest.is_none()
        && !collected
        && !inner.cancel.is_cancelled()
        && let Some(archive) = archive
        && let Ok(verified) = archive.live_result_digest(&output).await
    {
        // An archive error must not leave a still-readable live PNG with a
        // missing SHA-256. Only the active result is recoverable in this case.
        digest = Some(verified);
        live_receipt = true;
    }
    {
        let mut state = job.state.lock().await;
        if state.status != "running" {
            drop(state);
            if job.provider == "native" {
                snapshots::remove(inner, &job.id).await;
            }
            if let Output::File { path, .. } = output {
                native::manga::discard(job, &path).await;
                let _ = tokio::fs::remove_file(&path).await;
                if job.provider == "native" {
                    native::recovery::forget(&path).await;
                }
            }
            return;
        }
        // Durable workspace clients serve the verified media object. Release the
        // image buffer after commit instead of retaining every PNG in job history.
        state.result = (!collected).then_some(output);
        state.result_sha256 = digest;
        state.status = "succeeded".into();
        state.settled = true;
        state.unknown = false;
        state.finished = Some(now());
        state.error = None;
        state.code = None;
        state.progress = Some(1.);
        state.progress_text = "生成完成".into();
        state.collection_pending = job.hooks.is_some() && !collected;
        // The GPU has completed; storage retries must not retain GPU capacity.
        state.release_capacity();
    }
    drop(_publication);
    job.notify.notify_waiters();
    job.bump_events();
    if live_receipt && let Some(archive) = archive {
        archive.published.notify_one();
    }
    if collected {
        snapshots::remove(inner, &job.id).await;
        notify_settled(job);
        return;
    }
    if job.hooks.is_none() {
        return;
    }
    let worker = inner.clone();
    let job = job.clone();
    // A storage retry must not hold up the next generation.
    inner.tasks.spawn(async move {
        if try_collect(&worker, &job).await {
            return;
        }
        for seconds in [1, 2, 4] {
            tokio::select! {_=worker.cancel.cancelled()=>return,_=tokio::time::sleep(Duration::from_secs(seconds))=>{}}
            if try_collect(&worker, &job).await {
                return;
            }
        }
        // No permanent worker: explicit/active query can retry once under the
        // same claim after the finite background budget has been used.
    });
}
async fn try_collect(inner: &Inner, job: &Job) -> bool {
    let Ok(_claim) = job.collection.try_lock() else {
        return false;
    };
    let output = {
        let state = job.state.lock().await;
        if !state.collection_pending || state.status != "succeeded" {
            return true;
        }
        let Some(output) = state.result.clone() else {
            return false;
        };
        output
    };
    let result = if let Some(hooks) = &job.hooks {
        // Applies to the first attempt, retries and query reconciliation. Drop
        // the hook future/claim on shutdown before tracked workers can finish.
        if job.provider == "native" {
            mark(&job.id, Phase::DeferredCollectBegin);
        }
        let collected = tokio::select! {
            biased;
            _ = inner.cancel.cancelled() => return true,
            result = native::manga::collect(job, hooks.as_ref(), output.clone()) => result,
        };
        if job.provider == "native" {
            let phase = if collected.is_ok() { Phase::DeferredCollectOk } else { Phase::DeferredCollectFailed };
            mark(&job.id, phase);
        }
        collected
    } else {
        Ok(())
    };
    let mut state = job.state.lock().await;
    if state.status != "succeeded" {
        state.collection_pending = false;
        return true;
    }
    match result {
        Ok(()) => {
            state.collection_pending = false;
            state.code = None;
            state.error = None;
            Arc::make_mut(&mut state.metadata)["resultCollectionError"] = Value::Null;
        }
        Err(error) => {
            state.code = Some("RESULT_COLLECTION_PENDING".into());
            state.error = Some("生成已完成，结果保存等待重试".into());
            Arc::make_mut(&mut state.metadata)["resultCollectionError"] = json!(error.code);
        }
    }
    let complete = !state.collection_pending;
    drop(state);
    job.notify.notify_waiters();
    job.bump_events();
    // The collect hook has committed. Filesystem cleanup only needs the
    // collection claim, so status and progress reads can already proceed.
    if complete {
        if job.provider == "native"
            && let Output::File { path, .. } = &output
        {
            native::recovery::forget(path).await;
        }
        if job.provider == "native" {
            snapshots::remove(inner, &job.id).await;
        }
    }
    complete
}
