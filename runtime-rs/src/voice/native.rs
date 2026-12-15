use super::{
    config::Settings,
    payload::Validated,
    queue::{Permit, cancelled, speech_timeout},
};
use crate::{
    control::{ControlService, VoiceCoexistKind},
    error::{ApiError, Result},
    processes::{OwnedProcess, Processes},
};
use axum::body::Bytes;
use serde_json::{Value, json};
use std::{
    path::PathBuf,
    process::Stdio,
    sync::{
        Arc, Mutex as SyncMutex, RwLock, Weak,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{ChildStdin, ChildStdout, Command},
    sync::OwnedSemaphorePermit,
    time::Instant as Deadline,
};
use tokio_util::{sync::CancellationToken, task::TaskTracker};

const AUDIO_LIMIT: usize = 128 * 1024 * 1024;

struct InFlight {
    _voice: Arc<OwnedSemaphorePermit>,
    _drawing: Option<OwnedSemaphorePermit>,
    _comfy: tokio::sync::OwnedMutexGuard<()>,
}

// The process pool retains this while termination is unconfirmed, including
// after the HTTP caller disappears. Neither GPU admission nor the private
// configuration directory may be released before the worker has exited.
struct Lifetime {
    operation: SyncMutex<Option<InFlight>>,
    _directory: Option<tempfile::TempDir>,
    _leases: Vec<std::fs::File>,
}

struct Worker {
    process: OwnedProcess,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
    lifetime: Arc<Lifetime>,
    ready: Arc<AtomicBool>,
    vram_loaded: Arc<AtomicBool>,
    zero_python: bool,
    idle: CancellationToken,
}
impl Drop for Worker {
    fn drop(&mut self) {
        self.idle.cancel();
        self.ready.store(false, Ordering::Release);
        self.vram_loaded.store(false, Ordering::Release);
    }
}

#[derive(Clone)]
struct NativePaths {
    app_root: PathBuf,
    ai_root: PathBuf,
    gsv_base_dir: PathBuf,
    python: PathBuf,
    source: PathBuf,
    config: PathBuf,
    script: PathBuf,
    temp_root: PathBuf,
    log: PathBuf,
}

impl From<&Settings> for NativePaths {
    fn from(settings: &Settings) -> Self {
        Self {
            app_root: settings.voxcpm_app_root.clone(),
            ai_root: settings.voxcpm_ai_root.clone(),
            gsv_base_dir: settings.voxcpm_ai_root.join("Voice/models/pretrained/gsv-native"),
            python: settings.native_python.clone(),
            source: settings.native_source.clone(),
            config: settings.native_config.clone(),
            script: settings.native_script.clone(),
            temp_root: settings.native_temp.clone(),
            log: settings.native_log.clone(),
        }
    }
}

pub(crate) fn gsv_native_disabled() -> bool {
    std::env::var("AICS_GSV_NATIVE").as_deref() == Ok("0")
}

pub(crate) fn resolve_ort_dll(ai_root: &std::path::Path) -> Option<PathBuf> {
    let models_root = ai_root.join("inference/models");
    if !huiyu_inference::onnx_runtime::is_installed(&models_root) {
        return None;
    }
    let dll = models_root.join("_runners/onnxruntime/onnxruntime.dll");
    dll.is_file().then_some(dll)
}

pub(crate) fn gsv_base_models_present(ai_root: &std::path::Path) -> bool {
    let base = ai_root.join("Voice/models/pretrained/gsv-native");
    ["base.manifest.json", "cnhubert.onnx", "sv_eres2net.onnx"]
        .iter()
        .all(|name| base.join(name).is_file())
}

pub(crate) fn resolve_voice_onnx_dir(sovits_path: &str, gpt_path: &str) -> Option<PathBuf> {
    // The synthesis payload needs both paths even when they refer to the
    // same ONNX directory. Do not advertise a half-configured voice as ready.
    if sovits_path.trim().is_empty() || gpt_path.trim().is_empty() {
        return None;
    }
    for raw in [sovits_path, gpt_path] {
        let p = std::path::Path::new(raw.trim());
        if p.is_dir() && p.join("voice.manifest.json").is_file() {
            return Some(p.to_path_buf());
        }
        if let Some(parent) = p.parent() {
            if let Some(grandparent) = parent.parent() {
                let sibling = grandparent.join("onnx");
                if sibling.join("voice.manifest.json").is_file() {
                    return Some(sibling);
                }
            }
            let child = parent.join("onnx");
            if child.join("voice.manifest.json").is_file() {
                return Some(child);
            }
            if parent.join("voice.manifest.json").is_file() {
                return Some(parent.to_path_buf());
            }
        }
    }
    None
}

fn resolve_gsv_runner(
    app_root: &std::path::Path,
    ai_root: &std::path::Path,
    cancel: &CancellationToken,
) -> Option<(PathBuf, Vec<std::fs::File>)> {
    if gsv_native_disabled() {
        return None;
    }
    if let Some(explicit) = std::env::var_os("AICS_GSV_NATIVE_BIN") {
        let p = PathBuf::from(explicit);
        return p.is_file().then_some((p, Vec::new()));
    }
    if let Some(managed) = huiyu_inference::native_runners::resolve_gsv_managed_runner(
        &ai_root.join("inference/models"),
        app_root,
        cancel,
    ) {
        return Some((managed.executable, managed.leases));
    }
    if let Some(managed) = huiyu_inference::native_runners::local_gsv_runner(app_root, cancel) {
        return Some((managed.executable, managed.leases));
    }
    let exe_name = huiyu_inference::native_runners::GSV_EXECUTABLE;
    for candidate in [
        app_root.join("Tools/voice/native").join(exe_name),
        app_root.join("runtime/tmp/gsv-native").join(exe_name),
        ai_root.join("Voice/native").join(exe_name),
    ] {
        if candidate.is_file() {
            return Some((candidate, Vec::new()));
        }
    }
    None
}

pub(crate) fn discover_gsv_native_binary(app_root: &std::path::Path, ai_root: &std::path::Path) -> Option<PathBuf> {
    resolve_gsv_runner(app_root, ai_root, &CancellationToken::new()).map(|(exe, _)| exe)
}

pub(super) struct NativePcmStream {
    pub sample_rate: u32,
    pub first_chunk: Bytes,
    pub rest: tokio::sync::mpsc::Receiver<std::io::Result<Bytes>>,
    pub complete: Arc<AtomicBool>,
    pub cancel: CancellationToken,
}

pub(super) struct Native {
    paths: RwLock<NativePaths>,
    worker: Arc<tokio::sync::Mutex<Option<Worker>>>,
    control: RwLock<Weak<ControlService>>,
    processes: Arc<Processes>,
    tasks: TaskTracker,
    cancel: CancellationToken,
    ready: Arc<AtomicBool>,
    vram_loaded: Arc<AtomicBool>,
    failed_release: AtomicBool,
}
impl Native {
    pub fn new(settings: &Settings, cancel: CancellationToken) -> Arc<Self> {
        Arc::new(Self {
            paths: RwLock::new(NativePaths::from(settings)),
            worker: Arc::new(tokio::sync::Mutex::new(None)),
            control: RwLock::new(Weak::new()),
            processes: Arc::default(),
            tasks: TaskTracker::new(),
            cancel,
            ready: Arc::new(AtomicBool::new(false)),
            vram_loaded: Arc::new(AtomicBool::new(false)),
            failed_release: AtomicBool::new(false),
        })
    }

    pub fn update_paths(&self, settings: &Settings) {
        *self.paths.write().unwrap() = NativePaths::from(settings);
    }

    pub fn bind_control(&self, control: &Arc<ControlService>) {
        *self.control.write().unwrap() = Arc::downgrade(control);
    }

    pub fn zero_python_available(&self) -> bool {
        if self.failed_release.load(Ordering::Acquire) || gsv_native_disabled() {
            return false;
        }
        let paths = self.paths.read().unwrap().clone();
        discover_gsv_native_binary(&paths.app_root, &paths.ai_root).is_some()
            && resolve_ort_dll(&paths.ai_root).is_some()
            && gsv_base_models_present(&paths.ai_root)
    }

    pub fn files_present(&self) -> bool {
        let paths = self.paths.read().unwrap().clone();
        if self.failed_release.load(Ordering::Acquire) {
            return false;
        }
        let native_zero_py = discover_gsv_native_binary(&paths.app_root, &paths.ai_root).is_some()
            && resolve_ort_dll(&paths.ai_root).is_some()
            && gsv_base_models_present(&paths.ai_root);
        let legacy_py = paths.python.is_file()
            && paths.script.is_file()
            && paths.config.is_file()
            && paths
                .source
                .join("GPT_SoVITS/TTS_infer_pack/TTS.py")
                .is_file();
        native_zero_py || legacy_py
    }

    pub fn ready(&self) -> bool {
        if let Ok(mut slot) = self.worker.try_lock() {
            if let Some(worker) = slot.as_ref() {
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
        }
        self.ready.load(Ordering::Acquire) && self.vram_loaded.load(Ordering::Acquire)
    }

    fn spawn(&self) -> Result<Worker> {
        let paths_cfg = self.paths.read().unwrap().clone();
        if self.failed_release.load(Ordering::Acquire) {
            return Err(ApiError::new(
                503,
                "TTS_UNAVAILABLE",
                "本机语音进程释放异常，请重启绘遇后再试",
            ));
        }
        // Prefer the zero-Python native Rust/ONNX worker when available.
        let native_bin = resolve_gsv_runner(&paths_cfg.app_root, &paths_cfg.ai_root, &self.cancel);
        let ort_dll = resolve_ort_dll(&paths_cfg.ai_root);
        let base_ready = gsv_base_models_present(&paths_cfg.ai_root);
        if let (Some((executable, leases)), Some(ort_dll)) = (native_bin, ort_dll)
            && base_ready
        {
            let mut command = Command::new(&executable);
            command
                .arg("--serve")
                .arg("--ort-dll")
                .arg(&ort_dll)
                .arg("--base-dir")
                .arg(&paths_cfg.gsv_base_dir)
                .arg("--ep")
                .arg(std::env::var("AICS_GSV_NATIVE_EP").unwrap_or_else(|_| "dml".into()))
                .stdin(Stdio::piped())
                .stdout(Stdio::piped());
            if let Some(ort_dir) = ort_dll.parent() {
                let mut paths = vec![ort_dir.to_path_buf()];
                paths.extend(std::env::split_paths(
                    &std::env::var_os("PATH").unwrap_or_default(),
                ));
                command.env(
                    "PATH",
                    std::env::join_paths(paths).map_err(|_| unavailable())?,
                );
            }
            if let Some(parent) = paths_cfg.log.parent() {
                std::fs::create_dir_all(parent)?;
            }
            let log = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(&paths_cfg.log)?;
            command.stderr(log);
            let lifetime = Arc::new(Lifetime {
                operation: SyncMutex::new(None),
                _directory: None,
                _leases: leases,
            });
            let process = self
                .processes
                .spawn_with_keep_alive(&mut command, lifetime.clone())?;
            let input = process.take_input().ok_or_else(unavailable)?;
            let (output, _) = process.take_output();
            return Ok(Worker {
                process,
                input,
                output: BufReader::new(output.ok_or_else(unavailable)?),
                lifetime,
                ready: self.ready.clone(),
                vram_loaded: self.vram_loaded.clone(),
                zero_python: true,
                idle: CancellationToken::new(),
            });
        }

        // Legacy Python fallback only when every Python file is already present.
        let legacy_ready = paths_cfg.python.is_file()
            && paths_cfg.script.is_file()
            && paths_cfg.config.is_file()
            && paths_cfg
                .source
                .join("GPT_SoVITS/TTS_infer_pack/TTS.py")
                .is_file();
        if !legacy_ready {
            let mut missing_native = Vec::new();
            if discover_gsv_native_binary(&paths_cfg.app_root, &paths_cfg.ai_root).is_none() {
                missing_native.push("GPT-SoVITS 原生执行器 (huiyu-gsv.exe)");
            }
            if resolve_ort_dll(&paths_cfg.ai_root).is_none() {
                missing_native.push("ONNX Runtime 运行库");
            }
            if !base_ready {
                missing_native.push("基础声学模型 (Voice/models/pretrained/gsv-native)");
            }
            return Err(ApiError::new(
                503,
                "TTS_UNAVAILABLE",
                format!(
                    "缺少 GPT-SoVITS 原生运行环境（{}），请前往「控制室 → 语音与朗读」查看环境状态",
                    missing_native.join("、")
                ),
            ));
        }
        std::fs::create_dir_all(&paths_cfg.temp_root)?;
        let directory = tempfile::Builder::new()
            .prefix("native-")
            .tempdir_in(&paths_cfg.temp_root)?;
        let mut command = Command::new(&paths_cfg.python);
        command
            .arg("-u")
            .arg(&paths_cfg.script)
            .arg("--source")
            .arg(&paths_cfg.source)
            .arg("--config")
            .arg(&paths_cfg.config)
            .arg("--runtime")
            .arg(directory.path())
            .current_dir(&paths_cfg.source)
            .env("PYTHONUTF8", "1")
            .env("PYTHONDONTWRITEBYTECODE", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped());
        if let Some(root) = paths_cfg.python.parent() {
            let mut paths = vec![
                root.to_path_buf(),
                root.join("Scripts"),
                root.join("Library/bin"),
                paths_cfg.source.clone(),
            ];
            paths.extend(std::env::split_paths(
                &std::env::var_os("PATH").unwrap_or_default(),
            ));
            command.env(
                "PATH",
                std::env::join_paths(paths).map_err(|_| unavailable())?,
            );
        }
        if let Some(parent) = paths_cfg.log.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let log = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&paths_cfg.log)?;
        command.stderr(log);
        let lifetime = Arc::new(Lifetime {
            operation: SyncMutex::new(None),
            _directory: Some(directory),
            _leases: Vec::new(),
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
            zero_python: false,
            idle: CancellationToken::new(),
        })
    }

    fn park(self: &Arc<Self>, mut worker: Worker, slot: &mut Option<Worker>, vram_loaded: bool) {
        worker.lifetime.operation.lock().unwrap().take();
        worker.ready.store(true, Ordering::Release);
        worker.vram_loaded.store(vram_loaded, Ordering::Release);
        worker.idle = CancellationToken::new();
        let idle = worker.idle.clone();
        let zero_python = worker.zero_python;
        *slot = Some(worker);
        if !vram_loaded {
            return;
        }
        let owner = self.clone();
        self.tasks.spawn(async move {
            if zero_python {
                // Keep zero-Python GSV weights warm between chat lines, then send `reclaim`
                // to free VRAM after 10 min idle or 5 min under memory pressure.
                for minute in 1..=10 {
                    tokio::select! {
                        _ = idle.cancelled() => return,
                        _ = owner.cancel.cancelled() => return,
                        _ = tokio::time::sleep(Duration::from_secs(60)) => {}
                    }
                    if minute >= 5 && !crate::control::voice_memory_headroom() {
                        break;
                    }
                }
                if !idle.is_cancelled() {
                    let _ = owner.reclaim_vram(false).await;
                }
                return;
            }
            // Legacy Python fallback keeps the previous stop-process idle retirement.
            for minute in 1..=20 {
                tokio::select! {
                    _ = idle.cancelled() => return,
                    _ = owner.cancel.cancelled() => return,
                    _ = tokio::time::sleep(Duration::from_secs(60)) => {}
                }
                if minute >= 10 && !crate::control::voice_memory_headroom() {
                    break;
                }
            }
            let mut slot = owner.worker.lock().await;
            if !idle.is_cancelled()
                && let Some(worker) = slot.take()
                && worker.process.stop().await.is_err()
            {
                owner.failed_release.store(true, Ordering::Release);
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
        let control = self
            .control
            .read()
            .unwrap()
            .upgrade()
            .ok_or_else(unavailable)?;
        let (drawing, comfy) = control
            .native_voice_handoff(VoiceCoexistKind::GptSoVits, self.ready())
            .await?;
        let mut slot = self.worker.lock().await;
        if self.cancel.is_cancelled() {
            return Err(cancelled());
        }
        // Idle retirement may have failed while this request waited for the
        // worker lock. Do not start a second model in that case.
        if self.failed_release.load(Ordering::Acquire) {
            return Err(release_error());
        }
        let mut worker = match slot.take() {
            Some(worker) => match worker.process.exited() {
                Ok(None) => worker,
                Ok(Some(_)) => {
                    if worker.process.stop().await.is_err() {
                        self.failed_release.store(true, Ordering::Release);
                        return Err(release_error());
                    }
                    self.spawn()?
                }
                Err(_) => {
                    self.failed_release.store(true, Ordering::Release);
                    return Err(release_error());
                }
            },
            None => self.spawn()?,
        };
        worker.idle.cancel();
        *worker.lifetime.operation.lock().unwrap() = Some(InFlight {
            _voice: permit.serial.clone(),
            _drawing: drawing,
            _comfy: comfy,
        });
        let id = uuid::Uuid::new_v4().to_string();
        let input = json!({"id": id, "op": if synthesize { "synthesize" } else { "prepare" },
            "gpt":value.profile.gpt_weights_path,"sovits":value.profile.sovits_weights_path,"payload":value.payload});
        let work = async {
            let mut bytes = serde_json::to_vec(&input)?;
            bytes.push(b'\n');
            worker.input.write_all(&bytes).await?;
            worker.input.flush().await?;
            let mut header = Vec::new();
            let size = (&mut worker.output)
                .take(16385)
                .read_until(b'\n', &mut header)
                .await?;
            if size == 0 {
                return Err(ApiError::new(502, "TTS_WORKER_EXITED", "本机语音进程提前退出"));
            }
            if size > 16384 || header.last() != Some(&b'\n') {
                return Err(protocol_error());
            }
            let reply: Value = serde_json::from_slice(&header).map_err(|_| protocol_error())?;
            if reply["id"] != id {
                return Err(protocol_error());
            }
            if reply["event"] == "error" {
                if reply["code"] == "TTS_OUT_OF_MEMORY" {
                    return Err(ApiError::new(503, "TTS_OUT_OF_MEMORY", "本机语音可用内存不足"));
                }
                return Err(ApiError::new(
                    502,
                    "TTS_FAILED",
                    reply["message"]
                        .as_str()
                        .unwrap_or("语音模型加载或生成失败"),
                ));
            }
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
            let mut audio = vec![0; length];
            worker.output.read_exact(&mut audio).await?;
            Ok(audio)
        };
        let result = tokio::select! {
            biased;
            _ = self.cancel.cancelled() => Err(cancelled()),
            result = tokio::time::timeout_at(deadline, work) => result.map_err(|_| speech_timeout())?,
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
        let control = self
            .control
            .read()
            .unwrap()
            .upgrade()
            .ok_or_else(unavailable)?;
        let (drawing, comfy) = control
            .native_voice_handoff(VoiceCoexistKind::GptSoVits, self.ready())
            .await?;
        let mut slot = self.worker.clone().lock_owned().await;
        if self.cancel.is_cancelled() {
            return Err(cancelled());
        }
        if self.failed_release.load(Ordering::Acquire) {
            return Err(release_error());
        }
        let mut worker = match slot.take() {
            Some(worker) => match worker.process.exited() {
                Ok(None) => worker,
                Ok(Some(_)) => {
                    if worker.process.stop().await.is_err() {
                        self.failed_release.store(true, Ordering::Release);
                        return Err(release_error());
                    }
                    self.spawn()?
                }
                Err(_) => {
                    self.failed_release.store(true, Ordering::Release);
                    return Err(release_error());
                }
            },
            None => self.spawn()?,
        };
        worker.idle.cancel();
        *worker.lifetime.operation.lock().unwrap() = Some(InFlight {
            _voice: permit.serial.clone(),
            _drawing: drawing,
            _comfy: comfy,
        });
        let id = uuid::Uuid::new_v4().to_string();
        let input = json!({
            "id": id,
            "op": "synthesize_stream",
            "gpt": value.profile.gpt_weights_path,
            "sovits": value.profile.sovits_weights_path,
            "payload": value.payload,
        });
        let read_first = async {
            let mut bytes = serde_json::to_vec(&input)?;
            bytes.push(b'\n');
            worker.input.write_all(&bytes).await?;
            worker.input.flush().await?;
            let reply = read_worker_header(&mut worker.output, &id).await?;
            if reply["event"] != "chunk" {
                return Err(protocol_error());
            }
            let rate = reply["rate"]
                .as_u64()
                .filter(|r| (8000..=96000).contains(r))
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
            result = tokio::time::timeout_at(deadline, read_first) => result.map_err(|_| speech_timeout())?,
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
                if worker.zero_python && worker_cancel.is_cancelled() && !cancel_sent {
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
                    finished_cleanly = true;
                    break;
                }
                if reply["event"] == "cancelled" {
                    finished_cleanly = true;
                    break;
                }
                if reply["event"] != "chunk" || reply["rate"].as_u64() != Some(u64::from(sample_rate)) {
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
                        if res.is_err() { worker_cancel.cancel(); }
                    },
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

    /// Low-priority speculative synthesis for zero-Python GPT-SoVITS.
    /// Preemption or cancellation sends `op: "cancel"` and drains briefly so
    /// loaded VRAM weights remain warm for foreground playback.
    pub async fn synthesize_speculative(
        self: &Arc<Self>,
        value: &Validated,
        permit: &Permit,
        cancel: &CancellationToken,
        deadline: Deadline,
    ) -> Result<Option<(Vec<u8>, u32)>> {
        if cancel.is_cancelled() || self.cancel.is_cancelled() || !self.zero_python_available() {
            return Ok(None);
        }
        if resolve_voice_onnx_dir(
            &value.profile.sovits_weights_path,
            &value.profile.gpt_weights_path,
        )
        .is_none()
        {
            return Ok(None);
        }
        if self.failed_release.load(Ordering::Acquire) {
            return Err(release_error());
        }
        let control = self.control.read().unwrap().upgrade();
        if let Some(control) = control.as_ref() {
            if !control
                .can_prewarm_voice(VoiceCoexistKind::GptSoVits, self.ready())
                .await
            {
                return Ok(None);
            }
        }
        let Ok(mut slot) = self.worker.clone().try_lock_owned() else {
            return Ok(None);
        };
        if cancel.is_cancelled() || self.cancel.is_cancelled() {
            return Ok(None);
        }
        if self.failed_release.load(Ordering::Acquire) {
            return Err(release_error());
        }
        let mut worker = match slot.take() {
            Some(worker) => match worker.process.exited() {
                Ok(None) => worker,
                Ok(Some(_)) => {
                    if worker.process.stop().await.is_err() {
                        self.failed_release.store(true, Ordering::Release);
                        return Err(release_error());
                    }
                    self.spawn()?
                }
                Err(_) => {
                    self.failed_release.store(true, Ordering::Release);
                    return Err(release_error());
                }
            },
            None => self.spawn()?,
        };
        if !worker.zero_python {
            self.park(worker, &mut slot, true);
            return Ok(None);
        }
        worker.idle.cancel();
        let _voice_serial = permit.serial.clone();
        let id = uuid::Uuid::new_v4().to_string();
        let input = json!({
            "id": id,
            "op": "synthesize_stream",
            "gpt": value.profile.gpt_weights_path,
            "sovits": value.profile.sovits_weights_path,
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
            let Some(rate) = reply["rate"]
                .as_u64()
                .filter(|r| (8000..=96000).contains(r))
                .map(|r| r as u32)
            else {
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

    /// Release GPU VRAM using the resident zero-Python worker's `reclaim` command.
    /// Falls back to stopping the process for legacy Python workers or if `reclaim` fails.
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
        if !stop_process && worker.zero_python && matches!(worker.process.exited(), Ok(None)) {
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

    pub async fn retire(self: &Arc<Self>, idle: Arc<OwnedSemaphorePermit>) -> Result<()> {
        let owner = self.clone();
        // Keep voice admission until VRAM release/exit is confirmed, even if its
        // caller is cancelled while waiting for release.
        self.tasks
            .spawn(async move {
                let _idle = idle;
                owner.reclaim_vram(false).await
            })
            .await
            .map_err(|_| release_error())?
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
            "本机语音进程提前退出",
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
                "本机语音可用内存不足",
            ));
        }
        return Err(ApiError::new(
            502,
            "TTS_FAILED",
            reply["message"]
                .as_str()
                .unwrap_or("语音模型加载或生成失败"),
        ));
    }
    Ok(reply)
}

fn unavailable() -> ApiError {
    ApiError::new(503, "TTS_UNAVAILABLE", "本地语音运行环境不可用")
}
fn protocol_error() -> ApiError {
    ApiError::new(502, "TTS_FAILED", "本地语音运行进程返回了无效数据")
}
fn release_error() -> ApiError {
    ApiError::new(
        503,
        "TERMINATION_UNCONFIRMED",
        "语音显存释放未确认，请完全退出并重启应用",
    )
}
