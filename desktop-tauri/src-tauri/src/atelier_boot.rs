//! Non-authoritative first paint only. Never serialize a host/session response.
//! The gateway remains the only writer. A cold snapshot is taken directly from
//! committed settings (including WAL), not from a second preferences database.
use rusqlite::{params, Connection, OpenFlags};
use serde_json::{json, Value};
use std::{
    fs,
    io::Read,
    path::{Component, Path},
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

static READING: AtomicBool = AtomicBool::new(false);
const START_PAGES: &[&str] = &["/", "/prompt-builder", "/gallery", "/video-studio"];
const MAX_JSON: usize = 8192;
// A future storage migration must explicitly re-audit this narrow projection.
// Unknown or mid-upgrade schemas always use the gateway's normal startup.
const SETTINGS_SCHEMA: i64 = 9;
const MAX_SAFE_COUNTER: u64 = 9_007_199_254_740_991;

fn small_json(file: &Path) -> Option<Value> {
    let f = fs::File::open(file).ok()?;
    let stat = f.metadata().ok()?;
    if !stat.is_file() || stat.len() > MAX_JSON as u64 {
        return None;
    }
    let mut bytes = Vec::new();
    f.take(MAX_JSON as u64 + 1).read_to_end(&mut bytes).ok()?;
    (bytes.len() <= MAX_JSON)
        .then(|| serde_json::from_slice(&bytes).ok())
        .flatten()
}

fn plain_or_missing(p: &Path) -> bool {
    match fs::symlink_metadata(p) {
        Ok(stat) => {
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                if stat.file_attributes() & 0x400 != 0 {
                    return false;
                }
            }
            !stat.file_type().is_symlink()
        }
        Err(e) => e.kind() == std::io::ErrorKind::NotFound,
    }
}
fn safe_root(path: &Path) -> bool {
    path.is_absolute()
        && !path.components().any(|c| matches!(c, Component::ParentDir))
        && path.ancestors().all(plain_or_missing)
}

fn known<'a>(value: &Value, values: &'a [&'a str]) -> Option<&'a str> {
    values.iter().copied().find(|s| Some(*s) == value.as_str())
}
fn uuid_dir(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(i, b)| {
            if [8, 13, 18, 23].contains(&i) {
                b == b'-'
            } else {
                b.is_ascii_digit() || (b'a'..=b'f').contains(&b)
            }
        })
}

// null means legacy WebView storage *only* when no activation or candidate exists.
// Any other failure means no seed, never permission to fall back to old storage.
fn preferences(root: &Path, profile: &str, bundled: bool) -> Option<Value> {
    if profile.is_empty() {
        return None;
    }
    let active = root.join("workspace-active.json");
    let candidate = root.join("workspace-candidate.json");
    if !safe_root(root) || !plain_or_missing(&active) || !plain_or_missing(&candidate) {
        return None;
    }
    if !active.try_exists().ok()? {
        return (!bundled && !candidate.try_exists().ok()?).then_some(Value::Null);
    }
    let pointer = small_json(&active)?;
    let id = pointer["workspaceId"].as_str()?;
    let domains = pointer["domains"].as_array()?;
    let required = ["settings", "chat", "draft", "artwork"];
    if !uuid_dir(id)
        || pointer["formatVersion"] != 1
        || !(1..=MAX_SAFE_COUNTER).contains(&pointer["generation"].as_u64()?)
        || pointer["activatedRevision"].as_u64()? > MAX_SAFE_COUNTER
        || pointer["bundledUi"].as_bool()? != bundled
        || !required.iter().all(|d| domains.iter().any(|v| v == *d))
        || !domains
            .iter()
            .all(|v| v.as_str().is_some_and(|d| required.contains(&d)))
        || !["migrationId", "backupId", "restoreCandidateId"]
            .iter()
            .all(|k| pointer[*k].as_str().is_some_and(|s| !s.is_empty()))
    {
        return None;
    }
    let migration = pointer["migrationId"].as_str()?;
    let workspace = root.join("workspaces").join(id);
    let database = workspace.join("huiyu.sqlite3");
    if !plain_or_missing(&root.join("workspaces")) || !plain_or_missing(&workspace) {
        return None;
    }
    for name in [
        "workspace.json",
        "huiyu.sqlite3",
        "huiyu.sqlite3-wal",
        "huiyu.sqlite3-shm",
        "huiyu.sqlite3-journal",
        "schema-upgrade.json",
    ] {
        if !plain_or_missing(&workspace.join(name)) {
            return None;
        }
    }
    if workspace.join("schema-upgrade.json").try_exists().ok()? {
        return None;
    }
    let identity = small_json(&workspace.join("workspace.json"))?;
    if identity["workspaceId"] != id
        || identity["databaseKind"] != "huiyu-workspace"
        || identity["schemaVersion"] != SETTINGS_SCHEMA
    {
        return None;
    }
    let mut db = Connection::open_with_flags(
        &database,
        OpenFlags::SQLITE_OPEN_READ_ONLY
            | OpenFlags::SQLITE_OPEN_NO_MUTEX
            | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )
    .ok()?;
    db.busy_timeout(Duration::ZERO).ok()?;
    db.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON;")
        .ok()?;
    let tx = db.transaction().ok()?;
    let version: i64 = tx.query_row("PRAGMA user_version", [], |r| r.get(0)).ok()?;
    if version != SETTINGS_SCHEMA {
        return None;
    }
    let owner: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM migration_sessions WHERE migration_id=?1 AND principal_id=?2 AND state='activated')
         AND EXISTS(SELECT 1 FROM meta WHERE key='workspaceId' AND value=?3)
         AND EXISTS(SELECT 1 FROM meta WHERE key='databaseKind' AND value='huiyu-workspace')
         AND EXISTS(SELECT 1 FROM meta WHERE key='schemaVersion' AND value=CAST(?4 AS TEXT))
         AND (SELECT MAX(version) FROM schema_migrations)=?4",
        params![migration, format!("desktop:{profile}"), id, SETTINGS_SCHEMA], |r| r.get(0)).ok()?;
    if !owner {
        return None;
    }
    let mut appearance = Value::Null;
    let (mut legacy_theme, mut start, mut last) = (Value::Null, Value::Null, Value::Null);
    {
        let mut stmt = tx.prepare("SELECT record_key, CASE WHEN length(CAST(body AS BLOB)) <= 8192 THEN body END FROM profile_records WHERE domain='settings' AND record_key IN ('atelier-desktop-appearance-v1','aics_theme','aics_desktop_start_page','aics_desktop_last_page')").ok()?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .ok()?;
        for row in rows {
            let (key, body) = row.ok()?;
            let v: Value = serde_json::from_str(&body).ok()?;
            match key.as_str() {
                "atelier-desktop-appearance-v1" => {
                    appearance = match v {
                        Value::String(s) => serde_json::from_str(&s).ok()?,
                        v => v,
                    }
                }
                "aics_theme" => legacy_theme = v,
                "aics_desktop_start_page" => start = v,
                "aics_desktop_last_page" => last = v,
                _ => return None,
            }
        }
    }
    tx.commit().ok()?;
    if small_json(&active)? != pointer {
        return None;
    }
    // No free-form strings or keys from SQLite survive this projection.
    Some(json!({
        "theme": known(&appearance["theme"], &["light","dark","daylight","system"]).or(known(&legacy_theme,&["light","dark"])),
        "style": known(&appearance["style"], &["atelier","manga","terraria"]),
        "palette": known(&appearance["palette"], &["yozakura","default"]),
        "motion": known(&appearance["motion"], &["system","reduce","full"]),
        "reducedGlass": appearance["reducedGlass"] == true,
        "glass": known(&appearance["glass"], &["light","liquid"]),
        "glassTint": appearance["glassTint"].as_f64().filter(|n| (0.0..=100.0).contains(n)),
        "uiLocale": known(&appearance["uiLocale"], &["zh-CN","en","ja"]),
        "startPage": known(if start == "last" { &last } else { &start }, START_PAGES).unwrap_or("/")
    }))
}

fn bounded_preferences(root: &Path, profile: &str, bundled: bool) -> Option<Value> {
    // A slow filesystem can leave at most one reader outstanding across window reopens.
    if READING.swap(true, Ordering::AcqRel) {
        return None;
    }
    let (send, recv) = std::sync::mpsc::sync_channel(1);
    let (root, profile) = (root.to_owned(), profile.to_owned());
    if std::thread::Builder::new()
        .name("atelier-visual-seed".into())
        .spawn(move || {
            struct Release;
            impl Drop for Release {
                fn drop(&mut self) {
                    READING.store(false, Ordering::Release);
                }
            }
            let _release = Release;
            let _ = send.send(preferences(&root, &profile, bundled));
        })
        .is_err()
    {
        READING.store(false, Ordering::Release);
        return None;
    }
    recv.recv_timeout(Duration::from_millis(24)).ok()?
}

/// The offline install window needs only a language, even while the gateway is paused.
/// The renderer receives none of the database, workspace, profile or endpoint fields.
pub fn offline_ui_locale(root: &Path, profile: &str, bundled: bool) -> Option<&'static str> {
    let prefs = bounded_preferences(root, profile, bundled)?;
    known(&prefs["uiLocale"], &["zh-CN", "en", "ja"])
}

/// Called only for the atelier builder. Slow/unavailable files never stall window creation.
pub fn script(
    root: &Path,
    profile: &str,
    bundled: bool,
    port: Option<u16>,
    target: &str,
) -> Option<String> {
    if std::env::var_os("AICS_DISABLE_ATELIER_BOOT").as_deref() == Some(std::ffi::OsStr::new("1"))
        || (!bundled && port.is_none())
    {
        return None;
    }
    let path = target.split('?').next()?;
    if !matches!(
        path,
        "/" | "/gallery"
            | "/video-studio"
            | "/prompt-builder"
            | "/control"
            | "/character"
            | "/scene-explorer"
            | "/showcase"
            | "/guide"
            | "/chat"
    ) {
        return None;
    }
    let prefs = bounded_preferences(root, profile, bundled)?;
    let now = SystemTime::now().duration_since(UNIX_EPOCH).ok()?;
    let seed = json!({"bundled": bundled, "gatewayOrigin": port.map(|p| format!("http://127.0.0.1:{p}")),
        "path": path, "prefs":prefs, "issued":now.as_millis() as u64, "loadId":format!("{}-{}",std::process::id(),now.as_nanos())});
    Some(
        include_str!("atelier_boot.js")
            .replace("/*NATIVE_VISUAL_DESCRIPTOR*/null", &seed.to_string()),
    )
}
