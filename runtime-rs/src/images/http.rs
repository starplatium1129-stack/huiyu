mod submission;

use super::{ApiError, Output, Result, Service, generation, inputs, remote};
use crate::AppState;
pub(super) use crate::http_media::result::PART_BYTES;
use axum::{
    Extension, Json, Router,
    body::Bytes,
    extract::{ConnectInfo, DefaultBodyLimit, OriginalUri, Path, Query, State},
    http::{HeaderMap, HeaderValue, Method, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, patch, post},
};
use serde_json::{Value, json};
use std::{collections::HashMap, net::SocketAddr, sync::Arc};
use submission::{create, upload_raw};

struct Http {
    service: Arc<Service>,
}
pub(super) fn router(service: Arc<Service>) -> Router<AppState> {
    let mut router = Router::new();
    for family in ["anima", "creative", "qwen", "keyframe", "moss", "manga"] {
        router = router
            .route(&format!("/api/{family}/status"), get(status))
            .route(
                &format!("/api/{family}/images/raw"),
                post(upload_raw).layer(DefaultBodyLimit::max(16 * 1024 * 1024)),
            )
            .route(
                &format!("/api/{family}/jobs"),
                post(create).layer(DefaultBodyLimit::max(64 * 1024)),
            )
            .route(
                &format!("/api/{family}/jobs/{{id}}"),
                get(get_job).delete(cancel),
            )
            .route(
                &format!("/api/{family}/jobs/{{id}}/events"),
                get(job_events),
            )
            .route(
                &format!("/api/{family}/requests/{{key}}"),
                get(request_status).delete(cancel_request),
            )
            .route(&format!("/api/{family}/jobs/{{id}}/result"), get(result));
    }
    router
        .route("/api/manga/jobs/{id}/lineart", get(result))
        .route("/api/anima/prewarm", post(prewarm).layer(DefaultBodyLimit::max(32 * 1024)))
        .route("/api/moss/prewarm", post(prewarm).layer(DefaultBodyLimit::max(32 * 1024)))
        .route("/api/moss/release-voice", post(release_voice))
        .route("/api/anima/custom-assets", get(custom_assets))
        .route("/api/anima/custom-models", post(create_custom_model))
        .route(
            "/api/anima/custom-models/{id}",
            patch(patch_custom_model).delete(delete_custom_model),
        )
        .route("/api/anima/custom-loras", post(create_custom_lora))
        .route(
            "/api/anima/custom-loras/{id}",
            patch(patch_custom_lora).delete(delete_custom_lora),
        )
        .layer(Extension(Arc::new(Http { service })))
        .layer(axum::middleware::from_fn_with_state(
            Arc::new(generation::RateLimit::new("Anima 出图")),
            generation::limit_request,
        ))
}

use huiyu_contracts::media::ImagePrewarmRequest;

async fn prewarm(
    State(state): State<AppState>, Extension(http): Extension<Arc<Http>>, ConnectInfo(peer): ConnectInfo<SocketAddr>,
    OriginalUri(uri): OriginalUri, headers: HeaderMap, Json(request): Json<ImagePrewarmRequest>,
) -> Response {
    let outcome = async {
        state.host.check_running()?;
        if !crate::security::is_direct_local(&headers, peer.ip()) {
            return Err(ApiError::new(403, "LOCAL_ONLY", "模型预热仅供本机工作台使用"));
        }
        let service = &http.service;
        if !service.is_local_native() || !generation::native::adapters::is_sd_cpp_id(&request.model_id) {
            return Ok(json!({"state":"unsupported"}));
        }
        let prompt = request
            .prompt
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.len() <= 12_000)
            .unwrap_or("simple shapes");
        let mut raw = json!({"modelId":request.model_id,"width":request.width,"height":request.height,"prompt":prompt});
        if let Some(neg) = request
            .negative_prompt
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.len() <= 8_000)
        {
            raw["negative"] = json!(neg);
        }
        if let Some(cfg) = request.cfg.filter(|v| v.is_finite() && (0.0..=20.0).contains(v)) {
            raw["cfg"] = json!(cfg);
        }
        if let Some(id) = request.lora_id {
            raw["loraId"] = json!(id);
            if let Some(strength) = request.lora_strength { raw["loraStrength"] = json!(strength); }
        }
        let input = super::native_adapters::validate(&raw, family(&uri))?;
        let settings = service.backend.native_settings()?;
        let plan = super::native_adapters::plan(&settings, input, None).await?;
        use generation::native::PrewarmIntent;
        let intent = match (request.live_preview, request.model_switch, request.recipe_warm) {
            (false, false, false) => PrewarmIntent::Background,
            (false, false, true) => PrewarmIntent::RecipeConditioning,
            (true, false, false) => PrewarmIntent::LivePreview,
            (false, true, false) => PrewarmIntent::ModelSwitch,
            _ => return Err(ApiError::invalid("模型预热用途冲突")),
        };
        service
            .backend
            .prewarm_sd_cpp(plan, intent, request.session_id)
            .await
    }.await;
    response(outcome, StatusCode::OK)
}
pub(super) fn family(uri: &axum::http::Uri) -> &'static str {
    if uri.path().starts_with("/api/anima/") {
        "anima"
    } else if uri.path().starts_with("/api/qwen/") {
        "qwen-image"
    } else if uri.path().starts_with("/api/keyframe/") {
        "keyframe"
    } else if uri.path().starts_with("/api/moss/") {
        "moss-image"
    } else if uri.path().starts_with("/api/manga/") {
        "manga-screen"
    } else {
        "krea2"
    }
}
pub(super) fn response(result: Result<Value>, status: StatusCode) -> Response {
    crate::http_reply::no_store(result.map(|mut value| {
        value["ok"] = json!(true);
        value
    }), status)
}

fn job_response(result: Result<Value>, status: StatusCode, guest: bool) -> Response {
    if !guest {
        return response(result, status);
    }
    response(
        result.map(|mut value| {
            if let Some(job) = value["job"].as_object_mut() {
                job.retain(|key, _| {
                    matches!(
                        key.as_str(),
                        "id" | "status"
                            | "resultAvailable"
                            | "resultUrl"
                            | "resultBytes"
                            | "seed"
                            | "progress"
                            | "upstreamSettled"
                            | "unknown"
                    )
                });
                if job.get("status").is_some_and(|status| status == "failed") {
                    job.insert(
                        "error".into(),
                        json!("房主的出图服务未能完成，请让房主检查出图状态。"),
                    );
                }
            }
            if let Some(rejected) = value.get_mut("rejected")
                && rejected["code"] != "IMAGE_REQUEST_CANCELLED"
            {
                rejected["message"] = json!("房主的出图服务暂未接收请求，请稍后重试。");
            }
            value
        }),
        status,
    )
}
async fn status(
    State(state): State<AppState>,
    Extension(http): Extension<Arc<Http>>,
    guide: Option<Extension<remote::Guide>>,
    reuse: Option<Extension<Arc<remote::UploadIndex>>>,
    guest: Option<Extension<crate::guest_share::Guest>>,
    OriginalUri(uri): OriginalUri,
) -> Response {
    response(
        async {
            state.host.check_running()?;
            if guest.is_some() && http.service.is_remote() {
                return Ok(json!({"ready":false,"modelAvailable":false}));
            }
            let family = family(&uri);
            let mut status = http.service.get_status(family).await?;
            if guest.is_none() && family == "anima" {
                if let Some(control) = &state.control {
                    let (models, loras) = control.custom_asset_status()?;
                    append_custom_status(&mut status["models"], models);
                    append_custom_status(&mut status["loras"], loras);
                }
            }
            if guest.is_some() {
                let available = status["models"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .any(|model| model["id"] == remote::muse::ANIMA && model["available"] == true);
                return Ok(json!({"modelAvailable":available,
                    "ready":available && (status["online"] == true || status["managedStartAvailable"] == true)}));
            }
            if guide.is_some() {
                status["museGuide"] = remote::Guide::document().clone();
            }
            if let Some(Extension(index)) = reuse {
                status["inputReuse"] = json!(index.has_uploads());
            }
            if family == "moss-image" && http.service.is_local_native() {
                status["mossRuntime"] = moss_runtime_for(&state, &http.service);
            }
            Ok(status)
        }
        .await,
        StatusCode::OK,
    )
}

fn append_custom_status(target: &mut Value, entries: Vec<Value>) {
    if !target.is_array() {
        *target = Value::Array(Vec::new());
    }
    let Some(list) = target.as_array_mut() else { return; };
    for entry in entries {
        let id = entry["id"].as_str();
        if id.is_some() && list.iter().any(|existing| existing["id"].as_str() == id) {
            continue;
        }
        list.push(entry);
    }
}

fn custom_control(
    state: &AppState,
    headers: &HeaderMap,
    peer: SocketAddr,
) -> Result<Arc<crate::control::ControlService>> {
    state.host.check_running()?;
    if !crate::security::is_direct_local(headers, peer.ip()) {
        return Err(ApiError::new(403, "LOCAL_ONLY", "自定义 Anima 资产仅供本机工作台使用"));
    }
    state
        .control
        .clone()
        .ok_or_else(|| ApiError::new(503, "CONTROL_UNAVAILABLE", "控制服务尚未就绪"))
}

async fn custom_assets(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        let control = custom_control(&state, &headers, peer)?;
        control.custom_asset_snapshot()
    }
    .await;
    response(result, StatusCode::OK)
}

async fn create_custom_model(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let result = async {
        let control = custom_control(&state, &headers, peer)?;
        control.register_custom_model(body).await
    }
    .await;
    response(result, StatusCode::CREATED)
}

async fn patch_custom_model(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let result = async {
        let control = custom_control(&state, &headers, peer)?;
        control.patch_custom_model(id, body).await
    }
    .await;
    response(result, StatusCode::OK)
}

async fn delete_custom_model(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
    body: Option<Json<Value>>,
) -> Response {
    let result = async {
        let control = custom_control(&state, &headers, peer)?;
        let lease = body
            .and_then(|Json(value)| value.get("lease").and_then(Value::as_str).map(str::to_owned))
            .or_else(|| query.get("lease").cloned());
        control.delete_custom_model(id, lease).await
    }
    .await;
    response(result, StatusCode::OK)
}

async fn create_custom_lora(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    let result = async {
        let control = custom_control(&state, &headers, peer)?;
        control.register_custom_lora(body).await
    }
    .await;
    response(result, StatusCode::CREATED)
}

async fn patch_custom_lora(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Response {
    let result = async {
        let control = custom_control(&state, &headers, peer)?;
        control.patch_custom_lora(id, body).await
    }
    .await;
    response(result, StatusCode::OK)
}

async fn delete_custom_lora(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
    body: Option<Json<Value>>,
) -> Response {
    let result = async {
        let control = custom_control(&state, &headers, peer)?;
        let lease = body
            .and_then(|Json(value)| value.get("lease").and_then(Value::as_str).map(str::to_owned))
            .or_else(|| query.get("lease").cloned());
        control.delete_custom_lora(id, lease).await
    }
    .await;
    response(result, StatusCode::OK)
}

fn moss_runtime_for(state: &AppState, service: &Service) -> Value {
    let policy = service
        .backend
        .native_settings()
        .map(|s| s.adapter_memory_policy)
        .unwrap_or_else(|_| "offload".into());
    let voice_active = state
        .voice
        .as_ref()
        .is_some_and(|v| v.native_ready() || v.voxcpm_ready());
    let usage = service.backend.native_engine().moss_vram_usage();
    generation::native::sd_cpp::moss_runtime_snapshot_with_usage(&policy, voice_active, usage)
}

async fn release_voice(
    State(state): State<AppState>,
    Extension(http): Extension<Arc<Http>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Response {
    response(
        async {
            state.host.check_running()?;
            if !crate::security::is_direct_local(&headers, peer.ip()) {
                return Err(ApiError::new(403, "LOCAL_ONLY", "释放语音显存仅供本机工作台使用"));
            }
            if let Some(control) = &state.control {
                control.retire_voice_for_drawing_oom().await?;
            }
            Ok(json!({
                "ok": true,
                "mossRuntime": moss_runtime_for(&state, &http.service),
            }))
        }
        .await,
        StatusCode::OK,
    )
}
async fn get_job(
    State(state): State<AppState>,
    Extension(http): Extension<Arc<Http>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    OriginalUri(uri): OriginalUri,
    Path(id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
    guest: Option<Extension<crate::guest_share::Guest>>,
) -> Response {
    if let Some(version) = query.get("previewFrame") {
        if guest.is_some() { return generation::preview_response(None); }
        if let Err(err) = state.host.check_running() { return err.into_response(); }
        let owner = generation::request_owner(&headers, peer, &query);
        let prefer_rgba = query.get("previewFormat").is_some_and(|v| v == "rgba8")
            || headers
                .get(axum::http::header::ACCEPT)
                .and_then(|v| v.to_str().ok())
                .is_some_and(|v| v.contains("application/vnd.huiyu.rgba8"));
        let mut frame = None;
        if let Ok(Some(sub)) = http.service.subscribe_job(&id, &owner, family(&uri)).await {
            let _ = sub
                .snapshot(generation::PreviewMode::Frame {
                    version,
                    prefer_rgba,
                    out: &mut frame,
                })
                .await;
        }
        return generation::preview_response(frame);
    }
    job_response(
        async {
            state.host.check_running()?;
            let mut value = json!({"job":null});
            value["job"] = http
                .service
                .poll_job(
                    &id,
                    &generation::request_owner(&headers, peer, &query),
                    family(&uri),
                    guest.is_none() && query.get("binary").is_some_and(|value| value == "1"),
                )
                .await?;
            Ok(value)
        }
        .await,
        StatusCode::OK,
        guest.is_some(),
    )
}
async fn job_events(
    State(state): State<AppState>,
    Extension(http): Extension<Arc<Http>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    OriginalUri(uri): OriginalUri,
    Path(id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
    guest: Option<Extension<crate::guest_share::Guest>>,
) -> Response {
    if let Err(err) = state.host.check_running() {
        return err.into_response();
    }
    let owner = generation::request_owner(&headers, peer, &query);
    let fam = family(&uri);
    let is_guest = guest.is_some();
    let sub = match http.service.subscribe_job(&id, &owner, fam).await {
        Ok(Some(sub)) => sub,
        Ok(None) => {
            return ApiError::new(501, "SSE_UNSUPPORTED", "当前远端模式暂不支持实时事件推送")
                .into_response();
        }
        Err(err) => return err.into_response(),
    };
    let binary = query.get("binary").is_some_and(|v| v == "1");
    let delta = !is_guest && query.get("preview").is_some_and(|v| v == "delta");
    let cursor = generation::PreviewStream::default();
    let stream = futures_util::stream::unfold((sub, true, false, cursor), move |(mut sub, first, done, mut cursor)| async move {
        if done {
            return None;
        }
        if !first && !sub.changed().await {
            return None;
        }
        let Ok(mut job) = sub.snapshot(if binary || is_guest { generation::PreviewMode::Version } else { generation::PreviewMode::Inline }).await else {
            return None;
        };
        let terminal = matches!(
            job.get("status").and_then(Value::as_str),
            Some("succeeded" | "failed" | "cancelled")
        );
        if is_guest {
            if let Some(obj) = job.as_object_mut() {
                obj.retain(|key, _| {
                    matches!(
                        key.as_str(),
                        "id" | "status"
                            | "resultAvailable"
                            | "resultUrl"
                            | "resultBytes"
                            | "seed"
                            | "progress"
                            | "upstreamSettled"
                            | "unknown"
                    )
                });
                if obj.get("status").is_some_and(|s| s == "failed") {
                    obj.insert("error".into(), json!("房主的出图服务未能完成，请让房主检查出图状态。"));
                }
            }
        }
        let mut envelope = json!({ "ok": true, "job": null });
        if delta && cursor.omit_repeat(&mut job) {
            envelope["reusePreview"] = Value::Bool(true);
        }
        envelope["job"] = job;
        let data = serde_json::to_string(&envelope).unwrap_or_else(|_| "{}".into());
        let event = axum::response::sse::Event::default().data(data);
        Some((Ok::<_, std::convert::Infallible>(event), (sub, false, terminal, cursor)))
    });
    let mut resp = axum::response::Sse::new(stream)
        .keep_alive(
            axum::response::sse::KeepAlive::new()
                .interval(std::time::Duration::from_secs(15))
                .event(axum::response::sse::Event::default().event("ping").data("1")),
        )
        .into_response();
    resp.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    resp.headers_mut().insert(
        header::HeaderName::from_static("x-accel-buffering"),
        HeaderValue::from_static("no"),
    );
    resp
}
async fn request_status(
    State(state): State<AppState>,
    Extension(http): Extension<Arc<Http>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    OriginalUri(uri): OriginalUri,
    Path(key): Path<String>,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
    guest: Option<Extension<crate::guest_share::Guest>>,
) -> Response {
    job_response(
        async {
            state.host.check_running()?;
            http.service
                .request_status(
                    &key,
                    &generation::request_owner(&headers, peer, &query),
                    family(&uri),
                )
                .await
        }
        .await,
        StatusCode::OK,
        guest.is_some(),
    )
}
async fn cancel_request(
    State(state): State<AppState>,
    Extension(http): Extension<Arc<Http>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    OriginalUri(uri): OriginalUri,
    Path(key): Path<String>,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
    guest: Option<Extension<crate::guest_share::Guest>>,
) -> Response {
    job_response(
        async {
            state.host.check_running()?;
            http.service
                .cancel_request(
                    &key,
                    &generation::request_owner(&headers, peer, &query),
                    family(&uri),
                )
                .await
        }
        .await,
        StatusCode::ACCEPTED,
        guest.is_some(),
    )
}
async fn cancel(
    State(state): State<AppState>,
    Extension(http): Extension<Arc<Http>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    OriginalUri(uri): OriginalUri,
    Path(id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    let result = async {
        state.host.check_running()?;
        let mut value = json!({"job":null});
        value["job"] = http
            .service
            .cancel(
                &id,
                &generation::request_owner(&headers, peer, &query),
                family(&uri),
            )
            .await?;
        Ok(value)
    }
    .await;
    let status = if result
        .as_ref()
        .is_ok_and(|value| value["job"]["status"] == "cancelling")
    {
        StatusCode::ACCEPTED
    } else {
        StatusCode::OK
    };
    response(result, status)
}

struct SharedBytes(Arc<Vec<u8>>);
impl AsRef<[u8]> for SharedBytes {
    fn as_ref(&self) -> &[u8] {
        self.0.as_slice()
    }
}

async fn serve_result_part(
    source: crate::http_media::Source,
    total: u64,
    digest: &str,
    index: &str,
    count: Option<&String>,
    method: &Method,
) -> Result<Response> {
    use crate::http_media::{Source, result as result_media};
    let (start, size) = result_media::part_bounds(
        total,
        index,
        count,
        "分片从 0 开始，编号超出原图范围",
        "每次可取 1 至 16 片原图",
    )?;
    let bytes = match source {
        Source::Bytes(bytes) => bytes.slice(start as usize..start as usize + size),
        Source::Opened(mut file, cancel) => tokio::select! {
            _ = cancel.cancelled() => return Err(inputs::cancelled()),
            bytes = result_media::read_part(&mut file, start, size) => bytes?,
        },
        Source::Path(_) => return Err(ApiError::new(500, "RESULT_SOURCE_INVALID", "原图尚未打开")),
    };
    Ok(result_media::part_response(method, bytes, start, total, digest))
}

async fn result(
    State(state): State<AppState>,
    Extension(http): Extension<Arc<Http>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    OriginalUri(uri): OriginalUri,
    Path(id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
    method: Method,
) -> Response {
    use crate::http_media::{Source, result as result_media};
    let result = async {
        state.host.check_running()?;
        let owner = generation::request_owner(&headers, peer, &query);
        let family = family(&uri);
        let lineart = uri.path().ends_with("/lineart");
        let output = http.service.result(&id, &owner, family).await?;
        let (output, etag) = if lineart {
            (
                http.service.lineart_result(&id, &owner, output).await?,
                None,
            )
        } else {
            let etag = if http
                .service
                .backend
                .remote_store()
                .is_some_and(|store| store.owner == owner)
            {
                let receipt = http.service.get_delivery(&id, &owner, family).await?;
                if receipt["resultBytes"].as_u64() != Some(output.len()) {
                    return Err(ApiError::new(
                        409,
                        "RESULT_CHANGED",
                        "原图与回执长度不符，请重新查询任务",
                    ));
                }
                let sha = receipt["resultSha256"]
                    .as_str()
                    .filter(|sha| sha.len() == 64 && sha.bytes().all(|b| b.is_ascii_hexdigit()))
                    .ok_or_else(|| {
                        ApiError::new(
                            409,
                            "RESULT_DIGEST_MISSING",
                            "原图暂缺校验值，请重新查询任务",
                        )
                    })?;
                Some(format!("\"{sha}\""))
            } else {
                None
            };
            (output, etag)
        };
        let mime = output.mime().to_string();
        let (source, length) = match output {
            Output::Bytes { bytes, .. } => {
                let length = bytes.len() as u64;
                (Source::Bytes(Bytes::from_owner(SharedBytes(bytes))), length)
            }
            Output::File { path, bytes, .. } => {
                let root =
                    tokio::fs::canonicalize(http.service.config.runtime_root.join("outputs/anima"))
                        .await?;
                let file = tokio::fs::canonicalize(path).await?;
                if !file.starts_with(root) {
                    return Err(ApiError::new(404, "RESULT_NOT_FOUND", "结果不存在"));
                }
                let file = tokio::fs::File::open(file).await?;
                let stat = file.metadata().await?;
                if !stat.is_file() {
                    return Err(ApiError::new(404, "RESULT_NOT_FOUND", "结果不存在"));
                }
                if stat.len() != bytes {
                    return Err(ApiError::new(409, "RESULT_CHANGED", "原图在读取前发生变化"));
                }
                (
                    Source::Opened(file, http.service.shutdown.clone()),
                    stat.len(),
                )
            }
        };
        if let Some(part) = query.get("part") {
            if headers.contains_key(header::RANGE) {
                return Err(ApiError::invalid(
                    "分片请求无需 Range；请单独使用 part 或 Range",
                ));
            }
            let digest = etag
                .as_deref()
                .and_then(|value| value.strip_prefix('"')?.strip_suffix('"'))
                .ok_or_else(|| ApiError::invalid("分片只适用于带 SHA-256 回执的远程成图"))?;
            return serve_result_part(source, length, digest, part, query.get("count"), &method)
                .await;
        }
        result_media::stream(
            &method,
            &headers,
            length,
            &mime,
            etag.as_deref(),
            source,
            http.service.shutdown.clone(),
        )
        .await
    }
    .await;
    match result {
        Ok(response) => response,
        Err(error) => error.into_response(),
    }
}
