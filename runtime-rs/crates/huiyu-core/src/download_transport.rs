#[cfg(test)]
use futures_util::stream;
use futures_util::{StreamExt, stream::FuturesUnordered};
use reqwest::{
    Response,
    header::{CONTENT_LENGTH, HeaderMap},
};
use std::{
    collections::{HashMap, VecDeque},
    convert::Infallible,
    io,
    sync::{
        Arc, LazyLock, Mutex, OnceLock,
        atomic::{AtomicU8, AtomicU64, AtomicUsize, Ordering},
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio::io::{AsyncWrite, AsyncWriteExt};
use tokio_util::sync::CancellationToken;

#[derive(Debug)]
pub enum Error {
    Cancelled,
    Timeout,
    Network,
    Status(u16),
    Redirect,
    Encoding,
    Size,
    Range,
    Incomplete,
    Io(io::Error),
}
pub enum CopyError<E> {
    Transfer(Error),
    Observer(E),
}
pub enum CopyEvent {
    BeforeWrite,
    AfterWrite { received: u64, report: bool },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DownloadSourceMode {
    Auto,
    China,
    Direct,
}

impl DownloadSourceMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::China => "china",
            Self::Direct => "direct",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "auto" => Some(Self::Auto),
            "china" | "mirror" | "cn" => Some(Self::China),
            "direct" | "global" => Some(Self::Direct),
            _ => None,
        }
    }

    fn to_u8(self) -> u8 {
        match self {
            Self::Auto => 0,
            Self::China => 1,
            Self::Direct => 2,
        }
    }

    fn from_u8(value: u8) -> Self {
        match value {
            1 => Self::China,
            2 => Self::Direct,
            _ => Self::Auto,
        }
    }
}

const SOURCE_MODE_UNSET: u8 = u8::MAX;
static SOURCE_MODE: AtomicU8 = AtomicU8::new(SOURCE_MODE_UNSET);
static ZH_CN_LOCALE: OnceLock<bool> = OnceLock::new();

pub fn source_mode() -> DownloadSourceMode {
    let raw = SOURCE_MODE.load(Ordering::Acquire);
    if raw != SOURCE_MODE_UNSET {
        return DownloadSourceMode::from_u8(raw);
    }
    let initial = std::env::var("HUIYU_DOWNLOAD_SOURCE")
        .ok()
        .and_then(|value| DownloadSourceMode::parse(&value))
        .unwrap_or(DownloadSourceMode::Auto);
    let _ = SOURCE_MODE.compare_exchange(
        SOURCE_MODE_UNSET,
        initial.to_u8(),
        Ordering::AcqRel,
        Ordering::Acquire,
    );
    DownloadSourceMode::from_u8(SOURCE_MODE.load(Ordering::Acquire))
}

pub fn set_source_mode(mode: DownloadSourceMode) {
    SOURCE_MODE.store(mode.to_u8(), Ordering::Release);
    clear_host_cache();
}

pub fn is_zh_cn_locale() -> bool {
    *ZH_CN_LOCALE.get_or_init(|| {
        let candidate = std::env::var("HUIYU_LOCALE")
            .ok()
            .filter(|v| !v.trim().is_empty())
            .or_else(sys_locale::get_locale)
            .or_else(|| std::env::var("LC_ALL").ok().filter(|v| !v.trim().is_empty()))
            .or_else(|| std::env::var("LANG").ok().filter(|v| !v.trim().is_empty()))
            .unwrap_or_default();
        let lower = candidate.trim().to_ascii_lowercase();
        lower.starts_with("zh")
    })
}

pub const PARALLEL_MIN_BYTES: u64 = 32 * 1024 * 1024;
pub const PARALLEL_SEGMENT_BYTES: u64 = 8 * 1024 * 1024;
pub const PROBE_TIMEOUT: Duration = Duration::from_secs(2);
const HOST_CACHE_TTL: Duration = Duration::from_secs(600);

pub fn recommended_concurrency(remaining_bytes: u64) -> usize {
    if remaining_bytes < PARALLEL_MIN_BYTES {
        1
    } else if remaining_bytes < 128 * 1024 * 1024 {
        4
    } else if remaining_bytes < 512 * 1024 * 1024 {
        6
    } else {
        8
    }
}

pub fn is_retryable_error(error: &Error) -> bool {
    matches!(
        error,
        Error::Timeout
            | Error::Network
            | Error::Incomplete
            | Error::Status(408 | 429 | 500..=599)
    )
}

pub fn strong_etag(headers: &HeaderMap) -> Option<String> {
    headers
        .get("etag")
        .and_then(|value| value.to_str().ok())
        .filter(|value| {
            value.starts_with('"')
                && value.ends_with('"')
                && value.len() >= 2
                && !value.contains(['\r', '\n'])
        })
        .map(str::to_owned)
}

#[derive(Clone, Debug)]
struct HostMetrics {
    score: i32,
    latency_ms: Option<u64>,
    range_supported: Option<bool>,
    updated_at: Instant,
}

static HOST_CACHE: LazyLock<Mutex<HashMap<String, HostMetrics>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn host_key(source: &str) -> Option<String> {
    url::Url::parse(source)
        .ok()
        .and_then(|u| u.host_str().map(str::to_ascii_lowercase))
}

pub fn clear_host_cache() {
    if let Ok(mut cache) = HOST_CACHE.lock() {
        cache.clear();
    }
}

pub fn note_host_failure(source: &str) {
    let Some(host) = host_key(source) else {
        return;
    };
    if let Ok(mut cache) = HOST_CACHE.lock() {
        let now = Instant::now();
        let entry = cache.entry(host).or_insert(HostMetrics {
            score: 0,
            latency_ms: None,
            range_supported: None,
            updated_at: now,
        });
        entry.score = entry.score.min(0).saturating_sub(1).max(-8);
        entry.updated_at = now;
    }
}

pub fn note_host_success(source: &str, latency: Option<Duration>) {
    note_host_probe(source, latency, None);
}

fn note_host_probe(source: &str, latency: Option<Duration>, range_supported: Option<bool>) {
    let Some(host) = host_key(source) else {
        return;
    };
    if let Ok(mut cache) = HOST_CACHE.lock() {
        let now = Instant::now();
        let entry = cache.entry(host).or_insert(HostMetrics {
            score: 0,
            latency_ms: None,
            range_supported: None,
            updated_at: now,
        });
        entry.score = entry.score.max(0).saturating_add(1).min(8);
        if let Some(rtt) = latency {
            let ms = rtt.as_millis().min(u64::MAX as u128) as u64;
            entry.latency_ms = Some(
                entry
                    .latency_ms
                    .map_or(ms, |prev| (prev * 2 + ms) / 3),
            );
        }
        if let Some(supported) = range_supported {
            entry.range_supported = Some(supported);
        }
        entry.updated_at = now;
    }
}

fn fresh_host_metrics(source: &str) -> Option<HostMetrics> {
    let host = host_key(source)?;
    let cache = HOST_CACHE.lock().ok()?;
    let metrics = cache.get(&host)?;
    (metrics.updated_at.elapsed() <= HOST_CACHE_TTL).then(|| metrics.clone())
}

// Public files retain the original revision/path and are still verified by
// the caller's fixed digest. Credential-bearing requests must not use this.
fn env_mirror_origin(name: &str) -> Option<String> {
    let raw = std::env::var(name).ok()?;
    let trimmed = raw.trim().trim_end_matches('/');
    let parsed = url::Url::parse(trimmed).ok()?;
    matches!(parsed.scheme(), "https" | "http").then(|| trimmed.to_owned())
}

fn push_unique(list: &mut Vec<String>, candidate: String) {
    if !list.contains(&candidate) {
        list.push(candidate);
    }
}

fn modelscope_hf_mirror(path: &str) -> Option<String> {
    let mut parts = path.splitn(5, '/');
    let owner = parts.next()?.trim();
    let repo = parts.next()?.trim();
    let action = parts.next()?.trim();
    let rev = parts.next()?.trim();
    let file = parts.next()?.trim();
    if owner.is_empty()
        || repo.is_empty()
        || rev.is_empty()
        || file.is_empty()
        || !matches!(action, "resolve" | "raw")
    {
        return None;
    }
    let ms_rev = if rev == "main" { "master" } else { rev };
    let origin = env_mirror_origin("HUIYU_MODELSCOPE_MIRROR")
        .unwrap_or_else(|| "https://modelscope.cn".to_owned());
    Some(format!("{origin}/models/{owner}/{repo}/resolve/{ms_rev}/{file}"))
}

pub fn is_china_mirror(url: &str) -> bool {
    let Some(host) = host_key(url) else {
        return false;
    };
    if [
        "modelscope.cn",
        "www.modelscope.cn",
        "hf-mirror.com",
        "mirrors.nju.edu.cn",
        "pypi.tuna.tsinghua.edu.cn",
        "mirrors.aliyun.com",
        "mirrors.huaweicloud.com",
        "registry.npmmirror.com",
        "gh-proxy.org",
        "ghfast.top",
    ]
    .iter()
    .any(|known| host == *known || host.ends_with(&format!(".{known}")))
    {
        return true;
    }
    for env_name in ["HUIYU_HF_MIRROR", "HUIYU_MODELSCOPE_MIRROR", "HUIYU_GITHUB_MIRROR"] {
        if let Some(origin) = env_mirror_origin(env_name)
            && host_key(&origin).as_deref() == Some(host.as_str())
        {
            return true;
        }
    }
    false
}

pub fn public_mirrors(url: &str) -> Vec<String> {
    let mut out = Vec::new();
    if let Some(path) = url.strip_prefix("https://huggingface.co/") {
        if path.contains("/resolve/") || path.contains("/raw/") {
            if let Some(custom) = env_mirror_origin("HUIYU_HF_MIRROR") {
                push_unique(&mut out, format!("{custom}/{path}"));
            }
            push_unique(&mut out, format!("https://hf-mirror.com/{path}"));
            if let Some(ms) = modelscope_hf_mirror(path) {
                push_unique(&mut out, ms);
            }
        }
        return out;
    }
    for origin in [
        "https://download.pytorch.org/whl/",
        "https://download-r2.pytorch.org/whl/",
    ] {
        if let Some(path) = url.strip_prefix(origin) {
            push_unique(
                &mut out,
                format!("https://mirrors.nju.edu.cn/pytorch/whl/{path}"),
            );
            return out;
        }
    }
    if let Some(path) = url.strip_prefix("https://files.pythonhosted.org/packages/") {
        push_unique(
            &mut out,
            format!("https://pypi.tuna.tsinghua.edu.cn/packages/{path}"),
        );
        push_unique(
            &mut out,
            format!("https://mirrors.aliyun.com/pypi/packages/{path}"),
        );
        return out;
    }
    if let Some(path) = url.strip_prefix("https://www.python.org/ftp/python/") {
        push_unique(
            &mut out,
            format!("https://mirrors.huaweicloud.com/python/{path}"),
        );
        push_unique(
            &mut out,
            format!("https://registry.npmmirror.com/-/binary/python/{path}"),
        );
        return out;
    }
    if let Some(rest) = url.strip_prefix("https://github.com/")
        && (rest.contains("/releases/download/")
            || rest.contains("/releases/latest/download/")
            || rest.contains("/archive/"))
    {
        if let Some(custom) = env_mirror_origin("HUIYU_GITHUB_MIRROR") {
            push_unique(&mut out, format!("{custom}/{url}"));
        }
        push_unique(&mut out, format!("https://gh-proxy.org/{url}"));
        push_unique(&mut out, format!("https://ghfast.top/{url}"));
    }
    out
}

pub fn order_candidates(direct_url: &str, candidates: Vec<String>) -> Vec<String> {
    let mut unique = Vec::with_capacity(candidates.len());
    for candidate in candidates {
        push_unique(&mut unique, candidate);
    }
    let mode = source_mode();
    if mode == DownloadSourceMode::Direct {
        let mut direct_only = Vec::new();
        if unique.iter().any(|u| u == direct_url) {
            direct_only.push(direct_url.to_owned());
        }
        for candidate in unique {
            if candidate != direct_url && !is_china_mirror(&candidate) {
                direct_only.push(candidate);
            }
        }
        if direct_only.is_empty() && !direct_url.is_empty() {
            direct_only.push(direct_url.to_owned());
        }
        return direct_only;
    }
    let prefer_china = mode == DownloadSourceMode::China || is_zh_cn_locale();
    let indexed: Vec<(usize, String)> = unique.into_iter().enumerate().collect();
    let mut ranked = indexed;
    ranked.sort_by_key(|(idx, candidate)| {
        let metrics = fresh_host_metrics(candidate);
        let health_tier = match metrics.as_ref().map(|m| m.score) {
            Some(s) if s > 0 => 0,
            Some(s) if s < 0 => 2,
            _ => 1,
        };
        let china = is_china_mirror(candidate);
        let region_tier = if mode == DownloadSourceMode::China {
            if china { 0 } else { 1 }
        } else if prefer_china {
            if china { 0 } else { 1 }
        } else if candidate == direct_url || !china {
            0
        } else {
            1
        };
        let latency = metrics
            .as_ref()
            .and_then(|m| m.latency_ms)
            .unwrap_or(u64::MAX / 2);
        if mode == DownloadSourceMode::China {
            // Always prefer domestic mirrors first in explicit China mode, sorted by health & speed.
            (region_tier, health_tier, latency, *idx)
        } else {
            // In Auto mode, a freshly proven healthy/fast host wins across regions.
            (health_tier, region_tier, latency, *idx)
        }
    });
    ranked.into_iter().map(|(_, url)| url).collect()
}

pub struct ProbeOutcome {
    pub ordered: Vec<String>,
    pub fastest: Option<String>,
    pub range_supported: bool,
    pub etag: Option<String>,
}

struct ProbeHit {
    url: String,
    elapsed: Duration,
    range_supported: bool,
    etag: Option<String>,
}

fn is_html_content_type(response: &Response) -> bool {
    response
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
}

async fn probe_single(
    client: &reqwest::Client,
    source: &str,
    expected_total: Option<u64>,
    reject_redirects: bool,
    delay: Duration,
    timeout: Duration,
    cancel: &CancellationToken,
) -> Option<ProbeHit> {
    if !delay.is_zero() {
        tokio::select! {
            biased;
            _ = cancel.cancelled() => return None,
            _ = tokio::time::sleep(delay) => {}
        }
    }
    let started = Instant::now();
    let url = url::Url::parse(source).ok()?;
    let probe_end = expected_total
        .map(|total| total.saturating_sub(1).min(1023))
        .unwrap_or(1023);
    let mut headers = HeaderMap::new();
    headers.insert("range", format!("bytes=0-{probe_end}").parse().ok()?);

    let work = async {
        let mut resp = response(client, url, headers, timeout, cancel, reject_redirects)
            .await
            .ok()?;
        let status = resp.status();
        if !status.is_success() || is_html_content_type(&resp) {
            return None;
        }
        let etag = strong_etag(resp.headers());
        let range_supported = if status == reqwest::StatusCode::PARTIAL_CONTENT {
            if let Some(total) = expected_total {
                partial_range(&resp, 0, probe_end, total, None).ok()?;
            } else {
                let cr = resp
                    .headers()
                    .get("content-range")
                    .and_then(|v| v.to_str().ok())?;
                if !cr.starts_with(&format!("bytes 0-{probe_end}/")) {
                    return None;
                }
            }
            let expected_len = probe_end + 1;
            let mut received = 0u64;
            while let Some(chunk) = resp.chunk().await.ok()? {
                received = received.saturating_add(chunk.len() as u64);
                if received > expected_len {
                    return None;
                }
                if received == expected_len {
                    break;
                }
            }
            if received != expected_len {
                return None;
            }
            true
        } else if status == reqwest::StatusCode::OK {
            if let Some(total) = expected_total
                && length(&resp).ok()?.is_some_and(|len| len != total)
            {
                return None;
            }
            false
        } else {
            return None;
        };
        Some(ProbeHit {
            url: source.to_owned(),
            elapsed: started.elapsed(),
            range_supported,
            etag,
        })
    };

    tokio::select! {
        biased;
        _ = cancel.cancelled() => None,
        result = tokio::time::timeout(timeout, work) => result.ok().flatten(),
    }
}

/// Race candidate mirrors and direct origin in parallel within a 1–2s window.
/// Remembers the fastest working host for subsequent transfers.
pub async fn probe_candidates(
    client: &reqwest::Client,
    direct_url: &str,
    candidates: Vec<String>,
    expected_total: Option<u64>,
    reject_redirects: bool,
    cancel: &CancellationToken,
) -> Result<ProbeOutcome, Error> {
    if cancel.is_cancelled() {
        return Err(Error::Cancelled);
    }
    let mut ordered = order_candidates(direct_url, candidates);
    if ordered.len() < 2 {
        let range_supported = ordered
            .first()
            .and_then(|u| fresh_host_metrics(u))
            .and_then(|m| m.range_supported)
            .unwrap_or(false);
        return Ok(ProbeOutcome {
            ordered,
            fastest: None,
            range_supported,
            etag: None,
        });
    }
    let mode = source_mode();
    let prefer_china = mode == DownloadSourceMode::China || is_zh_cn_locale();
    // Reuse freshly verified fast host metrics to avoid per-file Range probes:
    // < 5 min for small files, or < 60 s for large files when range support is already known.
    let small_file = expected_total.is_some_and(|total| total < PARALLEL_MIN_BYTES);
    if let Some(top) = ordered.first()
        && let Some(metrics) = fresh_host_metrics(top)
        && metrics.score > 0
        && metrics.latency_ms.is_some_and(|ms| ms <= 1500)
        && ((small_file && metrics.updated_at.elapsed() < Duration::from_secs(300))
            || (!small_file
                && metrics.updated_at.elapsed() < Duration::from_secs(60)
                && metrics.range_supported.is_some()))
    {
        return Ok(ProbeOutcome {
            fastest: Some(top.clone()),
            range_supported: metrics.range_supported.unwrap_or(false),
            etag: None,
            ordered,
        });
    }

    let probe_cancel = cancel.child_token();
    let mut attempts = FuturesUnordered::new();
    for source in ordered.iter().cloned() {
        let client = client.clone();
        let token = probe_cancel.clone();
        // Give domestic mirrors a small head start in zh-CN / China mode so tie-breaks favor them.
        let delay = if prefer_china && !is_china_mirror(&source) {
            Duration::from_millis(180)
        } else {
            Duration::ZERO
        };
        attempts.push(async move {
            probe_single(
                &client,
                &source,
                expected_total,
                reject_redirects,
                delay,
                PROBE_TIMEOUT,
                &token,
            )
            .await
        });
    }

    let chosen = tokio::select! {
        biased;
        _ = cancel.cancelled() => {
            probe_cancel.cancel();
            return Err(Error::Cancelled);
        }
        hit = async {
            while let Some(result) = attempts.next().await {
                if let Some(hit) = result {
                    return Some(hit);
                }
            }
            None
        } => hit,
    };
    probe_cancel.cancel();

    let Some(hit) = chosen else {
        return Ok(ProbeOutcome {
            ordered,
            fastest: None,
            range_supported: false,
            etag: None,
        });
    };
    note_host_probe(&hit.url, Some(hit.elapsed), Some(hit.range_supported));
    ordered.retain(|u| u != &hit.url);
    ordered.insert(0, hit.url.clone());
    Ok(ProbeOutcome {
        ordered,
        fastest: Some(hit.url),
        range_supported: hit.range_supported,
        etag: hit.etag,
    })
}

/** The caller supplies its authorized URL/client policy. This layer never chooses destinations or publishes files. */
pub async fn response(
    client: &reqwest::Client,
    url: url::Url,
    headers: HeaderMap,
    timeout: Duration,
    cancel: &CancellationToken,
    reject_redirects: bool,
) -> Result<Response, Error> {
    let request = client
        .get(url)
        .headers(headers)
        .header("accept-encoding", "identity")
        .send();
    let response = tokio::select! {
        biased;
        _ = cancel.cancelled() => return Err(Error::Cancelled),
        response = tokio::time::timeout(timeout, request) => response.map_err(|_| Error::Timeout)?.map_err(|_| Error::Network)?,
    };
    if reject_redirects && response.status().is_redirection() {
        return Err(Error::Redirect);
    }
    if response
        .headers()
        .get("content-encoding")
        .is_some_and(|encoding| encoding != "identity")
    {
        return Err(Error::Encoding);
    }
    Ok(response)
}
pub fn length(response: &Response) -> Result<Option<u64>, Error> {
    response
        .headers()
        .get(CONTENT_LENGTH)
        .map(|header| {
            header
                .to_str()
                .ok()
                .filter(|text| !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit()))
                .and_then(|text| text.parse::<u64>().ok())
                .filter(|value| *value <= 9_007_199_254_740_991)
                .ok_or(Error::Size)
        })
        .transpose()
}
pub fn range(
    response: &Response,
    offset: u64,
    total: u64,
    etag: Option<&str>,
) -> Result<u64, Error> {
    if response.status() == reqwest::StatusCode::OK {
        if length(response)?.is_some_and(|length| length != total) {
            return Err(Error::Size);
        }
        return Ok(0);
    }
    partial_range(response, offset, total.saturating_sub(1), total, etag)?;
    Ok(offset)
}

pub fn partial_range(
    response: &Response,
    start: u64,
    end: u64,
    total: u64,
    etag: Option<&str>,
) -> Result<(), Error> {
    if response.status() != reqwest::StatusCode::PARTIAL_CONTENT {
        return Err(Error::Status(response.status().as_u16()));
    }
    let expected = format!("bytes {start}-{end}/{total}");
    if start > end
        || end >= total
        || response
            .headers()
            .get("content-range")
            .and_then(|value| value.to_str().ok())
            != Some(expected.as_str())
        || length(response)?.is_some_and(|length| length != end - start + 1)
        || etag.is_some_and(|etag| {
            response
                .headers()
                .get("etag")
                .and_then(|value| value.to_str().ok())
                != Some(etag)
        })
    {
        return Err(Error::Range);
    }
    Ok(())
}
/** Observer checks run before and after every write; only progress notification is throttled. Flush/sync remains with the file owner. */
pub async fn copy<W: AsyncWrite + Unpin, E>(
    response: Response,
    output: &mut W,
    start: u64,
    total: u64,
    idle: Duration,
    cancel: &CancellationToken,
    mut observe: impl FnMut(CopyEvent) -> Result<(), E>,
) -> Result<u64, CopyError<E>> {
    let mut received = start;
    let mut stream = response.bytes_stream();
    let mut progress: Option<Instant> = None;
    loop {
        let next = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(CopyError::Transfer(Error::Cancelled)),
            next = tokio::time::timeout(idle, stream.next()) => next.map_err(|_| CopyError::Transfer(Error::Timeout))?,
        };
        let Some(chunk) = next else {
            break;
        };
        let chunk = chunk.map_err(|_| CopyError::Transfer(Error::Network))?;
        observe(CopyEvent::BeforeWrite).map_err(CopyError::Observer)?;
        let next = received
            .checked_add(chunk.len() as u64)
            .filter(|count| *count <= total)
            .ok_or(CopyError::Transfer(Error::Size))?;
        output
            .write_all(&chunk)
            .await
            .map_err(|error| CopyError::Transfer(Error::Io(error)))?;
        received = next;
        let report = progress.is_none_or(|last| last.elapsed() >= Duration::from_millis(250))
            || received == total;
        observe(CopyEvent::AfterWrite { received, report }).map_err(CopyError::Observer)?;
        if report {
            progress = Some(Instant::now());
        }
    }
    if received != total {
        return Err(CopyError::Transfer(Error::Incomplete));
    }
    Ok(received)
}

#[derive(Clone, Debug)]
pub struct ParallelRangeConfig {
    pub start: u64,
    pub total: u64,
    pub etag: Option<String>,
    pub reject_redirects: bool,
    pub header_timeout: Duration,
    pub idle_timeout: Duration,
    pub concurrency: usize,
    pub segment_bytes: u64,
    pub max_segment_retries: usize,
}

impl ParallelRangeConfig {
    pub fn for_transfer(start: u64, total: u64, etag: Option<String>, reject_redirects: bool) -> Self {
        let remaining = total.saturating_sub(start);
        Self {
            start,
            total,
            etag,
            reject_redirects,
            header_timeout: Duration::from_secs(20),
            idle_timeout: Duration::from_secs(25),
            concurrency: recommended_concurrency(remaining).max(4),
            segment_bytes: PARALLEL_SEGMENT_BYTES,
            max_segment_retries: 3,
        }
    }
}

pub enum ParallelRangeOutcome {
    Complete { bytes: u64, etag: Option<String> },
    Fallback { committed: u64, retry_other_source: bool, cause: Error },
}

pub struct ParallelProgress {
    pub received: u64,
    pub committed: u64,
    pub retrying: usize,
}

fn retry_after_header(response: &Response) -> Option<Duration> {
    let value = response.headers().get("retry-after")?.to_str().ok()?.trim();
    let seconds = value.parse::<u64>().ok().or_else(|| {
        // Basic RFC 2822 fallback skipped without chrono; numeric Retry-After covers standard CDNs.
        let _ = SystemTime::now().duration_since(UNIX_EPOCH).ok()?;
        None
    })?;
    Some(Duration::from_secs(seconds.clamp(1, 60)))
}

#[allow(clippy::too_many_arguments)]
async fn fetch_range_segment(
    client: &reqwest::Client,
    url: &url::Url,
    start: u64,
    end: u64,
    config: &ParallelRangeConfig,
    shared_etag: &Arc<Mutex<Option<String>>>,
    cancel: &CancellationToken,
    received_counter: &AtomicU64,
    retrying_counter: &AtomicUsize,
    mut bytes: Vec<u8>,
) -> (Vec<u8>, Result<(), Error>) {
    let needed = (end - start + 1) as usize;
    bytes.clear();
    if bytes.capacity() < needed {
        bytes.reserve(needed - bytes.capacity());
    }
    let max_attempts = config.max_segment_retries.saturating_add(1).max(1);
    for attempt in 0..max_attempts {
        let offset = start + bytes.len() as u64;
        let pinned_etag = shared_etag.lock().ok().and_then(|g| g.clone());
        let mut headers = HeaderMap::new();
        headers.insert("range", format!("bytes={offset}-{end}").parse().unwrap());
        if let Some(etag) = &pinned_etag
            && let Ok(val) = etag.parse()
        {
            headers.insert("if-range", val);
        }
        let resp = response(
            client,
            url.clone(),
            headers,
            config.header_timeout,
            cancel,
            config.reject_redirects,
        )
        .await;
        let mut delay = Duration::from_millis(
            (1000_u64 << attempt.min(3)) + ((start / config.segment_bytes.max(1)) % 7) * 120,
        );
        let failure = match resp {
            Ok(resp) => {
                if resp.status().is_success() && is_html_content_type(&resp) {
                    Error::Status(502)
                } else {
                    match partial_range(&resp, offset, end, config.total, pinned_etag.as_deref()) {
                        Ok(()) => {
                            if pinned_etag.is_none()
                                && let Some(captured) = strong_etag(resp.headers())
                                && let Ok(mut slot) = shared_etag.lock()
                                && slot.is_none()
                            {
                                *slot = Some(captured);
                            }
                            let mut last = offset;
                            let copied = copy(
                                resp,
                                &mut bytes,
                                offset,
                                end + 1,
                                config.idle_timeout,
                                cancel,
                                |event| {
                                    if let CopyEvent::AfterWrite { received, .. } = event {
                                        received_counter.fetch_add(received - last, Ordering::Relaxed);
                                        last = received;
                                    }
                                    Ok::<_, Infallible>(())
                                },
                            )
                            .await;
                            match copied {
                                Ok(_) => return (bytes, Ok(())),
                                Err(CopyError::Transfer(Error::Size)) => {
                                    received_counter.fetch_sub(last - offset, Ordering::Relaxed);
                                    bytes.truncate((offset - start) as usize);
                                    Error::Size
                                }
                                Err(CopyError::Transfer(cause)) => cause,
                                Err(CopyError::Observer(never)) => match never {},
                            }
                        }
                        Err(cause) => {
                            if matches!(cause, Error::Status(429 | 503)) {
                                delay = retry_after_header(&resp).unwrap_or(delay);
                            }
                            cause
                        }
                    }
                }
            }
            Err(cause) => cause,
        };
        if !is_retryable_error(&failure)
            || attempt + 1 >= max_attempts
            || start + bytes.len() as u64 > end
        {
            return (bytes, Err(failure));
        }
        retrying_counter.fetch_add(1, Ordering::Relaxed);
        let cancelled = tokio::select! {
            biased;
            _ = cancel.cancelled() => true,
            _ = tokio::time::sleep(delay) => false,
        };
        retrying_counter.fetch_sub(1, Ordering::Relaxed);
        if cancelled {
            return (bytes, Err(Error::Cancelled));
        }
    }
    (bytes, Err(Error::Network))
}

/// Download `[config.start .. config.total)` using concurrent Range requests while
/// writing segments strictly in offset order so partial files remain resumable.
pub async fn copy_parallel_ranges<W: AsyncWrite + Unpin, E>(
    client: &reqwest::Client,
    url: url::Url,
    output: &mut W,
    config: ParallelRangeConfig,
    cancel: &CancellationToken,
    mut before_write: impl FnMut() -> Result<(), E>,
    mut on_progress: impl FnMut(ParallelProgress) -> Result<(), E>,
) -> Result<ParallelRangeOutcome, CopyError<E>> {
    if config.start >= config.total {
        return Ok(ParallelRangeOutcome::Complete {
            bytes: config.start,
            etag: config.etag,
        });
    }
    let received_counter = Arc::new(AtomicU64::new(config.start));
    let retrying_counter = Arc::new(AtomicUsize::new(0));
    let shared_etag = Arc::new(Mutex::new(config.etag.clone()));
    let segment_bytes = config.segment_bytes.max(1024 * 1024);
    let concurrency = config.concurrency.clamp(1, 8);
    let buf_pool: Arc<Mutex<Vec<Vec<u8>>>> = Arc::new(Mutex::new(Vec::with_capacity(concurrency + 2)));

    struct AbortOnDrop(VecDeque<tokio::task::JoinHandle<(Vec<u8>, Result<(), Error>)>>);
    impl Drop for AbortOnDrop {
        fn drop(&mut self) {
            for handle in self.0.drain(..) {
                handle.abort();
            }
        }
    }

    let mut tick = tokio::time::interval(Duration::from_millis(250));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    let mut in_flight = AbortOnDrop(VecDeque::with_capacity(concurrency));
    let mut next_start = config.start;
    let spawn_next = |in_flight: &mut AbortOnDrop, next_start: &mut u64| {
        while in_flight.0.len() < concurrency && *next_start < config.total {
            let seg_start = *next_start;
            let seg_end = (seg_start + segment_bytes).min(config.total) - 1;
            *next_start = seg_end + 1;
            let client = client.clone();
            let url = url.clone();
            let cfg = config.clone();
            let etag_ref = Arc::clone(&shared_etag);
            let cancel_token = cancel.clone();
            let recv_ref = Arc::clone(&received_counter);
            let retry_ref = Arc::clone(&retrying_counter);
            let buf = buf_pool
                .lock()
                .ok()
                .and_then(|mut pool| pool.pop())
                .unwrap_or_default();
            in_flight.0.push_back(tokio::spawn(async move {
                fetch_range_segment(
                    &client,
                    &url,
                    seg_start,
                    seg_end,
                    &cfg,
                    &etag_ref,
                    &cancel_token,
                    &recv_ref,
                    &retry_ref,
                    buf,
                )
                .await
            }));
        }
    };

    spawn_next(&mut in_flight, &mut next_start);

    let mut committed = config.start;
    loop {
        let Some(front) = in_flight.0.front_mut() else {
            break;
        };
        tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(CopyError::Transfer(Error::Cancelled)),
            joined = front => {
                let _ = in_flight.0.pop_front();
                let (mut bytes, result) = match joined {
                    Ok(pair) => pair,
                    Err(_) => return Err(CopyError::Transfer(Error::Cancelled)),
                };
                if matches!(result, Err(Error::Cancelled)) {
                    return Err(CopyError::Transfer(Error::Cancelled));
                }
                // Keep all concurrent range fetches running while this segment writes to disk.
                if result.is_ok() {
                    spawn_next(&mut in_flight, &mut next_start);
                }
                if !bytes.is_empty() {
                    before_write().map_err(CopyError::Observer)?;
                    output
                        .write_all(&bytes)
                        .await
                        .map_err(|error| CopyError::Transfer(Error::Io(error)))?;
                    committed += bytes.len() as u64;
                }
                if bytes.capacity() >= (segment_bytes as usize) / 2
                    && let Ok(mut pool) = buf_pool.lock()
                    && pool.len() < concurrency + 2
                {
                    bytes.clear();
                    pool.push(bytes);
                }
                if let Err(cause) = result {
                    drop(in_flight);
                    output
                        .flush()
                        .await
                        .map_err(|error| CopyError::Transfer(Error::Io(error)))?;
                    let retry_other_source =
                        !matches!(cause, Error::Range | Error::Status(200 | 416));
                    return Ok(ParallelRangeOutcome::Fallback {
                        committed,
                        retry_other_source,
                        cause,
                    });
                }
                on_progress(ParallelProgress {
                    received: received_counter.load(Ordering::Relaxed).max(committed),
                    committed,
                    retrying: retrying_counter.load(Ordering::Relaxed),
                })
                .map_err(CopyError::Observer)?;
            }
            _ = tick.tick() => {
                on_progress(ParallelProgress {
                    received: received_counter.load(Ordering::Relaxed).max(committed),
                    committed,
                    retrying: retrying_counter.load(Ordering::Relaxed),
                })
                .map_err(CopyError::Observer)?;
            }
        }
    }

    let final_etag = shared_etag.lock().ok().and_then(|g| g.clone());
    Ok(ParallelRangeOutcome::Complete {
        bytes: committed,
        etag: final_etag,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn public_mirrors_include_hf_mirror_and_modelscope() {
        let url = "https://huggingface.co/circlestone-labs/Anima/resolve/main/model.safetensors";
        let mirrors = public_mirrors(url);
        assert!(mirrors.iter().any(|u| u.starts_with("https://hf-mirror.com/")));
        assert!(mirrors.iter().any(|u| u == "https://modelscope.cn/models/circlestone-labs/Anima/resolve/master/model.safetensors"));
    }

    #[test]
    fn order_candidates_respects_source_modes() {
        let direct = "https://huggingface.co/org/repo/resolve/main/a.bin";
        let hf = "https://hf-mirror.com/org/repo/resolve/main/a.bin";
        let ms = "https://modelscope.cn/models/org/repo/resolve/master/a.bin";

        set_source_mode(DownloadSourceMode::Direct);
        let ordered = order_candidates(direct, vec![hf.into(), ms.into(), direct.into()]);
        assert_eq!(ordered, vec![direct.to_owned()]);

        set_source_mode(DownloadSourceMode::China);
        let ordered = order_candidates(direct, vec![direct.into(), hf.into(), ms.into()]);
        assert_eq!(ordered.last().map(String::as_str), Some(direct));
        assert!(is_china_mirror(&ordered[0]));

        set_source_mode(DownloadSourceMode::Auto);
    }

    #[test]
    fn recommended_concurrency_scales_above_32mb() {
        assert_eq!(recommended_concurrency(16 * 1024 * 1024), 1);
        assert_eq!(recommended_concurrency(64 * 1024 * 1024), 4);
        assert_eq!(recommended_concurrency(256 * 1024 * 1024), 6);
        assert_eq!(recommended_concurrency(1024 * 1024 * 1024), 8);
    }

    #[tokio::test]
    async fn probe_candidates_prefers_fast_source_over_stalled_source() {
        use axum::{
            Router,
            body::Body,
            http::{HeaderMap as AxumHeaders, StatusCode, header},
            response::Response as AxumResponse,
            routing::get,
        };
        use tokio::net::TcpListener;

        let total: u64 = 4096;
        let payload = Arc::new(vec![b'A'; total as usize]);
        let fast_data = payload.clone();
        let fast_app = Router::new().route(
            "/file.bin",
            get(move |headers: AxumHeaders| {
                let data = fast_data.clone();
                async move {
                    let range = headers
                        .get(header::RANGE)
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("");
                    if let Some((s, e)) = range
                        .strip_prefix("bytes=")
                        .and_then(|r| r.split_once('-'))
                        .and_then(|(s, e)| Some((s.parse::<usize>().ok()?, e.parse::<usize>().ok()?)))
                    {
                        let slice = data[s..=e].to_vec();
                        AxumResponse::builder()
                            .status(StatusCode::PARTIAL_CONTENT)
                            .header(header::CONTENT_RANGE, format!("bytes {s}-{e}/{}", data.len()))
                            .header(header::CONTENT_LENGTH, slice.len())
                            .header(header::ETAG, "\"v1-fast\"")
                            .body(Body::from(slice))
                            .unwrap()
                    } else {
                        AxumResponse::builder()
                            .status(StatusCode::OK)
                            .body(Body::from((*data).clone()))
                            .unwrap()
                    }
                }
            }),
        );
        let slow_app = Router::new().route(
            "/file.bin",
            get(|| async {
                tokio::time::sleep(Duration::from_secs(5)).await;
                StatusCode::OK
            }),
        );

        let fast_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let slow_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let fast_url = format!("http://{}/file.bin", fast_listener.local_addr().unwrap());
        let slow_url = format!("http://{}/file.bin", slow_listener.local_addr().unwrap());

        let fast_srv = tokio::spawn(async move { axum::serve(fast_listener, fast_app).await });
        let slow_srv = tokio::spawn(async move { axum::serve(slow_listener, slow_app).await });

        set_source_mode(DownloadSourceMode::Auto);
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let cancel = CancellationToken::new();
        let started = Instant::now();
        let outcome = probe_candidates(
            &client,
            &slow_url,
            vec![slow_url.clone(), fast_url.clone()],
            Some(total),
            true,
            &cancel,
        )
        .await
        .unwrap();
        let elapsed = started.elapsed();

        fast_srv.abort();
        slow_srv.abort();

        assert!(elapsed < Duration::from_secs(2), "probe took too long: {elapsed:?}");
        assert_eq!(outcome.fastest.as_deref(), Some(fast_url.as_str()));
        assert_eq!(outcome.ordered[0], fast_url);
        assert!(outcome.range_supported);
        assert_eq!(outcome.etag.as_deref(), Some("\"v1-fast\""));
    }

    #[tokio::test]
    async fn parallel_range_recovers_from_midstream_drop_and_enforces_etag() {
        use axum::{
            Router,
            body::Body,
            http::{HeaderMap as AxumHeaders, StatusCode, header},
            response::Response as AxumResponse,
            routing::get,
        };
        use tokio::net::TcpListener;

        let total: usize = 4 * 1024 * 1024;
        let payload: Arc<Vec<u8>> = Arc::new((0..total).map(|i| (i % 251) as u8).collect());
        let dropped_once = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let etag_flip = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let data_clone = payload.clone();
        let drop_clone = dropped_once.clone();
        let flip_clone = etag_flip.clone();

        let app = Router::new().route(
            "/big.bin",
            get(move |headers: AxumHeaders| {
                let data = data_clone.clone();
                let dropped = drop_clone.clone();
                let flip = flip_clone.clone();
                async move {
                    let (s, e) = headers
                        .get(header::RANGE)
                        .and_then(|v| v.to_str().ok())
                        .and_then(|r| r.strip_prefix("bytes="))
                        .and_then(|r| r.split_once('-'))
                        .and_then(|(s, e)| Some((s.parse::<usize>().ok()?, e.parse::<usize>().ok()?)))
                        .unwrap();
                    let etag = if flip.load(Ordering::Relaxed) {
                        "\"v2-mutated\""
                    } else {
                        "\"v1-pinned\""
                    };
                    // Simulate a mid-stream disconnect once on segment 1 to verify Range retry recovery.
                    if s == 1024 * 1024 && !dropped.swap(true, Ordering::SeqCst) {
                        let partial = data[s..s + 32 * 1024].to_vec();
                        let broken_stream = stream::iter(vec![
                            Ok::<_, io::Error>(axum::body::Bytes::from(partial)),
                            Err(io::Error::new(io::ErrorKind::ConnectionReset, "simulated drop")),
                        ]);
                        return AxumResponse::builder()
                            .status(StatusCode::PARTIAL_CONTENT)
                            .header(header::CONTENT_RANGE, format!("bytes {s}-{e}/{}", data.len()))
                            .header(header::CONTENT_LENGTH, e - s + 1)
                            .header(header::ETAG, etag)
                            .body(Body::from_stream(broken_stream))
                            .unwrap();
                    }
                    let slice = data[s..=e].to_vec();
                    AxumResponse::builder()
                        .status(StatusCode::PARTIAL_CONTENT)
                        .header(header::CONTENT_RANGE, format!("bytes {s}-{e}/{}", data.len()))
                        .header(header::CONTENT_LENGTH, slice.len())
                        .header(header::ETAG, etag)
                        .body(Body::from(slice))
                        .unwrap()
                }
            }),
        );

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = url::Url::parse(&format!("http://{}/big.bin", listener.local_addr().unwrap())).unwrap();
        let srv = tokio::spawn(async move { axum::serve(listener, app).await });

        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let cancel = CancellationToken::new();
        let mut out = Vec::new();
        let mut cfg = ParallelRangeConfig::for_transfer(0, total as u64, Some("\"v1-pinned\"".into()), true);
        cfg.concurrency = 4;
        cfg.segment_bytes = 1024 * 1024;
        let outcome = copy_parallel_ranges(
            &client,
            url.clone(),
            &mut out,
            cfg.clone(),
            &cancel,
            || Ok::<_, Infallible>(()),
            |_| Ok::<_, Infallible>(()),
        )
        .await;

        assert!(dropped_once.load(Ordering::SeqCst), "expected simulated drop to trigger");
        match outcome {
            Ok(ParallelRangeOutcome::Complete { bytes, etag }) => {
                assert_eq!(bytes, total as u64);
                assert_eq!(etag.as_deref(), Some("\"v1-pinned\""));
                assert_eq!(out, *payload);
            }
            _ => panic!("expected parallel download to recover and complete"),
        }

        // Now flip server ETag and confirm ETag mismatch triggers Fallback (never silent corruption).
        etag_flip.store(true, Ordering::SeqCst);
        let mut out2 = Vec::new();
        let outcome2 = copy_parallel_ranges(
            &client,
            url,
            &mut out2,
            cfg,
            &cancel,
            || Ok::<_, Infallible>(()),
            |_| Ok::<_, Infallible>(()),
        )
        .await;
        srv.abort();
        assert!(matches!(
            outcome2,
            Ok(ParallelRangeOutcome::Fallback { cause: Error::Range, .. })
        ));
    }
}
