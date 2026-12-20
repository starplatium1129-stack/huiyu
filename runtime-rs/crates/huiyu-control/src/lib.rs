//! Control-domain persistence, operation transitions, safe log tails and GPU budgets.
//! No router, service ownership, native process or installation orchestration.
pub mod logs;
pub mod operations;
pub mod voice_budget;
pub mod vram_scheduler;
fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
