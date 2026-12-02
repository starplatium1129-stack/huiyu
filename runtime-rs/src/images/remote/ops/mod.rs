//! Authenticated, read-only Muse operations over local media, catalog and workspace data.
mod gallery;
pub(super) mod preview;
pub(super) mod studio;

use crate::{AppState, error::Result, generation::RateLimit};
use axum::{
    Extension, Json, Router,
    extract::DefaultBodyLimit,
    http::{HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde_json::{Value, json};
use std::sync::Arc;
use tokio::sync::Semaphore;

pub(crate) use sanitize::public_text;
pub(crate) use crate::http_media::result::{MAX_PART_COUNT, PART_BYTES};
pub(crate) const MAX_GALLERY_PAGE_SIZE: usize = 50;
const READ_PRINCIPAL: &str = "muse:readonly";

struct OpsLimits {
    health: RateLimit,
    gallery: RateLimit,
    preview: RateLimit,
    preview_workers: Arc<Semaphore>,
    preview_cache: Arc<preview::PreviewCache>,
    studio: RateLimit,
}

pub(crate) fn router() -> Router<AppState> {
    let limits = Arc::new(OpsLimits {
        health: RateLimit::with("远程健康检查", 30, 500),
        gallery: RateLimit::with("作品册只读查询", 60, 200),
        preview: RateLimit::with("视觉预览", 12, 500),
        preview_workers: Arc::new(Semaphore::new(2)),
        preview_cache: Arc::new(preview::PreviewCache::new()),
        studio: RateLimit::with("工作室查询", 30, 400),
    });
    Router::new()
        .route("/api/muse/health", get(health::health))
        .route("/api/muse/gallery", get(gallery::gallery_list))
        .route("/api/muse/gallery/{id}", get(gallery::gallery_item))
        .route("/api/muse/gallery/{id}/file", get(gallery::gallery_file))
        .route("/api/muse/gallery/{id}/preview", get(preview::gallery))
        .route("/api/muse/preview/batch/{key}", get(preview::batch))
        .route("/api/muse/memories/search", get(studio::memories))
        .route(
            "/api/muse/studio/storyboard",
            post(studio::storyboard).layer(DefaultBodyLimit::max(8 * 1024)),
        )
        .route("/api/muse/studio/projects", get(studio::projects))
        .route("/api/muse/studio/projects/{id}", get(studio::project))
        .route("/api/muse/studio/cards", get(studio::cards))
        .route("/api/muse/studio/cards/{id}", get(studio::card))
        .layer(Extension(limits))
}

async fn limited_read(
    state: &AppState,
    limit: &RateLimit,
    read: impl Future<Output = Result<Value>>,
) -> Response {
    if let Some(response) = limit.check(false) {
        return response;
    }
    json_response(
        async {
            state.host.check_running()?;
            tokio::select! {
                biased;
                _ = state.shutdown.cancelled() => Err(crate::images::closed()),
                result = read => result,
            }
        }
        .await,
    )
}

fn json_response(result: Result<Value>) -> Response {
    let mut response = match result {
        Ok(mut value) => {
            value["ok"] = json!(true);
            (StatusCode::OK, Json(value)).into_response()
        }
        Err(err) => err.into_response(),
    };
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    response
}

mod health {
    use super::{OpsLimits, PART_BYTES, READ_PRINCIPAL, json_response};
    use crate::AppState;
    use axum::{Extension, extract::State, response::Response};
    use serde_json::{Value, json};
    use std::{sync::Arc, time::Duration};

    fn count_models(models: Option<&Vec<Value>>) -> (usize, usize) {
        let Some(models) = models else {
            return (0, 0);
        };
        let available = models.iter().filter(|m| m["available"] == true).count();
        (available, models.len())
    }

    pub(super) async fn health(
        State(state): State<AppState>,
        Extension(limits): Extension<Arc<OpsLimits>>,
    ) -> Response {
        if let Some(limited) = limits.health.check(false) {
            return limited;
        }
        json_response(
            async {
                state.host.check_running()?;

                let mut image_engine = "off".to_owned();
                let mut video_engine = "off".to_owned();
                let mut acceleration = "native".to_owned();
                let mut memory_policy = "auto".to_owned();
                let mut image_online = false;
                let mut image_avail = 0usize;
                let mut image_total = 0usize;
                let mut image_pending = 0usize;
                let mut gpu_owned = false;

                if let Some(images) = state.images.as_ref() {
                    gpu_owned = images.native_gpu_owned();
                    image_pending = images.backend.pending();
                    if let Ok(settings) = images.backend.native_settings() {
                        image_engine = settings.engine.clone();
                        if let Some(v_eng) = settings.video_engine.as_deref() {
                            video_engine = v_eng.to_owned();
                        } else if state.video.is_some() {
                            video_engine = if settings.engine == "native" {
                                "native".into()
                            } else {
                                "comfy".into()
                            };
                        }
                        acceleration = settings.acceleration;
                        memory_policy = settings.memory_policy;
                    }
                    if image_engine == "native" {
                        let cancel = state.shutdown.child_token();
                        let _guard = cancel.clone().drop_guard();
                        if let Ok(Ok(status)) = tokio::time::timeout(
                            Duration::from_secs(3),
                            crate::images::native::status(&images.backend, &images.native_status, "", cancel),
                        )
                        .await
                        {
                            let (avail, total) = count_models(status["models"].as_array());
                            image_avail = avail;
                            image_total = total;
                            image_online = status["online"] == true || avail > 0;
                        }
                    } else if let Ok(Ok(status)) =
                        tokio::time::timeout(Duration::from_secs(3), images.get_status("anima")).await
                    {
                        let (avail, total) = count_models(status["models"].as_array());
                        image_avail = avail;
                        image_total = total;
                        image_online = status["online"] == true;
                    }
                }

                let mut video_online = false;
                let mut video_avail = 0usize;
                let mut video_total = 0usize;
                let mut video_h3_dwd = false;
                let mut video_pending = 0u64;
                if let Some(video) = state.video.as_ref() {
                    if let Ok(Ok(status)) =
                        tokio::time::timeout(Duration::from_secs(3), video.get_status()).await
                    {
                        if let Some(engine) = status["engine"].as_str() {
                            video_engine = engine.to_owned();
                        }
                        video_online = status["online"] == true;
                        video_pending = status["pending"].as_u64().unwrap_or(0);
                        let (avail, total) = count_models(status["models"].as_array());
                        video_avail = avail;
                        video_total = total;
                        video_h3_dwd = status["models"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .any(|m| m["id"] == "minimax-h3" && m["h3Dwd"] == true);
                    }
                }

                let voice_enabled = state.voice.is_some();
                let (voice_engine_id, voice_available, voice_native_ready) =
                    if let Some(voice) = state.voice.as_ref() {
                        let id = voice.engine_id();
                        let native_ready = voice.native_ready();
                        let available = match id {
                            "off" | "system" => false,
                            "native" | "qwen-tts" | "gpt-sovits" => {
                                native_ready || voice.native_files_present()
                            }
                            "openai" => voice.openai_configured(),
                            _ => true,
                        };
                        (id, available, native_ready)
                    } else {
                        ("off", false, false)
                    };

                let interrogate_enabled = state.interrogate.is_some();
                let desktop_chat_enabled = state.chat.is_some();
                let live2d_available = state
                    .live2d
                    .as_ref()
                    .is_some_and(|service| service.health_status()["available"] == true);
                let qq_vm_configured =
                    crate::companion_channels::muse_vm_peer(&state.config.runtime_root)
                        .await
                        .ok()
                        .flatten()
                        .is_some();

                let workspace = state.host.storage();
                let workspace_available = workspace.is_some();
                let gallery_artworks = if let Some(storage) = workspace.as_ref() {
                    tokio::time::timeout(
                        Duration::from_secs(2),
                        storage.request(
                            json!({"kind": "readGalleryPage", "query": {}, "limit": 1}),
                            READ_PRINCIPAL,
                        ),
                    )
                    .await
                    .ok()
                    .and_then(|res| res.ok())
                    .and_then(|val| val["total"].as_i64())
                } else {
                    None
                };

                Ok(json!({
                    "online": true,
                    "app": "ai-cg-studio",
                    "runtime": "rust",
                    "protocolVersion": 1,
                    "serverNow": crate::host::now_ms(),
                    "remoteListening": super::super::listening(),
                    "inference": {
                        "imageEngine": image_engine,
                        "videoEngine": video_engine,
                        "acceleration": acceleration,
                        "memoryPolicy": memory_policy,
                        "gpuOwned": gpu_owned
                    },
                    "modules": {
                        "image": {
                            "enabled": state.images.is_some(),
                            "online": image_online,
                            "engine": image_engine,
                            "availableModels": image_avail,
                            "totalModels": image_total,
                            "pending": image_pending
                        },
                        "video": {
                            "enabled": state.video.is_some(),
                            "online": video_online,
                            "engine": video_engine,
                            "availableModels": video_avail,
                            "totalModels": video_total,
                            "h3Dwd": video_h3_dwd,
                            "pending": video_pending
                        },
                        "interrogate": {
                            "enabled": interrogate_enabled,
                            "available": interrogate_enabled
                        },
                        "voice": {
                            "enabled": voice_enabled,
                            "available": voice_available,
                            "engineId": voice_engine_id,
                            "nativeReady": voice_native_ready
                        },
                        "qq": {
                            "enabled": true,
                            "vmConfigured": qq_vm_configured
                        },
                        "desktop": {
                            "chatEnabled": desktop_chat_enabled,
                            "workspaceAvailable": workspace_available,
                            "live2dAvailable": live2d_available
                        }
                    },
                    "counts": {
                        "imageModelsAvailable": image_avail,
                        "imageModelsTotal": image_total,
                        "videoModelsAvailable": video_avail,
                        "videoModelsTotal": video_total,
                        "galleryArtworks": gallery_artworks
                    },
                    "capabilities": {
                        "image": state.images.is_some(),
                        "multiCast": state.images.is_some(),
                        "video": state.video.is_some(),
                        "videoH3Dwd": video_h3_dwd,
                        "videoBatch": state.video.is_some(),
                        "interrogate": interrogate_enabled,
                        "voice": voice_enabled && voice_available,
                        "qq": true,
                        "desktopChat": desktop_chat_enabled,
                        "gallery": workspace_available,
                        "visualPreview": true,
                        "semanticSearch": true,
                        "studio": workspace_available,
                        "memories": workspace_available,
                        "cards": true,
                        "partDownload": true,
                        "rangeDownload": true,
                        "partBytes": PART_BYTES
                    }
                }))
            }
            .await,
        )
    }
}

mod sanitize {
    use super::PART_BYTES;
    use serde_json::{Map, Value, json};

    // Free-text fields can also contain pasted credentials, inline media or file paths.
    // Withhold the whole field so quoted paths and credentials containing spaces stay private.
    pub(crate) fn public_text(text: &str) -> &str {
        static PRIVATE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
            regex::Regex::new(r#"(?ix)
                \b[a-z]:[\\/]|\\\\|file:/|(?:^|[\s("'=:：])(?:/(?:[^/\s])|(?:~|\.{1,2}|\$home|%[\w]+%)[\\/])
                |(?:[\w.-]+[\\/])+[\w.-]+\.(?:png|jpe?g|webp|gif|mp4|wav|sqlite|json|safetensors)\b
                |data:[^,\s]*;base64,|[a-z0-9+/]{256,}={0,2}
                |\b(?:bearer|basic)\s+[\w+/=.~-]+|\b(?:sk-|github_pat_|gh[pousr]_|glpat-|hf_|xox[baprs]-)[a-z0-9_-]{8,}
                |(?:api[-_]?key|(?:access[-_]?|refresh[-_]?|session[-_]?)?token|password|secret|authorization|密钥|密码|令牌)["']?\s*[:=：]
            "#).unwrap()
        });
        if PRIVATE.is_match(text) {
            "[已隐藏]"
        } else {
            text
        }
    }

    pub(super) fn safe_alias(body: &Value) -> Option<&str> {
        for key in ["image_id", "mediaAlias", "video_id", "videoAlias", "imageId"] {
            if let Some(alias) = body.get(key).and_then(Value::as_str).map(str::trim)
                && !alias.is_empty()
                && alias.len() <= 256
                && !alias.contains(['\0', '/', '\\'])
                && !alias.contains("..")
            {
                return Some(alias);
            }
        }
        None
    }

    pub(super) fn detect_media_type(body: &Value, mime: Option<&str>) -> &'static str {
        if let Some(mime) = mime {
            if mime.starts_with("video/") {
                return "video";
            }
            if mime.starts_with("audio/") {
                return "audio";
            }
            if mime.starts_with("image/") {
                return "image";
            }
        }
        for key in ["mediaType", "mediaKind", "type", "kind", "mime", "mimeType"] {
            if let Some(val) = body.get(key).and_then(Value::as_str) {
                let lower = val.trim().to_ascii_lowercase();
                if lower == "video" || lower.starts_with("video/") {
                    return "video";
                }
                if lower == "audio" || lower.starts_with("audio/") {
                    return "audio";
                }
                if lower == "image" || lower.starts_with("image/") {
                    return "image";
                }
            }
        }
        if body
            .get("engine")
            .and_then(Value::as_str)
            .is_some_and(|e| e.eq_ignore_ascii_case("video") || e.to_ascii_lowercase().starts_with("video"))
        {
            return "video";
        }
        if body
            .get("video_id")
            .or_else(|| body.get("videoAlias"))
            .and_then(Value::as_str)
            .is_some_and(|s| !s.trim().is_empty())
        {
            return "video";
        }
        if safe_alias(body).is_some() {
            "image"
        } else {
            "unknown"
        }
    }

    fn id_to_string(id: &Value) -> (String, &'static str) {
        match id {
            Value::String(s) => (s.clone(), "string"),
            Value::Number(n) => (n.to_string(), "number"),
            other => (other.to_string(), "string"),
        }
    }

    fn encode_path_segment(value: &str) -> String {
        url::form_urlencoded::byte_serialize(value.as_bytes())
            .collect::<String>()
            .replace('+', "%20")
    }

    fn collect_tags(body: &Value) -> Vec<String> {
        let mut set = std::collections::BTreeSet::new();
        for key in ["collectionTags", "manual_tags", "tags"] {
            if let Some(items) = body.get(key).and_then(Value::as_array) {
                for item in items {
                    if let Some(text) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                        set.insert(text.to_owned());
                    }
                }
            }
        }
        set.into_iter().collect()
    }

    pub(super) fn truthy_flag(value: &Value) -> bool {
        match value {
            Value::Bool(v) => *v,
            Value::Number(n) => n.as_f64().is_some_and(|v| v != 0.0),
            Value::String(s) => matches!(s.to_ascii_lowercase().as_str(), "true" | "1"),
            _ => false,
        }
    }

    pub(super) fn sanitize_artwork(
        record: &Value,
        include_detail: bool,
        media_info: Option<(&str, u64, &str)>,
    ) -> Value {
        let body = &record["body"];
        let (id_str, id_type) = id_to_string(&record["id"]);
        let has_file = safe_alias(body).is_some();
        let media_type = detect_media_type(body, media_info.map(|(m, _, _)| m));
        let file_url = if has_file {
            let encoded = encode_path_segment(&id_str);
            if id_type == "number" {
                Some(format!("/api/muse/gallery/{encoded}/file?idType=number"))
            } else {
                Some(format!("/api/muse/gallery/{encoded}/file"))
            }
        } else {
            None
        };

        let mut out = Map::new();
        out.insert("id".into(), record["id"].clone());
        out.insert("idText".into(), json!(id_str));
        out.insert("idType".into(), json!(id_type));
        out.insert("mediaType".into(), json!(media_type));
        out.insert("hasFile".into(), json!(has_file));
        out.insert("fileUrl".into(), json!(file_url));
        out.insert("revision".into(), record["revision"].clone());
        out.insert("favorite".into(), json!(truthy_flag(&body["favorite"])));
        out.insert("tags".into(), json!(collect_tags(body)));

        // Strict allow-list of safe metadata fields; never copy arbitrary body keys or local paths.
        for key in [
            "title",
            "scene",
            "sceneTitle",
            "character",
            "characterId",
            "outfitId",
            "blueprintId",
            "project",
            "engine",
            "model",
            "checkpoint",
            "lora",
            "size",
            "width",
            "height",
            "seed",
            "sampler",
            "scheduler",
            "steps",
            "cfg",
            "reviewState",
            "timestamp",
            "duration",
            "fps",
        ] {
            if let Some(value) = body.get(key)
                && (value.is_string() || value.is_number() || value.is_boolean() || value.is_null())
            {
                out.insert(key.into(), value.clone());
            }
        }

        if let Some(prompt) = body.get("prompt").and_then(Value::as_str) {
            if include_detail {
                out.insert("prompt".into(), json!(prompt));
            } else {
                let preview: String = prompt.chars().take(240).collect();
                out.insert("promptPreview".into(), json!(preview));
            }
        }

        if include_detail {
            if let Some(story) = body.get("story").and_then(Value::as_str) {
                out.insert("story".into(), json!(story));
            }
            if let Some(neg) = body
                .get("negative")
                .or_else(|| body.get("negativePrompt"))
                .and_then(Value::as_str)
            {
                out.insert("negative".into(), json!(neg));
            }
            if let Some((mime, bytes, sha256)) = media_info {
                out.insert("mimeType".into(), json!(mime));
                out.insert("bytes".into(), json!(bytes));
                out.insert("sha256".into(), json!(sha256));
                out.insert("partBytes".into(), json!(PART_BYTES));
            } else {
                out.insert("mimeType".into(), Value::Null);
                out.insert("bytes".into(), Value::Null);
                out.insert("sha256".into(), Value::Null);
            }
        }
        Value::Object(out)
    }
}
