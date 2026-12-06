//! Capture geometry on the event thread; one debounced worker owns disk writes.
use crate::mutex::{recover_lock_result, RecoverMutex};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, Condvar, Mutex},
    thread::JoinHandle,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager};
use crate::window_state::{save_window_bounds, save_window_presentation, WindowBounds, COMPANION_MAX_SIZE};

struct Snapshot {
    bounds: Option<(WindowBounds, WindowBounds)>,
    maximized: Option<bool>,
}
impl Snapshot {
    fn save(self, file: &std::path::Path) {
        if let Some((logical, physical)) = self.bounds {
            save_window_bounds(file, &logical, Some(&physical));
        }
        if let Some(maximized) = self.maximized {
            save_window_presentation(file, None, Some(maximized));
        }
    }
}
#[derive(Default)]
struct Pending {
    windows: HashMap<PathBuf, Snapshot>,
    deadline: Option<Instant>,
    writing: bool,
    closing: bool,
}
pub struct WindowStateWriter {
    shared: Arc<(Mutex<Pending>, Condvar)>,
    worker: Mutex<Option<JoinHandle<()>>>,
}
impl WindowStateWriter {
    pub fn new() -> Self {
        let shared = Arc::new((Mutex::new(Pending::default()), Condvar::new()));
        let queue = shared.clone();
        let worker = std::thread::spawn(move || {
            let (lock, changed) = &*queue;
            let mut pending = lock.recover_lock();
            loop {
                if pending.windows.is_empty() {
                    if pending.closing { return; }
                    pending = recover_lock_result(changed.wait(pending));
                    continue;
                }
                let delay = pending.deadline.unwrap().saturating_duration_since(Instant::now());
                if !pending.closing && !delay.is_zero() {
                    pending = recover_lock_result(changed.wait_timeout(pending, delay)).0;
                    continue;
                }
                let windows = std::mem::take(&mut pending.windows);
                pending.deadline = None;
                pending.writing = true;
                drop(pending);
                for (file, snapshot) in windows { snapshot.save(&file); }
                pending = lock.recover_lock();
                pending.writing = false;
                changed.notify_all();
            }
        });
        Self { shared, worker: Mutex::new(Some(worker)) }
    }
    fn schedule(&self, file: PathBuf, mut snapshot: Snapshot) {
        let (lock, changed) = &*self.shared;
        let mut pending = lock.recover_lock();
        if pending.closing { return; }
        // Maximizing before the debounce expires must retain the last normal bounds.
        if snapshot.bounds.is_none() {
            snapshot.bounds = pending.windows.get_mut(&file).and_then(|previous| previous.bounds.take());
        }
        pending.windows.insert(file, snapshot);
        pending.deadline = Some(Instant::now() + Duration::from_millis(250));
        changed.notify_all();
    }
    pub fn flush(&self) {
        let (lock, changed) = &*self.shared;
        let mut pending = lock.recover_lock();
        pending.deadline = Some(Instant::now());
        changed.notify_all();
        while pending.writing || !pending.windows.is_empty() {
            pending = recover_lock_result(changed.wait(pending));
        }
    }
    pub fn shutdown(&self) {
        let (lock, changed) = &*self.shared;
        lock.recover_lock().closing = true;
        changed.notify_all();
        if let Some(worker) = self.worker.recover_lock().take() { let _ = worker.join(); }
    }
}
impl Drop for WindowStateWriter {
    fn drop(&mut self) { self.shutdown(); }
}

pub fn changed(app: &AppHandle, label: &str) {
    let state = app.state::<crate::state::AppState>();
    let file = match label {
        "companion" => &state.paths.companion_window_file,
        "atelier" => &state.paths.atelier_window_file,
        "companion-chat" => &state.paths.companion_chat_window_file,
        _ => return,
    };
    let Some(window) = app.get_webview_window(label) else { return };
    if window.is_minimized().unwrap_or(true) || window.is_fullscreen().unwrap_or(true) { return; }
    let maximized = if label == "companion" {
        if window.is_maximized().unwrap_or(false) { return; }
        None
    } else {
        let Ok(value) = window.is_maximized() else { return };
        Some(value)
    };
    let bounds = if maximized == Some(true) { None } else {
        crate::main_shared::persisted_webview_bounds(&window)
    };
    if label == "companion" {
        // Never persist an Aero-Snapped or abnormally stretched pet size.
        if let Some((logical, _)) = &bounds {
            if logical.width > COMPANION_MAX_SIZE.0 || logical.height > COMPANION_MAX_SIZE.1 {
                return;
            }
        }
        if let Some((_, physical)) = &bounds { let _ = window.emit("aics:window-bounds", physical); }
    }
    app.state::<WindowStateWriter>().schedule(file.clone(), Snapshot { bounds, maximized });
}

pub fn closing(app: &AppHandle, label: &str) {
    changed(app, label);
    // The worker never calls window APIs, so flushing cannot wait on the event thread.
    app.state::<WindowStateWriter>().flush();
}

pub fn shutdown(app: &AppHandle) {
    for label in ["companion", "atelier", "companion-chat"] { changed(app, label); }
    app.state::<WindowStateWriter>().shutdown();
}
