//! Admission for other GPU clients. The handle shares the image scope's gates
//! and shutdown tracker, never its service, job state or control callback.
use super::*;

#[derive(Clone)]
pub struct DrawingGpu {
    engine: Arc<Engine>,
    native_selected: bool,
    admission: Arc<Semaphore>,
    closed: Arc<AtomicBool>,
    cancel: CancellationToken,
    tasks: TaskTracker,
}

impl Service {
    pub fn drawing_gpu(&self) -> DrawingGpu {
        DrawingGpu::from_scope(&self.inner)
    }

    pub async fn native_chat_handoff(&self) -> Result<Option<OwnedSemaphorePermit>> {
        self.drawing_gpu().for_chat().await
    }
}

impl DrawingGpu {
    pub(in crate::generation) fn from_scope(scope: &Inner) -> Self {
        Self {
            engine: scope.native.clone(),
            native_selected: scope.native_settings.engine == "native"
                || scope.native_settings.video_engine() == "native",
            admission: scope.admission.clone(),
            closed: scope.closed.clone(),
            cancel: scope.cancel.clone(),
            tasks: scope.tasks.clone(),
        }
    }

    /// Resident-but-idle weights do not block a background resource transfer.
    pub fn foreground_work_pending(&self) -> bool {
        self.engine.admission.available_permits() != MAX_PENDING || !self.engine.queue.is_idle()
    }

    pub fn owns_gpu(&self) -> bool {
        self.engine.owns_gpu()
    }

    pub fn upscaler_resident(&self) -> bool {
        sd_cpp::upscaler_resident()
    }

    pub async fn reclaim_upscaler(&self) -> bool {
        if !sd_cpp::upscaler_resident() {
            return false;
        }
        sd_cpp::release_upscaler().await;
        true
    }

    pub async fn standby_worker_resident(&self) -> bool {
        self.engine.standby_worker_resident().await
    }

    pub async fn reclaim_standby_worker(&self) -> Result<bool> {
        self.engine.reclaim_standby().await
    }

    pub fn try_voice_prewarm(&self) -> Option<OwnedSemaphorePermit> {
        let slot = self.engine.slot.clone().try_acquire_owned().ok()?;
        if self.closed.load(Ordering::Relaxed) || self.cancel.is_cancelled()
            || self.engine.admission.available_permits() != MAX_PENDING
            || !self.engine.queue.is_idle()
        {
            return None;
        }
        Some(slot)
    }

    pub async fn for_comfy_if_owned(&self) -> Result<Option<ComfyLease>> {
        if self.owns_gpu() {
            return self.engine.comfy_handoff().await.map(Some);
        }
        Ok(None)
    }

    pub async fn for_chat(&self) -> Result<Option<OwnedSemaphorePermit>> {
        // Images and videos can select different providers but share this worker.
        if !self.native_selected && !self.owns_gpu() {
            return Ok(None);
        }
        let gpu = self.clone();
        // Retirement owns admission and the slot even if the requesting chat
        // disconnects. The caller keeps admission until its own operation ends.
        self.tasks
            .spawn(async move {
                if gpu.closed.load(Ordering::Relaxed) || gpu.cancel.is_cancelled() {
                    return Err(closed());
                }
                let (admission, _slot) = gpu
                    .engine
                    .acquire_exclusive_gpu(
                        "绘图任务尚未结束，请稍后开启本地聊天或改用 API",
                        "独立绘图仍在结束或释放显存，请稍后重试",
                        || gpu.admission.close(),
                    )
                    .await?;
                Ok(Some(admission))
            })
            .await
            .map_err(|_| worker::release_error())?
    }
}
