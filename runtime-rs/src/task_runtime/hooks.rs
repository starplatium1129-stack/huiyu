use super::*;
use crate::execution::{ExecutionHooks, Output};
use futures_util::future::BoxFuture;
use std::sync::Weak;

pub(super) struct Hooks {
    pub runtime: Weak<TaskRuntime>,
    pub storage: Storage,
    pub principal: String,
    pub id: String,
}
impl ExecutionHooks for Hooks {
    fn ready_to_queue(&self) -> BoxFuture<'_, Result<huiyu_core::scheduling::TaskPriority>> {
        Box::pin(async move {
            let runtime = self.runtime.upgrade().ok_or_else(|| {
                ApiError::new(503, "TASK_RUNTIME_CLOSED", "任务调度已停止")
            })?;
            let task = TaskRuntime::get(&self.storage, &self.principal, &self.id).await?;
            if task.cancel_requested_at.is_some()
                || task.upstream_settled
                || !dependencies::wait(&runtime, &self.storage, &self.principal, &task).await?
            {
                return Err(ApiError::new(499, "CANCELLED", "排队任务已取消"));
            }
            Ok(task.priority())
        })
    }
    fn observation_changed(&self) {
        if let Some(runtime) = self.runtime.upgrade() {
            runtime.notify_task_event(&self.storage, &self.principal, &self.id);
            runtime.monitor_changed(
                self.storage.clone(),
                self.principal.clone(),
                self.id.clone(),
            );
        }
    }
    fn progress_changed(&self) {
        if let Some(runtime) = self.runtime.upgrade() {
            runtime.notify_task_event(&self.storage, &self.principal, &self.id);
        }
    }
    fn checkpoint(&self, value: Value) -> BoxFuture<'_, Result<()>> {
        Box::pin(async move {
            let job = value["gatewayJobId"].as_str().map(str::to_owned);
            let input = value["effectiveInput"].as_object().cloned();
            let revision = revision(&self.storage, &self.principal, &self.id).await?;
            let change = TaskPatch {
                checkpoint: Some(Some(Arc::new(value))),
                input: input.map(Arc::new),
                ..Default::default()
            };
            let task = patch_at(&self.storage, &self.principal, &self.id, revision, change).await?;
            if task.cancel_requested_at.is_some() && task.submission_intent_at.is_none() {
                return Err(ApiError::new(499, "CANCELLED", "排队任务已取消"));
            }
            if let Some(runtime) = self.runtime.upgrade() {
                if let Some(job) = job {
                    runtime.register_job(&self.storage, &self.id, job);
                }
                // Recovery can save the same checkpoint on every probe. A no-op
                // CAS retains its revision; a concurrent durable change also
                // merits observation rather than losing its signal on a retry.
                if task.revision != revision {
                    runtime.monitor_changed(
                        self.storage.clone(),
                        self.principal.clone(),
                        self.id.clone(),
                    );
                }
            }
            Ok(())
        })
    }
    fn submitting(&self, provider: String) -> BoxFuture<'_, Result<()>> {
        Box::pin(async move {
            let runtime = self.runtime.upgrade().ok_or_else(|| {
                ApiError::new(503, "TASK_RUNTIME_CLOSED", "Task runtime unavailable")
            })?;
            runtime.check_running()?;
            let current = TaskRuntime::get(&self.storage, &self.principal, &self.id).await?;
            if current.cancel_requested_at.is_some() {
                return Err(ApiError::new(499, "CANCELLED", "Task was cancelled"));
            }
            patch(
                &self.storage,
                &self.principal,
                &self.id,
                TaskPatch {
                    status: Some(TaskStatus::Submitting),
                    recovery_state: Some(TaskRecoveryState::Normal),
                    error_code: Some(None),
                    submission_intent_at: Some(Some(now())),
                    provider: Some(provider),
                    provider_fingerprint: Some(runtime.binding_for(current.kind)),
                    metadata: current.metadata.contains_key("nativeGpuQueueEpoch").then(||
                        serde_json::Map::from_iter([("nativeGpuQueueEpoch".into(), json!(self.storage.runtime_epoch()))])),
                    ..Default::default()
                },
            )
            .await?;
            runtime.monitor_changed(
                self.storage.clone(),
                self.principal.clone(),
                self.id.clone(),
            );
            Ok(())
        })
    }
    fn observed(&self, id: String, metadata: Value) -> BoxFuture<'_, Result<()>> {
        Box::pin(async move {
            patch(
                &self.storage,
                &self.principal,
                &self.id,
                TaskPatch {
                    upstream_id: Some(Some(id)),
                    submission_observed_at: Some(Some(now())),
                    status: Some(TaskStatus::Running),
                    metadata: Some(serde_json::from_value(metadata)?),
                    ..Default::default()
                },
            )
            .await?;
            if let Some(runtime) = self.runtime.upgrade() {
                runtime.monitor_changed(
                    self.storage.clone(),
                    self.principal.clone(),
                    self.id.clone(),
                );
            }
            Ok(())
        })
    }
    fn native_worker(&self, id: String, pid: u32) -> BoxFuture<'_, Result<()>> {
        Box::pin(async move {
            let task = TaskRuntime::get(&self.storage, &self.principal, &self.id).await?;
            if !matches!(providers::ProviderRoute::from(task.kind), providers::ProviderRoute::Image(_)) {
                return Ok(());
            }
            if task.submission_intent_at.is_none() || task.upstream_settled
                || task.cancel_requested_at.is_some()
                || task.native_queue_epoch() != Some(self.storage.runtime_epoch())
                || native_recovery::gateway(&task) != Some(id.as_str())
            {
                return Err(ApiError::new(409, "TASK_RESUME_UNSAFE", "无法核对本机任务的进程归属"));
            }
            if let Some(owner) = task.metadata.get("nativeTaskProof") {
                self.execution_metadata(json!({"nativeWorker":{
                    "owner":owner,"job":id,"epoch":task.native_queue_epoch(),
                    "pid":pid,"gatewayPid":std::process::id(),"boot":native_recovery::boot_marker(),
                }})).await?;
            }
            Ok(())
        })
    }
    fn execution_metadata(&self, value: Value) -> BoxFuture<'_, Result<()>> {
        Box::pin(async move {
            patch(&self.storage, &self.principal, &self.id, TaskPatch {
                metadata: Some(serde_json::from_value(value)?), ..Default::default()
            }).await?;
            Ok(())
        })
    }
    fn collect(&self, outputs: Vec<Output>) -> BoxFuture<'_, Result<()>> {
        Box::pin(async move {
            collect(&self.storage, &self.principal, &self.id, outputs).await?;
            self.observation_changed();
            Ok(())
        })
    }
    fn stores_result_media(&self) -> bool {
        true
    }
    fn collect_indexed(&self, outputs: Vec<(usize, Output)>) -> BoxFuture<'_, Result<()>> {
        Box::pin(async move {
            for (index, output) in outputs {
                media::persist(
                    &self.storage,
                    &self.principal,
                    &self.id,
                    media::Target::Result(index),
                    output,
                )
                .await?;
            }
            Ok(())
        })
    }
    fn protect_input(&self, name: String, input: Output) -> BoxFuture<'_, Result<()>> {
        Box::pin(async move {
            if !input.mime().starts_with("image/")
                && crate::video::driver_mime(&name) != Some(input.mime())
            {
                return Err(ApiError::new(
                    409,
                    "TASK_INPUT_INVALID",
                    "Unsupported protected task input",
                ));
            }
            media::persist(
                &self.storage,
                &self.principal,
                &self.id,
                media::Target::Input(name),
                input,
            )
            .await
        })
    }
    fn restore_input(&self, name: String, path: std::path::PathBuf) -> BoxFuture<'_, Result<bool>> {
        Box::pin(async move {
            media::restore(&self.storage, &self.principal, &self.id, &name, &path).await
        })
    }
    fn restore_result(
        &self,
        index: usize,
        path: std::path::PathBuf,
    ) -> BoxFuture<'_, Result<bool>> {
        Box::pin(async move {
            let runtime = self.runtime.upgrade().ok_or_else(|| {
                ApiError::new(503, "TASK_RUNTIME_CLOSED", "Task runtime unavailable")
            })?;
            runtime.check_running()?;
            let cancel = runtime.shutdown.child_token();
            let _guard = cancel.clone().drop_guard();
            let (storage, principal, id) = (
                self.storage.clone(),
                self.principal.clone(),
                self.id.clone(),
            );
            let (reply, result) = tokio::sync::oneshot::channel();
            // The worker owns the lease until the actual copy has finished,
            // even when the reconciliation waiter is cancelled or times out.
            runtime.tracker.spawn(async move {
                let restored =
                    media::restore_result(&storage, &principal, &id, index, &path, cancel).await;
                let _ = reply.send(restored);
            });
            result.await.map_err(|_| {
                ApiError::new(
                    503,
                    "TASK_RESULT_UNAVAILABLE",
                    "Task result restoration was interrupted",
                )
            })?
        })
    }
}

pub(super) async fn collect(
    storage: &Storage,
    principal: &str,
    id: &str,
    outputs: Vec<Output>,
) -> Result<()> {
    for (index, output) in outputs.into_iter().enumerate() {
        media::persist(storage, principal, id, media::Target::Result(index), output).await?;
    }
    Ok(())
}
