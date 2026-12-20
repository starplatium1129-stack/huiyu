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
    async fn recovery_interrupted(&self, storage: &Storage, principal: &str, id: &str) -> Result<()> {
        let operation = self
            .jobs
            .lock()
            .unwrap()
            .entry(identity(storage, id))
            .or_insert_with(|| JobBinding::new(String::new()))
            .operation
            .clone();
        // Do not race a reconcile/cancel operation. If it currently owns the
        // operation lock, it is the authority that will publish the next state.
        let Ok(_guard) = operation.try_lock_owned() else {
            return Ok(());
        };
        let current = Self::get(storage, principal, id).await?;
        let dispatching = self
            .jobs
            .lock()
            .unwrap()
            .get(&identity(storage, id))
            .is_some_and(|job| job.dispatching);
        // A shutdown observation cannot downgrade a durable terminal state, and
        // it must not compete with a dispatcher that may still report a receipt.
        if !should_mark_shutdown_recovery(current.upstream_settled, current.status, dispatching) {
            return Ok(());
        }
        // Use one CAS attempt instead of patch(), whose generic retry loop
        // refreshes the revision and could apply Unknown after a concurrent
        // terminal write. A conflict means the newer owner won the race.
        match storage
            .patch_task(
                id,
                current.revision,
                TaskPatch {
                    recovery_state: Some(TaskRecoveryState::Unknown),
                    error_code: Some(Some("TASK_RUNTIME_INTERRUPTED".into())),
                    ..Default::default()
                },
                principal,
            )
            .await
        {
            Err(error) if error.code == "REVISION_CONFLICT" => Ok(()),
            Ok(_) => Ok(()),
            Err(error) => Err(error),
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
                    // Shutdown is not evidence that the provider settled. Re-check
                    // under the per-task operation lock so a concurrent reconcile or
                    // dispatcher can publish its terminal result without being
                    // overwritten by this observer's Unknown marker.
                    let _ = self.recovery_interrupted(storage, principal, id).await;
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
fn should_mark_shutdown_recovery(
    upstream_settled: bool,
    status: TaskStatus,
    dispatching: bool,
) -> bool {
    !upstream_settled && !status.terminal() && !dispatching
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
mod tests {
    use super::*;

    #[test]
    fn shutdown_recovery_does_not_downgrade_settled_or_dispatching_tasks() {
        assert!(should_mark_shutdown_recovery(
            false,
            TaskStatus::Running,
            false,
        ));
        assert!(!should_mark_shutdown_recovery(
            true,
            TaskStatus::Succeeded,
            false,
        ));
        assert!(!should_mark_shutdown_recovery(
            false,
            TaskStatus::Succeeded,
            false,
        ));
        assert!(!should_mark_shutdown_recovery(
            false,
            TaskStatus::Running,
            true,
        ));
    }
}
