//! Resolve the optional QQ SDK extension against the installed desktop manifest.

use crate::onnx_runtime::{PinnedFile, reparse};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::Read,
    path::{Path, PathBuf},
};
use tokio_util::sync::CancellationToken;

const MANIFEST: &str = "qq-extension.json";
const EXTENSIONS: &str = "extensions";
pub(crate) const NODE: &str = "qq-sdk/node.exe";
pub(crate) const WORKER: &str = "qq-sdk/sdk-worker.mjs";
pub(crate) const GUIDANCE: &str =
    "未安装对应版本的 QQ 扩展，请先在控制室「手机聊天 · QQ」下载解压后重启绘遇";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Manifest {
    schema_version: u32,
    version: String,
    directory: String,
    files: Vec<PinnedFile>,
}

fn bundle_directory(name: &str) -> bool {
    name.strip_prefix("qq-").is_some_and(|digest| {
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
        .take(262_145)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() > 262_144 {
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
        && (1..=512).contains(&manifest.files.len())
        && manifest.files.iter().all(|file| {
            (1..=256 * 1024 * 1024).contains(&file.bytes)
                && file.sha256.len() == 64
                && file.sha256.bytes().all(|byte| byte.is_ascii_hexdigit())
                && file.path.split('/').all(|part| {
                    !part.is_empty()
                        && !part.starts_with('.')
                        && !part.ends_with('.')
                        && part
                            .bytes()
                            .all(|byte| byte.is_ascii_alphanumeric() || b"._-@".contains(&byte))
                })
                && names.insert(file.path.to_ascii_lowercase())
        })
        && names.contains(NODE)
        && names.contains(WORKER))
    .then_some(manifest)
}

impl Manifest {
    fn ensure(&self, app: &Path, workspace: &Path) -> Option<PathBuf> {
        huiyu_core::extension_install::restore(
            app, workspace, "QQ", &self.version, &self.directory,
            self.files.iter().map(|f| (f.path.as_str(), f.bytes)),
            |stage| self.verified(stage),
        )
    }

    fn destination(&self, workspace: &Path) -> PathBuf {
        workspace.join(EXTENSIONS).join(&self.directory)
    }

    fn verified(&self, root: &Path) -> bool {
        self.verified_tree(root, root)
    }

    fn verified_tree(&self, root: &Path, tree: &Path) -> bool {
        if tree.ancestors().any(|path| {
            !fs::symlink_metadata(path)
                .is_ok_and(|metadata| metadata.is_dir() && !reparse(&metadata))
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
        let cancel = CancellationToken::new();
        let mut pending = vec![tree.to_owned()];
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
                if reparse(&metadata) {
                    return false;
                } else if metadata.is_dir() && directories.contains(&path) {
                    pending.push(path);
                } else if !metadata.is_file()
                    || files
                        .remove(&path)
                        .is_none_or(|file| file.verify_full(root, &cancel).is_err())
                {
                    return false;
                }
            }
        }
        files.is_empty()
    }
}

fn bundled(app: &Path, manifest: Option<&Manifest>) -> Option<(PathBuf, PathBuf)> {
    let extensions = huiyu_core::config::extension_root(app);
    let node = if extensions == app {
        app.join(NODE)
    } else {
        extensions.parent()?.join("Engine/Node/node.exe")
    };
    let worker = extensions.join(WORKER);
    if !node.is_file() { return None; }
    if worker.is_file() { return Some((node, worker)); }
    // A pre-split installation may already own a complete SDK. Verify only
    // its subtree (gateway also holds compatibility shims and user files).
    let legacy = extensions.parent()?.join("gateway");
    (extensions != app && manifest?.verified_tree(&legacy, &legacy.join("qq-sdk")))
        .then(|| (node, legacy.join(WORKER)))
}

/// Resolve `(node.exe, sdk-worker.mjs)` for packaged desktop installs.
/// Prefers a verified versioned extension; falls back to legacy bundled `app/qq-sdk` when present.
pub(crate) fn resolve(app: &Path, workspace: &Path) -> Option<(PathBuf, PathBuf)> {
    let manifest = read_manifest(app);
    if let Some(manifest) = &manifest {
        if let Some(destination) = manifest.ensure(app, workspace) {
            return Some((destination.join(NODE), destination.join(WORKER)));
        }
    }
    bundled(app, manifest.as_ref())
}

pub(crate) fn view(app: &Path, workspace: &Path) -> Option<Value> {
    let manifest = read_manifest(app)?;
    let target = manifest.destination(workspace);
    let state = if manifest.ensure(app, workspace).is_some()
        || bundled(app, Some(&manifest)).is_some()
    {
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
            "https://github.com/starplatium1129-stack/huiyu/releases/download/v{0}/HUIYU-QQ-{0}.zip",
            manifest.version
        ),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};

    #[test]
    fn loads_only_complete_verified_qq_extension_and_supports_legacy_bundled() {
        let temporary = tempfile::tempdir().unwrap();
        let app = temporary.path().join("app");
        let workspace = temporary.path().join("workspace");
        fs::create_dir(&app).unwrap();
        let directory = "qq-1234567890abcdef12345678";
        let node_bytes = b"fake-node-exe";
        let worker_bytes = b"console.log('ok')";
        let sdk_bytes = b"module.exports = {}";
        let extension = workspace.join("extensions").join(directory);
        let manifest = json!({
            "schemaVersion": 1,
            "version": "1.3.1",
            "directory": directory,
            "files": [
                {"path": NODE, "bytes": node_bytes.len(), "sha256": hex::encode(Sha256::digest(node_bytes))},
                {"path": WORKER, "bytes": worker_bytes.len(), "sha256": hex::encode(Sha256::digest(worker_bytes))},
                {"path": "qq-sdk/node_modules/@tencent-connect/qqbot-nodejs/package.json", "bytes": sdk_bytes.len(), "sha256": hex::encode(Sha256::digest(sdk_bytes))}
            ]
        });
        fs::write(app.join(MANIFEST), manifest.to_string()).unwrap();

        assert!(resolve(&app, &workspace).is_none());
        assert_eq!(view(&app, &workspace).unwrap()["state"], "missing");

        // Partial install -> invalid
        fs::create_dir_all(extension.join("qq-sdk/node_modules/@tencent-connect/qqbot-nodejs")).unwrap();
        fs::write(extension.join(NODE), node_bytes).unwrap();
        assert!(resolve(&app, &workspace).is_none());
        assert_eq!(view(&app, &workspace).unwrap()["state"], "invalid");

        // Complete verified install -> ready
        fs::write(extension.join(WORKER), worker_bytes).unwrap();
        fs::write(extension.join("qq-sdk/node_modules/@tencent-connect/qqbot-nodejs/package.json"), sdk_bytes).unwrap();
        let (node, worker) = resolve(&app, &workspace).expect("verified qq extension");
        assert_eq!(node, extension.join(NODE));
        assert_eq!(worker, extension.join(WORKER));
        assert_eq!(view(&app, &workspace).unwrap()["state"], "ready");

        // Extra unlisted file -> invalid
        let extra = extension.join("qq-sdk/extra.js");
        fs::write(&extra, b"unlisted").unwrap();
        assert!(resolve(&app, &workspace).is_none());
        assert_eq!(view(&app, &workspace).unwrap()["state"], "invalid");
        fs::remove_file(&extra).unwrap();

        // Tampered file -> invalid
        fs::write(extension.join(WORKER), b"tampered").unwrap();
        assert!(resolve(&app, &workspace).is_none());
        assert_eq!(view(&app, &workspace).unwrap()["state"], "invalid");

        // Legacy bundled app/qq-sdk fallback still works if present
        fs::create_dir_all(app.join("qq-sdk")).unwrap();
        fs::write(app.join(NODE), node_bytes).unwrap();
        fs::write(app.join(WORKER), worker_bytes).unwrap();
        let (legacy_node, legacy_worker) = resolve(&app, &workspace).expect("legacy fallback");
        assert_eq!(legacy_node, app.join(NODE));
        assert_eq!(legacy_worker, app.join(WORKER));
        assert_eq!(view(&app, &workspace).unwrap()["state"], "ready");

        let resources = app.join("Resources");
        let node = app.join("Engine/Node/node.exe");
        fs::create_dir_all(node.parent().unwrap()).unwrap();
        fs::write(&node, node_bytes).unwrap();
        fs::write(app.join("Engine/huiyu-runtime.exe"), b"").unwrap();
        fs::create_dir(app.join("Extensions")).unwrap();
        fs::write(app.join("Extensions").join(MANIFEST), manifest.to_string()).unwrap();
        let legacy = app.join("gateway");
        fs::rename(&extension, &legacy).unwrap();
        assert!(resolve(&resources, &workspace).is_none());
        fs::write(legacy.join(WORKER), worker_bytes).unwrap();
        assert_eq!(resolve(&resources, &workspace), Some((node, legacy.join(WORKER))));
    }
}
