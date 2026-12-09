use super::{search::EntryVisitor, *};
use huiyu_core::search_semantics::{TermGroup, normalize_query};
use rusqlite::{CachedStatement, params_from_iter, types::Value as SqlValue};
use std::{collections::HashSet, fmt::Write};

const MESSAGE_INDEX: &str = "chat_message_search";
const ARCHIVE_INDEX: &str = "chat_archive_search";

fn message_index_current(db: &Connection) -> Result<bool> {
    Ok(db
        .prepare_cached(
            "SELECT (SELECT count(*)=6 FROM sqlite_schema
             WHERE (type='table' AND name IN
               ('chat_message_search_fts','chat_message_search_chars','chat_message_search_dirty'))
             OR (type='trigger' AND name IN
               ('chat_message_search_insert','chat_message_search_update','chat_message_search_delete')))
             AND EXISTS(SELECT 1 FROM meta WHERE key='chatMessageSearchIndexVersion' AND value='1')",
        )?
        .query_row([], |row| row.get(0))?)
}

fn messages_ready(db: &Connection) -> Result<bool> {
    // Prepare the dirty-table read only after checking the snapshot has that table.
    Ok(message_index_current(db)?
        && !db
            .prepare_cached("SELECT 1 FROM chat_message_search_dirty LIMIT 1")?
            .exists([])?)
}

fn archive_ready(db: &Connection, revision: Option<i64>) -> Result<bool> {
    let revision = revision.map(|n| n.to_string()).unwrap_or_default();
    Ok(db
        .prepare_cached(
            "SELECT (SELECT count(*)=3 FROM sqlite_schema WHERE type='table' AND name IN
         ('chat_archive_group_index','chat_archive_search_fts','chat_archive_search_chars'))
         AND EXISTS(SELECT 1 FROM meta WHERE key='chatArchiveSearchIndexVersion' AND value='1')
         AND EXISTS(SELECT 1 FROM meta WHERE key='chatArchiveSearchRevision' AND value=?)",
        )?
        .query_row([revision], |row| row.get(0))?)
}

pub(in crate::storage) fn initialize(db: &Connection) -> Result<()> {
    let transaction = db.unchecked_transaction()?;
    // Inspect the existing tables before CREATE so a partially restored index
    // with surviving metadata cannot advertise newly created, empty FTS tables.
    let messages_current = message_index_current(db)?;
    let revision = db
        .prepare_cached(
            "SELECT revision FROM profile_records WHERE domain='chat' AND record_key=?",
        )?
        .query_row([CHAT_ARCHIVE], |row| row.get(0))
        .optional()?;
    let archive_current = archive_ready(db, revision)?;
    db.execute_batch(include_str!("chat-search.sql"))?;
    if !messages_current {
        db.execute_batch(
            "DELETE FROM chat_message_search_fts;
             DELETE FROM chat_message_search_chars;
             INSERT OR IGNORE INTO chat_message_search_dirty SELECT rowid FROM chat_message_records;",
        )?;
    }
    sync_dirty_messages(db, || Ok(()))?;
    if !messages_current {
        db.execute(
            "INSERT OR REPLACE INTO meta VALUES('chatMessageSearchIndexVersion','1')",
            [],
        )?;
    }
    if !archive_current {
        sync_archive(db, || Ok(()))?;
    }
    transaction.commit()?;
    Ok(())
}

struct IndexWriter<'db> {
    trigrams: CachedStatement<'db>,
    characters: CachedStatement<'db>,
}

impl<'db> IndexWriter<'db> {
    fn new(db: &'db Connection, index: &str) -> Result<Self> {
        Ok(Self {
            trigrams: db.prepare_cached(&format!(
                "INSERT OR REPLACE INTO {index}_fts(rowid,search_text) VALUES(?,?)"
            ))?,
            characters: db.prepare_cached(&format!(
                "INSERT OR REPLACE INTO {index}_chars(rowid,tokens) VALUES(?,?)"
            ))?,
        })
    }

    fn replace(&mut self, rowid: i64, normalized: &str) -> Result<()> {
        let mut seen = HashSet::new();
        let mut tokens = String::new();
        for ch in normalized.chars() {
            if seen.insert(ch) {
                write!(tokens, "u{:x} ", ch as u32).unwrap();
            }
        }
        self.trigrams.execute(params![rowid, normalized])?;
        self.characters.execute(params![rowid, tokens])?;
        Ok(())
    }
}

fn normalized_entry(character: &str, item: &Value, text: &str) -> Option<String> {
    search::public_text(character, item, text)
        .map(|clean| normalize_query(&clean))
        .filter(|text| !text.is_empty())
}

fn message_text(row: &Row<'_>) -> rusqlite::Result<Option<String>> {
    if row.get::<_, bool>(3)? {
        return Ok(None); // Deleted source row.
    }
    let Some(character) = messages::search_character(text_column(row, 1)?) else {
        return Ok(None);
    };
    let item = search::unwrap_value(records::json_column(row, 2)?);
    Ok(messages::search_text(&item).and_then(|text| normalized_entry(&character, &item, text)))
}

pub(super) fn sync_dirty_messages(
    db: &Connection,
    check_cancel: impl Fn() -> Result<()>,
) -> Result<()> {
    let mut source = db.prepare_cached(
        "SELECT d.id,m.id,m.body,m.rowid IS NULL FROM chat_message_search_dirty d
         LEFT JOIN chat_message_records m ON m.rowid=d.id",
    )?;
    let mut writer = IndexWriter::new(db, MESSAGE_INDEX)?;
    let mut delete_fts = db.prepare_cached("DELETE FROM chat_message_search_fts WHERE rowid=?")?;
    let mut delete_chars =
        db.prepare_cached("DELETE FROM chat_message_search_chars WHERE rowid=?")?;
    let mut unreadable = Vec::new();
    let mut rows = source.query([])?;
    while let Some(row) = rows.next()? {
        check_cancel()?;
        let rowid = row.get::<_, i64>(0)?;
        match message_text(row) {
            Ok(Some(text)) => {
                writer.replace(rowid, &text)?;
                continue;
            }
            // Keep the original scan (and its error for this character/window)
            // available if an older workspace contains an unreadable source row.
            Err(_) => unreadable.push(rowid),
            Ok(None) => {}
        }
        delete_fts.execute([rowid])?;
        delete_chars.execute([rowid])?;
    }
    drop(rows);
    db.execute("DELETE FROM chat_message_search_dirty", [])?;
    for rowid in unreadable {
        db.prepare_cached("INSERT INTO chat_message_search_dirty VALUES(?)")?
            .execute([rowid])?;
    }
    Ok(())
}

fn clear_archive(db: &Connection) -> Result<()> {
    db.execute_batch(
        "DELETE FROM chat_archive_search_fts;
         DELETE FROM chat_archive_search_chars;
         DELETE FROM chat_archive_group_index;
         INSERT OR REPLACE INTO meta VALUES('chatArchiveSearchRevision','');",
    )?;
    Ok(())
}

pub(super) fn clear(db: &Connection) -> Result<()> {
    db.execute_batch(
        "DELETE FROM chat_message_search_fts;
         DELETE FROM chat_message_search_chars;
         DELETE FROM chat_message_search_dirty;",
    )?;
    clear_archive(db)
}

struct GroupText(String);

impl EntryVisitor for GroupText {
    fn entry(&mut self, _source: &'static str, character: &str, item: &Value, text: &str) {
        if let Some(public) = normalized_entry(character, item, text) {
            if !self.0.is_empty() {
                self.0.push(' ');
            }
            self.0.push_str(&public);
        }
    }
}

pub(super) type ArchiveManifest = serde_json::Map<String, Value>;

fn archive_record(db: &Connection) -> Result<Option<(Value, i64)>> {
    Ok(db
        .prepare_cached(
            "SELECT body,revision FROM profile_records WHERE domain='chat' AND record_key=?",
        )?
        .query_row([CHAT_ARCHIVE], |row| {
            Ok((
                search::unwrap_value(records::json_column(row, 0)?),
                row.get(1)?,
            ))
        })
        .optional()?)
}

fn indexable_manifest(
    db: &Connection,
    value: &Value,
    check_cancel: &impl Fn() -> Result<()>,
) -> Result<Option<ArchiveManifest>> {
    if value["storageFormat"] != search::CHUNKED_ARCHIVE || credential(value) {
        return Ok(None);
    }
    let mut lookup = db.prepare_cached("SELECT body FROM profile_archive_chunks WHERE hash=?")?;
    search::archive_manifest(&mut lookup, value, check_cancel)
}

pub(super) fn archive_baseline(
    c: &Context,
    revision: Option<i64>,
) -> Result<Option<ArchiveManifest>> {
    let load = || {
        if revision.is_none() || !archive_ready(&c.db, revision)? {
            return Ok(None);
        }
        match archive_record(&c.db)? {
            Some((value, current)) if Some(current) == revision => {
                indexable_manifest(&c.db, &value, &|| c.check_cancel())
            }
            _ => Ok(None),
        }
    };
    match load() {
        Err(error) if error.code == "CANCELLED" || c.db.is_autocommit() => Err(error),
        // A new valid save can rebuild after an unreadable previous revision.
        Err(_) => Ok(None),
        result => result,
    }
}

struct ArchiveWriter<'db> {
    lookup: CachedStatement<'db>,
    insert: CachedStatement<'db>,
    text: IndexWriter<'db>,
}

impl<'db> ArchiveWriter<'db> {
    fn new(db: &'db Connection) -> Result<Self> {
        Ok(Self {
            lookup: db.prepare_cached("SELECT body FROM profile_archive_chunks WHERE hash=?")?,
            insert: db.prepare_cached(
                "INSERT INTO chat_archive_group_index(character_id,group_index) VALUES(?,?)",
            )?,
            text: IndexWriter::new(db, ARCHIVE_INDEX)?,
        })
    }

    fn add(
        &mut self,
        id: &str,
        index: i64,
        chunks: &Value,
        public_id: bool,
        check_cancel: &impl Fn() -> Result<()>,
    ) -> Result<()> {
        let messages = search::archive_messages(&mut self.lookup, chunks, check_cancel)?;
        if public_id {
            let mut text = GroupText(String::new());
            text.visit(check_cancel, "archive", id, &messages, 0)?;
            if !text.0.is_empty() {
                self.text
                    .replace(self.insert.insert(params![id, index])?, &text.0)?;
            }
        }
        Ok(())
    }
}

fn index_archive(db: &Connection, check_cancel: &impl Fn() -> Result<()>) -> Result<Option<i64>> {
    let Some((value, revision)) = archive_record(db)? else {
        return Ok(None);
    };
    let Some(archived) = indexable_manifest(db, &value, check_cancel)? else {
        return Ok(Some(revision));
    };
    let mut writer = ArchiveWriter::new(db)?;
    for (id, groups) in &archived {
        let public_id = search::safe_character(id);
        let groups = groups
            .as_array()
            .ok_or_else(|| invalid("Invalid archive groups"))?;
        for (index, chunks) in (0_i64..).zip(groups) {
            check_cancel()?;
            writer.add(id, index, chunks, public_id, check_cancel)?;
        }
    }
    Ok(Some(revision))
}

fn group_hashes(chunks: &Value) -> Result<Vec<&str>> {
    chunks
        .as_array()
        .ok_or_else(|| invalid("Invalid archive chunks"))?
        .iter()
        .map(|chunk| {
            chunk
                .as_str()
                .ok_or_else(|| invalid("Invalid archive chunk digest"))
        })
        .collect()
}

struct ArchiveUpdater<'db> {
    writer: ArchiveWriter<'db>,
    move_group: CachedStatement<'db>,
    delete_group: CachedStatement<'db>,
    delete_fts: CachedStatement<'db>,
    delete_chars: CachedStatement<'db>,
}

impl<'db> ArchiveUpdater<'db> {
    fn new(db: &'db Connection) -> Result<Self> {
        Ok(Self {
            writer: ArchiveWriter::new(db)?,
            move_group: db.prepare_cached(
                "UPDATE chat_archive_group_index SET group_index=?3 WHERE character_id=?1 AND group_index=?2",
            )?,
            delete_group: db.prepare_cached(
                "DELETE FROM chat_archive_group_index WHERE character_id=? AND group_index=? RETURNING group_id",
            )?,
            delete_fts: db.prepare_cached("DELETE FROM chat_archive_search_fts WHERE rowid=?")?,
            delete_chars: db.prepare_cached("DELETE FROM chat_archive_search_chars WHERE rowid=?")?,
        })
    }

    fn update_branch(
        &mut self,
        id: &str,
        previous: Option<&Value>,
        next: Option<&Value>,
        check_cancel: &impl Fn() -> Result<()>,
    ) -> Result<()> {
        check_cancel()?;
        if !search::safe_character(id) {
            return Ok(()); // This branch has no indexed rows; the reader scans it.
        }
        fn groups(value: Option<&Value>) -> Result<&[Value]> {
            match value {
                None => Ok(&[]),
                Some(value) => value
                    .as_array()
                    .map(Vec::as_slice)
                    .ok_or_else(|| invalid("Invalid archive groups")),
            }
        }
        let previous = groups(previous)?;
        let next = groups(next)?;
        let mut reusable = HashMap::<Vec<&str>, Vec<i64>>::new();
        for (index, chunks) in previous.iter().enumerate() {
            check_cancel()?;
            // Reserve identical positions before considering moves. Keep one
            // distinct position per occurrence of a repeated chunk sequence.
            if Some(chunks) != next.get(index) {
                reusable
                    .entry(group_hashes(chunks)?)
                    .or_default()
                    .push(index as i64);
            }
        }
        let mut moved = Vec::new();
        let mut added = Vec::new();
        for (index, chunks) in next.iter().enumerate() {
            check_cancel()?;
            if Some(chunks) == previous.get(index) {
                continue;
            }
            let index = index as i64;
            if let Some(from) = reusable.get_mut(&group_hashes(chunks)?).and_then(Vec::pop) {
                // Park moved rows at distinct negative positions so swaps and
                // prunes cannot collide with an existing positive position.
                if self.move_group.execute(params![id, from, -1 - index])? != 0 {
                    moved.push(index);
                }
                // A group with no public searchable text had no row to move.
            } else {
                added.push((index, chunks));
            }
        }
        for index in reusable.into_values().flatten() {
            check_cancel()?;
            if let Some(rowid) = self
                .delete_group
                .query_row(params![id, index], |row| row.get::<_, i64>(0))
                .optional()?
            {
                self.delete_fts.execute([rowid])?;
                self.delete_chars.execute([rowid])?;
            }
        }
        for index in moved {
            check_cancel()?;
            self.move_group.execute(params![id, -1 - index, index])?;
        }
        for (index, chunks) in added {
            check_cancel()?;
            self.writer.add(id, index, chunks, true, check_cancel)?;
        }
        Ok(())
    }
}

fn update_archive(
    c: &Context,
    previous: &ArchiveManifest,
    value: &Value,
    check_cancel: &impl Fn() -> Result<()>,
) -> Result<bool> {
    let Some(next) = indexable_manifest(&c.db, value, check_cancel)? else {
        return Ok(false);
    };
    let mut updater = ArchiveUpdater::new(&c.db)?;
    // The save already validated all referenced chunk digests and decoded
    // messages. Identical ordered hashes on the same branch reuse public text
    // without reading or tokenizing those messages again.
    for (id, groups) in previous {
        updater.update_branch(id, Some(groups), next.get(id), check_cancel)?;
    }
    for (id, groups) in &next {
        check_cancel()?;
        if !previous.contains_key(id) {
            updater.update_branch(id, None, Some(groups), check_cancel)?;
        }
    }
    Ok(true)
}

pub(super) fn sync_saved_archive(
    c: &Context,
    previous: Option<ArchiveManifest>,
    value: &Value,
    revision: i64,
) -> Result<()> {
    let check_cancel = || c.check_cancel();
    if let Some(previous) = previous {
        match update_archive(c, &previous, value, &check_cancel) {
            Ok(true) => return mark_archive_revision(&c.db, revision),
            Err(error) if error.code == "CANCELLED" || c.db.is_autocommit() => return Err(error),
            // Rebuilding first clears even a partially applied delta. If the
            // source cannot be indexed, fall back to the original reader.
            Ok(false) | Err(_) => {}
        }
    }
    sync_archive(&c.db, check_cancel)
}

fn mark_archive_revision(db: &Connection, revision: i64) -> Result<()> {
    db.execute(
        "UPDATE meta SET value=? WHERE key='chatArchiveSearchRevision'",
        [revision.to_string()],
    )?;
    Ok(())
}

fn sync_archive(db: &Connection, check_cancel: impl Fn() -> Result<()>) -> Result<()> {
    clear_archive(db)?;
    db.execute(
        "INSERT OR REPLACE INTO meta VALUES('chatArchiveSearchIndexVersion','1')",
        [],
    )?;
    match index_archive(db, &check_cancel) {
        Ok(Some(revision)) => mark_archive_revision(db, revision),
        Ok(None) => Ok(()),
        Err(error) if error.code == "CANCELLED" || db.is_autocommit() => Err(error),
        // A missing chunk, a bad digest or an unreadable archive must never
        // publish a partial index. The original reader reports the source error.
        Err(_) => clear_archive(db),
    }
}

// Each clause is necessary for a substring match. Alternatives within a term
// group are ORed; separate groups intersect. Only the public scorer decides hits.
pub(super) struct Filters(Vec<(&'static str, String)>);

fn group_filter(group: &TermGroup) -> Option<(&'static str, String)> {
    let variants = &group.variants;
    if variants.is_empty()
        || variants.len() > 32
        || variants.iter().any(|s| s.is_empty() || s.contains('\0'))
    {
        return None;
    }
    let trigrams = variants.iter().all(|s| s.chars().nth(2).is_some());
    let mut clauses = Vec::with_capacity(variants.len());
    for variant in variants {
        let tokens = if trigrams {
            let end = variant
                .char_indices()
                .nth(3)
                .map_or(variant.len(), |(i, _)| i);
            let start = variant.char_indices().rev().nth(2)?.0;
            let (prefix, suffix) = (&variant[..end], &variant[start..]);
            let quote = |s: &str| format!("\"{}\"", s.replace('"', "\"\""));
            if prefix == suffix {
                quote(prefix)
            } else {
                format!("{} AND {}", quote(prefix), quote(suffix))
            }
        } else {
            let mut seen = HashSet::new();
            variant
                .chars()
                .filter(|ch| seen.insert(*ch))
                .take(16)
                .map(|ch| format!("\"u{:x}\"", ch as u32))
                .collect::<Vec<_>>()
                .join(" AND ")
        };
        clauses.push(format!("({tokens})"));
    }
    Some((if trigrams { "fts" } else { "chars" }, clauses.join(" OR ")))
}

impl Filters {
    pub(super) fn new(groups: &[TermGroup]) -> Self {
        Self(groups.iter().filter_map(group_filter).collect())
    }

    fn append_matches(
        &self,
        sql: &mut String,
        parameters: &mut Vec<SqlValue>,
        index: &str,
        key: &str,
        rowid_bound: &str,
    ) {
        for (suffix, query) in &self.0 {
            let table = format!("{index}_{suffix}");
            write!(
                sql,
                " AND {key} IN (SELECT rowid FROM {table} WHERE {table} MATCH ?{rowid_bound})"
            )
            .unwrap();
            parameters.push(SqlValue::Text(query.clone()));
        }
    }

    pub(super) fn message_query(&self, db: &Connection) -> Result<(String, Vec<SqlValue>)> {
        let mut parameters = Vec::new();
        if self.0.is_empty() || !messages_ready(db)? {
            return Ok((
                "SELECT id,body FROM chat_message_records ORDER BY rowid DESC LIMIT 10000".into(),
                parameters,
            ));
        }
        let oldest = db
            .prepare_cached(
                "SELECT rowid FROM chat_message_records ORDER BY rowid DESC LIMIT 1 OFFSET 9999",
            )?
            .query_row([], |row| row.get::<_, i64>(0))
            .optional()?;
        let mut sql = String::from("SELECT id,body FROM chat_message_records WHERE 1");
        // Bound both the records and the FTS posting lists to the original window.
        let bound = if let Some(rowid) = oldest {
            parameters.push(rowid.into());
            " AND rowid >= ?1"
        } else {
            ""
        };
        sql.push_str(bound);
        self.append_matches(&mut sql, &mut parameters, MESSAGE_INDEX, "rowid", bound);
        sql.push_str(" ORDER BY rowid DESC");
        Ok((sql, parameters))
    }

    pub(super) fn archive_candidates(
        &self,
        c: &Context,
        revision: i64,
        archived: &serde_json::Map<String, Value>,
        character: &str,
    ) -> Result<Option<HashSet<(String, usize)>>> {
        if self.0.is_empty() || !archive_ready(&c.db, Some(revision))? {
            return Ok(None);
        }
        let mut candidates = HashSet::new();
        let mut sql =
            String::from("SELECT character_id,group_index FROM chat_archive_group_index WHERE 1");
        let mut parameters = Vec::new();
        if !character.is_empty() {
            let mut characters = Vec::new();
            for id in archived.keys() {
                c.check_cancel()?;
                if search::accepts_character(character, id) && search::safe_character(id) {
                    characters.push(id);
                }
            }
            if characters.is_empty() {
                return Ok(Some(candidates));
            }
            // These exact manifest keys already passed the reader's Unicode case
            // comparison. SQLite NOCASE alone would miss non-ASCII equivalents.
            sql.push_str(" AND character_id IN (SELECT value FROM json_each(?))");
            parameters.push(serde_json::to_string(&characters)?.into());
        }
        self.append_matches(&mut sql, &mut parameters, ARCHIVE_INDEX, "group_id", "");
        let mut statement = c.db.prepare_cached(&sql)?;
        let mut rows = statement.query(params_from_iter(parameters))?;
        while let Some(row) = rows.next()? {
            c.check_cancel()?;
            let Ok(index) = usize::try_from(row.get::<_, i64>(1)?) else {
                return Ok(None);
            };
            candidates.insert((row.get(0)?, index));
        }
        Ok(Some(candidates))
    }
}
