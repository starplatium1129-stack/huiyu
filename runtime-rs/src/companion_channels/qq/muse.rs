use super::*;
use replies::attachment;
mod history;
mod http;
use outbox::ingest;
mod outbox;
mod replies;
use http::vm;
use crate::chat::muse::tailnet;
use axum::{Json, Router, extract::State};
use http::{Channel, operations};
pub(crate) use http::{router, tailnet_router};
pub(super) use ingest::process;
use replies::{expired, reply_window};
use std::{
    collections::VecDeque,
    sync::{
        OnceLock,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
};
use tokio::sync::{Semaphore, watch};

const INBOX_LIMIT: usize = 128;
const EXPIRED_REPLY_GRACE_MS: u64 = 120_000;
// Leave space for inbox operations and the JSON envelope in the relay's 2 MiB response.
const INBOX_ITEMS_BYTES: usize = 2 * 1024 * 1024 - 16 * 1024;
const MESSAGE_JSON_LIMIT: usize = 4 * 1024 * 1024 + 64 * 1024;

pub(in crate::companion_channels) struct Mailbox {
    epoch: String,
    api: Arc<Api>,
    cancel: CancellationToken,
    entries: Mutex<VecDeque<Arc<Entry>>>,
    group_members: Mutex<VecDeque<GroupMember>>,
    history: history::History,
    inbox_changed: watch::Sender<()>,
    poll_slots: Semaphore,
    last_poll: AtomicU64,
    route: Route,
}

enum Route {
    Pull,
    Vm(vm::Endpoint),
    VmPoll(vm::PeerConfig),
    Invalid,
}

type Nicknames = HashMap<String, HashMap<String, String>>;

struct GroupMember {
    conversation_id: String,
    sender_id: String,
    openid: String,
}

struct Entry {
    key: String,
    message_id: String,
    target: String,
    scope: QqScope,
    ambient: bool,
    sender_openid: String,
    nickname: Option<String>,
    sender_role: &'static str,
    timestamp: u64,
    conversation_id: String,
    sender_id: String,
    question: String,
    recent_messages: Vec<Arc<Value>>,
    images: Vec<Value>,
    drawing_allowed: bool,
    search: Option<OnceLock<Value>>,
    attach_nene: bool,
    expires_at: u64,
    arrived_at: Instant,
    listed: AtomicBool,
    send_attempted: AtomicBool,
    delivery: AsyncMutex<Delivery>,
}

#[derive(Default)]
struct Delivery {
    text: Option<TextDelivery>,
    confirmed: bool,
    media: Option<attachment::MediaDelivery>,
    needs_media: bool,
    skipped: bool,
}

#[derive(PartialEq, Eq)]
struct TextAnswer {
    text: String,
    mention_sender_id: Option<String>,
}

struct TextDelivery {
    answer: TextAnswer,
    message: Value,
}

struct Target {
    conversation_id: String,
    scope: QqScope,
    id: String,
    label: String,
}

fn scope_name(scope: QqScope) -> &'static str {
    match scope {
        QqScope::Group => "group",
        QqScope::Private => "private",
    }
}

impl Entry {
    fn trace(&self, stage: &str) {
        eprintln!(
            "QQ Muse stage={stage} requestKey={} sinceIngressMs={}",
            self.key,
            self.arrived_at.elapsed().as_millis()
        );
    }

    fn destination(&self) -> Destination<'_> {
        Destination {
            scope: self.scope,
            id: &self.target,
        }
    }

    fn sender_fields(&self) -> Value {
        json!({"senderId":self.sender_id,"senderNickname":self.nickname,
               "senderRole":(self.scope == QqScope::Group).then_some(self.sender_role)})
    }

    fn public_question(&self) -> Value {
        let mut item = self.sender_fields();
        item["requestKey"] = json!(self.key);
        item["conversationId"] = json!(self.conversation_id);
        item["scope"] = json!(scope_name(self.scope));
        item["ambient"] = json!(self.ambient);
        item["drawingAllowed"] = json!(self.drawing_allowed);
        if self.drawing_allowed {
            let group = self.scope == QqScope::Group;
            let agent = if group { super::group_drawing_agent(&self.conversation_id, &self.sender_openid) } else { "muse".into() };
            item["sharedDrawing"] = json!({
                "tool":"huiyu_drawing", "discover":"cli-anything-huiyu --json help invoke",
                "agent":agent, "scope":if group { Some(agent.as_str()) } else { None },
                "usage":"在已配置的绘图连接调用 --json invoke。逐次给子进程设置 HUIYU_CLI_AGENT，群内还须把 HUIYU_CLI_SCOPE 设置为 scope。"
            });
        }
        item["text"] = json!(self.question);
        item["timestamp"] = json!(self.timestamp);
        item["expiresAt"] = json!(self.expires_at);
        item["recentMessages"] = json!(self.recent_messages);
        if !self.images.is_empty() {
            item["attachments"] = json!(self.images);
        }
        if let Some(result) = self.search.as_ref().and_then(OnceLock::get) {
            // Older Muse clients only read text. Keep a short, attributed digest there too.
            item["userText"] = json!(self.question);
            item["text"] = json!(lookup::with_sources(&self.question, result));
            item["webSearch"] = result.clone();
        }
        item
    }

    fn vm_question(&self) -> Value {
        let mut item = self.public_question();
        if self.scope == QqScope::Group {
            item["groupOpenid"] = json!(self.target);
        } else {
            item["userOpenid"] = json!(self.target);
        }
        item["senderOpenid"] = json!(self.sender_openid);
        item["messageId"] = json!(self.message_id);
        item
    }

    fn done(&self, delivery: &Delivery) -> bool {
        delivery.skipped
            || delivery.media.as_ref().is_some_and(|media| media.confirmed)
            || (delivery.confirmed && !self.attach_nene && !delivery.needs_media)
    }
}

impl Mailbox {
    pub(super) async fn open(
        app: &AppState,
        storage: &Storage,
        principal: &str,
        settings: &Settings,
        api: Arc<Api>,
        cancel: &CancellationToken,
    ) -> Self {
        let route = match vm::load(&app.config.runtime_root).await {
            Ok(route) => route,
            Err(error) => {
                eprintln!("Muse 群聊虚拟机配置读取失败：{error}");
                Route::Invalid
            }
        };
        let history_path = state_path(
            app,
            storage,
            principal,
            &json!(["qq", "muse-history", api.app_id]),
        )
        .with_extension("sqlite3");
        let history =
            history::History::open(history_path, settings.muse_history_generation.clone()).await;
        Self {
            epoch: storage.runtime_epoch().to_owned(),
            api,
            cancel: cancel.child_token(),
            entries: Mutex::default(),
            group_members: Mutex::default(),
            history,
            inbox_changed: watch::Sender::new(()),
            poll_slots: Semaphore::new(4),
            last_poll: AtomicU64::new(0),
            route,
        }
    }

    fn vm_peer(&self) -> Option<tailnet::Peer> {
        match &self.route {
            Route::VmPoll(endpoint) => Some(endpoint.peer),
            Route::Vm(endpoint) => Some(endpoint.callback.peer),
            _ => None,
        }
    }

    pub(in crate::companion_channels) fn close(&self) {
        self.cancel.cancel();
        self.entries.lock().unwrap().clear();
    }

    pub(in crate::companion_channels) fn status(
        &self,
        app: &AppState,
        storage: &Storage,
    ) -> &'static str {
        if self.epoch != storage.runtime_epoch() || self.cancel.is_cancelled() {
            return "waiting";
        }
        match &self.route {
            Route::Vm(endpoint) => endpoint.status(),
            Route::Invalid => "vmConfigError",
            Route::Pull if !crate::images::remote::listening() => "remoteDisabled",
            Route::VmPoll(endpoint) if !tailnet::listening(app, endpoint.peer) => "vmUnavailable",
            Route::Pull | Route::VmPoll(_)
                if crate::host::now_ms().saturating_sub(self.last_poll.load(Ordering::Relaxed))
                    < 90_000 =>
            {
                "receiving"
            }
            Route::Pull | Route::VmPoll(_) => "waiting",
        }
    }

    fn require_pull(&self) -> Result<()> {
        match &self.route {
            Route::Pull => Ok(()),
            Route::Vm(_) => Err(ApiError::new(
                409,
                "QQ_MUSE_VM_ACTIVE",
                "此通道已改由绘遇向 Muse 虚拟机投递和取回回复",
            )),
            Route::VmPoll(_) => Err(ApiError::new(
                409,
                "QQ_MUSE_VM_POLL",
                "Muse 已改用笔记本的 Tailscale /qq/pending 和 /qq/replies",
            )),
            Route::Invalid => Err(ApiError::new(
                503,
                "QQ_MUSE_VM_CONFIG",
                "请检查本机 muse-qq-vm.json 配置",
            )),
        }
    }

    fn current(app: &AppState) -> Result<Arc<Self>> {
        app.host.check_available()?;
        let storage = app.host.storage();
        app.channels
            .muse_qq
            .lock()
            .unwrap()
            .as_ref()
            .filter(|mailbox| {
                !mailbox.cancel.is_cancelled()
                    && storage
                        .as_ref()
                        .is_some_and(|s| s.runtime_epoch() == mailbox.epoch)
            })
            .cloned()
            .ok_or_else(|| {
                ApiError::new(
                    409,
                    "QQ_MUSE_DISABLED",
                    "请在绘遇启用 QQ 连接，选择交给 Muse 的对话并保存",
                )
            })
    }

    async fn settings(&self, app: &AppState) -> Result<Settings> {
        let storage = app.host.storage().ok_or_else(expired)?;
        let principal = principal(app).ok_or_else(expired)?;
        let _lock = app.channels.write.lock().await;
        let current = Self::current(app)?;
        if !std::ptr::eq(self, current.as_ref()) {
            return Err(expired());
        }
        read_bot_by_app_id(app, &storage, &principal, &self.api.app_id)
            .await?
            .filter(|s| s.enabled)
            .ok_or_else(expired)
    }

    fn authorize_entry(&self, settings: &Settings, key: &str) -> Result<Arc<Entry>> {
        let entry = self.entry(key)?;
        if !settings.muse_for(entry.scope, entry.destination().id)
            || !allows(settings, entry.destination())
        {
            return Err(expired());
        }
        Ok(entry)
    }

    async fn authorized_entry(&self, app: &AppState, key: &str) -> Result<(Arc<Entry>, Settings)> {
        let entry = self.entry(key)?;
        let settings = self.settings(app).await?;
        if !settings.muse_for(entry.scope, entry.destination().id)
            || !allows(&settings, entry.destination())
        {
            return Err(expired());
        }
        Ok((entry, settings))
    }

    fn targets(&self, settings: &Settings) -> Vec<Target> {
        let mut targets = Vec::new();
        let mut add = |scope, id: &str, label: &str| {
            targets.push(Target {
                conversation_id: self.api.conversation_id(scope, id),
                scope,
                id: id.to_owned(),
                label: label.to_owned(),
            })
        };
        if settings.private_muse
            && let Some(owner) = &settings.owner
        {
            add(QqScope::Private, owner, "已绑定的私聊");
        }
        if settings.group_muse {
            for group in &settings.groups {
                add(QqScope::Group, &group.id, &group.label);
            }
        }
        targets
    }

    fn entries(&self) -> std::sync::MutexGuard<'_, VecDeque<Arc<Entry>>> {
        let mut entries = self.entries.lock().unwrap();
        let now = crate::host::now_ms();
        entries.retain(|item| item.expires_at.saturating_add(EXPIRED_REPLY_GRACE_MS) > now);
        entries
    }

    fn pending(&self, item: fn(&Entry) -> Value, record_listed: bool) -> Vec<Value> {
        let now = crate::host::now_ms();
        let ready: Vec<_> = self
            .entries()
            .iter()
            .filter(|entry| {
                entry.expires_at > now
                    && entry.search.as_ref().is_none_or(|s| s.get().is_some())
                    && entry
                        .delivery
                        .try_lock()
                        .is_ok_and(|delivery| !entry.done(&delivery))
            })
            .take(16)
            .cloned()
            .collect();
        let mut items = Vec::with_capacity(ready.len());
        let multiple = ready.len() > 1;
        let mut remaining = INBOX_ITEMS_BYTES;
        let mut encoded = Vec::new();
        for entry in ready {
            let value = item(&entry);
            if multiple {
                encoded.clear();
                serde_json::to_writer(&mut encoded, &value)
                    .expect("JSON value can be written to Vec");
                let bytes = encoded.len() + 1;
                if bytes > remaining && !items.is_empty() {
                    break;
                }
                remaining = remaining.saturating_sub(bytes);
            }
            if record_listed && !entry.listed.swap(true, Ordering::Relaxed) {
                entry.trace("inbox_listed");
            }
            items.push(value);
        }
        items
    }

    fn entry(&self, key: &str) -> Result<Arc<Entry>> {
        self.entries()
            .iter()
            .find(|entry| entry.key == key)
            .cloned()
            .ok_or_else(expired)
    }

    fn text_message(
        &self,
        scope: QqScope,
        conversation_id: &str,
        text: &str,
        mention_sender_id: Option<&str>,
    ) -> Result<Value> {
        let Some(sender_id) = mention_sender_id else {
            return Ok(json!({"msg_type":0,"content":text}));
        };
        if scope != QqScope::Group {
            return Err(ApiError::invalid("只能在 QQ 群聊中 @ 成员").not_accepted());
        }
        let members = self.group_members.lock().unwrap();
        let member = members
            .iter()
            .find(|member| {
                member.conversation_id == conversation_id && member.sender_id == sender_id
            })
            .ok_or_else(|| {
                ApiError::new(
                    400,
                    "QQ_MUSE_MENTION_UNKNOWN",
                    "这次连接还没有收到此成员在该群的发言",
                )
                .not_accepted()
            })?;
        // Keep any angle-bracket tags in the reply literal. Only the gateway inserts the mention.
        let escaped = text
            .replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;");
        let content = format!(r#"<qqbot-at-user id="{}" /> {escaped}"#, member.openid);
        Ok(json!({"msg_type":2,"markdown":{"content":content}}))
    }
}

pub(crate) async fn configured_peer(root: &Path) -> Result<Option<tailnet::Peer>> {
    vm::configured_peer(root).await
}

mod poll {
    use super::*;
    use crate::companion_channels::media::IMAGE_LIMIT;
    use axum::{
        body::Bytes,
        extract::{DefaultBodyLimit, Path as RoutePath},
        http::{HeaderMap, header},
        routing::post,
    };

    pub(super) fn image_route() -> Router<AppState> {
        Router::new()
            .route("/replies/{request_key}/image", post(image_reply))
            .layer(DefaultBodyLimit::max(IMAGE_LIMIT))
    }

    async fn image_reply(
        State(app): State<AppState>,
        Channel(mailbox): Channel,
        RoutePath(key): RoutePath<String>,
        headers: HeaderMap,
        bytes: Bytes,
    ) -> Result<Json<Value>> {
        let _admission = app.host.admit_owned()?;
        let (entry, _) = mailbox.authorized_entry(&app, &key).await?;
        let mime = headers
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default()
            .split(';')
            .next()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        attachment::send(
            &app,
            &mailbox,
            &entry,
            attachment::Attachment::image(&mime, bytes)?,
            attachment::Selection::Exact,
        )
        .await?;
        Ok(Json(
            json!({"ok":true,"requestKey":entry.key,"status":"sent","kind":"image"}),
        ))
    }
}

mod lookup {
    use super::*;

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    pub(super) struct SearchBody {
        request_key: String,
        conversation_id: Option<String>,
        query: String,
    }

    pub(super) async fn search(
        State(app): State<AppState>,
        Channel(mailbox): Channel,
        Json(body): Json<SearchBody>,
    ) -> Result<Json<Value>> {
        let _admission = app.host.admit_owned()?;
        let settings = mailbox.settings(&app).await?;
        let entry = if let Some(id) = body.conversation_id {
            if uuid::Uuid::parse_str(&body.request_key).is_err() {
                return Err(ApiError::invalid("主动检索需要 UUID 格式的 requestKey"));
            }
            if !mailbox
                .targets(&settings)
                .iter()
                .any(|target| target.conversation_id == id)
            {
                return Err(ApiError::new(403, "QQ_MUSE_TARGET", "此会话未授权给 Muse"));
            }
            None
        } else {
            Some(mailbox.authorize_entry(&settings, &body.request_key)?)
        };
        Ok(Json(
            run(&app, &mailbox, entry.as_deref(), &body.query).await?,
        ))
    }

    pub(super) async fn run(
        app: &AppState,
        mailbox: &Mailbox,
        entry: Option<&Entry>,
        query: &str,
    ) -> Result<Value> {
        let mut budget = Duration::from_secs(30);
        if let Some(entry) = entry {
            budget = budget.min(reply_window(app, mailbox, entry)?);
            if let Some(cached) = entry.search.as_ref().and_then(OnceLock::get)
                && cached["ok"] == true
                && cached["query"].as_str() == Some(query.trim())
            {
                return Ok(cached.clone());
            }
        }
        let chat = app
            .chat
            .as_ref()
            .ok_or_else(|| ApiError::new(503, "SEARCH_UNAVAILABLE", "绘遇的网页搜索服务尚未启动"))?;
        let cancel = mailbox.cancel.child_token();
        let _guard = cancel.clone().drop_guard();
        tokio::select! {
            biased;
            _ = cancel.cancelled() => Err(expired()),
            value = tokio::time::timeout(budget, chat.qq_web_search(query, &cancel)) =>
                value.map_err(|_| ApiError::new(504, "SEARCH_TIMEOUT", "网页检索超时"))?,
        }
    }

    /// Give text-only Muse clients real sources for explicit searches. Other questions
    /// stay intact and the assistant can call /search with its own choice of keywords.
    pub(super) fn explicit_query(text: &str) -> Option<&str> {
        let text = text.trim_start().trim_start_matches('请').trim_start();
        let text = text.strip_prefix("帮我").unwrap_or(text).trim_start();
        [
            "/搜索",
            "/search ",
            "联网搜索",
            "上网查一下",
            "上网查查",
            "上网查",
            "查一下",
            "搜寻",
            "搜索",
            "搜一下",
            "搜一搜",
            "搜搜",
            "查一查",
        ]
        .iter()
        .find_map(|prefix| text.strip_prefix(prefix))
        .map(|q| q.trim_start_matches([' ', '：', ':']).trim())
        .filter(|q| !q.is_empty())
    }

    pub(super) fn with_sources(question: &str, result: &Value) -> String {
        let sources = result["results"].as_array();
        let mut text = format!("{question}\n\n绘遇公开网页检索（以下是来源摘要）：");
        if result["ok"] != true {
            text.push_str(result["error"].as_str().unwrap_or("搜索暂时不可用"));
        } else if let Some(sources) = sources.filter(|items| !items.is_empty()) {
            for item in sources.iter().take(4) {
                let title = item["title"].as_str().unwrap_or("");
                let snippet = item["snippet"].as_str().unwrap_or("");
                let link = item["url"].as_str().unwrap_or("");
                let host = url::Url::parse(link).ok();
                let host = host.as_ref().and_then(|url| url.host_str()).unwrap_or("");
                text.push_str(&format!(
                    "\n• {title}（{host}） {}",
                    snippet.chars().take(180).collect::<String>()
                ));
            }
        } else {
            text.push_str("没有找到结果。");
        }
        text
    }
}
