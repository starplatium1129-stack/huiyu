//! Direct Rust runner for resident `sd-server.exe` CUDA/Vulkan inference (zero Python).
mod prewarm;
pub(super) use prewarm::prewarm_sd_cpp;
use super::resources;
use super::*;
use crate::processes::OwnedProcess;
use base64::{Engine as _, engine::general_purpose::STANDARD as B64};
use image::{
    DynamicImage, ImageDecoder, ImageEncoder, ImageFormat, Rgb, RgbImage,
    codecs::{
        jpeg::JpegEncoder,
        png::{CompressionType, FilterType as PngFilter, PngEncoder},
    },
    imageops::{self, FilterType},
};
use regex::Regex;
use std::{
    collections::{BTreeMap, HashMap},
    fs::File,
    io::{Cursor, Read, Seek, SeekFrom, Write},
    net::TcpListener,
    path::{Path, PathBuf},
    process::Stdio,
    sync::LazyLock,
    time::{Duration, Instant, UNIX_EPOCH},
};

pub(crate) mod upscale;
mod anima_inpaint;
mod anima_rcas;
mod ffi_upscale;
#[cfg(windows)]
mod ada;
#[cfg(windows)]
mod anima_convrot;

pub(super) async fn release_upscaler() {
    #[cfg(windows)]
    let _ = tokio::task::spawn_blocking(ffi_upscale::evict_resident).await;
}

pub(super) fn upscaler_resident() -> bool {
    #[cfg(windows)]
    return ffi_upscale::active_or_resident();
    #[cfg(not(windows))]
    false
}

const H3_PDD: [f64; 7] = [
    1.0,
    0.9675236940383911,
    0.8875485062599182,
    0.75,
    0.5327739119529724,
    0.23200887441635132,
    0.0,
];
const MAX_HTTP_RESPONSE_BYTES: usize = 128 * 1024 * 1024;
const MAX_INPUT_PIXELS: u64 = 4096 * 4096;
const LOW_COMMIT_THRESHOLD: u64 = 512 * 1024 * 1024;

static OOM_RE: LazyLock<Regex> = LazyLock::new(|| {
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

const MOSS_CORRUPTED_OUTPUT_CODE: &str = "MOSS_CORRUPTED_OUTPUT";

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct WeightIdentity {
    path: PathBuf,
    sha256: String,
    mtime_ns: u128,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct LoraIdentity {
    path: PathBuf,
    sha256: String,
    strength_bits: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct ServerIdentity {
    runner: PathBuf,
    backend: String,
    model_id: String,
    weights: Vec<WeightIdentity>,
    budget_gib: u64,
    placement: WeightPlacement,
    int8_fused: bool,
    has_loras: bool,
    anima_loras: Vec<LoraIdentity>,
    text_encoder_cpu: bool,
}

struct FileLease {
    path: PathBuf,
    #[cfg(not(windows))]
    sha256: String,
    identity: Option<crate::file_identity::Identity>,
    _handle: Option<File>,
    _ancestors: Vec<File>,
    locked: bool,
}

impl FileLease {
    fn valid(&self) -> bool {
        if !self.locked || self._handle.is_none() {
            return false;
        }
        let Some(expected) = &self.identity else {
            return false;
        };
        // Re-verify the path still resolves to the exact same opened file ID (no reparse/path swap).
        if std::fs::symlink_metadata(&self.path)
            .ok()
            .is_none_or(|meta| !meta.is_file() || meta.file_type().is_symlink())
        {
            return false;
        }
        let Ok(current) = File::open(&self.path) else {
            return false;
        };
        crate::file_identity::opened(&current)
            .ok()
            .is_some_and(|id| id == *expected)
    }
}

pub(super) struct SdCppServer {
    process: OwnedProcess,
    #[cfg(windows)]
    tree: crate::processes::windows_tree::WorkerTree,
    pub(super) current_temp: Arc<std::sync::Mutex<Option<Arc<RunFiles>>>>,
    leases: Vec<FileLease>,
    directory: tempfile::TempDir,
    identity: ServerIdentity,
    context_id: String,
    port: u16,
    client: reqwest::Client,
    api_key: String,
    loads: u64,
    completed: u64,
    last_image_at: Option<Instant>,
    prewarmed: bool,
    pub(super) idle: CancellationToken,
    pub(super) model: String,
    pub(super) model_loaded: bool,
    anima_prepacked: bool,
    ada_kernels: bool,
    pid: u32,
}

impl SdCppServer {
    pub(super) fn exited(&self) -> Result<Option<bool>> {
        self.process.exited()
    }

    pub(super) fn matches(&self, identity: &ServerIdentity) -> bool {
        self.identity == *identity
            && (self.completed > 0 || self.prewarmed)
            && self.leases.iter().all(FileLease::valid)
    }

    pub(super) fn can_reuse(&self, identity: &ServerIdentity, policy: ReusePolicy) -> bool {
        let mut effective = identity.clone();
        let permit = match policy {
            ReusePolicy::Exact => return self.matches(identity),
            ReusePolicy::Anima(reserve) if self.identity.placement.resident() =>
                cuda_free_bytes(&identity.backend).is_none_or(|free| free >= reserve),
            ReusePolicy::Anima(_) => true,
            ReusePolicy::Moss { reserve, total } => cuda_free_bytes(&identity.backend).is_none_or(|free| {
                let may_have_unloaded = self.identity.placement == WeightPlacement::Disk
                    || (self.identity.placement == WeightPlacement::MossStaged
                        && self.last_image_at.is_none_or(|at| at.elapsed() >= Duration::from_secs(MOSS_STAGED_TTL_SECS)));
                if may_have_unloaded {
                    // The old process can outlive the staged weights. Refit before
                    // reloading into that process with a stale, fixed startup cap.
                    let fitted = MossMemory::fit(identity.placement, identity.budget_gib, total, Some(free), reserve);
                    self.identity.placement == fitted.placement && self.identity.budget_gib == fitted.budget_gib
                } else {
                    free >= reserve
                }
            }),
        };
        effective.placement = self.identity.placement;
        effective.budget_gib = self.identity.budget_gib;
        permit && self.matches(&effective)
    }

    pub(super) fn wan_budget_for(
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

    pub(super) async fn stop(&mut self) -> Result<()> {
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

    fn log_path(&self) -> PathBuf {
        self.directory.path().join("sd.log")
    }

    fn url(&self, path: &str) -> String {
        format!("http://127.0.0.1:{}{path}", self.port)
    }

    async fn request_json(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<&Value>,
        timeout: Duration,
    ) -> std::result::Result<Value, HttpFailure> {
        match self.request(method, path, body, timeout).await? {
            WorkerResponse::Json(value) => Ok(value),
            WorkerResponse::Png { .. } => Err(HttpFailure::Protocol("预期 JSON 响应".into())),
        }
    }

    async fn request(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<&Value>,
        timeout: Duration,
    ) -> std::result::Result<WorkerResponse, HttpFailure> {
        let mut req = self.client.request(method, self.url(path)).bearer_auth(&self.api_key).timeout(timeout);
        if let Some(payload) = body {
            req = req.json(payload);
        }
        let response = req.send().await.map_err(HttpFailure::Transport)?;
        let status = response.status();
        let png = status.is_success() && response.headers().get(reqwest::header::CONTENT_TYPE)
            .is_some_and(|content_type| content_type == "image/png");
        let server_rcas = png && response.headers().get("x-huiyu-rcas")
            .is_some_and(|revision| revision == "fp32-5point-v1");
        let limit = if png { output::MAX_PNG_BYTES } else { MAX_HTTP_RESPONSE_BYTES };
        if response.content_length().is_some_and(|size| size > limit as u64) {
            return Err(HttpFailure::Oversized);
        }
        let mut bytes = Vec::new();
        let mut stream = response.bytes_stream();
        use futures_util::StreamExt;
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(HttpFailure::Transport)?;
            if bytes.len().saturating_add(chunk.len()) > limit {
                return Err(HttpFailure::Oversized);
            }
            bytes.extend_from_slice(&chunk);
        }
        if png {
            return Ok(WorkerResponse::Png { bytes, server_rcas });
        }
        let parsed: Value = serde_json::from_slice(&bytes).map_err(|_| {
            HttpFailure::Protocol(format!("HTTP {} 非法 JSON 响应", status.as_u16()))
        })?;
        if !status.is_success() {
            let detail: String = parsed.to_string().chars().take(350).collect();
            return Err(HttpFailure::Status(status.as_u16(), detail));
        }
        Ok(WorkerResponse::Json(parsed))
    }
}

enum WorkerResponse {
    Json(Value),
    Png { bytes: Vec<u8>, server_rcas: bool },
}

impl Drop for SdCppServer {
    fn drop(&mut self) {
        self.idle.cancel();
    }
}

enum HttpFailure {
    Transport(reqwest::Error),
    Status(u16, String),
    Oversized,
    Protocol(String),
}

impl HttpFailure {
    fn is_transport(&self) -> bool {
        matches!(self, Self::Transport(_))
    }

    fn description(&self) -> String {
        match self {
            Self::Transport(err) => err.to_string(),
            Self::Status(code, detail) => format!("HTTP {code}: {detail}"),
            Self::Oversized => "原生推理响应超过允许大小。".into(),
            Self::Protocol(detail) => detail.clone(),
        }
    }
}

struct CommitTracker {
    min_commit: Option<u64>,
    last_commit: Option<u64>,
    low_commit: Option<(Instant, u64)>,
}

impl CommitTracker {
    fn new() -> Self {
        Self {
            min_commit: None,
            last_commit: None,
            low_commit: None,
        }
    }

    fn observe(&mut self) {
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

struct FailureContext<'a> {
    log_path: &'a Path,
    log_offset: u64,
    stage: &'a str,
    commit: &'a CommitTracker,
    diagnostic_file: Option<&'a Path>,
    video: bool,
}

async fn build_failure(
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

fn read_log_tail(path: &Path, offset: u64, max_bytes: u64) -> String {
    let Ok(mut file) = File::open(path) else {
        return String::new();
    };
    let Ok(len) = file.seek(SeekFrom::End(0)) else {
        return String::new();
    };
    let start = offset.max(len.saturating_sub(max_bytes));
    if file.seek(SeekFrom::Start(start)).is_err() {
        return String::new();
    }
    let mut buf = Vec::new();
    let _ = file.read_to_end(&mut buf);
    String::from_utf8_lossy(&buf).into_owned()
}

pub(super) fn reject_reparse_chain(root: &Path, path: &Path) -> Result<()> {
    path.strip_prefix(root).map_err(|_| {
        ApiError::new(503, "MODEL_INCOMPLETE", "原生文件路径超出模型根目录。")
    })?;
    for current in path.ancestors().filter(|path| path.parent().is_some()) {
        let meta = std::fs::symlink_metadata(current)?;
        let mut linked = meta.file_type().is_symlink();
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            linked |= (meta.file_attributes() & 0x0400) != 0;
        }
        if linked {
            return Err(ApiError::new(
                503,
                "MODEL_INVALID",
                format!("原生路径包含链接或重解析点：{}", current.display()),
            ));
        }
    }
    Ok(())
}

const MAX_LORAS: usize = 4;
static LORA_TAG: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)<\s*lora\b").unwrap());
static LORA_FORMAT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^<lora:([a-zA-Z0-9_-]{1,100}):(-?[0-9]+(?:\.[0-9]+)?)>").unwrap());

fn invalid_lora() -> ApiError {
    ApiError::invalid("LoRA 需使用 <lora:文件名:权重>，文件名只能包含英文字母、数字、下划线和连字符，权重须在 -2 至 2 之间")
}

fn lora_stem(stem: &str) -> Result<&str> {
    let reserved = stem.to_ascii_uppercase();
    if stem.is_empty() || stem.len() > 100
        || !stem.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        || matches!(reserved.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || reserved.len() == 4 && (reserved.starts_with("COM") || reserved.starts_with("LPT"))
            && reserved.as_bytes()[3].is_ascii_digit()
    {
        return Err(invalid_lora());
    }
    Ok(stem)
}

pub(crate) fn lora_path(root: &Path, stem: &str) -> Result<PathBuf> {
    let file = root.join(format!("{}.safetensors", lora_stem(stem)?));
    if !root.is_absolute()
        || reject_reparse_chain(root, &file).is_err()
        || !std::fs::symlink_metadata(&file).is_ok_and(|meta| meta.is_file() && meta.len() > 0)
    {
        return Err(ApiError::new(503, "NATIVE_LORA_UNAVAILABLE", "LoRA 权重文件不可用"));
    }
    Ok(file)
}

/// Translate CLI-style tags into the async server API's explicit LoRA entries.
pub(crate) fn parse_lora_prompt(prompt: &str) -> Result<(String, Vec<(&str, f64)>)> {
    let mut bindings = Vec::new();
    let mut text = String::with_capacity(prompt.len());
    let mut rest = prompt;
    while let Some(tag) = LORA_TAG.find(rest) {
        text.push_str(&rest[..tag.start()]);
        let fields = LORA_FORMAT.captures(&rest[tag.start()..]).ok_or_else(invalid_lora)?;
        let stem = lora_stem(fields.get(1).unwrap().as_str())?;
        let weight = fields[2].parse::<f64>().map_err(|_| invalid_lora())?;
        if !(-2.0..=2.0).contains(&weight) || bindings.len() == MAX_LORAS
            || bindings.iter().any(|(name, _): &(&str, f64)| name.eq_ignore_ascii_case(stem))
        {
            return Err(invalid_lora());
        }
        bindings.push((stem, weight));
        rest = &rest[tag.start() + fields.get(0).unwrap().end()..];
    }
    text.push_str(rest);
    Ok((text.trim().to_owned(), bindings))
}

fn validated_lora_path<'a>(root: &Path, entry: &'a Value) -> Result<(&'a Path, &'a str)> {
    let path = Path::new(entry["path"].as_str().ok_or_else(invalid_lora)?);
    let stem = path.file_stem().and_then(|stem| stem.to_str()).ok_or_else(invalid_lora)?;
    if lora_path(root, stem)? != path {
        return Err(invalid_lora());
    }
    Ok((path, stem))
}

fn identify_loras(root: &Path, entries: &[Value], cancel: &CancellationToken) -> Result<Vec<LoraIdentity>> {
    entries.iter().map(|entry| {
        let (path, _) = validated_lora_path(root, entry)?;
        let strength = entry["strength"].as_f64().ok_or_else(invalid_lora)?;
        let (_, sha256) = acquire_hashed_lease(path, None, None, cancel)?;
        Ok(LoraIdentity { path: path.to_owned(), sha256, strength_bits: strength.to_bits() })
    }).collect()
}

fn copy_loras(
    root: &Path,
    target: &Path,
    entries: &[Value],
    identified: &[LoraIdentity],
    cancel: &CancellationToken,
) -> Result<Vec<FileLease>> {
    std::fs::create_dir(target)?;
    let mut buf = vec![0; 1024 * 1024];
    let mut leases = Vec::with_capacity(entries.len());
    for (index, entry) in entries.iter().enumerate() {
        let (path, stem) = validated_lora_path(root, entry)?;
        let (mut source, _ancestors) = open_pinned_file(path)?;
        let snapshot = target.join(format!("{stem}.safetensors"));
        let mut file = std::fs::OpenOptions::new().create_new(true).write(true).open(&snapshot)?;
        let mut digest = aws_lc_rs::digest::Context::new(&aws_lc_rs::digest::SHA256);
        loop {
            if cancel.is_cancelled() {
                return Err(closed());
            }
            let bytes = source.read(&mut buf)?;
            if bytes == 0 { break; }
            file.write_all(&buf[..bytes])?;
            digest.update(&buf[..bytes]);
        }
        drop(file);
        let sha256 = hex::encode(digest.finish().as_ref());
        if let Some(expected) = identified.get(index)
            && (expected.path != path || expected.sha256 != sha256)
        {
            return Err(ApiError::new(503, "MODEL_CHANGED", "LoRA 文件在加载期间发生变化，请重试。"));
        }
        leases.push(acquire_file_lease(&snapshot, &sha256, cancel)?);
    }
    Ok(leases)
}

fn resolve_resources(
    models_root: &Path,
    model_dir: &Path,
    model_id: &str,
    h3_steps: Option<u64>,
) -> Result<(
    PathBuf,
    adapters::SdCppInstalledVariant,
    BTreeMap<String, (PathBuf, String)>,
)> {
    if !model_dir.is_absolute() || !model_dir.is_dir() {
        return Err(ApiError::new(503, "MODEL_INCOMPLETE", "缺少本地原生模型目录。"));
    }
    reject_reparse_chain(models_root, models_root)?;
    let resolved_dir = model_dir.canonicalize()?;
    let canonical_root = models_root.canonicalize()?;
    let base = canonical_root.as_path();
    reject_reparse_chain(base, &resolved_dir)?;
    let installed_variant = adapters::detect_sd_cpp_runtime(base).ok_or_else(|| {
        ApiError::new(
            503,
            "MODEL_INCOMPLETE",
            "缺少原生 sd.cpp 执行器组件，请在控制室一键准备原生核心。",
        )
    })?;
    let runtime_dir = &installed_variant.directory;
    // Always resolve and execute the exact pinned `sd-server.exe` that is hashed in `serverFiles`.
    let runner_rel = format!("{runtime_dir}/sd-server.exe");
    let raw_runner = base.join(&runner_rel);
    reject_reparse_chain(base, &raw_runner)?;
    let runner = resources::file(base, &runner_rel, true).ok_or_else(|| {
        ApiError::new(
            503,
            "MODEL_INCOMPLETE",
            format!("缺少原生执行器：{runner_rel}"),
        )
    })?;
    let mut components = BTreeMap::new();
    let assets = if let Some(steps) = h3_steps { adapters::h3_sd_assets(steps) }
        else { adapters::sd_cpp_assets(model_id) }
        .ok_or_else(|| ApiError::new(503, "MODEL_INCOMPLETE", "缺少原生组件声明。"))?;
    for asset in assets {
        let rel = &asset.path;
        let (path, sha256) = asset.resolve(base, model_id).ok_or_else(|| {
            ApiError::new(503, "MODEL_INCOMPLETE", format!("原生权重缺失或长度不符：{rel}"))
        })?;
        // Only the manifest-matched legacy MOSS component can resolve to a different file.
        if asset.flag == "diffusion-model" && path == base.join(rel) && !path.starts_with(&resolved_dir) {
            return Err(ApiError::new(
                503,
                "MODEL_INCOMPLETE",
                format!(
                    "原生权重的目录不符：{}",
                    path.file_name().unwrap_or_default().to_string_lossy()
                ),
            ));
        }
        components.insert(asset.flag.to_owned(), (path, sha256.to_owned()));
    }
    Ok((runner, installed_variant, components))
}

fn graph_budget(input: &Value, spec: &Value, tier: &str) -> u64 {
    let width = input["width"].as_u64().unwrap_or(832);
    let height = input["height"].as_u64().unwrap_or(480);
    let frames = input["frames"].as_u64().unwrap_or(81);
    let tokens = (width / 16) * (height / 16) * ((frames + 3) / 4);
    let budgets = &spec["graphBudgetGiB"];
    if tier == "conservative" && tokens <= 16_384 {
        return budgets["conservative480"].as_u64().unwrap_or(5);
    }
    if tokens <= 35_000 {
        if width * height >= 960 * 960 || tokens > 16_384 {
            return budgets["highTokenCount"].as_u64().unwrap_or(8);
        }
        return budgets["balanced480"].as_u64().unwrap_or(7);
    }
    budgets["highTokenCount720"].as_u64().unwrap_or(11)
}

fn wan_tile_pixels(tier: &str, shot_budget: u64, spec: &Value) -> u64 {
    let high_token_budget = spec["graphBudgetGiB"]["highTokenCount"]
        .as_u64()
        .unwrap_or(8);
    if tier == "conservative" {
        128
    } else if shot_budget > high_token_budget {
        384
    } else {
        256
    }
}

fn lightx2v_sigmas(total: u64) -> Vec<f64> {
    (0..=total)
        .rev()
        .map(|i| {
            let t = i as f64 / total as f64;
            5.0 * t / (1.0 + 4.0 * t)
        })
        .collect()
}

fn file_mtime_ns(path: &Path) -> Result<u128> {
    let modified = std::fs::metadata(path)?.modified()?;
    Ok(modified
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos())
}

#[cfg(not(windows))]
fn hash_reader_cancellable(mut reader: impl Read, cancel: &CancellationToken) -> Result<String> {
    // aws-lc-rs uses hardware SHA-NI/AVX2 assembly even in unoptimized dev builds.
    let mut hasher = aws_lc_rs::digest::Context::new(&aws_lc_rs::digest::SHA256);
    let mut buf = vec![0u8; 4 * 1024 * 1024];
    loop {
        if cancel.is_cancelled() {
            return Err(ApiError::new(499, "ABORT_ERR", "独立推理已取消"));
        }
        let n = reader.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finish().as_ref()))
}

#[cfg(windows)]
fn pin_ancestors(path: &Path) -> Option<Vec<File>> {
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
    // Pin every ancestor directory with FILE_SHARE_READ | FILE_SHARE_WRITE (denying DELETE)
    // and FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT so ancestors cannot be
    // deleted, renamed, or reparse-swapped while sd-server loads assets by path.
    let mut handles = Vec::new();
    let mut cur = path.parent();
    while let Some(dir) = cur {
        if dir.parent().is_none() {
            break;
        }
        let meta = std::fs::symlink_metadata(dir).ok()?;
        if !meta.is_dir() || (meta.file_attributes() & 0x0400) != 0 {
            return None;
        }
        let handle = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(1 | 2)
            .custom_flags(0x0200_0000 | 0x0020_0000)
            .open(dir)
            .ok()?;
        let info = handle.metadata().ok()?;
        if !info.is_dir() || info.file_attributes() & 0x0400 != 0 {
            return None;
        }
        handles.push(handle);
        cur = dir.parent();
    }
    Some(handles)
}

#[cfg(not(windows))]
fn pin_ancestors(_path: &Path) -> Option<Vec<File>> {
    None
}

fn open_pinned_file(path: &Path) -> Result<(File, Vec<File>)> {
    let meta = std::fs::symlink_metadata(path)?;
    let mut linked = meta.file_type().is_symlink();
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        linked |= (meta.file_attributes() & 0x0400) != 0;
    }
    if linked || !meta.is_file() {
        return Err(ApiError::new(
            503,
            "MODEL_INVALID",
            format!("原生文件不可为符号链接：{}", path.display()),
        ));
    }

    #[cfg(windows)]
    {
        use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
        let anc = pin_ancestors(path).ok_or_else(|| {
            ApiError::new(
                503,
                "MODEL_INVALID",
                format!("无法锁定原生文件所在目录链：{}", path.display()),
            )
        })?;
        let f = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(1)
            .custom_flags(0x0020_0000)
            .open(path)
            .map_err(|_| {
                ApiError::new(
                    503,
                    "MODEL_INVALID",
                    format!(
                        "无法以只读独占共享模式锁定原生文件（可能正被外部写入）：{}",
                        path.file_name().unwrap_or_default().to_string_lossy()
                    ),
                )
            })?;
        let meta = f.metadata()?;
        if !meta.is_file() || meta.file_attributes() & 0x0400 != 0 {
            return Err(ApiError::new(503, "MODEL_INVALID", "原生文件不可为符号链接。"));
        }
        Ok((f, anc))
    }
    #[cfg(not(windows))]
    Ok((crate::onnx_runtime::FileLease::open(path)?.file, Vec::new()))
}

fn acquire_file_lease(path: &Path, expected_sha: &str, cancel: &CancellationToken) -> Result<FileLease> {
    acquire_hashed_lease(path, Some(expected_sha), None, cancel).map(|(lease, _)| lease)
}

fn acquire_hashed_lease(
    path: &Path,
    expected_sha: Option<&str>,
    max_bytes: Option<u64>,
    cancel: &CancellationToken,
) -> Result<(FileLease, String)> {
    let (mut file, ancestors) = open_pinned_file(path)?;
    let locked = cfg!(windows);
    let identity = crate::file_identity::opened(&file).ok();
    #[cfg(windows)]
    if identity.is_none() {
        return Err(ApiError::new(
            503,
            "MODEL_INVALID",
            format!("无法读取原生文件标识：{}", path.display()),
        ));
    }
    if let Some(max) = max_bytes && !(1..=max).contains(&file.metadata()?.len()) {
        return Err(ApiError::new(503, "MODEL_INVALID", "放大模型权重文件大小无效"));
    }
    let actual = crate::fast_trust::verify_or_trust(path, &mut file, expected_sha, cancel)
        .map_err(|error| if error.code == "NATIVE_INTEGRITY_FAILED" {
            ApiError::new(503, "MODEL_INVALID", error.message)
        } else { error })?;
    let effective_lock = locked && identity.is_some();
    let lease = FileLease {
        path: path.to_path_buf(),
        #[cfg(not(windows))]
        sha256: actual.clone(),
        identity,
        _handle: effective_lock.then_some(file),
        _ancestors: if effective_lock { ancestors } else { Vec::new() },
        locked: effective_lock,
    };
    Ok((lease, actual))
}

#[cfg(windows)]
async fn verify_unlocked_leases(leases: &[FileLease], _cancel: &CancellationToken) -> Result<()> {
    if leases.iter().all(FileLease::valid) {
        Ok(())
    } else {
        Err(ApiError::new(503, "MODEL_CHANGED", "原生文件锁定失效"))
    }
}

#[cfg(not(windows))]
async fn verify_unlocked_leases(leases: &[FileLease], cancel: &CancellationToken) -> Result<()> {
    let pending: Vec<(PathBuf, String)> = leases
        .iter()
        .filter(|l| !l.valid())
        .map(|l| (l.path.clone(), l.sha256.clone()))
        .collect();
    if pending.is_empty() {
        return Ok(());
    }
    let cancel_bg = cancel.clone();
    let handle = tokio::task::spawn_blocking(move || -> Result<()> {
        for (path, expected) in pending {
            let file = File::open(&path)?;
            let actual = hash_reader_cancellable(file, &cancel_bg)?;
            if actual != expected {
                return Err(ApiError::new(
                    503,
                    "MODEL_CHANGED",
                    format!(
                        "原生权重在推理期间变化：{}",
                        path.file_name().unwrap_or_default().to_string_lossy()
                    ),
                ));
            }
        }
        Ok(())
    });
    tokio::select! {
        biased;
        _ = cancel.cancelled() => Err(ApiError::new(499, "ABORT_ERR", "独立推理已取消")),
        res = handle => res.map_err(|_| ApiError::new(503, "MODEL_CHANGED", "原生权重复核未完成"))?,
    }
}

#[cfg(windows)]
struct CudaDevice {
    vram_bytes: u64,
    capability: Option<(i32, i32)>,
}

#[cfg(windows)]
fn cuda_driver() -> Option<&'static libloading::os::windows::Library> {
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
fn cuda_device(backend: &str) -> Option<CudaDevice> {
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
fn cuda_vram_bytes(backend: &str) -> Option<u64> {
    cuda_device(backend).map(|device| device.vram_bytes)
}

#[cfg(not(windows))]
fn cuda_vram_bytes(_backend: &str) -> Option<u64> {
    None
}

#[cfg(windows)]
fn cuda_free_bytes(backend: &str) -> Option<u64> {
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
fn cuda_free_bytes(_backend: &str) -> Option<u64> { None }

fn should_use_anima_int8(spec: &Value, backend: &str, _has_loras: bool) -> bool {
    // Prepacked ConvRot H256 INT8 weights (`--linear-type dit=i8`, without global `--type q8_0`)
    // merge LoRAs cleanly on GPU via `sd.i8_lora_merge.cuda.v1`; unpacked fallback omits
    // `--type q8_0` whenever a LoRA directory is attached to avoid upstream's q8_0+LoRA CUDA crash.
    spec["family"] == "anima" && backend.starts_with("cuda")
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum WeightPlacement {
    Disk,
    AnimaResident,
    MossStaged,
    MossResident,
}

impl WeightPlacement {
    fn resident(self) -> bool {
        matches!(self, Self::AnimaResident | Self::MossResident)
    }

    fn moss(backend: &str, policy: &str, diffusion_bytes: Option<u64>, vram: Option<u64>) -> Self {
        // Only the registered ~5 GiB native ConvRot models fit these budgets. The
        // CUDA driver reports slightly less than the card's nominal capacity.
        const GIB: u64 = 1 << 30;
        if !backend.starts_with("cuda") || !matches!(diffusion_bytes, Some(1..=5_500_000_000)) {
            return Self::Disk;
        }
        match (policy, vram.unwrap_or(0)) {
            ("resident", bytes) if bytes >= 15 * GIB => Self::MossResident,
            ("resident" | "offload", bytes) if bytes >= 11 * GIB => Self::MossStaged,
            _ => Self::Disk,
        }
    }
}

fn should_use_resident_vram(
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

fn anima_minimum_vram(model_id: &str, diffusion_bytes: u64, int8_fused: bool) -> u64 {
    let large = model_id.contains("2.9b") || diffusion_bytes > 5_000_000_000;
    let minimum_gib = match (int8_fused, large) {
        (true, true) => 12,
        (true, false) => 10,
        (false, true) => 14,
        (false, false) => 12,
    };
    minimum_gib * GIB
}

const GIB: u64 = 1 << 30;
const MOSS_STAGED_TTL_SECS: u64 = 30;
const MOSS_RESIDENT_WEIGHTS_GIB: u64 = 14;

pub(super) enum ReusePolicy {
    Exact,
    Anima(u64),
    Moss { reserve: u64, total: Option<u64> },
}

fn anima_activation_reserve(input: &Value) -> u64 {
    let width = input["width"].as_u64().unwrap_or(1024);
    let height = input["height"].as_u64().unwrap_or(1024);
    let side = width.max(height) as f64 * input["hiresScale"].as_f64().filter(|_| input["hiresFix"] == true).unwrap_or(1.0);
    if side > 1536.0 { 2 * GIB } else { GIB }
}

fn fit_anima_budget(identity: &mut ServerIdentity, available: u64, minimum: u64, reserve: u64) {
    if available < minimum.saturating_add(reserve) {
        identity.placement = WeightPlacement::Disk;
    }
    if identity.placement == WeightPlacement::Disk {
        identity.budget_gib = identity.budget_gib.min((available.saturating_sub(reserve) / GIB).max(1));
    }
}

fn should_use_sage_attn(model_id: &str) -> bool {
    // MOSS and Anima preserve finer speculars and linework with BF16 FlashAttention;
    // on Anima W8A8 INT8, disabling SageAttention raises PSNR by ~1.1-1.9 dB at ~+0.5s on 832x1216.
    adapters::model(model_id)
        .is_none_or(|spec| !matches!(spec["family"].as_str(), Some("moss-image" | "anima")))
}

fn server_args(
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
    } else if placement == WeightPlacement::MossStaged {
        // Reclaim the text encoder when the DiT needs its memory, then keep
        // reusable weights briefly between consecutive requests.
        args.extend([
            "--max-vram".into(), format!("{backend}={budget_gib}"),
            "--mmap".into(), "--weight-residency-ttl".into(), MOSS_STAGED_TTL_SECS.to_string(),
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
    if placement != WeightPlacement::Disk || int8_fused {
        args.extend(["--conditioning-cache-size".into(), "4".into()]);
    }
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

async fn set_stage(job: &Job, stage: &str) {
    if let Ok(text) = stage_text(&json!({"stage": stage})) {
        let mut state = job.state.lock().await;
        if state.status == "running" {
            state.current_node = Some(stage.to_owned());
            state.progress_text = text;
        }
    }
}

async fn set_progress(job: &Arc<Job>, step: u64, total: u64, preview: Option<String>) {
    if total == 0 {
        return;
    }
    let mut state = job.state.lock().await;
    if state.status == "running" {
        if let Some(url) = preview {
            state.preview_data_url = Some(url);
        }
        state.progress = Some((step.min(total) as f64) / (total as f64));
        state.progress_text = format!("独立推理 {}/{}", step.min(total), total);
    }
}

async fn stop_and_return(mut server: SdCppServer, err: ApiError) -> Result<SdCppServer> {
    // Always propagate TERMINATION_UNCONFIRMED so settle() keeps the GPU slot closed.
    server.stop().await?;
    Err(err)
}

fn verify_runtime_dir(
    runner_dir: &Path,
    installed_variant: &adapters::SdCppInstalledVariant,
    executable: &str,
    cancel: &CancellationToken,
) -> Result<(PathBuf, Vec<FileLease>)> {
    reject_reparse_chain(runner_dir, runner_dir)?;
    let expected_binaries: std::collections::HashSet<String> = installed_variant
        .server_files
        .keys()
        .map(|name| name.to_ascii_lowercase())
        .collect();
    for entry in std::fs::read_dir(runner_dir)? {
        let entry = entry?;
        if crate::onnx_runtime::reparse(&std::fs::symlink_metadata(entry.path())?) {
            return Err(ApiError::new(503, "MODEL_INVALID", "原生执行器目录包含链接"));
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        let lower = name.to_ascii_lowercase();
        if (lower.ends_with(".dll") || lower.ends_with(".exe"))
            && !expected_binaries.contains(&lower)
        {
            return Err(ApiError::new(
                503,
                "MODEL_INVALID",
                format!("原生执行器目录包含未登记的二进制组件：{name}"),
            ));
        }
    }
    let mut leases = Vec::with_capacity(installed_variant.server_files.len());
    let mut verified_executable: Option<PathBuf> = None;
    for (name, sha) in &installed_variant.server_files {
        let path = runner_dir.join(name);
        reject_reparse_chain(runner_dir, &path)?;
        let expected = sha
            .as_str()
            .ok_or_else(|| ApiError::new(503, "MODEL_INCOMPLETE", "执行器哈希配置无效。"))?;
        leases.push(acquire_file_lease(&path, expected, cancel)?);
        if name == executable {
            verified_executable = Some(path.canonicalize()?);
        }
    }
    let verified_runner = verified_executable.ok_or_else(|| {
        ApiError::new(503, "MODEL_INCOMPLETE", format!("执行器清单缺少 {executable} 校验项。"))
    })?;
    Ok((verified_runner, leases))
}

async fn spawn_server(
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
    let components_to_verify = components.clone();
    #[cfg(windows)]
    let pack_anima = identity.int8_fused && !identity.has_loras;
    #[cfg(windows)]
    let cache_root = runtime_root.join("cache");
    #[cfg(windows)]
    let placement = identity.placement;
    let cancel_hash = cancel.clone();
    let hash_task = tokio::task::spawn_blocking(move || -> Result<_> {
        let runner_dir = runner.parent().ok_or_else(|| ApiError::new(503, "MODEL_INCOMPLETE", "原生执行器目录无效。"))?;
        let (verified_runner, mut leases) = verify_runtime_dir(runner_dir, &installed_variant, "sd-server.exe", &cancel_hash)?;
        if verified_runner != runner {
            return Err(ApiError::new(503, "MODEL_INVALID", "原生执行器路径与已校验的 sd-server.exe 不一致。"));
        }
        for (path, expected) in components_to_verify.values() {
            leases.push(acquire_file_lease(path, expected, &cancel_hash)?);
        }
        // Verify every input before spending time or disk space on a derived file.
        #[cfg(windows)]
        let packed = if pack_anima {
            components_to_verify.get("diffusion-model").and_then(|(path, sha)| {
                let source = leases.iter().find(|lease| lease.path == *path)?;
                anima_convrot::prepare(source, sha, &cache_root, &cancel_hash)
            })
        } else { None };
        #[cfg(not(windows))]
        let packed: Option<FileLease> = None;
        #[cfg(windows)]
        let (verified_runner, ada_kernels) = match ada::verified_runner(
            &cache_root, runner_dir, &installed_variant, placement, packed.is_some(), &cancel_hash,
        ) {
            Some((runner, kernel_leases)) => {
                leases.extend(kernel_leases);
                (runner, true)
            }
            None => (verified_runner, false),
        };
        #[cfg(windows)]
        let png_server = (matches!(installed_variant.runtime_id.as_str(),
                "sdcpp-master-1199-6f3aac6-cuda12" | "sdcpp-master-1199-6f3aac6-vulkan")
            && std::env::var_os("AICS_SDCPP_PNG").as_deref() != Some(std::ffi::OsStr::new("0")))
            .then(|| ada::bundled_asset(
                "sd-server-png.exe",
                include_str!("../../../../tools/inference/sdcpp-ada/sd-server-png.sha256").trim(),
                &cancel_hash,
            ))
            .flatten();
        #[cfg(not(windows))]
        let (ada_kernels, png_server): (_, Option<FileLease>) = (false, None);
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
    } else {
        let target = directory.path().join("loras");
        let directory = target.clone();
        let root = loras_root.to_owned();
        let entries = loras.to_vec();
        let identified = identity.anima_loras.clone();
        let cancel = cancel.clone();
        let staged = tokio::task::spawn_blocking(move || copy_loras(&root, &directory, &entries, &identified, &cancel))
            .await.map_err(|_| invalid_lora())??;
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
    let mut command = tokio::process::Command::new(executable);
    if let Some(runtime_dir) = runtime_dir {
        command.env("HUIYU_SDCPP_RUNTIME_DIR", runtime_dir).env_remove("GGML_BACKEND_PATH");
    }
    command
        .current_dir(directory.path())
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
        )?)
        .stdin(Stdio::null())
        .stdout(Stdio::from(stdout_file))
        .stderr(Stdio::from(stderr_file));
    if identity.backend.starts_with("cuda")
        && (disable_cuda_graphs || components.contains_key("high-noise-diffusion-model"))
    {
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
        port,
        client,
        api_key,
        loads: load_count,
        completed: 0,
        last_image_at: None,
        prewarmed: false,
        idle: CancellationToken::new(),
        model: identity.model_id,
        model_loaded: false,
        anima_prepacked,
        ada_kernels,
        pid,
    };

    let mut commit = CommitTracker::new();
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

pub(super) fn open_still_image(path: &Path) -> Result<DynamicImage> {
    let reader = image::ImageReader::open(path)
        .map_err(|_| ApiError::new(400, "INVALID_IMAGE", "无法读取输入图像"))?
        .with_guessed_format()
        .map_err(|_| ApiError::new(400, "INVALID_IMAGE", "无法识别输入图像格式"))?;
    let format = reader.format().ok_or_else(|| {
        ApiError::new(
            400,
            "INVALID_IMAGE",
            "Expected a still PNG/JPEG/WebP of at most 16 megapixels",
        )
    })?;
    if !matches!(format, ImageFormat::Png | ImageFormat::Jpeg | ImageFormat::WebP) {
        return Err(ApiError::new(
            400,
            "INVALID_IMAGE",
            "Expected a still PNG/JPEG/WebP of at most 16 megapixels",
        ));
    }
    let mut decoder = reader
        .into_decoder()
        .map_err(|_| ApiError::new(400, "INVALID_IMAGE", "Cannot decode edit input"))?;
    let (w, h) = decoder.dimensions();
    if w == 0 || h == 0 || u64::from(w) * u64::from(h) > MAX_INPUT_PIXELS {
        return Err(ApiError::new(
            400,
            "INVALID_IMAGE",
            "Expected a still PNG/JPEG/WebP of at most 16 megapixels",
        ));
    }
    let orientation = decoder.orientation().ok();
    let mut img = DynamicImage::from_decoder(decoder)
        .map_err(|_| ApiError::new(400, "INVALID_IMAGE", "Cannot decode edit input"))?;
    if let Some(orientation) = orientation {
        img.apply_orientation(orientation);
    }
    Ok(img)
}

fn anima_png_reader(bytes: &[u8], dimensions: (u32, u32)) -> Result<(png::Reader<Cursor<&[u8]>>, usize)> {
    let invalid = |_| ApiError::new(502, "INVALID_MODEL_OUTPUT", "Anima PNG 解码失败。");
    let reader = png::Decoder::new(Cursor::new(bytes)).read_info().map_err(invalid)?;
    let info = reader.info();
    let channels = match (info.color_type, info.bit_depth) {
        (png::ColorType::Rgb, png::BitDepth::Eight) => 3,
        (png::ColorType::Rgba, png::BitDepth::Eight) => 4,
        _ => return Err(ApiError::new(502, "INVALID_MODEL_OUTPUT", "Anima PNG 必须为 8 位 RGB 或 RGBA。")),
    };
    if info.size() != dimensions || info.width < 2 || info.height < 2 {
        return Err(ApiError::new(502, "INVALID_MODEL_OUTPUT", "Anima PNG 画布与任务不一致。"));
    }
    Ok((reader, channels))
}

fn transform_anima_png(
    bytes: &[u8],
    dimensions: (u32, u32),
    transform: impl FnOnce(Vec<u8>, usize) -> Result<Vec<u8>>,
) -> Result<Vec<u8>> {
    let invalid = |_| ApiError::new(502, "INVALID_MODEL_OUTPUT", "Anima PNG 解码失败。");
    let (mut reader, channels) = anima_png_reader(bytes, dimensions)?;
    let mut pixels = vec![0; reader.output_buffer_size().ok_or_else(protocol_error)?];
    reader.next_frame(&mut pixels).map_err(invalid)?;
    reader.finish().map_err(invalid)?;
    let processed = transform(pixels, channels)?;
    let mut bytes = Vec::new();
    let encode_error = |_| ApiError::new(500, "INVALID_MODEL_OUTPUT", "Anima 处理结果编码失败。");
    // Keep the original color information and the runner's embedded parameters.
    let mut encoder = png::Encoder::with_info(&mut bytes, reader.info().clone()).map_err(encode_error)?;
    encoder.set_compression(png::Compression::Fast);
    let mut writer = encoder.write_header().map_err(encode_error)?;
    writer.write_image_data(&processed).map_err(encode_error)?;
    writer.finish().map_err(encode_error)?;
    Ok(bytes)
}

fn encode_fast_png(image: &DynamicImage) -> Result<String> {
    let mut out = Vec::new();
    let encoder =
        PngEncoder::new_with_quality(&mut out, CompressionType::Fast, PngFilter::Adaptive);
    match image {
        DynamicImage::ImageLuma8(gray) => encoder.write_image(
            gray.as_raw(), gray.width(), gray.height(), image::ExtendedColorType::L8,
        ),
        DynamicImage::ImageRgb8(rgb) => encoder.write_image(
            rgb.as_raw(), rgb.width(), rgb.height(), image::ExtendedColorType::Rgb8,
        ),
        _ => {
            let rgba = image.to_rgba8();
            encoder
                .write_image(
                    rgba.as_raw(),
                    rgba.width(),
                    rgba.height(),
                    image::ExtendedColorType::Rgba8,
                )
        }
    }
    .map_err(|_| ApiError::new(500, "INVALID_IMAGE", "无法编码输入 PNG"))?;
    Ok(B64.encode(out))
}

fn pad_image_gray(source: &DynamicImage, target_w: u32, target_h: u32) -> DynamicImage {
    let rgba = source.to_rgba8();
    let (sw, sh) = (rgba.width(), rgba.height());
    let scale = (target_w as f64 / sw as f64).min(target_h as f64 / sh as f64);
    let rw = ((sw as f64 * scale).round() as u32).clamp(1, target_w);
    let rh = ((sh as f64 * scale).round() as u32).clamp(1, target_h);
    let resized = imageops::resize(&rgba, rw, rh, FilterType::Lanczos3);
    let mut canvas = RgbImage::from_pixel(target_w, target_h, Rgb([127, 127, 127]));
    let ox = (target_w - rw) / 2;
    let oy = (target_h - rh) / 2;
    for y in 0..rh {
        for x in 0..rw {
            let p = resized.get_pixel(x, y);
            let a = u16::from(p[3]);
            let inv = 255 - a;
            let blend = |c: u8| ((u16::from(c) * a + 127 * inv + 127) / 255) as u8;
            canvas.put_pixel(ox + x, oy + y, Rgb([blend(p[0]), blend(p[1]), blend(p[2])]));
        }
    }
    DynamicImage::ImageRgb8(canvas)
}

fn fit_image_rgb(source: &DynamicImage, target_w: u32, target_h: u32) -> DynamicImage {
    let rgb = source.to_rgb8();
    let (sw, sh) = (rgb.width(), rgb.height());
    let src_ratio = sw as f64 / sh as f64;
    let dst_ratio = target_w as f64 / target_h as f64;
    let (cw, ch, cx, cy) = if src_ratio > dst_ratio {
        let cw = ((sh as f64 * dst_ratio).round() as u32).clamp(1, sw);
        (cw, sh, (sw - cw) / 2, 0)
    } else {
        let ch = ((sw as f64 / dst_ratio).round() as u32).clamp(1, sh);
        (sw, ch, 0, (sh - ch) / 2)
    };
    let cropped = imageops::crop_imm(&rgb, cx, cy, cw, ch).to_image();
    let resized = imageops::resize(&cropped, target_w, target_h, FilterType::Lanczos3);
    DynamicImage::ImageRgb8(resized)
}

fn encode_preview_jpeg(encoded_b64: &str) -> Option<String> {
    let raw = B64.decode(encoded_b64).ok()?;
    let img = image::load_from_memory(&raw).ok()?;
    let thumb = if img.width() > 384 || img.height() > 384 {
        img.resize(384, 384, FilterType::Triangle)
    } else {
        img
    };
    let rgb = thumb.to_rgb8();
    let mut out = Vec::new();
    let mut encoder = JpegEncoder::new_with_quality(&mut out, 74);
    encoder
        .encode(
            rgb.as_raw(),
            rgb.width(),
            rgb.height(),
            image::ExtendedColorType::Rgb8,
        )
        .ok()?;
    (out.len() <= 96 * 1024).then(|| format!("data:image/jpeg;base64,{}", B64.encode(out)))
}

fn resolve_ffmpeg() -> Result<PathBuf> {
    if let Some(explicit) = std::env::var_os("HUIYU_NATIVE_FFMPEG").filter(|v| !v.is_empty()) {
        let path = PathBuf::from(explicit);
        if path.is_file() {
            return Ok(path);
        }
        return which_executable(&path).ok_or_else(|| {
            ApiError::new(
                503,
                "NATIVE_VIDEO_ENCODER_MISSING",
                "Install ffmpeg with libx264 or set HUIYU_NATIVE_FFMPEG to its executable; no automatic download",
            )
        });
    }
    which_executable(Path::new("ffmpeg")).ok_or_else(|| {
        ApiError::new(
            503,
            "NATIVE_VIDEO_ENCODER_MISSING",
            "Install ffmpeg with libx264 or set HUIYU_NATIVE_FFMPEG to its executable; no automatic download",
        )
    })
}

fn which_executable(name: &Path) -> Option<PathBuf> {
    if name.components().count() > 1 {
        return name.is_file().then(|| name.to_path_buf());
    }
    let path_var = std::env::var_os("PATH")?;
    let exts: Vec<String> = if cfg!(windows) {
        std::env::var("PATHEXT")
            .unwrap_or_else(|_| ".EXE;.CMD;.BAT;.COM".into())
            .split(';')
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .collect()
    } else {
        vec![String::new()]
    };
    let has_ext = name.extension().is_some();
    for dir in std::env::split_paths(&path_var) {
        let direct = dir.join(name);
        if direct.is_file() {
            return Some(direct);
        }
        if !has_ext {
            for ext in &exts {
                let candidate = dir.join(format!("{}{}", name.to_string_lossy(), ext));
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
    }
    None
}

async fn encode_video_clip(
    engine: &Engine,
    result: &Value,
    output: &Path,
    expected_frames: u64,
    expected_fps: u64,
    preserve_audio: bool,
    cancel: &CancellationToken,
) -> Result<()> {
    let source_fps = result["fps"].as_u64().filter(|&fps|
        fps == expected_fps || preserve_audio && fps == 24).ok_or_else(protocol_error)?;
    if result["frame_count"].as_u64() != Some(expected_frames)
        || result["output_format"].as_str() != Some("avi")
        || output.exists()
    {
        return Err(ApiError::new(
            502,
            "INVALID_MODEL_OUTPUT",
            "原生视频帧数、容器或输出位置与请求不符。",
        ));
    }
    let b64 = result["b64_json"]
        .as_str()
        .ok_or_else(|| ApiError::new(502, "INVALID_MODEL_OUTPUT", "原生响应缺少视频数据。"))?;
    let avi_bytes = B64
        .decode(b64)
        .map_err(|_| ApiError::new(502, "INVALID_MODEL_OUTPUT", "原生视频 Base64 编码无效。"))?;
    let ffmpeg = resolve_ffmpeg()?;
    let parent = output
        .parent()
        .ok_or_else(|| ApiError::new(500, "NATIVE_VIDEO_ENCODE_FAILED", "无效的输出目录。"))?;
    let work = tempfile::Builder::new()
        .prefix("sd-video-")
        .tempdir_in(parent)?;
    let source = work.path().join("frames.avi");
    let encoded = work.path().join("clip.mp4");
    tokio::fs::write(&source, &avi_bytes).await?;

    let log_path = work.path().join("ffmpeg.log");
    let log_file = File::create(&log_path)?;
    let progress_path = work.path().join("progress.txt");
    let mut command = tokio::process::Command::new(&ffmpeg);
    command.args(["-nostdin", "-hide_banner", "-loglevel", "error", "-xerror", "-n"]);
    if preserve_audio {
        // H3's core can report 24 fps even when asked for 25. Keep every frame
        // and retime the soundtrack by the same ratio, preserving pitch.
        command.args(["-protocol_whitelist", "file,pipe", "-f", "avi", "-r"])
            .arg(expected_fps.to_string());
    }
    command.arg("-i").arg(&source).args(["-map", "0:v:0"]);
    if preserve_audio {
        command.args(["-map", "0:a:0?", "-c:a", "aac", "-b:a", "192k", "-ar", "48000",
            "-map_metadata", "-1", "-vf", "scale=out_range=tv", "-color_range", "tv",
            "-fps_mode", "passthrough", "-progress", "pipe:1"]);
        let samples = expected_frames * 48_000 / expected_fps;
        let tempo = expected_fps as f64 / source_fps as f64;
        command.arg("-af").arg(format!(
            "atempo={tempo},aresample=48000,apad,atrim=end_sample={samples}"
        ));
    } else {
        command.arg("-an");
    }
    command
        .args([
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-crf",
            "17",
            "-preset",
            "fast",
            "-movflags",
            "+faststart",
        ])
        .arg(&encoded)
        .stdin(Stdio::null())
        .stdout(if preserve_audio { Stdio::from(File::create(&progress_path)?) } else { Stdio::null() })
        .stderr(Stdio::from(log_file));

    // Spawn FFmpeg inside the owned process pool + Windows Job Object tree so
    // cancellation and timeout always confirm full tree termination.
    let process = engine.processes.spawn(&mut command).map_err(|e| {
        ApiError::new(
            503,
            "NATIVE_VIDEO_ENCODER_MISSING",
            format!("无法启动 ffmpeg：{}", e.message),
        )
    })?;
    #[cfg(windows)]
    let tree = match process.own_worker_tree() {
        Ok(tree) => tree,
        Err(err) => {
            process.stop().await?;
            return Err(err);
        }
    };

    let deadline = Instant::now() + Duration::from_secs(150);
    let outcome = loop {
        if cancel.is_cancelled() {
            break Err(ApiError::new(499, "ABORT_ERR", "独立推理已取消"));
        }
        if Instant::now() >= deadline {
            break Err(ApiError::new(
                504,
                "NATIVE_VIDEO_ENCODE_TIMEOUT",
                "MP4 编码超时。",
            ));
        }
        match process.exit_status() {
            Ok(Some(status)) => break Ok(status),
            Err(error) => break Err(error),
            Ok(None) => {}
        }
        tokio::select! {
            _ = cancel.cancelled() => break Err(ApiError::new(499, "ABORT_ERR", "独立推理已取消")),
            _ = tokio::time::sleep(Duration::from_millis(50)) => {}
        }
    };

    #[cfg(windows)]
    tree.retire().await?;
    process.stop().await?;

    let status = outcome?;
    if !status.success() {
        let detail = tokio::fs::read(&log_path)
            .await
            .map(|b| String::from_utf8_lossy(&b[..b.len().min(2048)]).into_owned())
            .unwrap_or_default();
        return Err(ApiError::new(502, "NATIVE_VIDEO_ENCODE_FAILED", detail));
    }
    if cancel.is_cancelled() {
        return Err(ApiError::new(499, "ABORT_ERR", "独立推理已取消"));
    }
    if preserve_audio {
        let progress = tokio::fs::read_to_string(progress_path).await?;
        if !progress.lines().any(|line| line == "progress=end")
            || progress.lines().filter_map(|line| line.strip_prefix("frame=")).next_back()
                .and_then(|value| value.trim().parse::<u64>().ok()) != Some(expected_frames)
        {
            return Err(protocol_error());
        }
    }
    tokio::fs::rename(&encoded, output).await?;
    Ok(())
}

struct LogMetrics {
    tensor_loads: u64,
    expert_times: HashMap<String, f64>,
    vae_times: HashMap<String, f64>,
}

fn parse_wan_log_metrics(log_text: &str) -> LogMetrics {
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

fn wan_diagnostic_path(job_id: &str, output: &Path, tier: &str) -> Option<PathBuf> {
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

fn moss_activation_reserve(input: &Value) -> u64 {
    let width = input["width"].as_u64().unwrap_or(1024);
    let height = input["height"].as_u64().unwrap_or(1024);
    if width.saturating_mul(height) > 1536 * 1024 { 2 * GIB } else { GIB }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct MossMemory {
    placement: WeightPlacement,
    budget_gib: u64,
}

impl MossMemory {
    fn fit(
        preferred: WeightPlacement,
        default_budget: u64,
        total: Option<u64>,
        available: Option<u64>,
        reserve: u64,
    ) -> Self {
        let ceiling = moss_staged_budget_gib(total, default_budget);
        let Some(available) = available else {
            return Self {
                placement: preferred,
                budget_gib: if preferred == WeightPlacement::MossStaged { ceiling } else { default_budget },
            };
        };
        let free_for_weights = available.saturating_sub(reserve) / GIB;
        if preferred == WeightPlacement::MossResident && free_for_weights >= MOSS_RESIDENT_WEIGHTS_GIB {
            return Self { placement: preferred, budget_gib: default_budget };
        }
        if matches!(preferred, WeightPlacement::MossResident | WeightPlacement::MossStaged)
            && free_for_weights >= default_budget
        {
            return Self { placement: WeightPlacement::MossStaged, budget_gib: ceiling.min(free_for_weights) };
        }
        Self { placement: WeightPlacement::Disk, budget_gib: default_budget.min(free_for_weights.max(1)) }
    }
}

fn moss_staged_budget_gib(vram_bytes: Option<u64>, default_gib: u64) -> u64 {
    const GIB: u64 = 1 << 30;
    if vram_bytes.is_some_and(|bytes| bytes >= 15 * GIB) {
        default_gib.max(12)
    } else {
        default_gib
    }
}

fn moss_spectrum_warmup(steps: u64) -> u64 {
    if steps >= 26 {
        8
    } else {
        4
    }
}

fn spectrum_flex(data: &Value) -> f64 {
    data["mossSpectrumFlexWindow"]
        .as_f64()
        .filter(|v| v.is_finite())
        .unwrap_or(0.00)
        .clamp(0.0, 2.0)
}

fn easycache_threshold(data: &Value) -> f64 {
    data["teaCacheThresh"]
        .as_f64()
        .filter(|v| v.is_finite())
        .unwrap_or(0.10)
        .clamp(0.0, 1.0)
}

fn moss_official_sigmas(steps: u64, shift: f64) -> Vec<f64> {
    // OpenMOSS MOSSImageScheduler (V2 nearest-grid schedule, total=1000, training_shift=1.0).
    const TOTAL: usize = 1000;
    let count = steps.max(1) as usize;
    let grid = |n: usize, s: f64| -> Vec<f64> {
        let lower = s / (TOTAL as f64 + s - 1.0);
        (0..n)
            .map(|i| {
                let v = if n == 1 {
                    1.0
                } else {
                    1.0 + (lower - 1.0) * (i as f64) / ((n - 1) as f64)
                };
                s * v / (1.0 + (s - 1.0) * v)
            })
            .collect()
    };
    let raw = grid(count, shift);
    let mut training = grid(TOTAL, 1.0);
    training.reverse();
    let mut sigmas = Vec::with_capacity(count + 1);
    for x in raw {
        let upper = training.partition_point(|&t| t < x).min(TOTAL - 1);
        let lower = upper.saturating_sub(1);
        let pick = if (x - training[lower]).abs() <= (training[upper] - x).abs() {
            training[lower]
        } else {
            training[upper]
        };
        let rounded = (pick * 1_000_000.0).round() / 1_000_000.0;
        if sigmas.last().copied() != Some(rounded) {
            sigmas.push(rounded);
        }
    }
    sigmas.push(0.0);
    sigmas
}

// Match the Anima Python FlowMatch grid before and after applying its shift.
// sd.cpp's discrete and SGM grids end at the unshifted training minimum instead.
fn anima_text_sigmas(scheduler: &str, steps: u64) -> Option<Vec<f32>> {
    let last = steps.checked_sub(1)?;
    let intervals = match scheduler {
        "normal" => last,
        "sgm_uniform" => steps,
        _ => return None,
    };
    let shift = |t: f32| 3.0 * t / (1.0 + 2.0 * t);
    let minimum = shift(1.0 / 1000.0);
    let step = (minimum - 1.0) / intervals.max(1) as f32;
    let sigmas = (0..steps).map(|index| {
        let t = if index <= intervals / 2 {
            1.0 + step * index as f32
        } else {
            minimum - step * (intervals - index) as f32
        };
        shift(t)
    });
    Some(sigmas.chain(std::iter::once(0.0)).collect())
}

fn set_image_vae_tiling(payload: &mut Value, resident_vram: bool) {
    let small_frame = ["width", "height"].iter().all(|&side| {
        payload[side].as_u64().is_some_and(|pixels| pixels <= 1536)
    });
    payload["vae_tiling_params"] = json!({"enabled": !(resident_vram && small_frame)});
}

fn image_payload(
    request: &Value,
    spec: &Value,
    mut images: Vec<String>,
    loras: &[Value],
    resident_vram: bool,
) -> Result<Value> {
    let data = &request["input"];
    let keyframe = spec["family"] == "keyframe";
    if keyframe && images.is_empty() {
        return Err(ApiError::new(400, "INVALID_IMAGE", "关键帧任务缺少参考图。"));
    }
    let mut guidance = json!({"txt_cfg": data["cfg"]});
    if let Some(distilled) = spec.get("distilledGuidance") {
        guidance["distilled_guidance"] = distilled.clone();
    }
    let mut sampling = json!({
        "sample_method": data["sampler"].as_str().unwrap_or("euler"),
        "sample_steps": data["steps"],
        "guidance": guidance,
    });
    if let Some(scheduler) = data["scheduler"].as_str() {
        sampling["scheduler"] = json!(if scheduler == "normal" { "discrete" } else { scheduler });
        // The two workers apply strength to image-conditioned passes separately.
        // Align the single-pass text route without changing refinement semantics.
        if spec["family"] == "anima" && data["hiresFix"] != true && images.is_empty()
            && let Some(sigmas) = data["steps"].as_u64().and_then(|steps| anima_text_sigmas(scheduler, steps))
        {
            sampling["custom_sigmas"] = json!(sigmas);
        }
    }
    if spec["family"] == "moss-image" {
        let preview = data["mossSampler"] == "er-sde";
        let defaults = if preview { &spec["mossPreview"] } else { spec };
        sampling["sample_method"] = json!(if preview { "er_sde" } else { "euler" });
        sampling["scheduler"] = if preview {
            defaults["scheduler"].clone()
        } else {
            let configured = spec["scheduler"].as_str().unwrap_or("discrete");
            json!(if configured == "normal" { "discrete" } else { configured })
        };
        sampling["sample_steps"] = data.get("steps").unwrap_or(&defaults["steps"]).clone();
        sampling["guidance"]["txt_cfg"] = data.get("cfg").unwrap_or(&defaults["cfg"]).clone();
        sampling["flow_shift"] = spec["shift"].clone();
        if !preview {
            let steps = sampling["sample_steps"].as_u64().unwrap_or(50);
            let shift = spec["shift"].as_f64().unwrap_or(5.0);
            sampling["custom_sigmas"] = json!(moss_official_sigmas(steps, shift));
        }
        // The pinned image program skips layer 22 on the MOSS negative predictor.
        // The API's SLG fields control a separate operation.
    }
    if spec["sigmas"] == "minimax-h3-image" {
        sampling["custom_sigmas"] = json!(H3_PDD);
    } else if let Some(sigmas) = spec["sampleSigmas"].as_array() {
        let mut sigmas = sigmas.clone();
        sigmas.push(json!(0));
        sampling["custom_sigmas"] = json!(sigmas);
    }
    let prompt = data["prompt"].as_str().ok_or_else(protocol_error)?;
    let prompt = if spec["lora"] == true {
        parse_lora_prompt(prompt)?.0
    } else if spec["family"] == "moss-image" {
        escape_moss_literal_prompt(prompt)
    } else {
        prompt.to_owned()
    };
    let mut payload = json!({
        "prompt": prompt,
        "negative_prompt": data["negativePrompt"].as_str().unwrap_or(""),
        "seed": data["seed"],
        "width": data["width"],
        "height": data["height"],
        "batch_count": 1,
        "sample_params": sampling,
        "output_format": "png",
        "preview": "proj",
        "preview_interval": 2,
    });
    if spec["family"] == "moss-image" {
        // 512x512 tiling curbs the 256x256 local GroupNorm highlight glow while preserving
        // FLUX.2 shadow depth and VRAM headroom on 1536x1536 frames.
        payload["vae_tiling_params"] = json!({
            "enabled": true,
            "tile_size_w": 512,
            "tile_size_h": 512,
        });
    } else {
        set_image_vae_tiling(&mut payload, resident_vram);
    }
    if spec["family"] == "moss-image" && data["mossAcceleration"] == "spectrum" {
        let flex = spectrum_flex(data);
        let steps = payload["sample_params"]["sample_steps"].as_u64().unwrap_or(50);
        let warmup = moss_spectrum_warmup(steps);
        payload["cache_mode"] = json!("spectrum");
        payload["cache_option"] = json!(format!("warmup={warmup},window=2,flex={flex:.2},stop=0.80"));
    }
    if spec["family"] == "anima" {
        if data["teaCache"] == true {
            let threshold = easycache_threshold(data);
            let (start, end) = if threshold >= 0.18 {
                (0.10, 0.95)
            } else if threshold >= 0.14 {
                (0.12, 0.95)
            } else {
                (0.12, 0.95)
            };
            payload["cache_mode"] = json!("easycache");
            payload["cache_option"] = json!(format!("threshold={threshold:.3},start={start:.2},end={end:.2}"));
        }
        if let Some(image) = images.pop() {
            payload["init_image"] = json!(image);
            payload["strength"] = data["denoisingStrength"].clone();
        }
    } else if !images.is_empty() {
        payload["ref_images"] = json!(images);
    }
    if !loras.is_empty() {
        payload["lora"] = json!(loras.iter().map(|lora| -> Result<_> {
            let name = Path::new(lora["path"].as_str().ok_or_else(invalid_lora)?)
                .file_name().and_then(|name| name.to_str()).ok_or_else(invalid_lora)?;
            Ok(json!({"path": name, "multiplier": lora["strength"], "is_high_noise": false}))
        }).collect::<Result<Vec<_>>>()?);
    }
    Ok(payload)
}

async fn execute_image(
    inner: &Inner,
    server: &mut SdCppServer,
    job: &Arc<Job>,
    request: &Value,
    spec: &Value,
    components: &BTreeMap<String, (PathBuf, String)>,
    output: &Path,
    reused: bool,
    standalone_upscale: Option<Value>,
    cancel: &CancellationToken,
) -> Result<(Value, Option<Arc<Vec<u8>>>)> {
    let data = &request["input"];
    let model_id = data["modelId"].as_str().unwrap_or("");
    let h3_image = model_id == "minimax-h3-image-q4";
    let buffer_png = matches!(spec["family"].as_str(), Some("anima" | "moss-image"));
    set_stage(job, "preparing_image").await;

    let mut source_paths: Vec<PathBuf> = Vec::new();
    if standalone_upscale.is_none() && let Some(p) = request["inputImagePath"].as_str() {
        source_paths.push(PathBuf::from(p));
    }
    if let Some(arr) = request["referenceImagePaths"].as_array() {
        for item in arr {
            if let Some(p) = item.as_str() {
                source_paths.push(PathBuf::from(p));
            }
        }
    }
    let ref_count = source_paths.len();
    let manual = request["maskImagePath"].as_str().map(PathBuf::from);
    let semantic = data["maskPrompt"].as_str().filter(|prompt| !prompt.trim().is_empty()).map(str::to_owned);
    let mask_root = request["maskModelDir"].as_str().map(PathBuf::from);
    let threshold = data["maskThreshold"].as_f64().unwrap_or(0.45);
    let grow = data["growMaskBy"].as_u64().unwrap_or(8).min(64) as u32;
    let size = (data["width"].as_u64().ok_or_else(protocol_error)? as u32,
                data["height"].as_u64().ok_or_else(protocol_error)? as u32);
    let inpaint_mode = if manual.is_some() { Some("manual") }
        else if semantic.is_some() { Some("clipseg") } else { None };
    let cancel_img = cancel.clone();
    let clipseg = inner.native.clipseg.clone();
    let (refs, mut composite) = tokio::task::spawn_blocking(move || -> Result<_> {
        let mut encoded = Vec::with_capacity(source_paths.len());
        let mut composite = None;
        for (index, source) in source_paths.into_iter().enumerate() {
            if cancel_img.is_cancelled() {
                return Err(ApiError::new(499, "ABORT_ERR", "独立推理已取消"));
            }
            let image = open_still_image(&source)?;
            if index == 0 && inpaint_mode.is_some() {
                let source_dimensions = (image.width(), image.height());
                let reference = DynamicImage::ImageRgb8(anima_inpaint::fit_reference(&image, size));
                let mask = if let Some(path) = manual.as_deref() {
                    anima_inpaint::manual_mask(open_still_image(path)?, source_dimensions, size, grow, &cancel_img)?
                } else {
                    let prompt = semantic.as_deref().ok_or_else(protocol_error)?;
                    let models_root = mask_root.as_deref().and_then(Path::parent).ok_or_else(protocol_error)?;
                    super::clipseg_onnx::generate_mask(
                        &clipseg, models_root, &reference, prompt, threshold, grow, &cancel_img,
                    )?
                };
                encoded.push(encode_fast_png(&reference)?);
                composite = Some(Arc::new(anima_inpaint::Composite::new(reference.into_rgb8(), mask)?));
                continue;
            }
            let prepared = if h3_image {
                pad_image_gray(&image, 1024, 1024)
            } else {
                image
            };
            encoded.push(encode_fast_png(&prepared)?);
        }
        Ok((encoded, composite))
    })
    .await
    .map_err(|_| ApiError::new(500, "INVALID_IMAGE", "关键帧参考图预处理失败"))??;

    let loras = request["loras"].as_array().map_or(&[][..], Vec::as_slice);
    // Keep MOSS tiled across placements. Untiled FLUX.2 decoding lifts shadows and
    // washes out chroma/contrast across the full frame (verified MAE=10.78 on identical latents).
    let untile_anima = server.identity.placement == WeightPlacement::AnimaResident;
    let mut payload = image_payload(request, spec, refs, loras, untile_anima)?;
    if let Some(composite) = &composite {
        payload["mask_image"] = json!(encode_fast_png(&DynamicImage::ImageLuma8(composite.mask.clone()))?);
    }
    let hires = spec["family"] == "anima" && data["hiresFix"] == true;
    let sharpen_anima = spec["family"] == "anima" && !hires && composite.is_none() && request["inputImagePath"].is_null();
    let mut pixel_only = false;
    let hires_observation = if hires {
        let upscaler = data["hiresUpscaler"].as_str().ok_or_else(protocol_error)?;
        let (target, mut observation) = anima_hires(spec, data)?;
        pixel_only = upscaler == "Remacri";
        let resized = if pixel_only { output.to_owned() } else { output.with_file_name("hires-init.png") };
        if let Some(upscale) = standalone_upscale {
            observation["upscale"] = upscale;
        } else {
            let base = output.with_file_name("hires-base.png");
            let base_style = composite.clone().map_or(ImagePassOutput::Original, ImagePassOutput::CompositeAnima);
            execute_image_pass(server, job, &payload, Some(&base), base_style, cancel).await?;
            if let Some(model) = request["upscaleModelPath"].as_str() {
                observation["upscale"] = upscale::run_esrgan_upscale(inner, job, upscale::UpscaleRequest {
                    model: Path::new(model), source: &base, output: &resized, target, moss_scale: None, source_dimensions: None,
                }, cancel).await?;
            } else {
                upscale::lanczos_png(base, resized.clone(), target, cancel).await?;
            }
        }
        if !pixel_only {
            payload["init_image"] = json!(B64.encode(tokio::fs::read(&resized).await?));
            if let Some(base_composite) = composite.take() {
                let resized = tokio::task::spawn_blocking(move || -> Result<_> {
                    let next = base_composite.resized(target);
                    let encoded = encode_fast_png(&DynamicImage::ImageLuma8(next.mask.clone()))?;
                    Ok((Arc::new(next), encoded))
                }).await.map_err(|_| protocol_error())??;
                composite = Some(resized.0);
                payload["mask_image"] = json!(resized.1);
            }
            configure_anima_refinement(&mut payload, data, target, untile_anima);
        }
        Some(observation)
    } else {
        None
    };
    let sharpening = if composite.is_none() && hires && data["hiresUpscaler"] == "4x-UltraSharp" {
        anima_rcas::HIRES_STRENGTH
    } else if sharpen_anima {
        anima_rcas::STRENGTH
    } else {
        0.0
    };
    let output_style = if let Some(composite) = composite {
        ImagePassOutput::CompositeAnima(composite)
    } else if sharpening > 0.0 {
        ImagePassOutput::SharpenAnima(sharpening)
    } else if spec["family"] == "moss-image"
        && !server.identity.text_encoder_cpu
        && server.identity.backend.starts_with("cuda")
    {
        ImagePassOutput::CheckMoss
    } else {
        ImagePassOutput::Original
    };
    let png = if pixel_only {
        set_stage(job, "saving").await;
        None
    } else {
        execute_image_pass(server, job, &payload, (!buffer_png).then_some(output), output_style, cancel).await?
    };

    let diff_sha = components.get("diffusion-model").map(|(_, sha)| sha.as_str()).unwrap_or("");
    let mut observation = json!({
        "adapter": model_id,
        "modelSha256": diff_sha,
        "memoryPolicy": if server.identity.placement.resident() { "resident" } else { "offload" },
        "modelIdentityScope": "full-byte-chunk-sha256",
        "weightReuse": reused,
        "modelReused": reused,
        "contextId": server.context_id,
        "loadCount": server.loads,
        "workerPid": server.pid,
        "contextJobs": server.completed,
        "referenceCount": ref_count,
        "runner": "sd-cpp",
    });
    if buffer_png {
        if !server.identity.placement.resident() {
            observation["vramBudgetGiB"] = json!(server.identity.budget_gib);
        }
        observation["prewarmed"] = json!(reused && server.prewarmed);
    }
    server.prewarmed = false;
    if let Some(mode) = inpaint_mode {
        observation["inpaintMode"] = json!(mode);
    }
    if sharpening > 0.0 {
        observation["rcasStrength"] = json!(sharpening);
    }
    if sharpen_anima {
        if payload["sample_params"]["custom_sigmas"].is_array() {
            observation["samplingRevision"] = json!("anima-python-flowmatch-v1");
        }
    }
    if spec["family"] == "moss-image" {
        observation["mossWeightPlacement"] = json!(match server.identity.placement {
            WeightPlacement::MossResident => "resident",
            WeightPlacement::MossStaged => "staged",
            _ => "disk",
        });
        if server.identity.placement == WeightPlacement::MossStaged {
            observation["mossWeightIdleSeconds"] = json!(MOSS_STAGED_TTL_SECS);
        }
        observation["mossAcceleration"] = if payload["cache_mode"] == "spectrum" {
            let steps = payload["sample_params"]["sample_steps"].as_u64().unwrap_or(50);
            let warmup = moss_spectrum_warmup(steps);
            json!({"algorithm":"sd-cpp-spectrum","requested":true,"effective":"spectrum",
                "warmupSteps":warmup,"windowSize":2,"flexWindow":spectrum_flex(data),"stopPercent":0.80,
                "performanceVerified":false,"qualityVerified":false})
        } else {
            json!({"algorithm":"off","requested":false})
        };
    } else if payload["cache_mode"] == "easycache" {
        observation["cacheMode"] = json!("easycache");
        observation["teaCacheThresh"] = json!(easycache_threshold(data));
    }
    if server.identity.int8_fused {
        observation["quantization"] = json!("w8a8-int8");
        observation["animaPrepacked"] = json!(server.anima_prepacked);
    }
    if server.identity.text_encoder_cpu {
        observation["textEncoderCpu"] = json!(true);
    }
    if server.ada_kernels {
        observation["cudaKernels"] = json!("ada-h256-v1");
    }
    if let Some(Value::Object(hires)) = hires_observation {
        observation.as_object_mut().unwrap().extend(hires);
    }
    if let Some((_, transport)) = &png {
        observation["imageTransport"] = json!(transport);
    }
    Ok((observation, png.map(|(bytes, _)| Arc::new(bytes))))
}

fn anima_hires(spec: &Value, data: &Value) -> Result<((u32, u32), Value)> {
    let width = data["width"].as_u64().ok_or_else(protocol_error)? as u32;
    let height = data["height"].as_u64().ok_or_else(protocol_error)? as u32;
    let scale = data["hiresScale"].as_f64().ok_or_else(protocol_error)?;
    let upscaler = data["hiresUpscaler"].as_str().ok_or_else(protocol_error)?;
    let target = adapters::anima_hires_dimensions(spec, width, height, scale);
    Ok((target, json!({"hiresFix":true, "hiresOnly":data["hiresOnly"] == true,
        "hiresUpscaler":upscaler,"hiresScale":scale,"hiresWidth":target.0,"hiresHeight":target.1})))
}

fn configure_anima_refinement(payload: &mut Value, data: &Value, target: (u32, u32), resident_vram: bool) {
    payload["width"] = json!(target.0);
    payload["height"] = json!(target.1);
    set_image_vae_tiling(payload, resident_vram);
    payload["strength"] = data["hiresDenoise"].clone();
    let sample = &mut payload["sample_params"];
    if let Some(steps) = data["hiresSteps"].as_u64().filter(|steps| *steps > 0) {
        sample["sample_steps"] = json!(steps);
    }
    if let Some(cfg) = data["hiresCfg"].as_f64().filter(|cfg| *cfg > 0.) {
        sample["guidance"]["txt_cfg"] = json!(cfg);
    }
    if data["hiresUpscaler"] == "4x-UltraSharp" {
        sample["sample_method"] = json!("euler");
        sample["scheduler"] = json!("discrete"); // sd.cpp name for Normal
        sample["flow_shift"] = json!(3.0);
    }
}


/// MOSS prompts are natural-language/tag descriptions (and optional layout JSON) without WebUI
/// emphasis syntax; escaping unescaped delimiters preserves literal characters such as
/// `(arknights)` and `[x1, y1, x2, y2]` and avoids sd.cpp attention-weight parsing artifacts.
fn escape_moss_literal_prompt(prompt: &str) -> String {
    let mut out = String::with_capacity(prompt.len());
    let mut escaped = false;
    for ch in prompt.chars() {
        if escaped {
            out.push(ch);
            escaped = false;
            continue;
        }
        if ch == '\\' {
            out.push(ch);
            escaped = true;
            continue;
        }
        if matches!(ch, '(' | ')' | '[' | ']') {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

/// Fast (<1 ms) strided RGB detector for catastrophic neon-green high-TV corruption caused by
/// rare upstream ggml-cuda fusion blowups during Qwen3.5-9B text encoding on MOSS.
fn moss_output_corrupted(image: &DynamicImage) -> bool {
    let rgb = image.to_rgb8();
    let (w, h) = rgb.dimensions();
    if w < 16 || h < 16 {
        return false;
    }
    let stride = 4usize;
    let mut samples = 0u64;
    let mut neon_green = 0u64;
    let mut clipped = 0u64;
    let mut tv_sum = 0u64;
    let mut tv_pairs = 0u64;
    for y in (0..h - 1).step_by(stride) {
        for x in (0..w - 1).step_by(stride) {
            let [r, g, b] = rgb.get_pixel(x, y).0;
            samples += 1;
            if g >= 180 && g >= r.saturating_add(60) && g >= b.saturating_add(60) {
                neon_green += 1;
            }
            if r >= 250 || g >= 250 || b >= 250 {
                clipped += 1;
            }
            let [rx, gx, bx] = rgb.get_pixel(x + 1, y).0;
            let [ry, gy, by] = rgb.get_pixel(x, y + 1).0;
            tv_sum += (r.abs_diff(rx) as u64 + g.abs_diff(gx) as u64 + b.abs_diff(bx) as u64)
                + (r.abs_diff(ry) as u64 + g.abs_diff(gy) as u64 + b.abs_diff(by) as u64);
            tv_pairs += 6;
        }
    }
    if samples == 0 || tv_pairs == 0 {
        return false;
    }
    let neon_green_ratio = neon_green as f64 / samples as f64;
    let clip_ratio = clipped as f64 / samples as f64;
    let mean_tv = tv_sum as f64 / tv_pairs as f64;
    neon_green_ratio >= 0.12 && clip_ratio >= 0.15 && mean_tv >= 12.0
}

enum ImagePassOutput {
    Original,
    CheckMoss,
    SharpenAnima(f32),
    CompositeAnima(Arc<anima_inpaint::Composite>),
}

async fn execute_image_pass(
    server: &mut SdCppServer,
    job: &Arc<Job>,
    payload: &Value,
    output: Option<&Path>,
    output_style: ImagePassOutput,
    cancel: &CancellationToken,
) -> Result<Option<(Vec<u8>, &'static str)>> {
    let width = payload["width"].as_u64().ok_or_else(protocol_error)? as u32;
    let height = payload["height"].as_u64().ok_or_else(protocol_error)? as u32;
    let steps = payload["sample_params"]["sample_steps"].as_u64().ok_or_else(protocol_error)?;
    let log_offset = std::fs::metadata(server.log_path()).map(|m| m.len()).unwrap_or(0);
    let mut commit = CommitTracker::new();
    if cancel.is_cancelled() {
        return Err(ApiError::new(499, "ABORT_ERR", "独立推理已取消"));
    }

    set_stage(job, "sampling").await;
    {
        let mut state = job.state.lock().await;
        if state.status == "running" {
            state.progress = None;
            state.preview_data_url = None;
        }
    }
    commit.observe();
    let accepted = match tokio::select! {
        biased;
        _ = cancel.cancelled() => return Err(closed()),
        result = server.request_json(reqwest::Method::POST, "/sdcpp/v1/img_gen", Some(payload), Duration::from_secs(40)) => result,
    } {
        Ok(val) => val,
        Err(failure) => {
            return Err(build_failure(
                server,
                &format!("原生图像任务提交失败。{}", failure.description()),
                &FailureContext {
                    log_path: &server.log_path(),
                    log_offset,
                    stage: "sampling",
                    commit: &commit,
                    diagnostic_file: None,
                    video: false,
                },
            )
            .await);
        }
    };
    let job_path = accepted_job_path(&accepted)?;
    let result_query = match &output_style {
        ImagePassOutput::SharpenAnima(strength) => format!("result=png&rcas={strength}"),
        _ => "result=png".into(),
    };

    let deadline = Instant::now() + Duration::from_secs(40 * 60);
    let mut last_step: Option<u64> = None;
    let mut last_preview = None;
    let mut decoding = false;
    let response = async {
        loop {
            if Instant::now() >= deadline {
                return Err(build_failure(
                    server,
                    "关键帧任务超过 40 分钟。",
                    &FailureContext {
                        log_path: &server.log_path(),
                        log_offset,
                        stage: "sampling",
                        commit: &commit,
                        diagnostic_file: None,
                        video: false,
                    },
                )
                .await);
            }
            commit.observe();
            if server.process.exit_status()?.is_some() {
                return Err(build_failure(
                    server,
                    "关键帧 CUDA 进程已退出。",
                    &FailureContext {
                        log_path: &server.log_path(),
                        log_offset,
                        stage: "sampling",
                        commit: &commit,
                        diagnostic_file: None,
                        video: false,
                    },
                )
                .await);
            }
            let path = job_poll_path(&job_path, &result_query, last_preview);
            let state = match server.request(reqwest::Method::GET, &path, None, Duration::from_secs(20)).await {
                Ok(WorkerResponse::Png { bytes, server_rcas }) => {
                    return Ok((bytes, "sd-cpp-png", server_rcas));
                }
                Ok(WorkerResponse::Json(value)) => value,
                Err(_) => {
                    return Err(build_failure(
                        server,
                        "关键帧 CUDA 进程在出图时中断。",
                        &FailureContext {
                            log_path: &server.log_path(),
                            log_offset,
                            stage: "sampling",
                            commit: &commit,
                            diagnostic_file: None,
                            video: false,
                        },
                    )
                    .await);
                }
            };
            if state["progress"]["stage"] == "vae_decode" && !decoding {
                set_stage(job, "decoding").await;
                decoding = true;
            }
            if let Some((step, total)) = image_sample_progress(&state["progress"], steps)
                && last_step.is_none_or(|prev| step > prev)
            {
                last_step = Some(step);
                let preview = read_job_preview(&state["preview"], &mut last_preview);
                set_progress(job, step, total, preview).await;
            }
            match state["status"].as_str() {
                Some("completed") => {
                    let b64 = state["result"]["images"][0]["b64_json"].as_str()
                        .filter(|data| data.len() <= output::MAX_PNG_BYTES.div_ceil(3) * 4)
                        .ok_or_else(protocol_error)?;
                    return Ok((B64.decode(b64).map_err(|_| protocol_error())?, "sd-cpp-base64", false));
                }
                Some("failed" | "cancelled") => {
                    let err_detail = job_error_message(&state);
                    return Err(build_failure(
                        server,
                        &format!("原生图像生成失败。{err_detail}"),
                        &FailureContext {
                            log_path: &server.log_path(),
                            log_offset,
                            stage: "sampling",
                            commit: &commit,
                            diagnostic_file: None,
                            video: false,
                        },
                    )
                    .await);
                }
                _ => {}
            }
            tokio::time::sleep(Duration::from_millis(80)).await;
        }
    };
    let (png_bytes, transport, server_rcas) = tokio::select! {
        biased;
        _ = cancel.cancelled() => {
            cancel_server_job(server, &job_path).await;
            return Err(closed());
        }
        result = response => result?,
    };

    set_stage(job, "saving").await;
    verify_unlocked_leases(&server.leases, cancel).await?;

    if png_bytes.is_empty() || png_bytes.len() > output::MAX_PNG_BYTES {
        return Err(protocol_error());
    }
    let expected_dims = (width, height);
    let output_path = output.map(Path::to_owned);
    let cancel_save = cancel.clone();
    let result = tokio::task::spawn_blocking(move || -> Result<_> {
        if cancel_save.is_cancelled() {
            return Err(ApiError::new(499, "ABORT_ERR", "独立推理已取消"));
        }
        let png_bytes = match &output_style {
            ImagePassOutput::SharpenAnima(strength) => anima_rcas::finish(png_bytes, expected_dims, *strength, server_rcas, &cancel_save)?,
            ImagePassOutput::CompositeAnima(composite) => composite.paste_png(&png_bytes, &cancel_save)?,
            ImagePassOutput::Original | ImagePassOutput::CheckMoss => {
                let reader = image::ImageReader::with_format(Cursor::new(&png_bytes), ImageFormat::Png);
                let dims = reader
                    .into_dimensions()
                    .map_err(|_| ApiError::new(502, "INVALID_MODEL_OUTPUT", "关键帧 PNG 格式无效。"))?;
                if dims != expected_dims {
                    return Err(ApiError::new(
                        502,
                        "INVALID_MODEL_OUTPUT",
                        "关键帧画布或文件格式与任务不一致。",
                    ));
                }
                let decoded = image::load_from_memory_with_format(&png_bytes, ImageFormat::Png)
                    .map_err(|_| ApiError::new(502, "INVALID_MODEL_OUTPUT", "关键帧 PNG 解码失败。"))?;
                if matches!(output_style, ImagePassOutput::CheckMoss) && moss_output_corrupted(&decoded) {
                    return Err(ApiError::new(
                        502,
                        MOSS_CORRUPTED_OUTPUT_CODE,
                        "检测到 MOSS GPU 文本编码异常输出，准备切换到 CPU 文本编码重试。",
                    ));
                }
                png_bytes
            }
        };
        if cancel_save.is_cancelled() {
            return Err(ApiError::new(499, "ABORT_ERR", "独立推理已取消"));
        }
        if let Some(path) = output_path {
            let mut out = std::fs::OpenOptions::new().write(true).create_new(true).open(path)?;
            out.write_all(&png_bytes)?;
            Ok(None)
        } else {
            Ok(Some((png_bytes, transport)))
        }
    })
    .await
    .map_err(|_| ApiError::new(500, "INVALID_MODEL_OUTPUT", "关键帧保存未完成"))??;

    server.completed += 1;
    server.last_image_at = Some(Instant::now());
    Ok(result)
}

fn image_sample_progress(progress: &Value, requested_steps: u64) -> Option<(u64, u64)> {
    if progress["unit"] != "steps" || progress["stage"].as_str().is_some_and(|stage| stage != "sampling") {
        return None;
    }
    let total = progress["total"].as_u64().unwrap_or(requested_steps);
    progress["completed"].as_u64().filter(|step| total > 0 && *step <= total).map(|step| (step, total))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct PreviewCursor {
    step: u64,
    pass: Option<u64>,
}

impl PreviewCursor {
    fn from_json(preview: &Value) -> Option<Self> {
        Some(Self { step: preview["step"].as_u64()?, pass: preview["pass"].as_u64() })
    }
}

fn accepted_job_path(accepted: &Value) -> Result<String> {
    let id = accepted["id"].as_str().filter(|id| prewarm::valid_job_id(id))
        .ok_or_else(protocol_error)?;
    Ok(format!("/sdcpp/v1/jobs/{id}"))
}

fn job_poll_path(path: &str, query: &str, preview: Option<PreviewCursor>) -> String {
    let mut url = format!("{path}?{query}");
    if let Some(cursor) = preview {
        url.push_str(&format!("&after_preview={}", cursor.step));
        if let Some(pass) = cursor.pass {
            url.push_str(&format!("&after_preview_pass={pass}"));
        }
    }
    url
}

fn read_job_preview(preview: &Value, last: &mut Option<PreviewCursor>) -> Option<String> {
    let cursor = PreviewCursor::from_json(preview)?;
    let bytes = preview["b64_json"].as_str()?;
    if *last == Some(cursor) {
        return None;
    }
    *last = Some(cursor);
    encode_preview_jpeg(bytes)
}

fn job_error_message(status: &Value) -> String {
    status["error"]["message"].as_str().or_else(|| status["error"].as_str())
        .unwrap_or("").chars().take(400).collect()
}

async fn cancel_server_job(server: &SdCppServer, path: &str) {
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

fn h3_turbo_prompt(prompt: &str, steps: u64) -> Result<String> {
    if !matches!(steps, 4 | 8) || LORA_TAG.is_match(prompt) {
        return Err(invalid_lora());
    }
    Ok(format!("{prompt} <lora:turbo-{steps}:1.0>"))
}

fn h3_video_payload(input: &Value) -> Result<Value> {
    let tagged = h3_turbo_prompt(input["prompt"].as_str().ok_or_else(protocol_error)?,
        input["steps"].as_u64().ok_or_else(protocol_error)?)?;
    // The CLI accepts prompt tags. The pinned async server takes the same
    // binding in its structured LoRA array.
    let (prompt, loras) = parse_lora_prompt(&tagged)?;
    let (name, multiplier) = loras[0];
    Ok(json!({
        "prompt": prompt,
        "lora": [{"path": format!("{name}.safetensors"), "multiplier": multiplier, "is_high_noise": false}],
        "sample_params": {
            "sample_steps": input["steps"],
            "guidance": {"txt_cfg": 1.0}
        }
    }))
}

async fn execute_video(
    engine: &Engine,
    server: &mut SdCppServer,
    job: &Arc<Job>,
    request: &Value,
    spec: &Value,
    components: &BTreeMap<String, (PathBuf, String)>,
    output: &Path,
    reused: bool,
    context_budget: u64,
    tile: u64,
    tier: &str,
    cancel: &CancellationToken,
) -> Result<Value> {
    let data = &request["input"];
    let model_id = data["modelId"].as_str().ok_or_else(protocol_error)?;
    let h3 = model_id == adapters::H3_VIDEO;
    let width = data["width"].as_u64().ok_or_else(protocol_error)? as u32;
    let height = data["height"].as_u64().ok_or_else(protocol_error)? as u32;
    let total = data["steps"].as_u64().ok_or_else(protocol_error)?;
    let frames = data["frames"].as_u64().ok_or_else(protocol_error)?;
    let fps = data["fps"].as_u64().ok_or_else(protocol_error)?;
    let half = total / 2;

    let diagnostic = if h3 { None } else { wan_diagnostic_path(&job.id, output, tier) };
    let mut commit = CommitTracker::new();
    set_stage(job, "preparing_image").await;

    let init_path = request["inputImagePath"].as_str().map(PathBuf::from);
    let last_path = request["lastFramePath"].as_str().map(PathBuf::from);
    if init_path.is_none() && (!h3 || last_path.is_some()) {
        return Err(ApiError::new(400, "MODEL_INPUT_MODE", "所选视频模式需要首帧。"));
    }
    let has_last = last_path.is_some();

    let cancel_img = cancel.clone();
    let (init_b64, end_b64) =
        tokio::task::spawn_blocking(move || -> Result<_> {
            let encode = |path: PathBuf| {
                if cancel_img.is_cancelled() { return Err(closed()); }
                let image = fit_image_rgb(&open_still_image(&path)?, width, height);
                encode_fast_png(&image)
            };
            Ok((init_path.map(encode).transpose()?, last_path.map(encode).transpose()?))
        })
        .await
        .map_err(|_| ApiError::new(500, "INVALID_IMAGE", "视频首尾帧预处理失败"))??;

    let mut params = if h3 { h3_video_payload(data)? } else { json!({
        "prompt": data["prompt"],
        "moe_boundary": spec["boundaryRatio"],
        "sample_params": {
            "scheduler": "discrete",
            "sample_method": "euler",
            "sample_steps": half,
            "flow_shift": 5.0,
            "custom_sigmas": lightx2v_sigmas(total),
            "guidance": {"txt_cfg": 1.0},
        },
        "high_noise_sample_params": {
            "sample_method": "euler",
            "sample_steps": half,
            "guidance": {"txt_cfg": 1.0},
        },
        "vae_tiling_params": {
            "enabled": true,
            "temporal_tiling": true,
            "tile_size_w": tile,
            "tile_size_h": tile,
            "target_overlap": 0.25,
        },
        "preview": "proj",
        "preview_interval": 1,
    }) };
    params["width"] = json!(width);
    params["height"] = json!(height);
    params["seed"] = data["seed"].clone();
    params["video_frames"] = json!(frames);
    params["fps"] = json!(fps);
    params["output_format"] = json!("avi");
    params["output_compression"] = json!(100);
    if let Some(init) = init_b64 {
        params["init_image"] = json!(init);
    }
    if let Some(end) = end_b64 {
        params["end_image"] = json!(end);
    }

    if cancel.is_cancelled() {
        return Err(ApiError::new(499, "ABORT_ERR", "独立推理已取消"));
    }

    let log_offset = std::fs::metadata(server.log_path())
        .map(|m| m.len())
        .unwrap_or(0);
    let mut job_stage = String::from("submitting");
    commit.observe();

    let submitted = match tokio::select! {
        biased;
        _ = cancel.cancelled() => return Err(closed()),
        result = server.request_json(reqwest::Method::POST, "/sdcpp/v1/vid_gen", Some(&params), Duration::from_secs(30)) => result,
    } {
        Ok(val) => val,
        Err(err) => {
            return Err(build_failure(
                server,
                &err.description(),
                &FailureContext {
                    log_path: &server.log_path(),
                    log_offset,
                    stage: &job_stage,
                    commit: &commit,
                    diagnostic_file: diagnostic.as_deref(),
                    video: true,
                },
            )
            .await);
        }
    };
    let job_path = accepted_job_path(&submitted)?;

    let mut step = 0u64;
    let mut last_preview = None;
    let mut stage_name: Option<String> = None;
    let deadline = Instant::now() + Duration::from_secs(2 * 60 * 60);
    let mut last_contact = Instant::now();
    let mut fetch_result = false;

    let observe = async {
        loop {
            if Instant::now() >= deadline {
                return Err(build_failure(
                    server,
                    "原生视频单镜头超过两小时。",
                    &FailureContext {
                        log_path: &server.log_path(),
                        log_offset,
                        stage: &job_stage,
                        commit: &commit,
                        diagnostic_file: diagnostic.as_deref(),
                        video: true,
                    },
                )
                .await);
            }
            commit.observe();
            if let Some(status) = server.process.exit_status()? {
                let code_str = status
                    .code()
                    .map(|c| c.to_string())
                    .unwrap_or_else(|| "unknown".into());
                return Err(build_failure(
                    server,
                    &format!("原生视频执行器退出（{code_str}）。"),
                    &FailureContext {
                        log_path: &server.log_path(),
                        log_offset,
                        stage: &job_stage,
                        commit: &commit,
                        diagnostic_file: diagnostic.as_deref(),
                        video: true,
                    },
                )
                .await);
            }
            let path = if fetch_result {
                job_path.clone()
            } else {
                job_poll_path(&job_path, "result=status&preview=1", last_preview)
            };
            let status = match server
                .request_json(
                    reqwest::Method::GET,
                    &path,
                    None,
                    Duration::from_secs(15),
                )
                .await
            {
                Ok(val) => {
                    last_contact = Instant::now();
                    val
                }
                Err(err) => {
                    // Read-only poll may retry transient transport hiccups within 45s.
                    if err.is_transport()
                        && server.process.exit_status()?.is_none()
                        && last_contact.elapsed() < Duration::from_secs(45)
                    {
                        tokio::time::sleep(Duration::from_millis(400)).await;
                        continue;
                    }
                    return Err(build_failure(
                        server,
                        &format!("原生视频执行器连接中断：{}", err.description()),
                        &FailureContext {
                            log_path: &server.log_path(),
                            log_offset,
                            stage: &job_stage,
                            commit: &commit,
                            diagnostic_file: diagnostic.as_deref(),
                            video: true,
                        },
                    )
                    .await);
                }
            };

            let progress = &status["progress"];
            if let Some(st) = progress["stage"].as_str()
                && stage_name.as_deref() != Some(st)
            {
                stage_name = Some(st.to_owned());
                job_stage = st.chars().take(32).collect();
                let mapped = match st {
                    "sampling" => "sampling",
                    "conditioning" => "encoding",
                    "vae_decode" => "decoding",
                    "encoding" => "saving",
                    _ => "preparing_image",
                };
                set_stage(job, mapped).await;
            }

            let preview_obj = &status["preview"];
            let preview_url = read_job_preview(preview_obj, &mut last_preview);

            let mut new_step = step;
            if progress["unit"].as_str() == Some("steps")
                && let Some(completed) = progress["completed"].as_u64()
            {
                let base = if !h3 && progress["detail"].as_str() == Some("low_noise") {
                    half
                } else {
                    0
                };
                new_step = total.min(new_step.max(base + completed));
            }
            if !h3 && let Some(PreviewCursor { step: pstep, pass: Some(pass @ (1 | 2)) }) = PreviewCursor::from_json(preview_obj)
                && pstep > 0
                && pstep <= half
            {
                new_step = new_step.max((pass - 1) * half + pstep);
            }
            if (step > 0 && matches!(stage_name.as_deref(), Some("vae_decode" | "encoding")))
                || status["status"].as_str() == Some("completed")
            {
                new_step = total;
            }
            if new_step > step || preview_url.is_some() {
                step = new_step;
                set_progress(job, step, total, preview_url).await;
            }

            match status["status"].as_str() {
                Some("completed") if status["result"].is_object() => return Ok(status),
                Some("completed") if !fetch_result => {
                    // The overlay omits the result in a status-only poll. Stock
                    // servers may already have sent it in the same response.
                    fetch_result = true;
                    continue;
                }
                Some("completed") => return Err(protocol_error()),
                Some("failed" | "cancelled") => {
                    let err_detail = job_error_message(&status);
                    return Err(build_failure(
                        server,
                        &format!("原生视频推理失败。{err_detail}"),
                        &FailureContext {
                            log_path: &server.log_path(),
                            log_offset,
                            stage: &job_stage,
                            commit: &commit,
                            diagnostic_file: diagnostic.as_deref(),
                            video: true,
                        },
                    )
                    .await);
                }
                _ => {}
            }
            tokio::time::sleep(Duration::from_millis(400)).await;
        }
    };
    let final_status = tokio::select! {
        biased;
        _ = cancel.cancelled() => {
            cancel_server_job(server, &job_path).await;
            return Err(closed());
        }
        result = observe => result?,
    };

    verify_unlocked_leases(&server.leases, cancel).await?;
    set_stage(job, "saving").await;
    encode_video_clip(engine, &final_status["result"], output, frames, fps, h3, cancel).await?;

    let log_text = read_log_tail(&server.log_path(), log_offset, 2 * 1024 * 1024);
    let metrics = parse_wan_log_metrics(&log_text);
    server.completed += 1;

    let diff_sha = components
        .get("diffusion-model")
        .map(|(_, sha)| sha.as_str())
        .unwrap_or("");
    let component_hashes: serde_json::Map<String, Value> = components
        .iter()
        .map(|(k, (_, sha))| (k.clone(), json!(sha)))
        .collect();
    let release = adapters::manifest()["keyframeRuntime"]["release"].clone();

    let mut observation = json!({
        "adapter": model_id,
        "modelSha256": diff_sha,
        "modelIdentityScope": "full-byte-chunk-sha256",
        "weightReuse": reused,
        "modelReused": reused,
        "memoryPolicy": "offload",
        "contextId": server.context_id,
        "workerPid": server.pid,
        "loadCount": server.loads,
        "contextJobs": server.completed,
        "firstLastFrame": has_last,
        "attentionPolicy": if server.identity.backend.starts_with("cuda") { "cuda-sage-requested" } else { "flash-requested" },
        "parameterBackend": "disk-mmap",
        "vramBudgetGiB": context_budget,
        "minCommitBytes": commit.min_commit,
        "componentSha256": Value::Object(component_hashes),
        "nativeRelease": release,
        "runner": if h3 { "sd-cpp" } else { "wan-a14b-sd" },
    });
    if h3 {
        observation["distillation"] = json!(format!("turbo-{total}"));
        observation["turboSteps"] = json!(total);
    } else {
        observation["wanMemoryTier"] = json!(tier);
        observation["tiledVae"] = json!(true);
        observation["vaeTilePixels"] = json!(tile);
        observation["attentionPolicy"] = json!("cuda-flash-requested");
        observation["distillation"] = json!("lightx2v-260412-dual-checkpoint");
        observation["expertPassSeconds"] = json!(metrics.expert_times);
        observation["vaeSeconds"] = json!(metrics.vae_times);
        observation["tensorLoadEvents"] = json!(metrics.tensor_loads);
        observation["highNoiseSteps"] = json!(half);
        observation["lowNoiseSteps"] = json!(half);
    }
    Ok(observation)
}

pub(super) async fn begin_job(job: &Job, first_attempt: bool) -> Result<()> {
    {
        let mut state = job.state.lock().await;
        if state.status == "cancelling" {
            return Err(ApiError::new(499, "ABORT_ERR", "独立推理已取消"));
        }
        state.status = "running".into();
        state.upstream_id = job.id.clone();
        state.progress_text = "独立推理准备生成".into();
    }
    if first_attempt && let Some(hooks) = &job.hooks {
        hooks.observed(job.id.clone(), json!({"gatewayJobId": job.id, "provider": "native"})).await?;
    }
    Ok(())
}

pub(super) async fn manga_rewrite(
    inner: &Arc<Inner>,
    job: &Arc<Job>,
    plan: &Plan,
    request: &Value,
    files: &Arc<RunFiles>,
    output: &Path,
    cancel: &CancellationToken,
) -> Result<Value> {
    let start = Instant::now();
    set_stage(job, "manga_rewrite").await;
    inner.native.release_idle().await;
    let rewrite = request["input"]["rewrite"].clone();
    let id = "qwen-image-2.1-manga-int8";
    if rewrite["modelId"] != id { return Err(protocol_error()); }
    let spec = adapters::model(id).ok_or_else(protocol_error)?;
    let path = super::manga_screen_rs::request_path(request, "inputImagePath")?;
    let root = plan.settings.models_root.clone();
    let directory = plan.model_dir.clone();
    let keep = files.clone();
    let execution_cancel = cancel.clone();
    let (runner, variant, components, weights, encoded) = tokio::task::spawn_blocking(move || -> Result<_> {
        let rgb = super::manga_screen_rs::rewrite_input(keep.open_input(&path)?, &rewrite)?;
        crate::onnx_runtime::stopped(&execution_cancel)?;
        let (runner, variant, components) = resolve_resources(&root, &directory, id, None)?;
        let weights = components.values().map(|(path, sha)| Ok(WeightIdentity {
            path: path.clone(), sha256: sha.clone(), mtime_ns: file_mtime_ns(path)?,
        })).collect::<Result<_>>()?;
        let encoded = encode_fast_png(&DynamicImage::ImageRgb8(rgb))?;
        Ok((runner, variant, components, weights, encoded))
    }).await.map_err(|_| protocol_error())??;
    crate::onnx_runtime::stopped(cancel)?;
    let mut data = request["input"]["rewrite"].clone();
    data["steps"] = spec["steps"].clone();
    data["cfg"] = spec["cfg"].clone();
    let payload = image_payload(&json!({"input":data}), spec, vec![encoded], &[], false)?;
    let identity = ServerIdentity {
        runner: runner.clone(), backend: variant.backend.clone(), model_id: id.into(),
        weights, budget_gib: spec["vramBudgetGiB"].as_u64().ok_or_else(protocol_error)?,
        placement: WeightPlacement::Disk,
        int8_fused: false,
        has_loras: false,
        anima_loras: Vec::new(),
        text_encoder_cpu: false,
    };
    let (reused, mut server) = match inner.native.take_sd_cpp(&identity, ReusePolicy::Exact).await? {
        Some(server) => {
            *server.current_temp.lock().unwrap_or_else(|error| error.into_inner()) = Some(files.clone());
            (true, server)
        }
        None => (false, spawn_server(&inner.native, Some(job), runner, &variant, &components, identity,
            false, false, Some(files.clone()), cancel, spec["modelArgs"].as_str(), &plan.settings.loras_root,
            &[], &inner.config.runtime_root).await?),
    };
    let result = execute_image_pass(&mut server, job, &payload, Some(output), ImagePassOutput::Original, cancel).await;
    let observation = json!({
        "adapter": id, "runner": "sd-cpp", "device": if variant.backend == "cuda0" { "cuda+cpu" } else { "vulkan+cpu" },
        "modelSha256": components["diffusion-model"].1, "modelReused":reused, "resultReused":false,
        "elapsedSeconds":start.elapsed().as_secs_f64(),
    });
    if result.is_ok() && !cancel.is_cancelled() && plan.input["autoLines"] != true {
        server.model_loaded = true;
        server.current_temp.lock().unwrap_or_else(|error| error.into_inner()).take();
        Engine::retain_sd_cpp(inner.clone(), server, Duration::from_secs(600)).await;
    } else {
        server.stop().await?;
        inner.native.queue.resident(None);
    }
    result.map(|_| observation)
}

async fn run_moss_upscale(
    inner: &Arc<Inner>,
    job: &Job,
    request: &Value,
    output: &Path,
    cancel: &CancellationToken,
) -> Result<Output> {
    let data = &request["input"];
    let scale = data["mossUpscaleScale"].as_f64().ok_or_else(protocol_error)?;
    let side = |key: &str| data[key].as_u64().and_then(|side| u32::try_from(side).ok()).ok_or_else(protocol_error);
    let target = (side("width")?, side("height")?);
    let model = Path::new(request["upscaleModelPath"].as_str().ok_or_else(protocol_error)?);
    let source = Path::new(request["inputImagePath"].as_str().ok_or_else(protocol_error)?);

    // Pixel-only jobs own the GPU slot. Release any idle diffusion weights first.
    if let Some(mut resident) = inner.native.worker.lock().await.take() {
        resident.stop().await?;
        inner.native.queue.resident(None);
    }
    let mut observation = upscale::run_esrgan_upscale(inner, job, upscale::UpscaleRequest {
        model, source, output, target, moss_scale: Some(scale),
        source_dimensions: None,
    }, cancel).await?;
    observation["operation"] = json!("moss-upscale");
    observation["scale"] = json!(scale);
    let runtime_observation = observations::capture(&observation);
    let metadata = tokio::fs::symlink_metadata(output).await?;
    if !metadata.is_file() || metadata.file_type().is_symlink() || metadata.len() > 32 * 1024 * 1024 {
        return Err(protocol_error());
    }
    output::validate(output, false, cancel).await?;
    {
        let mut state = job.state.lock().await;
        if state.status == "running" {
            Arc::make_mut(&mut state.metadata)["nativeRuntime"] = runtime_observation;
        }
    }
    results::publish(inner, job, output, metadata.len(), cancel).await
}

async fn upscale_anima_result(
    inner: &Inner,
    job: &Job,
    request: &Value,
    spec: &Value,
    output: &Path,
    cancel: &CancellationToken,
) -> Result<Value> {
    inner.native.retire_worker().await?;
    let data = &request["input"];
    let (target, mut observation) = anima_hires(spec, data)?;
    let source = Path::new(request["inputImagePath"].as_str().ok_or_else(protocol_error)?);
    let model = Path::new(request["upscaleModelPath"].as_str().ok_or_else(protocol_error)?);
    observation["upscale"] = upscale::run_esrgan_upscale(inner, job, upscale::UpscaleRequest {
        model, source, output, target, moss_scale: None,
        source_dimensions: Some((data["width"].as_u64().ok_or_else(protocol_error)? as u32,
            data["height"].as_u64().ok_or_else(protocol_error)? as u32)),
    }, cancel).await?;
    Ok(observation)
}

pub(super) async fn run_attempt(
    inner: &Arc<Inner>,
    job: &Arc<Job>,
    token: &CancellationToken,
    request: &Value,
    files: &Arc<RunFiles>,
    output: &Path,
    first_attempt: bool,
) -> Result<Output> {
    let Execution::Native(plan) = &job.execution else {
        unreachable!()
    };
    inner.native.manga_line.release();
    if request["maskModelDir"].is_null() {
        inner.native.clipseg.release();
    }
    if token.is_cancelled() {
        return Err(closed());
    }
    let model_id = request["input"]["modelId"]
        .as_str()
        .ok_or_else(protocol_error)?;
    let spec = adapters::model(model_id).ok_or_else(protocol_error)?;
    let loras = request["loras"].as_array().map_or(&[][..], Vec::as_slice);
    let is_wan = spec["runner"].as_str() == Some("wan-a14b-sd");
    let is_h3 = model_id == adapters::H3_VIDEO;
    let h3_steps = if is_h3 { Some(request["input"]["steps"].as_u64().ok_or_else(protocol_error)?) } else { None };
    if let Some(steps) = h3_steps {
        h3_turbo_prompt(request["input"]["prompt"].as_str().ok_or_else(protocol_error)?, steps)?;
    }
    if is_wan || is_h3 {
        // Fail fast before launching sd-server or spending GPU time if FFmpeg is missing.
        resolve_ffmpeg()?;
    }
    let video = plan.input["mediaKind"] == "video";
    let tier = request["input"]["wanMemoryTier"]
        .as_str()
        .unwrap_or("balanced")
        .to_owned();

    // Single cooperative deadline token covers fingerprinting, server startup,
    // inference, FFmpeg encoding, and validation without abruptly dropping cleanup.
    let attempt_cancel = token.child_token();
    let timed_out = Arc::new(AtomicBool::new(false));
    let timeout_task = {
        let cancel_clone = attempt_cancel.clone();
        let timed_out_clone = timed_out.clone();
        tokio::spawn(async move {
            tokio::select! {
                _ = cancel_clone.cancelled() => {}
                _ = tokio::time::sleep(Duration::from_secs(1800)) => {
                    timed_out_clone.store(true, Ordering::SeqCst);
                    cancel_clone.cancel();
                }
            }
        })
    };

    if request["input"]["mossUpscaleScale"].is_number() {
        let result = async {
            begin_job(job, first_attempt).await?;
            inner.native.retire_worker().await?;
            run_moss_upscale(inner, job, request, output, &attempt_cancel).await
        }.await;
        timeout_task.abort();
        return match result {
            Err(err) if timed_out.load(Ordering::SeqCst) && err.code == "ABORT_ERR" =>
                Err(ApiError::new(504, "NATIVE_TIMEOUT", "独立推理超时")),
            result => result,
        };
    }

    let standalone_upscale = if request["input"]["hiresOnly"] == true {
        let pixel_only = request["input"]["hiresUpscaler"] == "Remacri";
        let path = if pixel_only { output.to_owned() } else { output.with_file_name("hires-init.png") };
        let prepared = async {
            begin_job(job, first_attempt).await?;
            upscale_anima_result(inner, job, request, spec, &path, &attempt_cancel).await
        }.await;
        if pixel_only || prepared.is_err() {
            let result = async {
                let mut observation = prepared?;
                set_stage(job, "saving").await;
                output::validate(output, false, &attempt_cancel).await?;
                let length = tokio::fs::metadata(output).await?.len();
                observation["runner"] = json!("sd-cpp");
                observation["adapter"] = json!(model_id);
                observation["operation"] = json!("anima-pixel-upscale");
                let mut state = job.state.lock().await;
                if state.status == "running" {
                    let metadata = Arc::make_mut(&mut state.metadata);
                    metadata["width"] = observation["hiresWidth"].clone();
                    metadata["height"] = observation["hiresHeight"].clone();
                    metadata["nativeRuntime"] = observations::capture(&observation);
                }
                drop(state);
                results::publish(inner, job, output, length, &attempt_cancel).await
            }.await;
            timeout_task.abort();
            return match result {
                Err(err) if timed_out.load(Ordering::SeqCst) && err.code == "ABORT_ERR" =>
                    Err(ApiError::new(504, "NATIVE_TIMEOUT", "独立推理超时")),
                result => result,
            };
        }
        Some(prepared?["upscale"].clone())
    } else {
        None
    };

    let model_dir = plan.model_dir.clone();
    let models_root = plan.settings.models_root.clone();
    let resolved_id = model_id.to_owned();
    let memory_policy = plan.settings.memory_policy.clone();
    let adapter_policy = plan.settings.adapter_memory_policy.clone();
    let has_loras = !loras.is_empty();
    let anima_loras = if cfg!(windows) && has_loras && !video && spec["family"] == "anima" && !crate::fast_trust::strict() {
        loras.to_vec()
    } else {
        Vec::new()
    };
    let loras_root = plan.settings.loras_root.clone();
    let resolve_cancel = attempt_cancel.clone();
    let resolve_task = tokio::task::spawn_blocking(move || -> Result<_> {
        let anima_loras = identify_loras(&loras_root, &anima_loras, &resolve_cancel)?;
        let (runner, installed_variant, components) = resolve_resources(&models_root, &model_dir, &resolved_id, h3_steps)?;
        let mut weights = Vec::with_capacity(components.len());
        for (path, sha) in components.values() {
            weights.push(WeightIdentity {
                path: path.clone(),
                sha256: sha.clone(),
                mtime_ns: file_mtime_ns(path)?,
            });
        }
        let diffusion_bytes = components.get("diffusion-model")
            .and_then(|(path, _)| std::fs::metadata(path).ok())
            .map(|metadata| metadata.len());
        let backend = &installed_variant.backend;
        let int8_fused = !video && should_use_anima_int8(spec, backend, has_loras);
        let mut vram_bytes = None;
        let placement = if !video && spec["family"] == "moss-image" {
            vram_bytes = cuda_vram_bytes(backend);
            WeightPlacement::moss(backend, &adapter_policy, diffusion_bytes, vram_bytes)
        } else if !video && should_use_resident_vram(
            spec, &resolved_id, diffusion_bytes, backend, &memory_policy, int8_fused,
            || cuda_vram_bytes(backend),
        ) {
            WeightPlacement::AnimaResident
        } else {
            WeightPlacement::Disk
        };
        Ok((runner, installed_variant, components, weights, placement, int8_fused, vram_bytes, anima_loras))
    });
    let (runner, installed_variant, components, weights, placement, int8_fused, vram_bytes, anima_loras) = tokio::select! {
        biased;
        _ = attempt_cancel.cancelled() => {
            timeout_task.abort();
            return Err(if timed_out.load(Ordering::SeqCst) {
                ApiError::new(504, "NATIVE_TIMEOUT", "独立推理超时")
            } else {
                ApiError::new(499, "ABORT_ERR", "独立推理已取消")
            });
        }
        res = resolve_task => match res {
            Ok(Ok(val)) => val,
            Ok(Err(err)) => {
                timeout_task.abort();
                return Err(err);
            }
            Err(_) => {
                timeout_task.abort();
                return Err(ApiError::new(503, "MODEL_INCOMPLETE", "原生模型文件解析未完成"));
            }
        }
    };

    // Determine the shot's own VAE tile size before raising budget for live context reuse.
    let shot_budget = if is_wan {
        graph_budget(&request["input"], spec, &tier)
    } else if is_h3 {
        spec["sdCpp"]["vramBudgetGiB"].as_u64().ok_or_else(protocol_error)?
    } else if model_id == "minimax-h3-image-q4" {
        5
    } else {
        spec["vramBudgetGiB"].as_u64().unwrap_or(8)
    };
    let tile = if is_wan {
        wan_tile_pixels(&tier, shot_budget, spec)
    } else {
        256
    };
    let mut context_budget = shot_budget;
    if is_wan && tier == "balanced" {
        if let Some(existing) = inner
            .native
            .peek_sd_cpp_wan_budget(&runner, &installed_variant.backend, model_id, &weights)
            .await
        {
            context_budget = context_budget.max(existing);
        }
    }

    let mut identity = ServerIdentity {
        runner: runner.clone(),
        backend: installed_variant.backend.clone(),
        model_id: model_id.to_owned(),
        weights,
        budget_gib: context_budget,
        placement,
        int8_fused,
        has_loras,
        anima_loras,
        text_encoder_cpu: false,
    };

    if standalone_upscale.is_none() && let Err(err) = begin_job(job, first_attempt).await {
        timeout_task.abort();
        return Err(err);
    }

    let adaptive_anima = (spec["family"] == "anima" && plan.settings.memory_policy == "auto" && identity.backend.starts_with("cuda"))
        .then(|| anima_activation_reserve(&request["input"]));
    let moss_reserve = (spec["family"] == "moss-image" && identity.backend.starts_with("cuda"))
        .then(|| moss_activation_reserve(&request["input"]));
    let reuse = if let Some(reserve) = moss_reserve {
        ReusePolicy::Moss { reserve, total: vram_bytes }
    } else {
        adaptive_anima.map_or(ReusePolicy::Exact, ReusePolicy::Anima)
    };
    let (reused, mut server) = match inner.native.take_sd_cpp(&identity, reuse).await {
        Ok(Some(server)) => {
            *server.current_temp.lock().unwrap_or_else(|error| error.into_inner()) = Some(files.clone());
            (true, server)
        }
        Ok(None) => {
            if let Some(reserve) = adaptive_anima
                && let Some(available) = cuda_free_bytes(&identity.backend)
            {
                let weights = components.get("diffusion-model").and_then(|(path, _)| path.metadata().ok()).map_or(0, |meta| meta.len());
                fit_anima_budget(&mut identity, available, anima_minimum_vram(model_id, weights, int8_fused), reserve);
            }
            if spec["family"] == "moss-image" {
                // Read free memory after any previous worker has exited.
                let available = moss_reserve.and_then(|_| cuda_free_bytes(&identity.backend));
                let fitted = MossMemory::fit(
                    placement, shot_budget, vram_bytes, available, moss_reserve.unwrap_or(0),
                );
                identity.placement = fitted.placement;
                identity.budget_gib = fitted.budget_gib;
            }
            let disable_graphs = model_id == "minimax-h3-image-q4";
            match spawn_server(
                &inner.native,
                Some(job),
                runner,
                &installed_variant,
                &components,
                identity,
                is_wan,
                disable_graphs,
                Some(files.clone()),
                &attempt_cancel,
                spec["modelArgs"].as_str(),
                &plan.settings.loras_root,
                loras,
                &inner.config.runtime_root,
            )
            .await
            {
                Ok(spawned) => (false, spawned),
                Err(err) => {
                    timeout_task.abort();
                    if timed_out.load(Ordering::SeqCst) && err.code == "ABORT_ERR" {
                        return Err(ApiError::new(504, "NATIVE_TIMEOUT", "独立推理超时"));
                    }
                    return Err(err);
                }
            }
        }
        Err(err) => {
            timeout_task.abort();
            return Err(err);
        }
    };

    let mut host_failure = false;
    let mut completed_inference = false;
    let mut server_retired = false;
    let value = async {
        let (raw_runtime, png) = if is_wan || is_h3 {
            (execute_video(
                &inner.native,
                &mut server,
                job,
                request,
                spec,
                &components,
                output,
                reused,
                context_budget,
                tile,
                &tier,
                &attempt_cancel,
            )
            .await?, None)
        } else {
            match execute_image(
                inner,
                &mut server,
                job,
                request,
                spec,
                &components,
                output,
                reused,
                standalone_upscale,
                &attempt_cancel,
            )
            .await
            {
                Ok(runtime) => runtime,
                Err(err)
                    if err.code == MOSS_CORRUPTED_OUTPUT_CODE
                        && spec["family"] == "moss-image"
                        && !server.identity.text_encoder_cpu
                        && server.identity.backend.starts_with("cuda") =>
                {
                    let mut fallback_identity = server.identity.clone();
                    fallback_identity.text_encoder_cpu = true;
                    let fallback_runner = fallback_identity.runner.clone();
                    server.stop().await?;
                    server_retired = true;
                    inner.native.queue.resident(None);
                    {
                        let mut state = job.state.lock().await;
                        state.progress = None;
                        state.preview_data_url = None;
                    }
                    let disable_graphs = model_id == "minimax-h3-image-q4";
                    server = spawn_server(
                        &inner.native,
                        Some(job),
                        fallback_runner,
                        &installed_variant,
                        &components,
                        fallback_identity,
                        is_wan,
                        disable_graphs,
                        Some(files.clone()),
                        &attempt_cancel,
                        spec["modelArgs"].as_str(),
                        &plan.settings.loras_root,
                        loras,
                        &inner.config.runtime_root,
                    )
                    .await?;
                    server_retired = false;
                    execute_image(
                        inner,
                        &mut server,
                        job,
                        request,
                        spec,
                        &components,
                        output,
                        false,
                        None,
                        &attempt_cancel,
                    )
                    .await?
                }
                Err(err) => return Err(err),
            }
        };
        server.model_loaded = true;
        completed_inference = true;
        let mut runtime_observation = observations::capture(&raw_runtime);
        if png.is_some() {
            runtime_observation["imageTransport"] = raw_runtime["imageTransport"].clone();
        }

        let disk_length = if png.is_none() {
            let metadata = tokio::fs::symlink_metadata(output).await?;
            let limit = if video { 256 * 1024 * 1024 } else { output::MAX_PNG_BYTES as u64 };
            if !metadata.is_file() || metadata.file_type().is_symlink() || metadata.len() > limit {
                return Err(protocol_error());
            }
            metadata.len()
        } else {
            0
        };
        let validation = if let Some(bytes) = &png {
            crate::image_decode::validate_png_bytes(bytes.clone(), None, &attempt_cancel).await
        } else {
            output::validate(output, video, &attempt_cancel).await
        };
        if let Err(error) = validation {
            host_failure = error.code == "IMAGE_STORAGE_BUSY";
            return Err(error);
        }
        {
            let mut state = job.state.lock().await;
            if state.status == "running" {
                let meta = Arc::make_mut(&mut state.metadata);
                if runtime_observation["hiresFix"] == true {
                    meta["width"] = runtime_observation["hiresWidth"].clone();
                    meta["height"] = runtime_observation["hiresHeight"].clone();
                } else if !first_attempt {
                    meta["width"] = request["input"]["width"].clone();
                    meta["height"] = request["input"]["height"].clone();
                }
                meta["nativeRuntime"] = runtime_observation;
            }
        }
        if (plan.input["modelId"] == crate::studio_workflows::MODEL
            || plan.input["modelId"] == crate::studio_workflows::DIALOGUE
            || plan.input["family"] == "keyframe")
            && let Some(hooks) = &job.hooks
        {
            let snapshot = job.state.lock().await.metadata.clone();
            hooks
                .execution_metadata(json!({
                    "nativeRuntime": snapshot["nativeRuntime"],
                    "width": request["input"]["width"],
                    "height": request["input"]["height"],
                }))
                .await?;
        }
        if let Some(bytes) = png {
            return Ok(Output::Bytes { bytes, mime: "image/png".into() });
        }
        let publication = results::publish(inner, job, output, disk_length, &attempt_cancel).await;
        host_failure = publication
            .as_ref()
            .err()
            .is_some_and(|error| error.code == "STORAGE_UNAVAILABLE");
        publication
    }
    .await;

    timeout_task.abort();
    let value = match value {
        Err(err) if timed_out.load(Ordering::SeqCst) && err.code == "ABORT_ERR" => {
            Err(ApiError::new(504, "NATIVE_TIMEOUT", "独立推理超时"))
        }
        other => other,
    };

    // Keep Anima's loaded weights only for the same ordered LoRA files and strengths.
    let retain = (!has_loras || !server.identity.anima_loras.is_empty())
        && !server.identity.text_encoder_cpu
        && (value.is_ok() || (completed_inference && host_failure));
    if retain {
        server.current_temp.lock().unwrap_or_else(|error| error.into_inner()).take();
        Engine::retain_sd_cpp(inner.clone(), server, Duration::from_secs(600)).await;
        return value;
    }

    if !server_retired {
        server.stop().await?;
    }
    inner.native.queue.resident(None);
    value
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::Rgba;

    #[test]
    fn ultrasharp_refinement_uses_dedicated_settings_without_rewriting_prompt_weights() {
        let spec = adapters::model("anima-miaomiao-v1.6-sdcpp").unwrap();
        let data = json!({"width":832,"height":1216,"steps":25,"cfg":4.5,"seed":1,
            "prompt":"(red hair:1.4), [blue]", "negativePrompt":"(blurry:1.2)",
            "sampler":"res_multistep","scheduler":"simple","hiresFix":true,"hiresOnly":true,
            "hiresUpscaler":"4x-UltraSharp","hiresScale":1.5,"hiresDenoise":0.8,"hiresSteps":10,"hiresCfg":5.5});
        let (target, _) = anima_hires(spec, &data).unwrap();
        assert_eq!(target, (1248, 1824));
        let mut payload = image_payload(&json!({"input":data}), spec, vec![], &[], false).unwrap();
        configure_anima_refinement(&mut payload, &data, target, false);
        assert_eq!(payload["prompt"], "(red hair:1.4), [blue]");
        assert_eq!(payload["negative_prompt"], "(blurry:1.2)");
        assert_eq!(payload["sample_params"], json!({"sample_method":"euler","scheduler":"discrete",
            "sample_steps":10,"guidance":{"txt_cfg":5.5},"flow_shift":3.0}));
        assert_eq!(payload["strength"], 0.8);
    }

    #[test]
    fn step_progress_uses_sampler_total_and_supports_stock_fields() {
        assert_eq!(image_sample_progress(&json!({"stage":"sampling","unit":"steps","completed":7,"total":8}), 10), Some((7, 8)));
        assert_eq!(image_sample_progress(&json!({"unit":"steps","completed":7}), 10), Some((7, 10)));
        assert_eq!(image_sample_progress(&json!({"stage":"vae_decode","unit":"steps","completed":7}), 10), None);
        assert_eq!(image_sample_progress(&json!({"unit":"steps","completed":9,"total":8}), 10), None);
    }

    #[test]
    fn sd_cpp_polls_use_valid_job_ids_and_keep_the_preview_pass() {
        assert!(accepted_job_path(&json!({"id":"job_bad?result=png"})).is_err());
        let path = accepted_job_path(&json!({"id":"job_abc_0001"})).unwrap();
        let high = PreviewCursor::from_json(&json!({"pass":1,"step":8})).unwrap();
        let low = PreviewCursor::from_json(&json!({"pass":2,"step":1})).unwrap();
        assert_ne!(high, low);
        assert_eq!(job_poll_path(&path, "result=status&preview=1", Some(high)),
            "/sdcpp/v1/jobs/job_abc_0001?result=status&preview=1&after_preview=8&after_preview_pass=1");
        assert_eq!(job_poll_path(&path, "result=png", None), "/sdcpp/v1/jobs/job_abc_0001?result=png");
        assert_eq!(job_error_message(&json!({"error":{"message":"failed"}})), "failed");
    }

    #[test]
    fn anima_prewarm_auto_reserves_activation_memory_and_caps_offload_to_available_vram() {
        let mut identity = ServerIdentity {
            runner: "sd-server.exe".into(), backend: "cuda0".into(), model_id: "anima".into(),
            weights: vec![], budget_gib: 8, placement: WeightPlacement::AnimaResident,
            int8_fused: false, has_loras: true, anima_loras: vec![], text_encoder_cpu: false,
        };
        let reserve = anima_activation_reserve(&json!({"width":832,"height":1216}));
        assert_eq!(reserve, GIB);
        assert_eq!(anima_activation_reserve(&json!({"width":832,"height":1216,"hiresFix":true,"hiresScale":2.0})), 2 * GIB);
        fit_anima_budget(&mut identity, 14 * GIB, 12 * GIB, reserve);
        assert_eq!(identity.placement, WeightPlacement::AnimaResident);
        fit_anima_budget(&mut identity, 7 * GIB, 12 * GIB, reserve);
        assert_eq!(identity.placement, WeightPlacement::Disk);
        assert_eq!(identity.budget_gib, 6);
    }

    #[test]
    fn moss_runtime_budget_follows_free_vram_and_reserves_space_for_the_canvas() {
        use WeightPlacement::{Disk, MossResident, MossStaged};
        assert_eq!(moss_activation_reserve(&json!({"width":768,"height":1280})), GIB);
        assert_eq!(moss_activation_reserve(&json!({"width":1536,"height":1536})), 2 * GIB);
        let select = |preferred, free: Option<u64>, reserve| MossMemory::fit(
            preferred, 8, Some(16 * GIB), free.map(|free| free * GIB), reserve * GIB,
        );
        assert_eq!(select(MossStaged, None, 1), MossMemory { placement: MossStaged, budget_gib: 12 });
        assert_eq!(select(MossStaged, Some(13), 1), MossMemory { placement: MossStaged, budget_gib: 12 });
        assert_eq!(select(MossStaged, Some(13), 2), MossMemory { placement: MossStaged, budget_gib: 11 });
        assert_eq!(select(MossResident, Some(15), 1), MossMemory { placement: MossResident, budget_gib: 8 });
        assert_eq!(select(MossResident, Some(14), 2), MossMemory { placement: MossStaged, budget_gib: 12 });
        assert_eq!(select(MossStaged, Some(9), 2), MossMemory { placement: Disk, budget_gib: 7 });
        assert_eq!(select(Disk, Some(1), 2), MossMemory { placement: Disk, budget_gib: 1 });
    }

    #[test]
    fn h3_video_arguments_and_turbo_binding() {
        let root = std::env::current_dir().unwrap().join("models");
        let components = adapters::h3_sd_assets(4).unwrap().into_iter()
            .map(|asset| (asset.flag.to_owned(), (root.join(asset.path), asset.sha256.into())))
            .collect();
        let loras = root.join("minimax-h3/loras");
        let args = server_args("cuda0", false, false, &components, 10, WeightPlacement::Disk, false, false, true, None, Some(&loras)).unwrap();
        for flag in ["--audio-vae", "--vae", "--diffusion-model", "--llm", "--sage-attn", "--mmap"] {
            assert!(args.iter().any(|argument| argument == flag), "{flag}");
        }
        assert!(args.windows(2).any(|pair| pair[0] == "--lora-model-dir" && Path::new(&pair[1]) == loras));
        assert!(args.windows(2).any(|pair| pair == ["--max-vram", "cuda0=10"]));
        assert!(args.windows(2).any(|pair| pair == ["--params-backend", "disk"]));
        assert!(args.windows(2).any(|pair| pair == ["--flash-attn", "on"]));
        assert!(!args.iter().any(|arg| arg == "--turbo-lora"));
        for steps in [4, 8] {
            assert_eq!(h3_turbo_prompt("a waterfall", steps).unwrap(), format!("a waterfall <lora:turbo-{steps}:1.0>"));
            let payload = h3_video_payload(&json!({"prompt":"a waterfall","steps":steps})).unwrap();
            assert_eq!(payload["prompt"], "a waterfall");
            assert_eq!(payload["lora"][0]["path"], format!("turbo-{steps}.safetensors"));
            assert_eq!(payload["sample_params"]["sample_steps"], steps);
            assert_eq!(payload["sample_params"]["guidance"]["txt_cfg"], 1.0);
        }
        assert!(h3_turbo_prompt("a waterfall <lora:../other:1.0>", 4).is_err());
        assert!(h3_turbo_prompt("a waterfall", 2).is_err());
    }

    #[test]
    fn anima_lora_reuse_is_bound_to_order_strength_and_verified_bytes() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("loras");
        std::fs::create_dir(&root).unwrap();
        let first = root.join("first.safetensors");
        let second = root.join("second.safetensors");
        std::fs::write(&first, b"first LoRA").unwrap();
        std::fs::write(&second, b"second LoRA").unwrap();
        let entries = [json!({"path":first,"strength":0.8}), json!({"path":second,"strength":1.0})];
        let cancel = CancellationToken::new();
        let identity = identify_loras(&root, &entries, &cancel).unwrap();
        assert_eq!(identity, identify_loras(&root, &entries, &cancel).unwrap());
        let target = temp.path().join("verified");
        let leases = copy_loras(&root, &target, &entries, &identity, &cancel).unwrap();
        assert_eq!(std::fs::read(target.join("first.safetensors")).unwrap(), b"first LoRA");
        drop(leases);

        let reversed = [entries[1].clone(), entries[0].clone()];
        assert_ne!(identity, identify_loras(&root, &reversed, &cancel).unwrap());
        let mut stronger = entries.clone();
        stronger[0]["strength"] = json!(0.9);
        assert_ne!(identity, identify_loras(&root, &stronger, &cancel).unwrap());

        std::fs::write(&first, b"replacement LoRA").unwrap();
        assert_ne!(identity, identify_loras(&root, &entries, &cancel).unwrap());
        let rejected = temp.path().join("rejected");
        let error = copy_loras(&root, &rejected, &entries, &identity, &cancel).err().unwrap();
        assert_eq!(error.code, "MODEL_CHANGED");
    }

    #[test]
    fn pinned_sdcpp_release_and_backend_arguments() {
        let manifest = adapters::sd_cpp_runtime_manifest();
        let legacy = &adapters::manifest()["keyframeRuntime"];
        assert_eq!(manifest["release"], "master-1199-6f3aac6");
        assert_eq!(legacy["release"], manifest["release"]);
        let cuda = &manifest["variants"][0];
        let vulkan = &manifest["variants"][1];
        assert_eq!(cuda["runtimeId"], "sdcpp-master-1199-6f3aac6-cuda12");
        assert_eq!(vulkan["runtimeId"], "sdcpp-master-1199-6f3aac6-vulkan");
        assert_eq!(cuda["downloadBytes"], 993089831);
        assert_eq!(vulkan["downloadBytes"], 32507865);
        assert_eq!(cuda["requiredFreeBytes"], 2600000000_u64);
        assert_eq!(vulkan["requiredFreeBytes"], 268435456);
        assert_eq!(cuda["serverFiles"].as_object().unwrap().len(), 23);
        assert_eq!(vulkan["serverFiles"].as_object().unwrap().len(), 20);
        assert_eq!(cuda["serverFiles"], legacy["serverFiles"]);
        for (file, archive) in cuda["files"].as_array().unwrap().iter().zip(legacy["archives"].as_array().unwrap()) {
            for key in ["bytes", "sha256", "url"] { assert_eq!(file[key], archive[key]); }
        }
        assert_eq!(cuda["files"][0]["sha256"], "a90bcee62d686bc1c00863085ad007b638fe9ec2d2dd666e1ef2dcedfbac22fb");
        assert_eq!(cuda["files"][1]["sha256"], "fe20366827d357c00797eebb58244dddab7fd9a348d70090c3871004c320f38d");
        assert_eq!(vulkan["files"][0]["sha256"], "eede8c37f9d9131bb84af81b16b6dbc8444668e593db9b53701249712b2a9869");

        let qwen = adapters::model("qwen-image-2.1-manga-int8").unwrap();
        let dir = std::env::current_dir().unwrap().join("validated-loras");
        let args = server_args("cuda0", false, false, &BTreeMap::new(), 12, WeightPlacement::Disk, false, false, true, qwen["modelArgs"].as_str(), Some(&dir)).unwrap();
        assert!(args.iter().any(|arg| arg == "--sage-attn"));
        assert!(args.windows(2).any(|pair| pair == ["--model-args", "qwen_image_2_1_prefix_cache=on"]));
        assert!(args.windows(2).any(|pair| pair[0] == "--lora-model-dir" && Path::new(&pair[1]) == dir));
        assert!(args.windows(2).any(|pair| pair == ["--max-vram", "cuda0=12"]));
        let args = server_args("vulkan0", false, false, &BTreeMap::new(), 8, WeightPlacement::Disk, false, false, true, None, None).unwrap();
        assert!(!args.iter().any(|arg| ["--sage-attn", "--model-args", "--lora-model-dir"].contains(&arg.as_str())));
        #[cfg(windows)]
        {
            let weights = BTreeMap::from([("diffusion-model".to_owned(), (PathBuf::from(r"\\?\C:\models\weights.safetensors"), String::new()))]);
            let args = server_args("cuda0", false, false, &weights, 8, WeightPlacement::Disk, false, false, true, None, None).unwrap();
            assert!(args.windows(2).any(|pair| pair == ["--diffusion-model", r"C:\models\weights.safetensors"]));
        }
    }

    #[test]
    fn anima_server_args_switch_between_resident_and_disk_parameters() {
        let components = BTreeMap::new();
        assert!(!should_use_sage_attn("anima-miaomiao-v1.6-sdcpp"));
        assert!(!should_use_sage_attn("moss-miaomiao-base-v1.1-sdcpp"));
        assert!(should_use_sage_attn("qwen-image-2.1-manga-int8"));

        let resident_prepacked = server_args("cuda0", false, false, &components, 8, WeightPlacement::AnimaResident, true, true, false, None, None).unwrap();
        assert_eq!(resident_prepacked, [
            "--backend", "cuda0", "--eager-load", "--mmap",
            "--linear-type", "dit=i8", "--conditioning-cache-size", "4",
            "--flash-attn", "on", "--rng", "cpu",
        ]);
        let resident_fallback = server_args("cuda0", false, false, &components, 8, WeightPlacement::AnimaResident, true, false, false, None, None).unwrap();
        assert_eq!(resident_fallback, [
            "--backend", "cuda0", "--eager-load", "--mmap",
            "--type", "q8_0", "--linear-type", "dit=i8", "--conditioning-cache-size", "4",
            "--flash-attn", "on", "--rng", "cpu",
        ]);
        let resident_bf16 = server_args("cuda0", false, false, &components, 8, WeightPlacement::AnimaResident, false, false, false, None, None).unwrap();
        assert_eq!(resident_bf16, [
            "--backend", "cuda0", "--eager-load", "--mmap", "--conditioning-cache-size", "4",
            "--flash-attn", "on", "--rng", "cpu",
        ]);
        let offload = server_args("cuda0", false, false, &components, 8, WeightPlacement::Disk, false, false, false, None, None).unwrap();
        assert_eq!(offload, [
            "--backend", "cuda0", "--max-vram", "cuda0=8", "--params-backend", "disk",
            "--mmap", "--disable-prefetch", "--flash-attn", "on", "--rng", "cpu",
        ]);
    }

    #[test]
    fn anima_resident_vram_requires_cuda_and_model_specific_headroom() {
        let standard_id = "anima-base-v1.0-sdcpp";
        let large_id = "anima-miaomiao-2.9b-beta1.1-sdcpp";
        let spec = adapters::model(standard_id).unwrap();
        let gib = |value: u64| value * 1024 * 1024 * 1024;
        for (id, diffusion_bytes, int8_fused, minimum_gib) in [
            (standard_id, 5_000_000_000, true, 10),
            (standard_id, 5_000_000_001, true, 12),
            (large_id, 5_000_000_000, true, 12),
            (standard_id, 5_000_000_000, false, 12),
            (large_id, 5_000_000_000, false, 14),
        ] {
            let allowed = |backend, policy, vram_bytes| {
                should_use_resident_vram(spec, id, Some(diffusion_bytes), backend, policy, int8_fused, || vram_bytes)
            };
            for policy in ["auto", "resident"] {
                assert!(allowed("cuda0", policy, Some(gib(16))));
                assert!(allowed("cuda0", policy, Some(gib(minimum_gib))));
                assert!(!allowed("cuda0", policy, Some(gib(minimum_gib) - 1)));
                assert!(!allowed("cuda0", policy, Some(gib(8))));
                assert!(!allowed("cuda0", policy, None));
                assert!(!allowed("vulkan0", policy, Some(gib(16))));
            }
            assert!(!allowed("cuda0", "offload", Some(gib(16))));
        }
        assert!(should_use_anima_int8(spec, "cuda0", false));
        assert!(should_use_anima_int8(spec, "cuda0", true));
        assert!(!should_use_anima_int8(spec, "vulkan0", false));
        let moss_id = "moss-image-base-sdcpp";
        let moss = adapters::model(moss_id).unwrap();
        assert!(!should_use_resident_vram(moss, moss_id, Some(6_000_000_000), "cuda0", "resident", false, || Some(gib(16))));
        assert!(!should_use_anima_int8(moss, "cuda0", false));
    }

    #[test]
    fn moss_placement_respects_adapter_policy_and_preserves_int8_weights() {
        use WeightPlacement::*;
        let choose = |device, policy, gib| WeightPlacement::moss(
            device, policy, Some(5_413_701_910), Some(gib * (1u64 << 30) - (10 << 20)),
        );
        assert_eq!(choose("cuda0", "offload", 16), MossStaged);
        assert_eq!(choose("cuda0", "resident", 16), MossResident);
        assert_eq!(choose("cuda0", "resident", 12), MossStaged);
        assert_eq!(choose("cuda0", "resident", 8), Disk);
        assert_eq!(choose("vulkan0", "resident", 16), Disk);
        assert_eq!(WeightPlacement::moss("cuda0", "resident", None, Some(24 << 30)), Disk);
        assert_eq!(WeightPlacement::moss("cuda0", "resident", Some(6_000_000_000), Some(24 << 30)), Disk);
        assert_eq!(WeightPlacement::moss("cuda0", "offload", Some(5_413_701_910), None), Disk);
        for mode in [MossStaged, MossResident] {
            let args = server_args("cuda0", false, false, &BTreeMap::new(), 8, mode, false, false, false, None, None).unwrap();
            assert!(!args.iter().any(|arg| matches!(arg.as_str(), "--type" | "--linear-type" | "--params-backend" | "--sage-attn")));
            assert!(args.windows(2).any(|p| p == ["--flash-attn", "on"]));
            assert!(args.windows(2).any(|p| p == ["--conditioning-cache-size", "4"]));
            assert_eq!(args.windows(2).any(|p| p == ["--max-vram", "cuda0=8"]), mode == MossStaged);
            assert_eq!(args.windows(2).any(|p| p == ["--weight-residency-ttl", "30"]), mode == MossStaged);
            assert_eq!(args.iter().any(|arg| arg == "--eager-load"), mode == MossResident);
        }
    }

    #[test]
    fn anima_observation_keeps_only_typed_packing_evidence() {
        let mut raw = json!({"adapter":"anima-miaomiao-v1.6-sdcpp", "modelSha256":"b".repeat(64),
            "runner":"sd-cpp","memoryPolicy":"resident","weightReuse":true,
            "quantization":"w8a8-int8","animaPrepacked":true,"cudaKernels":"ada-h256-v1"});
        let result = observations::capture(&raw);
        assert_eq!(result["animaPrepacked"], true);
        assert_eq!(result["cudaKernels"], "ada-h256-v1");
        assert_eq!(result["performanceVerified"], false);
        raw["animaPrepacked"] = json!("yes");
        assert!(observations::capture(&raw).get("animaPrepacked").is_none());
        assert!(observations::capture(&raw).get("cudaKernels").is_none());
        raw["animaPrepacked"] = json!(true);
        raw["adapter"] = json!("moss-image-base-sdcpp");
        assert!(observations::capture(&raw).get("animaPrepacked").is_none());
        assert_eq!(observations::capture(&raw)["cudaKernels"], "ada-h256-v1");
        raw["cudaKernels"] = json!("unknown");
        assert!(observations::capture(&raw).get("cudaKernels").is_none());
    }

    #[test]
    fn sd_cpp_image_payload_maps_editing_sampling_and_loras() {
        let qwen = adapters::model("qwen-image-2.1-manga-int8").unwrap();
        let mut request = json!({"input":{"prompt":"story", "steps":8, "cfg":1, "width":512,"height":512,"seed":1}});
        let text = image_payload(&request, qwen, vec![], &[], false).unwrap();
        assert!(text.get("ref_images").is_none());
        assert_eq!(text["sample_params"]["custom_sigmas"].as_array().unwrap().len(), 9);
        let edit = image_payload(&request, qwen, vec!["source".into(), "reference".into()], &[], false).unwrap();
        assert_eq!(edit["ref_images"], json!(["source", "reference"]));

        let anima = adapters::model("anima-base-v1.0-sdcpp").unwrap();
        request["input"]["prompt"] = json!("story <lora:ink-v1:0.75>");
        request["input"]["negativePrompt"] = json!("blurry");
        request["input"]["sampler"] = json!("res_multistep");
        request["input"]["scheduler"] = json!("normal");
        request["input"]["denoisingStrength"] = json!(0.65);
        let loras = [json!({"path":"selected/ink-v1.safetensors","strength":0.75})];
        let edit = image_payload(&request, anima, vec!["source".into()], &loras, false).unwrap();
        assert_eq!(edit["init_image"], "source");
        assert_eq!(edit["strength"], 0.65);
        assert_eq!(edit["negative_prompt"], "blurry");
        assert_eq!(edit["sample_params"]["sample_method"], "res_multistep");
        assert_eq!(edit["sample_params"]["scheduler"], "discrete");
        assert_eq!(edit["prompt"], "story");
        assert_eq!(edit["lora"][0], json!({"path":"ink-v1.safetensors","multiplier":0.75,"is_high_noise":false}));
    }

    #[test]
    fn moss_image_payload_sets_spectrum_only_when_requested() {
        let spec = adapters::model("moss-image-base-sdcpp").unwrap();
        let mut request = json!({"input":{"prompt":"art","mossAcceleration":"spectrum","mossSpectrumFlexWindow":0.75}});
        let payload = image_payload(&request, spec, vec![], &[], false).unwrap();
        assert_eq!(payload["cache_mode"], "spectrum");
        assert_eq!(payload["cache_option"], "warmup=8,window=2,flex=0.75,stop=0.80");
        assert!(payload["sample_params"].get("cache_mode").is_none());

        request["input"]["mossAcceleration"] = json!("off");
        let payload = image_payload(&request, spec, vec![], &[], false).unwrap();
        assert!(payload.get("cache_mode").is_none());
        assert!(payload.get("cache_option").is_none());

        request["input"]["mossAcceleration"] = json!("spectrum");
        request["input"]["steps"] = json!(30);
        request["input"]["mossSpectrumFlexWindow"] = json!(0.00);
        let payload = image_payload(&request, spec, vec![], &[], true).unwrap();
        assert_eq!(payload["sample_params"]["sample_method"], "euler");
        assert_eq!(payload["sample_params"]["sample_steps"], 30);
        let sigmas = payload["sample_params"]["custom_sigmas"].as_array().unwrap();
        assert_eq!(sigmas.len(), 31);
        assert_eq!(sigmas[0], 1.0);
        assert_eq!(sigmas[29], 0.024);
        assert_eq!(sigmas[30], 0.0);
        assert_eq!(payload["vae_tiling_params"], json!({"enabled": true, "tile_size_w": 512, "tile_size_h": 512}));
        assert_eq!(payload["cache_option"], "warmup=8,window=2,flex=0.00,stop=0.80");

        request["input"]["mossSampler"] = json!("er-sde");
        request["input"]["mossAcceleration"] = json!("off");
        let preview = image_payload(&request, spec, vec![], &[], true).unwrap();
        assert_eq!(preview["sample_params"]["sample_method"], "er_sde");
        assert!(preview["sample_params"].get("custom_sigmas").is_none());
        assert_eq!(preview["vae_tiling_params"], json!({"enabled": true, "tile_size_w": 512, "tile_size_h": 512}));

        assert_eq!(moss_staged_budget_gib(Some(16 << 30), 8), 12);
        assert_eq!(moss_staged_budget_gib(Some(12 << 30), 8), 8);
    }

    #[test]
    fn anima_image_payload_tiles_when_offloaded_or_either_side_is_large() {
        let spec = adapters::model("anima-base-v1.0-sdcpp").unwrap();
        for (width, height, resident_vram, tiled) in [
            (832, 1216, true, false),
            (1536, 1536, true, false),
            (2048, 2048, true, true),
            (832, 1216, false, true),
        ] {
            let request = json!({"input":{"prompt":"art","width":width,"height":height}});
            let payload = image_payload(&request, spec, vec![], &[], resident_vram).unwrap();
            assert_eq!(payload["vae_tiling_params"]["enabled"], tiled);
        }
        let request = json!({"input":{"prompt":"art","width":832,"height":1216}});
        let mut payload = image_payload(&request, spec, vec![], &[], true).unwrap();
        payload["width"] = json!(1024);
        payload["height"] = json!(1600);
        set_image_vae_tiling(&mut payload, true);
        assert_eq!(payload["vae_tiling_params"]["enabled"], true);
    }

    #[test]
    fn anima_quality_text_schedules_match_python_without_changing_refinement() {
        // Reference values from the installed Python Anima FlowMatch scheduler.
        for (scheduler, last) in [("normal", 0.008928572), ("sgm_uniform", 0.101340041)] {
            let sigmas = anima_text_sigmas(scheduler, 30).unwrap();
            assert_eq!(sigmas.len(), 31);
            assert_eq!((sigmas[0], sigmas[30]), (1.0, 0.0));
            assert!((sigmas[29] - last).abs() < 1e-7, "{scheduler}");
            assert!(sigmas.windows(2).all(|pair| pair[0] > pair[1]));
        }
        assert_eq!(anima_text_sigmas("normal", 1), Some(vec![1.0, 0.0]));
        assert!(anima_text_sigmas("simple", 30).is_none());

        let spec = adapters::model("anima-miaomiao-v1.6-sdcpp").unwrap();
        let mut request = json!({"input":{"prompt":"art", "steps":30, "scheduler":"normal"}});
        let payload = image_payload(&request, spec, vec![], &[], true).unwrap();
        assert_eq!(payload["sample_params"]["custom_sigmas"], json!(anima_text_sigmas("normal", 30)));
        let edit = image_payload(&request, spec, vec!["init".into()], &[], true).unwrap();
        assert!(edit["sample_params"].get("custom_sigmas").is_none());
        request["input"]["hiresFix"] = json!(true);
        let hires = image_payload(&request, spec, vec![], &[], true).unwrap();
        assert!(hires["sample_params"].get("custom_sigmas").is_none());
    }

    #[test]
    fn anima_image_payload_sets_easycache_only_when_enabled() {
        let spec = adapters::model("anima-base-v1.0-sdcpp").unwrap();
        let mut request = json!({"input":{"prompt":"art","teaCache":true}});
        let payload = image_payload(&request, spec, vec![], &[], false).unwrap();
        assert_eq!(payload["cache_mode"], "easycache");
        assert_eq!(payload["cache_option"], "threshold=0.100,start=0.12,end=0.95");
        assert!(payload["sample_params"].get("cache_mode").is_none());

        for (threshold, expected) in [
            (0.10, "threshold=0.100,start=0.12,end=0.95"),
            (0.12, "threshold=0.120,start=0.12,end=0.95"),
            (0.15, "threshold=0.150,start=0.12,end=0.95"),
            (0.18, "threshold=0.180,start=0.10,end=0.95"),
            (0.20, "threshold=0.200,start=0.10,end=0.95"),
        ] {
            request["input"]["teaCacheThresh"] = json!(threshold);
            let payload = image_payload(&request, spec, vec![], &[], false).unwrap();
            assert_eq!(payload["cache_option"], expected);
        }

        request["input"]["teaCache"] = json!(false);
        let payload = image_payload(&request, spec, vec![], &[], false).unwrap();
        assert!(payload.get("cache_mode").is_none());
        assert!(payload.get("cache_option").is_none());
    }

    #[test]
    fn resolve_miaomiao_selects_the_exact_checkpoint_sha256() {
        use adapters::sd_cpp_test_files::{model_assets, runtime, sized_file};

        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let id = "anima-miaomiao-2.9b-beta1.1-sdcpp";
        let model_dir = root.join(id);
        runtime(root);
        model_assets(root, id);
        let path = model_dir.join("miaomiaoHarem_29BBETA11.safetensors");
        for (bytes, sha256) in [
            (5_843_203_272, "0fb5286099cb6059c5be09c1eb50d222ac6eae9626d761166b7514f8e38ded12"),
            (5_843_202_344, "1ebb6820fa4095b2ea391850b06f7e2091eb603212229b36285a6e09d3a609d3"),
        ] {
            sized_file(&path, b"fixture", bytes);
            let (_, _, components) = resolve_resources(root, &model_dir, id, None).unwrap();
            assert_eq!(components["diffusion-model"], (path.canonicalize().unwrap(), sha256.into()));
        }
        let (_, _, components) = resolve_resources(root, &model_dir, id, None).unwrap();
        let (path_to_verify, sha256) = &components["diffusion-model"];
        let error = acquire_file_lease(path_to_verify, sha256, &CancellationToken::new())
            .err().unwrap();
        assert_eq!(error.code, "MODEL_INVALID");
        assert!(error.message.contains("SHA-256"));

        sized_file(&path, b"fixture", 5_843_202_345);
        assert_eq!(resolve_resources(root, &model_dir, id, None).err().unwrap().code, "MODEL_INCOMPLETE");
    }

    #[test]
    fn moss_uses_legacy_weights_tokenizer_and_native_sampling_contract() {
        use adapters::sd_cpp_test_files::{model_assets, runtime, sized_file};

        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let id = "moss-miaomiao-base-v1.1-sdcpp";
        let legacy = root.join("moss-miaomiao-base-v1.1");
        let diffusion = legacy.join("transformer/miaomiaoHaremMOSS_baseV11_int8.safetensors");
        let tokenizer = legacy.join("tokenizer/tokenizer.json");
        runtime(root);
        for asset in adapters::sd_cpp_assets(id).unwrap() {
            let path = match asset.flag {
                "diffusion-model" => diffusion.clone(),
                "tokenizer" => tokenizer.clone(),
                _ => root.join(&asset.path),
            };
            sized_file(&path, b"test fixture", asset.bytes);
        }
        let (_, _, components) = resolve_resources(root, &legacy, id, None).unwrap();
        assert_eq!(components["diffusion-model"].0, diffusion.canonicalize().unwrap());
        assert_eq!(components["tokenizer"].0, tokenizer.canonicalize().unwrap());
        assert!(!root.join(id).exists());
        assert!(!root.join("_shared/moss-qwen35-tokenizer.json").exists());
        let args = server_args("cuda0", false, false, &components, 8, WeightPlacement::Disk, false, false, false, None, None).unwrap();
        for flag in ["--diffusion-model", "--llm", "--vae", "--tokenizer"] {
            assert!(args.windows(2).any(|pair| pair[0] == flag && Path::new(&pair[1]).is_file()), "{flag}");
        }
        model_assets(root, id);
        let (_, _, components) = resolve_resources(root, &root.join(id), id, None).unwrap();
        assert!(components["diffusion-model"].0.starts_with(root.join(id).canonicalize().unwrap()));
        assert!(components["tokenizer"].0.starts_with(root.join("_shared").canonicalize().unwrap()));

        let mut request = json!({"input":{"prompt":"art","negativePrompt":"blur","width":768,"height":1280,"seed":5}});
        let spec = adapters::model(id).unwrap();
        let payload = image_payload(&request, spec, vec![], &[], false).unwrap();
        assert_eq!(payload["negative_prompt"], "blur");
        assert_eq!(payload["sample_params"], json!({
            "sample_method":"euler","sample_steps":50,"scheduler":"discrete","flow_shift":5,
            "custom_sigmas":moss_official_sigmas(50, 5.0),
            "guidance":{"txt_cfg":3.5}
        }));
        request["input"]["mossSampler"] = json!("er-sde");
        let payload = image_payload(&request, spec, vec![], &[], false).unwrap();
        assert_eq!(payload["sample_params"], json!({
            "sample_method":"er_sde","sample_steps":25,"scheduler":"simple","flow_shift":5,
            "guidance":{"txt_cfg":2.5}
        }));
        request["input"]["cfg"] = json!(4.0);
        request["input"]["steps"] = json!(30);
        let payload = image_payload(&request, spec, vec![], &[], false).unwrap();
        assert_eq!(payload["sample_params"]["guidance"]["txt_cfg"], 4.0);
        assert_eq!(payload["sample_params"]["sample_steps"], 30);
    }

    #[test]
    fn moss_escapes_literal_delimiters_and_supports_cpu_te_fallback() {
        assert_eq!(
            escape_moss_literal_prompt(r#"rossi (arknights), \(already\), {"bbox": [64, 96, 1216, 672]}"#),
            r#"rossi \(arknights\), \(already\), {"bbox": \[64, 96, 1216, 672\]}"#
        );
        let spec = adapters::model("moss-miaomiao-base-v1.1-sdcpp").unwrap();
        let request = json!({"input":{
            "prompt": "1girl, rossi (arknights), overhead shot, [64, 96]",
            "negativePrompt": "(bad), [abstract]",
            "width": 768,
            "height": 1280,
            "seed": 5
        }});
        let payload = image_payload(&request, spec, vec![], &[], false).unwrap();
        assert_eq!(payload["prompt"], r"1girl, rossi \(arknights\), overhead shot, \[64, 96\]");
        // Negative prompt keeps intentional emphasis syntax intact.
        assert_eq!(payload["negative_prompt"], "(bad), [abstract]");

        // CPU text encoder fallback keeps GPU max-vram and BF16 FlashAttention (no SageAttn on MOSS).
        let args = server_args("cuda0", true, false, &BTreeMap::new(), 12, WeightPlacement::MossStaged, false, false, false, None, None).unwrap();
        assert!(args.windows(2).any(|p| p == ["--backend", "cuda0,te=cpu"]));
        assert!(args.windows(2).any(|p| p == ["--max-vram", "cuda0=12"]));
        assert!(args.windows(2).any(|p| p == ["--flash-attn", "on"]));
        assert!(!args.iter().any(|arg| arg == "--sage-attn"));

        // Clean smooth image (even emerald green) is never flagged as corrupted.
        let smooth_green = DynamicImage::ImageRgb8(RgbImage::from_fn(64, 64, |x, y| {
            Rgb([(20 + x / 4) as u8, (180 + y / 4) as u8, (40 + x / 4) as u8])
        }));
        assert!(!moss_output_corrupted(&smooth_green));

        // Catastrophic neon-green clipped high-frequency striped corruption is detected.
        let corrupted = DynamicImage::ImageRgb8(RgbImage::from_fn(64, 64, |x, y| {
            if (x + y) % 2 == 0 {
                Rgb([0, 255, 10])
            } else {
                Rgb([255, 255, 240])
            }
        }));
        assert!(moss_output_corrupted(&corrupted));
    }

    #[test]
    fn lora_tags_and_paths_reject_filename_injection() {
        assert_eq!(parse_lora_prompt("art <lora:ink_01:0.75><lora:detail:-0.5>").unwrap(),
            ("art".into(), vec![("ink_01", 0.75), ("detail", -0.5)]));
        for tag in [
            "<lora:../ink:1>", "<lora:C:\\ink:1>", "<lora:ink:1:2>", "<lora:ink:1",
            "<lora:ink:3>", "<lora:NUL:1>", "<lora:ink:NaN>", "<LORA:ink:1>",
            "<lora:ink:1><lora:INK:1>", "<lora:ink.safetensors:1>", "<lora:ink:1><lora:../../path:1>"
        ] {
            assert!(parse_lora_prompt(tag).is_err(), "{tag}");
        }
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("loras");
        std::fs::create_dir(&root).unwrap();
        let path = root.join("ink_01.safetensors");
        std::fs::write(&path, b"selected").unwrap();
        assert_eq!(lora_path(&root, "ink_01").unwrap(), path);
        assert!(lora_path(&root, "../outside").is_err());
        let loras = [json!({"path":path,"strength":1})];
        let target = temp.path().join("staged");
        copy_loras(&root, &target, &loras, &[], &CancellationToken::new()).unwrap();
        assert_eq!(std::fs::read(target.join("ink_01.safetensors")).unwrap(), b"selected");
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&path, root.join("linked.safetensors")).unwrap();
            assert!(lora_path(&root, "linked").is_err());
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::symlink_file;
            // Developer Mode or SeCreateSymbolicLinkPrivilege is needed on Windows.
            if symlink_file(&path, root.join("linked.safetensors")).is_ok() {
                assert!(lora_path(&root, "linked").is_err());
            }
        }
    }

    #[test]
    fn wan_graph_budget_and_tile_pixels_match_tiers_and_tokens() {
        let spec = adapters::model("wan2.2-i2v-a14b-gguf").expect("wan spec");
        let b_cons =
            graph_budget(&json!({"width": 832, "height": 480, "frames": 33}), spec, "conservative");
        assert_eq!(b_cons, spec["graphBudgetGiB"]["conservative480"].as_u64().unwrap());
        assert_eq!(wan_tile_pixels("conservative", b_cons, spec), 128);

        let b_bal =
            graph_budget(&json!({"width": 832, "height": 480, "frames": 33}), spec, "balanced");
        assert_eq!(b_bal, spec["graphBudgetGiB"]["balanced480"].as_u64().unwrap());
        assert_eq!(wan_tile_pixels("balanced", b_bal, spec), 256);

        let b_high =
            graph_budget(&json!({"width": 832, "height": 480, "frames": 49}), spec, "balanced");
        assert_eq!(b_high, spec["graphBudgetGiB"]["highTokenCount"].as_u64().unwrap());
        assert_eq!(wan_tile_pixels("balanced", b_high, spec), 256);

        let b_720 =
            graph_budget(&json!({"width": 1280, "height": 720, "frames": 81}), spec, "balanced");
        assert_eq!(b_720, spec["graphBudgetGiB"]["highTokenCount720"].as_u64().unwrap_or(11));
        assert_eq!(wan_tile_pixels("balanced", b_720, spec), 384);
    }

    #[test]
    fn lightx2v_sigmas_four_steps_matches_python() {
        let sigmas = lightx2v_sigmas(4);
        assert_eq!(sigmas.len(), 5);
        assert!((sigmas[0] - 1.0).abs() < 1e-12);
        assert!((sigmas[1] - 0.9375).abs() < 1e-12);
        assert!((sigmas[2] - (2.5 / 3.0)).abs() < 1e-12);
        assert!((sigmas[3] - 0.625).abs() < 1e-12);
        assert!((sigmas[4] - 0.0).abs() < 1e-12);
    }

    #[test]
    fn image_pad_and_fit_preserve_exact_geometry() {
        let mut src = image::RgbaImage::from_pixel(400, 200, Rgba([255, 0, 0, 255]));
        src.put_pixel(0, 0, Rgba([0, 255, 0, 0]));
        let dyn_img = DynamicImage::ImageRgba8(src);

        let padded = pad_image_gray(&dyn_img, 1024, 1024);
        assert_eq!((padded.width(), padded.height()), (1024, 1024));
        let top_left = padded.to_rgb8().get_pixel(0, 0).0;
        assert_eq!(top_left, [127, 127, 127]);

        let fitted = fit_image_rgb(&dyn_img, 832, 480);
        assert_eq!((fitted.width(), fitted.height()), (832, 480));
    }

    #[test]
    fn preview_jpeg_encoding_respects_size_and_dimension_limits() {
        let img = DynamicImage::ImageRgb8(RgbImage::from_pixel(1024, 512, Rgb([64, 128, 192])));
        let png_b64 = encode_fast_png(&img).expect("png");
        let url = encode_preview_jpeg(&png_b64).expect("preview url");
        let encoded = url.strip_prefix("data:image/jpeg;base64,").expect("jpeg prefix");
        let raw = B64.decode(encoded).expect("decode jpeg");
        assert!(raw.len() <= 96 * 1024);
        let dims = image::ImageReader::with_format(Cursor::new(raw), ImageFormat::Jpeg)
            .into_dimensions()
            .expect("jpeg dims");
        assert!(dims.0 <= 384 && dims.1 <= 384);
        assert_eq!(dims, (384, 192));
    }

    #[test]
    fn parse_wan_log_metrics_extracts_passes_vae_and_tensor_loads() {
        let log = "\
[I] loading tensors completed\n\
[I] encode_first_stage completed, taking 450 ms\n\
[I] sampling(high noise) completed, taking 12.5s\n\
[I] loading tensors completed\n\
[I] sampling completed, taking 11.2s\n\
[I] decode_first_stage completed, taking 3.4s\n";
        let metrics = parse_wan_log_metrics(log);
        assert_eq!(metrics.tensor_loads, 2);
        assert_eq!(metrics.expert_times.get("high"), Some(&12.5));
        assert_eq!(metrics.expert_times.get("low"), Some(&11.2));
        assert!((metrics.vae_times["encode"] - 0.45).abs() < 1e-6);
        assert!((metrics.vae_times["decode"] - 3.4).abs() < 1e-6);
    }

    #[test]
    fn sd_cpp_status_requires_zero_python() {
        let temp = tempfile::tempdir().expect("tempdir");
        let models_root = temp.path().join("models");
        let runner_dir = models_root.join("_runners/sd-cpp");
        std::fs::create_dir_all(&runner_dir).expect("runner dir");
        for name in adapters::sd_cpp_runtime_manifest()["variants"][0]["serverFiles"]
            .as_object()
            .unwrap()
            .keys()
        {
            std::fs::write(runner_dir.join(name), b"x").expect("server file");
        }
        assert!(adapters::sd_cpp_runtime_ready(&models_root));

        let settings = Settings {
            engine: "native".into(),
            video_engine: Some("native".into()),
            acceleration: "auto".into(),
            memory_policy: "auto".into(),
            adapter_memory_policy: "offload".into(),
            python: temp.path().join("nonexistent/python.exe"),
            adapter_python: None,
            worker: temp.path().join("nonexistent/worker.py"),
            models_root: models_root.clone(),
            loras_root: temp.path().join("loras"),
            remote_url: String::new(),
            remote_key: String::new(),
            remote_serve: false,
            remote_port: 3211,
            environment_overrides: Vec::new(),
        };
        let status = adapters::Status::new(&settings);
        assert!(status.runtime_error.is_some());
        let wan = status.model("wan2.2-i2v-a14b-gguf");
        let reason = wan["unavailableReason"].as_str().unwrap_or("");
        assert!(
            !reason.contains("Python") && !reason.contains("运行库"),
            "unexpected python requirement for sd-cpp model: {reason}"
        );
    }

    #[test]
    fn file_lease_pins_file_and_detects_validity() {
        let temp = tempfile::tempdir().expect("tempdir");
        let file_path = temp.path().join("weight.bin");
        let payload = b"huiyu-sdcpp-test-weight";
        std::fs::write(&file_path, payload).expect("write");
        let expected = hex::encode(aws_lc_rs::digest::digest(&aws_lc_rs::digest::SHA256, payload).as_ref());
        let cancel = CancellationToken::new();
        let lease = acquire_file_lease(&file_path, &expected, &cancel).expect("lease");
        #[cfg(windows)]
        {
            assert!(lease.valid(), "Windows NTFS file lease should be active and valid");
            // Concurrent write must be denied while lease is held.
            assert!(
                std::fs::OpenOptions::new().write(true).open(&file_path).is_err(),
                "lease must block concurrent writes"
            );
        }
        drop(lease);
        // After dropping lease, writes succeed again.
        assert!(std::fs::OpenOptions::new().write(true).open(&file_path).is_ok());
    }
}
