//! Small, local vocabulary shared by catalog, gallery and chat searches.

const MAX_GROUPS: usize = 16;
const MAX_VARIANTS: usize = 8;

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

fn halfwidth(ch: char) -> char {
    match ch {
        '\u{ff01}'..='\u{ff5e}' => (ch as u32 - 0xfee0) as u8 as char,
        '\u{3000}' => ' ',
        _ => ch,
    }
}

fn delimiter(ch: char) -> bool {
    matches!(halfwidth(ch), ',' | '、' | ';' | '/')
}

// Carry source offsets through width and case folding (e.g. İ expands to two
// characters). A snippet can then use the same match and keep the original text.
fn folded(raw: &str) -> impl Iterator<Item = (usize, char)> + '_ {
    let mut space = true;
    raw.char_indices()
        .flat_map(|(offset, ch)| {
            let ch = if delimiter(ch) || ch.is_whitespace() || ch.is_control() {
                ' '
            } else {
                halfwidth(ch)
            };
            ch.to_lowercase().map(move |lower| (offset, lower))
        })
        .filter(move |&(_, ch)| {
            let repeated = space && ch == ' ';
            space = ch == ' ';
            !repeated
        })
}

pub fn normalize_query(raw: &str) -> String {
    let mut text: String = folded(raw).map(|(_, ch)| ch).collect();
    if text.ends_with(' ') {
        text.pop();
    }
    text
}

pub fn split_terms(raw: &str) -> Vec<String> {
    let mut terms = Vec::new();
    for term in normalize_query(raw).split_whitespace() {
        if !terms.iter().any(|seen| seen == term) {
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

fn cluster(term: &str) -> Option<&'static [&'static str]> {
    CLUSTERS
        .iter()
        .copied()
        .find(|aliases| aliases.contains(&term))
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
    let mut groups = Vec::new();
    // Only join adjacent words of a known phrase across whitespace. A comma
    // or slash is an explicit request for separate groups.
    for part in raw.split(delimiter) {
        let normalized = normalize_query(part);
        let mut rest = normalized.as_str();
        while !rest.is_empty() {
            let (first, tail) = rest.split_once(' ').unwrap_or((rest, ""));
            let next = tail.split(' ').next().unwrap_or("");
            let pair = &rest[..first.len() + usize::from(!next.is_empty()) + next.len()];
            let (term, aliases) = if pair != first
                && let Some(aliases) = cluster(pair)
            {
                (pair, Some(aliases))
            } else {
                (first, cluster(first))
            };
            rest = rest[term.len()..].trim_start();
            if groups.iter().any(|g: &TermGroup| g.original == term) {
                continue;
            }
            let variants = std::iter::once(term)
                .chain(
                    aliases
                        .into_iter()
                        .flatten()
                        .copied()
                        .filter(|&alias| alias != term),
                )
                .take(MAX_VARIANTS)
                .map(str::to_owned)
                .collect();
            groups.push(TermGroup {
                original: term.to_owned(),
                variants,
            });
            if groups.len() == MAX_GROUPS {
                return groups;
            }
        }
    }
    groups
}

pub fn all_expanded_terms(groups: &[TermGroup]) -> Vec<String> {
    let mut terms = Vec::new();
    for term in groups.iter().flat_map(|group| &group.variants) {
        if !terms.contains(term) {
            terms.push(term.clone());
        }
    }
    terms
}

pub fn score_text(
    text_lower: &str,
    title_lower: Option<&str>,
    groups: &[TermGroup],
) -> Option<f64> {
    if groups.is_empty() {
        return None;
    }
    let mut score = 0.0;
    for group in groups {
        let mut hits = 0_usize;
        let mut best: f64 = 0.0;
        for term in &group.variants {
            if term.is_empty() || !text_lower.contains(term) {
                continue;
            }
            hits += 1;
            let exact = term == &group.original;
            let title = match title_lower {
                Some(title) if title == term => 12.0,
                Some(title) if title.starts_with(term) => 6.0,
                Some(title) if title.contains(term) => 4.0,
                _ => 0.0,
            };
            let weight = if term.chars().nth(1).is_none() {
                0.5
            } else {
                1.0
            };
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
        score += best + (hits - 1).min(3) as f64 * 0.25;
    }
    // Distinguish a complete multi-word title from one with the same words
    // scattered through it. Walk the borrowed title without joining per row.
    if groups.len() > 1
        && let Some(title) = title_lower
    {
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

pub fn extract_snippet(raw: &str, groups: &[TermGroup], max_chars: usize) -> String {
    if max_chars == 0 {
        return String::new();
    }
    let mut clean = String::with_capacity(raw.len().min(4096));
    let mut length = 0;
    let mut space = false;
    for ch in raw.chars() {
        if ch.is_whitespace() || ch.is_control() {
            space = !clean.is_empty();
        } else {
            if space {
                clean.push(' ');
                length += 1;
                space = false;
            }
            clean.push(ch);
            length += 1;
        }
    }
    if length <= max_chars {
        return clean;
    }
    let lower = normalize_query(&clean);
    let hit = groups
        .iter()
        .flat_map(|g| &g.variants)
        .filter_map(|term| lower.find(term).map(|offset| (offset, term)))
        .min_by_key(|(offset, _)| *offset);
    let start = hit.map_or(0, |(hit, term)| {
        let mut bytes = 0;
        let source = folded(&clean)
            .find_map(|(offset, ch)| {
                bytes += ch.len_utf8();
                (bytes > hit).then_some(offset)
            })
            .unwrap_or(0);
        let before = (max_chars / 3).min(max_chars.saturating_sub(term.chars().count()));
        clean[..source]
            .chars()
            .count()
            .saturating_sub(before)
            .min(length - max_chars)
    });
    let snippet: String = clean.chars().skip(start).take(max_chars).collect();
    snippet.trim().to_owned()
}
