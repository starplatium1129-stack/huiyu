use flate2::read::GzDecoder;
use rusqlite::{Connection, OpenFlags, OptionalExtension};
use std::{
    io::Read,
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
    time::UNIX_EPOCH,
};

const APPLICATION_ID: i64 = 0x48594353; // HYCS
const MAX_PACK_BYTES: u64 = 64 * 1024 * 1024;
const MAX_DECODED_BYTES: usize = 16 * 1024 * 1024;

pub(crate) struct BundledJsonAsset {
    pub sha256: String,
    pub encoding: String,
    pub body: Vec<u8>,
}

impl BundledJsonAsset {
    pub(crate) fn decode_raw(&self) -> std::io::Result<Vec<u8>> {
        if self.encoding == "identity" {
            if self.body.len() > MAX_DECODED_BYTES {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "bundled JSON asset exceeds size limit",
                ));
            }
            return Ok(self.body.clone());
        }
        if self.encoding != "gzip" {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "unsupported bundled JSON asset encoding",
            ));
        }
        let mut decoder = GzDecoder::new(self.body.as_slice());
        let mut out = Vec::new();
        (&mut decoder)
            .take((MAX_DECODED_BYTES + 1) as u64)
            .read_to_end(&mut out)?;
        if out.len() > MAX_DECODED_BYTES {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "decoded bundled JSON asset exceeds size limit",
            ));
        }
        Ok(out)
    }
}

struct CachedSeed {
    file: PathBuf,
    stamp: (u64, u128),
    has_table: bool,
    conn: Connection,
}

static SEED_CACHE: LazyLock<Mutex<Option<CachedSeed>>> = LazyLock::new(|| Mutex::new(None));

fn seed_path(root: &Path) -> PathBuf {
    root.join("data/catalog")
        .join(huiyu_core::config::CATALOG_SEED_FILE)
}

fn file_stamp(meta: &std::fs::Metadata) -> (u64, u128) {
    let modified = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    (meta.len(), modified)
}

pub(crate) fn seed_file_stamp(root: &Path) -> Option<(PathBuf, (u64, u128))> {
    let file = seed_path(root);
    let meta = std::fs::symlink_metadata(&file).ok()?;
    if !meta.is_file() || meta.len() > MAX_PACK_BYTES {
        return None;
    }
    let stamp = file_stamp(&meta);
    Some((file, stamp))
}

fn with_seed<T>(root: &Path, f: impl FnOnce(&Connection) -> Option<T>) -> Option<T> {
    let (file, stamp) = seed_file_stamp(root)?;
    let mut guard = SEED_CACHE
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let reuse = guard
        .as_ref()
        .is_some_and(|cached| cached.file == file && cached.stamp == stamp);
    if !reuse {
        let conn = Connection::open_with_flags(
            &file,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NOFOLLOW,
        )
        .ok()?;
        conn.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON;")
            .ok()?;
        let app_id: i64 = conn
            .pragma_query_value(None, "application_id", |row| row.get(0))
            .ok()?;
        let version: i64 = conn
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .ok()?;
        if app_id != APPLICATION_ID || !matches!(version, 1 | 2) {
            return None;
        }
        let has_table: bool = conn
            .query_row(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='seed_json_assets'",
                [],
                |_| Ok(true),
            )
            .optional()
            .ok()?
            .unwrap_or(false);
        *guard = Some(CachedSeed {
            file,
            stamp,
            has_table,
            conn,
        });
    }
    let cached = guard.as_ref()?;
    if !cached.has_table {
        return None;
    }
    f(&cached.conn)
}

pub(crate) fn read_asset(root: &Path, relative: &str) -> Option<BundledJsonAsset> {
    with_seed(root, |conn| {
        conn.prepare_cached(
            "SELECT sha256, encoding, body FROM seed_json_assets WHERE path = ?1",
        )
        .ok()?
        .query_row([relative], |row| {
            Ok(BundledJsonAsset {
                sha256: row.get(0)?,
                encoding: row.get(1)?,
                body: row.get(2)?,
            })
        })
        .optional()
        .ok()?
    })
}

pub(crate) fn read_raw(root: &Path, relative: &str) -> Option<Vec<u8>> {
    let asset = read_asset(root, relative)?;
    asset.decode_raw().ok()
}

pub(crate) fn list_prefix(root: &Path, prefix: &str) -> Option<Vec<(String, String)>> {
    with_seed(root, |conn| {
        let end = format!("{prefix}\u{10FFFF}");
        let mut stmt = conn
            .prepare_cached(
                "SELECT path, sha256 FROM seed_json_assets WHERE path >= ?1 AND path < ?2 ORDER BY path",
            )
            .ok()?;
        let rows = stmt
            .query_map([prefix, end.as_str()], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .ok()?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.ok()?);
        }
        if out.is_empty() { None } else { Some(out) }
    })
}
