use huiyu_catalog::catalog::{Catalog, Options, Record};
use serde_json::json;
use std::path::PathBuf;

struct TempDir(PathBuf);

impl TempDir {
    fn new(prefix: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "{prefix}-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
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
fn readonly_open_fails_closed_without_creating_database() {
    let dir = TempDir::new("huiyu-catalog-ro");
    let db = dir.0.join("catalog.sqlite");
    let opts = Options {
        source: dir.0.clone(),
        seed_source: None,
        database: db.clone(),
    };

    let err = Catalog::open_readonly(opts).err().expect("missing db must fail");
    assert_eq!(err.status, 503);
    assert_eq!(err.code, "CATALOG_MISSING");
    assert!(!db.exists(), "open_readonly must never initialize a missing database");
}

#[test]
fn open_refuses_to_reinitialize_when_identity_marker_exists_without_db() {
    let dir = TempDir::new("huiyu-catalog-marker");
    let db = dir.0.join("catalog.sqlite");
    let marker = db.with_extension("identity.json");
    std::fs::write(&marker, r#"{"id":"test"}"#).expect("write marker");

    let opts = Options {
        source: dir.0.clone(),
        seed_source: None,
        database: db.clone(),
    };
    let err = Catalog::open(opts).err().expect("missing db with identity marker must fail");
    assert_eq!(err.status, 503);
    assert_eq!(err.code, "CATALOG_MISSING");
    assert!(!db.exists());
}

#[test]
fn record_serialization_enforces_camel_case_and_denies_unknown_fields() {
    let record = Record {
        kind: "scene".into(),
        id: "sc001".into(),
        revision: 3,
        sort_order: 10,
        created_at: Some("2026-01-01T00:00:00Z".into()),
        updated_at: None,
        data: json!({ "title": "test" }),
    };
    let value = record.into_value().expect("serialize record");
    assert_eq!(value["sortOrder"], 10);
    assert_eq!(value["createdAt"], "2026-01-01T00:00:00Z");
    assert_eq!(value["data"]["title"], "test");

    let bad = json!({
        "kind": "scene",
        "id": "sc001",
        "revision": 1,
        "sortOrder": 0,
        "data": {},
        "unexpectedField": true
    });
    assert!(
        serde_json::from_value::<Record>(bad).is_err(),
        "unknown fields must be rejected by Record contract"
    );
}
