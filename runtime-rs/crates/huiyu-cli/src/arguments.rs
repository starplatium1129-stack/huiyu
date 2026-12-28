use super::{Failure, Params, Result};
use huiyu_core::{error::ApiError, request_key::valid_request_key};
use serde::Serialize;
use serde_json::Value;
use std::{collections::HashMap, io, sync::LazyLock};

pub const SCOPED_ACTIONS: &[&str] = &[
    "status",
    "key",
    "catalog",
    "detail",
    "models",
    "draw",
    "draw_preview",
    "batch",
    "upscale",
    "job",
    "errors",
    "cancel",
];
const BATCH_KEY_ACTIONS: &[&str] = &[
    "job",
    "preview",
    "errors",
    "cancel",
    "save",
    "draw",
    "batch",
    "upscale",
    "interrogate",
    "voice_say",
    "video_create",
    "video_job",
    "video_cancel",
    "video_batch",
    "video_concat",
    "video_retry",
];
pub const TOOLS: &str = include_str!("../../../../tools/cli-anything-huiyu/mcp-tools.json");
pub const LEGACY: &str = include_str!("../../../../tools/cli-anything-huiyu/tool.json");
static ACTIONS: LazyLock<HashMap<String, Vec<String>>> = LazyLock::new(|| {
    let tools: Vec<Value> = serde_json::from_str(TOOLS).expect("bundled MCP schema");
    let actions = |schema: &Value| {
        serde_json::from_value(schema["properties"]["action"]["enum"].clone()).expect("action enum")
    };
    let mut map: HashMap<String, Vec<String>> = tools
        .iter()
        .filter(|tool| tool["name"] != "huiyu_setup")
        .map(|t| {
            (
                t["name"].as_str().expect("tool name").to_owned(),
                actions(&t["inputSchema"]),
            )
        })
        .collect();
    let legacy = map.values().flatten().cloned().collect();
    map.insert("huiyu_drawing".into(), legacy);
    map
});

/// Measure the old host envelope in UTF-8 without allocating another copy of a large model input.
pub fn check_size(
    tool: &str,
    args: &Value,
    agent: &str,
    scoped: bool,
) -> huiyu_core::error::Result<()> {
    #[derive(Serialize)]
    struct Meta<'a> {
        agent: &'a str,
        scope: Option<&'a str>,
    }
    #[derive(Serialize)]
    struct Envelope<'a> {
        #[serde(rename = "__hostEnvelope")]
        host: bool,
        tool: &'a str,
        args: &'a Value,
        meta: Meta<'a>,
    }
    struct Size(usize);
    impl io::Write for Size {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            self.0 += bytes.len();
            if self.0 > 256 * 1024 {
                return Err(io::ErrorKind::InvalidData.into());
            }
            Ok(bytes.len())
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }
    serde_json::to_writer(
        Size(0),
        &Envelope {
            host: true,
            tool,
            args,
            meta: Meta {
                agent,
                scope: scoped.then_some(agent),
            },
        },
    )
    .map_err(|_| ApiError::invalid("绘图工具请求过大"))
}

pub struct Call<'a> {
    pub action: &'a str,
    pub batch: Option<&'a Value>,
    item: Option<&'a Value>,
    pub params: Params,
}

impl<'a> Call<'a> {
    pub fn normalize(tool: &str, input: &'a Value) -> Result<Self> {
        let args = input.as_object().ok_or("工具参数须为 JSON 对象。")?;
        let allowed = ACTIONS
            .get(tool)
            .ok_or_else(|| format!("未知工具：{tool}"))?;
        let action = input["action"].as_str().unwrap_or("");
        let legacy = tool == "huiyu_drawing";
        if legacy
            && args
                .keys()
                .any(|k| !matches!(k.as_str(), "action" | "batchKey" | "item" | "params"))
        {
            return Err("工具请求格式无效。".into());
        }
        let params = if legacy {
            args.get("params")
                .map(|v| v.as_object().cloned().ok_or("params 须为 JSON 对象。"))
                .transpose()?
                .unwrap_or_default()
        } else {
            args.iter()
                .filter(|(k, _)| !matches!(k.as_str(), "action" | "batchKey" | "item"))
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect()
        };
        if !allowed.iter().any(|a| a == action) {
            if legacy {
                return Err("请选择有效的绘图操作。".into());
            }
            let name = args
                .get("action")
                .map(js_string)
                .unwrap_or_else(|| "undefined".into());
            return Err(format!("工具 {tool} 不支持 action={name}。").into());
        }
        Self::from_parts(action, input, params)
    }

    pub fn from_parts(action: &'a str, input: &'a Value, params: Params) -> Result<Self> {
        if !ACTIONS["huiyu_drawing"].iter().any(|name| name == action) {
            return Err(format!("不支持 action={action}").into());
        }
        Ok(Self {
            action,
            batch: input.get("batchKey"),
            item: input.get("item"),
            params,
        })
    }

    pub fn validate(&self) -> Result<()> {
        let action = self.action;
        if self.batch.is_some() && !BATCH_KEY_ACTIONS.contains(&action) {
            return Err("该操作不接受 batchKey。".into());
        }
        if self.batch.is_some() {
            self.required_key()?;
        }
        if self.item.is_some() {
            let accepts_item = matches!(action, "save" | "cancel")
                || (action == "preview" && self.batch.is_some())
                || (action == "job"
                    && self.params.get("includePreview") == Some(&Value::Bool(true)));
            if !accepts_item || self.item_number().is_none() {
                return Err(
                    "item 仅用于批次预览、带预览的 job、取图或取消，序号从 1 开始。".into(),
                );
            }
        }
        if let Some(dry_run) = self.params.get("dryRun")
            && !dry_run.is_boolean()
        {
            return Err("dryRun 须为布尔值。".into());
        }
        if (action == "draw_preview" || self.params.get("dryRun") == Some(&Value::Bool(true)))
            && (!matches!(action, "draw" | "draw_preview") || self.batch.is_some())
        {
            return Err("单图预览请用 draw_preview，省略 batchKey。".into());
        }
        Ok(())
    }

    pub fn required_key(&self) -> Result<&'a str> {
        key(self.batch, "任务编号")
    }

    pub fn submission_key(&self, agent: &str) -> Result<String> {
        match self
            .batch
            .or_else(|| self.params.get("requestKey"))
            .filter(|v| !v.is_null())
        {
            Some(v) => Ok(key(Some(v), "任务编号")?.into()),
            None => Ok(new_key(agent)),
        }
    }

    pub fn item_number(&self) -> Option<usize> {
        self.item
            .and_then(safe_integer)
            .filter(|n| *n > 0)
            .and_then(|n| n.try_into().ok())
    }

    pub fn no_params(&self) -> Result<()> {
        self.allow_params(&[])
    }

    pub fn allow_params(&self, allowed: &[&str]) -> Result<()> {
        if let Some(k) = self.params.keys().find(|k| !allowed.contains(&k.as_str())) {
            return Err(format!("无效的查询参数：{k}").into());
        }
        Ok(())
    }

    pub fn preview_edge(&self) -> Result<Option<u32>> {
        let include = self
            .params
            .get("includePreview")
            .map(|v| v.as_bool().ok_or("includePreview 须为布尔值。"))
            .transpose()?
            .unwrap_or(false);
        let edge = self
            .params
            .get("previewMaxEdge")
            .map(|v| {
                safe_integer(v)
                    .filter(|n| (128..=768).contains(n))
                    .ok_or("previewMaxEdge 须为 128 至 768 的整数。")
            })
            .transpose()?
            .unwrap_or(512);
        Ok(include.then_some(edge as u32))
    }
}

pub fn key<'a>(v: Option<&'a Value>, label: &str) -> Result<&'a str> {
    v.and_then(Value::as_str)
        .filter(|key| valid_request_key(key))
        .ok_or_else(|| format!("{label}须为 1–160 个字母、数字、下划线或连字符。").into())
}

pub fn new_key(agent: &str) -> String {
    if agent.is_empty() {
        return uuid::Uuid::new_v4().to_string();
    }
    format!("{agent}_{}", uuid::Uuid::new_v4())
}

/// Both tool shapes keep action and batchKey at the top level. Scope must also
/// deny a private action submitted under the wrong typed tool name.
pub fn check_scope(input: &Value, agent: &str, scoped: bool) -> Result<()> {
    agent_name(agent)?;
    let Some(action) = input.get("action").and_then(Value::as_str) else {
        return Ok(());
    };
    let batch = input.get("batchKey");
    if scoped
        && (!SCOPED_ACTIONS.contains(&action)
            || (action == "job"
                && (input["includePreview"] == true || input["params"]["includePreview"] == true))
            || (action == "errors" && batch.is_none())
            || batch.is_some_and(|v| {
                !v.as_str()
                    .and_then(|key| key.split_once('_'))
                    .is_some_and(|(owner, _)| owner == agent)
            }))
    {
        return Err(Failure::new(
            "DRAWING_SCOPE_DENIED",
            "群聊只可操作本群当前发起人名下的共享批次；全机状态、作品册、音视频和原图归档仅在机主私聊可用。",
        ));
    }
    Ok(())
}

pub fn agent_name(s: &str) -> Result<()> {
    if !(1..=32).contains(&s.len())
        || !s.as_bytes()[0].is_ascii_alphanumeric()
        || !s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
    {
        return Err("助手名须为 1–32 个字母、数字或连字符。".into());
    }
    Ok(())
}

pub const MAX_SAFE_INTEGER: i64 = (1 << 53) - 1;
pub fn safe_integer(v: &Value) -> Option<i64> {
    let n = v.as_f64()?;
    (n.fract() == 0.0 && n.abs() <= MAX_SAFE_INTEGER as f64).then_some(n as i64)
}
pub fn int_range(text: &str, max: i64, label: &str) -> Result<i64> {
    let n = text
        .parse::<i64>()
        .ok()
        .filter(|_| text.bytes().all(|b| b.is_ascii_digit()));
    n.filter(|n| (1..=max).contains(n)).ok_or_else(|| {
        if max == MAX_SAFE_INTEGER {
            format!("{label} 需要正整数。").into()
        } else {
            format!("{label} 须为 1–{max} 的整数。").into()
        }
    })
}
pub fn safe_text<'a>(s: &'a str, max: usize, label: &str) -> Result<&'a str> {
    if s.trim().is_empty() || s.chars().count() > max || s.chars().any(char::is_control) {
        return Err(format!("{label} 须为 1–{max} 字且不含控制字符。").into());
    }
    Ok(s.trim())
}
pub fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64() != Some(0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}
pub fn js_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Object(_) => "[object Object]".into(),
        Value::Array(items) => items
            .iter()
            .map(|v| {
                if v.is_null() {
                    String::new()
                } else {
                    js_string(v)
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        _ => huiyu_core::canonical::stringify(v),
    }
}

#[cfg(test)]
mod blood_cli_bench {
    use super::*;
    use crate::query::segment;
    use std::time::Instant;

    #[test]
    #[ignore]
    fn rust_cli_vs_blood_bench() {
        let raw = r#"{"action":"detail","kind":"outfit","id":"nene/school uniform"}"#;
        let mut samples = Vec::with_capacity(2001);
        let mut route = String::new();
        for _ in 0..2001 {
            let t0 = Instant::now();
            let val: Value = serde_json::from_str(raw).unwrap();
            check_scope(&val, "nene", true).unwrap();
            let call = Call::normalize("huiyu_query", &val).unwrap();
            call.validate().unwrap();
            let kind = call.params.get("kind").and_then(Value::as_str).unwrap();
            let id = call.params.get("id").and_then(Value::as_str).unwrap();
            let encoded = id.split('/').map(segment).collect::<Vec<_>>().join("/");
            route = format!("/api/muse/catalog/{kind}/{encoded}");
            samples.push(t0.elapsed().as_nanos());
        }
        samples.sort_unstable();
        println!(
            "RUST_CLI_BENCH cli_ns={}(route={})",
            samples[samples.len() / 2],
            route
        );
    }
}
