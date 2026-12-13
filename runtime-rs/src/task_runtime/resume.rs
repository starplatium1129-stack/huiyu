use super::providers::ProviderRoute;
use super::*;

impl TaskRuntime {
    pub async fn resume(
        self: &Arc<Self>,
        storage: Storage,
        principal: String,
        id: String,
    ) -> Result<Value> {
        self.check_running()?;
        let task = Self::get(&storage, &principal, &id).await?;
        if task.is_legacy_webui() {
            return Err(crate::generation::webui_retired());
        }
        let local = self.local_image(&task);
        let revision = task.revision;
        if task.submission_intent_at.is_some()
            || task.submission_observed_at.is_some()
            || task.upstream_id.is_some()
            || (local && (!task.awaiting_native_resume() || !self.can_observe(&task)))
            || (task.provider == "native" && !local && matches!(ProviderRoute::from(task.kind), ProviderRoute::Image(_))
                && (!self.images.is_remote() || task.native_queue_epoch().is_some()))
            || task.cancel_requested_at.is_some()
            || task.status != TaskStatus::Queued
            || task.upstream_settled
            || task.provider_fingerprint != self.binding_for(task.kind)
        {
            return Err(ApiError::new(
                409,
                "TASK_RESUME_UNSAFE",
                "仅同一提供方中从未提交且未取消的排队任务可以恢复",
            ));
        }
        let guard = {
            let mut jobs = self.jobs.lock().unwrap();
            let binding = jobs
                .entry(identity(&storage, &id))
                .or_insert_with(|| JobBinding::new(String::new()));
            if binding.dispatching || binding.watching {
                return Ok(task.into_value()?);
            }
            let guard = binding.operation.clone().try_lock_owned().map_err(|_| {
                ApiError::new(409, "TASK_ACTION_BUSY", "任务正在核对，请稍后重试")
            })?;
            binding.dispatching = true;
            guard
        };
        let (reply, received) = tokio::sync::oneshot::channel();
        let runtime = self.clone();
        self.tracker.spawn(async move {
            let hooks = hooks::Hooks {
                runtime: Arc::downgrade(&runtime),
                storage: storage.clone(),
                principal: principal.clone(),
                id: id.clone(),
            };
            let preparation = async {
                runtime.check_running()?;
                if local && runtime.check_queued_image(&storage, &task).await?.unknown {
                    return Err(ApiError::new(409, "TASK_RESUME_UNSAFE", "原任务或受保护素材不完整"));
                }
                let prepared = match ProviderRoute::from(task.kind) {
                    ProviderRoute::Generation => runtime
                        .provider
                        .resume_prepared(
                            Value::Object(task.input.as_ref().clone()),
                            &task.provider,
                            runtime.shutdown.child_token(),
                        )
                        .await
                        .map(Preparation::Generation),
                    ProviderRoute::Image(_) => runtime
                        .images
                        .resume_prepared(
                            Value::Object(task.input.as_ref().clone()),
                            &hooks,
                            runtime.shutdown.child_token(),
                        )
                        .await
                        .map(Preparation::Image),
                    ProviderRoute::Video => runtime
                        .video
                        .resume_prepared(
                            Value::Object(task.input.as_ref().clone()),
                            &hooks,
                            runtime.shutdown.child_token(),
                        )
                        .await
                        .map(Preparation::Video),
                    ProviderRoute::Batch => runtime
                        .video
                        .prepare_batch_resumed(
                            Value::Object(task.input.as_ref().clone()),
                            &hooks,
                            runtime.shutdown.child_token(),
                        )
                        .await
                        .map(Preparation::Batch),
                }?;
                let receipt = if local {
                    if !prepared.uses_native_queue() || prepared.input().as_object() != Some(task.input.as_ref()) {
                        return Err(ApiError::new(409, "TASK_RESUME_UNSAFE", "恢复后的推理参数与原任务不一致"));
                    }
                    storage.task(TaskCommand::ResumeNative {
                        task_id: id.clone(),
                        expected_revision: task.revision,
                    }, &principal).await?
                } else {
                    task.into_value()?
                };
                Ok((prepared, receipt))
            }.await;
            match preparation {
                Ok((prepared, receipt)) => {
                    drop(guard);
                    let _ = reply.send(Ok(receipt));
                    runtime.dispatch(storage, principal, id, prepared).await;
                }
                Err(error) => {
                    // A busy queue or transient model error remains manually
                    // resumable. Never overwrite a racing cancellation or intent.
                    if !local || error.code == "TASK_RESUME_UNSAFE" {
                        let state = if local { TaskRecoveryState::Unknown } else { TaskRecoveryState::Interrupted };
                        let _ = storage.patch_task(&id, revision, TaskPatch {
                            recovery_state: Some(state),
                            error_code: Some(Some(error.code.clone())),
                            ..Default::default()
                        }, &principal).await;
                    }
                    {
                        let mut jobs = runtime.jobs.lock().unwrap();
                        let key = identity(&storage, &id);
                        if let Some(binding) = jobs.get_mut(&key) {
                            binding.dispatching = false;
                            if !binding.watching && binding.id.is_empty() {
                                jobs.remove(&key);
                            }
                        }
                    }
                    drop(guard);
                    let _ = reply.send(Err(error));
                }
            }
        });
        received
            .await
            .map_err(|_| ApiError::new(503, "TASK_ACCEPT_UNKNOWN", "恢复结果未知，请查询原任务"))?
    }
}
