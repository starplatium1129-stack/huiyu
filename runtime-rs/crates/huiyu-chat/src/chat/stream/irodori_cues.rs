//! Shared allowlist for Irodori-TTS inline paralinguistic cues.
//! Mirrors `src/utils/irodoriExpression.ts` so speculative first-sentence cache
//! keys stay aligned between Rust and the frontend.

const ALLOWED_PAREN_CUES: &[&str] = &[
    // Whisper / quiet
    "小声",
    "ささやき",
    "囁き",
    "ひそひそ",
    // Crying / tearful
    "哭",
    "哭腔",
    "泣",
    "泣き",
    "泣き声",
    "泣きそう",
    "涙声",
    "ぐすっ",
    "うるうる",
    // Angry
    "怒",
    "怒り",
    "生气",
    "イライラ",
    "ぷんすか",
    // Jealous / pouty
    "吃醋",
    "拗ね",
    "むすっ",
    "ムスッ",
    "妬き",
    "やきもち",
    "嫉妬",
    "ふてくされ",
    // Shy / flustered
    "害羞",
    "照れ",
    "恥ずかしい",
    "もじもじ",
    // Laughing
    "笑",
    "くすっ",
    "ふふ",
    "えへへ",
    "笑い",
    // Sigh / relief
    "ため息",
    "嘆息",
    "叹气",
    "ほっ",
];

fn is_kaomoji_symbol(ch: char) -> bool {
    matches!(
        ch,
        '＞' | '＜'
            | '>'
            | '<'
            | '^'
            | '＾'
            | '_'
            | '＿'
            | 'ω'
            | ';'
            | '；'
            | '▽'
            | '〃'
            | '・'
            | '´'
            | '｀'
            | '*'
            | '＊'
            | '°'
            | '゜'
            | 'Д'
            | 'ﾟ'
            | '∀'
            | '∇'
            | '≧'
            | '≦'
            | '˘'
            | 'ς'
            | '∩'
            | '∪'
            | '･'
            | '｡'
            | '～'
            | '~'
            | '='
            | '/'
            | '／'
            | '＼'
            | '♥'
            | '♡'
            | '☆'
            | '★'
            | '♪'
            | '♫'
    )
}

fn is_cjk_or_kana(ch: char) -> bool {
    matches!(
        ch,
        '\u{3040}'..='\u{30FF}' | '\u{4E00}'..='\u{9FFF}' | '\u{3400}'..='\u{4DBF}'
    )
}

pub(crate) fn is_allowed_irodori_paren_content(inner: &str) -> bool {
    let trimmed = inner.trim();
    if trimmed.is_empty() || trimmed.chars().count() > 14 {
        return false;
    }
    if ALLOWED_PAREN_CUES.contains(&trimmed) {
        return true;
    }
    let mut has_symbol = false;
    let mut ascii_letter_run = 0usize;
    for ch in trimmed.chars() {
        if is_cjk_or_kana(ch) {
            return false;
        }
        if ch.is_ascii_alphabetic() {
            ascii_letter_run += 1;
            if ascii_letter_run >= 2 {
                return false;
            }
        } else {
            ascii_letter_run = 0;
        }
        if is_kaomoji_symbol(ch) {
            has_symbol = true;
        }
    }
    has_symbol
}

pub fn infer_irodori_cue_emotion(text: &str) -> Option<&'static str> {
    if contains_any_paren(text, &["哭", "哭腔", "泣", "泣き", "泣き声", "泣きそう", "涙声", "ぐすっ", "うるうる"])
        || text.contains("(;_;)")
        || text.contains("（;_;）")
        || text.contains("(；_；)")
        || text.contains("（；_；）")
        || text.contains("(T_T)")
        || text.contains("（T_T）")
        || text.contains("；ω；")
        || text.contains(";ω;")
    {
        return Some("tearful");
    }
    if contains_any_paren(text, &["怒", "怒り", "生气", "イライラ", "ぷんすか"]) {
        return Some("angry");
    }
    if contains_any_paren(text, &["吃醋", "拗ね", "むすっ", "ムスッ", "妬き", "やきもち", "嫉妬", "ふてくされ"]) {
        return Some("jealous");
    }
    if contains_any_paren(text, &["害羞", "照れ", "恥ずかしい", "もじもじ"])
        || text.contains("///")
        || text.contains("（＞＜）")
        || text.contains("(><)")
        || text.contains("(>_<)")
        || text.contains("（>_<）")
    {
        return Some("shy");
    }
    if contains_any_paren(text, &["笑", "くすっ", "ふふ", "えへへ", "笑い"])
        || text.contains('♪')
        || text.contains('♫')
        || text.contains('☆')
        || has_laugh_ww(text)
    {
        return Some("happy");
    }
    if contains_any_paren(text, &["ため息", "嘆息", "叹气"]) {
        return Some("sad");
    }
    if contains_any_paren(text, &["小声", "ささやき", "囁き", "ひそひそ", "ほっ"])
        || text.contains('♡')
        || text.contains('♥')
    {
        return Some("gentle");
    }
    None
}

fn contains_any_paren(text: &str, cues: &[&str]) -> bool {
    cues.iter().any(|cue| {
        text.contains(&format!("（{cue}）")) || text.contains(&format!("({cue})"))
    })
}

fn has_laugh_ww(text: &str) -> bool {
    let bytes = text.as_bytes();
    let mut i = 0;
    while i + 1 < bytes.len() {
        if bytes[i] == b'w' && bytes[i + 1] == b'w' {
            let before_ok = i == 0 || !bytes[i - 1].is_ascii_alphanumeric();
            let mut end = i + 2;
            while end < bytes.len() && bytes[end] == b'w' {
                end += 1;
            }
            let after_ok = end == bytes.len() || !bytes[end].is_ascii_alphanumeric();
            if before_ok && after_ok {
                return true;
            }
            i = end;
        } else {
            i += 1;
        }
    }
    false
}
