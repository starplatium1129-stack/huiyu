use super::*;
impl Service {
    pub async fn cancel_batch(&self, id: &str, owner: &str) -> Result<Value> {
        let batch = self.batch(id, owner).await?;
        let (ids, generation) = {
            let mut s = batch.state.lock().await;
            s.cancel_generation = s.cancel_generation.wrapping_add(1);
            s.cancel.cancel();
            if s.status == "done" || (s.status == "cancelled" && !s.unknown) {
                drop(s);
                return Ok(batch.public(self).await);
            }
            s.status = "cancelling".into();
            let mut ids = Vec::new();
            for shot in &mut s.shots {
                if shot.status == "pending" || (shot.status == "queued" && shot.intent.is_none()) {
                    shot.status = "cancelled".into()
                }
                // A queued shot can already own a gateway reservation.
                if let Some(id) = &shot.gateway
                    && shot.status != "succeeded"
                {
                    ids.push(id.clone());
                }
            }
            (ids, s.cancel_generation)
        };
        for id in ids {
            let _ = self.cancel(&id, owner).await;
        }
        // A failed probe must not leave a batch permanently "cancelling".
        let observation = self.reconcile_live(&batch).await;
        let settled = matches!(observation, Ok(true));
        {
            let mut s = batch.state.lock().await;
            if s.cancel_generation != generation {
                drop(s);
                return Ok(batch.public(self).await);
            }
            s.status = if settled { "cancelled" } else { "paused" }.into();
            s.unknown = !settled;
            s.error_code = (!settled).then(|| "BATCH_UPSTREAM_UNKNOWN".into());
        }
        batch.save().await?;
        observation?;
        Ok(batch.public(self).await)
    }
    pub(super) async fn reconcile_live(&self, batch: &Batch) -> Result<bool> {
        let shots = batch
            .state
            .lock()
            .await
            .shots
            .iter()
            .enumerate()
            .filter_map(|(index, shot)| {
                let intent = shot.intent?;
                if shot.input["inferenceEngine"] == "native"
                    && shot.code.as_deref() == Some("NATIVE_RESTART_INTERRUPTED") {
                    return None;
                }
                (shot.status != "succeeded").then(|| (index, intent, shot.gateway.clone()))
            })
            .collect::<Vec<_>>();
        let mut settled = true;
        for (index, intent, gateway) in shots {
            let Some(id) = gateway else {
                settled = false;
                continue;
            };
            let observation = match self.query(&id, &batch.owner).await {
                Ok(observation) => observation,
                Err(e) if matches!(e.status.as_u16(), 404 | 410) => {
                    settled = false;
                    continue;
                }
                Err(e) => return Err(e),
            };
            if observation.settled && !observation.unknown {
                let mut s = batch.state.lock().await;
                let Some(current) = s.shots.get_mut(index).filter(|current| {
                    current.gateway.as_deref() == Some(id.as_str())
                        && current.intent == Some(intent)
                }) else {
                    // A late observation belongs to its original submission,
                    // never a new retry of the same displayed shot position.
                    settled = false;
                    continue;
                };
                current.status = observation.status;
                current.code = observation.error_code;
                if let Some(o) = observation.outputs.into_iter().next() {
                    current.result = Some(o);
                }
            } else {
                settled = false;
            }
        }
        Ok(settled)
    }
    pub async fn batch_action(
        self: Arc<Self>,
        id: &str,
        owner: &str,
        action: &str,
        cancel: CancellationToken,
    ) -> Result<Value> {
        let scope = cancel.child_token();
        let _guard = scope.clone().drop_guard();
        let (id, owner, action) = (id.to_string(), owner.to_string(), action.to_string());
        let (reply, result) = tokio::sync::oneshot::channel();
        let service = self.clone();
        self.tasks.spawn(async move {
            let value = service
                .batch_action_inner(&id, &owner, &action, scope)
                .await;
            let _ = reply.send(value);
        });
        result
            .await
            .map_err(|_| error(503, "BATCH_ACTION_UNKNOWN", "分镜操作结果未知，请查询任务"))?
    }
    async fn batch_action_inner(
        self: Arc<Self>,
        id: &str,
        owner: &str,
        action: &str,
        cancel: CancellationToken,
    ) -> Result<Value> {
        let batch = self.batch(id, owner).await?;
        match action {
            "concat" => {
                self.concat_batch(batch.clone(), cancel).await?;
            }
            "continue" => {
                let _gate = batch.serial.try_lock().map_err(|_| {
                    error(
                        409,
                        "BATCH_RESUME_UNSAFE",
                        "当前分镜操作尚未结束，请稍后再继续",
                    )
                })?;
                // Cancellation does not take the runner gate. Snapshot its generation
                // and recheck before publishing any restored input or new token.
                let generation = {
                    let s = batch.state.lock().await;
                    if s.status != "paused" {
                        return Err(error(409, "BATCH_RESUME_UNSAFE", "分镜尚未完成核对"));
                    }
                    s.cancel_generation
                };
                if !self.reconcile_live(&batch).await? {
                    return Err(error(
                        409,
                        "BATCH_RECOVERY_REVIEW",
                        "已提交分镜尚未确认完成",
                    ));
                }
                let (names, link) = {
                    let s = batch.state.lock().await;
                    if s.shots
                        .iter()
                        .any(|s| s.intent.is_some() && s.status != "succeeded")
                    {
                        return Err(error(
                            409,
                            "BATCH_RECOVERY_REVIEW",
                            "已提交分镜需要显式替换，不能重放",
                        ));
                    }
                    let mut names = Vec::new();
                    if batch.hooks.is_some() {
                        let mut seen = std::collections::HashSet::new();
                        for shot in &s.shots {
                            for name in inputs::names(&shot.input) {
                                if seen.insert(name) {
                                    names.push(name.to_owned());
                                }
                            }
                        }
                    }
                    let link = if batch.input["linkLastFrame"] == true
                        && let Some(index) = s.shots.iter().position(|s| s.intent.is_none())
                        && index > 0
                        && !generation::truthy(&s.shots[index].input["references"])
                    {
                        let previous = &s.shots[index - 1];
                        Some((index, previous.tail.clone(), previous.result.clone()))
                    } else {
                        None
                    };
                    (names, link)
                };
                if let Some(h) = &batch.hooks {
                    for name in &names {
                        resume::restore_one(&self.config, name, h.as_ref(), &cancel).await?;
                    }
                }
                let restored = if let Some((index, tail, output)) = link {
                    let name = if let Some(name) = tail {
                        Some(name)
                    } else if let Some(output) = output {
                        let native = batch.input["inferenceEngine"] == "native";
                        let result = transcode::tail(&self.transcode, |name| inputs::path(&self.config, name), &output, native, cancel.clone()).await;
                        if native { Some(result?) } else { result.ok() }
                    } else {
                        None
                    };
                    name.map(|name| (index, name))
                } else {
                    None
                };
                {
                    let mut s = batch.state.lock().await;
                    if cancel.is_cancelled() || self.shutdown.is_cancelled()
                        || s.cancel_generation != generation || s.status != "paused"
                    {
                        return Err(error(499, "VIDEO_BATCH_CANCELLED", "继续操作已取消"));
                    }
                    if let Some((index, name)) = restored {
                        s.shots[index - 1].tail = Some(name.clone());
                        let input = &mut s.shots[index].input;
                        let key = if generation::truthy(&input["image"]) && input["image"] != name {
                            "lastFrame"
                        } else {
                            "image"
                        };
                        input[key] = json!(name);
                    }
                    for shot in &mut s.shots {
                        if shot.intent.is_none() {
                            shot.status = "pending".into();
                        }
                    }
                    s.cancel = self.shutdown.child_token();
                    s.status = "running".into();
                    s.unknown = false;
                    s.error_code = None;
                }
                if let Err(e) = batch.save().await {
                    let mut s = batch.state.lock().await;
                    if s.cancel_generation == generation && s.status == "running" {
                        s.status = "paused".into();
                        s.error_code = Some("BATCH_CHECKPOINT_FAILED".into());
                    }
                    return Err(e);
                }
                drop(_gate);
                self.kick(batch.clone(), None);
            }
            _ => return Err(error(400, "TASK_ACTION_INVALID", "不支持的分镜操作")),
        }
        Ok(batch.public(&self).await)
    }
    pub(in crate::video) async fn retry_shots_accepting(
        self: Arc<Self>,
        id: &str,
        owner: &str,
        indices: Vec<usize>,
        acceptance: &dyn ExecutionHooks,
    ) -> Result<Value> {
        let batch = self.batch(id, owner).await?;
        if batch.hooks.is_some() {
            return Err(error(
                409,
                "BATCH_RECOVERY_REVIEW",
                "持久任务重抽需创建新的任务键",
            ));
        }
        let _gate = batch
            .serial
            .try_lock()
            .map_err(|_| error(409, "BATCH_RETRY_RUNNING", "请先完成或取消当前分镜批次"))?;
        let _concat = batch
            .concat_serial
            .try_lock()
            .map_err(|_| error(409, "BATCH_CONCAT_RUNNING", "请先完成或取消当前拼接"))?;
        let cancel_generation = {
            let state = batch.state.lock().await;
            if matches!(state.status.as_str(), "running" | "cancelling") {
                return Err(error(
                    409,
                    "BATCH_RETRY_RUNNING",
                    "请先完成或取消当前分镜批次",
                ));
            }
            let mut seen = std::collections::HashSet::new();
            if indices.is_empty()
                || indices.len() > 30
                || indices.iter().any(|index| !seen.insert(*index))
            {
                return Err(error(400, "SHOT_INDEX_INVALID", "重抽分镜序号无效或重复"));
            }
            for index in &indices {
                let shot = state
                    .shots
                    .get(*index)
                    .ok_or_else(|| error(404, "SHOT_NOT_FOUND", "分镜不存在"))?;
                if !["failed", "cancelled"].contains(&shot.status.as_str()) {
                    return Err(error(
                        409,
                        "BATCH_SHOT_NOT_RETRYABLE",
                        "只有失败或取消的分镜可以重抽",
                    ));
                }
            }
            state.cancel_generation
        };
        // Confirm the entire selection before changing any shot. One accepted
        // operation marks all selected shots pending and starts the runner once.
        if !self.reconcile_live(&batch).await? {
            return Err(error(
                409,
                "BATCH_RECOVERY_REVIEW",
                "分镜上游尚未确认终止，不能重抽",
            ));
        }
        let concat = {
            let mut s = batch.state.lock().await;
            if s.cancel_generation != cancel_generation || self.shutdown.is_cancelled() {
                return Err(error(499, "VIDEO_BATCH_CANCELLED", "重抽操作已取消"));
            }
            // Reconciliation may have discovered a successful old shot. Never
            // replace it or clear unknown state before the full batch is settled.
            if indices
                .iter()
                .any(|index| !["failed", "cancelled"].contains(&s.shots[*index].status.as_str()))
            {
                return Err(error(
                    409,
                    "BATCH_SHOT_NOT_RETRYABLE",
                    "只有失败或取消的分镜可以重抽",
                ));
            }
            acceptance
                .checkpoint(json!({"gatewayJobId":batch.id}))
                .await?;
            for index in indices {
                let shot = &mut s.shots[index];
                shot.status = "pending".into();
                shot.intent = None;
                shot.gateway = None;
                shot.upstream = None;
                shot.error = None;
                shot.code = None;
                shot.result = None;
                shot.native_runtime = None;
                shot.tail = None;
            }
            let concat = s.concat.take();
            s.concat_stage = "none";
            s.cancel = self.shutdown.child_token();
            s.status = "running".into();
            s.unknown = false;
            s.error_code = None;
            concat
        };
        drop(_gate);
        drop(_concat);
        self.kick(batch.clone(), None);
        // Accepted work owns its runner before any filesystem await. Removing
        // an obsolete concat cannot strand pending shots if HTTP disconnects.
        if let Some(Output::File { path, .. }) = concat {
            self.tasks.spawn(async move {
                let _ = tokio::fs::remove_file(path).await;
            });
        }
        Ok(batch.public(&self).await)
    }
    async fn concat_batch(&self, batch: Arc<Batch>, cancel: CancellationToken) -> Result<()> {
        let _gate = tokio::select! {g=batch.concat_serial.lock()=>g,_=cancel.cancelled()=>return Err(error(499,"VIDEO_BATCH_CANCELLED","拼接已取消"))};
        let (outputs, canvas, scope, index) = {
            let mut s = batch.state.lock().await;
            if let Some(output) = s.concat.clone() {
                let index = s.shots.len();
                drop(s);
                return publish_concat(&batch, index, output).await;
            }
            let outputs = s
                .shots
                .iter()
                .filter(|s| s.status == "succeeded")
                .filter_map(|s| s.result.clone())
                .collect::<Vec<_>>();
            if outputs.len() < 2 {
                return Err(error(
                    409,
                    "BATCH_CONCAT_NEEDS_SHOTS",
                    "至少需要两个成功分镜才能拼接",
                ));
            }
            if s.status == "done" && s.cancel.is_cancelled() {
                s.cancel = self.shutdown.child_token();
            }
            s.concat_stage = "processing";
            (
                outputs,
                json!({"width":s.shots[0].input["width"],"height":s.shots[0].input["height"]}),
                s.cancel.child_token(),
                s.shots.len(),
            )
        };
        let _drop = scope.clone().drop_guard();
        if let Err(e) = batch.save().await {
            batch.state.lock().await.concat_stage = "none";
            return Err(e);
        }
        let outputs_root = self.config.outputs_root();
        let work = transcode::concat(&self.transcode, &outputs_root, &batch.id, &outputs, &canvas, batch.input["inferenceEngine"] == "native", scope.clone());
        tokio::pin!(work);
        let result = tokio::select! {result=&mut work=>result,_=cancel.cancelled()=>{scope.cancel();work.await}};
        match result {
            Ok(output) => publish_concat(&batch, index, output).await,
            Err(e) => {
                batch.state.lock().await.concat_stage = "none";
                let _ = batch.save().await;
                Err(e)
            }
        }
    }
}

// Only publish a durable concat after storage acknowledges it. Keep the file
// for a retry when collection fails, without advertising a missing receipt.
async fn publish_concat(batch: &Batch, index: usize, output: Output) -> Result<()> {
    let collected = match &batch.hooks {
        Some(hooks) => hooks.collect_indexed(vec![(index, output.clone())]).await,
        None => Ok(()),
    };
    {
        let mut state = batch.state.lock().await;
        state.concat = Some(output);
        state.concat_stage = if collected.is_ok() { "available" } else { "none" };
    }
    let saved = batch.save().await;
    collected.and(saved)
}
