use crate::storage::Storage;
use serde::{Deserialize, Serialize};

#[derive(Default)]
pub struct Connection {
    pub epoch: String,
    pub phase: &'static str,
    pub detail: Option<&'static str>,
}

pub struct Pairing {
    pub epoch: String,
    pub code: String,
    pub expires_at: u64,
    pub label: String,
}

impl Pairing {
    pub fn is_current(&self, storage: &Storage) -> bool {
        self.epoch == storage.runtime_epoch() && self.expires_at > crate::host::now_ms()
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub enum QqScope {
    Private,
    Group,
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub enum QqPairKind {
    Owner,
    Friend,
    Group,
}

impl QqPairKind {
    pub fn scope(self) -> QqScope {
        match self {
            Self::Owner | Self::Friend => QqScope::Private,
            Self::Group => QqScope::Group,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum QqChatProvider {
    #[default]
    Default,
    Chatgpt,
    ChatgptPrivate,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum QqVoiceMode {
    #[default]
    Off,
    OnDemand,
    Auto,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum QqOwnerBond {
    #[default]
    Default,
    Close,
    Intimate,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QqGroup {
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub owner_member_id: Option<String>,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
pub struct QqFriend {
    pub id: String,
    pub label: String,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    #[serde(default = "default_bot_id")]
    pub id: String,
    #[serde(default)]
    pub name: String,
    pub app_id: String,
    pub sealed_secret: String,
    pub character: String,
    #[serde(default)]
    pub chat_provider: QqChatProvider,
    #[serde(default)]
    pub owner_bond: QqOwnerBond,
    #[serde(default)]
    pub owner_call_name: String,
    #[serde(default)]
    pub owner_note: String,
    #[serde(default)]
    pub voice_mode: QqVoiceMode,
    #[serde(default)]
    pub group_voice: bool,
    #[serde(default = "default_voice_profile")]
    pub voice_profile: String,
    pub enabled: bool,
    pub drawing: bool,
    pub owner: Option<String>,
    #[serde(default)]
    pub friends: Vec<QqFriend>,
    #[serde(default)]
    pub group_drawing: bool,
    #[serde(default)]
    pub group_natural_replies: bool,
    #[serde(default)]
    pub group_muse: bool,
    #[serde(default)]
    pub private_muse: bool,
    #[serde(default)]
    pub group_muse_all: bool,
    #[serde(default = "default_muse_context_limit")]
    pub muse_context_limit: usize,
    #[serde(default)]
    pub muse_proactive: bool,
    // Ordinary restarts keep the same history. A new binding/settings session starts fresh.
    #[serde(default)]
    pub muse_history_generation: String,
    #[serde(default)]
    pub groups: Vec<QqGroup>,
}

pub fn default_bot_id() -> String {
    "default".into()
}

pub fn default_voice_profile() -> String {
    "auto".into()
}

pub fn default_muse_context_limit() -> usize {
    32
}

impl Settings {
    pub fn same_connection(&self, other: &Self) -> bool {
        let mut comparable = self.clone();
        comparable.muse_context_limit = other.muse_context_limit;
        comparable.friends.clone_from(&other.friends);
        comparable == *other
    }

    pub fn muse_for(&self, scope: QqScope, target: &str) -> bool {
        match scope {
            QqScope::Private => self.private_muse && self.owner.as_deref() == Some(target),
            QqScope::Group => self.group_muse,
        }
    }

    pub fn uses_muse(&self) -> bool {
        self.private_muse || self.group_muse
    }

    pub fn chat_provider_for(&self, scope: QqScope) -> crate::channel::ChannelProvider {
        match (self.chat_provider, scope) {
            (QqChatProvider::Chatgpt, _) | (QqChatProvider::ChatgptPrivate, QqScope::Private) => {
                crate::channel::ChannelProvider::ChatGpt
            }
            _ => crate::channel::ChannelProvider::Default,
        }
    }

    pub fn owner_bond_kind(&self) -> crate::channel::ChannelOwnerBond {
        match self.owner_bond {
            QqOwnerBond::Default => crate::channel::ChannelOwnerBond::Default,
            QqOwnerBond::Close => crate::channel::ChannelOwnerBond::Close,
            QqOwnerBond::Intimate => crate::channel::ChannelOwnerBond::Intimate,
        }
    }

    pub fn voice_for(&self, scope: QqScope) -> (bool, bool) {
        let enabled = match scope {
            QqScope::Private => self.voice_mode != QqVoiceMode::Off,
            QqScope::Group => self.voice_mode != QqVoiceMode::Off && self.group_voice,
        };
        (enabled, enabled && self.voice_mode == QqVoiceMode::Auto)
    }
}
