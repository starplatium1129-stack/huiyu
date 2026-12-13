//! Dynamic system proxy resolution for Windows (and env vars on all platforms).
//!
//! Solves four gaps in `reqwest`'s default `system-proxy`:
//! 1. Reads Windows Internet Settings dynamically instead of freezing a startup snapshot.
//! 2. Parses per-scheme `ProxyServer` entries (`http=...;https=...;socks=...`) and `<local>` overrides.
//! 3. Evaluates explicit PAC scripts (`AutoConfigURL`) via WinHTTP with bounded timeouts and caching.
//! 4. Normalizes `socks=` entries to `socks5h://` so DNS resolves remotely through the proxy.

#[cfg(windows)]
use std::collections::HashMap;
use std::env;
use std::net::{IpAddr, Ipv4Addr};
#[cfg(windows)]
use std::sync::Mutex;
use std::sync::{OnceLock, RwLock};
use std::time::{Duration, Instant};
use reqwest::Url;

const CONFIG_CACHE_TTL: Duration = Duration::from_secs(1);
#[cfg(windows)]
const PAC_CACHE_TTL: Duration = Duration::from_secs(15);
#[cfg(windows)]
const PAC_CACHE_MAX_ENTRIES: usize = 256;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SystemProxyConfig {
    pub env_http: Option<String>,
    pub env_https: Option<String>,
    pub env_all: Option<String>,
    pub env_no_proxy: Option<String>,
    pub win_enabled: bool,
    pub win_server: Option<String>,
    pub win_override: Option<String>,
    pub win_auto_config_url: Option<String>,
}

impl SystemProxyConfig {
    pub fn current() -> Self {
        static CACHE: OnceLock<RwLock<(Instant, SystemProxyConfig)>> = OnceLock::new();
        let now = Instant::now();
        if let Some(lock) = CACHE.get() {
            if let Ok(guard) = lock.read() {
                if now.duration_since(guard.0) < CONFIG_CACHE_TTL {
                    return guard.1.clone();
                }
            }
        }
        let fresh = Self::read_live();
        if let Some(lock) = CACHE.get() {
            if let Ok(mut guard) = lock.write() {
                *guard = (now, fresh.clone());
            }
        } else {
            let _ = CACHE.set(RwLock::new((now, fresh.clone())));
        }
        fresh
    }

    pub fn read_live() -> Self {
        let mut config = Self {
            env_http: first_env(&["HTTP_PROXY", "http_proxy"]),
            env_https: first_env(&["HTTPS_PROXY", "https_proxy"]),
            env_all: first_env(&["ALL_PROXY", "all_proxy"]),
            env_no_proxy: first_env(&["NO_PROXY", "no_proxy"]),
            ..Self::default()
        };
        #[cfg(windows)]
        windows_impl::populate_registry(&mut config);
        config
    }

    pub fn resolve_for_url(&self, target: &Url) -> Option<Url> {
        let scheme = target.scheme();
        if !matches!(scheme, "http" | "https") {
            return None;
        }
        let host = target.host_str().unwrap_or("");
        if is_loopback_host(host) {
            return None;
        }
        if let Some(bypass) = self.env_no_proxy.as_deref() {
            if matches_bypass(host, bypass) {
                return None;
            }
        }

        let env_raw = match scheme {
            "https" => self.env_https.as_deref().or(self.env_all.as_deref()),
            _ => self.env_http.as_deref().or(self.env_all.as_deref()),
        };
        if let Some(raw) = env_raw {
            return parse_proxy_entry(raw, "http");
        }

        if let Some(override_list) = self.win_override.as_deref() {
            if matches_bypass(host, override_list) {
                return None;
            }
        }

        if self.win_enabled {
            if let Some(server) = self.win_server.as_deref() {
                if let Some(url) = parse_windows_proxy_server(server, scheme) {
                    return Some(url);
                }
            }
        }

        #[cfg(windows)]
        if let Some(pac_url) = self.win_auto_config_url.as_deref() {
            if let Some(raw) = windows_impl::resolve_pac_cached(pac_url, target) {
                if let Some(url) = parse_winhttp_proxy_list(&raw, scheme) {
                    return Some(url);
                }
            }
        }

        None
    }

    /// Resolve an HTTP(S)-only proxy URL (excluding SOCKS) for clients such as
    /// `rustxng` (`reqwest 0.12` without the `socks` feature).
    pub fn resolve_http_only_for_url(&self, target: &Url) -> Option<String> {
        let url = self.resolve_for_url(target)?;
        if matches!(url.scheme(), "http" | "https") {
            Some(url.to_string())
        } else {
            None
        }
    }
}

pub fn system_proxy() -> reqwest::Proxy {
    reqwest::Proxy::custom(|url: &Url| SystemProxyConfig::current().resolve_for_url(url))
}

fn first_env(keys: &[&str]) -> Option<String> {
    keys.iter().find_map(|key| {
        env::var(key)
            .ok()
            .map(|value| value.trim().to_owned())
            .filter(|value| !value.is_empty())
    })
}

pub(crate) fn is_loopback_host(host: &str) -> bool {
    let bare = host.trim().trim_matches(['[', ']']);
    if bare.eq_ignore_ascii_case("localhost") || bare.to_ascii_lowercase().ends_with(".localhost") {
        return true;
    }
    match bare.parse::<IpAddr>() {
        Ok(IpAddr::V4(v4)) => v4.is_loopback(),
        Ok(IpAddr::V6(v6)) => {
            v6.is_loopback() || v6.to_ipv4_mapped().is_some_and(|v4| v4.is_loopback())
        }
        Err(_) => false,
    }
}

pub(crate) fn matches_bypass(host: &str, raw_list: &str) -> bool {
    let bare = host.trim().trim_matches(['[', ']']);
    if bare.is_empty() {
        return false;
    }
    let ip = bare.parse::<IpAddr>().ok();
    let lower_host = bare.to_ascii_lowercase();

    raw_list
        .split([';', ','])
        .map(str::trim)
        .filter(|entry| !entry.is_empty())
        .any(|entry| match_bypass_entry(&lower_host, ip, entry))
}

fn match_bypass_entry(lower_host: &str, host_ip: Option<IpAddr>, entry: &str) -> bool {
    if entry == "*" {
        return true;
    }
    if entry.eq_ignore_ascii_case("<local>") {
        // Windows `<local>` matches unqualified hostnames without dots (plus loopback).
        return host_ip.map_or(!lower_host.contains('.'), |ip| ip.is_loopback());
    }

    let mut item = entry.to_ascii_lowercase();
    if item.contains("://") {
        item = Url::parse(&item)
            .ok()
            .and_then(|url| url.host_str().map(str::to_owned))
            .unwrap_or_default();
    }
    if item.is_empty() {
        return false;
    }

    // Strip optional `:port` for non-IPv6 literals or `[ipv6]:port`.
    let item = strip_optional_port(&item);
    let item = item.trim_matches(['[', ']']);
    if item.is_empty() {
        return false;
    }

    if let Some((net_str, prefix_str)) = item.split_once('/') {
        if let (Ok(net_ip), Ok(prefix), Some(target_ip)) = (
            net_str.trim_matches(['[', ']']).parse::<IpAddr>(),
            prefix_str.parse::<u8>(),
            host_ip,
        ) {
            return ip_in_cidr(target_ip, net_ip, prefix);
        }
    }

    if let Some(target_ip) = host_ip {
        if let Ok(entry_ip) = item.parse::<IpAddr>() {
            return target_ip == entry_ip;
        }
        if let (IpAddr::V4(v4), Some((net, prefix))) = (target_ip, ipv4_wildcard_cidr(item)) {
            return ip_in_cidr(IpAddr::V4(v4), IpAddr::V4(net), prefix);
        }
        return false;
    }

    // Domain wildcard or suffix match (`*.example.com`, `.example.com`, `example.com`).
    let domain = item.trim_start_matches("*.").trim_start_matches('.');
    if domain.is_empty() {
        return false;
    }
    if domain.contains('*') {
        return wildcard_match(domain, lower_host);
    }
    lower_host == domain
        || lower_host
            .strip_suffix(domain)
            .is_some_and(|prefix| prefix.ends_with('.'))
}

fn strip_optional_port(value: &str) -> &str {
    if let Some(rest) = value.strip_prefix('[') {
        if let Some(end) = rest.find(']') {
            return &rest[..end];
        }
        return value;
    }
    // IPv6 address without brackets contains multiple colons.
    if value.bytes().filter(|&b| b == b':').count() > 1 {
        return value;
    }
    match value.rsplit_once(':') {
        Some((host, port)) if !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()) => host,
        _ => value,
    }
}

fn ipv4_wildcard_cidr(value: &str) -> Option<(Ipv4Addr, u8)> {
    let parts: Vec<&str> = value.split('.').collect();
    let wildcard = parts.iter().position(|part| *part == "*")?;
    if wildcard == 0 || wildcard > 3 || parts[wildcard..].iter().any(|part| *part != "*") {
        return None;
    }
    let mut octets = [0u8; 4];
    for (index, part) in parts[..wildcard].iter().enumerate() {
        octets[index] = part.parse().ok()?;
    }
    Some((Ipv4Addr::from(octets), (wildcard * 8) as u8))
}

fn ip_in_cidr(target: IpAddr, network: IpAddr, prefix: u8) -> bool {
    match (target, network) {
        (IpAddr::V4(t), IpAddr::V4(n)) if prefix <= 32 => {
            if prefix == 0 {
                return true;
            }
            let mask = u32::MAX << (32 - prefix);
            (u32::from(t) & mask) == (u32::from(n) & mask)
        }
        (IpAddr::V6(t), IpAddr::V6(n)) if prefix <= 128 => {
            if prefix == 0 {
                return true;
            }
            let mask = u128::MAX << (128 - prefix);
            (u128::from(t) & mask) == (u128::from(n) & mask)
        }
        _ => false,
    }
}

fn wildcard_match(pattern: &str, text: &str) -> bool {
    let parts: Vec<&str> = pattern.split('*').collect();
    let mut remainder = text;
    for (index, part) in parts.iter().enumerate() {
        if part.is_empty() {
            continue;
        }
        if index == 0 {
            let Some(rest) = remainder.strip_prefix(part) else {
                return false;
            };
            remainder = rest;
        } else if index == parts.len() - 1 {
            return remainder.ends_with(part);
        } else {
            let Some(pos) = remainder.find(part) else {
                return false;
            };
            remainder = &remainder[pos + part.len()..];
        }
    }
    true
}

/// Parse Windows Registry `ProxyServer`:
/// - Single endpoint: `127.0.0.1:7897` / `http://127.0.0.1:7897` / `socks5://127.0.0.1:10808`
/// - Per-scheme map: `http=127.0.0.1:10809;https=127.0.0.1:10809;socks=127.0.0.1:10808`
pub(crate) fn parse_windows_proxy_server(raw: &str, target_scheme: &str) -> Option<Url> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if !trimmed.contains('=') {
        return parse_proxy_entry(trimmed, "http");
    }

    let mut http_proxy = None;
    let mut https_proxy = None;
    let mut socks_proxy = None;

    for segment in trimmed.split([';', ' ', '\t']).map(str::trim) {
        let Some((key, value)) = segment.split_once('=') else {
            continue;
        };
        let key = key.trim().to_ascii_lowercase();
        let value = value.trim();
        if value.is_empty() {
            continue;
        }
        match key.as_str() {
            "http" => {
                if http_proxy.is_none() {
                    http_proxy = parse_proxy_entry(value, "http");
                }
            }
            "https" => {
                // In WinINET, `https=127.0.0.1:7890` means an HTTP CONNECT proxy for HTTPS traffic.
                if https_proxy.is_none() {
                    https_proxy = parse_proxy_entry(value, "http");
                }
            }
            "socks" | "socks5" | "socks5h" => {
                if socks_proxy.is_none() {
                    socks_proxy = parse_proxy_entry(value, "socks5h");
                }
            }
            "socks4" | "socks4a" => {
                if socks_proxy.is_none() {
                    socks_proxy = parse_proxy_entry(value, "socks4a");
                }
            }
            _ => {}
        }
    }

    match target_scheme {
        "https" => https_proxy.or(http_proxy).or(socks_proxy),
        _ => http_proxy.or(https_proxy).or(socks_proxy),
    }
}

/// Parse proxy list returned by `WinHttpGetProxyForUrl` (e.g. `127.0.0.1:7897`,
/// `PROXY 127.0.0.1:7897; DIRECT`, `SOCKS 127.0.0.1:10808`, `http=...;https=...`).
pub(crate) fn parse_winhttp_proxy_list(raw: &str, target_scheme: &str) -> Option<Url> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.contains('=') {
        return parse_windows_proxy_server(trimmed, target_scheme);
    }
    for token in trimmed.split(';').map(str::trim).filter(|s| !s.is_empty()) {
        if token.eq_ignore_ascii_case("DIRECT") {
            return None;
        }
        if let Some((directive, rest)) = token.split_once(char::is_whitespace) {
            let rest = rest.trim();
            let parsed = match directive.to_ascii_uppercase().as_str() {
                "PROXY" | "HTTP" => parse_proxy_entry(rest, "http"),
                "HTTPS" => parse_proxy_entry(rest, "https"),
                "SOCKS" | "SOCKS5" | "SOCKS5H" => parse_proxy_entry(rest, "socks5h"),
                "SOCKS4" | "SOCKS4A" => parse_proxy_entry(rest, "socks4a"),
                _ => parse_proxy_entry(token, "http"),
            };
            if parsed.is_some() {
                return parsed;
            }
        } else if let Some(parsed) = parse_proxy_entry(token, "http") {
            return Some(parsed);
        }
    }
    None
}

pub(crate) fn parse_proxy_entry(raw: &str, default_scheme: &str) -> Option<Url> {
    let value = raw.trim();
    if value.is_empty() {
        return None;
    }
    let normalized = if value.contains("://") {
        // Prefer `socks5h://` over `socks5://` so hostnames resolve through the proxy
        // rather than failing against locally poisoned DNS.
        if let Some(rest) = value
            .strip_prefix("socks5://")
            .or_else(|| value.strip_prefix("SOCKS5://"))
        {
            format!("socks5h://{rest}")
        } else {
            value.to_owned()
        }
    } else {
        format!("{default_scheme}://{value}")
    };
    let mut url = Url::parse(&normalized).ok()?;
    if !matches!(
        url.scheme(),
        "http" | "https" | "socks4" | "socks4a" | "socks5" | "socks5h"
    ) {
        return None;
    }
    if url.host_str().is_none() {
        return None;
    }
    if url.port().is_none() {
        let default_port = match url.scheme() {
            "https" => 443,
            "socks4" | "socks4a" | "socks5" | "socks5h" => 1080,
            _ => 8080,
        };
        url.set_port(Some(default_port)).ok()?;
    }
    Some(url)
}

#[cfg(windows)]
mod windows_impl {
    use super::*;
    use std::ffi::OsString;
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::Foundation::GlobalFree;
    use windows_sys::Win32::Networking::WinHttp::{
        WINHTTP_ACCESS_TYPE_NAMED_PROXY, WINHTTP_ACCESS_TYPE_NO_PROXY, WINHTTP_AUTOPROXY_CONFIG_URL,
        WINHTTP_AUTOPROXY_OPTIONS, WINHTTP_PROXY_INFO, WinHttpCloseHandle, WinHttpGetProxyForUrl,
        WinHttpOpen, WinHttpSetTimeouts,
    };
    use windows_sys::Win32::System::Registry::{
        HKEY, HKEY_CURRENT_USER, KEY_READ, REG_DWORD, REG_EXPAND_SZ, REG_SZ, RegCloseKey,
        RegOpenKeyExW, RegQueryValueExW,
    };

    const INTERNET_SETTINGS_KEY: &str =
        "Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";

    fn to_wide(value: &str) -> Vec<u16> {
        std::ffi::OsStr::new(value)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    #[allow(unused_unsafe)]
    unsafe fn from_pwstr(ptr: *const u16) -> Option<String> {
        if ptr.is_null() {
            return None;
        }
        let mut len = 0usize;
        while unsafe { *ptr.add(len) } != 0 {
            len += 1;
            if len > 8192 {
                break;
            }
        }
        let slice = unsafe { std::slice::from_raw_parts(ptr, len) };
        let value = OsString::from_wide(slice)
            .to_string_lossy()
            .trim()
            .to_owned();
        (!value.is_empty()).then_some(value)
    }

    fn query_dword(key: HKEY, name: &str) -> Option<u32> {
        let wide = to_wide(name);
        let mut kind = 0u32;
        let mut value = 0u32;
        let mut size = std::mem::size_of::<u32>() as u32;
        let status = unsafe {
            RegQueryValueExW(
                key,
                wide.as_ptr(),
                null(),
                &mut kind,
                (&mut value as *mut u32).cast::<u8>(),
                &mut size,
            )
        };
        (status == 0 && kind == REG_DWORD).then_some(value)
    }

    fn query_string(key: HKEY, name: &str) -> Option<String> {
        let wide = to_wide(name);
        let mut kind = 0u32;
        let mut size = 0u32;
        let probe =
            unsafe { RegQueryValueExW(key, wide.as_ptr(), null(), &mut kind, null_mut(), &mut size) };
        if probe != 0 || size == 0 || size > 32_768 || (kind != REG_SZ && kind != REG_EXPAND_SZ) {
            return None;
        }
        let mut bytes = vec![0u8; size as usize];
        let status = unsafe {
            RegQueryValueExW(
                key,
                wide.as_ptr(),
                null(),
                &mut kind,
                bytes.as_mut_ptr(),
                &mut size,
            )
        };
        if status != 0 || (kind != REG_SZ && kind != REG_EXPAND_SZ) {
            return None;
        }
        let words: Vec<u16> = bytes[..(size as usize).min(bytes.len())]
            .chunks_exact(2)
            .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
            .take_while(|&ch| ch != 0)
            .collect();
        let text = OsString::from_wide(&words)
            .to_string_lossy()
            .trim()
            .to_owned();
        (!text.is_empty()).then_some(text)
    }

    pub(super) fn populate_registry(config: &mut SystemProxyConfig) {
        let subkey = to_wide(INTERNET_SETTINGS_KEY);
        let mut key: HKEY = null_mut();
        let opened =
            unsafe { RegOpenKeyExW(HKEY_CURRENT_USER, subkey.as_ptr(), 0, KEY_READ, &mut key) };
        if opened != 0 || key.is_null() {
            return;
        }
        config.win_enabled = query_dword(key, "ProxyEnable").unwrap_or(0) != 0;
        config.win_server = query_string(key, "ProxyServer");
        config.win_override = query_string(key, "ProxyOverride");
        config.win_auto_config_url = query_string(key, "AutoConfigURL");
        unsafe {
            RegCloseKey(key);
        }
    }

    pub(super) fn resolve_pac_cached(pac_url: &str, target: &Url) -> Option<String> {
        static PAC_CACHE: OnceLock<Mutex<HashMap<(String, String), (Instant, Option<String>)>>> =
            OnceLock::new();
        let origin_key = format!(
            "{}://{}:{}",
            target.scheme(),
            target.host_str().unwrap_or(""),
            target.port_or_known_default().unwrap_or(0)
        );
        let cache_key = (pac_url.to_owned(), origin_key.clone());
        let cache = PAC_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
        let now = Instant::now();
        if let Ok(guard) = cache.lock() {
            if let Some((at, value)) = guard.get(&cache_key) {
                if now.duration_since(*at) < PAC_CACHE_TTL {
                    return value.clone();
                }
            }
        }
        let resolved = query_winhttp_pac(pac_url, &origin_key, target.host_str().unwrap_or(""));
        if let Ok(mut guard) = cache.lock() {
            if guard.len() >= PAC_CACHE_MAX_ENTRIES {
                guard.retain(|_, (at, _)| now.duration_since(*at) < PAC_CACHE_TTL);
                if guard.len() >= PAC_CACHE_MAX_ENTRIES {
                    guard.clear();
                }
            }
            guard.insert(cache_key, (now, resolved.clone()));
        }
        resolved
    }

    fn query_winhttp_pac(pac_url: &str, target_url: &str, target_host: &str) -> Option<String> {
        let agent = to_wide("Huiyu/1.0");
        let session = unsafe {
            WinHttpOpen(
                agent.as_ptr(),
                WINHTTP_ACCESS_TYPE_NO_PROXY,
                null(),
                null(),
                0,
            )
        };
        if session.is_null() {
            return None;
        }
        unsafe {
            let _ = WinHttpSetTimeouts(session, 2000, 2000, 2000, 2000);
        }
        let pac_wide = to_wide(pac_url);
        let target_wide = to_wide(target_url);
        let mut options = WINHTTP_AUTOPROXY_OPTIONS {
            dwFlags: WINHTTP_AUTOPROXY_CONFIG_URL,
            dwAutoDetectFlags: 0,
            lpszAutoConfigUrl: pac_wide.as_ptr(),
            lpvReserved: null_mut(),
            dwReserved: 0,
            fAutoLogonIfChallenged: 0,
        };
        let mut info = WINHTTP_PROXY_INFO {
            dwAccessType: 0,
            lpszProxy: null_mut(),
            lpszProxyBypass: null_mut(),
        };
        let ok = unsafe {
            WinHttpGetProxyForUrl(session, target_wide.as_ptr(), &mut options, &mut info)
        };
        let bypassed = ok != 0
            && !info.lpszProxyBypass.is_null()
            && unsafe { from_pwstr(info.lpszProxyBypass) }
                .is_some_and(|bypass| matches_bypass(target_host, &bypass));
        let result = if ok != 0 && !bypassed && info.dwAccessType == WINHTTP_ACCESS_TYPE_NAMED_PROXY
        {
            unsafe { from_pwstr(info.lpszProxy) }
        } else {
            None
        };
        unsafe {
            if !info.lpszProxy.is_null() {
                GlobalFree(info.lpszProxy.cast());
            }
            if !info.lpszProxyBypass.is_null() {
                GlobalFree(info.lpszProxyBypass.cast());
            }
            WinHttpCloseHandle(session);
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(raw: &str) -> Url {
        Url::parse(raw).unwrap()
    }

    #[test]
    fn resolves_windows_single_and_per_scheme_proxy_servers() {
        let single = SystemProxyConfig {
            win_enabled: true,
            win_server: Some("127.0.0.1:7897".into()),
            ..Default::default()
        };
        assert_eq!(
            single.resolve_for_url(&u("https://api.openai.com/v1/chat")).unwrap().as_str(),
            "http://127.0.0.1:7897/"
        );

        let per_scheme = SystemProxyConfig {
            win_enabled: true,
            win_server: Some("http=127.0.0.1:10809;https=127.0.0.1:10810;socks=127.0.0.1:10808".into()),
            ..Default::default()
        };
        assert_eq!(
            per_scheme.resolve_for_url(&u("http://example.com")).unwrap().as_str(),
            "http://127.0.0.1:10809/"
        );
        assert_eq!(
            per_scheme.resolve_for_url(&u("https://api.github.com")).unwrap().as_str(),
            "http://127.0.0.1:10810/"
        );

        let socks_only = SystemProxyConfig {
            win_enabled: true,
            win_server: Some("socks=127.0.0.1:10808".into()),
            ..Default::default()
        };
        assert_eq!(
            socks_only.resolve_for_url(&u("https://huggingface.co")).unwrap().as_str(),
            "socks5h://127.0.0.1:10808"
        );
        assert!(socks_only.resolve_http_only_for_url(&u("https://huggingface.co")).is_none());
    }

    #[test]
    fn bypasses_loopback_local_wildcards_and_cidr_overrides() {
        let cfg = SystemProxyConfig {
            win_enabled: true,
            win_server: Some("127.0.0.1:7897".into()),
            win_override: Some("localhost;127.*;10.*;192.168.*;*.internal.lan;<local>".into()),
            ..Default::default()
        };
        assert!(cfg.resolve_for_url(&u("http://127.0.0.1:11434/api/tags")).is_none());
        assert!(cfg.resolve_for_url(&u("http://localhost:11434")).is_none());
        assert!(cfg.resolve_for_url(&u("http://[::1]:8080")).is_none());
        assert!(cfg.resolve_for_url(&u("http://intranet/api")).is_none());
        assert!(cfg.resolve_for_url(&u("https://nas.internal.lan/file")).is_none());
        assert!(cfg.resolve_for_url(&u("http://192.168.1.25:7860")).is_none());
        assert_eq!(
            cfg.resolve_for_url(&u("https://api.openai.com")).unwrap().as_str(),
            "http://127.0.0.1:7897/"
        );

        // Loopback stays bypassed even when ProxyOverride is completely empty.
        let bare = SystemProxyConfig {
            win_enabled: true,
            win_server: Some("127.0.0.1:7897".into()),
            ..Default::default()
        };
        assert!(bare.resolve_for_url(&u("http://127.0.0.1:11434")).is_none());
        assert!(bare.resolve_for_url(&u("http://localhost:8000")).is_none());
    }

    #[test]
    fn parses_winhttp_pac_proxy_lists_and_env_precedence() {
        assert_eq!(
            parse_winhttp_proxy_list("PROXY 127.0.0.1:7897; DIRECT", "https").unwrap().as_str(),
            "http://127.0.0.1:7897/"
        );
        assert_eq!(
            parse_winhttp_proxy_list("SOCKS 127.0.0.1:10808; DIRECT", "https").unwrap().as_str(),
            "socks5h://127.0.0.1:10808"
        );
        assert!(parse_winhttp_proxy_list("DIRECT", "https").is_none());

        let env_overrides_win = SystemProxyConfig {
            env_https: Some("socks5://127.0.0.1:9050".into()),
            win_enabled: true,
            win_server: Some("127.0.0.1:7897".into()),
            ..Default::default()
        };
        assert_eq!(
            env_overrides_win.resolve_for_url(&u("https://example.com")).unwrap().as_str(),
            "socks5h://127.0.0.1:9050"
        );
    }

    #[test]
    fn disabled_windows_proxy_returns_direct() {
        let disabled = SystemProxyConfig {
            win_enabled: false,
            win_server: Some("127.0.0.1:7897".into()),
            ..Default::default()
        };
        assert!(disabled.resolve_for_url(&u("https://api.openai.com")).is_none());
    }

    #[test]
    fn property_loopback_variants_always_bypass_proxy() {
        let cfg = SystemProxyConfig {
            win_enabled: true,
            win_server: Some("127.0.0.1:7897".into()),
            ..Default::default()
        };
        let mut seed = 0x100B_AC40u32;
        let mut next = || {
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            seed
        };
        for raw in [
            "http://[::1]:8080/api",
            "http://[::ffff:127.0.0.1]:8188/prompt",
            "https://[::ffff:127.42.99.7]:443/",
            "http://LOCALHOST:3000/",
            "http://app.LOCALHOST:5173/",
            "http://Sub.LocalHost:9000/test",
        ] {
            assert!(
                cfg.resolve_for_url(&u(raw)).is_none(),
                "loopback URL must bypass external proxy: {raw}"
            );
        }
        for _ in 0..128 {
            let a = (next() & 0xff) as u8;
            let b = (next() & 0xff) as u8;
            let c = (next() & 0xff) as u8;
            let v4 = format!("http://127.{a}.{b}.{c}:8080/");
            let v6_mapped = format!("http://[::ffff:127.{a}.{b}.{c}]:8080/");
            assert!(cfg.resolve_for_url(&u(&v4)).is_none());
            assert!(cfg.resolve_for_url(&u(&v6_mapped)).is_none());
        }
        // Non-loopback IPv4-mapped IPv6 still routes through proxy.
        assert_eq!(
            cfg.resolve_for_url(&u("http://[::ffff:8.8.8.8]:80/"))
                .unwrap()
                .as_str(),
            "http://127.0.0.1:7897/"
        );
    }
}
