use std::{env, ffi::OsStr, path::{Path, PathBuf}};

pub const EXECUTABLE_NAME: &str = if cfg!(windows) {
    "huiyu-voxcpm2.exe"
} else {
    "huiyu-voxcpm2"
};

pub fn disabled_by_env() -> bool {
    env::var_os("AICS_VOXCPM_NATIVE").as_deref() == Some(OsStr::new("0"))
}

pub fn discover_legacy_binary(app_root: &Path, ai_root: &Path) -> Option<PathBuf> {
    if disabled_by_env() {
        return None;
    }
    if let Some(explicit) = env::var_os("AICS_VOXCPM_NATIVE_BIN") {
        let p = PathBuf::from(explicit);
        if p.is_file() {
            return Some(p);
        }
        return None;
    }
    let candidates = [
        ai_root
            .join("Voice/runners/voxcpm-native")
            .join(EXECUTABLE_NAME),
        app_root.join("tools/voxcpm-native").join(EXECUTABLE_NAME),
        app_root
            .join("runtime/tmp/voxcpm-native")
            .join(EXECUTABLE_NAME),
        app_root.join("Engine").join(EXECUTABLE_NAME),
    ];
    candidates.into_iter().find(|p| p.is_file())
}

