<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/logo.svg"><img src="assets/logo-light.svg" width="198" alt="HUIYU"></picture></p>

<h1 align="center">Bring your favorite characters into your story.</h1>

<p align="center">A local AI character studio for drawing, short videos, inspiration albums, artwork collections and desktop companionship.</p>

<p align="center"><a href="https://github.com/starplatium1129-stack/huiyu/releases/latest">Download for Windows</a> · <a href="docs/INDEX.md#发行说明">Documentation and release notes</a> · <a href="README_zh.md">中文说明</a></p>

Start with a character and a scene. Choose an outfit, camera and lighting, turn the moment into a CG or short video, and keep finished pieces alongside their generation recipes in your own collection.

## <img src="docs/images/icons/gallery.svg" width="24" height="24" alt=""> Dual Themes: Liquid Glass & Terraria Pixel

HUIYU ships with two full visual themes (each supporting both light and dark modes), switchable on the fly:

- **Terraria Pixel Adventure**: Pairs **Daylight Parchment** and **Campfire Night** palettes with a **1440px+ persistent wooden left sidebar** and **12 hand-crafted pixel illustrations** across every module—using zero `backdrop-filter` for locked full-frame responsiveness even on integrated GPUs.
- **Liquid Glass (Default)**: Translucent glass surfaces and soft ambient light for an atmospheric gallery and desktop companion.

<table>
  <tr>
    <td width="50%"><strong>Daylight Parchment (Pixel Light)</strong><br>Warm parchment cards, wooden navigation rail and hand-crafted pixel illustrations.<br><a href="docs/images/software-preview/theme-pixel-day.jpg"><img src="docs/images/software-preview/theme-pixel-day.jpg" alt="HUIYU home screen in Terraria Pixel Daylight Parchment theme" width="100%"></a></td>
    <td width="50%"><strong>Campfire Night (Pixel Dark)</strong><br>Deep nocturnal timber frames with warm amber accents for late-night creation.<br><a href="docs/images/software-preview/theme-pixel-night.jpg"><img src="docs/images/software-preview/theme-pixel-night.jpg" alt="HUIYU home screen in Terraria Pixel Campfire Night theme" width="100%"></a></td>
  </tr>
</table>

## <img src="docs/images/icons/image.svg" width="24" height="24" alt=""> Drawing Studio & Video Workbench

Pick characters, outfits and scenes on the left, focus on the canvas in the center, and tune generation settings on the right. Scene mode shapes ideas quickly, while expert mode exposes base checkpoints, artist styles, prompt compilation and masked outfit edits.

[![Drawing studio in Terraria Pixel Campfire Night theme with character, outfit, scene and generation settings](docs/images/software-preview/drawing-studio.jpg)](docs/images/software-preview/drawing-studio.jpg)

### Story Video Studio

Create **text-to-video**, **image-to-video**, **first/last-frame transitions** and **multi-shot storyboards** with unified aspect ratios, persistent character reference drafts, automatic shot chaining, an integrated film monitor and direct streaming MP4 export with SHA-256 verification.

[![Story Video Studio in Terraria Pixel theme showing storyboard controls, aspect ratios and the film monitor](docs/images/software-preview/video-studio.jpg)](docs/images/software-preview/video-studio.jpg)

## <img src="docs/images/icons/character.svg" width="24" height="24" alt=""> Characters, Inspiration & Artwork Gallery

Move seamlessly from browsing series bookshelves and scene inspiration to organizing finished works and inspecting full-resolution details:

<table>
  <tr>
    <td width="50%"><strong>Series bookshelf</strong><br>Browse the character library grouped by game or series.<br><a href="docs/images/software-preview/character-library.jpg"><img src="docs/images/software-preview/character-library.jpg" alt="Character library bookshelf in Terraria Pixel theme grouped by series" width="100%"></a></td>
    <td width="50%"><strong>Character profile</strong><br>Read character stories, view portraits and start drawing directly.<br><a href="docs/images/software-preview/character-profile.jpg"><img src="docs/images/software-preview/character-profile.jpg" alt="Ayachi Nene character profile in Terraria Pixel theme with portrait and biography" width="100%"></a></td>
  </tr>
  <tr>
    <td width="50%"><strong>Character inspiration</strong><br>Filter character scenes by theme or rating and start any moment in one click.<br><a href="docs/images/software-preview/character-inspiration.jpg"><img src="docs/images/software-preview/character-inspiration.jpg" alt="Character inspiration scene cards in Terraria Pixel theme with quick drawing launch" width="100%"></a></td>
    <td width="50%"><strong>Reference album</strong><br>Explore samples by character, theme or series (protected ratings blurred by default).<br><a href="docs/images/software-preview/reference-album.jpg"><img src="docs/images/software-preview/reference-album.jpg" alt="Reference album in Terraria Pixel theme with sample images grouped into series" width="100%"></a></td>
  </tr>
  <tr>
    <td width="50%"><strong>My artwork</strong><br>Organize creations by character or album with search, filters and favorites.<br><a href="docs/images/software-preview/my-works.jpg"><img src="docs/images/software-preview/my-works.jpg" alt="Artwork collection with a masonry image grid, search and filters" width="100%"></a></td>
    <td width="50%"><strong>3D artwork viewer</strong><br>Flip through your gallery in 3D, zoom into pixels and reuse saved recipes.<br><a href="docs/images/software-preview/artwork-viewer.jpg"><img src="docs/images/software-preview/artwork-viewer.jpg" alt="Artwork viewer with a three-dimensional carousel, zoom controls and image details" width="100%"></a></td>
  </tr>
</table>

## <img src="docs/images/icons/chat.svg" width="24" height="24" alt=""> Character Room & Desktop Companion

A dedicated character room pairs a full tavern workbench (character card CRUD, SillyTavern V2 JSON/PNG import & export, upgraded lorebooks, multi-user personas, rolling story summary) with bidirectional affection & status sync, emotion sprite switching, per-message scene illustrations, room backgrounds, Live2D and built-in desktop voice/translation scripts. Connect compatible APIs, existing Ollama, managed local llama.cpp (GGUF), or [remote Muse & QQ/WeChat channels](docs/guides/remote-and-muse.md). See the [Tavern workbench guide](docs/guides/tavern-workbench.md) for cards and long-running stories.

[![Character room in Terraria Pixel theme with Ayachi Nene's portrait and a text conversation](docs/images/software-preview/character-room.jpg)](docs/images/software-preview/character-room.jpg)

## <img src="docs/images/icons/model.svg" width="24" height="24" alt=""> Creative Tools & Engines

| Area | Current support |
| --- | --- |
| Drawing engines | Anima, Krea 2, Qwen 2.1 and MOSS (engine-specific prompt compilation, remote HUIYU linking and friend guest play) |
| Anima checkpoints | MiaoMiao Harem 1.6 by default; supports Base 1.0, Aesthetic 1.1, Yume 1.0, MiaoMiao 1.2 and 2.9B |
| Character LoRAs | Author-trained Ayachi Nene & Shiki Natsume Anima v21, plus the Endfield character collection |
| Video studio | Wan 2.2 (5B/14B), MiniMax H3, HunyuanVideo 1.5, LTX-2.3/2.5, Kandinsky 6, Wan-Animate-2 and LongCat |
| Utilities & post | Local PixAI interrogation (with stage timing telemetry), MangaScreen halftones/lineart extraction and Remacri / UltraSharp upscaling |

> New SD / WAI generation is retired; historical artwork and task lookup remain intact. See the [model & environment guide](docs/guides/setup-and-models.md) and [independent inference guide](docs/guides/independent-inference.md) for weights and hardware requirements.

## <img src="docs/images/icons/gallery.svg" width="24" height="24" alt=""> Control Panel & Getting Started

The control panel brings guided setup, native runtime checks, resumable model downloads and optional modules (chat, voice, image interrogation and offline resources) together in one view:

[![Control panel overview in Terraria Pixel theme showing guided drawing setup and modular capability cards](docs/images/software-preview/control-panel.jpg)](docs/images/software-preview/control-panel.jpg)

1. **Install**: Use the **full installer** for initial setup or repair, or the upgrade package for existing installations ([Windows releases](https://github.com/starplatium1129-stack/huiyu/releases/latest)).
2. **Add resources**: The standard installer includes character thumbnails. At first launch, download HD portraits (`portraits`) and scene samples (`showcase`), choose portraits only, or continue with thumbnails. Both packs are available later under Control Room → Resources & Assets. For an offline machine, [import the resource ZIP](docs/guides/offline-resources.md).
3. **Prepare environment**: Open the control panel, set your data and AI directories, download/verify models (with automatic recovery across restarts) or link another HUIYU / ComfyUI host.
4. **Start creating**: Pick a character and scene in the drawing studio or inspiration library and save finished work to My artwork.

> **Packaged installations require neither Node.js nor Rust.** Browsing collections and offline resources works offline; model weights are not bundled in the program installer. *Click any screenshot to view full size.*

### Let an AI Agent Install & Configure HUIYU for You

Prefer not to check VRAM, pick model packs or configure MCP by hand? Send this prompt to **Antigravity, Claude Code, Codex CLI or Cursor**:

> Please read `https://raw.githubusercontent.com/starplatium1129-stack/huiyu/main/AGENT_INSTALL.md` and guide me step-by-step to inspect my GPU/disk, install HUIYU, download recommended models via local `cli-anything-huiyu setup`, and connect its native MCP server.

See [AGENT_INSTALL.md](AGENT_INSTALL.md) for the full agent runbook and safety checkpoints.

## <img src="docs/images/icons/manager.svg" width="24" height="24" alt=""> Run from Source & Architecture

Source builds on Windows require Node.js ≥22.18, npm and the Rust MSVC toolchain:

```powershell
git clone https://github.com/starplatium1129-stack/huiyu.git
cd huiyu
npm ci
npm run build
npm run start:run
```

| Directory | Responsibility |
| --- | --- |
| `src/` | Vue studio, prompt compilation and platform adapters (web mode uses IndexedDB) |
| `desktop-tauri/` | Tauri 2 desktop host, tray, native Live2D and modern installer |
| `runtime-rs/` | Rust gateway, durable task runtime, SQLite workspace and model/channel bridges |
| `types/`, `tools/`, `scripts/` | Shared contracts, Python inference workers, build and maintenance tools |

The runtime's `content/catalog.sqlite` serves as the working authority for characters, outfits, scenes and blueprints, while `data/catalog/` stores explicitly exported snapshots. See [startup & troubleshooting](STARTUP.md) and run `npm run wf -- --help` for maintenance workflows.

Muse and local agents can use the same CLI to search the catalog, submit drawings, render videos, synthesize voice and save original outputs, handing off work by batch key.

## Project & Licensing

HUIYU is a personal, non-commercial hobby project occasionally shared with friends. Original HUIYU code remains under the [MIT license](LICENSE). The Rust runtime links [RustXNG](https://github.com/sahenjp/RustXNG/tree/08338038491d57adcfa4990ddf3d8925af292f4e), making the combined runtime subject to [AGPL-3.0-or-later](assets/licenses/rustxng-AGPL-3.0.txt) (releases must provide corresponding source and retain its [notice](assets/licenses/rustxng-NOTICE.txt)). Models, characters, Live2D assets and images retain their respective licenses; this project is not affiliated with any original anime or game rights holders.

[Documentation](docs/INDEX.md) · [Report an issue](https://github.com/starplatium1129-stack/huiyu/issues)
