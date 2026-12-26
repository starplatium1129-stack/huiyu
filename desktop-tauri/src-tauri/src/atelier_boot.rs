//! Non-authoritative first-paint visual seed (theme / uiLocale / startPage).
use rusqlite::{Connection, OpenFlags};
use serde_json::{json, Value};
use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
    sync::{
        Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

static READING: AtomicBool = AtomicBool::new(false);
static PREFS_CACHE: Mutex<Option<CachedPrefs>> = Mutex::new(None);
const PREFS_CACHE_TTL: Duration = Duration::from_secs(3);

struct CachedPrefs {
    captured_at: Instant,
    root: PathBuf,
    profile: String,
    bundled: bool,
    value: Value,
}
const START_PAGES: &[&str] = &["/", "/prompt-builder", "/gallery", "/video-studio"];
const MAX_JSON: usize = 8192;
const SETTINGS_SCHEMA: i64 = 9;

fn small_json(file: &Path) -> Option<Value> {
    let f = fs::File::open(file).ok()?;
    if f.metadata().ok()?.len() > MAX_JSON as u64 {
        return None;
    }
    let mut bytes = Vec::new();
    f.take(MAX_JSON as u64 + 1).read_to_end(&mut bytes).ok()?;
    (bytes.len() <= MAX_JSON)
        .then(|| serde_json::from_slice(&bytes).ok())
        .flatten()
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

fn preferences(root: &Path, profile: &str, bundled: bool) -> Option<Value> {
    if profile.is_empty() {
        return None;
    }
    let active = root.join("workspace-active.json");
    if !active.exists() {
        return (!bundled && !root.join("workspace-candidate.json").exists()).then_some(Value::Null);
    }
    let pointer = small_json(&active)?;
    let id = pointer["workspaceId"].as_str().filter(|id| uuid_dir(id))?;
    let database = root.join("workspaces").join(id).join("huiyu.sqlite3");
    let db = Connection::open_with_flags(
        &database,
        OpenFlags::SQLITE_OPEN_READ_ONLY
            | OpenFlags::SQLITE_OPEN_NO_MUTEX
            | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )
    .ok()?;
    db.busy_timeout(Duration::ZERO).ok()?;
    db.execute_batch("PRAGMA query_only=ON;").ok()?;
    let version: i64 = db.query_row("PRAGMA user_version", [], |r| r.get(0)).ok()?;
    if version != SETTINGS_SCHEMA {
        return None;
    }

    let mut appearance = Value::Null;
    let (mut legacy_theme, mut start, mut last) = (Value::Null, Value::Null, Value::Null);
    let mut stmt = db
        .prepare(
            "SELECT record_key, body FROM profile_records \
             WHERE domain='settings' \
               AND record_key IN ('atelier-desktop-appearance-v1','aics_theme','aics_desktop_start_page','aics_desktop_last_page') \
               AND length(CAST(body AS BLOB)) <= 8192",
        )
        .ok()?;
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
            _ => {}
        }
    }

    Some(json!({
        "theme": known(&appearance["theme"], &["light","dark","daylight","system"]).or(known(&legacy_theme, &["light","dark"])),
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
    if let Ok(guard) = PREFS_CACHE.lock() {
        if let Some(cached) = guard.as_ref() {
            if cached.captured_at.elapsed() < PREFS_CACHE_TTL
                && cached.root == root
                && cached.profile == profile
                && cached.bundled == bundled
            {
                return Some(cached.value.clone());
            }
        }
    }
    if READING.swap(true, Ordering::AcqRel) {
        return None;
    }
    let (send, recv) = std::sync::mpsc::sync_channel(1);
    let (root_owned, profile_owned) = (root.to_owned(), profile.to_owned());
    let (root_key, profile_key) = (root_owned.clone(), profile_owned.clone());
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
            let _ = send.send(preferences(&root_owned, &profile_owned, bundled));
        })
        .is_err()
    {
        READING.store(false, Ordering::Release);
        return None;
    }
    let value = recv.recv_timeout(Duration::from_millis(24)).ok()??;
    if let Ok(mut guard) = PREFS_CACHE.lock() {
        *guard = Some(CachedPrefs {
            captured_at: Instant::now(),
            root: root_key,
            profile: profile_key,
            bundled,
            value: value.clone(),
        });
    }
    Some(value)
}

pub fn offline_ui_locale(root: &Path, profile: &str, bundled: bool) -> Option<&'static str> {
    let prefs = bounded_preferences(root, profile, bundled)?;
    known(&prefs["uiLocale"], &["zh-CN", "en", "ja"])
}

pub fn offline_ui_shell_seed(
    root: &Path,
    profile: &str,
    bundled: bool,
) -> (Option<&'static str>, Option<bool>) {
    let Some(prefs) = bounded_preferences(root, profile, bundled) else {
        return (None, None);
    };
    let locale = known(&prefs["uiLocale"], &["zh-CN", "en", "ja"]);
    let dark = match prefs["theme"].as_str() {
        Some("light" | "daylight") => Some(false),
        Some("dark") => Some(true),
        _ => None,
    };
    (locale, dark)
}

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
    let seed = json!({
        "bundled": bundled,
        "gatewayOrigin": port.map(|p| format!("http://127.0.0.1:{p}")),
        "path": path,
        "prefs": prefs,
        "issued": now.as_millis() as u64,
        "loadId": format!("{}-{}", std::process::id(), now.as_nanos())
    });
    Some(
        include_str!("atelier_boot.js")
            .replace("/*NATIVE_VISUAL_DESCRIPTOR*/null", &seed.to_string()),
    )
}
