use crate::{config::Config, download_transport};
use reqwest::{StatusCode, header::CONTENT_RANGE};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    fs,
    io::Write,
    path::{Path, PathBuf},
    time::{Instant, SystemTime, UNIX_EPOCH},
};
use tokio_util::sync::CancellationToken;

pub(super) const DEFAULT_MANIFEST_URL: &str =
    "https://github.com/starplatium1129-stack/huiyu/releases/download/huiyu-assets/media-packs.json";
pub(super) const DEFAULT_PORTRAITS_ESTIMATE: u64 = 436_500_000;
pub(super) const DEFAULT_SHOWCASE_ESTIMATE: u64 = 1_650_000_000;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PackSettings {
    #[serde(default)]
    pub mirror_origin: String,
    #[serde(default)]
    pub manifest_url: String,
    #[serde(default)]
    pub onboarding_dismissed: bool,
    #[serde(default)]
    pub auto_update: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct InstalledRecord {
    pub(super) version: String,
    pub(super) sha256: String,
    pub(super) bytes: u64,
    pub(super) file_count: usize,
    pub(super) installed_at: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RemoteArchive {
    #[serde(default)]
    pub(super) file_name: String,
    pub(super) url: String,
    pub(super) sha256: String,
    pub(super) bytes: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RemotePatch {
    pub(super) from_version: String,
    pub(super) to_version: String,
    #[serde(default)]
    pub(super) bytes: u64,
    #[serde(default)]
    pub(super) file_count: usize,
    #[serde(default)]
    pub(super) removed_files: Vec<String>,
    pub(super) archive: RemoteArchive,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RemotePack {
    pub(super) id: String,
    pub(super) version: String,
    #[serde(default)]
    pub(super) base_version: String,
    #[serde(default)]
    pub(super) label: String,
    #[serde(default)]
    pub(super) description: String,
    #[serde(default)]
    pub(super) bytes: u64,
    #[serde(default)]
    pub(super) file_count: usize,
    pub(super) archive: RemoteArchive,
    #[serde(default)]
    pub(super) patches: Vec<RemotePatch>,
}

pub(super) fn effective_base_version(pack: &RemotePack) -> &str {
    let base = pack.base_version.trim();
    if base.is_empty() {
        pack.version.as_str()
    } else {
        base
    }
}

pub(super) fn resolve_patch_chain<'a>(
    pack: &'a RemotePack,
    from_version: &str,
) -> Option<Vec<&'a RemotePatch>> {
    if from_version.is_empty() || from_version == pack.version || pack.patches.is_empty() {
        return None;
    }
    let mut chain = Vec::new();
    let mut visited = std::collections::HashSet::new();
    let mut current = from_version;
    visited.insert(current);
    for _ in 0..32 {
        let next = pack
            .patches
            .iter()
            .find(|p| p.from_version == current && !p.to_version.is_empty())?;
        if !visited.insert(next.to_version.as_str()) {
            return None;
        }
        chain.push(next);
        current = next.to_version.as_str();
        if current == pack.version {
            return Some(chain);
        }
    }
    None
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RemoteIndex {
    #[serde(default)]
    pub(super) updated_at: String,
    #[serde(default)]
    pub(super) packs: HashMap<String, RemotePack>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct TaskState {
    pub(super) id: String,
    pub(super) state: String, // running | cancelling | completed | failed | cancelled
    pub(super) pack_id: Option<String>,
    pub(super) queue: Vec<String>,
    pub(super) completed_packs: Vec<String>,
    pub(super) phase: String, // fetching-index | downloading | verifying | extracting | switching
    pub(super) bytes: u64,
    pub(super) total: u64,
    pub(super) files_done: usize,
    pub(super) files_total: usize,
    pub(super) speed_bps: u64,
    pub(super) mirror_label: String,
    pub(super) message: String,
    pub(super) error: Option<String>,
    pub(super) started_at: u64,
    pub(super) finished_at: u64,
}

#[derive(Default)]
pub(super) struct Inner {
    pub(super) closed: bool,
    pub(super) task: Option<TaskState>,
    pub(super) cancel: Option<CancellationToken>,
    pub(super) remote_index: Option<RemoteIndex>,
    pub(super) remote_fetched_at: Option<Instant>,
    pub(super) remote_error: Option<String>,
    pub(super) auto_update_key: String,
    pub(super) auto_update_attempted_at: Option<Instant>,
}

pub(super) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub(super) fn storage_root(config: &Config) -> PathBuf {
    config.media_packs_root()
}

pub(super) fn legacy_storage_root(config: &Config) -> PathBuf {
    if config.is_packaged()
        && let Some(parent) = config.runtime_root.parent()
    {
        return parent.join("media-packs");
    }
    config.runtime_root.join("media-packs")
}

pub(super) fn valid_http_url(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return true;
    }
    url::Url::parse(trimmed)
        .ok()
        .is_some_and(|u| matches!(u.scheme(), "https" | "http") && u.host_str().is_some())
}

pub(super) fn is_sha256(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

pub(super) fn read_json_file<T: for<'de> Deserialize<'de>>(path: &Path) -> Option<T> {
    let bytes = fs::read(path).ok()?;
    serde_json::from_slice(&bytes).ok()
}

pub(super) fn write_json_atomic<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    let parent = path.parent().ok_or_else(|| "缺少保存目录".to_owned())?;
    fs::create_dir_all(parent).map_err(|e| format!("创建目录失败：{e}"))?;
    let mut tmp =
        tempfile::NamedTempFile::new_in(parent).map_err(|e| format!("创建保存文件失败：{e}"))?;
    let bytes = serde_json::to_vec_pretty(value).map_err(|e| format!("序列化失败：{e}"))?;
    tmp.write_all(&bytes)
        .map_err(|e| format!("写入文件失败：{e}"))?;
    tmp.as_file()
        .sync_all()
        .map_err(|e| format!("刷盘失败：{e}"))?;
    tmp.persist(path)
        .map_err(|e| format!("保存文件失败：{e}"))?;
    Ok(())
}

pub(super) fn download_offset(response: &reqwest::Response, offset: u64, total: u64) -> Option<u64> {
    match response.status() {
        StatusCode::OK if response.content_length().is_none_or(|size| size == total) => Some(0),
        StatusCode::PARTIAL_CONTENT if offset < total => {
            let header = response.headers().get(CONTENT_RANGE)?.to_str().ok()?;
            let (range, size) = header.strip_prefix("bytes ")?.split_once('/')?;
            let (start, end) = range.split_once('-')?;
            (start.parse::<u64>().ok()? == offset
                && end.parse::<u64>().ok()? == total - 1
                && size.parse::<u64>().ok()? == total
                && response
                    .content_length()
                    .is_none_or(|length| length == total - offset))
                .then_some(offset)
        }
        _ => None,
    }
}

pub(super) fn candidate_label(url: &str, raw_url: &str, custom_mirror: &str) -> String {
    let mirror = custom_mirror.trim().trim_end_matches('/');
    if !mirror.is_empty() && url.starts_with(mirror) && url != raw_url {
        return "自定义镜像".into();
    }
    if url == raw_url {
        return if raw_url.starts_with("https://github.com/") {
            "GitHub 直连".into()
        } else {
            "下载源直连".into()
        };
    }
    match url::Url::parse(url).ok().and_then(|u| u.host_str().map(str::to_ascii_lowercase)) {
        Some(h) if h.contains("modelscope.cn") => format!("魔搭镜像 ({h})"),
        Some(h) if h.contains("hf-mirror.com") => format!("HF-Mirror 镜像 ({h})"),
        Some(h) => format!("镜像加速 ({h})"),
        None => "镜像加速".into(),
    }
}

pub(super) fn build_candidates(raw_url: &str, custom_mirror: &str) -> Vec<(String, String)> {
    let mut urls: Vec<String> = Vec::new();
    let mirror = custom_mirror.trim().trim_end_matches('/');
    let custom_url = (!mirror.is_empty() && raw_url.starts_with("https://github.com/"))
        .then(|| format!("{mirror}/{raw_url}"));
    if let Some(custom) = &custom_url {
        urls.push(custom.clone());
    }
    for m in download_transport::public_mirrors(raw_url) {
        if !urls.contains(&m) {
            urls.push(m);
        }
    }
    if !urls.iter().any(|u| u == raw_url) {
        urls.push(raw_url.to_owned());
    }
    let mut ordered = download_transport::order_candidates(raw_url, urls);
    if let Some(custom) = custom_url {
        ordered.retain(|u| u != &custom);
        ordered.insert(0, custom);
    }
    ordered
        .into_iter()
        .map(|u| {
            let label = candidate_label(&u, raw_url, custom_mirror);
            (u, label)
        })
        .collect()
}

pub(super) fn count_bundled_portraits(assets_root: &Path) -> (usize, u64) {
    let dir = assets_root.join("characters");
    let Ok(entries) = fs::read_dir(dir) else {
        return (0, 0);
    };
    let mut count = 0usize;
    let mut bytes = 0u64;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        let lower = name.to_ascii_lowercase();
        if lower.starts_with("popular-")
            && (lower.ends_with(".png")
                || lower.ends_with(".jpg")
                || lower.ends_with(".jpeg")
                || lower.ends_with(".webp"))
            && let Ok(meta) = entry.metadata()
            && meta.is_file()
        {
            count += 1;
            bytes += meta.len();
        }
    }
    (count, bytes)
}
