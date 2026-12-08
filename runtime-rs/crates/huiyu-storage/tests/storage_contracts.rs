use huiyu_storage::{
    storage::{Storage, portable_workspace_path},
    task_fingerprint::Fingerprint,
};
use serde_json::json;

#[test]
fn task_fingerprint_is_order_independent_and_rejects_invalid_locale() {
    let fp = Fingerprint::new("en-US").expect("en-US locale collator");
    let a = json!({ "z": 1.0, "a": [true, "x"], "m": { "k2": 2, "k1": 1 } });
    let b = json!({ "m": { "k1": 1.0, "k2": 2.0 }, "a": [true, "x"], "z": 1 });
    assert_eq!(fp.hash(&a), fp.hash(&b));

    let err = Fingerprint::new("not_a_valid_locale!!!")
        .err()
        .expect("invalid locale must fail");
    assert_eq!(err.status, 503);
    assert_eq!(err.code, "TASK_FINGERPRINT_LOCALE");
}

#[test]
fn portable_workspace_path_rejects_traversal() {
    let dir = tempfile::tempdir().expect("tempdir");
    let ok = portable_workspace_path(dir.path(), "ws-alpha").expect("valid workspace id");
    assert!(ok.starts_with(dir.path()));

    assert!(
        portable_workspace_path(dir.path(), "../escape").is_err(),
        "parent traversal must be rejected"
    );
}

#[tokio::test]
async fn storage_open_initializes_sqlite_and_enforces_principal_guard() {
    let dir = tempfile::tempdir().expect("tempdir");
    let storage = Storage::open(dir.path().to_path_buf(), "test-ws".into(), true)
        .await
        .expect("open isolated workspace storage");

    assert_eq!(storage.workspace_id(), "test-ws");

    let unauth = storage
        .request(json!({ "kind": "status" }), "")
        .await
        .expect_err("empty principal must be rejected");
    assert_eq!(unauth.status, 401);
    assert_eq!(unauth.code, "UNAUTHORIZED");

    let status = storage
        .request(json!({ "kind": "status" }), "desktop-test")
        .await
        .expect("authorized status query");
    assert!(status.is_object(), "status payload should be a JSON object");
}
