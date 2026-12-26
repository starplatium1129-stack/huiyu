//! Resident native C++ CUDA VoxCPM2 worker client (stdin/stdout JSONL + raw PCM).
//! Supports streaming 48 kHz PCM synthesis, WAV synthesis, prompt preparation,
//! and explicit `reclaim` VRAM release. No Python or HTTP fallback.
use super::{
    config::Settings,
    native::NativePcmStream,
    payload::Validated,
    queue::{Permit, cancelled, speech_timeout},
};
use crate::{
    error::{ApiError, Result},
    processes::{OwnedProcess, Processes},
};
use huiyu_core::mutex::{RecoverMutex, RecoverRwLock};
use huiyu_core::runtime_ports::VoiceCoexistKind;
use bytes::Bytes;
use serde_json::{Value, json};
use std::{
    env,
    ffi::OsStr,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        Arc, Mutex as SyncMutex, RwLock,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{ChildStdin, ChildStdout, Command},
    sync::OwnedSemaphorePermit,
    time::Instant as Deadline,
};
use tokio_util::{sync::CancellationToken, task::TaskTracker};

const AUDIO_LIMIT: usize = 128 * 1024 * 1024;
use huiyu_inference::voxcpm::{disabled_by_env, discover_legacy_binary};

struct InFlight {
    _voice: Arc<OwnedSemaphorePermit>,
    _drawing: Option<OwnedSemaphorePermit>,
    _comfy: tokio::sync::OwnedMutexGuard<()>,
}

struct Lifetime {
    operation: SyncMutex<Option<InFlight>>,
    _leases: Vec<std::fs::File>,
}

struct Worker {
    process: OwnedProcess,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
    lifetime: Arc<Lifetime>,
    ready: Arc<AtomicBool>,
    vram_loaded: Arc<AtomicBool>,
    compact_loaded: Arc<AtomicBool>,
    idle: CancellationToken,
}

impl Drop for Worker {
    fn drop(&mut self) {
        self.idle.cancel();
        self.ready.store(false, Ordering::Release);
        self.vram_loaded.store(false, Ordering::Release);
        self.compact_loaded.store(false, Ordering::Release);
    }
}

#[derive(Clone, PartialEq, Eq)]
struct NativeVoxPaths {
    app_root: PathBuf,
    ai_root: PathBuf,
    model_dir: PathBuf,
    stderr_log: PathBuf,
}

const AVAILABILITY_CACHE_TTL: Duration = Duration::from_secs(2);

struct AvailabilitySnapshot {
    checked_at: Instant,
    paths: NativeVoxPaths,
    env_bin: Option<std::ffi::OsString>,
    env_quant: Option<std::ffi::OsString>,
    available: bool,
    compact: bool,
}

impl From<&Settings> for NativeVoxPaths {
    fn from(settings: &Settings) -> Self {
        Self {
            app_root: settings.voxcpm_app_root.clone(),
            ai_root: settings.voxcpm_ai_root.clone(),
            model_dir: settings.voxcpm_model_dir.clone(),
            stderr_log: settings.voxcpm_native_log.clone(),
        }
    }
}

fn resolve_managed_runner(
    app_root: &Path,
    ai_root: &Path,
    cancel: &CancellationToken,
) -> Option<crate::native_runners::ResolvedRunner> {
    #[cfg(windows)]
    if let Some(capability) = crate::generation::native::sd_cpp::cuda_capability()
        && let Some(managed) = crate::native_runners::resolve_runner(
            &ai_root.join("inference/models"),
            app_root,
            crate::native_runners::RunnerEngine::VoxCpm2,
            capability,
            cancel,
        )
    {
        return Some(managed);
    }
    // Keep explicitly configured and existing workspace runners authoritative.
    if discover_legacy_binary(app_root, ai_root).is_some() {
        return None;
    }
    let mut local = crate::native_runners::local_voice_runner(app_root, cancel)?;
    if let Some(cuda) = crate::native_runners::resolve_shared_cuda(&ai_root.join("inference/models"), cancel) {
        local.cuda_dir = Some(cuda.directory);
        local.leases.extend(cuda.leases);
    }
    Some(local)
}

pub fn discover_native_binary(app_root: &Path, ai_root: &Path) -> Option<PathBuf> {
    if disabled_by_env() {
        return None;
    }
    if let Some(explicit) = env::var_os("AICS_VOXCPM_NATIVE_BIN") {
        let p = PathBuf::from(explicit);
        if p.is_file() {
            return Some(p);
        }
        return None;
    }
    if let Some(managed) = resolve_managed_runner(app_root, ai_root, &CancellationToken::new()) {
        return Some(managed.executable);
    }
    discover_legacy_binary(app_root, ai_root)
}

/// Match the C++ worker's file selection, not the retired Python directory
/// layout. The worker still validates sizes and hashes before loading weights.
const QUANT_FILES: [&str; 2] = ["model.q4.safetensors", "model.q4.safetensors.manifest.json"];

fn missing_model_files(model_dir: &Path, preference: &str) -> Vec<&'static str> {
    let mut missing: Vec<_> = [
        "audiovae.safetensors",
        "audiovae.safetensors.manifest.json",
        "config.json",
        "tokenizer.json",
    ]
    .into_iter()
    .filter(|name| !model_dir.join(name).is_file())
    .collect();
    let has_bf16 = model_dir.join("model.safetensors").is_file();
    if matches!(preference, "q4" | "q4_int8")
        || (preference != "bf16" && !has_bf16 && QUANT_FILES.iter().any(|name| model_dir.join(name).is_file()))
    {
        missing.extend(QUANT_FILES.into_iter().filter(|name| !model_dir.join(name).is_file()));
    } else if !has_bf16 {
        missing.push("model.safetensors");
    }
    missing
}

pub fn native_missing_model_files(model_dir: &Path) -> Vec<&'static str> {
    missing_model_files(model_dir, &env::var("AICS_VOXCPM_QUANT").unwrap_or_default())
}

pub fn native_model_files_present(model_dir: &Path) -> bool {
    native_missing_model_files(model_dir).is_empty()
}

pub fn native_quant_files_present(model_dir: &Path) -> bool {
    env::var_os("AICS_VOXCPM_QUANT").as_deref() != Some(OsStr::new("bf16"))
        && QUANT_FILES.iter().all(|name| model_dir.join(name).is_file())
}

pub fn lora_files_present(raw: &str) -> (bool, bool) {
    let path = Path::new(raw.trim());
    if raw.trim().is_empty() {
        return (false, false);
    }
    let weights = if path.is_dir() { path.join("lora_weights.safetensors") } else { path.to_owned() };
    (weights.is_file(), weights.with_file_name("lora_config.json").is_file())
}

pub struct VoxCpmNative {
    paths: RwLock<NativeVoxPaths>,
    worker: Arc<tokio::sync::Mutex<Option<Worker>>>,
    processes: Arc<Processes>,
    tasks: TaskTracker,
    cancel: CancellationToken,
    ready: Arc<AtomicBool>,
    vram_loaded: Arc<AtomicBool>,
    compact_loaded: Arc<AtomicBool>,
    failed_release: AtomicBool,
    availability_cache: SyncMutex<Option<AvailabilitySnapshot>>,
}

impl VoxCpmNative {
    pub fn new(settings: &Settings, cancel: CancellationToken) -> Arc<Self> {
        Arc::new(Self {
            paths: RwLock::new(NativeVoxPaths::from(settings)),
            worker: Arc::new(tokio::sync::Mutex::new(None)),
            processes: Arc::default(),
            tasks: TaskTracker::new(),
            cancel,
            ready: Arc::new(AtomicBool::new(false)),
            vram_loaded: Arc::new(AtomicBool::new(false)),
            compact_loaded: Arc::new(AtomicBool::new(false)),
            failed_release: AtomicBool::new(false),
            availability_cache: SyncMutex::new(None),
        })
    }

    pub fn update_paths(&self, settings: &Settings) {
        *self.paths.recover_write() = NativeVoxPaths::from(settings);
        *self.availability_cache.recover_lock() = None;
    }

    fn probe_availability(&self) -> (bool, bool) {
        if self.failed_release.load(Ordering::Acquire) || disabled_by_env() {
            return (false, false);
        }
        if self.ready() {
            return (true, self.compact_loaded.load(Ordering::Acquire));
        }
        let paths = self.paths.recover_read().clone();
        let env_bin = env::var_os("AICS_VOXCPM_NATIVE_BIN");
        let env_quant = env::var_os("AICS_VOXCPM_QUANT");
        {
            let guard = self.availability_cache.recover_lock();
            if let Some(snap) = guard.as_ref()
                && snap.checked_at.elapsed() < AVAILABILITY_CACHE_TTL
                && snap.paths == paths
                && snap.env_bin == env_bin
                && snap.env_quant == env_quant
            {
                return (snap.available, snap.compact);
            }
        }
        let available = discover_native_binary(&paths.app_root, &paths.ai_root).is_some()
            && native_model_files_present(&paths.model_dir);
        let compact = available && native_quant_files_present(&paths.model_dir);
        *self.availability_cache.recover_lock() = Some(AvailabilitySnapshot {
            checked_at: Instant::now(),
            paths,
            env_bin,
            env_quant,
            available,
            compact,
        });
        (available, compact)
    }

    pub fn available(&self) -> bool {
        self.probe_availability().0
    }

    pub fn compact_available(&self) -> bool {
        self.probe_availability().1
    }

    pub fn coexist_kind(&self) -> VoiceCoexistKind {
        let compact = if self.ready() {
            self.compact_loaded.load(Ordering::Acquire)
        } else {
            self.compact_available()
        };
        if compact {
            VoiceCoexistKind::VoxCpm2Compact
        } else {
            VoiceCoexistKind::VoxCpm2
        }
    }

    pub fn ready(&self) -> bool {
        if let Ok(mut slot) = self.worker.try_lock()
            && let Some(worker) = slot.as_ref()
        {
            match worker.process.exited() {
                Ok(None) => {}
                Ok(Some(_)) => {
                    slot.take();
                }
                Err(_) => {
                    self.ready.store(false, Ordering::Release);
                    self.vram_loaded.store(false, Ordering::Release);
                    self.failed_release.store(true, Ordering::Release);
                }
            }
        }
        self.ready.load(Ordering::Acquire) && self.vram_loaded.load(Ordering::Acquire)
    }

    fn spawn(&self) -> Result<Worker> {
        let paths = self.paths.recover_read().clone();
        if self.failed_release.load(Ordering::Acquire) {
            return Err(release_error());
        }
        if disabled_by_env() {
            return Err(unavailable());
        }
        let (bin, cuda_dir, leases) = if env::var_os("AICS_VOXCPM_NATIVE_BIN").is_none()
            && let Some(managed) = resolve_managed_runner(&paths.app_root, &paths.ai_root, &self.cancel)
        {
            (managed.executable, managed.cuda_dir, managed.leases)
        } else {
            let bin = discover_legacy_binary(&paths.app_root, &paths.ai_root)
                .ok_or_else(unavailable)?;
            let models_root = paths.ai_root.join("inference/models");
            let (cuda_dir, leases) = match crate::native_runners::resolve_shared_cuda(&models_root, &self.cancel) {
                Some(shared) => (Some(shared.directory), shared.leases),
                None => (None, Vec::new()),
            };
            (bin, cuda_dir, leases)
        };
        if !native_model_files_present(&paths.model_dir) {
            return Err(unavailable());
        }
        if let Some(parent) = paths.stderr_log.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let log = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&paths.stderr_log)?;
        let mut command = Command::new(&bin);
        if let Some(cuda_dir) = &cuda_dir {
            crate::native_runners::apply_shared_cuda_env(&mut command, cuda_dir);
        }
        command
            .arg("--model-dir")
            .arg(&paths.model_dir)
            .arg("--serve")
            .current_dir(bin.parent().unwrap_or(&paths.app_root))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(log);
        let lifetime = Arc::new(Lifetime {
            operation: SyncMutex::new(None),
            _leases: leases,
        });
        let process = self
            .processes
            .spawn_with_keep_alive(&mut command, lifetime.clone())?;
        let input = process.take_input().ok_or_else(unavailable)?;
        let (output, _) = process.take_output();
        Ok(Worker {
            process,
            input,
            output: BufReader::new(output.ok_or_else(unavailable)?),
            lifetime,
            ready: self.ready.clone(),
            vram_loaded: self.vram_loaded.clone(),
            compact_loaded: self.compact_loaded.clone(),
            idle: CancellationToken::new(),
        })
    }

    async fn take_or_spawn(&self, slot: &mut Option<Worker>) -> Result<Worker> {
        match slot.take() {
            Some(worker) => match worker.process.exited() {
                Ok(None) => Ok(worker),
                Ok(Some(_)) => {
                    if worker.process.stop().await.is_err() {
                        self.failed_release.store(true, Ordering::Release);
                        return Err(release_error());
                    }
                    self.spawn()
                }
                Err(_) => {
                    self.failed_release.store(true, Ordering::Release);
                    Err(release_error())
                }
            },
            None => self.spawn(),
        }
    }

    fn park(self: &Arc<Self>, mut worker: Worker, slot: &mut Option<Worker>, vram_loaded: bool) {
        worker.lifetime.operation.recover_lock().take();
        worker.ready.store(true, Ordering::Release);
        worker.vram_loaded.store(vram_loaded, Ordering::Release);
        worker.idle = CancellationToken::new();
        let idle = worker.idle.clone();
        *slot = Some(worker);
        if !vram_loaded {
            return;
        }
        let owner = self.clone();
        self.tasks.spawn(async move {
            // Keep weights warm between chat lines, then send `reclaim` to free VRAM
            // when idle for 10 minutes or earlier under memory pressure.
            for minute in 1..=10 {
                tokio::select! {
                    _ = idle.cancelled() => return,
                    _ = owner.cancel.cancelled() => return,
                    _ = tokio::time::sleep(Duration::from_secs(60)) => {}
                }
                if minute >= 5 && !huiyu_core::host_memory::voice_memory_headroom() {
                    break;
                }
            }
            if !idle.is_cancelled() {
                let _ = owner.reclaim_vram(false).await;
            }
        });
    }

    pub async fn execute(
        self: &Arc<Self>,
        value: &Validated,
        permit: &Permit,
        deadline: Deadline,
        synthesize: bool,
    ) -> Result<Vec<u8>> {
        if self.cancel.is_cancelled() {
            return Err(cancelled());
        }
        if self.failed_release.load(Ordering::Acquire) {
            return Err(release_error());
        }
        let control = value.admission.as_ref();
        let coexist_kind = self.coexist_kind();
        let (drawing, comfy) = match control {
            Some(control) => {
                let (d, c) = control
                    .native_voice_handoff(coexist_kind, self.ready())
                    .await?;
                (d, Some(c))
            }
            None => (None, None),
        };
        let mut slot = self.worker.lock().await;
        if self.cancel.is_cancelled() {
            return Err(cancelled());
        }
        if self.failed_release.load(Ordering::Acquire) {
            return Err(release_error());
        }
        let mut worker = self.take_or_spawn(&mut slot).await?;
        worker.idle.cancel();
        if let Some(comfy_guard) = comfy {
            *worker.lifetime.operation.recover_lock() = Some(InFlight {
                _voice: permit.serial.clone(),
                _drawing: drawing,
                _comfy: comfy_guard,
            });
        }
        let id = uuid::Uuid::new_v4().to_string();
        let input = if synthesize {
            json!({
                "id": id,
                "op": "synthesize",
                "voice": value.voice,
                "lora_weights_path": value.profile.lora_weights_path,
                "payload": value.payload,
            })
        } else {
            json!({
                "id": id,
                "op": "prepare",
                "voice": value.voice,
                "lora_weights_path": value.profile.lora_weights_path,
                "ref_audio_path": value.payload["ref_audio_path"],
                "prompt_text": value.payload["prompt_text"],
            })
        };
        let work = async {
            write_json_line(&mut worker.input, &input).await?;
            let reply = read_worker_header(&mut worker.output, &id).await?;
            let length = reply["bytes"]
                .as_u64()
                .filter(|n| *n <= AUDIO_LIMIT as u64)
                .ok_or_else(protocol_error)? as usize;
            if reply["event"] != "result"
                || (synthesize && length < 64)
                || (!synthesize && length != 0)
            {
                return Err(protocol_error());
            }
            if let Some(quant) = reply["quant"].as_str() {
                worker
                    .compact_loaded
                    .store(quant != "bf16" && quant != "unloaded", Ordering::Release);
            }
            let mut audio = vec![0u8; length];
            if length > 0 {
                worker.output.read_exact(&mut audio).await?;
            }
            Ok(audio)
        };
        let result = tokio::select! {
            biased;
            _ = self.cancel.cancelled() => Err(cancelled()),
            res = tokio::time::timeout_at(deadline, work) => res.map_err(|_| speech_timeout())?,
        };
        match result {
            Ok(audio) => {
                self.park(worker, &mut slot, true);
                Ok(audio)
            }
            Err(error) => {
                if worker.process.stop().await.is_err() {
                    self.failed_release.store(true, Ordering::Release);
                    return Err(release_error());
                }
                Err(error)
            }
        }
    }

    pub async fn start_stream(
        self: &Arc<Self>,
        value: &Validated,
        permit: Permit,
        deadline: Deadline,
    ) -> Result<NativePcmStream> {
        if self.cancel.is_cancelled() {
            return Err(cancelled());
        }
        if self.failed_release.load(Ordering::Acquire) {
            return Err(release_error());
        }
        let control = value.admission.as_ref();
        let coexist_kind = self.coexist_kind();
        let (drawing, comfy) = match control {
            Some(control) => {
                let (d, c) = control
                    .native_voice_handoff(coexist_kind, self.ready())
                    .await?;
                (d, Some(c))
            }
            None => (None, None),
        };
        let mut slot = self.worker.clone().lock_owned().await;
        if self.cancel.is_cancelled() {
            return Err(cancelled());
        }
        if self.failed_release.load(Ordering::Acquire) {
            return Err(release_error());
        }
        let was_ready = slot.is_some();
        let mut worker = self.take_or_spawn(&mut slot).await?;
        worker.idle.cancel();
        if !was_ready && self.compact_available() {
            worker.compact_loaded.store(true, Ordering::Release);
        }
        if let Some(comfy_guard) = comfy {
            *worker.lifetime.operation.recover_lock() = Some(InFlight {
                _voice: permit.serial.clone(),
                _drawing: drawing,
                _comfy: comfy_guard,
            });
        }
        let id = uuid::Uuid::new_v4().to_string();
        let input = json!({
            "id": id,
            "op": "synthesize_stream",
            "voice": value.voice,
            "lora_weights_path": value.profile.lora_weights_path,
            "payload": value.payload,
        });
        let read_first = async {
            write_json_line(&mut worker.input, &input).await?;
            let reply = read_worker_header(&mut worker.output, &id).await?;
            if reply["event"] != "chunk" {
                return Err(protocol_error());
            }
            let rate = reply["rate"]
                .as_u64()
                .filter(|r| *r == 48000)
                .ok_or_else(protocol_error)? as u32;
            let length = reply["bytes"]
                .as_u64()
                .filter(|n| *n > 0 && *n <= AUDIO_LIMIT as u64 && *n % 2 == 0)
                .ok_or_else(protocol_error)? as usize;
            let mut first = vec![0u8; length];
            worker.output.read_exact(&mut first).await?;
            Ok((rate, Bytes::from(first)))
        };
        let first_result = tokio::select! {
            biased;
            _ = self.cancel.cancelled() => Err(cancelled()),
            res = tokio::time::timeout_at(deadline, read_first) => res.map_err(|_| speech_timeout())?,
        };
        let (sample_rate, first_chunk) = match first_result {
            Ok(pair) => pair,
            Err(error) => {
                if worker.process.stop().await.is_err() {
                    self.failed_release.store(true, Ordering::Release);
                    return Err(release_error());
                }
                return Err(error);
            }
        };
        let (tx, rx) = tokio::sync::mpsc::channel(8);
        let complete = Arc::new(AtomicBool::new(false));
        let producer_complete = complete.clone();
        let stream_cancel = self.cancel.child_token();
        let worker_cancel = stream_cancel.clone();
        let owner = self.clone();
        let first_len = first_chunk.len();
        tokio::spawn(async move {
            let _permit = permit;
            let mut total_bytes = first_len;
            let mut finished_cleanly = false;
            let mut cancel_sent = false;
            let drain_timeout = async {
                worker_cancel.cancelled().await;
                tokio::time::sleep(Duration::from_millis(1200)).await;
            };
            tokio::pin!(drain_timeout);
            loop {
                if worker_cancel.is_cancelled() && !cancel_sent {
                    cancel_sent = true;
                    let _ = write_json_line(&mut worker.input, &json!({"id": id, "op": "cancel"})).await;
                }
                let next_frame = tokio::select! {
                    biased;
                    _ = owner.cancel.cancelled() => break,
                    _ = &mut drain_timeout => break,
                    _ = tokio::time::sleep_until(deadline) => {
                        let _ = tx.try_send(Err(std::io::Error::new(
                            std::io::ErrorKind::TimedOut,
                            "Audio response timed out",
                        )));
                        break;
                    }
                    header = read_worker_header(&mut worker.output, &id) => header,
                };
                let reply = match next_frame {
                    Ok(reply) => reply,
                    Err(err) => {
                        let _ = tx.try_send(Err(std::io::Error::other(err.message)));
                        break;
                    }
                };
                if reply["event"] == "done" {
                    if let Some(quant) = reply["quant"].as_str() {
                        worker
                            .compact_loaded
                            .store(quant != "bf16" && quant != "unloaded", Ordering::Release);
                    }
                    finished_cleanly = true;
                    break;
                }
                if reply["event"] == "cancelled" {
                    finished_cleanly = true;
                    break;
                }
                if reply["event"] != "chunk"
                    || reply["rate"].as_u64() != Some(u64::from(sample_rate))
                {
                    let _ = tx.try_send(Err(std::io::Error::other("无效语音流帧")));
                    break;
                }
                let Some(length) = reply["bytes"]
                    .as_u64()
                    .filter(|n| *n > 0 && *n % 2 == 0)
                    .map(|n| n as usize)
                else {
                    let _ = tx.try_send(Err(std::io::Error::other("无效语音分片长度")));
                    break;
                };
                if total_bytes.saturating_add(length) > AUDIO_LIMIT {
                    let _ = tx.try_send(Err(std::io::Error::other("生成的语音超过大小上限")));
                    break;
                }
                total_bytes += length;
                let mut buf = vec![0u8; length];
                let read_ok = tokio::select! {
                    biased;
                    _ = owner.cancel.cancelled() => false,
                    _ = &mut drain_timeout => false,
                    _ = tokio::time::sleep_until(deadline) => false,
                    res = worker.output.read_exact(&mut buf) => res.is_ok(),
                };
                if !read_ok {
                    break;
                }
                tokio::select! {
                    biased;
                    _ = owner.cancel.cancelled() => break,
                    _ = worker_cancel.cancelled() => continue,
                    _ = tokio::time::sleep_until(deadline) => break,
                    res = tx.send(Ok(Bytes::from(buf))) => {
                        if res.is_err() {
                            worker_cancel.cancel();
                        }
                    }
                }
            }
            if finished_cleanly {
                owner.park(worker, &mut slot, true);
                producer_complete.store(!worker_cancel.is_cancelled(), Ordering::Release);
            } else if worker.process.stop().await.is_err() {
                owner.failed_release.store(true, Ordering::Release);
            }
        });
        Ok(NativePcmStream {
            sample_rate,
            first_chunk,
            rest: rx,
            complete,
            cancel: stream_cancel,
        })
    }

    /// Low-priority speculative synthesis using the clean-cancellable streaming
    /// protocol. Preemption or cancellation sends `op: "cancel"` and drains
    /// briefly so loaded VRAM weights remain warm for the foreground caller.
    pub async fn synthesize_speculative(
        self: &Arc<Self>,
        value: &Validated,
        permit: &Permit,
        cancel: &CancellationToken,
        deadline: Deadline,
    ) -> Result<Option<(Vec<u8>, u32)>> {
        if cancel.is_cancelled() || self.cancel.is_cancelled() {
            return Ok(None);
        }
        if self.failed_release.load(Ordering::Acquire) {
            return Err(release_error());
        }
        let control = value.admission.as_ref();
        let coexist_kind = self.coexist_kind();
        if let Some(control) = control {
            if !control.can_prewarm_voice(coexist_kind, self.ready()).await {
                return Ok(None);
            }
        }
        let Ok(mut slot) = self.worker.try_lock() else {
            return Ok(None);
        };
        if cancel.is_cancelled() || self.cancel.is_cancelled() {
            return Ok(None);
        }
        if self.failed_release.load(Ordering::Acquire) {
            return Err(release_error());
        }
        let was_ready = slot.is_some();
        let mut worker = self.take_or_spawn(&mut slot).await?;
        worker.idle.cancel();
        if !was_ready && self.compact_available() {
            worker.compact_loaded.store(true, Ordering::Release);
        }
        let _voice_serial = permit.serial.clone();
        let id = uuid::Uuid::new_v4().to_string();
        let input = json!({
            "id": id,
            "op": "synthesize_stream",
            "voice": value.voice,
            "lora_weights_path": value.profile.lora_weights_path,
            "payload": value.payload,
        });
        if write_json_line(&mut worker.input, &input).await.is_err() {
            if worker.process.stop().await.is_err() {
                self.failed_release.store(true, Ordering::Release);
                return Err(release_error());
            }
            return Ok(None);
        }
        let mut pcm = Vec::new();
        let mut sample_rate: Option<u32> = None;
        let mut finished_cleanly = false;
        let mut completed_audio = false;
        let mut cancel_sent = false;
        let drain_timeout = async {
            cancel.cancelled().await;
            tokio::time::sleep(Duration::from_millis(800)).await;
        };
        tokio::pin!(drain_timeout);
        loop {
            if cancel.is_cancelled() && !cancel_sent {
                cancel_sent = true;
                let _ = write_json_line(&mut worker.input, &json!({"id": id, "op": "cancel"})).await;
            }
            let next_frame = tokio::select! {
                biased;
                _ = self.cancel.cancelled() => break,
                _ = &mut drain_timeout => break,
                _ = tokio::time::sleep_until(deadline) => {
                    if !cancel_sent {
                        let _ = write_json_line(&mut worker.input, &json!({"id": id, "op": "cancel"})).await;
                    }
                    break;
                }
                header = read_worker_header(&mut worker.output, &id) => header,
            };
            let Ok(reply) = next_frame else {
                break;
            };
            if reply["event"] == "done" {
                if let Some(quant) = reply["quant"].as_str() {
                    worker
                        .compact_loaded
                        .store(quant != "bf16" && quant != "unloaded", Ordering::Release);
                }
                finished_cleanly = true;
                completed_audio = !cancel.is_cancelled() && !pcm.is_empty() && sample_rate.is_some();
                break;
            }
            if reply["event"] == "cancelled" {
                finished_cleanly = true;
                break;
            }
            if reply["event"] != "chunk" {
                break;
            }
            let Some(rate) = reply["rate"].as_u64().filter(|r| *r == 48000).map(|r| r as u32) else {
                break;
            };
            let Some(length) = reply["bytes"]
                .as_u64()
                .filter(|n| *n > 0 && *n % 2 == 0)
                .map(|n| n as usize)
            else {
                break;
            };
            if pcm.len().saturating_add(length) > AUDIO_LIMIT {
                break;
            }
            sample_rate = Some(rate);
            let mut buf = vec![0u8; length];
            let read_ok = tokio::select! {
                biased;
                _ = self.cancel.cancelled() => false,
                _ = &mut drain_timeout => false,
                _ = tokio::time::sleep_until(deadline) => false,
                res = worker.output.read_exact(&mut buf) => res.is_ok(),
            };
            if !read_ok {
                break;
            }
            if !cancel.is_cancelled() {
                pcm.extend_from_slice(&buf);
            }
        }
        if finished_cleanly {
            self.park(worker, &mut slot, true);
            if completed_audio && !cancel.is_cancelled() {
                if let Some(rate) = sample_rate {
                    return Ok(Some((pcm, rate)));
                }
            }
            return Ok(None);
        }
        if worker.process.stop().await.is_err() {
            self.failed_release.store(true, Ordering::Release);
            return Err(release_error());
        }
        Ok(None)
    }

    /// Release GPU VRAM using the resident worker's `reclaim` command.
    /// Falls back to stopping the process if `reclaim` fails or `stop_process` is true.
    pub async fn reclaim_vram(self: &Arc<Self>, stop_process: bool) -> Result<()> {
        let mut slot = self.worker.lock().await;
        if self.failed_release.load(Ordering::Acquire) {
            return Err(release_error());
        }
        let Some(mut worker) = slot.take() else {
            self.vram_loaded.store(false, Ordering::Release);
            return Ok(());
        };
        worker.idle.cancel();
        if !stop_process && matches!(worker.process.exited(), Ok(None)) {
            let id = uuid::Uuid::new_v4().to_string();
            let req = json!({"id": id, "op": "reclaim"});
            let ok = tokio::time::timeout(Duration::from_secs(8), async {
                write_json_line(&mut worker.input, &req).await?;
                let reply = read_worker_header(&mut worker.output, &id).await?;
                Ok::<bool, ApiError>(
                    reply["event"] == "reclaimed" && reply["vramLoaded"] == false,
                )
            })
            .await
            .ok()
            .and_then(Result::ok)
            .unwrap_or(false);
            if ok {
                self.park(worker, &mut slot, false);
                return Ok(());
            }
        }
        if worker.process.stop().await.is_err() {
            self.failed_release.store(true, Ordering::Release);
            return Err(release_error());
        }
        Ok(())
    }

    pub async fn retire(self: &Arc<Self>) -> Result<()> {
        self.reclaim_vram(false).await
    }

    pub async fn close(&self) {
        self.cancel.cancel();
        self.processes.close().await;
        self.worker.lock().await.take();
        self.tasks.close();
        self.tasks.wait().await;
    }
}

async fn write_json_line(input: &mut ChildStdin, value: &Value) -> Result<()> {
    let mut bytes = serde_json::to_vec(value)?;
    bytes.push(b'\n');
    input.write_all(&bytes).await?;
    input.flush().await?;
    Ok(())
}

async fn read_worker_header(output: &mut BufReader<ChildStdout>, expected_id: &str) -> Result<Value> {
    let mut header = Vec::new();
    let size = output.take(16385).read_until(b'\n', &mut header).await?;
    if size == 0 {
        return Err(ApiError::new(
            502,
            "TTS_WORKER_EXITED",
            "原生 VoxCPM2 进程提前退出",
        ));
    }
    if size > 16384 || header.last() != Some(&b'\n') {
        return Err(protocol_error());
    }
    let reply: Value = serde_json::from_slice(&header).map_err(|_| protocol_error())?;
    if reply["id"] != expected_id {
        return Err(protocol_error());
    }
    if reply["event"] == "error" {
        if reply["code"] == "TTS_OUT_OF_MEMORY" {
            return Err(ApiError::new(
                503,
                "TTS_OUT_OF_MEMORY",
                "原生 VoxCPM2 显存不足",
            ));
        }
        return Err(ApiError::new(
            502,
            "TTS_FAILED",
            reply["message"]
                .as_str()
                .unwrap_or("原生 VoxCPM2 加载或生成失败"),
        ));
    }
    Ok(reply)
}

fn unavailable() -> ApiError {
    ApiError::new(503, "TTS_UNAVAILABLE", "原生 VoxCPM2 运行环境不可用")
}

fn protocol_error() -> ApiError {
    ApiError::new(502, "TTS_FAILED", "原生 VoxCPM2 进程返回了无效数据")
}

fn release_error() -> ApiError {
    ApiError::new(
        503,
        "TERMINATION_UNCONFIRMED",
        "VoxCPM2 显存未能正常释放，请重启应用",
    )
}
