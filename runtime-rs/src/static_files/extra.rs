use super::*;
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{LazyLock, Mutex},
    time::SystemTime,
};

struct CachedRedirects {
    path: PathBuf,
    len: u64,
    modified: Option<SystemTime>,
    targets: HashMap<String, String>,
}

static REDIRECTS: LazyLock<Mutex<Option<CachedRedirects>>> = LazyLock::new(|| Mutex::new(None));
pub(super) static SHOWCASE: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"(?i)^/(?:manifest\.json|00-cover\.jpg|README\.txt|home/(?:nene|natsume)\.jpg|(?:images|thumbs)/(?:sc\d{3,}|artist_[a-z0-9_-]+|pc_[a-z0-9_-]+|lora_[a-z0-9_-]+)\.(?:jpg|png|webp)|sheets/[a-z0-9_-]+/[a-z0-9_.-]+\.jpg)$").unwrap()
});

pub(super) fn location(state: &AppState, path: &str) -> Option<(PathBuf, String)> {
    let root = &state.config.app_root;
    if let Some(relative) = path.strip_prefix("/docs/") {
        return Some((
            root.join("docs"),
            if relative.is_empty() {
                "index.html".into()
            } else {
                relative.into()
            },
        ));
    }
    if let Some(relative) = path.strip_prefix("/tools/") {
        return (relative != "control-server.js")
            .then(|| (state.config.tools_root(), relative.into()));
    }
    if let Some(relative) = path.strip_prefix("/css/") {
        return Some((root.join("dist/css"), relative.into()));
    }
    if let Some(relative) = path.strip_prefix("/src/assets/css/") {
        return [
            "design-system.css", "light-theme.css",
            "design/tokens.css",
            "design/layout.css",
            "design/page-chrome.css",
            "design/components.css",
            "design/motion-and-utilities.css",
            "design/accessibility-and-responsive.css",
        ]
            .contains(&relative)
            .then(|| (root.join("dist/src/assets/css"), relative.into()));
    }
    if let Some(relative) = path.strip_prefix("/scene-showcase") {
        if relative.contains(['\\', '%', '?', '#'])
            || relative.contains("..")
            || !SHOWCASE.is_match(relative)
        {
            return None;
        }
        return state
            .maintenance
            .as_ref()
            .and_then(|service| service.showcase_root())
            .or_else(|| state.media_packs.as_ref().and_then(|packs| packs.showcase_dir()))
            .map(|base| (base, relative[1..].into()));
    }
    None
}
pub(super) async fn redirect(
    state: &AppState,
    path: &str,
    query: Option<&str>,
) -> Option<Response> {
    if path == "/docs" {
        let location = format!(
            "/docs/{}",
            query.map(|q| format!("?{q}")).unwrap_or_default()
        );
        return Some((StatusCode::MOVED_PERMANENTLY, [("location", location)]).into_response());
    }
    if !path.starts_with("/docs/") {
        return None;
    }
    let path_owned = path.to_owned();
    let redirect_file = state.config.app_root.join("docs/redirects.json");
    let target = tokio::task::spawn_blocking(move || -> Option<String> {
        let Ok(meta) = std::fs::metadata(&redirect_file) else {
            return crate::embedded_manifests::docs_redirect(path_owned.as_str()).map(str::to_owned);
        };
        let len = meta.len();
        let modified = meta.modified().ok();
        {
            let guard = REDIRECTS.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some(cached) = guard.as_ref()
                && cached.path == redirect_file
                && cached.len == len
                && cached.modified == modified
            {
                return cached.targets.get(path_owned.as_str()).cloned();
            }
        }
        let bytes = std::fs::read(&redirect_file).ok()?;
        let map: HashMap<String, String> = serde_json::from_slice(&bytes).ok()?;
        let found = map.get(path_owned.as_str()).cloned();
        *REDIRECTS.lock().unwrap_or_else(std::sync::PoisonError::into_inner) =
            Some(CachedRedirects {
                path: redirect_file,
                len,
                modified,
                targets: map,
            });
        found
    })
    .await
    .ok()??;
    if !target.starts_with("/docs/") || target.contains(['\\', '\r', '\n']) {
        return None;
    }
    let target = format!(
        "{target}{}",
        query.map(|q| format!("?{q}")).unwrap_or_default()
    );
    Some(
        (
            StatusCode::PERMANENT_REDIRECT,
            [
                ("location", target),
                ("cache-control", "private, no-cache".into()),
            ],
        )
            .into_response(),
    )
}
