use super::*;
use huiyu_core::search_semantics::TermGroup;
use rayon::prelude::*;
use std::hash::{BuildHasher, Hasher};

const MAX_SEARCH_BYTES: usize = 32 * 1024 * 1024;
const ASCII_TRIGRAM_SLOTS: usize = 37 * 37 * 37; // 50,653 exact slots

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

#[inline]
fn trigram_slot(a: u32, b: u32, c: u32) -> u32 {
    (a * 37 + b) * 37 + c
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

/// Ordered strictly by `(time DESC, id_key ASC)` so posting list order matches
/// gallery chronological pagination with zero extra sorting.
pub(super) struct GalleryDoc {
    pub(super) time: f64,
    pub(super) id_key: Box<str>,
    pub(super) favorite: bool,
    pub(super) title_lower: Box<str>,
    pub(super) search_text: Box<str>,
}

pub(super) struct GallerySearchIndex {
    pub(super) docs: Vec<GalleryDoc>,
    cjk_chars: FxMap<char, Vec<u32>>,
    bigrams: FxMap<u64, Vec<u32>>,
    ascii_trigrams: Box<[Vec<u32>]>,
}

impl GallerySearchIndex {
    pub(super) fn build(c: &Context) -> Result<Option<Self>> {
        let mut stmt = c.db.prepare_cached(
            "SELECT g.time,g.id_key,json_extract(g.facets,'$.favorite'),
                CAST(coalesce(nullif(json_extract(i.summary,'$.title'),''),
                    nullif(json_extract(i.summary,'$.sceneTitle'),''),
                    json_extract(i.summary,'$.scene'),'') AS TEXT),
                i.search_text
             FROM artwork_gallery_index g JOIN artwork_read_index i USING(id_key)
             ORDER BY g.time DESC,g.id_key",
        )?;
        let mut rows = stmt.query([])?;
        let mut raw_rows = Vec::new();
        let mut bytes = ASCII_TRIGRAM_SLOTS * std::mem::size_of::<Vec<u32>>();
        while let Some(row) = rows.next()? {
            c.check_cancel()?;
            if raw_rows.len() > u32::MAX as usize {
                return Ok(None);
            }
            let time: f64 = row.get(0)?;
            let id_key: Box<str> = text_column(row, 1)?.into();
            let favorite: bool = row.get(2)?;
            let title: String = text_column(row, 3)?.to_owned();
            let search_text: Box<str> = text_column(row, 4)?.into();
            bytes = bytes.saturating_add(
                std::mem::size_of::<GalleryDoc>()
                    + id_key.len()
                    + title.len()
                    + search_text.len(),
            );
            if bytes > MAX_SEARCH_BYTES {
                return Ok(None);
            }
            raw_rows.push((time, id_key, favorite, title, search_text));
        }
        drop(rows);
        drop(stmt);
        c.check_cancel()?;

        let extracted: Vec<(GalleryDoc, Vec<char>, Vec<u64>, Vec<u32>)> = raw_rows
            .into_par_iter()
            .map_init(
                || (vec![0u32; ASCII_TRIGRAM_SLOTS], 0u32),
                |(seen_tri, epoch), (time, id_key, favorite, title, search_text)| {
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
                        GalleryDoc {
                            time,
                            id_key,
                            favorite,
                            title_lower,
                            search_text,
                        },
                        doc_cjk,
                        doc_bi,
                        doc_tri,
                    )
                },
            )
            .collect();

        let doc_count = extracted.len();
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
                            let mut b = 0usize;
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
        let docs: Vec<GalleryDoc> = extracted.into_iter().map(|(doc, _, _, _)| doc).collect();
        Ok(Some(Self {
            docs,
            cjk_chars,
            bigrams,
            ascii_trigrams,
        }))
    }

    fn candidates_for_variant(&self, variant: &str) -> Option<Vec<u32>> {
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

    pub(super) fn candidates_for_terms(&self, terms: &[String]) -> Option<Vec<u32>> {
        let mut term_sets: Vec<Vec<u32>> = Vec::new();
        for term in terms {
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
