use super::{
    Result,
    errors::{forbidden, unavailable},
};
use std::net::{IpAddr, Ipv6Addr, SocketAddr};
use url::Url;

pub(in crate::chat) fn public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => {
            let value = u32::from(ip);
            ![
                (0x00000000, 8),
                (0x0a000000, 8),
                (0x64400000, 10),
                (0x7f000000, 8),
                (0xa9fe0000, 16),
                (0xac100000, 12),
                (0xc0000000, 24),
                (0xc0000200, 24),
                (0xc0a80000, 16),
                (0xc6120000, 15),
                (0xc6336400, 24),
                (0xcb007100, 24),
                (0xe0000000, 4),
                (0xf0000000, 4),
            ]
            .iter()
            .any(|(base, prefix)| value >> (32 - prefix) == base >> (32 - prefix))
        }
        IpAddr::V6(ip) => {
            let value = u128::from(ip);
            let global = u128::from(Ipv6Addr::new(0x2000, 0, 0, 0, 0, 0, 0, 0));
            value >> 125 == global >> 125
                && ![
                    (0x2001, 0, 23),
                    (0x2001, 0xdb8, 32),
                    (0x2002, 0, 16),
                    (0x3fff, 0, 20),
                ]
                .iter()
                .any(|(a, b, prefix)| {
                    let base = u128::from(Ipv6Addr::new(*a, *b, 0, 0, 0, 0, 0, 0));
                    value >> (128 - prefix) == base >> (128 - prefix)
                })
        }
    }
}

pub(super) async fn public_address(target: &Url) -> Result<SocketAddr> {
    if target.scheme() != "https" {
        return Err(forbidden());
    }
    let host = target
        .host_str()
        .ok_or_else(forbidden)?
        .trim_matches(['[', ']']);
    let port = target.port_or_known_default().ok_or_else(forbidden)?;
    let addresses = if let Ok(ip) = host.parse::<IpAddr>() {
        vec![SocketAddr::new(ip, port)]
    } else {
        tokio::net::lookup_host((host, port))
            .await
            .map_err(|_| unavailable())?
            .collect::<Vec<_>>()
    };
    if addresses.is_empty() || addresses.iter().any(|address| !public_ip(address.ip())) {
        return Err(forbidden());
    }
    Ok(addresses[0])
}
