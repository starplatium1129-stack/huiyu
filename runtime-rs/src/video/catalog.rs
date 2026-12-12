use super::*;
use std::sync::LazyLock;
pub(super) const REF2VA: &str = "minimax-h3-ref2va";
pub(super) static CATALOG: LazyLock<Value> = LazyLock::new(|| {
    let mut catalog: Value = serde_json::from_str(include_str!("catalog.json"))
        .expect("video catalog exported from legacy pure modules");
    let params = crate::engine_manifest::parameters("video");
    for (key, value) in params["legacy"].as_object().expect("video parameter defaults") {
        catalog["constants"][key] = value.clone();
    }
    catalog
});
pub(super) fn constants() -> &'static Value {
    &CATALOG["constants"]
}
pub(super) fn model(id: &str) -> Option<&'static Value> {
    constants()["MODEL_CATALOG"].as_array()?.iter().find(|model| model["id"] == id)
}
