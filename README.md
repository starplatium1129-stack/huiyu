<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo.svg">
    <img src="assets/logo-light.svg" width="196" alt="HUIYU · 绘遇">
  </picture>
</p>

<h1 align="center">Bring your favorite characters into your story.</h1>

<p align="center">
  <strong>HUIYU</strong> is a zero-Python native AI character studio for Windows.<br>
  Cast from a character archive, illustrate a line of dialogue, or turn a still into a short film — all locally.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Windows-10%20%2F%2011%20x64-1b1f2a?style=flat-square" alt="Windows 10/11 x64">
  <img src="https://img.shields.io/badge/Stack-Tauri%202%20%C2%B7%20Rust%20%C2%B7%20Vue%203-262230?style=flat-square" alt="Tauri 2 · Rust · Vue 3">
  <img src="https://img.shields.io/badge/Runtime-Zero--Python%20Native-3a2835?style=flat-square&color=c46d86" alt="Zero-Python Native">
  <img src="https://img.shields.io/badge/Languages-%E4%B8%AD%E6%96%87%20%C2%B7%20EN%20%C2%B7%20%E6%97%A5%E6%9C%AC%E8%AA%9E-1f2a38?style=flat-square" alt="Trilingual UI: Chinese, English, Japanese">
  <img src="https://img.shields.io/badge/License-MIT%20%2F%20AGPL--3.0-1b1f2a?style=flat-square" alt="License MIT / AGPL-3.0">
</p>

<p align="center">
  <strong><a href="https://github.com/starplatium1129-stack/huiyu/releases/latest">Download for Windows</a></strong> &nbsp;·&nbsp;
  <a href="#three-themes-one-click">Themes</a> &nbsp;·&nbsp;
  <a href="#studio-tour">Studio Tour</a> &nbsp;·&nbsp;
  <a href="#quick-start">Quick Start</a> &nbsp;·&nbsp;
  <a href="#models-and-hardware">Models &amp; Hardware</a> &nbsp;·&nbsp;
  <a href="docs/INDEX.md">Docs</a> &nbsp;·&nbsp;
  <a href="README_zh.md">中文说明</a> &nbsp;·&nbsp;
  <a href="README_ja.md">日本語</a>
</p>

<br>

<p align="center">
  <a href="docs/images/software-preview/drawing-studio.jpg">
    <img src="docs/images/software-preview/drawing-studio.jpg" alt="HUIYU Drawing Studio — Character picker, scene reference canvas, and native Anima controls" width="100%">
  </a>
</p>

---

## Why HUIYU?

General-purpose image generators start from raw prompts or node graphs. Character chat apps start from cards and dialogue. **HUIYU unites both into one cohesive desktop atelier** — fully localized in **Chinese, English, and Japanese** across the studio, native tray/windows, and installer — so the same cast flows naturally across illustrations, Live2D conversations, and storyboard short films.

<table>
  <tr>
    <td width="33.3%" valign="top">
      <strong>Start with a Character</strong><br>
      <sub>Pick a lead, outfit, and scene card. HUIYU compiles tailored prompts for your chosen engine while keeping checkpoints, styles, and sampling fully tunable.</sub>
    </td>
    <td width="33.3%" valign="top">
      <strong>Borrow Only the Camera</strong><br>
      <sub>Love an older composition with a new lead? Use <strong>Choose what to reuse → Camera &amp; composition</strong> — your current character and model stay untouched.</sub>
    </td>
    <td width="33.3%" valign="top">
      <strong>Illustrate Any Dialogue</strong><br>
      <sub>Turn any reply in the character room into a scene, complete with Live2D presence, expressive Japanese voice, and mood-reactive portraits.</sub>
    </td>
  </tr>
</table>

---

## Three Themes, One Click

Switch visual moods anytime — from refined **Liquid Glass** with WebGL2 refraction and 120Hz spring motion, to bold halftone **Indie Manga**, to zero-blur hand-painted **Terraria Pixel Adventure** crafted for smooth 60 FPS even on integrated GPUs.

<table>
  <tr>
    <td width="50%" align="center">
      <a href="docs/images/software-preview/home.jpg">
        <picture>
          <source media="(prefers-color-scheme: light)" srcset="docs/images/software-preview/theme-atelier-light.jpg">
          <img src="docs/images/software-preview/home.jpg" alt="Atelier Liquid Glass home screen" width="100%">
        </picture>
      </a>
      <br><strong>Atelier · Liquid Glass</strong> &nbsp;<sub>Soft ambient light &amp; translucent glass</sub>
    </td>
    <td width="50%" align="center">
      <a href="docs/images/software-preview/theme-manga-dark.jpg">
        <picture>
          <source media="(prefers-color-scheme: light)" srcset="docs/images/software-preview/theme-manga-light.jpg">
          <img src="docs/images/software-preview/theme-manga-dark.jpg" alt="Indie Manga home screen" width="100%">
        </picture>
      </a>
      <br><strong>Manga · Indie Comic</strong> &nbsp;<sub>Editorial panels &amp; crisp halftone ink</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <a href="docs/images/software-preview/theme-pixel-day.jpg">
        <img src="docs/images/software-preview/theme-pixel-day.jpg" alt="Terraria Pixel theme in Daylight Parchment mode" width="100%">
      </a>
      <br><strong>Pixel Adventure · Daylight Parchment</strong> &nbsp;<sub>Zero-blur pixel camp (Light)</sub>
    </td>
    <td width="50%" align="center">
      <a href="docs/images/software-preview/theme-pixel-night.jpg">
        <img src="docs/images/software-preview/theme-pixel-night.jpg" alt="Terraria Pixel theme in Campfire Night mode" width="100%">
      </a>
      <br><strong>Pixel Adventure · Campfire Night</strong> &nbsp;<sub>Zero-blur pixel camp (Dark)</sub>
    </td>
  </tr>
</table>

---

## Studio Tour

> Imagine a rainy-night reunion: **“The last train pulled away. Someone was waiting at the end of the platform under an umbrella.”**  
> Start from the illustration — or from what the character says next. Click any preview to inspect full size.

### <img src="docs/images/icons/character.svg" width="20" alt=""> &nbsp;01 · Cast the Scene

Browse **319+ characters** across series bookshelves, open a profile for portraits and backstory, and pick from **3,880 candid, outfit-agnostic scene blueprints** (balanced across landscape &amp; portrait framing with MOSS spatial prop anchors). Scene mode recommends balanced framing and parameters; Expert mode unlocks artist styles, custom Anima checkpoints &amp; LoRAs (with automatic architecture detection), prompt editing, and masked outfit swaps.

<table>
  <tr>
    <td width="50%" align="center">
      <a href="docs/images/software-preview/character-profile.jpg"><img src="docs/images/software-preview/character-profile.jpg" alt="Character profile with portrait, biography and drawing shortcut" width="100%"></a>
      <br><strong>Character Profile</strong> &nbsp;<sub>Portraits, lore &amp; one-click cast</sub>
    </td>
    <td width="50%" align="center">
      <a href="docs/images/software-preview/character-inspiration.jpg"><img src="docs/images/software-preview/character-inspiration.jpg" alt="Scene cards filtered by character and theme" width="100%"></a>
      <br><strong>Scene Inspiration</strong> &nbsp;<sub>Curated framing &amp; mood cards</sub>
    </td>
  </tr>
</table>

More views: [Series Bookshelf](docs/images/software-preview/character-library.jpg) · [Reference Lookbook](docs/images/software-preview/reference-album.jpg)

### <img src="docs/images/icons/chat.svg" width="20" alt=""> &nbsp;02 · From a Line of Dialogue to a Short Film

**“I knew you'd take this train.”** Illustrate the reply right inside the Live2D character room, then send the saved frame straight into the storyboard workbench. Keep a consistent aspect ratio, chain each shot's tail frame into the next, and export MP4 locally.

<table>
  <tr>
    <td width="50%" align="center">
      <a href="docs/images/software-preview/character-room.jpg"><img src="docs/images/software-preview/character-room.jpg" alt="Live2D character room beside a conversation" width="100%"></a>
      <br><strong>Character Room</strong> &nbsp;<sub>Live2D, expressive voice &amp; scene illustration</sub>
    </td>
    <td width="50%" align="center">
      <a href="docs/images/software-preview/video-studio.jpg"><img src="docs/images/software-preview/video-studio.jpg" alt="Video studio storyboard controls and monitor" width="100%"></a>
      <br><strong>Video Studio</strong> &nbsp;<sub>Native MiniMax H3 / Wan storyboards</sub>
    </td>
  </tr>
</table>

For longer interactive fiction, the [Tavern Workbench](docs/guides/tavern-workbench.md) supports Tavern V2 cards (JSON / PNG), lorebooks, persona switching, and rolling summaries. The desktop companion also adds a frameless Live2D pet with stealth-aware native screen watching.

### <img src="docs/images/icons/gallery.svg" width="20" alt=""> &nbsp;03 · Keep Every Recipe for Tomorrow

Organize creations by character or album, export selections in one click via **batch ZIP download**, and inspect originals in the 3D coverflow viewer. Want to revisit the same station at dawn? Load the saved recipe, adjust the lighting, and compare changes with **Recipe Check** — loading a recipe never triggers an accidental render.

<table>
  <tr>
    <td width="50%" align="center">
      <a href="docs/images/software-preview/my-works.jpg"><img src="docs/images/software-preview/my-works.jpg" alt="Artwork collection with search and filters" width="100%"></a>
      <br><strong>My Artwork</strong> &nbsp;<sub>Organize &amp; search by character</sub>
    </td>
    <td width="50%" align="center">
      <a href="docs/images/software-preview/artwork-viewer.jpg"><img src="docs/images/software-preview/artwork-viewer.jpg" alt="3D artwork viewer with saved recipe details" width="100%"></a>
      <br><strong>3D Artwork Viewer</strong> &nbsp;<sub>Inspect details &amp; reuse recipes</sub>
    </td>
  </tr>
</table>

---

## Quick Start

**No Node.js, Rust, or Python required for the desktop app.** The compact **~41 MiB** Windows installer supports **Chinese, English, and Japanese** out of the box and bundles native engines plus character thumbnails; model weights and HD packs download on demand in the Control Room. Local artwork and downloaded packs work completely offline.

1. **Install HUIYU** — Grab the `_x64-full-setup.exe` installer from [Windows Releases](https://github.com/starplatium1129-stack/huiyu/releases/latest) (existing `0.1.0+` users can update in-app or use `_x64-upgrade-setup.exe`).
2. **Prepare an Engine** — Follow the [First-Run Guide](docs/guides/minimal-first-run.md) to pick an AI workspace and set up the native Anima Base v1.0 pack — or connect to [another HUIYU PC](docs/guides/independent-inference.md#在另一台绘遇上使用原生绘图) or an existing ComfyUI server.
3. **Draw Your First Scene** — Open **Inspiration**, choose a card, click **Draw this scene**, and generate. Your result and full recipe appear automatically in **My Artwork**.

<details>
<summary><strong>Control Room · Optional assets, HD portraits &amp; offline packs</strong></summary>

<br>

You don't need a character LoRA for your first Anima image. Add HD portraits (`portraits`), scene showcases (`showcase`), or voice packs anytime under **Control Room → Resources &amp; Assets**, or [import an offline ZIP](docs/guides/offline-resources.md). The Control Room verifies runtimes, validates checksums, and resumes interrupted downloads automatically.

[![Control panel with native runtime readiness and optional modules](docs/images/software-preview/control-panel.jpg)](docs/images/software-preview/control-panel.jpg)

</details>

<details>
<summary><strong>Let an AI coding assistant set up HUIYU for you (CLI + MCP)</strong></summary>

<br>

Paste this prompt into Antigravity, Claude Code, Codex CLI, or Cursor:

> Follow `https://raw.githubusercontent.com/starplatium1129-stack/huiyu/main/AGENT_INSTALL.md` to check my GPU and disk space, then recommend an installation directory and model packs for HUIYU. Show me the download size and wait for my approval before installing. Ask separately before configuring MCP.

See [AGENT_INSTALL.md](AGENT_INSTALL.md) for the complete safety checklist and approval steps.

</details>

---

## Models and Hardware

Low on VRAM? Compose characters and scenes on a thin laptop, then offload rendering to another HUIYU desktop on your LAN. Before downloading weights locally, review the [VRAM &amp; Model Guide](docs/guides/setup-and-models.md) and [Independent Inference Guide](docs/guides/independent-inference.md).

| Domain | Supported Engines &amp; Capabilities |
| :--- | :--- |
| **Drawing** | **Anima** (native zero-Python CUDA, custom models &amp; LoRAs, hot-swap pool, unified VRAM reclamation), **Krea 2**, **Qwen-Image 2.1**, **MOSS** |
| **Video &amp; Storyboard** | **MiniMax H3** (native), **Wan 2.2** (5B / 14B), **HunyuanVideo 1.5**, **LTX-2.3 / 2.5**, **Kandinsky 6**, **Wan-Animate-2**, **LongCat** |
| **Chat &amp; Voice** | **llama.cpp (GGUF)**, **Ollama**, OpenAI-compatible APIs · Native **Irodori-TTS** (zero-Python Vulkan expressive JA), **VoxCPM2** (native CUDA), **GPT-SoVITS** |
| **Image Tools** | Local **PixAI** reverse-prompt tagging, **MangaScreen** halftones &amp; line art, **Remacri** / **UltraSharp** upscaling |

<details>
<summary><strong>Anima checkpoints &amp; character LoRA details</strong></summary>

<br>

- **Anima checkpoints:** Base 1.0, Aesthetic 1.1, Yume 1.0, MiaoMiao 1.2, MiaoMiao Harem 1.6, 2.9B, plus custom user-registered checkpoints &amp; LoRAs with automatic weight-header compatibility probing.
- **Character LoRAs:** Author-trained Anima LoRAs for Ayachi Nene, Shiki Natsume, and Si (hosted on `huiyu-assets`), plus third-party Endfield character collection and Arcane / Li Zhiyan (with Civitai model-page links). See the [character & style LoRA guide](docs/guides/setup-and-models.md#角色与风格-lora).
- **Legacy note:** SD and WAI no longer accept new generations; historical tasks and artworks remain viewable.

</details>

---

## Run from Source

Building from source on Windows requires **Node.js ≥ 22.18**, **npm**, and the **Rust MSVC** toolchain:

```powershell
git clone https://github.com/starplatium1129-stack/huiyu.git
cd huiyu
npm ci
npm run build
npm run start:run
```

See [Startup &amp; Troubleshooting](STARTUP.md) for dev modes, or run `npm run wf -- --help` for maintenance workflows.

<details>
<summary><strong>Repository layout &amp; CLI / MCP automation</strong></summary>

<br>

- `src/` — Vue 3 studio, prompt compiler, theme system, and platform adapters (IndexedDB in Web mode).
- `desktop-tauri/` — Tauri 2 desktop host, tray, native Live2D companion, and Windows installer.
- `runtime-rs/` — Rust gateway, persistent job queue, SQLite catalog &amp; workspace, native inference/voice orchestration.
- `types/`, `tools/`, `scripts/` — Shared contracts, native C++/CUDA runners, optional Python adapters, build and maintenance tools.

The runtime reads characters, outfits, scenes, and blueprints from `content/catalog.sqlite`; `data/catalog/` stores explicitly exported snapshots.  
[Muse &amp; Local Agents](docs/guides/remote-and-muse.md) can search the catalog, submit drawings, render videos, and synthesize speech via the zero-dependency native CLI, MCP server, QQ, or WeChat bridges.

</details>

---

## Project &amp; Licensing

HUIYU is a personal, non-commercial hobby project shared with friends, with no affiliation to any anime or game rights holders.

- Original HUIYU source code is licensed under the [MIT License](LICENSE).
- The Rust runtime links [RustXNG](https://github.com/sahenjp/RustXNG/tree/08338038491d57adcfa4990ddf3d8925af292f4e); the combined runtime falls under [AGPL-3.0-or-later](assets/licenses/rustxng-AGPL-3.0.txt). Redistributions must provide corresponding source and retain the [notice](assets/licenses/rustxng-NOTICE.txt).
- Third-party models, characters, Live2D assets, and reference images retain their respective licenses.

<p align="center">
  <a href="docs/INDEX.md">Documentation</a> &nbsp;·&nbsp;
  <a href="docs/releases/v0.2.6.md">v0.2.6 Release Notes</a> &nbsp;·&nbsp;
  <a href="https://github.com/starplatium1129-stack/huiyu/releases">All Releases</a> &nbsp;·&nbsp;
  <a href="https://github.com/starplatium1129-stack/huiyu/issues">Report an Issue</a>
</p>
