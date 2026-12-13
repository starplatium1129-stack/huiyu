# CPU visual fixtures

On a machine with Node, Cargo, and Chromium available, run
`npm run verify:fixture` to type-check, run contracts, build the web app and
runtime, and visit eight routes in each of the five appearance states.
Set `HUIYU_CHROMIUM` if the executable is not named `chromium` (or
`chrome.exe` on Windows). The path accepts spaces.

Standalone smoke visits up to four pages at once, each in its own temporary
Chromium profile. The number of profiles is bounded by available CPUs and memory.
Baseline comparisons, baseline updates and `--performance` always run serially
in a single shared profile, preserving the original route order and warm cache.

The runtime is launched with `--fixture-mode`. It binds only to loopback,
creates a fresh temporary SQLite catalog, and never opens the regular workspace,
connects to a model, or starts any other service. The small MP4 is a locally
generated flat-color clip, not a packaged output from an inference engine.
The suite also exercises SQLite catalog reads and the mock inference endpoints.

For an already-built tree:

- `npm run visual:smoke -- --output runtime/visual-current`
- `npm run visual:smoke -- --output runtime/visual-current --baseline runtime/visual-reference --update-baseline`
- `npm run visual:smoke -- --output runtime/visual-current --baseline runtime/visual-reference`

Regenerate baselines only after visually reviewing intentional changes. Use the
same Chromium version, operating system and fonts for pixel-identical comparison.
Screenshots represent settled pages with the welcome overlay dismissed and reduced motion enabled.
The baseline directory is separate from screenshot output. Only a full clean
run can update the baseline. On a dedicated isolated test container that cannot
support Chromium sandboxing, opt in with `HUIYU_CHROMIUM_NO_SANDBOX=1`.
