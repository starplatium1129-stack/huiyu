use std::sync::atomic::{AtomicU8, Ordering};
use tauri::{AppHandle, Manager};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum UiLocale {
    #[default]
    ZhCn = 0,
    En = 1,
    Ja = 2,
}

impl UiLocale {
    pub fn from_code(code: &str) -> Self {
        match code.trim() {
            "en" | "en-US" | "en-GB" => Self::En,
            "ja" | "ja-JP" => Self::Ja,
            _ => Self::ZhCn,
        }
    }

    pub fn as_code(self) -> &'static str {
        match self {
            Self::ZhCn => "zh-CN",
            Self::En => "en",
            Self::Ja => "ja",
        }
    }
}

static CURRENT_LOCALE: AtomicU8 = AtomicU8::new(UiLocale::ZhCn as u8);

pub fn current_ui_locale() -> UiLocale {
    match CURRENT_LOCALE.load(Ordering::Acquire) {
        1 => UiLocale::En,
        2 => UiLocale::Ja,
        _ => UiLocale::ZhCn,
    }
}

pub fn set_ui_locale(code: &str) -> UiLocale {
    let locale = UiLocale::from_code(code);
    CURRENT_LOCALE.store(locale as u8, Ordering::Release);
    locale
}

pub fn ui_locale_code() -> &'static str {
    current_ui_locale().as_code()
}

pub fn tr(zh: &'static str, en: &'static str, ja: &'static str) -> &'static str {
    match current_ui_locale() {
        UiLocale::ZhCn => zh,
        UiLocale::En => en,
        UiLocale::Ja => ja,
    }
}

pub fn atelier_title() -> &'static str {
    tr("绘遇 · HUIYU", "HUIYU Studio", "HUIYU スタジオ")
}

pub fn companion_title() -> &'static str {
    tr("绘遇 Companion", "HUIYU Companion", "HUIYU コンパニオン")
}

pub fn companion_chat_title() -> &'static str {
    tr("绘遇对白", "HUIYU Chat", "HUIYU トーク")
}

pub fn resource_assistant_title() -> &'static str {
    tr("绘遇 · 资源安装助手", "HUIYU · Resource Installer", "HUIYU · リソースインストーラー")
}

pub fn tray_tooltip() -> &'static str {
    tr("绘遇 · 桌面陪伴", "HUIYU · Desktop Companion", "HUIYU · デスクトップコンパニオン")
}

/// Update the active native locale and refresh tray menu, tooltip, and open window titles.
pub fn apply_locale_to_shell(app: &AppHandle, code: &str) {
    let locale = set_ui_locale(code);
    let safe_code = locale.as_code();
    crate::tray::refresh_tray_menu(app);
    if let Some(window) = app.get_webview_window("atelier") {
        let _ = window.set_title(atelier_title());
    }
    if let Some(window) = app.get_webview_window("companion") {
        let _ = window.set_title(companion_title());
    }
    if let Some(window) = app.get_webview_window("companion-chat") {
        let _ = window.set_title(companion_chat_title());
    }
    if let Some(window) = app.get_webview_window("resource-assistant") {
        let _ = window.set_title(resource_assistant_title());
        let _ = window.eval(&format!(
            "window.__HUIYU_RESOURCE_LOCALE__='{safe_code}';window.dispatchEvent(new CustomEvent('huiyu:ui-locale',{{detail:'{safe_code}'}}));"
        ));
    }
}
