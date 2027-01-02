# 绘遇实测数据存档

汇总已核验同机性能、显存、包体、**已证伪负面结论**、盲法消融与 Blood 迁移实测。

> **口径**：未注明者均采自 **RTX 4070 Ti SUPER 16GB (SM89) / CUDA 12.8 / 32GB / i5-12600KF**，不直接外推至 6/8GB 显卡或未测环境。

---

## 1. 去 Python 化与原生管线基线（2026-12-06 — 2026-12-19）

| 环节与口径 | 基线 | 优化后 | 收益与备注 |
| --- | ---: | ---: | --- |
| Anima v1.6 `832×1216` 30 步 / VAE（热态） | Py 4.32 / 0.16 s | 原生 4.65–4.78 / 0.205 s | 含 RCAS+PNG；挂 LoRA 4.99–5.17 s；2D VAE 快 3.4× |
| Anima v1.6 `1152×1536` 35 步 / VAE（热态） | Py 9.56 / 0.27 s | 原生 9.98–10.32 / 0.370 s | VAE 显存 3,894→2,379 MB（省 1.85 GiB） |
| Anima 8 步热态（HTTP→FFI+SHM）/ 取消 | 1,714 / 601 ms | 1,354 / 103 ms | 冷启首图 16.64→11.49 s；1.6⇄8-Step 14.70→3.32 s |
| Ada SM89 分离扩展（8/12 步中位） | 1,932 / 1,945 ms | 1,734 / 1,771 ms | 竖 −10.3% / 方 −8.9%；4K 无损 PNG 232→74.5 ms |
| 4× UltraSharp 放大+精修（`832×1216→1248×1824`） | 22.96 s | 12.41–12.70 s | ESRGAN 4× 纯计算 4.34→2.96 s |
| Anima LoRA 热切（9 张序列，常驻） | 36.44 s（8 进程） | 21.10 s（2 进程） | −42%，9/9 PNG 逐字节一致 |
| MOSS v1.1 冷启 / 首张（12 GiB 分阶段） | 8.90 / 18.13 s | 3.75 / 12.48 s | 换种 6.80→5.61 s；复绘 9.17→5.91 s |
| MiniMax H3 单图 73 帧 / 双图 124 帧（`832×480`） | Py 60.52 / 62.54 s | CUDA 44.47 / 48.51 s | −26.5% / −22.4%；直通 NVENC 写盘 84.69→1.04 MiB |
| MiniMax H3 显存压测（11G vs 3G 预算） | 峰 13,122 MiB (52.6 s) | 峰 5,740 MiB (54.8 s) | MP4 SHA-256 逐字节一致 |
| 整片导出 10 s 1080p60（x264→NVENC P6） | 8.192 s (5.85 MB) | 4.209 s (8.06 MB) | 省时 42.9%，SSIM 0.9973 vs 0.9962 |
| VoxCPM2 48 kHz（冷启 / 首块 / RTF） | Py 32.9 s / 134 ms / 0.753 | `q4_int8` 3.08 s / 46 ms / 0.137 | 快 10.7×，显存 5,172→2,277 MiB；共存峰 12.36 GiB |
| NSIS 全量安装包瘦身（SOLID zlib） | 256.64 MB | 181.60 MB（−75.04 MB） | Live2D/QQ 按需 −65 MB；CUDA Brotli-9 89.2→13.8 MB |

---

## 2. 已证伪 / 负面结论

- **`sd.cpp` 微批未合批**：Batch 1/2/4 `4.215/5.933/10.019 s` 仍串行，保留逐张回执。
- **Anima 保存重叠无益**：10 竖 `18.51→18.15 s`、方 `19.49→19.68 s`，100 张 0/99 重叠，默认关。
- **MOSS SM89 INT8 GEMM 未提速**：首 `5.70→6.01 s`、连 `2.67→2.84 s`，留原版。
- **软件图形偏慢**：`2048²` 反色 CPU `103.8` vs SwiftShader `193.9 ms`；软合成切页 `11.0→35.7 ms`，默认关。
- **局部反优化 / 禁区**：`panic=abort` 破 `catch_unwind`；`aws-lc-rs` 与 4 MiB 缓冲无益；手写 AVX2 PNG `Up`(1.48) 慢于 LLVM(1.25 ms)；`json_each`(0.709) 慢于 `prepare_cached`(0.575 ms)；Win 保持 `mmap_size=0`；**Kandinsky 2B 常驻 DGL 收益仅 ~4.5%**（冷载 `0.65 s`），`--eager-load` 无净提速（`16.18` vs `15.64 s`），关 VAE tiling / `tile=1536` 反慢（WDDM 溢出 `18.55 s`）；**`ort_cs_blur3` 8 行展开反慢**（寄存器溢出 `7.24` vs `7.01 ms`）；**`dilate_gray` 将 van Herk 阈值降至 12 在 1T `p=16` 反慢 2.8×**（`8.27` vs `2.96 ms`），保留 `passes≥24`。
- **未测空白**：6/8GB 显卡、RTX 30/50、慢盘断电待补测。

---

## 3. 智能体文本盲法消融（2026-12-25）

2 任务 × 3 条件 × 3 worktree = 18 组（Codex 求解，Gemini `pro` 盲评，满分 20）：

| 条件 | 根指令 / 文档 | T1 中位(均) | T2 中位(均) | **总中位** | **总均** | 读 `.md` | 零改中止 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A（完整） | `AGENTS.md` 4,126 B + 29 | 13.00 (13.17) | 8.00 (11.00) | 10.50 | 12.08 | 0 / 6 | 2 / 6 |
| B（领域） | `AGENTS.md` 1,151 B + 6 | 9.50 (9.50) | 16.50 (13.33) | 10.75 | 11.42 | 0 / 6 | 1 / 6 |
| **C（最简）** | `AGENTS.md` **305 B** + **0** | **19.00** (15.33) | 14.50 (**15.00**) | **16.00** | **15.17** | **0 / 6** | 1 / 6 |

结论：18/18 零读 `.md`，精简根指令并把约束下沉为类型/lint/契约测试收益最稳。

---

## 4. Rust 全栈优化对照基线（2026-12-26 — 12-27，`max_diff=0`）

| 域与环节 | 优化前 | 优化后 | 倍率 / 降幅 | 关键改动 |
| --- | ---: | ---: | ---: | --- |
| SQLite `catalog` 分页 / `character_relations` | 13.57 / 20.80 ms | 0.378 / 0.856 ms | **35.9× / 24.3×** | `ANALYZE` 修 `sqlite_stat1` + 索引 Top-K |
| SQLite `tasks_recovery_scan` / `gallery("counts")` | 2.027 / 1.169 ms | 0.009 / 0.247 ms | **225× / 4.73×** | `tasks_recovery_scan_v2` / 流式 `GROUP BY` |
| 图像 Lanczos3 / RCAS `1248×1824` / Adler-32 | 354.9 / 4.84 / 4.39 ms | 3.59 / 2.19 / 0.44 ms | **98.9× / 2.21× / 10×** | 非 FMA AVX2 + 并行缩放/编码 |
| Inpaint `dilate`(16/48) / `paste_pixels` (`1248×1824`) | 42.2 / 127.2 / 5.82 ms | 1.99 / 3.24 / 2.09 ms | **21× / 39× / 2.78×** | AVX2 `_mm256_max_epu8` + 精确 `/255` 位移 |
| CLIPSeg `logits_mask`（`1248×1824` / `2048²`） | 156.6 / 512.2 ms | 23.22 / 42.36 ms | **6.74× / 12.1×** | 64 列前缀和 + 二分 sigmoid |
| ZIP64 64 MiB / 并行写盘 32 MiB / 离线发版 | 153.0 / 158.2 / 3,164 ms | 25.15 / 19.87 / 203.4 ms | **6.1× / 8.0× / 15.6×** | SIMD CRC32 + 写盘池 + 单遍流式 |
| GGUF 探测 / `vocab.json` / `mp4_probe` | 4.46 / 1,197 / 132 ms | 0.032 / 10.12 / 0.018 ms | **139× / 118× / 7,419×** | 按需头读 + `BufReader` + 原生探针 |
| Live2D GPU BC7（DX12 `2048²` 12 Mip） | RGBA8 21.33 MiB | BC7 5.33 MiB（编 3.41 / 缓存 0.61 ms） | **−4.00× 显存** | GPU Compute BC7 + 磁盘缓存 |
| 前端拆包 / PSD 主线程 / BananaRig 主线程 | 1,111 / 477.5 / 77.0 KiB | 1,039 / 1.34 / 1.62 KiB | **−72 KiB / −99.7%** | Worker 启动器剥离重库 |

---

## 5. Blood 0.0.25 迁移实测（2026-12-27 — 12-29）

### 5.1 核心子系统 vs Rust 同机微基准

| 域与指标 | Blood 实测 | Rust 对照 | 结论 |
| --- | ---: | ---: | --- |
| SQLite 195M 活库（`record`/`browse`/`blueprints`/写） | **113 / 238 / 334 µs / 0.85 ms** | 125 / 260 / 748 µs / 1.74 ms | 7/8 胜，WAL 16c×16k 0 错，双向 `HYZ1` |
| `control` / `gpu-ffi`（`plan`/`vram`/`vram-sched`/取消） | **7.3 ns / 0.69 µs / 30.9 µs / 0.38 ms** | — / 1.73 / 38.6 µs / — | 显存快 2.51×，线性 `VramLease` 零泄漏 |
| `chat`+`cli`（角色/24 世界书/日语分句/SSE） | **2.1 / 11.1 / 5.7 / 2.5 µs** | 8.2 / 26.5 / 9.7 / 5.6 µs | 5/5 全胜（1.5–3.9×），`caps: []` 纯沙箱 |
| `net-ffi` WinHTTP + CNG SHA-256（32 MiB 下载/续传/哈希） | **69.2 / 54.7 / 15.4 ms** | 持平 `aws-lc-rs` | 超时 504 零重试、IMDS 403、SSE 取消 19.3 ms |
| `ort-ffi`（MangaLine DML / PixAI WebGPU `1024×1536`） | **热 157.8 / 437 ms** (`max_diff≤1`) | 158.0 ms / — | Top8 标签全一致，`unload` 租约归 0 |
| `pkg/ui` D3D12+DirectWrite（10k 卡） / 零 Rust NSIS | **1.80 MiB** P50 **7.00 ms** / **121.35 MiB** | Tauri 181.60 MiB | 瘦身 **60.25 MiB（−33.2%）** |

### 5.2 Phase B1–B4 全链路真机门禁（RTX 4070 Ti SUPER 16GB，96 测 / 0 lint）

| 阶段 | 门禁 | 关键实测指标 |
| --- | --- | --- |
| **B1-1/2** 推理对齐 | 82 测 | `anima-v1.6` `832×1216` 30 步：冷 **8,685.7** vs Rust 8,715.1 ms；热 TeaCache **4,335.6** vs 4,483.3 ms（**607 万像素 `max_diff=0`**）；`4xNomos2` `1024×1536→2048×3072` **2,309.3 ms**；热取消 ACK **21.4 ms**、`activeLeases=0`。 |
| **B1-3/4** 重绘/ORT/MOSS | 82 测 | 非阻塞 `WorkerLane`：冷 PixAI(2,296 ms)/MangaLine(846 ms) 并发 `/api/health` **P50=0.70–0.72 ms**；`anima_inpaint` **4,596.3 ms**（遮罩外 `max_diff=0`）；4×UltraSharp Hires **13,948.7 ms**；MOSS v4 `768×1280` **8,770.8 ms**；SeedVR2 `dryRun` 实通。 |
| **B2-2/3/4** 资源/语音/中继 | 87 测 | 1 MiB 流式 CNG SHA-256；`h264_nvenc` 并发 health **P50=1.01 ms**；Irodori 48 kHz 冷 **1,394 ms** / LRU **1.2–12.3 ms**；`Outcome.Pull` SSE **TTFB=12.7 ms**；ChatGPT OAuth PKCE+DPAPI；`muse`/Remote Relay RBAC+幂等+持久化全通。 |
| **B3/B4** Live2D/桌面壳/更新 | **96 测** | 零 Rust D3D11+HLSL BC7：`nene` 8192² 显存 **357.9→89.48 MB (4×)** **2.16 ms/帧**（`AICSBC71` 缓存冷 480→热 **113.7 ms**）；`natsume` 冷 3,744→热 **317.1 ms** **0.83 ms/帧**；`--smoke-test` **17/17**（RSS 26.68 MiB）；`.br`/`304`/`Range 206`/`416`、Minisign 真验签与篡改删包全绿。 |

---

## 6. Blood 0.0.27 与 10 项优化包实测（2026-12-30，`--release --lto thin`）

| 优化项 | 优化前 | 优化后 | 收益 | 核验与备注 |
| --- | ---: | ---: | ---: | --- |
| **① Anima 多 LoRA 内存池**（7 张跨 4 LoRA） | 35,489 ms（13 载） | **14,870 ms**（**1 载**） | **2.39× (−58.1%)** | 8 槽/2 GiB LRU；命中 **`1,206 ms`** ≈ 无 LoRA `1,199 ms`；SHA-256 全一致 |
| **② 并行 SIMD PNG 编码**（832/1248/2048） | 5.39/10.88/30.45 ms | **2.29/4.79/11.95 ms** | **2.27–2.55×** | 真图 3–5 ms；Up+AVX2 Adler-32+Slice-by-8 CRC32；回环 `max_diff=0` |
| **③ `HuiyuCpuPool`**（`dilate16`/`48`） | 5.20 / 9.57 ms | **3.52 / 4.21 ms** | **1.48× / 2.27×** | SRWLOCK+CV 常驻池替换 5 处 `CreateThread` |
| **④ Conditioning 预热** | 无预热 | 冷 **1,710** / 命中 **0** / 首图 **1,218 ms** | 命中 **< 1 ms** | 32 项尺寸无关缓存 + 可抢占 `512²` 预热，`activeLeases=0` |
| **⑤ `--lto thin`**（`median`/`print`/`vmap`） | 2.84/7.90/80.80 ms | **2.07/5.88/74.67 ms** | **−7.6%–−26.9%** | FNV-1a 一致；`huiyu-runtime.exe` 16.6 MiB，`Huiyu.exe` 1.30 MiB |
| **⑥ `AnimeSharpV2_MoSR` 2×**（纯 C 折叠） | Nomos2 2,460.3 ms | 冷 **2,336.6** / 热 **2,080.7 ms** | **−15.4%** | 纯 C GPS→PS 折叠（17.09 MB）；与 Lanczos2× `MAD=2.03`，`Remacri` 400 |
| **⑦ `SeedVR2 7B` DGL 子进程** | 仅 `dryRun` | 图 **47.7 s** / 720p 24 帧视频 **38.9 s** | 零 OOM | 独立 `sd-cli.exe` 隔离退出即释显存，Range `206` 与 AAC 完好 |
| **⑧ 非阻塞/可取消超分 + `Kandinsky 2B`** | 同步冻结 47.7 s | AnimeSharp **1,774 ms** / Kandinsky **15.94 s** / 7B **36.95 s** | 较旧 7B **2.99×**；取消 **30.7 ms** | 全离主循环异步，并发 health **P50=13.9–15.9 ms**，`activeLeases=0` |
| **⑨ `Kandinsky 2B` tile=512 + C 后处理**（E2E 3 轮） | `tile=1024` **15,601 ms**（DGL 低通 2,448 ms） | **`11,710.4 ms`**（热 **11,498.5 ms**；后处理 150→133 ms） | **−24.9%**；后处理 **18.4×**；显存 **−4×** | 逐像素对照 `max_diff=2` / PSNR `54.12 dB`；11 处统一 SIMD PNG；UltraSharp 移出 `SdRenderStore` 锁 |
| **⑩ 前端首屏瘦身** | 入口 CSS `99.8` / JS `778.7 KiB` | CSS **`93.9`** / JS **`741.6 KiB`** / 首页 **`997.5 KB`** | **−87.7 KB** | 延后非首屏 CSS，懒载 `runtimeTasks`，`box-shadow` 过渡清零 |

---

## 7. 全仓热点路径硬件极限优化实测（2027-01-01 — 01-02，Linux VM 口径）

> **口径**：**Ubuntu 24.04 x86_64 / Intel Xeon 4 vCPU（AVX2+FMA+PCLMULQDQ）/ 15 GiB RAM / 无 GPU / Node v22.23.5 / gcc & clang `-O3 -Wall`**；与上文 Windows RTX 4070 Ti SUPER 口径独立隔离。`.blood` 与 Win32 C shim 需在 Windows 真机补跑 `blood:runtime` 与 GPU E2E。

### 7.1 A1：第一轮 C/SIMD 核（15 核合计 **413.72 → 88.92 ms，4.65×**；其余 13 核已由 §7.3/§7.4 迭代覆盖）

- 未二次迭代核：`nearest_gray8_832_to_1248` 5.186→**0.320 ms (16.2×)**（`max_diff=0`，`sx_lut`+重复行 `memcpy`）；`composite_inpaint_1248x1824` 1.103→**0.349 ms (3.16×)**（`max_diff=0`，AVX2 32B 零遮罩快筛+无分支混合）。

### 7.2 A2–A4：构建、CLI/中转与前端热路径

| 域与指标 | 优化前 | 优化后 | 收益 | 核验与改动 |
| --- | ---: | ---: | ---: | --- |
| 热态 `npm run build` / `npm test` | 12.599 / 9.630 s | **10.637 / 9.021 s** | **−15.6% / −6.3%** | 并行预压缩+原子 `rename`；`WeakMap` 消 $O(N^2)$，33/33 过 |
| `withinImageDecodeBudget`（12 MiB PNG） | 6.806 ms / 12.58 MB | **0.049 ms / 64 KiB** | **139.6× / −192× 内存** | `blob.slice` 渐进读头，遇 `IDAT`/`SOF` 止 |
| PSD `compositeLayerInto` (`2048²`) / `sortScenes` (2k) | 32.80 / 2.987 ms | **13.73 / 0.451 ms** | **2.39× / 6.62×** | 脏矩形 + 零 Alpha 快跳（`max_diff=0`）/ 施瓦茨变换 |
| `muse-relay` / `cli` / 前端去抖动 | 多次读片 / 同步遍历 / 每帧 `getBoundingClientRect` | 单条范围 SQL / 流式哈希 / 悬停缓存 `DOMRect` | 实测通过 | 0 `vue-tsc`/eslint 错，`wan_motion` 改 `PIPE` 去 224 MB 临时文件 |

### 7.3 合并三分支后二次硬件极限突破（2027-01-02，同机配对 9 轮中位数，1T & 4T）

合并三分支并修复根因（撤回 `/api/chat` 劫持、拆分 `OrtReadyStore`/`OrtPendingStore` 锁、OAuth 单飞刷新、SQLite RO 原子轮转、DXGI `IDXGIAdapter3` 缓存、WinHTTP `refcount`+CV 去 `Sleep(2)`、DGL 阻塞排空去 200 ms 轮询）后，对 4 热点二次迭代（基线 `HEAD 67c4af37f`，Intel Xeon 4 vCPU @ 2.30 GHz，15 ms 间隔）：

| 核与规模 | gcc 1T（前→后） | gcc 4T（前→后） | clang 4T（前→后） | 精度与根因突破 |
| --- | ---: | ---: | ---: | --- |
| **`kandinsky_2048x3072`** | 126.99 → **45.50 ms (2.79×)** | 33.09 → **13.77 ms (2.40×)** | 45.42 → **13.54 ms (3.36×)** | `max_diff=1`（`edge_max=1`, `MAE=0.000262`）；5 遍 à-trous 降为 $O(1)$ 二阶差分帐篷滤波（`1H+1V` Q7 2 行融合 SIMD）+ 31 px 边界精算 |
| **`dilate_gray_1248x1824_p48`** | 35.15 → **6.45 ms (5.45×)** | 14.67 → **3.77 ms (3.89×)** | 22.08 → **3.07 ms (7.20×)** | **`max_diff=0`**（峰值 `1.82 ms`）；并行对角 gather 融合 + AVX2 32B 寄存器前缀/后缀扫描 |
| **`ort_cs_blur3_1248x1824_r12`** | 37.52 → **28.46 ms (1.32×)** | 41.92 → **13.89 ms (3.02×)** | 37.42 → **9.43 ms (3.97×)** | **`max_diff=0`**（峰值 `7.01 ms`，达 15.6 GB/s 带宽墙）；`OrtCpuPool` + 4 行 AVX2 FP64 滑窗 |
| **`ort_triangle_2k_to_1008`** | 28.31 → **19.78 ms (1.43×)** | 27.61 → **7.76 ms (3.56×)** | 23.52 → **5.54 ms (4.25×)** | `max_diff=1`；`OrtCpuPool` 水平/纵向并行 + 4/5-tap 双累加展开 |

### 7.4 全量剩余 C/SIMD 热点硬件极限迭代与 `Sleep`/轮询清除（2027-01-02，3×3 交错配对，1T & 4T）

在 `HEAD 45268d4` 清除剩余 `Sleep`/轮询（`net_shim.c` 零 `Sleep`：下载退避改 `cancel_event`、`HuiyuExecJob` 改阻塞排空线程+`WaitForMultipleObjects`、`HuiyuMuseRelay` 4 处改 `stop_event`+`inflight_cv`；`native-live2d-cpp/src/main.cpp` 改 `MsgWaitForMultipleObjects`+`wake_event` 空闲 0 Hz；`sd_cpp_shim.c` `sd_async_thread_proc` 锁下判空改 `INFINITE` 去 5 Hz 唤醒），并完成 15 核配对实测（`-O3 -Wall` 零警告，15 ms 间隔）：

| 核与规模 | gcc 1T（前→后） | gcc 4T（前→后，min） | clang 4T（前→后，min） | 精度与根因突破 |
| --- | ---: | ---: | ---: | --- |
| **`lanczos3_gray8_2k_to_1248`** | 56.33→**12.97 ms (4.34×)** | 24.13→**4.57 ms (5.28×, min 4.40)** | 11.74→**4.71 ms (2.49×, min 4.42)** | `max_diff=1`（14/2.28M px, `MAE=6e-6`）；32B 4 累加 AVX2 V-pass + 填充 8-tap 点积（避 `vgatherdps`） |
| **`jpeg_encode_1248x1824_q82`** | 64.00→**30.68 ms (2.09×)** | 71.95→**14.21 ms (5.07×, min 13.97)** | 56.47→**12.63 ms (4.47×, min 9.08)** | **逐字节一致**；MCU 条带并行+边界 DC 预测 + `vpshufb` 非零位图 + 4096 LUT + 64b MSB 位写 + 8B SWAR `0xFF` |
| **`jpeg_encode_512x768_q82`** | 11.34→**5.14 ms (2.20×)** | 11.17→**2.67 ms (4.19×, min 1.91)** | 9.42→**2.76 ms (3.42×, min 2.60)** | **逐字节一致**；同上 |
| **`png_unfilter_avg_2k`** | 13.12→**6.65 ms (1.97×)** | 13.79→**3.83 ms (3.60×, min 3.28)** | 12.87→**4.55 ms (2.83×, min 3.33)** | **逐字节一致**；补码恒等式 `~a=pavgb(~a,~b)-r` + 768B 无锁波前并行 |
| **`png_unfilter_paeth_2k`** | 31.45→**27.27 ms (1.15×)** | 33.38→**10.28 ms (3.25×, min 8.66)** | 31.78→**12.63 ms (2.52×, min 8.93)** | **逐字节一致**；SSE4.1 键打包 `_mm_min_epi32` + 768B 无锁波前并行 |
| **`png_unfilter_sub_2k`** | 5.95→**4.26 ms (1.40×)** | 6.35→**2.17 ms (2.93×, min 1.90)** | 5.99→**2.33 ms (2.57×, min 1.51)** | **逐字节一致**；SSSE3 4px 前缀和移位 + 行带并行 |
| **`png_unfilter_up_2k`** | 3.78→**3.83 ms (0.99×)** | 4.03→**3.72 ms (1.08×, min 2.76)** | 3.90→**2.64 ms (1.48×, min 1.93)** | **逐字节一致**；32B 对齐列带并行 |
| **`png_unfilter_mixed_2k`** | 11.69→**8.98 ms (1.30×)** | 11.59→**8.98 ms (1.29×, min 7.19)** | 11.23→**8.65 ms (1.30×, min 6.78)** | **逐字节一致**（含 `bpp=4`）；缓存行填充原子波前调度 |
| **`dilate_bin_1248x1824_p48`** | 4.45→**3.27 ms (1.36×)** | 4.59→**2.14 ms (2.14×, min 1.98)** | 4.99→**1.92 ms (2.60×, min 1.59)** | **逐字节一致**；并行 AVX2 1 字节可分离 Manhattan L1 距离变换 |
| **`dilate_gray_1248x1824_p16`** | 3.54→**2.60 ms (1.36×)** | 2.58→**1.75 ms (1.47×, min 1.57)** | 2.67→**1.84 ms (1.45×, min 1.77)** | **逐字节一致**；64 行+halo L2 时间分块波前 |
| **`ort_clipseg_1248x1824_g12`** | 86.74→**59.75 ms (1.45×)** | 54.35→**27.52 ms (1.98×, min 21.84)** | 61.62→**33.99 ms (1.81×, min 30.54)** | **逐字节一致**；并行行缓存上采样 + 融合 `u8` 扩张 + 模糊融合精确 `lroundf` |
| **`ort_clipseg_2048x2048_g12`** | 222.09→**146.63 ms (1.51×)** | 117.40→**67.20 ms (1.75×, min 45.72)** | 128.19→**61.16 ms (2.10×, min 46.54)** | **逐字节一致**；步长 `+16` float 破 8192B L1D 组相联冲突 |
| **`lanczos3_rgb8_2k_to_1248`** | 55.35→**37.41 ms (1.48×)** | 23.74→**12.51 ms (1.90×, min 11.46)** | 18.93→**12.55 ms (1.51×, min 10.59)** | **逐字节一致**；32B 4 累加 AVX2 V-pass + 4px 寄存器打包 H-pass |
| **`rcas_1248x1824_rgb8`** | 24.02→**14.28 ms (1.68×)** | 10.66→**6.19 ms (1.72×, min 3.85)** | 7.21→**5.96 ms (1.21×, min 3.87)** | `max_diff=1`（`rgba=0`, `narrow=0`, `MAE=0.00121`）；L1 3 行环缓 + 16b 交叉乘 + 单 `rcp_nr` |
| **`png_encode_2048x3072`** | 23.68→**21.66 ms (1.09×)** | 23.29→**17.86 ms (1.30×, min 13.11)** | 27.10→**21.73 ms (1.25×, min 20.11)** | **逐字节一致**；打包字面量表 + 行前预留 + 无分支 64b 位写 + 并行拼接 |

> **附注**：`ort_shim.c` `huiyu_ort_manga_line_rgb` 同步补齐 AVX2 RGB→灰度与 float→u8（`rgb2gray_bit_diffs=0`, `f32_to_u8_diffs=0`）。Linux 无 `blood` 编译器与 Windows SDK，Win32 路径及 `blood:runtime` 需在 Windows 补跑编译冒烟。
