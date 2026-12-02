use axum::http::HeaderMap;
use std::net::IpAddr;

pub fn host_allowed(host: &str) -> bool {
    if host == "::1" {
        return true;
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
    match headers.get("origin") {
        Some(origin) => origin.to_str().is_ok_and(local_origin),
        None => headers
            .get("sec-fetch-site")
            .is_none_or(|site| site != "cross-site"),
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
