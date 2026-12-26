mod comfy;
mod constants;
use huiyu_media::decoder;
mod http;
mod jobs;
pub mod native;
mod output;
mod plan;
mod probe;
pub mod receipts;
mod recovery;
pub mod remote_images;
mod resources;
mod service;
mod snapshots;
mod transport;
mod types;
mod validation;
mod video_output;
mod workflow;

use crate::{
    error::{ApiError, Result},
    execution::{ExecutionHooks, Observation, Output},
    upstream::LocalUpstream,
};
pub use http::{RateLimit, limit_request, owner as request_owner};
pub use jobs::PreviewStream;
use plan::Execution;
pub use plan::{ComfyPlan, MediaKind};
pub use recovery::{RecoveryTask, webui_retired};
pub use resources::{super_res, super_res_name};
use serde_json::{Value, json};
pub use snapshots::write as write_job_record;
use std::{
    collections::HashMap,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicI64, Ordering},
    },
    time::{Duration, Instant},
};
use tokio::sync::{Mutex, Notify, OnceCell, OwnedSemaphorePermit, Semaphore};
use tokio_util::{sync::CancellationToken, task::TaskTracker};
pub use types::Config;
use types::Input;
pub use validation::truthy;

/// Prepared owns admission capacity and the validated execution input. Its public
/// JSON is a detached ledger copy; changing it cannot change an admitted request.
pub struct Prepared {
    pub input: Value,
    execution: Execution,
    permit: OwnedSemaphorePermit,
    gpu: Option<native::ComfyLease>,
}
impl Prepared {
    pub fn provider(&self) -> &'static str {
        self.execution.provider()
    }
}

#[derive(Clone)]
pub struct Service {
    inner: Arc<Inner>,
    _life: Arc<Life>,
}
pub type GenerationService = Service;
#[derive(Clone)]
pub struct NativeBootstrap {
    engine: Arc<native::Engine>,
    settings: native::Settings,
}
pub fn router<S: Clone + Send + Sync + 'static>(
    service: Arc<GenerationService>,
    host: Arc<huiyu_storage::authority::HostAuthority>,
) -> axum::Router<S> {
    http::router(service).with_state(host)
}
struct Life {
    cancel: CancellationToken,
}
impl Drop for Life {
    fn drop(&mut self) {
        self.cancel.cancel();
    }
}

pub use huiyu_core::runtime_ports::InferenceControl;

/// Immutable dependencies, selected once per scope at startup. A running
/// generation service never needs a second pass through the HTTP router.
#[derive(Clone, Default)]
pub struct RuntimePorts {
    pub control: Option<Arc<dyn InferenceControl>>,
    pub speculative: Option<Arc<huiyu_core::speculative::SpeculativeCoordinator>>,
}

impl Inner {
    fn control(&self) -> Option<Arc<dyn InferenceControl>> {
        self.ports.control.clone()
    }
}

/// Unpublished image scope. Its independent GPU gate can be used to construct
/// the supervisor before the scope takes a reference to that supervisor.
pub struct ScopeBuilder(Inner);
impl ScopeBuilder {
    pub fn drawing_gpu(&self) -> native::DrawingGpu {
        native::DrawingGpu::from_scope(&self.0)
    }

    pub fn native_settings(&self) -> native::Settings {
        let mut settings = self.0.native_settings.clone();
        settings.refresh_missing_worker(&self.0.config.ai_workspace_root);
        settings
    }

    pub fn finish(mut self, ports: RuntimePorts) -> Service {
        self.0.ports = ports;
        let _life = Arc::new(Life { cancel: self.0.cancel.clone() });
        Service { inner: Arc::new(self.0), _life }
    }
}

struct Inner {
    ports: RuntimePorts,
    native: Arc<native::Engine>,
    native_images: bool,
    native_settings: native::Settings,
    remote_images: Option<Arc<remote_images::Store>>,
    scope: Scope,
    config: Config,
    transport: LocalUpstream,
    decoder: decoder::Decoder,
    cancel: CancellationToken,
    closed: Arc<AtomicBool>,
    admission: Arc<Semaphore>,
    state: Mutex<State>,
    tasks: TaskTracker,
    initialized: OnceCell<Initialized>,
}
#[derive(Clone, Copy)]
enum Scope {
    Wai,
    Images,
    Video,
}
impl Scope {
    fn capacity(self) -> usize {
        match self {
            Self::Wai | Self::Images => constants::MAX_PENDING,
            Self::Video => 2,
        }
    }
    fn namespace(self) -> &'static str {
        match self {
            Self::Wai => "wai",
            Self::Images => "anima",
            Self::Video => "video",
        }
    }
    fn client(self) -> &'static str {
        match self {
            Self::Wai => "sd",
            Self::Images => "anima",
            Self::Video => "video",
        }
    }
}
struct Initialized {
    client_id: String,
    session_id: String,
    progress: std::sync::Mutex<Option<crate::upstream::progress::ProgressMonitor>>,
}
#[derive(Default)]
struct State {
    jobs: HashMap<String, Arc<Job>>,
    lost: HashMap<String, Lost>,
}
struct Job {
    id: String,
    owner: String,
    input: Arc<Value>,
    execution: Execution,
    provider: &'static str,
    created: i64,
    started_at: AtomicI64,
    state: Mutex<JobState>,
    collection: Mutex<()>,
    notify: Notify,
    events: tokio::sync::watch::Sender<u64>,
    hooks: Option<Arc<dyn ExecutionHooks>>,
}
impl Job {
    pub fn bump_events(&self) {
        self.events.send_modify(|rev| *rev = rev.wrapping_add(1));
    }
}
struct Lost {
    owner: String,
    family: Option<String>,
}
pub struct PreviewPayload {
    pub content_type: &'static str,
    pub bytes: axum::body::Bytes,
    pub width: u32,
    pub height: u32,
    pub final_frame: bool,
}

struct CachedRgbaPreview {
    version: String,
    width: u32,
    height: u32,
    bytes: axum::body::Bytes,
    final_frame: bool,
    jpeg: std::sync::OnceLock<Option<axum::body::Bytes>>,
    data_url: std::sync::OnceLock<Option<String>>,
}

struct CachedJpegPreview {
    version: String,
    bytes: axum::body::Bytes,
    data_url: std::sync::OnceLock<String>,
}

#[derive(Clone)]
enum SamplerPreview {
    Inline(String),
    Jpeg(Arc<CachedJpegPreview>),
    Rgba(Arc<CachedRgbaPreview>),
}

impl SamplerPreview {
    fn jpeg(version: String, bytes: axum::body::Bytes) -> Self {
        Self::Jpeg(Arc::new(CachedJpegPreview {
            version,
            bytes,
            data_url: std::sync::OnceLock::new(),
        }))
    }

    fn rgba(
        version: String,
        width: u32,
        height: u32,
        bytes: axum::body::Bytes,
        final_frame: bool,
    ) -> Self {
        Self::Rgba(Arc::new(CachedRgbaPreview {
            version,
            width,
            height,
            bytes,
            final_frame,
            jpeg: std::sync::OnceLock::new(),
            data_url: std::sync::OnceLock::new(),
        }))
    }
}

pub enum PreviewMode<'a> {
    Inline,
    Version,
    /// Workspace lists never copy legacy inline pictures; only binary versions.
    ListVersion,
    Frame {
        version: &'a str,
        prefer_rgba: bool,
        out: &'a mut Option<PreviewPayload>,
    },
}

pub fn preview_response(frame: Option<PreviewPayload>) -> axum::response::Response {
    use axum::{
        http::{HeaderMap, HeaderName, HeaderValue, StatusCode},
        response::IntoResponse,
    };
    let Some(frame) = frame else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let mut headers = HeaderMap::new();
    headers.insert(
        axum::http::header::CONTENT_TYPE,
        HeaderValue::from_static(frame.content_type),
    );
    headers.insert(
        axum::http::header::CACHE_CONTROL,
        HeaderValue::from_static("no-store"),
    );
    headers.insert(
        HeaderName::from_static("x-content-type-options"),
        HeaderValue::from_static("nosniff"),
    );
    if frame.content_type == "application/vnd.huiyu.rgba8" && frame.width > 0 && frame.height > 0 {
        if let Ok(v) = HeaderValue::from_str(&frame.width.to_string()) {
            headers.insert(HeaderName::from_static("x-preview-width"), v);
        }
        if let Ok(v) = HeaderValue::from_str(&frame.height.to_string()) {
            headers.insert(HeaderName::from_static("x-preview-height"), v);
        }
        if let Ok(v) = HeaderValue::from_str(&frame.width.saturating_mul(4).to_string()) {
            headers.insert(HeaderName::from_static("x-preview-stride"), v);
        }
    }
    if frame.final_frame {
        headers.insert(
            HeaderName::from_static("x-preview-final"),
            HeaderValue::from_static("1"),
        );
    }
    (headers, frame.bytes).into_response()
}

struct JobState {
    collection_pending: bool,
    status: String,
    result: Option<Output>,
    result_sha256: Option<String>,
    error: Option<String>,
    code: Option<String>,
    metadata: Arc<Value>,
    upstream_id: String,
    progress: Option<f64>,
    preview: Option<SamplerPreview>,
    current_node: Option<String>,
    progress_text: String,
    history_urgent: bool,
    history_finishing: Option<tokio::time::Instant>,
    progress_live: bool,
    execution_started: bool,
    finished: Option<i64>,
    settled: bool,
    unknown: bool,
    observed: bool,
    interrupt_pending: bool,
    cancel_acknowledged: bool,
    cancel_deadline: Option<Instant>,
    cancel_checks: u8,
    permit: Option<OwnedSemaphorePermit>,
    gpu: Option<native::ComfyLease>,
}
impl JobState {
    fn release_capacity(&mut self) {
        self.permit.take();
        self.gpu.take();
    }
}

pub struct JobEvents {
    job: Arc<Job>,
    rx: tokio::sync::watch::Receiver<u64>,
}
impl JobEvents {
    pub async fn snapshot(&self, mode: PreviewMode<'_>) -> Result<Value> {
        jobs::snapshot(&self.job, mode).await
    }
    pub async fn changed(&mut self) -> bool {
        self.rx.changed().await.is_ok()
    }
}

impl Inner {
    pub(super) fn speculative_coordinator(
        &self,
    ) -> Option<Arc<crate::speculative::SpeculativeCoordinator>> {
        self.ports.speculative.clone()
    }
}

impl Service {
    pub fn comfy_start_available(&self) -> bool {
        self.inner.control()
            .is_some_and(|control| control.comfy_start_available())
    }
    pub fn native_settings(&self) -> Result<native::Settings> {
        let mut settings = self.inner.native_settings.clone();
        settings.refresh_missing_worker(&self.inner.config.ai_workspace_root);
        Ok(settings)
    }
    pub fn native_engine(&self) -> Arc<native::Engine> {
        self.inner.native.clone()
    }
    pub fn native_bootstrap(&self) -> NativeBootstrap {
        NativeBootstrap {
            engine: self.inner.native.clone(),
            settings: self.inner.native_settings.clone(),
        }
    }
    pub fn native_enabled(&self) -> bool {
        self.inner.native_settings.engine == "native"
    }
    pub fn new(
        config: Config,
        transport: LocalUpstream,
        shutdown: CancellationToken,
        native: NativeBootstrap,
    ) -> Result<Self> {
        Self::with_ports(config, transport, shutdown, native, RuntimePorts::default())
    }

    pub fn with_ports(
        config: Config,
        transport: LocalUpstream,
        shutdown: CancellationToken,
        native: NativeBootstrap,
        ports: RuntimePorts,
    ) -> Result<Self> {
        Ok(Self::with_scope(config, transport, shutdown, Scope::Wai, Some(native))?.finish(ports))
    }
    fn with_scope(
        config: Config,
        transport: LocalUpstream,
        shutdown: CancellationToken,
        scope: Scope,
        native: Option<NativeBootstrap>,
    ) -> Result<ScopeBuilder> {
        crate::upstream::local_url(&config.comfy_host)?;
        let cancel = shutdown.child_token();
        let NativeBootstrap {
            engine,
            settings: mut native_settings,
        } = match native {
            Some(snapshot) => snapshot,
            None => NativeBootstrap {
                settings: native::load(&config)?,
                engine: native::Engine::open(&config.runtime_root)?,
            },
        };
        if matches!(scope, Scope::Video) {
            native_settings.engine = native_settings.video_engine().to_owned();
        }
        Ok(ScopeBuilder(Inner {
            ports: RuntimePorts::default(),
            native: engine,
            native_images: matches!(scope, Scope::Images | Scope::Video)
                && native_settings.engine == "native",
            remote_images: (matches!(scope, Scope::Images) && native_settings.engine == "native")
                .then(|| {
                    let owner_key = if native_settings.remote_key.len() == 64
                        && native_settings
                            .remote_key
                            .bytes()
                            .all(|b| b.is_ascii_hexdigit())
                    {
                        native_settings.remote_key.as_str()
                    } else {
                        remote_images::LOCAL_OWNER_KEY
                    };
                    Arc::new(remote_images::Store::new(
                        config.runtime_root.clone(),
                        config.outputs_root(),
                        owner_key,
                    ))
                }),
            native_settings,
            scope,
            config,
            transport,
            decoder: decoder::Decoder::default(),
            cancel: cancel.clone(),
            closed: Arc::new(AtomicBool::new(false)),
            admission: Arc::new(Semaphore::new(scope.capacity())),
            state: Mutex::new(State::default()),
            tasks: TaskTracker::new(),
            initialized: OnceCell::new(),
        }))
    }
    pub async fn submit(
        self: Arc<Self>,
        prepared: Prepared,
        owner: String,
        hooks: Option<Arc<dyn ExecutionHooks>>,
    ) -> Result<Value> {
        if self.inner.closed.load(Ordering::Relaxed) {
            return Err(closed());
        }
        let (reply, result) = tokio::sync::oneshot::channel();
        let inner = self.inner.clone();
        self.inner.tasks.spawn(async move {
            let value = service::submit(inner, prepared, owner, hooks).await;
            let _ = reply.send(value);
        });
        result.await.map_err(|_| {
            ApiError::new(
                503,
                "GENERATION_SUBMIT_UNKNOWN",
                "生成提交结果未知，请通过任务标识查询",
            )
        })?
    }
    pub async fn get_status(&self) -> Result<Value> {
        service::status(self.inner.clone()).await
    }
    pub async fn get_job(&self, id: &str, owner: &str) -> Result<Value> {
        let job = jobs::find(&self.inner, id, owner, false).await?;
        jobs::public(&job).await
    }
    pub async fn image_job(&self, id: &str, owner: &str, family: &str) -> Result<Value> {
        self.image_view(id, owner, family, Some(PreviewMode::Inline)).await
    }
    pub async fn image_job_preview_version(&self, id: &str, owner: &str, family: &str) -> Result<Value> {
        self.image_view(id, owner, family, Some(PreviewMode::Version)).await
    }
    /// The transport only needs the scoped delivery receipt, not the recipe
    /// or latest sampler preview.
    pub async fn image_delivery(&self, id: &str, owner: &str, family: &str) -> Result<Value> {
        self.image_view(id, owner, family, None).await
    }
    async fn image_view(&self, id: &str, owner: &str, family: &str, preview: Option<PreviewMode<'_>>) -> Result<Value> {
        match jobs::find_scoped(&self.inner, id, owner, false, Some(family)).await {
            Ok(job) => match preview {
                Some(mode) => jobs::snapshot(&job, mode).await,
                None => Ok(jobs::delivery(&job).await),
            },
            Err(error) if matches!(error.status.as_u16(), 404 | 410) => {
                match self.remote_store().filter(|store| store.owner == owner) {
                    Some(store) if preview.is_some() => store.get(id, family).await?.ok_or(error),
                    Some(store) => store.delivery(id, family).await?.ok_or(error),
                    None => Err(error),
                }
            }
            Err(error) => Err(error),
        }
    }
    /// An archived image has no live progress. Use the same principal and
    /// family scoping as the full job snapshot, without an archive read on a miss.
    pub async fn live_progress(
        &self,
        id: &str,
        owner: &str,
        image_family: Option<&str>,
        mode: PreviewMode<'_>,
    ) -> Option<Value> {
        let job = jobs::find_scoped(&self.inner, id, owner, false, image_family)
            .await
            .ok()?;
        jobs::live_progress(&job, image_family.is_none(), mode).await
    }
    pub async fn subscribe_image_job(
        &self,
        id: &str,
        owner: &str,
        family: &str,
    ) -> Result<JobEvents> {
        let job = jobs::find_scoped(&self.inner, id, owner, false, Some(family)).await?;
        let rx = job.events.subscribe();
        Ok(JobEvents { job, rx })
    }
    pub async fn image_delivery_batch(
        &self,
        items: &[(String, String)],
        owner: &str,
    ) -> Result<HashMap<(String, String), Result<Value>>> {
        let mut results = HashMap::with_capacity(items.len());
        let mut misses: Vec<(String, String, ApiError)> = Vec::new();
        for (id, family) in items {
            match jobs::find_scoped(&self.inner, id, owner, false, Some(family)).await {
                Ok(job) => {
                    results.insert(
                        (id.clone(), family.clone()),
                        Ok(jobs::delivery(&job).await),
                    );
                }
                Err(error) if matches!(error.status.as_u16(), 404 | 410) => {
                    misses.push((id.clone(), family.clone(), error));
                }
                Err(error) => {
                    results.insert((id.clone(), family.clone()), Err(error));
                }
            }
        }
        if !misses.is_empty() {
            let store = self.remote_store().filter(|store| store.owner == owner);
            let mut stored = if let Some(store) = store {
                let pairs = misses
                    .iter()
                    .map(|(id, family, _)| (id.clone(), family.clone()))
                    .collect();
                store.get_delivery_batch(pairs).await?
            } else {
                HashMap::new()
            };
            for (id, family, error) in misses {
                let key = (id, family);
                let delivery = stored.remove(&key).ok_or(error);
                results.insert(key, delivery);
            }
        }
        Ok(results)
    }
    pub async fn wait_image_completion(
        &self,
        id: &str,
        owner: &str,
        family: &str,
        wait: Duration,
    ) -> Result<bool> {
        let job = match jobs::find_scoped(&self.inner, id, owner, false, Some(family)).await {
            Ok(job) => job,
            Err(error) if matches!(error.status.as_u16(), 404 | 410) => {
                let Some(store) = self.remote_store().filter(|store| store.owner == owner) else {
                    return Err(error);
                };
                return store
                    .get(id, family)
                    .await?
                    .map(|job| job["upstreamSettled"] == true || job["unknown"] == true)
                    .ok_or(error);
            }
            Err(error) => return Err(error),
        };
        if job.provider != "native" {
            return Err(ApiError::new(404, "JOB_NOT_FOUND", "生成任务不存在"));
        }
        let completion = async {
            loop {
                let notified = job.notify.notified();
                tokio::pin!(notified);
                // Register before the snapshot so completion cannot fall between
                // the observation and the wait.
                notified.as_mut().enable();
                {
                    let state = job.state.lock().await;
                    if state.unknown || (state.settled && !state.collection_pending) {
                        return;
                    }
                }
                notified.await;
            }
        };
        tokio::select! {
            _ = self.inner.cancel.cancelled() => Err(closed()),
            result = tokio::time::timeout(wait, completion) => Ok(result.is_ok()),
        }
    }
    pub async fn query(&self, id: &str, owner: &str) -> Result<Observation> {
        jobs::observe(&self.inner, id, owner).await
    }
    pub async fn result(&self, id: &str, owner: &str) -> Result<Output> {
        jobs::result(&self.inner, id, owner, None).await
    }
    pub async fn image_result(&self, id: &str, owner: &str, family: &str) -> Result<Output> {
        match jobs::result(&self.inner, id, owner, Some(family)).await {
            Err(error) if matches!(error.status.as_u16(), 404 | 410) => {
                match self.remote_store().filter(|store| store.owner == owner) {
                    Some(store) => store.result(id, family).await?.ok_or(error),
                    None => Err(error),
                }
            }
            result => result,
        }
    }
    pub fn remote_store(&self) -> Option<&Arc<remote_images::Store>> {
        self.inner.remote_images.as_ref()
    }
    pub async fn cancel(&self, id: &str, owner: &str) -> Result<Value> {
        let job = jobs::find(&self.inner, id, owner, false).await?;
        if job.provider == "native" {
            native::cancel(self.inner.clone(), job.clone()).await?;
        } else {
            comfy::cancel(self.inner.clone(), job.clone()).await?;
        }
        jobs::public(&job).await
    }
    pub async fn close(&self) {
        service::close(self.inner.clone()).await;
    }
}
impl Inner {
    fn archive_for(&self, job: &Job) -> Option<&Arc<remote_images::Store>> {
        self.remote_images.as_ref().filter(|store| {
            job.provider == "native"
                && store.owner == job.owner
                && job.input["family"]
                    .as_str()
                    .and_then(remote_images::image_route)
                    .is_some()
        })
    }
}
pub fn estimated_video_progress(elapsed_seconds: f64, estimated_seconds: f64) -> f64 {
    (elapsed_seconds / estimated_seconds).clamp(0.02, 0.9)
}

pub fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}
fn terminal(status: &str) -> bool {
    matches!(status, "succeeded" | "failed" | "cancelled")
}
use decoder::closed;
