use super::*;
use std::{
    fs::{self, File},
    io::{Read, Write},
    path::Path,
};
use tokio_util::sync::CancellationToken;
use tokio::io::AsyncWriteExt;

fn directory(inner: &Inner) -> std::path::PathBuf {
    inner
        .config
        .runtime_root
        .join("jobs")
        .join(inner.scope.namespace())
}
fn safe_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 80
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_.-".contains(&c))
}
pub(super) async fn safe_directory(directory: &Path) -> bool {
    for path in [directory.parent().unwrap(), directory] {
        if !tokio::fs::symlink_metadata(path)
            .await
            .is_ok_and(|metadata| metadata.is_dir() && !metadata.file_type().is_symlink())
        {
            return false;
        }
    }
    true
}
pub(crate) async fn write<T: serde::Serialize + ?Sized>(path: &Path, value: &T) -> Result<()> {
    prepare_bytes(path, &serde_json::to_vec(value)?)
        .await?
        .persist(path)
        .map_err(|error| ApiError::from(error.error))?;
    Ok(())
}

async fn prepare_bytes(path: &Path, bytes: &[u8]) -> Result<tempfile::TempPath> {
    let (file, pending) =
        tempfile::NamedTempFile::new_in(path.parent().unwrap_or_else(|| Path::new(".")))?
            .into_parts();
    // Own the path before yielding: cancelled Tokio file operations may finish
    // in the background, but TempPath still removes only our temporary file.
    let mut file = tokio::fs::File::from_std(file);
    file.write_all(bytes).await?;
    // sync_all waits for pending writes but does not propagate their errors.
    file.flush().await?;
    file.sync_all().await?;
    drop(file);
    Ok(pending)
}

pub(super) async fn save(inner: &Inner, job: &Job) -> Result<()> {
    let directory = directory(inner);
    let jobs = directory.parent().unwrap();
    tokio::fs::create_dir_all(jobs).await?;
    if !tokio::fs::symlink_metadata(jobs).await?.is_dir() {
        return Err(ApiError::new(503, "SNAPSHOT_UNSAFE", "任务记录目录不可用"));
    }
    tokio::fs::create_dir_all(&directory).await?;
    if !safe_directory(&directory).await {
        return Err(ApiError::new(503, "SNAPSHOT_UNSAFE", "任务记录目录不可用"));
    }
    write(&directory.join(format!("{}.json",job.id)),&json!({"id":job.id,"owner":job.owner,"status":"running","createdAt":job.created,"estimatedSeconds":null,"input":{"modelId":job.input["modelId"],"width":job.input["width"],"height":job.input["height"],"duration":null,"family":job.input.get("family")}})).await
}
pub(super) async fn remove(inner: &Inner, id: &str) {
    let directory = directory(inner);
    if safe_id(id) && safe_directory(&directory).await {
        let _ = tokio::fs::remove_file(directory.join(format!("{id}.json"))).await;
    }
}
async fn drain(inner: &Inner) -> HashMap<String, Lost> {
    let directory = directory(inner);
    if !safe_directory(&directory).await {
        return HashMap::new();
    }
    let cancel = inner.cancel.child_token();
    let _cancel_on_drop = cancel.clone().drop_guard();
    // A cold lookup waits for this ledger, not for a blocking-pool round trip
    // for every file kind, metadata lookup, read and rewrite.
    tokio::task::spawn_blocking(move || drain_directory(&directory, &cancel))
        .await
        .unwrap_or_default()
}

fn mark_lost(path: &Path, value: &Value) -> Result<()> {
    let mut pending = tempfile::NamedTempFile::new_in(
        path.parent().unwrap_or_else(|| Path::new(".")),
    )?;
    pending.write_all(&serde_json::to_vec(value)?)?;
    pending.flush()?;
    pending.as_file().sync_all()?;
    // Close the handle before the replace, matching the asynchronous writer.
    pending.into_temp_path().persist(path).map_err(|error| ApiError::from(error.error))?;
    Ok(())
}

fn drain_directory(directory: &Path, cancel: &CancellationToken) -> HashMap<String, Lost> {
    const MAX_ENTRY_BYTES: u64 = 16 * 1024;
    let Ok(files) = fs::read_dir(directory) else {
        return HashMap::new();
    };
    let mut records = Vec::new();
    for entry in files {
        if cancel.is_cancelled() {
            return HashMap::new();
        }
        let Ok(entry) = entry else { break };
        let name = entry.file_name().to_string_lossy().into_owned();
        let Some(id) = name.strip_suffix(".json").filter(|id| safe_id(id)) else {
            continue;
        };
        let Ok(metadata) = entry.metadata() else {
            continue;
        };
        if !entry.file_type().is_ok_and(|t| t.is_file()) || metadata.len() > MAX_ENTRY_BYTES {
            continue;
        }
        let path = entry.path();
        let Ok(file) = File::open(&path) else {
            continue;
        };
        let mut bytes = Vec::with_capacity(metadata.len() as usize);
        if file.take(MAX_ENTRY_BYTES + 1).read_to_end(&mut bytes).is_err()
            || bytes.len() > MAX_ENTRY_BYTES as usize
        {
            continue;
        }
        let Ok(mut value) = serde_json::from_slice::<Value>(&bytes) else {
            continue;
        };
        let Some(owner) = value["owner"]
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= 256 && s.chars().all(|c| !c.is_control()))
            .map(str::to_owned)
        else {
            continue;
        };
        if value["id"] != id || value["status"] != "running" {
            continue;
        }
        let checked_at = now();
        let lost_at = value["lostAt"]
            .as_i64()
            .filter(|n| *n > 0)
            .unwrap_or(checked_at)
            .min(checked_at);
        if checked_at - lost_at >= 7 * 24 * 60 * 60 * 1000 {
            let _ = fs::remove_file(&path);
            continue;
        }
        if value["lostAt"].as_i64() != Some(lost_at) {
            value["lostAt"] = json!(lost_at);
            let _ = mark_lost(&path, &value);
        }
        records.push((
            lost_at,
            id.to_string(),
            Lost {
                owner,
                family: value["input"]["family"].as_str().map(str::to_owned),
            },
            path,
        ));
    }
    records.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    let mut lost = HashMap::new();
    for (index, (_, id, owner, path)) in records.into_iter().enumerate() {
        if cancel.is_cancelled() {
            return HashMap::new();
        }
        if index < 256 {
            lost.insert(id, owner);
        } else {
            let _ = fs::remove_file(path);
        }
    }
    lost
}

async fn client_id(inner: &Inner) -> Result<String> {
    let directory = inner.config.runtime_root.join("state");
    tokio::fs::create_dir_all(&directory).await?;
    let name = inner.scope.client();
    let path = directory.join(format!("comfy_client_{name}.id"));
    match tokio::fs::read(&path).await {
        Ok(bytes) => {
            if let Ok(id) = std::str::from_utf8(&bytes) {
                let id = id.trim();
                if (8..=80).contains(&id.len())
                    && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
                {
                    return Ok(id.to_owned());
                }
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    let generated = format!("aics-{name}-{}", uuid::Uuid::new_v4().simple());
    prepare_bytes(&path, format!("{generated}\n").as_bytes())
        .await?
        .persist(&path)
        .map_err(|error| ApiError::from(error.error))?;
    Ok(generated)
}

async fn prune_outputs(inner: &Inner) {
    native::prune(inner).await;
    if let Some(store) = &inner.remote_images {
        store.prune().await;
    }
}

async fn prune_jobs(inner: &Inner) {
    let jobs = inner
        .state
        .lock()
        .await
        .jobs
        .values()
        .cloned()
        .collect::<Vec<_>>();
    for job in jobs {
        let retention = match &job.execution {
            Execution::Native(_) => 30 * 60 * 1000,
            Execution::Comfy(plan) => plan.retention.as_millis() as i64,
        };
        let expired = {
            let state = job.state.lock().await;
            state.finished.is_some_and(|time| now() - time >= retention)
                && state.permit.is_none()
                && !(job.provider == "native" && state.collection_pending)
        };
        if expired {
            jobs::remove(inner, &job).await;
        }
    }
}

pub(super) async fn initialize(inner: Arc<Inner>) -> Result<()> {
    if inner.closed.load(Ordering::Relaxed) || inner.cancel.is_cancelled() {
        return Err(closed());
    }
    inner
        .initialized
        .get_or_try_init(|| async {
            let client_id = client_id(&inner).await?;
            prune_outputs(&inner).await;
            let lost = drain(&inner).await;
            if inner.cancel.is_cancelled() || inner.closed.load(Ordering::Relaxed) {
                return Err(closed());
            }
            inner.state.lock().await.lost = lost;
            let progress = if inner.native_images {
                None
            } else {
                Some(comfy::progress::start(&inner, &client_id)?)
            };
            let weak = Arc::downgrade(&inner);
            let cancel = inner.cancel.clone();
            inner.tasks.spawn(async move {
                loop {
                    tokio::select! {
                        _ = cancel.cancelled() => return,
                        _ = tokio::time::sleep(Duration::from_secs(60)) => {}
                    }
                    let Some(inner) = weak.upgrade() else { return };
                    prune_jobs(&inner).await;
                    prune_outputs(&inner).await;
                }
            });
            Ok::<_, ApiError>(Initialized {
                client_id,
                session_id: uuid::Uuid::new_v4().simple().to_string(),
                progress: std::sync::Mutex::new(progress),
            })
        })
        .await?;
    Ok(())
}
