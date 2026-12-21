//! Shared request validation and dispatch for the local Axum and external HTTP clients.
pub mod arguments;
pub mod body;
pub mod files;
pub mod media;
pub mod query;
pub mod receipt;
#[path = "../../../../tools/cli-anything-huiyu/runner.rs"]
pub mod runner;
pub mod transport;

use arguments::{Call, key};
use http::Method;
use receipt::{Failure, Result};
use serde_json::{Map, Value};
use std::path::Path;
use transport::Client;

pub type Params = Map<String, Value>;
const FAMILIES: [&str; 6] = ["anima", "moss", "qwen", "creative", "keyframe", "manga"];

pub async fn dispatch(
    client: &Client<'_>,
    mut call: Call<'_>,
    agent: &str,
    root: &Path,
) -> Result<Value> {
    let action = call.action;
    if action == "draw_preview" || call.params.get("dryRun") == Some(&Value::Bool(true)) {
        call.params.remove("dryRun");
        call.params.remove("requestKey");
        return client.post("/api/muse/jobs/preview", call.params).await;
    }
    match action {
        "draw" | "batch" | "upscale" => {
            let key = call.submission_key(agent)?;
            if action != "upscale" {
                call.params.remove("dryRun");
                if call
                    .params
                    .get("requestKey")
                    .is_some_and(|v| v != key.as_str())
                {
                    return Err("--key 须与请求文件里的 requestKey 一致。".into());
                }
            }
            call.params.insert("requestKey".into(), key.clone().into());
            let path = match action {
                "draw" => "/api/muse/jobs",
                "batch" => "/api/muse/batches",
                _ => "/api/muse/upscale",
            };
            let value = client
                .post(path, call.params)
                .await
                .map_err(|e| e.key(&key))?;
            if (action != "upscale" || arguments::truthy(&value["batchKey"]))
                && value["batchKey"] != key
            {
                return Err(Failure::from("返回的批次编号与提交编号不符。").key(&key));
            }
            Ok(value)
        }
        "interrogate_status" => client.get("/api/muse/interrogate/status").await,
        "interrogate" => {
            let key = call.submission_key(agent)?;
            call.params.insert("requestKey".into(), key.clone().into());
            client
                .post("/api/muse/interrogate", call.params)
                .await
                .map_err(|e| e.key(&key))
        }
        "job" | "cancel" | "save" | "errors" if action != "errors" || call.batch.is_some() => {
            let mut preview_edge = None;
            if action == "errors" {
                query::check_history_params(&call)?;
                if !call.params.is_empty() {
                    return Err(
                        "按批次查询时只需批次编号。历史筛选参数适用于不带编号的查询。".into(),
                    );
                }
            } else if matches!(action, "job" | "save") {
                call.allow_params(&["includePreview", "previewMaxEdge"])?;
                preview_edge = call.preview_edge()?;
            } else {
                call.no_params()?;
            }
            let key = call.required_key()?;
            batch_action(client, action, key, call.item_number(), root, preview_edge)
                .await
                .map_err(|e| e.key(key))
        }
        "storyboard" | "voice_status" | "voice_say" | "video_status" | "video_preview"
        | "video_create" | "video_batch" | "video_job" | "video_cancel" | "video_concat"
        | "video_retry" => media::dispatch(client, call, agent, root).await,
        _ => query::dispatch(client, call).await,
    }
}

pub async fn batch_action(
    client: &Client<'_>,
    action: &str,
    batch_key: &str,
    item: Option<usize>,
    root: &Path,
    preview_edge: Option<u32>,
) -> Result<Value> {
    let path = format!("/api/muse/batches/{batch_key}");
    let response = client.exchange(Method::GET, &path, None).await?;
    let receipt = transport::parse_json(response)
        .await
        .map_err(|_| Failure::invalid_response("绘遇未返回完整的 JSON 回执。"))?;
    let rows = receipt["items"]
        .as_array()
        .filter(|rows| {
            receipt["batchKey"] == batch_key
                && !rows.is_empty()
                && rows.iter().all(|r| r["status"].is_string())
        })
        .ok_or_else(|| Failure::invalid_response("绘遇未返回与查询编号相符的完整批次回执。"))?;
    match action {
        "job" => Ok(files::with_batch_preview(
            client,
            receipt,
            batch_key,
            item.unwrap_or(1),
            preview_edge,
        )
        .await),
        "errors" => query::errors(&receipt, Some(batch_key), None),
        "save" => {
            let n = item.unwrap_or(1);
            let row = rows
                .get(n - 1)
                .ok_or("批次中没有这一张图，请用 job 查看各项。")?;
            let saved = files::save_image(client, root, batch_key, n, row).await?;
            Ok(files::with_batch_preview(client, saved, batch_key, n, preview_edge).await)
        }
        _ => {
            let (target, expected) = match item {
                Some(n) => {
                    let row = rows.get(n - 1).ok_or("请用 job 核对批次中的序号。")?;
                    (
                        row,
                        format!("{path}/{}", key(row.get("requestKey"), "任务编号")?),
                    )
                }
                None => (&receipt, path),
            };
            let cancel = target["cancelPath"].as_str().unwrap_or("");
            if cancel != expected
                && !FAMILIES
                    .iter()
                    .any(|f| cancel == format!("/api/{f}/requests/{batch_key}"))
            {
                return Err("绘遇返回的取消地址与任务不符。".into());
            }
            client.json(Method::DELETE, cancel, None).await
        }
    }
}
