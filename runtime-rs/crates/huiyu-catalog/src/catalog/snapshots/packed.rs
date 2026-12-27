use super::*;
use flate2::bufread::GzDecoder;
use serde::Deserialize;
use std::io::Read;

const APPLICATION_ID: i64 = 0x48594353; // HYCS
const MAX_RECORD_BYTES: usize = 4 * 1024 * 1024;
const MAX_MANIFEST_BYTES: usize = 8 * 1024 * 1024;
const MAX_PACK_BYTES: u64 = 64 * 1024 * 1024;
const MAX_TOTAL_BYTES: usize = 128 * 1024 * 1024;
const MAX_RECORDS: usize = 50_000;
const READ_BATCH_ROWS: usize = 32;
const READ_BATCH_COMPRESSED_BYTES: usize = 512 * 1024;

#[derive(Deserialize)]
struct Manifest {
    version: u32,
    files: Vec<String>,
    #[serde(default)]
    retired: Vec<Record>,
}

fn invalid() -> ApiError {
    ApiError::invalid("内置目录资源包格式、记录身份或大小无效")
}

fn decode<T: serde::de::DeserializeOwned>(
    bytes: &[u8],
    max: usize,
    gzipped: bool,
) -> Result<(T, usize)> {
    if !gzipped {
        if bytes.len() > max {
            return Err(invalid());
        }
        return Ok((serde_json::from_slice(bytes)?, bytes.len()));
    }
    let mut decoder = GzDecoder::new(bytes);
    let mut decoded = Vec::new();
    (&mut decoder)
        .take((max + 1) as u64)
        .read_to_end(&mut decoded)?;
    if decoded.len() > max || !decoder.get_ref().is_empty() {
        return Err(invalid());
    }
    Ok((serde_json::from_slice(&decoded)?, decoded.len()))
}

fn is_gzipped(db: &Connection) -> Result<bool> {
    let version: i64 = db.pragma_query_value(None, "user_version", |row| row.get(0))?;
    match version {
        1 => Ok(true),
        2 => Ok(false),
        _ => Err(invalid()),
    }
}

/// Only the installer-produced seed uses this encoding. Never extract
/// archive paths to disk or open this database with write permissions.
pub(super) fn open(directory: &Path) -> Result<Option<Connection>> {
    let file = directory.join(huiyu_core::config::CATALOG_SEED_FILE);
    let metadata = match std::fs::symlink_metadata(&file) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    if !metadata.is_file() || metadata.len() > MAX_PACK_BYTES {
        return Err(invalid());
    }
    let db = Connection::open_with_flags(
        file,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )?;
    db.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON;")?;
    let app_id: i64 = db.pragma_query_value(None, "application_id", |row| row.get(0))?;
    let version: i64 = db.pragma_query_value(None, "user_version", |row| row.get(0))?;
    if app_id != APPLICATION_ID || !matches!(version, 1 | 2) {
        return Err(invalid());
    }
    Ok(Some(db))
}

fn record(bytes: &[u8], kind: &str, id: &str, gzipped: bool) -> Result<(Record, usize)> {
    let (record, size): (Record, _) = decode(bytes, MAX_RECORD_BYTES, gzipped)?;
    if record.kind != kind || record.id != id || record.revision < 1 {
        return Err(invalid());
    }
    validation::key(kind, id)?;
    Ok((record, size))
}

/// A freshly copied desktop seed can serve as its own provenance baseline.
/// Compare the complete immutable files, not timestamps or catalog row counts.
pub(super) fn same_bytes(left: &Path, right: &Path) -> bool {
    compare_files(left, right).unwrap_or(false)
}

fn compare_files(left: &Path, right: &Path) -> std::io::Result<bool> {
    let name = huiyu_core::config::CATALOG_SEED_FILE;
    for dir in [left, right] {
        if ["-wal", "-shm", "-journal"].iter().any(|suffix| {
            !matches!(dir.join(format!("{name}{suffix}")).symlink_metadata(),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound)
        }) {
            return Ok(false);
        }
    }
    let left = left.join(name);
    let right = right.join(name);
    let a = left.symlink_metadata()?;
    let b = right.symlink_metadata()?;
    if !a.is_file() || !b.is_file() || a.len() != b.len() || a.len() > MAX_PACK_BYTES {
        return Ok(false);
    }
    let mut left = std::fs::File::open(left)?;
    let mut right = std::fs::File::open(right)?;
    let mut l = vec![0; 64 * 1024];
    let mut r = vec![0; l.len()];
    let mut remaining = a.len();
    while remaining > 0 {
        let n = remaining.min(l.len() as u64) as usize;
        left.read_exact(&mut l[..n])?;
        right.read_exact(&mut r[..n])?;
        if l[..n] != r[..n] {
            return Ok(false);
        }
        remaining -= n as u64;
    }
    Ok(left.read(&mut l[..1])? == 0 && right.read(&mut r[..1])? == 0)
}

pub(super) fn read(db: &Connection) -> Result<(Vec<Record>, Vec<Record>)> {
    let gzipped = is_gzipped(db)?;
    let mut statement = db.prepare("SELECT manifest FROM seed_metadata WHERE id=1")?;
    let mut rows = statement.query([])?;
    let row = rows.next()?.ok_or_else(invalid)?;
    let (manifest, _): (Manifest, _) = decode(
        row.get_ref(0)?.as_blob().map_err(|_| invalid())?,
        MAX_MANIFEST_BYTES,
        gzipped,
    )?;
    if manifest.version != 1
        || manifest.files.is_empty()
        || manifest.files.len() + manifest.retired.len() > MAX_RECORDS
    {
        return Err(invalid());
    }
    let mut names: std::collections::HashSet<&str> =
        manifest.files.iter().map(String::as_str).collect();
    if names.len() != manifest.files.len() {
        return Err(invalid());
    }
    let mut statement = db.prepare("SELECT kind,id,record FROM seed_records ORDER BY kind,id")?;
    let mut rows = statement.query([])?;
    // SQLite hands out borrowed blob rows. Copy only one bounded batch at a
    // time, then decompress and parse off that serial cursor using Rayon.
    let mut records = Vec::with_capacity(names.len());
    let mut total = 0;
    loop {
        let mut batch = Vec::with_capacity(READ_BATCH_ROWS);
        let mut compressed = 0;
        while batch.len() < READ_BATCH_ROWS && compressed < READ_BATCH_COMPRESSED_BYTES {
            let Some(row) = rows.next()? else { break };
            let kind = text_column(row, 0)?;
            let id = text_column(row, 1)?;
            validation::key(kind, id)?;
            let bytes = row.get_ref(2)?.as_blob().map_err(|_| invalid())?;
            if bytes.len() > MAX_RECORD_BYTES + 8192
                || !names.remove(snapshot_name(kind, id).as_str())
            {
                return Err(invalid());
            }
            compressed += bytes.len();
            batch.push((kind.to_owned(), id.to_owned(), bytes.to_vec()));
        }
        if batch.is_empty() {
            break;
        }
        let decoded = batch
            .into_par_iter()
            .map(|(kind, id, bytes)| record(&bytes, &kind, &id, gzipped))
            .collect::<Result<Vec<_>>>()?;
        for (record, size) in decoded {
            total += size;
            if total > MAX_TOTAL_BYTES {
                return Err(invalid());
            }
            records.push(record);
        }
    }
    if !names.is_empty() {
        return Err(invalid());
    }
    let mut seen: std::collections::HashSet<_> = records.iter().map(|r| (&r.kind, &r.id)).collect();
    for record in &manifest.retired {
        validation::key(&record.kind, &record.id)?;
        if record.revision < 1 || !seen.insert((&record.kind, &record.id)) {
            return Err(invalid());
        }
    }
    Ok((records, manifest.retired))
}

pub(super) fn find(db: &Connection, kind: &str, id: &str) -> Result<Option<Record>> {
    let gzipped = is_gzipped(db)?;
    let mut statement =
        db.prepare_cached("SELECT record FROM seed_records WHERE kind=?1 AND id=?2")?;
    let mut rows = statement.query(params![kind, id])?;
    let Some(row) = rows.next()? else {
        return Ok(None);
    };
    record(row.get_ref(0)?.as_blob().map_err(|_| invalid())?, kind, id, gzipped)
        .map(|(record, _)| Some(record))
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::{Compression, write::GzEncoder};
    use std::io::Write;

    fn gzip(input: &[u8]) -> Vec<u8> {
        let mut gzip = GzEncoder::new(Vec::new(), Compression::fast());
        gzip.write_all(input).unwrap();
        gzip.finish().unwrap()
    }

    #[test]
    fn compact_seed_rejects_invalid_streams_and_record_identity() {
        let value = json!({
            "kind": "scene", "id": "test", "revision": 1, "sortOrder": 0, "data": {}
        });
        let raw = serde_json::to_vec(&value).unwrap();
        let gzip = gzip(&raw);
        assert!(decode::<Value>(&gzip, 1, true).is_err());
        assert!(decode::<Value>(&gzip[..gzip.len() - 1], 1024, true).is_err());
        let mut trailing = gzip.clone();
        trailing.push(0);
        assert!(decode::<Value>(&trailing, 1024, true).is_err());
        assert!(record(&gzip, "scene", "other", true).is_err());
        assert_eq!(record(&gzip, "scene", "test", true).unwrap().0.id, "test");
        assert!(decode::<Value>(&raw, 1, false).is_err());
        assert_eq!(record(&raw, "scene", "test", false).unwrap().0.id, "test");
    }

    #[test]
    fn indexed_bundle_lookup_preserves_recipe_provenance_checks() {
        let dir = tempfile::tempdir().unwrap();
        let snapshot = dir.path().join("data/catalog");
        std::fs::create_dir_all(&snapshot).unwrap();
        let file = snapshot.join(huiyu_core::config::CATALOG_SEED_FILE);
        let seed = Connection::open(file).unwrap();
        seed.pragma_update(None, "application_id", APPLICATION_ID)
            .unwrap();
        seed.pragma_update(None, "user_version", 1).unwrap();
        seed.execute_batch(
            "CREATE TABLE seed_metadata(id INTEGER PRIMARY KEY, manifest BLOB);
            CREATE TABLE seed_records(kind TEXT,id TEXT,record BLOB,PRIMARY KEY(kind,id));",
        )
        .unwrap();
        let kind = "document";
        let id = "presets";
        let value = json!({
            "kind": kind, "id": id, "revision": 1, "sortOrder": 0, "data": { "a": 1 }
        });
        let manifest = json!({"version":1,"files":[snapshot_name(kind, id)]});
        seed.execute(
            "INSERT INTO seed_metadata VALUES(1,?1)",
            [gzip(manifest.to_string().as_bytes())],
        )
        .unwrap();
        seed.execute(
            "INSERT INTO seed_records VALUES(?1,?2,?3)",
            params![kind, id, gzip(value.to_string().as_bytes())],
        )
        .unwrap();
        drop(seed);
        let catalog = Catalog::open(Options {
            source: dir.path().to_path_buf(),
            seed_source: None,
            database: dir.path().join("personal.sqlite"),
        })
        .unwrap();
        let keys = [[kind.to_owned(), id.to_owned()]];
        assert!(catalog.matches_bundled_records(&snapshot, &keys).unwrap());
        catalog
            .connection
            .execute(
                "UPDATE content_records SET payload='{}' WHERE kind=?1 AND id=?2",
                params![kind, id],
            )
            .unwrap();
        assert!(!catalog.matches_bundled_records(&snapshot, &keys).unwrap());
        assert!(
            !catalog
                .matches_bundled_records(&snapshot, &[[kind.into(), "missing".into()]])
                .unwrap()
        );
    }

    #[test]
    fn provenance_reuse_requires_exact_complete_seed_files() {
        let a = tempfile::tempdir().unwrap();
        let b = tempfile::tempdir().unwrap();
        let name = huiyu_core::config::CATALOG_SEED_FILE;
        let left = a.path().join(name);
        let right = b.path().join(name);
        std::fs::write(left, b"abc").unwrap();
        std::fs::write(&right, b"abd").unwrap();
        assert!(!same_bytes(a.path(), b.path()));
        std::fs::write(right, b"abc").unwrap();
        assert!(same_bytes(a.path(), b.path()));
        std::fs::write(b.path().join(format!("{name}-wal")), b"journal").unwrap();
        assert!(!same_bytes(a.path(), b.path()));
    }

    #[test]
    fn corrupt_pack_is_not_treated_as_a_missing_pack() {
        let dir = tempfile::tempdir().unwrap();
        assert!(open(dir.path()).unwrap().is_none());
        std::fs::write(
            dir.path().join("manifest.json"),
            br#"{"version":1,"files":[]}"#,
        )
        .unwrap();
        let file = dir.path().join(huiyu_core::config::CATALOG_SEED_FILE);
        std::fs::write(file, b"not a valid db").unwrap();
        assert!(super::super::read(dir.path()).is_err());
    }

    #[test]
    #[ignore]
    fn bench_seed_reader_vs_blood() {
        use sha2::{Digest, Sha256};
        use std::time::Instant;

        let seed_dir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../../runtime/desktop-build-cache/catalog-seed");
        let t_open = Instant::now();
        let db = open(&seed_dir).unwrap().expect("seed.sqlite present");
        let open_us = t_open.elapsed().as_secs_f64() * 1e6;
        let gzipped = is_gzipped(&db).unwrap();

        // 1) Manifest read (1.54 MiB JSON)
        let t_man = Instant::now();
        let mut st = db.prepare("SELECT manifest FROM seed_metadata WHERE id=1").unwrap();
        let mut rows = st.query([]).unwrap();
        let row = rows.next().unwrap().unwrap();
        let (manifest, _): (Manifest, _) =
            decode(row.get_ref(0).unwrap().as_blob().unwrap(), MAX_MANIFEST_BYTES, gzipped).unwrap();
        let man_us = t_man.elapsed().as_secs_f64() * 1e6;

        // 2) find("character", "nene") (50-round median, exact parity with Blood `find_seed_record`)
        for _ in 0..10 {
            let _ = find(&db, "character", "nene").unwrap().unwrap();
        }
        let mut rec_us = Vec::with_capacity(50);
        let mut nene_rev = 0;
        for _ in 0..50 {
            let t0 = Instant::now();
            let r = find(&db, "character", "nene").unwrap().unwrap();
            nene_rev = r.revision;
            rec_us.push(t0.elapsed().as_secs_f64() * 1e6);
        }
        rec_us.sort_by(|a, b| a.total_cmp(b));

        // 3) seed_json_assets gzip inflate + sha256 ("data/l10n/display-en.json", 30-round median)
        let read_asset = || -> usize {
            let mut s = db
                .prepare_cached("SELECT sha256, encoding, body FROM seed_json_assets WHERE path=?1")
                .unwrap();
            let (sha, enc, body): (String, String, Vec<u8>) = s
                .query_row(["data/l10n/display-en.json"], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
                .unwrap();
            assert_eq!(enc, "gzip");
            let mut dec = GzDecoder::new(body.as_slice());
            let mut raw = Vec::new();
            dec.read_to_end(&mut raw).unwrap();
            let got = hex::encode(Sha256::digest(&raw));
            assert_eq!(got, sha);
            let s_txt = std::str::from_utf8(&raw).unwrap();
            s_txt.len()
        };
        for _ in 0..5 {
            let _ = read_asset();
        }
        let mut asset_us = Vec::with_capacity(30);
        let mut asset_len = 0;
        for _ in 0..30 {
            let t0 = Instant::now();
            asset_len = read_asset();
            asset_us.push(t0.elapsed().as_secs_f64() * 1e6);
        }
        asset_us.sort_by(|a, b| a.total_cmp(b));

        println!(
            "RUST_SEED_BENCH open_us={open_us:.1} manifest_us={man_us:.1}(files={},retired={}) find_record_us={:.1}(rev={nene_rev}) asset_gz_sha_us={:.1}(len={asset_len})",
            manifest.files.len(),
            manifest.retired.len(),
            rec_us[25],
            asset_us[15]
        );
    }
}
