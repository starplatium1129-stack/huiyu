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
    if chat_reset && key == CHAT_HISTORY {
        return Ok(true);
    }
    Ok(c.db.query_row(
        "SELECT EXISTS(SELECT 1 FROM profile_records WHERE domain=?1 AND record_key=?2
             UNION ALL SELECT 1 FROM profile_legacy_imports WHERE record_key=?2)",
        params![domain(key), key],
        |row| row.get(0),
    )?)
}

pub(super) fn missing(c: &Context) -> Result<Value> {
    let chat_reset = !reset(c)?.is_empty();
    let mut keys = Vec::new();
    for &key in KEYS {
        if !unavailable(c, key, chat_reset)? {
            keys.push(key);
        }
    }
    Ok(json!(keys))
}

pub(super) fn import(c: &mut Context, command: &Value) -> Result<Value> {
    let key = string(command, "key")?;
    if !KEYS.contains(&key) {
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
        let value = if key == "aics_theme" {
            if !matches!(raw, "light" | "dark" | "system") {
                return Err(invalid("Invalid legacy theme"));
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
