use super::*;
use huiyu_core::download_transport::{self as transfer, CopyError, CopyEvent, Error};
use tokio::io::AsyncSeekExt;
use tokio::io::AsyncWriteExt;

fn error(error: Error) -> ApiError {
    match error {
        Error::Cancelled => ApiError::new(409, "CANCELLED", "下载已取消"),
        Error::Timeout => ApiError::new(504, "DOWNLOAD_TIMEOUT", "下载响应超时，请检查网络后重试"),
        Error::Network => ApiError::new(502, "DOWNLOAD_FAILED", "模型下载中断，请检查网络后重试"),
        Error::Status(status) => ApiError::new(
            502,
            if matches!(status, 408 | 429 | 500..=599) {
                "DOWNLOAD_RETRYABLE_HTTP"
            } else {
                "DOWNLOAD_HTTP"
            },
            format!("下载源暂未提供文件（HTTP {status}），请稍后重试"),
        ),
        Error::Range => ApiError::new(
            502,
            "RANGE_MISMATCH",
            "来源续传范围不匹配，未发布；请核对来源后重试",
        ),
        Error::Size => ApiError::new(
            502,
            "SIZE_MISMATCH",
            "来源文件大小与固定清单不符，已停止下载",
        ),
        Error::Incomplete => {
            ApiError::new(502, "DOWNLOAD_FAILED", "下载不完整，未发布模型文件；请重试")
        }
        Error::Encoding | Error::Redirect => {
            ApiError::new(502, "DOWNLOAD_HTTP", "来源响应编码或重定向不符合下载策略")
        }
        Error::Io(error) => io_error(error),
    }
}
pub(super) async fn write(
    plan: &DownloadPlan,
    client: &reqwest::Client,
    send: &Sender<Value>,
    cancel: &CancellationToken,
    output: &mut tokio::io::BufWriter<tokio::fs::File>,
) -> Result<u64> {
    let mut sources = vec![plan.url.clone()];
    if let Some(mirror) = sources::model_mirror(plan) {
        sources.push(mirror);
    }
    if plan.allow_mirror {
        let base = sources.clone();
        for url in base {
            for mirror in transfer::public_mirrors(&url) {
                if !sources.contains(&mirror) {
                    sources.push(mirror);
                }
            }
        }
    }
    sources::prioritize(&mut sources);
    let present = output.get_ref().metadata().await.map_err(io_error)?.len();
    if present == plan.spec.bytes {
        return Ok(present);
    }
    let range_capable = if present == 0 || plan.parallel_ranges {
        if sources.len() > 1 {
            let _ = send.try_send(json!({
                "type":"progress","modelId":plan.id,"phase":"connecting",
                "bytesRead":present.min(plan.spec.bytes),"expectedBytes":plan.spec.bytes,
                "message":"正在选择可用下载源",
            }));
        }
        sources::order(plan, client, cancel, &mut sources, present).await?
    } else {
        false
    };
    if plan.parallel_ranges
        && plan.spec.bytes.saturating_sub(present) >= ranges::MIN_BYTES
        && (range_capable || sources.len() == 1)
    {
        match ranges::write(plan, &sources[0], client, send, cancel, output, present).await? {
            ranges::Outcome::Complete(count) => {
                sources::note_success(&sources[0]);
                return Ok(count);
            }
            ranges::Outcome::Resume {
                try_other_source: true,
            } => {
                sources::note_failure(&sources[0]);
                sources.rotate_left(1);
            }
            ranges::Outcome::Resume {
                try_other_source: false,
            } => {}
        }
    }
    let mut last = None;
    let mut origin_failure = None;
    for round in 0..3 {
        let mut restart_source = None;
        let mut retryable = false;
        for source in &sources {
            let failure =
                match write_source(plan, source, client, send, cancel, output, false).await {
                    Ok(bytes) => {
                        sources::note_success(source);
                        return Ok(bytes);
                    }
                    Err(failure) => failure,
                };
            if failure.code == "RANGE_UNSUPPORTED" {
                restart_source.get_or_insert(source);
                continue;
            }
            sources::note_failure(source);
            if transient(&failure) {
                retryable = true;
                last = Some(failure);
            } else if !matches!(
                failure.code.as_str(),
                "DOWNLOAD_HTTP" | "DOWNLOAD_ACCESS" | "SIZE_MISMATCH" | "RANGE_MISMATCH"
            ) {
                return Err(failure);
            } else if source == &plan.url {
                origin_failure = Some(failure);
            } else if last.is_none() {
                last = Some(failure);
            }
            output.flush().await.map_err(io_error)?;
        }
        if let Some(source) = restart_source
            && (!retryable || round == 2)
        {
            match write_source(plan, source, client, send, cancel, output, true).await {
                Ok(bytes) => return Ok(bytes),
                Err(failure) if transient(&failure) && round < 2 => {
                    output.flush().await.map_err(io_error)?;
                    retryable = true;
                    last = Some(failure);
                }
                Err(failure) => return Err(failure),
            }
        }
        if !retryable {
            return Err(origin_failure
                .or(last)
                .unwrap_or_else(|| error(Error::Network)));
        }
        if round == 2 {
            let mut failure = last.unwrap_or_else(|| error(Error::Network));
            failure
                .message
                .push_str("；已自动重试 2 次，可点击重试继续");
            return Err(failure);
        }
        let received = output.get_ref().metadata().await.map_err(io_error)?.len();
        let _ = send.try_send(
            json!({"type":"progress","modelId":plan.id,"phase":"retrying",
            "bytesRead":received,"expectedBytes":plan.spec.bytes,
            "message":format!("连接中断，正在重试（{}/2）；已下载部分保留", round + 1)}),
        );
        tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(error(Error::Cancelled)),
            _ = tokio::time::sleep(Duration::from_secs(1 << round)) => {}
        }
    }
    Err(error(Error::Network))
}

fn transient(error: &ApiError) -> bool {
    matches!(
        error.code.as_str(),
        "DOWNLOAD_FAILED" | "DOWNLOAD_TIMEOUT" | "DOWNLOAD_RETRYABLE_HTTP"
    )
}

async fn write_source(
    plan: &DownloadPlan,
    source: &str,
    client: &reqwest::Client,
    send: &Sender<Value>,
    cancel: &CancellationToken,
    output: &mut tokio::io::BufWriter<tokio::fs::File>,
    allow_restart: bool,
) -> Result<u64> {
    stopped(cancel, send)?;
    let mut count = output.get_ref().metadata().await.map_err(io_error)?.len();
    if count > plan.spec.bytes {
        output.get_ref().set_len(0).await.map_err(io_error)?;
        count = 0;
    }
    output
        .seek(std::io::SeekFrom::Start(count))
        .await
        .map_err(io_error)?;
    if count == plan.spec.bytes {
        return Ok(count);
    }
    let mut headers = reqwest::header::HeaderMap::new();
    if count > 0 {
        headers.insert("range", format!("bytes={count}-").parse().unwrap());
    }
    let url = url::Url::parse(source).map_err(|_| ApiError::invalid("模型来源地址无效"))?;
    let host = url.host_str().unwrap_or_default().to_owned();
    download_progress(plan, send, "connecting", &host, count, None);
    let timeout = if plan.allow_mirror
        && (!transfer::public_mirrors(&plan.url).is_empty() || sources::model_mirror(plan).is_some())
    {
        15
    } else {
        60
    };
    let response = transfer::response(
        client,
        url,
        headers,
        Duration::from_secs(timeout),
        cancel,
        false,
    )
    .await
    .map_err(error)?;
    if !response.status().is_success() && source.starts_with("https://civitai.com/") {
        return Err(
            if matches!(response.status().as_u16(), 408 | 429 | 500..=599) {
                error(Error::Status(response.status().as_u16()))
            } else {
                civitai_failure(&format!("（HTTP {}）", response.status().as_u16()))
            },
        );
    }
    if matches!(response.status().as_u16(), 401 | 403) {
        return Err(ApiError::new(
            403,
            "DOWNLOAD_ACCESS",
            "下载来源要求访问许可或拒绝请求，请在来源页面核对访问权；不会将授权请求转到镜像",
        ));
    }
    if response.status().is_success()
        && response
            .headers()
            .get("content-type")
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| {
                matches!(
                    value
                        .split(';')
                        .next()
                        .unwrap_or("")
                        .trim()
                        .to_ascii_lowercase()
                        .as_str(),
                    "text/html" | "application/xhtml+xml"
                )
            })
    {
        return Err(ApiError::new(
            502,
            "DOWNLOAD_HTTP",
            "下载来源返回了网页而非文件，未写入；请检查来源或换源重试",
        ));
    }
    // A full-file request keeps the model installer's existing HTTP status contract.
    if count == 0 && response.status() == reqwest::StatusCode::PARTIAL_CONTENT {
        return Err(error(Error::Status(206)));
    }
    let start = transfer::range(&response, count, plan.spec.bytes, None).map_err(error)?;
    if start == 0 && count > 0 {
        if !allow_restart {
            return Err(ApiError::new(
                502,
                "RANGE_UNSUPPORTED",
                "来源未接受续传，正在检查其他来源",
            ));
        }
        output.get_ref().set_len(0).await.map_err(io_error)?;
        output
            .seek(std::io::SeekFrom::Start(0))
            .await
            .map_err(io_error)?;
    }
    download_progress(plan, send, "downloading", &host, start, None);
    let mut meter = Speed::new(start);
    let copied = transfer::copy(
        response,
        output,
        start,
        plan.spec.bytes,
        Duration::from_secs(60),
        cancel,
        |event| {
            stopped(cancel, send)?;
            if let CopyEvent::AfterWrite {
                received,
                report: true,
            } = event
            {
                download_progress(
                    plan,
                    send,
                    "downloading",
                    &host,
                    received,
                    meter.sample(received),
                );
            }
            Ok(())
        },
    )
    .await;
    if matches!(&copied, Err(CopyError::Transfer(Error::Size))) {
        // An oversized body is a source error. Preserve the prefix from before this request.
        output.flush().await.map_err(io_error)?;
        output.get_ref().set_len(start).await.map_err(io_error)?;
    }
    copied.map_err(|failure| match failure {
        CopyError::Transfer(cause) => error(cause),
        CopyError::Observer(cause) => cause,
    })
}

struct Speed {
    sampled_at: Instant,
    received: u64,
    rate: Option<f64>,
}

impl Speed {
    fn new(received: u64) -> Self {
        Self {
            sampled_at: Instant::now(),
            received,
            rate: None,
        }
    }

    fn sample(&mut self, received: u64) -> Option<f64> {
        let now = Instant::now();
        let elapsed = now.duration_since(self.sampled_at).as_secs_f64();
        if elapsed >= 1.0 {
            let current = received.saturating_sub(self.received) as f64 / elapsed;
            self.rate = Some(self.rate.map_or(current, |rate| rate * 0.6 + current * 0.4));
            self.sampled_at = now;
            self.received = received;
        }
        self.rate
    }
}

fn download_progress(
    plan: &DownloadPlan,
    send: &Sender<Value>,
    phase: &str,
    host: &str,
    received: u64,
    speed: Option<f64>,
) {
    let _ = send.try_send(json!({"type":"progress","modelId":plan.id,"phase":phase,
        "bytesRead":received,"expectedBytes":plan.spec.bytes,"source":host,"bytesPerSecond":speed}));
}
fn civitai_failure(status: &str) -> ApiError {
    ApiError::new(
        502,
        "DOWNLOAD_ACCESS",
        format!(
            "Civitai 下载来源不可达或需要登录{status}；可从来源页面下载固定版本，在准备页填写已有权重路径后继续，编码器和 VAE 仍会单独准备"
        ),
    )
}

mod ranges {
    use super::*;
    use futures_util::{StreamExt, stream};
    use std::{
        convert::Infallible,
        sync::atomic::{AtomicU64, AtomicUsize, Ordering::Relaxed},
    };

    pub(super) const MIN_BYTES: u64 = 128 * 1024 * 1024;
    const SEGMENT_BYTES: u64 = 16 * 1024 * 1024;
    const CONCURRENCY: usize = 3;
    const HEADER_TIMEOUT: Duration = Duration::from_secs(20);
    const IDLE_TIMEOUT: Duration = Duration::from_secs(25);

    struct Progress {
        received: AtomicU64,
        retrying: AtomicUsize,
    }

    pub(super) enum Outcome {
        Complete(u64),
        Resume { try_other_source: bool },
    }

    pub(super) async fn write(
        plan: &DownloadPlan,
        source: &str,
        client: &reqwest::Client,
        send: &Sender<Value>,
        cancel: &CancellationToken,
        output: &mut tokio::io::BufWriter<tokio::fs::File>,
        start: u64,
    ) -> Result<Outcome> {
        stopped(cancel, send)?;
        let url = url::Url::parse(source).map_err(|_| ApiError::invalid("模型来源地址无效"))?;
        let host = url.host_str().unwrap_or_default();
        let total = plan.spec.bytes;
        let progress = Progress {
            received: AtomicU64::new(start),
            retrying: AtomicUsize::new(0),
        };
        let mut speed = Speed::new(start);
        let mut tick = tokio::time::interval(Duration::from_millis(250));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        output
            .seek(std::io::SeekFrom::Start(start))
            .await
            .map_err(io_error)?;
        download_progress(plan, send, "connecting", host, start, None);

        // Ordered writes retain the pre-existing .part format and bound buffered
        // data to three segments per active file. A drop can only lose the window.
        let mut jobs = stream::iter((start..total).step_by(SEGMENT_BYTES as usize))
            .map(|start| {
                let end = (start + SEGMENT_BYTES).min(total) - 1;
                fetch_segment(client, &url, start, end, total, cancel, &progress)
            })
            .buffered(CONCURRENCY);
        let mut committed = start;
        loop {
            tokio::select! {
                biased;
                _ = cancel.cancelled() => return Err(error(Error::Cancelled)),
                segment = jobs.next() => {
                    let Some((bytes, result)) = segment else { break };
                    stopped(cancel, send)?;
                    if matches!(result, Err(Error::Cancelled)) {
                        return Err(error(Error::Cancelled));
                    }
                    output.write_all(&bytes).await.map_err(io_error)?;
                    committed += bytes.len() as u64;
                    if let Err(failure) = result {
                        output.flush().await.map_err(io_error)?;
                        let try_other_source = !matches!(failure, Error::Range | Error::Status(200 | 416));
                        let _ = send.try_send(json!({
                            "type":"progress","modelId":plan.id,"phase":"retrying",
                            "bytesRead":committed,"expectedBytes":total,
                            "message":"分段连接不可用，正在从已写入的位置继续",
                        }));
                        return Ok(Outcome::Resume { try_other_source });
                    }
                }
                _ = tick.tick() => {
                    stopped(cancel, send)?;
                    let received = progress.received.load(Relaxed);
                    let rate = speed.sample(received);
                    let retrying = progress.retrying.load(Relaxed) > 0;
                    let _ = send.try_send(json!({
                        "type":"progress","modelId":plan.id,
                        "phase":if retrying {"retrying"} else if received > start {"downloading"} else {"connecting"},
                        "bytesRead":received,"expectedBytes":total,"source":host,"bytesPerSecond":rate,
                        "message":if retrying {"连接波动，正在重试分段"} else {"并行分段下载"},
                    }));
                }
            }
        }
        download_progress(
            plan,
            send,
            "downloading",
            host,
            committed,
            speed.sample(committed),
        );
        Ok(Outcome::Complete(committed))
    }

    async fn fetch_segment(
        client: &reqwest::Client,
        url: &url::Url,
        start: u64,
        end: u64,
        total: u64,
        cancel: &CancellationToken,
        progress: &Progress,
    ) -> (Vec<u8>, std::result::Result<(), Error>) {
        let mut bytes = Vec::with_capacity((end - start + 1) as usize);
        for attempt in 0..3 {
            let offset = start + bytes.len() as u64;
            let mut headers = reqwest::header::HeaderMap::new();
            headers.insert("range", format!("bytes={offset}-{end}").parse().unwrap());
            let response =
                transfer::response(client, url.clone(), headers, HEADER_TIMEOUT, cancel, false).await;
            let mut delay =
                Duration::from_millis((1000 << attempt) + (start / SEGMENT_BYTES % 7) * 120);
            let failure = match response {
                Ok(response) => match transfer::partial_range(&response, offset, end, total, None) {
                    Ok(()) => {
                        let mut last = offset;
                        let copied = transfer::copy(
                            response,
                            &mut bytes,
                            offset,
                            end + 1,
                            IDLE_TIMEOUT,
                            cancel,
                            |event| {
                                if let CopyEvent::AfterWrite { received, .. } = event {
                                    progress.received.fetch_add(received - last, Relaxed);
                                    last = received;
                                }
                                Ok::<_, Infallible>(())
                            },
                        )
                        .await;
                        match copied {
                            Ok(_) => return (bytes, Ok(())),
                            Err(CopyError::Transfer(Error::Size)) => {
                                progress.received.fetch_sub(last - offset, Relaxed);
                                bytes.truncate((offset - start) as usize);
                                Error::Size
                            }
                            Err(CopyError::Transfer(failure)) => failure,
                            Err(CopyError::Observer(never)) => match never {},
                        }
                    }
                    Err(failure) => {
                        if matches!(failure, Error::Status(429 | 503)) {
                            delay = retry_after(&response).unwrap_or(delay);
                        }
                        failure
                    }
                },
                Err(failure) => failure,
            };
            let retryable = matches!(
                failure,
                Error::Timeout
                    | Error::Network
                    | Error::Incomplete
                    | Error::Status(408 | 429 | 500..=599)
            );
            if !retryable || attempt == 2 || start + bytes.len() as u64 > end {
                return (bytes, Err(failure));
            }
            progress.retrying.fetch_add(1, Relaxed);
            let cancelled = tokio::select! {
                biased;
                _ = cancel.cancelled() => true,
                _ = tokio::time::sleep(delay) => false,
            };
            progress.retrying.fetch_sub(1, Relaxed);
            if cancelled {
                return (bytes, Err(Error::Cancelled));
            }
        }
        unreachable!("the last range attempt always returns")
    }

    fn retry_after(response: &reqwest::Response) -> Option<Duration> {
        let value = response.headers().get("retry-after")?.to_str().ok()?.trim();
        let seconds = value.parse::<u64>().ok().or_else(|| {
            let until = chrono::DateTime::parse_from_rfc2822(value)
                .ok()?
                .timestamp();
            let now = SystemTime::now().duration_since(UNIX_EPOCH).ok()?.as_secs() as i64;
            Some(until.saturating_sub(now).max(0) as u64)
        })?;
        Some(Duration::from_secs(seconds.clamp(1, 60)))
    }
}

mod sources {
    //! Race a bounded public-file prefix; never probe credential-bearing mirrors.
    use super::*;
    use futures_util::{StreamExt, stream::FuturesUnordered};
    use std::{
        collections::HashMap,
        sync::{LazyLock, Mutex},
    };

    #[derive(Default)]
    struct HostHealth {
        hosts: HashMap<String, i32>,
    }

    static HOST_HEALTH: LazyLock<Mutex<HostHealth>> =
        LazyLock::new(|| Mutex::new(HostHealth::default()));

    fn host_key(source: &str) -> Option<String> {
        url::Url::parse(source)
            .ok()
            .and_then(|u| u.host_str().map(str::to_ascii_lowercase))
    }

    pub(super) fn note_failure(source: &str) {
        let Some(host) = host_key(source) else {
            return;
        };
        if let Ok(mut state) = HOST_HEALTH.lock() {
            let entry = state.hosts.entry(host).or_insert(0);
            *entry = (*entry).min(0).saturating_sub(1).max(-8);
        }
    }

    pub(super) fn note_success(source: &str) {
        let Some(host) = host_key(source) else {
            return;
        };
        if let Ok(mut state) = HOST_HEALTH.lock() {
            let entry = state.hosts.entry(host).or_insert(0);
            *entry = (*entry).max(0).saturating_add(1).min(8);
        }
    }

    pub(super) fn prioritize(sources: &mut Vec<String>) {
        if sources.len() < 2 {
            return;
        }
        let Ok(state) = HOST_HEALTH.lock() else {
            return;
        };
        let rank = |source: &str| -> i32 {
            let score = host_key(source)
                .and_then(|host| state.hosts.get(&host).copied())
                .unwrap_or(0);
            if score < 0 {
                1
            } else if score > 0 {
                -1
            } else {
                0
            }
        };
        sources.sort_by_key(|source| rank(source));
    }

    pub(super) fn model_mirror(plan: &DownloadPlan) -> Option<String> {
        if !plan.allow_mirror {
            return None;
        }
        static MIRRORS: std::sync::LazyLock<Value> = std::sync::LazyLock::new(|| {
            serde_json::from_str(include_str!(
                "../../../../tools/inference/managed-model-mirrors.json"
            ))
            .expect("bundled model mirror identities")
        });
        MIRRORS["files"].as_array()?.iter().find(|file| {
            file["sourceUrl"] == plan.url
                && file["bytes"] == plan.spec.bytes
                && file["sha256"] == plan.spec.sha256
        })?["mirrorUrl"]
            .as_str()
            .map(str::to_owned)
    }

    pub(super) async fn order(
        plan: &DownloadPlan,
        client: &reqwest::Client,
        cancel: &CancellationToken,
        sources: &mut Vec<String>,
        retained: u64,
    ) -> Result<bool> {
        prioritize(sources);
        if sources.len() < 2 || plan.spec.bytes < 32 * 1024 * 1024 {
            return Ok(false);
        }
        let chosen = {
            let mut attempts = FuturesUnordered::new();
            for source in sources.iter().cloned() {
                let client = client.clone();
                let cancel = cancel.clone();
                let total = plan.spec.bytes;
                attempts.push(async move {
                    probe(&client, &source, total, retained, &cancel)
                        .await
                        .then_some(source)
                });
            }
            tokio::select! {
                biased;
                _ = cancel.cancelled() => return Err(error(Error::Cancelled)),
                chosen = async {
                    while let Some(result) = attempts.next().await {
                        if result.is_some() { return result; }
                    }
                    None
                } => chosen,
            }
        };
        let Some(chosen) = chosen else {
            return Ok(false);
        };
        note_success(&chosen);
        sources.retain(|source| source != &chosen);
        if chosen != plan.url {
            // A publisher that lost the live probe remains a fallback after the other mirrors.
            sources.rotate_left(1);
        }
        sources.insert(0, chosen);
        Ok(true)
    }

    async fn probe(
        client: &reqwest::Client,
        source: &str,
        total: u64,
        retained: u64,
        cancel: &CancellationToken,
    ) -> bool {
        let bytes = 128 * 1024;
        let start = retained.max(1024 * 1024).min(total - bytes);
        let end = start + bytes - 1;
        let probe = async {
            let mut headers = reqwest::header::HeaderMap::new();
            headers.insert("range", format!("bytes={start}-{end}").parse().unwrap());
            let url = url::Url::parse(source).ok()?;
            let mut response =
                transfer::response(client, url, headers, Duration::from_secs(8), cancel, false)
                    .await
                    .ok()?;
            transfer::partial_range(&response, start, end, total, None).ok()?;
            let mut received = 0;
            while let Some(chunk) = response.chunk().await.ok()? {
                received += chunk.len() as u64;
                if received > bytes {
                    return None;
                }
            }
            (received == bytes).then_some(())
        };
        tokio::select! {
            biased;
            _ = cancel.cancelled() => false,
            result = tokio::time::timeout(Duration::from_secs(8), probe) => matches!(result, Ok(Some(()))),
        }
    }
}
