use crate::mutex::{recover_lock_result, RecoverMutex};
use std::io::Write;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Condvar, Mutex,
};
use std::time::Duration;
use tauri::{AppHandle, Manager};

const RUNNING: u8 = 0;
const CLEANING: u8 = 1;
const FINISHED: u8 = 2;
// Allow the gateway's 30-second HTTP drain and leave time for renderer and child teardown.
const CLEANUP_TIMEOUT: Duration = Duration::from_secs(40);
static SHUTDOWN: Shutdown = Shutdown::new();

struct Shutdown {
    phase: Mutex<u8>,
    changed: Condvar,
    finished: AtomicBool,
}

impl Shutdown {
    const fn new() -> Self {
        Self {
            phase: Mutex::new(RUNNING),
            changed: Condvar::new(),
            finished: AtomicBool::new(false),
        }
    }

    fn begin(&self) -> bool {
        let mut phase = self.phase.recover_lock();
        if *phase != RUNNING {
            return false;
        }
        *phase = CLEANING;
        true
    }

    fn finish(&self) {
        let mut phase = self.phase.recover_lock();
        *phase = FINISHED;
        self.finished.store(true, Ordering::Release);
        drop(phase);
        self.changed.notify_all();
    }

    fn wait(&self, timeout: Duration) -> bool {
        let (phase, _) = recover_lock_result(self.changed.wait_timeout_while(
            self.phase.recover_lock(),
            timeout,
            |phase| *phase == CLEANING,
        ));
        *phase == FINISHED
    }
}

pub fn finished() -> bool {
    SHUTDOWN.finished.load(Ordering::Acquire)
}

fn cleanup(app: &AppHandle) {
    crate::webview_shm::release_all(app);
    close_renderers(app);
    if let Some(supervisor) = app.try_state::<crate::gateway::GatewaySupervisor>() {
        supervisor.stop_sync();
    }
    if let Some(writer) = app.try_state::<crate::window_persistence::WindowStateWriter>() {
        writer.shutdown();
    }
    if let Some(state) = app.try_state::<crate::state::AppState>() {
        state.log.flush();
    }
}

pub fn close_renderers(app: &AppHandle) {
    crate::live2d_overlay::shutdown(app);
    crate::live2d_process::shutdown();
}

pub fn request(app: &AppHandle, code: i32, restart: bool) {
    let handle = app.clone();
    if app
        .run_on_main_thread(move || {
            if SHUTDOWN.begin() {
                capture_window_positions(&handle);
                start_cleanup(handle, Some((code, restart)));
            }
        })
        .is_err()
        && SHUTDOWN.begin()
    {
        start_cleanup(app.clone(), Some((code, restart)));
    }
}

// Window getters use the event thread, which can be waiting in finish_before_restart.
fn capture_window_positions(app: &AppHandle) {
    for label in ["companion", "atelier", "companion-chat"] {
        crate::window_persistence::changed(app, label);
    }
}

fn start_cleanup(app: AppHandle, exit: Option<(i32, bool)>) {
    tauri::async_runtime::spawn(async move {
        let worker_app = app.clone();
        let worker = tauri::async_runtime::spawn_blocking(move || cleanup(&worker_app));
        let warning = match tokio::time::timeout(CLEANUP_TIMEOUT, worker).await {
            Ok(Ok(())) => None,
            Ok(Err(error)) => Some(format!("Desktop shutdown worker failed: {error}")),
            Err(_) => Some("Desktop shutdown cleanup timed out".into()),
        };
        SHUTDOWN.finish();
        if let Some((code, restart)) = exit {
            if restart {
                app.request_restart();
            } else {
                app.exit(code);
            }
        }
        if let Some(warning) = warning {
            let _ = writeln!(std::io::stderr(), "[desktop] {warning}");
        }
    });
}

/// Wait for cleanup even when Tauri initiated the restart directly.
pub fn finish_before_restart(app: &AppHandle) {
    if SHUTDOWN.begin() {
        capture_window_positions(app);
        start_cleanup(app.clone(), None);
    }
    if !SHUTDOWN.wait(CLEANUP_TIMEOUT) {
        SHUTDOWN.finish();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shutdown_waits_for_the_only_cleanup() {
        let shutdown = Shutdown::new();
        assert!(shutdown.begin());
        assert!(!shutdown.begin());
        assert!(!shutdown.wait(Duration::ZERO));
        std::thread::scope(|scope| {
            scope.spawn(|| shutdown.finish());
            assert!(shutdown.wait(Duration::from_secs(2)));
        });
        assert!(shutdown.finished.load(Ordering::Acquire));
        assert!(!shutdown.begin());
    }
}
