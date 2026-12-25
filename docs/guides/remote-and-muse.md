# 远程出图、Muse 助手与手机聊天协议

本指南介绍如何通过 **Cloudflare 中转**、**Tailscale 私网** 或 **专用虚拟机协议** 连接外部 AI 助手（如 Muse）实现远程出图、桌面收信与 QQ 消息收发。

> [!NOTE]
> - 桌面端「另一台绘遇」点对点原生绘图连接见 [独立推理指南](independent-inference.md#在另一台绘遇上使用原生绘图)。
> - 微信群卡片见 [Muse 微信群卡片](../../tools/muse-wechat-card/README.md)。

---

## 1. 远程出图与素材查询

### 开通与连接

1. 在出图机「控制室 → 绘图与模型 → 原生绘图」开启 **允许连接** 并保存。
2. 在项目根目录运行 Cloudflare Worker 配置脚本并登录个人账号（首次需选定 `workers.dev` 子域名）：
   ```powershell
   .\tools\muse-relay\setup.ps1
   # 仅复制已有 X-Token：
   .\tools\muse-relay\setup.ps1 -CopyToken
   ```
3. 在控制室「Muse 远程出图」查看中转 HTTPS 根地址与 `X-Token`（更换配置后需重启绘遇）。

**接入须知：**
- **请求头**：所有 API 请求均带 `X-Token`，并发送明确应用标识（如 `User-Agent: Huiyu-Muse/1.0`；Cloudflare 会以 `403/1010` 拦截默认 `Python-urllib`）。
- **缓存与限额**　中转原图最多保留 **48 小时**，单张上限 **32 MiB**，总容量 **512 MiB**。空间不足时先清理过期或损坏的记录，再按完成顺序从最早的原图开始淘汰。正在传输且未过期的图片保留原有容量，若仍放不下新图则返回 `storageFull`（HTTP 507）。桌面端任务记录保留约 7 天，本地缓存上限 2 GiB。Cloudflare 免费套餐受官方每日额度限制。

### 核心 API 速查

桌面安装目录的 `Bin` 里有 `huiyu-cli.exe` 和 `huiyu-mcp.exe`，两者共用随包运行环境，无需安装 QQ。可在安装目录执行 `.\Bin\huiyu-cli.exe mcp-config` 生成当前路径的 MCP 配置模板。它不读取连接密钥，也不会修改助手配置。要在当前 PowerShell 窗口直接运行命令，可在安装目录执行 `$env:Path = "$(Join-Path $PWD 'Bin');$env:Path"`。

Muse 和其他助手可使用 `cli-anything-huiyu` 统一操作远程绘图、图像反推、独立放大、短视频、语音、桌面与 QQ 通道、以及只读健康与作品册查询。原创角色与单图编译预览已内置于当前 Rust CLI（`1.2.0`）。HTTPS 中转使用 `HUIYU_CLI_URL` 和 `MUSE_TOKEN`，任务通过 `batchKey` 交接。用 `--json errors <batchKey>` 查询生成与交付错误。只支持 HTTP 的助手可直接使用下表接口。

| 用途 | 路径与方法 | 关键参数与说明 |
| --- | --- | --- |
| 接口说明与流转 | `GET /` | 返回 `resultFlow`（轮询地址、下载条件、响应类型） |
| 连通与完整文档 | `GET /api/muse/connection`<br>`GET /api/muse/guide`<br>`GET /api/muse/health` | 查看出图机在线状态、中转存储和连接器能力、完整协议手册或只读全机模块健康摘要 |
| 查询目录与模型 | `GET /api/muse/catalog`<br>`GET /api/muse/options` | 目录支持 `kind`（`media`/`character`/`outfit`/`scene`/`blueprint`）、`search`、`character`、`rating`、`pageSize=500`；`options` 查已装模型（含 `keyframe`/`manga-screen`）、LoRA 与 `standaloneUpscale` |
| 服装详情 | `GET /api/muse/catalog/outfit/{id}` | 如 `/studio/natsume-maid`，返回 `tokens` 与 `compatibleModels` |
| 参考图查重与上传 | `POST /api/muse/inputs/lookup`<br>`POST /api/{family}/images/raw` | 先传 ≤16 个小写 SHA-256 查复用（直连与中转均支持）；未命中再按 `anima`/`creative`/`moss`/`qwen`/`keyframe`/`manga` 原始二进制上传（≤16 MiB，**仅本机/Tailscale 直连支持**；中转场景下反推/放大/视频素材请用各自 Base64 JSON 通道） |
| 提交单张任务 | `POST /api/muse/jobs` | 传目录 `id`、自定义 `prompt`、MOSS `layout` 或 `manga-screen` `initImage` + 新 `requestKey`；支持图生图/蒙版/参考图、`styleLoraId`、加速与高清放大参数 |
| 只读编译预览 | `POST /api/muse/jobs/preview` | 使用单图提交参数，省略 `requestKey`。返回 `modelId`、`family`、`width`、`height`、`prompt`、`negative` 等编译结果。走查询限流，无排队和任务记录 |
| 提交批量任务 | `POST /api/muse/batches` | 传 `ids` 或 `items` 数组（单项 ≤ 8 张，整批 ≤ 16 张）；顶层通用与进阶参数可由单项覆盖 |
| 独立图像放大 | `POST /api/muse/upscale` | `202` 异步批次队列；传 `initImage` 或 `imageBase64`（≤8 MiB）及 `upscaler`（`remacri`/`ultrasharp`）、`scale`（1.1–3.0） |
| 远程图像反推 | `GET /api/muse/interrogate/status`<br>`POST /api/muse/interrogate` | 直连 raw（≤20 MiB）或中转 Base64 JSON（≤8 MiB）；支持 `mode`（`tag`/`caption`）、`threshold`、`assist`、`subjectMode`（`free`/`bound`）、`layout`、`noCache`（默认启用内存+本地 SQLite 14 天结果缓存，仅缓存成功结果，命中返回 `cacheHit: true`） |
| 查询进度 / 取消 | `GET /api/muse/batches/{batchKey}`<br>`DELETE <cancelPath>` | 查看每项 `status`、`progress`、`resultUrl`；取消整批或单张 |
| 查看成图缩略图 | `GET /api/muse/preview/batch/{batchKey}`<br>`GET /api/muse/gallery/{id}/preview` | 只读 JPEG/WebP 缩略图，返回 Base64 `data` 和原图校验信息。批次可传 `item`（从 1 开始），作品可传 `idType`（`string`/`number`）。 |
| 队列与恢复 | `GET /api/muse/queue`<br>`GET /api/muse/jobs` | 查排队；按 `since` / `nextBefore` / `agent` / `status` 找回近期单图或批次 |

历史查询先按所有者和时间分别读取单图、批次的当页编号，再加载该页配方；沿原游标翻页的排序不变。

多项批次的状态返回每张图的交付字段（含原图 URL、字节数和 SHA-256），不读取完整配方或实时预览；单项批次仍附完整 `job`。中转按任务编号查询某一张图时，只更新这一张的交付状态，不因查询而重新搬运同批其他原图；整批查询与自动收图不变。批次成图缩略图使用上表的专用接口。 CLI 并发取原图时按字节范围写入临时文件，再统一校验和发布；某个范围失败会先停止同一轮下载，再按既有规则续取。

- **目录默认配方**：支持 `anima-miaomiao-v1.6`（默认）、`moss-miaomiao-base-v1.0`、`moss-miaomiao-base-v1.1` 及 `krea2-turbo` / `krea2-raw`（动态编译英文自然语言配方并支持 `styleLoraId`，以本机已安装版本为准）。
- **1–5 人多角色混搭同框（`cast` / `interaction` / `formation`）**：`POST /api/muse/jobs` 、`POST /api/muse/jobs/preview` 和 `POST /api/muse/batches` 支持传 `cast` 数组（1–5 项，每项可传字符串简写 `"角色ID[:服装ID|=自定义服装|none][:动作]"` 或对象 `{characterId?, name?, appearance?, gender?, outfitId?, outfitPrompt?, outfitExplicit?, action?, bbox?}`），其中 `outfitPrompt` 可自由写睡衣/换装/剧情装（替换官方默认服），`outfitId: "none"` 可清空默认服，`action` 支持 ≤600 字，MOSS 支持归一化 `bbox` 自定义叠框；顶层 `interaction`（≤1000 字）描述角色间对视、牵手、共用物品等关系；`formation` 支持 `row` / `close` / `staggered`（2–3 人带 `interaction` 默认 `close` 亲密重叠）。顶层 `prompt` 仅写共享场景/光影/镜头，避免重复描述人物。
- 原创角色可省略 `characterId`，或写 `custom`、`original`、`oc`。每位原创角色分别填写称呼（`name`，≤80 字）或外貌（`appearance`，≤400 字），至少一项。性别 `gender` 支持 `girl`、`boy`、`other`，默认 `girl`。目录角色支持 ID、显示名、原名和唯一别名。
- 搭配反推和 `cast` 时，将原始描述和词条放到 `referenceCaption`、`referenceTags`，把原图角色名和作品名放到 `referenceIdentityTerms`，由编译器过滤身份与旧服装。CLI 的 `--from-interrogate` 会代为分离参考层。MOSS 还可接收 `layout` 来逐框绑定。
- CLI 用 `draw --dry-run`，工具调用用 `draw_preview` 或 `draw` 加 `params.dryRun: true`。预览复用单图编译，图片参数可引用已上传的文件名。通过 HTTPS 中转使用预览需要部署带新路由的 Cloudflare Worker，并更新桌面连接器。
- **进阶图像控制**：Anima 支持 `initImage`、`denoisingStrength`、`maskImage`/`maskPrompt`、`maskThreshold`、`growMaskBy`、`sketchControl`、`regions`；`qwen-image` 与 `keyframe`（`flux-kontext-dev`/`minimax-h3-image-q4`）支持 `initImage` + ≤3 张 `referenceImages`；`manga-screen` 支持 `initImage` + `operation`/`penLines` 等漫画网点参数；MOSS 支持直接传 `layout` 对象（自动换算 `assistLayout`/归一化 `0..1`/`rel_1000`/`xyxy` 为规范中心像素框）。
- **Anima 高清放大与独立放大**：生图内联放大传 `"upscale": "ultrasharp" | "remacri" | "off"`；对已有图片放大调用 `POST /api/muse/upscale`（或 `cli-anything-huiyu upscale`），`remacri` 1.5×/2.0× 走原生纯像素通道，`ultrasharp` 走 Anima 放大重绘。

`GET /api/muse/connection` 保留 `laptopOnline` 和 `lastSeenAt` 等连接字段。新版中转返回 `storage.usedBytes` 和 `storage.maxBytes`（字节）、`storage.readyFiles` 和 `storage.transferringFiles`（未过期张数）以及 `storage.oldestExpiresAt`（最早的未过期记录，Unix 毫秒，无记录时为 `null`）。`usedBytes` 包含已暂存和正在传输的原图所占容量。`capabilities.voice` 和 `capabilities.modelRead` 表示连接器最近上报的语音和模型查询支持情况。旧中转可能省略这两个对象。

桌面端可在「Muse 远程出图」下点「检查中转状态」，共享 CLI 可用 `status` 或 `doctor` 查看相同信息。

### 自动收图、校验与 CLI

1. **按 `items[].next` 推进**：
   - `accept` 为 `application/json` 时按 `retryAfterSeconds`（默认 2s）查批次 `statusPath`；`next` 为 `null` 时按 `status`、`deliveryStatus` 与 `error` 结束（常见终止：`expired`、`storageFull`、`invalidReceipt`、`integrityError`）。
   - `resultAvailable` 为 `true` 且 `next.accept` 为 `image/png` 时下载 `resultUrl`。
2. **并行、续传与完整性校验**：
   - 原图 ≥ 1 MiB 时可按 `next.ranges` 发起 4 路 `Range` 并发（校验 `206` 的 `Content-Range`/`Content-Length`）或直接单路 `200` 下载。
   - 保存前校验 PNG 文件头（`89504e470d0a1a0a`）、`resultBytes` 与 `resultSha256`；CLI 单路下载只对落盘的临时文件算一次整图 SHA-256。
   - 出图机从共享内存收到原图时，实时结果和 Muse 归档在同一卷上复用已经持久保存的 PNG。不能建立硬链接时仍以受校验的复制归档；释放实时结果不会删除已归档原图。 如果只是归档暂存失败，出图机可用当前原图实算 SHA-256 并交给中转；中转收完前需保持出图机在线。这不补建本机归档。
   - 读取归档原图只查询对应所有者、任务和文件凭证，不加载绘图配方。 原图与批次缩略图核对字节数和 SHA-256 时也只读交付凭证；完整单项详情不变。桌面端清理历史复用已有索引，原图校验、保留时间和容量规则不改。 远程上传原素材前仍核对同一个文件的身份、大小和 SHA-256；取消时分块停止读取。
   - 断线续传可带 `Range: bytes=N-` 与 `If-Range: <ETag>`；弱网可按 `resultUrl?part=0` 逐片拉取 128 KiB 分片并核对 `X-Part-Sha256` 与 `X-Result-Offset`。 中转收到一个分片时复用该次验出的分片 SHA-256，全部收齐后仍单独验证整图。
3. **长轮询 `receivePath`**：支持直接向 `receivePath` 发起最长 20s 的 `GET` 等待；收到 `202` 或含 `"pending":true` 的 JSON 时按 `Retry-After`（默认 2s）续查。`deliveryStatus=transferring` 表示中转正在收图，`ready` 表示可离线下载。
4. **用 CLI 提交和收图**。先将 `HUIYU_CLI_URL` 设为中转 HTTPS 根地址，将 `MUSE_TOKEN` 设为该中转的 X-Token。

   ```powershell
   # 提交单图请求，等待并校验保存原图
   cli-anything-huiyu --json draw --file .\request.json --out .\成图.png

   # 断线后用回执中的 batchKey 续取。批量结果可加 --item 2 取第二张
   $batchKey = Read-Host "输入回执中的 batchKey"
   cli-anything-huiyu --json wait $batchKey --out .\成图.png
   ```

5. **让 Muse 看图，而非只返回文字回执**。HTTPS 中转需部署支持缩略图的 Worker，出图机也需使用支持缩略图接口的绘遇版本。已有中转可从更新后的仓库重新运行 `.\tools\muse-relay\setup.ps1`，沿用原中转名与 X-Token。执行 `cli-anything-huiyu --json preview $batchKey --out .\预览.jpg` 可接收 JPEG 预览；MCP 用 `huiyu_query` 的 `preview` 或在 `job` 中设 `includePreview: true`，图像以独立的 `image` 内容块返回。使用 `invoke --stream` 时，独立预览的图像位于 `data`，附带预览的图像位于 `preview.data`。缩略图限机主私聊，不替代原图下载；主力机离线时，已缓存的原图仍可按上一步下载。

   如果预览报 `MUSE_PREVIEW_RELAY_OUTDATED`，请更新原 Worker；只更新 CLI 或桌面版不会补齐中转路由。若报 `MUSE_PREVIEW_ENDPOINT_NOT_FOUND`，先核对出图机版本与原批次或作品编号，CLI 不会重新出图。若生成已成功但报 `invalidReceipt`，原图不可通过跳过 SHA-256 校验下载；更新桌面版后，新生成的共享内存 PNG 也会归档并写入回执。升级不会为先前未归档的图片补造回执，先在出图机检查是否仍留有原图。

---

## 2. 桌面角色聊天收信

在「角色聊天 → 聊天设置 → 聊天模型」选择 **Muse**，点击「复制给 Muse 的收信说明」交给正在连接的助手（使用 Cloudflare 需先更新 Worker；设置页会显示最近 90 秒内是否收到收信请求）。

| 连接方式 | 拉取桌面来信 | 回传角色回复 |
| --- | --- | --- |
| 远程绘图端口 / Cloudflare（带 `X-Token`） | `GET /api/muse/desktop/inbox?wait=25` | `POST /api/muse/desktop/reply` |
| Tailscale 虚拟机专用端口 | `GET /desktop/pending?wait=25` | `POST /desktop/replies` |

- **长轮询**：`wait` 上限 30 秒（或使用请求头 `Prefer: wait=20`），HTTP 超时设为 ≥ 40 秒；空队列返回即续接（旧网关无 `inboxWaitSeconds` 时等 2 秒）。
- **回复规则**：按 `conversationId` 区分上下文，在 `expiresAt` 前提交 `{"requestKey":"来信编号","text":"角色回答"}`。重试沿用原编号和完整回复。
- **角色回图**：在聊天设置的「更多选项」开启「房间工具」，并启用本机原生绘图。用户提出出图需求且来信的 `drawingAllowed` 为 `true` 时，Muse 可随同文字附上 `drawing`。例如 `{"requestKey":"来信编号","text":"好呀，等我拍一张。","drawing":{"ids":["目录场景 ID"]}}`。也可使用远程批次支持的 `items`。绘遇提交这批图，进度和成图都会显示在原对话的出图卡里。

---

## 3. QQ 群与私聊收发（Muse 协作）

在「服务与连接 → 手机聊天 · QQ」绑定机器人并勾选交给 Muse 的会话。可按需开启「接收非 @ 群消息」（需在 QQ 给机器人开全群消息权限）与「允许 Muse 主动发消息」。绑定、`/帮助`、`/取图` 等指令仍由绘遇本地处理。

### 收发约束与上下文

- **容量与窗口**：文字限 **1600 字**；群回复窗口 **5 分钟**，私聊 **60 分钟**（`expiresAt` 为 Unix 毫秒，重启或重新绑定后失效）；单条来信最多附 4 张图片链接。
- **上下文前文**：群聊 `recentMessages` 默认附带前 **32 条**（可选 6/16/32/64）；私聊最多附带最近 1 小时内 **6 条**（仅内存保存，重连清零）。
- **持续收信**：请求 `GET /api/muse/qq/inbox?wait=25`（HTTP 超时 ≥ 40 秒），`ambient: true` 表示非 @ 普通群消息，跳过可提交 `{"requestKey":"编号","skip":true}`。

### 通用接口对照

| 操作 | 直连 / Cloudflare | Tailscale VM 端口 | 请求要点 |
| --- | --- | --- | --- |
| 查目标会话 | `GET /api/muse/qq/targets` | `GET /qq/targets` | 获取 `conversationId` |
| 查群上下文 | `GET /api/muse/qq/context/{conversationId}` | `GET /qq/context/{conversationId}` | 最近 1 小时最多 64 条（`eventId` 去重） |
| 回复来信 | `POST /api/muse/qq/reply` | `POST /qq/replies` | `requestKey` + `text`（可加 `mentionSenderId`）和/或附件 |
| 主动发消息 | `POST /api/muse/qq/send` | `POST /qq/send` | 新 UUID `requestKey` + `conversationId` + `text`/`image`/`audio` |
| 搜公开网页 | `POST /api/muse/qq/search` | `POST /qq/search` | `query`（≤ 400 字）配 `requestKey` 或独立目标会话 |

- **媒体附件格式**：支持 `image/jpeg`、`image/png` 与 `audio/mpeg`（MP3），Base64 解码后均上限 **3 MiB**（3,145,728 字节）。
  - 图片：`{"mimeType":"image/png","data":"<Base64>"}`
  - 语音：`audio: {"mimeType":"audio/mpeg","data":"<Base64>"}`
  - 常见错误码：`QQ_MUSE_AUDIO_BASE64`、`QQ_MUSE_AUDIO_TYPE`、`QQ_MUSE_AUDIO_SIZE`、`QQ_MUSE_BODY_SIZE`、`MUSE_BODY_TOO_LARGE`、`QQ_MUSE_SEND_UNCERTAIN`（重试前先核对目标会话）。
- **漏收排查**：在主力机 `%APPDATA%\com.aics.studio\desktop.log` 搜索 `QQ 入站`，用 `group`、`sender`、`msg` 与 `requestKey` 串联日志。

---

## 4. Tailscale 虚拟机专用模式

绘遇使用 `%APPDATA%\com.aics.studio\gateway\muse-qq-vm.json` 中的 `localIp`、`vmIp` 和 `port` 提供桌面收信。已有文件可直接沿用，即使关闭 QQ 机器人，Muse 也能用同一地址访问 `/desktop/pending` 和 `/desktop/replies`。两端通过 Tailscale IPv4 HTTP 通信，绘遇只接受配置的 `vmIp`，无需 `X-Token`。

继续使用旧 QQ 机器人时，修改本文件后保存 QQ 连接或重启绘遇，以更新 QQ 转发配置。`mode` 决定旧 QQ 机器人的转发方式。移走文件可恢复中转模式。

### 模式 A：反向轮询（`mode: "poll"`，推荐仅出站 VM）

```json
{"mode":"poll","localIp":"100.64.0.1","vmIp":"100.64.0.2","port":3212}
```

- 绘遇仅向 `vmIp` 监听 `localIp:3212`（与绘图端口 3211 隔离）。
- **拉题**：`GET http://<localIp>:3212/qq/pending?wait=25`。
- **回文**：`POST http://<localIp>:3212/qq/replies` 提交 `{"requestKey","text"}`（冲突报 409，过期报 410；旧中转接口报 `QQ_MUSE_VM_POLL`）。
- **回图**：`POST /qq/replies/{requestKey}/image` 直接发送 JPEG/PNG 原始字节（≤ 3 MiB）。群内发 `/发图 宁宁` 或「发一张宁宁的照片」可附带或沿用上传图片。

### 模式 B：主动投递（`mode: "push"`，省略 `mode` 时默认）

```json
{"localIp":"100.64.0.1","vmIp":"100.64.0.2","port":8765}
```

- 绘遇向 VM 发送 `POST /qq/questions`（包含 `requestKey`、`groupOpenid`、`senderOpenid`、`senderNickname`、`senderRole`、`messageId`、`text`、`timestamp`、`expiresAt` 及 `callbackOrigin`/`operations`），VM 应立即幂等返回 `202 Accepted`（缺失昵称可在配置中用 `nicknames` 字典补充）。
- 回复可由 VM 主动回调 `callbackOrigin` 的 `POST /qq/replies`，或由绘遇每 3 秒轮询 VM 的 `GET /qq/replies/{requestKey}`（`204` 等待、`200` 取回、`404` 触发重投）。启用期间旧收发接口返回 `409 QQ_MUSE_VM_ACTIVE`。

---

## 5. 远程短视频、语音合成与只读作品册

均通过同一 `X-Token` 认证并支持 `cli-anything-huiyu` 命令行直接操作（直连走原始二进制/Range，HTTPS 中转自动切换 Base64 上传与 `?part=N&count=M` 分片下载并校验 SHA-256）。

### 短视频生成与分镜拼接（`/api/muse/video/*`）

| 操作 | 路径与方法 | 说明 |
| --- | --- | --- |
| 查询状态与模型 | `GET /api/muse/video/status` | 可选 `?modelId=`；返回 `minimax-h3`（含 `h3Dwd`/`h3LightVae`）、`wan2.2-*`、`ltx-*` 等模型与限额 |
| 提示词预览 | `POST /api/muse/video/prompt/preview` | 返回编译后的 `prompt` / `negative` |
| 上传输入素材 | `POST /api/muse/video/inputs` | 直连 `application/octet-stream` + `?kind=`（≤20 MiB）；中转 `application/json` `{kind,mimeType,data}`（Base64 解码 ≤3 MiB） |
| 单任务管理 | `POST /api/muse/video/jobs`<br>`GET`/`DELETE` `/api/muse/video/jobs/{id}`<br>`GET`/`DELETE` `/api/muse/video/requests/{key}` | 提交（必填 `requestKey`）、查询、取消；就绪后提供 `resultUrl`/`resultBytes`/`resultSha256` |
| 分镜批次与拼接 | `POST /api/muse/video/batches`<br>`GET`/`DELETE` `/api/muse/video/batches/{id}`<br>`POST /api/muse/video/batches/{id}/concat`<br>`POST /api/muse/video/batches/{id}/retry` | 批量分镜（Body ≤1 MiB）、拼接成片、按 1-based `indices` 重试失败分镜 |
| 校验下载成片 | `GET`/`HEAD` `/api/muse/video/jobs/{id}/result`<br>`GET`/`HEAD` `/api/muse/video/batches/{id}/result` | 直连支持 `Range` + `If-Range`；中转支持 `?part=N&count=M`（128 KiB/片，每次 1–16 片）并核对 `X-Part-Sha256` / `X-Result-Sha256` |

### 远程日语语音（`/api/muse/voice/*`）

| 操作 | 路径与方法 | 说明 |
| --- | --- | --- |
| 查询语音状态 | `GET /api/muse/voice/status` | 顶层 `engineId`、`voices` 描述桌面默认引擎。`engines` 按本机引擎 ID 给出 `available` 及各声线的可用状态 |
| 合成日语语音 | `POST /api/muse/voice/synthesize` | 传 `requestKey`、日语 `text`（1–500 字）。可用 `engine` 为这一次请求选择 `voxcpm2` 或 `gpt-sovits-native`，省略时跟随桌面设置。可选 `voice`/`emotion`/`referenceEmotion`/`consistency`/`speed`/`format`（`mp3`/`wav`）。回执含实际 `engineId`、Base64 `data`、`bytes` 和 `sha256` |

### 只读健康检查与桌面作品册（`/api/muse/health`、`/api/muse/gallery*`）

严格只读，绝不暴露本机绝对路径、密钥、Token 或写删接口：

| 操作 | 路径与方法 | 说明 |
| --- | --- | --- |
| 主机健康摘要 | `GET /api/muse/health` | 返回 `inference`、`modules`（图像/视频/反推/语音/QQ/桌面）、模型计数、作品数量与 `capabilities` 开关 |
| 分页浏览作品册 | `GET /api/muse/gallery` | 支持 `page`（1–200）、`pageSize`（1–50）、`kind`（`all`/`image`/`video`/`audio`）、`character`、`search`、`favorite`、`tag`、`engine`、`model`、`reviewState` |
| 作品详情与原文件 | `GET /api/muse/gallery/{id}`<br>`GET`/`HEAD` `/api/muse/gallery/{id}/file` | 可选 `?idType=string|number`；下载支持直连 `Range` 与中转 `?part=N&count=M` 分片及 SHA-256 校验 |

---

## 6. 好友公网试玩

在桌面端「控制室 → 好友试玩」点击 **开启好友试玩**，连通后复制邀请链接即可供好友写描述、选角色蓝图并使用本机已安装的 MiaoMiao Anima 1.6 出图（期间需保持房主电脑联网且不睡眠；内容改动后重新部署同步即可更新配方）。

- **临时隧道（默认）**：使用已安装的 `cloudflared.exe`（或通过 `CLOUDFLARED_PATH` 指定），连接器重启后需重新复制链接。
- **固定域名**：
  1. 在 Cloudflare 创建远程管理 Tunnel，为专属子域名（如 `play.example.com`）添加 Public Hostname 指向 `http://127.0.0.1:39331`（保留原始 Host）。
  2. 将 Tunnel 令牌单独存入文本文件，设置 Windows 用户环境变量 `HUIYU_SHARE_HOSTNAME` 为子域名、`HUIYU_SHARE_TUNNEL_TOKEN_FILE` 为令牌文件完整路径（需要 `cloudflared >= 2025.4.0`）。
  3. 重启绘遇托盘后再开启试玩；之后断网重连或重开绘遇会自动沿用原邀请（点击「停止好友试玩」撤销）。
- **排错提示**：若一直显示「正在连接公网」，检查本机对固定域名的访问及 Cloudflare 路由端口是否正确；开发改完网页重编后，停止再开启试玩即可生效。
