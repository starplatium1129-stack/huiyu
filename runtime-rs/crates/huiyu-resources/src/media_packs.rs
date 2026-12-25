mod archive;
mod http;
mod install;
mod storage;

use crate::config::Config;
use serde_json::{Value, json};
use std::{
    fs,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use storage::{
    DEFAULT_MANIFEST_URL, DEFAULT_PORTRAITS_ESTIMATE, DEFAULT_SHOWCASE_ESTIMATE, Inner,
    InstalledRecord, RemoteIndex, TaskState, build_candidates, count_bundled_portraits,
    effective_base_version, now_ms, read_json_file, resolve_patch_chain, storage_root,
    valid_http_url, write_json_atomic,
};
use tokio_util::{sync::CancellationToken, task::TaskTracker};

pub use http::router;
pub(super) use storage::PackSettings;

pub struct MediaPacksService {
    config: Config,
    root: PathBuf,
    client: crate::http_client::DynamicClient,
    shutdown: CancellationToken,
    workers: TaskTracker,
    mutation: Arc<tokio::sync::Mutex<()>>,
    settings_write: Mutex<()>,
    inner: Mutex<Inner>,
}

impl MediaPacksService {
    pub fn new(config: &Config, shutdown: CancellationToken) -> Arc<Self> {
        let root = storage_root(config);
        let client = crate::http_client::DynamicClient::try_new(|b| {
            b.redirect(reqwest::redirect::Policy::limited(10))
                .connect_timeout(Duration::from_secs(20))
                .user_agent("HuiyuStudio-MediaPacks/1")
                .build()
        })
        .expect("media packs http client");
        let cached = read_json_file::<RemoteIndex>(&root.join("index-cache.json"));
        Arc::new(Self {
            config: config.clone(),
            root,
            client,
            shutdown,
            workers: TaskTracker::new(),
            mutation: Arc::new(tokio::sync::Mutex::new(())),
            settings_write: Mutex::new(()),
            inner: Mutex::new(Inner {
                remote_index: cached,
                ..Default::default()
            }),
        })
    }

    pub async fn close(&self) {
        {
            let mut inner = self.inner.lock().unwrap();
            inner.closed = true;
            if let Some(cancel) = &inner.cancel {
                cancel.cancel();
            }
            self.workers.close();
        }
        self.workers.wait().await;
    }

    fn settings(&self) -> PackSettings {
        read_json_file(&self.root.join("settings.json")).unwrap_or_default()
    }

    fn manifest_url(&self, settings: &PackSettings) -> String {
        let custom = settings.manifest_url.trim();
        if custom.is_empty() {
            DEFAULT_MANIFEST_URL.to_owned()
        } else {
            custom.to_owned()
        }
    }

    /// Hot-resolved portraits root (`media-packs/portraits/current/assets`) when downloaded.
    pub fn portraits_assets_root(&self) -> Option<PathBuf> {
        let dir = self.root.join("portraits").join("current").join("assets");
        if dir.is_dir() {
            return Some(dir);
        }
        let legacy = storage::legacy_storage_root(&self.config);
        if legacy != self.root {
            let fallback = legacy.join("portraits").join("current").join("assets");
            if fallback.is_dir() {
                return Some(fallback);
            }
        }
        None
    }

    /// Hot-resolved showcase root (`media-packs/showcase/current`) when downloaded.
    pub fn showcase_dir(&self) -> Option<PathBuf> {
        let dir = self.root.join("showcase").join("current");
        if dir.join("manifest.json").is_file() {
            return Some(dir);
        }
        let legacy = storage::legacy_storage_root(&self.config);
        if legacy != self.root {
            let fallback = legacy.join("showcase").join("current");
            if fallback.join("manifest.json").is_file() {
                return Some(fallback);
            }
        }
        None
    }

    pub(super) fn update_settings(
        &self,
        mirror_origin: Option<String>,
        manifest_url: Option<String>,
        onboarding_dismissed: Option<bool>,
        auto_update: Option<bool>,
    ) -> Result<PackSettings, String> {
        let _guard = self.settings_write.lock().unwrap();
        let mut current = self.settings();
        if let Some(mirror) = mirror_origin {
            let trimmed = mirror.trim().trim_end_matches('/').to_owned();
            if !valid_http_url(&trimmed) {
                return Err("镜像加速地址必须以 http:// 或 https:// 开头".into());
            }
            current.mirror_origin = trimmed;
        }
        if let Some(url) = manifest_url {
            let trimmed = url.trim().to_owned();
            if !valid_http_url(&trimmed) {
                return Err("资源索引地址必须以 http:// 或 https:// 开头".into());
            }
            current.manifest_url = trimmed;
        }
        if let Some(dismissed) = onboarding_dismissed {
            current.onboarding_dismissed = dismissed;
        }
        if let Some(auto) = auto_update {
            current.auto_update = auto;
        }
        write_json_atomic(&self.root.join("settings.json"), &current)?;
        if auto_update == Some(true) {
            let mut inner = self.inner.lock().unwrap();
            inner.auto_update_attempted_at = None;
            inner.auto_update_key.clear();
        }
        Ok(current)
    }

    async fn fetch_remote_index(&self, force: bool) -> (Option<RemoteIndex>, Option<String>) {
        {
            let inner = self.inner.lock().unwrap();
            if !force
                && let (Some(index), Some(at)) = (&inner.remote_index, inner.remote_fetched_at)
                && at.elapsed() < Duration::from_secs(300)
            {
                return (Some(index.clone()), None);
            }
        }
        let settings = self.settings();
        let manifest_url = self.manifest_url(&settings);
        let initial_candidates = build_candidates(&manifest_url, &settings.mirror_origin);
        let raw_urls: Vec<String> = initial_candidates.iter().map(|(u, _)| u.clone()).collect();
        let client = self.client.current();
        let probed = crate::download_transport::probe_candidates(
            &client,
            &manifest_url,
            raw_urls,
            None,
            false,
            &self.shutdown,
        )
        .await
        .ok();
        let candidates: Vec<(String, String)> = match probed {
            Some(outcome) => outcome
                .ordered
                .into_iter()
                .map(|u| {
                    let label = storage::candidate_label(&u, &manifest_url, &settings.mirror_origin);
                    (u, label)
                })
                .collect(),
            None => initial_candidates,
        };
        let mut last_err = String::from("暂未获取到在线资源索引");
        for (url, label) in candidates {
            let started = Instant::now();
            let resp = tokio::time::timeout(
                Duration::from_secs(12),
                client.get(&url).send(),
            )
            .await;
            match resp {
                Ok(Ok(response)) if response.status().is_success() => {
                    match tokio::time::timeout(Duration::from_secs(15), response.json::<RemoteIndex>()).await {
                        Ok(Ok(index)) if !index.packs.is_empty() => {
                            crate::download_transport::note_host_success(&url, Some(started.elapsed()));
                            let _ = write_json_atomic(&self.root.join("index-cache.json"), &index);
                            let mut inner = self.inner.lock().unwrap();
                            inner.remote_index = Some(index.clone());
                            inner.remote_fetched_at = Some(Instant::now());
                            inner.remote_error = None;
                            return (Some(index), None);
                        }
                        Ok(Ok(_)) => {
                            crate::download_transport::note_host_failure(&url);
                            last_err = format!("{label}返回的资源索引为空");
                        }
                        Ok(Err(e)) => {
                            crate::download_transport::note_host_failure(&url);
                            last_err = format!("{label}资源索引格式无效：{e}");
                        }
                        Err(_) => {
                            crate::download_transport::note_host_failure(&url);
                            last_err = format!("读取{label}资源索引超时");
                        }
                    }
                }
                Ok(Ok(response)) => {
                    crate::download_transport::note_host_failure(&url);
                    last_err = format!("{label}返回 HTTP {}", response.status().as_u16());
                }
                Ok(Err(_)) => {
                    crate::download_transport::note_host_failure(&url);
                    last_err = format!("无法连接{label}");
                }
                Err(_) => {
                    crate::download_transport::note_host_failure(&url);
                    last_err = format!("连接{label}超时");
                }
            }
        }
        let mut inner = self.inner.lock().unwrap();
        inner.remote_fetched_at = Some(Instant::now());
        inner.remote_error = Some(last_err.clone());
        (inner.remote_index.clone(), Some(last_err))
    }

    fn partial_bytes(&self, pack_id: &str) -> u64 {
        let downloads_dir = self.root.join("downloads");
        let base_name = format!("{pack_id}.zip.part");
        let delta_prefix = format!("{pack_id}-delta-");
        let Ok(entries) = fs::read_dir(&downloads_dir) else {
            return 0;
        };
        let mut total = 0u64;
        for entry in entries.flatten() {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if name == base_name || (name.starts_with(&delta_prefix) && name.ends_with(".zip.part")) {
                if let Ok(meta) = entry.metadata()
                    && meta.is_file()
                {
                    total = total.saturating_add(meta.len());
                }
            }
        }
        total
    }

    pub(super) async fn status(self: &Arc<Self>, refresh_remote: bool) -> Value {
        let (mut payload, auto_targets, target_key) = self.status_inner(refresh_remote, true).await;
        if !auto_targets.is_empty() {
            let allow = {
                let mut inner = self.inner.lock().unwrap();
                let recently_attempted = inner.auto_update_key == target_key
                    && inner
                        .auto_update_attempted_at
                        .is_some_and(|at| at.elapsed() < Duration::from_secs(600));
                if inner.closed || self.shutdown.is_cancelled() || recently_attempted {
                    false
                } else {
                    inner.auto_update_key = target_key;
                    inner.auto_update_attempted_at = Some(Instant::now());
                    true
                }
            };
            if allow && self.start_install_inner(auto_targets, None, None).await.is_ok() {
                let inner = self.inner.lock().unwrap();
                payload["busy"] = json!(inner.task.as_ref().is_some_and(|t| matches!(t.state.as_str(), "running" | "cancelling")));
                payload["task"] = serde_json::to_value(&inner.task).unwrap_or(Value::Null);
            }
        }
        payload
    }

    async fn status_inner(&self, refresh_remote: bool, allow_auto_update: bool) -> (Value, Vec<String>, String) {
        let settings_before = self.settings();
        if refresh_remote {
            let _ = self.fetch_remote_index(true).await;
        } else if allow_auto_update && settings_before.auto_update {
            let should_check = {
                let inner = self.inner.lock().unwrap();
                inner.remote_fetched_at.is_none_or(|at| at.elapsed() >= Duration::from_secs(300))
            };
            if should_check {
                let _ = self.fetch_remote_index(false).await;
            }
        }
        let settings = self.settings();
        let (remote_index, remote_error, task) = {
            let inner = self.inner.lock().unwrap();
            (
                inner.remote_index.clone(),
                inner.remote_error.clone(),
                inner.task.clone(),
            )
        };
        let busy = task
            .as_ref()
            .is_some_and(|t| matches!(t.state.as_str(), "running" | "cancelling"));

        // 1) Portraits pack status
        let (bundled_count, bundled_bytes) = count_bundled_portraits(&self.config.assets_root());
        let downloaded_portraits: Option<InstalledRecord> = if self.portraits_assets_root().is_some() {
            read_json_file(&self.root.join("portraits").join("installed.json"))
        } else {
            None
        };
        let offline_mounted = self.config.runtime_root.join("offline-resource-config.json").is_file();
        let (portraits_installed, portraits_source, portraits_ver, portraits_files, portraits_bytes) =
            if let Some(rec) = &downloaded_portraits {
                (true, "downloaded", Some(rec.version.clone()), rec.file_count, rec.bytes)
            } else if bundled_count > 0 {
                (true, "bundled", Some("bundled".to_owned()), bundled_count, bundled_bytes)
            } else if offline_mounted {
                (true, "offline", Some("offline".to_owned()), 0, 0)
            } else {
                (false, "none", None, 0, 0)
            };

        // 2) Showcase pack status
        let external_showcase = crate::resources::offline::showcase_root(&self.config);
        let downloaded_showcase: Option<InstalledRecord> = if self.showcase_dir().is_some() {
            read_json_file(&self.root.join("showcase").join("installed.json"))
        } else {
            None
        };
        let (showcase_installed, showcase_source, showcase_ver, showcase_files, showcase_bytes) =
            if external_showcase.is_some() {
                let has_local_override = read_json_file::<Value>(&self.config.runtime_root.join("config.json"))
                    .is_some_and(|config| config["localShowcaseDir"].as_str().is_some_and(|value| !value.trim().is_empty()));
                let src = if offline_mounted && !has_local_override { "offline" } else { "local" };
                let (files, bytes) = downloaded_showcase.as_ref().map_or((0, 0), |rec| (rec.file_count, rec.bytes));
                (true, src, Some(src.to_owned()), files, bytes)
            } else if let Some(rec) = &downloaded_showcase {
                (true, "downloaded", Some(rec.version.clone()), rec.file_count, rec.bytes)
            } else {
                (false, "none", None, 0, 0)
            };

        let remote_pack = |id: &str, installed_ver: Option<&str>, default_bytes: u64, label: &str, desc: &str| -> Value {
            if let Some(pack) = remote_index.as_ref().and_then(|idx| idx.packs.get(id)) {
                let update_available = installed_ver
                    .is_some_and(|v| !matches!(v, "bundled" | "local" | "offline") && v != pack.version);
                let base_size = if pack.archive.bytes > 0 { pack.archive.bytes } else { pack.bytes };
                let base_patches_bytes: u64 = {
                    let base_ver = effective_base_version(pack);
                    if base_ver != pack.version {
                        resolve_patch_chain(pack, base_ver)
                            .map(|chain| chain.iter().map(|p| p.archive.bytes).sum())
                            .unwrap_or(0)
                    } else {
                        0
                    }
                };
                let delta_chain = if update_available {
                    installed_ver.and_then(|v| resolve_patch_chain(pack, v))
                } else {
                    None
                };
                let (download_bytes, is_delta_update, delta_patch_count) = if let Some(chain) = delta_chain {
                    let sum: u64 = chain.iter().map(|p| p.archive.bytes).sum();
                    (sum, true, chain.len())
                } else {
                    (base_size.saturating_add(base_patches_bytes), false, 0)
                };
                json!({
                    "available": true,
                    "version": pack.version,
                    "label": if pack.label.is_empty() { label } else { &pack.label },
                    "description": if pack.description.is_empty() { desc } else { &pack.description },
                    "bytes": base_size.saturating_add(base_patches_bytes),
                    "downloadBytes": download_bytes,
                    "isDeltaUpdate": is_delta_update,
                    "deltaPatchCount": delta_patch_count,
                    "fileCount": pack.file_count,
                    "updateAvailable": update_available,
                })
            } else {
                json!({
                    "available": false,
                    "version": null,
                    "label": label,
                    "description": desc,
                    "bytes": default_bytes,
                    "downloadBytes": default_bytes,
                    "isDeltaUpdate": false,
                    "deltaPatchCount": 0,
                    "fileCount": 0,
                    "updateAvailable": false,
                })
            }
        };

        let portraits_remote = remote_pack(
            "portraits",
            portraits_ver.as_deref(),
            DEFAULT_PORTRAITS_ESTIMATE,
            "人物高清立绘包",
            "全部热门角色高清原画立绘，用于角色档案原画欣赏、聊天室大立绘与创作项目导入。",
        );
        let showcase_remote = remote_pack(
            "showcase",
            downloaded_showcase.as_ref().map(|rec| rec.version.as_str()).or(showcase_ver.as_deref()),
            DEFAULT_SHOWCASE_ESTIMATE,
            "场景样张资源库",
            "画册与场景浏览的高清成品样张与缩略图，离线秒看所有推荐场景成图。",
        );

        // Opt-in automatic update: only updates already-downloaded packs (never forces uninstalled
        // packs or overrides local/offline directories), with a 10-minute retry cooldown per target.
        let mut auto_targets: Vec<String> = Vec::new();
        let mut key_parts: Vec<String> = Vec::new();
        if allow_auto_update && settings.auto_update && !busy {
            for (id, source, installed_ver, remote_val) in [
                ("portraits", portraits_source, portraits_ver.as_deref(), &portraits_remote),
                ("showcase", showcase_source, downloaded_showcase.as_ref().map(|r| r.version.as_str()).or(showcase_ver.as_deref()), &showcase_remote),
            ] {
                if source == "downloaded"
                    && installed_ver.is_some_and(|v| !matches!(v, "bundled" | "local" | "offline"))
                    && remote_val["updateAvailable"].as_bool() == Some(true)
                    && let Some(ver) = remote_val["version"].as_str()
                {
                    auto_targets.push(id.to_owned());
                    key_parts.push(format!("{id}:{ver}"));
                }
            }
        }

        let should_prompt = !settings.onboarding_dismissed && (!portraits_installed || !showcase_installed);

        let payload = json!({
            "ok": true,
            "busy": busy,
            "storageRoot": self.root.to_string_lossy(),
            "remoteReady": remote_index.is_some(),
            "remoteUpdatedAt": remote_index.as_ref().map(|i| i.updated_at.clone()),
            "remoteError": remote_error,
            "settings": {
                "mirrorOrigin": settings.mirror_origin,
                "manifestUrl": settings.manifest_url,
                "defaultManifestUrl": DEFAULT_MANIFEST_URL,
                "onboardingDismissed": settings.onboarding_dismissed,
                "autoUpdate": settings.auto_update,
            },
            "onboarding": {
                "shouldPrompt": should_prompt,
                "dismissed": settings.onboarding_dismissed,
                "missingPortraits": !portraits_installed,
                "missingShowcase": !showcase_installed,
            },
            "packs": [
                {
                    "id": "portraits",
                    "label": portraits_remote["label"],
                    "description": portraits_remote["description"],
                    "installed": portraits_installed,
                    "source": portraits_source,
                    "canUninstall": downloaded_portraits.is_some(),
                    "installedVersion": portraits_ver,
                    "installedFiles": portraits_files,
                    "installedBytes": portraits_bytes,
                    "partialBytes": self.partial_bytes("portraits"),
                    "remote": portraits_remote,
                },
                {
                    "id": "showcase",
                    "label": showcase_remote["label"],
                    "description": showcase_remote["description"],
                    "installed": showcase_installed,
                    "source": showcase_source,
                    "canUninstall": downloaded_showcase.is_some(),
                    "installedVersion": showcase_ver,
                    "installedFiles": showcase_files,
                    "installedBytes": showcase_bytes,
                    "partialBytes": self.partial_bytes("showcase"),
                    "remote": showcase_remote,
                },
            ],
            "task": task,
        });
        (payload, auto_targets, key_parts.join(","))
    }

    /// Offline lookup for a reviewed first-run item. Bind both the exact published
    /// archives (including the delta chain) and the user's selected distribution source.
    fn reviewed_pack(&self, id: &str) -> Option<(RemoteIndex, String, String)> {
        use sha2::{Digest, Sha256};
        if !matches!(id, "portraits" | "showcase") { return None; }
        let settings = self.settings();
        let pack = self.inner.lock().unwrap().remote_index.as_ref()?.packs.get(id)?.clone();
        let identity = serde_json::to_vec(&(self.manifest_url(&settings), &settings.mirror_origin, &pack)).ok()?;
        let mut packs = std::collections::HashMap::new();
        packs.insert(id.to_owned(), pack);
        Some((RemoteIndex { updated_at: String::new(), packs }, hex::encode(Sha256::digest(identity)), settings.mirror_origin))
    }

    pub async fn first_run_offers(&self, refresh: bool) -> Vec<Value> {
        let (status, _, _) = self.status_inner(refresh, false).await;
        status["packs"].as_array().into_iter().flatten().filter_map(|item| {
            let id = item["id"].as_str()?;
            let reviewed = self.reviewed_pack(id);
            let pack=reviewed.as_ref().and_then(|(index,_,_)|index.packs.get(id));
            // Show the full transfer ceiling from the same immutable snapshot as the submitted pin.
            let bytes=pack.and_then(|p|p.patches.iter().try_fold(p.archive.bytes,|n,patch|n.checked_add(patch.archive.bytes)));
            Some(json!({"key":format!("media:{id}"),"label":item["label"],"ready":item["installed"],"bytes":bytes,
                "source":pack.map(|p|p.archive.url.as_str()),"review":reviewed.as_ref().map(|(_,identity,_)| identity),
                "available":pack.is_some() && bytes.is_some()}))
        }).collect()
    }

    pub async fn start_reviewed_pack(self: &Arc<Self>, id: &str, review: &str, operation: &str) -> Result<Value, (&'static str, String)> {
        let (index, _, mirror) = self.reviewed_pack(id).filter(|(_,key,_)| key == review)
            .ok_or(("PLAN_CHANGED", "素材发行清单或来源已变更，请重新选择。".into()))?;
        self.start_install_inner(vec![id.to_owned()], Some((index,mirror)), Some(operation)).await
    }

    /// A scheduler may observe/cancel its own operation, never another window's transfer.
    pub fn background_task(&self, id: &str, stop: bool) -> Option<Value> {
        let mut inner = self.inner.lock().unwrap();
        if inner.task.as_ref()?.id != id { return None; }
        if stop && inner.task.as_ref()?.state == "running" {
            if let Some(cancel) = &inner.cancel { cancel.cancel(); }
            if let Some(task) = &mut inner.task { task.state = "cancelling".into(); }
        }
        serde_json::to_value(&inner.task).ok()
    }

    pub(super) async fn start_install(self: &Arc<Self>, raw_packs: Vec<String>) -> Result<Value, (&'static str, String)> {
        self.start_install_inner(raw_packs, None, None).await
    }
    async fn start_install_inner(self: &Arc<Self>, raw_packs: Vec<String>, reviewed: Option<(RemoteIndex,String)>, operation: Option<&str>) -> Result<Value, (&'static str, String)> {
        let mut queue = Vec::new();
        for id in raw_packs {
            if !matches!(id.as_str(), "portraits" | "showcase") {
                return Err(("INVALID_PACK", format!("未知的资源包：{id}")));
            }
            if !queue.contains(&id) {
                queue.push(id);
            }
        }
        if queue.is_empty() {
            return Err(("INVALID_PACK", "请至少选择一个资源包".into()));
        }

        let mutation = self.mutation.clone().try_lock_owned()
            .map_err(|_| ("BUSY", "请等待当前资源包操作完成".to_owned()))?;
        let cancel = self.shutdown.child_token();
        let initial = TaskState {
            id: operation.map(str::to_owned).unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
            state: "running".into(),
            pack_id: queue.first().cloned(),
            queue: queue.clone(),
            completed_packs: Vec::new(),
            phase: "fetching-index".into(),
            bytes: 0,
            total: 0,
            files_done: 0,
            files_total: 0,
            speed_bps: 0,
            mirror_label: String::new(),
            message: "正在获取在线资源包索引…".into(),
            error: None,
            started_at: now_ms(),
            finished_at: 0,
        };
        {
            let mut inner = self.inner.lock().unwrap();
            if inner.closed || cancel.is_cancelled() {
                return Err(("CLOSED", "资源包服务正在关闭".into()));
            }
            if inner
                .task
                .as_ref()
                .is_some_and(|t| matches!(t.state.as_str(), "running" | "cancelling"))
            {
                return Err(("BUSY", "已有资源包下载任务正在进行，请等待或先取消当前任务".into()));
            }
            inner.task = Some(initial.clone());
            inner.cancel = Some(cancel.clone());
            let service = Arc::clone(self);
            self.workers.spawn(async move {
                let _mutation = mutation;
                service.run_install_queue(queue, cancel, reviewed).await;
            });
        }
        Ok(serde_json::to_value(initial).unwrap_or(Value::Null))
    }

    pub(super) fn cancel(&self) -> Value {
        let mut inner = self.inner.lock().unwrap();
        if let Some(cancel) = inner.cancel.as_ref() {
            cancel.cancel();
        }
        if let Some(task) = inner.task.as_mut()
            && task.state == "running"
        {
            task.state = "cancelling".into();
            task.message = "正在暂停并保存已下载进度…".into();
        }
        serde_json::to_value(&inner.task).unwrap_or(Value::Null)
    }

    pub(super) async fn uninstall(&self, pack_id: &str) -> Result<(), (&'static str, String)> {
        if !matches!(pack_id, "portraits" | "showcase") {
            return Err(("INVALID_PACK", format!("未知的资源包：{pack_id}")));
        }
        let mutation = self.mutation.clone().try_lock_owned()
            .map_err(|_| ("BUSY", "请先等待或取消当前下载任务后再卸载资源包".to_owned()))?;
        {
            let inner = self.inner.lock().unwrap();
            if inner.closed || self.shutdown.is_cancelled() {
                return Err(("CLOSED", "资源包服务正在关闭".into()));
            }
        }
        let pack_dir = self.root.join(pack_id);
        let downloads_dir = self.root.join("downloads");
        let base_part = format!("{pack_id}.zip.part");
        let base_meta = format!("{pack_id}.zip.meta.json");
        let delta_prefix = format!("{pack_id}-delta-");
        tokio::task::spawn_blocking(move || {
            let _mutation = mutation;
            if pack_dir.exists() {
                fs::remove_dir_all(&pack_dir).map_err(|e| format!("清理资源目录失败：{e}"))?;
            }
            if let Ok(entries) = fs::read_dir(&downloads_dir) {
                for entry in entries.flatten() {
                    let name = entry.file_name();
                    let name = name.to_string_lossy();
                    let is_delta_cache = name.starts_with(&delta_prefix)
                        && (name.ends_with(".zip.part") || name.ends_with(".zip.meta.json"));
                    if name == base_part || name == base_meta || is_delta_cache {
                        let _ = fs::remove_file(entry.path());
                    }
                }
            }
            Ok::<(), String>(())
        })
        .await
        .map_err(|_| ("INTERNAL", "清理任务异常中断".to_string()))?
        .map_err(|e| ("IO_ERROR", e))
    }
}
