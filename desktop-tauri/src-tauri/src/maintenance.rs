//! Single-instance host lock and direct graceful shutdown/drain coordination
//! for app exit, auto-updates, and offline resource imports.
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};

pub struct MaintenanceHost {
    active: AtomicBool,
    // Keep the OS lock for the entire host lifetime, including gateway teardown,
    // so a restarted host waits until the previous process fully exits.
    _owner: std::fs::File,
}

impl MaintenanceHost {
    pub fn new(root: PathBuf) -> Result<Self, String> {
        std::fs::create_dir_all(&root).map_err(|error| format!("MAINTENANCE_DIRECTORY: {error}"))?;
        let owner = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(root.join("desktop-host.lock"))
            .map_err(|error| format!("DESKTOP_HOST_LOCK: {error}"))?;
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            match owner.try_lock() {
                Ok(()) => break,
                Err(std::fs::TryLockError::WouldBlock) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(25));
                }
                Err(std::fs::TryLockError::WouldBlock) => {
                    return Err("DESKTOP_HOST_ALREADY_RUNNING".into());
                }
                Err(std::fs::TryLockError::Error(error)) => {
                    return Err(format!("DESKTOP_HOST_LOCK: {error}"));
                }
            }
        }
        Ok(Self {
            active: AtomicBool::new(false),
            _owner: owner,
        })
    }
}

pub fn active(app: &AppHandle) -> bool {
    app.try_state::<MaintenanceHost>()
        .is_some_and(|host| host.active.load(Ordering::Acquire))
}

pub fn admits(app: &AppHandle, command: &str) -> bool {
    !active(app) || matches!(command, "desktop_bootstrap" | "get_state" | "quit")
}

/// Request a direct graceful exit without blocking modal dialogs.
/// `desktop_shutdown` flushes window state, closes Live2D renderers, drains and
/// stops the gateway, and flushes logs before process termination.
pub(crate) fn request_atelier_quit(app: &AppHandle) {
    let state = app.state::<crate::state::AppState>();
    if state.quitting.swap(true, Ordering::SeqCst) {
        return;
    }
    state.info("graceful quit requested");
    app.exit(0);
}

/// Flush and stop the gateway and renderers before handing off to the updater.
pub async fn prepare_update(app: &AppHandle) -> Result<String, String> {
    begin_drain(app)?;
    drain(app).await?;
    crate::window_persistence::shutdown(app);
    Ok(String::new())
}

/// Flush and stop the gateway and renderers before applying an offline resource pack.
pub async fn prepare_resources(app: &AppHandle) -> Result<(), String> {
    begin_drain(app)?;
    drain(app).await
}

pub fn update_failed(app: &AppHandle, _id: &str) {
    if let Some(state) = app.try_state::<crate::state::AppState>() {
        state.warn("update installer failed after shutdown drain");
    }
}

fn begin_drain(app: &AppHandle) -> Result<(), String> {
    let Some(host) = app.try_state::<MaintenanceHost>() else {
        return Err("MAINTENANCE_HOST_MISSING".into());
    };
    if host.active.swap(true, Ordering::AcqRel) {
        return Err("MAINTENANCE_BUSY".into());
    }
    Ok(())
}

async fn drain(app: &AppHandle) -> Result<(), String> {
    if let Some(gateway) = app.try_state::<crate::gateway::GatewaySupervisor>() {
        gateway.graceful_stop().await?;
    }
    let renderer_app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        crate::desktop_shutdown::close_renderers(&renderer_app);
    })
    .await
    .map_err(|error| format!("MAINTENANCE_RENDERER_SHUTDOWN: {error}"))?;
    Ok(())
}
