# 绘遇（AI-CG-Studio）AI 智能体无人值守安装与配置手册

> **本手册专门面向 AI 编程/桌面助手编写**（Antigravity、Claude Code、Codex CLI、Cursor、OpenClaw 等）。
> 当用户要求“帮我安装并配置绘遇 / AI-CG-Studio”时，请严格按本协议按阶段推进：**先体检与确认边界，再安装与下模型，最后自动接入 MCP 并看图终验**。

---

## 安全红线与必须确认点（Must-Ask Checkpoints）

在执行下列任意动作前，**必须先用通俗中文向用户说明并等待确认**，严禁跳过或静默代点：

1. **目录与空间确认**：确认桌面程序安装目录（全新安装默认 `C:\Program Files\HUIYU`，升级沿用原位置）以及 AI 模型大文件工作区所在磁盘（通常需要 15–40 GB 空闲空间，强烈建议放在非 C 盘的 SSD）。
2. **UAC 提权弹窗**：Windows 安装程序需要管理员权限，拉起安装器后明确提醒用户在系统弹窗中点击“是”。
3. **大体积模型下载**：原生推理运行库 + 单个底模通常在数 GB 至十几 GB，**必须先跑不带 `--yes` 的预览命令向用户报告精确下载体积与剩余空间**，获得确认后再加 `--yes` 执行。
4. **开启本机连接与修改全局 MCP 配置**：启用本机 Muse 端口（`127.0.0.1:3211`）和写入用户的全局 MCP 配置文件（如 `~/.gemini/config/mcp_config.json`）前先征得用户同意；**严禁将 `HUIYU_CLI_TOKEN` 原文回显到聊天记录或公开日志中**。

---

## Stage 0｜开场询问（3 个关键偏好）

在动手前，用简短 3 个问题与用户对齐（若用户已提前说明则直接跳过）：

1. **模型与资源放哪个盘？**（例如 `D:\AI-Workspace`，建议剩余 ≥30 GB 的 SSD）
2. **想要哪一档能力？**
   - **轻享绘图档（推荐起步，8 GB+ 显存）**：原生推理运行库 + `anima-miaomiao-v1.6`（约 10–15 GB 总空间）
   - **进阶创作档（12–16 GB+ 显存）**：在上述基础上按需增加 MOSS / Krea 2 / PixAI 本地反推
   - **全功能档（16–24 GB+ 显存）**：再按需增加短视频模型（Wan 2.2 / MiniMax H3）与日语语音合成
3. **装完后是否直接把绘遇原生 MCP 接到你当前使用的 AI 助手里？**（推荐开启，接好后可直接对话出图 + 自动看缩略图自检）

---

## Stage 1｜硬件、系统与磁盘体检（只读）

运行以下只读 PowerShell 命令，收集显卡型号、显存、内存与各磁盘剩余空间：

```powershell
$os = Get-CimInstance Win32_OperatingSystem
$gpu = Get-CimInstance Win32_VideoController | Select-Object Name, DriverVersion, @{N='VRAM_GB';E={[math]::Round($_.AdapterRAM/1GB,2)}}
$nvidia = if (Get-Command nvidia-smi -ErrorAction SilentlyContinue) { nvidia-smi --query-gpu=name,memory.total,driver_version --format=csv,noheader } else { "未检测到 nvidia-smi" }
$disks = Get-PSDrive -PSProvider FileSystem | Where-Object { $_.Free -gt 0 } | Select-Object Name, @{N='Free_GB';E={[math]::Round($_.Free/1GB,1)}}
[pscustomobject]@{
  OS = "$($os.Caption) (Build $($os.BuildNumber))"
  RAM_GB = [math]::Round($os.TotalVisibleMemorySize/1MB, 1)
  NvidiaSMI = $nvidia
  GPUs = $gpu
  Disks = $disks
} | ConvertTo-Json -Depth 4
```

### 硬件选档参考

| 检测到的 NVIDIA 显存 | 推荐方案 |
| --- | --- |
| `< 8 GB` 或无独显 | 可正常安装桌面端浏览角色库/离线素材/角色聊天，或连接另一台绘遇/ComfyUI 出图机；本机原生出图受限，提前告知用户 |
| `8–11 GB` | 推荐 **轻享绘图档**：原生运行库 + `anima-miaomiao-v1.6`（开启 TeaCache，使用中小画幅） |
| `12–16 GB` | 推荐 **进阶创作档**：`anima-miaomiao-v1.6` + MOSS / Krea 2 + PixAI 反推 |
| `24 GB+` | 可流畅运行全部图像引擎与短视频模型（Wan 2.2 / MiniMax H3） |

---

## Stage 2｜下载、校验并安装 Windows 桌面端

如果本机已有绘遇（新版入口为安装目录下的 `Bin\huiyu-cli.exe`），先确认用户是要直接配置现有安装还是升级到最新版。

### 2.1 查询 GitHub 最新发行版并下载安装包与校验文件

```powershell
$release = Invoke-RestMethod "https://api.github.com/repos/starplatium1129-stack/huiyu/releases/latest"
$release.tag_name
$release.assets | Select-Object name, size, browser_download_url
```

- 首次安装选择名称包含 **`full`** 的 `.exe` 完整安装包（以及对应的 `.sha256` 校验文件，如存在）。
- 已有安装升级可选对应的升级包或 `full` 包。
- 下载到临时目录（如 `$env:TEMP\huiyu-install`），用 `Get-FileHash -Algorithm SHA256` 核对哈希一致后再启动。

### 2.2 拉起安装程序（需要用户确认 UAC）

先提醒用户：“即将启动绘遇安装程序，请在弹出的 Windows 管理员（UAC）确认框中点击‘是’，并按提示完成安装与首次启动。”然后启动安装包：

```powershell
Start-Process -FilePath "$env:TEMP\huiyu-install\<安装包文件名>.exe" -Wait
```

安装完成并打开绘遇桌面端后，使用随包自带的 CLI 入口（**无需用户单独安装 Node.js 或 Rust**）：

```powershell
$install = (Get-ItemProperty 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\AI-CG-Studio').InstallLocation.Trim('"')
$CLI = Join-Path $install 'Bin\huiyu-cli.exe'
if (-not (Test-Path -LiteralPath $CLI)) { $CLI = Join-Path $install 'gateway\tools\cli-anything-huiyu\cli-anything-huiyu.exe' }
& $CLI --json help mcp
& $CLI --json setup status
```

> 若 `setup status` 返回 `LOCAL_GATEWAY_UNAVAILABLE`，请确认绘遇桌面端窗口已经打开并完成初始化，等待 5 秒后重试（默认自动探测本机 `127.0.0.1:3000–3015`）。

---

## Stage 3｜使用本机 `setup` 子命令配置环境与下载模型

`setup` 子命令**仅限本机 `127.0.0.1` 回环访问**，不依赖 `HUIYU_CLI_TOKEN`，也不对远程中转或群聊开放。

### 3.1 读取完整安装计划（硬件、工作区路径、运行库与可用模型）

```powershell
& $CLI --json setup plan
```

重点检查返回 JSON 中的字段：
- `workspacePath`、`freeBytes`：确认工作区路径与剩余空间是否充足。若用户希望将 AI 工作区改到其他盘，请先引导用户在桌面端「控制室 → 目录设置」切换 AI 工作区并保存后，再重新执行 `setup plan`。
- `supported`、`reasons`、`warnings`：如存在驱动版本过低或磁盘不足，优先告知用户处理。
- `runtime.installed` 与 `models` 列表：确认推荐模型（默认 `anima-miaomiao-v1.6`）的 `installed` 状态和 `requiredBytes`。

### 3.2 预览并一键安装原生推理运行库 + 推荐底模

1. **先做只读预览（不带 `--yes`，零下载）**：
   ```powershell
   & $CLI --json setup prepare --model anima-miaomiao-v1.6
   ```
   把 `runtimeDownloadBytes`、`model.requiredBytes` 和 `freeBytes` 换算成 GB 汇报给用户，确认继续后再执行。
2. **用户确认后正式安装并等待进度完成**：
   ```powershell
   & $CLI --json setup prepare --model anima-miaomiao-v1.6 --yes --wait --timeout 3600
   ```
   - 实时进度会以 NDJSON 形式持续输出到 `stderr`；如需中断可另开命令运行 `& $CLI --json setup cancel`。
   - 也可以拆步执行：`setup runtime --yes --wait` 与 `setup download --model <ID> --yes --wait`。
   - 若网络中断导致失败，已校验文件与 `.part` 断点文件会自动保留，解决代理/网络后重跑同一命令即可续传。

### 3.3 按需安装扩展能力（可选）

- **本地图片反推（PixAI）**：
  ```powershell
  & $CLI --json setup pixai          # 先预览体积
  & $CLI --json setup pixai --yes --wait
  ```
- **其他图像/视频模型**：从 `setup plan` 的 `models` 列表中挑选 ID，同样先预览再下载：
  ```powershell
  & $CLI --json setup download --model <modelId>
  & $CLI --json setup download --model <modelId> --yes --wait
  ```
- **高清立绘（`portraits`）与场景样张（`showcase`）**：引导用户在桌面端首次弹窗或「控制室 → 资源与素材」一键补齐（断网机见 [离线素材指南](docs/guides/offline-resources.md)）。
- **角色 LoRA（务必向用户交代清楚下载来源）**：
  - 绘遇的**首张 Anima 出图不依赖角色 LoRA**；仅在需要特定角色高还原度时按需补齐，放置到 `<workspacePath>\loras\`（原生推理引擎）或 `ComfyUI\models\loras\`（ComfyUI 引擎），文件名必须保持原样。
  - **自训 LoRA（GitHub 直链，可在控制室「推理配置 → 资源准备」下载，也可直接下载放入 `loras\`）**：
    - 绫地宁宁（`L_NENE_V21_ANIMA`）：`ayachi_nene_v21_anima.safetensors`（[huiyu-assets](https://github.com/starplatium1129-stack/huiyu/releases/download/huiyu-assets/ayachi_nene_v21_anima.safetensors)，约 88 MB）
    - 四季夏目（`L_NAT_V21_ANIMA`）：`shiki_natsume_v21_anima.safetensors`（[huiyu-assets](https://github.com/starplatium1129-stack/huiyu/releases/download/huiyu-assets/shiki_natsume_v21_anima.safetensors)，约 88 MB）
    - 祀（`L_SI_ANIMA_BASE_V1`）：`si_arknights_anima_base_r32_v1.safetensors`（[huiyu-assets](https://github.com/starplatium1129-stack/huiyu/releases/download/huiyu-assets/si_arknights_anima_base_r32_v1.safetensors)，约 88 MB）
  - **第三方 LoRA（托管于 Civitai，无法免登录静默拉取，必须提醒用户自行前往下载）**：
    - 终末地角色合集（`L_ENDFIELD_ALL_V1_ANIMA`，覆盖管理员/莱万汀/佩丽卡/洛茜/提弗洛斯/伊冯/庄方宜）：`endfield_all_v3-000012.safetensors`（[Civitai #2935110](https://civitai.com/models/2935110?modelVersionId=3322345)，约 175 MB，**需要登录 Civitai**）
    - 诀 / 李织烟（`L_ARCANE_ANIMA_V2`）：`arcane_anima_v2.safetensors`（[Civitai #2696000](https://civitai.com/models/2696000?modelVersionId=3201375)，约 44 MB，建议强度 `0.95`，**若直链受限请登录 Civitai 在模型页下载**）
  - 若 AI 助手代为安装自训 LoRA，下载后应按 [setup-models.json](runtime-rs/src/control/setup-models.json) 中的 `sha256` 校验完整性；对于 Civitai 第三方 LoRA，**不要替用户绕过登录或验证**，请直接给出上述模型页链接与目标目录，请用户下载放入后再核对检测。
  - 更多说明（含 Krea 2 风格 LoRA 清单）见 [模型与资源配置指南](docs/guides/setup-and-models.md#角色与风格-lora)。

### 3.4 校验并激活原生推理引擎

```powershell
& $CLI --json setup activate --model anima-miaomiao-v1.6 --yes
```

确认返回的 `ok: true` 后，本机原生绘图引擎即已正式启用。

---

## Stage 4｜自动接入原生 MCP Server 并完成出图自检终验

若用户在 Stage 0 同意接入当前 AI 助手（获得 `huiyu_query`、`huiyu_draw`、`huiyu_vision`、`huiyu_media` 四个原生强类型工具 + 多模态缩略图视觉自检）：

### 4.1 开启本机 Muse 连接服务

征得用户同意后执行（本命令仅在本机回环运行；若尚无 64 位密钥会自动生成）：

```powershell
$remote = & $CLI --json setup remote --enable --reveal-key | ConvertFrom-Json
```

- **保密提醒**：只把 `$remote.remoteKey` 直接写入 MCP 配置文件，**不要在聊天回复中打印密钥明文**。
- 如果 `$remote.restartRequired` 为 `true`，提醒用户在桌面端重启一次绘遇，使 `http://127.0.0.1:3211` 开始监听。

### 4.2 写入对应 AI 客户端的 MCP 配置

运行 `& $CLI mcp-config` 可生成按实际安装位置填写的配置模板。新版用 `Bin\huiyu-mcp.exe` 直接启动 stdio 服务，免装 QQ 和系统 Node.js。下方展示全新安装的默认位置，升级或自选目录请以模板为准。

```json
{
  "mcpServers": {
    "huiyu": {
      "command": "C:\\Program Files\\HUIYU\\Bin\\huiyu-mcp.exe",
      "env": {
        "HUIYU_CLI_TOKEN": "<从 setup remote 获取的 64 位密钥>",
        "HUIYU_CLI_AGENT": "<你的助手名，如 antigravity / claude / codex / cursor>"
      }
    }
  }
}
```

常见客户端配置位置（修改前先读取原文件并**保留已有其他 MCP Server**）：
- **Antigravity**：`%USERPROFILE%\.gemini\config\mcp_config.json`（全局生效）
- **Claude Code**：`claude mcp add-json huiyu '<上述 huiyu 对象 JSON>'` 或 `~/.claude.json`
- **Codex CLI**：`%USERPROFILE%\.codex\config.toml`（`[mcp_servers.huiyu]`）
- **Cursor**：`%USERPROFILE%\.cursor\mcp.json`

### 4.3 最终验收（确保真正能画且能看图）

重启桌面端后，按顺序完成 3 项真机验收（临时验证环境变量仅在当前子进程生效）：

1. **连接与健康检查**：
   ```powershell
   & $CLI --json doctor
   & $CLI --json health
   ```
   核对 `reachable: true`、`connected: true`、`modules.image.online: true` 且 `availableModels >= 1`。
2. **语义目录检索验证**：
   ```powershell
   & $CLI --json catalog --kind scene --search "雨夜" --semantic --sort relevance --page-size 3
   ```
3. **试画一张图并走视觉缩略图自检**（若用户同意消耗 ~15–25 秒 GPU 出图）：
   - 先用 `key` 取号，再提交一张轻量 Anima 测试图（如 `sc069` + `--tea-cache on`），完成后用 `job <batchKey> --preview`（或原生 MCP `huiyu_query(action="job", batchKey=..., includePreview=true)`）确认返回 512px JPEG 缩略图且画面正常。

---

## 常见排错速查

| 现象 | 排查与处理 |
| --- | --- |
| `LOCAL_GATEWAY_UNAVAILABLE` | 确认绘遇桌面端正在运行；若默认 3000 端口被占用，应用会自动顺延至 3001–3015，`setup` 会自动扫描，也可用 `--port` 手动指定 |
| `WORKSPACE_CHANGED` | `planId` 与当前工作区或清单版本绑定；重新跑一次 `setup plan` 再重试即可 |
| 模型下载慢或超时 | 检查本机系统代理/网络；已有 `.part` 断点会被自动保留，直接重跑 `--yes --wait` 续传 |
| `CLI_TOKEN_INVALID` / 3211 连不上 | 运行 `setup remote` 检查 `remoteServe` 与 `remoteListening`；若 `restartRequired: true`，重启一次绘遇桌面端即可 |
| 想从源码构建而非安装包 | 请改看 [STARTUP.md](STARTUP.md) 与 [桌面部署指南](docs/desktop-deployment.md) |
