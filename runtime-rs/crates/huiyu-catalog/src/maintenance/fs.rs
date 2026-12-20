//! Catalog maintenance keeps its own error type while sharing the checked
//! filesystem implementation with the CLI.
use super::{Error, Result};
use huiyu_core::checked_fs as inner;
use serde_json::Value;
use std::{
    fs::{self, File},
    path::Path,
};

impl From<inner::Error> for Error {
    fn from(error: inner::Error) -> Self {
        match error.code() {
            "MAINTENANCE_INVALID_JOURNAL" => Self::journal(error.message()),
            "MAINTENANCE_CONFLICT" => Self::conflict(error.message()),
            _ => Self::path(error.message()),
        }
    }
}

fn from_catalog(error: Error) -> inner::Error {
    match error.code.as_str() {
        "MAINTENANCE_INVALID_JOURNAL" => inner::Error::journal(error.message),
        "MAINTENANCE_CONFLICT" => inner::Error::conflict(error.message),
        _ => inner::Error::path(error.message),
    }
}

pub(crate) fn same(left: &Path, right: &Path) -> bool {
    inner::same(left, right)
}
pub(crate) fn within(root: &Path, file: &Path) -> bool {
    inner::within(root, file)
}
pub fn safe(path: &Path, directory: bool, missing: bool) -> Result<Option<fs::Metadata>> {
    inner::safe(path, directory, missing).map_err(Into::into)
}
pub(crate) fn directory_identity(path: &Path) -> Result<Value> {
    inner::directory_identity(path).map_err(Into::into)
}
pub fn read(path: &Path, missing: bool) -> Result<Option<Vec<u8>>> {
    inner::read(path, missing).map_err(Into::into)
}
pub fn read_limited(path: &Path, missing: bool, limit: Option<u64>) -> Result<Option<Vec<u8>>> {
    inner::read_limited(path, missing, limit).map_err(Into::into)
}
pub fn with_file<T>(
    path: &Path,
    missing: bool,
    read: impl FnOnce(&mut File, &fs::Metadata) -> Result<T>,
) -> Result<Option<T>> {
    inner::with_file(path, missing, |file, meta| {
        read(file, meta).map_err(from_catalog)
    })
    .map_err(Into::into)
}
pub(crate) fn metadata_bytes(path: &Path) -> Result<Vec<u8>> {
    inner::metadata_bytes(path).map_err(Into::into)
}
pub(crate) fn json(path: &Path) -> Result<Value> {
    inner::json(path).map_err(Into::into)
}
pub(crate) fn state(path: &Path) -> Result<Value> {
    inner::state(path).map_err(Into::into)
}
pub fn ensure(path: &Path) -> Result<()> {
    inner::ensure(path).map_err(Into::into)
}
pub fn sync(path: &Path) -> Result<()> {
    inner::sync(path).map_err(Into::into)
}
pub(crate) fn atomic(path: &Path, bytes: &[u8], parents: bool) -> Result<()> {
    inner::atomic(path, bytes, parents).map_err(Into::into)
}
pub fn write_json(path: &Path, value: &Value) -> Result<()> {
    inner::write_json(path, value).map_err(Into::into)
}
pub(crate) fn remove(path: &Path) -> Result<()> {
    inner::remove(path).map_err(Into::into)
}
