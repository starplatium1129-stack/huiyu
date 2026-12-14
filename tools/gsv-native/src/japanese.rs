//! Pure-Rust Japanese text preprocessing, sentence splitting, and OpenJTalk G2P
//! with prosody symbols matching GPT-SoVITS `text/japanese.py` + `text/cleaner.py`.

use jpreprocess::{DefaultTokenizer, JPreprocess, SystemDictionaryConfig};
use regex::Regex;
use std::{
    collections::{HashMap, HashSet},
    sync::OnceLock,
};

const SYMBOLS_V2_JSON: &str = include_str!("../symbols_v2.json");

fn symbol_map() -> &'static HashMap<String, i64> {
    static MAP: OnceLock<HashMap<String, i64>> = OnceLock::new();
    MAP.get_or_init(|| {
        let symbols: Vec<String> =
            serde_json::from_str(SYMBOLS_V2_JSON).expect("embedded symbols_v2.json must be valid");
        symbols
            .into_iter()
            .enumerate()
            .map(|(idx, sym)| (sym, idx as i64))
            .collect()
    })
}

fn unk_id() -> i64 {
    *symbol_map().get("UNK").expect("UNK must exist in symbols_v2")
}

pub struct JapaneseFrontend {
    jpreprocess: JPreprocess<DefaultTokenizer>,
    re_ja_chars: Regex,
    re_ja_marks: Regex,
    re_phone: Regex,
    re_a1: Regex,
    re_a2: Regex,
    re_a3: Regex,
    re_f1: Regex,
    re_e3: Regex,
    re_consec_punct: Regex,
    re_multi_space: Regex,
}

impl JapaneseFrontend {
    pub fn new() -> Result<Self, String> {
        let dict = SystemDictionaryConfig::Bundled(
            jpreprocess::kind::JPreprocessDictionaryKind::NaistJdic,
        )
        .load()
        .map_err(|e| format!("加载内置日语词典失败: {e}"))?;
        let jpreprocess = JPreprocess::with_dictionaries(dict, None);
        let re_ja_chars = Regex::new(
            r"[A-Za-z0-9\u{3005}\u{3040}-\u{30ff}\u{4e00}-\u{9fff}\u{ff11}-\u{ff19}\u{ff21}-\u{ff3a}\u{ff41}-\u{ff5a}\u{ff66}-\u{ff9d}]",
        )
        .unwrap();
        let re_ja_marks = Regex::new(
            r"[^A-Za-z0-9\u{3005}\u{3040}-\u{30ff}\u{4e00}-\u{9fff}\u{ff11}-\u{ff19}\u{ff21}-\u{ff3a}\u{ff41}-\u{ff5a}\u{ff66}-\u{ff9d}]",
        )
        .unwrap();
        Ok(Self {
            jpreprocess,
            re_ja_chars,
            re_ja_marks,
            re_phone: Regex::new(r"-(.*?)\+").unwrap(),
            re_a1: Regex::new(r"/A:([0-9\-]+)\+").unwrap(),
            re_a2: Regex::new(r"\+(\d+)\+").unwrap(),
            re_a3: Regex::new(r"\+(\d+)/").unwrap(),
            re_f1: Regex::new(r"/F:(\d+)_").unwrap(),
            re_e3: Regex::new(r"!(\d+)_").unwrap(),
            re_consec_punct: Regex::new(r"([!\?…,\.\-])([!\?…,\.\-])+").unwrap(),
            re_multi_space: Regex::new(r" {2,}").unwrap(),
        })
    }

    fn numeric_feature(re: &Regex, s: &str) -> i32 {
        re.captures(s)
            .and_then(|c| c.get(1))
            .and_then(|m| m.as_str().parse::<i32>().ok())
            .unwrap_or(-50)
    }

    fn post_replace_ph(ph: &str) -> &str {
        match ph {
            "：" | "；" | "，" | "·" | "、" => ",",
            "。" | "\n" => ".",
            "！" => "!",
            "？" => "?",
            "..." => "…",
            other => other,
        }
    }

    /// Mirrors `pyopenjtalk_g2p_prosody(sentence, drop_unvoiced_vowels=True)`.
    fn g2p_prosody(&self, text: &str) -> Result<Vec<String>, String> {
        let labels = self
            .jpreprocess
            .extract_fullcontext(text)
            .map_err(|e| format!("日语注音失败: {e}"))?;
        let label_strs: Vec<String> = labels.into_iter().map(|l| l.to_string()).collect();
        let n = label_strs.len();
        let mut phones = Vec::with_capacity(n * 2);

        for idx in 0..n {
            let lab_curr = &label_strs[idx];
            let mut p3 = self
                .re_phone
                .captures(lab_curr)
                .and_then(|c| c.get(1))
                .map(|m| m.as_str().to_string())
                .unwrap_or_default();
            if matches!(p3.as_str(), "A" | "E" | "I" | "O" | "U") {
                p3 = p3.to_lowercase();
            }
            if p3 == "sil" {
                if idx == 0 {
                    phones.push("^".to_string());
                } else if idx + 1 == n {
                    let e3 = Self::numeric_feature(&self.re_e3, lab_curr);
                    if e3 == 0 {
                        phones.push("$".to_string());
                    } else if e3 == 1 {
                        phones.push("?".to_string());
                    }
                }
                continue;
            } else if p3 == "pau" {
                phones.push("_".to_string());
                continue;
            } else {
                phones.push(p3.clone());
            }

            let a1 = Self::numeric_feature(&self.re_a1, lab_curr);
            let a2 = Self::numeric_feature(&self.re_a2, lab_curr);
            let a3 = Self::numeric_feature(&self.re_a3, lab_curr);
            let f1 = Self::numeric_feature(&self.re_f1, lab_curr);
            let a2_next = if idx + 1 < n {
                Self::numeric_feature(&self.re_a2, &label_strs[idx + 1])
            } else {
                -50
            };

            let is_mora_end = matches!(
                p3.as_str(),
                "a" | "e" | "i" | "o" | "u" | "A" | "E" | "I" | "O" | "U" | "N" | "cl"
            );
            if a3 == 1 && a2_next == 1 && is_mora_end {
                phones.push("#".to_string());
            } else if a1 == 0 && a2_next == a2 + 1 && a2 != f1 {
                phones.push("]".to_string());
            } else if a2 == 1 && a2_next == 2 {
                phones.push("[".to_string());
            }
        }
        Ok(phones)
    }

    /// Mirrors `japanese.py::text_normalize` + `g2p` + `cleaner.py::clean_text` + `cleaned_text_to_sequence`.
    pub fn text_to_phoneme_ids(&self, text: &str) -> Result<Vec<i64>, String> {
        self.text_to_phoneme_ids_inner(text, false)
    }

    fn text_to_phoneme_ids_inner(&self, text: &str, is_final: bool) -> Result<Vec<i64>, String> {
        let collapsed = self.re_multi_space.replace_all(text, " ");
        let norm = self.re_consec_punct.replace_all(&collapsed, "$1");
        let replaced = norm.replace('％', "パーセント").to_lowercase();

        // Split on non-Japanese marks while keeping the marks list aligned
        let mut sentences: Vec<&str> = Vec::new();
        let mut marks: Vec<&str> = Vec::new();
        let mut last = 0usize;
        for m in self.re_ja_marks.find_iter(&replaced) {
            sentences.push(&replaced[last..m.start()]);
            marks.push(m.as_str());
            last = m.end();
        }
        sentences.push(&replaced[last..]);

        let mut raw_phones: Vec<String> = Vec::new();
        for (i, sentence) in sentences.iter().enumerate() {
            if self.re_ja_chars.is_match(sentence) {
                let prosody = self.g2p_prosody(sentence)?;
                if prosody.len() >= 2 {
                    raw_phones.extend_from_slice(&prosody[1..prosody.len() - 1]);
                }
            }
            if i < marks.len() {
                let mark = marks[i];
                if mark != " " {
                    raw_phones.push(mark.replace(' ', ""));
                }
            }
        }

        let map = symbol_map();
        let unk = unk_id();
        let ids: Vec<i64> = raw_phones
            .iter()
            .map(|ph| {
                let mapped = Self::post_replace_ph(ph);
                map.get(mapped).copied().unwrap_or(unk)
            })
            .collect();

        if !is_final && ids.len() < 6 {
            let prefixed = format!(".{text}");
            return self.text_to_phoneme_ids_inner(&prefixed, true);
        }
        Ok(ids)
    }

    /// Mirrors `TextPreprocessor.pre_seg_text` for Japanese text.
    pub fn split_sentences(&self, raw_text: &str, method: &str) -> Vec<String> {
        let splits: HashSet<char> = [
            '，', '。', '？', '！', ',', '.', '?', '!', '~', ':', '：', '—', '…',
        ]
        .into_iter()
        .collect();
        let punct_only: HashSet<char> = ['!', '?', '…', ',', '.', '-', ' ', '。', '，', '！', '？']
            .into_iter()
            .collect();

        let text_clean = self.re_consec_punct.replace_all(raw_text, "$1");
        let mut text = text_clean.trim_matches('\n').to_string();
        if text.is_empty() {
            return Vec::new();
        }
        let first_char = text.chars().next().unwrap();
        let first_part_len = text
            .split(|c| splits.contains(&c))
            .next()
            .unwrap_or("")
            .trim()
            .chars()
            .count();
        if !splits.contains(&first_char) && first_part_len < 4 {
            text = format!("。{text}");
        }

        let segmented = segment_by_method(&text, method, &splits, &punct_only);
        let mut parts: Vec<String> = segmented
            .split('\n')
            .map(|s| s.to_string())
            .filter(|s| !s.trim().is_empty())
            .collect();

        // Merge short fragments < 5 chars (mirrors merge_short_text_in_array(..., 5))
        if parts.len() >= 2 {
            let mut merged = Vec::new();
            let mut buf = String::new();
            for p in parts {
                buf.push_str(&p);
                if buf.chars().count() >= 5 {
                    merged.push(std::mem::take(&mut buf));
                }
            }
            if !buf.is_empty() {
                if let Some(last) = merged.last_mut() {
                    last.push_str(&buf);
                } else {
                    merged.push(buf);
                }
            }
            parts = merged;
        }

        let mut out = Vec::new();
        for mut seg in parts {
            let trimmed = seg.trim();
            if trimmed.is_empty() || trimmed.chars().all(|c| punct_only.contains(&c) || c.is_whitespace()) {
                continue;
            }
            if let Some(last_ch) = seg.chars().last()
                && !splits.contains(&last_ch)
            {
                seg.push('。');
            }
            if seg.chars().count() > 510 {
                out.extend(split_big_text(&seg, 510, &splits));
            } else {
                out.push(seg);
            }
        }
        out
    }

    pub fn normalize_prompt_text(prompt: &str) -> String {
        let splits = ['，', '。', '？', '！', ',', '.', '?', '!', '~', ':', '：', '—', '…'];
        let mut s = prompt.trim_matches('\n').to_string();
        if let Some(last) = s.chars().last()
            && !splits.contains(&last)
        {
            s.push('。');
        }
        s
    }
}

fn split_clauses(todo_text: &str, splits: &HashSet<char>) -> Vec<String> {
    let mut s = todo_text.replace("……", "。").replace("——", "，");
    if s.chars().last().is_some_and(|c| !splits.contains(&c)) {
        s.push('。');
    }
    let mut clauses = Vec::new();
    let mut cur = String::new();
    for ch in s.chars() {
        cur.push(ch);
        if splits.contains(&ch) {
            clauses.push(std::mem::take(&mut cur));
        }
    }
    if !cur.is_empty() {
        clauses.push(cur);
    }
    clauses
}

fn segment_by_method(
    inp: &str,
    method: &str,
    splits: &HashSet<char>,
    punct_only: &HashSet<char>,
) -> String {
    let is_non_empty = |s: &str| !s.chars().all(|c| punct_only.contains(&c));
    match method {
        "cut0" => {
            if is_non_empty(inp) {
                inp.to_string()
            } else {
                "\n".to_string()
            }
        }
        "cut1" => {
            let clauses = split_clauses(inp, splits);
            if clauses.len() <= 4 {
                return inp.to_string();
            }
            let mut opts = Vec::new();
            for chunk in clauses.chunks(4) {
                let joined: String = chunk.concat();
                if is_non_empty(&joined) {
                    opts.push(joined);
                }
            }
            opts.join("\n")
        }
        "cut2" => {
            let clauses = split_clauses(inp, splits);
            if clauses.len() < 2 {
                return inp.to_string();
            }
            let mut opts: Vec<String> = Vec::new();
            let mut cur = String::new();
            for cl in clauses {
                cur.push_str(&cl);
                if cur.chars().count() > 50 {
                    opts.push(std::mem::take(&mut cur));
                }
            }
            if !cur.is_empty() {
                opts.push(cur);
            }
            if opts.len() > 1 && opts.last().is_some_and(|s| s.chars().count() < 50) {
                let tail = opts.pop().unwrap();
                if let Some(prev) = opts.last_mut() {
                    prev.push_str(&tail);
                }
            }
            opts.into_iter().filter(|s| is_non_empty(s)).collect::<Vec<_>>().join("\n")
        }
        "cut3" => inp
            .trim_matches('。')
            .split('。')
            .filter(|s| is_non_empty(s))
            .collect::<Vec<_>>()
            .join("\n"),
        "cut4" => inp
            .trim_matches('.')
            .split('.')
            .filter(|s| is_non_empty(s))
            .collect::<Vec<_>>()
            .join("\n"),
        // Default / cut5: split on sentence punctuation
        _ => {
            let mut opts: Vec<String> = Vec::new();
            let mut cur = String::new();
            for ch in inp.chars() {
                cur.push(ch);
                if matches!(ch, '。' | '！' | '？' | '!' | '?' | '…' | '\n') {
                    let s = cur.trim().to_string();
                    if !s.is_empty() && is_non_empty(&s) {
                        opts.push(s);
                    }
                    cur.clear();
                }
            }
            let s = cur.trim().to_string();
            if !s.is_empty() && is_non_empty(&s) {
                opts.push(s);
            }
            if opts.is_empty() {
                inp.to_string()
            } else {
                opts.join("\n")
            }
        }
    }
}

fn split_big_text(text: &str, max_len: usize, splits: &HashSet<char>) -> Vec<String> {
    let clauses = split_clauses(text, splits);
    let mut out = Vec::new();
    let mut cur = String::new();
    for cl in clauses {
        if cur.chars().count() + cl.chars().count() > max_len && !cur.is_empty() {
            out.push(std::mem::take(&mut cur));
        }
        cur.push_str(&cl);
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}
