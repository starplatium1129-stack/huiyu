use super::*;
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use sha2::{Digest, Sha256};
use uuid::Uuid;

const RECEIPT_TTL_MS: i64 = 24 * 60 * 60 * 1000;
const UPLOAD_LEASE_MS: i64 = 2 * 60 * 1000;
const RECEIPT_LIMIT: i64 = 4096;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct SendBody {
    request_key: String,
    conversation_id: String,
    text: Option<String>,
    mention_sender_id: Option<String>,
    image: Option<attachment::EncodedFile>,
    audio: Option<attachment::EncodedFile>,
}

enum Payload {
    Text(String),
    Media(attachment::Attachment),
}

async fn target(app: &AppState, mailbox: &Mailbox, id: &str) -> Result<Target> {
    let settings = mailbox.settings(app).await?;
    if !settings.muse_proactive {
        return Err(ApiError::new(
            403,
            "QQ_MUSE_PROACTIVE_DISABLED",
            "请先在绘遇的 QQ 设置中允许 Muse 主动发送",
        ));
    }
    mailbox
        .targets(&settings)
        .into_iter()
        .find(|item| item.conversation_id == id)
        .ok_or_else(|| ApiError::new(403, "QQ_MUSE_TARGET", "此会话未授权给 Muse"))
}

pub(super) async fn send(app: &AppState, mailbox: &Mailbox, body: SendBody) -> Result<Json<Value>> {
    let key = Uuid::parse_str(&body.request_key)
        .map_err(|_| ApiError::invalid("主动发送需要 UUID 格式的 requestKey"))?
        .to_string();
    let id = body.conversation_id;
    let scope = target(app, mailbox, &id).await?.scope;
    let mention_sender_id = body.mention_sender_id.as_deref();
    if mention_sender_id.is_some() && (scope != QqScope::Group || body.text.is_none()) {
        return Err(ApiError::invalid("群聊 @ 成员时请同时提交文字").not_accepted());
    }
    let payload = match (body.text, body.image, body.audio) {
        (Some(text), None, None) if !text.trim().is_empty() && text.chars().nth(1600).is_none() => {
            Payload::Text(text)
        }
        (None, Some(image), None) => Payload::Media(image.decode(MediaKind::Image)?),
        (None, None, Some(audio)) => Payload::Media(audio.decode(MediaKind::Audio)?),
        _ => {
            return Err(ApiError::invalid(
                "每次请发送 1 到 1600 字的文字、一张图片或一段语音",
            ));
        }
    };
    let (kind, data) = match &payload {
        Payload::Text(text) => ("text", text.as_bytes()),
        Payload::Media(file) => (file.kind.name(), file.bytes.as_ref()),
    };
    let history_text = match &payload {
        Payload::Text(text) => Some(text.clone()),
        _ => None,
    };
    let digest = hex::encode(Sha256::digest(data));
    // Keep the original fingerprint for existing text and media receipts.
    let fingerprint = crate::storage::json_fingerprint(&match mention_sender_id {
        Some(sender_id) => json!([id, kind, digest, sender_id]),
        None => json!([id, kind, digest]),
    });
    let storage = app
        .host
        .storage()
        .filter(|s| s.runtime_epoch() == mailbox.epoch)
        .ok_or_else(expired)?;
    let principal = principal(app).ok_or_else(expired)?;
    let file = state_path(
        app,
        &storage,
        &principal,
        &json!(["qq", "muse-outbox", mailbox.api.app_id]),
    )
    .with_extension("sqlite3");
    let receipt = Receipt {
        file,
        key: key.clone(),
        fingerprint,
        attempt: Uuid::new_v4().to_string(),
    };
    let confirmed =
        Json(json!({"ok":true,"requestKey":key,"conversationId":id,"status":"sent","kind":kind}));
    let live = Mailbox::current(app)?;
    if !std::ptr::eq(mailbox, live.as_ref()) {
        return Err(expired());
    }
    if matches!(receipt.claim().await?, Claim::Sent) {
        return Ok(confirmed);
    }

    // Uploads use srv_send_msg=false. They can safely be retried until we begin a message POST.
    let prepared = async {
        let message = match payload {
            Payload::Text(text) => mailbox.text_message(scope, &id, &text, mention_sender_id)?,
            Payload::Media(file) => {
                let bound = target(app, mailbox, &id).await?;
                let destination = Destination {
                    scope: bound.scope,
                    id: &bound.id,
                };
                let file_info = tokio::select! {
                    biased;
                    _ = mailbox.cancel.cancelled() => return Err(expired()),
                    result = file.upload(mailbox, destination) => result?,
                };
                json!({"msg_type":7,"media":{"file_info":file_info}})
            }
        };
        Ok((message, app.host.admit_owned()?))
    }
    .await;
    let (message, admission) = match prepared {
        Ok(value) => value,
        Err(error) => {
            receipt.transition("preparing", "retry").await?;
            return Err(error);
        }
    };
    let app = app.clone();
    // Once a message POST is possible, keep processing its acknowledgement if the HTTP caller leaves.
    tokio::spawn(async move {
        let _admission = admission;
        receipt.transition("preparing", "sending").await?;
        let result = async {
            let bound = target(&app, &live, &id).await.map_err(ApiError::not_accepted)?;
            if live.cancel.is_cancelled() {
                return Err(expired().not_accepted());
            }
            let destination = Destination { scope: bound.scope, id: &bound.id };
            tokio::select! {
                biased;
                _ = live.cancel.cancelled() => Err(uncertain()),
                result = tokio::time::timeout(Duration::from_secs(75), live.api.proactive(destination, message)) => {
                    result.map_err(|_| uncertain())?
                }
            }
        }.await;
        match result {
            Ok(()) => {
                receipt.transition("sending", "sent").await.map_err(|_| uncertain())?;
                live.remember_sent(scope, &id, kind, history_text.as_deref()).await;
                eprintln!("Muse 主动发送已获 QQ 确认");
                Ok(())
            }
            Err(error) if error.submission_not_accepted => {
                receipt.transition("sending", "retry").await?;
                Err(error)
            }
            Err(_) => Err(uncertain()),
        }
    }).await.map_err(|_| uncertain())??;
    Ok(confirmed)
}

fn uncertain() -> ApiError {
    ApiError::new(
        409,
        "QQ_MUSE_SEND_UNCERTAIN",
        "发送已开始，尚未取得可复用的 QQ 回执。请用原编号和原内容再查，勿换编号重发",
    )
}

enum Claim {
    Prepare,
    Sent,
}

#[derive(Clone)]
struct Receipt {
    file: PathBuf,
    key: String,
    fingerprint: String,
    attempt: String,
}

impl Receipt {
    async fn db<T: Send + 'static>(
        &self,
        work: impl FnOnce(&mut Connection, &Receipt) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let receipt = self.clone();
        tokio::task::spawn_blocking(move || {
            let mut db = Connection::open(&receipt.file)?;
            db.busy_timeout(Duration::from_secs(3))?;
            db.execute_batch("PRAGMA synchronous=FULL")?;
            work(&mut db, &receipt)
        })
        .await
        .map_err(|_| ApiError::new(503, "QQ_MUSE_RECEIPTS", "主动发送收据暂不可用"))?
    }

    async fn claim(&self) -> Result<Claim> {
        self.db(|db, receipt| {
            db.execute_batch("CREATE TABLE IF NOT EXISTS deliveries (
                request_key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, attempt TEXT NOT NULL,
                state TEXT NOT NULL, preparing_until INTEGER NOT NULL, expires_at INTEGER NOT NULL
            ) WITHOUT ROWID")?;
            let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let now = crate::host::now_ms() as i64;
            // A request in `sending` has no QQ idempotency key. Keep its receipt
            // beyond the normal retention window: QQ may accept the POST after our
            // timeout, and deleting it would let a same-key retry send a duplicate.
            tx.execute(
                "DELETE FROM deliveries WHERE expires_at <= ?1 AND state IN ('sent','retry','preparing')",
                [now],
            )?;
            let prior: Option<(String, String, i64)> = tx.query_row(
                "SELECT fingerprint, state, preparing_until FROM deliveries WHERE request_key = ?1",
                [&receipt.key], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))
            ).optional()?;
            if let Some((fingerprint, state, lease)) = prior {
                if fingerprint != receipt.fingerprint {
                    return Err(ApiError::new(409, "QQ_MUSE_SEND_CONFLICT", "此编号已用于其他内容或会话"));
                }
                match state.as_str() {
                    "sent" => return Ok(Claim::Sent),
                    "preparing" if lease > now => {
                        return Err(ApiError::new(409, "QQ_MUSE_SEND_PENDING", "正在准备此次发送，请稍后沿用原编号查询"));
                    }
                    "retry" | "preparing" => {}
                    // No reliable QQ deduplication key exists for a proactive POST.
                    // A crash, cancellation, or ambiguous response leaves this row in sending.
                    _ => return Err(uncertain()),
                }
            } else {
                let count: i64 = tx.query_row("SELECT COUNT(*) FROM deliveries", [], |r| r.get(0))?;
                if count >= RECEIPT_LIMIT {
                    return Err(ApiError::new(429, "QQ_MUSE_OUTBOX_FULL", "24 小时内的主动发送收据已满，请稍后再发"));
                }
            }
            tx.execute("INSERT INTO deliveries(request_key,fingerprint,attempt,state,preparing_until,expires_at)
                VALUES (?1,?2,?3,'preparing',?4,?5)
                ON CONFLICT(request_key) DO UPDATE SET attempt=excluded.attempt, state='preparing',
                    preparing_until=excluded.preparing_until, expires_at=excluded.expires_at",
                params![receipt.key, receipt.fingerprint, receipt.attempt, now + UPLOAD_LEASE_MS, now + RECEIPT_TTL_MS])?;
            tx.commit()?;
            Ok(Claim::Prepare)
        }).await
    }

    async fn transition(&self, previous: &'static str, next: &'static str) -> Result<()> {
        self.db(move |db, receipt| {
            let changed = db.execute(
                "UPDATE deliveries SET state=?1, expires_at=?2
                 WHERE request_key=?3 AND attempt=?4 AND state=?5",
                params![
                    next,
                    crate::host::now_ms() as i64 + RECEIPT_TTL_MS,
                    receipt.key,
                    receipt.attempt,
                    previous
                ],
            )?;
            if changed == 1 {
                Ok(())
            } else {
                Err(ApiError::new(
                    409,
                    "QQ_MUSE_SEND_PENDING",
                    "该次尝试已更新，请用原编号和原内容查询",
                ))
            }
        })
        .await
    }
}

pub(super) mod ingest {
    use super::super::*;

    const GROUP_MEMBER_LIMIT: usize = 512;

    impl Mailbox {
        fn remember_group_member(&self, entry: &Entry) {
            let mut members = self.group_members.lock().unwrap();
            if let Some(index) = members.iter().position(|member| {
                member.conversation_id == entry.conversation_id && member.sender_id == entry.sender_id
            }) {
                members.remove(index);
            }
            if members.len() >= GROUP_MEMBER_LIMIT {
                members.pop_front();
            }
            members.push_back(GroupMember {
                conversation_id: entry.conversation_id.clone(),
                sender_id: entry.sender_id.clone(),
                openid: entry.sender_openid.clone(),
            });
        }

        async fn enqueue(
            self: &Arc<Self>,
            app: &AppState,
            message: &Message,
            question: &str,
            settings: &Settings,
            tasks: &mut tokio::task::JoinSet<()>,
        ) -> Option<&'static str> {
            match &self.route {
                Route::Invalid => {
                    message.muse_filtered("invalid_route");
                    return Some(
                        "Muse 虚拟机配置无效，请机主检查 muse-qq-vm.json 后重新保存 QQ 连接。",
                    );
                }
                Route::Pull if !crate::images::remote::listening() => {
                    message.muse_filtered("listener_disabled");
                    return Some("Muse 接口尚未启动。请机主在绘遇的原生绘图设置里开启「允许连接」。");
                }
                _ => {}
            }
            if self.entries().iter().any(|entry| {
                entry.message_id == message.id
                    && entry.scope == message.scope
                    && entry.target == message.target
            }) {
                message.muse_filtered("duplicate");
                return None;
            }
            let expires_at = message.received_at + message.scope.reply_window_ms();
            if expires_at <= crate::host::now_ms() {
                message.muse_filtered("expired");
                return None;
            }
            let conversation_id = self.api.conversation_id(message.scope, &message.target);
            let sender_id = muse_sender_id(&conversation_id, &message.member);
            let nickname = message.nickname.clone().or_else(|| {
                let names = match &self.route {
                    Route::Vm(endpoint) => &endpoint.callback.names,
                    Route::VmPoll(endpoint) => &endpoint.names,
                    _ => return None,
                };
                let name = names.get(&message.target)?.get(&message.member)?.trim();
                (!name.is_empty()).then(|| name.chars().take(128).collect())
            });
            let query = lookup::explicit_query(question).map(str::to_owned);
            let mut entry = Entry {
                key: uuid::Uuid::new_v4().to_string(),
                target: message.target.clone(),
                scope: message.scope,
                ambient: message.ambient,
                sender_openid: message.member.clone(),
                nickname,
                sender_role: message.group_role.unwrap_or("unknown"),
                timestamp: message.sent_at.unwrap_or(message.received_at),
                message_id: message.id.clone(),
                conversation_id,
                sender_id,
                question: question.to_owned(),
                recent_messages: Vec::new(),
                images: message.images.clone(),
                drawing_allowed: !message.ambient && match message.scope {
                    QqScope::Group => settings.group_drawing,
                    QqScope::Private => settings.drawing,
                },
                search: query.as_ref().map(|_| OnceLock::new()),
                attach_nene: matches!(self.route, Route::VmPoll(_))
                    && attachment::requests_nene_photo(question, &settings.character),
                expires_at,
                arrived_at: message.arrived_at,
                listed: AtomicBool::new(false),
                send_attempted: AtomicBool::new(false),
                delivery: AsyncMutex::default(),
            };
            if entry.scope == QqScope::Group {
                self.remember_group_member(&entry);
            }
            entry.recent_messages = self
                .history
                .receive(&entry, settings.muse_context_limit)
                .await;
            let mut entries = self.entries();
            let now = crate::host::now_ms();
            if self.cancel.is_cancelled() || entry.expires_at <= now {
                message.muse_filtered("closed_or_expired");
                return None;
            }
            if entries.len() >= INBOX_LIMIT * 8 {
                entries.retain(|entry| entry.expires_at > now);
            }
            if entries.len() >= INBOX_LIMIT
                && (entries.len() >= INBOX_LIMIT * 8
                    || entries
                        .iter()
                        .filter(|e| e.expires_at > now)
                        .filter(|e| e.delivery.try_lock().map_or(true, |d| !e.done(&d)))
                        .count()
                        >= INBOX_LIMIT)
            {
                message.muse_filtered("inbox_full");
                return Some("Muse 正在处理较多消息，请稍后再发。");
            }
            let entry = Arc::new(entry);
            entries.push_back(entry.clone());
            drop(entries);
            eprintln!(
                "QQ Muse stage=enqueued msg={} requestKey={} recentMessages={} searchPending={}",
                message_tag(&message.id),
                entry.key,
                entry.recent_messages.len(),
                query.is_some()
            );
            if query.is_none() {
                self.inbox_changed.send_replace(());
            }
            if query.is_some() || matches!(&self.route, Route::Vm(_)) {
                let mailbox = self.clone();
                let app = app.clone();
                tasks.spawn(async move {
                    if let (Some(query), Some(search)) = (query, &entry.search) {
                        let result = lookup::run(&app, &mailbox, Some(&entry), &query)
                            .await
                            .unwrap_or_else(|e| json!({"ok":false,"error":e.message}));
                        let _ = search.set(result);
                        entry.trace("search_ready");
                        mailbox.inbox_changed.send_replace(());
                    }
                    if let Route::Vm(endpoint) = &mailbox.route {
                        endpoint.forward(&app, &mailbox, &entry).await;
                    }
                });
            }
            None
        }
    }

    // Read the binding at intake so unbinding takes effect even while the group chat
    // worker is waiting for a model or delivering a batch of images.
    pub(in crate::companion_channels::qq) async fn process(
        app: &AppState,
        storage: &Storage,
        principal: &str,
        api: &Api,
        mut inbox: mpsc::Receiver<Message>,
    ) {
        let mut forwarding = tokio::task::JoinSet::new();
        let mut members = members::Directory::default();
        loop {
            let mut message = tokio::select! {
                Some(_) = forwarding.join_next(), if !forwarding.is_empty() => continue,
                next = inbox.recv() => match next { Some(message) => message, None => break },
            };
            let notice = {
                let lock = app.channels.write.lock().await;
                let Ok(Some(settings)) = read_bot_by_app_id(app, storage, principal, &api.app_id).await
                else {
                    message.muse_filtered("settings_unavailable");
                    continue;
                };
                if !is_current(app, storage) || !settings.enabled {
                    message.muse_filtered("connection_changed");
                    continue;
                }
                if !allows(&settings, message.destination()) {
                    message.muse_filtered("unbound");
                    continue;
                }
                if message.ambient && !settings.group_muse_all {
                    message.muse_filtered("ambient_disabled");
                    continue;
                }
                if !settings.muse_for(message.scope, &message.target) {
                    message.muse_filtered("muse_disabled");
                    Some("这个对话还没有启用 Muse。可以请机主在绘遇的 QQ 连接设置里开启。")
                } else if message.text.is_empty() {
                    message.muse_filtered("missing_question");
                    Some("请 @ 我并写上问题，例如「今天画什么好？」。")
                } else if message.text.chars().nth(1600).is_some() {
                    message.muse_filtered("text_too_long");
                    Some("Muse 每条提问最多 1600 字，请分开发送。")
                } else {
                    match Mailbox::current(app) {
                        Ok(mailbox) => {
                            drop(lock);
                            members.enrich(api, &mut message).await;
                            if mailbox.cancel.is_cancelled() {
                                message.muse_filtered("connection_changed");
                                continue;
                            }
                            mailbox
                                .enqueue(app, &message, &message.text, &settings, &mut forwarding)
                                .await
                        }
                        Err(_) => {
                            message.muse_filtered("mailbox_unavailable");
                            Some("Muse 群聊连接正在更新，请稍后再发。")
                        }
                    }
                }
            };
            if let Some(notice) = notice
                && !message.ambient
            {
                let _ = api.text(message.destination(), &message.id, notice).await;
            }
        }
    }
}


#[cfg(test)]
mod tests {
    use super::*;

    fn receipt(path: &std::path::Path, key: &str, attempt: &str) -> Receipt {
        Receipt {
            file: path.to_owned(),
            key: key.to_owned(),
            fingerprint: "fingerprint".into(),
            attempt: attempt.to_owned(),
        }
    }

    async fn seed(
        receipt: &Receipt,
        state: &'static str,
        preparing_until: i64,
        expires_at: i64,
    ) {
        receipt
            .db(move |db, receipt| {
                db.execute_batch(
                    "CREATE TABLE IF NOT EXISTS deliveries (
                        request_key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, attempt TEXT NOT NULL,
                        state TEXT NOT NULL, preparing_until INTEGER NOT NULL, expires_at INTEGER NOT NULL
                    ) WITHOUT ROWID",
                )?;
                db.execute(
                    "INSERT INTO deliveries(request_key,fingerprint,attempt,state,preparing_until,expires_at)
                     VALUES (?1,?2,?3,?4,?5,?6)",
                    rusqlite::params![
                        receipt.key,
                        receipt.fingerprint,
                        receipt.attempt,
                        state,
                        preparing_until,
                        expires_at,
                    ],
                )?;
                Ok(())
            })
            .await
            .expect("seed receipt");
    }

    #[tokio::test]
    async fn ambiguous_sending_receipt_survives_ttl_and_blocks_reentry() {
        let directory = tempfile::tempdir().expect("temporary receipt directory");
        let path = directory.path().join("receipts.sqlite3");
        let original = receipt(&path, "request-key", "original-attempt");
        seed(&original, "sending", 0, 0).await;

        let retry = receipt(&path, "request-key", "retry-attempt");
        let result = retry.claim().await;
        let error = match result {
            Err(error) => error,
            Ok(_) => panic!("an ambiguous sending receipt must not be reclaimed"),
        };
        assert_eq!(error.code, "QQ_MUSE_SEND_UNCERTAIN");
    }

    #[tokio::test]
    async fn expired_preparing_lease_replaces_attempt_and_fences_stale_transition() {
        let directory = tempfile::tempdir().expect("temporary receipt directory");
        let path = directory.path().join("receipts.sqlite3");
        let stale = receipt(&path, "request-key", "stale-attempt");
        seed(
            &stale,
            "preparing",
            0,
            crate::host::now_ms() as i64 + RECEIPT_TTL_MS,
        )
        .await;

        let fresh = receipt(&path, "request-key", "fresh-attempt");
        assert!(matches!(fresh.claim().await, Ok(Claim::Prepare)));
        let result = stale.transition("preparing", "sending").await;
        let error = match result {
            Err(error) => error,
            Ok(()) => panic!("stale attempt must be fenced after lease replacement"),
        };
        assert_eq!(error.code, "QQ_MUSE_SEND_PENDING");
    }
}
