mod ambient;
use huiyu_channels::qq::ambient::GroupChat;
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
use futures_util::StreamExt;
use inbox::process;
use reqwest::Client;
use std::{
    collections::HashMap,
    sync::Arc,
};
use tokio::sync::{Mutex as AsyncMutex, mpsc, watch};
use tokio::time::Instant;

pub(super) use huiyu_channels::qq::*;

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
        .then(|| Arc::new(GroupChat::default()));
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
                        ambient::run(activity,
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

impl gateway::GatewayHost for AppState {
    fn worker(&self) -> std::result::Result<(PathBuf, PathBuf), &'static str> {
        let (node, script) = if self.config.is_packaged() {
            crate::qq_extension::resolve(&self.config.app_root, &self.config.ai_workspace_root)
                .ok_or(crate::qq_extension::GUIDANCE)?
        } else {
            (
                PathBuf::from("node"),
                self.config
                    .app_root
                    .join("scripts/maintenance/qq-sdk-worker.mjs"),
            )
        };
        if !script.is_file() || (self.config.is_packaged() && !node.is_file()) {
            return Err(gateway::WORKER_UNAVAILABLE);
        }
        Ok((node, script))
    }

    fn report(&self, storage: &Storage, bot_id: &str, phase: &'static str, detail: Option<&'static str>) {
        self.channels.report(storage, bot_id, phase, detail);
    }

    fn can_pair(&self, storage: &Storage, bot_id: &str, kind: QqPairKind, code: &str) -> bool {
        self.channels.pair_code(storage, bot_id, kind).0.as_deref() == Some(code)
    }
}
