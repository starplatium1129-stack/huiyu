# 绘遇 · AI-CG-Studio Blood 迁移与原生化路线图

> **基线日期**：2026-12-29（`main` 已完成 Phase C 零 Rust 切换，只读归档 tag：`archive/rust-tauri-final`）  
> **工具链**：`blood 0.0.27`（`#7bcb4607`，2026-12-30 于 Phase C/D 交界完成 `0.0.25 → 0.0.26 → 0.0.27` 升级）  
> **实测主机**：Windows 11（i5-12600KF / 32 GB RAM / RTX 4070 Ti SUPER 16 GB SM89 / CUDA 12.8），全部性能基线归档于 [benchmarks.md](benchmarks.md)。

---

## 一、最终目标与三条铁律

本项目最终架构目标明确且唯一：

1. **后端与桌面壳 100% Blood 化（✅ 已在 `main` 达成）**：已彻底替代 Rust（`runtime-rs`）与 Tauri 2（`desktop-tauri`），实现全仓零 Rust / 零 Cargo / 零 `@tauri-apps/cli`；
2. **前端现役架构（Vue 3，长期保留打磨）与原生 GPU UI（⏸️ 暂缓冻结为技术储备）**：在 Blood `0.0.27` 上完成 D1 脱敏与 D2/D3 实机探针后，经 1:1 截图实测确认当前 `pkg/ui`（Experimental）尚缺 `flex-wrap`、圆角 `object-fit: cover` 裁图、真实 `backdrop-filter` 背景模糊、原生多行自动折行 IME 与 Windows `ui.desktop` 链接支持，尚无法满足「铁律 2 · 零体验倒退」；因此**正式暂缓 Phase D/E 全量替代，现阶段定型为 `Blood 后端 + Blood 桌面壳 + Vue 3 前端` 并全力打磨日常体验**，待 Blood 上游 `pkg/ui` 补齐核心能力后再评估重启；
3. **推理与媒体底层保留 C++ / CUDA / ONNX / FFmpeg**：通过薄 C ABI FFI + 独立常驻 worker 进程 + `linear struct` 租约由 Blood 统一编排。

### 执行铁律
- **铁律 1 · 零空壳验收**：任何 HTTP 路由或桌面能力，只要仍是“假 200 / 空数组 / 跳过真实逻辑”的占位实现，一律判定为**未迁移**，不得计入完成度；
- **铁律 2 · 零体验倒退**：任何模块切换时，功能完整度、稳定性、显存峰值与实测速度不得低于原 Rust / Vue 3 生产基线；
- **铁律 3 · 先打穿后端上 `main`，再规模化铺原生 UI**：已完成后端与桌面壳生产转正，接下来先固化原生 GPU UI 底座并通过双高难探针，再逐页推进 19 页复刻。

---

## 二、当前主干真实快照（2026-12-29 · Phase C 转正后）

### 1. 全栈架构现状对账

| 维度 | `main` 当前生产状态（零 Rust / 零 Tauri） | 历史对照（`archive/rust-tauri-final`） | 客观评估 |
| :--- | :--- | :--- | :--- |
| **后端运行时** | `blood-runtime/crates/`（19 crate，**96 测 / 0 lint**，增量 `blood check` 0.7–2.3 s，缓存 1.87 GB） | `runtime-rs`（194,545 LOC，16 crate，缓存 ~55 GB） | ✅ **Phase B1–B4 + Phase C 已完工**：6 图像族管线（Anima 607 万像素 `max_diff=0`）、非阻塞 ORT/NVENC/48 kHz 语音、流式画廊、统一云端+OAuth 对话、通用 Remote Relay、AVX2 核、SQLite `ANALYZE` 与真 Minisign 验签全绿；退役模块已剥离 |
| **桌面壳 + Live2D** | `huiyu-desktop-shell` + 零 Rust `blood-runtime/native-live2d-cpp/`（`huiyu-live2d-renderer.exe` C++/D3D11+BC7，`Huiyu.exe` + `huiyu-runtime.exe`，NSIS **121.35 MiB**） | `desktop-tauri`（19,010 LOC，NSIS 181.60 MB） | ✅ **Phase B3–B4 + Phase C 已完工**：`--smoke-test` **17/17**（RSS 26.68 MiB），`bloodShellAdapter.ts` 28+ 占位清零，Live2D `AICSBC71` 磁盘缓存冷→热提速 4.22×–11.81×；切主干后正在做日常回归边角修补 |
| **前端界面** | **`src/`（Vue 3 / TS / CSS，19 个视图，现役正式主界面）** + `blood-runtime/ui/`（⏸️ 休眠技术储备：独立 `workspace.blood` + `package.lock`，15/15 单测 / 0 lint，已接入 `check:blood`） | 同 `src/`（243,922 LOC） | ✅ **现役定型为 Vue 3**：D1 脱敏与 D2/D3 原型探针已验证并封存；因 Blood `0.0.27` `pkg/ui` 视觉与多行编辑底座尚不足以无损对齐 Vue 3，暂缓 Phase D/E，优先打磨「Blood 后端 + Vue 3 前端」真实体验 |

### 2. 已验证强项与当前边界
- **已验证强项**：详细真机实测均归档于 [benchmarks.md](benchmarks.md) §5（含 Phase B1–B4 全链路门禁、`max_diff=0` 画质对照、非阻塞 P50 < 1.1 ms、Live2D BC7 4.00× 显存降幅与 Minisign 篡改拒装）。
- **必须正视的边界与待补项**：
  - `blood 0.0.27` 仍属 pre-alpha，Windows `pkg/ui` 为 `Experimental`；`http.serve` 为单线程 `WSAPoll`（阻塞任务必须继续走 `WorkerLane`/独立子进程），未捕获 runtime trap 会直接 exit 101；
  - 本机尚未安装 Vulkan SDK 与 Anima SnapRef v3 权重（当前诚实返回 `424`），CLIPSeg 缺 ONNX 权重（当前诚实返回 `503`），待环境齐备后补真机画质建档；
  - `blood 0.0.27` 官方 `ui.desktop` 包在 Windows MSVC 链接期会被编译器外部 C 门禁拒编（`win/desktop_win.c` 间接引入 SDK 头的 `__asm__` 关键字报错）；D1 已暂不绑定 `ui.desktop`，桌面文件对话框/系统集成暂由自研薄 FFI 或 `huiyu-desktop-shell` 承接，待上游 `0.0.28+` 修复后再接入。

---

## 三、后端迁移范围定界（已执行落地）

| 类别 | 覆盖范围 | 当前落地状态 |
| :--- | :--- | :--- |
| **核心必保留 · 1:1 真复刻并迁齐优化** | 多模型推理管线（Anima / MOSS / Qwen / Krea2 / H3 等）、MoSR（`2x-AnimeSharpV2_MoSR_Sharp` / `4xNomos2_hq_mosr`）/ UltraSharp / SeedVR2 DGL / Anima SnapRef v3 门禁、局部重绘/线稿/PixAI/CLIPSeg、工作区与目录事务读写/备份/依赖维护、作品画廊与缩略图、Irodori 48 kHz 语音、FFmpeg/NVENC 视频、原生 C++ Cubism Live2D D3D11+BC7 渲染器、桌面壳与 Minisign 热更新 | ✅ 已在 `main` 零空壳落地（实测见 [benchmarks.md](benchmarks.md) §5.2） |
| **抽象升级保留 · 通用远程接入层** | 原 Muse 远程接入与任务中继能力 | ✅ 已重构为通用 Remote Relay / Bridge（`/api/remote/v1/*` + `/api/muse/*` 薄适配，DPAPI 令牌 + Scope RBAC + `cloudflared` 监管） |
| **统一收口保留 · 云端 API 聊天体系** | 酒馆角色卡（V1/V2/V3）、递归世界书、真增量 `Outcome.Pull` 流式对话、提示词辅助、语音联动、ChatGPT OAuth PKCE | ✅ 已统一收口至 `/api/chat` 与云端 Provider 抽象 |
| **明确退役 · 彻底裁剪不迁移** | 旧版兼容层（Legacy Compat）、QQ / 微信伴侣通道（`huiyu-channels` / `companion_channels`）、本地聊天模型（本地 Llama / Strata 等非云端 API 聊天）、`Remacri` 旧放大器 | ✅ 已退役裁剪，仅对历史作品/目录保持旧字段无损读取 |

---

## 四、五阶段执行路线图（Phase A → Phase E）

```mermaid
flowchart LR
    PA["Phase A ✅\n真实缺口清零矩阵"] --> PB["Phase B ✅\n后端 & 桌面壳真复刻\n(B1–B4 全绿)"]
    PB --> PC["Phase C ✅\nBlood 接管 main\n(零Rust生产转正)"]
    PC --> PD["Phase D ⏸️\n原生 GPU UI 底座\n(D1–D3 探针封存)"]
    PD -.->|"上游 pkg/ui 成熟后重启"| PE["Phase E ⏸️\n19 页复刻（暂缓）"]
```

### ✅ Phase A · 真实差距审计与清零矩阵（已完成）
- 已完成全仓非退役模块盘点，并冻结通用 Remote Relay 与统一云端 API / OAuth 契约。

### ✅ Phase B · 后端与桌面壳“真复刻 + 真优化”补课（已完成 · 96 测 / 0 lint）
- **B1（推理与多族对齐）**：完成 6 模型族管线、Anima 607 万像素 `max_diff=0`、`4xNomos2_hq_mosr`、UltraSharp Hires、非阻塞 ORT `WorkerLane`、局部重绘与亚毫秒取消、SeedVR2 DGL 校验与 SnapRef v3 硬门禁。
- **B2（清零假 200 与业务闭环）**：清零占位路由；落地流式 CNG SHA-256、非阻塞 7z/NVENC、48 kHz 语音、Tavern V2/V3 + 递归世界书、`Outcome.Pull` 流式对话 + ChatGPT OAuth、SQL 分页画廊与通用 Remote Relay / Bridge。
- **B3（桌面壳与原生 Live2D）**：零 Rust C++/D3D11+BC7 `huiyu-live2d-renderer.exe`、桌面壳 `--smoke-test` 17/17 与 `bloodShellAdapter.ts` 占位清零。
- **B4（性能追平与边缘补齐）**：Live2D `AICSBC71` 磁盘缓存与逐像素 Alpha 穿透、HTTP `.br`/`.gz`/`304`/`Range 206`、Live2D Import Studio、AVX2 CPU 核、SQLite `ANALYZE` 与真 Minisign 验签热更新。

### ✅ Phase C · Blood 正式替代 Rust 接管 `main`（已切主干 · 日常回归收尾中）
- 已打只读归档 tag `archive/rust-tauri-final`；
- 已合入 `7f2ed3cba` 与 `5d1eba3c7`，彻底移除 `runtime-rs/`、`desktop-tauri/`、`@tauri-apps/cli` 与全仓 `Cargo.toml`，统一 `npm run check:blood` / `npm run wf -- check` / `npm run build` 门禁；
- **当前收尾动作**：在主力机日常使用中持续收敛边角缺陷（已合入 check 守卫、Live2D 渲染器拷贝、HiDPI 托盘菜单、Anima preflight 等热修），并清理剩余历史脚本与旧文档口径；Vulkan SDK / SnapRef v3 与 CLIPSeg ONNX 真机数据待环境就绪后补录 [benchmarks.md](benchmarks.md)。

### ⏸️ Phase D · 原生 GPU UI 工程底座与探针（已封存为技术储备，暂缓继续投入）
- **决策依据（2026-12-30 实机截图对照）**：已完成 D1 脱敏（脱离 `b0-lab`、锁定 Blood `0.0.27` 官方包、15/15 单测接入 `check:blood`）以及 D2/D3 首页与三栏绘图画室实机探针；但实拍对照表明当前 Blood `0.0.27` `pkg/ui`（Experimental）缺少 `flex-wrap`、圆角 `object-fit: cover` 裁图、真实 `backdrop-filter` 模糊、原生多行自动折行 IME 与 Windows `ui.desktop` 编译支持，强行推进违背「铁律 2 · 零体验倒退」。
- **重启门槛**：仅当 Blood 上游 `pkg/ui` 补齐上述原生排版、图像裁切/模糊与多行编辑能力后，再重新评估启动 Phase E；现阶段安装包默认不打入 `huiyu-ui-app.exe`（保留 `-IncludeNativeUi` 可选开关）。

### ⏸️ Phase E · 19 页原生复刻（暂缓，现阶段全力打磨 Blood 后端 + Vue 3 前端）
- **策略**：依托 `native-ui.json` 逐页切为默认并保留切换期回退保险；每页必须通过“1:1 视觉对照 + 全功能回归 + 帧率/内存压测”才算清零：
  1. **批次 1 · 基础与中枢**：`Home`、`Control`（设置/服务/远程中继）、`ResourceAssistant`、`Guide`；
  2. **批次 2 · 资产与图库**：`Character`、`Gallery`、`SceneExplorer`、`PopularSceneExplorer`、`SceneManager`、`Showcase`、`Lora`；
  3. **批次 3 · 核心创作台**：`PromptBuilder`（含蓝图/标签补全/生图/放大与 PSD，已裁剪局部重绘蒙版 2D 画布）、`StudioProjects`、`VideoStudio`；
  4. **批次 4 · 对话与陪伴**：`Chat`（云端 API + OAuth Provider + 世界书 + 语音）、`Companion`、`CompanionChat`、`RoomRoute`（含原生 Live2D）。
- **最终收官**：19 个页面全部验收通过后，移除 `src/`、`WebView2Loader.dll` 与前端构建链，达成全栈 **纯 Blood（GPU UI + 后端 + 桌面壳）+ C++/CUDA** 终局。

---

## 五、持续执行的工程卫生规范

1. **兼容与安全**：保留既有用户数据与无法识别的原始字段；网络/推理任务超时一律不自动重发；纯逻辑库坚持 `caps: []`，资源句柄使用 `linear struct`，HTTP 处理器严禁未捕获 runtime trap（exit 101）。
2. **工具链治理**：钉死 `blood 0.0.27` 推进 Phase D 开发，仅在阶段边界评估上游升级与 `blood rewrite`，不在功能期频繁追新。
3. **单一实测真相源**：不新增零散进度/性能日志文档，所有核验后的真机实测数据统一归入 [benchmarks.md](benchmarks.md)。
