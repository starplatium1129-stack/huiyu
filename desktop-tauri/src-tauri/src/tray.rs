use crate::mutex::RecoverMutex;
use serde::Serialize;
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Mutex,
};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindow};
use tauri_plugin_opener::OpenerExt;

use crate::state::AppState;

const TRAY_MENU_LABEL: &str = "tray-menu";
const TRAY_MENU_PATH: &str = "/tray-menu.html";
const TRAY_MENU_LOGICAL_WIDTH: f64 = 258.0;
const TRAY_MENU_LOGICAL_HEIGHT: f64 = 318.0;
const TRAY_MENU_SHADOW_PAD: f64 = 12.0;
const TRAY_MENU_EDGE_MARGIN: f64 = 4.0;
const BLUR_GRACE_MS: u64 = 160;

const ACTION_OPEN_ATELIER: &str = "open_atelier";
const ACTION_OPEN_CHAT: &str = "open_chat";
const ACTION_SHOW_COMPANION: &str = "show_companion";
const ACTION_OPEN_WORKSPACE: &str = "open_workspace";
const ACTION_CHECK_UPDATES: &str = "check_updates";
const ACTION_QUIT: &str = "quit";

const TRAY_ICON_PNG: &[u8] = include_bytes!("../icons/icon-32.png");

static SHOWN_AT_MS: AtomicU64 = AtomicU64::new(0);
static BUILD_LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrayMenuItemState {
    id: &'static str,
    label: &'static str,
    group: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    emphasis: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    active: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    badge: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    disabled: Option<bool>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrayMenuSnapshot {
    brand: &'static str,
    version: String,
    menu_label: &'static str,
    locale: &'static str,
    dark: bool,
    items: Vec<TrayMenuItemState>,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

pub fn command(name: &str) -> bool {
    matches!(name, "tray_menu_state" | "tray_menu_action" | "tray_menu_hide")
}

pub fn trusted(window: &tauri::Webview<tauri::Wry>) -> bool {
    window.label() == TRAY_MENU_LABEL
        && window
            .url()
            .is_ok_and(|url| crate::ui_entry::native_origin(&url) && url.path() == TRAY_MENU_PATH)
}

pub fn create_tray(app: &AppHandle) -> tauri::Result<TrayIcon> {
    let image = image::load_from_memory(TRAY_ICON_PNG).expect("tray icon must decode");
    let rgba = image.to_rgba8();
    let icon = tauri::image::Image::new(rgba.as_raw().as_slice(), rgba.width(), rgba.height());
    let tray = TrayIconBuilder::with_id("main")
        .icon(icon)
        .tooltip(crate::i18n::tray_tooltip())
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, event| match event {
            TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } => {
                hide_tray_menu(tray.app_handle());
                crate::desktop_shell::tray_click(tray.app_handle());
            }
            TrayIconEvent::Click {
                button: MouseButton::Right,
                button_state: MouseButtonState::Up,
                position,
                ..
            } => {
                toggle_tray_menu(tray.app_handle(), position);
            }
            _ => {}
        })
        .build(app)?;

    if crate::ui_entry::isolated_profile().is_none() {
        prewarm_tray_menu(app);
    }
    Ok(tray)
}

fn prewarm_tray_menu(app: &AppHandle) {
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(280)).await;
        if handle
            .try_state::<AppState>()
            .is_some_and(|state| state.quitting.load(Ordering::Acquire))
        {
            return;
        }
        let worker = handle.clone();
        let _ = tauri::async_runtime::spawn_blocking(move || {
            let _ = ensure_tray_menu_window(&worker);
        })
        .await;
    });
}

fn ensure_tray_menu_window(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    let _guard = BUILD_LOCK.recover_lock();
    if let Some(window) = app.get_webview_window(TRAY_MENU_LABEL) {
        return Ok(window);
    }
    let mut builder = tauri::WebviewWindowBuilder::new(
        app,
        TRAY_MENU_LABEL,
        WebviewUrl::App("tray-menu.html".into()),
    )
    .title("HUIYU Tray")
    .inner_size(TRAY_MENU_LOGICAL_WIDTH, TRAY_MENU_LOGICAL_HEIGHT)
    .decorations(false)
    .transparent(true)
    .background_color(tauri::window::Color(0, 0, 0, 0))
    .shadow(false)
    .skip_taskbar(true)
    .resizable(false)
    .maximizable(false)
    .minimizable(false)
    .always_on_top(true)
    .visible(false)
    .focused(false)
    .zoom_hotkeys_enabled(false)
    .on_navigation(|url| crate::ui_entry::native_origin(url) && url.path() == TRAY_MENU_PATH);

    if let Some(profile) = crate::ui_entry::isolated_profile() {
        builder = builder.data_directory(profile);
    }

    let window = builder.build()?;
    let handle = app.clone();
    window.on_window_event(move |event| match event {
        tauri::WindowEvent::Focused(false) => {
            if now_ms().saturating_sub(SHOWN_AT_MS.load(Ordering::Acquire)) >= BLUR_GRACE_MS {
                hide_tray_menu(&handle);
            }
        }
        tauri::WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            hide_tray_menu(&handle);
        }
        _ => {}
    });
    Ok(window)
}

fn popup_position(
    app: &AppHandle,
    click: PhysicalPosition<f64>,
    window: &WebviewWindow,
) -> (PhysicalPosition<i32>, PhysicalSize<u32>) {
    let px = click.x.round() as i32;
    let py = click.y.round() as i32;

    let monitor = app
        .available_monitors()
        .ok()
        .and_then(|monitors| {
            monitors
                .iter()
                .find(|m| {
                    let pos = m.position();
                    let size = m.size();
                    px >= pos.x
                        && px < pos.x + size.width as i32
                        && py >= pos.y
                        && py < pos.y + size.height as i32
                })
                .cloned()
                .or_else(|| monitors.into_iter().next())
        })
        .or_else(|| window.primary_monitor().ok().flatten());

    let scale = monitor
        .as_ref()
        .map(|m| m.scale_factor())
        .or_else(|| window.scale_factor().ok())
        .unwrap_or(1.0)
        .max(0.5);

    let win_w = (TRAY_MENU_LOGICAL_WIDTH * scale).round() as i32;
    let win_h = (TRAY_MENU_LOGICAL_HEIGHT * scale).round() as i32;
    let pad = (TRAY_MENU_SHADOW_PAD * scale).round() as i32;
    let margin = (TRAY_MENU_EDGE_MARGIN * scale).round() as i32;
    let size = PhysicalSize::new(win_w.max(1) as u32, win_h.max(1) as u32);

    let Some(monitor) = monitor else {
        return (PhysicalPosition::new(px - win_w / 2, py - win_h), size);
    };

    let work = monitor.work_area();
    let ax = work.position.x;
    let ay = work.position.y;
    let aw = work.size.width as i32;
    let ah = work.size.height as i32;

    let min_x = ax - pad + margin;
    let max_x = (ax + aw - win_w + pad - margin).max(min_x);
    let min_y = ay - pad + margin;
    let max_y = (ay + ah - win_h + pad - margin).max(min_y);

    let x = (px - win_w / 2).clamp(min_x, max_x);
    let y = if py >= ay + ah {
        // Bottom taskbar (most common on Windows)
        max_y
    } else if py < ay {
        // Top taskbar
        min_y
    } else {
        // Left/right taskbar or click inside work area
        (py - win_h + pad).clamp(min_y, max_y)
    };

    (PhysicalPosition::new(x, y), size)
}

fn present_tray_menu(app: &AppHandle, window: &WebviewWindow, click: PhysicalPosition<f64>) {
    let snapshot = build_snapshot(app);
    let (pos, size) = popup_position(app, click, window);
    let _ = window.set_size(size);
    let _ = window.set_position(pos);
    let _ = window.emit("aics:tray-menu-open", &snapshot);
    SHOWN_AT_MS.store(now_ms(), Ordering::Release);
    let _ = window.show();
    let _ = window.set_focus();
    #[cfg(windows)]
    if let Ok(hwnd) = window.hwnd() {
        unsafe {
            windows_sys::Win32::UI::WindowsAndMessaging::SetForegroundWindow(hwnd.0);
        }
    }
}

fn toggle_tray_menu(app: &AppHandle, click: PhysicalPosition<f64>) {
    if let Some(window) = app.get_webview_window(TRAY_MENU_LABEL) {
        if window.is_visible().unwrap_or(false)
            && now_ms().saturating_sub(SHOWN_AT_MS.load(Ordering::Acquire)) >= BLUR_GRACE_MS
        {
            hide_tray_menu(app);
            return;
        }
        present_tray_menu(app, &window, click);
        return;
    }

    // Fallback when user right-clicks before background prewarm finishes:
    // never construct a WebView synchronously on the tray event callback thread.
    let handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        match ensure_tray_menu_window(&handle) {
            Ok(window) => {
                let ui = handle.clone();
                let _ = handle.run_on_main_thread(move || {
                    present_tray_menu(&ui, &window, click);
                });
            }
            Err(error) => {
                if let Some(state) = handle.try_state::<AppState>() {
                    state.warn(&format!("tray menu window failed: {error}"));
                }
            }
        }
    });
}

pub fn hide_tray_menu(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(TRAY_MENU_LABEL) {
        if window.is_visible().unwrap_or(false) {
            let _ = window.hide();
        }
    }
}

pub fn refresh_tray_menu(app: &AppHandle) {
    if let Some(tray) = app.tray_by_id("main") {
        let _ = tray.set_tooltip(Some(crate::i18n::tray_tooltip()));
    }
    if let Some(window) = app.get_webview_window(TRAY_MENU_LABEL) {
        let _ = window.emit("aics:tray-menu-state", build_snapshot(app));
    }
}

fn build_snapshot(app: &AppHandle) -> TrayMenuSnapshot {
    use crate::i18n::tr;
    let state = app.state::<AppState>();
    let maintenance = crate::maintenance::active(app);
    let companion_open = state.companion_presentation.recover_lock().preparing()
        || app
            .get_webview_window("companion")
            .is_some_and(|w| w.is_visible().unwrap_or(false));

    let items = vec![
        TrayMenuItemState {
            id: ACTION_OPEN_ATELIER,
            label: tr("打开绘图画室", "Open Drawing Studio", "描画スタジオを開く"),
            group: "primary",
            emphasis: Some("primary"),
            active: None,
            badge: None,
            disabled: maintenance.then_some(true),
        },
        TrayMenuItemState {
            id: ACTION_OPEN_CHAT,
            label: tr("打开聊天", "Open Chat", "チャットを開く"),
            group: "primary",
            emphasis: None,
            active: None,
            badge: None,
            disabled: maintenance.then_some(true),
        },
        TrayMenuItemState {
            id: ACTION_SHOW_COMPANION,
            label: if companion_open {
                tr("隐藏桌面角色", "Hide Companion", "キャラを隠す")
            } else {
                tr("显示桌面角色", "Show Companion", "キャラを表示")
            },
            group: "primary",
            emphasis: None,
            active: Some(companion_open),
            badge: Some(if companion_open {
                tr("显示中", "On", "表示中")
            } else {
                tr("已隐藏", "Off", "非表示")
            }),
            disabled: maintenance.then_some(true),
        },
        TrayMenuItemState {
            id: ACTION_OPEN_WORKSPACE,
            label: tr("打开 AI 工作区", "Open AI Workspace", "AI ワークスペース"),
            group: "utility",
            emphasis: None,
            active: None,
            badge: None,
            disabled: maintenance.then_some(true),
        },
        TrayMenuItemState {
            id: ACTION_CHECK_UPDATES,
            label: tr("检查更新", "Check for Updates", "アップデート確認"),
            group: "utility",
            emphasis: None,
            active: None,
            badge: None,
            disabled: maintenance.then_some(true),
        },
        TrayMenuItemState {
            id: ACTION_QUIT,
            label: tr("退出绘遇", "Quit HUIYU", "HUIYU を終了"),
            group: "danger",
            emphasis: Some("danger"),
            active: None,
            badge: None,
            disabled: None,
        },
    ];

    TrayMenuSnapshot {
        brand: tr("绘遇 · HUIYU", "HUIYU Studio", "HUIYU"),
        version: format!("v{}", app.package_info().version),
        menu_label: tr("绘遇托盘菜单", "HUIYU Tray Menu", "HUIYU トレイメニュー"),
        locale: crate::i18n::ui_locale_code(),
        dark: crate::window_presentation::is_dark_theme(),
        items,
    }
}

#[tauri::command]
pub fn tray_menu_state(app: AppHandle) -> TrayMenuSnapshot {
    build_snapshot(&app)
}

#[tauri::command]
pub fn tray_menu_hide(app: AppHandle) {
    hide_tray_menu(&app);
}

#[tauri::command]
pub fn tray_menu_action(app: AppHandle, action: String) -> Result<(), String> {
    hide_tray_menu(&app);
    if crate::maintenance::active(&app) && action != ACTION_QUIT {
        return Ok(());
    }
    let state = app.state::<AppState>();
    match action.as_str() {
        ACTION_OPEN_ATELIER => {
            crate::desktop_shell::focus_atelier(&app);
        }
        ACTION_OPEN_CHAT => {
            let url = state.gateway_url();
            crate::main_shared::open_companion_chat(&app, &url);
        }
        ACTION_SHOW_COMPANION => {
            crate::main_shared::toggle_companion_visibility(&app);
        }
        ACTION_OPEN_WORKSPACE => {
            let root = state.workspace_root.recover_lock().clone();
            let root = if root.is_empty() {
                state
                    .paths
                    .config_root
                    .parent()
                    .unwrap_or(&state.paths.config_root)
                    .join("AI")
                    .to_string_lossy()
                    .to_string()
            } else {
                root
            };
            let _ = app.opener().open_path(root, None::<&str>);
        }
        ACTION_CHECK_UPDATES => {
            crate::desktop_shell::tray_action(&app, crate::desktop_shell::MenuAction::CheckUpdates);
        }
        ACTION_QUIT => {
            state.quitting.store(true, Ordering::Relaxed);
            state.log("info", "quit from tray");
            app.exit(0);
        }
        _ => return Err("Unsupported tray action".into()),
    }
    Ok(())
}
