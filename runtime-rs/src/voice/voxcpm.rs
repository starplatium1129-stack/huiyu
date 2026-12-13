use super::{
    config::Settings,
    native::NativePcmStream,
    payload::Validated,
    queue::{Permit, cancelled, speech_timeout},
    voxcpm_native::VoxCpmNative,
};
use crate::{
    control::{ControlService, VoiceCoexistKind},
    error::{ApiError, Result},
    processes::{OwnedProcess, Processes},
    upstream::HealthProbes,
};
use std::{
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        Arc, RwLock, Weak,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::{process::Command, time::Instant as Deadline};
use tokio_util::{sync::CancellationToken, task::TaskTracker};

const IDLE_RETIRE_SECS: u64 = 600;

#[derive(Clone)]
struct VoxCpmPaths {
    app_root: PathBuf,
    ai_root: PathBuf,
    python: PathBuf,
    source: PathBuf,
    base_model: PathBuf,
    script: PathBuf,
    config: PathBuf,
    stdout_log: PathBuf,
    stderr_log: PathBuf,
}

impl From<&Settings> for VoxCpmPaths {
    fn from(settings: &Settings) -> Self {
        Self {
            app_root: settings.voxcpm_app_root.clone(),
            ai_root: settings.voxcpm_ai_root.clone(),
            python: settings.voxcpm_python.clone(),
            source: settings.voxcpm_source.clone(),
            base_model: settings.voxcpm_base_model.clone(),
            script: settings.voxcpm_script.clone(),
            config: settings.voxcpm_config.clone(),
            stdout_log: settings.voxcpm_stdout_log.clone(),
            stderr_log: settings.voxcpm_stderr_log.clone(),
        }
    }
}

struct ManagedWorker {
    process: OwnedProcess,
    ready: Arc<AtomicBool>,
    idle: CancellationToken,
}

impl Drop for ManagedWorker {
    fn drop(&mut self) {
        self.idle.cancel();
        self.ready.store(false, Ordering::Release);
    }
}

pub(super) struct VoxCpm {
    paths: RwLock<VoxCpmPaths>,
    native: Arc<VoxCpmNative>,
    worker: tokio::sync::Mutex<Option<ManagedWorker>>,
    control: RwLock<Weak<ControlService>>,
    probes: Arc<HealthProbes>,
    processes: Arc<Processes>,
    tasks: TaskTracker,
    cancel: CancellationToken,
    ready: Arc<AtomicBool>,
    failed_release: AtomicBool,
}

impl VoxCpm {
    pub fn new(
        settings: &Settings,
        probes: Arc<HealthProbes>,
        cancel: CancellationToken,
    ) -> Arc<Self> {
        let native = VoxCpmNative::new(settings, cancel.child_token());
        Arc::new(Self {
            paths: RwLock::new(VoxCpmPaths::from(settings)),
            native,
            worker: tokio::sync::Mutex::new(None),
            control: RwLock::new(Weak::new()),
            probes,
            processes: Arc::default(),
            tasks: TaskTracker::new(),
            cancel,
            ready: Arc::new(AtomicBool::new(false)),
            failed_release: AtomicBool::new(false),
        })
    }

    pub fn update_paths(&self, settings: &Settings) {
        *self.paths.write().unwrap() = VoxCpmPaths::from(settings);
        self.native.update_paths(settings);
    }

    pub fn bind_control(&self, control: &Arc<ControlService>) {
        *self.control.write().unwrap() = Arc::downgrade(control);
        self.native.bind_control(control);
    }

    pub fn native_available(&self) -> bool {
        self.native.available()
    }

    pub fn native_ready(&self) -> bool {
        self.native.ready()
    }

    pub fn coexist_kind(&self) -> VoiceCoexistKind {
        if self.python_ready() {
            return VoiceCoexistKind::VoxCpm2;
        }
        if self.native.ready() || self.native.available() {
            return self.native.coexist_kind();
        }
        VoiceCoexistKind::VoxCpm2
    }

    pub fn python_files_present(&self) -> bool {
        let paths = self.paths.read().unwrap().clone();
        !self.failed_release.load(Ordering::Acquire)
            && paths.python.is_file()
            && paths.source.is_dir()
            && paths.base_model.is_file()
            && paths.script.is_file()
            && paths.config.is_file()
    }

    pub fn files_present(&self) -> bool {
        self.native_available() || self.python_files_present()
    }

    pub fn python_ready(&self) -> bool {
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
                    self.failed_release.store(true, Ordering::Release);
                }
            }
        }
        self.ready.load(Ordering::Acquire)
    }

    pub fn ready(&self) -> bool {
        self.native.ready() || self.python_ready()
    }

    pub async fn prepare_native(
        &self,
        value: &Validated,
        permit: &Permit,
        deadline: Deadline,
    ) -> Result<()> {
        self.retire_python().await?;
        self.native.execute(value, permit, deadline, false).await?;
        Ok(())
    }

    pub async fn synthesize_native(
        &self,
        value: &Validated,
        permit: &Permit,
        deadline: Deadline,
    ) -> Result<Vec<u8>> {
        self.retire_python().await?;
        self.native.execute(value, permit, deadline, true).await
    }

    pub async fn start_native_stream(
        &self,
        value: &Validated,
        permit: Permit,
        deadline: Deadline,
    ) -> Result<NativePcmStream> {
        self.retire_python().await?;
        self.native.start_stream(value, permit, deadline).await
    }

    pub async fn endpoint_ready(&self, host: &str, fresh: bool) -> Result<bool> {
        let Some(probe) = self
            .probes
            .read(
                host,
                "/health",
                Duration::from_millis(1500),
                1024 * 1024,
                fresh,
            )
            .await
        else {
            return Ok(false);
        };
        let health = probe
            .json
            .as_ref()
            .filter(|v| v["engine"] == "VoxCPM2")
            .ok_or_else(|| {
                ApiError::new(
                    409,
                    "VOICE_PORT_IN_USE",
                    "语音端口正由其他服务使用，请先释放端口或更改语音服务地址",
                )
            })?;
        Ok((200..300).contains(&probe.status) && health["online"] == true)
    }

    fn arm_idle(self: &Arc<Self>, worker: &mut ManagedWorker) {
        worker.idle.cancel();
        let idle = CancellationToken::new();
        worker.idle = idle.clone();
        let owner = self.clone();
        self.tasks.spawn(async move {
            tokio::select! {
                _ = idle.cancelled() => return,
                _ = owner.cancel.cancelled() => return,
                _ = tokio::time::sleep(Duration::from_secs(IDLE_RETIRE_SECS)) => {}
            }
            let mut slot = owner.worker.lock().await;
            if !idle.is_cancelled()
                && let Some(worker) = slot.take()
            {
                if worker.process.stop().await.is_err() {
                    owner.failed_release.store(true, Ordering::Release);
                }
                owner.probes.invalidate();
            }
        });
    }

    pub async fn touch_idle(self: &Arc<Self>) {
        if let Ok(mut slot) = self.worker.try_lock()
            && let Some(worker) = slot.as_mut()
        {
            self.arm_idle(worker);
        }
    }

    pub async fn ensure_running(
        self: &Arc<Self>,
        settings: &Settings,
        deadline: Deadline,
    ) -> Result<()> {
        if self.cancel.is_cancelled() {
            return Err(cancelled());
        }
        if self.endpoint_ready(&settings.tts_host, true).await? {
            self.touch_idle().await;
            return Ok(());
        }
        if self.failed_release.load(Ordering::Acquire) {
            return Err(release_error());
        }
        let paths = self.paths.read().unwrap().clone();
        let mut missing = Vec::new();
        if !paths.python.is_file() {
            missing.push("VoxCPM-env");
        }
        if !paths.source.is_dir() {
            missing.push("VoxCPM 目录");
        }
        if !paths.base_model.is_file() {
            missing.push("VoxCPM2 基座模型");
        }
        if !paths.script.is_file() {
            return Err(ApiError::new(
                503,
                "VOICE_APP_FILES_MISSING",
                "绘遇安装缺少随包语音脚本（voxcpm-server.py），请重新部署应用，保留原 AI 工作区",
            ));
        }
        if !paths.config.is_file() {
            missing.push("config.json");
        }
        if !missing.is_empty() {
            return Err(ApiError::new(
                503,
                "TTS_UNAVAILABLE",
                format!(
                    "缺少 VoxCPM2 运行环境（{}），请前往「控制室 → 语音与朗读」查看环境状态与安装指引",
                    missing.join("、")
                ),
            ));
        }

        let mut slot = self.worker.lock().await;
        if self.cancel.is_cancelled() {
            return Err(cancelled());
        }
        if self.failed_release.load(Ordering::Acquire) {
            return Err(release_error());
        }
        if self.endpoint_ready(&settings.tts_host, true).await? {
            if let Some(worker) = slot.as_mut() {
                self.arm_idle(worker);
            }
            return Ok(());
        }
        if let Some(old) = slot.take() {
            match old.process.exited() {
                Ok(None) | Ok(Some(_)) => {
                    if old.process.stop().await.is_err() {
                        self.failed_release.store(true, Ordering::Release);
                        return Err(release_error());
                    }
                }
                Err(_) => {
                    self.failed_release.store(true, Ordering::Release);
                    return Err(release_error());
                }
            }
        }

        let control = self.control.read().unwrap().upgrade();
        // Keep the GPU handoff through startup, including when another engine is the desktop default.
        let _handoff = match control {
            Some(control) => Some(
                control
                    .native_voice_handoff(VoiceCoexistKind::VoxCpm2, false)
                    .await?,
            ),
            None => None,
        };

        let (listen_host, port) = parse_bind(&settings.tts_host)?;
        let process = self.spawn(&paths, &listen_host, port)?;
        let mut worker = ManagedWorker {
            process,
            ready: self.ready.clone(),
            idle: CancellationToken::new(),
        };

        loop {
            if self.cancel.is_cancelled() {
                let _ = worker.process.stop().await;
                return Err(cancelled());
            }
            if Deadline::now() >= deadline {
                let _ = worker.process.stop().await;
                return Err(speech_timeout());
            }
            if self.endpoint_ready(&settings.tts_host, true).await? {
                worker.ready.store(true, Ordering::Release);
                self.arm_idle(&mut worker);
                *slot = Some(worker);
                self.probes.invalidate();
                return Ok(());
            }
            match worker.process.exited() {
                Ok(None) => {}
                Ok(Some(_)) => {
                    let _ = worker.process.stop().await;
                    let detail = read_log_tail(&paths.stderr_log);
                    let message = if detail.is_empty() {
                        "VoxCPM2 启动失败，请检查语音配置与显存占用".to_owned()
                    } else {
                        format!("VoxCPM2 启动失败：{detail}")
                    };
                    return Err(ApiError::new(502, "TTS_FAILED", message));
                }
                Err(_) => {
                    self.failed_release.store(true, Ordering::Release);
                    return Err(release_error());
                }
            }
            tokio::select! {
                biased;
                _ = self.cancel.cancelled() => {
                    let _ = worker.process.stop().await;
                    return Err(cancelled());
                }
                _ = tokio::time::sleep_until(deadline) => {
                    let _ = worker.process.stop().await;
                    return Err(speech_timeout());
                }
                _ = tokio::time::sleep(Duration::from_millis(500)) => {}
            }
        }
    }

    fn spawn(&self, paths: &VoxCpmPaths, listen_host: &str, port: u16) -> Result<OwnedProcess> {
        if let Some(parent) = paths.stdout_log.parent() {
            std::fs::create_dir_all(parent)?;
        }
        if let Some(parent) = paths.stderr_log.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let stdout = std::fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&paths.stdout_log)?;
        let stderr = std::fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&paths.stderr_log)?;
        let mut command = Command::new(&paths.python);
        command
            .arg("-u")
            .arg(&paths.script)
            .arg("--ai-root")
            .arg(&paths.ai_root)
            .arg("--config")
            .arg(&paths.config)
            .arg("--host")
            .arg(listen_host)
            .arg("--port")
            .arg(port.to_string())
            .current_dir(&paths.app_root)
            .env("PYTHONUTF8", "1")
            .env("PYTHONDONTWRITEBYTECODE", "1")
            .stdin(Stdio::null())
            .stdout(stdout)
            .stderr(stderr);
        self.processes.spawn(&mut command)
    }

    async fn retire_python(&self) -> Result<()> {
        let mut slot = self.worker.lock().await;
        if self.failed_release.load(Ordering::Acquire) {
            return Err(release_error());
        }
        if let Some(worker) = slot.take() {
            if worker.process.stop().await.is_err() {
                self.failed_release.store(true, Ordering::Release);
                return Err(release_error());
            }
            self.probes.invalidate();
        }
        Ok(())
    }

    pub async fn retire(&self) -> Result<()> {
        self.native.retire().await?;
        self.retire_python().await
    }

    pub async fn close(&self) {
        self.cancel.cancel();
        self.native.close().await;
        self.processes.close().await;
        self.worker.lock().await.take();
        self.tasks.close();
        self.tasks.wait().await;
    }
}

fn parse_bind(raw: &str) -> Result<(String, u16)> {
    let url = url::Url::parse(raw).map_err(|_| ApiError::invalid("无效的语音服务地址"))?;
    let host = match url.host_str() {
        Some("localhost") | None => "127.0.0.1".to_owned(),
        Some(other) => other.to_owned(),
    };
    let port = url.port_or_known_default().unwrap_or(9880);
    Ok((host, port))
}

fn read_log_tail(path: &Path) -> String {
    let Ok(text) = std::fs::read_to_string(path) else {
        return String::new();
    };
    let lines: Vec<&str> = text
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    let start = lines.len().saturating_sub(6);
    let joined = lines[start..].join(" | ");
    if joined.chars().count() > 300 {
        joined.chars().take(300).collect()
    } else {
        joined
    }
}

fn release_error() -> ApiError {
    ApiError::new(
        503,
        "TERMINATION_UNCONFIRMED",
        "VoxCPM2 显存释放未确认，请完全退出并重启应用",
    )
}
