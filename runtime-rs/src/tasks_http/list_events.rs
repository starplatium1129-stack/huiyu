//! The stream invalidates a fixed-bound SQLite cursor; it never advances it.
//! Transient step/preview changes are projected separately, at most 4Hz.
use super::*;
use axum::response::sse::{Event, Sse};
use std::convert::Infallible;
use tokio::time::{Instant, sleep, sleep_until};

pub(super) async fn live(
    state: &AppState,
    storage: &Storage,
    session: &Session,
    task: &Value,
) -> Option<Value> {
    let mut progress = state
        .tasks
        .as_ref()?
        .live_progress(
            storage,
            &session.principal_id,
            task,
            crate::generation::PreviewMode::ListVersion,
        )
        .await?;
    progress.as_object_mut()?.remove("previewDataUrl");
    Some(progress)
}

pub(super) fn stream(state: &AppState, storage: &Storage, session: &Session) -> Response {
    struct Reader {
        state: AppState,
        storage: Storage,
        session: Session,
        events: huiyu_storage::storage::TaskListEvents,
        first: bool,
        emitted: Instant,
    }
    // Subscribe before the hello. Only a hello from this session can start a
    // new client's initial snapshot; racing commits remain in the watch value.
    let reader = Reader {
        state: state.clone(),
        storage: storage.clone(),
        session: session.clone(),
        events: storage.subscribe_task_list(&session.principal_id),
        first: true,
        emitted: Instant::now(),
    };
    let stream = futures_util::stream::unfold(reader, |mut r| async move {
        let mut kind = "ready";
        if !std::mem::take(&mut r.first) {
            let valid_for = r.session.expires_at.saturating_sub(crate::host::now_ms());
            tokio::select! { biased;
                _ = r.state.shutdown.cancelled() => return None,
                _ = sleep(Duration::from_millis(valid_for)) => return None,
                open = r.events.changed() => {
                    if !open { return None; }
                    sleep_until(r.emitted + Duration::from_millis(250)).await;
                    kind = "change";
                },
                _ = sleep(Duration::from_secs(15)) => kind = "heartbeat",
            }
        }
        if !r.state.host.task_stream_current(&r.session) {
            return None;
        }
        let (revision, reset, ids) = r.events.take();
        let mut updates = Vec::new();
        for id in ids {
            let task = match get(&r.state, &r.storage, &r.session, &id, true).await {
                Ok(task) => task,
                Err(e) if e.status == StatusCode::NOT_FOUND => continue,
                Err(_) => return None,
            };
            if task["status"] == "running"
                && task["recoveryState"] == "normal"
                && task["upstreamSettled"] == false
            {
                let progress = live(&r.state, &r.storage, &r.session, &task).await;
                updates.push(
                    json!({"taskId": id, "revision": task["revision"], "liveProgress": progress}),
                );
            }
        }
        // Revocation or a host switch while a row/progress read was in flight
        // ends this connection without writing data from the retired session.
        if !r.state.host.task_stream_current(&r.session) || r.state.shutdown.is_cancelled() {
            return None;
        }
        let frame = json!({
            "kind": kind, "workspaceId": r.session.workspace_id, "principalId": r.session.principal_id,
            "runtimeEpoch": r.session.runtime_epoch, "revision": revision, "reset": reset, "progress": updates,
        });
        r.emitted = Instant::now();
        let event = Event::default().event("task-list").json_data(frame).ok()?;
        Some((Ok::<_, Infallible>(event), r))
    });
    Sse::new(stream).into_response()
}
