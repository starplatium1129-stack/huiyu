//! JSON endpoints carrying receipts must not be cached, including on failure.
use crate::error::Result;
use axum::{
    Json,
    http::{HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
};

pub(crate) fn no_store<T: serde::Serialize>(result: Result<T>, status: StatusCode) -> Response {
    let mut response = match result {
        Ok(value) => (status, Json(value)).into_response(),
        Err(error) => error.into_response(),
    };
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}
