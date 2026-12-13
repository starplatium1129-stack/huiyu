# 绘遇 H3 Ref2VA 原生引擎

这是可单独出片的 Windows 开发版。原生生成只需要本地权重、NVIDIA 驱动、CUDA 的 cuBLAS 和带 NVENC 的 FFmpeg。保留原来的桌面默认路径。实验引擎不会下载、转换或写回模型。

## 用一张 PNG 生成视频

在仓库根目录用 PowerShell 7 运行。构建用 VS 2022 x64、Windows SDK（含 ICU）、CUDA Toolkit 12.8 和 [nlohmann/json](https://github.com/nlohmann/json) 的单头文件。将 `-JsonInclude` 指向含 `json.hpp` 的目录。实测使用 3.11.2，头文件 SHA-256 为 `2dd8db723cff3e44198e14d6038ea6443dc6171a564bb82cd6ee81f0edc316e5`。默认编译 sm_89，其他架构需指定 `-Arch` 并单独验收。

```powershell
./tools/h3-native/build.ps1 -JsonInclude ./runtime/tmp/ada-opt-1212/sd-src/thirdparty
$model = (Resolve-Path ../AI/inference/models/minimax-h3-ref2va).Path
$prompt = '参考图中的棕色头发的小女孩，保持发夹和花朵。白色背景，近景，眨眨眼睛，开心地微笑，头发轻轻飘动。清脆的风铃声。'
./tools/h3-native/render.ps1 -Model $model -Reference ./assets/app-icon.png -Prompt $prompt -Seed 11037 -Output ./runtime/tmp/example.mp4 -MiB 3072
```

上面的目录是本机示例，构建缓存不随 Git 分发。输出必须是新路径。默认画布 832×480，73 帧，24 fps，Turbo 4 步，CFG 1，视频与音频偏移分别为 12 和 3。默认去噪缓冲预算为 11000 MiB。降低预算会减少显卡常驻层并增加传输，选择的权重、分辨率、注意力范围和采样次数保持不变。预算仅控制去噪阶段显式分配的设备缓冲，驱动、库、桌面和独立编解码阶段各自占用内存。

### 接受桌面任务

用 `-Job request.json` 替代 `-Reference` 和 `-Prompt` 可直接读取桌面适配器的生成请求。命令行的模型和输出路径由 `-Model` 和 `-Output` 决定。以下是生成可复现请求的例子。

```powershell
@{
    op = 'generate'
    id = 'ref2va'
    modelDir = $model
    referenceImagePaths = @((Resolve-Path ./assets/app-icon.png).Path)
    outputPath = (Join-Path $PWD 'runtime/tmp/adapter-example.mp4')
    input = @{
        modelId = 'minimax-h3-ref2va'
        nativeModelFormat = 'h3-ref2va-comfy-packed-v1'
        prompt = $prompt
        width = 832
        height = 480
        frames = 73
        fps = 24
        cfg = 1
        steps = 4
        seed = 11037
        h3VideoShift = 12
        h3Decoder = 'lightvae'
        videoAttention = 'sdpa'
    }
} | ConvertTo-Json -Depth 5 | Out-File -NoClobber -Encoding utf8 ./runtime/tmp/request.json
```

当前只接受固定版本的 Ref2VA INT8、专用 Turbo-4、NVFP4 文本编码器、原图像编码器、FP16 LightVAE 和双声道音频权重。对每个文件核对尺寸、完整 SHA-256 和使用的张量形状。只在持有同一只读文件句柄期间复用校验结果。进程结束后重新验证。切换模型包或更新权重需重新核对实现、清单和数值基线。

命令行接受 1–9 个不同的本地静态 PNG，已实测单图与双图。每张最多 16 兆像素、32 MiB，宽高比在 1:4 至 4:1，最长边不超过 `4 × min(输出宽, 输出高, 544)`。带 EXIF、需预先缩略或特殊标记的输入交给原流程。最多 2048 个条件 token、65536 个联合序列位置。已实测 73 和 124 帧。243 帧只完成了调度实现。显存不足时返回错误。不会自动缩短成片或更换解码器。

## 架构和依据

[animede 的 H3 项目](https://github.com/animede/Diffusers_minimax-h3) 公开了 Windows 上从预量化缓存分组加载的经验。[X-MinimaxH3](https://github.com/PullMyBoots/X-MinimaxH3) 介绍了按显存分档、Ref2VA 专用 Turbo 与重叠窗口。这里只参考路线。算子、调度和文件读取由绘遇实现，数值参照来自本机原适配器和实际权重。

| 阶段 | 本机权重 | 原生执行 |
| --- | --- | --- |
| 前处理 | 固定 BPE 词表 | WIC 解码输入快照，Lanczos 缩放，ICU 分词及图像占位符 |
| 条件编码 | Qwen3-VL 约 15.69 GB | 27 层视觉网络和 50 层语言网络，按矩阵解包 NVFP4，注入多层视觉特征 |
| 参考图 | 约 2.81 GB | 从时序卷积读取单帧有效部分，按瓦片编码，保留参考前缀，按任务重建噪声 |
| 联合去噪 | 主模型 20.97 GB，Turbo 1.96 GB | 2 层文本精炼，50 层视频音频联合变换，ConvRot、INT8 GEMM、BF16 LoRA 和双调度 Euler |
| 画面 | LightVAE 约 1.62 GB | FP16 空间分块与时间交叠，保留下一窗口所需的尾帧，VRAM 内核直转 BT.601 NV12 |
| 声音与封装 | 音频解码器约 0.61 GB | 双声道 FP32 解码，32 kHz 内存命名管道；CUDA 显存指针直通 `nvEncodeAPI64.dll` H.264 NVENC（无 NVENC 时经内存管道回退 `h264_nvenc` / CPU `libx264`）与 FFmpeg AAC 192k 同步封装 MP4，不再写入 `frames.rgb` / `audio.pcm` |

显存调度先为激活、两个交替上传槽和显卡余量留空间，再按整层缓存。两块 16 MiB 页锁定缓冲配合独立上传流和 CUDA 事件，防止主机写入覆盖在途数据，或设备写入覆盖尚在使用的层。内存充裕时向 Windows 预读一部分文件映射，其余直接分段读取。注意力用分块矩阵乘和在线 softmax，覆盖完整的有效键范围。代码没有通过跳层或稀疏注意力加速。

### 两种复用方式

- 离线批处理命令为 `huiyu-h3.exe --batch MODEL 11000 capture JOB1 DIR1 JOB2 DIR2`，使用新建的空目录，最多 16 项。`raw` 可省去张量记录。批次内尽量保留显卡常驻层，每项生成 `frames.rgb`、`audio.pcm` 和成功标记 `complete.json`。不包含 MP4 封装。出错即终止，不能将缺少成功标记的目录当成结果。
- 流式 MP4 命令行模式为 `huiyu-h3.exe --render-mp4 MODEL JOB DIR MiB FFMPEG [raw|capture] [auto|cuda|nvenc|cpu]`（`render.ps1` 默认使用，支持 `-Encoder`）。音频先解码常驻内存并通过本地命名管道送入 FFmpeg，LightVAE 窗口解码后直接在 CUDA 显存中转为 NV12 并通过 `nvEncodeAPI64.dll` 硬件编码 H.264，经内存管道由 FFmpeg `-c:v copy` 与 AAC 192k 同步封装为 `+faststart` MP4；无 NVENC 时自动经 NV12 内存管道回退至 CPU `libx264`。全程不在输出目录写入 `frames.rgb` 或 `audio.pcm`。开发诊断亦支持 `--encode MODEL OUTPUT_SAFETENSORS DIR W H FRAMES FFMPEG [auto|cuda|nvenc|cpu]`。
- 桌面后台使用 `huiyu-h3.exe FFMPEG 0 --serve`（预算传 `0` 时按实时空闲显存自动保留 2560 MiB 余量，范围 2048–11264 MiB；可通过 `HUIYU_H3_VIDEO_ENCODER=auto|cuda|nvenc|cpu` 指定编码后端）。按任务 JSONL 发送阶段、四步进度、结果和就绪事件，支持宿主取消、`reclaim`/`unload` 回收与 `OUT_OF_MEMORY` 显存不足上报。保留文件锁和最近一次条件编码，任务间释放大块显存并在可用物理内存低于 3 GiB 时自动清理条件缓存。只有图像尺寸、顺序、预处理后像素和分词条件一致才复用相关编码。缓存不保存生成结果或随机流。宿主继续负责快照、进程树、超时、输出核验和任务发布。

桌面正式集成通过 `runtime-rs/crates/huiyu-inference/src/generation/native/ref2va_native.rs` 和 `scripts/lib/desktop-h3-distribution.ts` 接入：

- 扩展目录中的 `h3-native-runtime.json` 固定每个 CUDA 架构（`sm80`/`sm86`/`sm89`/`sm90`/`sm120`）可执行文件与可选 DLL 的尺寸、SHA-256 及 Brotli 压缩包哈希，支持原子解包安装和上一版本回滚（`active.json` / `previous.json`），进程存活期间持有 `FILE_SHARE_READ` 拒绝改写句柄。
- 支持 1–9 张 PNG 参考图、320–1344 间 32 对齐的横竖方形画布，以及 73、124、243 帧四步 LightVAE 配方；不匹配的配方自动回落原 Python 适配器。设置 `AICS_H3_NATIVE=0` 可立即关闭原生路由。
- 按运行环境隔离预检：当原生可执行文件、FFmpeg 和 Ref2VA Turbo-4 + FP16 LightVAE 权重就绪时，状态检查与规划阶段不再强依赖 Python adapters 环境。
- 调试构建仍兼容 `HUIYU_DEV_REF2VA_SHA256`、`HUIYU_DEV_REF2VA_FFMPEG` 和 `HUIYU_DEV_REF2VA_FFMPEG_SHA256` 本地开发绑定。

## 复现对照实验

`ref2va.py` 和 `compare.py` 只用于开发对照。前者使用原适配器，支持记录去噪器输入和输出，以及将指定阶段替换为原生计算。该回调只能由本地调用者注入。后者逐项检查索引、位置、参考锁定、初始噪声，报告余弦相似度、相对 L2 和最大误差。加 `--exact` 可要求结果逐值相同。安装 OpenCV 的对照环境可加 `--frames`，对两个记录目录旁的同名 MP4 逐帧计算灰度 SSIM。

```powershell
$py = (Resolve-Path ../AI/ComfyUI/venv/Scripts/python.exe).Path
./tools/h3-native/benchmark.ps1 -Python $py -Job ./runtime/tmp/request.json -Directory ./runtime/tmp/compare-h3 -NativeFirst
```

使用新目录。比较时从启动各自进程到写出 MP4 并退出，包括张量记录与封装。顺序可交换。这个测试不会清空操作系统文件缓存，需多轮交替运行再判断稳定速度。

## 实测记录

2026-12-13，Windows，RTX 4070 Ti SUPER 16 GB，系统内存 32 GB，以仓库图标为参考图。取上文标准横屏请求，保留同一中文提示词、采样设置、初始噪声和编码参数。单图先测原生，再测原适配器。双图以相同计时范围复测原生，原适配器基线沿用同机同请求的前一轮。单个样本只能说明这组条件下的表现。

| 执行方式 | 计时范围 | 耗时 |
| --- | --- | --- |
| 现有 Python 适配器 | 外部启动到退出，含 MP4 | 60.52 秒 |
| 独立原生，11000 MiB 预算 | 外部启动到退出，含 MP4 | 50.76 秒 |
| 现有适配器，双图 448×448，124 帧 | 外部启动到退出，含 MP4 | 62.54 秒 |
| 独立原生，双图 448×448，124 帧 | 外部启动到退出，含 MP4 | 48.51 秒 |
| 原生批次，11037 → 11038 → 11037 | 每项读取请求到原始音视频和记录写完，含首项校验，不含封装 | 51.96 / 24.40 / 23.92 秒 |

另一次独立的显存对照用 `nvidia-smi` 每约 200 毫秒采样整卡显存，包含桌面和其他程序。工作集含文件映射，提交量含驱动分配。两组数据都不等于进程独占的物理内存。测量值受文件缓存与 Windows 显存调度影响。两轮运行前整卡占用分别为 2121 和 1744 MiB。采样只列实际观测到的最大值，未覆盖监控进程退出时没有刷出的尾部数据，不能当成显存硬上限。

| 去噪预算 MiB | 实际去噪缓冲 MiB | 整卡采样峰值 MiB | 进程峰值工作集 / 提交 MiB | 主块上传 MiB | 脚本内计时含封装 |
| --- | --- | --- | --- | --- | --- |
| 11000 | 10711 | 13122 | 12554 / 11893 | 57066.5 | 52.57 秒 |
| 3072 | 3010 | 5740 | 14986 / 4135 | 80168.0 | 54.83 秒 |

两种显存预算的输入、预测张量和 MP4 完整哈希均相同。MP4 SHA-256 为 `227b31320fa353e3a8514ac2b419f56069ff0952665712310b3e182c816df1fa`。批次换回原种子后，RGB、PCM 和预测张量也逐字节一致。不能据此推断真实 4 GB 或 6 GB 卡的可用性。

与原流程对照时，序列位置、索引、标签、初始音视频噪声和各自锁定的参考前缀一致。参考潜变量的余弦相似度为 0.99999990，文本为 0.99961951，排除参考前缀后的视频为 0.97582563，音频为 0.98207449。视频和音频相对 L2 分别为 0.2197 和 0.1886。抽帧可见发夹、花饰、闭眼和微笑动作保留，表情细节与背景爱心位置不同。两片都含 73 帧和 32 kHz 立体声，综合响度约为 −20.9 和 −21.8 LUFS。全部 73 帧灰度 SSIM 平均 0.812。该指标对动作位置变化敏感，无法证明主观音质或多题材画质等价。

逐层对照发现两种不同的舍入次序。文本投影应在 FP32 加上偏置后才写成 BF16。视觉分块卷积需要先写成 BF16 再加偏置。固定双图输入，后一项修正让首层逐值一致率从 73.25% 提升到 99.98%，视觉合并输出相对 L2 从 0.05045 降到 0.03065。单图 73 帧灰度 SSIM 从 0.730 提升到 0.812。

双图使用两个尺寸的同一角色图标，先测原适配器，再测原生。这次位置、索引和随机噪声一致，视频、音频预测的余弦相似度分别为 0.929 和 0.983，124 帧灰度 SSIM 平均 0.630。两条视频都出现了同一角色重复入画。这个样本验证了图像顺序和较长时序，没有验证不同角色的身份绑定。

双图诊断中 453 个 token ID 和两张图进入视觉编码器的像素与原流程逐值一致。修正卷积舍入后，条件编码逐行余弦中位数为 0.99972，但从零起算的第 266 行范数为 1524.9 和 9972.6。全局条件余弦从 0.9384 升至 0.9671，双图视频潜变量余弦从 0.931 变为 0.929。原生与原流程还存在显著数值差异。复测时需要跟踪这个位置经过视觉合并和语言层之后的变化，保留完整张量和逐行比较，避免平均数掩盖偏差。

### 2026-12-13 阶段收敛与首载优化复测

- 视觉编码误差与多参考图：多图视觉编码改为全图批处理（与 Qwen3-VL `cu_seqlens` 一致，逐图独立做位置插值、RoPE 与注意力，线性层共享批次且只加载一次视觉权重）。实测表明，视觉编码器与 PyTorch `sdpa_batch` 相对 L2 为 `0.0306`（小于 PyTorch 自身 `sdpa_batch` 对 `sdpa_sep` 的 `0.0351` 及 `sdpa` 对 `eager` 的 `0.0467`，且更接近 FP32 基线 `0.0429` vs `0.0479`）。新增双角色对照（夏目 + 宁宁，832×480，73 帧，双图 701×1024 PNG），参考潜变量余弦 `0.99999977`，条件逐行余弦中位数 `0.999831`，音频预测余弦 `0.9883`，抽帧核验两名角色身份、服饰与时序一致。
- 首载与传输优化：SHA-256 改为双 16 MiB 缓冲读取与 `BCryptHashData` 流水重叠（DiT+Turbo 22.9 GB 校验从 `14.78s` 降至 `10.89s`）；Qwen 语言层改为双槽异步流式上传并预上传 4.22 MiB 归一化与缩放向量（单次条件编码从 `18.83s` 降至 `12.20s`）；紧缩 52 层块对角 QKV LoRA B 零块（省略 546 MiB，并用 `cublasGemmStridedBatchedEx` 分组计算，去噪输出与优化前逐比特一致）；移除 14 GiB 并发 `PrefetchVirtualMemory` 工作集争抢并重叠音频解码器校验。
- 同机标准横屏 832×480、73 帧、11000 MiB 预算首条实测：去噪前准备从 `21.04s` 降至 `17.49s`，常驻层从 21 升至 22，主块上传从 `57066.5 MiB` 降至 `54422.6 MiB`，去噪从 `25.53s` 降至 `22.54s`，音频解码从 `0.54s` 降至 `0.16s`，含封装总耗时从 `52.57s` 降至 `44.47s`（原适配器 `60.52s`），进程峰值工作集从 `12554 MiB` 降至 `2456 MiB`，输出 MP4 SHA-256 与基线逐字节一致（`227b31320fa353e3a8514ac2b419f56069ff0952665712310b3e182c816df1fa`）。双角色 10203 token 序列纯流式去噪耗时 `19.16s`（原适配器 `33.13s`），峰值工作集 `801 MiB`。
- 尚未实测项目：真实 6 GB/8 GB 物理显卡与 16 GB 系统内存整机回归、243 帧长视频端到端画质复核、正式发布包签名与桌面安装器实机升级回滚验收。

### 2026-12-13 CUDA 显存直通 NVENC 视频输出重构复测

- 消除 LightVAE 解码后的 `frames.rgb` 与 `audio.pcm` 磁盘临时文件：新增 `video_encode.cuh`（CUDA `fp16RgbToNv12` 内核 + 动态加载 `nvEncodeAPI64.dll` NVENC 12.0 接口，显存指针直通 H.264 编码）与 `muxer.hpp`（受限句柄继承的 FFmpeg `pipe:0` 视频流 + 重叠 I/O 本地命名管道音频流，以及无 NVENC 时的 `pipe-nvenc` / CPU `libx264` 回退）。
- 同机 RTX 4070 Ti SUPER 实测（单图标准请求，73 帧，24 fps，32 kHz 立体声 AAC 192k，`+faststart`）：
  - `832×480` 73 帧：输出目录磁盘写入从 `84.69 MiB` 降至 `1.04 MiB`（减少 `98.8%`，无 `frames.rgb` / `audio.pcm`）；独立编码开销 `0.1312s`（基线仅 FFmpeg 磁盘封装 `0.5788s`），全流程峰值工作集从 `4851 MiB` 降至 `2396 MiB`；相对未压缩 RGB 基线 `SSIM 0.9818 / PSNR 39.17 dB`（基线 MP4 为 `0.9800 / 38.79 dB`），音频解码 PCM 逐样本一致（最大误差 `0.0`）。
  - `1344×768` 73 帧：输出目录磁盘写入从 `217.78 MiB` 降至 `2.17 MiB`（减少 `99.0%`）；解码加封装耗时从 `9.28s` 降至 `5.82s`（独立测）/ `6.41s`（端到端，其中编码仅 `0.23–0.25s`），端到端总耗时从 `127.92s` 降至 `106.25s`，全流程峰值工作集从 `4271 MiB` 降至 `2415 MiB`；相对未压缩 RGB `SSIM 0.9896 / PSNR 41.65 dB`（基线 MP4 为 `0.9885 / 41.18 dB`），音频逐样本一致。
  - `--serve` 桌面 JSONL 协议实测覆盖默认 `auto`（`cuda-nvenc`）与强制 CPU 回退（`HUIYU_H3_VIDEO_ENCODER=cpu` -> `cpu-libx264`），阶段事件、MP4 元数据与无临时原始文件约束均通过。
