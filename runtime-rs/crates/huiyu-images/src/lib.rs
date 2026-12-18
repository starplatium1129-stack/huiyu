//! Image request validation, model-specific planning, resource readiness and
//! admission for local media. It has no router, AppState or control service.
use huiyu_catalog::engine_manifest;
use huiyu_core::{error::{ApiError, Result}, image_decode as decode};
use huiyu_inference::generation::{self, Config, ComfyPlan};
use huiyu_media::{execution::{ExecutionHooks, Output}, krea_styles};
use huiyu_storage::storage;
use serde_json::{Value, json};
use std::{path::PathBuf, sync::Arc};
use tokio_util::sync::CancellationToken;

fn error(code: &str, message: impl Into<String>) -> ApiError { ApiError::new(400, code, message) }
pub mod catalog;
pub mod admission;
pub mod coordination;
pub mod inputs;
pub mod workflow;
pub mod composition;
pub mod manga;
pub mod resources;
pub mod native;
pub mod native_adapters;
pub mod validation;
pub mod native_upscale;
