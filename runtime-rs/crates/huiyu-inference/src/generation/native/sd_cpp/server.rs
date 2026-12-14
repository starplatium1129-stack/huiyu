//! Resident worker lifecycle, memory policy, and sd-server HTTP protocol.

use super::super::{Engine, Job, RunFiles, adapters, output, protocol_error};
#[cfg(windows)]
use super::{ada, anima_convrot};
use super::{moss_memory::MossMemory, release_upscaler, set_stage};
use super::leases::{
    FileLease, LoraIdentity, WeightIdentity, acquire_file_lease, invalid_lora, stage_loras,
    verify_components, verify_runtime_dir, verify_unlocked_leases,
};
use super::media::encode_preview_jpeg;
use crate::{
    error::{ApiError, Result},
    processes::OwnedProcess,
};
use regex::Regex;
use serde_json::Value;
use std::{
    collections::{BTreeMap, HashMap},
    fs::File,
    io::{Read, Seek, SeekFrom, Write},
    net::TcpListener,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, LazyLock, atomic::Ordering},
    time::{Duration, Instant},
};
use tokio_util::sync::CancellationToken;

const MAX_HTTP_RESPONSE_BYTES: usize = 128 * 1024 * 1024;
pub(super) const SYNC_JSON_LIMIT: usize = 256 * 1024;
const LOW_COMMIT_THRESHOLD: u64 = 512 * 1024 * 1024;
pub(super) const CONDITIONING_CACHE_SIZE: usize = 32;
const WAN_CONDITIONING_CACHE_SIZE: usize = 8;

pub(super) static OOM_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)out of (?:device |host )?memory|cudaErrorMemoryAllocation|failed to allocate|ctx->mem_buffer != NULL|std::bad_alloc|not enough (?:memory|space).*allocat|paging file is too small|cudaMalloc[^\r\n]*failed[^\r\n]*(?:memory|allocat)|graph allocation failed|execution engine cannot make enough memory available|available under current VRAM limits",
    )
    .expect("valid oom regex")
});
static PASS_TIME_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"sampling(\(high noise\))? completed, taking (\d+(?:\.\d+)?)s")
        .expect("valid pass time regex")
});
static VAE_TIME_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(encode|decode)_first_stage completed, taking (\d+(?:\.\d+)?)[ \t]*(ms|s)")
        .expect("valid vae time regex")
});
static LOG_ERROR_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\[E\]|assert|error|fatal|exception|failed|insufficient|exceed|cannot allocat")
        .expect("valid log error regex")
});

#[derive(Clone, Debug, PartialEq, Eq)]
pub(in super::super) struct ServerIdentity {
    pub(super) runner: PathBuf,
    pub(super) backend: String,
    pub(super) model_id: String,
    pub(super) weights: Vec<WeightIdentity>,
    pub(super) budget_gib: u64,
    pub(super) placement: WeightPlacement,
    pub(super) int8_fused: bool,
    pub(super) has_loras: bool,
    pub(super) anima_loras: Vec<LoraIdentity>,
    pub(super) text_encoder_cpu: bool,
}

#[derive(Clone, Copy)]
pub(super) enum PendingHandoff {
    Anima { minimum: u64 },
    Moss,
}

pub(in super::super) struct SdCppServer {
    process: OwnedProcess,
    #[cfg(windows)]
    tree: crate::processes::windows_tree::WorkerTree,
    pub(in super::super) current_temp: Arc<std::sync::Mutex<Option<Arc<RunFiles>>>>,
    leases: Vec<FileLease>,
    directory: tempfile::TempDir,
    pub(super) identity: ServerIdentity,
    pub(super) context_id: String,
    http: Option<HttpClient>,
    #[cfg(windows)]
    pub(super) worker: Option<super::worker::Client>,
    pub(super) loads: u64,
    pub(super) completed: u64,
    pub(super) last_image_at: Option<Instant>,
    pub(super) prewarmed: bool,
    pub(super) conditioning_cache: super::prewarm::ConditioningCacheIndex,
    pub(super) pending_handoff: Option<PendingHandoff>,
    pub(in super::super) idle: CancellationToken,
    pub(in super::super) model: String,
    pub(in super::super) model_loaded: bool,
    pub(super) anima_prepacked: bool,
    pub(super) ada_kernels: bool,
    pub(super) split_kernels: bool,
    pub(super) pid: u32,
}

struct HttpClient {
    port: u16,
    client: reqwest::Client,
    api_key: String,
}

impl SdCppServer {
    pub(in super::super) fn uses_worker(&self) -> bool {
        #[cfg(windows)]
        return self.worker.is_some();
        #[cfg(not(windows))]
        false
    }

    pub(in super::super) fn is_moss(&self) -> bool {
        matches!(
            self.identity.placement,
            WeightPlacement::MossCompact | WeightPlacement::MossStaged | WeightPlacement::MossResident
        ) || adapters::model(&self.identity.model_id)
            .is_some_and(|spec| spec["family"] == "moss-image")
    }

    /// Release GPU weights while keeping the worker process, loaded DLLs, and
    /// host mmap warm for fast cross-model switching.
    pub(in super::super) async fn unload_vram(&mut self) -> bool {
        if self.pending_handoff.is_some() {
            // A worker that has not run a job has no warm weights to park.
            return false;
        }
        #[cfg(windows)]
        if let Some(worker) = self.worker.as_mut() {
            if worker.unload_weights().await.is_ok() {
                self.model_loaded = false;
                self.conditioning_cache.clear();
                return true;
            }
        }
        false
    }

    pub(super) fn probe_conditioning(
        &self,
        lookup: &super::prewarm::ConditioningLookup,
    ) -> super::prewarm::ConditioningCacheProbe {
        self.conditioning_cache.probe(lookup)
    }

    pub(super) fn record_conditioning(&mut self, lookup: &super::prewarm::ConditioningLookup) {
        self.conditioning_cache.record(lookup);
    }

    pub(in super::super) fn exited(&self) -> Result<Option<bool>> {
        self.process.exited()
    }

    fn matches(&self, identity: &ServerIdentity) -> bool {
        self.identity == *identity
            && (self.completed > 0 || self.prewarmed || self.worker_cancelled()
                || matches!(self.pending_handoff, Some(PendingHandoff::Moss)))
            && self.leases.iter().all(FileLease::valid)
    }

    pub(in super::super) fn can_reuse(&self, identity: &ServerIdentity, policy: ReusePolicy) -> bool {
        if let Some(PendingHandoff::Anima { minimum }) = self.pending_handoff {
            // A configured process doesn't have resident weights yet. Preserve
            // foreground's usual fit check, not the loaded-worker reserve check.
            return self.identity == *identity
                && match policy {
                    ReusePolicy::Anima(reserve) => cuda_free_bytes(&identity.backend)
                        .is_none_or(|free| free >= minimum.saturating_add(reserve)),
                    ReusePolicy::Exact => true,
                    ReusePolicy::Moss { .. } => false,
                }
                && self.leases.iter().all(FileLease::valid);
        }
        // MOSS handoff has a configured budget but no weights. The same refit
        // below handles both first use and an expired staged worker.
        let mut effective = identity.clone();
        let permit = match policy {
            ReusePolicy::Exact => return self.matches(identity),
            ReusePolicy::Anima(reserve) if self.identity.placement.resident() =>
                cuda_free_bytes(&identity.backend).is_none_or(|free| free >= reserve),
            ReusePolicy::Anima(_) => true,
            ReusePolicy::Moss { reserve, total } => {
                let available = cuda_free_bytes(&identity.backend);
                let may_have_unloaded = !self.model_loaded
                    || self.identity.placement == WeightPlacement::Disk
                    || self.staged_weights_expired();
                if may_have_unloaded {
                    // The old process can outlive the staged weights. Refit before
                    // reloading into that process with a stale, fixed startup cap.
                    let fitted = MossMemory::fit(identity.placement, identity.budget_gib, total, available, reserve);
                    self.identity.placement == fitted.placement && self.identity.budget_gib == fitted.budget_gib
                } else if self.identity.placement != identity.placement {
                    let estimated = available.map(|free| {
                        let sum = free.saturating_add(self.identity.budget_gib.saturating_mul(GIB));
                        total.map_or(sum, |bytes| sum.min(bytes))
                    });
                    let fitted = MossMemory::fit(
                        identity.placement,
                        identity.budget_gib,
                        total,
                        estimated,
                        reserve,
                    );
                    fitted.placement == self.identity.placement
                        && available.is_none_or(|free| free >= reserve)
                } else {
                    available.is_none_or(|free| free >= reserve)
                }
            }
        };
        effective.placement = self.identity.placement;
        effective.budget_gib = self.identity.budget_gib;
        permit && self.matches(&effective)
    }

    pub(in super::super) fn wan_budget_for(
        &self,
        runner: &Path,
        backend: &str,
        model_id: &str,
        weights: &[WeightIdentity],
    ) -> Option<u64> {
        (self.identity.runner == runner
            && self.identity.backend == backend
            && self.identity.model_id == model_id
            && self.identity.weights == weights)
            .then_some(self.identity.budget_gib)
    }

    pub(in super::super) async fn stop(&mut self) -> Result<()> {
        self.idle.cancel();
        #[cfg(windows)]
        {
            self.tree.retire().await?;
            // A Windows job can report zero active processes before the
            // CUDA driver's cleanup lets the leader's handle become signalled.
            // Wait for that same handle before reaping or releasing the GPU slot.
            tokio::time::timeout(Duration::from_secs(45), async {
                while self.process.exit_status()?.is_none() {
                    tokio::time::sleep(Duration::from_millis(30)).await;
                }
                Ok::<_, ApiError>(())
            })
            .await
            .map_err(|_| ApiError::new(503, "TERMINATION_UNCONFIRMED", "原生 sd.cpp 进程退出未确认，请完全退出并重启应用"))??;
        }
        let result = self.process.stop().await.map_err(|error| {
            ApiError::new(
                503,
                "TERMINATION_UNCONFIRMED",
                format!(
                    "原生 sd.cpp 进程退出未确认（{}），请完全退出并重启应用",
                    error.code
                ),
            )
        });
        self.leases.clear();
        result
    }

    pub(super) fn log_path(&self) -> PathBuf {
        self.directory.path().join("sd.log")
    }

    pub(super) fn exit_status(&self) -> Result<Option<std::process::ExitStatus>> {
        self.process.exit_status()
    }

    pub(super) async fn verify_leases(&self, cancel: &CancellationToken) -> Result<()> {
        verify_unlocked_leases(&self.leases, cancel).await
    }

    fn worker_cancelled(&self) -> bool {
        #[cfg(windows)]
        return self.worker.as_ref().is_some_and(|worker| worker.clean_cancel);
        #[cfg(not(windows))]
        false
    }

    pub(super) async fn request_json(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<&Value>,
        timeout: Duration,
    ) -> std::result::Result<Value, HttpFailure> {
        let bytes = body.map(encode_worker_json).transpose()?;
        self.request(method, path, bytes, timeout).await?.into_json()
    }

    pub(super) async fn request(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<Vec<u8>>,
        timeout: Duration,
    ) -> std::result::Result<WorkerResponse, HttpFailure> {
        let http = self.http.as_ref().ok_or_else(|| HttpFailure::Protocol("执行器不支持 HTTP".into()))?;
        let url = format!("http://127.0.0.1:{}{path}", http.port);
        let mut req = http.client.request(method, url).bearer_auth(&http.api_key).timeout(timeout);
        if let Some(payload) = body {
            req = req.header(reqwest::header::CONTENT_TYPE, "application/json").body(payload);
        }
        let response = req.send().await.map_err(HttpFailure::Transport)?;
        let status = response.status();
        let png = status.is_success() && response.headers().get(reqwest::header::CONTENT_TYPE)
            .is_some_and(|content_type| content_type == "image/png");
        let server_rcas = png && response.headers().get("x-huiyu-rcas")
            .is_some_and(|revision| revision == "fp32-5point-v1");
        let limit = if png { output::MAX_PNG_BYTES } else { MAX_HTTP_RESPONSE_BYTES };
        let mut bytes = response_buffer(response.content_length(), limit)?;
        let mut stream = response.bytes_stream();
        use futures_util::StreamExt;
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(HttpFailure::Transport)?;
            append_response(&mut bytes, &chunk, limit)?;
        }
        if png {
            return Ok(WorkerResponse::Png { bytes, server_rcas });
        }
        let large_json = bytes.len() > SYNC_JSON_LIMIT;
        let decode = move || decode_worker_json(&bytes, status);
        if large_json {
            // Large Wan/H3 responses may contain a Base64 clip. Deserialize
            // away from the async worker that serves progress and cancellation.
            tokio::task::spawn_blocking(decode)
                .await
                .map_err(|_| HttpFailure::Protocol("推理响应解析未完成".into()))?
        } else {
            decode()
        }
    }
}

fn response_buffer(declared: Option<u64>, limit: usize) -> std::result::Result<Vec<u8>, HttpFailure> {
    let mut bytes = Vec::new();
    if let Some(length) = declared {
        if length > limit as u64 {
            return Err(HttpFailure::Oversized);
        }
        bytes.try_reserve_exact(length as usize).map_err(|_| response_allocation())?;
    }
    Ok(bytes)
}

fn append_response(bytes: &mut Vec<u8>, chunk: &[u8], limit: usize) -> std::result::Result<(), HttpFailure> {
    let needed = bytes.len().checked_add(chunk.len()).filter(|end| *end <= limit).ok_or(HttpFailure::Oversized)?;
    if bytes.capacity() < needed {
        // An undeclared length still grows amortized O(n), never past the
        // protocol's response budget just to obtain a larger spare capacity.
        let capacity = needed.max(bytes.capacity().saturating_mul(2)).min(limit);
        bytes.try_reserve_exact(capacity - bytes.len()).map_err(|_| response_allocation())?;
    }
    bytes.extend_from_slice(chunk);
    Ok(())
}

fn response_allocation() -> HttpFailure {
    HttpFailure::Protocol("推理响应缓冲区内存不足".into())
}

pub(super) fn encode_worker_json(value: &Value) -> std::result::Result<Vec<u8>, HttpFailure> {
    serde_json::to_vec(value).map_err(|_| HttpFailure::Protocol("无法编码推理请求".into()))
}

fn decode_worker_json(
    bytes: &[u8],
    status: reqwest::StatusCode,
) -> std::result::Result<WorkerResponse, HttpFailure> {
    let parsed: Value = serde_json::from_slice(bytes).map_err(|_| {
        HttpFailure::Protocol(format!("HTTP {} 非法 JSON 响应", status.as_u16()))
    })?;
    if !status.is_success() {
        return Err(HttpFailure::Status(status.as_u16(), status_detail(&parsed)));
    }
    Ok(WorkerResponse::Json(parsed))
}

fn status_detail(value: &Value) -> String {
    use std::fmt::{self, Write as _};

    struct Prefix {
        text: String,
        remaining: usize,
    }

    impl fmt::Write for Prefix {
        fn write_str(&mut self, value: &str) -> fmt::Result {
            if let Some((end, _)) = value.char_indices().nth(self.remaining) {
                self.text.push_str(&value[..end]);
                return Err(fmt::Error);
            }
            self.remaining -= value.chars().count();
            self.text.push_str(value);
            Ok(())
        }
    }

    // Same prefix as stringify().chars().take(350), without allocating
    // the entire diagnostic again just to discard most of it.
    let mut prefix = Prefix { text: String::new(), remaining: 350 };
    let _ = write!(&mut prefix, "{value}");
    prefix.text
}

pub(super) enum WorkerResponse {
    Json(Value),
    Png { bytes: Vec<u8>, server_rcas: bool },
}

impl WorkerResponse {
    pub(super) fn into_json(self) -> std::result::Result<Value, HttpFailure> {
        match self {
            Self::Json(value) => Ok(value),
            Self::Png { .. } => Err(HttpFailure::Protocol("预期 JSON 响应".into())),
        }
    }
}

impl Drop for SdCppServer {
    fn drop(&mut self) {
        self.idle.cancel();
    }
}

pub(super) enum HttpFailure {
    Transport(reqwest::Error),
    Status(u16, String),
    Oversized,
    Protocol(String),
}

impl HttpFailure {
    pub(super) fn is_transport(&self) -> bool {
        matches!(self, Self::Transport(_))
    }

    pub(super) fn description(&self) -> String {
        match self {
            Self::Transport(err) => err.to_string(),
            Self::Status(code, detail) => format!("HTTP {code}: {detail}"),
            Self::Oversized => "原生推理响应超过允许大小。".into(),
            Self::Protocol(detail) => detail.clone(),
        }
    }
}

pub(super) struct CommitTracker {
    pub(super) min_commit: Option<u64>,
    last_commit: Option<u64>,
    low_commit: Option<(Instant, u64)>,
}

impl CommitTracker {
    pub(super) fn new() -> Self {
        Self {
            min_commit: None,
            last_commit: None,
            low_commit: None,
        }
    }

    pub(super) fn observe(&mut self) {
        let Some(commit) = available_commit() else {
            return;
        };
        self.last_commit = Some(commit);
        self.min_commit = Some(self.min_commit.map_or(commit, |prev| prev.min(commit)));
        if commit <= LOW_COMMIT_THRESHOLD {
            self.low_commit = Some((Instant::now(), commit));
        }
    }

    fn recent_low(&self) -> bool {
        self.low_commit
            .is_some_and(|(at, _)| at.elapsed() <= Duration::from_secs(10))
    }
}

pub(super) struct FailureContext<'a> {
    pub(super) log_path: &'a Path,
    pub(super) log_offset: u64,
    pub(super) stage: &'a str,
    pub(super) commit: &'a CommitTracker,
    pub(super) diagnostic_file: Option<&'a Path>,
    pub(super) video: bool,
}

pub(super) async fn build_failure(
    server: &SdCppServer,
    message: &str,
    ctx: &FailureContext<'_>,
) -> ApiError {
    let logs = read_log_tail(ctx.log_path, ctx.log_offset, 64 * 1024);
    let mut exit_code = server
        .process
        .exit_status()
        .ok()
        .flatten()
        .and_then(|s| s.code());
    // Under low Windows commit, wait up to 300ms for a
    // dying child to surface its NTSTATUS OOM exit code so conservative retry fires.
    if exit_code.is_none() && ctx.commit.recent_low() {
        let wait_deadline = Instant::now() + Duration::from_millis(300);
        while Instant::now() < wait_deadline {
            tokio::time::sleep(Duration::from_millis(30)).await;
            exit_code = server
                .process
                .exit_status()
                .ok()
                .flatten()
                .and_then(|s| s.code());
            if exit_code.is_some() {
                break;
            }
        }
    }
    let nt_oom = exit_code.is_some_and(|code| {
        matches!(code as u32, 0xc0000017 | 0xc000009a | 0xc000012d)
    });
    let exhausted = exit_code.is_some_and(|code| code != 0) && ctx.commit.recent_low();
    let combined = format!("{message}\n{logs}");
    let oom = nt_oom || exhausted || OOM_RE.is_match(&combined);
    let code = if oom {
        if ctx.video {
            "OUT_OF_MEMORY"
        } else {
            "NATIVE_OUT_OF_MEMORY"
        }
    } else if ctx.video {
        "NATIVE_VIDEO_FAILED"
    } else {
        "NATIVE_EXECUTION_FAILED"
    };

    let mut facts = vec![
        format!("阶段 {}", ctx.stage),
        format!(
            "进程状态 {}",
            exit_code
                .map(|c| c.to_string())
                .unwrap_or_else(|| "仍在运行".into())
        ),
    ];
    if let (Some(min_c), Some(last_c)) = (ctx.commit.min_commit, ctx.commit.last_commit) {
        facts.push(format!(
            "系统提交余量最低 {} MiB，最近 {} MiB",
            min_c / 1_048_576,
            last_c / 1_048_576
        ));
    }
    if let Some(diag) = ctx.diagnostic_file {
        if let Some(parent) = diag.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        if let Ok(mut file) = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(diag)
        {
            let _ = write!(file, "{code} | {message} | {}\n{logs}", facts.join(" / "));
            if let Some(name) = diag.file_name().and_then(|n| n.to_str()) {
                facts.push(format!("日志 jobs/video/{name}"));
            }
        }
    }
    let reason = extract_log_reason(&logs);
    let mut parts = vec![message.to_owned()];
    parts.extend(facts);
    if !reason.is_empty() {
        parts.push(reason);
    }
    ApiError::new(502, code, parts.join("；"))
}

fn extract_log_reason(logs: &str) -> String {
    let lines: Vec<&str> = logs
        .split(['\r', '\n'])
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    let mem_line = lines.iter().rev().find(|l| OOM_RE.is_match(l)).copied();
    let mut selected: Vec<&str> = Vec::new();
    if let Some(m) = mem_line {
        selected.push(m);
    }
    let err_lines: Vec<&str> = lines
        .iter()
        .copied()
        .filter(|l| LOG_ERROR_RE.is_match(l))
        .collect();
    let start = err_lines.len().saturating_sub(3);
    for line in &err_lines[start..] {
        if !selected.contains(line) {
            selected.push(line);
        }
    }
    selected.join(" | ").chars().take(420).collect()
}

pub(super) fn read_log_tail(path: &Path, offset: u64, max_bytes: u64) -> String {
    let Ok(mut file) = File::open(path) else {
        return String::new();
    };
    read_log_snapshot(&mut file, offset, max_bytes)
}

fn read_log_snapshot(file: &mut (impl Read + Seek), offset: u64, max_bytes: u64) -> String {
    let Ok(len) = file.seek(SeekFrom::End(0)) else {
        return String::new();
    };
    let start = offset.max(len.saturating_sub(max_bytes));
    if start >= len || file.seek(SeekFrom::Start(start)).is_err() {
        return String::new();
    }
    let mut buf = Vec::new();
    // The child can still be writing, possibly while reporting a fault.
    // Stop at the observed end instead of chasing newly appended pages.
    let _ = file.take(len - start).read_to_end(&mut buf);
    String::from_utf8_lossy(&buf).into_owned()
}

#[cfg(windows)]
pub(super) struct CudaDevice {
    vram_bytes: u64,
    pub(super) capability: Option<(i32, i32)>,
}

#[cfg(windows)]
pub(super) fn cuda_driver() -> Option<&'static libloading::os::windows::Library> {
    use libloading::os::windows::{LOAD_LIBRARY_SEARCH_SYSTEM32, Library};

    // Keep the initialized driver loaded for warm jobs. CUDA's device ordinals
    // match the server's CUDA visibility and ordering, unlike nvidia-smi's indices.
    static DRIVER: LazyLock<Option<Library>> = LazyLock::new(|| {
        // SAFETY: load the system CUDA driver and use its documented ABI.
        unsafe {
            let driver = Library::load_with_flags("nvcuda.dll", LOAD_LIBRARY_SEARCH_SYSTEM32).ok()?;
            let init = driver.get::<unsafe extern "system" fn(u32) -> i32>(b"cuInit\0").ok()?;
            (init(0) == 0).then_some(driver)
        }
    });

    DRIVER.as_ref()
}

#[cfg(windows)]
pub(super) fn cuda_device(backend: &str) -> Option<CudaDevice> {
    let ordinal = backend.strip_prefix("cuda")?.parse::<i32>().ok()?;
    let driver = cuda_driver()?;
    let mut device = 0;
    let mut bytes = 0usize;
    // SAFETY: these are the driver's ABI signatures and both output pointers are valid.
    unsafe {
        let get_device = driver.get::<unsafe extern "system" fn(*mut i32, i32) -> i32>(b"cuDeviceGet\0").ok()?;
        let total_mem = driver.get::<unsafe extern "system" fn(*mut usize, i32) -> i32>(b"cuDeviceTotalMem_v2\0").ok()?;
        if get_device(&mut device, ordinal) != 0 || total_mem(&mut bytes, device) != 0 {
            return None;
        }
        let capability = driver
            .get::<unsafe extern "system" fn(*mut i32, *mut i32, i32) -> i32>(b"cuDeviceComputeCapability\0")
            .ok()
            .and_then(|get| {
                let (mut major, mut minor) = (0, 0);
                (get(&mut major, &mut minor, device) == 0).then_some((major, minor))
            });
        Some(CudaDevice { vram_bytes: bytes as u64, capability })
    }
}

#[cfg(windows)]
pub fn cuda_vram_bytes(backend: &str) -> Option<u64> {
    cuda_device(backend).map(|device| device.vram_bytes)
}

#[cfg(not(windows))]
pub fn cuda_vram_bytes(_backend: &str) -> Option<u64> {
    None
}

#[cfg(windows)]
pub fn cuda_free_bytes(backend: &str) -> Option<u64> {
    use libloading::os::windows::{LOAD_LIBRARY_SEARCH_SYSTEM32, Library};
    use std::ffi::{c_char, c_void};

    #[repr(C)]
    #[derive(Default)]
    struct Memory { total: u64, free: u64, used: u64 }

    // NVML observes memory without creating a CUDA context in the gateway.
    static NVML: LazyLock<Option<Library>> = LazyLock::new(|| unsafe {
        let lib = Library::load_with_flags("nvml.dll", LOAD_LIBRARY_SEARCH_SYSTEM32).ok()?;
        let init = lib.get::<unsafe extern "C" fn() -> i32>(b"nvmlInit_v2\0").ok()?;
        (init() == 0).then_some(lib)
    });
    let ordinal = backend.strip_prefix("cuda")?.parse::<i32>().ok()?;
    let cuda = cuda_driver()?;
    let nvml = NVML.as_ref()?;
    let mut device = 0;
    let mut pci = [0 as c_char; 32];
    let mut handle = std::ptr::null_mut::<c_void>();
    let mut memory = Memory::default();
    // Match the CUDA device by PCI address, since NVML indices can differ from CUDA ordinals.
    unsafe {
        let get_device = cuda.get::<unsafe extern "system" fn(*mut i32, i32) -> i32>(b"cuDeviceGet\0").ok()?;
        let get_bus = cuda.get::<unsafe extern "system" fn(*mut c_char, i32, i32) -> i32>(b"cuDeviceGetPCIBusId\0").ok()?;
        let get_handle = nvml.get::<unsafe extern "C" fn(*const c_char, *mut *mut c_void) -> i32>(b"nvmlDeviceGetHandleByPciBusId_v2\0").ok()?;
        let get_memory = nvml.get::<unsafe extern "C" fn(*mut c_void, *mut Memory) -> i32>(b"nvmlDeviceGetMemoryInfo\0").ok()?;
        if get_device(&mut device, ordinal) != 0 || get_bus(pci.as_mut_ptr(), pci.len() as i32, device) != 0
            || get_handle(pci.as_ptr(), &mut handle) != 0 || handle.is_null() || get_memory(handle, &mut memory) != 0
            || memory.total == 0 || memory.free > memory.total
        {
            return None;
        }
    }
    Some(memory.free)
}

#[cfg(not(windows))]
pub fn cuda_free_bytes(_backend: &str) -> Option<u64> { None }

pub(super) fn should_use_anima_int8(spec: &Value, backend: &str, _has_loras: bool) -> bool {
    // Prepacked ConvRot H256 INT8 weights (`--linear-type dit=i8`, without global `--type q8_0`)
    // merge LoRAs cleanly on GPU via `sd.i8_lora_merge.cuda.v1`; unpacked fallback omits
    // `--type q8_0` whenever a LoRA directory is attached to avoid upstream's q8_0+LoRA CUDA crash.
    spec["family"] == "anima" && backend.starts_with("cuda")
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum WeightPlacement {
    Disk,
    AnimaResident,
    MossCompact,
    MossStaged,
    MossResident,
}

impl WeightPlacement {
    pub(super) fn resident(self) -> bool {
        matches!(self, Self::AnimaResident | Self::MossResident)
    }

    /// CUDA Graphs require stable device pointers across denoising steps without per-segment
    /// weight eviction. Resident and staged DiT placements hold weights fixed for the full
    /// denoising loop, whereas Disk and MossCompact stream/evict buffers and invalidate graphs.
    pub(super) fn supports_cuda_graphs(self) -> bool {
        matches!(self, Self::AnimaResident | Self::MossResident | Self::MossStaged)
    }
}

pub(super) fn should_disable_cuda_graphs(
    backend: &str,
    placement: WeightPlacement,
    has_high_noise: bool,
    explicit_disable: bool,
    env_override: Option<&str>,
) -> bool {
    if !backend.starts_with("cuda") {
        return false;
    }
    match env_override.map(str::trim) {
        Some("0") => return true,
        Some("1") => return false,
        _ => {}
    }
    explicit_disable || has_high_noise || !placement.supports_cuda_graphs()
}

pub(super) fn should_use_resident_vram(
    spec: &Value,
    model_id: &str,
    diffusion_bytes: Option<u64>,
    backend: &str,
    memory_policy: &str,
    int8_fused: bool,
    detect_vram_bytes: impl FnOnce() -> Option<u64>,
) -> bool {
    if spec["family"] != "anima" || !backend.starts_with("cuda")
        || !matches!(memory_policy, "auto" | "resident")
    {
        return false;
    }
    let Some(diffusion_bytes) = diffusion_bytes else {
        return false;
    };
    detect_vram_bytes().is_some_and(|bytes| bytes >= anima_minimum_vram(model_id, diffusion_bytes, int8_fused))
}

pub(super) fn anima_minimum_vram(model_id: &str, diffusion_bytes: u64, int8_fused: bool) -> u64 {
    let large = model_id.contains("2.9b") || diffusion_bytes > 5_000_000_000;
    let minimum_gib = match (int8_fused, large) {
        (true, true) => 12,
        (true, false) => 10,
        (false, true) => 14,
        (false, false) => 12,
    };
    minimum_gib * GIB
}

pub(super) const GIB: u64 = 1 << 30;

#[derive(Clone, Copy)]
pub(in super::super) enum ReusePolicy {
    Exact,
    Anima(u64),
    Moss { reserve: u64, total: Option<u64> },
}

pub(super) fn anima_activation_reserve(input: &Value) -> u64 {
    let width = input["width"].as_u64().unwrap_or(1024);
    let height = input["height"].as_u64().unwrap_or(1024);
    let side = width.max(height) as f64 * input["hiresScale"].as_f64().filter(|_| input["hiresFix"] == true).unwrap_or(1.0);
    if side > 1536.0 { 2 * GIB } else { GIB }
}

pub(super) fn fit_anima_budget(identity: &mut ServerIdentity, available: u64, minimum: u64, reserve: u64) {
    if available < minimum.saturating_add(reserve) {
        identity.placement = WeightPlacement::Disk;
    }
    if identity.placement == WeightPlacement::Disk {
        identity.budget_gib = identity.budget_gib.min((available.saturating_sub(reserve) / GIB).max(1));
    }
}

pub(super) fn should_use_sage_attn(model_id: &str) -> bool {
    // MOSS and Anima preserve finer speculars and linework with BF16 FlashAttention;
    // on Anima W8A8 INT8, disabling SageAttention raises PSNR by ~1.1-1.9 dB at ~+0.5s on 832x1216.
    adapters::model(model_id)
        .is_none_or(|spec| !matches!(spec["family"].as_str(), Some("moss-image" | "anima")))
}

pub(super) fn server_args(
    backend: &str,
    text_encoder_cpu: bool,
    is_wan: bool,
    components: &BTreeMap<String, (PathBuf, String)>,
    budget_gib: u64,
    placement: WeightPlacement,
    int8_fused: bool,
    anima_prepacked: bool,
    use_sage_attn: bool,
    model_args: Option<&str>,
    lora_dir: Option<&Path>,
) -> Result<Vec<String>> {
    // The server's startup file policy rejects Windows device-prefixed paths.
    // Keep the canonical paths for validation and leases, and pass their DOS/UNC
    // spellings to the server.
    let argument_path = |path: &Path| -> Result<String> {
        Ok(crate::file_paths::absolute(path)?.to_string_lossy().into_owned())
    };
    let backend_arg = if text_encoder_cpu {
        format!("{backend},te=cpu")
    } else {
        backend.into()
    };
    let mut args = vec!["--backend".into(), backend_arg];
    if placement.resident() {
        args.extend(["--eager-load".into(), "--mmap".into()]);
    } else if let Some(ttl) = placement.moss_ttl_secs() {
        // Reclaim the text encoder when the DiT needs its memory, then keep
        // reusable weights briefly between consecutive requests.
        args.extend([
            "--max-vram".into(), format!("{backend}={budget_gib}"),
            "--mmap".into(), "--weight-residency-ttl".into(), ttl.to_string(),
        ]);
    } else {
        args.extend([
            "--max-vram".into(),
            format!("{backend}={budget_gib}"),
            "--params-backend".into(),
            "disk".into(),
            "--mmap".into(),
            "--disable-prefetch".into(),
        ]);
    }
    if int8_fused {
        // Prepacked Anima checkpoints already store ConvRot H256 INT8 weights on DiT blocks.
        // Omitting global `--type q8_0` keeps Qwen3 text encoder and Qwen VAE in native BF16,
        // avoids ~0.8s load-time quantization overhead, and keeps LoRA merging crash-free.
        if !anima_prepacked && lora_dir.is_none() {
            args.extend(["--type".into(), "q8_0".into()]);
        }
        args.extend(["--linear-type".into(), "dit=i8".into()]);
    }
    let cache_slots = if is_wan {
        WAN_CONDITIONING_CACHE_SIZE
    } else {
        CONDITIONING_CACHE_SIZE
    };
    args.extend(["--conditioning-cache-size".into(), cache_slots.to_string()]);
    args.extend([
        "--flash-attn".into(),
        "on".into(),
        "--rng".into(),
        "cpu".into(),
    ]);
    if backend.starts_with("cuda") && use_sage_attn {
        args.push("--sage-attn".into());
    }
    if let Some(model_args) = model_args {
        args.extend(["--model-args".into(), model_args.into()]);
    }
    if let Some(lora_dir) = lora_dir {
        args.extend(["--lora-model-dir".into(), argument_path(lora_dir)?]);
    }
    if is_wan {
        for name in ["diffusion-model", "high-noise-diffusion-model", "t5xxl", "vae"] {
            if let Some((path, _)) = components.get(name) {
                args.push(format!("--{name}"));
                args.push(argument_path(path)?);
            }
        }
    } else {
        for (flag, (path, _)) in components.iter().filter(|(flag, _)| *flag != "turbo-lora") {
            args.push(format!("--{flag}"));
            args.push(argument_path(path)?);
        }
    }
    Ok(args)
}

async fn stop_and_return(mut server: SdCppServer, err: ApiError) -> Result<SdCppServer> {
    // Always propagate TERMINATION_UNCONFIRMED so settle() keeps the GPU slot closed.
    server.stop().await?;
    Err(err)
}

// The same validation runs ahead of GPU admission for an Anima warm-up
// and again at launch. Only the launch retains the leases for inference.
pub(super) fn verify_inputs<T: Send>(
    runner: &Path,
    installed: &adapters::SdCppInstalledVariant,
    components: &BTreeMap<String, (PathBuf, String)>,
    cancel: &CancellationToken,
    after_runtime: impl FnOnce() -> T + Send,
) -> Result<(Vec<FileLease>, T)> {
    let runner_dir = runner.parent().ok_or_else(protocol_error)?;
    let weights = cancel.child_token();
    let (runtime, models) = rayon::join(
        || -> Result<_> {
            let (verified, leases) = verify_runtime_dir(runner_dir, installed, "sd-server.exe", cancel)
                .inspect_err(|_| weights.cancel())?;
            if verified != runner {
                weights.cancel();
                return Err(ApiError::new(503, "MODEL_INVALID", "原生执行器路径与已校验的 sd-server.exe 不一致。"));
            }
            Ok((leases, after_runtime()))
        },
        || verify_components(components, &weights),
    );
    let (mut leases, extra) = runtime?;
    leases.extend(models?);
    Ok((leases, extra))
}

#[cfg(windows)]
pub(super) fn prepare_anima_pack(
    components: &BTreeMap<String, (PathBuf, String)>,
    leases: &[FileLease],
    cancel: &CancellationToken,
) -> Option<FileLease> {
    let (path, sha) = components.get("diffusion-model")?;
    let source = leases.iter().find(|lease| lease.path == *path)?;
    let cache = path.parent()?.join(".convrot-cache");
    std::fs::create_dir_all(&cache).ok()?;
    anima_convrot::prepare(source, sha, &cache, cancel)
}

pub(super) async fn spawn_server(
    engine: &Engine,
    job: Option<&Job>,
    runner: PathBuf,
    installed_variant: &adapters::SdCppInstalledVariant,
    components: &BTreeMap<String, (PathBuf, String)>,
    identity: ServerIdentity,
    is_wan: bool,
    disable_cuda_graphs: bool,
    files: Option<Arc<RunFiles>>,
    cancel: &CancellationToken,
    model_args: Option<&str>,
    loras_root: &Path,
    loras: &[Value],
    runtime_root: &Path,
) -> Result<SdCppServer> {
    // A new diffusion context may claim the full backend budget.
    release_upscaler().await;
    if let Some(job) = job { set_stage(job, "fingerprint").await; }
    let installed_variant = installed_variant.clone();
    #[cfg(windows)]
    let use_worker = !is_wan
        && (!identity.has_loras || !identity.anima_loras.is_empty())
        && matches!(installed_variant.runtime_id.as_str(), "sdcpp-master-1199-6f3aac6-cuda12" | "sdcpp-master-1199-6f3aac6-vulkan")
        && adapters::model(&identity.model_id).is_some_and(|spec| {
            matches!(spec["family"].as_str(), Some("anima" | "moss-image" | "qwen-image"))
        })
        && std::env::var_os("AICS_SDCPP_WORKER").as_deref() != Some(std::ffi::OsStr::new("0"));
    #[cfg(not(windows))]
    let use_worker = false;
    let components_to_verify = components.clone();
    #[cfg(windows)]
    let pack_anima = identity.int8_fused;
    #[cfg(windows)]
    let cache_root = runtime_root.join("cache");
    #[cfg(windows)]
    let placement = identity.placement;
    let cancel_hash = cancel.clone();
    let hash_task = tokio::task::spawn_blocking(move || -> Result<_> {
        #[cfg(windows)]
        let runner_dir = runner.parent().ok_or_else(protocol_error)?;
        #[cfg(windows)]
        let accelerator = |packed| ada::verified_runner(
            &cache_root, runner_dir, &installed_variant, placement, packed, &cancel_hash,
        );
        // MOSS can verify its accelerator alongside the weights. Anima
        // needs the packing result first. Both require the stock runner.
        let (mut leases, early) = verify_inputs(
            &runner, &installed_variant, &components_to_verify, &cancel_hash,
            || {
                #[cfg(windows)]
                if !pack_anima { return accelerator(false); }
                None::<(PathBuf, Vec<FileLease>)>
            },
        )?;
        #[cfg(windows)]
        let packed = if pack_anima {
            prepare_anima_pack(&components_to_verify, &leases, &cancel_hash)
        } else { None };
        #[cfg(not(windows))]
        let packed: Option<FileLease> = None;
        #[cfg(windows)]
        let early = if pack_anima { accelerator(packed.is_some()) } else { early };
        let (verified_runner, ada_kernels) = match early {
            Some((runner, kernel_leases)) => {
                leases.extend(kernel_leases);
                (runner, true)
            }
            None => (runner, false),
        };
        #[cfg(windows)]
        let png_server = (!use_worker && matches!(installed_variant.runtime_id.as_str(),
                "sdcpp-master-1199-6f3aac6-cuda12" | "sdcpp-master-1199-6f3aac6-vulkan")
            && std::env::var_os("AICS_SDCPP_PNG").as_deref() != Some(std::ffi::OsStr::new("0")))
            .then(|| ada::bundled_asset(
                "sd-server-png.exe",
                include_str!("../../../../../../../tools/inference/sdcpp-ada/sd-server-png.sha256").trim(),
                &cancel_hash,
            ))
            .flatten();
        #[cfg(not(windows))]
        let png_server: Option<FileLease> = None;
        Ok((verified_runner, leases, components_to_verify, packed, ada_kernels, png_server))
    });
    let (verified_runner, leases, mut launch_components, packed, ada_kernels, png_server) = tokio::select! {
        biased;
        _ = cancel.cancelled() => return Err(ApiError::new(499, "ABORT_ERR", "独立推理已取消")),
        res = hash_task => res.map_err(|_| ApiError::new(503, "MODEL_INVALID", "原生文件校验未完成"))??,
    };

    if cancel.is_cancelled() {
        return Err(ApiError::new(499, "ABORT_ERR", "独立推理已取消"));
    }

    if let Some(job) = job { set_stage(job, "loading").await; }
    let scratch = runtime_root.join("tmp/sdcpp");
    tokio::fs::create_dir_all(&scratch).await?;
    let directory = tempfile::Builder::new().prefix("server-").tempdir_in(scratch)?;
    // Drop leased snapshots before attempting to remove their server directory.
    let mut leases = leases;
    let anima_prepacked = packed.is_some();
    if let Some(packed) = packed {
        launch_components.get_mut("diffusion-model").ok_or_else(protocol_error)?.0 = packed.path.clone();
        leases.push(packed);
    }
    let lora_dir = if let Some((turbo, _)) = components.get("turbo-lora") {
        // The selected file and its ancestor chain are already leased.
        Some(turbo.parent().ok_or_else(invalid_lora)?.to_owned())
    } else if loras.is_empty() {
        None
    } else if use_worker && !identity.anima_loras.is_empty() && identity.anima_loras.len() == loras.len() {
        // FFI worker passes each verified LoRA path directly via sd_opt_set_loras
        // and whitelists only those exact paths in allow(). Lease the verified
        // source files in place instead of copying ~92 MiB+ per spawn to temp.
        let identified = identity.anima_loras.clone();
        let cancel = cancel.clone();
        let leased = tokio::task::spawn_blocking(move || -> Result<Vec<FileLease>> {
            let mut out = Vec::with_capacity(identified.len());
            for entry in &identified {
                out.push(acquire_file_lease(&entry.path, &entry.sha256, &cancel)?);
            }
            Ok(out)
        })
        .await
        .map_err(|_| invalid_lora())??;
        leases.extend(leased);
        None
    } else {
        let root = loras_root.to_owned();
        let cache_dir = runtime_root.join("cache");
        let entries = loras.to_vec();
        let identified = identity.anima_loras.clone();
        let cancel = cancel.clone();
        let (target, staged) = tokio::task::spawn_blocking(move || {
            stage_loras(&root, &cache_dir, &entries, &identified, &cancel)
        })
        .await
        .map_err(|_| invalid_lora())??;
        leases.extend(staged);
        Some(target)
    };
    let (executable, runtime_dir) = if let Some(png_server) = png_server {
        let executable = png_server.path.canonicalize()?;
        leases.push(png_server);
        (executable, verified_runner.parent())
    } else {
        (verified_runner.clone(), None)
    };
    #[cfg(windows)]
    verify_unlocked_leases(&leases, cancel).await?;
    let log_path = directory.path().join("sd.log");
    let stdout_file = File::create(&log_path)?;
    let stderr_file = stdout_file.try_clone()?;

    let mut command = tokio::process::Command::new(executable);
    #[cfg(windows)]
    let worker = if use_worker {
        Some(super::worker::Client::create(&mut command)?)
    } else { None };
    #[cfg(windows)]
    let launch = if use_worker {
        Some(super::worker::Launch::new(&identity, verified_runner.parent().ok_or_else(protocol_error)?,
            &launch_components, anima_prepacked, model_args, lora_dir.as_deref())?)
    } else { None };
    let http = if use_worker { None } else {
        let listener = TcpListener::bind(("127.0.0.1", 0))?;
        let port = listener.local_addr()?.port();
        drop(listener);

        let api_key = uuid::Uuid::new_v4().simple().to_string();
        let key_file = directory.path().join("api-key");
        std::fs::write(&key_file, &api_key)?;
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|_| ApiError::new(503, "NATIVE_RUNTIME_UNAVAILABLE", "无法创建本地推理客户端"))?;
        let use_sage_attn = should_use_sage_attn(&identity.model_id);
        if let Some(runtime_dir) = runtime_dir {
            command.env("HUIYU_SDCPP_RUNTIME_DIR", runtime_dir).env_remove("GGML_BACKEND_PATH");
        }
        command
            .arg("--listen-ip")
            .arg("127.0.0.1")
            .arg("--listen-port")
            .arg(port.to_string())
            .arg("--max-pending-jobs")
            .arg("1")
            .arg("--completed-ttl-seconds")
            .arg("15")
            .arg("--api-key-file")
            .arg(key_file)
            .args(server_args(
                &identity.backend,
                identity.text_encoder_cpu,
                is_wan,
                &launch_components,
                identity.budget_gib,
                identity.placement,
                identity.int8_fused,
                anima_prepacked,
                use_sage_attn,
                model_args,
                lora_dir.as_deref(),
            )?);
        Some(HttpClient { port, client, api_key })
    };
    command.current_dir(directory.path())
        .stdin(Stdio::null())
        .stdout(Stdio::from(stdout_file))
        .stderr(Stdio::from(stderr_file));
    let cuda_graphs_override = std::env::var("AICS_SDCPP_CUDA_GRAPHS").ok();
    if should_disable_cuda_graphs(
        &identity.backend,
        identity.placement,
        components.contains_key("high-noise-diffusion-model"),
        disable_cuda_graphs,
        cuda_graphs_override.as_deref(),
    ) {
        command.env("GGML_CUDA_DISABLE_GRAPHS", "1");
    }
    if identity.placement == WeightPlacement::AnimaResident && !identity.int8_fused {
        command.env("GGML_CUDA_CUBLAS_COMPUTE_TYPE", "bf16");
    }

    let current_temp = Arc::new(std::sync::Mutex::new(files));
    let process = engine
        .processes
        .spawn_with_keep_alive(&mut command, current_temp.clone())?;
    let pid = process.pid().unwrap_or(0);
    #[cfg(windows)]
    let tree = match process.own_worker_tree() {
        Ok(tree) => tree,
        Err(err) => {
            process.stop().await?;
            return Err(err);
        }
    };

    let load_count = engine.sd_cpp_loads.fetch_add(1, Ordering::Relaxed) + 1;
    let mut server = SdCppServer {
        process,
        #[cfg(windows)]
        tree,
        current_temp,
        directory,
        leases,
        identity: identity.clone(),
        context_id: uuid::Uuid::new_v4().simple().to_string(),
        http,
        #[cfg(windows)]
        worker,
        loads: load_count,
        completed: 0,
        last_image_at: None,
        prewarmed: false,
        conditioning_cache: super::prewarm::ConditioningCacheIndex::new(CONDITIONING_CACHE_SIZE),
        pending_handoff: None,
        idle: CancellationToken::new(),
        model: identity.model_id,
        model_loaded: false,
        anima_prepacked,
        ada_kernels,
        split_kernels: verified_runner.parent().and_then(Path::file_name)
            .is_some_and(|name| name == "sd-cpp-cuda-ext-v1"),
        pid,
    };

    let mut commit = CommitTracker::new();
    #[cfg(windows)]
    if let (Some(launch), Some(worker)) = (launch, server.worker.as_mut()) {
        commit.observe();
        let handshake = tokio::select! {
            biased;
            _ = cancel.cancelled() => return stop_and_return(server, ApiError::new(499, "ABORT_ERR", "独立推理已取消")).await,
            result = tokio::time::timeout(Duration::from_secs(300), worker.connect(pid, launch)) => result,
        };
        let detail = match handshake {
            Ok(Ok(())) => return Ok(server),
            Ok(Err(error)) => format!("Anima 推理进程启动失败（{error}）"),
            Err(_) => "Anima 推理进程启动超时".to_owned(),
        };
        let err = build_failure(&server, &detail, &FailureContext {
            log_path: &server.log_path(), log_offset: 0, stage: "loading", commit: &commit,
            diagnostic_file: None, video: false,
        }).await;
        return stop_and_return(server, err).await;
    }
    let start_deadline = Instant::now() + Duration::from_secs(300);
    while Instant::now() < start_deadline {
        if cancel.is_cancelled() {
            return stop_and_return(server, ApiError::new(499, "ABORT_ERR", "独立推理已取消")).await;
        }
        commit.observe();
        if let Some(status) = server.process.exit_status()? {
            let code_str = status
                .code()
                .map(|c| c.to_string())
                .unwrap_or_else(|| "unknown".into());
            let err = build_failure(
                &server,
                &format!("原生 CUDA 执行器启动退出（{code_str}）。"),
                &FailureContext {
                    log_path: &server.log_path(),
                    log_offset: 0,
                    stage: "loading",
                    commit: &commit,
                    diagnostic_file: None,
                    video: is_wan,
                },
            )
            .await;
            return stop_and_return(server, err).await;
        }
        match server
            .request_json(
                reqwest::Method::GET,
                "/sdcpp/v1/models/status",
                None,
                Duration::from_secs(2),
            )
            .await
        {
            Ok(status) => match status["state"].as_str() {
                // The pinned server loads its configured weights on the first job.
                Some("configured") => return Ok(server),
                Some("ready") => {
                    server.model_loaded = true;
                    return Ok(server);
                }
                Some("error") => {
                    let detail = status["error"].as_str().unwrap_or("原生模型加载失败。");
                    let err = build_failure(
                        &server,
                        detail,
                        &FailureContext {
                            log_path: &server.log_path(),
                            log_offset: 0,
                            stage: "loading",
                            commit: &commit,
                            diagnostic_file: None,
                            video: is_wan,
                        },
                    )
                    .await;
                    return stop_and_return(server, err).await;
                }
                _ => {}
            },
            Err(HttpFailure::Transport(_)) => {}
            Err(other) => {
                let err = build_failure(
                    &server,
                    &other.description(),
                    &FailureContext {
                        log_path: &server.log_path(),
                        log_offset: 0,
                        stage: "loading",
                        commit: &commit,
                        diagnostic_file: None,
                        video: is_wan,
                    },
                )
                .await;
                return stop_and_return(server, err).await;
            }
        }
        tokio::select! {
            _ = cancel.cancelled() => {
                return stop_and_return(server, ApiError::new(499, "ABORT_ERR", "独立推理已取消")).await;
            }
            _ = tokio::time::sleep(Duration::from_millis(300)) => {}
        }
    }
    let err = build_failure(
        &server,
        "原生执行器加载超过五分钟。",
        &FailureContext {
            log_path: &server.log_path(),
            log_offset: 0,
            stage: "loading",
            commit: &commit,
            diagnostic_file: None,
            video: is_wan,
        },
    )
    .await;
    stop_and_return(server, err).await
}

pub(super) struct LogMetrics {
    pub(super) tensor_loads: u64,
    pub(super) expert_times: HashMap<String, f64>,
    pub(super) vae_times: HashMap<String, f64>,
}

pub(super) fn parse_wan_log_metrics(log_text: &str) -> LogMetrics {
    let mut tensor_loads = 0u64;
    let mut expert_times = HashMap::new();
    let mut vae_times = HashMap::new();
    for line in log_text.lines() {
        tensor_loads += line.matches("loading tensors completed").count() as u64;
        if let Some(caps) = PASS_TIME_RE.captures(line) {
            if let Ok(sec) = caps[2].parse::<f64>() {
                let key = if caps.get(1).is_some() { "high" } else { "low" };
                expert_times.insert(key.to_owned(), sec);
            }
        }
        if let Some(caps) = VAE_TIME_RE.captures(line) {
            if let Ok(val) = caps[2].parse::<f64>() {
                let sec = if &caps[3] == "ms" { val / 1000.0 } else { val };
                vae_times.insert(caps[1].to_owned(), sec);
            }
        }
    }
    LogMetrics {
        tensor_loads,
        expert_times,
        vae_times,
    }
}

pub(super) fn wan_diagnostic_path(job_id: &str, output: &Path, tier: &str) -> Option<PathBuf> {
    if job_id.len() != 32 || !job_id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let name = output.file_name()?.to_str()?;
    if name != "result.mp4" && name != "result-retry.mp4" {
        return None;
    }
    let run_dir = output.parent()?;
    let run_name = run_dir.file_name()?.to_str()?;
    if !run_name.starts_with("native-")
        || run_name.len() != 13
        || !run_name[7..].bytes().all(|b| b.is_ascii_alphanumeric())
    {
        return None;
    }
    let native_dir = run_dir.parent()?;
    let outputs_dir = native_dir.parent()?;
    if native_dir.file_name()?.to_str()? != "native"
        || outputs_dir.file_name()?.to_str()? != "outputs"
    {
        return None;
    }
    let runtime_root = outputs_dir.parent()?;
    Some(
        runtime_root
            .join("jobs")
            .join("video")
            .join(format!("{job_id}.{tier}.sd.log")),
    )
}

#[cfg(windows)]
fn available_commit() -> Option<u64> {
    #[repr(C)]
    struct MemoryStatus {
        length: u32,
        load: u32,
        total: u64,
        available: u64,
        page_total: u64,
        page_available: u64,
        virtual_total: u64,
        virtual_available: u64,
        extended: u64,
    }
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GlobalMemoryStatusEx(status: *mut MemoryStatus) -> i32;
    }
    let mut status = MemoryStatus {
        length: std::mem::size_of::<MemoryStatus>() as u32,
        load: 0,
        total: 0,
        available: 0,
        page_total: 0,
        page_available: 0,
        virtual_total: 0,
        virtual_available: 0,
        extended: 0,
    };
    (unsafe { GlobalMemoryStatusEx(&mut status) } != 0).then_some(status.page_available)
}

#[cfg(not(windows))]
fn available_commit() -> Option<u64> {
    None
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct PreviewCursor {
    pub(super) step: u64,
    pub(super) pass: Option<u64>,
}

impl PreviewCursor {
    pub(super) fn from_json(preview: &Value) -> Option<Self> {
        Some(Self { step: preview["step"].as_u64()?, pass: preview["pass"].as_u64() })
    }
}

pub(super) fn accepted_job_path(accepted: &Value) -> Result<String> {
    let id = accepted["id"].as_str().filter(|id| valid_job_id(id))
        .ok_or_else(protocol_error)?;
    Ok(format!("/sdcpp/v1/jobs/{id}"))
}

pub(super) fn job_poll_path(path: &str, query: &str, preview: Option<PreviewCursor>) -> String {
    let mut url = format!("{path}?{query}");
    if let Some(cursor) = preview {
        url.push_str(&format!("&after_preview={}", cursor.step));
        if let Some(pass) = cursor.pass {
            url.push_str(&format!("&after_preview_pass={pass}"));
        }
    }
    url
}

pub(super) fn read_job_preview(preview: &Value, last: &mut Option<PreviewCursor>) -> Option<String> {
    let cursor = PreviewCursor::from_json(preview)?;
    let bytes = preview["b64_json"].as_str()?;
    if *last == Some(cursor) {
        return None;
    }
    *last = Some(cursor);
    encode_preview_jpeg(bytes)
}

pub(super) fn job_error_message(status: &Value) -> String {
    status["error"]["message"].as_str().or_else(|| status["error"].as_str())
        .unwrap_or("").chars().take(400).collect()
}

pub(super) async fn cancel_server_job(server: &SdCppServer, path: &str) {
    let grace = Duration::from_millis(500);
    let _ = tokio::time::timeout(grace, async {
        let mut state = server.request_json(
            reqwest::Method::POST, &format!("{path}/cancel?result=status"), None, grace,
        ).await;
        // A terminal status confirms the generation call has returned. The
        // owning process is still stopped if cancellation is slow or unsupported.
        while state.is_ok_and(|value| value["status"] == "generating" && value["cancel_requested"] == true) {
            tokio::time::sleep(Duration::from_millis(40)).await;
            state = server.request_json(reqwest::Method::GET, &format!("{path}?result=status"), None, grace).await;
        }
    }).await;
}

pub(super) fn valid_job_id(id: &str) -> bool {
    id.starts_with("job_") && id.len() <= 64
        && id.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
}
