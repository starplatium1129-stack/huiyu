mod client;
mod health;
pub(crate) use health::HealthProbes;
pub mod progress;

use crate::AppState;
use axum::{
    Json, Router,
    extract::Request,
    http::{Method, StatusCode},
    response::{IntoResponse, Response},
    routing::any,
};
use serde_json::json;

pub(crate) use client::diagnostic_message;
pub use client::{LocalUpstream, local_url};

// Older clients receive empty model catalogs and checkpoint settings at these paths.
pub(crate) const READ_PATHS: &[&str] = &[
    "/sdapi/v1/sd-models",
    "/sdapi/v1/samplers",
    "/sdapi/v1/schedulers",
    "/sdapi/v1/options",
];
const BLOCKED: &[&str] = &[
    "sdapi",
    "controlnet",
    "adetailer",
    "comfy",
    "prompt",
    "queue",
    "history",
    "object_info",
    "interrupt",
    "view",
];

pub fn router() -> Router<AppState> {
    let mut router = Router::new();
    for path in READ_PATHS {
        router = router.route(path, any(retired_sd_read));
    }
    for prefix in BLOCKED {
        router = router
            .route(&format!("/{prefix}"), any(unavailable))
            .route(&format!("/{prefix}/{{*path}}"), any(unavailable));
    }
    router
}

async fn retired_sd_read(request: Request) -> Response {
    if !matches!(*request.method(), Method::GET | Method::HEAD) {
        return failure(
            StatusCode::METHOD_NOT_ALLOWED,
            "METHOD_NOT_ALLOWED",
            "该原生 SD 接口不支持此请求方法",
        );
    }
    Json(if request.uri().path().ends_with("/options") {
        json!({"sd_model_checkpoint": ""})
    } else {
        json!([])
    })
    .into_response()
}

async fn unavailable(request: Request) -> Response {
    failure(
        StatusCode::NOT_FOUND,
        "NOT_FOUND",
        &format!("该接口未开放：{}", request.uri().path()),
    )
}

fn failure(status: StatusCode, code: &str, message: &str) -> Response {
    (
        status,
        Json(json!({"ok": false, "error": message, "msg": message, "code": code})),
    )
        .into_response()
}
