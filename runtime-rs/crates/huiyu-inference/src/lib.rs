use huiyu_core::speculative;
use huiyu_core::{byte_buffer, config, error, file_identity, file_paths, http_body, image_decode, http_client, processes};
use huiyu_media::{execution, frame_operator};
use huiyu_resources::resources;
use huiyu_storage::{storage, studio_workflows, task_contract};

pub mod generation;
pub mod native_python;
pub mod onnx_runtime;
pub mod upstream;

// Existing paths are part of the Rust API consumed by the gateway and its desktop adapter.
pub use huiyu_runtime_distribution::{fast_trust, native_runners, python_extension, sd_cpp_distribution, voxcpm};

#[cfg(test)]
mod blood_http_bench;
