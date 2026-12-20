//! Bounded single-stream resume for the desktop updater, not a general downloader.
use super::cache::{strong_etag, Cache, Record, MAX_BYTES};
use reqwest::{header, Client, ClientBuilder, Response, StatusCode, Url};
use std::{error::Error as _, io, time::Duration};

pub(super) fn configure_client(client: ClientBuilder) -> ClientBuilder {
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
    client
        .no_proxy()
        .proxy(super::system_proxy::system_proxy())
        .https_only(true)
        .connect_timeout(Duration::from_secs(15))
        .read_timeout(Duration::from_secs(45))
        // File offsets must describe the transferred representation exactly.
        .no_gzip()
        .no_brotli()
        .no_deflate()
        .no_zstd()
}

pub(super) fn client(update: &tauri_plugin_updater::Update) -> Result<Client, String> {
    let mut builder = configure_client(Client::builder())
        .redirect(super::mirrors::redirect_policy())
        .referer(false)
        .user_agent("tauri-plugin-updater/2.13.0");
    if update.no_proxy {
        builder = builder.no_proxy();
    } else if let Some(proxy) = &update.proxy {
        builder = builder
            .no_proxy()
            .proxy(reqwest::Proxy::all(proxy.as_str()).map_err(|e| e.to_string())?);
    }
    builder.build().map_err(|e| e.to_string())
}

fn text(response: &Response, name: header::HeaderName) -> Option<String> {
    response
        .headers()
        .get(name)?
        .to_str()
        .ok()
        .map(str::to_owned)
}

pub(super) fn resource(url: &Url) -> String {
    let mut identity = url.clone();
    identity.set_fragment(None);
    // GitHub asset UUID paths identify the artifact; only their authorization
    // query expires. For other servers query parameters may select another file,
    // so require the entire final URL to match. Never persist redirect credentials.
    if url.host_str() == Some("release-assets.githubusercontent.com")
        && url.path().starts_with("/github-production-release-asset/")
    {
        identity.set_query(None);
    }
    ring::digest::digest(&ring::digest::SHA256, identity.as_str().as_bytes())
        .as_ref()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn range(value: &str) -> Option<(u64, u64, u64)> {
    let (span, total) = value.strip_prefix("bytes ")?.split_once('/')?;
    let (start, end) = span.split_once('-')?;
    let (start, end, total) = (start.parse().ok()?, end.parse().ok()?, total.parse().ok()?);
    (start <= end && end < total && total <= MAX_BYTES).then_some((start, end, total))
}

enum Failure {
    Source(String),
    Stop(String),
}

// Local/cache/signature/policy errors must never dispatch another request.
impl From<String> for Failure {
    fn from(message: String) -> Self {
        Self::Stop(message)
    }
}

fn network(error: reqwest::Error) -> Failure {
    let mut cause = error.source();
    let mut interrupted = error.is_timeout() || error.is_body() || error.is_decode();
    while let Some(current) = cause {
        if current.is::<rustls::Error>() {
            return Failure::Stop("更新源 TLS 验证或传输失败，请检查证书与代理配置后重试。".into());
        }
        if let Some(io) = current.downcast_ref::<io::Error>() {
            interrupted |= matches!(
                io.kind(),
                io::ErrorKind::ConnectionRefused
                    | io::ErrorKind::ConnectionReset
                    | io::ErrorKind::ConnectionAborted
                    | io::ErrorKind::NotConnected
                    | io::ErrorKind::NetworkUnreachable
                    | io::ErrorKind::HostUnreachable
                    | io::ErrorKind::BrokenPipe
                    | io::ErrorKind::UnexpectedEof
                    | io::ErrorKind::TimedOut
            );
        }
        cause = current.source();
    }
    if interrupted {
        Failure::Source("更新源连接超时或中断".into())
    } else {
        // TLS/redirect/proxy policy errors are terminal; never log URLs/tokens.
        Failure::Stop("更新连接失败，请检查系统网络、证书与代理配置后重试。".into())
    }
}

/// Dropping this future stops the active response; there is no detached retry.
pub(super) async fn fetch(
    client: &Client,
    mut sources: Vec<super::mirrors::Source>,
    headers: &header::HeaderMap,
    cache: &mut Cache,
    mut on_source: impl FnMut(&str),
    mut progress: impl FnMut(u64, Option<u64>, u64),
) -> Result<(), String> {
    let len = cache.len()?;
    progress(len, cache.record.total, 0);
    if len > 0 && cache.record.total == Some(len) {
        return Ok(());
    } // Still verified by caller.
      // Resume a previous mirror's own validated prefix before trying other sources.
    if let Some(index) = sources
        .iter()
        .position(|s| cache.record.source.as_deref() == Some(&resource(&s.url)))
    {
        let previous = sources.remove(index);
        sources.insert(0, previous);
    }
    let (mut transferred, mut failures) = (0, Vec::new());
    let anonymous = header::HeaderMap::new();
    for source in sources {
        on_source(source.label);
        match fetch_one(
            client,
            &source,
            if source.primary { headers } else { &anonymous },
            cache,
            &mut transferred,
            &mut progress,
        )
        .await
        {
            Ok(()) => return Ok(()),
            Err(Failure::Stop(message)) => return Err(message),
            Err(Failure::Source(message)) => {
                failures.push(format!("{}：{}", source.label, message))
            }
        }
    }
    Err(format!(
        "下载未完成（{}），可重试或在浏览器打开发行页。",
        failures.join("；")
    ))
}

async fn fetch_one(
    client: &Client,
    source: &super::mirrors::Source,
    headers: &header::HeaderMap,
    cache: &mut Cache,
    transferred: &mut u64,
    progress: &mut impl FnMut(u64, Option<u64>, u64),
) -> Result<(), Failure> {
    let identity = cache.record.identity.clone();
    let source_id = resource(&source.url);
    // Never give another origin an old ETag or concatenate cross-source bytes.
    // Preserve the old prefix until a replacement responds successfully.
    let same_source = cache
        .record
        .source
        .as_deref()
        .map_or(source.primary, |s| s == source_id);
    let mut offset = if same_source { cache.len()? } else { 0 };
    // At most one clean retry for an unusable partial response, never a loop of
    // retries after network errors or a silent unbounded background download.
    for attempt in 0..2 {
        // RFC 9110 If-Range requires a strong validator. A missing or weak ETag
        // cannot be sent, and an empty If-Range is rejected by strict CDNs as
        // HTTP 400. Drop an unverifiable prefix and download the full object.
        if offset > 0 && !cache.record.etag.as_deref().is_some_and(strong_etag) {
            cache.reset(&identity)?;
            offset = 0;
            progress(0, None, *transferred);
        }
        let mut request_headers = headers.clone();
        request_headers.remove(header::RANGE);
        request_headers.remove(header::IF_RANGE);
        request_headers.insert(
            header::ACCEPT_ENCODING,
            header::HeaderValue::from_static("identity"),
        );
        request_headers.insert(
            header::ACCEPT,
            header::HeaderValue::from_static("application/octet-stream"),
        );
        let mut request = client.get(source.url.clone()).headers(request_headers);
        if offset > 0 {
            if let Some(etag) = cache
                .record
                .etag
                .as_deref()
                .filter(|value| strong_etag(value))
            {
                request = request
                    .header(header::RANGE, format!("bytes={offset}-"))
                    .header(header::IF_RANGE, etag);
            }
        }
        let mut response = request.send().await.map_err(network)?;
        let status = response.status();
        // A resumed request that a CDN rejects as malformed should not pin the
        // user to a bad prefix or skip remaining mirrors.
        if status == StatusCode::BAD_REQUEST && offset > 0 {
            cache.reset(&identity)?;
            offset = 0;
            progress(0, None, *transferred);
            if attempt == 0 {
                continue;
            }
            return Err(Failure::Source("更新服务器返回 HTTP 400".into()));
        }
        // Error pages frequently use gzip/HTML. Classify the status first: a
        // 503 is a source failure, not an invalid package representation.
        if !matches!(
            status,
            StatusCode::OK | StatusCode::PARTIAL_CONTENT | StatusCode::RANGE_NOT_SATISFIABLE
        ) {
            let message = format!("更新服务器返回 HTTP {}", status.as_u16());
            // Do not reroute around authentication, access denial, rate limits or legal restrictions.
            return Err(
                if matches!(status.as_u16(), 404 | 408 | 500 | 502 | 503 | 504) {
                    Failure::Source(message)
                } else {
                    Failure::Stop(message)
                },
            );
        }
        let etag = text(&response, header::ETAG).filter(|s| strong_etag(s));
        let final_resource = resource(response.url());
        let length = response.content_length();
        let encoding_ok = text(&response, header::CONTENT_ENCODING)
            .is_none_or(|encoding| encoding.eq_ignore_ascii_case("identity"));
        let resumed = text(&response, header::CONTENT_RANGE)
            .as_deref()
            .and_then(range)
            .filter(|(start, end, total)| {
                offset > 0
                    && *start == offset
                    && end + 1 == *total
                    && cache.record.total == Some(*total)
                    && length.is_none_or(|n| n == end - start + 1)
                    && etag == cache.record.etag
                    && final_resource == cache.record.resource
            });

        if (status == StatusCode::PARTIAL_CONTENT && resumed.is_none())
            || status == StatusCode::RANGE_NOT_SATISFIABLE
            || !encoding_ok
        {
            if offset > 0 {
                cache.reset(&identity)?;
                offset = 0;
                progress(0, None, *transferred);
            }
            if attempt == 0 {
                continue;
            }
            return Err(Failure::Stop(
                "更新服务器返回的范围或编码无效，请稍后重试".into(),
            ));
        }
        let total = if status == StatusCode::OK {
            // Ignored Range, changed ETag or unsupported resume: use this complete
            // response after truncation. Never append a 200 body to an old prefix.
            if length.is_some_and(|n| n == 0 || n > MAX_BYTES) {
                return Err(Failure::Stop("更新安装包大小超出允许范围".into()));
            }
            cache.reset(&identity)?;
            offset = 0;
            length
        } else {
            // Only an already-validated 206 can reach this branch.
            resumed.map(|(_, _, total)| total)
        };
        cache.record = Record {
            identity: identity.clone(),
            source: Some(source_id.clone()),
            etag,
            resource: final_resource,
            total,
        };
        cache.save()?;
        progress(offset, total, *transferred);
        while let Some(chunk) = response.chunk().await.map_err(network)? {
            let end = offset.saturating_add(chunk.len() as u64);
            if end > total.unwrap_or(MAX_BYTES) {
                cache.reset(&identity)?;
                return Err(Failure::Stop(
                    "更新安装包长度不符，缓存已失效，请重试".into(),
                ));
            }
            cache.append(&chunk)?;
            offset = end;
            *transferred += chunk.len() as u64;
            progress(offset, total, *transferred);
        }
        if offset == 0 || total.is_some_and(|n| n != offset) {
            return Err(Failure::Source("更新安装包未下载完整".into()));
        }
        return Ok(());
    }
    unreachable!()
}
