//! Pinned ONNX distributions and release receipts. This module never loads a DLL.
use crate::verified_file::{FileLease, PinnedFile, checked_file, integrity, reparse};
use huiyu_core::error::{ApiError, Result};
use serde::Deserialize;
use std::{fs, io::Read, path::{Path, PathBuf}, sync::LazyLock};
use tokio_util::sync::CancellationToken;

const DIRECTORY: &str = "_runners/onnxruntime";
pub const LIBRARY: &str = "onnxruntime.dll";
pub const RECEIPT: &str = "huiyu-ort-runtime.json";
pub const MANIFEST_JSON: &str =
    include_str!("../../../../tools/inference/managed-ort-runtime.windows-x64.json");

#[derive(Deserialize)]
pub struct Archive {
    #[serde(flatten)]
    pub file: PinnedFile,
    pub url: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    schema_version: u32,
    pub runtime_id: String,
    directory: String,
    pub library: String,
    pub download_bytes: u64,
    pub required_free_bytes: u64,
    pub minimum_windows_build: u64,
    pub archive: Archive,
    pub files: Vec<PinnedFile>,
    pub sources: serde_json::Value,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RuntimeKind {
    WebGpu,
    LegacyDirectMl,
}

impl RuntimeKind {
    pub fn id(self) -> &'static str {
        match self {
            Self::WebGpu => "ort-1.31.1-win-x64-webgpu",
            Self::LegacyDirectMl => "ort-1.24.4-win-x64-directml",
        }
    }

    fn files(self) -> Result<&'static [PinnedFile]> {
        static LEGACY_FILES: LazyLock<[PinnedFile; 2]> = LazyLock::new(|| {
            [
                PinnedFile {
                    path: LIBRARY.into(),
                    bytes: 17_328_152,
                    sha256: "e7eedec6a6f26dc39dc948276a75ef6d2bee3fff944d874ceed0bbd3b97bff40"
                        .into(),
                },
                PinnedFile {
                    path: "onnxruntime_providers_shared.dll".into(),
                    bytes: 22_040,
                    sha256: "265c8daf29637cb259cac8be9f08f2cd45f3883f0f0e4949cbfddd5b4cbec3b6"
                        .into(),
                },
            ]
        });
        match self {
            Self::WebGpu => Ok(&manifest()?.files),
            Self::LegacyDirectMl => Ok(&*LEGACY_FILES),
        }
    }

    pub fn verify(self, dir: &Path, cancel: &CancellationToken) -> Result<Vec<FileLease>> {
        self.files()?
            .iter()
            .map(|file| file.verify(dir, cancel))
            .collect()
    }
}

fn parse_manifest(json: &str) -> Result<Manifest> {
    let manifest: Manifest = serde_json::from_str(json)?;
    if manifest.schema_version != 1
        || manifest.directory != DIRECTORY
        || manifest.runtime_id != RuntimeKind::WebGpu.id()
        || manifest.library != LIBRARY
        || manifest.files.len() != 3
        || ![LIBRARY, "dxcompiler.dll", "DirectML.dll"]
            .iter()
            .all(|name| manifest.files.iter().any(|f| f.path == *name && f.valid()))
        || !manifest.archive.file.valid()
        || manifest.archive.file.path != "onnxruntime-node-1.31.1.tgz"
        || manifest.archive.url
            != "https://registry.npmjs.org/onnxruntime-node/-/onnxruntime-node-1.31.1.tgz"
        || manifest.download_bytes != manifest.archive.file.bytes
        || manifest.required_free_bytes < 256 * 1024 * 1024
        || manifest.required_free_bytes < manifest.download_bytes
        || manifest.minimum_windows_build != 19045
    {
        return Err(ApiError::invalid("ONNX Runtime 清单无效"));
    }
    Ok(manifest)
}

pub fn manifest() -> Result<&'static Manifest> {
    static MANIFEST: LazyLock<Result<Manifest>> = LazyLock::new(|| parse_manifest(MANIFEST_JSON));
    MANIFEST
        .as_ref()
        .map_err(|e| ApiError::new(e.status.as_u16(), &e.code, &e.message))
}

#[derive(Deserialize)]
pub struct AuxiliaryModel {
    id: String,
    pub path: String,
    pub revision: String,
    pub files: Vec<PinnedFile>,
}

pub fn auxiliary_model(id: &str) -> &'static AuxiliaryModel {
    #[derive(Deserialize)]
    struct AuxiliaryManifest {
        resources: Vec<AuxiliaryModel>,
    }
    static MODELS: LazyLock<AuxiliaryManifest> = LazyLock::new(|| {
        serde_json::from_str(include_str!(
            "../../../../tools/inference/managed-auxiliary-models.json"
        ))
        .expect("bundled auxiliary model manifest")
    });
    MODELS
        .resources
        .iter()
        .find(|model| model.id == id)
        .expect("bundled ONNX model")
}

pub fn runtime_dir(models_root: &Path) -> PathBuf {
    models_root.join(DIRECTORY)
}

pub fn is_installed(models_root: &Path) -> bool {
    installed_runtime_dir(&runtime_dir(models_root)).is_ok()
}

pub fn installed_runtime_dir(dir: &Path) -> Result<RuntimeKind> {
    let receipt = dir.join(RECEIPT);
    let receipt_meta = checked_file(&receipt)?;
    if receipt_meta.len() > 4096 {
        return Err(integrity(RECEIPT));
    }
    let reader = FileLease::open(&receipt)?.file;
    let receipt: serde_json::Value =
        serde_json::from_reader(std::io::BufReader::new(reader.take(4096)))?;
    if receipt["schemaVersion"] != 1 {
        return Err(integrity(RECEIPT));
    }
    let kind = [RuntimeKind::WebGpu, RuntimeKind::LegacyDirectMl]
        .into_iter()
        .find(|kind| receipt["runtimeId"] == kind.id())
        .ok_or_else(|| integrity(RECEIPT))?;
    let files = kind.files()?;
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let metadata = fs::symlink_metadata(entry.path())?;
        let name = entry.file_name();
        let binary = entry.path().extension().is_some_and(|extension| {
            extension.eq_ignore_ascii_case("dll") || extension.eq_ignore_ascii_case("exe")
        });
        if !metadata.is_file()
            || reparse(&metadata)
            || (binary && !files.iter().any(|file| name == file.path.as_str()))
        {
            return Err(ApiError::invalid(
                "ONNX Runtime 目录包含链接、子目录或未登记的二进制文件",
            ));
        }
    }
    for file in files {
        if !file.present(dir) {
            return Err(integrity(&file.path));
        }
    }
    Ok(kind)
}

pub fn verify_runtime_files(dir: &Path, cancel: &CancellationToken) -> Result<RuntimeKind> {
    let kind = installed_runtime_dir(dir)?;
    kind.verify(dir, cancel)?;
    Ok(kind)
}

#[cfg(any(test, feature = "test-support"))]
pub fn test_installation(models_root: &Path) {
    test_installation_kind(models_root, RuntimeKind::WebGpu);
}

#[cfg(any(test, feature = "test-support"))]
fn test_installation_kind(models_root: &Path, kind: RuntimeKind) {
    let dir = runtime_dir(models_root);
    fs::create_dir_all(&dir).unwrap();
    fs::write(
        dir.join(RECEIPT),
        serde_json::json!({
            "schemaVersion": 1, "runtimeId": kind.id()
        })
        .to_string(),
    )
    .unwrap();
    for file in kind.files().unwrap() {
        fs::File::create(dir.join(&file.path))
            .unwrap()
            .set_len(file.bytes)
            .unwrap();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_runtime_manifest_and_rejects_unsafe_entries() {
        assert_eq!(manifest().unwrap().download_bytes, 115_391_311);
        let mut json: serde_json::Value = serde_json::from_str(MANIFEST_JSON).unwrap();
        json["files"][1]["path"] = "../onnxruntime_providers_shared.dll".into();
        assert!(parse_manifest(&json.to_string()).is_err());
        let temp = tempfile::tempdir().unwrap();
        let dir = runtime_dir(temp.path());
        test_installation(temp.path());
        assert!(is_installed(temp.path()));
        assert!(verify_runtime_files(&dir, &CancellationToken::new()).is_err());
        fs::write(dir.join("extra.DLL"), b"extra").unwrap();
        assert!(!is_installed(temp.path()));
    }

    #[test]
    fn recognizes_legacy_runtime_with_its_own_file_pins() {
        let temp = tempfile::tempdir().unwrap();
        let dir = runtime_dir(temp.path());
        test_installation_kind(temp.path(), RuntimeKind::LegacyDirectMl);
        assert_eq!(
            installed_runtime_dir(&dir).unwrap(),
            RuntimeKind::LegacyDirectMl
        );
        assert!(is_installed(temp.path()));
        assert_eq!(
            verify_runtime_files(&dir, &CancellationToken::new())
                .unwrap_err()
                .code,
            "ONNX_INTEGRITY_FAILED"
        );
        fs::write(dir.join("dxcompiler.dll"), b"extra").unwrap();
        assert!(!is_installed(temp.path()));
    }
}
