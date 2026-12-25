//! Native WebView zoom belongs to reading windows only. The Companion's separate
//! Live2D overlay has a different coordinate contract and cannot use this bridge.
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use serde::Serialize;
use tauri::{Manager, WebviewWindow};

use crate::state::AppState;
use crate::window_state::{bounded_window_zoom, load_window_presentation, save_window_presentation};

static DARK_THEME: AtomicBool = AtomicBool::new(true);

pub fn is_dark_theme() -> bool {
    DARK_THEME.load(Ordering::Acquire)
}

pub fn set_dark_theme(dark: bool) {
    DARK_THEME.store(dark, Ordering::Release);
}

#[derive(Serialize)]
pub struct WindowBackdropReply {
    pub supported: bool,
    pub active: bool,
}

#[cfg(windows)]
fn apply_atelier_chrome(window: &WebviewWindow, mode: &str, dark: bool) -> WindowBackdropReply {
    use std::mem::size_of;
    use webview2_com::Microsoft::Web::WebView2::Win32::{COREWEBVIEW2_COLOR, ICoreWebView2Controller2};
    use windows_core::Interface;
    use windows_sys::Win32::{
        Foundation::HWND,
        Graphics::Dwm::{
            DwmExtendFrameIntoClientArea, DwmSetWindowAttribute,
            DWMSBT_MAINWINDOW, DWMSBT_NONE, DWMWA_SYSTEMBACKDROP_TYPE,
            DWMWA_USE_IMMERSIVE_DARK_MODE, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND,
        },
        UI::Controls::MARGINS,
    };

    let Ok(raw_hwnd) = window.hwnd() else {
        return WindowBackdropReply { supported: false, active: false };
    };
    let hwnd = raw_hwnd.0 as HWND;
    let use_dark: i32 = if dark { 1 } else { 0 };
    let corner: i32 = DWMWCP_ROUND;
    unsafe {
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_USE_IMMERSIVE_DARK_MODE as u32,
            (&use_dark as *const i32).cast(),
            size_of::<i32>() as u32,
        );
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_WINDOW_CORNER_PREFERENCE as u32,
            (&corner as *const i32).cast(),
            size_of::<i32>() as u32,
        );
    }

    let enable_mica = mode == "mica";
    let backdrop: i32 = if enable_mica { DWMSBT_MAINWINDOW } else { DWMSBT_NONE };
    let hr = unsafe {
        DwmSetWindowAttribute(
            hwnd,
            DWMWA_SYSTEMBACKDROP_TYPE as u32,
            (&backdrop as *const i32).cast(),
            size_of::<i32>() as u32,
        )
    };
    if hr < 0 {
        return WindowBackdropReply { supported: false, active: false };
    }

    let margins = if enable_mica {
        MARGINS { cxLeftWidth: -1, cxRightWidth: -1, cyTopHeight: -1, cyBottomHeight: -1 }
    } else {
        MARGINS { cxLeftWidth: 0, cxRightWidth: 0, cyTopHeight: 0, cyBottomHeight: 0 }
    };
    let _ = unsafe { DwmExtendFrameIntoClientArea(hwnd, &margins) };

    let bg = if enable_mica {
        COREWEBVIEW2_COLOR { A: 0, R: 0, G: 0, B: 0 }
    } else if dark {
        COREWEBVIEW2_COLOR { A: 255, R: 16, G: 20, B: 31 }
    } else {
        COREWEBVIEW2_COLOR { A: 255, R: 245, G: 242, B: 238 }
    };
    let _ = window.with_webview(move |view| {
        if let Ok(controller2) = view.controller().cast::<ICoreWebView2Controller2>() {
            let _ = unsafe { controller2.SetDefaultBackgroundColor(bg) };
        }
    });

    WindowBackdropReply { supported: true, active: enable_mica }
}

/// Apply native Windows 11 rounded corners on creation without overriding initial WebView2 paint color.
pub fn init_window_chrome(window: &WebviewWindow) {
    if window.label() != "atelier" { return; }
    #[cfg(windows)]
    {
        use std::mem::size_of;
        use windows_sys::Win32::{
            Foundation::HWND,
            Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND},
        };
        if let Ok(raw_hwnd) = window.hwnd() {
            let corner: i32 = DWMWCP_ROUND;
            unsafe {
                let _ = DwmSetWindowAttribute(
                    raw_hwnd.0 as HWND,
                    DWMWA_WINDOW_CORNER_PREFERENCE as u32,
                    (&corner as *const i32).cast(),
                    size_of::<i32>() as u32,
                );
            }
        }
    }
}

#[tauri::command]
pub fn window_backdrop_set(window: WebviewWindow, mode: String, dark: bool) -> Result<WindowBackdropReply, String> {
    if window.label() != "atelier" {
        return Ok(WindowBackdropReply { supported: false, active: false });
    }
    if mode != "mica" && mode != "none" {
        return Err("WINDOW_BACKDROP_INVALID: expected 'mica' or 'none'".into());
    }
    if DARK_THEME.swap(dark, Ordering::AcqRel) != dark {
        crate::tray::refresh_tray_menu(window.app_handle());
    }
    #[cfg(windows)]
    {
        Ok(apply_atelier_chrome(&window, &mode, dark))
    }
    #[cfg(not(windows))]
    {
        let _ = dark;
        Ok(WindowBackdropReply { supported: false, active: false })
    }
}

fn presentation_file(window: &WebviewWindow) -> Result<PathBuf, String> {
    let state = window.state::<AppState>();
    match window.label() {
        "atelier" => Ok(state.paths.atelier_window_file.clone()),
        "companion-chat" => Ok(state.paths.companion_chat_window_file.clone()),
        _ => Err("WINDOW_ZOOM_UNSUPPORTED: only atelier and companion-chat support page zoom".into()),
    }
}

pub fn restore_zoom(window: &WebviewWindow) {
    let Ok(file) = presentation_file(window) else { return };
    let zoom = load_window_presentation(&file).zoom;
    if let Err(error) = window.set_zoom(zoom) {
        window.state::<AppState>().warn(&format!("restore {} zoom failed: {error}", window.label()));
    }
}

#[tauri::command]
pub fn window_zoom_get(window: WebviewWindow) -> Result<f64, String> {
    let file = presentation_file(&window)?;
    Ok(load_window_presentation(&file).zoom)
}

#[tauri::command]
pub fn window_zoom_set(window: WebviewWindow, value: f64) -> Result<f64, String> {
    let file = presentation_file(&window)?;
    if !value.is_finite() { return Err("WINDOW_ZOOM_INVALID: expected a finite scale".into()); }
    let zoom = bounded_window_zoom(value);
    let previous = load_window_presentation(&file).zoom;
    window.set_zoom(zoom).map_err(|error| format!("WINDOW_ZOOM_FAILED: {error}"))?;
    if !save_window_presentation(&file, Some(zoom), None) {
        let _ = window.set_zoom(previous);
        return Err("WINDOW_ZOOM_PERSIST_FAILED: could not save the window preference".into());
    }
    Ok(zoom)
}
