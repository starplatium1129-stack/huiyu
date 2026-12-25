use serde_json::Value;
use sha2::{Digest, Sha256};

pub(super) fn digest(value: impl AsRef<[u8]>) -> String {
    hex::encode(Sha256::digest(value.as_ref()))
}

pub(super) fn equal(left: &Value, right: &Value) -> bool {
    match (left, right) {
        // Canonical numbers use ECMAScript f64 rounding, including -0 == 0.
        (Value::Number(left), Value::Number(right)) => {
            left.as_f64().unwrap() == right.as_f64().unwrap()
        }
        (Value::Array(left), Value::Array(right)) => {
            left.len() == right.len()
                && left
                    .iter()
                    .zip(right)
                    .all(|(left, right)| equal(left, right))
        }
        (Value::Object(left), Value::Object(right)) => {
            left.len() == right.len()
                && left
                    .iter()
                    .all(|(key, left)| right.get(key).is_some_and(|right| equal(left, right)))
        }
        _ => left == right,
    }
}

pub(super) fn timestamp() -> String {
    let millis = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64;
    chrono::DateTime::<chrono::Utc>::from_timestamp_millis(millis)
        .expect("Current UTC timestamp is representable")
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
