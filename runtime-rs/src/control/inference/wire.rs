use super::Settings;
use crate::generation::native::local_python::Candidate;
use huiyu_contracts::HttpOk;
use huiyu_contracts::control::{
    ConfigurationCheck, DependencyCheck, DiscoveryScope, FileCheckBasis, InferenceCheck,
    InferenceDiagnostics, InferenceFileChecks,
};
use serde::Serialize;

/// /settings always resolves the video provider. Persisted Settings can still omit it.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct InferenceSettingsSnapshot {
    pub ok: HttpOk,
    pub restart_required: bool,
    pub active: Settings,
    pub configured: Settings,
    pub environment_overrides: Vec<String>,
    pub remote_listening: bool,
}

pub(super) fn resolved(settings: &Settings) -> Settings {
    let mut view = settings.clone();
    view.video_engine = Some(settings.video_engine().to_owned());
    view
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::control) struct InferenceDiscoveryWire {
    // The saved-field overlay was parsed and validated as Settings. Retain its original
    // presence bits here: serializing Settings again would erase an explicit null override.
    pub suggested: serde_json::Value,
    pub can_adopt: bool,
    pub model_count: usize,
    pub lora_count: usize,
    pub missing: Vec<String>,
    pub runtime_receipt: Option<std::path::PathBuf>,
    pub preserves_saved_settings: bool,
    pub python_candidates: Vec<Candidate>,
    pub scope: DiscoveryScope,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct InferenceStatusWire {
    #[serde(flatten)]
    pub snapshot: InferenceSettingsSnapshot,
    pub diagnostics: InferenceDiagnostics,
    pub discovery: InferenceDiscoveryWire,
    pub remote_address: Option<String>,
    pub muse_relay_url: Option<String>,
}

pub(super) fn file_diagnostics(settings: &Settings) -> InferenceDiagnostics {
    InferenceDiagnostics {
        basis: FileCheckBasis::Configured,
        configuration: ConfigurationCheck::Valid,
        dependencies: DependencyCheck::Unchecked,
        runtime: InferenceCheck::Unverified,
        files: InferenceFileChecks {
            python: settings.python.is_file(),
            worker: settings.worker.is_file(),
            models_root: settings.models_root.is_dir(),
            loras_root: settings.loras_root.is_dir(),
        },
        message: "文件检查不代表依赖、CUDA 或模型推理可用；依赖检查需手动执行，真实出图尚未验证"
            .into(),
    }
}
