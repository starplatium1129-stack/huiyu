//! Trusted desktop release metadata for optional single-architecture CUDA DLLs.

use crate::{error::{ApiError, Result}, verified_file::{PinnedFile, stopped}};
use serde::Deserialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{collections::HashSet, fs::File, io::{Read, Write}, path::{Path, PathBuf}};
use tokio_util::sync::CancellationToken;

pub const STOCK_RUNTIME: &str = "sdcpp-master-1199-6f3aac6-cuda12";
const MIN_DRIVER: [u32; 2] = [572, 61];
const MANIFEST: &str = "sdcpp-accelerators.json";
pub const LIBRARY: &str = "stable-diffusion.dll";
pub const ARCHIVE: &str = "stable-diffusion.dll.br";

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CompanionDll {
    pub name: String,
    pub bytes: u64,
    pub sha256: String,
    pub archive_bytes: u64,
    pub archive_sha256: String,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Accelerator {
    pub architecture: String,
    pub bytes: u64,
    pub sha256: String,
    pub archive_bytes: u64,
    pub archive_sha256: String,
    #[serde(default)]
    pub dlls: Vec<CompanionDll>,
    #[serde(skip)]
    version: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Manifest {
    schema_version: u32,
    version: String,
    stock_runtime: String,
    variants: Vec<Accelerator>,
}

fn parse(bytes: &[u8]) -> Option<Manifest> {
    let mut manifest: Manifest = serde_json::from_slice(bytes).ok()?;
    let version: Vec<_> = manifest.version.split('.').collect();
    if manifest.schema_version != 1 || manifest.stock_runtime != STOCK_RUNTIME
        || version.len() != 3
        || version.iter().any(|part| part.is_empty() || part.len() > 9 || !part.bytes().all(|c| c.is_ascii_digit()))
        || manifest.variants.len() > 4
    {
        return None;
    }
    let valid_sha256 = |hash: &str| hash.len() == 64
        && hash.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte));
    let valid_dll_name = |name: &str| !name.is_empty()
        && name.len() <= 128
        && name.to_ascii_lowercase().ends_with(".dll")
        && !name.contains(['/', '\\', ':', '\0'])
        && !name.contains("..")
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'));
    let mut seen = HashSet::new();
    for entry in &mut manifest.variants {
        if !matches!(entry.architecture.as_str(), "sm80" | "sm86" | "sm89" | "sm120")
            || !seen.insert(entry.architecture.clone())
            || !(1..=256 * 1024 * 1024).contains(&entry.bytes)
            || !(1..=256 * 1024 * 1024).contains(&entry.archive_bytes)
            || !valid_sha256(&entry.sha256)
            || !valid_sha256(&entry.archive_sha256)
            || entry.dlls.len() > 16
        {
            return None;
        }
        let mut seen_dlls = HashSet::new();
        for dll in &entry.dlls {
            if !valid_dll_name(&dll.name)
                || !seen_dlls.insert(dll.name.to_ascii_lowercase())
                || !(1..=256 * 1024 * 1024).contains(&dll.bytes)
                || !(1..=256 * 1024 * 1024).contains(&dll.archive_bytes)
                || !valid_sha256(&dll.sha256)
                || !valid_sha256(&dll.archive_sha256)
            {
                return None;
            }
        }
        entry.version.clone_from(&manifest.version);
    }
    Some(manifest)
}

pub fn manifest_bytes(app: &Path) -> Option<Vec<u8>> {
    let mut bytes = Vec::new();
    File::open(huiyu_core::config::extension_root(app).join(MANIFEST)).ok()?.take(16_385).read_to_end(&mut bytes).ok()?;
    (bytes.len() <= 16_384).then_some(bytes)
}

fn architecture(capability: (i32, i32)) -> Option<&'static str> {
    match capability {
        (8, 0) => Some("sm80"),
        (8, 6) => Some("sm86"),
        (8, 9) => Some("sm89"),
        (12, 0) => Some("sm120"),
        _ => None,
    }
}

fn select(manifest: Manifest, capability: (i32, i32)) -> Option<Accelerator> {
    let required = architecture(capability)?;
    manifest.variants.into_iter().find(|entry| entry.architecture == required)
}

pub fn for_device(app: &Path, capability: (i32, i32)) -> Option<Accelerator> {
    if let Some(unified) = crate::native_runners::load_unified_manifest(app)
        && let Some(required) = architecture(capability)
        && let Some(entry) = unified
            .sdcpp_variants
            .into_iter()
            .find(|v| v.architecture == required)
    {
        let mut dlls = Vec::with_capacity(entry.dlls.len());
        for dll in entry.dlls {
            let (Some(archive_bytes), Some(archive_sha256)) = (dll.archive_bytes, dll.archive_sha256) else {
                return None;
            };
            dlls.push(CompanionDll {
                name: dll.name,
                bytes: dll.bytes,
                sha256: dll.sha256,
                archive_bytes,
                archive_sha256,
            });
        }
        return Some(Accelerator {
            architecture: entry.architecture,
            bytes: entry.bytes,
            sha256: entry.sha256,
            archive_bytes: entry.archive_bytes,
            archive_sha256: entry.archive_sha256,
            dlls,
            version: unified.version,
        });
    }
    select(parse(&manifest_bytes(app)?)?, capability)
}

fn reported_device(hardware: &Value) -> Option<(i32, i32)> {
    let [gpu] = hardware["devices"].as_array()?.as_slice() else { return None; };
    let (major, minor) = gpu["computeCapability"].as_str()?.split_once('.')?;
    let mut driver = gpu["driverVersion"].as_str()?.split('.');
    let version = [driver.next()?.parse().ok()?, driver.next()?.parse().ok()?];
    if version < MIN_DRIVER {
        return None;
    }
    Some((major.parse().ok()?, minor.parse().ok()?))
}

pub fn recommended(app: &Path, hardware: &Value) -> Option<Accelerator> {
    if std::env::var_os("AICS_SDCPP_ADA").as_deref() == Some(std::ffi::OsStr::new("0"))
        || ["CUDA_VISIBLE_DEVICES", "CUDA_DEVICE_ORDER"].iter().any(|key| {
            std::env::var_os(key).is_some_and(|value| !value.is_empty())
        })
    {
        return None;
    }
    for_device(app, reported_device(hardware)?)
}

impl Accelerator {
    pub fn url(&self) -> String {
        format!(
            "https://github.com/starplatium1129-stack/huiyu/releases/download/v{0}/HUIYU-sdcpp-{1}-{0}.dll.br",
            self.version, self.architecture
        )
    }

    pub fn companion_url(&self, dll_name: &str) -> String {
        format!(
            "https://github.com/starplatium1129-stack/huiyu/releases/download/v{0}/HUIYU-sdcpp-{1}-{0}-{2}.br",
            self.version, self.architecture, dll_name
        )
    }

    pub fn total_download_bytes(&self) -> u64 {
        self.archive_bytes
            .saturating_add(self.dlls.iter().map(|d| d.archive_bytes).sum())
    }

    pub fn total_installed_bytes(&self) -> u64 {
        self.bytes
            .saturating_add(self.dlls.iter().map(|d| d.bytes).sum())
    }

    pub fn path(&self, runners: &Path) -> PathBuf {
        runners.join("sd-cpp-acceleration").join(&self.architecture).join(&self.sha256)
    }

    pub fn installed(&self, runners: &Path, cancel: &CancellationToken) -> bool {
        let dir = self.path(runners);
        let file = PinnedFile { path: LIBRARY.into(), bytes: self.bytes, sha256: self.sha256.clone() };
        if file.verify(&dir, cancel).is_err() {
            return false;
        }
        self.dlls.iter().all(|dll| {
            PinnedFile {
                path: dll.name.clone(),
                bytes: dll.bytes,
                sha256: dll.sha256.clone(),
            }
            .verify(&dir, cancel)
            .is_ok()
        })
    }

    pub fn install(&self, runners: &Path, cancel: &CancellationToken) -> Result<()> {
        let target = self.path(runners);
        let archive = PinnedFile {
            path: ARCHIVE.into(), bytes: self.archive_bytes, sha256: self.archive_sha256.clone(),
        }.verify_full(&target, cancel)?;
        self.unpack_one(&archive.file, &target, LIBRARY, self.bytes, &self.sha256, cancel)?;
        for dll in &self.dlls {
            let comp = PinnedFile {
                path: format!("{}.br", dll.name),
                bytes: dll.archive_bytes,
                sha256: dll.archive_sha256.clone(),
            }
            .verify_full(&target, cancel)?;
            self.unpack_one(&comp.file, &target, &dll.name, dll.bytes, &dll.sha256, cancel)?;
        }
        Ok(())
    }

    #[cfg(test)]
    fn unpack(&self, source: impl Read, target: &Path, cancel: &CancellationToken) -> Result<()> {
        self.unpack_one(source, target, LIBRARY, self.bytes, &self.sha256, cancel)
    }

    fn unpack_one(
        &self,
        source: impl Read,
        target: &Path,
        dest_name: &str,
        expected_bytes: u64,
        expected_sha256: &str,
        cancel: &CancellationToken,
    ) -> Result<()> {
        let invalid = || ApiError::new(409, "ACCELERATOR_UNVERIFIED", "单架构加速包解压后校验不符");
        let mut decoder = brotli::Decompressor::new(source, 128 * 1024);
        let mut staging = tempfile::NamedTempFile::new_in(target)?;
        let mut buf = vec![0; 256 * 1024];
        let mut digest = Sha256::new();
        let mut written = 0;
        loop {
            stopped(cancel)?;
            let count = decoder.read(&mut buf).map_err(|_| invalid())?;
            if count == 0 { break; }
            written += count as u64;
            if written > expected_bytes { return Err(invalid()); }
            let chunk = &buf[..count];
            digest.update(chunk);
            staging.write_all(chunk)?;
        }
        if written != expected_bytes || hex::encode(digest.finalize()) != expected_sha256 {
            return Err(invalid());
        }
        staging.as_file_mut().sync_all()?;
        stopped(cancel)?;
        staging.persist(target.join(dest_name)).map_err(|failure| failure.error)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn manifest() -> Value {
        let variants = ["sm80","sm86","sm89","sm120"].map(|architecture|
            json!({"architecture":architecture,"bytes":20000000,"sha256":"a".repeat(64),
                "archiveBytes":12000000,"archiveSha256":"b".repeat(64)}));
        json!({"schemaVersion":1,"version":"1.4.0","stockRuntime":STOCK_RUNTIME,
            "variants": variants})
    }

    #[test]
    fn selects_exact_architectures_with_no_cross_gpu_or_legacy_driver_fallback() {
        for (capability, sm) in [((8,0),"sm80"),((8,6),"sm86"),((8,9),"sm89"),((12,0),"sm120")] {
            let selected = select(parse(manifest().to_string().as_bytes()).unwrap(), capability).unwrap();
            assert_eq!(selected.architecture, sm);
            assert!(selected.url().ends_with(&format!("HUIYU-sdcpp-{sm}-1.4.0.dll.br")));
        }
        assert!(select(parse(manifest().to_string().as_bytes()).unwrap(), (8, 7)).is_none());
        assert!(reported_device(&json!({"devices":[]})).is_none());
        let gpu = json!({"computeCapability":"8.9","driverVersion":"572.61"});
        assert_eq!(reported_device(&json!({"devices":[gpu.clone()]})), Some((8,9)));
        assert!(reported_device(&json!({"devices":[gpu.clone(),gpu]})).is_none());
        assert!(reported_device(&json!({"devices":[{"computeCapability":"8.9","driverVersion":"528.33"}]})).is_none());
    }

    #[test]
    fn rejects_unbound_archives_and_duplicate_architectures() {
        for (key, value) in [("architecture", json!("../sm89")), ("architecture", json!("sm86")),
            ("url", json!("https://example.com/other.dll")), ("sha256", json!("invalid"))]
        {
            let mut bad = manifest();
            bad["variants"][0][key] = value;
            assert!(parse(bad.to_string().as_bytes()).is_none());
        }
    }

    #[test]
    fn only_publishes_a_verified_decompression() {
        let mut exact = select(parse(manifest().to_string().as_bytes()).unwrap(), (8,9)).unwrap();
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let payload = b"single-architecture DLL fixture";
        let mut compressed = Vec::new();
        brotli::CompressorWriter::new(&mut compressed, 1024, 6, 20).write_all(payload).unwrap();
        let token = CancellationToken::new();
        exact.bytes = payload.len() as u64;
        assert!(exact.unpack(compressed.as_slice(), root, &token).is_err());
        assert!(!root.join(LIBRARY).exists());
        exact.sha256 = hex::encode(Sha256::digest(payload));
        exact.unpack(compressed.as_slice(), root, &token).unwrap();
        assert_eq!(std::fs::read(root.join(LIBRARY)).unwrap(), payload);
        token.cancel();
        assert!(exact.unpack(compressed.as_slice(), root, &token).is_err());
        assert_eq!(std::fs::read(root.join(LIBRARY)).unwrap(), payload);
    }
}
