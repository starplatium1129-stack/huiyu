use super::*;
use huiyu_cli::files::{Output, valid_hash};
use tokio_util::sync::CancellationToken;
const M: u64 = 1048576;
fn bytes(path: &str, max: u64) -> Result<Vec<u8>> {
    let mut data = vec![];
    if path == "-" {
        if io::stdin().is_terminal() {
            return Err("请通过管道传入内容".into());
        }
        io::stdin().take(max + 1).read_to_end(&mut data).map_err(err)?;
    } else {
        let f = std::fs::File::open(path).map_err(err)?;
        if !f.metadata().map_err(err)?.is_file() {
            return Err("path 需要普通文件".into());
        }
        f.take(max + 1).read_to_end(&mut data).map_err(err)?;
    }
    if data.is_empty() || data.len() as u64 > max {
        return Err(format!("文件为空或超过 {max} 字节").into());
    }
    Ok(data)
}
pub fn stdin_text(s: &str) -> Result<String> {
    if s == "-" { String::from_utf8(bytes("-", 65536)?).map_err(err) } else { Ok(s.into()) }
}
pub fn load(path: &str) -> Result<Value> {
    let b = bytes(path, 12 * M)?;
    serde_json::from_slice(b.strip_prefix(&[239, 187, 191]).unwrap_or(&b)).map_err(err)
}
pub fn write(path: &str, b: &[u8]) -> Result<Value> {
    let out = Output::at(Path::new(path))?;
    out.publish(b, &digest(b), false, &CancellationToken::new())?;
    Ok(json!(out.path))
}
fn mime(d: &[u8]) -> &'static str {
    match d {
        [137, 80, 78, 71, 13, 10, 26, 10, ..] => "image/png",
        [255, 216, 255, ..] => "image/jpeg",
        _ if d.starts_with(b"RIFF") && d.get(8..12) == Some(b"WEBP") => "image/webp",
        _ if d.starts_with(b"RIFF") && d.get(8..12) == Some(b"WAVE") => "audio/wav",
        _ if d.get(4..8) == Some(b"ftyp") => "video/mp4",
        _ if d.starts_with(b"ID3") || matches!(d, [255, 224..=255, _, _, ..]) => "audio/mpeg",
        _ => "",
    }
}
pub fn preview(r: &mut Value, p: &Value, o: &Value) -> Result<()> {
    let bad = || Failure::new("PREVIEW_RECEIPT_INVALID", "缩略图编号、大小或格式不匹配");
    let b = STANDARD.decode(text(&r["data"])).map_err(|_| bad())?;
    if !matches!(mime(&b), "image/webp" | "image/jpeg")
        || r["mimeType"] != mime(&b)
        || r["bytes"] != b.len()
        || p["batchKey"].is_string() && (p["batchKey"] != r["batchKey"] || r["item"] != p["item"].as_u64().unwrap_or(1))
    {
        return Err(bad());
    }
    if let Some(path) = o["out"].as_str() {
        r["path"] = write(path, &b)?;
        r["saved"] = true.into();
        r.as_object_mut().unwrap().remove("data");
    }
    Ok(())
}
async fn raw(h: &Http, path: &str, mime: &str, data: Vec<u8>) -> Result<Value> {
    h.json(h.request(Method::POST, path)?.header("content-type", mime).body(data).timeout(Duration::from_secs(180))).await
}
async fn upload(h: &Http, path: &str, family: &str) -> Result<Value> {
    let route = ENGINES["engines"]
        .as_object()
        .unwrap()
        .values()
        .find(|e| e["kind"] == "image" && (e["id"] == family || e["route"] == family || rows(&e["aliases"]).iter().any(|x| x == family)))
        .ok_or("family 未知，请核对模型族")?["route"]
        .clone();
    let data = bytes(path, 16 * M)?;
    let hash = digest(&data);
    let len = data.len();
    let lookup = match h.post("/api/muse/inputs/lookup", &json!([hash])).await {
        Err(e) if matches!(e.status.map(|s| s.as_u16()), Some(404 | 405)) => Value::Null,
        x => x?,
    };
    let mut result = json!({"ok":true,"sha256":hash,"bytes":len,"family":family,"route":route,"reused":true});
    if let Some(name) = lookup["inputs"][&hash].as_str().filter(|s| (1..=128).contains(&s.len())) {
        result["name"] = name.into();
        return Ok(result);
    }
    if h.mode == "relay" {
        return Err(Failure::new("CLI_RELAY_UPLOAD_UNSUPPORTED", "新参考图需本机或 Tailscale 直连"));
    }
    let up = raw(h, &format!("/api/{}/images/raw", text(&route)), "application/octet-stream", data).await?;
    result["name"] = up["name"].as_str().filter(|s| (1..=128).contains(&s.len())).ok_or("上传接口未返回有效 name")?.into();
    result["reused"] = false.into();
    result["inputReuse"] = up["inputReuse"].clone();
    Ok(result)
}
pub async fn vision(h: &Http, a: &str, v: &mut Value) -> Result<Option<Value>> {
    let p = v.as_object_mut().unwrap();
    let file = p.remove("path").unwrap_or_default();
    let path = file.as_str().filter(|s| !s.is_empty() && *s != "-").ok_or("path 须为本地图片路径")?;
    if p.contains_key("imageBase64") || p.contains_key("initImage") {
        return Err("path、initImage 与 imageBase64 只能选一个".into());
    }
    if a == "upload" {
        return Ok(Some(upload(h, path, v["family"].as_str().unwrap_or("anima")).await?));
    }
    let mode = p.remove("transport").unwrap_or(json!("auto"));
    if a == "upscale" && (mode == "upload" || mode == "auto" && h.mode != "relay" && std::fs::metadata(path).map_err(err)?.len() > 8 * M) {
        v["initImage"] = upload(h, path, "anima").await?["name"].clone();
        return Ok(None);
    }
    if !(mode == "auto" || a == "interrogate" && matches!(text(&mode), "raw" | "json") || a == "upscale" && mode == "base64") {
        return Err("transport 无效".into());
    }
    let direct = a == "interrogate" && (mode == "raw" || mode == "auto" && h.mode != "relay");
    let b = bytes(path, if direct { 20 * M } else { 8 * M })?;
    let kind = mime(&b);
    if !kind.starts_with("image/") || a == "interrogate" && b.len() < 1024 {
        return Err("path 需要 PNG、JPEG 或 WebP，反推至少 1024 字节".into());
    }
    if direct {
        let q = url::form_urlencoded::Serializer::new(String::new())
            .extend_pairs(
                p.iter()
                    .filter(|(k, _)| matches!(k.as_str(), "mode" | "assist" | "layout" | "subjectMode" | "noCache" | "threshold"))
                    .map(|(k, v)| (k, arguments::js_string(v))),
            )
            .finish();
        let url = if q.is_empty() { "/api/muse/interrogate".into() } else { format!("/api/muse/interrogate?{q}") };
        return Ok(Some(raw(h, &url, kind, b).await?));
    }
    v["imageBase64"] = STANDARD.encode(b).into();
    v["mimeType"] = kind.into();
    Ok(None)
}
pub async fn video_upload(h: &Http, path: &str, kind: &str, mode: &str) -> Result<Value> {
    let kind = match kind {
        "" | "image" | "first-frame" | "last-frame" | "frame" => "image",
        "reference" | "ref" => "reference",
        "driving-video" | "video" | "motion" => "driving-video",
        "driving-audio" | "audio" => "driving-audio",
        "studio-audio" | "studio-frame" => kind,
        _ => return Err("kind 无效".into()),
    };
    if !matches!(mode, "" | "auto" | "raw" | "json") {
        return Err("mode 需要 auto、raw 或 json".into());
    }
    let json = mode == "json" || matches!(mode, "" | "auto") && h.mode == "relay";
    let d = bytes(path, if json { 3 * M } else { 20 * M })?;
    let url = "/api/muse/video/inputs";
    if d.len() < 16 {
        return Err("素材文件过小".into());
    }
    let mut r = if json {
        let m = mime(&d);
        if !(if kind.ends_with("audio") {
            m == "audio/wav"
        } else if kind.ends_with("video") {
            m == "video/mp4"
        } else {
            m.starts_with("image/")
        }) {
            return Err("kind 与素材格式不匹配".into());
        }
        h.post(url, &json!({"kind":kind,"mimeType":m,"data":STANDARD.encode(d)})).await?
    } else {
        raw(h, &format!("{url}?kind={kind}"), "application/octet-stream", d).await?
    };
    r["transport"] = if json { "json" } else { "raw" }.into();
    Ok(r)
}
fn csv(v: &Value) -> Vec<String> {
    rows(v).iter().flat_map(|x| text(x).split(',')).map(|s| s.trim().to_string()).collect()
}
fn cast(x: &mut Value) -> Result<()> {
    if let Some(s) = x.as_str() {
        let mut parts = s.splitn(3, ':').map(str::trim);
        let id = parts.next().unwrap();
        if id.is_empty() {
            return Err("cast 缺少角色 ID".into());
        }
        let mut member = json!({"characterId":id});
        if let Some(o) = parts.next().filter(|s| !s.is_empty()) {
            if o == "=" {
                return Err("cast 缺少服装描述".into());
            }
            member[if o.starts_with('=') { "outfitPrompt" } else { "outfitId" }] = o.trim_start_matches('=').into();
            member["outfitExplicit"] = true.into()
        }
        if let Some(act) = parts.next().filter(|s| !s.is_empty()) {
            member["action"] = act.into()
        }
        *x = member;
    }
    Ok(())
}
pub async fn prepare(h: &Http, a: &str, v: &mut Value) -> Result<()> {
    let video = a.starts_with("video");
    let mut params = std::mem::take(v.as_object_mut().unwrap());
    if a == "batch" && params.contains_key("file") == params.contains_key("ids") {
        return Err("批量 JSON 与 --ids 请选择一个".into());
    }
    if a == "draw" {
        if params.contains_key("prompt")
            && (params.contains_key("file")
                || params.contains_key("id") && !params.contains_key("cast") && !params.contains_key("castFile"))
        {
            return Err("prompt 与 file 或 id 冲突".into());
        }
        let count = ["file", "id", "fromInterrogate"].iter().filter(|k| params.contains_key(**k)).count();
        if count > 1
            || count == 0 && !["prompt", "outfitId", "cast", "castFile", "layoutFile", "initImage"].iter().any(|k| params.contains_key(*k))
        {
            return Err("请指定 id、prompt、file、cast 或构图来源".into());
        }
    }
    let supplied = params.keys().cloned().collect::<std::collections::HashSet<_>>();
    if let Some(path) = params.remove("file") {
        if a == "batch" && params.contains_key("ids") {
            return Err("file 和 ids 冲突".into());
        }
        let mut base = load(text(&path))?;
        let p = base.as_object_mut().ok_or("file 需要 JSON 对象")?;
        if p.contains_key("requestKey") && params.contains_key("batchKey") && p["requestKey"] != params["batchKey"] {
            return Err("--key 与 requestKey 冲突".into());
        }
        p.extend(params);
        params = std::mem::take(p);
    }
    *v = Value::Object(params);
    if video {
        if a == "video_preview" && text(&v["modelId"]).is_empty() {
            return Err("modelId 必填".into());
        }
        let mut jobs = vec![];
        for (k, dest, kind) in [
            ("imageFile", "image", "image"),
            ("lastFrameFile", "lastFrame", "image"),
            ("drivingVideoFile", "drivingVideo", "video"),
            ("drivingAudioFile", "drivingAudio", "audio"),
        ] {
            if supplied.contains(k)
                && let Some(file) = v.as_object_mut().unwrap().remove(k)
            {
                jobs.push((dest.to_string(), kind.to_string(), file))
            }
        }
        if supplied.contains("refFile") {
            for file in rows(&v.as_object_mut().unwrap().remove("refFile").unwrap_or_default()) {
                jobs.push(("references".to_string(), "ref".to_string(), file.clone()))
            }
        }
        let mut refs = rows(&v["references"]).to_vec();
        refs.extend(csv(&v.as_object_mut().unwrap().remove("ref").unwrap_or_default()).into_iter().map(Value::from));
        let uploads = stream::iter(jobs)
            .map(|(k, kind, f): (String, String, Value)| async move {
                let r = video_upload(h, text(&f), &kind, "auto").await?;
                Ok::<_, Failure>((k, r["inputId"].clone()))
            })
            .buffered(4)
            .try_collect::<Vec<_>>()
            .await?;
        for (k, id) in uploads {
            if k == "references" { refs.push(id) } else { v[k] = id }
        }
        if !refs.is_empty() {
            v["references"] = refs.into()
        }
        return Ok(());
    }
    if v["ids"].is_array() {
        let ids = csv(&v["ids"]);
        if ids.iter().any(String::is_empty) {
            return Err("ids 包含空编号".into());
        }
        v["ids"] = ids.into()
    }
    for (k, dest) in [("castFile", "cast"), ("layoutFile", "layout"), ("regionsFile", "regions"), ("sketchFile", "sketchControl")] {
        if let Some(path) = v.as_object_mut().unwrap().remove(k) {
            if v.get(dest).is_some() {
                return Err(format!("{k} 与 {dest} 冲突").into());
            }
            let data = load(text(&path))?;
            let mut x = data.get("assistLayout").cloned().unwrap_or_else(|| data.clone());
            if dest == "layout"
                && x.is_object()
                && x["caption"].is_null()
                && x["summary"]["caption"].is_null()
                && data["caption"].is_string()
            {
                x["caption"] = data["caption"].clone()
            }
            v[dest] = x
        }
    }
    if let Some(list) = v.get_mut("cast") {
        if !(1..=5).contains(&rows(list).len()) {
            return Err("cast 需要 1–5 名角色".into());
        }
        for x in list.as_array_mut().unwrap() {
            cast(x)?
        }
    }
    if v["formation"] == "intimate" {
        v["formation"] = "close".into()
    }
    if rows(&v["interaction"]).len() == 1 {
        v["interaction"] = v["interaction"][0].clone()
    }
    let m = text(&v["modelId"]).to_ascii_lowercase();
    if let Some(path) = v.as_object_mut().unwrap().remove("fromInterrogate") {
        let data = load(text(&path))?;
        let tags = rows(&data["tags"]).iter().filter_map(Value::as_str).collect::<Vec<_>>().join(", ");
        let caption = text(&data["caption"]);
        let natural = ["moss", "krea2", "qwen", "flux", "minimax"].iter().any(|s| m.starts_with(s));
        if data["assistLayout"].is_object() && (m.starts_with("moss") || v["cast"].is_array() && !natural) {
            v[if m.starts_with("moss") { "layout" } else { "referenceLayout" }] = data["assistLayout"].clone()
        }
        if tags.is_empty() && caption.is_empty() && v.get("layout").is_none() && v.get("referenceLayout").is_none() {
            return Err("反推结果需要 tags、caption 或 assistLayout".into());
        }
        if v["cast"].is_array() {
            if !tags.is_empty() {
                v["referenceTags"] = data["tags"].clone()
            }
            if !caption.is_empty() {
                v["referenceCaption"] = caption.into()
            }
            let names = rows(&data["characterTags"]).iter().chain(rows(&data["copyrightTags"])).cloned().collect::<Vec<_>>();
            if !names.is_empty() {
                v["referenceIdentityTerms"] = names.into()
            }
        } else if v["prompt"].is_null() {
            v["prompt"] = if natural && !caption.is_empty() || tags.is_empty() { caption.into() } else { tags.into() }
        }
    }
    let family = if v["kind"] == "manga" || m == "manga-screen" {
        "manga"
    } else if m.starts_with("flux") || m.starts_with("minimax") {
        "keyframe"
    } else {
        ["qwen", "krea2", "moss"].into_iter().find(|f| m.starts_with(f)).unwrap_or("anima")
    };
    alias(v.as_object_mut().unwrap(), "ref", "referenceImages")?;
    let mut paths = vec![];
    for k in ["initImage", "maskImage", "penLines", "sketchControl/image"] {
        if supplied.contains(k) || k == "sketchControl/image" && supplied.contains("sketchFile") {
            paths.push(format!("/{k}"))
        }
    }
    if supplied.contains("ref") {
        for i in 0..rows(&v["referenceImages"]).len() {
            paths.push(format!("/referenceImages/{i}"))
        }
    }
    let jobs = paths
        .into_iter()
        .filter_map(|ptr| {
            let s = v.pointer(&ptr)?.as_str()?;
            (!s.starts_with("aics_anima_input_")).then(|| (ptr, s.to_owned()))
        })
        .collect::<Vec<_>>();
    if v["dryRun"] == true && !jobs.is_empty() {
        return Err("预览请传已上传的图片名".into());
    }
    let results = stream::iter(jobs)
        .map(|(ptr, s)| async move {
            let r = upload(h, &s, if ptr == "/penLines" { "manga" } else { family }).await?;
            Ok::<_, Failure>((ptr, r))
        })
        .buffered(4)
        .try_collect::<Vec<_>>()
        .await?;
    for (ptr, r) in results {
        *v.pointer_mut(&ptr).unwrap() = r["name"].clone()
    }
    Ok(())
}

pub async fn finish(h: &Http, a: &str, p: &Value, mut r: Value, o: &Value) -> Result<Value> {
    let gallery = a == "gallery_save";
    let batch = matches!(a, "video_batch" | "video_concat" | "video_retry") || p["batch"] == true;
    let node = if gallery {
        "item"
    } else if batch {
        "batch"
    } else {
        "job"
    };
    if a == "video_wait" || o["wait"] == true {
        if a != "video_wait" {
            eprintln!("{}", json!({"event":"submitted","requestKey":p["batchKey"]}))
        }
        let timeout = number(o, "timeout", 1, 2147483, if a == "video_batch" { 3600 } else { 1800 })?;
        let interval = number(o, "interval", 2, 2147483, 3)?;
        let id = key(p.get("batchKey").or_else(|| r[node].get("id")), "batchKey")?;
        let by = p["byRequest"] == true || matches!(a, "video_batch" | "video_create");
        let path = format!(
            "/api/muse/video/{}/{id}",
            match (batch, by) {
                (true, true) => "batch-requests",
                (true, false) => "batches",
                (false, true) => "requests",
                _ => "jobs",
            }
        );
        let poll = async {
            loop {
                let st = text(&r.get(node).unwrap_or(&r)["status"]);
                if r["rejected"] == true || !matches!(st, "" | "waiting" | "queued" | "pending" | "running" | "cancelling") {
                    break;
                }
                tokio::time::sleep(Duration::from_secs(interval)).await;
                r = Client(h).get(&path).await?;
            }
            Ok::<_, Failure>(())
        };
        match tokio::time::timeout(Duration::from_secs(timeout), poll).await {
            Ok(x) => x?,
            Err(_) => {
                r["timedOut"] = true.into();
                return Ok(r);
            }
        }
    }
    if a == "video_batch" && (o["concat"] == true || o["out"].is_string()) && r["batch"]["concatAvailable"] != true && r["rejected"] != true
    {
        let id = key(r["batch"].get("id"), "batch.id")?;
        r = Client(h).json(Method::POST, &format!("/api/muse/video/batches/{id}/concat"), None).await?;
    }
    let Some(path) = o["out"].as_str() else { return Ok(r) };
    let parent = r.get(node).unwrap_or(&r);
    let src = if let Some(i) = o["shot"].as_u64() {
        if !batch || i == 0 {
            return Err("shot 需要 --batch 和正整数".into());
        }
        rows(&parent["shots"]).get(i as usize - 1).ok_or("shot 超出范围")?
    } else {
        parent
    };
    let prefix = if batch && o["shot"].is_null() { "concat" } else { "result" };
    let f = |k: &str, g: &str| if gallery { &src[g] } else { &src[format!("{prefix}{k}")] };
    if f("Available", "hasFile") != true {
        return Err(Failure::new("RESULT_UNAVAILABLE", "媒体文件暂不可用"));
    }
    let url = text(f("Url", "fileUrl"));
    static URL: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(r"^/api/muse/(?:video/(?:jobs|batches)/[A-Za-z0-9_-]{1,160}/result|gallery/[^/?#\\]{1,512}/file(?:\?idType=(?:string|number))?)$").unwrap()
    });
    if !URL.is_match(url) || url.contains("..") || url.to_lowercase().contains("%2e") {
        return Err("媒体下载地址无效".into());
    }
    let mut size = f("Bytes", "bytes").as_u64().unwrap_or(0);
    let mut sha = text(f("Sha256", "sha256")).to_owned();
    if size == 0 || !valid_hash(&sha) {
        let res = Client(h).exchange(Method::HEAD, url, None).await?;
        let header = |k: &str| res.headers().get(k).and_then(|s| s.to_str().ok());
        size = header("x-result-bytes").or_else(|| header("content-length")).and_then(|s| s.parse().ok()).ok_or("缺少结果大小")?;
        sha = header("x-result-sha256").ok_or("缺少结果哈希")?.into()
    }
    let unit = parent["partBytes"].as_u64().unwrap_or(131072);
    let mut saved =
        transfer::download(h, url, Path::new(path), size as usize, &sha, false, o["singleConnection"] == true, unit as usize).await?;
    saved["mimeType"] = f("Mime", "mimeType").clone();
    saved["ok"] = true.into();
    saved[if gallery {
        "id"
    } else if batch {
        "batchId"
    } else {
        "jobId"
    }] = parent["id"].clone();
    if gallery {
        saved["mediaType"] = src["mediaType"].clone()
    }
    if !o["shot"].is_null() {
        saved["shot"] = o["shot"].clone()
    }
    if gallery || a == "video_save" {
        return Ok(saved);
    }
    r["saved"] = saved;
    Ok(r)
}
pub async fn diagnose(h: &Http, a: &str) -> Result<Value> {
    let c = Client(h);
    let mut r = h.target();
    let doctor = a == "doctor";
    let (name, token, valid) = h.credentials();
    if doctor {
        r["credentials"] = json!({"variable":name,"set":token.is_some(),"valid":valid});
        r["capabilities"] = json!({})
    }
    let check = async {
        if h.mode == "relay" && a != "guide" && valid {
            let info = c.get("/api/muse/connection").await?;
            r["reachable"] = true.into();
            r["connected"] = info["laptopOnline"].as_bool().ok_or("缺少 laptopOnline")?.into();
            r["lastSeenAt"] = info["lastSeenAt"].clone();
            r["storage"] = info["storage"].clone();
            r["relayCapabilities"] = info["capabilities"].clone();
            if !doctor || r["connected"] == false {
                return Ok(());
            }
        }
        let path = if doctor && !valid { "/" } else { "/api/muse/guide" };
        let g = if doctor && valid {
            let (g, opt, health, voice) = tokio::join!(
                c.get(path),
                c.get("/api/muse/options"),
                c.get("/api/muse/health"),
                c.get("/api/muse/voice/status"),
            );
            if let Ok(o) = opt {
                r["capabilities"]["options"] = o["models"].is_array().into();
                r["capabilities"]["standaloneUpscale"] = o["standaloneUpscale"].clone()
            }
            if let Ok(v) = health {
                r["capabilities"]["health"] = v["ok"].clone();
                r["health"] = json!({"inference":v["inference"],"counts":v["counts"]});
                if let Some(p) = v["capabilities"].as_object() {
                    r["capabilities"].as_object_mut().unwrap().extend(p.clone())
                }
            }
            if let Ok(vo) = voice {
                r["capabilities"]["voice"] = vo["available"].clone();
                r["health"]["voice"] = json!({
                    "engineId": vo["engineId"],
                    "online": vo["online"],
                    "running": vo["running"],
                    "coldStartReady": vo["coldStartReady"],
                    "available": vo["available"],
                    "activeVoice": vo["activeVoice"],
                });
            }
            g?
        } else {
            c.get(path).await?
        };
        if g["protocol"] != "huiyu-muse" {
            return Err(Failure::new("CLI_PROTOCOL_MISMATCH", "接口响应与绘遇协议不符"));
        }
        if a == "guide" {
            r = g;
            return Ok(());
        }
        r["reachable"] = true.into();
        r["connected"] = true.into();
        r["protocol"] = g["protocol"].clone();
        r["version"] = g["version"].clone();
        if doctor {
            for k in ["teaCache", "moss", "upscale"] {
                r["capabilities"][k] = arguments::truthy(&g[k]).into()
            }
            r["capabilities"]["drawPreview"] = arguments::truthy(&g["operations"]["drawPreview"]).into()
        }
        Ok(())
    }
    .await;
    if let Err(e) = check {
        if !doctor {
            return Err(e);
        }
        r["reachable"] = e.status.is_some().into();
        r["error"] = json!({"code":e.code,"message":e.message})
    }
    if doctor && !valid {
        r["error"] = json!({
            "code": "CLI_TOKEN_INVALID",
            "message": format!("请核对 {name} 连接密钥。"),
            "hint": if h.mode == "local" {
                "本机可先运行 setup status / setup remote 检查桌面端与 Muse 服务；setup 与 voice start/stop/engine 无需密钥即可本机运行。"
            } else {
                "请设置有效的远程连接密钥后重试。"
            }
        })
    }
    Ok(r)
}
pub async fn channel(h: &Http, a: &str, mut v: Value, o: &Value) -> Result<Value> {
    let url = format!("/api/muse/{}", a.replace('_', "/"));
    let args = &o["args"];
    let id = text(&args[0]);
    let c = Client(h);
    let conv = |id: &str| -> Result<String> {
        if id.contains(['/', '\\']) || matches!(id.trim(), "." | "..") {
            return Err("conversationId 无效".into());
        }
        Ok(arguments::safe_text(id, 256, "conversationId")?.into())
    };
    if a.ends_with("inbox") {
        return c.get(&if v.get("wait").is_some() { format!("{url}?wait={}", number(&v, "wait", 0, 30, 0)?) } else { url }).await;
    }
    if a == "qq_targets" {
        return c.get(&url).await;
    }
    if a == "qq_context" {
        return c.get(&format!("{url}/{}", segment(&conv(id)?))).await;
    }
    let mut p = v.as_object_mut().unwrap().clone();
    p.remove("action");
    let mut k = id.to_string();
    if a == "desktop_reply" {
        if args[1].is_string() == p.contains_key("file") {
            return Err("请指定文字或 --file".into());
        }
        let mut body = if let Some(f) = p.get("file") { load(text(f))? } else { json!({"text":stdin_text(text(&args[1]))?}) };
        if !body.is_object()
            || body.get("requestKey").is_some_and(|x| x != id)
            || body.as_object().unwrap().keys().any(|s| !matches!(s.as_str(), "text" | "drawing" | "requestKey"))
        {
            return Err("桌面回复字段无效".into());
        }
        if let Some(f) = p.get("drawingFile") {
            if p.contains_key("drawingIds") {
                return Err("drawingIds 与 drawingFile 冲突".into());
            }
            body["drawing"] = load(text(f))?
        }
        if let Some(ids) = p.get("drawingIds") {
            body["drawing"] = json!({"ids":csv(ids)})
        }
        if let Some(d) = body.get("drawing")
            && d.as_object().is_none_or(|m| m.is_empty() || ["requestKey", "action", "preview"].iter().any(|k| m.contains_key(*k)))
        {
            return Err("drawing 参数无效".into());
        }
        p = body.as_object().unwrap().clone();
    } else {
        if a == "qq_send" {
            p.insert("conversationId".into(), conv(id)?.into());
        }
        if a == "qq_search" {
            p.insert("query".into(), arguments::safe_text(id, 400, "query")?.into());
            if let Some(x) = p.remove("conversation") {
                p.insert("conversationId".into(), conv(text(&x))?.into());
            } else if !p.contains_key("batchKey") {
                return Err("需要 key 或 conversation".into());
            }
        }
        if a != "qq_reply" {
            k = p.remove("batchKey").and_then(|s| s.as_str().map(String::from)).unwrap_or_else(|| new_key(""))
        }
        if a != "qq_search" {
            let count = ["text", "image", "audio"].iter().filter(|x| p.contains_key(**x)).count();
            if p.get("skip") == Some(&json!(true)) {
                if p.len() != 1 {
                    return Err("skip 不可附带消息".into());
                }
            } else if count == 0 || a == "qq_send" && count != 1 || p.contains_key("image") && p.contains_key("audio") {
                return Err("请检查 text、image、audio 组合".into());
            }
            if let Some(x) = p.remove("mention") {
                if !p.contains_key("text") || text(&x).trim().is_empty() {
                    return Err("mention 需要 text 和 senderId".into());
                }
                p.insert("mentionSenderId".into(), x);
            }
            for field in ["image", "audio"] {
                if let Some(file) = p.remove(field) {
                    let b = bytes(text(&file), 3 * M)?;
                    let m = mime(&b);
                    if field == "image" && !matches!(m, "image/jpeg" | "image/png") || field == "audio" && m != "audio/mpeg" {
                        return Err("QQ 仅支持 JPEG、PNG 或 MP3".into());
                    }
                    p.insert(field.into(), json!({"mimeType":m,"data":STANDARD.encode(b)}));
                }
            }
        }
    }
    if (a == "desktop_reply" || p.contains_key("conversationId")) && (k.len() != 36 || uuid::Uuid::parse_str(&k).is_err()) {
        return Err("requestKey 需要标准 UUID".into());
    }
    if let Some(x) = p.remove("text") {
        let s = if a == "desktop_reply" { text(&x).to_owned() } else { stdin_text(text(&x))? };
        let s = s.trim();
        if s.is_empty() || s.chars().count() > if a == "desktop_reply" { 12000 } else { 1600 } {
            return Err("text 长度无效".into());
        }
        p.insert("text".into(), s.into());
    }
    p.insert("requestKey".into(), k.clone().into());
    key(p.get("requestKey"), "requestKey")?;
    c.post(&url, p).await.map_err(|e| e.key(&k))
}

pub async fn legacy_models(c: &Client<'_>, p: &Value) -> Value {
    let mut paths = vec!["/api/muse/guide".to_owned()];
    for e in ENGINES["engines"].as_object().unwrap().values().filter(|e| e["kind"] == "image") {
        paths.push(format!("/api/{}/status", text(&e["route"])))
    }
    let mut replies = futures_util::future::join_all(paths.iter().map(|path| c.get(path))).await;
    let mut missing = vec![];
    for (path, r) in paths.iter().zip(&replies) {
        if let Err(e) = r {
            missing.push(json!({"path":path,"code":e.code}))
        }
    }
    let g = replies.remove(0).unwrap_or_default();
    let sources = replies.into_iter().flatten().filter(|v| v["models"].is_array()).collect::<Vec<_>>();
    let unique = |field: &str| {
        let mut seen = std::collections::HashSet::new();
        sources.iter().flat_map(|s| rows(&s[field])).filter(|x| seen.insert(text(&x["id"]))).cloned().collect::<Vec<_>>()
    };
    let mut models = unique("models");
    models.retain(|m| if p["modelId"].is_string() { m["id"] == p["modelId"] } else { m["available"] == true });
    for m in &mut models {
        m["zeroPython"] = (m["engine"] == "sd-cpp" || m["zeroPython"] == true).into();
        m["catalogRecipes"] = rows(&g["sceneModels"]).contains(&m["id"]).into();
        m["defaultSize"] = if m["family"] == "qwen-image" { "1024x1024".into() } else { m["sizes"][0].clone() };
        for k in ["negative", "teaCache", "hiresUpscalers"] {
            m[k] = m["capabilities"][k].clone()
        }
        m["sizeLimits"] = m["capabilities"]["customSize"].clone();
    }
    for id in rows(&g["sceneModels"]) {
        if (!p["modelId"].is_string() || id == &p["modelId"]) && !models.iter().any(|m| m["id"] == *id) {
            models.push(json!({"id":id,"available":null,"catalogRecipes":true}))
        }
    }
    let alias = match text(&p["character"]) {
        "宁宁" => "nene",
        "夏目" => "natsume",
        x => x,
    };
    let binding = unique("characters").into_iter().find(|x| x["id"] == alias || x["label"] == alias).unwrap_or_default();
    let id = binding["id"].as_str().unwrap_or(alias);
    let loras = unique("loras")
        .into_iter()
        .filter(|x| {
            x["available"] == true
                && (!p["modelId"].is_string() || rows(&x["compatibleModels"]).contains(&p["modelId"]))
                && (id.is_empty() || x["character"] == id || rows(&x["characters"]).iter().any(|c| c == id))
        })
        .collect::<Vec<_>>();
    let default = loras
        .iter()
        .find(|x| x["id"] == binding["loraId"])
        .map(|x| json!({"character":id,"loraId":x["id"],"compatibleModels":x["compatibleModels"]}));
    let styles = unique("styleLoras")
        .into_iter()
        .filter(|x| x["available"] == true && (!p["modelId"].is_string() || models.iter().any(|m| m["family"] == "krea2")))
        .collect::<Vec<_>>();
    let up = sources.iter().map(|x| &x["capabilities"]["hiresUpscalers"]).find(|x| x.is_array());
    json!({"source":"legacy","available":(!sources.is_empty()).then(||sources.iter().any(|s|s["online"]==true)),"models":models,"defaultModelId":g["sceneModels"][0],"loras":loras,"styleLoras":styles,"characterDefaultLora":default,"missingSources":missing,"installedUpscalers":{"ultrasharp":up.map(|x|rows(x).contains(&json!("4x-UltraSharp"))),"remacri":up.map(|x|rows(x).contains(&json!("Remacri")))},"upscale":g["upscale"],"teaCache":g["teaCache"],"moss":g["moss"]})
}
