# 绘遇 HUIYU 启动与排错

本页介绍换机安装、源码启动及常见问题排查。桌面安装与素材导入见[离线素材指南](docs/guides/offline-resources.md)，模型与硬件见[模型配置指南](docs/guides/setup-and-models.md)。

## 桌面联网安装

从 [Release 发布页](https://github.com/starplatium1129-stack/huiyu/releases) 下载文件名含 `_x64-full-setup.exe` 的完整安装程序。默认包带角色缩略图。首次打开可下载高清立绘 `portraits` 和画册样张 `showcase`，也可以选择只下载立绘或稍后再说。进入「控制室 → 资源与素材」可以随时补齐。权重和运行环境按所选引擎单独配置。

新装默认使用 `C:\Program Files\HUIYU`。升级会沿用原位置。双击 `Huiyu.exe` 打开绘遇，`Bin` 放命令行和 MCP 入口，`Engine` 放运行库，`Resources` 放应用内容，`Tools` 放助手脚本，`Extensions` 放扩展信息，`System` 放安装维护文件。个人作品和 AI 工作区的位置不变。

## 主窗口首屏与回退

主画室首次打开时只读取主题、语言和起始页等展示偏好。起始页是首页时，标题、角色切换和导航可先显示；作品、草稿及工作台仍等待真实工作区握手。主窗口重载、旧版或未核实的来源、未完成的迁移及繁忙或损坏的资料库使用原有等待流程。不会将令牌、工作区标识或用户内容写入启动脚本，也不会创建第二份设置库。

排查首屏问题时，完全退出绘遇后，可在 PowerShell 中用 `$env:AICS_DISABLE_ATELIER_BOOT='1'` 再启动桌面程序，恢复握手优先的路径。移除该环境变量并重新启动即可恢复优化。纯 Web 和伴侣窗口不使用此注入。

## 桌面离线安装

1. **准备安装包**：在 [Release 发布页](https://github.com/starplatium1129-stack/huiyu/releases) 下载完整桌面安装包与配套素材包，程序与素材分开安装。
2. **系统前置（断网机）**：
   - **VC++ v14 x64**：提前从微软官方下载并安装。
   - **WebView2**：若系统尚未安装，需提前安装 WebView2 Evergreen Standalone x64。
3. **导入素材**：安装后打开开始菜单中的“资源安装助手”（或运行安装目录下 `Tools\Install-OfflineResources.cmd`），选择素材包导入。无需 Node.js、Python 或项目源码。
4. **模型准备**：在控制室选择 AI 工作区，准备所选引擎的运行环境和权重，或接入已有服务。已有权重可按[模型配置指南](docs/guides/setup-and-models.md)导入。

使用角色卡、世界书和长剧情归档时，可参阅[深度酒馆工作台](docs/guides/tavern-workbench.md)。

## 从源码启动

1. **安装环境**：准备 Node.js (≥22.18) 与 `blood 0.0.27` 工具链（原 Rust/Tauri 版本归档于只读 tag `archive/rust-tauri-final`），在项目根目录执行：
   ```powershell
   npm ci
   ```
2. **构建与运行（零 Rust Blood 主线）**：
   ```powershell
   npm run build
   npm run start:blood
   ```
   产品后端与桌面壳由 `blood-runtime/` 驱动，默认通过 `scripts/launch-blood.ps1` 启动；也可使用 `npm run check:blood` 运行 Blood 后端静态检查与单测。
3. **前端热重载**：在前端调试时可先运行：
   ```powershell
   npm run wf -- dev:web
   ```
   访问 `http://localhost:5173`。
4. **桌面打包与原地切换**：
   ```powershell
   npm run package:blood
   npm run switch:blood
   ```
   支持一键将主安装目录原地切换至零 Rust Blood 桌面端（必要时可通过 `-Mode RestoreRust` 回滚至 `_rust_backup`）。

## AI 服务与模型接入

| 能力 | 默认地址 / 环境变量 | 说明 |
| --- | --- | --- |
| **原生绘图** | 控制室 → 绘图与模型 | 支持本机运行和远程绘遇。环境、模型与连接步骤见[原生推理指南](docs/guides/independent-inference.md) |
| **ComfyUI** | `http://127.0.0.1:8188` / `COMFY_HOST` | 选用 ComfyUI 引擎时使用。启动已有服务可用 `npm run wf -- comfy:start` |
| **角色语音 (GPT-SoVITS)** | `http://127.0.0.1:9880` / `TTS_HOST` | 需启动 `api_v2.py`；在控制面板配置参考音频与原文 |
| **本地聊天 (Ollama)** | `http://127.0.0.1:11434` / `OLLAMA_HOST` | 启动 Ollama 后网页自动发现模型，或通过 `OLLAMA_MODEL` 指定 |
| **SD 兼容服务** | `http://127.0.0.1:7860` / `SD_HOST` | 仅用于旧任务查询与历史作品查看，WebUI 需携带 `--api` 参数 |

- **外部 AI 工作区**：源码默认使用同级 `AI/` 目录，可通过环境变量 `AI_WORKSPACE_ROOT` 覆盖；桌面版在 Companion「设置」中指定。
- **图片反推 (PixAI)**：控制室支持一键准备运行环境与模型；手动配置见[模型指南](docs/guides/setup-and-models.md#pixai-默认图片反推)。
- **只浏览无需 AI**：不启动 GPU 或语音服务也可正常浏览场景与角色，AI 服务离线仅影响实时生成。

## 运行配置与凭据恢复

源码默认使用 `runtime/`，可用 `AICS_RUNTIME_ROOT` 指定。安装版从托盘打开实际运行目录。

| 路径 | 内容 |
| --- | --- |
| `config.json` | 服务地址、语音与模型配置 |
| `content/catalog.sqlite` | 人物、场景和蓝图的工作库 |
| `state/gateway_token` | 网关生成的分享令牌 |
| `logs/` | 网关和隧道日志 |

桌宠的通用命令需在桌宠设置的「本机工具权限」中显式开启，并由桌宠主进程权限开关控制；关闭该权限即可撤销执行权限。命令以当前系统账户权限执行。

排错或仅本机使用时，可禁用公网隧道：
```powershell
$env:DISABLE_TUNNEL = '1'
npm run start:run
```

## 常见问题

### 如何试用或回退原生切页动效？
默认保留原有切页动画。在当前窗口的开发者工具执行 `sessionStorage.setItem('huiyu:route-transitions', 'native')` 可试用原生快照（首次进入若样式尚未加载，仍走旧动画而不等待），执行 `sessionStorage.setItem('huiyu:route-transitions', 'legacy')` 即回退，下一次切页生效，无需重启、不改工作区资料。`sessionStorage.removeItem('huiyu:route-transitions')` 恢复构建默认值。构建前设 `VITE_HUIYU_ROUTE_TRANSITIONS=native` 可默认试用；设 `legacy` 则整包强制关闭。系统/应用减少动态、快速连续导航或缺少 API 时不会启动原生切页；主题按钮的圆形切换不受开关控制。

实测边界：Linux Chromium 158 软件合成，1440×800，同一 Rust 网关，预热后在图库、指南间交替点击，以旧/新/新/旧顺序各测 12 次。每次点击后 600 ms 内的长动画帧数从旧通道的 6 次变为原生的 16 次；这些长帧的中位数 59.5 → 70.0 ms，P95 114.4 → 144.6 ms。点击至目标 DOM 就绪的中位数 11.0 → 35.7 ms，而视觉过渡结束更早：356.6 → 319.9 ms。此结果不是 Windows WebView2 或真实 GPU 数据，不能据此默认启用原生通道。

### 本地网页能打开，但无法生成图片
- 确认从控制室的 **本机地址 → 打开** 进入。
- 源码发布模式需先执行 `npm run build`。在控制室核对当前引擎的连接和模型状态，按所选路径准备原生模型或启动 ComfyUI。

### 控制面板显示 WebUI / ComfyUI 未连接
- 确认服务进程已完全启动（非加载中）。
- 检查控制面板中的地址/端口与实际服务日志是否一致。
- 检查本地防火墙或端口占用。

### 没有生成分享链接或提示缺少 Token
- 公网隧道（cloudflared）需要连网建立，稍候几秒刷新。
- 从控制面板复制完整分享链接（包含 `?token=...`），首次访问后会自动换为安全 Cookie。

### GPT-SoVITS 已启动但显示未连接或未就绪
- 确认启动的是 `api_v2.py`。
- 若状态为“待配参考音频”，需在控制室配置参考音频的本机绝对路径及对应日文原文。

### 历史记录或图片不见了
- **网页版**：回到原浏览器、原用户配置和原访问地址读取 IndexedDB。清除站点数据会移除本地记录，无痕窗口使用独立存储。
- **桌面版**：保存在本机 SQLite 数据库中，媒体文件由 workspace 独立管理。
