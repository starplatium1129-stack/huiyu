//! Local, resident speech.cpp/Irodori worker. Never switch engines or replay synthesis.
mod wire;

use crate::{
    error::{ApiError, Result},
    native::NativePcmStream,
    payload::{Validated, pcm_wave_header},
    queue::{cancelled, speech_timeout},
};
use bytes::Bytes;
use huiyu_core::mutex::RecoverMutex;
use huiyu_core::processes::Processes;
use serde_json::{Value, json};
use std::{
    future::Future,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex as SyncMutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::{
    sync::{Mutex, OwnedSemaphorePermit, mpsc, oneshot},
    time::{Instant, timeout},
};
use tokio_util::{sync::CancellationToken, task::TaskTracker};
use wire::Worker;

pub const VERSION: &str = "0.19.0";
pub const PROTOCOL: u64 = 4;
pub const RATE: u32 = 48_000;
pub const COLD_BUDGET: Duration = Duration::from_secs(360);
const RESIDENCE: Duration = Duration::from_secs(120);

/// Release/receipt verification belongs to the installation authority. Its
/// immutable file leases outlive the worker, even through bounded teardown.
pub struct Launch {
    executable: PathBuf,
    model: PathBuf,
    keep_alive: Arc<dyn Send + Sync>,
}
impl Launch {
    pub fn pinned(
        executable: PathBuf,
        model: PathBuf,
        keep_alive: Arc<dyn Send + Sync>,
    ) -> Result<Self> {
        if !executable.is_absolute() || !executable.is_file() {
            return Err(missing_runtime());
        }
        if !model.is_absolute()
            || !model.is_file()
            || model.extension().and_then(|v| v.to_str()) != Some("gguf")
        {
            return Err(missing_model());
        }
        // A file path, never a short name that could trigger CLI downloads.
        Ok(Self {
            executable,
            model,
            keep_alive,
        })
    }
}

pub trait Assets: Send + Sync {
    fn presence(&self) -> (bool, bool);
    fn resolve(&self, cancel: &CancellationToken) -> Result<Launch>;
}

#[derive(Default)]
struct State {
    worker: Option<Worker>,
    idle: Option<CancellationToken>,
}

pub struct Irodori {
    workspace: PathBuf,
    assets: Arc<dyn Assets>,
    state: Mutex<State>,
    processes: Arc<Processes>,
    tasks: TaskTracker,
    shutdown: CancellationToken,
    revision: SyncMutex<(String, CancellationToken)>,
    starting: AtomicBool,
    resident: AtomicBool,
    device: SyncMutex<String>,
    termination_unconfirmed: AtomicBool,
    last_error: SyncMutex<Option<String>>,
}

impl Irodori {
    pub fn new(
        workspace: PathBuf,
        assets: Arc<dyn Assets>,
        shutdown: CancellationToken,
        revision: String,
    ) -> Arc<Self> {
        Arc::new(Self {
            workspace,
            assets,
            state: Mutex::new(State::default()),
            processes: Arc::new(Processes::default()),
            tasks: TaskTracker::new(),
            revision: SyncMutex::new((revision, shutdown.child_token())),
            shutdown,
            starting: AtomicBool::new(false),
            resident: AtomicBool::new(false),
            device: SyncMutex::new(String::new()),
            termination_unconfirmed: AtomicBool::new(false),
            last_error: SyncMutex::new(None),
        })
    }

    pub fn available(&self) -> bool {
        self.assets.presence() == (true, true)
    }

    pub fn ready(&self) -> bool {
        self.available() && self.alive()
    }

    fn alive(&self) -> bool {
        if self.shutdown.is_cancelled() || !self.resident.load(Ordering::Acquire) {
            return false;
        }
        // During a request, the worker owner holds this lock and monitors
        // stdout. When idle, verify the *owned* child hasn't already exited.
        self.state.try_lock().map_or(true, |state| {
            state.worker.as_ref().is_some_and(Worker::alive)
        })
    }

    pub fn status(&self) -> Value {
        let (runner, model) = self.assets.presence();
        let error = if self.termination_unconfirmed.load(Ordering::Acquire) {
            Some("TERMINATION_UNCONFIRMED".to_owned())
        } else {
            self.last_error.recover_lock().clone()
        };
        let phase = if !runner {
            "missing-runtime"
        } else if !model {
            "missing-model"
        } else if self.alive() {
            "ready"
        } else if self.starting.load(Ordering::Acquire) {
            "starting"
        } else if error.is_some() {
            "failed"
        } else {
            "cold"
        };
        let mut view = json!({
            "phase":phase, "runnerPresent":runner, "modelPresent":model,
            "protocol":PROTOCOL, "version":VERSION,
        });
        if phase == "ready" {
            view["device"] = json!(self.device.recover_lock().clone());
        }
        if phase == "failed" {
            view["errorCode"] = json!(error);
        }
        view
    }

    fn request_token(&self, expected: Option<&str>) -> Result<CancellationToken> {
        let revision = self.revision.recover_lock();
        if expected.is_some_and(|expected| expected != revision.0) {
            return Err(crate::payload::engine_changed());
        }
        Ok(revision.1.child_token())
    }

    pub fn apply_revision(&self, next: &str) {
        let mut revision = self.revision.recover_lock();
        if revision.0 != next {
            revision.1.cancel();
            *revision = (next.into(), self.shutdown.child_token());
        }
    }

    pub fn invalidate_requests(&self) {
        let mut revision = self.revision.recover_lock();
        revision.1.cancel();
        revision.1 = self.shutdown.child_token();
    }

    pub async fn retire(&self) -> Result<()> {
        let mut state = self.state.lock().await;
        if let Some(idle) = state.idle.take() {
            idle.cancel();
        }
        self.stop_worker(&mut state, true).await
    }

    pub async fn close(&self) {
        self.shutdown.cancel();
        self.tasks.close();
        let _ = timeout(Duration::from_secs(6), self.tasks.wait()).await;
        let _ = self.retire().await;
        self.processes.close().await;
    }

    async fn stop_worker(&self, state: &mut State, graceful: bool) -> Result<()> {
        self.resident.store(false, Ordering::Release);
        if let Some(worker) = state.worker.take()
            && let Err(error) = worker.stop(graceful).await
        {
            self.termination_unconfirmed.store(true, Ordering::Release);
            return Err(error);
        }
        Ok(())
    }

    async fn acquire_worker(
        &self,
        state: &mut State,
        warmup: bool,
        background: &huiyu_core::runtime_ports::VoiceAdmission,
        cancel: &CancellationToken,
        deadline: Instant,
    ) -> Result<()> {
        if self.termination_unconfirmed.load(Ordering::Acquire) {
            return Err(failure(
                "TERMINATION_UNCONFIRMED",
                "Irodori 上次退出尚未确认，请完全退出并重开绘遇",
            ));
        }
        // Keep aliases bounded while still reusing warm codecs/weights
        // across ordinary profile changes and multiple sentences.
        if state
            .worker
            .as_ref()
            .is_some_and(|worker| !worker.can_reuse() || worker.voices_full())
        {
            self.stop_worker(state, false).await?;
        }
        if state.worker.is_none() {
            self.starting.store(true, Ordering::Release);
            *self.last_error.recover_lock() = None;
            let assets = self.assets.clone();
            let resolution = cancel.child_token();
            let _guard = resolution.clone().drop_guard();
            let result = async {
                let launch = until(cancel, deadline, async {
                    tokio::task::spawn_blocking(move || assets.resolve(&resolution))
                        .await
                        .map_err(|_| missing_runtime())?
                })
                .await?;
                // Resolve assets before admission. Never wait on drawing while
                // holding the voice state; a foreground job may need to retire it.
                let _reservation = if cfg!(windows) && let Some(control) = background {
                    control.try_reserve_voice_start(huiyu_core::runtime_ports::VoiceCoexistKind::Irodori)?
                } else {
                    None
                };
                // Only the pinned Windows distribution ships Vulkan. Retry on CPU
                // only before admission of any text and after confirmed teardown.
                if cfg!(windows) {
                    match Worker::start(&self.processes, &launch, true, warmup, cancel, deadline).await {
                        Err(e) if (e.code == "IRODORI_START_FAILED" || e.code == "IRODORI_WORKER_EXITED")
                            && !cancel.is_cancelled() && Instant::now() < deadline => {}
                        result => return result,
                    }
                }
                Worker::start(&self.processes, &launch, false, true, cancel, deadline).await
            }
            .await;
            self.starting.store(false, Ordering::Release);
            match result {
                Ok(worker) => {
                    self.device.recover_lock().clone_from(&worker.device);
                    state.worker = Some(worker);
                    self.resident.store(true, Ordering::Release);
                }
                Err(error) => {
                    if error.code == "TERMINATION_UNCONFIRMED" {
                        self.termination_unconfirmed.store(true, Ordering::Release);
                    }
                    if !cancel.is_cancelled() && error.code != "VOICE_PREWARM_BUSY" {
                        *self.last_error.recover_lock() = Some(error.code.clone());
                    }
                    return Err(error);
                }
            }
        }
        Ok(())
    }

    fn retain_temporarily(self: &Arc<Self>, state: &mut State) {
        let idle = self.shutdown.child_token();
        state.idle = Some(idle.clone());
        let owner = Arc::downgrade(self);
        self.tasks.spawn(async move {
            tokio::select! {
                biased;
                _ = idle.cancelled() => return,
                _ = tokio::time::sleep(RESIDENCE) => {}
            }
            if let Some(owner) = owner.upgrade() {
                let mut state = owner.state.lock().await;
                if !idle.is_cancelled() {
                    state.idle.take();
                    let _ = owner.stop_worker(&mut state, true).await;
                }
            }
        });
    }

    async fn run(
        self: &Arc<Self>,
        call: Call,
        output: &mut Output,
        cancel: &CancellationToken,
        deadline: Instant,
    ) -> Result<()> {
        let mut state = until(cancel, deadline, async { Ok(self.state.lock().await) }).await?;
        if let Some(idle) = state.idle.take() {
            idle.cancel();
        }
        let mut reference = None;
        if let Some(line) = call.line() {
            let raw = line.reference.clone();
            let workspace = self.workspace.clone();
            let result = until(cancel, deadline, async move {
                tokio::task::spawn_blocking(move || {
                    crate::irodori_reference::pinned_reference(&workspace, &raw)
                })
                .await
                .map_err(|_| ApiError::new(409, "IRODORI_REFERENCE_INVALID", "参考 WAV 无法校验"))?
            })
            .await;
            match result {
                Ok(path) => reference = Some(path),
                Err(error) => {
                    if state.worker.is_some() {
                        self.retain_temporarily(&mut state);
                    }
                    return Err(error);
                }
            }
        }
        let background = call.line().and_then(|line| line.background.clone());
        self.acquire_worker(&mut state, !matches!(call, Call::Render(_)), &background, cancel, deadline).await?;
        let worker = state.worker.as_mut().expect("acquired Irodori worker");
        let result = until(cancel, deadline, async {
            let Some(path) = reference else { return Ok(()) };
            let voice = worker.add_voice(path).await?;
            if let Call::Render(line) = call {
                worker.synthesize(voice, line, output).await?;
            }
            Ok(())
        })
        .await;
        if result.as_ref().is_err_and(|error| {
            matches!(
                error.code.as_str(),
                "ABORTED" | "TTS_TIMEOUT" | "TTS_AUDIO_TOO_LARGE"
            )
        }) {
            // Real cancel where possible. A broken pipe or non-interruptible
            // voice encoding forces confirmed reap before another job starts.
            worker.cancel_pending().await;
        }
        if worker.can_reuse() {
            self.retain_temporarily(&mut state);
        } else {
            if let Err(error) = &result {
                if !cancel.is_cancelled() {
                    *self.last_error.recover_lock() = Some(error.code.clone());
                }
            }
            match self.stop_worker(&mut state, false).await {
                Ok(()) => {}
                Err(stop_error) if result.is_ok() => return Err(stop_error),
                Err(stop_error) => {
                    eprintln!(
                        "Irodori worker stop failed after synthesis error: {}",
                        stop_error.code
                    );
                }
            }
        }
        result
    }

    async fn execute(
        self: &Arc<Self>,
        call: Call,
        serial: Option<Arc<OwnedSemaphorePermit>>,
        deadline: Instant,
        revision: Option<&str>,
    ) -> Result<Vec<u8>> {
        let cancel = self.request_token(revision)?;
        let _guard = cancel.clone().drop_guard();
        let owner = self.clone();
        self.tasks
            .spawn(async move {
                let _admitted = serial;
                let mut output = Output::Wav(pcm_wave_header(RATE));
                owner.run(call, &mut output, &cancel, deadline).await?;
                let Output::Wav(mut bytes) = output else {
                    unreachable!()
                };
                let len = bytes.len() as u32;
                bytes[4..8].copy_from_slice(&(len - 8).to_le_bytes());
                bytes[40..44].copy_from_slice(&(len - 44).to_le_bytes());
                Ok(bytes)
            })
            .await
            .map_err(|_| protocol())?
    }

    pub async fn probe(self: &Arc<Self>, deadline: Instant) -> Result<()> {
        self.execute(Call::Probe, None, deadline, None)
            .await
            .map(|_| ())
    }

    pub async fn prepare(
        self: &Arc<Self>,
        value: &Validated,
        serial: Arc<OwnedSemaphorePermit>,
        deadline: Instant,
    ) -> Result<()> {
        self.execute(
            Call::Prepare(Line::read(value)?),
            Some(serial),
            deadline,
            Some(&value.settings.voice_revision),
        )
        .await
        .map(|_| ())
    }

    pub async fn synthesize(
        self: &Arc<Self>,
        value: &Validated,
        serial: Arc<OwnedSemaphorePermit>,
        deadline: Instant,
    ) -> Result<Vec<u8>> {
        self.execute(
            Call::Render(Line::read(value)?),
            Some(serial),
            deadline,
            Some(&value.settings.voice_revision),
        )
        .await
    }

    /// Low-priority speculative synthesis for the first chat sentence.
    /// Respects VRAM coexistence checks and aborts cleanly via `cancel_pending`
    /// so the warm GPU/CPU worker stays reusable for foreground speech.
    pub async fn synthesize_speculative(
        self: &Arc<Self>,
        value: &Validated,
        permit: &crate::queue::Permit,
        cancel: &CancellationToken,
        deadline: Instant,
    ) -> Result<Option<(Vec<u8>, u32)>> {
        if cancel.is_cancelled() || self.shutdown.is_cancelled() {
            return Ok(None);
        }
        if let Some(control) = value.admission.as_ref() {
            if !control
                .can_prewarm_voice(huiyu_core::runtime_ports::VoiceCoexistKind::Irodori, self.ready())
                .await
            {
                return Ok(None);
            }
        }
        if self.state.try_lock().is_err() {
            return Ok(None);
        }
        let mut line = Line::read(value)?;
        line.background.clone_from(&value.admission);
        let req_cancel = self.request_token(Some(&value.settings.voice_revision))?;
        let combined = req_cancel.child_token();
        let _guard = combined.clone().drop_guard();
        let forward_cancel = combined.clone();
        let external_cancel = cancel.clone();
        let watcher = tokio::spawn(async move {
            tokio::select! {
                biased;
                _ = external_cancel.cancelled() => forward_cancel.cancel(),
                _ = forward_cancel.cancelled() => {}
            }
        });
        let serial = permit.serial.clone();
        let owner = self.clone();
        let result = self
            .tasks
            .spawn(async move {
                let _admitted = serial;
                let mut output = Output::Wav(Vec::new());
                owner
                    .run(Call::Render(line), &mut output, &combined, deadline)
                    .await?;
                let Output::Wav(pcm) = output else {
                    unreachable!()
                };
                Ok::<_, ApiError>(pcm)
            })
            .await
            .map_err(|_| protocol())?;
        watcher.abort();
        match result {
            Ok(pcm) if !pcm.is_empty() && !cancel.is_cancelled() && !self.shutdown.is_cancelled() => {
                Ok(Some((pcm, RATE)))
            }
            Ok(_) => Ok(None),
            Err(error) if matches!(error.code.as_str(), "ABORTED" | "VOICE_PREWARM_BUSY") || cancel.is_cancelled() => Ok(None),
            Err(error) => Err(error),
        }
    }

    pub async fn start_stream(
        self: &Arc<Self>,
        value: &Validated,
        permit: crate::queue::Permit,
        deadline: Instant,
    ) -> Result<NativePcmStream> {
        let line = Line::read(value)?;
        let cancel = self.request_token(Some(&value.settings.voice_revision))?;
        let abandoned = cancel.clone().drop_guard();
        let task_cancel = cancel.clone();
        let (first, first_ready) = oneshot::channel();
        let (send, rest) = mpsc::channel(4);
        let complete = Arc::new(AtomicBool::new(false));
        let task_complete = complete.clone();
        let owner = self.clone();
        self.tasks.spawn(async move {
            let _admitted = permit;
            let mut output = Output::Pcm {
                first: Some(first),
                send,
            };
            match owner
                .run(Call::Render(line), &mut output, &task_cancel, deadline)
                .await
            {
                Ok(()) => task_complete.store(true, Ordering::Release),
                Err(error) => {
                    if let Output::Pcm {
                        first: Some(first), ..
                    } = output
                    {
                        let _ = first.send(Err(error));
                    }
                    // After first audio the stream wrapper treats EOF without
                    // a successful terminal as interrupted and never caches it.
                }
            }
        });
        let first_chunk = until(&cancel, deadline, async {
            first_ready.await.map_err(|_| protocol())?
        })
        .await?;
        let _ = abandoned.disarm();
        Ok(NativePcmStream {
            sample_rate: RATE,
            first_chunk,
            rest,
            complete,
            cancel,
        })
    }
}

enum Call {
    Probe,
    Prepare(Line),
    Render(Line),
}
impl Call {
    fn line(&self) -> Option<&Line> {
        match self {
            Self::Probe => None,
            Self::Prepare(line) | Self::Render(line) => Some(line),
        }
    }
}

struct Line {
    background: huiyu_core::runtime_ports::VoiceAdmission,
    reference: String,
    text: String,
    seed: i64,
    speed: f64,
    instructions: &'static str,
}
impl Line {
    fn read(value: &Validated) -> Result<Self> {
        let p = &value.payload;
        if p["text_lang"] != "ja" {
            return Err(unsupported_language());
        }
        let instructions = match p["emotion"].as_str() {
            Some("gentle") => "やさしく穏やかな口調で話す。",
            Some("happy") => "明るく楽しそうな口調で話す。",
            Some("shy") => "少し恥ずかしそうに話す。",
            Some("serious") => "真剣で落ち着いた口調で話す。",
            Some("sad") => "静かに悲しそうな口調で話す。",
            Some("jealous") => "少し拗ねてやきもちを焼いた口調で話す。",
            Some("tearful") => "涙声で震えるように話す。",
            Some("angry") => "怒って強い口調で話す。",
            _ => "",
        };
        let text = p["text"]
            .as_str()
            .filter(|s| !s.trim().is_empty() && s.encode_utf16().count() <= 2000)
            .ok_or_else(|| ApiError::invalid("Irodori 台词长度无效"))?;
        let reference = p["ref_audio_path"]
            .as_str()
            .ok_or_else(|| ApiError::invalid("缺少 Irodori 参考 WAV"))?;
        Ok(Self {
            background: if p["background"] == true { value.admission.clone() } else { None },
            reference: reference.to_owned(),
            text: text.to_owned(),
            instructions,
            seed: p["seed"].as_i64().unwrap_or(1234).clamp(0, 2_147_483_647),
            speed: p["speed_factor"].as_f64().unwrap_or(1.0).clamp(0.75, 1.35),
        })
    }
}

enum Output {
    Wav(Vec<u8>),
    Pcm {
        first: Option<oneshot::Sender<Result<Bytes>>>,
        send: mpsc::Sender<std::io::Result<Bytes>>,
    },
}
impl Output {
    async fn emit(&mut self, bytes: Bytes) -> Result<()> {
        match self {
            Self::Wav(output) => output.extend_from_slice(&bytes),
            Self::Pcm { first, send } => {
                if let Some(first) = first.take() {
                    first.send(Ok(bytes)).map_err(|_| aborted())?;
                } else {
                    send.send(Ok(bytes)).await.map_err(|_| aborted())?;
                }
            }
        }
        Ok(())
    }
}

/// Install-time verification of already validated staged paths. Always closes
/// the test process; it does not claim a resident worker or activate the engine.
pub async fn probe_install(
    executable: &Path,
    model: &Path,
    cancel: &CancellationToken,
) -> Result<()> {
    let launch = Launch::pinned(executable.into(), model.into(), Arc::new(()))?;
    let processes = Arc::new(Processes::default());
    let deadline = Instant::now() + COLD_BUDGET;
    let result = match Worker::start(&processes, &launch, false, true, cancel, deadline).await {
        Ok(worker) => worker.stop(true).await,
        Err(error) => Err(error),
    };
    processes.close().await;
    result
}

async fn until<T>(
    cancel: &CancellationToken,
    deadline: Instant,
    work: impl Future<Output = Result<T>>,
) -> Result<T> {
    tokio::select! {
        biased;
        _ = cancel.cancelled() => Err(aborted()),
        _ = tokio::time::sleep_until(deadline) => Err(speech_timeout()),
        result = work => result,
    }
}

fn aborted() -> ApiError {
    cancelled()
}
pub fn missing_runtime() -> ApiError {
    failure(
        "IRODORI_RUNTIME_MISSING",
        "缺少已验证的 Irodori 原生运行器，请前往「语音与朗读」准备或修复",
    )
}
pub fn missing_model() -> ApiError {
    failure(
        "IRODORI_MODEL_MISSING",
        "缺少已验证的 Irodori v5-MF Q8_0 权重，请前往「语音与朗读」准备或修复",
    )
}
fn protocol() -> ApiError {
    failure(
        "IRODORI_PROTOCOL_INVALID",
        "Irodori 运行器或模型协议不兼容，请修复固定版本",
    )
}
fn failure(code: &str, message: &str) -> ApiError {
    ApiError::new(503, code, message)
}
pub fn unsupported_language() -> ApiError {
    ApiError::new(
        409,
        "TTS_LANGUAGE_UNSUPPORTED",
        "Irodori 仅提供日语朗读。中文请显式切换到原语音引擎",
    )
}
