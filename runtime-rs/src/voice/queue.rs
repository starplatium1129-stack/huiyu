use crate::error::{ApiError, Result};
use serde_json::{Value, json};
use std::{
    sync::Arc,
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
impl Queue {
    pub fn new(name: &'static str) -> Self {
        Self {
            name,
            serial: Arc::new(Semaphore::new(1)),
            cloud: Arc::new(Semaphore::new(2)),
            slots: Arc::new(Semaphore::new(16)),
        }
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
    pub fn try_idle(&self) -> Result<OwnedSemaphorePermit> {
        self.serial
            .clone()
            .try_acquire_owned()
            .map_err(|_| ApiError::new(409, "VOICE_BUSY", "语音正在生成或释放资源，请稍后重试"))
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
