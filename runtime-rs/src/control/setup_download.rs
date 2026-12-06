use super::setup_verify::{ModelFile, inspect_with_receipt, same_file_at};
use super::*;
use crate::file_identity::{self, Version};
#[path = "setup_transfer.rs"]
mod transfer;

use std::path::PathBuf;
use tokio::{io::AsyncWriteExt, sync::mpsc::Sender};

#[cfg(windows)]
pub(super) use archives::VerifiedArchives;
pub(super) use stream::{BatchDownloadRequest, DownloadRequest};

struct DownloadPlan {
    workspace: PathBuf,
    root: PathBuf,
    spec: ModelFile,
    url: String,
    id: String,
    allow_mirror: bool,
    parallel_ranges: bool,
    #[cfg(windows)]
    archive_checks: Option<Arc<VerifiedArchives>>,
}

// Both installation flows use the same resumable transport, fixed digest check
// and atomic no-clobber publication. Native setup owns the receiver separately
// from the UI so closing a panel only detaches its observer.
pub(super) async fn managed_file(
    workspace: PathBuf,
    root: PathBuf,
    spec: ModelFile,
    url: String,
    client: &reqwest::Client,
    send: &Sender<Value>,
    cancel: &CancellationToken,
    allow_mirror: bool,
    #[cfg(windows)] archive_checks: Arc<VerifiedArchives>,
) -> Result<Value> {
    let plan = DownloadPlan {
        workspace,
        root,
        spec,
        url,
        id: "native-setup".into(),
        allow_mirror,
        parallel_ranges: false,
        #[cfg(windows)]
        archive_checks: Some(archive_checks),
    };
    download(&plan, client, send, cancel).await
}

fn stopped(cancel: &CancellationToken, send: &Sender<Value>) -> Result<()> {
    if cancel.is_cancelled() || send.is_closed() {
        Err(ApiError::new(409, "CANCELLED", "下载已取消，已有模型保留"))
    } else {
        Ok(())
    }
}
fn io_error(error: std::io::Error) -> ApiError {
    if matches!(error.raw_os_error(), Some(28 | 112)) {
        ApiError::new(409, "ENOSPC", "目标盘剩余空间不足，已有模型保留")
    } else {
        ApiError::new(
            500,
            "MODEL_IO",
            "无法写入模型目录，请检查本机权限和磁盘后重试",
        )
    }
}
fn changed() -> ApiError {
    ApiError::new(
        409,
        "WORKSPACE_CHANGED",
        "下载期间工作区或模型目录改变，已停止；请重新检查",
    )
}
fn progress(plan: &DownloadPlan, send: &Sender<Value>, phase: &str, bytes: u64) {
    let _ = send.try_send(json!({"type":"progress","modelId":plan.id,"phase":phase,"bytesRead":bytes,"expectedBytes":plan.spec.bytes}));
}
fn result(
    plan: &DownloadPlan,
    state: &str,
    bytes: Option<u64>,
    hash: Option<&str>,
    code: Option<&str>,
    message: &str,
) -> Value {
    json!({"type":"result","modelId":plan.id,"path":plan.root.join(&plan.spec.path),"state":state,
        "bytes":bytes,"sha256":hash,"code":code,"checkedAt":now(),"message":message})
}

async fn inspect_file(
    plan: &DownloadPlan,
    root: PathBuf,
    spec: ModelFile,
    phase: &str,
    send: &Sender<Value>,
    cancel: &CancellationToken,
) -> Result<Value> {
    progress(plan, send, phase, 0);
    let (events, mut receive) = tokio::sync::mpsc::unbounded_channel();
    let id = plan.id.clone();
    let token = cancel.clone();
    let seed_receipt = phase == "checking";
    let mut worker = tokio::task::spawn_blocking(move || {
        inspect_with_receipt(&root, &spec, &id, &events, &token, seed_receipt)
    });
    let inspected = loop {
        tokio::select! {
            value = &mut worker => break value.map_err(|_| changed())?,
            Some(event) = receive.recv() => { progress(plan, send, phase, event["bytesRead"].as_u64().unwrap_or(0)); }
        }
    };
    stopped(cancel, send)?;
    Ok(inspected)
}

async fn download(
    plan: &DownloadPlan,
    client: &reqwest::Client,
    send: &Sender<Value>,
    cancel: &CancellationToken,
) -> Result<Value> {
    stopped(cancel, send)?;
    let root = plan.root.clone();
    let path = root.join(&plan.spec.path);
    let workspace = plan.workspace.clone();
    let parent = path.parent().unwrap().to_path_buf();
    let root_check = root.clone();
    let (real_workspace, real_root, real_parent) =
        tokio::task::spawn_blocking(move || -> Result<_> {
            std::fs::create_dir_all(&workspace).map_err(io_error)?;
            let real_workspace = workspace.canonicalize().map_err(io_error)?;
            if !real_workspace.is_dir() {
                return Err(changed());
            }
            std::fs::create_dir_all(&parent).map_err(io_error)?;
            let real_root = root_check.canonicalize().map_err(io_error)?;
            let real_parent = parent.canonicalize().map_err(io_error)?;
            if !real_parent.starts_with(&real_root) {
                return Err(changed());
            }
            Ok((real_workspace, real_root, real_parent))
        })
        .await
        .map_err(|_| changed())??;
    if tokio::fs::symlink_metadata(&path).await.is_ok() {
        #[cfg(windows)]
        let held = if let Some(checks) = plan.archive_checks.clone() {
            let (path, root, hash) = (path.clone(), root.clone(), plan.spec.sha256.clone());
            tokio::task::spawn_blocking(move || checks.hold(&path, &root, &hash).ok())
                .await
                .map_err(|_| changed())?
        } else {
            None
        };
        #[cfg(windows)]
        let already_checked = held.as_ref().is_some_and(|(file, checked)| {
            *checked
                && file
                    .metadata()
                    .is_ok_and(|metadata| metadata.len() == plan.spec.bytes)
        });
        #[cfg(not(windows))]
        let already_checked = false;
        stopped(cancel, send)?;
        let verified = if already_checked {
            true
        } else {
            let inspected = inspect_file(
                plan,
                root.clone(),
                plan.spec.clone(),
                "checking",
                send,
                cancel,
            )
            .await?;
            inspected["state"] == "sha256-match"
        };
        if verified {
            #[cfg(windows)]
            if let (Some(checks), Some((file, false))) = (&plan.archive_checks, held)
                && let Ok(identity) = file_identity::opened(&file)
            {
                checks.record(path.clone(), plan.spec.sha256.clone(), identity, &file);
            }
            return Ok(result(
                plan,
                "already-present",
                Some(plan.spec.bytes),
                Some(&plan.spec.sha256),
                None,
                "已有文件与固定大小及 SHA-256 一致；未下载、未运行模型",
            ));
        }
        return Err(ApiError::new(
            409,
            "MODEL_CONFLICT",
            "同名模型已存在，内容未匹配固定清单；请先核对并自行移走冲突文件，下载不会替换它",
        ));
    }
    let partial_path = real_parent.join(format!(".huiyu-{}.part", plan.spec.sha256));
    let retained = tokio::fs::metadata(&partial_path)
        .await
        .ok()
        .filter(|m| m.is_file() && m.len() <= plan.spec.bytes)
        .map(|m| m.len())
        .unwrap_or(0);
    let space_path = real_parent.clone();
    let needed = plan
        .spec
        .bytes
        .saturating_sub(retained)
        .saturating_add(65536);
    tokio::task::spawn_blocking(move || {
        crate::resources::check_available_space(&space_path, needed)
    })
    .await
    .map_err(|_| changed())?
    .map_err(|error| {
        ApiError::new(
            409,
            &error.code,
            if error.code == "ENOSPC" {
                "目标盘剩余空间不足，已有模型保留"
            } else {
                "无法检查目标盘剩余空间，请核对磁盘与本机权限"
            },
        )
    })?;
    stopped(cancel, send)?;
    #[cfg(windows)]
    let protect_archive = plan.archive_checks.is_some();
    let (temporary, identity) = tokio::task::spawn_blocking(move || -> std::io::Result<_> {
        let partial = partial_path;
        if let Ok(meta) = std::fs::symlink_metadata(&partial)
            && !meta.is_file()
        {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "Partial download is not a regular file",
            ));
        }
        let mut options = std::fs::OpenOptions::new();
        options.read(true).write(true).create(true);
        #[cfg(windows)]
        if protect_archive {
            use std::os::windows::fs::OpenOptionsExt;
            // The verified handle survives the rename. Other processes may
            // read it, but cannot modify the bytes before we record its identity.
            options.share_mode(0x1 | 0x4); // FILE_SHARE_READ | FILE_SHARE_DELETE
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW);
        }
        let file = options.open(&partial)?;
        // Validate the opened object before writes or TempPath cleanup own it.
        // A resumable name can be a hard link to an unrelated existing file.
        let identity = file_identity::opened(&file)?;
        if !file.metadata()?.is_file() || identity.links != 1 || !same_file_at(&partial, &identity)
        {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "Partial download must be an exclusively linked regular file",
            ));
        }
        let mut temporary =
            tempfile::NamedTempFile::from_parts(file, tempfile::TempPath::try_from_path(partial)?);
        // A request deadline can drop the worker while a platform file write is
        // finishing. A resumable path survives even when cleanup cannot run.
        temporary.disable_cleanup(true);
        Ok((temporary, identity))
    })
    .await
    .map_err(|_| changed())?
    .map_err(io_error)?;
    let (count, version) = {
        // Network frames can be only a few KiB. Batch them before Tokio's
        // blocking file worker; all exit paths below flush retained bytes.
        let mut output = tokio::io::BufWriter::with_capacity(
            1024 * 1024,
            tokio::fs::File::from_std(temporary.as_file().try_clone().map_err(io_error)?),
        );
        let transferred = transfer::write(plan, client, send, cancel, &mut output).await;
        // Tokio may have accepted bytes while its blocking write is still queued.
        // Drain that write before cancellation/error cleanup inspects and retains the file.
        let flushed = output.flush().await;
        flushed.map_err(io_error)?;
        let count = transferred?;
        if count != plan.spec.bytes {
            return Err(ApiError::new(
                502,
                "DOWNLOAD_FAILED",
                "下载不完整，未发布模型文件；请重试",
            ));
        }
        output.get_ref().sync_all().await.map_err(io_error)?;
        drop(output);
        (count, Version::of(temporary.as_file()).map_err(io_error)?)
    };
    let temp_spec = ModelFile {
        path: temporary
            .path()
            .file_name()
            .unwrap()
            .to_string_lossy()
            .into_owned(),
        ..plan.spec.clone()
    };
    let verified = inspect_file(
        plan,
        real_parent.clone(),
        temp_spec,
        "verifying",
        send,
        cancel,
    )
    .await?;
    stopped(cancel, send)?;
    let current_workspace = plan.workspace.clone();
    let current_parent = path.parent().unwrap().to_path_buf();
    let token = cancel.clone();
    #[cfg(windows)]
    let archive_checks = plan.archive_checks.clone();
    let verified_hash = plan.spec.sha256.clone();
    tokio::task::spawn_blocking(move || -> Result<()> {
        if current_workspace.canonicalize().ok().as_ref() != Some(&real_workspace)
            || root.canonicalize().ok().as_ref() != Some(&real_root)
            || current_parent.canonicalize().ok().as_ref() != Some(&real_parent)
            || !same_file_at(temporary.path(), &identity)
            || Version::of(temporary.as_file()).ok().as_ref() != Some(&version)
        {
            return Err(changed());
        }
        if token.is_cancelled() {
            return Err(ApiError::new(409, "CANCELLED", "下载已取消"));
        }
        match verified["state"].as_str() {
            Some("sha256-match") => {}
            Some("hash-mismatch" | "size-mismatch") => {
                temporary.close().map_err(io_error)?;
                return Err(ApiError::new(
                    502,
                    "HASH_MISMATCH",
                    "下载文件校验失败，已清理临时文件；请重试下载",
                ));
            }
            Some("changed") => return Err(changed()),
            _ => {
                return Err(ApiError::new(
                    500,
                    "MODEL_IO",
                    verified["message"]
                        .as_str()
                        .unwrap_or("无法校验下载文件，请重试"),
                ));
            }
        }
        // Same-directory, atomic no-clobber publication preserves an existing file.
        let published = temporary.persist_noclobber(&path).map_err(|error| {
            if error.error.kind() == std::io::ErrorKind::AlreadyExists {
                ApiError::new(
                    409,
                    "MODEL_CONFLICT",
                    "下载期间出现同名文件，原文件保留；请核对冲突后重试",
                )
            } else {
                io_error(error.error)
            }
        })?;
        #[cfg(windows)]
        if let Some(checks) = archive_checks {
            checks.record(path.clone(), verified_hash.clone(), identity, &published);
        }
        let fingerprint = crate::fast_trust::Fingerprint::of(&published);
        drop(published);
        if let Ok(fingerprint) = fingerprint {
            crate::fast_trust::record_verified(&path, &verified_hash, &fingerprint);
        }
        Ok(())
    })
    .await
    .map_err(|_| changed())??;
    Ok(result(
        plan,
        "downloaded",
        Some(count),
        Some(&plan.spec.sha256),
        None,
        "下载文件大小与 SHA-256 校验通过，已发布；请重新检查，尚未验证加载或出图",
    ))
}

#[cfg(windows)]
mod archives {
    use super::*;
    use std::{
        collections::HashMap,
        fs::{File, OpenOptions},
        os::windows::fs::OpenOptionsExt,
        path::Path,
    };

    struct VerifiedArchive {
        sha256: String,
        identity: file_identity::Identity,
        version: Version,
    }

    // A verification record belongs to one path, file identity and version within
    // this gateway process. Opening the path for reading prevents writes on Windows.
    #[derive(Default)]
    pub(in crate::control) struct VerifiedArchives(Mutex<HashMap<String, VerifiedArchive>>);

    impl VerifiedArchives {
        pub(in crate::control) fn record(
            &self,
            path: PathBuf,
            sha256: String,
            identity: file_identity::Identity,
            file: &File,
        ) {
            if let (Ok(key), Ok(version)) = (crate::file_paths::key(&path), Version::of(file)) {
                self.0.lock().unwrap().insert(
                    key,
                    VerifiedArchive {
                        sha256,
                        identity,
                        version,
                    },
                );
            }
        }

        pub(in crate::control) fn hold(
            &self,
            path: &Path,
            root: &Path,
            sha256: &str,
        ) -> std::io::Result<(File, bool)> {
            let file = OpenOptions::new().read(true).share_mode(0x1).open(path)?; // FILE_SHARE_READ
            let identity = file_identity::opened(&file)?;
            if !same_file_at(path, &identity) || !path.canonicalize()?.starts_with(root.canonicalize()?)
            {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    "Archive path changed",
                ));
            }
            let version = Version::of(&file);
            let key = crate::file_paths::key(path)?;
            let checked = self.0.lock().unwrap().get(&key).is_some_and(|receipt| {
                receipt.sha256 == sha256
                    && receipt.identity == identity
                    && version
                        .as_ref()
                        .is_ok_and(|current| *current == receipt.version)
            });
            Ok((file, checked))
        }
    }
}

mod stream {
    use super::super::setup_verify::{model_file, model_root, model_source};
    use super::*;
    use axum::{
        body::{Body, Bytes},
        response::{IntoResponse, Response},
    };
    use futures_util::{StreamExt, stream};
    use serde::Deserialize;
    use std::{
        collections::{HashMap, HashSet},
        convert::Infallible,
    };

    const MAX_FILES: usize = 12;
    const DOWNLOAD_CONCURRENCY: usize = 2;
    const PROGRESS_BUFFER: usize = 48;

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    pub(in crate::control) struct DownloadRequest {
        workspace_path: String,
        reviewed: bool,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    pub(in crate::control) struct BatchDownloadRequest {
        workspace_path: String,
        reviewed: bool,
        model_ids: Vec<String>,
    }

    impl ControlService {
        pub(in crate::control) fn download_setup_model(
            self: &Arc<Self>,
            id: String,
            body: DownloadRequest,
        ) -> Result<Response> {
            self.setup_download_stream(vec![id], body.workspace_path, body.reviewed, false)
        }

        pub(in crate::control) fn download_setup_batch(
            self: &Arc<Self>,
            body: BatchDownloadRequest,
        ) -> Result<Response> {
            self.setup_download_stream(body.model_ids, body.workspace_path, body.reviewed, true)
        }

        fn setup_download_stream(
            self: &Arc<Self>,
            ids: Vec<String>,
            workspace_path: String,
            reviewed: bool,
            batch: bool,
        ) -> Result<Response> {
            let workspace = &self.config.ai_workspace_root;
            if !reviewed || workspace_path != workspace.to_string_lossy() {
                return Err(ApiError::new(
                    409,
                    "WORKSPACE_CHANGED",
                    "请先核对当前运行时工作区和来源许可，再显式下载",
                ));
            }
            if ids.is_empty() || ids.len() > MAX_FILES {
                return Err(ApiError::invalid("模型下载批次大小无效"));
            }
            let mut hashes = HashSet::new();
            let mut plans = Vec::with_capacity(ids.len());
            for id in ids {
                let spec = model_file(&id)?;
                // Staging paths are keyed by hash, including under aliased model roots.
                if !hashes.insert(spec.sha256.clone()) {
                    return Err(ApiError::invalid("模型下载批次包含重复文件"));
                }
                let source = model_source(&id)?;
                let url = source["sourceUrl"]
                    .as_str()
                    .map(str::to_owned)
                    .unwrap_or_else(|| {
                        format!(
                            "https://huggingface.co/{}/resolve/{}/{}",
                            source["repo"].as_str().unwrap(),
                            source["revision"].as_str().unwrap(),
                            source["remotePath"].as_str().unwrap()
                        )
                    });
                plans.push(DownloadPlan {
                    workspace: workspace.clone(),
                    root: model_root(workspace, &id)?,
                    spec,
                    url,
                    id,
                    allow_mirror: true,
                    parallel_ranges: true,
                    #[cfg(windows)]
                    archive_checks: Some(self.setup_archives.clone()),
                });
            }
            let permit = self
                .setup_verify_lock
                .clone()
                .try_acquire_owned()
                .map_err(|_| {
                    ApiError::new(
                        409,
                        "SETUP_BUSY",
                        "已有模型下载或校验在进行，请完成或取消后重试",
                    )
                })?;
            let client = crate::http_client::tune_proxy(reqwest::Client::builder())
                .https_only(true)
                .connect_timeout(Duration::from_secs(15))
                .build()
                .map_err(|_| ApiError::new(500, "DOWNLOAD_FAILED", "无法建立模型下载连接"))?;
            let cancel = self.shutdown.child_token();
            let guard = cancel.clone().drop_guard();
            let (send, receive) = tokio::sync::mpsc::channel(PROGRESS_BUFFER);
            let (finish, finished) = tokio::sync::oneshot::channel();
            self.tasks.spawn(async move {
                let (plans, concurrency) = if plans.len() > 1 {
                    match tokio::task::spawn_blocking(move || {
                        let concurrency = if fits_in_parallel(&plans) == Some(true) {
                            DOWNLOAD_CONCURRENCY
                        } else {
                            1
                        };
                        (plans, concurrency)
                    })
                    .await
                    {
                        Ok(value) => value,
                        Err(_) => return,
                    }
                } else {
                    (plans, 1)
                };
                let mut jobs = stream::iter(plans)
                    .map(|plan| download_result(plan, &client, &send, &cancel))
                    .buffer_unordered(concurrency);
                let mut last = None;
                while let Some(event) = jobs.next().await {
                    if cancel.is_cancelled() {
                        // Pending writes own resumable files until cancellation has drained.
                        continue;
                    }
                    if batch {
                        tokio::select! {
                            _ = cancel.cancelled() => {},
                            _ = send.send(event) => {},
                        }
                    } else {
                        last = Some(event);
                    }
                }
                drop(jobs);
                drop(permit);
                if !cancel.is_cancelled() {
                    let _ = finish.send(if batch {
                        json!({"type":"complete"})
                    } else {
                        last.unwrap()
                    });
                }
            });
            // Completion has its own slot. The worker releases ownership before the client
            // can start the next batch, while file results arrive as soon as they settle.
            let stream = stream::unfold(
                (receive, Some(finished), guard),
                |(mut receive, mut finished, guard)| async move {
                    let value = match receive.recv().await {
                        Some(value) => value,
                        None => finished.take()?.await.ok()?,
                    };
                    let mut bytes = serde_json::to_vec(&value).unwrap();
                    bytes.push(b'\n');
                    Some((
                        Ok::<_, Infallible>(Bytes::from(bytes)),
                        (receive, finished, guard),
                    ))
                },
            );
            let mut response = Body::from_stream(stream).into_response();
            let headers = response.headers_mut();
            headers.insert(
                "content-type",
                "application/x-ndjson; charset=utf-8".parse().unwrap(),
            );
            headers.insert("cache-control", "no-store".parse().unwrap());
            headers.insert("x-accel-buffering", "no".parse().unwrap());
            Ok(response)
        }
    }

    fn fits_in_parallel(plans: &[DownloadPlan]) -> Option<bool> {
        let mut remaining_by_volume = HashMap::new();
        for plan in plans {
            let target = plan.root.join(&plan.spec.path);
            if target.symlink_metadata().is_ok() {
                continue;
            }
            let parent = target.parent()?;
            let existing = parent.ancestors().find(|path| path.is_dir())?;
            let volume = file_identity::path(existing, true).ok()?.dev;
            let available = match remaining_by_volume.entry(volume) {
                std::collections::hash_map::Entry::Occupied(entry) => entry.into_mut(),
                std::collections::hash_map::Entry::Vacant(entry) => {
                    entry.insert(crate::resources::available_space(existing).ok()?)
                }
            };
            let partial = parent.join(format!(".huiyu-{}.part", plan.spec.sha256));
            let retained = partial
                .symlink_metadata()
                .ok()
                .filter(|metadata| metadata.is_file() && metadata.len() <= plan.spec.bytes)
                .map_or(0, |metadata| metadata.len());
            let needed = (plan.spec.bytes - retained).saturating_add(65536);
            // Keep the existing per-file disk check. When the whole batch cannot fit,
            // serializing gives the first file a chance to finish before space runs out.
            *available = match available.checked_sub(needed) {
                Some(remaining) => remaining,
                None => return Some(false),
            };
        }
        Some(true)
    }

    async fn download_result(
        plan: DownloadPlan,
        client: &reqwest::Client,
        send: &Sender<Value>,
        cancel: &CancellationToken,
    ) -> Value {
        let worker_cancel = cancel.child_token();
        let operation = download(&plan, client, send, &worker_cancel);
        tokio::pin!(operation);
        let outcome = match tokio::time::timeout(Duration::from_secs(4 * 60 * 60), &mut operation).await
        {
            Ok(result) => result,
            Err(_) => {
                worker_cancel.cancel();
                // Let cooperative cancellation flush buffered bytes before releasing ownership.
                let _ = tokio::time::timeout(Duration::from_secs(5), operation).await;
                Err(ApiError::new(
                    504,
                    "DOWNLOAD_TIMEOUT",
                    "下载超过 4 小时，已停止，请检查网络后重试",
                ))
            }
        };
        outcome.unwrap_or_else(|error| {
            result(
                &plan,
                "failed",
                None,
                None,
                Some(&error.code),
                &error.message,
            )
        })
    }
}
