<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="assets/logo.svg"><img src="assets/logo-light.svg" width="198" alt="绘遇 HUIYU"></picture></p>

<h1 align="center">把喜欢的角色，画进你的故事。</h1>

<p align="center">本地运行的 AI 角色创作工作室 · 绘图、短片、灵感画册、作品收藏与桌面陪伴</p>

<p align="center"><a href="https://github.com/starplatium1129-stack/huiyu/releases/latest">下载 Windows 桌面版</a> · <a href="docs/INDEX.md">文档与更新说明</a> · <a href="README.md">English</a></p>

## 开始使用

1. 首装或修复用 **full 完整安装包**；已有安装可用升级包。桌面安装不需要 Node.js 或 Rust，模型权重需另行准备。
2. 在「控制室」选择 AI 工作区，下载并校验模型，或连接另一台绘遇 / ComfyUI。
3. 在画室或角色灵感中选角色与场景。作品册保存成片和生成配方。

[启动与排错](STARTUP.md) · [模型与硬件](docs/guides/setup-and-models.md) · [离线素材](docs/guides/offline-resources.md) · [独立推理](docs/guides/independent-inference.md)

## 创作工作台

| 功能 | 能力 |
| --- | --- |
| 绘图 | Anima、Krea 2、Qwen 2.1、MOSS；支持 LoRA、局部换装、图片反推、漫画后处理和超分。SD / WAI 仅保留历史任务。 |
| 短片 | 文生视频、图生视频、首尾帧过渡与分镜拼接；支持 Wan、MiniMax、HunyuanVideo、LTX、Kandinsky、Wan-Animate 和 LongCat。 |
| 作品册 | 角色档案、场景灵感、参考样张、原图查看、收藏和复用配方。 |
| 角色房间 | [Tavern V2 角色卡与世界书](docs/guides/tavern-workbench.md)、剧情摘要、场景配图、语音和 Live2D；连接兼容 API、Ollama、llama.cpp 或 [Muse / QQ / 微信](docs/guides/remote-and-muse.md)。 |
| 界面 | 液态玻璃和泰拉瑞亚像素主题，均支持浅色和深色。 |

[![绘图画室专家模式](docs/images/software-preview/drawing-studio.jpg)](docs/images/software-preview/drawing-studio.jpg)

预览：[短片](docs/images/software-preview/video-studio.jpg) · [角色库](docs/images/software-preview/character-library.jpg) · [档案](docs/images/software-preview/character-profile.jpg) · [灵感](docs/images/software-preview/character-inspiration.jpg) · [参考画册](docs/images/software-preview/reference-album.jpg) · [我的作品](docs/images/software-preview/my-works.jpg) · [立体观画](docs/images/software-preview/artwork-viewer.jpg) · [角色房间](docs/images/software-preview/character-room.jpg) · [控制室](docs/images/software-preview/control-panel.jpg)

## 从源码运行

Windows 需要 Node.js ≥22.18 和 Rust MSVC 工具链。在克隆后的仓库中执行 `npm ci`、`npm run build`、`npm run start:run`。调试、运行目录和维护命令见 [STARTUP](STARTUP.md) 与 `npm run wf -- --help`。

| 目录 | 职责 |
| --- | --- |
| `src/` | Vue 工作台、提示词编译、Web IndexedDB |
| `desktop-tauri/` | Tauri 桌面宿主、托盘与 Live2D |
| `runtime-rs/` | Rust 网关、持久任务、SQLite 工作区 |
| `types/`、`tools/`、`scripts/` | 跨端契约、推理与维护工具 |

`content/catalog.sqlite` 是运行时内容库，`data/catalog/` 是显式导出的项目快照。

## 项目与许可

绘遇是面向个人创作、偶尔与朋友分享的非商业爱好项目。原创代码采用 [MIT 许可](LICENSE)；Rust 运行时链接了 [RustXNG](https://github.com/sahenjp/RustXNG/tree/08338038491d57adcfa4990ddf3d8925af292f4e)，组合后的运行时适用 [AGPL-3.0-or-later](assets/licenses/rustxng-AGPL-3.0.txt)（发行需附对应源码与 [许可声明](assets/licenses/rustxng-NOTICE.txt)）。模型、角色、Live2D 与图片等第三方资产保留各自原许可，项目与动漫/游戏原作及权利方无隶属关系。

[文档索引](docs/INDEX.md) · [问题反馈](https://github.com/starplatium1129-stack/huiyu/issues)
