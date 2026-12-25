# 本机表情差分与配音相册

通过同一份配方固定角色、Anima 模型、种子和 LoRA，批量生成 2–4 张表情差分原图，并用同角色已启用的 Irodori 日语声线合成一句台词，输出到独立的本机相册目录。

## 快速开始

在仓库根目录的 PowerShell 中运行（需已安装 Node 24 并准备好本机模型与声线）：

```powershell
npm run wf -- creative:expression-album --run nene-smoke-01 --interactive
```

命令会先预览编译后的配方、台词和输出目录，输入屏幕确认码后开始执行（直接回车可取消）。使用相同的 `--run` ID 再次运行会直接复用已校验的成品文件。

## 连接与环境配置

- 沿用本机已配置的 `HUIYU_CLI_TOKEN` 和可选的 `HUIYU_CLI_PORT`（默认 `3211`）或回环地址 `HUIYU_CLI_URL`，切勿将密钥写入配方或命令参数。
- 默认调用 PATH 中的 `cli-anything-huiyu`；若未加入 PATH，可通过 `HUIYU_WORKFLOW_CLI` 指定绝对路径（Windows 通常位于安装目录的 `Bin\huiyu-cli.exe`，见[安装指南](../../AGENT_INSTALL.md)）。
- 输出目录默认为 `~/.huiyu/creative-workflows/album-<run>/`，可通过 `HUIYU_WORKFLOW_HOME` 自定义本机目录（建议使用 NTFS 等支持 SQLite 锁与硬链接的本地磁盘）。

## 自定义配方

默认使用宁宁、`anima-miaomiao-8step-v1.0-sdcpp`、对应默认 LoRA 与种子 `825`，生成两张表情与一条日语问候。可通过 `--recipe my-album.json` 指定自定义 JSON（可用原生 CLI 的 `models --model <ID> --character <ID>` 查询模型与 LoRA 搭配，用 `voice status` 查询可用 Irodori 声线）：

```json
{"character":"nene","modelId":"anima-miaomiao-8step-v1.0-sdcpp","seed":825,"prompt":"solo, portrait, white shirt, daylight","expressions":["gentle smile","surprised expression"],"line":"おかえりなさい。"}
```

## 非交互执行与断点续跑

- 不带执行开关时仅输出 JSON 预览；确认无误后附加 `--approve <plan.approval>` 执行。
- 可选字段 `loraId` 须与目标角色和模型兼容且已安装。任务串行执行，调度切换点位于 `YieldHook({from,to,step})`。
- 执行完成后输出 `expression-*.png`、`voice.wav` 与 `album.json`，其中 PNG 可通过应用内的本地图片导入功能导入。
- 中断后按相同的 `--run`、配方和 `--approve` 即可断点续跑；某一步明确失败时，可附加 `--retry-step draw-2` 或 `--retry-step voice` 单独重试该步。

## MCP 接入

可通过 stdio 工具 `huiyu_expression_album` 在私有客户端中调用，配置命令为 `node`，参数为 `["<仓库绝对路径>/scripts/workflow/expression-album.ts","--mcp","--run","nene-smoke-01"]`（需要自定义配方时附加 `--recipe <绝对路径>`）。传入 `{}` 返回预览，确认后传入 `{"approval":"<完整摘要>"}` 执行，单步失败时可附加 `retryStep`。

离线契约测试：`node --test scripts/contracts/expression-album.test.ts`。
