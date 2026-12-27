use super::*;
use rusqlite::{OpenFlags, OptionalExtension};
pub(super) fn manifest(c: &Files, directory: &Path, id: &str) -> Result<Value> {
    let value = read_json(directory, "manifest.json")?;
    validate_manifest(c, value, id)
}
pub(super) fn validate_manifest(c: &Files, value: Value, id: &str) -> Result<Value> {
    if value["kind"] != "huiyu-workspace-backup"
        || value["formatVersion"] != 1
        || value["backupId"] != id
        || value["workspaceId"] != c.workspace_id
        || value["schemaVersion"]
            .as_i64()
            .is_none_or(|v| !(1..=schema::VERSION).contains(&v))
        || value["revision"].as_u64().is_none()
        || value["database"]["bytes"].as_u64().is_none()
        || !value["database"]["sha256"]
            .as_str()
            .is_some_and(media::valid_hash)
    {
        return Err(invalid_backup(
            "Backup manifest format or identity is unsupported",
        ));
    }
    let rows = value["media"]
        .as_array()
        .ok_or_else(|| invalid_backup("Invalid backup media manifest"))?;
    let mut seen = std::collections::HashSet::new();
    for row in rows {
        let hash = string(row, "hash")?;
        if !media::valid_hash(hash)
            || row["bytes"].as_u64().is_none()
            || row["mime"].as_str().is_none()
            || !seen.insert(hash)
        {
            return Err(invalid_backup("Invalid or duplicate backup media manifest"));
        }
    }
    Ok(value)
}
pub(super) fn verify_snapshot_inventory<'a>(
    c: &Files,
    root: &Path,
    manifest: &'a Value,
) -> Result<Vec<&'a Value>> {
    let database = schema::safe(root, "huiyu.sqlite3")?;
    if digest_file(c, &database)? != manifest["database"] {
        return Err(invalid_backup("Backup database hash mismatch"));
    }
    let identity = read_json(root, "workspace.json")?;
    if identity["workspaceId"] != manifest["workspaceId"]
        || identity["schemaVersion"] != manifest["schemaVersion"]
        || identity["databaseKind"] != "huiyu-workspace"
    {
        return Err(invalid_backup("Backup workspace identity mismatch"));
    }
    for suffix in ["-wal", "-shm"] {
        if schema::safe(root, format!("huiyu.sqlite3{suffix}"))?.exists() {
            return Err(invalid_backup(
                "Backup contains unexpected SQLite side files",
            ));
        }
    }
    let db = Connection::open_with_flags(database, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let cancel = c.cancel.clone();
    // These full-database scans must observe an abandoned copy request too.
    db.progress_handler(1_000, Some(move || cancel.load(Ordering::Relaxed)))?;
    let verified = (|| -> Result<Vec<&Value>> {
        c.check_cancel()?;
        let version: i64 = db.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        let integrity: String = db.query_row("PRAGMA integrity_check", [], |r| r.get(0))?;
        let foreign_keys = db.prepare("PRAGMA foreign_key_check")?.exists([])?;
        if json!(version) != manifest["schemaVersion"] || integrity != "ok" || foreign_keys {
            return Err(invalid_backup(
                "Backup database schema or integrity check failed",
            ));
        }
        for (key, expected) in [
            ("workspaceId", string(manifest, "workspaceId")?.to_string()),
            ("databaseKind", "huiyu-workspace".into()),
            ("schemaVersion", version.to_string()),
            ("revision", manifest["revision"].to_string()),
        ] {
            if db.query_row("SELECT value FROM meta WHERE key=?", [key], |r| {
                r.get::<_, String>(0)
            })? != expected
            {
                return Err(invalid_backup(
                    "Backup database identity or revision mismatch",
                ));
            }
        }
        if db.query_row("SELECT MAX(version) FROM schema_migrations", [], |r| {
            r.get::<_, i64>(0)
        })? != version
        {
            return Err(invalid_backup("Unknown backup migration version"));
        }
        let mut inventory: Vec<&Value> = manifest["media"].as_array().unwrap().iter().collect();
        inventory.sort_by(|a, b| a["hash"].as_str().cmp(&b["hash"].as_str()));
        let (mut matches, mut count) = (true, 0);
        visit_media_rows(c, &db, |row| {
            matches &= inventory
                .get(count)
                .is_some_and(|expected| &row == *expected);
            count += 1;
        })?;
        if !matches || count != inventory.len() {
            return Err(invalid_backup(
                "Backup media inventory differs from database",
            ));
        }
        verify_records(c, &db)?;
        Ok(inventory)
    })();
    drop(db);
    // A progress-handler interruption is cancellation only when requested;
    // otherwise preserve the original SQLite or snapshot verification error.
    c.check_cancel()?;
    verified
}

pub(super) fn verify_snapshot(c: &Files, root: &Path, manifest: &Value) -> Result<()> {
    verify_snapshot_with_receipts(c, root, manifest, &HashMap::new())
}

pub(super) fn verify_snapshot_with_receipts(
    c: &Files,
    root: &Path,
    manifest: &Value,
    receipts: &HashMap<String, CopyReceipt>,
) -> Result<()> {
    let inventory = verify_snapshot_inventory(c, root, manifest)?;
    let total = inventory.len() as u64;
    // Freshly written files with matching FileId/Version/size/MIME/SHA-256
    // receipts avoid a redundant full-disk re-hash; resumed snapshots or any
    // metadata mismatch always fall back to full streamed SHA-256 verification.
    use rayon::prelude::*;
    for (batch, group) in inventory.chunks(4).enumerate() {
        c.progress("verifying-media", (batch * 4) as u64, total);
        c.check_cancel()?;
        group.par_iter().try_for_each(|entry| {
            let hash = string(entry, "hash")?;
            if let Some(receipt) = receipts.get(hash)
                && verify_receipt_media(c, root, entry, receipt)?
            {
                return Ok(());
            }
            verify_snapshot_media(c, root, entry)
        })?;
    }
    c.progress("verifying-media", total, total);
    Ok(())
}

pub(super) fn verify_receipt_media(
    c: &Files,
    root: &Path,
    entry: &Value,
    receipt: &CopyReceipt,
) -> Result<bool> {
    let hash = string(entry, "hash")?;
    let expected_bytes = entry["bytes"]
        .as_u64()
        .ok_or_else(|| invalid_backup("Invalid backup media byte length"))?;
    let expected_mime = string(entry, "mime")?;
    if receipt.sha256 != hash
        || receipt.bytes != expected_bytes
        || receipt.mime.as_deref() != Some(expected_mime)
    {
        return Ok(false);
    }
    let path = schema::safe(root, object_relative(hash)?)?;
    if path.strip_prefix(&c.root).is_err() {
        return Err(conflict("MEDIA_INVALID", "Media path escapes workspace"));
    }
    let Ok(file) = fs::File::open(&path) else {
        return Ok(false);
    };
    let Ok(metadata) = file.metadata() else {
        return Ok(false);
    };
    if !metadata.is_file() || metadata.len() != expected_bytes {
        return Ok(false);
    }
    let Ok(identity) = crate::file_identity::file(&file) else {
        return Ok(false);
    };
    let Ok(version) = crate::file_identity::Version::of(&file) else {
        return Ok(false);
    };
    if identity != receipt.identity || version != receipt.version {
        return Ok(false);
    }
    let Ok(path_id) = crate::file_identity::path(&path, false) else {
        return Ok(false);
    };
    let Ok(opened_id) = crate::file_identity::opened(&file) else {
        return Ok(false);
    };
    Ok(path_id == opened_id)
}
pub(super) fn verify_snapshot_media(c: &Files, root: &Path, entry: &Value) -> Result<()> {
    let hash = string(entry, "hash")?;
    media::verify_checked(
        &c.root,
        &schema::safe(root, object_relative(hash)?)?,
        hash,
        entry["bytes"].as_u64().unwrap(),
        string(entry, "mime")?,
        || c.check_cancel(),
    )?;
    Ok(())
}
fn verify_records(c: &Files, db: &Connection) -> Result<()> {
    let version: i64 = db.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if version >= 6 {
        verify_payloads(c, db)?;
    }
    if version >= 5 {
        let chat: Option<String> = db.query_row("SELECT body FROM profile_records WHERE domain='chat' AND record_key='aics_chat_v1'",[],|row|row.get(0)).optional()?;
        if let Some(chat) = chat {
            profile::messages::decode(db, serde_json::from_str(&chat)?)?;
        }
    }
    // Probe the (owner_kind, owner_id, hash) primary key before looking
    // through every reference to a shared original. The last branch keeps
    // the legacy owner-kind-agnostic check for older snapshots.
    let mut original = db.prepare(
        "SELECT 1 FROM media_aliases a WHERE a.alias=?1 AND (
            EXISTS(SELECT 1 FROM media_refs WHERE owner_kind='artwork' AND owner_id=?2 AND hash=a.hash)
            OR EXISTS(SELECT 1 FROM media_refs WHERE owner_kind='trash' AND owner_id=?2 AND hash=a.hash)
            OR EXISTS(SELECT 1 FROM media_refs WHERE owner_id=?2 AND hash=a.hash))",
    )?;
    let mut membership = db.prepare(
        "SELECT a.id_json FROM project_artworks p JOIN artworks a ON a.id_key=p.artwork_key WHERE project_key=? ORDER BY position",
    )?;
    for table in ["artworks", "projects"] {
        let sql = format!("SELECT id_key,id_json,body FROM {table}");
        let mut stmt = db.prepare(&sql)?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            c.check_cancel()?;
            let key = text_column(row, 0)?;
            let id: Value = serde_json::from_str(text_column(row, 1)?)?;
            let body: Value = serde_json::from_str(text_column(row, 2)?)?;
            if !body.is_object() || body["id"] != id || canonical::entity_key(&id)? != key {
                return Err(invalid_backup("Invalid backup domain record"));
            }
            if table == "artworks" {
                let alias = body["image_id"].as_str().ok_or_else(|| {
                    invalid_backup("Backup artwork original reference is missing")
                })?;
                if !original.exists(params![alias, key])? {
                    return Err(invalid_backup(
                        "Backup artwork original reference is missing",
                    ));
                }
            } else {
                let ids = body["history_ids"].as_array();
                let (mut matches, mut count) = (true, 0);
                for row in membership.query_map([key], |row| {
                    Ok(serde_json::from_str::<Value>(text_column(row, 0)?))
                })? {
                    let id = row??;
                    matches &= ids
                        .and_then(|ids| ids.get(count))
                        .is_some_and(|expected| expected == &id);
                    count += 1;
                }
                if !matches || ids.is_none_or(|ids| ids.len() != count) {
                    return Err(invalid_backup(
                        "Backup project order differs from its relationships",
                    ));
                }
            }
        }
    }
    let mut stmt=db.prepare("SELECT t.snapshot,t.project_refs,t.deleted_at,a.id_json,a.deleted_at FROM trash t JOIN artworks a ON a.id_key=t.artwork_key")?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        c.check_cancel()?;
        let snapshot: Value = serde_json::from_str(text_column(row, 0)?)?;
        let refs: Value = serde_json::from_str(text_column(row, 1)?)?;
        let id: Value = serde_json::from_str(text_column(row, 3)?)?;
        if !snapshot.is_object()
            || snapshot["id"] != id
            || Some(row.get::<_, i64>(2)?) != row.get::<_, Option<i64>>(4)?
            || refs.as_array().is_none_or(|a| {
                a.iter().any(|r| {
                    r["project_key"].as_str().is_none() || r["position"].as_u64().is_none()
                })
            })
        {
            return Err(invalid_backup("Backup trash snapshot is invalid"));
        }
    }
    Ok(())
}

fn verify_payloads(c: &Files, db: &Connection) -> Result<()> {
    let mut statement = db.prepare(&format!("SELECT {} FROM tasks", tasks::TASK_BODY))?;
    let mut rows = statement.query([])?;
    while let Some(row) = rows.next()? {
        c.check_cancel()?;
        let _: crate::task_contract::TaskRecord = serde_json::from_str(text_column(row, 0)?)?;
    }
    let invalid = db.prepare("SELECT 1 FROM image_batch_plans p WHERE NOT EXISTS(SELECT 1 FROM image_batch_sources s WHERE s.id=p.id)
        OR (SELECT count(*) FROM image_batch_inputs i WHERE i.batch_id=p.id)!=json_array_length(p.body,'$.jobs')
        OR EXISTS(SELECT 1 FROM image_batch_inputs i WHERE i.batch_id=p.id AND (i.job_index<0 OR i.job_index>=json_array_length(p.body,'$.jobs') OR json_type(i.body,'$.taskInput') IS NOT 'object' OR json_type(i.body,'$.snapshot') IS NOT 'object')) LIMIT 1")?.exists([])?;
    if invalid {
        return Err(invalid_backup("Backup image batch inputs are incomplete"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};

    #[test]
    fn copy_receipt_matches_after_rename_and_detects_tampering() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().to_path_buf();
        let source = root.join("src");
        let target = root.join("dst");
        fs::create_dir_all(&source).unwrap();
        fs::create_dir_all(&target).unwrap();

        let mut png_bytes = b"\x89PNG\r\n\x1a\n".to_vec();
        png_bytes.extend_from_slice(&[0x42; 8192]);
        let hash = hex::encode(Sha256::digest(&png_bytes));
        let relative = object_relative(&hash).unwrap();
        let source_file = source.join(&relative);
        fs::create_dir_all(source_file.parent().unwrap()).unwrap();
        fs::write(&source_file, &png_bytes).unwrap();

        let files = Files {
            root: root.clone(),
            workspace_id: "ws-test".into(),
            cancel: Arc::new(AtomicBool::new(false)),
            job: None,
        };
        let expected = json!({
            "bytes": png_bytes.len() as u64,
            "sha256": hash,
            "mime": "image/png"
        });
        let entry = json!({
            "hash": hash,
            "bytes": png_bytes.len() as u64,
            "mime": "image/png"
        });

        // Fresh copy returns a receipt whose FileId + Version match after rename.
        let receipt = copy(&files, &source, &target, &relative, &expected)
            .unwrap()
            .expect("fresh copy must return CopyReceipt");
        assert_eq!(receipt.bytes, png_bytes.len() as u64);
        assert_eq!(receipt.sha256, hash);
        assert_eq!(receipt.mime.as_deref(), Some("image/png"));
        assert!(
            verify_receipt_media(&files, &target, &entry, &receipt).unwrap(),
            "fresh CopyReceipt must hit fast-path verification"
        );

        // Re-running copy on an existing completed target reuses it and returns None.
        assert!(
            copy(&files, &source, &target, &relative, &expected)
                .unwrap()
                .is_none()
        );

        // Wrong expected MIME is rejected during streaming copy.
        let bad_target = root.join("dst-bad-mime");
        fs::create_dir_all(&bad_target).unwrap();
        let bad_expected = json!({
            "bytes": png_bytes.len() as u64,
            "sha256": hash,
            "mime": "image/jpeg"
        });
        assert!(copy(&files, &source, &bad_target, &relative, &bad_expected).is_err());

        // Tampering with the copied file invalidates the receipt so full SHA-256 catches it.
        let copied_path = target.join(&relative);
        let mut tampered = png_bytes.clone();
        tampered[100] ^= 0xff;
        fs::write(&copied_path, &tampered).unwrap();
        assert!(
            !verify_receipt_media(&files, &target, &entry, &receipt).unwrap(),
            "tampered file must miss receipt fast-path"
        );
        assert!(verify_snapshot_media(&files, &target, &entry).is_err());
    }
}
