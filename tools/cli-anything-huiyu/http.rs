use super::*;
use futures_util::{StreamExt, future::BoxFuture};
use http_body_util::{Empty, StreamBody};
use huiyu_cli::{
    body::{Response, boxed},
    transport::{Transport, checked, parse_json},
};
use reqwest::RequestBuilder;

// Setup, direct and relay requests share sockets, never credentials. No redirects
// or transparent retries: a submission whose response was lost may have succeeded.
static POOL: LazyLock<reqwest::Client> = LazyLock::new(|| {
    reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .user_agent(concat!("cli-anything-huiyu/", env!("CARGO_PKG_VERSION")))
        .timeout(Duration::from_secs(45))
        .build()
        .unwrap()
});

pub struct Http {
    pub mode: &'static str,
    pub endpoint: String,
}
impl Http {
    pub fn connect() -> Result<Self> {
        let port = env("HUIYU_CLI_PORT").unwrap_or("3211".into());
        let address = match env("HUIYU_CLI_URL") {
            Some(s) => s,
            None => {
                if port.parse::<u16>().unwrap_or(0) == 0 {
                    return Err(Failure::new("CLI_PORT_INVALID", "HUIYU_CLI_PORT 须为 1–65535"));
                }
                format!("http://127.0.0.1:{port}")
            }
        };
        let invalid = || Failure::new("CLI_URL_INVALID", "HUIYU_CLI_URL 只支持本机或 Tailscale HTTP、HTTPS 中转根地址，不含凭据。");
        let u = url::Url::parse(&address).map_err(|_| invalid())?;
        if !u.username().is_empty()
            || u.password().is_some()
            || u.path() != "/"
            || u.query().is_some()
            || u.fragment().is_some()
            || u.port() == Some(0)
        {
            return Err(invalid());
        }
        let mode = match (u.scheme(), u.host_str().unwrap_or_default()) {
            ("https", _) => "relay",
            ("http", "localhost" | "127.0.0.1" | "[::1]") => "local",
            ("http", s) if s.parse::<std::net::Ipv4Addr>().is_ok_and(|a| matches!(a.octets(), [100, 64..=127, _, _])) => "tailnet",
            _ => return Err(invalid()),
        };
        Ok(Self { mode, endpoint: u.origin().ascii_serialization() })
    }
    pub fn target(&self) -> Value {
        json!({"mode":self.mode,"endpoint":self.endpoint})
    }
    pub fn credentials(&self) -> (&'static str, Option<String>, bool) {
        let relay = self.mode == "relay";
        let name = if relay { "MUSE_TOKEN" } else { "HUIYU_CLI_TOKEN" };
        let token = env(name);
        let valid = token.as_ref().is_some_and(|s| {
            if relay {
                (32..=256).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_graphic())
            } else {
                s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
            }
        });
        (name, token, valid)
    }
    pub fn request(&self, m: Method, path: &str) -> Result<RequestBuilder> {
        if !path.starts_with('/') || path.starts_with("//") || path.contains(['\\', '\r', '\n']) {
            return Err("无效的接口地址".into());
        }
        let mut r = POOL.request(m, format!("{}{path}", self.endpoint));
        if self.mode != "setup" && path != "/" {
            let (name, token, valid) = self.credentials();
            if !valid {
                return Err(Failure::new("CLI_TOKEN_INVALID", format!("请核对 {name} 连接密钥。")));
            }
            r = r.header("x-token", token.unwrap());
        }
        Ok(r)
    }
    pub async fn json(&self, req: RequestBuilder) -> Result<Value> {
        parse_json(checked(send(req).await?).await?).await
    }
    pub async fn post(&self, path: &str, v: &Value) -> Result<Value> {
        self.json(self.request(Method::POST, path)?.json(v)).await
    }
}
pub async fn send(req: RequestBuilder) -> Result<Response> {
    let res = req.send().await.map_err(|e| {
        Failure::new(
            if e.is_timeout() {
                "ETIMEDOUT"
            } else if e.is_connect() {
                "ECONNREFUSED"
            } else {
                "ECONNRESET"
            },
            e.without_url().to_string(),
        )
    })?;
    let status = res.status();
    let headers = res.headers().clone();
    let stream = res
        .bytes_stream()
        .map(|chunk| chunk.map(http_body::Frame::data));
    let mut response = Response::new(boxed(Empty::<bytes::Bytes>::new()));
    *response.status_mut() = status;
    *response.headers_mut() = headers;
    *response.body_mut() = boxed(StreamBody::new(stream));
    Ok(response)
}
impl Transport for Http {
    fn send<'a>(&'a self, m: Method, path: &'a str, body: Option<Params>) -> BoxFuture<'a, Result<Response>> {
        Box::pin(async move {
            let mut r = self.request(m, path)?;
            if let Some(p) = body {
                r = r.json(&p)
            }
            if path.contains("/voice/") {
                r = r.timeout(Duration::from_secs(420))
            } else if path.contains("/interrogate") || self.mode == "setup" {
                r = r.timeout(Duration::from_secs(190))
            }
            send(r).await
        })
    }
}
