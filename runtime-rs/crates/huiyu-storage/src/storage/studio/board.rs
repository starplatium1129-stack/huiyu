//! One read-only WAL snapshot for the two histories shown on the director's board.
use super::*;
use serde_json::value::{RawValue, to_raw_value};

pub struct StudioVideoBoard {
    pub runs: Vec<Box<RawValue>>,
    pub exports: Box<RawValue>,
    pub pending_runs: bool,
    pub pending_exports: bool,
    // Only ledger identities and states. A preview or progress value belongs
    // to a live worker, not a durable snapshot, and must never enter the cache.
    pub active: Vec<(usize, Value)>,
}

pub(in crate::storage) struct BoardCache {
    version: i64,
    project: String,
    principal: String,
    board: Arc<StudioVideoBoard>,
}

impl Storage {
    pub async fn studio_video_board(
        &self,
        project: &str,
        principal: &str,
    ) -> Result<Arc<StudioVideoBoard>> {
        if principal.is_empty() {
            return Err(ApiError::new(
                401,
                "UNAUTHORIZED",
                "Desktop principal is required",
            ));
        }
        let (project, principal) = (project.to_owned(), principal.to_owned());
        self.read(move |c| {
            // data_version is meaningful only on the same connection. Each
            // read-only Context is scoped to one workspace/epoch; read() has
            // already pinned the transaction and checked the writer epoch.
            // Even progress writes that don't bump the workspace revision
            // invalidate both lists together.
            let version = c
                .db
                .prepare_cached("PRAGMA main.data_version")?
                .query_row([], |row| row.get::<_, i64>(0))?;
            if let Some(hit) = c.studio_board.borrow().as_ref()
                && hit.version == version
                && hit.project == project
                && hit.principal == principal
            {
                return Ok(hit.board.clone());
            }
            c.studio_board.replace(None);
            let board = Arc::new(read_board(c, &project, &principal)?);
            // One bounded entry per reader. Larger projects still return the
            // complete history; never retain them just to accelerate polling.
            if board.runs.len() <= 4096
                && board.active.len() <= 64
                && board.exports.get().len()
                    + board.runs.iter().map(|row| row.get().len()).sum::<usize>()
                    <= 2 * 1024 * 1024
            {
                c.studio_board.replace(Some(BoardCache {
                    version,
                    project,
                    principal,
                    board: board.clone(),
                }));
            }
            Ok(board)
        })
        .await
    }
}

fn pending(row: &Value) -> bool {
    matches!(row["status"].as_str(), Some("queued" | "running"))
}

fn active_task(run: &Value) -> Option<&str> {
    let child = run["preparation"]["tasks"].as_array().and_then(|children| {
        children
            .iter()
            .find(|r| r["status"] == "running" && r["awaitingCheck"] != true)
    });
    child.and_then(|r| r["taskId"].as_str()).or_else(|| {
        (run["status"] == "running" && run["awaitingCheck"] != true)
            .then(|| run["taskId"].as_str())
            .flatten()
    })
}

fn read_board(c: &Context, project: &str, principal: &str) -> Result<StudioVideoBoard> {
    // Reuse the public projections, including all field removals and ordering.
    // Encode parsed JSON only; never forward raw SQLite text as a response.
    let rows = video::read_command(
        c,
        principal,
        &json!({"kind":"studio.videoList","projectId":project}),
    )?;
    let exports = exports::read_command(
        c,
        principal,
        &json!({"kind":"studio.exportList","projectId":project}),
    )?;
    let rows = rows.as_array().ok_or_else(unavailable)?;
    let mut runs = Vec::with_capacity(rows.len());
    let mut active = Vec::new();
    for (index, row) in rows.iter().enumerate() {
        c.check_cancel()?;
        if let Some(id) = active_task(row)
            && let Some(task) = tasks::read_record(c, principal, &tasks::RecordKey::Id(id.into()))?
        {
            // Keep only the fields needed to look up live progress; never
            // retain the task recipe, checkpoint or private inputs here.
            active.push((
                index,
                json!({
                    "taskId": task.task_id, "kind": task.kind, "status": task.status,
                    "recoveryState": task.recovery_state, "upstreamSettled": task.upstream_settled
                }),
            ));
        }
        runs.push(to_raw_value(row)?);
    }
    Ok(StudioVideoBoard {
        runs,
        exports: to_raw_value(&exports)?,
        pending_runs: rows.iter().any(pending),
        pending_exports: exports
            .as_array()
            .ok_or_else(unavailable)?
            .iter()
            .any(pending),
        active,
    })
}
