use super::*;
use reqwest::Method;

pub(super) async fn comfy_status(inner: &Inner, cancel: &CancellationToken) -> bool {
    inner
        .raw_json(
            Method::GET,
            "/system_stats",
            None,
            Duration::from_millis(2500),
            cancel,
        )
        .await
        .is_ok_and(|(status, _)| (200..300).contains(&status))
}
