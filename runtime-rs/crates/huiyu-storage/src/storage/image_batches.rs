use super::*;
use rusqlite::{OptionalExtension, params};

const RECOVERY_LIMIT: usize = 100;
const RECOVERY_ITEM: &str = "json_object('id',id,'state',json_extract(body,'$.state'))";

// Recovery scans historical plans on the first task-center read. Keep each
// job binary between the iterator and json_extract instead of rendering and
// reparsing it. Persisted plans remain text, including on older SQLite builds.
fn recoverable(db: &Connection) -> &'static str {
    static FILTER: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    FILTER.get_or_init(|| {
        let each = if db.prepare("SELECT value FROM jsonb_each('[]')").is_ok() {
            "jsonb_each"
        } else {
            "json_each"
        };
        format!(
            "(json_extract(body,'$.state') IN ('running','cancelling') OR EXISTS(\
             SELECT 1 FROM {each}(body,'$.jobs') j \
             WHERE json_extract(j.value,'$.status') IN ('accepted','running')))"
        )
    })
}

fn refresh_recovery(c: &mut Context, principal: &str, id: &str) {
    let Some((owner, plans)) = c.image_batch_recovery.as_mut() else {
        return;
    };
    if owner != principal {
        return;
    }
    let Some(items) = plans.as_array_mut().filter(|items| items.len() < RECOVERY_LIMIT) else {
        // A full page may hide another recoverable plan. Only SQLite can tell
        // which plan replaces an item that leaves the page on its new revision.
        c.image_batch_recovery = None;
        return;
    };
    let updated = (|| -> Result<Option<Value>> {
        let filter = recoverable(&c.db);
        let mut statement = c.db.prepare_cached(&format!(
            "SELECT {RECOVERY_ITEM} FROM image_batch_plans WHERE id=?1 AND principal=?2 AND {filter}"
        ))?;
        let row = statement
            .query_row(params![id, principal], |row| row.get::<_, String>(0))
            .optional()?;
        row.map(|text| serde_json::from_str(&text).map_err(Into::into)).transpose()
    })();
    match updated {
        Ok(item) => {
            items.retain(|entry| entry["id"] != id);
            // The only changed plan has the newest committed revision.
            items.extend(item);
        }
        // The mutation was already committed. A failed cache refresh must
        // never turn a successful write into an ambiguous acknowledgement.
        Err(_) => c.image_batch_recovery = None,
    }
}

pub(super) fn read_command(c: &Context, principal: &str, command: &Value) -> Result<Value> {
    let kind = string(command, "kind")?;
    let id = string(command, "id")?;
    if uuid::Uuid::parse_str(id).is_err() {
        return Err(invalid("Invalid image batch identity"));
    }
    if kind == "imageBatch.get" {
        return read(c, principal, id);
    }
    if kind == "imageBatch.input" {
        let body: String = c.db.query_row("SELECT i.body FROM image_batch_inputs i JOIN image_batch_plans p ON p.id=i.batch_id WHERE p.id=? AND p.principal=? AND i.job_index=?",
            params![id,principal,command["index"].as_i64().filter(|index| *index >= 0).ok_or_else(|| invalid("Invalid batch index"))?], |row| row.get(0))?;
        return Ok(serde_json::from_str(&body)?);
    }
    Err(invalid("Unknown image batch command"))
}
pub(super) fn execute(c: &mut Context, principal: &str, command: &Value) -> Result<Value> {
    let kind = string(command, "kind")?;
    if kind == "imageBatch.list" {
        if let Some((owner, plans)) = &c.image_batch_recovery
            && owner == principal
        {
            return Ok(plans.clone());
        }
        // Recovery needs IDs; portable activation additionally reads state.
        // Keep complete job arrays inside SQLite and reuse this bounded list
        // between batch writes, including empty task-center delta polls.
        let plans = {
            let filter = recoverable(&c.db);
            let mut statement = c.db.prepare_cached(&format!(
                "SELECT {RECOVERY_ITEM} FROM image_batch_plans WHERE principal=? AND {filter} ORDER BY revision LIMIT {RECOVERY_LIMIT}"
            ))?;
            let mut rows = statement.query([principal])?;
            let mut plans = Vec::new();
            while let Some(row) = rows.next()? {
                c.check_cancel()?;
                plans.push(serde_json::from_str(text_column(row, 0)?)?);
            }
            Value::Array(plans)
        };
        c.image_batch_recovery = Some((principal.into(), plans.clone()));
        return Ok(plans);
    }
    if matches!(kind, "imageBatch.get" | "imageBatch.input") {
        return read_command(c, principal, command);
    }
    let id = string(command, "id")?;
    if uuid::Uuid::parse_str(id).is_err() {
        return Err(invalid("Invalid image batch identity"));
    }
    c.writer()?;
    let mut wrote = false;
    let outcome = c.transaction(|c| {
        let mut plan = read(c, principal, id)?;
        if kind == "imageBatch.create" {
            if !plan.is_null() {
                if plan["origin"] == "companion-chat" {
                    if command["plan"]["origin"] == "companion-chat"
                        && (plan["companionIntent"].is_string() && plan["companionIntent"] == command["plan"]["companionIntent"]
                            || plan["cancelRequested"] == true && plan["companionIntent"].is_null()) {
                        return Ok(plan);
                    }
                    return Err(conflict("BATCH_KEY_CONFLICT", "Batch identity belongs to another plan"));
                }
                let fingerprint: String = c.db.query_row("SELECT fingerprint FROM image_batch_sources WHERE id=?",[id],|row|row.get(0))?;
                if fingerprint != canonical::fingerprint(&command["plan"]) { return Err(conflict("BATCH_KEY_CONFLICT", "Batch identity belongs to another plan")); }
                return Ok(plan);
            }
            let source = &command["plan"];
            let companion = source["origin"] == "companion-chat";
            if source["version"] != 1 || source["runtimeOwned"] != true || source["engine"] != "anima"
                || source["createdAt"].as_u64().is_none()
                || source["owner"]["kind"] != "workspace" || source["owner"]["workspaceId"] != c.workspace_id
                || source["owner"]["principalId"] != principal {
                return Err(invalid("Invalid batch workspace or version"));
            }
            let targets = source["targets"].as_array().ok_or_else(|| invalid("Missing batch targets"))?;
            let mut target_ids = std::collections::HashSet::new();
            for target in targets {
                if !target["id"].as_str().is_some_and(|id| !id.is_empty() && target_ids.insert(id))
                    || !target["title"].is_string() || !matches!(target["kind"].as_str(),Some("scene"|"character")) {
                    return Err(invalid("Invalid batch target"));
                }
            }
            let jobs = source["jobs"].as_array().filter(|jobs| !jobs.is_empty() && jobs.len() <= if companion { 16 } else { 200 }).ok_or_else(|| invalid("Invalid batch size"))?;
            let mut keys = std::collections::HashSet::new();
            let mut job_ids = std::collections::HashSet::new();
            for job in jobs {
                if !job["requestKey"].as_str().is_some_and(|key| !key.is_empty() && key.len() <= 160 && keys.insert(key))
                    || !job["id"].as_str().is_some_and(|id| uuid::Uuid::parse_str(id).is_ok() && job_ids.insert(id))
                    || !job["sceneId"].as_str().is_some_and(|id| target_ids.contains(id))
                    || job["seed"].as_i64().is_none() || !job["variant"].as_u64().is_some_and(|index| index < if companion { 8 } else { 3 })
                    || !(matches!(job["snapshot"]["engine"].as_str(), Some("anima" | "krea2"))
                        || companion && matches!(job["snapshot"]["engine"].as_str(), Some("qwen-image" | "moss-image")))
                    || !job["taskInput"].is_object() || !job["snapshot"]["context"].is_object()
                    || job["submitted"] != false || job["status"] != "pending" {
                    return Err(invalid("Invalid frozen image batch item"));
                }
            }
            plan = source.clone();
            plan["id"] = json!(id);
            plan["state"] = json!(if companion && source["preview"] == true { "draft" } else { "running" });
        } else if plan.is_null() && kind == "imageBatch.control" && command["action"] == "cancel" {
            // Stop can reach storage before an in-flight submission does.
            plan = json!({"id":id,"origin":"companion-chat","state":"cancelled","cancelRequested":true,"jobs":[]});
        } else {
            if plan.is_null() { return Err(ApiError::new(404, "BATCH_NOT_FOUND", "Image batch does not exist")); }
            if kind == "imageBatch.control" {
                match command["action"].as_str() {
                    Some("cancel") if plan["origin"] == "companion-chat" => {
                        if plan["state"] == "draft" {
                            plan["state"] = json!("cancelled");
                            plan["cancelRequested"] = json!(true);
                            for job in plan["jobs"].as_array_mut().into_iter().flatten() {
                                job["status"] = json!("cancelled");
                            }
                        } else if !matches!(plan["state"].as_str(), Some("succeeded" | "failed" | "cancelled")) {
                            plan["cancelRequested"] = json!(true);
                            plan["state"] = json!("cancelling");
                            plan["error"] = Value::Null;
                        }
                    }
                    Some("pause") => { plan["state"] = json!("paused"); }
                    Some("resume" | "retry") => {
                        if plan["cancelRequested"] == true {
                            return Err(invalid("已停止的批次不能继续提交"));
                        }
                        if command["action"] == "retry" {
                            // The failed set can change after the client's last read.
                            if command.get("expectedRevision")
                                .is_some_and(|revision| revision != &plan["revision"]) {
                                return Err(conflict("BATCH_RETRY_STALE", "批次结果已变化，请核对后再重试").not_accepted());
                            }
                            if !retry_failed(&mut plan) { return Ok(plan); }
                        }
                        plan["state"] = json!("running"); plan["error"] = Value::Null;
                    }
                    _ => return Err(invalid("Unknown batch action")),
                }
            } else if kind == "imageBatch.changeItem" {
                change_item(c, id, &mut plan, command)?;
            } else if kind == "imageBatch.progress" {
                if command["expectedRevision"] != plan["revision"] { return Err(conflict("REVISION_CONFLICT", "Image batch changed")); }
                let mut changed = false;
                if let Some(index) = command["index"].as_u64() {
                    let job = plan["jobs"].as_array_mut().and_then(|jobs| jobs.get_mut(index as usize)).ok_or_else(|| invalid("Invalid batch index"))?;
                    for key in ["taskId","status","error","historyId","imageId","submitted","message"] {
                        if let Some(value) = command["patch"].get(key) {
                            if &job[key] != value { job[key] = value.clone(); changed = true; }
                        }
                    }
                }
                if let Some(state) = command.get("state") { if &plan["state"] != state { plan["state"] = state.clone(); changed = true; } }
                if let Some(error) = command.get("error") { if &plan["error"] != error { plan["error"] = error.clone(); changed = true; } }
                if !changed { return Ok(plan); }
            } else { return Err(invalid("Unknown image batch command")); }
        }
        // Only this transaction can select the retry subset. An ordinary
        // Resume intentionally releases the rest of the original queue.
        if (kind == "imageBatch.create" || command["action"] == "resume" || plan["state"] != "running")
            && let Some(fields) = plan.as_object_mut()
        {
            fields.remove("retryRequestKeys");
        }
        let frozen = if kind == "imageBatch.create" { Some(split(&mut plan)?) } else { None };
        let revision = c.next_revision()?;
        plan["revision"] = json!(revision);
        let written = c.db.execute("INSERT INTO image_batch_plans VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body,revision=excluded.revision WHERE image_batch_plans.principal=excluded.principal",
            params![id, principal, stringify(&plan), revision])?;
        if written != 1 { return Err(conflict("BATCH_KEY_CONFLICT","Batch identity is already in use")); }
        wrote = true;
        if let Some(frozen) = frozen {
            c.db.execute("INSERT INTO image_batch_sources VALUES(?,?)",params![id,canonical::fingerprint(&command["plan"])])?;
            save_inputs(&c.db,id,frozen)?;
        }
        Ok(plan)
    });
    // Only carry a partial cache update across a confirmed commit.
    if wrote {
        if outcome.is_ok() {
            refresh_recovery(c, principal, id);
        } else {
            c.image_batch_recovery = None;
        }
    }
    outcome
}

// Retry failed/cancelled items and leave the paused, never-started items
// alone. Persist this selection with the new keys so a restart cannot expand
// what the user requested. Repeated clicks while a retry runs are read-only.
fn retry_failed(plan: &mut Value) -> bool {
    let drawing = plan["origin"] != "companion-chat";
    if drawing && plan["state"] == "running" {
        return false;
    }
    let Some(jobs) = plan["jobs"].as_array_mut() else {
        return false;
    };
    if drawing
        && jobs.iter().any(|job| {
            matches!(
                job["status"].as_str(),
                Some("accepted" | "running" | "unknown")
            )
        })
    {
        return false;
    }
    let mut selected = Vec::new();
    let mut paused = false;
    for job in jobs {
        match job["status"].as_str() {
            Some("failed" | "cancelled") => {
                let key = uuid::Uuid::new_v4().to_string();
                job["requestKey"] = json!(key);
                selected.push(key);
                job.as_object_mut().unwrap().remove("taskId");
                job["status"] = json!("pending");
                job["error"] = Value::Null;
                job["submitted"] = json!(false);
            }
            Some("pending") => paused = true,
            _ => {}
        }
    }
    if drawing && selected.is_empty() {
        return false;
    }
    if drawing && paused {
        plan["retryRequestKeys"] = json!(selected);
    }
    true
}

fn change_item(c: &Context, id: &str, plan: &mut Value, command: &Value) -> Result<()> {
    if plan["origin"] != "companion-chat" || command["expectedRevision"] != plan["revision"] {
        return Err(conflict("REVISION_CONFLICT", "出图卡已有变更，请刷新后再操作"));
    }
    let index = command["index"].as_u64().filter(|index| *index < 16)
        .ok_or_else(|| invalid("图片序号无效"))? as usize;
    let operation = string(command, "operation")?;
    let editing = operation == "edit" && plan["state"] == "draft";
    let rerunning = operation == "rerun" && matches!(plan["state"].as_str(), Some("succeeded" | "failed" | "cancelled"));
    let job = plan["jobs"].as_array_mut().and_then(|jobs| jobs.get_mut(index))
        .ok_or_else(|| invalid("找不到这张图"))?;
    if !(editing && job["status"] == "pending"
        || rerunning && matches!(job["status"].as_str(), Some("succeeded" | "failed" | "cancelled"))) {
        return Err(conflict("BATCH_ITEM_BUSY", "图片状态已改变，请刷新出图卡"));
    }
    let input = &command["input"];
    let seed = input["taskInput"]["seed"].as_u64().ok_or_else(|| invalid("图片种子无效"))?;
    let changed = c.db.execute(
        "UPDATE image_batch_inputs SET body=? WHERE batch_id=? AND job_index=?",
        params![stringify(input), id, index as i64],
    )?;
    if changed != 1 {
        return Err(invalid("图片方案已找不到"));
    }
    job["seed"] = json!(seed);
    if rerunning {
        if job["status"] == "succeeded" {
            job["previousResult"] = json!({
                "taskId":job["taskId"], "imageId":job["imageId"], "historyId":job["historyId"]
            });
        }
        let fields = job.as_object_mut().unwrap();
        for key in ["taskId", "imageId", "historyId", "message", "error"] {
            fields.remove(key);
        }
        job["status"] = json!("pending");
        job["requestKey"] = json!(uuid::Uuid::new_v4().to_string());
        job["submitted"] = json!(false);
        plan["state"] = json!("running");
        plan["cancelRequested"] = json!(false);
        plan["error"] = Value::Null;
    }
    Ok(())
}

fn split(plan: &mut Value) -> Result<Vec<Value>> {
    let jobs = plan["jobs"]
        .as_array_mut()
        .ok_or_else(|| invalid("Missing batch jobs"))?;
    jobs.iter_mut()
        .map(|job| {
            let object = job
                .as_object_mut()
                .ok_or_else(|| invalid("Invalid batch job"))?;
            let input = object
                .remove("taskInput")
                .filter(Value::is_object)
                .ok_or_else(|| invalid("Missing batch input"))?;
            let mut snapshot = object
                .remove("snapshot")
                .filter(Value::is_object)
                .ok_or_else(|| invalid("Missing batch snapshot"))?;
            // Catalog thumbnails still need the original maturity marker.
            job["snapshot"] = json!({"adult":snapshot["adult"]});
            // The backend consumes the normalized request and recorded context.
            // Browser request/history copies have no reader after acknowledgement.
            let fields = snapshot.as_object_mut().unwrap();
            let engine = fields
                .remove("engine")
                .ok_or_else(|| invalid("Missing batch engine"))?;
            let context = fields
                .remove("context")
                .filter(Value::is_object)
                .ok_or_else(|| invalid("Missing batch context"))?;
            Ok(json!({"taskInput":input,"snapshot":{"engine":engine,"context":context}}))
        })
        .collect()
}
fn save_inputs(db: &Connection, id: &str, inputs: Vec<Value>) -> Result<()> {
    let mut statement = db.prepare_cached("INSERT INTO image_batch_inputs VALUES(?,?,?)")?;
    for (index, input) in inputs.into_iter().enumerate() {
        statement.execute(params![id, index as i64, stringify(&input)])?;
    }
    Ok(())
}
pub(super) fn migrate(db: &Connection) -> Result<()> {
    let ids = db
        .prepare("SELECT id FROM image_batch_plans")?
        .query_map([], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for id in ids {
        let body: String = db.query_row(
            "SELECT body FROM image_batch_plans WHERE id=?",
            [&id],
            |r| r.get(0),
        )?;
        let mut plan: Value = serde_json::from_str(&body)?;
        let source = plan
            .as_object_mut()
            .and_then(|p| p.remove("source"))
            .ok_or_else(|| invalid("Missing original batch plan"))?;
        db.execute(
            "INSERT INTO image_batch_sources VALUES(?,?)",
            params![id, canonical::fingerprint(&source)],
        )?;
        save_inputs(db, &id, split(&mut plan)?)?;
        db.execute(
            "UPDATE image_batch_plans SET body=? WHERE id=?",
            params![stringify(&plan), id],
        )?;
    }
    Ok(())
}

fn read(c: &Context, principal: &str, id: &str) -> Result<Value> {
    let body: Option<String> =
        c.db.query_row(
            "SELECT body FROM image_batch_plans WHERE id=? AND principal=?",
            params![id, principal],
            |row| row.get(0),
        )
        .optional()?;
    body.map(|body| serde_json::from_str(&body).map_err(Into::into))
        .transpose()
        .map(|value| value.unwrap_or(Value::Null))
}
