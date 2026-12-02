//! Workspace persistence, task records and desktop session ownership.
use huiyu_core::{error, file_identity, local_request, native_images};

pub mod authority;
pub mod storage;
pub mod studio_workflows;
pub mod task_contract;
pub mod task_fingerprint;
pub mod workspace_jobs;
