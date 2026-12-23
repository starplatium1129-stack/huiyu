use super::*;
use rayon::prelude::*;
use rusqlite::{OptionalExtension, params};
use std::collections::BTreeSet;

mod read;
pub(super) use read::{Search, Step};

pub(super) fn initialize(db: &Connection) -> Result<()> {
    db.execute_batch(include_str!("artwork-search.sql"))?;
    let version = db
        .query_row(
            "SELECT value FROM meta WHERE key='artworkSearchIndexVersion'",
            [],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    if version.as_deref() != Some("2") {
        db.execute(
            "INSERT OR IGNORE INTO artwork_search_dirty SELECT rowid FROM artwork_read_index",
            [],
        )?;
        db.execute(
            "INSERT OR REPLACE INTO meta VALUES('artworkSearchIndexVersion','2')",
            [],
        )?;
    }
    Ok(())
}

pub(super) fn anchor(terms: &[String]) -> (&'static str, String) {
    if let Some(term) = terms
        .iter()
        .filter(|term| !term.contains('\0') && term.chars().nth(2).is_some())
        .max_by_key(|term| term.len())
    {
        // Keep the old anchor, then intersect literal prefixes/suffixes from
        // other terms. A common prefix alone can overflow the 128-row probe
        // and force a full scan even when the complete query is selective.
        // Each token stays exactly three Unicode characters for detail=none;
        // all are necessary conditions, with contains still the final match.
        let prefix_end = term
            .char_indices()
            .nth(3)
            .map_or(term.len(), |(index, _)| index);
        let mut trigrams = BTreeSet::from([term[..prefix_end].to_owned()]);
        for term in terms
            .iter()
            .filter(|term| !term.contains('\0') && term.chars().nth(2).is_some())
        {
            let prefix_end = term
                .char_indices()
                .nth(3)
                .map_or(term.len(), |(index, _)| index);
            let suffix_start = term.char_indices().rev().nth(2).unwrap().0;
            for trigram in [&term[..prefix_end], &term[suffix_start..]] {
                if !trigrams.contains(trigram) {
                    trigrams.insert(trigram.to_owned());
                }
                if trigrams.len() == 16 {
                    break;
                }
            }
            if trigrams.len() == 16 {
                break;
            }
        }
        return (
            "artwork_search_fts",
            trigrams
                .into_iter()
                .map(|trigram| format!("\"{}\"", trigram.replace('"', "\"\"")))
                .collect::<Vec<_>>()
                .join(" AND "),
        );
    }
    // Character presence covers short CJK queries without changing substring
    // order/repetition semantics. Keep a bounded subset of necessary characters.
    // Retain the same greatest 16 characters without storing the full alphabet.
    let mut characters = BTreeSet::new();
    for ch in terms.iter().flat_map(|term| term.chars()) {
        characters.insert(ch);
        if characters.len() > 16 {
            let _ = characters.pop_first();
        }
    }
    let query = characters
        .into_iter()
        .rev()
        .map(|ch| format!("\"u{:x}\"", ch as u32))
        .collect::<Vec<_>>()
        .join(" AND ");
    ("artwork_search_chars", query)
}
pub(super) fn semantic_anchor(
    groups: &[huiyu_core::search_semantics::TermGroup],
) -> Option<(&'static str, String)> {
    let trigram_groups: Vec<&huiyu_core::search_semantics::TermGroup> = groups
        .iter()
        .filter(|g| {
            !g.variants.is_empty()
                && g.variants
                    .iter()
                    .all(|v| !v.contains('\0') && v.chars().nth(2).is_some())
        })
        .collect();
    if !trigram_groups.is_empty() {
        let mut group_clauses = Vec::with_capacity(trigram_groups.len());
        for group in trigram_groups {
            let mut alternatives = Vec::with_capacity(group.variants.len());
            for variant in &group.variants {
                let chars: Vec<_> = variant.chars().collect();
                let last = chars.len() - 3;
                let grams: BTreeSet<String> = (0..8)
                    .map(|index| {
                        let start = last * index / 7;
                        let gram: String = chars[start..start + 3].iter().collect();
                        format!("\"{}\"", gram.replace('"', "\"\""))
                    })
                    .collect();
                alternatives.push(format!(
                    "({})",
                    grams.into_iter().collect::<Vec<_>>().join(" AND ")
                ));
            }
            group_clauses.push(format!("({})", alternatives.join(" OR ")));
        }
        return Some(("artwork_search_fts", group_clauses.join(" AND ")));
    }
    let char_groups: Vec<&huiyu_core::search_semantics::TermGroup> = groups
        .iter()
        .filter(|g| {
            !g.variants.is_empty()
                && g.variants.len() <= 24
                && g.variants
                    .iter()
                    .all(|v| !v.is_empty() && !v.contains('\0'))
        })
        .collect();
    if char_groups.is_empty() {
        return None;
    }
    let mut group_clauses = Vec::with_capacity(char_groups.len());
    for group in char_groups {
        let mut alternatives = Vec::with_capacity(group.variants.len());
        for variant in &group.variants {
            let mut chars = BTreeSet::new();
            for ch in variant.chars() {
                chars.insert(ch);
                if chars.len() > 8 {
                    let _ = chars.pop_first();
                }
            }
            let query = chars
                .into_iter()
                .map(|ch| format!("\"u{:x}\"", ch as u32))
                .collect::<Vec<_>>()
                .join(" AND ");
            alternatives.push(format!("({query})"));
        }
        group_clauses.push(format!("({})", alternatives.join(" OR ")));
    }
    Some(("artwork_search_chars", group_clauses.join(" AND ")))
}
fn push_hex_token(out: &mut Vec<u8>, code: u32) {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    out.push(b'u');
    if code == 0 {
        out.push(b'0');
    } else {
        let mut buf = [0u8; 8];
        let mut n = code;
        let mut len = 0;
        while n > 0 {
            buf[len] = HEX[(n & 0xf) as usize];
            n >>= 4;
            len += 1;
        }
        for i in (0..len).rev() {
            out.push(buf[i]);
        }
    }
    out.push(b' ');
}
fn character_tokens(text: &str) -> String {
    let mut ascii = [false; 128];
    let mut other = Vec::new();
    for ch in text.chars() {
        if ch.is_ascii() {
            ascii[ch as usize] = true;
        } else {
            other.push(ch as u32);
        }
    }
    other.sort_unstable();
    other.dedup();
    let mut tokens = Vec::with_capacity(other.len().saturating_mul(6) + 128);
    for (index, &present) in ascii.iter().enumerate() {
        if present {
            push_hex_token(&mut tokens, index as u32);
        }
    }
    for code in other {
        push_hex_token(&mut tokens, code);
    }
    // SAFETY: `push_hex_token` emits only ASCII bytes ('u', hex digits, ' ').
    unsafe { String::from_utf8_unchecked(tokens) }
}

pub(super) fn ready(c: &Context) -> Result<bool> {
    Ok(!c
        .db
        .prepare_cached("SELECT 1 FROM artwork_search_dirty LIMIT 1")?
        .exists([])?)
}

pub(super) fn small_pending(c: &Context) -> Result<bool> {
    let pending: i64 = c.db.prepare_cached(
        "SELECT count(*) FROM (SELECT id FROM artwork_search_dirty LIMIT 129)",
    )?.query_row([], |row| row.get(0))?;
    Ok((1..=128).contains(&pending))
}

pub(super) fn warm(storage: &Storage) {
    if storage
        .search_warming
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return;
    }
    let storage = storage.clone();
    tokio::spawn(async move {
        let cancel = CancelOnDrop(Arc::new(AtomicBool::new(false)));
        loop {
            // Do not keep a workspace alive solely to build an unused cache.
            if storage.sender.strong_count() == 1 {
                storage.search_warming.store(false, Ordering::Release);
                break;
            }
            let (reply, result) = oneshot::channel();
            if storage
                .sender
                .send(Work::WarmArtworkSearch(
                    cancel.0.clone(),
                    storage.search_warming.clone(),
                    reply,
                ))
                .await
                .is_err()
            {
                storage.search_warming.store(false, Ordering::Release);
                break;
            }
            match result.await {
                Ok(Ok(true)) => (),
                Err(_) => {
                    storage.search_warming.store(false, Ordering::Release);
                    break;
                }
                _ => break,
            }
        }
    });
}

pub(super) fn refresh_chunk(c: &Context) -> Result<bool> {
    c.check_cancel()?;
    let ids =
        c.db.prepare_cached("SELECT id FROM artwork_search_dirty ORDER BY id LIMIT 512")?
            .query_map([], |row| row.get::<_, i64>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
    if ids.is_empty() {
        return Ok(false);
    }
    c.writer()?;
    let ids_json = serde_json::to_string(&ids)?;
    let transaction = c.db.unchecked_transaction()?;
    let mut raw_rows: Vec<(i64, String)> = Vec::with_capacity(ids.len());
    let mut present_ids = std::collections::HashSet::with_capacity(ids.len());
    {
        let mut source = c.db.prepare_cached(
            "SELECT rowid,search_text FROM artwork_read_index WHERE rowid IN (SELECT value FROM json_each(?1))",
        )?;
        let mut rows = source.query([&ids_json])?;
        while let Some(row) = rows.next()? {
            c.check_cancel()?;
            let id: i64 = row.get(0)?;
            present_ids.insert(id);
            raw_rows.push((id, row.get(1)?));
        }
    }
    c.check_cancel()?;
    let prepared: Vec<(i64, String, String)> = if raw_rows.len() >= 32 {
        raw_rows
            .into_par_iter()
            .map(|(id, text)| {
                let tokens = character_tokens(&text);
                (id, text, tokens)
            })
            .collect()
    } else {
        raw_rows
            .into_iter()
            .map(|(id, text)| {
                let tokens = character_tokens(&text);
                (id, text, tokens)
            })
            .collect()
    };
    c.check_cancel()?;
    let mut insert = c.db.prepare_cached(
        "INSERT OR REPLACE INTO artwork_search_fts(rowid,search_text) VALUES(?1,?2)",
    )?;
    let mut characters = c.db.prepare_cached(
        "INSERT OR REPLACE INTO artwork_search_chars(rowid,tokens) VALUES(?1,?2)",
    )?;
    for (id, text, tokens) in &prepared {
        c.check_cancel()?;
        characters.execute(params![id, tokens])?;
        insert.execute(params![id, text])?;
    }
    drop(insert);
    drop(characters);
    if present_ids.len() < ids.len() {
        let mut del_fts = c.db.prepare_cached("DELETE FROM artwork_search_fts WHERE rowid=?")?;
        let mut del_chars = c.db.prepare_cached("DELETE FROM artwork_search_chars WHERE rowid=?")?;
        for &id in &ids {
            if !present_ids.contains(&id) {
                del_fts.execute([id])?;
                del_chars.execute([id])?;
            }
        }
    }
    c.db.prepare_cached("DELETE FROM artwork_search_dirty WHERE id IN (SELECT value FROM json_each(?1))")?
        .execute([&ids_json])?;
    transaction.commit()?;
    Ok(true)
}
