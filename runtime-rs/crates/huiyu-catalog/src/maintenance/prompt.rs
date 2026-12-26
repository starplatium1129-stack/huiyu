pub(super) use policy::rating;
use serde_json::Value;
use std::sync::LazyLock;

// Rating vocabulary shared with scripts/lib/prompt-policy.ts.
pub(super) static CONSTANTS: LazyLock<Value> =
    LazyLock::new(|| serde_json::from_str(include_str!("prompt/constants.json")).unwrap());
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

    #[inline]
    fn is_js_space(c: char) -> bool {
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
    }

    #[inline]
    fn is_ascii_js_space(b: u8) -> bool {
        b == b' ' || (0x09..=0x0d).contains(&b)
    }

    #[inline]
    fn is_ascii_word(b: u8) -> bool {
        b.is_ascii_alphanumeric() || b == b'_'
    }

    fn token_key_into(value: &str, out: &mut String) {
        out.clear();
        let value = trim(value);
        if value.is_empty() {
            return;
        }
        let bytes = value.as_bytes();
        if bytes
            .iter()
            .all(|&byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_')
        {
            out.push_str(value);
            return;
        }
        if (bytes.len() >= 6 && bytes[..6].eq_ignore_ascii_case(b"<lora:"))
            || value.eq_ignore_ascii_case("break")
        {
            for ch in value.chars() {
                if ch.is_ascii() {
                    out.push(ch.to_ascii_lowercase());
                } else {
                    for lower in ch.to_lowercase() {
                        out.push(lower);
                    }
                }
            }
            return;
        }

        let s = value.trim_start_matches(|c: char| is_js_space(c) || matches!(c, '(' | '[' | '{'));
        let s = s.trim_end_matches(|c: char| is_js_space(c) || matches!(c, ')' | ']' | '}'));

        // Strip trailing `:([0-9]*\.)?[0-9]+$` weight suffix.
        let sb = s.as_bytes();
        let mut p = sb.len();
        let mut digits = 0usize;
        while p > 0 && sb[p - 1].is_ascii_digit() {
            p -= 1;
            digits += 1;
        }
        let s = if digits > 0 && p > 0 {
            if sb[p - 1] == b'.' {
                p -= 1;
                while p > 0 && sb[p - 1].is_ascii_digit() {
                    p -= 1;
                }
            }
            if p > 0 && sb[p - 1] == b':' {
                &s[..p - 1]
            } else {
                s
            }
        } else {
            s
        };

        let s = trim(s);
        let sb = s.as_bytes();
        let mut i = 0;
        let mut gap = false;
        while i < sb.len() {
            let b = sb[i];
            if b < 128 {
                if is_ascii_js_space(b) || b == b'-' {
                    if !gap {
                        out.push('_');
                        gap = true;
                    }
                } else {
                    out.push(b.to_ascii_lowercase() as char);
                    gap = false;
                }
                i += 1;
            } else {
                let ch = s[i..].chars().next().unwrap();
                let step = ch.len_utf8();
                if is_js_space(ch) {
                    if !gap {
                        out.push('_');
                        gap = true;
                    }
                } else {
                    for lower in ch.to_lowercase() {
                        if is_js_space(lower) || lower == '-' {
                            if !gap {
                                out.push('_');
                                gap = true;
                            }
                        } else {
                            out.push(lower);
                            gap = false;
                        }
                    }
                }
                i += step;
            }
        }
    }

    fn tag_set(name: &str) -> HashSet<&'static str> {
        CONSTANTS["policy"][name]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect()
    }

    fn scan_prompt_tokens(prompt: &str, buf: &mut String, mut visit: impl FnMut(&str) -> bool) -> bool {
        for raw_piece in prompt.split(',') {
            let piece = trim(raw_piece);
            if piece.is_empty() {
                continue;
            }
            let pb = piece.as_bytes();
            let mut start = 0usize;
            let mut i = 0usize;
            while i + 5 <= pb.len() {
                if pb[i..i + 5].eq_ignore_ascii_case(b"break")
                    && (i == 0 || !is_ascii_word(pb[i - 1]))
                    && (i + 5 == pb.len() || !is_ascii_word(pb[i + 5]))
                {
                    let sub = trim(&piece[start..i]);
                    if !sub.is_empty() {
                        token_key_into(sub, buf);
                        if !buf.is_empty() && visit(buf.as_str()) {
                            return true;
                        }
                    }
                    i += 5;
                    start = i;
                } else {
                    i += 1;
                }
            }
            let tail = trim(&piece[start..]);
            if !tail.is_empty() {
                token_key_into(tail, buf);
                if !buf.is_empty() && visit(buf.as_str()) {
                    return true;
                }
            }
        }
        false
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
        static R18_TAGS: LazyLock<HashSet<&'static str>> = LazyLock::new(|| tag_set("R18_TAGS"));
        static R15_TAGS: LazyLock<HashSet<&'static str>> = LazyLock::new(|| tag_set("R15_TAGS"));
        static R18: LazyLock<Vec<regex::Regex>> = LazyLock::new(|| stories("R18_STORY"));
        static R15: LazyLock<Vec<regex::Regex>> = LazyLock::new(|| stories("R15_STORY"));

        let mut buf = String::with_capacity(64);
        let mut has_r15_tag = false;
        for tag in tags.iter().filter_map(Value::as_str) {
            token_key_into(tag, &mut buf);
            if buf.is_empty() {
                continue;
            }
            if R18_TAGS.contains(buf.as_str()) {
                return "R18";
            }
            if !has_r15_tag && R15_TAGS.contains(buf.as_str()) {
                has_r15_tag = true;
            }
        }
        let hit_r18 = scan_prompt_tokens(prompt, &mut buf, |key| {
            if R18_TAGS.contains(key) {
                return true;
            }
            if !has_r15_tag && R15_TAGS.contains(key) {
                has_r15_tag = true;
            }
            false
        });
        if hit_r18 {
            return "R18";
        }
        let story = js_units(&format!("{title} {description} {prompt}").to_lowercase());
        if R18.iter().any(|pattern| pattern.is_match(&story)) {
            "R18"
        } else if has_r15_tag || R15.iter().any(|pattern| pattern.is_match(&story)) {
            "R15"
        } else {
            "All"
        }
    }
}
