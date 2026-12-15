use super::*;
use huiyu_core::scheduling::TaskPriority;

pub(super) struct Submission {
    pub kind: TaskKind,
    pub key: String,
    pub fingerprint: String,
    pub context: Value,
    pub priority: TaskPriority,
    pub retry_of: Option<String>,
}

impl TaskRuntime {
    pub async fn submit(
        self: &Arc<Self>,
        storage: Storage,
        principal: String,
        request: Value,
    ) -> Result<Value> {
        self.submit_prioritized(storage, principal, request, TaskPriority::Foreground).await
    }

    /// Replays must use the original ledger's locale, not today's system locale.
    pub(super) fn matches_frozen_request(&self, task: &TaskRecord, frozen: &Value) -> Result<bool> {
        let codec = task
            .request_fingerprint_locale
            .as_deref()
            .map(Fingerprint::new)
            .transpose()?;
        Ok(task.request_fingerprint == codec.as_ref().unwrap_or(&self.fingerprint).hash(frozen))
    }

    pub(super) async fn submit_prioritized(
        self: &Arc<Self>,
        storage: Storage,
        principal: String,
        mut request: Value,
        priority: TaskPriority,
    ) -> Result<Value> {
        self.check_running().map_err(ApiError::not_accepted)?;
        let key = request["requestKey"]
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= 200)
            .ok_or_else(|| ApiError::invalid("Invalid task request key").not_accepted())?
            .to_owned();
        let kind: TaskKind = serde_json::from_value(request["kind"].clone()).map_err(|_| {
            ApiError::new(
                501,
                "TASK_PROVIDER_NOT_MIGRATED",
                "This task provider has not been migrated",
            )
            .not_accepted()
        })?;
        if !request["input"].is_object() {
            return Err(ApiError::invalid("Task input must be an object").not_accepted());
        }
        let mut frozen = json!({"kind":request["kind"],"input":null});
        frozen["input"] = request["input"].take();
        if let Some(context) = request.get_mut("context") {
            frozen["context"] = context.take();
        }
        if matches!(kind, TaskKind::Qwen | TaskKind::Moss) {
            let context = &frozen["context"];
            if !context.is_null() && !context.is_object() {
                return Err(ApiError::invalid("Qwen context must be an object").not_accepted());
            }
            let parent = &context["parentId"];
            if !parent.is_null()
                && !parent
                    .as_str()
                    .is_some_and(|id| !id.is_empty() && id.encode_utf16().count() <= 240)
                && !parent
                    .as_u64()
                    .is_some_and(|id| id <= 9_007_199_254_740_991)
            {
                return Err(
                    ApiError::invalid("Invalid Qwen parent artwork identity").not_accepted()
                );
            }
        }
        if let Some(existing) = storage.task_record_by_request(&key, &principal).await? {
            if !self.matches_frozen_request(&existing, &frozen)? {
                return Err(ApiError::new(
                    409,
                    "TASK_KEY_CONFLICT",
                    "Request key already belongs to different input",
                ));
            }
            return Ok(existing.into_value()?);
        }
        let fingerprint = self.fingerprint.hash(&frozen);
        // No acceptance command has been transferred yet. Validation and model
        // preparation failures are definite rejections, never a lost receipt.
        let has_dependencies = dependencies::validate(&storage, &principal, &frozen["context"])
            .await
            .map_err(ApiError::not_accepted)?;
        let prepared = self
            .prepare(kind, frozen["input"].take())
            .await
            .map_err(ApiError::not_accepted)?;
        if has_dependencies && !prepared.uses_native_queue() {
            return Err(ApiError::invalid("前置任务仅适用于本机原生图片和视频生成").not_accepted());
        }
        self.accept_prepared(
            storage,
            principal,
            prepared,
            Submission {
                kind,
                key,
                fingerprint,
                context: frozen
                    .get_mut("context")
                    .map(Value::take)
                    .unwrap_or(json!({})),
                priority,
                retry_of: None,
            },
        )
        .await
    }

    pub(super) async fn accept_prepared(
        self: &Arc<Self>,
        storage: Storage,
        principal: String,
        prepared: Preparation,
        submission: Submission,
    ) -> Result<Value> {
        self.check_running().map_err(ApiError::not_accepted)?;
        let Submission {
            kind,
            key,
            fingerprint,
            context,
            priority,
            retry_of,
        } = submission;
        let task_id = uuid::Uuid::new_v4().to_string();
        let now = now();
        let mut record = TaskRecord {
            task_id,
            workspace_id: storage.workspace_id().into(),
            principal_id: principal.clone(),
            request_key: key,
            request_fingerprint: fingerprint,
            request_fingerprint_locale: Some(self.fingerprint.locale.clone()),
            kind,
            provider: prepared.provider().into(),
            provider_fingerprint: self.binding_for(kind),
            upstream_id: None,
            status: TaskStatus::Queued,
            recovery_state: TaskRecoveryState::Normal,
            revision: 0,
            runtime_epoch: storage.runtime_epoch().into(),
            created_at: now,
            updated_at: now,
            submission_intent_at: None,
            submission_observed_at: None,
            cancel_requested_at: None,
            upstream_settled: false,
            execution_deadline: now + 3 * 60 * 60 * 1000,
            input: prepared
                .input()
                .as_object()
                .cloned()
                .ok_or_else(|| ApiError::invalid("Invalid prepared task input").not_accepted())?
                .into(),
            input_media_refs: vec![],
            result_state: ResultState::None,
            result_refs: vec![],
            delivery_state: DeliveryState::Unseen,
            error_code: None,
            metadata: serde_json::Map::from_iter([("context".into(), context)]),
            checkpoint: None,
            parent_batch_id: None,
            step_index: None,
        };
        if prepared.uses_native_queue() {
            if priority != TaskPriority::Foreground {
                record.metadata.insert(crate::task_contract::SCHEDULER_PRIORITY_METADATA.into(), json!(priority));
            }
            record.metadata.insert("nativeGpuQueueEpoch".into(), json!(storage.runtime_epoch()));
            if let Some(proof) = self.native_proof(&record) {
                record.metadata.insert("nativeTaskProof".into(), json!(proof));
            }
        }
        if let Some(source) = &retry_of {
            record
                .metadata
                .insert("retryOfTaskId".into(), json!(source));
        }
        let (reply, received) = tokio::sync::oneshot::channel();
        let runtime = self.clone();
        // After transfer, a lost HTTP response cannot orphan an accepted job.
        // The runtime owns acceptance and dispatch; callers query the stable key.
        self.tracker.spawn(async move {
            let id = record.task_id.clone();
            let binding_key = identity(&storage, &id);
            // Publish dispatcher ownership before SQLite can expose the row to
            // startup recovery. It must not recover a newly accepted live job.
            runtime.jobs.lock().unwrap().insert(
                binding_key.clone(),
                JobBinding {
                    dispatching: true,
                    ..JobBinding::new(String::new())
                },
            );
            let mut dispatching = false;
            let accepted = async {
                runtime.check_running().map_err(ApiError::not_accepted)?;
                let mut result = storage
                    .task(
                        TaskCommand::Accept {
                            record: Box::new(record),
                            retry_of,
                        },
                        &principal,
                    )
                    .await?;
                let task: TaskRecord = serde_json::from_value(result["task"].take())?;
                if result["created"] == true {
                    dispatching = true;
                    let dispatcher = runtime.clone();
                    let storage = storage.clone();
                    let principal = principal.clone();
                    runtime.tracker.spawn(async move {
                        dispatcher.dispatch(storage, principal, id, prepared).await;
                    });
                }
                Ok(task.into_value()?)
            }
            .await;
            if !dispatching {
                runtime.jobs.lock().unwrap().remove(&binding_key);
            }
            let _ = reply.send(accepted);
        });
        received.await.map_err(|_| {
            ApiError::new(
                503,
                "TASK_ACCEPT_UNKNOWN",
                "Query the original request key before retrying",
            )
        })?
    }
}
