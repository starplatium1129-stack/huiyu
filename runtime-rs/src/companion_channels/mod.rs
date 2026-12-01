mod configuration;
mod conversation;
mod qq;
mod types;
pub(crate) use configuration::configure;
pub(crate) mod wechat;
pub(crate) use qq::muse::router as muse_qq_router;
pub(crate) use qq::muse::{
    configured_peer as muse_vm_peer, tailnet_router as muse_qq_tailnet_router,
};

use crate::{
    AppState,
    error::{ApiError, Result},
    host::Session,
    storage::Storage,
};
use axum::{body::Bytes, http::Method};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::Mutex,
    time::Duration,
};
use tokio::{sync::Notify, task::JoinHandle};
use tokio_util::sync::CancellationToken;

use pairing::{is_current, pair};
use state_files::{read, read_bot, read_bot_by_app_id, read_bots, state_path, write, write_bots};
use types::*;

fn message_tag(id: &str) -> String {
    let mut digest = crate::storage::json_fingerprint(&json!(id));
    digest.truncate(12);
    digest
}

#[derive(Default)]
pub(crate) struct Channels {
    updates: Notify,
    write: tokio::sync::Mutex<()>,
    connections: Mutex<HashMap<String, Connection>>,
    pairs: Mutex<HashMap<(String, QqPairKind), Pairing>>,
    qq_bindings: Mutex<HashMap<String, std::sync::Weak<qq::BindingUpdates>>>,
    muse_qq: Mutex<Option<std::sync::Arc<qq::muse::Mailbox>>>,
    wechat_turn: tokio::sync::Mutex<()>,
    wechat_cancel: Mutex<CancellationToken>,
}

impl Channels {
    fn close_muse_qq(&self) {
        if let Some(mailbox) = self.muse_qq.lock().unwrap().take() {
            mailbox.close();
        }
    }

    fn set_pair(&self, bot_id: &str, kind: QqPairKind, pairing: Pairing) {
        self.pairs
            .lock()
            .unwrap()
            .insert((bot_id.to_owned(), kind), pairing);
    }

    fn clear_pairs(&self, bot_id: &str) {
        self.pairs.lock().unwrap().retain(|(id, _), _| id != bot_id);
    }

    fn pair_code(
        &self,
        storage: &Storage,
        bot_id: &str,
        kind: QqPairKind,
    ) -> (Option<String>, Option<u64>) {
        let pairs = self.pairs.lock().unwrap();
        let pair = pairs
            .get(&(bot_id.to_owned(), kind))
            .filter(|pair| pair.is_current(storage));
        (
            pair.map(|pair| pair.code.clone()),
            pair.map(|pair| pair.expires_at),
        )
    }

    fn report(
        &self,
        storage: &Storage,
        bot_id: &str,
        phase: &'static str,
        detail: Option<&'static str>,
    ) {
        self.connections.lock().unwrap().insert(
            bot_id.to_owned(),
            Connection {
                epoch: storage.runtime_epoch().into(),
                phase,
                detail,
            },
        );
    }

    fn remove_connection(&self, bot_id: &str) {
        self.connections.lock().unwrap().remove(bot_id);
        self.qq_bindings.lock().unwrap().remove(bot_id);
    }

    fn update_qq_bindings(&self, settings: &Settings) {
        let bindings = self
            .qq_bindings
            .lock()
            .unwrap()
            .get(&settings.id)
            .and_then(std::sync::Weak::upgrade);
        if let Some(bindings) = bindings {
            bindings.send_replace(qq::Bindings::from_settings(settings));
        }
    }
}

pub(crate) async fn run(app: AppState) {
    let Some(principal) = principal(&app) else {
        return;
    };
    let mut running: HashMap<String, (Settings, CancellationToken, JoinHandle<()>)> =
        HashMap::new();
    let mut epoch = String::new();
    let mut changed = true;
    loop {
        let storage = app
            .host
            .storage()
            .filter(|_| app.host.check_available().is_ok());
        let current = storage.as_ref().map_or("", Storage::runtime_epoch);
        if current != epoch {
            for (_, (_, token, worker)) in running.drain() {
                token.cancel();
                let _ = worker.await;
            }
            epoch = current.into();
            changed = true;
        }
        if changed {
            changed = false;
            if let Some(storage) = storage {
                match read_bots(&app, &storage, &principal).await {
                    Ok(bots) => {
                        let desired: HashMap<String, Settings> = bots
                            .into_iter()
                            .filter(|bot| bot.enabled)
                            .map(|bot| (bot.id.clone(), bot))
                            .collect();
                        let stop_ids: Vec<String> = running
                            .iter()
                            .filter(|(id, (old, _, _))| {
                                desired
                                    .get(*id)
                                    .is_none_or(|next| !old.same_connection(next))
                            })
                            .map(|(id, _)| id.clone())
                            .collect();
                        for id in stop_ids {
                            if let Some((_, token, worker)) = running.remove(&id) {
                                token.cancel();
                                let _ = worker.await;
                            }
                        }
                        for (id, bot) in desired {
                            if running.contains_key(&id) {
                                continue;
                            }
                            let token = app.shutdown.child_token();
                            let worker = tokio::spawn(qq::run(
                                app.clone(),
                                storage.clone(),
                                principal.clone(),
                                bot.clone(),
                                token.clone(),
                            ));
                            running.insert(id, (bot, token, worker));
                        }
                    }
                    Err(_) => {
                        for (_, (_, token, worker)) in running.drain() {
                            token.cancel();
                            let _ = worker.await;
                        }
                        app.channels.report(
                            &storage,
                            "default",
                            "error",
                            Some("无法读取 QQ 连接设置"),
                        );
                    }
                }
            } else {
                for (_, (_, token, worker)) in running.drain() {
                    token.cancel();
                    let _ = worker.await;
                }
            }
        }
        tokio::select! {
            _ = app.shutdown.cancelled() => break,
            _ = app.channels.updates.notified() => changed = true,
            _ = tokio::time::sleep(Duration::from_secs(2)) => {}
        }
    }
    for (_, (_, token, worker)) in running.drain() {
        token.cancel();
        let _ = worker.await;
    }
}

fn principal(app: &AppState) -> Option<String> {
    app.config
        .source_profile_id
        .as_ref()
        .map(|id| format!("desktop:{id}"))
}

mod secret {
    use crate::error::{ApiError, Result};
    use base64::{Engine, engine::general_purpose::STANDARD};

    pub(super) fn seal(value: &str) -> Result<String> {
        transform(value.as_bytes(), true).map(|bytes| STANDARD.encode(bytes))
    }

    pub(super) fn open(value: &str) -> Result<String> {
        let encrypted = STANDARD.decode(value).map_err(|_| failure())?;
        String::from_utf8(transform(&encrypted, false)?).map_err(|_| failure())
    }

    fn failure() -> ApiError {
        ApiError::new(503, "CHANNEL_CREDENTIAL", "Windows 无法读写本机机器人凭据")
    }

    #[cfg(windows)]
    fn transform(bytes: &[u8], encrypt: bool) -> Result<Vec<u8>> {
        crate::security::dpapi_transform(bytes, encrypt).map_err(|()| failure())
    }

    #[cfg(not(windows))]
    fn transform(_: &[u8], _: bool) -> Result<Vec<u8>> {
        Err(failure())
    }
}

mod media {
    use crate::{
        error::{ApiError, Result},
        storage::Storage,
    };
    use tokio_util::sync::CancellationToken;

    pub(super) const IMAGE_LIMIT: usize = 3 * 1024 * 1024;

    pub(super) async fn read_image(
        storage: &Storage,
        alias: &str,
        cancel: &CancellationToken,
    ) -> Result<(&'static str, Vec<u8>)> {
        let bytes =
            crate::images::read_media(storage.media(alias).await?, 32 * 1024 * 1024, cancel).await?;
        if bytes.len() <= IMAGE_LIMIT {
            match crate::image_decode::sniff(&bytes).map(|(_, extension)| extension) {
                Some("png") => return Ok(("huiyu.png", bytes)),
                Some("jpg") => return Ok(("huiyu.jpg", bytes)),
                _ => {}
            }
        }
        tokio::task::spawn_blocking(move || {
            let mut reader =
                image::ImageReader::new(std::io::Cursor::new(&bytes)).with_guessed_format()?;
            let mut limits = image::Limits::default();
            limits.max_image_width = Some(8192);
            limits.max_image_height = Some(8192);
            limits.max_alloc = Some(160 * 1024 * 1024);
            reader.limits(limits);
            let source = reader
                .decode()
                .map_err(|_| ApiError::invalid("成图无法读取"))?;
            let mut output = Vec::new();
            image::codecs::jpeg::JpegEncoder::new_with_quality(&mut output, 88)
                .encode_image(&source.thumbnail(1600, 1600).to_rgb8())
                .map_err(|_| ApiError::invalid("成图无法转换"))?;
            if output.len() > IMAGE_LIMIT {
                return Err(ApiError::invalid("成图超出手机回传大小限制"));
            }
            Ok(("huiyu.jpg", output))
        })
        .await
        .map_err(|_| ApiError::invalid("成图转换未完成"))?
    }
}

mod pairing {
    use super::{
        AppState, QqFriend, QqGroup, QqPairKind, Result, Storage, read_bots, write_bots,
    };

    #[allow(clippy::too_many_arguments)]
    pub(super) async fn pair(
        app: &AppState,
        storage: &Storage,
        principal: &str,
        bot_id: &str,
        app_id: &str,
        kind: QqPairKind,
        target: &str,
        member_id: &str,
        code: &str,
    ) -> Result<Option<&'static str>> {
        let _lock = app.channels.write.lock().await;
        if !is_current(app, storage) {
            return Ok(None);
        }
        let mut bots = read_bots(app, storage, principal).await?;
        let Some(bot) = bots
            .iter_mut()
            .find(|bot| bot.id == bot_id && bot.enabled && bot.app_id == app_id)
        else {
            return Ok(None);
        };
        if kind == QqPairKind::Friend && bot.owner.as_deref() == Some(target) {
            return Ok(Some("你已经是我的主人，无需再绑定好友。"));
        }
        let key = (bot_id.to_owned(), kind);
        let label = app
            .channels
            .pairs
            .lock()
            .unwrap()
            .get(&key)
            .filter(|pair| pair.is_current(storage) && pair.code == code)
            .map(|pair| pair.label.clone());
        let Some(label) = label else { return Ok(None) };
        let replaced_owner = kind == QqPairKind::Owner
            && bot.private_muse
            && bot.owner.as_deref().is_some_and(|old| old != target);
        let confirmation = match kind {
            QqPairKind::Owner => {
                bot.owner = Some(target.into());
                bot.friends.retain(|friend| friend.id != target);
                "已绑定绘遇。现在可以直接发消息，或发送 /帮助 查看用法。"
            }
            QqPairKind::Friend => {
                let label = if label.is_empty() {
                    let tail = &target[target.len().saturating_sub(6)..];
                    format!("好友 · {tail}")
                } else {
                    label
                };
                if let Some(friend) = bot.friends.iter_mut().find(|friend| friend.id == target) {
                    friend.label = label;
                } else {
                    bot.friends.push(QqFriend {
                        id: target.into(),
                        label,
                    });
                }
                "已通过好友绑定，现在可以直接和我聊天啦。"
            }
            QqPairKind::Group => {
                if let Some(group) = bot.groups.iter_mut().find(|group| group.id == target) {
                    if !label.is_empty() {
                        group.label = label;
                    }
                    group.owner_member_id = Some(member_id.into());
                } else {
                    let tail = &target[target.len().saturating_sub(6)..];
                    bot.groups.push(QqGroup {
                        id: target.into(),
                        label: if label.is_empty() {
                            format!("QQ群 · {tail}")
                        } else {
                            label
                        },
                        owner_member_id: Some(member_id.into()),
                    });
                }
                "本群已绑定绘遇，已记住你的主人身份。@ 我就能聊天，也可以 @ 我发 /帮助。"
            }
        };
        let binding = bot.clone();
        let _admission = app.host.admit()?;
        write_bots(app, storage, principal, &bots).await?;
        app.channels.update_qq_bindings(&binding);
        if replaced_owner {
            app.channels.close_muse_qq();
            app.channels.updates.notify_one();
        }
        app.channels.pairs.lock().unwrap().remove(&key);
        Ok(Some(confirmation))
    }

    pub(super) fn is_current(app: &AppState, storage: &Storage) -> bool {
        app.host.check_available().is_ok()
            && app
                .host
                .storage()
                .is_some_and(|value| value.runtime_epoch() == storage.runtime_epoch())
    }
}

mod state_files {
    use super::{ApiError, AppState, Result, Settings, Storage};
    use serde::{Deserialize, Serialize, de::DeserializeOwned};
    use serde_json::{Value, json};
    use std::path::{Path, PathBuf};
    use tokio::io::AsyncWriteExt;

    #[derive(Default, Clone, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct BotStore {
        #[serde(default)]
        bots: Vec<Settings>,
    }

    fn settings_path(app: &AppState, storage: &Storage, principal: &str) -> PathBuf {
        state_path(app, storage, principal, &json!(["qq", "settings"]))
    }

    fn bots_path(app: &AppState, storage: &Storage, principal: &str) -> PathBuf {
        state_path(app, storage, principal, &json!(["qq", "bots"]))
    }

    pub(super) async fn read_bots(
        app: &AppState,
        storage: &Storage,
        principal: &str,
    ) -> Result<Vec<Settings>> {
        if let Some(store) = read::<BotStore>(&bots_path(app, storage, principal)).await? {
            return Ok(store.bots);
        }
        if let Some(legacy) = read::<Settings>(&settings_path(app, storage, principal)).await? {
            return Ok(vec![legacy]);
        }
        Ok(Vec::new())
    }

    pub(super) async fn write_bots(
        app: &AppState,
        storage: &Storage,
        principal: &str,
        bots: &[Settings],
    ) -> Result<()> {
        write(
            &bots_path(app, storage, principal),
            &BotStore {
                bots: bots.to_vec(),
            },
        )
        .await
    }

    pub(super) async fn read_bot(
        app: &AppState,
        storage: &Storage,
        principal: &str,
        bot_id: &str,
    ) -> Result<Option<Settings>> {
        Ok(read_bots(app, storage, principal)
            .await?
            .into_iter()
            .find(|bot| bot.id == bot_id))
    }

    pub(super) async fn read_bot_by_app_id(
        app: &AppState,
        storage: &Storage,
        principal: &str,
        app_id: &str,
    ) -> Result<Option<Settings>> {
        Ok(read_bots(app, storage, principal)
            .await?
            .into_iter()
            .find(|bot| bot.app_id == app_id))
    }

    pub(super) fn state_path(
        app: &AppState,
        storage: &Storage,
        principal: &str,
        slot: &Value,
    ) -> PathBuf {
        let key = crate::storage::json_fingerprint(&json!([storage.workspace_id(), principal, slot]));
        app.config
            .runtime_root
            .join("state/companion-channels")
            .join(format!("{key}.json"))
    }

    pub(super) async fn read<T: DeserializeOwned>(file: &Path) -> Result<Option<T>> {
        match tokio::fs::read(file).await {
            Ok(data) => serde_json::from_slice(&data)
                .map(Some)
                .map_err(|_| ApiError::invalid("本机消息连接记录无法读取")),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error.into()),
        }
    }

    pub(super) async fn write<T: Serialize>(file: &Path, value: &T) -> Result<()> {
        let parent = file.parent().expect("channel state directory");
        tokio::fs::create_dir_all(parent).await?;
        let (output, pending) = tempfile::NamedTempFile::new_in(parent)?.into_parts();
        let mut output = tokio::fs::File::from_std(output);
        output.write_all(&serde_json::to_vec(value)?).await?;
        output.sync_all().await?;
        drop(output);
        pending.persist(file).map_err(|error| error.error)?;
        Ok(())
    }
}
