# 本地模型配置与换机离线指南

新机部署先安装桌面程序和素材包（参阅 [离线素材指南](offline-resources.md)），随后按需配置本地 AI 模型。  
**素材包提供断网浏览；生图、视频、对话、反推和配音需各自的模型与运行环境。**

---

## 1. 交付物与硬件推荐

### 交付物清单
| 能力范围 | 所需准备 | 验证方式 |
|---|---|---|
| **素材浏览** | 桌面安装包 + 完整素材 ZIP | 启动后可断网浏览角色原图、场景卡片、Live2D 与画册 |
| **PixAI 图片反推** | PixAI v1.0 ONNX 权重 + ONNX Runtime | `/api/interrogate/status` 确认就绪，对图片执行反推 |
| **Anima 绘图** | 独立运行库（原生）或 ComfyUI + MiaoMiao 1.6 / Base v1.0 + 编码器与 VAE | 控制室确认状态，`/api/anima/status`，成功生成一张样张 |
| **Krea 2 绘图** | Krea 2 Turbo + Qwen3-VL 4B 编码器 + VAE | `/api/creative/status`，成功生成一张样张 |
| **故事短片** | 原生运行环境、Wan 2.2 A14B 首尾帧模型或 MuseTalk 1.5 对白模型，以及导出用的 FFmpeg 和 ffprobe | 在「分镜视频」生成镜头并播放，桌面工作区可导出 MP4 |
| **本地对话** | llama.cpp 受管环境 + GGUF 权重（或连接已有 Ollama） | 角色房间发送消息并正常收到流式回复 |
| **中日翻译与配音** | GPT-SoVITS 或 VoxCPM2 环境与角色权重，中文转日语时另需 M2M100 | `/api/tts-status`，测试翻译与角色语音播放 |

### 硬件显存分档建议
| 标称显存 | 推荐配置 |
|---|---|
| **无独显 / $\le$ 4 GB** | 云端 API 聊天；生图建议使用轻量或远程服务 |
| **6 – 8 GB** | Anima MiaoMiao 1.6 生图；本地聊天推荐 Qwen3.5 4B Q4_K_M (~2.74 GB) |
| **10 – 12 GB** | Anima 绘图 + 高清修复；本地聊天推荐 Qwen3.5 9B Q4_K_M (~5.68 GB) |
| **16 GB** | 支持 Krea 2 Turbo、Wan 2.2 视频；本地聊天推荐 Qwen3.8 27B IQ3_S |
| **24 GB 及以上** | 全能力支持（MiniMax H3 联合音视频、Qwen3.8 27B Q4_K_M 等） |

---

<a id="windows-原生前置vc-x64-离线安装材料"></a>
## 2. Windows 原生前置：VC++ x64 离线安装材料

> 首次模型准备仅在下载或导入时校验一次完整性，后续启动沿用完成记录而不整库复核；导入已有目录使用单次复制。 准备期间状态查询短暂断开时会重试一次，仍按原编号核对，不重新提交准备。

运行原生组件与模型环境需要 **Microsoft Visual C++ 2015-2022 Redistributable (x64)**。在联网准备机上可通过以下命令准备微软原始安装器：

```powershell
# 下载带有官方 Authenticode 签名的 vc_redist.x64.exe 并生成校验清单
./scripts/maintenance/prepare-offline-prerequisites.ps1 -Out 'D:\HuiyuRelease\prerequisites' -Apply
```
将下载的文件带到目标机器，手动运行安装器并根据提示完成安装（如需重启请重启）。

---

## 3. AI 工作区与目录规范

建议在容量充裕的磁盘（如 `D:\HuiyuAI`）统一放置模型与运行库：

```powershell
$env:AI_WORKSPACE_ROOT = 'D:\HuiyuAI'
```
在桌面端「设置」$\to$「AI 工作区」选择该文件夹并保存生效。

### 推荐目录结构
```text
D:\HuiyuAI\
├─ inference\                  # 原生 Diffusers 运行库与完整模型
│  ├─ models\                  # 完整模型目录（如 anima-base-v1.0）
│  └─ loras\                   # 原生角色与画风 LoRA
├─ ComfyUI\                    # ComfyUI 引擎运行环境
│  └─ models\
│     ├─ diffusion_models\     # MiaoMiao 1.6 / Base v1.0 / Krea 2 / Wan 2.2
│     ├─ text_encoders\        # Qwen 0.6B / Qwen3-VL 4B / UMT5 编码器
│     ├─ vae\                  # 图像与视频 VAE
│     └─ loras\                # 角色 LoRA（如终末地合集、宁宁/夏目）
├─ PixAI\                      # PixAI 图片反推
│  └─ onnx\                    # FP16 ONNX 模型与标签表
├─ Chat\                       # 本地对话（llama.cpp 运行库与 GGUF 模型）
└─ Voice\                      # 角色语音权重与 M2M100 翻译模型
```

---

## 4. 常用模型清单与放置路径

### PixAI 默认图片反推

图片反推使用 **PixAI Tagger v1.0 ONNX FP16**（约 980 MB），与其他原生功能共用 `inference/models/_runners/onnxruntime`。首次使用可在桌面端「图片反推」中一键准备。已有 ONNX 模型和运行库可直接复用。模型会尝试 WebGPU，运行库不支持时使用 CPU，连续空闲 10 分钟后释放。

画室开启「智能精读」后，先在本机运行 PixAI，再按房间当前选择的 ChatGPT 或支持图片输入的聊天 API 补充描述。精读成功时显示实际使用的通道和模型；当前通道未配置、不可用或不接收图片时，只保留 PixAI 结果，不改走其他已登录的服务。旧运行时也只会保留本地结果，需更新后才能跟随房间配置。

反推响应的 `timings` 记录本次请求的服务端耗时（毫秒）：`pixaiMs` 包含本地模型冷加载及反推，`assistImageMs` 是发给精读前的图片准备，`assistVisionMs` 包含房间 AI 的上传与回包。不包含浏览器到绘遇的首次上传；命中缓存时不复用上次的分段耗时。

---

### Anima 图像底模与编码器

公共起步首选 **MiaoMiao Harem Anima 1.6**，其次为 **Anima Base v1.0**。两者底模约 4.18 GB，共用 Qwen 0.6B 编码器与 VAE：

| 放置路径（相对 `ComfyUI/models/`） | 说明 | 来源 |
|---|---|---|
| `diffusion_models/miaomiaoHarem_anima16.safetensors` | 当前默认底模 (4.18 GB) | [Civitai: Anima 1.6](https://civitai.com/models/934764) |
| `diffusion_models/anima-base-v1.0.safetensors` | 官方基础底模 (4.18 GB) | [HuggingFace: Anima](https://huggingface.co/circlestone-labs/Anima) |
| `text_encoders/qwen_3_06b_base.safetensors` | 专用文本编码器 (1.19 GB) | 共用编码器 |
| `vae/qwen_image_vae.safetensors` | 图像 VAE (0.254 GB) | 共用 VAE |

---

### 角色与风格 LoRA

角色 LoRA 的**放置路径**取决于所选引擎：
- **原生推理引擎（推荐）**：`<AI 工作区>\loras\`（可在桌面端「控制室 → 推理配置 → 资源准备」查看并按需下载）
- **ComfyUI 引擎**：`ComfyUI\models\loras\`

| 归属 | 角色 / 范围 | 文件名 | 体积 | 来源 / 下载链接 | 说明 |
|---|---|---|---|---|---|
| **自训** | **绫地宁宁** (`L_NENE_V21_ANIMA`) | `ayachi_nene_v21_anima.safetensors` | ~88 MB | [huiyu-assets](https://github.com/starplatium1129-stack/huiyu/releases/tag/huiyu-assets)（[直链](https://github.com/starplatium1129-stack/huiyu/releases/download/huiyu-assets/ayachi_nene_v21_anima.safetensors)） | 官方训练 Anima v21，适用 Anima 2B 底模 |
| **自训** | **四季夏目** (`L_NAT_V21_ANIMA`) | `shiki_natsume_v21_anima.safetensors` | ~88 MB | [huiyu-assets](https://github.com/starplatium1129-stack/huiyu/releases/tag/huiyu-assets)（[直链](https://github.com/starplatium1129-stack/huiyu/releases/download/huiyu-assets/shiki_natsume_v21_anima.safetensors)） | 官方训练 Anima v21，适用 Anima 2B 底模 |
| **自训** | **祀** (`L_SI_ANIMA_BASE_V1`) | `si_arknights_anima_base_r32_v1.safetensors` | ~88 MB | [huiyu-assets](https://github.com/starplatium1129-stack/huiyu/releases/tag/huiyu-assets)（[直链](https://github.com/starplatium1129-stack/huiyu/releases/download/huiyu-assets/si_arknights_anima_base_r32_v1.safetensors)） | 官方训练 Anima Base LoRA v1，建议强度 `0.8` |
| **第三方** | **终末地角色合集** (`L_ENDFIELD_ALL_V1_ANIMA`) | `endfield_all_v3-000012.safetensors` | ~175 MB | [Civitai #2935110](https://civitai.com/models/2935110?modelVersionId=3322345) | wwyhahaha 制作，覆盖管理员、莱万汀、佩丽卡、洛茜、提弗洛斯、伊冯、庄方宜；**需登录 Civitai 下载** |
| **第三方** | **诀 / 李织烟** (`L_ARCANE_ANIMA_V2`) | `arcane_anima_v2.safetensors` | ~44 MB | [Civitai #2696000](https://civitai.com/models/2696000?modelVersionId=3201375) | 第三方角色 LoRA v2，建议强度 `0.95`；**若直链受限请登录 Civitai 在模型页手动下载** |

> [!TIP]
> - 完整 SHA-256 校验值与下载接口见 [setup-models.json](../../runtime-rs/src/control/setup-models.json)；Krea 2 风格 LoRA 清单与 HuggingFace 下载源见 [managed-image-resources.json](../../tools/inference/managed-image-resources.json)。
> - 第三方 Civitai LoRA 需手动放入上述 `loras\` 目录（保持文件名不变）后重启检测，或在控制室「推理配置 → 资源准备」里核对来源并完成校验。
> - 其余未单独列出的角色无需角色 LoRA，直接使用 Anima 底模原生生成即可；如有自备 LoRA，也可通过专业模式的自定义 LoRA 登记功能导入。

---

### Krea 2 与视频模型（按需配置）

- **Krea 2 Turbo**（约 18.23 GB 三件套）：
  - `diffusion_models/krea2_turbo_fp8_scaled.safetensors` (13.14 GB)
  - `text_encoders/qwen3-vl-4b-heretic_fp8_e4m3fn.safetensors` (4.83 GB)
  - `vae/qwen_image_vae.safetensors` (0.254 GB，与 Anima 共用)
- **Wan 2.2 TI2V 5B 文生视频**（约 18.14 GB 三件套）：
  - `diffusion_models/wan2.2_ti2v_5B_fp16.safetensors`
  - `text_encoders/umt5_xxl_fp8_e4m3fn_scaled.safetensors`
  - `vae/wan2.2_vae.safetensors`
- **MiniMax H3 联合音视频**：六文件全套约 43.99 GB，可通过 `npm run wf -- models:download-h3 --models-root "D:\HuiyuAI\ComfyUI\models"` 校验下载。
- **MiniMax H3 参考图生视频**：在控制室启用原生视频引擎并准备 **MiniMax H3 · 参考图**。如果 ComfyUI 模型目录已有对应权重，准备流程会校验并导入原生模型目录。在「AI 视频创作 → 参考图生视频」选择该模型，添加参考图并生成。导入 Ref2VA 的 4 步 Turbo 权重后，自动采样会使用 4 步，高级设置仍可手动选择 20 步。使用 ComfyUI 引擎时，可在同一下载命令末尾加 `--ref2va`，并启用 MiniMax H3 T8 节点。

已导入原生 H3 INT8 ConvRot 主干的桌面端，可加装 **pi-H3 DWD 两步加速**。在源码根目录运行以下命令，将示例路径换成控制室显示的 AI 工作区。已有官方适配器时，第二条命令的 `--accelerators` 可直接指向文件所在目录。

```powershell
npm run wf -- models:download-h3 --models-root "D:\HuiyuAI\ComfyUI\models" --dwd
& "D:\HuiyuAI\ComfyUI\venv\Scripts\python.exe" -I -B tools/inference/import_h3.py --accelerators "D:\HuiyuAI\ComfyUI\models\loras" --models-root "D:\HuiyuAI\inference\models" --apply
```

权重通过大小和 SHA-256 校验后，导入器会写入 `minimax-h3/accelerators/dwd.receipt`。在视频工作台重新检测，新建单镜头和批量分镜默认选用 2 步 DWD。也可手动切回已装的 4/8 步 Turbo 和原版解码器或 LightVAE。DWD 支持普通注意力和 Sol，SLA 与融合版权重各自需要四步配方。[官方权重与许可证](https://huggingface.co/Lakonik/pi-H3) · [官方 INT8 ConvRot 工作流](https://github.com/Lakonik/ComfyUI-piFlow/blob/4355cc47944e3dbfb175d5f4be3f5af0cfdc08f1/docs/piH3.md)

该版 safetensors 将 rank 64 的 FP16 LoRA、最后四个主干块的替换权重和 DWD 像素头放在同一文件里。量化线性层使用 INT8 ConvRot 和 FP32 缩放系数。像素头包含 FP16 的 `dwd_norm_out.linear`、`dwd_pixel_refiner.feature_expand`、`first_frame_proj_out` 和 `proj_out`。文件名、字节数、SHA-256 和固定版本下载地址见[原生模型清单](../../tools/inference/adapter-models.json)。

两步配方的原始时间网格为 `[0.93, 0.34875, 0]`。对每个网格点 r 计算 σ = sr / (1 + (s − 1)r)，视频 s = 12，音频 s = 3。主干在 t = 1 − σ 处预测朝向成品的速度，每一步按相邻 σ 的差值做 Euler 更新。第二步的目标画面特征直接投影为 RGB，按上游通道均值和标准差还原至 [−1, 1]，再转为 RGB24 编码。纯文本模式跳过整个 Video VAE；单首帧与首尾帧模式仅加载它的编码器。三种模式均通过 Audio VAE 输出 32 kHz 双声道，24 fps 下 5 秒档为 124 帧，10 秒档为 243 帧。显式选择 Sol 需要 CUDA 内核和至少 12,288 个有效序列行。[上游采样与工作流](https://github.com/Lakonik/ComfyUI-piFlow/blob/4355cc47944e3dbfb175d5f4be3f5af0cfdc08f1/workflows/pi-H3-DWD.json)

---

### 原生关键帧工坊

从「更多 → 创作工具 → 创作项目」进入。在控制室选择本机原生绘图。工坊支持 FLUX.1 Kontext dev Q4_K_M 和 MiniMax H3-Image Q4_K_M。

在控制室的本机原生模型准备面板选择所需模型并准备原生核心。两种模型共约 39.6 GiB 权重，另需 sd.cpp 执行器。编码器与 VAE 位于 `_shared`，执行器位于 `_runners/sd-cpp`。准备完成后点击工坊的「重新检测」。

导入角色、场景原图并依次点击「用作参考」。填写共同的编辑指令，可在变化栏按行追加不同的表情或镜头描述。选择目标镜头后点击候选下的「用作首帧」或「用作尾帧」。镜头绑定的是选中素材的具体版本，追加新版后可单独替换其中一帧。

### 用分镜生成原生 Wan 视频

在首页「故事短片」下点击「开始创作」，或在「创作项目」打开「分镜视频」。默认模板使用首尾两张图，也可以只用首帧。选好镜头、运镜、动态幅度、分辨率和时长即可提交。锁定种子会将该数值和本次使用的素材版本一起保存。旧版工作区也会将这个模板直接送入原生推理。

在控制室的本机原生视频模型准备面板选择 Wan 2.2 A14B GGUF（`wan2.2-i2v-a14b-gguf`）并准备原生核心。模型包含两个 LightX2V 蒸馏专家（Q4_K_M）、UMT5 和 VAE。高噪、低噪专家都已包含对应的蒸馏权重。

16 GB 显卡可先选 480p、2 秒和快速档。两个专家合计采样 4 步，画质档用 8 步。每段视频都分块解码。两个尺寸档按画幅输出，横屏 16:9 的 480p 为 832×480。分镜首尾帧会按视频画幅居中裁切。

在桌面工作区选中多个镜头后，可以为缺帧指定同一组角色、场景参考图和各帧指令。整批先补齐缺帧，再切换到 Wan。暂停队列会让当前镜头跑完，取消会中止指定镜头。可离开项目页面，完成的片段会写回镜头历史和素材库。遇到内存不足，队列会保留种子、时长和采样步数，缩小解码分块，自动重试一次。720p 会降到短边 480 像素，镜头记录显示实际尺寸。

自定义模板使用本地运行目录 `workflows/studio-video/*.json`，每个文件放一个模板。下例保留首尾帧，新任务选「标准」时使用 8 步。每次提交保存模板版本、摘要、种子和输入版本。

```json
{
  "id": "dialogue-cutaway",
  "version": 1,
  "label": "静候反应镜头",
  "mode": "first-last",
  "modelId": "wan2.2-i2v-a14b-gguf",
  "steps": { "fast": 4, "standard": 8, "quality": 8 },
  "tiledVae": true,
  "defaultPrompt": "人物停顿片刻，视线缓缓转向画外。"
}
```

### 角色对白与整片导出

在「创作项目」导入角色图和 PCM WAV，在分镜中绑定首帧和配音，选择「角色对白」。一个镜头使用一段最长 15 秒的配音。MuseTalk 按语音生成嘴型和口周小动作，输出为 25 帧/秒。对于唇线与口腔颜色清楚的插画，绘遇会使用原画的线条颜色绘制嘴型。正面、单人且嘴部清晰的参考图更容易定位人脸。角色走动、转身或需要运镜的镜头可以继续选 Wan。

在源码根目录或桌面版安装目录按需准备模型。把路径换成控制室显示的原生模型目录。

```powershell
python -I -B tools/inference/prepare_musetalk.py --models-root "D:\HuiyuAI\inference\models"
python -I -B tools/inference/studio_export_assets.py --models-root "D:\HuiyuAI\inference\models"
```

第一条准备对白模型及共用的 Whisper 和 VAE，第二条准备 Real-ESRGAN AnimeVideo 和 RIFE 增强组件。普通拼接需要在桌面进程的环境中可以找到 `ffmpeg` 和 `ffprobe`。两项增强都在 CPU 上运行。超分将宽高各放大两倍，插帧将帧率加倍，按镜头分别处理以保留切镜点。缺少 RIFE 时，插帧采用 FFmpeg 的运动补偿。

视频和分镜草稿在刷新或关闭前会补一次尚在等待的保存；保存回执未确认时会提示先别离开。

修改某个镜头的首帧、配音或设置后，可以只返工这一镜。新片生成成功且镜头仍是提交时的版本时自动替换。历史里仍可选用旧片段。桌面导出会锁定所选各镜头的当前片段、顺序和配音版本，导出期间可继续编辑。视频参数相同且关闭增强时直接复制视频流，参数混合时按首镜的画幅和帧率对齐，保留原比例。选用分镜配音时会补齐静音或裁到镜头末尾。没有另配语音的镜头保留片内原声。 导出保存前仍完整解码核验成片和音轨，直接使用这次解码得到的实际帧数，避免重复解码视频；工具未报告最终帧数时仍会独立数帧。 桌面端另存已导出的整片时，不把整个文件读入网页；保存前会校验原件，取消或失败不写出半成品，不覆盖已有文件。播放读取仍会在持续收到数据时保持连接。

### 翻译与角色语音

- **M2M100 418M 翻译模型**：CPU 推理，约 1.94 GB。放置于 `Voice/models/translation/m2m100_418m`。
- **角色配音**：支持 **VoxCPM2**（基座 + 角色 LoRA，推荐主力）与 **GPT-SoVITS**（角色双权重 `.ckpt` / `.pth` + 参考音频）。
- **日语直配**时，AI 先给日语台词，再给中文显示文本。等待回复时会在资源允许的情况下提前加载声线，直接用日语合成。只在需要把中文转成日语时加载翻译模型。
- **播放方式**。VoxCPM2 和本机 GPT-SoVITS 支持 PCM 分片播放。若本机 GPT-SoVITS 版本不兼容，可在启动前设置 `AICS_GPT_SOVITS_STREAMING=0`，使用整句播放。HTTP 配音和工作室导出保留完整音频。
- **状态短暂中断**：网络超时或状态返回无法解析时，正在朗读的一轮保持原播放模式；状态未确认前不启动新一轮。确认引擎离线、关闭、权限失效或切换服务后，停止这一轮剩余语音。
- **朗读内容**：流式回复先剥离代码块和隐藏状态，再分段送入翻译和合成；代码块之后的正常对白仍会朗读。
- **宁宁 & 夏目官方自训语音包**（固定托管于 [huiyu-assets](https://github.com/starplatium1129-stack/huiyu/releases/tag/huiyu-assets)，内置相对路径 `profiles.json` 与 6 情绪参考音频）：
  - [VoxCPM2 v17 语音包](https://github.com/starplatium1129-stack/huiyu/releases/download/huiyu-assets/huiyu-voice-nene-natsume-voxcpm2-v17.zip)（约 142 MB，推荐）
  - [GPT-SoVITS v16 语音包](https://github.com/starplatium1129-stack/huiyu/releases/download/huiyu-assets/huiyu-voice-nene-natsume-gpt-sovits-v16.zip)（约 593 MB，备用引擎）
  - 下载解压后，在桌面端「控制室」$\to$「语音设置」$\to$「本机角色语音」选择解压目录并点击「导入并启用」即可自动识别双角色声线与参考音。

---

### 外置 Live2D 立绘

在桌面版角色舞台打开「角色设置 → 外置 Live2D 工作室」。选择「导入文件夹」或「已导入角色」，加载预览后按需切换口型、眨眼、表情与动作或视线。切换工具会结束上一项测试，不会修改已保存的校准。「草稿、配置与诊断」保留草稿恢复和版本回退；草稿不包含模型文件。

外置工作室使用完整的 Cubism 3 模型文件夹，与「Anime 2.5D」的 PSD／Iki 导入独立，不替换原有模型。本机模型与校准不会因为切换预览工具而外发。导入时每个模型文件只算一次完整 SHA-256；保存校准前仍会检查文件是否有变化。

### Banana 3 分层立绘导入（Iki 2.5D）

参考 [LangCore 拆件流程](https://github.com/Misakago/langcore-live2d-studio/blob/main/.agents/skills/nb3-live2d-studio/references/nb3-part-decomposition.md)，从同一张正面母版分批拆件，先补全被遮挡的底层，再去底、对齐、回叠验收。下一次生成各部件时可沿用这条提示词：以附图为唯一母版，只保留指定部件并补画转动会露出的区域；保持原图画布、位置、大小、线条和光影，不重画其余部分，不添加文字或辅助线。

在角色设置的「Iki 2.5D 立绘」选择「导入 Banana 3 拆件包」，选含 `rig.json` 和同级 `parts/` 的文件夹。清单使用 `canvasWidth`、`canvasHeight` 和 `parts`，部件以 `id`、`src`、`zIndex` 和 `bounds: { x, y, w, h }` 定位；PNG 的像素尺寸须与对应包围框一致。先准备 `face_base`、`eye_L_sclera`、`eye_R_sclera`、`mouth_closed`，其余按角色需求增加。L/R 指角色本人的左右。导入仅在本机处理，不请求 Banana 3 或上传素材。 图集 PNG 采用异步编码，减少大拆件包导入时的界面卡顿。

每张 PNG 保持独立，支持原示范的 47 个部件，按清单顺序合成并读取支点、网格密度及单层遮罩。导入后在 Iki 预览中试摇头、歪头、眨眼和口型，发丝、衣饰与手臂有多段摆动和待机弹簧；星星眼、嘟嘴按拆件提供。物理是在 Iki 内重新实现，不复刻原版着色器、手工形变曲线或数值。需逐层精调的模型仍可走 Iki 编辑器；Cubism 工作室不变。

开启减少动态效果时，Iki 保留当前静止姿势。调整窗口尺寸或缩放倍率只重绘一帧，不会重新开启持续动画。 桌面电池模式下，立绘只跟随约 30 次/秒的动作更新重绘，接通电源后恢复正常刷新；拆件和物理不变。

## 5. 模型环境体检

在维护终端执行体检命令核对模型与依赖完整性：

```powershell
# 检查模型文件与路径状态
npm run wf -- models:check-environment --json

# 逐字节核对已知模型哈希（会产生磁盘读取）
npm run wf -- models:check-environment --json --verify-hashes
```

---

## 6. 房间 API 连接

在角色房间打开「对话设置」$\to$「配置 API」，可接入外部云端模型或本机兼容服务：

### 常见服务商预设
| 服务商 | 默认 Base URL | 推荐模型 | 说明 |
|---|---|---|---|
| **DeepSeek** | `https://api.deepseek.com` | `deepseek-flash`, `deepseek-v4-pro` | 性价比高，角色聊天请关闭深度思考 |
| **OpenAI** | `https://api.openai.com/v1` | `gpt-6-luna` | 支持原生工具调用 |
| **Google Gemini** | `https://generativelanguage.googleapis.com/v1beta/openai` | `gemini-3.8-flash` | 未开通计费项目可享受免费额度 |
| **OpenRouter** | `https://openrouter.ai/api/v1` | `openrouter/free` | 新配置默认筛选可用免充值模型 |
| **Groq** | `https://api.groq.com/openai/v1` | `openai/gpt-oss-20b` | 极速推理，Free 账户免充值额度 |
| **通义千问 / 百炼** | `https://dashscope.aliyuncs.com/compatible-mode/v1` | `qwen3.8-flash`, `qwen3.7-plus` | 阿里云官方兼容端点 |
| **Kimi** | `https://api.moonshot.cn/v1` | `kimi-k2.6` | 官方 OpenAI 兼容接口 |

使用 OpenAI 的房间工具或联网检索时，选表中的 `gpt-6-luna` 预设。绘遇房间目前通过 Chat Completions 发送请求，而 GPT‑6.2 Astra 的工具调用需要 Responses API。手动填写 `gpt-6.2-astra` 时，请关闭「房间工具」和「联网检索」。[OpenAI 官方接入说明](https://developers.openai.com/api/docs/guides/latest-model?model=gpt-6.2-astra#migration-quickstart)

### 本机连接选项
- **ChatGPT 订阅额度（Sign in with ChatGPT）**：在角色房间的聊天设置中选择「ChatGPT」，点击 **Continue with ChatGPT**，在系统浏览器完成授权。绘遇会列出该账号可用的模型，使用订阅额度处理聊天，并支持切换账号、房间工具与联网检索。额度到顶时会暂停发送，可打开「管理用量」，确认后点「恢复发送」。凭据由本机网关保存，Windows 上使用 DPAPI 加密。使用条款和预览限制见 [OpenAI 接入说明](https://developers.openai.com/siwc/token-sharing-open-source)。
- **绘遇受管 llama.cpp**：在控制室直接一键准备，免手动配置端口或密钥。
- **已有 Ollama**：服务默认运行在 `http://127.0.0.1:11434/v1`，无需填 Key。
- **已有 LM Studio**：在 Developer 页面启动服务，默认 `http://127.0.0.1:1234/v1`。
- **本地千问（SC117 低拒答版，128K）**。在「角色房间 → 聊天设置 → 聊天模型」选择「本地千问」，再点「启动本地千问」。绘遇会记住模型选择，只有手动启动才会加载它。做本地生图前可在同一处点「停止并释放显存」，或到控制室点「绘图优先」释放空闲的千问。这两个操作都作用于与 DeepSeek Harness 共用的 `harness-sc117-compact-128k` 模型进程，正在回复时请等它完成。每轮带入的聊天记录可在酒馆的「上下文预算」里调整。

> [!NOTE]
> - 协议统一采用标准 OpenAI-compatible **Chat Completions + SSE** 流式传输。
> - 桌面端密钥保存在系统 Windows 凭据管理器中，安全隔离，不会明文泄露或写入配置文件。
