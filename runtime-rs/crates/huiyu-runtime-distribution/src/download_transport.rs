use super::*;
use huiyu_core::download_transport::{
    self as transfer, CopyError, CopyEvent, Error, ParallelProgress, ParallelRangeConfig,
    ParallelRangeOutcome,
};
use std::{
    pin::Pin,
    task::{Context as TaskContext, Poll},
};
use tokio::io::{AsyncSeekExt, AsyncWrite, AsyncWriteExt};

pub(super) struct StreamHashWriter {
    inner: tokio::io::BufWriter<tokio::fs::File>,
    hasher: Option<aws_lc_rs::digest::Context>,
    pos: u64,
    hashed: u64,
}

impl StreamHashWriter {
    pub(super) fn new(
        inner: tokio::io::BufWriter<tokio::fs::File>,
        initial_hasher: Option<aws_lc_rs::digest::Context>,
        initial_pos: u64,
    ) -> Self {
        let hashed = if initial_hasher.is_some() {
            initial_pos
        } else {
            0
        };
        Self {
            inner,
            hasher: initial_hasher,
            pos: initial_pos,
            hashed,
        }
    }

    pub(super) async fn file_len(&self) -> std::io::Result<u64> {
        Ok(self.inner.get_ref().metadata().await?.len())
    }

    pub(super) async fn seek_to(&mut self, offset: u64) -> std::io::Result<()> {
        self.inner.seek(std::io::SeekFrom::Start(offset)).await?;
        self.pos = offset;
        if self.pos != self.hashed {
            self.hasher = None;
        }
        Ok(())
    }

    pub(super) async fn truncate_to(&mut self, len: u64) -> std::io::Result<()> {
        self.inner.flush().await?;
        self.inner.get_ref().set_len(len).await?;
        if len == 0 {
            self.inner.seek(std::io::SeekFrom::Start(0)).await?;
            self.pos = 0;
            self.hashed = 0;
            self.hasher = Some(aws_lc_rs::digest::Context::new(&aws_lc_rs::digest::SHA256));
        } else {
            self.hasher = None;
        }
        Ok(())
    }

    pub(super) async fn flush_all(&mut self) -> std::io::Result<()> {
        self.inner.flush().await
    }

    pub(super) async fn sync_all(&self) -> std::io::Result<()> {
        self.inner.get_ref().sync_all().await
    }

    pub(super) fn finish_hash(self, expected_len: u64) -> Option<String> {
        let hasher = self.hasher?;
        (self.hashed == expected_len).then(|| hex::encode(hasher.finish().as_ref()))
    }
}

impl AsyncWrite for StreamHashWriter {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut TaskContext<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        let result = Pin::new(&mut self.inner).poll_write(cx, buf);
        if let Poll::Ready(Ok(n)) = result {
            if self.pos == self.hashed {
                if let Some(hasher) = self.hasher.as_mut() {
                    hasher.update(&buf[..n]);
                    self.hashed += n as u64;
                }
            } else {
                self.hasher = None;
            }
            self.pos += n as u64;
        }
        result
    }

    fn poll_flush(
        mut self: Pin<&mut Self>,
        cx: &mut TaskContext<'_>,
    ) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(cx)
    }

    fn poll_shutdown(
        mut self: Pin<&mut Self>,
        cx: &mut TaskContext<'_>,
    ) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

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
    output: &mut StreamHashWriter,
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
    sources = transfer::order_candidates(&plan.url, sources);
    let present = output.file_len().await.map_err(io_error)?;
    if present == plan.spec.bytes {
        return Ok(present);
    }
    let (range_capable, probed_etag) = if present == 0 || plan.parallel_ranges {
        if sources.len() > 1 {
            let _ = send.try_send(json!({
                "type":"progress","modelId":plan.id,"phase":"connecting",
                "bytesRead":present.min(plan.spec.bytes),"expectedBytes":plan.spec.bytes,
                "message":"正在测速优选最快下载源",
            }));
        }
        let outcome = transfer::probe_candidates(
            client,
            &plan.url,
            sources,
            Some(plan.spec.bytes),
            false,
            cancel,
        )
        .await
        .map_err(error)?;
        sources = outcome.ordered;
        (outcome.range_supported, outcome.etag)
    } else {
        (false, None)
    };
    if plan.parallel_ranges
        && plan.spec.bytes.saturating_sub(present) >= transfer::PARALLEL_MIN_BYTES
        && (range_capable || sources.len() == 1)
    {
        match ranges::write(
            plan,
            &sources[0],
            client,
            send,
            cancel,
            output,
            present,
            probed_etag,
        )
        .await?
        {
            ranges::Outcome::Complete(count) => {
                transfer::note_host_success(&sources[0], None);
                return Ok(count);
            }
            ranges::Outcome::Resume {
                try_other_source: true,
            } => {
                transfer::note_host_failure(&sources[0]);
                sources.rotate_left(1);
            }
            ranges::Outcome::Resume {
                try_other_source: false,
            } => {}
        }
    }
    let mut last = None;
    let mut origin_failure = None;
    for round in 0..4 {
        let mut restart_source = None;
        let mut retryable = false;
        for source in &sources {
            let failure =
                match write_source(plan, source, client, send, cancel, output, false).await {
                    Ok(bytes) => {
                        transfer::note_host_success(source, None);
                        return Ok(bytes);
                    }
                    Err(failure) => failure,
                };
            if failure.code == "RANGE_UNSUPPORTED" {
                restart_source.get_or_insert(source);
                continue;
            }
            transfer::note_host_failure(source);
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
            && (!retryable || round == 3)
        {
            match write_source(plan, source, client, send, cancel, output, true).await {
                Ok(bytes) => return Ok(bytes),
                Err(failure) if transient(&failure) && round < 3 => {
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
        if round == 3 {
            let mut failure = last.unwrap_or_else(|| error(Error::Network));
            failure
                .message
                .push_str("；已自动重试 3 次，可点击重试继续");
            return Err(failure);
        }
        let received = output.file_len().await.map_err(io_error)?;
        let _ = send.try_send(
            json!({"type":"progress","modelId":plan.id,"phase":"retrying",
            "bytesRead":received,"expectedBytes":plan.spec.bytes,
            "message":format!("连接中断，正在重试（{}/3）；已下载部分保留", round + 1)}),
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
    output: &mut StreamHashWriter,
    allow_restart: bool,
) -> Result<u64> {
    stopped(cancel, send)?;
    let mut count = output.file_len().await.map_err(io_error)?;
    if count > plan.spec.bytes {
        output.truncate_to(0).await.map_err(io_error)?;
        count = 0;
    }
    output.seek_to(count).await.map_err(io_error)?;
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
        output.truncate_to(0).await.map_err(io_error)?;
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
        output.truncate_to(start).await.map_err(io_error)?;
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
        output: &mut StreamHashWriter,
        start: u64,
        etag: Option<String>,
    ) -> Result<Outcome> {
        stopped(cancel, send)?;
        let url = url::Url::parse(source).map_err(|_| ApiError::invalid("模型来源地址无效"))?;
        let host = url.host_str().unwrap_or_default().to_owned();
        let total = plan.spec.bytes;
        let mut speed = Speed::new(start);
        output.seek_to(start).await.map_err(io_error)?;
        download_progress(plan, send, "connecting", &host, start, None);

        let config = ParallelRangeConfig::for_transfer(start, total, etag, false);
        let threads = config.concurrency;
        let outcome = transfer::copy_parallel_ranges(
            client,
            url,
            output,
            config,
            cancel,
            || stopped(cancel, send),
            |progress: ParallelProgress| {
                stopped(cancel, send)?;
                let rate = speed.sample(progress.received);
                let _ = send.try_send(json!({
                    "type": "progress",
                    "modelId": plan.id,
                    "phase": if progress.retrying > 0 {
                        "retrying"
                    } else if progress.received > start {
                        "downloading"
                    } else {
                        "connecting"
                    },
                    "bytesRead": progress.received,
                    "expectedBytes": total,
                    "source": host,
                    "bytesPerSecond": rate,
                    "message": if progress.retrying > 0 {
                        "连接波动，正在重试分段"
                    } else {
                        "多线程分片并发下载"
                    },
                    "threads": threads,
                }));
                Ok(())
            },
        )
        .await
        .map_err(|failure| match failure {
            CopyError::Transfer(cause) => error(cause),
            CopyError::Observer(cause) => cause,
        })?;

        match outcome {
            ParallelRangeOutcome::Complete { bytes, .. } => {
                download_progress(plan, send, "downloading", &host, bytes, speed.sample(bytes));
                Ok(Outcome::Complete(bytes))
            }
            ParallelRangeOutcome::Fallback {
                committed,
                retry_other_source,
                ..
            } => {
                let _ = send.try_send(json!({
                    "type": "progress",
                    "modelId": plan.id,
                    "phase": "retrying",
                    "bytesRead": committed,
                    "expectedBytes": total,
                    "message": "分段连接不可用，正在从已写入的位置继续",
                }));
                Ok(Outcome::Resume {
                    try_other_source: retry_other_source,
                })
            }
        }
    }
}

mod sources {
    //! Pinned ModelScope / Hugging Face mirror identities verified by SHA-256.
    use super::*;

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
}
