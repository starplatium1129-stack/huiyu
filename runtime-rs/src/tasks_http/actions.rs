use super::*;

#[allow(clippy::too_many_arguments)]
pub(super) async fn companion_draw(
    state: &AppState,
    storage: &Storage,
    session: &Session,
    peer: SocketAddr,
    uri: &Uri,
    method: &Method,
    headers: &HeaderMap,
    path: &[String],
    body: &[u8],
) -> Result<Response> {
    if !crate::security::is_direct_local(headers, peer.ip()) {
        return Err(ApiError::new(403, "LOCAL_ONLY", "对话绘图仅供本机使用"));
    }
    use crate::images::remote::muse::companion;
    let result = match (method.as_str(), path) {
        ("POST", [_, endpoint]) if endpoint == "agent" => {
            let raw: Value = serde_json::from_slice(body)?;
            let (tool_name, tool_args) = match (raw.get("tool").and_then(Value::as_str), raw.get("args")) {
                (Some(name), Some(args)) => (name, args),
                _ => ("huiyu_drawing", &raw),
            };
            state
                .desktop_tools
                .as_ref()
                .ok_or_else(|| ApiError::new(403, "TOOL_PERMISSION_DENIED", "本机工具未启用"))?
                .check_drawing_permission(tool_name)
                .await?;
            match crate::images::remote::agent_cli::invoke_tool(state, tool_name, tool_args, "desktop", false).await {
                Ok(receipt) => receipt,
                Err(error) => json!({
                    "ok": false,
                    "code": error.code,
                    "message": error.message,
                    "requestKey": tool_args["batchKey"]
                }),
            }
        }
        ("GET", [_, endpoint, family, id]) if endpoint == "agent-image" => {
            if !matches!(
                family.as_str(),
                "anima" | "qwen-image" | "keyframe" | "moss-image" | "manga-screen" | "krea2"
            ) {
                return Err(ApiError::invalid("无效的图片模型类型"));
            }
            let images = state
                .images
                .as_ref()
                .ok_or_else(|| ApiError::new(503, "IMAGES_UNAVAILABLE", "绘图服务暂不可用"))?;
            let owner = images
                .remote_owner()
                .ok_or_else(|| {
                    ApiError::new(404, "RESULT_NOT_FOUND", "暂无可读取的代理绘图结果")
                })?;
            let output = images.result(id, &owner, family).await?;
            let mime = output.mime().to_string();
            let bytes = match output {
                crate::execution::Output::Bytes { bytes, .. } => Bytes::copy_from_slice(&bytes),
                crate::execution::Output::File { path, .. } => {
                    let root = tokio::fs::canonicalize(
                        state.config.runtime_root.join("outputs/anima"),
                    )
                    .await?;
                    let file = tokio::fs::canonicalize(path).await?;
                    if !file.starts_with(root) {
                        return Err(ApiError::new(404, "RESULT_NOT_FOUND", "结果不存在"));
                    }
                    Bytes::from(tokio::fs::read(file).await?)
                }
            };
            return Ok(([(axum::http::header::CONTENT_TYPE, mime)], bytes).into_response());
        }
        ("GET", [_, catalog]) if catalog == "catalog" => {
            companion::catalog(state, uri)
                .await
                .map_err(ApiError::not_accepted)?
        }
        (_, [_, id]) => companion::batch(state, storage, session, method, id, body).await?,
        (_, [_, id, index]) => {
            companion::item(state, storage, session, method, id, index, body).await?
        }
        _ => return Err(ApiError::invalid("无效的对话绘图地址")),
    };
    encode_response(json!({"ok":true,"result":result,"runtimeEpoch":storage.runtime_epoch()}))
        .await
}

pub(super) async fn image_batch(
    state: &AppState,
    storage: &Storage,
    session: &Session,
    uri: &Uri,
    method: &Method,
    path: &[String],
    body: &[u8],
) -> Result<Response> {
    let runtime = state
        .tasks
        .as_ref()
        .ok_or_else(|| ApiError::invalid("Task runtime unavailable"))?;
    let input: Value = if body.is_empty() {
        json!({})
    } else {
        serde_json::from_slice(body)?
    };
    let command = match (method.as_str(), path) {
        ("GET", [_, id]) => json!({"kind":"imageBatch.get","id":id}),
        ("POST", [_, id]) => json!({"kind":"imageBatch.create","id":id,"plan":input}),
        ("POST", [_, id, action])
            if matches!(action.as_str(), "pause" | "resume" | "retry") =>
        {
            let mut command = json!({"kind":"imageBatch.control","id":id,"action":action});
            if action == "retry"
                && let Some(revision) = input.get("expectedRevision")
            {
                let revision = revision
                    .as_u64()
                    .filter(|n| *n <= 9_007_199_254_740_991)
                    .ok_or_else(|| ApiError::invalid("Invalid image batch revision"))?;
                command["expectedRevision"] = revision.into();
            }
            command
        }
        _ => return Err(ApiError::invalid("Unknown image batch route")),
    };
    let mut result = runtime
        .image_batch(storage.clone(), session.principal_id.clone(), command)
        .await?;
    // Old v1 readers reject any new state, losing all progress and retry
    // controls. Use their terminal non-success state and retain the exact outcome.
    if result["state"] == "cancelled"
        && !url::form_urlencoded::parse(uri.query().unwrap_or("").as_bytes())
            .any(|(key, value)| key == "receipt" && value == "2")
    {
        result["state"] = "failed".into();
        result["outcome"] = "cancelled".into();
    }
    encode_response(json!({"ok":true,"result":result,"runtimeEpoch":storage.runtime_epoch()}))
        .await
}

pub(super) async fn confirm_webui_stopped(
    storage: &Storage,
    session: &Session,
    id: &str,
    body: &[u8],
) -> Result<Response> {
    let input: Value = serde_json::from_slice(body)?;
    let revision = input["expectedRevision"]
        .as_i64()
        .filter(|value| (0..=9_007_199_254_740_991).contains(value))
        .ok_or_else(|| ApiError::invalid("Missing or invalid task revision"))?;
    if input["upstreamStopped"] != true {
        return Err(ApiError::invalid("Confirm that WebUI has stopped or restarted"));
    }
    let result = storage
        .task(
            crate::task_contract::TaskCommand::ResolveWebui {
                task_id: id.into(),
                expected_revision: revision,
                upstream_stopped: true,
            },
            &session.principal_id,
        )
        .await?;
    encode_response(json!({"ok":true,"result":result,"runtimeEpoch":storage.runtime_epoch()})).await
}

pub(super) async fn write(
    state: &AppState,
    storage: &Storage,
    session: &Session,
    method: &Method,
    path: &[String],
    body: &[u8],
) -> Result<Response> {
    let runtime = state.tasks.as_ref().ok_or_else(|| {
        ApiError::new(
            501,
            "TASK_PROVIDER_NOT_MIGRATED",
            "Task execution has not been migrated",
        )
    })?;
    let input: Value = if body.is_empty() {
        json!({})
    } else {
        serde_json::from_slice(body)?
    };
    let result = match (method.as_str(), path) {
        ("POST", []) => {
            runtime
                .submit(storage.clone(), session.principal_id.clone(), input)
                .await?
        }
        ("DELETE", [by_key, key]) if by_key == "by-key" => {
            runtime
                .cancel(storage.clone(), session.principal_id.clone(), key.clone())
                .await?
        }
        ("DELETE", [id]) => {
            let task = get(state, storage, session, id, false).await?;
            let key = task["requestKey"]
                .as_str()
                .ok_or_else(invalid_record)?
                .to_owned();
            drop(task);
            runtime
                .cancel(storage.clone(), session.principal_id.clone(), key)
                .await?
        }
        ("POST", [id, action]) if action == "reconcile" => {
            runtime
                .reconcile(storage, &session.principal_id, id)
                .await?
        }
        ("POST", [id, action]) if action == "resume" => {
            runtime
                .resume(storage.clone(), session.principal_id.clone(), id.clone())
                .await?
        }
        ("POST", [id, action]) if action == "retry" => {
            runtime
                .retry_manga(storage.clone(), session.principal_id.clone(), id.clone())
                .await?
        }
        ("POST", [id, action]) if ["concat", "continue"].contains(&action.as_str()) => {
            runtime
                .action(
                    storage.clone(),
                    session.principal_id.clone(),
                    id.clone(),
                    action.clone(),
                )
                .await?
        }
        ("PATCH", [id, action]) if action == "delivery" => {
            crate::task_runtime::TaskRuntime::delivery(
                storage,
                &session.principal_id,
                id,
                input["state"].as_str().unwrap_or(""),
            )
            .await?
        }
        _ => {
            return Err(ApiError::new(
                501,
                "TASK_PROVIDER_NOT_MIGRATED",
                "This task action has not been migrated",
            ));
        }
    };
    let mut envelope = json!({"ok":true,"result":null,"runtimeEpoch":storage.runtime_epoch()});
    envelope["result"] = result;
    encode_response(envelope).await
}
