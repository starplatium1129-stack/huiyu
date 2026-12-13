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
