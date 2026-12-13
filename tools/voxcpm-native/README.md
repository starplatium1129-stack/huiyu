# 绘遇 VoxCPM2 原生 C++ CUDA 推理引擎

去 Python 化的 VoxCPM2 常驻 CUDA 推理引擎，直接加载 `model.safetensors`、离线转换并校验后的 `audiovae.safetensors`、角色 LoRA 与 `tokenizer.json`，通过 CUDA Graph 加速自回归单步解码与流式 AudioVAE 解码，经标准输入输出管道提供 48 kHz 流式 PCM 合成与 `reclaim` 显存回收。

## 离线转换与校验 AudioVAE

```powershell
E:\code\2\lora\AI\VoxCPM-env\Scripts\python.exe tools/voxcpm-native/convert_audiovae.py --model-dir E:\code\2\lora\AI\Voice\models\pretrained\VoxCPM2
```

转换会保留原始 312 个张量键名并写入 `audiovae.safetensors` 与 `audiovae.safetensors.manifest.json`（含字节数、SHA-256 与源文件校验信息），回读比对全部张量逐值一致。

## 构建（Windows x64 + CUDA 12.8）

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File tools/voxcpm-native/build.ps1
```

默认输出至 `runtime/tmp/voxcpm-native/huiyu-voxcpm2.exe`（默认 `-Arch 89`，可按显卡架构指定 `80/86/89/90/120`）。

## 运行模式

- 常驻管道模式：`huiyu-voxcpm2.exe --model-dir <VoxCPM2目录> --serve`
  - 标准输入：逐行 UTF-8 JSON，支持 `ping`、`prepare`、`synthesize_stream`、`synthesize`、`reclaim`、`cancel`。
  - 标准输出：JSON 帧头（`\n` 结尾）紧接 `bytes` 字节原始 PCM（48 kHz 单声道 `pcm_s16le`）或 WAV 数据。
- 单次命令行合成：`huiyu-voxcpm2.exe --model-dir <目录> --synthesize --json-file <req.json> --out <out.wav> [--no-cuda-graph]`
- 词元核对：`huiyu-voxcpm2.exe --model-dir <目录> --tokenize --text-stdin`

## 语音调度器接入与回退

`runtime-rs/src/voice/voxcpm_native.rs` 会自动发现原生可执行文件与可校验的 `audiovae.safetensors`。原生就绪时优先使用常驻原生管道；缺少二进制、缺少 `audiovae.safetensors`/清单、启动失败或设置 `AICS_VOXCPM_NATIVE=0` 时，自动回退原 Python `voxcpm-server.py`。
