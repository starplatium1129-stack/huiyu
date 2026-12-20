mod accept;
mod history;
pub(super) mod inputs;
mod listing;
mod payload;
mod result_reference;
mod retry;
mod scopes;
pub(super) use payload::BODY as TASK_BODY;
pub(super) use payload::{Cache as PayloadCache, migrate as migrate_payloads};

pub use listing::RecoveryPage;
pub(super) use listing::recovery as read_recovery_page;
pub use result_reference::ResultReference;
pub(super) use result_reference::read as read_result_reference;
pub(super) use scopes::initialize;

pub(super) mod outputs;

use super::*;
use crate::task_contract::{
    DeliveryState, ResultState, TaskCommand, TaskKind, TaskPatch, TaskRecord, TaskStatus,
};
use canonical::stringify;
use rusqlite::{OptionalExtension, params};
use serde::Deserialize;

fn read(
    c: &Context,
    principal: &str,
    task_id: Option<&str>,
    request_key: Option<&str>,
) -> Result<Option<TaskRecord>> {
    // Decode borrowed text while the row is alive. Keep JSON failures separate
    // from SQLite errors so malformed task JSON retains its request error.
    let decode =
        |row: &rusqlite::Row<'_>| -> rusqlite::Result<(serde_json::Result<TaskRecord>, String)> {
            Ok((serde_json::from_str(text_column(row, 0)?), row.get(1)?))
        };
    let row = if let Some(id) = task_id {
        c.db.prepare_cached("SELECT record_json,(SELECT token FROM task_payloads p WHERE p.task_id=tasks.task_id) FROM tasks WHERE principal_id=? AND task_id=?")?
            .query_row(params![principal, id], decode)
            .optional()?
    } else {
        c.db.prepare_cached("SELECT record_json,(SELECT token FROM task_payloads p WHERE p.task_id=tasks.task_id) FROM tasks WHERE principal_id=? AND request_key=?")?
            .query_row(params![principal, request_key.unwrap_or("")], decode)
            .optional()?
    };
    row.map(|(decoded, token)| {
        let mut task = decoded?;
        payload::hydrate(c, &mut task, &token)?;
        task.runtime_epoch = c.epoch.clone();
        Ok(task)
    })
    .transpose()
}
fn require(c: &Context, principal: &str, task_id: &str) -> Result<TaskRecord> {
    read(c, principal, Some(task_id), None)?
        .ok_or_else(|| ApiError::new(404, "TASK_NOT_FOUND", "Task does not exist"))
}
pub(super) enum RecordKey {
    Id(String),
    Request(String),
}
// Runtime consumers already use TaskRecord; keep JSON at the external boundary.
pub(super) fn read_record(
    c: &Context,
    principal: &str,
    key: &RecordKey,
) -> Result<Option<TaskRecord>> {
    c.check_cancel()?;
    if principal.is_empty() {
        return Err(ApiError::new(
            401,
            "UNAUTHORIZED",
            "Desktop principal is required",
        ));
    }
    match key {
        RecordKey::Id(id) => read(c, principal, Some(id), None),
        RecordKey::Request(key) => read(c, principal, None, Some(key)),
    }
}
fn write(c: &Context, task: TaskRecord) -> Result<Value> {
    Ok(write_record(c, task)?.into_value()?)
}
fn write_record(c: &Context, mut task: TaskRecord) -> Result<TaskRecord> {
    // Older clients could mark an empty queue slot as saved. Only repair
    // provably unsubmitted native work, never a real receipt or discard.
    if task.unsubmitted_native()
        && matches!(task.delivery_state, DeliveryState::Seen | DeliveryState::Saved)
    {
        task.delivery_state = DeliveryState::Unseen;
    }
    // The cancellation fence won before dispatch. A parked job no longer needs
    // confirmation, even if a stale recovery observation retries its CAS.
    if task.cancelled_before_submission() {
        task.recovery_state = crate::task_contract::RecoveryState::Normal;
        task.error_code = None;
        task.metadata.remove("nativeManualResume");
    }
    task.revision = c.next_revision()?;
    task.updated_at = now() as u64;
    task.runtime_epoch = c.epoch.clone();
    let provider = task.provider.clone();
    let settled = task.upstream_settled;
    let id = task.task_id.clone();
    payload::persist(c, &task)?;
    c.db.prepare_cached(
        "UPDATE tasks SET provider=?,upstream_settled=?,record_json=? WHERE task_id=?",
    )?
    .execute(params![provider, settled, payload::hot(&mut task)?, id])?;
    c.task_journal.record(&task.principal_id, task.revision);
    Ok(task)
}

pub(super) fn read_revision(c: &Context, principal: &str, task_id: &str) -> Result<Option<i64>> {
    c.check_cancel()?;
    if principal.is_empty() {
        return Err(ApiError::new(
            401,
            "UNAUTHORIZED",
            "Desktop principal is required",
        ));
    }
    // CAS admission needs one scalar. The actual patch still requires and
    // validates the complete TaskRecord inside its write transaction.
    let scalar = c.db.prepare_cached("SELECT json_extract(record_json,'$.revision') FROM tasks WHERE principal_id=? AND task_id=?")?
        .query_row(params![principal, task_id], |row| row.get(0)).optional();
    match scalar {
        Ok(value) => Ok(value),
        // A malformed revision/JSON must retain the full reader's Serde error,
        // rather than becoming a SQLite type error and a storage-unavailable reply.
        Err(_) => {
            read(c, principal, Some(task_id), None).map(|task| task.map(|task| task.revision))
        }
    }
}

pub(super) fn execute(c: &mut Context, principal: &str, command: &Value) -> Result<Value> {
    let kind = string(command, "kind")?;
    if kind.starts_with("task.result.import.") {
        return result_reference::import(c, principal, command);
    }
    if kind.starts_with("task.input.") {
        return inputs::execute(c, principal, command);
    }
    if kind.starts_with("task.result.") {
        return outputs::execute(c, principal, command);
    }
    if kind == "task.legacy-history" {
        return history::read(c, principal);
    }
    if kind == "task.getMany" {
        c.check_cancel()?;
        if principal.is_empty() {
            return Err(ApiError::new(
                401,
                "UNAUTHORIZED",
                "Desktop principal is required",
            ));
        }
        let ids = command
            .get("taskIds")
            .and_then(Value::as_array)
            .ok_or_else(|| invalid("taskIds must be an array"))?;
        if ids.len() > 256 {
            return Err(invalid("taskIds exceeds batch limit"));
        }
        let task_ids = ids
            .iter()
            .map(|item| {
                item.as_str()
                    .ok_or_else(|| invalid("taskIds entries must be strings"))
            })
            .collect::<Result<Vec<_>>>()?;
        return listing::read_summaries(c, principal, &task_ids);
    }
    let command =
        TaskCommand::deserialize(command).map_err(|_| invalid("Invalid task command fields"))?;
    execute_command(c, principal, command)
}
pub(super) fn execute_command(
    c: &mut Context,
    principal: &str,
    command: TaskCommand,
) -> Result<Value> {
    c.check_cancel()?;
    if principal.is_empty() {
        return Err(ApiError::new(
            401,
            "UNAUTHORIZED",
            "Desktop principal is required",
        ));
    }
    if !command.is_read() {
        c.writer()?;
    }
    match command {
        read @ (TaskCommand::Get { .. } | TaskCommand::List { .. }) => query(c, principal, read),
        TaskCommand::Accept { record, retry_of } => {
            accept::accept(c, principal, *record, retry_of.as_deref())
        }
        TaskCommand::Patch {
            task_id,
            expected_revision,
            patch: change,
        } => Ok(patch_record(c, principal, &task_id, expected_revision, *change)?.into_value()?),
        TaskCommand::ResumeNative { task_id, expected_revision } => {
            accept::resume_native(c, principal, &task_id, expected_revision)
        }
        TaskCommand::Cancel { request_key } => cancel(c, principal, &request_key),
        TaskCommand::RetireWebui { task_id } => resolve_webui(c, principal, &task_id, None),
        TaskCommand::ResolveWebui {
            task_id,
            expected_revision,
            upstream_stopped,
        } => {
            if !upstream_stopped || expected_revision < 0 {
                return Err(invalid(
                    "Explicit WebUI stop confirmation and revision are required",
                ));
            }
            resolve_webui(c, principal, &task_id, Some(expected_revision))
        }
    }
}

pub(super) fn query(c: &Context, principal: &str, command: TaskCommand) -> Result<Value> {
    c.check_cancel()?;
    if principal.is_empty() {
        return Err(ApiError::new(401, "UNAUTHORIZED", "Desktop principal is required"));
    }
    match command {
        TaskCommand::Get { task_id, summary: true, .. } => listing::read_summary(
            c,
            principal,
            task_id.as_deref().ok_or_else(|| invalid("Task summary requires taskId"))?,
        ),
        TaskCommand::Get { task_id, request_key, .. } => Ok(
            read(c, principal, task_id.as_deref(), request_key.as_deref())?
                .map(TaskRecord::into_value)
                .transpose()?
                .unwrap_or(Value::Null),
        ),
        TaskCommand::List { query } => listing::read(c, principal, query),
        _ => Err(invalid("A task read command is required")),
    }
}
pub(super) fn patch_record(
    c: &mut Context,
    principal: &str,
    id: &str,
    expected_revision: i64,
    mut patch: TaskPatch,
) -> Result<TaskRecord> {
    c.check_cancel()?;
    if principal.is_empty() {
        return Err(ApiError::new(
            401,
            "UNAUTHORIZED",
            "Desktop principal is required",
        ));
    }
    c.writer()?;
    c.transaction(|c| {
        let mut task = require(c, principal, id)?;
        let mut changed = false;
        if task.revision != expected_revision {
            return Err(conflict("REVISION_CONFLICT", "Task revision changed"));
        }
        // Check cancellation and persist submission intent in the same transaction.
        if patch.submission_intent_at.flatten().is_some() {
            if task.cancel_requested_at.is_some() || task.upstream_settled {
                return Err(ApiError::new(
                    499,
                    "CANCELLED",
                    "Task was cancelled or already settled before submission",
                ));
            }
            if task.submission_intent_at.is_some() && task.kind != TaskKind::Batch {
                return Err(conflict(
                    "TASK_SUBMISSION_REPLAY",
                    "An existing submission intent cannot be repeated",
                ));
            }
        }
        if patch
            .delivery_state
            .is_some_and(|delivery| delivery < task.delivery_state)
        {
            patch.delivery_state = None;
        }
        // Delivery is monotone. A premature acknowledgement would hide a
        // future result from the inbox, even across a restart. A partial
        // result may be viewed, but not acknowledged on behalf of its siblings.
        if let Some(state @ (DeliveryState::Seen | DeliveryState::Saved)) = patch.delivery_state
            && state > task.delivery_state
            && (task.result_refs.is_empty()
                || (state == DeliveryState::Saved && task.result_state != ResultState::Available))
        {
            return Err(conflict(
                "TASK_DELIVERY_UNAVAILABLE",
                "任务结果尚未保存完成，请稍后再确认接收",
            ));
        }
        if patch.delivery_state == Some(DeliveryState::Discarded)
            && task.delivery_state != DeliveryState::Discarded
        {
            if !task.upstream_settled || task.result_state != ResultState::Available {
                return Err(conflict(
                    "TASK_DISCARD_UNSAFE",
                    "Only settled available results can be discarded",
                ));
            }
            c.db.execute(
                "DELETE FROM media_refs WHERE owner_kind='task-result' AND owner_id=?",
                [&task.task_id],
            )?;
            outputs::discard(c, &task.task_id)?;
            task.result_refs.clear();
            task.result_state = ResultState::Unavailable;
            changed = true;
        }
        if task.delivery_state == DeliveryState::Discarded {
            patch.delivery_state = None;
        }
        if task.status.terminal()
            && task.upstream_settled
            && patch.status.is_some_and(|status| status != task.status)
        {
            patch.status = None;
        }
        // CAS retries can replay an observation taken before cancellation or
        // completion. A settled task must not block admission again.
        if task.upstream_settled && patch.upstream_settled == Some(false) {
            patch.upstream_settled = None;
        }
        // A collection commit can win the CAS race after an observation found
        // no outputs. Retrying that observation cannot hide durable results.
        // Explicit discard above already clears the references and state.
        if task.result_state == ResultState::Available
            && patch.result_state == Some(ResultState::Unavailable)
        {
            patch.result_state = None;
        }
        if task.cancel_requested_at.is_some_and(|time| time != 0)
            && !task.status.terminal()
            && patch.status.is_some_and(|status| {
                !matches!(status, TaskStatus::Cancelled | TaskStatus::Cancelling)
            })
        {
            // A cancellation can win the CAS after the watcher's final read.
            // Keep its intent AND the provider's terminal acknowledgement: the
            // watcher retires on settlement, so there may be no later poll.
            let settled = patch.upstream_settled == Some(true)
                && patch.status.is_some_and(TaskStatus::terminal);
            patch.status = Some(if settled {
                TaskStatus::Cancelled
            } else {
                TaskStatus::Cancelling
            });
        }
        // submission_intent_at is write-once: a stale CAS retry cannot erase a committed intent.
        if task.submission_intent_at.is_some() && patch.submission_intent_at == Some(None) {
            patch.submission_intent_at = None;
        }
        // Final monotonicity guard: never commit upstream_settled=true with a non-terminal status.
        let next_status = patch.status.unwrap_or(task.status);
        if patch.upstream_settled == Some(true) && !next_status.terminal() {
            patch.upstream_settled = None;
        }
        // Close only an interrupted manga copy from a previous queue. Drop
        // its uncommitted upload leases in this same transaction, preserving
        // every committed page or line and all retry inputs.
        if !task.upstream_settled
            && patch.upstream_settled == Some(true)
            && matches!(next_status, TaskStatus::Failed | TaskStatus::Cancelled)
            && task
                .native_queue_epoch()
                .is_some_and(|epoch| epoch != c.epoch)
            && matches!(
                task.result_state,
                ResultState::Collecting | ResultState::Available
            )
            && task
                .manga_result_count()
                .is_some_and(|count| task.result_refs.len() < count as usize)
        {
            outputs::discard(c, &task.task_id)?;
            patch.result_state = Some(if task.result_refs.is_empty() {
                ResultState::Unavailable
            } else {
                ResultState::Available
            });
        }
        if let (Some(current), Some(Some(next))) = (&task.upstream_id, &patch.upstream_id)
            && !current.is_empty()
            && !next.is_empty()
            && current != next
        {
            return Err(conflict(
                "TASK_UPSTREAM_CONFLICT",
                "Upstream identity cannot be replaced",
            ));
        }
        changed |= replace(&mut task.status, patch.status);
        changed |= replace(&mut task.recovery_state, patch.recovery_state);
        changed |= replace(&mut task.upstream_id, patch.upstream_id);
        changed |= replace(&mut task.provider, patch.provider);
        changed |= replace(&mut task.provider_fingerprint, patch.provider_fingerprint);
        changed |= replace(&mut task.submission_intent_at, patch.submission_intent_at);
        changed |= replace(
            &mut task.submission_observed_at,
            patch.submission_observed_at,
        );
        changed |= replace(&mut task.upstream_settled, patch.upstream_settled);
        changed |= replace(&mut task.result_state, patch.result_state);
        changed |= replace(&mut task.delivery_state, patch.delivery_state);
        changed |= replace(&mut task.error_code, patch.error_code);
        if let Some(value) = patch.metadata {
            for (key, value) in value {
                if task.metadata.get(&key) != Some(&value) {
                    task.metadata.insert(key, value);
                    changed = true;
                }
            }
        }
        changed |= replace(&mut task.checkpoint, patch.checkpoint);
        changed |= replace(&mut task.input, patch.input);
        // Writer, CAS, cancellation and submission checks still apply.
        // Compare only supplied fields after normalization; polling must not clone
        // frozen inputs or checkpoints just to discover that nothing changed.
        if !changed {
            return Ok(task);
        }
        write_record(c, task)
    })
}
fn replace<T: PartialEq>(current: &mut T, change: Option<T>) -> bool {
    if let Some(value) = change
        && *current != value
    {
        *current = value;
        true
    } else {
        false
    }
}
/// Fence a Studio task in the same transaction that acknowledges run cancel.
/// A task with a committed provider intent must still go through the live
/// dispatcher, which signals the provider and waits for settlement.
pub(super) fn cancel_studio_before_submission(
    c: &Context,
    principal: &str,
    request_key: &str,
    run: &Value,
    frame: Option<&Value>,
) -> Result<()> {
    let task = read(c, principal, None, Some(request_key))?;
    if !TaskRecord::studio_binding_valid(task.as_ref(), run, frame)
        || task
            .as_ref()
            .is_some_and(|task| task.submission_intent_at.is_some() || task.upstream_settled)
    {
        return Ok(());
    }
    let at = now();
    c.db.execute(
        "INSERT OR IGNORE INTO task_cancel_intents VALUES(?,?,?)",
        params![principal, request_key, at],
    )?;
    if let Some(mut task) = task {
        task.cancel_requested_at.get_or_insert(at as u64);
        task.status = TaskStatus::Cancelled;
        task.upstream_settled = true;
        write_record(c, task)?;
    }
    Ok(())
}

fn cancel(c: &mut Context, principal: &str, request_key: &str) -> Result<Value> {
    if request_key.is_empty() || request_key.len() > 200 {
        return Err(invalid("Invalid task request key"));
    }
    c.transaction(|c| {
        c.db.execute(
            "INSERT OR IGNORE INTO task_cancel_intents VALUES(?,?,?)",
            params![principal, request_key, now()],
        )?;
        let Some(mut task) = read(c, principal, None, Some(request_key))? else {
            return Ok(Value::Null);
        };
        let submitted = task.submission_intent_at.is_some_and(|time| time != 0);
        if task.upstream_settled
            || (submitted
                && task.cancel_requested_at.is_some()
                && task.status == TaskStatus::Cancelling)
        {
            if task.cancelled_before_submission()
                && task.recovery_state != crate::task_contract::RecoveryState::Normal
            {
                return write(c, task);
            }
            return Ok(task.into_value()?);
        }
        task.cancel_requested_at.get_or_insert(now() as u64);
        task.status = if submitted {
            TaskStatus::Cancelling
        } else {
            TaskStatus::Cancelled
        };
        if !submitted {
            task.upstream_settled = true;
        }
        write(c, task)
    })
}

fn resolve_webui(
    c: &mut Context,
    principal: &str,
    id: &str,
    confirmation_revision: Option<i64>,
) -> Result<Value> {
    c.transaction(|c| {
        let mut task = require(c, principal, id)?;
        if !task.is_legacy_webui() {
            return Err(conflict(
                "TASK_RESOLUTION_UNSAFE",
                "Only legacy WebUI tasks can be released",
            ));
        }
        let settled = task.upstream_settled && task.status.terminal();
        if let Some(revision) = confirmation_revision {
            // A lost confirmation response or a concurrent startup recovery can be replayed.
            let released = task.metadata.get("webuiRelease").is_some_and(|receipt| {
                (receipt["confirmedBy"] == principal || receipt["evidence"] == "provider-retired")
                    && (receipt["expectedRevision"] == revision || task.revision == revision)
            });
            if settled && released {
                return Ok(task.into_value()?);
            }
            if task.revision != revision {
                return Err(conflict(
                    "REVISION_CONFLICT",
                    "Task revision changed; read it again before confirming",
                ));
            }
            if settled {
                return Err(conflict("TASK_RESOLUTION_UNSAFE", "Task is already settled"));
            }
        } else if settled {
            return Ok(task.into_value()?);
        }
        let mut receipt = json!({
            "expectedRevision": task.revision, "previousStatus": task.status,
            "previousErrorCode": task.error_code, "evidence": "provider-retired"
        });
        if confirmation_revision.is_some() {
            receipt["confirmedBy"] = json!(principal);
            receipt["confirmedAt"] = json!(now());
            receipt["evidence"] = json!("user-confirmation");
        }
        task.metadata.insert("webuiRelease".into(), receipt);
        if !task.status.terminal() {
            let cancelling = task.status == TaskStatus::Cancelling || task.cancel_requested_at.is_some();
            task.status = if cancelling {
                TaskStatus::Cancelled
            } else if task.result_state == ResultState::Available {
                TaskStatus::Succeeded
            } else {
                TaskStatus::Failed
            };
        }
        task.recovery_state = crate::task_contract::RecoveryState::Normal;
        task.upstream_settled = true;
        if task.status != TaskStatus::Succeeded {
            let code = if confirmation_revision.is_some() {
                "WEBUI_STOP_CONFIRMED"
            } else {
                "WEBUI_RETIRED"
            };
            task.error_code = Some(code.into());
        }
        if task.result_state != ResultState::Available {
            task.result_state = ResultState::Unavailable;
        }
        write(c, task)
    })
}
