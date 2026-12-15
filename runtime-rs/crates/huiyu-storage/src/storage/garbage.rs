use super::*;
mod discovery;
pub(super) use discovery::{Candidates, Completion, Discovery};

use crate::file_identity;
use rusqlite::{OptionalExtension, params};
use std::{collections::HashMap, fs, time::UNIX_EPOCH};

pub(super) enum Prepared {
    Complete(Value),
    Discover(Box<Discovery>),
}
fn validate(c: &Context, principal: &str, command: &Value) -> Result<()> {
    c.check_cancel()?;
    if principal.is_empty() {
        return Err(ApiError::new(
            401,
            "UNAUTHORIZED",
            "Desktop principal is required",
        ));
    }
    if command["kind"] != "collectGarbage" {
        return Err(invalid("Unknown garbage collection command"));
    }
    let id = string(command, "operationId")?;
    if id.is_empty() || id.len() > 200 {
        return Err(invalid("A stable operation ID is required"));
    }
    c.writer()?;
    c.owner()?.check()
}
pub(super) fn receipt(c: &Context, principal: &str, command: &Value) -> Result<Option<Value>> {
    validate(c, principal, command)?;
    Ok(c.operation_receipt(principal, command)?
        .and_then(|(_, receipt)| receipt))
}
pub(super) fn initialize(db: &Connection) -> Result<()> {
    let transaction = db.unchecked_transaction()?;
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS staging_key_index (
            staging_key TEXT NOT NULL,
            kind TEXT NOT NULL,
            owner_id TEXT NOT NULL,
            slot TEXT NOT NULL,
            PRIMARY KEY(staging_key, kind, owner_id, slot)
         ) WITHOUT ROWID;
         CREATE TABLE IF NOT EXISTS staging_key_dirty (
            kind TEXT NOT NULL,
            owner_id TEXT NOT NULL,
            slot TEXT NOT NULL,
            PRIMARY KEY(kind, owner_id, slot)
         ) WITHOUT ROWID;
         CREATE TRIGGER IF NOT EXISTS staging_key_output_insert AFTER INSERT ON task_outputs BEGIN
            INSERT OR IGNORE INTO staging_key_dirty VALUES('output', NEW.task_id, CAST(NEW.output_index AS TEXT));
         END;
         CREATE TRIGGER IF NOT EXISTS staging_key_input_insert AFTER INSERT ON task_inputs BEGIN
            INSERT OR IGNORE INTO staging_key_dirty VALUES('input', NEW.task_id, NEW.name);
         END;
         CREATE TRIGGER IF NOT EXISTS staging_key_mig_media_insert AFTER INSERT ON migration_media BEGIN
            INSERT OR IGNORE INTO staging_key_dirty VALUES('migration_media', NEW.migration_id, NEW.alias);
         END;
         CREATE TRIGGER IF NOT EXISTS staging_key_mig_item_insert AFTER INSERT ON migration_items BEGIN
            INSERT OR IGNORE INTO staging_key_dirty VALUES('migration_item', NEW.migration_id, NEW.item_id);
         END;",
    )?;
    let version: Option<String> = db
        .query_row(
            "SELECT value FROM meta WHERE key='stagingKeyIndexVersion'",
            [],
            |row| row.get(0),
        )
        .optional()?;
    if version.as_deref() != Some("1") {
        db.execute_batch(
            "DELETE FROM staging_key_index;
             INSERT OR IGNORE INTO staging_key_dirty
                SELECT 'output', task_id, CAST(output_index AS TEXT) FROM task_outputs;
             INSERT OR IGNORE INTO staging_key_dirty
                SELECT 'input', task_id, name FROM task_inputs;
             INSERT OR IGNORE INTO staging_key_dirty
                SELECT 'migration_media', migration_id, alias FROM migration_media;
             INSERT OR IGNORE INTO staging_key_dirty
                SELECT 'migration_item', migration_id, item_id FROM migration_items;
             INSERT OR REPLACE INTO meta VALUES('stagingKeyIndexVersion','1');",
        )?;
    }
    transaction.commit()?;
    Ok(())
}

fn staging_key_for(kind: &str, owner_id: &str, slot: &str) -> Option<String> {
    match kind {
        "output" => Some(canonical::digest(format!("task:{owner_id}:{slot}"))),
        "input" => Some(canonical::digest(format!("input:{owner_id}:{slot}"))),
        "migration_media" => Some(migration::key(owner_id, slot)),
        "migration_item" => Some(migration::key(owner_id, &format!("record:{slot}"))),
        _ => None,
    }
}

fn flush_staging_dirty(c: &Context) -> Result<()> {
    flush_staging_dirty_conn(&c.db, &c.cancel)
}

fn flush_staging_dirty_conn(db: &Connection, cancel: &AtomicBool) -> Result<()> {
    const CHUNK: usize = 2048;
    loop {
        if cancel.load(Ordering::Relaxed) {
            return Err(ApiError::new(499, "CANCELLED", "Storage request was cancelled"));
        }
        let pending: Vec<(String, String, String)> = {
            let mut stmt = db.prepare_cached(
                "SELECT kind, owner_id, slot FROM staging_key_dirty LIMIT ?1",
            )?;
            let rows = stmt.query_map([CHUNK as i64], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?))
            })?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };
        if pending.is_empty() {
            return Ok(());
        }
        let transaction = db.unchecked_transaction()?;
        {
            let mut insert = transaction.prepare_cached(
                "INSERT OR IGNORE INTO staging_key_index(staging_key, kind, owner_id, slot) VALUES(?1, ?2, ?3, ?4)",
            )?;
            let mut delete = transaction.prepare_cached(
                "DELETE FROM staging_key_dirty WHERE kind=?1 AND owner_id=?2 AND slot=?3",
            )?;
            for (kind, owner_id, slot) in &pending {
                if let Some(key) = staging_key_for(kind, owner_id, slot) {
                    insert.execute(params![key, kind, owner_id, slot])?;
                }
                delete.execute(params![kind, owner_id, slot])?;
            }
        }
        transaction.commit()?;
        if pending.len() < CHUNK {
            return Ok(());
        }
    }
}

pub(super) fn prepare(c: &mut Context, principal: &str, command: &Value) -> Result<Prepared> {
    validate(c, principal, command)?;
    let (key, previous) = c.transaction(|c| c.start_operation(principal, command))?;
    if let Some(receipt) = previous {
        return Ok(Prepared::Complete(receipt));
    }
    flush_staging_dirty(c)?;
    Ok(Prepared::Discover(Box::new(Discovery::new(
        c,
        key,
        command["operationId"].clone(),
    )?)))
}
pub(super) fn finish(
    c: &mut Context,
    completion: Completion,
    candidates: Result<Candidates>,
) -> Result<Value> {
    c.cancel = completion.cancel.clone();
    c.check_cancel()?;
    let candidates = candidates?;
    completion.check(c)?;
    let (receipt, expired_files, removed_hashes, staging_files) = c.transaction(|c| {
        let mut removed = 0;
        let mut expired_files = Vec::new();
        let mut removed_hashes = Vec::new();
        let mut staging_files: Vec<(PathBuf, bool)> = Vec::new();
        for candidate in candidates.expired {
            c.check_cancel()?;
            if protected(c, &candidate.hash)? { continue; }
            if let Some(file) = candidate.current(&c.root)? {
                completion.check(c)?;
                if c.media_verified.as_ref().is_some_and(|proof| proof.hash() == candidate.hash) {
                    c.media_verified = None;
                }
                remove_db_metadata(c, &candidate.hash)?;
                expired_files.push(file);
                removed_hashes.push(candidate.hash);
                removed += 1;
            }
        }
        for hash in candidates.missing {
            c.check_cancel()?;
            let recorded: bool = c.db.prepare_cached("SELECT EXISTS(SELECT 1 FROM media_objects WHERE hash=?)")?.query_row([&hash], |row| row.get(0))?;
            if !recorded || protected(c, &hash)? || !discovery::missing(&media::object_path(&c.root, &hash)?)? { continue; }
            completion.check(c)?;
            if c.media_verified.as_ref().is_some_and(|proof| proof.hash() == hash) {
                c.media_verified = None;
            }
            remove_db_metadata(c, &hash)?;
            removed_hashes.push(hash);
            removed += 1;
        }
        for candidate in candidates.staging {
            c.check_cancel()?;
            if candidate.protected(c)? || !candidate.eligible(&c.db)? { continue; }
            if let Some(file) = candidate.current(&c.root)? {
                completion.check(c)?;
                if c.media_verified.as_ref().is_some_and(|proof| proof.path == file) {
                    c.media_verified = None;
                }
                staging_files.push((file, candidate.empty()));
            }
        }
        completion.check(c)?;
        let receipt=json!({"operationId":completion.operation_id,"kind":"collectGarbage","revision":c.next_revision()?,"removed":removed});
        c.commit_operation(&completion.key,&receipt)?;
        Ok((receipt, expired_files, removed_hashes, staging_files))
    })?;
    // Phase 2: unlink files and cached derivatives AFTER SQLite commit so a
    // mid-transaction cancellation or rollback never leaves phantom DB rows
    // pointing to deleted blobs, and NTFS syscalls never stall the write lock.
    for file in expired_files {
        let _ = fs::remove_file(file);
    }
    if !removed_hashes.is_empty() {
        for hash in &removed_hashes {
            let _ = c.derivatives.1.remove(&c.root, hash);
        }
        remove_cached_derivatives(&c.root, &removed_hashes);
    }
    for (file, empty) in staging_files {
        if empty {
            let _ = fs::remove_dir(file);
        } else {
            let _ = fs::remove_file(&file);
            if let Some(folder) = file.parent()
                && fs::read_dir(folder).ok().and_then(|mut it| it.next()).is_none()
            {
                let _ = fs::remove_dir(folder);
            }
        }
    }
    Ok(receipt)
}
fn protected(c: &Context, hash: &str) -> Result<bool> {
    if c.migration_verification
        .as_ref()
        .is_some_and(|pending| pending.protects(hash))
    {
        return Ok(true);
    }
    if c.upload
        .as_ref()
        .is_some_and(|pending| pending.hash() == hash)
    {
        return Ok(true);
    }
    if c.result_commit
        .as_ref()
        .is_some_and(|job| job.hash() == hash)
    {
        return Ok(true);
    }
    if c.restore_commit
        .as_ref()
        .is_some_and(|pending| pending.protects(hash))
    {
        return Ok(true);
    }
    Ok(c.db.prepare_cached("SELECT EXISTS(SELECT 1 FROM media_refs WHERE hash=?1) OR EXISTS(SELECT 1 FROM leases WHERE hash=?1)")?
        .query_row([hash], |row| row.get(0))?)
}
fn expired(stat: &fs::Metadata) -> Result<bool> {
    Ok(stat
        .modified()?
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
        <= now() - records::RETENTION)
}
fn remove_db_metadata(c: &Context, hash: &str) -> Result<()> {
    c.derivatives.forget(hash);
    c.db.prepare_cached("DELETE FROM media_aliases WHERE hash=?")?
        .execute([hash])?;
    c.db.prepare_cached("DELETE FROM media_objects WHERE hash=?")?
        .execute([hash])?;
    Ok(())
}

fn remove_cached_derivatives(root: &std::path::Path, hashes: &[String]) {
    if hashes.len() <= 8 {
        for hash in hashes {
            for (version, extension) in [
                ("thumbnails-v1", "jpg"),
                ("thumbnails-rust-v1", "jpg"),
                ("thumbnails-rust-vips-v1", "jpg"),
                ("previews-rust-v1", "webp"),
                ("previews-rust-vips-v1", "webp"),
            ] {
                for suffix in ["", "-1120", "-1680", "-2240", "-3360", "-4480", "-8192"] {
                    if let Ok(thumbnail) = schema::safe(
                        root,
                        format!("cache/{version}/{hash}{suffix}.{extension}"),
                    ) {
                        let _ = fs::remove_file(thumbnail);
                    }
                }
            }
        }
        return;
    }
    let targets: std::collections::HashSet<&str> = hashes.iter().map(String::as_str).collect();
    for (version, extension) in [
        ("thumbnails-v1", "jpg"),
        ("thumbnails-rust-v1", "jpg"),
        ("thumbnails-rust-vips-v1", "jpg"),
        ("previews-rust-v1", "webp"),
        ("previews-rust-vips-v1", "webp"),
    ] {
        let Ok(dir) = schema::safe(root, format!("cache/{version}")) else {
            continue;
        };
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        let suffix_dot = format!(".{extension}");
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(text) = name.to_str() else { continue };
            let Some(stem) = text.strip_suffix(&suffix_dot) else {
                continue;
            };
            let hash = stem.split_once('-').map_or(stem, |(prefix, _)| prefix);
            if targets.contains(hash) {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
}

pub(super) struct Staging {
    key: String,
    alias_hash: Option<String>,
    native: file_identity::Identity,
    proof: Option<discovery::Proof>,
    origin: Option<Origin>,
}
#[derive(Clone)]
enum Origin {
    Operation,
    Result(String, i64, String),
    Input(String, String, String),
    Migration(String, String, bool),
    Retained,
}

fn resolve_indexed_origin(
    db: &Connection,
    kind: &str,
    owner_id: &str,
    slot: &str,
) -> Result<Option<Origin>> {
    match kind {
        "output" => {
            let Ok(index) = slot.parse::<i64>() else {
                return Ok(None);
            };
            let alias: Option<String> = db
                .prepare_cached(
                    "SELECT json_extract(o.media_json,'$.alias') FROM task_outputs o
                     WHERE o.task_id=?1 AND o.output_index=?2
                       AND (o.committed=1 OR EXISTS(SELECT 1 FROM tasks t WHERE t.task_id=o.task_id AND json_extract(t.record_json,'$.deliveryState')='discarded'))",
                )?
                .query_row(params![owner_id, index], |row| row.get(0))
                .optional()?;
            Ok(alias.map(|alias| Origin::Result(owner_id.to_owned(), index, alias)))
        }
        "input" => {
            let alias: Option<String> = db
                .prepare_cached(
                    "SELECT json_extract(media_json,'$.alias') FROM task_inputs
                     WHERE task_id=?1 AND name=?2 AND committed=1",
                )?
                .query_row(params![owner_id, slot], |row| row.get(0))
                .optional()?;
            Ok(alias.map(|alias| Origin::Input(owner_id.to_owned(), slot.to_owned(), alias)))
        }
        "migration_media" => {
            let alias: Option<String> = db
                .prepare_cached(
                    "SELECT m.alias FROM migration_media m
                     JOIN migration_sessions s ON s.migration_id=m.migration_id
                     WHERE m.migration_id=?1 AND m.alias=?2 AND s.state='activated'",
                )?
                .query_row(params![owner_id, slot], |row| row.get(0))
                .optional()?;
            Ok(alias.map(|alias| Origin::Migration(owner_id.to_owned(), alias, false)))
        }
        "migration_item" => {
            let item: Option<String> = db
                .prepare_cached(
                    "SELECT i.item_id FROM migration_items i
                     JOIN migration_sessions s ON s.migration_id=i.migration_id
                     WHERE i.migration_id=?1 AND i.item_id=?2 AND s.state='activated'",
                )?
                .query_row(params![owner_id, slot], |row| row.get(0))
                .optional()?;
            Ok(item.map(|item| Origin::Migration(owner_id.to_owned(), item, true)))
        }
        _ => Ok(None),
    }
}

// Only Discovery calls this streaming classification on its background reader.
fn match_staging(
    completion: &Completion,
    db: &Connection,
    mut window: Vec<Staging>,
) -> Result<Vec<Staging>> {
    if window.is_empty() {
        return Ok(window);
    }
    let mut by_key = HashMap::new();
    for (index, candidate) in window.iter_mut().enumerate() {
        completion.cancelled()?;
        by_key.insert(candidate.key.clone(), index);
        let state: Option<String> = db
            .prepare_cached("SELECT state FROM operations WHERE op_key=?")?
            .query_row([&candidate.key], |row| row.get(0))
            .optional()?;
        if let Some(state) = state {
            candidate.origin = Some(if matches!(state.as_str(), "committed" | "aborted") {
                Origin::Operation
            } else {
                Origin::Retained
            });
        }
    }
    let has_index: bool = db
        .prepare_cached(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='staging_key_index')",
        )?
        .query_row([], |row| row.get(0))?;
    if has_index {
        if window.iter().any(|candidate| candidate.origin.is_none()) {
            let mut lookup = db.prepare_cached(
                "SELECT kind, owner_id, slot FROM staging_key_index WHERE staging_key=?1
                 ORDER BY CASE kind WHEN 'output' THEN 0 WHEN 'input' THEN 1 ELSE 2 END",
            )?;
            for candidate in &mut window {
                if candidate.origin.is_some() {
                    continue;
                }
                completion.cancelled()?;
                let hits: Vec<(String, String, String)> = lookup
                    .query_map([&candidate.key], |row| {
                        Ok((row.get(0)?, row.get(1)?, row.get(2)?))
                    })?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                for (kind, owner_id, slot) in hits {
                    if let Some(origin) = resolve_indexed_origin(db, &kind, &owner_id, &slot)? {
                        candidate.origin = Some(origin);
                        break;
                    }
                }
            }
        }
        if window.iter().any(|candidate| candidate.origin.is_none()) {
            // Check any rows inserted after garbage::prepare flushed staging_key_dirty.
            let mut dirty = db.prepare_cached(
                "SELECT kind, owner_id, slot FROM staging_key_dirty
                 ORDER BY CASE kind WHEN 'output' THEN 0 WHEN 'input' THEN 1 ELSE 2 END",
            )?;
            let mut rows = dirty.query([])?;
            while let Some(row) = rows.next()? {
                completion.cancelled()?;
                let kind: String = row.get(0)?;
                let owner_id: String = row.get(1)?;
                let slot: String = row.get(2)?;
                let Some(key) = staging_key_for(&kind, &owner_id, &slot) else {
                    continue;
                };
                if let Some(&index) = by_key.get(&key)
                    && window[index].origin.is_none()
                    && let Some(origin) = resolve_indexed_origin(db, &kind, &owner_id, &slot)?
                {
                    window[index].origin = Some(origin);
                }
            }
        }
    } else {
        if window.iter().any(|candidate| candidate.origin.is_none()) {
            let mut statement = db.prepare("SELECT o.task_id,o.output_index,json_extract(o.media_json,'$.alias'),'output' FROM task_outputs o WHERE o.committed=1 OR EXISTS(SELECT 1 FROM tasks t WHERE t.task_id=o.task_id AND json_extract(t.record_json,'$.deliveryState')='discarded') UNION ALL SELECT task_id,name,json_extract(media_json,'$.alias'),'input' FROM task_inputs WHERE committed=1")?;
            let mut rows = statement.query([])?;
            while let Some(row) = rows.next()? {
                completion.cancelled()?;
                let task: String = row.get(0)?;
                let alias: String = row.get(2)?;
                let kind: String = row.get(3)?;
                let (key, origin) = if kind == "output" {
                    let index: i64 = row.get(1)?;
                    (
                        canonical::digest(format!("task:{task}:{index}")),
                        Origin::Result(task, index, alias),
                    )
                } else {
                    let name: String = row.get(1)?;
                    (
                        canonical::digest(format!("input:{task}:{name}")),
                        Origin::Input(task, name, alias),
                    )
                };
                assign(&mut window, &by_key, key, origin);
            }
        }
        if window.iter().any(|candidate| candidate.origin.is_none()) {
            let mut statement = db.prepare("SELECT m.migration_id,m.alias,0 FROM migration_media m JOIN migration_sessions s ON s.migration_id=m.migration_id WHERE s.state='activated' UNION ALL SELECT i.migration_id,i.item_id,1 FROM migration_items i JOIN migration_sessions s ON s.migration_id=i.migration_id WHERE s.state='activated'")?;
            let mut rows = statement.query([])?;
            while let Some(row) = rows.next()? {
                completion.cancelled()?;
                let id: String = row.get(0)?;
                let alias: String = row.get(1)?;
                let record: bool = row.get(2)?;
                let name = if record {
                    format!("record:{alias}")
                } else {
                    alias.clone()
                };
                assign(
                    &mut window,
                    &by_key,
                    migration::key(&id, &name),
                    Origin::Migration(id, alias, record),
                );
            }
        }
    }
    let mut selected = Vec::new();
    for candidate in window {
        completion.cancelled()?;
        // The reader snapshot already matched these immutable identities and
        // completed states. The writer will repeat the indexed check before unlink.
        if candidate
            .origin
            .as_ref()
            .is_some_and(|origin| !matches!(origin, Origin::Retained))
            && !candidate.leased(db)?
        {
            selected.push(candidate);
        }
    }
    Ok(selected)
}

fn assign(window: &mut [Staging], by_key: &HashMap<String, usize>, key: String, origin: Origin) {
    if let Some(index) = by_key.get(&key) {
        let candidate = &mut window[*index];
        if candidate.origin.is_none() {
            candidate.origin = Some(origin);
        }
    }
}

impl Staging {
    fn accepts_alias(&self, hash: &str) -> bool {
        match &self.origin {
            Some(Origin::Operation) => true,
            Some(
                Origin::Result(_, _, alias)
                | Origin::Input(_, _, alias)
                | Origin::Migration(_, alias, _),
            ) => hash == canonical::digest(alias),
            _ => false,
        }
    }
    fn leased(&self, db: &Connection) -> Result<bool> {
        Ok(db
            .prepare_cached("SELECT EXISTS(SELECT 1 FROM leases WHERE id=?1 OR operation_key=?1)")?
            .query_row([&self.key], |row| row.get(0))?)
    }
    pub fn protected(&self, c: &Context) -> Result<bool> {
        Ok(c.result_commit
            .as_ref()
            .is_some_and(|job| job.key() == self.key)
            || c.upload.as_ref().is_some_and(|job| job.key() == self.key)
            || self.leased(&c.db)?)
    }
    pub fn eligible(&self, db: &Connection) -> Result<bool> {
        let alias: Option<String> = match &self.origin {
            Some(Origin::Operation) => return Ok(db.prepare_cached("SELECT EXISTS(SELECT 1 FROM operations WHERE op_key=? AND state IN ('committed','aborted'))")?
                .query_row([&self.key], |row| row.get(0))?),
            Some(Origin::Result(task, index, alias)) => {
                let stored: Option<String> = db.prepare_cached("SELECT json_extract(o.media_json,'$.alias') FROM task_outputs o WHERE o.task_id=? AND o.output_index=? AND (o.committed=1 OR EXISTS(SELECT 1 FROM tasks t WHERE t.task_id=o.task_id AND json_extract(t.record_json,'$.deliveryState')='discarded'))")?
                    .query_row(params![task,index], |row| row.get(0)).optional()?;
                stored.filter(|stored| stored == alias)
            }
            Some(Origin::Input(task, name, alias)) => {
                let stored: Option<String> = db.prepare_cached("SELECT json_extract(media_json,'$.alias') FROM task_inputs WHERE task_id=? AND name=? AND committed=1")?
                    .query_row(params![task,name], |row| row.get(0)).optional()?;
                stored.filter(|stored| stored == alias)
            }
            Some(Origin::Migration(id, alias, record)) => {
                let query = if *record {
                    "SELECT i.item_id FROM migration_items i JOIN migration_sessions s ON s.migration_id=i.migration_id WHERE i.migration_id=? AND i.item_id=? AND s.state='activated'"
                } else {
                    "SELECT m.alias FROM migration_media m JOIN migration_sessions s ON s.migration_id=m.migration_id WHERE m.migration_id=? AND m.alias=? AND s.state='activated'"
                };
                db.prepare_cached(query)?.query_row(params![id,alias], |row| row.get(0)).optional()?
            }
            _ => None,
        };
        Ok(alias.is_some_and(|alias| {
            self.alias_hash
                .as_ref()
                .is_none_or(|hash| *hash == canonical::digest(alias))
        }))
    }
    pub fn empty(&self) -> bool {
        self.alias_hash.is_none()
    }
    pub fn current(&self, root: &std::path::Path) -> Result<Option<PathBuf>> {
        let folder = schema::safe(root, format!("media/staging/{}", self.key))?;
        if discovery::missing(&folder)? || file_identity::path(&folder, true)? != self.native {
            return Ok(None);
        }
        match (&self.alias_hash, &self.proof) {
            (Some(alias), Some(proof)) => {
                let path = schema::safe(&folder, alias)?;
                Ok(proof.current(&path)?.then_some(path))
            }
            (None, None) => Ok(fs::read_dir(&folder)?.next().is_none().then_some(folder)),
            _ => Ok(None),
        }
    }
}
