use super::*;
use huiyu_core::search_semantics::TermGroup;
use rayon::prelude::*;
use std::{
    collections::HashMap,
    hash::{BuildHasher, Hasher},
    io::{self, Write},
    sync::{Arc, Mutex},
};

const MAX_BYTES: usize = 1024 * 1024;
const MAX_SEARCH_BYTES: usize = 96 * 1024 * 1024;

#[derive(Default, Clone, Copy)]
struct FxBuildHasher;

struct FxHasher(u64);

impl BuildHasher for FxBuildHasher {
    type Hasher = FxHasher;
    #[inline]
    fn build_hasher(&self) -> Self::Hasher {
        FxHasher(0)
    }
}

impl Hasher for FxHasher {
    #[inline]
    fn write(&mut self, bytes: &[u8]) {
        for &b in bytes {
            self.0 = (self.0.rotate_left(5) ^ (b as u64)).wrapping_mul(0x517cc1b727220a95);
        }
    }
    #[inline]
    fn write_u32(&mut self, i: u32) {
        self.0 = (self.0.rotate_left(5) ^ (i as u64)).wrapping_mul(0x517cc1b727220a95);
    }
    #[inline]
    fn write_u64(&mut self, i: u64) {
        self.0 = (self.0.rotate_left(5) ^ i).wrapping_mul(0x517cc1b727220a95);
    }
    #[inline]
    fn finish(&self) -> u64 {
        self.0
    }
}

type FxMap<K, V> = HashMap<K, V, FxBuildHasher>;

#[inline]
fn ascii_word_code(b: u8) -> Option<u32> {
    match b {
        b'a'..=b'z' => Some((b - b'a') as u32),
        b'0'..=b'9' => Some((b - b'0' + 26) as u32),
        b'_' => Some(36),
        _ => None,
    }
}

const ASCII_TRIGRAM_SLOTS: usize = 37 * 37 * 37; // 50,653 exact slots

#[inline]
fn trigram_slot(a: u32, b: u32, c: u32) -> u32 {
    (a * 37 + b) * 37 + c
}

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
    bigrams: FxMap<u64, Vec<u32>>,
    cjk_chars: FxMap<char, Vec<u32>>,
    ascii_trigrams: Box<[Vec<u32>]>,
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

fn intersect_posting_lists(mut lists: Vec<&[u32]>) -> Vec<u32> {
    lists.sort_unstable_by_key(|list| list.len());
    let mut acc = lists[0].to_vec();
    for list in &lists[1..] {
        acc = intersect_sorted(&acc, list);
        if acc.is_empty() {
            break;
        }
    }
    acc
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
        let mut bytes = 0usize;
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

        // Extract per-document unique n-grams in parallel. ASCII word trigrams
        // use an exact 37^3 (50,653) epoch table per worker for O(1) dedup with zero sorting.
        let extracted: Vec<(SearchDoc, Vec<char>, Vec<u64>, Vec<u32>)> = raw_rows
            .into_par_iter()
            .map_init(
                || (vec![0u32; ASCII_TRIGRAM_SLOTS], 0u32),
                |(seen_tri, epoch), (rowid, sort_order, id, title, character_id, category, rating, search_text)| {
                    *epoch = epoch.wrapping_add(1);
                    if *epoch == 0 {
                        seen_tri.fill(0);
                        *epoch = 1;
                    }
                    let mark = *epoch;
                    let title_lower: Box<str> = title.to_lowercase().into();
                    let mut doc_cjk = Vec::new();
                    let mut doc_bi = Vec::new();
                    let mut doc_tri = Vec::new();
                    let mut prev: Option<char> = None;
                    for ch in search_text.chars() {
                        if !ch.is_ascii() {
                            doc_cjk.push(ch);
                        }
                        if let Some(p) = prev
                            && (!p.is_ascii() || !ch.is_ascii())
                        {
                            doc_bi.push(bigram_key(p, ch));
                        }
                        prev = Some(ch);
                    }
                    let mut c0 = 0u32;
                    let mut c1 = 0u32;
                    let mut run = 0u8;
                    for &b in search_text.as_bytes() {
                        if let Some(code) = ascii_word_code(b) {
                            if run >= 2 {
                                let slot = trigram_slot(c0, c1, code);
                                let cell = &mut seen_tri[slot as usize];
                                if *cell != mark {
                                    *cell = mark;
                                    doc_tri.push(slot);
                                }
                                c0 = c1;
                                c1 = code;
                            } else if run == 1 {
                                c1 = code;
                                run = 2;
                            } else {
                                c0 = code;
                                run = 1;
                            }
                        } else {
                            run = 0;
                        }
                    }
                    doc_cjk.sort_unstable();
                    doc_cjk.dedup();
                    doc_bi.sort_unstable();
                    doc_bi.dedup();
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

        let doc_count = extracted.len();
        // Build the 3 independent inverted tables concurrently in doc-id order.
        let ((cjk_chars, cjk_bytes), ((bigrams, bi_bytes), (ascii_trigrams, tri_bytes))) =
            rayon::join(
                || {
                    let mut map: FxMap<char, Vec<u32>> =
                        HashMap::with_capacity_and_hasher(2048, FxBuildHasher);
                    let mut b = 0usize;
                    for (idx, (_, doc_cjk, _, _)) in extracted.iter().enumerate() {
                        let doc_id = idx as u32;
                        for &ch in doc_cjk {
                            let entry = map.entry(ch).or_insert_with(|| {
                                b = b.saturating_add(48);
                                Vec::new()
                            });
                            entry.push(doc_id);
                            b = b.saturating_add(4);
                        }
                    }
                    (map, b)
                },
                || {
                    rayon::join(
                        || {
                            let mut map: FxMap<u64, Vec<u32>> = HashMap::with_capacity_and_hasher(
                                doc_count.min(32768),
                                FxBuildHasher,
                            );
                            let mut b = 0usize;
                            for (idx, (_, _, doc_bi, _)) in extracted.iter().enumerate() {
                                let doc_id = idx as u32;
                                for &key in doc_bi {
                                    let entry = map.entry(key).or_insert_with(|| {
                                        b = b.saturating_add(48);
                                        Vec::new()
                                    });
                                    entry.push(doc_id);
                                    b = b.saturating_add(4);
                                }
                            }
                            (map, b)
                        },
                        || {
                            let mut table = vec![Vec::<u32>::new(); ASCII_TRIGRAM_SLOTS];
                            let mut b = ASCII_TRIGRAM_SLOTS * std::mem::size_of::<Vec<u32>>();
                            for (idx, (_, _, _, doc_tri)) in extracted.iter().enumerate() {
                                let doc_id = idx as u32;
                                for &slot in doc_tri {
                                    table[slot as usize].push(doc_id);
                                    b = b.saturating_add(4);
                                }
                            }
                            (table.into_boxed_slice(), b)
                        },
                    )
                },
            );

        bytes = bytes
            .saturating_add(cjk_bytes)
            .saturating_add(bi_bytes)
            .saturating_add(tri_bytes);
        if bytes > MAX_SEARCH_BYTES {
            return Ok(None);
        }
        let docs: Vec<SearchDoc> = extracted.into_iter().map(|(doc, _, _, _)| doc).collect();
        Ok(Some(Self {
            docs,
            bigrams,
            cjk_chars,
            ascii_trigrams,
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
                let non_ascii_positions: Vec<usize> = (0..len - 1)
                    .filter(|&pos| !chars[pos].is_ascii() || !chars[pos + 1].is_ascii())
                    .collect();
                if non_ascii_positions.is_empty() {
                    // Pure ASCII variant: use exact 37^3 word-byte trigram slots when present.
                    let raw = variant.as_bytes();
                    if raw.len() < 3 {
                        return None;
                    }
                    let mut tri_slots = Vec::new();
                    let mut c0 = 0u32;
                    let mut c1 = 0u32;
                    let mut run = 0u8;
                    for &b in raw {
                        if let Some(code) = ascii_word_code(b) {
                            if run >= 2 {
                                tri_slots.push(trigram_slot(c0, c1, code));
                                c0 = c1;
                                c1 = code;
                            } else if run == 1 {
                                c1 = code;
                                run = 2;
                            } else {
                                c0 = code;
                                run = 1;
                            }
                        } else {
                            run = 0;
                        }
                    }
                    if tri_slots.is_empty() {
                        return None;
                    }
                    let sampled: Vec<u32> = if tri_slots.len() <= 4 {
                        tri_slots
                    } else {
                        let last = tri_slots.len() - 1;
                        vec![
                            tri_slots[0],
                            tri_slots[last / 3],
                            tri_slots[(2 * last) / 3],
                            tri_slots[last],
                        ]
                    };
                    let mut lists: Vec<&[u32]> = Vec::with_capacity(sampled.len());
                    for slot in sampled {
                        let list = &self.ascii_trigrams[slot as usize];
                        if list.is_empty() {
                            return Some(Vec::new());
                        }
                        lists.push(list.as_slice());
                    }
                    return Some(intersect_posting_lists(lists));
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
                Some(intersect_posting_lists(lists))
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
