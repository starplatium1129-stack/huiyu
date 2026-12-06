mod protocol;

use super::pixai_onnx;
use crate::{
    error::{ApiError, Result},
    processes::{OwnedProcess, Processes},
};
use axum::body::Bytes;
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, Mutex as SyncMutex},
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt, BufReader},
    process::{ChildStdin, ChildStdout},
    sync::{Mutex, OwnedSemaphorePermit, Semaphore, oneshot},
    task::JoinHandle,
};
use tokio_util::{sync::CancellationToken, task::TaskTracker};

pub(super) const REQUEST_TIMEOUT: Duration = Duration::from_secs(110);
const IDLE_TIMEOUT: Duration = Duration::from_secs(600);
const STDERR_LIMIT: usize = 64 * 1024;

#[derive(Clone)]
pub(super) struct Settings {
    pub onnx: Option<pixai_onnx::Settings>,
    pub python: PathBuf,
    pub model_dir: PathBuf,
    pub deps_dir: PathBuf,
    pub torch_site_packages: PathBuf,
    pub script: PathBuf,
    pub temp_root: PathBuf,
}

impl Settings {
    fn python_model_present(&self) -> bool {
        protocol::MODEL_FILES.iter().all(|name| self.model_dir.join(name).is_file())
    }

    fn python_dependencies_present(&self) -> bool {
        self.deps_dir.join("timm/__init__.py").is_file()
            && self.torch_site_packages.join("torch/__init__.py").is_file()
    }

    pub(super) fn python_ready(&self) -> bool {
        self.onnx.is_none() && self.python_model_present() && self.python_dependencies_present()
            && self.python.is_file() && self.script.is_file()
    }
}

#[derive(Default)]
struct Snapshot {
    cached: bool,
    loading: bool,
    onnx_device: Option<&'static str>,
    meta: Option<Value>,
    reason: Option<String>,
}

struct Worker {
    process: OwnedProcess,
    current_input: Arc<SyncMutex<Option<Arc<tempfile::TempPath>>>>,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
    stderr: JoinHandle<Vec<u8>>,
    idle: CancellationToken,
}

pub(super) struct Client {
    settings: Arc<Settings>,
    worker: Arc<Mutex<Option<Worker>>>,
    onnx: Arc<Mutex<Option<pixai_onnx::Resident>>>,
    snapshot: Arc<SyncMutex<Snapshot>>,
    processes: Arc<Processes>,
    gate: Arc<Semaphore>,
    closed: SyncMutex<bool>,
    shutdown: CancellationToken,
    jobs: TaskTracker,
    timeout: Duration,
}

impl Client {
    pub fn new(settings: Settings) -> Self {
        Self {
            settings: Arc::new(settings),
            worker: Arc::new(Mutex::new(None)),
            onnx: Arc::new(Mutex::new(None)),
            snapshot: Arc::new(SyncMutex::new(Snapshot::default())),
            processes: Arc::new(Processes::default()),
            gate: Arc::new(Semaphore::new(1)),
            closed: SyncMutex::new(false),
            shutdown: CancellationToken::new(),
            jobs: TaskTracker::new(),
            timeout: REQUEST_TIMEOUT,
        }
    }

    pub(super) fn admit(&self) -> Result<OwnedSemaphorePermit> {
        if self.shutdown.is_cancelled() || self.gate.is_closed() {
            return Err(closed());
        }
        self.gate
            .clone()
            .try_acquire_owned()
            .map_err(|_| ApiError::new(429, "INTERROGATE_BUSY", "PixAI 正在处理另一张图片"))
    }

    pub async fn run(
        &self,
        image: Bytes,
        threshold: f64,
        cancel: CancellationToken,
        upload_admission: Arc<OwnedSemaphorePermit>,
    ) -> Result<Value> {
        if !threshold.is_finite() || !(0.0..=1.0).contains(&threshold) {
            return Err(ApiError::new(400, "INVALID_PARAMETER", "反推阈值无效"));
        }
        if let Some(settings) = &self.settings.onnx {
            return self.run_onnx(settings.clone(), image, threshold, cancel, upload_admission).await;
        }
        let admission = Arc::new(self.admit()?);
        let cancel = cancel.child_token();
        // An abandoned HTTP future cancels the tracked work; it does not drop
        // the permit or worker before the cleanup task has confirmed exit.
        let _cancel = cancel.clone().drop_guard();
        let (send, receive) = oneshot::channel();
        let settings = self.settings.clone();
        let worker = self.worker.clone();
        let snapshot = self.snapshot.clone();
        let processes = self.processes.clone();
        let gate = self.gate.clone();
        let shutdown = self.shutdown.clone();
        let timeout = self.timeout;
        {
            // Register jobs and close the tracker under the same lock.
            let guard = self
                .closed
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if *guard {
                return Err(closed());
            }
            self.jobs.spawn(async move {
                let mut idle = None;
                let result = async {
                    check(&cancel, &shutdown)?;
                    tokio::fs::create_dir_all(&settings.temp_root).await?;
                    let (file, input) =
                        tempfile::NamedTempFile::new_in(&settings.temp_root)?.into_parts();
                    let input = Arc::new(input);
                    let mut file = tokio::fs::File::from_std(file);
                    file.write_all(&image).await?;
                    file.flush().await?;
                    drop(file);
                    // The tracked job owns upload capacity until no full image
                    // buffer remains; inference keeps only the private file.
                    drop(image);
                    drop(upload_admission);
                    let mut worker = worker.lock().await;
                    let mut image_rejected = false;
                    let result = tokio::select! {
                        biased;
                        _ = shutdown.cancelled() => Err(closed()),
                        _ = cancel.cancelled() => Err(cancelled()),
                        result = tokio::time::timeout(timeout, infer(
                            &settings, &processes, &snapshot, &mut worker, &input, threshold,
                            &mut image_rejected
                        )) => result.unwrap_or_else(|_| Err(ApiError::new(
                            504, "INTERROGATE_TIMEOUT", "PixAI 加载或反推超过时限"
                        ))),
                    };
                    let result = if result.is_err() && !image_rejected {
                        let stop = match worker.take() {
                            Some(worker) => worker.stop().await,
                            None => Ok(()),
                        };
                        let mut status = snapshot
                            .lock()
                            .unwrap_or_else(std::sync::PoisonError::into_inner);
                        status.cached = false;
                        status.loading = false;
                        status.reason = result.as_ref().err().map(|e| e.message.clone());
                        if let Err(error) = stop {
                            // Never admit new GPU work after an unconfirmed stop.
                            gate.close();
                            Err(error)
                        } else {
                            result
                        }
                    } else {
                        let timer = CancellationToken::new();
                        worker.as_mut().unwrap().idle = timer.clone();
                        idle = Some(timer);
                        result
                    };
                    // An unconfirmed retirement still owns the private input.
                    // A completed reply or reaped child releases its last copy.
                    if let Ok(input) = Arc::try_unwrap(input) {
                        input.close()?;
                    }
                    result
                }
                .await;
                drop(admission);
                let _ = send.send(result);
                let Some(idle) = idle else { return };
                tokio::select! {
                    _ = idle.cancelled() => return,
                    _ = shutdown.cancelled() => return,
                    _ = tokio::time::sleep(IDLE_TIMEOUT) => {}
                }
                // Hold admission through retirement. If another request is
                // preparing, wait for it; reuse cancels this worker's timer.
                let _permit = tokio::select! {
                    biased;
                    _ = idle.cancelled() => return,
                    _ = shutdown.cancelled() => return,
                    permit = gate.clone().acquire_owned() => match permit {
                        Ok(permit) => permit,
                        Err(_) => return,
                    },
                };
                let mut resident = worker.lock().await;
                if idle.is_cancelled() || shutdown.is_cancelled() {
                    return;
                }
                if let Some(worker) = resident.take() {
                    let stopped = worker.stop().await;
                    let mut status = snapshot
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    status.cached = false;
                    status.loading = false;
                    if let Err(error) = stopped {
                        gate.close();
                        status.reason = Some(error.message.clone());
                        eprintln!("pixai idle release: {error}");
                    }
                }
            });
        }
        receive
            .await
            .map_err(|_| unavailable("PixAI 工作进程通信已中断"))?
    }

    pub(super) fn cache_engine(&self) -> &'static str {
        if self.settings.onnx.is_some() { "pixai-onnx" } else { "pixai" }
    }

    async fn run_onnx(
        &self,
        settings: pixai_onnx::Settings,
        image: Bytes,
        threshold: f64,
        cancel: CancellationToken,
        upload_admission: Arc<OwnedSemaphorePermit>,
    ) -> Result<Value> {
        let admission = self.admit()?;
        let cancel = cancel.child_token();
        let _cancel_on_drop = cancel.clone().drop_guard();
        let (send, receive) = oneshot::channel();
        let resident = self.onnx.clone();
        let snapshot = self.snapshot.clone();
        let shutdown = self.shutdown.clone();
        let gate = self.gate.clone();
        let timeout = self.timeout;
        {
            let closed_guard = self.closed.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            if *closed_guard {
                return Err(closed());
            }
            self.jobs.spawn(async move {
                let mut previous = resident.lock().await.take();
                if let Some(previous) = &previous {
                    previous.idle.cancel();
                }
                if crate::fast_trust::strict() {
                    previous.take();
                }
                {
                    let mut state = snapshot.lock().unwrap();
                    state.loading = previous.is_none();
                    state.cached = previous.is_some();
                }
                let worker_cancel = cancel.clone();
                let loading = snapshot.clone();
                let mut work = tokio::task::spawn_blocking(move || {
                    let _upload = upload_admission;
                    let result = (|| {
                        crate::onnx_runtime::stopped(&worker_cancel)?;
                        let session = match previous.as_mut() {
                            Some(session) => session,
                            None => previous.insert(pixai_onnx::Resident::load(&settings, &worker_cancel)?),
                        };
                        {
                            let mut state = loading.lock().unwrap();
                            state.loading = false;
                            state.cached = true;
                            state.onnx_device = Some(session.device);
                        }
                        session.infer(&image, threshold, &worker_cancel)
                    })();
                    (previous, result)
                });
                let finished = tokio::select! {
                    biased;
                    _ = shutdown.cancelled() => Err(closed()),
                    _ = cancel.cancelled() => Err(cancelled()),
                    result = tokio::time::timeout(timeout, &mut work) => result.map_err(|_| {
                        ApiError::new(504, "INTERROGATE_TIMEOUT", "PixAI 加载或反推超过时限")
                    }),
                };
                let (mut previous, result) = match finished {
                    Ok(Ok(finished)) => finished,
                    Ok(Err(_)) => (None, Err(unavailable("PixAI ONNX 推理未完成"))),
                    Err(error) => {
                        cancel.cancel();
                        let reason = error.message.clone();
                        let _ = send.send(Err(error));
                        let _ = work.await;
                        let mut state = snapshot.lock().unwrap();
                        state.cached = false;
                        state.loading = false;
                        state.reason = Some(reason);
                        return;
                    }
                };
                let keep = result.is_ok() || result.as_ref().is_err_and(|error| error.code == "INVALID_IMAGE");
                let idle = keep.then(|| previous.as_mut().map(|session| {
                    session.idle = CancellationToken::new();
                    session.idle.clone()
                })).flatten();
                if idle.is_some() {
                    *resident.lock().await = previous.take();
                }
                drop(previous);
                {
                    let mut state = snapshot.lock().unwrap();
                    state.loading = false;
                    state.cached = idle.is_some();
                    state.reason = result.as_ref().err().map(|error| error.message.clone());
                    if let Ok(value) = &result {
                        state.meta = Some(value["meta"].clone());
                    }
                }
                let _ = send.send(result);
                drop(admission);
                let Some(idle) = idle else { return };
                tokio::select! {
                    _ = idle.cancelled() => return,
                    _ = shutdown.cancelled() => return,
                    _ = tokio::time::sleep(IDLE_TIMEOUT) => {}
                }
                let _permit = tokio::select! {
                    _ = idle.cancelled() => return,
                    _ = shutdown.cancelled() => return,
                    permit = gate.acquire_owned() => match permit {
                        Ok(permit) => permit,
                        Err(_) => return,
                    }
                };
                if !idle.is_cancelled() {
                    resident.lock().await.take();
                    snapshot.lock().unwrap().cached = false;
                }
            });
        }
        receive.await.map_err(|_| unavailable("PixAI ONNX 推理未完成"))?
    }

    pub async fn warmup(&self) -> Value {
        let Some(settings) = self.settings.onnx.clone() else {
            return json!({"ok":true,"warmed":false,"reason":"not-onnx"});
        };
        if self.shutdown.is_cancelled() || crate::fast_trust::strict() {
            return json!({"ok":true,"warmed":false});
        }
        {
            let status = self
                .snapshot
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if status.cached || status.loading {
                return json!({"ok":true,"warmed":status.cached,"loading":status.loading});
            }
        }
        let Ok(admission) = self.admit() else {
            return json!({"ok":true,"warmed":false,"busy":true});
        };
        let resident = self.onnx.clone();
        let snapshot = self.snapshot.clone();
        let shutdown = self.shutdown.clone();
        let gate = self.gate.clone();
        let closed_guard = self.closed.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if *closed_guard {
            return json!({"ok":true,"warmed":false});
        }
        self.jobs.spawn(async move {
            if resident.lock().await.is_some() {
                drop(admission);
                return;
            }
            {
                let mut state = snapshot.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
                state.loading = true;
            }
            let cancel = shutdown.child_token();
            let load_cancel = cancel.clone();
            let loaded = tokio::task::spawn_blocking(move || pixai_onnx::Resident::load(&settings, &load_cancel)).await;
            let (session, err_msg) = match loaded {
                Ok(Ok(session)) => (Some(session), None),
                Ok(Err(err)) => (None, Some(err.message)),
                Err(_) => (None, Some("PixAI 预热未完成".to_owned())),
            };
            let idle = session.as_ref().map(|s| s.idle.clone());
            let device = session.as_ref().map(|s| s.device);
            if let Some(session) = session {
                *resident.lock().await = Some(session);
            }
            {
                let mut state = snapshot.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
                state.loading = false;
                state.cached = idle.is_some();
                if let Some(device) = device {
                    state.onnx_device = Some(device);
                }
                if err_msg.is_some() {
                    state.reason = err_msg;
                }
            }
            drop(admission);
            let Some(idle) = idle else { return };
            tokio::select! {
                _ = idle.cancelled() => return,
                _ = shutdown.cancelled() => return,
                _ = tokio::time::sleep(IDLE_TIMEOUT) => {}
            }
            let _permit = tokio::select! {
                _ = idle.cancelled() => return,
                _ = shutdown.cancelled() => return,
                permit = gate.acquire_owned() => match permit {
                    Ok(permit) => permit,
                    Err(_) => return,
                }
            };
            if !idle.is_cancelled() {
                resident.lock().await.take();
                snapshot.lock().unwrap_or_else(std::sync::PoisonError::into_inner).cached = false;
            }
        });
        json!({"ok":true,"warmed":false,"started":true})
    }

    pub async fn probe(&self) -> Value {
        let status = self
            .snapshot
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(settings) = &self.settings.onnx {
            let model = settings.model_present();
            let dependencies = crate::onnx_runtime::is_installed(&settings.models_root);
            let closed = self.shutdown.is_cancelled();
            let device = status.onnx_device.unwrap_or("cpu");
            let reason = if closed { Some("PixAI 服务已关闭") }
                else if !model { Some("未找到完整 PixAI ONNX 模型") }
                else if !dependencies { Some("ONNX Runtime 未安装或无效") }
                else { status.reason.as_deref() };
            return json!({
                "engine":"pixai", "model":protocol::MODEL, "available":!closed && model && dependencies,
                "modelPresent":model, "dependencyPresent":dependencies, "cached":status.cached,
                "loading":status.loading, "busy":self.gate.available_permits() == 0 && !closed,
                "gpuResident":status.cached && device == "webgpu", "device":device, "meta":status.meta, "reason":reason,
            });
        }
        let cached = status.cached
            && self.worker.try_lock().map_or(true, |worker| {
                worker
                    .as_ref()
                    .is_some_and(|worker| matches!(worker.process.exited(), Ok(None)))
            });
        let model = self.settings.python_model_present();
        let dependencies = self.settings.python_dependencies_present();
        let runtime = self.settings.python.is_file() && self.settings.script.is_file();
        let closed = self.shutdown.is_cancelled() || self.gate.is_closed();
        let available = !closed && model && dependencies && runtime;
        let reason = if closed {
            Some("PixAI 服务已关闭")
        } else if !model {
            Some("未找到完整 PixAI 模型，请安装反推模型")
        } else if !dependencies || !runtime {
            Some("PixAI Python 或模型依赖未安装")
        } else {
            status.reason.as_deref()
        };
        json!({
            "engine":"pixai", "model":protocol::MODEL, "available":available,
            "modelPresent":model, "dependencyPresent":dependencies,
            "cached":cached, "loading":status.loading,
            "busy":self.gate.available_permits() == 0 && !closed,
            "gpuResident":cached, "device":"cuda", "meta":status.meta,
            "reason":reason
        })
    }

    pub async fn close(&self) -> Result<()> {
        {
            *self
                .closed
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner) = true;
            self.shutdown.cancel();
            self.jobs.close();
        }
        self.jobs.wait().await;
        self.onnx.lock().await.take();
        let retired = match self.worker.lock().await.take() {
            Some(worker) => worker.stop().await,
            None => Ok(()),
        };
        if retired.is_err() {
            self.gate.close();
        }
        self.processes.close().await;
        let mut status = self
            .snapshot
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        status.cached = false;
        status.loading = false;
        // A previous request/idle cleanup with an unconfirmed stop closes this
        // gate. Refuse hot activation until application restart in that case.
        if self.gate.is_closed() {
            return Err(unavailable(
                "旧 PixAI 进程停止未确认，请重启绘遇后再启用反推",
            ));
        }
        retired
    }
}

impl Drop for Client {
    fn drop(&mut self) {
        self.shutdown.cancel();
        self.jobs.close();
    }
}

async fn infer(
    settings: &Settings,
    processes: &Arc<Processes>,
    snapshot: &SyncMutex<Snapshot>,
    worker: &mut Option<Worker>,
    image: &Arc<tempfile::TempPath>,
    threshold: f64,
    image_rejected: &mut bool,
) -> Result<Value> {
    if worker
        .as_ref()
        .is_some_and(|w| !matches!(w.process.exited(), Ok(None)))
    {
        if let Some(exited) = worker.take() {
            exited.stop().await?;
        }
        snapshot
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .cached = false;
    }
    if worker.is_none() {
        snapshot
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .loading = true;
        *worker = Some(Worker::spawn(settings, processes)?);
        let ready = protocol::ready(protocol::read(&mut worker.as_mut().unwrap().output).await?)?;
        let mut status = snapshot
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        status.cached = true;
        status.loading = false;
        status.meta = Some(ready);
        status.reason = None;
    }
    let worker = worker.as_mut().unwrap();
    worker.idle.cancel();
    let id = uuid::Uuid::new_v4().simple().to_string();
    let image_path: &Path = image;
    let mut request = serde_json::to_vec(&json!({
        "requestId":id, "imagePath":image_path, "threshold":threshold
    }))?;
    request.push(b'\n');
    *worker
        .current_input
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(image.clone());
    worker
        .input
        .write_all(&request)
        .await
        .map_err(|_| unavailable("PixAI 工作进程输入已断开"))?;
    worker
        .input
        .flush()
        .await
        .map_err(|_| unavailable("PixAI 工作进程输入已断开"))?;
    let result = protocol::response(protocol::read(&mut worker.output).await?, &id);
    // Only a complete, matching request reply can keep the model resident.
    // The worker rejects these images before GPU work and continues its loop.
    // Startup, protocol, timeout and cancellation errors must still retire it.
    *image_rejected = result
        .as_ref()
        .is_err_and(|error| matches!(error.code.as_str(), "INVALID_IMAGE" | "IMAGE_TOO_LARGE"));
    if result.is_ok() || *image_rejected {
        worker
            .current_input
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take();
    }
    result
}

impl Worker {
    fn spawn(settings: &Settings, processes: &Arc<Processes>) -> Result<Self> {
        if !settings.python.is_file() || !settings.script.is_file() {
            return Err(unavailable("PixAI Python 或模型脚本未安装"));
        }
        let mut command = crate::native_python::command(&settings.python, &settings.script);
        command
            .arg("--model-dir")
            .arg(&settings.model_dir)
            .arg("--deps-dir")
            .arg(&settings.deps_dir)
            .arg("--torch-site-packages")
            .arg(&settings.torch_site_packages)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let current_input = Arc::new(SyncMutex::new(None));
        let process = processes.spawn_with_keep_alive(&mut command, current_input.clone())?;
        let input = process
            .take_input()
            .ok_or_else(|| unavailable("PixAI 输入未建立"))?;
        let (output, stderr) = process.take_output();
        let output = output.ok_or_else(|| unavailable("PixAI 输出未建立"))?;
        let mut stderr = stderr.ok_or_else(|| unavailable("PixAI 日志未建立"))?;
        let stderr = tokio::spawn(async move {
            let mut logs = Vec::new();
            let mut buffer = [0; 4096];
            while let Ok(count) = stderr.read(&mut buffer).await {
                if count == 0 {
                    break;
                }
                let keep = count.min(STDERR_LIMIT - logs.len());
                logs.extend_from_slice(&buffer[..keep]);
            }
            logs
        });
        Ok(Self {
            process,
            current_input,
            input,
            output: BufReader::new(output),
            stderr,
            idle: CancellationToken::new(),
        })
    }

    async fn stop(self) -> Result<()> {
        self.idle.cancel();
        let stopped = self.process.stop().await;
        let mut stderr = self.stderr;
        if stopped.is_err() {
            stderr.abort();
        } else {
            match tokio::time::timeout(Duration::from_secs(1), &mut stderr).await {
                Ok(Ok(logs)) if !logs.is_empty() => {
                    eprintln!("pixai worker: {}", String::from_utf8_lossy(&logs));
                }
                Err(_) => stderr.abort(),
                _ => {}
            }
        }
        stopped
    }
}

fn check(cancel: &CancellationToken, shutdown: &CancellationToken) -> Result<()> {
    if shutdown.is_cancelled() {
        Err(closed())
    } else if cancel.is_cancelled() {
        Err(cancelled())
    } else {
        Ok(())
    }
}
fn closed() -> ApiError {
    ApiError::new(503, "INTERROGATE_CLOSED", "PixAI 反推服务已关闭")
}
fn cancelled() -> ApiError {
    ApiError::new(499, "CANCELLED", "PixAI 反推已取消")
}
fn unavailable(message: &str) -> ApiError {
    ApiError::new(503, "PIXAI_UNAVAILABLE", message)
}
