use super::now;
use huiyu_catalog::maintenance::fs;
use huiyu_contracts::control::{ControlOperationView, OperationStatus};
use huiyu_core::{
    config::Config,
    error::{ApiError, Result},
};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use std::time::Duration;

pub struct Journal {
    db: Connection,
    fault: Option<String>,
}
pub fn unavailable(message: impl Into<String>) -> ApiError {
    ApiError::new(503, "OPERATION_JOURNAL_UNAVAILABLE", message)
}
impl Journal {
    pub fn open(config: &Config) -> Result<Self> {
        let path = config.runtime_root.join("control-operations.sqlite");
        fs::ensure(&config.runtime_root).map_err(|e| unavailable(e.to_string()))?;
        for suffix in ["", "-journal", "-wal", "-shm"] {
            let candidate = std::path::PathBuf::from(format!("{}{suffix}", path.display()));
            fs::safe(&candidate, false, true).map_err(|e| unavailable(e.to_string()))?;
        }
        let db = Connection::open(path)?;
        db.busy_timeout(Duration::from_secs(2))?;
        let version: u32 = db.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        if version > 1 {
            return Err(unavailable("操作记录版本较新，请更新绘遇后再继续"));
        }
        // This connection owns the journal until shutdown. SQLite releases the
        // exclusive OS lock after a crash, so another runtime cannot recover
        // records while their original owner is still executing.
        db.execute_batch(
            "PRAGMA locking_mode=EXCLUSIVE; PRAGMA journal_mode=DELETE;
            PRAGMA synchronous=FULL; BEGIN EXCLUSIVE;
            CREATE TABLE IF NOT EXISTS operations(id TEXT PRIMARY KEY, body TEXT NOT NULL);
            PRAGMA user_version=1;
            COMMIT;",
        )?;
        let mut journal = Self { db, fault: None };
        let interrupted = {
            let mut query = journal.db.prepare(
                "SELECT body FROM operations WHERE json_extract(body,'$.status')='running'",
            )?;
            query
                .query_map([], |row| row.get::<_, String>(0))?
                .collect::<std::result::Result<Vec<_>, _>>()?
        };
        for body in interrupted {
            let mut operation: Value = serde_json::from_str(&body)?;
            operation["status"] = json!("failed");
            operation["finishedAt"] = json!(now());
            operation["interrupted"] = json!(true);
            operation["error"] =
                json!("运行时已中断，已完成文件保留；请确认原安装器已退出，再重新检查清单后重试。");
            operation["message"] = operation["error"].clone();
            journal.save(&operation, false)?;
        }
        Ok(journal)
    }
    pub fn get(&self, id: Option<&str>) -> Result<Option<Value>> {
        self.ready()?;
        let body: Option<String> = match id {
            Some(id) => self
                .db
                .query_row("SELECT body FROM operations WHERE id=?1", [id], |row| {
                    row.get(0)
                })
                .optional()?,
            None => self
                .db
                .query_row(
                    "SELECT body FROM operations WHERE COALESCE(json_extract(body,'$.dismissed'),0)!=1 ORDER BY rowid DESC LIMIT 1",
                    [],
                    |row| row.get(0),
                )
                .optional()?,
        };
        body.map(|body| {
            let value: Value = serde_json::from_str(&body)?;
            if value["id"].as_str().is_none_or(str::is_empty)
                || !matches!(
                    value["status"].as_str(),
                    Some("running" | "completed" | "failed")
                )
                || !value["kind"].is_string()
                || !value["startedAt"].is_u64()
            {
                return Err(unavailable("操作记录无法读取，原记录已保留"));
            }
            Ok(value)
        })
        .transpose()
    }
    fn ready(&self) -> Result<()> {
        match &self.fault {
            Some(message) => Err(unavailable(message)),
            None => Ok(()),
        }
    }
    pub fn save(&mut self, operation: &Value, insert: bool) -> Result<()> {
        self.ready()?;
        let id = operation["id"]
            .as_str()
            .ok_or_else(|| ApiError::invalid("缺少操作编号"))?;
        if insert && self.get(Some(id))?.is_some() {
            return Err(ApiError::new(
                409,
                "OPERATION_EXISTS",
                "此操作编号已提交，请读取原操作结果",
            ));
        }
        let result = self.db.execute(
            if insert {
                "INSERT INTO operations(id,body) VALUES(?1,?2)"
            } else {
                "UPDATE operations SET body=?2 WHERE id=?1"
            },
            params![id, serde_json::to_string(operation)?],
        );
        if !matches!(result, Ok(1)) {
            eprintln!("control operation journal: {result:?}");
            self.fault =
                Some("操作记录写入未确认，请保留当前窗口并检查磁盘；恢复前不能开始新操作。".into());
            return self.ready();
        }
        Ok(())
    }
}

pub fn begin(
    workspace: &std::path::Path,
    kind: &str,
    stages: &[&str],
    requested_id: Option<&str>,
) -> Result<Value> {
    let id = match requested_id {
        Some(id) => uuid::Uuid::parse_str(id)
            .map_err(|_| ApiError::invalid("操作编号无效"))?
            .to_string(),
        None => uuid::Uuid::new_v4().to_string(),
    };
    let op = serde_json::to_value(ControlOperationView {
        id,
        kind: kind.into(),
        label: kind.into(),
        workspace_path: Some(workspace.to_path_buf()),
        status: OperationStatus::Running,
        stage_index: 0,
        stages: stages.iter().copied().map(String::from).collect(),
        message: stages.first().copied().unwrap_or(kind).into(),
        started_at: now(),
        finished_at: 0,
        error: String::new(),
        cancel_allowed: None,
        cancelled: None,
        work_done: None,
        work_total: None,
    })?;
    Ok(op)
}

pub fn stage(operation: Option<&mut Value>, id: &Value, index: usize) {
    if let Some(op) = operation.filter(|op| op["id"] == id["id"]) {
        op["stageIndex"] = json!(index);
        op["message"] = op["stages"][index].clone();
        op["workDone"] = json!(0);
        op["workTotal"] = json!(0);
    }
}

pub fn progress(
    operation: Option<&mut Value>,
    id: &Value,
    done: u64,
    total: u64,
    message: impl FnOnce() -> String,
) {
    if let Some(op) = operation.filter(|op| op["id"] == id["id"] && op["status"] == "running") {
        op["workDone"] = json!(done.min(total));
        op["workTotal"] = json!(total);
        op["message"] = json!(message());
    }
}

pub fn finish(operation: Option<&mut Value>, id: &Value, cancelled: bool, error: Option<String>) {
    if let Some(op) = operation.filter(|op| op["id"] == id["id"]) {
        op["status"] = json!(if error.is_some() {
            "failed"
        } else {
            "completed"
        });
        op["finishedAt"] = json!(now());
        op["cancelled"] = json!(cancelled);
        op["error"] = json!(error.clone().unwrap_or_default());
        op["message"] = json!(error.unwrap_or("操作完成".into()));
    }
}
