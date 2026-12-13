pub mod compatible;
pub mod chatgpt;
pub mod local_persona;
pub mod ollama;
pub mod persona;
pub mod request_body;
pub mod responses;
pub mod settings;
pub mod stream;
pub mod transport;
pub mod validation;
pub mod channel;

use axum::{Json, http::StatusCode, response::{IntoResponse, Response}};
use serde::Serialize;
use serde_json::{Value, json};
use std::time::Duration;

pub const STRATA_MODEL: &str = "qwen4-35b-a3b-compact";
pub fn is_kana(ch: char) -> bool {
    matches!(ch, '\u{3041}'..='\u{3096}' | '\u{30A1}'..='\u{30F6}')
}

pub type Result<T> = std::result::Result<T, Error>;
#[derive(Debug)]
pub struct Error {
    pub status: StatusCode,
    pub code: String,
    pub message: String,
    pub upstream: Option<Box<UpstreamFailure>>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpstreamFailure {
    pub status: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    pub body: Value,
}

impl Error {
    pub fn new(status: u16, code: &str, message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::from_u16(status).unwrap_or(StatusCode::SERVICE_UNAVAILABLE),
            code: code.into(),
            message: message.into(),
            upstream: None,
        }
    }
    pub fn invalid(message: impl Into<String>) -> Self {
        Self::new(400, "INVALID_REQUEST", message)
    }
    pub fn stream(code: &str, message: &str) -> Self {
        Self::new(503, code, message)
    }
}
impl From<crate::error::ApiError> for Error {
    fn from(error: crate::error::ApiError) -> Self {
        Self::new(error.status.as_u16(), &error.code, error.message)
    }
}
impl IntoResponse for Error {
    fn into_response(self) -> Response {
        let mut value = json!({"ok":false,"error":null,"msg":null,"code":null,"detail":""});
        value["error"] = self.message.clone().into();
        value["msg"] = self.message.into();
        value["code"] = self.code.into();
        if let Some(upstream) = self.upstream {
            value["upstream"] = json!(upstream);
        }
        (
            self.status,
            [("cache-control", "no-store")],
            Json(value),
        )
            .into_response()
    }
}

pub struct Client {
    pub chatgpt: chatgpt::ChatGptService,
    pub transport: transport::Transport,
    pub ollama: ollama::Ollama,
}

impl Default for Client {
    fn default() -> Self {
        Self {
            chatgpt: chatgpt::ChatGptService::default(),
            transport: transport::Transport::new(),
            ollama: ollama::Ollama::new(),
        }
    }
}

impl From<Error> for crate::error::ApiError {
    fn from(error: Error) -> Self {
        Self::new(error.status.as_u16(), error.code, error.message)
    }
}
