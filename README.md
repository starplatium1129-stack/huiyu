<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/logo.svg"><img src="assets/logo-light.svg" width="198" alt="HUIYU"></picture></p>

<h1 align="center">Bring your favorite characters into your story.</h1>

<p align="center">A local AI character studio for drawing, short videos, inspiration albums, artwork collections and desktop companionship.</p>

<p align="center"><a href="https://github.com/starplatium1129-stack/huiyu/releases/latest">Download for Windows</a> · <a href="docs/INDEX.md">Documentation and release notes</a> · <a href="README_zh.md">中文说明</a></p>

## Get started

1. Use the **full installer** for first install or repair, or the upgrade installer for an existing installation. The desktop app requires neither Node.js nor Rust. Download model weights separately.
2. In Control Room, choose an AI workspace and download and verify models, or link another HUIYU or ComfyUI host.
3. Pick a character and scene in the studio or inspiration library. Your gallery keeps finished pieces and their generation recipes.

[Startup and troubleshooting](STARTUP.md) · [Models and hardware](docs/guides/setup-and-models.md) · [Offline assets](docs/guides/offline-resources.md) · [Native inference](docs/guides/independent-inference.md)

## Creative workbench

| Area | Features |
| --- | --- |
| Drawing | Anima, Krea 2, Qwen 2.1 and MOSS; LoRAs, masked outfit edits, image interrogation, manga processing and upscaling. SD / WAI are available for historical tasks only. |
| Video | Text-to-video, image-to-video, first/last-frame transitions and shot chaining; Wan, MiniMax, HunyuanVideo, LTX, Kandinsky, Wan-Animate and LongCat. |
| Gallery | Character profiles, scene inspiration, reference albums, full-size viewing, favorites and recipe reuse. |
| Character room | [Tavern V2 cards and lorebooks](docs/guides/tavern-workbench.md), story summaries, scene illustration, voice and Live2D. Connect compatible APIs, Ollama, llama.cpp, or [Muse / QQ / WeChat](docs/guides/remote-and-muse.md). |
| Themes | Liquid Glass and Terraria Pixel, both with light and dark modes. |

[![Drawing studio in expert mode](docs/images/software-preview/drawing-studio.jpg)](docs/images/software-preview/drawing-studio.jpg)

Previews: [Video](docs/images/software-preview/video-studio.jpg) · [Characters](docs/images/software-preview/character-library.jpg) · [Profiles](docs/images/software-preview/character-profile.jpg) · [Inspiration](docs/images/software-preview/character-inspiration.jpg) · [Reference album](docs/images/software-preview/reference-album.jpg) · [My artwork](docs/images/software-preview/my-works.jpg) · [3D viewer](docs/images/software-preview/artwork-viewer.jpg) · [Character room](docs/images/software-preview/character-room.jpg) · [Control Room](docs/images/software-preview/control-panel.jpg)

## Run from source

On Windows, install Node.js ≥22.18 and the Rust MSVC toolchain. In the cloned repo, run `npm ci`, `npm run build`, then `npm run start:run`. See [STARTUP](STARTUP.md) and `npm run wf -- --help` for development, runtime paths, and maintenance.

| Directory | Responsibility |
| --- | --- |
| `src/` | Vue studio, prompt compiler, browser IndexedDB |
| `desktop-tauri/` | Tauri shell, tray, native Live2D |
| `runtime-rs/` | Rust gateway, durable tasks, SQLite workspace |
| `types/`, `tools/`, `scripts/` | Contracts, inference, build and maintenance |

`content/catalog.sqlite` is the working catalog; `data/catalog/` holds explicit exports.

## Project & Licensing

HUIYU is a personal, non-commercial hobby project occasionally shared with friends. Original HUIYU code remains under the [MIT license](LICENSE). The Rust runtime links [RustXNG](https://github.com/sahenjp/RustXNG/tree/08338038491d57adcfa4990ddf3d8925af292f4e), making the combined runtime subject to [AGPL-3.0-or-later](assets/licenses/rustxng-AGPL-3.0.txt) (releases must provide corresponding source and retain its [notice](assets/licenses/rustxng-NOTICE.txt)). Models, characters, Live2D assets and images retain their respective licenses; this project is not affiliated with any original anime or game rights holders.

[Documentation](docs/INDEX.md) · [Report an issue](https://github.com/starplatium1129-stack/huiyu/issues)
