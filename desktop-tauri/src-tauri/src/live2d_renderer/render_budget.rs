//! Renderer-only advisory state. It never changes an inference permit or the
//! user's FPS limit. A lost pipe, a full child queue or an old gateway fails open.
use std::sync::{OnceLock, atomic::{AtomicU64, Ordering}};
use std::time::Instant;

static ORIGIN: OnceLock<Instant> = OnceLock::new();
static BUSY_UNTIL_MS: AtomicU64 = AtomicU64::new(0);
const LEASE_MS: u64 = 3_000;
const YIELD_HZ: u32 = 5;

fn now_ms() -> u64 { ORIGIN.get_or_init(Instant::now).elapsed().as_millis() as u64 }

pub(crate) fn set_inference_pressure(busy: bool) {
    BUSY_UNTIL_MS.store(if busy { now_ms().saturating_add(LEASE_MS) } else { 0 }, Ordering::Relaxed);
}

pub(crate) fn inference_busy() -> bool {
    let deadline = BUSY_UNTIL_MS.load(Ordering::Relaxed);
    deadline != 0 && now_ms() < deadline
}

pub(super) fn cap(normal_hz: u32, busy: bool) -> u32 {
    if busy { normal_hz.min(YIELD_HZ) } else { normal_hz }
}
