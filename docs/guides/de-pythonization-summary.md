# 绘遇去 Python 化演进与实测汇总

本文档汇总 2026-12-06 至 2026-12-14 期间，绘遇从 Python 依赖推理演进为原生桌面内核的里程碑、同机实测数据、显存表现与已知边界。

所有实测数据均采集自同一台 Windows 开发机：RTX 4070 Ti SUPER 16 GB（SM 8.9）、CUDA 12.8、32 GB 系统内存、i5-12600KF。结果仅代表已测硬件、模型与口径，不直接外推至其他显卡或未测模型。

## 1. 演进里程碑

| 日期 | 提交 | 核心进展 |
| --- | --- | --- |
| 2026-12-06 | `9a6d0da24` | 接入免 Python `sd.cpp` / ONNX 运行时、纯 Rust 漫画网点与模型清单 |
| 2026-12-08 | `ae291974d` | 完成 Anima `sd.cpp` 三层融合加速、UltraSharp 放大、PixAI 与漫画化去 Python 化；默认桌面包切至零 Python 推理文件（104 个历史脚本剥离为 1.83 MB 可选扩展） |
| 2026-12-08 | `ffb77e956` | MOSS 与 Qwen 漫画化迁入 FFI + 共享内存 Worker |
| 2026-12-09 | `f3a20c945` | 全链路零轮询 SSE、共享内存复用、Windows Event 取消唤醒、双槽热池、ESRGAN SM80+ Tensor Core 融合与 4K PNG 加速 |
| 2026-12-12 | `ac5a2d235` / `c45ef9f0f` | Ada H256/PNG 加速、Anima 冷启动转换加速、MOSS 智能显存管理与 Windows 进程显存预算 |
| 2026-12-13 | `22458d29a` | 接入原生 C++ CUDA 版 VoxCPM2 与 MiniMax H3 Ref2VA、VoxCPM2 Q4/INT8 量化、CUDA 显存直通 NVENC、16 GB 显卡并发共存验证 |
| 2026-12-14 | `9dca0ca8f` | 正式退役已原生化的 Anima、MOSS、H3 与 VoxCPM2 Python 回退路径 |
| 2026-12-14 | `e95b8ccf0` 至 `88c54c62e` | 接入 `wgpu` 锐化与漫画网点、DirectML 辅助推理、DirectStorage 1.2 BypassIO 权重加载、并行无损 PNG 与条件缓存索引、RGBA8 采样预览直传并随包绑定 `huiyu-h3.exe` |

### 当前原生化版图

| 能力域 | 当前默认执行链路 | Python 状态 |
| --- | --- | --- |
| 绘图（Anima / MOSS / QWEN-Manga） | `sd.cpp` + 自研 CUDA 融合算子 + FFI/SHM Worker | Anima、MOSS 原生主路径已退役 Python 回退 |
| 参考图生视频（MiniMax H3 Ref2VA 4 步） | 原生 `huiyu-h3.exe`（CUDA + NVENC 显存直通） | 原生支持路径已退役 Python 回退 |
| 语音合成（VoxCPM2） | 原生 `huiyu-voxcpm2.exe`（CUDA Graph + Q4/INT8） | 已退役 Python 回退 |
| 视觉辅助与后处理（PixAI / MangaLine / CLIPSeg / 漫画网点 / RCAS / UltraSharp / Remacri） | Rust + ONNX Runtime / `wgpu` / DirectML / `sd.cpp` ESRGAN | 已去 Python 化 |
| 兼容保留功能 | `HUIYU-Python-<版本>.zip` 可选扩展 | Krea 2、Qwen 2.1 BF16、Anima `regions` / `sketchControl`、Wan 5B / LongCat / MuseTalk、工作室导出等按需加载 |

### 配置、分发和执行的边界

- `huiyu-runtime-distribution` 负责固定版本清单、安装/升级、校验收据和回滚，不创建推理上下文。`huiyu-sd-cpp` 封装 Windows 的 DLL 调用、独立进程、命名管道和共享内存。任务状态、预览和模型选择保留在 `huiyu-inference`。
- `native_python::command` 仍启动工作室导出和兼容推理 worker；`python_extension` 验证随包清单并解析已安装扩展；`generation::native::local_python` 为设置页探测用户已有解释器。它们不是原生主路径的依赖条件。保留运行时按需选择，而不是删掉模块或加默认关闭的编译开关，避免已安装扩展在标准桌面包中失效。

## 2. 去 Python 前后同机实测对照

以下三项拥有同机 Python 基线与原生引擎的直接对比记录。

### 2.1 Anima 绘图出图速度

基准模型为 `anima-miaomiao-v1.6`（Euler、CFG 4.5、同种子 `1698394529`）。注意口径差异：Python 基准（`compiled-fused-sage + TeaCache 0.10`）不含 PNG 编码，优化后原生 `sd.cpp`（第 1+2+3 层）包含 C++ `RCAS 0.75` 锐化与 PNG 编码。详细消融见 [Anima 免 Python 画质与速度对齐记录](anima-sdcpp-parity.md)。

| 画幅与指标（热态） | Python 基准（不含 PNG） | 旧版原生 `sd.cpp` | 优化后原生 `sd.cpp`（含 RCAS 与 PNG） | 结论 |
| --- | ---: | ---: | ---: | --- |
| `832×1216` 30 步 · 端到端总耗时 | 4.32 s | 5.36 s | 4.65–4.78 s | 反超旧版 11%–13%，接近 Python；挂角色 LoRA 为 4.99–5.17 s |
| `832×1216` · VAE 解码 | 0.16 s | 0.69 s | 0.205 s | 原生 2D VAE 较旧版 3D VAE 快 3.4× |
| `832×1216` · 单步有效耗时 | 0.289 s | 0.246 s | 0.271 s | 单步算力快于 Python 6% |
| `1152×1536` 35 步 · 端到端总耗时 | 9.56 s | 11.72 s | 9.98–10.32 s | 大图压进 10 秒档，与 Python 基本持平 |
| `1152×1536` · VAE 解码 | 0.27 s | 1.21 s | 0.370 s | 原生 2D VAE 较旧版快 3.3× |
| `1152×1536` · 单步有效耗时 | 0.538 s | — | 0.540 s | 与 Python 持平 |

端到端总耗时原生略多 0.3–0.7 秒，主要来自计入 PNG 编码与 TeaCache 跳过率差异（原生 43%–46%，Python 51%–53%）。

### 2.2 MiniMax H3 参考图生视频速度

基准为 Turbo 4 步、CFG 1、外部启动进程至写出 MP4 并退出。详见 [H3 原生引擎说明](../../tools/h3-native/README.md)。

| 任务规格 | Python 适配器 | 原生 CUDA 引擎 | 提速幅度 |
| --- | ---: | ---: | ---: |
| 单图 `832×480` · 73 帧（含封装） | 60.52 s | 44.47 s（首版 50.76 s） | 耗时减少 26.5% |
| 双图 `448×448` · 124 帧（含封装） | 62.54 s | 48.51 s | 耗时减少 22.4% |
| 双角色 `832×480` · 73 帧（纯流式去噪） | 33.13 s | 19.16 s | 耗时减少 42.2% |

原生离线批次复用常驻层时，后续单条不含封装耗时为 23.92–24.40 秒。

### 2.3 VoxCPM2 语音冷启动与流式合成

数据来源为本地对照脚本 [benchmark_compare.py](../../tools/voxcpm-native/benchmark_compare.py) 与 [benchmark_quant.py](../../tools/voxcpm-native/benchmark_quant.py) 产出的 `runtime/tmp/voxcpm-native/compare/comparison_report.json` 与 `quant_report.json`（48 kHz 流式合成，取热态第 2 轮 `rep1`）。

| 指标 | Python 优化版 | 原生 CUDA BF16 | 原生 CUDA `q4_int8` | 提速幅度 |
| --- | ---: | ---: | ---: | --- |
| 冷启动加载 | 32.92 s | 3.33 s | 3.08 s | 快 9.9× 至 10.7× |
| 宁宁 · 首块延迟 | 134.08 ms | 38.50 ms | 46.11 ms | 延迟降低 66%–71% |
| 宁宁 · 总耗时 / RTF | 4,701.04 ms / 0.7534 | 797.97 ms / 0.1559 | 746.64 ms / 0.1372 | 按 RTF 快 4.8× 至 5.5× |
| 夏目 · 首块延迟 | 108.90 ms | 39.49 ms | 47.98 ms | 延迟降低 56%–64% |
| 夏目 · 总耗时 / RTF | 3,564.44 ms / 0.6962 | 849.37 ms / 0.1561 | 792.95 ms / 0.1377 | 按 RTF 快 4.5× 至 5.1× |

音质核对中，原生 BF16 与 Python 的梅尔包络余弦相似度为 0.9976（宁宁）和 0.9995（夏目）；原生 `q4_int8` 与原生 BF16 的梅尔包络余弦相似度为 0.9993 和 0.9997，ASR 转写语义一致。

## 3. 去 Python 后的原生深化加速

完成去 Python 化后，原生链路继续消除进程通信、解码、超分与分发瓶颈（均为原生版本前后对照）：

| 优化环节 | 优化前 | 优化后 | 收益与来源 |
| --- | ---: | ---: | --- |
| Anima 8 步热态出图（HTTP → FFI+SHM） | 1,714 ms | 1,354 ms | 省去 HTTP 与重复编解码，[Anima 对齐记录](anima-sdcpp-parity.md) |
| 任务取消确认耗时 | 601 ms | 103 ms | 内核事件唤醒由 6,886 μs 降至 8 μs，`f3a20c945` |
| 取消后立即画下一张 | 3.62 s | 1.31 s | [Anima 对齐记录](anima-sdcpp-parity.md) |
| Anima 8 步冷启动首次出图（含转换校验） | 16.64 s | 11.49 s | 缩短 30.9%，其中转换写入 8.23 s → 2.90 s（-64.8%） |
| 模型切换首图（1.6 ⇄ 8-Step） | 14.70 s / 14.19 s | 3.32 s / 3.22 s | 按 SHA-256 独立缓存 ConvRot，快 4.4× |
| 局部重绘松笔试画（8 步热态） | — | 1.23–1.29 s | 预热 8 步模型仅需 2.13 s |
| 4× UltraSharp 放大加精修（`832×1216 → 1248×1824`） | 22.96 s | 12.41–12.70 s | 复用模型 + 直接卷积 + 并行缩放，省时 45%–46% |
| ESRGAN 4× 纯计算（SM80+ Tensor Core 融合） | 4.34 s | 2.96 s | `f3a20c945` |
| 4K 无损 PNG 编码 | 232 ms | 74.5 ms | 快 3.1×，`f3a20c945` |
| Ada SM89 分离扩展（8 步 12 步实际运行，后续中位数） | 1,932.25 ms | 1,734.05 ms | 竖图降 10.3%，方图降 8.9%，[Ada 实测](anima-ada-performance.md) |
| H3 `1344×768` 73 帧 CUDA 直通 NVENC | 127.92 s / 写盘 217.78 MiB | 106.25 s / 写盘 2.17 MiB | 写盘降 99.0%，`832×480` 写盘 84.69 → 1.04 MiB（-98.8%） |
| CUDA 加速库分发体积 | 89.2 MB 多架构胖 DLL | 13.8 MB（SM89 Brotli-9） | 下载体积降 84%；单算子增量重编 2.18 s |
| 默认安装包 Python 脚本数 | 104 个 | 0 个（推理扩展独立） | 扩展包约 1.83 MB，含全树 SHA-256 校验 |

## 4. 显存与内存表现

项目目前尚未补采同机 Python 基线的显存对照，以下均为原生链路的实测与原生内部优化对比：

| 模块 | 测量口径 | 实测数据 | 关键结论 |
| --- | --- | --- | --- |
| Anima 2D VAE 解码 | `1152×1536` 计算显存 | 3,894 MB → 2,379 MB | 省 1.52 GiB（-39%）；第 3 层消除填充缓冲后合计约省 1.85 GiB，`832×1216` 占 1,161–1,185 MB |
| VoxCPM2 量化降显存 | 整卡显存增量 / 实际分配 | BF16 5,172 MiB → `q4_int8` 2,277 MiB（分配 1,666.2 MiB） | 显存减少 56%（省 2,895 MiB），`reclaim` 后可回收 2,054 MiB |
| 16 GB 显卡并发共存 | VoxCPM2 `q4_int8` 常驻 + Anima 8 步并发 | 整卡峰值 12,361 MiB，最低剩余 3,701 MiB | 不卸载语音直接并发出图，零 OOM，音频逐字节确定 |
| MiniMax H3 显存压测 | 去噪预算 11,000 vs 3,072 MiB | 整卡峰值 13,122 MiB → 5,740 MiB | 耗时仅由 52.57 s 增至 54.83 s，MP4 逐字节一致；系统内存峰值工作集从 12,554 MiB 降至 2,396–2,456 MiB |
| MOSS 分阶段显存调度 | `768×1280` 12 步，模拟 8.25 GiB 空闲 | 磁盘峰值 13,345 MiB / 紧凑分阶段峰值 14,221 MiB | 换种子出图 6.80 s → 5.61 s（-17.5%）；空闲自适应保留让 34 秒间歇复绘从 9.172 s 降至 5.906 s |

## 5. 数据边界与待补测项

为保持记录诚实可复核，以下空白与限制需明确标注：

- **缺少同机 Python 基线的显存对照**：Anima、MOSS、H3 与 VoxCPM2 的测试均未记录同机 Python 侧整卡显存峰值。
- **MOSS 无 Python 前后对照**：[MOSS 显存调度和实测](moss-memory-performance.md) 明确标注未测 Python 版 MOSS。
- **其他已去 Python 模块无前后对比表**：PixAI 反推、漫画化（MangaScreen + MangaLine ONNX + Qwen）、UltraSharp / Remacri 与 GPT-SoVITS 暂无系统性的 Python 对原生实测表。
- **单卡范围限制**：全部数据来自 RTX 4070 Ti SUPER 16 GB，实体 6 GB / 8 GB 显卡及 RTX 30 / 50 系列尚未完成同口径回归。
- **补测前提**：提交 `9dca0ca8f` 已退役 Anima、MOSS、H3 与 VoxCPM2 的 Python 回退路径，如后续需要补齐缺失的 Python 显存或 MOSS 速度基线，需基于退役前提交或隔离扩展环境单独复现。

## 6. 原始实测文档索引

- [Anima 免 Python 画质与速度对齐记录](anima-sdcpp-parity.md)
- [Anima 显卡计算与无损 PNG 实测](anima-ada-performance.md)
- [MOSS 显存调度和实测](moss-memory-performance.md)
- [整片导出、MOSS 间歇出图与页面性能实测](studio-performance.md)
- [独立图像与视频推理接入指南](independent-inference.md)
- [H3 Ref2VA 原生引擎实测](../../tools/h3-native/README.md)
- [VoxCPM2 原生引擎与对照脚本](../../tools/voxcpm-native/README.md)
- [运行时微观优化核验](../../runtime-rs/docs/runtime-performance.md)
