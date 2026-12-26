mod catalog;
mod editor;
mod extension;
mod health;
mod import;
mod manifest;
mod profile;
mod textures;
mod upload_checks;

use crate::{
    config::Config,
    error::{ApiError, Result},
    security,
};
use axum::{
    Extension, Json, Router,
    body::Body,
    extract::{ConnectInfo, DefaultBodyLimit, Multipart, Path, Query, Request},
    http::{HeaderValue, StatusCode},
    middleware::Next,
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde_json::{Value, json};
use std::{env, net::SocketAddr, path::PathBuf, sync::Arc};
use tokio::sync::Semaphore;
use tokio_util::sync::CancellationToken;
use tower_http::services::ServeFile;

#[derive(Clone)]
pub struct Live2dService {
    app_root: PathBuf,
    workspace_root: PathBuf,
    default_builtins: PathBuf,
    builtins: PathBuf,
    local: PathBuf,
    catalog: Arc<catalog::Catalog>,
    public_catalog: Arc<catalog::Catalog>,
    textures: Arc<textures::Textures>,
    native_library: PathBuf,
    workers: Arc<Semaphore>,
    shutdown: CancellationToken,
    health: Arc<health::Health>,
}
impl Live2dService {
    pub fn new(config: &Config, shutdown: CancellationToken) -> Self {
        let assets = env::var_os("AICS_ASSETS_ROOT")
            .map(PathBuf::from)
            .unwrap_or_else(|| config.app_root.join("assets"));
        let assets = if assets.is_absolute() {
            assets
        } else {
            env::current_dir()
                .unwrap_or_else(|_| config.app_root.clone())
                .join(assets)
        };
        let runtime = if env::var("AICS_DESKTOP_PACKAGED").as_deref() == Ok("1") {
            config.runtime_root.clone()
        } else {
            config.app_root.join("runtime")
        };
        let default_builtins = assets.join("live2d");
        let resolved_builtins = extension::resolve_builtins(
            &config.app_root,
            &config.ai_workspace_root,
            default_builtins.clone(),
        );
        let mut service = Self::with_roots(
            resolved_builtins,
            runtime.join("live2d-imports"),
            shutdown,
        );
        service.app_root = config.app_root.clone();
        service.workspace_root = config.ai_workspace_root.clone();
        service.default_builtins = default_builtins;
        service.native_library = crate::native_images::library_path(config);
        service.textures = Arc::new(textures::Textures::new(Some(
            config.runtime_root.join("cache/live2d-atlas-v1"),
        )));
        service
    }
    fn with_roots(builtins: PathBuf, local: PathBuf, shutdown: CancellationToken) -> Self {
        Self {
            app_root: PathBuf::new(),
            workspace_root: PathBuf::new(),
            default_builtins: builtins.clone(),
            builtins,
            local,
            catalog: Arc::new(catalog::Catalog::default()),
            public_catalog: Arc::new(catalog::Catalog::default()),
            textures: Arc::new(textures::Textures::default()),
            native_library: PathBuf::new(),
            workers: Arc::new(Semaphore::new(2)),
            shutdown: shutdown.child_token(),
            health: Arc::new(health::Health::default()),
        }
    }
    async fn run<T: Send + 'static>(
        &self,
        operation: impl FnOnce(Self, &CancellationToken) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let cancel = self.shutdown.child_token();
        let _cancel = cancel.clone().drop_guard();
        let service = self.clone();
        let workers = self.workers.clone();
        let work = async move {
            let permit = tokio::select! { permit = workers.acquire_owned() => permit.map_err(|_| manifest::invalid("Live2D worker closed"))?, _ = cancel.cancelled() => return Err(ApiError::new(503,"LIVE2D_CLOSED","Live2D service is closed")) };
            tokio::task::spawn_blocking(move || {
                let _permit = permit;
                editor::check_cancel(&cancel)?;
                operation(service, &cancel)
            })
            .await
            .map_err(|_| ApiError::new(503, "LIVE2D_FAILED", "Live2D filesystem worker failed"))?
        };
        tokio::time::timeout(std::time::Duration::from_secs(60), work)
            .await
            .map_err(|_| {
                ApiError::new(
                    504,
                    "LIVE2D_TIMEOUT",
                    "Live2D filesystem operation timed out",
                )
            })?
    }
    async fn snapshot(&self) -> Result<Arc<catalog::Snapshot>> {
        if let Some(snapshot) = self.catalog.cached() {
            return Ok(snapshot);
        }
        self.run(|service, cancel| {
            service
                .catalog
                .read(&service.builtins, &service.local, cancel)
        })
        .await
    }
    async fn public_snapshot(&self) -> Result<Arc<catalog::Snapshot>> {
        if let Some(snapshot) = self.public_catalog.cached() {
            return Ok(snapshot);
        }
        self.run(|service, cancel| {
            service
                .public_catalog
                .read_builtin(&service.builtins, cancel)
        })
        .await
    }
}

pub fn router(service: Arc<Live2dService>) -> Router {
    Router::new()
        .route("/api/live2d-status", get(status))
        .route("/api/live2d-companions", get(companions))
        .route("/api/live2d-local/{character}/{*file}", get(asset))
        .route("/assets/live2d-current/{character}/{*file}", get(asset))
        .route("/api/live2d-model/{character}/{quality}", get(derived))
        .route(
            "/api/live2d-texture/{character}/{quality}/{index}",
            get(derived_texture),
        )
        .route(
            "/api/live2d-import",
            post(upload).layer(DefaultBodyLimit::max(256 * 1024 * 1024)),
        )
        .route(
            "/api/live2d-import/{id}",
            get(get_profile)
                .put(save_profile)
                .delete(disable)
                .layer(DefaultBodyLimit::max(96 * 1024)),
        )
        .route(
            "/api/live2d-import/{id}/rollback",
            post(rollback).layer(DefaultBodyLimit::max(96 * 1024)),
        )
        .layer(axum::middleware::from_fn(local_only))
        .layer(Extension(service))
}
async fn local_only(
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    request: Request,
    next: Next,
) -> Response {
    let public = matches!(
        *request.method(),
        axum::http::Method::GET | axum::http::Method::HEAD
    ) && ["/api/live2d-status", "/api/live2d-companions"]
        .contains(&request.uri().path());
    // Root middleware authenticates and validates the registered remote Host.
    // Only these two handlers produce public metadata; they never read imports.
    if !public
        && (!security::is_direct_local(request.headers(), peer.ip())
            || !request
                .headers()
                .get("host")
                .and_then(|h| h.to_str().ok())
                .is_some_and(security::host_allowed))
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    let mut response = next.run(request).await;
    response
        .headers_mut()
        .entry("cache-control")
        .or_insert(HeaderValue::from_static("private, no-store"));
    response
}
async fn status(
    Extension(service): Extension<Arc<Live2dService>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: axum::http::HeaderMap,
) -> Result<Response> {
    let snapshot = if security::is_direct_local(&headers, peer.ip()) {
        service.snapshot().await?
    } else {
        service.public_snapshot().await?
    };
    let mut body = snapshot.status.clone();
    if security::is_direct_local(&headers, peer.ip())
        && let Some(ext) = extension::view(&service, &snapshot)
    {
        body["live2dExtension"] = ext;
    }
    Ok(Json(body).into_response())
}
#[derive(serde::Deserialize)]
struct CompanionFilter { id: Option<String> }

async fn companions(
    Extension(service): Extension<Arc<Live2dService>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: axum::http::HeaderMap,
    Query(filter): Query<CompanionFilter>,
) -> Result<Response> {
    #[derive(serde::Serialize)]
    struct Companion<'a> {
        character: &'a Value,
        avatar: &'a Value,
        profile: &'a Value,
    }
    if !security::is_direct_local(&headers, peer.ip()) {
        return Ok(Json(json!([])).into_response());
    }
    let snapshot = service.snapshot().await?;
    let companions = snapshot
        .models
        .iter()
        .filter(|model| filter.id.as_deref().is_none_or(|id| model.id == id))
        .filter_map(|model| model.receipt.as_ref())
        .map(|receipt| Companion {
            character: &receipt["character"],
            avatar: &receipt["avatar"],
            profile: &receipt["profile"],
        })
        .collect::<Vec<_>>();
    Ok(Json(companions).into_response())
}
async fn asset(
    Extension(service): Extension<Arc<Live2dService>>,
    Path((character, file)): Path<(String, String)>,
    request: Request,
) -> Response {
    let local = request.uri().path().starts_with("/api/live2d-local/");
    let Ok(snapshot) = service.snapshot().await else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let resolved = service
        .run(move |_service, _cancel| {
            let model = snapshot
                .models
                .iter()
                .find(|model| model.id == character)
                .ok_or_else(|| manifest::invalid("Unknown model"))?;
            if model.receipt.is_some() != local {
                return Err(manifest::invalid(
                    "Model is outside this resource namespace",
                ));
            }
            if !model.files.contains(&file) {
                return Err(manifest::invalid("Model resource is outside its manifest"));
            }
            let path = manifest::model_file(&model.directory, &file)?;
            let meta = std::fs::metadata(&path)?;
            let modified_ns = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map_or(0u128, |d| d.as_nanos());
            let etag = format!("\"l2a-{:x}-{:x}\"", meta.len(), modified_ns);
            Ok((path, etag))
        })
        .await;
    let Ok((file, etag)) = resolved else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if request
        .headers()
        .get("if-none-match")
        .and_then(|value| value.to_str().ok())
        == Some(etag.as_str())
    {
        let mut response = StatusCode::NOT_MODIFIED.into_response();
        response
            .headers_mut()
            .insert("etag", HeaderValue::from_str(&etag).unwrap());
        response.headers_mut().insert(
            "cache-control",
            HeaderValue::from_static("private, no-cache"),
        );
        return response;
    }
    match ServeFile::new(file).try_call(request).await {
        Ok(response) => {
            let mut response = response.map(Body::new);
            response
                .headers_mut()
                .insert("etag", HeaderValue::from_str(&etag).unwrap());
            response.headers_mut().insert(
                "cache-control",
                HeaderValue::from_static("private, no-cache"),
            );
            response
        }
        Err(_) => StatusCode::NOT_FOUND.into_response(),
    }
}
async fn derived(
    Extension(service): Extension<Arc<Live2dService>>,
    Path((character, quality)): Path<(String, String)>,
) -> Response {
    let Ok(snapshot) = service.snapshot().await else {
        return StatusCode::NOT_FOUND.into_response();
    };
    match service
        .run(move |_service, _cancel| textures::projected(&snapshot, &character, &quality))
        .await
    {
        Ok(document) => ([("cache-control", "private, no-cache")], Json(document)).into_response(),
        Err(_) => StatusCode::NOT_FOUND.into_response(),
    }
}
async fn derived_texture(
    Extension(service): Extension<Arc<Live2dService>>,
    Path((character, quality, index)): Path<(String, String, String)>,
    headers: axum::http::HeaderMap,
) -> Response {
    let Some(index) = index
        .strip_suffix(".webp")
        .filter(|value| !value.is_empty() && value.bytes().all(|byte| byte.is_ascii_digit()))
        .and_then(|s| s.parse::<u32>().ok())
        .filter(|index| *index <= 63)
    else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let entry = match service
        .textures
        .get(&service, character, quality, index as usize)
        .await
    {
        Ok(entry) => entry,
        Err(error) => return error.into_response(),
    };
    let response = if headers
        .get("if-none-match")
        .and_then(|value| value.to_str().ok())
        == Some(&entry.etag)
    {
        StatusCode::NOT_MODIFIED.into_response()
    } else {
        ([("content-type", "image/webp")], entry.bytes).into_response()
    };
    let mut response = response;
    response
        .headers_mut()
        .insert("etag", HeaderValue::from_str(&entry.etag).unwrap());
    response.headers_mut().insert(
        "cache-control",
        HeaderValue::from_static("private, no-cache"),
    );
    response
}
fn import_error(mut error: ApiError) -> ApiError {
    if ![409, 413, 499, 503, 504].contains(&error.status.as_u16()) {
        error.status = StatusCode::BAD_REQUEST;
    }
    error
}
async fn get_profile(
    Extension(service): Extension<Arc<Live2dService>>,
    Path(id): Path<String>,
) -> Result<Json<Value>> {
    service
        .run(move |service, cancel| editor::get(&service.local, &id, cancel))
        .await
        .map(Json)
        .map_err(import_error)
}
async fn update(
    service: Arc<Live2dService>,
    id: String,
    input: Value,
    action: &'static str,
) -> Result<Json<Value>> {
    let result = service
        .run(move |service, cancel| {
            let result = editor::edit(&service.local, &id, &input, action, cancel);
            // Invalidation waits for the catalog's filesystem scan lock. Keep it
            // with the real edit completion, even after the HTTP waiter leaves.
            service.catalog.clear();
            service.health.invalidate();
            result
        })
        .await;
    result.map(Json).map_err(import_error)
}
async fn save_profile(
    Extension(service): Extension<Arc<Live2dService>>,
    Path(id): Path<String>,
    Json(input): Json<Value>,
) -> Result<Json<Value>> {
    update(service, id, input, "save").await
}
async fn rollback(
    Extension(service): Extension<Arc<Live2dService>>,
    Path(id): Path<String>,
    Json(input): Json<Value>,
) -> Result<Json<Value>> {
    update(service, id, input, "rollback").await
}
async fn disable(
    Extension(service): Extension<Arc<Live2dService>>,
    Path(id): Path<String>,
    Json(input): Json<Value>,
) -> Result<Json<Value>> {
    update(service, id, input, "disable").await
}
async fn upload(
    Extension(service): Extension<Arc<Live2dService>>,
    form: Multipart,
) -> Result<Response> {
    let cancel = service.shutdown.child_token();
    let _cancel = cancel.clone().drop_guard();
    let upload = import::receive(&service.local, form, &cancel)
        .await
        .map_err(import_error)?;
    let result = service
        .run(move |service, cancel| {
            let result = import::publish(&service.local, upload, cancel);
            service.catalog.clear();
            service.health.invalidate();
            result
        })
        .await;
    Ok((StatusCode::CREATED, Json(result.map_err(import_error)?)).into_response())
}
