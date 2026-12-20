use super::*;
use crate::generation::{PreviewMode, preview_response};
use axum::response::sse::{Event, KeepAlive, Sse};
use std::convert::Infallible;

pub(super) async fn read(
    state: &AppState,
    storage: &Storage,
    session: &Session,
    uri: &Uri,
    method: &Method,
    path: &[String],
) -> Result<Response> {
    if let [id, events] = path
        && events == "events"
    {
        if *method != Method::GET {
            return Err(ApiError::new(
                405,
                "METHOD_NOT_ALLOWED",
                "Method not allowed",
            ));
        }
        let mut query = url::form_urlencoded::parse(uri.query().unwrap_or("").as_bytes());
        let prefer_summary = query.clone().any(|(k, v)| k == "summary" && v == "true");
        let binary = query.clone().any(|(k,v)| k == "binary" && v == "1");
        let delta = query.any(|(k, v)| k == "preview" && v == "delta");
        return stream_events(state, storage, session, id, prefer_summary, delta, binary).await;
    }
    if let [id, result, index] = path
        && result == "results"
    {
        return Ok(results::read(state, storage, session, method, id, index)
            .await
            .unwrap_or_else(|error| {
                failure(
                    ApiError {
                        code: "TASK_RESULT_UNAVAILABLE".into(),
                        ..error
                    },
                    "结果读取未完成",
                )
            }));
    }
    if let [id, inputs, index] = path
        && inputs == "inputs"
    {
        return qwen_inputs::read(state, storage, session, method, id, index).await;
    }
    let mut result = match path {
        [] => {
            let mut command = json!({"kind":"task.list"});
            let mut live = false;
            for (key, value) in url::form_urlencoded::parse(uri.query().unwrap_or("").as_bytes()) {
                if key == "live" && value == "versions" { live = true; continue; }
                if key == "scope"
                    && matches!(
                        value.as_ref(),
                        "all" | "overview" | "open" | "attention" | "inbox"
                    )
                {
                    command["scope"] = json!(value);
                    continue;
                }
                if key == "summary" && matches!(value.as_ref(), "true" | "false") {
                    command["summary"] = json!(value == "true");
                    continue;
                }
                if !matches!(
                    key.as_ref(),
                    "before" | "afterRevision" | "throughRevision" | "limit"
                ) {
                    return Err(ApiError::invalid("Unknown task page parameter"));
                }
                let value: i64 = value
                    .parse()
                    .map_err(|_| ApiError::invalid("Invalid task page parameter"))?;
                command[key.as_ref()] = json!(value);
            }
            let mut list = request(state, storage, session, command).await?;
            let items = list["items"].as_array_mut().ok_or_else(invalid_record)?;
            let owned: Option<std::collections::HashSet<String>> = state.tasks.as_ref().map(|runtime| {
                let unsettled = items
                    .iter()
                    .filter(|task| task["upstreamSettled"] != true)
                    .filter_map(|task| task["taskId"].as_str());
                runtime
                    .owns_many(storage, unsettled)
                    .into_iter()
                    .map(str::to_owned)
                    .collect()
            });
            for task in items {
                project_task_with_owned(task, session, state, owned.as_ref(), storage)?;
                if live && let Some(progress) = list_events::live(state, storage, session, task).await {
                    task["liveProgress"] = progress;
                }
            }
            list
        }
        [name] if name == "legacy-history" => {
            request(
                state,
                storage,
                session,
                json!({"kind":"task.legacy-history"}),
            )
            .await?
        }
        [by_key, key] if by_key == "by-key" => {
            request(
                state,
                storage,
                session,
                json!({"kind":"task.get","requestKey":key}),
            )
            .await?
        }
        [id] => {
            let mut summary = false;
            for (key, value) in url::form_urlencoded::parse(uri.query().unwrap_or("").as_bytes()) {
                if key == "summary" {
                    summary = match value.as_ref() {
                        "true" => true,
                        "false" => false,
                        _ => return Err(ApiError::invalid("Invalid task summary parameter")),
                    };
                }
            }
            get(state, storage, session, id, summary).await?
        }
        _ => {
            return Err(ApiError::new(
                404,
                "TASK_ROUTE",
                "Task route does not exist",
            ));
        }
    };
    if result.get("taskId").is_some() {
        project_task(&mut result, session, state, storage)?;
        if let Some(runtime) = &state.tasks {
            if let Some((_, version)) = url::form_urlencoded::parse(uri.query().unwrap_or("").as_bytes())
                .find(|(k, _)| k == "previewFrame")
            {
                let prefer_rgba = url::form_urlencoded::parse(uri.query().unwrap_or("").as_bytes())
                    .any(|(k, v)| k == "previewFormat" && v == "rgba8");
                let mut frame = None;
                runtime
                    .live_progress(
                        storage,
                        &session.principal_id,
                        &result,
                        PreviewMode::Frame {
                            version: &version,
                            prefer_rgba,
                            out: &mut frame,
                        },
                    )
                    .await;
                return Ok(preview_response(frame));
            }
            // Opt-in polling matches SSE's version-only projection. Older
            // clients, remote compatibility previews and durable data keep their paths.
            let binary = url::form_urlencoded::parse(uri.query().unwrap_or("").as_bytes())
                .any(|(key, value)| key == "binary" && value == "1");
            result["liveProgress"] = runtime
                .live_progress(storage, &session.principal_id, &result,
                    if binary { PreviewMode::Version } else { PreviewMode::Inline })
                .await
                .unwrap_or(Value::Null);
        }
    }
    let mut envelope = json!({"ok":true,"result":null,"runtimeEpoch":storage.runtime_epoch(),"executionAvailable":state.tasks.is_some()});
    envelope["result"] = result;
    encode_response(envelope).await
}

async fn build_event_frame(
    state: &AppState,
    storage: &Storage,
    session: &Session,
    id: &str,
    prefer_summary: bool,
    binary: bool,
    cursor: &mut Option<crate::generation::PreviewStream>,
) -> Result<(Value, bool)> {
    let mut task = get(state, storage, session, id, prefer_summary).await?;
    if prefer_summary
        && task["upstreamSettled"] == true
        && task["status"] == "succeeded"
        && task["resultState"] == "available"
        && !matches!(
            task["recoveryState"].as_str(),
            Some("unknown" | "interrupted")
        )
    {
        // A deliverable result still travels with its full frozen recipe.
        // Read it from the same authority again, not from the progress row.
        task = get(state, storage, session, id, false).await?;
    }
    project_task(&mut task, session, state, storage)?;
    if let Some(runtime) = &state.tasks {
        task["liveProgress"] = runtime
            .live_progress(storage, &session.principal_id, &task, if binary { PreviewMode::Version } else { PreviewMode::Inline })
            .await
            .unwrap_or(Value::Null);
    }
    let terminal = (task["upstreamSettled"] == true
        && (task["status"] != "succeeded"
            || task["resultState"] == "available"
            || task["deliveryState"] == "discarded"))
        || matches!(
            task["recoveryState"].as_str(),
            Some("unknown" | "interrupted")
        );
    let mut envelope = json!({
        "ok": true,
        "result": null,
        "runtimeEpoch": storage.runtime_epoch(),
        "executionAvailable": state.tasks.is_some(),
    });
    if let Some(cursor) = cursor
        && let Some(live) = task.get_mut("liveProgress")
        && cursor.omit_repeat(live)
    {
        envelope["reusePreview"] = Value::Bool(true);
    }
    envelope["result"] = task;
    Ok((envelope, terminal))
}

async fn stream_events(
    state: &AppState,
    storage: &Storage,
    session: &Session,
    id: &str,
    prefer_summary: bool,
    delta: bool,
    binary: bool,
) -> Result<Response> {
    struct StreamState {
        state: AppState,
        storage: Storage,
        session: Session,
        id: String,
        events: Option<crate::task_runtime::TaskEvents>,
        cursor: Option<crate::generation::PreviewStream>,
        first: Option<Value>,
        terminal: bool,
    }

    // Subscribe before reading. A change during any snapshot (including the
    // first) remains pending until the next read, even with HTTP backpressure.
    let events = state.tasks.as_ref().map(|runtime| runtime.subscribe_events(storage, id));
    let mut cursor = delta.then(crate::generation::PreviewStream::default);
    let (first, terminal) = build_event_frame(state, storage, session, id, prefer_summary, binary, &mut cursor).await?;
    let stream = StreamState {
        state: state.clone(),
        storage: storage.clone(),
        session: session.clone(),
        id: id.to_owned(),
        events,
        cursor,
        first: Some(first),
        terminal,
    };

    let stream = futures_util::stream::unfold(stream, move |mut stream| async move {
        let frame = if let Some(first) = stream.first.take() {
            first
        } else {
            if stream.terminal || stream.storage.runtime_epoch() != stream.session.runtime_epoch {
                return None;
            }
            let changed = async {
                match &mut stream.events {
                    Some(events) => events.changed().await,
                    None => std::future::pending().await,
                }
            };
            tokio::select! {
                biased;
                _ = stream.state.shutdown.cancelled() => return None,
                // Keep the authoritative periodic read even without a runtime.
                _ = tokio::time::sleep(Duration::from_secs(15)) => {},
                open = changed => if !open { return None; },
            }
            if stream.storage.runtime_epoch() != stream.session.runtime_epoch {
                return None;
            }
            let (frame, terminal) = build_event_frame(
                &stream.state,
                &stream.storage,
                &stream.session,
                &stream.id,
                prefer_summary,
                binary,
                &mut stream.cursor,
            ).await.ok()?;
            stream.terminal = terminal;
            frame
        };
        let event = Event::default().event("task").json_data(&frame).ok()?;
        Some((Ok::<Event, Infallible>(event), stream))
    });

    Ok(Sse::new(stream)
        .keep_alive(KeepAlive::new().interval(Duration::from_secs(15)))
        .into_response())
}
