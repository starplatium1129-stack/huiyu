# Native GPU scheduling

Native drawing, image and video jobs share one execution slot. The queue reads
the priority from the persisted task after dependencies clear. Direct jobs and
explicit retries default to foreground. Background image batches, storyboard
renders and batch video shots use interactive priority. Older records with no
priority retain the foreground default. A paused queue accepts work without
dispatching it. Only a selected ticket can take over or cancel a warm-up.

Within the best available priority, prefer the previous model for up to three
consecutive dispatches when another model is waiting. On cold start, prefer a
keyframe within that priority. Once the oldest ticket has been bypassed by
four later tickets, it goes next regardless of priority or model. These limits
count dispatches, including selected jobs cancelled before acquiring the slot.
They do not interrupt active inference. The order preview uses the same
selection function on a snapshot. New arrivals and cancellations can change it.

The local GPU queue endpoint reports the next model, priority and oldest wait.
Times are monotonic milliseconds since enqueue or slot acquisition. Queue wait
includes a pause and GPU handoff. The separate `slotWaitMs` clock starts
when a ticket is selected and clears on permit acquisition or cancellation.
It excludes time in the paused queue. A one-minute warning in the control
panel is diagnostic only and never forces release of a live worker. Execution includes worker cleanup and result
publication. The most recent wait and most recent completed run can refer to
different tasks. Counters and timings reset on process restart.

Batch and dependency waiters subscribe before reading the ledger. A settlement
signal triggers a fresh read. A two-second fallback covers missed notifications.
The cooperative queue below is separate from native GPU ownership.

## Opt-in residency and cooperative scheduling

Existing inference calls keep their admission and driver ownership. The policy
contains no CUDA, ONNX, DirectML, device probing or model loading code.

- Opt-in callers can run a persisted record through a shared `TaskStrategy`.
  Its ledger metadata reads `schedulerPriority`: `foreground`, `interactive`,
  or `speculative`. Missing and unknown values mean foreground. Queue order is
  FIFO within each priority. While interactive work waits, at most four
  foreground admissions precede the next interactive admission. Speculative
  work only starts when both user queues are empty.
- Foreground demand cancels the number of speculative slots it needs. Async
  policy work checks its token at a step boundary; if it does not finish within
  the grace period the future is dropped before the slot is released. This
  is not a way to terminate detached jobs or drivers with non-interruptible work.
- Residency uses one backend owner. Callers reserve the peak byte footprint
  before loading, retain a lease for the duration of use, and drop it on all
  terminal paths. Unpinned models are demoted or evicted in LRU order. Host RAM
  is disabled below 32 GiB by default; above that threshold the explicit
  budget is bounded and leaves at least 8 GiB of headroom.
- A cancelled promotion restores the target's previously occupied host slot.
  Completed evictions of other models are not undone. A failure never hides
  observed occupancy from a later admission. Backends must make an error
  leave the previous physical placement intact, and they must not re-enter
  the policy while holding a transition.

CPU checks: run `cargo test` in `runtime-rs` and
`cargo test -p huiyu-core scheduling` for the cooperative queue and mock model
residency tests.
