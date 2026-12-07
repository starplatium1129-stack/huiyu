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
- [anima_rcas.rs](../../runtime-rs/src/generation/native/sd_cpp/anima_rcas.rs)：为 `sd.cpp` Anima 单步文生图补齐 FP32 5 点十字 `RCAS 0.75` 后处理并保留 PNG 元数据。
- [sd_cpp.rs](../../runtime-rs/src/generation/native/sd_cpp.rs)：`anima_text_sigmas` 对齐 Python FlowMatch `shift = 3.0` 网格。

### 第 1 层：Rust 侧配置优化（已完成）
1. **拆分预打包量化参数，避免污染 TE 与 VAE**（[sd_cpp.rs](../../runtime-rs/src/generation/native/sd_cpp.rs)）：
   - 当 `anima_prepacked == true`（已加载 `sd-anima-q8-h256-v1.safetensors`）时，仅传递 `--linear-type dit=i8`，**不再传递全局 `--type q8_0`**，让 Qwen3-0.6B 文本编码器与 Qwen VAE 保持原生 BF16。
   - 当未预打包回退到原 BF16 权重但需 W8A8 INT8 时，保留 `--type q8_0 --linear-type dit=i8` 兼容参数。
2. **Anima CUDA 路径关闭 `--sage-attn`，改用 BF16 FlashAttention**：
   - `should_use_sage_attn` 排除 `anima` 与 `moss-image`；既消除 SageAttention 在 W8A8 上的 `~1.1–1.9 dB` 漂移，又在单步速度上与 Python 持平/小幅领先。
3. **Anima TeaCache 步窗对齐**：
   - 配合第 2 层 Anima TeaCache（跳过步执行 `final_layer(x + residual, t)` 跟踪末段 timestep 调制），将默认 `cache_option` 窗口调整为 `start=0.12, end=0.95`（高阈值 `>=0.18` 为 `start=0.10, end=0.95`），既保护前 3–4 步构图不漂移，又保留末步细节收敛。

### 第 2 层：`sdcpp-ada/fusion.patch` C++/CUDA 深度优化（已完成）
改动已合入 [fusion.patch](../../tools/inference/sdcpp-ada/fusion.patch)，并按 `80-real;86-real;89-real;120` 多架构重编 `tools/inference/sdcpp-ada/stable-diffusion.dll` 与 `stable-diffusion.sha256`：
1. **单帧（`T = 1`）Wan / Qwen Image VAE 2D 快速路径 + 融合 `sd.wan_rms_norm.v1` CUDA 核**（`src/model/vae/wan_vae.hpp`、`src/core/cuda/vae_frame_norm.cu`、`src/core/ggml_extensions.{h,cpp}`）：
   - 当 `x->ne[2] == 1 && cache_x == nullptr` 时将 `CausalConv3d` 权重切片到末时间帧核并直接命中 `ggml_ext_conv_3d(..., allow_conv2d=true)` 2D 隐式 GEMM 路径；`Resample` / `AttentionBlock` 在 `T == 1` 时以零拷贝 `reshape_4d` 替代双向 4D `permute + cont`；多帧视频（`T > 1`）路径不受影响。
   - 新增 NCHW `float4` 向量化融合 CUDA 核 `sd.wan_rms_norm.v1`（一次性完成通道 RMSNorm + `gamma` 缩放 + 可选 SiLU），彻底消除每层 `RMS_norm` 的两次全分辨率 4D 显存转置。
   - 实测收益（对比旧 3D VAE，`MAE = 0.01 / PSNR ≈ 70 dB` 数值一致）：
     - `832×1216`：解码 **`0.32–0.36s`**（原 `0.70s`，快 **2.1×**），计算显存 **`1,161 MB`**；
     - `1152×1536`：解码 **`0.54s`**（原 `1.21s`，快 **2.24×**），计算显存 **`2,379 MB`**（原 `3,894 MB`，**省 1.52 GiB / -39%**）。
2. **Anima 专用 TeaCache（`anima-teacache-e7a7382-v1`）+ `LLMAdapter` GPU 缓存 + 角色 LoRA 满速 W8A8**（`anima.hpp`、`predictor.cpp`、`sample-cache.h`、`ggml_graph_cut.h`、`compute_workspace.{h,cpp}`、`runner_cache.{h,cpp}`、`execution_engine.cpp`）：
   - 复用 [teacache_anima.py](../../tools/inference/teacache_anima.py) 同款 4 次多项式系数，在 `step_index ∈ [start_step, end_step)`（强制保护前 3 步构图）内跨正/负 CFG 分支共享 `block0.norm1` probe（每步仅执行 1 次 GPU 探针），并对每条 CFG 分支独立维护 GPU 残差与 `LLMAdapter` 适配上下文缓存（可通过环境变量 `SD_ANIMA_TEACACHE=0` 回退 EasyCache）。
   - 将 `PlanCache::MAX_PLANS` 扩至 `12`、`ComputeWorkspace::measurement_cache_` 扩至 `8` 槽 LRU，并在末段 `RunnerCache::capture` 形状匹配时原地复用 GPU 缓冲区，消除多图交替引起的图切分与工作空间重测抖动。
   - 去除全局 `--type q8_0` 后，预打包 ConvRot H256 INT8 权重上的 GPU `sd.i8_lora_merge.cuda.v1` 可零崩溃应用角色 LoRA（4 个本地 Anima LoRA 全量 `840/840` 通过，与 BF16 LoRA 金标误差 `MAE = 9.48 / PSNR = 21.38 dB`，且 `sd-server` 支持在线热切 LoRA 与移除还原），因此 `should_use_anima_int8` 现已放开角色 LoRA 场景，挂载 LoRA 同样享受 W8A8 + TeaCache 满速。

### 第 3 层：DiT CUTLASS 投影融合 + 零缓冲 SM80+ Tensor Core 2D 卷积（已完成）
改动已合入 [fusion.patch](../../tools/inference/sdcpp-ada/fusion.patch) 与 [ada_h256.cuh](../../tools/inference/sdcpp-ada/ada_h256.cuh)，可通过一键构建校验脚本 [build-all.ps1](../../tools/inference/sdcpp-ada/build-all.ps1) 复现并验证 `stable-diffusion.dll`（`80-real;86-real;89-real;120`）、`sd-server-png.exe` 与 `check.cu`（`6/6` 字节级精确通过）：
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
`runtime-rs/src/generation/native/sd_cpp.rs` 已增长至 ~4,600+ 行，混杂了租约校验、常驻进程、HTTP 轮询/取消、媒体编解码、多模型族 payload 与近千行单测，既不利于多 Agent 并行协作，也阻碍后续替换通信层。顺着现有 `runtime-rs/src/generation/native/sd_cpp/` 子目录结构，将主文件瘦身至 ~600–800 行（仅保留顶层 `run_attempt` 编排），拆分为职责清晰的 5 个子模块：
- `sd_cpp/leases.rs`：文件安全租约、可取消哈希、LoRA staging。
- `sd_cpp/server.rs`：常驻进程生命周期、显存预算、轮询/取消通信边界（为 5.3 替换 FFI Worker 预留唯一切面）。
- `sd_cpp/media.rs`：PNG/JPEG 编解码、缩放裁剪、FFmpeg 视频封装。
- `sd_cpp/payload.rs`（或按家族 `anima.rs` / `video.rs`）：各模型族参数构造与 Hires/Inpaint 流水线。
- `sd_cpp/tests.rs`：独立单元测试模块。

### 5.2 彻底清仓 Python 尾巴（真正 100% Zero-Python 默认包）
当前已确立清晰的双原生引擎边界：**大模型（扩散 / LLM / VAE / ESRGAN）归 `sd.cpp`，小视觉模型（PixAI / MangaLine / CLIPSeg）归 Rust + ONNX Runtime，像素算法（RCAS / 漫画网点 / Inpaint 合成）归 Rust / C++**。
- 完成漫画化去 Python 收尾后，对 `tools/inference/*.py` 做全量引用盘点，清理所有已无调用方的历史脚本、打包条目与 venv 环境提示。
- 对 `ANIMA_UNSUPPORTED` 仅剩的 `regions` / `sketchControl`（及其他零星旧路径）做去留决断：常用项原生化，其余归档或剥离为独立可选扩展，让默认桌面安装包彻底零 Python / 零 PyTorch。

### 5.3 薄 FFI + 共享内存 Worker 替代 `sd-server-png.exe` HTTP 栈
- 保持独立子进程隔离（防止 CUDA OOM / 驱动重置拖垮 Tauri 主窗口），将 `sd-server-png.exe` 替换为极简原生 Worker（Named Pipe + 共享内存直传 RGB/Mask 缓冲 + `libloading` 直调 `stable-diffusion.dll` C API，复用 `ffi_upscale.rs` 已有范式）。
- 预期收益：取消延迟从 ~500ms 降至 ~10ms 级；Inpaint / Hires / RCAS 多段流水线零磁盘中转、零 base64、零重复 PNG 编解码；省去 `png-result.patch` 与 `httplib` 服务端维护。

### 5.4 安装包瘦身（目标 `< 30 MB`）：Fatbin 压缩 + 按卡单架构分发
- CUDA 编译期启用 Fatbin 压缩（`-Xfatbin=-compress-all` / `--compress-mode=size`），直接大幅压减 DLL 体积。
- 主安装包仅携带 Tauri + 前端 + `runtime-rs`；首次启动由 `runtime-rs` 探测本机 GPU Compute Capability（`sm_80` / `sm_86` / `sm_89` / `sm_120` 或 Vulkan），仅按需拉取匹配本机单架构的加速包（~15–20 MB）与最小 CUDA Runtime，消除多架构胖 DLL 中 75% 的冗余字节码。

### 5.5 CUDA 内核插件化与编译提速
- 将 95% 的自研 CUDA 算子（`i8_projection`、`conv2d_f16`、`cute_attention`、`wan_rms_norm` 等）抽离为独立的轻量扩展 DLL（如 `huiyu-cuda-ext.dll`，~3–5 MB），通过 `ggml_ext_register_kernel_ex` 启动注册；仅保留 ~15 KB 的极薄模型层钩子（TeaCache / `anima.hpp` / W8A8 LoRA）在 `fusion.patch` 中，使上游 `sd.cpp` 升级接近零冲突、单算子迭代编译压缩至 ~10–30 秒。
- 后续重建 CUDA 时，在内存充裕环境下使用 `-CudaArchitectures "89-real"` 单架构开发迭代、发版期启用 `nvcc --threads 0` + `--parallel 6~8` + `sccache`，将多架构全量构建压至 ~3–4 分钟。

### 5.6 1 秒级实时交互画布（8-Step 蒸馏 + 原生低延迟管线）
- 基于已注册的 `anima-miaomiao-8step-v1.0-sdcpp`（`cfg: 1`，无双路 CFG 开销，Layer 3 下 `832×1216` 预计 ~1.2–1.6s）与 5.3 的零拷贝管线，探索**实时草图伴画 / 笔刷即时局部重绘**工作流，将底层算力红利转化为交互代差体验。
- 同步预留未来更宽架构新权重（如 `K = 2560`、`MLP = 10240`，CUDA 端 `ada_h256.cuh` 已提前支持）的 `anima_convrot.rs` 宽度白名单与 `MAX_PACKED` 扩展入口。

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
