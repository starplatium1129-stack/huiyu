use super::*;
use crate::storage::records::json_column;
use sha2::{Digest, Sha256};
use std::{
    io::{BufWriter, Read, Write},
    sync::mpsc::sync_channel,
};
const MAGIC: &[u8] = b"HUIYU-BACKUP-1\n";
const EXPORT_WRITE_BUFFER: usize = 2 * 1024 * 1024;
const TRANSFER_CHUNK: usize = 1024 * 1024;

enum ExportMessage {
    Chunk(Vec<u8>),
    FileDone(usize),
}

fn entries(manifest: &Value) -> Result<Vec<(String, Value)>> {
    let mut entries = vec![("huiyu.sqlite3".into(), manifest["database"].clone())];
    for item in manifest["media"]
        .as_array()
        .ok_or_else(|| invalid_backup("Invalid media manifest"))?
    {
        entries.push((
            object_relative(string(item, "hash")?)?,
            json!({"bytes":item["bytes"],"sha256":item["hash"],"mime":item["mime"]}),
        ));
    }
    Ok(entries)
}
fn transfer(
    input: &mut impl Read,
    output: &mut impl Write,
    expected: &Value,
    mut mime: Option<&str>,
    job: &crate::workspace_jobs::Job,
    buffer: &mut [u8],
) -> Result<()> {
    let mut left = expected["bytes"]
        .as_u64()
        .ok_or_else(|| invalid_backup("Missing file size"))?;
    let mut hash = Sha256::new();
    // The pack's database has no media MIME. For media, sniff the same bytes
    // we hash and write, rather than doing a separate pass over the source.
    while left > 0 {
        job.check()?;
        let amount = left.min(buffer.len() as u64) as usize;
        input.read_exact(&mut buffer[..amount])?;
        if let Some(mime) = mime.take()
            && media::detected_mime(&buffer[..amount.min(4096)]) != Some(mime)
        {
            return Err(invalid_backup("Portable backup media type mismatch"));
        }
        output.write_all(&buffer[..amount])?;
        hash.update(&buffer[..amount]);
        left -= amount as u64;
    }
    if mime.is_some() || hex::encode(hash.finalize()) != expected["sha256"].as_str().unwrap_or("") {
        return Err(invalid_backup("Portable backup checksum mismatch"));
    }
    Ok(())
}
pub(in crate::storage) fn export(
    root: PathBuf,
    workspace_id: String,
    id: String,
    target: PathBuf,
    job: Arc<crate::workspace_jobs::Job>,
) -> Result<Value> {
    valid_id(&id)?;
    let files = Files {
        root,
        workspace_id,
        cancel: job.cancel.clone(),
        job: Some(job.clone()),
    };
    let directory = schema::safe(&files.root, format!("backups/{id}"))?;
    let manifest = manifest(&files, &directory, &id)?;
    // Keep the database, workspace markers and inventory checks. Each source
    // media is checked in the one transfer below; an error leaves no pack.
    verify_snapshot_inventory(&files, &directory, &manifest)?;
    let parent = target
        .parent()
        .ok_or_else(|| invalid_backup("Invalid destination"))?;
    let target = schema::safe(
        parent,
        target
            .file_name()
            .ok_or_else(|| invalid_backup("Invalid destination"))?,
    )?;
    let mut writer =
        BufWriter::with_capacity(EXPORT_WRITE_BUFFER, tempfile::NamedTempFile::new_in(parent)?);
    let header = serde_json::to_vec(&manifest)?;
    writer.write_all(MAGIC)?;
    writer.write_all(&(header.len() as u64).to_le_bytes())?;
    writer.write_all(&header)?;
    let entries = entries(&manifest)?;
    let total = entries.len() as u64;
    job.progress("exporting-backup", 0, total);
    std::thread::scope(|scope| -> Result<()> {
        let (tx, rx) = sync_channel::<Result<ExportMessage>>(2);
        let (recycle_tx, recycle_rx) = sync_channel::<Vec<u8>>(3);
        for _ in 0..3 {
            let _ = recycle_tx.send(vec![0u8; TRANSFER_CHUNK]);
        }
        let dir_ref = &directory;
        let entries_ref = &entries;
        let job_ref = &job;
        scope.spawn(move || {
            let run = || -> Result<()> {
                for (index, (relative, expected)) in entries_ref.iter().enumerate() {
                    job_ref.check()?;
                    let path = schema::safe(dir_ref, relative)?;
                    if !fs::symlink_metadata(&path)?.is_file() {
                        return Err(invalid_backup(
                            "Portable backup source is not a regular file",
                        ));
                    }
                    let mut input = fs::File::open(path)?;
                    let metadata = input.metadata()?;
                    let expected_bytes = expected["bytes"]
                        .as_u64()
                        .ok_or_else(|| invalid_backup("Missing file size"))?;
                    if !metadata.is_file() || metadata.len() != expected_bytes {
                        return Err(invalid_backup(
                            "Portable backup source size or type mismatch",
                        ));
                    }
                    let mut left = expected_bytes;
                    let mut mime = expected["mime"].as_str();
                    let mut hash = Sha256::new();
                    while left > 0 {
                        job_ref.check()?;
                        let mut buf = recycle_rx
                            .recv()
                            .unwrap_or_else(|_| vec![0u8; TRANSFER_CHUNK]);
                        let amount = left.min(TRANSFER_CHUNK as u64) as usize;
                        buf.resize(amount, 0);
                        input.read_exact(&mut buf)?;
                        if let Some(expected_mime) = mime.take()
                            && media::detected_mime(&buf[..amount.min(4096)]) != Some(expected_mime)
                        {
                            return Err(invalid_backup("Portable backup media type mismatch"));
                        }
                        hash.update(&buf);
                        left -= amount as u64;
                        if tx.send(Ok(ExportMessage::Chunk(buf))).is_err() {
                            return Ok(());
                        }
                    }
                    if input.read(&mut [0u8; 1])? != 0 {
                        return Err(invalid_backup("Portable backup source has trailing data"));
                    }
                    if mime.is_some()
                        || hex::encode(hash.finalize())
                            != expected["sha256"].as_str().unwrap_or("")
                    {
                        return Err(invalid_backup("Portable backup checksum mismatch"));
                    }
                    if tx.send(Ok(ExportMessage::FileDone(index))).is_err() {
                        return Ok(());
                    }
                }
                Ok(())
            };
            if let Err(error) = run() {
                let _ = tx.send(Err(error));
            }
        });
        let write_result = (|| -> Result<()> {
            for message in &rx {
                match message? {
                    ExportMessage::Chunk(buf) => {
                        writer.write_all(&buf)?;
                        let _ = recycle_tx.try_send(buf);
                    }
                    ExportMessage::FileDone(index) => {
                        job.progress("exporting-backup", (index + 1) as u64, total);
                    }
                }
            }
            Ok(())
        })();
        // Drop receivers before scope joins so a producer blocked on send exits cleanly.
        drop(rx);
        drop(recycle_tx);
        write_result
    })?;
    job.check()?;
    let output = writer
        .into_inner()
        .map_err(|error| ApiError::from(error.into_error()))?;
    output.as_file().sync_all()?;
    output.persist_noclobber(&target).map_err(|error| {
        ApiError::new(
            409,
            "BACKUP_DESTINATION_EXISTS",
            format!("请选择新的备份文件名：{}", error.error),
        )
    })?;
    Ok(
        json!({"path":target,"backupId":id,"mediaCount":manifest["media"].as_array().unwrap().len()}),
    )
}

pub(in crate::storage) fn import(
    source: PathBuf,
    destination: PathBuf,
    id: String,
    principal: String,
    job: Arc<crate::workspace_jobs::Job>,
) -> Result<Value> {
    valid_id(&id)?;
    let source = schema::safe(
        source
            .parent()
            .ok_or_else(|| invalid_backup("Invalid backup path"))?,
        source
            .file_name()
            .ok_or_else(|| invalid_backup("Invalid backup path"))?,
    )?;
    let mut input = fs::File::open(source)?;
    let mut magic = vec![0; MAGIC.len()];
    input.read_exact(&mut magic)?;
    if magic != MAGIC {
        return Err(invalid_backup("请选择绘遇完整备份包（.huiyu）"));
    }
    let mut length = [0u8; 8];
    input.read_exact(&mut length)?;
    let length = u64::from_le_bytes(length);
    if !(1..=16 * 1024 * 1024).contains(&length) {
        return Err(invalid_backup("Invalid backup header size"));
    }
    let mut header = vec![0u8; length as usize];
    input.read_exact(&mut header)?;
    let manifest: Value = serde_json::from_slice(&header)?;
    let original_id = string(&manifest, "workspaceId")?.to_owned();
    let backup_id = string(&manifest, "backupId")?.to_owned();
    valid_id(&backup_id)?;
    valid_id(&original_id)?;
    let parent = destination
        .parent()
        .ok_or_else(|| invalid_backup("Invalid workspace destination"))?;
    fs::create_dir_all(parent)?;
    let destination = schema::safe(parent, &id)?;
    if destination.exists() {
        return Err(invalid_backup("恢复副本编号已存在，请重新导入"));
    }
    let temporary = tempfile::Builder::new()
        .prefix("portable-import-")
        .tempdir_in(parent)?;
    let root = temporary.path().to_path_buf();
    let files = Files {
        root: root.clone(),
        workspace_id: original_id,
        cancel: job.cancel.clone(),
        job: Some(job.clone()),
    };
    let manifest = validate_manifest(&files, manifest, &backup_id)?;
    let entries = entries(&manifest)?;
    let mut buffer = vec![0u8; TRANSFER_CHUNK];
    let mut receipts = HashMap::new();
    for (index, (relative, expected)) in entries.iter().enumerate() {
        job.progress("importing-backup", index as u64, entries.len() as u64);
        let target = schema::safe(&root, relative)?;
        fs::create_dir_all(target.parent().unwrap())?;
        let mut output = OpenOptions::new()
            .create_new(true)
            .read(true)
            .write(true)
            .open(&target)?;
        let expected_mime = expected["mime"].as_str();
        transfer(
            &mut input,
            &mut output,
            expected,
            expected_mime,
            &job,
            &mut buffer,
        )?;
        if let (Some(hash), Some(mime)) = (expected["sha256"].as_str(), expected_mime) {
            receipts.insert(
                hash.to_owned(),
                CopyReceipt {
                    bytes: expected["bytes"].as_u64().unwrap_or(0),
                    sha256: hash.to_owned(),
                    mime: Some(mime.to_owned()),
                    identity: crate::file_identity::file(&output)?,
                    version: crate::file_identity::Version::of(&output)?,
                },
            );
        }
    }
    if input.read(&mut [0u8; 1])? != 0 {
        return Err(invalid_backup("Backup contains trailing data"));
    }
    schema::write_new(
        &root.join("workspace.json"),
        &json!({"workspaceId":files.workspace_id,"databaseKind":"huiyu-workspace","schemaVersion":manifest["schemaVersion"]}),
    )?;
    verify_snapshot_with_receipts(&files, &root, &manifest, &receipts)?;
    job.progress("preparing-workspace", 0, 1);
    {
        let db = Connection::open(schema::safe(&root, "huiyu.sqlite3")?)?;
        db.execute_batch("PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; BEGIN IMMEDIATE;")?;
        db.execute("UPDATE meta SET value=? WHERE key='workspaceId'", [&id])?;
        db.execute("UPDATE meta SET value='' WHERE key='writerEpoch'", [])?;
        // Imported tasks are historical receipts, never permission to contact the
        // source machine's providers or automatically restart its queued work.
        if manifest["schemaVersion"].as_u64().unwrap() >= 3 {
            db.execute("UPDATE tasks SET principal_id=?,upstream_settled=1,record_json=json_set(record_json,'$.principalId',?,'$.workspaceId',?,'$.runtimeEpoch','','$.upstreamId',NULL,'$.upstreamSettled',json('true'),'$.status',CASE WHEN upstream_settled=0 THEN 'failed' ELSE json_extract(record_json,'$.status') END,'$.errorCode',CASE WHEN upstream_settled=0 THEN 'IMPORTED_HISTORY_ONLY' ELSE json_extract(record_json,'$.errorCode') END)",params![principal,principal,id])?;
            db.execute("DELETE FROM task_cancel_intents", [])?;
        }
        if manifest["schemaVersion"].as_u64().unwrap() >= 5 {
            rebind_batches(&db, &id, &principal)?;
        }
        if manifest["schemaVersion"].as_u64().unwrap() >= 8 {
            rebind_studio_videos(&db, &principal)?;
        }
        if manifest["schemaVersion"].as_u64().unwrap() >= 9 {
            db.execute("UPDATE studio_exports SET principal=?", [&principal])?;
            db.execute("UPDATE studio_exports SET done=1,body=json_set(body,'$.status','interrupted','$.message','备份时成片尚未导出，可重新导出。','$.error','备份时成片尚未导出，可重新导出。') WHERE done=0", [])?;
        }
        db.execute_batch("DELETE FROM leases; DELETE FROM operations; COMMIT;")?;
    }
    let identity = json!({"workspaceId":id,"databaseKind":"huiyu-workspace","schemaVersion":manifest["schemaVersion"]});
    {
        let mut file = fs::File::create(root.join("workspace.json"))?;
        file.write_all(&serde_json::to_vec(&identity)?)?;
        file.sync_all()?;
    }
    let result = json!({"workspaceId":id,"backupId":backup_id,"sourceWorkspaceId":files.workspace_id,"revision":manifest["revision"],"mediaCount":manifest["media"].as_array().unwrap().len()});
    schema::write_new(&root.join("portable-restore.json"), &result)?;
    job.check()?;
    fs::rename(&root, &destination)?;
    schema::sync_dir(parent)?;
    Ok(result)
}

fn rebind_studio_videos(db: &Connection, principal: &str) -> Result<()> {
    db.execute("UPDATE studio_video_batches SET principal=?", [principal])?;
    db.execute("UPDATE studio_video_runs SET principal=?", [principal])?;
    let pending = db
        .prepare("SELECT id,body FROM studio_video_runs WHERE done=0")?
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, json_column(row, 1)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (id, mut run) in pending {
        let message = "这次生成在导出备份时尚未完成。可在当前工作区重新提交这个镜头。";
        run["error"] = json!(message);
        run["status"] = json!("interrupted");
        if let Some(children) = run
            .get_mut("preparation")
            .and_then(|plan| plan.get_mut("tasks"))
            .and_then(Value::as_array_mut)
        {
            for child in children {
                if matches!(child["status"].as_str(), Some("queued" | "running")) {
                    child["status"] = json!("interrupted");
                    child["error"] = json!(message);
                }
            }
        }
        db.execute(
            "UPDATE studio_video_runs SET done=1,body=? WHERE id=?",
            params![stringify(&run), id],
        )?;
    }
    Ok(())
}

fn rebind_batches(db: &Connection, workspace: &str, principal: &str) -> Result<()> {
    fn rebind(plan: &mut Value, workspace: &str, principal: &str) -> Result<()> {
        if !plan.is_object() || (plan["version"] != 2 && !plan["jobs"].is_array()) {
            return Err(invalid_backup("Invalid saved image batch"));
        }
        plan["owner"] = json!({"kind":"workspace","workspaceId":workspace,"principalId":principal});
        if plan["version"] == 2 {
            return Ok(());
        }
        for job in plan["jobs"].as_array_mut().unwrap() {
            if matches!(
                job["status"].as_str(),
                Some("running" | "accepted" | "unknown")
            ) {
                job["status"] = json!("failed");
                job["error"] = json!("备份中的未完成请求仅保留历史；如需生成，请显式重试。");
            }
        }
        Ok(())
    }
    let rows = db
        .prepare("SELECT id,body FROM image_batch_plans")?
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (id, body) in rows {
        let mut plan: Value = serde_json::from_str(&body)?;
        rebind(&mut plan, workspace, principal)?;
        plan["state"] = json!("paused");
        plan["error"] = json!("从备份恢复的批次保持暂停，请核对后继续或重新编排");
        if plan["source"].is_object() {
            plan["source"]["owner"] = plan["owner"].clone();
        }
        db.execute(
            "UPDATE image_batch_plans SET principal=?,body=? WHERE id=?",
            params![principal, stringify(&plan), id],
        )?;
    }
    let rows = db.prepare("SELECT record_key,body FROM profile_records WHERE domain='draft' AND (record_key='aics_pb_batch_plan_v1' OR record_key LIKE '%:aics_pb_batch_plan_v1')")?
        .query_map([],|row|Ok((row.get::<_,String>(0)?,row.get::<_,String>(1)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
    for (key, body) in rows {
        let value: Value = serde_json::from_str(&body)?;
        if value.is_null() {
            continue;
        }
        let encoded = value.is_string();
        let mut plan = if let Some(text) = value.as_str() {
            serde_json::from_str(text)?
        } else {
            value
        };
        rebind(&mut plan, workspace, principal)?;
        let value = if encoded {
            json!(stringify(&plan))
        } else {
            plan
        };
        db.execute(
            "UPDATE profile_records SET body=? WHERE domain='draft' AND record_key=?",
            params![stringify(&value), key],
        )?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn backup_restore_and_portable_export_import_roundtrip() {
        let workspace = tempfile::tempdir().unwrap();
        let pack_dir = tempfile::tempdir().unwrap();
        let imported_parent = tempfile::tempdir().unwrap();
        let source_workspace_id = uuid::Uuid::new_v4().to_string();
        let storage = Storage::open(
            workspace.path().to_owned(),
            source_workspace_id.clone(),
            true,
        )
        .await
        .unwrap();
        let db = Connection::open(workspace.path().join("huiyu.sqlite3")).unwrap();

        for i in 1..=5u8 {
            let mut png = b"\x89PNG\r\n\x1a\n".to_vec();
            png.extend_from_slice(&vec![i.wrapping_mul(17); 64 * 1024]);
            let hash = hex::encode(Sha256::digest(&png));
            let path = media::object_path(workspace.path(), &hash).unwrap();
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, &png).unwrap();
            let id = format!("bk-{i:02}");
            let body = json!({
                "id": id,
                "image_id": id,
                "title": format!("Backup {i}"),
                "timestamp": i64::from(i)
            });
            db.execute(
                "INSERT INTO media_objects VALUES(?1,?2,'image/png')",
                params![hash, png.len() as i64],
            )
            .unwrap();
            db.execute("INSERT INTO media_aliases VALUES(?1,?2)", params![id, hash])
                .unwrap();
            db.execute(
                "INSERT INTO media_refs VALUES('artwork',?1,?2)",
                params![id, hash],
            )
            .unwrap();
            db.execute(
                "INSERT INTO artworks VALUES(?1,?2,?3,1,NULL)",
                params![id, json!(id).to_string(), body.to_string()],
            )
            .unwrap();
        }
        drop(db);

        // 1. Create workspace backup (parallel copy + CopyReceipt verification).
        let backup = storage
            .request(
                json!({"kind": "backup", "operationId": "op-backup-1"}),
                "owner",
            )
            .await
            .unwrap();
        let backup_id = backup["backupId"].as_str().unwrap().to_owned();
        assert_eq!(backup["mediaCount"], 5);

        // 2. Parallel restore_backup candidate creation.
        let restore = storage
            .request(
                json!({
                    "kind": "restoreBackup",
                    "operationId": "op-restore-1",
                    "backupId": backup_id
                }),
                "owner",
            )
            .await
            .unwrap();
        assert_eq!(restore["mediaCount"], 5);

        // 3. Pipelined portable export + BACKUP_DESTINATION_EXISTS (409) check.
        let pack_path = pack_dir.path().join("snapshot.huiyu");
        let jobs = storage.jobs.clone();
        let root_for_export = workspace.path().to_path_buf();
        let source_id_export = source_workspace_id.clone();
        let backup_id_export = backup_id.clone();
        let pack_for_export = pack_path.clone();
        jobs.start(
            "owner",
            json!({"operationId": "op-export-pack", "kind": "exportBackup"}),
            tokio_util::sync::CancellationToken::new(),
            move |job| async move {
                tokio::task::spawn_blocking(move || {
                    export(
                        root_for_export,
                        source_id_export,
                        backup_id_export,
                        pack_for_export,
                        job,
                    )
                })
                .await
                .unwrap()
            },
        )
        .unwrap();
        let export_snap = loop {
            let status = jobs.status("owner", "op-export-pack", false).unwrap();
            if status["state"] != "running" {
                break status;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        };
        assert_eq!(export_snap["state"], "succeeded", "export: {export_snap}");
        assert_eq!(export_snap["result"]["mediaCount"], 5);

        // Re-exporting to the same existing file must fail with BACKUP_DESTINATION_EXISTS (409).
        let root_for_dup = workspace.path().to_path_buf();
        let source_id_dup = source_workspace_id.clone();
        let backup_id_dup = backup_id.clone();
        let pack_for_dup = pack_path.clone();
        jobs.start(
            "owner",
            json!({"operationId": "op-export-dup", "kind": "exportBackup"}),
            tokio_util::sync::CancellationToken::new(),
            move |job| async move {
                tokio::task::spawn_blocking(move || {
                    export(
                        root_for_dup,
                        source_id_dup,
                        backup_id_dup,
                        pack_for_dup,
                        job,
                    )
                })
                .await
                .unwrap()
            },
        )
        .unwrap();
        let dup_snap = loop {
            let status = jobs.status("owner", "op-export-dup", false).unwrap();
            if status["state"] != "running" {
                break status;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        };
        assert_eq!(dup_snap["state"], "failed");
        assert_eq!(dup_snap["code"], "BACKUP_DESTINATION_EXISTS");

        // 4. Portable import (single-pass MIME + SHA-256 + receipt-verified verify_snapshot_with_receipts).
        let imported_id = uuid::Uuid::new_v4().to_string();
        let imported_dest = imported_parent.path().join(&imported_id);
        let imported_id_clone = imported_id.clone();
        let imported_dest_clone = imported_dest.clone();
        jobs.start(
            "owner",
            json!({"operationId": "op-import-pack", "kind": "importBackup"}),
            tokio_util::sync::CancellationToken::new(),
            move |job| async move {
                tokio::task::spawn_blocking(move || {
                    import(
                        pack_path,
                        imported_dest_clone,
                        imported_id_clone,
                        "owner".into(),
                        job,
                    )
                })
                .await
                .unwrap()
            },
        )
        .unwrap();
        let import_snap = loop {
            let status = jobs.status("owner", "op-import-pack", false).unwrap();
            if status["state"] != "running" {
                break status;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        };
        assert_eq!(import_snap["state"], "succeeded", "import: {import_snap}");
        assert_eq!(import_snap["result"]["mediaCount"], 5);

        let reopened = Storage::open(imported_dest, imported_id, false)
            .await
            .unwrap();
        let count = reopened
            .request(json!({"kind": "countMedia"}), "owner")
            .await
            .unwrap();
        assert_eq!(count, 5);
        reopened.close().await.unwrap();
        storage.close().await.unwrap();
    }
}
