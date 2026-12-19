use axum::http::StatusCode;
use serde_json::{Map, Value, json};
use std::sync::LazyLock;

static LEGACY_FIELD: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r#"(?i)unknown field [`'"](?:cast|formation|castFormation|interaction|outfitPrompt|bbox)[`'"]"#).unwrap()
});

pub type Result<T> = std::result::Result<T, Failure>;

#[derive(Debug)]
pub struct Failure {
    pub code: String,
    pub message: String,
    pub status: Option<StatusCode>,
    pub fields: Map<String, Value>,
}

impl Failure {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            status: None,
            fields: Map::new(),
        }
    }
    pub fn invalid_response(message: &str) -> Self {
        Self::new("CLI_RESPONSE_INVALID", message)
    }
    pub fn key(mut self, key: &str) -> Self {
        self.fields.insert("requestKey".into(), key.into());
        self
    }
    pub fn receipt(self, command: &str, target: Value) -> Value {
        let status = self.status.map(|s| s.as_u16());
        let retryable = matches!(status, Some(408 | 429 | 500 | 502 | 503 | 504))
            || matches!(
                self.code.as_str(),
                "ABORT_ERR" | "ECONNRESET" | "EPIPE" | "EAI_AGAIN" | "ETIMEDOUT"
            );
        let hint = match self.code.as_str() {
            "MUSE_BATCH_CONFLICT" => Some("核对原编号的参数。提交不同任务时使用 key 生成新编号。"),
            "MUSE_BATCH_NOT_FOUND" => Some("核对目标出图机和批次编号，用 recent 查询近期回执。"),
            "QQ_MUSE_SEND_UNCERTAIN" => {
                Some("请先确认目标会话是否已收到消息，重试务必沿用原 requestKey 和原内容。")
            }
            "VIDEO_UNAVAILABLE" => {
                Some("请检查主力机视频生成引擎配置与运行状态，或运行 health / video status。")
            }
            "VIDEO_INPUT_TOO_LARGE" => {
                Some("中转 Base64 模式素材上限 3 MiB，直连上限 20 MiB，请压缩素材后重试。")
            }
            "GALLERY_ITEM_NOT_FOUND" => Some("请先用 gallery list 核对作品 ID 与 idType。"),
            "TASK_INPUT_MISSING" | "TASK_INPUT_FORBIDDEN" => {
                Some("请确认参考图已由当前连接身份通过 upload 上传且未过期。")
            }
            "CAST_CHARACTER_NOT_FOUND" => {
                Some("请先用 catalog --kind character 核对角色 ID（画室角色可用 nene / natsume）。")
            }
            "CAST_OUTFIT_NOT_FOUND" | "CAST_OUTFIT_MISMATCH" => Some(
                "请先用 catalog --kind outfit --character <角色ID> 核对同角色的服装 ID，或省略服装改用默认穿搭。",
            ),
            "INTERROGATE_UNAVAILABLE" => {
                Some("请确认主力机图像反推模型已就绪，可运行 interrogate status 或 health 检查。")
            }
            "VOICE_DISABLED" => {
                Some("当前语音引擎已关闭；本机可运行 voice start --engine irodori-tts（或 gpt-sovits-native）启用。")
            }
            "VOICE_CLIENT_SIDE" => {
                Some("当前为系统朗读模式；本机可运行 voice start --engine irodori-tts（或 gpt-sovits-native）切换为本机神经网络语音。")
            }
            "IRODORI_NOT_READY" => {
                Some("本机 Irodori-TTS 尚未通过验收探测；可运行 voice start --engine irodori-tts 自动探测并切换。")
            }
            "IRODORI_UNAVAILABLE" | "IRODORI_REFERENCE_INVALID" => {
                Some("Irodori-TTS 缺少运行组件或角色日语参考 WAV；可运行 setup voice --engine irodori-tts 预览并准备组件，并在桌面端「语音配置」启用角色声线。")
            }
            "TTS_UNAVAILABLE" | "VOICE_UNCONFIGURED" => {
                Some("语音引擎尚未启动或缺少声线组件；本机可运行 voice start 拉起引擎，或运行 setup voice 预览并一键准备组件。")
            }
            "LOCAL_GATEWAY_UNAVAILABLE" => {
                Some("未检测到本机绘遇桌面端网关，请确认桌面端已启动并完成初始化，或通过 --port 指定端口。")
            }
            "ECONNREFUSED" => {
                Some("无法连接目标地址；本机可先运行 setup status 与 setup remote 确认桌面端及 Muse 服务已开启。")
            }
            "NATIVE_UPSCALER_UNAVAILABLE" => {
                Some("请确认主力机已安装 Remacri/UltraSharp 放大权重，可用 models 检查。")
            }
            _ if matches!(status, Some(401 | 403)) || self.code == "CLI_TOKEN_INVALID" => {
                Some("核对当前连接方式与 HUIYU_CLI_TOKEN / MUSE_TOKEN；本机可运行 setup remote 检查连接服务状态。")
            }
            _ if retryable && matches!(command, "draw" | "batch") => {
                Some("先用 job 和原请求编号查询。仍需重发时沿用同一编号和请求体。")
            }
            _ if retryable => Some("按 retryAfterSeconds 退避，再查询同一任务。"),
            _ if status == Some(400) && LEGACY_FIELD.is_match(&self.message) => {
                Some("当前出图机桌面端版本过旧，请先更新并重启绘遇桌面端。")
            }
            "RESULT_UNAVAILABLE" if command == "save" => {
                Some("用 job 查看是否仍在生成，用 errors 和批次编号检查生成或交付错误。")
            }
            _ => None,
        };
        let mut out = self.fields;
        out.extend([
            ("ok".into(), false.into()),
            ("command".into(), command.into()),
            ("target".into(), target),
            ("code".into(), self.code.into()),
            ("message".into(), self.message.into()),
            ("retryable".into(), retryable.into()),
        ]);
        if let Some(s) = status {
            out.insert("httpStatus".into(), s.into());
        }
        if retryable {
            out.entry("retryAfterSeconds").or_insert(2.into());
        }
        if let Some(h) = hint {
            out.insert("hint".into(), h.into());
        }
        Value::Object(out)
    }
}
impl From<&str> for Failure {
    fn from(s: &str) -> Self {
        Self::new("CLI_ERROR", s)
    }
}
impl From<String> for Failure {
    fn from(s: String) -> Self {
        Self::new("CLI_ERROR", s)
    }
}

fn chat_len(v: &Value) -> usize {
    huiyu_core::canonical::stringify(v).encode_utf16().count()
}

pub fn attach_preview(receipt: &mut Value, preview: Result<Value>) {
    receipt["preview"] = match preview {
        Ok(mut value) => {
            value["available"] = true.into();
            value
        }
        Err(error) => json!({ "available": false, "code": error.code, "message": error.message }),
    };
}

pub fn chat_receipt(mut value: Value) -> Value {
    // Strip image bytes even for tiny previews, before measuring the text budget.
    if value["mimeType"]
        .as_str()
        .is_some_and(|mime| mime.starts_with("image/"))
        && let Some(fields) = value.as_object_mut()
        && fields.remove("data").is_some()
    {
        fields.insert("available".into(), true.into());
    }
    if let Some(preview) = value.get_mut("preview").and_then(Value::as_object_mut) {
        preview.remove("data");
    }
    if chat_len(&value) <= 13_000 {
        return value;
    }
    if value["items"].is_array() {
        let rows = value["items"].take();
        let obj = value.as_object_mut().expect("items belongs to an object");
        obj.remove("job");
        obj.remove("batches");
        obj.insert("items".into(), json!([]));
        let mut len = chat_len(&value);
        if len < 11_000 {
            let Value::Array(rows) = rows else {
                unreachable!()
            };
            let total = rows.len();
            let kept = value["items"].as_array_mut().unwrap();
            for row in rows {
                len += chat_len(&row) + 1;
                if len > 12_500 {
                    break;
                }
                kept.push(row);
            }
            if kept.len() < total {
                value["totalItemsInResponse"] = total.into();
                value["truncated"] = true.into();
                value["hint"] = "需要完整明细时，用较小的 pageSize 或 limit 重查本页。".into();
            }
            return value;
        }
    }
    let mut summary = json!({
        "ok":value.get("ok").filter(|v| !v.is_null()).unwrap_or(&Value::Bool(true)),
        "truncated":true, "message":"回执超过聊天可显示的长度，请用相同的只读命令读取完整回执。"
    });
    if let Some(key) = value.get("batchKey") {
        summary["batchKey"] = key.clone();
    }
    if let Some(preview) = value.get("preview") {
        summary["preview"] = preview.clone();
    }
    summary
}
