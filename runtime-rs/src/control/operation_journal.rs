pub(super) use huiyu_control::operations::Journal;
use huiyu_control::operations::unavailable;
use super::*;

impl ControlService {
    pub(super) fn journal_operation(&self, id: Option<&str>) -> Result<Option<Value>> {
        let journal = self.operation_journal.lock().unwrap();
        journal
            .as_ref()
            .map_err(|e| unavailable(e.to_string()))?
            .get(id)
    }
    pub(super) fn persist_operation(&self, operation: &Value, insert: bool) -> Result<()> {
        let mut journal = self.operation_journal.lock().unwrap();
        journal
            .as_mut()
            .map_err(|e| unavailable(e.to_string()))?
            .save(operation, insert)
    }
    pub(super) fn publish_operation(&self, operation: Value) -> Result<()> {
        let mut state = self.state.lock().unwrap();
        if state
            .operation
            .as_ref()
            .is_none_or(|current| current["id"] != operation["id"])
        {
            return Err(ApiError::new(409, "OPERATION_CHANGED", "当前操作已改变"));
        }
        if let Err(error) = self.persist_operation(&operation, false) {
            if let Some(current) = state.operation.as_mut() {
                current["status"] = json!("failed");
                current["error"] = json!(error.message);
            }
            return Err(error);
        }
        state.operation = Some(operation);
        Ok(())
    }
    pub(super) fn dismiss_operation(&self, id: Option<&str>) -> Result<bool> {
        let mut state = self.state.lock().unwrap();
        let Some(current) = state.operation.as_ref() else {
            return Ok(false);
        };
        if let Some(requested) = id
            && current["id"].as_str() != Some(requested)
        {
            return Ok(false);
        }
        if current["status"] == "running" {
            return Err(ApiError::new(
                409,
                "OPERATION_RUNNING",
                "操作仍在进行中，请等待完成或先取消",
            ));
        }
        let mut dismissed = current.clone();
        dismissed["dismissed"] = json!(true);
        self.persist_operation(&dismissed, false)?;
        state.operation = None;
        state.operation_checkpoint = None;
        Ok(true)
    }
    pub(super) fn dismiss_stale_voice_operation(&self) {
        let stale_id = {
            let state = self.state.lock().unwrap();
            state.operation.as_ref().and_then(|op| {
                (op["status"] != "running"
                    && matches!(op["kind"].as_str(), Some("voice-start" | "voice-stop")))
                .then(|| op["id"].as_str().map(str::to_owned))
                .flatten()
            })
        };
        if let Some(id) = stale_id {
            let _ = self.dismiss_operation(Some(&id));
        }
    }
    pub(super) fn checkpoint_operation(&self, state: &mut ControlState, force: bool) {
        if !force
            && state
                .operation_checkpoint
                .is_some_and(|at| at.elapsed() < Duration::from_secs(1))
        {
            return;
        }
        let Some(operation) = &state.operation else {
            return;
        };
        if let Err(error) = self.persist_operation(operation, false) {
            eprintln!("control operation checkpoint: {error}");
            if let Some(cancel) = self.environment_cancel.lock().unwrap().as_ref() {
                cancel.cancel();
            }
        }
        state.operation_checkpoint = Some(Instant::now());
    }
}
