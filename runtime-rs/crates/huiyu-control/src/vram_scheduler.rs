//! Unified VRAM budget and priority-ordered residency scheduler.
//!
//! Pure decision logic (no process ownership or async I/O): given a fresh GPU/host
//! memory snapshot, the set of currently resident workloads, and an incoming
//! workload demand, produces a deterministic reclamation plan that preserves
//! foreground interactive workloads and maximizes coexistence on 16 GiB cards
//! without letting Anima/MOSS or LoRA hot-swap silently degrade to Disk offload.

use crate::voice_budget::{InferenceMemorySnapshot, voice_coexist_keep_ok};
use huiyu_core::runtime_ports::VoiceCoexistKind;

/// Priority classes for GPU-resident workloads (lower discriminant = higher priority).
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum VramPriority {
    /// Active foreground interactive task (drawing, LoRA hot-swap, voice synth, chat, video).
    Foreground = 0,
    /// Warm resident kept for instant follow-up when VRAM headroom permits.
    CoexistingResident = 1,
    /// Opportunistic / idle background cache (speculative prewarm, idle upscaler, idle interrogate, standby worker).
    BackgroundPrewarm = 2,
}

/// Distinct GPU VRAM consumers managed by the unified scheduler.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum VramConsumer {
    SpeculativePrewarm,
    Upscaler,
    StandbyWorker,
    Interrogate,
    Voice(VoiceCoexistKind),
    Llama,
    Comfy,
}

impl VramConsumer {
    pub fn priority(self) -> VramPriority {
        match self {
            Self::SpeculativePrewarm
            | Self::Upscaler
            | Self::StandbyWorker
            | Self::Interrogate => VramPriority::BackgroundPrewarm,
            Self::Voice(_) | Self::Llama | Self::Comfy => VramPriority::CoexistingResident,
        }
    }
}

/// Snapshot of which managed workloads currently hold (or may hold) GPU VRAM.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct VramResidentState {
    pub upscaler_resident: bool,
    pub standby_worker_resident: bool,
    pub interrogate_gpu_resident: bool,
    pub voice_resident: Option<VoiceCoexistKind>,
    pub llama_active: bool,
    pub comfy_active: bool,
}

/// Incoming VRAM demand from a foreground or background workload.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct VramDemand {
    /// Live free VRAM required to stay on the fast resident / LoRA hot-swap path.
    /// `0` means no specific headroom floor is enforced beyond exclusivity rules.
    pub required_free_bytes: u64,
    /// Whether coexisting voice may remain resident if VRAM headroom permits.
    pub allow_voice_coexist: bool,
    /// Whether this request only uses native runtime (allowing unmanaged Comfy unless owned).
    pub native_only: bool,
    /// Whether this demand is foreground interactive (can evict lower tiers) or background prewarm.
    pub is_foreground: bool,
}

/// Priority-ordered eviction plan produced by the unified scheduler.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ReclamationPlan {
    /// Consumers to evict in order. Callers may re-sample `cuda_free_bytes` after
    /// each step and stop early once `required_free_bytes` is satisfied.
    pub evict: Vec<VramConsumer>,
    /// True if background prewarm is allowed to proceed without evicting higher-priority residents.
    pub allow_background: bool,
}

/// Computes the deterministic eviction order for a VRAM demand.
///
/// Order for foreground drawing / LoRA hot-swap:
/// 1. Cancel speculative GPU prewarm (P2).
/// 2. Stop exclusive local LLM (`Llama`), and stop/verify `Comfy` when managed `Comfy`
///    is active or `!demand.native_only` disallows unmanaged external Comfy.
/// 3. If live free VRAM is unknown or below `required_free_bytes`, reclaim P2 caches
///    first: `Upscaler` -> `StandbyWorker` -> `Interrogate` (PixAI WebGPU ONNX).
/// 4. Retire `Voice` only when coexistence is disallowed OR `voice_coexist_keep_ok`
///    reports insufficient headroom for the requested drawing/hot-swap floor.
pub fn plan_reclamation(
    snapshot: InferenceMemorySnapshot,
    residents: VramResidentState,
    demand: VramDemand,
) -> ReclamationPlan {
    if !demand.is_foreground {
        let free_ok = demand.required_free_bytes == 0
            || snapshot
                .free_vram
                .is_some_and(|free| free >= demand.required_free_bytes);
        let allow_background = free_ok && !residents.llama_active && !residents.comfy_active;
        return ReclamationPlan {
            evict: Vec::new(),
            allow_background,
        };
    }

    let mut evict = vec![VramConsumer::SpeculativePrewarm];
    if residents.llama_active {
        evict.push(VramConsumer::Llama);
    }
    if residents.comfy_active || !demand.native_only {
        evict.push(VramConsumer::Comfy);
    }

    let needs_headroom = demand.required_free_bytes > 0
        && snapshot
            .free_vram
            .is_none_or(|free| free < demand.required_free_bytes);

    if needs_headroom {
        if residents.upscaler_resident {
            evict.push(VramConsumer::Upscaler);
        }
        if residents.standby_worker_resident {
            evict.push(VramConsumer::StandbyWorker);
        }
        if residents.interrogate_gpu_resident {
            evict.push(VramConsumer::Interrogate);
        }
    }

    if let Some(voice_kind) = residents.voice_resident {
        let keep_voice = demand.allow_voice_coexist
            && voice_coexist_keep_ok(voice_kind, snapshot, demand.required_free_bytes);
        if !keep_voice {
            evict.push(VramConsumer::Voice(voice_kind));
        }
    }

    ReclamationPlan {
        evict,
        allow_background: false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use huiyu_core::host_memory::HostMemorySnapshot;

    const GIB: u64 = 1 << 30;

    fn host_32g() -> Option<HostMemorySnapshot> {
        Some(HostMemorySnapshot {
            total_phys: 32 * GIB,
            avail_phys: 16 * GIB,
            avail_commit: 20 * GIB,
        })
    }

    #[test]
    fn lora_hot_swap_on_16g_evicts_p2_then_voice_when_headroom_too_low() {
        // 16 GiB RTX 4070 Ti SUPER: desktop + Anima resident + Irodori leaves 2.5 GiB free,
        // but LoRA hot-swap with a new adapter needs 4 GiB free (1 GiB reserve + 3 GiB headroom).
        let snapshot = InferenceMemorySnapshot {
            total_vram: Some(16 * GIB),
            free_vram: Some(2560 * (1 << 20)), // 2.5 GiB
            host: host_32g(),
        };
        let residents = VramResidentState {
            upscaler_resident: true,
            standby_worker_resident: false,
            interrogate_gpu_resident: true,
            voice_resident: Some(VoiceCoexistKind::Irodori),
            llama_active: false,
            comfy_active: false,
        };
        let demand = VramDemand {
            required_free_bytes: 4 * GIB,
            allow_voice_coexist: true,
            native_only: true,
            is_foreground: true,
        };

        let plan = plan_reclamation(snapshot, residents, demand);
        assert_eq!(
            plan.evict,
            vec![
                VramConsumer::SpeculativePrewarm,
                VramConsumer::Upscaler,
                VramConsumer::Interrogate,
                VramConsumer::Voice(VoiceCoexistKind::Irodori),
            ]
        );
    }

    #[test]
    fn keeps_irodori_voice_when_16g_card_has_sufficient_free_headroom() {
        // 16 GiB card with Irodori resident still has 4.5 GiB free >= 4 GiB required.
        let snapshot = InferenceMemorySnapshot {
            total_vram: Some(16 * GIB),
            free_vram: Some(4608 * (1 << 20)), // 4.5 GiB
            host: host_32g(),
        };
        let residents = VramResidentState {
            upscaler_resident: true,
            standby_worker_resident: false,
            interrogate_gpu_resident: true,
            voice_resident: Some(VoiceCoexistKind::Irodori),
            llama_active: false,
            comfy_active: false,
        };
        let demand = VramDemand {
            required_free_bytes: 4 * GIB,
            allow_voice_coexist: true,
            native_only: true,
            is_foreground: true,
        };

        let plan = plan_reclamation(snapshot, residents, demand);
        assert_eq!(plan.evict, vec![VramConsumer::SpeculativePrewarm]);
    }

    #[test]
    fn background_prewarm_never_evicts_active_residents() {
        let snapshot = InferenceMemorySnapshot {
            total_vram: Some(16 * GIB),
            free_vram: Some(2 * GIB),
            host: host_32g(),
        };
        let residents = VramResidentState {
            voice_resident: Some(VoiceCoexistKind::Irodori),
            ..Default::default()
        };
        let demand = VramDemand {
            required_free_bytes: 4 * GIB,
            allow_voice_coexist: true,
            native_only: true,
            is_foreground: false,
        };

        let plan = plan_reclamation(snapshot, residents, demand);
        assert!(plan.evict.is_empty());
        assert!(!plan.allow_background);
    }
}
