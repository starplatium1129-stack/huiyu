# 独立图像与视频推理接入指南

本项目原生推理基于独立 Python 运行库与官方 Diffusers 架构，不依赖 ComfyUI 节点即可完成文生图、图生图、局部重绘、视频生成及漫画后处理。

> [!NOTE]
> - 通过 Cloudflare / Tailscale 连接外部 AI 助手（Muse）出图与 QQ 收发，见 [远程连接与 Muse 指南](remote-and-muse.md)。
> - 本文档记录接入方式、命令入口与参数约束；实际出图画质与性能以本机设备实测为准。

---

## 1. 快速准备与多机原生互通

### 本机一键准备（推荐）

从欢迎页「配置绘图」或「控制室 → 绘图与模型」进入：
1. 核对存放位置与磁盘空间，首次出图可选推荐的 **MiaoMiao Harem Anima 1.6**。
2. 确认许可后点击 **下载并自动配置**；若提示「重启并继续」，重启后回到配置页完成收尾。
3. **下载与校验机制**：最多 4 路并发下载，公开大文件会通过 ≤ 128 KiB 前缀测速优选官方源或 `tools/inference/managed-model-mirrors.json` 中的 ModelScope 固定源（凭据请求与 MIAOKA 主权重除外）。中断支持断点续传，所有文件均须通过完整大小与 SHA-256 校验后发布。

启动时，绘图和视频使用同一份已核验的运行环境配置；视频仍保留独立的引擎选择。保存设置后重启才会应用，新任务的模型和文件校验不变。

### 重启后的任务恢复

- 任务中心在后台按原任务编号核对未完成的任务和待入库的结果，不会自动重跑旧任务。新任务不必等已结束的旧结果恢复完；未确认退出、仍可能占用引擎的任务，依然会阻止冲突的提交。遇到提示时请先在任务中心核对原任务。
- 桌面页面连续无法读取任务进度时，会停止本次查看并保留原任务，可在任务中心重新连接。视频草稿写入失败时可重试保存或导出尚未保存的编辑；读取损坏时另行保留并导出原件。
- 分镜的角色参考图随草稿保存原图引用；重新打开后从工作区恢复，原件缺失时会保留该槽位并提示重试或重新选择。
- 下载已完成的视频时，只在连续两分钟没有新数据时超时；慢但持续传输的影片可继续下载，未完整收到的文件不会保存。
- 旧 SD 待处理队列若与另一窗口发生版本冲突，只暂停当前页对该队列的写入，不阻塞主题、视频草稿等其他保存。可先导出本页未保存的队列，再刷新读取已保存的版本；不会自动覆盖另一窗口的改动。
- 批量出图仍会等当前项的结果可靠保存；保存或失败状态确认后立即处理下一项，不再额外等一次状态轮询。任务中心按已提交的修订更新受影响的批次恢复摘要，历史批次不会跟随每次进度变化反复扫描；摘要达到上限或无法确认时，仍重新查询。以上不改变模型推理耗时。

- 视频工作台按原镜头和补帧编号记录取消。取消确认后，尚未送入推理的任务不会再启动引擎；已经发送、未确认退出的任务仍显示「等待核对」，不会自动重跑或提前标为已取消。
- 本机原生队列已满时，视频镜头和补帧等待可用名额后再校验素材；真正入队仍须取得名额，不放宽素材校验。

### 在另一台绘遇上使用原生绘图

适用于「一台高配显卡出图机 + 一台轻薄笔记本使用端」，通过 Tailscale 私网互联（端口默认 `3211`，HTTP 传输，**切勿暴露公网**）：

1. **出图机设置**：先在本机准备好原生模型与运行库，在「控制室 → 绘图与模型 → 原生绘图 → 绘图引擎与远程连接」选择 **本机原生引擎**，开启「允许连接」、生成密钥并保存重启。使用 Tailscale 转发端口：
   ```powershell
   tailscale serve --bg --tcp=3211 tcp://127.0.0.1:3211
   # 撤销转发：tailscale serve --tcp=3211 off
   ```
2. **使用端连接**：选择 **连接另一台绘遇**，粘贴出图机的远程地址与密钥，保存后「重启并检查远端」，随后即可从远端就绪模型中选型作画。
3. **协同与缓存行为**：
   - 远端出图机须保持运行；参考图按内容摘要去重上传，原图下载断线自动续传并校验 `ETag` 与 `SHA-256`。
   - 远端任务沿用本机显存交接（可能停止出图机上的语音、聊天或受管 ComfyUI）；支持 Anima、Krea 2、Qwen、MOSS 图像任务，连接中断查询原任务而不重复提交。漫画处理与视频仍使用本地设置。

---

## 2. 显卡环境与离线准备

### 显卡与 PyTorch 后端（Anima）

| 设备类型 | 后端 | 配置方式 |
| --- | --- | --- |
| **NVIDIA 独显**（Ampere–Blackwell，建议 ≥ 12 GB 显存，驱动 ≥ 572.61，32 GiB 内存） | CUDA | 控制室一键准备，或使用兼容独立 Python |
| **AMD 独显 / Ryzen 核显**（如 Radeon 880M） | ROCm / HIP | 在控制室选「原生计算」+「自动」显存策略，安装对应 ROCm Torch 后指定解释器 |
| **Intel Arc GPU** | XPU | 同上，安装 Intel XPU PyTorch 后指定解释器 |

- **PyTorch 兼容版本**：`torch 2.8.0 / torchvision 0.23.0` 或 `torch 2.9.1 / torchvision 0.24.1`。
- **补齐独立依赖（保留既有 GPU Torch）**：
  ```powershell
  $animaPython = 'D:\HuiyuAI\inference\rocm\Scripts\python.exe'
  $animaPackages = Get-Content tools/inference/requirements.txt | Where-Object { $_ -match '^[a-zA-Z]' -and $_ -notmatch '^torch(vision)?==' }
  & $animaPython -m pip install @animaPackages
  & $animaPython -I -B tools/inference/worker.py --diagnose
  ```
- **多显卡指定**：启动网关前可设置 `HUIYU_ANIMA_DEVICE=cuda:1` 或 `xpu:1`（ROCm 沿用 `cuda:N`）。Radeon 880M 在 ROCm 7 BF16 下会自动启用 Q/K 融合优化。

### 离线运行库与完整目录导入

在控制室展开 **已有资源与高级设置**，或使用维护命令行导入本地资源：

```powershell
# 从本地 wheelhouse 准备独立运行库（先 --preflight 预览，再 --apply 执行）
npm run wf -- models:prepare-inference --target-dir "D:\HuiyuAI\inference" --preflight --wheelhouse "D:\wheels"
npm run wf -- models:prepare-inference --target-dir "D:\HuiyuAI\inference" --apply --wheelhouse "D:\wheels"

# 导入已有的完整 Anima Diffusers 目录
npm run wf -- models:import-anima-directory --source-dir "D:\models\source-anima" --target-dir "D:\HuiyuAI\inference\models\anima-base-v1.0" --apply
```

---

## 3. 架构核验与单文件离线转换

<a id="经架构核验的离线转换"></a>
### 检查与转换单文件 Checkpoint

仅在 CPU 执行架构、键名与形状校验后转换（不加载张量至 GPU）：

```powershell
# 检查 Checkpoint 结构
python scripts/maintenance/inspect-anima-checkpoint.py --checkpoint "D:\models\miaomiaoHarem_anima16.safetensors"

# 严格转换为原生 Diffusers 目录（去掉 --apply 仅预览计划）
python -I scripts/maintenance/convert-anima-checkpoint.py `
  --profile anima-cosmos2b-v041 `
  --checkpoint "D:\models\miaomiaoHarem_anima16.safetensors" `
  --transformer-config "D:\models\config.json" `
  --text-encoder "D:\models\qwen_3_06b_base.safetensors" `
  --vae "D:\models\qwen_image_vae.safetensors" `
  --qwen-tokenizer "D:\models\qwen-tokenizer" `
  --t5-tokenizer "D:\models\t5-tokenizer" `
  --output-dir "D:\HuiyuAI\inference\models\anima-miaomiao-v1.6" `
  --apply
```

**支持的转换 Profile：**
- `anima-cosmos2b-v041`：28 层、2048 宽度（Anima Base 1.0、MiaoMiao 1.2 / 1.6、Aesthetic 1.1）
- `anima-cosmos29b-v041`：40 层、2048 宽度（MiaoMiao 2.9B Beta 1.1、RealSkin 2.9B）
- `anima-yume2b-rope-v041`：28 层 Yume 1.0（额外校验静态 RoPE 缓冲）

> [!TIP]
> 新增同架构模型维护入口：Anima 单文件配置见 [绘图目录](../../runtime-rs/src/images/catalog.json) 与 [下载来源](../../runtime-rs/src/control/setup-models.json)（`nativeConversionProfile` / `requiresLocalCheckpoint`）；Diffusers 变体配置见 [适配清单](../../tools/inference/adapter-models.json) 与 [受管下载清单](../../tools/inference/managed-adapter-models.json)。

---

## 4. 原生图像与视频适配器模型

原生适配器（独立于 Anima Python，依赖清单见 `tools/inference/requirements-adapters.txt`）支持以下模型：

| `modelId` | 来源 | 接口路径 | 说明 |
| --- | --- | --- | --- |
| `krea2-raw` / `krea2-turbo` | `krea/Krea-2-*` | `/api/creative/jobs` | 文生图；Turbo 为 8 步蒸馏，连续换种复用提示词编码 |
| `krea2-turbo-int8-convrot` | lilcheaty Krea2-INT8-ConvRot | `/api/creative/jobs` | 本地导入单文件 INT8，复用 Krea 2 文本与 VAE 组件 |
| `qwen-image-2.1` / `qwen-image-2.1-turbo` | `Qwen/Qwen-Image-2.1*` | `/api/qwen/jobs` | 文生图与最多 4 图参考指令编辑（Turbo 为 8 步） |
| `moss-miaomiao-base-v1.0` / `v1.1` | MIAOKA / OpenMOSS | `/api/moss/jobs` | MiaoMiao MOSS 文生图（详见第 8 节） |
| `wan2.2-ti2v-5b` | `Wan-AI/Wan2.2-TI2V-5B-Diffusers` | `/api/video/jobs` | 文字/首帧，3/5 秒，24 fps |
| `wan2.2-14b` | `Wan-AI/Wan2.2-T2V-A14B-Diffusers` | `/api/video/jobs` | 文字生视频，双噪声阶段，3/5 秒，16 fps |
| `hunyuan-video-1.5` | `HunyuanVideo-1.5-Diffusers-480p_t2v` | `/api/video/jobs` | 文字生视频，480p，3/5 秒，24 fps |
| `minimax-h3` | `MiniMaxAI/MiniMax-H3` | `/api/video/jobs` | 文字/首帧/首尾帧，带音轨，5/10 秒（支持 BF16 与 4/8 步量化 Turbo） |
| `ltx-2.3` / `ltx-2.5-distilled` | `LTX-2.*-Diffusers` | `/api/video/jobs` | 文字/首帧，带音轨，3/5 秒（2.5 用 Gemma 4 编码 + 8 步；需在 HF 接受许可） |
| `kandinsky-6-lite-distill` | `Kandinsky-6.0-Lite-distill-5s` | `/api/video/jobs` | 文字/首帧，10 步生成 5 秒带 44.1 kHz 单声道音轨视频 |
| `wan-animate-2` | `Wan2.2-Animate-2-14B-Distilled` | `/api/video/jobs` | 角色图 + H.264 MP4 动作参考，10 步，3/5 秒无声 |
| `longcat-avatar-1.6` | `LongCat-Video-Avatar-1.6` | `/api/video/jobs` | 角色图 + PCM WAV 配音，8 步，25 fps，3/5 秒对白 |

**Krea 2 ConvRot 导入规格**

- 原生档使用 lilcheaty 的 Turbo，修订 `030fc9dbc25471dabf5faf67edc1a7631225cb43`，14,132,232,424 字节，SHA-256 为 `778cdba5023ce37d20024c971be097d47434db899044721b45c29b37a09fcc12`，采用 Krea 2 Community License。发布者推荐 Euler、8 步、常规 CFG 1。实读文件头含 `model.diffusion_model.` 前缀，28 层各有 8 个 INT8 投影，注意力门控也量化；每个投影附逐输出行 FP32 尺度和 256 元旋转元数据。归一化、调制、输入输出头和文本融合保留文件指定的浮点精度。[量化发布页](https://huggingface.co/lilcheaty/Krea2-INT8-ConvRot/tree/030fc9dbc25471dabf5faf67edc1a7631225cb43)
- 该档复用已安装的 Qwen3-VL-4B、tokenizer、QwenImage VAE 及 Krea 2 Turbo 的 FlowMatch Euler 配置。原生短步时间表使用固定 `mu=1.15`，限纯文本、512 个提示词 token；推荐 1024×1024、1024×1536、1536×1024、1536×864，16 像素对齐，上限沿用本机 Turbo 档 2048。推理沿用已锁定的 adapters 环境、WDDM 分层卸载以及可选 Kitchen / PyTorch INT8 算子。[Krea 官方流水线](https://github.com/huggingface/diffusers/blob/main/src/diffusers/pipelines/krea2/pipeline_krea2.py)

在控制室准备好原生 Krea 2 Turbo 或 RAW，选择「Krea 2 Turbo · INT8 ConvRot」，指定下载的原始文件。也可在仓库根目录用以下命令导入。去掉 `--apply` 可只用 CPU 查看文件前缀、各层精度、矩阵数量和完整 SHA-256。导入会在本机模型目录写入逐文件凭据，同卷组件使用硬链接。探测其他社区文件时，可只传 `--inspect --source <文件>` 读取张量类型与量化元数据。

```powershell
python -I -B tools/inference/import_krea_int8.py --model-id krea2-turbo-int8-convrot `
  --source "D:\models\Krea2-Turbo-int8-ConvRot.safetensors" `
  --base-dir "D:\HuiyuAI\inference\models\krea2-turbo" --models-root "D:\HuiyuAI\inference\models" --apply
```

本地 FP8 转 BF16 的 Krea 2 Turbo 可用下列命令校验原文件和转换分片，并建立同卷硬链接。`--source` 和 `--text-source` 可分别执行。在受保护的分层卸载模式下，加载器直接映射通过校验的原始权重，挂载风格 LoRA 后也使用相同的压缩底模。文本编码只加载需要的语言层，并保留原有 BF16 运算。换种子可复用提示词编码。[Turbo 原始权重](https://huggingface.co/Comfy-Org/Krea-2/blob/eb1eddd3983a54678545a9b2c178c5853b30f7be/diffusion_models/krea2_turbo_fp8_scaled.safetensors) · [文本编码器权重](https://huggingface.co/DreamFast/Qwen3-VL-4b-Heretic-ComfyUI)

```powershell
python -I -B tools/inference/krea_transport.py --apply `
  --model-dir "D:\HuiyuAI\inference\models\krea2-turbo" `
  --source "D:\HuiyuAI\ComfyUI\models\diffusion_models\krea2_turbo_fp8_scaled.safetensors" `
  --text-source "D:\HuiyuAI\ComfyUI\models\text_encoders\qwen3-vl-4b-heretic_fp8_e4m3fn.safetensors"
```

Krea 按桌面专用显存、系统可提交余量和当前画幅决定常驻块数。挂载风格 LoRA 时，预算也计入其投影产生的临时张量。采样会复用预取缓冲区，解码时按需腾出空间。任务记录 `kreaExecution` 中的 `warmBlocks` 是接单时复用的块数，`residentBlocks` 是采样末步的常驻块数，`preloadMs` 和 `preloadedPackedBytes` 记录采样开始时的权重上传。官方 Turbo 权重指定以全精度计算注意力门控，只有允许使用 FP8 的投影才计入 `fp8InputHits`。本机 RTX 4070 Ti SUPER 的桌面 Torch 2.13 环境使用 SageAttention 2.2.0。托管 Torch 2.9 环境在支持的形状使用 cuDNN 分组注意力，`cudnnGqaCalls` 记录实际调用次数。

在模型准备页选择「Krea 2 · 平涂赛璐璐」后，CLI 使用 `--style-lora flatcelanime`（自动追加 `flat cel anime style`）；选择「Krea 2 · 蔚蓝档案画风」后，CLI 使用 `--style-lora bartstyle --style-lora-strength 0.8`（自动追加 `azure youth anime style`，作者推荐强度 0.8，如出现多余光环可继续调低）。[Flat Cel Anime 模型卡](https://huggingface.co/ilkerzgi/krea-2-flat-cel-anime-lora) · [BArtstyle Krea 2 模型卡](https://huggingface.co/4BEraser/BArtstyle-Blue-Archive-Artstyle-LoRA-for-Krea2)

第三方 Krea 2 LoRA 放入当前引擎配置的 LoRA 根目录下的 `krea2/`。如需给自定义 LoRA 配置中文名、自动触发词或默认推荐强度，可在同目录放一个同名 `.json` 文件（如 `my_style.json`，字段 `{"label":"自定义中文名","trigger":"触发词","recommendedStrength":0.8}`）。在「绘制 → Krea 2 → 专家模式 → 采样与细节」可选两份，分别调到 −2 至 2，步进 0.05。零强度会跳过该份 LoRA 的计算和触发词。作品参数保留选择顺序与强度，原有仅存 ID 的作品按 1.0 回放。Anime Artstyle Krea 2 Turbo 的作者标记为「in the style of V4NSOUL, 2d, drawing, anime」。

例如，CLI 可用 `--style-lora krea2/RealismSlider-v1.safetensors --style-lora-strength=-0.65` 调整写实方向。双 LoRA 可传 `--style-loras '[{"id":"krea2/V4NSOUL_Retraining_Krea_2_Turbo_copy.safetensors","strength":0.65},{"id":"krea2/RealismSlider-v1.safetensors","strength":-0.65}]'`。在支持此权重的模型上，任务记录的 `kreaExecution.int8GemmCalls` 和 `int8Backend` 显示实际 INT8 调用和后端。[动漫 LoRA 发布页](https://civitai.com/api/v1/model-versions/3106707) · [写实滑块发布页](https://civitai.com/api/v1/model-versions/3132956)

### 原生视频准备与加速

- **切换引擎**：在「故事短片 → 视频引擎设置」选 **本机原生引擎** 并准备模型；可复用本地指定 ComfyUI Wan 5B / H3 量化权重。
- **手动依赖安装**（`torch 2.9.0/0.24.0` 或 `2.9.1/0.24.1`，本地需配 `ffmpeg` H.264/AAC）：
  ```powershell
  $videoPython = 'D:\HuiyuAI\inference\video\Scripts\python.exe'
  $videoPackages = Get-Content tools/inference/requirements-adapters.txt | Where-Object { $_ -match '^[a-zA-Z]' -and $_ -notmatch '^torch(vision)?==' }
  & $videoPython -m pip install @videoPackages
  & $videoPython -I -B tools/inference/adapter_worker.py --diagnose --model-id wan2.2-ti2v-5b
  ```
- **注意力与硬件编码**：自动按 FlashAttention 2 → SageAttention → PyTorch SDPA 降级；MP4 导出优先 NVENC / AMF / QSV，回退 `libx264`。
- **动作/配音驱动接口**：通过 `POST /api/video/drivers/video` 或 `audio` 上传（上限 20 MiB，WAV 接受 8–192 kHz PCM），返回 `name` 传入 `drivingVideo`/`drivingAudio`。

#### LongCat 专用环境（约 63.1 GB 权重）

需支持 BF16 的 NVIDIA 显卡 + `PyTorch 2.6.0 (CUDA 12.4)`、`torchvision 0.21.0`、`Triton 3.2`、`FlashAttention 2.7.4.post1`，默认放置于模型根目录旁的 `environments/longcat-avatar`（可通过 `HUIYU_LONGCAT_PYTHON` 与 `HUIYU_LONGCAT_SOURCE` 指定路径）：

```powershell
$avatarEnv = 'D:\HuiyuAI\inference\environments\longcat-avatar'
$avatarPython = Join-Path $avatarEnv 'Scripts\python.exe'
$avatarSource = Join-Path $avatarEnv 'upstream\LongCat-Video'
& $avatarPython -m pip install -r tools/inference/requirements-longcat-avatar.txt
git clone https://github.com/meituan-longcat/LongCat-Video $avatarSource
git -C $avatarSource switch --detach 58eb336edc5c8c63389838727e40b8c18434e54e
& $avatarPython -I -B tools/inference/adapter_worker.py --diagnose --model-id longcat-avatar-1.6
```

---

## 5. MangaScreen 漫画后处理

原生 `/api/manga` 使用 Rust 处理色阶、网点和画框。普通漫画化和导入线稿可直接在 CPU 上运行。

- **Qwen 重绘**在控制室「绘图与模型」准备 QWEN-Manga Turbo INT8（`qwen-image-2.1-manga-int8`）和原生 sd.cpp 核心。旧版 BF16 配方保留原模型记录，继续编辑时可选 Turbo INT8 后重新提交。
- **自动线稿**在控制室「辅助模型与 LoRA」一键准备 `manga-line-extraction-onnx`，同时校验 ONNX Runtime，可单独输出黑线白底线稿。
- **连续微调**会沿用最近的重绘种子。点击「换一版重绘」刷新种子。

### 仍使用 `tools/inference/*.py` 的功能

桌面安装包默认提供 sd.cpp、ONNX Runtime 和 Rust 路径所需的工具。Anima 区域提示词、LLLite 草图和下表中的兼容功能使用独立的 `HUIYU-Python-<版本>.zip`，随桌面版本以单独资产发放。

1. 在控制室选择所需模型，下载对应版本的 Python 扩展。
2. 把 ZIP 解压到所选 AI 工作区的 `extensions` 文件夹，保留 ZIP 内的 `python-…` 目录名。
3. 重启绘遇，再在控制室准备运行库或采用兼容的本机 Python。已满足清单的运行库和模型文件可继续使用。

程序根据安装包内的清单核对扩展文件和 SHA-256。本机 GPT-SoVITS、VoxCPM2 和日语翻译的启动脚本随桌面主包交付，不依赖这个扩展。覆盖升级会更新随包脚本，并继续使用原 AI 工作区的 Python 环境、声线、模型与配置；主包不会安装这些依赖。开发者可通过 `node scripts/lib/desktop-python-extension.ts` 生成同版 ZIP 与校验文件。

| 入口 | 仍依赖 Python 的功能 |
| --- | --- |
| `worker.py` | 选择 Diffusers 版 Anima 底模时的绘图与局部重绘，包括区域提示词 `regions`、LLLite 草图 `sketchControl`、该路径的 LoRA、高清精修和 TeaCache。选择 sd.cpp 底模时可用原生文生图、图生图、蒙版和超分。 |
| `adapter_worker.py` 图像 | Krea 2（含 Turbo、INT8 ConvRot 和风格 LoRA），Qwen-Image 2.1 / Turbo BF16，通用 Qwen 接口在 sd.cpp 核心不可用时的 QWEN-Manga 权重回退。MOSS 的 Diffusers 模型及其编译、精度等选项仍走 Python，`-sdcpp` 型号走原生。 |
| `adapter_worker.py` 视频 | Wan 2.2 TI2V 5B、MuseTalk、LongCat Avatar、MiniMax H3 模块版及 Ref2VA。H3 Turbo 4/8 步可走 sd.cpp，DWD 2 步、LightVAE 和 Python 专用注意力模式仍走 Python。Wan A14B GGUF 和 H3 图像关键帧走原生。 |
| 独立工具 | `studio_export.py` 负责工作室导出。权重导入与转换、TeaCache 校准、兼容性诊断和基准脚本在对应准备或维护入口运行。 |

---

## 6. 调度、高清精修与 TeaCache

- **采样与高清**：支持 `Euler` 与二阶指数积分 `RES (res_multistep)`；高清阶段支持 Latent 二次采样、固定 Remacri / UltraSharp 放大与 FP32 KJ RCAS 锐化。
- **TeaCache 默认策略**：默认内置 Apache-2.0 Anima 自适应策略（阈值 `0.10`，首尾步全算），无需为常规模型/LoRA 单独校准。
- **维护校准入口**：
  ```powershell
  python -I scripts/maintenance/calibrate-anima-teacache.py `
    --calibration-job train.json --validation-job heldout.json `
    --output-dir "D:\review" --threshold 0.05 --run
  ```
  人工审阅 `review.html` 后追加 `--accept-run` 写入模型目录。

---

## 7. 显存策略与进程生命周期

### Windows 下的 sd.cpp 图像模型

- **Anima** 在 CUDA 上使用 INT8 时，会按原模型的 SHA-256 分别保存转换结果。每份约占 2.1 至 2.9 GiB，原模型不变。文件位于模型旁的 `.convrot-cache/sd-anima-q8-h256-v1-<SHA256>.safetensors`。支持 AVX2 和 F16C 的 CPU 可批量转换，其他 CPU 沿用逐项计算。任务记录中 `nativeRuntime.animaPrepacked` 为 `true` 表示本次用上了转换后的权重。
- 重启或切换回来时，优先使用有可信校验记录的缓存。换运行目录后，如果校验记录缺失，Anima Base 1.0、喵喵 1.6、8 步、2.9B Beta 1.1 FP16、3D 2.9B 和 PVC 2.9B 的已登记版本可按内置 SHA-256 重新验证整个转换文件。文件不匹配或没有内置校验值时会重新转换。旧版无哈希后缀的共用缓存仍需匹配原有校验记录。
- 开启严格校验（`AICS_STRICT_HASH=1`）时跳过上述缓存。创建前按预计输出大小检查磁盘空间，并预留 4 GiB。空间不足、权重布局不兼容或缓存创建失败时，仍可直接使用原模型。
- 桌面画室打开时，Anima 和 MOSS 的模型和画布参数稳定 220 毫秒后尝试后台加载。在画室内切换 Anima 或 MOSS 模型时等待 450 毫秒，避免连续选择时反复加载。打开手绘重绘的「松笔试画」会立即尝试预热 8 步模型。仅在队列和显卡空闲时才可替换之前的绘图模型。页面隐藏时推迟预热，恢复可见后再次判断。显示「预热中」时可直接生成，预热跳过或失败不影响正常提交。
- Windows 上，Anima 后台校验和转换有独立的 120 秒时限，期间不占用显卡队列的执行名额。此时提交同一模型和 LoRA 的绘图任务，会接着使用正在准备的文件，停止这个任务也会停止它接手的转换。换成其他模型或 LoRA 时会取消原预热。准备完成后重新检查队列和显存，显卡预热仍限 35 秒。
- Windows Anima 或 MOSS 的内置 sd.cpp 工作进程准备好前，如果相同模型和 LoRA 的真实任务已经排队，且身份和显存预算仍匹配，直接把已校验的工作进程交给真实任务，跳过 512 × 512 的占位图。任务记录中的 `nativeRuntime.prewarmHandoff` 表示已交接进程和已验证的文件，权重仍由真实任务加载。已经开始的占位推理会继续完成。
- 验收：在同一主力显卡固定权重、LoRA、种子、尺寸和采样设置，重启绘遇后从画室提交首张，分别测「预热未开始」「已开始准备、占位图还没提交」「已完成预热」三组。记录从点击到原图可用的耗时、从切换模型到原图可用的总耗时、PNG SHA-256 和峰值显存。另测取消、换模型/LoRA、高分辨率下回退及第二张。不要把已前移的模型准备时间计作节省；本次缩短的是等待中的占位推理路径，未给出真实 GPU 提速比例。
- **MOSS** 原生模型自带 INT8 权重，无需生成 Anima 的转换缓存。约 5 GiB 的绘图权重在 CUDA 上会先为画布预留 1–2 GiB，再按空闲显存分配。普通分阶段模式使用 8–12 GiB 预算，空闲 30 秒后释放权重。空间紧张时可用 6 GiB 预算连续出图，空闲 12 秒后释放。若其他程序急需显存，可以更早释放空闲模型。预算不等于整卡占用上限。选择「常驻」时也会检查剩余空间。显存不足或使用 Vulkan 时按需从磁盘读取。各模式都保留 FLUX.2 VAE 分块解码，避免暗部发灰。详见 [MOSS 显存调度和实测](moss-memory-performance.md)。

#### 可选的 CUDA 单架构加速包

默认桌面包将加速库单独分发。控制室只为匹配的单张 NVIDIA 显卡列出 `sm80`、`sm86`、`sm89` 或 `sm120` 对应的已发布包。准备零 Python 核心时可一并下载，也可在现有核心上单独准备。压缩文件和解包后的 DLL 都按安装包内的 SHA-256 清单核验。加速库与原版 sd.cpp 核心和 CUDA 依赖共享使用。未准备加速包时仍可使用原版 CUDA 或 Vulkan。

Anima 使用已转换的常驻权重，或 MOSS 使用普通分阶段、常驻权重时，后端按实际 CUDA 设备及驱动再次选择。任务记录中的 `nativeRuntime.cudaKernels` 为 `ada-h256-v1` 表示选中了专用库，`ada-h256-ext-v1` 表示使用了本地安装的分离式扩展。MOSS 的 6 GiB 模式沿用原版核心。可用环境变量 `AICS_SDCPP_ADA=0` 选用原版核心。维护桌面发布时，使用 [单架构构建脚本](../../tools/inference/sdcpp-distribution/build.ps1) 生成该版本的独立 Brotli 资源。

专用库在 v1（Anima GELU/LayerNorm 与 MOSS RMSNorm + H256 融合量化）的基础上，进一步叠合了以下 SM 8.9 底层算子与 MOSS 协同推理优化：
- **SM 8.9 CUTLASS INT8 GEMM 调优**：将 `1024 <= M < 8192, N >= 2048` 矩阵切至 `128×128×64`、3-stage、2 CTAs/SM、48 KB smem 配置，实测达 `313–340.9 TOPS`（RTX 4070 Ti SUPER INT8 理论峰值的 95%–96.5%），与原版 PNG 100% 比特一致。
- **MOSS H256 寄存器路径补全**：补齐 `K=3072` 与 `K=8192` 的 `h256_register` 核函数（100% 比特一致）。
- **融合 `RMSNorm + Mul + RoPE + SageAttention2++` 与 FP32 直出**：新增 `sd.sage_attn_rope.cuda.v1`，消除中间复制与独立归一化核函数；MOSS 相对 FlashAttention 基准的 PSNR 由 `29.79 dB` 提升至 `32.25 dB`。
- **MOSS 高保真默认策略（`P2`：纯底层 CUDA 算子 + 无连跳 `Spectrum warmup=8, flex=0.00, stop=0.80` + 分块 VAE）**：正式版默认**不开启**有损跳层（`MidCache`）或跳负向（`FastCFG`），始终保留 FLUX.2 分块 VAE 防灰雾，并将 Spectrum 默认收紧为**严格隔步预测**（`warmup=8, window=2, flex=0.00, stop=0.80`，`<26` 步 `warmup=4`），彻底规避 `flex=0.50` 连续跳过 2–3 步触发的 Taylor 停滞柔化与轻度朦胧感。在 `832×1216` Euler 30 步下热态仅约 **12.3 秒**（`MAE=3.79 / PSNR=29.47 dB`，对比度 `42.44` 紧贴完整计算 `42.85`）；如需极致速度，仍可在高级参数将「跳步增量」调高至 `0.25–0.50`（约 8.5–10 秒）。

在 RTX 4070 Ti SUPER 16 GiB 上，v1 两轮对照使用相同权重、提示词、种子、采样步数和缓存设置。第二轮调换原版和专用库的测试顺序，部分测试与 CPU 编译重叠。计时从向 sd-server 提交请求开始，到取回 PNG 为止。均值排除每次启动服务后的首张，不含进程启动、权重预转换和界面耗时。

| 模型和缓存 | 尺寸与步数 | 每版预热后张数 | 原版均值 | v1 专用库均值 |
| --- | --- | ---: | ---: | ---: |
| Anima 1.6，EasyCache 0.20 | 832×1216，30 步 | 4 | 4.808 秒 | 4.156 秒 |
| Anima 1.6，关闭采样缓存 | 832×1216，30 步 | 3 | 11.029 秒 | 9.686 秒 |
| Anima 3D 2.9B，关闭采样缓存 | 832×1216，30 步 | 3 | 14.600 秒 | 12.568 秒 |
| MOSS RealSkin 1.0，Spectrum 0.50 | 768×1280，50 步 | 4 | 12.008 秒 | 11.399 秒 |

含首张共 22 对 PNG，每对的 SHA-256 都相同。样本量较小，其他显卡和模型版本需单独测量。原版 MOSS 的一次 8 步 GPU 跟踪中，CUTLASS 矩阵乘法和 SageAttention 合计占已记录算子时间的约 64%，这两部分仍是主要耗时。

##### v2 底层算子三方对照与 MOSS 协同加速实测（2026-12-07，RTX 4070 Ti SUPER 16 GiB）

1. **纯底层 CUDA 算子三方对照**（同机、同种子与参数，Anima 使用未预转换基线权重、MOSS 使用分阶段 + 分块解码）：

| 模型与设置 | 尺寸与步数 | 原版 | v1 专用库 | v2 专用库 | 相对原版 |
| --- | --- | ---: | ---: | ---: | ---: |
| Anima 1.6，EasyCache 0.20 | 832×1216，30 步 | 5.730 秒 | 4.810 秒 | **4.379 秒** | **1.31×**（预转换常驻约 3.7 秒） |
| Anima 1.6，关闭缓存 | 832×1216，30 步 | 11.947 秒 | 10.110 秒 | **9.139 秒** | **1.31×** |
| Anima 3D 2.9B，关闭缓存 | 832×1216，30 步 | 16.578 秒 | 14.002 秒 | **12.433 秒** | **1.33×** |
| MOSS RealSkin 1.0，Spectrum 0.50（分块） | 768×1280，50 步 | 12.470 秒 | 11.779 秒 | **10.936 秒** | **1.14×** |

2. **MOSS 同 Seed 隔离消融实测（`stable-diffusion.dll` `51c39396`，`miaomiaoHaremMOSS_baseV11_int8`，Euler 30 步，CFG 3.5）**：

   - **VAE 分块与负向跳过消融（`768×1280`，Seed `1300828581`）**：

| 模式 / 配置 | 热态端到端耗时 | 相对无缓存提速 | 像素误差 (`MAE` / >15px 占比) | 暗部黑位 (`Lum<15`) / 饱和度 | 结论 |
| :--- | ---: | ---: | :---: | :---: | :--- |
| `T1` 无缓存 + 分块 VAE（金标） | 17.76 秒 | 1.0× | 基准 | `11.17%` / `0.515` | 满分参考基准 |
| `T2` 无缓存 + 无分块 VAE | 15.06 秒 | 1.18× | `10.78` / `46.55%` | **`2.00%` / `0.427`** | **仅关 FLUX.2 分块即造成全图灰雾（已禁用）** |
| `T3` Spectrum `w6, flex=0.50, stop=0.90` + 分块 | 8.43 秒 | 2.11× | `8.63` / `16.96%` | `6.20%` / `0.477` | 零灰雾，但中后段连跳 2–3 步仍略带柔焦 |
| `T4` 加满 CFG `FastCFG` + 分块 VAE | 7.08 秒 | 2.51× | `11.94` / `34.10%` | `9.01%` / `0.477` | 再快 1.35 秒但局部色度漂移翻倍（如丝袜褪色） |

   - **Spectrum 无连跳高保真消融（`832×1216`，Seed `1101219624`，均启用分块 VAE）**：

| 模式 / 配置 | 实算步数 | 热态耗时 | 对比度 (`lum_std`) / 饱和度 | vs 金标 `MAE` / `PSNR` | 结论 |
| :--- | ---: | ---: | :---: | :---: | :--- |
| `P0` 完整计算 `off`（金标） | 30/30 | 16.97 秒 | `42.85` / `0.384` | 基准 | 100% 原始无损基准 |
| **`P2` 正式默认：`w8, flex=0.00, stop=0.80`** | **22/30** | **12.32 秒** | **`42.44` / `0.378`** | **`3.79` / `29.47 dB`** | **零朦胧感，发丝/水珠/对比度几乎贴齐金标** |
| `P1` `w6, flex=0.00, stop=0.80` | 21/30 | 12.41 秒 | `42.46` / `0.381` | `5.67` / `27.20 dB` | 零朦胧感，误差略高于 `P2` |
| `P4` 旧 `T3`（`w6, flex=0.50, stop=0.90`） | 15/30 | 8.54 秒 | `39.33` / `0.368` | `8.97` / `25.37 dB` | 连跳 2–3 步触发 60% 停滞平滑，对比度塌陷并略显朦胧 |

> 关键实验结论：（1）FLUX.2 VAE 关闭分块会在同一份潜空间下抬升黑位（`<15` 从 `11.17%` 跌至 `2.00%`）并降低色度 ~20%，因此 MOSS 必须始终开启分块解码；（2）`spectrum.hpp` 在 `flex>0` 连跳 2–3 步时其固定一阶 Taylor 项（60% 权重）会原地停滞造成轻度朦胧感，因此正式版默认采用 **`P2`（`warmup=8, window=2, flex=0.00, stop=0.80`）**，在 12 秒级耗时下彻底消除朦胧感；`off` 完整计算模式下与原图保持 **100% 比特零误差（`MAE=0, PSNR=999`）**。

复测时切换 `AICS_SDCPP_ADA` 后重启后端，核对任务记录，固定同一提示词和采样参数。两轮分别从种子 79311 和 79411 开始，之后每张加一。所有组使用 Euler，Anima 使用 discrete 调度，1.6 和 3D 2.9B 的 CFG 分别为 4.5 和 4。MOSS 使用分阶段模式，调度为 sgm_uniform，CFG 为 3，偏移为 5，并打开分块解码。

<details>
<summary>从指定上游版本构建并校验专用库</summary>

在项目根目录使用 VS 2022 的 x64 开发者 PowerShell，准备 CUDA 12.8.1、CMake 和 Ninja。以下命令使用新的工作目录。

```powershell
$tool = (Resolve-Path tools/inference/sdcpp-ada).Path
$work = (New-Item -ItemType Directory runtime/tmp/sdcpp-rebuild).FullName
$src = Join-Path $work sd-src
git clone --depth 1 --branch master-1199-6f3aac6 https://github.com/leejet/stable-diffusion.cpp.git $src
if ((git -C $src rev-parse HEAD) -ne '6f3aac65c75655a78a07201433b9410a669f3040') { throw 'Unexpected source revision' }
git -C $src submodule update --init --depth 1 -- ggml thirdparty/cutlass thirdparty/libwebp thirdparty/libwebm
git -C $src apply "$tool/fusion.patch" "$tool/cuda-ext/kernels.patch"
if ($LASTEXITCODE) { throw 'Patch failed' }
Copy-Item "$tool/ada_h256.cuh" "$src/src/core/cuda/"
cmake -S $tool -B "$work/build" -G Ninja "-DSD_ROOT=$($src.Replace('\','/'))" `
  -DCMAKE_BUILD_TYPE=Release "-DCMAKE_CUDA_ARCHITECTURES=80-real;86-real;89-real;120" `
  "-DCMAKE_CXX_FLAGS=/bigobj /utf-8 /EHsc" -DCMAKE_C_COMPILER=cl.exe -DCMAKE_CXX_COMPILER=cl.exe `
  "-DCMAKE_CUDA_FLAGS=-Xcompiler=/utf-8 -Xcudafe=--diag_suppress=177 -Xcudafe=--diag_suppress=550"
cmake --build "$work/build" --target stable-diffusion --parallel 6
Push-Location $work
nvcc -arch=sm_89 -std=c++17 --use_fast_math -O3 -Xcompiler=/utf-8 `
  "-I$src/src" "-I$src/src/core/cuda" "-I$src/ggml/include" "$tool/check.cu" -o check.exe
.\check.exe
Pop-Location
```

`check.exe` 对比十组 INT8 输出及逐行浮点缩放系数。拆分扩展的独立构建、配对校验与回退见 [Anima 路线图 §5.5](anima-sdcpp-parity.md#55-cuda-内核插件化与编译提速)。重新编译的 DLL 哈希可能不同。只有在算子检查、原版与候选库实图对照都通过后，才可更新 `tools/inference/sdcpp-ada/stable-diffusion.sha256` 并重新编译 Rust 后端。安装脚本要求原版和候选库都符合仓库记录的哈希，目标已存在时会停止。

```powershell
& "$tool/stage.ps1" -ModelsRoot ../AI/inference/models -RuntimeRoot runtime `
  -Library "$work/build/bin/stable-diffusion.dll"
```

</details>

### 其他推理后端

- Rust 侧的 RCAS 锐化复用 8 位像素极值对应的 FP32 系数，不改变锐化强度、RGBA 透明度或配方。固定版 C++ 仍使用相同公式。 逐行读取相邻像素并保留原舍入规则；4 线程 Linux CPU 对照中锐化耗时降低约 20%–27%，RGB/RGBA 输出逐字节一致。未测 Windows 或整张图耗时。
- 局部重绘的手绘遮罩仍按相同的菱形邻域扩张，保留软边权重。小笔刷只处理可能受影响的区域，大面积遮罩继续使用全画布路径；不影响后续采样参数。
- Windows sd.cpp 工作进程的「停止」不是完成回执。Rust 会在 C++ 推理真正进入执行前后补送已请求的取消；只有原调用返回、预览线程退出、管道收到完整终态后才复用共享内存。C++ 失败或进度管道异常不会被当成正常取消，无法确认结束时仍走进程回收流程。这是任务生命周期修复，不改变采样速度或显存策略。 启动辅助线程失败或控制回执超出边界时，工作进程会唤醒仍在等待的辅助线程，避免因此卡住进程回收。
- 实时预览的发送线程跟不上时，sd.cpp 回调不再反复复制随后会被覆盖的 RGB 帧。最多保留一帧待发或发送中；任务进度另行合并，预览仍使用自己的采样步数，进入解码后不再接收新预览。预览发送线程还会复用横向采样窗口，缩图和 JPEG 字节不变。这减少的是预览交付的 CPU 内存复制和处理开销，不是采样步本身。
- 走 sd.cpp 的视频首尾帧尺寸与目标一致时直接复用解码后的 RGB；需要裁切或缩放时仍采用原有居中裁切、Lanczos3 和像素取整。H3 图像参考保持灰底留边和透明度混合。两条路径按行后台处理并检查取消，不保留整张浮点中间图；首尾帧仍在后台编码为 JSON，不影响视频采样本身。
- sd.cpp 的 HTTP 生图回退路径把已编码的大参考图移动到请求内，并在后台准备 JSON。原图、遮罩和多次采样使用同样的字段与参数。
- sd.cpp 大响应按声明长度申请缓冲，分块响应仍有同样的上限。旧版 HTTP 执行器的 Base64 成图在后台解码；高清二次采样分块读取并编码已缩放的 PNG，避免同时保留第二份完整原图。
- 局部重绘准备阶段复用已经匹配画幅的参考图。较大的参考图和手绘灰度遮罩按行并行执行同样的 Lanczos3，不保留整张浮点中间图；跨区贴回仍保留原灰度与软边，不改变采样参数。
- sd.cpp 大型 JSON 回执在后台解析，视频回传的 AVI 在后台按块解码到临时文件，避免下载后的整段视频在内存中再复制两份。取消会在分块间检查；帧数、音轨、FFmpeg 编码和成品发布规则不变。
- 旧视频批次的尾帧提取和拼接收到 FFmpeg 退出通知便继续，不再每 50 毫秒查询。已有超时、取消和进程退出确认规则不变。
- 网关重启后在后台集中读取未完成任务凭证，不为每个文件反复切回异步执行线程；原任务编号、最近 256 条和七天保留规则不变。
- 新增模型文件校验回执时先汇集 JSON 写入，再同步和原子替换缓存；完整 SHA-256、签名和路径检查不变。 首次生成 Anima 的 sd.cpp ConvRot 权重缓存时分块转换，打包后的权重、每行比例和 SHA-256 不变；取消不必等一个大矩阵全部处理完。
- 画室与视频页恢复已绑定的原任务时，校验新回执后直接读取进度或成片，不再要求保存同一绑定。 没有收到本任务更新时，详情页约每 15 秒核对一次原状态，其他任务的通知不会推迟核对。 只显示进度的页面接收任务摘要和预览，成片可取时再接收完整配方；需要实时配方的编辑器仍接收完整记录。首次未绑定时只用原请求编号查询，绑定仍须保存成功；不会重提生成。请求身份变化或实际读图失败仍走重新核对。 提交新批次时，只冻结所选目标和当前编辑器需要的目录记录，不复制整套角色与场景库。各张图仍持有自己的完整配方，恢复时不读后来修改的选择。 批次入册只提取实际成图和作品记录使用的字段，不复制整份诊断；执行端记录的参数仍优先于原配方。 批次运行状态没变时，下次轮询仍核对原任务，但不重复进入 SQLite 进度事务；状态改变或取消照常对照修订保存。 浏览器直连 MOSS 会呈现原任务的采样预览，收到成品后以原图为准；预览不进配方。 画布离开视口或标签隐藏时，不解码新的预览；进度仍更新，恢复可见后只取最新一帧。
- 本地任务状态查询只读取进度、提示、节点、预览与已用时间，不再为轮询组装整份模型结果元数据。 实时事件保留同样的进度和终态回执，不为传递或观察同一帧再复制一份完整结果。分片到达时按行接续，只在完整事件到齐后解析，不反复扫描尚未收到的长帧。公开任务详情与远程 Muse 协议不变；原生视频仍显示工作进程真实进度，ComfyUI 视频仍使用相同估算。 单视频页在已有配方后只读取状态摘要；进度随采样更新，状态或配方修订变化时会重新读取完整回执。 旧分镜已接管素材、且原批次仍正常运行时用任务编号读取摘要，不重复保存接收凭证；取消、结束和状态不确定仍从原请求核对。
- 浏览器或桌面工作区无法直接读取原生成图时，可对同一结果地址再按字节读取一次，最多 32 MiB，不重新生成或重新压缩。桌面作品库读取原图也用同样的备用方式。读取被取消、工作区已更换或成片凭证不一致时，不用备用数据覆盖画布；视频仍走原有读取方式。
- 成片已保留但当前画面解码失败时显示“重新读取”，不重新出图。样张高清预览失败则清掉该预览，仍保留已显示的缩略图。
- 作品展墙最多同时预读两张原图。快速掠过多张作品时，额外预读让位；实际打开作品仍直接读取选中的原图，不排在预读之后。
- 作品读取实际解码尺寸纠正比例，仅刷新受影响的卡片与虚拟分组。解码失败仍显示重试入口；已有分组的顺序和行内位置保留。
- 桌面作品展墙先显示已读取的首屏作品，画册与筛选统计在后台核对。只有首屏和目录修订一致后才继续翻页；新的工作区不会显示旧工作区的作品。
- 作品库在没有原生图像组件时，8 位缩略图按行生成，不保留整幅浮点中间图；采样、色彩信息和编码结果不变。现有原生图像组件、已缓存缩略图和其他色深的处理不变。
- 工作进程仍复用共享内存。面向大参考图的映射超过 64 MiB、且连续三次推理仅需不到四分之一容量时，才尝试换成较小映射；失败时沿用旧映射，大小图交替时不反复分配。这影响主机共享缓冲区，不改变显存策略。 大参考图写入共享内存时分块让出执行；上传期间取消不会把未完整准备的任务交给工作进程。大型 RGB 成片收到结束回执后也分块复制；途中取消不交付半张图，不会再次向工作进程发任务。
- Anima 默认使用「自动」。NVIDIA 显卡装得下当前模型、LoRA 和画幅所需的工作空间时，权重直接常驻显卡，连续出图可以复用。空间紧张时按层送入显卡计算，Windows 本地 NTFS 上可从模型文件读取未修改的权重。每张图开始前重新计算预算。空闲 10 秒后，常驻模式释放闲置显存，分层模式也会卸下权重。任务记录的 `nativeRuntime.memoryPolicy` 显示实际使用的模式。也可以手选「常驻」或「分阶段」。
- Krea、Qwen、MOSS、漫画重绘和视频使用 `inference.adapterMemoryPolicy`，默认按层或阶段卸载。Krea、Qwen 和 MOSS 在此模式下可连续出图，空闲 10 秒后将权重卸下显卡。Krea 在系统可提交余量低于 6 GiB 时立即卸载，空闲约 45 秒退出工作进程。进程存活时可以复用受保护的文件映射和最多 64 MiB 的条件编码。
- Qwen、QWEN-Manga、MOSS 和 Wan 2.2 TI2V 5B 选择「分阶段」时，在主 CUDA 显卡上同样会按需保留或释放模型层。在任务记录 `nativeRuntime.memoryScheduling.dynamicBlocks` 中，`blockHits` 是直接复用显存权重的次数，`uploadedBytes` 是成功上传的受管权重总量，`pressureEvictedBytes` 是为应对内存压力而回收的累计字节数。一次计算仍需要装得下当前层及其中间结果。
- Qwen 2.1 首步分别计算各个提示词分支的文字与参考图上下文。后续步骤沿用该分支的位置和注意力掩码，直接处理目标图。BF16 参考图编辑可在首步结束后，将释放的显存留给多步反复读取的权重。VAE 按参考图复用编码，换序时仍按新顺序组合，与提示词共用上述 64 MiB 内存预算。任务记录中的 `qwenPrefixCache.targetOnlyPasses`、`promotedWeightBytes` 和 `referenceLatentHits` 可用于核对这三项调度。
- 多参考图和正负提示词会增大采样所用的键值缓存。Windows 提交余量紧张时，worker 按缺口把部分键值存入输出目录所在磁盘的临时映射文件，读取时沿用原有分层预取。文件随任务释放，进程退出时操作系统也会回收。`qwenPrefixCache.fileBackedBytes` 表示本次采用文件映射的键值字节数。
- Krea 的 worker 空闲 45 秒后退出，MOSS 普通出图为 5 分钟，独立放大为 90 秒，其他图像模型为 10 分钟。本地对话和语音需要显卡时可提前交接。

---

## 8. MiaoMiao Harem MOSS BASE v1.0 / v1.1

新创作默认使用 `moss-miaomiao-base-v1.1`（保留 1.0 历史兼容）。完整组件约 **27.2 GB**，采用 `Euler`、50 步、CFG 3.5、768×1280（宽高为 16 倍数），Shift 固定 5，不使用 Anima LoRA 或 TeaCache。

在支持的 NVIDIA 显卡与 Triton 环境中，常规推理会把 MOSS 前馈层的 BF16 激活运算合并执行。任务记录里的 `mossExecution.fusedActivationCalls` 是本次实际执行次数。使用纯 PyTorch 的 INT8 ConvRot 时，矩阵乘法直接读取权重的转置视图，省去每次投影前的整块复制。

### 模型准备与 INT8 量化导入

- **1.0 原生权重**：从 [Civitai 版本页](https://civitai.com/models/3015023?modelVersionId=3422319) 下载 `miaomiaoHaremMOSS_baseV10_fp16.safetensors` 后在控制室填入本地路径，程序自动校验并拉取 Qwen3.5-9B 编码器、tokenizer 与 FLUX.2 VAE。
- **导入 INT8 主模型**（v1.1 SHA-256 `234e8fa8106bf2ac7f83586feb97054cf6e11a23e7cb2c5adfc808031d27b50b`，v1.0 SHA-256 `8aa2d469b28ea72beb35730b3a00bf0bffbaca03f0419d6f05d390614fe689d9`，需要 `comfy-kitchen==0.2.37` / CUDA 13 算子；停止推理后运行，去掉 `--apply` 先预览）：
  ```powershell
  # 已有 1.0 目录时导入 1.1 INT8 并复用共享组件
  npm run wf -- models:import-moss-int8 --source <1.1_INT8路径> --model-dir <models根/moss-miaomiao-base-v1.1> --model-id moss-miaomiao-base-v1.1 --reuse-from <models根/moss-miaomiao-base-v1.0> --apply

  # 仅导入 INT8 文本编码器 (Qwen3.5-9B W8A8 ConvRot, SHA-256 96064ede0b4caa9b6dd60a9fa868707e7b8ff3ae5347c0bab6bc868b5932f317)
  npm run wf -- models:import-moss-int8 --component text_encoder --source <文本编码INT8路径> --model-dir <现有MOSS目录> --apply
  ```
- **精度与加速选项**：
  - 高级参数「主模型权重」支持 `auto | fp16 | int8`，「文本编码精度」支持 `auto | bf16 | fp8 | int8`（优先复用已安装的 `fla-core==0.6.0` / `flash-linear-attention==0.6.0` Triton 内核）。
  - **Spectrum 预测加速**：默认启用「Spectrum · 快速预测」（窗口增长 `0.5`，前 6 步与末 3 步全算）；可选「ER-SDE · 预览」（25 步、CFG 2.5、完整计算）或「Spectrum · 自适应预测」；可单独对已成图执行 Remacri `1.5× / 2×` 纯像素超分（原图每边 512–1536 px）。
  - **编译加速（`mossCompile`）**：默认关闭，仅编译 DiT 块（配合 `fail_on_recompile` 守卫，offload 模式下不启用）。
  - **布局提示词**：三联画或指定构图使用中心原点 `abs_centralized / yxyx` 或左上原点 `abs / xyxy` 坐标框。编辑布局时，模型专属正向前缀会补在 `summary.caption` 开头。画面上要写的字放在 `items[].text`，编译器会从默认负面词中去掉 `text` 和 `english text`。

---

## 9. MiaoMiao RealSkin Anima 2.9B 1.0

- **模型 ID**：`anima-miaomiao-realskin-2.9b-v1.0`（需先从 [Civitai 发布页](https://civitai.com/models/2026594?modelVersionId=3415563) 登录下载 `miaomiaoRealskin_anima29B10.safetensors`，SHA-256 `1e0ad19711045540570dffd5ecc4a39aeeb5810ac2e4641c1d060d47167f4c46`）。
- **准备与转换**：在「控制室 → 原生引擎」填入文件绝对路径，按 `anima-cosmos29b-v041`（40 层）转换并与 Qwen3-0.6B / VAE 组装（原文件与转换目录合计约 14.6 GB）。
- **默认配方**：`Euler / SGM Uniform`，30 步，CFG `4.0`，画幅 `928×1536`（显式有色皮肤会自动移除默认 `fair skin`）。暂不保证与 28 层角色 LoRA 兼容。
