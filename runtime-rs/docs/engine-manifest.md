# Engine manifest

`tools/cli-anything-huiyu/engine-manifest.json` owns engine identifiers, route
aliases, shared sampling bounds and video canvas/duration policy. It ships with
the CLI, and the Vue controls and Rust runtime read the same file. A hardware
recommendation is not a minimum; null means there is no confirmed generic
threshold for that engine. Installed runtime and per-model capability status
remain authoritative.

An engine is not a model variant. `modelSources` links to the existing image,
video and adapter catalogs; those entries own the per-model defaults,
size lists, modes and weight requirements. Adapter requirements may be
components, block collections, a layout or a managed file list. Do not copy
this model data into the engine root or substitute engine IDs into old recipes.
The model-specific prompt and adapter code still owns prompt assembly, conditional
validation (for example Qwen negative prompting), and runtime availability.

When extending a route, update the manifest and Rust's typed engine ID set.
Keep the original aliases and required fields in the CLI and MCP interfaces.
Run `npm run typecheck` and `npm test` at the root, plus `cargo test` in `runtime-rs`.
