mod client;
pub(crate) mod muse;
pub(crate) mod ops;
mod relay;
mod server;

use server::upload_index;
pub(in crate::images) use upload_index::UploadIndex;

const COMPLETION_HEADER: &str = "x-huiyu-image-completion";
const COMPLETION_WAIT: std::time::Duration = std::time::Duration::from_secs(15);

pub(crate) enum Completion {
    Signalled,
    Receipt(serde_json::Value),
}

pub(super) use client::Client;
pub(super) use guide::Guide;
pub(crate) use relay::configured_address as muse_relay_address;
pub(crate) use server::{listening, start};

mod guide {
    use axum::{
        Json,
        http::header,
        response::{IntoResponse, Response},
    };
    use serde_json::{Value, json};
    use std::sync::LazyLock;

    pub(super) const PATH: &str = "/api/muse/guide";
    pub(super) const LINK: &str = "</api/muse/guide>; rel=\"help\"; type=\"application/json\"";

    /// Marks status handlers reached through the remote drawing listener.
    #[derive(Clone)]
    pub(in crate::images) struct Guide;

    static DOCUMENT: LazyLock<Value> = LazyLock::new(|| {
        let operations = json!({
            "desktopChat": {
                "inbox": "GET /api/muse/desktop/inbox", "reply": "POST /api/muse/desktop/reply",
                "usage": "GET inbox?wait=25（HTTP 超时 ≥40s）；空收件箱立即续接，异常退避。按 conversationId 和 messages 回答，expiresAt 前凭原 requestKey 与 text 回传。重试沿用完整回复。",
                "drawing": "用户要出图且来信 drawingAllowed=true 时可附 drawing，使用批次的 ids 或 items 参数，省略 requestKey。桌面在原对话显示出图进度和成图。"
            },
            "qqChat": {
                "inbox": "GET /api/muse/qq/inbox", "reply": "POST /api/muse/qq/reply",
                "targets": "GET /api/muse/qq/targets", "send": "POST /api/muse/qq/send", "search": "POST /api/muse/qq/search",
                "json": {"requestKey":"收件编号","text":"回复文字"},
                "usage": "独立 GET inbox?wait=25（HTTP 超时 ≥40s），空结果立即续接。凭 recentMessages 回答，在 expiresAt 前凭原 requestKey 回传 text 和/或一个附件。",
                "context": "群聊 recentMessages 条数依绘遇设置，更多前文 GET /api/muse/qq/context/{conversationId}（近 1h ≤64 条）；私聊附最近 1h ≤6 条。",
                "groupRouting": "私聊与群 @ / /muse 转交 Muse；普通群消息需开启接收并获群主同意；绑定/帮助/取图仍由绘遇处理。",
                "senderIdentity": "群内按 senderId 认人，senderNickname 作称呼；senderRole=owner 为群主，admin 管理员，member 成员，unknown 未核实（私聊为 null）。",
                "image": {"mimeType":"image/jpeg|image/png","data":"标准 Base64，原文件 ≤3 MiB"},
                "audio": {"mimeType":"audio/mpeg","data":"MP3 标准 Base64，原文件 ≤3 MiB"},
                "delivery": "text 1–1600 字，可附 image 或 audio 二选一（也可仅附件）；status=sent 表 QQ 已确认，410 已失效。",
                "skip": "无需插话的普通群消息向 reply 或 /qq/replies 提交 {requestKey,skip:true}，返回 status=skipped。",
                "proactive": "开启 museProactive 后，先 GET targets 选 conversationId，再 POST send（新 requestKey + text/image/audio 三选一）。",
                "webSearch": "POST search 传原 requestKey + query（主动检索传新 UUID + conversationId + query），返回公开网页 title/url/snippet。",
                "vmMode": "QQ_MUSE_VM_POLL：走笔记本 Tailscale 反向轮询；QQ_MUSE_VM_ACTIVE：绘遇主动 POST /qq/questions 并 GET /qq/replies/{requestKey}。",
                "vmPoll": {"inbox":"GET /qq/pending","context":"GET /qq/context/{conversationId}","reply":"POST /qq/replies","targets":"GET /qq/targets","send":"POST /qq/send","search":"POST /qq/search"},
                "vmImageReply": "反向轮询支持 POST /qq/replies/{requestKey}/image 提交 JPEG/PNG 原始字节（匹配 Content-Type，≤3 MiB）。"
            },
            "interrogate": {
                "status": "GET /api/muse/interrogate/status",
                "run": "POST /api/muse/interrogate",
                "usage": "图像反推（PixAI + 可选宿主视觉协同与 assistLayout 布局框，默认按图片 SHA-256 与参数/通道启用内存+本地 SQLite 持久化结果缓存，14 天过期，仅缓存成功结果，命中时返回 cacheHit:true）。直连支持原始字节（≤20 MiB）加 query 参数（mode/threshold/assist/subjectMode/layout/noCache）；中转使用 application/json 传 requestKey、imageBase64（≤8 MiB）及同款控制字段（HTTP 超时 ≥110s）。"
            },
            "upscale": {
                "method": "POST", "path": super::muse::upscale::UPSCALE_PATH,
                "usage": "独立放大单张图（initImage 或 ≤8 MiB imageBase64），返回标准 Muse 批次，经 statusPath/resultUrl 校验下载。"
            },
            "video": {
                "status": "GET /api/muse/video/status",
                "preview": "POST /api/muse/video/prompt/preview",
                "inputs": "POST /api/muse/video/inputs",
                "jobs": "POST /api/muse/video/jobs",
                "job": "GET|DELETE /api/muse/video/jobs/{id}",
                "jobResult": "GET|HEAD /api/muse/video/jobs/{id}/result",
                "request": "GET|DELETE /api/muse/video/requests/{key}",
                "batches": "POST /api/muse/video/batches",
                "batch": "GET|DELETE /api/muse/video/batches/{id}",
                "batchResult": "GET|HEAD /api/muse/video/batches/{id}/result",
                "concat": "POST /api/muse/video/batches/{id}/concat",
                "retry": "POST /api/muse/video/batches/{id}/retry",
                "batchRequest": "GET|DELETE /api/muse/video/batch-requests/{key}",
                "partBytes": crate::video::muse::PART_BYTES,
                "maxPartCount": crate::video::muse::MAX_PART_COUNT,
                "usage": "素材上传直连支持 octet-stream（≤20 MiB）+?kind=，中转支持 JSON {kind?,mimeType,data}（原文件 ≤3 MiB）；成片直连支持 Range，中转按 ?part=N&count=M（1..=16）逐片下载并核对 X-Part-Sha256 与 X-Result-Sha256。"
            },
            "health": {
                "method": "GET", "path": "/api/muse/health",
                "usage": "严格只读查询出图/视频/反推/语音/聊天/作品册在线状态、可用模型数量与能力开关。"
            },
            "gallery": {
                "list": "GET /api/muse/gallery",
                "item": "GET /api/muse/gallery/{id}",
                "file": "GET|HEAD /api/muse/gallery/{id}/file",
                "partBytes": super::ops::PART_BYTES,
                "maxPartCount": super::ops::MAX_PART_COUNT,
                "usage": "严格只读查询桌面作品册（支持 page/pageSize≤50/kind/character/search/favorite/tag/engine/model/reviewState）；详情与下载可选 ?idType=string|number，中转下载使用 ?part=N&count=M 并核对 SHA-256。"
            },
            "catalog": {
                "method": "GET", "path": "/api/muse/catalog",
                "query": "kind=character|outfit|media(默认)；支持 search、character、rating（如 R18）、pageSize≤500、nextPage。",
                "example": "/api/muse/catalog?kind=outfit&character=nene",
                "outfitSelection": "服装按 displayTitle 区分角色同名配方，换装传完整 id。"
            },
            "details": {
                "method": "GET", "path": "/api/muse/catalog/{kind}/{id}",
                "usage": "查场景/蓝图种子与变体，或服装 tokens 与 compatibleModels（保留 id 内斜杠）。"
            },
            "options": {
                "method": "GET", "path": super::muse::companion::OPTIONS_PATH,
                "usage": "查询已安装模型（含 keyframe/manga-screen）、默认参数和尺寸、图生图/蒙版/参考图/MOSS 布局能力、可用 LoRA 与放大权重。可传 modelId 或 character 筛选。"
            },
            "draw": {
                "method": "POST", "path": "/api/muse/jobs",
                "json": {"id": "sc093", "requestKey": "replace-with-new-uuid", "teaCacheThresh": 0.06},
                "usage": "传场景/蓝图 id（可附同角色 outfitId 换装，或仅传 outfitId 出服装图，或传 cast 1–5 人混搭同框）；支持 anima/moss/krea2 目录配方，以及图生图/参考图/蒙版/构图控制参数，单项 ≤8 张。"
            },
            "drawPreview": {
                "method": "POST", "path": super::muse::PREVIEW_PATH,
                "usage": "使用 /api/muse/jobs 同款单项请求体，可省略 requestKey。返回模型、尺寸、编译后的正负向提示词和采样设置。只读，不排队、不载入模型，也不上传或检查图像素材。"
            },
            "prompt": {
                "method": "POST", "path": "/api/muse/jobs",
                "json": {"prompt":"your image prompt","requestKey":"replace-with-new-uuid"},
                "usage": "自定义 prompt（不与目录 id 混用；多角色同框请用 cast）；可选 modelId（含 keyframe/manga-screen）、width/height、seed、variants、图生图/参考图/蒙版/MOSS 布局；Anima 支持 TeaCache、upscale 与单角色 character 自动匹配本机 LoRA。"
            },
            "multiCast": {
                "method": "POST", "path": "/api/muse/jobs",
                "json": {"modelId": "moss-miaomiao-base-v1.1", "cast": [{"characterId": "nene", "outfitPrompt": "cream knit pajamas, fluffy socks", "action": "leaning right and smiling"}, {"characterId": "natsume", "outfitPrompt": "oversized navy hoodie", "action": "sharing a warm mug"}], "interaction": "Nene and Natsume sit close on the sofa sharing one mug and looking warmly at each other", "formation": "close", "prompt": "cozy living room at night, warm lamp light", "requestKey": "replace-with-new-uuid"},
                "usage": "1–5 人多角色混搭同框构图（支持画室角色 nene/natsume 与目录任意热门角色自由混搭）。每个成员可传对象 {characterId?, name?, appearance?, gender?, outfitId?, outfitPrompt?, outfitExplicit?, action?, bbox?} 或字符串简写 角色ID[:服装ID|=自定义服装|none][:动作]：传 outfitPrompt 可自由写睡衣/换装/剧情装（完全替换官方默认服），传 outfitId=none 可清空默认服；action 最多 600 字；MOSS 下可选传归一化 0..1 的 bbox [y1,x1,y2,x2] 精细控制重叠站位。原创角色可省略 characterId 或指定 custom（别名 original/oc），填写 name 或 appearance。目录角色也支持原名、显示名与目录别名。顶层 interaction（字符串或数组，≤1000 字）专门描述角色间对视、牵手、共用物品等互动关系，2–3 人带 interaction 时默认启用 close 亲密重叠构图（也支持 row/close/staggered）。prompt 只写共同场景/背景/光影/镜头，勿在 prompt 重复罗列每个人的站位与服装，避免重复画人。非 MOSS 参考图反推时可用 referenceCaption、referenceTags、referenceIdentityTerms 单独传参考资料，由编译器清理原人物特征。"
            },
            "batch": {
                "method": "POST", "path": "/api/muse/batches",
                "json": {"ids": ["sc041", "sc093"], "requestKey": "replace-with-new-uuid", "upscale": "remacri"},
                "usage": "传 ids 或逐项 items，整批 ≤16 张；顶层 width/height/upscale、teaCache/teaCacheThresh、cast/formation/interaction 和参考描述可作批量默认并由单项覆盖。"
            },
            "queue": {"method": "GET", "path": "/api/muse/queue", "usage": "查排队位置、进度与预估时间。"},
            "uploadedInputs": {
                "method": "POST", "path": "/api/muse/inputs/lookup",
                "usage": "传 ≤16 个小写 SHA-256 数组查询可复用参考图，缺少的再经对应模型 /api/{family}/images/raw 上传。"
            },
            "recent": {"method": "GET", "path": "/api/muse/jobs", "usage": "按 statusPath 恢复任务。支持 since（RFC3339 或 Unix 毫秒）、agent 和 status。筛选后空页也可能有 nextBefore。"}
        });
        json!({
            "name": "绘遇远程出图",
            "protocol": "huiyu-muse",
            "version": 3,
            "guidePath": PATH,
            "authHeader": "X-Token",
            "agentTools": {
                "cli": "cli-anything-huiyu --json help",
                "functionCalling": "cli-anything-huiyu --json help invoke 返回 huiyu_drawing 的函数定义；将函数参数写入 cli-anything-huiyu --json invoke 的标准输入。",
                "handoff": "共享 batchKey 交接同一任务。requestKey 可用 助手名_UUID；重试沿用原编号和完整请求体。",
                "history": "GET /api/muse/jobs",
                "batch": "GET /api/muse/batches/{batchKey}",
                "errors": "批次看 items[].status、code、error；经中转还可看 deliveryStatus。历史中 failedCount 大于 0 的批次可按编号查询明细。"
            },
            "usage": "使用当前地址、X-Token 与以下相对路径；新任务生成新 UUID requestKey，重试沿用原编号与原请求体。",
            "sceneModels": super::muse::recipe_models(),
            "quickDraw": {
                "submit": "已有目录 id 或 prompt 时，直接 POST /api/muse/jobs，无需先查目录或队列。",
                "receive": "中转回执含 receivePath 时可直接 GET 长轮询（≤20s）；202 或 pending=true 按 Retry-After 续查，收到 PNG 后校验长度与 SHA-256。查进度或并行下载 GET statusPath。",
                "cli": "设置 HUIYU_CLI_URL 和对应凭据后，用 cli-anything-huiyu --json draw --file request.json --out 成图.png 提交并校验保存。断线后用 cli-anything-huiyu --json wait <batchKey> --out 成图.png 续取。"
            },
            "upscale": {
                "field": "upscale", "family": "anima", "scale": 1.5,
                "ultrasharp": {"mode": "放大并重绘", "sampler": "euler", "scheduler": "normal", "steps": 10, "cfg": 5.5, "denoise": 0.8, "shift": 3},
                "remacri": {"mode": "纯放大", "steps": 0},
                "off": "关闭放大，可覆盖批量默认。",
                "usage": "单张、自定义及批量均可用；items 优先于顶层默认值。width/height 传放大前尺寸。已有图片独立放大请用 POST /api/muse/upscale。"
            },
            "standaloneUpscale": {
                "method": "POST", "path": super::muse::upscale::UPSCALE_PATH,
                "upscalers": ["remacri", "ultrasharp"],
                "maxBase64Bytes": super::muse::upscale::MAX_BASE64_IMAGE_BYTES,
                "usage": "异步返回标准 Muse 批次（202）。二选一传已上传 initImage（别名 imageId）或 imageBase64（≤8 MiB）；原图宽高须 512–1536 且为 16 倍数。remacri 1.5×/2.0× 走原生像素放大，ultrasharp 或自定义倍率走 Anima 高清重绘。"
            },
            "teaCache": {
                "family": "anima",
                "teaCache": {"type": "boolean", "default": true},
                "teaCacheThresh": {"min": 0, "max": 1, "default": 0.1},
                "usage": "目录或自定义出图均可用。省略时沿用模型或配方默认值；false 或阈值 0 停用加速。整批可传顶层默认值，每项可覆盖；混合模型时只在 Anima 项内传。"
            },
            "moss": {
                "mossSampler": ["euler", "er-sde"],
                "mossAcceleration": ["off", "spectrum", "spectrum-adaptive"],
                "mossSpectrumFlexWindow": {"min": 0, "max": 2},
                "usage": "默认 Euler、50 步、CFG 3.5、Spectrum 0.5；er-sde 预览默认 25 步、CFG 2.5、完整计算。支持整批顶层设置与 items 单项覆盖（混合批次放对应项内）。",
                "canvas": "同时传 width/height 调整画幅，目录元素框按宽高比例缩放。",
                "mossLayout": "自定义布局支持在 prompt 传 JSON/```json``` 或显式传 layout 对象（自动支持 normalized/rel_0_1、rel_1000、abs/xyxy 与 abs_centralized/yxyx 四种坐标并换算校验为规范像素框，1–16 项，支持 assistLayout 直通）。"
            },
            "krea2": {
                "models": super::muse::krea_models(),
                "styleLoraStrength": {"min":-2,"max":2,"default":1},
                "maxStyleLoras": 2,
                "usage": "支持目录场景/蓝图/服装配方（动态编译英文自然语言并匹配最接近宽高比），可传 styleLoraId、styleLoraStrength 或最多两项的 styleLoras 数组，每项含 id 与 strength。负向描述能力由所选模型声明，蒸馏版本使用模型默认采样。"
            },
            "img2img": {
                "anima": "支持 initImage（别名 imageId）、denoisingStrength（0.1–1.0）、maskImage 或 maskPrompt（二选一，含 maskThreshold/growMaskBy）、sketchControl、regions（≤4 区域）。",
                "qwen": "支持 initImage 与最多 3 张 referenceImages（总计 ≤4 张）。",
                "keyframe": "模型 flux-kontext-dev / minimax-h3-image-q4，必填 initImage，可选 ≤3 张 referenceImages，画幅 512–1024（32 倍数，默认 1024x1024）。",
                "manga": "modelId=manga-screen（或 kind=manga），必填 initImage，支持 operation（默认 lite）、penLines、penLinesPolarity、penLinesFit、autoLines、levels、finish、panel、rewrite；仅 variants=1，直连支持 /api/manga/jobs/{id}/lineart。"
            },
            "operations": operations,
            "retry": "新任务用新 requestKey；断线/超时重试沿用原 requestKey 与原请求体。",
            "resultParts": {
                "partBytes": crate::images::http::PART_BYTES,
                "usage": "弱网按 resultUrl?part=0 起依次取分片，依 X-Result-Offset 写入并核对 Content-Length 与 X-Part-Sha256；集齐后校验整图 resultBytes 与 resultSha256。",
                "timing": "generationMs 为生成耗时；客户端下载耗时单独计时。"
            },
            "followup": "提交后 GET 顶层 statusPath 或 /api/muse/batches/{batchKey} 查 items 的 status/progress/resultUrl（waiting 继续查，取消发 DELETE cancelPath）。",
            "download": "GET resultUrl 保留部分文件续传（Range: bytes=N- + If-Range: ETag）；206 追加、200 替换，完成后核对 resultBytes 与 resultSha256。"
        })
    });

    impl Guide {
        pub(in crate::images) fn document() -> &'static Value {
            &DOCUMENT
        }
    }

    pub(super) async fn read() -> Response {
        (
            [
                (header::CACHE_CONTROL, "no-store"),
                (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
            ],
            Json(Guide::document()),
        )
            .into_response()
    }
}

pub(crate) mod agent_cli {
    use crate::{
        AppState,
        error::{ApiError, Result},
    };
    use serde_json::{Value, json};
    use std::{
        borrow::Cow,
        path::{Path, PathBuf},
        process::Stdio,
        sync::LazyLock,
        time::Duration,
    };
    use tokio::{
        io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines},
        process::{Child, ChildStdin, ChildStdout, Command},
        sync::Mutex,
    };

    struct PersistentWorker {
        _child: Child,
        stdin: ChildStdin,
        stdout: Lines<BufReader<ChildStdout>>,
        port: u16,
        token: String,
    }

    static WORKER: LazyLock<Mutex<Option<PersistentWorker>>> = LazyLock::new(|| Mutex::new(None));

    /// Node's main-module resolution on Windows fails with EISDIR on `\\?\` verbatim paths
    /// produced by `Path::canonicalize()`. Strip the verbatim prefix before invoking Node.
    fn node_path(path: &Path) -> Cow<'_, Path> {
        #[cfg(windows)]
        if let Some(raw) = path.to_str() {
            if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
                return Cow::Owned(PathBuf::from(format!(r"\\{unc}")));
            }
            if let Some(drive) = raw.strip_prefix(r"\\?\") {
                return Cow::Borrowed(Path::new(drive));
            }
        }
        Cow::Borrowed(path)
    }

    fn spawn_worker(app: &AppState, port: u16, token: &str) -> std::io::Result<PersistentWorker> {
        let node_raw = if app.config.is_packaged() {
            app.config.app_root.join("qq-sdk/node.exe")
        } else {
            PathBuf::from("node")
        };
        let script_raw = app.config.app_root.join("tools/cli-anything-huiyu/cli.mjs");
        let output_dir_raw = app.config.runtime_root.join("agent-drawings");
        let mut command = Command::new(node_path(&node_raw).as_ref());
        command.env_clear();
        for key in ["PATH", "SystemRoot", "TEMP", "TMP"] {
            if let Some(value) = std::env::var_os(key) {
                command.env(key, value);
            }
        }
        command
            .current_dir(node_path(&app.config.app_root).as_ref())
            .arg(node_path(&script_raw).as_ref())
            .args(["--json", "invoke", "--stream"])
            .env("HUIYU_CLI_PORT", port.to_string())
            .env("HUIYU_CLI_TOKEN", token)
            .env("HUIYU_CLI_TRUST_HOST_META", "1")
            .env("HUIYU_CLI_OUTPUT_DIR", node_path(&output_dir_raw).as_ref())
            .env(
                "NODE_COMPILE_CACHE",
                std::env::temp_dir().join("huiyu-cli-v8-cache"),
            )
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        #[cfg(windows)]
        command.creation_flags(0x08000000);
        let mut child = command.spawn()?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| std::io::Error::other("missing stdin"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| std::io::Error::other("missing stdout"))?;
        Ok(PersistentWorker {
            _child: child,
            stdin,
            stdout: BufReader::new(stdout).lines(),
            port,
            token: token.to_string(),
        })
    }

    /// The desktop, QQ and external agents use the same persistent CLI dispatcher.
    /// Host metadata (agent/scope) is injected outside model arguments so callers cannot spoof it.
    pub(crate) async fn invoke_tool(
        app: &AppState,
        tool: &str,
        input: &Value,
        agent: &str,
        scoped: bool,
    ) -> Result<Value> {
        app.host.check_running()?;
        let images = app.images.as_ref().ok_or_else(super::super::closed)?;
        let (port, token) = images
            .agent_cli_endpoint
            .get()
            .filter(|_| super::listening())
            .ok_or_else(|| {
                ApiError::new(
                    503,
                    "DRAWING_LISTENER_OFFLINE",
                    "请开启「允许其他绘遇连接本机绘图」，保存后重启桌面端",
                )
            })?;
        let envelope = json!({
            "__hostEnvelope": true,
            "tool": tool,
            "args": input,
            "meta": {
                "agent": agent,
                "scope": if scoped { Some(agent) } else { None },
            }
        });
        let mut line = serde_json::to_vec(&envelope)?;
        if line.len() > 256 * 1024 {
            return Err(ApiError::invalid("绘图工具请求过大"));
        }
        line.push(b'\n');

        let unavailable = || {
            ApiError::new(
                503,
                "DRAWING_CLI_UNAVAILABLE",
                "绘图命令行不可用，请检查桌面安装目录中的 Node 和 cli-anything-huiyu",
            )
        };
        let work = async {
            let mut guard = WORKER.lock().await;
            let needs_spawn = match guard.as_ref() {
                Some(w) => w.port != *port || w.token != *token,
                None => true,
            };
            if needs_spawn {
                *guard = None;
                *guard = Some(spawn_worker(app, *port, token).map_err(|error| {
                    eprintln!("agent_cli persistent spawn failed: {error}");
                    unavailable()
                })?);
            }
            // Write request; if the persistent worker died while idle, respawn once safely before sending.
            let write_ok = if let Some(w) = guard.as_mut() {
                w.stdin.write_all(&line).await.is_ok() && w.stdin.flush().await.is_ok()
            } else {
                false
            };
            if !write_ok {
                *guard = None;
                let mut fresh = spawn_worker(app, *port, token).map_err(|error| {
                    eprintln!("agent_cli respawn failed: {error}");
                    unavailable()
                })?;
                fresh.stdin.write_all(&line).await.map_err(|error| {
                    eprintln!("agent_cli stdin write failed: {error}");
                    unavailable()
                })?;
                fresh.stdin.flush().await.map_err(|error| {
                    eprintln!("agent_cli stdin flush failed: {error}");
                    unavailable()
                })?;
                *guard = Some(fresh);
            }
            let reply = match guard.as_mut().unwrap().stdout.next_line().await {
                Ok(Some(text)) => text,
                Ok(None) => {
                    *guard = None;
                    eprintln!("agent_cli worker closed stdout unexpectedly");
                    return Err(unavailable());
                }
                Err(error) => {
                    *guard = None;
                    eprintln!("agent_cli stdout read failed: {error}");
                    return Err(unavailable());
                }
            };
            serde_json::from_str::<Value>(&reply).map_err(|error| {
                eprintln!(
                    "agent_cli invalid JSON (err={error}): {}",
                    reply.chars().take(400).collect::<String>()
                );
                unavailable()
            })
        };
        tokio::select! {
            _ = app.shutdown.cancelled() => {
                *WORKER.lock().await = None;
                Err(unavailable())
            }
            result = tokio::time::timeout(Duration::from_secs(60), work) => match result {
                Ok(outcome) => outcome,
                Err(_) => {
                    // Drop wedged worker so next call starts cleanly.
                    *WORKER.lock().await = None;
                    Ok(json!({
                        "ok":false, "code":"DRAWING_CLI_TIMEOUT", "requestKey":input["batchKey"],
                        "message":"等待绘图工具超时，请用原编号查回执后再决定是否重试。"
                    }))
                }
            },
        }
    }
}
