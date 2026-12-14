use super::*;

impl TaskRuntime {
    pub async fn action(
        self: &Arc<Self>,
        storage: Storage,
        principal: String,
        id: String,
        action: String,
    ) -> Result<Value> {
        self.check_running()?;
        if !["concat", "continue"].contains(&action.as_str()) {
            return Err(ApiError::invalid("Unsupported task action"));
        }
        let task = Self::get(&storage, &principal, &id).await?;
        if task.kind != TaskKind::Batch
            || task.provider_fingerprint != self.binding_for(task.kind)
            || task.cancel_requested_at.is_some()
        {
            return Err(ApiError::new(
                409,
                "TASK_ACTION_INVALID",
                "Task action unavailable",
            ));
        }
        drop(task);
        let operation = self
            .jobs
            .lock()
            .unwrap()
            .entry(identity(&storage, &id))
            .or_insert_with(|| JobBinding::new(String::new()))
            .operation
            .clone();
        let mut guard = operation.try_lock_owned().map_err(|_| {
            ApiError::new(409, "TASK_ACTION_BUSY", "Another task operation is running")
        })?;
        let (reply, received) = tokio::sync::oneshot::channel();
        let runtime = self.clone();
        self.tracker.spawn(async move {
            let work = async {
                runtime.check_running()?;
                let task = Self::get(&storage, &principal, &id).await?;
                if task.cancel_requested_at.is_some() {
                    return Err(ApiError::new(
                        409,
                        "TASK_ACTION_INVALID",
                        "Task was cancelled",
                    ));
                }
                // Cached batches can outlive their provider's temporary files.
                // Both actions must restore verified durable shot inputs first.
                runtime
                    .recover_provider(&storage, &principal, &task, &mut guard)
                    .await?;
                drop(task);
                let task = Self::get(&storage, &principal, &id).await?;
                if action == "concat"
                    && task.checkpoint.as_deref().is_some_and(|cp| cp["concatStage"] == "available")
                {
                    verify_concat(&storage, &task).await?;
                    return Ok(task.into_value()?);
                }
                let job = task
                    .checkpoint
                    .as_ref()
                    .and_then(|checkpoint| checkpoint["gatewayJobId"].as_str())
                    .ok_or_else(|| {
                        ApiError::new(409, "TASK_ACTION_INVALID", "Batch identity unavailable")
                    })?
                    .to_owned();
                drop(task);
                runtime
                    .video
                    .clone()
                    .batch_action(&job, &principal, &action, runtime.shutdown.child_token())
                    .await?;
                if action == "continue" {
                    patch(
                        &storage,
                        &principal,
                        &id,
                        TaskPatch {
                            status: Some(TaskStatus::Running),
                            recovery_state: Some(TaskRecoveryState::Normal),
                            error_code: Some(None),
                            ..Default::default()
                        },
                    )
                    .await?;
                }
                Ok::<Value, ApiError>(Self::get(&storage, &principal, &id).await?.into_value()?)
            }
            .await;
            drop(guard);
            if work.is_ok() && action == "continue" {
                runtime.monitor(storage, principal, id);
            }
            let _ = reply.send(work);
        });
        received.await.map_err(|_| {
            ApiError::new(
                503,
                "TASK_ACTION_UNKNOWN",
                "Task action result unknown; query the original task",
            )
        })?
    }
}

// Recovery has already checked the ordered shot checkpoint and the provider
// files under the operation lock. A committed concat needs no second upload.
// Check the durable aliases too: a valid temporary file cannot prove that its
// workspace copy is intact. Resolve by slot, not insertion order in older tasks.
async fn verify_concat(storage: &Storage, task: &TaskRecord) -> Result<()> {
    let invalid = || ApiError::new(409, "TASK_RESULT_INVALID", "拼接结果与分镜回执不一致");
    let count = task.batch_shot_count().filter(|&n| n >= 2).ok_or_else(invalid)?;
    if task.status != TaskStatus::Succeeded
        || !task.upstream_settled
        || task.cancel_requested_at.is_some()
        || task.recovery_state != TaskRecoveryState::Normal
        || task.checkpoint.as_deref().is_none_or(|cp| cp["status"] != "done")
        || task.delivery_state == DeliveryState::Discarded
        || task.result_state != ResultState::Available
        || task.result_refs.len() != count as usize + 1
    {
        return Err(invalid());
    }
    for index in 0..=count {
        let receipt = task.result_refs.iter().find(|r| r.index == index).ok_or_else(invalid)?;
        if receipt.alias != format!("task-{}-{index}", task.task_id) {
            return Err(invalid());
        }
        let media = storage.media(&receipt.alias).await?;
        if media.sha256 != receipt.sha256
            || media.total_bytes != receipt.bytes
            || media.mime != receipt.mime
        {
            return Err(invalid());
        }
    }
    if revision(storage, &task.principal_id, &task.task_id).await? != task.revision {
        return Err(ApiError::new(409, "REVISION_CONFLICT", "分镜任务已改变，请重新读取"));
    }
    Ok(())
}
