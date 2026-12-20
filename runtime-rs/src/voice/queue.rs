//! Admission policy shared by the foreground, speculative and cloud HTTP speech paths.
use crate::error::{ApiError, Result};
pub(super) use huiyu_voice::queue::{Permit, Reservation, cancelled, remaining, speech_timeout};
use serde_json::{Value, json};
use std::{
    sync::{Arc, Mutex as SyncMutex},
    time::Duration,
};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio::time::Instant as Deadline;
use tokio_util::sync::CancellationToken;

pub(super) struct Queue {
    name: &'static str,
    serial: Arc<Semaphore>,
    cloud: Arc<Semaphore>,
    slots: Arc<Semaphore>,
    active_speculative: Arc<SyncMutex<Option<CancellationToken>>>,
}
pub(super) struct SpeculativePermit {
    pub permit: Permit,
    active: Arc<SyncMutex<Option<CancellationToken>>>,
    token: CancellationToken,
}
impl Drop for SpeculativePermit {
    fn drop(&mut self) {
        let mut slot = self.active.lock().unwrap_or_else(|e| e.into_inner());
        if slot
            .as_ref()
            .is_some_and(|current| current.is_cancelled() == self.token.is_cancelled())
        {
            slot.take();
        }
    }
}
impl Queue {
    pub fn new(name: &'static str) -> Self {
        Self {
            name,
            serial: Arc::new(Semaphore::new(1)),
            cloud: Arc::new(Semaphore::new(2)),
            slots: Arc::new(Semaphore::new(16)),
            active_speculative: Arc::new(SyncMutex::new(None)),
        }
    }
    pub fn preempt_speculative(&self) -> bool {
        let token = self
            .active_speculative
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        if let Some(token) = token {
            token.cancel();
            true
        } else {
            false
        }
    }
    pub fn try_enter_speculative(&self, cancel: &CancellationToken) -> Option<SpeculativePermit> {
        if cancel.is_cancelled() || self.slots.available_permits() < 16 {
            return None;
        }
        let slot = self.slots.clone().try_acquire_owned().ok()?;
        let serial = self.serial.clone().try_acquire_owned().ok()?;
        if cancel.is_cancelled() {
            return None;
        }
        {
            let mut active = self
                .active_speculative
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(prev) = active.replace(cancel.clone()) {
                prev.cancel();
            }
        }
        huiyu_core::inference_activity::local_execution_started();
        Some(SpeculativePermit {
            permit: Permit::immediate(slot, serial),
            active: self.active_speculative.clone(),
            token: cancel.clone(),
        })
    }
    pub fn reserve(&self) -> Result<Reservation> {
        self.slots
            .clone()
            .try_acquire_owned()
            .map(Reservation::new)
            .map_err(|_| ApiError::new(503, "QUEUE_FULL", "语音队列繁忙"))
    }
    pub async fn enter(
        &self,
        reservation: Reservation,
        cancel: &CancellationToken,
        deadline: Deadline,
        timeout: fn() -> ApiError,
    ) -> Result<Permit> {
        if cancel.is_cancelled() {
            return Err(cancelled());
        }
        self.preempt_speculative();
        remaining(deadline, Duration::MAX, timeout)?;
        let serial = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(cancelled()),
            _ = tokio::time::sleep_until(deadline) => return Err(timeout()),
            result = self.serial.clone().acquire_owned() => result.map_err(|_| cancelled())?,
        };
        huiyu_core::inference_activity::local_execution_started();
        Ok(reservation.admit(serial))
    }
    /// Cloud TTS endpoints do not contend for local GPU memory; allow bounded parallel prefetch.
    pub async fn enter_cloud(
        &self,
        reservation: Reservation,
        cancel: &CancellationToken,
        deadline: Deadline,
        timeout: fn() -> ApiError,
    ) -> Result<Permit> {
        if cancel.is_cancelled() {
            return Err(cancelled());
        }
        remaining(deadline, Duration::MAX, timeout)?;
        let permit = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(cancelled()),
            _ = tokio::time::sleep_until(deadline) => return Err(timeout()),
            result = self.cloud.clone().acquire_owned() => result.map_err(|_| cancelled())?,
        };
        Ok(reservation.admit(permit))
    }
    pub(super) fn local_running(&self) -> bool {
        self.serial.available_permits() == 0
    }
    pub fn status(&self) -> Value {
        let active = 1 - self.serial.available_permits();
        json!({"name": self.name, "active": active, "pending": (16 - self.slots.available_permits()).saturating_sub(active), "maxPending": 16})
    }
    pub async fn acquire_idle_preempting(
        &self,
        max_wait: Duration,
    ) -> Result<OwnedSemaphorePermit> {
        let preempted = self.preempt_speculative();
        if let Ok(permit) = self.serial.clone().try_acquire_owned() {
            return Ok(permit);
        }
        if !preempted {
            return Err(ApiError::new(
                409,
                "VOICE_BUSY",
                "语音正在生成或释放资源，请稍后重试",
            ));
        }
        tokio::time::timeout(max_wait, self.serial.clone().acquire_owned())
            .await
            .ok()
            .and_then(|res| res.ok())
            .ok_or_else(|| ApiError::new(409, "VOICE_BUSY", "语音正在生成或释放资源，请稍后重试"))
    }
}
