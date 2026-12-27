use super::*;
use huiyu_core::search_semantics::TermGroup;

const REQUIRED_INDEXES: &[&str] = &[
    "catalog_history_kind",
    "catalog_character_order",
    "catalog_updated",
    "catalog_title",
    "catalog_category",
    "catalog_rating",
    "catalog_character_profile_id",
    "catalog_outfit_default",
    "catalog_character_popular",
    "catalog_outfit_ref",
];

pub(super) fn fts_ready(connection: &Connection) -> Result<bool> {
    Ok(connection.prepare_cached(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='catalog_search')
         AND (SELECT count(*) FROM sqlite_schema WHERE type='trigger' AND name IN ('catalog_search_insert','catalog_search_delete','catalog_search_update'))=3",
    )?.query_row([], |row| row.get(0))?)
}

pub(super) fn btree_ready(connection: &Connection) -> Result<bool> {
    Ok(connection.prepare_cached(
        "SELECT (SELECT count(*) FROM sqlite_schema WHERE type='index' AND name IN ('catalog_history_kind','catalog_character_order','catalog_updated','catalog_title','catalog_category','catalog_rating','catalog_character_profile_id','catalog_outfit_default','catalog_character_popular','catalog_outfit_ref'))=10",
    )?.query_row([], |row| row.get(0))?)
}

pub(super) fn ready(connection: &Connection) -> Result<bool> {
    Ok(fts_ready(connection)? && btree_ready(connection)?)
}

pub(super) fn stat1_stale(connection: &Connection) -> Result<bool> {
    let has_stat1: bool = connection
        .prepare_cached(
            "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='sqlite_stat1')",
        )?
        .query_row([], |row| row.get(0))?;
    if !has_stat1 {
        return Ok(false);
    }
    Ok(connection
        .prepare_cached(
            "SELECT EXISTS(
                 SELECT 1 FROM sqlite_schema s
                 WHERE s.type='index' AND s.tbl_name='content_records' AND s.sql IS NOT NULL
                   AND NOT EXISTS(SELECT 1 FROM sqlite_stat1 st WHERE st.tbl='content_records' AND st.idx=s.name)
             )",
        )?
        .query_row([], |row| row.get(0))?)
}

pub(super) fn refresh_stat1_if_stale(connection: &Connection) -> Result<()> {
    if stat1_stale(connection)? {
        connection.execute_batch("ANALYZE content_records;")?;
    }
    Ok(())
}

fn refresh_stat1_if_present(connection: &Connection) -> Result<()> {
    let has_stat1: bool = connection
        .prepare_cached("SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='sqlite_stat1')")?
        .query_row([], |row| row.get(0))?;
    if has_stat1 {
        connection.execute_batch("ANALYZE;")?;
    }
    Ok(())
}

/// Additive derived indexes. Triggers also cover writes by older runtime binaries.
/// Build and backfill atomically; content records and revision history are untouched.
pub(super) fn ensure(connection: &Connection) -> Result<()> {
    if ready(connection)? {
        return Ok(());
    }
    let has_fts = fts_ready(connection)?;
    let transaction = connection.unchecked_transaction()?;
    create_btree_in_transaction(&transaction)?;
    if !has_fts {
        create_fts_in_transaction(&transaction)?;
    }
    transaction.commit()?;
    refresh_stat1_if_present(connection)?;
    debug_assert_eq!(REQUIRED_INDEXES.len(), 10);
    Ok(())
}

pub(super) fn ensure_btree(connection: &Connection) -> Result<()> {
    if btree_ready(connection)? {
        return Ok(());
    }
    let transaction = connection.unchecked_transaction()?;
    create_btree_in_transaction(&transaction)?;
    transaction.commit()?;
    refresh_stat1_if_present(connection)?;
    debug_assert_eq!(REQUIRED_INDEXES.len(), 10);
    Ok(())
}

pub(super) fn ensure_fts(connection: &Connection) -> Result<()> {
    if fts_ready(connection)? {
        return Ok(());
    }
    let transaction = connection.unchecked_transaction()?;
    create_fts_in_transaction(&transaction)?;
    transaction.commit()?;
    Ok(())
}

pub(super) fn create_btree_in_transaction(connection: &Connection) -> Result<()> {
    connection.execute_batch(
        "CREATE INDEX IF NOT EXISTS catalog_history_kind ON content_history(kind,sequence DESC);
         CREATE INDEX IF NOT EXISTS catalog_character_order ON content_records(kind,deleted,character_id,sort_order,id);
         CREATE INDEX IF NOT EXISTS catalog_updated ON content_records(kind,deleted,updated_at DESC,sort_order,id);
         CREATE INDEX IF NOT EXISTS catalog_title ON content_records(kind,deleted,title COLLATE NOCASE,sort_order,id);
         CREATE INDEX IF NOT EXISTS catalog_category ON content_records(kind,deleted,category,sort_order,id);
         CREATE INDEX IF NOT EXISTS catalog_rating ON content_records(kind,deleted,rating,sort_order,id);
         CREATE INDEX IF NOT EXISTS catalog_character_profile_id ON content_records(json_extract(payload,'$.profile.id'))
            WHERE kind='character' AND deleted=0 AND json_type(payload,'$.profile.id')='text';
         CREATE INDEX IF NOT EXISTS catalog_outfit_default ON content_records(kind,deleted,character_id,json_extract(payload,'$.outfit.default'),sort_order,id)
            WHERE kind='outfit' AND deleted=0 AND json_extract(payload,'$.outfit.default')=1;
         CREATE INDEX IF NOT EXISTS catalog_character_popular ON content_records(kind,deleted,json_type(payload,'$.popular'),id)
            WHERE kind='character' AND deleted=0 AND json_type(payload,'$.popular')='object';
         CREATE INDEX IF NOT EXISTS catalog_outfit_ref ON content_records(kind,deleted,character_id,json_extract(payload,'$.outfitId'),id)
            WHERE deleted=0 AND kind IN('blueprint','scene') AND COALESCE(json_extract(payload,'$.outfitId'),'')<>'';",
    )?;
    Ok(())
}

pub(super) fn create_fts_in_transaction(connection: &Connection) -> Result<()> {
    connection.execute_batch(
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
         INSERT INTO catalog_search(catalog_search) VALUES('rebuild');",
    )?;
    Ok(())
}

/// A few literal trigrams only narrow candidates. The caller still verifies
/// the complete substring, so ordering, punctuation and short queries are unchanged.
pub(super) fn literal_candidates(search: &str) -> Option<String> {
    let mut out = String::with_capacity(64);
    huiyu_core::search_index::push_fts_trigram_clause(search, &mut out).then_some(out)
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
                    .all(|v| !v.as_bytes().contains(&0) && v.chars().nth(2).is_some())
        })
        .min_by_key(|g| g.variants.len())?;
    let mut out = String::with_capacity(group.variants.len() * 48);
    for (vi, variant) in group.variants.iter().enumerate() {
        if vi > 0 {
            out.push_str(" OR ");
        }
        out.push('(');
        if !huiyu_core::search_index::push_fts_trigram_clause(variant, &mut out) {
            return None;
        }
        out.push(')');
    }
    Some(out)
}
