use crate::mutex::RecoverMutex;
use std::sync::atomic::Ordering;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_opener::OpenerExt;

use crate::state::AppState;
use crate::window_state::StartupMode;

#[tauri::command]
pub async fn desktop_bootstrap(window: tauri::WebviewWindow) -> Result<crate::bootstrap::DesktopBootstrap, String> {
    crate::bootstrap::read(window).await
}

#[tauri::command]
pub async fn desktop_workspace_prepare(window: tauri::WebviewWindow, candidate: serde_json::Value) -> Result<crate::bootstrap::DesktopBootstrap, String> {
    crate::bootstrap::request(window, "prepare-candidate", None, false, Some(candidate)).await
}

#[tauri::command]
pub async fn desktop_workspace_activate(window: tauri::WebviewWindow, migration_id: String, bundled_ui: bool) -> Result<crate::bootstrap::DesktopBootstrap, String> {
    crate::bootstrap::request(window, "activate", Some(migration_id), bundled_ui, None).await
}

#[tauri::command]
pub async fn desktop_workspace_enable_bundled(window: tauri::WebviewWindow) -> Result<crate::bootstrap::DesktopBootstrap, String> {
    crate::bootstrap::request(window, "enable-bundled", None, true, None).await
}

/// 桌面窗口状态。

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopState {
    pub always_on_top: bool,
    pub ignore_mouse_events: bool,
    pub visible: bool,
    pub preparing: bool,
    pub startup_failed: bool,
    pub chat_visible: bool,
    pub on_battery_power: bool,
    pub live2d_enabled: Option<bool>,
    pub bounds: Option<crate::window_state::WindowBounds>,
}

fn companion(app: &AppHandle) -> Option<tauri::WebviewWindow> {
    app.get_webview_window("companion")
}

pub fn set_ignore_mouse_events(app: &AppHandle, ignore: bool) {
    let state = app.state::<AppState>();
    state
        .ignore_mouse_events
        .store(ignore, Ordering::Relaxed);
    if let Some(w) = companion(app) {
        let _ = w.emit("aics:interaction-mode", ignore);
    }
    state.preferences.recover_lock().ignore_mouse_events = ignore;
    state.save_preferences();
    crate::tray::refresh_tray_menu(app);
}

#[tauri::command]
pub fn get_state(app: AppHandle, state: State<AppState>) -> DesktopState {
    let (preparing, startup_failed) = {
        let presentation = state.companion_presentation.recover_lock();
        (presentation.preparing(), presentation.startup_failed)
    };
    let always_on_top = state.preferences.recover_lock().always_on_top;
    let live2d_enabled = *state.live2d_enabled.recover_lock();
    DesktopState {
        always_on_top,
        ignore_mouse_events: state.ignore_mouse_events.load(Ordering::Relaxed),
        visible: companion(&app)
            .map(|w| w.is_visible().unwrap_or(false))
            .unwrap_or(false),
        preparing,
        startup_failed,
        chat_visible: app.get_webview_window("companion-chat")
            .is_some_and(|w| w.is_visible().unwrap_or(false)),
        on_battery_power: crate::watchers::on_battery_power(),
        live2d_enabled,
        bounds: crate::main_shared::companion_window_bounds(&app),
    }
}

#[tauri::command]
pub fn get_startup_mode(state: State<AppState>) -> StartupMode {
    state.preferences.recover_lock().startup_mode
}

#[tauri::command]
pub fn set_ui_locale(app: AppHandle, locale: String) {
    crate::i18n::apply_locale_to_shell(&app, &locale);
}

#[tauri::command]
pub fn set_startup_mode(state: State<AppState>, mode: StartupMode) -> Result<(), String> {
    let mut preferences = state.preferences.recover_lock();
    if preferences.startup_mode == mode { return Ok(()); }
    let mut next = preferences.clone();
    next.startup_mode = mode;
    if !crate::window_state::save_companion_preferences(&state.paths.preferences_file, &next) {
        return Err(crate::i18n::tr("保存启动方式失败，请重试", "Failed to save startup mode. Please try again.", "起動モードの保存に失敗しました。再試行してください。").into());
    }
    *preferences = next;
    Ok(())
}

#[tauri::command]
pub fn companion_mark_ready(window: tauri::WebviewWindow, ready: crate::companion_window::ReadyKind) {
    if window.label() == "companion" { crate::companion_window::mark_ready(window.app_handle(), ready); }
}

#[tauri::command]
pub fn companion_set_interactive_regions(window: tauri::WebviewWindow, regions: Vec<crate::live2d_renderer::OverlayRect>, lock: bool) -> Result<(), String> {
    crate::companion_window::set_regions(&window, regions, lock)
}

#[tauri::command]
pub fn companion_set_static_mask(window: tauri::WebviewWindow, mask: Option<crate::live2d_renderer::AlphaMaskSnapshot>) -> Result<(), String> {
    crate::companion_window::set_static_mask(&window, mask)
}

#[tauri::command]
pub async fn companion_set_capture_excluded(window: tauri::WebviewWindow, excluded: bool) -> Result<(), String> {
    if !matches!(window.label(), "companion" | "companion-chat") {
        return Err("仅桌宠与悬浮对白窗口可切换截屏隐身状态".into());
    }
    crate::companion_window::set_capture_excluded(window.app_handle(), window.label(), excluded).await;
    Ok(())
}

#[tauri::command]
pub fn hide(app: AppHandle) {
    crate::main_shared::hide_companion(&app);
}


#[tauri::command]
pub fn set_ignore_mouse_events_cmd(app: AppHandle, ignore: bool) {
    set_ignore_mouse_events(&app, ignore);
}

#[tauri::command]
pub fn toggle_always_on_top(app: AppHandle, state: State<AppState>) -> bool {
    let next = !state.preferences.recover_lock().always_on_top;
    if let Some(w) = companion(&app) {
        if w.set_always_on_top(next).is_err() { return !next; }
        let _ = w.emit("aics:companion-pin", next);
    }
    state.preferences.recover_lock().always_on_top = next;
    state.save_preferences();
    crate::chat_dock::follow(&app);
    crate::tray::refresh_tray_menu(&app);
    next
}

#[tauri::command]
pub fn set_live2d_enabled(_app: AppHandle, state: State<AppState>, enabled: bool) {
    *state.live2d_enabled.recover_lock() = Some(enabled);
    state.preferences.recover_lock().live2d_enabled = Some(enabled);
    state.save_preferences();
}



#[tauri::command]
pub fn is_packaged(app: AppHandle) -> bool {
    app.state::<AppState>().paths.is_packaged
}

#[cfg(windows)]
pub(crate) fn suggest_non_system_workspace(install_root: &std::path::Path) -> Option<(String, u64)> {
    use windows_sys::Win32::Storage::FileSystem::{
        GetDiskFreeSpaceExW, GetDriveTypeW, GetLogicalDrives,
    };
    const DRIVE_FIXED: u32 = 3;
    const MIN_FREE_BYTES: u64 = 20 * 1024 * 1024 * 1024;
    let mask = unsafe { GetLogicalDrives() };
    let install_canon = install_root.canonicalize().ok();
    let mut best: Option<(String, u64)> = None;
    for bit in 0..26u32 {
        if (mask & (1u32 << bit)) == 0 {
            continue;
        }
        let letter = (b'A' + bit as u8) as char;
        // Skip C: (system drive) and floppy letters A:/B:.
        if matches!(letter, 'A' | 'B' | 'C') {
            continue;
        }
        let wide: Vec<u16> = format!("{letter}:\\\0").encode_utf16().collect();
        let kind = unsafe { GetDriveTypeW(wide.as_ptr()) };
        if kind != DRIVE_FIXED {
            continue;
        }
        let mut free_avail = 0u64;
        let ok = unsafe {
            GetDiskFreeSpaceExW(
                wide.as_ptr(),
                &mut free_avail,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            )
        };
        if ok == 0 || free_avail < MIN_FREE_BYTES {
            continue;
        }
        let candidate = std::path::PathBuf::from(format!("{letter}:\\HuiyuAI"));
        if install_canon
            .as_ref()
            .is_some_and(|install| candidate.starts_with(install))
        {
            continue;
        }
        if best.as_ref().is_none_or(|(_, prev)| free_avail > *prev) {
            best = Some((candidate.to_string_lossy().into_owned(), free_avail));
        }
    }
    best
}

#[cfg(not(windows))]
pub(crate) fn suggest_non_system_workspace(_install_root: &std::path::Path) -> Option<(String, u64)> {
    None
}

fn dir_has_entries(dir: &std::path::Path) -> bool {
    std::fs::read_dir(dir)
        .ok()
        .and_then(|mut entries| entries.next())
        .is_some()
}

/// On a fresh desktop install (no saved `ai-workspace.json` and no existing files
/// in legacy `%APPDATA%/.../AI`), automatically provision `X:\HuiyuAI` on the
/// fixed non-system drive with the most free space (>= 20 GiB) so large downloads
/// never land on the system drive by default. Existing C: data is strictly preserved.
pub(crate) fn provision_default_non_system_workspace(paths: &crate::paths::DesktopPaths) -> Option<String> {
    if paths.ai_workspace_file.is_file() {
        return None;
    }
    let legacy_ai = paths.config_root.join("AI");
    if legacy_ai.is_dir() && dir_has_entries(&legacy_ai) {
        return None;
    }
    let install_root = if paths.is_packaged {
        paths.app_root.parent().unwrap_or(&paths.app_root)
    } else {
        &paths.app_root
    };
    let (candidate_str, _) = suggest_non_system_workspace(install_root)?;
    let resolved = std::path::absolute(&candidate_str).ok()?;
    let install_canonical = install_root.canonicalize().ok()?;
    let mut created_new = false;
    if !resolved.exists() {
        let parent = resolved.parent().filter(|p| p.is_dir())?;
        if has_reparse_point(parent) {
            return None;
        }
        let parent_canonical = parent.canonicalize().ok()?;
        if parent_canonical.starts_with(&install_canonical) {
            return None;
        }
        std::fs::create_dir(&resolved).ok()?;
        created_new = true;
    } else if !resolved.is_dir() {
        return None;
    }
    let cleanup = |created: bool| {
        if created {
            let _ = std::fs::remove_dir(&resolved);
        }
    };
    if has_reparse_point(&resolved) {
        cleanup(created_new);
        return None;
    }
    let canonical = match resolved.canonicalize() {
        Ok(path) => path,
        Err(_) => {
            cleanup(created_new);
            return None;
        }
    };
    if canonical.starts_with(&install_canonical) {
        cleanup(created_new);
        return None;
    }
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .ok()
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let probe = canonical.join(format!(".huiyu-write-probe-{}-{stamp}", std::process::id()));
    let writable = match std::fs::OpenOptions::new().write(true).create_new(true).open(&probe) {
        Ok(file) => file,
        Err(_) => {
            cleanup(created_new);
            return None;
        }
    };
    drop(writable);
    if std::fs::remove_file(&probe).is_err() {
        cleanup(created_new);
        return None;
    }
    let simplified = crate::paths::simplify_path(canonical).to_string_lossy().into_owned();
    if !crate::window_state::save_ai_workspace(&paths.ai_workspace_file, &simplified) {
        cleanup(created_new);
        return None;
    }
    Some(simplified)
}

#[tauri::command]
pub fn get_workspace(state: State<AppState>) -> serde_json::Value {
    let active_root = state.workspace_root.recover_lock().clone();
    let saved_root = crate::window_state::load_ai_workspace(&state.paths.ai_workspace_file);
    let is_default_location = saved_root.is_empty();
    let root = if saved_root.is_empty() { active_root.clone() } else { saved_root };
    let install_root = if state.paths.is_packaged {
        state.paths.app_root.parent().unwrap_or(&state.paths.app_root)
    } else {
        &state.paths.app_root
    };
    let suggested = suggest_non_system_workspace(install_root);
    serde_json::json!({
        "exists": std::path::Path::new(&root).is_dir(),
        "restartRequired": root != active_root,
        "root": root,
        "activeRoot": active_root,
        "isDefaultLocation": is_default_location,
        "suggestedRoot": suggested.as_ref().map(|(path, _)| path),
        "suggestedFreeBytes": suggested.as_ref().map(|(_, free)| *free),
    })
}

fn has_reparse_point(path: &std::path::Path) -> bool {
    let mut current = std::path::PathBuf::new();
    for part in path.components() {
        current.push(part);
        if matches!(part, std::path::Component::Prefix(_)) {
            continue;
        }
        let Ok(meta) = std::fs::symlink_metadata(&current) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            return true;
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if meta.file_attributes() & 0x400 != 0 {
                return true;
            }
        }
    }
    false
}

#[tauri::command]
pub async fn set_workspace(
    state: State<'_, AppState>,
    root: String,
) -> Result<serde_json::Value, String> {
    if root.trim().is_empty() { return Err("工作区路径不能为空".into()); }
    let resolved = std::path::absolute(root.trim()).map_err(|e| e.to_string())?;
    let install_root = if state.paths.is_packaged { state.paths.app_root.parent().unwrap_or(&state.paths.app_root) } else { &state.paths.app_root };
    let install_canonical = install_root.canonicalize().map_err(|e| e.to_string())?;
    let mut created_new = false;
    if !resolved.exists() {
        let Some(parent) = resolved.parent().filter(|p| p.is_dir()) else {
            return Err("上级目录不存在，请先创建上级目录或选择现有文件夹".into());
        };
        if has_reparse_point(parent) {
            return Err("AI 工作区路径不能包含符号链接或目录联接，请选择本机普通目录".into());
        }
        let parent_canonical = parent.canonicalize().map_err(|e| format!("上级目录无法读取：{e}"))?;
        if parent_canonical.starts_with(&install_canonical) {
            return Err("请在绘遇安装目录外选择 AI 工作区，避免大型资源写入程序目录".into());
        }
        std::fs::create_dir(&resolved).map_err(|e| format!("无法创建 AI 工作区目录：{e}"))?;
        created_new = true;
    } else if !resolved.is_dir() {
        return Err("工作区路径已存在但不是文件夹".into());
    }
    let cleanup = |created: bool| {
        if created { let _ = std::fs::remove_dir(&resolved); }
    };
    if has_reparse_point(&resolved) {
        cleanup(created_new);
        return Err("AI 工作区路径不能包含符号链接或目录联接，请选择本机普通目录".into());
    }
    let canonical = match resolved.canonicalize() {
        Ok(path) => path,
        Err(e) => {
            cleanup(created_new);
            return Err(format!("工作区目录无法读取：{e}"));
        }
    };
    if canonical.starts_with(&install_canonical) {
        cleanup(created_new);
        return Err("请在绘遇安装目录外选择 AI 工作区，避免大型资源写入程序目录".into());
    }
    let probe = canonical.join(format!(".huiyu-write-probe-{}-{}", std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_err(|e| e.to_string())?.as_nanos()));
    let writable = match std::fs::OpenOptions::new().write(true).create_new(true).open(&probe) {
        Ok(file) => file,
        Err(e) => {
            cleanup(created_new);
            return Err(format!("AI 工作区不可写，请选择有写入权限的文件夹：{e}"));
        }
    };
    drop(writable);
    if let Err(e) = std::fs::remove_file(&probe) {
        cleanup(created_new);
        return Err(format!("AI 工作区无法清理临时文件，请检查权限：{e}"));
    }
    let resolved = crate::paths::simplify_path(canonical).to_string_lossy().into_owned();
    if !crate::window_state::save_ai_workspace(&state.paths.ai_workspace_file, &resolved) {
        cleanup(created_new);
        return Err("工作区配置未能保存，请检查配置目录的写入权限".into());
    }
    // The running gateway keeps its startup environment until the application exits.
    state.info(&format!("AI workspace saved for next application start: {resolved}"));
    Ok(get_workspace(state))
}

#[tauri::command]
pub fn restart_for_setup(app: AppHandle, state: State<AppState>) -> Result<(), String> {
    if state.quitting.swap(true, Ordering::SeqCst) { return Ok(()); }
    // Preserve the user's destination across the process boundary, including a
    // launch inherited from Windows autostart with --hidden.
    if let Err(error) = crate::maintenance_protocol::write_json(
        &state.paths.config_root.join("setup-restart.json"), &true,
    ) {
        state.quitting.store(false, Ordering::SeqCst);
        return Err(format!("无法保存重启位置，应用尚未退出：{error}"));
    }
    state.info("Restart requested after setup; the next host will reopen configuration");
    crate::desktop_shutdown::request(&app, 0, true);
    Ok(())
}

#[tauri::command]
pub async fn pick_workspace(window: tauri::WebviewWindow, root: Option<String>) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let mut dialog = window.dialog().file().set_parent(&window).set_title(crate::i18n::tr("选择 AI 工作区目录", "Choose AI Workspace Folder", "AI ワークスペースフォルダを選択"));
    if let Some(root) = root.filter(|root| std::path::Path::new(root).is_dir()) {
        dialog = dialog.set_directory(root);
    }
    dialog.blocking_pick_folder().map(|path| {
        path.into_path().map(|path| path.to_string_lossy().into_owned()).map_err(|error| error.to_string())
    }).transpose()
}

#[tauri::command]
pub fn notify(app: AppHandle, title: String, body: String) {
    use tauri_plugin_notification::NotificationExt;
    let _ = app
        .notification()
        .builder()
        .title(&title)
        .body(&body)
        .show();
}

#[tauri::command]
pub fn open_atelier(app: AppHandle, state: State<AppState>, pathname: Option<String>) {
    let gateway = state.gateway_url();
    state.info(&format!("open atelier: path={pathname:?} gateway={gateway}"));
    crate::main_shared::open_atelier(&app, &gateway, pathname.as_deref());
}

/// 打开/聚焦聊天窗（companion-chat）。由角色窗悬停胶囊、托盘与快捷键调用。
#[tauri::command]
pub fn open_companion_chat(app: AppHandle, state: State<AppState>) {
    let gateway = state.gateway_url();
    crate::main_shared::open_companion_chat(&app, &gateway);
}


/// 聊天窗 ×：直接 hide（不触发 close 链路，避免 WebView2 卸载导致空白）。
#[tauri::command]
pub fn hide_companion_chat(app: AppHandle) {
    crate::main_shared::hide_companion_chat(&app);
}

/// 聊天窗 → 角色窗指令中继：聊天窗不持有会话运行时，发送/切角色等动作
/// 转发给 companion 窗口的 CompanionView 执行（后者是唯一会话写者）。
#[derive(serde::Deserialize, Serialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChatImageRef {
    path: String,
    name: String,
    image_id: Option<String>,
    task_id: Option<String>,
    artwork_id: Option<String>,
}

#[derive(serde::Deserialize, Serialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChatStoryAction {
    kind: String,
    message_id: Option<String>,
    variant_id: Option<String>,
    branch_id: Option<String>,
}

#[derive(serde::Deserialize, Serialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChatRelay {
    command: String,
    text: Option<String>,
    image_url: Option<String>,
    image: Option<ChatImageRef>,
    image_authority: Option<String>,
    action: Option<String>,
    character: Option<String>,
    request_id: Option<String>,
    branch_id: Option<String>,
    story_action: Option<ChatStoryAction>,
}

#[tauri::command]
pub fn chat_relay(window: tauri::WebviewWindow, app: AppHandle, payload: ChatRelay) -> bool {
    if window.label() != "companion-chat"
        || !matches!(payload.command.as_str(), "send" | "stop" | "switch-character" | "story-action")
        || payload.text.as_ref().is_some_and(|value| value.len() > 65_536)
        || payload.image_url.as_ref().is_some_and(|value| value.len() > 16 * 1024 * 1024)
        || payload.character.as_ref().is_some_and(|value| value.len() > 256)
        || payload.request_id.as_ref().is_some_and(|value| value.len() > 128)
        || payload.branch_id.as_ref().is_some_and(|value| value.len() > 160) { return false; }
    if payload.action.as_ref().is_some_and(|value| value != "generate-from-image")
        || payload.action.is_some() && payload.image.is_none()
        || payload.image.as_ref().is_some_and(|_| payload.image_authority.as_ref().is_none_or(|value| value.is_empty() || value.len() > 4096))
        || payload.image.as_ref().is_some_and(|image| {
            image.path.len() > 512 || image.name.len() > 960 || image.name.trim().is_empty()
                || [&image.image_id, &image.task_id, &image.artwork_id]
                    .iter().any(|value| value.as_ref().is_some_and(|value| value.len() > 640))
        }) { return false; }
    if payload.command == "send" && (payload.request_id.as_ref().is_none_or(|value| value.is_empty())
        || payload.text.as_ref().is_none_or(|value| value.trim().is_empty())) { return false; }
    if payload.command == "story-action" {
        let Some(action) = payload.story_action.as_ref() else { return false; };
        let valid_id = |value: &Option<String>| value.as_ref().is_some_and(|id| !id.is_empty() && id.len() <= 160);
        if !valid_id(&payload.branch_id) || !valid_id(&payload.request_id) || !valid_id(&payload.character)
            || match action.kind.as_str() {
                "regenerate" | "fork" => !valid_id(&action.message_id),
                "select-variant" => !valid_id(&action.message_id) || !valid_id(&action.variant_id),
                "switch-branch" => !valid_id(&action.branch_id),
                _ => true,
            } { return false; }
    }
    let Some(w) = app.get_webview_window("companion") else { return false };
    let _ = w.emit("aics:chat-command", payload);
    true
}

#[tauri::command]
pub fn window_minimize(app: AppHandle) {
    // 2026-08-15 修复：标题栏最小化按钮位于 Atelier 窗口（DesktopTitleBar 在
    // /companion 路由隐藏），此前误操作 companion 窗口导致点击无反应。
    // 与 window_maximize_toggle / window_close 保持一致，统一操作 atelier。
    if let Some(w) = app.get_webview_window("atelier") {
        if w.is_visible().unwrap_or(false) {
            let _ = w.minimize();
            crate::webview_memory::refresh(&w);
        }
    }
}

#[tauri::command]
pub fn window_maximize_toggle(app: AppHandle) {
    if let Some(w) = app.get_webview_window("atelier") {
        if w.is_visible().unwrap_or(false) {
            if w.is_maximized().unwrap_or(false) {
                let _ = w.unmaximize();
            } else {
                let _ = w.maximize();
            }
            crate::desktop_shell::publish_maximized(&w);
        }
    }
}

#[tauri::command]
pub fn window_close(app: AppHandle) {
    if let Some(w) = app.get_webview_window("atelier") {
        if w.is_visible().unwrap_or(false) {
            let _ = w.close();
        } else if companion(&app).is_some() {
            crate::main_shared::hide_companion(&app);
        }
    } else if companion(&app).is_some() {
        crate::main_shared::hide_companion(&app);
    }
}

#[tauri::command]
pub fn get_window_state(app: AppHandle) -> serde_json::Value {
    let win = app.get_webview_window("atelier").or_else(|| companion(&app));
    serde_json::json!({
        "maximized": win.as_ref().map(|w| w.is_maximized().unwrap_or(false)).unwrap_or(false),
        "focused": win.as_ref().map(|w| w.is_focused().unwrap_or(false)).unwrap_or(false),
    })
}


#[tauri::command]
pub fn open_workspace(app: AppHandle, state: State<AppState>) -> bool {
    let root = state.workspace_root.recover_lock().clone();
    let root = if root.is_empty() {
        state
            .paths
            .config_root
            .parent()
            .unwrap_or(&state.paths.config_root)
            .join("AI")
    } else {
        std::path::PathBuf::from(&root)
    };
    app.opener().open_path(root.to_string_lossy().to_string(), None::<&str>).is_ok()
}

#[tauri::command]
pub async fn webview_shm_attach(
    window: tauri::WebviewWindow,
    channel: String,
) -> Result<crate::webview_shm::ShmAttachReply, String> {
    let Some(kind) = crate::webview_shm::ShmChannelKind::parse(&channel) else {
        return Err("SHM_CHANNEL_INVALID".into());
    };
    tauri::async_runtime::spawn_blocking(move || crate::webview_shm::attach(&window, kind))
        .await
        .map_err(|_| "SHM_ATTACH_FAILED".to_string())?
}

#[tauri::command]
pub fn webview_shm_release(
    window: tauri::WebviewWindow,
    channel: Option<String>,
) -> Result<(), String> {
    let kind = match channel {
        Some(name) => Some(
            crate::webview_shm::ShmChannelKind::parse(&name)
                .ok_or_else(|| "SHM_CHANNEL_INVALID".to_string())?,
        ),
        None => None,
    };
    crate::webview_shm::release_channel(window.app_handle(), window.label(), kind);
    Ok(())
}

#[tauri::command]
pub async fn webview_shm_read_catalog(
    window: tauri::WebviewWindow,
    name: String,
) -> Result<crate::webview_shm::ShmFrameReceipt, String> {
    crate::webview_shm::read_catalog_slice(window, name).await
}

#[tauri::command]
pub async fn webview_shm_read_catalog_batch(
    window: tauri::WebviewWindow,
    names: Vec<String>,
) -> Result<crate::webview_shm::ShmBatchCatalogReceipt, String> {
    crate::webview_shm::read_catalog_batch(window, names).await
}

#[tauri::command]
pub async fn webview_shm_read_preview(
    window: tauri::WebviewWindow,
    path: String,
    version: String,
    session_token: Option<String>,
) -> Result<crate::webview_shm::ShmFrameReceipt, String> {
    crate::webview_shm::read_preview_frame(window, path, version, session_token).await
}
