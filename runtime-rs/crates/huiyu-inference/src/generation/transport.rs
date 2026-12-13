use super::*;
use crate::http_body::{self, ReadError};
use reqwest::Method;
use std::time::Duration;
use tokio_util::sync::CancellationToken;
impl Inner {
    pub(super) fn request(
        &self,
        method: Method,
        path: &str,
        body: Option<&Value>,
        timeout: Duration,
    ) -> Result<reqwest::RequestBuilder> {
        let base = crate::upstream::local_url(&self.config.comfy_host)?;
        let url = base
            .join(path)
            .map_err(|_| ApiError::new(502, "UPSTREAM_CONFIG_INVALID", "上游地址无效"))?;
        if !path.starts_with('/') || path.starts_with("//") || url.origin() != base.origin() {
            return Err(ApiError::new(
                502,
                "UPSTREAM_CONFIG_INVALID",
                "上游地址无效",
            ));
        }
        let mut request = self
            .transport
            .client
            .request(method, url)
            .header("Accept", "application/json")
            .timeout(timeout);
        if let Some(body) = body {
            request = request.json(body);
        }
        Ok(request)
    }
    async fn read_json(
        &self,
        request: reqwest::RequestBuilder,
        timeout: Duration,
        cancel: &CancellationToken,
    ) -> Result<(u16, Value)> {
        const MAX_JSON: usize = 2 * 1024 * 1024;
        let work = async {
            let response = request.send().await.map_err(network_error)?;
            let status = response.status().as_u16();
            if response
                .content_length()
                .is_some_and(|n| n > MAX_JSON as u64)
            {
                return Err(too_large());
            }
            let bytes =
                http_body::collect(response, MAX_JSON)
                    .await
                    .map_err(|error| match error {
                        ReadError::Network(error) => network_error(error),
                        ReadError::TooLarge => too_large(),
                    })?;
            Ok((status, bytes))
        };
        let (status, bytes) = tokio::select! {
            result = tokio::time::timeout(timeout, work) => result.map_err(|_| {
                ApiError::new(504, "COMFY_TIMEOUT", "上游请求超时")
            })?,
            _ = cancel.cancelled() => Err(ApiError::new(499, "ABORT_ERR", "上游请求已取消")),
        }?;
        let value = self
            .decoder
            .json(status, bytes, cancel, &self.cancel)
            .await?;
        Ok((status, value))
    }
    pub(super) async fn raw_json(
        &self,
        method: Method,
        path: &str,
        body: Option<&Value>,
        timeout: Duration,
        cancel: &CancellationToken,
    ) -> Result<(u16, Value)> {
        let request = self.request(method, path, body, timeout)?;
        self.read_json(request, timeout, cancel).await
    }
    pub(super) async fn json(
        &self,
        method: Method,
        path: &str,
        body: Option<&Value>,
        timeout: Duration,
        cancel: &CancellationToken,
    ) -> Result<Value> {
        let (status, value) = self.raw_json(method, path, body, timeout, cancel).await?;
        json_success(status, value)
    }
    pub(super) async fn json_payload<T: serde::Serialize + ?Sized>(
        &self,
        method: Method,
        path: &str,
        body: &T,
        timeout: Duration,
        cancel: &CancellationToken,
    ) -> Result<Value> {
        let request = self.request(method, path, None, timeout)?.json(body);
        let (status, value) = self.read_json(request, timeout, cancel).await?;
        json_success(status, value)
    }
}
fn json_success(status: u16, value: Value) -> Result<Value> {
    if !(200..300).contains(&status) {
        return Err(ApiError::new(
            502,
            "COMFY_UPSTREAM_ERROR",
            crate::upstream::diagnostic_message(&value, "上游请求失败"),
        ));
    }
    Ok(value)
}
pub(super) fn too_large() -> ApiError {
    ApiError::new(502, "COMFY_RESPONSE_TOO_LARGE", "上游响应过大")
}
pub(super) fn network_error(error: reqwest::Error) -> ApiError {
    let (status, code) = if error.is_timeout() {
        (504, "COMFY_TIMEOUT")
    } else {
        (502, "COMFY_UNAVAILABLE")
    };
    ApiError::new(status, code, "上游连接不可用或响应中断")
}
