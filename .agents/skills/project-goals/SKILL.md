---
name: project-goals
description: >-
  Measurable success metrics, verified current numbers, targets, and explicit unmeasured
  gaps for AI-CG-Studio and each subsystem (frontend, inference, voice/media, storage/catalog,
  desktop shell, and Blood migration). Load when judging whether a change moves the needle
  or satisfies "done".
---

# 绘遇 · AI-CG-Studio 项目目标与量化指标（Project Goals）

> **口径基准**：2026-12-29 `main`（Phase C 零 Rust 切换后，原 Rust/Tauri 归档于 `archive/rust-tauri-final`）。GPU 实测均采自同一台 Windows 开发机（RTX 4070 Ti SUPER 16 GB SM89 / CUDA 12.8 / 32 GB RAM / i5-12600KF），详细档案见 `docs/benchmarks.md`，架构终局见 `docs/blood-migration-roadmap.md`。**任何未标实测命令或列在文末盲区内的指标一律视为“未知”，不得猜测。**

## 1. 仓库全局（Repo-Wide Quality & Delivery）

| 指标 | 当前实测 | 目标 | 校验入口 |
| :--- | :--- | :--- | :--- |
| 静态门禁与契约测试 | `test:contracts` 全绿、死文件 **0**、死导出 **0**、孤儿脚本 **0**、UI 契约 **0** 违规、i18n **0** 遗漏 | 全绿（全部为 **0** 违规） | `npm run wf -- check --all`、`npm test` |
| Blood 工作区健康度 | 22 个 crate、`blood 0.0.27`、**0** 编译/lint 错误，全仓零 Rust / 零 Cargo；`--lto thin` 发布编译 | **0** 编译/lint 错误，纯逻辑库坚持 `caps: []` | `npm run check:blood`、`npm run wf -- check` |
| Windows 全量安装包体积 | Blood NSIS **121.35 MiB**（较原 Rust/Tauri 181.60 MB 瘦身 **−33.2%**） | 维持 **≤ 130 MiB** | `npm run package:blood` / `docs/benchmarks.md §5.1` |
| 根指令与文档信噪比 | `AGENTS.md` ~305 B（盲法消融总中位数 **16.00/20** vs 旧版 10.50/20） | **0** 新增零散计划/交接/性能日志文档，实测统一归档 `docs/benchmarks.md` | `npm run wf -- docs:check` |

## 2. 前端 SPA（`src/` · Vue 3 / Vite，19 个视图，Phase E 前现役界面）

| 指标 | 当前实测（2026-12-28） | 目标 | 校验入口 |
| :--- | :--- | :--- | :--- |
| 入口静态闭包 JS | **369.4 KiB** | **≤ 390.0 KiB**（告警线 351 KiB） | `node scripts/maintenance/check-bundle-budget.ts` |
| 入口 CSS | **99.8 KiB** ⚠️ 仅余 0.2 KiB | **≤ 100.0 KiB**（禁止再混入入口样式，择机压回 ≤ 90 KiB） | `node scripts/maintenance/check-bundle-budget.ts` |
| 最大单路由 JS / CSS / 路由静态闭包 | `CompanionView` **58.8 KiB** / **44.2 KiB** / **650.0 KiB** | **≤ 140.0 KiB** / **≤ 115.0 KiB** / **≤ 736.0 KiB** | `node scripts/maintenance/check-bundle-budget.ts` |
| 最大懒加载块 & 首页重依赖越界 | `_live2d-runtime` **897.5 KiB**；首页重依赖越界 **0**（Homepage static JS 766.7 KiB） | **≤ 1000.0 KiB**；重依赖越界恒为 **0** | `check-bundle-budget.ts` + `first-screen-deps.ts` |
| 动效合成器合规 | 布局属性补间 **1**（豁免 1/基线 1）；重绘型 `box-shadow` 警告 **2** | 未豁免布局补间 **0**，基线只降不升；清零 2 处重绘过渡 | `npm run lint:animations -- --check` |
| 6 主题对比度（WCAG AA） | 文字 < 4.5:1 **0** 项；非文字 < 3:1 **0** 项；SFC 局部 2,500 处 **0 FAIL**（豁免 2） | 恒为 **0 FAIL** | `npm run lint:contrast` |
| 单文件冗余导出 | **114** 个（死文件 0 / 死导出 0） | 死文件/死导出恒为 **0**，随重构持续下降 | `node scripts/maintenance/audit-dead-code.ts --check` |

## 3. 图像与视觉推理（`blood-runtime/crates/huiyu-sd-cpp-ffi` + `huiyu-http-slice` / `tools/inference/`）

| 指标 | 当前实测（4070 Ti SUPER 16 GB，Blood 实测） | 目标 | 校验入口 |
| :--- | :--- | :--- | :--- |
| Anima v1.6 `832×1216` 30 步（`RCAS=0.75`） | 冷 **8,685.7 ms**；热无 TeaCache **7,244.9 ms**；热 TeaCache(`0.10`) **4,335.6 ms**（607 万像素 **100% bit-exact `max_diff=0`**） | 维持与原 Rust 基线持平或更快且 `max_diff = 0` | `docs/benchmarks.md §5.2` |
| 热取消确认 & LoRA 零残留 | 热取消 ACK **21.4 ms**，`activeLeases = 0`；内联 `<lora:...>`（3,515.7 ms）后复跑 `max_diff = 0` | 取消确认 **≤ 150 ms**；取消/切 LoRA **0** 泄漏与残留 | `docs/benchmarks.md §5.2` |
| 高清放大（`4xNomos2_hq_mosr` / `4x-UltraSharp`） | `4xNomos2_hq_mosr` `1024×1536→2048×3072` **2,309.3 ms** / `1536×2048→2304×3072` **4,103.7 ms**；UltraSharp Hires-Only（8 步）**13,948.7 ms** | 不回退，保持等比 3072px 上限与 `Remacri` 显式 400 拒绝 | `docs/benchmarks.md §5.2` |
| 非阻塞 ORT & 局部重绘 | 冷 PixAI WebGPU（2,296 ms）/ MangaLine DML（846 ms）期间并发 `/api/health` **P50 = 0.70–0.84 ms**；`anima_inpaint` 12 步 **4,596.3 ms**（遮罩外 `max_diff=0`） | 重任务期间网关 P50 **< 2 ms**，遮罩外逐像素保真 | `docs/benchmarks.md §5.2` |
| 16 GB 多引擎并发共存 | VoxCPM2 `q4_int8` + Anima 8 步：峰值 **12,361 MiB**（最低余量 **3,701 MiB**，0 OOM） | 16 GB 零 OOM，音频/出图逐字节一致 | `docs/benchmarks.md §1` |

## 4. 语音与视频媒体（`huiyu-media-core` / `huiyu-http-slice` / `tools/{voxcpm,h3}-native`）

| 指标 | 当前实测（4070 Ti SUPER 16 GB） | 目标 | 校验入口 |
| :--- | :--- | :--- | :--- |
| Irodori / VoxCPM2 48 kHz 语音 | Irodori 非阻塞冷合成 **1,394 ms**（并发 `/api/health` P50 **1.03 ms**），LRU 命中 **1.2–12.3 ms**；VoxCPM2 `q4_int8` 首块 **46 ms** / RTF **0.137** | 非阻塞并发 P50 **< 2 ms**；VoxCPM2 首块 **≤ 50 ms** / RTF **≤ 0.15** | `docs/benchmarks.md §1, §5.2` |
| MiniMax H3 Ref2VA 视频 | `832×480` 73 帧含封装 **44.47 s**（直通 NVENC 写盘 **1.04 MiB**）；3,072 MiB 预算压测峰值 **5,740 MiB** | **≤ 45 s**；低显存预算不 OOM 且输出逐字节一致 | `docs/benchmarks.md §1` |
| 媒体探测与 NVENC 导出 | 纯 Blood `probe_mp4` 零转码 `-c copy`；`WorkerLane` `h264_nvenc` 期间并发 `/api/health` P50 **1.01 ms**；10 s 1080p60 NVENC **4.209 s**（SSIM **0.9973**） | 常规 MP4 零 `ffprobe` 派生；导出速度与 SSIM 不回退 | `docs/benchmarks.md §1, §5.2` |

## 5. 目录、存储与分发（`huiyu-sqlite-ffi` / `huiyu-workspace-core` / `huiyu-resources-core`）

| 指标 | 当前实测（真实 195 MB 目录库 / Release） | 目标 | 校验入口 |
| :--- | :--- | :--- | :--- |
| SQLite 核心热查询 | `record` **113 µs**、`browse` **238 µs**、`blueprints` **334 µs**、写补丁 **0.85 ms**；120 作品索引分页 **0.85 ms**；`tasks_recovery_scan_v2` + 自动 `ANALYZE` 就绪 | 全部保持 **< 1.0 ms**，`sqlite_stat1` 守护有效 | `docs/benchmarks.md §5.1–5.2` |
| 流式哈希与 Minisign 热更新 | 1 MiB 流式 CNG SHA-256（32 MiB **15.4 ms**）；`--test-updater` 真 `ED` BLAKE2b-512+Ed25519 验签通过，篡改 1 字节自动删包拒装 | 全部 fail-closed 验签/验哈希，吞吐不回退 | `docs/benchmarks.md §5.1–5.2`、`npm test` |

## 6. 桌面壳与原生 Live2D（`huiyu-desktop-shell` + `blood-runtime/native-live2d-cpp/`）

| 指标 | 当前实测 | 目标 | 校验入口 |
| :--- | :--- | :--- | :--- |
| 原生 C++/D3D11+BC7 Live2D 渲染器 | `nene` 8192² 显存 **357.9→89.48 MB（4.00×）**、**2.16 ms/帧**、`AICSBC71` 缓存冷 480→热 **113.72 ms**；`natsume` 14×4096² **0.83 ms/帧**、冷 3,744→热 **317.12 ms** | 保持 4× BC7 显存压缩、热启动磁盘缓存与 0 FFI 泄漏 | `docs/benchmarks.md §5.2` |
| 零 Rust 桌面壳烟雾门禁 | `huiyu_desktop_shell.exe --smoke-test` **17/17 全绿**（RSS **26.68 MiB**），`bloodShellAdapter.ts` 占位 0 项 | **17/17** 全绿，RSS **≤ 35 MiB** | `docs/benchmarks.md §5.2` |

## 7. Blood 终局原生 UI 迁移（Phase D → Phase E）

| 指标 | 当前实测（2026-12-29） | 目标（Phase D / Phase E 退出门禁） | 校验入口 |
| :--- | :--- | :--- | :--- |
| 后端与桌面壳 Blood 化 | **100%** 非退役模块已在 `main` 零 Rust 转正（96 测 / 0 lint） | 维持日常回归零倒退，补齐外部环境缺口真机实测 | `npm run check:blood`、`docs/blood-migration-roadmap.md` |
| 原生 GPU UI（`blood-runtime/ui/`） | ⏸️ **已暂缓封存为技术储备**：独立 `workspace.blood` + `package.lock`（Blood `0.0.27` 官方包），15/15 单测 / 0 lint，已接入 `check:blood` | 现役定型 **Blood 后端+桌面壳 + Vue 3 前端**；待 Blood 上游 `pkg/ui` 补齐 `flex-wrap`/圆角裁图/背景模糊/多行自动折行 IME 后再评估重启 | `npm run check:blood`、`docs/blood-migration-roadmap.md` |

## 8. 暂不可测量 / 缺失基线（Unmeasured — 严禁臆测）

以下项目当前**没有可自动复现或跨机核验的数据**，任何相关提案必须先补最小真机测量，不得外推：

- **实体 6 GB / 8 GB 显卡、RTX 30/50 系与 Windows 慢盘断电恢复**：当前所有 GPU 实测仅来自单台 RTX 4070 Ti SUPER 16 GB；
- **Anima SnapRef v3（CUDA + Vulkan）真机实跑与 SeedVR2 7B INT8 实际图/视频输出画质建档**：当前本机未安装 Vulkan SDK 与 v3 权重（接口诚实返 `424`），SeedVR2 仅通过 `dryRun` 的 `sd_dgl_check`；
- **CLIPSeg 自动语义遮罩真机端到端耗时与精度**：当前本机未部署 CLIPSeg ONNX 权重（接口诚实返 `503`）；
- **WebView2 真实硬件渲染切页帧率与桌面冷启首帧曲线**：现有 34.6 FPS 数据来自无头 Chrome 关 GPU，不代表 WebView2 硬件渲染；
- **原生 GPU UI 复杂交互探针（提示词工作台实时预览 / 节点图 / 多行中文 IME；已裁剪局部重绘蒙版画布）帧率与内存**：Phase D 尚未启动。
