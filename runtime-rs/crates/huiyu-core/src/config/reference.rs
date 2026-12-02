use std::{
    env,
    path::{Path, PathBuf},
};

fn absolute(path: PathBuf) -> PathBuf {
    if path.is_absolute() {
        path
    } else {
        env::current_dir().unwrap_or_default().join(path)
    }
}

pub fn reference_root(root: &Path) -> Option<PathBuf> {
    // An invalid explicit root is retained so initialization fails closed.
    if let Some(explicit) = env::var_os("AICS_CHARACTER_REF_ROOT").filter(|v| !v.is_empty()) {
        return Some(absolute(explicit.into()));
    }
    let sibling = root.parent().unwrap_or(root).join("AI");
    let workspace = env::var_os("AI_WORKSPACE_ROOT")
        .map(PathBuf::from)
        .map(absolute)
        .unwrap_or_else(|| sibling.clone());
    let assets = env::var_os("AICS_ASSETS_ROOT")
        .map(PathBuf::from)
        .map(absolute)
        .unwrap_or_else(|| root.join("assets"));
    [
        workspace.join("CharacterReferences"),
        sibling.join("CharacterReferences"),
        assets.join("character-references"),
    ]
    .into_iter()
    .find(|p| p.is_dir())
}
