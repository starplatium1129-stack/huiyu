mod compatible;
mod card_library;
mod chatgpt;
mod completion;
mod channel_turn;
pub(crate) use channel_turn::{
    ChannelOwnerBond, ChannelProvider, ChannelReply, ChannelTool, ChannelTurnOptions,
};
mod local_persona;
pub(crate) mod muse;
mod ollama;
mod persona;
mod request_body;
mod responses;
mod search;
mod settings;
mod strata;
mod stream;
mod summarize;
mod transport;
mod validation;
mod vision;
pub(crate) use vision::VisionRoute;
use summarize::summarize;

use crate::{AppState, security};
use axum::{
    Extension, Json, Router,
    body::Bytes,
    extract::{ConnectInfo, DefaultBodyLimit, FromRequest, Request, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde::Serialize;
use serde_json::{Value, json};
use std::{net::SocketAddr, sync::Arc, time::Duration};
use tokio::sync::OnceCell;

type Result<T> = std::result::Result<T, Error>;
#[derive(Debug)]
struct Error {
    status: StatusCode,
    code: String,
    message: String,
    upstream: Option<Box<UpstreamFailure>>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct UpstreamFailure {
    status: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    request_id: Option<String>,
    body: Value,
}

impl Error {
    fn new(status: u16, code: &str, message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::from_u16(status).unwrap_or(StatusCode::SERVICE_UNAVAILABLE),
            code: code.into(),
            message: message.into(),
            upstream: None,
        }
    }
    fn invalid(message: impl Into<String>) -> Self {
        Self::new(400, "INVALID_REQUEST", message)
    }
    fn stream(code: &str, message: &str) -> Self {
        Self::new(503, code, message)
    }
}
impl From<crate::error::ApiError> for Error {
    fn from(error: crate::error::ApiError) -> Self {
        Self::new(error.status.as_u16(), &error.code, error.message)
    }
}
impl IntoResponse for Error {
    fn into_response(self) -> Response {
        let mut value = json!({"ok":false,"error":null,"msg":null,"code":null,"detail":""});
        value["error"] = self.message.clone().into();
        value["msg"] = self.message.into();
        value["code"] = self.code.into();
        if let Some(upstream) = self.upstream {
            value["upstream"] = json!(upstream);
        }
        (
            self.status,
            [("cache-control", "no-store")],
            Json(value),
        )
            .into_response()
    }
}

pub struct ChatService {
    muse: muse::Connections,
    chatgpt: chatgpt::ChatGptService,
    transport: transport::Transport,
    ollama: ollama::Ollama,
    strata: strata::Strata,
    settings: OnceCell<settings::Settings>,
    search: search::WebSearch,
}
impl Default for ChatService {
    fn default() -> Self {
        Self::new()
    }
}
impl ChatService {
    pub fn new() -> Self {
        Self {
            muse: muse::Connections::default(),
            chatgpt: chatgpt::ChatGptService::default(),
            transport: transport::Transport::new(),
            ollama: ollama::Ollama::new(),
            strata: strata::Strata::default(),
            settings: OnceCell::new(),
            search: search::WebSearch::default(),
        }
    }
    pub fn queue_status(&self) -> Value {
        self.ollama.queue_status()
    }
    async fn settings(&self, app: &AppState) -> &settings::Settings {
        self.settings
            .get_or_init(|| settings::Settings::read(&app.config))
            .await
    }
}

pub(crate) async fn chat_card_exists(app: &AppState, id: &str) -> bool {
    card_library::is_id(id) && card_library::load_card(app, id).await.is_ok()
}

pub(crate) async fn chat_card_catalog_id(app: &AppState, id: &str) -> Option<String> {
    if !card_library::is_id(id) {
        return None;
    }
    card_library::load_card(app, id)
        .await
        .ok()
        .and_then(|card| card.catalog_id().map(str::to_owned))
}

pub fn router(service: Arc<ChatService>) -> Router<AppState> {
    Router::new()
        .merge(card_library::router())
        .merge(chatgpt::router())
        .route("/api/chat-status", get(status))
        .route("/api/chat/strata/status", get(strata::status))
        .route("/api/chat/strata/start", post(strata::start).layer(DefaultBodyLimit::max(1024)))
        .route("/api/chat/strata/stop", post(strata::stop).layer(DefaultBodyLimit::max(1024)))
        .route("/api/chat/muse/status", get(muse::status))
        .route(
            "/api/chat",
            post(chat).layer(DefaultBodyLimit::max(14 * 1024 * 1024)),
        )
        .route(
            "/api/chat/summarize",
            post(summarize).layer(DefaultBodyLimit::max(512 * 1024)),
        )
        .route(
            "/api/chat/illustrate-prompt",
            post(summarize::illustrate_prompt).layer(DefaultBodyLimit::max(128 * 1024)),
        )
        .route(
            "/api/chat/search",
            post(search_web).layer(DefaultBodyLimit::max(8 * 1024)),
        )
        .route(
            "/api/chat-provider/test",
            post(inspect).layer(DefaultBodyLimit::max(8 * 1024)),
        )
        .route(
            "/api/chat-provider/host-config",
            get(host_config)
                .post(save_host)
                .delete(delete_host)
                .layer(DefaultBodyLimit::max(8 * 1024)),
        )
        .layer(Extension(service))
}

async fn status(
    State(app): State<AppState>,
    Extension(chat): Extension<Arc<ChatService>>,
) -> Response {
    if let Err(error) = running(&app) {
        return error.into_response();
    }
    let data = chat
        .ollama
        .status(&chat.transport, chat.settings(&app).await)
        .await;
    let mut response = Json(data).into_response();
    response
        .headers_mut()
        .insert("cache-control", "no-store".parse().unwrap());
    response
}

async fn chat(
    State(app): State<AppState>,
    Extension(chat): Extension<Arc<ChatService>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    request: Request,
) -> Response {
    let scope = app.shutdown.child_token();
    let _guard = scope.clone().drop_guard();
    let result = async {
        running(&app)?;
        let admission = request_body::admit(&scope).await?;
        running(&app)?;
        let body = Bytes::from_request(request, &app)
            .await
            .map_err(body_error)?;
        let body = request_body::parse(body, &admission, &scope).await?;
        let direct = security::is_direct_local(&headers, peer.ip());
        let strata_provider = body["provider"] == "strata";
        if strata_provider {
            local(&headers, peer)?;
        }
        let character = body["character"].as_str().filter(|id| !id.is_empty()).unwrap_or("nene");
        let muse_character = if body["provider"] == "muse" {
            local(&headers, peer)?;
            Some(character.to_owned())
        } else {
            None
        };
        let chatgpt_provider = body["provider"] == "chatgpt";
        let chatgpt_client_id = if chatgpt_provider {
            local(&headers, peer)?;
            body.get("chatgptClientId")
                .map(|value| {
                    value.as_str().filter(|id| !id.is_empty()).map(str::to_owned)
                        .ok_or_else(|| Error::invalid("ChatGPT 账号标识无效"))
                })
                .transpose()?
        } else {
            None
        };
        let muse_drawing = body["museDrawing"] == true && app.tasks.is_some();
        let settings = chat.settings(&app).await;
        let imported = if card_library::is_id(character) {
            local(&headers, peer)?;
            Some(card_library::load_card(&app, character).await?)
        } else { None };
        let persona = if direct && imported.is_none() {
            local_persona::read(
                settings,
                &app.config.app_root,
                character,
                &admission,
                &scope,
            )
            .await
        } else {
            None
        };
        let japanese_voice = direct && muse_character.is_none()
            && body["japaneseVoice"] == true
            && app.voice.as_ref().is_some_and(|voice| voice.speech_requires_japanese());
        let session_id = body["sessionId"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        let speculative_voice = if direct && muse_character.is_none()
            && let Some(voice_service) = app.voice.as_ref()
            && voice_service.voxcpm_selected()
            && voice_service.voxcpm_native_available()
            && let Some(hint) = body.get("speculativeVoice").filter(|v| v.is_object())
            && let Some(voice_id) = hint["voice"].as_str().map(str::trim).filter(|v| !v.is_empty())
        {
            Some(stream::SpeculativeVoiceHook {
                voice_service: voice_service.clone(),
                speculative: app.speculative.clone(),
                voice: voice_id.to_owned(),
                character: character.to_owned(),
                language: hint["language"]
                    .as_str()
                    .filter(|l| matches!(*l, "zh" | "ja"))
                    .unwrap_or(if japanese_voice { "ja" } else { "zh" })
                    .to_owned(),
                emotion: hint["emotion"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .unwrap_or("neutral")
                    .to_owned(),
                reference_emotion: hint["referenceEmotion"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .unwrap_or("neutral")
                    .to_owned(),
                consistency: hint["consistency"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .unwrap_or("locked")
                    .to_owned(),
                speed: hint["speed"]
                    .as_f64()
                    .filter(|s| s.is_finite() && (0.75..=1.35).contains(s))
                    .unwrap_or(1.0),
                session_id: session_id.clone(),
                account_id: chatgpt_client_id.clone(),
            })
        } else {
            None
        };
        let strata_profile = if strata_provider {
            body["strataProfile"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        } else {
            None
        };
        let mut input = request_body::validate(body, persona, imported, direct, &admission, &scope).await?;
        input.japanese_voice = japanese_voice;
        if strata_provider {
            let conn = chat
                .strata
                .connection(strata_profile.as_deref(), &scope)
                .await?;
            if !conn.vision
                && input.messages.iter().any(|m| {
                    m["content"]
                        .as_array()
                        .is_some_and(|parts| parts.iter().any(|p| p["type"] == "image_url"))
                })
            {
                return Err(Error::invalid(
                    "当前本地千问配置仅支持文字聊天（如需识图，请切换至已配置视觉 mmproj 的 Strata Profile）。",
                ));
            }
            input.api = Some(conn.api);
        }
        if let Some(character) = muse_character {
            return chat.muse.submit(character, input, muse_drawing);
        }
        if direct
            && !input.disable_bubble_split
            && let Some(Value::String(system)) = input.messages.first_mut()
                .filter(|message| message["role"] == "system")
                .and_then(|message| message.get_mut("content"))
        {
            system.push_str("\n【聊天节奏】篇幅随兴致和语境自然伸缩：随口接话几个字就够，聊到感兴趣的事再自然展开；分条时每条之间留一个空行，不要强行拆散一句话。少用客服式寒暄、心理分析、鸡汤安慰或机械反问，不必每轮强行推进剧情或刻意讨好，允许自然跑题、吐槽和松弛感。对方要求长文、代码、列表或结构化内容时按所需格式写。");
        }
        let matched_lore = std::mem::take(&mut input.matched_lore);
        let managed_auth = app.control.as_ref().map(|control| control.llama_auth());
        let prepared = if chatgpt_provider {
            responses::prepare(
                &chat,
                settings,
                input,
                chatgpt_client_id.as_deref(),
                Some(&admission),
                &scope,
            )
            .await?
        } else if input.api.is_some() {
            compatible::prepare(
                &chat.transport,
                settings,
                input,
                !direct,
                managed_auth.as_ref(),
                Some(&admission),
                &scope,
            )
            .await?
        } else {
            chat.ollama
                .prepare(&chat.transport, settings, input, Some(&admission), &scope)
                .await?
        };
        Ok(stream::response(
            prepared,
            matched_lore,
            speculative_voice,
            app.shutdown.clone(),
        ))
    };
    // Match the client's first-event budget across body admission/read, CPU
    // work, persona I/O, queueing, DNS and upstream headers. Streaming keeps
    // its own existing budget and no longer retains the upload admission.
    let result = tokio::select! {
        biased;
        _ = app.shutdown.cancelled() => Err(Error::new(503,"DESKTOP_DRAINING","桌面正在维护")),
        result = tokio::time::timeout(Duration::from_secs(180), result) => result
            .unwrap_or_else(|_| Err(Error::stream("CHAT_PREPARE_TIMEOUT", "聊天准备超时，请稍后重试"))),
    };
    result.unwrap_or_else(IntoResponse::into_response)
}

fn local(headers: &HeaderMap, peer: SocketAddr) -> Result<()> {
    if security::is_direct_local(headers, peer.ip()) {
        Ok(())
    } else {
        Err(Error::new(403, "LOCAL_ONLY", "此操作仅允许在本机执行"))
    }
}

async fn search_web(
    State(app): State<AppState>,
    Extension(chat): Extension<Arc<ChatService>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    body: std::result::Result<Bytes, axum::extract::rejection::BytesRejection>,
) -> Response {
    let scope = app.shutdown.child_token();
    let _guard = scope.clone().drop_guard();
    let result = async {
        local(&headers, peer)?;
        running(&app)?;
        let body = body.map_err(body_error)?;
        let body: Value =
            serde_json::from_slice(&body).map_err(|_| Error::invalid("请求 JSON 格式错误"))?;
        Ok::<Response, Error>(
            Json(chat.search.run(&body, &scope).await?).into_response(),
        )
    };
    tokio::select! {
        _ = app.shutdown.cancelled() => Error::new(503,"DESKTOP_DRAINING","桌面正在维护").into_response(),
        result = tokio::time::timeout(Duration::from_secs(30), result) => result
            .unwrap_or_else(|_| Err(Error::stream("SEARCH_TIMEOUT", "联网检索超时，请稍后重试。")))
            .unwrap_or_else(IntoResponse::into_response),
    }
}

fn running(app: &AppState) -> Result<()> {
    app.host
        .check_available()
        .map_err(|error| Error::new(error.status.as_u16(), &error.code, error.message))?;
    if app.shutdown.is_cancelled() {
        return Err(Error::new(503, "DESKTOP_DRAINING", "桌面正在维护"));
    }
    Ok(())
}

fn body_error(error: axum::extract::rejection::BytesRejection) -> Error {
    Error::new(
        error.status().as_u16(),
        "INVALID_REQUEST",
        if error.status() == StatusCode::PAYLOAD_TOO_LARGE {
            "请求体过大"
        } else {
            "请求无法处理"
        },
    )
}

async fn inspect(
    State(app): State<AppState>,
    Extension(chat): Extension<Arc<ChatService>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    body: std::result::Result<Bytes, axum::extract::rejection::BytesRejection>,
) -> Response {
    let result = async {
        local(&headers, peer)?;
        let body = body.map_err(body_error)?;
        let mut api = validation::inspect_api(
            &serde_json::from_slice(&body).map_err(|_| Error::invalid("请求 JSON 格式错误"))?,
        )?;
        running(&app)?;
        if let Some(control) = &app.control {
            let (origin, key) = control.llama_auth();
            if (api.model == "huiyu-local" || api.model.is_empty())
                && api.base_url == origin
                && api.pathname == "/v1/chat/completions"
            {
                api.key = key;
            }
        }
        let models = compatible::inspect(&chat.transport, &api)
            .await
            .map_err(|mut error| {
                if error.status.is_server_error() {
                    error.status = StatusCode::BAD_GATEWAY;
                }
                error
            })?;
        Ok::<Response, Error>(Json(models).into_response())
    };
    tokio::select! { result = result => result.unwrap_or_else(IntoResponse::into_response), _ = app.shutdown.cancelled() => Error::new(503,"DESKTOP_DRAINING","桌面正在维护").into_response() }
}

async fn host_config(
    State(app): State<AppState>,
    Extension(chat): Extension<Arc<ChatService>>,
) -> Response {
    if let Err(error) = running(&app) {
        return error.into_response();
    }
    let mut response = Json(settings::public(
        chat.settings(&app).await.read_host().await.as_ref(),
    ))
    .into_response();
    response
        .headers_mut()
        .insert("cache-control", "no-store".parse().unwrap());
    response
}

async fn save_host(
    State(app): State<AppState>,
    Extension(chat): Extension<Arc<ChatService>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    body: std::result::Result<Bytes, axum::extract::rejection::BytesRejection>,
) -> Response {
    let result = async {
        local(&headers, peer)?;
        let body = body.map_err(body_error)?;
        let _admitted = app
            .host
            .admit()
            .map_err(|error| Error::new(error.status.as_u16(), &error.code, error.message))?;
        let api = validation::api(
            &serde_json::from_slice(&body).map_err(|_| Error::invalid("请求 JSON 格式错误"))?,
        )?;
        chat.settings(&app).await.write_host(&api).await?;
        Ok::<Response, Error>(Json(settings::public(Some(&api))).into_response())
    }
    .await;
    result.unwrap_or_else(IntoResponse::into_response)
}

async fn delete_host(
    State(app): State<AppState>,
    Extension(chat): Extension<Arc<ChatService>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        local(&headers, peer)?;
        let _admitted = app
            .host
            .admit()
            .map_err(|error| Error::new(error.status.as_u16(), &error.code, error.message))?;
        chat.settings(&app).await.delete_host().await?;
        Ok::<Response, Error>(Json(settings::public(None)).into_response())
    }
    .await;
    result.unwrap_or_else(IntoResponse::into_response)
}
