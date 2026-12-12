//! A finite single-instance deployment handoff, separate from renderer IPC.
use crate::mutex::RecoverMutex;
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::{Mutex, atomic::Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use ring::rand::{SecureRandom, SystemRandom};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};
use crate::maintenance_protocol::{self as protocol, Identity};

struct Handoff { id: String, phase: &'static str, acknowledgements: BTreeMap<String, Option<Result<(), String>>> }
pub struct MaintenanceHost {
    root: PathBuf, identity: Identity, handoff: Mutex<Option<Handoff>>,
    // Keep the OS lock for the entire host lifetime, including gateway teardown.
    _owner: std::fs::File,
}
fn milliseconds() -> u64 { SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64 }
fn started_at() -> Result<String, String> {
    use windows_sys::Win32::{Foundation::FILETIME, System::Threading::{GetCurrentProcess, GetProcessTimes}};
    let empty = || FILETIME { dwLowDateTime:0, dwHighDateTime:0 };
    let (mut start, mut end, mut kernel, mut user) = (empty(), empty(), empty(), empty());
    if unsafe { GetProcessTimes(GetCurrentProcess(), &mut start, &mut end, &mut kernel, &mut user) } == 0 { return Err("MAINTENANCE_PROCESS_IDENTITY".into()); }
    Ok(((u64::from(start.dwHighDateTime) << 32) | u64::from(start.dwLowDateTime)).to_string())
}
impl MaintenanceHost {
    pub fn new(root: PathBuf, namespace: String, publish: bool) -> Result<Self, String> {
        std::fs::create_dir_all(&root).map_err(|error| format!("MAINTENANCE_DIRECTORY: {error}"))?;
        let owner = std::fs::OpenOptions::new().read(true).write(true).create(true).truncate(false)
            .open(root.join("desktop-host.lock")).map_err(|error| format!("DESKTOP_HOST_LOCK: {error}"))?;
        // Tauri spawns its replacement before exiting the old process. The
        // single-instance mutex is already released at that point, but this
        // durable owner remains locked until the old host has actually exited.
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        loop {
            match owner.try_lock() {
                Ok(()) => break,
                Err(std::fs::TryLockError::WouldBlock) if std::time::Instant::now() < deadline =>
                    std::thread::sleep(Duration::from_millis(25)),
                Err(std::fs::TryLockError::WouldBlock) => return Err("DESKTOP_HOST_ALREADY_RUNNING".into()),
                Err(std::fs::TryLockError::Error(error)) => return Err(format!("DESKTOP_HOST_LOCK: {error}")),
            }
        }
        let mut nonce = [0u8; 32]; SystemRandom::new().fill(&mut nonce).map_err(|_| "MAINTENANCE_RANDOM")?;
        let executable = std::env::current_exe().map_err(|_| "MAINTENANCE_EXECUTABLE")?.to_string_lossy().trim_start_matches(r"\\?\").to_string();
        let identity = Identity { protocol_version:1, instance_id:nonce.iter().map(|b| format!("{b:02x}")).collect(),
            host_pid:std::process::id(), started_at_filetime:started_at()?, executable, instance_namespace:namespace };
        protocol::directory(&root)?;
        if publish { protocol::write_json(&root.join(protocol::CAPABILITY_FILE), &identity)?; }
        Ok(Self { root, identity, handoff:Mutex::new(None), _owner:owner })
    }
    fn respond(&self, request_id: &str, state: &str, reason: Option<&str>) {
        let value = serde_json::json!({ "protocolVersion":1, "requestId":request_id,
            "instanceId":self.identity.instance_id, "hostPid":self.identity.host_pid,
            "startedAtFiletime":self.identity.started_at_filetime, "executable":self.identity.executable,
            "instanceNamespace":self.identity.instance_namespace,
            "state":state, "reason":reason });
        if let Err(error) = protocol::directory(&self.root).and_then(|dir| protocol::write_json(&dir.join(format!("{request_id}.response.json")), &value)) {
            eprintln!("[maintenance] {error}");
        }
    }
}
pub fn active(app: &AppHandle) -> bool {
    app.try_state::<MaintenanceHost>().is_some_and(|host| host.handoff.recover_lock().is_some())
}
pub fn admits(app: &AppHandle, command: &str) -> bool {
    let Some(host) = app.try_state::<MaintenanceHost>() else { return true; };
    let guard = host.handoff.recover_lock();
    let Some(state) = guard.as_ref() else { return true; };
    phase_admits(state.phase, command)
}
fn phase_admits(phase: &str, command: &str) -> bool {
    matches!(command, "desktop_maintenance_ack" | "desktop_bootstrap" | "get_state")
        || (phase == "preparing" && matches!(command, "chat_credential_read" | "chat_credential_write"))
        // A failed drain is not an install approval. Keep writes frozen, but
        // retain the user's existing normal Quit action as the repair exit.
        || (phase == "blocked" && command == "quit")
}
pub fn is_client() -> bool { protocol::cli(&std::env::args().collect::<Vec<_>>()).is_some() }
pub fn namespace() -> Result<Option<String>, String> {
    let argv: Vec<String> = std::env::args().collect();
    if protocol::cli(&argv).is_some() { return protocol::cli_namespace(&argv).map(Some); }
    Ok(None)
}

/// Consume all maintenance-shaped CLI requests, even malformed ones, so they
/// cannot accidentally show a window or fall through to a deep-link action.
pub fn handle(app: &AppHandle, argv: &[String]) -> bool {
    let Some(parsed) = protocol::cli(argv) else { return false; };
    let Ok((command, id)) = parsed else { return true; };
    let Some(host) = app.try_state::<MaintenanceHost>() else { return true; };
    if let Err(error) = protocol::load_request(&host.root, &host.identity, &command, &id) {
        host.respond(&id, "refused", Some(&error)); return true;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if command == "status" {
            let host = app.state::<MaintenanceHost>();
            let phase = host.handoff.recover_lock().as_ref().map(|value| value.phase);
            // This is process/gateway readiness, not proof that frontend JS or
            // images have mounted. Real window acceptance remains separate.
            let healthy = match app.try_state::<crate::gateway::GatewaySupervisor>() {
                Some(gateway) if gateway.owns_gateway() => gateway.is_healthy_async().await,
                _ => false,
            };
            let ready = healthy && !app.webview_windows().is_empty();
            host.respond(&id, phase.unwrap_or(if ready { "ready" } else { "starting" }), None);
        } else { shutdown(app, id).await; }
    });
    true
}
fn complete(app: &AppHandle, id: &str, state: &'static str, reason: &str) {
    let host = app.state::<MaintenanceHost>();
    if state == "cancelled" { *host.handoff.recover_lock() = None; }
    else if let Some(value) = host.handoff.recover_lock().as_mut() { value.phase = "blocked"; }
    let _ = app.emit("aics:maintenance-result", serde_json::json!({ "requestId":id, "state":state, "reason":reason }));
    host.respond(id, state, Some(reason));
}
async fn shutdown(app: AppHandle, id: String) {
    if prepare_shutdown(&app, &id).await.is_err() { return; }
    app.state::<MaintenanceHost>().respond(&id, "drained", None);
    app.state::<crate::state::AppState>().quitting.store(true, Ordering::SeqCst);
    app.exit(0);
}

pub(crate) fn request_atelier_quit(app: &AppHandle) {
    if active(app) { return; }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut nonce = [0u8; 16];
        let result = if SystemRandom::new().fill(&mut nonce).is_ok() {
            let id = nonce.iter().map(|byte| format!("{byte:02x}")).collect::<String>();
            prepare_windows(&app, &id).await
        } else {
            Err("MAINTENANCE_RANDOM".into())
        };
        match result {
            Ok(()) => {
                app.state::<crate::state::AppState>().quitting.store(true, Ordering::SeqCst);
                app.exit(0);
            }
            Err(error) if error != "MAINTENANCE_BUSY" => {
                use tauri_plugin_dialog::DialogExt;
                app.dialog().message("当前编辑尚未保存或窗口正在处理操作。请保存或等待操作完成后再退出。")
                    .title("绘遇 · 尚未退出").show(|_| {});
            }
            Err(_) => {}
        }
    });
}

/// The updater plugin exits Windows directly. Finish the same authenticated
/// save/drain handoff before giving it any installer bytes.
pub async fn prepare_update(app: &AppHandle) -> Result<String, String> {
    let mut nonce = [0u8; 16];
    SystemRandom::new().fill(&mut nonce).map_err(|_| "MAINTENANCE_RANDOM")?;
    let id = nonce.iter().map(|byte| format!("{byte:02x}")).collect::<String>();
    prepare_shutdown(app, &id).await?;
    crate::window_persistence::shutdown(app);
    Ok(id)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ResourceHandoff { Editors, Standalone, Recovery }

fn resource_handoff<'a>(standalone: bool, pending: bool, labels: impl Iterator<Item = &'a str>) -> ResourceHandoff {
    // Neither an empty snapshot nor a hidden editor proves an assistant-only launch.
    if !labels.eq(["resource-assistant"]) { return ResourceHandoff::Editors; }
    if pending { ResourceHandoff::Recovery }
    else if standalone { ResourceHandoff::Standalone }
    else { ResourceHandoff::Editors }
}

/// Only a standalone assistant has no editor to flush. A normal cold start
/// still launches a gateway and needs its authenticated drain and exit proof.
pub async fn prepare_resources(app: &AppHandle) -> Result<(), String> {
    let mut nonce = [0u8; 16];
    SystemRandom::new().fill(&mut nonce).map_err(|_| "MAINTENANCE_RANDOM")?;
    let id = nonce.iter().map(|byte| format!("{byte:02x}")).collect::<String>();
    let standalone = std::env::args().any(|arg| arg == "--resource-assistant");
    let route = || resource_handoff(standalone, crate::resource_assistant::recovery_pending(app),
        app.webview_windows().keys().map(String::as_str));
    let mode = route();
    if mode == ResourceHandoff::Editors { return prepare_shutdown(app, &id).await; }
    {
        let host = app.state::<MaintenanceHost>(); let mut handoff = host.handoff.recover_lock();
        if handoff.is_some() { return Err("MAINTENANCE_BUSY".into()); }
        *handoff = Some(Handoff { id:id.clone(), phase:"draining", acknowledgements:BTreeMap::new() });
    }
    // Recheck after sealing admission and after the asynchronous drain: a
    // window already being built must never slip past the editor handshake.
    if route() != mode {
        complete(app, &id, "cancelled", "MAINTENANCE_UI_NOT_READY");
        return Err("MAINTENANCE_UI_NOT_READY".into());
    }
    drain(app, &id, mode).await?;
    if route() != mode {
        complete(app, &id, "blocked", "MAINTENANCE_UI_NOT_READY");
        return Err("MAINTENANCE_UI_NOT_READY".into());
    }
    Ok(())
}

pub fn update_failed(app: &AppHandle, id: &str) {
    complete(app, id, "blocked", "UPDATE_INSTALL_FAILED");
}

async fn prepare_windows(app: &AppHandle, id: &str) -> Result<(), String> {
    let labels: Vec<String> = app.webview_windows().keys().filter(|label| matches!(label.as_str(), "atelier" | "companion" | "companion-chat")).cloned().collect();
    {
        let host = app.state::<MaintenanceHost>();
        let mut state = host.handoff.recover_lock();
        if state.is_some() { host.respond(id, "refused", Some("MAINTENANCE_BUSY")); return Err("MAINTENANCE_BUSY".into()); }
        if labels.is_empty() { host.respond(id, "refused", Some("MAINTENANCE_UI_NOT_READY")); return Err("MAINTENANCE_UI_NOT_READY".into()); }
        *state = Some(Handoff { id:id.into(), phase:"preparing", acknowledgements:labels.iter().map(|label| (label.clone(), None)).collect() });
    }
    let deadline = milliseconds() + 20_000;
    for label in &labels {
        if let Some(window) = app.get_webview_window(label) {
            let _ = window.emit("aics:maintenance-prepare", serde_json::json!({ "requestId":id, "deadlineAt":deadline }));
        }
    }
    loop {
        let result = {
            let host = app.state::<MaintenanceHost>(); let guard = host.handoff.recover_lock();
            let state = guard.as_ref().filter(|state| state.id == id).ok_or("MAINTENANCE_CANCELLED")?;
            if let Some(error) = state.acknowledgements.values().find_map(|value| value.as_ref().and_then(|result| result.as_ref().err())) { Some(Err(error.clone())) }
            else if state.acknowledgements.values().all(Option::is_some) { Some(Ok(())) } else { None }
        };
        match result {
            Some(Err(error)) => { complete(app, id, "cancelled", &error); return Err(error); }
            Some(Ok(())) => break,
            None if milliseconds() >= deadline => { complete(app, id, "cancelled", "MAINTENANCE_FLUSH_TIMEOUT"); return Err("MAINTENANCE_FLUSH_TIMEOUT".into()); }
            None => tokio::time::sleep(Duration::from_millis(40)).await,
        }
    }
    Ok(())
}

async fn prepare_shutdown(app: &AppHandle, id: &str) -> Result<(), String> {
    prepare_windows(app, id).await?;
    {
        let host = app.state::<MaintenanceHost>();
        let mut handoff = host.handoff.recover_lock();
        handoff.as_mut().filter(|state| state.id == id).ok_or("MAINTENANCE_CANCELLED")?.phase = "draining";
    }
    drain(app, id, ResourceHandoff::Editors).await
}

async fn drain(app: &AppHandle, id: &str, mode: ResourceHandoff) -> Result<(), String> {
    let Some(gateway) = app.try_state::<crate::gateway::GatewaySupervisor>() else { complete(app, id, "blocked", "MAINTENANCE_GATEWAY_MISSING"); return Err("MAINTENANCE_GATEWAY_MISSING".into()); };
    let stopped = match mode {
        ResourceHandoff::Recovery => gateway.maintenance_idle().await,
        ResourceHandoff::Standalone | ResourceHandoff::Editors => gateway.maintenance_stop().await,
    };
    if let Err(error) = stopped { complete(app, id, "blocked", &error); return Err(error); }
    // Stop admission stays closed until exit. A late stopped-event retry cannot
    // resurrect Live2D while the runtime drains or the OS tears down windows.
    let renderer_app = app.clone();
    if tauri::async_runtime::spawn_blocking(move || crate::desktop_shutdown::close_renderers(&renderer_app)).await.is_err() {
        complete(app, id, "blocked", "MAINTENANCE_RENDERER_SHUTDOWN");
        return Err("MAINTENANCE_RENDERER_SHUTDOWN".into());
    }
    Ok(())
}

#[tauri::command]
pub fn desktop_maintenance_ack(window: WebviewWindow, request_id: String, ok: bool, error: Option<String>) -> Result<(), String> {
    if !protocol::valid_id(&request_id) { return Err("MAINTENANCE_REQUEST".into()); }
    let app = window.app_handle(); let host = app.state::<MaintenanceHost>();
    let mut guard = host.handoff.recover_lock();
    let state = guard.as_mut().filter(|value| value.id == request_id && value.phase == "preparing").ok_or("MAINTENANCE_NOT_PREPARING")?;
    let slot = state.acknowledgements.get_mut(window.label()).ok_or("MAINTENANCE_WINDOW_DENIED")?;
    if slot.is_none() {
        let reason = error.filter(|value| value.len() <= 80 && value.bytes().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == b'_')).unwrap_or_else(|| "MAINTENANCE_FLUSH_FAILED".into());
        *slot = Some(if ok { Ok(()) } else { Err(reason) });
    }
    Ok(())
}

#[cfg(test)]
mod resource_tests {
    use super::{resource_handoff, ResourceHandoff::*};

    #[test]
    fn sole_assistant_is_not_an_editor_or_an_idle_gateway_receipt() {
        let assistant = ["resource-assistant"];
        assert_eq!(resource_handoff(true, false, assistant.into_iter()), Standalone);
        assert_eq!(resource_handoff(false, true, assistant.into_iter()), Recovery);
        assert_eq!(resource_handoff(false, false, assistant.into_iter()), Editors);
        assert_eq!(resource_handoff(true, true, std::iter::empty()), Editors);
        for label in ["atelier", "companion", "companion-chat", "unknown"] {
            for pending in [false, true] {
                assert_eq!(resource_handoff(true, pending, ["resource-assistant", label].into_iter()), Editors);
            }
        }
    }
}
