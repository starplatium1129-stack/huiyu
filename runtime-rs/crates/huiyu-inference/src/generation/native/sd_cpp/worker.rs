//! Windows Anima transport for the pinned sd.cpp C API. A single owner sends
//! one pass at a time. The existing process tree, leases and memory policy
//! stay in the gateway, while CUDA and the model context live in its child.
mod ffi;
mod mapping;
mod pipeline;

use super::super::protocol_error;
use super::{
    Job,
    server::ServerIdentity,
    set_progress, set_stage,
};
use crate::error::{ApiError, Result};
use image::{GrayImage, RgbImage};
use mapping::Mapping;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    fs::{File, OpenOptions},
    io::{self, Read, Write},
    os::windows::{fs::OpenOptionsExt, io::AsRawHandle},
    path::{Path, PathBuf},
    sync::{
        Arc, Condvar, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::windows::named_pipe::{NamedPipeServer, ServerOptions},
};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;
use windows_sys::Win32::System::Pipes::GetNamedPipeClientProcessId;

pub(super) use pipeline::{execute, execute_single_ref};
const MAX_CONTROL: usize = 4 * 1024 * 1024;
const MAX_PREVIEW: usize = 1024 * 1024;
const MAX_REF_IMAGES: usize = 8;
const SHM_SMALL_CAPACITY: usize = 64 * 1024 * 1024;
const SHM_SHRINK_STREAK: u8 = 3;
const PREFIX: &str = r"\\.\pipe\huiyu-anima-";

fn closed() -> ApiError {
    ApiError::new(499, "ABORT_ERR", "独立推理已取消")
}
fn invalid() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "invalid sd.cpp worker frame")
}

#[derive(Serialize, Deserialize)]
pub(super) struct Launch {
    dir: PathBuf,
    backend: String,
    context: Value,
    loras: BTreeMap<String, PathBuf>,
    #[serde(default)]
    weight_residency_ttl_secs: Option<u64>,
    #[serde(default)]
    normal_idle_secs: Option<u64>,
}

impl Launch {
    pub fn new(
        identity: &ServerIdentity,
        dir: &Path,
        components: &BTreeMap<String, (PathBuf, String)>,
        packed: bool,
        model_args: Option<&str>,
        lora_dir: Option<&Path>,
    ) -> Result<Self> {
        let backend_arg = if identity.text_encoder_cpu {
            format!("{},te=cpu", identity.backend)
        } else {
            identity.backend.clone()
        };
        let mut context = json!({
            "backend": backend_arg, "rng_type":"cpu", "flash_attn_mode":"on", "enable_mmap":true,
        });
        for (flag, key) in [
            ("diffusion-model", "diffusion_model_path"),
            ("llm", "llm_path"),
            ("vae", "vae_path"),
        ] {
            let path = &components.get(flag).ok_or_else(protocol_error)?.0;
            context[key] = json!(crate::file_paths::absolute(path)?);
        }
        for (flag, key) in [
            ("tokenizer", "tokenizer"),
            ("llm-vision", "llm_vision_path"),
            ("llm_vision", "llm_vision_path"),
        ] {
            if let Some((path, _)) = components.get(flag) {
                context[key] = json!(crate::file_paths::absolute(path)?);
            }
        }
        if identity.placement.resident() {
            context["eager_load"] = json!(true);
        } else if identity.placement.moss_ttl_secs().is_some() {
            // Reclaim the text encoder when the DiT needs its memory while keeping
            // mmap streaming without forced disk-only offload.
            context["max_vram"] = json!(format!("{}={}", identity.backend, identity.budget_gib));
        } else {
            context["params_backend"] = json!("disk");
            context["disable_prefetch"] = json!(true);
            context["max_vram"] = json!(format!("{}={}", identity.backend, identity.budget_gib));
        }
        if identity.int8_fused {
            if !packed && lora_dir.is_none() {
                context["wtype"] = json!("q8_0");
            }
            context["linear_type"] = json!("dit=i8");
        }
        context["conditioning_cache_size"] = json!(super::server::CONDITIONING_CACHE_SIZE);
        if identity.backend.starts_with("cuda")
            && super::server::should_use_sage_attn(&identity.model_id)
        {
            context["sage_attn"] = json!(true);
        }
        if let Some(args) = model_args {
            context["model_args"] = json!(args);
        }
        let mut loras = BTreeMap::new();
        for entry in &identity.anima_loras {
            let name = entry
                .path
                .file_name()
                .and_then(|n| n.to_str())
                .ok_or_else(protocol_error)?;
            let resolved = match lora_dir {
                Some(dir) => dir.join(name),
                None => entry.path.clone(),
            };
            loras.insert(name.to_owned(), crate::file_paths::absolute(&resolved)?);
        }
        Ok(Self {
            dir: crate::file_paths::absolute(dir)?,
            backend: identity.backend.clone(),
            context,
            loras,
            weight_residency_ttl_secs: identity.placement.moss_ttl_secs(),
            normal_idle_secs: identity.placement.normal_idle_secs(),
        })
    }
}

#[derive(Serialize, Deserialize)]
struct Frame {
    id: Uuid,
    output: [u32; 2],
    input: Option<[u32; 2]>,
    mask: bool,
    #[serde(default)]
    ref_images: Vec<[u32; 2]>,
}

fn pixels([w, h]: [u32; 2]) -> io::Result<usize> {
    if !(2..=16384).contains(&w) || !(2..=16384).contains(&h) || w * h > 64 * 1024 * 1024 {
        return Err(invalid());
    }
    Ok((w * h) as usize)
}

impl Frame {
    fn capacity(&self) -> io::Result<usize> {
        let out = pixels(self.output)? * 3;
        if self.mask && self.input != Some(self.output) {
            return Err(invalid());
        }
        if !self.ref_images.is_empty() && (self.input.is_some() || self.mask || self.ref_images.len() > MAX_REF_IMAGES) {
            return Err(invalid());
        }
        let input_bytes = if !self.ref_images.is_empty() {
            let mut total = 0usize;
            for &dims in &self.ref_images {
                total = total
                    .checked_add(pixels(dims)? * 3)
                    .ok_or_else(invalid)?;
            }
            total
        } else {
            self.input.map(pixels).transpose()?.unwrap_or(0) * if self.mask { 4 } else { 3 }
        };
        Ok(out.max(input_bytes))
    }
}

// Give cancellation and other requests a chance to run while moving large
// pixels. The pipe remains the ownership barrier: input is copied before
// sending a command; output is copied only after its Complete event.
const SHM_INLINE_COPY: usize = 8 * 1024 * 1024;
const SHM_COPY_CHUNK: usize = 2 * 1024 * 1024;

enum CopyTarget<'a> {
    Mapping(&'a mut Mapping),
    Buffer(&'a mut Vec<u8>),
}

async fn copy_pixels(
    spans: &[(usize, &[u8])],
    total_bytes: usize,
    cancel: &CancellationToken,
    mut target: CopyTarget<'_>,
) -> Result<()> {
    let large = total_bytes > SHM_INLINE_COPY;
    let chunk_size = if large { SHM_COPY_CHUNK } else { SHM_INLINE_COPY };
    let mut in_turn = 0;
    for &(offset, bytes) in spans {
        for (index, chunk) in bytes.chunks(chunk_size).enumerate() {
            if large && in_turn + chunk.len() > SHM_COPY_CHUNK {
                tokio::task::yield_now().await;
                in_turn = 0;
            }
            if cancel.is_cancelled() {
                return Err(closed());
            }
            match &mut target {
                CopyTarget::Mapping(map) => map.write(offset + index * chunk_size, chunk)?,
                CopyTarget::Buffer(output) => {
                    debug_assert_eq!(offset + index * chunk_size, output.len());
                    output.extend_from_slice(chunk);
                }
            }
            in_turn += chunk.len();
        }
    }
    if cancel.is_cancelled() {
        return Err(closed());
    }
    Ok(())
}

async fn copy_output(source: &[u8], cancel: &CancellationToken) -> Result<Vec<u8>> {
    if cancel.is_cancelled() {
        return Err(closed());
    }
    let mut output = Vec::with_capacity(source.len());
    copy_pixels(
        &[(0, source)],
        source.len(),
        cancel,
        CopyTarget::Buffer(&mut output),
    )
    .await?;
    Ok(output)
}

#[derive(Serialize, Deserialize)]
struct WireRequest<P> {
    frame: Frame,
    payload: P,
}

#[derive(Serialize, Deserialize)]
enum WireCommand<P> {
    Generate(WireRequest<P>),
    Unload,
}

type Request = WireRequest<Value>;
type Command = WireCommand<Value>;

#[derive(Serialize, Deserialize)]
enum Event {
    Ready,
    Progress {
        step: u64,
        total: u64,
        preview: usize,
        #[serde(default)]
        width: u32,
        #[serde(default)]
        height: u32,
    },
    Decoding,
    VideoMemory(super::dxgi::Budget),
    Complete {
        recipe: String,
    },
    Unloaded,
    Cancelled,
    Failure(String),
}

fn encode(value: &impl Serialize) -> io::Result<Vec<u8>> {
    // Serialize behind the reserved length in one buffer. Both borrowed
    // parent commands and owned child commands have the same JSON layout.
    let mut frame = Vec::with_capacity(128);
    frame.extend_from_slice(&[0; 4]);
    serde_json::to_writer(&mut frame, value)?;
    let len = frame.len() - 4;
    if len > MAX_CONTROL {
        return Err(invalid());
    }
    frame[..4].copy_from_slice(&(len as u32).to_le_bytes());
    Ok(frame)
}

fn body(len: u32) -> io::Result<Vec<u8>> {
    if len == 0 || len as usize > MAX_CONTROL {
        return Err(invalid());
    }
    Ok(vec![0; len as usize])
}

fn receive<T: DeserializeOwned>(pipe: &mut File) -> io::Result<T> {
    let mut header = [0; 4];
    pipe.read_exact(&mut header)?;
    let mut bytes = body(u32::from_le_bytes(header))?;
    pipe.read_exact(&mut bytes)?;
    Ok(serde_json::from_slice(&bytes)?)
}

async fn event(pipe: &mut NamedPipeServer) -> io::Result<Event> {
    let mut bytes = body(pipe.read_u32_le().await?)?;
    pipe.read_exact(&mut bytes).await?;
    Ok(serde_json::from_slice(&bytes)?)
}

pub(super) struct Client {
    pub(super) budget: Option<super::dxgi::Budget>,
    pipe: NamedPipeServer,
    shm: Option<Arc<Mapping>>,
    shm_small_passes: u8,
    pub clean_cancel: bool,
}

fn reuse_shm_slot(existing: Option<usize>, needed: usize, small_passes: &mut u8) -> bool {
    let Some(capacity) = existing.filter(|capacity| *capacity >= needed) else {
        *small_passes = 0;
        return false;
    };
    // A large reference batch can leave a committed pagefile mapping behind
    // for the whole worker lifetime. Reclaim on a sustained shift to smaller
    // passes, not on one small draft between large passes.
    if capacity <= SHM_SMALL_CAPACITY || needed >= capacity / 4 {
        *small_passes = 0;
        return true;
    }
    *small_passes += 1;
    if *small_passes < SHM_SHRINK_STREAK {
        true
    } else {
        *small_passes = 0;
        false
    }
}

pub(super) struct Output {
    pub image: RgbImage,
    pub recipe: String,
}

/// Zero-copy read-only view of the worker's completed RGB pixels inside the
/// shared-memory mapping. While any `ShmOutput` is alive, `Arc::get_mut` keeps
/// the parent from reusing that mapping for another pass.
pub(super) struct ShmOutput {
    mapping: Arc<Mapping>,
    width: u32,
    height: u32,
    len: usize,
    pub recipe: String,
}

impl ShmOutput {
    pub fn dimensions(&self) -> (u32, u32) {
        (self.width, self.height)
    }

    pub fn pixels(&self) -> io::Result<&[u8]> {
        self.mapping.read(0, self.len)
    }
}

impl Client {
    pub fn create(command: &mut tokio::process::Command) -> io::Result<Self> {
        let id = Uuid::new_v4().simple().to_string();
        let pipe = ServerOptions::new()
            .first_pipe_instance(true)
            .reject_remote_clients(true)
            .max_instances(1)
            .create(format!("{PREFIX}{id}"))?;
        *command = tokio::process::Command::new(std::env::current_exe()?);
        command
            .arg("--anima-worker")
            .arg(id)
            .env_remove("GGML_BACKEND_PATH");
        Ok(Self {
            pipe,
            shm: None,
            shm_small_passes: 0,
            budget: None,
            clean_cancel: false,
        })
    }

    pub async fn connect(&mut self, pid: u32, launch: Launch) -> io::Result<()> {
        self.pipe.connect().await?;
        let mut peer = 0;
        // SAFETY: pipe stays open and peer is a writable DWORD. No paths or
        // requests are sent until the kernel confirms the child's identity.
        if unsafe { GetNamedPipeClientProcessId(self.pipe.as_raw_handle(), &mut peer) } == 0
            || pid == 0
            || peer != pid
        {
            return Err(invalid());
        }
        self.pipe.write_all(&encode(&launch)?).await?;
        match event(&mut self.pipe).await? {
            Event::Ready => Ok(()),
            Event::Failure(detail) => Err(io::Error::other(detail)),
            _ => Err(invalid()),
        }
    }

    /// Release GPU weights inside the resident worker while keeping the child
    /// process, loaded DLLs, CUDA context, and host weight mappings warm.
    pub async fn unload_weights(&mut self) -> io::Result<()> {
        let cmd = encode(&Command::Unload)?;
        self.pipe.write_all(&cmd).await?;
        match tokio::time::timeout(Duration::from_secs(10), event(&mut self.pipe)).await {
            Ok(Ok(Event::Unloaded)) => Ok(()),
            Ok(Ok(Event::Failure(detail))) => Err(io::Error::other(detail)),
            Ok(Ok(_)) => Err(invalid()),
            Ok(Err(err)) => Err(err),
            Err(_) => Err(io::Error::new(io::ErrorKind::TimedOut, "worker unload timed out")),
        }
    }

    pub async fn generate_shm(
        &mut self,
        job: Option<&Arc<Job>>,
        payload: &Value,
        input: Option<&RgbImage>,
        ref_images: &[RgbImage],
        mask: Option<&GrayImage>,
        cancel: &CancellationToken,
    ) -> Result<ShmOutput> {
        self.clean_cancel = false;
        if cancel.is_cancelled() {
            return Err(closed());
        }
        if !ref_images.is_empty() && (input.is_some() || mask.is_some() || ref_images.len() > MAX_REF_IMAGES) {
            return Err(protocol_error());
        }
        let side = |key: &str| {
            payload[key]
                .as_u64()
                .and_then(|n| u32::try_from(n).ok())
                .ok_or_else(protocol_error)
        };
        let mut frame = Frame {
            id: Uuid::nil(),
            output: [side("width")?, side("height")?],
            input: input.map(|i| i.dimensions().into()),
            mask: mask.is_some(),
            ref_images: ref_images.iter().map(|i| i.dimensions().into()).collect(),
        };
        if mask.is_some_and(|m| Some(m.dimensions().into()) != frame.input) {
            return Err(protocol_error());
        }
        let [width, height] = frame.output;
        let needed = frame.capacity()?;
        let can_mutate_existing = self
            .shm
            .as_ref()
            .is_some_and(|m| Arc::strong_count(m) == 1);
        let reuse = can_mutate_existing
            && reuse_shm_slot(
                self.shm.as_ref().map(|m| m.capacity()),
                needed,
                &mut self.shm_small_passes,
            );
        if reuse {
            let existing = Arc::get_mut(self.shm.as_mut().unwrap()).ok_or_else(protocol_error)?;
            existing.reset_cancel();
            frame.id = existing.id();
        } else {
            frame.id = Uuid::new_v4();
            match Mapping::map(&frame, true) {
                Ok(mapping) => self.shm = Some(Arc::new(mapping)),
                Err(error) => {
                    // Shrinking is best effort. The old slot remains valid
                    // if reserving a second mapping briefly hits commit limits.
                    let existing = self
                        .shm
                        .as_mut()
                        .filter(|mapping| mapping.capacity() >= needed)
                        .and_then(Arc::get_mut)
                        .ok_or(error)?;
                    existing.reset_cancel();
                    frame.id = existing.id();
                }
            }
        }
        let map = Arc::get_mut(self.shm.as_mut().unwrap()).ok_or_else(protocol_error)?;
        let mut inputs: Vec<(usize, &[u8])> = Vec::with_capacity(ref_images.len() + 2);
        if let Some(image) = input {
            inputs.push((0, image.as_raw().as_slice()));
        }
        if let Some(mask) = mask {
            inputs.push((pixels(frame.output)? * 3, mask.as_raw().as_slice()));
        }
        let mut ref_offset = 0usize;
        for image in ref_images {
            let bytes = image.as_raw().as_slice();
            inputs.push((ref_offset, bytes));
            ref_offset += bytes.len();
        }
        let input_bytes = inputs.iter().map(|(_, bytes)| bytes.len()).sum();
        if let Err(error) = copy_pixels(&inputs, input_bytes, cancel, CopyTarget::Mapping(map)).await
        {
            // No generate frame reached the worker; it is still idle. The
            // next request will overwrite any partially staged input.
            self.clean_cancel = error.code == "ABORT_ERR";
            return Err(error);
        }
        let request = encode(&WireCommand::Generate(WireRequest { frame, payload }))?;
        let pipe = &mut self.pipe;
        let map = self.shm.as_ref().unwrap();
        let pass_started = Instant::now();
        let mut first_step_ms: Option<u64> = None;
        let mut decoding_started: Option<Instant> = None;
        let mut preview_frames_sent: u64 = 0;
        self.budget = None;
        let started = AtomicBool::new(false);
        let work = async {
            started.store(true, Ordering::Relaxed);
            pipe.write_all(&request).await?;
            loop {
                match event(pipe).await? {
                    Event::Progress {
                        step,
                        total,
                        preview,
                        width,
                        height,
                    } if preview <= MAX_PREVIEW => {
                        if first_step_ms.is_none() && step >= 1 {
                            first_step_ms = Some(pass_started.elapsed().as_millis() as u64);
                        }
                        let mut bytes = vec![0; preview];
                        pipe.read_exact(&mut bytes).await?;
                        if let Some(job) = job {
                            let frame = (!bytes.is_empty()).then(|| {
                                preview_frames_sent += 1;
                                let version = uuid::Uuid::new_v4().simple().to_string();
                                let rgba_len = (width as usize)
                                    .checked_mul(height as usize)
                                    .and_then(|px| px.checked_mul(4));
                                if width > 0 && height > 0 && rgba_len == Some(bytes.len()) {
                                    crate::generation::SamplerPreview::Rgba {
                                        version,
                                        width,
                                        height,
                                        bytes: bytes.into(),
                                        final_frame: false,
                                    }
                                } else {
                                    crate::generation::SamplerPreview::Jpeg(version, bytes.into())
                                }
                            });
                            set_progress(job, step, total, frame).await;
                        }
                    }
                    Event::VideoMemory(budget) => self.budget = Some(budget),
                    Event::Decoding => {
                        decoding_started.get_or_insert_with(Instant::now);
                        if let Some(job) = job {
                            set_stage(job, "decoding").await;
                        }
                    }
                    Event::Complete { recipe } => {
                        if let Some(job) = job {
                            let now = Instant::now();
                            let (sampling_ms, vae_decode_ms) = match decoding_started {
                                Some(dec) => (
                                    dec.saturating_duration_since(pass_started).as_millis() as u64,
                                    now.saturating_duration_since(dec).as_millis() as u64,
                                ),
                                None => (
                                    now.saturating_duration_since(pass_started).as_millis() as u64,
                                    0,
                                ),
                            };
                            let mut state = job.state.lock().await;
                            let meta = Arc::make_mut(&mut state.metadata);
                            meta["postStepTiming"]["samplingMs"] = json!(sampling_ms);
                            if let Some(ms) = first_step_ms {
                                meta["postStepTiming"]["firstStepMs"] = json!(ms);
                            }
                            meta["postStepTiming"]["vaeDecodeMs"] = json!(vae_decode_ms);
                            meta["postStepTiming"]["previewFramesSent"] = json!(preview_frames_sent);
                        }
                        return Ok(Some(recipe));
                    }
                    Event::Cancelled => return Ok(None),
                    Event::Failure(detail) => return Err(io::Error::other(detail)),
                    _ => return Err(invalid()),
                }
            }
        };
        tokio::pin!(work);
        let recipe = tokio::select! {
            biased;
            _=cancel.cancelled() => {
                if !started.load(Ordering::Relaxed) {
                    // Draining a future that never sent anything would
                    // submit a cancelled request solely to cancel it again.
                    self.clean_cancel = true;
                    return Err(closed());
                }
                map.stop();
                // Keep draining the same framed read. A late response may never
                // be consumed as the next pass's first message.
                self.clean_cancel = matches!(tokio::time::timeout(Duration::from_millis(350),work).await, Ok(Ok(_)));
                if !self.clean_cancel {
                    self.shm = None;
                    self.shm_small_passes = 0;
                }
                return Err(closed());
            }
            result = &mut work => result.map_err(|err| ApiError::new(502,"NATIVE_WORKER_FAILED",format!("原生推理进程异常退出或返回错误（{err}）")))?,
            _=tokio::time::sleep(Duration::from_secs(40*60)) => return Err(ApiError::new(504,"NATIVE_TIMEOUT","原生推理超时")),
        }.ok_or_else(closed)?;
        let len = pixels([width, height])? * 3;
        let mapping = Arc::clone(self.shm.as_ref().ok_or_else(protocol_error)?);
        let _ = mapping.read(0, len)?;
        Ok(ShmOutput {
            mapping,
            width,
            height,
            len,
            recipe,
        })
    }

    pub async fn generate_discard(
        &mut self,
        payload: &Value,
        cancel: &CancellationToken,
    ) -> Result<()> {
        let _ = self
            .generate_shm(None, payload, None, &[], None, cancel)
            .await?;
        Ok(())
    }

    pub async fn generate(
        &mut self,
        job: Option<&Arc<Job>>,
        payload: &Value,
        input: Option<&RgbImage>,
        ref_images: &[RgbImage],
        mask: Option<&GrayImage>,
        cancel: &CancellationToken,
    ) -> Result<Output> {
        let shm = self
            .generate_shm(job, payload, input, ref_images, mask, cancel)
            .await?;
        let (width, height) = shm.dimensions();
        let completed = shm.pixels()?;
        let bytes = match copy_output(completed, cancel).await {
            Ok(bytes) => bytes,
            Err(error) => {
                // The terminal frame is already drained. A cancelled copy
                // publishes no pixels and doesn't send another cancel/command.
                self.clean_cancel = error.code == "ABORT_ERR";
                return Err(error);
            }
        };
        Ok(Output {
            image: RgbImage::from_raw(width, height, bytes).ok_or_else(protocol_error)?,
            recipe: shm.recipe,
        })
    }
}

struct IdleState {
    busy: bool,
    stopped: bool,
    deadline: Option<Instant>,
}

struct StopIdle<'a>(&'a (Mutex<IdleState>, Condvar));

impl Drop for StopIdle<'_> {
    fn drop(&mut self) {
        let mut state = self.0.0.lock().unwrap_or_else(|error| error.into_inner());
        state.stopped = true;
        self.0.1.notify_one();
    }
}

fn run_idle_reaper(
    ttl: Duration,
    state: &(Mutex<IdleState>, Condvar),
    ctx_lock: &Mutex<()>,
    unload: &(dyn Fn() -> bool + Sync),
) {
    let (lock, cv) = state;
    let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    loop {
        if guard.stopped {
            return;
        }
        let Some(deadline) = (!guard.busy).then_some(guard.deadline).flatten() else {
            guard = cv.wait(guard).unwrap_or_else(|e| e.into_inner());
            continue;
        };
        let now = Instant::now();
        if now < deadline {
            let (next, _) = cv
                .wait_timeout(guard, deadline - now)
                .unwrap_or_else(|e| e.into_inner());
            guard = next;
            continue;
        }
        guard.deadline = None;
        drop(guard);
        if let Ok(_ctx_guard) = ctx_lock.try_lock() {
            if !unload() {
                // Retry briefly if DGL reported busy.
                let mut g = lock.lock().unwrap_or_else(|e| e.into_inner());
                if !g.busy && !g.stopped && g.deadline.is_none() {
                    g.deadline = Some(Instant::now() + ttl.min(Duration::from_millis(200)));
                }
                guard = g;
                continue;
            }
        }
        guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    }
}

pub fn child(id: &str) -> io::Result<()> {
    if id.len() != 32 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(invalid());
    }
    // The worker does not grant the pipe server an impersonation token.
    let mut pipe = OpenOptions::new()
        .read(true)
        .write(true)
        .security_qos_flags(0x0001_0000)
        .open(format!("{PREFIX}{id}"))?;
    let launch: Launch = receive(&mut pipe)?;
    let ttl = launch.weight_residency_ttl_secs.map(Duration::from_secs);
    let normal = launch.normal_idle_secs.map(Duration::from_secs);
    let monitor = normal.zip(ttl).filter(|(normal, max)| normal < max)
        .and_then(|_| super::dxgi::Monitor::open(&launch.backend));
    let mut model = match ffi::Model::open(launch) {
        Ok(model) => model,
        Err(e) => {
            pipe.write_all(&encode(&Event::Failure(e.to_string()))?)?;
            return Err(e);
        }
    };
    let unload = model.unload_handle();
    let ctx_lock = Mutex::new(());
    let idle_state = (
        Mutex::new(IdleState {
            busy: false,
            stopped: false,
            deadline: None,
        }),
        Condvar::new(),
    );
    std::thread::scope(|scope| {
        // A framing error can return via `?`; wake the reaper before scope
        // joins on every exit, even if we never enter the command loop.
        let _stop_idle = StopIdle(&idle_state);
        if let Some(ttl) = ttl {
            let state_ref = &idle_state;
            let ctx_ref = &ctx_lock;
            let unload_ref = &unload;
            if let Err(error) = std::thread::Builder::new().spawn_scoped(scope, move || {
                run_idle_reaper(ttl, state_ref, ctx_ref, &|| unload_ref.unload());
            }) {
                let _ = pipe.write_all(&encode(&Event::Failure(error.to_string()))?);
                return Err(error);
            }
        }
        pipe.write_all(&encode(&Event::Ready)?)?;
        loop {
            let command: Command = match receive(&mut pipe) {
                Ok(cmd) => cmd,
                Err(e) => break Err(e),
            };
            match command {
                Command::Unload => {
                    {
                        let mut g = idle_state.0.lock().unwrap_or_else(|e| e.into_inner());
                        g.busy = true;
                        g.deadline = None;
                    }
                    let ok = {
                        let _ctx_guard = ctx_lock.lock().unwrap_or_else(|e| e.into_inner());
                        unload.unload()
                    };
                    {
                        let mut g = idle_state.0.lock().unwrap_or_else(|e| e.into_inner());
                        g.busy = false;
                    }
                    let reply = if ok {
                        Event::Unloaded
                    } else {
                        Event::Failure("worker unload_models failed".into())
                    };
                    if let Err(e) = pipe.write_all(&encode(&reply)?) {
                        break Err(e);
                    }
                    continue;
                }
                Command::Generate(request) => {
                    {
                        let mut g = idle_state.0.lock().unwrap_or_else(|e| e.into_inner());
                        g.busy = true;
                        g.deadline = None;
                    }
                    let response = {
                        let _ctx_guard = ctx_lock.lock().unwrap_or_else(|e| e.into_inner());
                        model.generate(&mut pipe, request)
                    };
                    // Keep the original deadline under process pressure. On an
                    // unsupported driver the existing whole-card watch still runs.
                    let budget = monitor.as_ref().and_then(|m| m.sample());
                    let idle = if budget.is_some_and(|b| b.tight()) { normal } else { ttl };
                    {
                        let mut g = idle_state.0.lock().unwrap_or_else(|e| e.into_inner());
                        g.busy = false;
                        if let Some(idle) = idle {
                            g.deadline = Some(Instant::now() + idle);
                            idle_state.1.notify_one();
                        }
                    }
                    let response = match response {
                        Ok(event) => event,
                        Err(e) => {
                            let _ = pipe.write_all(&encode(&Event::Failure(e.to_string()))?);
                            break Err(e);
                        }
                    };
                    if let Some(budget) = budget {
                        pipe.write_all(&encode(&Event::VideoMemory(budget))?)?;
                    }
                    if let Err(e) = pipe.write_all(&encode(&response)?) {
                        break Err(e);
                    }
                }
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn cancellation_drains_the_partial_reply_before_reusing_the_pipe() {
        use tokio::net::windows::named_pipe::ClientOptions;
        let name = format!("{PREFIX}{}", Uuid::new_v4().simple());
        let mut client = Client {
            budget: None,
            pipe: ServerOptions::new()
                .first_pipe_instance(true)
                .create(&name)
                .unwrap(),
            shm: None,
            shm_small_passes: 0,
            clean_cancel: false,
        };
        let mut peer = ClientOptions::new().open(&name).unwrap();
        client.pipe.connect().await.unwrap();
        let token = CancellationToken::new();
        let payload = json!({"width": 8, "height": 4});
        let parent = async {
            let first = client.generate(None, &payload, None, &[], None, &token).await;
            assert_eq!(first.err().unwrap().code, "ABORT_ERR");
            assert!(client.clean_cancel);
            let next = client
                .generate(None, &payload, None, &[], None, &CancellationToken::new())
                .await
                .unwrap();
            assert!(!client.clean_cancel);
            assert_eq!(next.recipe, "next");
            assert_eq!(next.image.as_raw(), &[42; 96]);
        };
        let child = async {
            for recipe in ["stale", "next"] {
                let mut bytes = body(peer.read_u32_le().await.unwrap()).unwrap();
                peer.read_exact(&mut bytes).await.unwrap();
                let Command::Generate(request) = serde_json::from_slice(&bytes).unwrap() else {
                    panic!("expected Generate command");
                };
                let mut map = Mapping::map(&request.frame, false).unwrap();
                let reply = encode(&Event::Complete {
                    recipe: recipe.into(),
                })
                .unwrap();
                map.write(0, &[42; 96]).unwrap();
                peer.write_all(&reply[..5]).await.unwrap();
                if recipe == "stale" {
                    tokio::task::yield_now().await;
                    token.cancel();
                    while map.cancel().load(std::sync::atomic::Ordering::Acquire) == 0 {
                        tokio::task::yield_now().await;
                    }
                }
                peer.write_all(&reply[5..]).await.unwrap();
            }
        };
        tokio::time::timeout(Duration::from_secs(5), async {
            tokio::join!(parent, child)
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn cancel_during_large_upload_does_not_submit_a_frame() {
        use tokio::net::windows::named_pipe::ClientOptions;

        let name = format!("{PREFIX}{}", Uuid::new_v4().simple());
        let mut client = Client {
            budget: None,
            pipe: ServerOptions::new()
                .first_pipe_instance(true)
                .create(&name)
                .unwrap(),
            shm: None,
            shm_small_passes: 0,
            clean_cancel: false,
        };
        let mut peer = ClientOptions::new().open(&name).unwrap();
        client.pipe.connect().await.unwrap();
        let token = CancellationToken::new();
        let images = [RgbImage::new(2048, 2048)];
        let cancelled = json!({"width": 8, "height": 4, "id": "cancelled"});
        let next = json!({"width": 8, "height": 4, "id": "next"});

        let parent = async {
            let error = client
                .generate(None, &cancelled, None, &images, None, &token)
                .await
                .err()
                .unwrap();
            assert_eq!(error.code, "ABORT_ERR");
            assert!(client.clean_cancel);
            let image = client
                .generate(None, &next, None, &[], None, &CancellationToken::new())
                .await
                .unwrap()
                .image;
            assert_eq!(image.as_raw(), &[9; 96]);
        };
        let child = async {
            token.cancel();
            let mut bytes = body(peer.read_u32_le().await.unwrap()).unwrap();
            peer.read_exact(&mut bytes).await.unwrap();
            let Command::Generate(request) = serde_json::from_slice(&bytes).unwrap() else {
                panic!("expected Generate command");
            };
            // The next pass must be the first actual frame on the wire.
            assert_eq!(request.payload["id"], "next");
            let mut map = Mapping::map(&request.frame, false).unwrap();
            map.write(0, &[9; 96]).unwrap();
            peer.write_all(&encode(&Event::Complete { recipe: String::new() }).unwrap())
                .await
                .unwrap();
        };
        tokio::time::timeout(Duration::from_secs(5), async {
            tokio::join!(biased; parent, child)
        })
        .await
        .unwrap();
    }

    #[test]
    fn rejects_invalid_bounds_before_allocating_or_opening_a_mapping() {
        assert!(body(u32::MAX).is_err());
        assert!(body(0).is_err());
        assert!(pixels([u32::MAX, 1]).is_err());
        let mut frame = Frame {
            id: Uuid::new_v4(),
            output: [832, 1216],
            input: None,
            mask: true,
            ref_images: Vec::new(),
        };
        assert!(frame.capacity().is_err());
        frame.input = Some([1216, 832]);
        assert!(frame.capacity().is_err());
        frame.input = Some(frame.output);
        assert_eq!(frame.capacity().unwrap(), 832 * 1216 * 4);

        let mut ref_frame = Frame {
            id: Uuid::new_v4(),
            output: [512, 512],
            input: None,
            mask: false,
            ref_images: vec![[768, 1024], [512, 512]],
        };
        assert_eq!(
            ref_frame.capacity().unwrap(),
            (768 * 1024 + 512 * 512) * 3
        );
        ref_frame.input = Some([512, 512]);
        assert!(ref_frame.capacity().is_err());
    }

    #[tokio::test]
    async fn reuses_shm_slot_across_passes_and_grows_when_needed() {
        use tokio::net::windows::named_pipe::ClientOptions;
        let name = format!("{PREFIX}{}", Uuid::new_v4().simple());
        let mut client = Client {
            budget: None,
            pipe: ServerOptions::new()
                .first_pipe_instance(true)
                .create(&name)
                .unwrap(),
            shm: None,
            shm_small_passes: 0,
            clean_cancel: false,
        };
        let mut peer = ClientOptions::new().open(&name).unwrap();
        client.pipe.connect().await.unwrap();
        let parent = async {
            let p1 = client
                .generate(
                    None,
                    &json!({"width": 8, "height": 4}),
                    None,
                    &[],
                    None,
                    &CancellationToken::new(),
                )
                .await
                .unwrap();
            let id1 = client.shm.as_ref().unwrap().id();
            assert_eq!(p1.image.as_raw(), &[11; 96]);

            // Same size reuses the existing mapping and id.
            let p2 = client
                .generate(
                    None,
                    &json!({"width": 4, "height": 4}),
                    None,
                    &[],
                    None,
                    &CancellationToken::new(),
                )
                .await
                .unwrap();
            let id2 = client.shm.as_ref().unwrap().id();
            assert_eq!(id1, id2);
            assert_eq!(p2.image.as_raw(), &[22; 48]);

            // Larger frame allocates a new mapping with larger capacity.
            let p3 = client
                .generate(
                    None,
                    &json!({"width": 16, "height": 8}),
                    None,
                    &[],
                    None,
                    &CancellationToken::new(),
                )
                .await
                .unwrap();
            let id3 = client.shm.as_ref().unwrap().id();
            assert_ne!(id2, id3);
            assert_eq!(p3.image.as_raw(), &[33; 384]);
        };
        let child = async {
            let mut cached: Option<Mapping> = None;
            for (fill, len) in [(11u8, 96usize), (22u8, 48usize), (33u8, 384usize)] {
                let mut bytes = body(peer.read_u32_le().await.unwrap()).unwrap();
                peer.read_exact(&mut bytes).await.unwrap();
                let Command::Generate(request) = serde_json::from_slice(&bytes).unwrap() else {
                    panic!("expected Generate command");
                };
                let needed = request.frame.capacity().unwrap();
                let map = match cached.take() {
                    Some(m) if m.id() == request.frame.id && m.capacity() >= needed => m,
                    _ => Mapping::map(&request.frame, false).unwrap(),
                };
                let mut map = map;
                map.write(0, &vec![fill; len]).unwrap();
                cached = Some(map);
                let reply = encode(&Event::Complete {
                    recipe: "ok".into(),
                })
                .unwrap();
                peer.write_all(&reply).await.unwrap();
            }
        };
        tokio::time::timeout(Duration::from_secs(5), async {
            tokio::join!(parent, child)
        })
        .await
        .unwrap();

        // Empirical measurement: fresh remap vs reused SHM for a 24 MiB RGB frame (2048x4096).
        let frame_dims = [2048u32, 4096u32];
        let payload = vec![0x5Au8; 2048 * 4096 * 3];
        let t_fresh = std::time::Instant::now();
        for _ in 0..5 {
            let f = Frame {
                id: Uuid::new_v4(),
                output: frame_dims,
                input: Some(frame_dims),
                mask: false,
                ref_images: Vec::new(),
            };
            let mut parent_map = Mapping::map(&f, true).unwrap();
            parent_map.write(0, &payload).unwrap();
            let mut child_map = Mapping::map(&f, false).unwrap();
            let _ = child_map.read(0, payload.len()).unwrap()[0];
            child_map.write(0, &payload).unwrap();
            let _ = parent_map.read(0, payload.len()).unwrap()[0];
        }
        let fresh_ms = t_fresh.elapsed().as_secs_f64() * 1000.0 / 5.0;

        let f = Frame {
            id: Uuid::new_v4(),
            output: frame_dims,
            input: Some(frame_dims),
            mask: false,
            ref_images: Vec::new(),
        };
        let mut parent_map = Mapping::map(&f, true).unwrap();
        let mut child_map = Mapping::map(&f, false).unwrap();
        parent_map.write(0, &payload).unwrap();
        child_map.write(0, &payload).unwrap();
        let t_reuse = std::time::Instant::now();
        for _ in 0..5 {
            parent_map.reset_cancel();
            parent_map.write(0, &payload).unwrap();
            let _ = child_map.read(0, payload.len()).unwrap()[0];
            child_map.write(0, &payload).unwrap();
            let _ = parent_map.read(0, payload.len()).unwrap()[0];
        }
        let reuse_ms = t_reuse.elapsed().as_secs_f64() * 1000.0 / 5.0;
        eprintln!(
            "[EMPIRICAL] SHM 24MiB (2048x4096x3): fresh_remap={fresh_ms:.2}ms vs reused={reuse_ms:.2}ms ({:.2}x)",
            fresh_ms / reuse_ms.max(0.001)
        );
    }

    #[test]
    fn idle_reaper_unloads_only_after_ttl_when_not_busy() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let unloads = AtomicUsize::new(0);
        let ctx_lock = Mutex::new(());
        let state = (
            Mutex::new(IdleState {
                busy: true,
                stopped: false,
                deadline: Some(Instant::now() + Duration::from_millis(5)),
            }),
            Condvar::new(),
        );
        let ttl = Duration::from_millis(25);
        std::thread::scope(|scope| {
            let state_ref = &state;
            let ctx_ref = &ctx_lock;
            let unloads_ref = &unloads;
            scope.spawn(move || {
                run_idle_reaper(ttl, state_ref, ctx_ref, &|| {
                    unloads_ref.fetch_add(1, Ordering::SeqCst);
                    true
                });
            });
            // While busy, deadline must not trigger unload.
            std::thread::sleep(Duration::from_millis(40));
            assert_eq!(unloads.load(Ordering::SeqCst), 0);

            // Transition to idle with TTL; reaper should fire once.
            {
                let mut g = state.0.lock().unwrap();
                g.busy = false;
                g.deadline = Some(Instant::now() + ttl);
                state.1.notify_one();
            }
            let wait_start = Instant::now();
            while unloads.load(Ordering::SeqCst) == 0 && wait_start.elapsed() < Duration::from_secs(1) {
                std::thread::sleep(Duration::from_millis(5));
            }
            assert_eq!(unloads.load(Ordering::SeqCst), 1);

            let mut g = state.0.lock().unwrap();
            g.stopped = true;
            state.1.notify_one();
        });
    }

    #[tokio::test(flavor = "current_thread")]
    async fn completed_rgb_copy_yields_without_publishing_partial_bytes() {
        let bytes = vec![0x9a; SHM_INLINE_COPY + 3];
        let token = CancellationToken::new();
        let interrupt = async {
            tokio::task::yield_now().await;
            token.cancel();
        };
        let (_, copied) = tokio::join!(biased; interrupt, copy_output(&bytes, &token));
        assert_eq!(copied.unwrap_err().code, "ABORT_ERR");
        assert_eq!(
            copy_output(&bytes, &CancellationToken::new()).await.unwrap(),
            bytes
        );
    }

    #[tokio::test]
    async fn unload_command_releases_weights_and_keeps_worker_reusable() {
        use tokio::net::windows::named_pipe::ClientOptions;
        let name = format!("{PREFIX}{}", Uuid::new_v4().simple());
        let mut client = Client {
            budget: None,
            pipe: ServerOptions::new()
                .first_pipe_instance(true)
                .create(&name)
                .unwrap(),
            shm: None,
            shm_small_passes: 0,
            clean_cancel: false,
        };
        let mut peer = ClientOptions::new().open(&name).unwrap();
        client.pipe.connect().await.unwrap();
        let parent = async {
            let t0 = Instant::now();
            client.unload_weights().await.unwrap();
            let unload_us = t0.elapsed().as_micros();
            eprintln!("[EMPIRICAL] worker Command::Unload round-trip: {unload_us} us");
            let out = client
                .generate(
                    None,
                    &json!({"width": 4, "height": 4}),
                    None,
                    &[],
                    None,
                    &CancellationToken::new(),
                )
                .await
                .unwrap();
            assert_eq!(out.recipe, "after-unload");
            assert_eq!(out.image.as_raw(), &[77; 48]);
        };
        let child = async {
            let mut bytes = body(peer.read_u32_le().await.unwrap()).unwrap();
            peer.read_exact(&mut bytes).await.unwrap();
            assert!(matches!(
                serde_json::from_slice::<Command>(&bytes).unwrap(),
                Command::Unload
            ));
            peer.write_all(&encode(&Event::Unloaded).unwrap())
                .await
                .unwrap();

            let mut bytes = body(peer.read_u32_le().await.unwrap()).unwrap();
            peer.read_exact(&mut bytes).await.unwrap();
            let Command::Generate(request) = serde_json::from_slice(&bytes).unwrap() else {
                panic!("expected Generate after Unload");
            };
            let mut map = Mapping::map(&request.frame, false).unwrap();
            map.write(0, &[77; 48]).unwrap();
            peer.write_all(
                &encode(&Event::Complete {
                    recipe: "after-unload".into(),
                })
                .unwrap(),
            )
            .await
            .unwrap();
        };
        tokio::time::timeout(Duration::from_secs(5), async {
            tokio::join!(parent, child)
        })
        .await
        .unwrap();
    }
}
