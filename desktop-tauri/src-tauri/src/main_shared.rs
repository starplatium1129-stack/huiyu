use crate::mutex::RecoverMutex;
use std::sync::atomic::Ordering;
use tauri::{AppHandle, Emitter, Manager, WebviewWindowBuilder};

use crate::paths::DesktopPaths;
use crate::state::AppState;
use crate::window_state::{
    load_window_bounds, load_window_presentation, physical_to_logical_bounds,
    restore_companion_placement, restore_window_placement, save_window_bounds, DisplayWorkArea,
    WindowBounds, WindowPlacement, COMPANION_MAX_SIZE, COMPANION_MIN_SIZE, DEFAULT_BOUNDS,
};

pub const ATELIER_MIN_SIZE: (i64, i64) = (480, 360);

/// 只接受应用内的单段路径与编码后的查询参数，保留绘画草稿等深链。
pub fn normalize_atelier_path(value: Option<&str>) -> String {
    match value {
        Some(v) => {
            let (path, query) = v.split_once('?').map_or((v, None), |(path, query)| (path, Some(query)));
            let path = path.trim_end_matches('/');
            let valid_query = query.is_none_or(|query| !query.is_empty() && query.len() <= 4096
                && query.chars().all(|c| c.is_ascii_alphanumeric() || "_.%=&+~-".contains(c)));
            if path.starts_with('/') && path.len() > 1 && valid_query
                && path[1..].chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
                match query { Some(query) => format!("{path}?{query}"), None => path.to_string() }
            } else {
                "/".to_string()
            }
        }
        _ => "/".to_string(),
    }
}

pub fn companion_bounds(app: &AppHandle, state: &AppState) -> WindowPlacement {
    let (saved, physical) = load_window_bounds(&state.paths.companion_window_file, None);
    restore_companion_placement(&saved, physical.as_ref(), &display_work_areas(app))
}

pub fn reset_companion_bounds(app: &AppHandle) {
    let state = app.state::<AppState>();
    let placement = restore_companion_placement(&DEFAULT_BOUNDS, None, &display_work_areas(app));
    save_window_bounds(&state.paths.companion_window_file, &placement.logical, Some(&placement.physical));
    if let Some(window) = app.get_webview_window("companion") {
        let _ = window.unmaximize();
        if let Err(error) = apply_window_placement(&window, &placement) {
            state.warn(&format!("reset companion bounds failed: {error}"));
        }
        if let Some(bounds) = webview_bounds(&window) {
            let _ = window.emit("aics:window-bounds", bounds);
        }
        crate::chat_dock::follow(app);
        crate::webview_memory::refresh(&window);
    }
}

pub fn atelier_bounds(app: &AppHandle, state: &AppState) -> WindowPlacement {
    let fallback = WindowBounds { x: 120, y: 72, width: 1440, height: 960 };
    let (saved, physical) = load_window_bounds(&state.paths.atelier_window_file, Some(&fallback));
    restore_window_placement(&saved, physical.as_ref(), &display_work_areas(app), Some(ATELIER_MIN_SIZE))
}

/// 悬浮对白默认位于角色窗右侧；内容载入后按实际绘制尺寸收缩。
/// 首次/坏文件时以该位置为兜底；之后记忆到 companion-chat-window.json。
pub fn companion_chat_bounds(app: &AppHandle, state: &AppState) -> WindowPlacement {
    let companion = companion_bounds(app, state).logical;
    let fallback = WindowBounds {
        x: companion.x + companion.width + 12,
        y: companion.y.saturating_sub(20),
        width: 420,
        height: 300,
    };
    let (saved, physical) = load_window_bounds(&state.paths.companion_chat_window_file, Some(&fallback));
    restore_window_placement(&saved, physical.as_ref(), &display_work_areas(app), Some((320, 120)))
}

pub fn display_work_areas(app: &AppHandle) -> Vec<DisplayWorkArea> {
    let mut areas: Vec<_> = app.available_monitors().unwrap_or_default().iter().map(|monitor| {
        let area = monitor.work_area();
        DisplayWorkArea { bounds: (area.position.x as i64, area.position.y as i64,
            area.size.width as i64, area.size.height as i64), scale_factor: monitor.scale_factor() }
    }).collect();
    areas.sort_by_key(|area| area.bounds);
    areas
}

fn apply_window_placement(window: &tauri::WebviewWindow, placement: &WindowPlacement) -> tauri::Result<()> {
    // A logical origin can refer to more than one display at mixed DPI. Apply
    // the selected physical rectangle while hidden, before restoring maximize.
    let bounds = &placement.physical;
    position_window_client_area(window, tauri::PhysicalPosition::new(bounds.x as i32, bounds.y as i32))?;
    window.set_size(tauri::PhysicalSize::new(bounds.width as u32, bounds.height as u32))
}

pub fn position_window_client_area(window: &tauri::WebviewWindow, target: tauri::PhysicalPosition<i32>) -> tauri::Result<()> {
    // Frameless reading windows can still have invisible native shadow borders.
    // Persistence measures the client origin; set_position places the outer one.
    let inner = window.inner_position()?;
    if inner == target { return Ok(()); }
    let outer = window.outer_position()?;
    window.set_position(tauri::PhysicalPosition::new(outer.x + target.x - inner.x, outer.y + target.y - inner.y))?;
    // Moving to a different DPI can change border thickness during SetWindowPos.
    let inner = window.inner_position()?;
    if inner != target {
        let outer = window.outer_position()?;
        window.set_position(tauri::PhysicalPosition::new(outer.x + target.x - inner.x, outer.y + target.y - inner.y))?;
    }
    Ok(())
}

pub fn show_companion(app: &AppHandle, focus: bool) {
    crate::companion_window::show(app, focus, false);
    crate::desktop_shell::publish_companion(app);
}

pub fn hide_companion(app: &AppHandle) {
    crate::companion_window::hide(app);
    crate::desktop_shell::publish_companion(app);
}

pub fn toggle_companion_visibility(app: &AppHandle) {
    let preparing = app.state::<AppState>().companion_presentation.recover_lock().preparing();
    if preparing || app.get_webview_window("companion").is_some_and(|window| window.is_visible().unwrap_or(false)) {
        hide_companion(app);
    } else {
        show_companion(app, true);
    }
}

pub fn normal_startup_mode(app: &AppHandle) -> Option<crate::window_state::StartupMode> {
    let state = app.state::<AppState>();
    let config = &state.paths.config_root;
    if crate::maintenance::active(app) || crate::resource_assistant::recovery_pending(app)
        || std::env::args().any(|arg| matches!(arg.as_str(), "--hidden" | "--resource-assistant"))
        || ["resource-restart.json", "setup-restart.json"].iter()
            .any(|file| std::fs::read(config.join(file)).ok().as_deref() == Some(b"true"))
    {
        return None;
    }
    let mode = state.preferences.recover_lock().startup_mode;
    Some(mode)
}

pub fn dispatch_startup(app: &AppHandle, gateway_url: &str) {
    use crate::window_state::StartupMode;

    if crate::maintenance::active(app) || crate::resource_assistant::recovery_pending(app) { return; }
    if gateway_url.is_empty() && !crate::ui_entry::bundled(app) { return; }
    let state = app.state::<AppState>();
    if state.startup_dispatched.swap(true, Ordering::SeqCst) { return; }
    let resources = state.paths.config_root.join("resource-restart.json");
    let setup = state.paths.config_root.join("setup-restart.json");
    if std::fs::read(&setup).ok().as_deref() == Some(b"true") {
        open_atelier(app, gateway_url, Some("/control?section=control-setup"));
        return;
    }
    if std::fs::read(&resources).ok().as_deref() == Some(b"true") {
        open_atelier(app, gateway_url, Some("/control?section=control-library"));
        let _ = std::fs::remove_file(resources);
        return;
    }

    let Some(mode) = normal_startup_mode(app) else { return; };
    if !state.paths.first_run_file.exists() {
        let _ = crate::maintenance_protocol::write_json(&state.paths.first_run_file, &true);
        if mode == StartupMode::Companion && !state.paths.ai_workspace_file.exists() && !state.paths.atelier_window_file.exists() {
            open_atelier(app, gateway_url, Some("/control?section=control-overview"));
        }
    }
    if matches!(mode, StartupMode::Atelier | StartupMode::Both) {
        open_atelier(app, gateway_url, None);
    }
    if matches!(mode, StartupMode::Companion | StartupMode::Both) {
        show_companion(app, false);
    }
}

fn webview_builder<'a>(
    app: &'a AppHandle,
    label: &str,
    source: tauri::WebviewUrl,
) -> WebviewWindowBuilder<'a, tauri::Wry, AppHandle> {
    let mut builder = WebviewWindowBuilder::new(app, label, source);
    if let Some(profile) = crate::ui_entry::isolated_profile() { builder = builder.data_directory(profile); }
    builder
        // All three pages own their HTML attachment/composition drop handlers.
        .disable_drag_drop_handler()
        .decorations(false)
        .visible(false)
        .on_navigation({ let app = app.clone(); move |url| is_gateway_navigation(&app, url) })
}

pub fn open_atelier(app: &AppHandle, gateway_url: &str, target: Option<&str>) {
    if crate::maintenance::active(app) { return; }
    let pathname = normalize_atelier_path(target);
    if gateway_url.is_empty() && !crate::ui_entry::bundled(app) { return; }
    let base = gateway_url.to_string();
    if let Some(w) = app.get_webview_window("atelier") {
        if !crate::ui_entry::isolated_hidden() { crate::desktop_shell::focus_atelier(app); }
        let _ = w.emit("aics:navigate", pathname);
        return;
    }
    let state = app.state::<AppState>();
    let placement = atelier_bounds(app, &state);
    let source = match crate::ui_entry::source(app, &base, &pathname) { Ok(source) => source, Err(_) => return };
    // 窗口创建不能发生在主线程的 IPC 回调内：WebView2 环境创建需要消息泵，
    // 同步等待会阻塞主线程消息循环，导致后续所有 invoke 超时。
    // 放到 tokio 线程执行（wry 在 Windows 允许非主线程创建窗口）。
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let bounds = &placement.logical;
        let presentation = load_window_presentation(&state.paths.atelier_window_file);
        save_window_bounds(&state.paths.atelier_window_file, bounds, Some(&placement.physical));
        let mut builder = webview_builder(&app, "atelier", source);
        // An externally attached server can have a different durable workspace;
        // its origin proof alone does not make this host's settings current.
        let managed = app.try_state::<crate::gateway::GatewaySupervisor>().is_some_and(|gateway| gateway.owns_gateway());
        if state.bundled_ui || managed {
            let endpoint = state.gateway_endpoint.recover_lock().origin.map(|origin| origin.0);
            if let Some(script) = crate::atelier_boot::script(&state.paths.config_root, &state.paths.source_profile_id,
                state.bundled_ui, endpoint, &pathname) {
                builder = builder.initialization_script(script);
            }
        }
        match builder
            .title(crate::i18n::atelier_title())
            // The controlled bridge clamps and persists Ctrl±/0 and Ctrl+wheel.
            .zoom_hotkeys_enabled(false)
            .inner_size(bounds.width as f64, bounds.height as f64)
            .position(bounds.x as f64, bounds.y as f64)
            .min_inner_size(ATELIER_MIN_SIZE.0.min(bounds.width) as f64, ATELIER_MIN_SIZE.1.min(bounds.height) as f64)
            .build()
        {
            Ok(win) => {
                state.info("open atelier: window built");
                crate::webview_memory::install(&win);
                if pathname == "/control?section=control-setup" {
                    // Consume only after a window exists. Failed startup keeps
                    // the destination available for the next application start.
                    let _ = std::fs::remove_file(state.paths.config_root.join("setup-restart.json"));
                }
                if let Err(error) = apply_window_placement(&win, &placement) { state.warn(&format!("restore atelier bounds failed: {error}")); }
                #[cfg(windows)]
                if let Err(error) = crate::window_icon::set_window_icons(&win) { state.warn(&format!("set atelier icons failed: {error}")); }
                if presentation.maximized { let _ = win.maximize(); }
                crate::window_presentation::restore_zoom(&win);
                crate::window_presentation::init_window_chrome(&win);
                let show_result = if crate::ui_entry::isolated_hidden() { Ok(()) } else { win.show() };
                let visible = win.is_visible().unwrap_or(false);
                crate::webview_memory::visibility(&win, visible);
                let focus_result = if crate::ui_entry::isolated_hidden() { Ok(()) } else { win.set_focus() };
                state.info(&format!(
                    "open atelier: show={show_result:?} focus={focus_result:?} visible={}",
                    win.is_visible().unwrap_or(false)
                ));
            }
            Err(e) => state.error(&format!("open atelier: window build failed: {e}")),
        }
    });
}

pub fn create_companion_window(app: &AppHandle, gateway_url: &str) -> tauri::Result<()> {
    static OPEN: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _open = OPEN.recover_lock();
    if crate::maintenance::active(app) { return Ok(()); }
    if app.get_webview_window("companion").is_some() { return Ok(()); }
    let state = app.state::<AppState>();
    let placement = companion_bounds(app, &state);
    let bounds = &placement.logical;
    let source = crate::ui_entry::source(app, gateway_url, "/companion").map_err(|error| tauri::Error::Io(std::io::Error::other(error)))?;
    // WebView creation waits for the UI thread, which also reads preferences.
    let always_on_top = state.preferences.recover_lock().always_on_top;
    let win = webview_builder(app, "companion", source)
        .title(crate::i18n::companion_title())
        .inner_size(bounds.width as f64, bounds.height as f64)
        .position(bounds.x as f64, bounds.y as f64)
        .min_inner_size(
            (COMPANION_MIN_SIZE.0 as f64).min(bounds.width as f64),
            (COMPANION_MIN_SIZE.1 as f64).min(bounds.height as f64),
        )
        .max_inner_size(COMPANION_MAX_SIZE.0 as f64, COMPANION_MAX_SIZE.1 as f64)
        .maximizable(false)
        .transparent(true)
        .background_color(tauri::window::Color(0, 0, 0, 0))
        .focused(false)
        .always_on_top(always_on_top)
        .skip_taskbar(true)
        .shadow(false)
        .build()?;
    crate::webview_memory::install(&win);
    if let Err(error) = apply_window_placement(&win, &placement) { state.warn(&format!("restore companion bounds failed: {error}")); }
    // Rewrite any normalized/corrupted companion-window.json immediately so a healed
    // placement persists even if the app exits before the next move.
    save_window_bounds(&state.paths.companion_window_file, bounds, Some(&placement.physical));
    #[cfg(windows)]
    if let Err(error) = crate::window_icon::set_window_icons(&win) { state.warn(&format!("set companion icons failed: {error}")); }
    #[cfg(windows)]
    if state.companion_capture_excluded() {
        crate::companion_window::apply_window_capture_excluded(&win, true);
    }
    if let Some(bounds) = webview_bounds(&win) {
        let _ = win.emit("aics:window-bounds", bounds);
    }
    crate::companion_window::configured(app);
    crate::webview_memory::refresh(&win);
    crate::chat_dock::attach_owner(app);
    Ok(())
}

/// 悬浮对白（/companion-chat）：懒创建、透明背景，无 Live2D（严格 CSP）。
/// 与 atelier 一样不能在主线程 IPC 回调内同步创建（WebView2 需要消息泵），
/// 放 tokio 线程执行。
pub fn open_companion_chat(app: &AppHandle, gateway_url: &str) {
    if crate::maintenance::active(app) { return; }
    if let Some(w) = app.get_webview_window("companion-chat") {
        show_companion_chat(app, &w);
        // Hiding preserves the WebView, its draft, and the reader's scroll position.
        return;
    }
    let state = app.state::<AppState>();
    let placement = companion_chat_bounds(app, &state);
    if gateway_url.is_empty() && !crate::ui_entry::bundled(app) { return; }
    let source = match crate::ui_entry::source(app, gateway_url, "/companion-chat") { Ok(source) => source, Err(_) => return };
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        static OPEN_CHAT: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _open = OPEN_CHAT.recover_lock();
        if crate::maintenance::active(&app) { return; }
        if let Some(window) = app.get_webview_window("companion-chat") {
            show_companion_chat(&app, &window);
            return;
        }
        let state = app.state::<AppState>();
        // CompanionView still owns the single chat writer; create the hidden
        // companion window before revealing companion-chat so commands never
        // drop/timeout and dock ownership attaches without a delayed snap.
        if app.get_webview_window("companion").is_none() {
            if let Err(error) = create_companion_window(&app, &state.gateway_url()) {
                state.error(&format!("open companion-chat: start companion writer failed: {error}"));
            }
        }
        let bounds = &placement.logical;
        let always_on_top = state.preferences.recover_lock().always_on_top;
        save_window_bounds(&state.paths.companion_chat_window_file, bounds, Some(&placement.physical));
        match webview_builder(&app, "companion-chat", source)
            .title(crate::i18n::companion_chat_title())
            .zoom_hotkeys_enabled(false)
            .inner_size(bounds.width as f64, bounds.height as f64)
            .position(bounds.x as f64, bounds.y as f64)
            .min_inner_size(320.0_f64.min(bounds.width as f64), 120.0_f64.min(bounds.height as f64))
            .transparent(true)
            .resizable(false)
            .maximizable(false)
            .always_on_top(always_on_top)
            .skip_taskbar(true)
            .shadow(false)
            .build()
        {
            Ok(win) => {
                state.info("open companion-chat: window built");
                crate::webview_memory::install(&win);
                crate::chat_dock::attach_owner(&app);
                if let Err(error) = apply_window_placement(&win, &placement) { state.warn(&format!("restore companion-chat bounds failed: {error}")); }
                #[cfg(windows)]
                if let Err(error) = crate::window_icon::set_window_icons(&win) { state.warn(&format!("set companion-chat icons failed: {error}")); }
                #[cfg(windows)]
                if state.companion_capture_excluded() {
                    crate::companion_window::apply_window_capture_excluded(&win, true);
                }
                crate::window_presentation::restore_zoom(&win);
                show_companion_chat(&app, &win);
            }
            Err(e) => state.error(&format!("open companion-chat: window build failed: {e}")),
        }
    });
}

fn show_companion_chat(app: &AppHandle, window: &tauri::WebviewWindow) {
    let isolated = crate::ui_entry::isolated_hidden();
    if !isolated {
        let _ = window.unminimize();
        let _ = window.show();
    }
    crate::chat_dock::follow(app);
    if !isolated { let _ = window.set_focus(); }
    let visible = window.is_visible().unwrap_or(false);
    crate::webview_memory::visibility(window, visible);
    let _ = app.emit("aics:chat-visibility", visible);
    if (visible || isolated) && app.get_webview_window("companion").is_none() {
        let app = app.clone();
        tauri::async_runtime::spawn_blocking(move || {
            if crate::maintenance::active(&app) || app.state::<AppState>().quitting.load(Ordering::Acquire) {
                return;
            }
            let state = app.state::<AppState>();
            if let Err(error) = create_companion_window(&app, &state.gateway_url()) {
                state.error(&format!("open companion-chat: start companion writer failed: {error}"));
            }
        });
    }
}

pub fn toggle_companion_chat(app: &AppHandle, gateway_url: &str) {
    if let Some(w) = app.get_webview_window("companion-chat") {
        if w.is_visible().unwrap_or(false) {
            hide_companion_chat(app);
        } else {
            open_companion_chat(app, gateway_url);
        }
        return;
    }
    open_companion_chat(app, gateway_url);
}

/// 聊天窗 ×：直接 hide（不走 window.close → CloseRequested → prevent/hide
/// 链路），保证 WebView2 内容不被卸载，再次打开不会空白。
pub fn hide_companion_chat(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("companion-chat") {
        if w.is_visible().unwrap_or(false) {
            crate::window_persistence::closing(app, "companion-chat");
            if w.hide().is_ok() {
                let _ = app.emit("aics:chat-visibility", false);
                crate::webview_memory::visibility(&w, false);
            }
        }
    }
}

fn webview_bounds(w: &tauri::WebviewWindow) -> Option<WindowBounds> {
    let p = w.inner_position().ok()?;
    let s = w.inner_size().ok()?;
    Some(WindowBounds { x: p.x as i64, y: p.y as i64, width: s.width as i64, height: s.height as i64 })
}

pub(crate) fn persisted_webview_bounds(w: &tauri::WebviewWindow) -> Option<(WindowBounds, WindowBounds)> {
    let physical = webview_bounds(w)?;
    let scale_factor = w.scale_factor().ok()?;
    Some((physical_to_logical_bounds(&physical, scale_factor), physical))
}

pub fn companion_window_bounds(app: &AppHandle) -> Option<WindowBounds> {
    app.get_webview_window("companion").and_then(|w| webview_bounds(&w))
}

pub fn gateway_env(paths: &DesktopPaths, is_packaged: bool, workspace_root: Option<&str>) -> Vec<(String, String)> {
    let ai_workspace = workspace_root.filter(|value| !value.trim().is_empty()).map(String::from)
        .or_else(|| (!is_packaged).then(|| std::env::var("AI_WORKSPACE_ROOT").ok().filter(|value| !value.trim().is_empty())).flatten())
        .or_else(|| (is_packaged && crate::ui_entry::isolated_profile().is_none())
            .then(|| crate::bridge::provision_default_non_system_workspace(paths))
            .flatten())
        .unwrap_or_else(|| {
            let default_ai = paths.config_root.join("AI");
            let _ = std::fs::create_dir_all(&default_ai);
            default_ai.to_string_lossy().to_string()
        });
    let ai_workspace_path = std::path::PathBuf::from(&ai_workspace);
    let mut env = vec![
        ("AICS_APP_ROOT".into(), paths.app_root.to_string_lossy().to_string()),
        ("AICS_ASSETS_ROOT".into(), paths.assets_root.to_string_lossy().to_string()),
        ("AICS_TOOLS_ROOT".into(), paths.tools_root.to_string_lossy().to_string()),
        ("AICS_RUNTIME_ROOT".into(), paths.runtime_root.to_string_lossy().to_string()),
        ("AICS_DESKTOP_CONFIG_ROOT".into(), paths.config_root.to_string_lossy().to_string()),
        ("AICS_DESKTOP_SOURCE_PROFILE_ID".into(), paths.source_profile_id.clone()),
        ("AICS_SCRIPTS_ROOT".into(), paths.app_root.join("scripts").to_string_lossy().to_string()),
        ("AI_WORKSPACE_ROOT".into(), ai_workspace),
        ("AICS_OUTPUTS_ROOT".into(), ai_workspace_path.join("outputs").to_string_lossy().to_string()),
        ("AICS_MEDIA_PACKS_ROOT".into(), ai_workspace_path.join("media-packs").to_string_lossy().to_string()),
        ("AICS_CACHE_ROOT".into(), ai_workspace_path.join("cache").to_string_lossy().to_string()),
        ("AICS_SDCPP_TMP_ROOT".into(), ai_workspace_path.join("tmp").join("sdcpp").to_string_lossy().to_string()),
    ];
    if is_packaged {
        env.push(("AICS_DESKTOP_PACKAGED".into(), "1".into()));
        if let Some(engine) = paths.gateway_executable.parent().filter(|dir| dir.ends_with("Engine")) {
            env.push(("AICS_VIPS_DYLIB_PATH".into(), engine.join("native/libvips-42.dll").to_string_lossy().into_owned()));
        }
    }
    if paths.gateway_port_file.exists() {
        env.push(("AICS_DESKTOP_PRESERVE_ORIGIN".into(), "1".into()));
    }
    env
}

#[path = "gateway_origin.rs"]
pub(crate) mod gateway_origin;
use gateway_origin::{Endpoint, LoopbackOrigin};

pub fn is_gateway_navigation(app: &AppHandle, url: &tauri::Url) -> bool {
    if crate::ui_entry::bundled(app) && crate::ui_entry::native_origin(url) { return true; }
    if !is_gateway_origin(app, url) { return false; }
    // A navigation fetches new executable content, so re-prove the live server.
    app.try_state::<crate::gateway::GatewaySupervisor>().map(|gateway| gateway.is_healthy()).unwrap_or(false)
}

pub fn is_gateway_origin(app: &AppHandle, url: &tauri::Url) -> bool {
    let Some(state) = app.try_state::<AppState>() else { return false; };
    // Retain capabilities for an already loaded trusted document while the
    // runtime reconnects. Every new navigation still verifies fresh identity.
    if state.bundled_ui && crate::ui_entry::native_origin(url) { return true; }
    let Some(origin) = LoopbackOrigin::from_url(url) else { return false; };
    let matches = state.gateway_endpoint.recover_lock().origin == Some(origin);
    matches
}

/// Static capabilities grant no remote origin. Add only the proven startup origin.
pub fn authorize_gateway_origin(app: &AppHandle, url: &str) -> Result<(), String> {
    let parsed = tauri::Url::parse(url).map_err(|e| e.to_string())?;
    let origin = LoopbackOrigin::from_url(&parsed).ok_or("Untrusted gateway origin")?;
    let state = app.state::<AppState>();
    let current = state.gateway_endpoint.recover_lock().origin;
    if current == Some(origin) { return Ok(()); }
    if current.is_some() && !state.bundled_ui {
        return Err("Gateway origin changed; restart the desktop before granting privileges".into());
    }
    for template in [
        include_str!("../capabilities/default.json"),
        include_str!("../capabilities/companion-live2d.json"),
        include_str!("../capabilities/companion-dialogue.json"),
        include_str!("../capabilities/atelier-recovery.json"),
        include_str!("../capabilities/atelier-shell.json"),
        include_str!("../capabilities/clipboard-awareness.json"),
    ] {
        let mut capability: serde_json::Value = serde_json::from_str(template).map_err(|e| e.to_string())?;
        capability["identifier"] = serde_json::json!(format!("{}-{}", capability["identifier"].as_str().unwrap(), origin.0));
        capability["remote"] = serde_json::json!({ "urls": [format!("{}/*", parsed.origin().ascii_serialization())] });
        app.add_capability(serde_json::to_string(&capability).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    }
    *state.gateway_endpoint.recover_lock() = Endpoint { url: url.to_owned(), origin: Some(origin) };
    Ok(())
}
