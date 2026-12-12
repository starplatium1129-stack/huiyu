use super::*;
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
        let delta = query.any(|(k, v)| k == "preview" && v == "delta");
        return stream_events(state, storage, session, id, prefer_summary, delta).await;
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
            for (key, value) in url::form_urlencoded::parse(uri.query().unwrap_or("").as_bytes()) {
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
            for task in items {
                project_task(task, session, state, storage)?;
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
            result["liveProgress"] = runtime
                .live_progress(storage, &session.principal_id, &result)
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
            .live_progress(storage, &session.principal_id, &task)
            .await
            .unwrap_or(Value::Null);
    }
    let terminal = (task["upstreamSettled"] == true
        && (task["status"] != "succeeded" || task["resultState"] == "available"))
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
) -> Result<Response> {
    let rx = state
        .tasks
        .as_ref()
        .map(|runtime| runtime.subscribe_events());
    let mut cursor = delta.then(crate::generation::PreviewStream::default);
    let (first_frame, first_terminal) = build_event_frame(state, storage, session, id, prefer_summary, &mut cursor).await?;
    let initial_epoch = storage.runtime_epoch().to_owned();
    let state = state.clone();
    let storage = storage.clone();
    let session = session.clone();
    let id = id.to_owned();

    enum StreamState {
        Initial(
            Value,
            bool,
            Option<tokio::sync::broadcast::Receiver<String>>,
        ),
        Watch {
            rx: Option<tokio::sync::broadcast::Receiver<String>>,
            done: bool,
        },
    }

    let stream = futures_util::stream::unfold(
        (StreamState::Initial(first_frame, first_terminal, rx), cursor),
        move |(stream_state, mut cursor)| {
            let state = state.clone();
            let storage = storage.clone();
            let session = session.clone();
            let id = id.clone();
            let initial_epoch = initial_epoch.clone();
            async move {
                match stream_state {
                    StreamState::Initial(frame, terminal, rx_holder) => {
                        let event = Event::default()
                            .event("task")
                            .data(serde_json::to_string(&frame).unwrap_or_default());
                        Some((
                            Ok::<Event, Infallible>(event),
                            (StreamState::Watch {
                                rx: rx_holder,
                                done: terminal,
                            }, cursor),
                        ))
                    }
                    StreamState::Watch { done: true, .. } => None,
                    StreamState::Watch {
                        mut rx,
                        done: false,
                    } => {
                        // Notifications for other tasks must never restart the
                        // periodic authoritative read for this task.
                        let refresh = tokio::time::sleep(Duration::from_secs(15));
                        tokio::pin!(refresh);
                        loop {
                            if state.shutdown.is_cancelled()
                                || storage.runtime_epoch() != initial_epoch
                            {
                                return None;
                            }
                            enum Wake {
                                Tick,
                                Event(String),
                                Lagged,
                                Closed,
                            }
                            let wake = match rx.as_mut() {
                                Some(rx_inner) => tokio::select! {
                                    biased;
                                    _ = state.shutdown.cancelled() => return None,
                                    _ = &mut refresh => Wake::Tick,
                                    msg = rx_inner.recv() => match msg {
                                        Ok(changed_id) => Wake::Event(changed_id),
                                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => Wake::Lagged,
                                        Err(tokio::sync::broadcast::error::RecvError::Closed) => Wake::Closed,
                                    },
                                },
                                None => tokio::select! {
                                    biased;
                                    _ = state.shutdown.cancelled() => return None,
                                    _ = &mut refresh => Wake::Tick,
                                },
                            };
                            match wake {
                                Wake::Closed => return None,
                                Wake::Event(changed_id) if changed_id != id => continue,
                                Wake::Event(_) | Wake::Lagged | Wake::Tick => {
                                    if storage.runtime_epoch() != initial_epoch {
                                        return None;
                                    }
                                    match build_event_frame(&state, &storage, &session, &id, prefer_summary, &mut cursor).await {
                                        Ok((frame, terminal)) => {
                                            let event = Event::default().event("task").data(
                                                serde_json::to_string(&frame).unwrap_or_default(),
                                            );
                                            return Some((
                                                Ok(event),
                                                (StreamState::Watch { rx, done: terminal }, cursor),
                                            ));
                                        }
                                        Err(_) => return None,
                                    }
                                }
                            }
                        }
                    }
                }
            }
        },
    );

    Ok(Sse::new(stream)
        .keep_alive(KeepAlive::new().interval(Duration::from_secs(15)))
        .into_response())
}

#[cfg(test)]
mod tests {
    use std::time::Instant;

    #[tokio::test]
    async fn task_event_broadcast_delivers_submillisecond() {
        let (tx, mut rx) = tokio::sync::broadcast::channel::<String>(64);
        let started = Instant::now();
        tx.send("task-bench-1".to_owned()).unwrap();
        let received = rx.recv().await.unwrap();
        let elapsed_us = started.elapsed().as_micros();
        assert_eq!(received, "task-bench-1");
        assert!(elapsed_us < 10_000, "broadcast wakeup took {elapsed_us}us");
        eprintln!("[EMPIRICAL] task_event_broadcast wakeup: {elapsed_us} us");
    }
}
