mod actions;
mod custom_anima_assets;
mod comfy;
use probe::hardware;
mod http;
mod inference;
pub(crate) use huiyu_core::runtime_ports::VoiceCoexistKind;
mod inference_setup;
mod llama;
mod native_setup;
mod operation_journal;
mod probe;
mod setup;
mod setup_download;
mod setup_environment;
use setup::setup_http;
mod setup_verify;
pub(crate) mod storage_diagnostics;
mod voice_profiles;

mod tunnel;

use crate::{
    config::Config,
    error::{ApiError, Result},
    processes::Processes,
    upstream::LocalUpstream,
};
pub use http::router;
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    sync::{Arc, Mutex, RwLock},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio_util::{sync::CancellationToken, task::TaskTracker};


pub struct ControlService {
    voice: Arc<crate::voice::VoiceService>,
    chat: Arc<crate::chat::ChatService>,
    interrogate: Option<Arc<crate::interrogate::InterrogateService>>,
    config: Arc<Config>,
    shutdown: CancellationToken,
    transport: LocalUpstream,
    processes: Arc<Processes>,
    tasks: TaskTracker,
    settings: RwLock<Arc<Value>>,
    config_write: Arc<tokio::sync::Mutex<()>>,
    inference: Result<crate::generation::native::Settings>,
    inference_probe: tokio::sync::Mutex<()>,
    drawing: std::sync::Weak<huiyu_images::coordination::DrawingCapabilities>,
    speculative: Arc<dyn huiyu_core::runtime_ports::VramPressureSignal>,
    saved: Arc<RwLock<Value>>,
    state: Mutex<ControlState>,
    operation_journal: Mutex<Result<operation_journal::Journal>>,
    first_run: native_setup::first_run::Coordinator,
    instance_id: String,
    probe_lock: tokio::sync::Mutex<()>,
    setup_verify_lock: Arc<tokio::sync::Semaphore>,
    #[cfg(windows)]
    setup_archives: Arc<setup_download::VerifiedArchives>,
    environment_cancel: Mutex<Option<CancellationToken>>,
    llama_cancel: Mutex<Option<CancellationToken>>,
    llama_process: tokio::sync::Mutex<Option<crate::processes::OwnedProcess>>,
    llama_secret: String,
    comfy_cancel: Mutex<Option<CancellationToken>>,
    comfy_action: Arc<tokio::sync::Mutex<()>>,
    comfy_process: tokio::sync::Mutex<Option<crate::processes::OwnedProcess>>,
    started: Instant,
    tunnel: tokio::sync::Mutex<Option<tunnel::TunnelRun>>,
    tunnel_action: tokio::sync::Mutex<()>,
    build_cache: Mutex<http::WebBuildCache>,
    log_tails: huiyu_control::logs::LogTails,
    custom_assets: Arc<custom_anima_assets::Registry>,
}
#[derive(Clone, Copy, PartialEq, Eq)]
enum ServiceKind {
    Comfy,
    Voice,
}
impl ServiceKind {
    const ALL: [Self; 2] = [Self::Comfy, Self::Voice];
}

#[derive(Default)]
struct Managed {
    owned: bool,
    desired: bool,
    attempt: u32,
    next: Option<Instant>,
    last_error: String,
    last_restart: u64,
}
#[derive(Default)]
struct ControlState {
    llama_release_unconfirmed: bool,
    operation: Option<Value>,
    operation_checkpoint: Option<Instant>,
    seq: u64,
    logs: VecDeque<Arc<String>>,
    log_seq: u64,
    managed: [Managed; ServiceKind::ALL.len()],
    health: Arc<Value>,
    health_at: Option<Instant>,
}
pub(super) fn default_tts_engine(saved: &Value) -> &'static str {
    match saved["ttsEngine"].as_str() {
        Some("off") => "off",
        Some("system") => "system",
        Some("openai-tts") => "openai-tts",
        Some("voxcpm2") => "voxcpm2",
        Some("irodori-tts") => "irodori-tts",
        Some("gpt-sovits-native") => "gpt-sovits-native",
        Some("gpt-sovits") => "gpt-sovits",
        _ => {
            let configured = saved["voices"].as_object().is_some_and(|voices| {
                voices.values().any(|profile| {
                    !profile["refAudioPath"].as_str().unwrap_or("").is_empty()
                        && !profile["promptText"].as_str().unwrap_or("").is_empty()
                })
            });
            if configured { "gpt-sovits" } else { "system" }
        }
    }
}

pub(super) fn public_tts_api(saved: &Value) -> Value {
    let raw = &saved["ttsApi"];
    let api_key = raw["apiKey"].as_str().unwrap_or("").trim();
    json!({
        "baseUrl": raw["baseUrl"].as_str().unwrap_or("").trim().trim_end_matches('/'),
        "model": raw["model"].as_str().unwrap_or("").trim(),
        "voiceNene": raw["voiceNene"].as_str().unwrap_or("").trim(),
        "voiceNatsume": raw["voiceNatsume"].as_str().unwrap_or("").trim(),
        "defaultVoice": raw["defaultVoice"].as_str().unwrap_or("").trim(),
        "responseFormat": match raw["responseFormat"]
            .as_str()
            .map(|s| s.trim().to_ascii_lowercase())
            .as_deref()
        {
            Some("wav") => "wav",
            Some("opus") => "opus",
            Some("aac") => "aac",
            _ => "mp3",
        },
        "hasApiKey": !api_key.is_empty(),
    })
}

pub(super) fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
impl ControlService {
    pub fn new(
        config: Arc<Config>,
        shutdown: CancellationToken,
        voice: Arc<crate::voice::VoiceService>,
        chat: Arc<crate::chat::ChatService>,
        interrogate: Option<Arc<crate::interrogate::InterrogateService>>,
        drawing: Option<&Arc<huiyu_images::coordination::DrawingCapabilities>>,
        speculative: Arc<dyn huiyu_core::runtime_ports::VramPressureSignal>,
    ) -> Arc<Self> {
        let saved: Value = std::fs::read(config.runtime_root.join("config.json"))
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or(json!({}));
        let download_source_mode = std::env::var("HUIYU_DOWNLOAD_SOURCE")
            .ok()
            .and_then(|v| huiyu_core::download_transport::DownloadSourceMode::parse(&v))
            .or_else(|| {
                saved["downloadSourceMode"]
                    .as_str()
                    .and_then(huiyu_core::download_transport::DownloadSourceMode::parse)
            })
            .unwrap_or(huiyu_core::download_transport::DownloadSourceMode::Auto);
        huiyu_core::download_transport::set_source_mode(download_source_mode);
        let host = |env: &str, key: &str, default: &str| {
            std::env::var(env)
                .ok()
                .or_else(|| saved[key].as_str().map(str::to_owned))
                .filter(|s| crate::upstream::local_url(s).is_ok())
                .unwrap_or(default.into())
        };
        let settings = json!({"sdHost":"","comfyHost":config.comfy_host,"ttsHost":host("TTS_HOST","ttsHost","http://127.0.0.1:9880"),"ttsEngine":default_tts_engine(&saved),"ttsApi":public_tts_api(&saved),"ollamaHost":host("OLLAMA_HOST","ollamaHost","http://127.0.0.1:11434"),"llamaHost":host("LLAMA_HOST","llamaHost","http://127.0.0.1:8000"),"llamaModel":saved["llamaModel"],"voices":saved.get("voices").filter(|v|v.is_object()).cloned().unwrap_or(json!({})),"autoStartVoice":saved["autoStartVoice"]==true});
        let inference = crate::generation::native::load(&crate::generation::Config {
            legacy_sd_host: config.sd_host.clone(),
            comfy_host: config.comfy_host.clone(),
            ai_workspace_root: config.ai_workspace_root.clone(),
            runtime_root: config.runtime_root.clone(),
        });
        let operation_journal = operation_journal::Journal::open(&config).and_then(|journal| {
            journal.get(None)?;
            Ok(journal)
        });
        let operation = operation_journal
            .as_ref()
            .ok()
            .and_then(|journal| journal.get(None).ok().flatten());
        let first_run = native_setup::first_run::Coordinator::open(&config.runtime_root);
        let custom_assets = custom_anima_assets::Registry::new(
            config.runtime_root.clone(),
            config.ai_workspace_root.clone(),
        );
        let service = Arc::new(Self {
            voice,
            interrogate,
            inference,
            inference_probe: tokio::sync::Mutex::new(()),
            drawing: drawing.map(Arc::downgrade).unwrap_or_default(),
            speculative,
            chat,
            config,
            shutdown: shutdown.child_token(),
            transport: LocalUpstream::new(),
            processes: Arc::default(),
            tasks: TaskTracker::new(),
            settings: RwLock::new(Arc::new(settings)),
            saved: Arc::new(RwLock::new(saved)),
            config_write: Arc::new(tokio::sync::Mutex::new(())),
            state: Mutex::new(ControlState {
                operation,
                ..Default::default()
            }),
            operation_journal: Mutex::new(operation_journal),
            first_run,
            instance_id: uuid::Uuid::new_v4().to_string(),
            probe_lock: tokio::sync::Mutex::new(()),
            setup_verify_lock: Arc::new(tokio::sync::Semaphore::new(1)),
            #[cfg(windows)]
            setup_archives: Arc::new(setup_download::VerifiedArchives::default()),
            environment_cancel: Mutex::new(None),
            llama_cancel: Mutex::new(None),
            llama_process: tokio::sync::Mutex::new(None),
            llama_secret: uuid::Uuid::new_v4().to_string(),
            comfy_cancel: Mutex::new(None),
            comfy_action: Arc::new(tokio::sync::Mutex::new(())),
            comfy_process: tokio::sync::Mutex::new(None),
            started: Instant::now(),
            tunnel: tokio::sync::Mutex::new(None),
            tunnel_action: tokio::sync::Mutex::new(()),
            build_cache: Mutex::default(),
            log_tails: Default::default(),
            custom_assets,
        });
        // Restore only the explicitly managed Comfy intent. Opening the app does
        // not launch a model: the first generation wakes it, then watchdog owns it.
        service.state.lock().unwrap().managed[ServiceKind::Comfy as usize].desired = service.saved_comfy_intent();
        service
    }
    pub(crate) fn custom_asset_snapshot(&self) -> Result<Value> {
        self.custom_assets.snapshot()
    }
    pub(crate) fn custom_asset_status(&self) -> Result<(Vec<Value>, Vec<Value>)> {
        self.custom_assets.status_entries()
    }
    pub(crate) async fn register_custom_model(&self, body: Value) -> Result<Value> {
        self.custom_assets.clone().create(custom_anima_assets::AssetKind::Model, body).await
    }
    pub(crate) async fn patch_custom_model(&self, id: String, body: Value) -> Result<Value> {
        self.custom_assets.clone().patch(custom_anima_assets::AssetKind::Model, id, body).await
    }
    pub(crate) async fn delete_custom_model(&self, id: String, lease: Option<String>) -> Result<Value> {
        self.custom_assets.clone().delete(custom_anima_assets::AssetKind::Model, id, lease).await
    }
    pub(crate) async fn register_custom_lora(&self, body: Value) -> Result<Value> {
        self.custom_assets.clone().create(custom_anima_assets::AssetKind::Lora, body).await
    }
    pub(crate) async fn patch_custom_lora(&self, id: String, body: Value) -> Result<Value> {
        self.custom_assets.clone().patch(custom_anima_assets::AssetKind::Lora, id, body).await
    }
    pub(crate) async fn delete_custom_lora(&self, id: String, lease: Option<String>) -> Result<Value> {
        self.custom_assets.clone().delete(custom_anima_assets::AssetKind::Lora, id, lease).await
    }
    pub(crate) fn start_watchdog(self: &Arc<Self>) {
        let weak = Arc::downgrade(self);
        let cancel = self.shutdown.clone();
        self.tasks.spawn(async move {loop {tokio::select! {_=cancel.cancelled()=>break,_=tokio::time::sleep(Duration::from_secs(5))=>{}}
            let Some(service)=weak.upgrade() else {break};service.watchdog().await;
        }});
    }
    pub async fn close(&self) {
        self.shutdown.cancel();
        let _ = self.stop_llama().await;
        let _ = self.run_comfy(false).await;
        self.stop_tunnel().await;
        // Cancellation must drain the setup owner before closing its process
        // pool: a VC++ installer may be in its protected Windows/UAC phase.
        let _setup_drained = self.setup_verify_lock.acquire().await;
        self.processes.close().await;
        self.tasks.close();
        self.tasks.wait().await;
    }
    pub(crate) fn restore_guest_share(self: &Arc<Self>, state: crate::AppState) {
        let service = self.clone();
        self.tasks.spawn(async move {
            if let Err(error) = service.start_tunnel(state, true).await {
                service.log(&format!("好友试玩恢复失败：{}", error.message));
            }
        });
    }
    fn runtime_settings(&self) -> Arc<Value> {
        self.settings.read().unwrap().clone()
    }
    fn runtime_setting(&self, key: &str) -> Value {
        self.settings.read().unwrap()[key].clone()
    }
    fn settings(&self) -> Value {
        let mut value = self.runtime_settings().as_ref().clone();
        let saved = self.saved.read().unwrap();
        if saved["autoStartVoice"].is_boolean() {
            value["autoStartVoice"] = saved["autoStartVoice"].clone();
        }
        value["downloadSourceMode"] = json!(huiyu_core::download_transport::source_mode().as_str());
        value
    }
    pub(super) fn sync_voice_settings(&self) {
        let saved = self.saved.read().unwrap().clone();
        let tts_host = std::env::var("TTS_HOST")
            .ok()
            .or_else(|| saved["ttsHost"].as_str().map(str::to_owned))
            .filter(|s| crate::upstream::local_url(s).is_ok())
            .unwrap_or_else(|| "http://127.0.0.1:9880".into());
        let tts_engine = default_tts_engine(&saved);
        let voices = saved
            .get("voices")
            .filter(|v| v.is_object())
            .cloned()
            .unwrap_or_else(|| json!({}));
        let tts_api = public_tts_api(&saved);
        let auto_start = saved["autoStartVoice"] == true;
        {
            let mut current = self.settings.write().unwrap();
            let mut next = current.as_ref().clone();
            next["ttsHost"] = json!(tts_host);
            next["ttsEngine"] = json!(tts_engine);
            next["voices"] = voices;
            next["ttsApi"] = tts_api;
            next["autoStartVoice"] = json!(auto_start);
            *current = Arc::new(next);
        }
        self.state.lock().unwrap().health_at = None;
        self.dismiss_stale_voice_operation();
        self.voice.reload(&self.config);
    }
    fn log(&self, message: &str) {
        let message = self.redact(message);
        let mut state = self.state.lock().unwrap();
        state.log_seq += 1;
        state
            .logs
            .push_back(Arc::new(format!("[{}] {}", now(), message)));
        if state.logs.len() > 200 {
            state.logs.pop_front();
        }
    }
    fn redact(&self, message: &str) -> String {
        huiyu_control::logs::redact(message, [
            self.config.token.as_str(), self.llama_secret.as_str(), self.config.desktop_secret.as_deref().unwrap_or(""),
        ])
    }
    fn begin(&self, kind: &str, stages: &[&str]) -> Result<Value> {
        self.begin_with_id(kind, stages, None)
    }
    fn begin_with_id(
        &self,
        kind: &str,
        stages: &[&str],
        requested_id: Option<&str>,
    ) -> Result<Value> {
        if self.shutdown.is_cancelled() {
            return Err(ApiError::new(503, "SHUTTING_DOWN", "运行时正在退出"));
        }
        let mut state = self.state.lock().unwrap();
        if state
            .operation
            .as_ref()
            .is_some_and(|op| op["status"] == "running")
        {
            return Err(ApiError::new(
                409,
                "CONTROL_BUSY",
                "已有操作正在进行，请等待完成",
            ));
        }
        let op = huiyu_control::operations::begin(&self.config.ai_workspace_root, kind, stages, requested_id)?;
        self.persist_operation(&op, true)?;
        state.seq += 1;
        state.operation_checkpoint = None;
        state.operation = Some(op.clone());
        Ok(op)
    }
    fn stage(&self, id: &Value, index: usize) {
        let mut state = self.state.lock().unwrap();
        huiyu_control::operations::stage(state.operation.as_mut(), id, index);
        self.checkpoint_operation(&mut state, true);
    }
    fn work_progress(&self, id: &Value, done: u64, total: u64, message: &str) {
        let mut state = self.state.lock().unwrap();
        huiyu_control::operations::progress(state.operation.as_mut(), id, done, total, || self.redact(message));
        self.checkpoint_operation(&mut state, false);
    }
    fn finish(&self, id: &Value, result: Result<()>) {
        let cancelled = result
            .as_ref()
            .err()
            .is_some_and(|error| error.status == 499);
        let error_code = result.as_ref().err().map(|e| e.code.clone());
        let error = result.err().map(|e| self.redact(&e.message));
        if let Some(error) = &error {
            self.log(error);
        }
        let mut state = self.state.lock().unwrap();
        huiyu_control::operations::finish(state.operation.as_mut(), id, cancelled, error);
        if let (Some(code), Some(current)) = (error_code, state.operation.as_mut().filter(|o| o["id"] == id["id"])) {
            current["errorCode"] = code.into();
        }
        self.checkpoint_operation(&mut state, true);
    }
}

impl ControlService {
    async fn file_logs(self: &Arc<Self>) -> Vec<Arc<String>> {
        let cancel = self.shutdown.child_token();
        let _guard = cancel.clone().drop_guard();
        let service = self.clone();
        tokio::task::spawn_blocking(move || {
            service.log_tails.read(&service.config.runtime_root, &cancel, |s| service.redact(s))
        }).await.unwrap_or_default()
    }
}

mod settings {
    use super::*;
    use std::io::Write;
    impl ControlService {
        /// A single writer preserves unrelated settings. The lock moves into the
        /// blocking operation, so HTTP cancellation cannot release it mid-commit.
        pub(super) async fn patch(&self, patch: Value) -> Result<()> {
            self.patch_checked(patch, |_, _| Ok(true), || {})
                .await
                .map(|_| ())
        }
        /// Publish the matching engine and profiles before releasing the writer.
        /// Once the file is committed, a lost HTTP connection must not leave the
        /// old provider active or let an earlier reload win over a later edit.
        pub(super) async fn patch_voice(
            self: &Arc<Self>,
            patch: Value,
            prepare: impl FnOnce(&Value, &mut Value) -> Result<bool> + Send + 'static,
            committed: impl FnOnce() + Send + 'static,
        ) -> Result<bool> {
            let service = self.clone();
            let retirement = self
                .patch_checked(patch, prepare, move || {
                    committed();
                    let was_native = service.voice.native_selected();
                    let was_irodori = service.voice.irodori_selected();
                    let was_voxcpm = service.voice.voxcpm_selected();
                    service.sync_voice_settings();
                    let stop_native = was_native && !service.voice.native_selected();
                    let stop_irodori = was_irodori && !service.voice.irodori_selected();
                    let retire_voxcpm = was_voxcpm && service.voice.irodori_selected();
                    if !stop_native && !stop_irodori && !retire_voxcpm { return None; }
                    let voice = service.voice.clone();
                    Some(service.tasks.spawn(async move {
                        if stop_native && !voice.native_selected() {
                            let _ = voice.retire_native().await;
                        }
                        if retire_voxcpm {
                            let _ = voice.release_voxcpm_after_irodori_switch().await;
                        }
                        if stop_irodori && !voice.irodori_selected() {
                            let _ = voice.retire_irodori().await;
                        }
                    }))
                })
                .await?;
            let Some(retirement) = retirement else {
                return Ok(false);
            };
            if let Some(task) = retirement {
                let _ = task.await;
            }
            Ok(true)
        }
        /// Prepare a patch from the on-disk snapshot under the writer lock.
        /// Returning false skips both the file write and the commit callback.
        async fn patch_checked<T: Send + 'static>(
            &self,
            mut patch: Value,
            prepare: impl FnOnce(&Value, &mut Value) -> Result<bool> + Send + 'static,
            committed: impl FnOnce() -> T + Send + 'static,
        ) -> Result<Option<T>> {
            let effective = self.runtime_settings();
            for (key, env) in [
                ("comfyHost", "COMFY_HOST"),
                ("ttsHost", "TTS_HOST"),
                ("ollamaHost", "OLLAMA_HOST"),
            ] {
                if std::env::var(env).is_ok_and(|v| !v.is_empty())
                    && patch.get(key).is_some_and(|value| value != &effective[key])
                {
                    return Err(ApiError::new(
                        409,
                        "CONFIG_ENV_OVERRIDE",
                        format!("{key} 由启动环境 {env} 指定，请修改启动环境后重启"),
                    ));
                }
            }
            let guard = self.config_write.clone().lock_owned().await;
            if self.shutdown.is_cancelled() {
                return Err(ApiError::new(503, "SHUTTING_DOWN", "运行时正在退出"));
            }
            let root = self.config.runtime_root.clone();
            let snapshot = self.saved.clone();
            let result = self
                .tasks
                .spawn_blocking(move || -> Result<Option<T>> {
                    let _guard = guard;
                    std::fs::create_dir_all(&root)?;
                    let file = root.join("config.json");
                    let mut saved = match std::fs::read(&file) {
                        Ok(bytes) => serde_json::from_slice::<Value>(&bytes)?,
                        Err(e) if e.kind() == std::io::ErrorKind::NotFound => json!({}),
                        Err(e) => return Err(e.into()),
                    };
                    if !prepare(&saved, &mut patch)? {
                        return Ok(None);
                    }
                    let object = saved.as_object_mut().ok_or_else(|| {
                        ApiError::new(409, "INVALID_SAVED_CONFIG", "现有配置无效，拒绝覆盖")
                    })?;
                    let Value::Object(patch) = patch else {
                        return Err(ApiError::invalid("配置必须为对象"));
                    };
                    object.extend(patch);
                    let mut temp = tempfile::NamedTempFile::new_in(&root)?;
                    temp.write_all(&serde_json::to_vec_pretty(&saved)?)?;
                    temp.write_all(b"\n")?;
                    temp.as_file().sync_all()?;
                    temp.persist(&file)
                        .map_err(|error| ApiError::from(error.error))?;
                    *snapshot.write().unwrap() = saved;
                    Ok(Some(committed()))
                })
                .await
                .map_err(|_| ApiError::new(503, "CONFIG_WRITE_FAILED", "配置保存失败"))??;
            self.state.lock().unwrap().health_at = None;
            Ok(result)
        }
        pub(super) fn config_view(&self) -> Value {
            let mut result = self.settings();
            let saved = self.saved.read().unwrap();
            let mut target = result.clone();
            for (key, env) in [
                ("comfyHost", "COMFY_HOST"),
                ("ttsHost", "TTS_HOST"),
                ("ollamaHost", "OLLAMA_HOST"),
            ] {
                if std::env::var(env).is_ok_and(|s| !s.is_empty()) {
                    continue;
                }
                if let Some(value) = saved[key]
                    .as_str()
                    .and_then(|s| crate::upstream::local_url(s).ok())
                {
                    target[key] = json!(value.origin().ascii_serialization());
                }
            }
            if saved["voices"].is_object() {
                target["voices"] = saved["voices"].clone();
            }
            target["ttsEngine"] = json!(super::default_tts_engine(&saved));
            target["ttsApi"] = super::public_tts_api(&saved);
            target["downloadSourceMode"] = json!(huiyu_core::download_transport::source_mode().as_str());
            let restart = ["comfyHost", "ollamaHost"]
                .iter()
                .any(|key| target[*key] != result[*key]);
            result["savedConfig"] = target;
            result["restartRequired"] = json!(restart);
            result["message"] = json!(if restart {
                "配置已保存，重新启动应用后生效"
            } else {
                "配置已保存并生效"
            });
            result
        }
    }
}
