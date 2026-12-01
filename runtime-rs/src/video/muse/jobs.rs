use super::super::*;
use super::{
    MuseVideo, PART_BYTES, attach_verified_output, cancel_muse_request, response,
    serve_muse_result, take_request_key, video_service,
};
use crate::AppState;
use axum::{
    Extension, Json,
    extract::{ConnectInfo, Path, Query, State},
    http::{HeaderMap, Method, StatusCode},
    response::Response,
};
use std::{collections::HashMap, net::SocketAddr};

async fn enrich_job(
    muse: &MuseVideo,
    service: &Service,
    owner: &str,
    job: &mut Value,
    cancel: &CancellationToken,
) {
    let Some(id) = job.get("id").and_then(Value::as_str).map(str::to_owned) else {
        return;
    };
    let available = job["resultAvailable"] == true
        || job
            .get("resultUrl")
            .and_then(Value::as_str)
            .is_some_and(|u| !u.is_empty());
    if !available {
        return;
    }
    job["resultUrl"] = json!(format!("/api/muse/video/jobs/{id}/result"));
    job["partBytes"] = json!(PART_BYTES);
    let output = service.result(&id, owner).await;
    attach_verified_output(muse, service, job, "result", output, cancel).await;
}

pub(super) async fn create_job(
    State(state): State<AppState>,
    Extension(muse): Extension<Arc<MuseVideo>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
    Json(mut body): Json<Value>,
) -> Response {
    if let Some(limited) = muse.job_limit.check(false) {
        return limited;
    }
    response(
        async {
            state.host.check_running()?;
            let service = video_service(&state)?;
            let key = take_request_key(&mut body, "视频请求必须携带请求编号 requestKey")?;
            let owner = generation::request_owner(&headers, peer, &query);
            let mut value = service
                .accept_request(requests::RequestInput::Job(body), key, owner.clone(), false)
                .await?;
            if let Some(job) = value.get_mut("job") {
                enrich_job(&muse, service, &owner, job, &state.shutdown).await;
            }
            Ok(value)
        }
        .await,
        StatusCode::ACCEPTED,
    )
}

pub(super) async fn get_job(
    State(state): State<AppState>,
    Extension(muse): Extension<Arc<MuseVideo>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    if let Some(limited) = muse.query_limit.check(false) {
        return limited;
    }
    response(
        async {
            state.host.check_running()?;
            let service = video_service(&state)?;
            let owner = generation::request_owner(&headers, peer, &query);
            let mut job = service.get_job(&id, &owner).await?;
            enrich_job(&muse, service, &owner, &mut job, &state.shutdown).await;
            Ok(json!({"job": job}))
        }
        .await,
        StatusCode::OK,
    )
}

pub(super) async fn cancel_job(
    State(state): State<AppState>,
    Extension(muse): Extension<Arc<MuseVideo>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    response(
        async {
            state.host.check_running()?;
            let service = video_service(&state)?;
            let owner = generation::request_owner(&headers, peer, &query);
            let mut job = service.cancel(&id, &owner).await?;
            enrich_job(&muse, service, &owner, &mut job, &state.shutdown).await;
            Ok(json!({"job": job}))
        }
        .await,
        StatusCode::OK,
    )
}

pub(super) async fn job_request_status(
    State(state): State<AppState>,
    Extension(muse): Extension<Arc<MuseVideo>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(key): Path<String>,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    if let Some(limited) = muse.query_limit.check(false) {
        return limited;
    }
    response(
        async {
            state.host.check_running()?;
            let service = video_service(&state)?;
            let owner = generation::request_owner(&headers, peer, &query);
            let mut value = service.request_status(&key, &owner, requests::JOB).await?;
            if let Some(job) = value.get_mut("job") {
                enrich_job(&muse, service, &owner, job, &state.shutdown).await;
            }
            Ok(value)
        }
        .await,
        StatusCode::OK,
    )
}

pub(super) async fn cancel_job_request(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(key): Path<String>,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
) -> Response {
    cancel_muse_request(state, peer, query, headers, key, requests::JOB).await
}

pub(super) async fn job_result(
    State(state): State<AppState>,
    Extension(muse): Extension<Arc<MuseVideo>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
    headers: HeaderMap,
    method: Method,
) -> Response {
    serve_muse_result(state, muse, peer, query, headers, method, id, false).await
}
