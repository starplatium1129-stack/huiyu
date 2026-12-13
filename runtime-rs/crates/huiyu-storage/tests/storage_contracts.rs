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

#[tokio::test]
async fn legacy_thin_profile_import_is_missing_only_and_survives_restart() {
    let dir = tempfile::tempdir().unwrap();
    let storage = Storage::open(dir.path().to_path_buf(), "profile-legacy".into(), true)
        .await
        .unwrap();
    let owner = "desktop-test";
    let key = "aics_chat_story_summary_v1";
    let value = r#"{"version":1,"byKey":{"nene::main":{"text":"kept"}}}"#;
    let command = |operation, value| json!({"kind":"profile.importLegacy","operationId":operation,"key":key,"value":value});
    let initial = storage
        .request(json!({"kind":"profile.readLegacy"}), owner)
        .await
        .unwrap();
    assert!(initial.as_array().unwrap().contains(&json!(key)));
    assert!(
        storage
            .request(command("invalid", r#"{"apiKey":"not-portable"}"#), owner)
            .await
            .is_err()
    );
    assert_eq!(
        storage
            .request(command("first", value), owner)
            .await
            .unwrap()["imported"],
        true
    );
    assert_eq!(
        storage
            .request(command("second", "{}"), owner)
            .await
            .unwrap()["imported"],
        false
    );
    let result = storage
        .request(json!({"kind":"profile.readSettings"}), owner)
        .await
        .unwrap();
    let record = result["records"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["key"] == key)
        .unwrap();
    assert_eq!(record["value"], value);
    let token = &result["version"];
    assert_eq!(
        storage
            .request(
                json!({"kind":"profile.readSettings","ifVersion":token}),
                owner
            )
            .await
            .unwrap()["unchanged"],
        true
    );
    let missing = storage
        .request(json!({"kind":"profile.readLegacy"}), owner)
        .await
        .unwrap();
    assert!(!missing.as_array().unwrap().contains(&json!(key)));
    storage.close().await.unwrap();
    let storage = Storage::open(dir.path().to_path_buf(), "profile-legacy".into(), true)
        .await
        .unwrap();
    assert_eq!(
        storage
            .request(command("restarted", "{}"), owner)
            .await
            .unwrap()["imported"],
        false
    );
}

#[tokio::test]
async fn legacy_history_cannot_revive_a_reset_and_failed_validation_does_not_mark_imported() {
    let dir = tempfile::tempdir().unwrap();
    let storage = Storage::open(dir.path().to_path_buf(), "profile-reset".into(), true)
        .await
        .unwrap();
    let owner = "desktop-test";
    let history =
        r#"{"version":4,"histories":{"nene":[{"mid":"old-msg","role":"user","content":"hello"}]}}"#;
    let key = "aics_chat_v1";
    let candidate =
        json!({"kind":"profile.importLegacy","operationId":"history","key":key,"value":history});
    storage
        .request(
            json!({"kind":"profile.resetChat","operationId":"reset","expectedReset":""}),
            owner,
        )
        .await
        .unwrap();
    assert_eq!(
        storage.request(candidate, owner).await.unwrap()["imported"],
        false
    );
    let status = storage
        .request(json!({"kind":"profile.readLegacy"}), owner)
        .await
        .unwrap();
    assert!(!status.as_array().unwrap().contains(&json!(key)));
    let wrong = json!({"kind":"profile.importLegacy","operationId":"invalid-key","key":"unrelated","value":"{}"});
    assert_eq!(storage.request(wrong, owner).await.unwrap_err().status, 400);
}

#[tokio::test]
async fn migration_rechecks_the_stored_manifest_before_reusing_record_proofs() {
    use huiyu_core::canonical::{fingerprint, stringify};

    let dir = tempfile::tempdir().unwrap();
    let storage = Storage::open(dir.path().to_path_buf(), "migration-test".into(), true)
        .await
        .unwrap();
    let owner = "desktop-test";
    let record = json!({"source":"kv","key":"aics_task_center_v1","domain":"history","value":[]});
    let mut envelope = json!({
        "format":"huiyu-migration","version":1,"migrationId":"candidate",
        "source":{"sourceProfileId":"source","origin":"https://fixture.invalid","windowIds":[]},
        "records":[{"source":"kv","key":"aics_task_center_v1","domain":"history",
            "id":"entry","sha256":fingerprint(&record)}],
        "media":[],"blockers":[],"credentials":{"verified":true}
    });
    envelope["fingerprint"] = json!(fingerprint(&envelope));
    let begin = json!({"kind":"migration.begin","operationId":"begin","envelope":envelope});
    storage.request(begin, owner).await.unwrap();
    let write = json!({"kind":"migration.record","operationId":"record",
        "migrationId":"candidate","itemId":"entry","record":record});

    // A second connection retains the same IDs and fingerprint column.
    let db = rusqlite::Connection::open(dir.path().join("huiyu.sqlite3")).unwrap();
    let original = stringify(&envelope);
    envelope["source"]["sourceProfileId"] = json!("changed");
    let update = "UPDATE migration_sessions SET envelope=? WHERE migration_id='candidate'";
    db.execute(update, [stringify(&envelope)]).unwrap();
    let error = storage.request(write.clone(), owner).await.unwrap_err();
    assert_eq!(error.code, "MIGRATION_FORMAT");

    db.execute(update, [original]).unwrap();
    assert_eq!(storage.request(write.clone(), owner).await.unwrap()["imported"], true);
    assert_eq!(storage.request(write, owner).await.unwrap()["imported"], false);
}
