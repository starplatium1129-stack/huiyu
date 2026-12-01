mod cancellation;
use super::*;
use reqwest::Method;
#[derive(serde::Serialize)]
struct PromptRequest<'a> {
    prompt: &'a Value,
    client_id: &'a str,
    extra_data: ExtraData<'a>,
}
#[derive(serde::Serialize)]
struct ExtraData<'a> {
    aics_session_id: &'a str,
}
type FamilyGate = Arc<Mutex<Option<String>>>;
static FAMILIES: std::sync::LazyLock<Mutex<HashMap<String, FamilyGate>>> =
    std::sync::LazyLock::new(|| Mutex::new(HashMap::new()));
pub(super) async fn cancel(inner: Arc<Inner>, job: Arc<Job>) -> Result<()> {
    cancellation::cancel(inner, job).await
}
fn encode(value: &str) -> String {
    percent_encoding::utf8_percent_encode(value, percent_encoding::NON_ALPHANUMERIC).to_string()
}
fn unwatch(inner: &Inner, id: &str) {
    if let Some(initialized) = inner.initialized.get()
        && let Some(progress) = &*initialized.progress.lock().unwrap()
    {
        progress.unwatch(id);
    }
}

pub(super) async fn submit(inner: Arc<Inner>, job: Arc<Job>) -> Result<()> {
    let Execution::Comfy(plan) = &job.execution else {
        unreachable!("Comfy executor owns Comfy plans")
    };
    for file in &plan.resources {
        if !tokio::fs::metadata(file).await.is_ok_and(|m| m.is_file()) {
            jobs::remove(&inner, &job).await;
            return Err(ApiError::new(
                503,
                "COMFY_RESOURCES_UNAVAILABLE",
                "所选模型或输入资源不可用",
            ));
        }
    }
    let host = crate::upstream::local_url(&inner.config.comfy_host)?.to_string();
    let gate = FAMILIES
        .lock()
        .await
        .entry(host)
        .or_insert_with(|| Arc::new(Mutex::new(None)))
        .clone();
    let mut family =
        tokio::select! {guard=gate.lock()=>guard,_=inner.cancel.cancelled()=>return Err(closed())};
    if family.as_deref() != Some(plan.family) {
        let _ = inner
            .json(
                "comfy",
                Method::POST,
                "/free",
                Some(&json!({"unload_models":true,"free_memory":true})),
                Duration::from_secs(8),
                &inner.cancel,
            )
            .await;
    }
    if inner.cancel.is_cancelled() {
        return Err(closed());
    }
    if job.state.lock().await.status == "cancelled" {
        return Ok(());
    }
    if let Some(hooks) = &job.hooks
        && let Err(error) = hooks.submitting("comfy".into()).await
    {
        jobs::remove(&inner, &job).await;
        return Err(error);
    }
    let initialized = inner
        .initialized
        .get()
        .expect("service initialized before submission");
    {
        let mut state = job.state.lock().await;
        if state.status == "cancelled" {
            return Ok(());
        }
        state.status = "submitting".into();
    }
    let payload = PromptRequest {
        prompt: &plan.workflow,
        client_id: &initialized.client_id,
        extra_data: ExtraData {
            aics_session_id: &initialized.session_id,
        },
    };
    let response = inner
        .json_payload(
            "comfy",
            Method::POST,
            "/prompt",
            &payload,
            Duration::from_secs(20),
            &inner.cancel,
        )
        .await;
    if response.is_ok() {
        *family = Some(plan.family.into());
    } else {
        *family = None;
    }
    drop(family);
    let response = match response {
        Ok(response) => response,
        Err(error) => {
            let code = error.code.clone();
            let message = error.message.clone();
            jobs::fail(&job, error, true).await;
            return Err(ApiError::new(502, code, message));
        }
    };
    let upstream = response["prompt_id"]
        .as_str()
        .filter(|id| !id.is_empty() && id.encode_utf16().count() <= 200)
        .ok_or_else(|| ApiError::new(502, "COMFY_INVALID_RESPONSE", "ComfyUI 未返回有效任务 ID"));
    let upstream = match upstream {
        Ok(id) => id.to_string(),
        Err(error) => {
            jobs::fail(&job, ApiError::new(502, &error.code, &error.message), true).await;
            return Err(error);
        }
    };
    let was_cancelling = {
        let mut state = job.state.lock().await;
        state.upstream_id = upstream.clone();
        Arc::make_mut(&mut state.metadata)["upstreamId"] = json!(upstream);
        let cancelling = state.status == "cancelling";
        if !cancelling {
            state.status = "running".into();
        }
        state.progress_text = "已提交，等待 ComfyUI 执行…".into();
        cancelling
    };
    if let Some(monitor) = &*initialized.progress.lock().unwrap() {
        monitor.watch(&upstream, &job.id);
    }
    let observed = if let Some(hooks) = &job.hooks {
        let snapshot = job.state.lock().await.metadata.clone();
        let mut metadata = Arc::unwrap_or_clone(snapshot);
        metadata["gatewayJobId"] = json!(job.id);
        hooks.observed(upstream, metadata).await
    } else {
        Ok(())
    };
    {
        let mut state = job.state.lock().await;
        state.observed = observed.is_ok();
        state.unknown = observed.is_err();
    }
    let worker = inner.clone();
    let target = job.clone();
    inner.tasks.spawn(async move {
        poll::run(worker, target).await;
    });
    if was_cancelling {
        cancellation::request(inner.clone(), job).await;
    }
    observed
}
fn execution_error(entry: &Value) -> String {
    if let Some(error) = entry["status"]["messages"]
        .as_array()
        .and_then(|a| a.iter().find(|m| m[0] == "execution_error"))
    {
        format!(
            "{}: {}",
            error[1]["exception_type"].as_str().unwrap_or(""),
            error[1]["exception_message"]
                .as_str()
                .unwrap_or("")
                .chars()
                .take(1500)
                .collect::<String>()
        )
    } else {
        "ComfyUI 执行失败".into()
    }
}

mod poll {
    use super::*;

    fn next_delay(state: &JobState, checks: u64) -> Duration {
        if state
            .history_finishing
            .is_some_and(|until| until > tokio::time::Instant::now())
        {
            Duration::from_millis(250)
        } else if state.progress_live && state.execution_started {
            Duration::from_secs(3)
        } else if state.progress_live {
            Duration::from_secs(1)
        } else {
            Duration::from_millis(checks.saturating_mul(500).clamp(500, 2000))
        }
    }

    async fn wait(inner: &Inner, job: &Job, delay: Duration) -> bool {
        let notified = job.notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        let urgent = {
            let mut state = job.state.lock().await;
            std::mem::take(&mut state.history_urgent)
        };
        if urgent {
            return !inner.cancel.is_cancelled();
        }
        tokio::select! {
            biased;
            _ = inner.cancel.cancelled() => false,
            _ = notified => true,
            _ = tokio::time::sleep(delay) => true,
        }
    }

    pub(super) async fn run(inner: Arc<Inner>, job: Arc<Job>) {
        let Execution::Comfy(plan) = &job.execution else {
            unreachable!()
        };
        let mut failures = 0_u32;
        let mut result_failures = 0_u32;
        let mut completed: Option<Value> = None;
        let mut checks = 0_u64;
        let mut delay = Duration::ZERO;
        loop {
            if !wait(&inner, &job, delay).await {
                return;
            }
            let (status, id, pending, settled, cancel_requested) = {
                let state = job.state.lock().await;
                (
                    state.status.clone(),
                    state.upstream_id.clone(),
                    state.interrupt_pending,
                    state.settled,
                    state.cancel_deadline.is_some(),
                )
            };
            if terminal(&status) && settled {
                unwatch(&inner, &id);
                return;
            }
            if status == "cancelling" || (status == "failed" && !settled && cancel_requested) {
                if !pending && cancellation::confirm(&inner, &job, &id).await {
                    if job.state.lock().await.settled {
                        unwatch(&inner, &id);
                        return;
                    }
                }
                delay = if job.state.lock().await.status == "failed" {
                    Duration::from_secs(3)
                } else {
                    Duration::from_millis(250)
                };
                continue;
            }
            // A known completed prompt is no longer subject to generation timeout.
            if completed.is_none()
                && status != "failed"
                && now() - job.created > plan.timeout.as_millis() as i64
            {
                let acknowledged = cancellation::targeted(&inner, &id).await.unwrap_or(false);
                {
                    let mut state = job.state.lock().await;
                    if state.upstream_id == id {
                        state.cancel_acknowledged |= acknowledged;
                    }
                }
                jobs::fail(
                    &job,
                    ApiError::new(
                        504,
                        if plan.media_kind == MediaKind::Video {
                            "VIDEO_TIMEOUT"
                        } else {
                            "ANIMA_TIMEOUT"
                        },
                        "生成超时",
                    ),
                    true,
                )
                .await;
                unwatch(&inner, &id);
                delay = Duration::from_secs(3);
                continue;
            }
            if !job.state.lock().await.observed {
                if let Some(hooks) = &job.hooks {
                    let snapshot = job.state.lock().await.metadata.clone();
                    let mut metadata = Arc::unwrap_or_clone(snapshot);
                    metadata["gatewayJobId"] = json!(job.id);
                    if hooks.observed(id.clone(), metadata).await.is_err() {
                        delay = Duration::from_millis(500);
                        continue;
                    }
                }
                let mut state = job.state.lock().await;
                state.observed = true;
                if state.status != "failed" {
                    state.unknown = false;
                }
            }
            if completed.is_none() {
                let history = match inner
                    .json(
                        "comfy",
                        Method::GET,
                        &format!("/history/{}", encode(&id)),
                        None,
                        Duration::from_secs(10),
                        &inner.cancel,
                    )
                    .await
                {
                    Ok(history) => {
                        failures = 0;
                        history
                    }
                    Err(error) => {
                        {
                            let mut state = job.state.lock().await;
                            if cancellation::timeout_pending(&state, &id) {
                                state.cancel_checks = 0;
                            }
                        }
                        failures = failures.saturating_add(1);
                        if failures >= 60 {
                            jobs::fail(&job, error, true).await;
                        }
                        delay = retry_delay(failures);
                        continue;
                    }
                };
                checks = checks.saturating_add(1);
                let current = job.state.lock().await;
                delay = next_delay(&current, checks);
                if current.status != "running" && !(current.status == "failed" && !current.settled) {
                    continue;
                }
                drop(current);
                let entry = &history[&id];
                let status = entry["status"]["status_str"].as_str().unwrap_or("");
                if matches!(status, "error" | "failed") {
                    jobs::fail(
                        &job,
                        ApiError::new(502, "COMFY_EXECUTION_FAILED", execution_error(entry)),
                        false,
                    )
                    .await;
                    continue;
                }
                if status != "success" {
                    cancellation::confirm_timeout_absent(&inner, &job, &id, &history).await;
                    continue;
                }
                // Queue capacity may return now, but keep engine ownership through
                // result transport: switching to native stops the managed Comfy server.
                job.state.lock().await.permit.take();
                let node = &entry["outputs"][plan.output_node];
                let image = if plan.media_kind == MediaKind::Video {
                    node.get("videos")
                        .or_else(|| node.get("gifs"))
                        .unwrap_or(&node["images"])
                } else {
                    &node["images"]
                }
                .as_array()
                .and_then(|a| a.first());
                let Some(image) = image else {
                    jobs::fail(
                        &job,
                        ApiError::new(
                            502,
                            if plan.media_kind == MediaKind::Video {
                                "COMFY_NO_VIDEO"
                            } else {
                                "COMFY_NO_IMAGE"
                            },
                            "ComfyUI 未返回生成结果",
                        ),
                        false,
                    )
                    .await;
                    continue;
                };
                // Retain only the confirmed output reference, not an unbounded history.
                // Comfy may evict history before a local/transport retry can complete.
                completed = Some(image.clone());
            }
            {
                let mut state = job.state.lock().await;
                if state.status == "failed" && !state.settled {
                    state.status = "running".into();
                    state.unknown = false;
                }
            }
            match materialize(&inner, &job, completed.as_ref().unwrap()).await {
                Ok(output) => jobs::succeed(&inner, &job, output).await,
                Err(error) => {
                    if error.code == "ABORT_ERR" {
                        delay = Duration::ZERO;
                        continue;
                    }
                    result_failures = result_failures.saturating_add(1);
                    delay = retry_delay(result_failures);
                    match error.code.as_str() {
                        "RESULT_SAVE_FAILED" => jobs::fail(&job, error, true).await,
                        "INVALID_RESULT" | "COMFY_NO_IMAGE" => jobs::fail(&job, error, false).await,
                        _ if result_failures >= 60 => jobs::fail(&job, error, true).await,
                        _ => {}
                    }
                }
            }
        }
    }
    fn retry_delay(failures: u32) -> Duration {
        Duration::from_millis((500 * u64::from(failures)).min(3000))
    }
    async fn materialize(inner: &Inner, job: &Job, image: &Value) -> Result<Output> {
        let Execution::Comfy(plan) = &job.execution else {
            unreachable!()
        };
        let transfer = async {
            if plan.media_kind == MediaKind::Video {
                video_output::materialize(
                    &inner.transport,
                    &inner.config.comfy_host,
                    &inner.config.runtime_root.join("outputs/video"),
                    &job.id,
                    image,
                    &inner.cancel,
                )
                .await
            } else {
                output::materialize(inner, job, image).await
            }
        };
        tokio::pin!(transfer);
        loop {
            let notified = job.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if matches!(
                job.state.lock().await.status.as_str(),
                "cancelling" | "cancelled"
            ) {
                return Err(ApiError::new(499, "ABORT_ERR", "结果读取已取消"));
            }
            // Progress notifications must not restart an in-flight request.
            tokio::select! { biased;
                _ = inner.cancel.cancelled() => return Err(closed()),
                _ = notified => {},
                result = &mut transfer => return result,
            }
        }
    }
}

pub(super) mod progress {
    use super::*;
    use crate::upstream::progress::{ProgressMonitor, ProgressUpdate};
    use tokio::sync::broadcast::error::RecvError;

    pub(in crate::generation) fn start(inner: &Arc<Inner>, client_id: &str) -> Result<ProgressMonitor> {
        let monitor = ProgressMonitor::new(&inner.config.comfy_host, client_id)?;
        let mut events = monitor.subscribe();
        let weak = Arc::downgrade(inner);
        let cancel = inner.cancel.clone();
        inner.tasks.spawn(async move {
            loop {
                let event = tokio::select! {
                    _ = cancel.cancelled() => return,
                    result = events.recv() => match result {
                        Ok(event) if event.event != "connection_lost" => Some(event),
                        Ok(_) | Err(RecvError::Lagged(_)) => None,
                        Err(RecvError::Closed) => return,
                    }
                };
                let Some(inner) = weak.upgrade() else { return };
                update(&inner, event.as_deref()).await;
            }
        });
        Ok(monitor)
    }

    async fn update(inner: &Inner, event: Option<&ProgressUpdate>) {
        let Some(initialized) = inner.initialized.get() else {
            return;
        };
        let ids = {
            let monitor = initialized.progress.lock().unwrap();
            let Some(monitor) = monitor.as_ref() else {
                return;
            };
            monitor.watched_jobs(event.map(|event| event.prompt_id.as_str()))
        };
        for id in ids {
            let job = inner.state.lock().await.jobs.get(&id).cloned();
            let Some(job) = job else { continue };
            let mut state = job.state.lock().await;
            if state.settled {
                continue;
            }
            if let Some(event) = event {
                if state.upstream_id != event.prompt_id {
                    continue;
                }
                state.progress = event.progress;
                state.current_node.clone_from(&event.current_node);
                state.progress_text.clone_from(&event.progress_text);
                state.progress_live = true;
                state.execution_started = true;
                if !event.terminal_hint() {
                    continue;
                }
                state.history_finishing = Some(tokio::time::Instant::now() + Duration::from_secs(5));
            } else {
                state.progress_live = false;
                state.progress = None;
                state.progress_text = "进度连接暂时中断，正在核对任务…".into();
            }
            // A hint wakes history polling. Only the HTTP result can settle the job.
            state.history_urgent = true;
            job.notify.notify_one();
        }
    }
}
