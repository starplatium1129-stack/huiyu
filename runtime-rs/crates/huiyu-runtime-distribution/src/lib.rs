//! Managed runtime artifacts: pinned release metadata, verification, install and rollback.
//! This crate can inspect and prepare a runtime without loading its inference engine.

use huiyu_core::{error, file_identity, file_paths};

pub mod fast_trust;
pub mod native_runners;
pub mod onnx;
pub mod onnx_install;
pub mod python_extension;
pub mod sd_cpp_distribution;
pub mod verified_file;
pub mod voxcpm;

pub mod artifact;
pub mod artifact_verify;
pub mod download;
pub mod install;
pub mod irodori;
pub mod sd_cpp_files;
pub mod sd_cpp_install;
pub mod sd_cpp_runtime;
pub mod voice_pack;
pub mod weight_header;

fn transfer_time_ms() -> u64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
