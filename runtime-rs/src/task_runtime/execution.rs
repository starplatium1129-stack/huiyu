use super::*;
use crate::execution::Output;

#[derive(Clone, Copy, PartialEq)]
pub(super) enum ReconcileMode {
    Startup,
    Explicit,
    Follow,
}

impl TaskRuntime {
    pub(super) async fn dispatch(
        self: Arc<Self>,
        storage: Storage,
        principal: String,
        id: String,
        prepared: Preparation,
    ) {
        let execution = async {
            let current = Self::get(&storage, &principal, &id).await?;
            if current.cancel_requested_at.is_some()
                || current.submission_intent_at.is_some()
                || current.upstream_settled
            {
                return Ok(false);
            }
            drop(current);
            self.check_running()?;
            let hooks = Arc::new(hooks::Hooks {
                runtime: Arc::downgrade(&self),
                storage: storage.clone(),
                principal: principal.clone(),
                id: id.clone(),
            });
            let job = match prepared {
                Preparation::Generation(prepared) => {
                    self.provider
                        .clone()
                        .submit(prepared, principal.clone(), Some(hooks))
                        .await?
                }
                Preparation::Image(prepared) => {
                    self.images
                        .clone()
                        .submit(prepared, principal.clone(), Some(hooks))
                        .await?
                }
                Preparation::Video(prepared) => {
                    self.video
                        .clone()
                        .submit(prepared, principal.clone(), Some(hooks))
                        .await?
                }
                Preparation::Batch(prepared) => {
                    self.video
                        .clone()
                        .submit_batch(prepared, principal.clone(), Some(hooks))
                        .await?
                }
            };
            let job_id = text(&job, "id")?.to_owned();
            self.register_job(&storage, &id, job_id);
            Ok::<bool, ApiError>(true)
        }
        .await;
        if let Err(error) = &execution
            && let Ok(current) = Self::get(&storage, &principal, &id).await
            && !current.upstream_settled
        {
            let change = if current.submission_intent_at.is_some() {
                TaskPatch {
                    recovery_state: Some(TaskRecoveryState::Unknown),
                    error_code: Some(Some("SUBMISSION_UNCONFIRMED".into())),
                    ..Default::default()
                }
            } else if self.closed.load(Ordering::Acquire) || self.shutdown.is_cancelled() {
                TaskPatch {
                    recovery_state: Some(TaskRecoveryState::Interrupted),
                    error_code: Some(Some("TASK_AWAITING_RESUME".into())),
                    ..Default::default()
                }
            } else {
                TaskPatch {
                    status: Some(TaskStatus::Failed),
                    upstream_settled: Some(true),
                    error_code: Some(Some(if error.code.starts_with("TASK_DEPENDENCY_") {
                        error.code.clone()
                    } else {
                        "TASK_VALIDATION_FAILED".into()
                    })),
                    ..Default::default()
                }
            };
            let _ = patch(&storage, &principal, &id, change).await;
        }
        if let Ok(current) = Self::get(&storage, &principal, &id).await
            && current.upstream_settled
        {
            let key = identity(&storage, &id);
            self.jobs.lock().unwrap().remove(&key);
            let _ = self.settled.send(key);
        }
        let notification = {
            let mut jobs = self.jobs.lock().unwrap();
            jobs.get_mut(&identity(&storage, &id)).and_then(|job| {
                job.dispatching = false;
                // Readers must see the watcher reservation in the same lock
                // transition that releases the dispatcher, never an owner gap.
                if (job.watch_requested || matches!(execution, Ok(true)))
                    && self.check_running().is_ok()
                {
                    job.request_monitor(false)
                } else {
                    None
                }
            })
        };
        if let Some(notification) = notification {
            self.spawn_monitor(storage, principal, id, notification);
        }
    }
    pub async fn reconcile(
        self: &Arc<Self>,
        storage: &Storage,
        principal: &str,
        id: &str,
    ) -> Result<Value> {
        Ok(self
            .reconcile_inner(storage, principal, id, ReconcileMode::Explicit, None, None)
            .await?
            .into_value()?)
    }
    pub(super) async fn reconcile_inner(
        self: &Arc<Self>,
        storage: &Storage,
        principal: &str,
        id: &str,
        mode: ReconcileMode,
        notification: Option<&Arc<tokio::sync::Notify>>,
        completed: Option<Value>,
    ) -> Result<TaskRecord> {
        self.check_running()?;
        let observe_after = mode != ReconcileMode::Follow;
        // Only the internal watcher carries this already-authorized binding.
        // Reuse its lock without decoding the full task twice on every poll.
        let operation = if mode == ReconcileMode::Follow {
            notification.and_then(|notification| {
                self.jobs
                    .lock()
                    .unwrap()
                    .get(&identity(storage, id))
                    .filter(|job| Arc::ptr_eq(&job.changed, notification))
                    .map(|job| job.operation.clone())
            })
        } else {
            None
        };
        let operation = if let Some(operation) = operation {
            operation
        } else {
            // External/startup probes must authorize before creating a binding
            // or waiting on another principal's in-flight task operation.
            let task = Self::get(storage, principal, id).await?;
            let operation = {
                let mut jobs = self.jobs.lock().unwrap();
                // An old watcher must not allocate or observe a replacement.
                if let Some(notification) = notification
                    && !jobs
                        .get(&identity(storage, id))
                        .is_some_and(|job| Arc::ptr_eq(&job.changed, notification))
                {
                    return Ok(task);
                }
                jobs.entry(identity(storage, id))
                    .or_insert_with(|| JobBinding::new(String::new()))
                    .operation
                    .clone()
            };
            drop(task);
            operation
        };
        let mut cancellation = if mode == ReconcileMode::Explicit {
            match operation.try_lock_owned() {
                Ok(guard) => guard,
                Err(_) => return Self::get(storage, principal, id).await,
            }
        } else {
            tokio::select! {
                _ = self.shutdown.cancelled() => return Err(ApiError::new(503, "TASK_RUNTIME_CLOSED", "Task runtime unavailable")),
                guard = operation.lock_owned() => guard,
            }
        };
        let current = Self::get(storage, principal, id).await?;
        // Another operation may have retired the old binding while we awaited
        // its lock. Release that guard without touching the replacement.
        if let Some(notification) = notification
            && !self
                .jobs
                .lock()
                .unwrap()
                .get(&identity(storage, id))
                .is_some_and(|job| Arc::ptr_eq(&job.changed, notification))
        {
            return Ok(current);
        }
        // Input protection and initial submit belong to the actual dispatcher.
        // A read cannot relinquish that ownership or start a second dispatcher.
        if self
            .jobs
            .lock()
            .unwrap()
            .get(&identity(storage, id))
            .is_some_and(|job| job.dispatching)
        {
            return Ok(current);
        }
        if current.is_legacy_webui() {
            // A retired provider has no live job to reconcile, even if the installation changed.
            let task = if current.upstream_settled && current.status.terminal() {
                current
            } else {
                let retired = storage
                    .task(TaskCommand::RetireWebui { task_id: id.into() }, principal)
                    .await?;
                serde_json::from_value(retired)?
            };
            let key = identity(storage, id);
            self.jobs.lock().unwrap().remove(&key);
            let _ = self.settled.send(key);
            return Ok(task);
        }
        if current.upstream_settled
            && (current.status != TaskStatus::Succeeded
                || current.result_state == ResultState::Available
                || current.delivery_state == DeliveryState::Discarded)
        {
            // Explicit discard is terminal, not an invitation to fetch the output again.
            self.provider.release_native_result(&current).await;
            self.jobs.lock().unwrap().remove(&identity(storage, id));
            let known = current.recovery_state == TaskRecoveryState::Normal;
            return clear_settled_diagnostic(storage, principal, id, current, known).await;
        }
        if !self.can_observe(&current) {
            self.jobs.lock().unwrap().remove(&identity(storage, id));
            return patch(
                storage,
                principal,
                id,
                TaskPatch {
                    recovery_state: Some(TaskRecoveryState::Unknown),
                    error_code: Some(Some("PROVIDER_IDENTITY_CHANGED".into())),
                    ..Default::default()
                },
            )
            .await;
        }
        // Startup must publish a durable transition even if an explicit probe
        // attached ownership while we waited: a list may already show Unknown
        // at the old revision. Ordinary observer polls do not rewrite this state.
        if mode == ReconcileMode::Startup
            && !current.upstream_settled
            && current.recovery_state == TaskRecoveryState::Normal
        {
            patch(
                storage,
                principal,
                id,
                TaskPatch {
                    recovery_state: Some(TaskRecoveryState::Reconciling),
                    ..Default::default()
                },
            )
            .await?;
        }
        let job = self.job(storage, id).filter(|job| !job.is_empty());
        let mut recovered_single = job.is_none() && current.kind != TaskKind::Batch;
        let mut observed = if let Some(job) = &job {
            if current.cancel_requested_at.is_none()
                && self.recovered_remote_job(&current) == Some(job.as_str())
                && let (providers::ProviderRoute::Image(family), Some(receipt)) =
                    (current.kind.into(), completed)
            {
                self.images
                    .query_with_receipt(job, principal, family, Some(receipt))
                    .await
            } else {
                self.query_provider(current.kind, job, principal).await
            }
        } else {
            self.recover_provider(storage, principal, &current, &mut cancellation)
                .await
        };
        if job.is_some() && observed.as_ref().map_or(true, |o| o.unknown) {
            recovered_single = current.kind != TaskKind::Batch;
            observed = self
                .recover_provider(storage, principal, &current, &mut cancellation)
                .await;
        }
        // A remote request may not have arrived yet. Its scoped cancellation
        // records the original identity before a delayed submission can start.
        if current.cancel_requested_at.is_some()
            && observed.as_ref().is_err_and(|error| error.code == "REMOTE_REQUEST_UNKNOWN")
            && let Some(remote) = self.recovered_remote_job(&current)
        {
            let _ = self.cancel_provider(current.kind, remote, principal).await;
            observed = self.query_provider(current.kind, remote, principal).await;
        }
        let mut observation = match observed {
            Ok(observation) => observation,
            Err(_) => {
                return patch(
                    storage,
                    principal,
                    id,
                    TaskPatch {
                        recovery_state: Some(TaskRecoveryState::Unknown),
                        error_code: Some(Some("TASK_RECONCILE_REQUIRED".into())),
                        ..Default::default()
                    },
                )
                .await;
            }
        };
        if current.cancel_requested_at.is_some() && !observation.settled {
            let recovered_remote = self.recovered_remote_job(&current);
            if let Some(job) = job.as_deref().or(recovered_remote) {
                let _ = self.cancel_provider(current.kind, job, principal).await;
            }
        }
        drop(current);
        let has_outputs = !observation.outputs.is_empty();
        let mut recovered_files = Vec::new();
        // A provider query can retry a failed collection hook and commit the
        // result. Consult durable state again before rereading its output.
        if has_outputs
            && observation.settled
            && !observation.unknown
            && observation.status == "succeeded"
            && Self::get(storage, principal, id).await?.result_state != ResultState::Available
        {
            // Only this single-task recovery owns these downloads. Live jobs
            // retain their outputs, and batch shots still need theirs for
            // tail-frame extraction and stitching.
            if recovered_single
                && observation.settled
                && !observation.unknown
                && observation.status == "succeeded"
            {
                recovered_files = observation
                    .outputs
                    .iter()
                    .filter_map(|output| match output {
                        Output::File { path, .. } => Some(path.clone()),
                        Output::Bytes { .. } => None,
                    })
                    .collect();
            }
            hooks::collect(storage, principal, id, observation.outputs).await?;
        }
        let latest = Self::get(storage, principal, id).await?;
        if latest.result_state == ResultState::Available {
            // Commit and read-back must both succeed before releasing the
            // exact source paths. Cleanup failure cannot undo durable success.
            for path in recovered_files {
                let _ = tokio::fs::remove_file(path).await;
            }
            self.provider.release_native_result(&latest).await;
        }
        if latest.upstream_settled
            && (latest.status != TaskStatus::Succeeded
                || latest.result_state == ResultState::Available)
        {
            self.jobs.lock().unwrap().remove(&identity(storage, id));
            let known =
                observation.settled && !observation.unknown && observation.status == "succeeded";
            return clear_settled_diagnostic(storage, principal, id, latest, known).await;
        }
        if observation.settled
            && !observation.unknown
            && observation.status == "succeeded"
            && latest.result_state == ResultState::Available
            && latest.cancel_requested_at.is_none()
        {
            observation.metadata["resultCollectionError"] = Value::Null;
            observation.error_code = None;
        }
        let observed_status: TaskStatus = serde_json::from_value(json!(observation.status))?;
        let status = if latest.cancel_requested_at.is_some() && observation.settled {
            TaskStatus::Cancelled
        } else {
            observed_status
        };
        let update = TaskPatch {
            status: Some(status),
            upstream_settled: Some(observation.settled),
            recovery_state: Some(if observation.unknown {
                TaskRecoveryState::Unknown
            } else if observation.error_code.as_deref() == Some("TASK_AWAITING_RESUME") {
                TaskRecoveryState::Interrupted
            } else {
                TaskRecoveryState::Normal
            }),
            error_code: Some(observation.error_code),
            metadata: Some(serde_json::from_value(observation.metadata)?),
            result_state: (observed_status == TaskStatus::Succeeded
                && !has_outputs
                && latest.result_state != ResultState::Available)
                .then_some(ResultState::Unavailable),
            ..Default::default()
        };
        // Reuse the post-observation read for the first CAS. A concurrent write
        // still fails that CAS and refreshes the revision before retrying.
        let watch = !observation.settled
            && observe_after
            && !observation.unknown
            && latest.submission_intent_at.is_some();
        // Startup lists are already visible: claim observation before publishing
        // Normal. follow waits on this guard and cannot overtake the patch.
        if watch
            && mode == ReconcileMode::Startup
            && !self.monitor(storage.clone(), principal.into(), id.into())
        {
            return Err(ApiError::new(
                503,
                "TASK_RUNTIME_CLOSED",
                "Task runtime is draining",
            ));
        }
        let task = patch_at(storage, principal, id, latest.revision, update).await?;
        if observation.settled {
            self.jobs.lock().unwrap().remove(&identity(storage, id));
        } else if watch && mode == ReconcileMode::Explicit {
            self.monitor(storage.clone(), principal.into(), id.into());
        }
        self.notify_task_event(storage, principal, id);
        Ok(task)
    }
}

async fn clear_settled_diagnostic(
    storage: &Storage,
    principal: &str,
    id: &str,
    task: TaskRecord,
    known: bool,
) -> Result<TaskRecord> {
    if task.cancelled_before_submission() && task.recovery_state != TaskRecoveryState::Normal {
        return patch(
            storage,
            principal,
            id,
            TaskPatch {
                recovery_state: Some(TaskRecoveryState::Normal),
                ..Default::default()
            },
        )
        .await;
    }
    if known
        && task.status == TaskStatus::Succeeded
        && task.result_state == ResultState::Available
        && task.cancel_requested_at.is_none()
        && (task
            .metadata
            .get("resultCollectionError")
            .is_some_and(|value| !value.is_null())
            || task.error_code.as_deref() == Some("RESULT_COLLECTION_PENDING"))
    {
        return patch(
            storage,
            principal,
            id,
            TaskPatch {
                metadata: Some(serde_json::from_value(
                    json!({"resultCollectionError":null}),
                )?),
                error_code: (task.error_code.as_deref() == Some("RESULT_COLLECTION_PENDING"))
                    .then_some(None),
                ..Default::default()
            },
        )
        .await;
    }
    Ok(task)
}
