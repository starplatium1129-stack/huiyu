# 绘遇实测数据存档

汇总已核验同机性能、显存、包体对照、**已证伪负面结论**、盲法消融与 Blood 迁移全链路实测。

> **口径**：未注明者均采自 **RTX 4070 Ti SUPER 16GB (SM89) / CUDA 12.8 / 32GB / i5-12600KF**，不直接外推至 6/8GB 显卡或未测环境。

---

## 1. 去 Python 化与原生管线基线（2026-12-06 — 2026-12-19）

| 环节与口径 | 基线 | 优化后 | 收益与备注 |
| --- | ---: | ---: | --- |
| Anima v1.6 `832×1216` 30 步 / VAE（热态） | Py 4.32 s / 0.16 s | 原生 4.65–4.78 s / 0.205 s | 含 RCAS 0.75 + PNG；挂 LoRA 4.99–5.17 s；2D VAE 较 3D 快 3.4× |
| Anima v1.6 `1152×1536` 35 步 / VAE（热态） | Py 9.56 s / 0.27 s | 原生 9.98–10.32 s / 0.370 s | VAE 显存 3,894 → 2,379 MB（省 1.85 GiB） |
| Anima 8 步热态（HTTP→FFI+SHM）/ 取消 | 1,714 ms / 601 ms | 1,354 ms / 103 ms | 冷启首图 16.64 → 11.49 s；1.6⇄8-Step 14.70 → 3.32 s |
| Ada SM89 分离扩展（8/12 步中位数） | 1,932 / 1,945 ms | 1,734 / 1,771 ms | 竖 −10.3% / 方 −8.9%；4K 无损 PNG 232 → 74.5 ms |
| 4× UltraSharp 放大+精修（`832×1216→1248×1824`） | 22.96 s | 12.41–12.70 s | ESRGAN 4× 纯计算 4.34 → 2.96 s |
| Anima LoRA 热切（9 张序列，常驻） | 36.44 s（8 进程） | 21.10 s（2 进程） | −42%，9/9 PNG 逐字节一致 |
| MOSS v1.1 冷启核验 / 首张（12 GiB 分阶段） | 8.90 s / 18.13 s | 3.75 s / 12.48 s | 换种 6.80 → 5.61 s；34 s 复绘 9.17 → 5.91 s |
| MiniMax H3 单图 `832×480` 73 帧 / 双图 124 帧 | Py 60.52 / 62.54 s | CUDA 44.47 / 48.51 s | −26.5% / −22.4%；直通 NVENC 写盘 −98.8%（84.69→1.04 MiB） |
| MiniMax H3 显存压测（11G vs 3G 预算） | 峰 13,122 MiB（52.6 s） | 峰 5,740 MiB（54.8 s） | MP4 SHA-256 逐字节一致 |
| 整片导出 10 s 1080p60（x264 → NVENC P6） | 8.192 s（5.85 MB） | 4.209 s（8.06 MB） | 省时 42.9%，SSIM 0.9973 vs 0.9962 |
| VoxCPM2 48 kHz（冷启 / 宁宁首块 / RTF） | Py 32.9 s / 134 ms / 0.753 | `q4_int8` 3.08 s / 46 ms / 0.137 | 冷启快 10.7×，显存 5,172→2,277 MiB；16G 与 Anima 共存峰 12.36 GiB |
| NSIS 全量安装包瘦身（SOLID zlib） | 256.64 MB | 181.60 MB（−75.04 MB） | Live2D/QQ 按需 −65 MB；CUDA 单架构 Brotli-9 89.2→13.8 MB |

---

## 2. 已证伪 / 负面结论

- **`sd.cpp` 微批未合批**：Batch 1/2/4 `4.215/5.933/10.019 s` 仍串行，保留逐张回执。
- **Anima 保存重叠无益**：10 竖 `18.51→18.15 s`、方 `19.49→19.68 s`，100 张 0/99 重叠，默认关。
- **MOSS SM89 INT8 GEMM 未提速**：首 `5.70→6.01 s`、连 `2.67→2.84 s`，留原版。
- **软件图形偏慢**：`2048²` 反色 CPU `103.8` vs SwiftShader `193.9 ms`；软合成切页 `11.0→35.7 ms`，默认关。
- **局部反优化 / 禁区**：`panic=abort` 破 `catch_unwind`；`aws-lc-rs` 与 4 MiB 缓冲无益；手写 AVX2 PNG `Up`(1.48) 慢于 LLVM(1.25 ms)；`json_each`(0.709) 慢于 `prepare_cached`(0.575 ms)；Win 保持 `mmap_size=0`；**Kandinsky 2B 常驻 DGL 进程收益仅 ~4.5%**（权重冷载仅 `0.65 s`，同进程连跑 2 张 `15.6→14.9 s`），**`--eager-load` 无净提速**（`16.18 s` vs `15.64 s`），**Kandinsky 关 VAE tiling / `tile=1536` 反慢**（关 tiling `vae_decode` 6.1→18.55 s WDDM 溢出，`tile=1536` 16.58 s）。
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

## 4. Rust 全栈优化对照基线（2026-12-26 — 2026-12-27，bit-exact `max_diff=0`）

| 域与环节 | 优化前 | 优化后 | 倍率 / 降幅 | 关键改动 |
| --- | ---: | ---: | ---: | --- |
| SQLite `catalog` 媒体分页 / `character_relations` | 13.57 / 20.80 ms | 0.378 / 0.856 ms | **35.9× / 24.3×** | `ANALYZE` 修复 `sqlite_stat1` + 索引 Top-K / 早停 |
| SQLite `tasks_recovery_scan` / `gallery("counts")` | 2.027 / 1.169 ms | 0.009 / 0.247 ms | **225× / 4.73×** | `tasks_recovery_scan_v2` / 主键流式 `GROUP BY` |
| 图像 Lanczos3 / RCAS `1248×1824` / Adler-32 | 354.9 / 4.84 / 4.39 ms | 3.59 / 2.19 / 0.44 ms | **98.9× / 2.21× / 10×** | 非 FMA AVX2 + 并行缩放/编码 |
| Inpaint `dilate`(16/48) / `paste_pixels` (`1248×1824`) | 42.2 / 127.2 / 5.82 ms | 1.99 / 3.24 / 2.09 ms | **21× / 39× / 2.78×** | AVX2 `_mm256_max_epu8` + 精确 `/255` 位移 |
| CLIPSeg `logits_mask`（`1248×1824` / `2048²`） | 156.6 / 512.2 ms | 23.22 / 42.36 ms | **6.74× / 12.1×** | 64 列前缀和 + 二分 sigmoid |
| ZIP64 64 MiB 端到端 / 并行写盘 32 MiB / 离线发版 | 153.0 / 158.2 / 3,164 ms | 25.15 / 19.87 / 203.4 ms | **6.1× / 8.0× / 15.6×** | SIMD CRC32 + Rayon 写盘池 + 单遍流式 |
| GGUF 头探测 / `vocab.json` 读 / `mp4_probe` | 4.46 / 1,197 / 132 ms | 0.032 / 10.12 / 0.018 ms | **139× / 118× / 7,419×** | 头部按需读 + `BufReader` + 纯原生探针 |
| Live2D GPU BC7（DX12 `2048²` 12 级 Mip） | RGBA8 21.33 MiB | BC7 5.33 MiB（编 3.41 ms / 缓存 0.61 ms） | **−4.00× 显存** | GPU Compute BC7 + 磁盘缓存 |
| 前端路由拆包 / PSD 主线程 / BananaRig 主线程 | 1,111 / 477.5 / 77.0 KiB | 1,039 / 1.34 / 1.62 KiB | **−72 KiB / −99.7%** | Worker 启动器剥离重库 |

---

## 5. Blood 0.0.25 迁移实测（`exp/blood-endgame-b`，2026-12-27 — 2026-12-29）

### 5.1 核心子系统 vs Rust 同机微基准（早期里程碑汇总）

| 域与指标 | Blood 实测 | Rust 对照 | 结论 |
| --- | ---: | ---: | --- |
| SQLite 195M 活库网关（`record`/`browse`/`blueprints`/写补丁） | **113 / 238 / 334 µs / 0.85 ms** | 125 / 260 / 748 µs / 1.74 ms | 7/8 项胜出，WAL 双池 16c×16k 0 错，双向 `HYZ1` 兼容 |
| `control` / `gpu-ffi`（`plan`/`vram`/`vram-sched`/取消） | **7.3 ns / 0.69 µs / 30.9 µs / 0.38 ms** | — / 1.73 µs / 38.6 µs / — | 显存查询快 2.51×，线性 `VramLease` 零泄漏 |
| `chat`+`cli`（角色解析 / 24 世界书 / 日语分句 / SSE） | **2.1 / 11.1 / 5.7 / 2.5 µs** | 8.2 / 26.5 / 9.7 / 5.6 µs | 5/5 项全胜（快 1.5–3.9×），`caps: []` 纯沙箱 |
| `net-ffi` WinHTTP + CNG SHA-256（32 MiB 下载/续传/哈希） | **69.2 ms (462.6 MB/s) / 54.7 ms / 15.4 ms** | 持平 `aws-lc-rs`（2,077.6 MB/s） | 超时 504 零重试、IMDS 403、取消 SSE 19.3 ms |
| `ort-ffi`（MangaLine DML / PixAI WebGPU `1024×1536`） | **热 157.8 ms / 437 ms**（`max_diff≤1`） | 158.0 ms / — | Top8 标签完全一致，`unload` 租约归 0 |
| `pkg/ui` 原生 D3D12+DirectWrite（B0 压测 + `huiyu-ui-app.exe`） | **1.80 MiB**；10k 卡 P50 **7.00 ms**/P99 **7.6 ms** | WebView2 | 128² 上传 562 µs，首帧 274 ms，双轨 `native-ui.json` 实通 |
| 零 Rust 安装包体（`Huiyu.exe` + `huiyu-runtime.exe` + NSIS） | **850.5 KiB + 11.0 MiB → 121.35 MiB** | Tauri 181.60 MiB | 较 Rust/Tauri 瘦身 **60.25 MiB（−33.2%）** |

### 5.2 Phase B1–B4 全链路真机门禁汇总（RTX 4070 Ti SUPER 16GB，96 测 / 0 lint）

| 阶段 | 实测日期与门禁 | 关键实测指标与零倒退验证 |
| --- | --- | --- |
| **B1-1 / B1-2**<br>推理画质对齐与多族队列 | 2026-12-29<br>82 测 / 0 lint | `anima-miaomiao-v1.6` `832×1216` 30 步 `RCAS=0.75`：冷 Blood **8,685.7 ms** vs Rust 8,715.1 ms；热无 TeaCache **7,244.9 ms** vs 7,358.6 ms；热 TeaCache(`0.10`) **4,335.6 ms** vs 4,483.3 ms——**607 万像素 100% bit-exact（`max_diff=0`）**；内联 `<lora:...>`（3,515.7 ms）后复跑零残留（`max_diff=0`）；`Remacri` 返 400，`4xNomos2_hq_mosr` `3072px` 等比放大 `1024×1536→2048×3072` **2,309.3 ms** / `1536×2048→2304×3072` **4,103.7 ms**；热取消 ACK **21.4 ms**、`activeLeases=0`。 |
| **B1-3**<br>局部重绘 / CLIPSeg / 非阻塞 ORT / 漫画 | 2026-12-29<br>82 测 / 0 lint | `WorkerLane` 非阻塞：冷 PixAI WebGPU（**2,296.0 ms**）并发 141 次 `/api/health` **P50=0.72 ms**（原阻塞 2,239 ms），冷 MangaLine DML（**846.1 ms**）并发 57 次 **P50=0.70 ms**；异步 `/api/manga/jobs`（`lineart` 543 ms、`lite` 热线稿 107 ms + 纯 Blood 网点 642 ms）；`anima_inpaint` 12 步 **4,596.3 ms**（遮罩外与绿诱饵角 `max_diff=0`、内 `MAE=27.27`，SSE 14 帧）；CLIPSeg 缺 ONNX 诚实报 `503`。 |
| **B1-4**<br>六族对称 / MOSS v4 / SeedVR2 DGL | 2026-12-29<br>82 测 / 0 lint | `4x-UltraSharp.pth` Hires-Only `832×1216→1248×1824`（8 步 `RCAS=0.35`）**13,948.7 ms**；PixAI 预热（2,696.7 ms）期间并发 `/api/health` **P50=0.84 ms**；MOSS v4 `768×1280` 10 步 **8,770.8 ms**（`pixel_std=53.39`，14 条 SSE，`activeLeases=0`）；SeedVR2 图/视频 `dryRun` 均过真实 `sd_dgl_check`；本机缺 Vulkan SDK/v3 权重诚实返 `424`。 |
| **B2-2**<br>资源流式校验 / NVENC / 7z / 云端 Video AI | 2026-12-29<br>84 测 / 9/9 门禁（3,839 ms） | 1 MiB 流式 CNG SHA-256 + 二进制头解析（`4xNomos2_hq_mosr` 208 张量全一致）；`WorkerLane` `h264_nvenc` 期间并发 47 次 `/api/health` **P50=1.01 ms**；`/video/batches/{id}/concat` 走纯 Blood `probe_mp4` 零转码 `-c copy`；ZipSlip 拦截 400；冷重启后 `config.json`（保留未知字段）与 SQLite `video_records` 100% 恢复；5/5 Video AI 与 MOSS `fuse-cast`（未配返 409/降级）实通。 |
| **B2-3**<br>48 kHz 语音 / 角色卡 / Pull Chat / OAuth / 流式画廊 | 2026-12-29<br>84 测 / 8/8 门禁（3,550 ms） | 非阻塞 Irodori 48 kHz PCM 冷合成 **1,394 ms**（并发 `/api/health` **P50=1.03 ms**），LRU 命中 **1.2–12.3 ms**；Tavern PNG V2/V3 双向导入导出与 3 轮递归 Lorebook；真增量 `Outcome.Pull` SSE **TTFB=12.7 ms**（并发 P50 0.82 ms，断连即取消）；ChatGPT OAuth PKCE `S256` + JWT `nonce` + DPAPI 加密 + 自动 refresh 统一收口走 `/api/chat`；120 作品 SQL 索引分页 **0.85 ms**；2.5 MiB 分片流式落盘零残留。 |
| **B2-4**<br>通用 Remote Relay / Bridge + `/api/muse/*` | 2026-12-29<br>87 测 / 7/7 门禁（1,897 ms） | 多客户端（`muse`/`grok-bot`/`cli`/`custom`）DPAPI 令牌 + Scope RBAC（越权 403、退役 `qq-bot` 400/404、穿透代理仅放行数据面）；`/api/remote/v1/*` 与 `/api/muse/*` 薄适配全域实通；`requestKey` 幂等/409/跨主体隔离与冷重启 SQLite 持久化；通用 Bot 收件箱中继与 `cloudflared` 隧道监管实通。 |
| **B3**<br>原生 Cubism Live2D C++/D3D11+BC7 + 桌面壳清零 | 2026-12-29<br>92 测 / 门禁 7,435 ms | 零 Rust `huiyu-live2d-renderer.exe`（Cubism 5-r.5 + D3D11 + DirectComposition + HLSL CS_5_0 BC7）：`nene` 8192² 显存 **357.9→89.48 MB（4.00×）**、**2.16 ms/帧**；`natsume` 14×4096²（`hiddenDrawables(101/102/104)`，`drawCalls=52`）**0.83 ms/帧**；`huiyu_desktop_shell.exe --smoke-test` **17/17 全过**（RSS **23.54 MiB**，RFC 2104 HMAC `desktopProof`、Live2D 桥接、Zoom/Mica/热键/托盘/剪贴板/自启/诊断导出），`bloodShellAdapter.ts` 28+ 占位彻底清零。 |
| **B4**<br>性能追平与边缘补齐（B4-1/B4-2/B4-3） | 2026-12-29<br>**96 测 / 0 lint**<br>5/5 门禁（17,467 ms） | ① **Live2D `AICSBC71` 磁盘缓存 + 逐像素 Alpha 穿透 + NSIS**：`nene` 冷 **480.03 ms → 热 113.72 ms（4.22×**，`85.33 MB` VRAM）；`natsume` 冷 **3,744.35 ms → 热 317.12 ms（11.81×**，`298.67 MB` VRAM，15 文件 384 MB）；64×96 Alpha 位图 + 40 Hz 3×3 穿透；NSIS 自动打包 `huiyu-live2d-renderer.exe`。② **HTTP `.br`/`.gz`/`304`/`HEAD`/`Range 206`/`416` + Live2D Import Studio**：`dist/_app/*.js` `.br` `1,985→881 B` + `304`/`HEAD`；5.5 MiB MP4 `Range` 首/中 3 MiB/4 MiB 分块/尾字节均 `206` 零误差、越界 `416`；7 条 `/api/live2d-{model,texture,import*}` 全通（multipart 201/409/回滚/删除/护内置 ID）。③ **AVX2 CPU 核 + SQLite `ANALYZE` + 真 Minisign 热更新**：`1248×1824`（含 `624×912` 大遮罩）实测 `rcas` **4.215 ms**（`max_diff=0`）、`dilate(16/48)` **5.559 / 10.685 ms**、`composite` **2.247 ms**；`tasks_recovery_scan_v2` + 自动 `ANALYZE`（`sqlite_stat1` 就绪）；`--test-updater` 真 `ED` BLAKE2b-512+Ed25519 合法包通过（`key_id=6605d6a042241d41`）、篡改 1 字节自动删包拒装（`deleted=true`）；`--smoke-test` **17/17 全绿**（RSS `26.68 MiB`）。 |

---

## 6. Blood 0.0.27 升级与 5 项性能优化包实测（2026-12-30，bit-exact `max_diff=0`）

> **口径**：同机 RTX 4070 Ti SUPER 16GB (SM89) / i5-12600KF / Blood `0.0.27 (#7bcb4607)`，发布产物启用 `--release --lto thin`。

| 优化项 | 优化前 | 优化后 | 倍率 / 降幅 | 核验与备注 |
| --- | ---: | ---: | ---: | --- |
| **① Anima 多 LoRA 内存池热切**（7 张 `832×1216` 8 步，跨 4 真实 LoRA + 无 LoRA） | 35,489 ms（13 次加载） | **14,870 ms**（**1 次加载**） | **2.39×（−58.1%）** | 8 槽 / 2 GiB LRU 池；切新 LoRA `1,543–1,591 ms`，切回池内 LoRA **`1,206 ms`** ≈ 无 LoRA **`1,199 ms`**；归零/复用 SHA-256 100% 一致，`loraPoolCount=4`、`loraPoolHits=4`、`loraPoolRecycles=0` |
| **② 并行 SIMD PNG 编码**（`832×1216` / `1248×1824` / `2048×3072` 合成；真实 GPU `832×1216` 1.9 MiB） | 5.389 / 10.882 / 30.446 ms | **2.293 / 4.791 / 11.952 ms**；真图 **3–5 ms** | **2.27×–2.55×** | C 常驻线程池 + Up 滤波 + AVX2 Adler-32 + 规范 `DeltaDeflateTable` + Slice-by-8 CRC32；回环解码 **`max_diff=0`** |
| **③ C 侧常驻线程池**（`1248×1824` `dilate16` / `dilate48`） | 5.198 / 9.566 ms | **3.520 / 4.213 ms** | **1.48× / 2.27×** | `HuiyuCpuPool`（SRWLOCK+CV + 短自旋）替换 5 处 `CreateThread`（含 `dilate48` 144 次线程创建） |
| **④ Conditioning 预热**（`/api/anima/prewarm` 冷预热 / 缓存复查 / 预热后首图 `832×1216`） | 仅载权不预热图与条件 | 冷 **1,710 ms** / 命中 **0 ms** / 首图 **1,218 ms** | 缓存命中 **< 1 ms** | 32 项尺寸无关 `ConditioningCacheIndex` + 1 步可抢占 `512×512` 图/条件预热；前台提交即时取消预热，`activeLeases=0` |
| **⑤ `--lto thin` 发布编译**（纯 Blood 跨 crate 核：`median(11k)` / `print_screen(1:1)` / `value_map(fused)`） | 2.835 / 7.898 / 80.795 ms | **2.072 / 5.877 / 74.672 ms** | **−26.9% / −25.6% / −7.6%** | 全项 FNV-1a 校验一致；已接入 `scripts/build-blood-installer.ps1`（`huiyu-runtime.exe` 16.6 MiB，`Huiyu.exe` 1.30 MiB） |
| **⑥ `2x-AnimeSharpV2_MoSR_Sharp` 动漫放大（纯 C GPS→PS 精确折叠）**（`1024×1536 → 2048×3072`，`tile=256`） | 仅 `4xNomos2_hq_mosr`（2,460.3 ms，`MAD=5.57`） | 冷 **2,336.6 ms** / 热 **2,080.7 ms**（`upscaleMs=2,033 ms`）；`/api/anima/jobs` `1.5×` **2,104.2 ms** / `2.0×` **2,066.7 ms** | **−15.4%**（相对 Nomos2） | `sd_cpp_shim.c` 零 Python 线性折叠 `upsampler.in_to_k`（8 组均值）→ `upsampler.0`（缓存 `17,085,708 B`），免改 `stable-diffusion.dll`；实图与 Lanczos2× `MAD=2.03`，线稿无油画涂抹；`Remacri` 返 `400` |
| **⑦ `SeedVR2 7B Sharp INT8` 扩散超分（图 + 视频，独立 `sd-cli` DGL 子进程）**（RTX 4070 Ti SUPER 16GB，`--mmap --vae-tiling`） | 仅 `dryRun` DGL 校验 | 动漫图 `1024×1536→2048×3072`（`/api/anima/jobs`）**47,716 ms**（`13.52 MB` PNG，`MAD=7.16`）；动漫视频 `640×360→1280×720` 24 帧含 AAC 音轨（`/api/sd/seedvr2/upscale`，`window=1`）**38,882 ms**（~1.62 s/帧） | 零 OOM / 零 DLL 冲突 | `sd-cpp-blood-next/sd-cli.exe` 子进程隔离运行（退出即 100% 释放显存），`/api/anima/jobs` 与 `/api/sd/seedvr2/upscale` 均走 `BodyPlan.Worker`，`/api/sd/seedvr2/outputs/{file}` Range `206` 与音轨完好 |
| **⑧ 非阻塞/可取消超分底座 + `Kandinsky 2B` 同图实测**（Anima v1.6 `1024×1536→2048×3072` 同图对照，`BELOW_NORMAL` + Flash Attn + `--vae-tile-size 512`） | `SeedVR2 7B` 同步阻塞 **47,716 ms**（冻结主循环且不可取消）；`/api/sd/upscale` 同步阻塞 2.1 s | **`2x-AnimeSharpV2_MoSR_Sharp`**：冷 **2,241 ms** / 热 **1,774 ms**（`/api/sd/generate` 提交 **17.5 ms** 返 `202`，SSIM `0.9515` / PSNR `35.27 dB`）；**`Kandinsky ImageSR 2.0 Flash 2B`**：提交 **29.4 ms**、总耗时 **15,943 ms**（PSNR `29.72 dB` / SSIM `0.8420`）；**`SeedVR2 7B`（优化后）**：提交 **41.2 ms**、总耗时 **36,948 ms**（PSNR `29.47 dB` / SSIM `0.8674`） | Kandinsky 较旧 7B **2.99×（−66.6%）**；7B 优化后 **−22.6%**；取消 ACK **30.7 ms** | `POST /api/sd/upscale`、`is_pixel_only_standalone` 与 DGL 超分全部离主循环异步执行；74–170 次并发 `/api/health` 探针 **P50 = 13.9–15.9 ms / max ≤ 23.2 ms**（Node 本地 TCP），全程零阻塞且结束后 `activeLeases = 0`；1:1 局部对比确认 7B 会在动漫皮肤/衣领脑补粗颗粒，前台超分最终收口定型为 **`AnimeSharpV2 2×` + `Kandinsky 2B Flash` + `4x-UltraSharp`（Miaomiao 二采重绘）** |
| **⑨ `Kandinsky 2B Flash` VAE 512 分块 + C 多线程低通 + C PNG 反滤波 + 锁外交付**（`1024×1536→2048×3072`，实编 `huiyu_http_slice.exe` E2E 3 轮中位数） | `tile=1024`（DGL `lowpass`）中位 **15,601 ms**（`15,478–16,719 ms`，其中 DGL `lowpass` 占 `2,448 ms`） | `tile=512` DGL `lowpass` 中位 `13,843 ms`；切至 **`tile=512` + C `HuiyuCpuPool` 低通 + C PNG 行反滤波（`huiyu_sd_png_unfilter_rgb8`）+ SIMD PNG 锁外交付**：3 轮 E2E 中位 **`11,710.4 ms`**（热态 `11,498.5 ms`，提交 `16.5–19.9 ms`，完整解码+低通+SIMD PNG 从 `150→133 ms`） | **−24.9%（−3.89 s）**；热态 **−26.3%**；后处理 **18.4×**；tile 显存 **−4×** | 与上游 DGL `flash_t512` 逐像素对照 **`max_diff=2` / MAE `0.2519` / PSNR `54.12 dB`**（与原 `t1024` 对照 PSNR `45.83 dB`），3 轮输出字节完全一致（`7,546,267 B`）；149–181 次并发 `/api/health` **P50 `15.83–15.93 ms`**、`saw404=0`、`activeLeases=0`；同批将 11 处截屏/漫画/ORT/缩略图路径统一接管至 C SIMD PNG、将 UltraSharp 放大移出 `SdRenderStore` 互斥锁 |
| **⑩ 前端首屏包体瘦身与动效清零**（`npm run build` + `lint:animations` + `lint:contrast`） | 入口 CSS **`99.8 / 100.0 KiB`**；首页静态 JS **`778.7 KiB`**；首页壳+路由 **`1,085.2 KB`**；重绘型 `box-shadow` 过渡 **2** 处 | 入口 CSS **`93.9 / 100.0 KiB`**；首页静态 JS **`741.6 KiB`**；首页壳+路由 **`997.5 KB`**；重绘型 `box-shadow` 过渡 **0** 处 | 入口 CSS **−5.9 KiB**；首页 JS **−37.1 KiB**；首页总载 **−87.7 KB** | 异步延后加载非首屏交互/滚动条/表单 CSS（`control-feedback`/`studio-scrollbars`/`studio-fields`/`interaction-motion`），`DesktopTitleBar` 懒载 `runtimeTasks` 消除 `INEFFECTIVE_DYNAMIC_IMPORT`，`DirectorStagePanel` 阴影迁至 `::before` 改用 GPU `opacity` 过渡 |

---

## 7. 全仓热点路径硬件极限优化实测（2027-01-01，云端 Linux VM 口径）

> **口径**：**Ubuntu 24.04 x86_64 / Intel Xeon Platinum 8581C 4 vCPU @ 2.10 GHz（AVX2 / PCLMULQDQ）/ 15 GiB RAM / 无 GPU / Node v22.23.5 / clang & gcc `-O3 -Wall`**；与上文 Windows RTX 4070 Ti SUPER 口径独立隔离。C 核改动需在 Windows 真机补跑 `blood:runtime` 与 GPU 端到端回归。

### 7.1 A1：C/SIMD 图像与 ORT 核（`sd_cpp_shim.c` + `ort_shim.c`，15 核合计 **413.72 → 88.92 ms，4.65×**）

| 核与测试规模 | 优化前 | 优化后 | 倍率 | 精度核验与关键改动 |
| --- | ---: | ---: | ---: | --- |
| `ort_triangle_2k_to_1008`（`2048×3072→1008×1008`） | 216.607 ms | **9.454 ms** | **22.9×** | `max_diff=1`（MAE `0.00009`）；L2 环形缓冲消 37 MB 中间图 + 预计算权表 + SSE4.1/AVX2 |
| `nearest_gray8_832_to_1248` | 5.186 ms | **0.320 ms** | **16.2×** | `max_diff=0`；预计算 `sx_lut` + 重复行 `memcpy` |
| `dilate_bin_1248x1824_p48`（二值遮罩） | 8.769 ms | **1.108 ms** | **7.91×** | `max_diff=0`；AVX2 边界/二值探测 + $O(W\cdot H)$ 2 遍曼哈顿距离变换 |
| `jpeg_encode_512x768_q82` | 9.299 ms | **2.090 ms** | **4.45×** | PIL 回环 `max_diff=1`；AVX2 RGB→YCbCr + 单转置 AAN DCT + 倒数量化表 + 64-bit SWAR 写比特 |
| `kandinsky_2048x3072`（色彩修正） | 65.732 ms | **15.464 ms** | **4.25×** | `max_diff=1`（MAE `0.00004`）；单遍 5 环缓冲 L2 流式融合，消 75.5 MiB `delta_h` 与 19k 缺页 |
| `dilate_gray_1248x1824_p16` / `p48`（灰度） | 6.170 / 9.775 ms | **1.790 / 6.222 ms** | **3.45× / 1.57×** | `max_diff=0`；小半径 AVX2 迭代 + `passes≥24` 切 45° 旋转 2 遍 van Herk（`p<24` 证伪反慢已抬阈） |
| `png_unfilter_mixed_2k` / `up_2k` | 23.805 / 1.711 ms | **7.177 / 1.363 ms** | **3.32× / 1.26×** | `max_diff=0`；AVX2 `Up` + 无分支 SSSE3 `Paeth`/`Sub`/`Avg`/RGBA 剥离 |
| `rcas_1248x1824_rgb8` | 9.489 ms | **2.927 ms** | **3.24×** | `max_diff=0`；全 SIMD RGB24 解交织 + 位移邻域 + 精确 `/255`（证伪 `vgatherdps` 更慢） |
| `composite_inpaint_1248x1824` | 1.103 ms | **0.349 ms** | **3.16×** | `max_diff=0`；AVX2 32B 零遮罩快筛 + 无分支精确 `/255` 混合 |
| `png_encode_2048x3072`（12.89 MB 无损） | 17.188 ms | **7.662 ms** | **2.24×** | **逐字节一致**（`12,891,932 B`）；L1 单行融合 Up+Adler32+Huffman（消 18 MiB 缓冲）+ 分条 PCLMULQDQ CRC-32 合并 |
| `lanczos3_down_2k_to_1248` / `gray8_832_to_1248` | 13.995 / 3.573 ms | **6.323 / 2.715 ms** | **2.21× / 1.32×** | `max_diff=0`；寄存器累加 AVX2 纵向 + 跨步直写居中 ROI（消临时图拷贝） |
| `ort_cs_blur3_1248x1824_r12` | 21.922 ms | **12.356 ms** | **1.77×** | `max_diff=0`；滑动窗口双累加 + 外提索引映射 + AVX2 16 路纵向（证伪 4 行展开反慢至 16.23 ms） |

- **线程池底座（`HuiyuCpuPool`）**：自旋改 acquire 只读加载消除 RFO 缓存行风暴，64B 缓存行对齐，上限扩展至 16 线程；`clang -O3 -Wall`（0 warning）与 `gcc -O3 -Wall` 双编译器核验通过。

### 7.2 A2 / A3 / A4：构建脚本、CLI/中转与前端热路径实测

| 域与指标 | 优化前 | 优化后 | 倍率 / 降幅 | 核验与关键改动 |
| --- | ---: | ---: | ---: | --- |
| 热态零改动 `npm run build`（4 vCPU） | 12.599 s | **10.637 s** | **−15.6%** | 预压缩并发抬至 `availableParallelism()`、跳过瞬态 `ui-stage-` 侧车 JSON 膨胀、同卷原子 `rename` 传递已验 SHA-256；`[desktop:sync]` 2,929 文件 **382 ms** |
| 全量契约测试 `npm test` | 9.630 s | **9.021 s** | **−6.3%** | 33/33 pass（0 fail，3 skipped）；`content-history-snapshot` `WeakMap` 索引消 $O(N^2)$ |
| `withinImageDecodeBudget`（12 MiB 复测 PNG） | 6.806 ms / 12.58 MB 读 | **0.049 ms / 64 KiB 读** | **139.6× / −192× 内存** | `imageThumb.ts` 改为渐进头部 `blob.slice`（PNG 遇 `IDAT` 止，JPEG 遇 `SOF`/`SOS` 止），APNG 与超限图拒绝不变 |
| PSD 图层合成 `compositeLayerInto`（`2048²`） | 32.80 ms | **13.73 ms** | **2.39×** | `max_diff=0`；整型零 Alpha 快跳 + 空目标/不透明直拷 + `putImageData` 脏矩形 + `finally` 归零释放 64 MB 画布 |
| 场景排序 `sortScenes`（2,000 场景） | 2.987 ms | **0.451 ms** | **6.62×** | 施瓦茨变换预提取序键，消除比较器内 $O(N\log N)$ 正则分配 |
| `muse-relay` 分片读/头检 & `cli` 流式落盘 | 多片 $N$ 次查询 / `HEAD` 读 BLOB / 双次读盘 | 单条范围 `SELECT` / `HEAD` 仅查 `length(data)` / 单遍流式哈希 | 实测通过 | 内存 `node:sqlite` + 7B 分片 MCP 帧回归全绿；`waitInbox` 断连即时取消；`wan_motion.py` 去 224 MB 临时文件改 `PIPE` 直传；`prepare_musetalk.py` 去 `403` 重试与乱码 |
| 前端去拐杖 & 布局抖动清零（`vue-tsc` + `eslint` 0 错） | `useQwenStudio` 同步深遍历大对象、`catalogParse.worker` 切回 `zh-CN` 卡旧语种、4 处 `pointermove` 每帧 `getBoundingClientRect` | 浅层追踪、语种状态机修复、悬停期缓存 `DOMRect`、`routeAtmospherePainter` 缓存径向渐变、`imageWorkerPool` 空闲 `15s` 不误杀在途 | `wf -- check` 14/14 Linux 项全绿 | 仅 `blood:runtime` 需 Windows 本机 `blood` 工具链复验 |

