//! Prompt text shared by catalog recipes and cast composition.
use super::super::Value;
use regex::Regex;
use std::{collections::HashSet, sync::LazyLock};

pub(super) static RE_LORA: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)<lora:[^>]*>").unwrap());
pub(super) static RE_PRIVATE_CTRL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\b(?:nene|natsume)_[a-z0-9_]+\b").unwrap());
static RE_PROSE_ONLY_CHAR: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\bis the only (?:prominent |visible )?(?:character|subject|person|figure),?\s*").unwrap()
});
static RE_PROSE_ONLY_FRAME: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i),?\s+the only (?:prominent |visible )?(?:character|subject|person|figure) in the (?:image|frame|shot)\b,?")
        .unwrap()
});
static RE_PROSE_NO_OTHER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(?:there (?:is|are) )?(?:no (?:other|second)|without (?:another|a second)) (?:person|people|subject|character|figure)s?(?: (?:is |are )?(?:visible|present|in (?:the )?(?:frame|shot)))?\b")
        .unwrap()
});
static RE_PROSE_SOLO: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(?:solo(?:[ _]focus)?|single[ _](?:subject|character|person|figure)|\d+[ _]?(?:girls?|boys?)|(?:alone|by (?:her|him|them)self) in (?:the )?(?:frame|shot))\b")
        .unwrap()
});
static RE_PROSE_ZH_SOLO: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?:画面中|镜头里)?(?:只有|仅有)?(?:单人构图|单人入镜|单人镜头)").unwrap());
static RE_DARK_SKIN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\b(?:dark|tan|tanned|brown|black|olive|bronze|colored|blue|green|purple|red|gray|grey|orange|yellow|pink)\s+skin(?:ned)?\b|^(?:tan|tanned|dark skinned (?:female|male))$")
        .unwrap()
});

// Catalog recipes discard an unterminated lowercase LoRA marker through end of input.
static CATALOG_LORA: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"<lora:[^>]*(?:>|\z)").unwrap());

#[derive(Clone, Copy)]
pub(in super::super) enum Prose {
    Catalog,
    Cast,
}

pub(in super::super) fn nonempty(text: &str) -> Option<&str> {
    let text = text.trim();
    (!text.is_empty()).then_some(text)
}

pub(in super::super) fn strings(value: &Value) -> impl Iterator<Item = &str> {
    value.as_array().into_iter().flatten().filter_map(Value::as_str)
}

fn collapse_whitespace(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

impl Prose {
    pub(super) fn strip_controls(self, value: &str) -> String {
        let text = match self {
            Self::Catalog => CATALOG_LORA.replace_all(value, ""),
            Self::Cast => RE_LORA.replace_all(value, ""),
        };
        let text = match self {
            Self::Catalog => std::borrow::Cow::Borrowed(text.as_ref()),
            Self::Cast => RE_PRIVATE_CTRL.replace_all(&text, ""),
        };
        text.replace("BREAK", ", ")
    }

    pub(in super::super) fn clean(self, value: &str) -> String {
        let text = self.strip_controls(value);
        if let Self::Catalog = self {
            return collapse_whitespace(&text);
        }
        let text = RE_PROSE_ONLY_CHAR.replace_all(&text, "is ");
        let text = RE_PROSE_ONLY_FRAME.replace_all(&text, ",");
        let text = RE_PROSE_NO_OTHER.replace_all(&text, "");
        let text = RE_PROSE_SOLO.replace_all(&text, "");
        let text = RE_PROSE_ZH_SOLO.replace_all(&text, "");
        collapse_punctuation(&text)
    }

    pub(in super::super) fn ensure_sentence(self, text: &str) -> String {
        let endings: &[char] = match self {
            Self::Catalog => &['.', '!', '?'],
            Self::Cast => &['.', '!', '?', '。', '！', '？'],
        };
        finish_sentence(text, endings)
    }

    pub(in super::super) fn join_sentences(self, parts: impl IntoIterator<Item = impl AsRef<str>>) -> String {
        parts
            .into_iter()
            .map(|part| self.ensure_sentence(&self.clean(part.as_ref())))
            .filter(|part| !part.is_empty())
            .collect::<Vec<_>>()
            .join(" ")
    }

    pub(in super::super) fn identity_without_outfit(self, prose: &str) -> String {
        let cleaned = self.clean(prose);
        let lower = cleaned.to_ascii_lowercase();
        for marker in [", wearing ", ", dressed in "] {
            if let Some(index) = lower.rfind(marker) {
                let prefix = cleaned[..index].trim_end_matches(|c: char| c.is_whitespace() || c == ',');
                if !prefix.is_empty() {
                    return match self {
                        Self::Catalog => finish_sentence(prefix, &['.']),
                        Self::Cast => self.ensure_sentence(prefix),
                    };
                }
            }
        }
        cleaned
    }

    pub(in super::super) fn outfit_caption<'a>(
        self,
        prose: Option<&str>,
        tokens: impl IntoIterator<Item = &'a str>,
    ) -> String {
        if let Some(prose) = prose.and_then(nonempty) {
            return match self {
                Self::Catalog => prose.to_owned(),
                Self::Cast => format_custom_outfit_caption(&self.clean(prose)),
            };
        }
        let ending = match self {
            Self::Catalog => "",
            Self::Cast => ".",
        };
        wearing(&self.humanize_tokens(tokens), "Wearing ", ending)
    }

    pub(in super::super) fn humanize_tokens<'a>(self, tokens: impl IntoIterator<Item = &'a str>) -> String {
        tokens
            .into_iter()
            .filter_map(|token| {
                let words = match self {
                    Self::Cast => return Some(token.replace('_', " ")),
                    Self::Catalog => self.clean(token).replace('_', " "),
                };
                let words = nonempty(&words)?;
                if words.starts_with("nene ")
                    || words.starts_with("natsume ")
                    || ["1girl", "1boy", "solo"].iter().any(|tag| words.eq_ignore_ascii_case(tag))
                {
                    None
                } else {
                    Some(words.to_owned())
                }
            })
            .collect::<Vec<_>>()
            .join(", ")
    }
}

pub(super) fn format_custom_outfit_caption(prompt: &str) -> String {
    let trimmed = prompt.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let lower = trimmed.to_ascii_lowercase();
    let already_clause = [
        "wearing ",
        "dressed ",
        "clad ",
        "in a ",
        "in an ",
        "in her ",
        "in his ",
        "in their ",
        "nude",
        "naked",
        "topless",
        "bottomless",
        "unclothed",
        "bare",
        "without ",
        "no clothes",
    ]
    .iter()
    .any(|prefix| lower.starts_with(prefix))
        || !trimmed.is_ascii();
    if already_clause {
        Prose::Cast.ensure_sentence(trimmed)
    } else {
        format!("Wearing {}.", trimmed.trim_end_matches('.'))
    }
}

fn finish_sentence(text: &str, endings: &[char]) -> String {
    let text = text.trim();
    if text.is_empty() || text.ends_with(endings) { text.to_owned() } else { format!("{text}.") }
}

pub(in super::super) fn wearing(description: &str, prefix: &str, suffix: &str) -> String {
    if description.is_empty() { String::new() } else { format!("{prefix}{description}{suffix}") }
}

pub(super) fn normalize_key(token: &str) -> String {
    collapse_whitespace(
        &token
            .trim()
            .trim_start_matches(['(', '['])
            .trim_end_matches([')', ']'])
            .to_ascii_lowercase()
            .replace(['_', '-'], " "),
    )
}

pub(super) fn split_tokens(text: &str) -> Vec<String> {
    text.split("BREAK")
        .flat_map(|part| part.split([',', ';', '\n', '\r']))
        .filter_map(nonempty)
        .map(str::to_owned)
        .collect()
}

pub(super) fn unique_tags(tokens: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut seen = HashSet::new();
    tokens
        .into_iter()
        .filter(|token| {
            let key = normalize_key(token);
            !key.is_empty() && seen.insert(key)
        })
        .collect()
}

pub(super) fn conflicts_with_fair_skin(token: &str) -> bool {
    let key = normalize_key(token);
    !key.is_empty() && RE_DARK_SKIN.is_match(&key)
}

pub(super) fn collapse_punctuation(text: &str) -> String {
    let mut out = collapse_whitespace(text);
    for (from, to) in [
        (" ,", ","),
        (" .", "."),
        (" !", "!"),
        (" ?", "?"),
        (" ;", ";"),
        (",,", ","),
        (", ,", ","),
        (",.", "."),
        (",!", "!"),
        (",?", "?"),
    ] {
        while out.contains(from) {
            out = out.replace(from, to);
        }
    }
    out.trim_matches(|c: char| c.is_whitespace() || matches!(c, ',' | ';')).to_owned()
}
