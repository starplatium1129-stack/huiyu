use super::config::{Engine, Profile, Settings};
use crate::error::{ApiError, Result};
use regex::Regex;
use serde_json::{Value, json};
use std::{
    borrow::Cow,
    sync::{Arc, LazyLock},
};
use unicode_normalization::UnicodeNormalization;

pub const EMOTIONS: &[&str] = &[
    "neutral", "gentle", "happy", "shy", "serious", "sad", "jealous", "tearful", "angry",
];
static JAPANESE_REPLACEMENTS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"绫地宁宁|綾地寧々|綾地寧寧|四季夏目|四季ナツメ|\.\.\.").unwrap());
pub struct Validated {
    pub admission: huiyu_core::runtime_ports::VoiceAdmission,
    pub settings: Arc<Settings>,
    pub pinned: bool,
    pub voice: String,
    pub profile: Arc<Profile>,
    pub payload: Value,
}
fn field<'a>(input: &'a Value, name: &str, fallback: &'a str) -> &'a str {
    input[name]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or(fallback)
}
fn numeric(value: Option<f64>, default: f64, min: f64, max: f64, round: bool) -> f64 {
    let value = value.filter(|v| v.is_finite()).unwrap_or(default);
    (if round { value.round() } else { value }).clamp(min, max)
}
pub fn engine_changed() -> ApiError {
    ApiError::new(
        409,
        "VOICE_ENGINE_CHANGED",
        "语音方式或声线配置已更改，请核对后重试",
    )
}

/// A queued chat sentence can outlive a settings change in another window.
/// Check the same settings snapshot used by the provider, before dispatch.
pub fn check_engine(input: &Value, settings: &Settings) -> Result<bool> {
    if input
        .get("expectedEngineId")
        .is_some_and(|engine| engine.as_str() != Some(settings.engine.id()))
        || input
            .get("expectedVoiceRevision")
            .is_some_and(|id| id.as_str() != Some(settings.voice_revision.as_str()))
    {
        return Err(engine_changed());
    }
    Ok(input.get("expectedEngineId").is_some() || input.get("expectedVoiceRevision").is_some())
}

pub fn validate(input: &Value, settings: &Arc<Settings>, admission: huiyu_core::runtime_ports::VoiceAdmission) -> Result<Validated> {
    let pinned = check_engine(input, settings)?;
    let voice = field(input, "voice", "");
    let language = field(input, "language", "ja").to_lowercase();
    let raw = field(input, "text", "").trim();
    if !super::config::is_valid_voice_id(voice) {
        return Err(ApiError::new(400, "VOICE_INVALID", "不支持的角色声线"));
    }
    if !["ja", "zh"].contains(&language.as_str()) {
        return Err(ApiError::new(
            400,
            "VOICE_INVALID",
            "语音语言仅支持日语或中文",
        ));
    }
    if raw.is_empty() || raw.encode_utf16().count() > 2000 {
        return Err(ApiError::new(
            400,
            "VOICE_INVALID",
            "台词长度必须在 1—2000 字之间",
        ));
    }
    match settings.engine {
        Engine::Off => {
            return Err(ApiError::new(409, "VOICE_DISABLED", "当前已关闭语音朗读"));
        }
        Engine::System => {
            return Err(ApiError::new(
                409,
                "VOICE_CLIENT_SIDE",
                "当前使用系统朗读，请由桌面端或浏览器直接播放",
            ));
        }
        Engine::OpenAiTts => {
            if !settings.openai.configured() {
                return Err(ApiError::new(
                    409,
                    "VOICE_UNCONFIGURED",
                    "请先在控制室「语音配置」填写语音接口地址与模型",
                ));
            }
            let text = normalize(raw, &language);
            if text.is_empty() {
                return Err(ApiError::new(400, "VOICE_INVALID", "台词规范化后为空"));
            }
            let speed = input["speed"]
                .as_f64()
                .or_else(|| input["speed"].as_str().and_then(|s| s.parse().ok()));
            let payload = json!({
                "model": settings.openai.model,
                "input": text,
                "voice": settings.openai.voice_for(voice),
                "response_format": settings.openai.response_format,
                "speed": numeric(speed, 1.0, 0.25, 4.0, false),
            });
            return Ok(Validated {
                admission,
                settings: Arc::clone(settings),
                pinned,
                voice: voice.into(),
                profile: Arc::new(Profile::default()),
                payload,
            });
        }
        Engine::IrodoriTts => {
            if language != "ja" {
                return Err(super::irodori::unsupported_language());
            }
            let profile = settings.irodori_profiles.get(voice).filter(|p| p.irodori_configured())
                .ok_or_else(|| ApiError::new(409, "VOICE_UNCONFIGURED", "请在语音配置中为该角色明确采用本机日语参考 WAV"))?
                .clone();
            let text = normalize_irodori(raw);
            if text.is_empty() {
                return Err(ApiError::new(400, "VOICE_INVALID", "台词规范化后为空"));
            }
            let speed = input["speed"].as_f64()
                .or_else(|| input["speed"].as_str().and_then(|s| s.parse().ok()));
            let emotion = field(input, "emotion", "neutral").to_lowercase();
            let payload = json!({
                "text": text, "text_lang": "ja",
                "ref_audio_path": profile.reference.ref_audio_path.trim(),
                "emotion": if EMOTIONS.contains(&emotion.as_str()) { emotion.as_str() } else { "neutral" },
                "speed_factor": numeric(speed, 1.0, 0.75, 1.35, false),
                "seed": numeric(profile.seed, 1234.0, 0.0, 2147483647.0, true) as i64,
            });
            return Ok(Validated { admission, settings: Arc::clone(settings), pinned,
                voice: voice.into(), profile, payload });
        }
        Engine::GptSoVits | Engine::GptSoVitsNative | Engine::VoxCpm2 => {}
    }
    let profile = settings
        .profiles
        .get(voice)
        .filter(|profile| {
            profile.configured()
                && (settings.engine != Engine::VoxCpm2 || !profile.lora_weights_path.is_empty())
                && (settings.engine != Engine::GptSoVitsNative
                    || (!profile.gpt_weights_path.is_empty()
                        && !profile.sovits_weights_path.is_empty()))
        })
        .ok_or_else(|| {
            ApiError::new(
                409,
                "VOICE_UNCONFIGURED",
                "该角色尚未配置当前语音引擎的声线和参考音频",
            )
        })?
        .clone();
    let mut emotion = field(input, "emotion", "neutral").to_lowercase();
    if !EMOTIONS.contains(&emotion.as_str()) {
        emotion = "neutral".into();
    }
    let mut reference = field(input, "referenceEmotion", &emotion).to_lowercase();
    if !EMOTIONS.contains(&reference.as_str()) {
        reference = emotion.clone();
    }
    let reference_key = if field(input, "consistency", "adaptive").eq_ignore_ascii_case("locked") {
        &reference
    } else {
        &emotion
    };
    let selected = if language == "ja" {
        profile.references.get(reference_key).or_else(|| {
            let fallback = match reference_key.as_str() {
                "jealous" => "shy",
                "tearful" => "sad",
                "angry" => "serious",
                _ => return None,
            };
            profile.references.get(fallback)
        })
    } else {
        None
    };
    let choose = |name: fn(&super::config::Reference) -> &str| {
        selected
            .map(name)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| name(&profile.reference))
    };
    let text = normalize(raw, &language);
    if text.is_empty() {
        return Err(ApiError::new(400, "VOICE_INVALID", "台词规范化后为空"));
    }
    let prompt_lang = choose(|r| &r.prompt_lang);
    let speed = input["speed"]
        .as_f64()
        .or_else(|| input["speed"].as_str().and_then(|s| s.parse().ok()));
    // cut5 splits on every Japanese comma (`、`), and GPT-SoVITS's TextPreprocessor
    // omits `、` from `splits` and appends `。` to every fragment (`、。`), turning a
    // single sentence into multiple independent T2S calls with 0.3s silences and abrupt
    // emotion shifts. cut2 keeps each sentence (up to ~50+ chars, merging short tails)
    // in one continuous pass while still splitting long scripts at sentence boundaries.
    let mut payload = json!({
        "text": null,
        "text_lang": null,
        "ref_audio_path": choose(|r| &r.ref_audio_path),
        "prompt_lang": if prompt_lang.is_empty() { "ja" } else { prompt_lang },
        "prompt_text": choose(|r| &r.prompt_text),
        "text_split_method": "cut2",
        "batch_size": 1,
        "split_bucket": false,
        "speed_factor": numeric(speed, 1.0, 0.75, 1.35, false),
        "fragment_interval": 0.18,
        "seed": numeric(profile.seed, 1234.0, 0.0, 2147483647.0, true) as i64,
        "top_k": numeric(profile.top_k, 8.0, 1.0, 100.0, true) as i64,
        "top_p": numeric(profile.top_p, 0.8, 0.1, 1.0, false),
        "temperature": numeric(profile.temperature, 0.7, 0.1, 2.0, false),
        "repetition_penalty": 1.35,
        "parallel_infer": false,
        "media_type": "wav",
        "streaming_mode": false
    });
    payload["text"] = text.into();
    payload["text_lang"] = language.into();
    if settings.engine == Engine::VoxCpm2 {
        payload["voice"] = voice.into();
        payload["lora_weights_path"] = profile.lora_weights_path.clone().into();
    }
    Ok(Validated {
        admission,
        settings: Arc::clone(settings),
        pinned,
        voice: voice.into(),
        profile,
        payload,
    })
}

/// Preserve Irodori's Japanese expressive punctuation (`（）`, `～`, `！？`, `♡`,
/// `♪`, `☆`, `///`, `ww`, kaomoji) without NFKC flattening fullwidth symbols.
pub fn normalize_irodori(raw: &str) -> String {
    normalize_chars(raw.chars(), "ja")
}

pub fn normalize(raw: &str, language: &str) -> String {
    normalize_chars(raw.nfkc(), language)
}

fn normalize_chars<I: Iterator<Item = char>>(chars: I, language: &str) -> String {
    let mut text = String::new();
    let mut space = false;
    // U+30FB is a silent emphasis separator that the Windows Japanese tokenizer
    // cannot log through its GBK console. Remove this workaround only after the
    // installed engine logs/tokenizes it successfully with UTF-8 end to end.
    for ch in chars {
        if matches!(ch, '\0'..='\u{8}' | '\u{b}' | '\u{c}' | '\u{e}'..='\u{1f}' | '\u{7f}' | '\u{200b}'..='\u{200d}' | '\u{feff}' | '\u{30fb}')
        {
            continue;
        }
        if ch == '\n' {
            while text.ends_with(char::is_whitespace) {
                text.pop();
            }
            if !text.is_empty()
                && !matches!(
                    text.chars().last(),
                    Some('。' | '！' | '？' | '!' | '?' | '…')
                )
            {
                while matches!(text.chars().last(), Some('、' | '，' | ',')) {
                    text.pop();
                }
                if !text.is_empty() {
                    text.push('。');
                }
            }
            space = true;
        } else if ch == ' ' || ch == '\t' {
            if !space {
                text.push(' ');
            }
            space = true;
        } else if ch == '。' && text.ends_with('。') {
            space = false;
        } else {
            text.push(ch);
            space = false;
        }
    }
    let leading = text.len() - text.trim_start().len();
    if leading > 0 {
        drop(text.drain(..leading));
    }
    text.truncate(text.trim_end().len());
    if language == "ja" {
        // Patterns neither overlap nor produce another pattern, so one pass
        // preserves the previous ordered replacements.
        if let Cow::Owned(replaced) =
            JAPANESE_REPLACEMENTS.replace_all(&text, |matched: &regex::Captures<'_>| match &matched
                [0]
            {
                "绫地宁宁" | "綾地寧々" | "綾地寧寧" => "あやち ねね",
                "四季夏目" | "四季ナツメ" => "しき なつめ",
                _ => "……",
            })
        {
            text = replaced;
        }
        if text.contains("、。") {
            text = text.replace("、。", "。");
        }
        if text.contains("，。") {
            text = text.replace("，。", "。");
        }
        if matches!(text.chars().last(), Some('、' | '，' | ',')) {
            while matches!(text.chars().last(), Some('、' | '，' | ',')) {
                text.pop();
            }
            if !text.is_empty() {
                text.push('。');
            }
        }
    }
    text
}

pub fn pcm_wave_header(rate: u32) -> Vec<u8> {
    let mut wave = Vec::with_capacity(44);
    wave.extend_from_slice(b"RIFF");
    wave.extend_from_slice(&36u32.to_le_bytes());
    wave.extend_from_slice(b"WAVEfmt ");
    wave.extend_from_slice(&16u32.to_le_bytes());
    wave.extend_from_slice(&1u16.to_le_bytes());
    wave.extend_from_slice(&1u16.to_le_bytes());
    wave.extend_from_slice(&rate.to_le_bytes());
    wave.extend_from_slice(&(rate * 2).to_le_bytes());
    wave.extend_from_slice(&2u16.to_le_bytes());
    wave.extend_from_slice(&16u16.to_le_bytes());
    wave.extend_from_slice(b"data");
    wave.extend_from_slice(&0u32.to_le_bytes());
    wave
}
