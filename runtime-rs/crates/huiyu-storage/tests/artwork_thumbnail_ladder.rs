use axum::body::Bytes;
use huiyu_storage::storage::{Storage, ThumbnailTier};
use image::{DynamicImage, ImageFormat, Rgba, RgbaImage};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{io::Cursor, path::Path, time::Duration};
use tokio::io::AsyncReadExt;

const PRINCIPAL: &str = "thumbnail-test";

fn fixture(seed: u8) -> Vec<u8> {
    // The larger tier must drop one row even though the width rounds back to 256.
    let image = DynamicImage::ImageRgba8(RgbaImage::from_fn(256, 561, |x, y| {
        Rgba([(x % 251) as u8, (y % 239) as u8, seed, (y % 253) as u8])
    }));
    let mut file = Cursor::new(Vec::new());
    image.write_to(&mut file, ImageFormat::Png).unwrap();
    file.into_inner()
}

async fn save(storage: &Storage, id: &str, alias: &str, data: &[u8]) -> (String, Value) {
    let hash = hex::encode(Sha256::digest(data));
    storage
        .request(
            json!({
                "kind":"prepareSave", "operationId":format!("save-{id}"),
                "artwork":{"id":id,"image_id":alias,"timestamp":1},
                "media":{"alias":alias,"sha256":hash,"bytes":data.len(),"mime":"image/png"}
            }),
            PRINCIPAL,
        )
        .await
        .unwrap();
    for (index, chunk) in data.chunks(1024 * 1024).enumerate() {
        storage.upload_chunk(json!({
            "kind":"uploadChunk","operationId":format!("save-{id}"),"offset":index * 1024 * 1024,
        }), Bytes::copy_from_slice(chunk), PRINCIPAL).await.unwrap();
    }
    let receipt = storage
        .request(
            json!({"kind":"commitSave","operationId":format!("save-{id}")}),
            PRINCIPAL,
        )
        .await
        .unwrap();
    assert_eq!(receipt["artwork"]["body"]["image_id"], alias);
    (hash, receipt["revision"].clone())
}

fn cache(root: &Path, hash: &str, tier: u16) -> std::path::PathBuf {
    root.join(format!("cache/artwork-ladder-v1/{hash}-{tier}.webp"))
}

async fn wait_prewarm(root: &Path, hash: &str) {
    tokio::time::timeout(Duration::from_secs(15), async {
        while !cache(root, hash, 256).is_file() || !cache(root, hash, 560).is_file() {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("both tiers should be generated in background after save");
}

#[tokio::test]
async fn artwork_thumbnail_ladder_prewarm_backfill_validator_and_shared_delete() {
    let root = tempfile::tempdir().unwrap();
    let storage = Storage::open(root.path().to_owned(), "thumbnail-fixture".into(), true)
        .await
        .unwrap();
    let original = fixture(37);
    let (hash, first_revision) = save(&storage, "first", "shared-image", &original).await;
    wait_prewarm(root.path(), &hash).await;
    for (tier, size) in [
        (ThumbnailTier::Small, (117, 256)),
        (ThumbnailTier::Large, (256, 560)),
    ] {
        let response = storage
            .media_thumbnail("shared-image", tier, Some(&hash), |_| false)
            .await
            .unwrap()
            .expect("prewarmed derivative");
        assert!(response.immutable);
        let (mut file, etag) = (response.file.unwrap().file, response.etag);
        let mut encoded = Vec::new();
        file.read_to_end(&mut encoded).await.unwrap();
        assert_eq!(image::guess_format(&encoded).unwrap(), ImageFormat::WebP);
        let decoded = image::load_from_memory(&encoded).unwrap();
        assert_eq!((decoded.width(), decoded.height()), size);
        assert!(decoded.color().has_alpha());
        assert!(
            storage
                .media_thumbnail("shared-image", tier, Some(&hash), |actual| actual == etag)
                .await
                .unwrap()
                .unwrap()
                .file
                .is_none()
        );
    }

    // Simulate a historical work with no entry at the requested cache tier.
    std::fs::remove_file(cache(root.path(), &hash, 560)).unwrap();
    assert!(!cache(root.path(), &hash, 560).exists());
    assert!(
        storage
            .media_thumbnail("shared-image", ThumbnailTier::Large, None, |_| false)
            .await
            .unwrap()
            .unwrap()
            .file
            .is_some()
    );
    assert!(cache(root.path(), &hash, 560).is_file());
    assert!(
        storage
            .media_thumbnail(
                "shared-image",
                ThumbnailTier::Large,
                Some(&"0".repeat(64)),
                |_| false
            )
            .await
            .unwrap()
            .is_none()
    );

    let (_, second_revision) = save(&storage, "second", "shared-image", &original).await;
    for (id, revision, still_live) in [
        ("first", first_revision, true),
        ("second", second_revision, false),
    ] {
        storage.request(json!({
            "kind":"softDeleteArtwork","id":id,"expectedRevision":revision,"operationId":format!("delete-{id}")
        }), PRINCIPAL).await.unwrap();
        assert_eq!(cache(root.path(), &hash, 560).exists(), still_live);
    }
    assert!(!cache(root.path(), &hash, 256).exists());
    assert!(
        storage
            .media_thumbnail("shared-image", ThumbnailTier::Large, None, |_| false)
            .await
            .unwrap()
            .is_none(),
        "a deleted work cannot republish its thumbnail"
    );
    let mut still_preserved = Vec::new();
    storage
        .open_media("shared-image")
        .await
        .unwrap()
        .file
        .read_to_end(&mut still_preserved)
        .await
        .unwrap();
    assert_eq!(still_preserved, original);
    storage.close().await.unwrap();
}
