//! Atomic local JSON persistence helpers for desktop shell state.
use serde::Serialize;
use std::path::Path;

pub fn write_json(file: &Path, value: &impl Serialize) -> Result<(), String> {
    use std::io::Write;
    use std::sync::atomic::{AtomicU64, Ordering};

    static SEQ: AtomicU64 = AtomicU64::new(0);
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    let temporary = file.with_extension(format!("{}.{}.tmp", std::process::id(), seq));
    let result = (|| -> Result<(), String> {
        let mut writer = std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&temporary)
            .map_err(|error| format!("JSON_WRITE_OPEN: {error}"))?;
        let payload =
            serde_json::to_string(value).map_err(|error| format!("JSON_SERIALIZE: {error}"))?;
        writer
            .write_all(payload.as_bytes())
            .map_err(|error| format!("JSON_WRITE: {error}"))?;
        writer
            .sync_all()
            .map_err(|error| format!("JSON_SYNC: {error}"))?;
        drop(writer);
        std::fs::rename(&temporary, file).map_err(|error| format!("JSON_RENAME: {error}"))
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    result
}
