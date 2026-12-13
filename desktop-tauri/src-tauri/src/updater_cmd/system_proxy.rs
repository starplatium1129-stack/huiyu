//! Dynamic Windows system proxy resolution for the desktop updater.
//!
//! Supports standard proxy env vars, Windows Registry `ProxyEnable`/`ProxyServer`
//! (both single-endpoint and per-scheme `http=...;https=...;socks=...` formats),
//! `ProxyOverride` (including `<local>`, wildcards, and CIDR), explicit PAC scripts
//! (`AutoConfigURL`) via WinHTTP, and SOCKS5h remote DNS resolution.

#[cfg(windows)]
use std::collections::HashMap;
use std::env;
use std::net::{IpAddr, Ipv4Addr};
#[cfg(windows)]
use std::sync::Mutex;
use std::sync::{OnceLock, RwLock};
use std::time::{Duration, Instant};

const CONFIG_CACHE_TTL: Duration = Duration::from_secs(1);
#[cfg(windows)]
const PAC_CACHE_TTL: Duration = Duration::from_secs(15);
#[cfg(windows)]
const PAC_CACHE_MAX_ENTRIES: usize = 64;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct SystemProxyConfig {
    env_http: Option<String>,
    env_https: Option<String>,
    env_all: Option<String>,
    env_no_proxy: Option<String>,
    win_enabled: bool,
    win_server: Option<String>,
    win_override: Option<String>,
    win_auto_config_url: Option<String>,
}

impl SystemProxyConfig {
    fn current() -> Self {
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

    fn read_live() -> Self {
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

    fn resolve_for_url(&self, target: &reqwest::Url) -> Option<reqwest::Url> {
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
}

pub(super) fn system_proxy() -> reqwest::Proxy {
    reqwest::Proxy::custom(|url: &reqwest::Url| SystemProxyConfig::current().resolve_for_url(url))
}

fn first_env(keys: &[&str]) -> Option<String> {
    keys.iter().find_map(|key| {
        env::var(key)
            .ok()
            .map(|value| value.trim().to_owned())
            .filter(|value| !value.is_empty())
    })
}

fn is_loopback_host(host: &str) -> bool {
    let bare = host.trim().trim_matches(['[', ']']);
    if bare.eq_ignore_ascii_case("localhost") || bare.ends_with(".localhost") {
        return true;
    }
    bare.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback())
}

fn matches_bypass(host: &str, raw_list: &str) -> bool {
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
        return host_ip.map_or(!lower_host.contains('.'), |ip| ip.is_loopback());
    }
    let mut item = entry.to_ascii_lowercase();
    if item.contains("://") {
        item = reqwest::Url::parse(&item)
            .ok()
            .and_then(|url| url.host_str().map(str::to_owned))
            .unwrap_or_default();
    }
    if item.is_empty() {
        return false;
    }
    let item = strip_optional_port(&item).trim_matches(['[', ']']);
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

fn parse_windows_proxy_server(raw: &str, target_scheme: &str) -> Option<reqwest::Url> {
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

#[cfg(any(windows, test))]
fn parse_winhttp_proxy_list(raw: &str, target_scheme: &str) -> Option<reqwest::Url> {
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

fn parse_proxy_entry(raw: &str, default_scheme: &str) -> Option<reqwest::Url> {
    let value = raw.trim();
    if value.is_empty() {
        return None;
    }
    let normalized = if value.contains("://") {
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
    let mut url = reqwest::Url::parse(&normalized).ok()?;
    if !matches!(
        url.scheme(),
        "http" | "https" | "socks4" | "socks4a" | "socks5" | "socks5h"
    ) || url.host_str().is_none()
    {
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
        WinHttpCloseHandle, WinHttpGetProxyForUrl, WinHttpOpen, WinHttpSetTimeouts,
        WINHTTP_ACCESS_TYPE_NAMED_PROXY, WINHTTP_ACCESS_TYPE_NO_PROXY,
        WINHTTP_AUTOPROXY_CONFIG_URL, WINHTTP_AUTOPROXY_OPTIONS, WINHTTP_PROXY_INFO,
    };
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER, KEY_READ,
        REG_DWORD, REG_EXPAND_SZ, REG_SZ,
    };

    const INTERNET_SETTINGS_KEY: &str =
        "Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";

    fn to_wide(value: &str) -> Vec<u16> {
        std::ffi::OsStr::new(value)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    unsafe fn from_pwstr(ptr: *const u16) -> Option<String> {
        if ptr.is_null() {
            return None;
        }
        let mut len = 0usize;
        while *ptr.add(len) != 0 {
            len += 1;
            if len > 8192 {
                break;
            }
        }
        let slice = std::slice::from_raw_parts(ptr, len);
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

    pub(super) fn resolve_pac_cached(pac_url: &str, target: &reqwest::Url) -> Option<String> {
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
        let resolved = query_winhttp_pac(pac_url, &origin_key);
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

    fn query_winhttp_pac(pac_url: &str, target_url: &str) -> Option<String> {
        let agent = to_wide("HuiyuUpdater/1.0");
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
            fAutoLogonIfChallenged: 1,
        };
        let mut info = WINHTTP_PROXY_INFO {
            dwAccessType: 0,
            lpszProxy: null_mut(),
            lpszProxyBypass: null_mut(),
        };
        let ok = unsafe {
            WinHttpGetProxyForUrl(session, target_wide.as_ptr(), &mut options, &mut info)
        };
        let result = if ok != 0 && info.dwAccessType == WINHTTP_ACCESS_TYPE_NAMED_PROXY {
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

    fn u(raw: &str) -> reqwest::Url {
        reqwest::Url::parse(raw).unwrap()
    }

    #[test]
    fn updater_proxy_parses_per_scheme_socks_and_pac() {
        let per_scheme = SystemProxyConfig {
            win_enabled: true,
            win_server: Some("http=127.0.0.1:10809;https=127.0.0.1:10810".into()),
            win_override: Some("localhost;127.*;<local>".into()),
            ..Default::default()
        };
        assert_eq!(
            per_scheme.resolve_for_url(&u("https://github.com/releases")).unwrap().as_str(),
            "http://127.0.0.1:10810/"
        );
        assert!(per_scheme.resolve_for_url(&u("http://127.0.0.1:3000")).is_none());
        assert!(per_scheme.resolve_for_url(&u("http://intranet/pkg")).is_none());

        assert_eq!(
            parse_winhttp_proxy_list("SOCKS 127.0.0.1:10808; DIRECT", "https").unwrap().as_str(),
            "socks5h://127.0.0.1:10808"
        );
    }
}
