mod collect;
mod local;
mod providers;
mod streaming;
use huiyu_media::wave;
pub(crate) use wave::pcm_video_frames;

use super::{
    config::{Engine, Settings},
    payload::Validated,
    queue::{Queue, Reservation, cancelled, remaining, speech_timeout},
};
use crate::{
    error::{ApiError, Result},
    upstream::{HealthProbes, LocalUpstream},
};
use axum::{body::Bytes, response::Response};
use futures_util::StreamExt;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, VecDeque},
    io::{BufWriter, Write},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::watch;
use tokio::time::Instant as Deadline;
use tokio_util::sync::CancellationToken;

const SPECULATIVE_TTL: Duration = Duration::from_secs(30);

use super::SpeculativeVoiceRequest;

struct ReadySpeculative {
    key: String,
    epoch: u64,
    session_id: Option<String>,
    created_at: Instant,
    audio: CachedAudio,
}

struct InFlightSpeculative {
    key: String,
    epoch: u64,
    session_id: Option<String>,
    cancel: CancellationToken,
    sender: Arc<watch::Sender<Option<Option<CachedAudio>>>>,
}

#[derive(Default)]
struct SpeculativeAudioStore {
    ready: Option<ReadySpeculative>,
    in_flight: Option<InFlightSpeculative>,
}

type SharedResult = std::result::Result<(Bytes, String), (u16, String, String)>;
// Only request-owned receivers count as consumers. The cache retains a sender,
// so an abandoned whole-clip request can release its queue slot.
type Flight = Arc<watch::Sender<Option<SharedResult>>>;
// Completed audio is identified by its settings revision and payload. Work
// still waiting for a permit must also share the same dispatch precondition.
#[derive(Clone, PartialEq, Eq, Hash)]
struct FlightKey {
    audio: String,
    pinned: bool,
}
struct Subscriber {
    receiver: Option<watch::Receiver<Option<SharedResult>>>,
    flight: Flight,
    cache: Arc<Mutex<AudioCache>>,
    key: FlightKey,
}
impl Drop for Subscriber {
    fn drop(&mut self) {
        // Serialize the last receiver's drop with new subscriptions. Otherwise
        // a caller could join between closed() firing and flight removal.
        let mut cache = self.cache.lock().unwrap();
        drop(self.receiver.take());
        if self.flight.is_closed()
            && cache
                .flights
                .get(&self.key)
                .is_some_and(|current| Arc::ptr_eq(current, &self.flight))
        {
            cache.flights.remove(&self.key);
        }
    }
}
const AUDIO_LIMIT: usize = 128 * 1024 * 1024;
#[derive(Default)]
struct Active {
    revision: String,
    gpt: String,
    sovits: String,
    voice: String,
    #[allow(dead_code)]
    lora: String,
}
#[derive(Default)]
struct AudioCache {
    entries: VecDeque<(String, CachedAudio)>,
    bytes: usize,
    flights: HashMap<FlightKey, Flight>,
}
#[derive(Clone)]
struct CachedAudio {
    bytes: Bytes,
    content_type: String,
    pcm: Option<(std::ops::Range<usize>, u32)>,
}
pub(super) struct Speech {
    settings: std::sync::RwLock<Arc<Settings>>,
    pub(super) queue: Queue,
    transport: LocalUpstream,
    http_client: crate::http_client::DynamicClient,
    cancel: CancellationToken,
    active: Mutex<Active>,
    cache: Arc<Mutex<AudioCache>>,
    speculative_store: Arc<Mutex<SpeculativeAudioStore>>,
    speculative: Option<Arc<crate::speculative::SpeculativeCoordinator>>,
    probes: Arc<HealthProbes>,
    pub(super) native: Arc<super::native::Native>,
    pub(super) voxcpm: Arc<super::voxcpm::VoxCpm>,
    pub(super) irodori: Arc<super::irodori::Irodori>,
}
impl Speech {
    pub fn new(
        settings: Arc<Settings>,
        transport: LocalUpstream,
        cancel: CancellationToken,
        probes: Arc<HealthProbes>,
        speculative: Option<Arc<crate::speculative::SpeculativeCoordinator>>,
    ) -> Arc<Self> {
        let queue = Queue::new(settings.engine.id());
        let native = super::native::Native::new(&settings, cancel.child_token());
        let voxcpm = super::voxcpm::VoxCpm::new(&settings, cancel.child_token());
        let irodori = super::irodori::Irodori::new(
            settings.voxcpm_ai_root.clone(),
            super::irodori_assets::IrodoriAssets::new(&settings.voxcpm_ai_root),
            cancel.child_token(),
            settings.voice_revision.clone(),
        );
        let http_client = crate::http_client::DynamicClient::try_new(|b| {
            b.connect_timeout(Duration::from_secs(15)).build()
        })
        .expect("Initialize cloud voice HTTP client");
        Arc::new(Self {
            settings: std::sync::RwLock::new(settings),
            transport,
            http_client,
            cancel,
            queue,
            active: Mutex::new(Active::default()),
            cache: Arc::new(Mutex::new(AudioCache::default())),
            speculative_store: Arc::new(Mutex::new(SpeculativeAudioStore::default())),
            speculative,
            probes,
            native,
            voxcpm,
            irodori,
        })
    }
    pub(super) fn speculative_coordinator(&self) -> Option<Arc<crate::speculative::SpeculativeCoordinator>> {
        self.speculative.clone()
    }
    pub fn cancel_speculative(&self, session_id: Option<&str>) {
        let mut cancelled_flight = false;
        {
            let mut store = self.speculative_store.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(flight) = store.in_flight.as_ref() {
                if session_id.is_none() || flight.session_id.as_deref() == session_id {
                    flight.cancel.cancel();
                    let _ = flight.sender.send(Some(None));
                    store.in_flight = None;
                    cancelled_flight = true;
                }
            }
            if let Some(ready) = store.ready.as_ref() {
                if session_id.is_none() || ready.session_id.as_deref() == session_id {
                    store.ready = None;
                }
            }
        }
        if cancelled_flight || session_id.is_none() {
            self.queue.preempt_speculative();
        }
    }
    pub fn try_speculate_first_sentence(
        self: &Arc<Self>,
        req: SpeculativeVoiceRequest,
        stream_cancel: CancellationToken,
        admission: huiyu_core::runtime_ports::VoiceAdmission,
    ) {
        let coordinator = self.speculative_coordinator();
        if self.cancel.is_cancelled() || stream_cancel.is_cancelled() {
            return;
        }
        let settings = self.current_settings();
        // Strictly restrict speculative synthesis to local zero-Python native engines
        // (Irodori-TTS, VoxCPM2, or zero-Python GPT-SoVITS). Never trigger cloud/paid TTS providers.
        let use_voxcpm = settings.engine == Engine::VoxCpm2 && self.voxcpm.native_available();
        let use_gsv_native =
            settings.engine == Engine::GptSoVitsNative && self.native.zero_python_available();
        let use_irodori = settings.engine == Engine::IrodoriTts && self.irodori.available();
        if !use_voxcpm && !use_gsv_native && !use_irodori {
            if let Some(coord) = coordinator.as_ref() {
                coord.record_skip(crate::speculative::SpeculativeLane::Voice, "non_local_native");
            }
            return;
        }
        let input = json!({
            "voice": req.voice,
            "text": req.text,
            "language": req.language,
            "emotion": req.emotion,
            "referenceEmotion": req.reference_emotion,
            "consistency": req.consistency,
            "speed": req.speed,
        });
        let Ok(value) = super::payload::validate(&input, &settings, admission) else {
            if let Some(coord) = coordinator.as_ref() {
                coord.record_skip(crate::speculative::SpeculativeLane::Voice, "invalid_payload");
            }
            return;
        };
        if use_gsv_native
            && super::native::resolve_voice_onnx_dir(
                &value.profile.sovits_weights_path,
                &value.profile.gpt_weights_path,
            )
            .is_none()
        {
            if let Some(coord) = coordinator.as_ref() {
                coord.record_skip(crate::speculative::SpeculativeLane::Voice, "gsv_onnx_missing");
            }
            return;
        }
        let mut key = self.cache_key(&value);
        if use_gsv_native {
            key.insert_str(0, "pcm:");
        }
        if self.cached_audio(&key).is_some() {
            if let Some(coord) = coordinator.as_ref() {
                coord.record_skip(crate::speculative::SpeculativeLane::Voice, "already_cached");
            }
            return;
        }
        {
            let store = self.speculative_store.lock().unwrap_or_else(|e| e.into_inner());
            if store.ready.as_ref().is_some_and(|r| r.key == key && r.created_at.elapsed() <= SPECULATIVE_TTL)
                || store.in_flight.as_ref().is_some_and(|f| f.key == key && !f.cancel.is_cancelled())
            {
                return;
            }
        }
        let scope = crate::speculative::SpeculativeScope {
            account_id: req.account_id.clone(),
            session_id: req.session_id.clone(),
            character_id: req.character_id.clone(),
            fingerprint: key.clone(),
        };
        let (lease, token, epoch) = if let Some(coord) = coordinator.as_ref() {
            let lease = coord.admit(
                crate::speculative::SpeculativeLane::Voice,
                scope.clone(),
                &stream_cancel,
            );
            let token = lease.token().clone();
            let epoch = lease.epoch();
            (Some(lease), token, epoch)
        } else {
            (None, stream_cancel.child_token(), 0)
        };
        let Some(spec_permit) = self.queue.try_enter_speculative(&token) else {
            if let Some(lease) = lease {
                lease.mark_skipped("voice_queue_busy");
            }
            return;
        };
        let (sender, _) = watch::channel(None);
        let sender = Arc::new(sender);
        {
            let mut store = self.speculative_store.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(prev) = store.in_flight.take() {
                prev.cancel.cancel();
                let _ = prev.sender.send(Some(None));
            }
            store.ready = None;
            store.in_flight = Some(InFlightSpeculative {
                key: key.clone(),
                epoch,
                session_id: req.session_id.clone(),
                cancel: token.clone(),
                sender: sender.clone(),
            });
        }
        let speech = self.clone();
        let session_id = req.session_id;
        tokio::spawn(async move {
            let _permit = spec_permit;
            let deadline = Deadline::now() + Duration::from_secs(if use_irodori { 35 } else { 20 });
            let synth = if use_voxcpm {
                speech
                    .voxcpm
                    .synthesize_speculative_native(&value, &_permit.permit, &token, deadline)
                    .await
            } else if use_irodori {
                speech
                    .irodori
                    .synthesize_speculative(&value, &_permit.permit, &token, deadline)
                    .await
            } else {
                speech
                    .native
                    .synthesize_speculative(&value, &_permit.permit, &token, deadline)
                    .await
            };
            let mut produced: Option<CachedAudio> = None;
            if let Ok(Some((pcm, rate))) = synth
                && !token.is_cancelled()
                && !speech.cancel.is_cancelled()
            {
                let mut captured = super::payload::pcm_wave_header(rate);
                captured.extend_from_slice(&pcm);
                if let Some((data, pcm_rate)) = wave::finish(&mut captured) {
                    let cached = CachedAudio {
                        bytes: Bytes::from(captured.into_boxed_slice()),
                        content_type: "audio/wav".into(),
                        pcm: pcm_rate.map(|r| (data, r)),
                    };
                    let admitted = lease.as_ref().is_none()
                        || speech
                            .speculative_coordinator()
                            .is_none_or(|c| c.is_epoch_current(crate::speculative::SpeculativeLane::Voice, epoch));
                    if admitted {
                        produced = Some(cached);
                    }
                }
            }
            let accepted = match (&produced, lease) {
                (Some(_), Some(lease)) => lease.mark_ready(scope),
                (Some(_), None) => true,
                (None, Some(lease)) => {
                    if token.is_cancelled() {
                        lease.mark_cancelled("preempted_or_cancelled");
                    } else {
                        lease.mark_skipped("vram_or_worker_unavailable");
                    }
                    false
                }
                (None, None) => false,
            };
            let final_audio = if accepted { produced } else { None };
            {
                let mut store = speech.speculative_store.lock().unwrap_or_else(|e| e.into_inner());
                if store
                    .in_flight
                    .as_ref()
                    .is_some_and(|f| Arc::ptr_eq(&f.sender, &sender))
                {
                    store.in_flight = None;
                }
                if let Some(audio) = final_audio.clone() {
                    store.ready = Some(ReadySpeculative {
                        key: key.clone(),
                        epoch,
                        session_id,
                        created_at: Instant::now(),
                        audio,
                    });
                }
            }
            let _ = sender.send(Some(final_audio));
        });
    }
    async fn take_or_join_speculative(
        &self,
        key: &str,
        deadline: Deadline,
    ) -> Option<(CachedAudio, &'static str)> {
        let coordinator = self.speculative_coordinator();
        let epoch_valid = |epoch: u64| {
            coordinator.as_ref().is_none_or(|c| {
                c.is_epoch_current(crate::speculative::SpeculativeLane::Voice, epoch)
            })
        };
        let joined_rx = {
            let mut store = self.speculative_store.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(ready) = store.ready.as_ref() {
                if ready.key == key && ready.created_at.elapsed() <= SPECULATIVE_TTL && epoch_valid(ready.epoch) {
                    let ready = store.ready.take().unwrap();
                    drop(store);
                    Self::remember_into(&self.cache, key.to_owned(), ready.audio.clone(), &self.cancel, deadline);
                    if let Some(coord) = coordinator.as_ref() {
                        coord.record_consume(crate::speculative::SpeculativeLane::Voice, false);
                        coord.record_voice_latency(0, 0, "hit");
                    }
                    return Some((ready.audio, "hit"));
                }
            }
            if let Some(flight) = store.in_flight.as_ref() {
                if flight.key == key && !flight.cancel.is_cancelled() && epoch_valid(flight.epoch) {
                    Some((flight.sender.subscribe(), flight.epoch))
                } else {
                    // Different sentence or stale flight: immediately preempt!
                    flight.cancel.cancel();
                    let _ = flight.sender.send(Some(None));
                    store.in_flight = None;
                    store.ready = None;
                    None
                }
            } else {
                None
            }
        };
        if let Some((mut rx, epoch)) = joined_rx {
            let wait_started = Instant::now();
            loop {
                if let Some(outcome) = rx.borrow().clone() {
                    if let Some(audio) = outcome
                        && epoch_valid(epoch)
                    {
                        {
                            let mut store = self.speculative_store.lock().unwrap_or_else(|e| e.into_inner());
                            if store.ready.as_ref().is_some_and(|r| r.key == key) {
                                store.ready = None;
                            }
                        }
                        Self::remember_into(&self.cache, key.to_owned(), audio.clone(), &self.cancel, deadline);
                        if let Some(coord) = coordinator.as_ref() {
                            coord.record_consume(crate::speculative::SpeculativeLane::Voice, true);
                            coord.record_voice_latency(wait_started.elapsed().as_millis() as u64, 0, "inflight-hit");
                        }
                        return Some((audio, "inflight-hit"));
                    }
                    break;
                }
                tokio::select! {
                    biased;
                    _ = self.cancel.cancelled() => return None,
                    _ = tokio::time::sleep_until(deadline) => return None,
                    res = rx.changed() => {
                        if res.is_err() {
                            break;
                        }
                    }
                }
            }
        }
        // Any non-matching speculative task must be preempted immediately before entering foreground queue.
        if let Some(coord) = coordinator.as_ref() {
            coord.preempt_lane(crate::speculative::SpeculativeLane::Voice, "foreground_tts");
        }
        self.queue.preempt_speculative();
        None
    }
    pub fn current_settings(&self) -> Arc<Settings> {
        self.settings.read().unwrap().clone()
    }
    // A request that waited for a permit must still refer to the active
    // profile. The provider then uses the original immutable snapshot.
    fn check_dispatch(&self, value: &Validated) -> Result<()> {
        if (value.pinned || value.settings.engine == Engine::IrodoriTts)
            && self.current_settings().voice_revision != value.settings.voice_revision
        {
            return Err(super::payload::engine_changed());
        }
        Ok(())
    }
    // A late activation can complete after update_settings cleared active.
    // It names the old worker, even when the next host uses identical paths.
    fn record_active(&self, value: &Validated) {
        *self.active.lock().unwrap() = Active {
            revision: value.settings.voice_revision.clone(),
            voice: value.voice.clone(),
            gpt: value.profile.gpt_weights_path.clone(),
            sovits: value.profile.sovits_weights_path.clone(),
            lora: value.profile.lora_weights_path.clone(),
        };
    }
    fn active_voice(&self, settings: &Settings) -> String {
        let active = self.active.lock().unwrap();
        if active.revision == settings.voice_revision {
            active.voice.clone()
        } else {
            String::new()
        }
    }
    pub fn update_settings(&self, next: Arc<Settings>) {
        self.native.update_paths(&next);
        self.voxcpm.update_paths(&next);
        self.irodori.apply_revision(&next.voice_revision);
        *self.settings.write().unwrap() = next;
        self.close();
        *self.active.lock().unwrap() = Active::default();
    }
    pub async fn status_observed(&self, fresh: bool) -> Value {
        let settings = self.current_settings();
        let mut status = self.status_for(&settings, fresh).await;
        if !matches!(settings.engine, Engine::System | Engine::Off) {
            status["voiceRevision"] = json!(settings.voice_revision);
        }
        status
    }
    pub(super) async fn status_for(&self, settings: &Settings, fresh: bool) -> Value {
        if settings.engine == Engine::IrodoriTts {
            return self.irodori_status(settings);
        }
        let voice_ids = settings.voice_ids();
        let voice_labels = settings.voice_labels();
        let voice_catalog_map = settings.voice_catalog_map();
        let voices_map = |enabled_for: &dyn Fn(&str) -> bool| -> serde_json::Map<String, Value> {
            voice_ids
                .iter()
                .map(|id| (id.clone(), Value::Bool(enabled_for(id))))
                .collect()
        };
        match settings.engine {
            Engine::Off => {
                return json!({
                    "online": false,
                    "engine": settings.engine.label(),
                    "engineId": settings.engine.id(),
                    "needsTranslation": false,
                    "streamingPcm": false,
                    "voices": voices_map(&|_| false),
                    "voiceLabels": voice_labels,
                    "voiceCatalogMap": voice_catalog_map,
                    "activeVoice": "",
                    "queue": self.queue.status()
                });
            }
            Engine::System => {
                return json!({
                    "online": true,
                    "engine": settings.engine.label(),
                    "engineId": settings.engine.id(),
                    "needsTranslation": false,
                    "clientSide": true,
                    "streamingPcm": false,
                    "voices": voices_map(&|_| true),
                    "voiceLabels": voice_labels,
                    "voiceCatalogMap": voice_catalog_map,
                    "activeVoice": "",
                    "queue": self.queue.status()
                });
            }
            Engine::OpenAiTts => {
                let configured = settings.openai.configured();
                return json!({
                    "online": configured,
                    "engine": settings.engine.label(),
                    "engineId": settings.engine.id(),
                    "needsTranslation": false,
                    "streamingPcm": false,
                    "voices": voices_map(&|_| configured),
                    "voiceLabels": voice_labels,
                    "voiceCatalogMap": voice_catalog_map,
                    "activeVoice": if configured { "openai-tts" } else { "" },
                    "queue": self.queue.status()
                });
            }
            Engine::GptSoVitsNative => return self.native_status(settings),
            Engine::IrodoriTts => return self.irodori_status(settings),
            Engine::GptSoVits | Engine::VoxCpm2 => {}
        }
        let vox = settings.engine == Engine::VoxCpm2;
        let wait = Duration::from_millis(1500);
        let (online, available) = if vox {
            (self.voxcpm.native_ready(), self.voxcpm.native_available())
        } else {
            // The docs response confirms the API, while health distinguishes Vox.
            let health = self
                .probes
                .read(&settings.tts_host, "/health", wait, 64 * 1024, fresh);
            let docs = self
                .probes
                .read(&settings.tts_host, "/docs", wait, 1024 * 1024, fresh);
            let (docs, health) = tokio::join!(docs, health);
            let online = docs.is_some_and(|probe| (200..500).contains(&probe.status))
                && !health.is_some_and(|probe| {
                    probe
                        .json
                        .as_ref()
                        .is_some_and(|v| v["engine"] == "VoxCPM2")
                });
            (online, online)
        };
        let voice = self.active_voice(settings);
        let configured = |id: &str| {
            settings.profiles.get(id).is_some_and(|p| {
                if vox {
                    p.voxcpm_files_present()
                } else {
                    p.configured()
                }
            })
        };
        json!({"online": online, "available": available, "engine": settings.engine.label(), "engineId": settings.engine.id(), "needsTranslation": settings.needs_translation(), "streamingPcm": settings.engine.supports_pcm_streaming(),
            "voices": voices_map(&configured), "voiceLabels": voice_labels, "voiceCatalogMap": voice_catalog_map, "activeVoice": voice, "queue": self.queue.status()})
    }
    pub async fn stream(&self, value: Validated, deadline: Deadline) -> Result<Response> {
        let key = self.cache_key(&value);
        if let Some(response) = self.cached_response(&key, false) {
            return Ok(response);
        }
        self.stream_inner(value, key, false, deadline).await
    }
    pub async fn buffered(
        self: &Arc<Self>,
        value: Validated,
        deadline: Deadline,
    ) -> Result<(Bytes, String, bool)> {
        let (bytes, ct, cached, _) = self.buffered_observed(value, deadline).await?;
        Ok((bytes, ct, cached))
    }
    pub async fn buffered_observed(
        self: &Arc<Self>,
        value: Validated,
        deadline: Deadline,
    ) -> Result<(Bytes, String, bool, &'static str)> {
        let started = Instant::now();
        let key = self.cache_key(&value);
        if let Some((audio, hit_kind)) = self.take_or_join_speculative(&key, deadline).await {
            return Ok((audio.bytes, audio.content_type, true, hit_kind));
        }
        let (mut subscriber, hit) = {
            let mut cache = self.cache.lock().unwrap();
            if let Some((_, audio)) = cache.entries.iter().find(|(cached, _)| *cached == key) {
                return Ok((audio.bytes.clone(), audio.content_type.clone(), true, "miss"));
            }
            let key = FlightKey {
                audio: key,
                pinned: value.pinned,
            };
            let (receiver, flight, hit) = if let Some(flight) = cache.flights.get(&key) {
                (flight.subscribe(), flight.clone(), true)
            } else {
                let reservation = self.queue.reserve()?;
                let (send, receiver) = watch::channel(None);
                let send = Arc::new(send);
                cache.flights.insert(key.clone(), send.clone());
                let speech = self.clone();
                let task_key = key.clone();
                let task_send = send.clone();
                // Cancel only after every real caller leaves. One caller's
                // cancellation must not stop a shared synthesis or its cache.
                tokio::spawn(async move {
                    // Shared work gets one budget from its real entry. A later
                    // listener cannot extend it or cancel another listener's work.
                    let deadline = Deadline::now() + speech.timeout_for(value.settings.engine, 240);
                    let result = tokio::select! {
                        biased;
                        _ = task_send.closed() => None,
                        result = speech.collect(value, reservation, &task_key.audio, deadline) => Some(result),
                    };
                    if let Some(result) = result {
                        let result = result
                            .map_err(|error| (error.status.as_u16(), error.code, error.message));
                        let _ = task_send.send(Some(result));
                    }
                    let mut cache = speech.cache.lock().unwrap();
                    // A new caller may already have replaced an abandoned
                    // same-key flight; an older worker cannot remove that one.
                    if cache
                        .flights
                        .get(&task_key)
                        .is_some_and(|current| Arc::ptr_eq(current, &task_send))
                    {
                        cache.flights.remove(&task_key);
                    }
                });
                (receiver, send, false)
            };
            (
                Subscriber {
                    receiver: Some(receiver),
                    flight,
                    cache: self.cache.clone(),
                    key,
                },
                hit,
            )
        };
        loop {
            remaining(deadline, Duration::MAX, speech_timeout)?;
            let receiver = subscriber.receiver.as_mut().unwrap();
            let result = receiver.borrow().clone();
            if let Some(result) = result {
                if let Some(coord) = self.speculative_coordinator().as_ref() {
                    coord.record_miss(crate::speculative::SpeculativeLane::Voice);
                    coord.record_voice_latency(started.elapsed().as_millis() as u64, 0, "miss");
                }
                return result
                    .map(|(bytes, content_type)| (bytes, content_type, hit, "miss"))
                    .map_err(|(status, code, message)| ApiError::new(status, code, message));
            }
            tokio::select! {
                biased;
                _ = self.cancel.cancelled() => return Err(cancelled()),
                _ = tokio::time::sleep_until(deadline) => return Err(speech_timeout()),
                result = receiver.changed() => result.map_err(|_| cancelled())?,
            }
        }
    }
    pub(super) fn timeout_for(&self, engine: Engine, warm_seconds: u64) -> Duration {
        if engine == Engine::IrodoriTts && !self.irodori.ready() {
            super::irodori::COLD_BUDGET
        } else if engine == Engine::VoxCpm2 && !self.voxcpm.ready() {
            Duration::from_secs(warm_seconds.max(90))
        } else {
            Duration::from_secs(warm_seconds)
        }
    }
    fn cache_key(&self, value: &Validated) -> String {
        let settings = &value.settings;
        let mut hash = BufWriter::with_capacity(8 * 1024, Sha256::new());
        // A late result can repopulate the cache after close(). Partition by
        // revision as well as payload, including a switch away and back.
        serde_json::to_writer(
            &mut hash,
            &(
                &settings.voice_revision,
                settings.engine.id(),
                &settings.openai.base_url,
                &settings.openai.model,
                &settings.tts_host,
                &value.voice,
                &value.profile.gpt_weights_path,
                &value.profile.sovits_weights_path,
                &value.payload,
            ),
        )
        .unwrap();
        if settings.engine == Engine::IrodoriTts {
            // A reference updated in place should not return audio cached for
            // the preceding WAV. Registration itself uses the pinned file version.
            if let Ok(metadata) = std::fs::symlink_metadata(value.profile.reference.ref_audio_path.trim()) {
                serde_json::to_writer(&mut hash, &(metadata.len(), metadata.modified().ok()))
                    .expect("Hash writer is infallible");
            }
        }
        hash.flush().expect("Hash writer is infallible");
        hex::encode(hash.into_inner().unwrap().finalize())
    }
    fn cached_audio(&self, key: &str) -> Option<CachedAudio> {
        self.cache
            .lock()
            .unwrap()
            .entries
            .iter()
            .find(|(id, _)| id == key)
            .map(|(_, audio)| audio.clone())
    }
    pub fn close(&self) {
        self.cancel_speculative(None);
        if let Some(coord) = self.speculative_coordinator().as_ref() {
            coord.cancel_lane(crate::speculative::SpeculativeLane::Voice, "voice_close");
        }
        let mut cache = self.cache.lock().unwrap();
        cache.entries.clear();
        cache.flights.clear();
        cache.bytes = 0;
    }
}
