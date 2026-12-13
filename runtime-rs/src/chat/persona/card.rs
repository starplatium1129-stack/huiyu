mod literals;

use super::{HISTORY_LIMIT, length};
pub(in crate::chat) use huiyu_catalog::card::CardData;
use huiyu_catalog::card::{LoreEntry, Lorebook};
use regex::{Regex, RegexBuilder};
use serde::Deserialize;
use serde_json::Value;
use std::collections::HashSet;
use std::num::NonZeroUsize;
use std::sync::{Arc, LazyLock, Mutex, OnceLock};

#[derive(Deserialize)]
struct CharacterCard {
    data: CardData,
}

#[derive(Default, Deserialize)]
#[serde(default)]
pub(in crate::chat) struct ExternalLorebook {
    pub entries: Vec<LoreEntry>,
    pub budget: Option<usize>,
    pub recursive: Option<bool>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(in crate::chat) enum LorePosition {
    BeforeChar,
    AfterChar,
    AtDepth(usize),
}

pub(in crate::chat) struct LoreMatch {
    pub title: String,
    pub content: String,
    pub position: LorePosition,
}

fn is_enabled(entry: &LoreEntry) -> bool {
    entry.enabled != Some(false) && entry.disable != Some(true)
}

fn parsed_position(entry: &LoreEntry) -> LorePosition {
    let depth = entry.depth.unwrap_or(4).min(16);
    match &entry.position {
        Value::String(raw) => match raw.trim() {
            "before_char" | "0" => LorePosition::BeforeChar,
            "at_depth" | "4" => LorePosition::AtDepth(depth),
            _ => LorePosition::AfterChar,
        },
        Value::Number(num) => match num.as_i64() {
            Some(0) => LorePosition::BeforeChar,
            Some(4) => LorePosition::AtDepth(depth),
            _ => LorePosition::AfterChar,
        },
        _ => LorePosition::AfterChar,
    }
}

fn title(entry: &LoreEntry) -> String {
    let comment = entry.comment.trim();
    if !comment.is_empty() {
        return comment.chars().take(48).collect();
    }
    if let Some(first_key) = entry.keys.iter().find(|k| !k.trim().is_empty()) {
        return first_key.trim().chars().take(32).collect();
    }
    if entry.constant {
        return "常驻设定".into();
    }
    "世界书条目".into()
}

fn parse_slash_regex(key: &str) -> (&str, Option<bool>) {
    if let Some(rest) = key.strip_prefix('/')
        && let Some(end) = rest.rfind('/')
    {
        let body = &rest[..end];
        let flags = &rest[end + 1..];
        if !body.is_empty() && flags.chars().all(|c| matches!(c, 'i' | 'm' | 's' | 'u' | 'g')) {
            return (body, Some(flags.contains('i')));
        }
    }
    (key, None)
}

fn contains_whole_word(haystack: &str, needle: &str) -> bool {
    if needle.is_empty() {
        return false;
    }
    // Whole-word boundary check only applies cleanly to ASCII tokens; CJK falls back to substring.
    if !needle.is_ascii() {
        return haystack.contains(needle);
    }
    let bytes = haystack.as_bytes();
    let mut start = 0usize;
    while let Some(offset) = haystack[start..].find(needle) {
        let pos = start + offset;
        let before_ok = pos == 0 || !bytes[pos - 1].is_ascii_alphanumeric() && bytes[pos - 1] != b'_';
        let after_idx = pos + needle.len();
        let after_ok = after_idx >= bytes.len()
            || (!bytes[after_idx].is_ascii_alphanumeric() && bytes[after_idx] != b'_');
        if before_ok && after_ok {
            return true;
        }
        start = pos + 1;
    }
    false
}

fn regex_matches(haystack: &str, pattern: &str, case_insensitive: bool) -> bool {
    // Room for one rule per external entry. Share compiled patterns only, not
    // scan text or matches. Each effective case compiles outside the LRU lock.
    type Rule = Arc<[OnceLock<Option<Regex>>; 2]>;
    static CACHE: LazyLock<Mutex<lru::LruCache<String, Rule>>> =
        LazyLock::new(|| Mutex::new(lru::LruCache::new(NonZeroUsize::new(200).unwrap())));
    let rule = CACHE
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .get_or_insert_ref(pattern, Arc::default)
        .clone();
    rule[usize::from(case_insensitive)]
        .get_or_init(|| {
            RegexBuilder::new(pattern)
                .case_insensitive(case_insensitive)
                .size_limit(64 * 1024)
                .dfa_size_limit(64 * 1024)
                .build()
                .ok()
        })
        .as_ref()
        .is_some_and(|re| re.is_match(haystack))
}

fn key_matches(haystack: &str, folded: &str, key: &str, entry: &LoreEntry) -> bool {
    let key = key.trim();
    if key.is_empty() || key.len() > 256 {
        return false;
    }
    let (slash_body, slash_ci) = if entry.use_regex || (key.starts_with('/') && key.matches('/').count() >= 2) {
        parse_slash_regex(key)
    } else {
        (key, None)
    };
    if entry.use_regex || slash_ci.is_some() {
        let case_insensitive = slash_ci.unwrap_or(!entry.case_sensitive);
        return regex_matches(haystack, slash_body, case_insensitive);
    }
    if entry.case_sensitive {
        if entry.whole_words {
            contains_whole_word(haystack, key)
        } else {
            haystack.contains(key)
        }
    } else {
        let key_folded = key.to_lowercase();
        if entry.whole_words {
            contains_whole_word(folded, &key_folded)
        } else {
            folded.contains(&key_folded)
        }
    }
}

fn entry_matches(entry: &LoreEntry, haystack: &str, folded: &str, hits: Option<&literals::Hits>) -> bool {
    if entry.constant {
        return true;
    }
    let matches = |key: &str| hits.and_then(|hits| hits.matches(entry,key))
        .unwrap_or_else(||key_matches(haystack,folded,key,entry));
    let primary = entry
        .keys
        .iter()
        .any(|key| matches(key));
    if !primary {
        return false;
    }
    if entry.selective && !entry.secondary_keys.is_empty() {
        return entry
            .secondary_keys
            .iter()
            .any(|key| matches(key));
    }
    true
}

pub(in crate::chat) fn match_lore(
    card_book: Option<&Lorebook>,
    external: Option<&ExternalLorebook>,
    body: &Value,
) -> Vec<LoreMatch> {
    let mut pool: Vec<_> = card_book
        .into_iter()
        .flat_map(|book| &book.entries)
        .chain(external.into_iter().flat_map(|book| &book.entries))
        .filter(|entry| is_enabled(entry) && !entry.content.trim().is_empty())
        .collect();
    if pool.is_empty() {
        return Vec::new();
    }
    pool.sort_by_key(|entry| entry.insertion_order);

    let scan_depth = card_book
        .and_then(|b| b.scan_depth)
        .unwrap_or(6)
        .clamp(1, 40)
        .min(HISTORY_LIMIT.max(12));
    let base_text = body["messages"]
        .as_array()
        .into_iter()
        .flatten()
        .rev()
        .filter(|m| {
            matches!(m["role"].as_str(), Some("user" | "assistant")) && m.get("tool_calls").is_none()
        })
        .take(scan_depth)
        .flat_map(|m| {
            let content = &m["content"];
            content.as_str().into_iter().chain(
                content
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|p| p["type"] == "text")
                    .filter_map(|p| p["text"].as_str()),
            )
        })
        .map(|s| s.char_indices().nth(1200).map_or(s, |(i, _)| &s[..i]))
        .collect::<Vec<_>>()
        .join("\n");

    let recursive = external
        .and_then(|e| e.recursive)
        .or_else(|| card_book.and_then(|b| b.recursive_scanning))
        .unwrap_or(false);
    let mut remaining = external
        .and_then(|e| e.budget)
        .or_else(|| card_book.and_then(|b| b.token_budget))
        .unwrap_or(4000)
        .clamp(500, 16000);

    let needs_folded = pool
        .iter()
        .any(|entry| !entry.constant && !entry.case_sensitive && !entry.use_regex);
    let matcher = literals::compile(&pool);
    let max_rounds = if recursive { 3 } else { 1 };
    let mut scan_text = base_text;
    let mut selected_indices: Vec<usize> = Vec::new();
    let mut seen: HashSet<usize> = HashSet::new();
    let mut seen_titles = HashSet::new();
    let mut seen_text = HashSet::new();

    for _round in 0..max_rounds {
        let folded = if needs_folded {
            scan_text.to_lowercase()
        } else {
            String::new()
        };
        let hits = matcher.as_ref().map(|scan| scan(&scan_text,&folded));
        let mut newly_added = String::new();
        for (idx, entry) in pool.iter().enumerate() {
            if seen.contains(&idx) {
                continue;
            }
            if entry_matches(entry, &scan_text, &folded, hits.as_ref()) {
                let content = entry.content.trim();
                let explicit_title = entry.comment.trim().to_lowercase();
                if seen_text.contains(content)
                    || (!explicit_title.is_empty() && seen_titles.contains(&explicit_title))
                {
                    continue;
                }
                let size = length(content);
                if size <= remaining {
                    remaining -= size;
                    seen.insert(idx);
                    seen_text.insert(content);
                    if !explicit_title.is_empty() {
                        seen_titles.insert(explicit_title);
                    }
                    selected_indices.push(idx);
                    if recursive {
                        newly_added.push('\n');
                        newly_added.push_str(entry.content.trim());
                    }
                }
            }
        }
        if newly_added.is_empty() {
            break;
        }
        scan_text.push_str(&newly_added);
    }

    selected_indices.sort_unstable_by_key(|&idx| (pool[idx].insertion_order, idx));
    selected_indices
        .into_iter()
        .map(|idx| {
            let entry = pool[idx];
            LoreMatch {
                title: title(entry),
                content: entry.content.trim().to_owned(),
                position: parsed_position(entry),
            }
        })
        .collect()
}

static NENE: LazyLock<CharacterCard> =
    LazyLock::new(|| serde_json::from_str(include_str!("../cards/nene.json")).expect("Nene card"));
static NATSUME: LazyLock<CharacterCard> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../cards/natsume.json")).expect("Natsume card")
});

pub(super) fn builtin(character: &str) -> Option<&'static CardData> {
    match character {
        "nene" => Some(&NENE.data),
        "natsume" => Some(&NATSUME.data),
        _ => None,
    }
}

#[cfg(test)]
mod anti_repetition_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn implicit_scan_depth_four_and_matching_lore_deduplication() {
        let entries = json!([
            {"keys":["old"],"comment":"past","content":"old cue"},
            {"keys":["forest"],"comment":"Place","content":"new cue","insertion_order":1},
            {"keys":["forest"],"comment":"place","content":"same title","insertion_order":2},
            {"keys":["forest"],"comment":"Different","content":"new cue","insertion_order":3}
        ]);
        let ctx = json!({"messages":[
            {"role":"user","content":"old"}, {"role":"assistant","content":"one"},
            {"role":"user","content":"two"}, {"role":"assistant","content":"three"},
            {"role":"user","content":"four"}, {"role":"assistant","content":"five"},
            {"role":"user","content":"forest"}
        ]});
        let default_book: Lorebook = serde_json::from_value(json!({"entries":entries})).unwrap();
        let selected = match_lore(Some(&default_book), None, &ctx);
        assert_eq!(selected.iter().map(|l|l.content.as_str()).collect::<Vec<_>>(), ["new cue"]);
        let wide: Lorebook = serde_json::from_value(json!({"scan_depth": 7, "entries":entries})).unwrap();
        assert!(match_lore(Some(&wide), None, &ctx).iter().any(|l| l.content == "old cue"));
    }
}

#[cfg(test)]
mod multi_pattern_tests {
    use super::*;
    use std::time::{Duration, Instant};

    fn fixture() -> Vec<LoreEntry> {
        let mut entries = (0..200).map(|index| {
            serde_json::from_value(serde_json::json!({"keys":[format!("KEY{index:03}")],"content":"entry","case_sensitive":false})).unwrap()
        }).collect::<Vec<_>>();
        entries.extend([
            serde_json::from_value(serde_json::json!({"keys":["cat"],"whole_words":true,"content":"word"})).unwrap(),
            serde_json::from_value(serde_json::json!({"keys":["/KEY19[0-9]/i"],"content":"regex"})).unwrap(),
            serde_json::from_value(serde_json::json!({"keys":["片段"],"content":"unicode"})).unwrap(),
            serde_json::from_value(serde_json::json!({"keys":["KEY030"],"secondary_keys":["not-present"],"selective":true,"content":"conditional"})).unwrap(),
        ]);
        entries
    }

    #[test]
    fn cached_matcher_preserves_literal_overlap_regex_case_and_whole_words() {
        let entries = fixture();
        let entries = entries.iter().collect::<Vec<_>>();
        let matcher = literals::compile(&entries).unwrap();
        for text in ["xcat CAT catch cat_", "Key000 key099 KEY199 片段", "key030 not-present", "cat cat-cat"] {
            let folded = text.to_lowercase();
            let matches = matcher(text, &folded);
            for entry in &entries {
                assert_eq!(entry_matches(entry,text,&folded,None),entry_matches(entry,text,&folded,Some(&matches)), "{text} {:?}",entry.keys);
            }
        }
    }

    #[test]
    #[ignore = "run explicitly for a local timing comparison"]
    fn lorebook_microbenchmark() {
        let entries = fixture();
        let entries = entries.iter().collect::<Vec<_>>();
        let text = " The old stage was quiet and empty. ".repeat(280) + "key199 key030";
        let folded = text.to_lowercase();
        let run = |kind: bool| {
            let mut elapsed = Duration::ZERO;
            let mut expected = 0;
            for _ in 0..400 {
                let started = Instant::now();
                let scan = kind.then(||literals::compile(&entries).unwrap());
                let hits = scan.as_ref().map(|scan|scan(&text,&folded));
                expected += entries.iter().filter(|entry|entry_matches(entry,&text,&folded,hits.as_ref())).count();
                elapsed += started.elapsed();
            }
            (elapsed,expected)
        };
        let _ = literals::compile(&entries).unwrap();
        let old = run(false);
        let new = run(true);
        assert_eq!(old.1,new.1);
        eprintln!("lorebook 10 KiB / 204 entries / 400 scans: legacy {:?}, cached Aho-Corasick {:?}",old.0,new.0);
    }
}
