//! Resolve the optional built-in Live2D character pack against the installed desktop manifest.

use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::Read,
    path::{Path, PathBuf},
};

const MANIFEST: &str = "live2d-extension.json";
const EXTENSIONS: &str = "extensions";
const ASSETS_SUBDIR: &str = "assets/live2d";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PinnedFile {
    path: String,
    bytes: u64,
    sha256: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Manifest {
    schema_version: u32,
    version: String,
    directory: String,
    files: Vec<PinnedFile>,
}

fn is_reparse(metadata: &fs::Metadata) -> bool {
    if metadata.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }
    #[cfg(not(windows))]
    {
        false
    }
}

fn bundle_directory(name: &str) -> bool {
    name.strip_prefix("live2d-").is_some_and(|digest| {
        digest.len() == 24
            && digest
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    })
}

fn read_manifest(app: &Path) -> Option<Manifest> {
    let mut bytes = Vec::new();
    fs::File::open(huiyu_core::config::extension_root(app).join(MANIFEST))
        .ok()?
        .take(524_289)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() > 524_288 {
        return None;
    }
    let manifest: Manifest = serde_json::from_slice(&bytes).ok()?;
    let version: Vec<_> = manifest.version.split('.').collect();
    let mut names = HashSet::new();
    (manifest.schema_version == 1
        && version.len() == 3
        && version
            .iter()
            .all(|part| !part.is_empty() && part.len() <= 9 && part.bytes().all(|b| b.is_ascii_digit()))
        && bundle_directory(&manifest.directory)
        && (1..=1024).contains(&manifest.files.len())
        && manifest.files.iter().all(|file| {
            (1..=128 * 1024 * 1024).contains(&file.bytes)
                && file.sha256.len() == 64
                && file.sha256.bytes().all(|byte| byte.is_ascii_hexdigit())
                && file.path.starts_with("assets/live2d/")
                && file.path.split('/').all(|part| {
                    !part.is_empty()
                        && !part.starts_with('.')
                        && !part.ends_with('.')
                        && part
                            .chars()
                            .all(|c| c.is_ascii_alphanumeric() || "._-".contains(c)
                                || ('一'..='鿿').contains(&c))
                })
                && names.insert(file.path.to_ascii_lowercase())
        }))
    .then_some(manifest)
}

fn verify_file(path: &Path, expected: &PinnedFile) -> bool {
    let Ok(metadata) = fs::symlink_metadata(path) else {
        return false;
    };
    if is_reparse(&metadata) || !metadata.is_file() || metadata.len() != expected.bytes {
        return false;
    }
    let Ok(mut file) = fs::File::open(path) else {
        return false;
    };
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        match file.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => hasher.update(&buf[..n]),
            Err(_) => return false,
        }
    }
    hex::encode(hasher.finalize()).eq_ignore_ascii_case(&expected.sha256)
}

impl Manifest {
    fn ensure(&self, app: &Path, workspace: &Path) -> Option<PathBuf> {
        huiyu_core::extension_install::restore(
            app, workspace, "Live2D", &self.version, &self.directory,
            self.files.iter().map(|f| (f.path.as_str(), f.bytes)),
            |stage| self.verified(stage),
        )
    }

    fn destination(&self, workspace: &Path) -> PathBuf {
        workspace.join(EXTENSIONS).join(&self.directory)
    }

    fn verified(&self, root: &Path) -> bool {
        if root.ancestors().any(|path| {
            !fs::symlink_metadata(path)
                .is_ok_and(|metadata| metadata.is_dir() && !is_reparse(&metadata))
        }) {
            return false;
        }
        let mut files: HashMap<_, _> = self
            .files
            .iter()
            .map(|file| (root.join(&file.path), file))
            .collect();
        let directories: HashSet<_> = files
            .keys()
            .flat_map(|path| {
                path.ancestors()
                    .skip(1)
                    .take_while(|dir| *dir != root)
                    .map(Path::to_owned)
            })
            .collect();
        let mut pending = vec![root.to_owned()];
        while let Some(dir) = pending.pop() {
            let Ok(entries) = fs::read_dir(dir) else {
                return false;
            };
            for entry in entries {
                let Ok(entry) = entry else {
                    return false;
                };
                let path = entry.path();
                let Ok(metadata) = fs::symlink_metadata(&path) else {
                    return false;
                };
                if is_reparse(&metadata) {
                    return false;
                } else if metadata.is_dir() && directories.contains(&path) {
                    pending.push(path);
                } else if !metadata.is_file()
                    || files
                        .remove(&path)
                        .is_none_or(|file| !verify_file(&path, file))
                {
                    return false;
                }
            }
        }
        files.is_empty()
    }
}

/// Resolve the built-in Live2D root directory: prefers a verified versioned extension,
/// otherwise falls back to the bundled/local `default_builtins` path.
pub(super) fn resolve_builtins(app: &Path, workspace: &Path, default_builtins: PathBuf) -> PathBuf {
    if let Some(manifest) = read_manifest(app) {
        if let Some(destination) = manifest.ensure(app, workspace) {
            return destination.join(ASSETS_SUBDIR);
        }
    }
    default_builtins
}

pub(super) fn view(app: &Path, workspace: &Path, default_builtins: &Path) -> Option<Value> {
    let manifest = read_manifest(app)?;
    let target = manifest.destination(workspace);
    let has_bundled = default_builtins.join("nene/nene.model3.json").is_file()
        || default_builtins.join("natsume/natsume.model3.json").is_file();
    let state = if has_bundled || manifest.verified(&target)
        || manifest.verified(&target.with_file_name(format!("{}.repaired", manifest.directory))) {
        "ready"
    } else if fs::symlink_metadata(&target).is_ok() {
        "invalid"
    } else {
        "missing"
    };
    Some(json!({
        "state": state,
        "directory": workspace.join(EXTENSIONS),
        "version": manifest.version,
        "downloadUrl": format!(
            "https://github.com/starplatium1129-stack/huiyu/releases/download/v{0}/HUIYU-Live2D-{0}.zip",
            manifest.version
        ),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_verified_live2d_extension_and_falls_back_to_bundled() {
        let temporary = tempfile::tempdir().unwrap();
        let app = temporary.path().join("app");
        let workspace = temporary.path().join("workspace");
        let bundled = app.join("assets/live2d");
        fs::create_dir_all(&app).unwrap();
        let directory = "live2d-1234567890abcdef12345678";
        let model_bytes = br#"{"Version":3}"#;
        let extension = workspace.join("extensions").join(directory);
        let rel = "assets/live2d/nene/Motions_Tap外框_0.mp3";
        let manifest = json!({
            "schemaVersion": 1,
            "version": "1.3.1",
            "directory": directory,
            "files": [
                {"path": rel, "bytes": model_bytes.len(), "sha256": hex::encode(Sha256::digest(model_bytes))}
            ]
        });
        fs::write(app.join(MANIFEST), manifest.to_string()).unwrap();

        assert_eq!(resolve_builtins(&app, &workspace, bundled.clone()), bundled);
        assert_eq!(view(&app, &workspace, &bundled).unwrap()["state"], "missing");

        fs::create_dir_all(extension.join("assets/live2d/nene")).unwrap();
        fs::write(extension.join(rel), model_bytes).unwrap();
        assert_eq!(
            resolve_builtins(&app, &workspace, bundled.clone()),
            extension.join(ASSETS_SUBDIR)
        );
        assert_eq!(view(&app, &workspace, &bundled).unwrap()["state"], "ready");

        // Extra file invalidates
        let extra = extension.join("assets/live2d/nene/extra.txt");
        fs::write(&extra, b"extra").unwrap();
        assert_eq!(resolve_builtins(&app, &workspace, bundled.clone()), bundled);
        assert_eq!(view(&app, &workspace, &bundled).unwrap()["state"], "invalid");
        fs::remove_file(&extra).unwrap();

        // Tampered file invalidates
        fs::write(extension.join(rel), b"tampered").unwrap();
        assert_eq!(resolve_builtins(&app, &workspace, bundled.clone()), bundled);
        assert_eq!(view(&app, &workspace, &bundled).unwrap()["state"], "invalid");

        // Bundled fallback marks ready
        fs::create_dir_all(bundled.join("nene")).unwrap();
        fs::write(bundled.join("nene/nene.model3.json"), model_bytes).unwrap();
        assert_eq!(view(&app, &workspace, &bundled).unwrap()["state"], "ready");
    }
}
