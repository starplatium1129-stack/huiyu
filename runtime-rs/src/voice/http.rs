use super::*;
use crate::security;
use axum::{
    Extension, Json, Router,
    extract::{ConnectInfo, DefaultBodyLimit, Query, State},
    http::{HeaderMap, HeaderValue},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use std::{collections::HashMap, net::SocketAddr, time::Instant};

pub fn router(service: Arc<VoiceService>) -> Router<AppState> {
    Router::new()
        .route("/api/translate", post(translate))
        .route("/api/tts-status", get(status))
        .route(
            "/api/voice/prepare",
            post(prepare).layer(DefaultBodyLimit::max(4 * 1024)),
        )
        .route("/api/tts", get(get_audio).post(post_audio))
        .route("/api/tts-stream", get(get_pcm))
        .layer(DefaultBodyLimit::max(32 * 1024))
        .layer(Extension(service))
}

async fn translate(
    State(state): State<AppState>,
    Extension(service): Extension<Arc<VoiceService>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(input): Json<Value>,
) -> Result<Response> {
    service.running(&state)?;
    // A stale client must not route an Irodori line to an external chat
    // provider as an implicit translation fallback.
    if service.irodori_selected() {
        return Err(irodori::unsupported_language());
    }
    let text = input["text"].as_str().unwrap_or("").trim();
    if text.is_empty() || text.encode_utf16().count() > 2000 {
        return Err(ApiError::new(
            400,
            "TRANSLATION_INVALID",
            "待翻译中文需在 1—2000 字之间",
        ));
    }
    let chat = state.chat.as_ref().ok_or_else(|| {
        ApiError::new(503, "CHAT_UNAVAILABLE", "当前环境未启用聊天 AI 服务")
    })?;
    let scope = state.shutdown.child_token();
    let _guard = scope.clone().drop_guard();
    let allow_local_only = security::is_direct_local(&headers, peer.ip());
    let translated = tokio::time::timeout(
        Duration::from_secs(120),
        chat.translate_zh_ja(&state, text, Some(&input), allow_local_only, scope),
    )
    .await
    .map_err(|_| ApiError::new(504, "TRANSLATION_TIMEOUT", "AI 日语翻译超时，请稍后重试"))??;
    #[derive(serde::Serialize)]
    #[serde(rename_all = "camelCase")]
    struct TranslationBody {
        ok: bool,
        source_language: &'static str,
        target_language: &'static str,
        translation: String,
        segments: Vec<Value>,
    }
    Ok(Json(TranslationBody {
        ok: true,
        source_language: "zh",
        target_language: "ja",
        translation: translated,
        segments: Vec::new(),
    })
    .into_response())
}
async fn status(
    State(state): State<AppState>,
    Extension(service): Extension<Arc<VoiceService>>,
    Query(query): Query<HashMap<String, String>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Result<Json<Value>> {
    service.running(&state)?;
    irodori_local(service.irodori_selected(), &headers, peer)?;
    let fresh = query.get("fresh").is_some_and(|value| value == "1");
    if query.get("scope").is_some_and(|value| value == "room") {
        return Ok(Json(service.speech.status_observed(fresh).await));
    }
    let mut result = service.speech.status_observed(fresh).await;
    result["translation"] = if service.irodori_selected() {
        json!({"ready":false,"mode":"disabled-for-engine"})
    } else {
        json!({"ready": state.chat.is_some(), "mode": "chat-ai"})
    };
    Ok(Json(result))
}
async fn prepare(
    State(state): State<AppState>,
    Extension(service): Extension<Arc<VoiceService>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(input): Json<Value>,
) -> Result<Json<Value>> {
    service.running(&state)?;
    let voice = input["voice"].as_str().unwrap_or("");
    let settings = service.speech.current_settings();
    irodori_local(settings.engine == config::Engine::IrodoriTts, &headers, peer)?;
    let pinned = payload::check_engine(&input, &settings)?;
    let deadline = Deadline::now() + service.speech.timeout_for(settings.engine, 200);
    match settings.engine {
        config::Engine::Off | config::Engine::System => {
            return Ok(Json(
                json!({"ok": true, "voice": voice, "engineId": settings.engine.id(), "translation": false, "prepareMs": 0}),
            ));
        }
        config::Engine::OpenAiTts => {
            if !settings.openai.configured() {
                return Err(ApiError::new(
                    409,
                    "VOICE_UNCONFIGURED",
                    "请先在控制室「语音配置」填写语音接口地址与模型",
                ));
            }
            return Ok(Json(
                json!({"ok": true, "voice": voice, "engineId": settings.engine.id(), "translation": false, "prepareMs": 0}),
            ));
        }
        _ => {}
    }
    let mut value = payload::validate(&json!({"voice": voice, "text": "準備"}), &settings, state.voice_admission())?;
    value.pinned = pinned;
    let background = input["background"] == true;
    if background {
        if settings.engine == config::Engine::IrodoriTts {
            value.payload["background"] = json!(true);
        }
        use crate::control::VoiceCoexistKind;
        use config::Engine;
        let allowed = match (settings.engine, &state.control) {
            (Engine::GptSoVitsNative, Some(control)) => {
                !service.voxcpm_ready()
                    && control.can_prewarm_voice(VoiceCoexistKind::GptSoVits, service.native_ready()).await
            }
            (Engine::VoxCpm2, Some(control)) => {
                !service.native_ready()
                    && control
                        .can_prewarm_voice(service.voxcpm_coexist_kind(), service.voxcpm_ready())
                        .await
            }
            (Engine::IrodoriTts, Some(control)) => {
                pinned && !service.native_ready() && !service.voxcpm_ready()
                    && control.can_prewarm_voice(VoiceCoexistKind::Irodori, service.irodori_ready()).await
            }
            (Engine::GptSoVits, _) => true,
            _ => false,
        };
        if !allowed || service.speech.queue.status()["active"] != 0 {
            return Ok(Json(json!({"ok":true, "prepared":false, "voice":voice,
                "engineId":settings.engine.id(), "translation":false, "prepareMs":0})));
        }
    }
    let started = Instant::now();
    if let Err(error) = service.speech.prepare(&value, deadline).await {
        if background && error.code == "VOICE_PREWARM_BUSY" {
            return Ok(Json(json!({"ok":true,"prepared":false,"voice":voice,
                "engineId":settings.engine.id(),"translation":false,"prepareMs":0})));
        }
        return Err(error);
    }
    Ok(Json(
        json!({"ok": true, "voice": voice, "engineId": settings.engine.id(), "translation": false, "prepareMs": started.elapsed().as_millis()}),
    ))
}
async fn post_audio(
    State(state): State<AppState>,
    Extension(service): Extension<Arc<VoiceService>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(input): Json<Value>,
) -> Result<Response> {
    service.running(&state)?;
    let settings = service.speech.current_settings();
    irodori_local(settings.engine == config::Engine::IrodoriTts, &headers, peer)?;
    let deadline = Deadline::now() + service.speech.timeout_for(settings.engine, 240);
    let value = payload::validate(&input, &settings, state.voice_admission())?;
    let mut response = service
        .speech
        .audio(value, deadline)
        .await
        .map_err(|error| tts_error(error, &headers, peer))?;
    response
        .headers_mut()
        .insert("cache-control", HeaderValue::from_static("no-store"));
    Ok(response)
}
async fn get_audio(
    State(state): State<AppState>,
    Extension(service): Extension<Arc<VoiceService>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Response> {
    service.running(&state)?;
    if query
        .get("text")
        .is_some_and(|text| text.encode_utf16().count() > 1200)
    {
        return Err(ApiError::new(
            413,
            "VOICE_TEXT_TOO_LONG",
            "长文本请使用 POST /api/tts",
        ));
    }
    let input = serde_json::to_value(query).expect("String query serializes");
    let settings = service.speech.current_settings();
    irodori_local(settings.engine == config::Engine::IrodoriTts, &headers, peer)?;
    let deadline = Deadline::now() + service.speech.timeout_for(settings.engine, 240);
    let value = payload::validate(&input, &settings, state.voice_admission())?;
    let (bytes, content_type, cached, spec) = service
        .speech
        .buffered_observed(value, deadline)
        .await
        .map_err(|error| tts_error(error, &headers, peer))?;
    let mut response = (
        [
            ("cache-control", "no-store"),
            ("x-accel-buffering", "no"),
            ("x-tts-cache", if cached { "hit" } else { "miss" }),
            ("x-tts-speculative", spec),
            (
                "access-control-expose-headers",
                "X-Tts-Cache, X-Tts-Speculative, X-Voice-Queue-Wait",
            ),
        ],
        bytes,
    )
        .into_response();
    if let Ok(ct) = HeaderValue::from_str(&content_type) {
        response.headers_mut().insert("content-type", ct);
    } else {
        response
            .headers_mut()
            .insert("content-type", HeaderValue::from_static("audio/wav"));
    }
    Ok(response)
}
async fn get_pcm(
    State(state): State<AppState>,
    Extension(service): Extension<Arc<VoiceService>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Result<Response> {
    service.running(&state)?;
    let input = serde_json::to_value(query).expect("String query serializes");
    let settings = service.speech.current_settings();
    irodori_local(settings.engine == config::Engine::IrodoriTts, &headers, peer)?;
    let deadline = Deadline::now() + service.speech.timeout_for(settings.engine, 180);
    let value = payload::validate(&input, &settings, state.voice_admission())?;
    let mut response = service
        .speech
        .stream_pcm(value, deadline)
        .await
        .map_err(|error| tts_error(error, &headers, peer))?;
    response
        .headers_mut()
        .insert("cache-control", HeaderValue::from_static("no-store"));
    response.headers_mut().insert(
        "access-control-expose-headers",
        HeaderValue::from_static(
            "X-Audio-Sample-Rate, X-Audio-Channels, X-Audio-Format, X-Tts-Cache, X-Tts-Speculative, X-Voice-Queue-Wait",
        ),
    );
    Ok(response)
}

fn irodori_local(selected: bool, headers: &HeaderMap, peer: SocketAddr) -> Result<()> {
    if selected && !security::is_direct_local(headers, peer.ip()) {
        return Err(ApiError::new(403, "IRODORI_LOCAL_ONLY", "Irodori 声线仅限本机"));
    }
    Ok(())
}

// Provider diagnostics can contain local filenames. Keep them inside the local
// studio boundary, including when buffered callers share an in-flight result.
fn tts_error(mut error: ApiError, headers: &HeaderMap, peer: SocketAddr) -> ApiError {
    if error.code == "TTS_FAILED" && !security::is_direct_local(headers, peer.ip()) {
        error.message = "语音生成失败".into();
    }
    error
}
