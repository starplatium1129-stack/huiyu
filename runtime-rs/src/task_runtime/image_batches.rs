use super::*;
use std::time::Duration;

impl TaskRuntime {
    pub async fn image_batch(
        self: &Arc<Self>,
        storage: Storage,
        principal: String,
        command: Value,
    ) -> Result<Value> {
        self.check_running()?;
        let mut result = storage.request(command, &principal).await?;
        // Older plans may have counted a cancelled job as a success. Correct
        // the receipt on read, without rewriting history or triggering work.
        if result["state"] == "succeeded"
            && let Some(jobs) = result["jobs"].as_array()
        {
            result["state"] = completed_state(jobs).into();
        }
        if needs_work(&result)
            && let Some(id) = result["id"].as_str()
        {
            self.start_image_batch(storage, principal, id.to_owned());
        }
        Ok(result)
    }
    pub(crate) async fn recover_image_batches(
        self: &Arc<Self>,
        storage: &Storage,
        principal: &str,
    ) -> Result<()> {
        let plans = storage
            .request(json!({"kind":"imageBatch.list"}), principal)
            .await?;
        for plan in plans.as_array().into_iter().flatten() {
            // Storage already selects running plans or accepted/running jobs.
            if let Some(id) = plan["id"].as_str() {
                self.start_image_batch(storage.clone(), principal.into(), id.into());
            }
        }
        Ok(())
    }
    fn start_image_batch(self: &Arc<Self>, storage: Storage, principal: String, id: String) {
        let key = format!("{}:{principal}:{id}", storage.runtime_epoch());
        if self.check_running().is_err() || !self.image_batches.lock().unwrap().insert(key.clone())
        {
            return;
        }
        let runtime = self.clone();
        self.tracker.spawn(async move {
            let result = runtime.run_image_batch(&storage, &principal, &id).await;
            if let Err(error) = result {
                if !runtime.shutdown.is_cancelled() {
                    if let Ok(plan) = storage.request(json!({"kind":"imageBatch.get","id":id}), &principal).await {
                        let index = plan["jobs"].as_array().and_then(|jobs| jobs.iter().position(|job| matches!(job["status"].as_str(),Some("accepted"|"running"))));
                        let mut command = json!({"kind":"imageBatch.progress","id":id,"expectedRevision":plan["revision"],"state":"paused","error":error.message});
                        if let Some(index) = index { command["index"]=json!(index); command["patch"]=json!({"status":"unknown"}); }
                        let _ = storage.request(command, &principal).await;
                    }
                }
            }
            runtime.image_batches.lock().unwrap().remove(&key);
        });
    }
    async fn run_image_batch(
        self: &Arc<Self>,
        storage: &Storage,
        principal: &str,
        id: &str,
    ) -> Result<()> {
        self.start_recovery(storage.clone(), principal.into())?;
        // A live item's recipe is immutable; retries and reruns get a new key.
        // Verify once per worker and task, including the first poll after restart.
        let mut verified_task: Option<(usize, String)> = None;
        loop {
            self.check_running()?;
            let plan = storage
                .request(json!({"kind":"imageBatch.get","id":id}), principal)
                .await?;
            let jobs = plan["jobs"]
                .as_array()
                .ok_or_else(|| ApiError::invalid("Invalid image batch"))?;
            let cancelling = plan["state"] == "cancelling";
            let companion = plan["origin"] == "companion-chat";
            let retry_keys = plan.get("retryRequestKeys");
            let next = jobs
                .iter()
                .enumerate()
                .find(|(_, job)| match job["status"].as_str() {
                    Some("accepted" | "running" | "unknown") => true,
                    Some("pending") => {
                        cancelling
                            || plan["state"] == "running"
                                && retry_keys.is_none_or(|keys| {
                                    keys.as_array()
                                        .is_some_and(|keys| keys.contains(&job["requestKey"]))
                                })
                    }
                    _ => false,
                });
            let Some((index, job)) = next else {
                if cancelling || plan["state"] == "running" {
                    let state = if cancelling {
                        "cancelled"
                    } else if jobs.iter().any(|job| job["status"] == "pending") {
                        "paused"
                    } else {
                        completed_state(jobs)
                    };
                    match storage.request(json!({"kind":"imageBatch.progress","id":id,"expectedRevision":plan["revision"],"state":state}), principal).await {
                        Err(error) if error.code == "REVISION_CONFLICT" => continue,
                        Err(error) => return Err(error),
                        Ok(_) => {}
                    }
                }
                return Ok(());
            };
            let key = job["requestKey"]
                .as_str()
                .ok_or_else(|| ApiError::invalid("Missing batch request identity"))?;
            let mut settled = self.settled.subscribe();
            let existing = storage.task_record_by_request(key, principal).await?;
            let task = if let Some(task) = existing {
                if !job["taskId"].is_null() && job["taskId"] != task.task_id {
                    return Err(batch_identity_conflict());
                }
                if verified_task
                    .as_ref()
                    .is_none_or(|(slot, task_id)| *slot != index || task_id != &task.task_id)
                {
                    let frozen = frozen_item(storage, principal, id, index).await?;
                    if frozen["kind"] != json!(task.kind)
                        || !self.matches_frozen_request(&task, &frozen)?
                    {
                        return Err(batch_identity_conflict());
                    }
                    verified_task = Some((index, task.task_id.clone()));
                }
                if cancelling && !task.upstream_settled && task.cancel_requested_at.is_none() {
                    self.cancel(storage.clone(), principal.into(), key.into())
                        .await?;
                    continue;
                }
                task
            } else {
                // A restored plan may outlive its original receipt. Absence is
                // not proof that a previously accepted request never ran.
                if job["status"] != "pending"
                    || job["submitted"] == true
                    || !job["taskId"].is_null()
                {
                    return Err(ApiError::new(
                        409,
                        "BATCH_TASK_MISSING",
                        "找不到已接收的原任务，已暂停批次。请先在任务中心核对，避免重复生成。",
                    ));
                }
                if cancelling {
                    self.batch_progress(
                        storage,
                        principal,
                        id,
                        &plan,
                        index,
                        json!({"status":"cancelled"}),
                    )
                    .await?;
                    continue;
                }
                if plan["state"] != "running" {
                    return Ok(());
                }
                if companion && !self.images.is_local_native() {
                    return Err(ApiError::new(
                        409,
                        "LOCAL_NATIVE_REQUIRED",
                        "请切回本机原生绘图引擎后继续此批次",
                    ));
                }
                let mut request = frozen_item(storage, principal, id, index).await?;
                request["requestKey"] = key.into();
                match self
                    .submit_prioritized(storage.clone(), principal.into(), request, huiyu_core::scheduling::TaskPriority::Interactive)
                    .await
                {
                    Ok(value) => serde_json::from_value::<TaskRecord>(value)?,
                    Err(error) if error.submission_not_accepted => {
                        // GPU preparation can report contention before ledger admission.
                        // Wait on the same item/key only after a definite rejection.
                        if matches!(
                            error.code.as_str(),
                            "TASK_PROVIDER_BUSY" | "DRAWING_BUSY" | "NATIVE_QUEUE_FULL"
                        ) {
                            self.batch_pause().await?;
                            continue;
                        }
                        self.batch_progress(
                            storage,
                            principal,
                            id,
                            &plan,
                            index,
                            json!({"status":"failed","error":error.message}),
                        )
                        .await?;
                        continue;
                    }
                    Err(error) => return Err(error),
                }
            };
            let patch = if task.delivery_state == DeliveryState::Discarded {
                json!({"taskId":task.task_id,"submitted":true,"status":"cancelled","message":"已放弃接收此结果"})
            } else if task.status == TaskStatus::Succeeded
                && task.result_state == ResultState::Available
            {
                match super::image_batch_artwork::save(storage, principal, &task).await {
                    Ok((artwork, alias)) => {
                        if let Err(error) =
                            Self::delivery(storage, principal, &task.task_id, "saved").await
                        {
                            if !companion {
                                return Err(error);
                            }
                            eprintln!("companion batch delivery: {}", error.code);
                        }
                        json!({"taskId":task.task_id,"submitted":true,"status":"succeeded","historyId":artwork,"imageId":alias,"message":"已入册"})
                    }
                    Err(error) if companion => {
                        let output = task
                            .result_refs
                            .iter()
                            .find(|output| output.index == 0 && output.mime.starts_with("image/"))
                            .ok_or(error)?;
                        json!({"taskId":task.task_id,"submitted":true,"status":"succeeded","imageId":output.alias,"message":"图片可用，作品册保存未确认"})
                    }
                    Err(error) => return Err(error),
                }
            } else if task.upstream_settled
                && matches!(task.status, TaskStatus::Failed | TaskStatus::Cancelled)
            {
                let mut patch = json!({"taskId":task.task_id,"submitted":true,"status":task.status,"error":task.error_code});
                if task.status == TaskStatus::Failed
                    && (task.error_code.as_deref() == Some("NATIVE_OUT_OF_MEMORY")
                        || task
                            .metadata
                            .get("errorMessage")
                            .and_then(Value::as_str)
                            .is_some_and(|message| message.contains("CUDA out of memory")))
                {
                    patch["error"] = json!("NATIVE_OUT_OF_MEMORY");
                    patch["message"] = json!("显存不足，请缩小画幅后重试。");
                }
                patch
            } else {
                if task.result_state == ResultState::Unavailable {
                    return Err(ApiError::new(
                        409,
                        "BATCH_RESULT_UNAVAILABLE",
                        "原任务结果暂不可读取；已暂停批次，请在任务中心核对原结果。",
                    ));
                }
                if matches!(
                    task.recovery_state,
                    TaskRecoveryState::Unknown | TaskRecoveryState::Interrupted
                ) {
                    return Err(ApiError::new(
                        409,
                        "BATCH_TASK_UNRESOLVED",
                        "原任务状态待核对；已暂停批次，请先在任务中心处理原任务。",
                    ));
                }
                self.reconcile_inner(
                    storage, principal, &task.task_id,
                    super::execution::ReconcileMode::Explicit, None, None,
                )
                .await?;
                let status = if companion && task.status == TaskStatus::Running {
                    "running"
                } else {
                    "accepted"
                };
                json!({"taskId":task.task_id,"submitted":true,"status":status,"message":"后台正在生成…"})
            };
            let terminal = matches!(
                patch["status"].as_str(),
                Some("succeeded" | "failed" | "cancelled")
            );
            let written = self
                .batch_progress(storage, principal, id, &plan, index, patch)
                .await?;
            // Only an in-flight task needs another polling interval. A committed
            // terminal item can advance immediately; conflicts keep the backoff.
            if !terminal && written {
                let key = identity(storage, &task.task_id);
                self.wait_for_settlement(&mut settled, |id| id == key).await?;
            } else if !written {
                self.batch_pause().await?;
            }
        }
    }
    async fn batch_progress(
        &self,
        storage: &Storage,
        principal: &str,
        id: &str,
        plan: &Value,
        index: usize,
        patch: Value,
    ) -> Result<bool> {
        // Live items wait for settlement or a bounded timeout. If another window
        // changes its plan after this snapshot, the next read still sees it;
        // an identical live patch does not need a revision-checked write.
        if matches!(patch["status"].as_str(), Some("accepted" | "running"))
            && patch["taskId"].is_string()
            && patch["submitted"] == true
            && let Some(job) = plan["jobs"].get(index)
            && patch.as_object().is_some_and(|fields| {
                fields.iter().all(|(key, value)| &job[key] == value)
            })
        {
            return Ok(true);
        }
        match storage.request(json!({"kind":"imageBatch.progress","id":id,"expectedRevision":plan["revision"],"index":index,"patch":patch}), principal).await {
            Ok(_) => Ok(true),
            Err(error) if error.code == "REVISION_CONFLICT" => Ok(false),
            Err(error) => Err(error),
        }
    }
    async fn batch_pause(&self) -> Result<()> {
        tokio::select! { _ = self.shutdown.cancelled() => self.check_running(), _ = tokio::time::sleep(Duration::from_secs(2)) => Ok(()) }
    }
}

async fn frozen_item(storage: &Storage, principal: &str, id: &str, index: usize) -> Result<Value> {
    let input = storage
        .request(
            json!({"kind":"imageBatch.input","id":id,"index":index}),
            principal,
        )
        .await?;
    let kind = providers::batch_kind(input["snapshot"]["engine"].as_str());
    Ok(json!({"kind":kind,"input":input["taskInput"],"context":input["snapshot"]["context"]}))
}

fn batch_identity_conflict() -> ApiError {
    ApiError::new(
        409,
        "BATCH_TASK_IDENTITY",
        "原任务和批次记录不一致，已暂停批次。请先在任务中心核对原任务。",
    )
}

fn completed_state(jobs: &[Value]) -> &'static str {
    if jobs.iter().any(|job| job["status"] == "failed") {
        "failed"
    } else if jobs.iter().any(|job| job["status"] == "cancelled") {
        "cancelled"
    } else {
        "succeeded"
    }
}

fn needs_work(plan: &Value) -> bool {
    matches!(plan["state"].as_str(), Some("running" | "cancelling"))
        || plan["jobs"].as_array().is_some_and(|jobs| {
            jobs.iter()
                .any(|job| matches!(job["status"].as_str(), Some("accepted" | "running")))
        })
}
