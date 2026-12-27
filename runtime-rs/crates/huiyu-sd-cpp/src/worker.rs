//! Windows Anima transport for the pinned sd.cpp C API. A single owner sends
//! one pass at a time. The existing process tree, leases and memory policy
//! stay in the gateway, while CUDA and the model context live in its child.
mod ffi;
mod mapping;

use crate::{protocol_error, wire::*};
pub use crate::wire::{Budget, Launch};
use huiyu_core::error::{ApiError, Result};
use image::{GrayImage, RgbImage};
use mapping::Mapping;
use serde_json::Value;
#[cfg(test)]
use serde_json::json;
use std::{
    fs::OpenOptions,
    io::{self, Write},
    os::windows::{fs::OpenOptionsExt, io::AsRawHandle},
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

const SHM_SMALL_CAPACITY: usize = 64 * 1024 * 1024;
const SHM_SHRINK_STREAK: u8 = 3;
const PREFIX: &str = r"\\.\pipe\huiyu-anima-";

fn closed() -> ApiError {
    ApiError::new(499, "ABORT_ERR", "独立推理已取消")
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

async fn event(pipe: &mut NamedPipeServer) -> io::Result<Event> {
    let mut bytes = body(pipe.read_u32_le().await?)?;
    pipe.read_exact(&mut bytes).await?;
    Ok(serde_json::from_slice(&bytes)?)
}

/// Events handed back to the owning job. They are not wire tokens.
pub enum Update {
    Progress { step: u64, total: u64, width: u32, height: u32, bytes: Vec<u8> },
    Decoding,
    Timing { sampling_ms: u64, first_step_ms: Option<u64>, vae_decode_ms: u64, preview_frames_sent: u64 },
}

fn ignore(_: Update) -> std::future::Ready<()> { std::future::ready(()) }

pub struct Client {
    pub budget: Option<Budget>,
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

pub struct Output {
    pub image: RgbImage,
    pub recipe: String,
}

/// Zero-copy read-only view of the worker's completed RGB pixels inside the
/// shared-memory mapping. While any `ShmOutput` is alive, `Arc::get_mut` keeps
/// the parent from reusing that mapping for another pass.
pub struct ShmOutput {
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

    /// Private control message, never part of the user-provided generation payload.
    pub async fn register_loras(&mut self, paths: Vec<std::path::PathBuf>) -> io::Result<()> {
        let cmd = encode(&Command::RegisterLorasV1(paths))?;
        tokio::time::timeout(Duration::from_secs(5), async {
            self.pipe.write_all(&cmd).await?;
            match event(&mut self.pipe).await? {
                Event::LorasRegisteredV1 => Ok(()),
                _ => Err(invalid()),
            }
        }).await.map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "LoRA registration timed out"))?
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

    pub async fn generate_shm<F: std::future::Future<Output = ()>>(
        &mut self,
        observe: impl Fn(Update) -> F,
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
                        if !bytes.is_empty() {
                            preview_frames_sent += 1;
                        }
                        observe(Update::Progress { step, total, width, height, bytes }).await;
                    }
                    Event::VideoMemory(budget) => self.budget = Some(budget),
                    Event::Decoding => {
                        decoding_started.get_or_insert_with(Instant::now);
                        observe(Update::Decoding).await;
                    }
                    Event::Complete { recipe } => {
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
                        observe(Update::Timing { sampling_ms, first_step_ms, vae_decode_ms, preview_frames_sent }).await;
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
            .generate_shm(ignore, payload, None, &[], None, cancel)
            .await?;
        Ok(())
    }

    pub async fn generate<F: std::future::Future<Output = ()>>(
        &mut self,
        observe: impl Fn(Update) -> F,
        payload: &Value,
        input: Option<&RgbImage>,
        ref_images: &[RgbImage],
        mask: Option<&GrayImage>,
        cancel: &CancellationToken,
    ) -> Result<Output> {
        let shm = self
            .generate_shm(observe, payload, input, ref_images, mask, cancel)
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
                Command::RegisterLorasV1(paths) => {
                    let _guard = ctx_lock.lock().unwrap_or_else(|e| e.into_inner());
                    model.register_loras(paths)?;
                    pipe.write_all(&encode(&Event::LorasRegisteredV1)?)?;
                }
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
            let first = client.generate(ignore, &payload, None, &[], None, &token).await;
            assert_eq!(first.err().unwrap().code, "ABORT_ERR");
            assert!(client.clean_cancel);
            let next = client
                .generate(ignore, &payload, None, &[], None, &CancellationToken::new())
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
                .generate(ignore, &cancelled, None, &images, None, &token)
                .await
                .err()
                .unwrap();
            assert_eq!(error.code, "ABORT_ERR");
            assert!(client.clean_cancel);
            let image = client
                .generate(ignore, &next, None, &[], None, &CancellationToken::new())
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
                    ignore,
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
                    ignore,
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
                    ignore,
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
                    ignore,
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

    #[tokio::test]
    #[ignore = "Manual 1:1 head-to-head Rust huiyu-runtime --anima-worker vs Blood huiyu-sd-cpp-ffi on RTX 4070 Ti SUPER"]
    async fn rust_sd_cpp_worker_vs_blood_bench() {
        use image::codecs::png::{CompressionType, FilterType, PngEncoder};
        use image::ImageEncoder;
        use std::collections::BTreeMap;
        use std::path::PathBuf;

        let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../..");
        let rust_exe = repo_root.join("runtime-rs/target/release/huiyu-runtime.exe");
        assert!(rust_exe.exists(), "Missing huiyu-runtime.exe: {:?}", rust_exe);

        let runtime_dir = PathBuf::from(r"E:\code\2\lora\AI\inference\models\_runners\sd-cpp");
        let diffusion = PathBuf::from(r"E:\code\2\lora\AI\inference\models\anima-miaomiao-8step-v1.0-sdcpp\miaomiaoHarem_anima8Step10.safetensors");
        let llm = PathBuf::from(r"E:\code\2\lora\AI\inference\models\_shared\qwen_3_06b_base.safetensors");
        let vae = PathBuf::from(r"E:\code\2\lora\AI\inference\models\_shared\qwen_image_vae.safetensors");

        let anima_sigmas = |steps: u64| -> Vec<f32> {
            let shift = |t: f32| 3.0 * t / (1.0 + 2.0 * t);
            let min = shift(1.0 / 1000.0);
            let intervals = steps - 1;
            let step = (min - 1.0) / intervals as f32;
            (0..steps)
                .map(|i| {
                    let t = if i <= intervals / 2 {
                        1.0 + step * i as f32
                    } else {
                        min - step * (intervals - i) as f32
                    };
                    shift(t)
                })
                .chain(std::iter::once(0.0))
                .collect()
        };

        let id = Uuid::new_v4().simple().to_string();
        let pipe = ServerOptions::new()
            .first_pipe_instance(true)
            .reject_remote_clients(true)
            .max_instances(1)
            .create(format!("{PREFIX}{id}"))
            .unwrap();
        let mut client = Client {
            pipe,
            shm: None,
            shm_small_passes: 0,
            budget: None,
            clean_cancel: false,
        };
        let t_launch = Instant::now();
        let mut child = tokio::process::Command::new(&rust_exe)
            .arg("--anima-worker")
            .arg(&id)
            .env_remove("GGML_BACKEND_PATH")
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let pid = child.id().unwrap();
        let launch = Launch {
            dir: runtime_dir,
            backend: "cuda0".into(),
            context: json!({
                "backend": "cuda0",
                "rng_type": "cpu",
                "flash_attn_mode": "on",
                "enable_mmap": true,
                "eager_load": true,
                "conditioning_cache_size": 4,
                "diffusion_model_path": diffusion,
                "llm_path": llm,
                "vae_path": vae,
            }),
            loras: BTreeMap::new(),
            weight_residency_ttl_secs: None,
            normal_idle_secs: None,
        };
        client.connect(pid, launch).await.unwrap();
        let load_ms = t_launch.elapsed().as_millis();
        println!("=== Rust huiyu-runtime --anima-worker 1:1 Benchmark ===");
        println!("Rust Worker Ready: load_ms={load_ms} ms");

        let encode_png_fast_sub = |w: u32, h: u32, rgb: &[u8]| -> (Vec<u8>, u128) {
            let t = Instant::now();
            let mut out = Vec::with_capacity(rgb.len() / 2);
            let enc = PngEncoder::new_with_quality(&mut out, CompressionType::Fast, FilterType::Sub);
            enc.write_image(rgb, w, h, image::ExtendedColorType::Rgb8).unwrap();
            (out, t.elapsed().as_millis())
        };

        // Pass 1 (first render, exact same params as Blood Pass 1)
        let payload1 = json!({
            "width": 832, "height": 1216, "batch_count": 1, "seed": 20261228i64,
            "prompt": "masterpiece, best quality, newest, 1girl, solo, silver hair, blue eyes, white sundress, cherry blossoms, sunlit rooftop, anime coloring, detailed lighting",
            "negative_prompt": "lowres, bad anatomy, bad hands, worst quality, blurry, watermark",
            "sample_params": {
                "sample_steps": 8, "sample_method": "euler", "scheduler": "discrete",
                "custom_sigmas": anima_sigmas(8), "flow_shift": 3.0,
                "guidance": { "txt_cfg": 1.0 }
            },
            "vae_tiling_params": { "enabled": false }
        });
        let t1 = Instant::now();
        let timing1 = Arc::new(Mutex::new((0u64, 0u64)));
        let t1_c = Arc::clone(&timing1);
        let out1 = client
            .generate_shm(
                move |u| {
                    if let Update::Timing { sampling_ms, vae_decode_ms, .. } = u {
                        *t1_c.lock().unwrap() = (sampling_ms, vae_decode_ms);
                    }
                    std::future::ready(())
                },
                &payload1,
                None,
                &[],
                None,
                &CancellationToken::new(),
            )
            .await
            .unwrap();
        let wall1 = t1.elapsed().as_millis();
        let px1 = out1.pixels().unwrap().to_vec();
        drop(out1);
        let (png1, png1_ms) = encode_png_fast_sub(832, 1216, &px1);
        let (samp1, vae1) = *timing1.lock().unwrap();
        println!("Rust PASS 1 (first): 832x1216 | wall={wall1} ms (sampling={samp1} ms, vae={vae1} ms, rust_png_fast_sub={png1_ms} ms, png={} B)", png1.len());

        // Compare pixel-by-pixel with Blood Pass 1 PNG if present
        let blood_p1 = PathBuf::from(r"C:\Users\Administrator\.gemini\antigravity\brain\b3c97891-3fc9-45e5-a3ef-ad197f25da41\scratch\blood_anima_pass1.png");
        if blood_p1.exists() {
            let bimg = image::open(&blood_p1).unwrap().to_rgb8();
            let braw = bimg.as_raw();
            assert_eq!(braw.len(), px1.len());
            let mut max_diff = 0u8;
            let mut sum_abs = 0u64;
            for (&a, &b) in braw.iter().zip(&px1) {
                let d = a.abs_diff(b);
                if d > max_diff { max_diff = d; }
                sum_abs += u64::from(d);
            }
            let mae = sum_abs as f64 / px1.len() as f64;
            println!("Pixel Parity PASS 1 (Blood vs Rust): max_diff={max_diff}, MAE={mae:.4}");
        }

        // Pass 2 (warm resident render, exact same params as Blood Pass 2)
        let payload2 = json!({
            "width": 832, "height": 1216, "batch_count": 1, "seed": 20261229i64,
            "prompt": "masterpiece, best quality, newest, 1girl, solo, long dark hair, school uniform, twilight classroom, golden hour window light, cinematic anime illustration",
            "negative_prompt": "lowres, bad anatomy, bad hands, worst quality, blurry, watermark",
            "sample_params": {
                "sample_steps": 8, "sample_method": "euler", "scheduler": "discrete",
                "custom_sigmas": anima_sigmas(8), "flow_shift": 3.0,
                "guidance": { "txt_cfg": 1.0 }
            },
            "vae_tiling_params": { "enabled": false }
        });
        let t2 = Instant::now();
        let timing2 = Arc::new(Mutex::new((0u64, 0u64)));
        let t2_c = Arc::clone(&timing2);
        let out2 = client
            .generate_shm(
                move |u| {
                    if let Update::Timing { sampling_ms, vae_decode_ms, .. } = u {
                        *t2_c.lock().unwrap() = (sampling_ms, vae_decode_ms);
                    }
                    std::future::ready(())
                },
                &payload2,
                None,
                &[],
                None,
                &CancellationToken::new(),
            )
            .await
            .unwrap();
        let wall2 = t2.elapsed().as_millis();
        let px2 = out2.pixels().unwrap().to_vec();
        drop(out2);
        let (png2, png2_ms) = encode_png_fast_sub(832, 1216, &px2);
        let (samp2, vae2) = *timing2.lock().unwrap();
        println!("Rust PASS 2 (warm): 832x1216 | wall={wall2} ms (sampling={samp2} ms, vae={vae2} ms, rust_png_fast_sub={png2_ms} ms, png={} B)", png2.len());

        let blood_p2 = PathBuf::from(r"C:\Users\Administrator\.gemini\antigravity\brain\b3c97891-3fc9-45e5-a3ef-ad197f25da41\scratch\blood_anima_pass2_warm.png");
        if blood_p2.exists() {
            let bimg = image::open(&blood_p2).unwrap().to_rgb8();
            let braw = bimg.as_raw();
            let mut max_diff = 0u8;
            let mut sum_abs = 0u64;
            for (&a, &b) in braw.iter().zip(&px2) {
                let d = a.abs_diff(b);
                if d > max_diff { max_diff = d; }
                sum_abs += u64::from(d);
            }
            let mae = sum_abs as f64 / px2.len() as f64;
            println!("Pixel Parity PASS 2 (Blood vs Rust): max_diff={max_diff}, MAE={mae:.4}");
        }

        // Pass 3 (real CUDA mid-render cancel @ step 2/12)
        let payload3 = json!({
            "width": 832, "height": 1216, "batch_count": 1, "seed": 20261230i64,
            "prompt": "masterpiece, best quality, 1girl, starry night sky, glowing lanterns, anime",
            "negative_prompt": "lowres, worst quality",
            "sample_params": {
                "sample_steps": 12, "sample_method": "euler", "scheduler": "discrete",
                "custom_sigmas": anima_sigmas(12), "flow_shift": 3.0,
                "guidance": { "txt_cfg": 1.0 }
            },
            "vae_tiling_params": { "enabled": false }
        });
        let cancel_tok = CancellationToken::new();
        let cancel_at = Arc::new(Mutex::new(None::<Instant>));
        let tok_c = cancel_tok.clone();
        let at_c = Arc::clone(&cancel_at);
        let t3 = Instant::now();
        let r3 = client
            .generate_shm(
                move |u| {
                    if let Update::Progress { step, .. } = u && step >= 2 && !tok_c.is_cancelled() {
                        *at_c.lock().unwrap() = Some(Instant::now());
                        tok_c.cancel();
                    }
                    std::future::ready(())
                },
                &payload3,
                None,
                &[],
                None,
                &cancel_tok,
            )
            .await;
        assert!(r3.is_err());
        let cancel_ms = cancel_at.lock().unwrap().map(|t| t.elapsed().as_millis()).unwrap_or(0);
        let wall3 = t3.elapsed().as_millis();
        println!("Rust PASS 3 (cancel @ step 2/12): clean_cancel={} | cancel_ack={cancel_ms} ms | total_wall={wall3} ms", client.clean_cancel);

        // Pass 4 (post-cancel recovery 512x512)
        let payload4 = json!({
            "width": 512, "height": 512, "batch_count": 1, "seed": 20261231i64,
            "prompt": "masterpiece, best quality, 1girl, smiling portrait, pastel sky, anime",
            "negative_prompt": "lowres, worst quality",
            "sample_params": {
                "sample_steps": 8, "sample_method": "euler", "scheduler": "discrete",
                "custom_sigmas": anima_sigmas(8), "flow_shift": 3.0,
                "guidance": { "txt_cfg": 1.0 }
            },
            "vae_tiling_params": { "enabled": false }
        });
        let t4 = Instant::now();
        let out4 = client
            .generate_shm(ignore, &payload4, None, &[], None, &CancellationToken::new())
            .await
            .unwrap();
        let wall4 = t4.elapsed().as_millis();
        assert_eq!(out4.dimensions(), (512, 512));
        drop(out4);
        println!("Rust PASS 4 (post-cancel recovery): 512x512 | wall={wall4} ms");

        drop(client);
        let _ = child.kill().await;
    }
}
