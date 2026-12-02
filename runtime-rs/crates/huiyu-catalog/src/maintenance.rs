mod backup;
pub mod blueprints;
mod codec;
pub(crate) mod colors;
mod content_products;
mod context;
pub(crate) mod contracts;
pub mod fs;
pub(crate) mod generated;
mod identity;
pub mod journal;
mod prompt;
pub mod recovery;
mod recovery_claim;
mod save;
pub mod scenes;
mod showcase;
pub mod state;

pub mod transaction;
pub(crate) mod validation;

pub use content_products::save as save_showcase;
pub use context::Options;
pub use showcase::hero;

use axum::{
    Json, http::StatusCode,
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};

pub type Result<T> = std::result::Result<T, Error>;
#[derive(Debug)]
pub struct Error {
    pub status: StatusCode,
    pub code: String,
    pub message: String,
    pub extra: Box<Value>,
}
impl Error {
    pub fn new(status: u16, code: &str, message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::from_u16(status).unwrap_or(StatusCode::CONFLICT),
            code: code.into(),
            message: message.into(),
            extra: Box::new(json!({})),
        }
    }
    fn path(message: impl Into<String>) -> Self {
        Self::new(409, "MAINTENANCE_PATH", message)
    }
    fn journal(message: impl Into<String>) -> Self {
        Self::new(409, "MAINTENANCE_INVALID_JOURNAL", message)
    }
    pub fn conflict(message: impl Into<String>) -> Self {
        Self::new(409, "MAINTENANCE_CONFLICT", message)
    }
    pub fn invalid(message: impl Into<String>) -> Self {
        Self::new(400, "MAINTENANCE_ARGUMENT", message)
    }
}
impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}
impl std::error::Error for Error {}
impl From<std::io::Error> for Error {
    fn from(error: std::io::Error) -> Self {
        Self::path(error.to_string())
    }
}
impl IntoResponse for Error {
    fn into_response(self) -> Response {
        let mut value = json!({"ok":false,"error":self.message,"msg":self.message,"code":self.code,"recoveryRequired":false});
        if let Some(extra) = self.extra.as_object() {
            value.as_object_mut().unwrap().extend(extra.clone());
        }
        (self.status, [("cache-control", "no-store")], Json(value)).into_response()
    }
}

pub fn list_backups(options: &Options) -> Result<Value> {
    backup::list(&context::Context::new(options)?)
}

pub fn data_build_invalid(message: impl Into<String>) -> Error {
    Error::new(409, "DATA_BUILD_INVALID", message)
}
