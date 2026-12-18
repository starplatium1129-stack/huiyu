//! Local speech workers, synthesis inputs and transferable request leases.
//! Worker admission belongs to the individual request, never to a control singleton.
use huiyu_core::{error, processes};
#[cfg(windows)]
use huiyu_inference::generation;
use huiyu_inference::native_runners;
pub mod config;
pub mod queue;
pub mod payload;
pub mod native;
pub mod voxcpm;
pub mod voxcpm_native;
pub mod irodori;
pub mod irodori_reference;
