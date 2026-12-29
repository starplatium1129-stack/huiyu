# 绘遇实测数据存档

汇总已核验同机性能、显存、包体对照、**已证伪负面结论**与智能体盲法消融结果。

> **口径**：未注明者均采自 **RTX 4070 Ti SUPER 16GB (SM89) / CUDA 12.8 / 32GB / i5-12600KF**，不直接外推至 6/8GB 显卡或未测环境。

---

## 1. 去 Python 化前后同机对照（2026-12-06 — 2026-12-14）

### Anima 绘图（`anima-miaomiao-v1.6`，Euler，CFG 4.5，seed `1698394529`，热态）

| 画幅与指标 | Python 基准（不含 PNG） | 旧原生 `sd.cpp` | 优化原生 `sd.cpp`（含 RCAS 0.75 + PNG） | 说明 |
| --- | ---: | ---: | ---: | --- |
| `832×1216` 30 步 · 端到端 | 4.32 s | 5.36 s | 4.65–4.78 s | 挂角色 LoRA 为 4.99–5.17 s；单步 0.271 s（快 Python 6%） |
| `832×1216` · VAE 解码 | 0.16 s | 0.69 s | 0.205 s | 原生 2D VAE 较旧 3D 快 3.4×，显存 1,161–1,185 MB |
| `1152×1536` 35 步 · 端到端 | 9.56 s | 11.72 s | 9.98–10.32 s | 单步 0.540 s 与 Python 持平；TeaCache 跳过率 46% vs 51% |
| `1152×1536` · VAE 解码 | 0.27 s | 1.21 s | 0.370 s | 较旧 3D 快 3.3×，VAE 计算显存 3,894 → 2,379 MB（约省 1.85 GiB） |

### MiniMax H3 Ref2VA 视频（Turbo 4 步，CFG 1，外部进程至 MP4 退出）

| 任务规格 | Python 适配器 | 原生 CUDA 引擎 | 收益与备注 |
| --- | ---: | ---: | --- |
| 单图 `832×480` · 73 帧（含封装） | 60.52 s | 44.47 s（首版 50.76 s） | 耗时 −26.5%；CUDA 直通 NVENC 写盘 84.69 → 1.04 MiB（−98.8%） |
| 双图 `448×448` · 124 帧（含封装） | 62.54 s | 48.51 s | 耗时 −22.4% |
| 双角色 `832×480` · 73 帧（纯流式去噪） | 33.13 s | 19.16 s | 耗时 −42.2%，峰值工作集 801 MiB |
| `1344×768` · 73 帧（直通 NVENC 对照） | — | 127.92 → 106.25 s | 写盘 217.78 → 2.17 MiB（−99.0%），峰值工作集 4,271 → 2,415 MiB |

### VoxCPM2 语音合成（48 kHz 流式，热态第 2 轮 `rep1`）

| 指标 | Python 优化版 | 原生 CUDA BF16 | 原生 CUDA `q4_int8` | 收益 |
| --- | ---: | ---: | ---: | --- |
| 冷启动加载 | 32.92 s | 3.33 s | 3.08 s | 快 9.9× – 10.7× |
| 宁宁 · 首块 / 总耗时 / RTF | 134.08 ms / 4,701.04 ms / 0.7534 | 38.50 ms / 797.97 ms / 0.1559 | 46.11 ms / 746.64 ms / 0.1372 | 首块 −66% ~ −71%，RTF 快 4.8× – 5.5× |
| 夏目 · 首块 / 总耗时 / RTF | 108.90 ms / 3,564.44 ms / 0.6962 | 39.49 ms / 849.37 ms / 0.1561 | 47.98 ms / 792.95 ms / 0.1377 | 首块 −56% ~ −64%，RTF 快 4.5× – 5.1× |
| 整卡显存增量 | 未测 | 5,172 MiB | 2,277 MiB（`reclaim` 回收 2,054 MiB） | 降显存 56%；梅尔余弦 0.9993 / 0.9997 |

---

## 2. 原生管线深化、显存与并发实测（2026-12-08 — 2026-12-19）

| 环节与口径 | 优化前 | 优化后 | 备注 |
| --- | ---: | ---: | --- |
| Anima 8 步热态（HTTP → FFI+SHM） | 1,714 ms | 1,354 ms | 任务取消确认 601 → 103 ms；取消后下一张 3.62 → 1.31 s |
| Anima 8 步冷启首图（含转换校验） | 16.64 s | 11.49 s | 转换写入 8.23 → 2.90 s（−64.8%）；1.6⇄8-Step 切换 14.70 → 3.32 s |
| Ada SM89 分离扩展（8 步 12 步实跑，热态中位数） | 1,932.25 ms（竖）/ 1,944.65 ms（方） | 1,734.05 ms（竖）/ 1,770.80 ms（方） | 竖 −10.3% / 方 −8.9%；PNG 体积 1.81 → 1.34 MB（竖），4K 无损编码 232 → 74.5 ms |
| 4× UltraSharp 放大+精修（`832×1216 → 1248×1824`） | 22.96 s | 12.41–12.70 s | ESRGAN 4× 纯计算 4.34 → 2.96 s |
| Anima 已核验 LoRA 热切（9 张序列，常驻） | 36.441 s（8 进程） | 21.095 s（2 进程） | 省 15.346 s（−42%），9/9 PNG 逐字节一致 |
| MOSS v1.1 冷启并行核验（12 GiB 分阶段） | 核验 8.90 s / 首张 18.13 s | 核验 3.75 s / 首张 12.48 s | 12 步模拟 8.25 GiB 空闲换种 6.80 → 5.61 s（−17.5%）；34 s 间歇复绘 9.172 → 5.906 s |
| 16 GB 并发共存（VoxCPM2 `q4_int8` + Anima 8 步） | — | 整卡峰值 12,361 MiB | 最低剩余 3,701 MiB，零 OOM，音频逐字节一致 |
| MiniMax H3 显存压测（11,000 vs 3,072 MiB 预算） | 峰值 13,122 MiB（52.57 s） | 峰值 5,740 MiB（54.83 s） | MP4 SHA-256 逐字节一致 |
| 整片导出 10 s 1080p60（x264 → 新 CPU / NVENC P6 CQ24） | 8.192 s（5.85 MB） | 7.369 s（CPU）/ 4.209 s（NVENC，8.06 MB） | NVENC 省时 42.9%、体积 +37.8%，SSIM 0.9973 vs 0.9962 |
| 出图预览增量流（4 组任务合计） | 471,072 B | 275,063 B | 传输量 −41.6%，预览摘要序列逐项一致 |

---

## 3. 运行时、存储、构建与界面微基准（2026-12-12 — 2026-12-19）

| 模块与环境 | 基线 | 优化后 | 口径与边界 |
| --- | ---: | ---: | --- |
| 任务列表事件流（Linux CPU，160×160 漫画） | 18,751 ms / 完成到查看 2,477 ms | 89 ms / 114 ms | 刻意在空闲轮询刚过提交，非 P95；空闲 21.1 s GET 1 → 0 |
| 作品并行暂存（Linux CPU，8×4 MiB PNG，4 轮中位数） | 1,138 ms | 672 ms（2 路）/ 304 ms（4 路） | 专用存储路径，重复内容无收益 |
| 目录 rkyv 投影 / 50,000 行 SQLite 角色索引 / BLAKE3 | 424.59 ms / 0.769 ms / 167.21 ms | 27.07 ms / 0.023 ms / 62.48 ms | Release CPU 隔离微基准（30×1.32 MB 投影；200 轮热查询；12×64 MiB 4 路 Rayon） |
| `huiyu-chat` 拆分后增量编译（Windows，Cargo 1.97.1） | `check` 4.727 s / `build` 11.706 s | `check` 4.031 s（−14.7%）/ `build` 10.965 s（−6.3%） | 3 轮交错中位数，仅改单文件 |
| 桌面目录种子（6,975 条）/ Node 强制构建（Linux） | 1.858 s / 4.668 s（峰值 516 MiB） | 1.188 s / 3.010 s（峰值 341 MiB） | 产物逐字节一致 |
| NSIS 全量安装包瘦身（SOLID zlib 隔离基线 256.64 MB） | 256.64 MB | 181.60 MB（**−75.04 MB**） | Live2D 按需 −30.37 MB、QQ 按需 −34.69 MB、`dist/` 去重 −3.42 MB、Fat LTO+单 CGU −6.55 MB；CUDA 单架构 Brotli-9 从 89.2 MB 胖 DLL 降至 13.8 MB |
| 无头 Chrome 1600×900 关 GPU：快速切页 / 选项卡下划线 | 响应 104.5 ms（18.9 FPS）/ 落稳 350.5 ms（117 次样式写） | 63.5 ms（34.6 FPS，阻塞 0 ms）/ 200.5 ms（1 次样式写） | 非 WebView2 硬件渲染成绩 |

---

## 4. 已证伪 / 负面结论

- **`sd.cpp` 微批未合批**：Batch 1/2/4 `4.215/5.933/10.019 s`，仍串行采样，保留逐张回执。
- **Anima 保存重叠无益**：10 竖 `18.511→18.153 s`(−1.9%)、方 `19.490→19.678 s`(+1.0%)，100 张 0/99 重叠，默认关。
- **MOSS SM89 INT8 GEMM 未提速**：首 `5.704→6.008 s`、连 `2.672→2.844 s`，留原版。
- **软件图形偏慢**：`2048²` 反色 CPU `103.8` vs SwiftShader `193.9 ms`；Linux 软合成切页 `11.0→35.7 ms`(P95 `114.4→144.6 ms`)，默认关。
- **`panic=abort` 破 `catch_unwind`**：致图库/Live2D 恢复失效，留 `unwind`。
- **`aws-lc-rs` 与 4 MiB 缓冲无益**：256 MiB `2,056` vs `2,053 MB/s`；热文件 4 MiB(`167.21`)慢于 256 KiB(`162.09 ms`)。
- **局部反优化**：`MangaScreen` `gaussian` `4.87→6.64 ms`、`box_blur` `7.60→7.59 ms`；手写 AVX2 PNG `Up`(`1.48`)慢于 LLVM(`1.25 ms`)；`json_each`(`0.709`)慢于 `prepare_cached`(`0.575 ms`)；`character-chat.json` 并行(`11.6`)慢于 `json_object`(`11.1 ms`)；Win 保持 `mmap_size=0`。
- **空白**：缺 Python 显存/MOSS 基线；6/8GB、RTX 30/50、慢盘断电待补测。

---

## 5. 智能体文本盲法消融（2026-12-25）

2 任务（T1 硬件+i18n+Token；T2 `parseHistoryRecipe`）× 3 条件 × 3 worktree = 18 组（Codex 求解，Gemini `pro` 盲评，满分 20）：

| 条件 | 根指令 / 文档 | T1 中位(均) | T2 中位(均) | **总中位** | **总均** | 读 `.md` | 零改中止 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| **A（完整）** | `AGENTS.md` 4,126 B + 29 | 13.00 (13.17) | 8.00 (11.00) | **10.50** | 12.08 | **0 / 6** | 2 / 6 |
| **B（领域）** | `AGENTS.md` 1,151 B + 6 | 9.50 (9.50) | 16.50 (13.33) | **10.75** | 11.42 | **0 / 6** | 1 / 6 |
| **C（最简）** | `AGENTS.md` **305 B** + **0** | **19.00** (15.33) | 14.50 (**15.00**) | **16.00** | **15.17** | **0 / 6** | 1 / 6 |

- **结论**：18/18 零读 `.md`，C 以 **+5.25/+5.50** 胜出（唯一 20/20）；`AGENTS.md` 缩至 305 B 并删 21 份零读文档（216,885 B），约束改写为类型/ESLint/契约测试。

---

## 6. 全栈运行时、存储、图像、推理与前端实测（2026-12-26）

同机 Release 串行基准或真实构建产物（`dist/.vite/manifest.json`）；数值与图像优化均通过 **bit-exact（`max_diff=0`）** 校验。

### 6.1 SQLite 统计信息、索引与热查询（`57f0056d3`，真实 195–224 MB 目录库）

| 环节 | 优化前 | 优化后 | 倍率 | 关键改动 |
| --- | ---: | ---: | ---: | --- |
| `catalog` 媒体分页查询 | 13.573 ms | 0.378 ms | **35.9×** | 全量 `ANALYZE` 修复 `sqlite_stat1` + 索引化 `UNION ALL` Top-K |
| `character_relations` 关系投影 | 20.80 ms | 0.856 ms | **24.3×** | 流式早停 + 借用式轻量关系图 |
| `character-archive.json` / `alias_cache` | 18.67 / 12.81 ms | 12.73 / 10.50 ms | **1.47× / 1.22×** | Rayon 并行零拷贝反序列化 |
| `tasks_recovery_scan` 恢复扫描 | 2.027 ms | 0.009 ms | **225×** | `tasks_recovery_scan_v2` 覆盖全部 3 条 OR 分支 |
| `readGalleryCatalog("counts")` | 1.169 ms | 0.247 ms | **4.73×** | 主键流式 `GROUP BY`，消除临时 B-tree |
| `GallerySearchIndex::build` | 8.573 ms | 4.789 ms | **1.79×** | 4× `json_extract` 下沉至现有 Rayon 并行阶段 |
| `GALLERY_BODY` 解析（4 KB / 300 KB base64） | 0.227 / 6.006 ms | 0.157 / 4.387 ms | **1.45× / 1.37×** | 借用式 `Visitor` + `IgnoredAny` 跳过无用字段 |

### 6.2 图像管线与原生推理 CPU 核（`9d860245e`、`e6e213398`，全部 bit-exact）

| 模块与规格 | 优化前 | 优化后 | 倍率 | 关键改动 |
| --- | ---: | ---: | ---: | --- |
| `image_resize` Triangle `2K→560`（RGB / RGBA） | 10.53 / 12.07 ms | 3.63 / 4.54 ms | **2.90× / 2.66×** | `FlatSpans` + 非 FMA AVX2 2 行展开 + 通道特化 |
| `image_resize` Lanczos3 `2K→1536` / `upscale::lanczos_png` | 7.45 / 354.94 ms | 3.59 / 3.59 ms | **2.08× / 98.9×** | 替换单线程 `imageops::resize` 为共享并行缩放 |
| Adler-32 / `MangaScreen::save_png` / `CpuFrameOperator::png` | 4.39 / 27.10 / 22.13 ms | 0.44 / 8.08 / 8.14 ms | **10.0× / 3.35× / 2.72×** | 共享多线程 PNG 编码 + AVX2 `vpmaddubsw/vpsadbw` |
| 流式 PNG 校验（2K） | 24.68 ms | 20.16 ms | **1.22×** | 逐行流式解码，峰值堆 `~18.8–64 MB → ~16 KB` |
| CLIPSeg `logits_mask`（`grow=16`，`1248×1824` / `2048×2048`） | 156.56 / 512.21 ms | 23.22 / 42.36 ms | **6.74× / 12.09×** | 64 列条带行主序 `f64` 前缀和 + 精确 `f32` 二分 sigmoid 阈值 |
| Anima RCAS `sharpen`（`1248×1824` RGB / `1536×2048` RGBA） | 4.84 / 6.73 ms | 2.19 / 2.75 ms | **2.21× / 2.44×** | 非 FMA AVX2 8px 寄存器直算，移除 256 KiB LUT |
| 终帧预览 `build_final_preview_rgba`（`1248×1824` / `1536×2048`） | 2.84 / 3.24 ms | 0.53 / 0.62 ms | **5.33× / 5.25×** | Rayon 并行 + 乘法移位消除 135 万次 `idiv` |
| Anima Inpaint `dilate`（`1248×1824`，`grow=16` / `48`） | 42.20 / 127.17 ms | 1.99 / 3.24 ms | **21.25× / 39.27×** | AVX2 `_mm256_max_epu8`（32 px/指令）+ Rayon |
| Anima Inpaint `paste_pixels`（`1248×1824` RGB） | 5.82 ms | 2.09 ms | **2.78×** | Rayon 并行 + 精确 `/255` 移位 |
| MangaLine `preprocess` / `postprocess`（`2040×2040`） | 6.24 / 11.96 ms | 1.79 / 2.87 ms | **3.48× / 4.16×** | Rayon 并行，仅填充 padding 区 |
| MangaScreen `print_screen`（`1536×2048`） | 9.57 ms | 5.38 ms | **1.78×** | 提升每行 3 组垂直切片与权重出内循环 |

### 6.3 磁盘、解压、冷启动与前端构建产物（`e6e213398`、`ec78abec6`、`ca86bf340`）

| 环节与规格 | 优化前 | 优化后 | 倍率 / 降幅 | 关键改动 |
| --- | ---: | ---: | ---: | --- |
| ZIP64 64 MiB CRC32 / Deflate+CRC+写盘端到端 | 121.89 / 153.01 ms | 2.88 / 25.15 ms | **42.34× / 6.08×** | `flate2::Crc` SIMD + 256 KiB `BufReader` + 512 KiB `BufWriter` |
| 小文件解压父目录缓存（500 文件） | 69.28 ms | 51.67 ms | **1.34×** | `HashSet` 缓存已创建/校验目录（ZIP64 / 7z） |
| `fast-trust-v1.json` 持久化（存量 200 + 新增 16） | 27.19 ms | 1.41 ms | **19.27×** | 单次 JSON 序列化兼喂 HMAC 与写盘 + 批量 `sync_all` |
| GGUF 头部探测（32 MiB 文件） | 4.461 ms | 0.032 ms | **139.41×** | 256 KiB 起步按需倍增至 16 MiB 上限 |
| `serde_json::from_reader`（1,292 KiB / 49,408 token `vocab.json`） | 1,197.05 ms | 10.12 ms | **118.33×** | 为 4 处裸 `File` JSON 读取补齐 `BufReader(64K)` |
| Live2D 150 文件扫描 / 50× 资源包 overlay `safe()` | 19.93 / 24.02 ms | 5.65 / 3.34 ms | **3.53× / 7.18×** | 目录根单次 `canonicalize` + 去重校验 + `safe_below_root` |
| 前端路由拆包（`/studio-projects` / `/gallery` JS union） | 1,111.2 / 1,059.2 KiB | 1,038.9 / 986.9 KiB | **−72.3 KiB JS** | 剥离 `_workspace-shared`（4.88 KiB），非首页不再拖入 48.3 KiB `home-surface.css` |
| PSD 导入主线程入口（`psdIkiLauncher`） | 477.5 KiB | 1.34 KiB | **−99.7%** | 拆分 Worker 启动器，主线程不再静态打包 `ag-psd` 与 `@ikijs/editor` |

---

## 7. 2026-12-27 剩余 15 项性能优化与 `3bdc216ef` 补测

### 7.1 本批隔离实测（2026-12-27，同机 Release / 中位数）

| 编号与环节 | 规格与口径 | 基线 / 对比 | 优化后 | 倍率 / 降幅 |
| --- | --- | ---: | ---: | ---: |
| **#5** BananaRig Worker 拆包 | `dist/_app` 构建产物 | Worker `77.0 KiB` | 主线程入口 `1.62 KiB` | 主线程剥离 `@ikijs` 编码 |
| **#6** Live2D GPU 降采样 + BC7 + Mipmap | DX12 RTX 4070 Ti SUPER，`2048×2048` 12 级 Mip | 裸 RGBA8 `16.00 MiB`（12 级 `21.33 MiB`） | BC7 12 级 `5.33 MiB`；GPU 编码 `3.406 ms`（含回读 `4.512 ms`）；缓存命中上传 `0.611 ms` | 体积/显存 **−3.00× / −4.00×** |
| **#9** `AviLastFrameScanner` / `tail()` 旁路 | 64.03 MiB MJPEG AVI 扫描 / `1280×720` PNG 旁路命中 | — | `2.509 ms`（`24.92 GiB/s`）/ `1.264 ms` | 跳过 AVI 落盘与 FFmpeg 尾帧重解 |
| **#10** 离线安装 `manifest::verify` | 128×512 KiB（64 MiB，热页缓存，5 轮中位数） | Rayon SHA-256 `18.976 ms` | 收据快路径 `15.158 ms` | **1.25×**（零载荷 I/O） |
| **#11** 并行 ZIP64 / 7z 写盘池 | 64×512 KiB（32 MiB）实盘解压 / 400 文件（16 MiB）7z | 串行+`sync_all` `158.155 ms` | Rayon `stream_entry_at` `19.869 ms`（1,610.5 MiB/s）；7z `279.526 ms` | ZIP64 **7.96×** |
| **#13** PNG→WebP `operations` 批量扫描 | SQLite WAL 4,000 行（~2 KB/行），32 候选 | 32× `instr()` `433.366 ms` | 1× `AhoCorasick` `9.423 ms` | **45.99×** |
| **#14** 离线发版单遍流式 ZIP64 | 67.53 MiB（16×4 MiB 随机 PNG + 3.53 MiB JSON） | .NET Optimal + 后置 SHA-256 `3,164.2 ms`（67.36 MB） | 单遍 STORE+DEFLATE 兼算 SHA-256 `203.4 ms`（67.34 MB） | **15.56×** |
| **#15** 审计与目录种子增量缓存 | 真实仓库 3 轮中位数（输出逐字节一致） | `audit:dead-code` `1,582.1 ms` / `i18n --all` `1,444.4 ms` / `seed.sqlite` 冷 `306.7 ms` | `479.7 ms` / `144.6 ms` / `213.3 ms` | **3.30× / 9.99× / 1.44×** |
| **补测** 纯 Rust `mp4_probe::probe` vs `ffprobe` | `3bdc216ef`：720p24（678 KB）/ 1080p60（54 MB 回退判定） | `132.063 ms` / `144.275 ms` | `0.0178 ms` / `0.0225 ms` | **7,419× / 6,415×** |
| **补测** `MangaScreen` 分阶段耗时 | `3bdc216ef`：`1536×2048` RGB（3 轮中位数） | — | `bilateral` `29.274` / `value_map` `75.394` / `median` `1.498` / `components_runs` `3.020` / `ink_layer` `16.905` / `print_screen` `5.257 ms` | 同步修复 `median_fill_holes` 越界 panic |
| **补测** 3 阶段重复扫描 `duplicate_groups` | `3bdc216ef`：200 文件（含 130 处同尺寸过滤 + 10 组重复） | — | 冷态 `60.481 ms` / 热态 LRU `56.088 ms` | 跳过 130 处非重复全量哈希 |

### 7.2 已落地待补测
**#1** `catalogParse.worker`(129.9K)；**#2** `aics_kv_store` v2；**#3** WebGL2粒子；**#4** `galleryExport.worker`；**#5** `draftRevision`；**#7** QQ WS(6测)；**#8** SHM+Keep-Alive；**#12** Ada复用DLL。

## 8. Blood 0.0.25 迁移（`exp/blood-migration`，2026-12-27–28）

- **1 `MangaScreen`**(1536×2048 16t,0差)：Blood **185.9ms**(DLL 193.7)；反哺Rust **194.8→128.1ms**。
- **2 `pkg/http` vs `axum`**(808K/5.1M,c1/16)：health **39.5/61.8k** vs 35/103k；list **33.4/53.4k** vs 22/94k；POST 19.2/49.4k vs 31/100k。
- **3 `bsqlite`/`sqlite3`/Rust**(195/44M)：seed **1.5**/8.9µs；活库GROUP **263**/322µs、PK **11.6**/12.5µs、覆盖 **36.8**/48.7µs、回表 **4.70**/4.74ms、FTS5 **26.1µs**。
- **4 `P1-1~4`**：`wave` **6.62**/8.25ns、`mp4` **115.5**/140.3ns、`Avi` **0.011**/0.012ms(**283×**)；`seed` **27.6**/63.8µs、`docs` **93.3**/201.9ms。
- **5 `P2-B` 活库网关**(195M,c1)：池char `686→98µs`、16c×16k 0错/30.7M；`blueprints` **334µs(2.24×)**、`record` **113µs**、`browse` **238µs**；Blood 7/8胜。
- **6 `P2-C` 热视图+`control`**：14路由；`nene` **169.9**/204.8µs、`hina` **420.1**/460.7µs；`control`：`plan` **7.3ns**、`redact` **1.89**/2.51µs、`interrupt` **0.71**/3.20µs(**4.5×**)。
- **7 `P2-D` `gpu-ffi`+SSE**(4070TiS)：`vram` **0.69**/1.73µs(**2.51×**)、`Lease` **29ns**、`vram-sched` **30.9**/38.6µs；取消C **6µs**,E2E **0.38ms**。
- **8 `P3-1~3` `sd-cpp-ffi`+SSE**(Anima `832×1216`)：**607万RGB`max_diff=0`**：冷 **77**/111ms、热 **2,950**/2,949ms、取消 **2.22**/3ms；HTTP热 **2,977ms**、`preview`3帧、LoRA **3,398ms**、`img2img` **2,608ms**、`inpaint` **3,164ms**。
- **9 `P3-4` 目录写**(195M WAL双池)：补丁 **0.85**/1.74ms(**2.05×**)、新建 **6.09**/6.47ms、10批 **8.56**/9.13ms、**双向`HYZ1`**；HTTP **1.12ms**(并发browse **1.72ms**)。
- **10 `P2-E` `chat`+`cli`(`caps:[]`,5/5胜)**：`nene.json` **2.1**/8.2µs(**3.9×**)、24世界书 **11.1**/26.5µs、日语+Irodori **5.7**/9.7µs、SSE **2.5**/5.6µs、CLI **0.8**/1.2µs。
- **11 `P3-5` `net-ffi`(WinHTTP+CNG+SSRF)**：32M SHA256 **15.40ms(2,077.6M/s)** 持平`aws-lc-rs`；9场景E2E：32M下 **69.2ms(462.6M/s)**、50%续传 **54.7ms**、超时504(0重试)、IMDS 403、取消→SSE **19.3ms**。
- **12 `P3-6` `ort-ffi`(1024×1536)**：MangaLine(DML)冷 **555**/1,013ms、热 **157.8**/158.0ms(**41.2×**CPU),`max_diff=1`；PixAI(WebGPU,30,877类)热 **437ms**(排榜 **0.97ms**),Top8一致(`rating:g 0.8115`)；`unload`租约归0。
- **13 `P4-1~3` 桌面壳+双轨桥(466K零Rust Win32+WV2)**：`bloodShellAdapter`(+1.5K,0改`.vue`),双窗 **20.2M / nav 221ms**,`desktop_bootstrap`+`.window-controls`/托盘/伴侣窗/`IFileOpenDialog`/0孤儿全过。
- **14 `v0.1`(55测,0 lint)**：工作区401/画廊/缩略图、MoSR 2×/4×(CUDA **96ms**)、WebGPU反推(**2,096ms**)、DML线稿(**883ms**)、DPAPI全绿。
- **15 `P0`(19 crates,68测)**：WAL 50写 **368.4ms**、FTS5 **0.65ms**、画廊 **0.51ms**、VACUUM **24.26ms**、4M WinHTTP **149.9ms**、CLIPSeg **0.60ms**、MangaScreen **33ms**。
- **16 `P1`(74测,0 lint)**：195M活库全检 **1.02s**、Irodori 1.3B **1,340ms**(RTF **0.414**)、NVENC 720p24 **399ms**、`-c copy` **161ms**。
- **17 终局A零Rust(19 crates,74测,35契约测,0 lint)**：移除`desktop-tauri`/`runtime-rs`；`Huiyu.exe` **850.5K**+`huiyu-runtime.exe` **11.0M**+NSIS **121.34M**；`sd.cpp 400a530`+SnapRef SM89(`ggml-cuda` **58.6M**)，512² 4步 **3.40s**，SeedVR2/SnapRef/H3/Live2D全绿。
- **18 终局B `pkg/ui` 原生D3D12+DirectWrite(`exp/blood-endgame-b`)**：B0压测(4070TiS/144Hz)：10k卡滚动P50 **7.00ms**/P99 **7.58–7.70ms**、128²上传 **562–593µs**、CJK/IMM32/HiDPI全绿、首帧 **273.5–276.3ms**；B1~B3 `huiyu-ui-app.exe`(**1.80 MiB** GUI,0 lint,UI **5/5**+runtime **75/75**测,已并入NSIS **121.35M**)实机带`HUIYU_WORKSPACE_TOKEN`直连活库全通：`host_total=32,557 MiB`、`models=13`、`loras=16`、`cat_items=20`、`gal_ok=true`、`rel_nodes=7/rel_edges=18`、WIC立绘上传`tex_uploads=8`、`/api/tts` WAV直播、NVENC自检与滚动分页/详情就绪；Vue3控制中心已接`ControlNativeUiCard`(`native-ui.json`逐页双轨回退)，重度岛(`@ikijs`/`ag-psd`/Live2D)保留WebView2。
- **19 Phase B1-1/B1-2 推理画质对齐+多族/队列/自定义资产(`exp/blood-endgame-b`, 2026-12-29, 82测, 0 lint)**：RTX 4070 Ti SUPER 16GB 同机对照 `main` Rust（`anima-miaomiao-v1.6-sdcpp` `832×1216` 30步 `cfg=4.5` `euler/normal→discrete` `negative=""` `seed=20261228` `RCAS=0.75`，对齐 `cache/sd-cpp-cuda-ext-v1` SM89）：冷态 Blood **8,685.7ms**（load 75 / sample 6,919 / vae 284 / png 13ms）vs Rust **8,715.1ms**；热态无 TeaCache Blood **7,244.9ms**（sample 6,985 / vae 212 / png 19ms）vs Rust **7,358.6ms**；热态 TeaCache(`0.10`) Blood **4,335.6ms**（sample 4,077 / vae 225 / png 14ms）vs Rust **4,483.3ms**——两组全图 607 万像素均为 **`max_diff=0` / `MAE=0.0` / `100.0%` 逐像素 bit-exact**；内联 `<lora:ayachi_nene_v21_anima:0.8>`(12步 **3,515.7ms**) 后空 LoRA 复跑 **`max_diff=0`**（零残留污染）；`Remacri` 退役返回 HTTP 400，纯像素 `4xNomos2_hq_mosr` `3072px` 等比上限 `1024×1536→2048×3072` **2,309.3ms** / `1536×2048→2304×3072` **4,103.7ms**（零拉伸）；真实 GPU FIFO 队列暂停/排队取消/热取消 ACK **21.4ms**（`21,363µs`、`activeLeases=0`）、`/api/{anima,moss}/prewarm` 门禁全绿。
- **20 Phase B1-3 局部重绘+CLIPSeg+非阻塞 ORT+真漫画网点管线(`exp/blood-endgame-b`, 2026-12-29, 82测, 0 lint)**：RTX 4070 Ti SUPER 16GB release 实测（`huiyu_http_slice.exe`，Win32 常驻 ORT 后台线程 + 选择性 `http.WorkerLane` `BodyPlan.Worker` 卸载）：① **非阻塞 `WSAPoll`**：冷态 WebGPU PixAI(`832×1216`, 30,877类) **2,296.0ms**（16 tags）期间并发 141 次 `/api/health` **P50=0.72ms / P95=22.49ms / max=83.64ms**（原单线程阻塞 `2,238.7ms`），热态 **455.1ms** 并发 28 次 **P50=1.26ms / max=25.74ms**；冷态 DirectML MangaLine **846.1ms**（load 333.4 / infer 485.0ms, `mean_gray=245.17`）并发 57 次 **P50=0.70ms / max=23.17ms**；`POST /api/ort/unload` 释放 `unloadedSessions=2, activeLeases=0`。② **真异步 `/api/manga/jobs`**：`lineart`(`autoLines=true`) 提交 **9.04ms**、DirectML 完成 **543ms**(`832×1216`) 且 `/result==/lineart`；`lite`(`levels`+DirectML `autoLines`+纯 Blood `huiyu-manga-screen`+`cream` 分镜框 `margin=40,border=5`) 热态线稿 **107ms** + 纯 Blood 网点/纸纹 **642ms**（输出 `896×1280`，角点 RGB `[247,244,237]`，含 `requestKey` 幂等与取消）。③ **诚实 CLIPSeg 门禁**：补齐 ImageNet 归一化、DirectML 单例行复制、1:1 Rust 后处理（center-aligned 双线性 + 3×r2 预模糊 + sigmoid + 膨胀 + 3×r12 羽化），本机缺失 ONNX 时 `/api/anima/status` 如实报 `automaticMask:false`、推理返回 `503 CLIPSEG_MODEL_MISSING`（tokenizer `200`, `vocabSize=49408`）。④ **真实 `anima_inpaint` + SSE**：`anima-miaomiao-v1.6-sdcpp` `832×1216` 12步红通道手绘遮罩+绿色诱饵角点+`growMaskBy=8`+`denoisingStrength=0.85` 耗时 **4,596.3ms**，`rcasStrength=0.0`，**遮罩外 `max_diff=0`、绿色诱饵角 `max_diff=0`、遮罩内 `MAE=27.27`**，实时 SSE 14 条事件含 `done`，空遮罩/尺寸不匹配返回 `400`。
- **21 Phase B1-4 六族路由对称+MOSS v4+UltraSharp精修+SeedVR2 DGL真机校验(`exp/blood-endgame-b`, 2026-12-29, 82测, 0 lint)**：RTX 4070 Ti SUPER 16GB release 实测：① **`4x-UltraSharp.pth` Hires-Only 精修 + 6 族实时 SSE + 真 `/api/generation/jobs/{id}`**：`anima-miaomiao-v1.6-sdcpp` `832×1216×1.5 → 1248×1824`（8步 `denoise=0.55`）总耗时 **13,948.7ms**（sample 6,538 / vae 540ms），**`rcasStrength=0.35`**，`/api/anima/jobs/{id}/events` 12 条实时 SSE，未知 ID `GET/DELETE /api/generation/jobs/*` 如实返回 `404`。② **非阻塞 `/api/interrogate/warmup` + 真切模/预热取消**：WebGPU PixAI 预热 **2,696.7ms**（load 1,904.3 / infer 598.3ms，30,877 tags）期间并发 125 次 `/api/health` **P50=0.84ms / max=104.21ms**；`POST /api/models/switch` 真实释放常驻 worker（`evictedSdSession=true`）；空闲 `/api/speculative/cancel` 如实返回 `cancelled=false`。③ **MOSS v4 实跑**：`moss-miaomiao-realskin-v1.0-sdcpp` `768×1280` 10步（`Qwen3.5-9B-Q4_K_M`+`flux2-vae`+`moss_official_sigmas`+`512×512@0.25 VAE tiling`）总耗时 **8,770.8ms**（load 65 / sample 6,145 / vae 664ms，`pixel_std=53.39`，`/api/moss/jobs/{id}/events` 14 条 SSE，结束后 `activeLeases=0`）。④ **SeedVR2 DGL 语法修复与 `sd-cpp-blood-next` 实核**：修复 `sd_cpp_shim.c` 中 `image::save`/`video::save` 赋值错误后，图/视频双模式 `dryRun` 均通过真实 `sd_dgl_check`（`200 dglChecked=true`）；`snapref/generate` 拒绝 MOSS v4（`400`），本机尚未安装 Vulkan SDK 与 Anima v3/SnapRef v3/SeedVR2 7B 权重故如实报 `hasVulkanBackend=false` / `424`。
- **22 Phase B2-2 资源流式校验+控制面持久化+非阻塞NVENC/7z+真云端Video AI与Fuse(`exp/blood-endgame-b`, 2026-12-29, 84测, 0 lint)**：RTX 4070 Ti SUPER 16GB release 9/9 实机门禁（总耗时 **3,839ms**）：① **1 MiB 恒定内存流式 CNG SHA-256 + 二进制头解析**：对 `4xNomos2_hq_mosr.safetensors`（`8,593,400 B`）流式哈希与 Python `hashlib` 完全一致，解析出 `format=safetensors` / `tensors=208`，损坏文件如实 `compatible=false`、缺失返回 `404`。② **WorkerLane 非阻塞 7z 解压与 FFmpeg `h264_nvenc`**：双段 `h264_nvenc` 导出期间并发 47 次 `/api/health` **P50=1.01ms**（`activeLeasesAfter=0`）；`/api/video/batches/{id}/concat` 经纯 Blood `probe_mp4_bytes` 自动走零转码 `-c copy` 合并为 `538,311 B` 有效 MP4；ZipSlip `../` 归档拦截 `400`。③ **控制面配置/视频 SQLite 跨重启持久化 + 假 200 清零**：冷重启后 `config.json`（含保留未知旧字段、`mode`、`autoStartVoice`、`memoryPolicy`）与 SQLite `video_records`（`video_jobs`/`batches`/`requests`/`studio_projects`）100% 恢复；`GET /api/logs` 返回环形缓冲真实日志，`GET /api/resources/status` 扫出 7 个真实 runner，退役服务（`webui`/`llama`/`ollama`/`comfy`）返回 `410`，无快照 `runners/rollback` 返回 `409`，未配置云端 API 时 `/api/video-ai/*` 均返 `409 AI_LLM_UNAVAILABLE`、`/api/interrogate/fuse-cast` 返 `fused=false (no_api_route)`，接入上游后 5/5 Video AI 动作 + MOSS `fuse-cast`（含 `cast_anchor` 锁定与 SHA-256 缓存命中）全通过。
- **23 Phase B2-3 非阻塞48kHz语音+PNG角色卡/3轮递归世界书+Pull流式Chat/ChatGPT OAuth+SQL索引画廊与流式落盘上传(`exp/blood-endgame-b`, 2026-12-29, 84测, 0 lint)**：RTX 4070 Ti SUPER 16GB release 8/8 实机门禁（总耗时 **3,550ms**）：① **非阻塞 Irodori 48kHz PCM + LRU 缓存**：`GET /api/tts-stream` 走 `WorkerLane` + `VramLease(.Voice(.Irodori))` 产出 `48000 Hz` `pcm_s16le`（`122,880 B`），冷合成 **1,394ms** 期间并发 47 次 `/api/health` **P50=1.03ms**（`max=22.82ms`），二次请求命中 60 条 / 48 MiB LRU 缓存（`X-Tts-Cache: hit`，**1.2–12.3ms**），同缓存支持 `GET /api/tts` 返回 RIFF/WAVE。② **真云端翻译与诚实语音/ASR**：`POST /api/translate` 未配置云端 LLM 时返 `409 AI_LLM_UNAVAILABLE`、配置后真实翻译；`POST /api/speech-input/transcribe` 未配置返 `503 ASR_UNAVAILABLE`、配置云端 Whisper 端点后真实转写；`/api/voice/setup/{plan,prepare}` 实探本机 Vulkan0 RTX 4070 Ti SUPER 与 `Irodori-TTS-1.3B-MF-v5-Q8_0.gguf`。③ **Tavern PNG V2/V3 角色卡与 3 轮递归 Lorebook**：`multipart/form-data` 导入 PNG `tEXt(chara)` 自动建库落盘（`card-<64hex>`）、PNG 双向导出写入 CRC-32 合法 `chara`+`ccv3` 块、`/lore-match` 实测 3 轮递归触发全命中；`/api/chat/{summarize,illustrate-prompt,search}` 全接真实上游（`<story_data>` 防注入 + 纯 ASCII 净化 + HTML `uddg` 解码）。④ **真增量 `http.Outcome.Pull` SSE + 统一 ChatGPT OAuth**：WinHTTP `WinHttpQueryDataAvailable` + 512 KiB 环形缓冲驱动 `POST /api/chat` 增量流式输出，**TTFB=12.7ms**（总流 553.3ms，期间并发 `/api/health` **P50=0.82ms**）且客户端断连即刻取消；ChatGPT OAuth 实测 OIDC 发现 + PKCE `S256`（CNG `BCryptGenRandom`）+ JWT `nonce` 校验 + DPAPI 加密落盘零明文 + 过期自动 `refresh_token` 轮换 + `provider:"chatgpt"` 统一收口走 `/api/chat`。⑤ **SQL 索引画廊与恒定内存流式落盘上传**：120 作品下 `gallery/catalog?projection=counts` SQL JSON1 聚合、`gallery/query` 走 `artworks_live_idx`/`artworks_fts` 索引分页 **0.85ms**；`2.5 MiB`（5×512 KiB）分片通过 `huiyu_net_append_file` 直接流式落盘至 `tmp/upload-<op>.part` 并由 1 MiB 流式 `sha256_file` 校验，commit/abort 零残留。
- **24 Phase B2-4 通用远程接入层 Remote Relay / Bridge + `/api/muse/*` 薄适配层 + 隧道监管(`exp/blood-endgame-b`, 2026-12-29, 87测, 0 lint)**：RTX 4070 Ti SUPER 16GB release 7/7 实机门禁（总耗时 **1,897ms**）：① **多客户端 DPAPI 鉴权 + 细粒度 Scope RBAC + 隧道安全边界**：纯 Blood 契约（`huiyu-contracts/src/remote_relay.blood`）支持 `muse` / `grok-bot` / `cli` / `custom`，拒绝退役 `qq-bot`（`400`）与 `/api/muse/{qq,wechat}/*`（`404`）；CSPRNG 令牌（`hy_rem_*`）经 DPAPI 加密落盘零明文 + 恒定时间 SHA-256 校验 + 即时轮换失效；`grok-bot-1`（仅 `read`+`chat`）越权访问 `draw`/`video` 返 `403 REMOTE_FORBIDDEN_SCOPE`；穿透代理头仅放行携带有效令牌的远端数据面并拦截跨站 `Origin`（`403`）及本地管理面（`421/403`）。② **`/api/remote/v1/*` 与 `/api/muse/*` 薄适配全域实通**：`guide` / `options` / `catalog` / `gallery`（含二进制文件流与 `X-Media-Sha256`）/ `video` / `voice` / `interrogate` 零复制逻辑全实通；`jobs/preview` 实跑 `anima-miaomiao-v1.6-sdcpp` LoRA 解析与 `3072px` 等比放大上限并拒绝退役 `Remacri`（`400`）。③ **`requestKey` 幂等与冷重启持久化**：同键同体回放 `replayed=true`、同键异体拦截 `409 REQUEST_KEY_CONFLICT`、跨客户端主体隔离（`remote:<client_id>` 返 `404`）；冷重启后 DPAPI 客户端与 SQLite 远程任务/批次（`ImageBatchPlan`）100% 恢复。④ **通用外接 Bot 桌面收件箱中继与真实隧道监管**：`grok-bot-1` 拉取 `/api/remote/v1/inbox` 后 `/api/chat/muse/status` 与 `/api/control/muse-relay/status` 实时翻转为 `receiving=true` / `connected=true`，回复支持幂等重放、`409` 冲突拦截与 `drawing` 附带；`/api/share-link` 与 `/api/remote/v1/tunnel/{status,start,stop}` 实探本机 `cloudflared` 并诚实返回状态（`DISABLE_TUNNEL=1` 返 `403 TUNNEL_DISABLED`）。
- **25 Phase B3 原生 Cubism Live2D D3D11+BC7 GPU 渲染器 + Blood 桌面壳全能力 + `bloodShellAdapter.ts` 零空壳(`exp/blood-endgame-b`, 2026-12-29, 92测, 0 lint)**：RTX 4070 Ti SUPER 16GB release 全链路实机门禁（`verify_b3_gates.py` 全部通过，总耗时 **7,435ms**；`npm run wf -- check` 与 `npm run build` 全绿）：① **零 Rust 原生 Cubism 5-r.5 GPU 渲染器**（`blood-runtime/native-live2d-cpp`，C++17 + D3D11 + DirectComposition + HLSL CS_5_0 直出 `BC7_UNORM` 零回读拷贝 + 线性预乘直通 Mipmap）：`nene`（8192² 图集）显存由未压缩 357.9 MB 压缩 **4.00×** 至 **89.48 MB**，512×768 渲染 **2.16 ms/帧**（5 表情 / 8 动作 / Cubism HitTest 命中）；`natsume`（14×4096² 图集）`BC7_UNORM` + `hiddenDrawables(101/102/104)` 剔除底板后 `drawCalls=52`，渲染 **0.83 ms/帧**；`destroy` 显存即时归零（`0 B`）。② **Blood 桌面壳实机 WebView2 + HMAC 网关监管 + Live2D 子进程桥接**（`huiyu_desktop_shell.exe --smoke-test`，总耗时 **2,401 ms**，WebView2 `159.0.4402.78`，进程 RSS **23.54 MiB**，窗口 `14.3 ms` / Env `20.4 ms` / Controller `206.6 ms` / 导航 `283.1 ms` / Vue 3 挂载 `0.2 ms`）：实测 **17/17 项全过**——`gw_proof=true`（WinHTTP + CNG RFC 2104 HMAC-SHA256 `desktopProof` 握手）、`live2d_bridge=true`（JS → Blood 壳 → Win32 Job Object 管道 → `huiyu-live2d-renderer.exe` → RTX 4070 Ti SUPER BC7 加载/HitTest/释放闭环）、`zoom=true`（WebView2 `ZoomFactor` 持久化）、`backdrop=true`（Win11 DWM Mica/Dark）、`prefs=true`（全局热键注册/冲突回滚）、`startup_mode=true`（`companion-preferences.json` 无损保留未知用户字段 `userCustomTag`）、`diag=true`（诊断包落盘校验），同时补齐 HKCU 自启注册表、`ITaskbarList3` 任务栏进度、隐私过滤剪贴板感知、伴侣聊天窗与跨窗 `chat_relay`、动态非系统盘推荐并彻底清除硬编码开发路径。③ **`bloodShellAdapter.ts` 占位清零**：全部 28+ 原 no-op 桌面命令与 10 项 `aics_live2d_*` 桥接 + 双向 `shell.onEvent` 推送全部接入真实 `huiyu-desktop-shell` IPC。
