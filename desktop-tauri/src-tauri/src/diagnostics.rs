use crate::{bootstrap, mutex::RecoverMutex, paths::DesktopPaths, state::AppState};
use serde_json::{json, Value};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Manager, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

const LOG_BYTES: u64 = 128 * 1024;
const LOG_LINES: usize = 200;
static EXPORTING: AtomicBool = AtomicBool::new(false);

struct ExportGuard;
impl Drop for ExportGuard {
    fn drop(&mut self) { EXPORTING.store(false, Ordering::Release); }
}

#[tauri::command]
pub(crate) async fn desktop_export_diagnostics(window: WebviewWindow) -> Result<bool, String> {
    bootstrap::require_atelier(&window)?;
    request_export(window.app_handle().clone()).await
}

pub(crate) async fn request_export(app: AppHandle) -> Result<bool, String> {
    use crate::i18n::tr;
    if EXPORTING.swap(true, Ordering::AcqRel) { return Err(tr("已有诊断导出正在进行", "A diagnostic export is already in progress.", "診断パッケージのエクスポートがすでに進行中です。").into()); }
    let _guard = ExportGuard;
    let (send, receive) = tokio::sync::oneshot::channel();
    app.dialog().file()
        .set_title(tr("保存脱敏诊断包", "Save Sanitized Diagnostics Package", "匿名化済み診断パッケージを保存"))
        .set_file_name("huiyu-diagnostics.zip")
        .add_filter("ZIP", &["zip"])
        .save_file(move |path| { let _ = send.send(path); });
    let Some(path) = receive.await.map_err(|_| tr("无法打开诊断包保存窗口", "Unable to open the diagnostics save dialog.", "診断パッケージの保存ダイアログを開けません。"))? else { return Ok(false); };
    let path = path.into_path().map_err(|_| tr("无法使用选择的诊断包保存位置", "Unable to use the selected save location.", "選択した保存先を使用できません。"))?;
    let state = app.state::<AppState>();
    let paths = state.paths.clone();
    let preferences = state.preferences.recover_lock().clone();
    let version = app.package_info().version.to_string();
    let logger = state.log.clone();
    tauri::async_runtime::spawn_blocking(move || {
        logger.flush();
        let device = json!({
            "desktopVersion": version,
            "os": std::env::consts::OS,
            "architecture": std::env::consts::ARCH,
            "osBuild": windows_build(),
            "webView2": tauri::webview_version().ok().filter(|value| is_version(value)),
            "displayAdapters": display_adapters(),
            "gatewayProtocol": crate::gateway::DESKTOP_GATEWAY_PROTOCOL,
            "configuration": {
                "packaged": paths.is_packaged,
                "startupMode": preferences.startup_mode,
                "isolatedLive2dRenderer": crate::live2d_process::enabled(),
                "nativeLive2dPreference": preferences.live2d_enabled,
                "clipboardAwareness": preferences.clipboard_awareness,
            }
        });
        write_archive(&path, &paths, &device).map_err(|_| tr("无法写入诊断包，请检查保存位置与剩余空间", "Failed to write diagnostics archive. Check the location and free disk space.", "診断パッケージを書き込めませんでした。保存先と空き容量を確認してください。").to_owned())
    }).await.map_err(|_| tr("诊断包导出已中断", "Diagnostics export was interrupted.", "診断パッケージのエクスポートが中断されました。").to_owned())??;
    Ok(true)
}

fn is_version(value: &str) -> bool {
    !value.is_empty() && value.len() <= 32 && value.bytes().all(|byte| byte.is_ascii_digit() || byte == b'.')
}

fn windows_build() -> Option<[u32; 3]> {
    use windows_sys::Win32::System::SystemInformation::OSVERSIONINFOW;
    #[link(name = "ntdll")]
    extern "system" { fn RtlGetVersion(info: *mut OSVERSIONINFOW) -> i32; }
    let mut info: OSVERSIONINFOW = unsafe { std::mem::zeroed() };
    info.dwOSVersionInfoSize = std::mem::size_of_val(&info) as u32;
    (unsafe { RtlGetVersion(&mut info) } == 0).then_some([
        info.dwMajorVersion, info.dwMinorVersion, info.dwBuildNumber
    ])
}

fn display_adapters() -> Vec<Value> {
    use windows_sys::Win32::Graphics::Gdi::{EnumDisplayDevicesW, DISPLAY_DEVICEW};
    let mut adapters = Vec::new();
    for index in 0..16 {
        let mut device: DISPLAY_DEVICEW = unsafe { std::mem::zeroed() };
        device.cb = std::mem::size_of_val(&device) as u32;
        if unsafe { EnumDisplayDevicesW(std::ptr::null(), index, &mut device, 0) } == 0 { break; }
        let hardware = String::from_utf16_lossy(&device.DeviceID);
        let code = |prefix: &str| {
            let digits = hardware.split_once(prefix)?.1.get(..4)?;
            digits.bytes().all(|byte| byte.is_ascii_hexdigit()).then_some(digits)
        };
        if let (Some(vendor), Some(model)) = (code("VEN_"), code("DEV_")) {
            let id = json!({ "pciVendor": vendor, "pciDevice": model });
            if !adapters.contains(&id) { adapters.push(id); }
        }
    }
    adapters
}

fn write_archive(output: &Path, paths: &DesktopPaths, device: &Value) -> Result<(), Box<dyn std::error::Error>> {
    let parent = output.parent().ok_or("destination has no parent")?;
    let mut temporary = tempfile::NamedTempFile::new_in(parent)?;
    {
        let mut zip = zip::ZipWriter::new(temporary.as_file_mut());
        let options = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
        zip.start_file("environment.json", options)?;
        serde_json::to_writer_pretty(&mut zip, device)?;
        zip.start_file("desktop-events.log", options)?;
        for path in [paths.desktop_log.with_extension("log.1"), paths.desktop_log.clone()] {
            write_log(&mut zip, &path)?;
        }
        zip.start_file("gateway-events.log", options)?;
        write_log(&mut zip, &paths.runtime_root.join("logs/gateway.log"))?;
        zip.finish()?;
    }
    temporary.as_file().sync_all()?;
    temporary.persist(output)?;
    Ok(())
}

fn write_log(output: &mut impl Write, path: &Path) -> std::io::Result<()> {
    let Ok(mut file) = File::open(path) else { return Ok(()); };
    let bytes = file.metadata()?.len().min(LOG_BYTES);
    file.seek(SeekFrom::End(-(bytes as i64)))?;
    let mut buffer = Vec::with_capacity(bytes as usize);
    file.take(LOG_BYTES).read_to_end(&mut buffer)?;
    let contents = String::from_utf8_lossy(&buffer);
    let lines = contents.lines().rev().take(LOG_LINES).collect::<Vec<_>>();
    for line in lines.into_iter().rev() {
        let sanitized = sanitize_log_line(line);
        if !sanitized.is_empty() {
            writeln!(output, "{sanitized}")?;
        }
    }
    Ok(())
}

/// Preserve real timestamps, error codes, and diagnostic context while
/// redacting user filesystem paths and secrets/tokens.
fn sanitize_log_line(line: &str) -> String {
    const MAX_LINE_CHARS: usize = 320;
    let mut out = String::with_capacity(line.len().min(MAX_LINE_CHARS));
    let mut tokens = line.split_whitespace().peekable();
    while let Some(tok) = tokens.next() {
        if !out.is_empty() {
            out.push(' ');
        }
        let lower = tok.to_ascii_lowercase();
        if lower == "bearer" || lower == "authorization:" || lower == "x-huiyu-token:" {
            out.push_str(tok);
            if tokens.next().is_some() {
                out.push_str(" <redacted>");
            }
            continue;
        }
        if let Some(redacted) = redact_kv(tok) {
            out.push_str(&redacted);
        } else if looks_like_secret(tok) {
            out.push_str("<redacted>");
        } else if looks_like_path(tok) {
            out.push_str(&redact_path(tok));
        } else {
            out.push_str(tok);
        }
        if out.chars().count() >= MAX_LINE_CHARS {
            out = out.chars().take(MAX_LINE_CHARS).collect();
            out.push_str("...");
            break;
        }
    }
    out
}

fn redact_kv(token: &str) -> Option<String> {
    let (key, value) = token.split_once('=')?;
    let k = key.trim_start_matches(|c: char| !c.is_alphanumeric()).to_ascii_lowercase();
    let sensitive = ["token", "secret", "password", "passwd", "apikey", "api_key", "key", "auth", "cookie", "prompt"]
        .iter()
        .any(|s| k.contains(s));
    if sensitive && !value.is_empty() {
        Some(format!("{key}=<redacted>"))
    } else if looks_like_path(value) {
        Some(format!("{key}={}", redact_path(value)))
    } else {
        None
    }
}

fn looks_like_secret(token: &str) -> bool {
    let trimmed = token.trim_matches(|c: char| matches!(c, '"' | '\'' | ',' | ';' | ')' | '(' | '[' | ']'));
    if trimmed.starts_with("sk-") || trimmed.starts_with("ghp_") || trimmed.starts_with("Bearer ") {
        return true;
    }
    trimmed.len() >= 32 && trimmed.bytes().all(|b| b.is_ascii_hexdigit())
}

fn looks_like_path(token: &str) -> bool {
    let trimmed = token.trim_matches(|c: char| matches!(c, '"' | '\'' | ',' | ';' | ')' | '(' | '[' | ']'));
    let bytes = trimmed.as_bytes();
    let win_drive = bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && (bytes[2] == b'\\' || bytes[2] == b'/');
    win_drive
        || trimmed.starts_with("\\\\")
        || trimmed.starts_with("/Users/")
        || trimmed.starts_with("/home/")
        || trimmed.starts_with("/root/")
        || trimmed.starts_with("file://")
}

fn redact_path(token: &str) -> String {
    let trimmed = token.trim_matches(|c: char| matches!(c, '"' | '\'' | ',' | ';' | ')' | '(' | '[' | ']'));
    let leaf = trimmed
        .rsplit(['\\', '/'])
        .find(|seg| !seg.is_empty())
        .unwrap_or("file");
    let leaf = leaf.split(['?', '#']).next().unwrap_or(leaf);
    format!("<path>/{leaf}")
}
