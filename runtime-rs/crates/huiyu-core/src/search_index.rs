//! Shared bounded in-memory CJK + bigram + ASCII word-trigram inverted index
//! used by both catalog and gallery search caches.

use crate::search_semantics::TermGroup;
use std::collections::HashMap;
use std::hash::{BuildHasher, Hasher};

pub const ASCII_TRIGRAM_SLOTS: usize = 37 * 37 * 37; // 50,653 exact slots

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

#[inline]
fn gallop_lower_bound(slice: &[u32], from: usize, target: u32) -> usize {
    let n = slice.len();
    if from >= n || slice[from] >= target {
        return from;
    }
    let mut step = 1usize;
    let mut lo = from;
    let mut hi = from + 1;
    while hi < n && slice[hi] < target {
        lo = hi;
        step <<= 1;
        hi = from.saturating_add(step).min(n);
    }
    let mut left = lo + 1;
    let mut right = hi;
    while left < right {
        let mid = left + ((right - left) >> 1);
        if slice[mid] < target {
            left = mid + 1;
        } else {
            right = mid;
        }
    }
    left
}

fn intersect_in_place(acc: &mut Vec<u32>, other: &[u32]) {
    let alen = acc.len();
    let olen = other.len();
    if alen == 0 || olen == 0 {
        acc.clear();
        return;
    }
    let mut write = 0usize;
    if olen >= alen * 8 {
        let mut j = 0usize;
        for i in 0..alen {
            let v = acc[i];
            j = gallop_lower_bound(other, j, v);
            if j >= olen {
                break;
            }
            if other[j] == v {
                acc[write] = v;
                write += 1;
                j += 1;
            }
        }
    } else {
        let (mut i, mut j) = (0usize, 0usize);
        while i < alen && j < olen {
            let a = acc[i];
            let b = other[j];
            if a < b {
                i += 1;
            } else if a > b {
                j += 1;
            } else {
                acc[write] = a;
                write += 1;
                i += 1;
                j += 1;
            }
        }
    }
    acc.truncate(write);
}

fn intersect_two(a: &[u32], b: &[u32]) -> Vec<u32> {
    let (small, large) = if a.len() <= b.len() { (a, b) } else { (b, a) };
    if small.is_empty() || large.is_empty() {
        return Vec::new();
    }
    let mut out = Vec::with_capacity(small.len());
    if large.len() >= small.len() * 8 {
        let mut j = 0usize;
        for &v in small {
            j = gallop_lower_bound(large, j, v);
            if j >= large.len() {
                break;
            }
            if large[j] == v {
                out.push(v);
                j += 1;
            }
        }
    } else {
        let (mut i, mut j) = (0usize, 0usize);
        while i < small.len() && j < large.len() {
            let x = small[i];
            let y = large[j];
            if x < y {
                i += 1;
            } else if x > y {
                j += 1;
            } else {
                out.push(x);
                i += 1;
                j += 1;
            }
        }
    }
    out
}

fn intersect_slices(lists: &mut [&[u32]]) -> Vec<u32> {
    if lists.is_empty() {
        return Vec::new();
    }
    lists.sort_unstable_by_key(|list| list.len());
    if lists[0].is_empty() {
        return Vec::new();
    }
    if lists.len() == 1 {
        return lists[0].to_vec();
    }
    let mut acc = intersect_two(lists[0], lists[1]);
    for &list in &lists[2..] {
        if acc.is_empty() {
            break;
        }
        intersect_in_place(&mut acc, list);
    }
    acc
}

fn union_two_sorted(a: &[u32], b: &[u32]) -> Vec<u32> {
    let mut out = Vec::with_capacity(a.len() + b.len());
    let (mut i, mut j) = (0usize, 0usize);
    while i < a.len() && j < b.len() {
        let x = a[i];
        let y = b[j];
        if x < y {
            out.push(x);
            i += 1;
        } else if y < x {
            out.push(y);
            j += 1;
        } else {
            out.push(x);
            i += 1;
            j += 1;
        }
    }
    if i < a.len() {
        out.extend_from_slice(&a[i..]);
    }
    if j < b.len() {
        out.extend_from_slice(&b[j..]);
    }
    out
}

fn union_sorted_lists(lists: &[CandidateList<'_>]) -> Vec<u32> {
    match lists.len() {
        0 => Vec::new(),
        1 => lists[0].as_slice().to_vec(),
        2 => union_two_sorted(lists[0].as_slice(), lists[1].as_slice()),
        _ => {
            let mut merged = union_two_sorted(lists[0].as_slice(), lists[1].as_slice());
            for list in &lists[2..] {
                merged = union_two_sorted(&merged, list.as_slice());
            }
            merged
        }
    }
}

enum CandidateList<'a> {
    Borrowed(&'a [u32]),
    Owned(Vec<u32>),
}

impl CandidateList<'_> {
    #[inline]
    fn as_slice(&self) -> &[u32] {
        match self {
            Self::Borrowed(s) => s,
            Self::Owned(v) => v.as_slice(),
        }
    }

    #[inline]
    fn into_vec(self) -> Vec<u32> {
        match self {
            Self::Borrowed(s) => s.to_vec(),
            Self::Owned(v) => v,
        }
    }
}

#[derive(Clone, Copy)]
enum VariantPostings<'a> {
    Unnarrowed,
    Empty,
    Lists { lists: [&'a [u32]; 4], len: usize },
}

impl<'a> VariantPostings<'a> {
    #[inline]
    fn shortest_len(&self) -> usize {
        match self {
            Self::Lists { lists, len } if *len > 0 => lists[0].len(),
            _ => 0,
        }
    }

    fn materialize(&self) -> CandidateList<'a> {
        match *self {
            Self::Empty | Self::Unnarrowed => CandidateList::Borrowed(&[]),
            Self::Lists { lists, len } => match len {
                0 => CandidateList::Borrowed(&[]),
                1 => CandidateList::Borrowed(lists[0]),
                _ => {
                    let mut acc = intersect_two(lists[0], lists[1]);
                    for &list in &lists[2..len] {
                        if acc.is_empty() {
                            break;
                        }
                        intersect_in_place(&mut acc, list);
                    }
                    CandidateList::Owned(acc)
                }
            },
        }
    }
}

#[inline]
fn sort_small_slices(lists: &mut [&[u32]; 4], len: usize) {
    for i in 1..len {
        let cur = lists[i];
        let mut j = i;
        while j > 0 && lists[j - 1].len() > cur.len() {
            lists[j] = lists[j - 1];
            j -= 1;
        }
        lists[j] = cur;
    }
}

fn filter_acc_by_group_variants(acc: &mut Vec<u32>, variants: &[VariantPostings<'_>]) {
    if acc.is_empty() || variants.is_empty() {
        acc.clear();
        return;
    }
    let mut stack_cursors = [[0usize; 4]; 8];
    let mut heap_cursors: Vec<[usize; 4]> = if variants.len() > 8 {
        vec![[0usize; 4]; variants.len()]
    } else {
        Vec::new()
    };
    let cursors: &mut [[usize; 4]] = if variants.len() <= 8 {
        &mut stack_cursors[..variants.len()]
    } else {
        heap_cursors.as_mut_slice()
    };

    let mut write = 0usize;
    for i in 0..acc.len() {
        let target = acc[i];
        let mut matched_any = false;
        for (vi, vp) in variants.iter().enumerate() {
            let VariantPostings::Lists { lists, len } = *vp else {
                continue;
            };
            let mut matched_all = true;
            for k in 0..len {
                let list = lists[k];
                let pos = gallop_lower_bound(list, cursors[vi][k], target);
                cursors[vi][k] = pos;
                if pos >= list.len() || list[pos] != target {
                    matched_all = false;
                    break;
                }
            }
            if matched_all {
                matched_any = true;
                break;
            }
        }
        if matched_any {
            acc[write] = target;
            write += 1;
        }
    }
    acc.truncate(write);
}

/// Extract per-document unique CJK chars, non-ASCII bigrams, and ASCII word trigrams.
/// Uses an epoch table `seen_tri` of length `ASCII_TRIGRAM_SLOTS` for O(1) trigram dedup.
pub fn extract_doc_grams(
    search_text: &str,
    seen_tri: &mut [u32],
    epoch: &mut u32,
) -> (Vec<char>, Vec<u64>, Vec<u32>) {
    *epoch = epoch.wrapping_add(1);
    if *epoch == 0 {
        seen_tri.fill(0);
        *epoch = 1;
    }
    let mark = *epoch;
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
    (doc_cjk, doc_bi, doc_tri)
}

pub struct InvertedPostings {
    cjk_chars: FxMap<char, Vec<u32>>,
    bigrams: FxMap<u64, Vec<u32>>,
    ascii_trigrams: Box<[Vec<u32>]>,
}

impl InvertedPostings {
    /// Build the 3 independent inverted tables concurrently in doc-id order.
    /// Returns `(postings, estimated_bytes)` where `estimated_bytes` excludes the
    /// fixed `ASCII_TRIGRAM_SLOTS * size_of::<Vec<u32>>()` header table.
    pub fn from_extracted<D: Sync>(
        extracted: &[(D, Vec<char>, Vec<u64>, Vec<u32>)],
    ) -> (Self, usize) {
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
        let bytes = cjk_bytes
            .saturating_add(bi_bytes)
            .saturating_add(tri_bytes);
        (
            Self {
                cjk_chars,
                bigrams,
                ascii_trigrams,
            },
            bytes,
        )
    }

    fn variant_postings(&self, variant: &str) -> VariantPostings<'_> {
        if variant.is_empty() {
            return VariantPostings::Unnarrowed;
        }
        if variant.is_ascii() {
            let raw = variant.as_bytes();
            if raw.len() < 3 {
                return VariantPostings::Unnarrowed;
            }
            let mut count = 0usize;
            let mut first4 = [0u32; 4];
            let mut c0 = 0u32;
            let mut c1 = 0u32;
            let mut run = 0u8;
            for &b in raw {
                if let Some(code) = ascii_word_code(b) {
                    if run >= 2 {
                        let slot = trigram_slot(c0, c1, code);
                        if count < 4 {
                            first4[count] = slot;
                        }
                        count += 1;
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
            if count == 0 {
                return VariantPostings::Unnarrowed;
            }
            let (sampled, slen) = if count <= 4 {
                (first4, count)
            } else {
                let last = count - 1;
                let targets = [0, last / 3, (2 * last) / 3, last];
                let mut picked = [0u32; 4];
                let mut idx = 0usize;
                let mut ti = 0usize;
                let mut c0 = 0u32;
                let mut c1 = 0u32;
                let mut run = 0u8;
                for &b in raw {
                    if let Some(code) = ascii_word_code(b) {
                        if run >= 2 {
                            if idx == targets[ti] {
                                picked[ti] = trigram_slot(c0, c1, code);
                                ti += 1;
                                if ti == 4 {
                                    break;
                                }
                            }
                            idx += 1;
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
                (picked, 4)
            };
            let mut lists: [&[u32]; 4] = [&[]; 4];
            for k in 0..slen {
                let list = self.ascii_trigrams[sampled[k] as usize].as_slice();
                if list.is_empty() {
                    return VariantPostings::Empty;
                }
                lists[k] = list;
            }
            sort_small_slices(&mut lists, slen);
            return VariantPostings::Lists { lists, len: slen };
        }

        let mut chars = variant.chars();
        let first_ch = chars.next().unwrap();
        let Some(second_ch) = chars.next() else {
            return match self.cjk_chars.get(&first_ch) {
                Some(list) if !list.is_empty() => VariantPostings::Lists {
                    lists: [list.as_slice(), &[], &[], &[]],
                    len: 1,
                },
                _ => VariantPostings::Empty,
            };
        };

        let mut count = 0usize;
        let mut first4 = [0u64; 4];
        let mut prev = first_ch;
        let mut cur = second_ch;
        loop {
            if !prev.is_ascii() || !cur.is_ascii() {
                let key = bigram_key(prev, cur);
                if count < 4 {
                    first4[count] = key;
                }
                count += 1;
            }
            prev = cur;
            match chars.next() {
                Some(next) => cur = next,
                None => break,
            }
        }
        let (keys, klen) = if count <= 4 {
            (first4, count)
        } else {
            let last = count - 1;
            let targets = [0, last / 3, (2 * last) / 3, last];
            let mut picked = [0u64; 4];
            let mut idx = 0usize;
            let mut ti = 0usize;
            let mut it = variant.chars();
            let mut p = it.next().unwrap();
            for c in it {
                if !p.is_ascii() || !c.is_ascii() {
                    if idx == targets[ti] {
                        picked[ti] = bigram_key(p, c);
                        ti += 1;
                        if ti == 4 {
                            break;
                        }
                    }
                    idx += 1;
                }
                p = c;
            }
            (picked, 4)
        };
        let mut lists: [&[u32]; 4] = [&[]; 4];
        for k in 0..klen {
            match self.bigrams.get(&keys[k]) {
                Some(list) if !list.is_empty() => lists[k] = list.as_slice(),
                _ => return VariantPostings::Empty,
            }
        }
        sort_small_slices(&mut lists, klen);
        VariantPostings::Lists { lists, len: klen }
    }

    pub fn candidates_for_groups(&self, groups: &[TermGroup]) -> Option<Vec<u32>> {
        if groups.is_empty() {
            return Some(Vec::new());
        }
        let gcount = groups.len();
        let mut stack_order = [0usize; 16];
        let mut heap_order = Vec::new();
        let order: &mut [usize] = if gcount <= 16 {
            for (i, slot) in stack_order[..gcount].iter_mut().enumerate() {
                *slot = i;
            }
            &mut stack_order[..gcount]
        } else {
            heap_order.extend(0..gcount);
            heap_order.as_mut_slice()
        };
        order.sort_unstable_by_key(|&idx| groups[idx].variants.len());

        let mut acc: Option<CandidateList<'_>> = None;
        for &gidx in order.iter() {
            let group = &groups[gidx];
            let vlen = group.variants.len();
            let mut stack_vp = [VariantPostings::Empty; 8];
            let mut heap_vp = Vec::new();
            let mut non_empty = 0usize;
            let mut narrowed = true;
            let mut est_work = 0usize;

            for variant in &group.variants {
                match self.variant_postings(variant) {
                    VariantPostings::Unnarrowed => {
                        narrowed = false;
                        break;
                    }
                    VariantPostings::Empty => {}
                    vp @ VariantPostings::Lists { .. } => {
                        est_work = est_work.saturating_add(vp.shortest_len());
                        if vlen <= 8 {
                            stack_vp[non_empty] = vp;
                        } else {
                            heap_vp.push(vp);
                        }
                        non_empty += 1;
                    }
                }
            }
            if !narrowed {
                continue;
            }
            if non_empty == 0 {
                return Some(Vec::new());
            }
            let active_vp: &[VariantPostings<'_>] = if vlen <= 8 {
                &stack_vp[..non_empty]
            } else {
                heap_vp.as_slice()
            };

            if let Some(current) = acc.take() {
                let cur_len = current.as_slice().len();
                if non_empty > 1 && (cur_len <= 64 || cur_len.saturating_mul(8) < est_work) {
                    let mut buf = current.into_vec();
                    filter_acc_by_group_variants(&mut buf, active_vp);
                    if buf.is_empty() {
                        return Some(Vec::new());
                    }
                    acc = Some(CandidateList::Owned(buf));
                    continue;
                }
                let group_set = if non_empty == 1 {
                    active_vp[0].materialize()
                } else {
                    let mut parts = Vec::with_capacity(non_empty);
                    for vp in active_vp {
                        let c = vp.materialize();
                        if !c.as_slice().is_empty() {
                            parts.push(c);
                        }
                    }
                    if parts.is_empty() {
                        return Some(Vec::new());
                    }
                    CandidateList::Owned(union_sorted_lists(&parts))
                };
                let next = match current {
                    CandidateList::Borrowed(a) => intersect_two(a, group_set.as_slice()),
                    CandidateList::Owned(mut a) => {
                        intersect_in_place(&mut a, group_set.as_slice());
                        a
                    }
                };
                if next.is_empty() {
                    return Some(Vec::new());
                }
                acc = Some(CandidateList::Owned(next));
            } else {
                let group_set = if non_empty == 1 {
                    let c = active_vp[0].materialize();
                    if c.as_slice().is_empty() {
                        return Some(Vec::new());
                    }
                    c
                } else {
                    let mut parts = Vec::with_capacity(non_empty);
                    for vp in active_vp {
                        let c = vp.materialize();
                        if !c.as_slice().is_empty() {
                            parts.push(c);
                        }
                    }
                    if parts.is_empty() {
                        return Some(Vec::new());
                    }
                    CandidateList::Owned(union_sorted_lists(&parts))
                };
                acc = Some(group_set);
            }
        }
        acc.map(CandidateList::into_vec)
    }

    pub fn candidates_for_terms<'a>(
        &self,
        terms: impl IntoIterator<Item = &'a str>,
    ) -> Option<Vec<u32>> {
        let mut all_lists: Vec<&[u32]> = Vec::new();
        for term in terms {
            match self.variant_postings(term) {
                VariantPostings::Unnarrowed => {}
                VariantPostings::Empty => return Some(Vec::new()),
                VariantPostings::Lists { lists, len } => {
                    all_lists.extend_from_slice(&lists[..len]);
                }
            }
        }
        if all_lists.is_empty() {
            return None;
        }
        Some(intersect_slices(&mut all_lists))
    }
}

#[inline]
fn utf8_char_width(b0: u8) -> usize {
    if b0 < 0x80 {
        1
    } else if b0 < 0xe0 {
        2
    } else if b0 < 0xf0 {
        3
    } else {
        4
    }
}

#[inline]
fn cmp_quoted_gram(a: &str, b: &str) -> std::cmp::Ordering {
    if !a.as_bytes().contains(&b'"') && !b.as_bytes().contains(&b'"') {
        return a.cmp(b);
    }
    let mut ia = a
        .bytes()
        .flat_map(|c| std::iter::once(c).chain((c == b'"').then_some(b'"')));
    let mut ib = b
        .bytes()
        .flat_map(|c| std::iter::once(c).chain((c == b'"').then_some(b'"')));
    loop {
        match (ia.next(), ib.next()) {
            (Some(x), Some(y)) if x != y => return x.cmp(&y),
            (Some(_), Some(_)) => continue,
            (None, None) => return std::cmp::Ordering::Equal,
            (None, Some(y)) => return b'"'.cmp(&y),
            (Some(x), None) => return x.cmp(&b'"'),
        }
    }
}

/// Push a single FTS5 double-quoted literal gram (escaping `"` as `""`) into `out`.
#[inline]
pub fn push_fts_quoted_gram(out: &mut String, gram: &str) {
    out.push('"');
    if !gram.as_bytes().contains(&b'"') {
        out.push_str(gram);
    } else {
        for ch in gram.chars() {
            if ch == '"' {
                out.push_str("\"\"");
            } else {
                out.push(ch);
            }
        }
    }
    out.push('"');
}

/// Append up to 8 sorted, deduplicated FTS5 trigram clauses (`"abc" AND "def"`)
/// for `search` directly into `out` without intermediate `Vec<char>` or `BTreeSet<String>`.
pub fn push_fts_trigram_clause(search: &str, out: &mut String) -> bool {
    let bytes = search.as_bytes();
    if bytes.contains(&0) {
        return false;
    }
    let char_count = if search.is_ascii() {
        bytes.len()
    } else {
        search.chars().count()
    };
    let Some(last) = char_count.checked_sub(3) else {
        return false;
    };

    let mut targets = [0usize; 8];
    let mut tlen = 0usize;
    for index in 0..8 {
        let t = last * index / 7;
        if tlen == 0 || targets[tlen - 1] != t {
            targets[tlen] = t;
            tlen += 1;
        }
    }

    let mut grams = [""; 8];
    if search.is_ascii() {
        for i in 0..tlen {
            let s = targets[i];
            grams[i] = &search[s..s + 3];
        }
    } else {
        let mut pos = 0usize;
        let mut ci = 0usize;
        for i in 0..tlen {
            let want = targets[i];
            while ci < want {
                pos += utf8_char_width(bytes[pos]);
                ci += 1;
            }
            let gstart = pos;
            let mut gend = pos;
            for _ in 0..3 {
                gend += utf8_char_width(bytes[gend]);
            }
            grams[i] = &search[gstart..gend];
        }
    }

    let slice = &mut grams[..tlen];
    slice.sort_unstable_by(|a, b| cmp_quoted_gram(a, b));
    let mut emitted = 0usize;
    let mut prev: Option<&str> = None;
    for &g in slice.iter() {
        if prev == Some(g) {
            continue;
        }
        prev = Some(g);
        if emitted > 0 {
            out.push_str(" AND ");
        }
        push_fts_quoted_gram(out, g);
        emitted += 1;
    }
    true
}
