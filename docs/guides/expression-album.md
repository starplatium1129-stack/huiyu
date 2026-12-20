# 本机表情差分与配音相册

一个配方固定角色、Anima 模型、种子和 LoRA，只替换 2–4 个表情。原图逐张生成并校验保存后，才用同角色已启用的 Irodori 声线合成一句日语。整个过程不会替你安装模型、启动服务、切换默认声线或上传作品。

**Windows 真机端到端 smoke**（在仓库根目录的 PowerShell，装好仓库要求的 Node 24、有本机 Muse 连接权限和对应权重/授权参考音）：

```powershell
npm run wf -- creative:expression-album --run nene-smoke-01 --interactive
```

先显示实际机器编译的两份配方、台词和写入目录，输入屏幕上的确认码才开始消费算力。可直接回车取消，预览没有文件写入。第一次用全新 run ID；同一 ID 再运行会验证并复用已有文件，不代表又跑了一次推理。

**连接与依赖。** 沿用已配置的本机 `HUIYU_CLI_TOKEN` 和可选的 `HUIYU_CLI_PORT`（默认 3211）或回环 `HUIYU_CLI_URL`。密钥不要粘贴到配方或命令参数。使用 PATH 上的原生 `cli-anything-huiyu`；若未进 PATH，将 `HUIYU_WORKFLOW_CLI` 指向已安装的原生 CLI 绝对路径（Windows 常为安装目录的 `Bin\huiyu-cli.exe`，见[安装指南](../../AGENT_INSTALL.md)）。这是仓库侧工作流，不改变免 Node 的独立 CLI 安装包。不支持中转、群聊 scope 或自动改连其他机器。

默认取宁宁、已安装的 `anima-miaomiao-8step-v1.0-sdcpp`、该模型可用的角色默认 LoRA、同一 seed 825，两张表情加一条日语问候。模型、LoRA 或声线不可用即停止。用 `--recipe my-album.json` 改为自己的 JSON，模型/LoRA ID 和配对从原生 CLI 的 `models --model <ID> --character <ID>` 查；声线从 `voice status` 的 Irodori 条目查。MOSS 有独立出图入口，但不接受 Anima 角色 LoRA，因此本配方不把它作为降级替代。

```json
{"character":"nene","modelId":"anima-miaomiao-8step-v1.0-sdcpp","seed":825,"prompt":"solo, portrait, white shirt, daylight","expressions":["gentle smile","surprised expression"],"line":"おかえりなさい。"}
```

**非交互与续跑。** 不加执行开关时只返回 JSON 预览。审核配置、目录、输出和算力消耗后，用完全相同的命令加 `--approve <plan.approval>` 执行。可选的 `loraId` 也必须属于该角色、兼容模型且已安装。身份、目录或配方不符不继续。每次只执行一个模型步骤；调度器接入点在 `YieldHook({from,to,step})`，当前只是让出事件循环，不强制卸载显存，也不承诺抢占其他程序。

- `status:complete` 返回各文件名、原请求编号、字节数、SHA-256 和步骤回执。相册在 `~/.huiyu/creative-workflows/album-<run>/`，可在启动前设定受信的本机目录 `HUIYU_WORKFLOW_HOME`。使用支持 SQLite 锁和硬链接的本机文件系统（如 NTFS），不要放在公共或同步盘。
- `status:paused`：按原 run、配方和 approval 重启。读回执、轮询与取图可安全重试；已完成文件重新验哈希，不覆盖不同内容。相同 run 同时只能有一个执行者。已明确失败/取消的图像，或明确未获槽位的语音，可加 `--retry-step draw-2` 或 `--retry-step voice`，仅为该步取新号，保留旧回执。若图片交付超时，只查原批次，不重发。
- 语音合成接口返回带原请求编号的完整音频，没有按编号取回音频的接口。意外中断后无可信音频回执就停在 `SUBMISSION_UNKNOWN`；`--retry-step` 也不会把未知状态改成失败。不要删除检查点再跑。已落地的作品缺失、被人工修改、存储出错或完整性校验失败时先保留原目录排查。
- 归档是本机独立的 `expression-*.png`、`voice.wav` 与 `album.json`；其中 PNG 可按应用现有的本地图片导入流程选择。Muse 的 `gallery` 接口只读，桌面导入需要其自己的工作区身份，现有图片导入契约不接受 WAV。不会写入桌面作品库/故事册，也不把相册 JSON 冒充可还原的工作区备份。

**MCP。** 可选仓库侧 stdio 工具 `huiyu_expression_album` 与上述 CLI 共用执行器和回执。机主在私有客户端中将命令设为 `node`，参数设为 `["<仓库绝对路径>/scripts/workflow/expression-album.ts","--mcp","--run","nene-smoke-01"]`；需要自选配方时仅在启动参数中附加 `--recipe <绝对路径>`。连接凭据、CLI 路径、输出根目录由宿主环境提供。工具参数 `{}` 只预览；仅当用户确认后才调用 `{"approval":"<完整摘要>"}`，明确失败才附上 `retryStep`。工具调用者不能通过参数换目标、改配方、指定路径或启动任意命令。没有新增 HTTP 协议或写入作品库的远程入口。

不连接主机的契约检查：`node --test scripts/contracts/expression-album.test.ts`。这不是 Windows/GPU 真机验收。
