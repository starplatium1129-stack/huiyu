use super::*;
use huiyu_core::search_semantics::TermGroup;
use std::{
    collections::HashMap,
    io::{self, Write},
    sync::{Arc, Mutex},
};

const MAX_BYTES: usize = 1024 * 1024;
const MAX_SEARCH_BYTES: usize = 32 * 1024 * 1024;

pub(super) struct SearchDoc {
    pub(super) rowid: i64,
    pub(super) sort_order: i64,
    pub(super) id: Box<str>,
    pub(super) title_lower: Box<str>,
    pub(super) search_text: Box<str>,
    pub(super) character_id: Box<str>,
    pub(super) category: Box<str>,
    pub(super) rating: Box<str>,
}

/// Bounded in-memory 2-gram + CJK inverted index per catalog kind/generation.
/// Covers 1–2 char CJK terms that SQLite's trigram FTS cannot narrow, and
/// scores semantic relevance directly in RAM without full-table B-tree scans.
pub(super) struct SearchIndex {
    pub(super) docs: Vec<SearchDoc>,
    bigrams: HashMap<u64, Vec<u32>>,
    cjk_chars: HashMap<char, Vec<u32>>,
    bytes: usize,
}

#[inline]
fn bigram_key(a: char, b: char) -> u64 {
    ((a as u64) << 32) | (b as u64)
}

fn intersect_sorted(a: &[u32], b: &[u32]) -> Vec<u32> {
    let mut out = Vec::with_capacity(a.len().min(b.len()));
    let (mut i, mut j) = (0, 0);
    while i < a.len() && j < b.len() {
        match a[i].cmp(&b[j]) {
            std::cmp::Ordering::Less => i += 1,
            std::cmp::Ordering::Greater => j += 1,
            std::cmp::Ordering::Equal => {
                out.push(a[i]);
                i += 1;
                j += 1;
            }
        }
    }
    out
}

impl SearchIndex {
    pub(super) fn build(
        connection: &Connection,
        first_kind: &str,
        second_kind: &str,
    ) -> Result<Option<Self>> {
        let mut stmt = connection.prepare_cached(
            "SELECT rowid,sort_order,id,title,character_id,category,rating,search_text \
             FROM content_records WHERE kind IN (?1,?2) AND deleted=0",
        )?;
        let mut rows = stmt.query([first_kind, second_kind])?;
        let mut docs = Vec::new();
        let mut bigrams: HashMap<u64, Vec<u32>> = HashMap::new();
        let mut cjk_chars: HashMap<char, Vec<u32>> = HashMap::new();
        let mut bytes = 0usize;
        while let Some(row) = rows.next()? {
            let idx = match u32::try_from(docs.len()) {
                Ok(idx) => idx,
                Err(_) => return Ok(None),
            };
            let rowid: i64 = row.get(0)?;
            let sort_order: i64 = row.get(1)?;
            let id: Box<str> = text_column(row, 2)?.into();
            let title_lower: Box<str> = text_column(row, 3)?.to_lowercase().into();
            let character_id: Box<str> = text_column(row, 4)?.into();
            let category: Box<str> = text_column(row, 5)?.into();
            let rating: Box<str> = text_column(row, 6)?.into();
            let search_text: Box<str> = text_column(row, 7)?.into();
            bytes = bytes.saturating_add(
                std::mem::size_of::<SearchDoc>()
                    + id.len()
                    + title_lower.len()
                    + character_id.len()
                    + category.len()
                    + rating.len()
                    + search_text.len(),
            );
            let mut prev: Option<char> = None;
            for ch in search_text.chars() {
                if !ch.is_ascii() {
                    let entry = cjk_chars.entry(ch).or_insert_with(|| {
                        bytes = bytes.saturating_add(48);
                        Vec::new()
                    });
                    if entry.last() != Some(&idx) {
                        entry.push(idx);
                        bytes = bytes.saturating_add(4);
                    }
                }
                if let Some(p) = prev
                    && (!p.is_ascii() || !ch.is_ascii())
                {
                    let key = bigram_key(p, ch);
                    let entry = bigrams.entry(key).or_insert_with(|| {
                        bytes = bytes.saturating_add(48);
                        Vec::new()
                    });
                    if entry.last() != Some(&idx) {
                        entry.push(idx);
                        bytes = bytes.saturating_add(4);
                    }
                }
                prev = Some(ch);
            }
            docs.push(SearchDoc {
                rowid,
                sort_order,
                id,
                title_lower,
                search_text,
                character_id,
                category,
                rating,
            });
            if bytes > MAX_SEARCH_BYTES {
                return Ok(None);
            }
        }
        Ok(Some(Self {
            docs,
            bigrams,
            cjk_chars,
            bytes,
        }))
    }

    pub(super) fn candidates_for_variant(&self, variant: &str) -> Option<Vec<u32>> {
        let chars: Vec<char> = variant.chars().collect();
        match chars.len() {
            0 => None,
            1 => {
                if chars[0].is_ascii() {
                    None
                } else {
                    Some(self.cjk_chars.get(&chars[0]).cloned().unwrap_or_default())
                }
            }
            len => {
                // Only non-ASCII bigrams are indexed; pure-ASCII variants scan
                // the compact in-RAM doc vector directly (much faster than SQLite).
                let non_ascii_positions: Vec<usize> = (0..len - 1)
                    .filter(|&pos| !chars[pos].is_ascii() || !chars[pos + 1].is_ascii())
                    .collect();
                if non_ascii_positions.is_empty() {
                    return None;
                }
                let positions: Vec<usize> = if non_ascii_positions.len() <= 4 {
                    non_ascii_positions
                } else {
                    let last = non_ascii_positions.len() - 1;
                    vec![
                        non_ascii_positions[0],
                        non_ascii_positions[last / 3],
                        non_ascii_positions[(2 * last) / 3],
                        non_ascii_positions[last],
                    ]
                };
                let mut lists: Vec<&[u32]> = Vec::with_capacity(positions.len());
                for pos in positions {
                    let key = bigram_key(chars[pos], chars[pos + 1]);
                    match self.bigrams.get(&key) {
                        Some(list) if !list.is_empty() => lists.push(list.as_slice()),
                        _ => return Some(Vec::new()),
                    }
                }
                lists.sort_unstable_by_key(|list| list.len());
                let mut acc = lists[0].to_vec();
                for list in &lists[1..] {
                    acc = intersect_sorted(&acc, list);
                    if acc.is_empty() {
                        break;
                    }
                }
                Some(acc)
            }
        }
    }

    pub(super) fn candidates_for_groups(&self, groups: &[TermGroup]) -> Option<Vec<u32>> {
        if groups.is_empty() {
            return Some(Vec::new());
        }
        let mut group_sets: Vec<Vec<u32>> = Vec::new();
        for group in groups {
            let mut union: Vec<u32> = Vec::new();
            let mut narrowed = true;
            for variant in &group.variants {
                match self.candidates_for_variant(variant) {
                    Some(ids) => union.extend(ids),
                    None => {
                        narrowed = false;
                        break;
                    }
                }
            }
            if narrowed {
                union.sort_unstable();
                union.dedup();
                if union.is_empty() {
                    return Some(Vec::new());
                }
                group_sets.push(union);
            }
        }
        if group_sets.is_empty() {
            return None;
        }
        group_sets.sort_unstable_by_key(Vec::len);
        let mut acc = group_sets.remove(0);
        for set in &group_sets {
            acc = intersect_sorted(&acc, set);
            if acc.is_empty() {
                break;
            }
        }
        Some(acc)
    }

    pub(super) fn candidates_for_literal(&self, search: &str) -> Option<Vec<u32>> {
        let mut term_sets: Vec<Vec<u32>> = Vec::new();
        for term in search.split_whitespace() {
            if let Some(ids) = self.candidates_for_variant(term) {
                if ids.is_empty() {
                    return Some(Vec::new());
                }
                term_sets.push(ids);
            }
        }
        if term_sets.is_empty() {
            return None;
        }
        term_sets.sort_unstable_by_key(Vec::len);
        let mut acc = term_sets.remove(0);
        for set in &term_sets {
            acc = intersect_sorted(&acc, set);
            if acc.is_empty() {
                break;
            }
        }
        Some(acc)
    }
}

struct EncodedSize(usize);

/// Sparse posting lists over the grouped SQL rows. A posting id represents
/// all records with one exact tuple, so counting does not scan record JSON.
#[derive(Default)]
pub(super) struct Filters {
    weights: Vec<i64>,
    postings: [HashMap<String, Vec<usize>>; 3],
    bytes: usize,
    overflowed: bool,
}
impl Filters {
    pub(super) fn add(&mut self, values: [&str; 3], count: i64) {
        if self.overflowed { return; }
        let id = self.weights.len();
        self.weights.push(count);
        self.bytes += std::mem::size_of::<i64>();
        for (value, posting) in values.into_iter().zip(self.postings.iter_mut()) {
            if !posting.contains_key(value) {
                self.bytes += value.len() + 96;
                posting.insert(value.to_owned(), Vec::new());
            }
            posting.get_mut(value).unwrap().push(id);
            self.bytes += std::mem::size_of::<usize>() * 2;
        }
        if self.bytes > MAX_BYTES / 2 {
            *self = Self { overflowed:true, ..Self::default() };
        }
    }
    pub(super) fn count(&self, values: [&str; 3]) -> Option<i64> {
        if self.overflowed { return None; }
        let mut lists: [&[usize]; 3] = [&[];3];
        let mut used = 0;
        for (value, posting) in values.into_iter().zip(&self.postings) {
            if value.is_empty() { continue; }
            let Some(ids) = posting.get(value) else { return Some(0); };
            lists[used] = ids;
            used += 1;
        }
        let selected = &mut lists[..used];
        if selected.is_empty() { return None; }
        selected.sort_unstable_by_key(|ids|ids.len());
        Some(selected[0].iter().copied().filter(|id| selected[1..].iter().all(|list|list.binary_search(id).is_ok()))
            .map(|id| self.weights[id]).sum())
    }
}
pub(super) type Facets = (Arc<Value>, i64, Arc<Filters>);

impl Write for EncodedSize {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.0 = self.0.saturating_add(bytes.len());
        Ok(bytes.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[derive(Clone, PartialEq, Eq)]
pub(super) struct Generation {
    database: PathBuf,
    file: crate::file_identity::Identity,
    stamps: Vec<i64>,
}

#[derive(Default)]
struct Entries {
    generations: HashMap<String, Generation>,
    kinds: HashMap<String, (Facets, usize)>,
    bytes: usize,
    search_indexes: HashMap<String, (Option<Arc<SearchIndex>>, usize)>,
    search_bytes: usize,
}

/// Owned by AppState, not the per-request connection. Six independently versioned
/// query kinds share a 1 MiB encoded budget.
#[derive(Default)]
pub struct FacetCache(Mutex<Entries>);

impl FacetCache {
    pub(super) fn select(
        &self,
        catalog: &Catalog,
        kind: &str,
    ) -> Result<(Generation, Option<Facets>, i64)> {
        let mut entries = self.0.lock().unwrap();
        // The first SELECT of the deferred transaction pins the same revision
        // used by count, page and facets. Serialize generation selection so a
        // late reader cannot select an older snapshot after a newer one.
        let version = catalog.version()?;
        let kinds = if kind == "media" {
            vec!["scene", "blueprint"]
        } else {
            vec![kind]
        };
        let generation = Generation {
            database: catalog.options.database.canonicalize()?,
            file: crate::file_identity::path(&catalog.options.database, false)?,
            stamps: kinds
                .into_iter()
                .map(|kind| catalog.kind_stamp(kind))
                .collect::<Result<_>>()?,
        };
        if entries.generations.get(kind) != Some(&generation) {
            if let Some((_, bytes)) = entries.kinds.remove(kind) {
                entries.bytes -= bytes;
            }
            if let Some((_, bytes)) = entries.search_indexes.remove(kind) {
                entries.search_bytes -= bytes;
            }
            entries.generations.insert(kind.into(), generation.clone());
        }
        let value = entries
            .kinds
            .get(kind)
            .map(|(facets, _)| facets.clone());
        drop(entries);
        Ok((generation, value, version))
    }

    pub(super) fn search_index(
        &self,
        generation: &Generation,
        kind: &str,
    ) -> Option<Option<Arc<SearchIndex>>> {
        let entries = self.0.lock().unwrap();
        if entries.generations.get(kind) != Some(generation) {
            return None;
        }
        entries
            .search_indexes
            .get(kind)
            .map(|(index, _)| index.clone())
    }

    pub(super) fn publish_search_index(
        &self,
        generation: &Generation,
        kind: &str,
        index: Option<Arc<SearchIndex>>,
    ) {
        let bytes = index.as_ref().map_or(0, |i| i.bytes);
        if bytes > MAX_SEARCH_BYTES {
            return;
        }
        let mut entries = self.0.lock().unwrap();
        if entries.generations.get(kind) != Some(generation)
            || entries.search_indexes.contains_key(kind)
        {
            return;
        }
        if entries.search_bytes + bytes > MAX_SEARCH_BYTES {
            entries.search_indexes.clear();
            entries.search_bytes = 0;
        }
        entries.search_bytes += bytes;
        entries.search_indexes.insert(kind.to_owned(), (index, bytes));
    }

    pub(super) fn publish(
        &self,
        generation: Generation,
        kind: &str,
        facets: Facets,
    ) -> Result<()> {
        let mut size = EncodedSize(0);
        serde_json::to_writer(&mut size, &(facets.0.as_ref(), facets.1))?;
        let bytes = size.0.saturating_add(facets.2.bytes);
        let mut entries = self.0.lock().unwrap();
        // Misses are computed outside the mutex. Never publish a late result
        // into another revision, or keep an unbounded facet set.
        if entries.generations.get(kind) != Some(&generation)
            || entries.kinds.contains_key(kind)
            || bytes > MAX_BYTES
        {
            return Ok(());
        }
        if entries.bytes + bytes > MAX_BYTES {
            entries.kinds.clear();
            entries.bytes = 0;
        }
        entries.bytes += bytes;
        entries.kinds.insert(kind.to_owned(), (facets, bytes));
        Ok(())
    }
}
