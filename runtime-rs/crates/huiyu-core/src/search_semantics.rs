//! Small, local vocabulary shared by catalog, gallery and chat searches.

use std::sync::LazyLock;

const MAX_GROUPS: usize = 16;
const MAX_VARIANTS: usize = 8;
const HASH_SLOTS: usize = 512;
const HASH_MASK: usize = HASH_SLOTS - 1;
const EMPTY_SLOT: u16 = u16::MAX;

// Each entry works in both directions. Keep spaced phrases and common CG tag
// spellings together so an English phrase can also find a Chinese-only record.
const CLUSTERS: &[&[&str]] = &[
    &["泳装", "比基尼", "泳衣", "swimsuit", "bikini", "swimwear"],
    &["海边", "沙滩", "海滩", "beach", "seaside", "ocean"],
    &["校园", "教室", "学校", "school", "classroom", "campus"],
    &["和服", "浴衣", "kimono", "yukata"],
    &["女仆", "女仆装", "maid", "maid outfit", "maid_outfit"],
    &[
        "夜景",
        "夜晚",
        "月夜",
        "night",
        "moonlight",
        "evening",
        "星空",
        "starry",
    ],
    &[
        "夕阳",
        "黄昏",
        "日落",
        "sunset",
        "dusk",
        "golden hour",
        "golden_hour",
    ],
    &["雨天", "雨夜", "下雨", "rain", "rainy"],
    &[
        "樱花",
        "sakura",
        "cherry blossom",
        "cherry_blossom",
        "cherry blossoms",
        "cherry_blossoms",
    ],
    &["雪景", "冬装", "下雪", "snow", "winter", "snowy"],
    &["睡衣", "居家服", "pajamas", "pyjamas", "nightgown"],
    &[
        "水手服",
        "制服",
        "校服",
        "sailor",
        "uniform",
        "school uniform",
        "school_uniform",
        "serafuku",
    ],
    &[
        "温泉",
        "浴池",
        "泡澡",
        "onsen",
        "hot spring",
        "hot_spring",
        "bath",
    ],
    &["咖啡厅", "咖啡馆", "cafe", "café", "coffee shop"],
    &[
        "卧室", "房间", "室内", "bedroom", "room", "indoor", "indoors",
    ],
    &["户外", "室外", "outdoor", "outdoors"],
    &["微笑", "开心", "笑容", "smile", "happy", "smiling"],
    &["害羞", "脸红", "羞涩", "blush", "shy", "blushing"],
    &["傲娇", "生气", "pout", "tsundere", "pouting"],
    &["悲伤", "哭泣", "流泪", "sad", "crying", "tears"],
    &[
        "特写", "近景", "closeup", "portrait", "close-up", "close up",
    ],
    &["全景", "远景", "wide", "scenery", "wide shot", "wide_shot"],
    &[
        "猫耳",
        "兽耳",
        "cat ears",
        "cat_ears",
        "kemonomimi",
        "nekomimi",
    ],
    &["旗袍", "china dress", "china_dress", "qipao", "cheongsam"],
    &[
        "婚纱",
        "礼服",
        "花嫁",
        "wedding",
        "dress",
        "bride",
        "wedding dress",
        "wedding_dress",
    ],
    &[
        "黑丝",
        "丝袜",
        "过膝袜",
        "stockings",
        "thighhighs",
        "pantyhose",
    ],
    &["兔女郎", "bunny girl", "bunny_girl", "bunnysuit"],
    &["眼镜", "glasses", "eyeglasses"],
    &[
        "宁宁",
        "绫地宁宁",
        "nene",
        "ayachi",
        "ayachi nene",
        "ayachi_nene",
    ],
    &[
        "枣子",
        "夏目",
        "因幡巡",
        "natsume",
        "shiki",
        "shiki natsume",
        "shiki_natsume",
    ],
    &["森林", "树林", "forest", "woods"],
    &["图书馆", "书房", "library", "study room"],
    &["厨房", "料理", "kitchen", "cooking"],
    &["舞台", "演出", "stage", "concert"],
    &["漫画", "黑白", "manga", "monochrome", "grayscale"],
    &["逆光", "背光", "backlight", "backlighting", "backlit"],
    &[
        "柔光",
        "柔和光线",
        "soft light",
        "soft lighting",
        "soft_lighting",
    ],
    &["霓虹", "霓虹灯", "neon", "neon lights", "neon_lights"],
    &["清晨", "黎明", "日出", "dawn", "sunrise"],
    &["神社", "鸟居", "shrine", "torii"],
    &["祭典", "夏日祭", "庙会", "festival", "matsuri"],
    &["烟花", "花火", "fireworks", "hanabi"],
    &["街道", "街头", "街景", "street", "cityscape"],
    &[
        "运动服",
        "体操服",
        "gym uniform",
        "gym_uniform",
        "sportswear",
    ],
    &["双马尾", "双辫", "twintails", "twin tails", "twin_tails"],
    &["侧脸", "侧面", "profile view", "side view", "side_view"],
    &["牵手", "手牵手", "holding hands", "holding_hands"],
    &["约定", "承诺", "promise"],
    &["生日", "生辰", "birthday"],
    &["喜欢", "喜爱", "偏好", "favorite", "favourite"],
];

// 0 = clean pass-through ASCII, 1 = ASCII uppercase ('A'..='Z'),
// 2 = ASCII whitespace / control / delimiter (',' ';' '/'), 3 = non-ASCII.
const ASCII_CLASS: [u8; 256] = {
    let mut t = [3u8; 256];
    let mut b = 0usize;
    while b < 128 {
        t[b] = if b <= 32 || b == b',' as usize || b == b'/' as usize || b == b';' as usize || b == 127 {
            2
        } else if b >= b'A' as usize && b <= b'Z' as usize {
            1
        } else {
            0
        };
        b += 1;
    }
    t
};

#[inline]
fn fnv1a_bytes(bytes: &[u8]) -> u64 {
    let mut h = 0xcbf2_9ce4_8422_2325u64;
    for &b in bytes {
        h ^= b as u64;
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    h
}

#[inline]
fn fnv1a_pair(a: &[u8], b: &[u8]) -> u64 {
    let mut h = 0xcbf2_9ce4_8422_2325u64;
    for &byte in a {
        h ^= byte as u64;
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    h ^= b' ' as u64;
    h = h.wrapping_mul(0x0000_0100_0000_01b3);
    for &byte in b {
        h ^= byte as u64;
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    h
}

#[inline]
fn bytes_eq_pair(alias: &[u8], a: &[u8], b: &[u8]) -> bool {
    alias.len() == a.len() + 1 + b.len()
        && alias[a.len()] == b' '
        && &alias[..a.len()] == a
        && &alias[a.len() + 1..] == b
}

struct VocabIndex {
    aliases: Vec<&'static str>,
    slot_alias: [u16; HASH_SLOTS],
    slot_cluster: [u16; HASH_SLOTS],
    phrase_head_mask: [u64; 4],
}

impl VocabIndex {
    fn build() -> Self {
        let mut aliases = Vec::with_capacity(320);
        let mut slot_alias = [EMPTY_SLOT; HASH_SLOTS];
        let mut slot_cluster = [EMPTY_SLOT; HASH_SLOTS];
        let mut phrase_head_mask = [0u64; 4];

        for (cid, cluster) in CLUSTERS.iter().enumerate() {
            for &alias in *cluster {
                let aid = aliases.len() as u16;
                aliases.push(alias);
                let bytes = alias.as_bytes();
                let mut pos = (fnv1a_bytes(bytes) as usize) & HASH_MASK;
                while slot_alias[pos] != EMPTY_SLOT {
                    pos = (pos + 1) & HASH_MASK;
                }
                slot_alias[pos] = aid;
                slot_cluster[pos] = cid as u16;

                if let Some(sp) = bytes.iter().position(|&b| b == b' ') {
                    let fh = fnv1a_bytes(&bytes[..sp]);
                    let b1 = (fh & 255) as usize;
                    let b2 = ((fh >> 8) & 255) as usize;
                    phrase_head_mask[b1 >> 6] |= 1u64 << (b1 & 63);
                    phrase_head_mask[b2 >> 6] |= 1u64 << (b2 & 63);
                }
            }
        }

        Self {
            aliases,
            slot_alias,
            slot_cluster,
            phrase_head_mask,
        }
    }

    #[inline]
    fn maybe_phrase_head(&self, word: &[u8]) -> bool {
        let fh = fnv1a_bytes(word);
        let b1 = (fh & 255) as usize;
        let b2 = ((fh >> 8) & 255) as usize;
        (self.phrase_head_mask[b1 >> 6] & (1u64 << (b1 & 63))) != 0
            && (self.phrase_head_mask[b2 >> 6] & (1u64 << (b2 & 63))) != 0
    }

    #[inline]
    fn lookup_single(&self, word: &[u8]) -> Option<&'static [&'static str]> {
        let mut pos = (fnv1a_bytes(word) as usize) & HASH_MASK;
        loop {
            let aid = self.slot_alias[pos];
            if aid == EMPTY_SLOT {
                return None;
            }
            if self.aliases[aid as usize].as_bytes() == word {
                return Some(CLUSTERS[self.slot_cluster[pos] as usize]);
            }
            pos = (pos + 1) & HASH_MASK;
        }
    }

    #[inline]
    fn lookup_pair(&self, a: &[u8], b: &[u8]) -> Option<&'static [&'static str]> {
        if !self.maybe_phrase_head(a) {
            return None;
        }
        let mut pos = (fnv1a_pair(a, b) as usize) & HASH_MASK;
        loop {
            let aid = self.slot_alias[pos];
            if aid == EMPTY_SLOT {
                return None;
            }
            if bytes_eq_pair(self.aliases[aid as usize].as_bytes(), a, b) {
                return Some(CLUSTERS[self.slot_cluster[pos] as usize]);
            }
            pos = (pos + 1) & HASH_MASK;
        }
    }
}

static VOCAB: LazyLock<VocabIndex> = LazyLock::new(VocabIndex::build);

#[inline]
fn halfwidth(ch: char) -> char {
    match ch {
        '\u{ff01}'..='\u{ff5e}' => (ch as u32 - 0xfee0) as u8 as char,
        '\u{3000}' => ' ',
        _ => ch,
    }
}

#[inline]
fn delimiter(ch: char) -> bool {
    matches!(halfwidth(ch), ',' | '、' | ';' | '/')
}

// Byte-first normalizer with bulk ASCII slice copies.
// Returns `true` when every output byte maps 1:1 to the input byte at the same index.
fn normalize_into(raw: &str, out: &mut String) -> bool {
    let bytes = raw.as_bytes();
    let n = bytes.len();
    let mut i = 0;
    let mut space = true;
    let mut is_1to1 = true;

    while i < n {
        let b = bytes[i];
        match ASCII_CLASS[b as usize] {
            0 => {
                let start = i;
                i += 1;
                while i < n && ASCII_CLASS[bytes[i] as usize] == 0 {
                    i += 1;
                }
                out.push_str(&raw[start..i]);
                space = false;
            }
            1 => {
                out.push((b + 32) as char);
                space = false;
                i += 1;
            }
            2 => {
                if !space {
                    out.push(' ');
                    space = true;
                    if b != b' ' {
                        is_1to1 = false;
                    }
                } else {
                    is_1to1 = false;
                }
                i += 1;
            }
            _ => {
                is_1to1 = false;
                let ch = raw[i..].chars().next().unwrap();
                let step = ch.len_utf8();
                if delimiter(ch) || ch.is_whitespace() || ch.is_control() {
                    if !space {
                        out.push(' ');
                        space = true;
                    }
                } else {
                    let hw = halfwidth(ch);
                    if hw.is_ascii() {
                        out.push(hw.to_ascii_lowercase());
                    } else if ('\u{3001}'..='\u{9fff}').contains(&hw) {
                        // Common CJK/kana block has no case folding; copy raw UTF-8 directly.
                        out.push_str(&raw[i..i + step]);
                    } else {
                        for lower in hw.to_lowercase() {
                            out.push(lower);
                        }
                    }
                    space = false;
                }
                i += step;
            }
        }
    }

    if out.ends_with(' ') {
        out.pop();
        is_1to1 = false;
    }
    is_1to1
}

pub fn normalize_query(raw: &str) -> String {
    let mut text = String::with_capacity(raw.len());
    normalize_into(raw, &mut text);
    text
}

pub fn split_terms(raw: &str) -> Vec<String> {
    let normalized = normalize_query(raw);
    let mut terms = Vec::with_capacity(8);
    for term in normalized.split_whitespace() {
        if !terms.iter().any(|seen: &String| seen == term) {
            terms.push(term.to_owned());
            if terms.len() == MAX_GROUPS {
                break;
            }
        }
    }
    terms
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TermGroup {
    pub original: String,
    pub variants: Vec<String>,
}

fn push_group(groups: &mut Vec<TermGroup>, term: &str, aliases: Option<&'static [&'static str]>) {
    let variants = if let Some(aliases) = aliases {
        let mut vs = Vec::with_capacity(aliases.len().min(MAX_VARIANTS));
        vs.push(term.to_owned());
        for &alias in aliases {
            if vs.len() == MAX_VARIANTS {
                break;
            }
            if alias != term {
                vs.push(alias.to_owned());
            }
        }
        vs
    } else {
        vec![term.to_owned()]
    };
    groups.push(TermGroup {
        original: term.to_owned(),
        variants,
    });
}

pub fn expand_query(raw: &str, semantic: bool) -> Vec<TermGroup> {
    if !semantic {
        return split_terms(raw)
            .into_iter()
            .map(|original| TermGroup {
                variants: vec![original.clone()],
                original,
            })
            .collect();
    }
    let vocab = &*VOCAB;
    let mut groups: Vec<TermGroup> = Vec::with_capacity(8);
    let mut scratch = String::with_capacity(raw.len());

    // Only join adjacent words of a known phrase across whitespace. A comma
    // or slash is an explicit request for separate groups.
    for part in raw.split(delimiter) {
        if part.is_empty() {
            continue;
        }
        scratch.clear();
        normalize_into(part, &mut scratch);
        let mut rest = scratch.as_str();
        while !rest.is_empty() {
            let (first, tail) = rest.split_once(' ').unwrap_or((rest, ""));
            let next = tail.split(' ').next().unwrap_or("");
            let (term, aliases) = if !next.is_empty()
                && let Some(aliases) = vocab.lookup_pair(first.as_bytes(), next.as_bytes())
            {
                let pair = &rest[..first.len() + 1 + next.len()];
                (pair, Some(aliases))
            } else {
                (first, vocab.lookup_single(first.as_bytes()))
            };
            rest = rest[term.len()..].trim_start();
            if groups.iter().any(|g| g.original == term) {
                continue;
            }
            push_group(&mut groups, term, aliases);
            if groups.len() == MAX_GROUPS {
                return groups;
            }
        }
    }
    groups
}

pub fn all_expanded_terms(groups: &[TermGroup]) -> Vec<String> {
    let total: usize = groups.iter().map(|g| g.variants.len()).sum();
    let mut terms = Vec::with_capacity(total.min(64));
    for term in groups.iter().flat_map(|group| &group.variants) {
        if !terms.contains(term) {
            terms.push(term.clone());
        }
    }
    terms
}

#[inline]
fn is_single_char_utf8(s: &str) -> bool {
    let len = s.len();
    if len <= 1 {
        return true;
    }
    if len > 4 {
        return false;
    }
    let b0 = s.as_bytes()[0];
    let width = if b0 < 0x80 {
        1
    } else if b0 < 0xe0 {
        2
    } else if b0 < 0xf0 {
        3
    } else {
        4
    };
    width == len
}

#[inline]
fn score_group_one(
    text_lower: &str,
    title_lower: Option<&str>,
    group: &TermGroup,
) -> Option<f64> {
    let mut hits = 0_usize;
    let mut best: f64 = 0.0;
    let orig_bytes = group.original.as_bytes();
    for term in &group.variants {
        if term.is_empty() || term.len() > text_lower.len() || !text_lower.contains(term.as_str()) {
            continue;
        }
        hits += 1;
        let exact = term.as_bytes() == orig_bytes;
        let title = match title_lower {
            Some(title) if term.len() > title.len() => 0.0,
            Some(title) if term.len() == title.len() => {
                if title.as_bytes() == term.as_bytes() {
                    12.0
                } else {
                    0.0
                }
            }
            Some(title) if title.as_bytes().starts_with(term.as_bytes()) => 6.0,
            Some(title) if title.contains(term.as_str()) => 4.0,
            _ => 0.0,
        };
        let weight = if is_single_char_utf8(term) { 0.5 } else { 1.0 };
        let value = if exact {
            3.0 + title
        } else {
            1.5 + 0.8 * title
        };
        best = best.max(value * weight);
    }
    if hits == 0 {
        return None;
    }
    Some(best + (hits - 1).min(3) as f64 * 0.25)
}

pub fn score_text(
    text_lower: &str,
    title_lower: Option<&str>,
    groups: &[TermGroup],
) -> Option<f64> {
    let gcount = groups.len();
    if gcount == 0 {
        return None;
    }

    let mut score = 0.0;
    if gcount == 1 {
        return score_group_one(text_lower, title_lower, &groups[0]);
    } else if gcount <= MAX_GROUPS {
        // Probe groups with fewest variants (and longest primary term on ties) first
        // for fast rejection on non-matching rows, then accumulate in original order
        // to preserve bit-for-bit IEEE-754 addition order.
        let mut order = [0u8; MAX_GROUPS];
        for (i, slot) in order[..gcount].iter_mut().enumerate() {
            *slot = i as u8;
        }
        // Small insertion sort (gcount <= 16, typically 2..=4): zero alloc, branch-light.
        for i in 1..gcount {
            let cur = order[i];
            let cur_g = &groups[cur as usize];
            let cur_key = (cur_g.variants.len(), usize::MAX - cur_g.original.len());
            let mut j = i;
            while j > 0 {
                let prev = order[j - 1];
                let prev_g = &groups[prev as usize];
                let prev_key = (prev_g.variants.len(), usize::MAX - prev_g.original.len());
                if prev_key <= cur_key {
                    break;
                }
                order[j] = prev;
                j -= 1;
            }
            order[j] = cur;
        }
        let mut per_group = [0.0f64; MAX_GROUPS];
        for &idx in &order[..gcount] {
            let gi = idx as usize;
            per_group[gi] = score_group_one(text_lower, title_lower, &groups[gi])?;
        }
        for &val in &per_group[..gcount] {
            score += val;
        }
    } else {
        for group in groups {
            score += score_group_one(text_lower, title_lower, group)?;
        }
    }

    // Distinguish a complete multi-word title from one with the same words
    // scattered through it. Walk the borrowed title without joining per row.
    if let Some(title) = title_lower {
        let first = &groups[0].original;
        for (start, _) in title.match_indices(first) {
            let suffix = groups[1..]
                .iter()
                .try_fold(&title[start + first.len()..], |rest, g| {
                    rest.strip_prefix(' ')?.strip_prefix(&g.original)
                });
            if let Some(suffix) = suffix {
                score += match (start, suffix.is_empty()) {
                    (0, true) => 12.0,
                    (0, false) => 6.0,
                    _ => 4.0,
                };
                break;
            }
        }
    }
    Some(score)
}

// Single-pass map from byte offset in normalize_query(clean) -> char index in clean.
fn folded_hit_to_clean_char_idx(clean: &str, hit: usize) -> usize {
    let bytes = clean.as_bytes();
    let n = bytes.len();
    let mut i = 0;
    let mut clean_chars = 0;
    let mut folded_bytes = 0;
    let mut space = true;

    while i < n {
        let b = bytes[i];
        if b < 128 {
            if ASCII_CLASS[b as usize] == 2 {
                if !space {
                    folded_bytes += 1;
                    space = true;
                    if folded_bytes > hit {
                        return clean_chars;
                    }
                }
            } else {
                folded_bytes += 1;
                space = false;
                if folded_bytes > hit {
                    return clean_chars;
                }
            }
            i += 1;
            clean_chars += 1;
        } else {
            let ch = clean[i..].chars().next().unwrap();
            let step = ch.len_utf8();
            if delimiter(ch) || ch.is_whitespace() || ch.is_control() {
                if !space {
                    folded_bytes += 1;
                    space = true;
                    if folded_bytes > hit {
                        return clean_chars;
                    }
                }
            } else {
                let hw = halfwidth(ch);
                let emitted = if hw.is_ascii() {
                    1
                } else if ('\u{3001}'..='\u{9fff}').contains(&hw) {
                    step
                } else {
                    hw.to_lowercase().map(char::len_utf8).sum()
                };
                folded_bytes += emitted;
                space = false;
                if folded_bytes > hit {
                    return clean_chars;
                }
            }
            i += step;
            clean_chars += 1;
        }
    }
    0
}

pub fn extract_snippet(raw: &str, groups: &[TermGroup], max_chars: usize) -> String {
    if max_chars == 0 {
        return String::new();
    }
    let mut clean = String::with_capacity(raw.len().min(4096));
    let bytes = raw.as_bytes();
    let n = bytes.len();
    let mut i = 0;
    let mut length = 0;
    let mut space = false;

    while i < n {
        let b = bytes[i];
        if b < 128 {
            if b <= 32 || b == 127 {
                space = !clean.is_empty();
                i += 1;
            } else {
                if space {
                    clean.push(' ');
                    length += 1;
                    space = false;
                }
                let start = i;
                i += 1;
                while i < n && bytes[i] > 32 && bytes[i] < 127 {
                    i += 1;
                }
                clean.push_str(&raw[start..i]);
                length += i - start;
            }
        } else {
            let ch = raw[i..].chars().next().unwrap();
            let step = ch.len_utf8();
            if ch.is_whitespace() || ch.is_control() {
                space = !clean.is_empty();
            } else {
                if space {
                    clean.push(' ');
                    length += 1;
                    space = false;
                }
                clean.push_str(&raw[i..i + step]);
                length += 1;
            }
            i += step;
        }
    }

    if length <= max_chars {
        return clean;
    }

    let start = if groups.is_empty() {
        0
    } else {
        let mut lower = String::with_capacity(clean.len());
        let is_1to1 = normalize_into(&clean, &mut lower);

        // Shrinking-window SIMD search across all variants, preserving first-hit tie-break.
        let mut best: Option<(usize, &str)> = None;
        'outer: for group in groups {
            for term in &group.variants {
                let hay = match best {
                    Some((0, _)) => break 'outer,
                    Some((best_off, _)) => {
                        let mut end = (best_off - 1 + term.len()).min(lower.len());
                        while end < lower.len() && !lower.is_char_boundary(end) {
                            end += 1;
                        }
                        &lower[..end]
                    }
                    None => lower.as_str(),
                };
                if let Some(off) = hay.find(term.as_str())
                    && best.is_none_or(|(best_off, _)| off < best_off)
                {
                    best = Some((off, term.as_str()));
                    if off == 0 {
                        break 'outer;
                    }
                }
            }
        }

        match best {
            None | Some((0, _)) => 0,
            Some((hit, term)) => {
                let hit_char = if is_1to1 {
                    hit
                } else {
                    folded_hit_to_clean_char_idx(&clean, hit)
                };
                let before = (max_chars / 3).min(max_chars.saturating_sub(term.chars().count()));
                hit_char.saturating_sub(before).min(length - max_chars)
            }
        }
    };

    // Slice exact char range [start .. start + max_chars] in one pass without intermediate String.
    let mut chars = clean.char_indices();
    let b_start = if start == 0 {
        0
    } else {
        chars.nth(start).map_or(clean.len(), |(idx, _)| idx)
    };
    let b_end = if start == 0 {
        chars
            .nth(max_chars)
            .map_or(clean.len(), |(idx, _)| idx)
    } else {
        chars
            .nth(max_chars - 1)
            .map_or(clean.len(), |(idx, _)| idx)
    };
    clean[b_start..b_end].trim().to_owned()
}
