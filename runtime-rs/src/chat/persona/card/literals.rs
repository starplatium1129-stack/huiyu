//! A bounded hot cache of multi-pattern automatons. The caller still owns
//! recursion, entry ordering, secondary predicates, regex, and token budgets.
use super::{LoreEntry, parse_slash_regex};
use aho_corasick::AhoCorasick;
use std::{
    collections::{BTreeSet, HashMap},
    num::NonZeroUsize,
    sync::{Arc, LazyLock, Mutex},
};

#[derive(Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
struct Literal {
    sensitive: bool,
    text: String,
}

fn literal(entry: &LoreEntry, key: &str) -> Option<Literal> {
    let key = key.trim();
    if entry.use_regex || key.is_empty() || key.len() > 256 || parse_slash_regex(key).1.is_some() {
        return None;
    }
    Some(Literal {
        sensitive: entry.case_sensitive,
        text: if entry.case_sensitive {
            key.into()
        } else {
            key.to_lowercase()
        },
    })
}

struct Machine {
    matcher: AhoCorasick,
    ids: Vec<usize>,
}
struct Index {
    ids: HashMap<Literal, usize>,
    sensitive: Option<Machine>,
    folded: Option<Machine>,
}

const MAX_PATTERNS: usize = 1024;
const MAX_PATTERN_BYTES: usize = 64 * 1024;
static CACHE: LazyLock<Mutex<lru::LruCache<Vec<Literal>, Arc<Index>>>> =
    LazyLock::new(|| Mutex::new(lru::LruCache::new(NonZeroUsize::new(4).unwrap())));

fn machine(keys: &[Literal], sensitive: bool) -> Option<Machine> {
    let rows: Vec<_> = keys
        .iter()
        .enumerate()
        .filter(|(_, key)| key.sensitive == sensitive)
        .collect();
    if rows.is_empty() {
        return None;
    }
    let matcher = AhoCorasick::builder()
        .build(rows.iter().map(|(_, key)| &key.text))
        .ok()?;
    Some(Machine {
        matcher,
        ids: rows.iter().map(|(id, _)| *id).collect(),
    })
}

pub(super) fn compile(entries: &[&LoreEntry]) -> Option<impl Fn(&str, &str) -> Hits> {
    let mut keys = BTreeSet::new();
    let mut bytes = 0usize;
    for entry in entries.iter().filter(|entry| !entry.constant) {
        for key in entry.keys.iter().chain(entry.secondary_keys.iter()) {
            if let Some(key) = literal(entry, key)
                && !keys.contains(&key)
            {
                bytes += key.text.len();
                keys.insert(key);
                if bytes > MAX_PATTERN_BYTES || keys.len() > MAX_PATTERNS {
                    return None;
                }
            }
        }
    }
    if keys.len() < 24 {
        return None;
    }
    let keys: Vec<_> = keys.into_iter().collect();
    let cached = CACHE
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .get(&keys)
        .cloned();
    let index = if let Some(index) = cached {
        index
    } else {
        let sensitive = machine(&keys, true);
        let folded = machine(&keys, false);
        if (sensitive.is_none() && keys.iter().any(|k| k.sensitive))
            || (folded.is_none() && keys.iter().any(|k| !k.sensitive))
        {
            return None;
        }
        let ids = keys
            .iter()
            .cloned()
            .enumerate()
            .map(|(id, key)| (key, id))
            .collect();
        let index = Arc::new(Index {
            ids,
            sensitive,
            folded,
        });
        CACHE
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .put(keys, index.clone());
        index
    };
    Some(move |haystack: &str, folded: &str| {
        let mut flags = vec![0; index.ids.len()];
        if let Some(machine) = &index.sensitive {
            scan(machine, haystack, &mut flags);
        }
        if let Some(machine) = &index.folded {
            scan(machine, folded, &mut flags);
        }
        Hits {
            index: index.clone(),
            flags,
        }
    })
}

fn word(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}
fn scan(machine: &Machine, haystack: &str, out: &mut [u8]) {
    let bytes = haystack.as_bytes();
    let mut complete = 0;
    for hit in machine.matcher.find_overlapping_iter(haystack) {
        let flag = &mut out[machine.ids[hit.pattern().as_usize()]];
        if *flag == 3 {
            continue;
        }
        let boundary = (hit.start() == 0 || !word(bytes[hit.start() - 1]))
            && (hit.end() == bytes.len() || !word(bytes[hit.end()]));
        if boundary {
            *flag = 3;
            complete += 1;
        } else {
            *flag |= 1;
        }
        if complete == machine.ids.len() {
            break;
        }
    }
}

pub(super) struct Hits {
    index: Arc<Index>,
    flags: Vec<u8>,
}
impl Hits {
    pub(super) fn matches(&self, entry: &LoreEntry, key: &str) -> Option<bool> {
        let key = literal(entry, key)?;
        let need = if entry.whole_words && key.text.is_ascii() {
            2
        } else {
            1
        };
        self.index
            .ids
            .get(&key)
            .map(|&id| self.flags[id] & need != 0)
    }
}
