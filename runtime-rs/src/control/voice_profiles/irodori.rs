use super::*;
use huiyu_voice::irodori_reference::checked_reference;
use serde_json::Map;
use sha2::{Digest, Sha256};

const ADOPTIONS: &str = "irodoriVoices";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct SetProfile {
    enabled: bool,
    expected_revision: String,
}

fn config_invalid() -> ApiError {
    ApiError::new(
        409,
        "IRODORI_PROFILE_CONFIG",
        "已有声线配置无法读取，未改动原声线",
    )
}

fn records<'a>(saved: &'a Value, key: &str) -> Result<Option<&'a Map<String, Value>>> {
    if !saved.is_object() {
        return Err(config_invalid());
    }
    match saved.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Object(profiles)) => Ok(Some(profiles)),
        Some(_) => Err(config_invalid()),
    }
}

fn revision(id: &str, base: Option<&Value>, adoption: Option<&Value>) -> String {
    // Hash only the target record and its adoption, not the entire settings file.
    let mut reviewed = json!([
        "huiyu-irodori-profile-v1",
        id,
        base.is_some(),
        base,
        adoption.is_some(),
        adoption
    ]);
    reviewed.sort_all_objects();
    hex::encode(Sha256::digest(reviewed.to_string()))
}

fn reference(ai_root: &Path, profile: Option<&Value>) -> Result<std::path::PathBuf> {
    let profile = profile.filter(|v| v.is_object()).ok_or_else(|| {
        ApiError::new(
            404,
            "IRODORI_PROFILE_MISSING",
            "没有找到这条已保存的角色声线",
        )
    })?;
    let raw = profile["refAudioPath"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            ApiError::new(
                400,
                "IRODORI_REFERENCE_MISSING",
                "请先为声线选择一条基础 WAV 参考音频",
            )
        })?;
    if !profile["promptLang"]
        .as_str()
        .is_some_and(|lang| lang.trim().eq_ignore_ascii_case("ja"))
    {
        return Err(ApiError::new(
            400,
            "IRODORI_REFERENCE_LANGUAGE",
            "请先将基础参考音频的语言明确设为日语",
        ));
    }
    checked_reference(ai_root, raw)
}

fn candidate(
    id: &str,
    base: Option<&Value>,
    adoption: Option<&Value>,
    error: Option<&ApiError>,
) -> Value {
    let mut item = json!({
        "eligible": error.is_none(),
        "enabled": adoption.is_some(),
        "revision": revision(id, base, adoption),
    });
    if let Some(error) = error {
        item["reason"] = json!(error.code);
    }
    item
}

pub(super) fn candidates(runtime_root: &Path, ai_root: &Path) -> Result<Value> {
    // Read the raw saved configuration, not the effective Settings projection:
    // legacy defaults must never qualify a missing promptLang as explicit JA.
    let saved = match std::fs::read(runtime_root.join("config.json")) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|_| config_invalid())?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => json!({}),
        Err(_) => return Err(config_invalid()),
    };
    let voices = records(&saved, "voices")?;
    let adoptions = records(&saved, ADOPTIONS)?;
    let mut items = Map::new();
    for id in voices
        .into_iter()
        .flat_map(|entries| entries.keys())
        .chain(adoptions.into_iter().flat_map(|entries| entries.keys()))
    {
        if !crate::voice::is_valid_voice_id(id) || items.contains_key(id) {
            continue;
        }
        let base = voices.and_then(|entries| entries.get(id));
        let adoption = adoptions.and_then(|entries| entries.get(id));
        let error = reference(ai_root, adoption.or(base)).err();
        items.insert(id.clone(), candidate(id, base, adoption, error.as_ref()));
    }
    Ok(Value::Object(items))
}

pub(super) async fn set_profile(
    Extension(service): Extension<Arc<ControlService>>,
    RoutePath(id): RoutePath<String>,
    Json(body): Json<SetProfile>,
) -> Result<Json<Value>> {
    if !crate::voice::is_valid_voice_id(&id) {
        return Err(ApiError::invalid("无效的声线 ID"));
    }
    let ai_root = service.config.ai_workspace_root.clone();
    let (publish, outcome) = tokio::sync::oneshot::channel();
    service
        .patch_voice(
            json!({}),
            move |saved, patch| {
                let base = records(saved, "voices")?.and_then(|entries| entries.get(&id));
                let entries = records(saved, ADOPTIONS)?;
                let current = entries.and_then(|profiles| profiles.get(&id));
                if body.expected_revision != revision(&id, base, current) {
                    return Err(ApiError::new(
                        409,
                        "IRODORI_PROFILE_CHANGED",
                        "这条声线已变更，未改动原声线。请刷新后重试",
                    ));
                }
                let (changed, item) = if body.enabled {
                    let path = reference(&ai_root, current.or(base))?;
                    if current.is_some() {
                        (false, candidate(&id, base, current, None))
                    } else {
                        let mut adopted = json!({ "refAudioPath": path, "promptLang": "ja" });
                        if let Some(base) = base {
                            for key in ["displayName", "catalogId"] {
                                if let Some(value) =
                                    base[key].as_str().filter(|s| !s.trim().is_empty())
                                {
                                    adopted[key] = json!(value);
                                }
                            }
                        }
                        let item = candidate(&id, base, Some(&adopted), None);
                        let mut updated = entries.cloned().unwrap_or_default();
                        updated.insert(id, adopted);
                        patch[ADOPTIONS] = Value::Object(updated);
                        (true, item)
                    }
                } else {
                    let error = reference(&ai_root, base).err();
                    let item = candidate(&id, base, None, error.as_ref());
                    if current.is_some() {
                        let mut updated = entries.cloned().unwrap_or_default();
                        updated.remove(&id);
                        patch[ADOPTIONS] = Value::Object(updated);
                        (true, item)
                    } else {
                        (false, item)
                    }
                };
                // The handler consumes this only after the writer reports success.
                let _ = publish.send(item);
                Ok(changed)
            },
            || {},
        )
        .await?;
    let item = outcome.await.map_err(|_| config_invalid())?;
    Ok(Json(json!({"ok": true, "candidate": item})))
}
