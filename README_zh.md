<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo.svg">
    <img src="assets/logo-light.svg" width="196" alt="绘遇 HUIYU">
  </picture>
</p>

<h1 align="center">把喜欢的角色，画进你的故事。</h1>

<p align="center">
  <strong>绘遇 HUIYU</strong> 是 Windows 上的零 Python 原生 AI 角色创作工作室。<br>
  从角色档案挑一幕开画，给一句对白配图，或把一张插画做成分镜短片——全部本地运行。
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Windows-10%20%2F%2011%20x64-1b1f2a?style=flat-square" alt="Windows 10/11 x64">
  <img src="https://img.shields.io/badge/%E6%8A%80%E6%9C%AF%E6%A0%88-Tauri%202%20%C2%B7%20Rust%20%C2%B7%20Vue%203-262230?style=flat-square" alt="Tauri 2 · Rust · Vue 3">
  <img src="https://img.shields.io/badge/%E6%9E%B6%E6%9E%84-%E9%9B%B6%20Python%20%E5%8E%9F%E7%94%9F%E6%8E%A8%E7%90%86-3a2835?style=flat-square&color=c46d86" alt="零 Python 原生推理">
  <img src="https://img.shields.io/badge/%E8%AF%AD%E8%A8%80-%E4%B8%AD%E6%96%87%20%C2%B7%20EN%20%C2%B7%20%E6%97%A5%E6%9C%AC%E8%AA%9E-1f2a38?style=flat-square" alt="完整中英日三语界面">
  <img src="https://img.shields.io/badge/%E8%AE%B8%E5%8F%AF%E8%AF%81-MIT%20%2F%20AGPL--3.0-1b1f2a?style=flat-square" alt="MIT / AGPL-3.0">
</p>

<p align="center">
  <strong><a href="https://github.com/starplatium1129-stack/huiyu/releases/latest">下载 Windows 版</a></strong> &nbsp;·&nbsp;
  <a href="#三套视觉主题一键切换">视觉主题</a> &nbsp;·&nbsp;
  <a href="#创作实景">界面预览</a> &nbsp;·&nbsp;
  <a href="#快速上手">快速上手</a> &nbsp;·&nbsp;
  <a href="#模型与硬件">模型与硬件</a> &nbsp;·&nbsp;
  <a href="docs/INDEX.md">文档</a> &nbsp;·&nbsp;
  <a href="README.md">English</a> &nbsp;·&nbsp;
  <a href="README_ja.md">日本語</a>
</p>

<br>

<p align="center">
  <a href="docs/images/software-preview/drawing-studio.jpg">
    <img src="docs/images/software-preview/drawing-studio.jpg" alt="绘遇绘制工作台：左侧角色与特征、中间场景参考画布、右侧原生 Anima 生成参数" width="100%">
  </a>
</p>

---

## 绘遇有什么不同

通用生图工具常从提示词或节点开始，角色聊天工具则停留在角色卡与文字对话。**绘遇把这两条创作链路融进同一座本地画室**——从界面、离线词条到原生托盘、报错提示与 Windows 安装器完整支持**简体中文 / English / 日本語**——让同一组喜欢的角色在插画、Live2D 房间对话与分镜短片之间自然延续。

<table>
  <tr>
    <td width="33.3%" valign="top">
      <strong>从角色开画</strong><br>
      <sub>选定主角、衣装与场景卡，绘遇按所选引擎自动编译提示词；想精调时，底模、画风与采样参数依然完全掌控。</sub>
    </td>
    <td width="33.3%" valign="top">
      <strong>只借旧作的一个镜头</strong><br>
      <sub>喜欢上一张的构图，却想换个主角？在历史里点<strong>选择沿用 → 镜头与构图</strong>，当前角色和引擎都会原地保留。</sub>
    </td>
    <td width="33.3%" valign="top">
      <strong>给每一句对白配图</strong><br>
      <sub>在 Live2D 角色房间里挑一句回复直接画出当刻画面，配合富有情感的日语配音与情绪立绘，让故事自己活起来。</sub>
    </td>
  </tr>
</table>

---

## 三套视觉主题，一键切换

按心情随时切换界面气质：融合 WebGL2 折射与 120Hz 弹性动效的**液态玻璃**、分镜张力拉满的**独立漫画**，以及专为核显轻薄本手绘打造的**零毛玻璃泰拉瑞亚像素冒险**，满帧 60 FPS 轻快运行。

<table>
  <tr>
    <td width="50%" align="center">
      <a href="docs/images/software-preview/home.jpg">
        <picture>
          <source media="(prefers-color-scheme: light)" srcset="docs/images/software-preview/theme-atelier-light.jpg">
          <img src="docs/images/software-preview/home.jpg" alt="Atelier 液态玻璃主题首页" width="100%">
        </picture>
      </a>
      <br><strong>Atelier · 液态玻璃</strong> &nbsp;<sub>柔和环境光与通透悬浮面板</sub>
    </td>
    <td width="50%" align="center">
      <a href="docs/images/software-preview/theme-manga-dark.jpg">
        <picture>
          <source media="(prefers-color-scheme: light)" srcset="docs/images/software-preview/theme-manga-light.jpg">
          <img src="docs/images/software-preview/theme-manga-dark.jpg" alt="独立漫画主题首页" width="100%">
        </picture>
      </a>
      <br><strong>Manga · 独立漫画</strong> &nbsp;<sub>斜切分镜与高对比网点排版</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <a href="docs/images/software-preview/theme-pixel-day.jpg">
        <img src="docs/images/software-preview/theme-pixel-day.jpg" alt="泰拉瑞亚像素主题 日光羊皮纸模式" width="100%">
      </a>
      <br><strong>像素冒险 · 日光羊皮纸</strong> &nbsp;<sub>零模糊手绘像素营地（浅色）</sub>
    </td>
    <td width="50%" align="center">
      <a href="docs/images/software-preview/theme-pixel-night.jpg">
        <img src="docs/images/software-preview/theme-pixel-night.jpg" alt="泰拉瑞亚像素主题 篝火深夜模式" width="100%">
      </a>
      <br><strong>像素冒险 · 篝火深夜</strong> &nbsp;<sub>零模糊手绘像素营地（深色）</sub>
    </td>
  </tr>
</table>

---

## 创作实景

> 以一段雨夜重逢为例：**「末班车刚开走，站台尽头有人撑着伞等我。」**  
> 你可以先画这一幕，也可以从角色的一句回答开始。点击任意截图即可查看原尺寸高清图。

### <img src="docs/images/icons/character.svg" width="20" alt=""> &nbsp;01 · 选角与取景

在作品书架中浏览 **319 位角色**，点进档案翻看高清立绘与人物设定，再从 **3,880 条横竖均衡、衣着解耦且内置 MOSS 道具空间锚点的场景蓝图**里挑出心动构图。场景模式会自动推荐参数，专业模式可微调画师风格、管理自定义 Anima 底模与 LoRA（自动探测架构兼容性）、编辑提示词，或用蒙版局部换装。

<table>
  <tr>
    <td width="50%" align="center">
      <a href="docs/images/software-preview/character-profile.jpg"><img src="docs/images/software-preview/character-profile.jpg" alt="角色档案：高清立绘、人物设定与一键开画入口" width="100%"></a>
      <br><strong>角色档案</strong> &nbsp;<sub>立绘、设定与一键选角</sub>
    </td>
    <td width="50%" align="center">
      <a href="docs/images/software-preview/character-inspiration.jpg"><img src="docs/images/software-preview/character-inspiration.jpg" alt="角色灵感：按角色与主题筛选场景卡" width="100%"></a>
      <br><strong>角色灵感</strong> &nbsp;<sub>精选构图与氛围场景卡</sub>
    </td>
  </tr>
</table>

更多界面：[作品书架](docs/images/software-preview/character-library.jpg) · [参考画册](docs/images/software-preview/reference-album.jpg)

### <img src="docs/images/icons/chat.svg" width="20" alt=""> &nbsp;02 · 从一句对白到一段短片

**「我就知道你会坐这班车。」** 在 Live2D 角色房间给这句回复配上插画，再把保存的画面直接送进分镜工作台。统一画幅比例，自动用上一镜的尾帧衔接下一镜，本地实时预览并导出 MP4。

<table>
  <tr>
    <td width="50%" align="center">
      <a href="docs/images/software-preview/character-room.jpg"><img src="docs/images/software-preview/character-room.jpg" alt="角色房间：Live2D 动态立绘与情景对话" width="100%"></a>
      <br><strong>角色房间</strong> &nbsp;<sub>Live2D 动态立绘、情感语音与配图</sub>
    </td>
    <td width="50%" align="center">
      <a href="docs/images/software-preview/video-studio.jpg"><img src="docs/images/software-preview/video-studio.jpg" alt="故事短片工作台：原生视频引擎与分镜监看" width="100%"></a>
      <br><strong>故事短片</strong> &nbsp;<sub>原生 MiniMax H3 / Wan 分镜制作</sub>
    </td>
  </tr>
</table>

写长篇剧情时，可在[酒馆工作台](docs/guides/tavern-workbench.md)导入或导出 Tavern V2 角色卡（JSON / PNG），用世界书管理设定、切换身份并用滚动摘要记录前情。桌面陪伴窗还支持无边框 Live2D 桌宠与支持隐身避让的 Rust 原生看屏。

### <img src="docs/images/icons/gallery.svg" width="20" alt=""> &nbsp;03 · 把今晚的画，留给下一幕

在「我的作品」按角色或画册归档、检索与收藏，支持选中多张作品**一键批量打包下载（ZIP）**，并在立体观画里放大检视原图与完整配方。下次想重画同一座车站的清晨，载入旧作配方改掉光色，用**配方检查**逐项对照改动——载入配方本身不会误触生成。

<table>
  <tr>
    <td width="50%" align="center">
      <a href="docs/images/software-preview/my-works.jpg"><img src="docs/images/software-preview/my-works.jpg" alt="我的作品：作品展墙与多维筛选" width="100%"></a>
      <br><strong>我的作品</strong> &nbsp;<sub>按角色与画册归档检索</sub>
    </td>
    <td width="50%" align="center">
      <a href="docs/images/software-preview/artwork-viewer.jpg"><img src="docs/images/software-preview/artwork-viewer.jpg" alt="立体观画：3D 翻阅与完整配方详情" width="100%"></a>
      <br><strong>立体观画</strong> &nbsp;<sub>细节检视与配方复用</sub>
    </td>
  </tr>
</table>

---

## 快速上手

**桌面版无需安装 Node.js、Rust 或 Python。** 精简后的 **~41 MiB** Windows 安装包原生支持**简体中文 / English / 日本語**，内置角色缩略图与原生推理引擎；模型权重与高清素材可在控制室按需下载，本地作品与已下载素材完全支持离线浏览。

1. **安装绘遇** — 前往 [Windows 发布页](https://github.com/starplatium1129-stack/huiyu/releases/latest)下载 `_x64-full-setup.exe` 完整安装包（已有 `0.1.0+` 安装可直接使用内置更新或 `_x64-upgrade-setup.exe` 轻量升级包）。
2. **准备绘图环境** — 按[首启向导](docs/guides/minimal-first-run.md)选定 AI 工作区并准备原生 Anima Base v1.0 绘图包；也可直接连接[另一台绘遇电脑](docs/guides/independent-inference.md#在另一台绘遇上使用原生绘图)或已有的 ComfyUI。
3. **画第一张图** — 打开「角色灵感」挑一张场景卡，点「绘制这一幕」即可生成；成图与配方会自动归档至「我的作品」。

<details>
<summary><strong>控制室 · 哪些素材与配音包可以稍后再装？</strong></summary>

<br>

画第一张 Anima 作品不需要角色 LoRA。高清立绘（`portraits`）、场景样张（`showcase`）与角色语音包都可以稍后在「控制室 → 资源与素材」按需获取，或[导入离线素材 ZIP](docs/guides/offline-resources.md)。控制室内置运行库体检、哈希校验与断点续传。

[![控制室：原生运行库就绪状态与可选扩展管理](docs/images/software-preview/control-panel.jpg)](docs/images/software-preview/control-panel.jpg)

</details>

<details>
<summary><strong>让 AI 助手帮你自动安装（原生 CLI + MCP）</strong></summary>

<br>

把下面这段话直接发给 Antigravity、Claude Code、Codex CLI 或 Cursor：

> 请按 `https://raw.githubusercontent.com/starplatium1129-stack/huiyu/main/AGENT_INSTALL.md` 检查显卡和磁盘空间，推荐绘遇安装目录和模型包。先告诉我下载量，等我确认后再安装。配置 MCP 前请单独征求同意。

完整安装流程与确认边界见 [AI 助手安装手册](AGENT_INSTALL.md)。

</details>

---

## 模型与硬件

笔记本显存有限？可以在轻薄本上选角和构图，把绘图任务发给局域网里另一台运行绘遇的电脑。准备在本机推理前，可先查阅[显存与模型指南](docs/guides/setup-and-models.md)与[独立推理指南](docs/guides/independent-inference.md)。

| 创作能力 | 支持的引擎与模块 |
| :--- | :--- |
| **本地绘图** | **Anima**（零 Python 原生 CUDA、自定义底模/LoRA 管理、多 LoRA 热切换池与统一显存回收）、**Krea 2**、**Qwen-Image 2.1**、**MOSS** |
| **故事短片** | **MiniMax H3**（原生）、**Wan 2.2**（5B / 14B）、**HunyuanVideo 1.5**、**LTX-2.3 / 2.5**、**Kandinsky 6**、**Wan-Animate-2**、**LongCat** |
| **对话与配音** | **llama.cpp（GGUF）**、**Ollama**、兼容 API · 原生 **Irodori-TTS**（零 Python Vulkan 加速情感日语）、**VoxCPM2**（原生 CUDA）、**GPT-SoVITS** |
| **后期工具** | **PixAI** 本地反推提示词、**MangaScreen** 漫画网点与线稿提取、**Remacri** / **UltraSharp** 超分放大 |

<details>
<summary><strong>查看 Anima 底模与角色 LoRA 清单</strong></summary>

<br>

- **Anima 底模**：Base 1.0、Aesthetic 1.1、Yume 1.0、MiaoMiao 1.2、MiaoMiao Harem 1.6、2.9B，并支持自主登记自定义 Anima 底模与 LoRA（自动探测权重文件头架构兼容性）。
- **角色 LoRA**：适配作者训练的绫地宁宁、四季夏目（Anima v21）与祀（托管于 `huiyu-assets`），以及第三方终末地角色合集与诀（李织烟，提供 Civitai 原页链接），详见[角色与风格 LoRA 下载指南](docs/guides/setup-and-models.md#角色与风格-lora)。
- **兼容说明**：SD / WAI 不再支持新生图，历史任务与作品仍可正常查看。

</details>

---

## 从源码运行

在 Windows 从源码构建需要 **Node.js ≥ 22.18**、**npm** 与 **Rust MSVC** 工具链：

```powershell
git clone https://github.com/starplatium1129-stack/huiyu.git
cd huiyu
npm ci
npm run build
npm run start:run
```

开发模式与常见问题见[启动与排错](STARTUP.md)。运行 `npm run wf -- --help` 查看维护命令。

<details>
<summary><strong>项目结构与自动化接口</strong></summary>

<br>

- `src/`：Vue 3 工作台、提示词编译、多套视觉主题与平台适配（Web 模式使用 IndexedDB）。
- `desktop-tauri/`：Tauri 2 桌面宿主、托盘、原生 Live2D 桌宠与 Windows 安装器。
- `runtime-rs/`：Rust 网关、持久化任务队列、SQLite 素材与工作区、原生推理与语音调度。
- `types/`、`tools/`、`scripts/`：共享契约、原生 C++/CUDA 引擎、可选扩展适配器、构建与维护工具。

运行时从 `content/catalog.sqlite` 读取角色、服装、场景与蓝图，`data/catalog/` 保存显式导出的快照。  
[Muse 与本机助手](docs/guides/remote-and-muse.md)可通过零依赖原生 CLI 与 MCP 搜索素材、提交绘图、生成短视频与语音，并支持 QQ 与微信桥接。

</details>

---

## 项目与许可

绘遇是面向个人创作与好友分享的非商业爱好项目，与动漫、游戏原作及权利方无隶属关系。

- 原创代码采用 [MIT 许可](LICENSE)。
- Rust 运行时链接了 [RustXNG](https://github.com/sahenjp/RustXNG/tree/08338038491d57adcfa4990ddf3d8925af292f4e)，组合后的运行时适用 [AGPL-3.0-or-later](assets/licenses/rustxng-AGPL-3.0.txt)。发行时须提供对应源码并保留[许可声明](assets/licenses/rustxng-NOTICE.txt)。
- 模型、角色、Live2D 与图片等第三方资产保留各自原许可。

<p align="center">
  <a href="docs/INDEX.md">文档索引</a> &nbsp;·&nbsp;
  <a href="docs/releases/v0.2.5.md">v0.2.5 更新说明</a> &nbsp;·&nbsp;
  <a href="https://github.com/starplatium1129-stack/huiyu/releases">发行记录</a> &nbsp;·&nbsp;
  <a href="https://github.com/starplatium1129-stack/huiyu/issues">问题反馈</a>
</p>
