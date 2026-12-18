use crate::HttpOk;
use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ImagePrewarmRequest {
    pub model_id: String,
    pub width: u32,
    pub height: u32,
    #[serde(default)]
    pub live_preview: bool,
    #[serde(default)]
    pub model_switch: bool,
    #[serde(default)]
    pub recipe_warm: bool,
    pub lora_id: Option<String>,
    pub lora_strength: Option<f64>,
    pub prompt: Option<String>,
    pub negative_prompt: Option<String>,
    pub cfg: Option<f64>,
    pub session_id: Option<String>,
}

#[derive(Deserialize)]
pub enum WorkspaceSource {
    #[serde(rename = "workspace")]
    Workspace,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkspaceImage {
    pub source: WorkspaceSource,
    pub alias: String,
    pub sha256: String,
    pub bytes: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageUploadReply {
    pub ok: HttpOk,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input_reuse: Option<bool>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoUploadReply {
    pub ok: HttpOk,
    pub name: String,
    pub bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audio_frames: Option<u64>,
}

#[derive(Serialize)]
pub struct VideoPromptPreviewReply {
    pub ok: HttpOk,
    pub prompt: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub negative: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VideoRetryRequest {
    pub indices: Vec<usize>,
    pub request_key: String,
}
