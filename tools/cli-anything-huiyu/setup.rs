use super::*;
const SETTINGS: &str = "/api/inference/settings";
const OP: &str = "/api/local-setup/operation";
const PIXAI: &str = "/api/interrogate/setup/plan";
const VOICE_PLAN: &str = "/api/voice/setup/plan";
const IRODORI_PLAN: &str = "/api/voice/setup/irodori/plan";
const VOICE_ENGINES: &[&str] = &["off", "system", "openai-tts", "irodori-tts", "voxcpm2", "gpt-sovits-native", "gpt-sovits"];
const LOCAL_VOICE_ENGINES: &[&str] = &["irodori-tts", "gpt-sovits-native", "voxcpm2", "gpt-sovits"];
async fn probe(port: u64) -> Option<(Http, Value)> {
    let h = Http { mode: "setup", endpoint: format!("http://127.0.0.1:{port}") };
    let v = tokio::time::timeout(Duration::from_millis(900), Client(&h).get("/api/health")).await.ok()?.ok()?;
    (v["ok"] == true && v["app"] == "ai-cg-studio").then_some((h, v))
}
async fn discover(v: &Value) -> Result<(Http, Value)> {
    let missing = || Failure::new("LOCAL_GATEWAY_UNAVAILABLE", "未找到绘遇桌面网关，请启动桌面应用或指定 port");
    if v.get("port").is_some() {
        return probe(number(v, "port", 1, 65535, 3000)?).await.ok_or_else(missing);
    }
    if let Some(p) = env("HUIYU_LOCAL_PORT") {
        return probe(p.parse::<u16>().map_err(err)? as u64).await.ok_or_else(missing);
    }
    for (k, sub) in [
        ("AICS_DESKTOP_CONFIG_ROOT", ""),
        ("APPDATA", "com.aics.studio"),
        ("LOCALAPPDATA", "com.aics.studio"),
        ("HOME", ".config/com.aics.studio"),
    ] {
        if let Some(root) = env(k)
            && let Ok(b) = std::fs::read(Path::new(&root).join(sub).join("desktop-gateway.json"))
            && let Ok(d) = serde_json::from_slice::<Value>(&b)
            && let Some(p) = d["port"].as_u64().filter(|p| (1024..=65535).contains(p))
            && let Some(pair) = probe(p).await
        {
            return Ok(pair);
        }
    }
    futures_util::future::join_all((3000..3016).map(probe)).await.into_iter().flatten().next().ok_or_else(missing)
}
fn configured(v: &Value) -> &Value {
    v.get("configured").filter(|x| x.is_object()).unwrap_or(&v["active"])
}
fn valid(v: &Value) -> bool {
    let s = text(v);
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}
async fn settings(h: &Http, a: &str, v: &Value, health: Value) -> Result<Value> {
    let c = Client(h);
    let mut current = c.get(SETTINGS).await?;
    let mut cfg = configured(&current).clone();
    if a == "local_python" {
        let query = v["path"].as_str().map(|p| format!("?pythonPath={}", segment(p))).unwrap_or_default();
        let s = c.get(&format!("/api/inference/status{query}")).await?;
        let candidates=rows(&s["discovery"]["pythonCandidates"]).iter().map(|x|json!({"path":x["python"],"version":x["version"],"cuda":x["cuda"].as_bool().unwrap_or(true),"anima":x["anima"]==true,"adapters":x["adapters"]==true})).collect::<Vec<_>>();
        let fields = |x: &Value| {
            [("anima", "python"), ("adapters", "adapterPython")]
                .into_iter()
                .filter(|(f, k)| x[*f] == true && !rows(&current["environmentOverrides"]).iter().any(|y| y == k))
                .map(|(_, k)| k)
                .collect::<Vec<_>>()
        };
        let norm = |s: &str| s.replace('/', "\\").to_lowercase();
        let sel = candidates
            .iter()
            .find(|x| {
                if let Some(p) = v["path"].as_str() {
                    norm(text(&x["path"])) == norm(p)
                } else {
                    x["cuda"] == true && !fields(x).is_empty()
                }
            })
            .unwrap_or(&Value::Null);
        if v["yes"] == true {
            if sel["cuda"] != true || fields(sel).is_empty() || !cfg.is_object() {
                return Err(Failure::new("LOCAL_PYTHON_UNAVAILABLE", "没有可采用的 CUDA Python"));
            }
            for k in fields(sel) {
                cfg[k] = sel["path"].clone()
            }
            current = h.post(SETTINGS, &cfg).await?;
            cfg = configured(&current).clone();
        }
        return Ok(
            json!({"ok":true,"endpoint":h.endpoint,"dryRun":v["yes"]!=true,"candidates":candidates,"selected":sel,"configured":{"python":cfg["python"],"adapterPython":cfg["adapterPython"]},"restartRequired":current["restartRequired"]}),
        );
    }
    if a == "remote" && (v["enable"] == true || v["disable"] == true) {
        if !cfg.is_object() || v["enable"] == v["disable"] {
            return Err("enable 与 disable 冲突或缺少当前配置".into());
        }
        cfg["remoteServe"] = (v["enable"] == true).into();
        if v.get("remotePort").is_some() {
            cfg["remotePort"] = number(v, "remotePort", 1024, 65535, 3211)?.into()
        }
        if cfg["remoteServe"] == true && !valid(&cfg["remoteKey"]) {
            cfg["remoteKey"] = digest(&[uuid::Uuid::new_v4().as_bytes().as_slice(), uuid::Uuid::new_v4().as_bytes()].concat()).into()
        }
        current = h.post(SETTINGS, &cfg).await?;
        cfg = configured(&current).clone()
    }
    let mut out = json!({"ok":true,"endpoint":h.endpoint,"remoteServe":cfg["remoteServe"],"remotePort":cfg["remotePort"].as_u64().unwrap_or(3211),"remoteListening":current["remoteListening"],"hasRemoteKey":valid(&cfg["remoteKey"]),"restartRequired":current["restartRequired"]});
    if a == "status" {
        let (ctrl, op, tts, cfg_ctrl) = tokio::join!(
            c.get("/api/control/status"),
            c.get(OP),
            c.get("/api/tts-status"),
            c.get("/api/control/config"),
        );
        out["activeEngine"] = current["active"]["engine"].clone();
        out["configuredEngine"] = cfg["engine"].clone();
        out["videoEngine"] = cfg["videoEngine"].clone();
        let tts_val = tts.unwrap_or_default();
        let cfg_val = cfg_ctrl.unwrap_or_default();
        let voice = json!({
            "configuredEngine": cfg_val["ttsEngine"],
            "engineId": tts_val["engineId"],
            "engine": tts_val["engine"],
            "online": tts_val["online"] == true,
            "available": tts_val["available"] == true || tts_val["online"] == true,
            "activeVoice": tts_val["activeVoice"],
            "voices": tts_val["voices"],
        });
        return Ok(
            json!({"ok":true,"endpoint":h.endpoint,"port":h.endpoint.split(':').next_back().unwrap().parse::<u16>().unwrap(),"health":health,"controlReady":ctrl.is_ok(),"operation":op.unwrap_or_default()["operation"],"inference":out,"voice":voice}),
        );
    }
    if v["revealKey"] == true && out["hasRemoteKey"] == true {
        out["remoteKey"] = cfg["remoteKey"].clone()
    }
    Ok(out)
}
async fn wait_operation(c: &Client<'_>, id: &str, timeout: u64, interval: u64, out: &mut Value) -> Result<()> {
    let mut last_key = String::new();
    let poll = async {
        loop {
            let snap = c.get(&format!("{OP}?id={}", segment(id))).await?;
            let op = snap["operation"].clone();
            let st = text(&op["status"]).to_owned();
            let stage = text(&op["stage"]).to_owned();
            let msg = text(&op["message"]).to_owned();
            let pct = op.get("progress").or_else(|| op.get("percent")).cloned().unwrap_or(Value::Null);
            let key = format!("{st}|{stage}|{msg}|{pct}");
            if key != last_key {
                eprintln!("{}", json!({"event":"progress","operationId":id,"status":st,"stage":stage,"message":msg,"progress":pct}));
                last_key = key;
            }
            out["operation"] = op;
            if !matches!(st.as_str(), "running" | "pending" | "queued" | "waiting" | "cancelling" | "starting") {
                out["ok"] = matches!(st.as_str(), "succeeded" | "completed" | "").into();
                break;
            }
            tokio::time::sleep(Duration::from_secs(interval)).await
        }
        Ok::<_, Failure>(())
    };
    match tokio::time::timeout(Duration::from_secs(timeout), poll).await {
        Ok(x) => x?,
        Err(_) => out["timedOut"] = true.into(),
    }
    Ok(())
}

pub async fn voice_local_status(v: &Value) -> Result<Value> {
    let (h, _) = discover(v).await?;
    let c = Client(&h);
    let (tts, cfg, plan, irodori_plan) = tokio::join!(
        c.get("/api/tts-status?fresh=1"),
        c.get("/api/control/config"),
        c.get(VOICE_PLAN),
        c.get(IRODORI_PLAN),
    );
    let tts = tts?;
    let cfg = cfg.unwrap_or_default();
    let mut out = tts;
    let running = out["online"] == true;
    let available = out["available"] == true || running;
    out["ok"] = true.into();
    out["source"] = "local-gateway".into();
    out["endpoint"] = h.endpoint.into();
    out["configuredEngine"] = cfg["ttsEngine"].clone();
    out["running"] = running.into();
    out["coldStartReady"] = (available && !running).into();
    let mut summary = serde_json::Map::new();
    if let Ok(p) = plan
        && let Some(engines) = p["engines"].as_object()
    {
        for (k, info) in engines {
            summary.insert(
                k.clone(),
                json!({"label":info["label"],"ready":info["ready"],"supported":info["supported"],"missingSteps":info["missingSteps"]}),
            );
        }
    }
    if let Ok(ip) = irodori_plan {
        let ready = ip["installed"] == true
            || (ip["downloadBytes"].as_u64() == Some(0) && ip["supported"] == true);
        summary.insert(
            "irodori-tts".into(),
            json!({"label":"Irodori-TTS（本机）","ready":ready,"supported":ip["supported"],"downloadBytes":ip["downloadBytes"]}),
        );
    }
    if !summary.is_empty() {
        out["localEngines"] = Value::Object(summary);
    }
    Ok(out)
}

async fn voice_control(h: &Http, a: &str, v: &Value, timeout: u64, interval: u64) -> Result<Value> {
    let c = Client(h);
    let no_wait = v["noWait"] == true;
    if a == "voice_engine" {
        let engine = text(&v["engine"]).trim();
        if engine.is_empty() {
            return voice_local_status(v).await;
        }
        if !VOICE_ENGINES.contains(&engine) {
            return Err(format!("不支持的语音引擎 {engine}，可选：{}", VOICE_ENGINES.join(", ")).into());
        }
        let mut body = Params::new();
        body.insert("ttsEngine".into(), engine.into());
        let saved = c.post("/api/config", body).await?;
        let tts = c.get("/api/tts-status?fresh=1").await.unwrap_or_default();
        return Ok(json!({
            "ok": true,
            "action": "voice_engine",
            "endpoint": h.endpoint,
            "ttsEngine": saved["ttsEngine"],
            "running": tts["online"] == true,
            "available": tts["available"] == true || tts["online"] == true,
            "activeVoice": tts["activeVoice"],
            "voices": tts["voices"],
        }));
    }
    if a == "voice_stop" {
        let mut body = Params::new();
        body.insert("action".into(), "stop".into());
        let started = c.post("/api/service/voice", body).await?;
        let mut out = json!({"ok":true,"action":"voice_stop","endpoint":h.endpoint,"started":started});
        if !no_wait
            && let Some(op_id) = started["operation"]["id"].as_str()
        {
            wait_operation(&c, op_id, timeout, interval, &mut out).await?;
        }
        if let Ok(tts) = c.get("/api/tts-status?fresh=1").await {
            out["engineId"] = tts["engineId"].clone();
            out["running"] = (tts["online"] == true).into();
            out["online"] = tts["online"].clone();
            out["available"] = tts["available"].clone();
        }
        return Ok(out);
    }
    // voice_start
    let req_engine = text(&v["engine"]).trim();
    let voice = text(&v["voice"]).trim();
    if !req_engine.is_empty() {
        if !LOCAL_VOICE_ENGINES.contains(&req_engine) {
            return Err(format!("voice start 的 engine 须为 {}", LOCAL_VOICE_ENGINES.join(" / ")).into());
        }
        if req_engine == "irodori-tts" {
            c.post("/api/voice/irodori/probe", Params::new()).await?;
        }
        let mut body = Params::new();
        body.insert("ttsEngine".into(), req_engine.into());
        c.post("/api/config", body).await?;
    }
    let cfg = c.get("/api/control/config").await?;
    let active_engine = text(&cfg["ttsEngine"]).to_owned();
    if !LOCAL_VOICE_ENGINES.contains(&active_engine.as_str()) {
        let mut ready: Vec<String> = c
            .get(VOICE_PLAN)
            .await
            .ok()
            .and_then(|p| p["engines"].as_object().cloned())
            .map(|m| {
                m.into_iter()
                    .filter(|(_, info)| info["ready"] == true)
                    .map(|(k, _)| k)
                    .collect()
            })
            .unwrap_or_default();
        if let Ok(ip) = c.get(IRODORI_PLAN).await
            && (ip["installed"] == true || (ip["downloadBytes"].as_u64() == Some(0) && ip["supported"] == true))
        {
            ready.insert(0, "irodori-tts".into());
        }
        let mut f = Failure::new(
            if active_engine == "off" { "VOICE_DISABLED" } else { "VOICE_CLIENT_SIDE" },
            format!("当前桌面端语音引擎为 {active_engine}，请指定 --engine irodori-tts、gpt-sovits-native 或 voxcpm2 切换并启动"),
        );
        f.fields.insert("configuredEngine".into(), active_engine.into());
        f.fields.insert("readyEngines".into(), json!(ready));
        return Err(f);
    }
    if !voice.is_empty() {
        let mut body = Params::new();
        body.insert("voice".into(), voice.into());
        let prep = c.post("/api/voice/prepare", body).await?;
        let tts = c.get("/api/tts-status?fresh=1").await.unwrap_or_default();
        return Ok(json!({
            "ok": true,
            "action": "voice_start",
            "endpoint": h.endpoint,
            "engineId": prep["engineId"],
            "voice": prep["voice"],
            "prepareMs": prep["prepareMs"],
            "running": tts["online"] == true,
            "online": tts["online"] == true,
            "available": tts["available"] == true || tts["online"] == true,
            "activeVoice": tts["activeVoice"],
            "voices": tts["voices"],
        }));
    }
    let mut body = Params::new();
    body.insert("action".into(), "start".into());
    let started = c.post("/api/service/voice", body).await?;
    let mut out = json!({"ok":true,"action":"voice_start","endpoint":h.endpoint,"configuredEngine":active_engine,"started":started});
    if !no_wait
        && let Some(op_id) = started["operation"]["id"].as_str()
    {
        wait_operation(&c, op_id, timeout, interval, &mut out).await?;
    }
    if let Ok(tts) = c.get("/api/tts-status?fresh=1").await {
        out["engineId"] = tts["engineId"].clone();
        out["running"] = (tts["online"] == true).into();
        out["online"] = tts["online"].clone();
        out["available"] = tts["available"].clone();
        out["activeVoice"] = tts["activeVoice"].clone();
        out["voices"] = tts["voices"].clone();
    }
    Ok(out)
}

async fn voice_setup(h: &Http, a: &str, v: &Value, timeout: u64, interval: u64) -> Result<Value> {
    let c = Client(h);
    let engine = text(&v["engine"]).trim();
    if !engine.is_empty() && !matches!(engine, "irodori-tts" | "gpt-sovits-native" | "voxcpm2") {
        return Err("setup voice 的 engine 须为 irodori-tts、gpt-sovits-native 或 voxcpm2".into());
    }
    if engine == "irodori-tts" {
        let plan = c.get(IRODORI_PLAN).await?;
        let mut out = json!({
            "ok": true,
            "action": a,
            "endpoint": h.endpoint,
            "workspacePath": plan["workspacePath"],
            "planId": plan["planId"],
            "freeBytes": plan["freeBytes"],
            "engine": "irodori-tts",
            "spec": plan,
        });
        if a == "voice_plan" || v["yes"] != true {
            out["dryRun"] = true.into();
            return Ok(out);
        }
        let mut body = Params::new();
        body.insert("workspacePath".into(), out["workspacePath"].clone());
        body.insert("planId".into(), out["planId"].clone());
        body.insert("reviewed".into(), true.into());
        let started = c.post("/api/voice/setup/irodori/prepare", body).await?;
        if v["wait"] != true {
            out.as_object_mut().unwrap().extend(started.as_object().ok_or("缺少语音准备回执")?.clone());
            return Ok(out);
        }
        let op_id = started["operation"]["id"].as_str().or_else(|| started["operationId"].as_str()).ok_or("缺少 operationId")?;
        wait_operation(&c, op_id, timeout, interval, &mut out).await?;
        out["started"] = started;
        return Ok(out);
    }
    let (plan, irodori_plan) = if engine.is_empty() {
        let (p, ip) = tokio::join!(c.get(VOICE_PLAN), c.get(IRODORI_PLAN));
        (p?, ip.ok())
    } else {
        (c.get(VOICE_PLAN).await?, None)
    };
    let mut out = json!({
        "ok": true,
        "action": a,
        "endpoint": h.endpoint,
        "workspacePath": plan["workspacePath"],
        "planId": plan["planId"],
        "freeBytes": plan["freeBytes"],
    });
    if engine.is_empty() {
        let mut engines = plan["engines"].as_object().cloned().unwrap_or_default();
        if let Some(ip) = irodori_plan {
            engines.insert("irodori-tts".into(), ip);
        }
        out["engines"] = Value::Object(engines);
    } else {
        out["engine"] = engine.into();
        out["spec"] = plan["engines"][engine].clone();
    }
    if a == "voice_plan" || v["yes"] != true {
        out["dryRun"] = true.into();
        return Ok(out);
    }
    if engine.is_empty() {
        return Err("执行语音一键准备需要指定 --engine irodori-tts、gpt-sovits-native 或 voxcpm2".into());
    }
    let mut body = Params::new();
    body.insert("workspacePath".into(), plan["workspacePath"].clone());
    body.insert("planId".into(), plan["planId"].clone());
    body.insert("reviewed".into(), true.into());
    body.insert("engine".into(), engine.into());
    let started = c.post("/api/voice/setup/prepare", body).await?;
    if v["wait"] != true {
        out.as_object_mut().unwrap().extend(started.as_object().ok_or("缺少语音准备回执")?.clone());
        return Ok(out);
    }
    let op_id = started["operation"]["id"].as_str().or_else(|| started["operationId"].as_str()).ok_or("缺少 operationId")?;
    wait_operation(&c, op_id, timeout, interval, &mut out).await?;
    out["started"] = started;
    Ok(out)
}

async fn service_control(h: &Http, v: &Value, timeout: u64, interval: u64) -> Result<Value> {
    let service = text(&v["service"]).trim();
    let act = text(&v["serviceAction"]).trim();
    let supported = match service {
        "voice" | "comfy" => matches!(act, "start" | "stop"),
        "ollama" => act == "unload",
        "llama" => act == "stop",
        _ => false,
    };
    if !supported {
        return Err("服务操作须为 voice/comfy (start|stop)、ollama (unload) 或 llama (stop)".into());
    }
    let c = Client(h);
    let mut body = Params::new();
    body.insert("action".into(), act.into());
    let started = c.post(&format!("/api/service/{service}"), body).await?;
    let mut out = json!({"ok":true,"action":"service","service":service,"serviceAction":act,"endpoint":h.endpoint,"started":started});
    if v["noWait"] != true
        && let Some(op_id) = started["operation"]["id"].as_str()
    {
        wait_operation(&c, op_id, timeout, interval, &mut out).await?;
    }
    Ok(out)
}

pub async fn run(a: &str, v: &Value) -> Result<Value> {
    for k in ["yes", "wait", "noWait"] {
        if v.get(k).is_some_and(|x| !x.is_boolean()) {
            return Err(format!("{k} 须为布尔值").into());
        }
    }
    let default_timeout = match a {
        "voice_stop" => 60,
        "voice_start" | "service" => 240,
        "resource" | "pixai" => 1800,
        _ => 3600,
    };
    let timeout = number(v, "timeout", 1, 2147483, default_timeout)?;
    let interval = number(v, "interval", 2, 2147483, 2)?;
    let (h, health) = discover(v).await?;
    let c = Client(&h);
    let id = text(&v["id"]);
    if matches!(a, "status" | "local_python" | "remote") {
        return settings(&h, a, v, health).await;
    }
    if matches!(a, "voice_start" | "voice_stop" | "voice_engine") {
        return voice_control(&h, a, v, timeout, interval).await;
    }
    if matches!(a, "voice" | "voice_plan" | "voice_prepare") {
        return voice_setup(&h, a, v, timeout, interval).await;
    }
    if a == "service" {
        return service_control(&h, v, timeout, interval).await;
    }
    if matches!(a, "operation" | "cancel") {
        let mut r = if a == "cancel" {
            h.post("/api/local-setup/environment-cancel", &if id.is_empty() { json!({}) } else { json!({"operationId":id}) }).await?
        } else {
            c.get(&if id.is_empty() { OP.into() } else { format!("{OP}?id={}", segment(id)) }).await?
        };
        r["endpoint"] = h.endpoint.into();
        return Ok(r);
    }
    let m = text(&v["modelId"]);
    if a == "download" && m.is_empty() {
        return Err("download 需要 modelId".into());
    }
    let url = if a == "pixai" {
        PIXAI.into()
    } else {
        format!("/api/inference/setup/plan{}", if m.is_empty() { String::new() } else { format!("?modelId={}", segment(m)) })
    };
    let mut plan = c.get(&url).await?;
    if a == "plan" {
        plan["pixai"] = c.get(PIXAI).await.unwrap_or_default();
        plan["endpoint"] = h.endpoint.into();
        plan["ok"] = true.into();
        plan.as_object_mut().unwrap().retain(|k, _| {
            matches!(
                k.as_str(),
                "ok" | "endpoint"
                    | "workspacePath"
                    | "planId"
                    | "supported"
                    | "reasons"
                    | "warnings"
                    | "freeBytes"
                    | "hardware"
                    | "runtime"
                    | "activeEngine"
                    | "configuredEngine"
                    | "restartRequired"
                    | "workspaceMatches"
                    | "steps"
                    | "models"
                    | "resources"
                    | "pixai"
            )
        });
        return Ok(plan);
    }
    let mut body = json!({"workspacePath":plan["workspacePath"],"planId":plan["planId"],"reviewed":true});
    let mut out = json!({"ok":true,"action":a,"endpoint":h.endpoint,"workspacePath":plan["workspacePath"],"planId":plan["planId"],"supported":plan["supported"],"reasons":plan["reasons"],"freeBytes":plan["freeBytes"],"runtimeInstalled":plan["runtime"]["installed"],"runtimeDownloadBytes":plan["runtime"]["downloadBytes"]});
    if a == "resource" {
        let x = rows(&plan["resources"])
            .iter()
            .find(|x| !id.is_empty() && x["id"] == id)
            .ok_or_else(|| Failure::new("RESOURCE_NOT_FOUND", "id 不在受管资源清单中"))?;
        body["modelId"] = id.into();
        body["resourceRoot"] = x["root"].clone();
        out["resource"] = x.clone()
    } else if !m.is_empty() {
        out["model"] = rows(&plan["models"]).iter().find(|x| x["id"] == m).ok_or("modelId 不在受管清单中")?.clone();
        body["modelId"] = m.into()
    } else {
        let models = rows(&plan["models"]);
        out["model"] = models.iter().find(|x| x["recommended"] == true).or_else(|| models.first()).cloned().unwrap_or_default()
    }
    if v["yes"] != true {
        out["dryRun"] = true.into();
        return Ok(out);
    }
    let route = match a {
        "prepare" => "/api/inference/setup/prepare",
        "runtime" => "/api/inference/runtime/install",
        "download" => "/api/inference/models/download",
        "activate" => "/api/inference/setup/activate",
        "pixai" => "/api/interrogate/setup/prepare",
        "resource" => "/api/inference/resources/download",
        _ => return Err("setup action 无效".into()),
    };
    let started = c.post(route, body.as_object().unwrap().clone()).await?;
    if v["wait"] != true || a == "activate" {
        out.as_object_mut().unwrap().extend(started.as_object().ok_or("缺少安装回执")?.clone());
        return Ok(out);
    }
    let id = started["operation"]["id"].as_str().or_else(|| started["operationId"].as_str()).ok_or("缺少 operationId")?;
    wait_operation(&c, id, timeout, interval, &mut out).await?;
    out["started"] = started;
    Ok(out)
}
