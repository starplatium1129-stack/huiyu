# Runtime optimization verification

- Local line imports use a WebGL2 grayscale/inversion shader if a hardware
  context is available. Missing contexts, known software renderers and
  context loss use the existing CPU calculation. Native manga inference
  and its settings are unchanged.
- The catalog caches validated, versioned rkyv projections beside its data
  store. Archived payloads are served without a JSON parse or second copy
  from the checked buffer. Missing, stale, unsupported or corrupt snapshots
  are regenerated through SQLite. The character/category/rating product
  uses grouped sparse posting lists with a bounded memory budget.
- Long lorebooks use cached literal automatons; the original whole-word,
  Unicode folding and regex rules, entry order and recursive budget remain.
  Small and oversized books retain the original scan path.
- BLAKE3 is used for disposable projection integrity and internal catalog
  snapshot fingerprinting. Existing signed receipts, published media,
  backup manifests, asset digests and SHA-256 verification remain unchanged.
  Independent backup media checks run in a fixed-size parallel window.
- The native Python worker supports an opt-in private Linux RGB(A) shared
  slot: set `HUIYU_EXPERIMENTAL_SHARED_FRAMES=1`. It does not require CUDA.
  Output remains PNG and is encoded through a checked in-process CPU
  operator; direct ORT providers can implement the same frame boundary.
  Unsupported environments or unusable frames keep the PNG pipe/file paths.
  This removes the interprocess image copy after the shared map is written,
  not the original PIL-to-buffer write or the final PNG encode.
- The optimized mimalloc profile can be checked with
  `cargo check --features fast-allocator`. The default allocator and the
  existing release fat LTO / desktop-local no-LTO profiles are unchanged;
  this CPU environment does not establish an end-to-end allocator win.

## Reproduce locally

Run `npm run typecheck`, `npm test`, and, in `runtime-rs`, `cargo test --workspace`.
The isolated timing probes are `cargo test -p huiyu-chat lorebook_microbenchmark -- --ignored --nocapture`
and `cargo test -p huiyu-catalog snapshot_microbenchmark -- --ignored --nocapture`.
These are measurements, not CI timing assertions.

Chromium on SwiftShader produced zero pixel-byte differences in the two
line-polarity fixtures. For a 2048 × 2048 synthetic image (five runs, PNG
encode included), CPU median was 103.8 ms and software WebGL2 was 193.9 ms.
Software rendering is therefore avoided by default. No physical GPU speed
claim is made from this run.

Isolated Release CPU fixtures (not full workflow throughput):

| Probe | Baseline | Optimized |
| --- | ---: | ---: |
| Lorebook, 10 KiB / 204 entries, 400 scans | 63.87 ms | 60.96 ms |
| 30 synthetic 1.32 MB projections | JSON parse 424.59 ms | validated archive read 27.07 ms |
| 12 × 64 MiB BLAKE3 | serial 167.21 ms | four-worker Rayon 62.48 ms |

The projection test compares a JSON parse with a checked archive read on
identical bytes, not a benchmark against the complete SQLite page query.

## Native dispatch timeline (opt-in)

Start a fresh gateway with `HUIYU_NATIVE_TIMELINE=1` and capture its stderr.
For example, in PowerShell set `$env:HUIYU_NATIVE_TIMELINE = '1'` before
launching the gateway you normally use, then filter its log with
`Select-String -SimpleMatch 'HUIYU_NATIVE_TIMELINE/1 '`. Unset the variable
and restart to turn it off. No worker flag, GPU synchronization, public
response fields, database writes or user content are added. Only the
timeline rows are intended for sharing; do not export the full log or job
metadata, which can contain prompts.

Each row carries a process ID, host-monotonic microseconds since this
process first enabled the recorder, the opaque gateway job ID, a phase and
a cumulative dropped-row count. Match a durable task using its existing
`gatewayJobId`. Compare timestamps only within one gateway run; correlate
desktop or browser timings from one observer, not by subtracting
unrelated clocks. Sort points by `us`, not log delivery order. The bounded
writer never waits for stderr in the producer; discard a run if `lost` is
nonzero or an expected end marker is missing. An interrupted or abruptly
terminated session can have an incomplete tail.

| Host intervals | Interpretation |
| --- | --- |
| `Created → Enqueued → Selected → SlotAcquired` | Job created after preparation/dependencies, then actually queued; priority/pause wait; selected warm-up handoff plus semaphore wait. Not time from clicking Submit. `AcquireFailed` never implies ownership. |
| `SlotAcquired → WorkerOk/WorkerFailed → SettleEnd → SlotReleased` | Worker run (may include preparation, multiple passes, CPU encoding, validation or file publication), immediate settlement, then final cleanup. The full interval is an exclusive scheduler permit, not measured GPU utilization. `SlotBlocked` means the permit was deliberately **not** returned; never count it as a release. `TicketRetired` follows removal from the scheduler, not necessarily durable collection. |
| `StepOne`, `WorkerPassComplete`, `EncodeBegin → Encoded` | Windows native worker: observed step-number-1 update if provided, completion message for one pass (may repeat), then actual CPU PNG encoder entry/return on the final encoded path. Pass completion is **not** a device-wide synchronization, a safe buffer-reuse signal, or necessarily the final GPU operation of a multi-pass job. |
| `GenerationFileBegin → GenerationFileReady` | Publishing an already validated temporary result into the generation directory, including recovery marker handling where applicable. This is not collection into the workspace. |
| `InlineCollectBegin → InlineCollectOk/InlineCollectUnconfirmed` | Buffered bytes handed to the workspace collector under the existing publication claim. `Ok` is a local hook acknowledgement, not UI visibility. Timeout/error is **not** proof that a write did not occur. |
| `RecoveryFileBegin → RecoveryFileReady`, `ArchiveBegin → ArchiveOk/ArchiveFailed` | Buffered fallback materialized to a local file; separately, remote-job archiving when configured. An inline success does not require a generation-file write. |
| `DeferredCollectBegin → DeferredCollectOk/DeferredCollectFailed` | First background collection, later retry or query reconciliation. It can finish before **or after** the slot returns. Legacy/receipt-only routes can acknowledge this hook without writing any media. Verify an actual workspace result and durable receipt before counting persistence, even with an OK marker. |

The existing queue endpoint `GET /api/generation/gpu-queue` reports global
snapshots, not historical per-job spans. `lastWaitMs` already covers
enqueue through slot acquisition; selected `slotWaitMs` includes warm-up
alignment. `lastRunMs` covers acquisition through ticket retirement.
`sdCppLoads` counts sd.cpp process starts for that engine (including
prewarm), not guaranteed completed model loads per task.

In job metadata, `postStepTiming.prepareMs` starts **inside** the sd.cpp
attempt, not at enqueue. `firstStepMs` starts immediately before writing a
pass to the pipe and is contained in the pass timeline. `samplingMs` runs
from that start to the first decoding notice, or to pass completion if
there is no notice; in the latter case `vaeDecodeMs` is 0, not proof that
no decoding occurred. Both are host observations. `verifyLeasesMs` is
post-pass; `postprocessMs`, `finalPreviewMs` and `pngEncodeMs` describe
final processing, gateway preview preparation/notification (not an actual
screen paint) and encoding. Multi-pass or retried jobs can overwrite the
per-pass summary: use the individual trace points rather than summing
snapshot fields. `modelReused` and conditioning-cache hits describe the
lookup decisions, not a measured GPU speedup.

On the target machine, freeze driver, runner/model digests, LoRA order
and weights, sampler, precision, dimensions, prompt/negative and seed
sequence. Run baseline and candidate in alternating order; separate
first-process, resident-hit and miss cases, and compare the same paths
(two resolutions, single versus hires, with and without collection).
Use three rounds of ten per configuration before drawing throughput
conclusions; use at least 100 successful samples before comparing P95.
Report successful, cancelled, failed and unconfirmed counts separately;
pair output pixels/recipe/receipt with each task. Verify blocked/queued
cancellations never advance to a worker pass. Time submit-to-visible
image and the final list paint at the client. Do not count a generation
file, `SettleEnd`, or a preview notification as that observation. Use a
trace-disabled pass for headline performance numbers.

## Workspace media publication

When a workspace opens, the media writer allows up to two independent
result copies/verifications by default (one on a single-core host).
`HUIYU_MEDIA_STAGING_WORKERS=1` restores single-admission mode; set 2 or
4 to compare on a particular disk and CPU. Other values fall back to 1.
Overlapping writes to the same operation or object wait and independently
replay their own authorization and receipts. Final SQLite commits preserve
admission order. Chunk uploads, disk conversions, restores and migration
verification still have exclusive admission. There is no SQLite batching.

For an end-to-end comparison, use fresh workspaces for each setting, the
same small/large PNGs and duplicate-content aliases, and time preparation
through the final receipt separately from the commit-only phase. Keep the
last thumbnail outside the receipt timer. Count surviving objects, aliases,
references and receipts, and compare their digests after replaying the same
operation IDs; restarting the process alone does not evict filesystem caches.
