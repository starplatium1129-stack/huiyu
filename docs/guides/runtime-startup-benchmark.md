# 网关启动基准（不用模型或 Python）

先运行 `npm run build`，编译待测 Rust 网关。用**同一构建配置、同一台机器和同一份完整输入**比较。下面的路径由调用方指定，输出是 JSON；只测一版可省略 `--candidate`。

```sh
node scripts/maintenance/benchmark-runtime-startup.ts --baseline /path/to/old/huiyu-runtime --candidate /path/to/new/huiyu-runtime --app-root /path/to/built/huiyu --mode source --rounds 3 > source.json
```

默认向子进程开启分段计时；加 `--no-trace` 就按原版默认配置复测，并验证没有诊断输出。

加 `--chromium /path/to/chrome` 才会验证首屏和聊天输入。浏览器不需要额外的 Node 依赖；不会发消息、下载模型或提交生成任务。若要测打包路径，用 `--mode packaged` 和**已暂存的应用资源根目录**（含完整的 `data`；测界面时还需匹配的 `dist` 和 `assets`）。直接给一份源码目录再设置 packaged 不能代表安装版。此工具不等于 Windows 安装、Tauri/WebView2 窗口或真实推理验收。

- 每轮先做私有副本，每版独立创建一个空工作区。先跑 `fresh`，待子进程确认关闭再对同一资料跑 `reopened`。两版按 AB、BA 交替。没有清空操作系统文件缓存；对副本核对摘要还会预读输入。这里的“首次”是首次建库，不是冷盘。请使用静止的公开/打包资源目录，不要传用户工作区。
- 父进程使用一个单调时钟。由 `spawn()` 调用前算起，`candidateMs` 到收到候选就绪行；`authenticatedMs` 到首次健康身份确认。`challengeMs` 是该请求本身，已包含在后一指标内。无身份确认或数据准备降级时，不接受样本。
- 启用界面验证时用独立、已启动的无 GPU Chromium；首次引导已标为看过，每次网关重启都用新浏览器资料。`homeActionMs` 到真实鼠标点击切换首页角色且界面已响应；`firstRoomDraftMs` 从随后键盘激活所选角色的房间卡片（应用内导航）到输入框实际接收草稿；`spawnToRoomDraftMs` 从进程启动累计。后两项不含任何模型回复。未测浏览器进程创建、系统窗口显示、首图或首音。
- 随后实读同一份 `/data/characters.json`（identity 编码），核对 GET 正文摘要、HEAD 空响应和相同 ETag、条件 GET 304 无正文。这三项是端到端客户端耗时，包括目录投影、HTTP 与读取；不能把它们当作维护读屏障本身的开销，亦没有模拟慢客户端。
- `gatewayPeakKiB` 是 Linux 网关进程从启动至读请求完成的 VmHWM，不是系统整体页缓存、浏览器/子进程或 GPU 的峰值；不支持时是 null。JSON 保留每次原始读数与输入/二进制摘要；比较同模式和同开关，报告中位数与样本数，不以三次测量声称 P95 达标。若一次校验失败，进程非零退出并返回 `complete: false`、此前完整行和失败样本已有的网关计时；不要把未完成的 UI 计为成功。耗时不相加，也不是 CI 速度断言。
- 独立使用网关时，设置 `HUIYU_TRACE_STARTUP=1` 可在 stderr 获得一条 `startupTiming` v1 记录；不设置就不打印。只有固定阶段名、μs 耗时、源码/打包模式、聚合成功标志；不含路径、提示词或密钥，不写入资料库。阶段连续、互不重叠。计时从 Rust 启动函数入口到输出候选就绪（不含 OS 加载和 Tokio 初始化），并非首屏可用。工作区打开包含其同步恢复；`taskRuntimeAndRestoreScheduled` 表示已调度后台恢复，不表示恢复完成。`backgroundLaunch` 只含启动任务和等待远程监听初始化，不表示服务全就绪。
