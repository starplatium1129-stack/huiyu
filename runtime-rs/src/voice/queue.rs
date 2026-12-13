use crate::error::{ApiError, Result};
use serde_json::{Value, json};
use std::{
    sync::{Arc, Mutex as SyncMutex},
    time::{Duration, Instant},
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
pub(super) struct Reservation {
    _slot: OwnedSemaphorePermit,
    entered: Instant,
}
pub(super) struct Permit {
    _reservation: Reservation,
    pub serial: Arc<OwnedSemaphorePermit>,
    pub wait_ms: u128,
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
        Some(SpeculativePermit {
            permit: Permit {
                _reservation: Reservation {
                    _slot: slot,
                    entered: Instant::now(),
                },
                serial: Arc::new(serial),
                wait_ms: 0,
            },
            active: self.active_speculative.clone(),
            token: cancel.clone(),
        })
    }
    pub fn reserve(&self) -> Result<Reservation> {
        self.slots
            .clone()
            .try_acquire_owned()
            .map(|slot| Reservation {
                _slot: slot,
                entered: Instant::now(),
            })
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
        Ok(Permit {
            wait_ms: reservation.entered.elapsed().as_millis(),
            _reservation: reservation,
            serial: Arc::new(serial),
        })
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
        Ok(Permit {
            wait_ms: reservation.entered.elapsed().as_millis(),
            _reservation: reservation,
            serial: Arc::new(permit),
        })
    }
    pub fn status(&self) -> Value {
        let active = 1 - self.serial.available_permits();
        json!({"name": self.name, "active": active, "pending": (16 - self.slots.available_permits()).saturating_sub(active), "maxPending": 16})
    }
    pub async fn acquire_idle_preempting(&self, max_wait: Duration) -> Result<OwnedSemaphorePermit> {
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
            .ok_or_else(|| {
                ApiError::new(409, "VOICE_BUSY", "语音正在生成或释放资源，请稍后重试")
            })
    }
}
pub(super) fn cancelled() -> ApiError {
    ApiError::new(503, "ABORTED", "语音服务已关闭")
}
pub(super) fn remaining(
    deadline: Deadline,
    limit: Duration,
    timeout: fn() -> ApiError,
) -> Result<Duration> {
    deadline
        .checked_duration_since(Deadline::now())
        .filter(|duration| !duration.is_zero())
        .map(|duration| duration.min(limit))
        .ok_or_else(timeout)
}
pub(super) fn speech_timeout() -> ApiError {
    ApiError::new(504, "TTS_TIMEOUT", "语音请求超时")
}
