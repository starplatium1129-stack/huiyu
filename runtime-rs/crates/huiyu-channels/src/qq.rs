pub mod ambient;
mod api;
mod events;
pub use api::group_conversation_id;
pub use events::{event_message_id, muse_sender_id, open_id};

use crate::types::*;
use huiyu_core::error::{ApiError, Result};
use serde_json::{Value, json};
use base64::{Engine, engine::general_purpose::STANDARD};
use futures_util::StreamExt;
use std::{sync::Arc, time::Duration};
use tokio::sync::{Mutex as AsyncMutex, mpsc, watch};
use tokio::time::Instant;

pub const CONNECTION_ERROR: &str = "QQ 连接中断，正在自动重连";
const API: &str = "https://api.bot.qq.com";


pub fn group_drawing_agent(conversation: &str, member: &str) -> String {
    format!("qq-{}", &muse_sender_id(conversation, member)[..24])
}

pub struct Api {
    pub client: crate::http_client::DynamicClient,
    pub app_id: String,
    pub secret: String,
    pub token: AsyncMutex<Option<(String, Instant)>>,
    pub quotes: quotes::SentQuotes,
    pub ambient: Option<Arc<ambient::GroupChat>>,
}

pub struct Message {
    pub id: String,
    pub target: String,
    pub member: String,
    pub nickname: Option<String>,
    pub group_role: Option<&'static str>,
    pub scope: QqScope,
    pub to_muse: bool,
    pub ambient: bool,
    pub sent_at: Option<u64>,
    pub received_at: u64,
    pub arrived_at: Instant,
    pub text: String,
    pub quoted: Option<String>,
    pub images: Vec<Value>,
}

pub struct Inboxes {
    pub private_muse: bool,
    pub group_muse: bool,
    pub group_muse_all: bool,
    pub ambient: Option<Arc<ambient::GroupChat>>,
    pub bindings: Arc<BindingUpdates>,
    pub direct: mpsc::Sender<Message>,
    pub groups: mpsc::Sender<Message>,
    pub muse: mpsc::Sender<Message>,
}

pub type BindingUpdates = watch::Sender<Bindings>;

pub struct Bindings {
    pub owner: Option<String>,
    pub friends: Vec<QqFriend>,
    pub groups: Vec<QqGroup>,
}

impl Bindings {
    pub fn from_settings(settings: &Settings) -> Self {
        Self {
            owner: settings.owner.clone(),
            friends: settings.friends.clone(),
            groups: settings.groups.clone(),
        }
    }

    pub fn private_role(&self, id: &str) -> Option<bool> {
        if self.owner.as_deref() == Some(id) {
            Some(true)
        } else {
            self.friends.iter().any(|friend| friend.id == id).then_some(false)
        }
    }

    pub fn allows(&self, target: Destination<'_>) -> bool {
        is_bound(self.owner.as_deref(), &self.friends, &self.groups, target)
    }
}

impl Inboxes {
    pub fn for_message(&self, message: &Message) -> (&mpsc::Sender<Message>, &'static str) {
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
pub struct Destination<'a> {
    pub scope: QqScope,
    pub id: &'a str,
}

impl QqScope {
    pub fn reply_window_ms(self) -> u64 {
        match self {
            Self::Private => 60 * 60_000,
            Self::Group => 5 * 60_000,
        }
    }

    pub fn conversation_channel(self) -> &'static str {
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

pub fn allows(settings: &Settings, target: Destination<'_>) -> bool {
    is_bound(settings.owner.as_deref(), &settings.friends, &settings.groups, target)
}

pub fn is_bound(owner: Option<&str>, friends: &[QqFriend], groups: &[QqGroup], target: Destination<'_>) -> bool {
    match target.scope {
        QqScope::Private => owner == Some(target.id) || friends.iter().any(|friend| friend.id == target.id),
        QqScope::Group => groups.iter().any(|group| group.id == target.id),
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum MediaKind {
    Image = 1,
    Audio = 3,
}

impl MediaKind {
    pub fn name(self) -> &'static str {
        match self {
            Self::Image => "image",
            Self::Audio => "audio",
        }
    }
}

pub mod members {
    use super::{API, Api, Duration, Instant, Message, QqScope, Value};
    use std::collections::VecDeque;

    pub fn role(value: &Value) -> Option<&'static str> {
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
    pub struct Directory {
        profiles: VecDeque<Profile>,
        lookups: VecDeque<Instant>,
        retry_after: Option<Instant>,
    }

    impl Directory {
        pub async fn enrich(&mut self, api: &Api, message: &mut Message) {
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

pub mod quotes {
    use serde_json::Value;
    use std::{
        collections::{HashMap, VecDeque},
        sync::Mutex,
    };

    const SENT_LIMIT: usize = 32;
    const TEXT_LIMIT: usize = 1600;

    #[derive(Default)]
    pub struct SentQuotes(Mutex<HashMap<String, VecDeque<Sent>>>);

    struct Sent {
        id: Option<String>,
        index: Option<String>,
        text: String,
    }

    pub struct Quote<'a> {
        index: Option<&'a str>,
        pub text: &'a str,
    }

    impl<'a> Quote<'a> {
        pub fn from_event(data: &'a Value) -> Option<Self> {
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
        pub fn remember(&self, group: &str, receipt: &Value, text: &str) {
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

        pub fn restore_text(&self, group: &str, text: &str) {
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

        pub fn resolve(&self, group: &str, quote: &Quote<'_>) -> Option<String> {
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

pub mod gateway;

pub fn message_tag(id: &str) -> String {
    let mut digest = crate::storage::json_fingerprint(&json!(id));
    digest.truncate(12);
    digest
}

impl Message {
    pub fn muse_filtered(&self, reason: &str) {
        eprintln!(
            "QQ Muse stage=filtered msg={} reason={reason}",
            message_tag(&self.id)
        );
    }
}
