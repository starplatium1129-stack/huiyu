mod handoff;
pub(super) mod timeline;
use timeline::{Phase, mark};
pub use handoff::DrawingGpu;
mod shared_frames;
mod aux_onnx;
pub mod adapters;
pub mod clipseg_onnx;
mod config;
pub use queue::manga;
mod output;
use output::stage_text;
use output::input;
mod model_layout;
pub mod manga_line_onnx;
mod manga_screen_rs;
pub use input::InputFile;
use input::RunFiles;
pub use model_layout::model_issue;
mod queue;
pub use queue::MAX_PENDING;
mod moss;
mod observations;
mod prewarm;
pub use prewarm::PrewarmIntent;
pub(in crate::generation) use queue::recovery;
pub mod sd_cpp;
pub mod ref2va_native;
mod worker;
mod worker_job;
use super::*;
pub use config::{Settings, installed_runtime_for, load, managed_adapter_receipt,
    managed_adapter_runtime_id, python_relative};
pub mod local_python;
pub(super) use results::{prune, publish_buffered, stage_buffered_recovery};
use std::{path::PathBuf, process::Stdio};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
pub use worker::ComfyLease;

pub struct Plan {
    pub sd_cpp: bool,
    pub input: Arc<Value>,
    pub settings: Settings,
    pub model_dir: PathBuf,
    pub mask_model_dir: Option<PathBuf>,
    pub upscale_model_path: Option<PathBuf>,
    pub init_image: std::sync::Mutex<Option<InputFile>>,
    pub last_frame: std::sync::Mutex<Option<InputFile>>,
    pub driving_media: std::sync::Mutex<Option<InputFile>>,
    pub reference_images: std::sync::Mutex<Vec<InputFile>>,
    pub mask_image: std::sync::Mutex<Option<InputFile>>,
    pub pen_lines: std::sync::Mutex<Option<InputFile>>,
    pub sketch_image: std::sync::Mutex<Option<InputFile>>,
    pub sketch_model_path: Option<PathBuf>,
    pub loras: Vec<Value>,
}
pub struct Engine {
    processes: Arc<crate::processes::Processes>,
    tokens: Mutex<HashMap<String, CancellationToken>>,
    queue: Arc<queue::Queue>,
    slot: Arc<Semaphore>,
    publication: Mutex<()>,
    gpu_owned: AtomicBool,
    comfy_leased: AtomicBool,
    admission: Arc<Semaphore>,
    worker: Mutex<Option<worker::Resident>>,
    standby: Mutex<Option<sd_cpp::SdCppServer>>,
    manga_line: Arc<manga_line_onnx::Cache>,
    clipseg: Arc<clipseg_onnx::Cache>,
    sd_cpp_loads: std::sync::atomic::AtomicU64,
    prewarm: std::sync::Mutex<Option<prewarm::Flight>>,
}
impl Engine {
    pub(super) fn open(runtime: &std::path::Path) -> Result<Arc<Self>> {
        Ok(Arc::new(Self {
            processes: Arc::default(),
            tokens: Mutex::default(),
            queue: queue::Queue::open(runtime)?,
            slot: Arc::new(Semaphore::new(1)),
            publication: Mutex::new(()),
            gpu_owned: AtomicBool::new(false),
            comfy_leased: AtomicBool::new(false),
            admission: Arc::new(Semaphore::new(MAX_PENDING)),
            worker: Mutex::new(None),
            standby: Mutex::new(None),
            manga_line: Arc::default(),
            clipseg: Arc::default(),
            sd_cpp_loads: std::sync::atomic::AtomicU64::new(0),
            prewarm: Default::default(),
        }))
    }
}
impl Engine {
    pub(super) fn queue_order(&self) -> Vec<String> {
        self.queue.order()
    }
    pub(super) fn queue_status(&self) -> Value {
        let mut status = self.queue.snapshot(self.slot.is_closed());
        status["prewarming"] = self.prewarm.lock().unwrap_or_else(|e| e.into_inner()).is_some().into();
        status["comfyLeased"] = self.comfy_leased.load(Ordering::SeqCst).into();
        status["sdCppLoads"] = self.sd_cpp_loads.load(Ordering::Relaxed).into();
        status
    }
    pub(super) async fn pause(&self, paused: bool) -> Result<Value> {
        self.queue.set_paused(paused).await?;
        Ok(self.queue_status())
    }
    pub(super) fn pending(&self) -> usize {
        if self.comfy_leased.load(Ordering::SeqCst) {
            0
        } else {
            MAX_PENDING - self.admission.available_permits()
        }
    }
    pub async fn close(&self) {
        self.processes.close().await;
        if let Some(mut worker) = self.worker.lock().await.take() {
            let _ = worker.stop().await;
        }
        let _ = self.retire_standby().await;
        self.release_idle().await;
    }

    pub fn owns_gpu(&self) -> bool {
        self.gpu_owned.load(Ordering::SeqCst) || self.auxiliary_gpu_in_use()
    }

    pub fn moss_vram_usage(&self) -> sd_cpp::MossVramUsage {
        let gpu_busy = self.queue.running()
            || self.slot.available_permits() == 0
            || self.prewarm.lock().unwrap_or_else(|e| e.into_inner()).is_some();
        let warm_reclaimable_bytes = self
            .standby
            .try_lock()
            .ok()
            .and_then(|guard| guard.as_ref().map(sd_cpp::SdCppServer::moss_reclaimable_bytes))
            .unwrap_or(0);
        sd_cpp::MossVramUsage {
            gpu_busy,
            warm_reclaimable_bytes,
        }
    }

    fn auxiliary_gpu_in_use(&self) -> bool {
        self.manga_line.active_or_resident(|model| model.device == "directml")
            || self.clipseg.active_or_resident(|model| model.session.device == "directml")
            || sd_cpp::upscaler_resident()
    }

    async fn release_idle(&self) {
        let manga_line = self.manga_line.clone();
        let clipseg = self.clipseg.clone();
        let _ = tokio::task::spawn_blocking(move || {
            manga_line.release();
            clipseg.release();
        }).await;
        sd_cpp::release_upscaler().await;
    }
}
impl Service {
    /// Generation, image and video scopes share this native execution queue.
    pub fn native_inference_running(&self) -> bool {
        self.inner.native.queue.running()
    }

    pub fn remote_capacity(&self) -> Result<bool> {
        if self.inner.cancel.is_cancelled() || self.inner.closed.load(Ordering::Relaxed) {
            return Err(closed());
        }
        if self.inner.native.admission.is_closed() {
            return Err(worker::release_error());
        }
        Ok(self.inner.native.admission.available_permits() > 0)
    }

    pub fn reserve_native(
        &self,
        cancel: &CancellationToken,
    ) -> Result<OwnedSemaphorePermit> {
        if self.inner.closed.load(Ordering::Relaxed)
            || self.inner.cancel.is_cancelled()
            || cancel.is_cancelled()
        {
            return Err(closed());
        }
        self.inner
            .native
            .admission
            .clone()
            .try_acquire_owned()
            .map_err(|_| {
                if self.inner.native.admission.is_closed() {
                    worker::release_error()
                } else {
                    ApiError::new(
                        429,
                        "NATIVE_QUEUE_FULL",
                        "图像生成队列已满或正在交接显存，请稍后重试",
                    )
                }
            })
    }
    pub fn prepare_native(
        &self,
        plan: Plan,
        permit: OwnedSemaphorePermit,
        cancel: &CancellationToken,
    ) -> Result<Prepared> {
        if self.inner.closed.load(Ordering::Relaxed)
            || self.inner.cancel.is_cancelled()
            || cancel.is_cancelled()
        {
            return Err(closed());
        }
        // Worker cleanup can close admission while inputs are being prepared.
        if self.inner.native.admission.is_closed() {
            return Err(worker::release_error());
        }
        Ok(Prepared {
            input: plan.input.as_ref().clone(),
            execution: Execution::Native(Box::new(plan)),
            permit,
            gpu: None,
        })
    }
}
enum Completion {
    Ready(Output),
    #[cfg(windows)]
    Saving(std::pin::Pin<Box<dyn Future<Output = Result<Output>> + Send>>),
}

pub(super) async fn submit(
    inner: Arc<Inner>,
    job: Arc<Job>,
    priority: huiyu_core::scheduling::TaskPriority,
) {
    let token = inner.cancel.child_token();
    inner
        .native
        .tokens
        .lock()
        .await
        .insert(job.id.clone(), token.clone());
    // A checkpoint can expose the job to cancellation before token registration.
    if job.state.lock().await.status == "cancelling" {
        token.cancel();
    }
    let worker = inner.clone();
    let ticket = inner.native.queue.enqueue(&job.id, &job.input, priority);
    inner.tasks.spawn(async move {
        let slot = ticket.acquire(&worker.native, &job.execution, &token).await;
        let mut ticket = Some(ticket);
        let slot_end = match slot {
            Ok(slot) => {
                mark(&job.id, Phase::SlotAcquired);
                job.started_at.store(now(), Ordering::Relaxed);
                worker.native.gpu_owned.store(true, Ordering::SeqCst);
                let result = worker_job::run(&worker, &job, &token).await;
                // Acquire in GPU order. At most one save may outlive its GPU
                // turn. A second result waits here with its slot still held.
                let _publication = worker.native.publication.lock().await;
                let mut slot = Some(slot);
                let outcome = match result {
                    Ok(Completion::Ready(output)) => Ok(output),
                    #[cfg(windows)]
                    Ok(Completion::Saving(save)) => {
                        drop(slot.take());
                        mark(&job.id, Phase::SlotReleased);
                        drop(ticket.take());
                        mark(&job.id, Phase::TicketRetired);
                        save.await
                    }
                    Err(error) => Err(error),
                };
                let phase = if outcome.is_ok() { Phase::WorkerOk } else { Phase::WorkerFailed };
                mark(&job.id, phase);
                let unconfirmed = settle(&worker, &job, outcome, token.is_cancelled()).await;
                mark(&job.id, Phase::SettleEnd);
                // A detached save has no worker or GPU cleanup rights.
                if let Some(_slot) = slot {
                    let idle = !unconfirmed && worker.native.worker.lock().await.is_none();
                    if unconfirmed {
                        eprintln!("native worker settle unconfirmed; releasing slot for retry");
                        worker.native.gpu_owned.store(false, Ordering::SeqCst);
                    } else if idle {
                        if let Err(err) = worker.native.retire_standby().await {
                            eprintln!("native standby retire failed: {}", err.code);
                        }
                        worker.native.gpu_owned.store(false, Ordering::SeqCst);
                    }
                    Some(Phase::SlotReleased)
                } else {
                    None
                }
            }
            Err(error) => {
                mark(&job.id, Phase::AcquireFailed);
                settle(&worker, &job, Err(error), token.is_cancelled()).await;
                mark(&job.id, Phase::SettleEnd);
                None
            }
        };
        // The semaphore permit has now actually dropped or been forgotten.
        if let Some(phase) = slot_end {
            mark(&job.id, phase);
        }
        if let Some(ticket) = ticket {
            drop(ticket);
            mark(&job.id, Phase::TicketRetired);
        }
        worker.native.tokens.lock().await.remove(&job.id);
    });
}
async fn settle(
    inner: &Arc<Inner>,
    job: &Arc<Job>,
    outcome: Result<Output>,
    token_cancelled: bool,
) -> bool {
    job.state.lock().await.preview = None;
    // Queued cancellation and early failures never reach the private-file copy.
    // Historical jobs retain recipes/results, not their admitted image buffers.
    if let Execution::Native(plan) = &job.execution {
        plan.init_image.lock().unwrap().take();
        plan.reference_images.lock().unwrap().clear();
        plan.last_frame.lock().unwrap().take();
        plan.driving_media.lock().unwrap().take();
        plan.mask_image.lock().unwrap().take();
        plan.pen_lines.lock().unwrap().take();
        plan.sketch_image.lock().unwrap().take();
    }
    let error = match outcome {
        Ok(output) => {
            jobs::succeed(inner, job, output).await;
            // Cancellation can win between worker completion and publication.
            // succeed intentionally refuses publication in cancelling state.
            if job.state.lock().await.status == "cancelling" {
                // run already received ready; publication cancellation cannot
                // make its clean resident model unsafe for the next request.
                cancelled(job).await;
                if let Some(archive) = inner.archive_for(job) {
                    archive.finish(job, "cancelled", None, None).await;
                }
            }
            return false;
        }
        Err(error) => error,
    };
    let unconfirmed = error.code == "TERMINATION_UNCONFIRMED";
    let mut state = job.state.lock().await;
    if unconfirmed {
        state.status = "failed".into();
        state.unknown = true;
        state.settled = false;
        state.code = Some(error.code);
        state.error = Some(error.message);
    } else {
        // Decide under the same lock as cancel, including cancellation
        // accepted before a process/token was registered.
        if token_cancelled || state.status == "cancelling" {
            state.status = "cancelled".into();
        } else {
            state.status = "failed".into();
            state.code = Some(error.code);
            state.error = Some(error.message);
        }
        state.unknown = false;
        state.settled = true;
        state.finished = Some(now());
        state.permit.take();
    }
    let archive_status = if inner.cancel.is_cancelled() {
        "interrupted"
    } else {
        &state.status
    }
    .to_owned();
    let archive_error = state.error.clone();
    let archive_code = state.code.clone();
    drop(state);
    job.notify.notify_waiters();
    job.bump_events();
    jobs::notify_settled(job);
    if let Some(archive) = inner.archive_for(job) {
        archive
            .finish(
                job,
                &archive_status,
                archive_error.as_deref(),
                archive_code.as_deref(),
            )
            .await;
    }
    unconfirmed
}
async fn cancelled(job: &Job) {
    let mut state = job.state.lock().await;
    if terminal(&state.status) {
        return;
    }
    state.status = "cancelled".into();
    state.settled = true;
    state.unknown = false;
    state.finished = Some(now());
    state.permit.take();
    drop(state);
    job.notify.notify_waiters();
    job.bump_events();
    jobs::notify_settled(job);
}
pub(super) async fn cancel(inner: Arc<Inner>, job: Arc<Job>) -> Result<()> {
    let _collection = job.collection.lock().await;
    let mut state = job.state.lock().await;
    if state.status == "succeeded" && state.result_sha256.is_some() {
        return Ok(());
    }
    if state.status == "succeeded" && state.collection_pending {
        state.status = "cancelled".into();
        drop(state);
        jobs::discard_output(&job).await;
        snapshots::remove(&inner, &job.id).await;
        job.notify.notify_waiters();
    job.bump_events();
        jobs::notify_settled(&job);
        return Ok(());
    }
    if !terminal(&state.status) {
        state.status = "cancelling".into();
        if let Some(token) = inner.native.tokens.lock().await.get(&job.id) {
            token.cancel();
        }
    }
    Ok(())
}
fn protocol_error() -> ApiError {
    ApiError::new(502, "NATIVE_PROTOCOL_ERROR", "独立推理协议或结果无效")
}

mod execution {
    //! Bounded execution observations from the Python Anima worker.
    use super::*;

    fn timings(source: &Value, names: &[&str]) -> Option<Value> {
        let mut result = json!({});
        source.as_object()?;
        for name in names {
            if let Some(seconds) = source.get(*name) {
                result[*name] = json!(
                    seconds
                        .as_f64()
                        .filter(|n| n.is_finite() && (0.0..=86_400.0).contains(n))?
                );
            }
        }
        Some(result)
    }

    pub(super) fn anima(source: &Value) -> Option<Value> {
        if source["schemaVersion"] != 1
            || source["timingMode"] != "cpu-wall-no-extra-sync"
            || source["timingsAreAdditive"] != false
        {
            return None;
        }
        let mut cache = json!({});
        for (key, limit) in [
            ("hits", 40_000),
            ("misses", 40_000),
            ("bytes", 16 * 1024 * 1024),
        ] {
            cache[key] = json!(source["ropeCache"][key].as_u64().filter(|n| *n <= limit)?);
        }
        let mut compilation = json!({"leafOffload":source["compile"]["leafOffload"].as_bool()?});
        for (key, limit) in [("compiledBlockCalls", 1_000_000), ("recompileSkips", 80)] {
            compilation[key] = json!(source["compile"][key].as_u64().filter(|n| *n <= limit)?);
        }
        let failures = source["compile"]["failures"].as_array()?;
        if failures.len() > 8
            || failures.iter().any(|v| {
                !matches!(
                    v.as_str(),
                    Some(
                        "TorchDynamoException"
                            | "BackendCompilerFailed"
                            | "ConstraintViolationError"
                            | "Unsupported"
                            | "InternalTorchDynamoError"
                            | "UserError"
                            | "RecompileLimitExceeded"
                            | "CompilerError"
                    )
                )
            })
        {
            return None;
        }
        compilation["failures"] = json!(failures);
        let kernel = match source["kernelBackend"].as_str() {
            Some("pytorch" | "triton-cosmos-v1" | "rocm-bounded-sdpa")
                if source["kernelScope"] == "configured" => {
                source["kernelBackend"].clone()
            }
            None => json!("unverified"),
            _ => return None,
        };
        let mut result = json!({"schemaVersion":1,"timingMode":"cpu-wall-no-extra-sync","timingsAreAdditive":false,
            "timings":timings(&source["timings"], &["encoding", "sampling", "decoding"])?,
            "ropeCache":cache,"compile":compilation,"kernelBackend":kernel,"kernelScope":"configured"});
        for key in ["rocmFusedQkCalls", "cudaRopeCalls", "cudaRmsRopeCalls"] {
            if let Some(value) = source.get(key) {
                let calls = value.as_u64().filter(|n| *n <= 1_000_000)?;
                result[key] = json!(calls);
            }
        }
        if let Some(cache) = source.get("crossAttentionCache") {
            let hits = cache["hits"].as_u64().filter(|n| *n <= 1_000_000)?;
            let peak_bytes = cache["peakBytes"]
                .as_u64()
                .filter(|n| *n <= 256 * 1024 * 1024)?;
            result["crossAttentionCache"] = json!({"hits":hits,"peakBytes":peak_bytes});
        }
        Some(result)
    }

    pub(super) fn qwen_prefix(source: &Value) -> Option<Value> {
        if source["schemaVersion"] != 1 || source["policy"] != "budgeted-lossless-v1" {
            return None;
        }
        let mut result = json!({"schemaVersion":1,"policy":"budgeted-lossless-v1",
            "pinFallback":source["pinFallback"].as_bool()?});
        for (key, limit) in [
            ("gpuLayers", 128_u64),
            ("cpuLayers", 128),
            ("gpuBytes", 1 << 36),
            ("cpuBytes", 1 << 36),
            ("pinnedBytes", 512 * 1024 * 1024),
            ("stagingBytes", 512 * 1024 * 1024),
            ("asyncLoads", 100_000),
            ("prefetchLoads", 100_000),
            ("prefetchHits", 100_000),
            ("synchronousLoads", 100_000),
        ] {
            result[key] = json!(source[key].as_u64().filter(|n| *n <= limit)?);
        }
        for key in ["targetOnlyPasses", "referenceLatentHits"] {
            if let Some(count) = source[key].as_u64().filter(|n| *n <= 1000) {
                result[key] = json!(count);
            }
        }
        for key in ["promotedWeightBytes", "fileBackedBytes"] {
            if let Some(bytes) = source[key].as_u64().filter(|n| *n <= 1 << 36) {
                result[key] = json!(bytes);
            }
        }
        Some(result)
    }
}

mod results {
    //! Retain validated native PNGs on disk using the existing job result lifecycle.
    use super::*;
    use std::{collections::HashSet, path::Path};

    pub(in crate::generation) async fn stage_buffered_recovery(
        inner: &Inner, job: &Job, bytes: u64,
    ) -> Result<PathBuf> {
        let directory = inner.config.outputs_root().join("anima");
        tokio::fs::create_dir_all(&directory).await?;
        let root = tokio::fs::canonicalize(directory).await?;
        let path = root.join(format!("native-{}.png", job.id));
        recovery::stage_buffered(job, &path, bytes).await?;
        Ok(path)
    }

    pub(in crate::generation) async fn publish_buffered(
        inner: &Inner, job: &Job, bytes: Arc<Vec<u8>>, mime: String,
    ) -> Result<Output> {
        mark(&job.id, Phase::RecoveryFileBegin);
        let length = bytes.len() as u64;
        let path = stage_buffered_recovery(inner, job, length).await?;
        let destination = path.clone();
        let published = tokio::task::spawn_blocking(move || -> Result<()> {
            use std::io::Write;
            let mut image = tempfile::NamedTempFile::new_in(destination.parent().unwrap())?;
            image.write_all(&bytes)?;
            image.as_file().sync_all()?;
            image.persist_noclobber(destination).map_err(|error| ApiError::from(error.error))?;
            Ok(())
        }).await.map_err(|_| protocol_error())?;
        if published.is_err() {
            recovery::forget(&path).await;
        }
        published?;
        mark(&job.id, Phase::RecoveryFileReady);
        Ok(Output::File { path, mime, bytes: length })
    }

    pub(super) async fn publish(
        inner: &Inner,
        job: &Job,
        source: &Path,
        bytes: u64,
        cancel: &CancellationToken,
    ) -> Result<Output> {
        // A file-producing job can follow a buffered image whose save is
        // still in flight. Keep recovery and final renames in dispatch order.
        let _publication = inner.native.publication.lock().await;
        mark(&job.id, Phase::GenerationFileBegin);
        let video = job.input["mediaKind"] == "video";
        let directory = inner.config.outputs_root().join(if video {
            "video"
        } else {
            "anima"
        });
        tokio::fs::create_dir_all(&directory).await?;
        let root = tokio::fs::canonicalize(&directory).await?;
        let path = root.join(format!(
            "native-{}.{}",
            job.id,
            if video { "mp4" } else { "png" }
        ));
        if cancel.is_cancelled() {
            return Err(ApiError::new(499, "ABORT_ERR", "独立推理已取消"));
        }
        recovery::stage(job, &path, bytes).await?;
        // No await between publication and handing ownership to settle/succeed.
        // TempPath and the caller's TempDir clean up an unsuccessful publication;
        // the job removes a collected/discarded file on cancellation, expiry or close.
        let published = (|| -> Result<()> {
            let lineart = manga::Publication::stage(job, source, &path)?;
            tempfile::TempPath::try_from_path(source)?
                .persist_noclobber(&path)
                .map_err(|error| ApiError::from(error.error))?;
            lineart.commit();
            Ok(())
        })();
        if published.is_err() {
            recovery::forget(&path).await;
        }
        published?;
        mark(&job.id, Phase::GenerationFileReady);
        Ok(Output::File {
            path,
            mime: if video { "video/mp4" } else { "image/png" }.into(),
            bytes,
        })
    }

    // A killed process cannot run job cleanup. Reuse the existing maintenance tick
    // for expired native-only files; never sweep Comfy outputs or live job results.
    pub(in crate::generation) async fn prune(inner: &Inner) {
        // Retire prior native results even when the next session selects ComfyUI.
        if !matches!(inner.scope, Scope::Images | Scope::Video) {
            return;
        }
        let video = matches!(inner.scope, Scope::Video);
        let directory = inner.config.outputs_root().join(if video {
            "video"
        } else {
            "anima"
        });
        if !snapshots::safe_directory(&directory).await {
            return;
        }
        let live: HashSet<_> = inner.state.lock().await.jobs.keys().cloned().collect();
        let cancel = inner.cancel.clone();
        let _ = tokio::task::spawn_blocking(move || {
            let Ok(entries) = std::fs::read_dir(directory) else {
                return;
            };
            for entry in entries.flatten() {
                if cancel.is_cancelled() {
                    break;
                }
                let name = entry.file_name();
                let Some(id) = name
                    .to_str()
                    .and_then(|name| name.strip_prefix("native-"))
                    .and_then(|name| name.strip_suffix(if video { ".mp4" } else { ".png" }))
                    .map(|id| {
                        if video {
                            id
                        } else {
                            id.strip_suffix("-lineart").unwrap_or(id)
                        }
                    })
                    .filter(|id| {
                        id.len() == 32
                            && id
                                .bytes()
                                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                    })
                else {
                    continue;
                };
                if live.contains(id) {
                    continue;
                }
                // An unreadable/present recovery owner also blocks age-based
                // deletion, including a manga sidecar and pre-restart results.
                let owner = entry.path().with_file_name(format!("native-{id}.json"));
                if !matches!(std::fs::symlink_metadata(owner), Err(error) if error.kind() == std::io::ErrorKind::NotFound) {
                    continue;
                }
                let Ok(metadata) = std::fs::symlink_metadata(entry.path()) else {
                    continue;
                };
                if metadata.is_file()
                    && !metadata.file_type().is_symlink()
                    && metadata
                        .modified()
                        .ok()
                        .and_then(|at| at.elapsed().ok())
                        .is_some_and(|age| age >= Duration::from_secs(30 * 60))
                {
                    let _ = std::fs::remove_file(entry.path());
                }
            }
        })
        .await;
    }
}

pub use huiyu_media::resources;

#[cfg(test)]
mod moss_vram_usage_tests {
    use super::*;

    #[test]
    fn resident_gpu_ownership_alone_does_not_mark_moss_gpu_busy() {
        let temp = std::env::temp_dir().join(format!("huiyu-moss-usage-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&temp);
        let engine = Engine::open(&temp).expect("open native engine");
        engine.gpu_owned.store(true, Ordering::SeqCst);
        let usage = engine.moss_vram_usage();
        assert!(!usage.gpu_busy, "idle resident model must not report gpu_busy");
        let _ = std::fs::remove_dir_all(&temp);
    }
}
