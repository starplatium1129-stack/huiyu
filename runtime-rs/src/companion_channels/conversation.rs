mod turn;

pub(super) use drawing::batch_message;
use voice::{synthesize_voice, voice_fallback};

use super::*;
use crate::{chat::ChannelTurnOptions, voice::ChannelSpeech};
use std::collections::VecDeque;

#[derive(Deserialize, Serialize, Default)]
struct Record {
    seen: VecDeque<String>,
    history: Vec<Value>,
    batch: Option<Batch>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    photos: Vec<memory::Photo>,
}

#[derive(Clone, Deserialize, Serialize)]
pub(super) struct Batch {
    id: String,
    #[serde(default)]
    pub requested_by: Option<String>,
    pub message_id: String,
    pub received_at: u64,
    #[serde(default)]
    pub reply_omitted: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    photo_description: Option<String>,
    pub notified: bool,
    pub delivered: usize,
}

pub(super) struct Conversation {
    file: PathBuf,
    session: String,
    record: Record,
    qq: bool,
    qq_group: Option<String>,
}

pub(super) struct Context<'a> {
    pub app: &'a AppState,
    pub storage: &'a Storage,
    pub principal: &'a str,
    pub character: &'a str,
    pub chat_provider: crate::chat::ChannelProvider,
    pub is_owner: bool,
    pub owner_bond: crate::chat::ChannelOwnerBond,
    pub owner_call_name: &'a str,
    pub owner_note: &'a str,
    pub drawing: bool,
    pub voice: bool,
    pub voice_auto: bool,
    pub voice_profile: &'a str,
    pub group_member: Option<&'a str>,
    pub cancel: &'a CancellationToken,
}

pub(super) enum Reply {
    Text(String),
    Voice {
        caption: Option<String>,
        spoken: String,
        audio: Bytes,
    },
    Results(Value),
}

pub(super) struct Incoming<'a> {
    pub id: &'a str,
    pub received_at: u64,
    pub text: &'a str,
    pub quoted: Option<&'a str>,
}

pub(super) fn is_command(text: &str) -> bool {
    matches!(
        text,
        "/帮助" | "/help" | "/取图" | "/开始绘图" | "/取消" | "/语音"
    ) || text.starts_with("/语音 ")
}

#[derive(Clone, Copy)]
pub(super) enum DeliveryIssue {
    Voice,
    Drawing,
    DrawingBusy,
    DrawingWaiting,
    DrawingMemory,
    DrawingStopped,
}

impl DeliveryIssue {
    fn fallback(self) -> &'static str {
        match self {
            Self::Voice => "刚才那条语音没发成，我先打字。",
            Self::Drawing => "刚才那张图没弄好。",
            Self::DrawingBusy => "刚才那张还没弄好，这张得等一会儿。",
            Self::DrawingWaiting => "上一张还停着，这张得先等等。",
            Self::DrawingMemory => "这张图没弄出来。可以试试小一点的。",
            Self::DrawingStopped => "那张已经停了，手上还没出图。",
        }
    }
}

enum RespondOutcome {
    Text {
        answer: String,
        can_auto_voice: bool,
    },
    Voice {
        spoken: String,
        audio: Bytes,
    },
    Silent,
}

impl Conversation {
    pub async fn open(ctx: &Context<'_>, channel: &str, account: &str, peer: &str) -> Result<Self> {
        let file = state_path(
            ctx.app,
            ctx.storage,
            ctx.principal,
            &json!([channel, account, peer, ctx.character]),
        );
        let session = file.file_stem().unwrap().to_string_lossy().into_owned();
        let qq = matches!(channel, "qq" | "qq-friend" | "qq-group");
        let mut record: Record = read(&file).await?.unwrap_or_default();
        if qq
            && record.photos.is_empty()
            && let Some(batch) = record.batch.as_ref().filter(|batch| batch.delivered != 0)
        {
            memory::remember_photo(&mut record.photos, batch);
        }
        Ok(Self {
            file,
            session,
            record,
            qq,
            qq_group: (channel == "qq-group").then(|| qq::group_conversation_id(account, peer)),
        })
    }

    pub fn batch(&self) -> Option<&Batch> {
        self.record.batch.as_ref()
    }

    pub async fn remember_delivery(&mut self, count: usize, notified: bool) -> Result<()> {
        if let Some(batch) = &mut self.record.batch {
            batch.delivered += count;
            batch.notified |= notified;
            if self.qq && count != 0 {
                memory::remember_photo(&mut self.record.photos, batch);
            }
            self.save().await?;
        }
        Ok(())
    }

    pub fn has_seen(&self, id: &str) -> bool {
        self.record.seen.iter().any(|seen| seen == id)
    }

    pub fn recent_replies(&self) -> impl Iterator<Item = &str> {
        self.record.history.iter().rev().filter_map(|message| {
            (message["role"] == "assistant").then(|| message["content"].as_str()).flatten()
        }).take(16)
    }

    pub async fn receive(
        &mut self,
        ctx: &Context<'_>,
        incoming: &[Incoming<'_>],
    ) -> Result<Option<Reply>> {
        let mut accepted = Vec::new();
        for message in incoming {
            if self.has_seen(message.id) {
                continue;
            }
            self.record.seen.push_back(message.id.into());
            accepted.push(message);
        }
        let Some(latest) = accepted.last() else {
            return Ok(None);
        };
        while self.record.seen.len() > 200 {
            self.record.seen.pop_front();
        }
        let id = latest.id;
        let received_at = latest.received_at;
        let text = latest.text.trim();
        if is_command(text) || !self.qq {
            self.save().await?;
        }
        let output = match text {
            "/帮助" | "/help" if ctx.group_member.is_some() => Reply::Text(
                if ctx.voice {
                    "在群里 @ 我就能聊天。@ 我发 /语音 可朗读回复（或 /语音 要说的话），@ 我发 /取图 可查看本群绘图进度和收图，发起者可以发 /开始绘图 或 /取消。"
                } else {
                    "在群里 @ 我就能聊天。机主开启 Muse 后，直接 @ 我提问就由 Muse 回复，也可以保留 /muse 前缀。@ 我发 /取图 可查看本群的绘图进度和收图，发起者可以发 /开始绘图 或 /取消。"
                }
                .into(),
            ),
            "/帮助" | "/help" => Reply::Text(
                if ctx.voice {
                    "直接发文字就能聊天。开启语音后，可直接让我发语音，或发 /语音（可跟台词）听语音。开启手机绘图后可要求画图，/取图 查进度和收图，/开始绘图 开始已预览批次，/取消 停止绘图。"
                } else {
                    "直接发文字就能聊天。开启手机绘图后，可以说「画一张雨夜街景」。/取图 查看进度和未回传的成图，/开始绘图 开始已预览的批次，/取消 停止上次绘图。"
                }
                .into(),
            ),
            "/取图" | "/开始绘图" | "/取消" => self.batch_action(ctx, id, received_at, text).await?,
            _ if text == "/语音" || text.starts_with("/语音 ") => {
                self.voice_command(ctx, text.strip_prefix("/语音").unwrap_or("").trim())
                    .await?
            }
            _ => {
                let message_limit = if accepted.len() == 1 { 1200 } else { 2400 };
                let per_message = message_limit / accepted.len();
                let line = accepted
                    .iter()
                    .map(|message| {
                        let text: String = message.text.trim().chars().take(per_message).collect();
                        if let Some(quote) = message.quoted {
                            let quote: String = quote.chars().take(320).collect();
                            format!("（引用的群消息）{quote}\n（新消息）{text}")
                        } else {
                            text
                        }
                    })
                    .collect::<Vec<_>>()
                    .join("\n");
                let line = if let Some(member) = ctx.group_member {
                    if ctx.is_owner {
                        let tag = if ctx.owner_call_name.trim().is_empty() {
                            "机主（你的主人）".to_owned()
                        } else {
                            format!("机主·{}（你的主人）", ctx.owner_call_name.trim())
                        };
                        format!("{tag}：{line}")
                    } else {
                        let speaker =
                            crate::storage::json_fingerprint(&json!([self.session, member]));
                        format!("群友 {}：{line}", &speaker[..10])
                    }
                } else {
                    line
                };
                if self.qq {
                    self.push_history("user", line.clone()).await?;
                }
                match self.respond(ctx, id, received_at, &line).await? {
                    RespondOutcome::Text {
                        answer,
                        can_auto_voice,
                    } => {
                        if !self.qq {
                            self.record.history.push(json!({"role":"user","content":line}));
                            self.remember_reply(&answer).await?;
                        }
                        if ctx.voice_auto && can_auto_voice {
                            match tokio::time::timeout(
                                Duration::from_secs(90),
                                synthesize_voice(ctx, &answer, ChannelSpeech::default()),
                            )
                            .await
                            {
                                Ok(Ok(audio)) => self.voice_reply(ctx, answer, audio).await,
                                Ok(Err(error)) => {
                                    eprintln!("QQ 自动语音跳过：{}", error.code);
                                    Reply::Text(answer)
                                }
                                Err(_) => {
                                    eprintln!("QQ 自动语音超时，已回退文字回复");
                                    Reply::Text(answer)
                                }
                            }
                        } else {
                            Reply::Text(answer)
                        }
                    }
                    RespondOutcome::Voice { spoken, audio } => {
                        self.voice_reply(ctx, spoken, audio).await
                    }
                    RespondOutcome::Silent => return Ok(None),
                }
            }
        };
        Ok(Some(output))
    }

    pub async fn remember_reply(&mut self, text: &str) -> Result<()> {
        let result = self.push_history("assistant", text.to_owned()).await;
        if let Err(error) = &result {
            eprintln!("消息对话记录保存失败：{}", error.code);
        }
        result
    }

    async fn push_history(&mut self, role: &str, text: String) -> Result<()> {
        self.record
            .history
            .push(json!({"role":role,"content":text}));
        memory::trim(&mut self.record.history, self.qq);
        self.save().await
    }

    fn chat_context(&self, ctx: &Context<'_>) -> (Vec<Value>, Vec<String>) {
        if self.qq {
            memory::context(
                &self.record.history,
                &self.record.photos,
                ctx.group_member.is_some(),
            )
        } else {
            (self.record.history.clone(), Vec::new())
        }
    }

    pub async fn delivery_reply(&self, ctx: &Context<'_>, issue: DeliveryIssue) -> String {
        let fallback = issue.fallback();
        let Some(chat) = ctx.app.chat.as_ref().filter(|_| self.qq) else {
            return fallback.into();
        };
        let (messages, memories) = self.chat_context(ctx);
        let answer = tokio::time::timeout(
            Duration::from_secs(5),
            chat.channel_turn(
                ctx.app,
                ctx.character,
                &self.session,
                &messages,
                ChannelTurnOptions {
                    delivery_issue: Some(fallback),
                    ..ctx.chat_options(&memories)
                },
                ctx.cancel,
            ),
        )
        .await;
        if let Ok(Ok(answer)) = answer {
            let text = answer.text.trim();
            if !text.is_empty() && answer.tools.is_empty() && text.chars().count() <= 100 {
                return text.to_owned();
            }
        }
        fallback.into()
    }

    async fn save(&self) -> Result<()> {
        write(&self.file, &self.record).await
    }
}

impl Context<'_> {
    fn chat_options<'a>(&'a self, memories: &'a [String]) -> ChannelTurnOptions<'a> {
        ChannelTurnOptions {
            in_group: self.group_member.is_some(),
            is_owner: self.is_owner,
            owner_bond: self.owner_bond,
            owner_call_name: self.owner_call_name,
            owner_note: self.owner_note,
            provider: self.chat_provider,
            memories,
            ..Default::default()
        }
    }
}

mod drawing {
    use super::*;
    use crate::images::remote::muse::companion;

    impl Conversation {
        pub async fn current_batch(&self, ctx: &Context<'_>) -> Result<Value> {
            self.load_batch(ctx, &Method::GET).await
        }

        pub(super) fn can_control_batch(&self, ctx: &Context<'_>) -> bool {
            ctx.group_member.is_none()
                || self.batch().and_then(|batch| batch.requested_by.as_deref()) == ctx.group_member
        }

        pub(super) async fn batch_action(
            &mut self,
            ctx: &Context<'_>,
            id: &str,
            received_at: u64,
            command: &str,
        ) -> Result<Reply> {
            if self.batch().is_none() {
                return Ok(Reply::Text("这个手机会话还没有绘图批次。".into()));
            }
            let method = match command {
                "/取消" => Method::DELETE,
                "/开始绘图" if ctx.drawing => Method::PATCH,
                _ => Method::GET,
            };
            if method != Method::GET && !self.can_control_batch(ctx) {
                return Ok(Reply::Text("请让发起这批绘图的群成员来操作。".into()));
            }
            let value = self.load_batch(ctx, &method).await?;
            if method == Method::PATCH
                && value["state"] == "running"
                && let Some(batch) = &mut self.record.batch
            {
                batch.message_id = id.into();
                batch.received_at = received_at;
                batch.reply_omitted = false;
                batch.notified = false;
                self.save().await?;
            }
            if command == "/取图" {
                return Ok(Reply::Results(value));
            }
            Ok(Reply::Text(batch_message(&value)))
        }

        pub(super) async fn load_batch(&self, ctx: &Context<'_>, method: &Method) -> Result<Value> {
            let Some(batch) = self.batch() else {
                return Ok(Value::Null);
            };
            self.draw(ctx, method, &batch.id, &[]).await
        }

        pub(super) async fn draw(
            &self,
            ctx: &Context<'_>,
            method: &Method,
            id: &str,
            bytes: &[u8],
        ) -> Result<Value> {
            if ctx.cancel.is_cancelled() || !is_current(ctx.app, ctx.storage) {
                return Err(ApiError::invalid("工作区已切换"));
            }
            let _admission = ctx.app.host.admit_owned()?;
            companion::batch_for_channel(ctx.app, ctx.storage, ctx.principal, method, id, bytes).await
        }
    }

    pub(in crate::companion_channels) fn batch_message(batch: &Value) -> String {
        match batch["state"].as_str() {
            Some("draft") => format!(
                "出图方案已准备，共 {} 张。发 /开始绘图 确认，或发 /取消。",
                batch["jobs"].as_array().map_or(0, Vec::len)
            ),
            Some("running") => {
                let jobs = batch["jobs"].as_array();
                let done = jobs
                    .into_iter()
                    .flatten()
                    .filter(|job| {
                        matches!(
                            job["status"].as_str(),
                            Some("succeeded" | "failed" | "cancelled")
                        )
                    })
                    .count();
                format!(
                    "本机出图已处理 {done}/{} 张。发 /取图 查进度，或发 /取消。",
                    jobs.map_or(0, Vec::len)
                )
            }
            Some("cancelling") => "正在停止这批图片。".into(),
            Some("cancelled") => "这批出图已停止。已完成的图可以发 /取图 收取。".into(),
            Some("paused") => "本机绘图暂停。发 /开始绘图 继续。".into(),
            Some("succeeded" | "failed") => "这批绘图已处理。发 /取图 收取成图。".into(),
            _ => "还没有查到这个批次的回执。".into(),
        }
    }
}

mod memory {
    use super::*;
    use std::collections::HashSet;

    const STORED_MESSAGES: usize = 96;
    const RECENT_MESSAGES: usize = 16;
    const RECENT_TEXT_LIMIT: usize = 6000;
    const STORED_PHOTOS: usize = 4;

    #[derive(Deserialize, Serialize)]
    pub(super) struct Photo {
        batch: String,
        description: Option<String>,
        count: usize,
    }

    pub(super) fn trim(history: &mut Vec<Value>, qq: bool) {
        let limit = if qq { STORED_MESSAGES } else { 12 };
        let excess = history.len().saturating_sub(limit);
        history.drain(..excess);
    }

    pub(super) fn remember_photo(photos: &mut Vec<Photo>, batch: &Batch) {
        if let Some(photo) = photos.iter_mut().find(|photo| photo.batch == batch.id) {
            photo.count = batch.delivered;
            return;
        }
        photos.push(Photo {
            batch: batch.id.clone(),
            description: batch.photo_description.clone(),
            count: batch.delivered,
        });
        if photos.len() > STORED_PHOTOS {
            photos.remove(0);
        }
    }

    pub(super) fn context(
        history: &[Value],
        photos: &[Photo],
        in_group: bool,
    ) -> (Vec<Value>, Vec<String>) {
        let mut used = 0;
        let recent_count = history
            .iter()
            .rev()
            .take(RECENT_MESSAGES)
            .take_while(|message| {
                used += message["content"]
                    .as_str()
                    .unwrap_or("")
                    .encode_utf16()
                    .count();
                used <= RECENT_TEXT_LIMIT
            })
            .count();
        let (older, recent) = history.split_at(history.len() - recent_count);
        let query = recent
            .iter()
            .rev()
            .find(|message| message["role"] == "user")
            .and_then(|message| message["content"].as_str())
            .unwrap_or("");
        let terms = pairs(utterance(query, in_group));
        let mut notes = Vec::new();
        for (i, photo) in photos.iter().rev().take(2).enumerate() {
            let label = if i == 0 {
                "最近发过"
            } else {
                "再上一批发过"
            };
            let detail = photo.description.as_deref().unwrap_or("未记录画面描述");
            notes.push(format!("{label} {} 张图。{detail}", photo.count));
        }

        let mut matches = older
            .iter()
            .enumerate()
            .rev()
            .filter_map(|(i, message)| {
                let line = message["content"].as_str()?;
                (message["role"] == "user").then(|| {
                    (
                        i,
                        pairs(utterance(line, in_group))
                            .intersection(&terms)
                            .count(),
                        line,
                    )
                })
            })
            .collect::<Vec<_>>();
        // Keep one recent piece of older context, then prefer excerpts that match the new topic.
        let nearest = matches.first().map(|entry| entry.0);
        matches
            .sort_unstable_by_key(|&(i, score, _)| (Some(i) != nearest, std::cmp::Reverse((score, i))));
        for (i, score, line) in matches {
            if notes.len() == 4 {
                break;
            }
            if score < 2 && Some(i) != nearest {
                continue;
            }
            let line: String = line.trim().chars().take(100).collect();
            let label = if in_group {
                "之前的群聊记录"
            } else {
                "对方在之前聊天里提过"
            };
            let note = format!("{label}：“{line}”");
            if !line.is_empty() && !notes.contains(&note) {
                notes.push(note);
            }
        }
        (recent.to_vec(), notes)
    }

    fn utterance(text: &str, in_group: bool) -> &str {
        if in_group {
            text.split_once('：').map_or(text, |(_, spoken)| spoken)
        } else {
            text
        }
    }

    fn pairs(text: &str) -> HashSet<(char, char)> {
        text.chars()
            .zip(text.chars().skip(1))
            .filter(|(a, b)| a.is_alphanumeric() && b.is_alphanumeric())
            .collect()
    }
}

mod voice {
    use super::*;

    impl Conversation {
        pub(super) async fn voice_command(&self, ctx: &Context<'_>, content: &str) -> Result<Reply> {
            if !ctx.voice {
                return Ok(Reply::Text("这会儿发不了语音，我们先用文字聊吧。".into()));
            }
            let spoken = if !content.is_empty() {
                content.to_owned()
            } else if let Some(last) = self
                .record
                .history
                .iter()
                .rev()
                .find(|item| item["role"] == "assistant")
                .and_then(|item| item["content"].as_str())
                .map(str::trim)
                .filter(|value| !value.is_empty())
            {
                last.to_owned()
            } else {
                return Ok(Reply::Text(
                    "还没有可以朗读的上一条回复，可以直接发送「/语音 要说的话」。".into(),
                ));
            };
            Ok(
                match synthesize_voice(ctx, &spoken, ChannelSpeech::default()).await {
                    Ok(audio) => self.voice_reply(ctx, spoken, audio).await,
                    Err(error) => Reply::Text(voice_fallback(&spoken, &error)),
                },
            )
        }

        pub(super) async fn voice_reply(
            &self,
            ctx: &Context<'_>,
            spoken: String,
            audio: Bytes,
        ) -> Reply {
            let caption = if self.qq {
                None
            } else {
                self.voice_caption(ctx, &spoken).await
            };
            Reply::Voice {
                caption,
                spoken,
                audio,
            }
        }

        pub(in crate::companion_channels) async fn voice_caption(
            &self,
            ctx: &Context<'_>,
            spoken: &str,
        ) -> Option<String> {
            let line: String = spoken.trim().chars().take(500).collect();
            if !line.chars().any(crate::voice::is_kana) {
                return Some(line);
            }
            let chat = ctx.app.chat.as_ref()?;
            let message = [json!({"role":"user","content":line})];
            let reply = tokio::time::timeout(
                Duration::from_secs(15),
                chat.channel_turn(
                    ctx.app,
                    ctx.character,
                    &self.session,
                    &message,
                    ChannelTurnOptions {
                        caption_only: true,
                        provider: ctx.chat_provider,
                        ..Default::default()
                    },
                    ctx.cancel,
                ),
            )
            .await
            .ok()?
            .ok()?;
            let caption = reply.text.trim();
            (!caption.is_empty()).then(|| caption.chars().take(500).collect())
        }
    }

    pub(super) fn voice_fallback(spoken: &str, error: &ApiError) -> String {
        eprintln!("QQ 语音合成失败：{}", error.code);
        format!("{}\n{spoken}", DeliveryIssue::Voice.fallback())
    }

    pub(super) async fn synthesize_voice(
        ctx: &Context<'_>,
        text: &str,
        options: ChannelSpeech<'_>,
    ) -> Result<Bytes> {
        let voice = ctx
            .app
            .voice
            .as_ref()
            .ok_or_else(|| ApiError::new(409, "VOICE_DISABLED", "语音服务未启用"))?;
        voice
            .synthesize_channel_mp3(ctx.app, text, ctx.voice_profile, options, ctx.cancel)
            .await
    }
}
