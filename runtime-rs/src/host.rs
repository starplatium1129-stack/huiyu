mod activation;
mod portable;

pub(crate) use activation::open_task_workspace;
pub(crate) use huiyu_storage::authority::{OwnedWriteGuard, now_ms};
pub use huiyu_storage::authority::{HostAuthority, Session};

use crate::{
    AppState,
    error::{ApiError, Result},
};
use axum::{
    Json, Router,
    body::Bytes,
    extract::{ConnectInfo, DefaultBodyLimit, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
    routing::post,
};
use huiyu_desktop_protocol::gateway::{self as protocol, DrainReceipt};
use serde_json::{Value, json};
use std::net::SocketAddr;

pub fn router() -> Router<AppState> {
    Router::new()
        .route(protocol::HOST_PATH, post(request))
        .layer(DefaultBodyLimit::max(16 * 1024))
}

async fn request(
    State(state): State<AppState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let mut response = perform(&state, peer, &headers, &body).await.into_response();
    response
        .headers_mut()
        .insert("cache-control", "no-store".parse().unwrap());
    response
}

async fn perform(
    state: &AppState,
    peer: SocketAddr,
    headers: &HeaderMap,
    body: &[u8],
) -> Result<Json<Value>> {
    let input: Value = serde_json::from_slice(body)
        .map_err(|_| ApiError::new(400, "HOST_REQUEST", "Invalid desktop host request"))?;
    let secret = state
        .config
        .desktop_secret
        .as_deref()
        .ok_or_else(|| ApiError::new(401, "HOST_AUTH", "Desktop host is unavailable"))?;
    if !state.host.verify(secret, headers, peer.ip(), body, &input) {
        return Err(ApiError::new(
            401,
            "HOST_AUTH",
            "Desktop host authentication failed",
        ));
    }
    let window = input["windowId"].as_str().unwrap_or("");
    let origin = input["origin"].as_str().unwrap_or("");
    if !["atelier", "companion", "companion-chat"].contains(&window)
        || input["sourceProfileId"].as_str() != state.config.source_profile_id.as_deref()
        || !state.host.origin_registered(&state.config.gateway_origin, origin)
    {
        return Err(ApiError::new(
            403,
            "HOST_WINDOW",
            "Desktop window is not authorized",
        ));
    }
    let action = input["action"].as_str().unwrap_or("");
    if [
        protocol::SHUTDOWN,
        "prepare-candidate",
        "activate",
        "enable-bundled",
        "operation-status",
        "operation-cancel",
        "portable-export",
        "artwork-export",
        "studio-video-save",
        "portable-import",
        "portable-activate",
    ]
    .contains(&action)
        && window != "atelier"
    {
        return Err(ApiError::new(
            403,
            "HOST_ROLE",
            "Desktop operation requires atelier",
        ));
    }
    if action == protocol::SHUTDOWN {
        state.host.jobs.cancel_all();
        if let Some(storage) = state.host.storage() {
            storage.jobs.cancel_all();
        }
        let _closing = state.host.operation.lock().await;
        // Stop streamed chat/audio before waiting for their admitted HTTP bodies.
        // Storage remains open until accepted writes finish.
        state.shutdown.cancel();
        if let Some(tasks) = &state.tasks {
            tasks.close().await;
        }
        state.host.drain().await;
        if let Some(storage) = state.host.storage() {
            storage.close().await?;
        }
        return Ok(Json(json!(DrainReceipt { closed: true })));
    }
    state.host.check_running()?;
    let principal = format!(
        "desktop:{}",
        state.config.source_profile_id.as_deref().unwrap_or("")
    );
    if matches!(
        action,
        "portable-export" | "portable-import" | "portable-activate" | "artwork-export" | "studio-video-save"
    ) {
        return Ok(Json(portable::handle(state, &input, &principal).await?));
    }
    if matches!(action, "operation-status" | "operation-cancel") {
        let id = input["operationId"]
            .as_str()
            .ok_or_else(|| ApiError::invalid("Missing host operation identity"))?;
        return Ok(Json(
            json!({"job":state.host.jobs.status(&principal,id,action=="operation-cancel")?}),
        ));
    }
    if matches!(action, "activate" | "enable-bundled") {
        let migration_id = if action == "activate" {
            input["migrationId"].as_str().map(str::to_owned)
        } else {
            state
                .host
                .active()
                .and_then(|active| active["migrationId"].as_str().map(str::to_owned))
        }
        .ok_or_else(|| ApiError::invalid("Missing verified migration identity"))?;
        let bundled = action == "enable-bundled" || input["bundledUi"] == true;
        let command = json!({"kind":"activate","operationId":format!("activation:{migration_id}:{bundled}"),"migrationId":migration_id,"bundledUi":bundled});
        let owned = state.clone();
        let snapshot = state.host.jobs.start(
            &principal,
            command,
            state.shutdown.clone(),
            move |job| async move {
                let _operation = owned.host.operation.try_lock().map_err(|_| {
                    ApiError::new(
                        409,
                        "WORKSPACE_BUSY",
                        "Another host operation is in progress",
                    )
                })?;
                let _maintenance = owned.host.maintenance()?;
                tokio::time::timeout(
                    std::time::Duration::from_secs(30),
                    owned.host.wait_for_writes(),
                )
                .await
                .map_err(|_| {
                    ApiError::new(
                        504,
                        "WORKSPACE_TIMEOUT",
                        "Waiting for workspace writes timed out",
                    )
                })?;
                job.check()?;
                activation::activate(&owned, &migration_id, bundled, job).await?;
                Ok(Value::Null)
            },
        )?;
        return Ok(Json(json!({"job":snapshot})));
    }
    if action == "catalog-projection-slice" {
        let name = input["name"]
            .as_str()
            .filter(|value| !value.is_empty() && value.len() <= 64)
            .ok_or_else(|| ApiError::invalid("Missing catalog projection name"))?
            .to_owned();
        let config = state.config.clone();
        let projections = state.catalog_projections.clone();
        let slice = tokio::task::spawn_blocking(move || {
            if !config.runtime_root.join("content/catalog.sqlite").is_file()
                && !config
                    .runtime_root
                    .join("content/catalog.identity.json")
                    .is_file()
                && !huiyu_core::config::has_catalog_snapshot(
                    &config.content_root().join("data/catalog"),
                )
            {
                return Ok(None);
            }
            projections.snapshot_slice(crate::catalog::Options::from_config(&config), &name)
        })
        .await
        .map_err(|_| ApiError::new(503, "CATALOG_UNAVAILABLE", "内容读取失败"))??;
        return Ok(Json(match slice {
            Some(slice) => json!({
                "eligible": true,
                "fileName": slice.file_name,
                "stampHex": slice.stamp_hex,
                "etag": slice.etag,
                "archiveLen": slice.archive_len,
                "payloadOffset": slice.payload_offset,
                "payloadLen": slice.payload_len,
            }),
            None => json!({ "eligible": false }),
        }));
    }
    if action == "prepare-candidate" {
        let _operation = state.host.operation.try_lock().map_err(|_| {
            ApiError::new(
                409,
                "WORKSPACE_BUSY",
                "Another host operation is in progress",
            )
        })?;
        let _maintenance = state.host.maintenance()?;
        tokio::time::timeout(
            std::time::Duration::from_secs(30),
            state.host.wait_for_writes(),
        )
        .await
        .map_err(|_| {
            ApiError::new(
                504,
                "WORKSPACE_TIMEOUT",
                "Waiting for workspace writes timed out",
            )
        })?;
        activation::prepare(state, &input["candidate"], origin).await?;
    } else if action != "session" {
        return Err(ApiError::new(
            400,
            "HOST_REQUEST",
            "Unknown desktop host action",
        ));
    }
    let Some(storage) = state.host.storage() else {
        return Ok(Json(json!({"workspace": null})));
    };
    let session = state.host.issue(
        storage.workspace_id(),
        storage.runtime_epoch(),
        &format!(
            "desktop:{}",
            state.config.source_profile_id.as_deref().unwrap_or("")
        ),
        origin,
        window == "atelier",
    )?;
    let active = state.host.active();
    let pointer = active.as_ref();
    let mut workspace = serde_json::to_value(&session).expect("Session is serializable");
    workspace["activeMigrationId"] = pointer
        .and_then(|p| p.get("migrationId"))
        .cloned()
        .unwrap_or(Value::Null);
    workspace["domains"] = pointer
        .and_then(|p| p.get("domains"))
        .cloned()
        .unwrap_or(json!([]));
    workspace["generation"] = pointer
        .and_then(|p| p.get("generation"))
        .cloned()
        .unwrap_or(json!(0));
    workspace["bundledUi"] = pointer
        .and_then(|p| p.get("bundledUi"))
        .cloned()
        .unwrap_or(json!(false));
    Ok(Json(json!({"workspace": workspace})))
}
