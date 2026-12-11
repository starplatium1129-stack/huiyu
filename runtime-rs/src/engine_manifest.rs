use serde::Deserialize;
use serde_json::Value;
use std::{collections::BTreeMap, sync::LazyLock};

/// Closed set of public engine identifiers; historical model IDs are still resolved
/// by the existing catalogs, not normalized into new values.
#[allow(dead_code, non_camel_case_types)]
#[derive(Deserialize, Copy, Clone, Debug, Eq, PartialEq, Ord, PartialOrd)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum EngineId {
    Anima,
    MossImage,
    QwenImage,
    Krea2,
    Keyframe,
    MangaScreen,
    #[serde(rename = "hunyuan-video-1.5")]
    HunyuanVideo,
    #[serde(rename = "kandinsky-6-lite-distill")]
    Kandinsky6LiteDistill,
    #[serde(rename = "longcat-avatar-1.6")]
    LongcatAvatar16,
    #[serde(rename = "ltx-2.3")]
    Ltx23,
    #[serde(rename = "ltx-2.5-distilled")]
    Ltx25Distilled,
    MinimaxH3,
    #[serde(rename = "minimax-h3-ref2va")]
    MinimaxH3Ref2va,
    #[serde(rename = "musetalk-1.5")]
    Musetalk15,
    #[serde(rename = "wan-animate-2")]
    WanAnimate2,
    #[serde(rename = "wan2.2-14b")]
    Wan22_14b,
    #[serde(rename = "wan2.2-i2v-a14b-gguf")]
    Wan22I2vA14bGguf,
    #[serde(rename = "wan2.2-ti2v-5b")]
    Wan22Ti2v5b,
}

#[derive(Deserialize)]
struct Manifest {
    #[serde(rename = "schemaVersion")]
    schema_version: u32,
    engines: BTreeMap<EngineId, Value>,
    parameters: BTreeMap<String, Value>,
}

static MANIFEST: LazyLock<Manifest> = LazyLock::new(|| {
    let manifest: Manifest = serde_json::from_str(include_str!(
        "../../tools/cli-anything-huiyu/engine-manifest.json"
    ))
    .expect("checked-in engine manifest");
    assert_eq!(
        manifest.schema_version, 1,
        "unsupported engine manifest version"
    );
    assert!(!manifest.engines.is_empty(), "empty engine manifest");
    manifest
});

pub(crate) fn parameters(profile: &str) -> &'static Value {
    &MANIFEST.parameters[profile]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catalog_and_native_video_ids_have_typed_entries() {
        let native: Value =
            serde_json::from_str(include_str!("../../tools/inference/adapter-models.json"))
                .unwrap();
        let video: Value = serde_json::from_str(include_str!("video/catalog.json")).unwrap();
        let ids = video["constants"]["MODEL_CATALOG"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| m["id"].as_str().unwrap())
            .chain(
                native["models"]
                    .as_object()
                    .unwrap()
                    .iter()
                    .filter(|(_, m)| m["media"] == "video")
                    .map(|(id, _)| id.as_str()),
            );
        for id in ids {
            let typed: EngineId = serde_json::from_value(Value::String(id.into())).unwrap();
            assert_eq!(MANIFEST.engines[&typed]["kind"], "video", "{id}");
            assert_eq!(MANIFEST.engines[&typed]["id"], id);
        }
    }
}
