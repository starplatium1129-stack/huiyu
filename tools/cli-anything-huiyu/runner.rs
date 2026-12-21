#[path = "cli.rs"]
mod cli;
#[path = "http.rs"]
mod http;
#[path = "media.rs"]
mod media;
#[path = "setup.rs"]
mod setup;
#[path = "stdio.rs"]
mod stdio;
#[path = "transfer.rs"]
mod transfer;

use ::http::Method;
use base64::{Engine, engine::general_purpose::STANDARD};
use futures_util::{StreamExt, TryStreamExt, stream};
use http::Http;
use crate::{
    Params,
    arguments::{self, Call, key, new_key},
    query::segment,
    receipt::{Failure, Result, chat_receipt},
    transport::Client,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    io::{self, IsTerminal, Read, Write},
    path::{Path, PathBuf},
    sync::LazyLock,
    time::Duration,
};

const VERSION: &str = env!("CARGO_PKG_VERSION");
const NAME: &str = "cli-anything-huiyu";
static ENGINES: LazyLock<Value> = LazyLock::new(|| serde_json::from_str(include_str!("engine-manifest.json")).unwrap());
static SCHEMA: LazyLock<Vec<Value>> = LazyLock::new(external_tools);
fn external_tools() -> Vec<Value> {
    let scope = env("HUIYU_CLI_SCOPE").is_some();
    let local = Http::connect().is_ok_and(|h| h.mode == "local");
    let base: Vec<Value> = serde_json::from_str(arguments::TOOLS).unwrap();
    base.into_iter()
        .filter_map(|mut t| {
            let name = text(&t["name"]).to_owned();
            let p = &mut t["inputSchema"]["properties"];
            let actions = p["action"]["enum"].as_array_mut().unwrap();
            if scope {
                actions.retain(|a| arguments::SCOPED_ACTIONS.contains(&text(a)));
                if actions.is_empty() {
                    return None;
                }
            } else if name == "huiyu_setup" && !local {
                return None;
            } else if name == "huiyu_query" {
                actions.push(json!("wait"));
                p["timeout"] = json!({"type":"integer","default":300,"minimum":1});
                p["interval"] = json!({"type":"integer","minimum":2});
                p["batchKey"]["description"] = "job、wait、errors 或 preview 的批次编号。wait 等到完成或超时。".into();
            } else if name == "huiyu_vision" && local {
                actions.push(json!("upload"));
                p["path"] = json!({"type":"string","description":"本机图片路径，upload、interrogate 或 upscale 可用。"});
                p["family"] = json!({"type":"string"});
            } else if name == "huiyu_media" {
                actions.push(json!("video_wait"));
                p["timeout"] = json!({"type":"integer","default":1800,"minimum":1,"description":"video_wait 等待超时秒数（默认 1800）。"});
                p["interval"] = json!({"type":"integer","minimum":2,"description":"video_wait 轮询间隔秒数（默认 3）。"});
            }
            if name == "huiyu_draw" {
                for k in ["steps", "cfg"] {
                    p[k]["description"] = cli::bounds(false).into()
                }
            }
            if name == "huiyu_media" {
                for k in ["steps", "duration", "aspectRatio"] {
                    p[k]["description"] = cli::bounds(true).into()
                }
            }
            Some(t)
        })
        .collect()
}

fn env(k: &str) -> Option<String> {
    std::env::var(k).ok().filter(|s| !s.is_empty())
}
fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
fn rows(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}
fn err(e: impl std::fmt::Display) -> Failure {
    Failure::from(e.to_string())
}
fn digest(b: &[u8]) -> String {
    hex::encode(Sha256::digest(b))
}
fn target() -> Value {
    Http::connect().map(|h| h.target()).unwrap_or_default()
}
fn number(v: &Value, field: &str, min: u64, max: u64, default: u64) -> Result<u64> {
    v.get(field).map_or(Ok(default), |x| {
        x.as_u64().filter(|n| (min..=max).contains(n)).ok_or_else(|| format!("{field} 须为 {min}–{max} 的整数").into())
    })
}
fn alias(p: &mut Params, from: &str, to: &str) -> Result<()> {
    if let Some(v) = p.remove(from) {
        if p.get(to).is_some_and(|x| *x != v) {
            return Err(format!("{from} 与 {to} 冲突，请只提供 {to}").into());
        }
        p.insert(to.into(), v);
    }
    Ok(())
}
fn normalize(tool: &str, mut input: Value) -> Result<Value> {
    let a = text(&input["action"]).to_owned();
    let mut p = std::mem::take(input.as_object_mut().ok_or("arguments 须为对象")?);
    if tool == "huiyu_drawing" {
        if let Some(v) = p.remove("params") {
            if p.keys().any(|k| !matches!(k.as_str(), "action" | "key" | "batchKey" | "item")) {
                return Err("额外参数请放入 params".into());
            }
            for (k, x) in v.as_object().ok_or("params 须为对象")? {
                if k == "action" || p.contains_key(k) {
                    return Err(format!("重复字段 {k}").into());
                }
                p.insert(k.clone(), x.clone());
            }
        }
    } else if !tool.is_empty() {
        let schema = SCHEMA.iter().find(|s| s["name"] == tool).ok_or_else(|| format!("未知工具 {tool}"))?;
        let actions = &schema["inputSchema"]["properties"]["action"]["enum"];
        if !rows(actions).contains(&json!(a)) {
            return Err(format!("action={a} 无效，{tool} 支持 {actions}").into());
        }
    }
    alias(&mut p, "key", "batchKey")?;
    if a == "gallery_list" {
        alias(&mut p, "modelId", "model")?
    } else {
        alias(&mut p, "model", "modelId")?
    }
    match a.as_str() {
        "catalog" | "gallery_list" => {
            alias(&mut p, "limit", "pageSize")?;
            alias(&mut p, "page-size", "pageSize")?
        }
        "recent" | "errors" | "memory_search" => alias(&mut p, "pageSize", "limit")?,
        "interrogate" | "upscale" | "upload" => {
            alias(&mut p, "imagePath", "path")?;
            alias(&mut p, "filePath", "path")?
        }
        _ => {}
    }
    if matches!(a.as_str(), "draw" | "batch" | "upscale" | "interrogate" | "voice_say" | "video_create" | "video_batch") {
        alias(&mut p, "requestKey", "batchKey")?
    }
    Ok(Value::Object(p))
}
fn properties(a: &str) -> &'static Value {
    let a = match a {
        "video_save" | "video_wait" => "video_job",
        "gallery_save" => "gallery_show",
        "wait" => "job",
        _ => a,
    };
    if a.starts_with("setup_") {
        return SCHEMA.iter().find(|s| s["name"] == "huiyu_setup").map_or(&Value::Null, |s| &s["inputSchema"]["properties"]);
    }
    SCHEMA
        .iter()
        .map(|s| &s["inputSchema"]["properties"])
        .find(|p| rows(&p["action"]["enum"]).iter().any(|x| x == a))
        .unwrap_or(&Value::Null)
}
fn validate(a: &str, v: &Value) -> Result<()> {
    let schema = properties(a);
    for (k, x) in v.as_object().unwrap() {
        let spec = &schema[k];
        if spec.is_null() || matches!(k.as_str(), "action" | "since" | "before" | "favorite" | "shots") {
            continue;
        }
        let ty = &spec["type"];
        let valid = match text(ty) {
            "boolean" => x.is_boolean(),
            "integer" => arguments::safe_integer(x).is_some(),
            "number" => x.is_number(),
            "string" => x.is_string(),
            "array" => x.is_array(),
            "object" => x.is_object(),
            _ => true,
        };
        if !valid {
            return Err(format!("{k} 需要 {ty}").into());
        }
        if let Some(options) = spec["enum"].as_array()
            && !options.contains(x)
        {
            return Err(format!("{k} 可选值 {}", spec["enum"]).into());
        }
        if let Some(n) = x.as_f64() {
            // Model-specific upper bounds are resolved by the gateway.
            let min = if k == "cfg" { Some(0.) } else { spec["minimum"].as_f64() };
            let max = if matches!(k.as_str(), "cfg" | "steps") { None } else { spec["maximum"].as_f64() };
            if let Some(lo) = min
                && n < lo
            {
                return Err(format!("{k} 至少为 {lo}").into());
            }
            if let Some(hi) = max
                && n > hi
            {
                return Err(format!("{k} 最大为 {hi}").into());
            }
        }
    }
    Ok(())
}
async fn run(tool: &str, input: Value, opts: &Value, meta: &Value) -> Result<Value> {
    let mut v = normalize(tool, input)?;
    let a = text(&v["action"]).to_owned();
    let a = a.as_str();
    let scoped = env("HUIYU_CLI_SCOPE").or_else(|| meta["scope"].as_str().map(String::from));
    let agent = scoped.clone().or_else(|| meta["agent"].as_str().map(String::from)).or_else(|| env("HUIYU_CLI_AGENT")).unwrap_or_default();
    if !agent.is_empty() || scoped.is_some() {
        arguments::check_scope(&v, &agent, scoped.is_some())?
    }
    let cli = tool.is_empty();
    if a.starts_with("setup_") || matches!(a, "voice_stop" | "voice_engine") {
        if !cli {
            validate(a, &v)?;
            let allowed_mcp = matches!(
                a,
                "setup_status"
                    | "setup_operation"
                    | "setup_resource"
                    | "setup_local_python"
                    | "setup_voice_plan"
                    | "setup_voice_prepare"
                    | "setup_voice_start"
                    | "setup_voice_stop"
                    | "setup_service"
            );
            if tool != "huiyu_setup" || !allowed_mcp {
                return Err("仅 huiyu_setup 可调用本机向导与服务控制".into());
            }
            for k in v.as_object().unwrap().keys() {
                let ok = matches!(k.as_str(), "action" | "port")
                    || match a {
                        "setup_operation" => k == "id",
                        "setup_resource" => matches!(k.as_str(), "id" | "yes" | "wait" | "timeout" | "interval"),
                        "setup_local_python" => matches!(k.as_str(), "path" | "yes"),
                        "setup_voice_plan" => k == "engine",
                        "setup_voice_prepare" => matches!(k.as_str(), "engine" | "yes" | "wait" | "timeout" | "interval"),
                        "setup_voice_start" => matches!(k.as_str(), "engine" | "voice" | "noWait" | "timeout" | "interval"),
                        "setup_voice_stop" => matches!(k.as_str(), "noWait" | "timeout" | "interval"),
                        "setup_service" => matches!(k.as_str(), "service" | "serviceAction" | "noWait" | "timeout" | "interval"),
                        _ => false,
                    };
                if !ok {
                    return Err(format!("{a} 不支持 {k}").into());
                }
            }
        }
        let sub = a.strip_prefix("setup_").unwrap_or(a);
        return setup::run(sub, &v).await;
    }
    if a == "voice_start" {
        if !cli {
            return Err("MCP 模式请使用 huiyu_setup(action=\"setup_voice_start\") 启动本机语音引擎".into());
        }
        if v.get("port").is_some() || Http::connect().is_ok_and(|h| h.mode == "local") {
            return setup::run("voice_start", &v).await;
        }
        let h = Http::connect()?;
        let mut body = Params::new();
        for k in ["engine", "voice"] {
            if let Some(val) = v.get(k).filter(|x| !x.is_null()) {
                body.insert(k.into(), val.clone());
            }
        }
        return Client(&h).post("/api/muse/voice/prepare", body).await;
    }
    if a == "voice_status" && cli && scoped.is_none() {
        let local_no_token = Http::connect().is_ok_and(|h| h.mode == "local" && !h.credentials().2);
        if v.get("port").is_some() || local_no_token {
            return setup::voice_local_status(&v).await;
        }
    }
    if matches!(a, "key" | "status" | "queue") && v.as_object().unwrap().len() != 1 {
        return Err(format!("{a} 不接受额外参数").into());
    }
    if a == "voice_say" && !(1..=500).contains(&text(&v["text"]).trim().chars().count()) {
        return Err("text 需要 1–500 字".into());
    }
    if a == "key" {
        return Ok(json!({"requestKey":new_key(&agent)}));
    }
    let h = Http::connect()?;
    let client = Client(&h);
    if cli && (a.starts_with("qq_") || a.starts_with("desktop_")) {
        return media::channel(&h, a, v, opts).await;
    }
    if cli && matches!(a, "draw" | "batch" | "video_create" | "video_preview" | "video_batch") {
        media::prepare(&h, a, &mut v).await?;
        if v["dryRun"] == true && opts["wait"] == true {
            return Err("dryRun 与 wait 冲突".into());
        }
        if a == "draw" && opts["out"].is_string() && v["variants"].as_u64().unwrap_or(1) != 1 {
            return Err("out 只能保存单张图".into());
        }
        if v["dryRun"] != true {
            alias(v.as_object_mut().unwrap(), "requestKey", "batchKey")?
        }
        if scoped.is_some() {
            arguments::check_scope(&v, &agent, true)?
        }
    }
    validate(a, &v)?;
    if cli && a == "upscale" && v.get("path").is_none() && v.get("initImage").is_none() {
        return Err("请指定图片路径或 --image-id".into());
    }
    if cli && a == "interrogate" && (v["layout"] == true || v.get("subjectMode").is_some()) && v["assist"] != true {
        return Err("layout 与 subjectMode 需要 assist".into());
    }
    if matches!(a, "upload" | "upscale" | "interrogate") && (v.get("path").is_some() || a == "upload") {
        if !cli && (h.mode != "local" || scoped.is_some()) {
            return Err("path 仅限本机直连".into());
        }
        if let Some(mut r) = media::vision(&h, a, &mut v).await? {
            if let Some(path) = opts["outJson"].as_str() {
                r["savedJsonPath"] = media::write(path, &serde_json::to_vec_pretty(&r).unwrap())?
            }
            return Ok(r);
        }
    }
    if cli && a == "video_upload" {
        return media::video_upload(&h, text(&v["path"]), text(&v["kind"]), text(&v["mode"])).await;
    }
    if cli && matches!(a, "doctor" | "guide") || a == "status" {
        return media::diagnose(&h, a).await;
    }

    if a == "wait" || a == "save" {
        return transfer::batch(&h, &v, opts, None).await.map_err(|e| if let Some(k) = v["batchKey"].as_str() { e.key(k) } else { e });
    }
    if matches!(a, "video_save" | "gallery_save") && !cli {
        return Err("该操作仅限 CLI".into());
    }
    let mcp_wait_opts = if a == "video_wait" && !cli {
        let mut o = serde_json::Map::new();
        if let Some(t) = v.as_object_mut().unwrap().remove("timeout") {
            o.insert("timeout".into(), t);
        }
        if let Some(i) = v.as_object_mut().unwrap().remove("interval") {
            o.insert("interval".into(), i);
        }
        Value::Object(o)
    } else {
        Value::Null
    };
    let action = match a {
        "video_wait" | "video_save" => "video_job",
        "gallery_save" => "gallery_show",
        _ => a,
    };
    let mut payload = json!({"action":action});
    for k in ["action", "item", "batchKey"] {
        if let Some(x) = v.as_object_mut().unwrap().remove(k)
            && k != "action"
        {
            payload[k] = x
        }
    }
    let params = std::mem::take(v.as_object_mut().unwrap());
    for k in ["engine", "format", "byRequest", "batch", "modelId", "character"] {
        if let Some(x) = params.get(k) {
            payload[k] = x.clone()
        }
    }
    if matches!(a, "video_create" | "video_batch" | "voice_say") && payload.get("batchKey").is_none() {
        payload["batchKey"] = new_key(&agent).into()
    }
    let call = Call::from_parts(action, &payload, params)?;
    call.validate()?;
    if a == "voice_say" {
        let id = call.required_key()?;
        let mut params = call.params;
        let inline_base64 = params.remove("base64") == Some(Value::Bool(true));
        params.insert("requestKey".into(), id.into());
        params.entry("language").or_insert("ja".into());
        let mut r = client.post("/api/muse/voice/synthesize", params).await.map_err(|e| e.key(id))?;
        if payload["engine"].is_string() && r["engineId"] != payload["engine"] {
            return Err(Failure::new("VOICE_ENGINE_MISMATCH", "engineId 与请求不符").key(id));
        }
        let b = STANDARD.decode(text(&r["data"])).map_err(err)?;
        if b.is_empty() || r["bytes"] != b.len() || r["sha256"] != digest(&b) {
            return Err(Failure::new("VOICE_INTEGRITY_MISMATCH", "语音长度或哈希不符").key(id));
        }
        if let Some(path) = opts["out"].as_str() {
            r["path"] = media::write(path, &b)?;
            r.as_object_mut().unwrap().remove("data");
        } else if !cli || !inline_base64 {
            let ext = if r["mimeType"] == "audio/wav" || payload["format"] == "wav" { "wav" } else { "mp3" };
            let path = PathBuf::from(env("HUIYU_CLI_OUTPUT_DIR").unwrap_or_else(|| ".".into())).join(format!("huiyu-voice-{id}.{ext}"));
            r["path"] = media::write(&path.to_string_lossy(), &b)?;
            r.as_object_mut().unwrap().remove("data");
        }
        r["verified"] = true.into();
        return Ok(r);
    }
    let root = env("HUIYU_CLI_OUTPUT_DIR").unwrap_or_else(|| ".".into());
    let mut result = match crate::dispatch(&client, call, &agent, Path::new(&root)).await {
        Err(e) if a == "models" && e.status.map(|s| s.as_u16()) == Some(404) => media::legacy_models(&client, &payload).await,
        x => x?,
    };
    if matches!(a, "draw" | "batch" | "upscale") && opts["wait"] == true {
        let k = key(result.get("batchKey"), "batchKey")?.to_owned();
        return transfer::batch(&h, &json!({"action":"wait","batchKey":k}), opts, Some(result)).await.map_err(|e| e.key(&k));
    }
    if (cli && (a.starts_with("video_") || a == "gallery_save")) || a == "video_wait" {
        let finish_opts = if cli { opts } else { &mcp_wait_opts };
        return media::finish(&h, a, &payload, result, finish_opts)
            .await
            .map_err(|e| if let Some(k) = payload["batchKey"].as_str() { e.key(k) } else { e });
    }
    if a == "interrogate"
        && let Some(path) = opts["outJson"].as_str()
    {
        result["savedJsonPath"] = media::write(path, &serde_json::to_vec_pretty(&result).unwrap())?
    }
    if a == "preview" {
        media::preview(&mut result, &payload, opts)?
    }
    if result["preview"]["available"] == true
        && let Err(e) = media::preview(&mut result["preview"], &payload, &Value::Null)
    {
        result["preview"] = json!({"available":false,"code":e.code,"message":e.message})
    }
    Ok(result)
}

pub fn main() {
    let mut args: Vec<_> = std::env::args().skip(1).collect();
    let invoked = env("HUIYU_CLI_INVOKED_EXE")
        .map(PathBuf::from)
        .or_else(|| std::env::current_exe().ok());
    if args.is_empty() && invoked.is_some_and(|p| p.file_stem().unwrap_or_default().eq_ignore_ascii_case("huiyu-mcp"))
    {
        args = vec!["mcp".into()]
    }
    if args.iter().filter(|a| !matches!(a.as_str(), "--json" | "--compact")).count() == 1
        && args.iter().any(|a| matches!(a.as_str(), "-v" | "--version" | "version"))
    {
        if io::stdout().is_terminal() && !args.iter().any(|s| s == "--json") {
            println!("{NAME} {VERSION}")
        } else {
            println!("{}", json!({"name":NAME,"version":VERSION}))
        }
        return;
    }
    let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(4).enable_all().build().unwrap();
    if let Err(e) = rt.block_on(cli::execute(&args)) {
        eprintln!("{}", e.receipt(args.iter().find(|a| !a.starts_with('-')).map_or("help", String::as_str), target()));
        std::process::exit(1)
    }
}
