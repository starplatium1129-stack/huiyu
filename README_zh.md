<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo.svg">
    <img src="assets/logo-light.svg" width="198" alt="绘遇 HUIYU">
  </picture>
</p>

<h1 align="center">把喜欢的角色，画进你的故事。</h1>

<p align="center">
  绘遇是 Windows 上的本地 AI 角色创作工作室。<br>
  从角色档案挑一幕开画，给一句对白配图，或把一张插画做成分镜短片。
</p>

<p align="center">
  <strong><a href="https://github.com/starplatium1129-stack/huiyu/releases/latest">下载 Windows 版</a></strong> ·
  <a href="#快速上手">快速上手</a> ·
  <a href="#创作实景">界面预览</a> ·
  <a href="#模型与硬件">模型与硬件</a> ·
  <a href="docs/INDEX.md">文档</a> ·
  <a href="README.md">English</a>
</p>

## 绘遇有什么不同

通用生图工具常从提示词或节点开始，角色聊天工具则从角色卡和对话开始。绘遇把这两种创作方式连在一起，适合想围绕同一组角色持续画图、写剧情、做短片的人。

- **从角色开画。** 先选角色、衣装和场景，绘遇会按所选引擎编译提示词。想精调时，仍能改底模、画风和采样参数。
- **从旧作借一个镜头。** 喜欢上一张的构图，却想换个主角？在绘制历史里点「选择沿用」，只勾「镜头与构图」，当前角色和引擎都会保留。也可以单独借用「画风与光色」。
- **给对白配图。** 在角色房间挑一句回复，画出当时的场景。将导入的角色卡关联到素材库角色后，还能沿用角色外观生成六种表情立绘，随对话情绪切换。

[![绘制工作台：左侧选择角色与场景，中间查看画布，右侧调整生成参数](docs/images/software-preview/drawing-studio.jpg)](docs/images/software-preview/drawing-studio.jpg)

## 快速上手

**桌面版无需安装 Node.js 或 Rust。** 安装包带角色缩略图，不含模型权重。只想翻看本地作品或已下载的素材，可以离线使用。

1. **安装绘遇。** 从 [Windows 发布页](https://github.com/starplatium1129-stack/huiyu/releases/latest) 下载文件名含 `_x64-full-setup.exe` 的完整包。首次安装或修复用完整包，已有安装可用升级包。
2. **选择出图方式。** 本机出图按[首启向导](docs/guides/minimal-first-run.md)选择 AI 工作区，准备 Anima Base v1.0 绘图包，按提示重启。也可以连接[另一台绘遇](docs/guides/independent-inference.md#在另一台绘遇上使用原生绘图)或已有的 ComfyUI。
3. **画第一张图。** 打开「角色灵感」，挑一张场景卡，点「绘制这一幕」。在画室确认服装和镜头后生成，再到「我的作品」查看成图和配方。

<details>
<summary><strong>素材与配音：哪些可以稍后再装？</strong></summary>

首张 Anima 图不需要角色 LoRA。首启向导中的「可立即开玩」同时检查绘图包和 GPT-SoVITS 日语配音包，表示两项都已就绪。

高清立绘（`portraits`）和场景样张（`showcase`）可以稍后在「控制室 → 资源与素材」下载，也可以[导入离线素材 ZIP](docs/guides/offline-resources.md)。控制室提供运行库检测、模型校验和断点续传。

[![控制室：绘图环境准备与可选扩展](docs/images/software-preview/control-panel.jpg)](docs/images/software-preview/control-panel.jpg)

</details>

<details>
<summary><strong>让 AI 助手帮我安装</strong></summary>

把下面这段话发给 Antigravity、Claude Code、Codex CLI 或 Cursor：

> 请按 `https://raw.githubusercontent.com/starplatium1129-stack/huiyu/main/AGENT_INSTALL.md` 检查显卡和磁盘空间，推荐绘遇安装目录和模型包。先告诉我下载量，等我确认后再安装。配置 MCP 前请单独征求同意。

完整步骤与确认事项见 [AI 助手安装手册](AGENT_INSTALL.md)。

</details>

## 创作实景

以一段雨夜重逢为例：**「末班车刚开走，站台尽头有人撑着伞等我。」** 你可以先画这一幕，也可以从角色的一句回答开始。点击截图可查看原图。

### <img src="docs/images/icons/character.svg" width="22" alt=""> 选角与取景

从作品书架找到角色，在档案里看立绘和人物故事。翻到合适的场景卡后，试试把镜头从站台全景拉近到伞下的侧脸。场景模式会推荐参数，专业模式可以调整画师风格、编辑提示词，也可以用蒙版局部换装。

<table>
  <tr>
    <td width="50%"><a href="docs/images/software-preview/character-profile.jpg"><img src="docs/images/software-preview/character-profile.jpg" alt="角色档案中的立绘、人物介绍与绘制入口" width="100%"></a><br><strong>角色档案</strong> · 选主角</td>
    <td width="50%"><a href="docs/images/software-preview/character-inspiration.jpg"><img src="docs/images/software-preview/character-inspiration.jpg" alt="按角色与分类筛选场景卡" width="100%"></a><br><strong>角色灵感</strong> · 挑场景</td>
  </tr>
</table>

更多截图：[作品书架](docs/images/software-preview/character-library.jpg) · [参考画册](docs/images/software-preview/reference-album.jpg)

### <img src="docs/images/icons/chat.svg" width="22" alt=""> 从一句对白到一段短片

**「我就知道你会坐这班车。」** 给这句回复配图，再把保存的图片用作短片参考。把故事拆成三个镜头：列车驶离、伞沿抬起、两人对望。分镜工作台可统一画幅，自动用上一镜的尾帧衔接下一镜，预览后在桌面端导出 MP4。

<table>
  <tr>
    <td width="50%"><a href="docs/images/software-preview/character-room.jpg"><img src="docs/images/software-preview/character-room.jpg" alt="角色房间中的立绘与对话" width="100%"></a><br><strong>角色房间</strong> · 对话与配图</td>
    <td width="50%"><a href="docs/images/software-preview/video-studio.jpg"><img src="docs/images/software-preview/video-studio.jpg" alt="分镜工作台的画幅设置与成片监看台" width="100%"></a><br><strong>故事短片</strong> · 分镜与预览</td>
  </tr>
</table>

写长篇时，可在[酒馆工作台](docs/guides/tavern-workbench.md)导入或导出 Tavern V2 角色卡（JSON / PNG），用世界书管理设定，切换玩家身份，用滚动摘要记录前情。桌面陪伴窗还支持 Live2D、语音与陪看。

### <img src="docs/images/icons/gallery.svg" width="22" alt=""> 把今晚的画留给下一幕

在「我的作品」按角色或画册整理、搜索和收藏，立体翻阅时可以放大原图。下次想画同一座车站的清晨，载入旧作配方，改掉光色，再用「配方检查」对照改动。载入本身不会启动生成。

<table>
  <tr>
    <td width="50%"><a href="docs/images/software-preview/my-works.jpg"><img src="docs/images/software-preview/my-works.jpg" alt="作品展墙、分类与搜索筛选" width="100%"></a><br><strong>我的作品</strong> · 按角色归档</td>
    <td width="50%"><a href="docs/images/software-preview/artwork-viewer.jpg"><img src="docs/images/software-preview/artwork-viewer.jpg" alt="作品查看器中的立体翻阅与作品信息" width="100%"></a><br><strong>立体观画</strong> · 查看细节与配方</td>
  </tr>
</table>

<details>
<summary><strong>界面主题 · 液态玻璃与泰拉瑞亚像素冒险</strong></summary>

默认的液态玻璃使用半透明面板和柔和环境光。切到像素冒险，导航换成木框，功能入口配有手绘像素插画。两套主题都支持浅色和深色模式。

<table>
  <tr>
    <td width="50%"><a href="docs/images/software-preview/theme-pixel-day.jpg"><img src="docs/images/software-preview/theme-pixel-day.jpg" alt="浅色像素主题首页" width="100%"></a><br><strong>日光羊皮纸</strong></td>
    <td width="50%"><a href="docs/images/software-preview/theme-pixel-night.jpg"><img src="docs/images/software-preview/theme-pixel-night.jpg" alt="深色像素主题首页" width="100%"></a><br><strong>篝火深夜</strong></td>
  </tr>
</table>

</details>

## 模型与硬件

显存有限时，可以在笔记本上选角和构图，把绘图任务交给另一台运行绘遇的电脑。准备在本机生成？先按[显存与模型指南](docs/guides/setup-and-models.md)选择配置，再查[独立推理指南](docs/guides/independent-inference.md)确认所需权重和运行库。

- **绘图**：Anima、Krea 2、Qwen-Image 2.1、MOSS。
- **短片**：文生视频、图生视频、首尾帧过渡和分镜短片。不同模型支持的模式不同。
- **对话与配音**：可连接 llama.cpp（GGUF）、Ollama 或兼容 API；配音可选 GPT-SoVITS 或 VoxCPM2。
- **后期**：PixAI 本地反推提示词、MangaScreen 漫画网点与线稿提取、Remacri / UltraSharp 超分放大。

<details>
<summary><strong>查看 Anima 底模、角色 LoRA 与视频引擎</strong></summary>

- **Anima 底模**：Base 1.0、Aesthetic 1.1、Yume 1.0、MiaoMiao 1.2、MiaoMiao Harem 1.6、2.9B。
- **角色 LoRA**：适配作者训练的绫地宁宁与四季夏目 Anima v21，以及终末地角色合集。
- **视频引擎**：Wan 2.2（5B / 14B）、MiniMax H3、HunyuanVideo 1.5、LTX-2.3 / 2.5、Kandinsky 6、Wan-Animate-2、LongCat。

SD / WAI 不再支持新生图，历史任务与作品仍可查看。

</details>

## 从源码运行

在 Windows 从源码构建需要 Node.js ≥22.18、npm 与 Rust MSVC 工具链：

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

- `src/`：Vue 工作台、提示词编译和平台适配，Web 模式使用 IndexedDB。
- `desktop-tauri/`：Tauri 2 桌面宿主、托盘、原生 Live2D 与安装器。
- `runtime-rs/`：Rust 网关、持久化任务、SQLite 工作区与模型连接。
- `types/`、`tools/`、`scripts/`：共享类型、Python 推理进程、构建与维护工具。

运行时从 `content/catalog.sqlite` 读取角色、服装、场景与蓝图。`data/catalog/` 保存显式导出的快照。

[Muse 与本机助手](docs/guides/remote-and-muse.md)可通过 CLI 搜索素材、提交绘图、生成短视频与语音，并凭批次编号交接任务或查询错误。指南也介绍了 MCP、QQ 与微信接入。

</details>

## 项目与许可

绘遇是面向个人创作与好友分享的非商业爱好项目，与动漫、游戏原作及权利方无隶属关系。

- 原创代码采用 [MIT 许可](LICENSE)。
- Rust 运行时链接了 [RustXNG](https://github.com/sahenjp/RustXNG/tree/08338038491d57adcfa4990ddf3d8925af292f4e)，组合后的运行时适用 [AGPL-3.0-or-later](assets/licenses/rustxng-AGPL-3.0.txt)。发行时须提供对应源码并保留[许可声明](assets/licenses/rustxng-NOTICE.txt)。
- 模型、角色、Live2D 与图片等第三方资产保留各自原许可。

<p align="center">
  <a href="docs/INDEX.md">文档索引</a> ·
  <a href="https://github.com/starplatium1129-stack/huiyu/releases">发行记录</a> ·
  <a href="https://github.com/starplatium1129-stack/huiyu/issues">问题反馈</a>
</p>
