//! Opt-in R12 renderer ownership. Only an explicit model selection starts a child.
use crate::mutex::RecoverMutex;
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::os::windows::{io::{AsHandle, AsRawHandle}, process::CommandExt};
use std::path::PathBuf;
use std::process::{Child, Command as ProcessCommand, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::oneshot;
use windows_sys::Win32::{Foundation::WAIT_OBJECT_0, System::Threading::{INFINITE, WaitForSingleObject}};
use crate::live2d_process_protocol::{ChildMessage, Command, Request, CHILD_ARGUMENT, MAX_MESSAGE_BYTES};
use crate::live2d_renderer::{OverlayRect, PointerHitSample};
use crate::process_job as job;

pub type EventSink = Arc<dyn Fn(&str, Value) + Send + Sync>;
type Reply = Result<Value, String>;
static CURRENT: OnceLock<Mutex<Option<Arc<RendererProcess>>>> = OnceLock::new();
static START: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
static GENERATION: AtomicU64 = AtomicU64::new(0);
// Ownership changes and event delivery share this gate. An atomic check alone
// allows an old callback to resume after a new renderer has already started.
static EVENT_GENERATION: Mutex<u64> = Mutex::new(0);
static SHUTTING_DOWN: AtomicBool = AtomicBool::new(false);
static USER_ENABLED: AtomicBool = AtomicBool::new(false);
static CAPTURE_EXCLUDED: AtomicBool = AtomicBool::new(false);
const CHILD_ENV: &str = "AICS_LIVE2D_CHILD";
const MAX_PENDING: usize = 32;

pub fn enabled() -> bool {
    USER_ENABLED.load(Ordering::Acquire) || (std::env::var("AICS_LIVE2D_RENDERER_PROCESS").as_deref() == Ok("1")
        && crate::ui_entry::isolated_profile().is_some()
        && std::env::var_os("AICS_DESKTOP_CONFIG_ROOT")
            .map(PathBuf::from).is_some_and(|path| path.is_absolute()))
}

pub fn initialize(configured: bool) { USER_ENABLED.store(configured, Ordering::Release); }
pub fn child_allowed() -> bool { std::env::var(CHILD_ENV).as_deref() == Ok("1") || enabled() }

#[tauri::command]
pub(crate) fn desktop_live2d_isolation(window: tauri::WebviewWindow) -> Result<bool, String> {
    crate::bootstrap::require_atelier(&window)?;
    let enabled = window.state::<crate::state::AppState>().preferences.recover_lock().isolated_live2d_renderer;
    Ok(enabled)
}

#[tauri::command]
pub(crate) fn desktop_set_live2d_isolation(window: tauri::WebviewWindow, enabled: bool) -> Result<(), String> {
    crate::bootstrap::require_atelier(&window)?;
    let state = window.state::<crate::state::AppState>();
    let mut preferences = state.preferences.recover_lock();
    let mut next = preferences.clone();
    next.isolated_live2d_renderer = enabled;
    if !crate::window_state::save_companion_preferences(&state.paths.preferences_file, &next) {
        return Err("无法保存独立渲染设置".into());
    }
    *preferences = next;
    Ok(())
}
pub struct RendererProcess {
    generation: u64,
    pid: u32,
    child: Mutex<Child>,
    _job: job::ProcessJob,
    writer: Mutex<Option<mpsc::SyncSender<Vec<u8>>>>,
    pending: Mutex<HashMap<u64, oneshot::Sender<Reply>>>,
    pointer_hit: Mutex<Option<(PointerHitSample, Instant)>>,
    next_id: AtomicU64,
    stopped: AtomicBool,
    shutdown_requested: AtomicBool,
    emit: EventSink,
}

impl RendererProcess {
    fn emit_current(&self, name: &str, payload: Value) {
        let generation = EVENT_GENERATION.recover_lock();
        if *generation == self.generation
            && (name == "aics:live2d:stopped" || !self.stopped.load(Ordering::SeqCst))
        {
            (self.emit)(name, payload);
        }
    }

    /// Never block monitor/pipe handling or stop a renderer for an advisory
    /// hint. A dropped renewal retries on the next pulse; a dropped idle edge
    /// expires in the child. No model or renderer is created here.
    pub(crate) fn hint_inference_pressure(&self, busy: bool) {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let Ok(mut bytes) = serde_json::to_vec(&Request { id, command: Command::SetInferencePressure { busy } }) else { return; };
        bytes.push(b'\n');
        let Ok(_admission) = self.pending.try_lock() else { return; };
        if self.stopped.load(Ordering::Acquire) || self.shutdown_requested.load(Ordering::Acquire) { return; }
        if let Ok(writer) = self.writer.try_lock() {
            if let Some(writer) = writer.as_ref() { let _ = writer.try_send(bytes); }
        }
    }

    pub(crate) fn hint_capture_excluded(&self, excluded: bool) {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let Ok(mut bytes) = serde_json::to_vec(&Request { id, command: Command::SetCaptureExcluded { excluded } }) else { return; };
        bytes.push(b'\n');
        let Ok(_admission) = self.pending.try_lock() else { return; };
        if self.stopped.load(Ordering::Acquire) || self.shutdown_requested.load(Ordering::Acquire) { return; }
        if let Ok(writer) = self.writer.try_lock() {
            if let Some(writer) = writer.as_ref() { let _ = writer.try_send(bytes); }
        }
    }

    pub fn diagnostics(&self) -> Value {
        json!({"alive": !self.stopped.load(Ordering::SeqCst), "childPid": self.pid,
            "generation": self.generation, "pending": self.pending.recover_lock().len()})
    }

    pub(crate) fn pointer_hit(&self, frame: OverlayRect, x: i32, y: i32) -> bool {
        !self.stopped.load(Ordering::Acquire)
            && self.pointer_hit.lock().is_ok_and(|slot| slot.as_ref().is_some_and(|(sample, received)| {
                received.elapsed() <= Duration::from_millis(500) && sample.hit(frame, x, y)
            }))
    }

    pub fn stop(&self, reason: &str) {
        if self.stopped.swap(true, Ordering::SeqCst) { return; }
        self.writer.recover_lock().take();
        let _ = self.child.recover_lock().kill();
        for (_, reply) in self.pending.recover_lock().drain() {
            let _ = reply.send(Err(format!("renderer stopped: {reason}")));
        }
        self.emit_current("aics:live2d:stopped", json!({"reason": reason}));
    }

    pub async fn call(self: &Arc<Self>, command: Command, timeout: Duration) -> Reply {
        let is_shutdown = matches!(&command, Command::Shutdown);
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let mut bytes = serde_json::to_vec(&Request { id, command }).map_err(|e| e.to_string())?;
        if bytes.len() >= MAX_MESSAGE_BYTES { return Err("renderer request exceeds limit".into()); }
        bytes.push(b'\n');
        let (tx, rx) = oneshot::channel();
        {
            let mut pending = self.pending.recover_lock();
            if self.stopped.load(Ordering::SeqCst) { return Err("renderer not attached".into()); }
            if self.shutdown_requested.load(Ordering::SeqCst) { return Err("renderer is shutting down".into()); }
            if pending.len() >= MAX_PENDING { return Err("renderer request queue is full".into()); }
            if is_shutdown { self.shutdown_requested.store(true, Ordering::SeqCst); }
            pending.insert(id, tx);
            // Keep enqueue order with admission: nothing may reach the pipe after
            // Shutdown and race its final reply by writing to the closed child.
            if !self.writer.recover_lock().as_ref().is_some_and(|writer| writer.try_send(bytes).is_ok()) {
                pending.remove(&id);
                if is_shutdown { self.shutdown_requested.store(false, Ordering::SeqCst); }
                return Err("renderer request queue unavailable".into());
            }
        }
        // Cancellation of the caller also releases its pending slot.
        let _pending = Pending { process: self.clone(), id };
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(reply)) => reply,
            Ok(Err(_)) => Err("renderer reply channel closed".into()),
            Err(_) => {
                // A timed-out mutation has an unknown outcome. Discard this generation;
                // never replay commands or implicitly reload its last model.
                self.stop("renderer request timed out");
                Err("renderer request timed out".into())
            }
        }
    }
}

struct Pending { process: Arc<RendererProcess>, id: u64 }
impl Drop for Pending {
    fn drop(&mut self) { self.process.pending.recover_lock().remove(&self.id); }
}
struct Starting { process: Arc<RendererProcess>, accepted: bool }
impl Drop for Starting {
    fn drop(&mut self) { if !self.accepted { self.process.stop("renderer startup cancelled"); } }
}

/// Bounded line reads prevent child corruption from growing the parent's heap.
pub fn read_line(reader: &mut impl BufRead) -> Result<Option<Vec<u8>>, String> {
    let mut bytes = Vec::new();
    loop {
        let available = reader.fill_buf().map_err(|e| e.to_string())?;
        if available.is_empty() {
            return if bytes.is_empty() { Ok(None) } else { Err("truncated renderer message".into()) };
        }
        let newline = available.iter().position(|b| *b == b'\n');
        let consumed = newline.map_or(available.len(), |position| position + 1);
        if bytes.len() + consumed > MAX_MESSAGE_BYTES + 1 { return Err("renderer message exceeds limit".into()); }
        bytes.extend_from_slice(&available[..consumed]);
        reader.consume(consumed);
        if newline.is_some() { return Ok(Some(bytes)); }
    }
}

fn spawn(emit: EventSink) -> Result<Starting, String> {
    let executable = std::env::current_exe().map_err(|e| e.to_string())?;
    let mut child = ProcessCommand::new(executable).arg(CHILD_ARGUMENT).env(CHILD_ENV, "1")
        .creation_flags(0x08000000) // CREATE_NO_WINDOW; stderr remains diagnostic-only.
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::inherit())
        .spawn().map_err(|e| format!("start renderer: {e}"))?;
    // Child may only read stdin until Initialize. EOF exits if the host dies in
    // the short spawn/assign interval; after assignment the kernel owns cleanup.
    let job = match job::ProcessJob::attach(&child) {
        Ok(job) => job,
        Err(error) => { let _ = child.kill(); let _ = child.wait(); return Err(format!("attach renderer job: {error}")); }
    };
    // A second owned process handle can wait without locking Child against kill().
    let exit_handle = match child.as_handle().try_clone_to_owned() {
        Ok(handle) => handle,
        Err(error) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("duplicate renderer process handle: {error}"));
        }
    };
    let mut stdin = child.stdin.take().ok_or("renderer stdin unavailable")?;
    let stdout = child.stdout.take().ok_or("renderer stdout unavailable")?;
    let (writer, queued) = mpsc::sync_channel::<Vec<u8>>(MAX_PENDING);
    let generation = GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    *EVENT_GENERATION.recover_lock() = generation;
    let process = Arc::new(RendererProcess {
        generation,
        pid: child.id(), child: Mutex::new(child), _job: job, writer: Mutex::new(Some(writer)),
        pending: Mutex::new(HashMap::new()), next_id: AtomicU64::new(1),
        pointer_hit: Mutex::new(None),
        stopped: AtomicBool::new(false), shutdown_requested: AtomicBool::new(false), emit,
    });
    let writing = Arc::downgrade(&process);
    std::thread::spawn(move || {
        while let Ok(bytes) = queued.recv() {
            if stdin.write_all(&bytes).and_then(|_| stdin.flush()).is_err() {
                if let Some(process) = writing.upgrade() { process.stop("renderer stdin disconnected"); }
                break;
            }
        }
    });
    let reading = process.clone();
    std::thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        while !reading.stopped.load(Ordering::SeqCst) {
            let message = match read_line(&mut reader) {
                Ok(Some(line)) => serde_json::from_slice::<ChildMessage>(&line),
                Ok(None) => { reading.stop("renderer process exited"); break; }
                Err(error) => { reading.stop(&error); break; }
            };
            if reading.stopped.load(Ordering::SeqCst) { break; }
            match message {
                Ok(ChildMessage::Reply { id, result }) => {
                    if let Some(reply) = reading.pending.recover_lock().remove(&id) { let _ = reply.send(result); }
                }
                Ok(ChildMessage::PointerHit { sample }) => {
                    let active = EVENT_GENERATION.lock();
                    if active.is_ok_and(|generation| *generation == reading.generation) {
                        if let Ok(mut slot) = reading.pointer_hit.lock() {
                            *slot = sample.map(|sample| (sample, Instant::now()));
                        }
                    }
                }
                Ok(ChildMessage::Event { name, payload }) => {
                    if name == "aics:live2d:stopped" {
                        if reading.shutdown_requested.load(Ordering::SeqCst) { continue; }
                        reading.stop(payload["reason"].as_str().unwrap_or("renderer stopped")); break;
                    }
                    if name == "aics:live2d:motion-failed" {
                        reading.emit_current(&name, payload);
                    }
                }
                Err(error) => { reading.stop(&format!("invalid renderer protocol: {error}")); break; }
            }
        }
    });
    let waiting = process.clone();
    std::thread::spawn(move || {
        let signaled = unsafe { WaitForSingleObject(exit_handle.as_raw_handle() as _, INFINITE) } == WAIT_OBJECT_0;
        if !signaled {
            waiting.stop("renderer process wait failed");
            return;
        }
        let _ = waiting.child.recover_lock().wait();
        // A clean shutdown writes its reply immediately before exiting. Let
        // the stdout reader drain that reply before it settles pending calls.
        if !waiting.shutdown_requested.load(Ordering::SeqCst) {
            waiting.stop("renderer process exited");
        }
    });
    Ok(Starting { process, accepted: false })
}

pub(crate) fn set_capture_excluded(excluded: bool) {
    CAPTURE_EXCLUDED.store(excluded, Ordering::Release);
    if let Some(process) = current() {
        process.hint_capture_excluded(excluded);
    }
}

pub(crate) fn release_hidden() {
    let Some(process) = current() else { return; };
    let id = process.next_id.fetch_add(1, Ordering::Relaxed);
    let Ok(mut bytes) = serde_json::to_vec(&Request { id, command: Command::Destroy }) else { return; };
    bytes.push(b'\n');
    // Submit before returning to the window dispatcher, so a rapid reopen
    // cannot queue a new model ahead of this unload. No reply slot is needed.
    let queued = {
        let _pending = process.pending.recover_lock();
        if process.stopped.load(Ordering::Acquire) || process.shutdown_requested.load(Ordering::Acquire) { return; }
        process.writer.recover_lock().as_ref().is_some_and(|writer| writer.try_send(bytes).is_ok())
    };
    if !queued { process.stop("unable to release the hidden renderer"); }
}

pub fn current() -> Option<Arc<RendererProcess>> {
    CURRENT.get_or_init(|| Mutex::new(None)).recover_lock().clone()
        .filter(|process| !process.stopped.load(Ordering::SeqCst))
}

static IN_FLIGHT: std::sync::OnceLock<Mutex<Option<Arc<RendererProcess>>>> = std::sync::OnceLock::new();

pub async fn get_or_start(assets_root: PathBuf, local_root: Option<PathBuf>, emit: EventSink)
    -> Result<Arc<RendererProcess>, String>
{
    if !enabled() { return Err("独立 Live2D 渲染尚未启用".into()); }
    let _start = START.lock().await;
    if SHUTTING_DOWN.load(Ordering::SeqCst) { return Err("desktop is shutting down".into()); }
    if let Some(process) = current() { return Ok(process); }
    let mut starting = tauri::async_runtime::spawn_blocking(move || spawn(emit))
        .await.map_err(|e| e.to_string())??;
    struct ClearInFlight;
    impl Drop for ClearInFlight {
        fn drop(&mut self) {
            *IN_FLIGHT.get_or_init(|| Mutex::new(None)).recover_lock() = None;
        }
    }
    *IN_FLIGHT.get_or_init(|| Mutex::new(None)).recover_lock() = Some(starting.process.clone());
    let _clear = ClearInFlight;
    if SHUTTING_DOWN.load(Ordering::SeqCst) {
        starting.process.stop("desktop exiting");
        return Err("desktop is shutting down".into());
    }
    starting.process.call(Command::Initialize {
        assets_root: assets_root.to_string_lossy().into_owned(),
        local_root: local_root.map(|path| path.to_string_lossy().into_owned()),
    }, Duration::from_secs(35)).await?;
    if CAPTURE_EXCLUDED.load(Ordering::Acquire) {
        starting.process.hint_capture_excluded(true);
    }
    if SHUTTING_DOWN.load(Ordering::SeqCst) {
        starting.process.stop("desktop exiting");
        return Err("desktop is shutting down".into());
    }
    *CURRENT.get_or_init(|| Mutex::new(None)).recover_lock() = Some(starting.process.clone());
    starting.accepted = true;
    Ok(starting.process.clone())
}

pub fn inactive_state() -> Value {
    json!({"active": false, "rect": {"x": 0, "y": 0, "width": 0, "height": 0},
        "visible": false, "frameCount": 0, "targetFps": 0, "character": null, "inferenceBusy": false,
        "ready": false, "windowReady": false, "rendererAttached": false, "starting": false,
        "modelBounds": null, "mouthLevel": 0.0, "mouthMappedValue": 0.0,
        "surfaceFailures": 0, "surfaceRecoveries": 0, "renderErrors": 0})
}

pub async fn call(app: &AppHandle, command: Command) -> Reply {
    let process = if matches!(&command, Command::SetCharacter { .. }) {
        let paths = app.state::<crate::state::AppState>().paths.clone();
        let app = app.clone();
        get_or_start(paths.assets_root.clone(), Some(paths.runtime_root.join("live2d-imports")),
            Arc::new(move |name, payload| { let _ = app.emit(name, payload); })).await?
    } else if let Some(process) = current() { process }
    else { return match command {
        Command::GetState => Ok(inactive_state()), Command::Destroy => Ok(Value::Null),
        _ => Err("renderer not attached".into()),
    }; };
    let timeout = if matches!(&command, Command::SetCharacter { .. }) { 45 } else { 5 };
    process.call(command, Duration::from_secs(timeout)).await
}

pub fn shutdown() {
    SHUTTING_DOWN.store(true, Ordering::SeqCst);
    if let Some(process) = IN_FLIGHT.get_or_init(|| Mutex::new(None)).recover_lock().take() {
        process.stop("desktop exiting");
    }
    if let Some(process) = CURRENT.get_or_init(|| Mutex::new(None)).recover_lock().take() {
        process.stop("desktop exiting");
    }
}
