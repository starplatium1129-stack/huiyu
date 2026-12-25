use axum::http::HeaderMap;
use std::net::IpAddr;

pub fn host_allowed(host: &str) -> bool {
    if host == "::1" {
        return true;
    }
    // Zero-allocation fast path for standard loopback Host headers.
    let (name, port) = if let Some(rest) = host.strip_prefix("[::1]") {
        ("[::1]", rest)
    } else if let Some(rest) = host.strip_prefix("127.0.0.1") {
        ("127.0.0.1", rest)
    } else if let Some(rest) = host.strip_prefix("localhost") {
        ("localhost", rest)
    } else {
        ("", "")
    };
    if !name.is_empty() {
        if port.is_empty() {
            return true;
        }
        if let Some(digits) = port.strip_prefix(':')
            && !digits.is_empty()
            && digits.bytes().all(|b| b.is_ascii_digit())
            && digits.parse::<u16>().is_ok()
        {
            return true;
        }
    }
    url::Url::parse(&format!("http://{host}")).is_ok_and(|url| {
        url.username().is_empty()
            && url.password().is_none()
            && url.path() == "/"
            && url.query().is_none()
            && url.fragment().is_none()
            && matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"))
    })
}

pub fn is_direct_local(headers: &HeaderMap, peer: IpAddr) -> bool {
    is_direct_local_with(headers, peer, None, false)
}

pub fn is_direct_local_with(
    headers: &HeaderMap,
    peer: IpAddr,
    origin_override: Option<&str>,
    ignore_sec_fetch_site: bool,
) -> bool {
    let loopback = peer.is_loopback()
        || matches!(peer, IpAddr::V6(ip) if ip.to_ipv4_mapped().is_some_and(|v| v.is_loopback()));
    if !loopback
        || [
            "cf-connecting-ip",
            "x-forwarded-for",
            "forwarded",
            "x-forwarded-host",
            "x-forwarded-proto",
            "x-real-ip",
        ]
        .iter()
        .any(|key| headers.contains_key(*key))
    {
        return false;
    }
    if let Some(origin) = origin_override {
        return local_origin(origin);
    }
    match headers.get("origin") {
        Some(origin) => origin.to_str().is_ok_and(local_origin),
        None => {
            ignore_sec_fetch_site
                || headers
                    .get("sec-fetch-site")
                    .is_none_or(|site| site != "cross-site")
        }
    }
}

fn local_origin(origin: &str) -> bool {
    if matches!(
        origin,
        "tauri://localhost"
            | "http://tauri.localhost"
            | "https://tauri.localhost"
            | "https://huiyu.localhost"
    ) {
        return true;
    }
    url::Url::parse(origin).is_ok_and(|url| {
        matches!(url.scheme(), "http" | "https")
            && url.username().is_empty()
            && url.password().is_none()
            && url.path() == "/"
            && url.query().is_none()
            && url.fragment().is_none()
            && matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"))
    })
}
