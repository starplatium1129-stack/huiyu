use super::*;
use std::sync::atomic::AtomicU64;

pub(super) fn backup(c: &Files, id: &str, source: Option<(Connection, i64)>) -> Result<Value> {
    c.check_cancel()?;
    let relative = format!("backups/{id}");
    let directory = schema::safe(&c.root, &relative)?;
    let published = schema::safe(&directory, "manifest.json")?.try_exists()?;
    let mut receipts = HashMap::new();
    let manifest = if published {
        drop(source);
        manifest(c, &directory, id)?
    } else {
        prepare_directory(c, &relative, id)?;
        let manifest = if schema::safe(&directory, "snapshot.json")?.try_exists()? {
            drop(source);
            validate_manifest(c, read_json(&directory, "snapshot.json")?, id)?
        } else {
            let (source, revision) =
                source.ok_or_else(|| invalid_backup("Backup snapshot is missing"))?;
            let media = media_rows(c, &source)?;
            copy_database(c, source, &directory, id)?;
            let database = digest_file(c, &directory.join("huiyu.sqlite3"))?;
            let mut value = json!({"formatVersion":1,"kind":"huiyu-workspace-backup","backupId":id,
                "workspaceId":c.workspace_id,"schemaVersion":schema::VERSION,"revision":revision,
                "media":null,"database":database});
            value["media"] = Value::Array(media);
            marker(&directory, "snapshot.json", &value)?;
            value
        };
        let items = manifest["media"].as_array().unwrap();
        let total = items.len() as u64;
        let mut shard_dirs = Vec::new();
        use rayon::prelude::*;
        for (batch, group) in items.chunks(4).enumerate() {
            c.progress("copying-media", (batch * 4) as u64, total);
            c.check_cancel()?;
            let batch_results: Vec<(String, Option<CopyReceipt>, PathBuf)> = group
                .par_iter()
                .map(|item| {
                    let hash = string(item, "hash")?;
                    let relative = object_relative(hash)?;
                    let receipt = copy(
                        c,
                        &c.root,
                        &directory,
                        &relative,
                        &json!({"bytes":item["bytes"],"sha256":hash,"mime":item["mime"]}),
                    )?;
                    let parent = schema::safe(&directory, &relative)?
                        .parent()
                        .unwrap()
                        .to_path_buf();
                    Ok((hash.to_owned(), receipt, parent))
                })
                .collect::<Result<Vec<_>>>()?;
            for (hash, receipt, parent) in batch_results {
                if let Some(receipt) = receipt {
                    receipts.insert(hash, receipt);
                    shard_dirs.push(parent);
                }
            }
        }
        sync_media_dirs(&directory, shard_dirs)?;
        c.progress("copying-media", total, total);
        marker(
            &directory,
            "workspace.json",
            &json!({"workspaceId":c.workspace_id,"databaseKind":"huiyu-workspace","schemaVersion":manifest["schemaVersion"]}),
        )?;
        manifest
    };
    c.progress("verifying-backup", 0, 1);
    // Verify against the digest captured when the SQLite copy was first sealed.
    verify_snapshot_with_receipts(c, &directory, &manifest, &receipts)?;
    c.check_cancel()?;
    if !published {
        marker(&directory, "manifest.json", &manifest)?;
    }
    Ok(
        json!({"backupId":id,"revision":manifest["revision"],"mediaCount":manifest["media"].as_array().unwrap().len()}),
    )
}
pub(super) fn restore_backup(c: &Files, backup_id: &str, id: &str) -> Result<Value> {
    valid_id(backup_id)?;
    valid_id(id)?;
    c.check_cancel()?;
    let source = schema::safe(&c.root, format!("backups/{backup_id}"))?;
    let manifest = manifest(c, &source, backup_id)?;
    c.progress("verifying-source", 0, 1);
    let existing = schema::safe(&c.root, format!("restore-candidates/{id}"))?;
    if schema::safe(&existing, "candidate.json")?.exists() {
        verify_snapshot(c, &source, &manifest)?;
        let marker = read_json(&existing, "candidate.json")?;
        if marker["backupId"] != backup_id
            || marker["candidateId"] != id
            || marker["workspaceId"] != c.workspace_id
            || marker["activated"] != false
            || marker["state"] != "verified"
        {
            return Err(invalid_backup("Restore candidate identity mismatch"));
        }
        verify_snapshot(c, &existing, &manifest)?;
    } else {
        // A new candidate verifies source media as it copies it. The destination
        // is still checked independently before publishing its completion marker.
        verify_snapshot_inventory(c, &source, &manifest)?;
        let destination = prepare_directory(
            c,
            &format!("restore-candidates/{id}"),
            &format!("{backup_id}:{id}"),
        )?;
        if copy(
            c,
            &source,
            &destination,
            "huiyu.sqlite3",
            &manifest["database"],
        )?
        .is_some()
        {
            schema::sync_dir(&destination)?;
        }
        let items = manifest["media"].as_array().unwrap();
        let total = items.len() as u64;
        let completed = AtomicU64::new(0);
        c.progress("copying-media", 0, total);
        use rayon::prelude::*;
        let copied: Vec<(String, Option<CopyReceipt>, PathBuf)> = items
            .par_iter()
            .map(|item| {
                c.check_cancel()?;
                let hash = string(item, "hash")?;
                let relative = object_relative(hash)?;
                let receipt = copy(
                    c,
                    &source,
                    &destination,
                    &relative,
                    &json!({"bytes":item["bytes"],"sha256":hash,"mime":item["mime"]}),
                )?;
                if receipt.is_none() {
                    // Resuming a completed object only verifies the destination.
                    verify_snapshot_media(c, &source, item)?;
                }
                let done = completed.fetch_add(1, Ordering::Relaxed) + 1;
                c.progress("copying-media", done, total);
                let parent = schema::safe(&destination, &relative)?
                    .parent()
                    .unwrap()
                    .to_path_buf();
                Ok((hash.to_owned(), receipt, parent))
            })
            .collect::<Result<Vec<_>>>()?;
        let mut receipts = HashMap::new();
        let mut shard_dirs = Vec::new();
        for (hash, receipt, parent) in copied {
            if let Some(receipt) = receipt {
                receipts.insert(hash, receipt);
                shard_dirs.push(parent);
            }
        }
        sync_media_dirs(&destination, shard_dirs)?;
        c.progress("copying-media", total, total);
        marker(
            &destination,
            "workspace.json",
            &json!({"workspaceId":c.workspace_id,"databaseKind":"huiyu-workspace","schemaVersion":manifest["schemaVersion"]}),
        )?;
        verify_snapshot_with_receipts(c, &destination, &manifest, &receipts)?;
        c.check_cancel()?;
        marker(
            &destination,
            "candidate.json",
            &json!({"formatVersion":1,"state":"verified","backupId":backup_id,"candidateId":id,"workspaceId":c.workspace_id,"revision":manifest["revision"],"activated":false}),
        )?;
    }
    Ok(
        json!({"candidateId":id,"revision":manifest["revision"],"mediaCount":manifest["media"].as_array().unwrap().len()}),
    )
}
