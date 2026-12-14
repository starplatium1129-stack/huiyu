use super::*;
use std::io::BufRead;
use tokio::task::JoinSet;
const MAX: u64 = 12 * 1024 * 1024;

fn rpc_error(id: &Value, code: i32, msg: &str) -> Value {
    json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":msg}})
}
pub async fn invoke(tool: &str, v: Value, meta: &Value, mcp: bool, compact: bool) -> Result<Value> {
    let a = text(&v["action"]).to_owned();
    let mut r = run(tool, v, &Value::Null, meta).await?;
    if compact {
        cli::compact(&mut r, &a)
    }
    let mut images = vec![];
    if mcp && r.is_object() && matches!(a.as_str(), "preview" | "job" | "gallery_show" | "save" | "wait") {
        let img = if a == "preview" { &mut r } else { &mut r["preview"] };
        if let Some(p) = img.as_object_mut()
            && let Some(data) = p.remove("data")
        {
            images.push(json!({"type":"image","data":data,"mimeType":p["mimeType"]}))
        }
        if r["preview"].is_null() {
            r.as_object_mut().map(|p| p.remove("preview"));
        }
    }
    if !matches!(a.as_str(), "preview" | "memory_search" | "studio_projects" | "studio_project" | "card_list" | "card_show" | "storyboard")
        && !r["preview"]["available"].is_boolean()
    {
        r = chat_receipt(r)
    }
    Ok(if mcp { content(r, images) } else { r })
}
fn content(r: Value, mut images: Vec<Value>) -> Value {
    images.insert(0, json!({"type":"text","text":r.to_string()}));
    json!({"content":images,"structuredContent":r,"isError":r["ok"]==false})
}
async fn rpc(v: Value) -> Value {
    let id = &v["id"];
    let p = &v["params"];
    let result = match text(&v["method"]) {
        "initialize" => {
            json!({
                "protocolVersion": p["protocolVersion"].as_str().unwrap_or("2024-11-05"),
                "capabilities": {"tools": {}},
                "serverInfo": {"name": NAME, "version": VERSION},
                "instructions": "绘遇 AI-CG-Studio 工具：先用 huiyu_query(status/models/catalog) 或 huiyu_media(voice_status) 探测能力；本机语音未启动或需切换引擎时用 huiyu_setup(setup_voice_start/setup_voice_stop/setup_voice_plan/setup_voice_prepare/setup_service)；绘图或视频提交前先用 key 获取 batchKey，重试必须沿用原 batchKey，超时只查回执不重发；可用 wait / video_wait 一步等待完成。"
            })
        }
        "ping" => json!({}),
        "tools/list" => json!({"tools":*SCHEMA}),
        "tools/call" => {
            let tool = p["name"].as_str().filter(|s| !s.is_empty()).unwrap_or("unknown");
            invoke(tool, p["arguments"].clone(), &Value::Null, true, false)
                .await
                .unwrap_or_else(|e| content(e.receipt(p["arguments"]["action"].as_str().unwrap_or(tool), target()), vec![]))
        }
        _ => return rpc_error(id, -32601, "Method not found"),
    };
    json!({"jsonrpc":"2.0","id":id,"result":result})
}
fn send(v: Value, frame: bool) {
    let s = v.to_string();
    let mut out = io::stdout().lock();
    if frame {
        let _ = write!(out, "Content-Length: {}\r\n\r\n{s}", s.len());
    } else {
        let _ = writeln!(out, "{s}");
    }
    let _ = out.flush();
}
pub async fn serve(mcp: bool, compact: bool) -> Result<()> {
    // Read framing on the main thread. Only a complete response takes the stdout lock.
    let mut tasks = JoinSet::new();
    let mut input = io::BufReader::new(io::stdin());
    loop {
        let mut line = String::new();
        if input.by_ref().take(MAX + 1).read_line(&mut line).map_err(err)? == 0 {
            break;
        }
        if line.len() > MAX as usize {
            return Err("请求超过 12 MiB".into());
        }
        let s = line.trim_start_matches('\u{feff}').trim();
        if s.is_empty() {
            continue;
        }
        let frame = mcp && !s.starts_with('{') && s.contains(':');
        let parsed = if frame {
            let mut size = None;
            let mut header = s.to_owned();
            for _ in 0..32 {
                if let Some((k, v)) = header.split_once(':')
                    && k.eq_ignore_ascii_case("content-length")
                {
                    size = v.trim().parse::<usize>().ok()
                }
                header.clear();
                input.by_ref().take(8192).read_line(&mut header).map_err(err)?;
                if header.trim().is_empty() {
                    break;
                }
            }
            let mut b = vec![0; size.filter(|n| *n <= MAX as usize).ok_or("Content-Length 无效")?];
            input.read_exact(&mut b).map_err(err)?;
            serde_json::from_slice::<Value>(&b)
        } else {
            serde_json::from_str(s)
        };
        let Ok(v) = parsed else {
            send(
                if mcp { rpc_error(&Value::Null, -32700, "Parse error") } else { Failure::from("JSON 无效").receipt("invoke", target()) },
                frame,
            );
            continue;
        };
        if !mcp {
            let (name, args, meta) = if env("HUIYU_CLI_TRUST_HOST_META").as_deref() == Some("1") && v["__hostEnvelope"] == true {
                (v["tool"].as_str().filter(|s| !s.is_empty()).unwrap_or("huiyu_drawing"), &v["args"], &v["meta"])
            } else {
                ("huiyu_drawing", &v, &Value::Null)
            };
            send(
                invoke(name, args.clone(), meta, false, compact)
                    .await
                    .unwrap_or_else(|e| e.receipt(args["action"].as_str().unwrap_or("invoke"), target())),
                false,
            );
        } else if !v["method"].is_string() {
            send(rpc_error(&Value::Null, -32600, "Invalid Request"), frame)
        } else if !v["id"].is_null() {
            while tasks.try_join_next().is_some() {}
            if tasks.len() >= 32 {
                send(rpc_error(&v["id"], -32000, "并发请求过多"), frame);
                continue;
            }
            tasks.spawn(async move { send(rpc(v).await, frame) });
        }
    }
    while tasks.join_next().await.is_some() {}
    Ok(())
}
