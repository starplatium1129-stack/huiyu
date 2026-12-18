use crate::HttpOk;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlPreferenceRequest {
    pub auto_start_voice: bool,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlPreferenceResult {
    pub ok: HttpOk,
    pub auto_start_voice: bool,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlShareLinkResult {
    pub ok: HttpOk,
    pub share_link: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub enum OperationStatus {
    Running,
    Completed,
    Failed,
}
/// Common operation journal fields. Operation-specific receipts append their own fields.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlOperationView {
    pub id: String,
    pub kind: String,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_path: Option<PathBuf>,
    pub status: OperationStatus,
    pub stage_index: usize,
    pub stages: Vec<String>,
    pub message: String,
    pub started_at: u64,
    pub finished_at: u64,
    pub error: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cancel_allowed: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cancelled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub work_done: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub work_total: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MuseTokenReply {
    pub ok: HttpOk,
    pub url: String,
    pub token: String,
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MuseRelayStorage {
    pub used_bytes: u64,
    pub max_bytes: u64,
    pub ready_files: u64,
    pub transferring_files: u64,
    pub oldest_expires_at: Option<u64>,
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MuseRelayCapabilities {
    pub voice: bool,
    pub model_read: bool,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MuseRelayStatus {
    pub ok: HttpOk,
    pub url: String,
    pub laptop_online: bool,
    pub last_seen_at: Option<u64>,
    pub storage: Option<MuseRelayStorage>,
    pub capabilities: Option<MuseRelayCapabilities>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InferenceFileChecks {
    pub python: bool,
    pub worker: bool,
    pub models_root: bool,
    pub loras_root: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "lowercase")]
pub enum FileCheckBasis {
    Configured,
}
#[derive(Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ConfigurationCheck {
    Valid,
    Invalid,
}
#[derive(Serialize)]
#[serde(rename_all = "lowercase")]
pub enum DependencyCheck {
    Unchecked,
}
#[derive(Serialize)]
#[serde(rename_all = "lowercase")]
pub enum InferenceCheck {
    Unverified,
}
#[derive(Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum DiscoveryScope {
    LocalFilesOnly,
}

#[derive(Serialize)]
pub struct InferenceDiagnostics {
    pub basis: FileCheckBasis,
    pub configuration: ConfigurationCheck,
    pub files: InferenceFileChecks,
    pub dependencies: DependencyCheck,
    pub runtime: InferenceCheck,
    pub message: String,
}
