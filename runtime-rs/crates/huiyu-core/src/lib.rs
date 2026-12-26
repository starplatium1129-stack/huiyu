//! Shared runtime configuration, I/O and media primitives.
pub mod byte_buffer;
pub mod canonical;
pub mod checked_fs;
pub mod collation;
pub mod config;
pub mod download_transport;
pub mod error;
pub mod extract_7z;
pub mod extension_install;
pub mod file_identity;
pub mod file_lock;
pub mod file_paths;
pub mod host_memory;
pub mod http_body;
pub mod http_client;
pub mod http_media;
pub mod image_decode;
pub mod image_png;
pub mod image_resize;
pub mod inference_activity;
pub mod local_request;
pub mod mutex;
pub mod native_images;
pub mod processes;
pub mod request_key;
pub mod runtime_ports;
pub mod search_index;
pub mod search_semantics;
pub mod scheduling;
pub mod zip64;

#[cfg(windows)]
pub mod dpapi;
pub mod speculative;
