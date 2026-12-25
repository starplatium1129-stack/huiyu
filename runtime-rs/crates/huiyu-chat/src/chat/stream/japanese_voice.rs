use super::Event;
use serde_json::Value;
use std::collections::VecDeque;

const OPEN: &str = "[[voice-ja]]";
const CLOSE: &str = "[[/voice-ja]]";
const MAX_CHARS: usize = 2000;

pub fn prompt(messages: &mut [Value], irodori_expressive: bool) {
    if let Some(system) = messages
        .first_mut()
        .filter(|message| message["role"] == "system")
        && let Some(Value::String(content)) = system.get_mut("content")
    {
        content.push_str(concat!(
            "\n【本轮角色语音】每一段中文对白前都要用 [[voice-ja]]完整对应的日语台词[[/voice-ja]] 开头（原有情绪标签放在它前面），关闭标签后再写同一内容的中文。",
            "不要只写前半句而漏掉后半句：第一句可简短自然以便尽快开播，后续整句与每一段都必须完整配上对应的 [[voice-ja]]日语[[/voice-ja]]，多段之间先换一个空行再按同样的日语、中文顺序继续。",
            "例如：[[voice-ja]]慌てなくていいよ。[[/voice-ja]]不用着急。\n\n[[voice-ja]]ゆっくり話してね、ちゃんと聞いてるから。[[/voice-ja]]你慢慢说，我会认真听的。",
        ));
        if irodori_expressive {
            content.push_str(concat!(
                "日语保留中文对白的意思、称呼和情绪，只写要演出的对白，不写长篇动作旁白；代码和列表保留在中文部分，日语用一句话简短概括即可。",
                "【Irodori 自主语气演出】完全由你按角色此刻的真实心境自己决定情绪与语气（无需等对方指定），并在整轮最开头附上最贴合的情绪标签 [mood=...]（可选 neutral/gentle/happy/shy/serious/sad/jealous/tearful/angry）；普通平淡句保持自然口语不必硬加，情绪到位或句中情绪转折时在 [[voice-ja]] 内自然点缀：",
                "① 短情绪括号（仅限短词，绝不写长动作描写）：（小声）、（哭）、（怒）、（吃醋）、（害羞）、（笑）；",
                "② 语气符号：♡（撒娇变甜）、～（拖长尾音）、……（犹豫留白）、♪（轻快哼唱感）、！？（强烈惊讶）、☆（俏皮得意）、///（脸红害羞）、句尾 ww（笑出声）；",
                "③ 自然演法：害羞慌乱可重复首字加逗号表现结巴，偶尔可用简短颜文字如（＞＜）烘托神态，贴近或喘息感可自然带入简短呼吸词（はぁ、ふぅ、んっ），亲密情境可按当下自然带入简短拟声词（ちゅっ、ぺろっ等）。",
                "例如：[mood=jealous][[voice-ja]]（吃醋）べ、別に気にしてないもん……（小声）本当はちょっとだけ寂しかったんだよ？♡[[/voice-ja]]才、才没有在意呢……其实只是有一点点寂寞啦。",
            ));
        } else {
            content.push_str(
                "日语保留中文对白的意思、称呼和语气，只写要念出的对白，不读动作描写、情绪标签或说明；代码和列表保留在中文部分，日语用一句话简短概括即可。",
            );
        }
        content.push_str("需要调用工具时先调用，拿到工具结果后，再用这个格式回复。");
    }
}

fn is_sentence_terminator(c: char) -> bool {
    matches!(c, '。' | '！' | '？' | '!' | '?')
}

fn is_sentence_tail(c: char) -> bool {
    matches!(
        c,
        '。' | '！'
            | '？'
            | '!'
            | '?'
            | '…'
            | '♪'
            | '♫'
            | '♡'
            | '♥'
            | '☆'
            | '★'
            | '～'
            | '〜'
            | '/'
            | 'w'
            | 'W'
    )
}

/// Find the end byte offset of the first complete sentence inside `unread`,
/// keeping contiguous expressive tail symbols (`！？`, `♡`, `♪`, `☆`, `///`, `ww`)
/// attached and waiting for at least one following char so cross-token tails
/// stay intact until `[[/voice-ja]]` closes the block.
fn find_stream_sentence_end(unread: &str) -> Option<usize> {
    let mut paren_depth = 0usize;
    let mut iter = unread.char_indices().peekable();
    while let Some((i, ch)) = iter.next() {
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
        if is_sentence_terminator(ch) {
            let mut end = i + ch.len_utf8();
            while let Some(&(next_i, next_ch)) = iter.peek() {
                if is_sentence_tail(next_ch) {
                    end = next_i + next_ch.len_utf8();
                    iter.next();
                } else {
                    break;
                }
            }
            if end < unread.len() {
                return Some(end);
            }
            return None;
        }
    }
    None
}

#[derive(Default)]
pub(super) struct JapaneseVoice {
    buffer: String,
    reading: bool,
    oversized: bool,
    speech: String,
    emitted_prefix: usize,
}

impl JapaneseVoice {
    pub(super) fn push(&mut self, content: String, events: &mut VecDeque<Event>, speak: bool) {
        if !self.reading && self.buffer.is_empty() && !content.contains('[') {
            events.push_back(Event::Token { content });
            return;
        }
        self.buffer.push_str(&content);
        let mut display = String::new();
        while !self.buffer.is_empty() {
            let marker = if self.reading { CLOSE } else { OPEN };
            if let Some(index) = self.buffer.find(marker) {
                if self.reading {
                    let remainder = self.buffer[self.emitted_prefix..index].trim();
                    if speak {
                        if !display.is_empty() {
                            events.push_back(Event::Token {
                                content: std::mem::take(&mut display),
                            });
                        }
                        // An empty block keeps the following text eligible for fallback speech.
                        let valid = !self.oversized
                            && !remainder.is_empty()
                            && Self::record_speech(&mut self.speech, remainder, self.emitted_prefix == 0);
                        let chunk = if valid { remainder } else { "" };
                        // A sentence already sent must not be spoken again or
                        // marked as missing when only the closing tag arrives.
                        if self.emitted_prefix == 0 || !chunk.is_empty() {
                            events.push_back(Event::JapaneseSpeechChunk { content: chunk.to_owned() });
                        }
                    }
                } else {
                    display.push_str(&self.buffer[..index]);
                }
                self.buffer = self.buffer.split_off(index + marker.len());
                self.reading = !self.reading;
                self.emitted_prefix = 0;
                self.oversized = false;
                continue;
            }
            if self.reading && !self.oversized && self.buffer.len() <= MAX_CHARS * 4 + CLOSE.len() {
                // Stream each complete Japanese sentence as soon as its ending punctuation arrives
                // so first playback and subsequent paragraphs overlap with text generation.
                if speak {
                    loop {
                        let unread = &self.buffer[self.emitted_prefix..];
                        let Some(rel_end) = find_stream_sentence_end(unread) else {
                            break;
                        };
                        let end = self.emitted_prefix + rel_end;
                        let sentence = self.buffer[self.emitted_prefix..end].trim();
                        let len = sentence.encode_utf16().count();
                        if len >= 4
                            && !sentence.contains('[')
                            && Self::record_speech(&mut self.speech, sentence, self.emitted_prefix == 0)
                        {
                            if !display.is_empty() {
                                events.push_back(Event::Token {
                                    content: std::mem::take(&mut display),
                                });
                            }
                            events.push_back(Event::JapaneseSpeechChunk {
                                content: sentence.to_owned(),
                            });
                            self.emitted_prefix = end;
                        } else {
                            break;
                        }
                    }
                }
                break;
            }
            // A delimiter may straddle any upstream event. Keep only its
            // possible prefix, forwarding any text outside the speech block.
            let keep = (1..marker.len())
                .rev()
                .find(|&len| self.buffer.ends_with(&marker[..len]))
                .unwrap_or(0);
            let pending = self.buffer.split_off(self.buffer.len() - keep);
            if self.reading {
                self.oversized = true;
            } else {
                display.push_str(&self.buffer);
            }
            self.buffer = pending;
            break;
        }
        if !display.is_empty() {
            events.push_back(Event::Token { content: display });
        }
    }

    fn record_speech(speech: &mut String, text: &str, require_kana: bool) -> bool {
        let separator = usize::from(!speech.is_empty());
        if speech.chars().count() + separator + text.chars().take(MAX_CHARS + 1).count() > MAX_CHARS
            || (require_kana && !text.chars().any(crate::chat::is_kana))
        {
            return false;
        }
        if separator != 0 {
            speech.push('\n');
        }
        speech.push_str(text);
        true
    }

    pub(super) fn finish(mut self, events: &mut VecDeque<Event>, speak: bool) {
        if self.reading {
            if speak {
                let remainder = self
                    .buffer
                    .get(self.emitted_prefix..)
                    .map(str::trim)
                    .unwrap_or("")
                    .to_owned();
                if !self.oversized
                    && !remainder.is_empty()
                    && Self::record_speech(&mut self.speech, &remainder, self.emitted_prefix == 0)
                {
                    events.push_back(Event::JapaneseSpeechChunk { content: remainder });
                } else if !remainder.is_empty() && !remainder.contains("[[") {
                    // Model forgot to close the block and emitted regular prose instead; avoid dropping it silently.
                    events.push_back(Event::Token { content: remainder });
                }
            }
        } else if !self.buffer.is_empty() {
            events.push_back(Event::Token {
                content: self.buffer,
            });
        }
        // Clients that only support the terminal transcript still receive the complete script.
        if speak && !self.speech.is_empty() {
            events.push_back(Event::JapaneseSpeech {
                content: self.speech,
            });
        }
    }
}
