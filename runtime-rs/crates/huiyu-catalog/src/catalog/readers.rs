use super::*;
use crate::file_identity::{self, Identity};
use axum::body::Bytes;
use lru::LruCache;
use std::{
    fs::File,
    num::NonZeroUsize,
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime},
};

const READER_IDLE_CLOSE: Duration = Duration::from_secs(30);
const MAX_POOLED_READERS: usize = 4;
const RECENT_CARDS: usize = 4;

#[derive(Default)]
pub struct Reader(Arc<Mutex<ReaderSlot>>);

#[derive(Default)]
struct ReaderSlot {
    pool: Vec<OpenReader>,
    verified: Vec<Identity>,
    reaper_scheduled: bool,
}

struct OpenReader {
    catalog: Catalog,
    identity: Identity,
    modified: Option<SystemTime>,
    schema_version: i64,
    data_version: i64,
    generation: uuid::Uuid,
    last_used: Instant,
    cards: LruCache<String, Bytes>,
}

impl Reader {
    pub fn with<T>(
        &self,
        options: Options,
        read: impl FnOnce(&Catalog, &Identity, (uuid::Uuid, i64)) -> Result<T>,
    ) -> Result<T> {
        self.with_open(options, |reader| {
            read(
                &reader.catalog,
                &reader.identity,
                (reader.generation, reader.data_version),
            )
        })
    }

    /// Built-in cards share one large JSON document. Retain at most 1 MiB
    /// of recent selections per reader, never user overrides or misses.
    pub fn chat_card_document(&self, options: Options, id: &str) -> Result<Option<Bytes>> {
        self.with_open(options, |reader| {
            if let Some(document) = reader.cards.get(id) {
                return Ok(Some(document.clone()));
            }
            let document = reader.catalog.chat_card_document(id)?.map(Bytes::from);
            if let Some(raw) = &document
                && raw.len() <= crate::card::MAX_JSON / RECENT_CARDS
                && crate::card::is_id(id)
            {
                reader.cards.put(id.to_owned(), raw.clone());
            }
            Ok(document)
        })
    }

    fn with_open<T>(
        &self,
        options: Options,
        read: impl FnOnce(&mut OpenReader) -> Result<T>,
    ) -> Result<T> {
        let (identity, modified) = match file_stamp(&options.database) {
            Ok(stamp) => stamp,
            Err(error) => {
                let mut slot = self
                    .0
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                slot.pool.clear();
                slot.verified.clear();
                return Err(error);
            }
        };
        let (existing, already_verified) = {
            let mut slot = self
                .0
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            slot.pool
                .retain(|reader| reader.identity == identity && reader.catalog.options.database == options.database);
            (slot.pool.pop(), slot.verified.contains(&identity))
        };
        let mut reader = match existing {
            Some(reader) => reader,
            None => OpenReader::open(options.clone(), &identity, already_verified)?,
        };
        let data_version = pragma(&reader.catalog, "data_version")?;
        if reader.modified != modified || reader.data_version != data_version {
            let schema_version = pragma(&reader.catalog, "schema_version")?;
            if reader.schema_version != schema_version || !schema_policy_current(&reader.catalog)? {
                let options = reader.catalog.options.clone();
                drop(reader);
                self.0
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .verified
                    .retain(|id| id != &identity);
                reader = OpenReader::open(options, &identity, false)?;
            } else {
                // Both the document and active character membership can change.
                reader.cards.clear();
                reader.modified = modified;
                reader.data_version = data_version;
            }
        }
        let result = read(&mut reader);
        reader.last_used = Instant::now();
        let mut slot = self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if slot.verified.len() > 16 {
            slot.verified.clear();
        }
        if !slot.verified.contains(&identity) {
            slot.verified.push(identity);
        }
        if slot.pool.len() < MAX_POOLED_READERS {
            slot.pool.push(reader);
        }
        if !slot.reaper_scheduled
            && let Ok(handle) = tokio::runtime::Handle::try_current()
        {
            slot.reaper_scheduled = true;
            let shared = self.0.clone();
            handle.spawn(async move {
                loop {
                    tokio::time::sleep(READER_IDLE_CLOSE).await;
                    let mut slot = shared
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    slot.pool
                        .retain(|reader| reader.last_used.elapsed() < READER_IDLE_CLOSE);
                    if slot.pool.is_empty() {
                        slot.reaper_scheduled = false;
                        break;
                    }
                }
            });
        }
        result
    }
}

impl OpenReader {
    fn open(options: Options, expected: &Identity, skip_repair: bool) -> Result<Self> {
        // Fast path: open read-only directly when the authority is already
        // migrated, WAL-enabled, marker-present, and B-tree indexed. Only fall
        // back to a read-write repair pass for older or unmigrated databases.
        let catalog = match Catalog::open_readonly(options.clone()) {
            Ok(catalog) if read_schema_ready(&catalog)? => catalog,
            Ok(catalog) if !skip_repair => {
                let options = catalog.options.clone();
                drop(catalog);
                drop(Catalog::open_existing(options.clone())?);
                return Self::open(options, expected, true);
            }
            Ok(catalog) => {
                let options = catalog.options.clone();
                drop(catalog);
                drop(Catalog::open_existing(options.clone())?);
                Catalog::open_readonly(options)?
            }
            Err(_) if !skip_repair => {
                drop(Catalog::open_existing(options.clone())?);
                Catalog::open_readonly(options)?
            }
            Err(error) => return Err(error),
        };
        catalog.connection.set_prepared_statement_cache_capacity(64);
        // Keep mmap disabled on Windows so external catalog replacement/restore never hits ERROR_USER_MAPPED_FILE.
        #[cfg(windows)]
        catalog.connection.execute_batch(
            "PRAGMA query_only=ON; PRAGMA synchronous=NORMAL; PRAGMA cache_size=-16384;
             PRAGMA mmap_size=0; PRAGMA temp_store=MEMORY;",
        )?;
        #[cfg(not(windows))]
        catalog.connection.execute_batch(
            "PRAGMA query_only=ON; PRAGMA synchronous=NORMAL; PRAGMA cache_size=-16384;
             PRAGMA mmap_size=67108864; PRAGMA temp_store=MEMORY;",
        )?;
        let (identity, modified) = file_stamp(&catalog.options.database)?;
        if &identity != expected {
            return Err(ApiError::new(
                503,
                "CATALOG_REPLACED",
                "内容库刚刚切换，请重试",
            ));
        }
        Ok(Self {
            schema_version: pragma(&catalog, "schema_version")?,
            data_version: pragma(&catalog, "data_version")?,
            catalog,
            identity,
            modified,
            generation: uuid::Uuid::new_v4(),
            last_used: Instant::now(),
            cards: LruCache::new(NonZeroUsize::new(RECENT_CARDS).unwrap()),
        })
    }
}

fn pragma(catalog: &Catalog, name: &str) -> Result<i64> {
    Ok(catalog
        .connection
        .pragma_query_value(None, name, |row| row.get(0))?)
}

fn read_schema_ready(catalog: &Catalog) -> Result<bool> {
    if !catalog.options.database.with_extension("identity.json").exists() {
        return Ok(false);
    }
    let journal: String = catalog
        .connection
        .query_row("PRAGMA journal_mode", [], |row| row.get(0))?;
    if journal != "wal" {
        return Ok(false);
    }
    Ok(schema_policy_current(catalog)? && indexes::btree_ready(&catalog.connection)?)
}

fn schema_policy_current(catalog: &Catalog) -> Result<bool> {
    Ok(catalog.connection.query_row(
        "SELECT (SELECT COUNT(*) FROM catalog_meta
                  WHERE (key='schema' AND value='1') OR (key='seedPolicy' AND value='2'))=2
           AND (SELECT COUNT(*) FROM sqlite_schema WHERE type='index'
                  AND name IN ('catalog_character_newest','catalog_character_updated'))=2",
        [],
        |row| row.get(0),
    )?)
}

fn file_stamp(path: &Path) -> Result<(Identity, Option<SystemTime>)> {
    let file = File::open(path).map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            ApiError::new(
                503,
                "CATALOG_MISSING",
                "已启用的内容库缺失，请恢复内容快照或备份",
            )
        } else {
            error.into()
        }
    })?;
    let metadata = file.metadata()?;
    Ok((file_identity::opened(&file)?, metadata.modified().ok()))
}
