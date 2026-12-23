mod assets;
mod io;
mod release;
mod shards;
pub(crate) use shards::{dir_fingerprint_checked, source_products};
use crate::config::reference_root;

use crate::{AppState, error::ApiError, security};
use axum::{
    Extension, Json, Router,
    extract::{ConnectInfo, Path, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
    routing::get,
};
use serde_json::json;
use std::{
    net::SocketAddr,
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};
use tokio::sync::RwLock;
use tokio_util::sync::CancellationToken;

type Result<T> = std::result::Result<T, ApiError>;
type ReaderState = Arc<RwLock<Option<Arc<Reader>>>>;

fn unavailable() -> ApiError {
    ApiError::new(503, "REFERENCE_UNAVAILABLE", "参考档案暂不可用")
}
fn check_cancel(cancel: &CancellationToken) -> Result<()> {
    if cancel.is_cancelled() {
        Err(unavailable())
    } else {
        Ok(())
    }
}
fn invalid_release() -> ApiError {
    ApiError::new(503, "REFERENCE_RELEASE_INVALID", "参考资源版本未通过校验")
}
fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.bytes().next().is_some_and(|c| c.is_ascii_alphanumeric())
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/character-reference-profile/{id}", get(profile))
        .route("/api/character-reference-profile/{id}/", get(profile))
        .route("/data/character-reference-view.json", get(view))
        .route("/character-references/{*file}", get(assets::serve))
        .layer(Extension(Arc::new(RwLock::new(None::<Arc<Reader>>))))
        .layer(Extension(Arc::new(tokio::sync::Semaphore::new(8))))
}

async fn profile(
    State(state): State<AppState>,
    Extension(readers): Extension<ReaderState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    respond(state, readers, peer, headers, Some(id)).await
}

async fn view(
    State(state): State<AppState>,
    Extension(readers): Extension<ReaderState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Response {
    respond(state, readers, peer, headers, None).await
}

async fn respond(
    state: AppState,
    readers: ReaderState,
    peer: SocketAddr,
    headers: HeaderMap,
    id: Option<String>,
) -> Response {
    let result = if !security::is_direct_local(&headers, peer.ip()) {
        Err(ApiError::new(
            403,
            "REFERENCE_LOCAL_ONLY",
            "该参考资源仅限本机使用",
        ))
    } else if id.as_ref().is_some_and(|id| !valid_id(id)) {
        Err(ApiError::new(400, "REFERENCE_ID", "角色 ID 无效"))
    } else {
        let if_none_match = headers
            .get("if-none-match")
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned);
        with_reader(
            readers,
            state.config.content_root(),
            state.config.app_root.clone(),
            &state.shutdown,
            // Encode the potentially multi-megabyte view in the same
            // blocking job as its read, not on a Tokio request worker.
            move |reader, cancel| reader.read(id.as_deref(), if_none_match.as_deref(), cancel),
        )
        .await
    };
    let mut response = match result {
        Ok(Some(response)) => response,
        Ok(None) => (
            axum::http::StatusCode::NOT_FOUND,
            Json(json!({"code":"REFERENCE_NOT_FOUND","error":"角色参考档案尚未登记"})),
        )
            .into_response(),
        Err(error) => error.into_response(),
    };
    response
        .headers_mut()
        .insert("cache-control", "private, no-cache".parse().unwrap());
    response
}

async fn with_reader<T: Send + 'static>(
    readers: ReaderState,
    root: PathBuf,
    app_root: PathBuf,
    shutdown: &CancellationToken,
    operation: impl FnOnce(&Reader, &CancellationToken) -> Result<T> + Send + 'static,
) -> Result<T> {
    let cancelled = shutdown.child_token();
    let _cancel = cancelled.clone().drop_guard();
    let work = async {
        let existing = {
            let slot = tokio::time::timeout(std::time::Duration::from_secs(30), readers.read())
                .await
                .map_err(|_| unavailable())?;
            slot.clone()
        };
        let reader = match existing {
            Some(reader) => reader,
            None => {
                let mut slot =
                    tokio::time::timeout(std::time::Duration::from_secs(30), readers.write())
                        .await
                        .map_err(|_| unavailable())?;
                if let Some(reader) = slot.clone() {
                    reader
                } else {
                    let worker_cancel = cancelled.clone();
                    let (init_root, init_app_root) = (root.clone(), app_root.clone());
                    let reader = tokio::task::spawn_blocking(move || {
                        check_cancel(&worker_cancel)?;
                        let reader =
                            Reader::new(init_root, reference_root(&init_app_root), &worker_cancel)?;
                        check_cancel(&worker_cancel)?;
                        Ok::<_, ApiError>(Arc::new(reader))
                    })
                    .await
                    .map_err(|_| unavailable())??;
                    *slot = Some(reader.clone());
                    reader
                }
            }
        };
        let worker_cancel = cancelled.clone();
        tokio::task::spawn_blocking(move || {
            check_cancel(&worker_cancel)?;
            let result = operation(&reader, &worker_cancel);
            check_cancel(&worker_cancel)?;
            result
        })
        .await
        .map_err(|_| unavailable())?
    };
    tokio::select! { biased;
        _ = cancelled.cancelled() => Err(unavailable()),
        result = work => result,
    }
}

fn etag_matches(condition: Option<&str>, etag: &str) -> bool {
    condition.is_some_and(|value| {
        value.split(',').any(|part| {
            let part = part.trim();
            part == "*" || part.trim_start_matches("W/") == etag.trim_start_matches("W/")
        })
    })
}

fn payload_response(payload: shards::CachedPayload, if_none_match: Option<&str>) -> Response {
    if etag_matches(if_none_match, &payload.etag) {
        let mut response = axum::http::StatusCode::NOT_MODIFIED.into_response();
        if let Ok(value) = payload.etag.parse() {
            response.headers_mut().insert("etag", value);
        }
        return response;
    }
    let mut response = (
        [(axum::http::header::CONTENT_TYPE, "application/json")],
        payload.bytes,
    )
        .into_response();
    if let Ok(value) = payload.etag.parse() {
        response.headers_mut().insert("etag", value);
    }
    response
}

struct Reader {
    app_root: PathBuf,
    reference_root: Option<PathBuf>,
    release: Option<release::Release>,
    blocked: AtomicBool,
    cache: shards::ShardCache,
}

impl Reader {
    fn new(
        app_root: PathBuf,
        reference_root: Option<PathBuf>,
        cancel: &CancellationToken,
    ) -> Result<Self> {
        let resolved = reference_root
            .as_ref()
            .map(|root| release::Release::open(root, &app_root, cancel))
            .transpose();
        check_cancel(cancel)?;
        Ok(match resolved {
            Ok(release) => Self {
                app_root,
                reference_root,
                release: release.flatten(),
                blocked: AtomicBool::new(false),
                cache: shards::ShardCache::default(),
            },
            Err(_) => Self {
                app_root,
                reference_root,
                release: None,
                blocked: AtomicBool::new(true),
                cache: shards::ShardCache::default(),
            },
        })
    }

    fn read(
        &self,
        id: Option<&str>,
        if_none_match: Option<&str>,
        cancel: &CancellationToken,
    ) -> Result<Option<Response>> {
        check_cancel(cancel)?;
        if self.blocked.load(Ordering::Acquire) {
            return Err(invalid_release());
        }
        if let Some(release) = &self.release {
            let result = release.read(&self.app_root, id, cancel);
            // Cancellation is not evidence that the cached release is corrupt.
            check_cancel(cancel)?;
            return match result {
                Ok(value) => match value {
                    Some(profile) => {
                        let payload = shards::CachedPayload::from_value(&profile)?;
                        Ok(Some(payload_response(payload, if_none_match)))
                    }
                    None => Ok(None),
                },
                Err(_) => {
                    self.blocked.store(true, Ordering::Release);
                    Err(invalid_release())
                }
            };
        }
        match id {
            Some(id) => self.cache.profile(&self.app_root, id, cancel),
            None => self.cache.view(&self.app_root, cancel).map(Some),
        }
        .map(|value| value.map(|payload| payload_response(payload, if_none_match)))
    }
}
