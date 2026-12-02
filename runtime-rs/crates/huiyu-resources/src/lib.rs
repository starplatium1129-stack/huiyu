//! Installed resource packs and the assets served from them.
use huiyu_catalog::{catalog, maintenance};
use huiyu_core::{
    config, download_transport, error, file_identity, file_lock, file_paths, http_client,
    local_request as security, native_images, processes,
};
use huiyu_storage::authority as host;

pub mod live2d;
pub mod media_packs;
pub mod resources;
