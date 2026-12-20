//! Capabilities used across runtime domains, independent of HTTP and AppState.
use futures_util::future::BoxFuture;

/// Checks only the configured remote drawing provider. No image job submission
/// or worker ownership is available through this port.
pub trait RemoteDrawingHealth: Send + Sync {
    fn online(&self) -> BoxFuture<'_, crate::error::Result<bool>>;
}

use crate::error::Result;
use std::sync::Arc;
use tokio::sync::{OwnedMutexGuard, OwnedSemaphorePermit};
use tokio_util::sync::CancellationToken;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum VoiceCoexistKind {
    /// Local GPT-SoVITS (~1.5-2.5 GiB FP16 VRAM).
    GptSoVits,
    /// Native quantized VoxCPM2 (Q4_A32 + I8_ROW, <= 2.5 GiB VRAM; coexists on 16 GB cards).
    VoxCpm2Compact,
    /// Irodori Q8 Vulkan uses the same conservative compact voice budget.
    Irodori,
    /// Unquantized BF16 / Python VoxCPM2 (~4.8-5.1 GiB VRAM; requires 24 GB+ cards).
    VoxCpm2,
}

/// An admission authority passed with one trusted synthesis request (never a
/// field in its wire payload). Workers do not retain their owner's service.
pub type VoiceAdmission = Option<Arc<dyn VoiceGpuControl>>;
pub type VoiceLease = (Option<OwnedSemaphorePermit>, OwnedMutexGuard<()>);

pub trait VoiceGpuControl: Send + Sync {
    fn native_voice_handoff(
        &self,
        kind: VoiceCoexistKind,
        ready: bool,
    ) -> BoxFuture<'_, Result<VoiceLease>>;
    fn can_prewarm_voice(&self, kind: VoiceCoexistKind, ready: bool) -> BoxFuture<'_, bool>;
    /// Non-blocking reservation, held by the worker through a speculative cold start.
    fn try_reserve_voice_start(&self, kind: VoiceCoexistKind) -> Result<Option<OwnedSemaphorePermit>>;
}

pub trait InferenceControl: Send + Sync {
    fn comfy_start_available(&self) -> bool;
    fn ensure_comfy(
        self: Arc<Self>,
        cancel: &CancellationToken,
    ) -> futures_util::future::BoxFuture<'_, Result<()>>;
    fn retire_voice_for_drawing_oom(&self) -> futures_util::future::BoxFuture<'_, Result<()>>;
    fn managed_gpu_idle_for_prewarm(&self) -> futures_util::future::BoxFuture<'_, bool>;
    fn ensure_native_drawing<'a>(
        &'a self,
        cancel: &'a CancellationToken,
        native_only: bool,
        allow_voice_coexist: bool,
    ) -> futures_util::future::BoxFuture<'a, Result<bool>>;
    /// Reclaim lower-priority GPU residents (speculative prewarm, idle interrogate ONNX,
    /// and if still below `required_free_bytes`, coexisting voice) so foreground drawing
    /// or LoRA hot-swap stays on the fast resident path instead of degrading to offload.
    fn reclaim_vram_for_drawing(
        &self,
        required_free_bytes: u64,
        allow_retire_voice: bool,
    ) -> futures_util::future::BoxFuture<'_, Result<bool>>;
}

/// A resource owner can invalidate speculative GPU work, but cannot start it.
pub trait VramPressureSignal: Send + Sync {
    fn invalidate_vram_pressure(&self, reason: &'static str);
}
impl VramPressureSignal for crate::speculative::SpeculativeCoordinator {
    fn invalidate_vram_pressure(&self, reason: &'static str) {
        crate::speculative::SpeculativeCoordinator::invalidate_vram_pressure(self, reason)
    }
}
