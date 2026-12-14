//! Outbound-only Muse connector. The relay can invoke drawing, chat and voice operations on the
//! dedicated loopback listener. The connector supplies its local credentials only there.
mod client;

use client::Bridge;
use reqwest::{Client, Url};
use serde::Deserialize;
use serde_json::Value;
use std::{path::PathBuf, sync::Arc, time::Duration};
use tokio::task::JoinSet;
use tokio_util::sync::CancellationToken;

pub(super) use routes::{
    desktop_chat_route, interrogate_route, ops_direct_route, qq_route, video_direct_route,
    voice_route,
};

// The connector buffers up to 2 MiB per JSON reply. Only its loopback client sets this hint.
pub(super) const PREVIEW_RELAY_HEADER: &str = "x-muse-relay-preview";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Config {
    url: String,
    agent_token: String,
}

impl Config {
    fn address(&self) -> Option<Url> {
        let url = Url::parse(&self.url).ok()?;
        (url.scheme() == "https"
            && url.host_str().is_some()
            && url.path() == "/"
            && url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none()
            && (32..=256).contains(&self.agent_token.len()))
        .then_some(url)
    }
}

pub(crate) async fn configured_address(root: &std::path::Path) -> Option<Url> {
    let bytes = tokio::fs::read(root.join("muse-relay.json")).await.ok()?;
    serde_json::from_slice::<Config>(&bytes).ok()?.address()
}

#[derive(Deserialize)]
struct Command {
    ticket: String,
    method: String,
    path: String,
    body: Option<Value>,
    #[serde(default)]
    parallel: bool,
    #[serde(rename = "inboxWaitSeconds")]
    inbox_wait_seconds: Option<u8>,
}

impl Command {
    fn inbox(&self) -> bool {
        self.method == "GET"
            && matches!(
                self.path.as_str(),
                "/api/muse/desktop/inbox" | "/api/muse/qq/inbox"
            )
    }
}

pub(super) async fn run(
    root: PathBuf,
    port: u16,
    key: String,
    archive: Option<std::sync::Arc<crate::generation::remote_images::Store>>,
    shutdown: CancellationToken,
) {
    let settings = loop {
        match tokio::fs::read(root.join("muse-relay.json")).await {
            Ok(bytes) => break bytes,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                tokio::select! { _ = shutdown.cancelled() => return, _ = tokio::time::sleep(Duration::from_secs(15)) => {} }
            }
            Err(_) => {
                eprintln!("Muse 中转配置无法读取");
                return;
            }
        }
    };
    let Ok(config) = serde_json::from_slice::<Config>(&settings) else {
        eprintln!("Muse 中转配置格式无效");
        return;
    };
    let Some(base) = config.address() else {
        eprintln!("Muse 中转需要 HTTPS 根地址和有效的出图机密钥");
        return;
    };
    let make = || {
        Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(6))
    };
    let mut local_headers = reqwest::header::HeaderMap::new();
    local_headers.insert(
        PREVIEW_RELAY_HEADER,
        reqwest::header::HeaderValue::from_static("1"),
    );
    let (Ok(local), Ok(cloud), Ok(media)) = (
        crate::http_client::tune_http1(make())
            .no_proxy()
            .default_headers(local_headers)
            .pool_max_idle_per_host(16)
            .timeout(Duration::from_secs(25))
            .build(),
        crate::http_client::DynamicClient::try_new(|b| {
            b.redirect(reqwest::redirect::Policy::none())
                .connect_timeout(Duration::from_secs(6))
                .pool_max_idle_per_host(8)
                .timeout(Duration::from_secs(60))
                .build()
        }),
        crate::http_client::DynamicClient::try_new_http1(|b| {
            b.redirect(reqwest::redirect::Policy::none())
                .connect_timeout(Duration::from_secs(6))
                .http1_only()
                .pool_max_idle_per_host(8)
                .timeout(Duration::from_secs(30))
                .build()
        }),
    ) else {
        return;
    };
    let bridge = Arc::new(Bridge {
        local,
        cloud,
        media,
        base,
        agent_token: config.agent_token,
        port,
        key,
    });
    let poll = async {
        let mut retry = 1;
        let mut failed_since: Option<tokio::time::Instant> = None;
        let mut chat_tasks = JoinSet::new();
        let mut inbox_tasks = JoinSet::new();
        let mut voice_tasks = JoinSet::new();
        let mut interrogate_tasks = JoinSet::new();
        let mut async_tasks = JoinSet::new();
        let mut busy_receipts = JoinSet::new();
        loop {
            let result = tokio::select! { biased;
                _ = shutdown.cancelled() => break,
                result = bridge.once(
                    &mut chat_tasks,
                    &mut inbox_tasks,
                    &mut voice_tasks,
                    &mut interrogate_tasks,
                    &mut async_tasks,
                    &mut busy_receipts,
                ) => result,
            };
            match result {
                Ok(()) => {
                    if let Some(start) = failed_since.take() {
                        eprintln!(
                            "Muse 中转已恢复，距首次失败 {} 秒",
                            start.elapsed().as_secs()
                        );
                    }
                    retry = 1;
                    continue;
                }
                Err(reason) if failed_since.is_none() => {
                    failed_since = Some(tokio::time::Instant::now());
                    eprintln!("Muse 中转暂未连通：{reason}，正在自动重连");
                }
                Err(_) => {}
            }
            tokio::select! { _ = shutdown.cancelled() => break, _ = tokio::time::sleep(Duration::from_secs(retry)) => {} }
            retry = (retry * 2).min(15);
        }
    };
    let notify = async {
        let Some(archive) = archive else { return };
        let Ok(endpoint) = bridge.base.join("_agent/finished") else {
            return;
        };
        loop {
            archive.published.notified().await;
            // A missed hint is recovered by the relay's normal batch polling.
            let _ = bridge
                .cloud
                .current()
                .post(endpoint.clone())
                .bearer_auth(&bridge.agent_token)
                .timeout(Duration::from_secs(5))
                .send()
                .await;
        }
    };
    tokio::select! { _ = shutdown.cancelled() => {}, _ = async { tokio::join!(poll, notify); } => {} }
}

mod routes {
    use super::super::ops::{preview, studio};
    use axum::http::Uri;
    use reqwest::Method;

    fn valid_key(s: &str) -> bool {
        !s.is_empty()
            && s.len() <= 180
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
    }

    fn valid_escapes(raw: &str) -> bool {
        raw.match_indices('%').all(|(i, _)| {
            raw.as_bytes()
                .get(i + 1..i + 3)
                .is_some_and(|pair| pair.iter().all(u8::is_ascii_hexdigit))
        })
    }

    fn decoded_id(raw: &str) -> Option<std::borrow::Cow<'_, str>> {
        if raw.is_empty()
            || raw.len() > 1920
            || !raw
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"%-_.!~*'()".contains(&b))
            || !valid_escapes(raw)
        {
            return None;
        }
        let id = percent_encoding::percent_decode_str(raw)
            .decode_utf8()
            .ok()?;
        (!id.contains(['/', '\\'])
            && !id.contains("..")
            && id != "."
            && !id.chars().any(char::is_control))
        .then_some(id)
    }

    fn valid_gallery_id(s: &str) -> bool {
        s.len() <= 512 && decoded_id(s).is_some()
    }

    fn valid_part_query(query: Option<&str>, require_part: bool, allow_id_type: bool) -> bool {
        let Some(query) = query else {
            return !require_part;
        };
        if query.is_empty() {
            return false;
        }
        let mut seen_part = false;
        let mut seen_count = false;
        let mut seen_id_type = false;
        for pair in query.split('&') {
            let Some((k, v)) = pair.split_once('=') else {
                return false;
            };
            match k {
                "part" => {
                    if seen_part
                        || v.is_empty()
                        || !v.bytes().all(|b| b.is_ascii_digit())
                        || v.parse::<u32>().is_err()
                    {
                        return false;
                    }
                    seen_part = true;
                }
                "count" => {
                    if seen_count
                        || v.is_empty()
                        || !v.bytes().all(|b| b.is_ascii_digit())
                        || !v.parse::<u8>().is_ok_and(|n| (1..=16).contains(&n))
                    {
                        return false;
                    }
                    seen_count = true;
                }
                "idType" if allow_id_type => {
                    if seen_id_type || !matches!(v, "string" | "number") {
                        return false;
                    }
                    seen_id_type = true;
                }
                _ => return false,
            }
        }
        (!require_part || seen_part) && (!seen_count || seen_part)
    }

    fn valid_id_type_query(query: Option<&str>) -> bool {
        match query {
            None => true,
            Some("idType=string" | "idType=number") => true,
            _ => false,
        }
    }

    pub(super) fn qq_message(method: &Method, path: &str) -> bool {
        *method == Method::POST && matches!(path, "/api/muse/qq/reply" | "/api/muse/qq/send")
    }

    pub(in super::super) fn qq_route(method: &Method, path: &str) -> bool {
        qq_message(method, path)
            || (*method == Method::GET && matches!(path, "/api/muse/qq/inbox" | "/api/muse/qq/targets"))
            || (*method == Method::GET
                && path
                    .strip_prefix("/api/muse/qq/context/")
                    .is_some_and(|id| {
                        id.len() == 64
                            && id
                                .bytes()
                                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                    }))
            || (*method == Method::POST && path == "/api/muse/qq/search")
    }

    pub(in super::super) fn desktop_chat_route(method: &Method, path: &str) -> bool {
        (*method == Method::GET && path == "/api/muse/desktop/inbox")
            || (*method == Method::POST && path == "/api/muse/desktop/reply")
    }

    pub(in super::super) fn voice_route(method: &Method, path: &str) -> bool {
        (*method == Method::GET && path == "/api/muse/voice/status")
            || (*method == Method::POST
                && matches!(path, "/api/muse/voice/prepare" | "/api/muse/voice/synthesize"))
    }

    pub(in super::super) fn interrogate_route(method: &Method, path: &str, has_query: bool) -> bool {
        (*method == Method::GET && path == crate::interrogate::muse::STATUS_PATH && !has_query)
            || (*method == Method::POST && path == crate::interrogate::muse::INTERROGATE_PATH)
    }

    pub(in super::super) fn video_direct_route(method: &Method, path: &str, has_query: bool) -> bool {
        let parts: Vec<_> = path.split('/').collect();
        match parts.as_slice() {
            ["", "api", "muse", "video", "status"] => *method == Method::GET,
            ["", "api", "muse", "video", "prompt", "preview"] => *method == Method::POST && !has_query,
            ["", "api", "muse", "video", "inputs"] => *method == Method::POST,
            ["", "api", "muse", "video", "jobs"] => *method == Method::POST && !has_query,
            ["", "api", "muse", "video", "jobs", id] => {
                (*method == Method::GET || *method == Method::DELETE) && valid_key(id) && !has_query
            }
            ["", "api", "muse", "video", "jobs", id, "result"] => {
                (*method == Method::GET || *method == Method::HEAD) && valid_key(id)
            }
            ["", "api", "muse", "video", "requests", id] => {
                (*method == Method::GET || *method == Method::DELETE) && valid_key(id) && !has_query
            }
            ["", "api", "muse", "video", "batches"] => *method == Method::POST && !has_query,
            ["", "api", "muse", "video", "batches", id] => {
                (*method == Method::GET || *method == Method::DELETE) && valid_key(id) && !has_query
            }
            ["", "api", "muse", "video", "batches", id, "result"] => {
                (*method == Method::GET || *method == Method::HEAD) && valid_key(id)
            }
            ["", "api", "muse", "video", "batches", id, "concat" | "retry"] => {
                *method == Method::POST && valid_key(id) && !has_query
            }
            ["", "api", "muse", "video", "batch-requests", id] => {
                (*method == Method::GET || *method == Method::DELETE) && valid_key(id) && !has_query
            }
            _ => false,
        }
    }

    fn well_formed_query(query: &str) -> bool {
        !query.is_empty()
            && query.split('&').all(|pair| {
                let Some((key, value)) = pair.split_once('=') else {
                    return false;
                };
                !key.is_empty()
                    && key.bytes().all(|b| b.is_ascii_alphanumeric())
                    && valid_escapes(value)
                    && percent_encoding::percent_decode_str(value)
                        .decode_utf8()
                        .is_ok()
            })
    }

    fn studio_or_preview_route(method: &Method, parts: &[&str], uri: &Uri) -> bool {
        let get = *method == Method::GET;
        let plain = uri.query().is_none();
        let allowed = match parts {
            ["", "api", "muse", "gallery", id, "preview"] => {
                get && decoded_id(id)
                    .is_some_and(|id| id.len() <= 256 && preview::valid_query(uri, Some(&id)))
            }
            ["", "api", "muse", "preview", "batch", key] => {
                get && crate::generation::receipts::valid_request_key(key)
                    && preview::valid_query(uri, None)
            }
            ["", "api", "muse", "memories", "search"] => get && studio::valid_memory_query(uri),
            ["", "api", "muse", "studio", "storyboard"] => *method == Method::POST && plain,
            ["", "api", "muse", "studio", "projects"] => get && plain,
            ["", "api", "muse", "studio", "projects", id] => {
                get && plain && decoded_id(id).is_some_and(|id| studio::valid_project_id(&id))
            }
            ["", "api", "muse", "studio", "cards"] => get && studio::valid_card_query(uri),
            ["", "api", "muse", "studio", "cards", id] => {
                get && plain && huiyu_catalog::card::is_id(id)
            }
            _ => false,
        };
        allowed && uri.query().is_none_or(well_formed_query)
    }

    pub(in super::super) fn ops_direct_route(method: &Method, uri: &Uri) -> bool {
        let parts: Vec<_> = uri.path().split('/').collect();
        match parts.as_slice() {
            ["", "api", "muse", "health"] => *method == Method::GET && uri.query().is_none(),
            ["", "api", "muse", "gallery"] => *method == Method::GET,
            ["", "api", "muse", "gallery", id] => *method == Method::GET && valid_gallery_id(id),
            ["", "api", "muse", "gallery", id, "file"] => {
                (*method == Method::GET || *method == Method::HEAD) && valid_gallery_id(id)
            }
            _ => studio_or_preview_route(method, &parts, uri),
        }
    }

    pub(super) fn is_video_concat_route(route: &str) -> bool {
        let parts: Vec<_> = route.split('/').collect();
        matches!(
            parts.as_slice(),
            ["", "api", "muse", "video", "batches", id, "concat"] if valid_key(id)
        )
    }

    fn valid_image_result_id(id: &str) -> bool {
        id.len() == 32 && id.bytes().all(|byte| byte.is_ascii_hexdigit())
    }

    pub(super) fn is_media_part_route(route: &str) -> bool {
        let parts: Vec<_> = route.split('/').collect();
        match parts.as_slice() {
            ["", "api", "muse", "video", "jobs" | "batches", id, "result"] => valid_key(id),
            ["", "api", "muse", "gallery", id, "file"] => valid_gallery_id(id),
            [
                "",
                "api",
                "anima" | "moss" | "qwen" | "creative" | "keyframe" | "manga",
                "jobs",
                id,
                "result",
            ] => valid_image_result_id(id),
            _ => false,
        }
    }

    pub(super) fn requires_request_key(method: &Method, route: &str) -> bool {
        if *method != Method::POST {
            return false;
        }
        !matches!(
            route,
            super::super::upload_index::PATH
                | super::super::muse::PREVIEW_PATH
                | "/api/muse/studio/storyboard"
                | "/api/muse/video/prompt/preview"
                | "/api/muse/video/inputs"
        ) && !is_video_concat_route(route)
    }

    pub(super) fn is_async_media_command(method: &Method, route: &str) -> bool {
        is_media_part_route(route)
            || (*method == Method::POST
                && (matches!(
                    route,
                    super::super::muse::upscale::UPSCALE_PATH
                        | "/api/muse/batches"
                        | "/api/muse/video/inputs"
                        | "/api/muse/video/batches"
                ) || is_video_concat_route(route)))
    }

    pub(super) fn allowed(method: &Method, path: &str) -> bool {
        if path.len() > 4096 || path.contains(['#', '\\']) || path.bytes().any(|b| b.is_ascii_control())
        {
            return false;
        }
        if qq_route(method, path) || desktop_chat_route(method, path) || voice_route(method, path) {
            return true;
        }
        let (route, query) = match path.split_once('?') {
            Some((route, query)) => (route, Some(query)),
            None => (path, None),
        };
        if route == super::super::muse::PREVIEW_PATH {
            return *method == Method::POST && query.is_none();
        }
        let parts: Vec<_> = route.split('/').collect();
        match parts.as_slice() {
            ["", "api", "muse", "jobs"] => *method == Method::POST || *method == Method::GET,
            ["", "api", "muse", "batches"] => *method == Method::POST && query.is_none(),
            ["", "api", "muse", "upscale"] => *method == Method::POST && query.is_none(),
            ["", "api", "muse", "inputs", "lookup"] => *method == Method::POST && query.is_none(),
            ["", "api", "muse", "interrogate", "status"] => *method == Method::GET && query.is_none(),
            ["", "api", "muse", "interrogate"] => *method == Method::POST && query.is_none(),
            ["", "api", "muse", "guide" | "queue" | "catalog" | "options"] => *method == Method::GET,
            ["", "api", "muse", "health"] => *method == Method::GET && query.is_none(),
            ["", "api", "muse", "gallery"] => *method == Method::GET,
            ["", "api", "muse", "gallery", id] => {
                *method == Method::GET && valid_gallery_id(id) && valid_id_type_query(query)
            }
            ["", "api", "muse", "gallery", id, "file"] => {
                valid_gallery_id(id)
                    && ((*method == Method::GET && valid_part_query(query, true, true))
                        || (*method == Method::HEAD && valid_part_query(query, false, true)))
            }
            ["", "api", "muse", "video", "status"] => *method == Method::GET,
            ["", "api", "muse", "video", "prompt", "preview"] => {
                *method == Method::POST && query.is_none()
            }
            ["", "api", "muse", "video", "inputs"] => *method == Method::POST,
            ["", "api", "muse", "video", "jobs"] => *method == Method::POST && query.is_none(),
            ["", "api", "muse", "video", "jobs", id] => {
                (*method == Method::GET || *method == Method::DELETE)
                    && valid_key(id)
                    && query.is_none()
            }
            ["", "api", "muse", "video", "jobs", id, "result"] => {
                valid_key(id)
                    && ((*method == Method::GET && valid_part_query(query, true, false))
                        || (*method == Method::HEAD && valid_part_query(query, false, false)))
            }
            ["", "api", "muse", "video", "requests", id] => {
                (*method == Method::GET || *method == Method::DELETE)
                    && valid_key(id)
                    && query.is_none()
            }
            ["", "api", "muse", "video", "batches"] => *method == Method::POST && query.is_none(),
            ["", "api", "muse", "video", "batches", id] => {
                (*method == Method::GET || *method == Method::DELETE)
                    && valid_key(id)
                    && query.is_none()
            }
            ["", "api", "muse", "video", "batches", id, "result"] => {
                valid_key(id)
                    && ((*method == Method::GET && valid_part_query(query, true, false))
                        || (*method == Method::HEAD && valid_part_query(query, false, false)))
            }
            ["", "api", "muse", "video", "batches", id, "concat" | "retry"] => {
                *method == Method::POST && valid_key(id) && query.is_none()
            }
            ["", "api", "muse", "video", "batch-requests", id] => {
                (*method == Method::GET || *method == Method::DELETE)
                    && valid_key(id)
                    && query.is_none()
            }
            [
                "",
                "api",
                "anima" | "moss" | "qwen" | "creative" | "keyframe" | "manga",
                "status",
            ] => *method == Method::GET && query.is_none(),
            [
                "",
                "api",
                "muse",
                "catalog",
                "character" | "scene" | "blueprint" | "outfit",
                ids @ ..,
            ] => *method == Method::GET && !ids.is_empty() && ids.iter().all(|id| valid_key(id)),
            ["", "api", "muse", "batches", ids @ ..] => {
                (*method == Method::GET || *method == Method::DELETE)
                    && (1..=2).contains(&ids.len())
                    && ids.iter().all(|id| valid_key(id))
            }
            [
                "",
                "api",
                "anima" | "moss" | "qwen" | "creative" | "keyframe" | "manga",
                "jobs" | "requests",
                id,
            ] => (*method == Method::GET || *method == Method::DELETE) && valid_key(id),
            [
                "",
                "api",
                "anima" | "moss" | "qwen" | "creative" | "keyframe" | "manga",
                "jobs",
                id,
                "result",
            ] => {
                *method == Method::GET
                    && valid_image_result_id(id)
                    && valid_part_query(query, true, false)
            }
            _ => path.parse::<Uri>().is_ok_and(|uri| studio_or_preview_route(method, &parts, &uri)),
        }
    }
}
