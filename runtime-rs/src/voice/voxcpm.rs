use super::{
    config::Settings,
    native::NativePcmStream,
    payload::Validated,
    queue::Permit,
    voxcpm_native::VoxCpmNative,
};
use crate::{control::{ControlService, VoiceCoexistKind}, error::Result};
use std::sync::Arc;
use tokio::time::Instant as Deadline;
use tokio_util::sync::CancellationToken;

pub(super) struct VoxCpm {
    native: Arc<VoxCpmNative>,
}

impl VoxCpm {
    pub fn new(settings: &Settings, cancel: CancellationToken) -> Arc<Self> {
        Arc::new(Self {
            native: VoxCpmNative::new(settings, cancel.child_token()),
        })
    }

    pub fn update_paths(&self, settings: &Settings) {
        self.native.update_paths(settings);
    }

    pub fn bind_control(&self, control: &Arc<ControlService>) {
        self.native.bind_control(control);
    }

    pub fn native_available(&self) -> bool {
        self.native.available()
    }

    pub fn native_ready(&self) -> bool {
        self.native.ready()
    }

    pub fn coexist_kind(&self) -> VoiceCoexistKind {
        if self.native.ready() || self.native.available() {
            return self.native.coexist_kind();
        }
        VoiceCoexistKind::VoxCpm2
    }

    pub fn files_present(&self) -> bool {
        self.native_available()
    }

    pub fn ready(&self) -> bool {
        self.native.ready()
    }

    pub async fn prepare_native(
        &self,
        value: &Validated,
        permit: &Permit,
        deadline: Deadline,
    ) -> Result<()> {
        self.native.execute(value, permit, deadline, false).await?;
        Ok(())
    }

    pub async fn synthesize_native(
        &self,
        value: &Validated,
        permit: &Permit,
        deadline: Deadline,
    ) -> Result<Vec<u8>> {
        self.native.execute(value, permit, deadline, true).await
    }

    pub async fn start_native_stream(
        &self,
        value: &Validated,
        permit: Permit,
        deadline: Deadline,
    ) -> Result<NativePcmStream> {
        self.native.start_stream(value, permit, deadline).await
    }

    pub async fn synthesize_speculative_native(
        &self,
        value: &Validated,
        permit: &Permit,
        cancel: &CancellationToken,
        deadline: Deadline,
    ) -> Result<Option<(Vec<u8>, u32)>> {
        self.native
            .synthesize_speculative(value, permit, cancel, deadline)
            .await
    }

    pub async fn retire(&self) -> Result<()> {
        self.native.retire().await
    }

    pub async fn close(&self) {
        self.native.close().await;
    }
}
