# Anima 显卡计算与无损 PNG 实测

2026-12-12，Windows，RTX 4070 Ti SUPER，CUDA 12.8，SM 8.9。对比项目自带且通过校验的单 DLL 加速版和本地分离版。使用同一个 `sd-server-png.exe`、模型权重、文本编码器、VAE 和种子。没有减步、降低分辨率、改变采样器、改用更低精度或跳过采样。

## 用户等多久

从提交给已经就绪的本地推理服务开始计时，直到完整收到 PNG。包含排队、计算、编码、本机传输和约 15 ms 间隔的轮询，不包含启动应用、前端显示和作品入库。每轮单独启动服务，第一张单列，其余统计中位数。首次出图不等于操作系统缓存为空。

| 画幅 | 每版首图数 | 首图中位数，原版 → 新版 | 每版后续张数 | 后续中位数，原版 → 新版 | 后续耗时减少 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 832 × 1216 | 4 | 3,591.30 → 3,320.85 ms | 20 | 1,932.25 → 1,734.05 ms | 10.3% |
| 1024 × 1024 | 2 | 3,504.35 → 3,288.40 ms | 8 | 1,944.65 → 1,770.80 ms | 8.9% |

竖图的顺序为旧、新、新、旧、新、旧、旧、新。方图为新、旧、旧、新。合计 68 次出图，含 12 次首图，11 组不同尺寸与种子组合。按相邻两轮相同种子配对，28 对后续出图中新版全部更快。竖图后续耗时的第 90 百分位从 1,994.5 降到 1,801.8 ms，方图从 1,984.6 降到 1,827.9 ms。首次耗时样本少，受系统文件缓存与其他工作影响较大。

同一尺寸内每个种子只计一次，竖图 PNG 大小中位数从 1,814,243 降到 1,342,085 字节，方图从 2,017,115 降到 1,527,196 字节。时间与大小均只代表这批风景图，不能按同样比例推算其它模型。

另外用 `anima-miaomiao-pvc-2.9b-v1.0-sdcpp` 走实际暂存目录，832 × 1216、Euler、30 步、CFG 4、sgm_uniform，使用灯塔风景和种子 825、826、827。三对图的像素和元数据也一致。该模型每版仅启动一次，每版后两张约 10.5–10.8 秒，样本不足以断言稳定提速。

测试期间机器还有其它开发工作，首批竖图与部分 Rust 编译重叠。将后四轮竖图单独计算，预热后的中位数也从 1,932.25 ms 降至 1,740.20 ms。整图结果只使用已确认不含跟踪代码的二进制，早期带记录器的候选版已剔除。

## 时间省在哪里

单独用 CUPTI 跟踪新旧 CUDA 扩展。两边加载相同的带记录功能的主库，按旧、新、新、旧四轮，每轮丢弃首图后取 3 张。下表是每张图中相关内核累计耗时的中位数。整图计时另用无记录器的正式构建，两个实验不能直接相减。

| 832 × 1216，12 步 | 每张调用 | 原版 | 新版 |
| --- | ---: | ---: | ---: |
| 注意力结果转换 | 672 | 35.95 ms | 20.17 ms |
| LayerNorm 与量化 | 996 | 69.76 ms | 61.35 ms |
| 两项合计，逐图相加后取中位数 | 1,668 | 105.78 ms | 81.42 ms |
| 全部 CUDA 内核的累计时间 | — | 1,408.66 ms | 1,393.48 ms |

- [H256 计算](../../tools/inference/sdcpp-ada/ada_h256.cuh)让一个线程处理四个原逻辑位置，保持加法次序，减少线程间交换。对绝对值最大值使用硬件归约。
- [注意力转换](../../tools/inference/sdcpp-ada/cuda-ext/kernels.patch)复用 H256。专用路径限于 SM 8.9、无门控、宽 2048、至少 512 行且地址对齐，其他形状保留通用路径。已有 `check.cu` 的 10 组结果和临时对照的 6 组注意力输出与缩放系数均逐字节匹配。
- [PNG 压缩](../../tools/inference/sdcpp-ada/fusion.patch)让普通图像复用已链接的 miniz 压缩库，保留原过滤算法和生成参数写入。压缩后的文件哈希会变化。比对时逐张核对解码 RGB、拼接并解压后的 IDAT 数据以及除 IDAT 以外的所有 PNG 块，包含 DGL 和 parameters。样本均相同。

本次整图节省的时间包含无损编码和传输收益。显卡上这两项合计约省 24 ms，占整张图的一小部分。矩阵乘法以及注意力主体仍是主要耗时，试过的矩阵分块方案未能跨尺寸稳定加速，维持原实现。

## 复现条件与启用范围

- 上游版本为 `6f3aac65c75655a78a07201433b9410a669f3040`。单 DLL 对照以 [原版哈希](../../tools/inference/sdcpp-ada/stable-diffusion.sha256) 为准，新版以 [分离版清单](../../tools/inference/sdcpp-ada/cuda-ext/pins.json) 为准。基准工具仅连接本机。主机使用同一个 NVIDIA 驱动，没有锁频。
- 模型为 `anima-miaomiao-8step-v1.0-sdcpp`，按[项目设置](../../tools/inference/adapter-models.json)实际跑 12 步。已有 ConvRot H256 INT8 预打包权重，Qwen3 0.6B，Qwen Image VAE，Euler，CFG 1，normal，按[原生实现](../../runtime-rs/crates/huiyu-inference/src/generation/native/sd_cpp/payload.rs)给出自定义 sigma。开启 Flash Attention，CPU 随机源，批量 1，每 2 步投影预览，PNG，无额外锐化。
- 竖图每轮依次使用 40825、999、1000、1001、1002、1003，方图使用 1989、8086、1892、500、9000。每轮第一项用于首图统计。相同种子只在同一模型和尺寸下配对。
- 正向提示词为 `masterpiece, best quality, landscape, alpine lake at sunrise, small wooden cottage, pine trees, clouds reflected in the water, soft morning light, painted illustration, no humans`。负向为 `blurry, low quality, text, watermark`。
- 重建时使用与[独立推理说明](independent-inference.md)一致的干净上游源码和子模块，通过 [build-all.ps1](../../tools/inference/sdcpp-ada/build-all.ps1) 的 `-ApplyPatches -CudaExtension -Archs 89-real -RunCheck` 构建。核对实际产物哈希、画质和时间后才更新分离版清单。编译器、路径和链接时间可能改变哈希。已应用旧版补丁的源码不能直接叠加新版，重新取干净源码验证。
- 本机只在项目运行目录下的 `cache/sd-cpp-cuda-ext-v1` 暂存配套文件。[运行时](../../runtime-rs/crates/huiyu-inference/src/generation/native/sd_cpp/ada.rs)在设备、运行模式和所有文件校验通过时才选用。打包发行的单 DLL、本机已安装应用和其它机器未替换。若要退回原有选择逻辑，在启动运行时前设置 `AICS_SDCPP_CUDA_EXT=0`。正在运行的进程需重新启动才能读取新配置。

结论限于已测的本地出图请求。未据此推断其它显卡、驱动、模型、LoRA、局部重绘、高清修复或完整桌面交互都能获得相同收益。
