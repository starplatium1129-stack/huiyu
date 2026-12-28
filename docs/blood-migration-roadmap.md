# 绘遇 · AI-CG-Studio Blood 渐进迁移路线图

> **制定与更新依据**：基于分支 `exp/blood-migration` 在 Windows 11（i5-12600KF / 32 GB RAM / RTX 4070 Ti SUPER 16 GB）上对 `blood 0.0.25` 完成的 **Phase 0 → Phase 4（终局 A 100% 彻底零 Rust / 零 Tauri 达成）** 实测（**19 个 Blood crate、74/74 单测、0 lint findings**，已移除本分支 `desktop-tauri/`、`runtime-rs/` 与 `@tauri-apps/cli`，可独立构建零 Rust 桌面壳 `Huiyu.exe` 850.5 KiB + 网关 `huiyu-runtime.exe` 11.0 MiB 与 **121.34 MB** NSIS 安装包，并通过 [switch-to-blood-main.ps1](../scripts/switch-to-blood-main.ps1) 原地切换主力端，全部结论均有同机 1:1 实测数据支撑，详见 [benchmarks.md](benchmarks.md) 第 8 节）。

---

## 一、战略定位与双终局目标

本迁移不是“为了重写而重写”，而是以极低成本同时推进三件事：
1. **真实负载体检**：用绘遇的 2K 图像热核、64 MiB 媒体流、195 MiB 活 `-shm` WAL + FTS5 主库、本地 HTTP 网关与 GPU/VRAM 调度持续检验 Blood 的真实能力与硬边界；
2. **Rust 主线冻结功能迭代**：此前已向 `main` 反哺合入 6 项零 Blood 生产优化；**即日起 `main`（Rust 主版本）冻结新功能开发**，所有新特性（MoSR/SeedVR2 放大、Anima SnapRef v3 参考图等）一律直接在 Blood + C++ + CUDA 架构落地，不再双端重复维护；
3. **平滑走向零 Rust 架构**：按“先出可日常体验的 v0.1 内测版 → 彻底去 Rust 化（终局 A）→ 视 `pkg/ui` 成熟度按需原生化界面（终局 B）”分步演进，进可攻、退可守。

| 阶段形态 | 桌面壳 | 前端界面 | 后端与推理引擎 | 是否依赖 Rust / Cargo |
| --- | --- | --- | --- | --- |
| **当前生产基线** | Tauri 2（Rust，15.7k LOC） | Vue 3（147.2k LOC，WebView2） | Rust（121.2k LOC）+ C++ + CUDA | 是（构建缓存 ~54.9 GB） |
| **终局 A（务实彻底去 Rust）** | 超薄 Blood + Win32/WebView2 C ABI 壳 | 保留 Vue 3（零重写空窗） | **Blood + C++ + CUDA** | **否（零 Rust）** |
| **终局 B（远期全栈 Blood）** | Blood `pkg/ui` 原生窗口 | Blood `pkg/ui`（D3D12 + DirectWrite） | **Blood + C++ + CUDA** | **否（零 Rust、零 WebView2）** |

```mermaid
flowchart LR
    UI["Vue 3 工作台 (147k LOC) / 远期可选 pkg/ui"] --> SHELL["超薄桌面壳 (huiyu-desktop-shell: 456.5 KiB Blood + Win32/WebView2)"]
    SHELL --> GW["本地 HTTP/SSE/SHM 控制与只读网关 (Blood pkg/http)"]
    GW --> PURE["纯逻辑 / 协议 / 显存调度 / 图像媒体核 (Blood caps:[])"]
    GW --> DB["主库读写 + FTS5 (sqlite3 C FFI) + 种子库 (bsqlite)"]
    GW --> EDGE["外网 HTTPS / 流式 SSE / 断点续传验签 (huiyu-net-ffi: WinHTTP Schannel + CNG)"]
    GW --> GPU["常驻推理子进程 (Blood 编排 + C++/CUDA: sd.cpp / ort / VoxCPM2 / NVENC)"]
```

---

## 二、Blood `0.0.25` 实测能力与硬边界总表

| 能力支柱 | 实测强项（已验证优势或持平） | 实测硬边界（必须规避或等上游补齐） | 工程定位 |
| --- | --- | --- | --- |
| **编译体验与产物** | 增量 `check` **0.7–2.3 s**，全工作区 `check+lint+test` **11–16 s**；总缓存 **1.87 GB**（vs Rust **54.9 GB**）；网关 exe 仅 **808 KiB** / RSS **5.1 MiB** | `0.0.25` 属 pre-alpha，1.0 前不承诺向后兼容；`blood pkg` 用 git partial-clone 拉大包（如 `pkg/ui` 416 文件）在直连 GitHub 断连时脆弱 | 钉死 `toolchain` 版本，核心依赖离线可锁定 |
| **纯逻辑与控制调度**（[huiyu-control](../blood-runtime/crates/huiyu-control/package.blood)、[huiyu-media-core](../blood-runtime/crates/huiyu-media-core/package.blood)） | `caps: []` 零权限；`plan_reclamation` **7.3 ns**、`redact` 零正则 **1.89 vs 2.51 µs**、`interrupt_json` **0.71 vs 3.20 µs**、`mp4_probe` **115.5 ns**、`AviLastFrameScanner` **0.011 ms** | 1:1 照搬重像素核略慢于 Rust（无 `mimalloc` + 剩余边界检查），需按 Blood 惯用法重写 | **主力迁移区：立即持续迁入并反哺 `main`** |
| **本地 HTTP 与 SQLite 存储**（[huiyu-http-slice](../blood-runtime/crates/huiyu-http-slice/src/lib.blood)、[huiyu-sqlite-ffi](../blood-runtime/crates/huiyu-sqlite-ffi/src/pool.blood)） | `linear struct` 编译期防句柄泄漏；14 条 195 MiB 活库路由 100% 语义一致（11 条全载荷逐字节一致），桌面 `c=1` **11/14 胜/平**优化后 `axum 16t`；16c×16k 压测 0 错 / RSS 稳在 30.7 MiB | `http.serve` 单线程 `WSAPoll`（阻塞调用须移出事件循环）；未捕获 runtime trap 直接 exit 101；`bsqlite` 拒读 Windows `-shm` 与 FTS5（须走 C `sqlite3` FFI）；12.4 MiB 巨包 `std.json.encode` 两遍扫描偏慢（51 vs 31 ms） | **已具备承接本地只读/编排网关能力，严禁 trap** |
| **C++/CUDA 与系统边界** | `extern service` + `linear struct` 天然适合封装 `SdCtxHandle`/`VramLease`/SHM 租约，编译期堵死显存/句柄泄漏 | 启用 `PoolTasks` 的 Windows `cdylib` 不可 `FreeLibrary` 卸载；C++ 线程回调 Blood 须严守 `blood_thread_enter/leave`（优先改原子标志/环形缓冲轮询）；`pkg/tls` 与 `std.crypto` 未审计不可直连外网 | **推理走独立常驻 worker 进程隔离，TLS 暂走 WinHTTP/Rust 边界** |
| **原生桌面 UI (`pkg/ui`)** | 已具备零外置 DLL 的 Windows 原生后端（D3D12 + DirectWrite + Win32/DComp + IMM32 + UIA） | 0.0.25 Windows CI 与中文 IME/大列表/跨屏 HiDPI 尚未实战验证；绘遇 147k LOC Vue 3 重度依赖 `@vue-flow`/`@ikijs`/`ag-psd`/Live2D | **终局 A 保留 Vue 3；仅用独立小工具窗口验证终局 B 可行性** |

---

## 三、已完成进度与反哺成果（Phase 0 → Phase 2-C）

### 已合入 `main` 的 6 项纯生产反哺（零 Blood 依赖）
1. `d18ee22d0` `MangaScreen`（194.8 → **128.1 ms**，1.52×，0 像素差）
2. `3f58bbe89` `mp4_probe` `BoxCursor`（578.6 → **140.3 ns**，4.12×）
3. `cddfb767b` `AviLastFrameScanner` ping-pong 延迟拷贝（3.401 → **0.012 ms**，283×）
4. `d1ada1da4` `check-doc-links.ts` 文档优先早停（257.8 → **201.9 ms**）
5. `1ae681936` `huiyu-catalog` + `catalog/http.rs` 零 DOM `RawValue` + `PageRowData` + `prepare_cached` + `sqlite_stat1` 防毒化护栏（**1.23×–2.24×**，根治 61×–186× 规划器退化）
6. `2f8d3eca0` `character_bundle_raw` + `archive` 零解析快路径（`bundle_nene` 345.7 → **204.8 µs**，`bundle_hina` 1,035 → **460.7 µs**、P95 12.5 → **0.58 ms**）

### 当前 `exp/blood-migration` 工作区（19 crates / 74/74 tests / 0 lint / 零 Rust）
- **Phase 0 ✅**：钉死 `blood 0.0.25`，打通 `huiyu-manga-screen`（含 Windows `cdylib`）、`huiyu-http-slice`、`huiyu-catalog-sqlite` 三支柱摸底。
- **Phase 1 ✅（P1-1 ~ P1-4）**：完成 `huiyu-contracts`、`huiyu-desktop-protocol`、`huiyu-media-core`、`huiyu-catalog-sqlite` 种子层、`huiyu-doc-check`（93.3 ms vs Node 201.9 ms）。
- **Phase 2-A & 2-B ✅**：完成 `huiyu-sqlite-ffi` 安全 C shim + `linear struct` 15+ 槽常驻只读连接池 + `huiyu-http-slice` 双引擎生产路由 + 32 项对抗 fuzz 零 trap + 16 并发 16,000 次活库稳态压测。
- **Phase 2-C ✅**：目录热视图 `GET /api/catalog/character?id=...` 与核心 HTTP 投影流 14 路由全对齐；纯逻辑 crate [huiyu-control](../blood-runtime/crates/huiyu-control/package.blood)（`voice_budget`、`vram_scheduler`、`redact`、`operations`）全量迁移与 1:1 压测完胜。
- **Phase 2-D ✅**：完成 [huiyu-gpu-ffi](../blood-runtime/crates/huiyu-gpu-ffi/package.blood) 真机闭环——`nvcuda+nvml` 零 CUDA Context 显存采样（**0.69 µs** vs Rust 1.73 µs，2.51×）+ `GlobalMemoryStatusEx`（365.7 ns，持平）+ 编译期 `linear struct VramLease`（29.0 ns/op，0 泄漏）+ 直连 `huiyu-control` 调度（`/api/control/vram-scheduler` P50 **30.9 vs 38.6 µs**，1.25×）+ `http.Outcome.Sse` + `SseHub` + C 原子取消（端到端 TCP `DELETE` → SSE `cancelled` P50 **0.38 ms** / C 线程唤醒 **6 µs**）。
- **Phase 3-1 ~ 3-3 ✅**：完成 [huiyu-sd-cpp-ffi](../blood-runtime/crates/huiyu-sd-cpp-ffi/package.blood) + [sd_routes.blood](../blood-runtime/crates/huiyu-http-slice/src/sd_routes.blood) **Blood HTTP SSE + C++ + CUDA 全特性生图闭环**（零 Rust、零 Python）——独立常驻 worker + PID 校验 Named Pipe + `file_access` 动态 LoRA 白名单 + Pagefile SHM（含 512 KiB 预览槽）+ Kill-On-Close Job + `linear struct SdAsyncSession`/`VramLease` + 纯 Blood PNG 双向编解码器；在 RTX 4070 Ti SUPER 上 1:1 对照 Rust 达到 **607 万字节 `max_diff=0` 逐像素一致**（热出图 **2,950 vs 2,949 ms**、冷载 **77 vs 111 ms**、取消 **2.22 vs 3 ms**），HTTP 端跑通实时 `preview:proj` 预览流（`104×152` PNG）、`ayachi_nene` LoRA 热挂（**3,398 ms**）、SHM `img2img`（**2,608 ms**）与 `inpaint`（**3,164 ms**）。
- **Phase 3-4 ✅**：完成 [huiyu-sqlite-ffi](../blood-runtime/crates/huiyu-sqlite-ffi/src/write.blood) + [huiyu-http-slice](../blood-runtime/crates/huiyu-http-slice/src/catalog_routes.blood) **目录完整事务读写闭环**——WAL 读写双池隔离（`SqliteCatalog.NativeRw` 独立读/写互斥锁，`--live` 默认只读防误写，`--live-rw` 显式开写）、`BEGIN IMMEDIATE` + `PRAGMA synchronous=FULL` + `expectedRevision` 乐观锁（409）、零 DOM `std.json.DocNode` 无损递归补丁（保留全部未知/旧字段 + `generatedRecipe` 不可改写护栏）、FTS5 触发器增量同步、`relationsV1` 关系校验与重认证、以及与 Rust **双向二进制兼容的 `HYZ1` zlib 历史快照**（`GET /api/catalog/history` + `GET /api/catalog/record?revision=N` + `POST /api/catalog/changes`）；195 MiB 克隆活库 1:1 实测无损补丁 **0.85 ms vs Rust 1.74 ms（2.05×）**、新建 **6.09 vs 6.47 ms**、10 条批写 **8.56 vs 9.13 ms**、HTTP 并发读写 **1.12 ms / 1.72 ms**（0 `SQLITE_BUSY`）。
- **Phase 2-E ✅（Phase 2 全部收官）**：完成纯 Blood [huiyu-chat](../blood-runtime/crates/huiyu-chat/package.blood)（`caps: []`，酒馆 V1/V2/V3 卡片解析与校验、递归世界书匹配、SSE 分帧 + OpenAI Responses 工具调用流解码、`[[voice-ja]]` 日语语音流式切句 + Irodori 语气情绪分析、API 端点/供应商/多模态校验）与 [huiyu-cli](../blood-runtime/crates/huiyu-cli/package.blood)（`caps: []`，现代/旧版工具参数规范化、群聊范围守卫 `DRAWING_SCOPE_DENIED`、RFC 3986 路由编译），并接入 `huiyu-http-slice`；1:1 实测 5/5 全面快于 Rust `--release`（实卡 `nene.json` 解析 **2.1 vs 8.2 µs, 3.90×**、24 条递归世界书 **11.1 vs 26.5 µs, 2.39×**、日语语音+Irodori **5.7 vs 9.7 µs, 1.70×**、SSE+Responses 流 **2.5 vs 5.6 µs, 2.24×**、CLI 守卫+路由 **0.8 vs 1.2 µs, 1.50×**）。
- **Phase 3-5 ✅**：完成 [huiyu-net-ffi](../blood-runtime/crates/huiyu-net-ffi/package.blood) + [net_routes.blood](../blood-runtime/crates/huiyu-http-slice/src/net_routes.blood) **Windows 原生外网 TLS / 流式 SSE / 单遍断点续传下载边界**——直链 OS `winhttp`（Schannel TLS 1.2/1.3 + 系统根证书）+ `bcrypt`（CNG 硬件 SHA-256）+ `ws2_32`（14 段 IPv4/IPv6 SSRF 护栏），完全绕开未审计 `pkg/tls` / `std.crypto`；`linear struct NetStream`/`DownloadJob` 保证句柄零泄漏，显式配置 `WINHTTP_OPTION_RECEIVE_RESPONSE_TIMEOUT` + 超时不自动重发（504）；32 MiB CNG SHA-256 **15.40 ms（2,077.6 MiB/s）** 与 Rust `aws-lc-rs`（15.43 ms）/`sha2`（15.40 ms）硬件极限持平，真实公网 `https://example.com` 200 通过，9 场景实时 E2E 全绿（OpenAI Responses SSE + Irodori 情绪 + 工具流、TTFB/流中超时 504 零重试、IMDS 403 SSRF、32 MiB 单遍下载 **69.2 ms / 462.6 MiB/s**、50% `Range` 续传 **54.7 ms**、409 不覆盖、错 SHA/HTML 拒收、`DELETE` 原子取消到 SSE **19.3 ms**）。
- **Phase 3-6 ✅**：完成 [huiyu-ort-ffi](../blood-runtime/crates/huiyu-ort-ffi/package.blood) + [ort_routes.blood](../blood-runtime/crates/huiyu-http-slice/src/ort_routes.blood) **Windows 动态 ONNX Runtime（DirectML / WebGPU D3D12 / CPU）视觉推理边界**——零静态 `.lib`、零 `ort-sys`，以冻结的 ORT C API v17 精确槽位表安全预加载 `DirectML.dll` + `dxcompiler.dll` + `onnxruntime.dll`，`linear struct LeasedOrtSession` 强绑定 `huiyu-gpu-ffi` `VramLease` 与 `RunOptionsSetTerminate` 原子取消；真机 RTX 4070 Ti SUPER（1024×1536 高清真图）1:1 实测：172.5 MB MangaLine（DirectML）冷载 **555.4 vs 1,013.5 ms（1.82×）**、热推理 **157.8 vs 158.0 ms**（vs CPU 6,499 ms，**41.2×**），157 万像素与 Rust 生产 `max_diff = 1`；980 MB PixAI Tagger v1.0（WebGPU D3D12，30,877 类）冷载 **1,347–1,698 ms**、热推理 **437.0 ms**、纯 Blood 30,877 类排榜 **0.97 ms**、Top-8 标签 **8/8 完全一致**（`rating:g 0.8115` vs `0.8118`）；HTTP 常驻热命中 `loadMs = 0` 且 `/api/ort/unload` 释放后租约精确归 0。
- **Phase 4-1 ~ 4-3 ✅（终局 A 零 Rust 桌面壳与现役 Vue 3 前端双轨直连达成）**：完成 [huiyu-desktop-shell](../blood-runtime/crates/huiyu-desktop-shell/package.blood)（零 Rust/Tauri/ATL/静态 `.lib`，产物 **456.5 KiB**）+ [static_dist.blood](../blood-runtime/crates/huiyu-http-slice/src/static_dist.blood) + [bloodShellAdapter.ts](../src/platform/desktop/bloodShellAdapter.ts)（在 [hostApi.ts](../src/platform/desktop/hostApi.ts) 与 [documentPolicy.ts](../src/router/documentPolicy.ts) 实现零侵入双轨回退：有 Tauri 走 Tauri、无 Tauri 且有 Blood Shell 走 Blood Shell，零改动任何 `.vue` 组件、入口包体仅 +1.5 KiB）；Windows 11 真机双窗 E2E 全绿（**win 2.2 ms → nav 228 ms，双窗 RSS 20.25 MiB**，现役 Vue 3 自动完成 `desktop_bootstrap` 握手并挂载真实 `.window-controls` 桌面标题栏，托盘/气泡/几何持久化/透明防截屏伴侣窗/`IFileOpenDialog`/自托管 0 孤儿全过）。
- **v0.1 核心体验版 ✅（已可直接上手运行）**：交付一键启动器 [launch-blood-v01.ps1](../scripts/launch-blood-v01.ps1)（默认隔离工作区 `runtime/blood-v01-workspace`，默认 `--live` 只读保护 195 MiB 活库，Win32 Kill-On-Close Job 0 孤儿）、完整工作区/画廊/设置/草稿/分块保存与缩略图路由（[workspace_routes.blood](../blood-runtime/crates/huiyu-http-slice/src/workspace_routes.blood)，含 43 字符 `x-aics-workspace-session` 401 鉴权）、现役生图/线稿/反推与 `/api/tasks/v1` 任务路由（[compat_image_routes.blood](../blood-runtime/crates/huiyu-http-slice/src/compat_image_routes.blood)）、**`sd_upscaler_create` 真机 CUDA 2×/4× 放大（原生支持 `2x-AnimeSharpV2_MoSR_Sharp` / `4xNomos2_hq_mosr` 及旧 `4x-UltraSharp` / `Remacri`）**，以及 Windows DPAPI（`CryptProtectData`/`CryptUnprotectData`）零明文密钥对话代理（[compat_chat_routes.blood](../blood-runtime/crates/huiyu-http-slice/src/compat_chat_routes.blood)）；8 阶段真机 RTX 4070 Ti SUPER 全链路 E2E 全绿（真实首页 `绘遇 · HUIYU` 221 ms 挂载、双窗 RSS 20.2 MiB、8 本地 `sdcpp` 模型自动发现、CUDA 放大 96 ms、WebGPU PixAI 反推 41 标签、DirectML 线稿 609 KiB PNG、DPAPI 零明文落盘）。
- **终局 A 收官 ✅（零 Rust / 零 Tauri 彻底达成）**：完成原生 Tauri v9 `huiyu.sqlite3` 兼容读写、163 卡 `chat-cards.sqlite`、`media-packs/portraits` 与 `SceneShowcase` 静态回退、全量模型/LoRA/状态扫描、真实 `huiyu-h3.exe`（SM89）+ FFmpeg NVENC/无损拼接视频闭环、Irodori/VoxCPM2 语音常驻与 CRUD 回写、Live2D 渲染桥 + Win32 GDI 截屏、新版 `sd.cpp`（SM89 `ggml-cuda.dll` 58.6 MB + SeedVR2 7B DGL + Anima SnapRef v3 硬门禁）、共享契约抽离至 `contracts/`、`HUIYU-Setup-Blood.exe`（121.34 MB）完整安装包，并正式在本分支移除 `desktop-tauri/`、`runtime-rs/` 与 `@tauri-apps/cli`。仅剩 Vulkan SDK 装机后的 SnapRef 双后端复测与大权重下载实跑（代码与 DGL/ABI 门禁均已就绪）。

---

## 四、分阶段迁移路线图（Phase 2 收尾 → v0.1 可体验 → 终局 A → 终局 B）

### 近期里程碑：v0.1 核心体验版（最快可日常上手试用）
- **目标**：在不影响原 Tauri 生产版的前提下，先跑通「角色库浏览/编辑 + 真机 CUDA 生图 + MoSR 快档放大 + 线稿/标签反推 + AI 对话」日常体验闭环（预计 **4–6 个聚焦会话 / 3–7 天**）。
- **交付物**：
  1. 一键本地体验启动脚本（自动挂载 `runtime/` 目录与模型路径，与原 Tauri 版隔离）；
  2. `huiyu-storage` 最小生产集（工作区配置、模型目录扫描、出图落盘与画廊读写）；
  3. 对齐现役前端 `src/api/*.ts`（生图、放大、线稿、标签反推、聊天会话/流式）协议路由到 `huiyu-http-slice`，并在 `huiyu-desktop-shell` 补 Windows DPAPI / `CredWriteW` 凭据存储。

### Phase 2 收尾：目录/控制/聊天纯逻辑 + GPU 显存调度真机闭环
- **交付物**：
  1. ✅ **`huiyu-gpu-ffi`（`Blood + C++ + CUDA` 第一块真机闭环，已完成）**：薄 C shim 调 `GlobalMemoryStatusEx` + 动态加载 `nvcuda.dll` + `nvml.dll`（按 PCI Bus ID 对齐、0 CUDA Context 分配），封装 `linear struct VramLease` 与 `linear struct NativeJob`，直连 `huiyu-control` 在 RTX 4070 Ti SUPER 上完成实时显存调度、HTTP SSE 进度流与亚毫秒原子取消闭环。
  2. ✅ **`huiyu-chat` 非网络层 + `huiyu-cli`（已完成，Phase 2 全面收官）**：已迁入 `blood-runtime/crates/huiyu-chat` 与 `blood-runtime/crates/huiyu-cli`（均严格 `caps: []`）并接入 `huiyu-http-slice`，5 项核心热路径 1:1 实测快于 Rust **1.50×–3.90×**。
- **Go/No-Go 门禁**：真机显存采样与 `runtime-rs` 一致；取消信号到 worker 落停 < 150 ms；24 小时桌面伴随运行 RSS 无增长、零 exit 101 trap。

### Phase 3：`Blood + C++ + CUDA` 后端核心全面迁移 + 新一代生图/放大能力（仅 Blood 线实现）
- **交付物**：
  1. **存储与目录写路径**：✅ 核心事务读写闭环（`huiyu-sqlite-ffi` 双池 `NativeRw` + `BEGIN IMMEDIATE` + 无损 JSON 补丁 + FTS5 触发器同步 + `HYZ1` 历史双向互通 + HTTP `POST /api/catalog/changes`）已 1:1 真库实测跑通；待补目录级联维护（`dependencies::expand` / `prompt_guard` / 备份导入导出）与 `huiyu-storage` 索引与任务队列。
  2. **推理与媒体编排（`Blood + C++ + CUDA/DirectML/WebGPU`）**：以独立常驻 worker 进程 + SHM IPC + `linear struct` 上下文租约，依次接管 `sd.cpp`（✅ txt2img / 热驻留 / 中段取消 / HTTP SSE / LoRA 热挂 / SHM img2img & inpaint / 实时 `preview:proj` 预览 / 纯 Blood PNG 编解码已全部真机跑通）、`ort`（✅ DirectML MangaLine 线稿提取 + WebGPU D3D12 PixAI 30,877 类标签反推 + `LeasedOrtSession` 租约与 HTTP 常驻卸载已真机 1:1 跑通；待补 CLIPSeg BPE 分词）、VoxCPM2/Irodori 语音与 H3/FFmpeg 视频封装。
  3. **新一代放大管线（替换旧 UltraSharp / Remacri，仅 Blood 线，全部走 `huiyu-net-ffi` 应用内按需下载）**：
     - **Step 1 · 默认快档切换 MoSR（改动最小，优先落地）**：直接复用现役 `sd_upscaler_create` / `sd_upscale` C ABI 在 `huiyu-sd-cpp-ffi` 接入像素放大与 `VramLease` 调度；二次元默认 `2x-AnimeSharpV2_MoSR_Sharp`，写实/通用默认 `4xNomos2_hq_mosr`（保留旧记录中 `4x-UltraSharp`/`Remacri` 元数据字段兼容读取，不破坏历史作品数据）。
     - **Step 2 · 高画质精修接入 SeedVR2 7B INT8**：随 `stable-diffusion.cpp` 上游版本升级接入，统一覆盖**图片精修 + 视频超分**（目标 RTX 4070 Ti SUPER 实测 2× < 5 s、4× ~15 s，显著稳于 3B）；`Kandinsky ImageSR 2.0 Flash 2B` 保留为可选细节档位。
  4. **新增参考图注入能力（Anima SnapRef v3，仅 Blood 线实现）**：
     - **架构方案**：不修改底模权重，通过 DiT 注意力层直接注入参考图特征，原生支持**锁单角色、双角色、套画风**（免去反复反推再拆提示词）；从 `sepiablue-ai/stable-diffusion.cpp`（MIT 协议）摘取 Anima SnapRef v3（`snapref_v3.safetensors`，Apache-2.0 协议）的 C++ 推理改动与低内存优化，合入 Blood 侧自研 `sd.cpp` worker 构建链，参考图经现有 Pagefile SHM 传入，权重走应用内按需下载与 SHA-256 校验。
     - **硬性边界与双后端验收门禁**：
       - **底模版本护栏**：该 fork 仅支持 **Anima v3**（不含 MOSS v4），需在 `huiyu-contracts` / `huiyu-control` 校验层与前端 UI 显式限定仅对 Anima v3 底模启用并给出清晰拒收/提示（不静默降级）；
       - **Windows CUDA + Vulkan 全量复测**：上游 fork 公开验证主要集中在 Linux CPU，合入后必须在 Windows 11 上实测 **CUDA（RTX 4070 Ti SUPER）与 Vulkan** 双后端：核验单图/双图参考锁脸与画风还原度、显存峰值与 `VramLease` 估算准确性、低内存模式稳定性及中途取消 0 泄漏。
  5. **外网与分发边界**：✅ 已通过 [huiyu-net-ffi](../blood-runtime/crates/huiyu-net-ffi/package.blood) 以 OS 原生 WinHTTP（Schannel TLS 1.2/1.3）+ CNG `bcrypt.dll` SHA-256 + `ws2_32` SSRF 护栏替换 `reqwest + rustls + aws-lc-rs` 下载/流式主干（零第三方加密依赖、硬件 SHA-NI 2,077.6 MiB/s 持平），直接承接 MoSR / SeedVR2 / SnapRef 权重按需下载；待补 `libsodium` Ed25519/minisign 清单验签与 `7z` 解包。
- **Go/No-Go 门禁**：全链路生图/放大（MoSR + SeedVR2）/参考图（SnapRef CUDA+Vulkan）/视频/语音端到端耗时、显存峰值与安装包体积（不回退 181.6 MB 基准）100% 达标；所有取消/超时语义保持“超时不自动重发、保留旧数据与未知字段”。

### Phase 4（终局 A）：超薄 Blood 桌面壳替换 Tauri 2，实现全仓零 Rust
- **交付物**：
  - ✅ **Phase 4-1 ~ 4-3 生产桌面壳 + 前端双轨直连已全通**：[huiyu-desktop-shell](../blood-runtime/crates/huiyu-desktop-shell/package.blood)（456.5 KiB）与 [bloodShellAdapter.ts](../src/platform/desktop/bloodShellAdapter.ts) 已实现与现役 Vue 3 `DesktopTitleBar`/`DesktopWindowControls`/`desktopShell` 零侵入无缝对接，完成 `desktop_bootstrap` 握手、系统托盘/气泡、窗口几何持久化、透明防截屏伴侣副窗、`IFileOpenDialog` 与 Kill-On-Close 子网关自托管（双窗就绪 ~228 ms / RSS 20.25 MiB）。
  - ✅ **终局 A 已 100% 达成**：已完成 Windows DPAPI 凭据、Live2D 渲染桥、Win32 GDI 截屏、完整 NSIS 安装包（`121.34 MB`）、`contracts/` 与 `assets/icons/` 独立解耦，并在 `exp/blood-migration` 彻底移除 `desktop-tauri/`、`runtime-rs/` 与 `@tauri-apps/cli`；全量契约测试（35/35）、`blood check/lint/test`（74/74）、`npm run build`、`docs:check` 与安装包构建在零 Rust 环境下全绿通过。
  - **保留 `src/` 147.2k LOC Vue 3 前端不动**，至此全项目彻底告别 Rust/Cargo 与 55 GB 构建缓存，实现 `Vue 3（前端）+ Blood + C++ + CUDA（桌面壳与后端）`。下一阶段正式进入 **Phase 5（终局 B · `pkg/ui` 原生 UI 渐进替代 Vue 3）**。
- **进入硬门槛**：Phase 3 后端在真实日常创作中稳定运行；Blood 工具链版本与升级路径（`blood rewrite`）可控。

### Phase 5（终局 B · 远期可选）：`pkg/ui` 原生 UI 渐进试点与评估
- **策略**：绝不做大爆炸重写，按“独立小窗 → 轻量页面 → 核心画布”三步验证：
  1. 网络具备稳定拉取 `pkg/ui` 条件后，建独立实验包验证 Windows 11 D3D12 + DirectWrite 中文渲染、IME 候选框、跨屏 HiDPI 与 60/120 FPS 稳态；
  2. 先上线独立原生诊断/显存监控/快速生图小窗；
  3. 仅当 `pkg/ui` 生态与自研画布/图库/Live2D 成本可接受时，再决定是否按模块替换 Vue 3。

---

## 五、全仓模块体量与迁移节奏估算（以实测速度为基线）

> **估算口径**：基于 Phase 0–2C 实测节奏（10 crates / 14,000 LOC 含 1:1 压测、调优与反哺，耗时约 6–8 个聚焦会话，约 2,000–2,500 核验行/会话）。“代理会话”指单次深度开发+测试迭代，“慢节奏日历时间”按每天 1–2 个聚焦会话、含真机 GPU 实测与人工验收折算；**不含等待 Blood 上游发版的时间**。

| 里程碑 | 覆盖范围与当前体量 | 预计代理聚焦会话 | 慢节奏日历时间 | 关键外部/真机依赖 |
| --- | --- | ---: | ---: | --- |
| **Phase 2 全量 + Phase 3 核心 + Phase 4-1~4-3** | ✅ **已完成**：17 crates / 51 tests（GPU 显存+取消、聊天/CLI、SQLite 读写、WinHTTP/CNG、CUDA `sd.cpp`、ORT DirectML/WebGPU、456 KiB 桌面壳 + Vue 3 双轨桥） | 已交付 | — | 全部在 RTX 4070 Ti SUPER 真机闭环验证 |
| **v0.1 核心体验版** | ✅ **已交付**：一键启动器、隔离工作区/画廊持久化、现役生图/线稿/反推/对话协议对齐、Windows DPAPI 零明文凭据、**MoSR 2×/4× CUDA 放大** | 已交付 | — | 8 阶段真机 RTX 4070 Ti SUPER E2E 全绿，可直接启动体验 |
| **Phase 3-B（新能力 + 后端收尾）** | ✅ **核心已完成**：新版 `sd.cpp` SM89（SeedVR2 7B DGL + Anima SnapRef v3 移植与 CUDA ABI 实测）、目录级联/备份、H3+NVENC 视频、Irodori/VoxCPM2 语音、`minisign`/7z | 已交付 | — | 仅剩 Vulkan SDK 装机复测与 7B/SnapRef 大权重按需下载实跑 |
| **Phase 4 终局 A 收尾** | ✅ **已完成（100% 零 Rust）**：Live2D 渲染桥、Win32 GDI 截屏、NSIS 安装包（121.34 MB），已彻底移除 `desktop-tauri` 与 `runtime-rs` | 已交付 | — | 零 Rust 全套门禁与安装包构建实机全绿 |
| **终局 A 合计（彻底去 Rust）** | ✅ **已全部交付**（`Vue 3 + Blood + C++ + CUDA`） | **已完成** | — | 进入下一阶段终局 B（`pkg/ui` 蜂窝集群推进） |
| **Phase 5（终局 B · 远期可选）** | 重写 `src/` 147.2k LOC Vue 3（含 `@vue-flow`/`@ikijs`/PSD/Live2D/三语） | **100–160+ 次** | **约 6–9+ 个月** | **强依赖 Blood `pkg/ui` 上游成熟度** + 逐页人工视觉/IME/动效验收 |

---

## 六、持续执行的工程卫生规范

1. **分支隔离与冻结策略**：全部 Blood 实验与新增功能留在 `exp/blood-migration`；**Rust 主版本（`main`）冻结功能迭代与常规性能反哺**，仅在必要时处理严重生产缺陷；旧历史记录字段（如 `4x-UltraSharp`/`Remacri`）保持无损兼容读取。
2. **权限与安全边界**：纯逻辑库一律 `caps: []`；FFI 收口在单一 FFI crate；资源句柄一律 `linear struct` + `Shared.release_mutex_with`；HTTP handler 严禁未捕获 trap（exit 101）。
3. **保留兼容与不削弱校验**：保留旧数据与未知字段、超时不自动重发任务；实测数据统一收敛到 [benchmarks.md](benchmarks.md)（严守 20 KiB 预算）。
4. **必跑门禁**：改动后跑通 `blood check && blood lint && blood test`、`npm run wf -- check`、`npm run build` 与新模块 1:1 真机/真库基准。
