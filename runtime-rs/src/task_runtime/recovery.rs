use super::*;
use crate::images::remote::Completion;
use futures_util::{StreamExt, TryStreamExt, stream};
use std::{
    collections::{HashSet, VecDeque},
    time::Duration,
};

const RECOVERY_PARALLELISM: usize = 2;
const RECOVERY_TIMEOUT: Duration = Duration::from_secs(60);
const RECOVERY_CLEANUP_TIMEOUT: Duration = Duration::from_secs(5);
const FOLLOW_INTERVAL: Duration = Duration::from_millis(1500);
const STABLE_FOLLOW_INTERVAL: Duration = Duration::from_secs(5);

#[derive(Default)]
pub(super) struct Initialization {
    complete: tokio::sync::OnceCell<()>,
    running: AtomicBool,
    scan: Mutex<ScanProgress>,
}
struct ScanProgress {
    query: crate::task_contract::TaskListQuery,
    pending: VecDeque<String>,
    retry: VecDeque<String>,
    exhausted: bool,
}
impl Default for ScanProgress {
    fn default() -> Self {
        Self {
            query: crate::task_contract::TaskListQuery {
                recoverable: true,
                ..Default::default()
            },
            pending: VecDeque::new(),
            retry: VecDeque::new(),
            exhausted: false,
        }
    }
}
struct Probe {
    progress: Arc<Initialization>,
    id: String,
    complete: bool,
}
impl Drop for Probe {
    fn drop(&mut self) {
        if !self.complete {
            // Cancellation can drop a buffered probe before it is polled.
            // Preserve it behind unvisited candidates, including later pages.
            self.progress
                .scan
                .lock()
                .unwrap()
                .retry
                .push_back(std::mem::take(&mut self.id));
        }
    }
}
struct Scheduled(Arc<Initialization>);
impl Drop for Scheduled {
    fn drop(&mut self) {
        self.0.running.store(false, Ordering::Release);
    }
}
impl TaskRuntime {
    pub fn start_recovery(self: &Arc<Self>, storage: Storage, principal: String) -> Result<()> {
        let mut recoveries = self.recoveries.lock().unwrap();
        self.check_running()?;
        let key = format!("{}:{principal}", storage.runtime_epoch());
        let once = recoveries.entry(key).or_default().clone();
        if once.complete.get().is_some() || once.running.swap(true, Ordering::AcqRel) {
            return Ok(());
        }
        let scheduled = Scheduled(once);
        let runtime = self.clone();
        self.tracker.spawn(async move {
            let _scheduled = scheduled;
            // The task owns initialization after the read disconnects. Failures
            // leave the once-cell empty and allow the next poll to retry.
            let _ = runtime.ensure_recovered(&storage, &principal).await;
        });
        Ok(())
    }
    async fn ensure_recovered(
        self: &Arc<Self>,
        storage: &Storage,
        principal: &str,
    ) -> Result<()> {
        self.check_running()?;
        let key = format!("{}:{principal}", storage.runtime_epoch());
        let once = self
            .recoveries
            .lock()
            .unwrap()
            .entry(key)
            .or_default()
            .clone();
        let initialize = once.complete.get_or_try_init(|| async {
            let unfinished = Arc::new(Mutex::new(HashSet::new()));
            let scan = async {
                loop {
                    let query = {
                        let mut progress = once.scan.lock().unwrap();
                        if progress.pending.is_empty() && progress.exhausted {
                            progress.pending = std::mem::take(&mut progress.retry);
                            if progress.pending.is_empty() {
                                break;
                            }
                        }
                        progress.pending.is_empty().then(|| progress.query.clone())
                    };
                    if let Some(query) = query {
                        let page = storage.task_recovery_page(query, principal).await?;
                        let mut progress = once.scan.lock().unwrap();
                        // The cursor advances only with ownership of the whole
                        // page. Unstarted and dropped probes survive timeouts.
                        progress.pending = page.ids.into();
                        progress.query.through_revision = Some(page.through_revision);
                        progress.query.before = page.next_cursor;
                        progress.exhausted = progress.query.before.is_none();
                        continue;
                    }
                    // Independent task probes may overlap; each reconciliation
                    // still owns its task operation lock and never resubmits.
                    let probes = std::iter::from_fn(|| {
                        let id = once.scan.lock().unwrap().pending.pop_front()?;
                        Some(Probe {
                            progress: once.clone(),
                            id,
                            complete: false,
                        })
                    });
                    let unfinished = unfinished.clone();
                    stream::iter(probes.map(move |mut probe| {
                        let unfinished = unfinished.clone();
                        async move {
                            unfinished.lock().unwrap().insert(probe.id.clone());
                            let result = self.recover_one(storage, principal, &probe.id).await;
                            if result.is_ok() {
                                probe.complete = true;
                                unfinished.lock().unwrap().remove(&probe.id);
                            }
                            result
                        }
                    }))
                    .buffer_unordered(RECOVERY_PARALLELISM)
                    .try_for_each(|()| std::future::ready(Ok(())))
                    .await?;
                }
                Ok::<(), ApiError>(())
            };
            // Bound each attempt, including storage waits. The epoch-scoped
            // progress survives failure; OnceCell completes only after all probes.
            let result = tokio::select! {
                biased;
                _ = self.shutdown.cancelled() => Err(recovery_closed()),
                result = tokio::time::timeout(RECOVERY_TIMEOUT, scan) =>
                    result.unwrap_or_else(|_| Err(recovery_timeout())),
            };
            if result
                .as_ref()
                .is_err_and(|error| error.code == "TASK_RECOVERY_TIMEOUT")
            {
                let unfinished = unfinished
                    .lock()
                    .unwrap()
                    .iter()
                    .cloned()
                    .collect::<Vec<_>>();
                let cleanup = async {
                    for id in unfinished {
                        let _ = self.recovery_unknown(storage, principal, &id).await;
                    }
                };
                tokio::select! {
                    biased;
                    _ = self.shutdown.cancelled() => return Err(recovery_closed()),
                    _ = tokio::time::timeout(RECOVERY_CLEANUP_TIMEOUT, cleanup) => {},
                }
            }
            result
        });
        // A second HTTP request shares initialization but also has its own
        // finite wait; it cannot wait through repeated failed initialization.
        tokio::select! {
            biased;
            _ = self.shutdown.cancelled() => return Err(recovery_closed()),
            result = tokio::time::timeout(RECOVERY_TIMEOUT + RECOVERY_CLEANUP_TIMEOUT, initialize) => {
                result.map_err(|_| recovery_timeout())??;
            }
        }
        Ok(())
    }
    async fn recover_one(
        self: &Arc<Self>,
        storage: &Storage,
        principal: &str,
        id: &str,
    ) -> Result<()> {
        tokio::select! {
            biased;
            _ = self.shutdown.cancelled() => Err(recovery_closed()),
            result = tokio::time::timeout(RECOVERY_TIMEOUT, self.reconcile_inner(storage, principal, id, execution::ReconcileMode::Startup, None, None)) => {
                match result {
                    Ok(result) => result.map(|_| ()),
                    Err(_) => {
                        // A probe timeout is an unknown observation, never a
                        // cancellation, successful result or permission to replay.
                        Err(recovery_timeout())
                    }
                }
            }
        }
    }
    async fn recovery_unknown(&self, storage: &Storage, principal: &str, id: &str) -> Result<()> {
        let operation = self
            .jobs
            .lock()
            .unwrap()
            .entry(identity(storage, id))
            .or_insert_with(|| JobBinding::new(String::new()))
            .operation
            .clone();
        // The cancelled query releases its own lock. If another operation took
        // over, it owns the observation; do not overwrite it or extend the wait.
        let Ok(_guard) = operation.try_lock_owned() else {
            return Ok(());
        };
        let current = Self::get(storage, principal, id).await?;
        if self
            .jobs
            .lock()
            .unwrap()
            .get(&identity(storage, id))
            .is_some_and(|job| job.dispatching)
        {
            return Ok(());
        }
        if current.upstream_settled
            && (current.status != TaskStatus::Succeeded
                || current.result_state == ResultState::Available)
        {
            return Ok(());
        }
        patch(
            storage,
            principal,
            id,
            TaskPatch {
                recovery_state: Some(TaskRecoveryState::Unknown),
                error_code: Some(Some("TASK_RECOVERY_TIMEOUT".into())),
                ..Default::default()
            },
        )
        .await
        .map(|_| ())
    }
    pub(super) fn monitor(
        self: &Arc<Self>,
        storage: Storage,
        principal: String,
        id: String,
    ) -> bool {
        self.schedule_monitor(storage, principal, id, false)
    }
    pub(super) fn monitor_changed(
        self: &Arc<Self>,
        storage: Storage,
        principal: String,
        id: String,
    ) -> bool {
        self.schedule_monitor(storage, principal, id, true)
    }
    fn schedule_monitor(
        self: &Arc<Self>,
        storage: Storage,
        principal: String,
        id: String,
        changed: bool,
    ) -> bool {
        if self.check_running().is_err() {
            return false;
        }
        let notification = {
            let mut jobs = self.jobs.lock().unwrap();
            let binding = jobs
                .entry(identity(&storage, &id))
                .or_insert_with(|| JobBinding::new(String::new()));
            binding.request_monitor(changed)
        };
        if let Some(notification) = notification {
            self.spawn_monitor(storage, principal, id, notification);
        }
        true
    }
    pub(super) fn spawn_monitor(
        self: &Arc<Self>,
        storage: Storage,
        principal: String,
        id: String,
        notification: Arc<tokio::sync::Notify>,
    ) {
        let runtime = self.clone();
        self.tracker.spawn(async move {
            runtime
                .follow(&storage, &principal, &id, notification)
                .await;
        });
    }
    async fn follow(
        self: &Arc<Self>,
        storage: &Storage,
        principal: &str,
        id: &str,
        notification: Arc<tokio::sync::Notify>,
    ) {
        let mut last_revision = None;
        let mut completed = None;
        loop {
            // Register before observation so a transition during an awaited
            // provider/storage call cannot disappear before the next wait.
            let notified = notification.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            let live = {
                let jobs = self.jobs.lock().unwrap();
                let Some(binding) = jobs.get(&identity(storage, id)) else {
                    return;
                };
                // A removed/recreated binding belongs to its own watcher.
                if !Arc::ptr_eq(&binding.changed, &notification) {
                    return;
                }
                !binding.id.is_empty()
            };
            let observed = self
                .reconcile_inner(
                    storage,
                    principal,
                    id,
                    execution::ReconcileMode::Follow,
                    Some(&notification),
                    completed.take(),
                )
                .await;
            if !self
                .jobs
                .lock()
                .unwrap()
                .get(&identity(storage, id))
                .is_some_and(|job| Arc::ptr_eq(&job.changed, &notification))
            {
                return;
            }
            let settled = observed.as_ref().is_ok_and(|task| task.upstream_settled);
            let stop = observed.as_ref().map_or(true, |task| {
                settled || task.recovery_state == TaskRecoveryState::Unknown
            });
            if stop {
                let again = {
                    let mut jobs = self.jobs.lock().unwrap();
                    jobs.get_mut(&identity(storage, id)).is_some_and(|job| {
                        if !Arc::ptr_eq(&job.changed, &notification) {
                            return false;
                        }
                        let again = !settled && job.watch_requested && self.check_running().is_ok();
                        job.watch_requested = false;
                        if !again {
                            job.watching = false;
                        }
                        again
                    })
                };
                if again {
                    continue;
                }
                return;
            }
            let running = observed.as_ref().ok().filter(|task| {
                live && task.status == TaskStatus::Running
                    && task.recovery_state == TaskRecoveryState::Normal
                    && task.cancel_requested_at.is_none()
                    && task.error_code.is_none()
            });
            // Native queue transitions signal the watcher directly. Keep a
            // bounded fallback for a lost signal without polling every ticket.
            let stable_queue = observed.as_ref().is_ok_and(|task| {
                live && task.provider == "native" && task.status == TaskStatus::Queued
                    && task.cancel_requested_at.is_none() && task.error_code.is_none()
                    && task.recovery_state == TaskRecoveryState::Normal
                    && last_revision == Some(task.revision)
            });
            let delay = if stable_queue || running.is_some_and(|task| last_revision == Some(task.revision)) {
                STABLE_FOLLOW_INTERVAL
            } else {
                FOLLOW_INTERVAL
            };
            let remote = running.and_then(|task| {
                let providers::ProviderRoute::Image(family) = task.kind.into() else {
                    return None;
                };
                Some((self.recovered_remote_job(task)?.to_owned(), family))
            });
            last_revision = observed.as_ref().ok().map(|task| task.revision);
            drop(observed);
            let next_poll = tokio::time::Instant::now() + delay;
            // A completion wait never owns the task operation lock. Local
            // cancellation/recovery can run while the peer holds the request.
            let wake = async {
                if let Some((job, family)) = remote {
                    match self.images.wait_remote_completion(&job, principal, family).await {
                        Some(Completion::Receipt(receipt)) => return Some(receipt),
                        Some(Completion::Signalled) => return None,
                        None => {}
                    }
                }
                tokio::time::sleep_until(next_poll).await;
                None
            };
            completed = tokio::select! {
                biased;
                _=self.shutdown.cancelled()=>{
                    let _=patch(storage,principal,id,TaskPatch { recovery_state: Some(TaskRecoveryState::Unknown), error_code: Some(Some("TASK_RUNTIME_INTERRUPTED".into())), ..Default::default() }).await;
                    if let Some(job)=self.jobs.lock().unwrap().get_mut(&identity(storage,id))
                        && Arc::ptr_eq(&job.changed, &notification) {job.watching=false;}
                    return;
                },
                _=notified=>None,
                receipt=wake=>receipt,
            };
        }
    }
    pub(super) async fn recover_provider(
        self: &Arc<Self>,
        storage: &Storage,
        principal: &str,
        task: &TaskRecord,
        cancellation: &mut RecoveryState,
    ) -> Result<crate::execution::Observation> {
        if task.provider == "native" && task.kind != TaskKind::Batch {
            if matches!(providers::ProviderRoute::from(task.kind), providers::ProviderRoute::Image(_))
                && self.images.is_remote()
            {
                // Remote image jobs also say "native". A missing remote receipt
                // must never fall through to the local filesystem or PID probe.
                let id = self.recovered_remote_job(task).ok_or_else(|| {
                    ApiError::new(409, "REMOTE_REQUEST_UNKNOWN", "尚未取得远程任务回执")
                })?;
                return self.query_provider(task.kind, id, principal).await;
            }
            // A live child whose termination is unconfirmed is not a restart.
            // Preserve its authoritative unsettled observation before recovery.
            let gateway = task.upstream_id.as_deref().or_else(|| {
                task.checkpoint
                    .as_ref()
                    .and_then(|value| value["gatewayJobId"].as_str())
            });
            if let Some(id) = gateway {
                match self.query_provider(task.kind, id, principal).await {
                    Ok(observation) => return Ok(observation),
                    Err(error) if matches!(error.code.as_str(), "JOB_NOT_FOUND" | "JOB_LOST") => {}
                    Err(error) => return Err(error),
                }
            }
            if self.local_image(task) && task.submission_intent_at.is_none() {
                return self.check_queued_image(storage, task).await;
            }
            let observation = self
                .provider
                .recover_task(
                    crate::generation::RecoveryTask::from(task),
                    &mut cancellation.single,
                )
                .await?;
            if observation.error_code.as_deref() != Some("NATIVE_RESTART_INTERRUPTED") {
                return Ok(observation);
            }
            if self.local_image(task) {
                return self.native_interrupted(storage, task, observation).await;
            }
            if !task.kind.is_manga() {
                return Ok(observation);
            }
        }
        if task.kind.is_manga() {
            return manga::recover(storage, principal, task).await;
        }
        if task.kind != TaskKind::Batch {
            return self
                .provider
                .recover_task(
                    crate::generation::RecoveryTask::from(task),
                    &mut cancellation.single,
                )
                .await;
        }
        let id = &task.task_id;
        let hooks = Arc::new(hooks::Hooks {
            runtime: Arc::downgrade(self),
            storage: storage.clone(),
            principal: principal.into(),
            id: id.into(),
        });
        self.video
            .recover_batch(task, hooks, &mut cancellation.batch)
            .await
    }
}
fn recovery_closed() -> ApiError {
    ApiError::new(503, "TASK_RUNTIME_CLOSED", "Task runtime is draining")
}
fn recovery_timeout() -> ApiError {
    ApiError::new(
        504,
        "TASK_RECOVERY_TIMEOUT",
        "Task recovery observation timed out; retry the original task",
    )
}

#[cfg(test)]
mod restart_tests {
    use super::*;
    use crate::{generation::{Config, native::Settings}, upstream::LocalUpstream};
    use std::{fs, path::Path};

    const OWNER: &str = "owner";
    const JOB: &str = "0123456789abcdef0123456789abcdef";

    fn runtime(root: &Path, policy: &str) -> Arc<TaskRuntime> {
        configured(root, |s| s.adapter_memory_policy = policy.into())
    }

    fn configured(root: &Path, configure: impl FnOnce(&mut Settings)) -> Arc<TaskRuntime> {
        let config = Config {
            legacy_sd_host: "http://127.0.0.1:7860".into(),
            comfy_host: "http://127.0.0.1:8188".into(),
            ai_workspace_root: root.join("ai"),
            runtime_root: root.join("runtime"),
        };
        fs::create_dir_all(&config.runtime_root).unwrap();
        let mut settings = Settings::discovered(&config.ai_workspace_root).0;
        configure(&mut settings);
        fs::write(config.runtime_root.join("config.json"), json!({"inference":settings}).to_string()).unwrap();
        let cancel = CancellationToken::new();
        let transport = LocalUpstream::new();
        let images = Arc::new(crate::images::ImageService::new(config.clone(), transport.clone(), cancel.clone()).unwrap());
        let native = images.native_bootstrap();
        let provider = Arc::new(GenerationService::new(config.clone(), transport.clone(), cancel.clone(), native.clone()).unwrap());
        let video = Arc::new(crate::video::VideoService::new(config, transport, cancel.clone(), native).unwrap());
        Arc::new(TaskRuntime::new(provider, images, video, cancel).unwrap())
    }

    fn legacy(runtime: &TaskRuntime, storage: &Storage, key: &str) -> TaskRecord {
        let input = json!({"inferenceEngine":"native","family":"anima","modelId":"anima","seed":42,
            "prompt":"test","sampler":"euler","scheduler":"simple","width":512,"height":512});
        serde_json::from_value(json!({
            "taskId": key, "workspaceId":storage.workspace_id(), "principalId":OWNER, "requestKey": key,
            "requestFingerprint":runtime.fingerprint.hash(&input), "kind":"anima","provider":"native",
            "providerFingerprint":runtime.binding_for(TaskKind::Anima), "status":"queued","recoveryState":"normal",
            "revision":0,"runtimeEpoch":storage.runtime_epoch(),"createdAt":now(),"updatedAt":now(),
            "executionDeadline":now()+100000,"upstreamSettled":false,"input":input,"inputMediaRefs":[],
            "resultState":"none","resultRefs":[],"deliveryState":"unseen",
            "metadata":{"context":{},"nativeGpuQueueEpoch":storage.runtime_epoch()},
            "checkpoint":{"gatewayJobId":JOB,"provider":"native","effectiveInput":input}
        })).unwrap()
    }

    async fn accept(storage: &Storage, record: TaskRecord) -> Result<Value> {
        storage.task(TaskCommand::Accept{record:Box::new(record),retry_of:None}, OWNER).await
    }

    #[tokio::test]
    async fn queued_unsubmitted_image_survives_startup() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("workspace");
        let before = Storage::open(path.clone(), "restart-test".into(), true).await.unwrap();
        let service = runtime(dir.path(), "offload");
        accept(&before, legacy(&service, &before, "queued")).await.unwrap();
        before.close().await.unwrap();
        let storage = Storage::open(path, "restart-test".into(), false).await.unwrap();
        service.ensure_recovered(&storage, OWNER).await.unwrap();
        let task = TaskRuntime::get(&storage, OWNER, "queued").await.unwrap();
        assert_eq!(task.error_code.as_deref(), Some("TASK_AWAITING_RESUME"));
        assert_eq!(task.status, TaskStatus::Queued);
        assert_eq!(task.recovery_state, TaskRecoveryState::Interrupted);
        assert!(!task.upstream_settled && task.submission_intent_at.is_none());
        assert!(!service.owns(&storage, "queued"));
        assert_eq!(task.request_key, "queued");
        // Even callers that both read the interrupted revision get just one
        // durable dispatch claim, independently of the in-process mutex.
        let claim = || storage.task(TaskCommand::ResumeNative {
            task_id: task.task_id.clone(), expected_revision: task.revision,
        }, OWNER);
        let (first, second) = tokio::join!(claim(), claim());
        assert_ne!(first.is_ok(), second.is_ok());
        assert_eq!(first.err().or(second.err()).unwrap().code, "REVISION_CONFLICT");
        service.close().await;
        storage.close().await.unwrap();
    }

    #[tokio::test]
    async fn policy_change_can_collect_matching_legacy_result() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("workspace");
        let before = Storage::open(path.clone(), "restart-test".into(), true).await.unwrap();
        let old = runtime(dir.path(), "offload");
        let mut task = legacy(&old, &before, "submitted");
        task.submission_intent_at = Some(now());
        task.submission_observed_at = Some(now());
        task.upstream_id = Some(JOB.into());
        task.status = TaskStatus::Running;
        accept(&before, task).await.unwrap();
        old.close().await;
        before.close().await.unwrap();
        let storage = Storage::open(path, "restart-test".into(), false).await.unwrap();
        let service = runtime(dir.path(), "resident");
        let output = dir.path().join(format!("runtime/outputs/anima/native-{JOB}.png"));
        fs::create_dir_all(output.parent().unwrap()).unwrap();
        image::RgbImage::new(128,128).save(&output).unwrap();
        let stage = |owner: &str| fs::write(output.with_extension("json"),json!({"id":JOB,"owner":owner,
            "bytes":fs::metadata(&output).unwrap().len(),"metadata":{"id":JOB,"modelId":"anima"},
            "input":{"family":"anima"}}).to_string()).unwrap();
        stage("other");
        assert_eq!(accept(&storage, legacy(&service, &storage, "new")).await.unwrap_err().code,"TASK_PROVIDER_BUSY");
        service.ensure_recovered(&storage, OWNER).await.unwrap();
        let foreign = TaskRuntime::get(&storage, OWNER, "submitted").await.unwrap();
        assert_eq!(foreign.recovery_state, TaskRecoveryState::Unknown);
        assert!(!foreign.upstream_settled && output.exists());
        stage(OWNER);
        service.reconcile(&storage, OWNER, "submitted").await.unwrap();
        let task = TaskRuntime::get(&storage, OWNER, "submitted").await.unwrap();
        assert_eq!(task.error_code, None);
        assert_eq!(task.status, TaskStatus::Succeeded);
        assert!(task.upstream_settled);
        assert_eq!(task.result_refs.len(), 1);
        assert!(storage.media(&task.result_refs[0].alias).await.is_ok());
        assert_eq!(accept(&storage, legacy(&service, &storage, "new")).await.unwrap()["created"],true);
        service.close().await;
        storage.close().await.unwrap();
    }

    #[tokio::test]
    async fn manual_resume_restores_the_original_and_runs_once_on_cpu() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("workspace");
        let name = "aics_anima_input_0123456789abcdef.png";
        let file = dir.path().join("ai/inference/input").join(name);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        image::RgbImage::new(128, 128).save(&file).unwrap();
        let original = fs::read(&file).unwrap();
        let paused = dir.path().join("runtime/state/native-gpu-queue.json");
        fs::create_dir_all(paused.parent().unwrap()).unwrap();
        fs::write(&paused, "true").unwrap();
        let before = Storage::open(path.clone(), "restart-test".into(), true).await.unwrap();
        let old = runtime(dir.path(), "offload");
        let request = json!({"kind":"manga","requestKey":"once","input":{"operation":"lite","initImage":name}});
        let receipt = old.submit(before.clone(), OWNER.into(), request.clone()).await.unwrap();
        let id = receipt["taskId"].as_str().unwrap();
        let queued = wait_for(&before, id, |t| t.checkpoint.is_some()).await;
        assert!(queued.submission_intent_at.is_none());
        assert_eq!(queued.input_media_refs.len(), 1);
        assert_eq!(old.images.get_status("manga-screen").await.unwrap()["pending"], 1);
        assert!(queued.metadata.contains_key("nativeTaskProof"));
        // Close the ledger before shutting down the paused worker, preserving
        // exactly the durable state that an abrupt exit would have left.
        before.close().await.unwrap();
        old.shutdown.cancel();
        old.close().await;
        fs::write(&file, b"stale working copy").unwrap();
        fs::write(&paused, "false").unwrap();
        let storage = Storage::open(path, "restart-test".into(), false).await.unwrap();
        let service = runtime(dir.path(), "offload");
        service.ensure_recovered(&storage, OWNER).await.unwrap();
        let task = TaskRuntime::get(&storage, OWNER, id).await.unwrap();
        assert!(task.awaiting_native_resume(), "{:?}", task.error_code);
        assert_eq!(service.images.get_status("manga-screen").await.unwrap()["pending"], 0);
        assert_eq!(fs::read(&file).unwrap(), b"stale working copy");
        // The task center consumes HTTP projections, not the raw ledger.
        // A paused task has no owner; that does not mean its state is unknown.
        let (client, endpoint, server) = task_center(dir.path(), &service, &storage).await;
        let get = |suffix: &str| client.get(format!("{endpoint}{suffix}")).send();
        for suffix in [
            "?scope=overview&summary=true".into(),
            "?scope=attention&summary=true".into(),
            format!("/{id}?summary=true"),
            format!("/{id}"),
        ] {
            let body: Value = get(&suffix).await.unwrap().error_for_status().unwrap().json().await.unwrap();
            let result = &body["result"];
            let row = if suffix.starts_with('?') { &result["items"][0] } else { result };
            assert_eq!(row["taskId"], id);
            assert_eq!(row["recoveryState"], "interrupted", "{suffix}");
            assert_eq!(row["errorCode"], "TASK_AWAITING_RESUME");
            assert_eq!(row["revision"], task.revision);
        }
        assert_eq!(service.images.get_status("manga-screen").await.unwrap()["pending"], 0);
        let resume = || client.post(format!("{endpoint}/{id}/resume")).json(&json!({})).send();
        let (first, second) = tokio::join!(resume(), resume());
        let statuses = [first.unwrap().status(), second.unwrap().status()];
        assert!(statuses.iter().any(|s| s.is_success()), "{statuses:?}");
        assert!(statuses.iter().all(|s| s.is_success() || *s == reqwest::StatusCode::CONFLICT));
        server.abort();
        let done = wait_for(&storage, id, |t| t.upstream_settled).await;
        assert_eq!(done.status, TaskStatus::Succeeded, "{:?}", done.error_code);
        assert!(done.submission_intent_at.is_some());
        assert_eq!(done.request_key, "once");
        assert_eq!(done.input, queued.input);
        assert_eq!(done.result_refs.len(), 1);
        assert_eq!(fs::read(file).unwrap(), original);
        let media = storage.media(&done.result_refs[0].alias).await.unwrap();
        let png = image::load_from_memory(&fs::read(media.path).unwrap()).unwrap();
        // Lite adds round_ties_even(60 * 128 / 1024) = 8px on each side.
        assert_eq!((png.width(), png.height()), (144, 144));
        assert_eq!(service.submit(storage.clone(), OWNER.into(), request.clone()).await.unwrap()["taskId"], id);
        assert_eq!(service.resume(storage.clone(), OWNER.into(), id.into()).await.unwrap_err().code, "TASK_RESUME_UNSAFE");
        let mut control = request;
        control["requestKey"] = "fresh-control".into();
        let fresh = service.submit(storage.clone(), OWNER.into(), control).await.unwrap();
        let rendered = wait_for(&storage, fresh["taskId"].as_str().unwrap(), |t| t.upstream_settled).await;
        assert_eq!(rendered.status, TaskStatus::Succeeded);
        assert_eq!(rendered.result_refs[0].sha256, done.result_refs[0].sha256);
        service.shutdown.cancel();
        service.close().await;
        storage.close().await.unwrap();
    }

    #[tokio::test]
    async fn event_hints_are_per_reader_task_and_workspace_epoch() {
        use futures_util::FutureExt;

        let dir = tempfile::tempdir().unwrap();
        let service = runtime(dir.path(), "offload");
        let path = dir.path().join("workspace");
        let old = Storage::open(path.clone(), "events".into(), true).await.unwrap();
        let mut retired = service.subscribe_events(&old, "same-id");
        old.close().await.unwrap();
        let storage = Storage::open(path, "events".into(), false).await.unwrap();
        assert_ne!(old.runtime_epoch(), storage.runtime_epoch());
        let mut slow = service.subscribe_events(&storage, "same-id");
        let mut fast = service.subscribe_events(&storage, "same-id");
        let mut other = service.subscribe_events(&storage, "other-id");
        for _ in 0..320 {
            service.notify_task_event(&storage, "same-id");
        }
        assert_eq!(fast.changed().now_or_never(), Some(true));
        assert!(fast.changed().now_or_never().is_none());
        // A new preview may arrive without a durable revision change.
        service.notify_task_event(&storage, "same-id");
        assert_eq!(fast.changed().now_or_never(), Some(true));
        assert_eq!(slow.changed().now_or_never(), Some(true));
        assert!(slow.changed().now_or_never().is_none());
        assert!(other.changed().now_or_never().is_none());
        assert!(retired.changed().now_or_never().is_none());
        drop((fast, slow, other, retired));
        assert!(service.events.lock().unwrap().is_empty());
        service.close().await;
        storage.close().await.unwrap();
    }

    async fn task_center(
        root: &Path,
        service: &Arc<TaskRuntime>,
        storage: &Storage,
    ) -> (reqwest::Client, String, tokio::task::JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let bind = listener.local_addr().unwrap();
        let origin = format!("http://{bind}");
        let host = Arc::new(crate::host::HostAuthority::new(Some(storage.clone()), None, None));
        let session = host.issue(storage.workspace_id(), storage.runtime_epoch(), OWNER, &origin, false).unwrap();
        let config = crate::config::Config {
            app_root: root.into(), runtime_root: root.join("runtime"), ai_workspace_root: root.join("ai"),
            sd_host: String::new(), comfy_host: String::new(), bind, token: String::new(),
            gateway_origin: origin.clone(), desktop_secret: None, source_profile_id: None,
            workspace_pointer: None, workspace_candidate: None, config_root: None,
            workspace_root: None, workspace_id: None, create_workspace: false,
        };
        let mut state = crate::AppState::new(Arc::new(config), host, service.shutdown.clone());
        state.tasks = Some(service.clone());
        let app = crate::router(state).into_make_service_with_connect_info::<std::net::SocketAddr>();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let mut headers = reqwest::header::HeaderMap::new();
        headers.insert("origin", origin.parse().unwrap());
        headers.insert("x-aics-workspace-session", session.token.parse().unwrap());
        let client = reqwest::Client::builder().no_proxy().default_headers(headers)
            .timeout(Duration::from_secs(10)).build().unwrap();
        (client, format!("{origin}/api/tasks/v1"), server)
    }

    async fn wait_for(storage: &Storage, id: &str, predicate: impl Fn(&TaskRecord) -> bool) -> TaskRecord {
        tokio::time::timeout(Duration::from_secs(15), async {
            loop {
                let task = TaskRuntime::get(storage, OWNER, id).await.unwrap();
                if predicate(&task) {
                    return task;
                }
                assert!(!task.upstream_settled, "unexpected settlement: {:?}", task.error_code);
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        }).await.unwrap()
    }

    #[tokio::test]
    async fn frozen_inputs_identity_and_cancellation_are_not_replayable() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("workspace");
        let before = Storage::open(path.clone(), "restart-test".into(), true).await.unwrap();
        let service = runtime(dir.path(), "offload");
        let mut missing = legacy(&service, &before, "missing");
        Arc::make_mut(&mut missing.input).insert("initImage".into(), "aics_anima_input_0123456789abcdef.png".into());
        Arc::make_mut(missing.checkpoint.as_mut().unwrap())["effectiveInput"] = json!(missing.input);
        accept(&before, missing).await.unwrap();
        let mut changed = legacy(&service, &before, "changed");
        changed.provider_fingerprint = "different-installation".into();
        accept(&before, changed).await.unwrap();
        let mut foreign = legacy(&service, &before, "foreign");
        Arc::make_mut(foreign.checkpoint.as_mut().unwrap())["remoteFamily"] = "anima".into();
        accept(&before, foreign).await.unwrap();
        accept(&before, legacy(&service, &before, "cancelled")).await.unwrap();
        before.task(TaskCommand::Cancel { request_key:"cancelled".into() }, OWNER).await.unwrap();
        before.close().await.unwrap();
        let storage = Storage::open(path, "restart-test".into(), false).await.unwrap();
        service.ensure_recovered(&storage, OWNER).await.unwrap();
        // Shutdown alone can write this code before recovery has checked the inputs.
        let mut unchecked = legacy(&service, &storage, "unchecked");
        unchecked.recovery_state = TaskRecoveryState::Interrupted;
        unchecked.error_code = Some("TASK_AWAITING_RESUME".into());
        accept(&storage, unchecked).await.unwrap();
        let (client, endpoint, server) = task_center(dir.path(), &service, &storage).await;
        let response: Value = client.get(format!("{endpoint}?scope=open&summary=true"))
            .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
        let rows = response["result"]["items"].as_array().unwrap();
        for id in ["missing", "changed", "foreign", "unchecked"] {
            let task = rows.iter().find(|row| row["taskId"] == id).unwrap();
            assert_eq!(task["recoveryState"], "unknown", "{id}");
            assert_eq!(task["executionAvailable"], false);
        }
        server.abort();
        for id in ["missing", "changed", "foreign", "cancelled"] {
            let task = TaskRuntime::get(&storage, OWNER, id).await.unwrap();
            assert!(!task.awaiting_native_resume());
            assert!(task.submission_intent_at.is_none());
            assert_eq!(service.resume(storage.clone(), OWNER.into(), id.into()).await.unwrap_err().code, "TASK_RESUME_UNSAFE");
        }
        assert_eq!(TaskRuntime::get(&storage, OWNER, "missing").await.unwrap().error_code.as_deref(), Some("TASK_RESUME_UNSAFE"));
        assert_eq!(TaskRuntime::get(&storage, OWNER, "changed").await.unwrap().error_code.as_deref(), Some("PROVIDER_IDENTITY_CHANGED"));
        assert_eq!(TaskRuntime::get(&storage, "other", "foreign").await.unwrap_err().code, "TASK_NOT_FOUND");
        assert_eq!(service.images.get_status("manga-screen").await.unwrap()["pending"], 0);
        service.close().await;
        storage.close().await.unwrap();
    }

    #[tokio::test]
    async fn lost_remote_receipt_never_falls_back_to_local_recovery() {
        let dir = tempfile::tempdir().unwrap();
        let storage = Storage::open(dir.path().join("workspace"), "restart-test".into(), true).await.unwrap();
        let endpoint = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let service = configured(dir.path(), |s| {
            s.engine = "remote".into();
            s.remote_key = "0".repeat(64);
            s.remote_url = format!("http://{}", endpoint.local_addr().unwrap());
        });
        let mut task = legacy(&service, &storage, "remote");
        task.metadata.remove("nativeGpuQueueEpoch");
        Arc::make_mut(task.checkpoint.as_mut().unwrap())["remoteFamily"] = "anima".into();
        task.submission_intent_at = Some(now());
        task.status = TaskStatus::Submitting;
        accept(&storage, task).await.unwrap();
        // Original remote endpoint goes offline after accepting the request.
        drop(endpoint);
        service.ensure_recovered(&storage, OWNER).await.unwrap();
        let task = TaskRuntime::get(&storage, OWNER, "remote").await.unwrap();
        assert!(!task.upstream_settled && task.recovery_state == TaskRecoveryState::Unknown);
        assert_eq!(service.resume(storage.clone(), OWNER.into(), "remote".into()).await.unwrap_err().code, "TASK_RESUME_UNSAFE");
        service.close().await;
        storage.close().await.unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn old_worker_holds_admission_until_exit_even_after_cancel() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("workspace");
        let before = Storage::open(path.clone(), "restart-test".into(), true).await.unwrap();
        let old = runtime(dir.path(), "offload");
        let mut worker = std::process::Command::new("sleep").arg("30").spawn().unwrap();
        let mut gateway = std::process::Command::new("true").spawn().unwrap();
        gateway.wait().unwrap();
        let mut task = legacy(&old, &before, "worker");
        let owner = old.native_proof(&task).unwrap();
        task.metadata.insert("nativeTaskProof".into(), json!(owner));
        task.metadata.insert("nativeWorker".into(), json!({
            "owner":owner,"job":JOB,"epoch":before.runtime_epoch(),
            "pid":worker.id(),"gatewayPid":gateway.id()
        }));
        task.submission_intent_at = Some(now());
        task.status = TaskStatus::Submitting;
        accept(&before, task).await.unwrap();
        accept(&before, legacy(&old, &before, "queued")).await.unwrap();
        old.close().await;
        before.close().await.unwrap();
        let storage = Storage::open(path, "restart-test".into(), false).await.unwrap();
        let service = runtime(dir.path(), "resident");
        service.ensure_recovered(&storage, OWNER).await.unwrap();
        let task = TaskRuntime::get(&storage, OWNER, "worker").await.unwrap();
        assert_eq!(task.error_code.as_deref(), Some("NATIVE_EXIT_UNCONFIRMED"));
        assert!(!task.upstream_settled);
        assert_eq!(service.reconcile(&storage, OWNER, "worker").await.unwrap()["revision"], task.revision);
        assert_eq!(service.resume(storage.clone(), OWNER.into(), "worker".into()).await.unwrap_err().code, "TASK_RESUME_UNSAFE");
        assert_eq!(TaskRuntime::get(&storage, OWNER, "queued").await.unwrap().error_code.as_deref(), Some("PROVIDER_IDENTITY_CHANGED"));
        service.cancel(storage.clone(), OWNER.into(), "worker".into()).await.unwrap();
        assert_eq!(accept(&storage, legacy(&service, &storage, "new")).await.unwrap_err().code, "TASK_PROVIDER_BUSY");
        worker.kill().unwrap();
        worker.wait().unwrap();
        let done = service.reconcile(&storage, OWNER, "worker").await.unwrap();
        assert_eq!(done["status"], "cancelled");
        assert_eq!(done["upstreamSettled"], true);
        assert_eq!(accept(&storage, legacy(&service, &storage, "new")).await.unwrap()["created"], true);
        service.shutdown.cancel();
        service.close().await;
        storage.close().await.unwrap();
    }
}
