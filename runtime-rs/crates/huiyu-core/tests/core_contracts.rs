use huiyu_core::{canonical, file_lock, file_paths};
use serde_json::json;
use std::path::PathBuf;

struct TempDir(PathBuf);

impl TempDir {
    fn new(prefix: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("{prefix}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("create temp test dir");
        Self(dir)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[test]
fn canonical_stringify_preserves_ecmascript_index_and_number_order() {
    let value = json!({
        "b": 1,
        "10": "ten",
        "2": "two",
        "0": "zero",
        "a": 1.0
    });
    assert_eq!(
        canonical::stringify(&value),
        r#"{"0":"zero","2":"two","10":"ten","b":1,"a":1}"#
    );
    let same = json!({
        "b": 1.0,
        "a": 1,
        "2": "two",
        "0": "zero",
        "10": "ten"
    });
    assert!(canonical::stringify_equal(&value, &same));
    assert_eq!(canonical::digest(b"huiyu"), canonical::digest(b"huiyu"));
}

#[test]
fn file_paths_normalizes_relative_segments_and_keys() {
    let base = std::env::temp_dir();
    let nested = base.join("a").join("..").join(".").join("b");
    let expected = base.join("b");
    assert_eq!(
        file_paths::absolute(&nested).unwrap(),
        file_paths::absolute(&expected).unwrap()
    );
    assert_eq!(
        file_paths::key(&nested).unwrap(),
        file_paths::key(&expected).unwrap()
    );
}

#[test]
fn file_lock_enforces_exclusive_ownership_and_releases_on_drop() {
    let dir = TempDir::new("huiyu-core-lock");
    let lock_path = dir.0.join("workspace.lock");

    let guard = file_lock::try_lock(&lock_path).expect("acquire initial lock");
    let err = file_lock::try_lock(&lock_path).expect_err("second lock must fail while held");
    assert_eq!(err.kind(), std::io::ErrorKind::WouldBlock);

    drop(guard);
    let reacquired = file_lock::try_lock(&lock_path).expect("reacquire after drop");
    drop(reacquired);
}
