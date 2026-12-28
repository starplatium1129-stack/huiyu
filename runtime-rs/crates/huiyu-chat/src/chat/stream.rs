use super::{
    Duration, Error, Result,
    compatible::Decoder,
    ollama::Permit,
    responses::{self, Decoder as ResponsesDecoder, Session as ResponsesSession},
};
use axum::{
    body::{Body, Bytes},
    response::{IntoResponse, Response},
};
use futures_util::StreamExt;
mod lines;
mod sse;
pub(crate) mod irodori_cues;
pub use irodori_cues::infer_irodori_cue_emotion;
pub mod japanese_voice;
pub mod speculative_voice;
use japanese_voice::JapaneseVoice;
use lines::Lines;
pub use speculative_voice::SpeculativeVoiceHook;
use speculative_voice::FirstSentenceSpeculator;
use serde::Serialize;
use serde_json::{Value, json};
use std::{collections::VecDeque, convert::Infallible};
use tokio_util::sync::CancellationToken;

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum Event {
    Meta {
        model: String,
        #[serde(rename = "queueWaitMs")]
        queue_wait_ms: u64,
        #[serde(rename = "matchedLore", skip_serializing_if = "Vec::is_empty")]
        matched_lore: Vec<String>,
    },
    Reasoning {
        content: String,
    },
    Token {
        content: String,
    },
    JapaneseSpeechMode {
        #[serde(rename = "speechFirst")]
        speech_first: bool,
    },
    JapaneseSpeechChunk {
        content: String,
    },
    JapaneseSpeech {
        content: String,
    },
    Drawing {
        drawing: serde_json::Map<String, Value>,
    },
    ToolCall(Box<ToolCall>),
    KeepAlive,
    Done,
}
#[derive(Serialize)]
pub struct ToolCall {
    pub index: usize,
    pub id: String,
    pub name: String,
    pub arguments: String,
    pub reasoning: String,
    #[serde(rename = "thoughtSignature", skip_serializing_if = "Option::is_none")]
    pub thought_signature: Option<String>,
}

pub enum Protocol {
    Ollama,
    Sse,
    ResponsesSse(Box<ResponsesSession>),
    Json,
}
pub struct Prepared {
    pub response: reqwest::Response,
    pub model: String,
    pub wait_ms: u64,
    pub protocol: Protocol,
    pub permit: Option<Permit>,
    pub japanese_voice: bool,
}
struct Events {
    lines: Lines,
    protocol: Protocol,
    decoder: Decoder,
    responses: ResponsesDecoder,
    sse: sse::Frames,
    pending: VecDeque<Event>,
    json: String,
    finished: bool,
    reject_refusals: bool,
    shutdown: CancellationToken,
    _permit: Option<Permit>,
    japanese_voice: Option<JapaneseVoice>,
    voice_events: VecDeque<Event>,
    saw_tool_call: bool,
    speculative_voice: Option<FirstSentenceSpeculator>,
    speculative_abort: Option<CancellationToken>,
    completed_cleanly: bool,
}
impl Drop for Events {
    fn drop(&mut self) {
        if !self.completed_cleanly {
            if let Some(abort) = self.speculative_abort.take() {
                abort.cancel();
            }
            if let Some(spec) = self.speculative_voice.as_ref() {
                spec.cancel_in_flight("stream_aborted");
            }
        }
    }
}
impl Events {
    fn observe_event(&mut self, event: &Event) {
        match event {
            Event::ToolCall(_) => {
                self.saw_tool_call = true;
                if let Some(spec) = self.speculative_voice.as_mut() {
                    spec.on_tool_call();
                }
            }
            Event::JapaneseSpeechChunk { content } => {
                if let Some(spec) = self.speculative_voice.as_mut() {
                    spec.on_japanese_chunk(content);
                }
            }
            Event::Token { content } if self.japanese_voice.is_none() => {
                if let Some(spec) = self.speculative_voice.as_mut() {
                    spec.push_token(content);
                }
            }
            Event::Done => {
                self.completed_cleanly = true;
            }
            _ => {}
        }
    }
    async fn next(&mut self) -> Result<Option<Event>> {
        loop {
            if let Some(event) = self.voice_events.pop_front() {
                self.observe_event(&event);
                return Ok(Some(event));
            }
            if let Some(event) = self.pending.pop_front() {
                match event {
                    Event::Token { content } => {
                        if let Some(voice) = self.japanese_voice.as_mut() {
                            // Tool deltas may arrive before the decoder publishes validated calls.
                            let speak = !self.saw_tool_call
                                && !self.decoder.has_tool_calls()
                                && !self.responses.has_tool_calls()
                                && !self
                                    .pending
                                    .iter()
                                    .any(|event| matches!(event, Event::ToolCall(_)));
                            voice.push(content, &mut self.voice_events, speak);
                            continue;
                        }
                        let ev = Event::Token { content };
                        self.observe_event(&ev);
                        return Ok(Some(ev));
                    }
                    Event::Done => {
                        if let Some(voice) = self.japanese_voice.take() {
                            let speak = !self.saw_tool_call
                                && !self.decoder.has_tool_calls()
                                && !self.responses.has_tool_calls();
                            voice.finish(&mut self.voice_events, speak);
                            self.voice_events.push_back(Event::Done);
                            continue;
                        }
                        self.completed_cleanly = true;
                        return Ok(Some(Event::Done));
                    }
                    event => {
                        self.observe_event(&event);
                        return Ok(Some(event));
                    }
                }
            }
            if self.finished {
                return Ok(None);
            }
            let session_cancel = async {
                match &self.protocol {
                    Protocol::ResponsesSse(session) => session.cancel.cancelled().await,
                    _ => std::future::pending().await,
                }
            };
            let line = tokio::select! {
                _ = self.shutdown.cancelled() => return Err(Error::stream("ABORTED", "聊天已停止")),
                _ = session_cancel => return Err(responses::session_ended()),
                line = self.lines.next() => line?,
            };
            match &self.protocol {
                Protocol::Ollama => match line {
                    Some(line) if line.trim().is_empty() => {}
                    Some(line) => {
                        let mut item: Value = serde_json::from_str(&line).map_err(|_| {
                            Error::stream(
                                "INVALID_NDJSON",
                                "Ollama returned an invalid stream event",
                            )
                        })?;
                        if item.get("error").is_some_and(|error| !error.is_null()) {
                            return Err(Error::stream("INVALID_NDJSON", "Ollama 返回了流错误"));
                        }
                        if !item.is_object()
                            || item.get("done").is_some_and(|v| !v.is_boolean())
                            || item["message"]
                                .get("content")
                                .is_some_and(|v| !v.is_string())
                        {
                            return Err(Error::stream("INVALID_NDJSON", "Invalid stream fields"));
                        }
                        if let Some(Value::String(content)) = item
                            .get_mut("message")
                            .and_then(|message| message.get_mut("content"))
                            && !content.is_empty()
                        {
                            self.pending.push_back(Event::Token {
                                content: std::mem::take(content),
                            });
                        }
                        if item["done"] == true {
                            self.pending.push_back(Event::Done);
                            self.finished = true;
                        }
                    }
                    None => {
                        return Err(Error::stream(
                            "INCOMPLETE_STREAM",
                            "Ollama stream ended without done",
                        ));
                    }
                },
                Protocol::Sse => {
                    if let Some(line) = line {
                        match self.sse.push(&line)? {
                            Some(sse::Frame::Event(event)) => {
                                self.check_compatible_refusal(&event)?;
                                self.pending.extend(self.decoder.decode(event)?.into_iter().flatten());
                            }
                            Some(sse::Frame::Done) => self.finish()?,
                            None => {}
                        }
                    } else {
                        self.sse.end(self.decoder.terminal)?;
                        self.finish()?;
                    }
                }
                Protocol::ResponsesSse(session) => {
                    if let Some(line) = line {
                        match self.sse.push(&line)? {
                            Some(sse::Frame::Event(event)) => {
                                if self.reject_refusals && responses_refusal(&event) {
                                    return Err(vision_refusal());
                                }
                                let decoded = match self.responses.decode(event, session.request_id.as_deref()) {
                                    Ok(events) => events,
                                    Err(error) => {
                                        session.recover(&error).await?;
                                        return Err(error);
                                    }
                                };
                                if self.responses.completed {
                                    self.finished = true;
                                }
                                self.pending.extend(decoded);
                            }
                            Some(sse::Frame::Done) => {
                                if !self.responses.completed {
                                    return Err(Error::stream(
                                        "INCOMPLETE_STREAM",
                                        "ChatGPT 响应未收到完成事件即结束",
                                    ));
                                }
                                self.finished = true;
                            }
                            None => {}
                        }
                    } else {
                        self.sse.end(self.responses.completed)?;
                        if !self.responses.completed {
                            return Err(Error::stream(
                                "INCOMPLETE_STREAM",
                                "ChatGPT 响应未收到完成事件即结束",
                            ));
                        }
                        self.finished = true;
                    }
                }
                Protocol::Json => {
                    if let Some(line) = line {
                        self.json.push_str(&line);
                        self.json.push('\n');
                    } else {
                        if self.json.trim().is_empty() {
                            return Err(Error::stream("INCOMPLETE_STREAM", "上游返回空响应"));
                        }
                        let source = std::mem::take(&mut self.json);
                        let value: Value = serde_json::from_str(&source).map_err(|_| {
                            Error::stream("INVALID_JSON", "自定义 API 返回了无法识别的响应")
                        })?;
                        self.check_compatible_refusal(&value)?;
                        let missing_message = value["choices"]
                            .as_array()
                            .and_then(|v| v.first())
                            .and_then(|v| v.get("message"))
                            .is_none_or(|v| v.is_null());
                        let decoded = self.decoder.decode(value)?;
                        if missing_message {
                            return Err(Error::stream("INVALID_JSON", "非流式响应缺少消息"));
                        }
                        self.pending.extend(decoded.into_iter().flatten());
                        self.finish()?;
                    }
                }
            }
        }
    }
    fn check_compatible_refusal(&self, value: &Value) -> Result<()> {
        let choice = &value["choices"][0];
        if self.reject_refusals
            && (choice["finish_reason"] == "content_filter"
                || [&choice["message"]["refusal"], &choice["delta"]["refusal"]]
                    .iter()
                    .any(|refusal| refusal.as_str().is_some_and(|text| !text.trim().is_empty())))
        {
            return Err(vision_refusal());
        }
        Ok(())
    }

    fn finish(&mut self) -> Result<()> {
        self.pending.extend(self.decoder.finish()?);
        self.finished = true;
        Ok(())
    }
}

fn responses_refusal(event: &Value) -> bool {
    fn contains_refusal(parts: &Value) -> bool {
        parts.as_array().into_iter().flatten().any(|part| part["type"] == "refusal")
    }
    event["type"].as_str().is_some_and(|kind| kind.starts_with("response.refusal."))
        || event["part"]["type"] == "refusal"
        || contains_refusal(&event["item"]["content"])
        || event["response"]["output"].as_array().into_iter().flatten()
            .any(|item| contains_refusal(&item["content"]))
}

fn vision_refusal() -> Error {
    Error::stream("VISION_REFUSAL", "视觉服务拒绝描述此图")
}

fn events(
    prepared: Prepared,
    matched_lore: Vec<String>,
    speculative_voice: Option<SpeculativeVoiceHook>,
    shutdown: CancellationToken,
) -> Events {
    let wait = prepared.wait_ms;
    let vendor = super::validation::vendor(prepared.response.url());
    let mut pending = VecDeque::from([Event::Meta {
        model: prepared.model,
        queue_wait_ms: wait,
        matched_lore,
    }]);
    if prepared.japanese_voice {
        pending.push_back(Event::JapaneseSpeechMode { speech_first: true });
    }
    let (spec_probe, spec_abort) = match speculative_voice {
        Some(hook) => {
            let abort = CancellationToken::new();
            let probe = FirstSentenceSpeculator::new(hook, abort.clone());
            (Some(probe), Some(abort))
        }
        None => (None, None),
    };
    Events {
        lines: Lines::new(
            prepared.response.bytes_stream().boxed(),
            Duration::from_secs(if matches!(prepared.protocol, Protocol::Ollama) {
                180
            } else {
                120
            }),
            matches!(prepared.protocol, Protocol::Sse | Protocol::ResponsesSse(_)),
        ),
        protocol: prepared.protocol,
        decoder: Decoder::new(vendor),
        responses: ResponsesDecoder::default(),
        sse: sse::Frames::default(),
        pending,
        json: String::new(),
        finished: false,
        reject_refusals: false,
        shutdown,
        _permit: prepared.permit,
        japanese_voice: prepared.japanese_voice.then(JapaneseVoice::default),
        voice_events: VecDeque::new(),
        saw_tool_call: false,
        speculative_voice: spec_probe,
        speculative_abort: spec_abort,
        completed_cleanly: false,
    }
}

pub async fn collect_text(prepared: Prepared, cancel: CancellationToken) -> Result<String> {
    collect_text_events(events(prepared, Vec::new(), None, cancel)).await
}

pub async fn collect_vision(prepared: Prepared, cancel: CancellationToken) -> Result<String> {
    let mut stream = events(prepared, Vec::new(), None, cancel);
    stream.reject_refusals = true;
    collect_text_events(stream).await
}

async fn collect_text_events(mut events: Events) -> Result<String> {
    let mut text = String::new();
    let mut saw_reasoning = false;
    while let Some(event) = events.next().await? {
        match event {
            Event::Done => {
                return if text.trim().is_empty() {
                    let message = if saw_reasoning {
                        "AI 仅输出思考过程而未返回正文，请稍后重试或切换模型"
                    } else {
                        "AI 返回空内容"
                    };
                    Err(Error::stream("EMPTY_RESPONSE", message))
                } else {
                    Ok(text)
                };
            }
            Event::Reasoning { content } if !content.trim().is_empty() => {
                saw_reasoning = true;
            }
            Event::Token { content: token } => {
                if text.len().saturating_add(token.len()) > 1024 * 1024 {
                    return Err(Error::stream("RESPONSE_TOO_LARGE", "AI 响应超过字节预算"));
                }
                text.push_str(&token);
            }
            _ => {}
        }
    }
    Err(Error::stream("INCOMPLETE_STREAM", "AI 响应中断"))
}

pub async fn collect_channel(
    prepared: Prepared,
    cancel: CancellationToken,
) -> Result<(String, Vec<ToolCall>)> {
    let mut events = events(prepared, Vec::new(), None, cancel);
    let mut text = String::new();
    let mut calls = Vec::new();
    while let Some(event) = events.next().await? {
        match event {
            Event::Done => return Ok((text, calls)),
            Event::Token { content } if text.len() + content.len() <= 64 * 1024 => {
                text.push_str(&content);
            }
            Event::ToolCall(call) if calls.len() < 8 => calls.push(*call),
            Event::Token { .. } | Event::ToolCall(_) => {
                return Err(Error::stream("RESPONSE_TOO_LARGE", "消息回复过长"));
            }
            _ => {}
        }
    }
    Err(Error::stream("INCOMPLETE_STREAM", "消息回复中断"))
}

pub fn response(
    prepared: Prepared,
    matched_lore: Vec<String>,
    speculative_voice: Option<SpeculativeVoiceHook>,
    shutdown: CancellationToken,
) -> Response {
    let wait = prepared.wait_ms;
    let cancel = shutdown.child_token();
    let events = futures_util::stream::try_unfold(
        events(prepared, matched_lore, speculative_voice, cancel.clone()),
        |mut events| async move { Ok(events.next().await?.map(|event| (event, events))) },
    );
    from_events(events, wait, cancel)
}

pub fn from_events(
    events: impl futures_util::Stream<Item = Result<Event>> + Send + 'static,
    wait: u64,
    cancel: CancellationToken,
) -> Response {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(600);
    let guard = cancel.clone().drop_guard();
    let (send, receive) = tokio::sync::mpsc::channel(4);
    let (finished, terminal) = tokio::sync::oneshot::channel();
    // A connected client can stop polling the body. Keep the deadline outside
    // that body so blocked delivery still releases the Ollama queue and upstream.
    tokio::spawn(async move {
        let relay = async move {
            futures_util::pin_mut!(events);
            while let Some(event) = events.next().await {
                let value = event.map_err(|error| (error.message, Some(error.code), error.upstream))?;
                let mut bytes = serde_json::to_vec(&value).unwrap();
                bytes.push(b'\n');
                drop(value);
                send.send(Bytes::from(bytes))
                    .await
                    .map_err(|_| ("聊天连接已关闭".to_owned(), None, None))?;
            }
            Ok(())
        };
        let result = tokio::select! {
            biased;
            _ = cancel.cancelled() => Err(("聊天已停止".to_owned(), Some("ABORTED".to_owned()), None)),
            _ = tokio::time::sleep_until(deadline) => Err(("聊天流超时".to_owned(), Some("UPSTREAM_TIMEOUT".to_owned()), None)),
            result = relay => result,
        };
        let _ = finished.send(result);
    });
    // The terminal result has its own slot: a full data channel must not hide
    // timeout/cancellation as a clean EOF when the reader eventually resumes.
    let stream = futures_util::stream::unfold(
        (receive, Some(terminal), guard),
        |(mut receive, mut terminal, guard)| async move {
            let bytes = if let Some(bytes) = receive.recv().await {
                bytes
            } else {
                match terminal.take()?.await {
                    Ok(Ok(())) => return None,
                    result => {
                        let (message, code, upstream) = match result {
                            Ok(Err(error)) => error,
                            _ => ("聊天流中断".to_owned(), None, None),
                        };
                        let mut payload = json!({"type":"error","error":message});
                        if let Some(code) = code {
                            payload["code"] = Value::String(code);
                        }
                        if let Some(upstream) = upstream {
                            payload["upstream"] = json!(upstream);
                        }
                        let mut bytes = serde_json::to_vec(&payload).unwrap();
                        bytes.push(b'\n');
                        Bytes::from(bytes)
                    }
                }
            };
            Some((Ok::<Bytes, Infallible>(bytes), (receive, terminal, guard)))
        },
    );
    let mut response = Body::from_stream(stream).into_response();
    let headers = response.headers_mut();
    headers.insert(
        "content-type",
        "application/x-ndjson; charset=utf-8".parse().unwrap(),
    );
    headers.insert("cache-control", "no-store".parse().unwrap());
    headers.insert("x-accel-buffering", "no".parse().unwrap());
    headers.insert("x-chat-queue-wait", wait.to_string().parse().unwrap());
    response
}

#[cfg(test)]
mod blood_chat_bench {
    use super::*;
    use crate::chat::persona::card::{ExternalLorebook, match_lore};
    use huiyu_catalog::card::{LoreEntry, parse_document};
    use std::time::Instant;

    fn median_ns(samples: &mut [u128]) -> u128 {
        samples.sort_unstable();
        samples[samples.len() / 2]
    }

    fn build_bench_lore() -> ExternalLorebook {
        let mut entries = Vec::with_capacity(24);
        entries.push(LoreEntry {
            comment: "常驻背景".into(),
            constant: true,
            insertion_order: 1,
            position: json!("before_char"),
            content: "姬松学园位于安静的海滨小镇。".into(),
            ..Default::default()
        });
        entries.push(LoreEntry {
            comment: "魔女契约".into(),
            keys: vec!["魔女".into(), "magic".into(), "契约".into()],
            whole_words: true,
            insertion_order: 10,
            position: json!("after_char"),
            content: "星夜下觉醒了星尘秘术与心之碎片。".into(),
            ..Default::default()
        });
        entries.push(LoreEntry {
            comment: "递归连锁".into(),
            keys: vec!["星尘秘术".into()],
            insertion_order: 20,
            position: json!(4),
            depth: Some(2),
            content: "星尘秘术需要在宁静的社团教室才能稳定施展。".into(),
            ..Default::default()
        });
        for i in 3..24 {
            entries.push(LoreEntry {
                comment: format!("条目_{i}"),
                keys: vec![format!("keyword_{i}"), format!("词条_{i}")],
                secondary_keys: vec![format!("辅助_{i}")],
                selective: true,
                insertion_order: (i * 10) as i64,
                position: json!("after_char"),
                content: format!("无关世界书内容编号 {i}，用于模拟真实 24 条世界书扫描开销。"),
                ..Default::default()
            });
        }
        ExternalLorebook {
            entries,
            budget: Some(4000),
            recursive: Some(true),
        }
    }

    #[test]
    #[ignore]
    fn rust_chat_vs_blood_bench() {
        let card_bytes: &[u8] = include_bytes!("../../../../src/chat/cards/nene.json");
        let (_, warm) = parse_document(card_bytes).unwrap();
        let mut card_samples = Vec::with_capacity(1001);
        let mut name = warm.name;
        for _ in 0..1001 {
            let t0 = Instant::now();
            let (_, c) = parse_document(card_bytes).unwrap();
            card_samples.push(t0.elapsed().as_nanos());
            name = c.name;
        }

        let ext = build_bench_lore();
        let body = json!({
            "messages": [
                {"role": "user", "content": "今天放学后我们去天台看看风景吧。"},
                {"role": "assistant", "content": "对了，刚才聊到的 magic 到底是怎么回事呀？"},
                {"role": "user", "content": "我有点好奇社团活动室里的秘密。"}
            ]
        });
        let mut lore_samples = Vec::with_capacity(2001);
        let mut lore_hits = 0usize;
        for _ in 0..2001 {
            let t0 = Instant::now();
            let hits = match_lore(None, Some(&ext), &body);
            lore_samples.push(t0.elapsed().as_nanos());
            lore_hits = hits.len();
        }

        let voice_chunks = [
            "[mood=jealous][[voi",
            "ce-ja]]（吃醋）べ、別に気にしてないもん……（小声）本当はちょっとだけ寂しかったんだよ？♡",
            "ゆっくり話してね、ちゃんと聞いてるから！♪[[/voi",
            "ce-ja]]才、才没有在意呢……其实只是有一点点寂寞啦。你慢慢说，我会认真听的。",
        ];
        let mut voice_samples = Vec::with_capacity(2001);
        let mut voice_evs = 0usize;
        let mut voice_emo = "";
        for _ in 0..2001 {
            let t0 = Instant::now();
            let mut sp = JapaneseVoice::default();
            let mut evs = VecDeque::new();
            for c in &voice_chunks {
                sp.push((*c).to_owned(), &mut evs, true);
            }
            sp.finish(&mut evs, true);
            let mut emo = "";
            for ev in &evs {
                if let Event::JapaneseSpeechChunk { content } = ev
                    && let Some(e) = infer_irodori_cue_emotion(content)
                {
                    emo = e;
                }
            }
            voice_samples.push(t0.elapsed().as_nanos());
            voice_evs = evs.len();
            voice_emo = emo;
        }

        let sse_lines = [
            r#"data: {"type":"response.reasoning_text.delta","delta":"thinking about draw"}"#,
            r#"data: {"type":"response.output_text.delta","delta":"好的，这就帮你画。"}"#,
            r#"data: {"type":"response.output_item.added","output_index":0,"item":{"id":"fc_1","type":"function_call","call_id":"call_01","name":"huiyu_draw"}}"#,
            r#"data: {"type":"response.function_call_arguments.delta","item_id":"fc_1","delta":"{\"action\":\"draw\","}"#,
            r#"data: {"type":"response.function_call_arguments.delta","item_id":"fc_1","delta":"\"kind\":\"scene\"}"}"#,
            r#"data: {"type":"response.completed","response":{"output":[]}}"#,
            "data: [DONE]",
        ];
        let mut sse_samples = Vec::with_capacity(1001);
        let mut sse_evs = 0usize;
        for _ in 0..1001 {
            let t0 = Instant::now();
            let mut framer = sse::Frames::default();
            let mut dec = ResponsesDecoder::default();
            let mut cnt = 0usize;
            for ln in &sse_lines {
                if let Some(sse::Frame::Event(val)) = framer.push(ln).unwrap() {
                    cnt += dec.decode(val, None).unwrap().len();
                }
            }
            framer.end(true).unwrap();
            sse_samples.push(t0.elapsed().as_nanos());
            sse_evs = cnt;
        }

        println!(
            "RUST_CHAT_BENCH card_ns={}(name={}) lore24_ns={}(hits={}) voice_ns={}(evs={},emo={}) sse_resp_ns={}(evs={})",
            median_ns(&mut card_samples),
            name,
            median_ns(&mut lore_samples),
            lore_hits,
            median_ns(&mut voice_samples),
            voice_evs,
            voice_emo,
            median_ns(&mut sse_samples),
            sse_evs,
        );
    }
}
