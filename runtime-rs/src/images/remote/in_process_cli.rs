//! Local Axum adapter for the shared CLI protocol.
use super::server::{self, MuseRoutes};
use crate::{AppState, error::ApiError};
use axum::{
    ServiceExt,
    body::Body,
    extract::{ConnectInfo, Request},
    http::{Method, header},
};
use futures_util::future::BoxFuture;
use huiyu_cli::body::Response;
use huiyu_cli::{
    Params,
    arguments::{self, Call, new_key},
    dispatch,
    receipt::{Failure, Result, chat_receipt},
    transport::{Client, Transport},
};
use serde_json::{Value, json};
use std::time::Duration;

use std::{convert::Infallible, future::poll_fn, net::SocketAddr};

// Axum's ServiceExt exposes the locked tower-service supertrait through this bound.
async fn call(
    mut service: impl ServiceExt<Request, Response = axum::response::Response, Error = Infallible>,
    request: Request,
) -> axum::response::Response {
    let Ok(()) = poll_fn(|cx| service.poll_ready(cx)).await;
    let Ok(response) = service.call(request).await;
    response
}

impl Transport for MuseRoutes {
    fn send<'a>(
        &'a self,
        method: Method,
        path: &'a str,
        body: Option<Params>,
    ) -> BoxFuture<'a, Result<Response>> {
        Box::pin(async move {
            let invalid_path =
                || Failure::new("CLI_PATH_INVALID", "接口地址须是当前出图机的相对路径。");
            if !path.starts_with('/') || path.starts_with("//") || path.contains(['\\', '\r', '\n'])
            {
                return Err(invalid_path());
            }
            let mut builder = Request::builder()
                .method(method)
                .uri(path)
                .header("x-token", self.token.clone());
            let body = match body {
                Some(params) => {
                    let bytes =
                        huiyu_core::canonical::stringify(&Value::Object(params)).into_bytes();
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
            let response = call(self.internal.clone(), request).await;
            Ok(huiyu_cli::body::from_response(response))
        })
    }
}
pub(crate) async fn invoke_tool(
    app: &AppState,
    tool: &str,
    input: &Value,
    agent: &str,
    scoped: bool,
) -> crate::error::Result<Value> {
    app.host.check_running()?;
    let images = app.images.as_ref().ok_or_else(super::super::closed)?;
    arguments::check_size(tool, input, agent, scoped)?;

    let target = || {
        let endpoint = if server::listening() {
            images
                .backend
                .native_settings()
                .ok()
                .map(|s| match s.remote_port {
                    80 => "http://127.0.0.1".into(),
                    port => format!("http://127.0.0.1:{port}"),
                })
        } else {
            None
        };
        json!({"mode":"local", "endpoint":endpoint.as_deref().unwrap_or("in-process")})
    };
    let work = async {
        if let Err(error) = arguments::check_scope(input, agent, scoped) {
            return Ok(error.receipt(input["action"].as_str().unwrap_or("invoke"), target()));
        }
        let call = match Call::normalize(tool, input) {
            Ok(call) => call,
            Err(error) => return Ok(error.receipt("invoke", target())),
        };
        let action = call.action;
        let result: Result<Value> = async {
            call.validate()?;
            if action == "key" {
                call.no_params()?;
                return Ok(json!({"requestKey":new_key(agent)}));
            }
            let routes = server::routes(app).map_err(|e| Failure::new(e.code, e.message))?;
            let client = Client(routes.as_ref());
            if action == "status" {
                call.no_params()?;
                let guide = client.get(super::guide::PATH).await?;
                if guide["protocol"] != "huiyu-muse" {
                    return Err(Failure::new(
                        "CLI_PROTOCOL_MISMATCH",
                        "接口响应与绘遇协议不符，请核对目标地址。",
                    ));
                }
                let mut status = target();
                status["reachable"] = true.into();
                status["connected"] = true.into();
                status["protocol"] = guide["protocol"].clone();
                if let Some(v) = guide.get("version") {
                    status["version"] = v.clone();
                }
                return Ok(status);
            }
            dispatch(&client, call, agent, &app.config.runtime_root).await
        }
        .await;
        Ok(match result {
            Ok(value) => chat_receipt(value),
            Err(error) => error.receipt(action, target()),
        })
    };
    let timeout = if input["action"] == "voice_say" {
        crate::voice::MUSE_TRANSPORT_TIMEOUT
    } else {
        Duration::from_secs(60)
    };
    tokio::select! {
        biased;
        _ = app.shutdown.cancelled() => Err(ApiError::new(503, "DRAWING_CLI_UNAVAILABLE", "绘图服务正在关闭")),
        result = tokio::time::timeout(timeout, work) => result.unwrap_or_else(|_| Ok(json!({
            "ok":false, "code":"DRAWING_CLI_TIMEOUT", "command":input["action"].as_str().unwrap_or("invoke"),
            "requestKey":input["batchKey"], "message":"等待绘图工具超时，请用原编号查回执后再决定是否重试。"
        }))),
    }
}
