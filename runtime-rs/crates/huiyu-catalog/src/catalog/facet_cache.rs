use super::*;
use huiyu_core::search_index::{ASCII_TRIGRAM_SLOTS, InvertedPostings, extract_doc_grams};
use huiyu_core::search_semantics::TermGroup;
use rayon::prelude::*;
use std::{
    collections::HashMap,
    io::{self, Write},
    sync::{Arc, Mutex},
};

const MAX_BYTES: usize = 1024 * 1024;
const MAX_SEARCH_BYTES: usize = 96 * 1024 * 1024;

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

/// Bounded in-memory 2-gram + CJK + ASCII-word-trigram inverted index per
/// catalog kind/generation. Covers 1–2 char CJK terms that SQLite's trigram FTS
/// cannot narrow, narrows ASCII semantic terms in RAM, and scores relevance
/// directly without full-table B-tree scans.
pub(super) struct SearchIndex {
    pub(super) docs: Vec<SearchDoc>,
    postings: InvertedPostings,
    bytes: usize,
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
        let mut raw_rows = Vec::new();
        let mut bytes = ASCII_TRIGRAM_SLOTS * std::mem::size_of::<Vec<u32>>();
        while let Some(row) = rows.next()? {
            if raw_rows.len() > u32::MAX as usize {
                return Ok(None);
            }
            let rowid: i64 = row.get(0)?;
            let sort_order: i64 = row.get(1)?;
            let id: Box<str> = text_column(row, 2)?.into();
            let title: String = text_column(row, 3)?.to_owned();
            let character_id: Box<str> = text_column(row, 4)?.into();
            let category: Box<str> = text_column(row, 5)?.into();
            let rating: Box<str> = text_column(row, 6)?.into();
            let search_text: Box<str> = text_column(row, 7)?.into();
            bytes = bytes.saturating_add(
                std::mem::size_of::<SearchDoc>()
                    + id.len()
                    + title.len()
                    + character_id.len()
                    + category.len()
                    + rating.len()
                    + search_text.len(),
            );
            if bytes > MAX_SEARCH_BYTES {
                return Ok(None);
            }
            raw_rows.push((rowid, sort_order, id, title, character_id, category, rating, search_text));
        }

        let extracted: Vec<(SearchDoc, Vec<char>, Vec<u64>, Vec<u32>)> = raw_rows
            .into_par_iter()
            .map_init(
                || (vec![0u32; ASCII_TRIGRAM_SLOTS], 0u32),
                |(seen_tri, epoch), (rowid, sort_order, id, title, character_id, category, rating, search_text)| {
                    let title_lower: Box<str> = title.to_lowercase().into();
                    let (doc_cjk, doc_bi, doc_tri) =
                        extract_doc_grams(&search_text, seen_tri, epoch);
                    (
                        SearchDoc {
                            rowid,
                            sort_order,
                            id,
                            title_lower,
                            search_text,
                            character_id,
                            category,
                            rating,
                        },
                        doc_cjk,
                        doc_bi,
                        doc_tri,
                    )
                },
            )
            .collect();

        let (postings, postings_bytes) = InvertedPostings::from_extracted(&extracted);
        bytes = bytes.saturating_add(postings_bytes);
        if bytes > MAX_SEARCH_BYTES {
            return Ok(None);
        }
        let docs: Vec<SearchDoc> = extracted.into_iter().map(|(doc, _, _, _)| doc).collect();
        Ok(Some(Self {
            docs,
            postings,
            bytes,
        }))
    }

    pub(super) fn candidates_for_groups(&self, groups: &[TermGroup]) -> Option<Vec<u32>> {
        self.postings.candidates_for_groups(groups)
    }

    pub(super) fn candidates_for_literal(&self, search: &str) -> Option<Vec<u32>> {
        self.postings.candidates_for_terms(search.split_whitespace())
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

impl Generation {
    /// Derives a single-kind generation from a multi-kind ("media") generation
    /// so `media` queries share cached `scene` and `blueprint` search indexes.
    pub(super) fn for_slot(&self, index: usize) -> Self {
        Self {
            database: self.database.clone(),
            file: self.file.clone(),
            stamps: vec![self.stamps[index]],
        }
    }
}

struct Entries {
    generations: HashMap<String, Generation>,
    kinds: HashMap<String, (Facets, usize)>,
    bytes: usize,
    search_indexes: lru::LruCache<String, (Generation, Option<Arc<SearchIndex>>, usize)>,
    search_bytes: usize,
}

impl Default for Entries {
    fn default() -> Self {
        Self {
            generations: HashMap::new(),
            kinds: HashMap::new(),
            bytes: 0,
            search_indexes: lru::LruCache::unbounded(),
            search_bytes: 0,
        }
    }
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
            if let Some((_, _, bytes)) = entries.search_indexes.pop(kind) {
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
        let mut entries = self.0.lock().unwrap();
        let matches = entries
            .search_indexes
            .peek(kind)
            .is_some_and(|(stored, _, _)| stored == generation);
        if !matches {
            return None;
        }
        entries
            .search_indexes
            .get(kind)
            .map(|(_, index, _)| index.clone())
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
        if let Some((stored, _, _)) = entries.search_indexes.peek(kind)
            && stored == generation
        {
            return;
        }
        if let Some((_, _, old_bytes)) = entries.search_indexes.pop(kind) {
            entries.search_bytes -= old_bytes;
        }
        while entries.search_bytes + bytes > MAX_SEARCH_BYTES {
            let Some((_, (_, _, evicted))) = entries.search_indexes.pop_lru() else {
                break;
            };
            entries.search_bytes -= evicted;
        }
        entries.search_bytes += bytes;
        entries
            .search_indexes
            .put(kind.to_owned(), (generation.clone(), index, bytes));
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
