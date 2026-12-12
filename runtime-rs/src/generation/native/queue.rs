use super::*;
use std::{
    path::{Path, PathBuf},
    sync::Mutex as SyncMutex,
};

pub(crate) const MAX_PENDING: usize = 64;

mod schedule;
use schedule::{Entry, Schedule};
use huiyu_core::scheduling::TaskPriority;

pub(super) struct Queue {
    state: SyncMutex<Schedule>,
    changed: Notify,
    controls: Mutex<()>,
    pause_file: PathBuf,
}

impl Queue {
    pub fn open(runtime: &Path) -> Result<Arc<Self>> {
        let pause_file = runtime.join("state/native-gpu-queue.json");
        let paused = match std::fs::read(&pause_file) {
            Ok(data) => serde_json::from_slice::<bool>(&data).unwrap_or_else(|_| {
                eprintln!("invalid GPU queue settings; dispatch paused until resumed");
                true
            }),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
            Err(e) => return Err(e.into()),
        };
        Ok(Arc::new(Self {
            state: SyncMutex::new(Schedule {
                paused,
                ..Schedule::default()
            }),
            changed: Notify::new(),
            controls: Mutex::new(()),
            pause_file,
        }))
    }

    pub fn enqueue(self: &Arc<Self>, id: &str, input: &Value, priority: TaskPriority) -> Ticket {
        let mut state = self.state.lock().unwrap_or_else(|error| error.into_inner());
        state.waiting.push_back(Entry {
            id: id.into(),
            model: model(input).into(),
            priority,
            keyframe: input["family"] == "keyframe",
            queued: std::time::Instant::now(),
            bypassed: 0,
        });
        let dispatchable = !state.paused && state.active.is_none();
        drop(state);
        if dispatchable {
            self.changed.notify_waiters();
        }
        Ticket {
            queue: self.clone(),
            id: id.into(),
        }
    }

    pub fn order(&self) -> Vec<String> {
        let mut pending = self.state.lock().unwrap_or_else(|error| error.into_inner()).clone();
        let mut ids: Vec<_> = pending.active.take().into_iter().map(|e| e.id).collect();
        while let Some(entry) = pending.next().and_then(|index| pending.select(index)) {
            ids.push(entry.id);
        }
        ids
    }

    pub fn resident(&self, model: Option<String>) {
        let mut state = self.state.lock().unwrap_or_else(|error| error.into_inner());
        if state.active.is_none() && state.waiting.is_empty() {
            state.previous.clone_from(&model);
            state.streak = 0;
        }
        state.resident = model;
    }
    pub fn wake_waiters(&self) {
        self.changed.notify_waiters();
    }

    pub fn snapshot(&self, blocked: bool) -> Value {
        let state = self.state.lock().unwrap_or_else(|error| error.into_inner());
        let next = state.next().map(|i| &state.waiting[i]);
        json!({"concurrency":1,"paused":state.paused,"blocked":blocked,"waiting":state.waiting.len(),
            "nextModel":next.map(|e| &e.model),
            "nextPriority":next.map(|e| e.priority),
            "oldestWaitMs":state.waiting.front().map(|e| e.queued.elapsed().as_millis()),
            "lastWaitMs":state.last_wait_ms,
            "lastRunMs":state.last_run_ms,
            "slotWaitMs":state.selected.map(|at| at.elapsed().as_millis()),
            "activeRunMs":state.started.map(|at| at.elapsed().as_millis()),
            "residentModel":state.resident,"activeModel":state.active.as_ref().map(|entry| &entry.model)})
    }

    pub(super) fn is_idle(&self) -> bool {
        let state = self.state.lock().unwrap_or_else(|error| error.into_inner());
        !state.paused && state.active.is_none() && state.waiting.is_empty()
    }

    pub async fn set_paused(self: &Arc<Self>, paused: bool) -> Result<()> {
        let queue = self.clone();
        // A disconnected requester cannot split the on-disk and live decision.
        tokio::spawn(async move {
            let _writing = queue.controls.lock().await;
            let was_paused = queue.state.lock().unwrap_or_else(|error| error.into_inner()).paused;
            if was_paused == paused {
                return Ok(());
            }
            let path = &queue.pause_file;
            tokio::fs::create_dir_all(path.parent().expect("native queue state directory")).await?;
            snapshots::write(path, &paused).await?;
            queue.state.lock().unwrap_or_else(|error| error.into_inner()).paused = paused;
            queue.changed.notify_waiters();
            Ok(())
        })
        .await
        .map_err(|e| ApiError::new(503, "QUEUE_CONTROL_FAILED", e.to_string()))?
    }
}

pub(super) struct Ticket {
    queue: Arc<Queue>,
    id: String,
}

impl Ticket {
    pub async fn acquire(
        &self,
        engine: &Engine,
        execution: &Execution,
        token: &CancellationToken,
    ) -> Result<OwnedSemaphorePermit> {
        loop {
            let notified = self.queue.changed.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if token.is_cancelled() {
                return Err(closed());
            }
            if engine.slot.is_closed() {
                return Err(worker::release_error());
            }
            {
                let mut state = self.queue.state.lock().unwrap_or_else(|error| error.into_inner());
                if !state.paused
                    && state.active.is_none()
                    && let Some(index) = state.next()
                    && state.waiting.get(index).is_some_and(|entry| entry.id == self.id)
                    && let Some(entry) = state.select(index)
                {
                    state.selected = Some(std::time::Instant::now());
                    state.active = Some(entry);
                    break;
                }
            }
            tokio::select! {
                _ = token.cancelled() => return Err(closed()),
                _ = notified => {}
            }
        }
        // Only the selected job can supersede a warm-up. Later arrivals,
        // paused tickets and unmet dependencies must not cancel its handoff.
        if !token.is_cancelled() && let Execution::Native(plan) = execution {
            engine.align_prewarm(plan, token).await?;
        }
        tokio::select! {
            biased;
            _ = token.cancelled() => Err(closed()),
            slot = engine.slot.clone().acquire_owned() => {
                let permit = slot.map_err(|_| worker::release_error())?;
                let mut state = self.queue.state.lock().unwrap_or_else(|error| error.into_inner());
                let now = std::time::Instant::now();
                state.last_wait_ms = state.active.as_ref().map(|e| now.duration_since(e.queued).as_millis());
                state.selected = None;
                state.started = Some(now);
                Ok(permit)
            },
        }
    }
}

impl Drop for Ticket {
    fn drop(&mut self) {
        let mut state = self.queue.state.lock().unwrap_or_else(|error| error.into_inner());
        if state
            .active
            .as_ref()
            .is_some_and(|entry| entry.id == self.id)
        {
            if let Some(started) = state.started.take() {
                state.last_run_ms = Some(started.elapsed().as_millis());
            }
            state.selected = None;
            state.active = None;
            if state.waiting.is_empty() && state.resident.is_none() {
                state.previous = None;
                state.streak = 0;
            }
        } else {
            state.waiting.retain(|entry| entry.id != self.id);
        }
        let dispatchable = !state.paused && state.active.is_none() && !state.waiting.is_empty();
        drop(state);
        if dispatchable {
            self.queue.changed.notify_waiters();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::panic::{AssertUnwindSafe, catch_unwind};

    #[test]
    fn dropping_tickets_during_unwind_recovers_poisoned_queue() {
        let queue = Arc::new(Queue {
            state: SyncMutex::new(Schedule::default()),
            changed: Notify::new(),
            controls: Mutex::new(()),
            pause_file: PathBuf::new(),
        });
        let result = catch_unwind(AssertUnwindSafe(|| {
            let _waiting = queue.enqueue("waiting", &Value::Null, TaskPriority::Foreground);
            let _active = queue.enqueue("active", &json!({"family": "keyframe"}), TaskPriority::Foreground);
            let mut state = queue.state.lock().unwrap_or_else(|error| error.into_inner());
            state.active = state.next().and_then(|index| state.select(index));
            assert_eq!(
                state.active.as_ref().map(|entry| entry.id.as_str()),
                Some("active"),
            );
            panic!("poison the queue before ticket drop");
        }));

        assert_eq!(
            result.unwrap_err().downcast_ref::<&str>(),
            Some(&"poison the queue before ticket drop"),
        );
        assert!(queue.state.is_poisoned());
        assert!(queue.order().is_empty());
        let retry = queue.enqueue("retry", &Value::Null, TaskPriority::Foreground);
        assert_eq!(queue.order(), ["retry"]);
        drop(retry);
        assert!(queue.order().is_empty());
    }
}

pub(super) fn family(input: &Value) -> &str {
    input["family"].as_str().unwrap_or("anima")
}

pub(super) fn model(input: &Value) -> &str {
    input["modelId"]
        .as_str()
        .unwrap_or_else(|| family(input))
}

pub(in crate::generation) mod recovery {
    //! Native output ownership survives workspace write failures and gateway exits.
    use super::super::*;
    use crate::task_contract::{DeliveryState, ResultState, TaskKind, TaskRecord, TaskStatus};
    use std::path::Path;

    pub(in super::super) async fn stage(job: &Job, path: &Path, bytes: u64) -> Result<()> {
        stage_record(job, path, bytes, false).await
    }

    pub(in super::super) async fn stage_buffered(job: &Job, path: &Path, bytes: u64) -> Result<()> {
        stage_record(job, path, bytes, true).await
    }

    async fn stage_record(job: &Job, path: &Path, bytes: u64, buffered: bool) -> Result<()> {
        if job.hooks.is_none() {
            return Ok(());
        }
        let state = job.state.lock().await;
        let record = json!({"id":job.id,"owner":job.owner,"bytes":bytes,"buffered":buffered,
            "metadata":state.metadata.as_ref(),
            "input":{"family":job.input["family"],"operation":job.input["operation"],
                "autoLines":manga::has_lines(&job.input)}});
        drop(state);
        // Publish the recovery owner before the validated files. This record has no
        // TTL or startup-count eviction; only durable collection/discard releases it.
        snapshots::write(&path.with_extension("json"), &record).await?;
        Ok(())
    }

    pub(in crate::generation) async fn forget(path: &Path) {
        let _ = tokio::fs::remove_file(path.with_extension("json")).await;
    }

    fn result_path(inner: &Inner, task: &RecoveryTask<'_>) -> Option<PathBuf> {
        let id = task.checkpoint?["gatewayJobId"].as_str()?;
        if id.len() != 32
            || !id
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            return None;
        }
        let video = task.kind == TaskKind::Video;
        Some(
            inner
                .config
                .runtime_root
                .join(if video {
                    "outputs/video"
                } else {
                    "outputs/anima"
                })
                .join(format!("native-{id}.{}", if video { "mp4" } else { "png" })),
        )
    }

    pub(in crate::generation) async fn recover(
        inner: &Inner,
        task: &RecoveryTask<'_>,
    ) -> Result<Option<Observation>> {
        let Some(path) = result_path(inner, task) else {
            return Ok(None);
        };
        if !snapshots::safe_directory(path.parent().unwrap()).await {
            return Ok(None);
        }
        let record_path = path.with_extension("json");
        let stat = match tokio::fs::symlink_metadata(&record_path).await {
            Ok(stat) => stat,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.into()),
        };
        let invalid = || {
            ApiError::new(
                503,
                "NATIVE_RESULT_RECOVERY_UNAVAILABLE",
                "原生结果恢复记录不可读取，文件已保留",
            )
        };
        if !stat.is_file() || stat.file_type().is_symlink() || stat.len() > 2 * 1024 * 1024 {
            return Err(invalid());
        }
        let record: Value =
            serde_json::from_slice(&tokio::fs::read(&record_path).await?).map_err(|_| invalid())?;
        let frozen = &task.checkpoint.unwrap()["effectiveInput"];
        if record["owner"].as_str() != Some(task.principal_id)
            || (frozen["family"].is_string() && frozen["family"] != record["input"]["family"])
            || (frozen["modelId"].is_string() && record["metadata"]["modelId"].is_string()
                && frozen["modelId"] != record["metadata"]["modelId"])
            || record["id"] != task.checkpoint.unwrap()["gatewayJobId"]
            || (record["metadata"]["id"].is_string() && record["metadata"]["id"] != record["id"])
            || !record["metadata"].is_object()
        {
            return Err(invalid());
        }
        let mut metadata = task.metadata.clone();
        metadata.extend(record["metadata"].as_object().unwrap().clone());
        let mut result = Observation {
            status: "succeeded".into(),
            settled: true,
            unknown: false,
            error_code: None,
            metadata: Value::Object(metadata),
            outputs: vec![],
        };
        if task.cancel_requested || task.result_available {
            if task.cancel_requested {
                if manga::has_lines(&record["input"]) && record["input"]["operation"] != "lineart" {
                    let _ = tokio::fs::remove_file(manga::lineart_path(&path, &record["input"])).await;
                }
                let _ = tokio::fs::remove_file(&path).await;
                result.status = "cancelled".into();
            }
            forget(&path).await;
            return Ok(Some(result));
        }
        let stat = match tokio::fs::symlink_metadata(&path).await {
            Ok(stat) => stat,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound && record["buffered"] == true => {
                forget(&path).await;
                return Ok(None);
            }
            Err(error) => return Err(error.into()),
        };
        let video = task.kind == TaskKind::Video;
        if !stat.is_file()
            || stat.file_type().is_symlink()
            || stat.len() == 0
            || stat.len()
                > if video {
                    256 * 1024 * 1024
                } else {
                    32 * 1024 * 1024
                }
            || Some(stat.len()) != record["bytes"].as_u64()
        {
            return Err(invalid());
        }
        result.outputs = manga::outputs(
            &record["input"],
            Output::File {
                path,
                mime: if video { "video/mp4" } else { "image/png" }.into(),
                bytes: stat.len(),
            },
        )
        .await?;
        Ok(Some(result))
    }

    impl Service {
        /// Called only after the workspace has confirmed persistence or discard.
        pub(crate) async fn release_native_result(&self, task: &TaskRecord) {
            if task.provider == "native" && task.kind != TaskKind::Batch
                && ((task.result_state == ResultState::Available && task.upstream_settled)
                    || task.delivery_state == DeliveryState::Discarded
                    || task.status == TaskStatus::Cancelled && task.cancel_requested_at.is_some())
            {
                if let Some(path) = result_path(&self.inner, &RecoveryTask::from(task)) {
                    forget(&path).await;
                }
            }
        }

        /// A recovered batch owns a distinct worker output record for each submitted shot.
        pub(crate) async fn release_native_shot(&self, task: &TaskRecord, checkpoint: &Value) -> Result<()> {
            let shot = RecoveryTask {
                kind: TaskKind::Video, provider: "native", checkpoint: Some(checkpoint),
                result_available: true, cancel_requested: false, ..RecoveryTask::from(task)
            };
            // Verify the gateway id and principal in the sidecar before releasing ownership.
            recover(&self.inner, &shot).await?;
            Ok(())
        }
    }
}

pub(crate) mod manga {
    //! Standalone lines use the primary result; manga pages own an optional sidecar.
    use super::super::*;
    use std::path::Path;

    pub(in crate::generation) async fn outputs(input: &Value, primary: Output) -> Result<Vec<Output>> {
        let mut outputs = vec![primary];
        if has_lines(input) && input["operation"] != "lineart" {
            let Output::File { path, .. } = &outputs[0] else {
                return Err(protocol_error());
            };
            let path = lineart_path(path, input);
            let stat = tokio::fs::symlink_metadata(&path).await?;
            if !stat.is_file()
                || stat.file_type().is_symlink()
                || stat.len() == 0
                || stat.len() > 32 * 1024 * 1024
            {
                return Err(protocol_error());
            }
            outputs.push(Output::File {
                path,
                mime: "image/png".into(),
                bytes: stat.len(),
            });
        }
        Ok(outputs)
    }

    pub(in crate::generation) async fn collect(
        job: &Job,
        hooks: &dyn ExecutionHooks,
        primary: Output,
    ) -> Result<()> {
        let outputs = outputs(&job.input, primary).await?;
        if job.input["family"] == "manga-screen" {
            // Persist observed dimensions/line provenance BEFORE media commits. A
            // restart after the last commit can complete delivery without inference.
            let checkpoint = {
                let metadata = job.state.lock().await.metadata.clone();
                json!({"gatewayJobId":job.id, "effectiveInput":job.input.as_ref(),
                    "mangaResultMetadata":metadata.as_ref()})
            };
            hooks.checkpoint(checkpoint).await?;
        }
        hooks.collect(outputs).await
    }

    pub(in super::super) fn has_lines(input: &Value) -> bool {
        input["family"] == "manga-screen"
            && (input["autoLines"] == true || input["penLines"].is_string())
    }
    pub(crate) fn lineart_path(page: &Path, input: &Value) -> PathBuf {
        if input["operation"] == "lineart" {
            return page.to_path_buf();
        }
        page.with_file_name(format!(
            "{}-lineart.png",
            page.file_stem().unwrap_or_default().to_string_lossy()
        ))
    }
    pub(in super::super) async fn validate(job: &Job, page: &Path, cancel: &CancellationToken) -> Result<()> {
        if !has_lines(&job.input) {
            return Ok(());
        }
        let path = lineart_path(page, &job.input);
        let stat = tokio::fs::symlink_metadata(&path).await?;
        if !stat.is_file() || stat.file_type().is_symlink() || stat.len() > 32 * 1024 * 1024 {
            return Err(protocol_error());
        }
        // The primary PNG has already passed decoder admission in the caller.
        if job.input["operation"] != "lineart" {
            output::validate(&path, false, cancel).await?;
        }
        let (width, height) = output::png_dimensions(&path).await?;
        if !(128..=4096).contains(&width)
            || !(128..=4096).contains(&height)
            || if job.input["rewrite"].is_object() {
                job.input["rewrite"]["width"] != width || job.input["rewrite"]["height"] != height
            } else {
                u64::from(width) * u64::from(height) > 2097152
            }
        {
            return Err(protocol_error());
        }
        Arc::make_mut(&mut job.state.lock().await.metadata)["lineartResult"] = json!({"width":width,"height":height,
            "polarity":"black-on-white","stage":if job.input["operation"]=="lineart"{"extracted"}else{"before-panel"},"validation":"处理完成"});
        Ok(())
    }

    // Covers errors between the two synchronous publications. The main result owns
    // the sidecar only after both files are published; drop removes partial output.
    pub(in super::super) struct Publication {
        path: Option<PathBuf>,
    }
    impl Publication {
        pub(in super::super) fn stage(job: &Job, source: &Path, destination: &Path) -> Result<Self> {
            let path = if has_lines(&job.input) && job.input["operation"] != "lineart" {
                let path = lineart_path(destination, &job.input);
                tempfile::TempPath::try_from_path(lineart_path(source, &job.input))?
                    .persist_noclobber(&path)
                    .map_err(|e| ApiError::from(e.error))?;
                Some(path)
            } else {
                None
            };
            Ok(Self { path })
        }
        pub(in super::super) fn commit(mut self) {
            self.path.take();
        }
    }
    impl Drop for Publication {
        fn drop(&mut self) {
            if let Some(path) = &self.path {
                let _ = std::fs::remove_file(path);
            }
        }
    }
    pub(in crate::generation) async fn discard(job: &Job, page: &Path) {
        if has_lines(&job.input) && job.input["operation"] != "lineart" {
            let _ = tokio::fs::remove_file(lineart_path(page, &job.input)).await;
        }
    }
}
