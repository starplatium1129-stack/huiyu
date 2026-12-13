//! Resolve the optional Python resources against the installed desktop manifest.

use crate::{
    error::{ApiError, Result},
    onnx_runtime::{PinnedFile, reparse},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::Read,
    path::{Path, PathBuf},
};
use tokio_util::sync::CancellationToken;

const MANIFEST: &str = "python-extension.json";
const EXTENSIONS: &str = "extensions";
pub(crate) const WORKER: &str = "tools/inference/adapter_worker.py";
pub(crate) const GUIDANCE: &str =
    "此模型需要配套扩展。请重新检测以修复，仍不可用时在控制室获取匹配版本。";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Manifest {
    schema_version: u32,
    version: String,
    directory: String,
    files: Vec<PinnedFile>,
}

fn bundle_directory(name: &str) -> bool {
    name.strip_prefix("python-").is_some_and(|digest| {
        digest.len() == 24
            && digest.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    })
}

fn read_manifest(app: &Path) -> Option<Manifest> {
    let mut bytes = Vec::new();
    fs::File::open(huiyu_core::config::extension_root(app).join(MANIFEST)).ok()?.take(65_537).read_to_end(&mut bytes).ok()?;
    if bytes.len() > 65_536 { return None; }
    let manifest: Manifest = serde_json::from_slice(&bytes).ok()?;
    let version: Vec<_> = manifest.version.split('.').collect();
    let mut names = HashSet::new();
    (manifest.schema_version == 1
        && version.len() == 3
        && version.iter().all(|part| !part.is_empty() && part.len() <= 9
            && part.bytes().all(|byte| byte.is_ascii_digit()))
        && bundle_directory(&manifest.directory)
        && (1..=256).contains(&manifest.files.len())
        && manifest.files.iter().all(|file| {
            (1..=16 * 1024 * 1024).contains(&file.bytes)
                && file.sha256.len() == 64
                && file.sha256.bytes().all(|byte| byte.is_ascii_hexdigit())
                && file.path.split('/').all(|part| {
                    !part.is_empty() && !part.starts_with('.') && !part.ends_with('.')
                        && part.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
                })
                && names.insert(file.path.to_ascii_lowercase())
        })
        && names.contains(WORKER))
    .then_some(manifest)
}

impl Manifest {
    fn ensure(&self, app: &Path, workspace: &Path) -> Option<PathBuf> {
        huiyu_core::extension_install::restore(
            app, workspace, "Python", &self.version, &self.directory,
            self.files.iter().map(|f| (f.path.as_str(), f.bytes)),
            |stage| self.verified(stage),
        )
    }

    fn destination(&self, workspace: &Path) -> PathBuf {
        workspace.join(EXTENSIONS).join(&self.directory)
    }

    fn verified(&self, root: &Path) -> bool {
        if root.ancestors().any(|path| {
            !fs::symlink_metadata(path).is_ok_and(|metadata| metadata.is_dir() && !reparse(&metadata))
        }) {
            return false;
        }
        let mut files: HashMap<_, _> = self.files.iter()
            .map(|file| (root.join(&file.path), file))
            .collect();
        let directories: HashSet<_> = files.keys().flat_map(|path| {
            path.ancestors().skip(1).take_while(|dir| *dir != root).map(Path::to_owned)
        }).collect();
        let cancel = CancellationToken::new();
        let mut pending = vec![root.to_owned()];
        while let Some(dir) = pending.pop() {
            let Ok(entries) = fs::read_dir(dir) else { return false; };
            for entry in entries {
                let Ok(entry) = entry else { return false; };
                let path = entry.path();
                let Ok(metadata) = fs::symlink_metadata(&path) else { return false; };
                if reparse(&metadata) {
                    return false;
                } else if metadata.is_dir() && directories.contains(&path) {
                    pending.push(path);
                } else if !metadata.is_file() || files.remove(&path)
                    .is_none_or(|file| file.verify_full(root, &cancel).is_err()) {
                    return false;
                }
            }
        }
        files.is_empty()
    }
}

pub(crate) fn root(app: &Path, workspace: &Path) -> PathBuf {
    if let Some(manifest) = read_manifest(app) {
        if let Some(destination) = manifest.ensure(app, workspace) {
            return destination;
        }
    }
    app.to_owned()
}

pub(crate) fn require(app: &Path, workspace: &Path) -> Result<PathBuf> {
    let root = root(app, workspace);
    if root == app && (huiyu_core::config::extension_root(app).join(MANIFEST).exists() || !root.join(WORKER).is_file()) {
        return Err(unavailable());
    }
    Ok(root)
}

pub(crate) fn unavailable() -> ApiError {
    ApiError::new(409, "PYTHON_EXTENSION_REQUIRED", GUIDANCE)
}

fn managed_directory(name: &str) -> bool {
    bundle_directory(name.strip_suffix(".repaired").unwrap_or(name))
}

pub(crate) fn managed_worker(path: &Path, workspace: &Path) -> bool {
    let Ok(tail) = path.strip_prefix(workspace.join(EXTENSIONS)) else { return false; };
    let Some(directory) = tail.components().next().and_then(|part| part.as_os_str().to_str()) else { return false; };
    managed_directory(directory) && tail == Path::new(directory).join(WORKER)
}

pub(crate) fn check_worker(app: &Path, worker: &Path) -> Result<()> {
    let Some(bundle) = worker.ancestors().nth(3) else { return Ok(()); };
    if bundle == app && huiyu_core::config::extension_root(app).join(MANIFEST).exists() {
        // Older installations may still have scripts at the old payload path.
        return Err(unavailable());
    }
    if bundle.parent().is_some_and(|parent| parent.ends_with(EXTENSIONS))
        && bundle.file_name().and_then(|name| name.to_str()).is_some_and(managed_directory)
    {
        if !read_manifest(app).is_some_and(|manifest| {
            (bundle.ends_with(&manifest.directory)
                || bundle.ends_with(format!("{}.repaired", manifest.directory)))
                && manifest.verified(bundle)
        }) {
            return Err(unavailable());
        }
    }
    Ok(())
}

/// One readiness snapshot, never a worker launch permit. Keep the UI
/// state and receipt lookup on the same verified manifest and bundle directory.
pub(crate) struct Inspection {
    app: PathBuf,
    workspace: PathBuf,
    pub(crate) worker: PathBuf,
    pub(crate) view: Option<Value>,
}

impl Inspection {
    pub(crate) fn worker_for(&self, app: &Path, workspace: &Path) -> Option<PathBuf> {
        (self.app == app && self.workspace == workspace).then(|| self.worker.clone())
    }
}

pub(crate) fn inspect(app: &Path, workspace: &Path) -> Inspection {
    let mut worker = app.join(WORKER);
    let view = read_manifest(app).map(|manifest| {
        let target = manifest.destination(workspace);
        let state = if let Some(target) = manifest.ensure(app, workspace) {
            worker = target.join(WORKER);
            "ready"
        } else if fs::symlink_metadata(&target).is_ok() {
            "invalid"
        } else {
            "missing"
        };
        json!({
            "state": state,
            "versionMismatch": state == "missing" && huiyu_core::extension_install::previous_version(workspace, bundle_directory),
            "directory": workspace.join(EXTENSIONS),
            "version": manifest.version,
            "downloadUrl": format!("https://github.com/starplatium1129-stack/huiyu/releases/download/v{0}/HUIYU-Python-{0}.zip", manifest.version),
        })
    });
    Inspection { app: app.to_owned(), workspace: workspace.to_owned(), worker, view }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};

    #[test]
    fn loads_only_the_complete_and_verified_optional_bundle() {
        let temporary = tempfile::tempdir().unwrap();
        let app = temporary.path().join("app");
        let workspace = temporary.path().join("workspace");
        fs::create_dir(&app).unwrap();
        let directory = "python-1234567890abcdef12345678";
        let payload = b"pinned worker";
        let extension = workspace.join("extensions").join(directory);
        let script = extension.join(WORKER);
        let manifest = json!({
            "schemaVersion": 1, "version": "1.3.1", "directory": directory,
            "files": [{"path":WORKER, "bytes":payload.len(),
                "sha256":hex::encode(Sha256::digest(payload))}]
        });
        fs::write(app.join(MANIFEST), manifest.to_string()).unwrap();
        assert_eq!(root(&app, &workspace), app);
        assert_eq!(require(&app, &workspace).unwrap_err().code, "PYTHON_EXTENSION_REQUIRED");
        assert_eq!(inspect(&app, &workspace).view.unwrap()["state"], "missing");
        fs::create_dir_all(script.parent().unwrap()).unwrap();
        assert_eq!(inspect(&app, &workspace).view.unwrap()["state"], "invalid");
        fs::write(&script, payload).unwrap();
        assert_eq!(require(&app, &workspace).unwrap(), extension);
        assert!(managed_worker(&script, &workspace));
        assert!(!managed_worker(&app.join(WORKER), &workspace));
        assert!(check_worker(&app, &script).is_ok());
        assert!(check_worker(&app, &app.join(WORKER)).is_err());
        let inspection = inspect(&app, &workspace);
        assert_eq!(inspection.worker_for(&app, &workspace).unwrap(), script);
        assert!(inspection.worker_for(&app, temporary.path()).is_none());
        assert!(inspection.worker_for(temporary.path(), &workspace).is_none());
        assert_eq!(inspection.view.unwrap()["state"], "ready");
        let unlisted = script.with_file_name("extra.py");
        fs::write(&unlisted, b"unused").unwrap();
        assert_eq!(inspect(&app, &workspace).view.unwrap()["state"], "invalid");
        fs::remove_file(unlisted).unwrap();
        fs::write(&script, b"edited worker").unwrap();
        let inspection = inspect(&app, &workspace);
        assert_eq!(inspection.worker, app.join(WORKER));
        assert_eq!(inspection.view.unwrap()["state"], "invalid");
        assert_eq!(root(&app, &workspace), app);
        assert!(check_worker(&app, &script).is_err());
        let repaired = extension.with_file_name(format!("{directory}.repaired")).join(WORKER);
        fs::create_dir_all(repaired.parent().unwrap()).unwrap();
        fs::write(&repaired, payload).unwrap();
        assert!(managed_worker(&repaired, &workspace));
        assert_eq!(inspect(&app, &workspace).worker, repaired);
        assert!(check_worker(&app, &repaired).is_ok());
        fs::write(&repaired, b"edited worker").unwrap();
        assert!(check_worker(&app, &repaired).is_err());
    }
}
