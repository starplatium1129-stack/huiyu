use super::{Failure, Params, Result, arguments::safe_integer, server::MuseRoutes};
use axum::{
    ServiceExt,
    body::{Body, to_bytes},
    extract::{ConnectInfo, Request},
    http::{Method, StatusCode, header},
    response::Response,
};
use serde_json::Value;
use std::{convert::Infallible, future::poll_fn, net::SocketAddr};

pub(super) struct Client<'a>(pub &'a MuseRoutes);

// Axum's ServiceExt exposes the locked tower-service supertrait through this bound.
async fn call(
    mut service: impl ServiceExt<Request, Response = Response, Error = Infallible>,
    request: Request,
) -> Response {
    let Ok(()) = poll_fn(|cx| service.poll_ready(cx)).await;
    let Ok(response) = service.call(request).await;
    response
}

impl Client<'_> {
    pub async fn exchange(
        &self,
        method: Method,
        path: &str,
        body: Option<Params>,
    ) -> Result<Response> {
        let invalid_path =
            || Failure::new("CLI_PATH_INVALID", "接口地址须是当前出图机的相对路径。");
        if !path.starts_with('/') || path.starts_with("//") || path.contains(['\\', '\r', '\n']) {
            return Err(invalid_path());
        }
        let mut builder = Request::builder()
            .method(method)
            .uri(path)
            .header("x-token", self.0.token.clone());
        let body = match body {
            Some(params) => {
                let bytes = huiyu_core::canonical::stringify(&Value::Object(params)).into_bytes();
                builder = builder
                    .header(header::CONTENT_TYPE, "application/json")
                    .header(header::CONTENT_LENGTH, bytes.len());
                Body::from(bytes)
            }
            None => Body::empty(),
        };
        let mut request = builder.body(body).map_err(|_| invalid_path())?;
        request
            .extensions_mut()
            .insert(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 0))));
        let response = call(self.0.internal.clone(), request).await;
        if response.status().is_success() {
            return Ok(response);
        }
        let (parts, body) = response.into_parts();
        let info: Value = to_bytes(body, 64 * 1024)
            .await
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        let status = parts.status;
        let code = info["code"]
            .as_str()
            .filter(|c| !c.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| format!("HTTP_{}", status.as_u16()));
        let message = info["error"]
            .as_str()
            .filter(|s| !s.is_empty())
            .or_else(|| info["message"].as_str())
            .unwrap_or_else(|| {
                if status == StatusCode::UNAUTHORIZED {
                    "请核对桌面端的连接密钥。"
                } else {
                    status.canonical_reason().unwrap_or("")
                }
            });
        let mut error = Failure::new(code, format!("HTTP {} · {message}", status.as_u16()));
        error.status = Some(status);
        let retry = parts
            .headers
            .get(header::RETRY_AFTER)
            .and_then(|h| h.to_str().ok())
            .and_then(retry_after)
            .or_else(|| safe_integer(&info["retryAfterSeconds"]).filter(|s| *s >= 0));
        if let Some(s) = retry {
            error.fields.insert("retryAfterSeconds".into(), s.into());
        }
        if let Some(id) = parts.headers.get("cf-ray").and_then(|h| h.to_str().ok()) {
            error.fields.insert("relayRequestId".into(), id.into());
        }
        Err(error)
    }

    pub async fn json(&self, method: Method, path: &str, body: Option<Params>) -> Result<Value> {
        parse_json(self.exchange(method, path, body).await?).await
    }
    pub async fn get(&self, path: &str) -> Result<Value> {
        self.json(Method::GET, path, None).await
    }
    pub async fn post(&self, path: &str, body: Params) -> Result<Value> {
        self.json(Method::POST, path, Some(body)).await
    }
}

pub(super) async fn parse_json(response: Response) -> Result<Value> {
    let invalid =
        || Failure::invalid_response("服务未返回完整的 JSON 回执，请核对地址并重查原请求。");
    let (parts, body) = response.into_parts();
    let bytes = to_bytes(body, 16 * 1024 * 1024)
        .await
        .map_err(|_| invalid())?;
    if parts
        .headers
        .get(header::CONTENT_LENGTH)
        .is_some_and(|h| h.to_str().ok().and_then(|s| s.parse::<usize>().ok()) != Some(bytes.len()))
    {
        return Err(invalid());
    }
    serde_json::from_slice(&bytes).map_err(|_| invalid())
}

fn retry_after(raw: &str) -> Option<i64> {
    if raw.len() <= 8 && raw.bytes().all(|b| b.is_ascii_digit()) {
        return raw.parse().ok();
    }
    let date = chrono::DateTime::parse_from_rfc2822(raw).ok()?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_millis();
    Some(
        (date.timestamp_millis() - i64::try_from(now).ok()?)
            .max(0)
            .saturating_add(999)
            / 1000,
    )
}
