//! Pinned download descriptors shared by setup planning and installation transactions.
use huiyu_core::error::{ApiError, Result};
use serde::Deserialize;
use std::path::Path;

#[derive(Clone, serde::Deserialize)]
pub struct PinnedDigest<S> {
    pub bytes: u64,
    pub sha256: S,
}

impl<S: AsRef<str>> PinnedDigest<S> {
    pub fn expected_sha256<'a>(
        bytes: u64,
        sha256: &'a S,
        alternates: &'a [Self],
        len: u64,
    ) -> Option<&'a str> {
        if len == bytes {
            return Some(sha256.as_ref());
        }
        alternates.iter().find(|pin| pin.bytes == len).map(|pin| pin.sha256.as_ref())
    }
}

#[derive(Clone, Deserialize)]
pub struct Artifact {
    #[serde(default)]
    pub kind: String,
    #[serde(alias = "filename")]
    pub path: String,
    pub url: String,
    pub bytes: u64,
    pub sha256: String,
    #[serde(default)]
    pub alternates: Vec<PinnedDigest<String>>,
    #[serde(default, rename = "gitBlobId")]
    pub git_blob_id: String,
    #[serde(default)]
    pub lfs: bool,
}
impl Artifact {
    pub fn plain(path: String, url: String, bytes: u64, sha256: String) -> Self {
        Self {
            kind: String::new(),
            path,
            url,
            bytes,
            sha256,
            alternates: vec![],
            git_blob_id: String::new(),
            lfs: false,
        }
    }

    pub fn expected_sha256(&self, len: u64) -> Option<&str> {
        PinnedDigest::expected_sha256(self.bytes, &self.sha256, &self.alternates, len)
    }
}

pub fn validate_artifacts(files: &[Artifact]) -> Result<()> {
    let valid_sha256 = |sha: &str| sha.len() == 64 && sha.bytes().all(|byte| byte.is_ascii_hexdigit());
    for file in files {
        let path = Path::new(&file.path);
        if path.is_absolute()
            || path
                .components()
                .any(|part| !matches!(part, std::path::Component::Normal(_)))
            || file.path.contains(['\\', ':'])
            || file.bytes == 0
            || !(valid_sha256(&file.sha256)
                || file.sha256.is_empty()
                    && file.git_blob_id.len() == 40
                    && file
                        .git_blob_id
                        .bytes()
                        .all(|byte| byte.is_ascii_hexdigit()))
            || !file.url.starts_with("https://")
        {
            return Err(ApiError::invalid("随包下载清单无效，请修复绘遇安装"));
        }
        let mut lengths = std::collections::HashSet::new();
        for pin in &file.alternates {
            if !valid_sha256(&file.sha256) || !valid_sha256(&pin.sha256)
                || pin.bytes == 0 || pin.bytes == file.bytes || !lengths.insert(pin.bytes)
            {
                return Err(ApiError::invalid("随包下载清单无效，请修复绘遇安装"));
            }
        }
    }
    Ok(())
}
