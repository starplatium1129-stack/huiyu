use super::*;
use futures_util::stream::{self, StreamExt};
use sha2::{Digest, Sha256};
use std::{
    io::{Read, Write},
    sync::atomic::AtomicU64,
};

const ELIGIBLE: &str = "deleted_at IS NULL AND json_type(body,'$.image_id')='text' AND json_extract(body,'$.image_id')!=''";
pub(super) fn page(c: &Context, command: &Value) -> Result<Value> {
    let revision = artwork_index::revision(c)?;
    if command
        .get("revision")
        .is_some_and(|value| value.as_i64() != Some(revision))
    {
        return Err(conflict(
            "ARTWORK_EXPORT_CHANGED",
            "作品库在导出期间发生变更，请重新导出；已保存文件保留",
        ));
    }
    let cursor = command
        .get("cursor")
        .map(|_| string(command, "cursor"))
        .transpose()?;
    let total: Option<i64> = if cursor.is_none() {
        Some(c.db.query_row(
            &format!("SELECT count(*) FROM artworks WHERE {ELIGIBLE}"),
            [],
            |r| r.get(0),
        )?)
    } else {
        None
    };
    // A nullable OR would make SQLite scan earlier keys on every page.
    // The first page has no cursor; subsequent pages seek the same live index.
    let bound = if cursor.is_some() {
        " AND id_key>?1"
    } else {
        ""
    };
    let sql = format!(
        "SELECT id_key,id_json,json_extract(body,'$.image_id'),json_extract(body,'$.title'),body -> '$.timestamp' FROM artworks WHERE {ELIGIBLE}{bound} ORDER BY id_key LIMIT 65"
    );
    let mut stmt = c.db.prepare_cached(&sql)?;
    let mut rows = stmt.query(rusqlite::params_from_iter(cursor))?;
    let mut items: Vec<Value> = Vec::new();
    let mut next = Value::Null;
    while let Some(row) = rows.next()? {
        c.check_cancel()?;
        if items.len() == 64 {
            next = items.last().unwrap()["key"].clone();
            break;
        }
        items.push(json!({"key":row.get::<_,String>(0)?,"id":records::json_column(row,1)?,"imageId":row.get::<_,String>(2)?,
            "title":row.get::<_,Option<String>>(3)?.unwrap_or_default(),"timestamp":row.get::<_,Option<String>>(4)?.map(|v|serde_json::from_str::<Value>(&v)).transpose()?}));
    }
    Ok(json!({"items":items,"nextCursor":next,"revision":revision,"total":total}))
}

fn filename(index: u64, row: &Value, mime: &str) -> Result<String> {
    let extension = match mime {
        "image/png" => "png",
        "image/jpeg" => "jpg",
        "image/webp" => "webp",
        "image/gif" => "gif",
        "image/avif" => "avif",
        "image/svg+xml" => "svg",
        _ => return Err(invalid("Artwork media is not a supported image")),
    };
    let title: String = row["title"]
        .as_str()
        .unwrap_or("作品")
        .chars()
        .map(|c| {
            if c.is_control() || "\\/:*?\"<>|".contains(c) {
                '_'
            } else {
                c
            }
        })
        .take(40)
        .collect();
    let digest = canonical::digest(stringify(&row["id"]));
    Ok(format!(
        "{index:06}_{}_{digest:.8}.{extension}",
        title.trim().trim_end_matches('.')
    ))
}
pub(super) fn check_directory(
    directory: &std::path::Path,
    native: &crate::file_identity::Identity,
) -> Result<()> {
    schema::safe(directory, "")?;
    let current = crate::file_identity::path(directory, true)?;
    if current.dev != native.dev || current.ino != native.ino {
        return Err(invalid("Export directory changed"));
    }
    Ok(())
}
impl Storage {
    pub async fn export_artwork_images(
        &self,
        target: PathBuf,
        principal: String,
        id: String,
        job: Arc<crate::workspace_jobs::Job>,
    ) -> Result<Value> {
        schema::safe(&target, "")?;
        let target = std::fs::canonicalize(target)?;
        let stamp = chrono::DateTime::<chrono::Utc>::from_timestamp_millis(now())
            .ok_or_else(|| invalid("System clock is out of range"))?;
        let directory = target.join(format!(
            "绘遇原图-{}-{}",
            stamp.format("%Y%m%d-%H%M%SZ"),
            &id[..8]
        ));
        let mut query = json!({"kind":"readArtworkExportPage"});
        let mut page = self.request(query.clone(), &principal).await?;
        let total = page["total"]
            .as_u64()
            .ok_or_else(|| invalid("Invalid export count"))?;
        if total == 0 {
            return Ok(json!({"path":target,"mediaCount":0}));
        }
        std::fs::create_dir(&directory)?;
        let native = crate::file_identity::path(&directory, true)?;
        let completed = Arc::new(AtomicU64::new(0));
        let mut page_offset = 0u64;
        job.progress("exporting-images", 0, total);
        let result = async {
            loop {
                job.check()?;
                check_directory(&directory, &native)?;
                let items: Vec<(u64, Value)> = page["items"]
                    .as_array()
                    .ok_or_else(|| invalid("Invalid export page"))?
                    .iter()
                    .enumerate()
                    .map(|(index, row)| (page_offset + index as u64 + 1, row.clone()))
                    .collect();
                page_offset += items.len() as u64;
                let mut exports = stream::iter(items)
                    .map(|(index, row)| {
                        let directory = directory.clone();
                        let job = job.clone();
                        let completed = completed.clone();
                        async move {
                            job.check()?;
                            let alias = string(&row, "imageId")?.to_owned();
                            let source = self.open_media(&alias).await?;
                            let name = filename(index, &row, &source.media.mime)?;
                            let file = source.file.try_clone().await?.into_std().await;
                            let (folder, job_copy, closed) =
                                (directory.clone(), job.clone(), source.closed.clone());
                            let (bytes, hash) =
                                (source.media.total_bytes, source.media.sha256.clone());
                            let pending = tokio::task::spawn_blocking(
                                move || -> Result<tempfile::TempPath> {
                                    let (mut output, pending) =
                                        tempfile::NamedTempFile::new_in(&folder)?.into_parts();
                                    let mut input = file;
                                    let mut left = bytes;
                                    let mut buffer = vec![0; 1024 * 1024];
                                    let mut digest = Sha256::new();
                                    while left > 0 {
                                        job_copy.check()?;
                                        if closed.is_cancelled() {
                                            return Err(unavailable());
                                        }
                                        let amount = left.min(buffer.len() as u64) as usize;
                                        input.read_exact(&mut buffer[..amount])?;
                                        output.write_all(&buffer[..amount])?;
                                        digest.update(&buffer[..amount]);
                                        left -= amount as u64;
                                    }
                                    if input.read(&mut [0; 1])? != 0
                                        || hex::encode(digest.finalize()) != hash
                                    {
                                        return Err(invalid("Artwork source changed during export"));
                                    }
                                    output.flush()?;
                                    Ok(pending)
                                },
                            )
                            .await
                            .map_err(|_| unavailable())??;
                            let closed = source.closed.clone();
                            self.finish_media(&alias, source).await?;
                            job.check()?;
                            if closed.is_cancelled() {
                                return Err(unavailable());
                            }
                            let destination =
                                schema::safe_below_verified_root(&directory, &name)?;
                            pending
                                .persist_noclobber(destination)
                                .map_err(|e| ApiError::from(e.error))?;
                            completed.fetch_add(1, Ordering::AcqRel);
                            Ok::<(), ApiError>(())
                        }
                    })
                    .buffer_unordered(4);
                while let Some(item_result) = exports.next().await {
                    item_result?;
                    job.progress("exporting-images", completed.load(Ordering::Acquire), total);
                }
                schema::sync_dir(&directory)?;
                check_directory(&directory, &native)?;
                if page["nextCursor"].is_null() {
                    break;
                }
                query["cursor"] = page["nextCursor"].take();
                query["revision"] = page["revision"].clone();
                page = self.request(query.clone(), &principal).await?;
            }
            Ok(json!({"path":directory,"mediaCount":completed.load(Ordering::Acquire)}))
        }
        .await;
        result.map_err(|mut error: ApiError| {
            let saved = completed.load(Ordering::Acquire);
            error.message = format!(
                "{}；已保存 {saved}/{total} 张，文件夹：{}",
                error.message,
                directory.display()
            );
            error
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn pipelined_export_writes_ordered_verified_files_and_detects_revision_change() {
        let workspace = tempfile::tempdir().unwrap();
        let export_root = tempfile::tempdir().unwrap();
        let storage = Storage::open(workspace.path().to_owned(), "export-test".into(), true)
            .await
            .unwrap();
        let db = Connection::open(workspace.path().join("huiyu.sqlite3")).unwrap();

        for i in 1..=6u8 {
            let mut png = b"\x89PNG\r\n\x1a\n".to_vec();
            png.extend_from_slice(&vec![i; 4096]);
            let hash = hex::encode(Sha256::digest(&png));
            let path = media::object_path(workspace.path(), &hash).unwrap();
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, &png).unwrap();
            let id = format!("art-{i:02}");
            let body = json!({
                "id": id,
                "image_id": id,
                "title": format!("作品{i}"),
                "timestamp": i64::from(i)
            });
            db.execute(
                "INSERT INTO media_objects VALUES(?1,?2,'image/png')",
                rusqlite::params![hash, png.len() as i64],
            )
            .unwrap();
            db.execute(
                "INSERT INTO media_aliases VALUES(?1,?2)",
                rusqlite::params![id, hash],
            )
            .unwrap();
            db.execute(
                "INSERT INTO media_refs VALUES('artwork',?1,?2)",
                rusqlite::params![id, hash],
            )
            .unwrap();
            db.execute(
                "INSERT INTO artworks VALUES(?1,?2,?3,1,NULL)",
                rusqlite::params![id, json!(id).to_string(), body.to_string()],
            )
            .unwrap();
        }
        drop(db);

        let jobs = storage.jobs.clone();
        let storage_for_job = storage.clone();
        let target = export_root.path().to_path_buf();
        let op_id = "op-export-1".to_string();
        let shutdown = tokio_util::sync::CancellationToken::new();
        jobs.start(
            "owner",
            json!({"operationId": op_id, "kind": "exportArtworkImages"}),
            shutdown,
            move |job| async move {
                storage_for_job
                    .export_artwork_images(target, "owner".into(), "12345678-aaaa".into(), job)
                    .await
            },
        )
        .unwrap();

        let snapshot = loop {
            let status = jobs.status("owner", "op-export-1", false).unwrap();
            if status["state"] != "running" {
                break status;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        };
        assert_eq!(snapshot["state"], "succeeded", "snapshot: {snapshot}");
        assert_eq!(snapshot["result"]["mediaCount"], 6);
        let out_dir = PathBuf::from(snapshot["result"]["path"].as_str().unwrap());
        let mut names: Vec<String> = std::fs::read_dir(&out_dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        assert_eq!(names.len(), 6);
        for (idx, name) in names.iter().enumerate() {
            assert!(
                name.starts_with(&format!("{:06}_", idx + 1)),
                "unexpected filename order: {name}"
            );
            assert!(name.ends_with(".png"));
        }

        // Verify ARTWORK_EXPORT_CHANGED on stale revision.
        let first_page = storage
            .request(json!({"kind": "readArtworkExportPage"}), "owner")
            .await
            .unwrap();
        let stale_rev = first_page["revision"].as_i64().unwrap() - 1;
        let err = storage
            .request(
                json!({"kind": "readArtworkExportPage", "revision": stale_rev}),
                "owner",
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, "ARTWORK_EXPORT_CHANGED");

        storage.close().await.unwrap();
    }
}
