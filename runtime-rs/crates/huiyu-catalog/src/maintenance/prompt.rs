macro_rules! re {
    ($pattern:literal) => {{
        static VALUE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
            regex::Regex::new(&$pattern.replace(r"\s", $crate::maintenance::prompt::JS_SPACE))
                .unwrap()
        });
        &*VALUE
    }};
}
pub(super) use policy::rating;
use serde_json::Value;
use std::sync::LazyLock;

// Rating vocabulary shared with scripts/lib/prompt-policy.ts.
pub(super) static CONSTANTS: LazyLock<Value> =
    LazyLock::new(|| serde_json::from_str(include_str!("prompt/constants.json")).unwrap());
pub(super) const JS_SPACE: &str = r"[\t\n\x0b\x0c\r \u{00a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]";
pub(super) fn strings(value: &Value) -> Vec<String> {
    value
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default()
}
pub(super) fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(value) => value.as_f64() != Some(0.0),
        Value::String(value) => !value.is_empty(),
        _ => true,
    }
}
pub(super) fn text(value: &Value) -> String {
    if !truthy(value) {
        return String::new();
    }
    match value {
        Value::String(value) => value.clone(),
        Value::Object(_) => "[object Object]".into(),
        Value::Array(items) => items
            .iter()
            .map(|item| match item {
                Value::Null => String::new(),
                Value::String(value) => value.clone(),
                Value::Object(_) => "[object Object]".into(),
                Value::Array(_) => text(item),
                other => huiyu_core::canonical::stringify(other),
            })
            .collect::<Vec<_>>()
            .join(","),
        value => huiyu_core::canonical::stringify(value),
    }
}
pub(super) fn trim(value: &str) -> &str {
    value.trim_matches(|c: char| {
        matches!(
            c,
            '\t' | '\n' | '\u{0b}' | '\u{0c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'
                ..='\u{200a}'
                    | '\u{2028}'
                    | '\u{2029}'
                    | '\u{202f}'
                    | '\u{205f}'
                    | '\u{3000}'
                    | '\u{feff}'
        )
    })
}
pub(super) fn js_units(value: &str) -> String {
    value
        .encode_utf16()
        .map(|unit| {
            char::from_u32(if (0xd800..=0xdfff).contains(&unit) {
                0xf0000 + (unit as u32 - 0xd800)
            } else {
                unit as u32
            })
            .unwrap()
        })
        .collect()
}

mod policy {
    use super::{CONSTANTS, js_units, trim};
    use serde_json::Value;
    use std::{collections::HashSet, sync::LazyLock};

    fn token_key(value: &str) -> String {
        let value = trim(value);
        if value
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_')
        {
            return value.to_owned();
        }
        let token = value.to_lowercase();
        if token.is_empty() || token.starts_with("<lora:") || token == "break" {
            return token;
        }
        let token = re!(r"^[\s(\[{]+").replace_all(&token, "");
        let token = re!(r"[\s)\]}]+$").replace_all(&token, "");
        let token = re!(r":([0-9]*\.)?[0-9]+$").replace_all(&token, "");
        re!(r"[\s-]+").replace_all(trim(&token), "_").into_owned()
    }
    fn token_keys(value: &str) -> impl Iterator<Item = String> + '_ {
        re!(r"(?i)\s*,?\s*(?-u:\b)BREAK(?-u:\b)\s*,?\s*")
            .split(value)
            .flat_map(|section| section.split(','))
            .map(trim)
            .filter(|s| !s.is_empty())
            .map(token_key)
            .filter(|key| !key.is_empty())
    }
    fn positive_keys(prompt: &str, tags: &[Value]) -> HashSet<String> {
        tags.iter()
            .filter_map(Value::as_str)
            .map(token_key)
            .chain(token_keys(prompt))
            .filter(|key| !key.is_empty())
            .collect()
    }
    fn stories(name: &str) -> Vec<regex::Regex> {
        CONSTANTS["policy"][name]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| {
                regex::Regex::new(
                    &item["pattern"]
                        .as_str()
                        .unwrap()
                        .replace('.', r"[^\r\n\u{2028}\u{2029}]"),
                )
                .unwrap()
            })
            .collect()
    }
    pub(in crate::maintenance) fn rating(
        title: &str,
        description: &str,
        prompt: &str,
        tags: &[Value],
    ) -> &'static str {
        static R18: LazyLock<Vec<regex::Regex>> = LazyLock::new(|| stories("R18_STORY"));
        static R15: LazyLock<Vec<regex::Regex>> = LazyLock::new(|| stories("R15_STORY"));
        let keys = positive_keys(prompt, tags);
        let matches = |name: &str| {
            CONSTANTS["policy"][name].as_array().is_some_and(|tags| {
                tags.iter()
                    .filter_map(Value::as_str)
                    .any(|tag| keys.contains(tag))
            })
        };
        if matches("R18_TAGS") {
            return "R18";
        }
        let story = js_units(&format!("{title} {description} {prompt}").to_lowercase());
        if R18.iter().any(|pattern| pattern.is_match(&story)) {
            "R18"
        } else if matches("R15_TAGS") || R15.iter().any(|pattern| pattern.is_match(&story)) {
            "R15"
        } else {
            "All"
        }
    }
}
