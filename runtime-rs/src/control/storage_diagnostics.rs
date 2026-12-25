mod bundle;

use super::*;
use crate::{
    AppState,
    host::Session,
    storage::{
        Storage,
        disk_diagnostics::{Conversion, DiskSources, PinnedCandidate, PinnedDuplicateGroup},
    },
};
use axum::{
    Json,
    body::Body,
    http::{HeaderValue, Method, header},
    response::{IntoResponse, Response},
};
use serde::Deserialize;
use std::sync::LazyLock;

struct Plan {
    key: String,
    workspace: String,
    epoch: String,
    principal: String,
    expires: Instant,
    rows: Rows,
}
enum Rows {
    Cleanup(Vec<PinnedCandidate>),
    Convert(Vec<Conversion>),
    Duplicates(Vec<PinnedDuplicateGroup>),
}
static PLANS: LazyLock<Mutex<Vec<Plan>>> = LazyLock::new(|| Mutex::new(Vec::new()));
static SCANS: LazyLock<tokio::sync::Semaphore> = LazyLock::new(|| tokio::sync::Semaphore::new(2));

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Cleanup {
    #[serde(default = "dry_run")]
    dry_run: bool,
    plan_id: Option<String>,
    days: Option<u64>,
    confirmation: Option<String>,
    #[serde(default)]
    selected: Vec<String>,
}

fn dry_run() -> bool {
    true
}

fn plan_missing() -> ApiError {
    ApiError::new(409, "DISK_PLAN_EXPIRED", "清理预览已失效，请重新扫描")
}

pub(crate) async fn perform(
    state: &AppState,
    storage: &Storage,
    session: &Session,
    method: &Method,
    action: &str,
    body: &[u8],
) -> Result<Response> {
    let output = match (method, action) {
        (&Method::GET, "overview") => {
            let _permit = SCANS
                .try_acquire()
                .map_err(|_| ApiError::new(409, "DISK_SCAN_BUSY", "存储扫描正在运行"))?;
            Json(serde_json::to_value(
                storage
                    .disk_overview_for(DiskSources {
                        models: Some(state.config.ai_workspace_root.clone()),
                        runtime: Some(state.config.runtime_root.clone()),
                    })
                    .await?,
            )?)
            .into_response()
        }
        (&Method::GET, "duplicates") => {
            let _permit = SCANS
                .try_acquire()
                .map_err(|_| ApiError::new(409, "DISK_SCAN_BUSY", "存储扫描正在运行"))?;
            let (rows, partial) = storage
                .disk_duplicates_for(Some(state.config.ai_workspace_root.clone()))
                .await?;
            Json(json!({ "groups":rows,"partial":partial,"readOnly":false })).into_response()
        }
        (&Method::POST, "duplicates") if body.len() <= 64 * 1024 => {
            let input: Cleanup = serde_json::from_slice(body)?;
            if input.dry_run {
                if input.plan_id.is_some()
                    || !input.selected.is_empty()
                    || input.confirmation.is_some()
                    || input.days.is_some()
                {
                    return Err(ApiError::invalid("预览请求不能包含执行参数"));
                }
                let _permit = SCANS
                    .try_acquire()
                    .map_err(|_| ApiError::new(409, "DISK_SCAN_BUSY", "存储扫描正在运行"))?;
                let (groups, partial) = storage
                    .disk_duplicates_preview_for(Some(state.config.ai_workspace_root.clone()))
                    .await?;
                let view = groups
                    .iter()
                    .map(|g| serde_json::to_value(&g.public).expect("duplicate group serializes"))
                    .collect::<Vec<_>>();
                let plan_id = uuid::Uuid::new_v4().to_string();
                if !groups.is_empty() {
                    let mut plans = PLANS.lock().map_err(|_| plan_missing())?;
                    plans.retain(|plan| {
                        plan.expires > Instant::now()
                            && (plan.principal != session.principal_id
                                || plan.epoch != session.runtime_epoch)
                    });
                    if plans.len() >= 8 {
                        plans.remove(0);
                    }
                    plans.push(Plan {
                        key: plan_id.clone(),
                        workspace: session.workspace_id.clone(),
                        epoch: session.runtime_epoch.clone(),
                        principal: session.principal_id.clone(),
                        expires: Instant::now() + Duration::from_secs(300),
                        rows: Rows::Duplicates(groups),
                    });
                }
                Json(json!({"dryRun":true,"planId":plan_id,"groups":view,"partial":partial}))
                    .into_response()
            } else {
                if input.confirmation.as_deref() != Some("确认清理")
                    || input.selected.is_empty()
                    || input.days.is_some()
                {
                    return Err(ApiError::invalid("请先预览，再逐项确认清理"));
                }
                let key = input.plan_id.as_deref().ok_or_else(plan_missing)?;
                let plan = {
                    let mut plans = PLANS.lock().map_err(|_| plan_missing())?;
                    plans.retain(|plan| plan.expires > Instant::now());
                    let index = plans
                        .iter()
                        .position(|plan| {
                            plan.key == key
                                && plan.workspace == session.workspace_id
                                && plan.principal == session.principal_id
                                && plan.epoch == session.runtime_epoch
                        })
                        .ok_or_else(plan_missing)?;
                    plans.remove(index)
                };
                let Rows::Duplicates(groups) = plan.rows else {
                    return Err(plan_missing());
                };
                let receipt = storage.disk_duplicates_apply(groups, input.selected).await?;
                Json(serde_json::to_value(receipt)?).into_response()
            }
        }
        (&Method::POST, "cleanup" | "convert") if body.len() <= 24 * 1024 => {
            let conversion = action == "convert";
            let input: Cleanup = serde_json::from_slice(body)?;
            if input.dry_run {
                if input.plan_id.is_some()
                    || !input.selected.is_empty()
                    || input.confirmation.is_some()
                {
                    return Err(ApiError::invalid("预览请求不能包含执行参数"));
                }
                let _permit = SCANS
                    .try_acquire()
                    .map_err(|_| ApiError::new(409, "DISK_SCAN_BUSY", "存储扫描正在运行"))?;
                if !conversion && input.days.is_some() {
                    return Err(ApiError::invalid("不支持清理年龄参数"));
                }
                let (rows, items, bytes, partial) = if conversion {
                    let (items, partial) = storage
                        .disk_convert_preview(input.days.unwrap_or(90))
                        .await?;
                    let bytes = items
                        .iter()
                        .map(|row| row.public.bytes.saturating_sub(row.output_bytes))
                        .sum::<u64>();
                    let view = items
                        .iter()
                        .map(|row| {
                            let mut value =
                                serde_json::to_value(&row.public).expect("candidate serializes");
                            value["outputBytes"] = json!(row.output_bytes);
                            value
                        })
                        .collect::<Vec<_>>();
                    (Rows::Convert(items), view, bytes, partial)
                } else {
                    let (items, partial) = storage.disk_cleanup_preview().await?;
                    let bytes = items.iter().map(|row| row.public.bytes).sum::<u64>();
                    let view = items
                        .iter()
                        .map(|row| serde_json::to_value(&row.public).expect("candidate serializes"))
                        .collect::<Vec<_>>();
                    (Rows::Cleanup(items), view, bytes, partial)
                };
                let plan_id = uuid::Uuid::new_v4().to_string();
                if !items.is_empty() {
                    let mut plans = PLANS.lock().map_err(|_| plan_missing())?;
                    plans.retain(|plan| {
                        plan.expires > Instant::now()
                            && (plan.principal != session.principal_id
                                || plan.epoch != session.runtime_epoch)
                    });
                    if plans.len() >= 8 {
                        plans.remove(0);
                    }
                    plans.push(Plan {
                        key: plan_id.clone(),
                        workspace: session.workspace_id.clone(),
                        epoch: session.runtime_epoch.clone(),
                        principal: session.principal_id.clone(),
                        expires: Instant::now() + Duration::from_secs(300),
                        rows,
                    });
                }
                Json(json!({"dryRun":true,"planId":plan_id,"items":items,"estimatedBytes":bytes,"partial":partial})).into_response()
            } else {
                let expected = if conversion {
                    "确认转码"
                } else {
                    "确认清理"
                };
                if input.confirmation.as_deref() != Some(expected)
                    || input.selected.is_empty()
                    || input.days.is_some()
                {
                    return Err(ApiError::invalid("请先预览，再逐项确认清理"));
                }
                let key = input.plan_id.as_deref().ok_or_else(plan_missing)?;
                let plan = {
                    let mut plans = PLANS.lock().map_err(|_| plan_missing())?;
                    plans.retain(|plan| plan.expires > Instant::now());
                    let index = plans
                        .iter()
                        .position(|plan| {
                            plan.key == key
                                && plan.workspace == session.workspace_id
                                && plan.principal == session.principal_id
                                && plan.epoch == session.runtime_epoch
                        })
                        .ok_or_else(plan_missing)?;
                    plans.remove(index)
                };
                let receipt = match plan.rows {
                    Rows::Convert(rows) if conversion => {
                        storage.disk_convert_apply(rows, input.selected).await?
                    }
                    Rows::Cleanup(rows) if !conversion => {
                        storage.disk_cleanup_apply(rows, input.selected).await?
                    }
                    _ => return Err(plan_missing()),
                };
                Json(serde_json::to_value(receipt)?).into_response()
            }
        }
        (&Method::GET, "bundle") => {
            let (hardware, health, recent) = if let Some(service) = &state.control {
                let (hardware, health, files) = tokio::join!(
                    hardware::local_hardware(),
                    service.health(false),
                    service.file_logs()
                );
                let live = service
                    .state
                    .lock()
                    .map(|s| s.logs.iter().rev().take(60).cloned().collect::<Vec<_>>())
                    .unwrap_or_default();
                let recent = live
                    .into_iter()
                    .chain(files.into_iter().rev())
                    .map(|line| line.as_ref().clone())
                    .collect::<Vec<_>>();
                let health = json!({"nativeEnabled":health["imageProvider"]=="native","comfyReady":health["comfyOnline"],"voiceReady":health["ttsOnline"]});
                (hardware, health, recent)
            } else {
                (hardware::local_hardware().await, Value::Null, Vec::new())
            };
            let summary = bundle::summary(&hardware, &health, recent.into_iter());
            let zip = bundle::zip_summary(&summary);
            // One small allow-listed manifest. Send ZIP bytes directly, not in
            // a JSON/base64 envelope or uploaded anywhere.
            let mut response = Body::from(zip).into_response();
            response.headers_mut().insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/zip"),
            );
            response.headers_mut().insert(
                header::CONTENT_DISPOSITION,
                HeaderValue::from_static("attachment; filename=\"huiyu-diagnostics.zip\""),
            );
            response
        }
        _ => return Err(ApiError::new(404, "NOT_FOUND", "未知存储诊断接口")),
    };
    Ok(output)
}
