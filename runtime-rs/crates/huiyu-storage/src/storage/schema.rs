use super::*;
use rusqlite::params;
use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::{Component, Path},
};

pub(super) fn safe(root: &Path, relative: impl AsRef<Path>) -> Result<PathBuf> {
    let relative = relative.as_ref();
    if relative
        .components()
        .any(|c| !matches!(c, Component::Normal(_) | Component::CurDir))
    {
        return Err(conflict("MEDIA_INVALID", "Workspace path escapes its root"));
    }
    #[cfg(windows)]
    if relative.components().any(|part| match part {
        Component::Normal(name) => {
            let name = name.to_string_lossy();
            name.contains(':') || name.ends_with(['.', ' '])
        }
        _ => false,
    }) {
        return Err(conflict(
            "MEDIA_INVALID",
            "Workspace path has an unsupported Windows component",
        ));
    }
    let target = root.join(relative);
    let mut current = PathBuf::new();
    for part in target.components() {
        current.push(part);
        // Drive prefixes (C: or \\?\C:) only become valid paths once their root separator is appended.
        // Calling symlink_metadata("C:") resolves the process CWD on drive C:, not C:\.
        #[cfg(windows)]
        if matches!(
            part,
            Component::Prefix(prefix)
                if matches!(
                    prefix.kind(),
                    std::path::Prefix::Disk(_) | std::path::Prefix::VerbatimDisk(_)
                )
        ) {
            continue;
        }
        match fs::symlink_metadata(&current) {
            Ok(stat) if reparse(&stat) => {
                return Err(conflict(
                    "MEDIA_INVALID",
                    "Workspace symlinks and reparse points are not supported",
                ));
            }
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => return Err(error.into()),
            _ => {}
        }
    }
    Ok(target)
}
pub(super) fn safe_below_verified_root(root: &Path, relative: impl AsRef<Path>) -> Result<PathBuf> {
    let relative = relative.as_ref();
    if relative
        .components()
        .any(|c| !matches!(c, Component::Normal(_) | Component::CurDir))
    {
        return Err(conflict("MEDIA_INVALID", "Workspace path escapes its root"));
    }
    #[cfg(windows)]
    if relative.components().any(|part| match part {
        Component::Normal(name) => {
            let name = name.to_string_lossy();
            name.contains(':') || name.ends_with(['.', ' '])
        }
        _ => false,
    }) {
        return Err(conflict(
            "MEDIA_INVALID",
            "Workspace path has an unsupported Windows component",
        ));
    }
    let mut current = root.to_path_buf();
    for part in relative.components() {
        if matches!(part, Component::CurDir) {
            continue;
        }
        current.push(part);
        match fs::symlink_metadata(&current) {
            Ok(stat) if reparse(&stat) => {
                return Err(conflict(
                    "MEDIA_INVALID",
                    "Workspace symlinks and reparse points are not supported",
                ));
            }
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => return Err(error.into()),
            _ => {}
        }
    }
    Ok(current)
}
fn reparse(stat: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        stat.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        stat.file_type().is_symlink()
    }
}
pub(super) fn sync_dir(directory: &Path) -> Result<()> {
    #[cfg(not(windows))]
    {
        fs::File::open(directory)?.sync_all()?;
    }
    #[cfg(windows)]
    {
        let _ = directory;
    }
    Ok(())
}
pub(super) fn write_new(file: &Path, value: &Value) -> Result<()> {
    let mut output = OpenOptions::new().write(true).create_new(true).open(file)?;
    output.write_all(canonical::stringify(value).as_bytes())?;
    output.sync_all()?;
    sync_dir(file.parent().unwrap())
}
fn atomic_json(root: &Path, name: &str, value: &Value) -> Result<()> {
    let pending = safe(root, format!("{name}.{}.pending", uuid::Uuid::new_v4()))?;
    write_new(&pending, value)?;
    fs::rename(pending, safe(root, name)?)?;
    sync_dir(root)
}
pub(super) struct Owner {
    file: PathBuf,
    identity: Value,
    released: bool,
}
struct OwnerInitialization<'a> {
    path: &'a Path,
    output: fs::File,
    committed: bool,
}
impl Drop for OwnerInitialization<'_> {
    fn drop(&mut self) {
        if self.committed {
            return;
        }
        let cleanup = (|| -> Result<()> {
            // Retain the created handle through the identity check and unlink;
            // incomplete JSON cannot prove ownership of a replaced path.
            let path = safe(self.path.parent().unwrap(), ".workspace-owner.json")?;
            if crate::file_identity::opened(&self.output)?
                != crate::file_identity::path(&path, false)?
            {
                return Err(conflict(
                    "WORKSPACE_LOCK_CHANGED",
                    "Initialization lock changed; retained",
                ));
            }
            fs::remove_file(path)?;
            sync_dir(self.path.parent().unwrap())
        })();
        if let Err(error) = cleanup {
            eprintln!("workspace owner initialization cleanup: {error}");
        }
    }
}
impl Owner {
    fn acquire(root: &Path, workspace_id: &str) -> Result<Self> {
        let file = safe(root, ".workspace-owner.json")?;
        let identity = json!({"workspaceId":workspace_id,"nonce":uuid::Uuid::new_v4().to_string(),"pid":std::process::id(),"startedAt":now()});
        let output = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&file)
            .map_err(|e| {
                if e.kind() == std::io::ErrorKind::AlreadyExists {
                    ApiError::new(
                        423,
                        "WORKSPACE_LOCKED",
                        "Workspace already has an owner; exited owners require host recovery",
                    )
                } else {
                    e.into()
                }
            })?;
        let mut pending = OwnerInitialization {
            path: &file,
            output,
            committed: false,
        };
        pending
            .output
            .write_all(canonical::stringify(&identity).as_bytes())?;
        pending.output.sync_all()?;
        sync_dir(root)?;
        pending.committed = true;
        drop(pending);
        Ok(Self {
            file,
            identity,
            released: false,
        })
    }
    pub(super) fn check(&self) -> Result<()> {
        safe(self.file.parent().unwrap(), ".workspace-owner.json")?;
        let current: Value = serde_json::from_slice(&fs::read(&self.file)?)?;
        if self.released || current != self.identity {
            return Err(conflict(
                "WORKSPACE_LOCK_CHANGED",
                "Workspace ownership changed; lock retained",
            ));
        }
        Ok(())
    }
    pub(super) fn release(&mut self) -> Result<()> {
        if self.released {
            return Ok(());
        }
        let current: Value = serde_json::from_slice(&fs::read(&self.file)?)?;
        if current != self.identity {
            return Err(conflict(
                "WORKSPACE_LOCK_CHANGED",
                "Workspace ownership changed; lock retained",
            ));
        }
        fs::remove_file(&self.file)?;
        sync_dir(self.file.parent().unwrap())?;
        self.released = true;
        Ok(())
    }
}
impl Drop for Owner {
    fn drop(&mut self) {
        if !self.released
            && let Err(error) = self.release()
        {
            eprintln!("workspace owner: {error}");
        }
    }
}

pub(super) const VERSION: i64 = 9;
fn supported(version: i64) -> bool {
    (1..=VERSION).contains(&version)
}
pub(super) fn open(
    root: PathBuf,
    workspace_id: String,
    epoch: String,
    create: bool,
    derivatives: Arc<super::thumbnail::Cache>,
    gallery_catalog: Arc<std::sync::Mutex<Option<super::gallery::CatalogCache>>>,
    gallery_page_count: Arc<std::sync::Mutex<lru::LruCache<(i64, String, String), i64>>>,
) -> Result<Context> {
    let root = normalize_root(root)?;
    if !root.is_absolute()
        || root.parent().is_none()
        || root.to_string_lossy().starts_with("\\\\")
        || root.to_string_lossy().starts_with("//")
        || workspace_id.is_empty()
        || workspace_id.len() > 128
        || !workspace_id.as_bytes()[0].is_ascii_alphanumeric()
        || !workspace_id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
    {
        return Err(conflict(
            "WORKSPACE_IDENTITY",
            "A named workspace on an explicit local directory is required",
        ));
    }
    safe(&root, "")?;
    if !root.exists() && create {
        fs::create_dir_all(&root)?;
    }
    if !root.is_dir() {
        return Err(conflict(
            "WORKSPACE_IDENTITY",
            "Workspace directory is unavailable",
        ));
    }
    let owner = Owner::acquire(&root, &workspace_id)?;
    let identity_file = safe(&root, "workspace.json")?;
    let database_file = safe(&root, "huiyu.sqlite3")?;
    let exists = database_file.exists();
    if exists != identity_file.exists() || (!exists && !create) {
        return Err(conflict(
            "WORKSPACE_IDENTITY",
            "Workspace identity or database is missing; repair required",
        ));
    }
    let mut identity = if exists {
        serde_json::from_slice::<Value>(&fs::read(&identity_file)?)?
    } else {
        let value =
            json!({"workspaceId":workspace_id,"databaseKind":"huiyu-workspace","schemaVersion":1});
        write_new(&identity_file, &value)?;
        value
    };
    if identity["workspaceId"] != workspace_id
        || identity["databaseKind"] != "huiyu-workspace"
        || !identity["schemaVersion"].as_i64().is_some_and(supported)
    {
        return Err(conflict(
            "WORKSPACE_IDENTITY",
            "Workspace identity or format is unsupported",
        ));
    }
    for suffix in ["-wal", "-shm"] {
        safe(&root, format!("huiyu.sqlite3{suffix}"))?;
    }
    let db = Connection::open(database_file)?;
    db.busy_timeout(std::time::Duration::from_secs(5))?;
    db.set_prepared_statement_cache_capacity(64);
    let mut version: i64 = db.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    if (exists && !supported(version)) || (!exists && version != 0) {
        return Err(conflict(
            "WORKSPACE_SCHEMA",
            "Unsupported workspace schema; repair required",
        ));
    }
    db.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; BEGIN IMMEDIATE;")?;
    if !exists {
        db.execute_batch(include_str!("schema.sql"))?;
        for (key, value) in [
            ("workspaceId", workspace_id.as_str()),
            ("databaseKind", "huiyu-workspace"),
            ("schemaVersion", "1"),
            ("revision", "0"),
            ("writerEpoch", epoch.as_str()),
        ] {
            db.execute("INSERT INTO meta VALUES(?,?)", params![key, value])?;
        }
        db.execute("INSERT INTO schema_migrations VALUES(1,?)", [now()])?;
        version = 1;
    } else {
        verify_identity(&db, &workspace_id, version)?;
        db.execute("UPDATE meta SET value=? WHERE key='writerEpoch'", [&epoch])?;
    }
    db.execute_batch("COMMIT")?;
    let intent_file = safe(&root, "schema-upgrade.json")?;
    if intent_file.exists() {
        let intent: Value = serde_json::from_slice(&fs::read(&intent_file)?)?;
        let from = intent["from"].as_i64().unwrap_or(0);
        let to = intent["to"].as_i64().unwrap_or(0);
        if intent["workspaceId"] != workspace_id
            || !supported(from)
            || !supported(to)
            || to <= from
            || ![from, to].contains(&version)
            || ![json!(from), json!(to)].contains(&identity["schemaVersion"])
        {
            return Err(conflict(
                "WORKSPACE_SCHEMA",
                "Unrecognized interrupted schema migration",
            ));
        }
        if version == from {
            upgrade(&db, from, to)?;
            version = to;
        }
        identity["schemaVersion"] = json!(version);
        atomic_json(&root, "workspace.json", &identity)?;
        fs::remove_file(&intent_file)?;
        sync_dir(&root)?;
    }
    if identity["schemaVersion"] != version {
        return Err(conflict(
            "WORKSPACE_IDENTITY",
            "Workspace identity and database versions differ",
        ));
    }
    if version < VERSION {
        atomic_json(
            &root,
            "schema-upgrade.json",
            &json!({"workspaceId":workspace_id,"from":version,"to":VERSION}),
        )?;
        upgrade(&db, version, VERSION)?;
        identity["schemaVersion"] = json!(VERSION);
        atomic_json(&root, "workspace.json", &identity)?;
        fs::remove_file(intent_file)?;
        sync_dir(&root)?;
    }
    verify_identity(&db, &workspace_id, VERSION)?;
    // Switch WAL writer to crash-safe NORMAL sync + warm page cache before
    // running idempotent index/subsystem initialization to avoid redundant boot fsyncs.
    db.execute_batch(
        "PRAGMA synchronous=NORMAL; PRAGMA temp_store=MEMORY;
         PRAGMA cache_size=-32768; PRAGMA mmap_size=134217728;",
    )?;
    // Reapply access paths on open so upgraded workspaces and restored older snapshots
    // receive live/deleted artwork, reverse deletion/FK and unsettled task access paths.
    db.execute_batch(
        "CREATE INDEX IF NOT EXISTS artworks_live_id ON artworks(id_key) WHERE deleted_at IS NULL;
         CREATE INDEX IF NOT EXISTS artworks_deleted_id ON artworks(id_key) WHERE deleted_at IS NOT NULL;
         CREATE INDEX IF NOT EXISTS project_artworks_artwork ON project_artworks(artwork_key);
         CREATE INDEX IF NOT EXISTS media_aliases_hash ON media_aliases(hash);
         CREATE INDEX IF NOT EXISTS media_refs_hash ON media_refs(hash);
         CREATE INDEX IF NOT EXISTS leases_operation_key ON leases(operation_key);
         CREATE INDEX IF NOT EXISTS tasks_unsettled ON tasks(task_id) WHERE upstream_settled=0;
         CREATE INDEX IF NOT EXISTS tasks_revision ON tasks(principal_id,json_extract(record_json,'$.revision'));
         CREATE INDEX IF NOT EXISTS image_batches_principal_revision ON image_batch_plans(principal,revision);
         DROP INDEX IF EXISTS tasks_recovery_scan;
         CREATE INDEX IF NOT EXISTS tasks_recovery_scan_v2 ON tasks(principal_id) WHERE json_extract(record_json,'$.deliveryState') != 'discarded' AND (upstream_settled=0 OR (json_extract(record_json,'$.status')='succeeded' AND json_extract(record_json,'$.resultState')!='available') OR (json_extract(record_json,'$.status')='cancelled' AND json_extract(record_json,'$.recoveryState')!='normal' AND json_extract(record_json,'$.submissionIntentAt') IS NULL AND json_extract(record_json,'$.cancelRequestedAt') IS NOT NULL));",
    )?;
    super::tasks::initialize(&db)?;
    super::garbage::initialize(&db)?;
    super::artwork_index::initialize(&db)?;
    super::profile::initialize_search(&db)?;
    super::profile::initialize_legacy(&db)?;
    let mut context = database_context(
        db,
        root,
        workspace_id,
        epoch,
        derivatives,
        gallery_catalog,
        gallery_page_count,
        Some(owner),
    );
    migration::repair_activated(&mut context)?;
    super::verification::recover_staging(&context)?;
    Ok(context)
}

pub(super) fn open_reader(
    root: PathBuf,
    workspace_id: String,
    epoch: String,
    derivatives: Arc<super::thumbnail::Cache>,
    gallery_catalog: Arc<std::sync::Mutex<Option<super::gallery::CatalogCache>>>,
    gallery_page_count: Arc<std::sync::Mutex<lru::LruCache<(i64, String, String), i64>>>,
) -> Result<Context> {
    let root = normalize_root(root)?;
    let file = safe(&root, "huiyu.sqlite3")?;
    for suffix in ["-wal", "-shm"] {
        safe(&root, format!("huiyu.sqlite3{suffix}"))?;
    }
    let db = Connection::open_with_flags(
        file,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    db.busy_timeout(std::time::Duration::from_secs(5))?;
    db.set_prepared_statement_cache_capacity(32);
    db.execute_batch(
        "PRAGMA query_only=ON; PRAGMA synchronous=NORMAL; PRAGMA cache_size=-16384;
         PRAGMA mmap_size=33554432; PRAGMA temp_store=MEMORY;",
    )?;
    verify_identity(&db, &workspace_id, VERSION)?;
    Ok(database_context(
        db,
        root,
        workspace_id,
        epoch,
        derivatives,
        gallery_catalog,
        gallery_page_count,
        None,
    ))
}

fn database_context(
    db: Connection,
    root: PathBuf,
    workspace_id: String,
    epoch: String,
    derivatives: Arc<super::thumbnail::Cache>,
    gallery_catalog: Arc<std::sync::Mutex<Option<super::gallery::CatalogCache>>>,
    gallery_page_count: Arc<std::sync::Mutex<lru::LruCache<(i64, String, String), i64>>>,
    owner: Option<Owner>,
) -> Context {
    Context {
        db,
        task_journal: Default::default(),
        derivatives,
        gallery_catalog,
        gallery_page_count,
        image_batch_recovery: None,
        studio_board: Default::default(),
        task_payloads: Default::default(),
        root,
        workspace_id,
        epoch,
        owner,
        cancel: Arc::new(AtomicBool::new(false)),
        result_commits: Default::default(),
        upload: None,
        migration_records: None,
        migration_verification: None,
        restore_commit: None,
        media_verified: None,
        read_verification: None,
        job: None,
    }
}
fn normalize_root(root: PathBuf) -> Result<PathBuf> {
    if !root.is_absolute() {
        return Err(conflict(
            "WORKSPACE_IDENTITY",
            "An explicit absolute workspace directory is required",
        ));
    }
    let mut normalized = PathBuf::new();
    for component in root.components() {
        match component {
            Component::ParentDir => {
                if !normalized.pop() {
                    return Err(conflict(
                        "WORKSPACE_IDENTITY",
                        "Workspace path escapes its root",
                    ));
                }
            }
            Component::CurDir => {}
            component => normalized.push(component),
        }
    }
    Ok(normalized)
}
fn verify_identity(db: &Connection, id: &str, version: i64) -> Result<()> {
    for (key, expected) in [
        ("workspaceId", id.to_string()),
        ("databaseKind", "huiyu-workspace".into()),
        ("schemaVersion", version.to_string()),
    ] {
        let actual: String =
            db.query_row("SELECT value FROM meta WHERE key=?", [key], |r| r.get(0))?;
        if actual != expected {
            return Err(conflict(
                "WORKSPACE_IDENTITY",
                "Workspace database identity mismatch",
            ));
        }
    }
    let history: i64 = db.query_row("SELECT MAX(version) FROM schema_migrations", [], |r| {
        r.get(0)
    })?;
    if history != version {
        return Err(conflict(
            "WORKSPACE_SCHEMA",
            "Workspace migration history is inconsistent",
        ));
    }
    Ok(())
}
fn upgrade(db: &Connection, from: i64, to: i64) -> Result<()> {
    db.execute_batch("BEGIN IMMEDIATE")?;
    for version in from + 1..=to {
        db.execute_batch(match version {
            2 => include_str!("migration-schema.sql"),
            3 => include_str!("task-schema.sql"),
            4 => include_str!("archive-schema.sql"),
            5 => include_str!("workflow-schema.sql"),
            6 => include_str!("payload-schema.sql"),
            7 => include_str!("studio-schema.sql"),
            8 => include_str!("studio-video-schema.sql"),
            9 => include_str!("studio-export-schema.sql"),
            _ => unreachable!(),
        })?;
        if version == 6 {
            super::image_batches::migrate(db)?;
            super::tasks::migrate_payloads(db)?;
        }
        db.execute(
            "INSERT INTO schema_migrations VALUES(?,?)",
            params![version, now()],
        )?;
    }
    db.execute(
        "UPDATE meta SET value=? WHERE key='schemaVersion'",
        [to.to_string()],
    )?;
    db.pragma_update(None, "user_version", to)?;
    db.execute_batch("COMMIT")?;
    Ok(())
}
