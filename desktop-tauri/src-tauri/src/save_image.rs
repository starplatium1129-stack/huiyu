use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Deserialize;
use std::collections::hash_map::RandomState;
use std::collections::HashMap;
use std::fs::OpenOptions;
use std::hash::{BuildHasher, Hasher};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{
    ipc::{InvokeBody, Request},
    AppHandle,
};
use tauri_plugin_dialog::DialogExt;

const EXPORT_SESSION_TTL: Duration = Duration::from_secs(30 * 60);
const MAX_EXPORT_SESSIONS: usize = 8;

struct ExportSession {
    dir: PathBuf,
    expires: Instant,
}

static EXPORT_SESSIONS: LazyLock<Mutex<HashMap<String, ExportSession>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static EXPORT_TOKEN_COUNTER: AtomicU64 = AtomicU64::new(1);

fn next_export_token() -> String {
    let seq = EXPORT_TOKEN_COUNTER.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos() as u64);
    let mut h1 = RandomState::new().build_hasher();
    h1.write_u64(seq);
    h1.write_u64(nanos);
    let mut h2 = RandomState::new().build_hasher();
    h2.write_u64(h1.finish());
    h2.write_u32(std::process::id());
    format!("{:016x}{:016x}", h1.finish(), h2.finish())
}

fn decode_utf8_header(request: &Request<'_>, name: &str) -> Result<Option<String>, String> {
    request
        .headers()
        .get(name)
        .map(|encoded| {
            let bytes = STANDARD
                .decode(encoded.as_bytes())
                .map_err(|e| e.to_string())?;
            String::from_utf8(bytes).map_err(|e| e.to_string())
        })
        .transpose()
}

fn is_windows_reserved_stem(stem: &str) -> bool {
    let upper = stem.to_ascii_uppercase();
    matches!(
        upper.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

fn sanitize_export_file_name(raw: &str) -> (String, String) {
    let last_segment = raw
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .trim();
    let cleaned: String = last_segment
        .chars()
        .map(|ch| {
            if ch.is_control() || matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') {
                '_'
            } else {
                ch
            }
        })
        .collect();
    let cleaned = cleaned.trim_matches(|c: char| c == ' ' || c == '.');
    let (raw_stem, raw_ext) = match cleaned.rsplit_once('.') {
        Some((s, e)) if !s.is_empty() && !e.is_empty() => (s, e.to_ascii_lowercase()),
        _ => (cleaned, "png".to_string()),
    };
    let ext = match raw_ext.as_str() {
        "png" | "jpg" | "jpeg" | "webp" | "gif" | "avif" => raw_ext,
        _ => "png".to_string(),
    };
    let mut stem: String = raw_stem
        .trim_matches(|c: char| c == ' ' || c == '.')
        .chars()
        .take(120)
        .collect();
    if stem.is_empty() || stem == "." || stem == ".." || is_windows_reserved_stem(&stem) {
        stem = if stem.is_empty() || stem == "." || stem == ".." {
            "artwork".to_string()
        } else {
            format!("artwork_{stem}")
        };
    }
    (stem, ext)
}

fn write_unique_file(dir: &Path, raw_name: &str, data: &[u8]) -> Result<PathBuf, String> {
    let (stem, ext) = sanitize_export_file_name(raw_name);
    for attempt in 0u32..1000 {
        let candidate_name = if attempt == 0 {
            format!("{stem}.{ext}")
        } else {
            format!("{stem} ({}).{ext}", attempt + 1)
        };
        let path = dir.join(&candidate_name);
        match OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(mut file) => {
                file.write_all(data).map_err(|e| e.to_string())?;
                return Ok(path);
            }
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(err.to_string()),
        }
    }
    Err("目标目录内同名文件过多，请更换导出目录".into())
}

/// 顶层原始字节避免把图片展开为 JSON 数字数组；文件名仅占用一个 UTF-8 编码头。
#[tauri::command]
pub async fn save_image(app: AppHandle, request: Request<'_>) -> Result<serde_json::Value, String> {
    let data = match request.body() {
        InvokeBody::Raw(data) => data.clone(),
        // Tauri 的 postMessage 回退将同一顶层 Uint8Array 转成 JSON 数组。
        InvokeBody::Json(data) => Vec::<u8>::deserialize(data).map_err(|e| e.to_string())?,
    };
    let default_name = decode_utf8_header(&request, "x-aics-image-name")?
        .unwrap_or_else(|| "image.png".into());
    let saved = tauri::async_runtime::spawn_blocking(move || {
        let file_path = app
            .dialog()
            .file()
            .set_file_name(&default_name)
            .blocking_save_file();
        match file_path {
            Some(path) => match path.into_path() {
                Ok(path) => match std::fs::write(&path, data) {
                    Ok(_) => {
                        serde_json::json!({ "saved": true, "filePath": path.to_string_lossy() })
                    }
                    Err(e) => serde_json::json!({ "saved": false, "error": e.to_string() }),
                },
                Err(e) => serde_json::json!({ "saved": false, "error": e.to_string() }),
            },
            None => serde_json::json!({ "saved": false }),
        }
    })
    .await;
    Ok(saved.unwrap_or_else(|e| serde_json::json!({ "saved": false, "error": e.to_string() })))
}

#[tauri::command]
pub async fn pick_export_directory(app: AppHandle) -> Result<serde_json::Value, String> {
    let picked = tauri::async_runtime::spawn_blocking(move || {
        let Some(folder) = app.dialog().file().blocking_pick_folder() else {
            return serde_json::json!({ "picked": false });
        };
        let path = match folder.into_path() {
            Ok(path) => path,
            Err(e) => return serde_json::json!({ "picked": false, "error": e.to_string() }),
        };
        if !path.is_dir() {
            return serde_json::json!({ "picked": false, "error": "所选路径不是有效文件夹" });
        }
        let token = next_export_token();
        let now = Instant::now();
        let dir_display = path.to_string_lossy().into_owned();
        if let Ok(mut sessions) = EXPORT_SESSIONS.lock() {
            sessions.retain(|_, session| session.expires > now);
            while sessions.len() >= MAX_EXPORT_SESSIONS {
                let oldest = sessions
                    .iter()
                    .min_by_key(|(_, session)| session.expires)
                    .map(|(k, _)| k.clone());
                if let Some(key) = oldest {
                    sessions.remove(&key);
                } else {
                    break;
                }
            }
            sessions.insert(
                token.clone(),
                ExportSession {
                    dir: path,
                    expires: now + EXPORT_SESSION_TTL,
                },
            );
        }
        serde_json::json!({ "picked": true, "token": token, "dirPath": dir_display })
    })
    .await;
    Ok(picked.unwrap_or_else(|e| serde_json::json!({ "picked": false, "error": e.to_string() })))
}

#[tauri::command]
pub async fn save_image_to_export_dir(request: Request<'_>) -> Result<serde_json::Value, String> {
    let data = match request.body() {
        InvokeBody::Raw(data) => data.clone(),
        InvokeBody::Json(data) => Vec::<u8>::deserialize(data).map_err(|e| e.to_string())?,
    };
    let token = decode_utf8_header(&request, "x-aics-export-token")?
        .unwrap_or_default();
    if token.is_empty() {
        return Ok(serde_json::json!({ "saved": false, "error": "缺少导出目录授权凭证" }));
    }
    let dir = {
        let now = Instant::now();
        let mut sessions = EXPORT_SESSIONS
            .lock()
            .map_err(|_| "导出会话状态不可用".to_string())?;
        sessions.retain(|_, session| session.expires > now);
        sessions.get(&token).map(|session| session.dir.clone())
    };
    let Some(dir) = dir else {
        return Ok(serde_json::json!({ "saved": false, "error": "导出目录授权已过期，请重新选择文件夹" }));
    };
    let file_name = decode_utf8_header(&request, "x-aics-image-name")?
        .unwrap_or_else(|| "artwork.png".into());
    let result = tauri::async_runtime::spawn_blocking(move || match write_unique_file(&dir, &file_name, &data) {
        Ok(path) => serde_json::json!({ "saved": true, "filePath": path.to_string_lossy() }),
        Err(error) => serde_json::json!({ "saved": false, "error": error }),
    })
    .await;
    Ok(result.unwrap_or_else(|e| serde_json::json!({ "saved": false, "error": e.to_string() })))
}

#[tauri::command]
pub fn finish_export_directory(token: String) {
    if let Ok(mut sessions) = EXPORT_SESSIONS.lock() {
        sessions.remove(&token);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_blocks_path_traversal_and_unsafe_extensions() {
        assert_eq!(sanitize_export_file_name("../../evil.exe"), ("evil".into(), "png".into()));
        assert_eq!(sanitize_export_file_name("sub\\dir\\CON.jpg"), ("artwork_CON".into(), "jpg".into()));
        assert_eq!(sanitize_export_file_name("..."), ("artwork".into(), "png".into()));
        assert_eq!(sanitize_export_file_name("夏目_2026.webp"), ("夏目_2026".into(), "webp".into()));
    }

    #[test]
    fn write_unique_file_deduplicates_without_overwriting() {
        let dir = std::env::temp_dir().join(format!("huiyu-export-test-{}", next_export_token()));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let first = write_unique_file(&dir, "demo.png", b"a").expect("first write");
        let second = write_unique_file(&dir, "demo.png", b"b").expect("second write");
        assert_eq!(first.file_name().and_then(|s| s.to_str()), Some("demo.png"));
        assert_eq!(second.file_name().and_then(|s| s.to_str()), Some("demo (2).png"));
        assert_eq!(std::fs::read(&first).unwrap(), b"a");
        assert_eq!(std::fs::read(&second).unwrap(), b"b");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
