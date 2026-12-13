# Anima 免 Python (`sd.cpp`) 画质与速度对齐记录

本文档记录 `Anima`（以 `anima-miaomiao-v1.6` / `anima-miaomiao-v1.6-sdcpp` 为基准）在 **Python Diffusers（`compiled-fused-sage + TeaCache 0.10`）** 与 **免 Python `sd.cpp`** 两条链路下的同机消融实测、画质/速度差异根因，以及第 1 层（Rust 启动与推理配置）、第 2 层（`sdcpp-ada` 2D VAE / Anima TeaCache / GPU LoRA）和第 3 层（DiT CUTLASS 投影融合 + 零缓冲 SM80+ Tensor Core 2D 卷积）优化方案。

---

## 1. 问题现象与差异根因

同提示词、同随机种子（`1698394529`）、同采样参数（`1152×1536`，Euler，35 步，CFG 4.5）下，旧版免 Python `sd.cpp` 相比 Python 路径存在明显观感落差（画面发软、高频纹理有涂抹感、饰件高光漂移），且热态耗时也略慢于本机满血 Python 环境。

逐像素复现（双端均验证 `MAE = 0.0`）并排查源码后，定位出 6 个独立因素：

| 因素 | Python 路径（默认） | 旧版 `sd.cpp` 路径 | 对画质 / 速度的实际影响 |
| :--- | :--- | :--- | :--- |
| **RCAS 锐化后处理** | 默认开启 FP32 `RCAS 0.75` | 未启用（`rcasStrength = 0`） | **涂抹感/发软最大头**：未加 RCAS 时即便纯 BF16 金标高频清晰度也仅 `6.53`（加后 `13.97`） |
| **文本编码器 & VAE 精度** | 原生 BF16（VAE 归一化 FP32） | 全局 `--type q8_0` 连带量化 TE 与 VAE | 压低文本表征与最终解码层次，且冷加载多花 `~0.76s`、采样反慢 `~0.5–1.0s` |
| **注意力精度** | SM89 `SageAttention2`（BF16 权重） | 强制 `--sage-attn`（叠在 W8A8 INT8 上） | 在 `sd.cpp` W8A8 上造成约 `1.1–1.9 dB` PSNR 漂移与高光偏移 |
| **FlowMatch 调度网格** | `shift = 3.0` 移位终点网格 | `discrete` 未移位终点网格 | 细微误差（`MAE = 0.99 / PSNR = 35.76 dB`），已对齐 |
| **步间特征缓存** | Anima 专用 4 次多项式 **TeaCache 0.10**（跳 51%–53%） | 通用 **EasyCache 0.10**（跳 37%） | `sd.cpp` 多算 5 个完整 CFG 步（小图 `+1.35s`、大图 `+2.70s`） |
| **单帧 VAE 解码** | 单帧 `T=1` 切片 cuDNN BF16 2D/3D 卷积（`0.16s / 0.27s`） | ggml 3D `wan_vae`（`0.69s / 1.21s`） | 单帧解码慢约 `4.5×`（小图 `+0.5s`、大图 `+0.9s`） |

> [!NOTE]
> 同 Seed 下两条路径的构图不同源于底层随机数流实现不同（PyTorch CPU RNG vs `sd.cpp --rng cpu`），属于跨引擎正常现象，不影响单图清晰度与质感。

---

## 2. 本机同机隔离消融实测（RTX 4070 Ti SUPER 16 GiB，SM 8.9）

测试环境：`anima-miaomiao-v1.6` / `anima-miaomiao-v1.6-sdcpp`，预转换常驻权重 `sd-anima-q8-h256-v1.safetensors`，专用算子库 `sd-cpp-sm89-v1`，Euler + CFG 4.5 + Seed `1698394529`。

### 2.1 大图 `1152×1536`（35 步）

以 `A4`（纯 BF16 权重 + BF16 FlashAttn + 无缓存）作为 `sd.cpp` 内部画质金标：

| 编号与配置 | 采样 | VAE | 热态总耗时 | 跳过率 | vs 纯 BF16 金标 (`MAE / PSNR`) | 结论 |
| :--- | ---: | ---: | ---: | :---: | :---: | :--- |
| **Python 基准**（`compiled-fused-sage` + TeaCache 0.10 + RCAS 0.75） | 9.15s | 0.27s | **9.56s** | **51%** (`36/70`) | — | 纯 BF16 全链路；单步 `0.538s` |
| `A0` 旧默认（`--type q8_0 --linear-type i8 --sage-attn` + EC 0.10，无 RCAS） | 10.51s | 1.21s | 11.72s | 37% (`13/35`) | `11.64 / 20.46 dB` | 发软明显（`Sharp=6.28`） |
| `A3` 去 `--type q8_0`（仅 `--linear-type dit=i8`）+ Sage + EC 0.10 | 9.52s | 1.19s | 10.71s | 37% (`13/35`) | `14.02 / 19.15 dB` | **省 1.0s + 省 0.76s 冷加载**，但 Sage 漂移仍在 |
| **`A3c` 第 1 层目标**（`dit=i8` + BF16 TE/VAE + **BF16 FlashAttn** + EC 0.10 + RCAS 0.75） | 11.89s | 1.21s | **13.10s** | 37% (`13/35`) | **`10.69 / 21.03 dB`** | **单步 `0.540s` 追平 Python**；1:1 细节贴近金标 |
| `A7` 同 `A3c` 换 Spectrum P2（`w8,flex=0,stop=0.80`）+ RCAS 0.75 | 13.94s | 1.21s | 15.15s | 29% (`10/35`) | `10.60 / 21.05 dB` | 细节略更稳，速度慢 `2s` |
| `A3b` 同 `A3c` 无缓存 | 19.12s | 1.19s | 20.31s | 0% | `10.24 / 20.82 dB` | 相对 `A3c` 多花 `7.2s` 收益极小 |
| `A5` 纯 BF16 DiT + BF16 FlashAttn + EC 0.10 | 19.32s | 1.32s | 20.64s | 37% (`13/35`) | `7.50 / 23.36 dB` | 速度比 `A3c` 慢 `7.5s` |
| `A4` 纯 BF16 DiT + BF16 FlashAttn + 无缓存（金标） | 30.01s | 1.51s | 31.52s | 0% | 基准 | 未加 RCAS `Sharp=6.53`，加 RCAS `13.97` |
| `A8` 同 `A4` + Python `normal (shift=3.0)` sigmas | 30.18s | 1.37s | 31.55s | 0% | `0.99 / 35.76 dB` | `discrete` 与 Python sigmas 差异极小 |

### 2.2 默认小图 `832×1216`（30 步，热态复测）

| 编号与配置 | 采样 | VAE | 热态总耗时 | 跳过率 | vs 纯 BF16 金标 (`MAE / PSNR`) | 单步有效耗时 |
| :--- | ---: | ---: | ---: | :---: | :---: | :---: |
| **Python 基准**（`compiled-fused-sage` + TeaCache 0.10 + RCAS 0.75） | 4.04s | 0.16s | **4.32s** | **53%** (`32/60`) | — | `0.289s/步` |
| `S0` 旧默认（`q8_0` + Sage + EC 0.10） | 4.67s | 0.69s | 5.36s | 37% (`11/30`) | `10.18 / 21.39 dB` | `0.246s/步` |
| **`S1` 第 1 层目标**（`dit=i8` + BF16 TE/VAE + **BF16 FlashAttn** + EC 0.10 + RCAS 0.75） | 5.15s | 0.70s | **5.85s** | 37% (`11/30`) | **`8.38 / 22.51 dB`** | **`0.271s/步`（快 6%）** |
| `S2` 同 `S1` 换 Spectrum P2 + RCAS 0.75 | 6.10s | 0.69s | 6.79s | 27% (`8/30`) | `5.91 / 24.78 dB` | `0.277s/步` |
| `S3` 纯 BF16 DiT + BF16 FlashAttn + EC 0.10 | 8.69s | 0.72s | 9.41s | 37% (`11/30`) | `5.94 / 25.01 dB` | `0.457s/步` |
| `S4` 纯 BF16 DiT + BF16 FlashAttn + 无缓存（金标） | 13.74s | 0.70s | 14.44s | 0% | 基准 | `0.458s/步` |

### 2.3 核心洞察

**`sd.cpp` 单步算力并不输 Python**：采用 `dit=i8` + BF16 TE/VAE + BF16 FlashAttn 后，单步有效耗时在小图（`0.271s` vs `0.289s`）上快 **6%**，在大图（`0.540s` vs `0.538s`）上与 Python **完全持平**。总耗时落后完全来自两处软件差异：
1. 缓存跳过率差 15%（EasyCache 37% vs Anima TeaCache 52%）；
2. 单帧 Qwen/Wan 3D VAE 解码慢 4.5×（`0.69s / 1.21s` vs `0.16s / 0.27s`）。

---

## 3. 分层优化方案与状态

### 基础前提（已完成）
- [anima_rcas.rs](../../runtime-rs/crates/huiyu-inference/src/generation/native/sd_cpp/anima_rcas.rs)：为 `sd.cpp` Anima 单步文生图补齐 FP32 5 点十字 `RCAS 0.75` 后处理并保留 PNG 元数据。
- [sd_cpp.rs](../../runtime-rs/crates/huiyu-inference/src/generation/native/sd_cpp.rs)：`anima_text_sigmas` 对齐 Python FlowMatch `shift = 3.0` 网格。

### 第 1 层：Rust 侧配置优化（已完成）
1. **拆分预打包量化参数，避免污染 TE 与 VAE**（[sd_cpp.rs](../../runtime-rs/crates/huiyu-inference/src/generation/native/sd_cpp.rs)）：
   - 当 `anima_prepacked == true`（已加载 `sd-anima-q8-h256-v1.safetensors`）时，仅传递 `--linear-type dit=i8`，**不再传递全局 `--type q8_0`**，让 Qwen3-0.6B 文本编码器与 Qwen VAE 保持原生 BF16。
   - 当未预打包回退到原 BF16 权重但需 W8A8 INT8 时，保留 `--type q8_0 --linear-type dit=i8` 兼容参数。
2. **Anima CUDA 路径关闭 `--sage-attn`，改用 BF16 FlashAttention**：
   - `should_use_sage_attn` 排除 `anima` 与 `moss-image`；既消除 SageAttention 在 W8A8 上的 `~1.1–1.9 dB` 漂移，又在单步速度上与 Python 持平/小幅领先。
3. **Anima TeaCache 步窗对齐**：
   - 配合第 2 层 Anima TeaCache（跳过步执行 `final_layer(x + residual, t)` 跟踪末段 timestep 调制），将默认 `cache_option` 窗口调整为 `start=0.12, end=0.95`（高阈值 `>=0.18` 为 `start=0.10, end=0.95`），既保护前 3–4 步构图不漂移，又保留末步细节收敛。

### 第 2 层：`sdcpp-ada/fusion.patch` C++/CUDA 深度优化（已完成）
改动现分布在 [fusion.patch](../../tools/inference/sdcpp-ada/fusion.patch)、[kernels.patch](../../tools/inference/sdcpp-ada/cuda-ext/kernels.patch)。当时按 `80-real;86-real;89-real;120` 多架构重编 `tools/inference/sdcpp-ada/stable-diffusion.dll` 与 `stable-diffusion.sha256`：
1. **单帧（`T = 1`）Wan / Qwen Image VAE 2D 快速路径 + 融合 `sd.wan_rms_norm.v1` CUDA 核**（`src/model/vae/wan_vae.hpp`、`src/core/cuda/vae_frame_norm.cu`、`src/core/ggml_extensions.{h,cpp}`）：
   - 当 `x->ne[2] == 1 && cache_x == nullptr` 时将 `CausalConv3d` 权重切片到末时间帧核并直接命中 `ggml_ext_conv_3d(..., allow_conv2d=true)` 2D 隐式 GEMM 路径；`Resample` / `AttentionBlock` 在 `T == 1` 时以零拷贝 `reshape_4d` 替代双向 4D `permute + cont`；多帧视频（`T > 1`）路径不受影响。
   - 新增 NCHW `float4` 向量化融合 CUDA 核 `sd.wan_rms_norm.v1`（一次性完成通道 RMSNorm + `gamma` 缩放 + 可选 SiLU），彻底消除每层 `RMS_norm` 的两次全分辨率 4D 显存转置。
   - 实测收益（对比旧 3D VAE，`MAE = 0.01 / PSNR ≈ 70 dB` 数值一致）：
     - `832×1216`：解码 **`0.32–0.36s`**（原 `0.70s`，快 **2.1×**），计算显存 **`1,161 MB`**；
     - `1152×1536`：解码 **`0.54s`**（原 `1.21s`，快 **2.24×**），计算显存 **`2,379 MB`**（原 `3,894 MB`，**省 1.52 GiB / -39%**）。
2. **Anima 专用 TeaCache（`anima-teacache-e7a7382-v1`）+ `LLMAdapter` GPU 缓存 + 角色 LoRA 满速 W8A8**（`anima.hpp`、`predictor.cpp`、`sample-cache.h`、`ggml_graph_cut.h`、`compute_workspace.{h,cpp}`、`runner_cache.{h,cpp}`、`execution_engine.cpp`）：
   - 复用原 Python `teacache_anima.py`（已随 Anima Python 回退退役）同款 4 次多项式系数，在 `step_index ∈ [start_step, end_step)`（强制保护前 3 步构图）内跨正/负 CFG 分支共享 `block0.norm1` probe（每步仅执行 1 次 GPU 探针），并对每条 CFG 分支独立维护 GPU 残差与 `LLMAdapter` 适配上下文缓存（可通过环境变量 `SD_ANIMA_TEACACHE=0` 回退 EasyCache）。
   - 将 `PlanCache::MAX_PLANS` 扩至 `12`、`ComputeWorkspace::measurement_cache_` 扩至 `8` 槽 LRU，并在末段 `RunnerCache::capture` 形状匹配时原地复用 GPU 缓冲区，消除多图交替引起的图切分与工作空间重测抖动。
   - 去除全局 `--type q8_0` 后，预打包 ConvRot H256 INT8 权重上的 GPU `sd.i8_lora_merge.cuda.v1` 可零崩溃应用角色 LoRA（4 个本地 Anima LoRA 全量 `840/840` 通过，与 BF16 LoRA 金标误差 `MAE = 9.48 / PSNR = 21.38 dB`，且 `sd-server` 支持在线热切 LoRA 与移除还原），因此 `should_use_anima_int8` 现已放开角色 LoRA 场景，挂载 LoRA 同样享受 W8A8 + TeaCache 满速。

### 第 3 层：DiT CUTLASS 投影融合 + 零缓冲 SM80+ Tensor Core 2D 卷积（已完成）
改动现分布在 [fusion.patch](../../tools/inference/sdcpp-ada/fusion.patch)、[kernels.patch](../../tools/inference/sdcpp-ada/cuda-ext/kernels.patch) 和 [ada_h256.cuh](../../tools/inference/sdcpp-ada/ada_h256.cuh)，可通过一键构建校验脚本 [build-all.ps1](../../tools/inference/sdcpp-ada/build-all.ps1) 复现并验证 `stable-diffusion.dll`（`80-real;86-real;89-real;120`）、`sd-server-png.exe` 与 `check.cu`（`6/6` 字节级精确通过）：
1. **Anima DiT 注意力投影 CUTLASS Epilogue 融合**（`src/model/diffusion/anima.hpp`、`src/core/cuda/i8_projection.{h,cu}`、`src/core/cuda/cute_attention.cu`）：
   - 在 `AnimaAttention::forward` 中将 `K / V / Q` 三条投影链分组连续排布，避免节点交错打断图融合；将 `ggml_silu(embedded_timestep)` 提到所有 Transformer Block 之前单次计算（每步省去 168 次冗余 SiLU 发射）；Cross-Attention 直接输出 head-major 布局（`skip_reshape = true`）。
   - 为 `sd.i8_projection.cuda.v1` 新增 SM80+ `Tile<128, 128, 64>`（3 stages，Ada SM 8.9 达 2 CTAs/SM）、非交错 **HalfSplit RoPE**（寄存器内零 shuffle 完成 128 维半劈旋转）、**RMS-only（Cross-Attention Q）** 与 **V 投影直出 head-major FP16**，并接入 `sd.i8_rope_cute_attention.cuda.v1` 与新增的 `sd.i8_rms_cute_attention`（将 Self-Attention Q 与 Cross-Attention Q 的 INT8 GEMM + RMSNorm + RoPE/Permute + FP16 转换全链路融进 `cute_attention` 输入缓冲）。
   - 在 `cute_attention.cu` 中将 Ada `QRegs = true` 阈值降至 `nq >= 2048`（覆盖 `832×1216` 的 `3952` token），并扩展 `cute_attention + output_fusion(convrot)` 覆盖 Cross-Attention（`nk >= 256`）。
   - 为 Anima 2.9B（`K = 2560`、`MLP = 10240`）补齐 `ada_h256.cuh` / `convrot.cu` / `int8.cu` / `ggml_extend.cpp` 的寄存器级 H256 融合快路径。
2. **零额外显存缓冲 SM80+ Tensor Core 2D 卷积融合核 `sd.conv2d_f16.cuda.v1`**（`src/core/cuda/conv2d_f16.cu`）：
   - 以 `ggml_ext` 高优先级算子接管 `GGML_OP_CONV_2D`，融合 `Conv2d + Bias (+ ResBlock Residual)`，消除全分辨率偏置与残差加法的 DRAM 往返。
   - 3×3 卷积采用 2-stage `cp.async` + `ldmatrix` + `mma.sync.aligned.m16n8k16.row.col.f32.f16.f16.f32`（`BM=64, BN=128, BK=32`），零整数除法循环、直接从 F32 输入转换加载（无需 342 MB padded-FP16 临时缓冲）并用 `float2` 向量化写回；数值精度与 `ggml-cuda` 原生隐式 GEMM 一致（`MAE = 0.03 / PSNR = 59.2–59.8 dB`）。
   - 单帧热态解码进一步压至 **`832×1216` `0.205s`**（原 3D VAE `0.70s`，快 **3.4×**）、**`1152×1536` `0.370s`**（原 3D VAE `1.21s`，快 **3.3×**），同时计算显存保持 `1,185 MB / 2,399 MB` 且消除底层 `ctx.pool()` 额外填充显存。

### 第 1 + 2 + 3 层同机端到端复测结果（RTX 4070 Ti SUPER 16 GiB，SM 8.9）

以下端到端测试统一使用 `sd-server-png.exe`（C++ 原生 `?result=png&rcas=0.75` 直出 PNG）+ 多架构发布版 `stable-diffusion.dll`，Euler + `shift=3.0` + CFG 4.5 + Seed `1698394529`：

| 分辨率 / 步数 | 调度与配置 | VAE 解码 | 端到端热态耗时 | 跳过率 | 画质对比 (`MAE / PSNR`) |
| :--- | :--- | ---: | ---: | :---: | :---: |
| `832×1216` (30 步) | Python 基准（`compiled-fused-sage + TeaCache 0.10`，不含 PNG 编码） | 0.16s | **4.32s** | 53% (`32/60`) | — |
| `832×1216` (30 步) | 旧 `sd.cpp` 基线（`q8_0 + Sage + EC 0.10 + 3D VAE`，无 RCAS） | 0.69s | 5.36s | 37% (`11/30`) | `10.18 / 21.39 dB` (vs BF16 金标) |
| `832×1216` (30 步) | 第 1+2 层（`TC 0.10 [0.12,0.95]` + `wan_rms_norm` + `sd-server-png`） | 0.32s | 5.78s | 43% (`26/60`) | `9.45 / 21.82 dB` (vs INT8 无缓存) |
| `832×1216` (30 步) | **第 1+2+3 层多架构发布版（`TC 0.10 [0.12,0.95]` + RCAS 0.75 + PNG）** | **0.205s** | **4.65–4.78s** | 43% (`26/60`) | 2 步 vs 无融合 `MAE=1.19 / 44.0 dB`（优于第 2 层） |
| `832×1216` (30 步) | **第 1+2+3 层 + 角色 LoRA（`ayachi_nene_v21_anima:0.85` + RCAS + PNG）** | **0.205s** | **4.99–5.17s** | 43% (`26/60`) | GPU 在线 W8A8 LoRA 合并与热切 |
| `1152×1536` (35 步) | Python 基准（`compiled-fused-sage + TeaCache 0.10`，不含 PNG 编码） | 0.27s | **9.56s** | 51% (`36/70`) | — |
| `1152×1536` (35 步) | 旧 `sd.cpp` 基线（`q8_0 + Sage + EC 0.10 + 3D VAE`，无 RCAS） | 1.21s | 11.72s | 37% (`13/35`) | `11.64 / 20.46 dB` (vs BF16 金标) |
| `1152×1536` (35 步) | 第 1+2 层（`TC 0.10 [0.12,0.95]` + `wan_rms_norm` + `sd-server-png`） | 0.54s | 12.11s | 46% (`32/70`) | `10.39 / 20.30 dB` (vs INT8 无缓存) |
| `1152×1536` (35 步) | **第 1+2+3 层多架构发布版（`TC 0.10 [0.12,0.95]` + RCAS 0.75 + PNG）** | **0.370s** | **9.98–10.32s** | 46% (`32/70`) | 大图首次压进 10s 档，VAE 显存省 `~1.85 GiB` |

> [!NOTE]
> 第 3 层在保留 **BF16 TE/VAE + BF16 FlashAttention + C++ RCAS 0.75 + 单次 PNG 编码** 的前提下，将免 Python `sd.cpp` 的热态端到端耗时进一步砍掉 **`1.0–2.1s`（`-15% ~ -20%`）**：`832×1216` 达 **`4.65–4.78s`**（挂角色 LoRA **`4.99–5.17s`**）、`1152×1536` 达 **`9.98–10.32s`**，已全面反超旧版低画质基线并与满血 Python `torch.compile + SageAttention` 基本持平。

---

## 4. 已知架构边界

- **权重精度权衡**：Python 借 `torch.compile + Triton` 融合实现纯 BF16 权重高速推理；`sd.cpp` 无全图编译器，同等单步速度下 DiT 需保留 W8A8 INT8 H256（若强制切纯 BF16，单步慢约 `1.7×`）。通过第 1 层恢复 BF16 TE/VAE/FlashAttn + RCAS 0.75 后，肉眼观感与纯 BF16 差异已压至极小。
- **角色 LoRA 兼容性**：因已移除全局 `--type q8_0` 污染，预打包 `sd-anima-q8-h256-v1.safetensors` 挂载角色 LoRA 时现已直接走 GPU `sd.i8_lora_merge.cuda.v1` + W8A8 INT8 + TeaCache 满速；仅在未预打包回退且带 LoRA 时保留浮点权重并省略 `--type q8_0`。

---

## 5. 后续架构与工程路线图

在当前「Anima 4.5s 满血原生推理 + PixAI ORT + UltraSharp/Remacri 成片放大 + 漫画化去 Python 化」里程碑完成并 **commit 打基线** 后，后续按投入产出比与风险由低到高建议推进以下工作：

### 5.1 工程整备：拆解 `sd_cpp.rs` 大文件（纯重构，不改行为）
`runtime-rs/crates/huiyu-inference/src/generation/native/sd_cpp.rs` 已增长至 ~4,600+ 行，混杂了租约校验、常驻进程、HTTP 轮询/取消、媒体编解码、多模型族 payload 与近千行单测，既不利于多 Agent 并行协作，也阻碍后续替换通信层。顺着现有 `runtime-rs/crates/huiyu-inference/src/generation/native/sd_cpp/` 子目录结构，将主文件瘦身至 ~600–800 行（仅保留顶层 `run_attempt` 编排），拆分为职责清晰的 5 个子模块：
- `sd_cpp/leases.rs`：文件安全租约、可取消哈希、LoRA staging。
- `sd_cpp/server.rs`：常驻进程生命周期、显存预算、轮询/取消通信边界（为 5.3 替换 FFI Worker 预留唯一切面）。
- `sd_cpp/media.rs`：PNG/JPEG 编解码、缩放裁剪、FFmpeg 视频封装。
- `sd_cpp/payload.rs`（或按家族 `anima.rs` / `video.rs`）：各模型族参数构造与 Hires/Inpaint 流水线。
- `sd_cpp/tests.rs`：独立单元测试模块。

**2026-12-08 进展**　拆分已落地。[sd_cpp.rs](../../runtime-rs/crates/huiyu-inference/src/generation/native/sd_cpp.rs) 已从约 4,669 行瘦身至 **629 行**（仅保留顶层 `run_attempt` 调度与模块导出），原职责分别迁入 `sd_cpp/leases.rs`（501 行）、`sd_cpp/server.rs`（1,248 行）、`sd_cpp/media.rs`（375 行）、`sd_cpp/payload.rs`（876 行）+ `sd_cpp/payload/video.rs`（413 行）以及 `sd_cpp/tests.rs`（709 行），并在此边界上顺利承接了后续新增的 `worker/`（5.3）与 `cuda_ext.rs`（5.5）。

**2026-12-08 已完成**　将约 4,700 行的 `sd_cpp.rs` 拆成上述模块，主文件收敛到 600 多行，负责组织推理流程。图像和视频请求构建分开，常驻进程、轮询与取消统一由 `server.rs` 管理。 [主文件](../../runtime-rs/crates/huiyu-inference/src/generation/native/sd_cpp.rs) · [服务生命周期](../../runtime-rs/crates/huiyu-inference/src/generation/native/sd_cpp/server.rs) · [单测](../../runtime-rs/crates/huiyu-inference/src/generation/native/sd_cpp/tests.rs)

同一台 RTX 4070 Ti SUPER 用相同配置对照拆分前后版本。Remacri 纯放大、UltraSharp 放大后重绘、出图时 Remacri，以及取消后重试的四组结果逐像素一致。采样中途取消的两次测量分别为 560 ms 和 565 ms，任务均结束且未产生成片。这组数据对应拆分当时的 HTTP 路径，后续 Worker 的数据见 5.3。

### 5.2 默认包不携带 Python 运行时或 PyTorch
当前已确立清晰的双原生引擎边界：**大模型（扩散 / LLM / VAE / ESRGAN）归 `sd.cpp`，小视觉模型（PixAI / MangaLine / CLIPSeg）归 Rust + ONNX Runtime，像素算法（RCAS / 漫画网点 / Inpaint 合成）归 Rust / C++**。
- 完成漫画化去 Python 收尾后，对 `tools/inference/*.py` 做全量引用盘点，清理所有已无调用方的历史脚本、打包条目与 venv 环境提示。
- 对 `ANIMA_UNSUPPORTED` 仅剩的 `regions` / `sketchControl`（及其他零星旧路径）做去留决断：常用项原生化，其余归档或剥离为独立可选扩展，让默认桌面安装包无需打包 Python 解释器、PyTorch 或模型。

**2026-12-08 进展**　默认桌面安装包已切换为 **Zero-Python**：[desktop-stage-resources.ts](../../scripts/maintenance/desktop-stage-resources.ts) 已将全部推理、工具与语音 `.py` 移出默认打包清单，并在生成资源索引时通过 `assertNativeDesktopFiles` 强制拦截任何 `.py` 混入，主包仅保留 JSON 契约清单、许可证与 `python-extension.json`。历史 Python 推理与辅助脚本由 [desktop-python-extension.ts](../../scripts/lib/desktop-python-extension.ts) 打包为独立可选扩展，运行时经 [python_extension.rs](../../runtime-rs/crates/huiyu-inference/src/python_extension.rs) 对 `extensions/python-<digest>/` 执行全树 SHA-256 与重解析点校验，未安装扩展时在界面给出清晰安装引导。

**2026-12-08 已完成默认包拆分**　桌面打包将仍有调用方的 Python 脚本移入 `HUIYU-Python-<版本>.zip`。区域提示词 `regions`、LLLite 草图 `sketchControl` 和其他兼容功能按需准备。扩展随桌面版本配套，启动时核对完整文件清单和 SHA-256，控制室会显示扩展缺失、就绪或校验失败。 [Python 扩展安装与功能清单](independent-inference.md)

拆包当时的本地验证中，默认资源含 0 个 Python 文件。1.3.1 扩展包含 126 个文件，其中 104 个是 Python 文件，ZIP 约 1.83 MB。在未安装扩展的隔离环境里，Anima sd.cpp 成功生成 `512×640` PNG。安装对应扩展并重启后，兼容 Worker 路径恢复。额外加入清单外文件时，扩展会被判为无效。

**语音升级修正**　默认包明确随附三个应用自有启动脚本（本机 GPT-SoVITS、VoxCPM2、日语翻译）和对应管理脚本。覆盖升级无需手动补推理扩展；既有解释器、模型与声线仍保存在 AI 工作区，其他 Python 文件依旧不能进入默认包。

### 5.3 薄 FFI + 共享内存 Worker 替代 `sd-server-png.exe` HTTP 栈
- 保持独立子进程隔离（防止 CUDA OOM / 驱动重置拖垮 Tauri 主窗口），将 `sd-server-png.exe` 替换为极简原生 Worker（Named Pipe + 共享内存直传 RGB/Mask 缓冲 + `libloading` 直调 `stable-diffusion.dll` C API，复用 `ffi_upscale.rs` 已有范式）。
- 预期收益：取消延迟从 ~500ms 降至 ~10ms 级；Inpaint / Hires / RCAS 多段流水线零磁盘中转、零 base64、零重复 PNG 编解码；省去 `png-result.patch` 与 `httplib` 服务端维护。

**2026-12-08 进展**　Windows 上固定版本 `6f3aac6` 的 Anima 任务默认启动同一运行时的 `--anima-worker` 子进程。命名管道核对进程 ID 并传控制消息，每次采样单独映射 RGB、灰度遮罩和取消标志。原生路径在内存中完成合成、锐化和两段精修，最终 PNG 保留 `dgl` 配方。预览帧仍在界面边界转为 data URL，ESRGAN 的 CLI 兼容路径仍使用临时文件。其他模型、未支持的运行库及未绑定身份的 LoRA 继续走原有服务。重启前设 `AICS_SDCPP_WORKER=0` 可回退。

取消时子进程每 2 ms 检查一次标志，后端最多等待 350 ms 排空当前回复。只有确认结束后才允许复用，超时回收进程树。检查周期与实际 GPU 停止耗时不同。保留 `png-result.patch` 供兼容路径使用。

同机复测使用 RTX 4070 Ti SUPER、同一份 `desktop-local` 程序，8 步、CFG 1、Euler、normal。先分别加载模型，再依次生成 5 张 `832×1216` 图片（种子 999–1003）。每次从任务提交测到读取并解码结果，包含轮询开销。取消用 40 步任务，在观察到采样进度后发送一次取消。单次数据受机器负载影响。

| 运行方式 | 热态出图中位数 | 取消接口返回 | 任务确认结束 | 取消后下一张 |
| --- | ---: | ---: | ---: | ---: |
| HTTP + 原加速库 | 1,714 ms | 28 ms | 601 ms | 3,616 ms |
| Worker + 原加速库 | 1,354 ms | 17 ms | 103 ms | 1,310 ms |
| Worker + 拆分库 | 1,504 ms | 12 ms | 162 ms | 1,359 ms |

上表每种方式只测了连续 5 张。当时没有保存 Worker 分段日志。单库与拆分库相差的 150 ms 在后续交错测试中没有稳定复现，分段结果见 [5.5](#55-cuda-内核插件化与编译提速)。

在另一轮对照中，旧 HTTP、Worker 和拆分库共用 11 个出图用例，逐张解码 RGB 后 SHA-256 全部一致。覆盖文生图、取消后重试、图生图、手绘遮罩、1.6 模型的缓存路径，以及 Latent、UltraSharp 和 Remacri。只有接口响应接近 10 ms，GPU 完整停止仍在百毫秒量级。

#### 2026-12-08　出图后点击 UltraSharp

在原生 Anima 的「编辑与处理」里，普通点击 UltraSharp 默认使用快速版。按住 **Shift** 点击只对这一次使用原算法。启动前设置 `AICS_SDCPP_ULTRASHARP_DIRECT=0` 可以全局回退。快速版仅用于 Windows 上支持直接卷积的 CUDA 设备（SM 7.5 及以上）和已校验的 4x-UltraSharp 权重。Remacri、生成时的高清修复及 CLI 兼容路径保持原卷积方式。

同一张 8-Step 成片，RTX 4070 Ti SUPER，`832×1216 → 1248×1824`，固定种子 40825，1.5 倍、10 步、CFG 5.5、重绘强度 0.8。每版先出一张图，再对原图连续放大两次。从提交任务计时到读回并解码成片，含轮询和保存，不含上传。每格为单次实测，其他程序同时使用 GPU 时会更慢。

| 版本 | 首次放大总耗时 | 再次放大总耗时 | 其中首次像素放大与缩放 |
| --- | ---: | ---: | ---: |
| 旧版 | 22.96 s | 22.86 s | 12.52 s |
| 仅复用模型 | 22.13 s | 20.88 s | 13.62 s |
| 复用模型、直接卷积和并行缩放 | 12.70 s | 12.41 s | 4.36 s |

单测旧版创建 UltraSharp 模型约 0.18 s，24 块放大计算约 10.7 s。快速版在同一份权重上启用 `conv_direct`，保持 256 px 分块、重绘参数与锐化强度。中间图的数值差异可能改变重绘细节。任务的 `nativeRuntime.upscale.executionRevision` 会记录实际使用的 `sd-cpp-esrgan-direct-v1` 或 `sd-cpp-esrgan-v1`。本例按原算法回退所得 RGB 与旧版逐像素一致。

同一 Anima 已常驻且剩余显存至少 3 GiB 时，像素放大阶段可保留它，重绘前仍核对所有权重、LoRA 及文件锁。余量不足、无法读取显存或启用严格校验时先卸载。保留模型期间若放大在小分块重试后仍然显存不足，会释放 Anima 再试。连续放大按原有 5 分钟空闲期限复用 UltraSharp。切换绘图模型时会在重新估算显存前释放旧的放大权重。

### 5.4 安装包瘦身（目标 `< 30 MB`）：Fatbin 压缩 + 按卡单架构分发
- CUDA 编译期启用 Fatbin 压缩（`-Xfatbin=-compress-all` / `--compress-mode=size`），直接大幅压减 DLL 体积。
- 主安装包仅携带 Tauri + 前端 + `runtime-rs`；首次启动由 `runtime-rs` 探测本机 GPU Compute Capability（`sm_80` / `sm_86` / `sm_89` / `sm_120` 或 Vulkan），仅按需拉取匹配本机单架构的加速包（~15–20 MB）与最小 CUDA Runtime，消除多架构胖 DLL 中 75% 的冗余字节码。

**2026-12-08 进展**　单架构 Fatbin 压缩与按卡分发链路已落地：
- **默认主包剥离胖 DLL**：[desktop-stage-resources.ts](../../scripts/maintenance/desktop-stage-resources.ts) 默认不再内嵌多架构 `stable-diffusion.dll`（仅在显式设置 `AICS_REQUIRE_SDCPP_ADA=1` 时内嵌），改写入轻量的 `sdcpp-accelerators.json` 校验清单。
- **单架构编译与 Brotli-9 打包**：[sdcpp-distribution/build.ps1](../../tools/inference/sdcpp-distribution/build.ps1) 基于 CUDA 12.8 按 `sm80 / sm86 / sm89 / sm120` 分别编译并启用 `--compress-mode=size`；[desktop-sdcpp-distribution.ts](../../scripts/lib/desktop-sdcpp-distribution.ts) 以 Brotli-9 压缩生成 `HUIYU-sdcpp-<arch>-<version>.dll.br` 与双 SHA-256（原 DLL 与压缩包）校验文件并接入发布核验。
- **运行期硬件匹配**：[sd_cpp_distribution.rs](../../runtime-rs/crates/huiyu-inference/src/sd_cpp_distribution.rs) 按本机 GPU Compute Capability（`8.0 / 8.6 / 8.9 / 12.0`）及驱动版本下限（`>= 572.61`）匹配并校验对应单架构加速包。待正式发版时全量构建 4 架构产物并记录最终安装包与各 `.dll.br` 实测体积。

**2026-12-08 已完成分发链路与 SM89 实测**　默认打包已移出多架构 CUDA 加速 DLL，打包资源减少约 89.2 MB（压缩前的 DLL 大小）。升级清理会移除哈希与旧版随包 DLL 一致的文件，保留用户改动过的文件。控制室可按 GPU 架构准备匹配的加速包，下载与解压后分别校验 SHA-256。驱动或架构不满足时仍可用兼容运行库。 [单架构构建脚本](../../tools/inference/sdcpp-distribution/build.ps1) · [运行时选包与校验](../../runtime-rs/crates/huiyu-inference/src/sd_cpp_distribution.rs)

RTX 4070 Ti SUPER 的 SM89 独立 DLL 约 40.5 MB，Brotli 分发文件约 13.8 MB。隔离环境用已缓存的压缩包验证了解包、校验和加载流程。兼容运行库与 SM89 加速库均成功生成 `512×640` Anima 图片。SM80、SM86 和 SM120 已接入同一分发流程，各卡实测和正式发布仍待完成。

**安装包 `<30 MB` 目标仍待完成。** 当前桌面宿主与 Rust 网关两个可执行文件分别用 LZMA 压缩后合计约 40.9 MB，尚未计入其他资源。新装 CUDA 环境仍需准备基础运行库。

**下一轮主包瘦身**　以本地 1.3.1 全量安装包约 229.7 MB 为历史参照。以下初盘来自移出胖 DLL 后的 slim 资源暂存目录，LZMA 数字为各组单独压缩的结果。正式净减量以同一版本、同一 NSIS 压缩配置下逐项打包的差值为准。

1. **Live2D 角色包按需下载，剩余 PNG 贴图转 WebP。** 当前内置角色包共 40.7 MB，单独压缩约 29.7 MB。14 张贴图已是 WebP，宁宁剩余的 `8192×8192` PNG 从 15.48 MB 转成无损 WebP 后为 9.54 MB，解码后 Alpha 和非全透明像素的 RGB 一致。在下载角色包内继续转换可减少下载量，安装包收益只计算一次。验收覆盖原生窗口和 Web 预览的透明混合、语音、断网后的已下载角色与旧模型导入。原估 80–95 MB 超出当前这批资源的体积。 [桌面资源打包规则](../../scripts/maintenance/desktop-resource-profile.ts)
2. **QQ 扩展按需下载。** 将 `qq-sdk/node.exe`、Worker 和 SDK 作为一个版本化扩展，在启用 QQ 时下载并校验。当前仅 `node.exe` 就有 92.5 MB，单独压缩约 23.2 MB。原估 28–32 MB 留待打包 A/B 验证。验收覆盖旧版 QQ 配置迁移、扩展缺失时的安装入口和启用后收发消息。 [桌面打包入口](../../scripts/maintenance/desktop-stage-resources.ts) · [QQ Worker 启动入口](../../runtime-rs/crates/huiyu-channels/src/qq/gateway.rs)
3. **对比 Rust 发布配置，核查 `libvips-42.dll`。** 桌面宿主和网关目前均为 Thin LTO、16 个 codegen units、只剥离调试信息。先实测 `lto = "fat"`、`codegen-units = 1` 和 `strip = "symbols"` 对体积、构建耗时及崩溃诊断的影响。图库后台任务和 Live2D 渲染子进程仍依赖 `catch_unwind`，`panic = "abort"` 需等故障处理方案确认。DLL 现用于图库缩略图和 Live2D 贴图处理，当前继续随包，替代路径验收后再评估移除。DLL 单独压缩约 6.2 MB，原估合计 25–35 MB 尚待实测。 [网关发布配置](../../runtime-rs/Cargo.toml) · [桌面发布配置](../../desktop-tauri/src-tauri/Cargo.toml) · [图库缩略图](../../runtime-rs/crates/huiyu-storage/src/storage/thumbnail.rs) · [Live2D 贴图](../../runtime-rs/crates/huiyu-resources/src/live2d/textures.rs)
4. **桌面 `dist/` 每个静态资源只打单份。** 遇到同名 Brotli 副本时，打包已跳过 `.gz`。当前仍随包的 525 个 `.br` 副本合计 2.63 MB，对应的原文件合计 9.66 MB。优先验证桌面包只保留原文件，确保 WebView2 离线启动、懒加载和本地静态文件访问正常。原估 10–15 MB 待正式安装包复测。 [桌面暂存去重规则](../../scripts/maintenance/desktop-stage-resources.ts)

**2026-12-08 全量安装包对照实验**　冻结同一份全量打包资源及桌面宿主，基线已移出多架构 CUDA DLL。用发布配置的 NSIS 3.13、SOLID zlib 与同一份安装脚本逐项重打，未套发行版签名与外层安装器。隔离基线为 **252.48 MB**，与上面的历史发行包采用独立基线。

| 打包对照 | 安装内容的变化 | NSIS 包差值 |
| --- | --- | ---: |
| Live2D 按需 | 移出 117 个内置角色文件 | −30.37 MB |
| QQ 扩展按需 | 移出 82 个文件，包含 Node、Worker 与 SDK | −34.69 MB |
| `dist/` 单份 | 移出 525 个有同名原文件的压缩副本 | −3.42 MB |
| 移出 `libvips-42.dll` | 仅测安装包体积，Live2D 贴图接口随即返回 HTTP 422 | −7.95 MB |
| 保留 Live2D，仅转换宁宁贴图 | 完整保留 RGBA 的无损 WebP | −4.71 MB |
| Live2D、QQ、`dist/` 合并 | 保留 `libvips`，安装包从 252.48 MB 降至 183.98 MB | **−68.50 MB** |
| Rust 发布配置试验 | 同源重编的独立基线为 256.64 MB，改用 Fat LTO、单 codegen unit 并去符号后为 250.09 MB | −6.55 MB |
| 三项资源调整再加 Rust 发布配置 | 同源基线 256.64 MB，合并试验包 181.60 MB，保留 `libvips` | **−75.04 MB** |

宁宁的 PNG 用保留全透明像素 RGB 的 WebP 设置试转，从 15.48 MB 降为 10.61 MB。原始尺寸下全量 RGBA 字节一致。隔离网关能读取换了贴图引用的角色清单并生成 `2048×2048` 贴图。静态文件仅留原件时，首页返回 HTTP 200，抽检的 JS 内容 SHA-256 与基线一致。Win32 最小程序也验证了 `panic = "abort"` 会让现有 `catch_unwind` 无法恢复，因此发布配置对照保留 unwind。

Rust 两个 EXE 合计从 138.09 MB 降至 113.56 MB。试验中的宿主编译约 5.2→10.0 分钟，网关约 10.1→15.4 分钟。瘦身版网关启动及紧凑档贴图、首页和静态资源抽检均通过。标准档贴图派生在 PNG 基线和 WebP 试验组均触发当前 libvips 的处理时限，返回 HTTP 422。试验包用于测量分发体积，角色与 QQ 扩展的正式下载、旧版迁移和桌面安装仍待产品验收。

### 5.5 CUDA 内核插件化与编译提速
- 将 95% 的自研 CUDA 算子（`i8_projection`、`conv2d_f16`、`cute_attention`、`wan_rms_norm` 等）抽离为独立的轻量扩展 DLL（如 `huiyu-cuda-ext.dll`，~3–5 MB），通过 `ggml_ext_register_kernel_ex` 启动注册；仅保留 ~15 KB 的极薄模型层钩子（TeaCache / `anima.hpp` / W8A8 LoRA）在 `fusion.patch` 中，使上游 `sd.cpp` 升级接近零冲突、单算子迭代编译压缩至 ~10–30 秒。
- 后续重建 CUDA 时，在内存充裕环境下使用 `-CudaArchitectures "89-real"` 单架构开发迭代、发版期启用 `nvcc --threads 0` + `--parallel 6~8` + `sccache`，将多架构全量构建压至 ~3–4 分钟。

**2026-12-08 进展**　[扩展源码](../../tools/inference/sdcpp-ada/cuda-ext) 将 SD CUDA 算子和 CUTLASS 投影编入独立 DLL。主库启动时通过 `huiyu_register_cuda_v1` 校验 ABI，向扩展提供同一套 GGML 算子描述。主库和扩展按架构、双 SHA-256 配对，进程启动时加载，不支持热替换。普通发行构建仍可生成单 DLL。

在 RTX 4070 Ti SUPER 上构建 `89-real`，扩展 10.58 MiB，主库 36.93 MiB。修改 `conv2d_f16.cu` 后，Ninja 编译并链接扩展耗时 2.18 秒，主库哈希不变。这段时间不含配置和单测，重型模板的编译时间另计。`check.cu` 通过 10 组逐字节对照，包括 2560 的 ConvRot、两种 LayerNorm 和 10240 的 GELU。宽版 LayerNorm 按原始 1024 个逻辑线程的顺序累加，修复相邻四元素分组引起的舍入偏差。主库模型和计算图补丁仍有约 101 KiB。扩展体积与补丁大小均超过目标，多架构全量构建尚未计时。

复用[上游准备步骤](independent-inference.md)中的 `$src`、`$tool`、`$work`，拆分版使用独立构建目录。已有旧版融合补丁的源码也可复用。

```powershell
$split = @{ SdRoot = $src; BuildDir = "$work/build-ext"; Archs = "89-real"; Jobs = 3 }
& "$tool/build-all.ps1" @split -ApplyPatches -CudaExtension -RunCheck
& "$tool/build-all.ps1" @split -KernelsOnly -RunCheck:$false
& "$tool/build-all.ps1" -CudaExtension -BuildDir $split.BuildDir -VerifyChecksums
```

本地重建可能产生不同哈希。确认候选库后用 `@split -CudaExtension -RunCheck -UpdateOutputs` 更新 `cuda-ext/pins.json` 并重编 Rust。用 `stage.ps1 -CudaExtension -ModelsRoot <模型目录> -RuntimeRoot <测试运行目录> -Library <build-ext/bin/stable-diffusion.dll>` 安装到独立缓存。可以通过任务记录中的 `cudaKernels=ada-h256-ext-v1` 确认命中。设置 `AICS_SDCPP_CUDA_EXT=0` 并重启即可跳过。多架构可另选 `-NvccThreads 0 -Jobs 6 -UseSccache`，先确认内存和工具可用。

#### 150 ms 差值复测

在同一台 RTX 4070 Ti SUPER 上用 Anima 8-Step、`832×1216`、CFG 1、Euler、normal、相同预打包权重和提示词。A 为原单库 `0d094fc6`，B 为当时的扩展 `7fc455f1`，C 为当前扩展 `639d1df2`，两个扩展共用主库 `de151a0c`。标识均为 SHA-256 前八位。

**分段计时**　同一份 `sd-server -v` 按 `ABCCBA`、`CBAABC` 交错启动。每次先用种子 40825 预热，再测 999–1003，每版共 20 张，保留慢帧。采样与 VAE 取各自日志耗时的中位数，每步耗时为采样总耗时除以 8，速度取进度条 160 个 `it/s` 读数的中位数。

| 版本 | 8 步采样 | 每步 | 进度条 it/s | VAE 解码 |
| --- | ---: | ---: | ---: | ---: |
| A 单库 | 962.0 ms | 120.3 ms | 8.53 | 200.4 ms |
| B 当时的拆分库 | 955.4 ms | 119.4 ms | 8.53 | 197.8 ms |
| C 当前拆分库 | 951.9 ms | 119.0 ms | 8.59 | 197.2 ms |

同一份 B 在第一轮两次启动的请求耗时中位数相差 149 ms。以种子 1002 为例，从提交到服务端报告完成多用约 148 ms，采样多用约 26 ms，VAE 多用约 12 ms，另外约 110 ms 在这两段之外。该例只说明这次 HTTP 慢帧的构成，无法倒推 5.3 那五张 Worker 图的耗时分布。

**Worker 端到端**　未加计时回调的 `desktop-local` 程序按 `ACCACAAC` 交错运行，从任务提交测到读取、解码并保存 PNG。每版 20 张热图，A 中位数 1,276.5 ms，C 为 1,258.0 ms。逐组配对同种子，C 相对 A 的差值中位数为 −14.5 ms。每个种子的 RGB 哈希与 5.3 两种 Worker 的历史记录一致。这组波动不足以认定拆库带来加速。

**并发编译时的 Worker**　另在隔离副本中用 `sd_set_log_callback` 记录阶段日志，给 `sd_generate_image` 单独计时，并每 200 ms 记录整机 CPU 占用。两轮都保留慢帧，90 张热图的 RGB 哈希均与上面对应的种子一致。

| 诊断批次 | 每版热图 | A 单库中位数 | B 旧拆分中位数 | C 当前拆分中位数 | 三版各自的平均 CPU 占用（A / B / C） |
| --- | ---: | ---: | ---: | ---: | ---: |
| `ABCCBACBAABC` | 20 | 1,634 ms | 1,590.5 ms | 1,745 ms | 98.6% / 98.9% / 99.3% |
| `BCAACB` | 10 | 1,522 ms | 1,470.5 ms | 1,427 ms | 91.5% / 81.6% / 80.5% |

为让分段差值能相加，下面用**均值**。第一批 C 相对 A 平均多用约 92 ms，采样多用 73 ms（约 9 ms/步），VAE 多用约 2 ms，生成函数外多用约 17 ms。第二批差值方向反转，单库测试时 CPU 占用也更高。同一份 B 在两批间平均相差约 182 ms，其中采样约 108 ms、VAE 约 28 ms、其余约 46 ms。机器负载是可见的干扰因素。原始五张没有同步负载记录，不能确定当时的具体原因。

**编译对照**　用同源 `89-real`、CUDA 12.8 Release 构建配置核对 Ninja 命令。两边全部 22 个 CUDA 编译单元的 `FLAGS` 一致，均有 `--use_fast_math`。两边主机编译参数均为 `-Xcompiler="-O2 -Ob2"`，显式 `-O3` 仅用于 [check.cu 的构建](../../tools/inference/sdcpp-ada/build-all.ps1)。`SD_USE_CUDA` 均定义在主库的 `ggml_extend_backend.cpp`。五个直接挂到不同目标的 CUDA 文件仅有导出和非计算依赖宏的差别，CUTLASS 与 CuTe 开关一致。对实际 DLL 的 SM89 设备代码逐段比较，A 和 B 的 307 段非空 `.text.*` 按长度和 SHA-256 含重复项全部匹配，C 有两段 ConvRot LayerNorm 代码不同。

**注册与执行**　[扩展入口](../../tools/inference/sdcpp-ada/cuda-ext/plugin.cpp) 校验 ABI 后调用原有的 `sd_cuda::register_extensions`。另用同源的 GGML 跟踪版（与运行库一致的 `GGML_MAX_NAME=160`）运行一次预热和一张热图，跟踪数据不参与计时。三版的 39 项 CUDA 注册名称、顺序、优先级、标志和操作类型一致，实际选中 14 种，执行回调顺序也一致。单张热图均调用 `i8_rope_cute_attention` 440 次、`i8_projection` 456 次、`i8_gated_residual` 672 次、`conv2d_f16` 37 次和 `wan_rms_norm` 30 次。这些是 GGML 扩展回调次数。

### 5.6 1 秒级实时交互画布（8-Step 蒸馏 + 原生低延迟管线）
- 基于已注册的 `anima-miaomiao-8step-v1.0-sdcpp`（`cfg: 1`，无双路 CFG 开销，Layer 3 下 `832×1216` 预计 ~1.2–1.6s）与 5.3 的零拷贝管线，探索**实时草图伴画 / 笔刷即时局部重绘**工作流，将底层算力红利转化为交互代差体验。
- 同步预留未来更宽架构新权重（如 `K = 2560`、`MLP = 10240`，CUDA 端 `ada_h256.cuh` 已提前支持）的 `anima_convrot.rs` 宽度白名单与 `MAX_PACKED` 扩展入口。

**2026-12-08 进展**　安装 8 步模型后，在本地 Anima 局部重绘的手绘模式打开「松笔试画」。停笔 180 ms 后只提交最新一笔，继续画、撤销、切图或关闭都会使旧结果失效。局部重绘使用原图和遮罩，草图引导把笔迹叠到底图后做图生图。试画固定 8 步、CFG 1，不带角色 LoRA。可对比原图或将预览用作底图，正式生成仍使用原配方。

RTX 4070 Ti SUPER 实测画布接口（拆分库，832×1216，重绘强度 0.65）从提交到解码，首次加载 16.19 秒，复用底图两次为 1.585、1.587 秒，取消后重试为 1.582 秒，图生图为 1.482 秒。这里不含上传、停笔等待和浏览器绘制。相同种子的三次重绘和首次结果逐像素一致。

**首次加载与切换复测（2026-12-08）**　ConvRot 按原模型 SHA-256 分开缓存，兼容旧版已校验的单份缓存。1.6 和 8-Step 各约 2.25 GB。首次转换仍需时间。两份都就绪后，同卡 832×1216、8 步、CFG 1、同种子文生图从 1.6 切至 8-Step 再切回，用时从 14.70 / 14.19 秒降至 3.32 / 3.22 秒。两份缓存的文件标识和修改时间保持不变，重启后也可复用，两个模型各自的解码 RGB 哈希与改动前一致。

打开「松笔试画」即尝试预热 8-Step。实测从空闲的 1.6 切换并完成预热用时 2.13 秒，随后第一张手绘局部重绘从提交到解码用时 1.23 秒，再画一张为 1.29 秒。预热途中提交同模型任务会等候并复用这次加载。正式任务在运行或排队时不抢占显卡。

**画室跨模型切换复测**　选择新模型并停留 450 毫秒后尝试后台加载。以下用同一台 4070 Ti SUPER、832×1216、Euler、8 步、CFG 1、相同种子、无 LoRA 对比。Anima 使用常驻模式，MOSS 使用分阶段模式。磁盘缓存已经就绪。两列首张时间均从提交开始计时，到解码完成为止。后台预热单独计时。若切换后立即提交，仍需等待加载。各行是一轮配对实测，未使用模型的默认画质配方。

| 切换方向 | 直接提交首张 | 后台预热 | 预热后提交首张 |
| --- | ---: | ---: | ---: |
| Anima 1.6 → Base 1.0 | 4.56 秒 | 2.83 秒 | 1.35 秒 |
| Base → 2.9B Beta | 5.01 秒 | 2.34 秒 | 1.77 秒 |
| Beta → 3D | 4.73 秒 | 3.29 秒 | 1.82 秒 |
| 3D → PVC | 4.61 秒 | 3.30 秒 | 1.83 秒 |
| PVC → 8-Step | 3.52 秒 | 2.29 秒 | 1.37 秒 |
| 8-Step → MOSS Base 1.1 | 9.81 秒 | 7.65 秒 | 3.26 秒 |
| MOSS Base → RealSkin | 9.33 秒 | 7.05 秒 | 3.26 秒 |
| RealSkin → MOSS Base | 8.17 秒 | 5.65 秒 | 3.21 秒 |
| MOSS Base → Anima 1.6 | 5.01 秒 | 4.39 秒 | 1.49 秒 |

重启后的直接切换与预热切换共 23 张，按模型逐张对照首次运行的解码 RGB 哈希，全部一致。6 份 Anima 缓存的文件标识、大小和修改时间均保持不变。MOSS 已带 INT8 权重，两款模型都未创建 Anima 转换文件。

ConvRot 已预留 2560 和 10240 宽度。旧宽度仍限制在 3 GiB，新宽度上限 5 GiB。打包前按计划输出大小检查剩余空间，保留 4 GiB 余量。合成权重头和 CUDA 算子已有测试，尚无新宽度的完整模型实测。

### 5.7 前端体感、状态机正确性与实证迭代（Be Empirical）
后端已建立 `wall / vae_ms / MAE / PSNR / VRAM` 的实证闭环；后续前端打磨同样坚持 **Be empirical（数据与契约驱动，不凭主观感觉调参）**，围绕 4 组原则展开：
1. **动作手感（Feel / Juice）**：
   - **Coyote time（宽容窗口）**：悬浮工具条/参数浮层移出保留 150–250ms 宽容延迟；误点清空/停止/切模型提供短撤回或防误触保护。
   - **Hitstop & Impact frame（顿帧与冲击帧）**：在点击生成、成片由预览落地为高清 PNG、或 UltraSharp 放大替换原图的一瞬，用 1–2 帧（16–32ms）的克制定格与清晰度/高光落点替代拖沓长淡入，强化出图反馈而不拖慢真实耗时。
2. **感知延迟与信息架构（UX）**：
   - **Perceived latency（感知延迟）**：关注首次响应（`< 16ms`）与单调连续的步数/预览推进，杜绝 0% 干等后跳变。
   - **Optimistic UI（乐观更新）**：停止、收藏、删图、切预设与入队当帧响应，后端失败再无痛回滚。
   - **Progressive disclosure（渐进披露）**：主画布保留高频创作控件，TeaCache/显存策略/校验细节收入次级抽屉。
   - **Information scent（信息气味）**：操作按钮提前透出明确后果（如 UltraSharp 4× 重绘精修 vs Remacri 纯像素放大），缺权重时直接提供可点击的一键准备线索而非点击后弹窗报错。
   - **Graceful degradation（优雅降级）**：缺模型、回退 Disk offload 或无预览帧时仅精准降级对应能力，不锁死主工作区。
3. **状态机正确性（Formal Invariants）**：
   - **Liveness（活性）**：任何生成/放大/取消/下载任务必须在有限时间内收敛到终态，不永久卡死在 `generating` / `cancelling`。
   - **Deadlock freedom（无死锁）**：取消超时、队列互斥与前端回调不得形成环路导致主操作按钮永久置灰。
   - **Linearizability（可线性化）**：快速连点或并发轮询乱序回包时，以单调 `epoch / requestSeq` 拦截旧响应，杜绝旧状态覆盖新状态。
   - **Vacuously true（防空洞为真）**：禁止用空集合 `[].every(...)` 或未初始化态的空错误列表直接判定“就绪/通过”。
4. **实证验收手段（Be Empirical）**：
   - 为关键交互采集实测耗时（点击 → 首帧 `< 16ms`、停止 → 恢复可编辑 `< 100ms`、预览解码无 `Long Task > 50ms`）；
   - 在 `scripts/contracts/` 补齐乱序回包、连续取消重启、空列表未初始化态的自动化竞态测试，用硬契约验证上述不变量。

#### 2026-12-08 已落地

- **生成与成片**。画室生成按钮即时反馈，200 ms 内的重复点击有防误停保护。点击生成和新成片落地使用 32 ms 短反馈。Anima 和原生绘图共用采样预览与进度展示。进度保留已确认的值，画布只解码最新待显示的预览帧，高清图解码完成后接替预览。没有预览帧时仍显示当前阶段。 [生成按钮](../../src/components/director/GenerationActionBar.vue) · [画布](../../src/components/director/DirectorStagePanel.vue)
- **停止与恢复**。点击停止后先恢复画幅编辑，新任务仍受原请求状态约束。丢失停止回执或确认超时后，可以用原请求重新查询，过期回复无法覆盖新的界面状态。批量停止会立即显示请求状态，失败后可重试。资源准备轮询会校验操作身份，空资源清单不会被判为就绪。 [单图任务](../../src/composables/generation/useAnimaTask.ts) · [批量任务](../../src/composables/generation/useBatchDraw.ts) · [资源准备轮询](../../src/api/localSetupOperation.ts)
- **防误触与布局**。作品卡片工具条移出后保留 200 ms，单张作品移入回收站时先隐藏图片，失败后恢复。清除未入册成片和清空等待队列都需确认。Anima 缓存开关和阈值收入折叠区，画室可直达所选模型或放大权重的准备入口。 [作品卡片](../../src/components/gallery/GalleryArtworkCard.vue) · [Anima 参数](../../src/components/AnimaQuickPanel.vue) · [原生绘图参数](../../src/components/director/NativeDrawingControls.vue)

本机用 Anima sd.cpp 跑了 18 步，采集到 8 张 JPEG 预览和一张 `832×1216` PNG。Chrome 使用真实画室组件、这组图片和受控任务状态，深浅主题各测 20 次。

| 指标 | 深色 | 浅色 |
| --- | ---: | ---: |
| 点击生成到浏览器首次绘制（P95） | 4.2 ms | 3.5 ms |
| 点击停止到画幅可编辑（P95） | 1.9 ms | 1.7 ms |
| 预览换高清图时的空白帧 | 0 | 0 |
| 解码区间超过 50 ms 的主线程任务 | 0 | 0 |

个别停止后的下一帧回调约为 163 ms。以上是界面和解码测量，GPU 停止耗时另计。[绘图停止契约](../../scripts/contracts/drawing-stop.test.ts)

#### 2026-12-09 反馈链路修正

- **画布预览**：当前任务的预览解码完成即可显示，不会因为还有新帧待解码而一直空着。待解码队列仍只保留一张最新帧；停止、换任务和高清成片接替时仍丢弃过期帧。这不改变引擎采样步数、取帧频率或成片。 Anima 成片由画布解码，不在任务交付前重复等待；已显示的预览保留到成片就绪。
- **进度与恢复**：过期阶段的百分比不再抬高当前进度，也不会提前触发更密集的状态轮询。桌面端流式连接连续 35 秒没有收到原任务有效快照时，改用原任务编号轮询；单独的心跳不会掩盖停滞，不会重新提交生成。

云端 Chrome 用真实画室组件回放 JPEG：突发场景每 24 ms 推送一张、给离屏解码人为增加 70 ms 等待，前后各 12 次。首张可见预览中位数从 653 ms 降至约 85 ms，推送期间可见帧从 0 张增至 7 张，每次离屏解码次数均为 9。常规间隔回放（每 100 ms 一张）两版都显示 6/6 张。前后均验证过成片接替和取消后旧帧不再出现。另用本地 HTTP 回放只发心跳的连接，旧版在 41 秒观察截止时未查到结果，新版约 35 秒读回同一任务；正常快照流仍不发轮询。以上不是 Windows WebView 或 GPU 生图耗时。

- **MOSS／Qwen 切页恢复**：主导航「绘制」返回本窗口最近使用的绘图引擎，不重放原有任务、模型准备或编辑深链接。成片读取和生成结束分开显示；离开时保留原任务回执，草稿还未写完也能重新查同一任务。成片加载失败可选择「重新读取成片」，不会重新生成；已有成片在新图读完前保持可见。用 Chrome 核对实际导航、画布和操作按钮，并用受控任务回执重放切页中断，确认读回同一任务的 PNG 而未提交新任务。

- **模型与高级设置**：绘图运行核心放在高级调整中，只会切换至已确认可用的同款底模，不以别的底模补位。未安装可直达同款准备入口，检查中不显示缺模型。视频高级设置折叠时显示已选 H3 步数与解码器；自动模式由运行时决定，不预报固定的步数或解码器。浏览器回放核对了模型就绪前后、同款未就绪和已就绪的状态；五种 H3 配方对照的提交参数未发生变化。

- **保留手选底模**：切角色、从角色入口进入画室或点生成，都不会自动采用推荐底模。兼容时更新对应角色 LoRA；不兼容时保留底模和采样参数，说明原因，并可在推荐卡中主动采用配方。受控目录回放核对了宁宁到夏目的 LoRA 更新，以及切到祀后不兼容底模、CFG 和步数在状态刷新后仍保留；明确选择兼容底模后才换模型并加载对应 LoRA。

#### 待验收与收尾

- **已补齐（2026-12-08）**：
  - 批量任务在持续断线（连续 3 次观察失败）后进入“待核对”，保留原批次身份，恢复连接后继续查询不重复建单（[批量断线契约](../../scripts/contracts/batch-disconnect.test.ts)）。
  - 补齐切模型与恢复默认参数在忙态下的状态机防误触守卫、快速切预设/切模型期间的异步状态回包线性化，以及队列持久化/删除失败回滚与 Live2D 按需扩展解析。
  - 补齐 Live2D 内置角色包按需扩展的前端缺失/异常提示与一键下载入口（[Live2D 扩展提示](../../src/components/Live2DExtensionNotice.vue)），并修正 `AnimaQuickPanel` 中 Anima `sd.cpp` 缓存名称为 `TeaCache`。
- **仍待人工桌面实测**：
  - 在桌面 WebView2 下复测 MOSS、Qwen、UltraSharp 换图和显存不足回退，并验证资源下载中途断线后的恢复。
