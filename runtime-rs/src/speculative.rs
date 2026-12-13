use crate::{AppState, error::ApiError, security};
use axum::{
    Json, Router,
    extract::{ConnectInfo, DefaultBodyLimit, State},
    http::{HeaderMap, HeaderValue, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
pub(crate) use huiyu_core::speculative::*;
use serde::Deserialize;
use serde_json::json;
use std::net::SocketAddr;

pub(crate) fn router() -> Router<AppState> {
    Router::new()
        .route("/api/speculative/status", get(status))
        .route(
            "/api/speculative/cancel",
            post(cancel).layer(DefaultBodyLimit::max(4 * 1024)),
        )
}

fn no_store(mut response: Response) -> Response {
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

async fn status(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Response {
    if !security::is_direct_local(&headers, peer.ip()) {
        return no_store(ApiError::new(403, "LOCAL_ONLY", "仅允许本机读取投机预执行状态").into_response());
    }
    no_store(Json(state.speculative.snapshot()).into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CancelRequest {
    lane: Option<String>,
    session_id: Option<String>,
    account_id: Option<String>,
    reason: Option<String>,
}

async fn cancel(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(input): Json<CancelRequest>,
) -> Response {
    if !security::is_direct_local(&headers, peer.ip()) {
        return no_store(ApiError::new(403, "LOCAL_ONLY", "仅允许本机取消投机预执行").into_response());
    }
    let lane = match input.lane.as_deref() {
        Some("voice") => Some(SpeculativeLane::Voice),
        Some("recipe") => Some(SpeculativeLane::Recipe),
        _ => None,
    };
    let reason: &'static str = match input.reason.as_deref() {
        Some("regenerate") => "regenerate",
        Some("account-switch") => "account_switch",
        Some("session-switch") => "session_switch",
        Some("character-switch") => "character_switch",
        Some("vram-pressure") => "vram_pressure",
        Some("tool-call") => "tool_call",
        _ => "client_cancel",
    };
    let cancelled = state.speculative.cancel_scope(
        lane,
        input.session_id.as_deref().filter(|s| !s.is_empty()),
        input.account_id.as_deref().filter(|s| !s.is_empty()),
        reason,
    );
    if lane.is_none() || lane == Some(SpeculativeLane::Voice) {
        if let Some(voice) = &state.voice {
            voice.cancel_speculative(input.session_id.as_deref().filter(|s| !s.is_empty()));
        }
    }
    if lane.is_none() || lane == Some(SpeculativeLane::Recipe) {
        if let Some(images) = &state.images {
            images.cancel_speculative_prewarm();
        }
    }
    no_store(Json(json!({ "ok": true, "cancelled": cancelled })).into_response())
}
