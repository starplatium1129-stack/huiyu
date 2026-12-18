//! Leases transferred from the request scheduler to a synthesis worker.
//! Keep the queue slot alive until worker completion, even if the HTTP caller goes away.
use crate::error::{ApiError, Result};
use std::{
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::sync::OwnedSemaphorePermit;
use tokio::time::Instant as Deadline;

pub struct Reservation {
    _slot: OwnedSemaphorePermit,
    entered: Instant,
}
pub struct Permit {
    _reservation: Reservation,
    pub serial: Arc<OwnedSemaphorePermit>,
    pub wait_ms: u128,
}

impl Reservation {
    pub fn new(slot: OwnedSemaphorePermit) -> Self {
        Self {
            _slot: slot,
            entered: Instant::now(),
        }
    }

    pub fn admit(self, serial: OwnedSemaphorePermit) -> Permit {
        let wait_ms = self.entered.elapsed().as_millis();
        Permit {
            _reservation: self,
            serial: Arc::new(serial),
            wait_ms,
        }
    }
}
impl Permit {
    pub fn immediate(slot: OwnedSemaphorePermit, serial: OwnedSemaphorePermit) -> Self {
        Self {
            _reservation: Reservation::new(slot),
            serial: Arc::new(serial),
            wait_ms: 0,
        }
    }
}

pub fn cancelled() -> ApiError {
    ApiError::new(503, "ABORTED", "语音服务已关闭")
}
pub fn remaining(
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
pub fn speech_timeout() -> ApiError {
    ApiError::new(504, "TTS_TIMEOUT", "语音请求超时")
}
