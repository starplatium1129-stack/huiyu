use crate::{AppState, error::ApiError};
use axum::{
    body::{Body, Bytes},
    extract::{Request, State},
    http::{HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
};
use futures_util::StreamExt;
use lru::LruCache;
use std::{
    num::NonZeroUsize,
    path::{Path, PathBuf},
    sync::Mutex,
};
use tower_http::services::ServeFile;
mod extra;
pub(crate) mod preview;
mod showcase;

const IMMUTABLE_CACHE_ENTRIES: usize = 256;
const IMMUTABLE_CACHE_MAX_BYTES: usize = 16 * 1024 * 1024;
const IMMUTABLE_MAX_FILE_BYTES: u64 = 512 * 1024;
const MUTABLE_CACHE_ENTRIES: usize = 64;
const MUTABLE_CACHE_MAX_BYTES: usize = 4 * 1024 * 1024;
const MUTABLE_MAX_FILE_BYTES: u64 = 256 * 1024;

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum EncodingPref {
    Identity,
    BrOnly,
    GzipOnly,
    BrFirst,
    GzipFirst,
}

impl EncodingPref {
    fn from_header(header: Option<&str>) -> Self {
        let Some(value) = header else {
            return Self::Identity;
        };
        let br = crate::remote_content::encoding_quality(value, "br");
        let gz = crate::remote_content::encoding_quality(value, "gzip");
        match (br > 0.0, gz > 0.0) {
            (false, false) => Self::Identity,
            (true, false) => Self::BrOnly,
            (false, true) => Self::GzipOnly,
            (true, true) => {
                if gz > br {
                    Self::GzipFirst
                } else {
                    Self::BrFirst
                }
            }
        }
    }
}

#[derive(Clone, PartialEq, Eq, Hash)]
struct StaticCacheKey {
    base: PathBuf,
    relative: String,
    pref: EncodingPref,
}

#[derive(Clone)]
struct CachedStaticPayload {
    bytes: Bytes,
    etag: String,
    encoding: Option<&'static str>,
    content_type: &'static str,
    vary_encoding: bool,
    resolved_webp: bool,
    immutable: bool,
}

#[derive(Clone)]
struct CachedMutablePayload {
    source_file: PathBuf,
    source_stamp: (u64, u128),
    served_file: PathBuf,
    served_stamp: (u64, u128),
    payload: CachedStaticPayload,
}

struct ByteLru<V> {
    entries: LruCache<StaticCacheKey, V>,
    bytes: usize,
    max_bytes: usize,
}

impl<V> ByteLru<V> {
    fn new(capacity: usize, max_bytes: usize) -> Self {
        Self {
            entries: LruCache::new(NonZeroUsize::new(capacity).unwrap()),
            bytes: 0,
            max_bytes,
        }
    }

    fn put(&mut self, key: StaticCacheKey, value: V, size: usize, size_of: impl Fn(&V) -> usize) {
        if size > self.max_bytes {
            return;
        }
        if let Some(old) = self.entries.pop(&key) {
            self.bytes = self.bytes.saturating_sub(size_of(&old));
        }
        while self.bytes + size > self.max_bytes {
            let Some((_, old)) = self.entries.pop_lru() else {
                break;
            };
            self.bytes = self.bytes.saturating_sub(size_of(&old));
        }
        self.bytes += size;
        self.entries.put(key, value);
    }

    fn remove(&mut self, key: &StaticCacheKey, size_of: impl Fn(&V) -> usize) {
        if let Some(old) = self.entries.pop(key) {
            self.bytes = self.bytes.saturating_sub(size_of(&old));
        }
    }
}

struct StaticCacheInner {
    immutable: ByteLru<CachedStaticPayload>,
    mutable: ByteLru<CachedMutablePayload>,
}

pub(crate) struct StaticCache(Mutex<StaticCacheInner>);

impl Default for StaticCache {
    fn default() -> Self {
        Self(Mutex::new(StaticCacheInner {
            immutable: ByteLru::new(IMMUTABLE_CACHE_ENTRIES, IMMUTABLE_CACHE_MAX_BYTES),
            mutable: ByteLru::new(MUTABLE_CACHE_ENTRIES, MUTABLE_CACHE_MAX_BYTES),
        }))
    }
}

impl StaticCache {
    fn get_immutable(&self, key: &StaticCacheKey) -> Option<CachedStaticPayload> {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .immutable
            .entries
            .get(key)
            .cloned()
    }

    fn put_immutable(&self, key: StaticCacheKey, payload: CachedStaticPayload) {
        let size = payload.bytes.len();
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .immutable
            .put(key, payload, size, |v| v.bytes.len());
    }

    fn get_mutable(&self, key: &StaticCacheKey) -> Option<CachedMutablePayload> {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .mutable
            .entries
            .get(key)
            .cloned()
    }

    fn put_mutable(&self, key: StaticCacheKey, entry: CachedMutablePayload) {
        let size = entry.payload.bytes.len();
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .mutable
            .put(key, entry, size, |v| v.payload.bytes.len());
    }

    fn evict_mutable(&self, key: &StaticCacheKey) {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .mutable
            .remove(key, |v| v.payload.bytes.len());
    }
}

fn metadata_stamp(meta: &std::fs::Metadata) -> (u64, u128) {
    let modified = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    (meta.len(), modified)
}

fn known_content_type(
    relative: &str,
    media_type: Option<&'static str>,
    resolved_webp: bool,
) -> Option<&'static str> {
    if resolved_webp {
        return Some("image/webp");
    }
    if let Some(mt) = media_type {
        return Some(mt);
    }
    match relative.rsplit_once('.')?.1.to_ascii_lowercase().as_str() {
        "woff2" => Some("font/woff2"),
        "png" => Some("image/png"),
        "webp" => Some("image/webp"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "ico" => Some("image/x-icon"),
        "wasm" => Some("application/wasm"),
        _ => None,
    }
}

fn cached_payload_response(
    payload: &CachedStaticPayload,
    head: bool,
    condition: Option<&HeaderValue>,
) -> Response {
    let cache = if payload.immutable {
        "public, max-age=31536000, immutable"
    } else {
        "private, no-cache"
    };
    let apply_headers = |response: &mut Response| {
        let headers = response.headers_mut();
        headers.insert("cache-control", HeaderValue::from_static(cache));
        if payload.vary_encoding {
            headers.append("vary", HeaderValue::from_static("Accept-Encoding"));
        }
        if payload.resolved_webp {
            headers.append("vary", HeaderValue::from_static("Accept"));
        }
        if let Some(encoding) = payload.encoding {
            headers.insert("content-encoding", HeaderValue::from_static(encoding));
        }
        headers.insert("content-type", HeaderValue::from_static(payload.content_type));
        headers.insert("etag", payload.etag.parse().unwrap());
    };
    if matches_condition(condition, &payload.etag, true) {
        let mut response = StatusCode::NOT_MODIFIED.into_response();
        apply_headers(&mut response);
        return response;
    }
    let length = payload.bytes.len();
    let mut response = if head {
        let mut res = Body::empty().into_response();
        res.headers_mut().insert("content-length", length.into());
        res
    } else {
        payload.bytes.clone().into_response()
    };
    apply_headers(&mut response);
    response
}

use crate::remote_content::PUBLIC_DATA_FILES;
const PAGES: &[&str] = &[
    "/",
    "/index.html",
    "/guide",
    "/scene-explorer",
    "/popular-scenes",
    "/prompt-builder",
    "/qwen-studio",
    "/moss-studio",
    "/video-studio",
    "/studio-projects",
    "/chat",
    "/showcase",
    "/gallery",
    "/character",
    "/style",
    "/lora",
    "/scene-manager",
    "/color-script",
    "/scenario",
    "/companion",
    "/companion-chat",
    "/control",
];

pub(crate) fn page_path(path: &str) -> bool {
    path == "/" || PAGES.contains(&path.trim_end_matches('/'))
}

pub async fn serve(State(state): State<AppState>, mut request: Request) -> Response {
    let raw = request.uri().path();
    if raw == "/api"
        || raw.starts_with("/api/")
        || raw.starts_with("/sdapi/")
        || raw.starts_with("/comfy/")
    {
        return ApiError::new(404, "NOT_FOUND", "接口不存在").into_response();
    }
    if request.method() != Method::GET && request.method() != Method::HEAD {
        return StatusCode::METHOD_NOT_ALLOWED.into_response();
    }
    let Ok(path) = percent_encoding::percent_decode_str(raw).decode_utf8() else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    if path.contains(['\\', '\0', ':']) || path.split('/').any(|part| part.starts_with('.')) {
        return StatusCode::NOT_FOUND.into_response();
    }
    if path.starts_with("/scene-showcase") && raw.contains('%') {
        return StatusCode::NOT_FOUND.into_response();
    }
    let root = &state.config.app_root;
    let assets = state.config.assets_root();
    if let Some(name) = path.strip_prefix("/data/") {
        let config = state.config.clone();
        let projections = state.catalog_projections.clone();
        let selected = name.to_owned();
        let condition = request.headers().get("if-none-match").cloned();
        let head = request.method() == Method::HEAD;
        let accepts_gzip = request.headers().get("accept-encoding").and_then(|value| value.to_str().ok())
            .is_some_and(|value| crate::remote_content::encoding_quality(value, "gzip") > 0.0);
        match tokio::task::spawn_blocking(move || {
            // Presence checks stay with file/SQLite work, not on the request worker.
            if !config.runtime_root.join("content/catalog.sqlite").is_file()
                && !config
                    .runtime_root
                    .join("content/catalog.identity.json")
                    .is_file()
                && !huiyu_core::config::has_catalog_snapshot(&config.content_root().join("data/catalog"))
            {
                return Ok(None);
            }
            // Reuse encoded bytes while this projection's dependencies are unchanged.
            projections
                .read(crate::catalog::Options::from_config(&config), &selected, accepts_gzip)
                .map(|value| {
                    value.map(|projection| {
                        let bytes = projection.bytes;
                        let length = bytes.len();
                        let mut response = (
                            [
                                ("cache-control", "no-cache"),
                                ("content-type", "application/json"),
                            ],
                            bytes,
                        )
                            .into_response();
                        if projection.vary { response.headers_mut().append("vary", HeaderValue::from_static("Accept-Encoding")); }
                        if projection.gzip { response.headers_mut().insert("content-encoding", HeaderValue::from_static("gzip")); }
                        if head {
                            *response.body_mut() = Body::empty();
                            response
                                .headers_mut()
                                .insert("content-length", length.into());
                        }
                        conditional(response, &projection.tag, condition.as_ref())
                    })
                })
        })
        .await
        {
            Ok(Ok(Some(response))) => return response,
            Ok(Err(error)) => return error.into_response(),
            Err(_) => {
                return ApiError::new(503, "CATALOG_UNAVAILABLE", "内容读取失败").into_response();
            }
            _ => (),
        }
    }
    if let Some(response) = extra::redirect(&state, &path, request.uri().query()).await {
        return response;
    }
    let (base, relative, immutable) = if path == "/companion.html" {
        (root.join("dist"), "companion.html".to_owned(), false)
    } else if page_path(&path) {
        (root.join("dist"), "index.html".to_owned(), false)
    } else if let Some(name) = path.strip_prefix("/data/") {
        if !PUBLIC_DATA_FILES.contains(&name) {
            return StatusCode::NOT_FOUND.into_response();
        }
        let data_root = if name.starts_with("l10n/") {
            root.join("data")
        } else {
            state.config.content_root().join("data")
        };
        (data_root, name.to_owned(), false)
    } else if let Some(name) = path.strip_prefix("/assets/") {
        if name
            .split('/')
            .next()
            .is_some_and(|part| part.eq_ignore_ascii_case("live2d-candidates"))
        {
            return StatusCode::NOT_FOUND.into_response();
        }
        (assets.clone(), name.to_owned(), false)
    } else if let Some(name) = path.strip_prefix("/_app/") {
        (root.join("dist/_app"), name.to_owned(), true)
    } else if path == "/favicon.ico" || path == "/favicon.svg" {
        (root.join("dist"), path[1..].to_owned(), false)
    } else if let Some((base, relative)) = extra::location(&state, &path) {
        (base, relative, false)
    } else if ![
        "scene-showcase",
        "character-references",
        "data",
        "assets",
        "docs",
        "tools",
        "_app",
        "src",
        "css",
    ]
    .contains(&path.split('/').nth(1).unwrap_or(""))
        && Path::new(path.as_ref())
            .extension()
            .is_none_or(|extension| extension == "html")
    {
        (root.join("dist"), "index.html".into(), false)
    } else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let fallback = if path.starts_with("/assets/") {
        state.media_packs.as_ref().and_then(|packs| packs.portraits_assets_root())
    } else if path.starts_with("/css/") {
        Some(root.join("css"))
    } else if path.starts_with("/src/assets/css/") {
        Some(root.join("src/assets/css"))
    } else {
        None
    };
    let webp_fallback = path
        .starts_with("/assets/")
        .then(|| webp_fallback_relative(&relative))
        .flatten();
    let media_type = (path != "/scene-showcase/manifest.json"
        && !crate::remote_content::is_private_asset_path(raw)
        && !path.starts_with("/tools/"))
    .then(|| crate::remote_content::compressed_content_type(&relative))
    .flatten();
    let accept_encoding = media_type.and_then(|_| {
        request
            .headers()
            .get("accept-encoding")
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned)
    });
    let head = request.method() == Method::HEAD;
    let condition = request.headers().get("if-none-match").cloned();
    let cache_eligible = !path.starts_with("/scene-showcase/")
        && !request.headers().contains_key("range")
        && !(condition.is_none() && request.headers().contains_key("if-modified-since"));
    let cache_key = cache_eligible.then(|| StaticCacheKey {
        base: base.clone(),
        relative: relative.clone(),
        pref: EncodingPref::from_header(accept_encoding.as_deref()),
    });
    if immutable
        && let Some(key) = cache_key.as_ref()
        && let Some(payload) = state.static_cache.get_immutable(key)
    {
        return cached_payload_response(&payload, head, condition.as_ref());
    }
    if !immutable
        && let Some(key) = cache_key.as_ref()
        && let Some(entry) = state.static_cache.get_mutable(key)
    {
        let check = entry.clone();
        let still_fresh = tokio::task::spawn_blocking(move || {
            let Ok(source_meta) = std::fs::metadata(&check.source_file) else {
                return false;
            };
            if !source_meta.is_file() || metadata_stamp(&source_meta) != check.source_stamp {
                return false;
            }
            if check.served_file != check.source_file {
                let Ok(served_meta) = std::fs::metadata(&check.served_file) else {
                    return false;
                };
                if !served_meta.is_file() || metadata_stamp(&served_meta) != check.served_stamp {
                    return false;
                }
            }
            true
        })
        .await
        .unwrap_or(false);
        if still_fresh {
            return cached_payload_response(&entry.payload, head, condition.as_ref());
        }
        state.static_cache.evict_mutable(key);
    }
    let accepts_gzip_fallback = accept_encoding
        .as_deref()
        .is_some_and(|value| crate::remote_content::encoding_quality(value, "gzip") > 0.0);
    let resolve_relative = relative.clone();
    let static_cache = state.static_cache.clone();
    let fill_key = cache_key.clone();
    let resolved = tokio::task::spawn_blocking(move || {
        let located = Located::resolve_with_webp_sync(
            &base,
            &resolve_relative,
            webp_fallback.as_deref(),
        )
        .or_else(|| {
            fallback.and_then(|base| {
                Located::resolve_with_webp_sync(
                    &base,
                    &resolve_relative,
                    webp_fallback.as_deref(),
                )
            })
        })?;
        let compressed = match (accept_encoding.as_deref(), located.metadata.modified()) {
            (Some(encoding), Ok(modified)) => crate::remote_content::precompressed_sync(
                &located.root,
                &located.logical,
                modified,
                encoding,
            ),
            _ => None,
        };
        let mut cached_payload = None;
        if let Some(key) = fill_key
            && let Some(content_type) =
                known_content_type(&resolve_relative, media_type, located.resolved_webp)
        {
            let max_bytes = if immutable {
                IMMUTABLE_MAX_FILE_BYTES
            } else {
                MUTABLE_MAX_FILE_BYTES
            };
            let (served_path, encoding, served_stamp_opt) = match compressed.as_ref() {
                Some((file, enc)) => (
                    file,
                    Some(*enc),
                    std::fs::metadata(file).ok().map(|m| metadata_stamp(&m)),
                ),
                None => (
                    &located.file,
                    None,
                    Some(metadata_stamp(&located.metadata)),
                ),
            };
            if let Some(served_stamp) = served_stamp_opt
                && served_stamp.0 <= max_bytes
                && let Ok(raw_bytes) = std::fs::read(served_path)
            {
                let source_stamp = metadata_stamp(&located.metadata);
                let tag = format!("{:x}-{:x}", source_stamp.0, source_stamp.1);
                let variant = if located.resolved_webp {
                    "webp"
                } else {
                    encoding.unwrap_or("identity")
                };
                let payload = CachedStaticPayload {
                    bytes: Bytes::from(raw_bytes),
                    etag: validator(&tag, variant),
                    encoding,
                    content_type,
                    vary_encoding: media_type.is_some(),
                    resolved_webp: located.resolved_webp,
                    immutable,
                };
                if immutable {
                    static_cache.put_immutable(key, payload.clone());
                } else if !(media_type.is_some()
                    && encoding.is_none()
                    && key.pref != EncodingPref::Identity
                    && source_stamp.0 >= 1024)
                {
                    static_cache.put_mutable(
                        key,
                        CachedMutablePayload {
                            source_file: located.file.clone(),
                            source_stamp,
                            served_file: served_path.clone(),
                            served_stamp,
                            payload: payload.clone(),
                        },
                    );
                }
                cached_payload = Some(payload);
            }
        }
        Some((located, compressed, cached_payload))
    })
    .await
    .ok()
    .flatten();
    let Some((located, compressed, cached_payload)) = resolved else {
        if path == "/data/presets.json" {
            let (raw, etag) = crate::embedded_manifests::presets_json();
            let payload = CachedStaticPayload {
                bytes: Bytes::from_static(raw),
                etag: etag.to_owned(),
                encoding: None,
                content_type: "application/json; charset=utf-8",
                vary_encoding: false,
                resolved_webp: false,
                immutable: false,
            };
            return cached_payload_response(&payload, head, condition.as_ref());
        }
        let bundled_key = path
            .strip_prefix("/data/")
            .filter(|name| name.starts_with("l10n/") && name.ends_with(".json"))
            .map(|name| format!("data/{name}"))
            .or_else(|| {
                path.strip_prefix("/assets/")
                    .filter(|name| name.starts_with("particles/") && name.ends_with(".json"))
                    .map(|name| format!("assets/{name}"))
            });
        if let Some(asset_key) = bundled_key {
            let app_root = state.config.app_root.clone();
            let accepts_gzip = accepts_gzip_fallback;
            let static_cache = state.static_cache.clone();
            let fill_key = cache_key.clone();
            if let Ok(Some(payload)) = tokio::task::spawn_blocking(move || -> Option<CachedStaticPayload> {
                let (seed_file, seed_stamp) = crate::bundled_json::seed_file_stamp(&app_root)?;
                let asset = crate::bundled_json::read_asset(&app_root, &asset_key)?;
                let tag = &asset.sha256[..asset.sha256.len().min(32)];
                let (bytes, encoding, variant) = if accepts_gzip && asset.encoding == "gzip" {
                    (Bytes::from(asset.body), Some("gzip"), "gzip")
                } else {
                    (Bytes::from(asset.decode_raw().ok()?), None, "identity")
                };
                let payload = CachedStaticPayload {
                    bytes,
                    etag: validator(tag, variant),
                    encoding,
                    content_type: "application/json; charset=utf-8",
                    vary_encoding: true,
                    resolved_webp: false,
                    immutable: false,
                };
                if let Some(key) = fill_key
                    && payload.bytes.len() as u64 <= MUTABLE_MAX_FILE_BYTES
                {
                    static_cache.put_mutable(
                        key,
                        CachedMutablePayload {
                            source_file: seed_file.clone(),
                            source_stamp: seed_stamp,
                            served_file: seed_file,
                            served_stamp: seed_stamp,
                            payload: payload.clone(),
                        },
                    );
                }
                Some(payload)
            })
            .await
            {
                return cached_payload_response(&payload, head, condition.as_ref());
            }
        }
        return StatusCode::NOT_FOUND.into_response();
    };
    if let Some(payload) = cached_payload {
        return cached_payload_response(&payload, head, condition.as_ref());
    }
    if path == "/scene-showcase/manifest.json" {
        let mut refresh = false;
        let mut view = showcase::View::Full;
        let mut ids = Vec::new();
        for (key, value) in url::form_urlencoded::parse(request.uri().query().unwrap_or_default().as_bytes()) {
            refresh |= key == "refresh" && value == "1";
            if key == "view" {
                view = match value.as_ref() {
                    "cards" => showcase::View::Cards, "index" => showcase::View::Index,
                    "stories" => showcase::View::Stories, "details" => showcase::View::Details(Vec::new()),
                    _ => showcase::View::Full,
                };
            } else if key == "id" && ids.len() < 8 && !value.is_empty() && value.len() <= 320
                && value.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
            {
                ids.push(value.into_owned());
            }
        }
        if let showcase::View::Details(selected) = &mut view { *selected = ids; }
        let gzip = !matches!(view, showcase::View::Full) && request.headers().get("accept-encoding")
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| crate::remote_content::encoding_quality(value, "gzip") > 0.0);
        return showcase::serve(
            located.root,
            request.method() == Method::HEAD,
            request.headers().get("if-none-match").cloned(),
            refresh,
            view,
            gzip,
        )
        .await;
    }
    if path.starts_with("/scene-showcase/images/")
        && let Some(width) = url::form_urlencoded::parse(request.uri().query().unwrap_or_default().as_bytes())
            .find_map(|(key, value)| (key == "preview").then(|| value.parse::<u32>().ok()).flatten())
            .filter(|width| [256, 560, 1120, 1680, 2240, 2800, 3360].contains(width))
    {
        return preview::serve(
            located.file,
            located.metadata,
            width,
            request.method() == Method::HEAD,
            request.headers().get("if-none-match").cloned(),
            false,
            Some(state.config.runtime_root.join("cache/showcase-preview-v2")),
        )
        .await;
    }
    let modified = located.metadata
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tag = format!("{:x}-{modified:x}", located.metadata.len());
    let condition = request.headers().get("if-none-match").cloned();
    if condition.is_some() {
        request.headers_mut().remove("if-modified-since");
    }
    let resolved_webp = located.resolved_webp;
    let (file, encoding) = compressed
        .map(|(file, encoding)| (file, Some(encoding)))
        .unwrap_or((located.file, None));
    let variant = if resolved_webp {
        "webp"
    } else {
        encoding.unwrap_or("identity")
    };
    let validator = validator(&tag, variant);
    // Only content-hashed `/_app/*` assets are immutable; mutable `/assets/*` and
    // `/scene-showcase/*` rely on cheap pre-open ETag 304 validation so in-place
    // replacements never serve stale images for a year.
    let cache = if immutable {
        "public, max-age=31536000, immutable"
    } else {
        "private, no-cache"
    };
    let headers = |response: &mut Response| {
        let headers = response.headers_mut();
        headers.insert("cache-control", HeaderValue::from_static(cache));
        if media_type.is_some() {
            headers.append("vary", HeaderValue::from_static("Accept-Encoding"));
        }
        if resolved_webp {
            headers.insert("content-type", HeaderValue::from_static("image/webp"));
            headers.append("vary", HeaderValue::from_static("Accept"));
        }
        if let (Some(encoding), Some(media_type)) = (encoding, media_type) {
            headers.insert("content-encoding", HeaderValue::from_static(encoding));
            headers.insert("content-type", HeaderValue::from_static(media_type));
        }
        headers.insert("etag", validator.parse().unwrap());
    };
    if matches_condition(condition.as_ref(), &validator, true) {
        let mut response = StatusCode::NOT_MODIFIED.into_response();
        headers(&mut response);
        return response;
    }
    // tower-http provides streaming, Range/HEAD and conditional date handling;
    // it never buffers entire images in the gateway heap.
    let mut service = ServeFile::new(file);
    match service.try_call(request).await {
        Ok(response) => {
            let mut response = response.map(|body| {
                Body::from_stream(
                    Body::new(body)
                        .into_data_stream()
                        .take_until(state.shutdown.clone().cancelled_owned()),
                )
            });
            if response.status().is_success() || response.status() == StatusCode::NOT_MODIFIED {
                headers(&mut response);
            }
            response
        }
        Err(_) => StatusCode::NOT_FOUND.into_response(),
    }
}

struct Located {
    root: PathBuf,
    file: PathBuf,
    logical: PathBuf,
    metadata: std::fs::Metadata,
    resolved_webp: bool,
}
impl Located {
    fn resolve_with_webp_sync(root: &Path, name: &str, webp_name: Option<&str>) -> Option<Self> {
        let canonical_root = std::fs::canonicalize(root).ok()?;
        if let Some(found) = Self::resolve_in_sync(&canonical_root, root, name, false) {
            return Some(found);
        }
        if let Some(webp_name) = webp_name {
            return Self::resolve_in_sync(&canonical_root, root, webp_name, true);
        }
        None
    }

    fn resolve_in_sync(
        canonical_root: &Path,
        root: &Path,
        name: &str,
        resolved_webp: bool,
    ) -> Option<Self> {
        let logical = root.join(name);
        let file = std::fs::canonicalize(&logical).ok()?;
        if !file.starts_with(canonical_root) {
            return None;
        }
        let metadata = std::fs::metadata(&file).ok()?;
        metadata.is_file().then_some(Self {
            root: canonical_root.to_path_buf(),
            file,
            logical,
            metadata,
            resolved_webp,
        })
    }
}

fn webp_fallback_relative(relative: &str) -> Option<String> {
    let (stem, ext) = relative.rsplit_once('.')?;
    if !stem.is_empty() && !stem.ends_with('/') && ext.eq_ignore_ascii_case("png") {
        Some(format!("{stem}.webp"))
    } else {
        None
    }
}

fn validator(tag: &str, encoding: &str) -> String {
    format!("W/\"{tag}-{encoding}\"")
}

fn matches_condition(condition: Option<&HeaderValue>, etag: &str, wildcard: bool) -> bool {
    condition.and_then(|h| h.to_str().ok()).is_some_and(|value| value.split(',').any(|part| {
        let part = part.trim();
        (wildcard && part == "*") || part.trim_start_matches("W/") == etag.trim_start_matches("W/")
    }))
}

fn conditional(mut response: Response, tag: &str, condition: Option<&HeaderValue>) -> Response {
    if !response.status().is_success() {
        return response;
    }
    let encoding = response
        .headers()
        .get("content-encoding")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("identity");
    let etag = validator(tag, encoding);
    let fresh = matches_condition(condition, &etag, true);
    response.headers_mut().insert("etag", etag.parse().unwrap());
    if fresh {
        *response.status_mut() = StatusCode::NOT_MODIFIED;
        *response.body_mut() = Body::empty();
        response.headers_mut().remove("content-length");
        response.headers_mut().remove("content-range");
    }
    response
}
