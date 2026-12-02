use super::super::*;
use super::{COMPLETION_HEADER, COMPLETION_WAIT, guide};
use upload_index::UploadIndex;
use axum::{
    Extension, Router,
    extract::{ConnectInfo, OriginalUri, Path, Query, Request, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::get,
    serve::ListenerExt,
};
use std::{
    collections::HashMap,
    net::SocketAddr,
    sync::atomic::{AtomicBool, Ordering},
};
use tokio::sync::Semaphore;

static LISTENING: AtomicBool = AtomicBool::new(false);

pub(crate) fn listening() -> bool {
    LISTENING.load(Ordering::Acquire)
}

struct Credentials {
    key: String,
    // Built-in tools retain the same task/input owner as an authenticated CLI client.
    owner_token: Option<HeaderValue>,
}

async fn authorize(
    State(auth): State<Arc<Credentials>>,
    mut request: Request,
    next: Next,
) -> Response {
    let supplied = request
        .headers()
        .get("x-token")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    // This interface is for another runtime, not browser cross-origin requests.
    let path = request.uri().path();
    let has_query = request.uri().query().is_some();
    let private = path.starts_with("/api/muse/qq/")
        || path.starts_with("/api/muse/desktop/")
        || path.starts_with("/api/muse/voice/")
        || path.starts_with("/api/muse/video/")
        || path.starts_with("/api/muse/preview/")
        || path.starts_with("/api/muse/memories/")
        || path.starts_with("/api/muse/studio/")
        || path == crate::interrogate::muse::STATUS_PATH
        || path == crate::interrogate::muse::INTERROGATE_PATH
        || path == super::muse::upscale::UPSCALE_PATH
        || path == super::muse::PREVIEW_PATH
        || path == "/api/muse/health"
        || path == "/api/muse/gallery"
        || path.starts_with("/api/muse/gallery/");
    let inbox = request.method() == axum::http::Method::GET
        && matches!(path, "/api/muse/desktop/inbox" | "/api/muse/qq/inbox");
    let allowed = ((inbox || !has_query)
        && (super::relay::qq_route(request.method(), path)
            || super::relay::desktop_chat_route(request.method(), path)
            || super::relay::voice_route(request.method(), path)))
        || super::relay::interrogate_route(request.method(), path, has_query)
        || super::relay::video_direct_route(request.method(), path, has_query)
        || super::relay::ops_direct_route(request.method(), request.uri())
        || [
            "/api/anima/",
            "/api/creative/",
            "/api/qwen/",
            "/api/keyframe/",
            "/api/moss/",
            "/api/manga/",
        ]
        .iter()
        .any(|prefix| path.starts_with(prefix))
        || (request.method() == axum::http::Method::GET
            && path == super::muse::companion::OPTIONS_PATH)
        || (request.method() == axum::http::Method::POST
            && matches!(path, super::muse::upscale::UPSCALE_PATH | super::muse::PREVIEW_PATH)
            && !has_query)
        || matches!(
            path,
            "/api/muse/catalog"
                | "/api/muse/jobs"
                | "/api/muse/queue"
                | "/api/muse/batches"
                | guide::PATH
                | upload_index::PATH
        )
        || path.starts_with("/api/muse/catalog/")
        || path.starts_with("/api/muse/batches/");
    let mut response = if !allowed {
        StatusCode::NOT_FOUND.into_response()
    } else if !crate::remote_content::token_matches(&auth.key, supplied)
        || request.headers().contains_key("origin")
        || request.headers().contains_key("sec-fetch-site")
    {
        StatusCode::UNAUTHORIZED.into_response()
    } else {
        // Apply the same remote owner and admission limits to both transports.
        request.headers_mut().insert(
            "x-forwarded-for",
            axum::http::HeaderValue::from_static("127.0.0.1"),
        );
        if let Some(owner_token) = &auth.owner_token {
            request.headers_mut().insert("x-token", owner_token.clone());
        }
        next.run(request).await
    };
    response.headers_mut().insert(
        "x-huiyu-image-protocol",
        axum::http::HeaderValue::from_static("1"),
    );
    if private {
        let has_no_transform = response
            .headers()
            .get(header::CACHE_CONTROL)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v.contains("no-transform"));
        response.headers_mut().insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static(if has_no_transform {
                "private, no-store, no-transform"
            } else {
                "private, no-store"
            }),
        );
    }
    if response.status().is_success() {
        response
            .headers_mut()
            .insert(COMPLETION_HEADER, HeaderValue::from_static("1"));
        response
            .headers_mut()
            .append(header::LINK, HeaderValue::from_static(guide::LINK));
    }
    response
}

async fn completion(
    State(state): State<crate::AppState>,
    Extension(slots): Extension<Arc<Semaphore>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    OriginalUri(uri): OriginalUri,
    Path((_, key)): Path<(String, String)>,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
) -> Result<Response> {
    state.host.check_running()?;
    let status = if let Ok(_slot) = slots.try_acquire() {
        let images = state.images.as_ref().ok_or_else(closed)?;
        let owner = generation::request_owner(&headers, peer, &query);
        if let Some((receipt, ready)) = images
            .wait_request_completion(
                &key,
                &owner,
                http::family(&uri),
                COMPLETION_WAIT,
                query.get("assignment").is_some_and(|value| value == "1"),
            )
            .await?
        {
            let status = if ready {
                StatusCode::NO_CONTENT
            } else {
                StatusCode::ACCEPTED
            };
            if query.get("receipt").is_some_and(|value| value == "1")
                && (ready || query.get("progress").is_some_and(|value| value == "1"))
            {
                let mut value = images.receipt_value(receipt).await?;
                value["found"] = json!(true);
                return Ok(http::response(
                    Ok(value),
                    if ready { StatusCode::OK } else { status },
                ));
            }
            status
        } else {
            StatusCode::ACCEPTED
        }
    } else {
        StatusCode::ACCEPTED
    };
    Ok((status, [(header::CACHE_CONTROL, "no-store")]).into_response())
}

pub(in crate::images) struct MuseRoutes {
    shared: Router<crate::AppState>,
    pub(super) internal: Router,
    pub(super) token: HeaderValue,
}

pub(super) fn routes(state: &crate::AppState) -> Result<Arc<MuseRoutes>> {
    let images = state.images.as_ref().ok_or_else(closed)?;
    let mut cache = images.in_process_router.lock().unwrap();
    if images.shutdown.is_cancelled() {
        return Err(closed());
    }
    if let Some(routes) = cache.as_ref() {
        return Ok(routes.clone());
    }
    let mut secret = [0; 32];
    aws_lc_rs::rand::fill(&mut secret)
        .map_err(|_| ApiError::new(503, "DRAWING_CLI_UNAVAILABLE", "无法创建本机绘图凭据"))?;
    let key = hex::encode(secret);
    let mut token = HeaderValue::from_str(&key).expect("hexadecimal token");
    token.set_sensitive(true);
    let settings = images.backend.native_settings()?;
    let owner_key = if settings.remote_key.len() == 64
        && settings.remote_key.bytes().all(|b| b.is_ascii_hexdigit())
    {
        settings.remote_key.as_str()
    } else {
        generation::remote_images::LOCAL_OWNER_KEY
    };
    let mut owner = HeaderValue::from_str(owner_key).expect("ASCII owner token");
    owner.set_sensitive(true);
    let owner_token = Some(owner);
    // muse::router starts the batch dispatcher. Build it exactly once so both
    // transports share its admission lock, rate limits, wakeups and upload index.
    let shared = super::super::router(images.clone())
        .merge(upload_index::router())
        .layer(Extension(Arc::new(UploadIndex::new(inputs::root(
            &images.config,
            true,
        )))))
        .layer(Extension(guide::Guide))
        .merge(super::muse::router(images.clone(), state.host.clone()))
        .merge(crate::interrogate::muse::router())
        .merge(crate::video::muse::router())
        .merge(super::ops::router())
        .merge(crate::companion_channels::muse_qq_router())
        .merge(crate::voice::muse::router())
        .route(guide::PATH, get(guide::read))
        .merge(
            Router::new()
                .route("/api/{family}/requests/{key}/completion", get(completion))
                .layer(Extension(Arc::new(Semaphore::new(16)))),
        );
    let internal = protected(state, shared.clone(), Credentials { key, owner_token });
    let routes = Arc::new(MuseRoutes {
        shared,
        internal,
        token,
    });
    *cache = Some(routes.clone());
    Ok(routes)
}

fn protected(
    state: &crate::AppState,
    mut app: Router<crate::AppState>,
    auth: Credentials,
) -> Router {
    if let Some(maintenance) = &state.maintenance {
        app = app.layer(middleware::from_fn_with_state(
            (maintenance.clone(), state.shutdown.clone()),
            crate::maintenance::read_barrier,
        ));
    }
    app.layer(middleware::from_fn_with_state(state.clone(), crate::admission::track))
        .layer(middleware::from_fn_with_state(Arc::new(auth), authorize))
        .layer(tower_http::timeout::RequestBodyTimeoutLayer::new(
            std::time::Duration::from_secs(30),
        ))
        .with_state(state.clone())
}

pub(crate) async fn start(state: crate::AppState) -> Option<tokio::task::JoinHandle<()>> {
    let images = state.images.as_ref()?;
    let settings = images.backend.native_settings().ok()?;
    if !settings.remote_serve || settings.engine != "native" {
        return None;
    }
    let listener =
        match tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, settings.remote_port))
            .await
        {
            Ok(listener) => listener,
            Err(error) => {
                eprintln!("远程绘图端口 {} 无法监听：{error}", settings.remote_port);
                return None;
            }
        };
    let archive = images.backend.remote_store().cloned();
    let routes = routes(&state).ok()?;
    let (desktop_chat, desktop_guard) =
        crate::chat::muse::routes(&state, crate::chat::muse::Transport::Relay, &state.shutdown);
    let app = protected(
        &state,
        routes.shared.clone().merge(desktop_chat),
        Credentials {
            key: settings.remote_key.clone(),
            owner_token: None,
        },
    )
    .route("/", get(guide::read));
    LISTENING.store(true, Ordering::Release);
    let listener = listener.tap_io(|stream| {
        if let Err(error) = stream.set_nodelay(true) {
            eprintln!("Remote image TCP_NODELAY: {error}");
        }
    });
    Some(tokio::spawn(async move {
        let _desktop_guard = desktop_guard;
        let cancel = state.shutdown.clone();
        let relay_cancel = cancel.child_token();
        let relay = tokio::spawn(super::relay::run(
            state.config.runtime_root.clone(),
            settings.remote_port,
            settings.remote_key,
            archive,
            relay_cancel.clone(),
        ));
        let result = axum::serve(
            listener,
            app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
        )
        .with_graceful_shutdown(async move { cancel.cancelled().await })
        .await;
        relay_cancel.cancel();
        let _ = relay.await;
        LISTENING.store(false, Ordering::Release);
        if let Err(error) = result {
            eprintln!("远程绘图服务已停止：{error}");
        }
    }))
}

pub(super) mod upload_index {
    use super::super::super::*;
    use crate::file_identity::Version;
    use axum::{
        Extension, Json, Router,
        body::Bytes,
        extract::{ConnectInfo, DefaultBodyLimit, State},
        http::{HeaderMap, StatusCode},
        response::Response,
        routing::post,
    };
    use sha2::{Digest, Sha256};
    use std::{
        collections::{HashMap, VecDeque},
        fs::File,
        net::SocketAddr,
        path::Path,
        sync::Mutex,
    };

    pub(in super::super) const PATH: &str = "/api/muse/inputs/lookup";

    #[derive(Clone)]
    struct Entry {
        owner: String,
        digest: String,
        name: String,
        version: Version,
    }

    pub(in crate::images) struct UploadIndex {
        root: PathBuf,
        entries: Mutex<VecDeque<Entry>>,
        limit: generation::RateLimit,
    }

    fn version(path: &Path) -> Option<Version> {
        if !path.symlink_metadata().ok()?.file_type().is_file() {
            return None;
        }
        Version::of(&File::open(path).ok()?).ok()
    }

    impl UploadIndex {
        pub(super) fn new(root: PathBuf) -> Self {
            Self {
                root,
                entries: Mutex::default(),
                limit: generation::RateLimit::with("素材复用查询", 30, 500),
            }
        }

        pub(in crate::images) fn has_uploads(&self) -> bool {
            !self.entries.lock().unwrap().is_empty()
        }

        pub(in crate::images) async fn remember(
            self: Arc<Self>,
            owner: String,
            name: String,
            bytes: Bytes,
            cancel: CancellationToken,
        ) {
            // Register only bytes accepted by the normal upload/ownership path.
            // The caller retains its upload permit until this worker releases the body.
            let _ = tokio::task::spawn_blocking(move || {
                let mut hash = Sha256::new();
                for chunk in bytes.chunks(1024 * 1024) {
                    if cancel.is_cancelled() {
                        return;
                    }
                    hash.update(chunk);
                }
                let Some(version) = version(&self.root.join(&name)) else {
                    return;
                };
                let digest = hex::encode(hash.finalize());
                let mut entries = self.entries.lock().unwrap();
                entries.retain(|e| e.owner != owner || e.digest != digest);
                if entries.len() >= 256 {
                    entries.pop_front();
                }
                entries.push_back(Entry {
                    owner,
                    digest,
                    name,
                    version,
                });
            })
            .await;
        }

        fn lookup(&self, owner: &str, hashes: &[String]) -> HashMap<String, String> {
            let candidates: Vec<_> = self
                .entries
                .lock()
                .unwrap()
                .iter()
                .filter(|e| e.owner == owner && hashes.contains(&e.digest))
                .cloned()
                .collect();
            candidates
                .into_iter()
                .filter(|e| version(&self.root.join(&e.name)).as_ref() == Some(&e.version))
                .map(|e| (e.digest, e.name))
                .collect()
        }
    }

    pub(super) fn router() -> Router<crate::AppState> {
        Router::new().route(PATH, post(lookup).layer(DefaultBodyLimit::max(2048)))
    }

    async fn lookup(
        State(state): State<crate::AppState>,
        Extension(index): Extension<Arc<UploadIndex>>,
        ConnectInfo(peer): ConnectInfo<SocketAddr>,
        headers: HeaderMap,
        Json(hashes): Json<Vec<String>>,
    ) -> Response {
        if let Some(response) = index.limit.check(false) {
            return response;
        }
        http::response(
            async {
                state.host.check_running()?;
                if hashes.len() > 16
                    || hashes
                        .iter()
                        .any(|h| h.len() != 64 || !h.bytes().all(|b| b.is_ascii_hexdigit()))
                {
                    return Err(ApiError::invalid("每次最多查询 16 个 SHA-256 素材摘要"));
                }
                let owner = generation::request_owner(&headers, peer, &HashMap::new());
                let found = tokio::task::spawn_blocking(move || index.lookup(&owner, &hashes))
                    .await
                    .map_err(|_| closed())?;
                Ok(json!({"inputs":found}))
            }
            .await,
            StatusCode::OK,
        )
    }
}
