use super::{Result, Value, invalid};
pub(super) use huiyu_core::canonical::{digest, fingerprint, fingerprint_object, stringify};
pub(super) fn entity_key(id: &Value) -> Result<String> {
    match id {
        Value::String(id) if !js_trim(id).is_empty() => Ok(js_trim(id).into()),
        Value::Number(id) => Ok(ryu_js::Buffer::new().format(id.as_f64().unwrap()).into()),
        _ => Err(invalid(
            "A stable string or finite numeric entity ID is required",
        )),
    }
}
fn js_trim(value: &str) -> &str {
    value.trim_matches(|c|matches!(c,'\u{0009}'..='\u{000d}'|'\u{0020}'|'\u{00a0}'|'\u{1680}'|'\u{2000}'..='\u{200a}'|'\u{2028}'|'\u{2029}'|'\u{202f}'|'\u{205f}'|'\u{3000}'|'\u{feff}'))
}
