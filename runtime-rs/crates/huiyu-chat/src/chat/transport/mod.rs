mod errors;
mod network;

pub use errors::upstream_error;
#[allow(unused_imports)]
pub use network::public_ip;

use super::{Duration, Error, Result};
use crate::byte_buffer::Buffer;
use crate::http_body::{self, ReadError};
use axum::body::Bytes;
use errors::{forbidden, network_error, timeout};
use std::{
    error::Error as StdError,
    fmt,
    net::{IpAddr, SocketAddr},
    sync::Arc,
};
use url::Url;

#[derive(Debug)]
struct PrivateAddressError;

impl fmt::Display for PrivateAddressError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("private address rejected")
    }
}

impl StdError for PrivateAddressError {}

struct PublicIpResolver;

impl reqwest::dns::Resolve for PublicIpResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let host = name.as_str().to_owned();
        Box::pin(async move {
            let addresses: Vec<SocketAddr> = tokio::net::lookup_host((host.as_str(), 0))
                .await
                .map_err(|error| -> Box<dyn StdError + Send + Sync> { Box::new(error) })?
                .collect();
            if addresses.is_empty() || addresses.iter().any(|address| !public_ip(address.ip())) {
                return Err(Box::new(PrivateAddressError) as Box<dyn StdError + Send + Sync>);
            }
            let iter: reqwest::dns::Addrs = Box::new(addresses.into_iter());
            Ok(iter)
        })
    }
}

fn is_private_address_error(error: &reqwest::Error) -> bool {
    let mut source = error.source();
    while let Some(current) = source {
        if current.downcast_ref::<PrivateAddressError>().is_some() {
            return true;
        }
        source = current.source();
    }
    false
}

#[derive(Clone)]
pub struct Transport {
    trusted: crate::http_client::DynamicClient,
    public_only: reqwest::Client,
}

pub struct Request<'a> {
    pub body: Option<Bytes>,
    pub key: &'a str,
    pub session_id: Option<&'a str>,
    pub public_only: bool,
    pub idle: Duration,
    pub total: Duration,
    pub accept: &'a str,
}

fn configure(builder: reqwest::ClientBuilder) -> reqwest::ClientBuilder {
    builder
        .user_agent(concat!("Huiyu/", env!("CARGO_PKG_VERSION")))
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .connect_timeout(Duration::from_secs(15))
        .pool_max_idle_per_host(16)
}

impl Transport {
    pub fn new() -> Self {
        let trusted = crate::http_client::DynamicClient::try_new(|b| configure(b).build())
            .expect("Initialize chat HTTP client");
        let public_only = configure(crate::http_client::tune_proxy(reqwest::Client::builder()))
            .no_proxy()
            .dns_resolver(Arc::new(PublicIpResolver))
            .build()
            .expect("Initialize public-only chat HTTP client");
        Self {
            trusted,
            public_only,
        }
    }

    pub async fn send(&self, target: Url, options: Request<'_>) -> Result<reqwest::Response> {
        if !["http", "https"].contains(&target.scheme())
            || !target.username().is_empty()
            || target.password().is_some()
        {
            return Err(Error::invalid("Invalid upstream URL"));
        }
        let client = if options.public_only {
            if target.scheme() != "https" {
                return Err(forbidden());
            }
            let host = target
                .host_str()
                .ok_or_else(forbidden)?
                .trim_matches(['[', ']']);
            if let Ok(ip) = host.parse::<IpAddr>()
                && !public_ip(ip)
            {
                return Err(forbidden());
            }
            self.public_only.clone()
        } else {
            self.trusted.current()
        };
        let opencode = super::validation::vendor(&target) == "opencode";
        let mut request = if let Some(body) = options.body {
            client
                .post(target)
                .header("content-type", "application/json")
                .body(body)
        } else {
            client.get(target)
        };
        if !options.key.is_empty() {
            request = request.bearer_auth(options.key);
        }
        if opencode && let Some(session_id) = options.session_id {
            request = request.header("x-opencode-session", session_id);
        }
        tokio::time::timeout(
            options.idle,
            request
                .header("accept", options.accept)
                .timeout(options.total)
                .send(),
        )
        .await
        .map_err(|_| timeout())?
        .map_err(|error| {
            if options.public_only && is_private_address_error(&error) {
                forbidden()
            } else {
                network_error(error)
            }
        })
    }

    pub async fn send_form(
        &self,
        target: Url,
        form: &[(&str, &str)],
        idle: Duration,
    ) -> Result<reqwest::Response> {
        if target.scheme() != "https" || !target.username().is_empty() || target.password().is_some()
        {
            return Err(Error::invalid("Invalid OAuth URL"));
        }
        let body: String = url::form_urlencoded::Serializer::new(String::new())
            .extend_pairs(form.iter().copied())
            .finish();
        tokio::time::timeout(
            idle,
            self.trusted
                .current()
                .post(target)
                .header("accept", "application/json")
                .header("content-type", "application/x-www-form-urlencoded")
                .body(body)
                .timeout(idle)
                .send(),
        )
        .await
        .map_err(|_| timeout())?
        .map_err(network_error)
    }
}

pub async fn bounded(response: reqwest::Response, limit: usize) -> Result<Buffer> {
    if response.content_length().is_some_and(|n| n > limit as u64) {
        return Err(Error::stream(
            "RESPONSE_TOO_LARGE",
            "Upstream response exceeded the size limit",
        ));
    }
    http_body::collect(response, limit)
        .await
        .map_err(|error| match error {
            ReadError::Network(error) => network_error(error),
            ReadError::TooLarge => Error::stream(
                "RESPONSE_TOO_LARGE",
                "Upstream response exceeded the size limit",
            ),
        })
}

pub async fn success(
    response: reqwest::Response,
    limit: usize,
    message: &str,
) -> Result<reqwest::Response> {
    if response.status().is_success() {
        return Ok(response);
    }
    let status = response.status().as_u16();
    let vendor = super::validation::vendor(response.url());
    // Providers may echo authorization headers, keys, or credential-bearing URLs.
    // Only recognize known error types; never publish/log upstream error bodies.
    let bytes = bounded(response, limit).await?;
    let body = serde_json::from_slice::<serde_json::Value>(bytes.as_ref()).unwrap_or_default();
    Err(upstream_error(
        status,
        &vendor,
        body.get("error").unwrap_or(&body),
        message,
    ))
}
