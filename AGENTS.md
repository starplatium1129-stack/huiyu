# AI-CG-Studio

Verify changes with `npm run wf -- check` (or `npm run wf -- check --all`) and `npm run build`.

## Testing Policy
- **Do NOT add new unit tests or contract test files by default.** Do not write mock-heavy config, UI, or helper tests to pad coverage.
- Only add minimal tests when the user explicitly requests them, or when touching security boundaries (path traversal, hash/signature verification) or SHM/FFI memory bounds.
- Rely on typechecking, linting, Rust compilation (`npm run wf -- check`), and real desktop runtime verification for routine feature work. When refactoring breaks low-value legacy mock tests, prefer trimming or removing them rather than spending time maintaining mocks.
