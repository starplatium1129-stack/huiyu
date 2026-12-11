# Opt-in residency and scheduling policy

Existing inference calls keep their admission and driver ownership. The policy
contains no CUDA, ONNX, DirectML, device probing or model loading code.

- Opt-in callers can run a persisted record through a shared `TaskStrategy`.
  Its ledger metadata reads `schedulerPriority`: `foreground`, `interactive`,
  or `speculative`. Missing and unknown values mean foreground. Queue order is
  FIFO within each priority.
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
