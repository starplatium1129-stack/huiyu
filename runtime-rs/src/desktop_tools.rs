mod commands;
mod files;
mod paths;
mod permissions;
mod screen;
mod workers;

use crate::{AppState, config::Config, processes::Processes, security};
use axum::{
    Extension, Json, Router,
    body::Bytes,
    extract::{ConnectInfo, DefaultBodyLimit, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde_json::{Value, json};
use std::{net::SocketAddr, path::PathBuf, sync::Arc};
use tokio_util::sync::CancellationToken;

type Result<T> = std::result::Result<T, Error>;
#[derive(Debug)]
struct Error {
    code: Option<String>,
    message: String,
}
impl Error {
    fn plain(message: impl Into<String>) -> Self {
        Self {
            code: None,
            message: message.into(),
        }
    }
    fn coded(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: Some(code.into()),
            message: message.into(),
        }
    }
    fn cancelled() -> Self {
        Self::coded("ABORT_ERR", "工具操作已取消")
    }
    fn value(self) -> Value {
        let message = files::truncate(&self.message, 2000);
        let mut output = json!({"ok":false,"output":message,"error":message,"msg":message});
        if let Some(code) = self.code {
            output["code"] = code.into();
        }
        output
    }
}
impl From<std::io::Error> for Error {
    fn from(error: std::io::Error) -> Self {
        Self::plain(error.to_string())
    }
}
impl From<crate::error::ApiError> for Error {
    fn from(error: crate::error::ApiError) -> Self {
        Self::coded(&error.code, error.message)
    }
}

pub struct DesktopToolsService {
    root: PathBuf,
    trusted: bool,
    processes: Arc<Processes>,
    workers: workers::Workers,
    permissions: permissions::Store,
    shutdown: CancellationToken,
}
impl DesktopToolsService {
    pub(crate) async fn check_drawing_permission(&self, name: &str) -> crate::error::Result<()> {
        self.permissions.check(name, false).await.map_err(|error| {
            crate::error::ApiError::new(403, "TOOL_PERMISSION_DENIED", error.message)
        })
    }

    pub fn new(config: &Config, shutdown: CancellationToken) -> Self {
        Self {
            root: config.ai_workspace_root.clone(),
            trusted: std::env::var("AICS_DESKTOP_COMMANDS").as_deref() == Ok("trusted"),
            processes: Arc::new(Processes::default()),
            workers: workers::Workers::new(),
            permissions: permissions::Store::new(config),
            shutdown,
        }
    }
    pub async fn close(&self) {
        self.shutdown.cancel();
        tokio::join!(self.processes.close(), self.workers.close());
    }
    async fn run(&self, name: &str, args: &Value, screen_authorized: bool) -> Result<Response> {
        if self.shutdown.is_cancelled() {
            return Err(Error::cancelled());
        }
        self.permissions.check(name, screen_authorized).await?;
        if matches!(name, "read_image" | "capture_screen") {
            let cancel = self.shutdown.child_token();
            let _cancel = cancel.clone().drop_guard();
            let permit = self.workers.image_permit(&cancel)?;
            let input = if name == "read_image" {
                tokio::select! { biased;
                    _ = cancel.cancelled() => return Err(Error::cancelled()),
                    input = files::image(&self.root, args) => input?,
                }
            } else {
                let jpeg = tokio::select! { biased;
                    _ = cancel.cancelled() => return Err(Error::cancelled()),
                    captured = tokio::task::spawn_blocking(|| screen::capture_primary_jpeg(1920, 85)) => {
                        captured.map_err(|_| Error::plain("屏幕截图任务中断"))??
                    }
                };
                workers::Image::ScreenJpeg(jpeg)
            };
            return self.workers.encode(input, permit, &cancel).await;
        }
        let result = match name {
            "list_files" => self.workers.list(&self.root, args, &self.shutdown).await,
            "read_file" => files::read(&self.root, args).await,
            "write_file" => files::write(&self.root, args, &self.shutdown).await,
            "run_command" => {
                commands::run(
                    &self.root,
                    args,
                    self.trusted,
                    &self.processes,
                    &self.shutdown,
                )
                .await
            }
            "get_workspace_info" => Ok(
                json!({"ok":true,"output":crate::storage::stringify(&json!({"workspaceRoot":paths::display(&self.root),"exists":self.root.exists(),"os":if cfg!(windows){"win32"}else{std::env::consts::OS},"commandMode":if self.trusted{"trusted-system-account"}else{"disabled"}}))}),
            ),
            _ => Err(Error::plain(format!("未知工具：{name}"))),
        };
        if self.shutdown.is_cancelled() {
            return Err(Error::cancelled());
        }
        result.map(|value| Json(value).into_response())
    }
}
pub fn router(service: Arc<DesktopToolsService>) -> Router<AppState> {
    Router::new()
        .route("/api/desktop-tools", post(execute))
        .route(
            "/api/desktop-tools/permissions",
            get(permissions::handle).patch(permissions::handle),
        )
        .route("/api/desktop-tools/screen-sources", get(list_screen_sources))
        .route("/api/desktop-tools/screen-frame", post(capture_screen_frame))
        .layer(DefaultBodyLimit::max(768 * 1024))
        .layer(Extension(service))
}

async fn list_screen_sources(
    State(state): State<AppState>,
    Extension(service): Extension<Arc<DesktopToolsService>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Response {
    if !security::is_direct_local(&headers, peer.ip()) {
        return (
            StatusCode::FORBIDDEN,
            Json(Error::coded("LOCAL_ONLY", "此操作仅允许在本机执行").value()),
        )
            .into_response();
    }
    if let Err(error) = state.host.check_available() {
        return error.into_response();
    }
    if service.shutdown.is_cancelled() {
        return Json(Error::cancelled().value()).into_response();
    }
    match tokio::task::spawn_blocking(screen::list_sources).await {
        Ok(Ok(sources)) => Json(json!({ "ok": true, "sources": sources })).into_response(),
        Ok(Err(error)) => Json(error.value()).into_response(),
        Err(_) => Json(Error::plain("枚举屏幕列表失败").value()).into_response(),
    }
}

async fn capture_screen_frame(
    State(state): State<AppState>,
    Extension(service): Extension<Arc<DesktopToolsService>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    body: std::result::Result<Bytes, axum::extract::rejection::BytesRejection>,
) -> Response {
    if !security::is_direct_local(&headers, peer.ip()) {
        return (
            StatusCode::FORBIDDEN,
            Json(Error::coded("LOCAL_ONLY", "此操作仅允许在本机执行").value()),
        )
            .into_response();
    }
    if let Err(error) = state.host.check_available() {
        return error.into_response();
    }
    if service.shutdown.is_cancelled() {
        return Json(Error::cancelled().value()).into_response();
    }
    let body = match body {
        Ok(body) => body,
        Err(error) => {
            return (error.status(), Json(Error::plain("请求无法处理").value())).into_response();
        }
    };
    let payload: Value = match serde_json::from_slice(&body) {
        Ok(payload) => payload,
        Err(_) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(Error::plain("请求 JSON 格式错误").value()),
            )
                .into_response();
        }
    };
    if payload["userInitiated"] != true {
        return (
            StatusCode::FORBIDDEN,
            Json(Error::coded("SCREEN_AUTH_REQUIRED", "需要由本机用户主动开启看屏").value()),
        )
            .into_response();
    }
    let source_id = payload["sourceId"].as_str().map(str::to_owned);
    let baseline_luma = payload["baselineLuma"].as_str().map(str::to_owned);
    let force_image = payload["forceImage"] == true;
    let max_dim = payload["maxDim"].as_u64().unwrap_or(1024).clamp(320, 1920) as u32;
    let quality = payload["quality"].as_u64().unwrap_or(78).clamp(55, 92) as u8;
    let cancel = service.shutdown.child_token();
    let _cancel = cancel.clone().drop_guard();
    let _permit = match service.workers.image_permit(&cancel) {
        Ok(permit) => permit,
        Err(error) => return Json(error.value()).into_response(),
    };
    let result = tokio::select! {
        biased;
        _ = cancel.cancelled() => Err(Error::cancelled()),
        captured = tokio::task::spawn_blocking(move || {
            screen::capture_frame(source_id.as_deref(), baseline_luma.as_deref(), force_image, max_dim, quality)
        }) => captured.map_err(|_| Error::plain("屏幕截图任务中断")).and_then(|res| res),
    };
    match result {
        Ok(frame) => Json(frame).into_response(),
        Err(error) => Json(error.value()).into_response(),
    }
}
async fn execute(
    State(state): State<AppState>,
    Extension(service): Extension<Arc<DesktopToolsService>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    body: std::result::Result<Bytes, axum::extract::rejection::BytesRejection>,
) -> Response {
    if !security::is_direct_local(&headers, peer.ip()) {
        return (
            StatusCode::FORBIDDEN,
            Json(Error::coded("LOCAL_ONLY", "此操作仅允许在本机执行").value()),
        )
            .into_response();
    }
    if let Err(error) = state.host.check_available() {
        return error.into_response();
    }
    let body = match body {
        Ok(body) => body,
        Err(error) => {
            return (
                error.status(),
                Json(
                    Error::plain(if error.status() == StatusCode::PAYLOAD_TOO_LARGE {
                        "请求体过大"
                    } else {
                        "请求无法处理"
                    })
                    .value(),
                ),
            )
                .into_response();
        }
    };
    let payload: Value = match serde_json::from_slice(&body) {
        Ok(payload) => payload,
        Err(_) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(Error::plain("请求 JSON 格式错误").value()),
            )
                .into_response();
        }
    };
    let name = payload["name"].as_str().unwrap_or("");
    if name.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(Error::plain("缺少工具名").value()),
        )
            .into_response();
    }
    let empty = json!({});
    let args = if payload["args"].is_object() {
        &payload["args"]
    } else {
        &empty
    };
    // File I/O and commands stay owned by the request future. A disconnected
    // caller drops that future, invoking temporary-file/process cleanup guards.
    let result = service
        .run(name, args, payload["screenAuthorized"] == true)
        .await;
    result.unwrap_or_else(|error| Json(error.value()).into_response())
}
fn text(value: &Value) -> String {
    match value {
        Value::Null | Value::Bool(false) => String::new(),
        Value::Number(value) if value.as_f64() == Some(0.0) => String::new(),
        Value::String(value) => value.clone(),
        Value::Object(_) => "[object Object]".into(),
        Value::Array(value) => value.iter().map(text).collect::<Vec<_>>().join(","),
        value => crate::storage::stringify(value),
    }
}
