use super::*;
pub(in crate::storage) mod commit;

pub(super) fn execute(c: &mut Context, principal: &str, command: &Value) -> Result<Value> {
    let id = string(command, "taskId")?;
    let task = result_task(c, principal, id)?;
    let kind = string(command, "kind")?;
    if kind == "task.result.prepare" {
        return prepare(c, task, &command["media"]);
    }
    Err(invalid("Unknown task result command"))
}

fn result_task(c: &Context, principal: &str, id: &str) -> Result<TaskRecord> {
    let task = require(c, principal, id)?;
    if task.delivery_state == DeliveryState::Discarded {
        return Err(conflict(
            "TASK_RESULT_DISCARDED",
            "This task result was discarded",
        ));
    }
    Ok(task)
}

fn output_index(index: Option<u64>) -> Result<i64> {
    index
        .filter(|index| *index <= 9_007_199_254_740_991)
        .map(|index| index as i64)
        .ok_or_else(|| invalid("Invalid output index"))
}

pub(in crate::storage) fn prepare_chunk(
    c: &Context,
    principal: &str,
    command: &Value,
) -> Result<upload::Prepared> {
    let task = result_task(c, principal, string(command, "taskId")?)?;
    let index = output_index(command["index"].as_u64())?;
    let id = task.task_id.as_str();
    let (body, committed): (String, bool) =
        c.db.prepare_cached(
            "SELECT media_json,committed FROM task_outputs WHERE task_id=? AND output_index=?",
        )?
        .query_row(params![id, index], |r| Ok((r.get(0)?, r.get(1)?)))
        .optional()?
        .ok_or_else(|| conflict("TASK_RESULT_MISSING", "Result was not prepared"))?;
    let media: Value = serde_json::from_str(&body)?;
    let key = canonical::digest(format!("task:{id}:{index}"));
    if committed {
        return Ok(upload::Prepared::Complete(json!({"offset":media["bytes"]})));
    }
    Ok(upload::Chunk::new(key, media, false, json!({})))
}

pub(super) fn discard(c: &Context, id: &str) -> Result<()> {
    let pending =
        c.db.prepare("SELECT output_index FROM task_outputs WHERE task_id=? AND committed=0")?
            .query_map([id], |row| row.get::<_, i64>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
    for index in pending {
        let key = canonical::digest(format!("task:{id}:{index}"));
        c.db.execute(
            "DELETE FROM leases WHERE id=? AND kind='task-result'",
            [key],
        )?;
    }
    Ok(())
}

// Available means at least one durable shot, not that every batch slot is
// closed. Only an unsettled batch can collect another shot; once completed,
// the sole new output is the concat of an intact, successful sequence.
fn check_batch_slot(task: &TaskRecord, index: u64) -> Result<()> {
    let allowed = task.batch_shot_count().is_some_and(|count| {
        if index < count {
            return !task.upstream_settled
                && !task.status.terminal()
                && !task.result_refs.iter().any(|item| item.index == index);
        }
        index == count
            && count >= 2
            && task.upstream_settled
            && task.status == TaskStatus::Succeeded
            && task.cancel_requested_at.is_none()
            && task.result_refs.len() == count as usize
            && (0..count).all(|i| task.result_refs.iter().any(|item| item.index == i))
    });
    if allowed {
        return Ok(());
    }
    Err(conflict("TASK_RESULT_SETTLED", "Batch output slot is unavailable"))
}

fn prepare(c: &mut Context, task: TaskRecord, media: &Value) -> Result<Value> {
    let id = task.task_id.clone();
    let index = media["index"]
        .as_i64()
        .filter(|index| (0..=9_007_199_254_740_991).contains(index))
        .ok_or_else(|| invalid("Invalid task output index"))?;
    media::validate(media)?;
    if media["alias"] != format!("task-{id}-{index}") {
        return Err(conflict("MEDIA_INVALID", "Invalid task result identity"));
    }
    let existing: Option<(String, bool)> =
        c.db.query_row(
            "SELECT media_json,committed FROM task_outputs WHERE task_id=? AND output_index=?",
            params![id, index],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let encoded = stringify(media);
    if existing.as_ref().is_some_and(|(body, _)| body != &encoded) {
        return Err(conflict(
            "TASK_RESULT_CONFLICT",
            "Task output identity changed",
        ));
    }
    if existing.as_ref().is_some_and(|(_, committed)| *committed) {
        return Ok(json!({"offset": media["bytes"]}));
    }
    if task.kind == TaskKind::Batch {
        check_batch_slot(&task, index as u64)?;
    } else if task.result_state == ResultState::Available
        || (task.upstream_settled && task.status != TaskStatus::Succeeded)
    {
        return Err(conflict(
            "TASK_RESULT_SETTLED",
            "Cannot prepare new outputs after task results are available or settled",
        ));
    }
    let key = canonical::digest(format!("task:{id}:{index}"));
    c.transaction(|c| {
        c.db.execute(
            "INSERT OR IGNORE INTO task_outputs VALUES(?,?,?,0)",
            params![id, index, encoded],
        )?;
        c.db.execute(
            "INSERT OR IGNORE INTO leases(id,kind,hash,created_at) VALUES(?,'task-result',?,?)",
            params![key, string(media, "sha256")?, now()],
        )?;
        // Leave completed shots readable if another write is interrupted.
        // The appended reference advances the task revision at commit.
        if task.result_state != ResultState::Available {
            let mut task = task;
            task.result_state = ResultState::Collecting;
            write_record(c, task)?;
        }
        Ok(json!({"offset": media::uploaded(c, &key, media)?}))
    })
}
