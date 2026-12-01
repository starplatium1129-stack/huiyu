use crate::error::{ApiError, Result};
use base64::{Engine, engine::general_purpose::STANDARD};

pub(super) fn seal(value: &str) -> Result<String> {
    transform(value.as_bytes(), true).map(|bytes| STANDARD.encode(bytes))
}

pub(super) fn open(value: &str) -> Result<String> {
    let encrypted = STANDARD.decode(value).map_err(|_| failure())?;
    String::from_utf8(transform(&encrypted, false)?).map_err(|_| failure())
}

fn failure() -> ApiError {
    ApiError::new(503, "CHANNEL_CREDENTIAL", "Windows 无法读写本机机器人凭据")
}

#[cfg(windows)]
fn transform(bytes: &[u8], encrypt: bool) -> Result<Vec<u8>> {
    crate::security::dpapi_transform(bytes, encrypt).map_err(|()| failure())
}

#[cfg(not(windows))]
fn transform(_: &[u8], _: bool) -> Result<Vec<u8>> {
    Err(failure())
}
