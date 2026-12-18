//! Capabilities used across runtime domains, independent of HTTP and AppState.
use futures_util::future::BoxFuture;

/// Checks only the configured remote drawing provider. No image job submission
/// or worker ownership is available through this port.
pub trait RemoteDrawingHealth: Send + Sync {
    fn online(&self) -> BoxFuture<'_, crate::error::Result<bool>>;
}
