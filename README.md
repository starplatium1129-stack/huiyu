<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo.svg">
    <img src="assets/logo-light.svg" width="198" alt="HUIYU · 绘遇">
  </picture>
</p>

<h1 align="center">Bring your favorite characters into your story.</h1>

<p align="center">
  HUIYU is a local AI character studio for Windows.<br>
  Draw from a character profile, illustrate a line of dialogue, or turn a still into a short film.
</p>

<p align="center">
  <strong><a href="https://github.com/starplatium1129-stack/huiyu/releases/latest">Download for Windows</a></strong> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#studio-tour">Studio tour</a> ·
  <a href="#models-and-hardware">Models and hardware</a> ·
  <a href="docs/INDEX.md">Docs</a> ·
  <a href="README_zh.md">中文说明</a>
</p>

## What makes HUIYU different?

General-purpose image tools often start with prompts or nodes. Character chat apps start with cards and conversations. HUIYU brings both together so you can keep working with the same cast across illustrations, conversations and short films.

- **Start with a character.** Pick a character, outfit and scene. HUIYU builds the prompt for your chosen engine. You can still tune the checkpoint, style and sampling settings.
- **Borrow just the camera angle.** Like the framing of an older piece but want a different lead? In drawing history, select **Choose what to reuse → Camera and composition**. Your current character and engine stay in place. You can bring over style, lighting and color separately.
- **Illustrate a conversation.** Pick a message in the character room and draw that moment. Link an imported character card to a library entry to reuse its appearance for six portraits that change with the mood of the conversation.

[![Drawing studio with character and scene choices on the left, a central canvas and generation settings on the right](docs/images/software-preview/drawing-studio.jpg)](docs/images/software-preview/drawing-studio.jpg)

## Quick start

**The desktop app needs neither Node.js nor Rust.** The installer includes character thumbnails. Model weights are separate. You can browse local artwork and downloaded assets offline.

1. **Install HUIYU.** For a first install or repair, choose the file ending in `_x64-full-setup.exe` from [Windows releases](https://github.com/starplatium1129-stack/huiyu/releases/latest). Existing installations can use the upgrade package.
2. **Choose where to draw.** For local generation, follow the [first-run guide](docs/guides/minimal-first-run.md) to select an AI workspace and prepare the Anima Base v1.0 image pack. Restart if prompted. You can also connect to [another HUIYU computer](docs/guides/independent-inference.md#在另一台绘遇上使用原生绘图) or an existing ComfyUI server.
3. **Make your first image.** Open a character's inspiration gallery, pick a card and select **Draw this scene**. Check the outfit and camera, then generate. Open **My artwork** to see the result and its saved settings.

<details>
<summary><strong>Which assets and voice packs can wait?</strong></summary>

You don't need a character LoRA for your first Anima image. The first-run wizard checks both the image pack and the GPT-SoVITS Japanese voice pack before marking the full starter setup as ready.

Add HD portraits (`portraits`) and sample scenes (`showcase`) later under **Control Room → Resources & Assets**, or [import an offline ZIP](docs/guides/offline-resources.md). The control panel checks runtimes, verifies models and resumes interrupted downloads.

[![Control panel with drawing setup and optional modules](docs/images/software-preview/control-panel.jpg)](docs/images/software-preview/control-panel.jpg)

</details>

<details>
<summary><strong>Ask an AI assistant to help with installation</strong></summary>

Send this to Antigravity, Claude Code, Codex CLI or Cursor:

> Follow `https://raw.githubusercontent.com/starplatium1129-stack/huiyu/main/AGENT_INSTALL.md` to check my GPU and disk space, then recommend an installation directory and model packs for HUIYU. Show me the download size and wait for my approval before installing. Ask separately before configuring MCP.

See the [agent installation guide](AGENT_INSTALL.md) for the full procedure and approval steps.

</details>

## Studio tour

Imagine a reunion on a rainy night. **“The last train pulled away. Someone was waiting at the end of the platform under an umbrella.”** Start with the image or with what the character says next. Click any screenshot to open it full size.

### <img src="docs/images/icons/character.svg" width="22" alt=""> Cast the scene

Browse the library by series, then open a character profile for portraits and backstory. Pick a scene card and try moving from a wide shot of the platform to a close-up under the umbrella. Scene mode suggests settings. Expert mode lets you adjust artist styles, edit prompts and mask part of an outfit for changes.

<table>
  <tr>
    <td width="50%"><a href="docs/images/software-preview/character-profile.jpg"><img src="docs/images/software-preview/character-profile.jpg" alt="Character profile with portrait, biography and drawing shortcut" width="100%"></a><br><strong>Character profile</strong> · Pick a lead</td>
    <td width="50%"><a href="docs/images/software-preview/character-inspiration.jpg"><img src="docs/images/software-preview/character-inspiration.jpg" alt="Scene cards filtered by character and theme" width="100%"></a><br><strong>Inspiration</strong> · Choose a scene</td>
  </tr>
</table>

More views: [Series bookshelf](docs/images/software-preview/character-library.jpg) · [Reference album](docs/images/software-preview/reference-album.jpg)

### <img src="docs/images/icons/chat.svg" width="22" alt=""> Turn a line of dialogue into a short film

**“I knew you'd take this train.”** Illustrate the reply and use the saved image as a reference. Plan three shots: the train pulls away, the umbrella tilts up, their eyes meet. Set one aspect ratio for the storyboard and use the last frame of each shot to start the next. Preview the sequence and export an MP4 on desktop.

<table>
  <tr>
    <td width="50%"><a href="docs/images/software-preview/character-room.jpg"><img src="docs/images/software-preview/character-room.jpg" alt="Character portrait beside a conversation" width="100%"></a><br><strong>Character room</strong> · Dialogue and illustrations</td>
    <td width="50%"><a href="docs/images/software-preview/video-studio.jpg"><img src="docs/images/software-preview/video-studio.jpg" alt="Storyboard controls, aspect ratios and film monitor" width="100%"></a><br><strong>Video studio</strong> · Shots and previews</td>
  </tr>
</table>

For longer stories, the [Tavern workbench](docs/guides/tavern-workbench.md) lets you import and export Tavern V2 cards (JSON or PNG), keep world details in lorebooks, switch personas and track events with rolling summaries. The desktop companion also supports Live2D, voice and screen sharing.

### <img src="docs/images/icons/gallery.svg" width="22" alt=""> Save the scene for another day

Organize artwork by character or album, search your favorites and zoom into originals in the 3D viewer. To revisit the station at dawn, load the old recipe, change the lighting and compare your draft with the original using **Recipe check**. Loading a recipe doesn't start a generation.

<table>
  <tr>
    <td width="50%"><a href="docs/images/software-preview/my-works.jpg"><img src="docs/images/software-preview/my-works.jpg" alt="Artwork collection with search and filters" width="100%"></a><br><strong>My artwork</strong> · Browse by character</td>
    <td width="50%"><a href="docs/images/software-preview/artwork-viewer.jpg"><img src="docs/images/software-preview/artwork-viewer.jpg" alt="3D artwork viewer with image details" width="100%"></a><br><strong>Artwork viewer</strong> · Inspect saved settings</td>
  </tr>
</table>

<details>
<summary><strong>Interface themes · Liquid Glass and Terraria Pixel Adventure</strong></summary>

Liquid Glass, the default, uses translucent panels and soft ambient light. Pixel Adventure pairs wooden navigation frames with hand-drawn pixel illustrations. Both themes have light and dark modes.

<table>
  <tr>
    <td width="50%"><a href="docs/images/software-preview/theme-pixel-day.jpg"><img src="docs/images/software-preview/theme-pixel-day.jpg" alt="Home screen in the light pixel theme" width="100%"></a><br><strong>Daylight Parchment</strong></td>
    <td width="50%"><a href="docs/images/software-preview/theme-pixel-night.jpg"><img src="docs/images/software-preview/theme-pixel-night.jpg" alt="Home screen in the dark pixel theme" width="100%"></a><br><strong>Campfire Night</strong></td>
  </tr>
</table>

</details>

## Models and hardware

Short on VRAM? Compose a scene on your laptop and send the drawing job to another computer running HUIYU. For local generation, check the [VRAM recommendations](docs/guides/setup-and-models.md) and [inference guide](docs/guides/independent-inference.md) before downloading weights and runtimes.

- **Drawing:** Anima, Krea 2, Qwen-Image 2.1 and MOSS.
- **Video:** Text-to-video, image-to-video, first/last-frame transitions and storyboards. Available modes depend on the model.
- **Chat and voice:** Connect llama.cpp (GGUF), Ollama or a compatible API. Add speech with GPT-SoVITS or VoxCPM2.
- **Image tools:** Local PixAI image tagging, MangaScreen halftones and line art, and Remacri or UltraSharp upscaling.

<details>
<summary><strong>Anima checkpoints, character LoRAs and video engines</strong></summary>

- **Anima checkpoints:** Base 1.0, Aesthetic 1.1, Yume 1.0, MiaoMiao 1.2, MiaoMiao Harem 1.6 and 2.9B.
- **Character LoRAs:** The author's Anima v21 models for Ayachi Nene and Shiki Natsume, plus the Endfield collection.
- **Video engines:** Wan 2.2 (5B / 14B), MiniMax H3, HunyuanVideo 1.5, LTX-2.3 / 2.5, Kandinsky 6, Wan-Animate-2 and LongCat.

SD and WAI no longer accept new generations. You can still view historical tasks and artwork.

</details>

## Run from source

Source builds on Windows require Node.js ≥22.18, npm and the Rust MSVC toolchain:

```powershell
git clone https://github.com/starplatium1129-stack/huiyu.git
cd huiyu
npm ci
npm run build
npm run start:run
```

See [startup and troubleshooting](STARTUP.md) for development modes. Run `npm run wf -- --help` for maintenance commands.

<details>
<summary><strong>Project structure and automation</strong></summary>

- `src/` — Vue studio, prompt compiler and platform adapters. Web mode uses IndexedDB.
- `desktop-tauri/` — Tauri 2 desktop host, tray, native Live2D and installer.
- `runtime-rs/` — Rust gateway, persistent tasks, SQLite workspace and model connections.
- `types/`, `tools/`, `scripts/` — Shared types, Python inference workers, build and maintenance tools.

The runtime reads characters, outfits, scenes and blueprints from `content/catalog.sqlite`. The `data/catalog/` directory holds explicitly exported snapshots.

[Muse and local agents](docs/guides/remote-and-muse.md) can use the CLI to search the catalog, submit drawings, render videos and synthesize speech. A batch key lets another agent pick up the job or check errors. The guide also covers MCP, QQ and WeChat.

</details>

## Project and licensing

HUIYU is a personal, non-commercial hobby project shared with friends. It is not affiliated with any anime or game rights holders.

- Original HUIYU code is available under the [MIT license](LICENSE).
- The Rust runtime links [RustXNG](https://github.com/sahenjp/RustXNG/tree/08338038491d57adcfa4990ddf3d8925af292f4e). The combined runtime falls under [AGPL-3.0-or-later](assets/licenses/rustxng-AGPL-3.0.txt). Releases must provide corresponding source and retain the [notice](assets/licenses/rustxng-NOTICE.txt).
- Models, characters, Live2D assets and images retain their respective licenses.

<p align="center">
  <a href="docs/INDEX.md">Documentation</a> ·
  <a href="https://github.com/starplatium1129-stack/huiyu/releases">Release notes</a> ·
  <a href="https://github.com/starplatium1129-stack/huiyu/issues">Report an issue</a>
</p>
