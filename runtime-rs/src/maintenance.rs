pub mod cli;
mod request_body;

pub(crate) use huiyu_catalog::maintenance::{
    Error, Options, Result, blueprints, fs, journal, recovery, scenes, state, transaction,
};
use crate::{AppState, config::Config, security};
use axum::{
    Extension, Json, Router,
    body::{Body, Bytes, to_bytes},
    extract::{ConnectInfo, DefaultBodyLimit, FromRequest, OriginalUri, Request, State},
    http::{HeaderMap, Method},
    middleware::Next,
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde_json::{Value, json};
use std::{
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio_util::sync::CancellationToken;

pub struct MaintenanceService {
    options: Options,
    hero: Mutex<Option<(std::time::Instant, Value)>>,
    read_fence: Arc<journal::ReadFence>,
    write_slots: Arc<tokio::sync::Semaphore>,
    write_lock: Arc<tokio::sync::Mutex<()>>,
    read_slots: Arc<Semaphore>,
}
impl MaintenanceService {
    pub(crate) fn showcase_root(&self) -> Option<std::path::PathBuf> {
        self.options.showcase.clone()
    }
    pub fn new(config: &Config) -> Self {
        let showcase = crate::resources::offline::showcase_root(config);
        Self {
            options: Options {
                assets_root: Some(config.assets_root()),
                root: config.content_root(),
                runtime: config.runtime_root.clone(),
                showcase,
            },
            hero: Mutex::new(None),
            read_fence: Arc::new(journal::ReadFence::default()),
            write_slots: Arc::new(tokio::sync::Semaphore::new(8)),
            write_lock: Arc::new(tokio::sync::Mutex::new(())),
            read_slots: Arc::new(Semaphore::new(24)),
        }
    }
    fn home_hero(&self) -> Value {
        let mut cache = self.hero.lock().unwrap();
        if let Some((at, value)) = &*cache
            && at.elapsed() < std::time::Duration::from_secs(5)
        {
            return value.clone();
        }
        let value = huiyu_catalog::maintenance::hero(self.options.showcase.as_deref());
        *cache = Some((std::time::Instant::now(), value.clone()));
        value
    }
}
pub fn router(service: Arc<MaintenanceService>) -> Router<AppState> {
    Router::new()
        .route("/api/maintenance/recovery-status", get(status))
        .route("/api/maintenance/backups", get(backups))
        .route(
            "/api/maintenance/showcase",
            post(save_content).layer(DefaultBodyLimit::max(26 * 1024 * 1024)),
        )
        .route(
            "/api/maintenance/home-hero",
            get(home_hero)
                .post(save_content)
                .layer(DefaultBodyLimit::max(26 * 1024 * 1024)),
        )
        .layer(Extension(service))
}
fn authorize(
    state: &AppState,
    service: &MaintenanceService,
    headers: &HeaderMap,
    peer: std::net::SocketAddr,
) -> Result<()> {
    if !security::is_direct_local(headers, peer.ip()) {
        return Err(Error::new(403, "LOCAL_ONLY", "维护操作仅允许在本机执行"));
    }
    state
        .host
        .check_available()
        .map_err(|error| Error::new(error.status.as_u16(), &error.code, error.message))?;
    let _ = service;
    Ok(())
}
async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|_| Error::new(503, "MAINTENANCE_UNAVAILABLE", "维护读取暂不可用"))?
}
async fn status(
    State(app): State<AppState>,
    Extension(service): Extension<Arc<MaintenanceService>>,
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
) -> Result<Response> {
    authorize(&app, &service, &headers, peer)?;
    let value=blocking(move||{let state=journal::inspect(&service.options);Ok(json!({"ok":state["status"]=="free","status":state["status"],"recoveryRequired":state["recoveryRequired"],"code":state["code"],"transactionId":state["journal"]["nonce"],"phase":state["journal"]["phase"],"backup":state["journal"]["backup"]["id"]}))}).await?;
    Ok(([("cache-control", "no-store")], Json(value)).into_response())
}
async fn backups(
    State(app): State<AppState>,
    Extension(service): Extension<Arc<MaintenanceService>>,
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
) -> Result<Response> {
    authorize(&app, &service, &headers, peer)?;
    let value = blocking(move || huiyu_catalog::maintenance::list_backups(&service.options)).await?;
    Ok(([("cache-control", "no-store")], Json(value)).into_response())
}
async fn save_content(
    State(app): State<AppState>,
    Extension(service): Extension<Arc<MaintenanceService>>,
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
    request: Request,
) -> Result<Response> {
    authorize(&app, &service, &headers, peer)?;
    // Admission precedes collection of the 26 MiB upload; rejected requests
    // retain only their streaming body instead of another full image payload.
    let slot = service
        .write_slots
        .clone()
        .try_acquire_owned()
        .map_err(|_| Error::new(429, "MAINTENANCE_QUEUE_FULL", "维护保存队列已满"))?;
    let cancel = app.shutdown.child_token();
    let _cancel_on_drop = cancel.clone().drop_guard();
    let body = tokio::select! { biased;
        _ = cancel.cancelled() => return Err(Error::new(499, "ABORT_ERR", "维护保存已取消")),
        body = tokio::time::timeout(Duration::from_secs(60), Bytes::from_request(request, &app)) => {
            body.map_err(|_| Error::new(408, "MAINTENANCE_ARGUMENT", "维护上传超时，请重试"))?
                .map_err(|error| Error::new(error.status().as_u16(), "MAINTENANCE_ARGUMENT", "请求体无效或超过上限"))?
        }
    };
    let prepared = request_body::parse(body, slot, &cancel).await?;
    let lock = tokio::select! {_ = cancel.cancelled()=>return Err(Error::new(499,"ABORT_ERR","维护保存已取消")),lock=service.write_lock.clone().lock_owned()=>lock};
    // The blocking transaction owns admission until it commits or completes
    // rollback, including when the HTTP future is dropped during disconnect.
    let admission = app
        .host
        .admit_owned()
        .map_err(|error| Error::new(error.status.as_u16(), &error.code, error.message))?;
    let value = blocking(move || {
        let _guards = (lock, admission);
        service.read_fence.invalidate();
        let result = huiyu_catalog::maintenance::save_showcase(
            &service.options,
            &prepared.0,
            uri.path() == "/api/maintenance/home-hero",
            &cancel,
        );
        *service.hero.lock().unwrap() = None;
        service.read_fence.invalidate();
        // Tuple field order keeps admission until the parsed body is destroyed,
        // including cancellation while queued or a detached blocking transaction.
        drop(prepared);
        result
    })
    .await?;
    Ok(([("cache-control", "no-store")], Json(value)).into_response())
}
async fn home_hero(Extension(service): Extension<Arc<MaintenanceService>>) -> Result<Response> {
    Ok(Json(blocking(move || Ok(service.home_hero())).await?).into_response())
}

/// Attach after authorization and before static/precompressed/reference serving.
/// Mutable content shares the transaction fence in source and packaged modes.
pub async fn read_barrier(
    State((service, shutdown)): State<(Arc<MaintenanceService>, CancellationToken)>,
    request: Request,
    next: Next,
) -> Response {
    let path = percent_encoding::percent_decode_str(request.uri().path())
        .decode_utf8()
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    if !matches!(*request.method(), Method::GET | Method::HEAD)
        || ![
            "/data",
            "/scene-showcase",
            "/api/character-reference-profile",
            "/api/maintenance/home-hero",
        ]
        .iter()
        .any(|prefix| {
            path == *prefix
                || (path.starts_with(prefix) && path.as_bytes().get(prefix.len()) == Some(&b'/'))
        })
    {
        return next.run(request).await;
    }
    let permit = tokio::select! { biased;
        _ = shutdown.cancelled() => return read_blocked("受保护文件读取已停止"),
        slot = tokio::time::timeout(Duration::from_secs(60), service.read_slots.clone().acquire_owned()) => {
            match slot {
                Ok(Ok(slot)) => slot,
                _ => return read_blocked("受保护文件读取繁忙，请稍后重试"),
            }
        }
    };
    let head = *request.method() == Method::HEAD;
    let options = service.options.clone();
    let fence = service.read_fence.clone();
    let token = match blocking(move || fence.read_token(&options)).await {
        Ok(token) => token,
        Err(error) => return error.into_response(),
    };
    let response = next.run(request).await;
    let (parts, body) = response.into_parts();
    if head || parts.status == axum::http::StatusCode::NOT_MODIFIED {
        drop(body);
        let options = service.options.clone();
        let fence = service.read_fence.clone();
        if let Err(error) = blocking(move || fence.assert_token(&options, &token)).await {
            return error.into_response();
        }
        return Response::from_parts(parts, Body::empty());
    }
    let bytes = tokio::select! { biased;
        _ = shutdown.cancelled() => return read_blocked("受保护文件读取已停止"),
        collected = tokio::time::timeout(Duration::from_secs(60), to_bytes(body, 64 * 1024 * 1024)) => {
            match collected {
                Ok(Ok(bytes)) => bytes,
                _ => return read_blocked("受保护文件超过维护读取缓冲上限、读取超时或中断"),
            }
        }
    };
    let options = service.options.clone();
    let fence = service.read_fence.clone();
    if let Err(error) = blocking(move || fence.assert_token(&options, &token)).await {
        return error.into_response();
    }
    let body = if bytes.is_empty() {
        Body::empty()
    } else {
        // Keep the slot through the last response frame, including slow clients.
        // Two retained bodies are bounded to 128 MiB; collection may also need
        // a temporary copy when joining multiple frames.
        Body::from(Bytes::from_owner(ProtectedBody {
            bytes,
            _permit: permit,
        }))
    };
    Response::from_parts(parts, body)
}

struct ProtectedBody {
    bytes: Bytes,
    _permit: OwnedSemaphorePermit,
}
impl AsRef<[u8]> for ProtectedBody {
    fn as_ref(&self) -> &[u8] {
        &self.bytes
    }
}
fn read_blocked(message: &str) -> Response {
    Error::new(503, "MAINTENANCE_READ_BLOCKED", message).into_response()
}
