//! The pinned stable-diffusion.cpp C ABI, child process transport and device queries.
//! No gateway jobs, installation orchestration, model registry or HTTP routing live here.

#[cfg(any(windows, test))]
pub mod convrot;
pub mod device;
#[cfg(any(windows, test))]
mod wire;
#[cfg(windows)]
mod dxgi;
#[cfg(any(windows, test))]
pub mod upscale;
#[cfg(windows)]
pub mod worker;

#[cfg(windows)]
fn protocol_error() -> huiyu_core::error::ApiError {
    huiyu_core::error::ApiError::new(502, "NATIVE_PROTOCOL_ERROR", "独立推理协议或结果无效")
}
