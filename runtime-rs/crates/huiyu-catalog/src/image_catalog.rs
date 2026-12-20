use serde_json::{Value, json};
use std::sync::LazyLock;
pub static CATALOG: LazyLock<Value> = LazyLock::new(|| {
    let mut catalog: Value = serde_json::from_str(include_str!("../../../src/images/catalog.json"))
        .expect("catalog exported from pure Node sources");
    let manifest: Value = serde_json::from_str(include_str!(
        "../../../../tools/cli-anything-huiyu/engine-manifest.json"
    )).expect("checked-in engine manifest");
    let limits = manifest["parameters"]["anima"].as_object().expect("image limits");
    catalog["contract"]["PARAMETER_LIMITS"] = Value::Object(
        limits.iter().filter(|(_, v)| v.get("integer").is_some())
            .map(|(k, v)| (k.clone(), v.clone())).collect()
    );
    let endfield: Value =
        serde_json::from_str(include_str!("../../../src/images/endfield-lora.json"))
            .expect("Endfield LoRA manifest");
    let id = endfield["id"].as_str().unwrap();
    catalog["LORAS"][id] = json!({"file":endfield["file"],"name":endfield["name"],"character":"endfield","characters":endfield["characters"].as_object().unwrap().keys().collect::<Vec<_>>(),"compatibleModels":endfield["compatibleModels"],"compatibleArchitectures":endfield["compatibleArchitectures"],"minStrength":0,"maxStrength":1});
    for (character, info) in endfield["characters"].as_object().unwrap() {
        catalog["CHARACTERS"][character] =
            json!({"id":character,"label":info["label"],"loraId":id});
        catalog["contract"]["CHARACTER_LORA_BINDINGS"][character] = json!(id);
    }
    catalog
});
pub fn catalog() -> &'static Value {
    // Status counts and setup discovery only read this immutable directory.
    &CATALOG
}
pub fn styles() -> &'static Value {
    &CATALOG["KREA_STYLE_LORAS"]
}
