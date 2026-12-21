use super::*;
static COMMANDS: LazyLock<Value> = LazyLock::new(|| serde_json::from_str(include_str!("commands.json")).unwrap());
pub fn bounds(video: bool) -> String {
    let p = &ENGINES["parameters"];
    if video {
        return format!(
            "基础时长 {} 秒，画幅、时长和步数以模型为准。",
            p["video"]["legacy"]["DURATIONS"].as_object().unwrap().keys().cloned().collect::<Vec<_>>().join("、")
        );
    }
    let range =
        |id: &str| format!("步数 {}–{}，CFG {}–{}", p[id]["steps"]["min"], p[id]["steps"]["max"], p[id]["cfg"]["min"], p[id]["cfg"]["max"]);
    format!("Anima / Krea 2：{}；Qwen / MOSS：{}。固定采样由具体模型决定。", range("anima"), range("nativeImage"))
}
fn help(topics: &[&str], small: bool) -> Result<Value> {
    let mut cmds = match topics {
        [] => COMMANDS.clone(),
        [k] => json!({(*k):COMMANDS[*k]}),
        [k, s] => json!({(topics.join(" ")):COMMANDS[*k]["subcommands"][*s]}),
        _ => return Err("help [命令] [子命令]".into()),
    };
    for (k, v) in cmds.as_object_mut().unwrap() {
        if v.is_null() {
            return Err(format!("未知命令 {k}").into());
        }
        if k == "invoke" {
            v["tool"] = serde_json::from_str(arguments::LEGACY).unwrap()
        }
        if matches!(k.as_str(), "draw" | "batch" | "video" | "video create" | "video preview") {
            v["about"] = format!("{} {}", text(&v["about"]), bounds(k.starts_with("video"))).into()
        }
        if small && topics.is_empty() && let Some(obj) = v.as_object_mut() {
            let subs = obj
                .get("subcommands")
                .and_then(Value::as_object)
                .map(|m| m.keys().cloned().collect::<Vec<_>>());
            let mut brief = serde_json::Map::new();
            if let Some(u) = obj.get("usage") {
                brief.insert("usage".into(), u.clone());
            }
            if let Some(a) = obj.get("about") {
                brief.insert("about".into(), a.clone());
            }
            if let Some(s) = subs {
                brief.insert("subcommands".into(), json!(s));
            }
            *obj = brief;
        }
    }
    Ok(json!({"name":NAME,"version":VERSION,"skill":null,"commands":cmds}))
}
fn field(raw: &str) -> String {
    if let Some(m) = ENGINES["parameterMapping"].as_object().unwrap().values().find(|m| m["cli"] == raw) {
        return text(&m["mcp"]).into();
    }
    match raw {
        "outfit" => "outfitId",
        "lora" => "loraId",
        "style-lora" => "styleLoraId",
        "mask" => "maskImage",
        "source-task" => "sourceTaskId",
        "image-id" => "initImage",
        "preview" => "includePreview",
        "gallery" => "id",
        _ => {
            let mut upper = false;
            return raw
                .chars()
                .filter_map(|c| {
                    if c == '-' {
                        upper = true;
                        None
                    } else if upper {
                        upper = false;
                        Some(c.to_ascii_uppercase())
                    } else {
                        Some(c)
                    }
                })
                .collect();
        }
    }
    .into()
}
fn value(k: &str, s: &str, action: &str) -> Result<Value> {
    let invalid = || Failure::from(format!("参数 {k} 的值无效：{s}"));
    let schema = properties(action);
    let scalar = match k {
        "timeout" | "interval" | "remotePort" | "shot" | "wait" | "port" => "integer",
        "teaCache" => "switch",
        _ => text(&schema[k]["type"]),
    };
    if scalar == "integer" {
        return s.parse::<u64>().map(Value::from).map_err(|_| invalid());
    }
    if scalar == "number" {
        return s.parse::<f64>().ok().filter(|n| n.is_finite()).map(Value::from).ok_or_else(invalid);
    }
    match k {
        "teaCache" => match s {
            "on" => Ok(true.into()),
            "off" => Ok(false.into()),
            _ => Err(invalid()),
        },
        "styleLoras" => serde_json::from_str::<Value>(s).ok().filter(|v| v.is_array() && rows(v).len() <= 2).ok_or_else(invalid),
        _ => Ok(s.into()),
    }
}
fn parse(spec: &Value, a: &str, display: &str, args: &[&str]) -> Result<(Value, Value)> {
    let mut v = json!({"action":a});
    let mut o = json!({});
    let mut pos = vec![];
    let mut args = args.iter().copied();
    while let Some(arg) = args.next() {
        if arg == "--" {
            pos.extend(args);
            break;
        }
        let Some(flag) = arg.strip_prefix("--") else {
            pos.push(arg);
            continue;
        };
        let (k, inline) = flag.split_once('=').map_or((flag, None), |(k, x)| (k, Some(x)));
        let has = |name: &str| rows(&spec[name]).iter().any(|x| x == k);
        if !has("options") {
            return Err(format!("未知参数 --{k}，{display} 可用参数 {}", spec["options"]).into());
        }
        let name = field(k);
        let x = if has("booleans") {
            if inline.is_some() {
                return Err(format!("--{k} 不需要值").into());
            }
            json!(true)
        } else {
            value(&name, inline.or_else(|| args.next().filter(|s| !s.starts_with("--"))).ok_or_else(|| format!("--{k} 缺少值"))?, a)?
        };
        if has("multiple") {
            if v[&name].is_null() {
                v[&name] = json!([])
            }
            v[&name].as_array_mut().unwrap().push(x)
        } else if !a.starts_with("setup_")
            && !matches!(a, "voice_start" | "voice_stop" | "voice_engine" | "voice_status")
            && !a.ends_with("_inbox")
            && matches!(
                name.as_str(),
                "out" | "outJson" | "outDir" | "singleConnection" | "wait" | "timeout" | "interval" | "all" | "shot" | "concat"
            )
        {
            o[name] = x
        } else {
            v[name] = x
        }
    }
    let max = spec["args"].as_u64().unwrap_or(0);
    if !(spec["minArgs"].as_u64().unwrap_or(max)..=max).contains(&(pos.len() as u64)) {
        return Err(format!("用法 {display} {}", text(&spec["usage"])).into());
    }
    let p = v.as_object_mut().unwrap();
    if p.remove("noSemantic").is_some() && p.insert("semantic".into(), false.into()).is_some() {
        return Err("--semantic 与 --no-semantic 冲突".into());
    }
    if a != "preview" {
        alias(p, "maxEdge", "previewMaxEdge")?
    }
    if a == "video_retry" {
        alias(p, "key", "requestKey")?
    }
    if let Some(&x) = pos.first() {
        match a {
            "detail" => {
                v["kind"] = x.into();
                v["id"] = pos[1].into()
            }
            "upload" | "video_upload" | "upscale" => v["path"] = x.into(),
            "interrogate" if x == "status" && v.as_object().unwrap().len() == 1 => v["action"] = "interrogate_status".into(),
            "interrogate" => v["path"] = x.into(),
            "batch" | "video_batch" => v["file"] = x.into(),
            "voice_say" => v["text"] = media::stdin_text(x)?.trim().into(),
            "voice_engine" => v["engine"] = x.into(),
            "setup_service" => {
                v["service"] = x.into();
                v["serviceAction"] = pos[1].into();
            }
            "memory_search" => v["search"] = x.into(),
            "storyboard" => v["blueprintId"] = x.into(),
            "gallery_show" | "gallery_save" | "studio_project" | "card_show" => v["id"] = x.into(),
            _ if a.starts_with("desktop_") || a.starts_with("qq_") => o["args"] = json!(pos),
            _ => v["batchKey"] = x.into(),
        }
    }
    if matches!(a, "save" | "video_save" | "gallery_save") {
        let dest = if o["all"] == true { "outDir" } else { "out" };
        o[dest] = pos[1].into()
    }
    if o["out"].is_string() && o["outDir"].is_string() || o["all"] == true && v.get("item").is_some() {
        return Err("out/outDir 或 all/item 冲突".into());
    }
    if matches!(a, "draw" | "batch" | "upscale" | "video_create" | "video_batch")
        && (o["out"].is_string() || o["outDir"].is_string() || o["concat"] == true)
    {
        o["wait"] = true.into()
    }
    for k in ["out", "outDir", "outJson"] {
        if o.get(k).is_some() && text(&o[k]).trim().is_empty() {
            return Err(format!("{k} 路径不能为空").into());
        }
    }
    if o["singleConnection"] == true && !o["out"].is_string() && !o["outDir"].is_string() {
        return Err("single-connection 需要输出路径".into());
    }
    if o.get("timeout").is_some() && o["wait"] != true && !matches!(a, "wait" | "video_wait") {
        return Err("timeout 需要 wait 或输出路径".into());
    }
    if matches!(a, "draw" | "upscale" | "wait") && o["out"].as_str().is_some_and(|s| !s.to_ascii_lowercase().ends_with(".png")) {
        return Err("out 需要 .png 路径".into());
    }
    if v["dryRun"] == true && o["wait"] == true {
        return Err("--dry-run 不可与等待或输出同时使用".into());
    }
    number(&o, "timeout", 1, 2147483, 300)?;
    number(&o, "interval", 2, 2147483, 2)?;
    if v["prompt"] == "-" {
        v["prompt"] = media::stdin_text("-")?.into()
    }
    Ok((v, o))
}
pub fn compact(r: &mut Value, a: &str) {
    if a == "models" && r["models"].is_array() {
        let mut models = r["models"].take();
        for m in models.as_array_mut().unwrap() {
            if let Some(p) = m.as_object_mut() {
                p.retain(|k, _| {
                    matches!(
                        k.as_str(),
                        "id" | "family"
                            | "available"
                            | "zeroPython"
                            | "defaultSize"
                            | "multiCast"
                            | "mossLayout"
                            | "teaCache"
                            | "mossAcceleration"
                    )
                });
                p.entry("zeroPython").or_insert(false.into());
            }
        }
        *r = json!({"models":models,"defaultModelId":r["defaultModelId"],"defaultMossModelId":r["defaultMossModelId"],"standaloneUpscale":r["standaloneUpscale"],"loraCount":rows(&r["loras"]).len(),"styleLoraCount":rows(&r["styleLoras"]).len()});
    }
    if r["items"].is_array() {
        if rows(&r["items"]).len() == 1 && r["batchKey"].is_string() {
            r.as_object_mut().unwrap().remove("job");
        }
        r.as_object_mut().unwrap().remove("batches");
        for x in r["items"].as_array_mut().unwrap() {
            match a {
                "catalog" => {
                    *x = json!({"id":x["id"],"kind":x["kind"],"title":x.get("displayTitle").unwrap_or(&x["title"]),"character":x["character"],"rating":x["rating"]})
                }
                "gallery_list" => {
                    *x = json!({"id":x["id"],"kind":x.get("mediaType").unwrap_or(&x["kind"]),"model":x.get("modelId").unwrap_or(&x["model"]),"character":x["character"],"createdAt":x["createdAt"]})
                }
                _ => {}
            }
        }
    }
}
async fn command(args: &[&str], small: bool) -> Result<Value> {
    let name = args.first().copied().unwrap_or("help");
    if matches!(name, "help" | "-h" | "--help") {
        return help(args.get(1..).unwrap_or_default(), small);
    }
    let mut spec = &COMMANDS[name];
    let mut a = name.to_owned();
    let mut display = name.to_owned();
    let mut start = 1;
    if spec.is_null() {
        return Err(format!("未知命令 {name}").into());
    }
    if spec["subcommands"].is_object() {
        if args.len() == 1 || matches!(args[1], "help" | "--help" | "-h") {
            return help(&[name], small);
        }
        spec = &spec["subcommands"][args[1]];
        if spec.is_null() {
            return Err(format!("未知子命令 {}", args[1]).into());
        }
        a = format!("{name}_{}", args[1].replace('-', "_"));
        display = format!("{name} {}", args[1]);
        start = 2;
    }
    if args[start..].iter().any(|s| matches!(*s, "-h" | "--help")) {
        return help(&args[..start], small);
    }
    let a = match a.as_str() {
        "memory" => "memory_search",
        "cards_list" => "card_list",
        "cards_show" => "card_show",
        "studio_storyboard" => "storyboard",
        k => k,
    };
    let (v, o) = parse(spec, a, &display, &args[start..])?;
    match a {
        "mcp-config" => {
            let exe = env("HUIYU_CLI_INVOKED_EXE")
                .map(PathBuf::from)
                .unwrap_or(std::env::current_exe().map_err(err)?);
            let m = exe.with_file_name("huiyu-mcp.exe");
            let mut entry = if m.exists() { json!({"command":m}) } else { json!({"command":exe,"args":["mcp"]}) };
            entry["env"] = json!({"HUIYU_CLI_TOKEN":"<本机连接密钥>","HUIYU_CLI_AGENT":"assistant"});
            Ok(json!({"mcpServers":{"huiyu":entry}}))
        }
        "mcp" | "invoke" if a == "mcp" || v["stream"] == true => {
            stdio::serve(a == "mcp", small).await?;
            Ok(Value::Null)
        }
        "invoke" => stdio::invoke("huiyu_drawing", media::load("-")?, &Value::Null, false, small).await,
        _ => {
            let mut r = run("", v, &o, &Value::Null).await?;
            if small {
                compact(&mut r, a)
            }
            Ok(r)
        }
    }
}
pub async fn execute(argv: &[String]) -> Result<()> {
    let args = |v: &[String]| v.iter().filter(|x| !matches!(x.as_str(), "--compact" | "--json")).cloned().collect::<Vec<_>>();
    let interactive = args(argv).is_empty() && io::stdin().is_terminal();
    let mut last = String::new();
    loop {
        let mut raw = argv.to_vec();
        if interactive {
            eprint!("huiyu> ");
            let mut line = String::new();
            if io::stdin().read_line(&mut line).map_err(err)? == 0 || matches!(line.trim(), "exit" | "quit") {
                break;
            }
            let mut quote = None;
            let mut word = String::new();
            for c in line.chars() {
                if quote == Some(c) {
                    quote = None
                } else if quote.is_none() && matches!(c, '\'' | '"') {
                    quote = Some(c)
                } else if quote.is_none() && c.is_whitespace() {
                    if !word.is_empty() {
                        raw.push(std::mem::take(&mut word))
                    }
                } else {
                    word.push(c)
                }
            }
            if quote.is_some() {
                eprintln!("请补全引号");
                continue;
            }
            if !word.is_empty() {
                raw.push(word)
            }
            for x in &mut raw {
                if x == "@last" {
                    *x = last.clone()
                }
            }
        }
        let words = args(&raw);
        let parts = words.iter().map(String::as_str).collect::<Vec<_>>();
        match command(&parts, raw.iter().any(|x| x == "--compact")).await {
            Ok(r) if !r.is_null() => {
                if let Some(k) = r["batchKey"].as_str() {
                    last = k.into()
                }
                if io::stdout().is_terminal() && !raw.iter().any(|x| x == "--json") { println!("{r:#}") } else { println!("{r}") }
            }
            Err(e) if interactive => eprintln!("{}", e.message),
            Err(e) => return Err(e),
            _ => {}
        }
        if !interactive {
            break;
        }
    }
    Ok(())
}
