use crate::error::{ApiError, Result};
use std::net::{IpAddr, Ipv4Addr};
use url::{Host, Url};

/// This transport is restricted to configured loopback HTTP services. Public
/// custom providers need their separate DNS/HTTPS/authorization contract.
pub fn local_url(raw: &str) -> Result<Url> {
    let mut url = Url::parse(raw).map_err(|_| ApiError::invalid("Invalid local upstream URL"))?;
    let allowed = match url.host() {
        Some(Host::Ipv4(ip)) => ip.is_loopback(),
        Some(Host::Ipv6(ip)) => ip.is_loopback(),
        Some(Host::Domain("localhost")) => true,
        _ => false,
    };
    if url.scheme() != "http"
        || !allowed
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.path() != "/"
    {
        return Err(ApiError::new(
            503,
            "LOCAL_UPSTREAM_REQUIRED",
            "上游服务必须为本机 HTTP 地址",
        ));
    }
    // Avoid DNS rebinding through an edited localhost resolver/hosts entry.
    if url.host_str() == Some("localhost") {
        url.set_ip_host(IpAddr::V4(Ipv4Addr::LOCALHOST))
            .map_err(|_| ApiError::invalid("Invalid local upstream URL"))?;
    }
    Ok(url)
}
