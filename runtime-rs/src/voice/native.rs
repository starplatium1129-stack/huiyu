use super::{
    config::Settings,
    payload::Validated,
    queue::{Permit, cancelled, speech_timeout},
    translation::Translation,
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
    _translation: Arc<Permit>,
    _drawing: Option<OwnedSemaphorePermit>,
    _comfy: tokio::sync::OwnedMutexGuard<()>,
}

// The process pool retains this while termination is unconfirmed, including
// after the HTTP caller disappears. Neither GPU admission nor the private
// configuration directory may be released before the worker has exited.
struct Lifetime {
    operation: SyncMutex<Option<InFlight>>,
    _directory: tempfile::TempDir,
}

struct Worker {
    process: OwnedProcess,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
    lifetime: Arc<Lifetime>,
    ready: Arc<AtomicBool>,
    idle: CancellationToken,
}
impl Drop for Worker {
    fn drop(&mut self) {
        self.idle.cancel();
        self.ready.store(false, Ordering::Release);
    }
}

#[derive(Clone)]
struct NativePaths {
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
            python: settings.native_python.clone(),
            source: settings.native_source.clone(),
            config: settings.native_config.clone(),
            script: settings.native_script.clone(),
            temp_root: settings.native_temp.clone(),
            log: settings.native_log.clone(),
        }
    }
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
    translation: Arc<Translation>,
    control: RwLock<Weak<ControlService>>,
    processes: Arc<Processes>,
    tasks: TaskTracker,
    cancel: CancellationToken,
    ready: Arc<AtomicBool>,
    failed_release: AtomicBool,
}
impl Native {
    pub fn new(
        settings: &Settings,
        cancel: CancellationToken,
        translation: Arc<Translation>,
    ) -> Arc<Self> {
        Arc::new(Self {
            paths: RwLock::new(NativePaths::from(settings)),
            worker: Arc::new(tokio::sync::Mutex::new(None)),
            translation,
            control: RwLock::new(Weak::new()),
            processes: Arc::default(),
            tasks: TaskTracker::new(),
            cancel,
            ready: Arc::new(AtomicBool::new(false)),
            failed_release: AtomicBool::new(false),
        })
    }

    pub fn update_paths(&self, settings: &Settings) {
        *self.paths.write().unwrap() = NativePaths::from(settings);
    }

    pub fn bind_control(&self, control: &Arc<ControlService>) {
        *self.control.write().unwrap() = Arc::downgrade(control);
    }

    pub fn files_present(&self) -> bool {
        let paths = self.paths.read().unwrap().clone();
        !self.failed_release.load(Ordering::Acquire)
            && paths.python.is_file()
            && paths.script.is_file()
            && paths.config.is_file()
            && paths
                .source
                .join("GPT_SoVITS/TTS_infer_pack/TTS.py")
                .is_file()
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
                        self.failed_release.store(true, Ordering::Release);
                    }
                }
            }
        }
        self.ready.load(Ordering::Acquire)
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
        let mut missing = Vec::new();
        if !paths_cfg.python.is_file() {
            missing.push("GPT-SoVITS-env (python.exe)");
        }
        if !paths_cfg
            .source
            .join("GPT_SoVITS/TTS_infer_pack/TTS.py")
            .is_file()
        {
            missing.push("GPT-SoVITS 目录");
        }
        if !paths_cfg.config.is_file() {
            missing.push("Voice/config/tts_infer.yaml");
        }
        if !paths_cfg.script.is_file() {
            return Err(ApiError::new(
                503,
                "VOICE_APP_FILES_MISSING",
                "绘遇安装缺少随包语音脚本（native_gpt_sovits.py），请重新部署应用，保留原 AI 工作区",
            ));
        }
        if !missing.is_empty() {
            return Err(ApiError::new(
                503,
                "TTS_UNAVAILABLE",
                format!(
                    "缺少 GPT-SoVITS 运行环境（{}），请前往「控制室 → 语音与朗读」查看环境状态与安装指引",
                    missing.join("、")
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
            _directory: directory,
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
            idle: CancellationToken::new(),
        })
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
        let translation = self.translation.handoff_to_native(deadline).await?;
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
            _translation: translation,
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
                worker.lifetime.operation.lock().unwrap().take();
                worker.ready.store(true, Ordering::Release);
                worker.idle = CancellationToken::new();
                let idle = worker.idle.clone();
                *slot = Some(worker);
                drop(slot);
                let owner = self.clone();
                self.tasks.spawn(async move {
                    tokio::select! {
                        _ = idle.cancelled() => return,
                        _ = owner.cancel.cancelled() => return,
                        _ = tokio::time::sleep(Duration::from_secs(600)) => {}
                    }
                    let mut slot = owner.worker.lock().await;
                    if !idle.is_cancelled() {
                        if let Some(worker) = slot.take()
                            && worker.process.stop().await.is_err()
                        {
                            owner.failed_release.store(true, Ordering::Release);
                        }
                    }
                });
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
        let translation = self.translation.handoff_to_native(deadline).await?;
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
            _translation: translation,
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
            loop {
                let next_frame = tokio::select! {
                    biased;
                    _ = worker_cancel.cancelled() => break,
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
                if reply["event"] != "chunk" {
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
                    _ = worker_cancel.cancelled() => false,
                    _ = tokio::time::sleep_until(deadline) => false,
                    res = worker.output.read_exact(&mut buf) => res.is_ok(),
                };
                if !read_ok {
                    break;
                }
                let sent = tokio::select! {
                    biased;
                    _ = worker_cancel.cancelled() => false,
                    _ = tokio::time::sleep_until(deadline) => false,
                    res = tx.send(Ok(Bytes::from(buf))) => res.is_ok(),
                };
                if !sent {
                    break;
                }
            }
            if finished_cleanly {
                worker.lifetime.operation.lock().unwrap().take();
                worker.ready.store(true, Ordering::Release);
                worker.idle = CancellationToken::new();
                let idle = worker.idle.clone();
                *slot = Some(worker);
                drop(slot);
                producer_complete.store(true, Ordering::Release);
                let idle_owner = owner.clone();
                owner.tasks.spawn(async move {
                    tokio::select! {
                        _ = idle.cancelled() => return,
                        _ = idle_owner.cancel.cancelled() => return,
                        _ = tokio::time::sleep(Duration::from_secs(600)) => {}
                    }
                    let mut slot = idle_owner.worker.lock().await;
                    if !idle.is_cancelled() {
                        if let Some(worker) = slot.take()
                            && worker.process.stop().await.is_err()
                        {
                            idle_owner.failed_release.store(true, Ordering::Release);
                        }
                    }
                });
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

    pub async fn retire(self: &Arc<Self>, idle: Arc<OwnedSemaphorePermit>) -> Result<()> {
        let owner = self.clone();
        // Keep voice admission until the process has exited, even if its caller
        // is cancelled while waiting for release.
        self.tasks
            .spawn(async move {
                let _idle = idle;
                owner.retire_worker().await
            })
            .await
            .map_err(|_| release_error())?
    }

    async fn retire_worker(&self) -> Result<()> {
        let mut slot = self.worker.lock().await;
        if self.failed_release.load(Ordering::Acquire) {
            return Err(release_error());
        }
        if let Some(worker) = slot.take()
            && worker.process.stop().await.is_err()
        {
            self.failed_release.store(true, Ordering::Release);
            return Err(release_error());
        }
        Ok(())
    }

    pub async fn close(&self) {
        self.cancel.cancel();
        self.processes.close().await;
        self.worker.lock().await.take();
        self.tasks.close();
        self.tasks.wait().await;
    }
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
