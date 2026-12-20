//! HTTP body helpers that keep the CLI independent from Axum.
use bytes::Bytes;
use http_body::Body;
use http_body_util::{BodyExt, combinators::UnsyncBoxBody};
use std::{error::Error as StdError, pin::pin};

pub type BoxError = Box<dyn StdError + Send + Sync>;
pub type CliBody = UnsyncBoxBody<Bytes, BoxError>;
pub type Response = http::Response<CliBody>;

pub fn boxed<B>(body: B) -> CliBody
where
    B: Body<Data = Bytes> + Send + 'static,
    B::Error: Into<BoxError>,
{
    body.map_err(Into::into).boxed_unsync()
}

pub fn from_response<B>(response: http::Response<B>) -> Response
where
    B: Body<Data = Bytes> + Send + 'static,
    B::Error: Into<BoxError>,
{
    response.map(boxed)
}

pub async fn to_bytes(body: CliBody, limit: usize) -> Result<Bytes, BoxError> {
    let mut body = pin!(body);
    let mut out = Vec::new();
    while let Some(frame) = std::future::poll_fn(|cx| body.as_mut().poll_frame(cx)).await {
        let frame = frame?;
        let Ok(data) = frame.into_data() else {
            continue;
        };
        if out.len().saturating_add(data.len()) > limit {
            return Err("response body exceeded limit".into());
        }
        out.extend_from_slice(&data);
    }
    Ok(Bytes::from(out))
}
