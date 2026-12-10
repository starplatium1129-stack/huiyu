use huiyu_storage::{storage::Storage, workspace_jobs::Jobs};
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use tokio_util::sync::CancellationToken;

async fn save(
    storage: &Storage,
    target: PathBuf,
    owner: &str,
    version: &str,
    cancelled: bool,
) -> Value {
    let jobs = Jobs::default();
    let (storage, worker_owner, version) = (storage.clone(), owner.to_owned(), version.to_owned());
    jobs.start(
        owner,
        json!({"operationId":"save"}),
        CancellationToken::new(),
        move |job| async move {
            job.cancel.store(cancelled, Ordering::Relaxed);
            storage
                .save_studio_video(
                    target,
                    worker_owner,
                    "project".into(),
                    "export".into(),
                    version,
                    job,
                )
                .await
        },
    )
    .unwrap();
    loop {
        let state = jobs.status(owner, "save", false).unwrap();
        if !matches!(state["state"].as_str(), Some("running" | "cancelling")) {
            return state;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
}

#[tokio::test]
async fn save_only_owned_verified_movie_without_overwrite() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("workspace");
    let target = dir.path().join("output");
    std::fs::create_dir(&target).unwrap();
    let output = target.join("movie.mp4");
    let storage = Storage::open(workspace.clone(), "studio".into(), true)
        .await
        .unwrap();
    let mut video = vec![29; 2 * 1024 * 1024 + 3];
    video[4..12].copy_from_slice(b"ftypisom");
    let hash = hex::encode(Sha256::digest(&video));
    let input = dir.path().join("fixture.mp4");
    std::fs::write(&input, &video).unwrap();
    storage
        .publish_studio_movie(
            input,
            "fixture",
            "owner",
            &json!({"bytes":video.len(),"sha256":hash}),
        )
        .await
        .unwrap();
    let alias = "studio-export-fixture";
    let db = Connection::open(workspace.join("huiyu.sqlite3")).unwrap();
    db.execute_batch("INSERT INTO studio_projects VALUES('project','{}'); INSERT INTO studio_assets VALUES('asset','{}');").unwrap();
    let version = json!({"id":"clip","mediaAlias":alias,"mime":"video/mp4","sha256":hash,"bytes":video.len()});
    db.execute(
        "INSERT INTO studio_versions VALUES('clip','asset',1,?1,?2)",
        params![alias, version.to_string()],
    )
    .unwrap();
    let record =
        json!({"id":"export","projectId":"project","status":"succeeded","clipVersionId":"clip"});
    db.execute(
        "INSERT INTO studio_exports VALUES('export','project','owner','fingerprint',1,1,?1)",
        [record.to_string()],
    )
    .unwrap();
    drop(db);

    assert_eq!(
        save(&storage, output.clone(), "other", "clip", false).await["code"],
        "STUDIO_EXPORT_NOT_FOUND"
    );
    assert_eq!(
        save(&storage, output.clone(), "owner", "unrelated", false).await["state"],
        "failed"
    );
    assert_eq!(
        save(&storage, output.clone(), "owner", "clip", true).await["state"],
        "cancelled"
    );
    assert_eq!(std::fs::read_dir(&target).unwrap().count(), 0);

    assert_eq!(
        save(&storage, output.clone(), "owner", "clip", false).await["state"],
        "succeeded"
    );
    assert_eq!(std::fs::read(&output).unwrap(), video);
    std::fs::write(&output, b"existing").unwrap();
    assert_eq!(
        save(&storage, output.clone(), "owner", "clip", false).await["code"],
        "STUDIO_SAVE_EXISTS"
    );
    assert_eq!(std::fs::read(&output).unwrap(), b"existing");
    std::fs::remove_file(&output).unwrap();

    let media = storage.open_media(alias).await.unwrap().media;
    video[64] ^= 1;
    let modified = std::fs::metadata(&media.path).unwrap().modified().unwrap();
    std::fs::write(&media.path, video).unwrap();
    std::fs::File::options()
        .write(true)
        .open(&media.path)
        .unwrap()
        .set_times(std::fs::FileTimes::new().set_modified(modified))
        .unwrap();
    assert!(storage.open_media(alias).await.is_err());
    assert_eq!(
        save(&storage, output, "owner", "clip", false).await["state"],
        "failed"
    );
    assert_eq!(std::fs::read_dir(target).unwrap().count(), 0);
    storage.close().await.unwrap();
}
