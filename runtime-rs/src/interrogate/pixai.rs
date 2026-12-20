use super::pixai_onnx;
use crate::error::{ApiError, Result};
use axum::body::Bytes;
use serde_json::{Value, json};
use std::{
    sync::{Arc, Mutex as SyncMutex},
    time::Duration,
};
use tokio::sync::{Mutex, OwnedSemaphorePermit, Semaphore, oneshot};
use tokio_util::{sync::CancellationToken, task::TaskTracker};

pub(super) const REQUEST_TIMEOUT: Duration = Duration::from_secs(110);
const IDLE_TIMEOUT: Duration = Duration::from_secs(600);
#[derive(Default)]
struct Snapshot {
    cached: bool,
    loading: bool,
    onnx_device: Option<&'static str>,
    meta: Option<Value>,
    reason: Option<String>,
}

pub(super) struct Client {
    settings: pixai_onnx::Settings,
    onnx: Arc<Mutex<Option<pixai_onnx::Resident>>>,
    snapshot: Arc<SyncMutex<Snapshot>>,
    gate: Arc<Semaphore>,
    closed: SyncMutex<bool>,
    shutdown: CancellationToken,
    jobs: TaskTracker,
    timeout: Duration,
}

impl Client {
    pub fn new(settings: pixai_onnx::Settings) -> Self {
        Self {
            settings,
            onnx: Arc::new(Mutex::new(None)),
            snapshot: Arc::new(SyncMutex::new(Snapshot::default())),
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
        if !self.settings.model_present()
            || !crate::onnx_runtime::is_installed(&self.settings.models_root)
        {
            return Err(unavailable("请先准备 PixAI ONNX 模型与共享 ONNX Runtime"));
        }
        let settings = self.settings.clone();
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
            let closed_guard = self
                .closed
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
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
                            None => previous
                                .insert(pixai_onnx::Resident::load(&settings, &worker_cancel)?),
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
                let keep = result.is_ok()
                    || result
                        .as_ref()
                        .is_err_and(|error| error.code == "INVALID_IMAGE");
                let idle = keep
                    .then(|| {
                        previous.as_mut().map(|session| {
                            session.idle = CancellationToken::new();
                            session.idle.clone()
                        })
                    })
                    .flatten();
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
                drop(admission);
                let _ = send.send(result);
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
        receive
            .await
            .map_err(|_| unavailable("PixAI ONNX 推理未完成"))?
    }

    pub async fn warmup(&self) -> Value {
        let settings = self.settings.clone();
        if !settings.model_present() || !crate::onnx_runtime::is_installed(&settings.models_root) {
            return json!({"ok":true,"warmed":false,"reason":"not-ready"});
        }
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
        let closed_guard = self
            .closed
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if *closed_guard {
            return json!({"ok":true,"warmed":false});
        }
        self.jobs.spawn(async move {
            if resident.lock().await.is_some() {
                drop(admission);
                return;
            }
            {
                let mut state = snapshot
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                state.loading = true;
            }
            let cancel = shutdown.child_token();
            let load_cancel = cancel.clone();
            let loaded = tokio::task::spawn_blocking(move || {
                pixai_onnx::Resident::load(&settings, &load_cancel)
            })
            .await;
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
                let mut state = snapshot
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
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
                snapshot
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .cached = false;
            }
        });
        json!({"ok":true,"warmed":false,"started":true})
    }

    pub async fn probe(&self) -> Value {
        let status = self
            .snapshot
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let model = self.settings.model_present();
        let dependencies = crate::onnx_runtime::is_installed(&self.settings.models_root);
        let closed = self.shutdown.is_cancelled();
        let device = status.onnx_device.unwrap_or("cpu");
        let reason = if closed {
            Some("PixAI 服务已关闭")
        } else if !model {
            Some("未找到完整 PixAI ONNX 模型")
        } else if !dependencies {
            Some("ONNX Runtime 未安装或无效")
        } else {
            status.reason.as_deref()
        };
        json!({
            "engine":"pixai", "model":pixai_onnx::MODEL_ID, "available":!closed && model && dependencies,
            "modelPresent":model, "dependencyPresent":dependencies, "cached":status.cached,
            "loading":status.loading, "busy":self.gate.available_permits() == 0 && !closed,
            "gpuResident":status.cached && device == "webgpu", "device":device, "meta":status.meta, "reason":reason,
        })
    }

    pub fn gpu_resident(&self) -> bool {
        let status = self
            .snapshot
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        status.cached && status.onnx_device == Some("webgpu")
    }

    /// Unload a cached WebGPU ONNX session if no interrogate request is currently running.
    pub async fn retire_gpu_if_idle(&self) -> bool {
        if !self.gpu_resident() {
            return false;
        }
        let Ok(_permit) = self.gate.clone().try_acquire_owned() else {
            return false;
        };
        let Some(old) = self.onnx.lock().await.take() else {
            return false;
        };
        old.idle.cancel();
        drop(old);
        let mut status = self
            .snapshot
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        status.cached = false;
        status.loading = false;
        true
    }

    pub async fn close(&self) {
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
        let mut status = self
            .snapshot
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        status.cached = false;
        status.loading = false;
    }
}

impl Drop for Client {
    fn drop(&mut self) {
        self.shutdown.cancel();
        self.jobs.close();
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
