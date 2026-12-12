//! Deterministic, CPU-only HTTP executors with the production job envelopes.
use crate::AppState;
use axum::{
    Extension, Json, Router,
    body::Bytes,
    extract::{OriginalUri, Path, Query},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde_json::{Value, json};
use std::{collections::HashMap, sync::Arc};

const IMAGE_FAMILIES: &[&str] = &["anima", "creative", "qwen", "keyframe", "moss", "manga"];
// Generated 160x96 color plate, 8 fps for 0.5s; no FFmpeg is needed at runtime.
const VIDEO: &[u8] = include_bytes!("flat-color.mp4");

pub(super) fn routes(images: Arc<Vec<Bytes>>) -> Router<AppState> {
    let mut routes = Router::new()
        .route("/api/fixture", get(fixture_contract))
        .route("/api/maintenance/home-hero", get(|| async {
            Json(json!({"ok":true,"version":1,"entries":{}}))
        }))
        .route("/api/maintenance/character-art", get(|| async {
            Json(json!({"ok":true,"version":"fixture","entries":{}}))
        }))
        .route("/api/media-packs/status", get(|| async {
            Json(json!({
                "ok":true,"busy":false,"storageRoot":"","remoteReady":false,
                "remoteUpdatedAt":null,"remoteError":null,"task":null,"packs":[],
                "settings":{"manifestUrl":"","defaultManifestUrl":"","onboardingDismissed":true},
                "onboarding":{"shouldPrompt":false,"dismissed":true,"missingPortraits":false,"missingShowcase":false}
            }))
        }))
        .route("/api/chat-provider/host-config", get(|| async {
            Json(json!({"ok":true,"configured":false}))
        }))
        .route("/api/desktop-tools/permissions", get(|| async {
            Json(json!({"ok":true,"permissions":{
                "enabled":false,"readFiles":false,"writeFiles":false,
                "captureScreen":false,"commands":false
            }}))
        }))
        .route("/api/tts-status", get(|| async {
            Json(json!({"ok":true,"available":false,"online":false,"voices":{}}))
        }))
        .route("/api/status", get(control_status))
        .route("/api/control/status", get(control_status))
        .route("/api/logs", get(|| async { Json(json!({"ok":true,"logs":[],"total":0,"operation":null})) }))
        .route("/api/sd-status", get(|| async { Json(json!({
            "ok":true,"online":false,"models":[],"samplers":[],"schedulers":[],"upscalers":[]
        })) }))
        .route("/api/live2d-status", get(|| async { Json(json!({"ok":true,"models":{}})) }))
        .route("/api/generation/status", get(image_status))
        .route("/api/video/status", get(video_status))
        .route("/api/video/jobs", post(create_job))
        .route("/api/video/jobs/{id}", get(get_job))
        .route("/api/video/jobs/{id}/result", get(result))
        .route("/api/interrogate/status", get(interrogate_status))
        .route("/api/interrogate/raw", post(interrogate));
    for family in IMAGE_FAMILIES {
        routes = routes
            .route(&format!("/api/{family}/status"), get(image_status))
            .route(&format!("/api/{family}/jobs"), post(create_job))
            .route(&format!("/api/{family}/jobs/{{id}}"), get(get_job))
            .route(&format!("/api/{family}/jobs/{{id}}/result"), get(result));
    }
    routes.layer(Extension(images))
}

async fn fixture_contract() -> Json<Value> {
    Json(json!({"ok":true,"fixture":true,"characters":5,"portraits":3,"sceneGroups":1}))
}

async fn control_status() -> Json<Value> {
    Json(json!({
        "ok":true,"running":true,"sdOnline":false,"comfyOnline":false,
        "imageProvider":"native","nativeRuntimeFilesReady":false,
        "ttsOnline":false,"ollamaOnline":false,"ollamaModels":[],"ollamaVram":0,
        "webuiManaged":false,"comfyManaged":false,"modeBusy":false,"operation":null,
        "sdHost":"","comfyHost":"","ttsHost":"","ollamaHost":"","localLink":"http://127.0.0.1:3000",
        "shareLinkAvailable":false,"tunnelStatus":"disabled","tunnelAvailable":false,
        "uptime":0,"voices":{},"scripts":{"voiceStart":false,"voiceStop":false,"webui":false,"comfy":false}
    }))
}

async fn image_status() -> Json<Value> {
    Json(json!({
        "ok":true,"provider":"native","online":true,"models":[],"loras":[],"pending":0,
        "maxPending":1,"fixture":true,"available":true,
        "defaults":{"width":832,"height":1216,"steps":8,"cfg":1.0}
    }))
}

async fn video_status() -> Json<Value> {
    Json(json!({
        "ok":true,"provider":"native","online":true,"pending":0,"maxPending":1,"models":[],
        "qualities":[],"defaults":{"modelId":"fixture-video","aspectRatio":"landscape",
        "duration":2,"camera":"still","motion":"subtle","quality":"preview"},
        "t8":{"available":false,"reason":"Fixture mode"}
    }))
}

fn family(uri: &axum::http::Uri) -> &str {
    uri.path().split('/').nth(2).unwrap_or("")
}

fn mock_job(family: &str) -> Value {
    let video = family == "video";
    let url = format!("/api/{family}/jobs/fixture-{family}/result");
    json!({
        "id":format!("fixture-{family}"),"status":"succeeded","provider":"native",
        "progress":1.0,"upstreamSettled":true,"unknown":false,"estimatedSeconds":0,"elapsedSeconds":0,
        "modelId":format!("fixture-{family}"),"prompt":"fixture result","width":160,
        "height":if video {96} else {200},"duration":if video {0.5} else {0.0},"fps":8,"seed":42,
        "createdAt":0,"resultAvailable":true,"resultUrl":url,"error":null,"code":null
    })
}

async fn create_job(OriginalUri(uri): OriginalUri, Json(_): Json<Value>) -> Response {
    (
        StatusCode::ACCEPTED,
        Json(json!({"ok":true,"job":mock_job(family(&uri))})),
    )
        .into_response()
}

async fn get_job(OriginalUri(uri): OriginalUri, Path(id): Path<String>) -> Response {
    let family = family(&uri);
    if id != format!("fixture-{family}") {
        return StatusCode::NOT_FOUND.into_response();
    }
    Json(json!({"ok":true,"job":mock_job(family)})).into_response()
}

async fn result(
    OriginalUri(uri): OriginalUri,
    Path(id): Path<String>,
    Extension(images): Extension<Arc<Vec<Bytes>>>,
) -> Response {
    let family = family(&uri);
    if id != format!("fixture-{family}") {
        return StatusCode::NOT_FOUND.into_response();
    }
    let (mime, bytes) = if family == "video" {
        ("video/mp4", Bytes::from_static(VIDEO))
    } else {
        ("image/png", images[0].clone())
    };
    (
        [("content-type", mime), ("cache-control", "no-store")],
        bytes,
    )
        .into_response()
}

async fn interrogate_status(Query(params): Query<HashMap<String, String>>) -> Json<Value> {
    Json(json!({
        "ok":true,"local":true,"defaultEngine":"pixai","assistPolicy":params.get("assistPolicy"),
        "pixai":{"engine":"pixai","model":"pixai-tagger-v1.0","available":true,
          "modelPresent":true,"dependencyPresent":true,"reason":null},
        "assist":{"available":false}
    }))
}

async fn interrogate(Query(params): Query<HashMap<String, String>>, body: Bytes) -> Response {
    if body.is_empty() {
        return StatusCode::BAD_REQUEST.into_response();
    }
    Json(json!({
        "ok":true,"engine":"pixai","model":"pixai-tagger-v1.0","mode":params.get("mode").map_or("tags",String::as_str),
        "threshold":0.35,"tags":["window","sunlight"],"scores":{"window":0.96,"sunlight":0.94},
        "characterTags":[],"copyrightTags":[],"styleTags":[],
        "caption":"Sunlight through a window.","captionDerived":"pixai-tags",
        "rating":{"general":1.0,"sensitive":0.0,"questionable":0.0,"explicit":0.0}
    })).into_response()
}
