use super::{
    config::Settings,
    native::Native,
    queue::{Permit, Queue, cancelled, remaining, translation_timeout},
};
use crate::{
    error::{ApiError, Result},
    processes::{OwnedProcess, Processes},
    upstream::{HealthProbes, LocalUpstream},
};
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    process::Stdio,
    sync::{
        Arc, Mutex, OnceLock, Weak,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::Command,
    sync::watch,
    time::Instant as Deadline,
};
use tokio_util::{sync::CancellationToken, task::TaskTracker};

type Startup = watch::Receiver<Option<std::result::Result<(), String>>>;
fn translation_process_error(error: ApiError) -> ApiError {
    if error.code == "ABORT_ERR" {
        cancelled()
    } else {
        ApiError::new(503, "TRANSLATION_UNAVAILABLE", "本地日语翻译组件启动失败")
    }
}
pub(super) struct Translation {
    settings: std::sync::RwLock<Arc<Settings>>,
    transport: LocalUpstream,
    cancel: CancellationToken,
    queue: Queue,
    cache: Mutex<VecDeque<(String, Arc<Value>)>>,
    ready: AtomicBool,
    starting: Mutex<Option<Startup>>,
    managed: Mutex<Option<OwnedProcess>>,
    native: OnceLock<Weak<Native>>,
    processes: Arc<Processes>,
    tasks: TaskTracker,
    probes: Arc<HealthProbes>,
}
impl Translation {
    pub fn new(
        settings: Arc<Settings>,
        transport: LocalUpstream,
        cancel: CancellationToken,
        probes: Arc<HealthProbes>,
    ) -> Arc<Self> {
        Arc::new(Self {
            settings: std::sync::RwLock::new(settings),
            transport,
            cancel,
            queue: Queue::new("zh-ja-translation"),
            cache: Mutex::new(VecDeque::new()),
            ready: AtomicBool::new(false),
            starting: Mutex::new(None),
            managed: Mutex::new(None),
            native: OnceLock::new(),
            processes: Arc::new(Processes::default()),
            tasks: TaskTracker::new(),
            probes,
        })
    }
    pub fn bind_native(&self, native: &Arc<Native>) {
        self.native.get_or_init(|| Arc::downgrade(native));
    }
    fn current_settings(&self) -> Arc<Settings> {
        self.settings.read().unwrap().clone()
    }
    pub fn update_settings(&self, next: Arc<Settings>) {
        *self.settings.write().unwrap() = next;
        self.cache.lock().unwrap().clear();
    }
    async fn ping(&self) -> bool {
        self.ping_observed(true).await
    }
    async fn ping_observed(&self, fresh: bool) -> bool {
        let settings = self.current_settings();
        self.probes
            .read(
                &settings.translation_url,
                "/health",
                Duration::from_millis(800),
                64 * 1024,
                fresh,
            )
            .await
            .is_some_and(|probe| probe.status == 200)
    }
    pub async fn status(&self, fresh: bool) -> Value {
        let ready = self.ping_observed(fresh).await;
        let managed = matches!(self.managed_alive(), Ok(Some(true)));
        json!({"ready": ready, "managed": managed, "queue": self.queue.status(), "cached": self.cache.lock().unwrap().len()})
    }
    // None means no managed process. Keep ownership of a dead worker until
    // the watchdog or the next request has had a chance to replace it.
    fn managed_alive(&self) -> Result<Option<bool>> {
        self.managed
            .lock()
            .unwrap()
            .as_ref()
            .map(|child| child.exited().map(|exit| exit.is_none()))
            .transpose()
    }
    pub fn owned(&self) -> bool {
        self.managed.lock().unwrap().is_some()
    }
    async fn enter(&self, deadline: Deadline) -> Result<Arc<Permit>> {
        self.queue
            .enter(
                self.queue.reserve()?,
                &self.cancel,
                deadline,
                translation_timeout,
            )
            .await
            .map(Arc::new)
    }

    pub async fn handoff_to_native(self: &Arc<Self>, deadline: Deadline) -> Result<Arc<Permit>> {
        let permit = self.enter(deadline).await?;
        if !crate::control::voice_memory_headroom() {
            self.retire_managed(&permit).await?;
        }
        Ok(permit)
    }

    async fn retire_managed(self: &Arc<Self>, permit: &Arc<Permit>) -> Result<()> {
        self.ready.store(false, Ordering::Relaxed);
        if !self.owned() {
            return Ok(());
        }
        let owner = self.clone();
        let permit = permit.clone();
        // Retain exclusive access until the owned process exits, including
        // when the request waiting for the handoff times out.
        self.tasks
            .spawn(async move {
                let _permit = permit;
                owner.stop_managed().await
            })
            .await
            .map_err(|_| cancelled())?
    }

    async fn stop_managed(&self) -> Result<()> {
        let child = self.managed.lock().unwrap().take();
        if let Some(child) = child
            && let Err(error) = child.stop().await
        {
            *self.managed.lock().unwrap() = Some(child);
            return Err(error);
        }
        Ok(())
    }

    async fn retire_native(&self, permit: &Permit) -> Result<()> {
        if let Some(native) = self.native.get().and_then(Weak::upgrade) {
            native.retire(permit.serial.clone()).await?;
        }
        Ok(())
    }

    pub async fn prepare(self: &Arc<Self>, deadline: Deadline) -> Result<()> {
        let permit = self.enter(deadline).await?;
        self.prepare_server(deadline, &permit, true).await
    }

    async fn prepare_server(
        self: &Arc<Self>,
        deadline: Deadline,
        permit: &Arc<Permit>,
        verify: bool,
    ) -> Result<()> {
        if self.cancel.is_cancelled() {
            return Err(cancelled());
        }
        remaining(deadline, Duration::MAX, translation_timeout)?;
        if self.owned() && !crate::control::voice_memory_headroom() {
            self.retire_native(permit).await?;
        }
        // An old success cannot keep a dead worker "ready". Do not add a
        // health request to every translation, but explicit preparation (also
        // used by the watchdog) must detect an unresponsive live process.
        if self.ready.load(Ordering::Relaxed)
            && self.managed_alive()? != Some(false)
            && (!verify
                || tokio::time::timeout_at(deadline, self.ping())
                    .await
                    .map_err(|_| translation_timeout())?)
        {
            return Ok(());
        }
        let mut receiver = {
            let mut starting = self.starting.lock().unwrap();
            if let Some(receiver) = &*starting {
                receiver.clone()
            } else {
                let (send, receiver) = watch::channel(None);
                *starting = Some(receiver.clone());
                let service = self.clone();
                let permit = permit.clone();
                self.tasks.spawn(async move {
                    // This shared startup has its own original 120-second cap;
                    // timing out one prepare caller must not abort other callers.
                    let deadline = Deadline::now() + Duration::from_secs(120);
                    let result = service.ensure_server(deadline, &permit).await;
                    service.ready.store(result.is_ok(), Ordering::Relaxed);
                    let _ = send.send(Some(result.map_err(|error| error.message)));
                    service.starting.lock().unwrap().take();
                });
                receiver
            }
        };
        loop {
            remaining(deadline, Duration::MAX, translation_timeout)?;
            let result = receiver.borrow().clone();
            if let Some(result) = result {
                return result
                    .map_err(|message| ApiError::new(503, "TRANSLATION_UNAVAILABLE", message));
            }
            tokio::select! {
                biased;
                _ = self.cancel.cancelled() => return Err(cancelled()),
                _ = tokio::time::sleep_until(deadline) => return Err(translation_timeout()),
                result = receiver.changed() => result.map_err(|_| cancelled())?,
            }
        }
    }
    async fn ensure_server(&self, deadline: Deadline, permit: &Permit) -> Result<()> {
        if !crate::control::voice_memory_headroom() {
            self.retire_native(permit).await?;
        }
        if self.managed_alive()? == Some(false) {
            self.stop_managed().await?;
        }
        if tokio::time::timeout_at(deadline, self.ping())
            .await
            .map_err(|_| translation_timeout())?
        {
            return Ok(());
        }
        if self.cancel.is_cancelled() {
            return Err(cancelled());
        }
        let settings = self.current_settings();
        if !settings.python.is_file() || !settings.script.is_file() {
            return Err(ApiError::new(
                503,
                "TRANSLATION_UNAVAILABLE",
                "本地日语翻译组件尚未安装",
            ));
        }
        self.stop_managed().await?;
        let mut command = Command::new(&settings.python);
        command
            .arg(&settings.script)
            .args([
                "--serve",
                "--port",
                &settings.translation_port.to_string(),
            ])
            .env("PYTHONUTF8", "1")
            .env("HUIYU_TRANSLATION_WAKE", "1")
            .stdout(Stdio::piped())
            .env(
                "AICS_TRANSLATE_PORT",
                settings.translation_port.to_string(),
            )
            .stdin(Stdio::null());
        let log = settings.log.parent().and_then(|parent| {
            std::fs::create_dir_all(parent).ok()?;
            std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(&settings.log)
                .ok()
        });
        if let Some(log) = &log {
            command.stderr(log.try_clone()?);
        } else {
            command.stderr(Stdio::null());
        }
        remaining(deadline, Duration::MAX, translation_timeout)?;
        let child = self
            .processes
            .spawn(&mut command)
            .map_err(translation_process_error)?;
        let wake = Arc::new(tokio::sync::Notify::new());
        if let (Some(stdout), _) = child.take_output() {
            let started = wake.clone();
            let cancel = self.cancel.clone();
            self.tasks.spawn(async move {
                let drain = async {
                    // Bound even unterminated dependency diagnostics. A marker
                    // or EOF only prompts a probe, never certifies readiness.
                    let mut reader = BufReader::new(stdout);
                    let mut log = log.map(tokio::fs::File::from_std);
                    let mut line = Vec::new();
                    loop {
                        line.clear();
                        match (&mut reader).take(8192).read_until(b'\n', &mut line).await {
                            Ok(0) | Err(_) => break,
                            Ok(_) => {}
                        }
                        if line.trim_ascii_end() == b"huiyu-translation-ready" {
                            started.notify_one();
                        }
                        if let Some(file) = &mut log {
                            let _ = file.write_all(&line).await;
                        }
                    }
                    started.notify_one();
                };
                tokio::select! { _ = cancel.cancelled() => {}, _ = drain => {} }
            });
        }
        *self.managed.lock().unwrap() = Some(child);
        let wait = async {
            loop {
                // Older scripts do not signal; keep their periodic fallback.
                tokio::select! {
                    _ = wake.notified() => {},
                    _ = tokio::time::sleep(Duration::from_secs(1)) => {},
                }
                if self.managed_alive()? != Some(true) {
                    return Err(ApiError::new(
                        503,
                        "TRANSLATION_UNAVAILABLE",
                        "翻译常驻服务启动后退出",
                    ));
                }
                if self.ping().await {
                    return Ok(());
                }
            }
        };
        let result = tokio::select! { result = tokio::time::timeout_at(deadline, wait) => result.unwrap_or_else(|_| Err(ApiError::new(503, "TRANSLATION_TIMEOUT", "翻译常驻服务启动超时"))), _ = self.cancel.cancelled() => Err(cancelled()) };
        if result.is_err() {
            self.stop_managed().await?;
        }
        result
    }
    pub async fn translate(
        self: &Arc<Self>,
        text: String,
        deadline: Deadline,
    ) -> Result<Arc<Value>> {
        tokio::select! {
            biased;
            _ = self.cancel.cancelled() => Err(cancelled()),
            result = tokio::time::timeout_at(deadline, self.translate_inner(text, deadline)) => result.map_err(|_| translation_timeout())?,
        }
    }
    async fn translate_inner(
        self: &Arc<Self>,
        text: String,
        deadline: Deadline,
    ) -> Result<Arc<Value>> {
        remaining(deadline, Duration::MAX, translation_timeout)?;
        if let Some(value) = self.cached(&text) {
            return Ok(value);
        }
        let permit = self.enter(deadline).await?;
        // A queued duplicate can use work completed while it waited.
        if let Some(value) = self.cached(&text) {
            return Ok(value);
        }
        let settings = self.current_settings();
        let current = async {
            self.prepare_server(deadline, &permit, false).await?;
            let (status, value) = self
                .transport
                .json(
                    &settings.translation_url,
                    "/translate",
                    Some(&json!({"text": text})),
                    remaining(deadline, Duration::from_secs(120), translation_timeout)?,
                    64 * 1024,
                    &self.cancel,
                )
                .await?;
            let value = value.ok().filter(|value| {
                value["translation"]
                    .as_str()
                    .is_some_and(|text| !text.is_empty())
            });
            if !(200..300).contains(&status) || value.is_none() {
                return Err(ApiError::new(
                    503,
                    "TRANSLATION_FAILED",
                    "翻译服务没有返回译文",
                ));
            }
            Ok(value.unwrap())
        }
        .await;
        let result = match current {
            Ok(value) => value,
            Err(error) => {
                if self.cancel.is_cancelled() {
                    return Err(cancelled());
                }
                self.retire_managed(&permit).await?;
                self.retire_native(&permit).await?;
                self.legacy(&text, deadline, permit.clone())
                    .await
                    .map_err(|_| {
                        if deadline <= Deadline::now() {
                            translation_timeout()
                        } else {
                            error
                        }
                    })?
            }
        };
        let result = Arc::new(result);
        let mut cache = self.cache.lock().unwrap();
        if self.cancel.is_cancelled() {
            return Err(cancelled());
        }
        remaining(deadline, Duration::MAX, translation_timeout)?;
        cache.push_back((text, result.clone()));
        if cache.len() > 100 {
            cache.pop_front();
        }
        drop(cache);
        Ok(result)
    }
    fn cached(&self, text: &str) -> Option<Arc<Value>> {
        self.cache
            .lock()
            .unwrap()
            .iter()
            .find(|(key, _)| key == text)
            .map(|(_, value)| value.clone())
    }
    async fn legacy(&self, text: &str, deadline: Deadline, permit: Arc<Permit>) -> Result<Value> {
        let settings = self.current_settings();
        let deadline =
            Deadline::now() + remaining(deadline, Duration::from_secs(180), translation_timeout)?;
        let mut command = Command::new(&settings.python);
        command
            .arg(&settings.script)
            .env("PYTHONUTF8", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        // Keep serial admission and its queue slot until the child is reaped,
        // even when the caller's deadline drops this future during cleanup.
        let mut child = self
            .processes
            .spawn_with_permit(&mut command, permit.serial.clone(), Some(permit))
            .map_err(translation_process_error)?;
        let (stdout, stderr) = child.take_output();
        let mut input = child
            .take_input()
            .ok_or_else(|| ApiError::new(503, "TRANSLATION_FAILED", "翻译进程输入不可用"))?;
        let work = async {
            // Writing stdin can block before the child starts reading. Keep it
            // under the same cancellation and deadline as output and exit waits.
            input
                .write_all(&serde_json::to_vec(&json!({"text": text}))?)
                .await?;
            drop(input);
            let stdout = async {
                let mut bytes = Vec::new();
                if let Some(stdout) = stdout {
                    stdout.take(65537).read_to_end(&mut bytes).await?;
                }
                Ok::<_, std::io::Error>(bytes)
            };
            let stderr = async {
                let mut bytes = Vec::new();
                if let Some(stderr) = stderr {
                    stderr.take(65537).read_to_end(&mut bytes).await?;
                }
                Ok::<_, std::io::Error>(bytes)
            };
            let (output, _errors, status) = tokio::join!(stdout, stderr, child.wait_status());
            let output = output?;
            if !status?.success() || output.len() > 65536 {
                return Err(ApiError::new(503, "TRANSLATION_FAILED", "本地日语翻译失败"));
            }
            let result: Value = serde_json::from_slice(&output)?;
            if !result["translation"]
                .as_str()
                .is_some_and(|value| !value.is_empty())
            {
                return Err(ApiError::new(
                    503,
                    "TRANSLATION_FAILED",
                    "翻译服务没有返回译文",
                ));
            }
            Ok(result)
        };
        tokio::select! {
            biased;
            _ = self.cancel.cancelled() => Err(cancelled()),
            result = tokio::time::timeout_at(deadline, work) => result.map_err(|_| translation_timeout())?,
        }
    }
    pub async fn close(&self) {
        self.cancel.cancel();
        self.tasks.close();
        self.tasks.wait().await;
        self.managed.lock().unwrap().take();
        self.processes.close().await;
        self.cache.lock().unwrap().clear();
        self.ready.store(false, Ordering::Relaxed);
    }
}
