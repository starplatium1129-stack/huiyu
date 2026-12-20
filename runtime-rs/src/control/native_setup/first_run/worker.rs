use super::*;

const COOL_OFF: Duration = Duration::from_secs(3);
fn local_busy(s: &ControlService, app: &AppState) -> bool {
    let q = s.voice.queue_status();
    q["running"] == true
        || q["pending"].as_u64().unwrap_or(0) > 0
        || s.drawing
            .upgrade()
            .is_some_and(|d| d.gpu.foreground_work_pending())
        || app
            .tasks
            .as_ref()
            .is_some_and(|t| t.foreground_media_pending())
}
fn retryable(code: &str) -> bool {
    matches!(
        code,
        "DOWNLOAD_FAILED"
            | "DOWNLOAD_RETRYABLE_HTTP"
            | "DOWNLOAD_TIMEOUT"
            | "UPSTREAM_TIMEOUT"
            | "CONNECT_ERROR"
            | "MEDIA_NETWORK"
    )
}
impl ControlService {
    pub(super) fn kick_first_run(self: &Arc<Self>, app: AppState) {
        let mut i = self.first_run.inner.lock().unwrap();
        if i.worker {
            self.first_run.wake.notify_one();
            return;
        }
        if i.fault.is_some()
            || !i.entered
            || i.saved.workspace.is_empty()
            || (!i.saved.rows.iter().any(|r| r.operation.is_some())
                && (i.saved.paused || !i.saved.rows.iter().any(Row::pending)))
        {
            return;
        }
        i.worker = true;
        drop(i);
        let s = self.clone();
        self.tasks.spawn(async move {
            let mut quiet=Instant::now(); let mut last_plan=Instant::now()-Duration::from_secs(60);
            loop {
                if s.shutdown.is_cancelled(){break;}
                let foreground=local_busy(&s,&app);
                if foreground { quiet=Instant::now(); }
                let yield_to_user=foreground || quiet.elapsed()<COOL_OFF || app.host.check_available().is_err();
                let (active,paused,fault,workspace,next,preferred)={
                    let mut i=s.first_run.inner.lock().unwrap();
                    let active=i.saved.rows.iter().find(|r|r.operation.is_some()).cloned();
                    if active.is_none() && (i.fault.is_some() || i.saved.paused || !i.saved.rows.iter().any(Row::pending)) {
                        i.worker=false;i.reason=if i.fault.is_some(){"storage-error"}else if i.saved.paused{"paused"}else{"settled"};
                        i.progress=None;return;
                    }
                    let next=i.saved.rows.iter().find(|r|r.pending() && r.next_at<=now()).cloned();
                    let preferred=next.as_ref().map(|r|r.key.clone());
                    (active,i.saved.paused,i.fault.is_some(),i.saved.workspace.clone(),next,preferred)
                };
                let mut delay=Duration::from_secs(2);
                let step=if let Some(r)=active {
                    delay=Duration::from_millis(350);
                    let why=if fault{"队列记录不可写"}else if paused{"用户暂停"}else if yield_to_user{"前台任务优先"}
                        else if preferred.as_deref().is_some_and(|k|k!=r.key){"优先下载其他单项"}else{""};
                    s.poll_first_run(&app,&r,why).await
                } else if yield_to_user {
                    s.first_run.inner.lock().unwrap().reason="foreground";Ok(())
                } else if let Some(r)=next {
                    let waiting={let i=s.first_run.inner.lock().unwrap();i.ready!=Some(true)};
                    if waiting && last_plan.elapsed()<Duration::from_secs(20){Ok(())}else{
                        last_plan=Instant::now();
                        match s.first_run_plan(&app,false).await {
                            Ok(plan) if plan["identity"]!=workspace => s.block_row(&r.key,"工作区或清单已改变，请重新审阅"),
                            Ok(plan) if plan["ready"]!=true => {s.first_run.inner.lock().unwrap().reason="waiting-minimal"; Ok(())}
                            Ok(plan) => s.dispatch_first_run(&app,&plan,&r).await,
                            Err(e) => { s.first_run.inner.lock().unwrap().reason="check-failed";s.fail_row(&r.key,&e) }
                        }
                    }
                } else {s.first_run.inner.lock().unwrap().reason="backoff";Ok(())};
                if let Err(e)=step {
                    eprintln!("first-run queue: {}",e.code);
                    // Stop rather than launch a second transfer without a durable record.
                    let mut i=s.first_run.inner.lock().unwrap();
                    if i.fault.is_none(){i.fault=Some(e.message);}
                    i.worker=false;
                    if let Some(r)=i.saved.rows.iter().find(|r|r.operation.is_some()).cloned(){
                        drop(i);let _=s.first_run_receipt(&app,&r,true);
                    }
                    return;
                }
                tokio::select!{_=s.shutdown.cancelled()=>break,_=s.first_run.wake.notified()=>{},_=tokio::time::sleep(delay)=>{}}
            }
            s.first_run.inner.lock().unwrap().worker=false;
        });
    }
    fn update_row(&self, key: &str, f: impl FnOnce(&mut Row)) -> Result<()> {
        self.first_run.edit(|save| {
            let r = save
                .rows
                .iter_mut()
                .find(|r| r.key == key)
                .ok_or_else(|| state_error("队列已改变"))?;
            f(r);
            Ok(())
        })
    }
    fn block_row(&self, key: &str, why: &str) -> Result<()> {
        self.update_row(key, |r| {
            r.status = Phase::Blocked;
            r.reason = why.chars().take(400).collect();
            r.operation = None;
            r.run = None;
        })
    }
    fn fail_row(&self, key: &str, e: &ApiError) -> Result<()> {
        if matches!(e.code.as_str(), "CONTROL_BUSY" | "BUSY" | "SETUP_BUSY") {
            return self.update_row(key, |r| {
                r.status = Phase::Backoff;
                r.reason = "其他安装任务正在运行".into();
                r.operation = None;
                r.run = None;
                r.next_at = now() + 5_000;
            });
        }
        self.update_row(key, |r| {
            r.operation = None;
            r.run = None;
            r.attempts = r.attempts.saturating_add(1).min(5);
            r.reason = format!(
                "{}：{}",
                e.code,
                e.message.chars().take(350).collect::<String>()
            );
            if retryable(&e.code) && r.attempts < 5 {
                r.status = Phase::Backoff;
                r.next_at = now() + 15_000 * (1u64 << (r.attempts - 1));
            } else {
                r.status = Phase::Blocked;
                r.next_at = 0;
            }
        })
    }
    async fn dispatch_first_run(
        self: &Arc<Self>,
        app: &AppState,
        plan: &Value,
        r: &Row,
    ) -> Result<()> {
        let Some(offer) = plan["deferred"]
            .as_array()
            .and_then(|a| a.iter().find(|o| o["key"] == r.key))
        else {
            return self.block_row(&r.key, "此版本已不提供该资源");
        };
        if offer["review"] != r.pin || offer["selectable"] != true {
            return self.block_row(&r.key, "来源、目录或设备条件已变化，请重新审阅");
        }
        if offer["ready"] == true {
            return self.update_row(&r.key, |r| {
                r.status = Phase::Complete;
                r.reason.clear();
            });
        }
        if app.host.check_available().is_err() || local_busy(self, app) {
            return Ok(());
        }
        let id = uuid::Uuid::new_v4().to_string();
        // Recheck the current decision under the same lock that persists intent.
        let reserved = self.first_run.edit(|save| {
            if save.paused
                || save.rows.iter().any(|r| r.operation.is_some())
                || save
                    .rows
                    .iter()
                    .find(|r| r.pending() && r.next_at <= now())
                    .is_none_or(|n| n.key != r.key || n.pin != r.pin)
            {
                return Ok(false);
            }
            let n = save.rows.iter_mut().find(|n| n.key == r.key).unwrap();
            n.status = Phase::Running;
            n.operation = Some(id.clone());
            n.run = Some(self.instance_id.clone());
            n.reason.clear();
            Ok(true)
        })?;
        if !reserved {
            return Ok(());
        }
        self.first_run.inner.lock().unwrap().reason = "syncing";
        let (kind, asset) = r.key.split_once(':').unwrap_or(("", ""));
        let request = Request {
            reviewed: true,
            plan_id: plan["image"]["planId"]
                .as_str()
                .unwrap_or_default()
                .to_owned(),
            model_id: Some(asset.into()),
            workspace_path: self.config.ai_workspace_root.clone(),
            operation_id: Some(id.clone()),
            hf_token: None,
            checkpoint_path: None,
            resource_root: None,
            local_video_import: false,
        };
        let result = match kind {
            "model" => self.start_native_setup(request, true).await,
            "resource" => {
                // Use the root tied to the reviewed item. The installer independently
                // compares it to the live configuration before admitting the write.
                let root = offer["root"]
                    .as_str()
                    .ok_or_else(|| state_error("缺少已审阅的资源目录"))?;
                image_resources::download(
                    Extension(self.clone()),
                    Json(Request {
                        resource_root: Some(root.into()),
                        ..request
                    }),
                )
                .await
                .map(|v| v.0)
            }
            "media" => {
                if let Some(media) = &app.media_packs {
                    media
                        .start_reviewed_pack(asset, &r.pin, &id)
                        .await
                        .map_err(|(c, m)| ApiError::new(409, c, m))
                } else {
                    Err(state_error("素材服务未启用"))
                }
            }
            _ => Err(ApiError::invalid("未知扩展类别")),
        };
        if let Err(e) = result {
            // A native journal record is authoritative even if acknowledgement failed.
            if kind == "media" || self.journal_operation(Some(&id))?.is_none() {
                self.fail_row(&r.key, &e)?;
            }
        }
        Ok(())
    }
    fn first_run_receipt(&self, app: &AppState, r: &Row, stop: bool) -> Result<Option<Value>> {
        let Some(id) = r.operation.as_deref() else {
            return Ok(None);
        };
        if r.key.starts_with("media:") {
            return Ok(app
                .media_packs
                .as_ref()
                .and_then(|m| m.background_task(id, stop)));
        }
        let live = self
            .state
            .lock()
            .unwrap()
            .operation
            .as_ref()
            .filter(|o| o["id"] == id)
            .cloned();
        let mut op = match live {
            Some(o) => Some(o),
            None => self.journal_operation(Some(id))?,
        };
        if let Some(o) = op.as_mut() {
            if stop && o["status"] == "running" {
                let state = self.state.lock().unwrap();
                if state.operation.as_ref().is_some_and(|v| {
                    v["id"] == id && v["status"] == "running" && v["cancelAllowed"] != false
                }) && let Some(token) = self.environment_cancel.lock().unwrap().as_ref()
                {
                    token.cancel();
                }
            }
            o["state"] = o["status"].clone();
            o["bytes"] = o["downloadedBytes"].clone();
            o["total"] = o["totalBytes"].clone();
        }
        Ok(op)
    }
    async fn poll_first_run(self: &Arc<Self>, app: &AppState, r: &Row, why: &str) -> Result<()> {
        let receipt = self.first_run_receipt(app, r, !why.is_empty())?;
        let Some(op) = receipt else {
            if r.run.as_deref() != Some(self.instance_id.as_str()) {
                // This process owns the exclusive operation journal. A pre-admission
                // crash or volatile media job can now be safely reconciled against inventory.
                return self.update_row(&r.key, |r| {
                    r.status = Phase::Queued;
                    r.reason = "重新核对上次下载；保留已有文件".into();
                    r.operation = None;
                    r.run = None;
                    r.next_at = now() + 3_000;
                });
            }
            return self.block_row(&r.key, "操作回执无法确认，未自动重发；请检查资源后重试");
        };
        {
            let mut i = self.first_run.inner.lock().unwrap();
            i.progress = Some(
                json!({"key":r.key,"bytes":op["bytes"].as_u64().unwrap_or(0),"total":op["total"].as_u64().unwrap_or(0)}),
            );
            i.reason = if why.is_empty() {
                "syncing"
            } else {
                "yielding"
            };
        }
        match op["state"].as_str() {
            Some("running" | "cancelling") => {
                if r.status != Phase::Yielding && !why.is_empty() {
                    self.update_row(&r.key, |r| {
                        r.status = Phase::Yielding;
                        r.reason = why.into();
                    })?;
                }
                Ok(())
            }
            Some("completed") => self.update_row(&r.key, |r| {
                r.status = Phase::Complete;
                r.reason.clear();
                r.next_at = 0;
                r.operation = None;
                r.run = None;
            }),
            Some("cancelled" | "failed")
                if op["cancelled"] == true
                    || op["state"] == "cancelled"
                    || op["interrupted"] == true =>
            {
                let ours =
                    r.status == Phase::Yielding || !why.is_empty() || op["interrupted"] == true;
                self.update_row(&r.key, |r| {
                    r.status = if ours { Phase::Queued } else { Phase::Blocked };
                    r.reason = if ours {
                        "已让路，保留断点"
                    } else {
                        "下载已手动取消"
                    }
                    .into();
                    r.operation = None;
                    r.run = None;
                    r.next_at = now() + 3_000;
                })
            }
            Some("failed") => {
                let msg = op["error"].as_str().unwrap_or("未取得有效安装回执");
                let code = op["errorCode"].as_str().unwrap_or_else(|| {
                    if ["连接", "超时", "HTTP 5", "HTTP 429"]
                        .iter()
                        .any(|s| msg.contains(s))
                    {
                        "MEDIA_NETWORK"
                    } else {
                        "INSTALL_FAILED"
                    }
                });
                self.fail_row(&r.key, &ApiError::new(502, code, msg))
            }
            _ => self.block_row(&r.key, "未知的操作状态；未自动重发"),
        }
    }
}
