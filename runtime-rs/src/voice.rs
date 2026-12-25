pub(crate) use huiyu_voice::{config, irodori, native, payload, voxcpm, voxcpm_native};
mod irodori_assets;
pub(crate) use config::{is_valid_voice_id, profile_configured, tools_root};
mod http;
pub use http::router;
pub(crate) mod muse;
mod queue;
mod speech;
use huiyu_chat::chat::stream::speculative_voice::{SpeculativeVoiceRequest, VoiceSink};
pub(crate) use speech::pcm_video_frames;

use crate::{
    AppState,
    config::Config,
    error::{ApiError, Result},
    upstream::{HealthProbes, LocalUpstream},
};
use config::Settings;
use huiyu_core::runtime_ports::VoiceAdmission;
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
use tokio::time::Instant as Deadline;
use tokio_util::sync::CancellationToken;

const VOXCPM_COLD_TIMEOUT: Duration = Duration::from_secs(390);
pub(crate) const MUSE_TRANSPORT_TIMEOUT: Duration =
    Duration::from_secs(VOXCPM_COLD_TIMEOUT.as_secs() + 10);

pub struct VoiceService {
    speech: Arc<speech::Speech>,
    shutdown: CancellationToken,
    probes: Arc<HealthProbes>,
}

#[derive(Default)]
pub(crate) struct ChannelSpeech<'a> {
    pub japanese: Option<&'a str>,
    pub emotion: Option<&'a str>,
    pub reference_emotion: Option<&'a str>,
    pub consistency: Option<&'a str>,
    pub speed: Option<f64>,
}

pub(crate) use huiyu_chat::chat::is_kana;

impl VoiceService {
    pub fn new(config: &Config, shutdown: CancellationToken, speculative: Arc<huiyu_core::speculative::SpeculativeCoordinator>) -> Self {
        Self::with_settings(Settings::load(config), shutdown, speculative)
    }
    fn with_settings(settings: Settings, shutdown: CancellationToken, speculative: Arc<huiyu_core::speculative::SpeculativeCoordinator>) -> Self {
        let settings = Arc::new(settings);
        let transport = LocalUpstream::new();
        let probes = HealthProbes::new(transport.clone(), shutdown.clone());
        let speech = speech::Speech::new(
            settings,
            transport,
            shutdown.clone(),
            probes.clone(),
            Some(speculative),
        );
        Self {
            speech,
            shutdown,
            probes,
        }
    }
    pub(crate) fn local_inference_running(&self) -> bool {
        self.speech.queue.local_running()
    }
    pub fn queue_status(&self) -> Value {
        let queue = self.speech.queue.status();
        json!({"running": queue["active"].as_u64().unwrap_or(0) > 0, "pending": queue["pending"]})
    }
    pub(crate) fn health_probes(&self) -> &Arc<HealthProbes> {
        &self.probes
    }
    pub async fn close(&self) {
        self.shutdown.cancel();
        self.speech.close();
        self.speech.native.close().await;
        self.speech.voxcpm.close().await;
        self.speech.irodori.close().await;
        self.probes.close().await;
    }
    pub(crate) fn speculative_native_available(&self) -> bool {
        match self.speech.current_settings().engine {
            config::Engine::VoxCpm2 => self.speech.voxcpm.native_available(),
            config::Engine::GptSoVitsNative => self.speech.native.zero_python_available(),
            config::Engine::IrodoriTts => self.speech.irodori.available(),
            _ => false,
        }
    }
    pub(crate) fn cancel_speculative(&self, session_id: Option<&str>) {
        self.speech.cancel_speculative(session_id);
    }
    pub(crate) fn reload(&self, config: &Config) {
        let mut next = Settings::load(config);
        let previous = self.speech.current_settings();
        // A no-op save must not invalidate queued playback or a manual replay.
        if previous.engine == next.engine
            && previous.tts_host == next.tts_host
            && previous.openai == next.openai
            && previous.profiles == next.profiles
            && previous.irodori_profiles == next.irodori_profiles
        {
            next.voice_revision = previous.voice_revision.clone();
        }
        self.speech.update_settings(Arc::new(next));
        self.probes.invalidate();
    }
    pub(crate) fn engine_id(&self) -> &'static str {
        self.speech.current_settings().engine.id()
    }
    pub(crate) fn speech_requires_japanese(&self) -> bool {
        self.speech.current_settings().needs_translation()
    }
    pub(crate) fn openai_configured(&self) -> bool {
        self.speech.current_settings().openai.configured()
    }
    pub(crate) fn native_files_present(&self) -> bool {
        self.speech.native.files_present()
    }

    pub(crate) fn resolve_catalog_voice(&self, catalog_id: &str) -> Option<String> {
        self.speech
            .current_settings()
            .resolve_voice_for_catalog(catalog_id)
    }
    pub(crate) async fn test_openai_tts(
        &self,
        base_url: &str,
        api_key: &str,
        model: &str,
        voice: &str,
        response_format: &str,
        text: &str,
    ) -> Result<(Vec<u8>, String)> {
        let mut settings = Settings {
            voice_revision: String::new(),
            engine: config::Engine::OpenAiTts,
            tts_host: self.speech.current_settings().tts_host.clone(),
            openai: config::OpenAiTtsConfig {
                base_url: base_url.trim().trim_end_matches('/').to_owned(),
                api_key: api_key.trim().to_owned(),
                model: model.trim().to_owned(),
                voice_nene: voice.trim().to_owned(),
                voice_natsume: voice.trim().to_owned(),
                default_voice: voice.trim().to_owned(),
                response_format: response_format.to_owned(),
            },
            profiles: Default::default(),
            irodori_profiles: Default::default(),
            native_python: Default::default(),
            native_source: Default::default(),
            native_config: Default::default(),
            native_script: Default::default(),
            native_temp: Default::default(),
            native_log: Default::default(),
            voxcpm_app_root: Default::default(),
            voxcpm_ai_root: Default::default(),
            voxcpm_model_dir: Default::default(),
            voxcpm_native_log: Default::default(),
        };
        if !settings.openai.configured() {
            return Err(ApiError::invalid("请填写语音接口地址和模型名称"));
        }
        if settings.openai.response_format.is_empty() {
            settings.openai.response_format = "mp3".into();
        }
        let settings = Arc::new(settings);
        let validated = payload::validate(
            &json!({"voice":"nene","language":"zh","text":text}),
            &settings,
            None, // This diagnostic only tests the cloud TTS provider.
        )?;
        let deadline = Deadline::now() + Duration::from_secs(25);
        self.speech
            .synthesize_openai(&settings, &validated.payload, deadline)
            .await
    }
    pub(crate) fn native_selected(&self) -> bool {
        self.speech.current_settings().engine == config::Engine::GptSoVitsNative
    }
    pub(crate) fn irodori_selected(&self) -> bool {
        self.speech.current_settings().engine == config::Engine::IrodoriTts
    }
    pub(crate) fn irodori_ready(&self) -> bool { self.speech.irodori.ready() }
    pub(crate) fn irodori_status(&self) -> Value { self.speech.irodori.status() }
    pub(crate) async fn probe_irodori(&self) -> Result<()> {
        self.speech.irodori.probe(Deadline::now() + irodori::COLD_BUDGET).await
    }
    pub(crate) async fn release_voxcpm_after_irodori_switch(&self) -> Result<()> {
        if self.irodori_selected() && self.voxcpm_ready() {
            let _idle = self.speech.queue.acquire_idle_preempting(Duration::from_millis(900)).await?;
            if self.irodori_selected() {
                self.speech.voxcpm.retire().await?;
            }
        }
        Ok(())
    }
    pub(crate) async fn retire_irodori(&self) -> Result<()> {
        self.speech.irodori.invalidate_requests();
        self.speech.irodori.retire().await
    }
    pub(crate) fn voxcpm_selected(&self) -> bool {
        self.speech.current_settings().engine == config::Engine::VoxCpm2
    }
    pub(crate) fn voxcpm_files_present(&self) -> bool {
        self.speech.voxcpm.files_present()
    }
    pub(crate) fn voxcpm_ready(&self) -> bool {
        self.speech.voxcpm.ready()
    }
    pub(crate) fn voxcpm_native_ready(&self) -> bool {
        self.speech.voxcpm.native_ready()
    }
    pub(crate) fn voxcpm_coexist_kind(&self) -> crate::control::VoiceCoexistKind {
        self.speech.voxcpm.coexist_kind()
    }
    pub(crate) fn native_ready(&self) -> bool {
        self.speech.native.ready()
    }
    pub(crate) async fn retire_native(&self) -> Result<()> {
        self.speech.cancel_speculative(None);
        if self.native_selected() || self.native_ready() {
            let idle = Arc::new(
                self.speech
                    .queue
                    .acquire_idle_preempting(Duration::from_millis(900))
                    .await?,
            );
            self.speech.native.retire(idle).await?;
        }
        if self.voxcpm_selected() || self.voxcpm_ready() {
            let _idle = self
                .speech
                .queue
                .acquire_idle_preempting(Duration::from_millis(900))
                .await?;
            self.speech.voxcpm.retire().await?;
        }
        if self.irodori_selected() || self.irodori_ready() {
            let _idle = self
                .speech
                .queue
                .acquire_idle_preempting(Duration::from_millis(900))
                .await?;
            self.retire_irodori().await?;
        }
        Ok(())
    }
    pub(crate) async fn start_voxcpm(&self, admission: VoiceAdmission) -> Result<()> {
        let settings = self.speech.current_settings();
        let voice = settings
            .voice_ids()
            .into_iter()
            .find(|id| {
                settings
                    .profiles
                    .get(id)
                    .is_some_and(|profile| profile.voxcpm_files_present())
            })
            .ok_or_else(|| {
                ApiError::new(
                    409,
                    "VOICE_UNCONFIGURED",
                    "请先为角色配置 VoxCPM2 LoRA 权重与参考音频",
                )
            })?;
        let value = payload::validate(&json!({"voice":voice,"text":"準備"}), &settings, admission)?;
        self.speech
            .prepare(&value, Deadline::now() + VOXCPM_COLD_TIMEOUT)
            .await
    }
    pub(crate) async fn start_native(&self, admission: VoiceAdmission) -> Result<()> {
        let settings = self.speech.current_settings();
        let voice = settings
            .voice_ids()
            .into_iter()
            .find(|id| {
                settings.profiles.get(id).is_some_and(|profile| {
                    profile.configured()
                        && !profile.gpt_weights_path.is_empty()
                        && !profile.sovits_weights_path.is_empty()
                })
            })
            .ok_or_else(|| ApiError::new(409, "VOICE_UNCONFIGURED", "请先配置角色声线"))?;
        let value = payload::validate(&json!({"voice":voice,"text":"準備"}), &settings, admission)?;
        self.speech
            .prepare(&value, Deadline::now() + Duration::from_secs(200))
            .await
    }
    fn running(&self, state: &AppState) -> Result<()> {
        state.host.check_running()?;
        if self.shutdown.is_cancelled() {
            return Err(queue::cancelled());
        }
        Ok(())
    }

    pub(crate) async fn synthesize_channel_mp3(
        &self,
        state: &AppState,
        text: &str,
        voice: &str,
        options: ChannelSpeech<'_>,
        cancel: &CancellationToken,
    ) -> Result<axum::body::Bytes> {
        self.running(state)?;
        let settings = self.speech.current_settings();
        let raw: String = if settings.engine == config::Engine::IrodoriTts {
            text.trim().to_owned()
        } else {
            text.trim().chars().take(500).collect()
        };
        if raw.is_empty() {
            return Err(ApiError::invalid("语音台词不能为空"));
        }
        match settings.engine {
            config::Engine::Off => {
                return Err(ApiError::new(
                    409,
                    "VOICE_DISABLED",
                    "语音功能已关闭，请先在控制面板「语音设置」启用云端语音接口或本机角色语音。",
                ));
            }
            config::Engine::System => {
                return Err(ApiError::new(
                    409,
                    "VOICE_CLIENT_SIDE",
                    "QQ 语音不支持浏览器系统朗读，请在控制面板「语音设置」改用云端语音接口或本机角色语音。",
                ));
            }
            config::Engine::OpenAiTts if !settings.openai.configured() => {
                return Err(ApiError::new(
                    409,
                    "VOICE_UNCONFIGURED",
                    "请先在控制面板「语音设置」填好云端语音接口与模型。",
                ));
            }
            _ => {}
        }
        let emotion = options
            .emotion
            .filter(|value| payload::EMOTIONS.contains(value))
            .unwrap_or("neutral");
        let reference_emotion = options
            .reference_emotion
            .filter(|value| emotion != "neutral" && payload::EMOTIONS.contains(value))
            .unwrap_or(emotion);
        let consistency = options
            .consistency
            .filter(|value| *value == "adaptive")
            .unwrap_or("locked");
        let deadline = Deadline::now() + self.speech.timeout_for(settings.engine, 120);
        let work = async {
            let started = Deadline::now();
            let (spoken, language, source) = if settings.needs_translation() {
                let kana_count = raw.chars().filter(|&ch| is_kana(ch)).count();
                let all_kana =
                    kana_count > 0 && raw.chars().all(|ch| !ch.is_alphabetic() || is_kana(ch));
                let japanese = options
                    .japanese
                    .map(str::trim)
                    .filter(|text| text.chars().any(is_kana));
                if let Some(japanese) = japanese {
                    let japanese = if settings.engine == config::Engine::IrodoriTts {
                        japanese.to_owned()
                    } else { japanese.chars().take(500).collect() };
                    (japanese, "ja", "chat")
                } else if kana_count >= 3 || all_kana {
                    (raw, "ja", "input")
                } else if settings.engine == config::Engine::IrodoriTts {
                    return Err(irodori::unsupported_language());
                } else if let Some(chat) = state.chat.as_ref() {
                    let translated = chat
                        .translate_zh_ja(state, &raw, None, true, cancel.child_token())
                        .await?;
                    (translated, "ja", "chat-ai")
                } else {
                    (raw, "zh", "input")
                }
            } else {
                (raw, "zh", "input")
            };
            let resolved_emotion = if settings.engine == config::Engine::IrodoriTts && emotion == "neutral" {
                huiyu_chat::chat::stream::infer_irodori_cue_emotion(&spoken).unwrap_or(emotion)
            } else {
                emotion
            };
            let value = payload::validate(
                &json!({
                    "text": spoken,
                    "voice": voice,
                    "language": language,
                    "emotion": resolved_emotion,
                    "referenceEmotion": if reference_emotion == "neutral" { resolved_emotion } else { reference_emotion },
                    "consistency": consistency,
                    "speed": options.speed,
                }),
                &settings,
                state.voice_admission(),
            )?;
            let speech_started = Deadline::now();
            let (bytes, mime, cached) = self.speech.buffered(value, deadline).await?;
            let audio = muse::encode_mp3(bytes, &mime).await?;
            let reference = if consistency == "adaptive" {
                emotion
            } else {
                reference_emotion
            };
            eprintln!(
                "QQ 语音已合成：voice={voice} emotion={emotion} reference={reference} source={source} cached={cached} prepare_ms={} speech_ms={}",
                (speech_started - started).as_millis(),
                speech_started.elapsed().as_millis(),
            );
            Ok(audio)
        };
        tokio::select! {
            biased;
            _ = cancel.cancelled() => Err(ApiError::new(499, "ABORT_ERR", "语音合成已停止")),
            _ = self.shutdown.cancelled() => Err(queue::cancelled()),
            result = tokio::time::timeout_at(deadline, work) => result
                .map_err(|_| ApiError::new(504, "VOICE_TIMEOUT", "语音合成超时，请稍后重试"))?,
        }
    }
}

struct RequestVoiceSink {
    voice: Arc<VoiceService>,
    admission: VoiceAdmission,
}
impl VoiceService {
    pub(crate) fn request_sink(self: &Arc<Self>, admission: VoiceAdmission) -> Arc<dyn VoiceSink> {
        Arc::new(RequestVoiceSink { voice: self.clone(), admission })
    }
}
impl VoiceSink for RequestVoiceSink {
    fn try_speculate_first_sentence(
        &self,
        req: SpeculativeVoiceRequest,
        stream_cancel: CancellationToken,
    ) {
        self.voice.speech
            .try_speculate_first_sentence(req, stream_cancel, self.admission.clone());
    }

    fn cancel_speculative(&self, session_id: Option<&str>) {
        self.voice.cancel_speculative(session_id);
    }
}
