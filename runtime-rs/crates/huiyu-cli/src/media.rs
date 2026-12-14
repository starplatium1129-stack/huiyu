use super::{
    Call, Client, Failure, Result,
    arguments::{MAX_SAFE_INTEGER, int_range, js_string, key, new_key, safe_text, truthy},
    files, transport,
};
use axum::http::{Method, StatusCode};
use serde_json::{Value, json};
use std::{collections::HashSet, path::Path};

pub async fn dispatch(
    client: &Client<'_>,
    mut call: Call<'_>,
    agent: &str,
    root: &Path,
) -> Result<Value> {
    match call.action {
        "storyboard" => {
            call.allow_params(&["blueprintId", "id", "intent"])?;
            let id = ["blueprintId", "id"]
                .into_iter()
                .filter_map(|field| call.params.get(field).and_then(Value::as_str))
                .map(str::trim)
                .find(|id| !id.is_empty())
                .ok_or("请提供 blueprintId 或 id。")?;
            let mut body = super::Params::new();
            body.insert("blueprintId".into(), safe_text(id, 256, "蓝图 ID")?.into());
            if let Some(value) = call.params.get("intent") {
                let intent = value
                    .as_str()
                    .filter(|s| s.chars().count() <= 120)
                    .ok_or("intent 须为 120 字以内的文本。")?;
                body.insert("intent".into(), intent.into());
            }
            client.post("/api/muse/studio/storyboard", body).await
        }
        "voice_status" => client.get("/api/muse/voice/status").await,
        "voice_say" => {
            let key = call.submission_key(agent)?;
            let wav = call.params.get("format").and_then(Value::as_str) == Some("wav");
            call.params.entry("language").or_insert_with(|| "ja".into());
            call.params.insert("requestKey".into(), key.clone().into());
            let response = client
                .exchange(
                    Method::POST,
                    "/api/muse/voice/synthesize",
                    Some(call.params),
                )
                .await
                .map_err(|e| e.key(&key))?;
            let headers = response.headers().clone();
            let receipt = transport::parse_json(response)
                .await
                .map_err(|e| e.key(&key))?;
            files::save_voice(root, &key, wav, receipt, &headers)
                .await
                .map_err(|e| e.key(&key))
        }
        "video_status" => {
            let mut path = "/api/muse/video/status".to_owned();
            if let Some(v) = call.params.get("modelId") {
                let model = safe_text(
                    v.as_str().ok_or("video_status 只接受字符串 modelId。")?,
                    160,
                    "--model",
                )?;
                path.push_str("?modelId=");
                path.push_str(&super::query::segment(model));
            }
            client.get(&path).await
        }
        "video_preview" => {
            client
                .post("/api/muse/video/prompt/preview", call.params)
                .await
        }
        "video_create" | "video_batch" => {
            let key = call.submission_key(agent)?;
            call.params.insert("requestKey".into(), key.clone().into());
            let path = if call.action == "video_batch" {
                "/api/muse/video/batches"
            } else {
                "/api/muse/video/jobs"
            };
            client
                .post(path, call.params)
                .await
                .map_err(|e| e.key(&key))
        }
        _ => {
            let id = call.batch.or_else(|| call.params.get("id"));
            if !id.is_some_and(Value::is_string) {
                return Err(format!("{} 需要 batchKey 或 params.id。", call.action).into());
            }
            if call.action == "video_retry" {
                let batch = key(id, "分镜批次 ID")?;
                return retry(client, batch, &call.params, agent).await;
            }
            let id = key(id, "任务标识")?;
            let by_request = call.params.get("byRequest").is_some_and(truthy);
            if call.action == "video_concat" {
                return concat(client, id, by_request).await;
            }
            let batch = call.params.get("batch").is_some_and(truthy);
            let method = if call.action == "video_cancel" {
                Method::DELETE
            } else {
                Method::GET
            };
            let request = if batch { "batch-requests" } else { "requests" };
            let resource = if by_request {
                request
            } else if batch {
                "batches"
            } else {
                "jobs"
            };
            let prefix = "/api/muse/video";
            match client
                .json(method.clone(), &format!("{prefix}/{resource}/{id}"), None)
                .await
            {
                Err(e) if !by_request && e.status == Some(StatusCode::NOT_FOUND) => {
                    client
                        .json(method, &format!("{prefix}/{request}/{id}"), None)
                        .await
                }
                result => result,
            }
        }
    }
}

async fn concat(client: &Client<'_>, target: &str, by_request: bool) -> Result<Value> {
    let submit = |id: &str| {
        let path = format!("/api/muse/video/batches/{id}/concat");
        async move { client.json(Method::POST, &path, None).await }
    };
    if !by_request {
        match submit(target).await {
            Err(e) if e.status == Some(StatusCode::NOT_FOUND) => {}
            result => return result,
        }
    }
    let value = client
        .get(&format!("/api/muse/video/batch-requests/{target}"))
        .await?;
    let id = key(value["batch"].get("id"), "分镜批次 ID")
        .map_err(|_| Failure::from("未能从请求编号解析分镜批次 ID。"))?;
    submit(id).await
}

async fn retry(
    client: &Client<'_>,
    batch: &str,
    params: &super::Params,
    agent: &str,
) -> Result<Value> {
    let shots = params
        .get("shots")
        .filter(|v| !v.is_null())
        .or_else(|| params.get("indices"));
    let list = match shots {
        Some(Value::Array(rows)) => rows.as_slice(),
        Some(v) => std::slice::from_ref(v),
        None => &[],
    };
    if list.is_empty() {
        return Err("请使用 --shots 指定要重试的 1-based 分镜序号，例如 --shots 1,3。".into());
    }
    let mut seen = HashSet::new();
    let mut indices = Vec::new();
    for value in list {
        for part in js_string(value).split(',') {
            let index = int_range(part.trim(), MAX_SAFE_INTEGER, "--shots")?;
            if seen.insert(index) {
                indices.push(index);
            }
        }
    }
    let request = match params.get("requestKey").filter(|v| !v.is_null()) {
        Some(v) => key(Some(v), "任务编号")?.to_owned(),
        None => new_key(agent),
    };
    let body = super::Params::from_iter([
        ("indices".into(), json!(indices)),
        ("requestKey".into(), json!(request)),
    ]);
    client
        .post(&format!("/api/muse/video/batches/{batch}/retry"), body)
        .await
        .map_err(|e| e.key(&request))
}
