
use super::*;
use axum::{
    Extension, Json, Router,
    extract::{ConnectInfo, DefaultBodyLimit, Path, Request, State},
    http::{HeaderMap, HeaderValue},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use configuration::{config, get_config, preference};
use status::{diagnostics, logs, share, status};
use std::net::SocketAddr;
pub(super) use web_build::Cache as WebBuildCache;

const WEBUI_RETIRED: &str = "SD WebUI 托管已退役，请使用原生推理或 ComfyUI";

pub fn router(service: Arc<ControlService>) -> Router<crate::AppState> {
    Router::new()
        .route("/api/status", get(status))
        .route("/api/control/status", get(status))
        .merge(inference::routes())
        .merge(inference_setup::routes())
        .merge(native_setup::routes())
        .merge(voice_profiles::routes())
        .route("/api/voice/irodori/probe", post(probe_irodori))
        .merge(setup_http::routes())
        .route("/api/share-link", get(share))
        .route("/api/logs", get(logs))
        .route("/api/diagnostics", get(diagnostics))
        .route("/api/config", post(config))
        .route("/api/control/config", get(get_config))
        .route("/api/preference", post(preference))
        .route("/api/start", post(start))
        .route("/api/stop", post(stop))
        .route("/api/service/{service}", post(action))
        .route("/api/control/service", post(control_service))
        .route("/api/control/operation/dismiss", post(dismiss_operation))
        .route("/api/mode", post(mode))
        .route("/api/maintenance/build-web", post(build))
        .layer(DefaultBodyLimit::max(32 * 1024))
        .layer(middleware::from_fn(local))
        .route("/api/sd-status", get(sd_status))
        .layer(Extension(service))
}
async fn local(
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    request: Request,
    next: Next,
) -> Response {
    if !crate::security::is_direct_local(&headers, peer.ip()) {
        return ApiError::new(403, "LOCAL_ONLY", "此操作仅限本机").into_response();
    }
    let mut response = next.run(request).await;
    response
        .headers_mut()
        .insert("cache-control", HeaderValue::from_static("no-store"));
    response
}
async fn probe_irodori(Extension(service): Extension<Arc<ControlService>>) -> Result<Json<Value>> {
    service.voice.probe_irodori().await?;
    service.state.lock().unwrap().health_at = None;
    Ok(Json(json!({"ok":true,"irodori":service.voice.irodori_status()})))
}
async fn action(
    Extension(s): Extension<Arc<ControlService>>,
    Path(service): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    launch_service(&s, &service, &body)
}
async fn control_service(
    Extension(s): Extension<Arc<ControlService>>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let service = body["service"]
        .as_str()
        .or_else(|| body.as_str())
        .unwrap_or("");
    launch_service(&s, service, &body)
}
fn launch_service(s: &Arc<ControlService>, service: &str, body: &Value) -> Result<Json<Value>> {
    if service == "webui" {
        return Err(ApiError::new(410, "WEBUI_RETIRED", WEBUI_RETIRED));
    }
    let action = body["action"].as_str().unwrap_or("");
    let supported = match service {
        "comfy" | "voice" => matches!(action, "start" | "stop"),
        "ollama" => action == "unload",
        "llama" => action == "stop",
        _ => false,
    };
    if !supported {
        return Err(ApiError::invalid("不支持的服务操作"));
    }
    Ok(Json(s.launch(format!("{service}-{action}"))?))
}
async fn mode(
    Extension(s): Extension<Arc<ControlService>>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    let mode = body["mode"].as_str().unwrap_or("");
    if !matches!(mode, "draw" | "chat") {
        return Err(ApiError::invalid("mode 必须是 draw 或 chat"));
    }
    Ok(Json(s.launch(format!("mode-{mode}"))?))
}
async fn dismiss_operation(
    Extension(s): Extension<Arc<ControlService>>,
    body: Option<Json<Value>>,
) -> Result<Json<Value>> {
    let id = body
        .as_ref()
        .and_then(|Json(value)| value["id"].as_str())
        .filter(|value| !value.is_empty());
    let dismissed = s.dismiss_operation(id)?;
    Ok(Json(json!({"ok":true,"dismissed":dismissed,"operation":Value::Null})))
}
async fn start(
    State(state): State<crate::AppState>,
    Extension(s): Extension<Arc<ControlService>>,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    if body["enableTunnel"] == false {
        return Ok(Json(json!({"ok":true,"message":"公网分享保持关闭"})));
    }
    let service = s.clone();
    s.tasks
        .spawn(async move { service.start_tunnel(state, false).await })
        .await
        .map_err(|_| ApiError::new(503, "SHARE_START_INTERRUPTED", "好友试玩启动中断"))??;
    Ok(Json(json!({"ok":true,"message":"公网分享通道已请求启动"})))
}
async fn stop(Extension(s): Extension<Arc<ControlService>>) -> Result<Json<Value>> {
    let service = s.clone();
    s.tasks
        .spawn(async move { service.stop_tunnel_request(true).await })
        .await
        .map_err(|_| ApiError::new(503, "SHARE_STOP_INTERRUPTED", "好友试玩停止中断"))??;
    Ok(Json(json!({"ok":true,"message":"公网分享通道已停止"})))
}
async fn build(Extension(s): Extension<Arc<ControlService>>) -> Result<Json<Value>> {
    if std::env::var("AICS_DESKTOP_PACKAGED").as_deref() == Ok("1") {
        return Err(ApiError::new(
            501,
            "DESKTOP_MAINTENANCE_UNAVAILABLE",
            "桌面应用模式不包含构建工具，请在源码环境构建",
        ));
    }
    let op = s.begin("build-web", &["正在构建前端"])?;
    let started = Instant::now();
    // Fixed arguments only; no request data is ever interpreted by the shell.
    let mut command = if cfg!(windows) {
        let mut c = tokio::process::Command::new("cmd.exe");
        c.args(["/d", "/s", "/c", "npm run build"]);
        c
    } else {
        let mut c = tokio::process::Command::new("npm");
        c.args(["run", "build"]);
        c
    };
    command
        .current_dir(&s.config.app_root)
        .env("NODE_ENV", "production")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    let service = s.clone();
    let operation = op.clone();
    let task = s.tasks.spawn(async move {
        let result = service.run_command(command, 600).await.map(|_| ());
        let error = result
            .as_ref()
            .err()
            .map(|e| (e.status.as_u16(), e.code.clone(), e.message.clone()));
        service.finish(&operation, result);
        error
    });
    if let Some((status, code, message)) = task
        .await
        .map_err(|_| ApiError::new(503, "BUILD_FAILED", "构建任务异常退出"))?
    {
        return Err(ApiError::new(status, code, message));
    }
    let status = web_build::after_build(&s).await;
    Ok(Json(
        json!({"ok":true,"durationMs":started.elapsed().as_millis(),"tail":"","webBuild":status}),
    ))
}
async fn sd_status() -> Response {
    let mut response = Json(json!({
        "online": false, "host": "", "models": [], "samplers": [],
        "schedulers": [], "upscalers": [], "checkpoint": "", "error": WEBUI_RETIRED
    })).into_response();
    response
        .headers_mut()
        .insert("cache-control", HeaderValue::from_static("no-store"));
    response
}

mod configuration {
    use super::super::{ApiError, ControlService, Result};
    use axum::{Extension, Json};
    use huiyu_contracts::{HttpOk, control::{ControlPreferenceRequest, ControlPreferenceResult}};
    use serde_json::{Value, json};
    use std::sync::Arc;

    fn validated_tts_api(value: &Value, existing: &Value) -> Result<Value> {
        let Some(obj) = value.as_object() else {
            return Err(ApiError::invalid("ttsApi 必须为对象"));
        };
        let field = |name: &str, max_len: usize| -> Result<String> {
            let raw = match obj.get(name) {
                Some(Value::String(s)) => s.trim(),
                Some(Value::Null) | None => "",
                _ => return Err(ApiError::invalid(format!("ttsApi.{name} 必须为字符串"))),
            };
            if raw.len() > max_len {
                return Err(ApiError::invalid(format!("ttsApi.{name} 长度超出限制")));
            }
            Ok(raw.to_owned())
        };
        let base_raw = field("baseUrl", 512)?;
        let base_url = if base_raw.is_empty() {
            String::new()
        } else {
            let parsed = url::Url::parse(&base_raw)
                .ok()
                .filter(|u| matches!(u.scheme(), "http" | "https") && u.host_str().is_some())
                .ok_or_else(|| ApiError::invalid("语音接口地址必须为有效的 http/https 地址"))?;
            let _ = parsed;
            base_raw.trim_end_matches('/').to_owned()
        };
        let response_format = match field("responseFormat", 16)?.to_ascii_lowercase().as_str() {
            "" | "mp3" => "mp3",
            "wav" => "wav",
            "opus" => "opus",
            "aac" => "aac",
            _ => {
                return Err(ApiError::invalid(
                    "不支持的音频格式（仅支持 mp3/wav/opus/aac）",
                ));
            }
        };
        let clear_key = obj.get("clearApiKey").and_then(Value::as_bool) == Some(true);
        let supplied_key = field("apiKey", 512)?;
        let api_key = if clear_key {
            String::new()
        } else if !supplied_key.is_empty() {
            supplied_key
        } else {
            existing["ttsApi"]["apiKey"]
                .as_str()
                .unwrap_or("")
                .trim()
                .to_owned()
        };
        Ok(json!({
            "baseUrl": base_url,
            "apiKey": api_key,
            "model": field("model", 256)?,
            "voiceNene": field("voiceNene", 256)?,
            "voiceNatsume": field("voiceNatsume", 256)?,
            "defaultVoice": field("defaultVoice", 256)?,
            "responseFormat": response_format,
        }))
    }

    fn validated_patch(body: Value, existing: &Value) -> Result<Value> {
        let Value::Object(object) = body else {
            return Err(ApiError::invalid("配置必须为对象"));
        };
        let mut result = serde_json::Map::new();
        for (key, value) in object {
            let value = match key.as_str() {
                // Older clients include this field when saving unrelated voice settings.
                "sdHost" if value.is_string() => continue,
                "comfyHost" | "ttsHost" | "ollamaHost" => {
                    let raw = value
                        .as_str()
                        .ok_or_else(|| ApiError::invalid("服务地址必须为字符串"))?;
                    let url = crate::upstream::local_url(raw)
                        .map_err(|_| ApiError::invalid("服务地址只接受本机 HTTP"))?;
                    Value::String(url.origin().ascii_serialization())
                }
                "voices" if value.is_object() => value,
                "ttsApi" => validated_tts_api(&value, existing)?,
                "ttsEngine"
                    if matches!(
                        value.as_str(),
                        Some(
                            "off"
                                | "system"
                                | "openai-tts"
                                | "voxcpm2"
                                | "irodori-tts"
                                | "gpt-sovits"
                                | "gpt-sovits-native"
                        )
                    ) =>
                {
                    value
                }
                "autoStartVoice" if value.is_boolean() => value,
                "downloadSourceMode"
                    if matches!(value.as_str(), Some("auto" | "china" | "direct")) =>
                {
                    value
                }
                _ => return Err(ApiError::invalid(format!("不支持的配置字段或类型：{key}"))),
            };
            result.insert(key, value);
        }
        Ok(Value::Object(result))
    }
    pub(super) async fn get_config(Extension(s): Extension<Arc<ControlService>>) -> Json<Value> {
        let mut value = s.config_view();
        value["ok"] = json!(true);
        value["scripts"] = s.script_paths();
        Json(value)
    }
    pub(super) async fn config(
        Extension(s): Extension<Arc<ControlService>>,
        Json(body): Json<Value>,
    ) -> Result<Json<Value>> {
        let patch = {
            let saved = s.saved.read().unwrap();
            validated_patch(body, &saved)?
        };
        let next_download_source = patch
            .get("downloadSourceMode")
            .and_then(Value::as_str)
            .and_then(huiyu_core::download_transport::DownloadSourceMode::parse);
        let voice_changed = patch.get("ttsEngine").is_some()
            || patch.get("voices").is_some()
            || patch.get("ttsApi").is_some()
            || patch.get("ttsHost").is_some();
        if voice_changed {
            let voice = s.voice.clone();
            let workspace = s.config.ai_workspace_root.clone();
            s.patch_voice(patch, move |saved, patch| {
                if patch["ttsEngine"] == "irodori-tts" && saved["ttsEngine"] != "irodori-tts" {
                    if !voice.irodori_ready() {
                        return Err(ApiError::new(409, "IRODORI_NOT_READY", "请先在「语音与朗读」验证本机 Irodori，再启用"));
                    }
                    let profiles = saved["irodoriVoices"].as_object();
                    let has_profile = profiles.is_some_and(|profiles| profiles.iter().any(|(id, p)| {
                        crate::voice::is_valid_voice_id(id)
                            && p["promptLang"] == "ja"
                            && p["refAudioPath"].as_str().is_some_and(|path| {
                                huiyu_voice::irodori_reference::checked_reference(&workspace, path).is_ok()
                            })
                    }));
                    if !has_profile {
                        return Err(ApiError::new(409, "VOICE_UNCONFIGURED", "请先为至少一个角色采用经过校验的日语参考 WAV"));
                    }
                }
                Ok(true)
            }, || {}).await?;
        } else {
            s.patch(patch).await?;
        }
        if let Some(mode) = next_download_source {
            huiyu_core::download_transport::set_source_mode(mode);
        }
        let mut value = s.config_view();
        value["ok"] = json!(true);
        Ok(Json(value))
    }
    pub(super) async fn preference(
        Extension(s): Extension<Arc<ControlService>>,
        Json(body): Json<Value>,
    ) -> Result<Json<ControlPreferenceResult>> {
        // Keep this endpoint's INVALID_REQUEST (400), rather than Axum's default 422.
        if !body.is_object() {
            return Err(ApiError::invalid("autoStartVoice 必须为布尔值"));
        }
        let ControlPreferenceRequest { auto_start_voice } = serde_json::from_value(body)
            .map_err(|_| ApiError::invalid("autoStartVoice 必须为布尔值"))?;
        s.patch(json!({"autoStartVoice":auto_start_voice})).await?;
        Ok(Json(ControlPreferenceResult { ok: HttpOk, auto_start_voice }))
    }
}

mod status {
    use super::{super::{ControlService, now}, web_build};
    use axum::{
        Extension, Json,
        extract::Query,
        response::{IntoResponse, Response},
    };
    use huiyu_contracts::{HttpOk, control::ControlShareLinkResult};
    use serde::ser::{SerializeMap as _, SerializeSeq as _};
    use serde_json::{Value, json};
    use std::{collections::HashMap, sync::Arc};

    struct StatusResponse {
        health: Arc<Value>,
        overlay: Value,
    }
    impl serde::Serialize for StatusResponse {
        fn serialize<S: serde::Serializer>(
            &self,
            serializer: S,
        ) -> std::result::Result<S::Ok, S::Error> {
            let health = self.health.as_object().unwrap();
            let overlay = self.overlay.as_object().unwrap();
            let mut map = serializer.serialize_map(None)?;
            for (key, value) in health {
                map.serialize_entry(key, overlay.get(key).unwrap_or(value))?;
            }
            for (key, value) in overlay {
                if !health.contains_key(key) {
                    map.serialize_entry(key, value)?;
                }
            }
            map.end()
        }
    }
    #[derive(serde::Serialize)]
    pub(super) struct LogsResponse {
        #[serde(serialize_with = "serialize_lines")]
        logs: Vec<Arc<String>>,
        total: u64,
        operation: Option<Value>,
    }
    fn serialize_lines<S: serde::Serializer>(
        lines: &[Arc<String>],
        serializer: S,
    ) -> std::result::Result<S::Ok, S::Error> {
        let mut seq = serializer.serialize_seq(Some(lines.len()))?;
        for line in lines {
            seq.serialize_element(line.as_ref())?;
        }
        seq.end()
    }

    pub(super) async fn status(
        Extension(s): Extension<Arc<ControlService>>,
        Query(query): Query<HashMap<String, String>>,
    ) -> Response {
        let (build, health, (tunnel_available, scripts)) = tokio::join!(
            web_build::snapshot_ready(&s),
            s.health(query.get("fresh").is_some_and(|v| v == "1")),
            file_status(&s),
        );
        let mut value = s.config_view();
        let (tunnel_status, tunnel_managed) = s.tunnel_status().await;
        let operation = s.state.lock().unwrap().operation.clone();
        let mode_busy = operation.as_ref().is_some_and(|op| {
            op["status"] == "running" && op["kind"].as_str().is_some_and(|s| s.starts_with("mode-"))
        });
        value["ok"] = true.into();
        value["running"] = (!s.shutdown.is_cancelled()).into();
        value["modeBusy"] = mode_busy.into();
        value["operation"] = operation.unwrap_or(Value::Null);
        value["localLink"] = format!("http://127.0.0.1:{}/", s.config.bind.port()).into();
        value["shareLinkAvailable"] = (tunnel_status == "active").into();
        value["tunnelStatus"] = tunnel_status.into();
        value["tunnelManaged"] = tunnel_managed.into();
        value["tunnelAvailable"] = tunnel_available.into();
        value["uptime"] = s.started.elapsed().as_secs().into();
        value["scripts"] = scripts;
        value["selfHealing"] = s.watchdog_status();
        value["webBuild"] = build.or_else(|| web_build::current(&s)).unwrap_or(Value::Null);
        Json(StatusResponse {
            health,
            overlay: value,
        })
        .into_response()
    }
    async fn file_status(s: &ControlService) -> (bool, Value) {
        let tunnel_enabled = !s.tunnel_disabled();
        let tunnel = s.tunnel_path();
        let voice_script = s.voice_script();
        let comfy_script = s.comfy_script();
        tokio::task::spawn_blocking(move || {
            let voice = voice_script.is_file();
            (
                tunnel_enabled && tunnel.is_file(),
                json!({"voiceStart":voice,"voiceStop":voice,"webui":false,"comfy":comfy_script.is_file()}),
            )
        })
        .await
        .unwrap_or_else(|_| (false, json!({"voiceStart":false,"voiceStop":false,"webui":false,"comfy":false})))
    }
    pub(super) async fn share(Extension(s): Extension<Arc<ControlService>>) -> Json<ControlShareLinkResult> {
        Json(ControlShareLinkResult { ok: HttpOk, share_link: s.share_link().await })
    }
    pub(super) async fn logs(
        Extension(s): Extension<Arc<ControlService>>,
        Query(query): Query<HashMap<String, String>>,
    ) -> Json<LogsResponse> {
        let since = query
            .get("since")
            .and_then(|v| v.parse::<u64>().ok())
            .unwrap_or(0);
        let (mut logs, total, operation) = {
            let state = s.state.lock().unwrap();
            let head = state.log_seq.saturating_sub(state.logs.len() as u64);
            let from = since.max(head).min(state.log_seq);
            (
                state
                    .logs
                    .iter()
                    .skip((from - head) as usize)
                    .cloned()
                    .collect::<Vec<_>>(),
                state.log_seq,
                state.operation.clone(),
            )
        };
        logs.extend(s.file_logs().await);
        Json(LogsResponse {
            logs,
            total,
            operation,
        })
    }
    fn redact_config(s: &ControlService, value: &Value) -> Value {
        match value {
            Value::Object(map) => Value::Object(
                map.iter()
                    .map(|(k, v)| {
                        let lower = k.to_ascii_lowercase();
                        (
                            k.clone(),
                            if [
                                "token",
                                "secret",
                                "password",
                                "credential",
                                "apikey",
                                "remotekey",
                                "api_key",
                                "authorization",
                                "auth",
                                "cookie",
                                "prompt",
                                "messages",
                                "imagedata",
                            ]
                            .iter()
                            .any(|key| lower.contains(key))
                            {
                                json!("[redacted]")
                            } else {
                                redact_config(s, v)
                            },
                        )
                    })
                    .collect(),
            ),
            Value::Array(items) => Value::Array(
                items
                    .iter()
                    .map(|v| redact_config(s, v))
                    .collect::<Vec<_>>(),
            ),
            Value::String(text) => Value::String(s.redact(text)),
            other => other.clone(),
        }
    }
    pub(super) async fn diagnostics(Extension(s): Extension<Arc<ControlService>>) -> Json<Value> {
        let mut value = s.settings();
        value["timestamp"] = json!(
            chrono::DateTime::from_timestamp_millis(now() as i64)
                .unwrap()
                .to_rfc3339()
        );
        value["uptime"] = json!(s.started.elapsed().as_secs());
        value["port"] = json!(s.config.bind.port());
        // Kept as the legacy wire field until the shared TS diagnostics schema is
        // versioned; empty states correctly that no Node interpreter runs here.
        value["nodeVersion"] = json!("");
        value["runtimeVersion"] = json!(concat!("rust-runtime/", env!("CARGO_PKG_VERSION")));
        value["platform"] = json!(if cfg!(windows) {
            "win32"
        } else {
            std::env::consts::OS
        });
        value["disableTunnel"] = json!(s.tunnel_disabled());
        value["runtimeConfig"] = redact_config(&s, &s.saved.read().unwrap());
        value["token"] = json!({"present":!s.config.token.is_empty(),"length":s.config.token.len(),"suffix":"[redacted]"});
        value["operation"] = json!(s.state.lock().unwrap().operation);
        value["scripts"] = s.script_paths();
        value["sceneShowcaseDir"] = json!(
            std::env::var("SCENE_SHOWCASE_DIR")
                .ok()
                .or_else(|| s.saved.read().unwrap()["sceneShowcaseDir"]
                    .as_str()
                    .map(str::to_owned))
                .unwrap_or_default()
        );
        Json(value)
    }
}

mod web_build {
    use super::*;
    use std::{fs, path::Path};

    #[derive(Default)]
    pub(in crate::control) struct Cache {
        checked: Option<Instant>,
        snapshot: Option<Value>,
        refreshing: bool,
        generation: u64,
    }

    pub(super) fn current(service: &ControlService) -> Option<Value> {
        service.build_cache.lock().unwrap().snapshot.clone()
    }

    pub(super) async fn snapshot_ready(service: &Arc<ControlService>) -> Option<Value> {
        let existing = {
            let mut cache = service.build_cache.lock().unwrap();
            if let Some(snapshot) = cache.snapshot.clone() {
                if !cache.refreshing
                    && cache
                        .checked
                        .is_none_or(|at| at.elapsed() >= Duration::from_secs(30))
                    && !service.shutdown.is_cancelled()
                {
                    cache.refreshing = true;
                    let generation = cache.generation;
                    let task = service.clone();
                    service
                        .tasks
                        .spawn(async move { refresh(&task, generation).await });
                }
                return Some(snapshot);
            }
            cache.generation
        };
        // Populate once on cold start so `/api/status` never flashes `"webBuild": null`.
        let task = service.clone();
        service
            .tasks
            .spawn(async move { refresh(&task, existing).await })
            .await
            .ok()
            .flatten()
    }

    pub(super) async fn after_build(service: &Arc<ControlService>) -> Option<Value> {
        let generation = {
            let mut cache = service.build_cache.lock().unwrap();
            cache.generation += 1;
            cache.refreshing = true;
            cache.generation
        };
        // A client disconnect must not leave the refresh flag set indefinitely.
        let task = service.clone();
        service
            .tasks
            .spawn(async move { refresh(&task, generation).await })
            .await
            .ok()
            .flatten()
    }

    async fn refresh(service: &ControlService, generation: u64) -> Option<Value> {
        let root = service.config.app_root.clone();
        let packaged = service.config.is_packaged();
        let value = tokio::task::spawn_blocking(move || scan(&root, packaged))
            .await
            .ok();
        let mut cache = service.build_cache.lock().unwrap();
        if cache.generation == generation {
            if value.is_some() {
                cache.snapshot = value;
            }
            cache.checked = Some(Instant::now());
            cache.refreshing = false;
        }
        cache.snapshot.clone()
    }

    fn scan(root: &Path, packaged: bool) -> Value {
        let built = fs::metadata(root.join("dist/_guest/try.html"))
            .ok()
            .and_then(|stat| stat.modified().ok());
        let mut newest = UNIX_EPOCH;
        if !packaged {
            let mut stack = ["src", "public", "index.html", "try.html", "vite.config.ts"]
                .map(|path| root.join(path))
                .to_vec();
            for _ in 0..50_000 {
                let Some(path) = stack.pop() else { break };
                let Ok(stat) = fs::symlink_metadata(&path) else {
                    continue;
                };
                if stat.file_type().is_symlink() {
                    continue;
                }
                if stat.is_dir() {
                    if let Ok(entries) = fs::read_dir(path) {
                        stack.extend(entries.filter_map(|entry| entry.ok().map(|entry| entry.path())));
                    }
                } else if let Ok(modified) = stat.modified() {
                    newest = newest.max(modified);
                }
            }
        }
        let timestamp = |time: SystemTime| {
            chrono::DateTime::from_timestamp_millis(
                time.duration_since(UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_millis() as i64,
            )
            .map(|time| time.to_rfc3339())
        };
        json!({
            "distReady": built.is_some(),
            "builtAt": built.and_then(timestamp),
            "stale": built.is_some_and(|time| newest.duration_since(time).is_ok_and(|age| age > Duration::from_secs(5))),
            "sourceNewest": (!packaged).then(|| timestamp(newest)).flatten(),
        })
    }
}
