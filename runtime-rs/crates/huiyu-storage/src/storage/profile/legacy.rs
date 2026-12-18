use super::*;

// Only same-profile records on the thin-client surface. Media, secret storage and
// browser-wide imports continue to use the explicit, verified migration workflow.
const KEYS: &[&str] = &[
    "aics_chat_v1",
    "aics_chat_story_summary_v1",
    "aics_chat_lorebooks_v1",
    "aics_chat_rp_v1",
    "aics_chat_scene_state_v1",
    "aics_chat_room_bg_v1",
    "aics_chat_preferences_v1",
    "aics_theme",
    "atelier-desktop-appearance-v1",
];
// Keep the original response shape and key set for older WebViews.
const PREFERENCES: &[&str] = &[
    "aics_chat_strata_profile_v1",
    "aics_native_runner_mode_v1",
    "aics_setup_image_model",
    "aics_interrogate_assist_v1",
    "aics_drawing_style_era_v1",
    "aics_drawing_atmosphere_boosts_v1",
];
const CHAT_HISTORY: &str = "aics_chat_v1";

pub(in crate::storage) fn initialize(db: &Connection) -> Result<()> {
    // Additive internal metadata; existing databases and old readers need no
    // data rewrite. The workspace database is bound to one owner principal.
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS profile_legacy_imports (
        record_key TEXT PRIMARY KEY NOT NULL, revision INTEGER NOT NULL);",
    )?;
    Ok(())
}

fn unavailable(c: &Context, key: &str, chat_reset: bool) -> Result<bool> {
    if chat_reset
        && matches!(
            key,
            CHAT_HISTORY | "aics_chat_story_summary_v1" | "aics_chat_scene_state_v1"
        )
    {
        return Ok(true);
    }
    Ok(c.db.query_row(
        "SELECT EXISTS(SELECT 1 FROM profile_records WHERE domain=?1 AND record_key=?2
             UNION ALL SELECT 1 FROM profile_legacy_imports WHERE record_key=?2)",
        params![domain(key), key],
        |row| row.get(0),
    )?)
}

pub(super) fn missing(c: &Context, scope: Option<&str>) -> Result<Value> {
    let extended = scope == Some("preferences-v1");
    let chat_reset = !reset(c)?.is_empty();
    let mut keys = Vec::new();
    for &key in KEYS.iter().chain(if extended { PREFERENCES } else { &[] }) {
        // An unversioned HTTP WebView rejects the entire list on seeing this
        // later key. Keep its eight-key projection separate from the internal
        // nine-key RPC and the versioned fifteen-key projection.
        if scope == Some("webview-v1") && key == "aics_chat_room_bg_v1" {
            continue;
        }
        if !unavailable(c, key, chat_reset)? {
            keys.push(key);
        }
    }
    Ok(if extended {
        json!({ "version": 2, "missing": keys })
    } else {
        json!(keys)
    })
}

// Only fixed-format selections are imported. Leave malformed/future data byte-for-byte in its browser.
fn valid_selection(key: &str, raw: &str) -> Option<bool> {
    let bytes = raw.as_bytes();
    let id = |bytes: &[u8], dot: bool| {
        bytes.iter().all(|b| {
            b.is_ascii_lowercase()
                || b.is_ascii_digit()
                || matches!(b, b'_' | b'-')
                || dot && *b == b'.'
        })
    };
    Some(match key {
        "aics_theme" => matches!(raw, "light" | "dark" | "system"),
        "aics_native_runner_mode_v1" => matches!(raw, "sdcpp" | "python"),
        "aics_interrogate_assist_v1" => matches!(raw, "0" | "1"),
        "aics_chat_strata_profile_v1" => {
            bytes.len() <= 64
                && bytes.first().is_some_and(u8::is_ascii_lowercase)
                && id(bytes, false)
        }
        "aics_setup_image_model" => raw.strip_prefix("anima-").is_some_and(|s| {
            s.len() <= 96
                && s.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
                && id(s.as_bytes(), true)
        }),
        "aics_drawing_style_era_v1" => matches!(raw, "modern" | "2010s" | "2000s" | "1990s"),
        "aics_drawing_atmosphere_boosts_v1" => {
            serde_json::from_str::<Vec<String>>(raw).is_ok_and(|ids| {
                ids.len() <= 2
                    && ids
                        .iter()
                        .all(|id| matches!(id.as_str(), "blurred_bg" | "photo_bg"))
            })
        }
        _ => return None,
    })
}

pub(super) fn import(c: &mut Context, command: &Value) -> Result<Value> {
    let key = string(command, "key")?;
    if !KEYS.contains(&key) && !PREFERENCES.contains(&key) {
        return Err(invalid("Unsupported legacy profile field"));
    }
    c.transaction(|c| {
        // Check after taking the SQLite write transaction. A duplicate request,
        // reset, explicit clear or newer edit must win over old browser bytes.
        if unavailable(c, key, !reset(c)?.is_empty())? {
            return Ok(json!({"imported":false}));
        }
        let raw = command["value"]
            .as_str()
            .ok_or_else(|| invalid("Expected serialized legacy profile value"))?;
        let value = if let Some(valid) = valid_selection(key, raw) {
            if !valid {
                return Err(invalid("Invalid legacy selection"));
            }
            Value::Null
        } else {
            let value: Value =
                serde_json::from_str(raw).map_err(|_| invalid("Invalid legacy profile value"))?;
            if !value.is_object() || credential(&value) {
                return Err(invalid("Invalid legacy profile value or credential"));
            }
            value
        };
        let selected = domain(key).ok_or_else(|| invalid("Unsupported legacy profile field"))?;
        let revision = c.next_revision()?;
        let body = if key == CHAT_HISTORY {
            let stored = messages::prepare(c, &command["value"])?;
            chat_search::sync_dirty_messages(&c.db, || c.check_cancel())?;
            stored
        } else {
            command["value"].clone()
        };
        media_refs::replace_decoded(c, selected, key, &value)?;
        c.db.execute(
            "INSERT INTO profile_records VALUES(?,?,?,?)",
            params![selected, key, stringify(&body), revision],
        )?;
        c.db.execute(
            "INSERT INTO profile_legacy_imports VALUES(?,?)",
            params![key, revision],
        )?;
        Ok(json!({"imported":true}))
    })
}
