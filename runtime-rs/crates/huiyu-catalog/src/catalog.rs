//! Record content authority. JSON is an explicit seed/export, never a second writer.
mod alias_cache;
mod authoring;
mod cache_scope;
mod check;
mod codec;
mod compact;
mod dependencies;
mod facet_cache;
mod import;
mod indexes;
mod migration;
mod projection_cache;
mod projection_snapshot;
mod prompt_guard;
mod provenance;
mod query;
mod readers;
mod showcase;
mod snapshots;
mod validation;
mod views;
mod write;

use crate::error::{ApiError, Result};
use rusqlite::{Connection, OpenFlags, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

pub use facet_cache::FacetCache;
pub use import::{ImportSnapshot, Policy as ImportPolicy};
pub use projection_cache::{Projection, ProjectionCache, SnapshotSlice};
pub use prompt_guard::policy as prompt_policy;
pub use query::{Page, Query};
pub use readers::Reader;
pub use snapshots::Scope as ExportScope;
pub use views::{RawBlueprints, RawCharacterBundle, RawRelations};
pub use write::Change;

pub const KINDS: &[&str] = &["character", "outfit", "scene", "blueprint", "document"];
#[derive(Clone)]
pub struct Options {
    pub source: PathBuf,
    pub seed_source: Option<PathBuf>,
    pub database: PathBuf,
}
impl Options {
    pub fn from_config(config: &crate::config::Config) -> Self {
        Self {
            source: config.content_root(),
            seed_source: config.is_packaged().then(|| config.app_root.clone()),
            database: config.runtime_root.join("content/catalog.sqlite"),
        }
    }
}
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Record {
    pub kind: String,
    pub id: String,
    pub revision: i64,
    pub sort_order: i64,
    pub created_at: Option<String>,
    pub updated_at: Option<String>,
    pub data: Value,
}
impl Record {
    pub fn into_value(mut self) -> serde_json::Result<Value> {
        let data = self.data.take();
        let mut value = serde_json::to_value(self)?;
        value["data"] = data;
        Ok(value)
    }
}
pub struct Catalog {
    connection: Connection,
    options: Options,
    indexes_ready: std::cell::Cell<bool>,
}
fn now() -> String {
    chrono::DateTime::<chrono::Utc>::from(std::time::SystemTime::now()).to_rfc3339()
}
fn text_column<'row>(row: &'row rusqlite::Row<'_>, column: usize) -> rusqlite::Result<&'row str> {
    // Borrow while SQLite owns the text, retaining column type and UTF-8 checks.
    match row.get_ref(column)? {
        rusqlite::types::ValueRef::Text(bytes) => {
            std::str::from_utf8(bytes).map_err(|error| rusqlite::Error::Utf8Error(column, error))
        }
        value => Err(rusqlite::Error::InvalidColumnType(
            column,
            row.as_ref().column_name(column)?.into(),
            value.data_type(),
        )),
    }
}
fn optional_text_column<'row>(
    row: &'row rusqlite::Row<'_>,
    column: usize,
) -> rusqlite::Result<Option<&'row str>> {
    if matches!(row.get_ref(column)?, rusqlite::types::ValueRef::Null) {
        Ok(None)
    } else {
        text_column(row, column).map(Some)
    }
}
fn json_column(row: &rusqlite::Row<'_>, column: usize) -> rusqlite::Result<Value> {
    serde_json::from_str(text_column(row, column)?).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(column, rusqlite::types::Type::Text, Box::new(e))
    })
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RawRecord {
    pub kind: String,
    pub id: String,
    pub revision: i64,
    pub sort_order: i64,
    pub created_at: Option<String>,
    pub updated_at: Option<String>,
    pub data: Box<serde_json::value::RawValue>,
}

fn raw_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<RawRecord> {
    let payload: String = row.get(6)?;
    let data = serde_json::value::RawValue::from_string(payload).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(6, rusqlite::types::Type::Text, Box::new(e))
    })?;
    Ok(RawRecord {
        kind: row.get(0)?,
        id: row.get(1)?,
        revision: row.get(2)?,
        sort_order: row.get(3)?,
        created_at: row.get(4)?,
        updated_at: row.get(5)?,
        data,
    })
}

fn row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Record> {
    let text = text_column(row, 6)?;
    Ok(Record {
        kind: row.get(0)?,
        id: row.get(1)?,
        revision: row.get(2)?,
        sort_order: row.get(3)?,
        created_at: row.get(4)?,
        updated_at: row.get(5)?,
        data: serde_json::from_str(text).map_err(|e| {
            rusqlite::Error::FromSqlConversionFailure(6, rusqlite::types::Type::Text, Box::new(e))
        })?,
    })
}
const BASE_INDEXES_SQL: &str = "
    CREATE INDEX IF NOT EXISTS catalog_browse ON content_records(kind,deleted,character_id,category,rating,sort_order,id);
    CREATE INDEX IF NOT EXISTS catalog_newest ON content_records(kind,deleted,created_at DESC,sort_order,id);
    DROP INDEX IF EXISTS catalog_recent;
    CREATE INDEX IF NOT EXISTS catalog_order ON content_records(kind,deleted,sort_order,id);
    CREATE INDEX IF NOT EXISTS catalog_character_newest ON content_records(kind,deleted,character_id,created_at DESC,sort_order,id);
    CREATE INDEX IF NOT EXISTS catalog_character_updated ON content_records(kind,deleted,character_id,updated_at DESC,sort_order,id);";

const COLUMNS: &str = "kind,id,revision,sort_order,created_at,updated_at,payload";
impl Catalog {
    pub fn open_readonly(options: Options) -> Result<Self> {
        if !options.database.is_file() {
            return Err(ApiError::new(
                503,
                "CATALOG_MISSING",
                "内容库不存在，请核对实际运行目录；只读命令不会初始化内容库",
            ));
        }
        let connection = Connection::open_with_flags(
            &options.database,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        connection.busy_timeout(std::time::Duration::from_secs(10))?;
        connection.set_prepared_statement_cache_capacity(64);
        // Keep mmap disabled on Windows so external catalog replacement/restore never hits ERROR_USER_MAPPED_FILE.
        #[cfg(windows)]
        connection.execute_batch("PRAGMA synchronous=NORMAL; PRAGMA cache_size=-16384; PRAGMA mmap_size=0; PRAGMA temp_store=MEMORY;")?;
        #[cfg(not(windows))]
        connection.execute_batch("PRAGMA synchronous=NORMAL; PRAGMA cache_size=-16384; PRAGMA mmap_size=67108864; PRAGMA temp_store=MEMORY;")?;
        let schema: Option<String> = connection
            .query_row(
                "SELECT value FROM catalog_meta WHERE key='schema'",
                [],
                |row| row.get(0),
            )
            .optional()?;
        if schema.as_deref() != Some("1") {
            return Err(ApiError::new(
                503,
                "CATALOG_SCHEMA",
                "内容库版本不受支持，请先使用匹配的程序维护",
            ));
        }
        Ok(Self {
            connection,
            options,
            indexes_ready: std::cell::Cell::new(false),
        })
    }

    pub fn open(options: Options) -> Result<Self> {
        Self::open_internal(options, true)
    }

    /// Server startup path: initializes all tables, records, and B-tree indexes
    /// synchronously, returning whether the optional derived FTS5 table still
    /// needs a background backfill after the HTTP listener signals ready.
    pub fn open_for_server(options: Options) -> Result<(Self, bool)> {
        let store = Self::open_internal(options, false)?;
        let needs_fts = !indexes::fts_ready(&store.connection)?;
        Ok((store, needs_fts))
    }

    /// Builds the derived FTS5 trigram table and triggers on an existing catalog
    /// without blocking initial server readiness.
    pub fn ensure_fts_index(options: Options) -> Result<()> {
        if !options.database.is_file() {
            return Ok(());
        }
        let connection = Connection::open_with_flags(
            &options.database,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        let store = Self::connected(connection, options)?;
        if indexes::fts_ready(&store.connection)? {
            return Ok(());
        }
        let _ = store.connection.execute_batch("PRAGMA cache_size=-65536;");
        let result = indexes::ensure_fts(&store.connection);
        let _ = store.connection.execute_batch("PRAGMA cache_size=-16384;");
        result
    }

    fn open_internal(options: Options, build_fts: bool) -> Result<Self> {
        let marker = options.database.with_extension("identity.json");
        if marker.exists() && !options.database.is_file() {
            return Err(ApiError::new(
                503,
                "CATALOG_MISSING",
                "已启用的内容库缺失，请恢复内容快照或备份",
            ));
        }
        if let Some(parent) = options.database.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let connection = Connection::open(&options.database)?;
        let mut store = Self::connected(connection, options)?;
        store.ensure_schema(&marker, !marker.exists(), build_fts)?;
        Ok(store)
    }

    /// On packaged desktop upgrades, merge updated bundled defaults from
    /// `app_root/data/catalog/seed.sqlite` into an existing user authority once
    /// per seed digest while preserving all local user edits.
    pub fn sync_bundled_seed(&mut self) -> Result<bool> {
        let Some(seed_root) = self.options.seed_source.clone() else {
            return Ok(false);
        };
        let seed_dir = seed_root.join("data/catalog");
        let seed_file = seed_dir.join(huiyu_core::config::CATALOG_SEED_FILE);
        if !seed_file.is_file() {
            return Ok(false);
        }
        let mut hasher = blake3::Hasher::new();
        let meta = std::fs::metadata(&seed_file)?;
        if meta.len() <= 128 * 1024 * 1024 {
            let bytes = std::fs::read(&seed_file)?;
            hasher.update_rayon(&bytes);
        } else {
            let mut reader = std::fs::File::open(&seed_file)?;
            std::io::copy(&mut reader, &mut hasher)?;
        }
        let digest = hasher.finalize().to_hex().to_string();
        let current_digest: Option<String> = self
            .connection
            .query_row(
                "SELECT value FROM catalog_meta WHERE key='bundledSeedBlake3'",
                [],
                |row| row.get(0),
            )
            .optional()?;
        if current_digest.as_deref() == Some(digest.as_str()) {
            return Ok(false);
        }
        let (records, retired) = snapshots::read(&seed_dir)?;
        self.import_records_with_policy(records, retired, false, ImportPolicy::SyncBundle)?;
        self.connection.execute(
            "INSERT OR REPLACE INTO catalog_meta(key,value) VALUES('bundledSeedBlake3',?1)",
            params![digest],
        )?;
        Ok(true)
    }
    pub fn open_existing(options: Options) -> Result<Self> {
        if !options.database.is_file() {
            return Err(ApiError::new(
                503,
                "CATALOG_MISSING",
                "已启用的内容库缺失，请恢复内容快照或备份",
            ));
        }
        // Do not recreate a missing authority. Older authorities may need an
        // additive index or seed provenance migration before they can be read.
        let connection = Connection::open_with_flags(
            &options.database,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        let marker = options.database.with_extension("identity.json");
        let mut store = Self::connected(connection, options)?;
        store.validate_schema(false, true)?;
        let tables: i64 = store.connection.query_row(
            "SELECT count(*) FROM sqlite_schema WHERE type='table' AND name IN ('catalog_meta','content_records','content_seed','content_history')",
            [],
            |row| row.get(0),
        )?;
        if tables != 4 {
            return Err(ApiError::new(
                503,
                "CATALOG_INVALID",
                "内容库结构缺失，请恢复备份",
            ));
        }
        let indexed: bool = store.connection.query_row(
            "SELECT (SELECT count(*) FROM sqlite_schema WHERE type='index' AND name IN ('catalog_browse','catalog_newest','catalog_order','catalog_character_newest','catalog_character_updated'))=5 AND NOT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='index' AND name='catalog_recent')",
            [],
            |row| row.get(0),
        )?;
        let journal: String = store
            .connection
            .query_row("PRAGMA journal_mode", [], |row| row.get(0))?;
        if !indexed
            || journal != "wal"
            || !indexes::ready(&store.connection)?
            || indexes::stat1_stale(&store.connection)?
        {
            // Old/restored snapshots retain the additive index upgrade contract;
            // current authorities skip all DDL on ordinary reads and cache hits.
            store.ensure_schema(&marker, false, true)?;
        } else {
            store.ensure_marker(&marker)?;
        }
        Ok(store)
    }
    fn connected(connection: Connection, options: Options) -> Result<Self> {
        connection.busy_timeout(std::time::Duration::from_secs(10))?;
        connection.set_prepared_statement_cache_capacity(64);
        #[cfg(windows)]
        connection.execute_batch(
            "PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA cache_size=-16384; PRAGMA mmap_size=0; PRAGMA temp_store=MEMORY;",
        )?;
        #[cfg(not(windows))]
        connection.execute_batch(
            "PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA cache_size=-16384; PRAGMA mmap_size=67108864; PRAGMA temp_store=MEMORY;",
        )?;
        Ok(Self {
            connection,
            options,
            indexes_ready: std::cell::Cell::new(false),
        })
    }
    fn ensure_schema(&mut self, marker: &Path, initialize: bool, build_fts: bool) -> Result<()> {
        // When creating a brand-new database (no marker yet), keep DELETE journal
        // mode until initial bulk seed finishes so SQLite writes the ~100 MiB DB
        // directly to the main file instead of writing WAL and checkpointing it twice.
        if !initialize {
            self.connection.execute_batch("PRAGMA journal_mode=WAL;")?;
        }
        self.connection.execute_batch("
            CREATE TABLE IF NOT EXISTS catalog_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS content_records (
                kind TEXT NOT NULL,id TEXT NOT NULL,revision INTEGER NOT NULL,sort_order INTEGER NOT NULL,
                created_at TEXT,updated_at TEXT,payload TEXT NOT NULL CHECK(json_valid(payload)),
                title TEXT NOT NULL,character_id TEXT NOT NULL,category TEXT NOT NULL,rating TEXT NOT NULL,search_text TEXT NOT NULL,
                deleted INTEGER NOT NULL DEFAULT 0 CHECK(deleted IN(0,1)),PRIMARY KEY(kind,id));
            CREATE TABLE IF NOT EXISTS content_seed (kind TEXT NOT NULL,id TEXT NOT NULL,record TEXT NOT NULL,deleted INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(kind,id));
            CREATE TABLE IF NOT EXISTS content_history (
                sequence INTEGER PRIMARY KEY AUTOINCREMENT, batch TEXT NOT NULL,kind TEXT NOT NULL,id TEXT NOT NULL,
                revision INTEGER NOT NULL,at TEXT NOT NULL,record TEXT NOT NULL,deleted INTEGER NOT NULL,
                UNIQUE(kind,id,revision));")?;
        // Defer secondary indexes during initial bulk seed so SQLite builds them
        // bottom-up inside initialize(); existing DBs ensure them immediately.
        self.validate_schema(initialize, build_fts)?;
        if initialize {
            self.connection.execute_batch("PRAGMA journal_mode=WAL;")?;
        }
        self.connection.execute_batch(BASE_INDEXES_SQL)?;
        if build_fts {
            indexes::ensure(&self.connection)?;
        } else {
            indexes::ensure_btree(&self.connection)?;
        }
        indexes::refresh_stat1_if_stale(&self.connection)?;
        self.ensure_marker(marker)
    }
    fn validate_schema(&mut self, initialize: bool, build_fts: bool) -> Result<()> {
        let initialized: Option<String> = self
            .connection
            .query_row(
                "SELECT value FROM catalog_meta WHERE key='schema'",
                [],
                |r| r.get(0),
            )
            .optional()?;
        match initialized.as_deref() {
            None if !initialize => {
                return Err(ApiError::new(
                    503,
                    "CATALOG_INVALID",
                    "内容库结构缺失，请恢复备份",
                ));
            }
            None => self.initialize(build_fts)?,
            Some("1") => self.migrate_seed_provenance()?,
            _ => {
                return Err(ApiError::new(
                    503,
                    "CATALOG_SCHEMA",
                    "内容库版本不受支持，请使用匹配版本的程序",
                ));
            }
        }
        Ok(())
    }
    fn ensure_marker(&self, marker: &Path) -> Result<()> {
        if !marker.exists() {
            crate::maintenance::fs::write_json(
                marker,
                &json!({"schemaVersion":1,"initializedAt":now()}),
            )
            .map_err(|e| ApiError::new(e.status.as_u16(), e.code, e.message))?;
        }
        Ok(())
    }
    pub fn get(&self, kind: &str, id: &str) -> Result<Record> {
        validation::key(kind, id)?;
        self.connection
            .prepare_cached(&format!(
                "SELECT {COLUMNS} FROM content_records WHERE kind=?1 AND id=?2 AND deleted=0"
            ))?
            .query_row(params![kind, id], row)
            .optional()?
            .ok_or_else(|| ApiError::new(404, "CATALOG_NOT_FOUND", "记录不存在或已下架"))
    }
    /// Zero-DOM record fetch for HTTP detail responses: validates the stored
    /// JSON payload into `RawValue` without building an intermediate `Value` tree.
    pub fn get_raw(&self, kind: &str, id: &str) -> Result<RawRecord> {
        validation::key(kind, id)?;
        self.connection
            .prepare_cached(&format!(
                "SELECT {COLUMNS} FROM content_records WHERE kind=?1 AND id=?2 AND deleted=0"
            ))?
            .query_row(params![kind, id], raw_row)
            .optional()?
            .ok_or_else(|| ApiError::new(404, "CATALOG_NOT_FOUND", "记录不存在或已下架"))
    }
    pub fn version(&self) -> Result<i64> {
        self.connection
            .prepare_cached("SELECT value FROM catalog_meta WHERE key='version'")?
            .query_row([], |r| r.get::<_, String>(0))?
            .parse()
            .map_err(|_| ApiError::new(503, "CATALOG_VERSION", "内容库版本无效"))
    }
    pub fn source_info(&self) -> Value {
        json!({"database":self.options.database,"contentRoot":self.options.source,"seedRoot":self.options.seed_source})
    }
    pub fn document(&self, id: &str) -> Result<Value> {
        Ok(self.get("document", id)?.data)
    }
    pub fn stats(&self) -> Result<Value> {
        // Counts, revision and the next ID must describe one committed catalog,
        // even while another connection imports or edits content.
        // check() already owns a read transaction; reuse its snapshot.
        let transaction = self
            .connection
            .is_autocommit()
            .then(|| self.connection.unchecked_transaction())
            .transpose()?;
        let mut counts: serde_json::Map<String, Value> = KINDS
            .iter()
            .map(|kind| ((*kind).into(), 0.into()))
            .collect();
        {
            let mut statement = self.connection.prepare(&format!(
                "SELECT kind,count(*) FROM content_records WHERE kind IN ({}) AND deleted=0 GROUP BY kind",
                vec!["?"; KINDS.len()].join(","),
            ))?;
            let mut rows = statement.query(rusqlite::params_from_iter(KINDS.iter().copied()))?;
            while let Some(row) = rows.next()? {
                let kind: String = row.get(0)?;
                if let Some(count) = counts.get_mut(&kind) {
                    *count = row.get::<_, i64>(1)?.into();
                }
            }
        }
        let value = json!({"ok":true,"version":self.version()?,"counts":counts,"nextSceneId":self.next_scene_id()?,"authority":"sqlite","schemaVersion":1,"source":self.source_info()});
        if let Some(transaction) = transaction {
            transaction.commit()?;
        }
        Ok(value)
    }
}
