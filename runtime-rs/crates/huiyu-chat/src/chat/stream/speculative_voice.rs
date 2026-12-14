//! First-sentence detector for low-priority speculative VoxCPM2 synthesis
//! during streaming chat responses.
//!
//! Mirrors the frontend `createMoodTagStream` + `SentenceBuffer(firstThreshold=4, max=56)`
//! + `extractSpokenDialogue` rules so the pre-synthesized audio hits the exact
//! backend cache key when the frontend requests `/api/tts-stream` or `/api/tts`.

use huiyu_core::speculative::{SpeculativeCoordinator, SpeculativeLane};
use regex::Regex;
use std::sync::{Arc, LazyLock};
use tokio_util::sync::CancellationToken;

const FIRST_THRESHOLD_UTF16: usize = 4;
const MAX_SENTENCE_UTF16: usize = 56;
const MOOD_EMOTIONS: &[&str] = &["neutral", "shy", "happy", "sad", "serious", "gentle"];

static MOOD_TAG_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\[mood\s*[:=]\s*([a-z]+)\s*\]").unwrap());
static DIRECTION_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"（[^（）]{1,240}）|\([^()]{1,240}\)|【[^【】\n]{1,120}】|\[[^\[\]\n]{1,120}\]|(?:\*|＊)[^*＊\n]{1,200}(?:\*|＊)")
        .unwrap()
});

pub struct SpeculativeVoiceRequest {
    pub voice: String,
    pub text: String,
    pub language: String,
    pub emotion: String,
    pub reference_emotion: String,
    pub consistency: String,
    pub speed: f64,
    pub session_id: Option<String>,
    pub account_id: Option<String>,
    pub character_id: Option<String>,
}

pub trait VoiceSink: Send + Sync {
    fn cancel_speculative(&self, session_id: Option<&str>);
    fn try_speculate_first_sentence(&self, req: SpeculativeVoiceRequest, cancel: CancellationToken);
}

#[derive(Clone)]
pub struct SpeculativeVoiceHook {
    pub voice_service: Arc<dyn VoiceSink>,
    pub speculative: Arc<SpeculativeCoordinator>,
    pub voice: String,
    pub character: String,
    pub language: String,
    pub emotion: String,
    pub reference_emotion: String,
    pub consistency: String,
    pub speed: f64,
    pub session_id: Option<String>,
    pub account_id: Option<String>,
}

pub(super) struct FirstSentenceSpeculator {
    hook: SpeculativeVoiceHook,
    cancel: CancellationToken,
    buffer: String,
    explicit_emotion: Option<String>,
    in_code_fence: bool,
    in_xml_block: bool,
    fired: bool,
    aborted: bool,
}

impl FirstSentenceSpeculator {
    pub(super) fn new(hook: SpeculativeVoiceHook, cancel: CancellationToken) -> Self {
        Self {
            hook,
            cancel,
            buffer: String::new(),
            explicit_emotion: None,
            in_code_fence: false,
            in_xml_block: false,
            fired: false,
            aborted: false,
        }
    }

    pub(super) fn on_tool_call(&mut self) {
        if self.aborted {
            return;
        }
        self.aborted = true;
        self.fired = true;
        self.cancel_in_flight("tool_call");
    }

    pub(super) fn on_japanese_chunk(&mut self, chunk: &str) {
        if self.fired || self.aborted || self.cancel.is_cancelled() {
            return;
        }
        let cleaned = clean_spoken_dialogue(chunk);
        let len = cleaned.encode_utf16().count();
        if (FIRST_THRESHOLD_UTF16..=MAX_SENTENCE_UTF16).contains(&len) {
            self.dispatch(cleaned, "ja");
        }
    }

    pub(super) fn push_token(&mut self, token: &str) {
        if self.fired || self.aborted || self.cancel.is_cancelled() {
            return;
        }
        if self.buffer.len() > 2048 {
            self.fired = true;
            return;
        }
        self.buffer.push_str(token);
        if let Some((sentence, mood)) = self.try_extract_first_sentence() {
            if let Some(m) = mood {
                self.explicit_emotion = Some(m);
            }
            let cleaned = clean_spoken_dialogue(&sentence);
            if !cleaned.is_empty() {
                let lang = self.hook.language.clone();
                self.dispatch(cleaned, &lang);
            }
        }
    }

    pub(super) fn cancel_in_flight(&self, reason: &'static str) {
        self.hook.speculative.cancel_scope(
            Some(SpeculativeLane::Voice),
            self.hook.session_id.as_deref(),
            self.hook.account_id.as_deref(),
            reason,
        );
        self.hook
            .voice_service
            .cancel_speculative(self.hook.session_id.as_deref());
    }

    fn dispatch(&mut self, cleaned_text: String, language: &str) {
        self.fired = true;
        let emotion = self
            .explicit_emotion
            .clone()
            .filter(|e| MOOD_EMOTIONS.contains(&e.as_str()))
            .unwrap_or_else(|| self.hook.emotion.clone());
        let reference_emotion = if self.explicit_emotion.is_some() {
            emotion.clone()
        } else {
            self.hook.reference_emotion.clone()
        };
        let req = SpeculativeVoiceRequest {
            voice: self.hook.voice.clone(),
            text: cleaned_text,
            language: language.to_owned(),
            emotion,
            reference_emotion,
            consistency: self.hook.consistency.clone(),
            speed: self.hook.speed,
            session_id: self.hook.session_id.clone(),
            account_id: self.hook.account_id.clone(),
            character_id: Some(self.hook.character.clone()),
        };
        self.hook
            .voice_service
            .try_speculate_first_sentence(req, self.cancel.clone());
    }

    fn try_extract_first_sentence(&mut self) -> Option<(String, Option<String>)> {
        extract_first_sentence(
            &mut self.buffer,
            &mut self.in_code_fence,
            &mut self.in_xml_block,
            &mut self.fired,
        )
    }
}

fn extract_first_sentence(
    buffer: &mut String,
    in_code_fence: &mut bool,
    in_xml_block: &mut bool,
    fired: &mut bool,
) -> Option<(String, Option<String>)> {
    let lower = buffer.to_ascii_lowercase();
    if lower.contains("```") || lower.contains("~~~") {
        *in_code_fence = true;
        return None;
    }
    if *in_code_fence {
        return None;
    }
    for open in ["<think", "<thought", "<status", "<details"] {
        if lower.contains(open) {
            *in_xml_block = true;
        }
    }
    if *in_xml_block {
        // Wait until the opening block closes before reading dialogue.
        let closed = ["</think>", "</thought>", "</status>", "</details>"]
            .iter()
            .filter_map(|tag| lower.rfind(tag).map(|idx| idx + tag.len()))
            .max()?;
        buffer.drain(..closed);
        *in_xml_block = false;
    }

    // Wait if buffer ends with an incomplete `[mood=` prefix.
    if let Some(last_bracket) = buffer.rfind('[') {
        if !buffer[last_bracket..].contains(']') && buffer.len() - last_bracket <= 20 {
            return None;
        }
    }

    let mut mood: Option<String> = None;
    for caps in MOOD_TAG_RE.captures_iter(buffer) {
        if let Some(val) = caps.get(1) {
            let candidate = val.as_str().to_ascii_lowercase();
            if MOOD_EMOTIONS.contains(&candidate.as_str()) {
                mood = Some(candidate);
            }
        }
    }
    let stripped = MOOD_TAG_RE.replace_all(buffer, "");

    let mut start = 0usize;
    let mut paren_depth = 0usize;
    let mut utf16_count = 0usize;
    for (byte_idx, ch) in stripped.char_indices() {
        match ch {
            '（' | '(' => {
                paren_depth += 1;
                continue;
            }
            '）' | ')' if paren_depth > 0 => {
                paren_depth -= 1;
                continue;
            }
            _ => {}
        }
        if paren_depth > 0 {
            continue;
        }
        utf16_count += ch.len_utf16();
        if utf16_count > MAX_SENTENCE_UTF16 {
            // Exceeded first-sentence limit without terminal punctuation; bail out safely.
            *fired = true;
            return None;
        }
        if matches!(ch, '。' | '！' | '？' | '!' | '?' | '；' | ';' | '\n') {
            let end = byte_idx + ch.len_utf8();
            let candidate = stripped[start..end].trim();
            let cleaned = clean_spoken_dialogue(candidate);
            if cleaned.is_empty() {
                start = end;
                utf16_count = 0;
                continue;
            }
            if cleaned.encode_utf16().count() >= FIRST_THRESHOLD_UTF16 {
                return Some((candidate.to_owned(), mood));
            }
            // Short interjection before threshold: keep accumulating.
        }
    }
    None
}

pub(super) fn clean_spoken_dialogue(raw: &str) -> String {
    let without_dirs = DIRECTION_RE.replace_all(raw, " ");
    let mut cleaned = String::with_capacity(without_dirs.len());
    let mut prev_space = false;
    for ch in without_dirs.chars() {
        if matches!(ch, '「' | '」' | '『' | '』' | '"' | '\'' | '“' | '”' | '‘' | '’' | '`' | '*') {
            continue;
        }
        if ch.is_whitespace() {
            if !prev_space && !cleaned.is_empty() {
                cleaned.push(' ');
                prev_space = true;
            }
        } else {
            cleaned.push(ch);
            prev_space = false;
        }
    }
    cleaned.trim().to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TestProbe {
        buffer: String,
        in_code_fence: bool,
        in_xml_block: bool,
        fired: bool,
    }

    impl TestProbe {
        fn new() -> Self {
            Self {
                buffer: String::new(),
                in_code_fence: false,
                in_xml_block: false,
                fired: false,
            }
        }
        fn extract(&mut self) -> Option<(String, Option<String>)> {
            extract_first_sentence(
                &mut self.buffer,
                &mut self.in_code_fence,
                &mut self.in_xml_block,
                &mut self.fired,
            )
        }
    }

    #[test]
    fn extracts_first_sentence_with_mood_and_strips_stage_directions() {
        let mut p = TestProbe::new();
        p.buffer.push_str("[mood=happy]（轻轻一笑）欢迎回来，今天辛苦啦！");
        let (sentence, mood) = p.extract().expect("should match");
        assert_eq!(mood.as_deref(), Some("happy"));
        assert_eq!(clean_spoken_dialogue(&sentence), "欢迎回来，今天辛苦啦！");
    }

    #[test]
    fn ignores_punctuation_inside_stage_directions_and_think_blocks() {
        let mut p = TestProbe::new();
        p.buffer.push_str("<think>先想想怎么说。</think>（叹气。抬头看你）");
        assert!(p.extract().is_none());
        p.buffer.push_str("其实我一直在等你呢。");
        let (sentence, _) = p.extract().expect("should match after direction");
        assert_eq!(clean_spoken_dialogue(&sentence), "其实我一直在等你呢。");
    }

    #[test]
    fn waits_for_first_threshold_on_tiny_interjection() {
        let mut p = TestProbe::new();
        p.buffer.push_str("诶？");
        assert!(p.extract().is_none());
        p.buffer.push_str("原来是你呀！");
        let (sentence, _) = p.extract().expect("should match combined");
        assert_eq!(clean_spoken_dialogue(&sentence), "诶？原来是你呀！");
    }
}
