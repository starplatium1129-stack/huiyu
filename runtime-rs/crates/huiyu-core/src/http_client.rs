mod system_proxy;

use std::sync::{Arc, RwLock};
use std::time::Duration;
use url::Url;

pub use system_proxy::{SystemProxyConfig, system_proxy};

/// Tune a `reqwest::ClientBuilder` for external/proxied HTTP(S) traffic:
/// lowers first-byte latency (`TCP_NODELAY`, adaptive HTTP/2 flow-control window),
/// prevents silent NAT/proxy drops via TCP & HTTP/2 keepalive probes, and wires
/// dynamic system proxy resolution (supporting Windows single/per-scheme registry
/// entries, `<local>` bypasses, PAC scripts, and SOCKS5).
///
/// Callers that explicitly want direct-only connections may chain `.no_proxy()`
/// after `tune_proxy(...)`, which clears the attached proxy matcher.
pub fn tune_proxy(builder: reqwest::ClientBuilder) -> reqwest::ClientBuilder {
    builder
        .no_proxy()
        .proxy(system_proxy())
        .tcp_nodelay(true)
        .tcp_keepalive(Duration::from_secs(15))
        .http2_keep_alive_interval(Duration::from_secs(15))
        .http2_keep_alive_timeout(Duration::from_secs(10))
        .http2_keep_alive_while_idle(true)
        .http2_adaptive_window(true)
        .pool_idle_timeout(Duration::from_secs(60))
}

/// Tune a `reqwest::ClientBuilder` for loopback or HTTP/1.1 multi-lane traffic
/// where HTTP/2 keepalive is not used.
pub fn tune_http1(builder: reqwest::ClientBuilder) -> reqwest::ClientBuilder {
    builder
        .tcp_nodelay(true)
        .tcp_keepalive(Duration::from_secs(15))
        .pool_idle_timeout(Duration::from_secs(60))
}

/// Long-lived HTTP client wrapper that keeps its connection pool warm while the
/// system proxy configuration is unchanged, and transparently rebuilds a fresh
/// `reqwest::Client` (dropping stale pooled sockets) whenever the user toggles
/// or changes the Windows system proxy or proxy environment variables.
#[derive(Clone)]
pub struct DynamicClient {
    inner: Arc<DynamicClientInner>,
}

type BuildClientFn = Arc<dyn Fn() -> reqwest::Result<reqwest::Client> + Send + Sync>;

struct DynamicClientInner {
    build: BuildClientFn,
    state: RwLock<(SystemProxyConfig, reqwest::Client)>,
}

impl DynamicClient {
    pub fn try_new<F>(build: F) -> reqwest::Result<Self>
    where
        F: Fn(reqwest::ClientBuilder) -> reqwest::Result<reqwest::Client> + Send + Sync + 'static,
    {
        let factory: BuildClientFn = Arc::new(move || build(tune_proxy(reqwest::Client::builder())));
        let snapshot = SystemProxyConfig::current();
        let client = factory()?;
        Ok(Self {
            inner: Arc::new(DynamicClientInner {
                build: factory,
                state: RwLock::new((snapshot, client)),
            }),
        })
    }

    pub fn try_new_http1<F>(build: F) -> reqwest::Result<Self>
    where
        F: Fn(reqwest::ClientBuilder) -> reqwest::Result<reqwest::Client> + Send + Sync + 'static,
    {
        let factory: BuildClientFn = Arc::new(move || {
            build(
                tune_http1(reqwest::Client::builder())
                    .no_proxy()
                    .proxy(system_proxy()),
            )
        });
        let snapshot = SystemProxyConfig::current();
        let client = factory()?;
        Ok(Self {
            inner: Arc::new(DynamicClientInner {
                build: factory,
                state: RwLock::new((snapshot, client)),
            }),
        })
    }

    /// Return a `reqwest::Client` matching the current system proxy snapshot.
    /// Fast path takes a read lock and clones the pooled `Client`.
    pub fn current(&self) -> reqwest::Client {
        let snapshot = SystemProxyConfig::current();
        if let Ok(guard) = self.inner.state.read()
            && guard.0 == snapshot
        {
            return guard.1.clone();
        }
        if let Ok(mut guard) = self.inner.state.write() {
            if guard.0 == snapshot {
                return guard.1.clone();
            }
            if let Ok(rebuilt) = (self.inner.build)() {
                *guard = (snapshot, rebuilt.clone());
                return rebuilt;
            }
            return guard.1.clone();
        }
        reqwest::Client::new()
    }
}

/// Resolve an HTTP(S)-only proxy URL for external engines that cannot handle SOCKS
/// (e.g. `rustxng` on `reqwest 0.12`).
pub fn resolve_http_proxy_for_url(target: &Url) -> Option<String> {
    SystemProxyConfig::current().resolve_http_only_for_url(target)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dynamic_client_rebuilds_when_proxy_snapshot_changes() {
        let client = DynamicClient::try_new(|b| b.connect_timeout(Duration::from_secs(5)).build())
            .expect("build dynamic client");
        // Mutate the cached snapshot to simulate a system proxy toggle.
        {
            let mut guard = client.inner.state.write().unwrap();
            guard.0.win_enabled = !guard.0.win_enabled;
            guard.0.win_server = Some("127.0.0.1:65500".into());
        }
        let refreshed = client.current();
        let _ = refreshed;
        let guard = client.inner.state.read().unwrap();
        assert_eq!(guard.0, SystemProxyConfig::current());
    }
}
