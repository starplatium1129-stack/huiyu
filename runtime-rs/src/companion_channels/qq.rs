mod ambient;
mod api;
mod events;
mod gateway;
mod inbox;
pub(super) mod muse;
mod replies;

use super::{
    conversation::{
        Context, Conversation, DeliveryIssue, Incoming, Reply, batch_message, is_command,
    },
    *,
};
use base64::{Engine, engine::general_purpose::STANDARD};
pub(super) use api::group_conversation_id;
use events::{event_message_id, muse_sender_id, open_id};
use futures_util::StreamExt;
use inbox::process;
use reqwest::Client;
use std::{
    borrow::Cow,
    collections::HashMap,
    sync::Arc,
};
use tokio::sync::{Mutex as AsyncMutex, mpsc, watch};
use tokio::time::Instant;

const API: &str = "https://api.bot.qq.com";
const CONNECTION_ERROR: &str = "QQ 连接中断，正在自动重连";

pub(super) fn group_drawing_agent(conversation: &str, member: &str) -> String {
    format!("qq-{}", &muse_sender_id(conversation, member)[..24])
}

struct Api {
    client: crate::http_client::DynamicClient,
    app_id: String,
    secret: String,
    token: AsyncMutex<Option<(String, Instant)>>,
    quotes: quotes::SentQuotes,
    ambient: Option<Arc<ambient::GroupChat>>,
}

struct Message {
    id: String,
    target: String,
    member: String,
    nickname: Option<String>,
    group_role: Option<&'static str>,
    scope: QqScope,
    to_muse: bool,
    ambient: bool,
    sent_at: Option<u64>,
    received_at: u64,
    arrived_at: Instant,
    text: String,
    quoted: Option<String>,
    images: Vec<Value>,
}

struct Inboxes {
    private_muse: bool,
    group_muse: bool,
    group_muse_all: bool,
    ambient: Option<Arc<ambient::GroupChat>>,
    bindings: Arc<BindingUpdates>,
    direct: mpsc::Sender<Message>,
    groups: mpsc::Sender<Message>,
    muse: mpsc::Sender<Message>,
}

pub(super) type BindingUpdates = watch::Sender<Bindings>;

pub(super) struct Bindings {
    owner: Option<String>,
    friends: Vec<QqFriend>,
    groups: Vec<QqGroup>,
}

impl Bindings {
    pub(super) fn from_settings(settings: &Settings) -> Self {
        Self {
            owner: settings.owner.clone(),
            friends: settings.friends.clone(),
            groups: settings.groups.clone(),
        }
    }

    fn private_role(&self, id: &str) -> Option<bool> {
        if self.owner.as_deref() == Some(id) {
            Some(true)
        } else {
            self.friends.iter().any(|friend| friend.id == id).then_some(false)
        }
    }

    fn allows(&self, target: Destination<'_>) -> bool {
        is_bound(self.owner.as_deref(), &self.friends, &self.groups, target)
    }
}

impl Inboxes {
    fn for_message(&self, message: &Message) -> (&mpsc::Sender<Message>, &'static str) {
        match message.scope {
            // The private worker checks its current owner before forwarding to Muse,
            // including immediately after a successful pairing in the same session.
            QqScope::Private => (&self.direct, "private"),
            QqScope::Group if message.to_muse => (&self.muse, "muse"),
            QqScope::Group => (&self.groups, "local-group"),
        }
    }
}

#[derive(Clone, Copy)]
struct Destination<'a> {
    scope: QqScope,
    id: &'a str,
}

impl QqScope {
    fn reply_window_ms(self) -> u64 {
        match self {
            Self::Private => 60 * 60_000,
            Self::Group => 5 * 60_000,
        }
    }

    fn conversation_channel(self) -> &'static str {
        match self {
            Self::Private => "qq",
            Self::Group => "qq-group",
        }
    }
}

impl Destination<'_> {
    fn path(self, resource: &str) -> String {
        let segment = match self.scope {
            QqScope::Private => "users",
            QqScope::Group => "groups",
        };
        format!("/v2/{segment}/{}/{resource}", self.id)
    }
}

pub(super) async fn run(
    app: AppState,
    storage: Storage,
    principal: String,
    settings: Settings,
    cancel: CancellationToken,
) {
    let Ok(secret) = secret::open(&settings.sealed_secret) else {
        app.channels.report(
            &storage,
            &settings.id,
            "error",
            Some("无法读取本机 AppSecret，请重新保存"),
        );
        return;
    };
    let Ok(client) = crate::http_client::DynamicClient::try_new(|b| {
        b.redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(8))
            .timeout(Duration::from_secs(25))
            .build()
    }) else {
        app.channels.report(
            &storage,
            &settings.id,
            "error",
            Some("QQ 网络连接初始化失败"),
        );
        return;
    };
    let voice_profile: String = match settings.voice_profile.as_str() {
        "auto" | "" => {
            if settings.character == "natsume" {
                "natsume".into()
            } else if settings.character == "nene" {
                "nene".into()
            } else if let Some(catalog_id) =
                crate::chat::chat_card_catalog_id(&app, &settings.character).await
            {
                if catalog_id == "natsume" {
                    "natsume".into()
                } else if let Some(resolved) = app
                    .voice
                    .as_ref()
                    .and_then(|voice| voice.resolve_catalog_voice(&catalog_id))
                {
                    resolved
                } else {
                    "nene".into()
                }
            } else {
                "nene".into()
            }
        }
        explicit if crate::voice::is_valid_voice_id(explicit) => explicit.to_owned(),
        _ => "nene".into(),
    };
    let ambient = (settings.group_natural_replies && !settings.group_muse)
        .then(|| Arc::new(ambient::GroupChat::default()));
    let api = Arc::new(Api {
        client,
        app_id: settings.app_id.clone(),
        secret,
        token: AsyncMutex::new(None),
        quotes: quotes::SentQuotes::default(),
        ambient: ambient.clone(),
    });
    let (direct_sender, direct) = mpsc::channel(16);
    let (group_sender, groups) = mpsc::channel(16);
    let (muse_sender, muse_inbox) = mpsc::channel(16);
    let bindings = {
        // Register the live projection under the same lock used by pairing and
        // removal, so startup cannot publish an older allowlist.
        let _lock = app.channels.write.lock().await;
        let Ok(Some(saved)) = read_bot(&app, &storage, &principal, &settings.id).await else {
            return;
        };
        if !saved.same_connection(&settings) || !is_current(&app, &storage) || cancel.is_cancelled() {
            return;
        }
        let bindings = Arc::new(watch::Sender::new(Bindings::from_settings(&saved)));
        app.channels.qq_bindings.lock().unwrap().insert(settings.id.clone(), Arc::downgrade(&bindings));
        if settings.uses_muse() {
            let mailbox =
                muse::Mailbox::open(&app, &storage, &principal, &saved, api.clone(), &cancel).await;
            *app.channels.muse_qq.lock().unwrap() = Some(Arc::new(mailbox));
        }
        bindings
    };
    let inboxes = Inboxes {
        private_muse: settings.private_muse,
        group_muse: settings.group_muse,
        group_muse_all: settings.group_muse_all,
        ambient: ambient.clone(),
        bindings: bindings.clone(),
        direct: direct_sender,
        groups: group_sender,
        muse: muse_sender.clone(),
    };
    let bot_id = settings.id.clone();
    let uses_muse = settings.uses_muse();
    let worker_cancel = cancel.clone();
    let worker_app = app.clone();
    let worker_storage = storage.clone();
    let worker_api = api.clone();
    let worker = tokio::spawn(async move {
        let handle = async {
            tokio::join!(
                muse::process(
                    &worker_app,
                    &worker_storage,
                    &principal,
                    &worker_api,
                    muse_inbox
                ),
                async {
                    if let Some(activity) = ambient.as_deref() {
                        activity.run(
                            &worker_app, &worker_storage, &settings, &bindings, &worker_api, &worker_cancel,
                        ).await;
                    }
                },
                inbox::process_private(
                    &worker_app,
                    &worker_storage,
                    &principal,
                    &settings,
                    &voice_profile,
                    &worker_api,
                    &worker_cancel,
                    &bindings,
                    &muse_sender,
                    direct
                ),
                process(
                    &worker_app,
                    &worker_storage,
                    &principal,
                    settings.clone(),
                    &voice_profile,
                    &worker_api,
                    &worker_cancel,
                    &bindings,
                    groups
                ),
            );
        };
        tokio::select! { _ = worker_cancel.cancelled() => {}, _ = handle => {} }
    });
    let gateway_processes = Arc::new(crate::processes::Processes::default());
    let mut resume = gateway::Resume::default();
    let mut delay = 1;
    while !cancel.is_cancelled() && is_current(&app, &storage) {
        app.channels.report(&storage, &bot_id, "connecting", None);
        let result = gateway::connect(
            &app, &storage, &bot_id, &api, &inboxes, &mut resume, &gateway_processes, &cancel,
        )
        .await;
        if cancel.is_cancelled() {
            break;
        }
        let detail = match result {
            Err(error) => error,
            Ok(()) => CONNECTION_ERROR,
        };
        app.channels
            .report(&storage, &bot_id, "error", Some(detail));
        if std::mem::take(&mut resume.connected) {
            delay = 1;
        }
        if delay == 1 {
            eprintln!("QQ WebSocket 等待重连：{detail}");
        }
        tokio::select! { _ = cancel.cancelled() => break, _ = tokio::time::sleep(Duration::from_secs(delay)) => {} }
        delay = (delay * 2).min(30);
    }
    gateway_processes.close().await;
    cancel.cancel();
    let _ = worker.await;
    app.channels.qq_bindings.lock().unwrap().remove(&bot_id);
    if uses_muse {
        app.channels.close_muse_qq();
    }
}

fn allows(settings: &Settings, target: Destination<'_>) -> bool {
    is_bound(settings.owner.as_deref(), &settings.friends, &settings.groups, target)
}

fn is_bound(owner: Option<&str>, friends: &[QqFriend], groups: &[QqGroup], target: Destination<'_>) -> bool {
    match target.scope {
        QqScope::Private => owner == Some(target.id) || friends.iter().any(|friend| friend.id == target.id),
        QqScope::Group => groups.iter().any(|group| group.id == target.id),
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum MediaKind {
    Image = 1,
    Audio = 3,
}

impl MediaKind {
    fn name(self) -> &'static str {
        match self {
            Self::Image => "image",
            Self::Audio => "audio",
        }
    }
}

mod members {
    use super::{API, Api, Duration, Instant, Message, QqScope, Value};
    use std::collections::VecDeque;

    pub(super) fn role(value: &Value) -> Option<&'static str> {
        match value.as_str()? {
            "owner" => Some("owner"),
            "admin" => Some("admin"),
            "member" => Some("member"),
            _ => None,
        }
    }

    struct Profile {
        group: String,
        member: String,
        role: &'static str,
        nickname: Option<String>,
        expires: Instant,
    }

    #[derive(Default)]
    pub(super) struct Directory {
        profiles: VecDeque<Profile>,
        lookups: VecDeque<Instant>,
        retry_after: Option<Instant>,
    }

    impl Directory {
        pub(super) async fn enrich(&mut self, api: &Api, message: &mut Message) {
            if message.scope != QqScope::Group {
                return;
            }
            let now = Instant::now();
            self.profiles.retain(|p| p.expires > now);
            let previous = self
                .profiles
                .iter()
                .position(|p| p.group == message.target && p.member == message.member);
            if let Some(i) = previous {
                let cached = &mut self.profiles[i];
                if message.nickname.is_some() {
                    cached.nickname.clone_from(&message.nickname);
                } else {
                    message.nickname.clone_from(&cached.nickname);
                }
                if message.group_role.is_none() {
                    message.group_role = Some(cached.role);
                    return;
                }
                self.profiles.remove(i);
            }

            // Both group events normally carry author.member_role. Older events can
            // omit it. QQ's member-detail API has a 30 requests/minute quota.
            if message.group_role.is_none() {
                self.lookups
                    .retain(|at| now.duration_since(*at) < Duration::from_secs(60));
                if self.lookups.len() >= 30 || self.retry_after.is_some_and(|at| at > now) {
                    return;
                }
                self.lookups.push_back(now);
                let url = format!(
                    "{API}/v2/groups/{}/members/{}",
                    message.target, message.member
                );
                let lookup = api.authenticated(api.client.current().get(url));
                match tokio::time::timeout(Duration::from_secs(2), lookup).await {
                    Ok(Ok(data)) if data["member_openid"].as_str() == Some(message.member.as_str()) => {
                        message.group_role = role(&data["member_role"]);
                        if message.nickname.is_none() {
                            message.nickname = data["username"]
                                .as_str()
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .map(|s| s.chars().take(128).collect());
                        }
                    }
                    Ok(Err(error)) if error.code == "QQ_PERMISSION_DENIED" => {
                        self.retry_after = Some(now + Duration::from_secs(300));
                    }
                    _ => self.retry_after = Some(now + Duration::from_secs(5)),
                }
            }
            if let Some(role) = message.group_role {
                if role == "owner" {
                    self.profiles
                        .retain(|p| p.group != message.target || p.role != "owner");
                }
                if self.profiles.len() >= 256 {
                    self.profiles.pop_front();
                }
                self.profiles.push_back(Profile {
                    group: message.target.clone(),
                    member: message.member.clone(),
                    role,
                    nickname: message.nickname.clone(),
                    expires: now + Duration::from_secs(300),
                });
            }
        }
    }
}

mod quotes {
    use serde_json::Value;
    use std::{
        collections::{HashMap, VecDeque},
        sync::Mutex,
    };

    const SENT_LIMIT: usize = 32;
    const TEXT_LIMIT: usize = 1600;

    #[derive(Default)]
    pub(super) struct SentQuotes(Mutex<HashMap<String, VecDeque<Sent>>>);

    struct Sent {
        id: Option<String>,
        index: Option<String>,
        text: String,
    }

    pub(super) struct Quote<'a> {
        index: Option<&'a str>,
        pub text: &'a str,
    }

    impl<'a> Quote<'a> {
        pub(super) fn from_event(data: &'a Value) -> Option<Self> {
            let index = data["message_scene"]["ext"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|entry| entry.as_str()?.strip_prefix("ref_msg_idx="))
                .find(|index| valid_index(index));
            if index.is_none() && data["message_type"] != 103 {
                return None;
            }
            let first = &data["msg_elements"][0];
            Some(Self {
                index: index.or_else(|| first["msg_idx"].as_str().filter(|id| valid_index(id))),
                text: first["content"].as_str().unwrap_or("").trim(),
            })
        }
    }

    impl SentQuotes {
        pub(super) fn remember(&self, group: &str, receipt: &Value, text: &str) {
            self.insert(
                group,
                Sent {
                    id: receipt["id"]
                        .as_str()
                        .filter(|id| valid_index(id))
                        .map(str::to_owned),
                    index: receipt["ext_info"]["ref_idx"]
                        .as_str()
                        .filter(|id| valid_index(id))
                        .map(str::to_owned),
                    text: text.trim().chars().take(TEXT_LIMIT).collect(),
                },
            );
        }

        pub(super) fn restore_text(&self, group: &str, text: &str) {
            if text.trim().chars().count() >= 16 {
                self.insert(
                    group,
                    Sent {
                        id: None,
                        index: None,
                        text: text.trim().chars().take(TEXT_LIMIT).collect(),
                    },
                );
            }
        }

        pub(super) fn resolve(&self, group: &str, quote: &Quote<'_>) -> Option<String> {
            let groups = self.0.lock().unwrap();
            let messages = groups.get(group)?;
            let receipt = quote
                .index
                .and_then(|index| {
                    messages.iter().rev().find(|message| {
                        message.index.as_deref() == Some(index) || message.id.as_deref() == Some(index)
                    })
                })
                .or_else(|| {
                    // An older conversation or a legacy QQ receipt can lack an index.
                    if quote.text.chars().take(16).count() < 16 || quote.text.len() > TEXT_LIMIT * 4 {
                        return None;
                    }
                    messages
                        .iter()
                        .rev()
                        .find(|message| message.index.is_none() && message.text == quote.text)
                })?;
            Some(if receipt.text.is_empty() {
                quote.text.chars().take(TEXT_LIMIT).collect()
            } else {
                receipt.text.clone()
            })
        }

        fn insert(&self, group: &str, message: Sent) {
            let mut groups = self.0.lock().unwrap();
            let messages = groups.entry(group.to_owned()).or_default();
            if messages.len() == SENT_LIMIT {
                messages.pop_front();
            }
            messages.push_back(message);
        }
    }

    fn valid_index(index: &str) -> bool {
        !index.is_empty() && index.len() <= 512
    }
}
