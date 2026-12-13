use super::*;
use huiyu_core::search_semantics::TermGroup;

const REQUIRED_INDEXES: &[&str] = &[
    "catalog_history_kind",
    "catalog_character_order",
    "catalog_updated",
    "catalog_character_profile_id",
    "catalog_outfit_default",
    "catalog_character_popular",
    "catalog_outfit_ref",
];

pub(super) fn ready(connection: &Connection) -> Result<bool> {
    Ok(connection.prepare_cached(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='catalog_search')
         AND (SELECT count(*) FROM sqlite_schema WHERE type='trigger' AND name IN ('catalog_search_insert','catalog_search_delete','catalog_search_update'))=3
         AND (SELECT count(*) FROM sqlite_schema WHERE type='index' AND name IN ('catalog_history_kind','catalog_character_order','catalog_updated','catalog_character_profile_id','catalog_outfit_default','catalog_character_popular','catalog_outfit_ref'))=7",
    )?.query_row([], |row| row.get(0))?)
}

/// Additive derived indexes. Triggers also cover writes by older runtime binaries.
/// Build and backfill atomically; content records and revision history are untouched.
pub(super) fn ensure(connection: &Connection) -> Result<()> {
    if ready(connection)? {
        return Ok(());
    }
    let has_fts: bool = connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='catalog_search')
         AND (SELECT count(*) FROM sqlite_schema WHERE type='trigger' AND name IN ('catalog_search_insert','catalog_search_delete','catalog_search_update'))=3",
        [],
        |row| row.get(0),
    )?;
    let transaction = connection.unchecked_transaction()?;
    transaction.execute_batch(
        "CREATE VIRTUAL TABLE IF NOT EXISTS catalog_search USING fts5(
            search_text, content='content_records', content_rowid='rowid',
            tokenize='trigram case_sensitive 1', detail=none, columnsize=0);
         CREATE TRIGGER IF NOT EXISTS catalog_search_insert AFTER INSERT ON content_records BEGIN
            INSERT INTO catalog_search(rowid,search_text) VALUES(new.rowid,new.search_text);
         END;
         CREATE TRIGGER IF NOT EXISTS catalog_search_delete AFTER DELETE ON content_records BEGIN
            INSERT INTO catalog_search(catalog_search,rowid,search_text) VALUES('delete',old.rowid,old.search_text);
         END;
         CREATE TRIGGER IF NOT EXISTS catalog_search_update AFTER UPDATE OF search_text ON content_records
         WHEN old.search_text IS NOT new.search_text BEGIN
            INSERT INTO catalog_search(catalog_search,rowid,search_text) VALUES('delete',old.rowid,old.search_text);
            INSERT INTO catalog_search(rowid,search_text) VALUES(new.rowid,new.search_text);
         END;
         CREATE INDEX IF NOT EXISTS catalog_history_kind ON content_history(kind,sequence DESC);
         CREATE INDEX IF NOT EXISTS catalog_character_order ON content_records(kind,deleted,character_id,sort_order,id);
         CREATE INDEX IF NOT EXISTS catalog_updated ON content_records(kind,deleted,updated_at DESC,sort_order,id);
         CREATE INDEX IF NOT EXISTS catalog_character_profile_id ON content_records(json_extract(payload,'$.profile.id'))
            WHERE kind='character' AND deleted=0 AND json_type(payload,'$.profile.id')='text';
         CREATE INDEX IF NOT EXISTS catalog_outfit_default ON content_records(kind,deleted,character_id,json_extract(payload,'$.outfit.default'),sort_order,id)
            WHERE kind='outfit' AND deleted=0 AND json_extract(payload,'$.outfit.default')=1;
         CREATE INDEX IF NOT EXISTS catalog_character_popular ON content_records(kind,deleted,json_type(payload,'$.popular'),id)
            WHERE kind='character' AND deleted=0 AND json_type(payload,'$.popular')='object';
         CREATE INDEX IF NOT EXISTS catalog_outfit_ref ON content_records(kind,deleted,character_id,json_extract(payload,'$.outfitId'),id)
            WHERE deleted=0 AND kind IN('blueprint','scene') AND COALESCE(json_extract(payload,'$.outfitId'),'')<>'';",
    )?;
    if !has_fts {
        transaction.execute_batch("INSERT INTO catalog_search(catalog_search) VALUES('rebuild');")?;
    }
    transaction.commit()?;
    debug_assert_eq!(REQUIRED_INDEXES.len(), 7);
    Ok(())
}

/// A few literal trigrams only narrow candidates. The caller still verifies
/// the complete substring, so ordering, punctuation and short queries are unchanged.
pub(super) fn literal_candidates(search: &str) -> Option<String> {
    if search.contains('\0') {
        return None;
    }
    let chars: Vec<_> = search.chars().collect();
    let last = chars.len().checked_sub(3)?;
    let grams: std::collections::BTreeSet<String> = (0..8)
        .map(|index| {
            let start = last * index / 7;
            let gram: String = chars[start..start + 3].iter().collect();
            format!("\"{}\"", gram.replace('"', "\"\""))
        })
        .collect();
    Some(grams.into_iter().collect::<Vec<_>>().join(" AND "))
}

/// Any mandatory group can narrow the scan, but *every* alternative in that
/// group must have a trigram. Prefer the group with the fewest alternatives.
pub(super) fn semantic_candidates(groups: &[TermGroup]) -> Option<String> {
    let group = groups
        .iter()
        .filter(|g| {
            !g.variants.is_empty()
                && g.variants
                    .iter()
                    .all(|v| !v.contains('\0') && v.chars().nth(2).is_some())
        })
        .min_by_key(|g| g.variants.len())?;
    let alternatives = group
        .variants
        .iter()
        .map(|variant| literal_candidates(variant).map(|grams| format!("({grams})")))
        .collect::<Option<Vec<_>>>()?;
    Some(alternatives.join(" OR "))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn seed_catalog(dir: &Path) -> Catalog {
        let db_path = dir.join("catalog.sqlite3");
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "PRAGMA journal_mode=WAL;
             CREATE TABLE catalog_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
             CREATE TABLE content_records (
                 kind TEXT NOT NULL,id TEXT NOT NULL,revision INTEGER NOT NULL,sort_order INTEGER NOT NULL,
                 created_at TEXT,updated_at TEXT,payload TEXT NOT NULL CHECK(json_valid(payload)),
                 title TEXT NOT NULL,character_id TEXT NOT NULL,category TEXT NOT NULL,rating TEXT NOT NULL,search_text TEXT NOT NULL,
                 deleted INTEGER NOT NULL DEFAULT 0 CHECK(deleted IN(0,1)),PRIMARY KEY(kind,id));
             CREATE TABLE content_seed (kind TEXT NOT NULL,id TEXT NOT NULL,record TEXT NOT NULL,deleted INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(kind,id));
             CREATE TABLE content_history (
                 sequence INTEGER PRIMARY KEY AUTOINCREMENT, batch TEXT NOT NULL,kind TEXT NOT NULL,id TEXT NOT NULL,
                 revision INTEGER NOT NULL,at TEXT NOT NULL,record TEXT NOT NULL,deleted INTEGER NOT NULL,
                 UNIQUE(kind,id,revision));
             INSERT INTO catalog_meta VALUES('schema','1'),('version','1'),('seed_provenance','1');",
        )
        .unwrap();
        drop(conn);
        let catalog = Catalog::open_existing(Options {
            source: dir.join("source"),
            seed_source: None,
            database: db_path,
        })
        .unwrap();
        let tx = catalog.connection.unchecked_transaction().unwrap();
        {
            let mut ins = tx.prepare(
                "INSERT INTO content_records(kind,id,revision,sort_order,created_at,updated_at,payload,title,character_id,category,rating,search_text,deleted)
                 VALUES(?1,?2,1,?3,'2026-01-01','2026-01-01',?4,?5,?6,'cat','all','search',0)",
            ).unwrap();
            for c in 0..1000 {
                let cid = format!("char-{c:04}");
                let pid = format!("profile-{c:04}");
                let payload = format!(r#"{{"profile":{{"id":"{pid}","name":"N{c}"}},"popular":{{"id":"{cid}"}}}}"#);
                ins.execute(rusqlite::params!["character", cid, c, payload, cid, cid]).unwrap();
                for o in 0..5 {
                    let oid = format!("{cid}/outfit-{o}");
                    let is_default = if o == 4 { "true" } else { "false" };
                    let opayload = format!(r#"{{"characterId":"{cid}","outfit":{{"id":"outfit-{o}","default":{is_default}}}}}"#);
                    ins.execute(rusqlite::params!["outfit", oid, o, opayload, oid, cid]).unwrap();
                }
                for b in 0..5 {
                    let bid = format!("bp-{c:04}-{b}");
                    let bpayload = format!(r#"{{"id":"{bid}","characterId":"{cid}","outfitId":"outfit-4"}}"#);
                    ins.execute(rusqlite::params!["blueprint", bid, b, bpayload, bid, cid]).unwrap();
                }
            }
        }
        tx.commit().unwrap();
        catalog
    }

    fn plan(conn: &Connection, sql: &str) -> Vec<String> {
        let mut stmt = conn.prepare(&format!("EXPLAIN QUERY PLAN {sql}")).unwrap();
        stmt.query_map([], |r| r.get::<_, String>(3))
            .unwrap()
            .map(|r| r.unwrap())
            .collect()
    }

    #[test]
    fn expression_indexes_cover_profile_and_default_outfit_queries() {
        let dir = tempfile::tempdir().unwrap();
        let catalog = seed_catalog(dir.path());
        assert!(ready(&catalog.connection).unwrap());
        let p_profile = plan(
            &catalog.connection,
            "SELECT 1 FROM content_records WHERE kind='character' AND deleted=0 AND json_type(payload,'$.profile.id')='text' AND json_extract(payload,'$.profile.id')='profile-0001' LIMIT 1",
        );
        assert!(
            p_profile.iter().any(|line| line.contains("catalog_character_profile_id")),
            "expected catalog_character_profile_id in plan: {p_profile:?}"
        );
        let p_outfit = plan(
            &catalog.connection,
            "SELECT id FROM content_records WHERE kind='outfit' AND deleted=0 AND character_id='char-0001' AND json_extract(payload,'$.outfit.default')=1 ORDER BY sort_order,id LIMIT 1",
        );
        assert!(
            p_outfit.iter().any(|line| line.contains("COVERING INDEX catalog_outfit_default")),
            "expected covering catalog_outfit_default in plan: {p_outfit:?}"
        );
        assert!(catalog.character_profile_exists("profile-0999").unwrap());
        assert!(!catalog.character_profile_exists("profile-missing").unwrap());
        assert_eq!(
            catalog.default_outfit_id("char-0999").unwrap().as_deref(),
            Some("char-0999/outfit-4")
        );
        validation::relations(&catalog.connection).unwrap();
    }
}
