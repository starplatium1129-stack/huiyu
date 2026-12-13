//! The pinned auxiliary graphs use FP32. Bind dynamic outputs on DirectML
//! and read back only the tensor consumed by the CPU postprocessor.
use crate::{
    error::Result,
    onnx_runtime::{self, ExecutionPreference, PinnedFile, ort_error},
};
use ort::{
    memory::{AllocationDevice, AllocatorType, MemoryInfo, MemoryType},
    session::Session,
    value::{DynValue, TensorValueType},
};
use std::path::Path;
use tokio_util::sync::CancellationToken;

pub(super) struct Auxiliary {
    session: Session,
    pub(super) device: &'static str,
}

impl Auxiliary {
    pub(super) fn load(
        root: &Path,
        graph: &PinnedFile,
        cancel: &CancellationToken,
    ) -> Result<Self> {
        let (session, device) = onnx_runtime::create_session(
            root,
            &root.join(&graph.path),
            &graph.sha256,
            ExecutionPreference::DirectMlThenCpu,
            cancel,
        )?;
        Ok(Self { session, device })
    }

    // Recompute the entire local inference, including any prior batches.
    // Never retry a cancellation or submit another generation job.
    pub(super) fn infer<T>(
        &mut self,
        root: &Path,
        graph: &PinnedFile,
        cancel: &CancellationToken,
        mut run: impl FnMut(&mut Self) -> Result<T>,
    ) -> Result<T> {
        let result = run(self);
        if self.device == "directml" && result.is_err() {
            onnx_runtime::stopped(cancel)?;
            let (session, device) = onnx_runtime::create_session(
                root,
                &root.join(&graph.path),
                &graph.sha256,
                ExecutionPreference::CpuOnly,
                cancel,
            )?;
            *self = Self { session, device };
            onnx_runtime::stopped(cancel)?;
            return run(self);
        }
        result
    }

    pub(super) fn run(
        &mut self,
        inputs: Vec<(&'static str, DynValue)>,
        name: &str,
        cancel: &CancellationToken,
    ) -> Result<DynValue> {
        let (options, _done) = onnx_runtime::run_options(cancel)?;
        let result = if self.device == "directml" {
            self.bound(inputs, name, &options)
        } else {
            self.session
                .run_with_options(inputs, &options)
                .and_then(|mut outputs| {
                    outputs
                        .remove(name)
                        .ok_or_else(|| ort::Error::new("Missing auxiliary output"))
                })
        };
        onnx_runtime::stopped(cancel)?;
        result.map_err(ort_error)
    }

    fn bound(
        &mut self,
        inputs: Vec<(&'static str, DynValue)>,
        name: &str,
        options: &ort::session::RunOptions,
    ) -> ort::Result<DynValue> {
        let mut binding = self.session.create_binding()?;
        for (key, input) in &inputs {
            binding.bind_input(*key, input)?;
        }
        let memory = MemoryInfo::new(
            AllocationDevice::DIRECTML,
            0,
            AllocatorType::Device,
            MemoryType::Default,
        )?;
        binding.bind_output_to_device(name, &memory)?;
        let mut outputs = self.session.run_binding_with_options(&binding, options)?;
        binding.synchronize_outputs()?;
        let tensor = outputs
            .remove(name)
            .ok_or_else(|| ort::Error::new("Missing DirectML output"))?
            .downcast::<TensorValueType<f32>>()?;
        Ok(tensor.to(AllocationDevice::CPU, 0)?.into_dyn())
    }
}
