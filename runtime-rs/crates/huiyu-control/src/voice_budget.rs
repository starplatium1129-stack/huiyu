//! Read-only admission decisions. The orchestration layer supplies fresh GPU
//! and host observations; unknown capacity keeps the conservative handoff.
use huiyu_core::host_memory::HostMemorySnapshot;
const GIB: u64 = 1 << 30;
// 16 GB cards report ~15.5-15.99 GiB via CUDA; 24 GB cards report ~23.5-24.0 GiB.
const GPT_SOVITS_COEXIST_TOTAL_VRAM_BYTES: u64 = 15 * GIB;
const GPT_SOVITS_COEXIST_FREE_VRAM_BYTES: u64 = 3 * GIB;
// 24 GB RAM hosts report ~23.5-23.9 GiB; 32 GB RAM hosts report ~31.5-31.9 GiB.
const GPT_SOVITS_COEXIST_TOTAL_PHYS_BYTES: u64 = 23 * GIB;
const GPT_SOVITS_COEXIST_LAUNCH_PHYS_BYTES: u64 = 4 * GIB;
const GPT_SOVITS_COEXIST_KEEP_PHYS_BYTES: u64 = 2 * GIB;
const GPT_SOVITS_COEXIST_LAUNCH_COMMIT_BYTES: u64 = 5 * GIB;
const GPT_SOVITS_COEXIST_KEEP_COMMIT_BYTES: u64 = 3 * GIB;

const VOXCPM_COMPACT_COEXIST_TOTAL_VRAM_BYTES: u64 = 15 * GIB;
const VOXCPM_COMPACT_COEXIST_FREE_VRAM_BYTES: u64 = 3 * GIB;
const VOXCPM_COMPACT_COEXIST_TOTAL_PHYS_BYTES: u64 = 23 * GIB;
const VOXCPM_COMPACT_COEXIST_LAUNCH_PHYS_BYTES: u64 = 4 * GIB;
const VOXCPM_COMPACT_COEXIST_KEEP_PHYS_BYTES: u64 = 2 * GIB;
const VOXCPM_COMPACT_COEXIST_LAUNCH_COMMIT_BYTES: u64 = 5 * GIB;
const VOXCPM_COMPACT_COEXIST_KEEP_COMMIT_BYTES: u64 = 3 * GIB;

const VOXCPM_COEXIST_TOTAL_VRAM_BYTES: u64 = 22 * GIB;
const VOXCPM_COEXIST_FREE_VRAM_BYTES: u64 = 6 * GIB;
const VOXCPM_COEXIST_TOTAL_PHYS_BYTES: u64 = 30 * GIB;
const VOXCPM_COEXIST_LAUNCH_PHYS_BYTES: u64 = 6 * GIB;
const VOXCPM_COEXIST_KEEP_PHYS_BYTES: u64 = 3 * GIB;
const VOXCPM_COEXIST_LAUNCH_COMMIT_BYTES: u64 = 8 * GIB;
const VOXCPM_COEXIST_KEEP_COMMIT_BYTES: u64 = 4 * GIB;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct InferenceMemorySnapshot {
    pub total_vram: Option<u64>,
    pub free_vram: Option<u64>,
    pub host: Option<HostMemorySnapshot>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct VoiceCoexistBudget {
    min_total_vram: u64,
    min_free_vram: u64,
    min_total_phys: u64,
    min_launch_phys: u64,
    min_keep_phys: u64,
    min_launch_commit: u64,
    min_keep_commit: u64,
}

use huiyu_core::runtime_ports::VoiceCoexistKind;

fn budget(kind: VoiceCoexistKind) -> VoiceCoexistBudget {
    match kind {
        VoiceCoexistKind::GptSoVits => VoiceCoexistBudget {
            min_total_vram: GPT_SOVITS_COEXIST_TOTAL_VRAM_BYTES,
            min_free_vram: GPT_SOVITS_COEXIST_FREE_VRAM_BYTES,
            min_total_phys: GPT_SOVITS_COEXIST_TOTAL_PHYS_BYTES,
            min_launch_phys: GPT_SOVITS_COEXIST_LAUNCH_PHYS_BYTES,
            min_keep_phys: GPT_SOVITS_COEXIST_KEEP_PHYS_BYTES,
            min_launch_commit: GPT_SOVITS_COEXIST_LAUNCH_COMMIT_BYTES,
            min_keep_commit: GPT_SOVITS_COEXIST_KEEP_COMMIT_BYTES,
        },
        VoiceCoexistKind::VoxCpm2Compact | VoiceCoexistKind::Irodori => VoiceCoexistBudget {
            min_total_vram: VOXCPM_COMPACT_COEXIST_TOTAL_VRAM_BYTES,
            min_free_vram: VOXCPM_COMPACT_COEXIST_FREE_VRAM_BYTES,
            min_total_phys: VOXCPM_COMPACT_COEXIST_TOTAL_PHYS_BYTES,
            min_launch_phys: VOXCPM_COMPACT_COEXIST_LAUNCH_PHYS_BYTES,
            min_keep_phys: VOXCPM_COMPACT_COEXIST_KEEP_PHYS_BYTES,
            min_launch_commit: VOXCPM_COMPACT_COEXIST_LAUNCH_COMMIT_BYTES,
            min_keep_commit: VOXCPM_COMPACT_COEXIST_KEEP_COMMIT_BYTES,
        },
        VoiceCoexistKind::VoxCpm2 => VoiceCoexistBudget {
            min_total_vram: VOXCPM_COEXIST_TOTAL_VRAM_BYTES,
            min_free_vram: VOXCPM_COEXIST_FREE_VRAM_BYTES,
            min_total_phys: VOXCPM_COEXIST_TOTAL_PHYS_BYTES,
            min_launch_phys: VOXCPM_COEXIST_LAUNCH_PHYS_BYTES,
            min_keep_phys: VOXCPM_COEXIST_KEEP_PHYS_BYTES,
            min_launch_commit: VOXCPM_COEXIST_LAUNCH_COMMIT_BYTES,
            min_keep_commit: VOXCPM_COEXIST_KEEP_COMMIT_BYTES,
        },
    }
}

fn voice_coexist_total_ok(kind: VoiceCoexistKind, total_vram: Option<u64>) -> bool {
    total_vram.is_some_and(|total| total >= budget(kind).min_total_vram)
}

fn voice_coexist_host_ok(
    kind: VoiceCoexistKind,
    host: Option<HostMemorySnapshot>,
    worker_ready: bool,
) -> bool {
    let budget = budget(kind);
    let min_phys = if worker_ready {
        budget.min_keep_phys
    } else {
        budget.min_launch_phys
    };
    let min_commit = if worker_ready {
        budget.min_keep_commit
    } else {
        budget.min_launch_commit
    };
    host.is_some_and(|mem| {
        mem.total_phys >= budget.min_total_phys
            && mem.avail_phys >= min_phys
            && mem.avail_commit >= min_commit
    })
}

pub fn voice_coexist_launch_ok(
    kind: VoiceCoexistKind,
    snapshot: InferenceMemorySnapshot,
    worker_ready: bool,
) -> bool {
    let budget = budget(kind);
    if !voice_coexist_total_ok(kind, snapshot.total_vram) {
        return false;
    }
    if !worker_ready
        && !snapshot
            .free_vram
            .is_some_and(|free| free >= budget.min_free_vram)
    {
        return false;
    }
    voice_coexist_host_ok(kind, snapshot.host, worker_ready)
}

/// Checks whether an already-resident voice worker can stay in VRAM alongside
/// a foreground drawing or LoRA hot-swap request without pushing free VRAM
/// below `drawing_required_free_bytes` (which would force slow Disk offload).
pub fn voice_coexist_keep_ok(
    kind: VoiceCoexistKind,
    snapshot: InferenceMemorySnapshot,
    drawing_required_free_bytes: u64,
) -> bool {
    if !voice_coexist_launch_ok(kind, snapshot, true) {
        return false;
    }
    if drawing_required_free_bytes == 0 {
        return true;
    }
    snapshot
        .free_vram
        .is_some_and(|free| free >= drawing_required_free_bytes)
}
