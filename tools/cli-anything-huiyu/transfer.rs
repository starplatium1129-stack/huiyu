use super::*;
use huiyu_catalog::maintenance::fs as checked_fs;
use huiyu_cli::{
    files::{Output, image_meta, image_mismatch, valid_hash, with_batch_preview},
    transport::checked,
};
use std::{
    fs,
    io::{Seek, SeekFrom},
};
use tokio_util::sync::CancellationToken;

fn terminal(r: &Value) -> bool {
    matches!(text(&r["status"]), "failed" | "cancelled" | "interrupted")
        || matches!(text(&r["deliveryStatus"]), "expired" | "storageFull" | "integrityError" | "invalidReceipt")
        || r["status"] == "succeeded" && !matches!(text(&r["deliveryStatus"]), "onDemand" | "transferring")
}
async fn wake(h: &Http, k: &str, n: usize, r: &Value) -> Result<()> {
    let path = format!("/api/muse/batches/{k}/original/{n}");
    if h.mode == "relay" && r["receivePath"] == path {
        let res = http::send(h.request(Method::GET, &path)?.header("range", "bytes=0-0").header("accept-encoding", "identity")).await?;
        if !matches!(res.status().as_u16(), 202 | 409 | 404 | 405) {
            checked(res).await?;
        }
    }
    Ok(())
}
pub async fn batch(h: &Http, v: &Value, o: &Value, initial: Option<Value>) -> Result<Value> {
    let k = key(v.get("batchKey"), "batchKey")?;
    let n = number(v, "item", 1, arguments::MAX_SAFE_INTEGER as u64, 1)? as usize;
    let all = o["outDir"].is_string();
    let single = o["singleConnection"] == true;
    let wait = v["action"] == "wait";
    let mut opts = v.clone();
    if let Some(p) = o.as_object() {
        opts.as_object_mut().unwrap().extend(p.clone())
    }
    let timeout = number(&opts, "timeout", 1, 2147483, 300)?;
    let interval = number(&opts, "interval", 2, 2147483, 2)?;
    let preview = if v["includePreview"] == true { Some(number(v, "previewMaxEdge", 128, 768, 512)? as u32) } else { None };
    for field in v.as_object().unwrap().keys() {
        if !matches!(field.as_str(), "action" | "batchKey" | "item" | "includePreview" | "previewMaxEdge")
            && !(wait && matches!(field.as_str(), "timeout" | "interval"))
        {
            return Err(format!("无效参数 {field}").into());
        }
    }
    let client = Client(h);
    if initial.is_some() {
        eprintln!("{}", json!({"event":"submitted","batchKey":k}))
    }
    let mut r = initial.unwrap_or_default();
    // Poll only the original receipt. A timeout never resubmits a job.
    let poll = async {
        loop {
            if r.is_null() {
                r = huiyu_cli::batch_action(&client, "job", k, None, Path::new("."), None).await?
            }
            if v.get("item").is_some() && rows(&r["items"]).len() < n {
                return Err(Failure::new("MUSE_ITEM_NOT_FOUND", "item 超出批次数量"));
            }
            let mut pending = false;
            let mut delay = interval;
            for (i, row) in rows(&r["items"]).iter().enumerate() {
                if v.get("item").is_some() && n != i + 1 || terminal(row) {
                    continue;
                }
                pending = true;
                if row["deliveryStatus"] == "onDemand" {
                    wake(h, k, i + 1, row).await?
                }
                delay = delay.max(row["next"]["retryAfterSeconds"].as_u64().unwrap_or(0));
            }
            if !wait || !pending && !rows(&r["items"]).is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_secs(delay.min(2147483))).await;
            r = huiyu_cli::batch_action(&client, "job", k, None, Path::new("."), None).await?;
        }
        Ok::<_, Failure>(())
    };
    match tokio::time::timeout(Duration::from_secs(timeout), poll).await {
        Err(_) => {
            if r.is_null() {
                r = json!({"batchKey":k,"requestKey":k,"items":[],"statusPath":format!("/api/muse/batches/{k}")})
            }
            r["timedOut"] = true.into();
            return Ok(r);
        }
        Ok(res) => res.map_err(|e| e.key(k))?,
    }
    let out = o["out"].as_str();
    let save = |i: usize| {
        let row = rows(&r["items"]).get(i - 1);
        async move {
            let row = row.ok_or("item 超出批次数量")?;
            let (url, size, hash) = image_meta(row)?;
            let dir = o["outDir"].as_str().map(String::from).or_else(|| env("HUIYU_CLI_OUTPUT_DIR")).unwrap_or(".".into());
            let path = if let Some(p) = out { PathBuf::from(p) } else { Path::new(&dir).join(format!("huiyu-{k}-{i}.png")) };
            let mut saved = download(h, url, &path, size, hash, true, single, 131072).await?;
            saved["batchKey"] = k.into();
            saved["item"] = i.into();
            Ok::<_, Failure>(saved)
        }
    };
    let mut idx = n;
    let result = if !wait && !all {
        save(n).await.map_err(|e| e.key(k))?
    } else if all || out.is_some() {
        let ids = if all { 1..=rows(&r["items"]).len() } else { n..=n };
        let results = stream::iter(ids)
            .map(|i| {
                let f = save(i);
                async move { (i, f.await) }
            })
            .buffered(if single { 1 } else { 4 })
            .collect::<Vec<_>>()
            .await;
        let mut saved = vec![];
        let mut failed = vec![];
        let mut pending = vec![];
        for (i, x) in results {
            match x {
                Ok(ok) => saved.push(ok),
                Err(e) => {
                    let row = &r["items"][i - 1];
                    let item =
                        json!({"item":i,"status":row["status"],"deliveryStatus":row["deliveryStatus"],"code":e.code,"error":e.message});
                    if row["resultAvailable"] != true && !terminal(row) { pending.push(item) } else { failed.push(item) }
                }
            }
        }
        if all {
            idx = saved.first().and_then(|s| s["item"].as_u64()).unwrap_or(1) as usize
        }
        if !wait {
            r = json!({"batchKey":k})
        }
        r["saved"] = saved.into();
        r["pending"] = pending.into();
        r["failed"] = failed.into();
        r
    } else {
        r
    };
    let mut receipt = with_batch_preview(&client, result, k, idx, preview).await;
    if receipt["preview"]["available"] == true
        && let Err(e) = media::preview(&mut receipt["preview"], &json!({"batchKey":k,"item":idx}), &Value::Null)
    {
        receipt["preview"] = json!({"available":false,"code":e.code,"message":e.message})
    }
    Ok(receipt)
}

struct Asset<'a> {
    h: &'a Http,
    url: &'a str,
    size: usize,
    hash: &'a str,
    png: bool,
    unit: usize,
}
impl Asset<'_> {
    async fn fetch(&self, off: usize, len: usize, mode: &str) -> Result<Vec<u8>> {
        let end = off + len - 1;
        let etag = format!("\"{}\"", self.hash);
        let mut req = self.h.request(Method::GET, self.url)?.timeout(Duration::from_secs(120));
        if mode == "range" {
            req = req.header("range", format!("bytes={off}-{end}")).header("if-range", &etag)
        }
        if mode == "parts" {
            let sep = if self.url.contains('?') { '&' } else { '?' };
            let count = len.div_ceil(self.unit);
            let mut path = format!("{}{sep}part={}", self.url, off / self.unit);
            if count > 1 {
                path.push_str(&format!("&count={count}"))
            }
            req = self.h.request(Method::GET, &path)?.timeout(Duration::from_secs(90));
        }
        let res = checked(http::send(req).await?).await?;
        let headers = res.headers();
        let header = |k: &str| headers.get(k).and_then(|h| h.to_str().ok()).unwrap_or_default();
        let mime = header("content-type").split(';').next().unwrap_or("").trim();
        let part = header("x-part-sha256").to_owned();
        if mode == "range" && res.status().as_u16() == 200 {
            return Err(Failure::new("RANGE_UNSUPPORTED", "主机未提供范围响应"));
        }
        if res.status().as_u16() != if mode == "range" { 206 } else { 200 }
            || mode == "range" && header("content-range") != format!("bytes {off}-{end}/{}", self.size)
            || mode != "parts" && self.png && mime != "image/png"
            || !header("etag").is_empty() && header("etag") != etag
            || (mode == "parts" || !header("x-result-sha256").is_empty()) && header("x-result-sha256") != self.hash
            || (mode == "parts" || !header("x-result-bytes").is_empty()) && header("x-result-bytes") != self.size.to_string()
            || mode == "parts" && (mime != "application/octet-stream" || header("x-result-offset") != off.to_string() || !valid_hash(&part))
        {
            return Err(image_mismatch());
        }
        let data = axum::body::to_bytes(res.into_body(), len).await.map_err(|_| image_mismatch())?;
        if mode == "parts" && digest(&data) != part {
            return Err(image_mismatch());
        }
        if mode == "parts" && len > self.unit && data.len() == self.unit {
            return Err(Failure::new("SINGLE_PART", "单片中转"));
        }
        if data.len() != len {
            return Err(image_mismatch());
        }
        Ok(data.to_vec())
    }
    async fn fill(&self, file: &mut tempfile::NamedTempFile, cache: &Path, single: bool, mode: &str) -> Result<()> {
        let mut step = match mode {
            "parts" => self.unit * 8,
            "range" if self.png => self.size.div_ceil(4),
            "range" => 4194304,
            _ => self.size,
        };
        let resume = mode == "parts" && self.png;
        // A cached piece is usable only if both its length and digest still match.
        // The complete file is rehashed by Output::finish before publication.
        let mut hits = std::collections::HashSet::new();
        if resume {
            checked_fs::ensure(cache).map_err(err)?;
            for e in fs::read_dir(cache).map_err(err)?.flatten() {
                let name = e.file_name();
                let Some((i, sha)) = name.to_str().and_then(|s| s.split_once('.')) else { continue };
                let Ok(i) = i.parse::<usize>() else { continue };
                if !valid_hash(sha) || i >= self.size.div_ceil(self.unit) {
                    continue;
                }
                let off = i * self.unit;
                let len = self.unit.min(self.size - off);
                if let Ok(Some(data)) = checked_fs::with_file(&e.path(), true, |f, _| {
                    let mut b = vec![];
                    f.take(len as u64 + 1).read_to_end(&mut b)?;
                    Ok(b)
                }) && data.len() == len
                    && digest(&data) == sha
                {
                    file.seek(SeekFrom::Start(off as u64)).map_err(err)?;
                    file.write_all(&data).map_err(err)?;
                    hits.insert(off);
                }
            }
        }
        let mut off = 0;
        while off < self.size {
            let mut windows = vec![];
            while off < self.size && windows.len() < if single { 1 } else { 4 } {
                if hits.contains(&off) {
                    off += self.unit;
                    continue;
                }
                let mut len = step.min(self.size - off);
                if !hits.is_empty() {
                    len = (self.unit..len).step_by(self.unit).find(|n| hits.contains(&(off + n))).unwrap_or(len)
                }
                windows.push((off, len));
                off += len
            }
            let mut fallback = None;
            let mut jobs = stream::iter(windows)
                .map(|(start, len)| async move {
                    let mut attempt = 0;
                    loop {
                        let res = self.fetch(start, len, mode).await;
                        if let Err(e) = &res
                            && attempt < 2
                            && (matches!(e.code.as_str(), "ETIMEDOUT" | "ECONNRESET")
                                || matches!(e.status.map(|s| s.as_u16()), Some(408 | 429 | 500 | 502 | 503 | 504)))
                        {
                            attempt += 1;
                            tokio::time::sleep(Duration::from_secs(
                                e.fields.get("retryAfterSeconds").and_then(Value::as_u64).unwrap_or(attempt).min(60),
                            ))
                            .await;
                        } else {
                            break (start, len, res);
                        }
                    }
                })
                .buffer_unordered(4);
            while let Some((start, len, response)) = jobs.next().await {
                let data = match response {
                    Err(e)
                        if mode == "parts"
                            && len > self.unit
                            && (e.code == "SINGLE_PART" || matches!(e.status.map(|s| s.as_u16()), Some(400 | 413))) =>
                    {
                        fallback = Some(fallback.unwrap_or(start).min(start));
                        continue;
                    }
                    x => x?,
                };
                if resume {
                    for (i, b) in data.chunks(self.unit).enumerate() {
                        let hash = digest(b);
                        let path = cache.join(format!("{}.{hash}", start / self.unit + i));
                        let piece = Output::at(&path)?;
                        if !piece.path.exists() {
                            piece.publish(b, &hash, true, &CancellationToken::new())?;
                        }
                    }
                }
                file.seek(SeekFrom::Start(start as u64)).map_err(err)?;
                file.write_all(&data).map_err(err)?;
            }
            if let Some(restart) = fallback {
                step = self.unit;
                off = restart
            }
        }
        Ok(())
    }
}
pub async fn download(h: &Http, url: &str, path: &Path, size: usize, hash: &str, png: bool, single: bool, unit: usize) -> Result<Value> {
    if !valid_hash(hash) || size == 0 || size > arguments::MAX_SAFE_INTEGER as usize || !(1..=2097152).contains(&unit) {
        return Err(image_mismatch());
    }
    let output = Output::at(path)?;
    let mut r = json!({"path":output.path,"bytes":size,"sha256":hash});
    if output.existing(size, hash, png)? {
        if !png {
            r["reused"] = true.into()
        }
        return Ok(r);
    }
    let asset = Asset { h, url, size, hash, png, unit };
    let cache = output.path.with_file_name(format!(
        ".huiyu-parts-{}",
        digest(format!("{}\n{hash}", output.path.file_name().unwrap().to_string_lossy()).as_bytes())
    ));
    let mut mode = if h.mode == "relay" {
        "parts"
    } else if size >= 1048576 && !single {
        "range"
    } else {
        "whole"
    };
    let mut file = output.pending()?;
    if let Err(e) = asset.fill(&mut file, &cache, single, mode).await {
        if mode != "range" || e.code != "RANGE_UNSUPPORTED" && !matches!(e.status.map(|s| s.as_u16()), Some(400 | 405 | 416 | 501)) {
            return Err(e);
        }
        mode = "whole";
        file = output.pending()?;
        asset.fill(&mut file, &cache, true, mode).await?;
    }
    if png {
        file.rewind().map_err(err)?;
        let mut b = [0; 8];
        file.read_exact(&mut b).map_err(err)?;
        if &b != b"\x89PNG\r\n\x1a\n" {
            return Err(image_mismatch());
        }
    }
    output.finish(file, size, hash, true, png, &CancellationToken::new())?;
    if png && mode == "parts" && checked_fs::safe(&cache, true, false).is_ok() {
        if let Ok(entries) = fs::read_dir(&cache) {
            for e in entries.flatten() {
                if e.file_name().to_string_lossy().split_once('.').is_some_and(|(i, s)| i.parse::<usize>().is_ok() && valid_hash(s)) {
                    let _ = fs::remove_file(e.path());
                }
            }
        }
        let _ = fs::remove_dir(cache);
    }
    if !png {
        r["transport"] = mode.into();
        r["reused"] = false.into()
    }
    Ok(r)
}

#[cfg(test)]
#[tokio::test]
async fn verified_window_resumes_without_publishing_corruption() {
    use axum::{Router, extract::Query, routing::get};
    use std::sync::{Arc, Mutex};
    const PART: usize = 128 * 1024;
    let temp = tempfile::tempdir().unwrap();
    let output = Output::at(&temp.path().join("original.png")).unwrap();
    let cache = output.path.with_file_name(".parts");
    let mut payload = vec![3; PART * 10 + 12];
    payload[..8].copy_from_slice(b"\x89PNG\r\n\x1a\n");
    let payload = Arc::new(payload);
    let hash = digest(&payload);
    let requests = Arc::new(Mutex::new(Vec::new()));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let h = Http { mode: "setup", endpoint: format!("http://{}", listener.local_addr().unwrap()) };
    let app = Router::new().route(
        "/image",
        get({
            let data = payload.clone();
            let requests = requests.clone();
            move |Query(q): Query<std::collections::HashMap<String, usize>>| {
                let data = data.clone();
                let requests = requests.clone();
                async move {
                    let start = q["part"] * PART;
                    let end = (start + q.get("count").unwrap_or(&1) * PART).min(data.len());
                    let body = data[start..end].to_vec();
                    let mut log = requests.lock().unwrap();
                    log.push((start, end));
                    let part = if log.len() == 2 { "0".repeat(64) } else { digest(&body) };
                    (
                        [
                            ("content-type", "application/octet-stream".into()),
                            ("x-result-sha256", digest(&data)),
                            ("x-result-offset", start.to_string()),
                            ("x-result-bytes", data.len().to_string()),
                            ("x-part-sha256", part),
                        ],
                        body,
                    )
                }
            }
        }),
    );
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let asset = Asset { h: &h, url: "/image", size: payload.len(), hash: &hash, png: true, unit: PART };
    let mut file = output.pending().unwrap();
    assert!(asset.fill(&mut file, &cache, true, "parts").await.is_err());
    assert!(!output.path.exists());
    drop(file);
    let mut pending = output.pending().unwrap();
    asset.fill(&mut pending, &cache, true, "parts").await.unwrap();
    assert_eq!(requests.lock().unwrap().iter().map(|p| p.0).collect::<Vec<_>>(), [0, PART * 8, PART * 8]);
    output.finish(pending, payload.len(), &hash, true, true, &CancellationToken::new()).unwrap();
    assert_eq!(fs::read(&output.path).unwrap(), *payload);
    assert!(output.publish(b"new", &digest(b"new"), true, &CancellationToken::new()).is_err());
    assert_eq!(fs::read(&output.path).unwrap(), *payload);
    server.abort();
}
