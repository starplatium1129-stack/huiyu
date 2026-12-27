mod access;
mod auth;
pub(crate) use auth::matches as token_matches;
pub use access::RemoteAccess;
mod paths;
mod precompressed;
mod projection;

pub use paths::{PUBLIC_DATA_FILES, is_private_asset_path};
pub(crate) use precompressed::{content_type as compressed_content_type, select_sync as precompressed_sync};
pub(crate) use precompressed::quality as encoding_quality;

use crate::{
    config::Config,
    error::{ApiError, Result},
    security,
};
use axum::{
    body::{Body, Bytes},
    http::{HeaderMap, HeaderValue, Method, Uri},
    response::{IntoResponse, Response},
};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    env,
    net::IpAddr,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::{
    io::AsyncReadExt,
    sync::{OwnedSemaphorePermit, Semaphore},
};
use tokio_util::sync::CancellationToken;

const MAX_JSON: usize = 16 * 1024 * 1024;
const MAX_IMAGE: usize = 32 * 1024 * 1024;

struct PublishedBytes {
    data: Vec<u8>,
    _permit: OwnedSemaphorePermit,
}
impl AsRef<[u8]> for PublishedBytes {
    fn as_ref(&self) -> &[u8] {
        &self.data
    }
}

/// Authentication only. Passing a gateway token does not grant local authority
/// or authorize any workspace, model import, desktop tool or content release.
pub fn token_guard(
    token: &str,
    method: &Method,
    uri: &Uri,
    headers: &HeaderMap,
    peer: IpAddr,
) -> Option<Response> {
    if security::is_direct_local(headers, peer) {
        None
    } else {
        auth::authorize(token, method, uri, headers)
    }
}
pub struct RemoteContent {
    catalog: Arc<crate::catalog::Reader>,
    app: PathBuf,
    assets: PathBuf,
    runtime: PathBuf,
    showcase: Vec<PathBuf>,
    readers: Arc<Semaphore>,
    shutdown: CancellationToken,
}
impl RemoteContent {
    pub fn new(config: &Config, shutdown: CancellationToken) -> Self {
        let absolute = |path: PathBuf| {
            if path.is_absolute() {
                path
            } else {
                env::current_dir()
                    .unwrap_or_else(|_| config.app_root.clone())
                    .join(path)
            }
        };
        let showcase = crate::resources::offline::showcase_root(config)
            .into_iter()
            .collect();
        Self {
            catalog: Arc::default(),
            app: config.content_root(),
            runtime: config.runtime_root.clone(),
            assets: absolute(
                env::var_os("AICS_ASSETS_ROOT")
                    .map(PathBuf::from)
                    .unwrap_or_else(|| config.app_root.join("assets")),
            ),
            showcase,
            readers: Arc::new(Semaphore::new(4)),
            shutdown,
        }
    }

    /// Call after Host/token checks and before any installed/precompressed/static
    /// source. Returning Some always terminates this namespace, including denial.
    pub async fn serve(
        &self,
        method: &Method,
        uri: &Uri,
        headers: &HeaderMap,
        peer: IpAddr,
    ) -> Option<Response> {
        let domain = paths::namespace(uri.path())?;
        if security::is_direct_local(headers, peer) {
            return None;
        }
        let mut response = if !matches!(*method, Method::GET | Method::HEAD)
            || !paths::canonical(uri.path())
            || domain == "character-references"
            || uri.path() == "/data/character-reference-view.json"
            || is_private_asset_path(uri.path())
        {
            denied()
        } else {
            let work = async {
                let permit = self
                    .readers
                    .clone()
                    .acquire_owned()
                    .await
                    .map_err(|_| unpublished())?;
                self.project(domain, uri.path(), permit).await
            };
            tokio::select! {
                result = tokio::time::timeout(Duration::from_secs(30), work) => result.ok().and_then(std::result::Result::ok).unwrap_or_else(denied),
                _ = self.shutdown.cancelled() => denied(),
            }
        };
        response.headers_mut().insert(
            "cache-control",
            HeaderValue::from_static("private, no-store"),
        );
        response.headers_mut().insert(
            "vary",
            HeaderValue::from_static("X-Token, Cookie, X-Forwarded-For"),
        );
        response.headers_mut().insert(
            "x-content-type-options",
            HeaderValue::from_static("nosniff"),
        );
        if method == Method::HEAD {
            *response.body_mut() = Body::empty();
        }
        Some(response)
    }
    async fn project(
        &self,
        domain: &str,
        path: &str,
        permit: OwnedSemaphorePermit,
    ) -> Result<Response> {
        let index = self.runtime.join("state/remote-content-release.json");
        let index_bytes = Arc::new(read_bounded(&index, MAX_JSON).await?);
        let release_bytes = index_bytes.clone();
        let selected = path.to_owned();
        // Keep admission with CPU work even when its async caller times out.
        let (digest, size, permit) = tokio::task::spawn_blocking(move || -> Result<_> {
            let release: Value = serde_json::from_slice(&release_bytes)?;
            let entries = release["resources"]
                .as_array()
                .filter(|_| release["version"] == 1)
                .ok_or_else(unpublished)?;
            let mut matching = entries.iter().filter(|entry| entry["url"] == selected);
            let entry = matching
                .next()
                .filter(|_| matching.next().is_none())
                .ok_or_else(unpublished)?;
            let digest = entry["sha256"]
                .as_str()
                .filter(|s| {
                    s.len() == 64
                        && s.bytes()
                            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                })
                .ok_or_else(unpublished)?;
            let size = entry["bytes"]
                .as_u64()
                .filter(|n| *n > 0 && *n <= MAX_IMAGE as u64)
                .ok_or_else(unpublished)? as usize;
            if !matches!(entry["rating"].as_str(), Some("All" | "R15" | "R18"))
                || !entry["reviewedAt"].as_str().is_some_and(reviewed_date)
            {
                return Err(unpublished());
            }
            Ok((digest.to_owned(), size, permit))
        })
        .await
        .map_err(|_| unpublished())??;
        let relative = path.get(domain.len() + 2..).ok_or_else(unpublished)?;
        let (root, json_name) = match domain {
            "data" => {
                if !PUBLIC_DATA_FILES.contains(&relative) {
                    return Err(unpublished());
                }
                (self.app.join("data"), Some(relative))
            }
            "scene-showcase" => (
                self.showcase_root().await.ok_or_else(unpublished)?,
                (relative == "manifest.json").then_some(relative),
            ),
            "assets" => (self.assets.clone(), None),
            _ => return Err(unpublished()),
        };
        let mime = if json_name.is_some() {
            "application/json; charset=utf-8"
        } else {
            image_mime(relative).ok_or_else(unpublished)?
        };
        let maximum = if json_name.is_some() {
            MAX_JSON
        } else {
            MAX_IMAGE
        };
        if size > maximum {
            return Err(unpublished());
        }
        let disk_bytes = match rooted(&root, relative).await {
            Ok(file) => Some(read_bounded(&file, maximum).await?),
            Err(_)
                if domain == "data"
                    && relative == "presets.json"
                    && matches!(
                        tokio::fs::symlink_metadata(root.join(relative)).await,
                        Err(error) if error.kind() == std::io::ErrorKind::NotFound
                    ) =>
            {
                Some(crate::embedded_manifests::presets_json().0.to_vec())
            }
            Err(_)
                if domain == "data"
                    && relative.starts_with("l10n/")
                    && matches!(
                        tokio::fs::symlink_metadata(root.join(relative)).await,
                        Err(error) if error.kind() == std::io::ErrorKind::NotFound
                    ) =>
            {
                let app_root = self.app.clone();
                let asset_key = format!("data/{relative}");
                match tokio::task::spawn_blocking(move || {
                    crate::bundled_json::read_raw(&app_root, &asset_key)
                })
                .await
                .ok()
                .flatten()
                {
                    Some(bytes) => Some(bytes),
                    None => return Err(unpublished()),
                }
            }
            Err(_)
                if domain == "data"
                    && huiyu_desktop_protocol::catalog::projected_file(relative)
                    && matches!(
                        tokio::fs::symlink_metadata(root.join(relative)).await,
                        Err(error) if error.kind() == std::io::ErrorKind::NotFound
                    ) =>
            {
                None
            }
            Err(error) => return Err(error),
        };
        let name = json_name.map(str::to_owned);
        let options = crate::catalog::Options {
            source: self.app.clone(),
            seed_source: None,
            database: self.runtime.join("content/catalog.sqlite"),
        };
        let catalog = self.catalog.clone();
        let (output, permit) = tokio::task::spawn_blocking(move || -> Result<_> {
            let output = match (disk_bytes, name) {
                (Some(bytes), Some(name)) => {
                    if bytes.len() != size || hex::encode(Sha256::digest(&bytes)) != digest {
                        return Err(unpublished());
                    }
                    let approved: Value = serde_json::from_slice(&bytes)?;
                    drop(bytes);
                    let current = if options.database.is_file()
                        || options.database.with_extension("identity.json").exists()
                    {
                        // Reuse only the SQLite handle. Approval, revocation and
                        // the current projection still have to match on every read.
                        catalog
                            .with(options, |catalog, _, _| catalog.projection(&name))
                            .map_err(|_| unpublished())?
                    } else {
                        None
                    };
                    if current
                        .as_ref()
                        .is_some_and(|value| !catalog_equal(value, &approved))
                    {
                        return Err(unpublished());
                    }
                    serde_json::to_vec(&projection::project(&name, current.unwrap_or(approved)))?
                }
                (None, Some(name)) => {
                    if !options.database.is_file()
                        && !options.database.with_extension("identity.json").exists()
                    {
                        return Err(unpublished());
                    }
                    let Some(bytes) = catalog
                        .with(options, |catalog, _, _| catalog.projection_json_bytes(&name))
                        .map_err(|_| unpublished())?
                    else {
                        return Err(unpublished());
                    };
                    if bytes.len() != size || hex::encode(Sha256::digest(&bytes)) != digest {
                        return Err(unpublished());
                    }
                    let current: Value = serde_json::from_slice(&bytes)?;
                    serde_json::to_vec(&projection::project(&name, current))?
                }
                (Some(bytes), None) => {
                    if bytes.len() != size || hex::encode(Sha256::digest(&bytes)) != digest {
                        return Err(unpublished());
                    }
                    bytes
                }
                (None, None) => return Err(unpublished()),
            };
            Ok((output, permit))
        })
        .await
        .map_err(|_| unpublished())??;
        if index_bytes.as_ref() != &read_bounded(&index, MAX_JSON).await? {
            return Err(unpublished());
        }
        let size = output.len();
        // Keep the memory admission slot with the actual Bytes allocation, even
        // after Hyper accepts a frame while a slow client stops reading it.
        let bytes = Bytes::from_owner(PublishedBytes {
            data: output,
            _permit: permit,
        });
        let mut response = ([("content-type", mime)], bytes).into_response();
        response
            .headers_mut()
            .insert("content-length", size.to_string().parse().unwrap());
        Ok(response)
    }
    async fn showcase_root(&self) -> Option<PathBuf> {
        for root in &self.showcase {
            if tokio::fs::metadata(root.join("manifest.json"))
                .await
                .is_ok_and(|meta| meta.is_file())
            {
                return Some(root.clone());
            }
        }
        None
    }
}
fn catalog_equal(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::Array(left), Value::Array(right)) => {
            if left.len() != right.len() {
                return false;
            }
            // Matching ID sequences share the same stable permutation, or both
            // keep input order when any ID is not a string.
            if left.first().is_some_and(|value| value["id"].is_string())
                && left
                    .iter()
                    .zip(right)
                    .all(|(left, right)| left["id"].as_str() == right["id"].as_str())
            {
                return left
                    .iter()
                    .zip(right)
                    .all(|(left, right)| catalog_equal(left, right));
            }
            let left_order = catalog_id_order(left);
            let right_order = catalog_id_order(right);
            (0..left.len()).all(|index| {
                let left = left_order
                    .as_ref()
                    .map_or(&left[index], |values| values[index]);
                let right = right_order
                    .as_ref()
                    .map_or(&right[index], |values| values[index]);
                catalog_equal(left, right)
            })
        }
        (Value::Object(left), Value::Object(right)) => {
            left.iter().all(|(key, value)| {
                ignored_catalog_field(key)
                    || right
                        .get(key)
                        .is_some_and(|other| catalog_equal(value, other))
            }) && right
                .keys()
                .all(|key| ignored_catalog_field(key) || left.contains_key(key))
        }
        _ => left == right,
    }
}
fn ignored_catalog_field(key: &str) -> bool {
    matches!(key, "sortOrder" | "createdAt" | "updatedAt")
}
fn catalog_id_order(values: &[Value]) -> Option<Vec<&Value>> {
    values.iter().all(|value| value["id"].is_string()).then(|| {
        let mut values = values.iter().collect::<Vec<_>>();
        // Stable sorting preserves duplicate-ID order; each side qualifies separately.
        values.sort_by(|left, right| left["id"].as_str().cmp(&right["id"].as_str()));
        values
    })
}
fn reviewed_date(value: &str) -> bool {
    chrono::DateTime::parse_from_rfc3339(value).is_ok()
        || chrono::DateTime::parse_from_rfc2822(value).is_ok()
        || chrono::NaiveDate::parse_from_str(value, "%Y-%m-%d").is_ok()
}
fn image_mime(path: &str) -> Option<&'static str> {
    match path.rsplit_once('.')?.1.to_ascii_lowercase().as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "avif" => Some("image/avif"),
        _ => None,
    }
}
async fn read_bounded(file: &Path, maximum: usize) -> Result<Vec<u8>> {
    let file = tokio::fs::File::open(file)
        .await
        .map_err(|_| unpublished())?;
    let metadata = file.metadata().await.map_err(|_| unpublished())?;
    if !metadata.is_file() || metadata.len() > maximum as u64 {
        return Err(unpublished());
    }
    let size = metadata.len() as usize;
    let mut bytes = Vec::with_capacity(size + 1);
    file.take((size + 1) as u64)
        .read_to_end(&mut bytes)
        .await
        .map_err(|_| unpublished())?;
    if bytes.len() != size {
        return Err(unpublished());
    }
    Ok(bytes)
}
pub(super) async fn rooted(root: &Path, relative: &str) -> Result<PathBuf> {
    let (root, file) = tokio::try_join!(
        tokio::fs::canonicalize(root),
        tokio::fs::canonicalize(root.join(relative))
    )
    .map_err(|_| unpublished())?;
    if file == root || !file.starts_with(&root) {
        return Err(unpublished());
    }
    Ok(file)
}
fn unpublished() -> ApiError {
    ApiError::new(
        403,
        "CONTENT_NOT_PUBLISHED",
        "此内容尚未审核为远程可用，请在本机工作室查看。",
    )
}
fn denied() -> Response {
    unpublished().into_response()
}
