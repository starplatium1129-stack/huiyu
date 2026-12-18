//! The image scope publishes these two leaves without ever exposing the image
//! service, its job state or its control callback. A weak registration lets a
//! longer-lived supervisor distinguish an absent scope from a closed live one.
use huiyu_core::runtime_ports::RemoteDrawingHealth;
use huiyu_inference::generation::native::DrawingGpu;
use std::sync::Arc;

pub struct DrawingCapabilities {
    pub gpu: DrawingGpu,
    pub remote: Option<Arc<dyn RemoteDrawingHealth>>,
}
