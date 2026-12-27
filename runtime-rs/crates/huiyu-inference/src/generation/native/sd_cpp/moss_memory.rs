//! Placement for the manifest-pinned ~5 GiB MOSS ConvRot checkpoints.
//! Keep the same compute library when switching from streaming to staged weights.
use super::server::{
    GIB, SdCppServer, WeightPlacement, cuda_free_bytes, cuda_vram_bytes, supports_gpu_memory,
};
use serde_json::{Value, json};
use std::time::{Duration, Instant};

const RESIDENT_GIB: u64 = 14;
// Measured separately from the canvas reserve. A 6 GiB cap fits the DiT,
// its workspace and tiled decode, without pinning the whole text encoder.
const COMPACT_GIB: u64 = 6;

impl WeightPlacement {
    pub(super) fn moss(
        backend: &str,
        policy: &str,
        diffusion_bytes: Option<u64>,
        vram: Option<u64>,
    ) -> Self {
        if !supports_gpu_memory(backend) || !matches!(diffusion_bytes, Some(1..=5_500_000_000)) {
            return Self::Disk;
        }
        match (policy, vram.unwrap_or(0)) {
            ("resident", bytes) if bytes >= 15 * GIB => Self::MossResident,
            ("resident" | "offload", bytes) if bytes >= 11 * GIB => Self::MossStaged,
            // A nominal 8 GiB card reports slightly less. Require a live free-memory
            // sample in fit() before using this mode, including on a larger busy card.
            ("resident" | "offload", bytes) if bytes >= 7 * GIB => Self::MossCompact,
            _ => Self::Disk,
        }
    }

    pub(super) fn normal_idle_secs(self) -> Option<u64> {
        match self {
            Self::MossStaged => Some(30),
            Self::MossCompact => Some(12),
            _ => None,
        }
    }

    // Both processes apply the same cap. The model worker can decline the
    // extension and the gateway can still end it early on whole-card pressure.
    pub(super) fn moss_ttl_secs(self) -> Option<u64> {
        let normal = self.normal_idle_secs()?;
        if std::env::var_os("AICS_MOSS_ADAPTIVE_IDLE").as_deref() == Some(std::ffi::OsStr::new("0")) {
            Some(normal)
        } else {
            Some(normal + normal.min(15))
        }
    }
}

pub(super) fn moss_activation_reserve(input: &Value) -> u64 {
    let width = input["width"].as_u64().unwrap_or(1024);
    let height = input["height"].as_u64().unwrap_or(1024);
    if width.saturating_mul(height) > 1536 * 1024 {
        2 * GIB
    } else {
        GIB
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct MossMemory {
    pub(super) placement: WeightPlacement,
    pub(super) budget_gib: u64,
}

impl MossMemory {
    pub(super) fn fit(
        preferred: WeightPlacement,
        default_budget: u64,
        total: Option<u64>,
        available: Option<u64>,
        reserve: u64,
    ) -> Self {
        use WeightPlacement::{Disk, MossCompact, MossResident, MossStaged};
        let ceiling = moss_staged_budget_gib(total, default_budget);
        let Some(available) = available else {
            // Retain the normal device defaults without a live reading.
            // Compact mode always needs a confirmed amount of free VRAM.
            return Self {
                placement: if preferred == MossCompact {
                    Disk
                } else {
                    preferred
                },
                budget_gib: if preferred == MossStaged {
                    ceiling
                } else {
                    default_budget
                },
            };
        };
        let free = available.saturating_sub(reserve) / GIB;
        if preferred == MossResident && free >= RESIDENT_GIB {
            return Self {
                placement: preferred,
                budget_gib: default_budget,
            };
        }
        if matches!(preferred, MossResident | MossStaged) && free >= default_budget {
            return Self {
                placement: MossStaged,
                budget_gib: ceiling.min(free),
            };
        }
        if matches!(preferred, MossResident | MossStaged | MossCompact) && free >= COMPACT_GIB {
            return Self {
                placement: MossCompact,
                budget_gib: COMPACT_GIB,
            };
        }
        Self {
            placement: Disk,
            budget_gib: default_budget.min(free.max(1)),
        }
    }
}

pub(super) fn moss_staged_budget_gib(vram_bytes: Option<u64>, default_gib: u64) -> u64 {
    if vram_bytes.is_some_and(|bytes| bytes >= 15 * GIB) {
        default_gib.max(12)
    } else {
        default_gib
    }
}

pub(super) fn moss_tier_name(placement: WeightPlacement) -> &'static str {
    match placement {
        WeightPlacement::MossResident => "resident",
        WeightPlacement::MossStaged => "staged",
        WeightPlacement::MossCompact => "compact",
        _ => "disk",
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct MossVramUsage {
    pub gpu_busy: bool,
    pub warm_reclaimable_bytes: u64,
}

pub fn moss_runtime_snapshot(policy: &str, voice_active: bool) -> Value {
    moss_runtime_snapshot_with_usage(policy, voice_active, MossVramUsage::default())
}

pub fn moss_runtime_snapshot_with_usage(
    policy: &str,
    voice_active: bool,
    usage: MossVramUsage,
) -> Value {
    let (backend, total, free) = match cuda_vram_bytes("cuda0") {
        Some(total) => ("cuda0", Some(total), cuda_free_bytes("cuda0")),
        None => (
            "vulkan0",
            cuda_vram_bytes("vulkan0"),
            cuda_free_bytes("vulkan0"),
        ),
    };
    moss_runtime_snapshot_from(backend, policy, voice_active, total, free, usage)
}

fn moss_runtime_snapshot_from(
    backend: &str,
    policy: &str,
    voice_active: bool,
    total: Option<u64>,
    free: Option<u64>,
    usage: MossVramUsage,
) -> Value {
    let effective_free = free.map(|bytes| {
        let sum = bytes.saturating_add(usage.warm_reclaimable_bytes);
        total.map_or(sum, |limit| sum.min(limit))
    });
    let tier_for = |mode: &str, reserve: u64| {
        let effective_policy = match mode {
            "max" => "resident",
            "eco" => "offload",
            _ => policy,
        };
        let preferred = WeightPlacement::moss(
            backend,
            effective_policy,
            Some(5_000_000_000),
            total,
        );
        let fitted = MossMemory::fit(preferred, 8, total, effective_free, reserve);
        json!({
            "tier": moss_tier_name(fitted.placement),
            "budgetGiB": fitted.budget_gib,
            "adaKernels": backend.starts_with("cuda")
                && matches!(
                    fitted.placement,
                    WeightPlacement::MossResident
                        | WeightPlacement::MossStaged
                        | WeightPlacement::MossCompact
                ),
        })
    };
    json!({
        "totalVramMiB": total.map(|b| b >> 20),
        "freeVramMiB": free.map(|b| b >> 20),
        "effectiveFreeVramMiB": effective_free.map(|b| b >> 20),
        "gpuBusy": usage.gpu_busy,
        "mossWarm": usage.warm_reclaimable_bytes > 0,
        "memoryPolicy": policy,
        "voiceActive": voice_active,
        "tiers": {
            "auto": tier_for("auto", GIB),
            "max": tier_for("max", GIB),
            "eco": tier_for("eco", GIB),
        },
        "largeTiers": {
            "auto": tier_for("auto", 2 * GIB),
            "max": tier_for("max", 2 * GIB),
            "eco": tier_for("eco", 2 * GIB),
        },
    })
}

impl SdCppServer {
    pub(in super::super) fn moss_reclaimable_bytes(&self) -> u64 {
        if !self.is_moss() || !self.model_loaded {
            return 0;
        }
        match self.identity.placement {
            WeightPlacement::MossResident => RESIDENT_GIB.saturating_mul(GIB),
            WeightPlacement::MossStaged | WeightPlacement::MossCompact => {
                if self.staged_weights_expired() {
                    0
                } else {
                    self.identity.budget_gib.saturating_mul(GIB)
                }
            }
            _ => 0,
        }
    }
    pub(super) fn effective_idle_secs(&self) -> Option<u64> {
        #[cfg(windows)]
        if self.worker.as_ref().and_then(|w| w.budget).is_some_and(|b| b.tight()) {
            return self.identity.placement.normal_idle_secs();
        }
        self.identity.placement.moss_ttl_secs()
    }

    pub(super) fn staged_weights_expired(&self) -> bool {
        self.effective_idle_secs().is_some_and(|ttl| {
            self.last_image_at
                .is_none_or(|at| at.elapsed() >= Duration::from_secs(ttl))
        })
    }

    // Only poll while idle staged weights may still occupy the device. The
    // normal idle token cancels this wait as soon as any job takes the worker.
    pub(in super::super) fn staged_watch(&self) -> Option<IdleWatch> {
        let placement = self.identity.placement;
        let last = self.last_image_at?;
        Some(IdleWatch {
            backend: self.identity.backend.clone(),
            normal: last + Duration::from_secs(placement.normal_idle_secs()?),
            deadline: last + Duration::from_secs(self.effective_idle_secs()?),
        })
    }
}

pub(in super::super) struct IdleWatch {
    backend: String,
    normal: Instant,
    deadline: Instant,
}

pub(in super::super) async fn wait_for_moss_pressure(watch: Option<IdleWatch>) {
    if let Some(IdleWatch { backend, normal, deadline }) = watch {
        let mut low = false;
        while Instant::now() < deadline {
            tokio::time::sleep(Duration::from_secs(1)).await;
            if Instant::now() >= deadline {
                break;
            }
            let available = cuda_free_bytes(&backend);
            // After the usual 12/30s only retain weights with a live 2 GiB margin.
            if deadline > normal && Instant::now() >= normal && available.is_none_or(|free| free < 2 * GIB) {
                return;
            }
            let Some(free) = available else {
                if deadline > normal {
                    low = false;
                    continue;
                }
                break;
            };
            if low && free < GIB {
                return;
            }
            low = free < GIB;
        }
    }
    // The process may still be reused after the SDK releases its weights.
    std::future::pending::<()>().await
}
