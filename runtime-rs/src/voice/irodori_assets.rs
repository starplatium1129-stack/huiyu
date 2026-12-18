//! Fixed native package authority and an explicit source-build operator override.
use crate::error::Result;
use huiyu_voice::irodori::{Assets, Launch, missing_model, missing_runtime};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio_util::sync::CancellationToken;

pub(super) struct IrodoriAssets {
    workspace: PathBuf,
    development: Option<(PathBuf, PathBuf)>,
}

impl IrodoriAssets {
    pub(super) fn new(workspace: &Path) -> Arc<Self> {
        let development = (cfg!(debug_assertions)
            && std::env::var("AICS_IRODORI_DEV_OVERRIDE").as_deref() == Ok("1"))
        .then(|| {
            (
                std::env::var_os("AICS_IRODORI_NATIVE_BIN")
                    .map(PathBuf::from)
                    .unwrap_or_default(),
                std::env::var_os("AICS_IRODORI_MODEL")
                    .map(PathBuf::from)
                    .unwrap_or_default(),
            )
        });
        Arc::new(Self {
            workspace: workspace.to_path_buf(),
            development,
        })
    }
}

impl Assets for IrodoriAssets {
    fn presence(&self) -> (bool, bool) {
        if let Some((executable, model)) = &self.development {
            return (
                executable.is_absolute() && executable.is_file(),
                model.is_absolute()
                    && model.extension().is_some_and(|s| s == "gguf")
                    && model
                        .metadata()
                        .is_ok_and(|meta| meta.is_file() && meta.len() == 1_647_491_296),
            );
        }
        huiyu_runtime_distribution::irodori::presence(&self.workspace)
    }

    fn resolve(&self, cancel: &CancellationToken) -> Result<Launch> {
        if let Some((executable, model)) = &self.development {
            if !self.presence().0 {
                return Err(missing_runtime());
            }
            if !self.presence().1 {
                return Err(missing_model());
            }
            return Launch::pinned(
                executable.canonicalize()?,
                model.canonicalize()?,
                Arc::new(()),
            );
        }
        let lease = Arc::new(huiyu_runtime_distribution::irodori::installed_paths(
            &self.workspace,
            cancel,
        )?);
        Launch::pinned(lease.executable.clone(), lease.model.clone(), lease)
    }
}
