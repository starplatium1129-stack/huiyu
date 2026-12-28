# 绘遇 · AI-CG-Studio Blood 迁移与原生化路线图

> **基线日期**：2026-12-28 · **工具链**：`blood 0.0.25`（`#02fef4fd`）  
> **实测主机**：Windows 11（i5-12600KF / 32 GB RAM / RTX 4070 Ti SUPER 16 GB SM89 / CUDA 12.8），全部性能基线归档于 [benchmarks.md](benchmarks.md)。

---

## 一、最终目标与三条铁律

本项目最终架构目标明确且唯一：

1. **后端与桌面壳 100% Blood 化**：彻底替代 Rust（`runtime-rs`）与 Tauri 2（`desktop-tauri`），实现全仓零 Rust / 零 Cargo；
2. **前端 100% Blood 原生 GPU UI 完美复刻**：基于 Blood `pkg/ui`（D3D12 + DirectWrite + Win32/IMM32）逐页达到像素级与交互级 1:1 复刻，最终彻底移除 Vue 3（`src/`）与 WebView2；
3. **推理与媒体底层保留 C++ / CUDA / ONNX / FFmpeg**：通过薄 C ABI FFI + 独立常驻 worker 进程 + `linear struct` 租约由 Blood 统一编排。

### 执行铁律（纠正早期乐观口径）
- **铁律 1 · 零空壳验收**：任何 HTTP 路由或桌面能力，只要仍是“假 200 / 空数组 / 跳过真实逻辑”的占位实现，一律判定为**未迁移**，不得计入完成度；
- **铁律 2 · 零体验倒退**：任何模块切换时，功能完整度、稳定性、显存峰值与实测速度不得低于当前 Rust / Vue 3 生产基线；
- **铁律 3 · 先打穿后端上 `main`，再规模化铺原生 UI**：后端尚未补齐真实逻辑与优化之前，不把大量精力铺在会反复返工的原生页面上。

---

## 二、最新真实基线快照（2026-12-28）

### 1. 三分支体量与真实进度对账

| 维度 | `main`（Rust / Tauri / Vue 3 现役主力） | `exp/blood-endgame-b`（`4fc42eeec` 最新 Blood 线） | 客观评估 |
| :--- | :--- | :--- | :--- |
| **后端运行时** | `runtime-rs`：**194,545 LOC**（16 crate + `src/` 21 子目录） | Blood 后端 + C shim：**~47.4k LOC**（19 crate，75/75 单测，0 lint） | 约为 Rust 体量的 **24%**；核心底层链路（SQLite/CUDA `sd.cpp`/ORT/WinHTTP/NVENC）已验证可行，但存在一批“假 200 占位路由”与大量未迁完的深度业务/优化 |
| **桌面壳 + Live2D** | `desktop-tauri`：**19,010 LOC**（含原生 Cubism/WGPU 渲染器） | `huiyu-desktop-shell`：**~3.6k LOC**（`Huiyu.exe` 850.5 KiB + `huiyu-runtime.exe` 11.0 MiB，NSIS **121.35 MiB**） | 约为 Tauri 壳体量的 **19%**；基础窗体/托盘/WebView2 桥接已通，但原生 Cubism 渲染器、全局快捷键、便携备份、自动更新等尚未补齐 |
| **前端界面** | `src/`（Vue 3 / TS / CSS）：**243,922 LOC**（19 个视图） | `blood-runtime/ui/`：**3,959 LOC**（3 crate，5/5 单测，0 lint，`huiyu-ui-app.exe` 1.80 MiB） | 约为 Vue 3 体量的 **1.6%**；B0 压测（10k 列表 P50 **7.00 ms** / P99 **7.70 ms**、CJK/IMM32/HiDPI）已验证底层可行，但当前仅为多窗联调原型，且构建耦合在 `runtime/tmp/b0-lab/upstream` |

### 2. 已验证的 Blood 底层能力与硬边界
- **已验证强项**：增量 `blood check` **0.7–2.3 s**，缓存 **1.87 GB**（vs Rust ~55 GB）；SQLite WAL/FTS5/双池写路径、CUDA `sd.cpp`（逐像素 `max_diff=0`）、DirectML/WebGPU ORT、WinHTTP Schannel + CNG SHA-256、FFmpeg/NVENC 均已在 RTX 4070 Ti SUPER 真机跑通且速度持平或快于 Rust；`pkg/ui` 已具备 D3D12 渲染、DirectWrite 中文、IMM32 输入法、圆角裁剪、纹理上传、矢量描边 `StrokeInst`、`canvas`、`editor`、`tokens/rich_text`、`motion` 动画与多窗 `Runner`。
- **必须正视的边界**：`blood 0.0.25` 仍属 pre-alpha，Windows `pkg/ui` 为 `Experimental`；`http.serve` 为单线程 `WSAPoll`（阻塞操作须移出事件循环），未捕获 runtime trap 会直接 exit 101；`blood-runtime/ui/` 尚未脱离临时目录构建。

### 3. `main`（Rust 主线）冻结与维护策略
- 在 **Phase C（Blood 正式接管 `main`）** 达成前，`main` 继续作为日常创作主力端；
- **`main` 严格冻结新功能开发**：除修通当前已合入的 `4xNomos2_hq_mosr` 放大问题外，后续仅修复实际使用中发现的缺陷与严重 bug，不再往 Rust 线叠加任何新特性。

---

## 三、后端迁移范围定界（1:1 复刻 vs 借机退役）

借彻底去 Rust 之机清理历史包袱，明确全仓模块归属：

| 类别 | 覆盖范围 | 迁移与演进策略 |
| :--- | :--- | :--- |
| **核心必保留 · 1:1 真复刻并迁齐优化** | 多模型推理管线（Anima / MOSS / SDXL 等）、MoSR / SeedVR2 7B / Anima SnapRef v3（CUDA + Vulkan 双后端）、局部重绘/Tiled/线稿/PixAI 反推/CLIPSeg、工作区与目录事务读写/备份/依赖维护、作品画廊与缩略图、Irodori / VoxCPM2 语音、H3 + FFmpeg/NVENC 视频、原生 Cubism Live2D GPU 渲染器、桌面壳与 Ed25519/minisign 安全分发升级 | **零空壳、零降级**；把 `runtime-rs` 与 `desktop-tauri` 已验证的性能优化与保护机制（资产哈希租约、OOM 自动降级、取消 0 泄漏、保留旧数据与未知字段）完整迁齐 |
| **抽象升级保留 · 通用远程接入层** | 原 Muse 远程接入与任务中继能力 | **必须保留并重构为通用命名与抽象协议**（如 Remote Relay / Remote Bridge），不再绑定单一客户端名称，同时兼容 Muse、Grok Bot 等外部远程调用与机器人接入 |
| **统一收口保留 · 云端 API 聊天体系** | 酒馆角色卡（V1/V2/V3）、递归世界书、流式对话、提示词辅助、语音联动 | **统一收口为云端 API Provider 抽象**；ChatGPT OAuth 等官方账号认证流直接归类并入云端 API 体系 |
| **明确退役 · 彻底裁剪不迁移** | **旧版兼容层**（Legacy Compat）、**QQ / 微信伴侣通道**（`huiyu-channels` / `companion_channels`）、**本地聊天模型**（本地 Llama / Strata 等非云端 API 聊天） | **不迁往 Blood**，直接退场减负；仅对历史作品/目录数据保持旧字段无损读取，不破坏既有用户资产 |

---

## 四、五阶段执行路线图（Phase A → Phase E）

```mermaid
flowchart LR
    PA["Phase A\n真实缺口清零矩阵"] --> PB["Phase B\n后端 & 桌面壳真复刻\n(消灭假200 + 迁齐优化)"]
    PB --> PC["Phase C\nBlood 接管 main\n(零Rust生产转正)"]
    PC --> PD["Phase D\n原生 GPU UI 底座\n+ 高难度能力探针"]
    PD --> PE["Phase E\n19 页逐页完美复刻\n→ 摘除 WebView2/Vue3"]
```

### Phase A · 真实差距审计与清零矩阵
- **目标**：建立客观可核查的“剩余工作账本”，彻底消除进度盲区。
- **交付物**：
  1. 逐模块对照 `runtime-rs` 与 `desktop-tauri`（剔除已确认退役模块），把 `blood-runtime` 每个路由与子系统标清为：**已真复刻 / 缺优化 / 假 200 空壳 / 完全缺失**；
  2. 冻结通用远程接入层（Remote Relay / Bridge）与云端 API（含 OAuth Provider）的统一契约定义（收口于 `contracts/`）。

### Phase B · 后端与桌面壳“真复刻 + 真优化”补课
- **目标**：把当前 ~24% 体量的 Blood 后端与 ~19% 体量的桌面壳补齐到 **100% 真实生产级**。
- **B1 · 推理与模型管线真对齐（最高优）**：
  - 迁齐 `huiyu-inference` 核心能力与优化：多模型族完整管线、局部重绘与蒙版合成、资产 SHA-256 租约、OOM 恢复、ConvRot H256 INT8 / TeaCache / EasyCache、热驻留与亚毫秒取消；
  - 补齐新一代模型真机验收：安装 Vulkan SDK 完成 **Anima SnapRef v3（CUDA + Vulkan）** 双后端实测（含非 Anima v3 底模硬门禁）；完成 **SeedVR2 7B INT8** 真机图片/视频实跑与画质/显存建档；统一 MoSR（`2x-AnimeSharpV2_MoSR_Sharp` / `4xNomos2_hq_mosr`）与旧权重元数据兼容。
- **B2 · 消灭所有假 200 空壳与补齐业务**：
  - 彻底清除主线兼容路由层（`main_parity_routes`）中的占位返回；
  - 补齐完整任务队列与工作区存储索引、资源按需下载/安装/回滚/Ed25519 验签/7z 安全解包、目录完整导入导出与级联依赖检查、反推角色融合、完整视频工作流与语音链路；
  - 按新抽象落地**通用远程接入层**（兼容 Muse / Grok Bot 等）与**统一云端 API 聊天体系**（含 OAuth Provider）。
- **B3 · 桌面壳与原生 Live2D 真复刻**：
  - 补齐原生 Cubism Live2D GPU 渲染（不依赖 WebView2 Canvas 降级）；
  - 补齐全局快捷键、剪贴板感知、完整托盘菜单、便携备份、自动更新与安装覆盖迁移校验。
- **退出门禁**：清单内 0 假 200 空壳；全套单测/契约测/真机 E2E 全绿；关键路径同机实测持平或优于 Rust 并入档 [benchmarks.md](benchmarks.md)。

### Phase C · Blood 正式替代 Rust 接管 `main`（真·零 Rust 生产主线）
- **目标**：结束双分支维护，让零 Rust 的 `Vue 3 + Blood + C++ + CUDA` 成为唯一生产主干。
- **执行步骤**：
  1. 为现役 Rust / Tauri 生产版打只读归档 tag（如 `archive/rust-tauri-final`）；
  2. 将收敛并经 1–2 周主力创作回归验证通过的 Blood 线合入 `main`，移除 `runtime-rs/`、`desktop-tauri/` 与 `@tauri-apps/cli`；
  3. 统一主线 CI/本地门禁（`blood check && blood lint && blood test`、`npm run wf -- check`、`npm run build`、安装包构建）。

### Phase D · 原生 GPU UI 工程底座固化 + 高难度能力探针
- **目标**：在铺开 19 个页面之前，先建好可长期维护的 UI 工程基建，并正面攻克最难的交互与渲染关卡。
- **D1 · 工程基建脱敏**：
  - 彻底解除 Blood UI 构建脚本对 `runtime/tmp/b0-lab/upstream` 的耦合，固化 `pkg/ui` 及配套包（`abi`/`color`/`gpu`/`motion`）的离线锁定与单命令可复现构建，并纳入统一 `check/lint/test` 门禁。
- **D2 · 生产级 `huiyu-ui-kit` 组件与图形底座**：
  - 按 `DESIGN.md` 1:1 复刻设计令牌、多主题色板、字阶与动效曲线；
  - 补齐生产控件：多行中文 IME 富输入、下拉/Popovers/Modal/Tooltip/ContextMenu、文件拖放、虚拟网格/瀑布流、Markdown 富文本、完整三语、原生音视频与 Live2D 纹理帧合成接口、以及自定义 2D GPU 画布与 PSD 读写 C/C++ FFI。
- **D3 · 高难度技术探针（先啃最硬的骨头）**：
  - 选取最复杂的两项核心交互做成 1:1 复刻探针并真机验收：
    1. **提示词工作台 + 局部重绘蒙版 GPU 画布**（缩放/平移/笔刷/撤销重做/实时预览）；
    2. **关系/节点图 + 复杂中文 IME 表单与弹窗交互**。
  - **进入 Phase E 硬门槛**：探针在视觉保真度、交互手感、中文输入、HiDPI 与帧率内存上全面达到或超越 Vue 3 版本。

### Phase E · 19 个页面逐页完美复刻 → 摘除 WebView2 与 Vue 3
- **策略**：依托 `native-ui.json` 逐页切为默认并保留切换期回退保险；每页必须通过“1:1 视觉对照 + 全功能回归 + 帧率/内存压测”才算清零：
  1. **批次 1 · 基础与中枢**：`Home`、`Control`（设置/服务/远程中继）、`ResourceAssistant`、`Guide`；
  2. **批次 2 · 资产与图库**：`Character`、`Gallery`、`SceneExplorer`、`PopularSceneExplorer`、`SceneManager`、`Showcase`、`Lora`；
  3. **批次 3 · 核心创作台**：`PromptBuilder`（含蓝图/标签补全/生图/放大/蒙版与 PSD）、`StudioProjects`、`VideoStudio`；
  4. **批次 4 · 对话与陪伴**：`Chat`（云端 API + OAuth Provider + 世界书 + 语音）、`Companion`、`CompanionChat`、`RoomRoute`（含原生 Live2D）。
- **最终收官**：19 个页面全部验收通过后，移除 `src/`、`WebView2Loader.dll` 与前端构建链，达成全栈 **纯 Blood（GPU UI + 后端 + 桌面壳）+ C++/CUDA** 终局。

---

## 五、持续执行的工程卫生规范

1. **兼容与安全**：保留既有用户数据与无法识别的原始字段；网络/推理任务超时一律不自动重发；纯逻辑库坚持 `caps: []`，资源句柄使用 `linear struct`，HTTP 处理器严禁未捕获 runtime trap（exit 101）。
2. **工具链治理**：钉死 `blood 0.0.25` 推进主干开发，仅在阶段边界（如 Phase C / Phase D 交界）评估上游升级与 `blood rewrite`，不在功能期频繁追新。
3. **单一实测真相源**：不新增零散进度/性能日志文档，所有核验后的真机实测数据统一归入 [benchmarks.md](benchmarks.md)。
